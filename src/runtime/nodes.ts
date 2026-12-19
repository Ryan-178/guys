import { appendFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import type { Approval, GuysConfig, Task, TraceEntry, WorkerInfo } from '../types.js';
import type { Store } from '../kernel/store.js';
import { id, log, now, COLORS } from '../kernel/util.js';
import { prepareWorkspace, stageAttachments, taskBriefName, workspaceOf } from './workspace.js';
import {
  applyWorkspace,
  applyWorkspaceMerged,
  collectWorkspace,
  hashWorkspace,
  type WorkspaceFile,
  type WorkspaceHashes,
} from '../runtime/sync.js';

/** 一个执行体的最小契约：本地 Worker 与远端节点都满足它，Router 不关心后面是谁 */
export interface Executor {
  readonly info: WorkerInfo;
  readonly busy: boolean;
  run(task: Task): Promise<void>;
  cancel(reason: string, system?: boolean): void;
  resolveApproval(approvalId: string, approved: boolean, by: string, note?: string): boolean;
}

export interface NodeRegistration {
  name: string;
  capacity: number;
  labels?: string[];
  version?: string;
  sandbox?: string;
}

export interface NodeInfo {
  id: string;
  name: string;
  capacity: number;
  labels: string[];
  version?: string;
  sandbox?: string;
  registeredAt: number;
  lastSeen: number;
  /** 节点自报正在跑的任务 id，服务端只用来做展示与判定，不当作真相 */
  running: string[];
}

export interface NodeLease {
  id: string;
  nodeId: string;
  taskId: string;
  task: Task;
  /** 服务端任务工作区的文本快照；节点拿到后先落盘再执行 */
  files?: WorkspaceFile[];
  filesTruncated?: boolean;
  autonomy: GuysConfig['autonomy'];
  flags: { thinking: boolean; research: boolean; selfCheck?: boolean };
  createdAt: number;
  expiresAt: number;
}

/** 节点 → 服务端的事件：只允许这三种，且都会被校验归属 */
export type NodeEvent =
  | { type: 'trace'; entry: TraceEntry }
  | { type: 'task'; patch: Partial<Task> }
  | { type: 'approval'; approval: Approval };

export interface NodeResultPayload {
  leaseId: string;
  state: 'done' | 'failed';
  result?: Task['result'];
  error?: string;
  failureKind?: Task['failureKind'];
  usage?: Partial<Task['usage']>;
  selfCheck?: Task['selfCheck'];
  files?: Array<{ path: string; content: string }>;
}

export interface NodeDecision {
  approvalId: string;
  approved: boolean;
  by: string;
  note?: string;
}

interface Waiter {
  nodeId: string;
  resolve: (lease?: NodeLease) => void;
  timer: NodeJS.Timeout;
}

/**
 * 租约不是「任务最长执行时间」，而是「节点多久没证明自己还拿着它」。
 * 节点每 10 秒心跳一次，这里给 90 秒的宽限，足够扛一次 GC / 事件循环卡顿。
 */
const LEASE_TTL = 90 * 1000;

/**
 * 节点注册表 + 租约队列。
 *
 * 为什么不用 Redis / NATS：Guys 的部署目标是「一条命令起来」，多引入一个中间件
 * 会让自托管成本翻倍。节点协议是 HTTP 长轮询，语义等价于一个最小队列：
 * 注册 → 领取租约 → 回传事件 → 交结果，消息丢失时靠租约过期 + 心跳兜底。
 */
export class NodeRegistry {
  private nodes = new Map<string, NodeInfo>();
  private queue: NodeLease[] = [];
  private waiters = new Map<string, Waiter[]>(); // nodeId → 等租约的长轮询
  private leases = new Map<string, NodeLease>();
  private decisions = new Map<string, NodeDecision[]>();
  private decisionWaiters = new Map<string, Array<(d: NodeDecision) => void>>();
  private control = new Map<string, string[]>(); // nodeId → 待下发控制指令（cancel:taskId）

  constructor(private readonly token: string | undefined) {}

  /* ------------------------------- 注册 ------------------------------- */

  register(reg: NodeRegistration, token: string | undefined): NodeInfo {
    if (!this.token) throw new Error('未配置 GUYS_NODE_TOKEN，拒绝注册远端节点');
    const a = Buffer.from(token ?? '');
    const b = Buffer.from(this.token);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('节点令牌不正确');

    const existing = [...this.nodes.values()].find((n) => n.name === reg.name);
    const node: NodeInfo = existing ?? {
      id: id('node'),
      name: reg.name.slice(0, 40) || 'node',
      capacity: 1,
      labels: [],
      registeredAt: now(),
      lastSeen: now(),
      running: [],
    };
    // 同名重连：复用同一个 id，不新开一条记录，否则旧租约与执行体会变孤儿
    node.name = reg.name.slice(0, 40) || 'node';
    node.capacity = Math.max(1, Math.min(16, Math.round(reg.capacity || 1)));
    node.labels = (reg.labels ?? []).slice(0, 8);
    node.version = reg.version;
    node.sandbox = reg.sandbox;
    node.lastSeen = now();
    node.running = [];
    this.nodes.set(node.id, node);
    log('nodes', `+ ${node.name}（${node.capacity} 槽）`, COLORS.blue);
    return node;
  }

  heartbeat(nodeId: string, running: string[]): { cancel: string[] } {
    const node = this.nodes.get(nodeId);
    if (!node) return { cancel: [] };
    node.lastSeen = now();
    node.running = running.slice(0, 32);
    // 节点只要还在心跳里报这个任务，就续租；不报 = 它已经不干了，让租约自然过期
    const at = now();
    for (const lease of this.leases.values()) {
      if (lease.nodeId === nodeId && node.running.includes(lease.taskId)) {
        lease.expiresAt = at + LEASE_TTL;
      }
    }
    // 取消指令是幂等的：节点处理完下一轮心跳里 running 就不再包含它，这时才清掉。
    // 不能「发一次就删」——响应在网络上丢了，任务会一直跑到超时。
    const cancel = this.control.get(nodeId) ?? [];
    if (cancel.length) {
      const active = new Set(node.running);
      const pending = cancel.filter((cmd) => active.has(cmd.replace(/^cancel:/, '')));
      if (pending.length) this.control.set(nodeId, pending);
      else this.control.delete(nodeId);
    }
    return { cancel };
  }

  /** 租约过期：节点可能卡死、断网、或干脆把任务丢了。返回给上层决定重排还是失败 */
  reap(nowMs = now()): NodeLease[] {
    const expired: NodeLease[] = [];
    for (const [leaseId, lease] of this.leases) {
      if (lease.expiresAt > nowMs) continue;
      expired.push(lease);
      this.leases.delete(leaseId);
    }
    // 排队太久没人领的租约也清掉，避免节点重连后领到一个已经过期的任务
    this.queue = this.queue.filter((lease) => {
      if (lease.expiresAt > nowMs) return true;
      expired.push(lease);
      return false;
    });
    return expired;
  }

  touch(nodeId: string): void {
    const node = this.nodes.get(nodeId);
    if (node) node.lastSeen = now();
  }

  get(nodeId: string): NodeInfo | undefined {
    return this.nodes.get(nodeId);
  }

  list(): NodeInfo[] {
    return [...this.nodes.values()].sort((a, b) => a.registeredAt - b.registeredAt);
  }

  online(staleMs: number): NodeInfo[] {
    const t = now();
    return this.list().filter((n) => t - n.lastSeen <= staleMs);
  }

  /** 过期节点：返回被摘掉的节点，供 Orchestrator 取消其执行体 */
  expire(staleMs: number): NodeInfo[] {
    const t = now();
    const dead: NodeInfo[] = [];
    for (const node of this.nodes.values()) {
      if (t - node.lastSeen <= staleMs) continue;
      dead.push(node);
      this.nodes.delete(node.id);
      this.waiters.delete(node.id);
      this.control.delete(node.id);
      this.queue = this.queue.filter((lease) => lease.nodeId !== node.id);
      for (const [leaseId, lease] of this.leases) {
        if (lease.nodeId === node.id) this.leases.delete(leaseId);
      }
    }
    return dead;
  }

  enqueueControl(nodeId: string, command: string): void {
    const list = this.control.get(nodeId) ?? [];
    if (!list.includes(command)) list.push(command);
    this.control.set(nodeId, list);
  }

  /* ------------------------------- 租约 ------------------------------- */

  async claim(nodeId: string, waitMs: number, free: number): Promise<NodeLease | undefined> {
    if (!this.nodes.has(nodeId)) return undefined;
    if (free <= 0) return undefined;
    const index = this.queue.findIndex((lease) => lease.nodeId === nodeId);
    if (index >= 0) {
      const [queued] = this.queue.splice(index, 1);
      if (queued) {
        this.leases.set(queued.id, queued);
        return queued;
      }
    }

    const wait = Math.max(1_000, Math.min(waitMs, 25_000));
    return new Promise<NodeLease | undefined>((resolvePromise) => {
      const timer = setTimeout(() => {
        const list = this.waiters.get(nodeId) ?? [];
        this.waiters.set(
          nodeId,
          list.filter((w) => w.timer !== timer),
        );
        resolvePromise(undefined);
      }, wait);

      const list = this.waiters.get(nodeId) ?? [];
      list.push({ nodeId, resolve: resolvePromise, timer });
      this.waiters.set(nodeId, list);
    });
  }

  /** 给某节点排一个任务；有长轮询在等就立刻交出去 */
  offer(
    nodeId: string,
    task: Task,
    config: GuysConfig,
    flags: NodeLease['flags'],
    snapshot?: { files: WorkspaceFile[]; truncated?: boolean },
  ): NodeLease {
    if (!this.nodes.has(nodeId)) throw new Error('节点已离线，拒绝下发租约');
    const lease: NodeLease = {
      id: id('lease'),
      nodeId,
      taskId: task.id,
      task,
      files: snapshot?.files,
      filesTruncated: snapshot?.truncated,
      autonomy: config.autonomy,
      flags,
      createdAt: now(),
      expiresAt: now() + LEASE_TTL,
    };

    const waiting = (this.waiters.get(nodeId) ?? []).shift();
    if (waiting) {
      clearTimeout(waiting.timer);
      this.waiters.set(
        nodeId,
        (this.waiters.get(nodeId) ?? []).filter((w) => w !== waiting),
      );
      this.leases.set(lease.id, lease);
      waiting.resolve(lease);
      return lease;
    }

    this.queue.push(lease);
    return lease;
  }

  leaseOf(leaseId: string, nodeId: string): NodeLease | undefined {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.nodeId !== nodeId) return undefined;
    return lease;
  }

  release(leaseId: string): void {
    this.leases.delete(leaseId);
    // 还没被领取的租约也要从队列里摘掉，否则取消后节点仍可能领到它
    this.queue = this.queue.filter((lease) => lease.id !== leaseId);
  }

  /* ------------------------------- 审批 ------------------------------- */

  decide(nodeId: string, decision: NodeDecision): void {
    const waiting = this.decisionWaiters.get(decision.approvalId) ?? [];
    this.decisionWaiters.delete(decision.approvalId);
    if (waiting.length) {
      for (const fn of waiting) fn(decision);
      return;
    }
    // 节点还没来取：先存着，等它轮询时再给（避免人比节点快导致决策丢失）
    const list = this.decisions.get(nodeId) ?? [];
    list.push(decision);
    this.decisions.set(nodeId, list);
  }

  takeDecisions(nodeId: string): NodeDecision[] {
    const list = this.decisions.get(nodeId) ?? [];
    this.decisions.delete(nodeId);
    return list;
  }

  async waitDecision(nodeId: string, approvalId: string, waitMs: number): Promise<NodeDecision | undefined> {
    // 只取走这一条，不能 takeDecisions 全拿：同一节点可能同时等两个审批，
    // 把另一条丢掉会让另一个任务永远等不到决定。
    const pending = this.decisions.get(nodeId) ?? [];
    const index = pending.findIndex((d) => d.approvalId === approvalId);
    if (index >= 0) {
      const [ready] = pending.splice(index, 1);
      if (pending.length) this.decisions.set(nodeId, pending);
      else this.decisions.delete(nodeId);
      return ready;
    }

    return new Promise<NodeDecision | undefined>((resolvePromise) => {
      const timer = setTimeout(() => {
        const list = this.decisionWaiters.get(approvalId) ?? [];
        this.decisionWaiters.set(
          approvalId,
          list.filter((fn) => fn !== handler),
        );
        resolvePromise(undefined);
      }, Math.max(1_000, Math.min(waitMs, 30_000)));

      const handler = (d: NodeDecision) => {
        clearTimeout(timer);
        resolvePromise(d);
      };
      const list = this.decisionWaiters.get(approvalId) ?? [];
      list.push(handler);
      this.decisionWaiters.set(approvalId, list);
    });
  }

  summary() {
    return {
      total: this.nodes.size,
      // 「在线」= 心跳没超时的节点数：和注册总数不是一回事，别混
      online: this.online(60_000).length,
      queued: this.queue.length,
      leases: this.leases.size,
      nodes: this.list(),
    };
  }
}

/* ------------------------------------------------------------------ */
/* 远端执行体：在本地看，它和 Worker 没有区别                            */
/* ------------------------------------------------------------------ */

export interface RemoteHooks {
  store: Store;
  dataDir: string;
  config: () => GuysConfig;
  flags: () => NodeLease['flags'];
  onDone: (task: Task) => void;
}

export class RemoteExecutor implements Executor {
  readonly info: WorkerInfo;
  private current = new Map<string, { leaseId: string; resolve: () => void }>();
  // 从 run() 开始到租约真正入账之间有一个 await 窗口；不预留槽位，Router 会在同一拍
  // 把第二个任务也塞给这个节点，造成同一任务被重复领取。
  private pending = 0;
  private seenTraces = new Map<string, Set<string>>();
  /** 派发时的文件指纹：判断回传时是否与同伴冲突的依据 */
  private readonly baseHashes = new Map<string, WorkspaceHashes>();

  constructor(
    private readonly node: NodeInfo,
    private readonly registry: NodeRegistry,
    private readonly hooks: RemoteHooks,
  ) {
    this.info = {
      id: `node:${node.id}`,
      name: `node-${node.name}`,
      state: 'idle',
      heartbeatAt: now(),
      step: 0,
      tokens: 0,
    };
    hooks.store.write('worker.updated', this.info);
  }

  get nodeId(): string {
    return this.node.id;
  }

  get busy(): boolean {
    return this.current.size + this.pending >= this.node.capacity;
  }

  get running(): string[] {
    return [...this.current.keys()];
  }

  async run(task: Task): Promise<void> {
    this.pending += 1;
    try {
    // 必须在第一个 await 之前把任务标成 running：否则 Router 的下一轮 dispatch
    // 仍会看到它是 queued，把同一个任务再塞给同一个节点一次。
    this.hooks.store.write('task.updated', {
      id: task.id,
      state: 'running',
      workerId: this.info.id,
      attempts: task.attempts + 1,
      usage: { ...task.usage, startedAt: now() },
      updatedAt: now(),
    });
    const config = this.hooks.config();
    // 远端执行不会走本地 Worker.run，所以工作区、附件、GUYS_TASK.md 要在这里准备好，
    // 再把文本快照塞进租约；否则节点拿到的是一个空目录，「分布式」只是换台机器空跑。
    const workspace = await prepareWorkspace(this.hooks.dataDir, task);
    await stageAttachments(task, workspace);
    // 准备期间被用户取消：不要再把租约发给节点
    if (this.hooks.store.tasks.get(task.id)?.state === 'cancelled') return undefined;
    const snapshot = collectWorkspace(workspace);
    // 记住「派发这一刻」的文件指纹：回传时用它判断同伴有没有在这期间动过同一个文件
    this.baseHashes.set(task.id, hashWorkspace(workspace, snapshot.files));
    const lease = this.registry.offer(this.node.id, task, config, this.hooks.flags(), snapshot);

    const done = new Promise<void>((resolvePromise) => {
      this.current.set(task.id, { leaseId: lease.id, resolve: resolvePromise });
    });

    this.patch({ state: 'busy', taskId: task.id, heartbeatAt: now() });
    log('nodes', `→ ${task.title} 派给 ${this.node.name}`, COLORS.blue);
    return done;
    } catch (err) {
      this.hooks.store.write('task.updated', {
        id: task.id,
        state: 'failed',
        error: `远端执行准备失败：${(err as Error).message}`,
        failureKind: 'environment',
        updatedAt: now(),
      });
      log('nodes', `✕ 远端执行准备失败：${(err as Error).message}`, COLORS.red);
      return undefined;
    } finally {
      this.pending -= 1;
    }
  }

  cancel(reason: string, system = false): void {
    for (const [taskId, entry] of this.current) {
      this.registry.release(entry.leaseId);
      this.registry.enqueueControl(this.node.id, `cancel:${taskId}`);
      const task = this.hooks.store.tasks.get(taskId);
      // 系统级取消（心跳 / 超时）由 Watchdog 负责重排或判失败，这里不要抢先写成 cancelled
      if (!system && task && task.state !== 'done' && task.state !== 'failed') {
        this.hooks.store.write('task.updated', { id: taskId, state: 'cancelled', error: reason, updatedAt: now() });
      }
      entry.resolve();
    }
    this.current.clear();
    this.patch({ state: 'idle', taskId: undefined, heartbeatAt: now() });
  }

  resolveApproval(approvalId: string, approved: boolean, by: string, note?: string): boolean {
    const approval = this.hooks.store.approvals.get(approvalId);
    if (!approval || approval.state !== 'pending') return false;
    this.hooks.store.write('approval.updated', {
      id: approvalId,
      state: approved ? 'approved' : 'rejected',
      resolvedAt: now(),
      resolvedBy: by,
      note,
    });
    this.registry.decide(this.node.id, { approvalId, approved, by, note });
    return true;
  }

  /** 节点心跳：刷新 UI 上的执行体状态；不做任务状态推进 */
  heartbeat(step?: number, tokens?: number): void {
    this.patch({
      heartbeatAt: now(),
      ...(step !== undefined ? { step } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
    });
  }

  applyEvents(leaseId: string, events: NodeEvent[], nodeId: string): void {
    const lease = this.registry.leaseOf(leaseId, nodeId);
    if (!lease) throw new Error('租约不存在或不属于该节点');
    const task = this.hooks.store.tasks.get(lease.taskId);
    if (!task) throw new Error('任务不存在');

    for (const event of events) {
      if (event.type === 'trace') {
        const entry = event.entry;
        if (!entry?.kind || typeof entry.title !== 'string') continue;
        // 节点事件是「至少一次」：网络重试可能把同一批再发一遍，这里按 entry.id 去重
        const seen = this.seenTraces.get(leaseId) ?? new Set<string>();
        this.seenTraces.set(leaseId, seen);
        if (entry.id && seen.has(entry.id)) continue;
        if (entry.id) {
          seen.add(entry.id);
          if (seen.size > 2000) seen.delete(seen.values().next().value as string);
        }
        this.hooks.store.write('trace.appended', { ...entry, taskId: lease.taskId });
        continue;
      }
      if (event.type === 'task') {
        const patch = sanitizeTaskPatch(event.patch);
        if (Object.keys(patch).length === 0) continue;
        this.hooks.store.write('task.updated', { ...patch, id: lease.taskId, updatedAt: now() });
        if (typeof patch.usage?.steps === 'number' || typeof patch.usage?.tokens === 'number') {
          this.heartbeat(patch.usage.steps, patch.usage.tokens);
        }
        continue;
      }
      if (event.type === 'approval') {
        const approval = event.approval;
        if (!approval?.id) continue;
        this.hooks.store.write('approval.created', {
          ...approval,
          taskId: lease.taskId,
          workerId: this.info.id,
        });
      }
    }
  }

  complete(nodeId: string, payload: NodeResultPayload): void {
    const lease = this.registry.leaseOf(payload.leaseId, nodeId);
    if (!lease) throw new Error('租约不存在或不属于该节点');

    const task = this.hooks.store.tasks.get(lease.taskId);
    const entry = this.current.get(lease.taskId);

    // 用户已经取消 / Watchdog 已重排：节点的迟到结果不再覆盖新状态
    if (!task || task.state === 'cancelled') {
      this.registry.release(payload.leaseId);
      this.current.delete(lease.taskId);
      entry?.resolve();
      return;
    }

    const workspace = workspaceOf(this.hooks.dataDir, task);
    let written: string[] = [];
    let writeError: string | undefined;
    let conflicts: string[] = [];
    try {
      if (payload.files) {
        const merged = applyWorkspaceMerged(workspace, payload.files, this.baseHashes.get(task.id), this.node.name);
        written = merged.written;
        conflicts = merged.conflicts;
      }
    } catch (err) {
      // 回传路径越界或写盘失败：不能把任务丢在 running 里等租约过期
      writeError = `远端文件回传失败：${(err as Error).message}`;
    } finally {
      this.baseHashes.delete(task.id);
    }
    const conflictNote = conflicts.length
      ? `工作区里有 ${conflicts.length} 个文件在本次执行期间被同伴改过（${conflicts.slice(0, 5).join('、')}），` +
        '已把你的版本另存到 .guys/conflicts/ 下，主文件保留同伴版本，没有静默覆盖'
      : '';

    this.hooks.store.write('task.updated', {
      id: task.id,
      state: writeError ? 'failed' : payload.state,
      result: !writeError && payload.state === 'done'
        ? conflictNote && payload.result
          ? { ...payload.result, notes: [...(payload.result.notes ?? []), conflictNote] }
          : payload.result
        : task.result,
      error: writeError ?? (payload.state === 'failed' ? (payload.error ?? '远端执行失败') : undefined),
      failureKind: writeError ? 'environment' : payload.failureKind,
      selfCheck: payload.selfCheck,
      usage: { ...task.usage, ...(payload.usage ?? {}), endedAt: now() },
      updatedAt: now(),
    });

    if (conflicts.length) {
      this.hooks.store.write('workspace.conflict', {
        taskId: task.id,
        node: this.node.name,
        paths: conflicts,
        at: now(),
      });
      log('nodes', `⚠ ${task.title}：${conflicts.length} 个文件与同伴冲突，已另存`, COLORS.yellow);
    }

    if (written.length) {
      this.hooks.store.write('trace.appended', {
        id: id('tr'),
        taskId: task.id,
        kind: 'system',
        title: '远端文件已回传',
        body: written.join('\n'),
        at: now(),
      });
    }

    this.registry.release(payload.leaseId);
    this.seenTraces.delete(payload.leaseId);
    this.current.delete(task.id);
    if (this.current.size === 0 && this.pending === 0) this.patch({ state: 'idle', taskId: undefined, heartbeatAt: now() });
    entry?.resolve();

    const latest = this.hooks.store.tasks.get(task.id);
    if (latest) this.hooks.onDone(latest);
  }

  /** 租约过期（节点还在线但把任务丢了）：把任务交回队列，不无限占着 running */
  expireLease(taskId: string, leaseId: string, reason = '节点租约过期'): void {
    // 让节点停掉旧执行体，否则重排后同一任务可能在新租约里再跑一遍，旧的那份还在写文件
    this.registry.enqueueControl(this.node.id, `cancel:${taskId}`);
    this.registry.release(leaseId);
    this.seenTraces.delete(leaseId);
    const entry = this.current.get(taskId);
    const task = this.hooks.store.tasks.get(taskId);
    if (task && (task.state === 'running' || task.state === 'waiting_approval')) {
      this.hooks.store.write('task.updated', {
        id: taskId,
        state: 'queued',
        workerId: undefined,
        error: `${reason}，已重新排队`,
        updatedAt: now(),
      });
    }
    this.current.delete(taskId);
    if (this.current.size === 0 && this.pending === 0) this.patch({ state: 'idle', taskId: undefined, heartbeatAt: now() });
    entry?.resolve();
  }

  /** 节点离线：把在跑的任务交回 Watchdog / 重新排队 */
  detach(): void {
    for (const [taskId, entry] of this.current) {
      this.registry.release(entry.leaseId);
      const task = this.hooks.store.tasks.get(taskId);
      if (task && (task.state === 'running' || task.state === 'waiting_approval')) {
        this.hooks.store.write('task.updated', {
          id: taskId,
          state: 'queued',
          workerId: undefined,
          updatedAt: now(),
        });
      }
      entry.resolve();
    }
    this.current.clear();
    this.patch({ state: 'offline', taskId: undefined, heartbeatAt: now() });
  }

  private patch(patch: Partial<WorkerInfo>): void {
    Object.assign(this.info, patch);
    this.hooks.store.write('worker.updated', { ...this.info, ...patch });
  }
}

/** 远端只回传「新增/修改」，删除不传播 —— 这一点在文档里写明，不装作全量同步 */
export function writeBack(root: string, files: Array<{ path: string; content: string }>): string[] {
  return applyWorkspace(root, files);
}

/** 只接受 Worker 真正该上报的字段：别的字段（deps / origin / cluster）由服务端说了算 */
export function sanitizeTaskPatch(patch: Partial<Task> | undefined): Partial<Task> {
  if (!patch) return {};
  const allow: Array<keyof Task> = ['state', 'attempts', 'usage', 'error', 'failureKind', 'selfCheck'];
  const out: Partial<Task> = {};
  for (const key of allow) {
    if (patch[key] !== undefined) (out as Record<string, unknown>)[key] = patch[key];
  }
  if (out.state && !['running', 'waiting_approval'].includes(out.state)) delete out.state;
  return out;
}
