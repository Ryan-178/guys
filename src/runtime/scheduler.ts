import { readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Trigger } from '../types.js';
import type { Store } from '../kernel/store.js';
import type { Router } from '../agent/router.js';
import { id, log, now, COLORS } from '../kernel/util.js';

/* ------------------------------------------------------------------ */
/* 极简 cron：5 段，支持 * , - /                                     */
/* ------------------------------------------------------------------ */

export interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number>;
  month: Set<number>;
  weekday: Set<number>;
  /** 日期/星期是否为通配；两者都限定时按 cron 约定取「或」 */
  dayWildcard: boolean;
  weekdayWildcard: boolean;
}

const RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

export function parseCron(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron 需要 5 段：${expr}`);
  const sets = parts.map((part, i) => parseField(part, RANGES[i]!));
  return {
    minute: sets[0]!,
    hour: sets[1]!,
    day: sets[2]!,
    month: sets[3]!,
    weekday: sets[4]!,
    dayWildcard: parts[2] === '*',
    weekdayWildcard: parts[4] === '*',
  };
}

function parseField(part: string, [min, max]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const chunk of part.split(',')) {
    const [range, stepRaw] = chunk.split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step <= 0) throw new Error(`非法步长：${chunk}`);

    let from = min;
    let to = max;
    if (range !== '*') {
      if (range!.includes('-')) {
        const [a, b] = range!.split('-').map(Number);
        from = a!;
        to = b!;
      } else {
        from = Number(range);
        to = stepRaw ? max : Number(range);
      }
    }
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error(`非法字段：${chunk}`);
    for (let v = from; v <= to; v += step) {
      if (v >= min && v <= max) out.add(v);
    }
  }
  return out;
}

/** 只精确到分钟；同一分钟内多次 tick 由 lastFiredAt 去重 */
export function cronMatches(fields: CronFields, date: Date): boolean {
  const dayOk = fields.day.has(date.getDate());
  const weekOk = fields.weekday.has(date.getDay());

  let dateOk: boolean;
  if (fields.dayWildcard) dateOk = weekOk;
  else if (fields.weekdayWildcard) dateOk = dayOk;
  else dateOk = dayOk || weekOk;

  return (
    fields.minute.has(date.getMinutes()) && fields.hour.has(date.getHours()) && fields.month.has(date.getMonth() + 1) && dateOk
  );
}

/* ------------------------------------------------------------------ */
/* 调度器                                                              */
/* ------------------------------------------------------------------ */

export interface SchedulerDeps {
  store: Store;
  router: Router;
  /** 轮询间隔，默认 20s */
  intervalMs?: number;
}

/**
 * 事件驱动调度器。
 *
 * - cron：按分钟粒度触发周期性任务（日报、巡检、每日构建）
 * - watch：盯住外部资源 —— GitHub issue、文件系统、GitHub Actions CI
 * - webhook：由 HTTP 层直接投递，不经这里（`/api/alerts/:token`）
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private readonly parsed = new Map<string, CronFields>();

  constructor(private readonly deps: SchedulerDeps) {}

  add(trigger: Trigger): Trigger {
    const existing = [...this.deps.store.triggers.values()].find((t) => t.spec === trigger.spec && t.kind === trigger.kind);
    if (existing) return existing;
    const record: Trigger = { ...trigger, id: trigger.id || id('trg') };
    this.deps.store.write('trigger.created', record);
    log('scheduler', `+ ${record.kind} ${record.spec}`, COLORS.blue);
    return record;
  }

  start(): void {
    if (this.timer) return;
    const every = this.deps.intervalMs ?? 20_000;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), every);
    this.timer.unref?.();
    log('scheduler', `已启动（每 ${every / 1000}s 检查一次）`, COLORS.blue);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(at = new Date()): Promise<void> {
    for (const trigger of this.deps.store.triggers.values()) {
      if (!trigger.enabled) continue;
      if (trigger.kind === 'cron') {
        if (this.firedThisMinute(trigger, at)) continue;
        const fields = this.fields(trigger.spec);
        if (fields && cronMatches(fields, at)) await this.fire(trigger, '定时触发');
      } else if (trigger.kind === 'watch' && trigger.spec.startsWith('github:issues')) {
        await this.pollGithubIssues(trigger);
      } else if (trigger.kind === 'watch' && trigger.spec.startsWith('fs:')) {
        await this.pollFilesystem(trigger);
      } else if (trigger.kind === 'watch' && trigger.spec.startsWith('ci:')) {
        await this.pollCi(trigger);
      }
    }
  }

  private fields(spec: string): CronFields | null {
    const cached = this.parsed.get(spec);
    if (cached) return cached;
    try {
      const f = parseCron(spec);
      this.parsed.set(spec, f);
      return f;
    } catch (err) {
      log('scheduler', `cron 解析失败 ${spec}: ${(err as Error).message}`, COLORS.red);
      return null;
    }
  }

  private firedThisMinute(trigger: Trigger, at: Date): boolean {
    if (!trigger.lastFiredAt) return false;
    return Math.floor(trigger.lastFiredAt / 60_000) === Math.floor(at.getTime() / 60_000);
  }

  private async fire(trigger: Trigger, reason: string, channel: 'cron' | 'system' | 'github' = 'cron'): Promise<void> {
    this.deps.store.write('trigger.updated', { id: trigger.id, lastFiredAt: now() });
    log('scheduler', `⚡ ${trigger.title}（${reason}）`, COLORS.blue);
    await this.deps.router.submit({
      id: id('evt'),
      channel,
      threadKey: `${channel}:${trigger.id}`,
      actor: 'scheduler',
      text: trigger.goal,
      meta: { triggerId: trigger.id, reason },
      at: now(),
    });
  }

  /* --------------------------- 文件系统 --------------------------- */

  private lastFs = new Map<string, Map<string, string>>();

  /**
   * 盯住一个目录：只比 mtime + size，不做内容哈希 —— 目的是「知道变了」，
   * 不是做审计。首次只建立基线，不触发，避免一启动就炸一堆任务。
   */
  private async pollFilesystem(trigger: Trigger): Promise<void> {
    const root = trigger.spec.slice('fs:'.length).trim();
    if (!root) return;
    const nowAt = now();
    if (trigger.lastFiredAt && nowAt - trigger.lastFiredAt < 60_000) return;

    const snapshot = new Map<string, string>();
    const walk = (dir: string, depth: number): void => {
      if (depth > 3 || snapshot.size > 300) return;
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (snapshot.size > 300) return;
        if (name.startsWith('.') || name === 'node_modules') continue;
        const abs = resolve(dir, name);
        try {
          const info = statSync(abs);
          if (info.isDirectory()) {
            walk(abs, depth + 1);
          } else {
            snapshot.set(abs, `${info.mtimeMs}:${info.size}`);
          }
        } catch {
          /* 文件在扫描途中消失，忽略 */
        }
      }
    };
    walk(resolve(root), 0);

    const prev = this.lastFs.get(trigger.id);
    this.lastFs.set(trigger.id, snapshot);
    if (!prev) return; // 首轮建立基线

    const changed: string[] = [];
    for (const [file, stamp] of snapshot) {
      if (prev.get(file) !== stamp) changed.push(file);
    }
    for (const file of prev.keys()) {
      if (!snapshot.has(file)) changed.push(`${file}（已删除）`);
    }
    if (!changed.length) return;

    await this.fire(
      trigger,
      `文件变化：${changed
        .slice(0, 5)
        .map((f) => f.replace(root, '.'))
        .join('、')}${changed.length > 5 ? ` 等 ${changed.length} 个` : ''}`,
      'system',
    );
  }

  /* --------------------------- GitHub Actions --------------------------- */

  private lastCiRun = new Map<string, number>();

  /** 只对「新的失败」叫醒人：首次轮询记下最新 run，不把历史失败当成刚发生 */
  private async pollCi(trigger: Trigger): Promise<void> {
    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
    const repo = trigger.spec.slice('ci:'.length).trim();
    if (!token || !repo.includes('/')) return;

    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs?per_page=5`, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const json = (await res.json()) as {
        workflow_runs?: Array<{ id: number; name?: string; head_branch?: string; conclusion?: string | null; html_url?: string }>;
      };
      const runs = json.workflow_runs ?? [];
      const newest = runs[0]?.id ?? 0;
      const seen = this.lastCiRun.get(trigger.id);
      this.lastCiRun.set(trigger.id, Math.max(newest, seen ?? 0));
      if (seen === undefined) return;

      const fresh = runs.filter((r) => r.id > seen && ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion ?? ''));
      for (const run of fresh.slice(0, 3)) {
        await this.fire(
          trigger,
          `CI 失败：${run.name ?? 'workflow'} @ ${run.head_branch ?? '?'} ${run.html_url ?? ''}`.trim(),
          'github',
        );
      }
    } catch {
      // 网络抖动不抛
    }
  }

  /* --------------------------- GitHub issue 轮询 --------------------------- */

  private lastSeenIssue = new Map<string, number>();

  private async pollGithubIssues(trigger: Trigger): Promise<void> {
    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
    const repo = process.env.GITHUB_REPO;
    if (!token || !repo) return;

    const label = trigger.spec.split(':').slice(2).join(':') || '';
    const url = `https://api.github.com/repos/${repo}/issues?state=open&per_page=20${
      label ? `&labels=${encodeURIComponent(label)}` : ''
    }`;

    try {
      const res = await fetch(url, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) return;
      const issues = (await res.json()) as Array<{ number: number; title: string; body: string | null; pull_request?: unknown }>;

      for (const issue of issues) {
        if (issue.pull_request) continue;
        const seen = this.lastSeenIssue.get(`${repo}#${issue.number}`) ?? 0;
        if (issue.number <= seen) continue;
        this.lastSeenIssue.set(`${repo}#${issue.number}`, issue.number);

        await this.deps.router.submit({
          id: id('evt'),
          channel: 'github',
          threadKey: `gh:${repo}:issue:${issue.number}`,
          actor: 'github',
          text: `仓库 ${repo} 的 issue #${issue.number}：${issue.title}\n\n${issue.body ?? ''}`,
          meta: { repo, issue: issue.number, triggerId: trigger.id },
          at: now(),
        });
      }
    } catch {
      // 网络抖动不抛
    }
  }
}
