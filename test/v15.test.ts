import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  parseComputerCommand,
  formatComputerCommand,
  tokenizeLine,
  normalizeKey,
  parsePngSize,
  computerConfigFromEnv,
  computerEnvironment,
  computerCapabilities,
  computerPrompt,
  winVirtualKey,
  macKeycode,
  macFlags,
  x11KeyName,
  findCommand,
  NativeComputerDriver,
  ComputerError,
  type ComputerCommand,
  type ComputerDriver,
  type ShotInfo,
} from '../src/runtime/computer.js';
import { createComputerTools } from '../src/tools/computer.js';
import { compactMessages, workerSystemPrompt } from '../src/agent/context.js';
import { Policy, summarizeAction } from '../src/agent/policy.js';
import { Worker } from '../src/agent/worker.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { Store } from '../src/kernel/store.js';
import { Journal } from '../src/kernel/journal.js';
import { Orchestrator } from '../src/orchestrator.js';
import { BUILTIN_SKILLS } from '../src/kernel/builtin-skills.js';
import { OpenAICompatibleProvider } from '../src/providers/openai-compatible.js';
import { OpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import { GeminiProvider } from '../src/providers/gemini.js';
import type { ChatMessage, ChatRequest, ChatResponse, ModelProvider, Task, ToolContext } from '../src/types.js';

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `guys-v15-${tag}-`));
}

function ctxFor(workspace: string, fsProfile: ToolContext['fsProfile'] = 'workspace-write'): ToolContext {
  return {
    task: { id: 't1', title: '桌面', goal: '操作桌面' } as unknown as Task,
    workspace,
    signal: new AbortController().signal,
    fsProfile,
    report: () => undefined,
  };
}

async function waitFor(fn: () => boolean, timeoutMs = 6000, stepMs = 40): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待超时');
}

function fakePngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

/* ------------------------------------------------------------------ */
/* 动作语法（Freefall 风格的一行一条命令）                              */
/* ------------------------------------------------------------------ */

test('computer 语法：click / double / drag / scroll / type / press / wait / open', () => {
  assert.deepEqual(parseComputerCommand('click 100 200'), { verb: 'click', x: 100, y: 200, button: 'left', count: 1 });
  assert.deepEqual(parseComputerCommand('click 100, 200 right x3'), { verb: 'click', x: 100, y: 200, button: 'right', count: 3 });
  assert.deepEqual(parseComputerCommand('click(10, 20)'), { verb: 'click', x: 10, y: 20, button: 'left', count: 1 });
  assert.deepEqual(parseComputerCommand('- `rightclick 5 6`'), { verb: 'click', x: 5, y: 6, button: 'right', count: 1 });
  assert.deepEqual(parseComputerCommand('double 30 40'), { verb: 'click', x: 30, y: 40, button: 'left', count: 2 });
  assert.deepEqual(parseComputerCommand('move 1 2'), { verb: 'move', x: 1, y: 2 });
  assert.deepEqual(parseComputerCommand('drag 10 20 30 40'), {
    verb: 'drag',
    from: { x: 10, y: 20 },
    to: { x: 30, y: 40 },
    button: 'left',
  });
  assert.deepEqual(parseComputerCommand('scroll 500 500 3'), { verb: 'scroll', x: 500, y: 500, dx: 0, dy: 3 });
  assert.deepEqual(parseComputerCommand('scroll 500 500 -12 2'), { verb: 'scroll', x: 500, y: 500, dx: -12, dy: 2 });
  assert.deepEqual(parseComputerCommand('type "hello, world"'), { verb: 'type', text: 'hello, world' });
  assert.deepEqual(parseComputerCommand('type 你好 world'), { verb: 'type', text: '你好 world' });
  assert.deepEqual(parseComputerCommand('type "line1\\nline2"'), { verb: 'type', text: 'line1\nline2' });
  assert.deepEqual(parseComputerCommand('press ctrl+shift+l'), { verb: 'press', keys: ['ctrl', 'shift', 'l'] });
  assert.deepEqual(parseComputerCommand('hotkey cmd space'), { verb: 'press', keys: ['meta', 'space'] });
  assert.deepEqual(parseComputerCommand('press return'), { verb: 'press', keys: ['enter'] });
  assert.deepEqual(parseComputerCommand('sleep 250'), { verb: 'wait', ms: 250 });
  assert.deepEqual(parseComputerCommand('open "https://example.com/a b"'), { verb: 'open', target: 'https://example.com/a b' });
  // 滚动步数上限（避免一发滚出几百格）
  assert.equal((parseComputerCommand('scroll 0 0 999') as Extract<ComputerCommand, { verb: 'scroll' }>).dy, 50);
});

test('computer 语法：非法命令抛 ComputerError，给出可读原因', () => {
  const bad = ['', 'click', 'click 10', 'click a b', 'click -5 10', 'move 1 2 3', 'drag 1 2 3', 'press', 'press nosuchkey', 'wait soon', 'type', 'type "unclosed', 'scroll 1 2', 'fly 10 20'];
  for (const line of bad) {
    assert.throws(() => parseComputerCommand(line), (err: unknown) => err instanceof ComputerError, `应拒绝：${JSON.stringify(line)}`);
  }
});

test('tokenizeLine / normalizeKey：引号、转义、别名', () => {
  assert.deepEqual(tokenizeLine('10, 20 "a b" \'c d\''), ['10', '20', 'a b', 'c d']);
  assert.deepEqual(tokenizeLine('"say \\"hi\\""'), ['say "hi"']);
  assert.equal(normalizeKey('Ctrl'), 'ctrl');
  assert.equal(normalizeKey('CMD'), 'meta');
  assert.equal(normalizeKey('F5'), 'f5');
  assert.equal(normalizeKey('/'), '/');
});

test('formatComputerCommand 统一输出，键码表三端对齐', () => {
  assert.equal(formatComputerCommand(parseComputerCommand('click 10 20 left x1')), 'click 10 20');
  assert.equal(formatComputerCommand(parseComputerCommand('click 10 20 right x2')), 'click 10 20 right x2');
  assert.equal(formatComputerCommand(parseComputerCommand('type "hi"')), 'type "hi"');
  assert.equal(winVirtualKey('enter'), 0x0d);
  assert.equal(winVirtualKey('a'), 0x41);
  assert.equal(winVirtualKey('f5'), 0x74);
  assert.equal(winVirtualKey('meta'), 0x5b);
  assert.equal(macKeycode('v'), 9);
  assert.equal(macKeycode('enter'), 36);
  assert.equal(macKeycode('meta'), 55);
  assert.equal(macFlags(['meta']), 1 << 20);
  assert.equal(macFlags(['ctrl', 'shift']), (1 << 18) | (1 << 17));
  assert.equal(x11KeyName('enter'), 'Return');
  assert.equal(x11KeyName('meta'), 'super');
  assert.equal(x11KeyName('f2'), 'F2');
  assert.equal(x11KeyName('a'), 'a');
  assert.throws(() => winVirtualKey('nosuchkey'), ComputerError);
  assert.throws(() => macKeycode('nosuchkey'), ComputerError);
});

test('PNG 尺寸解析：真实 IHDR 读取，非 PNG 返回 null', () => {
  const png = fakePngHeader(1920, 1080);
  assert.deepEqual(parsePngSize(png), { width: 1920, height: 1080 });
  assert.equal(parsePngSize(Buffer.from('not a png at all, definitely not')), null);
  assert.equal(parsePngSize(Buffer.alloc(4)), null);
});

/* ------------------------------------------------------------------ */
/* 环境探测与配置                                                       */
/* ------------------------------------------------------------------ */

test('computerConfigFromEnv：默认开启，GUYS_COMPUTER=0 关闭，dryRun 单独控制', () => {
  assert.deepEqual(computerConfigFromEnv({}), { enabled: true, dryRun: false });
  assert.deepEqual(computerConfigFromEnv({ GUYS_COMPUTER: '0' }), { enabled: false, dryRun: false });
  assert.deepEqual(computerConfigFromEnv({ GUYS_COMPUTER_DRY_RUN: '1' }), { enabled: true, dryRun: true });
});

test('computerEnvironment：三端能力探测与不可用原因', () => {
  const all = () => true;
  const none = () => false;

  const headless = computerEnvironment({ platform: 'linux', env: {}, has: all });
  assert.equal(headless.available, false);
  assert.match(headless.reason ?? '', /图形会话/);

  const x11 = computerEnvironment({
    platform: 'linux',
    env: { DISPLAY: ':0' },
    has: (b) => ['scrot', 'xdotool', 'import'].includes(b),
  });
  assert.equal(x11.available, true);
  assert.deepEqual(x11.screenshotBackends, ['scrot', 'import']);
  assert.equal(x11.inputBackend, 'xdotool');

  const noInput = computerEnvironment({ platform: 'linux', env: { DISPLAY: ':0' }, has: (b) => b === 'scrot' });
  assert.equal(noInput.available, false);
  assert.match(noInput.reason ?? '', /xdotool/);

  const waylandOnly = computerEnvironment({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' }, has: () => true });
  assert.equal(waylandOnly.available, false);
  assert.deepEqual(waylandOnly.screenshotBackends, ['grim', 'spectacle']);

  const mac = computerEnvironment({ platform: 'darwin', env: {}, has: all });
  assert.equal(mac.available, true);
  assert.equal(mac.inputBackend, 'osascript-jxa');

  const winNone = computerEnvironment({ platform: 'win32', env: {}, has: none });
  assert.equal(winNone.available, false);
  const win = computerEnvironment({ platform: 'win32', env: {}, has: all });
  assert.equal(win.available, true);
  assert.equal(win.screenshotBackends[0], 'powershell');

  const cap = computerCapabilities({ enabled: true, dryRun: false }, x11);
  assert.equal(cap.available, true);
  assert.equal(cap.platform, 'linux');
});

test('computerPrompt：可用时给出动作语法与快捷键；不可用时要求不要调用', () => {
  const ok = computerPrompt(
    computerEnvironment({ platform: 'linux', env: { DISPLAY: ':0' }, has: () => true }),
    false,
  );
  assert.match(ok, /computer\.screen/);
  assert.match(ok, /click x y/);
  assert.match(ok, /ctrl\+l/);
  const dry = computerPrompt(computerEnvironment({ platform: 'darwin', env: {}, has: () => true }), true);
  assert.match(dry, /dry-run/);
  assert.match(dry, /meta\+l/);
  const no = computerPrompt(computerEnvironment({ platform: 'linux', env: {}, has: () => true }));
  assert.match(no, /不要调用 computer/);
});

/* ------------------------------------------------------------------ */
/* 工具层：dry-run、整体校验、截图返回多模态                               */
/* ------------------------------------------------------------------ */

interface FakeDriver extends ComputerDriver {
  shots: string[];
  acts: ComputerCommand[][];
}

function fakeDriver(opts: { fail?: string } = {}): FakeDriver {
  const d: FakeDriver = {
    platform: 'linux',
    shots: [],
    acts: [],
    environment: () => ({ platform: 'linux', available: true, display: ':0', screenshotBackends: ['fake'], inputBackend: 'fake' }),
    async screenshot(outPath: string): Promise<ShotInfo> {
      if (opts.fail) throw new ComputerError(opts.fail);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, fakePngHeader(1280, 720));
      d.shots.push(outPath);
      return { path: outPath, width: 1280, height: 720, scale: 1, screenWidth: 1280, screenHeight: 720, backend: 'fake', at: Date.now() };
    },
    async act(commands: ComputerCommand[]): Promise<{ backend: string; executed: string[] }> {
      d.acts.push(commands);
      return { backend: 'fake', executed: commands.map(formatComputerCommand) };
    },
  };
  return d;
}

test('computer.screen：截图落盘并作为图片返回（base64 PNG）', async () => {
  const ws = tempDir('ws');
  const driver = fakeDriver();
  const [screen] = createComputerTools({ config: () => ({ enabled: true, dryRun: false }), driver });
  const res = await screen!.run({}, ctxFor(ws));
  assert.equal(res.ok, true);
  assert.equal(res.images?.length, 1);
  assert.equal(res.images?.[0]?.mime, 'image/png');
  const bytes = Buffer.from(res.images![0]!.data, 'base64');
  assert.deepEqual(parsePngSize(bytes), { width: 1280, height: 720 });
  assert.match(res.output, /1280×720/);
  assert.match(res.output, /\.computer[\\/]screens/);
  assert.equal(driver.shots.length, 1);
  assert.ok(fs.existsSync(driver.shots[0]!));
  assert.equal((res.data as any).width, 1280);

  // 只读工作区：截图退到临时目录，不因为没有写权限就看不到屏幕；也不允许写出工作区
  const ro = await screen!.run({}, ctxFor(ws, 'read-only'));
  assert.equal(ro.ok, true);
  assert.ok(driver.shots[1] && !driver.shots[1]!.startsWith(ws));
  assert.match(ro.output, /临时目录/);
  const escape = await screen!.run({ out: '../../etc/passwd.png' }, ctxFor(ws));
  assert.equal(escape.ok, false);
});

test('computer.screen：后端失败时给出可读错误', async () => {
  const ws = tempDir('ws');
  const [screen] = createComputerTools({
    config: () => ({ enabled: true, dryRun: false }),
    driver: fakeDriver({ fail: '没有图形会话，无法截图' }),
  });
  const res = await screen!.run({}, ctxFor(ws));
  assert.equal(res.ok, false);
  assert.match(res.output, /截图失败：没有图形会话/);
});

test('computer.act：整体校验（一条不合法则一条都不执行）+ 执行 + dry-run', async () => {
  const ws = tempDir('ws');
  const driver = fakeDriver();
  const [screen, act] = createComputerTools({ config: () => ({ enabled: true, dryRun: false }), driver });

  const bad = await act!.run({ actions: ['click 10 20', 'click nope'] }, ctxFor(ws));
  assert.equal(bad.ok, false);
  assert.match(bad.output, /第 2 条命令解析失败/);
  assert.match(bad.output, /所有动作都没有执行/);
  assert.equal(driver.acts.length, 0, '解析失败时不允许有任何副作用');

  const ok = await act!.run({ actions: ['click 300 400', 'type "hello"', 'press ctrl+l'] }, ctxFor(ws));
  assert.equal(ok.ok, true);
  assert.equal(driver.acts.length, 1);
  assert.deepEqual(driver.acts[0]!.map((c) => c.verb), ['click', 'type', 'press']);
  assert.match(ok.output, /已执行 3 条动作/);

  // 字符串形式（按行拆分）也接受
  const multiline = await act!.run({ actions: 'move 1 2\nwait 100' }, ctxFor(ws));
  assert.equal(multiline.ok, true);
  assert.equal(driver.acts.length, 2);

  // dry-run：只校验不执行
  const [, actDry] = createComputerTools({ config: () => ({ enabled: true, dryRun: true }), driver });
  const dry = await actDry!.run({ actions: ['click 1 2', 'wait 50'] }, ctxFor(ws));
  assert.equal(dry.ok, true);
  assert.match(dry.output, /dry-run/);
  assert.equal(driver.acts.length, 2, 'dry-run 不调用驱动');

  // 关闭开关：工具存在但拒绝执行
  const [, actOff] = createComputerTools({ config: () => ({ enabled: false, dryRun: false }), driver });
  const off = await actOff!.run({ actions: ['click 1 2'] }, ctxFor(ws));
  assert.equal(off.ok, false);

  // screen 的 latestShot 会传给 act（供 Retina 缩放换算）
  await screen!.run({}, ctxFor(ws));
  await act!.run({ actions: ['click 10 20'] }, ctxFor(ws));
  assert.equal(driver.acts.length, 3);
});

/* ------------------------------------------------------------------ */
/* 策略与提示词                                                         */
/* ------------------------------------------------------------------ */

test('Policy：computer.screen 低风险放行，computer.act 中风险（observe 拒绝 / supervised 需确认 / autonomous 放行）', () => {
  const screen = { tool: 'computer.screen', args: {} };
  const act = { tool: 'computer.act', args: { actions: ['click 10 20', 'type "hi"'] } };
  const observe = new Policy('observe');
  assert.equal(observe.decide(screen).verdict, 'allow');
  assert.equal(observe.decide(act).verdict, 'deny');
  const supervised = new Policy('supervised');
  assert.equal(supervised.decide(act).verdict, 'ask');
  const auto = new Policy('autonomous');
  const d = auto.decide(act);
  assert.equal(d.verdict, 'allow');
  assert.equal(d.risk, 'medium');
  assert.match(summarizeAction(act), /操作桌面（2 步）/);
  assert.match(summarizeAction(act), /click 10 20/);
});

test('compactMessages：只保留最近一条带图消息，且不修改原数组', () => {
  const img = (tag: string) => [{ mime: 'image/png', data: tag }];
  const messages: ChatMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'go' }];
  for (let i = 0; i < 20; i++) {
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'computer.screen', arguments: '{}' }] });
    messages.push({ role: 'tool', toolCallId: `c${i}`, name: 'computer.screen', content: 'shot' });
    messages.push({ role: 'user', content: '截图', images: img(`img-${i}`) });
  }
  const compacted = compactMessages(messages);
  const withImages = compacted.filter((m) => m.images?.length);
  assert.equal(withImages.length, 1);
  assert.equal(withImages[0]!.images![0]!.data, 'img-19');
  assert.equal(messages.filter((m) => m.images?.length).length, 20, '原数组不允许被改动');
});

test('workerSystemPrompt：computer 提示词按需注入', () => {
  const task = { id: 't', title: 'x', goal: 'y', origin: { channel: 'cli', threadKey: 'k', eventId: 'e', actor: 'a' }, priority: 1, state: 'queued', deps: [], attempts: 0, budget: { maxSteps: 5, maxTokens: 1000, maxWallMs: 1000 }, usage: { steps: 0, tokens: 0 }, tags: [], createdAt: 0, updatedAt: 0 } as unknown as Task;
  const ws = tempDir('prompt');
  assert.match(workerSystemPrompt(task, ws, { computer: '## 操作桌面（测试）' }), /操作桌面（测试）/);
  assert.doesNotMatch(workerSystemPrompt(task, ws, {}), /操作桌面/);
});

/* ------------------------------------------------------------------ */
/* Worker + 多模态：工具返回的图片进入下一轮消息                          */
/* ------------------------------------------------------------------ */

test('Worker：computer.screen 的图片作为 user 消息进入下一轮请求', async () => {
  const dir = tempDir('worker');
  const store = new Store(new Journal(path.join(dir, 'journal.jsonl')));
  const tools = new ToolRegistry();
  tools.register({
    risk: 'low',
    schema: { name: 'computer.screen', description: 'shot', parameters: { type: 'object', properties: {} } },
    run: async () => ({ ok: true, output: '已截取屏幕 1280×720', images: [{ mime: 'image/png', data: 'QUJD' }], data: { width: 1280 } }),
  });
  const requests: ChatRequest[] = [];
  let turn = 0;
  const provider: ModelProvider = {
    name: 'fake',
    model: 'fake-vision',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(JSON.parse(JSON.stringify(req)) as ChatRequest);
      turn += 1;
      if (turn === 1) {
        return {
          message: { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'computer.screen', arguments: '{}' }] },
          usage: { promptTokens: 10, completionTokens: 4 },
          finishReason: 'tool_calls',
        };
      }
      return { message: { role: 'assistant', content: '看完了：桌面是空的。' }, usage: { promptTokens: 12, completionTokens: 6 }, finishReason: 'stop' };
    },
  };
  let finished = false;
  const worker = new Worker('w-test', 'worker-test', {
    store,
    tools,
    provider,
    policy: new Policy('yolo'),
    dataDir: dir,
    onFinished: () => {
      finished = true;
    },
    computer: () => '## 操作桌面（测试提示）',
  });
  const task: Task = {
    id: 'task-1',
    title: '看看屏幕',
    goal: '看看屏幕',
    origin: { channel: 'cli', threadKey: 'k', eventId: 'e', actor: 'tester' },
    priority: 1,
    state: 'queued',
    deps: [],
    attempts: 0,
    budget: { maxSteps: 6, maxTokens: 10_000, maxWallMs: 60_000 },
    usage: { steps: 0, tokens: 0 },
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  store.write('task.created', task);
  await worker.run(store.tasks.get('task-1')!);

  assert.equal(finished, true);
  assert.equal(requests.length, 2);
  assert.match(requests[0]!.messages[0]!.content, /操作桌面（测试提示）/);
  const second = requests[1]!.messages;
  const last = second[second.length - 1]!;
  assert.equal(last.role, 'user');
  assert.equal(last.images?.[0]?.mime, 'image/png');
  assert.equal(last.images?.[0]?.data, 'QUJD');
  assert.equal(second[second.length - 2]!.role, 'tool');
  assert.match(second[second.length - 2]!.content, /已截取屏幕/);
  // 原消息上不该残留 base64（请求里的 tool 消息是纯文本）
  assert.equal(second[second.length - 2]!.images, undefined);
  const done = store.tasks.get('task-1')!;
  assert.equal(done.state, 'done');
  assert.match(done.result?.digest ?? '', /桌面是空的/);
});

/* ------------------------------------------------------------------ */
/* 多模态 provider 序列化                                               */
/* ------------------------------------------------------------------ */

function withGlobalFetch<T>(stub: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

function imageRequest(): ChatRequest {
  return {
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '开始' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'computer.screen', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call_1', name: 'computer.screen', content: '已截取屏幕' },
      { role: 'user', content: '（截图如下）', images: [{ mime: 'image/png', data: 'QUJD' }] },
    ],
    tools: [],
  };
}

test('多模态序列化：OpenAI Chat / Responses / Anthropic / Gemini 都把图片放进 user 内容', async () => {
  // OpenAI Chat Completions 兼容
  let captured: any = null;
  const stub = (okBody: unknown) =>
    (async (_url: string, init: RequestInit) => {
      captured = JSON.parse(String(init.body));
      return new Response(JSON.stringify(okBody), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

  await withGlobalFetch(stub({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), () =>
    new OpenAICompatibleProvider('m', 'k', 'https://x/v1', 'compat').chat(imageRequest()),
  );
  const oaMsg = captured.messages[captured.messages.length - 1];
  assert.equal(oaMsg.role, 'user');
  assert.ok(Array.isArray(oaMsg.content));
  assert.equal(oaMsg.content[0].type, 'text');
  assert.equal(oaMsg.content[1].type, 'image_url');
  assert.equal(oaMsg.content[1].image_url.url, 'data:image/png;base64,QUJD');

  // OpenAI Responses
  captured = null;
  await withGlobalFetch(stub({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } }), () =>
    new OpenAIResponsesProvider('m', 'k', 'https://x/v1', 'openai').chat(imageRequest()),
  );
  const rspMsg = captured.input[captured.input.length - 1];
  assert.equal(rspMsg.role, 'user');
  assert.equal(rspMsg.content[0].type, 'input_text');
  assert.equal(rspMsg.content[1].type, 'input_image');
  assert.equal(rspMsg.content[1].image_url, 'data:image/png;base64,QUJD');

  // Anthropic：tool_result 与随后的图片并进同一条 user 消息
  captured = null;
  await withGlobalFetch(stub({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }), () =>
    new AnthropicProvider('m', 'k', 'https://x', 'anthropic').chat(imageRequest()),
  );
  const anthropicMsgs = captured.messages;
  assert.equal(anthropicMsgs.length, 3); // user(text) → assistant(tool_use) → user(tool_result + text + image)
  const lastAnthropic = anthropicMsgs[anthroposIdx(anthropicMsgs)];
  assert.equal(lastAnthropic.role, 'user');
  assert.equal(lastAnthropic.content[0].type, 'tool_result');
  const imgBlock = lastAnthropic.content.find((b: any) => b.type === 'image');
  assert.deepEqual(imgBlock, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });

  // Gemini：inlineData 并进 user parts
  captured = null;
  await withGlobalFetch(stub({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }), () =>
    new GeminiProvider('m', 'k', 'https://x', 'gemini').chat(imageRequest()),
  );
  const geminiLast = captured.contents[captured.contents.length - 1];
  assert.equal(geminiLast.role, 'user');
  const inline = geminiLast.parts.find((p: any) => p.inlineData);
  assert.deepEqual(inline, { inlineData: { mimeType: 'image/png', data: 'QUJD' } });
  assert.ok(geminiLast.parts.some((p: any) => p.functionResponse));
});

function anthroposIdx(arr: any[]): number {
  return arr.length - 1;
}

/* ------------------------------------------------------------------ */
/* 接线：Orchestrator / API 状态 / 内置技能                              */
/* ------------------------------------------------------------------ */

test('Orchestrator：computer 工具已注册、status 透出能力、内置 computer-use 技能', () => {
  const dir = tempDir('orch');
  const orch = new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    concurrency: 1,
    dataDir: path.join(dir, '.guys'),
    computer: { enabled: true, dryRun: false },
  });
  assert.equal(orch.tools.has('computer.screen'), true);
  assert.equal(orch.tools.has('computer.act'), true);
  const st = orch.status() as unknown as { computer: { enabled: boolean; platform: string; available: boolean; dryRun: boolean } };
  assert.equal(st.computer.enabled, true);
  assert.equal(typeof st.computer.available, 'boolean');
  assert.equal(st.computer.platform, process.platform);
  assert.ok(BUILTIN_SKILLS.some((s) => s.slug === 'computer-use'));

  // 关闭开关：不注册工具
  const off = new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    concurrency: 1,
    dataDir: path.join(dir, '.guys2'),
    computer: { enabled: false, dryRun: false },
  });
  assert.equal(off.tools.has('computer.screen'), false);
  assert.equal(off.tools.has('computer.act'), false);
});

/* ------------------------------------------------------------------ */
/* 真实 X11 桌面集成测试（没有图形会话的环境自动跳过）                     */
/* ------------------------------------------------------------------ */

const canX11 =
  process.platform === 'linux' &&
  Boolean(process.env.DISPLAY) &&
  Boolean(findCommand('xdotool')) &&
  Boolean(findCommand('xev'));

test(
  '真实桌面（X11）：NativeComputerDriver 截图 + 点击/右键/滚动/键盘输入（xev 窗口验证）',
  { skip: canX11 ? false : '没有 X11 桌面（DISPLAY / xdotool / xev 不可用）' },
  async () => {
    const dir = tempDir('x11');
    const logFile = path.join(dir, 'xev.log');
    const out = fs.openSync(logFile, 'w');
    // 已知位置开一个 300x200 的测试窗口：左上角在 root 坐标 (60,60)
    const child = spawn('xev', ['-geometry', '300x200+60+60', '-event', 'mouse', '-event', 'keyboard'], {
      stdio: ['ignore', out, out],
    });
    const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
    try {
      await waitFor(() => readLog().includes('Outer window is'), 8000);

      const driver = new NativeComputerDriver('linux');
      const env = driver.environment();
      assert.equal(env.available, true, env.reason);
      const shot = await driver.screenshot(path.join(dir, 'shot.png'));
      assert.ok(shot.width > 300 && shot.height > 200, `截图尺寸异常：${shot.width}x${shot.height}`);
      assert.ok(shot.backend.length > 0 && fs.existsSync(shot.path));

      const r = await driver.act(
        [
          { verb: 'click', x: 210, y: 160, button: 'left', count: 1 },
          { verb: 'type', text: 'guys' },
          { verb: 'click', x: 260, y: 200, button: 'right', count: 1 },
          { verb: 'scroll', x: 230, y: 170, dx: 0, dy: 2 },
        ],
        shot,
      );
      assert.equal(r.executed.length, 4);
      await waitFor(() => {
        const log = readLog();
        return (
          log.includes('root:(210,160)') &&
          log.includes('keysym 0x67, g') &&
          log.includes('keysym 0x73, s') &&
          log.includes('root:(260,200)') &&
          /button 5/.test(log)
        );
      }, 6000);
      const log = readLog();
      assert.match(log, /button 1/);
      assert.match(log, /button 3/);
      assert.match(log, /button 5/);
      // 截图确实是屏幕内容：PNG 尺寸与 X 显示一致
      const dims = parsePngSize(fs.readFileSync(shot.path))!;
      assert.equal(dims.width, shot.width);
    } finally {
      child.kill('SIGKILL');
      fs.closeSync(out);
    }
  },
);
