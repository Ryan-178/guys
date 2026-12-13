import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ChannelKind, GuysConfig, InboundEvent, Task } from './types.js';
import { Journal } from './kernel/journal.js';
import { Store } from './kernel/store.js';
import { loadConfig } from './kernel/config.js';
import { Policy } from './agent/policy.js';
import { Router, type ChannelSink } from './agent/router.js';
import { Worker, type WorkerDeps } from './agent/worker.js';
import { createProvider } from './providers/index.js';
import { createDefaultTools } from './tools/index.js';
import { Scheduler } from './runtime/scheduler.js';
import { Watchdog } from './runtime/watchdog.js';
import { id, log, now, COLORS } from './kernel/util.js';

/** 长期记忆：一份人类可读的 markdown，Router 每次都带上 */
export class Memory {
  private readonly file: string;
  private facts: string[] = [];

  constructor(dataDir: string) {
    this.file = resolve(dataDir, 'MEMORY.md');
    mkdirSync(dataDir, { recursive: true });
    if (existsSync(this.file)) {
      this.facts = readFileSync(this.file, 'utf8')
        .split('\n')
        .map((l) => l.replace(/^[-*]\s*/, '').trim())
        .filter((l) => l && !l.startsWith('#'));
    }
  }

  all(): string[] {
    return this.facts.slice(0, 80);
  }

  add(fact: string): void {
    const clean = fact.trim();
    if (!clean || this.facts.includes(clean)) return;
    this.facts.push(clean);
    this.flush();
  }

  forget(keyword: string): number {
    const before = this.facts.length;
    this.facts = this.facts.filter((f) => !f.includes(keyword));
    this.flush();
    return before - this.facts.length;
  }

  private flush(): void {
    writeFileSync(this.file, `# Guys 长期记忆\n\n${this.facts.map((f) => `- ${f}`).join('\n')}\n`, 'utf8');
  }
}

/**
 * Orchestrator：把内核零件装成一台机器。
 * 对外只暴露四件事 —— 投递、审批、取消、查状态。
 */
export class Orchestrator {
  readonly config: GuysConfig;
  readonly store: Store;
  readonly router: Router;
  readonly scheduler: Scheduler;
  readonly watchdog: Watchdog;
  readonly policy: Policy;
  readonly workers: Worker[] = [];
  readonly memory: Memory;
  readonly sinks = new Map<ChannelKind, ChannelSink>();

  private startedAt = now();

  constructor(config: Partial<GuysConfig> = {}) {
    this.config = loadConfig(config);
    mkdirSync(this.config.dataDir, { recursive: true });

    const journal = new Journal(resolve(this.config.dataDir, 'journal.jsonl'));
    this.store = new Store(journal);
    this.memory = new Memory(this.config.dataDir);
    this.policy = new Policy(this.config.autonomy);

    const provider = createProvider(this.config);
    const tools = createDefaultTools();
    log('guys', `provider=${provider.name} model=${provider.model} autonomy=${this.config.autonomy}`, COLORS.cyan);

    const deps: WorkerDeps = {
      store: this.store,
      tools,
      provider,
      policy: this.policy,
      dataDir: this.config.dataDir,
      onStream: (taskId, delta) => this.streamListeners.forEach((fn) => fn(taskId, delta)),
      onFinished: (task) => void this.router.onTaskFinished(task),
    };

    for (let i = 0; i < Math.max(1, this.config.concurrency); i++) {
      const name = `worker-${String.fromCharCode(65 + i)}`;
      this.workers.push(new Worker(id('wk'), name, deps));
    }

    this.router = new Router({
      store: this.store,
      provider,
      config: this.config,
      sinks: this.sinks,
      acquireWorker: () => this.workers.find((w) => !w.busy && !w.info.taskId) ?? null,
      memory: () => this.memory.all(),
    });

    this.scheduler = new Scheduler({ store: this.store, router: this.router });
    this.watchdog = new Watchdog(this.store, () => this.workers);
  }

  /* --------------------------- 生命周期 --------------------------- */

  private streamListeners = new Set<(taskId: string, delta: string) => void>();

  onStream(fn: (taskId: string, delta: string) => void): () => void {
    this.streamListeners.add(fn);
    return () => this.streamListeners.delete(fn);
  }

  start(): void {
    this.watchdog.recoverOrphans();
    this.watchdog.start();
    this.scheduler.start();
    this.router.dispatch();
    log('guys', `就绪，${this.workers.length} 个 worker 待命`, COLORS.green);
  }

  stop(): void {
    this.watchdog.stop();
    this.scheduler.stop();
    for (const w of this.workers) w.cancel('系统关闭');
  }

  /* --------------------------- 对外动作 --------------------------- */

  use(sink: ChannelSink): this {
    this.sinks.set(sink.kind, sink);
    return this;
  }

  async submit(text: string, opts: Partial<InboundEvent> = {}): Promise<Task[]> {
    const event: InboundEvent = {
      id: opts.id ?? id('evt'),
      channel: opts.channel ?? 'http',
      threadKey: opts.threadKey ?? 'web:main',
      actor: opts.actor ?? 'user',
      text,
      meta: opts.meta ?? {},
      at: now(),
    };
    return this.router.submit(event);
  }

  approve(approvalId: string, by = 'user', note = ''): boolean {
    return this.router.resolveApproval(approvalId, true, by, note, this.workers);
  }

  reject(approvalId: string, by = 'user', note = ''): boolean {
    return this.router.resolveApproval(approvalId, false, by, note, this.workers);
  }

  cancel(taskId: string): boolean {
    return this.router.cancel(taskId, this.workers);
  }

  /** 手动重试一个失败任务 */
  retry(taskId: string): boolean {
    const task = this.store.tasks.get(taskId);
    if (!task) return false;
    if (task.state !== 'failed' && task.state !== 'blocked') return false;
    this.store.write('task.updated', { id: taskId, state: 'queued', error: undefined, updatedAt: now() });
    this.router.dispatch();
    return true;
  }

  status() {
    return {
      ...this.store.summary(),
      uptimeMs: now() - this.startedAt,
      autonomy: this.config.autonomy,
      provider: this.config.provider,
      model: this.config.model,
      concurrency: this.config.concurrency,
    };
  }
}
