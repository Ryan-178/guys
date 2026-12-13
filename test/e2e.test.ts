import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Orchestrator } from '../src/orchestrator.js';
import type { ChannelSink } from '../src/agent/router.js';
import type { AutonomyMode, Task } from '../src/types.js';

class CaptureSink implements ChannelSink {
  readonly kind = 'cli' as const;
  readonly sent: Array<{ threadKey: string; text: string }> = [];
  async send(threadKey: string, text: string): Promise<void> {
    this.sent.push({ threadKey, text });
  }
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'guys-e2e-'));
}

async function waitFor(fn: () => boolean, timeoutMs = 10_000, stepMs = 40): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待超时');
}

function build(dir: string, autonomy: AutonomyMode) {
  return new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    autonomy,
    concurrency: 2,
    dataDir: path.join(dir, '.guys'),
  });
}

const settle = (orch: Orchestrator, task: Task) =>
  ['done', 'failed', 'cancelled'].includes(orch.store.tasks.get(task.id)!.state);

/* ---------------------------------------------------------------- */

test('端到端：autonomous 下跑完，全程不打扰人', async () => {
  const dir = tempDir();
  const orch = build(dir, 'autonomous');
  const sink = new CaptureSink();
  orch.use(sink);
  orch.start();

  const [task] = await orch.submit('把这次讨论记下来', { channel: 'cli', actor: 'tester', threadKey: 'e2e-auto' });
  assert.ok(task, '至少产生一个任务');

  await waitFor(() => settle(orch, task!));

  const done = orch.store.tasks.get(task!.id)!;
  assert.equal(done.state, 'done', `期望 done，实际 ${done.state}：${done.error ?? ''}`);
  assert.ok(done.result?.digest, '应该有结论');
  assert.ok(done.usage.steps >= 3, `应该跑了至少 3 步，实际 ${done.usage.steps}`);
  assert.equal(orch.store.pendingApprovalCount(), 0, 'autonomous 下不该产生审批');

  const trace = orch.store.traceOf(task!.id);
  assert.ok(trace.some((e) => e.kind === 'tool.call'), '轨迹里应有工具调用');
  assert.ok(trace.some((e) => e.kind === 'worker.report'), '轨迹里应有收尾报告');

  const file = path.join(orch.config.dataDir, 'workspaces', task!.id, 'GUYS_NOTES.md');
  assert.ok(fs.existsSync(file), '产物应落进任务工作区');

  assert.ok(sink.sent.length >= 2, '回执 + 结论都应回写');
  assert.ok(sink.sent.some((m) => m.text.includes('✅')), '结论格式应带 ✅');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：supervised 卡在审批，批准后跑到完成', async () => {
  const dir = tempDir();
  const orch = build(dir, 'supervised');
  orch.use(new CaptureSink());
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', actor: 'tester', threadKey: 'e2e-approve' });

  await waitFor(() => orch.store.pendingApprovalCount() === 1);
  const approval = orch.store.pendingApprovals()[0]!;

  assert.equal(orch.store.tasks.get(task!.id)!.state, 'waiting_approval');
  assert.equal(approval.action.tool, 'fs.write');
  assert.equal(approval.decision.verdict, 'ask');
  assert.match(approval.action.summary!, /写入文件/);
  assert.equal(fs.existsSync(path.join(orch.config.dataDir, 'workspaces', task!.id, 'GUYS_NOTES.md')), false);

  assert.equal(orch.approve(approval.id, 'tester', '可以写'), true);

  await waitFor(() => settle(orch, task!));
  assert.equal(orch.store.tasks.get(task!.id)!.state, 'done');
  assert.equal(orch.store.approvals.get(approval.id)!.state, 'approved');
  assert.equal(orch.store.approvals.get(approval.id)!.resolvedBy, 'tester');

  const trace = orch.store.traceOf(task!.id);
  assert.ok(trace.some((e) => e.kind === 'approval.resolved'), '轨迹里应记录审批结果');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：supervised 下拒绝，任务不会失败，而是换方案收敛', async () => {
  const dir = tempDir();
  const orch = build(dir, 'supervised');
  orch.use(new CaptureSink());
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', actor: 'tester', threadKey: 'e2e-reject' });

  await waitFor(() => orch.store.pendingApprovalCount() === 1);
  const approval = orch.store.pendingApprovals()[0]!;
  assert.equal(orch.reject(approval.id, 'tester', '这个文件不用写'), true);

  await waitFor(() => settle(orch, task!));
  const after = orch.store.tasks.get(task!.id)!;
  assert.equal(after.state, 'done', '拒绝写入不应导致任务失败');
  assert.notEqual(after.state, 'waiting_approval');

  const trace = orch.store.traceOf(task!.id);
  assert.ok(
    trace.some((e) => e.kind === 'approval.resolved' && e.title.includes('拒绝')),
    '应记录「已拒绝」',
  );
  assert.ok(trace.some((e) => e.body.includes('人类拒绝')), '拒绝原因应喂回执行体');
  assert.equal(fs.existsSync(path.join(orch.config.dataDir, 'workspaces', task!.id, 'GUYS_NOTES.md')), false);

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：observe 模式只出方案，不落任何文件', async () => {
  const dir = tempDir();
  const orch = build(dir, 'observe');
  orch.use(new CaptureSink());
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', actor: 'tester', threadKey: 'e2e-observe' });
  await waitFor(() => settle(orch, task!));

  assert.equal(orch.store.pendingApprovalCount(), 0, 'observe 是拒绝而不是询问，不该产生审批');
  assert.equal(fs.existsSync(path.join(orch.config.dataDir, 'workspaces', task!.id, 'GUYS_NOTES.md')), false);

  const trace = orch.store.traceOf(task!.id);
  const denied = trace.find((e) => e.kind === 'tool.result' && e.body.includes('策略拒绝'));
  assert.ok(denied, '轨迹里应能看到策略拒绝的理由');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：同一线程重复投递被合并，不重复开工', async () => {
  const dir = tempDir();
  const orch = build(dir, 'supervised'); // 用 supervised 让任务停在活跃态，结果可预期
  orch.use(new CaptureSink());
  orch.start();

  const first = await orch.submit('把这次讨论记下来', { channel: 'cli', actor: 'tester', threadKey: 'same' });
  const second = await orch.submit('把这次讨论记下来', { channel: 'cli', actor: 'tester', threadKey: 'same' });

  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.id, first[0]!.id, '第二次应合并到同一任务');
  assert.equal(orch.store.listTasks().length, 1);

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：流式回调能收到增量 token', async () => {
  const dir = tempDir();
  const orch = build(dir, 'autonomous');
  orch.start();

  const chunks: string[] = [];
  orch.onStream((_taskId, delta) => chunks.push(delta));

  const [task] = await orch.submit('写一份说明', { channel: 'cli', actor: 'tester', threadKey: 'e2e-stream' });
  await waitFor(() => settle(orch, task!));

  assert.ok(chunks.length > 0, '应收到流式 token');
  assert.ok(chunks.join('').length > 10, '流式内容应有实质长度');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('端到端：状态汇总与取消', async () => {
  const dir = tempDir();
  const orch = build(dir, 'supervised');
  orch.use(new CaptureSink());
  orch.start();

  const [task] = await orch.submit('写一份说明', { channel: 'cli', actor: 'tester', threadKey: 'e2e-cancel' });
  await waitFor(() => orch.store.pendingApprovalCount() === 1);

  const status = orch.status();
  assert.equal(status.provider, 'mock');
  assert.equal(status.autonomy, 'supervised');
  assert.ok(status.tasks >= 1);

  assert.equal(orch.cancel(task!.id), true);
  await waitFor(() => settle(orch, task!));
  assert.equal(orch.store.tasks.get(task!.id)!.state, 'cancelled');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
