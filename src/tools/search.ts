import type { SearchProvider, Tool } from '../types.js';
import { argNumber, argString } from './registry.js';

export interface SearchConfig {
  provider: SearchProvider;
  key?: string;
  /** DeepSeek Search API 的 Base URL，默认 https://api.deepseek.com */
  baseUrl?: string;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

const TIMEOUT_MS = 12_000;
const MAX_RESULTS = 8;

/**
 * web.search：先搜再抓。
 *
 * 设计取舍：
 * 1. 有商业搜索 Key 就用（结果质量稳定），没有就回落到 DuckDuckGo 的 HTML 页面，
 *    保证「不开 Key 也能联网查资料」，而不是给一个永远 501 的假按钮。
 * 2. 只返回标题 / 链接 / 摘要，不代抓正文 —— 正文交给 web.fetch，
 *    这样每一步的边界都很清楚：搜索是「找入口」，抓取是「读内容」。
 */
export function createSearchTool(getConfig: () => SearchConfig, fetchImpl: typeof fetch = fetch): Tool {
  return {
    risk: 'low',
    schema: {
      name: 'web.search',
      description: '联网搜索，返回若干条「标题 + 链接 + 摘要」。要读正文再用 web.fetch。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词，尽量具体' },
          max: { type: 'number', description: `最多返回几条，默认 5，上限 ${MAX_RESULTS}` },
        },
        required: ['query'],
      },
    },
    async run(args, ctx) {
      const query = argString(args, 'query').trim();
      if (!query) return { ok: false, output: '缺少 query 参数' };
      if (query.length > 400) return { ok: false, output: '检索词太长（上限 400 字符）' };

      const max = Math.max(1, Math.min(MAX_RESULTS, argNumber(args, 'max', 5)));
      const cfg = getConfig();
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]);

      try {
        const hits = normalizeHits(await search(cfg, query, max, signal, fetchImpl), max);
        if (!hits.length) return { ok: true, output: '没有搜到结果。换个说法或换关键词再试。', data: { provider: cfg.provider, hits: [] } };

        const text = hits
          .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet || '（无摘要）'}`)
          .join('\n');

        return {
          ok: true,
          output: `搜索来源：${cfg.provider}｜检索词：${query}\n\n${text}`,
          data: { provider: cfg.provider, query, hits },
        };
      } catch (err) {
        return { ok: false, output: `搜索失败：${(err as Error).message}` };
      }
    },
  };
}

async function search(
  cfg: SearchConfig,
  query: string,
  max: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  switch (cfg.provider) {
    case 'deepseek':
      return deepseek(cfg, query, max, signal, fetchImpl);
    case 'tavily':
      return tavily(cfg, query, max, signal, fetchImpl);
    case 'serper':
      return serper(cfg, query, max, signal, fetchImpl);
    case 'bing':
      return bing(cfg, query, max, signal, fetchImpl);
    case 'brave':
      return brave(cfg, query, max, signal, fetchImpl);
    default:
      return duckduckgo(query, max, signal, fetchImpl);
  }
}

/**
 * DeepSeek Search API：POST /v1/tools/search，Bearer 鉴权，和模型共用同一把 Key。
 * 返回里 snippet 适合展示、summary 适合喂模型；两个都空才当没摘要。
 */
async function deepseek(
  cfg: SearchConfig,
  query: string,
  max: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const base = (cfg.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '');
  const res = await requestWithRetry(
    `${base}/v1/tools/search`,
    {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${needKey(cfg, 'deepseek')}`,
      },
      body: JSON.stringify({ query, count: max, need_content: false }),
    },
    fetchImpl,
    'deepseek',
  );

  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; snippet?: string; summary?: string }>;
  };
  return (data.results ?? []).slice(0, max).map((r) => ({
    title: r.title ?? r.url ?? '（无标题）',
    url: r.url ?? '',
    snippet: (r.snippet || r.summary || '').trim(),
  }));
}

/** 429 / 5xx 值得重试一次；401 / 402 不重试，直接说清楚原因 */
async function requestWithRetry(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  label: string,
): Promise<Response> {
  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    res = await fetchImpl(url, init);
    if (res.ok) return res;
    if (!(res.status === 429 || res.status >= 500) || attempt === 1) break;
    const retryAfter = Number(res.headers.get('retry-after')) * 1000;
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 2_000) : 400 * (attempt + 1);
    await new Promise((r) => setTimeout(r, wait));
  }
  const status = res?.status ?? 0;
  const hint =
    status === 401
      ? '（Key 无效或已过期）'
      : status === 402
        ? '（余额不足）'
        : status === 429
          ? '（超过 QPS 限制，稍后重试）'
          : status >= 500
            ? '（服务端暂时不可用，稍后重试）'
            : '';
  throw new Error(`${label} HTTP ${status}${hint}`);
}

function needKey(cfg: SearchConfig, provider: string): string {
  if (!cfg.key) throw new Error(`未配置 ${provider} 搜索 Key`);
  return cfg.key;
}

async function tavily(
  cfg: SearchConfig,
  query: string,
  max: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const res = await requestWithRetry(
    'https://api.tavily.com/search',
    {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: needKey(cfg, 'tavily'), query, max_results: max, search_depth: 'basic' }),
    },
    fetchImpl,
    'tavily',
  );
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? []).slice(0, max).map((r) => ({
    title: r.title ?? r.url ?? '（无标题）',
    url: r.url ?? '',
    snippet: r.content ?? '',
  }));
}

async function serper(
  cfg: SearchConfig,
  query: string,
  max: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const res = await requestWithRetry(
    'https://google.serper.dev/search',
    {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', 'X-API-KEY': needKey(cfg, 'serper') },
      body: JSON.stringify({ q: query, num: max }),
    },
    fetchImpl,
    'serper',
  );
  const data = (await res.json()) as { organic?: Array<{ title?: string; link?: string; snippet?: string }> };
  return (data.organic ?? []).slice(0, max).map((r) => ({
    title: r.title ?? r.link ?? '（无标题）',
    url: r.link ?? '',
    snippet: r.snippet ?? '',
  }));
}

async function bing(
  cfg: SearchConfig,
  query: string,
  max: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const url = `https://api.bing.microsoft.com/v7.0/search?q=${encodeURIComponent(query)}&count=${max}&mkt=zh-CN`;
  const res = await requestWithRetry(
    url,
    { signal, headers: { 'Ocp-Apim-Subscription-Key': needKey(cfg, 'bing') } },
    fetchImpl,
    'bing',
  );
  const data = (await res.json()) as {
    webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string }> };
  };
  return (data.webPages?.value ?? []).slice(0, max).map((r) => ({
    title: r.name ?? r.url ?? '（无标题）',
    url: r.url ?? '',
    snippet: r.snippet ?? '',
  }));
}

async function brave(
  cfg: SearchConfig,
  query: string,
  max: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`;
  const res = await requestWithRetry(
    url,
    { signal, headers: { accept: 'application/json', 'X-Subscription-Token': needKey(cfg, 'brave') } },
    fetchImpl,
    'brave',
  );
  const data = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  return (data.web?.results ?? []).slice(0, max).map((r) => ({
    title: r.title ?? r.url ?? '（无标题）',
    url: r.url ?? '',
    snippet: r.description ?? '',
  }));
}

/**
 * 无 Key 兜底：DuckDuckGo 的 HTML 端点。
 * 它的结果链接是 /l/?uddg=<encoded> 形式，要还原成真实 URL；
 * 解析刻意保守 —— 认不出结构就返回空，不猜、不编。
 */
async function duckduckgo(
  query: string,
  max: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const res = await requestWithRetry(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=cn-zh`,
    {
      signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; guys-agent/0.2; +https://github.com/Ryan-178/guys)',
        accept: 'text/html',
      },
    },
    fetchImpl,
    'duckduckgo',
  );

  const html = await res.text();
  return parseDuckDuckGo(html, max);
}

/** 去空、去重、去 HTML 标签，保证 tool 输出永远是干净的「标题/链接/摘要」 */
export function normalizeHits(hits: SearchHit[], max: number): SearchHit[] {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const hit of hits) {
    const url = hit.url?.trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    let canonical = url;
    try {
      const u = new URL(url);
      u.hash = '';
      // 常见跟踪参数不影响「是不是同一篇」，去掉后再去重
      for (const key of [...u.searchParams.keys()]) {
        if (/^(utm_|spm|from|ref|source|fbclid|gclid)/i.test(key)) u.searchParams.delete(key);
      }
      canonical = u.toString();
    } catch {
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push({
      title: cleanText(hit.title || url).slice(0, 160),
      url: canonical,
      snippet: cleanText(hit.snippet ?? '').slice(0, 600),
    });
    if (out.length >= max) break;
  }
  return out;
}

function cleanText(text: string): string {
  return decodeEntities(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 单独抽出来，方便测试直接喂一段 HTML */
export function parseDuckDuckGo(html: string, max = 5): SearchHit[] {
  const hits: SearchHit[] = [];
  const blocks = html.split(/<div[^>]+class="[^"]*result__body[^"]*"/i).slice(1);

  for (const block of blocks) {
    if (hits.length >= max) break;
    const link = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!link) continue;

    const url = normalizeDdgUrl(decodeEntities(link[1]));
    if (!url) continue;

    const snippetMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(block);
    hits.push({
      title: stripTags(decodeEntities(link[2])).trim() || url,
      url,
      snippet: snippetMatch ? stripTags(decodeEntities(snippetMatch[1])).replace(/\s+/g, ' ').trim() : '',
    });
  }
  return hits;
}

function normalizeDdgUrl(raw: string): string {
  let href = raw.trim();
  if (href.startsWith('//')) href = `https:${href}`;
  try {
    const url = new URL(href, 'https://duckduckgo.com');
    const uddg = url.searchParams.get('uddg');
    if (uddg) return decodeURIComponent(uddg);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}
