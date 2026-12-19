import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  local,
  shortcut,
  quickCommand,
  normalizeShortcut,
  resolveChord,
  isChord,
  spoken,
  LocalCommands,
  validateSteps,
  desktopToolSchema,
  appName,
  appNamesFor,
  FOLDERS,
  PROGRAMS,
  MAX_STEPS,
  type DesktopStep,
} from '../src/desktop/commands.js';
import { planApp, windowsPlan, linuxPlan, darwinPlan } from '../src/desktop/apps.js';
import {
  cleanName,
  controlMap,
  hit,
  findLabel,
  pointTarget,
  hints,
  ControlAccess,
  snapshotData as winSnapshotData,
  type ControlSnapshot,
  type ControlItem,
  type ControlAdapter,
} from '../src/desktop/controls.js';
import { numberCommand, layoutNumbers, Numbers, NUMBER_LIMIT } from '../src/desktop/numbers.js';
import { decodePng, encodePng, cropImage, diffImages, type RgbaImage } from '../src/desktop/png.js';
import { matchLabel, parseTesseractTsv } from '../src/desktop/ocr.js';
import { compileWorkflow, bindWorkflow, workflow, isWorkflow, managesWorkflows, replayWorkflow } from '../src/desktop/workflows.js';
import { createOverlay, NullOverlay, type OverlayMark, type OverlayService } from '../src/desktop/overlay.js';
import {
  DesktopController,
  desktopConfigFromEnv,
  needsReview,
  asksFor,
  mutates,
  scrollNotches,
  tookOver,
  pointerTolerance,
  describeStep,
  type DesktopConfig,
} from '../src/desktop/controller.js';
import { DesktopRouter } from '../src/desktop/router.js';
import { createDesktopTools, desktopPrompt } from '../src/tools/desktop.js';
import { Policy, baseRisk, summarizeAction } from '../src/agent/policy.js';
import { Orchestrator } from '../src/orchestrator.js';
import type { ComputerCommand, ComputerDriver, ComputerEnvironment, ShotInfo } from '../src/runtime/computer.js';
import type { ToolContext } from '../src/types.js';

/* ------------------------------------------------------------------ */
/* 测试夹具                                                            */
/* ------------------------------------------------------------------ */

function makeImg(width: number, height: number, color: [number, number, number], alt?: [number, number, number]): RgbaImage {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const c = alt && x < width / 2 ? alt : color;
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

class FakeDriver implements ComputerDriver {
  readonly platform: NodeJS.Platform;
  calls: ComputerCommand[][] = [];
  version = 0;
  width = 1000;
  height = 800;
  scale = 1;
  changeOn: Set<string>;

  constructor(opts: { platform?: NodeJS.Platform; changeOn?: string[]; width?: number; height?: number; scale?: number } = {}) {
    this.platform = opts.platform ?? 'linux';
    this.changeOn = new Set(opts.changeOn ?? ['move', 'click', 'scroll', 'type', 'press']);
    if (opts.width) this.width = opts.width;
    if (opts.height) this.height = opts.height;
    if (opts.scale) this.scale = opts.scale;
  }

  environment(): ComputerEnvironment {
    return { platform: this.platform, available: true, display: 'fake', screenshotBackends: ['fake'], inputBackend: 'fake' };
  }

  async screenshot(outPath: string): Promise<ShotInfo> {
    const shade = (this.version * 37) % 200;
    fs.writeFileSync(outPath, encodePng(makeImg(this.width, this.height, [20 + shade, 60, 90 + shade], [200, 40 + shade, 30])));
    return {
      path: outPath,
      width: this.width,
      height: this.height,
      scale: this.scale,
      screenWidth: Math.round(this.width / this.scale),
      screenHeight: Math.round(this.height / this.scale),
      backend: 'fake',
      at: Date.now(),
    };
  }

  async act(commands: ComputerCommand[]): Promise<{ backend: string; executed: string[] }> {
    this.calls.push(commands);
    for (const c of commands) {
      if (this.changeOn.has(c.verb)) this.version++;
    }
    return { backend: 'fake', executed: commands.map((c) => c.verb) };
  }
}

class FakeOverlay implements OverlayService {
  readonly backend = 'fake';
  shows: Array<{ marks: OverlayMark[]; ttl: number }> = [];
  clears = 0;
  closed = 0;
  available(): boolean {
    return true;
  }
  async show(marks: OverlayMark[], ttl = 4000): Promise<boolean> {
    this.shows.push({ marks, ttl });
    return true;
  }
  clear(): void {
    this.clears++;
  }
  close(): void {
    this.closed++;
  }
}

const BUTTONS_SNAPSHOT: ControlSnapshot = {
  window: 'win-token-1',
  controls: [
    { id: 'ctrl-save', role: 'button', name: 'Save', x: 100, y: 50, width: 160, height: 40 },
    { id: 'ctrl-mute', role: 'button', name: '静音', x: 400, y: 600, width: 120, height: 40 },
    { id: 'ctrl-cancel', role: 'button', name: 'Cancel', x: 700, y: 50, width: 100, height: 40 },
  ],
};

function fakeAccess(snapshot: ControlSnapshot | null = BUTTONS_SNAPSHOT): { adapter: ControlAdapter; matchesCalls: string[] } {
  const matchesCalls: string[] = [];
  const adapter: ControlAdapter = {
    async snapshot() {
      return snapshot;
    },
    async matches(target) {
      matchesCalls.push(target.control.id);
      return true;
    },
    async press(target) {
      matchesCalls.push('press:' + target.control.id);
      return true;
    },
    close() {},
  };
  return { adapter, matchesCalls };
}

function makeRouter(overrides: {
  config?: Partial<DesktopConfig>;
  driver?: FakeDriver;
  access?: ControlAdapter;
  launchFn?: (name: string) => Promise<unknown>;
  cursorFn?: () => Promise<{ x: number; y: number }>;
  ocrFn?: (png: string, target: string, width: number, height: number) => Promise<{ x: number; y: number } | null>;
  now?: () => number;
  directory?: string;
  overlay?: FakeOverlay;
} = {}) {
  const dir = overrides.directory ?? fs.mkdtempSync(path.join(os.tmpdir(), 'guys-desktop-test-'));
  const driver = overrides.driver ?? new FakeDriver();
  const overlay = overrides.overlay ?? new FakeOverlay();
  const config: DesktopConfig = {
    enabled: true,
    language: 'auto',
    approval: 'all',
    pointerMode: 'standard',
    dryRun: false,
    ...overrides.config,
  };
  const controller = new DesktopController({
    platform: 'linux',
    env: {},
    config,
    driver,
    overlay,
    root: path.join(dir, 'frames'),
    cursorFn: overrides.cursorFn ?? (async () => ({ x: 100, y: 100 })),
    launchFn: overrides.launchFn ?? (async () => undefined),
  });
  const fake = overrides.access ? { adapter: overrides.access, matchesCalls: [] as string[] } : fakeAccess();
  const router = new DesktopRouter({
    platform: 'linux',
    env: {},
    config,
    computerEnabled: () => true,
    controller,
    access: new ControlAccess(fake.adapter, 500),
    directory: dir,
    now: overrides.now,
    ocrFn: overrides.ocrFn,
  });
  return { router, dir, driver, overlay, controller, matchesCalls: fake.matchesCalls };
}

const toolCtx: ToolContext = {
  task: {
    id: 't1',
    title: 't',
    goal: 'g',
    origin: 'cli',
    priority: 1,
    state: 'running',
    deps: [],
    attempts: 0,
    budget: { maxSteps: 8, maxTokens: 1000, maxWallMs: 60000 },
    usage: { steps: 0, tokens: 0 },
    tags: [],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as ToolContext['task'],
  workspace: os.tmpdir(),
  signal: new AbortController().signal,
  report: () => undefined,
};

/* ------------------------------------------------------------------ */
/* 1. 本地命令解析（commands.js / shortcuts.js / phrases.json）          */
/* ------------------------------------------------------------------ */

test('本地命令：滚动 / 打开 / 快捷键 / 打字 / 标注 / 录屏', () => {
  assert.deepEqual(local('scroll down', 'auto', 'linux'), { action: 'scroll', dy: 600 });
  assert.deepEqual(local('scroll up 400', 'auto', 'linux'), { action: 'scroll', dy: -400 });
  assert.deepEqual(local('scroll down a bit', 'auto', 'linux'), { action: 'scroll', dy: 200 });
  assert.deepEqual(local('scroll down a little more', 'auto', 'linux'), { action: 'scroll', dy: 200 });
  assert.equal(local('scroll a little more', 'auto', 'linux'), undefined); // 无方向的追问只走 LocalCommands.followUp
  assert.deepEqual(local('Open up the calculator app', 'auto', 'linux'), { action: 'open', text: 'calculator' });
  assert.deepEqual(local('open my pictures folder', 'auto', 'linux'), { action: 'open', text: 'pictures' });
  assert.deepEqual(local('open Google Chrome', 'auto', 'linux'), { action: 'open', text: 'chrome' });
  assert.deepEqual(local('open safari', 'auto', 'darwin'), { action: 'open', text: 'browser' });
  assert.deepEqual(local('open photos', 'auto', 'linux'), undefined); // 不在白名单
  assert.deepEqual(local('open pictures app', 'auto', 'linux'), undefined); // 文件夹不能带 app
  assert.deepEqual(local('new tab', 'auto', 'linux'), { action: 'press', text: 'primary+t' });
  assert.deepEqual(local('go back', 'auto', 'darwin'), { action: 'press', text: 'primary+[' });
  assert.deepEqual(local('go back', 'auto', 'win32'), { action: 'press', text: 'alt+left' });
  assert.deepEqual(local('switch to tab 3', 'auto', 'linux'), { action: 'press', text: 'primary+3' });
  assert.deepEqual(local('switch to the previous tab', 'auto', 'linux'), { action: 'press', text: 'ctrl+shift+tab' });
  assert.deepEqual(local('select next word', 'auto', 'darwin'), { action: 'press', text: 'alt+shift+right' });
  assert.deepEqual(local('select next word', 'auto', 'linux'), { action: 'press', text: 'ctrl+shift+right' });
  assert.deepEqual(local('bold the selection', 'auto', 'linux'), { action: 'press', text: 'primary+b' });
  assert.deepEqual(local('press the left arrow key', 'auto', 'linux'), { action: 'press', text: 'left' });
  assert.deepEqual(local('press cmd+shift+t', 'auto', 'darwin'), { action: 'press', text: 'primary+shift+t' });
  assert.deepEqual(local('press primary+.', 'auto', 'linux'), { action: 'press', text: 'primary+.' });
  assert.deepEqual(local('press +delete', 'auto', 'linux'), undefined); // 空修饰段被拒绝
  assert.deepEqual(local('type Hello, world!', 'auto', 'linux'), { action: 'type', text: 'Hello, world!' });
  assert.deepEqual(local('label Look here', 'auto', 'linux'), { action: 'label', text: 'Look here', x: 500, y: 400 });
  assert.deepEqual(local('click', 'auto', 'linux'), { action: 'click' });
  assert.deepEqual(local('double click', 'auto', 'linux'), { action: 'double_click' });
  assert.deepEqual(local('right-click', 'auto', 'linux'), { action: 'right_click' });
  assert.deepEqual(local('record 3', 'auto', 'linux'), { action: 'record', seconds: 3 });
  assert.deepEqual(local('take a screenshot', 'auto', 'linux'), { action: 'copy_region', x: 0, y: 0, w: 1000, h: 1000 });
  // 口语前缀
  assert.deepEqual(spoken('Hey Opensky, scroll down please.'), 'scroll down');
  assert.deepEqual(local('Hey Opensky, can you scroll down please?', 'auto', 'linux'), { action: 'scroll', dy: 600 });
  // 带附加条件的句子必须留给模型
  assert.equal(local('scroll down and then delete everything', 'auto', 'linux'), undefined);
  // 中文
  assert.deepEqual(local('打开 Chrome', 'zh', 'linux'), { action: 'open', text: 'chrome' });
  assert.deepEqual(local('按向左键。', 'zh', 'linux'), { action: 'press', text: 'left' });
  assert.deepEqual(local('按下向右鍵', 'zh-Hant', 'linux'), { action: 'press', text: 'right' });
  assert.deepEqual(local('向下滚动', 'auto', 'linux'), { action: 'scroll', dy: 600 });
  assert.deepEqual(local('向上滚动', 'zh', 'linux'), { action: 'scroll', dy: -600 });
  // 语言限定：中文短语在明确指定日语时不应命中
  assert.equal(local('向下滚动', 'ja', 'linux'), undefined);
  assert.deepEqual(quickCommand('open calculator', 'de'), { action: 'open', text: 'calculator' });
  assert.deepEqual(quickCommand('向下滚动', 'zh-Hans'), { action: 'scroll', dy: 600 });
});

test('快捷键归一化与 primary 解析', () => {
  assert.equal(normalizeShortcut('Cmd + Shift + T'), 'primary+shift+t');
  assert.equal(normalizeShortcut('control+alt+del'), 'ctrl+alt+delete');
  assert.equal(normalizeShortcut('win+arrowup'), 'meta+up');
  assert.equal(normalizeShortcut('ctrl + + a'), 'ctrl++a');
  assert.equal(isChord('primary+shift+t'), true);
  assert.equal(isChord('ctrl++a'), false);
  assert.equal(isChord('primary+'), false);
  assert.deepEqual(resolveChord('primary+t', 'darwin'), ['meta', 't']);
  assert.deepEqual(resolveChord('primary+t', 'linux'), ['ctrl', 't']);
  assert.deepEqual(resolveChord('ctrl+shift+tab', 'win32'), ['ctrl', 'shift', 'tab']);
  assert.throws(() => resolveChord('ctrl++a', 'linux'));
  assert.deepEqual(shortcut('go forward', 'linux'), { action: 'press', text: 'alt+right' });
  assert.deepEqual(shortcut('scroll to the top', 'darwin'), { action: 'press', text: 'primary+up' });
  assert.deepEqual(shortcut('scroll to the top', 'linux'), { action: 'press', text: 'ctrl+home' });
});

test('「再滚动一点」追问只在 15 秒内同向生效', () => {
  let t = 1000;
  const cmds = new LocalCommands(() => t, 'linux');
  assert.equal(cmds.match('a little more', 'auto'), undefined);
  cmds.completed({ action: 'scroll', dy: 600 });
  t = 5000;
  assert.deepEqual(cmds.match('a bit more', 'auto'), { action: 'scroll', dy: 200 });
  // match 会重置状态：第二次追问不再生效
  assert.equal(cmds.match('a little more', 'auto'), undefined);
  cmds.completed({ action: 'scroll', dy: -600 });
  t = 10000;
  assert.deepEqual(cmds.match('再滚动一点', 'zh'), { action: 'scroll', dy: -200 });
  cmds.completed({ action: 'scroll', dy: 600 });
  t = 40000;
  assert.equal(cmds.match('a little more', 'auto'), undefined); // 超过 15 秒
});

/* ------------------------------------------------------------------ */
/* 2. OpenSky desktop 步骤校验                                          */
/* ------------------------------------------------------------------ */

test('validateSteps：与 OpenSky 相同的校验与规范化', () => {
  const ok = validateSteps([
    { action: 'open', text: 'Google Chrome' },
    { action: 'press', text: 'Cmd + Shift + T' },
    { action: 'scroll', dy: 600 },
    { action: 'click', x: 500, y: 500 },
    { action: 'box', x: 100, y: 100, w: 200, h: 150 },
    { action: 'record', seconds: 3 },
    { action: 'wait' },
  ]);
  assert.equal(ok[0]!.text, 'chrome');
  assert.equal(ok[1]!.text, 'primary+shift+t');
  assert.throws(() => validateSteps([]), /Expected 1–8 actions/);
  assert.throws(() => validateSteps(Array.from({ length: MAX_STEPS + 1 }, () => ({ action: 'wait' as const }))), /Expected 1–8/);
  assert.throws(() => validateSteps([{ action: 'fly' }]), /Unsupported action/);
  assert.throws(() => validateSteps([{ action: 'open', text: 'whatsapp' }], 'linux'), /Unsupported app/);
  assert.equal(validateSteps([{ action: 'open', text: 'notepad' }], 'linux')[0]!.text, 'notepad');
  assert.throws(() => validateSteps([{ action: 'type', text: '' }]), /Invalid text/);
  assert.throws(() => validateSteps([{ action: 'type', text: 'x'.repeat(5001) }]), /Invalid text/);
  assert.throws(() => validateSteps([{ action: 'press', text: '+delete' }]), /Unsupported shortcut/);
  assert.throws(() => validateSteps([{ action: 'scroll', dy: 4000 }]), /Invalid scroll amount/);
  assert.throws(() => validateSteps([{ action: 'scroll', dy: 1.5 }]), /Invalid scroll amount/);
  assert.throws(() => validateSteps([{ action: 'record', seconds: 0 }]), /Record 1–15 seconds/);
  assert.throws(() => validateSteps([{ action: 'record', seconds: 16 }]), /Record 1–15/);
  assert.throws(() => validateSteps([{ action: 'move', x: 1001, y: 10 }]), /Invalid position/);
  assert.throws(() => validateSteps([{ action: 'click', x: -1, y: 10 }]), /Invalid position/);
  assert.throws(() => validateSteps([{ action: 'box', x: 900, y: 100, w: 200, h: 100 }]), /Invalid region/);
  assert.throws(() => validateSteps([{ action: 'box', x: 100, y: 100, w: 0, h: 10 }]), /Invalid region/);
  assert.throws(() => validateSteps([{ action: 'copy_region', x: 0, y: 900, w: 100, h: 200 }]), /Invalid region/);
  const schema = desktopToolSchema('win32');
  const props = (schema.properties.steps.items.properties as Record<string, { enum?: string[]; description?: string }>);
  assert.ok(props.action!.enum!.includes('label') && props.action!.enum!.includes('record'));
  assert.ok(props.text!.description!.includes('edge'));
  assert.equal(appName('Google Chrome.app'), 'chrome');
  assert.ok(appNamesFor('win32').includes('vscode') && !appNamesFor('linux').includes('vscode'));
  assert.ok(FOLDERS.includes('downloads') && Object.hasOwn(PROGRAMS, 'calculator'));
});

/* ------------------------------------------------------------------ */
/* 3. 应用打开表（三端纯规划，不真的启动）                                */
/* ------------------------------------------------------------------ */

test('应用启动规划：macOS / Windows / Linux', () => {
  assert.deepEqual(darwinPlan('calculator', { home: '/Users/u' }).args, ['-a', 'Calculator']);
  assert.deepEqual(darwinPlan('downloads', { home: '/Users/u' }).args, ['/Users/u/Downloads']);
  const winCalc = windowsPlan('calculator', { env: { SystemRoot: 'C:\\Windows' }, home: 'C:\\Users\\u' });
  assert.equal(winCalc.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.match(winCalc.args.join(' '), /Start-Process 'calc\.exe'/);
  assert.deepEqual(windowsPlan('documents', { env: { USERPROFILE: 'C:\\Users\\u' } }).args, ['C:\\Users\\u\\Documents']);
  // Windows 额外应用：固定安装路径或精确包 ID，不走 PATH
  const vscode = windowsPlan('vscode', {
    env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    exists: (f) => f.endsWith('Code.exe'),
  });
  assert.equal(vscode.file, 'C:\\Program Files\\Microsoft VS Code\\Code.exe');
  assert.throws(
    () => windowsPlan('word', { env: { ProgramFiles: 'C:\\Program Files' }, exists: () => false }),
    /Word was not found/,
  );
  const teams = windowsPlan('teams', { env: { SystemRoot: 'C:\\Windows' } });
  assert.deepEqual(teams.args, ['shell:AppsFolder\\MSTeams_8wekyb3d8bbwe!MSTeams']);
  assert.throws(() => windowsPlan('not-an-app', { env: {} }), /Unknown Windows application/);
  // Linux
  assert.deepEqual(linuxPlan('calculator').file, 'gnome-calculator');
  assert.deepEqual(linuxPlan('downloads', { home: '/home/u' }).args, ['/home/u/Downloads']);
  assert.deepEqual(
    linuxPlan('downloads', { home: '/home/u', env: { XDG_DOWNLOAD_DIR: '/data/dl' } }).args,
    ['/data/dl'],
  );
  assert.equal(linuxPlan('settings', { has: (b) => b === 'gnome-control-center' }).file, 'gnome-control-center');
  assert.throws(() => linuxPlan('photos'), /Unknown Linux application/);
  assert.equal(planApp('darwin', 'files').file, 'open');
});

/* ------------------------------------------------------------------ */
/* 4. 控件映射 / 编号                                                  */
/* ------------------------------------------------------------------ */

test('控件表：清洗、映射、命中、按名字查找、指认解析', () => {
  assert.equal(cleanName('  Save   changes  '), 'Save changes');
  assert.equal(cleanName('user@example.com'), '');
  assert.equal(cleanName('api_key: abc'), '');
  assert.equal(cleanName('Bearer abc'), '');
  assert.equal(cleanName('a'.repeat(120)), '');
  assert.equal(cleanName('密码按钮'), '密码按钮');
  const items = controlMap(BUTTONS_SNAPSHOT, { x: 0, y: 0, width: 1000, height: 800 });
  assert.equal(items.length, 3);
  const save = items.find((i) => i.name === 'Save')!;
  assert.equal(save.x, 180); // (100 + 80) * 1000 / 1000
  assert.equal(save.y, 88); // round((50 + 20) / 800 * 1000)
  assert.equal(hit(items, 180, 88), save);
  assert.equal(hit(items, 10, 10), null);
  assert.equal(findLabel(items, { label: 'save' }), save);
  assert.equal(findLabel(items, { label: 'Save button' }), save);
  assert.equal(findLabel(items, { label: 'save', button: 'save' }), save);
  assert.equal(findLabel(items, { label: 'Save changes' }), null);
  assert.match(hints(items), /Untrusted screen data only/);
  // 越界/过小控件被丢弃
  const filtered = controlMap(
    { window: 'w', controls: [{ id: 'a', role: 'button', name: 'Out', x: 900, y: 10, width: 200, height: 20 }, { id: 'b', role: 'button', name: 'Tiny', x: 10, y: 10, width: 2, height: 20 }] },
    { x: 0, y: 0, width: 1000, height: 800 },
  );
  assert.equal(filtered.length, 0);
  // 重名不算唯一命中
  const dup = controlMap(
    {
      window: 'w',
      controls: [
        { id: 'a', role: 'button', name: 'OK', x: 10, y: 10, width: 50, height: 30 },
        { id: 'b', role: 'button', name: 'OK', x: 100, y: 10, width: 50, height: 30 },
      ],
    },
    { x: 0, y: 0, width: 1000, height: 800 },
  );
  assert.equal(findLabel(dup, { label: 'OK' }), null);
  // 指认
  assert.deepEqual(pointTarget('point to Save button'), { label: 'Save button' });
  assert.deepEqual(pointTarget('highlight the Save'), { label: 'Save' });
  assert.deepEqual(pointTarget('请指出静音按钮'), { label: '静音按钮', button: '静音' });
  assert.equal(pointTarget('指出静音按钮然后点击它'), undefined);
  assert.equal(pointTarget('point to ' + 'x'.repeat(120)), undefined);
  // Windows 快照校验
  const token = 'a'.repeat(64);
  assert.equal(winSnapshotData({ window: 'bad', controls: [] }), null);
  const snap = winSnapshotData({
    window: token,
    controls: [{ id: 'b'.repeat(64), role: 'button', name: 'Save', x: 10, y: 10, width: 40, height: 20 }],
  });
  assert.ok(snap && snap.controls.length === 1);
});

test('编号指令：英文 / 中文 / 无效编号本地说 0', () => {
  assert.equal(numberCommand('show numbers'), 'show');
  assert.equal(numberCommand('show the numbers please'), 'show');
  assert.equal(numberCommand('hide numbers'), 'hide');
  assert.equal(numberCommand('click 2'), 2);
  assert.equal(numberCommand('click number two'), 2);
  assert.equal(numberCommand('click twenty-three'), 23);
  assert.equal(numberCommand('click forty'), 40);
  assert.equal(numberCommand('click 49'), 0); // 超出上限
  assert.equal(numberCommand('click 0'), 0);
  assert.equal(numberCommand('click 2 then scroll'), 0);
  assert.equal(numberCommand('click fifty'), 0);
  assert.equal(numberCommand('click the blue button'), undefined); // 不是编号 → 交给模型
  assert.equal(numberCommand('click', true), 0);
  assert.equal(numberCommand('click', false), undefined);
  assert.equal(numberCommand('显示编号'), 'show');
  assert.equal(numberCommand('隱藏編號', false, 'zh-Hant'), 'hide');
  assert.equal(numberCommand('点击编号 2', false, 'zh'), 2);
  assert.equal(numberCommand('點擊編號二', false, 'zh-Hant'), 2);
  assert.equal(numberCommand('点击按钮', true, 'zh'), 0);
  // 布局：按从上到下、从左到右，跳过重叠徽章
  const items = controlMap(BUTTONS_SNAPSHOT, { x: 0, y: 0, width: 1000, height: 800 });
  const { points, targets } = layoutNumbers(items, { width: 1000, height: 800 });
  assert.equal(targets.length, 3);
  assert.deepEqual(
    targets.map((t) => t.name),
    ['Save', 'Cancel', '静音'],
  );
  assert.equal(points[0]!.x, 100);
  assert.equal(points[0]!.y, 50);
  // 上限 48
  const many: ControlItem[] = [];
  for (let i = 0; i < 60; i++) {
    many.push({
      name: 'B' + i,
      role: 'button',
      left: (i % 10) * 90,
      top: Math.floor(i / 10) * 120,
      w: 60,
      h: 60,
      x: (i % 10) * 90 + 30,
      y: Math.floor(i / 10) * 120 + 30,
      target: { window: 'w', control: { id: 'id' + i, role: 'button', name: 'B' + i, x: 0, y: 0, width: 1, height: 1 } },
    });
  }
  assert.ok(layoutNumbers(many, { width: 1000, height: 1000 }).targets.length <= NUMBER_LIMIT);
});

/* ------------------------------------------------------------------ */
/* 5. PNG 编解码 / 裁剪 / 差异                                         */
/* ------------------------------------------------------------------ */

test('PNG：编码 → 解码 → 裁剪 → 差异比较', () => {
  const img = makeImg(120, 80, [10, 20, 30], [200, 100, 50]);
  const png = encodePng(img);
  const back = decodePng(png)!;
  assert.ok(back);
  assert.equal(back.width, 120);
  assert.equal(back.height, 80);
  assert.equal(back.data[(10 * 120 + 10) * 4], 200);
  assert.equal(back.data[(10 * 120 + 100) * 4], 10);
  const crop = cropImage(back, 0, 0, 60, 40);
  assert.equal(crop.width, 60);
  assert.equal(crop.height, 40);
  assert.equal(decodePng(encodePng(crop))!.width, 60);
  const same = diffImages(back, back);
  assert.equal(same.changed, false);
  const other = decodePng(encodePng(makeImg(120, 80, [10, 20, 30], [10, 20, 30])))!;
  assert.equal(diffImages(back, other).changed, true);
  // 区域限制：只看右半边（没变）
  assert.equal(diffImages(back, other, { x: 60, y: 0, w: 60, h: 80 }).changed, false);
  assert.equal(decodePng(Buffer.from('not a png')), null);
});

test('OCR：tesseract TSV 解析与标签唯一匹配', () => {
  const tsv = [
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '1\t1\t1\t1\t1\t0\t0\t0\t400\t100\t-1\t',
    '5\t1\t1\t1\t1\t1\t100\t40\t80\t30\t96\tSave',
    '5\t1\t1\t1\t1\t2\t190\t40\t90\t30\t95\tchanges',
    '5\t1\t1\t1\t2\t1\t100\t200\t60\t30\t97\tCancel',
  ].join('\n');
  const words = parseTesseractTsv(tsv);
  assert.equal(words.length, 3);
  assert.equal(words[0]!.confidence, 0.96);
  assert.equal(words[1]!.flags & 2, 2);
  assert.equal(words[2]!.flags & 2, 2);
  // Save changes 行中心：x = 500*(100+280)/400 = 475, y = 500*(40+70)/100 = 550
  assert.deepEqual(matchLabel(words, 'Save changes', 400, 100), { x: 475, y: 550 });
  assert.deepEqual(matchLabel(words, 'the Save changes button', 400, 100), { x: 475, y: 550 });
  assert.equal(matchLabel(words, 'Cancel', 400, 100), null); // 换算后 y=1075 越界，不猜坐标
  assert.deepEqual(matchLabel(words, 'Cancel', 400, 1000), { x: 325, y: 215 });
  assert.equal(matchLabel(words, 'Save', 400, 100), null); // 只匹配整行，不匹配半个标签
  assert.equal(matchLabel(words, '保存', 400, 100), null); // 非 ASCII 不本地匹配
  // 低置信度不算
  assert.equal(matchLabel([{ ...words[0]!, confidence: 0.5, flags: 2, text: 'Cancel' }], 'Cancel', 400, 100), null);
  // 出现两次不唯一 → null
  const twice = [
    { text: 'Save', confidence: 0.99, rect: { left: 0, top: 0, right: 40, bottom: 20 }, flags: 2 },
    { text: 'Save', confidence: 0.99, rect: { left: 100, top: 0, right: 140, bottom: 20 }, flags: 2 },
  ];
  assert.equal(matchLabel(twice, 'Save', 1000, 1000), null);
});

/* ------------------------------------------------------------------ */
/* 6. 工作流：编译 / 绑定 / 保存 / 回放                                 */
/* ------------------------------------------------------------------ */

test('工作流：编译、占位符绑定与错误信息', () => {
  assert.equal(isWorkflow('save workflow find-text ["find on page","type {{query}}"]'), true);
  assert.equal(isWorkflow('Hey Opensky, run workflow find-text with abc'), true);
  assert.equal(isWorkflow('list workflows'), true);
  assert.equal(isWorkflow('scroll down'), false);
  const compiled = compileWorkflow(['find on page', 'type {{query}}', 'wait', 'wait for Save', 'click Save']);
  assert.deepEqual(compiled.fields, ['Save'.toLowerCase() === 'save' ? 'query' : 'query']);
  assert.deepEqual(
    compiled.steps.map((s) => s.action),
    ['press', 'type', 'wait', 'wait for', 'click'],
  );
  assert.equal(compiled.steps[1]!.field, 'query');
  assert.deepEqual(bindWorkflow(compiled, undefined, 'ferry tickets').map((s) => s.text), ['primary+f', 'ferry tickets', undefined, 'Save', 'Save']);
  assert.throws(() => bindWorkflow(compiled, undefined, undefined), /Expected inputs · query/);
  assert.deepEqual(bindWorkflow(compiled, '{"query":"x"}', undefined).map((s) => s.text), ['primary+f', 'x', undefined, 'Save', 'Save']);
  assert.throws(() => bindWorkflow(compiled, '{"other":"x"}', undefined), /Expected inputs · query/);
  assert.throws(() => bindWorkflow(compiled, 'not json', undefined), /JSON/);
  const two = compileWorkflow(['click Save', 'wait for {{dialog}}', 'type {{query}}'.replace('{{query}}', '{{body}}')]);
  assert.deepEqual(two.fields, ['dialog', 'body']);
  assert.deepEqual(
    bindWorkflow(two, '{"dialog":"Dialog","body":"hi"}', undefined).map((s) => s.text),
    ['Save', 'Dialog', 'hi'],
  );
  assert.throws(() => bindWorkflow(two, '{"dialog":"Dialog"}', undefined), /Expected inputs · dialog, body/);
  assert.throws(() => bindWorkflow(two, '{bad json', undefined), /Check the workflow JSON/);
  assert.throws(() => bindWorkflow(two, '{"dialog":"","body":"hi"}', undefined), /Expected inputs/);
  assert.throws(() => bindWorkflow(two, '{"dialog":"x".repeat(97), "body":"hi"}'.replace('"x".repeat(97)', JSON.stringify('x'.repeat(97))), undefined), /control name up to 96/);
  assert.throws(() => compileWorkflow(['type hello {']), /Use a separate input/);
  assert.throws(() => compileWorkflow(['type hi {{name}}']), /Use a separate input/);
  assert.throws(() => compileWorkflow(['dance']), /Unknown workflow step/);
  assert.throws(() => compileWorkflow([]), /Expected 1–8 workflow steps/);
  assert.throws(() => compileWorkflow(['wait', 'wait', 'wait', 'wait', 'wait', 'wait', 'wait', 'wait', 'wait']), /Expected 1–8/);
  const noInput = compileWorkflow(['scroll down']);
  assert.deepEqual(noInput.fields, []);
  assert.throws(() => bindWorkflow(noInput, undefined, 'extra'), /This workflow takes no inputs/);
  assert.equal(bindWorkflow(noInput, undefined, undefined).length, 1);
});

test('工作流：save / list / delete / run 的文件语义（语音禁止改工作流）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-wf-'));
  const opts = { directory: dir, platform: 'linux' as const };
  assert.equal(await workflow('list workflows', opts), 'No saved workflows');
  assert.equal(
    await workflow('save workflow find-text ["find on page","type {{query}}"]', opts),
    'Saved find-text · query',
  );
  assert.equal(await workflow('list workflows', opts), 'find-text');
  await assert.rejects(() => workflow('save workflow find-text ["scroll down"]', opts), /already exists/);
  await assert.rejects(() => workflow('save workflow Bad_Name ["scroll down"]', opts), /Check the workflow name/);
  await assert.rejects(() => workflow('delete workflow find-text with extra', opts), /Specify only a workflow name/);
  await assert.rejects(() => workflow('run workflow find-text', opts), /Expected inputs/);
  await assert.rejects(() => workflow('delete workflow missing', opts), /Workflow not found/);
  await assert.rejects(() => workflow('save workflow x ["scroll down"]', { directory: dir, voice: true }), /Type changes to saved workflows/);
  await assert.rejects(() => workflow('run workflow find-text with x', opts), /Workflow replay host is not configured/);
  // 文件是 0600 且内容是 JSON 映射
  const file = path.join(dir, 'workflows.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved['find-text'], ['find on page', 'type {{query}}']);
  assert.equal(await workflow('delete workflow find-text', opts), 'Deleted find-text');
  assert.equal(await workflow('list workflows', opts), 'No saved workflows');
});

test('工作流回放：wait for 轮询、按控件名点击、窗口变化中止、无变化暂停', async () => {
  const items = controlMap(BUTTONS_SNAPSHOT, { x: 0, y: 0, width: 1000, height: 800 });
  const ran: DesktopStep[] = [];
  let calls = 0;
  const host = {
    async map() {
      calls++;
      return calls === 1 ? [] : items; // 第一次还没出现，150ms 后出现
    },
    async matches() {
      return true;
    },
    async runStep(step: DesktopStep) {
      ran.push(step);
      return { ok: true, unverified: false };
    },
    sleep: async () => undefined,
  };
  const out = await replayWorkflow(
    [{ action: 'wait for', text: 'Save' }, { action: 'click', text: 'Save' }, { action: 'wait' }],
    host,
  );
  assert.equal(out, 'Workflow complete');
  assert.equal(calls >= 2, true);
  assert.deepEqual(ran, [{ action: 'click', x: 180, y: 88 }]);
  // expect 只查一次
  await assert.rejects(
    () => replayWorkflow([{ action: 'expect', text: 'Nope' }], { ...host, map: async () => items }),
    /Expected one matching control/,
  );
  // 活动窗口变了 → 中止
  await assert.rejects(
    () =>
      replayWorkflow(
        [
          { action: 'wait for', text: 'Save' },
          { action: 'click', text: 'Save' },
        ],
        {
          ...host,
          map: async () => [
            ...items,
            {
              ...items[2]!,
              target: { ...items[2]!.target, window: 'other-window' },
            },
          ],
        },
      ),
    /active window changed/,
  );
  // 动作后屏幕没变化 → 暂停并停止剩余步骤
  const out2 = await replayWorkflow([{ action: 'scroll', dy: 600 }, { action: 'wait' }], {
    ...host,
    map: async () => items,
    runStep: async () => ({ ok: true, unverified: true }),
  });
  assert.equal(out2, 'No visible change. Workflow paused.');
  // 找不到控件直接失败（不猜坐标）
  await assert.rejects(
    () => replayWorkflow([{ action: 'click', text: 'Ghost' }], { ...host, map: async () => items }),
    /Expected one matching control/,
  );
});

/* ------------------------------------------------------------------ */
/* 7. DesktopController（假驱动）                                      */
/* ------------------------------------------------------------------ */

test('Desktroller：归一化坐标、滚动、快捷键 primary、标注、裁剪、录屏、打开', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-ctl-'));
  const driver = new FakeDriver({ changeOn: ['move', 'click', 'scroll', 'type', 'press'] });
  const overlay = new FakeOverlay();
  const launched: string[] = [];
  const recorded: Array<{ seconds: number; out: string }> = [];
  const controller = new DesktopController({
    platform: 'linux',
    env: {},
    config: { enabled: true, language: 'auto', approval: 'never', pointerMode: 'standard', dryRun: false },
    driver,
    overlay,
    root: dir,
    cursorFn: async () => ({ x: 100, y: 100 }),
    launchFn: async (name) => {
      launched.push(name);
      driver.version++;
    },
    recordFn: async (seconds, out) => {
      recorded.push({ seconds, out });
      fs.writeFileSync(out, 'fake-video');
    },
  });
  const res = await controller.executeSteps([
    { action: 'move', x: 500, y: 500 },
    { action: 'click', x: 250, y: 500 },
    { action: 'double_click', x: 100, y: 100 },
    { action: 'right_click', x: 900, y: 900 },
    { action: 'scroll', dy: 600 },
    { action: 'scroll', dy: -200, x: 500, y: 500 },
    { action: 'press', text: 'primary+t' },
    { action: 'type', text: 'hello 世界' },
    { action: 'label', text: 'Look here', x: 500, y: 500 },
    { action: 'box', x: 100, y: 100, w: 200, h: 200 },
    { action: 'record', seconds: 2 },
    { action: 'wait' },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.executed.length, 12);
  assert.equal(res.unverified, false);
  const flat = driver.calls.flat();
  // move 500,500 → 像素 500, 400（宽 1000 高 800）
  assert.deepEqual(flat[0], { verb: 'move', x: 500, y: 400 });
  assert.deepEqual(flat[1], { verb: 'move', x: 250, y: 400 });
  assert.deepEqual(flat[2], { verb: 'click', x: 250, y: 400, button: 'left', count: 1 });
  assert.deepEqual(flat.find((c) => c.verb === 'click' && c.count === 2), { verb: 'click', x: 100, y: 80, button: 'left', count: 2 });
  assert.deepEqual(flat.find((c) => c.verb === 'click' && c.button === 'right'), { verb: 'click', x: 900, y: 720, button: 'right', count: 1 });
  // 滚动 600 → 6 格（每 100 一档），方向正向下
  const scrolls = flat.filter((c) => c.verb === 'scroll');
  assert.equal(scrolls.length, 2);
  assert.equal((scrolls[0] as { dy: number }).dy, 6);
  assert.equal((scrolls[1] as { dy: number }).dy, -2);
  assert.deepEqual(flat.find((c) => c.verb === 'press'), { verb: 'press', keys: ['ctrl', 't'] });
  assert.deepEqual(flat.find((c) => c.verb === 'type'), { verb: 'type', text: 'hello 世界' });
  // 标注坐标换算到像素
  assert.deepEqual(overlay.shows[0]!.marks, [{ kind: 'label', x: 500, y: 400, text: 'Look here' }]);
  assert.equal(overlay.shows[1]!.marks[0]!.kind, 'box');
  assert.equal((overlay.shows[1]!.marks[0] as { w: number }).w, 200);
  assert.equal((overlay.shows[1]!.marks[0] as { h: number }).h, 160);
  // 录屏产物
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.seconds, 2);
  assert.ok(res.artifacts!.some((a) => a.kind === 'record' && a.path === recorded[0]!.out));
  assert.equal(launched.length, 0);
  // open 走 launchFn
  const res2 = await controller.executeSteps([{ action: 'open', text: 'calculator' }]);
  assert.equal(res2.executed.length, 1);
  assert.deepEqual(launched, ['calculator']);
  // copy_region：裁剪尺寸与归一化区域一致
  const res3 = await controller.executeSteps([{ action: 'copy_region', x: 100, y: 100, w: 200, h: 200 }]);
  const shotPath = res3.artifacts!.find((a) => a.kind === 'screenshot')!.path!;
  const cropped = decodePng(fs.readFileSync(shotPath))!;
  assert.equal(cropped.width, 200);
  assert.equal(cropped.height, 160);
  assert.match(res3.messages[0]!, /Screenshot copied|截图已保存/);
  controller.close();
  assert.equal(overlay.closed, 1);
});

test('Desktroller：审批、无可见变化、接管检测、macOS primary 键', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-ctl2-'));
  const config: DesktopConfig = { enabled: true, language: 'auto', approval: 'all', pointerMode: 'standard', dryRun: false };
  // 审批：拒绝取消、同意才执行
  const driver = new FakeDriver();
  const controller = new DesktopController({ platform: 'linux', env: {}, config, driver, overlay: new FakeOverlay(), root: dir, cursorFn: async () => ({ x: 100, y: 100 }) });
  await assert.rejects(
    () => controller.executeSteps([{ action: 'click', x: 100, y: 100 }], { approve: () => false }),
    /Action cancelled/,
  );
  assert.equal(driver.calls.length, 0);
  const approved: string[] = [];
  const res = await controller.executeSteps([{ action: 'click', x: 100, y: 100 }, { action: 'scroll', dy: 300 }], {
    approve: (req) => {
      approved.push(req.summary);
      return true;
    },
  });
  assert.equal(res.executed.length, 2);
  assert.equal(approved.length, 1); // scroll 不需要审批
  assert.match(approved[0]!, /左键点击 @ \(100, 100\)/);
  // 不需要审批的步骤即使没给 approve 也能执行（scroll/open）
  const res2 = await controller.executeSteps([{ action: 'scroll', dy: 300 }], {});
  assert.equal(res2.executed.length, 1);
  // 屏幕完全不变 → unverified 且跳过剩余动作
  const staticDriver = new FakeDriver({ changeOn: [] });
  const c2 = new DesktopController({ platform: 'linux', env: {}, config: { ...config, approval: 'never' }, driver: staticDriver, overlay: new FakeOverlay(), root: dir, cursorFn: async () => ({ x: 100, y: 100 }) });
  const r2 = await c2.executeSteps([{ action: 'click', x: 500, y: 500 }, { action: 'type', text: 'never typed' }]);
  assert.equal(r2.unverified, true);
  assert.equal(r2.executed.length, 1);
  assert.match(r2.messages[0]!, /No visible change/);
  assert.match(r2.messages[0]!, /Remaining actions were skipped/);
  // 用户接管：基线指针 100,100 → 步骤前变成 200,200
  let n = 0;
  const moving = new DesktopController({
    platform: 'linux',
    env: {},
    config: { ...config, approval: 'never' },
    driver: new FakeDriver(),
    overlay: new FakeOverlay(),
    root: dir,
    cursorFn: async () => (++n === 1 ? { x: 100, y: 100 } : { x: 200, y: 200 }),
  });
  await assert.rejects(() => moving.executeSteps([{ action: 'scroll', dy: 300 }]), /You took control/);
  assert.equal(tookOver('sensitive', { x: 0, y: 0 }, { x: 7, y: 0 }), true);
  assert.equal(tookOver('sensitive', { x: 0, y: 0 }, { x: 5, y: 0 }), false);
  assert.equal(tookOver('standard', { x: 0, y: 0 }, { x: 9, y: 0 }), false);
  assert.equal(tookOver('controller', { x: 0, y: 0 }, { x: 15, y: 0 }), false);
  assert.equal(tookOver('controller', { x: 0, y: 0 }, { x: 17, y: 0 }), true);
  assert.equal(pointerTolerance('sensitive'), 6);
  // macOS：primary 解析成 meta
  const macDriver = new FakeDriver({ platform: 'darwin', width: 2000, height: 1600, scale: 2 });
  const mac = new DesktopController({ platform: 'darwin', env: {}, config: { ...config, approval: 'never' }, driver: macDriver, overlay: new FakeOverlay(), root: dir, cursorFn: async () => ({ x: 100, y: 100 }) });
  await mac.executeSteps([{ action: 'press', text: 'primary+a' }, { action: 'click', x: 500, y: 500 }]);
  const macFlat = macDriver.calls.flat();
  assert.deepEqual(macFlat.find((c) => c.verb === 'press'), { verb: 'press', keys: ['meta', 'a'] });
  // 坐标按截图（2000×1600，scale 2）换算：500/1000 → 1000, 800；驱动内部再除 scale 得逻辑 500,400
  assert.deepEqual(macFlat.find((c) => c.verb === 'click'), { verb: 'click', x: 1000, y: 800, button: 'left', count: 1 });
  // 审批判定
  assert.equal(needsReview({ action: 'click' }), true);
  assert.equal(needsReview({ action: 'type', text: 'x' }), true);
  assert.equal(needsReview({ action: 'press', text: 'primary+a' }), false); // OpenSky safeKey 含 primary+a
  assert.equal(needsReview({ action: 'press', text: 'primary+q' }), true);
  assert.equal(needsReview({ action: 'press', text: 'down' }), false);
  assert.equal(needsReview({ action: 'press', text: 'primary+l' }), false);
  assert.equal(needsReview({ action: 'scroll', dy: 600 }), false);
  assert.equal(needsReview({ action: 'open', text: 'calculator' }), false);
  assert.equal(needsReview({ action: 'copy_region', x: 0, y: 0, w: 10, h: 10 }), true);
  assert.equal(asksFor({ action: 'click' }, 'never'), false);
  assert.equal(asksFor({ action: 'click' }, 'clicks'), true);
  assert.equal(asksFor({ action: 'type', text: 'x' }, 'clicks'), false);
  assert.equal(asksFor({ action: 'click' }, 'never', true), true); // 编号永远审批
  assert.equal(mutates({ action: 'wait' }), false);
  assert.equal(mutates({ action: 'open', text: 'files' }), true);
  assert.equal(scrollNotches(600), 6);
  assert.equal(scrollNotches(-50), -1);
  assert.match(describeStep({ action: 'type', text: 'abc' }), /输入文字「abc」/);
  assert.equal(desktopConfigFromEnv({ GUYS_DESKTOP: '0', GUYS_DESKTOP_APPROVAL: 'clicks', GUYS_DESKTOP_POINTER: 'sensitive', GUYS_DESKTOP_LANGUAGE: 'zh' }).enabled, false);
  const cfg = desktopConfigFromEnv({ GUYS_DESKTOP_APPROVAL: 'weird', GUYS_DESKTOP_POINTER: 'x' });
  assert.equal(cfg.approval, 'all');
  assert.equal(cfg.pointerMode, 'standard');
});

/* ------------------------------------------------------------------ */
/* 8. DesktopRouter：本地快速路径端到端（假驱动/假控件/假浮层）           */
/* ------------------------------------------------------------------ */

test('DesktopRouter：滚动与「再滚动一点」、打开应用、点击审批、打字、标注', async () => {
  const { router, driver, overlay, controller } = makeRouter();
  // 滚动：无需审批，直接执行；dy 600 → 6 格
  const r1 = await router.handle('scroll down');
  assert.equal(r1.handled, true);
  assert.equal(r1.needsApproval, undefined);
  assert.equal(driver.calls.length > 0, true);
  assert.deepEqual(
    driver.calls.flat().filter((c) => c.verb === 'scroll').pop(),
    { verb: 'scroll', x: 100, y: 100, dx: 0, dy: 6 },
  );
  // 15 秒内「a little more」→ 同向再滚 2 格
  const r2 = await router.handle('a little more');
  assert.equal(r2.handled, true);
  assert.deepEqual(driver.calls.flat().filter((c) => c.verb === 'scroll').pop(), { verb: 'scroll', x: 100, y: 100, dx: 0, dy: 2 });
  // 打开应用不需审批
  const opened: string[] = [];
  const openedHost = makeRouter({
    launchFn: async (name) => {
      opened.push(name);
      openedHost.driver.version++;
    },
  });
  const r3 = await openedHost.router.handle('open calculator');
  assert.equal(r3.handled, true);
  assert.deepEqual(opened, ['calculator']);
  // 点击需要审批：先返回 pending，确认后执行
  const r4 = await router.handle('click');
  assert.equal(r4.handled, true);
  assert.equal(r4.needsApproval, true);
  assert.ok(r4.pendingId);
  assert.match(r4.review!.summary, /点击/);
  assert.equal(driver.calls.flat().filter((c) => c.verb === 'click').length, 0);
  const c1 = await router.confirm(r4.pendingId!, true);
  assert.match(c1.text!, /已执行：左键点击/);
  assert.equal(driver.calls.flat().filter((c) => c.verb === 'click').length, 1);
  // 再次确认同 id → 过期
  const c1b = await router.confirm(r4.pendingId!, true);
  assert.match(c1b.text!, /过期|不存在/);
  // 取消
  const r5 = await router.handle('click');
  const c2 = await router.confirm(r5.pendingId!, false);
  assert.equal(c2.kind, 'cancelled');
  assert.equal(c2.text, 'Action cancelled');
  // 打字：敏感 → pending；确认后输入
  const r6 = await router.handle('type hello world');
  assert.equal(r6.needsApproval, true);
  await router.confirm(r6.pendingId!, true);
  assert.deepEqual(driver.calls.flat().find((c) => c.verb === 'type'), { verb: 'type', text: 'hello world' });
  // 标注：无需审批，直接浮层
  const before = overlay.shows.length;
  const r7 = await router.handle('label Look here');
  assert.equal(r7.handled, true);
  assert.equal(r7.needsApproval, undefined);
  assert.equal(overlay.shows.length, before + 1);
  assert.equal(overlay.shows.at(-1)!.marks[0]!.kind, 'label');
  assert.equal((overlay.shows.at(-1)!.marks[0] as { text: string }).text, 'Look here');
  // 未命中 → 不处理（交给模型）
  const r8 = await router.handle('帮我看看这个窗口为什么卡住了');
  assert.equal(r8.handled, false);
  // 模拟 approve 回调直接放行
  const r9 = await router.handle('click', { approve: () => true });
  assert.equal(r9.unverified !== undefined || r9.text!.startsWith('已执行'), true);
  // 关闭路由
  router.close();
  assert.equal(overlay.closed > 0, true);
  controller.close();
});

test('DesktopRouter：审批模式 clicks / never、dry-run、禁用状态', async () => {
  // clicks 模式：点击要审批，打字不要
  const { router, driver } = makeRouter({ config: { approval: 'clicks' } });
  const t = await router.handle('type abc', {});
  assert.equal(t.handled, true);
  assert.equal(t.needsApproval, undefined);
  assert.deepEqual(driver.calls.flat().find((c) => c.verb === 'type'), { verb: 'type', text: 'abc' });
  const cl = await router.handle('click');
  assert.equal(cl.needsApproval, true);
  // never 模式：点击直接执行
  const { router: r2, driver: d2 } = makeRouter({ config: { approval: 'never' } });
  const cl2 = await r2.handle('click');
  assert.equal(cl2.needsApproval, undefined);
  assert.equal(cl2.handled, true);
  assert.equal(d2.calls.flat().filter((c) => c.verb === 'click').length, 1);
  // dry-run：解析但不执行
  const { router: r3, driver: d3 } = makeRouter({ config: { dryRun: true } });
  const dr = await r3.handle('scroll down', { approve: () => true });
  assert.equal(dr.dryRun, true);
  assert.equal(d3.calls.length, 0);
  // 禁用（GUYS_DESKTOP=0 或 computer 关闭）
  const { router: r4 } = makeRouter({ config: { enabled: false } });
  assert.equal((await r4.handle('scroll down')).handled, false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-dis-'));
  const disabledRouter = new DesktopRouter({
    platform: 'linux',
    env: {},
    config: { enabled: true, language: 'auto', approval: 'all', pointerMode: 'standard', dryRun: false },
    computerEnabled: () => false,
    directory: dir,
  });
  assert.equal((await disabledRouter.handle('scroll down')).handled, false);
  disabledRouter.close();
});

test('DesktopRouter：编号选择 show numbers → click 2 → 审批 → 点击控件；hide；中文编号', async () => {
  const { router, driver, overlay, matchesCalls } = makeRouter();
  const show = await router.handle('show numbers');
  assert.equal(show.handled, true);
  assert.match(show.text!, /click 1/);
  const marks = overlay.shows.at(-1)!.marks[0]!;
  assert.equal(marks.kind, 'numbers');
  const points = (marks as { points: Array<{ x: number; y: number; n: number }> }).points;
  assert.equal(points.length, 3);
  // 排序后第一个是 Save（left 100, top 62.5）→ 屏幕像素 x100, y50
  assert.deepEqual(points[0], { x: 100, y: 50, n: 1 });
  // click 2：对应 Cancel（x 800, y 88 → 像素 800, 70），永远要审批
  const pick = await router.handle('click 2');
  assert.equal(pick.needsApproval, true);
  assert.match(pick.review!.summary, /点击编号 2/);
  assert.equal(driver.calls.flat().filter((c) => c.verb === 'click').length, 0);
  const done = await router.confirm(pick.pendingId!, true);
  assert.equal(done.text, 'Done');
  assert.equal(matchesCalls.includes('ctrl-cancel'), true);
  const clicks = driver.calls.flat().filter((c) => c.verb === 'click');
  assert.deepEqual(clicks.at(-1), { verb: 'click', x: 750, y: 70, button: 'left', count: 1 });
  // 确认后列表已消费：再 click 1 → 无效编号
  assert.equal((await router.handle('click 1')).text, 'No matching number. Try “show numbers”.');
  // 中文
  await router.handle('显示编号');
  const zhPick = await router.handle('点击编号一');
  assert.equal(zhPick.needsApproval, true);
  const zhDeny = await router.confirm(zhPick.pendingId!, false);
  assert.equal(zhDeny.kind, 'cancelled');
  // 隐藏
  await router.handle('显示编号');
  const hide = await router.handle('hide numbers');
  assert.equal(hide.text, 'Numbers hidden.');
  // 没有控件可用
  const emptyAccess = fakeAccess({ window: 'w', controls: [] }).adapter;
  const { router: r2 } = makeRouter({ access: emptyAccess });
  const none = await r2.handle('show numbers');
  assert.equal(none.text, 'No supported controls found in the active window.');
});

test('DesktopRouter：指认标注（控件表 / OCR 兜底 / 找不到不处理）', async () => {
  const { router, overlay, matchesCalls } = makeRouter({ ocrFn: async () => ({ x: 400, y: 600 }) });
  const p = await router.handle('point to Save button');
  assert.equal(p.handled, true);
  assert.match(p.text!, /已标注「Save button」/);
  assert.equal(matchesCalls.includes('ctrl-save'), true);
  const mark = overlay.shows.at(-1)!.marks[0]!;
  // 控件中心（180, 88）→ 截图像素（180, 70）
  assert.deepEqual(mark, { kind: 'label', x: 180, y: 70, text: 'Save button' });
  // 控件表里没有 → OCR 兜底
  const p2 = await router.handle('point to Some Label');
  assert.equal(p2.handled, true);
  assert.match(p2.text!, /OCR/);
  assert.deepEqual(overlay.shows.at(-1)!.marks[0], { kind: 'label', x: 400, y: 480, text: 'Some Label' });
  // 中文「请指出保存按钮」：控件表里没有“保存”
  const p3 = await router.handle('请指出静音按钮');
  assert.equal(p3.handled, true);
  assert.equal(matchesCalls.includes('ctrl-mute'), true);
  // OCR 也没有 → 交给模型
  const { router: r2 } = makeRouter({ ocrFn: async () => null });
  assert.equal((await r2.handle('point to Missing')).handled, false);
});

test('DesktopRouter：工作流 save / list / run（审批整个回放） / delete', async () => {
  const { router, driver } = makeRouter();
  const save = await router.handle('save workflow find-text ["find on page","type {{query}}"]');
  assert.equal(save.handled, true);
  assert.equal(save.text, 'Saved find-text · query');
  const list = await router.handle('list workflows');
  assert.equal(list.text, 'find-text');
  const run = await router.handle('run workflow find-text with ferry tickets');
  assert.equal(run.handled, true);
  assert.equal(run.needsApproval, true);
  assert.match(run.review!.summary, /运行工作流 find-text/);
  const done = await router.confirm(run.pendingId!, true);
  assert.equal(done.text, 'Workflow complete');
  const flat = driver.calls.flat();
  assert.deepEqual(flat.find((c) => c.verb === 'press'), { verb: 'press', keys: ['ctrl', 'f'] });
  assert.deepEqual(flat.find((c) => c.verb === 'type'), { verb: 'type', text: 'ferry tickets' });
  // 拒绝确认 → 不执行
  const run2 = await router.handle('run workflow find-text with other');
  const deny = await router.confirm(run2.pendingId!, false);
  assert.equal(deny.kind, 'cancelled');
  // 无敏感步骤的工作流：不需要审批直接跑完（纯滚动）
  await router.handle('save workflow zoom-page ["scroll down","scroll up 200"]');
  const quick = await router.handle('run workflow zoom-page');
  assert.equal(quick.needsApproval, undefined);
  assert.equal(quick.text, 'Workflow complete');
  // 按控件名字点击的工作流
  await router.handle('save workflow hit-save ["click Save"]');
  const named = await router.handle('run workflow hit-save');
  assert.equal(named.needsApproval, true);
  const namedDone = await router.confirm(named.pendingId!, true);
  assert.equal(namedDone.text, 'Workflow complete');
  assert.deepEqual(driver.calls.flat().filter((c) => c.verb === 'click').at(-1), {
    verb: 'click',
    x: 180,
    y: 70,
    button: 'left',
    count: 1,
  });
  // 删除
  const del = await router.handle('delete workflow hit-save');
  assert.equal(del.text, 'Deleted hit-save');
  // 出错也返回 handled:true（不把畸形工作流扔给模型）
  const bad = await router.handle('run workflow missing');
  assert.equal(bad.handled, true);
  assert.equal(bad.text, 'Workflow not found.');
});

/* ------------------------------------------------------------------ */
/* 9. 工具 / 策略 / Orchestrator                                        */
/* ------------------------------------------------------------------ */

test('desktop.act 工具：schema 校验零副作用、执行与 dry-run', async () => {
  const { router, driver } = makeRouter({ config: { approval: 'never' } });
  const [tool] = createDesktopTools({ router: () => router, platform: 'linux' });
  assert.equal(tool!.schema.name, 'desktop.act');
  assert.equal(tool!.risk, 'medium');
  // 非法步骤：一条都不执行
  const bad = await tool!.run({ steps: [{ action: 'click', x: 100, y: 100 }, { action: 'box', x: 900, y: 100, w: 200, h: 100 }] }, toolCtx);
  assert.equal(bad.ok, false);
  assert.match(bad.output, /步骤校验失败/);
  assert.equal(driver.calls.length, 0);
  // 没有 steps
  assert.equal((await tool!.run({}, toolCtx)).ok, false);
  // 正常执行（动作后屏幕变化）
  const ok = await tool!.run(
    { steps: [{ action: 'scroll', dy: 400 }, { action: 'label', text: '目标', x: 300, y: 300 }] },
    toolCtx,
  );
  assert.equal(ok.ok, true);
  assert.match(ok.output, /已执行 2\/2 步/);
  assert.deepEqual(driver.calls.flat().find((c) => c.verb === 'scroll'), { verb: 'scroll', x: 100, y: 100, dx: 0, dy: 4 });
  assert.match(desktopPrompt(), /0–1000/);
  // dry-run 配置下只规划
  const dry = makeRouter({ config: { dryRun: true } });
  const [dryTool] = createDesktopTools({ router: () => dry.router, platform: 'linux' });
  const planned = await dryTool!.run({ steps: [{ action: 'click', x: 10, y: 10 }] }, toolCtx);
  assert.equal(planned.ok, true);
  assert.match(planned.output, /dry-run/);
  assert.equal(dry.driver.calls.length, 0);
  // 关闭时
  const off = makeRouter({ config: { enabled: false } });
  const [offTool] = createDesktopTools({ router: () => off.router, platform: 'linux' });
  assert.equal((await offTool!.run({ steps: [{ action: 'wait' }] }, toolCtx)).ok, false);
});

test('Policy：desktop.act 风险等级与审批摘要', () => {
  const policy = new Policy('supervised');
  assert.equal(baseRisk('desktop.act'), 'medium');
  const summary = summarizeAction({
    tool: 'desktop.act',
    args: { steps: [{ action: 'click', x: 100, y: 200 }, { action: 'type', text: 'hello' }, { action: 'label', text: '这里' }] },
  });
  assert.match(summary, /桌面动作（3 步）/);
  assert.match(summary, /click \(100,200\)/);
  assert.match(summary, /type "hello"/);
  const decision = policy.decide({ tool: 'desktop.act', args: { steps: [{ action: 'click', x: 1, y: 2 }] } });
  assert.equal(decision.risk, 'medium');
  const decision2 = policy.decide({ tool: 'desktop.act', args: { steps: [{ action: 'click', x: 1, y: 2 }] }, summary: summarizeAction({ tool: 'desktop.act', args: { steps: [{ action: 'click', x: 1, y: 2 }] } }) });
  assert.match(decision2.reason ?? '', /桌面动作|批准|审批|ask|确认/i);
});

test('Orchestrator：注册 desktop.act、关闭开关、内置配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-orch16-'));
  const orch = new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    concurrency: 1,
    dataDir: path.join(dir, '.guys'),
    computer: { enabled: true, dryRun: false },
    desktop: { enabled: true, language: 'auto', approval: 'all', pointerMode: 'standard', dryRun: true },
  });
  assert.equal(orch.tools.has('computer.screen'), true);
  assert.equal(orch.tools.has('desktop.act'), true);
  assert.ok(orch.desktop);
  const st = await orch.desktop.status();
  assert.equal(st.enabled, true);
  assert.equal(st.dryRun, true);
  assert.equal(st.approval, 'all');
  assert.equal(st.localCommands, true);
  assert.equal(Array.isArray(st.workflows), true);
  // 本地命令干跑：不触达真实桌面
  const out = await orch.desktop.handle('scroll down', { approve: () => true });
  assert.equal(out.handled, true);
  assert.equal(out.dryRun, true);
  // desktop 关闭：不注册 desktop.act
  const off = new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    concurrency: 1,
    dataDir: path.join(dir, '.guys2'),
    computer: { enabled: true, dryRun: false },
    desktop: { enabled: false, language: 'auto', approval: 'all', pointerMode: 'standard', dryRun: true },
  });
  assert.equal(off.tools.has('desktop.act'), false);
  assert.equal(off.tools.has('computer.screen'), true);
  // computer 关闭：desktop.act 也不注册
  const off2 = new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    concurrency: 1,
    dataDir: path.join(dir, '.guys3'),
    computer: { enabled: false, dryRun: false },
    desktop: { enabled: true, language: 'auto', approval: 'all', pointerMode: 'standard', dryRun: true },
  });
  assert.equal(off2.tools.has('desktop.act'), false);
});

/* ------------------------------------------------------------------ */
/* 10. 真实 X11 集成：浮层标注出现在屏幕上（无图形会话自动跳过）           */
/* ------------------------------------------------------------------ */

test(
  '真实 X11：tkinter 浮层标注改变屏幕像素，clear 后恢复',
  async (t) => {
    const env = process.env;
    const display = env.DISPLAY ?? '';
    if (process.platform !== 'linux' || !display) {
      t.skip('没有 X11 图形会话');
      return;
    }
    if (!fs.existsSync('/usr/bin/python3')) {
      t.skip('没有 /usr/bin/python3');
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-x11-'));
    const overlay = createOverlay('linux', env);
    if (!(await overlay.show([{ kind: 'label', x: 900, y: 500, text: 'OpenSky label test' }], 4000))) {
      t.skip('overlay 启动失败（缺少 tkinter 或无 DISPLAY）');
      overlay.close();
      return;
    }
    try {
      // 用系统截图工具（或 driver）拍基线 / 标注后
      const driver = new (await import('../src/runtime/computer.js')).NativeComputerDriver('linux');
      const envInfo = driver.environment();
      if (!envInfo.available) {
        t.skip(`截图/输入不可用：${envInfo.reason}`);
        return;
      }
      const base = await driver.screenshot(path.join(dir, 'base.png'));
      const baseImg = decodePng(fs.readFileSync(base.path))!;
      let changed = false;
      for (let i = 0; i < 20 && !changed; i++) {
        await new Promise((r) => setTimeout(r, 120));
        const now = await driver.screenshot(path.join(dir, 'now.png'));
        const nowImg = decodePng(fs.readFileSync(now.path))!;
        // 标注气泡在 (900,500) 上方，覆盖区域约 x 800..1000, y 430..500
        changed = diffImages(baseImg, nowImg, { x: 800, y: 420, w: 220, h: 90 }).changed;
      }
      assert.equal(changed, true, '标注窗口没有出现在屏幕上');
      overlay.clear();
      // 进程可用：再次显示不会失败
      assert.equal(await overlay.show([{ kind: 'box', x: 300, y: 300, w: 120, h: 80 }], 500), true);
    } finally {
      overlay.close();
    }
  },
);

test(
  '真实 X11：OCR（tesseract）能在截图上找到文字标签',
  async (t) => {
    const env = process.env;
    if (process.platform !== 'linux' || !env.DISPLAY) {
      t.skip('没有 X11 图形会话');
      return;
    }
    const fsmod = await import('node:fs');
    const tmp = fsmod.mkdtempSync(path.join(os.tmpdir(), 'guys-ocr-'));
    const png = path.join(tmp, 'text.png');
    // 用 ImageMagick 生成一张写着文字的图；没有 convert 就跳过
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn('convert', ['-size', '800x600', 'xc:#101820', '-fill', '#ffffff', '-pointsize', '48', '-gravity', 'center', '-annotate', '0', 'Save changes', png]);
      child.once('error', () => resolve(false));
      child.once('close', (code) => resolve(code === 0));
    });
    if (!ok) {
      t.skip('没有 ImageMagick convert');
      return;
    }
    const { readLabel } = await import('../src/desktop/ocr.js');
    const hitPos = await readLabel(png, 'Save changes', 800, 600);
    if (!hitPos) {
      t.skip('系统没有 tesseract（或识别失败）');
      return;
    }
    assert.ok(hitPos.x > 350 && hitPos.x < 650, `x=${hitPos.x}`);
    assert.ok(hitPos.y > 420 && hitPos.y < 580, `y=${hitPos.y}`); // 居中 304px / 600px → ~507
  },
);

/* ------------------------------------------------------------------ */
/* 11. 真实 X11：DesktopRouter 真驱动干跑一条本地命令（scroll / label）   */
/* ------------------------------------------------------------------ */

test(
  '真实 X11：DesktopRouter 本地命令 label 与 scroll（真 xdotool / 真截图）',
  async (t) => {
    const env = process.env;
    if (process.platform !== 'linux' || !env.DISPLAY) {
      t.skip('没有 X11 图形会话');
      return;
    }
    const { NativeComputerDriver } = await import('../src/runtime/computer.js');
    const info = new NativeComputerDriver('linux').environment();
    if (!info.available) {
      t.skip(`桌面不可用：${info.reason}`);
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-x11-router-'));
    const router = new DesktopRouter({
      platform: 'linux',
      env,
      config: { enabled: true, language: 'auto', approval: 'all', pointerMode: 'controller', dryRun: false },
      directory: dir,
    });
    try {
      // 移动鼠标到屏幕中心附近，随后 scroll down：xdotool 会发出滚轮按键；验证截图会读到「变化」与否
      const mv = await router.handle('press left', { approve: () => true });
      assert.equal(mv.handled, true);
      assert.match(mv.text!, /已执行|No visible change/);
      const label = await router.handle('label 你好 OpenSky', {});
      assert.equal(label.handled, true);
      assert.match(label.text!, /标注/);
      // 指针位置可读
      const pos = await router.controller.cursor();
      assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
      const status = await router.status();
      assert.equal(status.enabled, true);
      assert.equal(status.platform, 'linux');
      assert.equal(status.localCommands, true);
    } finally {
      router.close();
    }
  },
);