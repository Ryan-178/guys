import type { ChatUsage, ProviderName } from '../types.js';

/**
 * 单价（美元 / 百万 token）。
 *
 * 这里只是**兜底表**：真正的价目来自 models.dev 目录（含缓存读写单价），
 * 目录取不到时才退回这张表，保证「离线也不会把成本算成 0」。
 * 匹配顺序：先看具体型号前缀，再看品牌兜底。
 */
export interface Price {
  in: number;
  out: number;
  /** 命中缓存的输入单价；不给就按 input 的 10% 估（主流厂商大多是这个量级） */
  cacheRead?: number;
  /** 写入缓存的单价；不给就按 input 的 1.25 倍估（Anthropic 的口径） */
  cacheWrite?: number;
}

const MODEL_PRICES: Array<[RegExp, Price]> = [
  [/deepseek-reasoner/i, { in: 0.55, out: 2.19, cacheRead: 0.14 }],
  [/deepseek/i, { in: 0.27, out: 1.1, cacheRead: 0.07 }],
  [/claude.*(opus)/i, { in: 15, out: 75, cacheRead: 1.5, cacheWrite: 18.75 }],
  [/claude.*(haiku)/i, { in: 0.8, out: 4, cacheRead: 0.08, cacheWrite: 1 }],
  [/claude/i, { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
  [/gpt-5|gpt-6|^o[1-9]/i, { in: 1.25, out: 10, cacheRead: 0.125 }],
  [/gpt-4\.1-mini|gpt-4o-mini/i, { in: 0.4, out: 1.6, cacheRead: 0.04 }],
  [/gpt-4|gpt-3\.5/i, { in: 2, out: 8, cacheRead: 0.5 }],
  [/gemini.*flash/i, { in: 0.3, out: 2.5, cacheRead: 0.075 }],
  [/gemini/i, { in: 1.25, out: 10, cacheRead: 0.31 }],
  [/grok/i, { in: 3, out: 15, cacheRead: 0.75 }],
];

const PROVIDER_FALLBACK: Record<ProviderName, Price> = {
  deepseek: { in: 0.27, out: 1.1, cacheRead: 0.07 },
  anthropic: { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  openai: { in: 2, out: 8, cacheRead: 0.5 },
  gemini: { in: 1.25, out: 10, cacheRead: 0.31 },
  grok: { in: 3, out: 15, cacheRead: 0.75 },
  zhipu: { in: 0.6, out: 2.2, cacheRead: 0.06 },
  compatible: { in: 1, out: 3, cacheRead: 0.1 },
  mock: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
};

/**
 * 目录价目注入点。
 *
 * models.dev 比手写正则权威，但它要联网、也可能某天取不到；
 * 所以设计成「先问目录，目录没答案再用本地表」，pricing 模块本身无状态、可单测。
 */
type PriceResolver = (provider: ProviderName, model: string) => Price | undefined;
let resolver: PriceResolver | undefined;

export function setPriceResolver(fn: PriceResolver | undefined): void {
  resolver = fn;
}

export function priceOf(provider: ProviderName, model: string): Price {
  if (provider === 'mock') return { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
  const fromCatalog = resolver?.(provider, model);
  if (fromCatalog && Number.isFinite(fromCatalog.in) && Number.isFinite(fromCatalog.out)) {
    return {
      in: fromCatalog.in,
      out: fromCatalog.out,
      cacheRead: fromCatalog.cacheRead ?? fromCatalog.in * 0.1,
      cacheWrite: fromCatalog.cacheWrite ?? fromCatalog.in * 1.25,
    };
  }
  for (const [pattern, price] of MODEL_PRICES) {
    if (pattern.test(model)) return withCacheDefaults(price);
  }
  return withCacheDefaults(PROVIDER_FALLBACK[provider] ?? { in: 1, out: 3 });
}

function withCacheDefaults(p: Price): Price {
  return { in: p.in, out: p.out, cacheRead: p.cacheRead ?? p.in * 0.1, cacheWrite: p.cacheWrite ?? p.in * 1.25 };
}

export interface CostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/** 一次调用的成本拆解（美元）：三段输入分开算，缓存不再按原价计费 */
export function costOf(provider: ProviderName, model: string, usage: ChatUsage): CostBreakdown {
  const p = priceOf(provider, model);
  const input = (usage.promptTokens * p.in) / 1_000_000;
  const output = (usage.completionTokens * p.out) / 1_000_000;
  const cacheRead = ((usage.cacheReadTokens ?? 0) * (p.cacheRead ?? 0)) / 1_000_000;
  const cacheWrite = ((usage.cacheWriteTokens ?? 0) * (p.cacheWrite ?? 0)) / 1_000_000;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

/** 兼容旧签名：只要总价时用它 */
export function estimateCost(
  provider: ProviderName,
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  return costOf(provider, model, { promptTokens, completionTokens }).total;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
