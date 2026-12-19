import type { ChatMessage, ChatRequest, ChatResponse, ModelProvider, ToolCall } from '../types.js';
import { estimateTokens } from '../kernel/util.js';

/**
 * Google Gemini（Generative Language API）适配器。
 *
 * 与 OpenAI 的差异集中在三点，全都在这层抹平：
 * - 角色叫 user / model，system 单独走 `systemInstruction`；
 * - 工具调用是 `functionCall{name,args}`，结果是 `functionResponse{name,response}`，
 *   没有 call_id，所以这里用「名字 + 序号」临时造一个 id 回填；
 * - 正文和思考过程都在 `parts[]` 里，靠 `thought: true` 区分。
 */
export class GeminiProvider implements ModelProvider {
  readonly supportsThinking = true;

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
    readonly name: string = 'gemini',
    private readonly headers: Record<string, string> = {},
  ) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const { contents, callNames } = toGemini(req.messages);

    const body: Record<string, unknown> = {
      contents,
      tools: req.tools.length
        ? [
            {
              functionDeclarations: req.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: cleanSchema(t.parameters),
              })),
            },
          ]
        : undefined,
      generationConfig: {
        temperature: req.temperature ?? 0.3,
        maxOutputTokens: req.maxTokens ?? 4096,
      },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (req.thinking) body.generationConfig = { ...(body.generationConfig as object), thinkingConfig: { includeThoughts: true } };

    const url = `${this.baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(this.model)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...this.headers, 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`provider gemini ${res.status}: ${text.slice(0, 500)}`);
    }

    const json: any = await res.json();
    const parts: any[] = json.candidates?.[0]?.content?.parts ?? [];
    const text = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
    const reasoning = parts.filter((p) => typeof p.text === 'string' && p.thought).map((p) => p.text).join('\n').trim();

    const toolCalls: ToolCall[] = parts
      .filter((p) => p.functionCall)
      .map((p, i) => ({
        id: callIdFor(p.functionCall.name ?? '', i),
        name: p.functionCall.name ?? '',
        arguments: JSON.stringify(p.functionCall.args ?? {}),
      }))
      .filter((c) => c.name);

    if (req.onToken && text) {
      for (const chunk of text.match(/[\s\S]{1,24}/g) ?? []) req.onToken(chunk);
    }

    const finish = json.candidates?.[0]?.finishReason;
    return {
      message: { role: 'assistant', content: text, toolCalls: toolCalls.length ? toolCalls : undefined },
      usage: geminiUsage(
        json.usageMetadata?.promptTokenCount ?? estimateTokens(JSON.stringify(req.messages)),
        json.usageMetadata?.candidatesTokenCount ?? estimateTokens(text),
        json.usageMetadata?.cachedContentTokenCount,
        json.usageMetadata?.thoughtsTokenCount,
      ),
      finishReason: toolCalls.length > 0 ? 'tool_calls' : finish === 'MAX_TOKENS' ? 'length' : 'stop',
      reasoning: reasoning || undefined,
    };
  }
}

function toGemini(messages: ChatMessage[]): { contents: unknown[]; callNames: Map<string, string> } {
  const contents: any[] = [];
  const callNames = new Map<string, string>();

  for (const m of messages) {
    if (m.role === 'system') continue;

    if (m.role === 'tool') {
      const name = m.name ?? (m.toolCallId ? callNames.get(m.toolCallId) : undefined) ?? 'tool';
      const part = { functionResponse: { name, response: { output: m.content } } };
      const last = contents[contents.length - 1];
      if (last?.role === 'user') last.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
      continue;
    }

    if (m.role === 'assistant' && m.toolCalls?.length) {
      const parts: any[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const c of m.toolCalls) {
        callNames.set(c.id, c.name);
        parts.push({ functionCall: { name: c.name, args: safeParse(c.arguments) } });
      }
      contents.push({ role: 'model', parts });
      continue;
    }

    if (m.images?.length) {
      const parts: any[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const img of m.images) {
        parts.push({ inlineData: { mimeType: img.mime, data: img.data } });
      }
      const last = contents[contents.length - 1];
      if (last?.role === 'user') last.parts.push(...parts);
      else contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
      continue;
    }

    contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] });
  }

  return { contents, callNames };
}

/** Gemini 的 schema 不接受 additionalProperties / $schema 这类字段 */
function cleanSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    delete node.additionalProperties;
    delete node.$schema;
    delete node.default;
    for (const value of Object.values(node)) walk(value);
  };
  walk(clone);
  return clone;
}

function callIdFor(name: string, index: number): string {
  return `gem_${name.replace(/[^\w]+/g, '_')}_${index}`;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Gemini 的 promptTokenCount 含缓存命中，thoughts 单独计量 */
function geminiUsage(
  prompt: number,
  completion: number,
  cached?: number,
  thoughts?: number,
): import('../types.js').ChatUsage {
  const cacheRead = Math.max(0, Math.min(cached ?? 0, prompt));
  return {
    promptTokens: Math.max(0, prompt - cacheRead),
    completionTokens: completion,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(thoughts && thoughts > 0 ? { reasoningTokens: thoughts } : {}),
  };
}
