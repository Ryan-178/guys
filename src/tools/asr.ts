import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Tool, ToolContext } from '../types.js';
import { argString } from './registry.js';
import { FsGuard } from '../kernel/fsguard.js';
import type { LocalAsr } from '../voice/local-asr.js';
import type { Asr } from '../voice/asr.js';

/**
 * 离线语音转写工具。
 *
 * `asr.status` 会把「本地 FunASR 能不能用、缺什么、怎么装」一次说清；
 * `asr.transcribe` 只吃文件路径（对长音频友好），产出 srt/纯文本，音频不出本机。
 */
export interface AsrToolsOptions {
  local: () => LocalAsr | undefined;
  cloud: () => Asr;
}

export function createAsrTools(opts: AsrToolsOptions): Tool[] {
  const status: Tool = {
    risk: 'low',
    schema: {
      name: 'asr.status',
      description: '看语音转写链路状态：本地 FunASR 是否装好（模型/设备/线程）、云端 ASR 是否配置。装之前先看它。',
      parameters: { type: 'object', properties: {} },
    },
    async run(_args, _ctx) {
      const local = opts.local();
      const cloud = opts.cloud().status();
      const localStatus = local ? await local.status() : { available: false, engine: 'none' as const, note: '未初始化（GUYS_ASR_LOCAL=0）', python: '-', model: '-', device: '-', ffmpeg: false, install: 'pip install -U "funasr==1.2.6" modelscope torch torchaudio' };
      const lines = [
        `本地：${localStatus.available ? '可用' : '不可用'} · engine=${localStatus.engine} · python=${localStatus.python} · model=${localStatus.model} · device=${localStatus.device}${localStatus.version ? ` · ${localStatus.engine === 'gguf' ? 'llama.cpp' : `funasr ${localStatus.version}`}` : ''}`,
        `说明：${localStatus.note}`,
        `云端：${cloud.available ? `${cloud.provider}/${cloud.model}` : `不可用（${cloud.reason ?? '未配置'}）`}`,
      ];
      if (!localStatus.available) lines.push(`安装：${localStatus.install}`);
      return { ok: true, output: lines.join('\n'), data: { local: localStatus, cloud } };
    },
  };

  const transcribe: Tool = {
    risk: 'medium',
    schema: {
      name: 'asr.transcribe',
      description:
        '用本地 FunASR 转写一个音视频文件（离线，不上传），输出纯文本与 SRT 字幕。适合长录音、访谈、口播。' +
        '要挂到剪辑工程用 edit.caption；这里只落文件。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '音视频路径（相对工作区或绝对路径）' },
          srt: { type: 'string', description: 'SRT 输出路径，默认 subs/<文件名>.srt' },
          text: { type: 'string', description: '纯文本输出路径，默认 subs/<文件名>.txt' },
          preview: { type: 'number', description: '返回前几行文字，默认 5' },
        },
        required: ['file'],
      },
    },
    async run(args, ctx) {
      const raw = argString(args, 'file').trim();
      if (!raw) return { ok: false, output: '错误：file 不能为空。' };
      const abs = isAbsolute(raw) ? raw : resolve(ctx.workspace, raw);
      new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile }).assert(abs, 'read');
      if (!existsSync(abs)) return { ok: false, output: `文件不存在：${raw}` };
      const local = opts.local();
      if (!local) return { ok: false, output: '本地 ASR 未启用（GUYS_ASR_LOCAL=0 或不在支持的平台）。' };
      ctx.report('本地转写中…');
      let result;
      try {
        result = await local.transcribe(abs, { signal: ctx.signal, onProgress: (l) => ctx.report(l) });
      } catch (err) {
        return { ok: false, output: `转写失败：${(err as Error).message}` };
      }
      const stem = raw.replace(/\.[^.\\/]+$/, '').split(/[\\/]/).pop() ?? 'audio';
      const srtRel = argString(args, 'srt', '').trim() || `subs/${stem}.srt`;
      const txtRel = argString(args, 'text', '').trim() || `subs/${stem}.txt`;
      const guard = new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
      const out: string[] = [];
      try {
        for (const [rel, body] of [
          [srtRel, result.srt],
          [txtRel, result.text],
        ] as const) {
          const target = isAbsolute(rel) ? rel : resolve(ctx.workspace, rel);
          guard.assert(target, 'write');
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, body, 'utf8');
          out.push(relative(ctx.workspace, target));
        }
      } catch (err) {
        return { ok: false, output: `转写成功但写文件失败：${(err as Error).message}` };
      }
      const n = Math.max(1, Math.min(20, Number(args.preview ?? 5) || 5));
      const head = result.segments.slice(0, n).map((s) => `${(s.startMs / 1000).toFixed(2)}–${(s.endMs / 1000).toFixed(2)}s ${s.text}`).join('\n');
      return {
        ok: true,
        output: `${result.segments.length} 句 · ${result.audioSeconds.toFixed(2)}s 音频 · ${result.elapsed}s 耗时（FunASR/${result.model}）\n${out.join('\n')}\n${head}`,
        data: { srt: out[0], text: out[1], segments: result.segments.length, transcript: result.text },
      };
    },
  };

  return [status, transcribe];
}