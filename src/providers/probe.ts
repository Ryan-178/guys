import type { ModelConnection, WireProtocol } from '../types.js';

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  /** 模型真实回的一个短句，证明链路是通的，而不只是 200 */
  reply?: string;
  error?: string;
  /** 这次探活用的是哪个端点，排错时比「连接失败」有用 */
  endpoint?: string;
}

/** 错误信息里可能带平台回显的 Key 片段；先洗掉再给人看 */
export function redactSecrets(text: string): string {
  return String(text ?? '')
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, 'AIza***')
    .replace(/Bearer\s+[A-Za-z0-9._-]{6,}/gi, 'Bearer ***')
    .replace(/("?(?:api[_-]?key|x-api-key|authorization)"?\s*[:=]\s*"?)[^",\s}]{6,}/gi, '$1***');
}

function trim(url: string): string {
  return url.replace(/\/+$/, '');
}

export function endpointOf(baseUrl: string, protocol: WireProtocol, model: string): string {
  const base = trim(baseUrl);
  if (protocol === 'messages') return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
  if (protocol === 'responses') return `${base}/responses`;
  if (protocol === 'generateContent') return `${base}/models/${encodeURIComponent(model)}:generateContent`;
  return `${base}/chat/completions`;
}

function platformHeaders(baseUrl: string): Record<string, string> {
  try {
    const host = new URL(baseUrl).host;
    if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
      return {
        'user-agent': 'Guys/0.6 (+https://github.com/Ryan-178/guys)',
        'x-opencode-session': `guys-probe-${Math.random().toString(36).slice(2, 10)}`,
      };
    }
  } catch {
    /* normalizeBaseUrl 已校验，这里防御 */
  }
  return {};
}

function headersFor(
  protocol: WireProtocol,
  key: string,
  baseUrl: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const platform = { ...platformHeaders(baseUrl), ...extra };
  if (protocol === 'messages') {
    return { ...platform, 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  }
  if (protocol === 'generateContent') {
    return { ...platform, 'content-type': 'application/json', 'x-goog-api-key': key };
  }
  return { ...platform, 'content-type': 'application/json', authorization: `Bearer ${key}` };
}

function bodyFor(protocol: WireProtocol, model: string): Record<string, unknown> {
  if (protocol === 'messages') {
    return { model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] };
  }
  if (protocol === 'responses') {
    return { model, input: 'ping', max_output_tokens: 16, store: false };
  }
  if (protocol === 'generateContent') {
    return { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 16 } };
  }
  // 不带 temperature：o 系列 / 推理模型会拒绝这个参数
  return { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 16, stream: false };
}

function replyOf(protocol: WireProtocol, json: any): string {
  if (protocol === 'messages') return String(json?.content?.[0]?.text ?? '');
  if (protocol === 'responses') {
    if (typeof json?.output_text === 'string') return json.output_text;
    return String(json?.output?.[0]?.content?.[0]?.text ?? '');
  }
  if (protocol === 'generateContent') return String(json?.candidates?.[0]?.content?.parts?.[0]?.text ?? '');
  return String(json?.choices?.[0]?.message?.content ?? '');
}

/**
 * 真正发一条 16 token 的 ping。
 * 只 GET /models 不算「能用」：很多网关 models 是通的，chat 却没权限。
 */
export async function testConnection(
  c: Pick<ModelConnection, 'baseUrl' | 'protocol' | 'model' | 'apiKey' | 'headers'>,
): Promise<ProbeResult> {
  const started = Date.now();
  const endpoint = endpointOf(c.baseUrl, c.protocol, c.model);
  if (!c.apiKey) return { ok: false, latencyMs: 0, error: '没有 API Key', endpoint };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: headersFor(c.protocol, c.apiKey, c.baseUrl, c.headers),
      body: JSON.stringify(bodyFor(c.protocol, c.model)),
      signal: AbortSignal.timeout(30_000),
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    if (!res.ok) return { ok: false, latencyMs, endpoint, error: explain(res.status, text) };

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, latencyMs, endpoint, error: `返回的不是 JSON：${text.slice(0, 200)}` };
    }
    const reply = replyOf(c.protocol, json).trim();
    if (!reply) {
      return { ok: true, latencyMs, endpoint, reply: '(空回复，但接口接受了请求)' };
    }
    return { ok: true, latencyMs, endpoint, reply: reply.slice(0, 120) };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, endpoint, error: networkError(err) };
  }
}

/** 拉模型列表：支持 OpenAI / Anthropic / Gemini 三种清单接口 */
export async function listModels(
  c: Pick<ModelConnection, 'baseUrl' | 'protocol' | 'apiKey' | 'headers'>,
): Promise<{ models: string[]; error?: string }> {
  if (!c.apiKey) return { models: [], error: '没有 API Key' };
  const base = trim(c.baseUrl);

  try {
    if (c.protocol === 'generateContent') {
      // Gemini 分页：一页 100 个，最多翻 5 页，避免某个账号模型特别多时卡住
      const models: string[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const query = new URLSearchParams({ pageSize: '100' });
        if (pageToken) query.set('pageToken', pageToken);
        const res = await fetch(`${base}/models?${query.toString()}`, {
          headers: { ...platformHeaders(c.baseUrl), ...c.headers, 'x-goog-api-key': c.apiKey },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) return { models: models.sort(), error: explain(res.status, await res.text()) };
        const json = (await res.json()) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
          nextPageToken?: string;
        };
        for (const m of json.models ?? []) {
          const methods = m.supportedGenerationMethods;
          if (methods && !methods.includes('generateContent')) continue;
          const name = String(m.name ?? '').replace(/^models\//, '');
          if (name) models.push(name);
        }
        pageToken = json.nextPageToken;
        if (!pageToken) break;
      }
      return { models: [...new Set(models)].sort() };
    }

    const url = c.protocol === 'messages' ? (base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`) : `${base}/models`;
    const res = await fetch(url, {
      headers: headersFor(c.protocol === 'messages' ? 'messages' : 'chat', c.apiKey, c.baseUrl, c.headers),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { models: [], error: explain(res.status, await res.text()) };
    const json = (await res.json()) as {
      data?: Array<{ id?: string }>;
      // 少数网关直接回字符串数组
      models?: Array<string | { id?: string; name?: string }>;
    };
    const rows: Array<string | { id?: string; name?: string }> = json.data ?? json.models ?? [];
    const names = rows
      .map((m) => (typeof m === 'string' ? m : String(m.id ?? m.name ?? '')))
      .filter(Boolean);
    return { models: [...new Set(names)].sort() };
  } catch (err) {
    return { models: [], error: networkError(err) };
  }
}

export function explainHttpError(status: number, body: string): string {
  const snippet = redactSecrets(body).replace(/\s+/g, ' ').slice(0, 220);
  const known: Record<number, [string, string]> = {
    400: ['请求被拒绝', '模型名不存在，或该模型不接受这组参数'],
    401: ['API Key 无效或已过期', '核对 Key；Anthropic 协议用 x-api-key，OpenAI 协议用 Bearer'],
    402: ['账户余额不足', '去平台充值或换一个有额度的 Key'],
    403: ['没有权限', '可能是套餐没开通这个模型，或 Key 被限制了模型范围'],
    404: ['端点或模型不存在', '检查 Base URL 是否要带 /v1，以及模型 ID 是否在平台存在'],
    408: ['请求超时', '网络慢或网关排队，重试一次'],
    413: ['请求体过大', '这条连接不该发这么大的包，检查 Base URL 是否指错服务'],
    429: ['触发限流或额度用尽', '等一会儿再试，或换 Key'],
    500: ['服务端错误', '平台侧问题，稍后重试'],
    502: ['网关错误', '网关到上游断了，检查 Base URL 或稍后重试'],
    503: ['服务繁忙', '平台过载，稍后重试'],
    504: ['网关超时', '上游没在时限内返回，稍后重试或换模型'],
  };
  const [title, hint] = known[status] ?? ['请求失败', '看下面的原始返回定位'];
  return `${status} ${title} · ${hint}${snippet ? ` · ${snippet}` : ''}`;
}

const explain = explainHttpError;

function networkError(err: unknown): string {
  const message = (err as Error).message ?? String(err);
  if (/abort|timeout/i.test(message)) return '连接超时：检查 Base URL 与网络';
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return '域名解析失败：Base URL 写错了？';
  if (/ECONNREFUSED/i.test(message)) return '连接被拒绝：端口或协议不对';
  return message.slice(0, 240);
}
