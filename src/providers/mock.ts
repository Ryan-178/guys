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

    // 执行阶段：按轮次推进
    const turn = req.messages.filter((m) => m.role === 'assistant').length;
    const stream = (text: string) => {
      if (!req.onToken) return;
      for (const chunk of text.match(/[\s\S]{1,12}/g) ?? []) req.onToken(chunk);
    };

    if (turn === 0) {
      stream('先看一下工作区里有什么。');
      return reply('先看一下工作区里有什么。', {
        id: 'mock_call_1',
        name: 'fs.list',
        arguments: JSON.stringify({ path: '.' }),
      });
    }

    if (turn === 1) {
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
