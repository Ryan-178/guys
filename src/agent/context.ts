import type { ChatMessage, Task } from '../types.js';

/**
 * Worker 的系统提示。
 *
 * 三个刻意的约束：
 * 1. 先读后写 —— 没有观察过的文件不许直接覆盖；
 * 2. 一次只推进一步 —— 每轮只发必要的最少工具调用，减少盲目批量操作；
 * 3. 明确「停」的条件 —— 完成、需要人、做不到，三种情况都要说清楚，不许自嗨。
 */
export function workerSystemPrompt(task: Task, workspace: string): string {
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
