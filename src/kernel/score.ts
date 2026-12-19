/**
 * 本地作曲链路：ABC 记谱（文本模型擅长输出的规范化乐谱文本）→ MIDI → WAV。
 *
 * 为什么走这条路：音乐模型 API 要 Key、要排队、按秒计费，而且曲风只能「描述」不能「写清楚」。
 * 让文本模型直接写 ABC 记谱 —— 它是一份规范、可校验、可版本管理的纯文本：
 *   - 解析成结构化音符后，既能导出标准 MIDI（.mid，任何 DAW / 剪辑软件都能用），
 *   - 也能用内置的纯 JS 合成器直接「录」成 WAV（无第三方依赖、离线、跨平台，单文件 exe 里也能跑）。
 *
 * 支持的是 ABC 的**常用子集**（足够写流行歌/配乐，而不是整本 ABC 2.1 规范）：
 *   头部字段：X: T: M: L: Q: K: V:
 *   音符：A-G 与 a-g（八度）、^ ^^ _ __ = 临时升降、' , 升降八度、时值（2、/、/2、3/2）、附点 .
 *   和弦：[CEG]（可带时值）、休止 z / x、小节线 | |: :| || 等（只作分隔）、连音线 -、连滑音 ( ) 与装饰 {…} !…! "…" 忽略
 *   V: 多声部（V:name program=32 可设 GM 音色号）
 */

export class ScoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScoreError';
  }
}

export interface ScoreNote {
  /** 起始拍（四分音符 = 1 拍） */
  start: number;
  /** 时长（拍） */
  dur: number;
  /** MIDI 音高（0-127） */
  pitch: number;
  velocity: number;
}

export interface ScoreVoice {
  name: string;
  /** GM 音色号 0-127（默认 0 钢琴） */
  program: number;
  notes: ScoreNote[];
}

export interface Score {
  title: string;
  /** 每分钟四分音符数 */
  tempo: number;
  meterNum: number;
  meterDen: number;
  key: string;
  voices: ScoreVoice[];
}

const LETTER_SEMITONE: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];

function parseFraction(text: string): number {
  const [a, b] = text.split('/');
  const num = Number(a || 1);
  const den = b === undefined ? (text.includes('/') ? 2 : 1) : Number(b || 2);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) throw new ScoreError(`无法解析时值「${text}」`);
  return num / den;
}

function parseMeter(raw: string): { num: number; den: number } {
  const v = raw.trim();
  if (v === 'C') return { num: 4, den: 4 };
  if (v === 'C|') return { num: 2, den: 2 };
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(v);
  if (!m) throw new ScoreError(`无法解析拍号「${raw}」`);
  return { num: Number(m[1]), den: Number(m[2]) };
}

/** 调号 → 每个字母音的默认升降（升号为正、降号为负） */
export function keySignature(key: string): { tonic: string; minor: boolean; map: Record<string, number> } {
  const m = /^([A-G])([#b]?)\s*(m|min|minor)?$/i.exec(key.trim());
  if (!m) throw new ScoreError(`无法解析调号「${key}」（示例：C、Am、G、D、F、Bb、Em）`);
  const letter = m[1]!.toUpperCase();
  const acc = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0;
  const minor = Boolean(m[3]);
  // 关系大调 → 数升降号：升号调按 C G D A E B F# 的顺序，降号调按 C F Bb Eb Ab Db Gb
  const majorKey = minor ? { A: 'C', E: 'G', B: 'D', F: 'A', 'C#': 'E', G: 'F', D: 'Bb' }[`${letter}${m[2] ?? ''}`] ?? 'C' : `${letter}${m[2] ?? ''}`;
  const sharpCount = ['C', 'G', 'D', 'A', 'E', 'B', 'F#'].indexOf(majorKey);
  const flatCount = ['C', 'F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].indexOf(majorKey);
  const map: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  if (sharpCount > 0) for (let i = 0; i < sharpCount; i += 1) map[SHARP_ORDER[i]!] = 1;
  if (flatCount > 0) for (let i = 0; i < flatCount; i += 1) map[FLAT_ORDER[i]!] = -1;
  return { tonic: letter, minor, map };
}

interface PitchSpec {
  letter: string;
  acc?: number;
  octave: number;
}

interface RawToken {
  kind: 'note' | 'rest' | 'tie';
  pitches?: PitchSpec[];
  /** 相对 L: 单位时值的倍率（含附点） */
  mult?: number;
}

/** 把 ABC 正文切成记号（去掉小节线、装饰、和弦标记、注释等） */
function tokenizeAbc(body: string): RawToken[] {
  const tokens: RawToken[] = [];
  const s = body;
  const n = s.length;
  let i = 0;

  const readDuration = (): number => {
    let mult = 1;
    let any = false;
    const start = i;
    while (i < n && /[0-9/]/.test(s[i]!)) i += 1;
    const rawDur = s.slice(start, i);
    if (rawDur) {
      any = true;
      if (/^\/+$/.test(rawDur)) mult = 1 / 2 ** rawDur.length;
      else if (rawDur.startsWith('/') && /^\d+$/.test(rawDur.slice(1))) mult = 1 / Number(rawDur.slice(1));
      else if (/^\d+\/+$/.test(rawDur)) {
        const slashes = rawDur.match(/\//g)!.length;
        mult = Number(rawDur.replace(/\//g, '')) / 2 ** slashes;
      } else if (rawDur.includes('/')) {
        const [a, b] = rawDur.split('/');
        const num = Number(a || 1);
        const den = Number(b || 2);
        if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) throw new ScoreError(`时值写法有误：「${rawDur}」`);
        mult = num / den;
      } else {
        mult = Number(rawDur);
        if (!Number.isFinite(mult)) throw new ScoreError(`时值写法有误：「${rawDur}」`);
      }
    }
    let dots = 0;
    while (i < n && s[i] === '.') {
      dots += 1;
      i += 1;
      any = true;
    }
    if (dots > 0) mult *= 2 - 1 / 2 ** dots;
    return any ? mult : 1;
  };

  const readOnePitch = (): PitchSpec | null => {
    const start = i;
    let acc: number | undefined;
    if (s[i] === '^' || s[i] === '_' || s[i] === '=') {
      const c = s[i]!;
      let count = 0;
      while (i < n && s[i] === c) {
        count += 1;
        i += 1;
      }
      acc = c === '^' ? count : c === '_' ? -count : 0;
    }
    const ch = s[i];
    if (!ch || !/[A-Ga-g]/.test(ch)) {
      i = start;
      return null;
    }
    const lower = ch === ch.toLowerCase();
    const letter = ch.toUpperCase();
    i += 1;
    let octave = lower ? 5 : 4; // 大写 = 第 4 八度（C4=60），小写 = 第 5 八度
    while (i < n && (s[i] === "'" || s[i] === ',')) {
      octave += s[i] === "'" ? 1 : -1;
      i += 1;
    }
    return { letter, acc, octave };
  };

  while (i < n) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '%') {
      while (i < n && s[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '|' || ch === ':') {
      // 小节线 / 反复记号：只作分隔
      i += 1;
      continue;
    }
    if (ch === '[' && s[i + 1] === '|') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < n && s[i] !== '"') i += 1;
      i += 1;
      continue;
    }
    if (ch === '!') {
      i += 1;
      while (i < n && s[i] !== '!') i += 1;
      i += 1;
      continue;
    }
    if (ch === '{') {
      i += 1;
      while (i < n && s[i] !== '}') i += 1;
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '+' || ch === '~' || ch === '.') {
      i += 1;
      continue;
    }
    if (ch === '-') {
      i += 1;
      tokens.push({ kind: 'tie' });
      continue;
    }
    if (ch === 'z' || ch === 'x' || ch === 'Z' || ch === 'X') {
      i += 1;
      tokens.push({ kind: 'rest', mult: readDuration() });
      continue;
    }
    if (ch === '[') {
      i += 1;
      const pitches: PitchSpec[] = [];
      while (i < n && s[i] !== ']') {
        if (/\s/.test(s[i]!)) {
          i += 1;
          continue;
        }
        const p = readOnePitch();
        if (!p) {
          i += 1;
          continue;
        }
        pitches.push(p);
        readDuration(); // 和弦内单音时值（少数写法会标；统一取 ] 后的整体时值）
      }
      if (s[i] !== ']') throw new ScoreError('和弦缺少右括号 ]（应为 [CEG] 形式）');
      i += 1;
      const mult = readDuration();
      if (pitches.length) tokens.push({ kind: 'note', pitches, mult });
      continue;
    }
    const p = readOnePitch();
    if (p) {
      tokens.push({ kind: 'note', pitches: [p], mult: readDuration() });
      continue;
    }
    // 其余装饰字符（如 & < > y 等）：跳过一个，不因花哨记号毁掉整首
    i += 1;
  }
  return tokens;
}

/** 把 ABC 文本解析成带时间轴的 Score；解析失败抛 ScoreError */
export function parseAbc(text: string): Score {
  const raw = text.replace(/\r\n?/g, '\n');
  if (!raw.trim()) throw new ScoreError('ABC 内容为空');

  let title = '未命名';
  let tempo = 100;
  let meter = { num: 4, den: 4 };
  let unit = 1 / 8; // L: 默认 1/8
  let key = 'C';
  const voiceDecls: Array<{ name: string; program: number }> = [];
  const bodyByVoice = new Map<string, string>();
  let currentVoice = '';
  const ensureVoice = (name: string, program?: number): void => {
    let decl = voiceDecls.find((v) => v.name === name);
    if (!decl) {
      decl = { name, program: program ?? 0 };
      voiceDecls.push(decl);
    } else if (program !== undefined) {
      decl.program = program;
    }
    if (!bodyByVoice.has(name)) bodyByVoice.set(name, '');
  };

  for (const lineRaw of raw.split('\n')) {
    const line = lineRaw.replace(/%.*$/, '').trim();
    if (!line) continue;
    const field = /^([A-Za-z]):\s*(.*)$/.exec(line);
    if (field) {
      const tag = field[1]!.toUpperCase();
      const val = field[2]!.trim();
      switch (tag) {
        case 'T':
          if (title === '未命名') title = val || title;
          break;
        case 'M':
          meter = parseMeter(val);
          break;
        case 'L':
          unit = parseFraction(val.replace(/\s+/g, ''));
          break;
        case 'Q': {
          const q = /^(?:[^=]*=\s*)?(\d+(?:\.\d+)?)\s*$/.exec(val);
          if (q) tempo = Number(q[1]);
          else throw new ScoreError(`无法解析速度「${val}」（示例：Q:1/4=96）`);
          break;
        }
        case 'K':
          key = val.split(/\s+/)[0] ?? 'C';
          keySignature(key);
          break;
        case 'V': {
          const parts = val.split(/\s+/).filter(Boolean);
          const name = parts[0] || 'voice';
          const prog = parts.map((p) => /^program=(\d+)$/i.exec(p)).find(Boolean);
          ensureVoice(name, prog ? Number(prog[1]) : undefined);
          currentVoice = name;
          break;
        }
        default:
          break;
      }
      continue;
    }
    if (!currentVoice) {
      ensureVoice('melody', 0);
      currentVoice = 'melody';
    }
    bodyByVoice.set(currentVoice, `${bodyByVoice.get(currentVoice) ?? ''} ${line}`);
  }
  if (!voiceDecls.length) ensureVoice('melody', 0);
  const sig = keySignature(key);
  const beatUnit = unit * 4; // L 单位换算成拍
  const barBeats = (meter.num * 4) / meter.den;

  const voices: ScoreVoice[] = [];
  for (const decl of voiceDecls) {
    const tokens = tokenizeAbc(bodyByVoice.get(decl.name) ?? '');
    const notes: ScoreNote[] = [];
    let cursor = 0;
    let barStart = 0;
    const barAcc: Record<string, number> = {};
    let lastGroup: ScoreNote[] = [];
    let tiePending = false;

    const advanceBar = () => {
      if (cursor - barStart >= barBeats - 1e-6) {
        barStart = cursor;
        for (const k of Object.keys(barAcc)) delete barAcc[k];
      }
    };

    for (const tok of tokens) {
      if (tok.kind === 'tie') {
        tiePending = true;
        continue;
      }
      if (tok.kind === 'rest') {
        cursor = round4(cursor + beatUnit * (tok.mult ?? 1));
        lastGroup = [];
        tiePending = false;
        advanceBar();
        continue;
      }
      const dur = Math.max(0.01, beatUnit * (tok.mult ?? 1));
      const group: ScoreNote[] = [];
      for (const p of tok.pitches ?? []) {
        const base = 12 * (p.octave + 1) + LETTER_SEMITONE[p.letter]!;
        const accKey = `${p.octave}:${p.letter}`;
        const acc = p.acc !== undefined ? p.acc : (barAcc[accKey] ?? sig.map[p.letter] ?? 0);
        if (p.acc !== undefined) barAcc[accKey] = p.acc;
        const pitch = Math.max(0, Math.min(127, base + acc));
        if (tiePending) {
          const prev = lastGroup.find((nn) => nn.pitch === pitch);
          if (prev) {
            prev.dur = round4(prev.dur + dur);
            group.push(prev);
            continue;
          }
        }
        const note: ScoreNote = { start: round4(cursor), dur: round4(dur), pitch, velocity: 88 };
        notes.push(note);
        group.push(note);
      }
      lastGroup = group;
      tiePending = false;
      cursor = round4(cursor + dur);
      advanceBar();
    }
    voices.push({ name: decl.name, program: Math.max(0, Math.min(127, decl.program)), notes });
  }

  return { title, tempo, meterNum: meter.num, meterDen: meter.den, key, voices };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/* ------------------------------------------------------------------ */
/* MIDI 导出（SMF format 1）                                           */
/* ------------------------------------------------------------------ */

const TICKS_PER_QUARTER = 480;

function vlq(value: number): number[] {
  let v = Math.max(0, Math.round(value));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, 4, 'ascii');
  head.writeUInt32BE(data.length, 4);
  return Buffer.concat([head, data]);
}

export function scoreToMidi(score: Score): Buffer {
  const division = TICKS_PER_QUARTER;
  const tracks: Buffer[] = [];

  // Track 0：速度 + 拍号
  {
    const ev: number[] = [];
    const usPerQuarter = Math.round(60_000_000 / Math.max(1, score.tempo));
    ev.push(0x00, 0xff, 0x03, ...vlq(Buffer.byteLength(score.title, 'utf8')), ...Buffer.from(score.title, 'utf8'));
    ev.push(0x00, 0xff, 0x58, 0x04, score.meterNum, Math.round(Math.log2(score.meterDen)), 24, 8);
    ev.push(0x00, 0xff, 0x51, 0x03, (usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff);
    ev.push(0x00, 0xff, 0x2f, 0x00);
    tracks.push(chunk('MTrk', Buffer.from(ev)));
  }

  // 每个声部一条轨道
  score.voices.forEach((voice, vi) => {
    const channel = Math.min(15, vi === 9 ? 10 : vi);
    const events: Array<{ tick: number; order: number; data: number[] }> = [];
    events.push({ tick: 0, order: 0, data: [0xc0 | channel, Math.max(0, Math.min(127, voice.program))] });
    for (const n of voice.notes) {
      const start = Math.round(n.start * division);
      const end = Math.max(start + 1, Math.round((n.start + n.dur) * division));
      events.push({ tick: start, order: 2, data: [0x90 | channel, n.pitch, Math.max(1, Math.min(127, n.velocity ?? 88))] });
      events.push({ tick: end, order: 1, data: [0x80 | channel, n.pitch, 0] });
    }
    events.sort((a, b) => a.tick - b.tick || a.order - b.order);
    const ev: number[] = [];
    let prev = 0;
    for (const e of events) {
      ev.push(...vlq(e.tick - prev), ...e.data);
      prev = e.tick;
    }
    ev.push(0x00, 0xff, 0x2f, 0x00);
    tracks.push(chunk('MTrk', Buffer.from(ev)));
  });

  const header = Buffer.alloc(6);
  header.writeUInt16BE(1, 0);
  header.writeUInt16BE(tracks.length, 2);
  header.writeUInt16BE(division, 4);
  return Buffer.concat([chunk('MThd', header), ...tracks]);
}

/* ------------------------------------------------------------------ */
/* 合成器：Score → WAV（纯 JS，离线）                                  */
/* ------------------------------------------------------------------ */

export interface SynthOptions {
  sampleRate?: number;
  /** 混响湿度 0~1，默认 0.18 */
  reverb?: number;
  /** 整体增益，默认 0.9 */
  gain?: number;
}

type VoiceKind = 'piano' | 'pluck' | 'pad' | 'bass' | 'bell' | 'flute' | 'brass' | 'organ' | 'lead';

export function voiceKindForProgram(program: number): VoiceKind {
  if (program >= 32 && program <= 39) return 'bass';
  if (program >= 40 && program <= 47) return 'pad'; // strings
  if (program >= 48 && program <= 55) return 'pad';
  if (program >= 56 && program <= 63) return 'brass';
  if (program >= 64 && program <= 71) return 'flute';
  if (program >= 72 && program <= 79) return 'flute';
  if (program >= 80 && program <= 87) return 'lead';
  if (program >= 88 && program <= 95) return 'pad';
  if (program >= 8 && program <= 15) return 'bell';
  if (program >= 24 && program <= 31) return 'pluck';
  if (program >= 16 && program <= 23) return 'organ';
  return 'piano';
}

const TWO_PI = Math.PI * 2;

function midiToFreq(p: number): number {
  return 440 * 2 ** ((p - 69) / 12);
}

/** 合成一个音到 out（叠加） */
function renderNote(kind: VoiceKind, out: Float32Array, sr: number, startSec: number, durSec: number, freq: number, gain: number): void {
  const start = Math.max(0, Math.floor(startSec * sr));
  const rel = kind === 'pad' ? 0.35 : kind === 'bell' ? 0.6 : 0.12;
  const totalSec = durSec + rel;
  const len = Math.min(out.length - start, Math.ceil(totalSec * sr));
  if (len <= 0) return;
  const attack = kind === 'pad' ? 0.12 : kind === 'bell' ? 0.002 : 0.008;
  const attackSamples = Math.max(1, Math.floor(attack * sr));
  const sustainEnd = Math.floor(durSec * sr);
  const relSamples = Math.max(1, Math.floor(rel * sr));
  const w = (TWO_PI * freq) / sr;

  for (let i = 0; i < len; i += 1) {
    // 包络
    let env: number;
    if (i < attackSamples) env = i / attackSamples;
    else if (i < sustainEnd) env = 1;
    else env = Math.max(0, 1 - (i - sustainEnd) / relSamples);
    if (env <= 0 && i > attackSamples) continue; // 包络为 0 时不发声（第 0 个采样贴 0 是正常的，不提前退出）
    const t = i / sr;
    let v = 0;
    switch (kind) {
      case 'piano': {
        // 加法合成：基频 + 2~5 次泛音，高次衰减更快（像击弦后高频先没）
        const decay = Math.exp(-t * 2.2);
        v =
          Math.sin(w * i) * 0.62 +
          Math.sin(2 * w * i) * 0.22 * Math.exp(-t * 4) +
          Math.sin(3 * w * i) * 0.1 * Math.exp(-t * 7) +
          Math.sin(4 * w * i) * 0.05 * Math.exp(-t * 11);
        env *= decay;
        break;
      }
      case 'pluck': {
        v = Math.sin(w * i) * 0.6 + Math.sin(2 * w * i) * 0.25 * Math.exp(-t * 6) + Math.sin(3 * w * i) * 0.1 * Math.exp(-t * 10);
        env *= Math.exp(-t * 3.2);
        break;
      }
      case 'bass': {
        // 三角波近似（奇次泛音）+ 基频
        v = Math.sin(w * i) * 0.75 + Math.sin(2 * w * i) * 0.12 + Math.sin(3 * w * i) * 0.08 * Math.exp(-t * 3);
        env *= Math.exp(-t * 0.8);
        break;
      }
      case 'bell': {
        v = Math.sin(w * i) * 0.5 + Math.sin(2.76 * w * i) * 0.25 * Math.exp(-t * 5) + Math.sin(5.4 * w * i) * 0.12 * Math.exp(-t * 9);
        env *= Math.exp(-t * 2.8);
        break;
      }
      case 'flute': {
        v = Math.sin(w * i) * 0.75 + Math.sin(2 * w * i) * 0.12 * Math.exp(-t * 3) + Math.sin(w * 0.5 * i) * 0.05;
        env *= 0.85 + 0.15 * Math.sin(TWO_PI * 5 * t); // 轻微颤音
        break;
      }
      case 'brass': {
        v =
          Math.sin(w * i) * 0.5 + Math.sin(2 * w * i) * 0.25 + Math.sin(3 * w * i) * 0.15 + Math.sin(4 * w * i) * 0.08;
        env *= Math.exp(-t * 0.6);
        break;
      }
      case 'organ': {
        v = Math.sin(w * i) * 0.5 + Math.sin(2 * w * i) * 0.2 + Math.sin(3 * w * i) * 0.15 + Math.sin(4 * w * i) * 0.1;
        break;
      }
      case 'lead': {
        // 锯齿波（前 8 次谐波）经简单一阶低通
        for (let k = 1; k <= 8; k += 1) v += Math.sin(k * w * i) / k;
        v *= (2 / Math.PI) * 0.55;
        env *= Math.exp(-t * 0.9);
        break;
      }
      case 'pad':
      default: {
        // 弦乐铺底：轻微去谐的两路 + 低通感的少量泛音，缓慢起音
        v = (Math.sin(w * i) + Math.sin(w * 1.004 * i) * 0.8) * 0.35 + Math.sin(2 * w * i) * 0.12 + Math.sin(3 * w * i) * 0.05;
        break;
      }
    }
    out[start + i]! += v * env * gain;
  }
}

export function scoreToWav(score: Score, opts: SynthOptions = {}): Buffer {
  const sr = opts.sampleRate ?? 44100;
  const secPerBeat = 60 / Math.max(1, score.tempo);
  let maxEnd = 0;
  for (const v of score.voices) {
    for (const n of v.notes) maxEnd = Math.max(maxEnd, (n.start + n.dur) * secPerBeat + 0.8);
  }
  if (maxEnd <= 0) throw new ScoreError('乐谱里没有音符，无法合成');
  maxEnd = Math.min(maxEnd, 1800); // 上限 30 分钟，防止手滑写出天价时长
  const totalSamples = Math.ceil(maxEnd * sr) + Math.floor(sr * 0.6);

  const mix = new Float32Array(totalSamples);
  for (const voice of score.voices) {
    const kind = voiceKindForProgram(voice.program);
    for (const n of voice.notes) {
      const freq = midiToFreq(n.pitch);
      const startSec = n.start * secPerBeat;
      const durSec = Math.max(0.04, n.dur * secPerBeat);
      renderNote(kind, mix, sr, startSec, durSec, freq, (n.velocity ?? 88) / 127);
    }
  }

  // 简单 Schroeder 混响：4 个梳状 + 2 个全通（单声道）
  const wet = Math.max(0, Math.min(1, opts.reverb ?? 0.18));
  if (wet > 0) applyReverb(mix, sr, wet);

  // 归一化 + 软限幅 → PCM16
  let peak = 0;
  for (let i = 0; i < mix.length; i += 1) {
    const a = Math.abs(mix[i]!);
    if (a > peak) peak = a;
  }
  const gain = (peak > 0 ? 0.9 / peak : 1) * (opts.gain ?? 1);
  const pcm = Buffer.alloc(44 + mix.length * 2);
  pcm.write('RIFF', 0, 'ascii');
  pcm.writeUInt32LE(36 + mix.length * 2, 4);
  pcm.write('WAVE', 8, 'ascii');
  pcm.write('fmt ', 12, 'ascii');
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20); // PCM
  pcm.writeUInt16LE(1, 22); // mono
  pcm.writeUInt32LE(sr, 24);
  pcm.writeUInt32LE(sr * 2, 28);
  pcm.writeUInt16LE(2, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36, 'ascii');
  pcm.writeUInt32LE(mix.length * 2, 40);
  for (let i = 0; i < mix.length; i += 1) {
    const v = Math.tanh(mix[i]! * gain);
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2);
  }
  return pcm;
}

function applyReverb(buf: Float32Array, sr: number, wet: number): void {
  const combs = [0.0297, 0.0371, 0.0411, 0.0437].map((t) => Math.floor(t * sr));
  const allpasses = [0.005, 0.0017].map((t) => Math.floor(t * sr));
  const dry = 1 - wet * 0.5;
  const out = new Float32Array(buf.length);
  // 逐梳状把整段送入，累加
  for (const len of combs) {
    const line = new Float32Array(len);
    let idx = 0;
    let lp = 0;
    for (let i = 0; i < buf.length; i += 1) {
      const y = line[idx]!;
      // 一阶低通反馈：高频衰减更快，听起来不那么金属
      lp = y * 0.75 + lp * 0.25;
      line[idx] = buf[i]! + lp * 0.74;
      idx = (idx + 1) % len;
      out[i]! += y;
    }
  }
  for (const len of allpasses) {
    const line = new Float32Array(len);
    let idx = 0;
    for (let i = 0; i < out.length; i += 1) {
      const buffered = line[idx]!;
      const y = -out[i]! + buffered;
      line[idx] = out[i]! + buffered * 0.5;
      idx = (idx + 1) % len;
      out[i] = y;
    }
  }
  for (let i = 0; i < buf.length; i += 1) buf[i] = buf[i]! * dry + out[i]! * (wet * 0.35);
}

/* ------------------------------------------------------------------ */
/* 从模型输出里提取乐谱文本（可能包着 ```abc 围栏或混了说明）           */
/* ------------------------------------------------------------------ */

export function extractAbcFromText(text: string): string {
  const fence = /```(?:abc|text|txt)?\s*\n([\s\S]*?)```/i.exec(text);
  const body = fence ? fence[1]! : text;
  // 只保留从第一个头部字段（X:/T:/M:/K: 等）开始的部分
  const lines = body.split('\n');
  const start = lines.findIndex((l) => /^\s*(X|T|M|L|Q|K|V):/.test(l));
  if (start < 0) return body.trim();
  return lines.slice(start).join('\n').trim();
}

export function scoreSummary(score: Score): { title: string; tempo: number; meter: string; key: string; voices: number; notes: number; durationSec: number } {
  const secPerBeat = 60 / Math.max(1, score.tempo);
  let end = 0;
  let notes = 0;
  for (const v of score.voices) {
    notes += v.notes.length;
    for (const n of v.notes) end = Math.max(end, (n.start + n.dur) * secPerBeat);
  }
  return {
    title: score.title,
    tempo: score.tempo,
    meter: `${score.meterNum}/${score.meterDen}`,
    key: score.key,
    voices: score.voices.length,
    notes,
    durationSec: Math.round(end * 10) / 10,
  };
}