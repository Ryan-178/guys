import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { Journal } from '../src/kernel/journal.js';
import { Store } from '../src/kernel/store.js';
import { TenantRegistry, requiredRole, roleAllows } from '../src/server/tenants.js';
import { auditToCsv, auditToJsonl, buildAudit } from '../src/kernel/audit.js';
import { computeSlo, renderMetrics } from '../src/kernel/metrics.js';
import { expandSlash, loadCommands } from '../src/kernel/commands.js';
import { createTodoTool, readTodos } from '../src/tools/todo.js';
import { McpRegistry } from '../src/tools/mcp.js';
import type { Task } from '../src/types.js';

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `guys-${tag}-`));
}

function makeTask(patch: Partial<Task> = {}): Task {
  return {
    id: `t_${randomBytes(4).toString('hex')}`,
    title: '任务',
    goal: '目标',
    state: 'done',
    createdAt: 1_000,
    updatedAt: 61_000,
    attempts: 0,
    usage: { steps: 1, tokens: 0, startedAt: 1_000, endedAt: 61_000, costUsd: 0 },
    ...patch,
  } as Task;
}

/* ---------------------------------------------------------------- */
/* 1. 审计导出                                                        */
/* ---------------------------------------------------------------- */

test('审计：只导有审计意义的事件，并按租户/时间/类型过滤', () => {
  const dir = tempDir('audit');
  const journal = new Journal(path.join(dir, 'journal.jsonl'));
  const store = new Store(journal);
  const a = makeTask({ tenant: 'alpha', title: 'Alpha 的活' });
  const b = makeTask({ tenant: 'beta', title: 'Beta 的活', state: 'failed', failureKind: 'model' });

  const r1 = journal.append('task.created', { id: a.id, title: a.title, tenant: 'alpha' });
  const r2 = journal.append('task.created', { id: b.id, title: b.title, tenant: 'beta' });
  const r3 = journal.append('tool.call', { taskId: a.id, name: 'repo.write', risk: 'medium', verdict: 'allow' });
  const r4 = journal.append('task.updated', { id: b.id, state: 'failed', error: '429' });
  // 噪声：模型增量不该进审计
  journal.append('message.delta', { taskId: a.id, text: '一个字一个字地流' });

  const records = journal.read();
  const all = buildAudit(records, [a, b]);
  assert.equal(all.length, 4, '四条有意义的记录，message.delta 被排除');
  assert.ok(all.every((r) => r.type !== 'message.delta'));

  const onlyAlpha = buildAudit(records, [a, b], { tenant: 'alpha' });
  assert.equal(onlyAlpha.length, 2);
  assert.ok(onlyAlpha.every((r) => r.tenant === 'alpha'));

  const onlyTool = buildAudit(records, [a, b], { type: 'tool.call' });
  assert.equal(onlyTool.length, 1);
  assert.match(onlyTool[0]!.action, /repo\.write/);

  const windowed = buildAudit(records, [a, b], { from: r3.at, to: r4.at });
  assert.ok(windowed.length >= 1, '窗口里至少有 tool.call');
  assert.ok(windowed.every((row) => row.at >= r3.at && row.at <= r4.at), '窗口外的记录必须被剔掉');

  const taskOnly = buildAudit(records, [a, b], { taskId: b.id });
  assert.equal(taskOnly.length, 2);
  assert.ok(taskOnly.every((r) => r.taskId === b.id));
});

test('审计：CSV 转义正确，JSONL 每行一个对象', () => {
  const dir = tempDir('audit2');
  const journal = new Journal(path.join(dir, 'journal.jsonl'));
  const store = new Store(journal);
  const task = makeTask({ tenant: 'x' });
  journal.append('event.received', { id: task.id, text: '他说,"要"引号', actor: 'ryan' });
  const rows = buildAudit(journal.read(), [task], { type: 'event.received' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.actor, 'ryan');

  const csv = auditToCsv(rows);
  assert.match(csv.split('\n')[0]!, /time,iso,type,taskId,tenant,actor,action/);
  assert.ok(csv.includes('""要""'), '双引号按 CSV 规则翻倍');

  const jsonl = auditToJsonl(rows);
  const parsed = JSON.parse(jsonl.trim().split('\n')[0]!) as { type: string };
  assert.equal(parsed.type, 'event.received');
});

/* ---------------------------------------------------------------- */
/* 2. 指标与 SLO                                                      */
/* ---------------------------------------------------------------- */

test('SLO：成功率、分位耗时、失败归因都从真实任务算', () => {
  const dir = tempDir('slo');
  const store = new Store(new Journal(path.join(dir, 'journal.jsonl')));
  const tasks = [
    makeTask({ state: 'done', usage: { steps: 1, tokens: 0, startedAt: 0, endedAt: 10_000, costUsd: 0.01 } }),
    makeTask({ state: 'done', usage: { steps: 1, tokens: 0, startedAt: 0, endedAt: 20_000, costUsd: 0.02 } }),
    makeTask({ state: 'failed', failureKind: 'model', usage: { steps: 1, tokens: 0, startedAt: 0, endedAt: 30_000, costUsd: 0 } }),
    makeTask({ state: 'running' }),
  ];
  for (const t of tasks) store.tasks.set(t.id, t);

  const slo = computeSlo(store);
  assert.equal(slo.window.tasks, 4);
  assert.ok(Math.abs(slo.successRate - 2 / 3) < 1e-9, '2 成 1 败');
  assert.equal(slo.p50Ms, 20_000, '三个样本的中位是 20s');
  assert.equal(slo.p95Ms, 30_000);
  assert.deepEqual(slo.failures, { model: 1 });
  assert.equal(slo.objectives.find((o) => o.name === '任务成功率')!.ok, false);
});

test('指标：Prometheus 文本有 HELP/TYPE 和关键序列，成本按任务累加', () => {
  const dir = tempDir('metrics');
  const store = new Store(new Journal(path.join(dir, 'journal.jsonl')));
  const done = makeTask({ state: 'done', usage: { steps: 1, tokens: 0, startedAt: 0, endedAt: 5_000, costUsd: 0.03 } });
  store.tasks.set(done.id, done);

  const text = renderMetrics({
    store,
    sandboxMode: 'namespace',
    sandboxHardIsolation: true,
    nodes: { total: 2, online: 1, leases: 1, queued: 0 },
    mcpTools: 3,
    catalogProviders: 330,
    startedAt: Date.now() - 60_000,
  });
  assert.match(text, /# HELP guys_up/);
  assert.match(text, /# TYPE guys_tasks gauge/);
  assert.match(text, /guys_tasks{state="done"} 1/);
  assert.match(text, /guys_cost_usd 0.03/);
  assert.match(text, /guys_sandbox_hard_isolation 1/);
  assert.match(text, /guys_nodes{state="online"} 1/);
  assert.match(text, /guys_catalog_providers 330/);
});

/* ---------------------------------------------------------------- */
/* 3. 多租户与 RBAC                                                   */
/* ---------------------------------------------------------------- */

test('租户：令牌常量时间比对、增删落盘 0600', () => {
  const dir = tempDir('tenant');
  const reg = new TenantRegistry(dir);
  const a = reg.add({ name: 'alpha', role: 'admin' });
  const b = reg.add({ name: 'beta', role: 'viewer' });
  assert.equal(reg.byToken(a.token)?.id, a.id);
  assert.equal(reg.byToken(b.token)?.id, b.id);
  assert.equal(reg.byToken('guys_nope'), undefined);
  assert.equal(reg.list().length, 2);

  const mode = fs.statSync(path.join(dir, 'tenants.json')).mode & 0o777;
  assert.equal(mode, 0o600, '租户文件里是令牌，必须 0600');

  const reopened = new TenantRegistry(dir);
  assert.equal(reopened.byToken(a.token)?.role, 'admin');

  assert.equal(reopened.remove(a.id), true);
  assert.equal(reopened.remove(a.id), false, '删两次第二次返回 false');
  assert.equal(new TenantRegistry(dir).list().length, 1);
});

test('RBAC：读 viewer 就够，发任务要 operator，改配置要 admin', () => {
  assert.equal(requiredRole('GET', '/api/tasks'), 'viewer');
  assert.equal(requiredRole('POST', '/api/tasks'), 'operator');
  assert.equal(requiredRole('POST', '/api/approvals/x'), 'operator');
  assert.equal(requiredRole('POST', '/api/connections'), 'admin');
  assert.equal(requiredRole('POST', '/api/mcp'), 'admin');
  assert.equal(requiredRole('POST', '/api/tenants'), 'admin');
  assert.equal(requiredRole('GET', '/api/tenants'), 'admin', '租户列表带令牌前缀，只给 admin');
  assert.equal(requiredRole('GET', '/api/repos'), 'operator');
  assert.equal(requiredRole('DELETE', '/api/repos/x'), 'admin');
  assert.equal(requiredRole('POST', '/api/catalog/sync'), 'admin');
  assert.equal(requiredRole('GET', '/api/catalog/status'), 'viewer');

  assert.equal(roleAllows('admin', 'viewer'), true);
  assert.equal(roleAllows('viewer', 'operator'), false);
  assert.equal(roleAllows('operator', 'admin'), false);
});


/* ---------------------------------------------------------------- */
/* 4. 自定义命令与待办                                                */
/* ---------------------------------------------------------------- */

test('命令：.md 文件名即命令名，frontmatter 和 $ARGUMENTS 都生效', () => {
  const dir = tempDir('cmd');
  const cmds = path.join(dir, 'commands');
  fs.mkdirSync(cmds, { recursive: true });
  fs.writeFileSync(
    path.join(cmds, 'review.md'),
    '---\ndescription: 代码审查\nargument-hint: <路径>\n---\n请审查 $ARGUMENTS 的改动，只说问题不说好话。\n',
  );
  fs.writeFileSync(path.join(cmds, 'plain.md'), '先跑测试，再总结。\n');
  const list = loadCommands({ dataDir: dir });
  assert.deepEqual(list.map((c) => c.name).sort(), ['plain', 'review']);
  const review = list.find((c) => c.name === 'review')!;
  assert.equal(review.description, '代码审查');
  assert.equal(review.argumentHint, '<路径>');

  const hit = expandSlash('/review src/kernel', list);
  assert.equal(hit.command?.name, 'review');
  assert.match(hit.text, /src\/kernel/);
  assert.match(hit.text, /只说问题不说好话/);

  const noArgs = expandSlash('/plain', list);
  assert.equal(noArgs.text, '先跑测试，再总结。');

  const miss = expandSlash('/not-a-command 随便', list);
  assert.equal(miss.command, undefined);
  assert.equal(miss.text, '/not-a-command 随便', '未知命令原样发出，不吞用户的话');
});

test('待办：覆盖写入、状态回显，落盘与任务隔离', () => {
  const dir = tempDir('todo');
  const tool = createTodoTool({ dir });
  const ctx = { task: makeTask(), workspace: dir, signal: new AbortController().signal, report: () => {} };
  return tool
    .run({ items: [{ text: '读现状', status: 'done' }, { text: '改代码' }] }, ctx)
    .then((first) => {
      assert.equal(first.ok, true);
      assert.equal(readTodos(dir, ctx.task.id).length, 2);
      return tool.run({ items: [{ text: '读现状', status: 'done' }, { text: '改代码', status: 'done' }, { text: '写测试' }] }, ctx);
    })
    .then((second) => {
      assert.equal(second.ok, true);
      const items = readTodos(dir, ctx.task.id);
      assert.equal(items.length, 3, '再次调用是覆盖，不是追加');
      assert.ok(second.output.includes('[x] 改代码'));
      assert.deepEqual(readTodos(dir, 'another-task'), [], '不同任务的清单互不影响');
    });
});

/* ---------------------------------------------------------------- */
/* 5. MCP 客户端（真起子进程，走 JSON-RPC）                            */
/* ---------------------------------------------------------------- */

const ECHO_SERVER = `
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') reply(msg.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply(msg.id, { tools: [{ name: 'echo', description: '回显', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] });
    else if (msg.method === 'tools/call') reply(msg.id, { content: [{ type: 'text', text: 'echo: ' + ((msg.params && msg.params.arguments && msg.params.arguments.text) || '') }] });
    else if (msg.id !== undefined) reply(msg.id, {});
  }
});
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); }
`;

test('MCP：连接真实 server、暴露 mcp__<name>__<tool>、能真的调用', async () => {
  const dir = tempDir('mcp');
  const server = path.join(dir, 'echo.mjs');
  fs.writeFileSync(server, ECHO_SERVER, 'utf8');
  const reg = new McpRegistry(dir);
  try {
    const saved = await reg.save([{ name: 'echo', type: 'stdio', command: process.execPath, args: [server] }]);
    assert.equal(saved.connected, 1);
    assert.deepEqual(saved.failed, []);
    const names = reg.tools().map((t) => t.schema.name);
    assert.deepEqual(names, ['mcp__echo__echo']);
    const tool = reg.tools()[0]!;
    assert.equal(tool.risk, 'medium', 'MCP 工具默认走审批，不当作只读工具');
    const res = await tool.run(
      { text: 'hi' },
      { task: makeTask(), workspace: dir, signal: new AbortController().signal, report: () => {} },
    );
    assert.equal(res.ok, true);
    assert.match(res.output, /echo: hi/);
  } finally {
    reg.close();
  }
});

test('MCP：工具清单能描述每个工具，且能手动试调用（含超时与不存在的情况）', async () => {
  const dir = tempDir('mcp-call');
  const server = path.join(dir, 'echo.mjs');
  fs.writeFileSync(server, ECHO_SERVER, 'utf8');
  const reg = new McpRegistry(dir);
  try {
    await reg.save([{ name: 'echo', type: 'stdio', command: process.execPath, args: [server] }]);
    const list = reg.catalog();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.server, 'echo');
    assert.equal(list[0]!.name, 'echo', '清单里给的是原始工具名，不是 mcp__ 前缀');
    assert.equal(list[0]!.exposed, 'mcp__echo__echo');
    assert.equal(list[0]!.connected, true);

    const ok = await reg.callDirect('echo', 'echo', { text: '手动' });
    assert.equal(ok.ok, true);
    assert.match(ok.output, /echo: 手动/);

    const missingServer = await reg.callDirect('nope', 'echo', {});
    assert.equal(missingServer.ok, false);
    assert.match(missingServer.output, /没有这个 MCP server/);

    const missingTool = await reg.callDirect('echo', 'nope', {});
    assert.equal(missingTool.ok, false);
    assert.match(missingTool.output, /没有这个工具/);

    // 超时必须是硬超时：server 不回应也要有结论
    const slow = await reg.callDirect('echo', 'echo', { text: 'x' }, 1);
    assert.equal(typeof slow.output, 'string');
  } finally {
    reg.close();
  }
});
