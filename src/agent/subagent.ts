import type { ChatMessage, ChatUsage, FsProfile, ModelProvider, Tool, ToolContext, ToolSchema } from '../types.js';
import type { ToolRegistry } from '../tools/registry.js';

/**
 * 子 Agent：主 Agent 通过 `agent.delegate` 把一段相对独立的任务派出去，
 * 用**另一套模型**（用户/主 Agent 自己选）在独立上下文里跑完，只把结论交回来。
 *
 * 为什么要有它：
 * - 上下文隔离：子任务中间几十步的试错不污染主对话（主模型上下文是最贵的资源）；
 * - 模型分工：主模型用强推理的（规划、收口），子任务用便宜快的（搜文件、批量改、跑测试）——
 *   这一步选哪家的模型由主 Agent 在调用时决定，不用改全局配置；
 * - 并行：主 Agent 可以一口气发起多个 delegate（批量检索/批量改造）。
 *
 * 安全边界：
 * - 子 Agent **没有** agent.delegate，不能再往下派（防递归爆炸）；
 * - 可用工具默认是一份只读白名单，fsProfile=read-only 时连写工具也不给；
 *   主 Agent 想给更多工具，必须在 tools 参数里显式点名（未知/越权名字会被忽略并回告）；
 * - 步数硬上限（默认 8、最多 24），每一步都检查父任务的 AbortSignal；
 * - 每步 token 用量逐条回传记账（kind=subagent），不是「免费调用」。
 */

export const SUBAGENT_READ_TOOLS = [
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
];
export const SUBAGENT_WRITE_TOOLS = ['fs.write', 'fs.patch'];

export interface SubagentRunOptions {
  prompt: string;
  provider: ModelProvider;
  tools: Tool[];
  workspace: string;
  fsProfile?: FsProfile;
  /** general：普通执行子 Agent；explore：只读探索代理（只回结论与证据） */
  kind?: 'general' | 'explore';
  /** 主任务的一句话背景（任务标题 / 目标），帮子 Agent 对齐上下文 */
  context?: string;
  maxSteps?: number;
  signal?: AbortSignal;
  onToken?: (delta: string) => void;
  onProgress?: (text: string) => void;
  onUsage?: (usage: ChatUsage) => void;
}

export interface SubagentRunResult {
  text: string;
  steps: number;
  usage: ChatUsage;
  toolsUsed: string[];
  finish: 'done' | 'max_steps' | 'aborted' | 'empty';
}

export const SUBAGENT_HARD_MAX_STEPS = 24;

export function subagentSystemPrompt(
  workspace: string,
  fsProfile: FsProfile = 'workspace-write',
  context?: string,
  kind: 'general' | 'explore' = 'general',
): string {
  return [
    kind === 'explore'
      ? '你是主 Agent 派出来的探索型子 Agent：只读调研代码与资料，把结论和证据带回去，不修改任何文件。'
      : '你是主 Agent 派出来的子 Agent，只负责完成交给你的这一段任务。',
    context ? `主任务背景：${context}` : '',
    `工作目录：${workspace}；文件访问档位：${fsProfile}。`,
    '工作方式：',
    kind === 'explore'
      ? '- 先定位再读：用 fs.list / fs.search / fs.read 快速缩小范围，不要漫无目的地逐文件读。'
      : '- 直接动手做事（读文件、搜资料、必要时改文件），不要反问，不要在开头复述任务。',
    kind === 'explore'
      ? '- 只读：不要尝试写入、执行命令或修改任何东西；需要改文件的结论请交给主 Agent。'
      : '- 改已有文件前必须先 fs.read，局部修改优先 fs.edit。',
    '- 结论先行，带证据：文件路径、关键行号、关键片段/命令输出摘要。不要贴大段原文。',
    '- 你不能再把任务转交给别的 Agent；做完即止，不要顺手扩大范围。',
    '- 确实做不到时，直接说卡在哪里、试过什么、需要主 Agent 补什么。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 按白名单挑出子 Agent 能用的工具实例（agent.delegate 永远排除，防递归） */
export function pickSubagentTools(
  registry: ToolRegistry,
  requested: string[] | undefined,
  fsProfile: FsProfile = 'workspace-write',
  opts: { readOnlyOnly?: boolean } = {},
): { tools: Tool[]; ignored: string[] } {
  const effectiveProfile: FsProfile = opts.readOnlyOnly ? 'read-only' : fsProfile;
  const allowed = new Set([
    ...SUBAGENT_READ_TOOLS,
    ...(effectiveProfile === 'read-only' ? [] : SUBAGENT_WRITE_TOOLS),
  ]);
  const names: string[] = [];
  const ignored: string[] = [];
  if (requested && requested.length) {
    for (const raw of requested) {
      const n = String(raw).trim();
      if (!n || n === 'agent.delegate') {
        ignored.push(n);
        continue;
      }
      if (!registry.has(n)) {
        ignored.push(n);
        continue;
      }
      if (opts.readOnlyOnly) {
        // 探索代理 / 计划模式：只读是硬边界，点名了写工具也不给
        if (!SUBAGENT_READ_TOOLS.includes(n)) {
          ignored.push(n);
          continue;
        }
        names.push(n);
        continue;
      }
      if (!allowed.has(n)) {
        // 没在白名单里的（git.push / shell.run / github.* / office.* 等）需要主 Agent 显式点名；
        // requested 本身就是显式点名，所以只要注册表里有就放行。
        names.push(n);
        continue;
      }
      names.push(n);
    }
  } else {
    for (const n of allowed) if (registry.has(n)) names.push(n);
  }
  const seen = new Set<string>();
  const tools: Tool[] = [];
  for (const n of names) {
    if (seen.has(n)) continue;
    seen.add(n);
    const t = registry.get(n);
    if (t) tools.push(t);
  }
  return { tools, ignored };
}

export function sumUsage(a: ChatUsage, b: ChatUsage): ChatUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
    cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
    reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
  };
}

const EMPTY_USAGE: ChatUsage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

function toolCtx(
  base: { workspace: string; fsProfile?: FsProfile; signal: AbortSignal; planMode?: boolean },
  report: (t: string) => void,
): () => ToolContext {
  // 子 Agent 没有 Task 记录（不落 store、不占 worker），工具里只用到 workspace / signal / fsProfile / fileState / report
  const fakeTask = { id: 'subagent', title: 'subagent' } as unknown as ToolContext['task'];
  const fileState = new Map();
  return () => ({
    task: fakeTask,
    workspace: base.workspace,
    signal: base.signal,
    fsProfile: base.fsProfile,
    planMode: base.planMode,
    fileState,
    report,
  });
}

export async function runSubagent(opts: SubagentRunOptions): Promise<SubagentRunResult> {
  const kind = opts.kind ?? 'general';
  const maxSteps = Math.max(1, Math.min(SUBAGENT_HARD_MAX_STEPS, opts.maxSteps ?? (kind === 'explore' ? 6 : 8)));
  const usage: ChatUsage = { ...EMPTY_USAGE };
  const toolsUsed: string[] = [];
  const schemas: ToolSchema[] = opts.tools.map((t) => t.schema);
  const messages: ChatMessage[] = [
    { role: 'system', content: subagentSystemPrompt(opts.workspace, opts.fsProfile, opts.context, kind) },
    { role: 'user', content: opts.prompt },
  ];

  const makeCtx = toolCtx(
    {
      workspace: opts.workspace,
      fsProfile: opts.fsProfile,
      signal: opts.signal ?? new AbortController().signal,
      planMode: kind === 'explore' || opts.fsProfile === 'read-only',
    },
    (text) => opts.onProgress?.(text),
  );

  let steps = 0;
  let lastText = '';

  while (steps < maxSteps) {
    if (opts.signal?.aborted) {
      return { text: lastText, steps, usage, toolsUsed, finish: 'aborted' };
    }
    steps += 1;
    const res = await opts.provider.chat({
      messages,
      tools: schemas,
      signal: opts.signal,
      onToken: opts.onToken,
    });
    usage.promptTokens += res.usage.promptTokens;
    usage.completionTokens += res.usage.completionTokens;
    usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + (res.usage.cacheReadTokens ?? 0);
    usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (res.usage.cacheWriteTokens ?? 0);
    usage.reasoningTokens = (usage.reasoningTokens ?? 0) + (res.usage.reasoningTokens ?? 0);
    opts.onUsage?.(res.usage);
    messages.push(res.message);

    if (!res.message.toolCalls?.length) {
      lastText = res.message.content.trim();
      return { text: lastText || '（子 Agent 没有给出文本结论）', steps, usage, toolsUsed, finish: lastText ? 'done' : 'empty' };
    }

    for (const call of res.message.toolCalls) {
      const tool = opts.tools.find((t) => t.schema.name === call.name);
      if (!tool) {
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: `错误：子 Agent 没有工具 ${call.name}` });
        continue;
      }
      if (opts.signal?.aborted) {
        return { text: lastText, steps, usage, toolsUsed, finish: 'aborted' };
      }
      if (!toolsUsed.includes(call.name)) toolsUsed.push(call.name);
      let parsedArgs: Record<string, unknown> = {};
      try {
        const raw = call.arguments?.trim();
        const v = raw ? JSON.parse(raw) : {};
        parsedArgs = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
      } catch {
        parsedArgs = {};
      }
      try {
        const out = await tool.run(parsedArgs, makeCtx());
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: out.output });
      } catch (err) {
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: `错误：${(err as Error).message}` });
      }
    }
  }

  // 步数耗尽：拿最后一条 assistant 文本（如果有）当结论，并明确标注没收敛
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
  const partial = lastAssistant?.content.trim() ?? '（子 Agent 达到步数上限，没有产出结论）';
  return { text: `${partial}\n\n（子 Agent 达到步数上限 ${maxSteps}，可能尚未完成）`, steps, usage, toolsUsed, finish: 'max_steps' };
}