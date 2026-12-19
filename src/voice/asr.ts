import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AsrProvider } from '../types.js';
import type { LocalAsr } from './local-asr.js';

export interface AsrConfig {
  provider: AsrProvider;
  key?: string;
  baseUrl?: string;
  model: string;
  /** 本地 FunASR 是否启用（GUYS_ASR_LOCAL=0 可关） */
  localEnabled?: boolean;
}

export interface AsrStatus {
  available: boolean;
  provider: AsrProvider;
  model: string;
  /** 单次上传上限，前端据此提前拦 */
  maxBytes: number;
  /** 单段最长秒数；不同后端差很多，前端据此自动停止录音 */
  maxSeconds: number;
  /** 该后端接受的容器格式，说明用 */
  formats: string[];
  reason?: string;
}

/** OpenAI 兼容端点的通用上限 */
export const ASR_MAX_BYTES = 20 * 1024 * 1024;

/** DeepSeek /v1/tools/asr：8 MiB、120 秒、只收 16 位 PCM WAV 或 Ogg Opus */
export const DEEPSEEK_MAX_BYTES = 8 * 1024 * 1024;
export const DEEPSEEK_MAX_SECONDS = 120;

const TIMEOUT_MS = 60_000;
/** 120 秒音频的识别可能超过 1 分钟，DeepSeek 单独放宽 */
const DEEPSEEK_TIMEOUT_MS = 180_000;

/** 各家接受的容器格式。DeepSeek 只认 wav / ogg，其它格式必须在服务端转码。 */
const MIME_EXT: Record<string, string> = {
  'audio/webm': 'webm',
  'video/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/oga': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
};

const DEEPSEEK_ACCEPTED = ['audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/oga'];

/**
 * 语音转写。
 *
 * 三条路，按配置走：
 * 1. DeepSeek `/v1/tools/asr`：只收 16 位 PCM WAV 或 Ogg Opus，≤8 MiB、≤120s。
 *    浏览器 MediaRecorder 一般出 WebM/Opus，所以这里用 ffmpeg 转成 Ogg Opus 再发；
 *    ffmpeg 不可用就如实报错（能退 OpenAI 就退，不能就让前端用浏览器识别）。
 * 2. OpenAI 兼容 `/audio/transcriptions`：whisper、SiliconFlow 等。
 * 3. 都不可用 → 前端退回浏览器自带 SpeechRecognition。
 */
export class Asr {
  constructor(
    private readonly cfg: () => AsrConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    /** 本地 FunASR：给了就支持 provider='local'（离线、不上传音频） */
    private readonly local?: () => LocalAsr | undefined,
  ) {}

  status(): AsrStatus {
    const c = this.cfg();
    const limits =
      c.provider === 'deepseek'
        ? { maxBytes: DEEPSEEK_MAX_BYTES, maxSeconds: DEEPSEEK_MAX_SECONDS, formats: ['wav', 'ogg'] }
        : c.provider === 'local'
          ? { maxBytes: 200 * 1024 * 1024, maxSeconds: 4 * 3600, formats: ['wav', 'ogg', 'webm', 'm4a', 'mp3', 'mp4', 'flac'] }
          : { maxBytes: ASR_MAX_BYTES, maxSeconds: 600, formats: ['webm', 'ogg', 'wav', 'm4a', 'mp3'] };

    if (c.provider === 'local') {
      return {
        available: c.localEnabled !== false,
        provider: 'local',
        model: c.model,
        ...limits,
        reason: c.localEnabled === false ? 'GUYS_ASR_LOCAL=0：本地转写已关闭' : undefined,
      };
    }
    if (c.provider === 'mock') {
      return { available: true, provider: 'mock', model: c.model, ...limits };
    }
    if ((c.provider === 'openai' || c.provider === 'deepseek') && c.key) {
      return { available: true, provider: c.provider, model: c.model, ...limits };
    }
    return {
      available: false,
      provider: c.provider,
      model: c.model,
      ...limits,
      reason: '未配置语音转写 Key，使用浏览器自带识别',
    };
  }

  /** 语音链路自检：Key 有没有、ffmpeg 能不能转码、端点限多久 */
  async diagnose(): Promise<{
    status: AsrStatus;
    checks: Array<{ id: string; ok: boolean; detail: string }>;
  }> {
    const status = this.status();
    const [ffmpeg, ffprobe] = await Promise.all([hasBinary('ffmpeg'), hasBinary('ffprobe')]);
    const needsTranscode = status.provider === 'deepseek';
    return {
      status,
      checks: [
        {
          id: 'key',
          ok: status.available,
          detail: status.available ? `${status.provider} 已就绪` : (status.reason ?? '未配置 Key'),
        },
        {
          id: 'transcode',
          ok: !needsTranscode || ffmpeg,
          detail: !needsTranscode
            ? '当前端点接受浏览器录音格式，不强制转码'
            : ffmpeg
              ? 'ffmpeg 可用，WebM/M4A 会转成 Ogg Opus'
              : '缺少 ffmpeg：DeepSeek 只收 WAV/Ogg，浏览器 WebM 会转写失败',
        },
        {
          id: 'duration',
          ok: true,
          detail: ffprobe
            ? `上传前用 ffprobe 预检时长；上限 ${status.maxSeconds} 秒`
            : `没有 ffprobe，无法提前量时长，仍由服务端 ${status.maxSeconds} 秒限制兜底`,
        },
      ],
    };
  }

  async transcribe(
    audio: Buffer,
    mime: string,
    opts: { lang?: string } = {},
  ): Promise<{ text: string; provider: AsrProvider; model: string }> {
    const c = this.cfg();
    if (!audio.byteLength) throw new Error('音频是空的');

    const mimeBase = (mime || 'audio/webm').split(';')[0]!.trim().toLowerCase();
    if (!MIME_EXT[mimeBase]) throw new Error(`不支持的音频格式：${mimeBase}`);

    if (c.provider === 'local') {
      const engine = this.local?.();
      if (!engine) throw new Error('本地 ASR 未初始化');
      const file = join(tmpdir(), `guys-asr-${randomUUID()}.${MIME_EXT[mimeBase]}`);
      try {
        writeFileSync(file, audio);
        const result = await engine.transcribe(file);
        return { text: result.text, provider: 'local', model: `funasr:${result.model}` };
      } finally {
        try {
          rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
      }
    }

    const hardLimit = c.provider === 'deepseek' ? DEEPSEEK_MAX_BYTES : ASR_MAX_BYTES;
    if (audio.byteLength > hardLimit) {
      throw new Error(`音频超过 ${Math.round(hardLimit / 1024 / 1024)}MB（${c.provider} 的上限）`);
    }

    // 先量时长再上传：120 秒的硬限制如果等 API 报错，用户已经等了一次完整上传
    const maxSeconds = c.provider === 'deepseek' ? DEEPSEEK_MAX_SECONDS : 600;
    const durationMs = await probeDurationMs(audio, mimeBase);
    if (durationMs !== undefined && durationMs > maxSeconds * 1000) {
      throw new Error(
        `音频 ${(durationMs / 1000).toFixed(1)} 秒，超过 ${maxSeconds} 秒上限（${c.provider}）；请分段录制`,
      );
    }

    if (c.provider === 'mock') {
      const text = process.env.GUYS_ASR_MOCK_TEXT ?? '这是语音输入的模拟转写结果。';
      return { text, provider: 'mock', model: c.model };
    }
    if (c.provider !== 'openai' && c.provider !== 'deepseek') throw new Error('未配置语音转写服务');
    if (!c.key) throw new Error('未配置语音转写服务');

    const attempts = candidates(c);
    const errors: string[] = [];

    for (const attempt of attempts) {
      const text = await this.callOnce(attempt, audio, mimeBase, opts, errors);
      if (text !== undefined) {
        return { text: cleanTranscript(text), provider: attempt.provider, model: c.model };
      }
    }

    // 全部失败：把每一步的真实原因串起来，既不泄露 Key，也不假装成功
    throw new Error(`转写失败：${errors.join('；') || '没有可用的转写端点'}`);
  }

  /**
   * 单个端点的一次尝试。
   * 返回 undefined 表示「这个端点这次用不了」（格式不支持、404/405），值得换下一条；
   * 其它错误直接抛，避免把 401 这种真问题吞成「换了家也一样」。
   */
  private async callOnce(
    attempt: Attempt,
    audio: Buffer,
    mimeBase: string,
    opts: { lang?: string },
    errors: string[],
  ): Promise<string | undefined> {
    if (attempt.provider === 'deepseek') {
      return this.callDeepSeek(attempt, audio, mimeBase, errors);
    }
    return this.callOpenAICompatible(attempt, audio, mimeBase, opts, errors);
  }

  /** DeepSeek：multipart 里只有 file，没有 model / language（语种自动识别） */
  private async callDeepSeek(
    attempt: Attempt,
    audio: Buffer,
    mimeBase: string,
    errors: string[],
  ): Promise<string | undefined> {
    let payload = audio;
    let ext = MIME_EXT[mimeBase] ?? 'wav';

    if (!DEEPSEEK_ACCEPTED.includes(mimeBase)) {
      try {
        payload = await toOggOpus(audio);
        ext = 'ogg';
      } catch (err) {
        errors.push(`deepseek 需要 Ogg Opus / PCM WAV，转码失败：${(err as Error).message}`);
        return undefined;
      }
    }

    if (payload.byteLength > DEEPSEEK_MAX_BYTES) {
      errors.push(`deepseek 转码后仍超过 8MB（${Math.round(payload.byteLength / 1024)}KB）`);
      return undefined;
    }

    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(payload)], { type: ext === 'ogg' ? 'audio/ogg' : 'audio/wav' }), `audio.${ext}`);

    let res: Response;
    try {
      res = await this.fetchImpl(`${attempt.base}/tools/asr`, {
        method: 'POST',
        headers: { authorization: `Bearer ${attempt.key}` },
        body: form,
        signal: AbortSignal.timeout(DEEPSEEK_TIMEOUT_MS),
      });
    } catch (err) {
      errors.push(`deepseek 网络错误：${(err as Error).message}`);
      return undefined;
    }

    if (res.status === 404 || res.status === 405) {
      errors.push(`deepseek 未开放 /v1/tools/asr（HTTP ${res.status}）`);
      return undefined;
    }
    if (!res.ok) throw new Error(`deepseek 转写失败：${deepseekError(res.status)}`);

    const data = (await res.json()) as { text?: string; duration_ms?: number };
    const text = (data.text ?? '').trim();
    if (!text) {
      errors.push('deepseek 返回了空文本');
      return undefined;
    }
    return text;
  }

  /** OpenAI 兼容：model + 可选 language */
  private async callOpenAICompatible(
    attempt: Attempt,
    audio: Buffer,
    mimeBase: string,
    opts: { lang?: string },
    errors: string[],
  ): Promise<string | undefined> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: mimeBase }), `audio.${MIME_EXT[mimeBase]}`);
    form.append('model', this.cfg().model);
    if (opts.lang) form.append('language', opts.lang.split('-')[0]!);

    let res: Response;
    try {
      res = await this.fetchImpl(`${attempt.base}/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${attempt.key}` },
        body: form,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      errors.push(`${attempt.provider} 网络错误：${(err as Error).message}`);
      return undefined;
    }

    if (res.status === 404 || res.status === 405) {
      errors.push(`${attempt.provider} 未开放 /audio/transcriptions（HTTP ${res.status}）`);
      return undefined;
    }

    if (!res.ok) {
      // 只回报状态码和一小段正文，绝不把 Key 带进错误信息
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`${attempt.provider} 转写失败 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
    }

    const data = (await res.json()) as { text?: string };
    const text = (data.text ?? '').trim();
    if (!text) {
      errors.push(`${attempt.provider} 返回了空文本`);
      return undefined;
    }
    return text;
  }
}

interface Attempt {
  provider: AsrProvider;
  key: string;
  base: string;
}

/**
 * 端点候选：先用户指定的那家，再退到备选。
 * - deepseek → 失败且手上有 OPENAI_API_KEY 时，再试一次 OpenAI 官方；
 * - openai   → 不自动改投别家，避免把音频发到用户没同意的服务商。
 */
function candidates(c: AsrConfig): Attempt[] {
  const base = (
    c.baseUrl ?? (c.provider === 'deepseek' ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1')
  ).replace(/\/+$/, '');
  const list: Attempt[] = [{ provider: c.provider, key: c.key ?? '', base }];
  if (c.provider === 'deepseek') {
    const openai = process.env.OPENAI_API_KEY;
    if (openai) list.push({ provider: 'openai', key: openai, base: 'https://api.openai.com/v1' });
  }
  return list.filter((a) => a.key);
}

/** DeepSeek 的错误码有明确含义，直接翻成人话 */
function deepseekError(status: number): string {
  switch (status) {
    case 400:
      return 'HTTP 400：音频不是 16 位 PCM WAV 或 Ogg Opus（或缺少 file 字段）';
    case 401:
      return 'HTTP 401：API Key 无效';
    case 402:
      return 'HTTP 402：余额不足';
    case 408:
      return 'HTTP 408：上传未在 10 分钟内完成';
    case 413:
      return 'HTTP 413：文件大于 8 MiB';
    case 429:
      return 'HTTP 429：并发请求数超过上限，稍后重试';
    case 503:
      return 'HTTP 503：服务繁忙，稍后重试';
    case 504:
      return 'HTTP 504：识别超时';
    default:
      return `HTTP ${status}`;
  }
}

function hasBinary(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn(name, ['-version'], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve(false);
    }, 2_000);
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

function cleanTranscript(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim().slice(0, 40_000);
}

/** 16 位 PCM WAV 可以直接从头部算时长，不必起 ffprobe */
function wavDurationMs(buf: Buffer): number | undefined {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return;
  let offset = 12;
  let byteRate = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 16 <= buf.length) {
      byteRate = buf.readUInt32LE(offset + 16);
    }
    if (id === 'data') {
      if (!byteRate || size === 0) return;
      return Math.round((Math.min(size, buf.length - offset - 8) / byteRate) * 1000);
    }
    offset += 8 + size + (size % 2);
  }
  return;
}

/** 时长探测失败不阻塞转写：交给上游 API 的硬限制兜底 */
async function probeDurationMs(audio: Buffer, mime: string): Promise<number | undefined> {
  if (mime.includes('wav')) {
    return wavDurationMs(audio);
  }
  if (!/webm|ogg|m4a|mp4|mpeg|mp3/.test(mime)) return undefined;
  return new Promise<number | undefined>((resolve) => {
    const proc = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1',
      'pipe:0',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve(undefined);
    }, 5_000);
    proc.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    proc.on('error', () => { clearTimeout(timer); resolve(undefined); });
    proc.on('close', () => {
      clearTimeout(timer);
      const seconds = Number(out.trim());
      resolve(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined);
    });
    proc.stdin.end(audio);
  });
}

/**
 * 用 ffmpeg 把任意录音转成单声道 16 kHz Ogg Opus。
 * 16k/32kbps 对语音足够，120 秒约 0.5 MB，稳稳在 8 MiB 以内。
 *
 * 没有 ffmpeg 时不假装成功：抛错让上层记录，能退 OpenAI 就退。
 */
export async function toOggOpus(audio: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-f',
        'ogg',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const chunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('ffmpeg 转码超时'));
    }, 30_000);

    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg 不可用：${err.message}`));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg 转码失败（exit ${code}）：${stderr.slice(0, 200)}`));
    });

    proc.stdin.end(audio);
  });
}
