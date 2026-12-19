/**
 * Computer use：看屏幕（截图）+ 操作鼠标键盘。
 *
 * 设计参考两个开源的 Skydive 复刻：
 * - freefall（walidboulanouar/freefall）：一行一条命令的动作语法（click x y / type "..." /
 *   press ctrl+l / wait 500 …）、坐标以截图像素为准并按 frame 缩放、dry-run；
 * - opensky（saadkamal/opensky）：macOS / Windows / Linux 三端统一的桌面驱动层。
 *
 * 这里不引任何 npm 依赖：三个平台各自用系统自带能力——
 * - Windows：PowerShell + user32（SendInput / SetCursorPos / mouse_event）；
 * - macOS：screencapture 截图，osascript（JXA + CoreGraphics）注入事件；
 * - Linux：scrot / gnome-screenshot / import / grim 截图，xdotool 注入（X11）。
 *
 * 云端 headless 环境（没有 DISPLAY）会如实返回「不可用」和原因，不假装能用。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

export interface ComputerConfig {
  /** 总开关：GUYS_COMPUTER=0 关闭（不注册工具、不注入提示词） */
  enabled: boolean;
  /** 试运行：只解析并记录动作，不真正动鼠标键盘（GUYS_COMPUTER_DRY_RUN=1） */
  dryRun: boolean;
}

function envOf(e: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = e[key];
  return v && v.trim().length > 0 ? v.trim() : undefined;
}

export function computerConfigFromEnv(e: NodeJS.ProcessEnv = process.env): ComputerConfig {
  return {
    enabled: envOf(e, 'GUYS_COMPUTER') !== '0',
    dryRun: envOf(e, 'GUYS_COMPUTER_DRY_RUN') === '1',
  };
}

export class ComputerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComputerError';
  }
}

/* ------------------------------------------------------------------ */
/* 环境探测                                                            */
/* ------------------------------------------------------------------ */

export interface ComputerEnvironment {
  platform: string;
  /** 截图 + 输入都具备才为 true */
  available: boolean;
  /** 图形会话标识（DISPLAY / WAYLAND_DISPLAY / desktop） */
  display: string;
  /** 可用的截图后端（按尝试顺序） */
  screenshotBackends: string[];
  /** 输入注入后端（xdotool / jxa / powershell），没有则 null */
  inputBackend: string | null;
  reason?: string;
}

/** 不启动子进程，直接在 PATH 里找可执行文件（Windows 会补 .exe/.cmd/.bat） */
export function findCommand(
  bin: string,
  envPath: string = process.env.PATH ?? '',
  platform: NodeJS.Platform = process.platform,
): string | null {
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = envPath.split(platform === 'win32' ? ';' : ':');
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = resolve(dir, `${bin}${ext}`);
      try {
        if (existsSync(full) && statSync(full).isFile()) return full;
      } catch {
        // 目录不可读就跳过
      }
    }
  }
  return null;
}

export function computerEnvironment(
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    has?: (bin: string) => boolean;
  } = {},
): ComputerEnvironment {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const has = opts.has ?? ((bin: string) => Boolean(findCommand(bin, env.PATH ?? '', platform)));

  if (platform === 'win32') {
    const shell = has('powershell') ? 'powershell' : has('pwsh') ? 'pwsh' : null;
    return {
      platform,
      available: Boolean(shell),
      display: 'desktop',
      screenshotBackends: shell ? [shell] : [],
      inputBackend: shell,
      reason: shell ? undefined : '没找到 PowerShell（Windows 自带的 powershell.exe 不在 PATH 里）',
    };
  }

  if (platform === 'darwin') {
    const shot = has('screencapture');
    const input = has('osascript');
    return {
      platform,
      available: shot && input,
      display: 'desktop',
      screenshotBackends: shot ? ['screencapture'] : [],
      inputBackend: input ? 'osascript-jxa' : null,
      reason: shot && input ? undefined : '缺少系统命令 screencapture / osascript（macOS 自带，不应缺失）',
    };
  }

  // Linux 及其他类 Unix：需要图形会话 + 截图工具 + xdotool
  const display = env.DISPLAY || env.WAYLAND_DISPLAY || '';
  const x11 = Boolean(env.DISPLAY);
  const wayland = Boolean(env.WAYLAND_DISPLAY);
  const shotTools = x11
    ? ['scrot', 'gnome-screenshot', 'import', 'spectacle'].filter(has)
    : wayland
      ? ['grim', 'spectacle'].filter(has)
      : [];
  const inputBackend = x11 && has('xdotool') ? 'xdotool' : null;
  const reasons: string[] = [];
  if (!display) {
    reasons.push('没有图形会话（DISPLAY / WAYLAND_DISPLAY 都为空；当前机器是无桌面的服务器或容器）');
  } else if (shotTools.length === 0) {
    reasons.push('没找到截图工具（Linux 需要 scrot / gnome-screenshot / ImageMagick 的 import / grim 之一）');
  }
  if (display && !inputBackend) {
    reasons.push(
      wayland && !x11
        ? '纯 Wayland 会话暂不支持键鼠注入（需要 X11 的 xdotool）'
        : '没找到 xdotool（键鼠注入依赖它：sudo apt install xdotool）',
    );
  }
  const available = Boolean(display) && shotTools.length > 0 && Boolean(inputBackend);
  return {
    platform,
    available,
    display: display || 'none',
    screenshotBackends: shotTools,
    inputBackend,
    reason: available ? undefined : reasons.join('；') || '桌面能力不可用',
  };
}

/** 给 status / API 的能力快照（不改动原对象） */
export function computerCapabilities(config: ComputerConfig, env?: ComputerEnvironment) {
  const e = env ?? computerEnvironment();
  return {
    enabled: config.enabled,
    dryRun: config.dryRun,
    platform: e.platform,
    available: e.available,
    display: e.display,
    screenshotBackends: e.screenshotBackends,
    inputBackend: e.inputBackend,
    reason: e.reason,
  };
}

/** 注入系统提示词的桌面操作说明；不可用时明确告诉模型别调用 */
export function computerPrompt(env: ComputerEnvironment = computerEnvironment(), dryRun = false): string {
  if (!env.available) {
    return [
      '## 操作桌面',
      `当前环境不具备桌面操作能力（${env.reason ?? '未知原因'}）。不要调用 computer.screen / computer.act；`,
      '需要桌面交互时直接向用户说明这一限制，改用 shell.run 等可用工具完成任务。',
    ].join('\n');
  }
  const shortcuts =
    env.platform === 'darwin'
      ? '- 快捷键用 cmd（在 press 里写 meta）：meta+space 聚焦搜索，meta+l 地址栏，meta+t 新标签页，meta+tab 切应用。'
      : env.platform === 'win32'
        ? '- 快捷键用 ctrl：press win 打开开始菜单，ctrl+l 地址栏，ctrl+t 新标签页，alt+tab 切应用。'
        : '- 快捷键用 ctrl：press super（或 meta）打开应用搜索，ctrl+l 地址栏，ctrl+t 新标签页，alt+tab 切应用。';
  return [
    '## 操作桌面（computer.screen / computer.act）',
    '- 先用 computer.screen 截取当前屏幕：截图会作为图片直接发给你，同时返回像素宽高与保存路径。',
    '- 看清界面后再用 computer.act，actions 是字符串数组，每个元素一条命令，按顺序执行：',
    '  `click x y [left|right|middle] [xN]`、`double x y`、`move x y`、`drag x1 y1 x2 y2`、`scroll x y dx dy`（dy>0 向下）、`type "文本"`、`press ctrl+l`、`wait 500`、`open "应用/网址/路径"`',
    '- 坐标是截图像素，左上角为 (0,0)。点击前不确定位置就先截图；输入前先确认输入框已聚焦。',
    '- 一次只做一个明确的小目标：点按钮 → computer.screen 确认 → 再输入；不要不动眼就连续盲操作。',
    '- 这是用户真实的桌面：不点未知弹窗、不确认支付/删除类对话框、不输入密码或密钥；不确定就停下来问用户。',
    shortcuts,
    ...(dryRun ? ['- 当前为试运行（dry-run）：computer.act 只解析并记录动作，不会真正操作鼠标键盘。'] : []),
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* 动作语法（一行一条命令）                                             */
/* ------------------------------------------------------------------ */

export type MouseButton = 'left' | 'right' | 'middle';

export type ComputerCommand =
  | { verb: 'move'; x: number; y: number }
  | { verb: 'click'; x: number; y: number; button: MouseButton; count: number }
  | { verb: 'drag'; from: { x: number; y: number }; to: { x: number; y: number }; button: MouseButton }
  | { verb: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { verb: 'type'; text: string }
  | { verb: 'press'; keys: string[] }
  | { verb: 'wait'; ms: number }
  | { verb: 'open'; target: string };

const NUMBER_RE = /^-?\d+(?:\.\d+)?$/;
const MAX_SCROLL_STEPS = 50;

const VERB_ALIASES: Record<string, string> = {
  doubleclick: 'double',
  double_click: 'double',
  dblclick: 'double',
  dbl: 'double',
  rightclick: 'right',
  right_click: 'right',
  rclick: 'right',
  leftclick: 'click',
  left_click: 'click',
  mousemove: 'move',
  mouse_move: 'move',
  hover: 'move',
  key: 'press',
  hotkey: 'press',
  keypress: 'press',
  shortcut: 'press',
  sleep: 'wait',
  delay: 'wait',
  pause: 'wait',
  launch: 'open',
  open_app: 'open',
  type_text: 'type',
};

const KEY_ALIASES: Record<string, string> = {
  return: 'enter',
  esc: 'escape',
  control: 'ctrl',
  cmd: 'meta',
  command: 'meta',
  win: 'meta',
  windows: 'meta',
  super: 'meta',
  option: 'alt',
  opt: 'alt',
  del: 'delete',
  ins: 'insert',
  pgup: 'pageup',
  pgdn: 'pagedown',
  spacebar: 'space',
  bs: 'backspace',
};

const NAMED_KEYS = new Set<string>([
  'enter', 'tab', 'escape', 'space', 'backspace', 'delete', 'insert', 'home', 'end',
  'pageup', 'pagedown', 'up', 'down', 'left', 'right',
  'ctrl', 'shift', 'alt', 'meta',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);
const PUNCT_KEYS = new Set(['-', '=', '[', ']', '\\', ';', "'", ',', '.', '/', '`']);

export function normalizeKey(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (!lower) throw new ComputerError('press 缺少按键名');
  const mapped = KEY_ALIASES[lower] ?? lower;
  if (NAMED_KEYS.has(mapped)) return mapped;
  if (/^[a-z0-9]$/.test(mapped)) return mapped;
  if (PUNCT_KEYS.has(mapped)) return mapped;
  throw new ComputerError(`不认识的按键：${raw}`);
}

/** 词法切分：支持双/单引号、弯引号、反斜杠转义，逗号视作分隔符（容忍 `click 10, 20`） */
export function tokenizeLine(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let open = false;
  const closes: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’' };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < text.length) {
        const n = text[++i]!;
        cur += n === 'n' ? '\n' : n === 't' ? '\t' : n;
        open = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        open = true;
        continue;
      }
      cur += ch;
      open = true;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '“' || ch === '‘') {
      quote = closes[ch]!;
      open = true;
      continue;
    }
    if (/\s/.test(ch) || ch === ',') {
      if (open || cur) {
        out.push(cur);
        cur = '';
        open = false;
      }
      continue;
    }
    cur += ch;
    open = true;
  }
  if (quote) throw new ComputerError('引号没有闭合');
  if (open || cur) out.push(cur);
  return out;
}

function num(tok: string | undefined, what: string): number {
  if (tok === undefined || !NUMBER_RE.test(tok)) {
    throw new ComputerError(`${what} 需要一个数字，收到 ${tok === undefined ? '（空）' : `「${tok}」`}`);
  }
  return Number(tok);
}

function coord(tok: string | undefined, what: string): number {
  const v = Math.round(num(tok, what));
  if (v < 0) throw new ComputerError(`${what} 不能是负数（坐标以截图左上角为原点）`);
  return v;
}

function buttonOf(tok: string): MouseButton | null {
  const l = tok.toLowerCase();
  if (l === 'left' || l === 'right' || l === 'middle') return l;
  if (l === 'center') return 'middle';
  return null;
}

/** 解析一条命令；任何不合语法的地方抛 ComputerError（调用方据此在动手前整体拒掉） */
export function parseComputerCommand(rawLine: string): ComputerCommand {
  let line = String(rawLine ?? '').trim();
  line = line.replace(/^[-*•]\s+/, '').replace(/^\d+[.)、]\s*/, '').replace(/^`+|`+$/g, '').replace(/[;；]\s*$/, '').trim();
  if (!line) throw new ComputerError('空命令');

  let verb = '';
  let rest = '';
  // 容忍函数式写法：click(10, 20) / type("hi")
  const call = /^([a-zA-Z_][\w]*)\s*\((.*)\)\s*$/.exec(line);
  if (call) {
    verb = call[1]!.toLowerCase();
    rest = call[2]!.trim();
  } else {
    const m = /^([a-zA-Z_][\w]*)\s*(.*)$/.exec(line);
    if (!m) throw new ComputerError(`看不懂的命令：${rawLine}`);
    verb = m[1]!.toLowerCase();
    rest = m[2]!.trim();
  }
  verb = VERB_ALIASES[verb] ?? verb;

  if (verb === 'type') {
    if (!rest) throw new ComputerError('type 缺少要输入的文字');
    if (/^["'“‘]/.test(rest)) {
      const tokens = tokenizeLine(rest);
      if (tokens.length !== 1) throw new ComputerError('type 的引号后有多余内容');
      return { verb: 'type', text: tokens[0] ?? '' };
    }
    return { verb: 'type', text: rest };
  }

  if (verb === 'open') {
    if (!rest) throw new ComputerError('open 缺少目标（应用名 / 网址 / 路径）');
    const tokens = tokenizeLine(rest);
    return { verb: 'open', target: tokens.join(' ') };
  }

  if (verb === 'press') {
    if (!rest) throw new ComputerError('press 缺少按键（例如 press ctrl+l 或 press enter）');
    const keys = rest
      .split(/[+\s]+/)
      .map((k) => k.trim())
      .filter(Boolean)
      .map(normalizeKey);
    if (keys.length === 0) throw new ComputerError('press 缺少按键');
    return { verb: 'press', keys };
  }

  const tokens = tokenizeLine(rest);

  switch (verb) {
    case 'move': {
      if (tokens.length !== 2) throw new ComputerError('move 需要 2 个坐标：move x y');
      return { verb: 'move', x: coord(tokens[0], 'x'), y: coord(tokens[1], 'y') };
    }
    case 'click':
    case 'double':
    case 'right': {
      if (tokens.length < 2) throw new ComputerError(`${verb} 需要坐标：${verb} x y`);
      const x = coord(tokens[0], 'x');
      const y = coord(tokens[1], 'y');
      let button: MouseButton = verb === 'right' ? 'right' : 'left';
      let count = verb === 'double' ? 2 : 1;
      for (const t of tokens.slice(2)) {
        const b = buttonOf(t);
        if (b) {
          button = b;
          continue;
        }
        const n = /^x?(\d+)$/i.exec(t);
        if (n) {
          count = Math.max(1, Math.min(10, Number(n[1])));
          continue;
        }
        throw new ComputerError(`${verb} 看不懂参数「${t}」`);
      }
      return { verb: 'click', x, y, button, count };
    }
    case 'drag': {
      if (tokens.length < 4) throw new ComputerError('drag 需要 4 个坐标：drag x1 y1 x2 y2');
      let button: MouseButton = 'left';
      for (const t of tokens.slice(4)) {
        const b = buttonOf(t);
        if (!b) throw new ComputerError(`drag 看不懂参数「${t}」`);
        button = b;
      }
      return {
        verb: 'drag',
        from: { x: coord(tokens[0], 'x1'), y: coord(tokens[1], 'y1') },
        to: { x: coord(tokens[2], 'x2'), y: coord(tokens[3], 'y2') },
        button,
      };
    }
    case 'scroll': {
      if (tokens.length !== 3 && tokens.length !== 4) {
        throw new ComputerError('scroll 需要 3 或 4 个数字：scroll x y dy 或 scroll x y dx dy');
      }
      const x = coord(tokens[0], 'x');
      const y = coord(tokens[1], 'y');
      let dx = 0;
      let dy = 0;
      if (tokens.length === 3) {
        dy = Math.round(num(tokens[2], 'dy'));
      } else {
        dx = Math.round(num(tokens[2], 'dx'));
        dy = Math.round(num(tokens[3], 'dy'));
      }
      const clamp = (v: number) => Math.max(-MAX_SCROLL_STEPS, Math.min(MAX_SCROLL_STEPS, v));
      return { verb: 'scroll', x, y, dx: clamp(dx), dy: clamp(dy) };
    }
    case 'wait': {
      if (tokens.length !== 1) throw new ComputerError('wait 需要一个毫秒数：wait 500');
      const ms = Math.max(0, Math.min(30_000, Math.round(num(tokens[0], '毫秒'))));
      return { verb: 'wait', ms };
    }
    default:
      throw new ComputerError(`不支持的动作「${verb}」`);
  }
}

export function formatComputerCommand(cmd: ComputerCommand): string {
  switch (cmd.verb) {
    case 'move':
      return `move ${cmd.x} ${cmd.y}`;
    case 'click':
      return `click ${cmd.x} ${cmd.y}${cmd.button === 'left' ? '' : ` ${cmd.button}`}${cmd.count > 1 ? ` x${cmd.count}` : ''}`;
    case 'drag':
      return `drag ${cmd.from.x} ${cmd.from.y} ${cmd.to.x} ${cmd.to.y}${cmd.button === 'left' ? '' : ` ${cmd.button}`}`;
    case 'scroll':
      return `scroll ${cmd.x} ${cmd.y} ${cmd.dx} ${cmd.dy}`;
    case 'type':
      return `type ${JSON.stringify(cmd.text)}`;
    case 'press':
      return `press ${cmd.keys.join('+')}`;
    case 'wait':
      return `wait ${cmd.ms}`;
    case 'open':
      return `open ${JSON.stringify(cmd.target)}`;
  }
}

/* ------------------------------------------------------------------ */
/* 驱动接口                                                            */
/* ------------------------------------------------------------------ */

export interface ShotInfo {
  path: string;
  width: number;
  height: number;
  /** 截图像素 / 逻辑坐标 的倍率（Retina 为 2；坐标统一用截图像素，驱动内部换算） */
  scale: number;
  screenWidth: number;
  screenHeight: number;
  backend: string;
  at: number;
}

export interface ActResult {
  backend: string;
  executed: string[];
  dryRun?: boolean;
}

export interface ComputerDriver {
  readonly platform: NodeJS.Platform;
  environment(): ComputerEnvironment;
  screenshot(outPath: string): Promise<ShotInfo>;
  act(commands: ComputerCommand[], shot?: ShotInfo | null): Promise<ActResult>;
}

/** 解析 PNG 的 IHDR：宽高（不依赖任何图片库） */
export function parsePngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) if (buf[i] !== sig[i]) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height) return null;
  return { width, height };
}

interface RunResult {
  stdout: string;
  stderr: string;
}

function run(bin: string, args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(new ComputerError(`无法启动 ${bin}：${(err as Error).message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new ComputerError(`${bin} 超时（${opts.timeoutMs ?? 20_000}ms）`));
    }, opts.timeoutMs ?? 20_000);
    child.stdout?.on('data', (d) => (stdout += String(d)));
    child.stderr?.on('data', (d) => (stderr += String(d)));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ComputerError(`${bin} 启动失败：${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolvePromise({ stdout, stderr });
      else reject(new ComputerError(`${bin} 退出码 ${code}：${(stderr || stdout).trim().slice(0, 300)}`));
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

function ensureParent(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
}

function shotFileOk(file: string): boolean {
  try {
    if (!existsSync(file) || statSync(file).size < 32) return false;
    return parsePngSize(readFileSync(file)) !== null;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 平台键码表                                                          */
/* ------------------------------------------------------------------ */

/** Windows 虚拟键码（user32 VK_*） */
export function winVirtualKey(key: string): number {
  if (/^[a-z]$/.test(key)) return key.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(key)) return key.charCodeAt(0);
  const f = /^f(\d{1,2})$/.exec(key);
  if (f) {
    const n = Number(f[1]);
    if (n >= 1 && n <= 12) return 0x70 + n - 1;
  }
  const map: Record<string, number> = {
    enter: 0x0d, tab: 0x09, escape: 0x1b, space: 0x20, backspace: 0x08, delete: 0x2e,
    insert: 0x2d, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
    up: 0x26, down: 0x28, left: 0x25, right: 0x27,
    ctrl: 0x11, shift: 0x10, alt: 0x12, meta: 0x5b,
    '-': 0xbd, '=': 0xbb, '[': 0xdb, ']': 0xdd, '\\': 0xdc, ';': 0xba, "'": 0xde,
    ',': 0xbc, '.': 0xbe, '/': 0xbf, '`': 0xc0,
  };
  const vk = map[key];
  if (vk === undefined) throw new ComputerError(`Windows 不支持按键「${key}」`);
  return vk;
}

/** macOS 虚拟键码（ANSI US 布局） */
export function macKeycode(key: string): number {
  const map: Record<string, number> = {
    a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14,
    r: 15, y: 16, t: 17, '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24, '9': 25,
    '7': 26, '-': 27, '8': 28, '0': 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35,
    enter: 36, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47,
    tab: 48, space: 49, '`': 50, backspace: 51, escape: 53,
    f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
    home: 115, end: 119, pageup: 116, pagedown: 121, insert: 114, delete: 117,
    left: 123, right: 124, down: 125, up: 126,
    ctrl: 59, shift: 56, alt: 58, meta: 55,
  };
  const code = map[key];
  if (code === undefined) throw new ComputerError(`macOS 不支持按键「${key}」`);
  return code;
}

/** macOS CGEvent 修饰键掩码 */
export function macFlags(keys: string[]): number {
  let flags = 0;
  if (keys.includes('shift')) flags |= 1 << 17;
  if (keys.includes('ctrl')) flags |= 1 << 18;
  if (keys.includes('alt')) flags |= 1 << 19;
  if (keys.includes('meta')) flags |= 1 << 20;
  return flags;
}

/** xdotool 键名（X keysym 名字） */
export function x11KeyName(key: string): string {
  const map: Record<string, string> = {
    enter: 'Return', escape: 'Escape', tab: 'Tab', space: 'space', backspace: 'BackSpace',
    delete: 'Delete', insert: 'Insert', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next',
    up: 'Up', down: 'Down', left: 'Left', right: 'Right',
    ctrl: 'ctrl', shift: 'shift', alt: 'alt', meta: 'super',
  };
  if (map[key]) return map[key]!;
  if (/^f([1-9]|1[0-2])$/.test(key)) return key.toUpperCase();
  if (key.length === 1) return key;
  throw new ComputerError(`xdotool 不支持按键「${key}」`);
}

/* ------------------------------------------------------------------ */
/* 原生驱动                                                            */
/* ------------------------------------------------------------------ */

export class NativeComputerDriver implements ComputerDriver {
  readonly platform: NodeJS.Platform;
  private cachedEnv?: ComputerEnvironment;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform;
  }

  environment(): ComputerEnvironment {
    if (!this.cachedEnv) this.cachedEnv = computerEnvironment({ platform: this.platform });
    return this.cachedEnv;
  }

  async screenshot(outPath: string): Promise<ShotInfo> {
    ensureParent(outPath);
    rmSync(outPath, { force: true });
    if (this.platform === 'win32') return this.winScreenshot(outPath);
    if (this.platform === 'darwin') return this.macScreenshot(outPath);
    return this.linuxScreenshot(outPath);
  }

  async act(commands: ComputerCommand[], shot?: ShotInfo | null): Promise<ActResult> {
    if (commands.length === 0) return { backend: 'noop', executed: [] };
    const scale = shot && shot.scale > 0 ? shot.scale : 1;
    if (this.platform === 'win32') return this.winAct(commands);
    if (this.platform === 'darwin') return this.macAct(commands, scale);
    return this.linuxAct(commands);
  }

  /* -------------------------- Linux -------------------------- */

  private async linuxScreenshot(outPath: string): Promise<ShotInfo> {
    const env = this.environment();
    if (!env.display || env.display === 'none') {
      throw new ComputerError(env.reason ?? '没有图形会话，无法截图');
    }
    if (env.screenshotBackends.length === 0) {
      throw new ComputerError(env.reason ?? '没找到可用的截图工具');
    }
    const attempts: Array<{ name: string; args: string[] }> = [];
    for (const name of env.screenshotBackends) {
      if (name === 'scrot') attempts.push({ name, args: ['-o', outPath] });
      else if (name === 'gnome-screenshot') attempts.push({ name, args: ['-f', outPath] });
      else if (name === 'import') attempts.push({ name, args: ['-window', 'root', outPath] });
      else if (name === 'grim') attempts.push({ name, args: [outPath] });
      else if (name === 'spectacle') attempts.push({ name, args: ['-b', '-n', '-o', outPath] });
    }
    const errors: string[] = [];
    for (const a of attempts) {
      rmSync(outPath, { force: true });
      try {
        await run(a.name, a.args, { timeoutMs: 12_000 });
        if (shotFileOk(outPath)) {
          const size = parsePngSize(readFileSync(outPath))!;
          return {
            path: outPath,
            width: size.width,
            height: size.height,
            scale: 1,
            screenWidth: size.width,
            screenHeight: size.height,
            backend: a.name,
            at: Date.now(),
          };
        }
        errors.push(`${a.name}：没有产出有效 PNG`);
      } catch (err) {
        errors.push(`${a.name}：${(err as Error).message}`);
      }
    }
    throw new ComputerError(`截图失败：${errors.join('；')}。如果设置了 DISPLAY 却仍失败，请确认 X 服务在运行（例如 xdpyinfo 能连上）。`);
  }

  private async linuxAct(commands: ComputerCommand[]): Promise<ActResult> {
    const env = this.environment();
    const xdotool = env.inputBackend === 'xdotool' ? findCommand('xdotool') : null;
    if (!xdotool) {
      throw new ComputerError(env.reason ?? '键鼠注入不可用（需要 X11 会话 + xdotool）');
    }
    const executed: string[] = [];
    for (const cmd of commands) {
      executed.push(formatComputerCommand(cmd));
      switch (cmd.verb) {
        case 'move':
          await run(xdotool, ['mousemove', String(cmd.x), String(cmd.y)]);
          break;
        case 'click': {
          const btn = cmd.button === 'right' ? '3' : cmd.button === 'middle' ? '2' : '1';
          await run(xdotool, [
            'mousemove', String(cmd.x), String(cmd.y),
            'click', '--repeat', String(cmd.count), '--delay', '70', btn,
          ]);
          break;
        }
        case 'drag':
          await run(xdotool, [
            'mousemove', String(cmd.from.x), String(cmd.from.y),
            'mousedown', cmd.button === 'right' ? '3' : cmd.button === 'middle' ? '2' : '1',
            ...[1, 2, 3, 4].flatMap((i) => [
              'mousemove',
              String(Math.round(cmd.from.x + ((cmd.to.x - cmd.from.x) * i) / 4)),
              String(Math.round(cmd.from.y + ((cmd.to.y - cmd.from.y) * i) / 4)),
            ]),
            'mouseup', cmd.button === 'right' ? '3' : cmd.button === 'middle' ? '2' : '1',
          ]);
          break;
        case 'scroll': {
          const parts = ['mousemove', String(cmd.x), String(cmd.y)];
          const wheelBtn = (n: number, btn: number) => {
            if (n > 0) parts.push('click', '--repeat', String(n), '--delay', '18', String(btn));
          };
          if (cmd.dy !== 0) wheelBtn(Math.abs(cmd.dy), cmd.dy > 0 ? 5 : 4);
          if (cmd.dx !== 0) wheelBtn(Math.abs(cmd.dx), cmd.dx > 0 ? 7 : 6);
          if (parts.length > 3) await run(xdotool, parts);
          break;
        }
        case 'type':
          await run(xdotool, ['type', '--delay', '8', '--clearmodifiers', '--', cmd.text], { timeoutMs: 60_000 });
          break;
        case 'press': {
          const combo = cmd.keys.map(x11KeyName).join('+');
          await run(xdotool, ['key', '--clearmodifiers', combo]);
          break;
        }
        case 'wait':
          await sleep(cmd.ms);
          break;
        case 'open':
          await openTarget('linux', cmd.target);
          break;
      }
      await sleep(12);
    }
    return { backend: 'xdotool', executed };
  }

  /* -------------------------- Windows -------------------------- */

  private async winScreenshot(outPath: string): Promise<ShotInfo> {
    const env = this.environment();
    if (!env.inputBackend) throw new ComputerError(env.reason ?? '没找到 PowerShell');
    const script = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      'try { Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public class GuysDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }\'; [GuysDpi]::SetProcessDPIAware() | Out-Null } catch {}',
      '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
      '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      '$g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)',
      `$bmp.Save('${psQuote(outPath)}', [System.Drawing.Imaging.ImageFormat]::Png)`,
      '$g.Dispose(); $bmp.Dispose()',
    ].join('\n');
    await run(env.inputBackend, ['-NoProfile', '-NonInteractive', '-EncodedCommand', psEncode(script)], { timeoutMs: 20_000 });
    if (!shotFileOk(outPath)) throw new ComputerError('截图失败：PowerShell 没有产出有效 PNG');
    const size = parsePngSize(readFileSync(outPath))!;
    return {
      path: outPath,
      width: size.width,
      height: size.height,
      scale: 1,
      screenWidth: size.width,
      screenHeight: size.height,
      backend: 'powershell',
      at: Date.now(),
    };
  }

  private async winAct(commands: ComputerCommand[]): Promise<ActResult> {
    const env = this.environment();
    if (!env.inputBackend) throw new ComputerError(env.reason ?? '没找到 PowerShell');
    const plan: Array<Record<string, unknown>> = [];
    for (const cmd of commands) {
      switch (cmd.verb) {
        case 'move':
          plan.push({ v: 'move', x: cmd.x, y: cmd.y });
          break;
        case 'click':
          plan.push({ v: 'click', x: cmd.x, y: cmd.y, b: cmd.button, n: cmd.count });
          break;
        case 'drag':
          plan.push({ v: 'drag', x1: cmd.from.x, y1: cmd.from.y, x2: cmd.to.x, y2: cmd.to.y });
          break;
        case 'scroll':
          plan.push({ v: 'scroll', x: cmd.x, y: cmd.y, dx: cmd.dx, dy: cmd.dy });
          break;
        case 'type':
          plan.push({ v: 'type', text: cmd.text });
          break;
        case 'press':
          plan.push({ v: 'press', keys: cmd.keys.map(winVirtualKey) });
          break;
        case 'wait':
          plan.push({ v: 'wait', ms: cmd.ms });
          break;
        case 'open':
          plan.push({ v: 'open', target: cmd.target });
          break;
      }
    }
    const payload = Buffer.from(JSON.stringify(plan), 'utf8').toString('base64');
    const script = `${WIN_INPUT_CSHARP}\n${WIN_INPUT_RUNNER.replace('__PLAN__', payload)}`;
    await run(env.inputBackend, ['-NoProfile', '-NonInteractive', '-EncodedCommand', psEncode(script)], { timeoutMs: 90_000 });
    return { backend: 'powershell', executed: commands.map(formatComputerCommand) };
  }

  /* -------------------------- macOS -------------------------- */

  private async macScreenshot(outPath: string): Promise<ShotInfo> {
    if (!findCommand('screencapture')) throw new ComputerError('没找到 screencapture');
    await run('screencapture', ['-x', '-t', 'png', outPath], { timeoutMs: 12_000 });
    if (!shotFileOk(outPath)) throw new ComputerError('截图失败：screencapture 没有产出有效 PNG（请在 系统设置 → 隐私与安全性 → 屏幕录制 里授权 Guys）');
    const size = parsePngSize(readFileSync(outPath))!;
    let screenWidth = size.width;
    let screenHeight = size.height;
    try {
      const r = await run('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'], { timeoutMs: 5000 });
      const nums = (r.stdout.match(/-?\d+/g) ?? []).map(Number);
      if (nums.length >= 4 && nums[2]! > 0 && nums[3]! > 0) {
        screenWidth = nums[2]!;
        screenHeight = nums[3]!;
      }
    } catch {
      // 拿不到逻辑尺寸就按 1x 处理
    }
    const scale = Math.max(1, Math.min(4, Math.round((size.width / screenWidth) * 100) / 100));
    return {
      path: outPath,
      width: size.width,
      height: size.height,
      scale,
      screenWidth,
      screenHeight,
      backend: 'screencapture',
      at: Date.now(),
    };
  }

  private async macAct(commands: ComputerCommand[], scale: number): Promise<ActResult> {
    if (!findCommand('osascript')) throw new ComputerError('没找到 osascript');
    const lx = (v: number) => Math.round(v / scale);
    const jxa: Array<Record<string, unknown>> = [];
    const flush = async () => {
      if (jxa.length === 0) return;
      await run('osascript', ['-l', 'JavaScript', '-e', MAC_JXA, JSON.stringify(jxa.splice(0, jxa.length))], { timeoutMs: 60_000 });
    };
    for (const cmd of commands) {
      switch (cmd.verb) {
        case 'move':
          jxa.push({ v: 'move', x: lx(cmd.x), y: lx(cmd.y) });
          break;
        case 'click':
          jxa.push({ v: 'click', x: lx(cmd.x), y: lx(cmd.y), b: cmd.button, n: cmd.count });
          break;
        case 'drag':
          jxa.push({ v: 'drag', x1: lx(cmd.from.x), y1: lx(cmd.from.y), x2: lx(cmd.to.x), y2: lx(cmd.to.y), b: cmd.button });
          break;
        case 'scroll':
          jxa.push({ v: 'scroll', x: lx(cmd.x), y: lx(cmd.y), dx: cmd.dx, dy: cmd.dy });
          break;
        case 'press': {
          const flags = macFlags(cmd.keys);
          const main = cmd.keys.filter((k) => !['ctrl', 'shift', 'alt', 'meta'].includes(k));
          const vks = (main.length > 0 ? main : cmd.keys).map(macKeycode);
          jxa.push({ v: 'press', vks, flags });
          break;
        }
        case 'wait':
          jxa.push({ v: 'wait', ms: cmd.ms });
          break;
        case 'type': {
          // 用剪贴板 + cmd+v 输入任意文字（中文、emoji、换行都可靠）
          await flush();
          await run('pbcopy', [], { input: cmd.text, timeoutMs: 5000 });
          jxa.push({ v: 'press', vks: [macKeycode('v')], flags: macFlags(['meta']) });
          await flush();
          break;
        }
        case 'open':
          await flush();
          await openTarget('darwin', cmd.target);
          break;
      }
    }
    await flush();
    return { backend: 'osascript-jxa', executed: commands.map(formatComputerCommand) };
  }
}

export function createComputerDriver(): ComputerDriver {
  return new NativeComputerDriver();
}

/** 用系统默认程序打开网址 / 文件 / 文件夹 */
async function openTarget(platform: NodeJS.Platform, target: string): Promise<void> {
  if (!target.trim()) throw new ComputerError('open 缺少目标');
  if (platform === 'darwin') {
    await run('open', [target], { timeoutMs: 15_000 });
    return;
  }
  if (platform === 'win32') {
    const script = `Start-Process -FilePath '${psQuote(target)}'`;
    const shell = findCommand('powershell') ?? findCommand('pwsh');
    if (!shell) throw new ComputerError('没找到 PowerShell');
    await run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', psEncode(script)], { timeoutMs: 15_000 });
    return;
  }
  const opener = findCommand('xdg-open');
  if (!opener) throw new ComputerError('没找到 xdg-open（无法打开应用/网址/路径）');
  await run(opener, [target], { timeoutMs: 15_000 });
}

/** PowerShell 单引号字符串转义 */
function psQuote(text: string): string {
  return text.replace(/'/g, "''");
}

/** PowerShell -EncodedCommand：UTF-16LE + base64 */
function psEncode(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const WIN_INPUT_RUNNER = `$ErrorActionPreference = "Stop"
[GuysInput]::Init()
$plan = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('__PLAN__')) | ConvertFrom-Json
foreach ($c in $plan) {
  switch ($c.v) {
    'move'   { [GuysInput]::Move([int]$c.x, [int]$c.y) }
    'click'  { [GuysInput]::Move([int]$c.x, [int]$c.y); [GuysInput]::Click([string]$c.b, [int]$c.n) }
    'drag'   { [GuysInput]::Drag([int]$c.x1, [int]$c.y1, [int]$c.x2, [int]$c.y2) }
    'scroll' { [GuysInput]::Move([int]$c.x, [int]$c.y); [GuysInput]::Scroll([int]$c.dx, [int]$c.dy) }
    'type'   { [GuysInput]::TypeText([string]$c.text) }
    'press'  { $vks = @(); foreach ($k in $c.keys) { $vks += [int]$k }; [GuysInput]::Combo([int[]]$vks) }
    'wait'   { Start-Sleep -Milliseconds ([int]$c.ms) }
    'open'   { Start-Process -FilePath ([string]$c.target) }
  }
}`;

const WIN_INPUT_CSHARP = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class GuysInput {
  [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004, RIGHTDOWN = 0x0008, RIGHTUP = 0x0010;
  const uint MIDDLEDOWN = 0x0020, MIDDLEUP = 0x0040, WHEEL = 0x0800, HWHEEL = 0x1000;
  const uint KEYUP = 0x0002, UNICODE = 0x0004;

  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit, Size = 40)] struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MOUSEINPUT mi; [FieldOffset(8)] public KEYBDINPUT ki; }

  public static void Init() { try { SetProcessDPIAware(); } catch {} }
  public static void Move(int x, int y) { SetCursorPos(x, y); System.Threading.Thread.Sleep(12); }
  static void Mouse(uint down, uint up, int count) {
    for (int i = 0; i < count; i++) {
      mouse_event(down, 0, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(25);
      mouse_event(up, 0, 0, 0, UIntPtr.Zero);
      if (i + 1 < count) System.Threading.Thread.Sleep(70);
    }
  }
  public static void Click(string button, int count) {
    if (button == "right") Mouse(RIGHTDOWN, RIGHTUP, count);
    else if (button == "middle") Mouse(MIDDLEDOWN, MIDDLEUP, count);
    else Mouse(LEFTDOWN, LEFTUP, count);
  }
  public static void Drag(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1); System.Threading.Thread.Sleep(30);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    int steps = 24;
    for (int i = 1; i <= steps; i++) {
      SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
      System.Threading.Thread.Sleep(8);
    }
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }
  public static void Scroll(int dx, int dy) {
    if (dy != 0) mouse_event(WHEEL, 0, 0, -dy * 120, UIntPtr.Zero);
    if (dx != 0) mouse_event(HWHEEL, 0, 0, dx * 120, UIntPtr.Zero);
  }
  static void Key(ushort vk, bool up) {
    INPUT inp = new INPUT(); inp.type = 1; inp.ki.wVk = vk; inp.ki.wScan = 0;
    inp.ki.dwFlags = up ? KEYUP : 0;
    SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void Combo(int[] vks) {
    foreach (int vk in vks) { Key((ushort)vk, false); System.Threading.Thread.Sleep(15); }
    for (int i = vks.Length - 1; i >= 0; i--) { Key((ushort)vks[i], true); System.Threading.Thread.Sleep(10); }
  }
  static void Unicode(char ch) {
    INPUT inp = new INPUT(); inp.type = 1; inp.ki.wVk = 0; inp.ki.wScan = (ushort)ch; inp.ki.dwFlags = UNICODE;
    SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
    INPUT up = new INPUT(); up.type = 1; up.ki.wVk = 0; up.ki.wScan = (ushort)ch; up.ki.dwFlags = UNICODE | KEYUP;
    SendInput(1, new INPUT[] { up }, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void TypeText(string s) {
    foreach (char ch in s) {
      if (ch == '\\n') { Key(0x0D, false); Key(0x0D, true); }
      else if (ch == '\\t') { Key(0x09, false); Key(0x09, true); }
      else { Unicode(ch); System.Threading.Thread.Sleep(4); }
    }
  }
}
'@`;

/**
 * macOS 事件注入（JXA + CoreGraphics）。
 * 用法：osascript -l JavaScript -e <脚本> <JSON 动作数组>
 */
const MAC_JXA = `ObjC.import('CoreGraphics');
function run(argv) {
  var cmds = JSON.parse(argv[0]);
  function sleepMs(ms) { $.NSThread.sleepForTimeInterval(ms / 1000); }
  function post(ev) { if (ev) $.CGEventPost($.kCGHIDEventTap, ev); }
  function moveTo(x, y) {
    post($.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(x, y), $.kCGMouseButtonLeft));
    sleepMs(14);
  }
  function button(b) {
    if (b === 'right') return [$.kCGEventRightMouseDown, $.kCGEventRightMouseUp, $.kCGEventRightMouseDragged, $.kCGMouseButtonRight];
    if (b === 'middle') return [$.kCGEventOtherMouseDown, $.kCGEventOtherMouseUp, $.kCGEventOtherMouseDragged, $.kCGMouseButtonCenter];
    return [$.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp, $.kCGEventLeftMouseDragged, $.kCGMouseButtonLeft];
  }
  function clickAt(x, y, b, count) {
    moveTo(x, y);
    var bt = button(b);
    for (var i = 0; i < count; i++) {
      post($.CGEventCreateMouseEvent(null, bt[0], $.CGPointMake(x, y), bt[3]));
      sleepMs(28);
      post($.CGEventCreateMouseEvent(null, bt[1], $.CGPointMake(x, y), bt[3]));
      if (i + 1 < count) sleepMs(70);
    }
  }
  function drag(x1, y1, x2, y2, b) {
    var bt = button(b);
    moveTo(x1, y1);
    post($.CGEventCreateMouseEvent(null, bt[0], $.CGPointMake(x1, y1), bt[3]));
    sleepMs(30);
    var steps = 24;
    for (var i = 1; i <= steps; i++) {
      var x = Math.round(x1 + (x2 - x1) * i / steps);
      var y = Math.round(y1 + (y2 - y1) * i / steps);
      post($.CGEventCreateMouseEvent(null, bt[2], $.CGPointMake(x, y), bt[3]));
      sleepMs(10);
    }
    post($.CGEventCreateMouseEvent(null, bt[1], $.CGPointMake(x2, y2), bt[3]));
  }
  function keyCombo(vks, flags) {
    var i;
    for (i = 0; i < vks.length; i++) {
      var down = $.CGEventCreateKeyboardEvent(null, vks[i], true);
      if (flags) $.CGEventSetFlags(down, flags);
      post(down);
      sleepMs(14);
    }
    for (i = vks.length - 1; i >= 0; i--) {
      var up = $.CGEventCreateKeyboardEvent(null, vks[i], false);
      if (flags) $.CGEventSetFlags(up, flags);
      post(up);
      sleepMs(10);
    }
  }
  for (var k = 0; k < cmds.length; k++) {
    var c = cmds[k];
    if (c.v === 'move') moveTo(c.x, c.y);
    else if (c.v === 'click') clickAt(c.x, c.y, c.b, c.n);
    else if (c.v === 'drag') drag(c.x1, c.y1, c.x2, c.y2, c.b);
    else if (c.v === 'scroll') {
      moveTo(c.x, c.y);
      var ev = c.dx
        ? $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, -c.dy, c.dx)
        : $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, -c.dy);
      post(ev);
    }
    else if (c.v === 'press') keyCombo(c.vks, c.flags || 0);
    else if (c.v === 'wait') sleepMs(c.ms);
  }
}`;