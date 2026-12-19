import type { ChatRequest, ChatResponse, ModelProvider, ToolCall } from '../types.js';
import { estimateTokens } from '../kernel/util.js';
import { ProviderToolNames } from './names.js';

/**
 * Anthropic Messages API 适配器。
 * 走这条路径时，Guys 用的就是「Claude 那一套」：system 独立字段、tool_use / tool_result 内容块。
 */
export class AnthropicProvider implements ModelProvider {
  readonly supportsThinking = true;

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = 'https://api.anthropic.com',
    readonly name: string = 'anthropic',
    private readonly headers: Record<string, string> = {},
  ) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const system = req.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');

    const names = new ProviderToolNames(req.tools.map((t) => t.name));
    const messages = toAnthropic(req.messages.filter((m) => m.role !== 'system'), names);

    // 扩展思考：Anthropic 原生支持。开启后 temperature 必须是 1（或不传），
    // 且 max_tokens 要盖过 budget_tokens。
    const thinkingBudget = 2048;
    const body: Record<string, unknown> = {
      model: this.model,
      system: system || undefined,
      messages,
      max_tokens: req.thinking ? Math.max(req.maxTokens ?? 4096, thinkingBudget + 2048) : (req.maxTokens ?? 4096),
      tools: req.tools.map((t) => ({
        name: names.to(t.name),
        description: t.description,
        input_schema: t.parameters,
      })),
    };
    if (req.thinking) body.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
    else body.temperature = req.temperature ?? 0.3;

    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/v1/messages`, {
      method: 'POST',
      headers: {
        ...this.headers,
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`provider anthropic ${res.status}: ${text.slice(0, 500)}`);
    }

    const json: any = await res.json();
    const blocks: any[] = json.content ?? [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const reasoning = blocks
      .filter((b) => b.type === 'thinking')
      .map((b) => b.thinking ?? '')
      .join('\n')
      .trim();
    const toolCalls: ToolCall[] = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: names.from(b.name), arguments: JSON.stringify(b.input ?? {}) }));

    // 没有流式：把文本按段落回放给 onToken，让 UI 也能「逐字」出现
    if (req.onToken && text) {
      for (const chunk of text.match(/[\s\S]{1,24}/g) ?? []) {
        req.onToken(chunk);
      }
    }

    return {
      message: { role: 'assistant', content: text, toolCalls: toolCalls.length ? toolCalls : undefined },
      // Anthropic 的 input_tokens 只算没命中缓存的新 token，缓存读写单独给
      usage: {
        promptTokens: json.usage?.input_tokens ?? 0,
        completionTokens: json.usage?.output_tokens ?? estimateTokens(text),
        ...(json.usage?.cache_read_input_tokens
          ? { cacheReadTokens: json.usage.cache_read_input_tokens as number }
          : {}),
        ...(json.usage?.cache_creation_input_tokens
          ? { cacheWriteTokens: json.usage.cache_creation_input_tokens as number }
          : {}),
      },
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      reasoning: reasoning || undefined,
    };
  }
}

function toAnthropic(messages: ChatRequest['messages'], names: ProviderToolNames): any[] {
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const last = out[out.length - 1];
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
      if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const content: any[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls) {
        content.push({ type: 'tool_use', id: c.id, name: names.to(c.name), input: safeParse(c.arguments) });
      }
      out.push({ role: 'assistant', content });
      continue;
    }
    if (m.role === 'user') {
      // 带图（多模态）：text + image 内容块；紧随 tool_result 时并进同一条 user 消息
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const img of m.images ?? []) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } });
      }
      const last = out[out.length - 1];
      if (last?.role === 'user') {
        if (typeof last.content === 'string') last.content = [{ type: 'text', text: last.content }];
        if (Array.isArray(last.content)) {
          last.content.push(...blocks);
          continue;
        }
      }
      out.push({ role: 'user', content: blocks.length ? blocks : m.content });
      continue;
    }
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
  }
  return out;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
