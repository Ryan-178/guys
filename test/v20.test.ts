import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { Orchestrator } from '../src/orchestrator.js';
import { Worker } from '../src/agent/worker.js';
import { Policy } from '../src/agent/policy.js';
import { Store } from '../src/kernel/store.js';
import { Journal } from '../src/kernel/journal.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { editTool, listTool, readTool, writeTool } from '../src/tools/fs.js';
import { askUserTool, planEnterTool, planExitTool } from '../src/tools/interactive.js';
import {
  PermissionStore,
  deriveAllowRule,
  parsePermissionRule,
  ruleMatchesAction,
} from '../src/kernel/permissions.js';
import { HookRunner } from '../src/kernel/hooks.js';
import { environmentSnapshot, projectInstructions, workerSystemPrompt } from '../src/agent/context.js';
import { compactMessagesWithModel, estimateMessageTokens, microcompactMessages } from '../src/agent/compact.js';
import { pickSubagentTools, subagentSystemPrompt } from '../src/agent/subagent.js';
import { createApp } from '../src/server/app.js';
import { BUILTIN_COMMANDS } from '../src/kernel/builtin-commands.js';
import type { ChatMessage, ChatRequest, ChatResponse, ModelProvider, Task, ToolContext, Tool } from '../src/types.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'guys-v20-'));

function build(dir: string, opts: { autonomy?: 'autonomous' | 'supervised' | 'observe' | 'yolo'; extra?: Record<string, unknown> } = {}): Orchestrator {
  return new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    autonomy: opts.autonomy ?? 'autonomous',
    concurrency: 1,
    dataDir: path.join(dir, '.guys'),
    ...(opts.extra ?? {}),
  });
}

async function waitFor(fn: () => boolean, timeoutMs = 10_000, stepMs = 30): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待超时');
}

const settled = (orch: Orchestrator, taskId: string) =>
  ['done', 'failed', 'cancelled'].includes(orch.store.tasks.get(taskId)?.state ?? '');

function toolCtx(workspace: string, extra: Partial<ToolContext> = {}): ToolContext {
  return {
    task: { id: 'task-x', title: 't', goal: 'g' } as Task,
    workspace,
    signal: new AbortController().signal,
    fileState: new Map(),
    report: () => undefined,
    ...extra,
  };
}

function makeTask(workspace: string, extra: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: '测试任务',
    goal: '完成测试',
    origin: { channel: 'cli', threadKey: 'k', eventId: 'e', actor: 'tester' },
    priority: 1,
    state: 'queued',
    deps: [],
    attempts: 0,
    budget: { maxSteps: 10, maxTokens: 20_000, maxWallMs: 60_000 },
    usage: { steps: 0, tokens: 0 },
    tags: [],
    workspace,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...extra,
  };
}

function makeWorker(opts: {
  dir: string;
  provider: ModelProvider;
  tools?: ToolRegistry;
  policy?: Policy;
  hooks?: HookRunner;
}): { worker: Worker; store: Store } {
  const store = new Store(new Journal(path.join(opts.dir, 'journal.jsonl')));
  const tools = opts.tools ?? new ToolRegistry().register(readTool).register(writeTool).register(editTool).register(listTool);
  const worker = new Worker('w-v20', 'worker-v20', {
    store,
    tools,
    provider: opts.provider,
    policy: opts.policy ?? new Policy('yolo'),
    dataDir: opts.dir,
    hooks: opts.hooks ? () => opts.hooks! : undefined,
    onFinished: () => undefined,
  });
  return { worker, store };
}

function scripted(handler: (req: ChatRequest, index: number) => ChatResponse | Promise<ChatResponse>): ModelProvider {
  let index = 0;
  return {
    name: 'fake',
    model: 'fake-v20',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const i = index++;
      return handler(req, i);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 1. 权限规则：匹配 / 优先级 / 持久化 / Policy 集成                      */
/* ------------------------------------------------------------------ */

test('权限规则：解析与匹配（shell 前缀、路径 glob、deny>ask>allow、项目与用户合并）', () => {
  const dir = tempDir();
  const dataDir = path.join(dir, '.guys');
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(path.join(ws, '.guys'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  // 预置字段不能被权限保存覆盖
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ datasetConsent: true, permissions: {} }), 'utf8');
  const perms = new PermissionStore(dataDir);

  assert.deepEqual(parsePermissionRule('shell.run(npm test *)'), { tool: 'shell.run', content: 'npm test *' });
  assert.deepEqual(parsePermissionRule('fs.write(src/**)'), { tool: 'fs.write', content: 'src/**' });
  assert.equal(ruleMatchesAction({ tool: 'shell.run', content: 'npm test *' }, { tool: 'shell.run', args: { command: 'npm test' } }, 'allow'), true);
  assert.equal(ruleMatchesAction({ tool: 'shell.run', content: 'npm test *' }, { tool: 'shell.run', args: { command: 'npm test -- --watch' } }, 'allow'), true);
  assert.equal(ruleMatchesAction({ tool: 'shell.run', content: 'npm test *' }, { tool: 'shell.run', args: { command: 'npm publish' } }, 'allow'), false);

  assert.equal(perms.add('allow', 'shell.run(npm test *)').ok, true);
  assert.equal(perms.add('ask', 'fs.write(secrets/**)').ok, true);
  assert.equal(perms.add('deny', 'shell.run(rm -rf *)').ok, true);
  assert.equal(perms.add('allow', 'fs.write(src/**)', { scope: 'project', workspace: ws }).ok, true);

  // datasetConsent 等已有字段保留
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(raw.datasetConsent, true);
  assert.ok(raw.permissions.allow.includes('shell.run(npm test *)'));

  const ev = (tool: string, args: Record<string, unknown>) => perms.evaluate({ tool, args, workspace: ws });
  assert.equal(ev('shell.run', { command: 'npm test' })?.behavior, 'allow');
  assert.equal(ev('fs.write', { path: 'secrets/a.txt' })?.behavior, 'ask');
  assert.equal(ev('fs.write', { path: 'src/a.ts' })?.behavior, 'allow');
  assert.equal(ev('fs.write', { path: 'docs/a.md' })?.behavior, undefined);
  assert.equal(ev('shell.run', { command: 'rm -rf /tmp/x' })?.behavior, 'deny');

  // deny > ask > allow：显式 deny 永远压住 allow
  perms.add('allow', 'shell.run(rm -rf temp)');
  perms.add('deny', 'shell.run(rm -rf *)');
  assert.equal(ev('shell.run', { command: 'rm -rf temp' })?.behavior, 'deny');

  // 自动推导规则必须克制，并能反过来匹配动作
  const rule = deriveAllowRule({ tool: 'shell.run', args: { command: 'npm test -- --watch' } });
  assert.equal(rule, 'shell.run(npm test *)');
  const parsed = parsePermissionRule(rule!)!;
  assert.equal(ruleMatchesAction(parsed, { tool: 'shell.run', args: { command: 'npm test --recursive' } }, 'allow'), true);
  assert.equal(deriveAllowRule({ tool: 'fs.edit', args: { path: 'src/a.ts' } }), 'fs.edit(src/a.ts)');
  assert.equal(deriveAllowRule({ tool: 'plan.exit', args: { plan: 'x' } }), null);

  // remove 只删对应规则；再次删除返回 false
  assert.equal(perms.remove('allow', 'fs.write(src/**)', { scope: 'project', workspace: ws }), true);
  assert.equal(perms.remove('allow', 'fs.write(src/**)', { scope: 'project', workspace: ws }), false);
  assert.equal(ev('fs.write', { path: 'src/a.ts' })?.behavior, undefined);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Policy 接入权限规则：allow 免询问、ask 强制询问、deny 永远拒绝、observe 仍保持只读', () => {
  const dir = tempDir();
  const perms = new PermissionStore(path.join(dir, '.guys'));
  perms.add('allow', 'shell.run(npm test *)');
  perms.add('allow', 'fs.write(notes/**)');
  perms.add('ask', 'shell.run(git push)');
  perms.add('deny', 'fs.write(.env)');

  const supervised = new Policy('supervised', undefined, perms);
  assert.equal(supervised.decide({ tool: 'shell.run', args: { command: 'npm test -- --runInBand' } }).verdict, 'allow');
  assert.equal(supervised.decide({ tool: 'shell.run', args: { command: 'git push origin main' } }).verdict, 'ask');
  assert.equal(supervised.decide({ tool: 'fs.write', args: { path: '.env' } }).verdict, 'deny');

  const yolo = new Policy('yolo', undefined, perms);
  assert.equal(yolo.decide({ tool: 'fs.write', args: { path: '.env' } }).verdict, 'deny', 'deny 规则在 yolo 下也不能被绕过');

  const observe = new Policy('observe', undefined, perms);
  assert.equal(observe.decide({ tool: 'fs.write', args: { path: 'notes/a.md' } }).verdict, 'deny', 'observe 模式的只读边界优先于 allow 规则');
  assert.equal(observe.decide({ tool: 'shell.run', args: { command: 'npm test' } }).verdict, 'deny', 'observe 下 shell 默认按写风险拒绝，allow 规则也不能突破只读边界');
  assert.equal(observe.decide({ tool: 'fs.read', args: { path: 'README.md' } }).verdict, 'allow', '低风险只读动作仍可执行');

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 2. 先读后写 + fs.edit + 行号                                        */
/* ------------------------------------------------------------------ */

test('文件工具：fs.read 带行号并记录读取状态；未读不可写；片段读取 / 外部篡改都要求重读', async () => {
  const ws = tempDir();
  fs.writeFileSync(path.join(ws, 'a.txt'), 'hello world\nsecond world\n', 'utf8');
  const ctx = toolCtx(ws);

  const unread = await writeTool.run({ path: 'a.txt', content: 'overwrite' }, ctx);
  assert.equal(unread.ok, false);
  assert.match(unread.output, /先读后写/);
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'hello world\nsecond world\n');

  const read = await readTool.run({ path: 'a.txt' }, ctx);
  assert.equal(read.ok, true);
  assert.match(read.output, /^1\thello world/m);
  assert.match(read.output, /^2\tsecond world/m);
  assert.equal(ctx.fileState!.size, 1);

  // 读后 write 可以；局部修改用 edit 精确替换
  const edited = await editTool.run({ path: 'a.txt', oldText: 'world', newText: 'guys' }, ctx);
  assert.equal(edited.ok, false);
  assert.match(edited.output, /命中了 2 处/);

  const editedAll = await editTool.run({ path: 'a.txt', oldText: 'world', newText: 'guys', replaceAll: true }, ctx);
  assert.equal(editedAll.ok, true);
  assert.match(editedAll.output, /替换 2 处/);
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'hello guys\nsecond guys\n');

  const missing = await editTool.run({ path: 'a.txt', oldText: 'not-exist', newText: 'x' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /没有找到 oldText/);

  // 片段读取后禁止整文件覆盖
  fs.writeFileSync(path.join(ws, 'b.txt'), '1\n2\n3\n4\n5\n', 'utf8');
  const part = await readTool.run({ path: 'b.txt', limit: 2 }, ctx);
  assert.equal(part.ok, true);
  assert.match(part.output, /共 5 行/);
  const blocked = await writeTool.run({ path: 'b.txt', content: 'x' }, ctx);
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /只读了片段/);

  // 完整读之后被外部改过：要求重新读
  await readTool.run({ path: 'b.txt' }, ctx);
  fs.writeFileSync(path.join(ws, 'b.txt'), '1\n2\n3\n4\n6\nextra\n', 'utf8');
  const stale = await editTool.run({ path: 'b.txt', oldText: '5', newText: 'five' }, ctx);
  assert.equal(stale.ok, false);
  assert.match(stale.output, /被修改过/);

  // 新文件无需先读
  const fresh = await writeTool.run({ path: 'new/c.txt', content: 'new file' }, ctx);
  assert.equal(fresh.ok, true);
  assert.equal(fs.readFileSync(path.join(ws, 'new/c.txt'), 'utf8'), 'new file');

  fs.rmSync(ws, { recursive: true, force: true });
});

test('Worker：未读先写被拒 → fs.read → fs.edit 成功替换（贯穿工具循环）', async () => {
  const dir = tempDir();
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'main.txt'), 'alpha\nbeta\n', 'utf8');
  const requests: ChatRequest[] = [];
  const provider = scripted((req, i) => {
    requests.push(JSON.parse(JSON.stringify(req)) as ChatRequest);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'fs.write', args: { path: 'main.txt', content: 'clobber' } },
      { name: 'fs.read', args: { path: 'main.txt' } },
      { name: 'fs.edit', args: { path: 'main.txt', oldText: 'beta', newText: 'gamma' } },
    ];
    if (i < calls.length) {
      const c = calls[i]!;
      return {
        message: { role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: c.name, arguments: JSON.stringify(c.args) }] },
        usage: { promptTokens: 20, completionTokens: 5 },
        finishReason: 'tool_calls',
      };
    }
    return { message: { role: 'assistant', content: '已读后编辑完成。' }, usage: { promptTokens: 20, completionTokens: 5 }, finishReason: 'stop' };
  });
  const { worker, store } = makeWorker({ dir, provider });
  const task = makeTask(ws, { id: 'task-edit', budget: { maxSteps: 8, maxTokens: 30_000, maxWallMs: 60_000 } });
  store.write('task.created', task);
  await worker.run(store.tasks.get(task.id)!);

  const lastTool = (req: ChatRequest) => [...req.messages].reverse().find((m) => m.role === 'tool')?.content ?? '';
  assert.match(lastTool(requests[1]!), /先读后写/, '未读先写必须被拒并把原因回给模型');
  assert.match(lastTool(requests[2]!), /^1\talpha/m, 'fs.read 返回带行号的全文');
  assert.match(lastTool(requests[3]!), /已编辑 main\.txt/);
  assert.equal(fs.readFileSync(path.join(ws, 'main.txt'), 'utf8'), 'alpha\ngamma\n');
  assert.equal(store.tasks.get(task.id)!.state, 'done');

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 3. 计划模式 + ask.user                                              */
/* ------------------------------------------------------------------ */

test('计划模式：只暴露只读工具、写入被拒、plan.exit 暂停待批、批准后恢复写工具并执行', async () => {
  const dir = tempDir();
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'notes.md'), 'existing content\n', 'utf8');
  const tools = new ToolRegistry()
    .register(readTool)
    .register(writeTool)
    .register(editTool)
    .register(listTool)
    .register(planEnterTool)
    .register(planExitTool)
    .register(askUserTool);

  const seenTools: string[][] = [];
  const sawApproved: boolean[] = [];
  const provider = scripted((req, i) => {
    seenTools.push(req.tools.map((t) => t.name));
    const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool')?.content ?? '';
    sawApproved.push(lastTool.includes('用户已批准你的计划'));
    if (i === 0) {
      // 计划模式里模型硬调写工具：必须被只读闸口拒绝
      return {
        message: { role: 'assistant', content: '', toolCalls: [{ id: 'w-bad', name: 'fs.write', arguments: JSON.stringify({ path: 'plan.txt', content: 'bad' }) }] },
        usage: { promptTokens: 10, completionTokens: 4 },
        finishReason: 'tool_calls',
      };
    }
    if (i === 1) {
      return {
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'plan-exit',
              name: 'plan.exit',
              arguments: JSON.stringify({ plan: '## 目标\n写 plan.txt\n\n## 步骤\n1. 新建 plan.txt 并写入 ok\n\n## 验证\n读取 plan.txt 确认内容' }),
            },
          ],
        },
        usage: { promptTokens: 10, completionTokens: 4 },
        finishReason: 'tool_calls',
      };
    }
    if (i === 2) {
      return {
        message: { role: 'assistant', content: '', toolCalls: [{ id: 'w-ok', name: 'fs.write', arguments: JSON.stringify({ path: 'plan.txt', content: 'ok' }) }] },
        usage: { promptTokens: 10, completionTokens: 4 },
        finishReason: 'tool_calls',
      };
    }
    return { message: { role: 'assistant', content: '按批准的计划完成。' }, usage: { promptTokens: 10, completionTokens: 4 }, finishReason: 'stop' };
  });

  const { worker, store } = makeWorker({ dir, provider, tools });
  const task = makeTask(ws, {
    id: 'task-plan',
    planMode: true,
    plan: { state: 'exploring', updatedAt: Date.now() },
    budget: { maxSteps: 10, maxTokens: 30_000, maxWallMs: 60_000 },
  });
  store.write('task.created', task);
  const running = worker.run(store.tasks.get(task.id)!);

  await waitFor(() => store.pendingApprovals().some((a) => a.taskId === task.id && a.action.tool === 'plan.exit'));
  const approval = store.pendingApprovals().find((a) => a.taskId === task.id)!;
  assert.equal(store.tasks.get(task.id)!.state, 'waiting_approval');
  assert.match(String(approval.action.args.plan), /## 目标/);
  assert.equal(fs.existsSync(path.join(ws, 'plan.txt')), false, '计划未批准前不能落盘');
  worker.resolveApproval(approval.id, true, 'tester', '');
  await running;

  // 计划模式下工具列表里没有写工具 / shell，但含 plan.exit 与 ask.user
  assert.equal(seenTools[0]!.includes('fs.write'), false);
  assert.equal(seenTools[0]!.includes('plan.exit'), true);
  assert.equal(seenTools[0]!.includes('ask.user'), true);
  assert.equal(seenTools[1]!.includes('fs.write'), false, '被拒写之后仍保持只读工具集');
  assert.equal(seenTools[2]!.includes('fs.write'), true, '批准后恢复完整工具集');
  assert.equal(sawApproved[2], true, '批准结果作为 tool 结果回给模型');

  const trace = store.traceOf(task.id);
  assert.ok(trace.some((t) => t.kind === 'system' && t.title === '实施计划'));
  assert.ok(trace.some((t) => t.kind === 'system' && t.title === '计划已批准'));
  assert.equal(store.tasks.get(task.id)!.state, 'done');
  assert.equal(store.tasks.get(task.id)!.planMode, false);
  assert.equal(store.tasks.get(task.id)!.plan?.state, 'approved');
  assert.equal(fs.readFileSync(path.join(ws, 'plan.txt'), 'utf8'), 'ok');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('计划模式 + /plan 端到端：驳回带反馈改计划，再次批准后继续执行并落盘', async () => {
  const dir = tempDir();
  const orch = build(dir);
  orch.start();

  const res = await orch.executeBuiltin('/plan 写一份说明', { channel: 'http' });
  assert.equal(res.handled, true);
  assert.equal(res.tasks?.length, 1);
  const taskId = res.tasks![0]!.id;
  assert.equal(orch.store.tasks.get(taskId)!.planMode, true);

  await waitFor(() => orch.store.pendingApprovals().some((a) => a.taskId === taskId && a.action.tool === 'plan.exit'));
  const first = orch.store.pendingApprovals().find((a) => a.taskId === taskId)!;
  assert.match(String(first.action.args.plan), /## 步骤/);
  orch.reject(first.id, 'user', '请加一条验证步骤');

  await waitFor(() => {
    const list = orch.store.pendingApprovals().filter((a) => a.taskId === taskId && a.action.tool === 'plan.exit');
    return list.length > 0 && list[0]!.id !== first.id;
  });
  const second = orch.store.pendingApprovals().find((a) => a.taskId === taskId && a.id !== first.id)!;
  assert.match(String(second.action.args.plan), /已根据你的意见调整/);
  orch.approve(second.id, 'user', '');

  await waitFor(() => settled(orch, taskId));
  const done = orch.store.tasks.get(taskId)!;
  assert.equal(done.state, 'done');
  assert.equal(done.plan?.state, 'approved');
  const doneWs = orch.store.conversations.get(done.conversationId!)!.workspace;
  assert.ok(fs.existsSync(path.join(doneWs, 'GUYS_NOTES.md')));
  assert.ok(orch.store.traceOf(taskId).some((t) => t.kind === 'approval.resolved' && t.title.includes('批准计划')));

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ask.user：暂停等待回答，把用户选择/补充回答回给模型；跳过时不反复追问', async () => {
  const dir = tempDir();
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const tools = new ToolRegistry().register(readTool).register(askUserTool);
  const questions = [
    {
      header: '配色',
      question: '主色调用哪个？',
      options: [
        { label: '陶土橙', description: '暖色，和现有界面一致' },
        { label: '深海蓝', description: '冷静' },
      ],
    },
  ];
  const provider = scripted((req, i) => {
    if (i === 0) {
      return {
        message: { role: 'assistant', content: '', toolCalls: [{ id: 'ask-1', name: 'ask.user', arguments: JSON.stringify({ questions }) }] },
        usage: { promptTokens: 10, completionTokens: 4 },
        finishReason: 'tool_calls',
      };
    }
    const last = [...req.messages].reverse().find((m) => m.role === 'tool')?.content ?? '';
    assert.match(last, /用户的回答/);
    assert.match(last, /陶土橙/);
    assert.match(last, /再加一点留白/);
    return { message: { role: 'assistant', content: `收到：${last.includes('陶土橙') ? '陶土橙' : '未知'}` }, usage: { promptTokens: 10, completionTokens: 4 }, finishReason: 'stop' };
  });
  const { worker, store } = makeWorker({ dir, provider, tools });
  const task = makeTask(ws, { id: 'task-ask', budget: { maxSteps: 6, maxTokens: 30_000, maxWallMs: 60_000 } });
  store.write('task.created', task);
  const running = worker.run(store.tasks.get(task.id)!);

  await waitFor(() => store.pendingApprovals().some((a) => a.taskId === task.id && a.action.tool === 'ask.user'));
  const approval = store.pendingApprovals().find((a) => a.action.tool === 'ask.user')!;
  const storedQs = approval.action.args.questions as Array<{ question: string; options: Array<{ label: string }> }>;
  assert.equal(storedQs[0]!.question, '主色调用哪个？');
  assert.deepEqual(storedQs[0]!.options.map((o) => o.label), ['陶土橙', '深海蓝']);
  worker.resolveApproval(approval.id, true, 'tester', '1. 主色调用哪个？\n回答：陶土橙；再加一点留白');
  await running;

  const done = store.tasks.get(task.id)!;
  assert.equal(done.state, 'done');
  assert.match(done.result?.digest ?? '', /陶土橙/);
  assert.ok(store.traceOf(task.id).some((t) => t.kind === 'approval.resolved' && t.title === '已回答'));

  // 跳过：工具层返回“不要反复追问”，不抛错
  const skipped = await askUserTool.run(
    { questions },
    toolCtx(ws, { askUser: async () => ({ answered: false, text: '' }) }),
  );
  assert.equal(skipped.ok, true);
  assert.match(skipped.output, /跳过了这个问题/);

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 4. 分层上下文压缩                                                    */
/* ------------------------------------------------------------------ */

test('microcompact 只折叠较早的长工具输出；模型摘要压缩保留 system 并生成摘要消息', async () => {
  const msgs: ChatMessage[] = [{ role: 'system', content: 'SYS' }, { role: 'user', content: '开始' }];
  for (let i = 0; i < 12; i++) {
    msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'fs.read', arguments: '{}' }] });
    msgs.push({ role: 'tool', toolCallId: `c${i}`, name: 'fs.read', content: `${i}:` + 'x'.repeat(3000) });
  }
  const micro = microcompactMessages(msgs, { keepRecent: 4, maxChars: 800 });
  assert.ok(micro.changed >= 8, '较早的长工具输出应被折叠');
  assert.ok(micro.savedChars > 20_000);
  assert.match(micro.messages[3]!.content!, /较早的工具输出已压缩/);
  const lastTool = micro.messages[micro.messages.length - 1]!;
  assert.equal(lastTool.content!.startsWith('11:'), true, '最近工具输出保持原样');
  assert.equal(msgs[3]!.content!.length > 3000, true, '不修改原数组里的消息');

  const summaryProvider = scripted((req) => {
    assert.equal(req.tools.length, 0, '摘要调用不应带工具');
    assert.match(req.messages[1]!.content!, /工作记录/);
    return { message: { role: 'assistant', content: '## 摘要\n- 已完成 A\n- 下一步 B' }, usage: { promptTokens: 100, completionTokens: 20 }, finishReason: 'stop' };
  });
  const compacted = await compactMessagesWithModel(summaryProvider, micro.messages, { instruction: '保留文件名' });
  assert.equal(compacted.ok, true);
  assert.equal(compacted.messages?.length, 2);
  assert.equal(compacted.messages![0]!.role, 'system');
  assert.match(compacted.messages![1]!.content!, /压缩摘要/);
  assert.match(compacted.messages![1]!.content!, /已完成 A/);
  assert.ok(estimateMessageTokens(compacted.messages!) < estimateMessageTokens(micro.messages));
});

test('Worker 自动压缩：接近窗口阈值时调用模型摘要，压完继续完成任务并计入 compactions', async () => {
  const dir = tempDir();
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  // 55k 单行文件 → 每次 fs.read 截断到 20k 字符（约 7.7k tokens）；三次足够越过 16k 窗口的 78%
  fs.writeFileSync(path.join(ws, 'big.txt'), 'A'.repeat(55_000), 'utf8');
  const requests: ChatRequest[] = [];
  let summaryCalls = 0;
  const provider = scripted((req, i) => {
    requests.push(JSON.parse(JSON.stringify(req)) as ChatRequest);
    if (req.tools.length === 0) {
      summaryCalls += 1;
      assert.match(req.messages[0]!.content!, /压缩/);
      return { message: { role: 'assistant', content: '## 摘要\n用户要验证自动压缩；已读取 big.txt 三次；下一步直接汇报。' }, usage: { promptTokens: 300, completionTokens: 40 }, finishReason: 'stop' };
    }
    if (i < 3) {
      return {
        message: { role: 'assistant', content: '', toolCalls: [{ id: `r${i}`, name: 'fs.read', arguments: JSON.stringify({ path: 'big.txt' }) }] },
        usage: { promptTokens: 4000, completionTokens: 10 },
        finishReason: 'tool_calls',
      };
    }
    const hasSummary = req.messages.some((m) => m.role === 'user' && m.content.includes('压缩摘要'));
    assert.equal(hasSummary, true, '压缩后的下一次主调用应带上摘要消息');
    return { message: { role: 'assistant', content: '自动压缩后完成。' }, usage: { promptTokens: 500, completionTokens: 10 }, finishReason: 'stop' };
  });
  const { worker, store } = makeWorker({ dir, provider });
  const task = makeTask(ws, { id: 'task-compact', budget: { maxSteps: 10, maxTokens: 16_000, maxWallMs: 60_000 } });
  store.write('task.created', task);
  await worker.run(store.tasks.get(task.id)!);

  assert.equal(summaryCalls, 1, '应只做一次模型摘要压缩');
  const done = store.tasks.get(task.id)!;
  assert.equal(done.state, 'done');
  assert.equal(done.usage.compactions, 1);
  const trace = store.traceOf(task.id);
  assert.ok(trace.some((t) => t.kind === 'system' && t.title === '上下文压缩' && /模型摘要压缩到约/.test(t.body)));
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 5. 内置命令：help / compact / context / memory / permissions / rewind */
/* ------------------------------------------------------------------ */

test('内置命令：/help /context /permissions /memory 不创建任务，直接返回结果', async () => {
  const dir = tempDir();
  const orch = build(dir);
  orch.start();

  const help = await orch.executeBuiltin('/help');
  assert.equal(help.handled, true);
  assert.match(help.notice ?? '', /\/plan/);
  assert.match(help.notice ?? '', /\/compact/);
  assert.match(help.notice ?? '', /\/rewind/);

  const [t1] = await orch.submit('写一份项目说明', { channel: 'http' });
  await waitFor(() => settled(orch, t1.id));
  const conv = orch.store.conversations.get(t1.conversationId!)!;

  const ctx = await orch.executeBuiltin('/context', { meta: { conversationId: conv.id } });
  assert.match(ctx.notice ?? '', /上下文窗口/);
  assert.match(ctx.notice ?? '', /轮次：1 轮/);

  const mem = await orch.executeBuiltin('/memory 项目统一用 pnpm', { meta: { conversationId: conv.id } });
  assert.equal(mem.handled, true);
  const memFile = path.join(conv.workspace, 'GUYS.md');
  assert.equal(fs.existsSync(memFile), true);
  assert.match(fs.readFileSync(memFile, 'utf8'), /项目统一用 pnpm/);
  // 下一轮系统提示应读到刚写入的项目记忆
  assert.match(projectInstructions(conv.workspace), /项目统一用 pnpm/);

  const oldHome = process.env.HOME;
  process.env.HOME = path.join(dir, 'home');
  try {
    const u = await orch.executeBuiltin('/memory --user 回答保持简洁');
    assert.match(u.notice ?? '', /用户级记忆/);
    assert.match(fs.readFileSync(path.join(process.env.HOME, '.guys', 'GUYS.md'), 'utf8'), /回答保持简洁/);
  } finally {
    process.env.HOME = oldHome;
  }

  const add = await orch.executeBuiltin('/permissions allow shell.run(npm test *)');
  assert.match(add.notice ?? '', /已添加规则/);
  assert.ok(orch.permissions.userRules().allow.includes('shell.run(npm test *)'));
  const list = await orch.executeBuiltin('/permissions');
  assert.match(list.notice ?? '', /shell\.run\(npm test \*\)/);
  const del = await orch.executeBuiltin('/permissions remove allow shell.run(npm test *)');
  assert.match(del.notice ?? '', /已删除规则/);
  assert.equal(orch.permissions.userRules().allow.includes('shell.run(npm test *)'), false);

  assert.equal(orch.store.listTasks().length, 1, '内置命令不应创建额外任务');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('/compact：生成会话滚动摘要，后续轮次只带摘要与新对话', async () => {
  const dir = tempDir();
  const orch = build(dir);
  orch.start();
  const [t1] = await orch.submit('第一轮：写一份项目说明', { channel: 'http' });
  await waitFor(() => settled(orch, t1.id));
  const convId = t1.conversationId!;
  const [t2] = await orch.submit('第二轮：再补一段结论', { channel: 'http', meta: { conversationId: convId } });
  await waitFor(() => settled(orch, t2.id));
  assert.match(t2.history ?? '', /第一轮：写一份项目说明/);

  const compacted = await orch.executeBuiltin('/compact 保留未完成事项', { meta: { conversationId: convId } });
  assert.equal(compacted.handled, true);
  assert.match(compacted.notice ?? '', /压成/);
  const conv = orch.store.conversations.get(convId)!;
  assert.ok(conv.summary && conv.summary.includes('摘要（mock）'));
  assert.equal(conv.summaryThrough, 2);
  const history = orch.conversationHistory(conv, 8000);
  assert.match(history, /此前会话摘要（系统压缩，覆盖前 2 轮）/);
  assert.equal(history.includes('第一轮：写一份项目说明'), false, '摘要覆盖的旧轮次不再原文注入');

  const again = await orch.executeBuiltin('/compact', { meta: { conversationId: convId } });
  assert.match(again.notice ?? '', /没有新的对话需要压缩/);

  // 摘要之后的新轮次仍然追加在摘要之后：第三轮本身的历史里只有摘要，第四轮能同时看到摘要与第三轮
  const [t3] = await orch.submit('第三轮：继续', { channel: 'http', meta: { conversationId: convId } });
  assert.match(t3.history ?? '', /此前会话摘要/);
  assert.equal((t3.history ?? '').includes('第一轮：写一份项目说明'), false);
  await waitFor(() => settled(orch, t3.id));
  const [t4] = await orch.submit('第四轮：收尾', { channel: 'http', meta: { conversationId: convId } });
  assert.match(t4.history ?? '', /此前会话摘要/);
  assert.match(t4.history ?? '', /第三轮：继续/);
  assert.equal((t4.history ?? '').includes('第一轮：写一份项目说明'), false);
  await waitFor(() => settled(orch, t4.id));

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('/rewind：恢复工作区快照并截断对话；可回退到第 N 轮或会话开始前', async () => {
  const dir = tempDir();
  const orch = build(dir);
  orch.start();

  const [t1] = await orch.submit('第一轮目标', { channel: 'http' });
  await waitFor(() => settled(orch, t1.id));
  const convId = t1.conversationId!;
  const conv1 = orch.store.conversations.get(convId)!;
  const ws = conv1.workspace;
  assert.ok(orch.store.tasks.get(t1.id)!.snapshot?.sha, '每轮结束应记录快照');
  assert.match(fs.readFileSync(path.join(ws, 'GUYS_NOTES.md'), 'utf8'), /第一轮目标/);

  const [t2] = await orch.submit('第二轮目标', { channel: 'http', meta: { conversationId: convId } });
  await waitFor(() => settled(orch, t2.id));
  assert.match(fs.readFileSync(path.join(ws, 'GUYS_NOTES.md'), 'utf8'), /第二轮目标/);

  const list = await orch.executeBuiltin('/rewind', { meta: { conversationId: convId } });
  assert.match(list.notice ?? '', /\/rewind 1/);
  assert.match(list.notice ?? '', /\/rewind 0/);

  const r1 = await orch.executeBuiltin('/rewind 1', { meta: { conversationId: convId } });
  assert.match(r1.notice ?? '', /已回退到第 1 轮结束/);
  assert.equal(orch.store.conversations.get(convId)!.turns.length, 1);
  assert.match(fs.readFileSync(path.join(ws, 'GUYS_NOTES.md'), 'utf8'), /第一轮目标/);
  assert.equal(fs.readFileSync(path.join(ws, 'GUYS_NOTES.md'), 'utf8').includes('第二轮目标'), false);

  // 非法轮次给出范围提示
  const bad = await orch.executeBuiltin('/rewind 9', { meta: { conversationId: convId } });
  assert.match(bad.notice ?? '', /轮次必须是/);

  const r0 = await orch.executeBuiltin('/rewind 0', { meta: { conversationId: convId } });
  assert.match(r0.notice ?? '', /已回退到第 0 轮之前/);
  assert.equal(orch.store.conversations.get(convId)!.turns.length, 0);
  assert.equal(fs.existsSync(path.join(ws, 'GUYS_NOTES.md')), false, '回到开始前应恢复初始快照（无产出文件）');
  assert.equal(fs.existsSync(path.join(ws, 'GUYS_TASK.md')), true, '初始文件仍需保留');

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 6. 生命周期钩子 / 项目指令 / 环境 / 探索子代理                        */
/* ------------------------------------------------------------------ */

test('Hooks 扩展：userPromptSubmit / sessionStart / preCompact / stop 可运行且输出进上下文或轨迹', async () => {
  const dir = tempDir();
  const dataDir = path.join(dir, '.guys');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'hooks.json'),
    JSON.stringify({
      userPromptSubmit: [{ command: "printf '钩子补充：回答里必须带 OK'" }],
      sessionStart: [{ command: "printf 'session-start-ok'" }],
      preCompact: [{ command: "printf '保留文件清单'" }],
      stop: [{ command: "printf 'stop-hook-ok'" }],
    }),
    'utf8',
  );
  const hooks = new HookRunner(dataDir);
  assert.match(hooks.userPromptSubmit('hi', dir).output, /钩子补充/);
  assert.equal(hooks.userPromptSubmit('hi', dir).blocked, false);
  assert.match(hooks.preCompact('summary', dir).output, /保留文件清单/);
  assert.match(hooks.stop('done', dir).output, /stop-hook-ok/);
  assert.ok(hooks.snapshot().userPromptSubmit?.length === 1 && hooks.snapshot().preCompact?.length === 1);

  // 阻止型钩子：退出码 2 → blocked
  const blockDir = path.join(dir, 'block');
  fs.mkdirSync(blockDir, { recursive: true });
  fs.writeFileSync(path.join(blockDir, 'hooks.json'), JSON.stringify({ userPromptSubmit: [{ command: "printf '禁止' >&2; exit 2" }] }), 'utf8');
  const blocked = new HookRunner(blockDir).userPromptSubmit('hi', blockDir);
  assert.equal(blocked.blocked, true);
  assert.match(blocked.reason, /禁止/);

  // Worker 集成：sessionStart + userPromptSubmit 输出进入模型请求；stop 输出进轨迹
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const seen: ChatRequest[] = [];
  const provider = scripted((req) => {
    seen.push(JSON.parse(JSON.stringify(req)) as ChatRequest);
    return { message: { role: 'assistant', content: '完成 OK' }, usage: { promptTokens: 10, completionTokens: 3 }, finishReason: 'stop' };
  });
  const { worker, store } = makeWorker({ dir: path.join(dir, 'worker'), provider, hooks });
  const task = makeTask(ws, { id: 'task-hook' });
  store.write('task.created', task);
  await worker.run(store.tasks.get(task.id)!);
  const promptText = seen[0]!.messages.map((m) => m.content).join('\n');
  assert.match(promptText, /钩子补充：回答里必须带 OK/);
  assert.match(promptText, /session-start-ok/);
  assert.ok(store.traceOf(task.id).some((t) => t.kind === 'system' && t.body.includes('stop-hook-ok')));

  // 阻止型钩子让任务失败并带原因
  const blockedWorker = makeWorker({ dir: path.join(dir, 'worker2'), provider, hooks: new HookRunner(blockDir) });
  const task2 = makeTask(ws, { id: 'task-hook-block' });
  blockedWorker.store.write('task.created', task2);
  await blockedWorker.worker.run(blockedWorker.store.tasks.get(task2.id)!);
  const failed = blockedWorker.store.tasks.get(task2.id)!;
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /用户提示词钩子阻止/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('系统提示：环境快照、多级项目指令、记忆注入与计划模式段落；explore 子代理硬只读', () => {
  const root = tempDir();
  const parent = path.join(root, 'parent');
  const child = path.join(parent, 'child');
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(parent, 'GUYS.md'), 'PARENT_RULE', 'utf8');
  fs.writeFileSync(path.join(child, 'AGENTS.md'), 'CHILD_RULE', 'utf8');
  const instructions = projectInstructions(child);
  assert.match(instructions, /PARENT_RULE/);
  assert.match(instructions, /CHILD_RULE/);
  assert.ok(instructions.indexOf('PARENT_RULE') < instructions.indexOf('CHILD_RULE'), '越靠近工作区的指令优先级越高（写在后面）');

  const env = environmentSnapshot(child);
  assert.match(env, /工作目录/);
  assert.match(env, /平台：/);
  assert.match(env, /日期：\d{4}-\d{2}-\d{2}/);

  const task = makeTask(child);
  const planPrompt = workerSystemPrompt(task, child, { planMode: true, memory: '- 用户偏好：先给结论' });
  assert.match(planPrompt, /当前处于计划模式/);
  assert.match(planPrompt, /plan\.exit/);
  assert.match(planPrompt, /用户偏好：先给结论/);
  assert.match(planPrompt, /PARENT_RULE/);
  assert.match(planPrompt, /CHILD_RULE/);
  assert.match(planPrompt, /先读后写/);
  const normalPrompt = workerSystemPrompt(task, child, {});
  assert.doesNotMatch(normalPrompt, /当前处于计划模式/);
  assert.match(normalPrompt, /计划模式入口/);

  const reg = new ToolRegistry()
    .register({ risk: 'low', schema: { name: 'fs.read', description: '', parameters: { type: 'object', properties: {} } }, run: async () => ({ ok: true, output: '' }) })
    .register({ risk: 'low', schema: { name: 'fs.write', description: '', parameters: { type: 'object', properties: {} } }, run: async () => ({ ok: true, output: '' }) })
    .register({ risk: 'low', schema: { name: 'shell.run', description: '', parameters: { type: 'object', properties: {} } }, run: async () => ({ ok: true, output: '' }) });
  const ro = pickSubagentTools(reg, ['fs.write', 'shell.run', 'fs.read'], 'workspace-write', { readOnlyOnly: true });
  assert.deepEqual(ro.tools.map((t) => t.schema.name), ['fs.read']);
  assert.deepEqual(ro.ignored.sort(), ['fs.write', 'shell.run']);
  const prompt = subagentSystemPrompt(child, 'read-only', '主任务：读代码', 'explore');
  assert.match(prompt, /探索型子 Agent/);
  assert.match(prompt, /只读/);
  assert.match(prompt, /read-only/);

  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 7. HTTP：命令、权限接口、记住此选择                                   */
/* ------------------------------------------------------------------ */

test('HTTP API：/api/commands 暴露内置命令；/api/permissions 增删；/api/tasks 直接执行内置命令', async () => {
  const dir = tempDir();
  const orch = build(dir);
  orch.start();
  const token = 'v20-test-token';
  const app = createApp(orch, token);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, url: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-guys-token': token },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.ok, true, `${method} ${url} 应返回 200`);
    return res.json();
  };

  const cmds = await call('GET', '/api/commands');
  const names = cmds.commands.map((c: { name: string }) => c.name);
  for (const b of BUILTIN_COMMANDS) assert.ok(names.includes(b.name));
  assert.equal(cmds.commands.find((c: { name: string }) => c.name === 'plan').source, 'builtin');

  const help = await call('POST', '/api/tasks', { text: '/help', channel: 'http' });
  assert.equal(help.handled, true);
  assert.equal(help.tasks, undefined);
  assert.match(help.notice, /\/compact/);

  const added = await call('POST', '/api/permissions', { behavior: 'allow', rule: 'fs.read(docs/**)' });
  assert.equal(added.ok, true);
  const got = await call('GET', '/api/permissions');
  assert.ok(got.rules.some((r: { rule: string; behavior: string }) => r.rule === 'fs.read(docs/**)' && r.behavior === 'allow'));
  const removed = await call('DELETE', '/api/permissions', { behavior: 'allow', rule: 'fs.read(docs/**)' });
  assert.equal(removed.ok, true);

  // 审批接口：remember=true 时自动持久化一条克制的 allow 规则
  orch.policy.mode = 'supervised';
  orch.config.autonomy = 'supervised';
  const submitted = await call('POST', '/api/tasks', { text: '写一份说明', channel: 'http' });
  const taskId = submitted.tasks[0].id as string;
  await waitFor(() => orch.store.pendingApprovals().some((a) => a.taskId === taskId));
  const approval = orch.store.pendingApprovals().find((a) => a.taskId === taskId)!;
  const decided = await call('POST', `/api/approvals/${approval.id}`, { action: 'approve', remember: true });
  assert.equal(decided.ok, true);
  assert.equal(decided.remembered, 'fs.write(GUYS_NOTES.md)');
  assert.ok(orch.permissions.userRules().allow.includes('fs.write(GUYS_NOTES.md)'));
  await waitFor(() => settled(orch, taskId));
  assert.equal(orch.store.tasks.get(taskId)!.state, 'done');

  await new Promise<void>((resolve) => server.close(() => resolve()));
  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
