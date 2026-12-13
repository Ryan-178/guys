import type { ChatMessage, ChatRequest, ChatResponse, ModelProvider, ToolCall } from '../types.js';
import { estimateTokens } from '../kernel/util.js';

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: string;
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
}

/**
 * OpenAI Chat Completions 兼容实现。
 * DeepSeek、Moonshot、通义、本地 vLLM / Ollama、以及可以通过网关暴露的 Codex 风格后端都走这一条。
 */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly name = 'openai-compatible';

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = 'https://api.deepseek.com/v1',
  ) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const body = {
      model: this.model,
      messages: toOpenAI(req.messages),
      tools: req.tools.length > 0 ? req.tools.map((t) => ({ type: 'function', function: t })) : undefined,
      tool_choice: req.tools.length > 0 ? 'auto' : undefined,
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 4096,
      stream: Boolean(req.onToken),
      stream_options: req.onToken ? { include_usage: true } : undefined,
    };

    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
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

    if (req.onToken && res.body) return parseStream(res.body, req.onToken);
    return parseJson(await res.json());
  }
}

function toOpenAI(messages: ChatMessage[]): OpenAIMessage[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.arguments },
        })),
      };
    }
    if (m.role === 'tool') {
      return { role: 'tool', content: m.content, tool_call_id: m.toolCallId ?? '', name: m.name };
    }
    return { role: m.role, content: m.content };
  });
}

function parseJson(json: any): ChatResponse {
  const choice = json.choices?.[0];
  const msg = choice?.message ?? {};
  const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((c: OpenAIToolCall) => ({
    id: c.id,
    name: c.function.name,
    arguments: c.function.arguments || '{}',
  }));
  return {
    message: { role: 'assistant', content: msg.content ?? '', toolCalls },
    usage: {
      promptTokens: json.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(json.messages ?? '')),
      completionTokens: json.usage?.completion_tokens ?? estimateTokens(msg.content ?? ''),
    },
    finishReason: toolCalls.length > 0 ? 'tool_calls' : choice?.finish_reason === 'length' ? 'length' : 'stop',
  };
}

async function parseStream(stream: ReadableStream<Uint8Array>, onToken: (d: string) => void): Promise<ChatResponse> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finish: ChatResponse['finishReason'] = 'stop';
  let promptTokens = 0;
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
        }
      } catch {
        // 半包，忽略
      }
    }
  }

  const toolCalls = [...calls.values()].filter((c) => c.name);
  return {
    message: { role: 'assistant', content, toolCalls: toolCalls.length ? toolCalls : undefined },
    usage: {
      promptTokens: promptTokens || estimateTokens(content),
      completionTokens: completionTokens || estimateTokens(content),
    },
    finishReason: toolCalls.length > 0 ? 'tool_calls' : finish,
  };
}
