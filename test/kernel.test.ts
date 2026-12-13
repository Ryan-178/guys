import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Journal } from '../src/kernel/journal.js';
import { Store } from '../src/kernel/store.js';
import { cronMatches, nextCronTime, parseCron } from '../src/kernel/util.js';

test('Journal：只追加，可重读，坏行跳过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-journal-'));
  const file = path.join(dir, 'j.jsonl');

  const j = new Journal(file);
  j.append({ type: 'a', data: { n: 1 } });
  j.append({ type: 'b', data: { n: 2 } });

  fs.appendFileSync(file, '{ 这不是合法 JSON\n');
  j.append({ type: 'c', data: { n: 3 } });

  const replay = new Journal(file).read();
  assert.equal(replay.length, 3);
  assert.deepEqual(replay.map((e) => e.type), ['a', 'b', 'c']);
  assert.equal(replay[2].seq, 3);
  assert.ok(replay[0].ts > 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Store：状态由日志推导，重启后一致', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-store-'));
  const file = path.join(dir, 'j.jsonl');

  const store = new Store(new Journal(file));
  const task = store.createTask({
    goal: '写一个文件',
    title: '写文件',
    origin: { channel: 'cli', actor: 'tester', threadKey: 't1' },
  });
  store.updateTask(task.id, { state: 'running' });
  store.updateTask(task.id, { state: 'done' });

  const reopened = new Store(new Journal(file).read());
  const again = reopened.getTask(task.id);
  assert.ok(again);
  assert.equal(again!.state, 'done');
  assert.equal(again!.goal, '写一个文件');
  assert.equal(reopened.listTasks().length, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Store：订阅者能收到变更', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-sub-'));
  const store = new Store(new Journal(path.join(dir, 'j.jsonl')));

  const seen: string[] = [];
  store.subscribe((e) => seen.push(e.type));

  store.createTask({
    goal: 'g',
    title: 't',
    origin: { channel: 'cli', actor: 'a', threadKey: 'k' },
  });

  assert.ok(seen.includes('task.created'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cron：解析与匹配', () => {
  const f = parseCron('30 9 * * 1-5');
  assert.equal(f.minute, 30);
  assert.equal(f.hour, 9);
  assert.equal(f.dayWildcard, true);
  assert.equal(f.weekdayWildcard, false);

  // 2026-12-14 是周一
  assert.equal(cronMatches(f, new Date(2026, 11, 14, 9, 30)), true);
  // 周日不应命中：day 是 *，weekday 限定了 1-5
  assert.equal(cronMatches(f, new Date(2026, 11, 13, 9, 30)), false);
  assert.equal(cronMatches(f, new Date(2026, 11, 14, 9, 31)), false);
});

test('cron：每周固定点', () => {
  const f = parseCron('0 10 * * 1');
  assert.equal(cronMatches(f, new Date(2026, 11, 14, 10, 0)), true);
  assert.equal(cronMatches(f, new Date(2026, 11, 15, 10, 0)), false);
});

test('cron：nextCronTime 只会往前走', () => {
  const f = parseCron('*/15 * * * *');
  const from = new Date(2026, 11, 13, 8, 7);
  const next = nextCronTime(f, from);
  assert.ok(next.getTime() > from.getTime());
  assert.equal(next.getMinutes() % 15, 0);
});
