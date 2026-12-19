import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Tool, ToolContext } from '../types.js';
import { argNumber, argString } from './registry.js';
import { FsGuard } from '../kernel/fsguard.js';
import { ffmpegInfo, generateMusic, createVideoTask, waitVideoTask, MediaError, uniqueFile, type MediaConfig } from '../kernel/media.js';

/**
 * 媒体创作工具：media.video / media.music / media.mux。
 *
 * 分工：
 * - media.video  调视频模型（MiniMax）生成一个镜头，落成 mp4；
 * - media.music  调音乐模型（MiniMax / StepFun）生成配乐或歌曲，落成 mp3/wav；
 * - media.mux    用开源的 ffmpeg 把若干镜头拼成一条成片，铺配乐、压字幕。
 *
 * 配乐多样性靠的是「每次按镜头内容单独写风格描述」+ 可选两家模型互补，
 * 而不是给每条视频套同一个默认 BGM —— 这正是一句话成片工具最被诟病的地方。
 */

export interface MediaToolsOptions {
  config: () => MediaConfig;
}

function relOut(ctx: ToolContext, raw: string, fallbackBase: string, ext: string): { abs: string; rel: string } {
  let target = raw.trim();
  if (!target) target = `media/${uniqueFile(resolve(ctx.workspace, 'media'), fallbackBase, ext)}`;
  const abs = isAbsolute(target) ? target : resolve(ctx.workspace, target);
  const guard = new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
  guard.assert(abs, 'write');
  mkdirSync(dirname(abs), { recursive: true });
  return { abs, rel: relative(ctx.workspace, abs) };
}

function slugFromPrompt(prompt: string, prefix: string): string {
  const ascii = prompt.replace(/[^\w\s-]/g, ' ').trim().split(/\s+/).slice(0, 4).join('-').toLowerCase();
  return `${prefix}-${ascii || Date.now().toString(36)}`.slice(0, 48);
}

function safeOut(ctx: ToolContext, raw: string, base: string, ext: string): { ok: true; abs: string; rel: string } | { ok: false; output: string } {
  try {
    return { ok: true, ...relOut(ctx, raw, base, ext) };
  } catch (err) {
    return { ok: false, output: `错误：${(err as Error).message}` };
  }
}

export function createMediaTools(opts: MediaToolsOptions): Tool[] {
  const videoTool: Tool = {
    risk: 'medium',
    schema: {
      name: 'media.video',
      description:
        '用视频模型（MiniMax：H3 系列 / Hailuo / T2V / I2V）把一段文字描述生成一个视频镜头，下载到工作区。' +
        '耗时通常 1~3 分钟（工具内轮询直到完成或超时）。做「一句话成片」时：先拆镜头，每个镜头单独调用一次，' +
        '所有镜头共用同一段风格锚点（画面风格、色调、画质词），保证剪在一起像同一支片子。' +
        '需要 MINIMAX_API_KEY。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '这一镜的画面描述（主体 + 动作 + 景别 + 运镜 + 光线 + 风格）。H3 可写 2000 字内的中文。' },
          out: { type: 'string', description: '输出文件路径（相对工作区），默认 media/<自动命名>.mp4' },
          duration: { type: 'number', description: '时长秒数：H3 常用 5 或 10；老模型 6 或 10' },
          ratio: { type: 'string', description: '画幅比例，如 16:9 / 9:16 / 1:1（仅 H3 系列支持）' },
          resolution: { type: 'string', description: '分辨率，如 768P / 1080P / 2K' },
          model: { type: 'string', description: '视频模型 ID，默认取服务配置（MiniMax-H3）' },
          firstFrame: { type: 'string', description: '首帧图片 URL（图生视频，可选）' },
          timeoutSec: { type: 'number', description: '最长等待秒数，默认取服务配置（900）' },
        },
        required: ['prompt'],
      },
    },
    async run(args, ctx) {
      const prompt = argString(args, 'prompt').trim();
      if (!prompt) return { ok: false, output: '错误：prompt 不能为空。' };
      const cfg = opts.config();
      const outOrErr = safeOut(ctx, argString(args, 'out'), slugFromPrompt(prompt, 'shot'), 'mp4');
      if (!outOrErr.ok) return { ok: false, output: outOrErr.output };
      const out = outOrErr;
      ctx.report(`提交视频任务（${argString(args, 'model') || cfg.minimaxVideoModel}）…`);
      try {
        const { taskId, api } = await createVideoTask(
          cfg,
          {
            prompt,
            model: argString(args, 'model') || undefined,
            duration: args.duration !== undefined ? argNumber(args, 'duration', 5) : undefined,
            ratio: argString(args, 'ratio') || undefined,
            resolution: argString(args, 'resolution') || undefined,
            imageUrl: argString(args, 'firstFrame') || undefined,
          },
          ctx.signal,
        );
        ctx.report(`视频任务已提交（task_id=${taskId}），等待生成…`);
        let lastReport = 0;
        const timeoutSec = argNumber(args, 'timeoutSec', cfg.pollTimeoutMs / 1000);
        const { url, elapsedMs } = await waitVideoTask(cfg, taskId, api, {
          signal: ctx.signal,
          timeoutMs: Math.max(10, timeoutSec) * 1000,
          intervalMs: api === 'v2' ? cfg.pollIntervalMs : Math.max(2000, cfg.pollIntervalMs),
          onTick: (st, elapsed) => {
            if (elapsed - lastReport >= 20_000) {
              lastReport = elapsed;
              ctx.report(`视频生成中：${st.status}（已等 ${Math.round(elapsed / 1000)}s）`);
            }
          },
        });
        const res = await fetch(url, { signal: ctx.signal });
        if (!res.ok) throw new MediaError(`下载生成的视频失败：HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        writeFileSync(out.abs, buf);
        return {
          ok: true,
          output:
            `视频已生成：${out.rel}（${(buf.length / 1024 / 1024).toFixed(1)} MB，` +
            `${Math.round(elapsedMs / 1000)}s，模型 ${argString(args, 'model') || cfg.minimaxVideoModel}，task_id=${taskId}）`,
          data: { file: out.rel, bytes: buf.length, taskId, elapsedMs, model: argString(args, 'model') || cfg.minimaxVideoModel },
        };
      } catch (err) {
        return { ok: false, output: `错误：视频生成失败：${(err as Error).message}` };
      }
    },
  };

  const musicTool: Tool = {
    risk: 'medium',
    schema: {
      name: 'media.music',
      description:
        '用音乐模型生成配乐或歌曲并下载到工作区。支持两家：MiniMax（/v1/music_generation）与 StepFun（StepAudio 3 Music，异步）。' +
        '给视频配乐时：instrumental=true 生成纯器乐；prompt 要写清「曲风、情绪、乐器、速度、场景」，' +
        '并且**按每个视频的内容单独写**——不要几条片子共用一段描述，那是配乐单调的根源。' +
        '需要 MINIMAX_API_KEY 或 STEP_API_KEY（provider 留空自动选可用的）。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '风格描述：曲风、情绪、乐器、节奏、场景（如「温暖木质吉他 + 轻快拨弦，晨间咖啡馆，90 BPM」）' },
          instrumental: { type: 'boolean', description: '是否纯器乐（视频配乐一般 true）' },
          lyrics: { type: 'string', description: '歌词（带人声的歌才需要；纯器乐不要传）。可用 [Verse] [Chorus] 等结构标签' },
          provider: { type: 'string', enum: ['minimax', 'stepfun'], description: '指定哪家模型；留空自动选' },
          model: { type: 'string', description: '模型 ID，留空用服务默认（MiniMax music-3.0 / StepFun stepaudio-3-music-preview）' },
          format: { type: 'string', enum: ['mp3', 'wav'], description: '输出格式，默认 mp3' },
          out: { type: 'string', description: '输出文件路径（相对工作区），默认 media/<自动命名>.mp3' },
        },
        required: ['prompt'],
      },
    },
    async run(args, ctx) {
      const prompt = argString(args, 'prompt').trim();
      if (!prompt) return { ok: false, output: '错误：prompt 不能为空。' };
      const cfg = opts.config();
      const format = argString(args, 'format') === 'wav' ? 'wav' : 'mp3';
      const outOrErr = safeOut(ctx, argString(args, 'out'), slugFromPrompt(prompt, 'bgm'), format);
      if (!outOrErr.ok) return { ok: false, output: outOrErr.output };
      const out = outOrErr;
      ctx.report(`生成配乐（${argString(args, 'provider') || '自动选'}）：${prompt.slice(0, 40)}…`);
      try {
        const res = await generateMusic(cfg, {
          prompt,
          instrumental: args.instrumental === true || (args.instrumental === undefined && !argString(args, 'lyrics')),
          lyrics: argString(args, 'lyrics') || undefined,
          provider: (argString(args, 'provider') as 'minimax' | 'stepfun' | '') || undefined,
          model: argString(args, 'model') || undefined,
          format,
          signal: ctx.signal,
        });
        writeFileSync(out.abs, res.audio);
        return {
          ok: true,
          output:
            `配乐已生成：${out.rel}（${(res.audio.length / 1024).toFixed(0)} KB，${res.provider} / ${res.model}）` +
            (res.lyrics ? `\n歌词：${res.lyrics.slice(0, 200)}` : ''),
          data: { file: out.rel, bytes: res.audio.length, provider: res.provider, model: res.model },
        };
      } catch (err) {
        return { ok: false, output: `错误：配乐生成失败：${(err as Error).message}` };
      }
    },
  };

  const muxTool: Tool = {
    risk: 'medium',
    schema: {
      name: 'media.mux',
      description:
        '用开源剪辑引擎 ffmpeg 把若干段视频镜头拼成一条成片：统一分辨率/帧率 → 依次衔接 → 铺配乐（循环到片长、可调音量、自动淡出）→ 可压制字幕（srt/vtt）→ 输出 mp4。' +
        '做「一句话成片」的最后一步。也可以只传一段视频 + 配乐来换 BGM。要求本机有 ffmpeg。',
      parameters: {
        type: 'object',
        properties: {
          clips: { type: 'array', items: { type: 'string' }, description: '按顺序拼接的镜头文件路径（相对工作区）' },
          out: { type: 'string', description: '成片输出路径（相对工作区），默认 media/final.mp4' },
          music: { type: 'string', description: '配乐文件路径（相对工作区，可选）。会自动循环铺满并在结尾淡出' },
          musicVolume: { type: 'number', description: '配乐音量倍数，0~2，默认 0.8' },
          subtitles: { type: 'string', description: '字幕文件路径（.srt/.vtt/.ass，相对工作区）' },
          width: { type: 'number', description: '输出宽，默认 1280' },
          height: { type: 'number', description: '输出高，默认 720' },
          fps: { type: 'number', description: '输出帧率，默认 30' },
        },
        required: ['clips'],
      },
    },
    async run(args, ctx) {
      const ff = ffmpegInfo();
      if (!ff.ok) return { ok: false, output: '错误：未检测到 ffmpeg。请安装 ffmpeg（开源剪辑引擎）后再做拼接/混音。' };
      const rawClips = Array.isArray(args.clips) ? (args.clips as unknown[]).map((c) => String(c)).filter(Boolean) : [];
      if (!rawClips.length) return { ok: false, output: '错误：clips 至少要有 1 个文件。' };
      if (rawClips.length > 24) return { ok: false, output: '错误：一次最多拼接 24 个镜头。' };
      const guard = new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
      const absOf = (p: string) => (isAbsolute(p) ? p : resolve(ctx.workspace, p));
      const musicRel = argString(args, 'music').trim();
      const subRel = argString(args, 'subtitles').trim();

      try {
        for (const c of rawClips) {
          guard.assert(absOf(c), 'read');
          if (!existsSync(absOf(c))) return { ok: false, output: `错误：找不到镜头文件 ${c}` };
        }
        if (musicRel) {
          guard.assert(absOf(musicRel), 'read');
          if (!existsSync(absOf(musicRel))) return { ok: false, output: `错误：找不到配乐文件 ${musicRel}` };
        }
        if (subRel) {
          guard.assert(absOf(subRel), 'read');
          if (!existsSync(absOf(subRel))) return { ok: false, output: `错误：找不到字幕文件 ${subRel}` };
        }
      } catch (err) {
        return { ok: false, output: `错误：${(err as Error).message}` };
      }

      const outOrErr = safeOut(ctx, argString(args, 'out'), 'final', 'mp4');
      if (!outOrErr.ok) return { ok: false, output: outOrErr.output };
      const out = outOrErr;
      const W = Math.max(64, Math.round(argNumber(args, 'width', 1280) / 2) * 2);
      const H = Math.max(64, Math.round(argNumber(args, 'height', 720) / 2) * 2);
      const fps = Math.max(1, Math.min(120, Math.round(argNumber(args, 'fps', 30))));
      const vol = Math.max(0, Math.min(2, argNumber(args, 'musicVolume', 0.8)));
      const n = rawClips.length;

      const ffArgs: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
      for (const c of rawClips) ffArgs.push('-i', absOf(c));
      if (musicRel) ffArgs.push('-stream_loop', '-1', '-i', absOf(musicRel));

      const filters: string[] = [];
      const scaled = rawClips.map((_, i) => `[v${i}]`);
      for (let i = 0; i < n; i += 1) {
        filters.push(
          `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p[v${i}]`,
        );
      }
      filters.push(`${scaled.join('')}concat=n=${n}:v=1:a=0[vcat]`);
      let vout = 'vcat';
      if (subRel) {
        // subtitles 滤镜对路径里的 : 和 ' 敏感；用单引号包住并转义
        const subAbs = absOf(subRel).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
        filters.push(`[vcat]subtitles='${subAbs}'[vsub]`);
        vout = 'vsub';
      }
      ffArgs.push('-filter_complex', filters.join(';'), '-map', `[${vout}]`);
      if (musicRel) {
        ffArgs.push('-map', `${n}:a`, '-filter:a', `volume=${vol}`);
        ffArgs.push('-shortest', '-c:a', 'aac', '-b:a', '192k');
      }
      ffArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-movflags', '+faststart', out.abs);

      ctx.report(`ffmpeg 合成中：${n} 个镜头${musicRel ? ` + 配乐 ${musicRel}` : ''}${subRel ? ' + 字幕' : ''} → ${out.rel}`);
      const started = Date.now();
      const result = await new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolveP) => {
        const child = spawn('ffmpeg', ffArgs, { stdio: ['ignore', 'ignore', 'pipe'], cwd: ctx.workspace });
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, 10 * 60_000);
        const onAbort = () => child.kill('SIGKILL');
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
          if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          ctx.signal.removeEventListener('abort', onAbort);
          resolveP({ code, stderr, timedOut });
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          resolveP({ code: 127, stderr: err.message, timedOut: false });
        });
      });

      if (result.timedOut) return { ok: false, output: '错误：ffmpeg 合成超时（10 分钟）。' };
      if (result.code !== 0) return { ok: false, output: `错误：ffmpeg 失败（退出码 ${result.code}）：\n${result.stderr.slice(-600)}` };
      const bytes = existsSync(out.abs) ? (await import('node:fs')).statSync(out.abs).size : 0;
      return {
        ok: true,
        output: `成片已输出：${out.rel}（${(bytes / 1024 / 1024).toFixed(1)} MB，${Math.round((Date.now() - started) / 1000)}s，${n} 个镜头${musicRel ? '，带配乐' : ''}${subRel ? '，带字幕' : ''}）`,
        data: { file: out.rel, bytes, clips: rawClips, music: musicRel || undefined, subtitles: subRel || undefined, width: W, height: H, fps },
      };
    },
  };

  return [videoTool, musicTool, muxTool];
}