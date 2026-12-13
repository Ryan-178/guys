import type { GuysConfig, ModelProvider } from '../types.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { MockProvider } from './mock.js';

export { AnthropicProvider, OpenAICompatibleProvider, MockProvider };

export function createProvider(config: GuysConfig): ModelProvider {
  const key = config.apiKey;

  if (!key) {
    if (config.provider !== 'mock') {
      // 不静默降级到「假装在跑」：明确告诉运维为什么进了 mock
      console.warn(`[guys] 未提供 ${config.provider} 的 API Key，已回退到 mock provider。`);
    }
    return new MockProvider(config.model);
  }

  switch (config.provider) {
    case 'anthropic':
      return new AnthropicProvider(config.model, key, config.baseUrl);
    case 'deepseek':
    default:
      return new OpenAICompatibleProvider(config.model, key, config.baseUrl ?? 'https://api.deepseek.com/v1');
  }
}
