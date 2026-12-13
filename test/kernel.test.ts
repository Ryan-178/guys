import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Journal } from '../src/kernel/journal.js';
import { Store } from '../src/kernel/store.js';
import { cronMatches, parseCron } from '../src/runtime/scheduler.js';
import type { Task } from '../src/types.js';

function tmp(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `guys-${name}-`));
  return dir;
}

function makeTask(over: Partial<Task> = {}): Task {
  const at = Date.now();
  return {
    id: `task_${Math.random().toString(36).slice(2, 10)}`,
    title: '写一份说明',
    goal: '把这次讨论记成一份 markdown',
    origin: { channel: 'cli', threadKey: 't1', eventId: 'evt_1', actor: 'tester' },
    priority: 1,
    state: 'queued',
    deps: [],
    attempts: 0,
    budget: { maxSteps: 8, maxTokens: 20_000, maxWallMs: 60_000 },
    usage: { steps: 0, tokens: 0 },
    tags: [],
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

/* ---------------------------------------------------------------- */
/* Journal                                                           */
/* ---------------------------------------------------------------- */

test('Journal：只追加、可重读、坏行跳过', () => {
  const dir = tmp('journal');
  const file = path.join(dir, 'j.jsonl');
  const journal = new Journal(file);

  journal.append('a', { n: 1 });
  journal.append('b', { n: 2 });
  fs.appendFileSync(file, '{ 这不是合法 JSON\n', 'utf8');
  journal.append('c', { n: 3 });

  const replay = new Journal(file).read();
  assert.equal(replay.length, 3);
  assert.deepEqual(replay.map((r) => r.type), ['a', 'b', 'c']);
  assert.deepEqual(replay.map((r) => r.seq), [1, 2, 3]);
  assert.ok(replay[0]!.at > 0);
  assert.equal(new Journal(file).lastSeq, 3);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Journal：compact 折叠成 snapshot + 尾部', () => {
  const dir = tmp('compact');
  const file = path.join(dir, 'j.jsonl');
  const journal = new Journal(file);
  for (let i = 0; i < 10; i++) journal.append('e', { i });

  journal.compact({ note: 'folded' }, 3);
  const records = journal.read();
  assert.equal(records[0]!.type, 'snapshot');
  assert.equal(records.length, 4);
  assert.equal((records[records.length - 1]!.data as { i: number }).i, 9);

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- */
/* Store                                                             */
/* ---------------------------------------------------------------- */

test('Store：状态由日志推导，重新打开后一致', () => {
  const dir = tmp('store');
  const file = path.join(dir, 'j.jsonl');

  const store = new Store(new Journal(file));
  const task = makeTask();
  store.write('task.created', task);
  store.write('task.updated', { id: task.id, state: 'running' });
  store.write('task.updated', { id: task.id, state: 'done', result: { summary: 'ok', digest: 'done', artifacts: [] } });

  const reopened = new Store(new Journal(file));
  const again = reopened.tasks.get(task.id);
  assert.ok(again);
  assert.equal(again!.state, 'done');
  assert.equal(again!.goal, task.goal);
  assert.equal(reopened.listTasks().length, 1);
  assert.equal(reopened.summary().done, 1);
  assert.equal(reopened.activeTasks().length, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Store：订阅能收到结构化变更', () => {
  const dir = tmp('sub');
  const store = new Store(new Journal(path.join(dir, 'j.jsonl')));
  const kinds: string[] = [];
  store.subscribe((change) => kinds.push(change.kind));

  const task = makeTask();
  store.write('task.created', task);
  store.write('trace.appended', { id: 'tr_1', taskId: task.id, kind: 'system', title: 'x', body: 'y', at: Date.now() });

  assert.deepEqual(kinds, ['task', 'trace']);
  assert.equal(store.traceOf(task.id).length, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Store：审批与待办计数', () => {
  const dir = tmp('approval');
  const store = new Store(new Journal(path.join(dir, 'j.jsonl')));
  const task = makeTask();
  store.write('task.created', task);
  store.write('approval.created', {
    id: 'apr_1',
    taskId: task.id,
    workerId: 'wk_a',
    action: { tool: 'fs.write', args: { path: 'a.txt' }, risk: 'medium', summary: '写入文件：a.txt' },
    decision: { verdict: 'ask', risk: 'medium', reason: 'supervised' },
    state: 'pending',
    requestedAt: Date.now(),
  });

  assert.equal(store.pendingApprovalCount(), 1);
  store.write('approval.updated', { id: 'apr_1', state: 'approved', resolvedBy: 'tester' });
  assert.equal(store.pendingApprovalCount(), 0);
  assert.equal(store.approvals.get('apr_1')!.state, 'approved');

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- */
/* cron                                                              */
/* ---------------------------------------------------------------- */

test('cron：解析工作日规则', () => {
  const f = parseCron('30 9 * * 1-5');
  assert.deepEqual([...f.minute], [30]);
  assert.deepEqual([...f.hour], [9]);
  assert.equal(f.dayWildcard, true);
  assert.equal(f.weekdayWildcard, false);
  assert.deepEqual([...f.weekday].sort(), [1, 2, 3, 4, 5]);
});

test('cron：日期通配时只按星期判断（周日不能误触发）', () => {
  const f = parseCron('30 9 * * 1-5');
  // 2026-12-14 周一
  assert.equal(cronMatches(f, new Date(2026, 11, 14, 9, 30)), true);
  // 2026-12-13 周日
  assert.equal(cronMatches(f, new Date(2026, 11, 13, 9, 30)), false);
  // 分钟不匹配
  assert.equal(cronMatches(f, new Date(2026, 11, 14, 9, 31)), false);
});

test('cron：星期通配时按日期判断', () => {
  const f = parseCron('0 10 1 * *');
  assert.equal(f.weekdayWildcard, true);
  assert.equal(cronMatches(f, new Date(2026, 11, 1, 10, 0)), true);
  assert.equal(cronMatches(f, new Date(2026, 11, 2, 10, 0)), false);
});

test('cron：步长与多值', () => {
  const f = parseCron('*/15 8,20 * * *');
  assert.deepEqual([...f.minute].sort((a, b) => a - b), [0, 15, 30, 45]);
  assert.deepEqual([...f.hour].sort((a, b) => a - b), [8, 20]);
  assert.equal(cronMatches(f, new Date(2026, 11, 13, 20, 45)), true);
  assert.equal(cronMatches(f, new Date(2026, 11, 13, 9, 45)), false);
});

test('cron：非法表达式必须报错而不是静默通过', () => {
  assert.throws(() => parseCron('30 9 * *'), /5 段/);
  assert.throws(() => parseCron('30 9 * * 1/0'), /步长/);
});
