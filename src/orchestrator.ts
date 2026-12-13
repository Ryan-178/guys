import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import type {
  Approval,
  ChannelKind,
  GuysConfig,
  InboundEvent,
  ModelProvider,
  PolicyDecision,
  Task,
  TaskAttachment,
} from './types.js';
import { Journal } from './kernel/journal.js';
import { Store } from './kernel/store.js';
import { defaultBaseUrl, defaultModel, loadConfig, resolveApiKey, type ProviderName } from './kernel/config.js';
import { Policy, summarizeAction } from './agent/policy.js';
import { Router, type ChannelSink } from './agent/router.js';
import { Worker, type WorkerDeps } from './agent/worker.js';
import { createProvider } from './providers/index.js';
import { createDefaultTools } from './tools/index.js';
import { exec } from './tools/shell.js';
import { Scheduler } from './runtime/scheduler.js';
import { Watchdog } from './runtime/watchdog.js';
import { workspacePath } from './runtime/workspace.js';
import { id, log, now, COLORS } from './kernel/util.js';

/** 长期记忆：一份人类可读的 markdown，Router 每次都带上 */
export class Memory {
  private readonly file: string;
  private facts: string[] = [];

  constructor(dataDir: string) {
    this.file = resolve(dataDir, 'MEMORY.md');
    mkdirSync(dataDir, { recursive: true });
    if (existsSync(this.file)) {
      this.facts = readFileSync(this.file, 'utf8')
        .split('\n')
        .map((l) => l.replace(/^[-*]\s*/, '').trim())
        .filter((l) => l && !l.startsWith('#'));
    }
  }

  all(): string[] {
    return this.facts.slice(0, 80);
  }

  add(fact: string): void {
    const clean = fact.trim();
    if (!clean || this.facts.includes(clean)) return;
    this.facts.push(clean);
    this.flush();
  }

  forget(keyword: string): number {
    const before = this.facts.length;
    this.facts = this.facts.filter((f) => !f.includes(keyword));
    this.flush();
    return before - this.facts.length;
  }

  private flush(): void {
    writeFileSync(this.file, `# Guys 长期记忆\n\n${this.facts.map((f) => `- ${f}`).join('\n')}\n`, 'utf8');
  }
}

export interface ModelOption {
  provider: ProviderName;
  model: string;
  available: boolean;
  reason?: string;
  /** 是否原生支持扩展思考 */
  thinking: boolean;
}

export interface RuntimeFlags {
  thinking: boolean;
  research: boolean;
}

/** 人在工作台里直接发起的动作（终端命令 / 写文件），同样要过策略闸口 */
interface HumanAction {
  taskId: string;
  kind: 'shell' | 'write';
  command?: string;
  path?: string;
  content?: string;
}

export type HumanResult =
  | { state: 'done'; output: string }
  | { state: 'pending'; approvalId: string; reason: string }
  | { state: 'denied'; reason: string };

/**
 * Orchestrator：把内核零件装成一台机器。
 * 对外只暴露几件事 —— 投递、审批、取消、查状态，以及运行期开关（模型 / 思考 / Research）。
 */
export class Orchestrator {
  readonly config: GuysConfig;
  readonly store: Store;
  readonly router: Router;
  readonly scheduler: Scheduler;
  readonly watchdog: Watchdog;
  readonly policy: Policy;
  readonly workers: Worker[] = [];
  readonly memory: Memory;
  readonly sinks = new Map<ChannelKind, ChannelSink>();
  readonly tools: ReturnType<typeof createDefaultTools>;

  private provider: ModelProvider;
  private readonly workerDeps: WorkerDeps;
  private readonly attachments = new Map<string, TaskAttachment>();
  private readonly pendingHuman = new Map<string, HumanAction>();
  private startedAt = now();

  constructor(config: Partial<GuysConfig> = {}) {
    this.config = loadConfig(config);
    mkdirSync(this.config.dataDir, { recursive: true });

    const journal = new Journal(resolve(this.config.dataDir, 'journal.jsonl'));
    this.store = new Store(journal);
    this.memory = new Memory(this.config.dataDir);
    this.policy = new Policy(this.config.autonomy);

    const provider = createProvider(this.config);
    this.provider = provider;
    const tools = createDefaultTools();
    this.tools = tools;
    log('guys', `provider=${provider.name} model=${provider.model} autonomy=${this.config.autonomy}`, COLORS.cyan);

    const deps: WorkerDeps = {
      store: this.store,
      tools,
      provider,
      policy: this.policy,
      dataDir: this.config.dataDir,
      onStream: (taskId, delta) => this.streamListeners.forEach((fn) => fn(taskId, delta)),
      onFinished: (task) => void this.router.onTaskFinished(task),
      flags: () => this.flags(),
    };
    this.workerDeps = deps;

    for (let i = 0; i < Math.max(1, this.config.concurrency); i++) {
      const name = `worker-${String.fromCharCode(65 + i)}`;
      this.workers.push(new Worker(id('wk'), name, deps));
    }

    this.router = new Router({
      store: this.store,
      provider,
      config: this.config,
      sinks: this.sinks,
      acquireWorker: () => this.workers.find((w) => !w.busy && !w.info.taskId) ?? null,
      memory: () => this.memory.all(),
    });

    this.scheduler = new Scheduler({ store: this.store, router: this.router });
    this.watchdog = new Watchdog(this.store, () => this.workers);
  }

  /* --------------------------- 生命周期 --------------------------- */

  private streamListeners = new Set<(taskId: string, delta: string) => void>();

  onStream(fn: (taskId: string, delta: string) => void): () => void {
    this.streamListeners.add(fn);
    return () => this.streamListeners.delete(fn);
  }

  start(): void {
    this.watchdog.recoverOrphans();
    this.watchdog.start();
    this.scheduler.start();
    this.router.dispatch();
    log('guys', `就绪，${this.workers.length} 个 worker 待命`, COLORS.green);
  }

  stop(): void {
    this.watchdog.stop();
    this.scheduler.stop();
    for (const w of this.workers) w.cancel('系统关闭');
  }

  /* --------------------------- 对外动作 --------------------------- */

  use(sink: ChannelSink): this {
    this.sinks.set(sink.kind, sink);
    return this;
  }

  async submit(text: string, opts: Partial<InboundEvent> = {}): Promise<Task[]> {
    const event: InboundEvent = {
      id: opts.id ?? id('evt'),
      channel: opts.channel ?? 'http',
      threadKey: opts.threadKey ?? 'web:main',
      actor: opts.actor ?? 'user',
      text,
      meta: opts.meta ?? {},
      at: now(),
    };
    return this.router.submit(event);
  }

  approve(approvalId: string, by = 'user', note = ''): boolean {
    const human = this.pendingHuman.get(approvalId);
    if (human) {
      this.pendingHuman.delete(approvalId);
      this.store.write('approval.updated', { id: approvalId, state: 'approved', resolvedAt: now(), resolvedBy: by, note });
      void this.runHuman(human);
      return true;
    }
    return this.router.resolveApproval(approvalId, true, by, note, this.workers);
  }

  reject(approvalId: string, by = 'user', note = ''): boolean {
    const human = this.pendingHuman.get(approvalId);
    if (human) {
      this.pendingHuman.delete(approvalId);
      this.store.write('approval.updated', { id: approvalId, state: 'rejected', resolvedAt: now(), resolvedBy: by, note });
      return true;
    }
    return this.router.resolveApproval(approvalId, false, by, note, this.workers);
  }

  /* --------------------------- 人在工作台里动手 --------------------------- */

  /** 内置终端：在任务工作区里跑一条命令，和 Worker 走同一套策略闸口 */
  async terminal(taskId: string, command: string): Promise<HumanResult> {
    const cmd = command.trim();
    if (!cmd) return { state: 'denied', reason: '空命令' };

    const task = this.store.tasks.get(taskId);
    if (!task) return { state: 'denied', reason: '任务不存在' };
    if (!existsSync(workspacePath(this.config.dataDir, taskId))) return { state: 'denied', reason: '任务工作区还没创建' };

    const action: HumanAction = { taskId, kind: 'shell', command: cmd };
    return this.gate(taskId, { tool: 'shell.run', args: { command: cmd } }, action);
  }

  /** 文件编辑器：改任务工作区里的一个文件 */
  async writeWorkspaceFile(taskId: string, path: string, content: string): Promise<HumanResult> {
    const task = this.store.tasks.get(taskId);
    if (!task) return { state: 'denied', reason: '任务不存在' };
    if (!path.trim()) return { state: 'denied', reason: '缺少路径' };

    const root = workspacePath(this.config.dataDir, taskId);
    const abs = isAbsolute(path) ? path : resolve(root, path);
    const rel = relative(root, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) return { state: 'denied', reason: '路径越界，只能写任务工作区内的文件' };

    const action: HumanAction = { taskId, kind: 'write', path: rel, content };
    return this.gate(taskId, { tool: 'fs.write', args: { path: rel } }, action);
  }

  private async gate(taskId: string, descriptor: { tool: string; args: Record<string, unknown> }, action: HumanAction): Promise<HumanResult> {
    const decision: PolicyDecision = this.policy.decide(descriptor);

    if (decision.verdict === 'deny') return { state: 'denied', reason: decision.reason };

    if (decision.verdict === 'ask') {
      const approval: Approval = {
        id: id('apr'),
        taskId,
        workerId: 'human',
        action: { ...descriptor, risk: decision.risk, summary: summarizeAction(descriptor) },
        decision,
        state: 'pending',
        requestedAt: now(),
      };
      this.store.write('approval.created', approval);
      this.store.write('trace.appended', {
        id: id('tr'),
        taskId,
        workerId: 'human',
        kind: 'approval.requested',
        title: '等待确认',
        body: `${decision.reason}\n${approval.action.summary}`,
        data: { approvalId: approval.id, risk: decision.risk },
        at: now(),
      });
      this.pendingHuman.set(approval.id, action);
      return { state: 'pending', approvalId: approval.id, reason: decision.reason };
    }

    const output = await this.runHuman(action);
    return { state: 'done', output };
  }

  private async runHuman(action: HumanAction): Promise<string> {
    const root = workspacePath(this.config.dataDir, action.taskId);
    let title: string;
    let body: string;

    if (action.kind === 'shell') {
      const command = action.command ?? '';
      title = `$ ${command}`;
      const res = await exec('bash', ['-lc', command], { cwd: root, timeoutMs: 60_000 });
      const text = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      body = `${text || '(无输出)'}\n[exit ${res.code}${res.timedOut ? ' · 超时' : ''}]`;
    } else {
      const rel = action.path ?? '';
      const abs = resolve(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, action.content ?? '', 'utf8');
      title = `写入 ${rel}`;
      body = `已写入 ${Buffer.byteLength(action.content ?? '') } 字节`;
    }

    this.store.write('trace.appended', {
      id: id('tr'),
      taskId: action.taskId,
      workerId: 'human',
      kind: 'tool.result',
      title,
      body,
      at: now(),
    });
    return body;
  }

  cancel(taskId: string): boolean {
    return this.router.cancel(taskId, this.workers);
  }

  /** 手动重试一个失败任务 */
  retry(taskId: string): boolean {
    const task = this.store.tasks.get(taskId);
    if (!task) return false;
    if (task.state !== 'failed' && task.state !== 'blocked') return false;
    this.store.write('task.updated', { id: taskId, state: 'queued', error: undefined, updatedAt: now() });
    this.router.dispatch();
    return true;
  }

  /** 用同样的目标重新开一个任务（新线程，避免被合并进旧任务） */
  async rerun(taskId: string): Promise<Task[]> {
    const task = this.store.tasks.get(taskId);
    if (!task) return [];
    return this.submit(task.goal, {
      channel: task.origin.channel,
      threadKey: `${task.origin.threadKey}:rerun:${now()}`,
      actor: task.origin.actor,
      meta: { rerunOf: taskId, attachments: task.attachments ?? [] },
    });
  }

  /** 人类对结论的反馈，落进日志 */
  feedback(taskId: string, vote: 'up' | 'down'): boolean {
    if (!this.store.tasks.get(taskId)) return false;
    this.store.write('task.feedback', { id: taskId, vote, at: now() });
    return true;
  }

  /* --------------------------- 运行期开关 --------------------------- */

  flags(): RuntimeFlags {
    return { thinking: this.config.thinking, research: this.config.research };
  }

  setFlags(patch: Partial<RuntimeFlags>): RuntimeFlags {
    if (typeof patch.thinking === 'boolean') this.config.thinking = patch.thinking;
    if (typeof patch.research === 'boolean') this.config.research = patch.research;
    const next = this.flags();
    log('guys', `思考=${next.thinking ? '开' : '关'} research=${next.research ? '开' : '关'}`, COLORS.cyan);
    return next;
  }

  /** 可选模型列表：没有 Key 的 provider 标为不可用，并说明原因 */
  models(): ModelOption[] {
    const current = this.config.provider;
    const list: ModelOption[] = (['mock', 'deepseek', 'anthropic'] as ProviderName[]).map((provider) => {
      const key = provider === 'mock' ? undefined : resolveApiKey(provider);
      return {
        provider,
        model: provider === current ? this.config.model : defaultModel(provider),
        available: provider === 'mock' || Boolean(key),
        reason: provider === 'mock' || key ? undefined : '未配置 API Key',
        thinking: provider === 'anthropic',
      };
    });
    return list;
  }

  setModel(provider: ProviderName, model?: string): { ok: boolean; error?: string } {
    if (!['mock', 'deepseek', 'anthropic'].includes(provider)) return { ok: false, error: '未知 provider' };

    const key = provider === 'mock' ? undefined : resolveApiKey(provider);
    if (provider !== 'mock' && !key) return { ok: false, error: `未配置 ${provider} 的 API Key` };

    this.config.provider = provider;
    this.config.model = model?.trim() || defaultModel(provider);
    this.config.apiKey = key;
    this.config.baseUrl = defaultBaseUrl(provider);

    const next = createProvider(this.config);
    this.provider = next;
    this.workerDeps.provider = next;
    this.router.setProvider(next);
    log('guys', `模型切换为 ${next.name} / ${next.model}`, COLORS.cyan);
    return { ok: true };
  }

  /* --------------------------- 附件 --------------------------- */

  /**
   * 收下一个附件，落在 dataDir/attachments。
   * 任务开始时由 Worker 复制进任务工作区，执行体才能用 fs.read 读到。
   */
  addAttachment(input: { name: string; content: string; encoding?: 'utf8' | 'base64' }): TaskAttachment {
    const dir = resolve(this.config.dataDir, 'attachments');
    mkdirSync(dir, { recursive: true });

    const attId = id('att');
    const safe = basename(input.name).replace(/[^\w.\-一-龥]+/g, '_') || 'attachment';
    const file = resolve(dir, `${attId}-${safe}`);
    const buf = input.encoding === 'base64' ? Buffer.from(input.content, 'base64') : Buffer.from(input.content, 'utf8');
    writeFileSync(file, buf);

    const att: TaskAttachment = { id: attId, name: safe, ref: file, bytes: buf.byteLength };
    this.attachments.set(attId, att);
    log('guys', `附件 ${safe}（${att.bytes} 字节）`, COLORS.gray);
    return att;
  }

  getAttachment(attId: string): TaskAttachment | undefined {
    return this.attachments.get(attId);
  }

  listAttachments(): TaskAttachment[] {
    return [...this.attachments.values()];
  }

  status() {
    return {
      ...this.store.summary(),
      uptimeMs: now() - this.startedAt,
      autonomy: this.config.autonomy,
      provider: this.config.provider,
      model: this.config.model,
      concurrency: this.config.concurrency,
      thinking: this.config.thinking,
      research: this.config.research,
      nativeThinking: this.provider.supportsThinking === true,
    };
  }
}
