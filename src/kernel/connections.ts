import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ModelConnection, ProviderName, WireProtocol } from '../types.js';
import { id, now } from './util.js';
import { SecretBox, secretBoxSummary } from './secretbox.js';

export interface ConnectionPreset {
  id: string;
  label: string;
  group: '智谱' | '常用' | '聚合与 Coding Plan' | '自定义' | '目录（models.dev）';
  provider: ProviderName;
  protocol: WireProtocol;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  /** 去这家平台拿 Key 的地址 */
  keyUrl?: string;
  note?: string;
  /** 平台要求的额外请求头（会随连接落盘） */
  headers?: Record<string, string>;
}

/**
 * 预设只做「帮你填对 Base URL 和协议」这一件事。
 * 每家都可能换域名、换模型名，所以模型列表永远可以远程重拉，预设里的只是种子。
 */
/** 从 models.dev 的 npm 字段猜协议：猜不出就不放进预设，免得点进去必然失败 */
export function protocolForCatalog(npm?: string): WireProtocol | undefined {
  if (!npm) return undefined;
  const name = npm.toLowerCase();
  if (name.includes('anthropic')) return 'messages';
  if (name.includes('google')) return 'generateContent';
  if (name.includes('openai')) return 'chat';
  return undefined;
}

export const CONNECTION_PRESETS: ConnectionPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    group: '常用',
    provider: 'deepseek',
    protocol: 'chat',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    defaultModel: 'deepseek-chat',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    note: '官方支持 Search / Fetch / ASR；同一把 Key 也能开语音与搜索',
  },
  {
    id: 'zhipu',
    label: '智谱 BigModel',
    group: '智谱',
    provider: 'zhipu',
    protocol: 'chat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4.6', 'glm-4.5', 'glm-4.5-air'],
    defaultModel: 'glm-4.6',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  },
  {
    id: 'zai',
    label: 'Z.ai（GLM Coding Plan）',
    group: '智谱',
    provider: 'zhipu',
    protocol: 'chat',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    models: ['glm-4.6', 'glm-4.5', 'glm-4.5-air'],
    defaultModel: 'glm-4.6',
    keyUrl: 'https://z.ai',
    note: 'Coding Plan 用通用端点，不要填 Anthropic 端点，否则可能不走套餐余额',
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    group: '聚合与 Coding Plan',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    models: ['kimi-k3', 'glm-5.3', 'glm-5.3-flash', 'gpt-5.6-luna', 'claude-haiku-5-5', 'qwen3.8-max'],
    defaultModel: 'kimi-k3',
    keyUrl: 'https://opencode.ai/auth',
    headers: { 'user-agent': 'Guys/0.6 (+https://github.com/Ryan-178/guys)' },
    note: 'Go 套餐网关；必须带 x-opencode-session 会话头，保存时会自动生成；Anthropic 协议走 /anthropic',
  },
  {
    id: 'kimi',
    label: 'Kimi（Moonshot）',
    group: '聚合与 Coding Plan',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: ['kimi-k2-turbo-preview', 'moonshot-v1-128k'],
    defaultModel: 'kimi-k2-turbo-preview',
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    group: '聚合与 Coding Plan',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: 'https://api.minimaxi.com/v1',
    models: ['MiniMax-M2', 'MiniMax-Text-01'],
    defaultModel: 'MiniMax-M2',
    keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    group: '聚合与 Coding Plan',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [],
    defaultModel: '',
    keyUrl: 'https://openrouter.ai/keys',
    note: '模型列表从 /models 拉，第一次连接后请点「拉取模型」',
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    group: '聚合与 Coding Plan',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: ['Qwen/Qwen3-235B-A22B-Instruct-2507', 'deepseek-ai/DeepSeek-V3.2'],
    defaultModel: 'Qwen/Qwen3-235B-A22B-Instruct-2507',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    group: '常用',
    provider: 'openai',
    protocol: 'responses',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-5', 'gpt-4.1', 'o4-mini'],
    defaultModel: 'gpt-5',
    keyUrl: 'https://platform.openai.com/api-keys',
    note: 'Guys 走 Responses API，不是 Chat Completions',
  },
  {
    id: 'anthropic',
    label: 'Claude（Anthropic）',
    group: '常用',
    provider: 'anthropic',
    protocol: 'messages',
    baseUrl: 'https://api.anthropic.com',
    models: ['claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001'],
    defaultModel: 'claude-sonnet-4-5-20250929',
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    group: '常用',
    provider: 'gemini',
    protocol: 'generateContent',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    defaultModel: 'gemini-2.5-pro',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'grok',
    label: 'Grok（xAI）',
    group: '常用',
    provider: 'grok',
    protocol: 'chat',
    baseUrl: 'https://api.x.ai/v1',
    models: ['grok-4', 'grok-3'],
    defaultModel: 'grok-4',
    keyUrl: 'https://console.x.ai',
  },
  {
    id: 'custom-openai',
    label: '自定义（OpenAI 兼容）',
    group: '自定义',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: '',
    models: [],
    defaultModel: '',
    note: 'vLLM、Ollama、One API、企业网关都走这条；填到 /v1 为止',
  },
  {
    id: 'custom-anthropic',
    label: '自定义（Anthropic 兼容）',
    group: '自定义',
    provider: 'compatible',
    protocol: 'messages',
    baseUrl: '',
    models: [],
    defaultModel: '',
    note: '兼容 Anthropic Messages 的网关；Base URL 填到域名或 /v1 均可',
  },
];

interface ConnectionFile {
  version: 1;
  activeId?: string;
  items: ModelConnection[];
}

/**
 * 连接的本地存储。
 *
 * Key 在本机加密后写进 `connections.json`（0600），不向界面/日志回显明文；
 * 旧文件（明文或旧版密文）在下次保存时自动重新封存。具体方式不对外披露。
 * 边界：防的是文件被拷走/误同步，防不了已经拿到本机账号的人。
 */
export class ConnectionStore {
  private readonly file: string;
  private readonly box: SecretBox;
  private items: ModelConnection[] = [];
  private activeId?: string;

  constructor(dataDir: string, env: NodeJS.ProcessEnv = process.env) {
    this.file = resolve(dataDir, 'connections.json');
    mkdirSync(dirname(this.file), { recursive: true });
    this.box = new SecretBox(dataDir, env);
    this.load();
  }

  /** 给状态页/连接页看的一句话（只说已加密，不披露细节） */
  security(): { encrypted: boolean; note: string } {
    return { encrypted: true, note: secretBoxSummary(this.box) };
  }

  get path(): string {
    return this.file;
  }

  list(): ModelConnection[] {
    return [...this.items].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): ModelConnection | undefined {
    return this.items.find((c) => c.id === id);
  }

  active(): ModelConnection | undefined {
    return this.activeId ? this.get(this.activeId) : undefined;
  }

  get activeConnectionId(): string | undefined {
    return this.activeId;
  }

  save(input: {
    id?: string;
    label: string;
    provider: ProviderName;
    protocol: WireProtocol;
    baseUrl: string;
    model: string;
    apiKey?: string;
    models?: string[];
    enabled?: boolean;
    preset?: string;
    note?: string;
    headers?: Record<string, string>;
  }): ModelConnection {
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const model = oneLine(input.model).slice(0, 120);
    if (!model) throw new Error('请填写默认模型');
    const label = oneLine(input.label).slice(0, 60) || '未命名连接';

    const existing = input.id ? this.get(input.id) : undefined;
    if (input.id && !existing) throw new Error('连接不存在');

    const typedKey = input.apiKey?.trim();
    if (typedKey && /\s/.test(typedKey)) throw new Error('API Key 里不该有空白字符');
    const key = typedKey || existing?.apiKey;
    if (!key) throw new Error('请填写 API Key');

    const preset = input.preset ? presetOf(input.preset) : undefined;
    const headers = withPlatformHeaders(
      baseUrl,
      input.headers ?? existing?.headers ?? preset?.headers,
    );

    const endpointChanged =
      !existing ||
      existing.baseUrl !== baseUrl ||
      existing.model !== model ||
      existing.protocol !== input.protocol ||
      existing.apiKey !== key;

    const item: ModelConnection = {
      id: existing?.id ?? id('conn'),
      label,
      provider: input.provider,
      protocol: input.protocol,
      baseUrl,
      model,
      // 编辑时没填 Key = 保留原来的，不因为「留空」把可用连接弄坏
      apiKey: key,
      models: dedupe([...(input.models ?? existing?.models ?? []), model]),
      enabled: input.enabled ?? existing?.enabled ?? true,
      preset: input.preset ?? existing?.preset,
      note: input.note ?? existing?.note,
      headers,
      // 改过端点 / 模型 / Key，上次「验证通过」就不再代表现在这条连接
      lastTest: endpointChanged ? undefined : existing?.lastTest,
      createdAt: existing?.createdAt ?? now(),
      updatedAt: now(),
    };

    this.items = [...this.items.filter((c) => c.id !== item.id), item];
    this.flush();
    return item;
  }

  /** 记录一次真发请求的结果；只更新 lastTest，不动排序用的 updatedAt */
  recordTest(
    id: string,
    result: { ok: boolean; latencyMs: number; model: string; error?: string },
  ): ModelConnection | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    const next: ModelConnection = {
      ...existing,
      lastTest: {
        ok: result.ok,
        latencyMs: Math.max(0, Math.round(result.latencyMs)),
        at: now(),
        model: result.model,
        error: result.ok ? undefined : result.error?.slice(0, 400),
      },
    };
    this.items = this.items.map((c) => (c.id === id ? next : c));
    this.flush();
    return next;
  }

  update(id: string, patch: Partial<Pick<ModelConnection, 'label' | 'baseUrl' | 'model' | 'models' | 'enabled' | 'apiKey'>>): ModelConnection {
    const existing = this.get(id);
    if (!existing) throw new Error('连接不存在');
    return this.save({
      ...existing,
      ...patch,
      id,
      apiKey: patch.apiKey?.trim() || existing.apiKey,
      label: patch.label ?? existing.label,
      model: patch.model ?? existing.model,
      baseUrl: patch.baseUrl ?? existing.baseUrl,
    });
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((c) => c.id !== id);
    if (this.activeId === id) this.activeId = undefined;
    this.flush();
    return this.items.length < before;
  }

  activate(id: string | undefined): void {
    if (id && !this.get(id)) throw new Error('连接不存在');
    this.activeId = id;
    this.flush();
  }

  /** 只给 UI：Key 永远不回传，只给掩码 */
  masked(): Array<ModelConnection & { hasKey: boolean; keyHint?: string }> {
    return this.list().map((c) => {
      const { apiKey, ...rest } = c;
      return {
        ...rest,
        hasKey: Boolean(apiKey),
        keyHint: apiKey ? maskKey(apiKey) : undefined,
      };
    });
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as ConnectionFile;
      const items = (parsed.items ?? []).filter((c) => c && typeof c.id === 'string' && typeof c.baseUrl === 'string');
      let migrated = false;
      this.items = items.map((c) => {
        const raw = typeof c.apiKey === 'string' ? c.apiKey : undefined;
        if (!raw) return { ...c, apiKey: undefined };
        if (this.box.needsUpgrade(raw)) migrated = true;
        const opened = this.box.open(raw);
        if (!opened.ok) return { ...c, apiKey: undefined };
        return { ...c, apiKey: opened.value };
      });
      this.activeId = parsed.activeId;
      if (migrated) this.flush();
    } catch {
      // 文件损坏：备份后从空开始，不能让整个工作台起不来
      const backup = `${this.file}.broken-${now()}`;
      try {
        writeFileSync(backup, readFileSync(this.file));
      } catch {
        /* 备份失败不阻塞 */
      }
      this.items = [];
      this.activeId = undefined;
    }
  }

  private flush(): void {
    // 落盘前把 Key 封起来：内存里用明文，文件里永远只有密文
    const sealed = this.items.map((c) => (c.apiKey ? { ...c, apiKey: this.box.seal(c.apiKey) } : { ...c, apiKey: undefined }));
    const payload: ConnectionFile = { version: 1, activeId: this.activeId, items: sealed };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* 某些文件系统不支持 chmod，不影响使用 */
    }
  }
}

/** 只接受 http(s)、无凭据、无查询串，且必须填到版本号（不能带 /chat/completions 这种具体端点） */
export function normalizeBaseUrl(raw: string): string {
  const value = String(raw ?? '').trim();
  if (!value) throw new Error('请填写 Base URL');

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Base URL 不是合法网址，需要以 http:// 或 https:// 开头');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Base URL 只支持 http:// 或 https://');
  }
  if (url.username || url.password) {
    throw new Error('Base URL 不要带用户名密码，鉴权请填在 API Key 一栏');
  }
  if (url.search || url.hash) {
    throw new Error('Base URL 不要带 ? 查询参数或 # 片段');
  }

  const path = url.pathname.replace(/\/+$/, '');
  if (/\/(chat\/completions|responses|messages)$/i.test(path) || /:generateContent$/i.test(path)) {
    throw new Error('Base URL 只填到版本号（例如 https://api.openai.com/v1），具体端点由 Guys 自己拼');
  }

  return `${url.protocol}//${url.host}${path}`;
}

export function maskKey(key: string): string {
  if (key.length <= 8) return `${key.slice(0, 2)}****`;
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export function presetOf(id: string | undefined): ConnectionPreset | undefined {
  return id ? CONNECTION_PRESETS.find((p) => p.id === id) : undefined;
}

/**
 * OpenCode Go 要求每个客户端带稳定会话头与自己的 UA，否则 400 MissingSessionID。
 * 这里在保存时补一次并落盘，之后聊天与测活都用同一份。
 */
function withPlatformHeaders(
  baseUrl: string,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  let host = '';
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* 已在 normalizeBaseUrl 校验过，这里只防御 */
  }
  const isOpenCode = host === 'opencode.ai' || host.endsWith('.opencode.ai');
  if (!isOpenCode) return headers && Object.keys(headers).length ? { ...headers } : undefined;

  return {
    'user-agent': 'Guys/0.6 (+https://github.com/Ryan-178/guys)',
    'x-opencode-session': id('oc'),
    ...headers,
  };
}

function oneLine(value: string): string {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
}

function dedupe(list: string[]): string[] {
  return [...new Set(list.map(oneLine).filter(Boolean))].slice(0, 60);
}
