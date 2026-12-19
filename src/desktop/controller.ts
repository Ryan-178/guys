/**
 * 桌面执行器：OpenSky 的「0–1000 归一化坐标 + 步骤数组 + 动作后验证 + 用户接管保护」语义。
 *
 * 底层复用 v1.3 的 NativeComputerDriver（三端截图 + 键鼠注入），在上面补：
 *  - 归一化坐标 ↔ 截图像素换算（主显示器）；
 *  - label / box / line 标注、copy_region 裁剪并复制到剪贴板、record 录屏、open 打开应用；
 *  - 动作后的可见变化检测（PNG 差异）与「无变化就停下」；
 *  - 用户接管检测（指针自己动了 → Paused · You took control）；
 *  - 审批判定（needsReview / 审批模式 all | clicks | never）。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createComputerDriver,
  findCommand,
  ComputerError,
  type ComputerCommand,
  type ComputerDriver,
  type ShotInfo,
} from '../runtime/computer.js';
import { launchApp } from './apps.js';
import { normalizeShortcut, resolveChord, isChord, type DesktopStep } from './commands.js';
import { createOverlay, type OverlayMark, type OverlayService } from './overlay.js';
import { cropImage, decodePng, diffImages, encodePng, type RgbaImage } from './png.js';

/* ------------------------------ 配置 ------------------------------ */

export type ApprovalMode = 'all' | 'clicks' | 'never';
export type PointerMode = 'sensitive' | 'standard' | 'controller';

export interface DesktopConfig {
  /** 本地即时命令总开关：GUYS_DESKTOP=0 关闭（工具仍可用，由 GUYS_COMPUTER 控制） */
  enabled: boolean;
  /** 语音/输入语言：auto 或语言代码（影响多语言短语与中文指令） */
  language: string;
  /** 审批模式：all = 敏感动作都问（默认），clicks = 只问点击，never = 不问 */
  approval: ApprovalMode;
  /** 接管检测灵敏度：sensitive(6px) / standard(10px) / controller(16px) */
  pointerMode: PointerMode;
  /** 试运行：只解析和规划，不动鼠标键盘（GUYS_DESKTOP_DRY_RUN=1） */
  dryRun: boolean;
}

export function desktopConfigFromEnv(e: NodeJS.ProcessEnv = process.env): DesktopConfig {
  const env = (k: string) => {
    const v = e[k];
    return v && v.trim() ? v.trim() : undefined;
  };
  const approvalRaw = (env('GUYS_DESKTOP_APPROVAL') ?? 'all').toLowerCase();
  const pointerRaw = (env('GUYS_DESKTOP_POINTER') ?? 'standard').toLowerCase();
  return {
    enabled: env('GUYS_DESKTOP') !== '0',
    language: env('GUYS_DESKTOP_LANGUAGE') ?? 'auto',
    approval: approvalRaw === 'clicks' || approvalRaw === 'never' ? (approvalRaw as ApprovalMode) : 'all',
    pointerMode: pointerRaw === 'sensitive' || pointerRaw === 'controller' ? (pointerRaw as PointerMode) : 'standard',
    dryRun: env('GUYS_DESKTOP_DRY_RUN') === '1',
  };
}

/* ------------------------------ 审批判定 ------------------------------ */

const SAFE_KEY = /^(?:tab|shift\+tab|escape|left|right|up|down|home|end|pageup|pagedown|primary\+[lfta=\-1-9]|ctrl\+(?:shift\+)?tab)$/i;

/** 敏感动作：任何点击、非安全导航键的快捷键、录屏、复制区域、打字（与 OpenSky 一致） */
export function needsReview(step: DesktopStep): boolean {
  if (step.action.includes('click')) return true;
  if (step.action === 'press') return !SAFE_KEY.test(step.text ?? '');
  return ['record', 'copy_region', 'type'].includes(step.action);
}

export function mutates(step: DesktopStep): boolean {
  return step.action.includes('click') || ['type', 'press', 'scroll', 'open'].includes(step.action);
}

/** 某一步在当前审批模式下是否要问用户；编号选择永远要问 */
export function asksFor(step: DesktopStep, mode: ApprovalMode, numbered = false): boolean {
  if (!needsReview(step)) return false;
  if (numbered) return true;
  if (mode === 'never') return false;
  if (mode === 'clicks') return step.action.includes('click');
  return true;
}

/* ------------------------------ 指针与接管检测 ------------------------------ */

export function pointerDistance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function pointerTolerance(mode: PointerMode): number {
  return mode === 'sensitive' ? 6 : mode === 'controller' ? 16 : 10;
}

/** 自己动作之前的基线指针 vs 当前指针：动了就是「用户接管」 */
export function tookOver(mode: PointerMode, baseline: { x: number; y: number }, current: { x: number; y: number }): boolean {
  return pointerDistance(baseline, current) > pointerTolerance(mode);
}

export interface PointerPosition {
  x: number;
  y: number;
}

function execText(bin: string, args: string[], timeoutMs = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${bin} 超时`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (d) => (out += String(d)));
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${bin} 失败（${code}）`));
    });
  });
}

/** 读取当前指针位置（逻辑坐标，左上角原点） */
export async function pointerPosition(
  platform: NodeJS.Platform | string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PointerPosition> {
  if (platform === 'linux') {
    if (env.HYPRLAND_INSTANCE_SIGNATURE) {
      const out = JSON.parse(await execText('hyprctl', ['-j', 'cursorpos']));
      if (!Number.isFinite(out.x) || !Number.isFinite(out.y)) throw new Error('Cannot read the Hyprland pointer.');
      return { x: out.x, y: out.y };
    }
    const xdotool = findCommand('xdotool');
    if (!xdotool) throw new ComputerError('读取指针位置需要 xdotool');
    const out = await execText(xdotool, ['getmouselocation', '--shell']);
    const x = /X=(-?\d+)/.exec(out)?.[1];
    const y = /Y=(-?\d+)/.exec(out)?.[1];
    if (x == null || y == null) throw new ComputerError('无法读取指针位置');
    return { x: Number(x), y: Number(y) };
  }
  if (platform === 'win32') {
    const shell = findCommand('powershell') ?? findCommand('pwsh');
    if (!shell) throw new ComputerError('读取指针位置需要 PowerShell');
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'try { Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public class GuysDpi2 { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }\'; [GuysDpi2]::SetProcessDPIAware() | Out-Null } catch {}',
      '$p = [System.Windows.Forms.Cursor]::Position',
      'Write-Output ("{0} {1}" -f $p.X, $p.Y)',
    ].join('\n');
    const out = await execText(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
    const m = /(-?\d+)\s+(-?\d+)/.exec(out);
    if (!m) throw new ComputerError('无法读取指针位置');
    return { x: Number(m[1]), y: Number(m[2]) };
  }
  // darwin：JXA + AppKit 的 NSEvent.mouseLocation，换算成左上角原点
  const jxa =
    'ObjC.import("AppKit"); var f = $.NSScreen.mainScreen.frame; var p = $.NSEvent.mouseLocation; JSON.stringify({ x: p.x, y: f.size.height - p.y });';
  const out = await execText('osascript', ['-l', 'JavaScript', '-e', jxa]);
  const parsed = JSON.parse(out.trim());
  return { x: Number(parsed.x), y: Number(parsed.y) };
}

/* ------------------------------ 截图帧 ------------------------------ */

export interface Frame {
  path: string;
  shot: ShotInfo;
  buf: Buffer;
  img: RgbaImage | null;
  /** 逻辑屏幕尺寸 */
  logicalWidth: number;
  logicalHeight: number;
}

export interface ApprovalRequest {
  step: DesktopStep;
  /** 人类可读的说明（给审批面板/提示） */
  summary: string;
  numbered?: boolean;
}

export type ApproveFn = (req: ApprovalRequest) => boolean | Promise<boolean>;

export interface ExecutionOptions {
  approve?: ApproveFn;
  reviewMode?: ApprovalMode;
  /** 该步是编号选择（永远要审批） */
  numbered?: boolean[];
  dryRun?: boolean;
  /** 外部取消信号（用户按停止/取消） */
  signal?: AbortSignal;
  /** 外部接管检查（例如界面失焦） */
  check?: () => Promise<void> | void;
  /** 每步完成后回调 */
  onStep?: (step: DesktopStep, index: number) => void;
}

export interface ExecutionResult {
  ok: boolean;
  dryRun?: boolean;
  /** 已执行（或 dry-run 规划）的步骤 */
  executed: DesktopStep[];
  /** 动作后的验证反馈（英文，沿用 OpenSky 的提示用于模型；同时给出中文） */
  messages: string[];
  unverified: boolean;
  changed: boolean;
  /** 附加产物（录屏/截图/标注） */
  artifacts?: Array<{ kind: 'screenshot' | 'record' | 'annotation'; path?: string; note?: string }>;
}

export interface DesktopControllerOptions {
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  config?: DesktopConfig;
  driver?: ComputerDriver;
  overlay?: OverlayService;
  /** 截图临时文件与产物的根目录 */
  root?: string;
  /** 读取指针位置的注入点（测试用） */
  cursorFn?: () => Promise<PointerPosition>;
  /** 打开应用的注入点（测试用） */
  launchFn?: (name: string) => Promise<unknown>;
  /** 录屏实现注入点（测试用） */
  recordFn?: (seconds: number, outPath: string, shot: ShotInfo) => Promise<void>;
}

const UNCERTAIN = 'No visible change. Inspect the next image. Do not repeat this input or assume it worked.';
const UNCERTAIN_CLICK = 'No visible change near the click. Inspect the new image for effects elsewhere. Do not repeat the click or assume it worked.';
const CHANGED = 'The screen changed. Check the result in the new image before continuing.';

export function scrollNotches(dy: number): number {
  return Math.sign(dy) * Math.max(1, Math.round(Math.abs(dy) / 100));
}

export function describeStep(step: DesktopStep): string {
  const pos = step.x != null && step.y != null ? ` @ (${step.x}, ${step.y})` : '';
  switch (step.action) {
    case 'open':
      return `打开 ${step.text}`;
    case 'move':
      return `移动指针${pos}`;
    case 'click':
      return `左键点击${pos}`;
    case 'double_click':
      return `双击${pos}`;
    case 'right_click':
      return `右键点击${pos}`;
    case 'scroll':
      return `滚动 ${step.dy}（正数向下）${pos}`;
    case 'press':
      return `按键 ${step.text}`;
    case 'type':
      return `输入文字「${String(step.text).slice(0, 40)}」`;
    case 'label':
      return `标注文字「${step.text}」`;
    case 'box':
      return `框选区域 (${step.x}, ${step.y}, ${step.w}×${step.h})`;
    case 'line':
      return `划线 (${step.x}, ${step.y}, ${step.w}×${step.h})`;
    case 'copy_region':
      return `截取区域 (${step.x}, ${step.y}, ${step.w}×${step.h})`;
    case 'record':
      return `录制屏幕 ${step.seconds} 秒`;
    case 'wait':
      return '等待';
    default:
      return step.action;
  }
}

export class DesktopController {
  readonly platform: NodeJS.Platform | string;
  readonly env: NodeJS.ProcessEnv;
  readonly config: DesktopConfig;
  readonly driver: ComputerDriver;
  readonly overlay: OverlayService;
  readonly root: string;
  private cursorFn?: () => Promise<PointerPosition>;
  private launchFn?: (name: string) => Promise<unknown>;
  private recordFn?: (seconds: number, outPath: string, shot: ShotInfo) => Promise<void>;
  private frameSeq = 0;
  private lastFrame: Frame | null = null;
  private baseline: PointerPosition | null = null;
  private busy = false;
  artifacts: Array<{ kind: 'screenshot' | 'record' | 'annotation'; path?: string; note?: string }> = [];

  constructor(opts: DesktopControllerOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.env = opts.env ?? process.env;
    this.config = opts.config ?? desktopConfigFromEnv(this.env);
    this.driver = opts.driver ?? createComputerDriver();
    this.overlay = opts.overlay ?? createOverlay(this.platform, this.env);
    this.root = opts.root ?? join(tmpdir(), 'guys-desktop');
    this.cursorFn = opts.cursorFn;
    this.launchFn = opts.launchFn;
    this.recordFn = opts.recordFn;
    mkdirSync(this.root, { recursive: true });
  }

  /* ----------------------------- 基础读取 ----------------------------- */

  async cursor(): Promise<PointerPosition> {
    if (this.cursorFn) return this.cursorFn();
    return pointerPosition(this.platform, this.env);
  }

  /** 立即截一张图（写到 root 下的临时文件） */
  async frame(): Promise<Frame> {
    const path = join(this.root, `frame-${++this.frameSeq}.png`);
    const shot = await this.driver.screenshot(path);
    const buf = readFileSync(path);
    const img = decodePng(buf);
    const scale = shot.scale > 0 ? shot.scale : 1;
    const frame: Frame = {
      path,
      shot,
      buf,
      img,
      logicalWidth: shot.screenWidth || Math.round(shot.width / scale),
      logicalHeight: shot.screenHeight || Math.round(shot.height / scale),
    };
    this.lastFrame = frame;
    // 只保留最近两张临时帧
    if (this.frameSeq > 2) rmSync(join(this.root, `frame-${this.frameSeq - 2}.png`), { force: true });
    return frame;
  }

  private logicalBounds(frame: Frame): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: frame.logicalWidth, height: frame.logicalHeight };
  }

  /** 0–1000 归一化 → 截图像素 */
  private toShotPixel(frame: Frame, ux: number, uy: number): { x: number; y: number } {
    return {
      x: Math.max(0, Math.min(frame.shot.width - 1, Math.round((ux * frame.shot.width) / 1000))),
      y: Math.max(0, Math.min(frame.shot.height - 1, Math.round((uy * frame.shot.height) / 1000))),
    };
  }

  /** 逻辑指针 → 截图像素 */
  private fromLogical(frame: Frame, p: PointerPosition): { x: number; y: number } {
    const scale = frame.shot.scale > 0 ? frame.shot.scale : 1;
    return {
      x: Math.max(0, Math.min(frame.shot.width - 1, Math.round(p.x * scale))),
      y: Math.max(0, Math.min(frame.shot.height - 1, Math.round(p.y * scale))),
    };
  }

  /** 截图像素 → 逻辑指针 */
  private toLogical(frame: Frame, p: { x: number; y: number }): PointerPosition {
    const scale = frame.shot.scale > 0 ? frame.shot.scale : 1;
    return { x: Math.round(p.x / scale), y: Math.round(p.y / scale) };
  }

  /* ----------------------------- 接管检测 ----------------------------- */

  private async checkTakeover(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted?.();
    if (!this.baseline) return;
    const now = await this.cursor();
    if (tookOver(this.config.pointerMode, this.baseline, now)) {
      throw new Error('Paused · You took control');
    }
  }

  /* ----------------------------- 执行入口 ----------------------------- */

  /** 顺序执行一组步骤；每步先做接管检查，敏感步骤走审批回调 */
  async executeSteps(steps: DesktopStep[], opts: ExecutionOptions = {}): Promise<ExecutionResult> {
    if (this.busy) throw new Error('Paused · Another action is pending.');
    this.busy = true;
    this.artifacts = [];
    const result: ExecutionResult = {
      ok: true,
      executed: [],
      messages: [],
      unverified: false,
      changed: false,
      artifacts: this.artifacts,
    };
    try {
      if (opts.dryRun) {
        result.dryRun = true;
        result.executed = steps.slice();
        return result;
      }
      const frame0 = await this.frame();
      this.baseline = this.toLogical(frame0, await this.cursorLogical(frame0));
      let before: Frame = frame0;
      let stop = false;
      for (let i = 0; i < steps.length && !stop; i++) {
        const step = steps[i]!;
        await this.checkTakeover(opts.signal);
        await opts.check?.();
        const mode = opts.reviewMode ?? this.config.approval;
        if (asksFor(step, mode, Boolean(opts.numbered?.[i]))) {
          const approved = opts.approve ? await opts.approve({ step, summary: describeStep(step), numbered: opts.numbered?.[i] }) : false;
          if (!approved) throw new Error('Action cancelled');
          // 审批期间用户可能移动指针 —— 批准后基线刷新为当前指针
          const now = await this.cursorLogical(before);
          this.baseline = this.toLogical(before, now);
          await this.checkTakeover(opts.signal);
        }
        const a = step.action;
        const verify = mutates(step);
        let target: { x: number; y: number } | null = null;
        switch (a) {
          case 'label':
          case 'point': {
            const f = before;
            const p = step.x != null && step.y != null ? this.toShotPixel(f, step.x, step.y) : this.fromLogical(f, await this.cursor());
            await this.overlay.show([{ kind: a === 'point' ? 'point' : 'label', x: p.x, y: p.y, text: String(step.text ?? '') }], 4000);
            this.artifacts.push({ kind: 'annotation', note: `${a}: ${step.text ?? ''}` });
            break;
          }
          case 'box':
          case 'line': {
            const f = before;
            const p = this.toShotPixel(f, step.x!, step.y!);
            const p2 = this.toShotPixel(f, step.x! + step.w!, step.y! + step.h!);
            await this.overlay.show(
              [{ kind: a, x: p.x, y: p.y, w: Math.max(4, p2.x - p.x), h: Math.max(2, p2.y - p.y), ...(step.text ? { text: step.text } : {}) }],
              4000,
            );
            this.artifacts.push({ kind: 'annotation', note: `${a}: (${step.x},${step.y}) ${step.w}x${step.h}` });
            break;
          }
          case 'open': {
            if (this.launchFn) await this.launchFn(step.text!);
            else await launchApp(this.platform, step.text!, { env: this.env });
            await sleep(220);
            break;
          }
          case 'wait':
            await sleep(400);
            break;
          case 'record': {
            const out = this.artifactPath('record', this.platform === 'darwin' ? 'mov' : 'mp4');
            if (this.recordFn) await this.recordFn(step.seconds ?? 3, out, before.shot);
            else await recordScreen(this.platform, step.seconds ?? 3, out, before.shot, this.env);
            this.artifacts.push({ kind: 'record', path: out });
            result.messages.push(`Saved ${out}`);
            break;
          }
          case 'copy_region': {
            const f = await this.frame();
            before = f;
            const p = this.toShotPixel(f, step.x!, step.y!);
            const p2 = this.toShotPixel(f, step.x! + step.w!, step.y! + step.h!);
            const out = this.artifactPath('capture', 'png');
            const crop = f.img
              ? encodePng(cropImage(f.img, p.x, p.y, Math.max(1, p2.x - p.x), Math.max(1, p2.y - p.y)))
              : null;
            if (!crop) throw new ComputerError('截图不是可解析的 PNG，无法裁剪区域');
            writeFileSync(out, crop);
            this.artifacts.push({ kind: 'screenshot', path: out });
            const copied = await copyPngToClipboard(this.platform, out, this.env);
            result.messages.push(copied ? 'Screenshot copied' : `截图已保存到 ${out}（未找到剪贴板工具，未复制到剪贴板）`);
            break;
          }
          case 'move': {
            const f = before;
            const p = this.toShotPixel(f, step.x!, step.y!);
            await this.driver.act([{ verb: 'move', x: p.x, y: p.y }], f.shot);
            target = p;
            break;
          }
          case 'click':
          case 'double_click':
          case 'right_click': {
            const f = before;
            let p: { x: number; y: number };
            if (step.x != null && step.y != null) {
              p = this.toShotPixel(f, step.x, step.y);
              await this.driver.act([{ verb: 'move', x: p.x, y: p.y }], f.shot);
              await sleep(15);
            } else {
              p = this.fromLogical(f, await this.cursor());
            }
            const button = a === 'right_click' ? 'right' : 'left';
            const count = a === 'double_click' ? 2 : 1;
            await this.driver.act([{ verb: 'click', x: p.x, y: p.y, button, count }], f.shot);
            target = p;
            break;
          }
          case 'scroll': {
            const f = before;
            const dy = step.dy ?? 0;
            if (dy === 0) break;
            let p: { x: number; y: number };
            if (step.x != null && step.y != null) {
              p = this.toShotPixel(f, step.x, step.y);
              await this.driver.act([{ verb: 'move', x: p.x, y: p.y }], f.shot);
            } else {
              p = this.fromLogical(f, await this.cursor());
            }
            await this.driver.act([{ verb: 'scroll', x: p.x, y: p.y, dx: 0, dy: scrollNotches(dy) }], f.shot);
            target = p;
            break;
          }
          case 'press': {
            const keys = resolveChord(step.text ?? '', this.platform);
            await this.driver.act([{ verb: 'press', keys }], before.shot);
            break;
          }
          case 'type': {
            await this.driver.act([{ verb: 'type', text: step.text ?? '' }], before.shot);
            break;
          }
          default:
            throw new Error('Unsupported action');
        }
        result.executed.push(step);
        opts.onStep?.(step, i);
        // 自己造成的指针移动计入新基线
        if (target) this.baseline = this.toLogical(before, target);
        if (a === 'open' || a === 'move' || target) {
          const c = await this.cursor();
          this.baseline = c;
        }

        // 动作后验证：截图对比
        if (verify) {
          await sleep(a === 'open' ? 120 : 55);
          const next = await this.frame();
          let same: boolean;
          if (!before.img || !next.img) {
            same = before.buf.equals(next.buf);
          } else {
            const local = a.includes('click') && target ? { x: target.x - 90, y: target.y - 70, w: 180, h: 140 } : undefined;
            const diff = diffImages(before.img, next.img, local, { step: 2 });
            same = !diff.changed;
            if (same && local) {
              // 点击附近没变：再看全屏有没有别处变化
              const global = diffImages(before.img, next.img, undefined, { step: 3 });
              if (global.changed) {
                same = false;
              }
            }
          }
          if (same) {
            await sleep(120);
            const again = await this.frame();
            if (before.img && again.img) {
              const local = a.includes('click') && target ? { x: target.x - 90, y: target.y - 70, w: 180, h: 140 } : undefined;
              same = !diffImages(before.img, again.img, local, { step: 2 }).changed;
            } else {
              same = before.buf.equals(again.buf);
            }
            before = again;
          } else {
            before = next;
          }
          if (same) {
            result.unverified = true;
            const click = a.includes('click');
            result.messages.push((click ? UNCERTAIN_CLICK : UNCERTAIN) + (i < steps.length - 1 ? ' Remaining actions were skipped.' : ''));
            stop = true;
          } else if (a !== 'open' && a !== 'wait') {
            result.messages.push(CHANGED);
            result.changed = true;
          }
        }
      }
      return result;
    } catch (err) {
      result.ok = false;
      throw err;
    } finally {
      this.busy = false;
    }
  }

  private async cursorLogical(frame: Frame): Promise<{ x: number; y: number }> {
    return this.fromLogical(frame, await this.cursor());
  }

  private artifactPath(kind: 'record' | 'capture', ext: string): string {
    const dir = join(this.root, kind === 'record' ? 'records' : 'captures');
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const name = `${kind === 'record' ? 'record' : 'capture'}-${stamp}-${this.frameSeq}.${ext}`;
    return join(dir, name);
  }

  close(): void {
    this.overlay.close();
    this.busy = false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/* ------------------------------ 录屏 / 剪贴板 ------------------------------ */

export async function recordScreen(
  platform: NodeJS.Platform | string,
  seconds: number,
  outPath: string,
  shot: ShotInfo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  mkdirSync(dirname(outPath), { recursive: true });
  if (platform === 'darwin') {
    // macOS 的 screencapture 支持 -V 时长直接录屏为 mov/h264
    await new Promise<void>((resolve, reject) => {
      const child = spawn('screencapture', ['-V', String(seconds), outPath], { stdio: 'ignore' });
      child.once('error', () => reject(new ComputerError('录屏需要 screencapture')));
      child.once('close', (code) => (code === 0 ? resolve() : reject(new ComputerError('screencapture 录制失败（请在 系统设置 → 屏幕录制 里授权）'))));
    });
    return;
  }
  const ffmpeg = findCommand('ffmpeg');
  if (!ffmpeg) throw new ComputerError('录屏需要 ffmpeg（放入 PATH 后重试）');
  const args =
    platform === 'win32'
      ? ['-y', '-loglevel', 'error', '-f', 'gdigrab', '-framerate', '15', '-i', 'desktop', '-t', String(seconds), '-pix_fmt', 'yuv420p', outPath]
      : [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'x11grab',
          '-framerate',
          '15',
          '-video_size',
          `${shot.width}x${shot.height}`,
          '-i',
          env.DISPLAY ?? ':0',
          '-t',
          String(seconds),
          '-pix_fmt',
          'yuv420p',
          outPath,
        ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), (seconds + 8) * 1000);
    timer.unref?.();
    child.once('error', () => {
      clearTimeout(timer);
      reject(new ComputerError('无法启动 ffmpeg 录屏'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new ComputerError('录屏失败（ffmpeg 退出码 ' + code + '）'));
    });
  });
}

/** 把 PNG 文件放进系统剪贴板（失败返回 false，不抛错） */
export async function copyPngToClipboard(
  platform: NodeJS.Platform | string,
  pngPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    if (platform === 'linux') {
      const bin = findCommand('xclip');
      if (!bin) return false;
      const data = readFileSync(pngPath);
      return await new Promise<boolean>((resolve) => {
        const child = spawn(bin, ['-selection', 'clipboard', '-t', 'image/png', '-i'], {
          stdio: ['pipe', 'ignore', 'ignore'],
          env: { ...env, DISPLAY: env.DISPLAY ?? '' },
        });
        child.once('error', () => resolve(false));
        child.once('close', (code) => resolve(code === 0));
        child.stdin?.end(data);
      });
    }
    if (platform === 'darwin') {
      const script = `set the clipboard to (read (POSIX file "${pngPath.replace(/"/g, '\\"')}") as «class PNGf»)`;
      await execText('osascript', ['-e', script], 4000);
      return true;
    }
    if (platform === 'win32') {
      const shell = findCommand('powershell') ?? findCommand('pwsh');
      if (!shell) return false;
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        `$img = [System.Drawing.Image]::FromFile('${pngPath.replace(/'/g, "''")}')`,
        '[System.Windows.Forms.Clipboard]::SetImage($img)',
      ].join('\n');
      await execText(shell, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], 6000);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export { isChord, normalizeShortcut };