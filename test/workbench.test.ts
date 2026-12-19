import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Journal } from '../src/kernel/journal.js';
import { Store } from '../src/kernel/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { webFetchTool } from '../src/tools/web.js';
import { foldedCount, workerSystemPrompt } from '../src/agent/context.js';
import type { AutonomyMode, ChatMessage, Task } from '../src/types.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'guys-wb-'));
}

function build(dir: string, autonomy: AutonomyMode) {
  return new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    autonomy,
    concurrency: 1,
    dataDir: path.join(dir, '.guys'),
  });
}

async function waitFor(fn: () => boolean, timeoutMs = 10_000, stepMs = 40): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待超时');
}

const settled = (orch: Orchestrator, task: Task) =>
  ['done', 'failed', 'cancelled'].includes(orch.store.tasks.get(task.id)!.state);

/* ---------------------------------------------------------------- */
/* web.fetch 的边界                                                  */
/* ---------------------------------------------------------------- */

const fakeCtx = {
  task: {} as Task,
  workspace: '/tmp',
  signal: new AbortController().signal,
  report: () => undefined,
};

test('web.fetch：拒绝非 http 协议、内网主机与私网地址', async () => {
  const file = await webFetchTool.run({ url: 'file:///etc/passwd' }, fakeCtx);
  assert.equal(file.ok, false);
  assert.match(file.output, /只支持 http/);

  const localhost = await webFetchTool.run({ url: 'http://localhost:8080/' }, fakeCtx);
  assert.equal(localhost.ok, false);
  assert.match(localhost.output, /内网主机/);

  const loopback = await webFetchTool.run({ url: 'http://127.0.0.1:4310/api/status' }, fakeCtx);
  assert.equal(loopback.ok, false);
  assert.match(loopback.output, /私网地址/);

  const lan = await webFetchTool.run({ url: 'http://192.168.1.10/' }, fakeCtx);
  assert.equal(lan.ok, false);
  assert.match(lan.output, /私网地址/);

  const cgnat = await webFetchTool.run({ url: 'http://100.64.0.1/' }, fakeCtx);
  assert.equal(cgnat.ok, false);
  assert.match(cgnat.output, /私网地址/);
});

/* ---------------------------------------------------------------- */
/* Store：反馈投影与原始日志订阅                                      */
/* ---------------------------------------------------------------- */

test('store：task.feedback 落到投影里，onRecord 与 tailRecords 可用', () => {
  const dir = tempDir();
  const store = new Store(new Journal(path.join(dir, 'journal.jsonl')));

  const at = Date.now();
  const task: Task = {
    id: 'task_fb',
    title: '写说明',
    goal: '写一份说明',
    origin: { channel: 'cli', threadKey: 't', eventId: 'e', actor: 'tester' },
    priority: 1,
    state: 'done',
    deps: [],
    attempts: 1,
    budget: { maxSteps: 8, maxTokens: 1000, maxWallMs: 1000 },
    usage: { steps: 1, tokens: 10 },
    tags: [],
    createdAt: at,
    updatedAt: at,
  };

  const records: string[] = [];
  const off = store.onRecord((r) => records.push(r.type));

  store.write('task.created', task);
  store.write('task.feedback', { id: 'task_fb', vote: 'up', at });

  assert.equal(store.tasks.get('task_fb')?.feedback, 'up', '反馈应投影到任务上');
  assert.deepEqual(records, ['task.created', 'task.feedback'], 'onRecord 应收到原始记录');
  assert.equal(store.tailRecords(1).length, 1, 'tailRecords 应可取尾部');
  assert.equal(store.tailRecords(10).length, 2);

  off();
  store.write('task.feedback', { id: 'task_fb', vote: 'down', at });
  assert.equal(records.length, 2, '取消订阅后不应再收到');
  assert.equal(store.tasks.get('task_fb')?.feedback, 'down', '再次反馈应覆盖');

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- */
/* 提示词开关                                                         */
/* ---------------------------------------------------------------- */

test('提示词：Research / 推理 / 附件三段按需出现', () => {
  const task = {
    title: 't',
    goal: 'g',
    origin: { channel: 'cli', threadKey: 't', eventId: 'e', actor: 'a' },
  } as Task;

  const plain = workerSystemPrompt(task, '/ws');
  assert.ok(!plain.includes('Research 模式'));
  assert.ok(!plain.includes('推理要求'));
  assert.ok(!plain.includes('本次任务的附件'));

  const full = workerSystemPrompt(task, '/ws', { research: true, thinking: true, attachments: ['需求.md'] });
  assert.ok(full.includes('Research 模式'));
  assert.ok(full.includes('推理要求'));
  assert.ok(full.includes('本次任务的附件'));
  assert.ok(full.includes('需求.md'));
});

test('上下文压缩：短对话不折叠，长对话折叠量可算', () => {
  const short: ChatMessage[] = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
  ];
  assert.equal(foldedCount(short), 0);

  const long: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `m${i}` }));
  assert.equal(foldedCount(long), 40 - 2 - 14);
});

/* ---------------------------------------------------------------- */
/* Orchestrator：附件 / 重跑 / 反馈 / 模型 / 终端                      */
/* ---------------------------------------------------------------- */

test('附件：上传后被复制进任务工作区，执行体读得到', async () => {
  const dir = tempDir();
  const orch = build(dir, 'autonomous');
  orch.start();

  const att = orch.addAttachment({ name: '需求.md', content: '# 需求\n做一个 agent', encoding: 'utf8' });
  assert.ok(fs.existsSync(att.ref), '附件应先落盘');

  const [task] = await orch.submit('把附件整理成笔记', {
    channel: 'cli',
    threadKey: 'wb-att',
    meta: { attachments: [att] },
  });
  await waitFor(() => settled(orch, task));

  const staged = path.join(orch.config.dataDir, 'workspaces', task.id, 'attachments', '需求.md');
  assert.ok(fs.existsSync(staged), '附件应被复制进任务工作区');
  assert.match(fs.readFileSync(staged, 'utf8'), /做一个 agent/);

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('重跑：换新线程开新任务，不会被合并回旧任务', async () => {
  const dir = tempDir();
  const orch = build(dir, 'autonomous');
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', threadKey: 'wb-rerun' });
  await waitFor(() => settled(orch, task));

  const again = await orch.rerun(task.id);
  assert.equal(again.length, 1, '重跑应产生一个新任务');
  assert.notEqual(again[0].id, task.id);
  assert.notEqual(again[0].origin.threadKey, task.origin.threadKey, '必须换线程，否则会被合并');

  await waitFor(() => settled(orch, again[0]));
  assert.equal(orch.store.tasks.get(again[0].id)?.state, 'done');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('反馈与开关：写进日志，运行期可热切换', async () => {
  const dir = tempDir();
  const orch = build(dir, 'autonomous');
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', threadKey: 'wb-flag' });
  await waitFor(() => settled(orch, task));

  assert.equal(orch.feedback(task.id, 'up'), true);
  assert.equal(orch.store.tasks.get(task.id)?.feedback, 'up');
  assert.equal(orch.feedback('task_not_exist', 'up'), false, '不存在的任务不能写反馈');

  const flags = orch.setFlags({ thinking: true, research: true });
  assert.deepEqual(flags, { thinking: true, research: true, selfCheck: false });
  assert.equal(orch.flags().thinking, true);
  assert.equal(orch.status().thinking, true);

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('模型切换：没有 Key 必须拒绝，不许静默降级成 mock', () => {
  const dir = tempDir();
  const orch = build(dir, 'autonomous');

  const hasKey = Boolean(process.env.DEEPSEEK_API_KEY || process.env.GUYS_API_KEY || process.env.OPENAI_API_KEY);
  const result = orch.setModel('deepseek');

  if (hasKey) {
    assert.equal(result.ok, true);
    assert.equal(orch.status().provider, 'deepseek');
  } else {
    assert.equal(result.ok, false, '没有 Key 时必须拒绝');
    assert.equal(orch.status().provider, 'mock', 'provider 不能被悄悄改掉');
  }

  assert.equal(orch.setModel('nope' as never).ok, false, '未知 provider 必须拒绝');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('内置终端：autonomous 直接跑，supervised 先问人', async () => {
  const dir = tempDir();
  const orch = build(dir, 'supervised');
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', threadKey: 'wb-term' });
  // supervised 会卡在写文件审批上，这里只需要工作区存在
  await waitFor(() => fs.existsSync(path.join(orch.config.dataDir, 'workspaces', task.id)));

  const asked = await orch.terminal(task.id, 'echo hello-guys');
  assert.equal(asked.state, 'pending', 'supervised 下命令必须先问人');
  if (asked.state !== 'pending') throw new Error('应当进入审批');

  assert.equal(orch.approve(asked.approvalId, 'tester'), true);
  await waitFor(() => orch.store.traceOf(task.id).some((t) => t.title === '$ echo hello-guys'));
  const entry = orch.store.traceOf(task.id).find((t) => t.title === '$ echo hello-guys');
  assert.match(entry?.body ?? '', /hello-guys/);

  const denied = await orch.terminal(task.id, 'sudo rm -rf /');
  assert.equal(denied.state, 'denied', '绝对拒绝清单在终端里同样生效');

  // 这个任务还卡在写文件审批上，先收掉再拆目录，否则后台写入会打到已删除的日志
  orch.cancel(task.id);
  await waitFor(() => settled(orch, task));

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('文件编辑器：写工作区外路径必须被拒', async () => {
  const dir = tempDir();
  const orch = build(dir, 'autonomous');
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', threadKey: 'wb-write' });
  await waitFor(() => settled(orch, task));

  const outside = await orch.writeWorkspaceFile(task.id, '../../escape.md', 'nope');
  assert.equal(outside.state, 'denied', '越界写入必须拒绝');

  const inside = await orch.writeWorkspaceFile(task.id, 'notes/extra.md', 'ok');
  assert.equal(inside.state, 'done');
  assert.equal(fs.readFileSync(path.join(orch.config.dataDir, 'workspaces', task.id, 'notes', 'extra.md'), 'utf8'), 'ok');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
