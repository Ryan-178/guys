import type { ChatMessage, ChatUsage, ModelProvider } from '../types.js';
import { estimateTokens } from '../kernel/util.js';

/**
 * 上下文压缩（分层）：
 * 1) microcompact：把较早、较长的工具输出折叠成短摘要；保留工具调用链与最近动作，成本为零。
 * 2) 模型摘要压缩：真正接近上下文阈值时，用一次无工具调用把整段工作压成结构化摘要，
 *    只保留「继续干活需要的技术事实」，避免把几十轮原始工具输出继续塞给模型。
 * 3) 会话级摘要：/compact 把整段多轮对话压成滚动摘要，后续轮次只带摘要 + 之后的新轮次。
 */

export interface MicrocompactResult {
  messages: ChatMessage[];
  /** 被折叠的条数 */
  changed: number;
  savedChars: number;
}

const MICRO_MARK = '较早的工具输出已压缩';

export function microcompactMessages(
  messages: ChatMessage[],
  opts: { keepRecent?: number; maxChars?: number } = {},
): MicrocompactResult {
  const keepRecent = Math.max(0, opts.keepRecent ?? 8);
  const maxChars = Math.max(400, opts.maxChars ?? 1600);
  const cutoff = messages.length - keepRecent;
  if (cutoff <= 0) return { messages: messages.slice(), changed: 0, savedChars: 0 };
  let changed = 0;
  let savedChars = 0;
  const next = messages.map((m, i) => {
    if (i >= cutoff || m.role !== 'tool') return m;
    const text = m.content ?? '';
    if (text.length <= maxChars || text.includes(MICRO_MARK)) return m;
    const head = text.slice(0, Math.floor(maxChars * 0.55));
    const tail = text.slice(-Math.floor(maxChars * 0.25));
    const replacement = `${head}\n…（${MICRO_MARK}：原 ${text.length} 字符；需要时重新调用工具获取）…\n${tail}`;
    changed += 1;
    savedChars += text.length - replacement.length;
    return { ...m, content: replacement };
  });
  return { messages: next, changed, savedChars };
}

export function estimateMessageTokens(messages: ChatMessage[]): number {
  return messages.reduce(
    (n, m) =>
      n +
      estimateTokens(m.content ?? '') +
      (m.toolCalls?.reduce((k, c) => k + estimateTokens(c.name) + estimateTokens(c.arguments), 0) ?? 0) +
      (m.images?.length ? 1200 * m.images.length : 0),
    0,
  );
}

const ROLE_LABEL: Record<string, string> = {
  system: '系统',
  user: '用户',
  assistant: '助手',
  tool: '工具结果',
};

/** 把消息序列展开成给摘要模型看的纯文本（控制长度，保留开头目标与最近进展） */
export function transcriptText(messages: ChatMessage[], maxChars = 48_000): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const label = ROLE_LABEL[m.role] ?? m.role;
    let body = (m.content ?? '').trim();
    if (m.toolCalls?.length) {
      const calls = m.toolCalls
        .map((c) => `${c.name}(${(c.arguments ?? '').slice(0, 500)})`)
        .join('\n');
      body = `${body ? `${body}\n` : ''}调用工具：\n${calls}`;
    }
    if (m.role === 'tool') body = `[${m.name ?? 'tool'}] ${body}`;
    if (m.images?.length) body += `\n（附 ${m.images.length} 张图片）`;
    if (!body) continue;
    parts.push(`### ${label}\n${body}`);
  }
  let text = parts.join('\n\n');
  if (text.length > maxChars) {
    const headLen = Math.floor(maxChars * 0.2);
    const tailLen = maxChars - headLen - 80;
    text = `${text.slice(0, headLen)}\n\n…（中间 ${text.length - headLen - tailLen} 字符已省略）…\n\n${text.slice(-tailLen)}`;
  }
  return text;
}

const SUMMARY_SYSTEM = [
  '你负责压缩一段 Agent 工作上下文，供下一个模型回合继续完成同一任务使用。',
  '只输出摘要正文；不要调用任何工具；不要寒暄；不要编造没发生的事。',
  '必须保留继续工作所需的技术事实，省略重复试探和冗长原文。',
].join('\n');

export function summaryUserPrompt(transcript: string, instruction?: string): string {
  return [
    '请把下面这段工作记录压缩成结构化摘要，使用以下小节（没有就写“无”）：',
    '1. 用户目标与约束',
    '2. 已完成的动作与关键决定',
    '3. 涉及的文件与改动（路径、关键函数/接口/行为）',
    '4. 遇到的报错与修复',
    '5. 验证结果',
    '6. 当前进度与下一步',
    '7. 用户反馈与重要偏好',
    instruction ? `\n额外要求：${instruction}` : '',
    '',
    '<工作记录>',
    transcript,
    '</工作记录>',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface SummarizeResult {
  ok: boolean;
  text: string;
  usage?: ChatUsage;
  error?: string;
}

export async function summarizeWithModel(
  provider: ModelProvider,
  transcript: string,
  opts: { instruction?: string; signal?: AbortSignal; maxTokens?: number } = {},
): Promise<SummarizeResult> {
  try {
    const res = await provider.chat({
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM },
        { role: 'user', content: summaryUserPrompt(transcript, opts.instruction) },
      ],
      tools: [],
      temperature: 0.2,
      maxTokens: opts.maxTokens ?? 1600,
      signal: opts.signal,
    });
    const text = (res.message.content ?? '').trim();
    if (!text) return { ok: false, text: '', usage: res.usage, error: '摘要模型返回空内容' };
    return { ok: true, text, usage: res.usage };
  } catch (err) {
    return { ok: false, text: '', error: (err as Error).message };
  }
}

export interface CompactResult extends SummarizeResult {
  messages?: ChatMessage[];
}

/** 把整段消息压成：system 前缀 + 一条摘要 user 消息（上下文最干净，也不会产生孤立的 tool 消息） */
export async function compactMessagesWithModel(
  provider: ModelProvider,
  messages: ChatMessage[],
  opts: { instruction?: string; signal?: AbortSignal } = {},
): Promise<CompactResult> {
  const systemPrefix = messages.filter((m) => m.role === 'system');
  const conversation = messages.filter((m) => m.role !== 'system');
  if (conversation.length < 2) return { ok: false, text: '', error: '对话太短，不需要压缩' };
  const transcript = transcriptText(conversation);
  const res = await summarizeWithModel(provider, transcript, {
    instruction: opts.instruction,
    signal: opts.signal,
  });
  if (!res.ok) return res;
  const summaryMsg: ChatMessage = {
    role: 'user',
    content: [
      '## 此前工作的压缩摘要（系统自动生成，供你继续完成当前任务）',
      '',
      res.text,
      '',
      '（以上摘要替代了更早的原始消息；其中的事实、决定与文件改动仍然有效。请从中断处继续推进，不要重复已完成的工作。）',
    ].join('\n'),
  };
  return { ...res, messages: [...systemPrefix, summaryMsg] };
}
