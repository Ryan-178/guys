import type { ModelProvider, ToolSchema } from '../types.js';
import { safeJson } from '../kernel/util.js';

export interface ClusterRole {
  role: string;
  goal: string;
}

export interface ClusterPlan {
  title: string;
  roles: ClusterRole[];
}

const EMIT_ROLES: ToolSchema = {
  name: 'emit_roles',
  description: '输出集群分工方案。这是唯一允许的回复方式。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '这次集群的一句话标题，不超过 20 字' },
      roles: {
        type: 'array',
        description: '2~4 个角色，互不重叠',
        items: {
          type: 'object',
          properties: {
            role: { type: 'string', description: '角色名，2~6 字，例如 侦察 / 主攻 / 校验' },
            goal: { type: 'string', description: '该角色可独立执行的一句话目标，写清产出文件路径' },
          },
          required: ['role', 'goal'],
        },
      },
    },
    required: ['title', 'roles'],
  },
};

/**
 * 集群分工。
 *
 * 三种角色的职责被刻意分开，因为它们本来就该由不同的人做：
 * 先摸清现状（侦察）→ 再动手（主攻）→ 再验证（校验）。
 * 有模型时让模型按目标定制，没有模型时用这套固定分工 —— 不假装智能。
 */
export async function planCluster(provider: ModelProvider, goal: string, size = 3): Promise<ClusterPlan> {
  const count = Math.max(2, Math.min(4, Math.round(size) || 3));

  if (provider.name !== 'mock') {
    try {
      const res = await provider.chat({
        messages: [
          { role: 'system', content: clusterPrompt(count) },
          { role: 'user', content: goal },
        ],
        tools: [EMIT_ROLES],
        temperature: 0.3,
        maxTokens: 900,
      });

      const call = res.message.toolCalls?.[0];
      if (call) {
        const parsed = safeJson<{ title?: string; roles?: ClusterRole[] }>(call.arguments, {});
        const seen = new Set<string>();
        const roles = (parsed.roles ?? [])
          .filter((r) => r && typeof r.role === 'string' && typeof r.goal === 'string')
          .map((r) => ({ role: r.role.trim().slice(0, 8), goal: r.goal.trim().slice(0, 600) }))
          .filter((r) => {
            if (!r.role || !r.goal) return false;
            const key = r.role.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .slice(0, count);
        if (roles.length >= 2) {
          const title = String(parsed.title ?? '').trim() || brief(goal);
          return { title: title.slice(0, 30), roles };
        }
      }
    } catch {
      // 分工失败不该让整个请求失败：退回固定分工
    }
  }

  return { title: brief(goal), roles: fallbackRoles(goal, count) };
}

function clusterPrompt(count: number): string {
  return [
    '你在为一个「Agent 集群」分工：多个执行体并行干活，共享一块工作区，最后由一个汇总者合并。',
    '',
    `## 要求`,
    `- 给出 ${count} 个角色（2~4 个），职责必须互不重叠，能并行。`,
    '- 每个角色只写一句话目标，必须自洽：执行体看不到这次对话，只看到这句话。',
    '- 每个角色的目标里都要写清它产出什么文件（例如 `recon.md` / `impl.md` / `verify.md`），汇总者靠文件合并。',
    '- 不要安排「等人」的角色，也不要把同一件事拆给两个人。',
    '- 涉及写代码时，最后一定要有一个「校验」角色负责跑构建或测试。',
    '',
    '## 反例',
    '- ❌ 角色 A「分析需求」、角色 B「理解需求」：重复。',
    '- ❌ 角色只写「负责前端」：无法独立执行。',
  ].join('\n');
}

export function fallbackRoles(goal: string, size: number): ClusterRole[] {
  const all: ClusterRole[] = [
    {
      role: '侦察',
      goal: `摸清「${goal}」的现状：先用 ls / read 看清工作区与相关文件，把已知条件、约束、可疑点写进 recon.md，不要动任何代码。`,
    },
    {
      role: '主攻',
      goal: `执行「${goal}」的主体工作：基于 recon.md（有就先读）动手落地，改完把「改了什么、为什么」写进 impl.md。`,
    },
    {
      role: '校验',
      goal: `验证「${goal}」是否真的达成：跑构建或测试、或手工核对关键路径，把通过/失败与失败点写进 verify.md；只验证不改主逻辑。`,
    },
    {
      role: '补位',
      goal: `补「${goal}」的边角：文档、示例、边界条件与错误提示；把补充说明写进 notes.md，不要与主攻改同一处。`,
    },
  ];
  if (size <= 2) return [all[0]!, all[1]!];
  if (size === 3) return [all[0]!, all[1]!, all[2]!];
  return all;
}

/** 汇总者的目标：成员产出都在同一块工作区，靠文件合并 */
export function leadGoal(goal: string, roles: ClusterRole[]): string {
  const files = roles
    .map((r) => /([\w./-]+\.(?:md|txt|json|log))/.exec(r.goal)?.[1])
    .filter(Boolean)
    .slice(0, 4);
  return [
    `汇总集群对「${goal}」的产出：先 ls 看清工作区里同伴留下的文件`,
    files.length ? `（重点读 ${files.join('、')}）` : '',
    '，把各自的结论合成一份最终交付：做了什么、验证结果、还缺什么。',
    '冲突时以「校验」的结论为准；不要重复执行同伴已经做过的工作。',
  ]
    .filter(Boolean)
    .join('');
}

export function brief(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 20 ? `${line.slice(0, 20)}…` : line || '集群任务';
}
