import type { ChatMessage, ChatRequest, ChatResponse, ModelProvider, ToolCall } from '../types.js';
import { estimateTokens } from '../kernel/util.js';
import { ProviderToolNames } from './names.js';

/**
 * OpenAI Responses API 适配器（`POST /v1/responses`）。
 *
 * 和 Chat Completions 的区别不只是路径：
 * - 输入是一串 item：`message` / `function_call` / `function_call_output`；
 * - 工具定义是扁平的 `{type:'function', name, description, parameters}`；
 * - 输出是 `output[]`，正文藏在该 item 的 `content[].output_text` 里。
 *
 * 这里不启用 `store`：对话留在 Guys 自己的 Journal 里，不留在 OpenAI 账号下。
 */
export class OpenAIResponsesProvider implements ModelProvider {

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = 'https://api.openai.com/v1',
    readonly name: string = 'openai',
    private readonly headers: Record<string, string> = {},
  ) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    // gpt-5 / o 系列不接受自定义 temperature，传了会 400
    const fixedTemperature = /^(o\d|gpt-5|gpt-6)/i.test(this.model);
    const names = new ProviderToolNames(req.tools.map((t) => t.name));

    const body: Record<string, unknown> = {
      model: this.model,
      input: toResponsesInput(req.messages, names),
      tools: req.tools.map((t) => ({
        type: 'function',
        name: names.to(t.name),
        description: t.description,
        parameters: t.parameters,
      })),
      max_output_tokens: req.maxTokens ?? 4096,
      store: false,
    };
    if (!fixedTemperature && req.temperature !== undefined) body.temperature = req.temperature;
    if (req.thinking) body.reasoning = { effort: 'medium' };

    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/responses`, {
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
      throw new Error(`provider openai ${res.status}: ${text.slice(0, 500)}`);
    }

    const json: any = await res.json();
    const { text, toolCalls, reasoning } = parseOutput(json, names);

    if (req.onToken && text) {
      for (const chunk of text.match(/[\s\S]{1,24}/g) ?? []) req.onToken(chunk);
    }

    return {
      message: { role: 'assistant', content: text, toolCalls: toolCalls.length ? toolCalls : undefined },
      usage: {
        promptTokens: Math.max(
          0,
          (json.usage?.input_tokens ?? estimateTokens(JSON.stringify(req.messages))) -
            (json.usage?.input_tokens_details?.cached_tokens ?? 0),
        ),
        completionTokens: json.usage?.output_tokens ?? estimateTokens(text),
        ...(json.usage?.input_tokens_details?.cached_tokens
          ? { cacheReadTokens: json.usage.input_tokens_details.cached_tokens as number }
          : {}),
        ...(json.usage?.output_tokens_details?.reasoning_tokens
          ? { reasoningTokens: json.usage.output_tokens_details.reasoning_tokens as number }
          : {}),
      },
      finishReason: toolCalls.length > 0 ? 'tool_calls' : json.status === 'incomplete' ? 'length' : 'stop',
      reasoning: reasoning || undefined,
    };
  }
}

function toResponsesInput(messages: ChatMessage[], names: ProviderToolNames): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ type: 'function_call_output', call_id: m.toolCallId ?? '', output: m.content });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      if (m.content) out.push({ role: 'assistant', content: m.content });
      for (const c of m.toolCalls) {
        out.push({ type: 'function_call', call_id: c.id, name: names.to(c.name), arguments: c.arguments });
      }
      continue;
    }
    if (m.role === 'user' && m.images?.length) {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ type: 'input_text', text: m.content });
      for (const img of m.images) {
        parts.push({ type: 'input_image', image_url: `data:${img.mime};base64,${img.data}` });
      }
      out.push({ role: 'user', content: parts });
      continue;
    }
    out.push({ role: m.role === 'assistant' ? 'assistant' : m.role, content: m.content });
  }
  return out;
}

function parseOutput(json: any, names: ProviderToolNames): { text: string; toolCalls: ToolCall[]; reasoning: string } {
  let text = '';
  let reasoning = '';
  const toolCalls: ToolCall[] = [];

  for (const item of json.output ?? []) {
    if (item?.type === 'message') {
      for (const part of item.content ?? []) {
        if (part?.type === 'output_text') text += part.text ?? '';
        else if (part?.type === 'refusal') text += part.refusal ?? '';
      }
    } else if (item?.type === 'function_call') {
      toolCalls.push({
        id: item.call_id ?? item.id ?? `resp_call_${toolCalls.length}`,
        name: names.from(item.name ?? ''),
        arguments: item.arguments || '{}',
      });
    } else if (item?.type === 'reasoning') {
      const pieces = (item.summary ?? []).map((s: any) => s?.text ?? '').filter(Boolean);
      if (pieces.length) reasoning += `${pieces.join('\n')}\n`;
    }
  }

  return { text, toolCalls: toolCalls.filter((c) => c.name), reasoning: reasoning.trim() };
}
