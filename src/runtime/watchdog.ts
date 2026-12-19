import type { Store } from '../kernel/store.js';
import type { Executor } from './nodes.js';
import type { Task } from '../types.js';
import { log, now, COLORS } from '../kernel/util.js';

export interface WatchdogOptions {
  /** worker 多久没心跳判定为僵死 */
  staleMs: number;
  /** 单个任务挂多久强制终止 */
  maxWallMs: number;
  /** 审批卡多久没人处理自动过期 */
  approvalTtlMs: number;
  maxAttempts: number;
  intervalMs: number;
}

export const DEFAULT_WATCHDOG: WatchdogOptions = {
  staleMs: 120_000,
  maxWallMs: 20 * 60 * 1000,
  approvalTtlMs: 30 * 60 * 1000,
  maxAttempts: 2,
  intervalMs: 10_000,
};

/**
 * Watchdog：系统的自我修复层。
 *
 * 它不参与业务，只处理四类「不该让人操心」的意外：
 * 1. 进程活着但 worker 卡死（无心跳）
 * 2. 单任务跑超时（wall clock）
 * 3. 审批卡住没人理（过期自动拒绝，避免任务永久挂起）
 * 4. 重启后遗留的孤儿 running 任务（重新排队）
 */
export class Watchdog {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly store: Store,
    private readonly workers: () => Executor[],
    private readonly opts: Partial<WatchdogOptions> = {},
    private readonly onChange?: () => void,
  ) {}

  private get o(): WatchdogOptions {
    return { ...DEFAULT_WATCHDOG, ...this.opts };
  }

  /** 启动时扫一遍日志投影，把「上次崩在半路」的任务捞回来 */
  recoverOrphans(): void {
    let recovered = 0;
    for (const task of this.store.tasks.values()) {
      if (task.state === 'running') {
        const alive = this.workers().some((w) => w.info.taskId === task.id);
        if (!alive) {
          this.requeue(task, '孤儿任务');
          recovered++;
        }
      }
      if (task.state === 'waiting_approval') {
        const stillPending = this.store.pendingApprovals().some((a) => a.taskId === task.id);
        if (!stillPending) this.requeue(task, '审批已失效');
      }
    }
    if (recovered > 0) log('watchdog', `回收 ${recovered} 个中断任务`, COLORS.yellow);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), this.o.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  sweep(): void {
    const t = now();
    const o = this.o;

    for (const worker of this.workers()) {
      if (worker.info.state !== 'busy') continue;
      if (t - worker.info.heartbeatAt > o.staleMs) {
        log('watchdog', `worker ${worker.info.name} 无心跳，重启它`, COLORS.yellow);
        worker.cancel('心跳超时', true);
        const taskId = worker.info.taskId;
        const task = taskId ? this.store.tasks.get(taskId) : undefined;
        if (task) this.requeue(task, '心跳超时');
      }
    }

    for (const task of this.store.tasks.values()) {
      // 等人类审批的时长不算任务执行时长，否则 20 分钟没人看就把活杀了
      if (task.state !== 'running') continue;
      const startedAt = task.usage.startedAt ?? task.createdAt;
      const approvalMs = task.usage.approvalMs ?? 0;
      if (t - startedAt - approvalMs > o.maxWallMs) {
        const worker = this.workers().find((w) => w.info.taskId === task.id);
        worker?.cancel('超时', true);
        this.store.write('task.updated', {
          id: task.id,
          state: 'failed',
          error: `超过最长执行时间 ${Math.round(o.maxWallMs / 60000)} 分钟`,
          updatedAt: t,
        });
      }
    }

    for (const approval of this.store.pendingApprovals()) {
      if (t - approval.requestedAt > o.approvalTtlMs) {
        for (const w of this.workers()) {
          if (w.resolveApproval(approval.id, false, 'watchdog', '超时未处理，自动拒绝')) break;
        }
      }
    }
  }

  private requeue(task: Task, reason: string): void {
    if (task.state === 'done' || task.state === 'failed' || task.state === 'cancelled') return;
    const attempts = task.attempts ?? 0;
    if (attempts >= this.o.maxAttempts) {
      this.store.write('task.updated', {
        id: task.id,
        state: 'failed',
        error: `${reason}，已重试 ${attempts} 次`,
        updatedAt: now(),
      });
      return;
    }
    this.store.write('task.updated', {
      id: task.id,
      state: 'queued',
      workerId: undefined,
      updatedAt: now(),
    });
    log('watchdog', `↻ ${task.title} 重新排队（${reason}）`, COLORS.yellow);
    // 系统取消不会走 Worker.onFinished，必须由这里叫一次调度，否则任务会一直躺在 queued
    this.onChange?.();
  }
}
