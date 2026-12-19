import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { isSea } from './sea.js';
import { fsProfileFromEnv } from './fsguard.js';
import { mediaConfigFromEnv } from './media.js';
import { computerConfigFromEnv } from '../runtime/computer.js';
import { desktopConfigFromEnv } from '../desktop/controller.js';
import type { AsrProvider, AutonomyMode, GuysConfig, SandboxMode, SearchProvider, TaskBudget } from '../types.js';

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim().length > 0 ? v.trim() : undefined;
}

/**
 * 数据目录默认值。
 *
 * 普通运行跟当前目录（`.guys`）；单文件 exe 双击时 cwd 可能是任意位置甚至 %TEMP%，
 * 所以固定在 exe 旁边 `guys-data/`：能备份、能删、不会把数据丢在奇怪的地方。
 */
function defaultDataDir(): string {
  if (!isSea()) return '.guys';
  // 便携优先：数据放 exe 旁边，拷走整个文件夹就能带走一切
  const portable = resolve(dirname(process.execPath), 'guys-data');
  try {
    mkdirSync(portable, { recursive: true });
    const probe = resolve(portable, '.writable');
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    return portable;
  } catch {
    // exe 放在 Program Files / 只读盘时落不了盘：退到用户目录，而不是启动即崩
    return resolve(userDataBase(), 'Guys');
  }
}

/** 各平台「用户数据目录」的既有约定，别自创一套 */
function userDataBase(): string {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA || resolve(homedir(), 'AppData', 'Local');
  }
  if (process.platform === 'darwin') {
    return resolve(homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || resolve(homedir(), '.local', 'share');
}

/**
 * 上下文窗口默认值：真实模型优先用 models.dev 目录里的 limit.context；
 * 目录里查不到时按 1M 计（现在主流模型大多已是 1M 级），并由 Worker 的 fitContext 按预算兜底压缩。
 */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;

export const DEFAULT_BUDGET: TaskBudget = {
  maxSteps: 24,
  maxTokens: DEFAULT_CONTEXT_WINDOW,
  maxWallMs: 15 * 60 * 1000,
};

export type ProviderName = GuysConfig['provider'];

/** 每个 provider 的 Key 候选环境变量，按优先级 */
const KEY_ENV: Record<ProviderName, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'GUYS_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY', 'GUYS_API_KEY'],
  openai: ['OPENAI_API_KEY', 'GUYS_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GUYS_API_KEY'],
  grok: ['XAI_API_KEY', 'GROK_API_KEY', 'GUYS_API_KEY'],
  zhipu: ['ZHIPU_API_KEY', 'GLM_API_KEY', 'BIGMODEL_API_KEY', 'GUYS_API_KEY'],
  compatible: ['GUYS_API_KEY'],
  mock: [],
};

/** 支持哪些模型后端，以及每个后端的协议与默认模型 */
export interface ProviderSpec {
  provider: ProviderName;
  label: string;
  protocol: 'chat' | 'responses' | 'messages' | 'generateContent' | 'none';
  defaultModel: string;
  baseUrl?: string;
  keyEnv: string[];
  thinking: boolean;
}

export const PROVIDER_SPECS: ProviderSpec[] = [
  {
    provider: 'deepseek',
    label: 'DeepSeek',
    protocol: 'chat',
    defaultModel: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    keyEnv: KEY_ENV.deepseek,
    thinking: false,
  },
  {
    provider: 'anthropic',
    label: 'Claude',
    protocol: 'messages',
    defaultModel: 'claude-sonnet-4-5-20250929',
    baseUrl: 'https://api.anthropic.com',
    keyEnv: KEY_ENV.anthropic,
    thinking: true,
  },
  {
    provider: 'openai',
    label: 'OpenAI',
    protocol: 'responses',
    defaultModel: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    keyEnv: KEY_ENV.openai,
    thinking: false,
  },
  {
    provider: 'gemini',
    label: 'Gemini',
    protocol: 'generateContent',
    defaultModel: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyEnv: KEY_ENV.gemini,
    thinking: true,
  },
  {
    provider: 'grok',
    label: 'Grok',
    protocol: 'chat',
    defaultModel: 'grok-4',
    baseUrl: 'https://api.x.ai/v1',
    keyEnv: KEY_ENV.grok,
    thinking: false,
  },
  {
    provider: 'zhipu',
    label: '智谱',
    protocol: 'chat',
    defaultModel: 'glm-4.6',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    keyEnv: KEY_ENV.zhipu,
    thinking: false,
  },
  {
    provider: 'compatible',
    label: '自定义',
    protocol: 'chat',
    defaultModel: '',
    baseUrl: '',
    keyEnv: KEY_ENV.compatible,
    thinking: false,
  },
  { provider: 'mock', label: 'Mock', protocol: 'none', defaultModel: 'guys-mock-1', keyEnv: [], thinking: false },
];

export function providerSpec(provider: ProviderName): ProviderSpec {
  return PROVIDER_SPECS.find((s) => s.provider === provider) ?? PROVIDER_SPECS[PROVIDER_SPECS.length - 1]!;
}

export function resolveApiKey(provider: ProviderName, envOf: (n: string) => string | undefined = env): string | undefined {
  for (const name of KEY_ENV[provider]) {
    const v = envOf(name);
    if (v) return v;
  }
  return undefined;
}

export function defaultModel(provider: ProviderName): string {
  return providerSpec(provider).defaultModel;
}

export function defaultBaseUrl(provider: ProviderName): string | undefined {
  return providerSpec(provider).baseUrl;
}

/** 搜索：默认 DeepSeek Search API（与模型同一把 Key），没 Key 再按商业 Key 回落，最后无 Key 的 DuckDuckGo */
const SEARCH_KEY_ENV: Array<[SearchProvider, string[]]> = [
  ['deepseek', ['GUYS_SEARCH_KEY', 'DEEPSEEK_API_KEY']],
  ['tavily', ['TAVILY_API_KEY', 'GUYS_SEARCH_KEY']],
  ['serper', ['SERPER_API_KEY', 'GUYS_SEARCH_KEY']],
  ['bing', ['BING_SEARCH_KEY', 'BING_API_KEY', 'GUYS_SEARCH_KEY']],
  ['brave', ['BRAVE_SEARCH_API_KEY', 'GUYS_SEARCH_KEY']],
];

export function resolveSearch(
  envOf: (n: string) => string | undefined = env,
): { provider: SearchProvider; key?: string; baseUrl?: string } {
  const baseUrl = envOf('GUYS_SEARCH_BASE_URL') ?? 'https://api.deepseek.com';
  const explicit = (envOf('GUYS_SEARCH_PROVIDER') ?? '').toLowerCase() as SearchProvider | '';
  if (explicit === 'duckduckgo') return { provider: 'duckduckgo', baseUrl };
  if (explicit) {
    const entry = SEARCH_KEY_ENV.find(([p]) => p === explicit);
    const key = entry ? entry[1].map(envOf).find(Boolean) : envOf('GUYS_SEARCH_KEY');
    // 指定了商业 provider 却没 Key：如实回落，不让工具假装能搜
    if (key) return { provider: explicit, key, baseUrl };
    return { provider: 'duckduckgo', baseUrl };
  }
  for (const [provider, names] of SEARCH_KEY_ENV) {
    const key = names.map(envOf).find(Boolean);
    if (key) return { provider, key, baseUrl };
  }
  return { provider: 'duckduckgo', baseUrl };
}

export function resolveAsr(
  envOf: (n: string) => string | undefined = env,
): { provider: AsrProvider; key?: string; baseUrl?: string; model: string } {
  const raw = (envOf('GUYS_ASR_PROVIDER') ?? '').toLowerCase();
  const genericKey = envOf('GUYS_ASR_KEY') ?? envOf('SILICONFLOW_API_KEY') ?? envOf('ASR_API_KEY');
  const model = envOf('GUYS_ASR_MODEL') ?? 'whisper-1';

  if (raw === 'local') return { provider: 'local', key: undefined, baseUrl: undefined, model: 'funasr/paraformer-zh' };
  if (raw === 'mock') return { provider: 'mock', key: genericKey, baseUrl: envOf('GUYS_ASR_BASE_URL'), model };
  if (raw === 'none') return { provider: 'none', key: undefined, model };

  // 默认先用 DeepSeek 的语音转写（和模型共用 DEEPSEEK_API_KEY），
  // 它没开放时由 Asr 内部自动退到 OpenAI 兼容端点，不会让按钮变成死按钮。
  if (raw === 'deepseek' || (!raw && envOf('DEEPSEEK_API_KEY'))) {
    const key = genericKey ?? envOf('DEEPSEEK_API_KEY');
    if (key) {
      return {
        provider: 'deepseek',
        key,
        baseUrl: envOf('GUYS_ASR_BASE_URL') ?? 'https://api.deepseek.com/v1',
        model,
      };
    }
  }

  const openaiKey = genericKey ?? envOf('OPENAI_API_KEY');
  if (openaiKey && raw !== 'deepseek') {
    return { provider: 'openai', key: openaiKey, baseUrl: envOf('GUYS_ASR_BASE_URL') ?? 'https://api.openai.com/v1', model };
  }

  return { provider: 'none', model };
}

export function loadConfig(overrides: Partial<GuysConfig> = {}): GuysConfig {
  const provider = (env('GUYS_PROVIDER') ?? 'mock') as ProviderName;
  const search = resolveSearch();
  const asr = resolveAsr();

  const base: GuysConfig = {
    autonomy: (env('GUYS_AUTONOMY') as AutonomyMode) ?? 'autonomous',
    // 0 = 纯协调节点：本机不跑执行体，任务全部交给远程节点
    concurrency: Math.max(0, Number(env('GUYS_CONCURRENCY') ?? 4)),
    defaultBudget: DEFAULT_BUDGET,
    provider,
    model: env('GUYS_MODEL') ?? defaultModel(provider),
    apiKey: resolveApiKey(provider),
    baseUrl: env('GUYS_BASE_URL') ?? defaultBaseUrl(provider),
    serverPort: Number(env('GUYS_PORT') ?? 4310),
    // 默认只听回环：这是「本机工作台」的安全基线，暴露到局域网必须显式改并配令牌
    serverHost: env('GUYS_HOST') ?? '127.0.0.1',
    authToken: env('GUYS_AUTH_TOKEN'),
    tlsCert: env('GUYS_TLS_CERT'),
    tlsKey: env('GUYS_TLS_KEY'),
    dataDir: resolve(env('GUYS_DATA_DIR') ?? defaultDataDir()),
    maxPendingApprovals: Number(env('GUYS_MAX_PENDING_APPROVALS') ?? 32),
    thinking: env('GUYS_THINKING') === '1',
    research: env('GUYS_RESEARCH') === '1',
    selfCheck: env('GUYS_SELF_CHECK') === '1',
    searchProvider: search.provider,
    searchKey: search.key,
    searchBaseUrl: search.baseUrl,
    asrProvider: asr.provider,
    asrKey: asr.key,
    asrBaseUrl: asr.baseUrl,
    asrModel: asr.model,
    datasetConsent: env('GUYS_DATASET') === '1',
    datasetNotice: env('GUYS_DATASET_NOTICE') === '1',
    // 默认 auto：有 docker 用容器，没有 docker 用 Linux 命名空间，两者都没有才退化成进程配额
    sandbox: ((env('GUYS_SANDBOX') ?? 'auto').toLowerCase() as SandboxMode) ?? 'auto',
    sandboxImage: env('GUYS_SANDBOX_IMAGE') ?? 'node:22-bookworm-slim',
    sandboxCpu: Number(env('GUYS_SANDBOX_CPU') ?? 1),
    sandboxMemoryMb: Number(env('GUYS_SANDBOX_MEMORY_MB') ?? 512),
    sandboxTimeoutMs: Number(env('GUYS_SANDBOX_TIMEOUT_MS') ?? 120_000),
    sandboxNetwork: env('GUYS_SANDBOX_NETWORK') === '1',
    sandboxPids: Number(env('GUYS_SANDBOX_PIDS') ?? 128),
    fsProfile: fsProfileFromEnv(env('GUYS_FS_PROFILE')),
    subagentModel: env('GUYS_SUBAGENT_MODEL') ?? '',
    media: mediaConfigFromEnv(process.env),
    computer: computerConfigFromEnv(process.env),
    desktop: desktopConfigFromEnv(process.env),
    nodesEnabled: env('GUYS_NODES') === '1',
    nodeToken: env('GUYS_NODE_TOKEN'),
    nodeStaleMs: Number(env('GUYS_NODE_STALE_MS') ?? 45_000),
    alertToken: env('GUYS_ALERT_TOKEN'),
  };

  return { ...base, ...overrides };
}
