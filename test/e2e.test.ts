import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Orchestrator } from '../src/orchestrator.js';
import { loadConfig } from '../src/kernel/config.js';
import { MockProvider } from '../src/providers/mock.js';
import type { ChannelSink, OutboundMessage } from '../src/types.js';

class CaptureSink implements ChannelSink {
  readonly kind = 'cli' as const;
  readonly sent: OutboundMessage[] = [];
  async send(threadKey: string, text: string, extra?: { taskId?: string }) {
    this.sent.push({ threadKey, text, at: Date.now(), taskId: extra?.taskId });
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'guys-e2e-'));
}

async function waitFor(fn: () => boolean, timeoutMs = 8000, stepMs = 60): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待超时');
}

function build(dir: string, autonomy: 'observe' | 'supervised' | 'autonomous' | 'yolo') {
  const config = loadConfig({
    GUYS_PROVIDER: 'mock',
    GUYS_AUTONOMY: autonomy,
    GUYS_DATA_DIR: path.join(dir, '.guys'),
    GUYS_CONCURRENCY: '2',
    GUYS_SEED_TRIGGERS: '0',
  } as NodeJS.ProcessEnv);

  return new Orchestrator({ config, provider: new MockProvider(), workspaceRoot: dir });
}

test('端到端：autonomous 下任务跑完，写入不打扰人', async () => {
  const dir = tempDir();
  const orch = await build(dir, 'autonomous').start();
  const sink = new CaptureSink();
  orch.use(sink);

  const { tasks } = await orch.submit({ text: '把这次讨论记下来', channel: 'cli', actor: 'tester' });
  assert.ok(tasks.length >= 1, '至少拆出一个任务');

  await waitFor(() => orch.listTasks().every((t) => ['done', 'failed'].includes(t.state)));

  const task = orch.listTasks()[0];
  assert.equal(task.state, 'done', `任务应完成，实际 ${task.state}：${task.error ?? ''}`);

  const trace = orch.getTrace(task.id);
  assert.ok(trace.some((e) => e.kind === 'tool.call'), '轨迹里应该有工具调用');
  assert.ok(trace.some((e) => e.kind === 'agent.message'), '轨迹里应该有最终结论');
  assert.equal(orch.listApprovals().length, 0, 'autonomous 下不应产生审批');

  assert.ok(sink.sent.length >= 1, '应该有回写的结论');
  assert.ok(sink.sent.some((m) => m.taskId), '回写应该带上 taskId');

  await orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：supervised 下写入卡在审批，批准后继续到完成', async () => {
  const dir = tempDir();
  const orch = await build(dir, 'supervised').start();
  orch.use(new CaptureSink());

  const { tasks } = await orch.submit({ text: '写一份说明', channel: 'cli', actor: 'tester' });
  const taskId = tasks[0].id;

  await waitFor(() => orch.listApprovals().some((a) => a.state === 'pending'), 5000);
  const approval = orch.listApprovals()[0];
  assert.equal(orch.getTask(taskId)!.state, 'waiting_approval');
  assert.equal(approval.decision.verdict, 'ask');
  assert.ok(approval.action.summary.length > 0, '审批卡必须有可读摘要');

  assert.equal(orch.resolveApproval(approval.id, 'approve', 'tester'), true);

  await waitFor(() => orch.getTask(taskId)!.state === 'done', 8000);
  assert.equal(orch.getTask(taskId)!.state, 'done');

  await orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：supervised 下拒绝写入，任务仍能换方案收敛', async () => {
  const dir = tempDir();
  const orch = await build(dir, 'supervised').start();
  orch.use(new CaptureSink());

  const { tasks } = await orch.submit({ text: '写一份说明', channel: 'cli', actor: 'tester' });
  const taskId = tasks[0].id;

  await waitFor(() => orch.listApprovals().some((a) => a.state === 'pending'), 5000);
  const approval = orch.listApprovals()[0];
  orch.resolveApproval(approval.id, 'reject', 'tester', '这个文件不用写');

  await waitFor(() => ['done', 'failed'].includes(orch.getTask(taskId)!.state), 8000);
  const task = orch.getTask(taskId)!;
  assert.ok(['done', 'failed'].includes(task.state));

  const trace = orch.getTrace(taskId);
  assert.ok(
    trace.some((e) => /拒绝/.test(e.body ?? '') || /拒绝/.test(e.title)),
    '被拒绝的事实应该回显在轨迹上',
  );

  await orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：observe 模式不会落盘', async () => {
  const dir = tempDir();
  const orch = await build(dir, 'observe').start();
  orch.use(new CaptureSink());

  const { tasks } = await orch.submit({ text: '写一份说明', channel: 'cli', actor: 'tester' });

  await waitFor(() => ['done', 'failed'].includes(orch.getTask(tasks[0].id)!.state), 8000);

  const ws = path.join(dir, '.guys', 'workspaces', tasks[0].id);
  const files = fs.existsSync(ws)
    ? fs.readdirSync(ws).filter((f) => f !== 'GUYS_TASK.md' && !f.startsWith('.'))
    : [];
  assert.equal(files.length, 0, `observe 不应产生文件，实际：${files.join(',')}`);
  assert.equal(orch.listApprovals().length, 0, 'observe 是拒绝而非询问，不该有审批');

  await orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：同一线程重复投递会被合并，不会重复开工', async () => {
  const dir = tempDir();
  const orch = await build(dir, 'autonomous').start();
  orch.use(new CaptureSink());

  const a = await orch.submit({ text: '把这次讨论记下来', channel: 'cli', actor: 'tester', threadKey: 'same' });
  const b = await orch.submit({ text: '把这次讨论记下来', channel: 'cli', actor: 'tester', threadKey: 'same' });

  assert.ok(a.tasks.length >= 1);
  assert.equal(b.merged, true, '第二次应被合并');

  await orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
