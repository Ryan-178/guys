/**
 * 桌面指令路由（OpenSky 的本地即时路径）：一条文字/语音输入进来，按顺序判断
 *  1. 工作流（save / delete / run / list workflow）
 *  2. 编号选择（show numbers / click 2 / hide numbers / 点击编号二 / 显示编号）
 *  3. 指认标注（point to X / highlight X / 指出X按钮：优先无障碍控件表，其次 tesseract OCR）
 *  4. 本地即时命令（滚动 / 打开应用 / 快捷键 / 点击 / 打字 / 标注 / 录屏 / 截图）
 * 命中就本地执行（敏感动作先走审批），完全不经模型；没命中返回 handled:false，交还给 Guys 的任务/模型管线。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chineseCommands, LocalCommands, type DesktopStep } from './commands.js';
import { launchApp } from './apps.js';
import {
  controlMap,
  createPlatformAccess,
  findLabel,
  pointTarget,
  probeControls,
  type ControlAccess,
  type ControlItem,
  type ControlProbe,
} from './controls.js';
import {
  DesktopController,
  asksFor,
  describeStep,
  needsReview,
  desktopConfigFromEnv,
  type ApprovalRequest,
  type ApproveFn,
  type DesktopConfig,
  type ExecutionResult,
  type PointerPosition,
} from './controller.js';
import { Numbers, numberCommand } from './numbers.js';
import { readLabel, tesseractAvailable } from './ocr.js';
import { probeOverlay, type OverlayProbe } from './overlay.js';
import {
  bindWorkflow,
  compileWorkflow,
  isWorkflow,
  listWorkflows,
  readWorkflows,
  replayWorkflow,
  workflow,
  workflowsFile,
  type WorkflowReplayHost,
} from './workflows.js';
import { findCommand } from '../runtime/computer.js';
import { ComputerError } from '../runtime/computer.js';

export interface DesktopRouterOptions {
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  config?: DesktopConfig;
  /** 总开关之一：GUYS_COMPUTER=0 时桌面能力也关闭 */
  computerEnabled?: () => boolean;
  controller?: DesktopController;
  access?: ControlAccess;
  /** 工作流与产物目录（默认 <dataDir>/desktop） */
  directory: string;
  now?: () => number;
  /** 打开应用的注入点（测试用） */
  launchFn?: (name: string) => Promise<unknown>;
  /** 指针读取注入点（测试用） */
  cursorFn?: () => Promise<PointerPosition>;
  /** OCR 注入点（测试用） */
  ocrFn?: (pngPath: string, target: string, width: number, height: number) => Promise<{ x: number; y: number } | null>;
}

export interface CommandOptions {
  language?: string;
  voice?: boolean;
  approve?: ApproveFn;
  signal?: AbortSignal;
}

export interface CommandReview {
  id: string;
  summary: string;
  steps: string[];
  kind: 'step' | 'workflow' | 'number';
}

export interface CommandOutcome {
  handled: boolean;
  text?: string;
  kind?: string;
  pendingId?: string;
  needsApproval?: boolean;
  review?: CommandReview;
  executed?: DesktopStep[];
  unverified?: boolean;
  dryRun?: boolean;
}

type PendingEntry =
  | { id: string; kind: 'step'; step: DesktopStep; input: string; language: string; expires: number; review: CommandReview }
  | { id: string; kind: 'workflow'; input: string; voice: boolean; expires: number; review: CommandReview }
  | { id: string; kind: 'number'; n: number; expires: number; review: CommandReview };

const PENDING_TTL_MS = 60_000;

export interface DesktopStatus {
  enabled: boolean;
  platform: string;
  localCommands: boolean;
  language: string;
  approval: DesktopConfig['approval'];
  pointerMode: DesktopConfig['pointerMode'];
  dryRun: boolean;
  controls: ControlProbe;
  overlay: OverlayProbe & { backend: string };
  ocr: boolean;
  recording: boolean;
  clipboard: boolean;
  workflows: string[];
  numbersActive: boolean;
  directory: string;
}

export class DesktopRouter {
  readonly platform: NodeJS.Platform | string;
  readonly env: NodeJS.ProcessEnv;
  readonly config: DesktopConfig;
  readonly controller: DesktopController;
  readonly access: ControlAccess;
  readonly directory: string;
  private readonly computerEnabled: () => boolean;
  private readonly commands: LocalCommands;
  private readonly numbers: Numbers;
  private readonly pending = new Map<string, PendingEntry>();
  private boundsCache: { width: number; height: number } | null = null;
  private readonly now: () => number;
  private readonly ocrFn?: DesktopRouterOptions['ocrFn'];
  private lastError: string | null = null;

  constructor(opts: DesktopRouterOptions) {
    this.platform = opts.platform ?? process.platform;
    this.env = opts.env ?? process.env;
    this.config = opts.config ?? desktopConfigFromEnv(this.env);
    this.computerEnabled = opts.computerEnabled ?? (() => true);
    this.directory = opts.directory;
    mkdirSync(this.directory, { recursive: true });
    this.now = opts.now ?? (() => Date.now());
    this.controller =
      opts.controller ??
      new DesktopController({
        platform: this.platform,
        env: this.env,
        config: this.config,
        launchFn: opts.launchFn,
        cursorFn: opts.cursorFn,
      });
    this.access = opts.access ?? createPlatformAccess(this.platform, this.env);
    this.commands = new LocalCommands(() => performance.now(), this.platform);
    this.ocrFn = opts.ocrFn;
    this.numbers = new Numbers({
      map: () => this.mapControls(),
      size: () => this.boundsCache ?? { width: 1920, height: 1080 },
      show: async (points, ttl) => {
        await this.controller.overlay.show(
          [{ kind: 'numbers', points: points.map((p, i) => ({ x: p.x, y: p.y, n: i + 1 })) }],
          ttl,
        );
      },
      hide: () => this.controller.overlay.clear(),
      select: async (item, n) => {
        // 编号选择：核对控件仍在原位后直接点击（审批已在路由层完成）
        const ok = await this.access.matches(item.target);
        if (!ok) throw new Error('Paused · The target changed. Ask again.');
        await this.executeApproved([{ action: 'click', x: item.x, y: item.y }], [true]);
        void n;
      },
      now: () => this.now(),
    });
  }

  get enabled(): boolean {
    return this.config.enabled && this.computerEnabled();
  }

  /* ----------------------------- 工具函数 ----------------------------- */

  private async ensureBounds(): Promise<{ width: number; height: number }> {
    if (this.boundsCache) return this.boundsCache;
    try {
      const f = await this.controller.frame();
      this.boundsCache = { width: f.logicalWidth, height: f.logicalHeight };
      return this.boundsCache;
    } catch (err) {
      this.lastError = (err as Error).message;
      throw err;
    }
  }

  /** 前台窗口的可交互控件（0–1000 坐标）；无障碍不可用时返回 [] */
  async mapControls(): Promise<ControlItem[]> {
    if (!this.access.available && this.platform !== 'linux' && this.platform !== 'win32') return [];
    let bounds: { width: number; height: number };
    try {
      bounds = await this.ensureBounds();
    } catch {
      return [];
    }
    const snapshot = await this.access.snapshot();
    if (!snapshot) return [];
    return controlMap(snapshot, { x: 0, y: 0, width: bounds.width, height: bounds.height });
  }

  private remember(result: ExecutionResult): void {
    if (result.unverified) this.lastError = 'No visible change';
  }

  /** 审批已由上层完成：把 reviewMode 设为 never 并给 approve 恒真 */
  private async executeApproved(steps: DesktopStep[], numbered: boolean[] = [], signal?: AbortSignal): Promise<ExecutionResult> {
    const res = await this.controller.executeSteps(steps, {
      reviewMode: 'never',
      approve: () => true,
      numbered,
      signal,
    });
    this.remember(res);
    if (steps.some((s) => s.action === 'scroll' && s.dy)) {
      for (const s of steps) if (s.action === 'scroll') this.commands.completed(s);
    }
    return res;
  }

  private outcomeText(step: DesktopStep, res: ExecutionResult): string {
    if (res.dryRun) return `试运行（dry-run）：${describeStep(step)}`;
    const notes = res.messages.filter((m) => m !== 'The screen changed. Check the result in the new image before continuing.');
    if (res.unverified) return `已执行：${describeStep(step)}。${notes.join(' ')}`;
    const extra = res.artifacts?.find((a) => a.kind === 'record' || a.kind === 'screenshot')?.path;
    if (extra && !notes.length) return `已执行：${describeStep(step)}（${extra}）`;
    if (step.action === 'record') return notes[0] ?? `已执行：${describeStep(step)}`;
    if (step.action === 'copy_region') return notes[0] ?? 'Screenshot copied';
    return `已执行：${describeStep(step)}`;
  }

  /* ----------------------------- 主入口 ----------------------------- */

  async handle(input: string, opts: CommandOptions = {}): Promise<CommandOutcome> {
    if (!this.enabled) return { handled: false };
    const raw = String(input ?? '').trim();
    if (!raw) return { handled: false };
    const language = opts.language ?? this.config.language ?? 'auto';
    this.expirePending();
    try {
      /* 1. 工作流 */
      if (isWorkflow(raw)) return await this.handleWorkflow(raw, { ...opts, language });

      /* 2. 编号选择 */
      const num = numberCommand(raw, this.numbers.active, language);
      if (num !== undefined) return await this.handleNumber(num, raw, opts);

      /* 3. 指认标注 point to X */
      const target = pointTarget(raw, language);
      if (target) {
        const done = await this.pointAt(target, opts);
        if (done) return done;
        return { handled: false };
      }

      /* 4. 本地即时命令 */
      const step = this.commands.match(raw, language);
      if (!step) return { handled: false };
      return await this.dispatchStep(step, raw, opts);
    } catch (err) {
      return { handled: true, text: (err as Error).message, kind: 'error' };
    }
  }

  private async dispatchStep(step: DesktopStep, input: string, opts: CommandOptions): Promise<CommandOutcome> {
    const language = opts.language ?? this.config.language ?? 'auto';
    if (!['move', 'click', 'double_click', 'right_click', 'scroll', 'press', 'type', 'label', 'box', 'line', 'copy_region', 'record', 'wait', 'open', 'point'].includes(step.action)) {
      return { handled: false };
    }
    const review = asksFor(step, this.config.approval);
    if (review) {
      if (!opts.approve) {
        const id = randomUUID();
        const entry: PendingEntry = {
          id,
          kind: 'step',
          step,
          input,
          language,
          expires: this.now() + PENDING_TTL_MS,
          review: { id, kind: 'step', summary: describeStep(step), steps: [describeStep(step)] },
        };
        this.pending.set(id, entry);
        return { handled: true, kind: 'review', needsApproval: true, pendingId: id, review: entry.review, text: `需要确认：${entry.review.summary}` };
      }
      const approved = await opts.approve({ step, summary: describeStep(step) });
      if (!approved) return { handled: true, kind: 'cancelled', text: 'Action cancelled' };
      const res = await this.executeApproved([step], [false], opts.signal);
      return this.resultOutcome(step, res);
    }
    if (this.config.dryRun) {
      return { handled: true, kind: 'dry-run', dryRun: true, text: `试运行（dry-run）：将执行 ${describeStep(step)}`, executed: [step] };
    }
    const res = await this.executeApproved([step], [false], opts.signal);
    return this.resultOutcome(step, res);
  }

  private resultOutcome(step: DesktopStep, res: ExecutionResult): CommandOutcome {
    return {
      handled: true,
      kind: step.action,
      text: this.outcomeText(step, res),
      executed: res.executed,
      unverified: res.unverified,
      dryRun: res.dryRun,
    };
  }

  private async handleNumber(command: 'show' | 'hide' | number, raw: string, opts: CommandOptions): Promise<CommandOutcome> {
    if (command === 0 || (typeof command === 'number' && !this.numbers.active)) {
      this.numbers.clear();
      return { handled: true, kind: 'number', text: 'No matching number. Try “show numbers”.' };
    }
    if (command === 'show' || command === 'hide') {
      if (this.config.dryRun) {
        return { handled: true, kind: 'dry-run', dryRun: true, text: `试运行：${command === 'show' ? 'show numbers' : 'hide numbers'}` };
      }
      if (command === 'show') {
        try {
          await this.ensureBounds();
        } catch (err) {
          return { handled: true, kind: 'error', text: `无法读取屏幕尺寸：${(err as Error).message}` };
        }
      }
      const text = await this.numbers.run(command);
      return { handled: true, kind: 'number', text };
    }
    // 选择编号：始终审批
    const review: CommandReview = { id: '', kind: 'number', summary: `点击编号 ${command}`, steps: [`click #${command}`] };
    if (!opts.approve) {
      const id = randomUUID();
      const entry: PendingEntry = { id, kind: 'number', n: command, expires: this.now() + PENDING_TTL_MS, review: { ...review, id } };
      this.pending.set(id, entry);
      return { handled: true, kind: 'review', needsApproval: true, pendingId: id, review: entry.review, text: `需要确认：点击编号 ${command}` };
    }
    if (!(await opts.approve({ step: { action: 'click' }, summary: `点击编号 ${command}`, numbered: true }))) {
      return { handled: true, kind: 'cancelled', text: 'Action cancelled' };
    }
    const text = await this.numbers.run(command);
    return { handled: true, kind: 'number', text };
  }

  /* ----------------------------- 指认标注 ----------------------------- */

  private async pointAt(target: { label: string; button?: string }, opts: CommandOptions): Promise<CommandOutcome | null> {
    const items = await this.mapControls();
    const item = findLabel(items, { label: target.label, button: target.button });
    if (item) {
      const ok = await this.access.matches(item.target);
      if (!ok) return { handled: true, kind: 'point', text: 'Paused · The target changed. Ask again.' };
      const res = await this.executeApproved([{ action: 'label', text: target.label, x: item.x, y: item.y }], [], opts.signal);
      return { handled: true, kind: 'point', text: `已标注「${target.label}」`, executed: res.executed };
    }
    // OCR 兜底：仅英文/数字标签会命中（与 OpenSky 的 OCR 标签匹配一致）
    if (!this.ocrFn && !tesseractAvailable(this.env)) return null;
    let frame;
    try {
      frame = await this.controller.frame();
    } catch {
      return null;
    }
    const hit = this.ocrFn
      ? await this.ocrFn(frame.path, target.label, frame.shot.width, frame.shot.height)
      : await readLabel(frame.path, target.label, frame.shot.width, frame.shot.height, { env: this.env });
    if (!hit) return null;
    const step: DesktopStep = { action: 'label', text: target.label, x: hit.x, y: hit.y };
    const res = await this.executeApproved([step], [], opts.signal);
    return { handled: true, kind: 'point', text: `已标注「${target.label}」（OCR 定位）`, executed: res.executed };
  }

  /* ----------------------------- 工作流 ----------------------------- */

  private workflowHost(approve: ApproveFn, voice: boolean, signal?: AbortSignal): WorkflowReplayHost {
    return {
      signal,
      map: () => this.mapControls(),
      matches: async (item) => Boolean(await this.access.matches(item.target)),
      runStep: async (step) => {
        if (this.config.dryRun) return { ok: true, unverified: false };
        // 保存的工作流：敏感步骤一律审批（即使审批模式是 never / clicks）
        if (needsReview(step)) {
          const ok = await approve({ step, summary: describeStep(step) });
          if (!ok) throw new Error('Action cancelled');
        }
        const res = await this.controller.executeSteps([step], { reviewMode: 'never', approve: () => true, signal });
        this.remember(res);
        if (step.action === 'scroll' && step.dy) this.commands.completed(step);
        return { ok: true, unverified: res.unverified };
      },
    };
  }

  private async handleWorkflow(raw: string, opts: CommandOptions): Promise<CommandOutcome> {
    const text = opts.voice ? raw.replace(/[.?!。]+$/u, '').trimEnd() : raw;
    // 预览：run 且没有 approve 回调时，先检查有没有敏感步骤需要审批
    const verbMatch = /^(save|delete|run)\s+workflow\b/i.exec(text.trim());
    const verb = verbMatch?.[1]?.toLowerCase();
    if (verb === 'run' && !opts.approve) {
      result: {
        const match = /^(run)\s+workflow\s+([a-z][a-z0-9 -]*?)(?: (?:with (.+)|([\[{].*)))?$/i.exec(text.trim());
        if (match) {
          const name = match[2]!.trim().toLowerCase().replace(/\s+/g, '-');
          try {
            const saved = readWorkflows(this.directory);
            if (!Object.hasOwn(saved, name)) break result;
            const bound = bindWorkflow(compileWorkflow(saved[name], this.platform), match[4], match[3]);
            const sensitive = bound.filter((s) => needsReview(s));
            if (!sensitive.length) break result;
            const id = randomUUID();
            const review: CommandReview = {
              id,
              kind: 'workflow',
              summary: `运行工作流 ${name}（${bound.length} 步，其中 ${sensitive.length} 步需要确认）`,
              steps: bound.map(describeStep),
            };
            const entry: PendingEntry = { id, kind: 'workflow', input: raw, voice: Boolean(opts.voice), expires: this.now() + PENDING_TTL_MS, review };
            this.pending.set(id, entry);
            return { handled: true, kind: 'review', needsApproval: true, pendingId: id, review, text: `需要确认：${review.summary}` };
          } catch {
            // 让正式执行路径给出统一的错误信息
            break result;
          }
        }
      }
    }
    if (this.config.dryRun && (verb === 'run' || verb === 'list')) {
      return { handled: true, kind: 'dry-run', dryRun: true, text: `试运行：${text}` };
    }
    try {
      const out = await workflow(text, {
        directory: this.directory,
        voice: opts.voice,
        platform: this.platform,
        replay: this.workflowHost(opts.approve ?? (() => false), Boolean(opts.voice), opts.signal),
      });
      return { handled: true, kind: 'workflow', text: out };
    } catch (err) {
      return { handled: true, kind: 'workflow', text: (err as Error).message };
    }
  }

  /* ----------------------------- 审批确认 ----------------------------- */

  private expirePending(): void {
    const now = this.now();
    for (const [id, entry] of this.pending) if (entry.expires < now) this.pending.delete(id);
  }

  reviewOf(id: string): CommandReview | null {
    return this.pending.get(id)?.review ?? null;
  }

  /** 用户对挂起审批做出决定：allow=true 执行，false 取消 */
  async confirm(id: string, allow: boolean, opts: { signal?: AbortSignal } = {}): Promise<CommandOutcome> {
    this.expirePending();
    const entry = this.pending.get(id);
    if (!entry) return { handled: true, kind: 'expired', text: '审批已过期或不存在，请重新发指令。' };
    this.pending.delete(id);
    if (!allow) return { handled: true, kind: 'cancelled', text: 'Action cancelled' };
    try {
      if (entry.kind === 'step') {
        const res = await this.executeApproved([entry.step], [false], opts.signal);
        return this.resultOutcome(entry.step, res);
      }
      if (entry.kind === 'number') {
        if (this.config.dryRun) return { handled: true, kind: 'dry-run', dryRun: true, text: `试运行：点击编号 ${entry.n}` };
        const textOut = await this.numbers.run(entry.n);
        return { handled: true, kind: 'number', text: textOut };
      }
      // workflow：重放并自动通过之后的审批（本次确认覆盖整个回放）
      const out = await workflow(entry.input, {
        directory: this.directory,
        voice: entry.voice,
        platform: this.platform,
        replay: this.workflowHost(() => true, entry.voice, opts.signal),
      });
      return { handled: true, kind: 'workflow', text: out };
    } catch (err) {
      return { handled: true, kind: 'error', text: (err as Error).message };
    }
  }

  /* ----------------------------- 工具（desktop.act） ----------------------------- */

  /**
   * Agent 工具用：执行 OpenSky 风格的步骤数组。审批由 Guys 的 Policy/工具审批负责，
   * 这里不再弹二次审批（reviewMode:'never'），但接管检测、动作后验证、标注/录屏/裁剪全部生效。
   */
  async runToolSteps(steps: DesktopStep[], dryRun = false): Promise<ExecutionResult> {
    const res = await this.controller.executeSteps(steps, {
      reviewMode: 'never',
      approve: () => true,
      dryRun: dryRun || this.config.dryRun,
    });
    this.remember(res);
    for (const s of steps) if (s.action === 'scroll' && s.dy && res.ok) this.commands.completed(s);
    return res;
  }

  /* ----------------------------- 状态 ----------------------------- */

  async status(): Promise<DesktopStatus> {
    let controls: ControlProbe;
    try {
      controls = await probeControls(this.platform, this.env);
    } catch {
      controls = { available: false, backend: null, reason: '探测失败' };
    }
    let overlay: OverlayProbe;
    try {
      overlay = await probeOverlay(this.platform, this.env);
    } catch {
      overlay = { available: false, backend: 'none', reason: '探测失败' };
    }
    let workflows: string[] = [];
    try {
      workflows = listWorkflows(this.directory);
    } catch {
      workflows = [];
    }
    const recording =
      this.platform === 'darwin' || this.platform === 'linux' ? Boolean(findCommand('ffmpeg')) : Boolean(findCommand('ffmpeg'));
    return {
      enabled: this.enabled,
      platform: String(this.platform),
      localCommands: true,
      language: this.config.language,
      approval: this.config.approval,
      pointerMode: this.config.pointerMode,
      dryRun: this.config.dryRun,
      controls,
      overlay: { ...overlay, backend: this.controller.overlay.backend as OverlayProbe['backend'] },
      ocr: tesseractAvailable(this.env),
      recording: this.platform === 'darwin' ? true : recording,
      clipboard: this.platform === 'win32' || this.platform === 'darwin' ? true : Boolean(findCommand('xclip')),
      workflows,
      numbersActive: this.numbers.active,
      directory: this.directory,
    };
  }

  /* ----------------------------- 供测试/调试 ----------------------------- */

  /** 直接运行一条工作流文本（跳过路由解析），返回结束语 */
  async runWorkflowText(text: string, opts: { voice?: boolean; approve?: ApproveFn; signal?: AbortSignal } = {}): Promise<string> {
    return workflow(text, {
      directory: this.directory,
      voice: opts.voice,
      platform: this.platform,
      replay: this.workflowHost(opts.approve ?? (() => true), Boolean(opts.voice), opts.signal),
    });
  }

  close(): void {
    this.numbers.clear();
    this.access.close();
    this.controller.close();
  }
}

export { launchApp, compileWorkflow, bindWorkflow, replayWorkflow, workflowsFile, needsReview, chineseCommands };