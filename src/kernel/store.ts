import type { Journal, JournalRecord } from './journal.js';
import type { Approval, InboundEvent, Task, TraceEntry, Trigger, WorkerInfo } from '../types.js';

export type StoreChange =
  | { kind: 'task'; task: Task }
  | { kind: 'worker'; worker: WorkerInfo }
  | { kind: 'trace'; entry: TraceEntry }
  | { kind: 'approval'; approval: Approval }
  | { kind: 'trigger'; trigger: Trigger };

const TRACE_CAP = 600;
const EVENT_CAP = 500;

/**
 * 状态投影：所有内存对象都是「读日志算出来的」。
 * 唯一写入路径是 write()，它先落盘再改内存，保证崩溃可回放。
 */
export class Store {
  readonly tasks = new Map<string, Task>();
  readonly workers = new Map<string, WorkerInfo>();
  readonly approvals = new Map<string, Approval>();
  readonly triggers = new Map<string, Trigger>();
  readonly traces = new Map<string, TraceEntry[]>();
  readonly recentEvents: InboundEvent[] = [];

  private subs = new Set<(c: StoreChange) => void>();
  private recordSubs = new Set<(r: JournalRecord) => void>();

  constructor(private journal: Journal) {
    for (const record of journal.read()) this.apply(record);
  }

  subscribe(fn: (c: StoreChange) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  /** 订阅原始日志记录（审计 / 日志面板用），不参与状态投影 */
  onRecord(fn: (r: JournalRecord) => void): () => void {
    this.recordSubs.add(fn);
    return () => this.recordSubs.delete(fn);
  }

  write(type: string, data: unknown): void {
    const record = this.journal.append(type, data);
    this.apply(record);
    for (const fn of this.recordSubs) {
      try {
        fn(record);
      } catch {
        /* 订阅者异常不影响主流程 */
      }
    }
  }

  apply(record: JournalRecord): void {
    const d = record.data as any;
    switch (record.type) {
      case 'snapshot': {
        for (const t of d.tasks ?? []) this.tasks.set(t.id, t);
        for (const w of d.workers ?? []) this.workers.set(w.id, w);
        for (const a of d.approvals ?? []) this.approvals.set(a.id, a);
        for (const g of d.triggers ?? []) this.triggers.set(g.id, g);
        break;
      }
      case 'task.created': {
        this.tasks.set(d.id, d as Task);
        this.emit({ kind: 'task', task: d });
        break;
      }
      case 'task.updated': {
        const prev = this.tasks.get(d.id);
        const next = { ...(prev ?? {}), ...d } as Task;
        this.tasks.set(d.id, next);
        this.emit({ kind: 'task', task: next });
        break;
      }
      case 'task.feedback': {
        const prev = this.tasks.get(d.id);
        if (!prev) break;
        const next = { ...prev, feedback: d.vote as Task['feedback'] } as Task;
        this.tasks.set(d.id, next);
        this.emit({ kind: 'task', task: next });
        break;
      }
      case 'worker.updated': {
        const prev = this.workers.get(d.id);
        const next = { ...(prev ?? {}), ...d } as WorkerInfo;
        this.workers.set(d.id, next);
        this.emit({ kind: 'worker', worker: next });
        break;
      }
      case 'trace.appended': {
        const entry = d as TraceEntry;
        if (!entry?.taskId) break;
        const list = this.traces.get(entry.taskId) ?? [];
        list.push(entry);
        if (list.length > TRACE_CAP) list.splice(0, list.length - TRACE_CAP);
        this.traces.set(entry.taskId, list);
        this.emit({ kind: 'trace', entry });
        break;
      }
      case 'approval.created': {
        this.approvals.set(d.id, d as Approval);
        this.emit({ kind: 'approval', approval: d });
        break;
      }
      case 'approval.updated': {
        const prev = this.approvals.get(d.id);
        if (!prev) break;
        const next = { ...prev, ...d } as Approval;
        this.approvals.set(d.id, next);
        this.emit({ kind: 'approval', approval: next });
        break;
      }
      case 'trigger.created': {
        this.triggers.set(d.id, d as Trigger);
        this.emit({ kind: 'trigger', trigger: d });
        break;
      }
      case 'trigger.updated': {
        const prev = this.triggers.get(d.id);
        if (!prev) break;
        const next = { ...prev, ...d } as Trigger;
        this.triggers.set(d.id, next);
        this.emit({ kind: 'trigger', trigger: next });
        break;
      }
      case 'event.received': {
        this.recentEvents.push(d as InboundEvent);
        if (this.recentEvents.length > EVENT_CAP) this.recentEvents.shift();
        break;
      }
      default:
        break;
    }
  }

  /* --------------------------- 查询 --------------------------- */

  /** 日志尾部若干条原始记录（审计面板用） */
  tailRecords(limit = 200): JournalRecord[] {
    const all = this.journal.read();
    return limit > 0 ? all.slice(-limit) : all;
  }

  listTasks(): Task[] {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  activeTasks(): Task[] {
    return this.listTasks().filter(
      (t) => t.state === 'queued' || t.state === 'running' || t.state === 'waiting_approval' || t.state === 'blocked',
    );
  }

  pendingApprovals(): Approval[] {
    return [...this.approvals.values()].filter((a) => a.state === 'pending').sort((a, b) => a.requestedAt - b.requestedAt);
  }

  pendingApprovalCount(): number {
    return this.pendingApprovals().length;
  }

  traceOf(taskId: string): TraceEntry[] {
    return this.traces.get(taskId) ?? [];
  }

  idleWorkers(): WorkerInfo[] {
    return [...this.workers.values()].filter((w) => w.state === 'idle');
  }

  summary() {
    const tasks = this.listTasks();
    return {
      tasks: tasks.length,
      running: tasks.filter((t) => t.state === 'running').length,
      queued: tasks.filter((t) => t.state === 'queued').length,
      waiting: tasks.filter((t) => t.state === 'waiting_approval').length,
      done: tasks.filter((t) => t.state === 'done').length,
      failed: tasks.filter((t) => t.state === 'failed').length,
      workers: this.workers.size,
      approvals: this.pendingApprovalCount(),
      seq: this.journal.lastSeq,
    };
  }

  snapshot() {
    return {
      tasks: [...this.tasks.values()],
      workers: [...this.workers.values()],
      approvals: [...this.approvals.values()],
      triggers: [...this.triggers.values()],
    };
  }

  private emit(change: StoreChange): void {
    for (const fn of this.subs) {
      try {
        fn(change);
      } catch {
        /* 订阅者异常不影响主流程 */
      }
    }
  }
}
