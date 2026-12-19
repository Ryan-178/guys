import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ChatMessage, Task } from '../types.js';

export interface PromptFlags {
  /** Research 模式：鼓励先查证再动手 */
  research?: boolean;
  /** 扩展思考（提示词模式；provider 原生支持时不需要这一段） */
  thinking?: boolean;
  /** 已复制进工作区的附件文件名 */
  attachments?: string[];
  /** 已启用技能清单（只有名字与用途；正文靠 skill.read 按需拉） */
  skills?: string;
  /** 子 Agent 可选模型清单（agent.delegate 的 model 参数取值） */
  subagents?: string;
  /** 桌面操作能力说明（computer.screen / computer.act；不可用时也会写明原因） */
  computer?: string;
  /** 本会话上文（之前的用户请求与结论），让追问能被正确理解 */
  history?: string;
}

/**
 * Worker 的系统提示。
 *
 * 三个刻意的约束：
 * 1. 先读后写 —— 没有观察过的文件不许直接覆盖；
 * 2. 一次只推进一步 —— 每轮只发必要的最少工具调用，减少盲目批量操作；
 * 3. 明确「停」的条件 —— 完成、需要人、做不到，三种情况都要说清楚，不许自嗨。
 */
/**
 * 项目级指令：对标 Claude Code 的 CLAUDE.md。
 *
 * 读 `GUYS.md` / `AGENTS.md`（工作区根目录），把人的约定带进每一轮的 system prompt。
 * 限制 8KB：这类文件是给人写规则的，不是拿来塞整个文档库的；
 * 超了就截断并在提示里说明，避免「悄悄只读了一半」。
 */
export function projectInstructions(workspace: string): string {
  const names = ['GUYS.md', 'AGENTS.md', 'CLAUDE.md'];
  const parts: string[] = [];
  for (const name of names) {
    try {
      const full = resolve(workspace, name);
      if (!existsSync(full)) continue;
      let text = readFileSync(full, 'utf8');
      if (text.length > 8192) text = `${text.slice(0, 8192)}\n…（超过 8KB 已截断）`;
      parts.push(`<!-- ${name} -->\n${text.trim()}`);
    } catch {
      // 读不了就当没有，不阻塞任务
    }
  }
  return parts.join('\n\n');
}

export function workerSystemPrompt(task: Task, workspace: string, flags: PromptFlags = {}): string {
  const instructions = projectInstructions(workspace);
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
    '4. 三步以上的任务先用 todo.write 写下清单，每完成一步改一次状态；这是给你自己看的，不是给别人看的。',
    '5. 结束时用一段话交付：做了什么、验证了什么、还缺什么。不要罗列文件清单代替结论。',
    '6. 耗时或长期运行的命令（装依赖、构建、起服务、监听、长跑脚本）用 shell.run 的 background:true 放到后台，不要自己加 `&`，也不要在前台干等；拿到任务 id 后继续做别的事。完成会自动通知你，需要时可随时用 shell.output 查看输出（带 waitMs 可等待）、shell.stop 终止。任务结束时仍在运行的后台命令会被清理。',
    '',
    ...(flags.history
      ? [
          '## 本会话上文（用户在同一个会话里继续追问；用它理解「它 / 这个 / 再改一下」指什么，沿用已确认的结论，不要重做已完成的事）',
          flags.history,
          '',
        ]
      : []),
    ...(flags.attachments?.length
      ? [
          '## 本次任务的附件',
          `已放进工作区的 attachments/ 目录：${flags.attachments.join('、')}`,
          '动手前先用 fs.read 读它们；读不到（图片等二进制）就说明你没法看，不要凭空猜内容。',
          '',
        ]
      : []),
    ...(task.cluster
      ? [
          '## 你在一个集群里',
          `- 你的角色：${task.cluster.role}（第 ${task.cluster.index + 1} / ${task.cluster.total} 个执行体）。`,
          `- 同伴：${task.cluster.peers.join('、') || '无'}；工作区是共享的，同伴的产出也会落在这里。`,
          '- 开工前先 ls：同伴已经写好的文件先读，不要重复他已经做完的事，也不要改他正在改的部分。',
          '- 你的产出要落成文件（写清路径），最后有一个汇总者会读这些文件合并结论。',
          '- 结论里明确写：你做了什么、留下了哪个文件、需要同伴或汇总者注意什么。',
          '',
        ]
      : []),
    ...(flags.research
      ? [
          '## Research 模式',
          '- 需要外部事实（版本、接口、报错含义、文档）时先联网查：先用 web.search 找到入口，再对最相关的 1~3 个页面用 web.fetch 读正文。',
          '- 结论里必须给出来源 URL；查不到就明说「没查到」，不要用记忆冒充事实。',
          '- 查证要收敛：搜 1~2 次、抓最多 3 个页面，够回答就停。',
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
    ...(flags.skills
      ? [
          '## 可用技能（skill.list / skill.read）',
          '下面这些是已安装的做法说明书。任务正落在某个技能的范围内时，先 skill.read 读它再动手；',
          '技能里写明的步骤、约束、命令优先于你的默认习惯。没有合适的技能就按常规做，别硬套。',
          flags.skills,
          '',
        ]
      : []),
    ...(flags.subagents
      ? [
          '## 子 Agent 可选模型（agent.delegate 的 model 参数）',
          '遇到可以拆出去的子任务，可以调 agent.delegate 指定子 Agent 用哪个模型：贵模型做规划/收口，便宜快的模型做检索、批量改、跑校验。',
          flags.subagents,
          '',
        ]
      : []),
    ...(flags.computer ? [flags.computer, ''] : []),
    ...(instructions
      ? [
          '## 项目约定（来自工作区的 GUYS.md / AGENTS.md，优先级高于通用习惯）',
          instructions,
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

/**
 * 上下文压缩：保留开头（任务定义）与尾部（最近动作），中间折叠成一条摘要。
 *
 * 图片只保留最近一条带图消息（屏幕一直在变，旧截图既没用又贵）：
 * 其它消息上的 images 在这里剥掉，不会改动传进来的原数组。
 */
export function compactMessages(messages: ChatMessage[], keepTail = 14): ChatMessage[] {
  const base =
    messages.length <= keepTail + 4
      ? messages.slice()
      : [
          ...messages.slice(0, 2),
          {
            role: 'user',
            content: `（前面 ${messages.length - 2 - keepTail} 条中间步骤已压缩：都是工具调用与结果，结论已在后续对话里。继续推进当前目标。）`,
          } satisfies ChatMessage,
          ...messages.slice(-keepTail),
        ];
  let keptImage = false;
  for (let i = base.length - 1; i >= 0; i--) {
    const m = base[i]!;
    if (!m.images?.length) continue;
    if (keptImage) {
      const { images: _drop, ...rest } = m;
      base[i] = rest;
    } else {
      keptImage = true;
    }
  }
  return base;
}

/** 这次压缩折叠掉了多少条；没压缩返回 0 */
export function foldedCount(messages: ChatMessage[], keepTail = 14): number {
  if (messages.length <= keepTail + 4) return 0;
  return messages.length - 2 - keepTail;
}
