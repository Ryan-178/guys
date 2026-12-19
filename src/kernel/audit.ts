import type { JournalRecord } from './journal.js';
import type { Task } from '../types.js';

/**
 * 审计导出。
 *
 * 合规场景要的不是「日志还在」，而是「能按人、按时间、按动作把日志拿出来」。
 * 所以这里做的事是把 journal 的原始事件翻成审计语言：
 * 谁（actor / tenant）在什么时间对哪个任务做了什么（动作 + 结论），
 * 并支持 JSONL（给机器）和 CSV（给审计表）两种出口。
 *
 * 只导出自有记录，不改写：审计要么是事实，要么没有。
 */
export interface AuditRow {
  at: number;
  iso: string;
  type: string;
  taskId: string;
  tenant: string;
  actor: string;
  /** 人话描述：动作 + 关键结果 */
  action: string;
  /** 该事件的关键字段原样保留，便于机器处理 */
  data?: Record<string, unknown>;
}

export interface AuditFilter {
  from?: number;
  to?: number;
  taskId?: string;
  tenant?: string;
  type?: string;
  actor?: string;
  limit?: number;
}

const KEEP_FIELDS: Record<string, string[]> = {
  'event.received': ['id', 'channel', 'threadKey', 'actor', 'text'],
  'task.created': ['id', 'title', 'tenant', 'channel'],
  'task.updated': ['id', 'state', 'error', 'failureKind', 'attempts'],
  'approval.created': ['id', 'taskId', 'tool', 'risk', 'reason'],
  'approval.updated': ['id', 'state', 'resolvedBy', 'note'],
  'tool.call': ['taskId', 'name', 'risk', 'verdict'],
  'tool.result': ['taskId', 'name', 'ok'],
  'workspace.conflict': ['taskId', 'node', 'paths'],
  'mcp.call': ['server', 'tool', 'ok', 'ms', 'actor'],
};

function describe(record: JournalRecord, taskById: Map<string, Task>): AuditRow {
  const data = (record.data ?? {}) as Record<string, unknown>;
  const type = record.type;
  // 收到的消息不是任务事件：它属于会话，硬塞一个 taskId 只会让按任务过滤时多出噪声
  const taskId = type === 'event.received' ? '' : String(data.taskId ?? data.id ?? '');
  const task = taskById.get(taskId);
  let action = type;
  if (type === 'event.received') action = `收到消息（${String(data.channel ?? '')}）：${String(data.text ?? '').slice(0, 80)}`;
  else if (type === 'task.created') action = `创建任务：${String(data.title ?? '')}`;
  else if (type === 'task.updated') {
    action = data.state ? `任务状态 → ${String(data.state)}` : '任务记录更新';
    if (data.error) action += `（${String(data.error).slice(0, 120)}）`;
  }
  else if (type === 'approval.created') action = `请求审批：${String(data.tool ?? '')}（${String(data.risk ?? '')}）`;
  else if (type === 'approval.updated') action = `审批结论：${String(data.state ?? '')}，由 ${String(data.resolvedBy ?? '')}`;
  else if (type === 'tool.call') action = `调用工具 ${String(data.name ?? '')} → ${String(data.verdict ?? '')}`;
  else if (type === 'tool.result') action = `工具 ${String(data.name ?? '')} 返回 ${data.ok === false ? '失败' : '成功'}`;
  else if (type === 'workspace.conflict') action = `并发写冲突：${String((data.paths as string[] | undefined)?.join(',') ?? '')}`;
  else if (type === 'mcp.call') action = `手动试调用 ${String(data.server ?? '')}/${String(data.tool ?? '')} → ${data.ok === false ? '失败' : '成功'}`;
  const keep = KEEP_FIELDS[type];
  const sliced: Record<string, unknown> = {};
  if (keep) for (const k of keep) if (k in data) sliced[k] = data[k];
  return {
    at: record.at,
    iso: new Date(record.at).toISOString(),
    type,
    taskId,
    tenant: String(task?.tenant ?? 'default'),
    actor: String((task?.origin as { actor?: string } | undefined)?.actor ?? (data.actor as string | undefined) ?? 'system'),
    action,
    ...(Object.keys(sliced).length ? { data: sliced } : {}),
  };
}

/** 默认只导出「有审计意义」的事件，避免把每一条模型增量都倒出来 */
const AUDIT_TYPES = new Set([
  'task.created',
  'task.updated',
  'approval.created',
  'approval.updated',
  'tool.call',
  'tool.result',
  'workspace.conflict',
  'mcp.call',
  'event.received',
]);

export function buildAudit(records: JournalRecord[], tasks: Task[], filter: AuditFilter = {}): AuditRow[] {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const limit = Math.min(100_000, Math.max(1, filter.limit ?? 20_000));
  const rows: AuditRow[] = [];
  for (const record of records) {
    if (!AUDIT_TYPES.has(record.type)) continue;
    if (filter.type && record.type !== filter.type) continue;
    if (filter.from && record.at < filter.from) continue;
    if (filter.to && record.at > filter.to) continue;
    const row = describe(record, taskById);
    if (filter.taskId && row.taskId !== filter.taskId) continue;
    if (filter.tenant && row.tenant !== filter.tenant) continue;
    if (filter.actor && row.actor !== filter.actor) continue;
    rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}

export function auditToCsv(rows: AuditRow[]): string {
  const escape = (v: string): string => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const head = ['time', 'iso', 'type', 'taskId', 'tenant', 'actor', 'action'];
  const lines = rows.map((r) =>
    [new Date(r.at).toISOString(), r.iso, r.type, r.taskId, r.tenant, r.actor, r.action].map((v) => escape(String(v))).join(','),
  );
  return [head.join(','), ...lines].join('\n') + '\n';
}

export function auditToJsonl(rows: AuditRow[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
}
