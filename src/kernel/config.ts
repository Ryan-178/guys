import { resolve } from 'node:path';
import type { AutonomyMode, GuysConfig, TaskBudget } from '../types.js';

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim().length > 0 ? v.trim() : undefined;
}

const DEFAULT_BUDGET: TaskBudget = {
  maxSteps: 24,
  maxTokens: 200_000,
  maxWallMs: 15 * 60 * 1000,
};

export type ProviderName = GuysConfig['provider'];

/** 每个 provider 的 Key 候选环境变量，按优先级 */
const KEY_ENV: Record<ProviderName, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'GUYS_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY', 'GUYS_API_KEY', 'OPENAI_API_KEY'],
  mock: [],
};

export function resolveApiKey(provider: ProviderName, envOf: (n: string) => string | undefined = env): string | undefined {
  for (const name of KEY_ENV[provider]) {
    const v = envOf(name);
    if (v) return v;
  }
  return undefined;
}

export function defaultModel(provider: ProviderName): string {
  return provider === 'anthropic' ? 'claude-sonnet-4-5-20250929' : provider === 'deepseek' ? 'deepseek-chat' : 'guys-mock-1';
}

export function defaultBaseUrl(provider: ProviderName): string | undefined {
  return provider === 'anthropic'
    ? 'https://api.anthropic.com'
    : provider === 'deepseek'
      ? 'https://api.deepseek.com/v1'
      : undefined;
}

export function loadConfig(overrides: Partial<GuysConfig> = {}): GuysConfig {
  const provider = (env('GUYS_PROVIDER') ?? 'mock') as ProviderName;

  const base: GuysConfig = {
    autonomy: (env('GUYS_AUTONOMY') as AutonomyMode) ?? 'autonomous',
    concurrency: Number(env('GUYS_CONCURRENCY') ?? 4),
    defaultBudget: DEFAULT_BUDGET,
    provider,
    model: env('GUYS_MODEL') ?? defaultModel(provider),
    apiKey: resolveApiKey(provider),
    baseUrl: env('GUYS_BASE_URL') ?? defaultBaseUrl(provider),
    serverPort: Number(env('GUYS_PORT') ?? 4310),
    dataDir: resolve(env('GUYS_DATA_DIR') ?? '.guys'),
    maxPendingApprovals: Number(env('GUYS_MAX_PENDING_APPROVALS') ?? 32),
    thinking: env('GUYS_THINKING') === '1',
    research: env('GUYS_RESEARCH') === '1',
  };

  return { ...base, ...overrides };
}
