import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Tool } from '../types.js';
import { argNumber, argString } from './registry.js';
import type { SearchConfig } from './search.js';

const MAX_CHARS = 20_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15_000;

/** 私网 / 回环 / 链路本地地址一律不抓，避免被当成 SSRF 跳板 */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
  // IPv4-mapped IPv6：::ffff:127.0.0.1 也要按 IPv4 判
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return isPrivateAddress(mapped[1]!);
  if (v.startsWith('::ffff:')) return true;
  const parts = v.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24 文档网段
  if (a === 198 && (b === 18 || b === 19)) return true; // 基准测试网段
  if (a === 198 && b === 51) return true; // 文档网段
  if (a === 203 && b === 0) return true; // 文档网段
  if (a >= 224) return true; // 组播 + 保留
  return false;
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * web.fetch：Research 模式的抓手。
 *
 * 只读、低风险，但它把「模型的知识」换成了「此刻的事实」，所以边界要收紧：
 * 只允许 http/https、拒绝私网地址、15 秒超时、只取文本。
 */
export function createWebFetchTool(getConfig?: () => SearchConfig): Tool {
  return {
  risk: 'low',
  schema: {
    name: 'web.fetch',
    description: '抓取一个公开网页并转成纯文本。只支持 http/https，拒绝内网地址。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整 URL，必须是 http 或 https' },
        maxChars: { type: 'number', description: `最多返回多少字符，默认 ${MAX_CHARS}` },
      },
      required: ['url'],
    },
  },
  async run(args, ctx) {
    const raw = argString(args, 'url');
    if (!raw) return { ok: false, output: '缺少 url 参数' };

    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, output: `不是合法 URL：${raw}` };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, output: `只支持 http/https，收到 ${url.protocol}` };
    }
    if (url.username || url.password) {
      return { ok: false, output: 'URL 不能带用户名/密码，避免把凭据发给第三方站点' };
    }

    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return { ok: false, output: `拒绝访问内网主机：${host}` };
    }

    try {
      const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
      const blocked = addresses.find((a) => isPrivateAddress(a.address));
      if (blocked) return { ok: false, output: `拒绝访问私网地址：${blocked.address}` };
    } catch (err) {
      return { ok: false, output: `域名解析失败：${(err as Error).message}` };
    }

    const max = argNumber(args, 'maxChars', MAX_CHARS);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]);

    // 有 DeepSeek Key 就先走官方 Fetch：它已经处理好正文抽取，返回的是干净 Markdown。
    // 拿不到（403 被安全策略拒、404 抽不出正文）再退回自己抓，两条路都不通才报错。
    const cfg = getConfig?.();
    let deepseekError = '';
    if (cfg?.key) {
      const page = await deepseekFetch(cfg, url.toString(), signal);
      if ('title' in page) {
        const text = page.content.trim();
        const clipped = text.length > max ? `${text.slice(0, max)}\n…（已截断，原文 ${text.length} 字符）` : text;
        return {
          ok: true,
          output: clipped || '（空页面）',
          data: { url: url.toString(), chars: text.length, provider: 'deepseek', title: page.title },
        };
      }
      deepseekError = page.error;
    }

    let page: Awaited<ReturnType<typeof fetchPublic>>;
    try {
      page = await fetchPublic(url, signal);
    } catch (err) {
      const tail = deepseekError ? `（DeepSeek Fetch 也没取到：${deepseekError}）` : '';
      return { ok: false, output: `抓取失败：${(err as Error).message}${tail}` };
    }

    const { finalUrl, status, statusText, type, truncated: bodyTruncated } = page;
    if (status < 200 || status >= 300) {
      const tail = deepseekError ? `；DeepSeek Fetch：${deepseekError}` : '';
      return { ok: false, output: `HTTP ${status} ${statusText}${tail}`, data: { url: finalUrl } };
    }

    if (type && !/text\/|json|xml|javascript|markdown/i.test(type)) {
      return { ok: false, output: `不是文本内容（content-type: ${type}）` };
    }

    const body = page.text;
    const text = /html/i.test(type) ? htmlToText(body) : body.trim();
    const clipped = text.length > max ? `${text.slice(0, max)}\n…（已截断，原文 ${text.length} 字符）` : text;
    const note = bodyTruncated ? '\n…（响应体超过 2MB，已截断）' : '';

    return {
      ok: true,
      output: (clipped || '（空页面）') + note,
      data: { url: finalUrl, chars: text.length, type, truncated: bodyTruncated },
    };
  },
  };
}

/**
 * 自己发请求时的安全外壳：
 * - 每一跳都重新解析并拒绝私网（`redirect: manual`，不让 fetch 自动跟到 127.0.0.1）；
 * - 最多 5 跳，防止重定向环；
 * - 只允许 http/https。
 *
 * 局限：DNS 在「检查」与「真正连接」之间仍可能被重绑定；要彻底消除需要把解析结果
 * 钉给连接层。这里先把最常见的「公网 302 到内网」堵住，并在文档里写明边界。
 */
/**
 * 自己发请求的安全外壳（防 SSRF / DNS 重绑定）。
 *
 * 关键点：**校验过的 IP 就是真正连的 IP**。
 * 先把域名解析成地址列表，逐个检查是否私网；通过后把其中一个地址写死进 socket 的
 * `host`，`Host` 头和 TLS `servername` 仍然用域名。这样即使 DNS 在检查完成后被
 * 重绑定到 127.0.0.1，连接也不会跟着改——校验与连接是同一个确定的地址。
 *
 * 其他约束：只允许 http/https；最多 5 跳且每跳重新校验；不自动跟随（redirect: manual）；
 * 带用户名密码的 URL 一律拒绝。
 */
async function fetchPublic(
  initial: URL,
  signal: AbortSignal,
): Promise<{ text: string; finalUrl: string; status: number; statusText: string; type: string; truncated: boolean }> {
  let current = initial;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error(`只支持 http/https，收到 ${current.protocol}`);
    }
    const pinned = await resolvePinned(current);
    debugHostCheck(current.hostname, pinned.address);
    const res = await rawRequest(current, pinned, signal);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.location;
      if (!location) throw new Error(`HTTP ${res.status} 重定向但没有 Location`);
      try {
        current = new URL(location, current);
      } catch {
        throw new Error(`重定向地址不合法：${location}`);
      }
      continue;
    }
    return { ...res, finalUrl: current.toString() };
  }
  throw new Error(`重定向超过 ${MAX_REDIRECTS} 次`);
}

/** 解析域名并返回一个已经通过私网校验的地址；解析结果即连接目标，不再二次解析 */
async function resolvePinned(url: URL): Promise<{ address: string; family: 4 | 6 }> {
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`拒绝访问内网主机：${host}`);
  }
  const literal = isIP(host);
  if (literal) {
    if (isPrivateAddress(host)) throw new Error(`拒绝访问私网地址：${host}`);
    return { address: host, family: literal === 6 ? 6 : 4 };
  }
  const addresses = await lookup(host, { all: true });
  if (addresses.length === 0) throw new Error(`域名解析不到地址：${host}`);
  const blocked = addresses.find((a) => isPrivateAddress(a.address));
  // 任何一个解析结果落在私网就整体拒绝：解析器返回多地址时，挑"看起来干净"的那个
  // 等于给攻击者留了重绑定的余地
  if (blocked) throw new Error(`拒绝访问私网地址：${blocked.address}`);
  const first = addresses[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

function debugHostCheck(_hostname: string, _address: string): void {
  // 预留观测点：需要排查 SSRF 拦截时在这里打日志，默认不打印避免噪声
}

function rawRequest(
  url: URL,
  pinned: { address: string; family: 4 | 6 },
  signal: AbortSignal,
): Promise<{ text: string; status: number; statusText: string; type: string; headers: Record<string, string>; truncated: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const isHttps = url.protocol === 'https:';
    const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
    const options = {
      // host 是钉死的 IP，域名只出现在 Host 头与 SNI 里
      host: pinned.address,
      family: pinned.family,
      port,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        host: url.host,
        'user-agent': 'guys-agent/0.8 (+sandboxed fetch)',
        accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
        'accept-encoding': 'identity',
      },
      servername: isHttps ? url.hostname : undefined,
      rejectUnauthorized: true,
      timeout: TIMEOUT_MS,
    };
    const onResponse = (res: import('node:http').IncomingMessage) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      res.on('data', (chunk: Buffer) => {
        if (total + chunk.byteLength > MAX_BYTES) {
          chunks.push(chunk.subarray(0, Math.max(0, MAX_BYTES - total)));
          total = MAX_BYTES;
          truncated = true;
          res.destroy();
          return;
        }
        chunks.push(chunk);
        total += chunk.byteLength;
      });
      res.on('end', () => resolvePromise({
        text: Buffer.concat(chunks).toString('utf8'),
        status: res.statusCode ?? 0,
        statusText: res.statusMessage ?? '',
        type: String(res.headers['content-type'] ?? ''),
        headers: res.headers as Record<string, string>,
        truncated,
      }));
      res.on('error', rejectPromise);
    };
    const req = isHttps ? httpsRequest(options, onResponse) : httpRequest(options, onResponse);
    const abort = () => req.destroy(new Error('抓取已取消'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    req.on('timeout', () => req.destroy(new Error(`抓取超时（${TIMEOUT_MS}ms）`)));
    req.on('error', rejectPromise);
    req.end();
  });
}

/** 兼容旧引用：不带 DeepSeek 配置时就是原来的直接抓取 */
export const webFetchTool: Tool = createWebFetchTool();

/**
 * DeepSeek Fetch API：POST /v1/tools/fetch，返回 { title, content }。
 * 失败不抛，交给调用方决定是否退回直接抓取。
 */
async function deepseekFetch(
  cfg: SearchConfig,
  url: string,
  signal: AbortSignal,
): Promise<{ title: string; content: string } | { error: string }> {
  const base = (cfg.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/v1/tools/fetch`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      const hint =
        res.status === 403
          ? '被安全策略拒绝'
          : res.status === 404
            ? '取不到可提取的正文'
            : res.status === 402
              ? '余额不足'
              : res.status === 429
                ? '超过 QPS 限制'
                : '请求失败';
      return { error: `HTTP ${res.status} ${hint}` };
    }
    const data = (await res.json()) as { title?: string; content?: string };
    return { title: data.title ?? '', content: data.content ?? '' };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
