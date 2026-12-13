import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Tool } from '../types.js';
import { argNumber, argString } from './registry.js';

const MAX_CHARS = 20_000;
const TIMEOUT_MS = 15_000;

/** 私网 / 回环 / 链路本地地址一律不抓，避免被当成 SSRF 跳板 */
function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
  const parts = v.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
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
export const webFetchTool: Tool = {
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

    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    let res: Response;
    try {
      res = await fetch(url, {
        signal,
        redirect: 'follow',
        headers: { 'user-agent': 'guys-agent/0.1 (+research mode)' },
      });
    } catch (err) {
      return { ok: false, output: `抓取失败：${(err as Error).message}` };
    }

    if (!res.ok) return { ok: false, output: `HTTP ${res.status} ${res.statusText}` };

    const type = res.headers.get('content-type') ?? '';
    if (type && !/text\/|json|xml|javascript|markdown/i.test(type)) {
      return { ok: false, output: `不是文本内容（content-type: ${type}）` };
    }

    const body = await res.text();
    const text = /html/i.test(type) ? htmlToText(body) : body.trim();
    const max = argNumber(args, 'maxChars', MAX_CHARS);
    const clipped = text.length > max ? `${text.slice(0, max)}\n…（已截断，原文 ${text.length} 字符）` : text;

    return { ok: true, output: clipped || '（空页面）', data: { url: url.toString(), chars: text.length, type } };
  },
};
