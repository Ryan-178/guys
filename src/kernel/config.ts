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

export function loadConfig(overrides: Partial<GuysConfig> = {}): GuysConfig {
  const provider = (env('GUYS_PROVIDER') ?? 'mock') as GuysConfig['provider'];

  const apiKey =
    provider === 'anthropic'
      ? env('ANTHROPIC_API_KEY') ?? env('GUYS_API_KEY')
      : env('DEEPSEEK_API_KEY') ?? env('GUYS_API_KEY') ?? env('OPENAI_API_KEY');

  const model =
    env('GUYS_MODEL') ??
    (provider === 'anthropic'
      ? 'claude-sonnet-4-5-20250929'
      : provider === 'deepseek'
        ? 'deepseek-chat'
        : 'guys-mock-1');

  const baseUrl =
    env('GUYS_BASE_URL') ??
    (provider === 'anthropic'
      ? 'https://api.anthropic.com'
      : provider === 'deepseek'
        ? 'https://api.deepseek.com/v1'
        : undefined);

  const base: GuysConfig = {
    autonomy: (env('GUYS_AUTONOMY') as AutonomyMode) ?? 'autonomous',
    concurrency: Number(env('GUYS_CONCURRENCY') ?? 4),
    defaultBudget: DEFAULT_BUDGET,
    provider,
    model,
    apiKey,
    baseUrl,
    serverPort: Number(env('GUYS_PORT') ?? 4310),
    dataDir: resolve(env('GUYS_DATA_DIR') ?? '.guys'),
    maxPendingApprovals: Number(env('GUYS_MAX_PENDING_APPROVALS') ?? 32),
  };

  return { ...base, ...overrides };
}
