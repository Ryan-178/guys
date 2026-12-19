import type { ChatMessage, ChatRequest, ChatResponse, ChatUsage, ModelProvider, ToolCall } from '../types.js';
import { estimateTokens } from '../kernel/util.js';
import { ProviderToolNames } from './names.js';

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: string;
  /** 纯文本用 string；带图（多模态）时是内容块数组 */
  content: string | null | Array<Record<string, unknown>>;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
}

/**
 * OpenAI Chat Completions 兼容实现。
 * DeepSeek、Moonshot、通义、本地 vLLM / Ollama、以及可以通过网关暴露的 Codex 风格后端都走这一条。
 */
export class OpenAICompatibleProvider implements ModelProvider {
  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = 'https://api.deepseek.com/v1',
    /** deepseek / grok 都用这套协议，名字只用于日志与成本核算 */
    readonly name = 'openai-compatible',
    /** 平台额外请求头（OpenCode Go 的会话头等） */
    private readonly headers: Record<string, string> = {},
  ) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const names = new ProviderToolNames(req.tools.map((t) => t.name));
    const body = {
      model: this.model,
      messages: toOpenAI(req.messages, names),
      tools:
        req.tools.length > 0
          ? req.tools.map((t) => ({ type: 'function', function: { ...t, name: names.to(t.name) } }))
          : undefined,
      tool_choice: req.tools.length > 0 ? 'auto' : undefined,
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 4096,
      stream: Boolean(req.onToken),
      stream_options: req.onToken ? { include_usage: true } : undefined,
    };

    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        ...this.headers,
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`provider ${this.name} ${res.status}: ${text.slice(0, 500)}`);
    }

    if (req.onToken && res.body) return parseStream(res.body, req.onToken, names);
    return parseJson(await res.json(), names);
  }
}

function toOpenAI(messages: ChatMessage[], names: ProviderToolNames): OpenAIMessage[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: names.to(c.name), arguments: c.arguments },
        })),
      };
    }
    if (m.role === 'tool') {
      return { role: 'tool', content: m.content, tool_call_id: m.toolCallId ?? '', name: m.name ? names.to(m.name) : undefined };
    }
    if (m.role === 'user' && m.images?.length) {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const img of m.images) {
        parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } });
      }
      return { role: 'user', content: parts };
    }
    return { role: m.role, content: m.content };
  });
}

function parseJson(json: any, names: ProviderToolNames): ChatResponse {
  const choice = json.choices?.[0];
  const msg = choice?.message ?? {};
  const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((c: OpenAIToolCall) => ({
    id: c.id,
    name: names.from(c.function.name),
    arguments: c.function.arguments || '{}',
  }));
  return {
    message: { role: 'assistant', content: msg.content ?? '', toolCalls },
    usage: splitUsage(
      json.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(json.messages ?? '')),
      json.usage?.completion_tokens ?? estimateTokens(msg.content ?? ''),
      json.usage?.prompt_tokens_details?.cached_tokens,
      json.usage?.completion_tokens_details?.reasoning_tokens,
    ),
    finishReason: toolCalls.length > 0 ? 'tool_calls' : choice?.finish_reason === 'length' ? 'length' : 'stop',
  };
}

async function parseStream(stream: ReadableStream<Uint8Array>, onToken: (d: string) => void, names: ProviderToolNames): Promise<ChatResponse> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finish: ChatResponse['finishReason'] = 'stop';
  let promptTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  let completionTokens = 0;
  const calls = new Map<number, ToolCall>();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const chunk = JSON.parse(payload);
        const delta = chunk.choices?.[0]?.delta ?? {};
        if (delta.content) {
          content += delta.content;
          onToken(delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', arguments: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.arguments += tc.function.arguments;
          calls.set(idx, cur);
        }
        if (chunk.choices?.[0]?.finish_reason === 'length') finish = 'length';
        if (chunk.usage) {
          promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
          completionTokens = chunk.usage.completion_tokens ?? completionTokens;
          cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? cachedTokens;
          reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens ?? reasoningTokens;
        }
      } catch {
        // 半包，忽略
      }
    }
  }

  const toolCalls = [...calls.values()]
    .filter((c) => c.name)
    .map((c) => ({ ...c, name: names.from(c.name) }));
  return {
    message: { role: 'assistant', content, toolCalls: toolCalls.length ? toolCalls : undefined },
    usage: splitUsage(
      promptTokens || estimateTokens(content),
      completionTokens || estimateTokens(content),
      cachedTokens,
      reasoningTokens,
    ),
    finishReason: toolCalls.length > 0 ? 'tool_calls' : finish,
  };
}

/**
 * 把「总 prompt + 其中命中缓存」折算成未缓存输入 + 缓存读。
 * OpenAI / DeepSeek / Gemini 都是这个口径：prompt_tokens 已包含 cached_tokens。
 */
export function splitUsage(
  prompt: number,
  completion: number,
  cached?: number,
  reasoning?: number,
): ChatUsage {
  const cacheRead = Math.max(0, Math.min(cached ?? 0, prompt));
  return {
    promptTokens: Math.max(0, prompt - cacheRead),
    completionTokens: completion,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(reasoning && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}
