import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { seaBuffer, seaText } from './sea.js';

/**
 * 模型目录（来自 models.dev）。
 *
 * 为什么要有它：写死的价格表和「三家预设」注定会过时。models.dev 维护了所有
 * 主流连接商、模型 id、计价、上下文窗口、能力位（tool_call / reasoning / 模态），
 * 直接当权威源比自己维护一份准确得多。
 *
 * 两条路径，缺一不可：
 * 1. **实时同步**：`sync()` 拉 `https://models.dev/api.json`，校验结构、裁剪字段、
 *    加密落盘。带超时和大小上限，失败不动旧数据。
 * 2. **发布时预置**：仓库里带一份 `assets/models.catalog.enc`，启动即可用、离线可用。
 *    外置文件加密存放，读的时候校验 sha256，改一个字就拒绝加载。
 *
 * 关于「加密」的诚实说明：预置文件用固定口令派生密钥（AES-256-GCM），
 * 这挡的是「随手改文件 / 误提交明文」，**不是**对拿到仓库的人保密 —— 密钥在代码里。
 * 真正需要保密的内容（用户自己的 API Key）从不进这个文件，也不进同步结果。
 * 运行期缓存用**本机随机密钥**（dataDir/catalog.key，0600），那个才是只有本机能解。
 */
export interface CatalogCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface CatalogModel {
  id: string;
  name: string;
  family?: string;
  /** 单次调用的价位（美元 / 百万 token） */
  cost?: CatalogCost;
  limit?: { context?: number; output?: number };
  toolCall?: boolean;
  reasoning?: boolean;
  /** 上游标了 deprecated / beta 之类的状态 */
  status?: string;
  modalities?: { input?: string[]; output?: string[] };
  releaseDate?: string;
  lastUpdated?: string;
  canonicalId?: string;
}

export interface CatalogProvider {
  id: string;
  name: string;
  /** 官方推荐的环境变量名，例如 DEEPSEEK_API_KEY */
  env: string[];
  /** 兼容 OpenAI / Anthropic 协议时可以直接用的 base url */
  api?: string;
  doc?: string;
  npm?: string;
  models: CatalogModel[];
}

export interface Catalog {
  version: 1;
  source: string;
  fetchedAt: number;
  providers: CatalogProvider[];
}

/** 预置目录的固定口令：用于仓库里的 assets/models.catalog.enc */
const SEED_PASSPHRASE = 'guys-catalog-seed-v1';
const SEED_SALT = 'guys-catalog-salt-v1';
/** 加密文件头：GUYS + 版本号，方便以后换算法时识别 */
const MAGIC = Buffer.from('GUYSCAT1');

function seedKey(): Buffer {
  return scryptSync(SEED_PASSPHRASE, SEED_SALT, 32);
}

function encrypt(plain: string, key: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(gzipSync(Buffer.from(plain, 'utf8')),), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), body]);
}

function decrypt(raw: Buffer, key: Buffer): string {
  if (raw.length < MAGIC.length + 12 + 16) throw new Error('目录文件太短，可能被截断');
  if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('不是 Guys 目录文件');
  const nonce = raw.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = raw.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const body = raw.subarray(MAGIC.length + 28);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(body), decipher.final()]);
  return gunzipSync(out).toString('utf8');
}

/** 把 api.json 裁剪成我们真正要用的字段：全量 6.9MB，裁剪后约 1/10 */
export function normalize(raw: unknown): Catalog {
  const root = raw as Record<string, { id?: string; name?: string; env?: unknown; api?: string; doc?: string; npm?: string; models?: Record<string, Record<string, unknown>> }>;
  if (!root || typeof root !== 'object') throw new Error('目录结构不合法：根不是对象');
  const providers: CatalogProvider[] = [];
  for (const [key, value] of Object.entries(root)) {
    if (!value || typeof value !== 'object' || !value.models) continue;
    const models: CatalogModel[] = [];
    for (const [mid, m] of Object.entries(value.models)) {
      if (!m || typeof m !== 'object') continue;
      const costRaw = m.cost as Record<string, number> | undefined;
      const limitRaw = m.limit as Record<string, number> | undefined;
      const modalities = m.modalities as { input?: string[]; output?: string[] } | undefined;
      const model: CatalogModel = {
        id: String(m.id ?? mid),
        name: String(m.name ?? mid),
        ...(m.family ? { family: String(m.family) } : {}),
        ...(costRaw && typeof costRaw.input === 'number' && typeof costRaw.output === 'number'
          ? {
              cost: {
                input: costRaw.input,
                output: costRaw.output,
                ...(typeof costRaw.cache_read === 'number' ? { cacheRead: costRaw.cache_read } : {}),
                ...(typeof costRaw.cache_write === 'number' ? { cacheWrite: costRaw.cache_write } : {}),
                ...(typeof costRaw.reasoning === 'number' ? { reasoning: costRaw.reasoning } : {}),
              },
            }
          : {}),
        ...(limitRaw && (limitRaw.context || limitRaw.output)
          ? { limit: { ...(limitRaw.context ? { context: limitRaw.context } : {}), ...(limitRaw.output ? { output: limitRaw.output } : {}) } }
          : {}),
        ...(typeof m.tool_call === 'boolean' ? { toolCall: m.tool_call } : {}),
        ...(typeof m.reasoning === 'boolean' ? { reasoning: m.reasoning } : {}),
        ...(typeof m.status === 'string' ? { status: m.status } : {}),
        ...(modalities ? { modalities: { input: modalities.input ?? [], output: modalities.output ?? [] } } : {}),
        ...(typeof m.release_date === 'string' ? { releaseDate: m.release_date } : {}),
        ...(typeof m.last_updated === 'string' ? { lastUpdated: m.last_updated } : {}),
        ...(typeof m.canonical_model_id === 'string' ? { canonicalId: m.canonical_model_id } : {}),
      };
      models.push(model);
    }
    if (models.length === 0) continue;
    providers.push({
      id: String(value.id ?? key),
      name: String(value.name ?? key),
      env: Array.isArray(value.env) ? value.env.map(String) : [],
      ...(typeof value.api === 'string' ? { api: value.api } : {}),
      ...(typeof value.doc === 'string' ? { doc: value.doc } : {}),
      ...(typeof value.npm === 'string' ? { npm: value.npm } : {}),
      models,
    });
  }
  if (providers.length === 0) throw new Error('目录里没有任何提供商');
  return { version: 1, source: 'https://models.dev/api.json', fetchedAt: Date.now(), providers };
}

/** 生成预置文件（发布时用）：把 api.json 裁剪后加密成 assets/models.catalog.enc */
export function bakeSeed(raw: unknown): { payload: Buffer; sha256: string } {
  const catalog = normalize(raw);
  const payload = encrypt(JSON.stringify(catalog), seedKey());
  return { payload, sha256: createHash('sha256').update(payload).digest('hex') };
}

/**
 * 预置目录的默认位置：源码运行时在仓库 assets/；
 * 桌面版（Electron）用 GUYS_ASSETS_DIR 指到 resources/assets；单文件 exe 由 SEA 资产兜底。
 */
function defaultSeedPath(): string {
  const fromEnv = process.env.GUYS_ASSETS_DIR?.trim();
  if (fromEnv) return resolve(fromEnv, 'models.catalog.enc');
  try {
    return resolve(import.meta.dirname ?? '.', '../../assets/models.catalog.enc');
  } catch {
    return resolve('assets/models.catalog.enc');
  }
}

export class CatalogStore {
  private readonly seedPath: string;
  private readonly cachePath: string;
  private readonly keyPath: string;
  private memory?: Catalog;
  private lastError = '';

  constructor(dataDir: string, seedPath?: string) {
    this.seedPath = seedPath ?? defaultSeedPath();
    this.cachePath = join(dataDir, 'catalog.enc');
    this.keyPath = join(dataDir, 'catalog.key');
    mkdirSync(dataDir, { recursive: true });
  }

  /** 本机随机密钥：运行期缓存只有这台机器能解 */
  private localKey(): Buffer {
    if (!existsSync(this.keyPath)) {
      writeFileSync(this.keyPath, randomBytes(32), { mode: 0o600 });
    }
    return readFileSync(this.keyPath);
  }

  /**
   * 预置目录的字节：`.enc`（二进制）与 `.enc.b64`（文本）两种存放都认。
   *
   * 仓库里只提交 base64 文本 —— 二进制文件在 code review / 差异里没法看，
   * 也过不了只接受文本的同步通道；`.enc` 留给本地烘焙与打包用。
   * 完整性不用 sha 兜：GCM 自带认证标签，改一个字节就解不开。
   */
  private readSeed(): Buffer | null {
    const b64Path = `${this.seedPath}.b64`;
    try {
      return readFileSync(this.seedPath);
    } catch {
      // 继续看 base64 版本
    }
    try {
      return Buffer.from(readFileSync(b64Path, 'utf8'), 'base64');
    } catch {
      // 单文件 exe 里没有 assets/ 目录：预置目录作为 SEA 资产嵌在二进制里
    }
    const embedded = seaBuffer('assets/models.catalog.enc');
    if (embedded) return embedded;
    const embeddedText = seaText('assets/models.catalog.enc.b64');
    return embeddedText ? Buffer.from(embeddedText, 'base64') : null;
  }

  /** 读取当前目录：运行期缓存 → 预置文件 → 空目录（不崩，UI 会显示未同步） */
  load(force = false): Catalog {
    if (this.memory && !force) return this.memory;
    try {
      const raw = readFileSync(this.cachePath);
      this.memory = JSON.parse(decrypt(raw, this.localKey())) as Catalog;
      return this.memory;
    } catch {
      // 没有缓存或解不开：退回预置
    }
    try {
      const raw = this.readSeed();
      if (!raw) throw new Error('没有预置目录');
      const parsed = JSON.parse(decrypt(raw, seedKey())) as Catalog;
      this.memory = parsed;
      this.lastError = '';
      return parsed;
    } catch (err) {
      this.lastError = `预置目录不可用：${(err as Error).message}`;
      this.memory = { version: 1, source: 'https://models.dev/api.json', fetchedAt: 0, providers: [] };
      return this.memory;
    }
  }

  status(): { loaded: boolean; fetchedAt: number; providers: number; models: number; source: 'cache' | 'seed' | 'none'; error: string } {
    const cat = this.load();
    const fromCache = existsSync(this.cachePath);
    return {
      loaded: cat.providers.length > 0,
      fetchedAt: cat.fetchedAt,
      providers: cat.providers.length,
      models: cat.providers.reduce((n, p) => n + p.models.length, 0),
      source: cat.providers.length === 0 ? 'none' : fromCache ? 'cache' : 'seed',
      error: this.lastError,
    };
  }

  /** 实时同步：拉 models.dev、裁剪、加密落盘。失败不动旧数据，错误原样返回 */
  async sync(opts: { url?: string; timeoutMs?: number; maxBytes?: number } = {}): Promise<{ ok: boolean; providers?: number; models?: number; error?: string }> {
    const url = opts.url ?? 'https://models.dev/api.json';
    const timeoutMs = opts.timeoutMs ?? 20_000;
    const maxBytes = opts.maxBytes ?? 24 * 1024 * 1024;
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'guys-catalog/0.9', accept: 'application/json' },
      });
      if (!res.ok) return { ok: false, error: `models.dev 返回 HTTP ${res.status}` };
      const text = await res.text();
      if (text.length > maxBytes) return { ok: false, error: `响应超过 ${maxBytes} 字节，拒绝解析` };
      const catalog = normalize(JSON.parse(text));
      const payload = encrypt(JSON.stringify(catalog), this.localKey());
      const tmp = `${this.cachePath}.tmp`;
      writeFileSync(tmp, payload, { mode: 0o600 });
      renameSync(tmp, this.cachePath);
      this.memory = catalog;
      this.lastError = '';
      return {
        ok: true,
        providers: catalog.providers.length,
        models: catalog.providers.reduce((n, p) => n + p.models.length, 0),
      };
    } catch (err) {
      this.lastError = (err as Error).message;
      return { ok: false, error: this.lastError };
    }
  }

  providers(query?: string, limit = 500): CatalogProvider[] {
    const all = this.load().providers;
    if (!query) return all.slice(0, limit);
    const q = query.toLowerCase();
    return all
      .filter((p) => p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || p.models.some((m) => m.id.toLowerCase().includes(q)))
      .slice(0, limit);
  }

  provider(id: string): CatalogProvider | undefined {
    const key = id.toLowerCase();
    return this.load().providers.find((p) => p.id.toLowerCase() === key || p.name.toLowerCase() === key);
  }

  /** 型号匹配：先精确 id，再 canonical id，最后子串；返回价目（美元 / 百万 token） */
  price(model: string, providerId?: string): CatalogCost | undefined {
    const cat = this.load();
    const needle = model.toLowerCase();
    const pool = providerId ? (this.provider(providerId)?.models ?? []) : cat.providers.flatMap((p) => p.models);
    const exact = pool.find((m) => m.id.toLowerCase() === needle || (m.canonicalId ?? '').toLowerCase() === needle);
    if (exact?.cost) return exact.cost;
    const partial = pool.find((m) => needle.includes(m.id.toLowerCase()) && m.cost);
    return partial?.cost;
  }

  /** 上下文窗口：模型的 limit.context，找不到就 undefined（不要编一个数字） */
  contextWindow(model: string, providerId?: string): number | undefined {
    const cat = this.load();
    const needle = model.toLowerCase();
    const pool = providerId ? (this.provider(providerId)?.models ?? []) : cat.providers.flatMap((p) => p.models);
    return (
      pool.find((m) => m.id.toLowerCase() === needle)?.limit?.context ??
      pool.find((m) => needle.includes(m.id.toLowerCase()))?.limit?.context
    );
  }

  digest(): string {
    return createHash('sha256').update(JSON.stringify(this.load().providers)).digest('hex').slice(0, 12);
  }
}
