import type {
  Approval,
  Artifact,
  PolicyDecision,
  Task,
  ToolCall,
  TraceKind,
  WorkerInfo,
} from '../types.js';
import type { Store } from '../kernel/store.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ModelProvider } from '../types.js';
import { Policy, summarizeAction } from './policy.js';
import { compactMessages, foldedCount, workerSystemPrompt, workerUserPrompt } from './context.js';
import { prepareWorkspace } from '../runtime/workspace.js';
import { id, log, now, safeJson, truncate, estimateTokens, COLORS } from '../kernel/util.js';
import type { ChatMessage } from '../types.js';
import { copyFile, mkdir } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

export interface WorkerDeps {
  store: Store;
  tools: ToolRegistry;
  provider: ModelProvider;
  policy: Policy;
  dataDir: string;
  /** 流式 token 回调，给 SSE 用 */
  onStream?: (taskId: string, delta: string) => void;
  onFinished: (task: Task) => void;
  /** 运行期开关（扩展思考 / Research），由 Orchestrator 提供，可热切换 */
  flags?: () => { thinking: boolean; research: boolean };
}

interface Waiter {
  resolve: (ok: boolean) => void;
}

/**
 * Worker：一个任务的执行体。
 *
 * 它不懂全局，只懂自己这一件事。所有「要不要问人」的判断都下沉到 Policy，
 * 所有「要不要继续」的判断都下沉到预算。Worker 自身只负责循环。
 */
export class Worker {
  readonly info: WorkerInfo;
  private abort?: AbortController;
  private waiters = new Map<string, Waiter>();
  private artifacts: Artifact[] = [];

  constructor(
    readonly id: string,
    readonly name: string,
    private readonly deps: WorkerDeps,
  ) {
    this.info = {
      id,
      name,
      state: 'idle',
      heartbeatAt: now(),
      step: 0,
      tokens: 0,
    };
    this.deps.store.write('worker.updated', this.info);
  }

  get busy(): boolean {
    return this.info.state === 'busy';
  }

  /* ------------------------------------------------------------ */
  /* 主循环                                                        */
  /* ------------------------------------------------------------ */

  async run(task: Task): Promise<void> {
    this.abort = new AbortController();
    this.artifacts = [];
    const startedAt = now();

    this.patchTask(task.id, {
      state: 'running',
      workerId: this.id,
      attempts: task.attempts + 1,
      usage: { ...task.usage, startedAt },
    });
    this.patchWorker({ state: 'busy', taskId: task.id, startedAt, step: 0, tokens: 0, heartbeatAt: startedAt });

    const workspace = await prepareWorkspace(this.deps.dataDir, task);
    const flags = this.deps.flags?.() ?? { thinking: false, research: false };
    const attachmentNames = await stageAttachments(task, workspace);
    const nativeThinking = this.deps.provider.supportsThinking === true;

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: workerSystemPrompt(task, workspace, {
          research: flags.research,
          // provider 原生支持时不要再用提示词逼它「先写理由」，避免两套机制打架
          thinking: flags.thinking && !nativeThinking,
          attachments: attachmentNames,
        }),
      },
      { role: 'user', content: workerUserPrompt(task) },
    ];

    let steps = 0;
    let tokens = 0;
    let finalText = '';
    let failure: string | undefined;
    let completed = false;
    let lastFolded = 0;

    log(this.name, `▶ ${task.title}`, COLORS.cyan);

    try {
      while (true) {
        if (this.abort.signal.aborted) throw new AbortedError();
        if (steps >= task.budget.maxSteps) {
          failure = `达到步数上限（${task.budget.maxSteps} 步），任务未收敛`;
          break;
        }
        if (tokens > task.budget.maxTokens) {
          failure = `超出 token 预算（${tokens} > ${task.budget.maxTokens}）`;
          break;
        }

        steps += 1;
        this.patchWorker({ step: steps, heartbeatAt: now() });
        this.trace(task, 'agent.thinking', `第 ${steps} 步`, '');

        // 上下文压缩：只在折叠量真的变大时留一条痕，避免每步刷屏
        const folded = foldedCount(messages);
        if (folded > lastFolded) {
          this.trace(task, 'system', '上下文压缩', `已折叠 ${folded} 条中间步骤，保留任务定义与最近动作。`);
          lastFolded = folded;
        }

        const res = await this.deps.provider.chat({
          messages: compactMessages(messages),
          tools: this.deps.tools.schemas(),
          signal: this.abort.signal,
          onToken: (delta) => this.deps.onStream?.(task.id, delta),
          thinking: flags.thinking,
        });

        tokens += res.usage.promptTokens + res.usage.completionTokens;
        this.patchWorker({ tokens, heartbeatAt: now() });
        messages.push(res.message);

        if (res.reasoning) {
          this.trace(task, 'agent.thinking', '推理', truncate(res.reasoning, 4000));
        }

        if (res.message.content.trim()) {
          this.trace(task, 'agent.message', '思考', truncate(res.message.content, 4000));
        }

        if (!res.message.toolCalls?.length) {
          finalText = res.message.content.trim();
          completed = true;
          break;
        }

        for (const call of res.message.toolCalls) {
          const output = await this.runTool(task, workspace, call);
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: output });
        }
      }
    } catch (err) {
      if (err instanceof AbortedError) {
        this.finish(task, 'cancelled', { error: '被取消' });
        this.patchWorker({ state: 'idle', taskId: undefined, heartbeatAt: now() });
        return;
      }
      failure = (err as Error).message;
    }

    const endedAt = now();
    if (completed && !failure) {
      const digest = finalText || '任务完成，但没有输出结论。';
      this.finish(task, 'done', {
        result: {
          summary: task.title,
          digest,
          artifacts: this.artifacts,
        },
      });
      this.trace(task, 'worker.report', '完成', digest);
      log(this.name, `✔ ${task.title}`, COLORS.green);
    } else {
      this.finish(task, 'failed', { error: failure ?? '未知错误' });
      this.trace(task, 'worker.report', '失败', failure ?? '未知错误');
      log(this.name, `✖ ${task.title}: ${failure}`, COLORS.red);
    }

    this.patchTask(task.id, { usage: { steps, tokens, startedAt, endedAt } });
    this.patchWorker({ state: 'idle', taskId: undefined, heartbeatAt: now() });

    const latest = this.deps.store.tasks.get(task.id);
    if (latest) this.deps.onFinished(latest);
  }

  /* ------------------------------------------------------------ */
  /* 工具执行 + 策略闸口                                            */
  /* ------------------------------------------------------------ */

  private async runTool(task: Task, workspace: string, call: ToolCall): Promise<string> {
    const tool = this.deps.tools.get(call.name);
    if (!tool) {
      this.trace(task, 'tool.result', call.name, `未知工具：${call.name}`);
      return `工具不存在：${call.name}。可用工具：${this.deps.tools.names().join(', ')}`;
    }

    const args = safeJson<Record<string, unknown>>(call.arguments || '{}', {});
    const decision = this.deps.policy.decide({ tool: call.name, args });

    this.trace(task, 'tool.call', call.name, summarizeAction({ tool: call.name, args }), {
      args: redact(args),
      risk: decision.risk,
      verdict: decision.verdict,
    });

    if (decision.verdict === 'deny') {
      this.trace(task, 'tool.result', call.name, `策略拒绝：${decision.reason}`);
      return `策略拒绝（${decision.risk}）：${decision.reason}。换一种做法，不要重复同样的调用。`;
    }

    if (decision.verdict === 'ask') {
      const approved = await this.askApproval(task, call.name, args, decision);
      if (!approved) {
        this.trace(task, 'tool.result', call.name, '人类拒绝');
        return '人类拒绝了这一步。请给出不需要该动作的替代方案，或直接说明卡在哪里。';
      }
    }

    const ctx = {
      task,
      workspace,
      signal: this.abort!.signal,
      report: (text: string) => this.trace(task, 'system', '进度', text),
    };

    try {
      const result = await tool.run(args, ctx);
      this.collectArtifacts(call.name, args, result.data);
      this.trace(task, 'tool.result', call.name, truncate(result.output, 3000), {
        ok: result.ok,
        ...(result.data ?? {}),
      });
      return result.output;
    } catch (err) {
      const message = (err as Error).message;
      this.trace(task, 'tool.result', call.name, `执行失败：${message}`);
      return `工具执行失败：${message}`;
    }
  }

  private collectArtifacts(tool: string, args: Record<string, unknown>, data?: Record<string, unknown>): void {
    if (tool === 'fs.write' && typeof args.path === 'string') {
      this.artifacts.push({ kind: 'file', title: args.path, ref: args.path });
    }
    if (tool === 'github.pr' && data?.url) {
      this.artifacts.push({ kind: 'pr', title: String(args.title ?? 'Pull Request'), ref: String(data.url) });
    }
    if (tool === 'git.branch' && typeof data?.branch === 'string') {
      this.artifacts.push({ kind: 'branch', title: data.branch, ref: data.branch });
    }
  }

  /* ------------------------------------------------------------ */
  /* 审批                                                          */
  /* ------------------------------------------------------------ */

  private askApproval(
    task: Task,
    tool: string,
    args: Record<string, unknown>,
    decision: PolicyDecision,
  ): Promise<boolean> {
    const approval: Approval = {
      id: id('apr'),
      taskId: task.id,
      workerId: this.id,
      action: { tool, args: redact(args), risk: decision.risk, summary: summarizeAction({ tool, args }) },
      decision,
      state: 'pending',
      requestedAt: now(),
    };

    this.deps.store.write('approval.created', approval);
    this.trace(task, 'approval.requested', '等待确认', `${decision.reason}\n${approval.action.summary}`, {
      approvalId: approval.id,
      risk: decision.risk,
    });
    this.patchTask(task.id, { state: 'waiting_approval' });

    return new Promise<boolean>((resolve) => {
      // 等人审批期间必须继续心跳：否则看门狗会把「正在等人类」误判成「卡死」
      const beat = setInterval(() => this.patchWorker({ heartbeatAt: now() }), 15_000);
      beat.unref?.();

      const done = (ok: boolean) => {
        clearInterval(beat);
        resolve(ok);
      };

      this.waiters.set(approval.id, { resolve: done });
      this.abort!.signal.addEventListener(
        'abort',
        () => {
          if (this.waiters.delete(approval.id)) done(false);
        },
        { once: true },
      );
    });
  }

  /** 由 Orchestrator 调用：人已经做出决定 */
  resolveApproval(approvalId: string, approved: boolean, by: string, note?: string): boolean {
    const waiter = this.waiters.get(approvalId);
    if (!waiter) return false;
    this.waiters.delete(approvalId);

    const approval = this.deps.store.approvals.get(approvalId);
    this.deps.store.write('approval.updated', {
      id: approvalId,
      state: approved ? 'approved' : 'rejected',
      resolvedAt: now(),
      resolvedBy: by,
      note,
    });

    if (approval) {
      const task = this.deps.store.tasks.get(approval.taskId);
      if (task) {
        this.trace(task, 'approval.resolved', approved ? '已放行' : '已拒绝', note ?? `${by} ${approved ? '同意' : '拒绝'}了该动作`);
        if (task.state === 'waiting_approval') this.patchTask(task.id, { state: 'running' });
      }
    }

    waiter.resolve(approved);
    return true;
  }

  cancel(reason = 'cancelled'): void {
    log(this.name, `⏹ ${reason}`, COLORS.yellow);
    this.abort?.abort();
    for (const [, w] of this.waiters) w.resolve(false);
    this.waiters.clear();
  }

  heartbeat(): void {
    if (this.info.state === 'busy') this.patchWorker({ heartbeatAt: now() });
  }

  /* ------------------------------------------------------------ */
  /* 内部写操作                                                     */
  /* ------------------------------------------------------------ */

  private finish(task: Task, state: 'done' | 'failed' | 'cancelled', patch: Partial<Task>): void {
    this.patchTask(task.id, { state, ...patch });
  }

  private patchTask(taskId: string, patch: Partial<Task>): void {
    this.deps.store.write('task.updated', { id: taskId, ...patch, updatedAt: now() });
  }

  private patchWorker(patch: Partial<WorkerInfo>): void {
    Object.assign(this.info, patch);
    this.deps.store.write('worker.updated', { id: this.id, ...patch });
  }

  private trace(task: Task, kind: TraceKind, title: string, body: string, data?: Record<string, unknown>): void {
    this.deps.store.write('trace.appended', {
      id: id('tr'),
      taskId: task.id,
      workerId: this.id,
      kind,
      title,
      body,
      data,
      at: now(),
    });
  }
}

class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortedError';
  }
}

/**
 * 把随任务投递的附件复制进任务工作区。
 * 复制而不是软链：工作区可能被归档、清理，软链会变成死链。
 */
async function stageAttachments(task: Task, workspace: string): Promise<string[]> {
  const list = task.attachments ?? [];
  if (list.length === 0) return [];

  const dir = resolve(workspace, 'attachments');
  await mkdir(dir, { recursive: true });

  const names: string[] = [];
  for (const att of list) {
    const safe = basename(att.name).replace(/[^\w.\-一-龥]+/g, '_') || 'attachment';
    try {
      await copyFile(att.ref, resolve(dir, safe));
      names.push(safe);
    } catch (err) {
      log('worker', `附件复制失败 ${att.name}：${(err as Error).message}`, COLORS.yellow);
    }
  }
  return names;
}

/** 日志里不留完整密钥/长文本 */
function redact(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') {
      if (/key|token|secret|password/i.test(k)) out[k] = '***';
      else out[k] = v.length > 2000 ? `${v.slice(0, 2000)}…` : v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export { estimateTokens };
