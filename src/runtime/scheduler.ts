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
 * - watch：盯住外部资源（目前实现 GitHub issue 标签轮询）
 * - webhook：由 HTTP 层直接投递，不经这里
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

  private async fire(trigger: Trigger, reason: string): Promise<void> {
    this.deps.store.write('trigger.updated', { id: trigger.id, lastFiredAt: now() });
    log('scheduler', `⚡ ${trigger.title}（${reason}）`, COLORS.blue);
    await this.deps.router.submit({
      id: id('evt'),
      channel: 'cron',
      threadKey: `cron:${trigger.id}`,
      actor: 'scheduler',
      text: trigger.goal,
      meta: { triggerId: trigger.id, reason },
      at: now(),
    });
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
