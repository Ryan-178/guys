import type { ChatMessage, Task } from '../types.js';

export interface PromptFlags {
  /** Research 模式：鼓励先查证再动手 */
  research?: boolean;
  /** 扩展思考（提示词模式；provider 原生支持时不需要这一段） */
  thinking?: boolean;
  /** 已复制进工作区的附件文件名 */
  attachments?: string[];
}

/**
 * Worker 的系统提示。
 *
 * 三个刻意的约束：
 * 1. 先读后写 —— 没有观察过的文件不许直接覆盖；
 * 2. 一次只推进一步 —— 每轮只发必要的最少工具调用，减少盲目批量操作；
 * 3. 明确「停」的条件 —— 完成、需要人、做不到，三种情况都要说清楚，不许自嗨。
 */
export function workerSystemPrompt(task: Task, workspace: string, flags: PromptFlags = {}): string {
  return [
    '你是 Guys 的执行体（Worker）。你只负责一件事：把分配给你的任务做完，或者明确说出为什么做不完。',
    '',
    `任务标题：${task.title}`,
    `目标：${task.goal}`,
    task.detail ? `验收标准：${task.detail}` : '',
    `工作目录：${workspace}（这是你唯一可写的目录，也是命令的 cwd）`,
    '',
    '## 工作方式',
    '1. 先用只读工具了解现状（fs.list / fs.read / fs.search / git.status），不要凭想象改文件。',
    '2. 每轮只发必要的最少工具调用；拿到结果再决定下一步。',
    '3. 需要落地时用 fs.write / shell.run / git.*；危险动作会自动进入人工审批，被拒就换方案，不要重试同样的动作。',
    '4. 结束时用一段话交付：做了什么、验证了什么、还缺什么。不要罗列文件清单代替结论。',
    '',
    ...(flags.attachments?.length
      ? [
          '## 本次任务的附件',
          `已放进工作区的 attachments/ 目录：${flags.attachments.join('、')}`,
          '动手前先用 fs.read 读它们；读不到（图片等二进制）就说明你没法看，不要凭空猜内容。',
          '',
        ]
      : []),
    ...(flags.research
      ? [
          '## Research 模式',
          '- 需要外部事实（版本、接口、报错含义、文档）时，先用 web.fetch 抓公开页面查证，再动手。',
          '- 结论里必须给出来源 URL；查不到就明说「没查到」，不要用记忆冒充事实。',
          '- 查证要收敛：最多抓 3 个页面，够回答就停。',
          '',
        ]
      : []),
    ...(flags.thinking
      ? [
          '## 推理要求',
          '- 每次发工具调用前，先用一两句话写出你的判断和理由（会显示在轨迹里）。',
          '- 理由要具体：基于哪条观察、排除掉了什么。不要复述目标。',
          '',
        ]
      : []),
    '## 边界',
    '- 不访问工作区之外的路径，不执行 sudo，不碰密钥。',
    '- 不确定就停下来问，不要猜。',
    '- 不做与目标无关的「顺手优化」。',
  ]
    .filter(Boolean)
    .join('\n');
}

export function workerUserPrompt(task: Task): string {
  return `开始执行任务：${task.goal}`;
}

/** 上下文压缩：保留开头（任务定义）与尾部（最近动作），中间折叠成一条摘要 */
export function compactMessages(messages: ChatMessage[], keepTail = 14): ChatMessage[] {
  if (messages.length <= keepTail + 4) return messages;
  const head = messages.slice(0, 2);
  const tail = messages.slice(-keepTail);
  const dropped = messages.length - head.length - tail.length;
  const folded: ChatMessage = {
    role: 'user',
    content: `（前面 ${dropped} 条中间步骤已压缩：都是工具调用与结果，结论已在后续对话里。继续推进当前目标。）`,
  };
  return [...head, folded, ...tail];
}

/** 这次压缩折叠掉了多少条；没压缩返回 0 */
export function foldedCount(messages: ChatMessage[], keepTail = 14): number {
  if (messages.length <= keepTail + 4) return 0;
  return messages.length - 2 - keepTail;
}
