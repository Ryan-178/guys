/**
 * 原生剪辑环境（对标 OpenCut 的时间线模型，为「模型来剪」重做交互层）。
 *
 * 为什么不直接让模型写 ffmpeg 命令：
 *  - 一条 filter_complex 动辄几百 token，改一刀就要整条重写，token 全花在重复描述上；
 *  - 出错只能靠读 stderr 反推，模型很难自己修。
 *
 * 这里的做法：
 *  - 工程是磁盘上的一份时间线 JSON（轨道 + 片段 + 字幕），模型只发**增量操作**（一条几个 token）；
 *  - `inspect` 回一段紧凑时间线文本，模型据此决定下一刀，不用把整个工程塞回上下文；
 *  - 渲染时才把时间线编译成 ffmpeg filter graph，模型永远不碰滤镜语法。
 *
 * 数据模型照 OpenCut 的 `TimelineTrack / TimelineElement`（startTime / duration / trimStart /
 * retime.rate / text element）收敛成最小集：V*（视频）、A*（音频）、T*（文字）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const EDIT_VERSION = 1;

export type TrackKind = 'video' | 'audio' | 'text';
export type ElementKind = 'video' | 'image' | 'audio' | 'text';

export interface EditElement {
  id: string;
  kind: ElementKind;
  /** 源文件（相对工作区或绝对路径）；文字元素没有 */
  src?: string;
  /** 时间线上的起点（秒） */
  at: number;
  /** 时间线上的长度（秒，已含变速） */
  dur: number;
  /** 源内起点（秒） */
  in: number;
  /** 变速倍率：>1 变快 */
  speed?: number;
  volume?: number;
  muted?: boolean;
  /** 文字内容 */
  text?: string;
  size?: number;
  color?: string;
  bg?: string;
  fadeIn?: number;
  fadeOut?: number;
  /** 循环铺满直到工程结束（BGM 用） */
  loop?: boolean;
  name?: string;
}

export interface EditTrack {
  id: string;
  kind: TrackKind;
  muted?: boolean;
  hidden?: boolean;
  elements: EditElement[];
}

export interface EditProject {
  version: typeof EDIT_VERSION;
  name: string;
  width: number;
  height: number;
  fps: number;
  tracks: EditTrack[];
  /** 整片字幕（srt/vtt），渲染时压进画面 */
  subs?: { path: string; offset?: number };
  createdAt: number;
  updatedAt: number;
}

export interface ProbeResult {
  duration: number;
  width?: number;
  height?: number;
  hasAudio: boolean;
}

export type OpResult = { applied: string[] };

const MAX_ELEMENTS = 200;

/* ------------------------------------------------------------------ */
/* 工程读写                                                             */
/* ------------------------------------------------------------------ */

export function emptyProject(name: string, opts: { width?: number; height?: number; fps?: number } = {}): EditProject {
  const now = Date.now();
  return {
    version: EDIT_VERSION,
    name: sanitizeName(name),
    width: even(opts.width ?? 1280, 64),
    height: even(opts.height ?? 720, 64),
    fps: clamp(Math.round(opts.fps ?? 30), 1, 60),
    tracks: [track('V1', 'video'), track('T1', 'text'), track('A1', 'audio')],
    createdAt: now,
    updatedAt: now,
  };
}

function track(id: string, kind: TrackKind): EditTrack {
  return { id, kind, elements: [] };
}

export function sanitizeName(name: string): string {
  const clean = String(name ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || 'project';
}

export function projectFile(workspace: string, name: string): string {
  return join(workspace, 'edit', `${sanitizeName(name)}.json`);
}

export function loadProject(workspace: string, name: string): EditProject | undefined {
  const file = projectFile(workspace, name);
  if (!existsSync(file)) return undefined;
  return normalizeProject(JSON.parse(readFileSync(file, 'utf8')));
}

export function saveProject(workspace: string, project: EditProject): string {
  const file = projectFile(workspace, project.name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(project, null, 2), 'utf8');
  return file;
}

export function listProjects(workspace: string): string[] {
  try {
    const dir = join(workspace, 'edit');
    if (!existsSync(dir)) return [];
    return readdirSafe(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5))
      .sort();
  } catch {
    return [];
  }
}

function readdirSafe(dir: string): string[] {
  return readdirSync(dir);
}

export function normalizeProject(raw: unknown): EditProject {
  const data = raw as Partial<EditProject> | null;
  if (!data || typeof data !== 'object') throw new Error('工程文件不是对象');
  const tracks: EditTrack[] = Array.isArray(data.tracks)
    ? data.tracks.map((t) => ({
        id: String(t?.id ?? ''),
        kind: (t?.kind === 'audio' || t?.kind === 'text' ? t.kind : 'video') as TrackKind,
        muted: Boolean(t?.muted),
        hidden: Boolean(t?.hidden),
        elements: Array.isArray(t?.elements)
          ? t!.elements.map((e) => ({
              ...e,
              id: String(e.id),
              kind: (e.kind ?? 'video') as ElementKind,
              at: num(e.at, 0),
              dur: Math.max(0, num(e.dur, 0)),
              in: Math.max(0, num(e.in, 0)),
            }))
          : [],
      }))
    : [];
  if (!tracks.length) throw new Error('工程里没有轨道');
  return {
    version: EDIT_VERSION,
    name: sanitizeName(String(data.name ?? 'project')),
    width: even(num(data.width, 1280), 64),
    height: even(num(data.height, 720), 64),
    fps: clamp(Math.round(num(data.fps, 30)), 1, 60),
    tracks,
    subs: data.subs && typeof data.subs.path === 'string' ? { path: data.subs.path, offset: num(data.subs.offset, 0) } : undefined,
    createdAt: num(data.createdAt, Date.now()),
    updatedAt: num(data.updatedAt, Date.now()),
  };
}

/* ------------------------------------------------------------------ */
/* 操作：对象形式 + 紧凑数组形式                                          */
/* ------------------------------------------------------------------ */

type Op = Record<string, unknown>;

/**
 * 支持的 op（对象写 `{op:'trim', id:'c2', dur:3}`，数组写 `["trim","c2",3]`）：
 *  add    track?, src, at, in?, dur?         加视频/音频/图片
 *  text   text, at, dur, track?, size?, color?, bg?
 *  trim   id, in?, dur?
 *  move   id, at
 *  split  id, at
 *  rm     id
 *  speed  id, rate
 *  vol    id, level
 *  fade   id, in?, out?
 *  mute   track?, id?, on?
 *  bgm    src, volume?
 *  subs   path, offset?
 *  clear  track?
 *  size   width, height, fps?
 */
export function applyOps(project: EditProject, ops: unknown[]): EditProject {
  const next: EditProject = JSON.parse(JSON.stringify(project));
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops 不能为空');
  if (ops.length > 40) throw new Error('一次最多 40 条操作');
  ops.forEach((raw, i) => {
    try {
      applyOne(next, normalizeOp(raw, next));
    } catch (err) {
      throw new Error(`第 ${i + 1} 条操作失败：${(err as Error).message}`);
    }
  });
  next.updatedAt = Date.now();
  return next;
}

function normalizeOp(raw: unknown, project: EditProject): Op {
  if (Array.isArray(raw)) {
    const [op, ...rest] = raw.map((v) => (typeof v === 'string' ? v : v));
    const key = (a: string, idx: number) => rest[idx];
    switch (op) {
      case 'add':
        return { op: 'add', track: key('track', 0), src: key('src', 1), at: key('at', 2), in: key('in', 3), dur: key('dur', 4) };
      case 'text':
        return { op: 'text', text: key('text', 0), at: key('at', 1), dur: key('dur', 2), size: key('size', 3), color: key('color', 4) };
      case 'trim':
        return { op: 'trim', id: key('id', 0), in: key('in', 1), dur: key('dur', 2) };
      case 'move':
        return { op: 'move', id: key('id', 0), at: key('at', 1) };
      case 'split':
        return { op: 'split', id: key('id', 0), at: key('at', 1) };
      case 'rm':
        return { op: 'rm', id: key('id', 0) };
      case 'speed':
        return { op: 'speed', id: key('id', 0), rate: key('rate', 1) };
      case 'vol':
        return { op: 'vol', id: key('id', 0), level: key('level', 1) };
      case 'fade':
        return { op: 'fade', id: key('id', 0), in: key('in', 1), out: key('out', 2) };
      case 'mute':
        return { op: 'mute', track: key('track', 0), id: key('id', 1), on: key('on', 2) };
      case 'bgm':
        return { op: 'bgm', src: key('src', 0), volume: key('volume', 1) };
      case 'subs':
        return { op: 'subs', path: key('path', 0), offset: key('offset', 1) };
      case 'clear':
        return { op: 'clear', track: key('track', 0) };
      default:
        throw new Error(`不认识的 op：${String(op)}`);
    }
  }
  if (!raw || typeof raw !== 'object') throw new Error('操作必须是对象或数组');
  const op = String((raw as Op).op ?? '').trim();
  if (!op) throw new Error('缺少 op');
  void project;
  return raw as Op;
}

function applyOne(p: EditProject, op: Op): void {
  const kind = String(op.op);
  switch (kind) {
    case 'size': {
      p.width = even(num(op.width, p.width), 64);
      p.height = even(num(op.height, p.height), 64);
      if (op.fps !== undefined) p.fps = clamp(Math.round(num(op.fps, p.fps)), 1, 60);
      return;
    }
    case 'add': {
      const src = String(op.src ?? '').trim();
      if (!src) throw new Error('缺少 src');
      const ext = src.toLowerCase();
      const kindGuess: ElementKind = /\.(png|jpe?g|webp|bmp|gif)$/.test(ext)
        ? 'image'
        : /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/.test(ext)
          ? 'audio'
          : 'video';
      const wanted = String(op.track ?? '').trim();
      const t = wanted ? ensureTrack(p, wanted, kindGuess === 'audio' ? 'audio' : 'video') : defaultTrack(p, kindGuess === 'audio' ? 'audio' : 'video');
      assertTrackKind(t, kindGuess === 'audio' ? 'audio' : 'video');
      const at = Math.max(0, num(op.at, 0));
      const dur = num(op.dur, NaN);
      if (!Number.isFinite(dur) || dur <= 0) throw new Error('add 需要 dur（时间线长度，秒）');
      const el: EditElement = {
        id: nextId(p),
        kind: kindGuess,
        src,
        at,
        dur: round3(dur),
        in: Math.max(0, round3(num(op.in, 0))),
        speed: op.speed !== undefined ? clamp(num(op.speed, 1), 0.25, 4) : undefined,
        volume: op.volume !== undefined ? clamp(num(op.volume, 1), 0, 2) : undefined,
        muted: op.muted === true ? true : undefined,
        name: src.split(/[\\/]/).pop(),
      };
      t.elements.push(el);
      sortTrack(t);
      assertCapacity(p);
      return;
    }
    case 'text': {
      const text = String(op.text ?? '').trim();
      if (!text) throw new Error('text 不能为空');
      if (text.length > 300) throw new Error('单条文字最多 300 字');
      const t = op.track ? ensureTrack(p, String(op.track), 'text') : defaultTrack(p, 'text');
      assertTrackKind(t, 'text');
      const at = Math.max(0, num(op.at, 0));
      const dur = Math.max(0.2, num(op.dur, 2));
      t.elements.push({
        id: nextId(p),
        kind: 'text',
        at: round3(at),
        dur: round3(dur),
        in: 0,
        text,
        size: clamp(Math.round(num(op.size, 44)), 10, 200),
        color: typeof op.color === 'string' ? op.color : '#ffffff',
        bg: typeof op.bg === 'string' ? op.bg : 'rgba(0,0,0,0.45)',
      });
      sortTrack(t);
      assertCapacity(p);
      return;
    }
    case 'trim': {
      const { el } = findElement(p, String(op.id ?? ''));
      if (op.in !== undefined) el.in = Math.max(0, round3(num(op.in, el.in)));
      if (op.dur !== undefined) {
        const dur = num(op.dur, el.dur);
        if (dur <= 0.05) throw new Error('片段不能短于 0.05 秒');
        el.dur = round3(dur);
      }
      return;
    }
    case 'move': {
      const { el } = findElement(p, String(op.id ?? ''));
      el.at = Math.max(0, round3(num(op.at, el.at)));
      sortAll(p);
      return;
    }
    case 'split': {
      const { track: t, el } = findElement(p, String(op.id ?? ''));
      const at = num(op.at, NaN);
      if (!Number.isFinite(at)) throw new Error('split 需要 at（时间线秒）');
      if (at <= el.at + 0.05 || at >= el.at + el.dur - 0.05) throw new Error('切点在片段之外');
      const leftDur = round3(at - el.at);
      const rightDur = round3(el.dur - leftDur);
      const right: EditElement = {
        ...el,
        id: nextId(p),
        at: round3(at),
        dur: rightDur,
        in: round3(el.in + leftDur * (el.speed ?? 1)),
      };
      el.dur = leftDur;
      t.elements.push(right);
      sortTrack(t);
      return;
    }
    case 'rm': {
      const { track: t, el } = findElement(p, String(op.id ?? ''));
      t.elements = t.elements.filter((e) => e !== el);
      return;
    }
    case 'speed': {
      const { el } = findElement(p, String(op.id ?? ''));
      if (el.kind === 'text') throw new Error('文字片段没有速度');
      el.speed = clamp(num(op.rate, 1), 0.25, 4);
      return;
    }
    case 'vol': {
      const { el } = findElement(p, String(op.id ?? ''));
      el.volume = clamp(num(op.level, 1), 0, 2);
      return;
    }
    case 'fade': {
      const { el } = findElement(p, String(op.id ?? ''));
      el.fadeIn = Math.max(0, num(op.in, el.fadeIn ?? 0));
      el.fadeOut = Math.max(0, num(op.out, el.fadeOut ?? 0));
      return;
    }
    case 'mute': {
      if (op.id) {
        const { el } = findElement(p, String(op.id));
        el.muted = op.on !== false;
        return;
      }
      const t = findTrack(p, String(op.track ?? 'V1')) ?? defaultTrack(p, 'video');
      t.muted = op.on !== false;
      return;
    }
    case 'bgm': {
      const src = String(op.src ?? '').trim();
      if (!src) throw new Error('bgm 需要 src');
      const a = findTrack(p, 'A1') ?? defaultTrack(p, 'audio');
      a.elements.push({
        id: nextId(p),
        kind: 'audio',
        src,
        at: 0,
        dur: round3(projectDuration(p) || 30),
        in: 0,
        volume: clamp(num(op.volume, 0.6), 0, 2),
        loop: true,
        name: src.split(/[\\/]/).pop(),
      });
      sortTrack(a);
      assertCapacity(p);
      return;
    }
    case 'subs': {
      const path = String(op.path ?? '').trim();
      if (!path) throw new Error('subs 需要 path');
      p.subs = { path, offset: num(op.offset, 0) };
      return;
    }
    case 'clear': {
      const id = String(op.track ?? '').trim();
      if (id) {
        const t = findTrack(p, id);
        if (!t) throw new Error(`没有轨道 ${id}`);
        t.elements = [];
      } else {
        for (const t of p.tracks) t.elements = [];
        p.subs = undefined;
      }
      return;
    }
    default:
      throw new Error(`不认识的 op：${kind}`);
  }
}

/* ------------------------------------------------------------------ */
/* 查询辅助                                                             */
/* ------------------------------------------------------------------ */

export function projectDuration(p: EditProject): number {
  let max = 0;
  for (const t of p.tracks) for (const el of t.elements) max = Math.max(max, el.at + el.dur);
  return round3(max);
}

export function findTrack(p: EditProject, id: string): EditTrack | undefined {
  return p.tracks.find((t) => t.id.toUpperCase() === id.toUpperCase());
}

function ensureTrack(p: EditProject, id: string, kind: TrackKind): EditTrack {
  const found = findTrack(p, id);
  if (found) return found;
  if (!/^[VAT]\d{1,2}$/i.test(id)) throw new Error(`轨道名要像 V1 / A2 / T1：${id}`);
  const implied: TrackKind = id.toUpperCase().startsWith('A') ? 'audio' : id.toUpperCase().startsWith('T') ? 'text' : 'video';
  if (implied !== kind) throw new Error(`${id} 是 ${implied} 轨道，不能放 ${kind}`);
  const created: EditTrack = { id: id.toUpperCase(), kind, elements: [] };
  p.tracks.push(created);
  return created;
}

function defaultTrack(p: EditProject, kind: TrackKind): EditTrack {
  const prefix = kind === 'video' ? 'V' : kind === 'audio' ? 'A' : 'T';
  return p.tracks.find((t) => t.kind === kind && t.id.toUpperCase() === `${prefix}1`) ?? p.tracks.find((t) => t.kind === kind) ?? ensureTrack(p, `${prefix}1`, kind);
}

function assertTrackKind(t: EditTrack, kind: TrackKind): void {
  if (t.kind !== kind) throw new Error(`轨道 ${t.id} 是 ${t.kind}，不能放 ${kind}`);
}

function findElement(p: EditProject, id: string): { track: EditTrack; el: EditElement } {
  const key = id.trim();
  if (!key) throw new Error('缺少片段 id');
  for (const t of p.tracks) {
    const el = t.elements.find((e) => e.id.toLowerCase() === key.toLowerCase());
    if (el) return { track: t, el };
  }
  throw new Error(`没有片段 ${id}`);
}

function nextId(p: EditProject): string {
  let max = 0;
  for (const t of p.tracks) {
    for (const el of t.elements) {
      const m = /^c(\d+)$/.exec(el.id);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return `c${max + 1}`;
}

function sortTrack(t: EditTrack): void {
  t.elements.sort((a, b) => a.at - b.at);
}

function sortAll(p: EditProject): void {
  for (const t of p.tracks) sortTrack(t);
}

function assertCapacity(p: EditProject): void {
  const n = p.tracks.reduce((sum, t) => sum + t.elements.length, 0);
  if (n > MAX_ELEMENTS) throw new Error(`一个工程最多 ${MAX_ELEMENTS} 个片段`);
}

/* ------------------------------------------------------------------ */
/* 紧凑时间线（给模型看的）                                              */
/* ------------------------------------------------------------------ */

export function inspectProject(p: EditProject): string {
  const total = projectDuration(p);
  const head = `${p.name} · ${p.width}×${p.height} @${p.fps}fps · ${clock(total)}`;
  const lines = p.tracks
    .filter((t) => t.elements.length)
    .map((t) => {
      const items = t.elements.map((e) => describeElement(e)).join('  ');
      const flags = `${t.muted ? ' · 静音' : ''}${t.hidden ? ' · 隐藏' : ''}`;
      return `${t.id}${flags}: ${items || '（空）'}`;
    });
  const subs = p.subs ? [`字幕: ${p.subs.path}${p.subs.offset ? ` · 偏移 ${p.subs.offset}s` : ''}`] : [];
  return [head, ...lines, ...subs].join('\n');
}

function describeElement(e: EditElement): string {
  const span = `${clock(e.at)}–${clock(e.at + e.dur)}`;
  if (e.kind === 'text') return `[${e.id}]「${truncate(e.text ?? '', 28)}」${span}`;
  const name = e.name ?? e.src ?? '';
  const bits = [`[${e.id}]`, truncate(name, 24), span];
  if (e.in) bits.push(`in ${clock(e.in)}`);
  if (e.speed && e.speed !== 1) bits.push(`×${e.speed}`);
  if (e.volume !== undefined && e.volume !== 1) bits.push(`vol ${e.volume}`);
  if (e.muted) bits.push('静音');
  if (e.fadeIn || e.fadeOut) bits.push(`fade ${e.fadeIn ?? 0}/${e.fadeOut ?? 0}`);
  return bits.join(' ');
}

function truncate(text: string, n: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > n ? `${clean.slice(0, n)}…` : clean;
}

function clock(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rest.toFixed(2).padStart(5, '0')}`;
}

/* ------------------------------------------------------------------ */
/* ffprobe                                                              */
/* ------------------------------------------------------------------ */

export async function probeMedia(file: string): Promise<ProbeResult> {
  const out = await runCapture('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration:stream=codec_type,width,height,duration',
    '-of',
    'json',
    file,
  ]);
  const data = JSON.parse(out) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
  };
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  return {
    duration: Number(data.format?.duration ?? 0) || 0,
    width: video?.width,
    height: video?.height,
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
  };
}

export function ffmpegAvailable(): boolean {
  try {
    return spawnSync('ffmpeg', ['-version'], { timeout: 4000, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

function runCapture(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolvePromise(out);
      else reject(new Error(`${cmd} 退出码 ${code}：${err.slice(-400)}`));
    });
  });
}

/* ------------------------------------------------------------------ */
/* 渲染：时间线 → ffmpeg                                                 */
/* ------------------------------------------------------------------ */

export interface RenderOptions {
  out: string;
  /** 工作区根：把工程里的相对路径解析成绝对路径 */
  workspace: string;
  preview?: boolean;
  /** 覆盖工程里的字幕 */
  subtitles?: string;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}

export interface RenderPlan {
  args: string[];
  duration: number;
  inputs: number;
  hasAudio: boolean;
  /** 渲染后要删掉的临时文件（drawtext 的 textfile） */
  temp: string[];
}

const FONT_CANDIDATES = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Black.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  '/System/Library/Fonts/PingFang.ttc',
];

export function pickFont(): string | undefined {
  const fromEnv = process.env.GUYS_EDIT_FONT;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  return FONT_CANDIDATES.find((f) => existsSync(f));
}

function absOf(workspace: string, p: string): string {
  return isAbsolute(p) ? p : resolve(workspace, p);
}

/** filter 里出现的路径：Windows 盘符冒号要转义，反斜杠换正斜杠 */
function filterPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/**
 * 把时间线编译成 ffmpeg 参数。
 * 顶层：V1 当主画面（按 at 自动补黑场），V2+ 叠加，T* 用 drawtext，字幕最后压，音频 amix。
 */
export async function planRender(project: EditProject, opts: RenderOptions): Promise<RenderPlan> {
  const W = opts.preview ? 640 : project.width;
  const H = opts.preview ? 360 : project.height;
  const fps = project.fps;
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  const filters: string[] = [];
  const tempFiles: string[] = [];
  const inputs: string[] = [];
  const inputArgs: string[][] = [];
  const addInput = (file: string, extra: string[] = [], loopSeconds?: number): number => {
    const idx = inputs.length;
    inputs.push(file);
    const chunk = [...extra];
    if (loopSeconds !== undefined) chunk.push('-loop', '1', '-t', String(round3(loopSeconds)));
    chunk.push('-i', file);
    inputArgs.push(chunk);
    return idx;
  };

  const duration = projectDuration(project);
  if (duration <= 0) throw new Error('时间线是空的：先 add 片段');
  const probes = new Map<string, ProbeResult>();
  const probeOf = async (file: string): Promise<ProbeResult> => {
    const key = absOf(opts.workspace, file);
    if (!probes.has(key)) probes.set(key, await probeMedia(key));
    return probes.get(key)!;
  };

  const videoTracks = project.tracks.filter((t) => t.kind === 'video' && !t.hidden).sort((a, b) => a.id.localeCompare(b.id));
  const base = videoTracks.find((t) => t.id.toUpperCase() === 'V1') ?? videoTracks[0];
  if (!base || !base.elements.length) throw new Error('没有主画面：V1 上至少放一个片段');
  const overlays = videoTracks.filter((t) => t !== base);

  let baseLabel = 'vbase';
  {
    const parts: string[] = [];
    let cursor = 0;
    let n = 0;
    for (const el of base.elements) {
      if (el.kind === 'text') continue;
      const gap = el.at - cursor;
      if (gap > 0.01) {
        const pad = `[pad${n}]`;
        filters.push(`color=c=black:s=${W}x${H}:r=${fps}:d=${round3(gap)},format=yuv420p,settb=AVTB${pad}`);
        parts.push(pad);
        n += 1;
      }
      const speed = el.speed ?? 1;
      let span = round3(el.dur * speed);
      if (el.kind !== 'image') {
        const probed = await probeOf(el.src!);
        if (probed.duration > 0 && el.in + span > probed.duration + 0.08) {
          span = round3(Math.max(0.1, probed.duration - el.in));
          if (span < 0.1) throw new Error(`片段 ${el.id} 的 in 超出源长度（${probed.duration.toFixed(2)}s）`);
        }
      }
      const idx = el.kind === 'image'
        ? addInput(absOf(opts.workspace, el.src!), ['-loop', '1', '-t', String(el.dur)])
        : addInput(absOf(opts.workspace, el.src!), ['-ss', String(round3(el.in)), '-t', String(span)]);
      const fades: string[] = [];
      if (el.fadeIn && el.fadeIn > 0) fades.push(`fade=t=in:st=0:d=${round3(el.fadeIn)}`);
      if (el.fadeOut && el.fadeOut > 0) fades.push(`fade=t=out:st=${round3(Math.max(0, el.dur - el.fadeOut))}:d=${round3(el.fadeOut)}`);
      const fade = fades.length ? `,${fades.join(',')}` : '';
      filters.push(
        `[${idx}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},settb=AVTB,format=yuv420p,setpts=(PTS-STARTPTS)/${speed}${fade}[b${n}]`,
      );
      parts.push(`[b${n}]`);
      n += 1;
      cursor = el.at + el.dur;
    }
    if (parts.length === 1) {
      // 单段：直接改名，省一次 concat
      filters.push(`${parts[0]}null[vcat]`);
    } else {
      filters.push(`${parts.join('')}concat=n=${parts.length}:v=1:a=0[vcat]`);
    }
    baseLabel = 'vcat';
  }

  // 叠加轨道：按 at 定位，enable 限定窗口
  let overlayIndex = 0;
  for (const t of overlays) {
    for (const el of t.elements) {
      if (el.kind === 'text') continue;
      const speed = el.speed ?? 1;
      const idx = addInput(absOf(opts.workspace, el.src!), el.kind === 'image' ? ['-loop', '1', '-t', String(el.dur)] : ['-ss', String(round3(el.in)), '-t', String(round3(el.dur * speed))]);
      const end = round3(el.at + el.dur);
      filters.push(
        `[${idx}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1,fps=${fps},format=rgba,setpts=PTS-STARTPTS+${round3(el.at)}/TB[ov${overlayIndex}]`,
      );
      filters.push(
        `[${baseLabel}][ov${overlayIndex}]overlay=eof_action=pass:enable='between(t,${round3(el.at)},${end})'[vov${overlayIndex}]`,
      );
      baseLabel = `vov${overlayIndex}`;
      overlayIndex += 1;
    }
  }

  // 文字：drawtext（textfile 躲开引号/冒号转义，expansion=none 防 % 展开）
  const font = pickFont();
  let textIndex = 0;
  for (const t of project.tracks.filter((x) => x.kind === 'text' && !x.hidden)) {
    for (const el of t.elements) {
      if (el.kind !== 'text') continue;
      const file = join(tmpdir(), `guys-edit-${process.pid}-${textIndex}.txt`);
      writeFileSync(file, el.text ?? '', 'utf8');
      tempFiles.push(file);
      const size = Math.max(10, Math.round((el.size ?? 44) * (opts.preview ? 0.5 : 1)));
      const box = el.bg ? `:box=1:boxcolor=${cssColor(el.bg)}:boxborderw=${Math.round(size * 0.25)}` : '';
      const fontArg = font ? `fontfile='${filterPath(font)}':` : '';
      filters.push(
        `[${baseLabel}]drawtext=${fontArg}textfile='${filterPath(file)}':expansion=none:fontcolor=${cssColor(el.color ?? '#ffffff')}:fontsize=${size}:x=(w-text_w)/2:y=h-text_h-${Math.round(H * 0.08)}${box}:enable='between(t,${round3(el.at)},${round3(el.at + el.dur)})'[vt${textIndex}]`,
      );
      baseLabel = `vt${textIndex}`;
      textIndex += 1;
    }
  }

  // 字幕
  const subPath = opts.subtitles ?? project.subs?.path;
  if (subPath) {
    const abs = absOf(opts.workspace, subPath);
    const offset = project.subs?.offset ?? 0;
    const subSize = Math.max(16, Math.round(H * 0.06));
    const style = `FontName=Noto Sans CJK SC,Fontsize=${subSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BorderStyle=1,Outline=2,Shadow=0,MarginV=${Math.round(H * 0.05)}`;
    const timing = offset ? `:setpts=PTS+${offset}/TB` : '';
    filters.push(`[${baseLabel}]subtitles='${filterPath(abs)}':force_style='${style}'${timing}[vsub]`);
    baseLabel = 'vsub';
  }

  // 音频：A* 轨道 + 视频片段自带声音
  const audioParts: string[] = [];
  let audioIndex = 0;
  const pushAudio = async (file: string, inSec: number, spanSec: number, atSec: number, speed: number, volume: number, loop: boolean) => {
    const abs = absOf(opts.workspace, file);
    const idx = loop
      ? addInput(abs, ['-stream_loop', '-1', '-ss', String(round3(inSec)), '-t', String(round3(spanSec))])
      : addInput(abs, ['-ss', String(round3(inSec)), '-t', String(round3(spanSec))]);
    const tempo = tempoChain(speed);
    const delay = Math.round(atSec * 1000);
    filters.push(
      `[${idx}:a]atrim=0:${round3(spanSec)},asetpts=PTS-STARTPTS${tempo ? `,${tempo}` : ''},volume=${volume},adelay=${delay}|${delay}[a${audioIndex}]`,
    );
    audioParts.push(`[a${audioIndex}]`);
    audioIndex += 1;
  };

  for (const t of project.tracks.filter((x) => x.kind === 'audio' && !x.muted)) {
    for (const el of t.elements) {
      const probed = await probeOf(el.src!);
      if (!probed.hasAudio) continue;
      const span = el.loop ? round3(Math.max(0.1, duration - el.at)) : el.dur * (el.speed ?? 1);
      await pushAudio(el.src!, el.in, span, el.at, el.speed ?? 1, el.volume ?? 1, Boolean(el.loop));
    }
  }
  for (const t of videoTracks) {
    if (t.muted) continue;
    for (const el of t.elements) {
      if (el.muted || el.kind !== 'video') continue;
      const probed = await probeOf(el.src!);
      if (!probed.hasAudio) continue;
      await pushAudio(el.src!, el.in, el.dur * (el.speed ?? 1), el.at, el.speed ?? 1, el.volume ?? 1, false);
    }
  }

  let hasAudio = false;
  if (audioParts.length) {
    hasAudio = true;
    if (audioParts.length === 1) {
      filters.push(`${audioParts[0]}alimiter=limit=0.95[amix]`);
    } else {
      filters.push(`${audioParts.join('')}amix=inputs=${audioParts.length}:normalize=0:dropout_transition=0,alimiter=limit=0.95[amix]`);
    }
  }

  for (const chunk of inputArgs) args.push(...chunk);
  args.push('-filter_complex', filters.join(';'), '-map', `[${baseLabel}]`);
  if (hasAudio) args.push('-map', '[amix]', '-c:a', 'aac', '-b:a', opts.preview ? '96k' : '192k');
  args.push('-t', String(duration));
  args.push('-c:v', 'libx264', '-preset', opts.preview ? 'ultrafast' : 'veryfast', '-crf', opts.preview ? '28' : '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', opts.out);
  return { args, duration, inputs: inputs.length, hasAudio, temp: tempFiles };
}

function tempoChain(speed: number): string {
  if (Math.abs(speed - 1) < 0.001) return '';
  const parts: string[] = [];
  let left = speed;
  while (left > 2) {
    parts.push('atempo=2');
    left /= 2;
  }
  while (left < 0.5) {
    parts.push('atempo=0.5');
    left /= 0.5;
  }
  parts.push(`atempo=${round3(left)}`);
  return parts.join(',');
}

/** #ffffff / rgba(0,0,0,0.45) → drawtext 认的 0xRRGGBB@0.45 */
function cssColor(value: string): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex) return `0x${hex[1]!.toUpperCase()}`;
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(value.trim());
  if (rgba) {
    const to = (n: string) => Number(n).toString(16).padStart(2, '0').toUpperCase();
    const alpha = rgba[4] !== undefined ? `@${Number(rgba[4])}` : '';
    return `0x${to(rgba[1]!)}${to(rgba[2]!)}${to(rgba[3]!)}${alpha}`;
  }
  return 'white';
}

export async function renderProject(project: EditProject, opts: RenderOptions): Promise<{ plan: RenderPlan; stderr: string }> {
  const plan = await planRender(project, opts);
  try {
    return { plan, stderr: await runFfmpeg(plan, opts) };
  } finally {
    for (const file of plan.temp) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* 临时文件删不掉不影响成片 */
      }
    }
  }
}

function runFfmpeg(plan: RenderPlan, opts: RenderOptions): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    const child = spawn('ffmpeg', plan.args, { stdio: ['ignore', 'ignore', 'pipe'], cwd: opts.workspace });
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20 * 60_000);
    const onAbort = () => child.kill('SIGKILL');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (d: Buffer) => {
      const text = d.toString('utf8');
      err += text;
      if (err.length > 32_000) err = err.slice(-16_000);
      opts.onProgress?.(text.trim().split('\n').pop() ?? '');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolvePromise(err);
      else reject(new Error(`ffmpeg 失败（退出码 ${code}）：${err.slice(-800)}`));
    });
  });
}

/* ------------------------------------------------------------------ */
/* SRT                                                                  */
/* ------------------------------------------------------------------ */

export interface Cue {
  start: number;
  end: number;
  text: string;
}

/** 解析 SRT（FunASR / whisper 都出这个）；返回秒为单位的 cue 列表 */
export function parseSrt(raw: string): Cue[] {
  const blocks = raw.replace(/\r\n/g, '\n').split(/\n{2,}/);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim().length);
    if (!lines.length) continue;
    const time = lines.find((l) => /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(l));
    if (!time) continue;
    const m = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(time);
    if (!m) continue;
    const toSec = (h: string, mnt: string, s: string, ms: string) =>
      Number(h) * 3600 + Number(mnt) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;
    const start = toSec(m[1]!, m[2]!, m[3]!, m[4]!);
    const end = toSec(m[5]!, m[6]!, m[7]!, m[8]!);
    const text = lines
      .filter((l) => !/^\d+$/.test(l.trim()) && !/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(l))
      .join(' ')
      .trim();
    if (text) cues.push({ start, end, text });
  }
  return cues;
}

/** cue 列表 → SRT（ASR 时间戳是毫秒） */
export function buildSrt(segments: Array<{ startMs: number; endMs: number; text: string }>): string {
  const stamp = (ms: number) => {
    const total = Math.max(0, Math.round(ms));
    const h = Math.floor(total / 3_600_000);
    const m = Math.floor((total % 3_600_000) / 60_000);
    const s = Math.floor((total % 60_000) / 1000);
    const milli = total % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`;
  };
  return segments
    .map((seg, i) => `${i + 1}\n${stamp(seg.startMs)} --> ${stamp(seg.endMs)}\n${seg.text.trim()}\n`)
    .join('\n');
}

/** 一组 cue → 时间线文字片段（没有字幕滤镜时的兜底，也方便逐句改） */
export function cuesToTextOps(cues: Cue[], opts: { maxChars?: number } = {}): unknown[] {
  const maxChars = opts.maxChars ?? 18;
  return cues.map((c) => {
    const text = c.text.length > maxChars * 2 ? c.text.slice(0, maxChars * 2) : c.text;
    return { op: 'text', text, at: round3(c.start), dur: round3(Math.max(0.4, c.end - c.start)), size: 36 };
  });
}

/* ------------------------------------------------------------------ */
/* 杂项                                                                 */
/* ------------------------------------------------------------------ */

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function even(n: number, min: number): number {
  const v = Math.max(min, Math.round(Number.isFinite(n) ? n : min));
  return v % 2 === 0 ? v : v + 1;
}

export function relTo(workspace: string, file: string): string {
  return relative(workspace, file).split(/[\\/]/).join('/');
}