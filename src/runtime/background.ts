import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { id, now } from '../kernel/util.js';
import { shellSpec } from '../kernel/util.js';

export type BackgroundState = 'running' | 'done' | 'failed' | 'stopped' | 'timeout';

export interface BackgroundTask {
  id: string;
  /** 发起它的任务 id：完成通知会送回给这个任务的执行体 */
  taskId: string;
  command: string;
  description?: string;
  cwd: string;
  pid?: number;
  state: BackgroundState;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  logFile: string;
  /** 完成通知是否已经交给执行体 */
  notified: boolean;
  /** 自动超时上限（毫秒；0 表示不设） */
  maxWallMs: number;
}

export interface StartBackgroundInput {
  taskId: string;
  command: string;
  cwd: string;
  description?: string;
  /** 默认 30 分钟；0 表示不限时（仍然会在任务结束时清理） */
  timeoutMs?: number;
}

const DEFAULT_BG_TIMEOUT_MS = 30 * 60 * 1000;

/** 后台进程不需要拿到凭据：和沙箱一样，把常见的 Key 环境变量剔掉 */
function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/(_API_KEY|_KEY|_TOKEN|_SECRET|_PASSWORD)$/i.test(k) && k !== 'PATH') continue;
    out[k] = v;
  }
  return out;
}

/**
 * 后台任务池：shell.run 带 background 时把命令丢到这里，立即返回任务 id。
 *
 * 设计要点（对齐成熟 Agent 工具的做法）：
 *  - 进程输出落文件，不占内存也不阻塞 Worker；
 *  - 结束（含超时 / 被终止）时把结果挂成「通知」，Worker 下一轮自动看到，不用轮询；
 *  - 任务收尾时统一清理它名下的后台进程，避免留下孤儿。
 */
export class BackgroundTasks {
  private readonly dir: string;
  private readonly tasks = new Map<string, BackgroundTask>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly waiters = new Map<string, Array<() => void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(dataDir: string) {
    this.dir = resolve(dataDir, 'background');
    mkdirSync(this.dir, { recursive: true });
  }

  start(input: StartBackgroundInput): BackgroundTask {
    const taskId = id('bg');
    const logFile = join(this.dir, `${taskId}.log`);
    const fd = openSync(logFile, 'a');
    const spec = shellSpec(input.command);
    let child: ChildProcess;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: input.cwd,
        env: cleanEnv(process.env),
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', fd, fd],
      });
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* 忽略 */
      }
    }

    const task: BackgroundTask = {
      id: taskId,
      taskId: input.taskId,
      command: input.command,
      description: input.description,
      cwd: input.cwd,
      pid: child.pid,
      state: 'running',
      startedAt: now(),
      logFile,
      notified: false,
      maxWallMs: input.timeoutMs ?? DEFAULT_BG_TIMEOUT_MS,
    };
    this.tasks.set(taskId, task);
    this.children.set(taskId, child);

    child.on('error', (err) => {
      try {
        // 起不来也要留下痕迹，模型才知道为什么没输出
        appendFileSync(logFile, `\n[launch error] ${err.message}\n`);
      } catch {
        /* 忽略 */
      }
      this.finish(task, 'failed', -1, null);
    });
    child.on('exit', (code, signal) => this.finish(task, undefined, code, signal));
    child.unref();

    if (task.maxWallMs > 0) {
      const timer = setTimeout(() => {
        if (task.state !== 'running') return;
        this.finish(task, 'timeout', null, 'SIGTERM');
        this.terminate(taskId);
      }, task.maxWallMs);
      timer.unref?.();
      this.timers.set(taskId, timer);
    }
    return task;
  }

  get(id: string): BackgroundTask | undefined {
    return this.tasks.get(id);
  }

  list(taskId?: string): BackgroundTask[] {
    const all = [...this.tasks.values()].sort((a, b) => a.startedAt - b.startedAt);
    return taskId ? all.filter((t) => t.taskId === taskId) : all;
  }

  readOutput(id: string, max = 8000): string {
    const task = this.tasks.get(id);
    if (!task) return '';
    let text = '';
    try {
      text = readFileSync(task.logFile, 'utf8');
    } catch {
      return '';
    }
    if (text.length <= max) return text;
    const head = Math.floor(max * 0.25);
    const tail = max - head;
    return `${text.slice(0, head)}\n…（中间省略 ${text.length - max} 字符，完整日志：${task.logFile}）…\n${text.slice(-tail)}`;
  }

  /** 等一个后台任务结束（或等到超时返回当前状态） */
  wait(id: string, timeoutMs: number): Promise<BackgroundTask | undefined> {
    const task = this.tasks.get(id);
    if (!task) return Promise.resolve(undefined);
    if (task.state !== 'running' || timeoutMs <= 0) return Promise.resolve(task);
    return new Promise((resolvePromise) => {
      let done = false;
      const finishWait = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolvePromise(this.tasks.get(id));
      };
      // 这里不 unref：调用方正在 await 它，定时器必须把事件循环撑住
      const timer = setTimeout(finishWait, Math.min(timeoutMs, 600_000));
      const list = this.waiters.get(id) ?? [];
      list.push(finishWait);
      this.waiters.set(id, list);
    });
  }

  stop(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.state !== 'running') return false;
    this.finish(task, 'stopped', null, 'SIGTERM');
    this.terminate(id);
    return true;
  }

  /** 任务收尾时清理它名下的后台进程，返回清理数量 */
  stopAllForTask(taskId: string): number {
    let count = 0;
    for (const t of this.tasks.values()) {
      if (t.taskId === taskId && t.state === 'running') {
        if (this.stop(t.id)) count += 1;
      }
    }
    return count;
  }

  /** 取出已经结束、但还没通知执行体的任务（每个任务只通知一次） */
  drainNotices(taskId: string): BackgroundTask[] {
    const out: BackgroundTask[] = [];
    for (const t of this.tasks.values()) {
      if (t.taskId !== taskId || t.state === 'running' || t.notified) continue;
      t.notified = true;
      out.push(t);
    }
    return out;
  }

  dispose(): void {
    for (const t of [...this.tasks.values()]) {
      if (t.state === 'running') this.stop(t.id);
    }
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private terminate(id: string): void {
    const task = this.tasks.get(id);
    const child = this.children.get(id);
    const pid = task?.pid ?? child?.pid;
    if (!pid) return;
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        // 负 pid = 整个进程组（detached 起的子进程自成一个组）
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          process.kill(pid, 'SIGTERM');
        }
        const hard = setTimeout(() => {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              /* 已经退出 */
            }
          }
        }, 2000);
        hard.unref?.();
      }
    } catch {
      /* 进程可能已经退出 */
    }
  }

  private finish(
    task: BackgroundTask,
    forcedState: BackgroundState | undefined,
    code: number | null,
    signal: NodeJS.Signals | string | null,
  ): void {
    if (task.state !== 'running' && !forcedState) return;
    if (task.state !== 'running') return;
    task.state = forcedState ?? (code === 0 ? 'done' : 'failed');
    task.endedAt = now();
    task.exitCode = code;
    task.signal = signal ?? null;
    this.children.delete(task.id);
    const timer = this.timers.get(task.id);
    if (timer) clearTimeout(timer);
    this.timers.delete(task.id);
    const list = this.waiters.get(task.id) ?? [];
    this.waiters.delete(task.id);
    for (const fn of list) fn();
  }
}

/** 后台任务完成通知的文本（作为一条 user 消息塞回执行体的上下文） */
export function backgroundNoticeText(task: BackgroundTask, output: string): string {
  const stateLabel: Record<BackgroundState, string> = {
    running: '运行中',
    done: '已完成',
    failed: '失败',
    stopped: '已终止',
    timeout: '超时被终止',
  };
  const tail = output.trim() ? output.trim().slice(-3000) : '（没有输出）';
  return [
    '<后台任务通知>',
    `后台任务 ${task.id} ${stateLabel[task.state]}${task.exitCode !== undefined && task.exitCode !== null ? `（exit=${task.exitCode}）` : ''}。`,
    `命令：${task.command}`,
    `输出末尾：`,
    tail,
    '</后台任务通知>',
    '这是系统自动通知，不是用户输入。需要更多输出可以调用 shell.output（带 id），不需要回复这条通知本身。',
  ].join('\n');
}