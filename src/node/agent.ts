import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Approval, GuysConfig, Task } from '../types.js';
import { Journal } from '../kernel/journal.js';
import { Store } from '../kernel/store.js';
import { loadConfig } from '../kernel/config.js';
import { Policy } from '../agent/policy.js';
import { Worker } from '../agent/worker.js';
import { createProvider } from '../providers/index.js';
import { createDefaultTools } from '../tools/index.js';
import { Sandbox, sandboxLimits } from '../runtime/sandbox.js';
import { workspacePath } from '../runtime/workspace.js';
import { applyWorkspace, collectWorkspace } from '../runtime/sync.js';
import type { NodeDecision, NodeEvent, NodeLease, NodeResultPayload } from '../runtime/nodes.js';
import { id, log, now, COLORS } from '../kernel/util.js';

export interface NodeAgentOptions {
  server: string;
  /** 允许用明文 http 连接非回环的协调者（令牌会裸奔，仅供内网自建场景显式打开） */
  insecure?: boolean;
  token: string;
  name: string;
  capacity: number;
  dataDir: string;
  labels?: string[];
  /** 领取租约的长轮询时长 */
  waitMs?: number;
}

const VERSION = '0.8.0';

/**
 * `guys node`：把一个执行节点接到主工作台上。
 *
 * 节点自己带模型 Key（不把密钥从服务端发过来），执行时用自己的 provider；
 * 服务端只负责拆任务、排队、收事件、展示审批。工作区用「进入时下发快照、
 * 结束时回传改动」的方式同步 —— 文本文件，上限明确，删除不传播。
 */
/**
 * 子进程模式：一个租约 = 一个独立 OS 进程。
 *
 * 为什么不是同一个进程里并发跑：模型层的异常、内存暴涨、`process.exit` 之类
 * 会带走整个节点上所有在跑的任务。拆成子进程后，一个任务崩了只影响它自己，
 * 而且能按任务单独限堆（--max-old-space-size），真正的资源隔离。
 * 通信只有一条 IPC：父进程发租约，子进程回「结束」。
 */
export async function runLeaseChild(): Promise<void> {
  const config = loadConfig();
  const sandbox = new Sandbox(() => sandboxLimits(config));
  const waiting = new Map<string, Worker>();
  const cancelled = new Set<string>();
  let payload: LeaseChildPayload | undefined;

  process.on('message', (msg: unknown) => {
    const m = msg as { kind?: string; payload?: LeaseChildPayload; taskId?: string; reason?: string };
    if (m?.kind === 'lease' && m.payload) {
      payload = m.payload;
      void executeLease(m.payload.base, m.payload.nodeId, m.payload.lease, {
        config,
        sandbox,
        dataDir: resolve(m.payload.dataDir, 'leases'),
        waiting,
        cancelled,
        token: m.payload.token,
      })
        .catch(() => undefined)
        .finally(() => {
          process.send?.({ kind: 'done', taskId: m.payload!.lease.taskId });
          setTimeout(() => process.exit(0), 50);
        });
      return;
    }
    if (m?.kind === 'cancel' && m.taskId) {
      const worker = waiting.get(m.taskId);
      if (worker) {
        cancelled.add(m.taskId);
        worker.cancel(m.reason ?? '服务端取消');
      }
    }
  });

  // 父进程没了就跟着退：不留孤儿进程在后台吃资源
  process.on('disconnect', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  // 等租约下发
  await new Promise<void>((resolvePromise) => {
    const timer = setInterval(() => {
      if (payload) {
        clearInterval(timer);
        resolvePromise();
      }
    }, 50);
    timer.unref?.();
    setTimeout(() => {
      if (!payload) process.exit(0);
    }, 120_000).unref?.();
  });
}

export interface LeaseChildPayload {
  base: string;
  nodeId: string;
  token: string;
  dataDir: string;
  lease: NodeLease;
}

interface LeaseHandle {
  cancel: (reason: string) => void;
  done: Promise<void>;
}

/**
 * 跑一个租约：默认起子进程（进程级隔离），fork 不可用时退回进程内执行。
 * 子进程还额外带 --max-old-space-size，等于给每个任务单独设了堆上限。
 */
function startLease(
  payload: LeaseChildPayload,
  ctx: {
    config: GuysConfig;
    sandbox: Sandbox;
    dataDir: string;
    waiting: Map<string, Worker>;
    cancelled: Set<string>;
    token: string;
  },
): LeaseHandle {
  const taskId = payload.lease.taskId;
  if (process.env.GUYS_NODE_ISOLATE === '0') {
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    void executeLease(payload.base, payload.nodeId, payload.lease, ctx).finally(() => resolveDone());
    return {
      done,
      cancel: (reason) => {
        const worker = ctx.waiting.get(taskId);
        if (worker) {
          ctx.cancelled.add(taskId);
          worker.cancel(reason);
        }
      },
    };
  }

  const entry = process.argv[1];
  let child: ChildProcess;
  try {
    child = fork(entry!, ['__lease-child'], {
      // 沿用当前进程的加载器参数（tsx / --enable-source-maps 之类），否则子进程起不来
      execArgv: [...process.execArgv.filter((a) => !a.startsWith('--max-old-space-size')), `--max-old-space-size=${Math.max(256, ctx.config.sandboxMemoryMb)}`],
      env: process.env,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
  } catch {
    // fork 都起不来（极少见）就退化到进程内，至少别把任务丢了
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    void executeLease(payload.base, payload.nodeId, payload.lease, ctx).finally(() => resolveDone());
    return {
      done,
      cancel: (reason) => {
        const worker = ctx.waiting.get(taskId);
        if (worker) {
          ctx.cancelled.add(taskId);
          worker.cancel(reason);
        }
      },
    };
  }

  const done = new Promise<void>((resolvePromise) => {
    child.on('exit', () => resolvePromise());
    child.on('error', () => resolvePromise());
  });
  child.send({ kind: 'lease', payload });

  return {
    done,
    cancel: (reason) => {
      try {
        child.send({ kind: 'cancel', taskId, reason });
      } catch {
        child.kill('SIGTERM');
      }
      // 给 10 秒让它自己收尾，之后再硬杀
      setTimeout(() => {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      }, 10_000).unref?.();
    },
  };
}

export async function runNode(opts: NodeAgentOptions): Promise<void> {
  const base = opts.server.replace(/\/+$/, '');
  // 远端节点默认只允许 https：令牌放在 Authorization 头里，明文 http 等于把钥匙贴在信封上
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error(`--server 不是合法地址：${opts.server}`);
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !loopback && !opts.insecure) {
    throw new Error(
      `拒绝用明文 http 连接 ${parsed.host}：节点令牌会明文过网。` +
        '请给协调者配 GUYS_TLS_CERT/KEY 用 https，或确实在内网可信网络里时加 --insecure。',
    );
  }
  const capacity = Math.max(1, opts.capacity);
  const waiting = new Map<string, Worker>();
  const cancelled = new Set<string>();

  const config = loadConfig();
  const sandbox = new Sandbox(() => sandboxLimits(config));
  const sandboxStatus = await sandbox.status();

  log(
    'node',
    `连接 ${base} · ${opts.name} · ${capacity} 槽 · 沙箱 ${sandboxStatus.mode}` +
      `${sandboxStatus.docker ? '/docker' : sandboxStatus.namespace ? '/namespace' : '/process-no-isolation'}`,
    COLORS.cyan,
  );
  if (parsed.protocol !== 'https:') log('node', '当前连接是明文 http：令牌与会话都可被同网段嗅探', COLORS.yellow);

  const registration = await retry(async () => {
    const res = await req('POST', `${base}/api/nodes/register`, opts.token, {
      token: opts.token,
      name: opts.name,
      capacity,
      labels: opts.labels ?? [],
      version: VERSION,
      sandbox: sandboxStatus.mode,
    });
    return res as { nodeId: string };
  }, '注册节点');
  const nodeId = registration.nodeId;
  log('node', `已注册 ${nodeId}`, COLORS.green);

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // 心跳：同时取回服务端下发的取消指令
  const beat = setInterval(() => {
    void req('POST', `${base}/api/nodes/${nodeId}/heartbeat`, opts.token, { running: [...waiting.keys()] })
      .then((res) => {
        const cancel = (res as { cancel?: string[] }).cancel ?? [];
        for (const command of cancel) {
          if (!command.startsWith('cancel:')) continue;
          const taskId = command.slice('cancel:'.length);
          if (cancelled.has(taskId)) continue;
          cancelled.add(taskId);
          const handle = leases.get(taskId);
          if (handle) {
            handle.cancel('服务端取消');
            continue;
          }
          const worker = waiting.get(taskId);
          if (worker) worker.cancel('服务端取消');
        }
      })
      .catch(() => undefined);
  }, 10_000);
  beat.unref?.();

  const leases = new Map<string, LeaseHandle>();
  let active = 0;
  while (!stopping) {
    if (active >= capacity) {
      await sleep(300);
      continue;
    }
    let lease: NodeLease | undefined;
    try {
      lease = (await req('POST', `${base}/api/nodes/${nodeId}/claim`, opts.token, {
        free: capacity - active,
        waitMs: opts.waitMs ?? 20_000,
      })) as NodeLease | undefined;
    } catch (err) {
      log('node', `领取失败：${(err as Error).message}`, COLORS.red);
      await sleep(3_000);
      continue;
    }
    if (!lease || !lease.id) continue;

    active += 1;
    const handle = startLease(
      { base, nodeId, token: opts.token, dataDir: opts.dataDir, lease },
      { config, sandbox, dataDir: opts.dataDir, waiting, cancelled, token: opts.token },
    );
    leases.set(lease.taskId, handle);
    void handle.done.finally(() => {
      leases.delete(lease.taskId);
      active -= 1;
    });
  }

  // 收到 SIGINT/SIGTERM 不立刻砍掉正在跑的任务：最多等 30 秒让它们交付结果。
  // 每个任务自己在结束前会把 outbox 冲干净，这里只需等 active 归零。
  const drainDeadline = Date.now() + 30_000;
  while (active > 0 && Date.now() < drainDeadline) await sleep(300);
  clearInterval(beat);

  clearInterval(beat);
  log('node', '已停止领取任务', COLORS.yellow);
}

/* ------------------------------------------------------------------ */
/* 单个租约的执行                                                       */
/* ------------------------------------------------------------------ */

async function executeLease(
  base: string,
  nodeId: string,
  lease: NodeLease,
  ctx: {
    config: GuysConfig;
    sandbox: Sandbox;
    dataDir: string;
    waiting: Map<string, Worker>;
    cancelled: Set<string>;
    token: string;
  },
): Promise<void> {
  const dir = resolve(ctx.dataDir, 'leases', lease.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const workspace = workspacePath(dir, lease.taskId);
  // 服务端下发的文本快照落到任务工作区：GUYS_TASK.md、附件、集群同伴留下的文件都在这里
  applyWorkspace(workspace, lease.files ?? []);

  const leaseJournal = new Journal(resolve(dir, 'journal.jsonl'), { maxBytes: 8 * 1024 * 1024, keepTail: 120 });
  const store = new Store(leaseJournal);
  leaseJournal.setSnapshotter(() => store.snapshot());
  const policy = new Policy(lease.autonomy);
  const provider = createProvider(ctx.config);
  const tools = createDefaultTools({ sandbox: () => ctx.sandbox });
  const task: Task = {
    ...lease.task,
    workspace,
    state: 'queued',
    workerId: undefined,
    // 服务端附件路径在节点上不存在；快照已把它们放到 workspace/attachments/，
    // 这里改指向本地副本，Worker 的 stageAttachments 才不会白跑一趟。
    attachments: lease.task.attachments?.map((a) => ({
      ...a,
      ref: resolve(workspace, 'attachments', basename(a.name).replace(/[^\w.\-一-龥]+/g, '_') || 'attachment'),
    })),
  };
  store.write('task.created', task);

  const outbox: NodeEvent[] = [];
  let flushing: Promise<void> | undefined;
  let retryAt = 0;

  /**
   * 事件是「至少一次」：服务端按 trace.id 去重。
   * 失败时不能把 batch 丢掉，否则节点看起来跑完了，主界面却缺了半条轨迹。
   */
  const flush = async (): Promise<void> => {
    if (!outbox.length || Date.now() < retryAt) return;
    if (flushing) {
      await flushing.catch(() => undefined);
      return;
    }
    const batch = outbox.slice(0, 200); // 服务端单批上限 200，超了会被截断而节点误以为已送达
    flushing = req('POST', `${base}/api/nodes/${nodeId}/events`, ctx.token, { leaseId: lease.id, events: batch })
      .then(() => {
        outbox.splice(0, batch.length);
        retryAt = 0;
      })
      .catch((err) => {
        retryAt = Date.now() + 2_000;
        log('node', `事件回传失败（保留 ${outbox.length} 条，2 秒后重试）：${(err as Error).message}`, COLORS.red);
        if (outbox.length > 5000) outbox.splice(0, outbox.length - 5000);
      })
      .finally(() => {
        flushing = undefined;
      });
    await flushing;
  };

  const flushUntilDrained = async (attempts = 6): Promise<void> => {
    for (let i = 0; i < attempts && outbox.length; i += 1) {
      retryAt = 0;
      await flush();
      if (outbox.length) await sleep(500);
    }
  };


  const unsubscribe = store.subscribe((change) => {
    // 节点可能同时跑多个任务：每个 executeLease 只上报自己任务的变更，
    // 否则事件会被服务端按当前租约错误归属到别的任务上（串轨迹 / 串状态）。
    if (change.kind === 'trace' && change.entry.taskId !== task.id) return;
    if (change.kind === 'task' && change.task.id !== task.id) return;
    if (change.kind === 'approval' && change.approval.taskId !== task.id) return;
    if (change.kind === 'trace') {
      outbox.push({ type: 'trace', entry: change.entry });
      return;
    }
    if (change.kind === 'task') {
      const patch = {
        state: change.task.state,
        attempts: change.task.attempts,
        usage: change.task.usage,
        error: change.task.error,
        failureKind: change.task.failureKind,
        selfCheck: change.task.selfCheck,
      };
      outbox.push({ type: 'task', patch });
      return;
    }
    if (change.kind === 'approval' && change.approval.state === 'pending') {
      outbox.push({ type: 'approval', approval: change.approval });
    }
  });

  const timer = setInterval(() => void flush(), 400);
  timer.unref?.();

  const worker = new Worker(id('wk'), `node-${nodeId.slice(-4)}`, {
    store,
    tools,
    provider,
    policy,
    dataDir: dir,
    flags: () => lease.flags,
    onFinished: () => undefined, // 结果统一在这里收，避免两处发同一件事
    requestApproval: async (approval: Approval, signal: AbortSignal) => {
      await flush();
      return waitDecision(base, nodeId, ctx.token, approval.id, 300_000, signal);
    },
  });
  ctx.waiting.set(task.id, worker);

  try {
    await worker.run(task);
    await flushUntilDrained();

    const latest = store.tasks.get(task.id);
    const files = collectWorkspace(task.workspace ?? dir).files;
    const payload: NodeResultPayload = {
      leaseId: lease.id,
      state: latest?.state === 'done' ? 'done' : 'failed',
      result: latest?.result,
      error: latest?.state === 'done' ? undefined : (latest?.error ?? '任务未完成'),
      failureKind: latest?.failureKind,
      usage: latest?.usage,
      selfCheck: latest?.selfCheck,
      files,
    };
    await postResult(`${base}/api/nodes/${nodeId}/result`, ctx.token, payload);
  } catch (err) {
    await flushUntilDrained().catch(() => undefined);
    await postResult(`${base}/api/nodes/${nodeId}/result`, ctx.token, {
      leaseId: lease.id,
      state: 'failed',
      error: `节点执行异常：${(err as Error).message}`,
      failureKind: 'environment',
    } satisfies NodeResultPayload).catch(() => undefined);
  } finally {
    clearInterval(timer);
    unsubscribe();
    ctx.waiting.delete(task.id);
    ctx.cancelled.delete(task.id);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 审批：等人做的决定，节点这边只是长轮询，不自己拍板 */
async function waitDecision(
  base: string,
  nodeId: string,
  token: string,
  approvalId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ approved: boolean; by: string; note?: string }> {
  const started = now();
  while (now() - started < timeoutMs) {
    if (signal?.aborted) return { approved: false, by: 'node-cancelled', note: '任务已取消' };
    try {
      const res = (await req(
        'GET',
        `${base}/api/nodes/${nodeId}/approvals?approval=${encodeURIComponent(approvalId)}&wait=25000`,
        token,
      )) as { decision?: NodeDecision };
      if (res.decision) {
        return { approved: res.decision.approved, by: res.decision.by, note: res.decision.note };
      }
    } catch {
      await sleep(2_000);
    }
  }
  return { approved: false, by: 'node-timeout', note: '等待审批超时，节点按拒绝处理' };
}

/* ------------------------------------------------------------------ */
/* 工作区快照 / 回传                                                    */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* HTTP 小工具                                                         */
/* ------------------------------------------------------------------ */

async function postResult(url: string, token: string, payload: NodeResultPayload): Promise<void> {
  let last: unknown;
  for (let i = 0; i < 5; i += 1) {
    try {
      await req('POST', url, token, payload);
      return;
    } catch (err) {
      last = err;
      await sleep(500 * (i + 1));
    }
  }
  throw last instanceof Error ? last : new Error('结果回传失败');
}

async function req(method: string, url: string, token: string, body?: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(35_000),
  });
  if (res.status === 204) return undefined;
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const message = (json as { error?: string })?.error ?? `${res.status}`;
    throw new Error(message);
  }
  return json;
}

async function retry<T>(fn: () => Promise<T>, what: string, attempts = 20): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      log('node', `${what}失败（${(err as Error).message}），2 秒后重试`, COLORS.yellow);
      await sleep(2_000);
    }
  }
  throw last instanceof Error ? last : new Error(`${what}失败`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
