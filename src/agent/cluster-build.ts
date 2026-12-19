import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ChannelKind, Cluster, Task, TaskAttachment, TaskBudget } from '../types.js';
import type { Store } from '../kernel/store.js';
import { id, now } from '../kernel/util.js';
import { clusterWorkspace } from '../runtime/workspace.js';
import type { ClusterPlan } from './cluster.js';
import { leadGoal } from './cluster.js';

export interface BuildClusterOptions {
  channel?: ChannelKind;
  threadKey?: string;
  actor?: string;
  attachments?: TaskAttachment[];
  /** 所属会话：追问时还能接着这个集群的结果聊 */
  conversationId?: string;
  /** 任务预算（上下文窗口上限随模型走） */
  budget?: TaskBudget;
  /** 追问时带上的会话上文 */
  history?: string;
}

/** 集群工作区的分工说明，人和执行体都能读 */
export function roster(title: string, goal: string, roles: Array<{ role: string; goal: string }>): string {
  return [
    `# 集群：${title}`,
    '',
    `- 目标：${goal}`,
    `- 模式：多执行体共享工作区并行，最后由「汇总」合并`,
    '',
    '## 分工',
    ...roles.map((r, i) => `${i + 1}. **${r.role}** — ${r.goal}`),
    '',
    '## 约定',
    '- 所有角色共享这一个目录，产出落成文件，不要覆盖同伴正在改的文件。',
    '- 动手前先 `ls` 看一眼同伴留下了什么。',
    '- 汇总者读这些文件合并结论，冲突时以「校验」的结论为准。',
  ].join('\n');
}

/**
 * 把一份已经定好的集群分工落成任务与集群账本（不调模型）。
 * Router 在模型自行决定「用集群」时调用它；Orchestrator.formCluster 也复用它。
 */
export function buildClusterFromPlan(
  store: Store,
  dataDir: string,
  plan: ClusterPlan,
  goal: string,
  opts: BuildClusterOptions = {},
): { cluster: Cluster; tasks: Task[] } {
  const channel = opts.channel ?? 'http';
  const threadKey = opts.threadKey ?? `${channel}:main`;
  const actor = opts.actor ?? 'user';
  const at = now();
  const roles = plan.roles;
  const clusterId = id('clu');
  const workspace = clusterWorkspace(dataDir, clusterId);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(resolve(workspace, 'GUYS_CLUSTER.md'), roster(plan.title, goal, roles), 'utf8');

  const peers = roles.map((r) => r.role);
  const attachments = opts.attachments ?? [];
  const maxTokens = opts.budget?.maxTokens ?? 1_000_000;
  const budget = opts.budget ?? { maxSteps: 24, maxTokens, maxWallMs: 15 * 60 * 1000 };

  const members: Task[] = roles.map((r, index) => ({
    id: id('task'),
    title: `${r.role} · ${plan.title}`.slice(0, 40),
    goal: r.goal,
    origin: { channel, threadKey, eventId: clusterId, actor },
    priority: 1,
    state: 'queued',
    deps: [],
    attempts: 0,
    budget: { ...budget },
    usage: { steps: 0, tokens: 0, contextWindow: maxTokens },
    tags: ['cluster', r.role],
    attachments: attachments.length ? attachments : undefined,
    cluster: { id: clusterId, role: r.role, index, total: roles.length, peers: peers.filter((p) => p !== r.role) },
    conversationId: opts.conversationId,
    history: opts.history,
    workspace,
    createdAt: at,
    updatedAt: at,
  }));

  const lead: Task = {
    id: id('task'),
    title: `汇总 · ${plan.title}`.slice(0, 40),
    goal: leadGoal(goal, roles),
    detail: '汇总同伴留下的文件，给出一份可直接交付的结论；不要重复执行同伴的工作。',
    origin: { channel, threadKey, eventId: clusterId, actor },
    priority: 1,
    state: 'queued',
    deps: members.map((m) => m.id),
    attempts: 0,
    budget: { ...budget },
    usage: { steps: 0, tokens: 0, contextWindow: maxTokens },
    tags: ['cluster', '汇总'],
    cluster: { id: clusterId, role: '汇总', index: roles.length, total: roles.length + 1, peers },
    conversationId: opts.conversationId,
    history: opts.history,
    workspace,
    createdAt: at,
    updatedAt: at,
  };

  for (const task of [...members, lead]) store.write('task.created', task);

  const cluster: Cluster = {
    id: clusterId,
    title: plan.title,
    goal,
    workspace,
    state: 'running',
    strategy: 'role',
    members: members.map((t, i) => ({ taskId: t.id, role: roles[i]!.role, index: i })),
    leadTaskId: lead.id,
    createdAt: at,
    updatedAt: at,
  };
  store.write('cluster.created', cluster);

  for (const t of members) {
    store.write('trace.appended', {
      id: id('tr'),
      taskId: t.id,
      kind: 'system',
      title: '集群分工',
      body: `你在帮同一个目标：「${goal}」\n分工：${roles.map((r, i) => `${i + 1}. ${r.role}`).join('  ')}\n汇总者会读大家留下的文件。`,
      data: { clusterId },
      at,
    });
  }

  return { cluster, tasks: [...members, lead] };
}