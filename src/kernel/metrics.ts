import type { Task } from '../types.js';
import type { Store } from './store.js';

/**
 * 指标与 SLO。
 *
 * 为什么不是「有个日志就行」：日志回答「发生了什么」，指标回答「现在健康吗」。
 * 这里只算能从现有状态里**如实**得到的量，不编造历史：
 * - 队列/运行/完成/失败计数（Gauge）
 * - 任务完成耗时的 p50 / p95 / p99（从 usage.startedAt / endedAt 算）
 * - 审批数量与通过率（从 approval 记录算）
 * - 失败原因分布（failureKind）
 * - 沙箱档位、节点在线数、MCP 工具数（系统健康）
 *
 * `/metrics` 输出 Prometheus 文本格式，直接能被 scrape；`/api/slo` 给人看。
 */
export interface SloReport {
  window: { tasks: number; from?: number; to?: number };
  successRate: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  approvalRate: number;
  approvals: { total: number; approved: number; rejected: number; pending: number };
  failures: Record<string, number>;
  /** 每条 SLO 的目标与是否达标（目标写在代码里，明确可改） */
  objectives: Array<{ name: string; target: string; actual: string; ok: boolean }>;
}

const TARGETS = {
  successRate: 0.9,
  p95Ms: 20 * 60_000,
  approvalRate: 0.5,
};

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

export function computeSlo(store: Store): SloReport {
  const tasks = store.listTasks();
  const approvals = [...store.approvals.values()];
  const durations: number[] = [];
  const failures: Record<string, number> = {};
  let done = 0;
  let failed = 0;
  let from: number | undefined;
  let to: number | undefined;

  // 只有「已经结束」的任务才计入耗时：把还在跑的算进去，p95 会被当成事故，
  // 而且 updatedAt 是最近一次变更时间，不等于完成时间。
  const terminal = new Set<Task['state']>(['done', 'failed', 'cancelled']);
  for (const task of tasks) {
    const started = task.usage?.startedAt;
    const ended = task.usage?.endedAt;
    if (typeof started === 'number' && typeof ended === 'number' && ended > started) {
      if (terminal.has(task.state)) durations.push(ended - started);
      from = from === undefined ? started : Math.min(from, started);
      to = to === undefined ? ended : Math.max(to, ended);
    }
    if (task.state === 'done') done += 1;
    if (task.state === 'failed') {
      failed += 1;
      const kind = task.failureKind ?? 'unknown';
      failures[kind] = (failures[kind] ?? 0) + 1;
    }
  }

  const settled = done + failed;
  const successRate = settled === 0 ? 1 : done / settled;
  const approved = approvals.filter((a) => a.state === 'approved').length;
  const rejected = approvals.filter((a) => a.state === 'rejected').length;
  const pending = approvals.filter((a) => a.state === 'pending').length;
  const decided = approved + rejected;
  const approvalRate = decided === 0 ? 1 : approved / decided;

  return {
    window: { tasks: tasks.length, from, to },
    successRate,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    p99Ms: percentile(durations, 99),
    approvalRate,
    approvals: { total: approvals.length, approved, rejected, pending },
    failures,
    objectives: [
      { name: '任务成功率', target: '≥ 90%', actual: `${(successRate * 100).toFixed(1)}%`, ok: successRate >= TARGETS.successRate },
      { name: 'p95 完成时间', target: '≤ 20 分钟', actual: `${(percentile(durations, 95) / 60_000).toFixed(1)} 分钟`, ok: percentile(durations, 95) <= TARGETS.p95Ms },
      { name: '审批通过率', target: '≥ 50%', actual: `${(approvalRate * 100).toFixed(1)}%`, ok: approvalRate >= TARGETS.approvalRate },
    ],
  };
}

export interface MetricsInput {
  store: Store;
  sandboxMode: string;
  sandboxHardIsolation: boolean;
  nodes: { total: number; online: number; leases: number; queued: number };
  mcpTools: number;
  catalogProviders: number;
  startedAt: number;
}

function metric(name: string, type: string, help: string, lines: Array<{ labels?: Record<string, string | number>; value: number }>): string {
  const body = lines
    .map((l) => {
      const labelText = l.labels
        ? `{${Object.entries(l.labels)
            .map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`)
            .join(',')}}`
        : '';
      return `${name}${labelText} ${Number.isFinite(l.value) ? l.value : 0}`;
    })
    .join('\n');
  return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${body}`.trimEnd();
}

/** Prometheus 文本导出（text/plain; version=0.0.4） */
export function renderMetrics(input: MetricsInput): string {
  const { store } = input;
  const tasks = store.listTasks();
  const slo = computeSlo(store);
  const byState: Record<string, number> = {};
  for (const task of tasks) byState[task.state] = (byState[task.state] ?? 0) + 1;

  const seconds = (ms: number) => ms / 1000;
  const costUsd = tasks.reduce((n, t) => n + (t.usage?.costUsd ?? 0), 0);

  const parts = [
    metric('guys_up', 'gauge', '工作台进程存活（恒为 1，用来判断 target 是否在抓）', [{ value: 1 }]),
    metric('guys_uptime_seconds', 'gauge', '进程已运行秒数', [{ value: seconds(Date.now() - input.startedAt) }]),
    metric('guys_tasks', 'gauge', '按状态统计的任务数', Object.entries(byState).map(([state, n]) => ({ labels: { state }, value: n }))),
    metric('guys_tasks_total', 'counter', '累计任务数（当前进程生命周期内）', [{ value: tasks.length }]),
    metric('guys_task_success_ratio', 'gauge', '已完成任务的成功率', [{ value: slo.successRate }]),
    metric('guys_task_duration_seconds', 'gauge', '任务完成耗时百分位（秒）', [
      { labels: { quantile: 'p50' }, value: seconds(slo.p50Ms) },
      { labels: { quantile: 'p95' }, value: seconds(slo.p95Ms) },
      { labels: { quantile: 'p99' }, value: seconds(slo.p99Ms) },
    ]),
    metric('guys_approvals', 'gauge', '按状态统计的审批数', [
      { labels: { state: 'pending' }, value: slo.approvals.pending },
      { labels: { state: 'approved' }, value: slo.approvals.approved },
      { labels: { state: 'rejected' }, value: slo.approvals.rejected },
    ]),
    metric('guys_failures', 'gauge', '按归因统计的失败数', Object.entries(slo.failures).map(([kind, n]) => ({ labels: { kind }, value: n }))),
    metric('guys_cost_usd', 'counter', '估算成本（美元，按目录价目）', [{ value: costUsd }]),
    metric('guys_workers', 'gauge', '本地执行体数量', [{ value: store.workers.size }]),
    metric('guys_approval_pending', 'gauge', '待审批数', [{ value: store.pendingApprovalCount() }]),
    metric('guys_nodes', 'gauge', '分布式节点', [
      { labels: { state: 'total' }, value: input.nodes.total },
      { labels: { state: 'online' }, value: input.nodes.online },
      { labels: { state: 'leases' }, value: input.nodes.leases },
      { labels: { state: 'queued' }, value: input.nodes.queued },
    ]),
    metric('guys_sandbox_hard_isolation', 'gauge', '沙箱是否有硬隔离（1=有，0=只有配额）', [{ value: input.sandboxHardIsolation ? 1 : 0 }]),
    metric('guys_sandbox_mode', 'gauge', '当前沙箱档位（标签值）', [{ labels: { mode: input.sandboxMode }, value: 1 }]),
    metric('guys_mcp_tools', 'gauge', '外部 MCP 工具数', [{ value: input.mcpTools }]),
    metric('guys_catalog_providers', 'gauge', '模型目录里的连接商数量', [{ value: input.catalogProviders }]),
  ];
  return parts.join('\n\n') + '\n';
}
