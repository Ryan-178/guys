/**
 * 本地 ASR（离线、CPU）——选型：阿里达摩院 FunASR。
 *
 * 为什么是 FunASR 而不是 WeNet：
 *  - 剪辑要的是「整段音频 → 带标点的句级字幕」。FunASR 的 paraformer-zh + fsmn-vad + ct-punc
 *    正好是这条流水线，中文标点、长音频切句、热词（人名/术语）都是现成的；WeNet 的强项是
 *    低延迟流式（实时对话转写），在「先有文件再出字幕」的场景里用不上，还得自己接标点模型。
 *  - FunASR 官方就有 CPU 优化的小模型（SenseVoice-Small / paraformer-zh），内存几百 MB，
 *    不需要显卡；WeNet 的流式模型要拿到同等中文标点效果，工程量大得多。
 *  结论：FunASR 做批式字幕；哪天要做「边说边出字」，再把 WeNet 作为流式引擎接进来。
 *
 * 依赖是「可选」的：没装 funasr 时 status() 会说清楚怎么装，转写会明确报错，
 * 不会悄悄退回云端把音频传出去。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSrt, parseSrt, probeMedia, type Cue } from '../kernel/editing.js';

export type LocalAsrEngine = 'gguf' | 'funasr' | 'none';

export interface LocalAsrConfig {
  /** GUYS_ASR_LOCAL=0 关掉本地引擎 */
  enabled: boolean;
  python: string;
  model: string;
  vadModel: string;
  puncModel: string;
  device: string;
  threads?: number;
  hotwords: string[];
  /** 模型/依赖缓存目录（MODELSCOPE_CACHE） */
  cacheDir?: string;
  /** GGUF（llama.cpp）运行时：有就走它，254MB 模型、无 Python、内存 ~500MB */
  ggufBin?: string;
  ggufModel?: string;
  ggufVad?: string;
  /** 首次跑要下模型，给足时间 */
  timeoutSec: number;
}

/** ModelScope 上真正的 Paraformer 仓库；`paraformer-zh` 这个别名现在会指向 SeacoParaformer，老版本 FunASR 注册不到 */
export const FUNASR_PARAformer = 'iic/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch';

export function localAsrConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LocalAsrConfig {
  const threads = Number(env.GUYS_ASR_THREADS ?? '');
  const rawModel = env.GUYS_ASR_MODEL?.trim() || FUNASR_PARAformer;
  return {
    enabled: env.GUYS_ASR_LOCAL !== '0',
    python: env.GUYS_ASR_PYTHON?.trim() || env.GUYS_PYTHON?.trim() || 'python3',
    // 兼容老配置：paraformer-zh 别名改指显式仓库，避免落到未注册的 SeacoParaformer
    model: rawModel === 'paraformer-zh' ? FUNASR_PARAformer : rawModel,
    vadModel: env.GUYS_ASR_VAD?.trim() || 'fsmn-vad',
    // 标点模型有 1.1GB 权重，默认不开：Python 后端峰值会从 ~3GB 涨到 ~6GB。
    // 需要标点就设 GUYS_ASR_PUNC=ct-punc（或自己的标点模型）。
    puncModel: env.GUYS_ASR_PUNC?.trim() || '',
    device: env.GUYS_ASR_DEVICE?.trim() || 'cpu',
    threads: Number.isFinite(threads) && threads > 0 ? Math.min(32, Math.round(threads)) : undefined,
    hotwords: (env.GUYS_ASR_HOTWORDS ?? '')
      .split(/[,，;；\n]/)
      .map((w) => w.trim())
      .filter(Boolean)
      .slice(0, 100),
    cacheDir: env.GUYS_ASR_CACHE?.trim() || undefined,
    // 空字符串=自动找 <dataDir>/asr/gguf/；显式给路径就用给的
    ggufBin: env.GUYS_ASR_GGUF_BIN?.trim() ?? '',
    ggufModel: env.GUYS_ASR_GGUF_MODEL?.trim() ?? '',
    ggufVad: env.GUYS_ASR_GGUF_VAD?.trim() ?? '',
    timeoutSec: Math.max(60, Number(env.GUYS_ASR_TIMEOUT ?? 1800) || 1800),
  };
}

export interface Segment {
  startMs: number;
  endMs: number;
  text: string;
}

export interface TranscribeResult {
  engine: LocalAsrEngine;
  model: string;
  text: string;
  segments: Segment[];
  srt: string;
  /** 音频时长（秒） */
  audioSeconds: number;
  /** 转写耗时（秒） */
  elapsed: number;
}

export interface LocalAsrStatus {
  available: boolean;
  engine: LocalAsrEngine;
  python: string;
  version?: string;
  model: string;
  device: string;
  note: string;
  ffmpeg: boolean;
  install: string;
  /** GGUF 运行时路径（有就优先用） */
  gguf?: { bin: string; model: string; vad: string };
}

/** 侧车脚本：单独进程跑 FunASR，崩了也不影响主进程；输出 JSON 到文件 */
export const SIDECAR_SOURCE = String.raw`#!/usr/bin/env python3
"""Guys local ASR sidecar (FunASR). 由宿主进程生成并调用，不需要用户手写。

策略：VAD 切句 + 逐段识别 + 逐段加标点。
不依赖 FunASR 的 sentence_timestamp（不同版本对 timestamp 字段的要求不一致，
1.2.x + 新版模型卡会直接 KeyError）。VAD 的毫秒边界就是字幕时间轴。
"""
import argparse, json, os, sys, time, traceback, wave

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--wav', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--model', default='')
    ap.add_argument('--vad', default='fsmn-vad')
    ap.add_argument('--punc', default='ct-punc')
    ap.add_argument('--device', default='cpu')
    ap.add_argument('--threads', type=int, default=0)
    ap.add_argument('--hotwords', default='')
    ap.add_argument('--check', action='store_true')
    args = ap.parse_args()

    result = {'ok': False, 'engine': 'funasr'}
    try:
        import funasr  # noqa
        result['version'] = getattr(funasr, '__version__', 'unknown')
    except Exception as exc:
        result['error'] = 'funasr_not_installed'
        result['detail'] = str(exc)
        write(args.out, result)
        return 0

    if args.check:
        try:
            import torch, numpy  # noqa
            result['ok'] = True
            result['torch'] = getattr(torch, '__version__', '?')
        except Exception as exc:
            result['error'] = 'torch_broken'
            result['detail'] = str(exc)
        write(args.out, result)
        return 0

    if args.threads > 0:
        try:
            import torch
            torch.set_num_threads(args.threads)
        except Exception:
            pass

    try:
        from funasr import AutoModel
        t0 = time.time()
        asr = AutoModel(model=args.model, device=args.device, disable_update=True)
        vad = AutoModel(model=args.vad, device=args.device, disable_update=True) if args.vad else None
        punc = AutoModel(model=args.punc, device=args.device, disable_update=True) if args.punc else None

        fs, audio = read_wav(args.wav)
        spans = []
        if vad is not None:
            try:
                vres = vad.generate(input=args.wav, max_single_segment_time=30000)
                for item in vres if isinstance(vres, list) else [vres]:
                    for pair in (item.get('value') or []):
                        if len(pair) >= 2 and pair[1] > pair[0]:
                            spans.append((int(pair[0]), int(pair[1])))
            except Exception:
                spans = []
        if not spans:
            spans = [(0, int(len(audio) * 1000 / fs))]

        hotword = args.hotwords.strip() or None
        segments = []
        for st, ed in spans:
            # VAD 边界偶尔咬掉字头/字尾，前后各留 150ms
            a = max(0, int((st - 150) * fs / 1000))
            b = min(len(audio), int((ed + 150) * fs / 1000))
            if b - a < int(fs * 0.05):
                continue
            res = asr.generate(input=audio[a:b], fs=fs, batch_size_s=300, hotword=hotword)
            text = ''
            for item in res if isinstance(res, list) else [res]:
                text += (item.get('text') or '')
            text = text.strip()
            if not text:
                continue
            if punc is not None:
                try:
                    pr = punc.generate(input=text)
                    for item in pr if isinstance(pr, list) else [pr]:
                        text = (item.get('text') or text).strip()
                except Exception:
                    pass
            # 一个 VAD 段里可能有多句：按标点切开，时长按字数分摊
            pieces = split_sentences(text)
            total_chars = sum(len(p) for p in pieces) or 1
            cursor = st
            for piece in pieces:
                span = max(200, int((ed - st) * len(piece) / total_chars))
                end = min(ed, cursor + span)
                segments.append({'startMs': cursor, 'endMs': end, 'text': piece})
                cursor = end

        full = ''.join(x['text'] for x in segments)
        result.update({'ok': True, 'text': full, 'segments': segments, 'seconds': round(time.time() - t0, 2)})
    except Exception as exc:
        result['error'] = 'funasr_failed'
        result['detail'] = '%s: %s' % (type(exc).__name__, exc)
        result['traceback'] = traceback.format_exc()[-2000:]
    write(args.out, result)
    return 0

def read_wav(path):
    """读 16k 单声道 PCM wav（ffmpeg 已经统一转过），返回 float32 [-1,1]"""
    import numpy as np
    with wave.open(path, 'rb') as fh:
        fs = fh.getframerate()
        width = fh.getsampwidth()
        channels = fh.getnchannels()
        raw = fh.readframes(fh.getnframes())
    if width == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype('float32') / 32768.0
    elif width == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype('float32') / 2147483648.0
    else:
        data = np.frombuffer(raw, dtype=np.uint8).astype('float32')
        data = (data - 128.0) / 128.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    return fs, data

def split_sentences(text):
    import re
    parts = re.split(r'(?<=[。！？!?；;])', text)
    return [p.strip() for p in parts if p.strip()]

def write(path, data):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(data, fh, ensure_ascii=False)
    os.replace(tmp, path)

if __name__ == '__main__':
    sys.exit(main())
`;

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

export class LocalAsr {
  private readonly config: LocalAsrConfig;
  private readonly dataDir: string;
  /** 探测结果缓存：python 路径 + 版本 */
  private probe?: { at: number; available: boolean; version?: string; detail?: string };

  constructor(dataDir: string, config: LocalAsrConfig) {
    this.dataDir = dataDir;
    this.config = config;
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  private sidecar(): string {
    const dir = join(this.dataDir, 'asr');
    const file = join(dir, 'sidecar.py');
    const wanted = SIDECAR_SOURCE;
    try {
      if (!existsSync(file) || readFileSync(file, 'utf8') !== wanted) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, wanted, 'utf8');
      }
    } catch {
      /* 落盘失败就用临时目录 */
      const fallback = join(tmpdir(), `guys-asr-${sha(wanted)}.py`);
      if (!existsSync(fallback)) writeFileSync(fallback, wanted, 'utf8');
      return fallback;
    }
    return file;
  }

  /** 找 GGUF 运行时（llama.cpp 版 FunASR）：存在就优先用它，内存约 500MB、无 Python */
  gguf(): { bin: string; model: string; vad: string } | undefined {
    const dir = join(this.dataDir, 'asr', 'gguf');
    const exe = process.platform === 'win32' ? '.exe' : '';
    const candidates = [
      this.config.ggufBin || join(dir, `llama-funasr-sensevoice${exe}`),
      this.config.ggufBin || join(dir, `llama-funasr-paraformer${exe}`),
    ].filter(Boolean);
    const bin = candidates.find((f) => existsSync(f));
    const model =
      this.config.ggufModel ||
      [join(dir, 'sensevoice-small-q8.gguf'), join(dir, 'paraformer-q8.gguf')].find((f) => existsSync(f));
    const vad = this.config.ggufVad || join(dir, 'fsmn-vad.gguf');
    if (!bin || !model || !existsSync(vad)) return undefined;
    return { bin, model, vad };
  }

  /** 探测 funasr 是否可用（不加载模型，只 import） */
  async detect(force = false): Promise<{ available: boolean; version?: string; detail?: string }> {
    if (!this.config.enabled) return { available: false, detail: 'GUYS_ASR_LOCAL=0' };
    if (!force && this.probe && Date.now() - this.probe.at < 5 * 60_000) {
      return { available: this.probe.available, version: this.probe.version, detail: this.probe.detail };
    }
    const out = join(tmpdir(), `guys-asr-check-${process.pid}-${Date.now()}.json`);
    // FunASR 首次 import 很重（实测 ~48s，含 numba/transformers 预编译），
    // 20s 会把它误判成「没装」；给 2 分钟，之后结果缓存 5 分钟。
    const res = await this.runPython(['--wav', '-', '--out', out, '--check'], 120_000);
    let available = false;
    let version: string | undefined;
    let detail: string | undefined = res.stderr.slice(-300) || undefined;
    try {
      const data = JSON.parse(readFileSync(out, 'utf8')) as { ok?: boolean; version?: string; detail?: string; error?: string };
      available = data.ok === true;
      version = data.version;
      detail = data.detail ?? data.error ?? detail;
    } catch {
      /* 没产出 JSON：python 都跑不起来 */
    } finally {
      try {
        rmSync(out, { force: true });
      } catch {
        /* ignore */
      }
    }
    this.probe = { at: Date.now(), available, version, detail };
    return { available, version, detail };
  }

  async status(): Promise<LocalAsrStatus> {
    const gguf = this.gguf();
    const detected = gguf ? { available: true, version: 'llamacpp', detail: undefined } : await this.detect(true);
    const engine: LocalAsrEngine = gguf ? 'gguf' : detected.available ? 'funasr' : 'none';
    return {
      available: engine !== 'none',
      engine,
      python: this.config.python,
      version: detected.version,
      model: gguf ? gguf.model.split(/[\\/]/).pop()! : this.config.model,
      device: gguf ? 'cpu (llama.cpp)' : this.config.device,
      ffmpeg: existsSync('/usr/bin/ffmpeg') || Boolean(process.env.PATH?.split(':').some((p) => existsSync(join(p, 'ffmpeg')))),
      gguf,
      note: gguf
        ? `本地 GGUF 就绪（${gguf.model.split(/[\\/]/).pop()} · llama.cpp），音频不出本机，内存约 500MB`
        : detected.available
          ? `本地 FunASR 就绪（${this.config.model} · ${this.config.device}），音频不出本机；峰值内存约 3GB`
          : `未安装 FunASR：${detected.detail ?? 'import funasr 失败'}。装：pip install -U "funasr==1.2.6" modelscope torch torchaudio；或放 GGUF 运行时到 ${join(this.dataDir, 'asr', 'gguf')}（254MB 模型、无 Python）`,
      install: 'pip install -U "funasr==1.2.6" modelscope torch torchaudio（或 GGUF：llama-funasr-sensevoice + sensevoice-small-q8.gguf + fsmn-vad.gguf）',
    };
  }

  /**
   * 转写一个媒体文件（视频/音频都行，内部先抽 16k 单声道 wav）。
   * 返回句级 segments + 现成 SRT。
   */
  async transcribe(file: string, opts: { signal?: AbortSignal; onProgress?: (line: string) => void } = {}): Promise<TranscribeResult> {
    if (!this.config.enabled) throw new Error('本地 ASR 已关闭（GUYS_ASR_LOCAL=0）');
    const gguf = this.gguf();
    if (gguf) return this.transcribeGguf(file, gguf, opts);
    const detected = await this.detect();
    if (!detected.available) {
      throw new Error(`本地 ASR 不可用：${detected.detail ?? 'unknown'}。安装：pip install -U "funasr==1.2.6" modelscope torch torchaudio`);
    }
    if (!existsSync(file)) throw new Error(`文件不存在：${file}`);
    const started = Date.now();
    const base = join(tmpdir(), `guys-asr-${process.pid}-${started}`);
    const wav = `${base}.wav`;
    const json = `${base}.json`;
    try {
      opts.onProgress?.('抽音频 16k mono');
      await this.toWav(file, wav, opts.signal);
      const probed = await probeMedia(wav).catch(() => ({ duration: 0, hasAudio: true }));
      opts.onProgress?.('FunASR 识别中（首次会下载模型）');
      const run = await this.runPython(
        [
          '--wav',
          wav,
          '--out',
          json,
          '--model',
          this.config.model,
          '--vad',
          this.config.vadModel,
          '--punc',
          this.config.puncModel,
          '--device',
          this.config.device,
          '--threads',
          String(this.config.threads ?? 0),
          '--hotwords',
          this.config.hotwords.join(' '),
        ],
        this.config.timeoutSec * 1000,
        opts.signal,
      );
      let data: { ok?: boolean; version?: string; error?: string; detail?: string; text?: string; segments?: Segment[]; seconds?: number };
      try {
        data = JSON.parse(readFileSync(json, 'utf8'));
      } catch {
        throw new Error(`FunASR 没有输出结果（退出码 ${run.code}）：${(run.stderr || run.stdout).slice(-500)}`);
      }
      if (!data.ok) throw new Error(`FunASR 失败：${data.detail ?? data.error ?? 'unknown'}`);
      const audioSeconds = Math.round((probed.duration || 0) * 1000) / 1000;
      let segments = (data.segments ?? []).filter((s) => s && s.text && s.endMs > s.startMs);
      if (!segments.length) {
        // 没有句级时间戳：按标点切句、按时长均摊，至少让字幕能看
        segments = approximateSegments(data.text ?? '', audioSeconds);
      }
      if (!this.config.puncModel) segments = applyPunctuation(segments);
      const text = (data.text ? (this.config.puncModel ? data.text.trim() : segments.map((s) => s.text).join('')) : segments.map((s) => s.text).join('')).trim();
      return {
        engine: 'funasr',
        model: this.config.model,
        text,
        segments,
        srt: buildSrt(segments),
        audioSeconds,
        elapsed: Math.round(((Date.now() - started) / 1000) * 10) / 10,
      };
    } finally {
      for (const f of [wav, json]) {
        try {
          rmSync(f, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** GGUF / llama.cpp 路径：一个静态二进制 + 两个小模型，无 Python */
  private async transcribeGguf(
    file: string,
    gguf: { bin: string; model: string; vad: string },
    opts: { signal?: AbortSignal; onProgress?: (line: string) => void },
  ): Promise<TranscribeResult> {
    if (!existsSync(file)) throw new Error(`文件不存在：${file}`);
    const started = Date.now();
    const base = join(tmpdir(), `guys-asr-gguf-${process.pid}-${started}`);
    const wav = `${base}.wav`;

    try {
      opts.onProgress?.('抽音频 16k mono');
      await this.toWav(file, wav, opts.signal);
      const probed = await probeMedia(wav).catch(() => ({ duration: 0, hasAudio: true }));
      opts.onProgress?.('llama.cpp 识别中');
      // 0.1.9 的 release 二进制没有 --srt（源码 HEAD 才有）：先试 --srt，报用法错就退回纯文本 stdout
      const baseArgs = ['-m', gguf.model, '--vad', gguf.vad, '-a', wav];
      let res = await this.spawnCapture(gguf.bin, [...baseArgs, '--srt'], this.config.timeoutSec * 1000, opts.signal);
      let raw = res.stdout;
      let srtMode = /^\s*1\r?\n\d\d:\d\d:\d\d[,.]\d\d\d --> /.test(raw);
      if (res.code !== 0 || !srtMode) {
        srtMode = false;
        res = await this.spawnCapture(gguf.bin, baseArgs, this.config.timeoutSec * 1000, opts.signal);
        raw = res.stdout;
      }
      if (res.code !== 0) throw new Error(`llama-funasr 退出码 ${res.code}：${(res.stderr || res.stdout).slice(-500)}`);
      const audioSeconds = Math.round((probed.duration || 0) * 1000) / 1000;
      let segments: Segment[] = srtMode
        ? parseSrt(raw).map((c) => ({ startMs: Math.round(c.start * 1000), endMs: Math.round(c.end * 1000), text: c.text }))
        : [];
      let text = '';
      if (!segments.length) {
        text = (res.stdout || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !/^\[|^load|^rtf|^\d+\.\d+s/.test(l))
          .join('');
        segments = approximateSegments(text, audioSeconds);
      }
      segments = applyPunctuation(segments);
      if (!text) text = segments.map((s) => s.text).join('');
      return {
        engine: 'gguf',
        model: gguf.model.split(/[\\/]/).pop() ?? 'gguf',
        text,
        segments,
        srt: buildSrt(segments),
        audioSeconds,
        elapsed: Math.round(((Date.now() - started) / 1000) * 10) / 10,
      };
    } finally {
      for (const f of [wav]) {
        try {
          rmSync(f, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  private spawnCapture(cmd: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), Math.max(5000, timeoutMs));
      const onAbort = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
        if (stdout.length > 200_000) stdout = stdout.slice(-100_000);
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
        if (stderr.length > 8000) stderr = stderr.slice(-4000);
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`启动 ${cmd} 失败：${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise({ code: code ?? -1, stdout, stderr });
      });
    });
  }

  /** 抽 16kHz 单声道 wav（FunASR 的输入约定） */
  private toWav(file: string, out: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', out], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      const onAbort = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolvePromise();
        else reject(new Error(`抽音频失败（ffmpeg ${code}）：${err.slice(-300)}`));
      });
    });
  }

  private runPython(extra: string[], timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
    const script = this.sidecar();
    return new Promise((resolvePromise, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };
      if (this.config.cacheDir) env.MODELSCOPE_CACHE = this.config.cacheDir;
      if (this.config.threads) {
        env.OMP_NUM_THREADS = String(this.config.threads);
        env.MKL_NUM_THREADS = String(this.config.threads);
      }
      const child = spawn(this.config.python, [script, ...extra], { stdio: ['ignore', 'pipe', 'pipe'], env });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), Math.max(5000, timeoutMs));
      const onAbort = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
        if (stdout.length > 8000) stdout = stdout.slice(-4000);
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
        if (stderr.length > 8000) stderr = stderr.slice(-4000);
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`启动 python 失败（${this.config.python}）：${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise({ code: code ?? -1, stdout, stderr });
      });
    });
  }
}

/** 没有句级时间戳时的兜底：按句号/问号切，按时长均摊 */
export function approximateSegments(text: string, audioSeconds: number): Segment[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const pieces = clean
    .split(/(?<=[。！？!?；;])/)
    .map((s) => s.trim())
    .filter(Boolean);
  const totalChars = pieces.reduce((n, s) => n + s.length, 0) || 1;
  const totalMs = Math.max(1000, Math.round(audioSeconds * 1000));
  let cursor = 0;
  return pieces.map((piece) => {
    const span = Math.max(300, Math.round((piece.length / totalChars) * totalMs));
    const seg = { startMs: cursor, endMs: Math.min(totalMs, cursor + span), text: piece };
    cursor = seg.endMs;
    return seg;
  });
}

/**
 * 没有标点模型时的兜底：给每句补句号，过长的句子切成两条。
 * 不假装是标点模型——只是让字幕可读，`GUYS_ASR_PUNC=ct-punc` 可恢复真标点。
 */
export function applyPunctuation(segments: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (const seg of segments) {
    const text = seg.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (/[。！？!?；;，,]$/.test(text)) {
      out.push({ ...seg, text });
      continue;
    }
    if (text.length > 28 && seg.endMs - seg.startMs > 1200) {
      const cut = Math.min(20, Math.max(10, Math.round(text.length / 2)));
      const left = text.slice(0, cut);
      const right = text.slice(cut);
      const mid = seg.startMs + Math.round((seg.endMs - seg.startMs) * (cut / text.length));
      out.push({ startMs: seg.startMs, endMs: mid, text: `${left}，` });
      out.push({ startMs: mid, endMs: seg.endMs, text: `${right}。` });
    } else {
      out.push({ ...seg, text: `${text}。` });
    }
  }
  return out;
}

export function cuesOf(result: TranscribeResult): Cue[] {
  return result.segments.map((s) => ({ start: s.startMs / 1000, end: s.endMs / 1000, text: s.text }));
}