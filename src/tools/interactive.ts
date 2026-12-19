import type { AskQuestion, AskQuestionOption, Tool } from '../types.js';

/**
 * 交互工具：
 * - plan.enter / plan.exit：计划模式（只读探索 → 提交计划 → 用户批准后执行）
 * - ask.user：执行中向用户提 1~4 道选择题，收集选择或补充回答
 *
 * 真正的暂停/恢复与审批记录由 Worker 提供回调完成，工具本身只负责校验参数和表达结果。
 */

function cleanQuestions(raw: unknown): { questions: AskQuestion[]; error?: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { questions: [], error: 'questions 必须是非空数组（1~4 题）' };
  const questions: AskQuestion[] = [];
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const question = String(row.question ?? '').trim().slice(0, 500);
    if (!question) continue;
    const optsRaw = Array.isArray(row.options) ? row.options : [];
    const options: AskQuestionOption[] = [];
    for (const opt of optsRaw.slice(0, 4)) {
      if (typeof opt === 'string') {
        const label = opt.trim().slice(0, 80);
        if (label) options.push({ label });
        continue;
      }
      if (!opt || typeof opt !== 'object') continue;
      const o = opt as Record<string, unknown>;
      const label = String(o.label ?? '').trim().slice(0, 80);
      if (!label) continue;
      const description = o.description != null ? String(o.description).trim().slice(0, 240) : undefined;
      options.push({ label, ...(description ? { description } : {}) });
    }
    if (options.length < 2) return { questions: [], error: '每道题至少给 2 个选项（用户仍可自由填写其他答案）' };
    const header = row.header != null ? String(row.header).trim().slice(0, 24) : undefined;
    questions.push({
      ...(header ? { header } : {}),
      question,
      ...(row.multiSelect === true ? { multiSelect: true } : {}),
      options: options.slice(0, 4),
    });
  }
  if (!questions.length) return { questions: [], error: '没有有效的题目' };
  return { questions };
}

export const planEnterTool: Tool = {
  risk: 'low',
  schema: {
    name: 'plan.enter',
    description:
      '进入计划模式：只读探索并产出实施计划，提交给用户批准后才动手。' +
      '适合多文件改动、有多种方案、或有架构取舍的任务；简单问答、单步改动不要用。',
    parameters: { type: 'object', properties: {} },
  },
  async run(_args, ctx) {
    if (ctx.planMode) return { ok: true, output: '已经处于计划模式中，继续只读探索即可。' };
    if (!ctx.enterPlanMode) return { ok: false, output: '当前环境不支持计划模式。' };
    ctx.enterPlanMode();
    return {
      ok: true,
      output:
        '已进入计划模式。\n接下来只能只读探索：读文件、搜索、查资料、调用 agent.delegate(type: "explore") 或向用户提问。\n' +
        '不要尝试修改文件或执行命令；把方案想清楚后调用 plan.exit 提交实施计划，由用户批准后才会切回正常执行。',
      data: { planMode: true },
    };
  },
};

export const planExitTool: Tool = {
  risk: 'low',
  schema: {
    name: 'plan.exit',
    description:
      '计划模式下完成探索后，提交实施计划给用户审批。计划要写清：目标理解、涉及文件、分步实施方式、验证方法、风险与备选方案。' +
      '用户批准后会自动切回正常执行；被驳回时按反馈修改后再用本工具提交。不要用 ask.user 问“计划行不行”，审批用本工具。',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: '完整的实施计划（Markdown）' },
      },
      required: ['plan'],
    },
  },
  async run(args, ctx) {
    if (!ctx.planMode) return { ok: false, output: '当前不在计划模式，不需要提交计划；请直接用正常工具推进任务。' };
    const plan = typeof args.plan === 'string' ? args.plan.trim() : '';
    if (plan.length < 20) return { ok: false, output: '计划太短了。请写清步骤、涉及文件、验证方式，再调用 plan.exit。' };
    if (plan.length > 20_000) return { ok: false, output: '计划超过 20000 字符，请精简到可执行的关键步骤。' };
    if (!ctx.submitPlan) return { ok: false, output: '当前环境不支持计划审批。' };
    const decision = await ctx.submitPlan(plan);
    if (decision.approved) {
      return {
        ok: true,
        output: '用户已批准你的计划。已切回正常执行模式，现在按计划开始实施，并在每一步验证结果。',
        data: { approved: true, plan },
      };
    }
    return {
      ok: true,
      output: `用户驳回了计划${decision.feedback ? `，修改意见：${decision.feedback}` : '（未填写具体意见）'}。\n请根据意见调整计划（必要时继续只读调研），再调用 plan.exit 提交。`,
      data: { approved: false, feedback: decision.feedback ?? '', plan },
    };
  },
};

export const askUserTool: Tool = {
  risk: 'low',
  schema: {
    name: 'ask.user',
    description:
      '执行中向用户提出 1~4 道选择题（可单选或多选），用于澄清模糊需求、让用户在方案之间做决定。' +
      '用户总能自由填写“其他”答案。不要用本工具问“计划能不能通过”（用 plan.exit），也不要拿它问能自己查清的事。' +
      '如果你推荐某个选项，把它放在第一位并在 label 末尾加“(Recommended)”。',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: '题目列表，1~4 题',
          items: {
            type: 'object',
            properties: {
              header: { type: 'string', description: '简短标签（2~8 字）' },
              question: { type: 'string', description: '要问用户的问题' },
              multiSelect: { type: 'boolean', description: '是否允许多选' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: '选项文案（简短）' },
                    description: { type: 'string', description: '选项说明（可选）' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['question', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
  async run(args, ctx) {
    const parsed = cleanQuestions(args.questions);
    if (parsed.error) return { ok: false, output: `参数错误：${parsed.error}` };
    if (!ctx.askUser) return { ok: false, output: '当前环境不支持向用户提问，请基于合理假设继续并在结论里说明。' };
    const answer = await ctx.askUser(parsed.questions);
    if (!answer.answered) {
      return {
        ok: true,
        output: '用户跳过了这个问题，没有给出回答。不要反复追问；基于合理默认继续，并在最终结论里写明你的假设。',
        data: { answered: false, questions: parsed.questions },
      };
    }
    return {
      ok: true,
      output: `用户的回答：\n${answer.text || '（用户没有填写具体内容，按默认方案继续）'}`,
      data: { answered: true, text: answer.text, questions: parsed.questions },
    };
  },
};

export { cleanQuestions };
