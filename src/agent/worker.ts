import type {
  Approval,
  Artifact,
  FailureKind,
  PolicyDecision,
  Task,
  ToolCall,
  TraceKind,
  WorkerInfo,
} from '../types.js';
import type { Store } from '../kernel/store.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ModelProvider, ProviderName } from '../types.js';
import { costOf } from '../kernel/pricing.js';
import { Policy, summarizeAction } from './policy.js';
import { compactMessages, environmentSnapshot, foldedCount, workerSystemPrompt, workerUserPrompt } from './context.js';
import { compactMessagesWithModel, estimateMessageTokens, microcompactMessages } from './compact.js';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { backgroundNoticeText } from '../runtime/background.js';
import { prepareWorkspace, stageAttachments } from '../runtime/workspace.js';
import { id, log, now, safeJson, truncate, estimateTokens, COLORS } from '../kernel/util.js';
import type { AskQuestion, ChatMessage, FileReadState, RiskLevel } from '../types.js';

export interface WorkerDeps {
  store: Store;
  tools: ToolRegistry;
  provider: ModelProvider;
  policy: Policy;
  dataDir: string;
  /** 流式 token 回调，给 SSE 用 */
  onStream?: (taskId: string, delta: string) => void;
  onFinished: (task: Task) => void;
  /** 工具钩子：preToolUse 可拦截，postToolUse 用来看/收尾 */
  hooks?: () => import('../kernel/hooks.js').HookRunner | undefined;
  /** 已启用技能的清单（名字 + 用途），每轮现取，装了新技能不用重启 */
  skillsSummary?: () => string;
  /** 文件策略档位（read-only / workspace-write / full），每轮现取，热切换立即生效 */
  fsProfile?: () => import('../types.js').FsProfile;
  /** 子 Agent 可选模型清单（写进系统提示，供主 Agent 调 agent.delegate 时选择） */
  subagentModels?: () => string;
  /** 桌面操作能力说明（computer.screen / computer.act）；不传则不注入这段提示 */
  computer?: () => string;
  /** 后台任务池：完成通知注入 + 收尾清理 */
  background?: import('../runtime/background.js').BackgroundTasks;
  /** 运行期开关（扩展思考 / Research），由 Orchestrator 提供，可热切换 */
  flags?: () => { thinking: boolean; research: boolean; selfCheck?: boolean };
  /** 长期记忆检索：按当前任务目标召回可能相关的事实 */
  memory?: (query: string) => string[] | Promise<string[]>;
  /**
   * 远端执行时，审批不在这里等人，而是交给节点代理转给服务端。
   * 本地 Worker 不传这个钩子，行为完全不变。
   */
  requestApproval?: (
    approval: Approval,
    signal: AbortSignal,
  ) => Promise<{ approved: boolean; by: string; note?: string }>;
  /**
   * 每次模型调用后回调：用量账本在这里落一条。
   * 传 usage 原样交给对方计价，Worker 自己不重复算一遍。
   */
  onUsage?: (input: {
    kind: 'task' | 'selfcheck' | 'subagent';
    taskId: string;
    provider: string;
    model: string;
    connectionId?: string;
    usage: import('../types.js').ChatUsage;
  }) => void;
}

interface HumanDecision {
  approved: boolean;
  note?: string;
}

interface Waiter {
  resolve: (decision: HumanDecision) => void;
}

interface ToolRuntimeState {
  planMode: boolean;
  fileState: Map<string, FileReadState>;
}

/** 计划模式（只读探索阶段）允许调用的工具：其余工具一律拒绝 */
export const PLAN_MODE_TOOLS = new Set([
  'fs.read',
  'fs.list',
  'fs.search',
  'git.status',
  'git.diff',
  'web.search',
  'web.fetch',
  'skill.list',
  'skill.read',
  'office.read',
  'asr.status',
  'computer.screen',
  'shell.list',
  'shell.output',
  'todo.write',
  'agent.delegate',
  'ask.user',
  'plan.enter',
  'plan.exit',
]);

/**
 * Worker：一个任务的执行体。
 *
 * 它不懂全局，只懂自己这一件事。所有「要不要问人」的判断都下沉到 Policy，
 * 所有「要不要继续」的判断都下沉到预算。Worker 自身只负责循环。
 */
export class Worker {
  readonly info: WorkerInfo;
  private abort?: AbortController;
  private systemAbort = false;
  private pausedMs = 0;
  private pauseStart = 0;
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
    this.systemAbort = false;
    this.artifacts = [];
    this.pausedMs = 0;
    this.pauseStart = 0;
    const startedAt = now();

    const planApproved = task.plan?.state === 'approved';
    const initialPlanMode =
      !planApproved &&
      (task.planMode === true ||
        task.plan?.state === 'exploring' ||
        task.plan?.state === 'awaiting_approval' ||
        task.plan?.state === 'rejected');
    const state: ToolRuntimeState = { planMode: initialPlanMode, fileState: new Map() };

    this.patchTask(task.id, {
      state: 'running',
      workerId: this.id,
      attempts: task.attempts + 1,
      ...(initialPlanMode ? { planMode: true } : {}),
      usage: { ...task.usage, startedAt, contextWindow: task.budget.maxTokens },
    });
    this.patchWorker({ state: 'busy', taskId: task.id, startedAt, step: 0, tokens: 0, heartbeatAt: startedAt });

    const workspace = await prepareWorkspace(this.deps.dataDir, task);
    const flags = this.deps.flags?.() ?? { thinking: false, research: false };
    const attachmentNames = await stageAttachments(task, workspace);
    const nativeThinking = this.deps.provider.supportsThinking === true;
    // 长模型调用可能超过看门狗的 120 秒阈值：心跳必须独立于「每一步」继续跳
    const beat = setInterval(() => this.patchWorker({ heartbeatAt: now() }), 15_000);
    beat.unref?.();

    let memoryText = '';
    try {
      const query = `${task.title} ${task.goal} ${(task.history ?? '').slice(-1200)}`.slice(0, 2000);
      const facts = (await this.deps.memory?.(query)) ?? [];
      const lines = facts
        .filter((f) => typeof f === 'string' && f.trim())
        .slice(0, 12)
        .map((f) => `- ${f.trim()}`);
      memoryText = lines.join('\n').slice(0, 3000);
    } catch {
      memoryText = '';
    }

    let messages: ChatMessage[] = [
      {
        role: 'system',
        content: workerSystemPrompt(task, workspace, {
          research: flags.research,
          // provider 原生支持时不要再用提示词逼它「先写理由」，避免两套机制打架
          thinking: flags.thinking && !nativeThinking,
          attachments: attachmentNames,
          skills: this.deps.skillsSummary?.() ?? '',
          subagents: this.deps.subagentModels?.() ?? '',
          computer: this.deps.computer?.() ?? '',
          history: task.history ?? '',
          env: environmentSnapshot(workspace),
          memory: memoryText,
          planMode: initialPlanMode,
        }),
      },
      { role: 'user', content: workerUserPrompt(task) },
    ];

    let steps = 0;
    let tokens = 0;
    let costUsd = 0;
    let selfChecked = false;
    let finalText = '';
    let failure: string | undefined;
    let completed = false;
    let lastFolded = 0;
    let compactions = 0;

    log(this.name, `▶ ${task.title}`, COLORS.cyan);

    try {
      // Claude Code 风格的生命周期钩子：sessionStart 只在新会话第一轮跑，userPromptSubmit 每轮都跑
      const hooks = this.deps.hooks?.();
      if (hooks) {
        if (!task.history) {
          const startRes = hooks.sessionStart(`${task.title}：${task.goal.slice(0, 300)}`, workspace);
          if (startRes.output) {
            messages.push({ role: 'user', content: `（sessionStart 钩子输出，仅作背景）\n${startRes.output}` });
            this.trace(task, 'system', '钩子', `sessionStart：${startRes.output.slice(0, 300)}`);
          }
        }
        const submitRes = hooks.userPromptSubmit(task.goal, workspace);
        if (submitRes.output) {
          messages.push({ role: 'user', content: `（userPromptSubmit 钩子输出）\n${submitRes.output}` });
          this.trace(task, 'system', '钩子', `userPromptSubmit：${submitRes.output.slice(0, 300)}`);
        }
        if (submitRes.blocked) {
          throw new Error(`用户提示词钩子阻止：${submitRes.reason}`);
        }
      }

      while (true) {
        if (this.abort.signal.aborted) throw new AbortedError();
        if (steps >= task.budget.maxSteps) {
          failure = `达到步数上限（${task.budget.maxSteps} 步），任务未收敛`;
          break;
        }
        // 等人类审批的时间不算执行时间，否则人离开 20 分钟回来，任务已经被自己的预算判死
        if (now() - startedAt - this.pausedMs > task.budget.maxWallMs) {
          failure = `超过任务最长执行时间（${Math.round(task.budget.maxWallMs / 60000)} 分钟）`;
          break;
        }
        steps += 1;
        this.patchWorker({ step: steps, heartbeatAt: now() });
        this.trace(task, 'agent.thinking', `第 ${steps} 步`, '');

        // 后台任务完成通知：在下一轮模型调用前作为一条系统消息塞进上下文，不用模型轮询
        const notices = this.deps.background?.drainNotices(task.id) ?? [];
        for (const done of notices) {
          const text = backgroundNoticeText(done, this.deps.background?.readOutput(done.id) ?? '');
          messages.push({ role: 'user', content: text });
          this.trace(task, 'system', '后台任务结束', `${done.id} · ${done.state} · ${done.command.slice(0, 120)}`);
        }

        // 1) microcompact：较早的长工具输出折叠成短摘要，不调用模型、不丢动作链
        if (messages.length > 16) {
          const micro = microcompactMessages(messages, { keepRecent: 8, maxChars: 1800 });
          if (micro.changed > 0) {
            messages = micro.messages;
            this.trace(task, 'system', '上下文压缩', `折叠了 ${micro.changed} 条较早的工具输出（约省 ${micro.savedChars} 字符）。`);
          }
        }

        // 2) 模型摘要压缩：接近当前模型上下文窗口阈值时，把整段工作压成结构化摘要
        const limit = Math.max(16_000, task.budget.maxTokens || 1_000_000);
        let estimated = estimateMessageTokens(messages);
        if (estimated > limit * 0.78 && messages.length > 6 && compactions < 6) {
          try {
            const hookRes = this.deps.hooks?.()?.preCompact(`上下文约 ${estimated} tokens，接近窗口 ${limit}`, workspace);
            const compacted = await compactMessagesWithModel(this.deps.provider, messages, {
              instruction: hookRes?.output ?? '',
              signal: this.abort.signal,
            });
            if (compacted.ok && compacted.messages) {
              messages = compacted.messages;
              compactions += 1;
              if (compacted.usage) {
                const cu = compacted.usage;
                tokens += cu.promptTokens + cu.completionTokens + (cu.cacheReadTokens ?? 0) + (cu.cacheWriteTokens ?? 0);
                costUsd += costOf(this.deps.provider.name as ProviderName, this.deps.provider.model, cu).total;
                this.deps.onUsage?.({
                  kind: 'task',
                  taskId: task.id,
                  provider: this.deps.provider.name,
                  model: this.deps.provider.model,
                  usage: cu,
                });
              }
              estimated = estimateMessageTokens(messages);
              this.patchTask(task.id, {
                usage: { steps, tokens, costUsd, compactions, contextTokens: estimated, contextWindow: limit },
              });
              this.trace(task, 'system', '上下文压缩', `上下文接近上限，已用模型摘要压缩到约 ${estimated} tokens（第 ${compactions} 次）。`);
            } else {
              this.trace(task, 'system', '上下文压缩', `模型摘要不可用，退回静态裁剪：${compacted.error ?? '未知错误'}`);
            }
          } catch (err) {
            this.trace(task, 'system', '上下文压缩', `模型摘要失败，退回静态裁剪：${(err as Error).message.slice(0, 160)}`);
          }
        }

        // 3) 兜底静态折叠（只在真的超过阈值时留一条痕）
        const folded = foldedCount(messages);
        if (folded > lastFolded) {
          this.trace(task, 'system', '上下文压缩', `已折叠 ${folded} 条中间步骤，保留任务定义与最近动作。`);
          lastFolded = folded;
        }

        const res = await this.deps.provider.chat({
          messages: fitContext(messages, task.budget.maxTokens),
          tools: this.toolsFor(state.planMode),
          signal: this.abort.signal,
          onToken: (delta) => this.deps.onStream?.(task.id, delta),
          thinking: flags.thinking,
        });

        const usageTotal =
          res.usage.promptTokens +
          res.usage.completionTokens +
          (res.usage.cacheReadTokens ?? 0) +
          (res.usage.cacheWriteTokens ?? 0);
        tokens += usageTotal;
        // 上下文进度 = 这次请求真正带进去的 token（输入 + 缓存），不是累计账单
        const contextTokens =
          res.usage.promptTokens + (res.usage.cacheReadTokens ?? 0) + (res.usage.cacheWriteTokens ?? 0);
        costUsd += costOf(
          this.deps.provider.name as ProviderName,
          this.deps.provider.model,
          res.usage,
        ).total;
        this.deps.onUsage?.({
          kind: 'task',
          taskId: task.id,
          provider: this.deps.provider.name,
          model: this.deps.provider.model,
          usage: res.usage,
        });
        this.patchWorker({ tokens, heartbeatAt: now() });
        // 实时把用量/上下文写回任务：界面上的进度条每步都动，而不是等结束才蹦一下
        this.patchTask(task.id, {
          usage: { steps, tokens, costUsd, contextTokens, contextWindow: task.budget.maxTokens, compactions },
        });
        messages.push(res.message);

        if (res.reasoning) {
          this.trace(task, 'agent.thinking', '推理', truncate(res.reasoning, 4000));
        }

        if (res.message.content.trim()) {
          this.trace(task, 'agent.message', '思考', truncate(res.message.content, 4000));
        }

        if (!res.message.toolCalls?.length) {
          const candidate = res.message.content.trim();

          // 自检：先让模型自己判一次「这个结论站不站得住」，不过就带着意见重来一轮。
          // 只做一次，防止自我怀疑无限循环；mock 模型不做（它没有判断力）。
          if (flags.selfCheck && !selfChecked && candidate && this.deps.provider.name !== 'mock') {
            selfChecked = true;
            const check = await this.selfCheck(task, messages, candidate);
            this.trace(task, 'system', '自检', check.note);
            this.patchTask(task.id, { selfCheck: check });
            if (!check.ok) {
              messages.push({ role: 'user', content: `自检意见：${check.note}。请补齐后再给结论。` });
              continue;
            }
          }

          finalText = candidate;
          completed = true;
          break;
        }

        // 工具结果里的图片（computer.screen 的截图等）在所有 tool 消息之后，作为一条 user 消息进下一轮：
        // OpenAI Chat 的 tool 消息只能带文本，Anthropic/Gemini/Responses 同样把图片放在 user 内容里
        const toolImages: import('../types.js').ChatImage[] = [];
        for (const call of res.message.toolCalls) {
          const result = await this.runTool(task, workspace, call, state);
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: result.output });
          if (result.images?.length) toolImages.push(...result.images);
        }
        if (toolImages.length) {
          messages.push({
            role: 'user',
            content: `（上面工具返回的最新屏幕截图，共 ${toolImages.length} 张；坐标以截图左上角为原点，单位是截图像素。）`,
            images: toolImages.slice(0, 4),
          });
        }
      }
    } catch (err) {
      if (err instanceof AbortedError) {
        clearInterval(beat);
        // 系统级中止：任务状态由 Watchdog 决定（重排 / 失败），这里只负责退出执行体
        if (!this.systemAbort) this.finish(task, 'cancelled', { error: '被取消' });
        this.patchWorker({ state: 'idle', taskId: undefined, heartbeatAt: now() });
        return;
      }
      failure = (err as Error).message;
    }

    clearInterval(beat);
    // 任务收尾：它名下的后台进程一并清理，避免留下孤儿；有残留时留一条系统记录
    const leftoverBg = this.deps.background?.stopAllForTask(task.id) ?? 0;
    if (leftoverBg > 0) {
      this.trace(task, 'system', '后台任务清理', `任务结束时还有 ${leftoverBg} 个后台命令在跑，已一并终止。`);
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
      const stopRes = this.deps.hooks?.()?.stop(digest, workspace, `task=${task.id}`);
      if (stopRes?.output) this.trace(task, 'system', '钩子', `stop：${stopRes.output.slice(0, 500)}`);
    } else {
      const reason = failure ?? '未知错误';
      this.finish(task, 'failed', { error: reason, failureKind: classifyFailure(reason) });
      this.trace(task, 'worker.report', '失败', reason);
      log(this.name, `✖ ${task.title}: ${failure}`, COLORS.red);
      const stopRes = this.deps.hooks?.()?.stop(reason, workspace, `task=${task.id} failed`);
      if (stopRes?.output) this.trace(task, 'system', '钩子', `stop：${stopRes.output.slice(0, 500)}`);
    }

    this.patchTask(task.id, { usage: { steps, tokens, costUsd, startedAt, endedAt, compactions } });
    this.deps.policy.clearSession(task.id);
    this.patchWorker({ state: 'idle', taskId: undefined, heartbeatAt: now() });

    const latest = this.deps.store.tasks.get(task.id);
    if (latest) this.deps.onFinished(latest);
  }

  /** 计划模式下只暴露只读工具与计划/提问工具，减少 token 浪费也避免误调写工具 */
  private toolsFor(planMode: boolean): import('../types.js').ToolSchema[] {
    const all = this.deps.tools.schemas();
    if (!planMode) return all;
    return all.filter((t) => PLAN_MODE_TOOLS.has(t.name));
  }

  /* ------------------------------------------------------------ */
  /* 工具执行 + 策略闸口                                            */
  /* ------------------------------------------------------------ */

  private async runTool(
    task: Task,
    workspace: string,
    call: ToolCall,
    state: ToolRuntimeState,
  ): Promise<{ output: string; images?: import('../types.js').ChatImage[] }> {
    const tool = this.deps.tools.get(call.name);
    if (!tool) {
      this.trace(task, 'tool.result', call.name, `未知工具：${call.name}`);
      return { output: `工具不存在：${call.name}。可用工具：${this.deps.tools.names().join(', ')}` };
    }

    const args = safeJson<Record<string, unknown>>(call.arguments || '{}', {});
    const planDenied = state.planMode && !PLAN_MODE_TOOLS.has(call.name);
    const decision: PolicyDecision = planDenied
      ? {
          verdict: 'deny',
          risk: tool.risk,
          reason: `当前处于计划模式（只读探索阶段），不能调用 ${call.name}；请只读调研后用 plan.exit 提交计划。`,
        }
      : this.deps.policy.decide({ tool: call.name, args, session: task.id, workspace });

    this.trace(task, 'tool.call', call.name, summarizeAction({ tool: call.name, args }), {
      args: redact(args),
      risk: decision.risk,
      verdict: decision.verdict,
    });

    if (planDenied) {
      this.trace(task, 'tool.result', call.name, `计划模式只读：${decision.reason}`);
      return {
        output: `计划模式只读：${decision.reason} 请继续只读探索；方案明确后调用 plan.exit 把计划交给用户批准，批准后工具会自动恢复。`,
      };
    }

    // 钩子排在策略之前：用户的 preToolUse 能拦住策略允许的动作（例如「禁写 package.json」）
    const hooks = this.deps.hooks?.();
    if (hooks) {
      const pre = hooks.pre(call.name, args, workspace);
      if (pre.blocked) {
        this.trace(task, 'tool.result', call.name, `钩子阻止：${pre.reason}`);
        return { output: `钩子阻止（preToolUse）：${pre.reason}。换一种做法，或先说明为什么必须这么做。` };
      }
      if (pre.output) this.trace(task, 'system', '钩子', pre.output);
    }

    if (decision.verdict === 'deny') {
      this.trace(task, 'tool.result', call.name, `策略拒绝：${decision.reason}`);
      return { output: `策略拒绝（${decision.risk}）：${decision.reason}。换一种做法，不要重复同样的调用。` };
    }

    if (decision.verdict === 'ask') {
      const human = await this.askApproval(task, call.name, args, decision);
      if (!human.approved) {
        this.trace(task, 'tool.result', call.name, '人类拒绝');
        return { output: '人类拒绝了这一步。请给出不需要该动作的替代方案，或直接说明卡在哪里。' };
      }
    }

    const ctx = {
      task,
      workspace,
      signal: this.abort!.signal,
      fsProfile: state.planMode || this.deps.fsProfile?.() === 'read-only' ? 'read-only' : this.deps.fsProfile?.(),
      planMode: state.planMode,
      fileState: state.fileState,
      enterPlanMode: () => {
        if (state.planMode) return;
        state.planMode = true;
        this.patchTask(task.id, {
          planMode: true,
          plan: { state: 'exploring', updatedAt: now() },
        });
        this.trace(task, 'system', '计划模式', '进入只读探索；完成后调用 plan.exit 提交计划，等待用户批准。');
      },
      submitPlan: async (plan: string): Promise<{ approved: boolean; feedback?: string }> => {
        if (!state.planMode) return { approved: false, feedback: '当前不在计划模式' };
        this.patchTask(task.id, {
          planMode: true,
          plan: { state: 'awaiting_approval', content: plan, updatedAt: now() },
        });
        this.trace(task, 'system', '实施计划', truncate(plan, 6000));
        const human = await this.requestHuman(
          task,
          {
            tool: 'plan.exit',
            args: { plan },
            risk: 'low',
            summary: '提交实施计划，等待你批准',
          },
          {
            title: '等待批准计划',
            reason: '计划模式：请审阅实施计划。批准后切回正常执行；拒绝时可在备注里写修改意见。',
          },
        );
        if (human.approved) {
          state.planMode = false;
          this.patchTask(task.id, {
            planMode: false,
            plan: { state: 'approved', content: plan, updatedAt: now() },
          });
          this.trace(task, 'system', '计划已批准', '已切回正常执行模式，开始按计划实施。');
          return { approved: true };
        }
        this.patchTask(task.id, {
          planMode: true,
          plan: { state: 'rejected', content: plan, feedback: human.note, updatedAt: now() },
        });
        this.trace(task, 'system', '计划被驳回', human.note || '用户拒绝了该计划');
        return { approved: false, feedback: human.note };
      },
      askUser: async (questions: AskQuestion[]): Promise<{ answered: boolean; text: string }> => {
        const preview = questions
          .map((q, i) => `${i + 1}. ${q.question}`)
          .join('\n')
          .slice(0, 500);
        const human = await this.requestHuman(
          task,
          {
            tool: 'ask.user',
            args: { questions },
            risk: 'low',
            summary: `向用户提问（${questions.length} 题）：${questions[0]?.question?.slice(0, 80) ?? ''}`,
          },
          { title: '等待你的回答', reason: preview || '模型提出了选择题，请选择或填写回答。' },
        );
        return { answered: human.approved, text: human.note ?? '' };
      },
      report: (text: string) => this.trace(task, 'system', '进度', text),
    };

    try {
      const result = await tool.run(args, ctx);
      if (hooks) {
        const note = hooks.post(call.name, args, workspace, result.output);
        if (note) this.trace(task, 'system', '钩子', note);
      }
      // fs.patch 改了文件之后刷新文件状态：后续 fs.edit 允许继续改，但整文件覆盖仍需重新完整读
      if (call.name === 'fs.patch' && result.ok && Array.isArray(result.data?.ops)) {
        for (const op of result.data.ops as Array<{ path?: string; to?: string }>) {
          const rel = op.to ?? op.path;
          if (!rel) continue;
          try {
            const abs = resolve(workspace, rel);
            const info = statSync(abs);
            state.fileState.set(abs, { mtimeMs: info.mtimeMs, size: info.size, readAt: now(), full: false });
          } catch {
            // 删除类操作或路径不存在：忽略
          }
        }
      }
      this.collectArtifacts(call.name, args, result.data);
      this.trace(task, 'tool.result', call.name, truncate(result.output, 3000), {
        ok: result.ok,
        ...(result.data ?? {}),
        ...(result.images?.length ? { images: result.images.length } : {}),
      });
      return { output: result.output, images: result.images };
    } catch (err) {
      const message = (err as Error).message;
      this.trace(task, 'tool.result', call.name, `执行失败：${message}`);
      return { output: `工具执行失败：${message}` };
    }
  }

  private collectArtifacts(tool: string, args: Record<string, unknown>, data?: Record<string, unknown>): void {
    if ((tool === 'fs.write' || tool === 'fs.edit') && typeof args.path === 'string') {
      this.artifacts.push({ kind: 'file', title: args.path, ref: args.path });
    }
    if (tool === 'fs.patch' && Array.isArray(data?.ops)) {
      for (const op of data.ops as Array<{ path?: string; to?: string }>) {
        const p = op.to ?? op.path;
        if (p) this.artifacts.push({ kind: 'file', title: p, ref: p });
      }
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
  ): Promise<HumanDecision> {
    return this.requestHuman(
      task,
      {
        tool,
        args: redact(args),
        risk: decision.risk,
        summary: summarizeAction({ tool, args }),
      },
      { title: '等待确认', reason: decision.reason },
    );
  }

  /** 统一的人类交互：策略审批 / 计划审批 / ask.user 都走这里，暂停任务并等待回答 */
  private requestHuman(
    task: Task,
    action: Approval['action'],
    opts: { title: string; reason: string },
  ): Promise<HumanDecision> {
    const approval: Approval = {
      id: id('apr'),
      taskId: task.id,
      workerId: this.id,
      action,
      decision: { verdict: 'ask', risk: action.risk ?? 'medium', reason: opts.reason },
      state: 'pending',
      requestedAt: now(),
    };

    this.deps.store.write('approval.created', approval);
    this.trace(task, 'approval.requested', opts.title, `${opts.reason}\n${action.summary}`, {
      approvalId: approval.id,
      risk: action.risk,
      tool: action.tool,
    });
    this.patchTask(task.id, { state: 'waiting_approval' });
    this.pauseStart = now();

    if (this.deps.requestApproval) {
      const signal = this.abort!.signal;
      return this.deps
        .requestApproval(approval, signal)
        .then((decision) => {
          this.resumeClock();
          this.deps.store.write('approval.updated', {
            id: approval.id,
            state: decision.approved ? 'approved' : 'rejected',
            resolvedAt: now(),
            resolvedBy: decision.by,
            note: decision.note,
          });
          this.patchTask(task.id, { state: 'running' });
          return { approved: decision.approved, note: decision.note };
        })
        .catch(() => {
          this.resumeClock();
          this.patchTask(task.id, { state: 'running' });
          return { approved: false };
        });
    }

    return new Promise<HumanDecision>((resolve) => {
      // 等人审批期间必须继续心跳：否则看门狗会把「正在等人类」误判成「卡死」
      const beat = setInterval(() => this.patchWorker({ heartbeatAt: now() }), 15_000);
      beat.unref?.();

      const done = (decision: HumanDecision) => {
        clearInterval(beat);
        this.resumeClock();
        resolve(decision);
      };

      this.waiters.set(approval.id, { resolve: done });
      this.abort!.signal.addEventListener(
        'abort',
        () => {
          if (this.waiters.delete(approval.id)) done({ approved: false });
        },
        { once: true },
      );
    });
  }

  private resumeClock(): void {
    if (!this.pauseStart) return;
    this.pausedMs += now() - this.pauseStart;
    this.pauseStart = 0;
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
        let title = approved ? '已放行' : '已拒绝';
        if (approval.action.tool === 'ask.user') title = approved ? '已回答' : '已跳过';
        if (approval.action.tool === 'plan.exit') title = approved ? '已批准计划' : '已驳回计划';
        this.trace(task, 'approval.resolved', title, note ?? `${by} ${approved ? '同意' : '拒绝'}了该动作`);
        if (task.state === 'waiting_approval') this.patchTask(task.id, { state: 'running' });
      }
    }

    waiter.resolve({ approved, note });
    return true;
  }

  cancel(reason = 'cancelled', system = false): void {
    if (system) this.systemAbort = true;
    log(this.name, `⏹ ${reason}`, COLORS.yellow);
    this.abort?.abort();
    for (const [, w] of this.waiters) w.resolve({ approved: false });
    this.waiters.clear();
  }

  heartbeat(): void {
    if (this.info.state === 'busy') this.patchWorker({ heartbeatAt: now() });
  }

  /* ------------------------------------------------------------ */
  /* 内部写操作                                                     */
  /* ------------------------------------------------------------ */

  /** 一次性的结论自检，输出必须短，不能把预算花在自我表扬上 */
  private async selfCheck(
    task: Task,
    messages: ChatMessage[],
    conclusion: string,
  ): Promise<{ ok: boolean; note: string }> {
    try {
      const res = await this.deps.provider.chat({
        messages: [
          ...messages.slice(0, 2),
          { role: 'assistant', content: conclusion },
          {
            role: 'user',
            content: [
              '请审视你刚给出的结论：它是否证明了目标真的完成了？',
              '只回一行：`OK` 或 `NG: <一句话原因 + 还缺什么>`。不要解释过程。',
            ].join('\n'),
          },
        ],
        tools: [],
        temperature: 0,
        maxTokens: 160,
        signal: this.abort?.signal,
      });
      this.deps.onUsage?.({
        kind: 'selfcheck',
        taskId: task.id,
        provider: this.deps.provider.name,
        model: this.deps.provider.model,
        usage: res.usage,
      });
      const text = res.message.content.trim();
      if (/^ok\b/i.test(text)) return { ok: true, note: '自检通过' };
      const note = text.replace(/^ng[:：]?\s*/i, '').slice(0, 200) || '自检未通过，但没给出原因';
      return { ok: false, note };
    } catch (err) {
      return { ok: true, note: `自检调用失败，按通过处理：${(err as Error).message.slice(0, 80)}` };
    }
  }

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

/**
 * 失败归因：把「报错原文」压成一个可统计的类别。
 * 不做智能推断，只认几类高频特征；认不出就老实写 unknown。
 */
export function classifyFailure(message: string): FailureKind {
  const text = message.toLowerCase();
  if (/401|403|unauthorized|forbidden|api key|permission denied|权限/.test(text)) return 'permission';
  if (/429|rate limit|quota|context length|max_tokens|token 预算|超出.*预算/.test(text)) return 'budget';
  if (/provider|openai|anthropic|gemini|grok|deepseek|model|502|503|500/.test(text)) return 'model';
  if (/enoent|eacces|econnrefused|enotfound|fetch failed|network|timeout|超时|域名解析/.test(text)) return 'environment';
  if (/obsolete|歧义|不清楚|需求|goal/.test(text)) return 'requirement';
  return 'unknown';
}


/**
 * 按 token 预算装上下文：先用常规压缩，仍超就把尾部留得更短；
 * 最后兜底裁剪超长单条消息。上下文窗口来自 models.dev（未知时是 1M），一般不会走到最后一步。
 */
export function fitContext(messages: ChatMessage[], limitTokens: number): ChatMessage[] {
  const limit = Math.max(16_000, limitTokens || 1_000_000);
  const estimate = (list: ChatMessage[]) =>
    list.reduce(
      (n, m) =>
        n +
        estimateTokens(m.content ?? '') +
        (m.toolCalls?.reduce((k, c) => k + estimateTokens(c.name) + estimateTokens(c.arguments), 0) ?? 0) +
        (m.images?.length ? 1200 * m.images.length : 0),
      0,
    );
  if (estimate(messages) <= limit * 0.8) return compactMessages(messages);
  for (const keepTail of [10, 6, 3]) {
    const compacted = compactMessages(messages, keepTail);
    if (estimate(compacted) <= limit * 0.8) return compacted;
  }
  const compacted = compactMessages(messages, 2);
  if (estimate(compacted) <= limit * 0.92) return compacted;
  const budget = Math.floor((limit * 0.9) / Math.max(1, compacted.length));
  return compacted.map((m) => {
    const tokens = estimateTokens(m.content ?? '');
    if (tokens <= budget) return m;
    const keep = Math.max(400, Math.floor(((m.content ?? '').length * budget) / Math.max(1, tokens)));
    const text = m.content ?? '';
    return { ...m, content: `${text.slice(0, Math.floor(keep * 0.6))}\n…（超出上下文窗口，中间已裁剪）…\n${text.slice(-Math.floor(keep * 0.4))}` };
  });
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
