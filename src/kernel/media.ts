import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';

/**
 * 媒体生成网关：视频模型 + 音乐模型（「一句话成片」的发动机）。
 *
 * 为什么单独一层：视频/音乐都不是文本模型，协议各不相同，而且贵、慢（分钟级）、异步。
 * 把它们收拢到这里，工具层只关心「给我 prompt，拿到一个文件」。
 *
 * 已适配：
 * - 视频  MiniMax：H3 系列走 V2（POST /v2/video_generation → GET /v2/query/video_generation/{id}，结果直接给 URL）；
 *          Hailuo / T2V / I2V 等老模型走 V1（POST /v1/video_generation → /v1/query/video_generation → /v1/files/retrieve）。
 * - 音乐  MiniMax：POST /v1/music_generation（music-3.0 / 2.6 / 1.5，data.audio 可能是 hex、base64 或 URL）。
 *          StepFun：POST /v1/audio/music/submit → POST /v1/audio/music/query（SUCCESS 时 audio 为 base64）。
 *
 * 所有 HTTP 都只走 fetch，无第三方 SDK；base URL 可配，方便走代理/中转。
 */

export type ProviderId = 'minimax' | 'stepfun';
export type MusicProviderChoice = 'auto' | 'minimax' | 'stepfun' | 'none';

export interface MediaConfig {
  minimaxKey?: string;
  minimaxBase: string;
  minimaxGroupId?: string;
  minimaxVideoModel: string;
  minimaxMusicModel: string;
  stepKey?: string;
  stepBase: string;
  stepMusicModel: string;
  /** 音乐走哪家：auto = 有哪家 Key 用哪家（优先 MiniMax） */
  musicProvider: MusicProviderChoice;
  /** 轮询异步任务的间隔与总超时 */
  pollIntervalMs: number;
  pollTimeoutMs: number;
}

function envOf(e: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = e[name];
  return v && v.trim() ? v.trim() : undefined;
}

export function mediaConfigFromEnv(e: NodeJS.ProcessEnv = process.env): MediaConfig {
  const pick = envOf(e, 'GUYS_MUSIC_PROVIDER');
  const musicProvider: MusicProviderChoice =
    pick === 'minimax' || pick === 'stepfun' || pick === 'none' || pick === 'auto' ? pick : 'auto';
  return {
    minimaxKey: envOf(e, 'MINIMAX_API_KEY') ?? envOf(e, 'GUYS_MINIMAX_KEY'),
    minimaxBase: (envOf(e, 'MINIMAX_API_BASE') ?? 'https://api.minimaxi.com').replace(/\/+$/, ''),
    minimaxGroupId: envOf(e, 'MINIMAX_GROUP_ID') ?? envOf(e, 'GUYS_MINIMAX_GROUP_ID'),
    minimaxVideoModel: envOf(e, 'GUYS_VIDEO_MODEL') ?? 'MiniMax-H3',
    minimaxMusicModel: envOf(e, 'GUYS_MUSIC_MODEL') ?? 'music-3.0',
    stepKey: envOf(e, 'STEP_API_KEY') ?? envOf(e, 'STEPFUN_API_KEY') ?? envOf(e, 'GUYS_STEP_KEY'),
    stepBase: (envOf(e, 'STEP_API_BASE') ?? 'https://api.stepfun.com').replace(/\/+$/, ''),
    stepMusicModel: envOf(e, 'GUYS_STEP_MUSIC_MODEL') ?? 'stepaudio-3-music-preview',
    musicProvider,
    pollIntervalMs: Math.max(500, Number(envOf(e, 'GUYS_MEDIA_POLL_MS') ?? 5000)),
    pollTimeoutMs: Math.max(30_000, Number(envOf(e, 'GUYS_MEDIA_TIMEOUT_MS') ?? 15 * 60_000)),
  };
}

export class MediaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}

interface JsonOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

async function jsonRequest<T>(url: string, opts: JsonOpts = {}): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 60_000);
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: {
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...opts.headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const d = data as { error?: { message?: string } | string; base_resp?: { status_msg?: string }; message?: string };
      const msg =
        (typeof d.error === 'string' ? d.error : d.error?.message) ??
        d.base_resp?.status_msg ??
        d.message ??
        text.slice(0, 300);
      throw new MediaError(`HTTP ${res.status}：${msg}`, res.status);
    }
    return data as T;
  } catch (err) {
    if (err instanceof MediaError) throw err;
    const msg = (err as Error).name === 'AbortError' ? '请求超时或被中止' : (err as Error).message;
    throw new MediaError(msg);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

function minimaxHeaders(cfg: MediaConfig, groupId = false): Record<string, string> {
  if (!cfg.minimaxKey) throw new MediaError('未配置 MINIMAX_API_KEY（视频/音乐生成需要）');
  const h: Record<string, string> = { Authorization: `Bearer ${cfg.minimaxKey}` };
  if (groupId && cfg.minimaxGroupId) h['GroupId'] = cfg.minimaxGroupId;
  return h;
}

/* ------------------------------------------------------------------ */
/* 视频：MiniMax                                                       */
/* ------------------------------------------------------------------ */

export interface VideoSpec {
  prompt: string;
  /** 默认取 cfg.minimaxVideoModel */
  model?: string;
  /** 秒；H3 支持 5/10，老模型 6/10 */
  duration?: number;
  /** 512P/768P/1080P 或 2K */
  resolution?: string;
  /** "16:9" 等（H3） */
  ratio?: string;
  /** 首帧图 URL（图生视频） */
  imageUrl?: string;
}

export interface VideoTaskState {
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  /** 成功后可直接下载的 URL */
  url?: string;
  error?: string;
}

/** V2（H3 系列）与 V1（Hailuo/T2V/I2V…）的分界：H3 及以上走 V2 多模态 content 协议 */
export function usesVideoV2(model: string): boolean {
  return /^MiniMax-H3/i.test(model) || /-H3/i.test(model);
}

export async function createVideoTask(cfg: MediaConfig, spec: VideoSpec, signal?: AbortSignal): Promise<{ taskId: string; api: 'v1' | 'v2' }> {
  const model = spec.model?.trim() || cfg.minimaxVideoModel;
  const headers = minimaxHeaders(cfg, true);
  if (usesVideoV2(model)) {
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: spec.prompt }];
    if (spec.imageUrl) content.push({ type: 'image_url', image_url: { url: spec.imageUrl }, role: 'first_frame' });
    const body: Record<string, unknown> = { model, content };
    if (spec.duration) body.duration = spec.duration;
    if (spec.resolution) body.resolution = spec.resolution;
    if (spec.ratio) body.ratio = spec.ratio;
    const res = await jsonRequest<{ task_id?: string; base_resp?: { status_code?: number; status_msg?: string } }>(
      `${cfg.minimaxBase}/v2/video_generation`,
      { method: 'POST', headers, body, signal },
    );
    if (!res.task_id) throw new MediaError(`MiniMax 未返回 task_id：${res.base_resp?.status_msg ?? '未知原因'}`);
    return { taskId: res.task_id, api: 'v2' };
  }
  const body: Record<string, unknown> = { model, prompt: spec.prompt };
  if (spec.duration) body.duration = spec.duration;
  if (spec.resolution) body.resolution = spec.resolution;
  if (spec.imageUrl) body.first_frame_image = spec.imageUrl;
  const res = await jsonRequest<{ task_id?: string; base_resp?: { status_code?: number; status_msg?: string } }>(
    `${cfg.minimaxBase}/v1/video_generation`,
    { method: 'POST', headers, body, signal },
  );
  if (!res.task_id) throw new MediaError(`MiniMax 未返回 task_id：${res.base_resp?.status_msg ?? '未知原因'}`);
  return { taskId: res.task_id, api: 'v1' };
}

function normStatus(raw: string | undefined): VideoTaskState['status'] {
  const s = (raw ?? '').toLowerCase();
  if (s === 'success' || s === 'succeeded' || s === 'successful' || s === 'done') return 'succeeded';
  if (s === 'fail' || s === 'failed' || s === 'error') return 'failed';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'queued' || s === 'pending' || s === 'waiting' || s === 'preparing') return 'queued';
  if (s === 'running' || s === 'processing' || s === 'in_progress') return 'running';
  return 'unknown';
}

export async function queryVideoTask(
  cfg: MediaConfig,
  taskId: string,
  api: 'v1' | 'v2',
  signal?: AbortSignal,
): Promise<VideoTaskState> {
  const headers = minimaxHeaders(cfg, true);
  if (api === 'v2') {
    const res = await jsonRequest<{
      task?: { status?: string; content?: { url?: string }; error?: { message?: string; code?: string } };
      base_resp?: { status_msg?: string };
    }>(`${cfg.minimaxBase}/v2/query/video_generation/${encodeURIComponent(taskId)}`, { headers, signal });
    const t = res.task;
    if (!t) return { status: 'unknown', error: res.base_resp?.status_msg };
    const st = normStatus(t.status);
    return { status: st, url: t.content?.url, error: t.error ? t.error.message ?? t.error.code : undefined };
  }
  // V1：先查状态拿 file_id，再检索文件换临时下载地址
  const q = await jsonRequest<{ status?: string; file_id?: string; base_resp?: { status_msg?: string } }>(
    `${cfg.minimaxBase}/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`,
    { headers, signal },
  );
  const st = normStatus(q.status);
  if (st !== 'succeeded') return { status: st, error: q.base_resp?.status_msg };
  if (!q.file_id) return { status: 'failed', error: '任务成功但没有 file_id' };
  const f = await jsonRequest<{ file?: { download_url?: string; backup_download_url?: string } }>(
    `${cfg.minimaxBase}/v1/files/retrieve?file_id=${encodeURIComponent(q.file_id)}`,
    { headers, signal },
  );
  const url = f.file?.download_url ?? f.file?.backup_download_url;
  return url ? { status: 'succeeded', url } : { status: 'failed', error: '文件检索没有 download_url' };
}

export async function waitVideoTask(
  cfg: MediaConfig,
  taskId: string,
  api: 'v1' | 'v2',
  opts: { signal?: AbortSignal; timeoutMs?: number; intervalMs?: number; onTick?: (s: VideoTaskState, elapsedMs: number) => void } = {},
): Promise<{ url: string; elapsedMs: number }> {
  const timeout = opts.timeoutMs ?? cfg.pollTimeoutMs;
  const interval = opts.intervalMs ?? cfg.pollIntervalMs;
  const started = Date.now();
  let last: VideoTaskState = { status: 'queued' };
  while (Date.now() - started < timeout) {
    if (opts.signal?.aborted) throw new MediaError('已中止');
    last = await queryVideoTask(cfg, taskId, api, opts.signal);
    opts.onTick?.(last, Date.now() - started);
    if (last.status === 'succeeded' && last.url) return { url: last.url, elapsedMs: Date.now() - started };
    if (last.status === 'failed' || last.status === 'cancelled') {
      throw new MediaError(`视频任务${last.status === 'failed' ? '失败' : '被取消'}：${last.error ?? '无详情'}`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new MediaError(`视频任务等待超时（${Math.round(timeout / 1000)}s），task_id=${taskId}`);
}

/* ------------------------------------------------------------------ */
/* 音乐                                                                */
/* ------------------------------------------------------------------ */

export interface MusicSpec {
  /** 风格 / 情绪 / 场景描述（MiniMax 的 prompt，StepFun 的 caption） */
  prompt: string;
  lyrics?: string;
  /** 纯器乐（配乐场景默认走它） */
  instrumental?: boolean;
  provider?: ProviderId;
  model?: string;
  /** 'mp3' | 'wav'，默认 mp3（体积小，直接给视频用） */
  format?: 'mp3' | 'wav';
  signal?: AbortSignal;
}

export interface MusicResult {
  audio: Buffer;
  ext: 'mp3' | 'wav';
  provider: ProviderId;
  model: string;
  /** 服务端改写/自动生成的歌词（有就带上） */
  lyrics?: string;
}

export function musicProviderAvailable(cfg: MediaConfig): { minimax: boolean; stepfun: boolean } {
  return { minimax: Boolean(cfg.minimaxKey), stepfun: Boolean(cfg.stepKey) };
}

function pickMusicProvider(cfg: MediaConfig, want?: ProviderId): ProviderId {
  const avail = musicProviderAvailable(cfg);
  if (want) {
    if (!avail[want]) throw new MediaError(`未配置 ${want === 'minimax' ? 'MINIMAX_API_KEY' : 'STEP_API_KEY'}`);
    return want;
  }
  if (cfg.musicProvider === 'none') throw new MediaError('音乐生成被禁用（GUYS_MUSIC_PROVIDER=none）');
  if (cfg.musicProvider === 'stepfun') {
    if (avail.stepfun) return 'stepfun';
    throw new MediaError('GUYS_MUSIC_PROVIDER=stepfun 但未配置 STEP_API_KEY');
  }
  if (cfg.musicProvider === 'minimax') {
    if (avail.minimax) return 'minimax';
    throw new MediaError('GUYS_MUSIC_PROVIDER=minimax 但未配置 MINIMAX_API_KEY');
  }
  if (avail.minimax) return 'minimax';
  if (avail.stepfun) return 'stepfun';
  throw new MediaError('没有可用的音乐模型：请配置 MINIMAX_API_KEY 或 STEP_API_KEY');
}

/** data.audio 可能是 URL、hex 或 base64 —— 按形状判断，别猜错 */
function decodeAudioField(raw: string): { kind: 'url' | 'hex' | 'base64' } {
  if (/^https?:\/\//i.test(raw)) return { kind: 'url' };
  if (/^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0) return { kind: 'hex' };
  return { kind: 'base64' };
}

async function downloadBytes(url: string, signal?: AbortSignal): Promise<Buffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new MediaError(`下载音频失败：HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function minimaxMusic(cfg: MediaConfig, spec: MusicSpec): Promise<MusicResult> {
  const model = spec.model?.trim() || cfg.minimaxMusicModel;
  const format = spec.format ?? 'mp3';
  const instrumental = spec.instrumental === true;
  const body: Record<string, unknown> = { model, prompt: spec.prompt, stream: false };
  if (instrumental) {
    // 新模型：is_instrumental；老 music-1.5 没有这个开关，用「纯音乐」提示词 + 无歌词近似
    body.is_instrumental = true;
    if (/^music-1\./i.test(model)) body.lyrics = '[instrumental]';
  } else {
    body.lyrics = spec.lyrics?.trim() || '';
    if (/^music-1\./i.test(model) && !body.lyrics) throw new MediaError('MiniMax music-1.5 需要歌词；纯配乐请传 instrumental=true');
  }
  if (/^music-1\./i.test(model)) body.output_format = 'hex';
  const res = await jsonRequest<{
    data?: { audio?: string; status?: number };
    base_resp?: { status_code?: number; status_msg?: string };
  }>(`${cfg.minimaxBase}/v1/music_generation`, { method: 'POST', headers: minimaxHeaders(cfg), body, signal: spec.signal, timeoutMs: 300_000 });
  const audio = res.data?.audio;
  if (!audio) throw new MediaError(`MiniMax 音乐生成失败：${res.base_resp?.status_msg ?? '没有 audio 字段'}`);
  const shape = decodeAudioField(audio);
  const buf = shape.kind === 'url' ? await downloadBytes(audio, spec.signal) : Buffer.from(audio, shape.kind === 'hex' ? 'hex' : 'base64');
  return { audio: buf, ext: format, provider: 'minimax', model, lyrics: typeof body.lyrics === 'string' ? body.lyrics : undefined };
}

async function stepMusic(cfg: MediaConfig, spec: MusicSpec): Promise<MusicResult> {
  if (!cfg.stepKey) throw new MediaError('未配置 STEP_API_KEY');
  const model = spec.model?.trim() || cfg.stepMusicModel;
  const format = spec.format ?? 'mp3';
  const instrumental = spec.instrumental === true;
  const headers = { Authorization: `Bearer ${cfg.stepKey}` };
  const body: Record<string, unknown> = {
    task: 'text_to_music',
    model_id: model,
    caption: spec.prompt,
    instrumental,
    response_format: format,
  };
  if (!instrumental && spec.lyrics?.trim()) body.lyrics = spec.lyrics;
  const submit = await jsonRequest<{ task_id?: string; error?: { message?: string } }>(`${cfg.stepBase}/v1/audio/music/submit`, {
    method: 'POST',
    headers,
    body,
    signal: spec.signal,
  });
  if (!submit.task_id) throw new MediaError(`StepFun 未返回 task_id：${submit.error?.message ?? '未知原因'}`);
  const started = Date.now();
  while (Date.now() - started < cfg.pollTimeoutMs) {
    if (spec.signal?.aborted) throw new MediaError('已中止');
    const q = await jsonRequest<{
      status?: string;
      audio?: string;
      rewritten_lyrics?: string;
      error?: { stage?: string; message?: string };
    }>(`${cfg.stepBase}/v1/audio/music/query`, { method: 'POST', headers, body: { task_id: submit.task_id }, signal: spec.signal });
    const st = (q.status ?? '').toUpperCase();
    if (st === 'SUCCESS' && q.audio) {
      const buf = /^https?:\/\//i.test(q.audio) ? await downloadBytes(q.audio, spec.signal) : Buffer.from(q.audio, 'base64');
      return { audio: buf, ext: format, provider: 'stepfun', model, lyrics: q.rewritten_lyrics };
    }
    if (st === 'FAILED') throw new MediaError(`StepFun 音乐任务失败：${q.error?.stage ?? ''} ${q.error?.message ?? ''}`.trim());
    await new Promise((r) => setTimeout(r, Math.min(cfg.pollIntervalMs, 5000)));
  }
  throw new MediaError(`StepFun 音乐任务等待超时，task_id=${submit.task_id}`);
}

export async function generateMusic(cfg: MediaConfig, spec: MusicSpec): Promise<MusicResult> {
  const provider = pickMusicProvider(cfg, spec.provider);
  return provider === 'stepfun' ? stepMusic(cfg, spec) : minimaxMusic(cfg, spec);
}

/* ------------------------------------------------------------------ */
/* 能力探测                                                            */
/* ------------------------------------------------------------------ */

let ffmpegCache: { ok: boolean; version?: string } | undefined;

/** 开源剪辑/合成引擎：ffmpeg（GPL/LGPL 开源）。没有它就只能产出素材、没法拼接与混音 */
export function ffmpegInfo(): { ok: boolean; version?: string } {
  if (ffmpegCache) return ffmpegCache;
  try {
    const r = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 4000 });
    const first = (r.stdout ?? '').split('\n')[0] ?? '';
    ffmpegCache = r.status === 0 ? { ok: true, version: first.trim() } : { ok: false };
  } catch {
    ffmpegCache = { ok: false };
  }
  return ffmpegCache;
}

export interface MediaCapabilities {
  video: { available: boolean; provider: 'minimax'; model: string; reason?: string };
  music: { available: boolean; providers: string[]; defaultProvider?: string; minimaxModel: string; stepModel: string; reason?: string };
  ffmpeg: { available: boolean; version?: string; reason?: string };
}

export function mediaCapabilities(cfg: MediaConfig): MediaCapabilities {
  const avail = musicProviderAvailable(cfg);
  const providers = [...(avail.minimax ? ['minimax'] : []), ...(avail.stepfun ? ['stepfun'] : [])];
  let def: string | undefined;
  try {
    def = pickMusicProvider(cfg);
  } catch {
    def = undefined;
  }
  const ff = ffmpegInfo();
  return {
    video: cfg.minimaxKey
      ? { available: true, provider: 'minimax', model: cfg.minimaxVideoModel }
      : { available: false, provider: 'minimax', model: cfg.minimaxVideoModel, reason: '未配置 MINIMAX_API_KEY' },
    music: {
      available: providers.length > 0 && cfg.musicProvider !== 'none',
      providers,
      defaultProvider: def,
      minimaxModel: cfg.minimaxMusicModel,
      stepModel: cfg.stepMusicModel,
      reason: providers.length ? undefined : '未配置 MINIMAX_API_KEY / STEP_API_KEY',
    },
    ffmpeg: ff.ok ? { available: true, version: ff.version } : { available: false, reason: '未检测到 ffmpeg（拼接 / 混音 / 字幕需要）' },
  };
}

/** 给下载的产物挑一个不重名的文件（同名时追加 -2、-3…） */
export function uniqueFile(dir: string, base: string, ext: string): string {
  const clean = base.replace(/[^\w\u4e00-\u9fa5.-]+/g, '-').replace(/^-+|-+$/g, '') || 'media';
  let candidate = `${clean}.${ext}`;
  let i = 2;
  for (;;) {
    try {
      statSync(`${dir}/${candidate}`);
      candidate = `${clean}-${i}.${ext}`;
      i += 1;
    } catch {
      return candidate;
    }
  }
}