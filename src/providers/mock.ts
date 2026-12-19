import type { ChatRequest, ChatResponse, ModelProvider } from '../types.js';
import { estimateTokens } from '../kernel/util.js';

/**
 * 零依赖的本地推理替身。
 *
 * 存在的意义：没有 API Key 也能把「Router → Worker → 工具 → 审批 → 归档」
 * 整条链跑通，方便 CI、演示和自己调 UI。它不假装自己聪明，
 * 只按固定脚本走一条真实的最小闭环：先看，再写，再汇报。
 */
export class MockProvider implements ModelProvider {
  readonly name = 'mock';
  readonly model: string;

  constructor(model = 'guys-mock-1') {
    this.model = model;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const toolNames = req.tools.map((t) => t.name);
    const system = req.messages.find((m) => m.role === 'system')?.content ?? '';
    const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';

    // 规划阶段：Router 只给了 emit_plan 这一个工具
    if (toolNames.includes('emit_plan')) {
      const plan = {
        reply: '收到，我拆一个任务去做，做完给你结论。',
        tasks: [
          {
            title: clip(lastUser, 24) || '处理请求',
            goal: lastUser.slice(0, 400),
            detail: '先了解工作区现状，再产出可交付的结论。',
            priority: 1,
            deps: [],
          },
        ],
      };
      const text = JSON.stringify(plan);
      return {
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'mock_plan', name: 'emit_plan', arguments: text }],
        },
        usage: mockUsage(estimateTokens(system + lastUser), estimateTokens(text)),
        finishReason: 'tool_calls',
      };
    }

    // 上下文摘要调用：无工具 + 系统提示要求压缩；返回结构化摘要，让 /compact 与自动压缩可离线验证
    if (req.tools.length === 0 && system.includes('压缩')) {
      const summary = [
        '## 摘要（mock）',
        '- 目标：按用户要求处理当前任务',
        '- 动作/决定：已浏览工作区并记录任务笔记',
        '- 文件改动：GUYS_NOTES.md（若已生成）',
        '- 报错与修复：无',
        '- 验证：由 mock provider 生成的占位摘要',
        '- 进度/下一步：继续当前目标',
        '- 用户偏好/反馈：无',
      ].join('\n');
      return {
        message: { role: 'assistant', content: summary },
        usage: mockUsage(estimateTokens(system + lastUser), estimateTokens(summary)),
        finishReason: 'stop',
      };
    }

    // 执行阶段：按轮次推进
    const turn = req.messages.filter((m) => m.role === 'assistant').length;
    const stream = (text: string) => {
      if (!req.onToken) return;
      for (const chunk of text.match(/[\s\S]{1,12}/g) ?? []) req.onToken(chunk);
    };

    // 计划模式演示：只读探索 → plan.exit 提交计划 → 用户批准后走正常写入
    const systemText = req.messages.find((m) => m.role === 'system')?.content ?? '';
    const lastMsg = req.messages[req.messages.length - 1];
    const lastTool = lastMsg?.role === 'tool' ? lastMsg.content ?? '' : '';
    if (systemText.includes('当前处于计划模式') && lastTool.includes('用户已批准你的计划')) {
      stream('计划已批准，开始按计划执行。');
      if (turn <= 1) {
        return reply('计划已批准，先确认工作区里的笔记文件。', {
          id: 'mock_call_plan_read',
          name: 'fs.read',
          arguments: JSON.stringify({ path: 'GUYS_NOTES.md' }),
        });
      }
      return reply('计划已批准，开始按计划执行。', {
        id: 'mock_call_plan_write',
        name: 'fs.write',
        arguments: JSON.stringify({
          path: 'GUYS_NOTES.md',
          content: `# Guys 任务笔记\n\n## 目标\n${lastUser}\n\n## 观察\n- 已按批准的计划执行\n- 由 mock provider 生成，用于验证计划模式\n`,
        }),
      });
    }
    if (systemText.includes('当前处于计划模式') && lastTool.includes('用户驳回了计划')) {
      stream('按修改意见调整计划后再提交。');
      return reply('按修改意见调整计划后再提交。', {
        id: 'mock_call_plan_retry',
        name: 'plan.exit',
        arguments: JSON.stringify({
          plan: `## 目标\n${lastUser}\n\n## 步骤\n1. 读取现有文件（如存在）\n2. 写入 GUYS_NOTES.md\n3. 汇报结果\n\n## 验证\n- 确认 GUYS_NOTES.md 内容\n（已根据你的意见调整）`,
        }),
      });
    }


    if (turn === 0) {
      stream('先看一下工作区里有什么。');
      return reply('先看一下工作区里有什么。', {
        id: 'mock_call_1',
        name: 'fs.list',
        arguments: JSON.stringify({ path: '.' }),
      });
    }

    if (turn === 1) {
      if (systemText.includes('当前处于计划模式') && toolNames.includes('plan.exit')) {
        stream('探索完成，提交实施计划等待批准。');
        return reply('探索完成，提交实施计划等待批准。', {
          id: 'mock_call_plan',
          name: 'plan.exit',
          arguments: JSON.stringify({
            plan: `## 目标\n${lastUser}\n\n## 步骤\n1. 列出工作区文件\n2. 读取已有笔记（如存在）\n3. 写入 GUYS_NOTES.md\n\n## 验证\n- 确认 GUYS_NOTES.md 已生成`,
          }),
        });
      }
      stream('先读一下已有的笔记（如果存在），避免覆盖没看过的内容。');
      return reply('先读一下已有的笔记（如果存在），避免覆盖没看过的内容。', {
        id: 'mock_call_read',
        name: 'fs.read',
        arguments: JSON.stringify({ path: 'GUYS_NOTES.md' }),
      });
    }

    if (turn === 2) {
      stream('把这次任务的目标和观察记成一份笔记。');
      return reply('把这次任务的目标和观察记成一份笔记。', {
        id: 'mock_call_2',
        name: 'fs.write',
        arguments: JSON.stringify({
          path: 'GUYS_NOTES.md',
          content: `# Guys 任务笔记\n\n## 目标\n${lastUser}\n\n## 观察\n- 工作区已扫描\n- 由 mock provider 生成，用于验证执行链\n`,
        }),
      });
    }

    const final = [
      '我已经把这次任务跑完了。',
      '',
      `目标是：${lastUser.slice(0, 200)}`,
      '',
      '做了什么：',
      '1. 扫描了当前工作区，确认了可写范围；',
      '2. 把目标与观察写进了 `GUYS_NOTES.md`；',
      '3. 等待你确认下一步方向。',
    ].join('\n');
    stream(final);
    return {
      message: { role: 'assistant', content: final },
      usage: mockUsage(120, estimateTokens(final)),
      finishReason: 'stop',
    };
  }
}

function reply(content: string, call: { id: string; name: string; arguments: string }): ChatResponse {
  return {
    message: { role: 'assistant', content, toolCalls: [call] },
    usage: mockUsage(80, estimateTokens(content)),
    finishReason: 'tool_calls',
  };
}

/** 假模型也要给人看：标题截断时留省略号，别把词从中间劈开 */
function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/**
 * 假模型也要有缓存行为，否则「缓存命中率」这类面板在演示里永远是 0。
 * 按 55% 命中、5% 写入模拟一个典型的多轮会话。
 */
function mockUsage(prompt: number, completion: number): {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
} {
  const cacheRead = Math.round(prompt * 0.55);
  const cacheWrite = Math.round(prompt * 0.05);
  return {
    promptTokens: Math.max(0, prompt - cacheRead - cacheWrite),
    completionTokens: completion,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}
