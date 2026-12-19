import type { ChatUsage, ModelProvider, Tool } from '../types.js';
import type { ToolRegistry } from './registry.js';
import { argNumber, argString } from './registry.js';
import { runSubagent, pickSubagentTools } from '../agent/subagent.js';

/** 子 Agent 能选的一个模型（由 Orchestrator 从连接 + 内置 provider 现算） */
export interface SubagentModelChoice {
  /** 传给 model 参数的规范写法：`<连接id或provider>/<模型>` */
  ref: string;
  label: string;
  provider: string;
  model: string;
  available: boolean;
  reason?: string;
  connectionId?: string;
}

export interface SubagentModelHandle {
  provider: ModelProvider;
  providerId: string;
  model: string;
  ref: string;
  label: string;
  connectionId?: string;
}

export type SubagentResolveResult = { ok: true; handle: SubagentModelHandle } | { ok: false; error: string };

export interface DelegateToolOptions {
  /** 可选模型清单（每次调用时现算：连接/模型可能刚改过） */
  models: () => SubagentModelChoice[];
  /** 把 model 参数解析成一个可直接调用的 provider */
  resolve: (spec: string) => SubagentResolveResult;
  /** 取工具注册表（子 Agent 的工具从这里按白名单挑） */
  registry: () => ToolRegistry;
  /** 默认模型（model 参数留空时用）的说明，例如 "deepseek / deepseek-chat" */
  defaultLabel: () => string;
  /** 子 Agent 每步用量回传（记账） */
  onUsage?: (u: { provider: string; model: string; connectionId?: string; usage: ChatUsage; taskId: string }) => void;
}

/**
 * `agent.delegate` —— 主 Agent 把一段子任务派给「用另一个模型跑的子 Agent」。
 *
 * 关键点：**用哪个模型是调用参数，不是全局配置**。主模型（比如某家的旗舰）负责规划与收口，
 * 子任务可以派给更便宜/更快的模型（比如 DeepSeek），按任务难度一项一项挑。
 */
export function createDelegateTool(opts: DelegateToolOptions): Tool {
  return {
    risk: 'medium',
    schema: {
      name: 'agent.delegate',
      description:
        '把一段相对独立的子任务交给子 Agent 执行，它有自己的上下文，会用你指定的模型，完成后只返回结论与证据。' +
        '适合：大批量检索/阅读、独立的改造或验证、可并行拆分的调研——中间几十步的试错不会占用你的上下文。' +
        'model 参数选子 Agent 用哪个模型：填「连接id/模型」或「provider/模型」（例如 deepseek/deepseek-chat），' +
        '留空则用默认子 Agent 模型。可用模型清单见系统提示的「子 Agent 可选模型」。' +
        '简单的单步操作（读一个文件、改一处）不要派，自己直接做更快。',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: '交给子 Agent 的完整任务说明：要做什么、范围、验收标准、输出格式。它看不到你的对话，必须自包含。',
          },
          model: {
            type: 'string',
            description: '子 Agent 使用的模型引用（连接id/模型 或 provider/模型）。留空用默认。',
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description:
              '允许子 Agent 使用的工具名列表（可选）。留空 = 只读工具 + 当前文件档位允许的写工具（fs.write / fs.patch）；' +
              '要用 shell.run、git.* 等必须显式列出。agent.delegate 永远不传。',
          },
          maxSteps: { type: 'number', description: '子 Agent 最多执行几步（默认 8，上限 24）。' },
          context: { type: 'string', description: '主任务的一句话背景（可选），帮子 Agent 对齐上下文。' },
        },
        required: ['prompt'],
      },
    },
    async run(args, ctx) {
      const prompt = argString(args, 'prompt').trim();
      if (!prompt) return { ok: false, output: '错误：prompt 不能为空。' };

      const spec = argString(args, 'model').trim();
      let handle: SubagentModelHandle;
      if (spec) {
        const res = opts.resolve(spec);
        if (!res.ok) return { ok: false, output: `错误：${res.error}` };
        handle = res.handle;
      } else {
        const res = opts.resolve('');
        if (!res.ok) return { ok: false, output: `错误：${res.error}` };
        handle = res.handle;
      }

      const requested = Array.isArray(args.tools)
        ? (args.tools as unknown[]).map((t) => String(t)).filter(Boolean)
        : undefined;
      const maxSteps = argNumber(args, 'maxSteps', 8);

      // 每步子 Agent 思考不流式进主 SSE（避免两路输出混在一起），只回传进度与最终结论
      const { tools, ignored } = pickSubagentTools(opts.registry(), requested, ctx.fsProfile);
      ctx.report(`派给子 Agent（${handle.label}），最多 ${Math.min(24, Math.max(1, Math.round(maxSteps)))} 步`);

      try {
        const result = await runSubagent({
          prompt,
          provider: handle.provider,
          tools,
          workspace: ctx.workspace,
          fsProfile: ctx.fsProfile,
          context: argString(args, 'context').trim() || `${ctx.task.title}：${ctx.task.goal}`,
          maxSteps,
          signal: ctx.signal,
          onProgress: (t) => ctx.report(`子 Agent：${t}`),
          onUsage: (usage) =>
            opts.onUsage?.({
              provider: handle.providerId,
              model: handle.model,
              connectionId: handle.connectionId,
              usage,
              taskId: ctx.task.id,
            }),
        });

        const ignoredNote = ignored.length ? `\n（以下工具名不存在或被禁止，已忽略：${ignored.join('、')}）` : '';
        const header =
          `子 Agent 完成（模型 ${handle.label}，${result.steps} 步，` +
          `token ${result.usage.promptTokens + result.usage.completionTokens}）` +
          (result.toolsUsed.length ? `；用过的工具：${result.toolsUsed.join('、')}` : '');
        return {
          ok: true,
          output: `${header}\n\n${result.text}${ignoredNote}`,
          data: {
            model: handle.ref,
            provider: handle.providerId,
            steps: result.steps,
            finish: result.finish,
            usage: result.usage,
            toolsUsed: result.toolsUsed,
          },
        };
      } catch (err) {
        return { ok: false, output: `错误：子 Agent 执行失败：${(err as Error).message}` };
      }
    },
  };
}