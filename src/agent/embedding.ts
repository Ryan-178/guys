import type { ProviderName } from '../types.js';

/**
 * 记忆的向量层。
 *
 * 两条路，按可用性自动选：
 * 1. **本地向量**（永远可用）：hash n-gram + 次线性词频 + L2 归一化。
 *    它不是「语义模型」，但能把「pnpm 装依赖」和「用 pnpm 而不是 npm」拉到一起，
 *    且零依赖、零网络、结果可复现 —— 检索打分必须稳定，不能因为没配 Key 就变瞎。
 * 2. **远程 embedding**（配了 OpenAI / Gemini 才算）：真语义向量，带模型名一起存，
 *    换模型时旧向量自动失效重建，绝不混用不同维度的向量。
 *
 * 打分时两者不叠加：有远程向量就用远程，没有就退回本地，
 * 避免「一半事实有语义向量、一半没有」导致排序失真。
 */

export const LOCAL_DIM = 384;

/** FNV-1a：稳定、短、够散，避免引入依赖 */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 中文按字 + 二元组，英文按词 + 词干化的粗略前缀 */
export function features(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (const word of lower.match(/[a-z0-9_]+/g) ?? []) {
    if (word.length >= 2) out.push(`w:${word}`);
    if (word.length >= 5) out.push(`p:${word.slice(0, 4)}`);
  }
  for (const run of lower.replace(/[^\u4e00-\u9fa5]+/g, ' ').split(/\s+/)) {
    for (const ch of run) out.push(`c:${ch}`);
    for (let i = 0; i < run.length - 1; i += 1) out.push(`b:${run.slice(i, i + 2)}`);
  }
  return out;
}

export function localEmbed(text: string, dim = LOCAL_DIM): number[] {
  const vec = new Array<number>(dim).fill(0);
  const counts = new Map<string, number>();
  for (const f of features(text)) counts.set(f, (counts.get(f) ?? 0) + 1);

  for (const [feature, count] of counts) {
    // 次线性词频：长文档不会因为重复一个词就压过短句
    const weight = 1 + Math.log(count);
    const bucket = hash(feature) % dim;
    const sign = (hash(`s:${feature}`) & 1) === 0 ? 1 : -1;
    vec[bucket] = (vec[bucket] ?? 0) + weight * sign;
  }
  return normalize(vec);
}

export function normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

export function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot; // 两边都已归一化
}

export type EmbedProviderName = 'local' | 'openai' | 'gemini' | 'off';

export interface EmbedConfig {
  provider: EmbedProviderName;
  key?: string;
  baseUrl?: string;
  model: string;
}

/**
 * 远程 embedding 客户端。失败一律抛错，由调用方决定是否退本地 ——
 * 这里绝不返回「假装是向量」的零向量。
 */
export class Embedder {
  constructor(private readonly cfg: () => EmbedConfig) {}

  get config(): EmbedConfig {
    return this.cfg();
  }

  /** 用于给缓存打标：模型换了，旧向量必须重建 */
  get label(): string {
    const c = this.cfg();
    return c.provider === 'local' || c.provider === 'off' ? `local:${LOCAL_DIM}` : `${c.provider}:${c.model}`;
  }

  get available(): boolean {
    const c = this.cfg();
    return (c.provider === 'openai' || c.provider === 'gemini') && Boolean(c.key);
  }

  async embed(texts: string[], kind: 'document' | 'query' = 'document'): Promise<number[][]> {
    if (!texts.length) return [];
    const c = this.cfg();
    if (!this.available) return texts.map((t) => localEmbed(t));

    if (c.provider === 'openai') {
      const res = await fetch(`${trimSlash(c.baseUrl ?? 'https://api.openai.com/v1')}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${c.key}` },
        body: JSON.stringify({ model: c.model, input: texts }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`embedding 失败 ${res.status}`);
      const json = (await res.json()) as { data?: Array<{ embedding?: number[]; index?: number }> };
      const out = new Array<number[]>(texts.length);
      for (const [i, item] of (json.data ?? []).entries()) {
        out[item.index ?? i] = item.embedding ?? [];
      }
      if (out.some((v) => !v || v.length === 0)) throw new Error('embedding 返回不完整');
      return out;
    }

    // Gemini: batchEmbedContents
    const model = c.model.startsWith('models/') ? c.model : `models/${c.model}`;
    const res = await fetch(
      `${trimSlash(c.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta')}/${model}:batchEmbedContents`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': c.key ?? '' },
        body: JSON.stringify({
          requests: texts.map((text) => ({ model, content: { parts: [{ text }] }, taskType: kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT' })),
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!res.ok) throw new Error(`embedding 失败 ${res.status}`);
    const json = (await res.json()) as { embeddings?: Array<{ values?: number[] }> };
    const out = (json.embeddings ?? []).map((e) => e.values ?? []);
    if (out.length !== texts.length || out.some((v) => v.length === 0)) throw new Error('embedding 返回不完整');
    return out;
  }
}

export function embedConfigFromEnv(
  provider: ProviderName,
  env: (name: string) => string | undefined = (n) => process.env[n],
): EmbedConfig {
  const raw = (env('GUYS_EMBED_PROVIDER') ?? 'auto').toLowerCase();
  const openaiKey = env('OPENAI_API_KEY');
  const geminiKey = env('GEMINI_API_KEY') ?? env('GOOGLE_API_KEY');

  if (raw === 'off' || raw === 'local') {
    return { provider: raw === 'off' ? 'off' : 'local', model: `local-${LOCAL_DIM}` };
  }
  if (raw === 'openai' && openaiKey) {
    return {
      provider: 'openai',
      key: openaiKey,
      baseUrl: env('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1',
      model: env('GUYS_EMBED_MODEL') ?? 'text-embedding-3-small',
    };
  }
  if (raw === 'gemini' && geminiKey) {
    return {
      provider: 'gemini',
      key: geminiKey,
      baseUrl: env('GEMINI_BASE_URL') ?? 'https://generativelanguage.googleapis.com/v1beta',
      model: env('GUYS_EMBED_MODEL') ?? 'text-embedding-004',
    };
  }
  if (raw === 'auto') {
    if (openaiKey) {
      return {
        provider: 'openai',
        key: openaiKey,
        baseUrl: env('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1',
        model: env('GUYS_EMBED_MODEL') ?? 'text-embedding-3-small',
      };
    }
    if (geminiKey) {
      return {
        provider: 'gemini',
        key: geminiKey,
        baseUrl: env('GEMINI_BASE_URL') ?? 'https://generativelanguage.googleapis.com/v1beta',
        model: env('GUYS_EMBED_MODEL') ?? 'text-embedding-004',
      };
    }
  }
  return { provider: 'local', model: `local-${LOCAL_DIM}` };
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}
