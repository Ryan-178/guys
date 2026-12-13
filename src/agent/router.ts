import type {
  ChannelKind,
  InboundEvent,
  Task,
  TaskAttachment,
  ToolSchema,
} from '../types.js';
import type { Store } from '../kernel/store.js';
import type { ModelProvider } from '../types.js';
import type { GuysConfig } from '../types.js';
import type { Worker } from './worker.js';
import { id, log, now, safeJson, COLORS } from '../kernel/util.js';

export interface ChannelSink {
  kind: ChannelKind;
  /** 把一段文本送回它来的地方（群聊 / issue / 终端） */
  send(threadKey: string, text: string): Promise<void>;
}

interface PlannedTask {
  title: string;
  goal: string;
  detail?: string;
  priority?: number;
  deps?: number[];
}

export interface RouterDeps {
  store: Store;
  provider: ModelProvider;
  config: GuysConfig;
  sinks: Map<ChannelKind, ChannelSink>;
  /** 从池子里借一个空闲 worker；没有就返回 null，任务继续排队 */
  acquireWorker: () => Worker | null;
  /** 长期记忆，注入规划上下文 */
  memory?: () => string[];
}

const EMIT_PLAN: ToolSchema = {
  name: 'emit_plan',
  description: '输出任务拆解计划。这是唯一允许的回复方式。',
  parameters: {
    type: 'object',
    properties: {
      reply: { type: 'string', description: '先对用户说的一句话，口语化，不超过 40 字' },
      tasks: {
        type: 'array',
        description: '拆出来的任务，1~6 个。能一个做完就别拆。',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '不超过 20 字' },
            goal: { type: 'string', description: '可独立执行的一句话目标，能直接给执行体看' },
            detail: { type: 'string', description: '验收标准，可选' },
            priority: { type: 'number', description: '0 闲事 1 普通 2 重要 3 紧急' },
            deps: { type: 'array', items: { type: 'number' }, description: '依赖的任务下标（从 0 开始）' },
          },
          required: ['title', 'goal'],
        },
      },
    },
    required: ['reply', 'tasks'],
  },
};

/**
 * Router：全局协调器。
 *
 * 它是系统里唯一「知道全部事情」的角色：
 * 手上有什么任务、谁在忙、哪条线程在等回复、当前自主性是什么档位。
 * 它不做具体活，只做三件事 —— 拆、派、汇总。
 */
export class Router {
  private dispatching = false;

  constructor(private readonly deps: RouterDeps) {}

  /** 热切换模型：Orchestrator 换 provider 时同步过来 */
  setProvider(provider: ModelProvider): void {
    this.deps.provider = provider;
  }

  /* ------------------------------------------------------------ */
  /* 入口                                                          */
  /* ------------------------------------------------------------ */

  async submit(event: InboundEvent): Promise<Task[]> {
    const { store } = this.deps;
    store.write('event.received', event);

    // 1) 合并：同一条线程上还没做完的事，不重复开任务
    const existing = store
      .activeTasks()
      .find((t) => t.origin.threadKey === event.threadKey && similar(t.goal, event.text));
    if (existing) {
      store.write('trace.appended', {
        id: id('tr'),
        taskId: existing.id,
        kind: 'system',
        title: '合并请求',
        body: `收到同一线程的新消息，已并入当前任务：${event.text.slice(0, 120)}`,
        at: now(),
      });
      log('router', `↺ 合并到 ${existing.id}`, COLORS.yellow);
      return [existing];
    }

    // 2) 拆解
    const plan = await this.plan(event);

    // 3) 落库
    const attachments = (event.meta?.attachments as TaskAttachment[] | undefined) ?? [];
    const created: Task[] = [];
    plan.tasks.forEach((p, index) => {
      const task: Task = {
        id: id('task'),
        title: p.title.slice(0, 40),
        goal: p.goal,
        detail: p.detail,
        origin: {
          channel: event.channel,
          threadKey: event.threadKey,
          eventId: event.id,
          actor: event.actor,
        },
        priority: clampPriority(p.priority ?? 1),
        state: 'queued',
        deps: (p.deps ?? []).map((i) => created[i]?.id ?? '').filter(Boolean),
        attempts: 0,
        budget: { ...this.deps.config.defaultBudget },
        usage: { steps: 0, tokens: 0 },
        tags: [],
        attachments: attachments.length ? attachments : undefined,
        createdAt: now(),
        updatedAt: now(),
      };
      this.deps.store.write('task.created', task);
      created.push(task);
      log('router', `+ ${task.title}`, COLORS.magenta);
    });

    // 4) 立刻给用户一个「我接了」的回执
    const sink = this.deps.sinks.get(event.channel);
    const reply =
      plan.reply ||
      (created.length > 1 ? `收到，拆成 ${created.length} 个任务并行处理。` : '收到，开始处理。');
    if (sink) {
      void sink.send(event.threadKey, reply).catch(() => undefined);
    } else {
      log('router', `→ ${reply}`, COLORS.gray);
    }

    this.dispatch();
    return created;
  }

  /* ------------------------------------------------------------ */
  /* 规划                                                          */
  /* ------------------------------------------------------------ */

  private async plan(event: InboundEvent): Promise<{ reply: string; tasks: PlannedTask[] }> {
    const { store, config } = this.deps;
    const active = store.activeTasks();
    const facts = this.deps.memory?.() ?? [];

    const system = [
      '你是 Guys 的全局协调器（Router）。你的职责是把用户的一句话，拆成可以被独立执行的任务。',
      '',
      '## 判断标准',
      '- 能一个任务做完的，不要拆。拆分的唯一理由是「可以并行」或「必须先有 A 才有 B」。',
      '- 每个 goal 必须是自洽的：执行体看不到这次对话的上下文，goal 本身就要能看懂。',
      '- 依赖用 deps 表达（指向同一批任务的下标），不要用文字描述先后。',
      '- 用户只是闲聊、问一句、要个解释的：拆成一个任务，detail 写「直接回答，不需要改文件」。',
      '',
      `## 当前状态`,
      `- 自主性档位：${config.autonomy}`,
      `- 正在跑的任务：${active.length} 个`,
      ...active.slice(0, 8).map((t) => `  · [${t.state}] ${t.title}`),
      ...(facts.length > 0 ? ['', '## 长期记忆（来自过往协作，遵守它）', ...facts.slice(0, 20).map((f) => `- ${f}`)] : []),
      '',
      `## 这次消息来自：${event.channel} / ${event.actor}`,
    ].join('\n');

    try {
      const res = await this.deps.provider.chat({
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: event.text },
        ],
        tools: [EMIT_PLAN],
        temperature: 0.2,
        maxTokens: 1200,
      });

      const call = res.message.toolCalls?.[0];
      if (!call) {
        // 模型没按格式回：退化成一个任务，保证不丢请求
        return { reply: res.message.content.slice(0, 80), tasks: [{ title: brief(event.text), goal: event.text }] };
      }

      const parsed = safeJson<{ reply?: string; tasks?: PlannedTask[] }>(call.arguments, {});
      const tasks = (parsed.tasks ?? []).filter((t) => t && t.goal).slice(0, 6);
      if (tasks.length === 0) return { reply: parsed.reply ?? '', tasks: [{ title: brief(event.text), goal: event.text }] };
      return { reply: parsed.reply ?? '', tasks };
    } catch (err) {
      log('router', `规划失败，退化为单任务：${(err as Error).message}`, COLORS.red);
      return { reply: '', tasks: [{ title: brief(event.text), goal: event.text }] };
    }
  }

  /* ------------------------------------------------------------ */
  /* 派发                                                          */
  /* ------------------------------------------------------------ */

  dispatch(): void {
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      const dispatched = new Set<string>();
      for (;;) {
        if (this.deps.store.activeTasks().filter((t) => t.state === 'running').length >= this.deps.config.concurrency) break;

        const task = this.nextRunnable(dispatched);
        if (!task) break;

        const worker = this.deps.acquireWorker();
        if (!worker) break;

        dispatched.add(task.id);
        void worker.run(task).catch((err) => {
          this.deps.store.write('task.updated', {
            id: task.id,
            state: 'failed',
            error: (err as Error).message,
            updatedAt: now(),
          });
        });
      }
    } finally {
      this.dispatching = false;
    }
  }

  private nextRunnable(dispatched: Set<string>): Task | undefined {
    const { store } = this.deps;
    const queued = store
      .listTasks()
      .filter((t) => t.state === 'queued' && !dispatched.has(t.id))
      .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);

    for (const task of queued) {
      if (task.deps.length === 0) return task;
      const deps = task.deps.map((d) => store.tasks.get(d)).filter(Boolean) as Task[];
      const failed = deps.find((d) => d.state === 'failed' || d.state === 'cancelled');
      if (failed) {
        store.write('task.updated', {
          id: task.id,
          state: 'blocked',
          error: `依赖任务失败：${failed.title}`,
          updatedAt: now(),
        });
        continue;
      }
      if (deps.every((d) => d.state === 'done')) return task;
    }
    return undefined;
  }

  /* ------------------------------------------------------------ */
  /* 收尾                                                          */
  /* ------------------------------------------------------------ */

  async onTaskFinished(task: Task): Promise<void> {
    const { store } = this.deps;

    // 依赖它的任务可能可以跑了
    this.dispatch();

    if (task.state !== 'done' && task.state !== 'failed') return;

    const sink = this.deps.sinks.get(task.origin.channel);
    if (!sink) return;

    const body = formatReport(task);
    await sink.send(task.origin.threadKey, body).catch((err) => {
      log('router', `回写失败：${(err as Error).message}`, COLORS.red);
    });

    store.write('trace.appended', {
      id: id('tr'),
      taskId: task.id,
      kind: 'system',
      title: '已归档',
      body: `结论已回写到 ${task.origin.channel}`,
      at: now(),
    });
  }

  /* ------------------------------------------------------------ */
  /* 人机接口                                                      */
  /* ------------------------------------------------------------ */

  resolveApproval(approvalId: string, approved: boolean, by: string, note: string, workers: Worker[]): boolean {
    for (const w of workers) {
      if (w.resolveApproval(approvalId, approved, by, note)) {
        this.dispatch();
        return true;
      }
    }
    return false;
  }

  cancel(taskId: string, workers: Worker[]): boolean {
    const task = this.deps.store.tasks.get(taskId);
    if (!task) return false;
    if (task.state === 'done' || task.state === 'failed' || task.state === 'cancelled') return false;

    const worker = workers.find((w) => w.info.taskId === taskId);
    if (worker) {
      worker.cancel('用户取消');
    } else {
      this.deps.store.write('task.updated', { id: taskId, state: 'cancelled', updatedAt: now() });
    }
    return true;
  }
}

/* -------------------------------------------------------------- */

function formatReport(task: Task): string {
  if (task.state === 'failed') {
    return [`❌ ${task.title}`, '', task.error ?? '未知错误'].join('\n');
  }
  const r = task.result;
  const lines = [`✅ ${task.title}`, '', r?.digest ?? '（无结论）'];
  if (r?.artifacts.length) {
    lines.push('', '产出：');
    for (const a of r.artifacts.slice(0, 8)) lines.push(`- [${a.kind}] ${a.ref}`);
  }
  return lines.join('\n');
}

function similar(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  if (y.length >= 8 && x.includes(y.slice(0, 8))) return true;
  return false;
}

function brief(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 24 ? `${line.slice(0, 24)}…` : line || '处理请求';
}

function clampPriority(p: number): number {
  if (!Number.isFinite(p)) return 1;
  return Math.max(0, Math.min(3, Math.round(p)));
}
