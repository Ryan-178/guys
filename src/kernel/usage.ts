import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatUsage } from '../types.js';
import { costOf, type CostBreakdown } from './pricing.js';
import { now } from './util.js';

/**
 * 用量账本。
 *
 * 为什么单开一个文件而不是从任务里反推：一次任务只记总 token，
 * 看不出「哪一次调用吃了 4 万上下文」「缓存到底命中没有」。账本按**调用**记，
 * 一行一条 JSONL，追加写、不重写，崩了也只丢最后一行。
 *
 * 计价一律按 models.dev 目录价折算成美元，订阅套餐（token plan）同样按目录价**估算**，
 * 因为订阅只改「怎么付钱」，不改「这一次调用值多少钱」——面板上显示的是估价，不是账单。
 */
export type UsageKind = 'task' | 'selfcheck' | 'prompt' | 'voice' | 'cluster' | 'probe' | 'subagent' | 'other';

export interface UsageRecord {
  ts: number;
  kind: UsageKind;
  provider: string;
  model: string;
  connectionId?: string;
  taskId?: string;
  /** 未缓存的输入 token */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: CostBreakdown;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  tokens: number;
  costUsd: number;
  requests: number;
  /** 缓存命中率：cacheRead / (cacheRead + 未缓存输入) */
  cacheHitRate: number;
}

export interface UsageDay extends UsageTotals {
  date: string;
}

export interface UsageByModel extends UsageTotals {
  provider: string;
  model: string;
  /** 最近一次调用的时间 */
  lastAt: number;
}

export interface UsageSummary {
  days: number;
  from: number;
  to: number;
  totals: UsageTotals;
  /** 窗口内每一天，缺数据的日子补 0，前端不用自己补 */
  series: UsageDay[];
  byModel: UsageByModel[];
  /** 同一窗口的上一段，用来看涨跌 */
  previous: UsageTotals;
}

const DAY = 86_400_000;

function emptyTotals(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    tokens: 0,
    costUsd: 0,
    requests: 0,
    cacheHitRate: 0,
  };
}

function addInto(t: UsageTotals, r: UsageRecord): void {
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite += r.cacheWrite;
  t.reasoning += r.reasoning;
  t.tokens += r.input + r.output + r.cacheRead + r.cacheWrite;
  t.costUsd += r.cost.total;
  t.requests += 1;
}

function finish(t: UsageTotals): UsageTotals {
  const denom = t.cacheRead + t.input;
  t.cacheHitRate = denom > 0 ? t.cacheRead / denom : 0;
  return t;
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  const m = `${d.getMonth() + 1}`.padStart(2, '0');
  const day = `${d.getDate()}`.padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export class UsageLedger {
  private readonly file: string;
  private readonly records: UsageRecord[] = [];
  private readonly keepMs = 120 * DAY;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'usage.jsonl');
    mkdirSync(dataDir, { recursive: true });
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    const cutoff = now() - this.keepMs;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as UsageRecord;
        if (!r || typeof r.ts !== 'number' || r.ts < cutoff) continue;
        this.records.push(r);
      } catch {
        // 半行（上次崩在写一半）直接跳过，不让它毁掉整个账本
      }
    }
  }

  /** 记一次调用。usage 是协议层给的原始口径，成本在这里一次算清。 */
  record(input: {
    kind: UsageKind;
    provider: string;
    model: string;
    usage: ChatUsage;
    connectionId?: string;
    taskId?: string;
  }): UsageRecord {
    const u = input.usage;
    const cost = costOf(input.provider as never, input.model, u);
    const rec: UsageRecord = {
      ts: now(),
      kind: input.kind,
      provider: input.provider,
      model: input.model,
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      input: u.promptTokens,
      output: u.completionTokens,
      cacheRead: u.cacheReadTokens ?? 0,
      cacheWrite: u.cacheWriteTokens ?? 0,
      reasoning: u.reasoningTokens ?? 0,
      cost,
    };
    this.records.push(rec);
    // 追加写：崩了最多丢这一行，不会把历史写坏
    try {
      appendFileSync(this.file, `${JSON.stringify(rec)}\n`);
    } catch {
      // 落盘失败不影响任务本身；内存里还有，下次汇总照样能看到
    }
    return rec;
  }

  /** 最近 n 条（给面板底部的流水用） */
  recent(limit = 20): UsageRecord[] {
    return this.records.slice(-limit).reverse();
  }

  summary(days: number): UsageSummary {
    const span = Math.max(1, Math.min(180, Math.round(days)));
    const end = now();
    const start = end - span * DAY;
    const prevStart = start - span * DAY;

    const totals = emptyTotals();
    const previous = emptyTotals();
    const buckets = new Map<string, UsageTotals>();
    const models = new Map<string, UsageByModel>();

    for (let i = span - 1; i >= 0; i -= 1) {
      buckets.set(dayKey(end - i * DAY), emptyTotals());
    }

    for (const r of this.records) {
      if (r.ts >= start) {
        addInto(totals, r);
        const key = dayKey(r.ts);
        const bucket = buckets.get(key) ?? emptyTotals();
        addInto(bucket, r);
        buckets.set(key, bucket);

        const mk = `${r.provider}\u0000${r.model}`;
        const row = models.get(mk) ?? {
          provider: r.provider,
          model: r.model,
          lastAt: 0,
          ...emptyTotals(),
        };
        addInto(row, r);
        row.lastAt = Math.max(row.lastAt, r.ts);
        models.set(mk, row);
      } else if (r.ts >= prevStart) {
        addInto(previous, r);
      }
    }

    const series: UsageDay[] = [...buckets.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, t]) => ({ date, ...finish(t) }));

    const byModel = [...models.values()]
      .map((m) => Object.assign(m, finish(m)))
      .sort((a, b) => b.costUsd - a.costUsd);

    return {
      days: span,
      from: start,
      to: end,
      totals: finish(totals),
      series,
      byModel,
      previous: finish(previous),
    };
  }
}