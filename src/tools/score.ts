import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Tool, ToolContext } from '../types.js';
import { argNumber, argString } from './registry.js';
import { FsGuard } from '../kernel/fsguard.js';
import { ScoreError, extractAbcFromText, parseAbc, scoreSummary, scoreToMidi, scoreToWav } from '../kernel/score.js';

/**
 * media.score —— 把文本模型写出来的 ABC 记谱「录」成音乐：
 *   ABC 文本 →（解析/校验）→ 标准 MIDI（.mid）+ 本地合成的 WAV（.wav）。
 *
 * 完全离线、零第三方依赖：不依赖音乐 API Key，也不依赖 ffmpeg——单文件 exe 里也能直接用。
 * 输出的 WAV 可以直接喂给 media.mux 当配乐，.mid 可以丢进任何 DAW / 剪辑软件改。
 */

function baseOut(ctx: ToolContext, raw: string, slug: string): { ok: true; absBase: string; relBase: string } | { ok: false; output: string } {
  try {
    let target = raw.trim();
    if (!target) target = `media/${slug}`;
    // 允许用户传 media/bgm.mp3 这种——剥掉扩展名，统一产出 .mid / .wav
    target = target.replace(/\.(mp3|wav|mid|midi)$/i, '');
    const absBase = isAbsolute(target) ? target : resolve(ctx.workspace, target);
    const guard = new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
    guard.assert(`${absBase}.wav`, 'write');
    guard.assert(`${absBase}.mid`, 'write');
    mkdirSync(dirname(absBase), { recursive: true });
    return { ok: true, absBase, relBase: relative(ctx.workspace, absBase) };
  } catch (err) {
    return { ok: false, output: `错误：${(err as Error).message}` };
  }
}

function slugOf(title: string): string {
  const ascii = title.replace(/[^\w\s-]/g, ' ').trim().split(/\s+/).slice(0, 4).join('-').toLowerCase();
  return `bgm-${ascii || Date.now().toString(36)}`.slice(0, 48);
}

export const scoreTool: Tool = {
  risk: 'low',
  schema: {
    name: 'media.score',
    description:
      '把一段 ABC 记谱「录」成音乐：解析校验 → 导出标准 MIDI（.mid）→ 用内置合成器离线渲染成 WAV（.wav）。' +
      '不需要任何 API Key，也不依赖 ffmpeg；配乐（BGM）优先用它：文本模型直接写 ABC，比让音乐模型猜更可控、可改、可复用。' +
      'ABC 常用子集：头部 X/T/M(4/4)/L(1/8)/Q(1/4=96)/K(C|Am)/V(声部，可带 program=0..127 选 GM 音色)；' +
      '音符 A-G/a-g（大写第 4 八度，小写第 5 八度），^ ^^ _ __ = 升降，\' , 移八度，时值 2 / /2 / 3/2 与附点；' +
      '和弦 [CEG]；休止 z；连音线 -；小节线 | 只作分隔。多声部写法：V:melody program=0 → 旋律行；V:bass program=33 → 低音行。' +
      '生成的 WAV 可直接传给 media.mux 当配乐。',
  parameters: {
    type: 'object',
    properties: {
      abc: { type: 'string', description: 'ABC 记谱全文（从 X:/T:/M:/L:/Q:/K: 开始）' },
      file: { type: 'string', description: '或者：工作区里已写好的 .abc 文件路径（相对工作区）' },
      out: { type: 'string', description: '输出基名（相对工作区，不带扩展名），默认 media/bgm-<标题>' },
      reverb: { type: 'number', description: '混响湿度 0~1，默认 0.18；0 = 干声' },
    },
  },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext) {
    let abc = argString(args, 'abc');
    const file = argString(args, 'file').trim();
    if (!abc.trim() && file) {
      try {
        const abs = isAbsolute(file) ? file : resolve(ctx.workspace, file);
        new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile }).assert(abs, 'read');
        if (!existsSync(abs)) return { ok: false, output: `错误：找不到乐谱文件 ${file}` };
        abc = readFileSync(abs, 'utf8');
      } catch (err) {
        return { ok: false, output: `错误：${(err as Error).message}` };
      }
    }
    if (!abc.trim()) return { ok: false, output: '错误：需要 abc 文本或 file 路径其中之一。' };

    let score;
    try {
      score = parseAbc(extractAbcFromText(abc));
    } catch (err) {
      const msg = err instanceof ScoreError ? err.message : (err as Error).message;
      return { ok: false, output: `错误：ABC 乐谱解析失败：${msg}` };
    }
    if (!score.voices.some((v) => v.notes.length > 0)) {
      return { ok: false, output: '错误：乐谱里没有可发声的音符（只有休止或为空）。' };
    }

    const out = baseOut(ctx, argString(args, 'out'), slugOf(score.title));
    if (!out.ok) return { ok: false, output: out.output };

    try {
      const midi = scoreToMidi(score);
      const wav = scoreToWav(score, { reverb: argNumber(args, 'reverb', 0.18) });
      writeFileSync(`${out.absBase}.mid`, midi);
      writeFileSync(`${out.absBase}.wav`, wav);
      const sum = scoreSummary(score);
      const kinds = score.voices.map((v) => `${v.name}(GM ${v.program})`).join('、');
      return {
        ok: true,
        output:
          `乐谱已录制：${out.relBase}.wav（${(wav.length / 1024 / 1024).toFixed(2)} MB）+ ${out.relBase}.mid（${(midi.length / 1024).toFixed(1)} KB）。` +
          `《${sum.title}》 ${sum.meter} ${sum.key}，${sum.tempo} BPM，约 ${sum.durationSec}s，` +
          `${sum.voices} 个声部（${kinds}），共 ${sum.notes} 个音符。` +
          `\n提示：WAV 可直接作为 media.mux 的 music 参数；MIDI 可在任意 DAW 里改音色后重录。`,
        data: { wav: `${out.relBase}.wav`, mid: `${out.relBase}.mid`, ...sum },
      };
    } catch (err) {
      return { ok: false, output: `错误：合成失败：${(err as Error).message}` };
    }
  },
};