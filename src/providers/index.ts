import type { GuysConfig, ModelProvider } from '../types.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { OpenAIResponsesProvider } from './openai-responses.js';
import { GeminiProvider } from './gemini.js';
import { MockProvider } from './mock.js';

export { AnthropicProvider, OpenAICompatibleProvider, OpenAIResponsesProvider, GeminiProvider, MockProvider };

/**
 * 一家一家接，不搞「假装都能用」：
 * 没有 Key 就明确回落 mock，并在日志里说清楚缺哪一把 Key。
 */
export function createProvider(config: GuysConfig): ModelProvider {
  const key = config.apiKey;
  const model = config.model;

  if (!key) {
    if (config.provider !== 'mock') {
      console.warn(`[guys] 未提供 ${config.provider} 的 API Key，已回退到 mock provider。`);
    }
    return new MockProvider(model);
  }

  switch (config.provider) {
    case 'anthropic':
      return new AnthropicProvider(model, key, config.baseUrl, 'anthropic', config.headers);
    case 'openai':
      // Responses API，不是 Chat Completions
      return new OpenAIResponsesProvider(model, key, config.baseUrl, 'openai', config.headers);
    case 'gemini':
      return new GeminiProvider(model, key, config.baseUrl, 'gemini', config.headers);
    case 'grok':
      return new OpenAICompatibleProvider(model, key, config.baseUrl ?? 'https://api.x.ai/v1', 'grok', config.headers);
    case 'zhipu':
      return new OpenAICompatibleProvider(
        model,
        key,
        config.baseUrl ?? 'https://open.bigmodel.cn/api/paas/v4',
        'zhipu',
        config.headers,
      );
    case 'compatible':
      // 第三方网关：协议由连接声明，品牌只影响日志名
      switch (config.protocol) {
        case 'messages':
          return new AnthropicProvider(model, key, config.baseUrl, 'compatible', config.headers);
        case 'responses':
          return new OpenAIResponsesProvider(model, key, config.baseUrl, 'compatible', config.headers);
        case 'generateContent':
          return new GeminiProvider(model, key, config.baseUrl, 'compatible', config.headers);
        case 'chat':
        default:
          return new OpenAICompatibleProvider(model, key, config.baseUrl, 'compatible', config.headers);
      }
    case 'deepseek':
    default:
      return new OpenAICompatibleProvider(model, key, config.baseUrl ?? 'https://api.deepseek.com/v1', 'deepseek', config.headers);
  }
}
