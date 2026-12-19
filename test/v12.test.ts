import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FsGuard, fsProfileFromEnv, isProtectedMetadata } from '../src/kernel/fsguard.js';
import { parsePatch, seekSequence, applyPatchInMemory, PatchError } from '../src/kernel/patch.js';
import { ExecPolicyStore, evaluateCommand, tokenizeCommand, sanitizeRules } from '../src/kernel/execpolicy.js';
import { Policy } from '../src/agent/policy.js';
import { runSubagent, pickSubagentTools, subagentSystemPrompt } from '../src/agent/subagent.js';
import { createDelegateTool } from '../src/tools/subagent.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { patchTool } from '../src/tools/patch.js';
import { Sandbox } from '../src/runtime/sandbox.js';
import { Orchestrator } from '../src/orchestrator.js';
import type { ChatMessage, ChatResponse, ModelProvider, Tool, ToolContext, Task } from '../src/types.js';

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `guys-v12-${tag}-`));
}

function ctxFor(workspace: string, fsProfile?: ToolContext['fsProfile']): ToolContext {
  return {
    task: { id: 't1', title: 't', goal: 'g' } as unknown as Task,
    workspace,
    signal: new AbortController().signal,
    fsProfile,
    report: () => undefined,
  };
}

/* ---------------------------------------------------------------- */
/* 1. 文件读写沙箱 FsGuard                                            */
/* ---------------------------------------------------------------- */

test('FsGuard：工作区内可读写，工作区外与 .git 拒绝', () => {
  const ws = tempDir('fs');
  const outside = tempDir('out');
  fs.mkdirSync(path.join(ws, '.git'));
  fs.writeFileSync(path.join(ws, '.git', 'config'), 'x');
  const g = new FsGuard({ workspace: ws, profile: 'workspace-write' });
  assert.equal(g.check('a.txt', 'read').allowed, true);
  assert.equal(g.check('a.txt', 'write').allowed, true);
  assert.equal(g.check(path.join(outside, 'x.txt'), 'read').allowed, false);
  assert.equal(g.check(path.join(outside, 'x.txt'), 'write').allowed, false);
  assert.equal(g.check('.git/config', 'read').allowed, true);
  assert.equal(g.check('.git/config', 'write').allowed, false);
  assert.equal(g.check('.git/hooks/pre-commit', 'write').allowed, false);
  assert.equal(isProtectedMetadata(path.join(ws, '.git', 'HEAD')), true);
});

test('FsGuard：read-only 拒写、full 放开、指向区外的 symlink 拒绝', () => {
  const ws = tempDir('fs2');
  const outside = tempDir('out2');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(ws, 'link.txt'));
  const ro = new FsGuard({ workspace: ws, profile: 'read-only' });
  assert.equal(ro.check('a.txt', 'write').allowed, false);
  assert.equal(ro.check('a.txt', 'read').allowed, true);
  const ww = new FsGuard({ workspace: ws, profile: 'workspace-write' });
  assert.equal(ww.check('link.txt', 'read').allowed, false);
  assert.equal(ww.check('link.txt', 'write').allowed, false);
  const full = new FsGuard({ workspace: ws, profile: 'full' });
  assert.equal(full.check(path.join(outside, 'x.txt'), 'write').allowed, true);
  assert.equal(ww.check('../' + path.basename(outside) + '/x.txt', 'write').allowed, false);
  assert.equal(fsProfileFromEnv(undefined), 'workspace-write');
  assert.equal(fsProfileFromEnv('read-only'), 'read-only');
  assert.equal(fsProfileFromEnv('junk'), 'workspace-write');
});

/* ---------------------------------------------------------------- */
/* 2. 补丁（Codex apply_patch 移植）                                   */
/* ---------------------------------------------------------------- */

test('patch：Update File 按上下文替换并支持 @@ 定位与多块', () => {
  const original = ['line1', 'line2', 'foo', 'bar', 'line5', 'line6', 'baz', 'end'].join('\n') + '\n';
  const patch = [
    '*** Begin Patch',
    '*** Update File: demo.txt',
    '@@ foo',
    '-bar',
    '+BAR',
    '@@',
    ' line6',
    '-baz',
    '+BAZ!',
    '*** End Patch',
  ].join('\n');
  const hunks = parsePatch(patch);
  assert.equal(hunks.length, 1);
  const res = applyPatchInMemory(hunks, () => original);
  assert.equal(res.files.get('demo.txt'), ['line1', 'line2', 'foo', 'BAR', 'line5', 'line6', 'BAZ!', 'end'].join('\n') + '\n');
});

test('patch：seekSequence 四级宽松匹配（精确→去行尾空白→trim→标点归一化）', () => {
  const lines = ['hello', 'world   ', '  tail  '];
  assert.equal(seekSequence(lines, ['world'], 0, false), 1); // 忽略行尾空白
  assert.equal(seekSequence(lines, ['tail'], 0, false), 2); // 两端 trim
  const p = seekSequence(['it’s fine'], ["it's fine"], 0, false);
  assert.equal(p, 0); // Unicode 标点归一化
});

test('patch：Add / Delete / Move 与错误（Add 已存在、上下文找不到）', () => {
  const files = new Map<string, string>([['old.txt', 'a\n'], ['exists.txt', 'x\n']]);
  const read = (p: string) => files.get(p) ?? null;
  const add = parsePatch(['*** Begin Patch', '*** Add File: new/dir/b.txt', '+hi', '+there', '*** End Patch'].join('\n'));
  const r1 = applyPatchInMemory(add, read);
  assert.equal(r1.files.get('new/dir/b.txt'), 'hi\nthere\n');

  const dup = parsePatch(['*** Begin Patch', '*** Add File: exists.txt', '+x', '*** End Patch'].join('\n'));
  assert.throws(() => applyPatchInMemory(dup, read), /已存在/);

  const mv = parsePatch(['*** Begin Patch', '*** Update File: old.txt', '*** Move to: renamed.txt', '@@', '-a', '+b', '*** End Patch'].join('\n'));
  const r2 = applyPatchInMemory(mv, read);
  assert.equal(r2.files.get('renamed.txt'), 'b\n');
  assert.equal(r2.files.has('old.txt'), false);

  const bad = parsePatch(['*** Begin Patch', '*** Update File: old.txt', '@@', '-nope', '+x', '*** End Patch'].join('\n'));
  assert.throws(() => applyPatchInMemory(bad, read), PatchError);
});

test('patch 工具：工作区打补丁落盘，read-only 与 .git 被拒', async () => {
  const ws = tempDir('patch');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'one\ntwo\nthree\n');
  fs.mkdirSync(path.join(ws, '.git'));
  fs.writeFileSync(path.join(ws, '.git', 'config'), 'orig\n');
  const body = ['*** Begin Patch', '*** Update File: a.txt', '@@', ' one', '-two', '+TWO', ' three', '*** End Patch'].join('\n');
  const ok = await patchTool.run({ patch: body }, ctxFor(ws, 'workspace-write'));
  assert.equal(ok.ok, true, ok.output);
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');

  const ro = await patchTool.run({ patch: body }, ctxFor(ws, 'read-only'));
  assert.equal(ro.ok, false);
  assert.match(ro.output, /read-only|只读/);

  const gitPatch = ['*** Begin Patch', '*** Update File: .git/config', '@@', '-orig', '+hacked', '*** End Patch'].join('\n');
  const git = await patchTool.run({ patch: gitPatch }, ctxFor(ws, 'workspace-write'));
  assert.equal(git.ok, false);
  assert.equal(fs.readFileSync(path.join(ws, '.git', 'config'), 'utf8'), 'orig\n');
});

/* ---------------------------------------------------------------- */
/* 3. 命令策略 execpolicy                                             */
/* ---------------------------------------------------------------- */

test('execpolicy：分段匹配、环境变量前缀、绝对路径、嵌套 sh -c', () => {
  const rules = sanitizeRules([
    { prefix: ['npm', 'publish'], decision: 'forbid', justification: '发布走 CI' },
    { prefix: ['rm'], decision: 'forbid' },
    { prefix: ['git', 'push', 'origin', 'release'], decision: 'allow' },
    { prefix: ['bad'] },
  ]);
  assert.equal(rules.length, 3);
  assert.equal(evaluateCommand('npm publish --tag beta', rules).decision, 'forbid');
  assert.equal(evaluateCommand('echo hi && /usr/bin/npm publish', rules).decision, 'forbid');
  assert.equal(evaluateCommand('FOO=1 rm -rf build', rules).decision, 'forbid');
  assert.equal(evaluateCommand('bash -c "rm -rf build"', rules).decision, 'forbid');
  assert.equal(evaluateCommand('echo "rm -rf"', rules).decision, 'none');
  assert.equal(evaluateCommand('git push origin release', rules).decision, 'allow');
  // 更长前缀更具体
  assert.equal(evaluateCommand('git push origin release && rm x', rules).decision, 'forbid');
  assert.equal(tokenizeCommand('a; b && c || d | e').length, 5);
});

test('execpolicy：store 持久化 + Policy forbid 在 yolo 模式也拒', () => {
  const dir = tempDir('ep');
  const store = new ExecPolicyStore(dir);
  assert.equal(store.rules().length, 0);
  store.save([{ prefix: ['terraform', 'destroy'], decision: 'forbid', justification: '生产库' }]);
  const again = new ExecPolicyStore(dir);
  assert.equal(again.rules().length, 1);
  assert.equal(again.evaluate('terraform destroy -auto-approve').decision, 'forbid');

  const p = new Policy('yolo', again);
  const denied = p.decide({ tool: 'shell.run', args: { command: 'terraform destroy -auto-approve' } });
  assert.equal(denied.verdict, 'deny');
  assert.match(denied.reason, /命令策略禁止/);
  const ok = p.decide({ tool: 'shell.run', args: { command: 'echo hi' } });
  assert.equal(ok.verdict, 'allow');
});

test('Policy：fs.patch 命中敏感文件升到 critical（autonomous 要审批）', () => {
  const p = new Policy('autonomous');
  const sensitive = ['*** Begin Patch', '*** Update File: config/.env', '@@', '-A=1', '+A=2', '*** End Patch'].join('\n');
  const d = p.decide({ tool: 'fs.patch', args: { patch: sensitive }, session: 's1' });
  assert.equal(d.verdict, 'ask');
  assert.equal(d.risk, 'critical');
});

/* ---------------------------------------------------------------- */
/* 4. 子 Agent：工具白名单、运行循环与用量                              */
/* ---------------------------------------------------------------- */

function fakeProvider(script: ChatResponse[]): ModelProvider & { calls: number } {
  const p: ModelProvider & { calls: number } = {
    name: 'mock',
    model: 'sub-model',
    calls: 0,
    async chat(): Promise<ChatResponse> {
      const next = script[p.calls];
      p.calls += 1;
      if (!next) throw new Error('script 用完了');
      return next;
    },
  };
  return p;
}

function echoTool(name: string): Tool {
  return {
    risk: 'low',
    schema: { name, description: name, parameters: { type: 'object', properties: {} } },
    async run(args) {
      return { ok: true, output: `echo:${JSON.stringify(args)}` };
    },
  };
}

test('子 Agent：独立上下文跑完，工具产物回填，用量累加，禁止递归 delegate', async () => {
  const reg = new ToolRegistry();
  reg.register(echoTool('fs.read')).register(echoTool('fs.write')).register(echoTool('shell.run')).register(echoTool('agent.delegate'));
  const ro = pickSubagentTools(reg, undefined, 'read-only');
  assert.deepEqual(ro.tools.map((t) => t.schema.name), ['fs.read']);
  const rw = pickSubagentTools(reg, undefined, 'workspace-write');
  assert.deepEqual(rw.tools.map((t) => t.schema.name).sort(), ['fs.read', 'fs.write']);
  const explicit = pickSubagentTools(reg, ['shell.run', 'agent.delegate', 'nope'], 'workspace-write');
  assert.deepEqual(explicit.tools.map((t) => t.schema.name), ['shell.run']);
  assert.deepEqual(explicit.ignored, ['agent.delegate', 'nope']);

  const provider = fakeProvider([
    {
      message: { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs.read', arguments: '{"path":"a.txt"}' }] },
      usage: { promptTokens: 10, completionTokens: 5 },
      finishReason: 'tool_calls',
    },
    {
      message: { role: 'assistant', content: '结论：读到了 a.txt' },
      usage: { promptTokens: 20, completionTokens: 3, cacheReadTokens: 7 },
      finishReason: 'stop',
    },
  ]);
  const result = await runSubagent({
    prompt: '读 a.txt',
    provider,
    tools: ro.tools,
    workspace: '/tmp',
    fsProfile: 'read-only',
    maxSteps: 4,
  });
  assert.equal(result.finish, 'done');
  assert.equal(result.steps, 2);
  assert.match(result.text, /结论：读到了 a\.txt/);
  assert.deepEqual(result.toolsUsed, ['fs.read']);
  assert.equal(result.usage.promptTokens, 30);
  assert.equal(result.usage.completionTokens, 8);
  assert.equal(result.usage.cacheReadTokens, 7);
  // 系统提示里带上了档位与背景
  assert.match(subagentSystemPrompt('/tmp/ws', 'read-only', '主任务'), /read-only/);
  assert.match(subagentSystemPrompt('/tmp/ws', 'read-only', '主任务'), /主任务/);
});

test('子 Agent：步数上限有硬帽，超出标记 max_steps；中止信号生效', async () => {
  const loopProvider = (): ModelProvider => ({
    name: 'mock',
    model: 'm',
    async chat(): Promise<ChatResponse> {
      return {
        message: { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'fs.read', arguments: '{}' }] },
        usage: { promptTokens: 1, completionTokens: 1 },
        finishReason: 'tool_calls',
      };
    },
  });
  const tool = echoTool('fs.read');
  const r = await runSubagent({ prompt: 'loop', provider: loopProvider(), tools: [tool], workspace: '/tmp', maxSteps: 999 });
  assert.equal(r.steps, 24); // 硬上限
  assert.equal(r.finish, 'max_steps');
  assert.match(r.text, /步数上限/);

  const ac = new AbortController();
  ac.abort();
  const r2 = await runSubagent({ prompt: 'x', provider: loopProvider(), tools: [tool], workspace: '/tmp', signal: ac.signal });
  assert.equal(r2.finish, 'aborted');
  assert.equal(r2.steps, 0);
});

test('agent.delegate：选模型 → 交给子 Agent → 回传结论与用量', async () => {
  const reg = new ToolRegistry();
  reg.register(echoTool('fs.read'));
  const seen: Array<{ prompt: string; usagePrompt: number }> = [];
  let seenSystem = '';
  const provider: ModelProvider = {
    name: 'deepseek',
    model: 'deepseek-chat',
    async chat(req): Promise<ChatResponse> {
      const sys = req.messages.find((m: ChatMessage) => m.role === 'system')?.content ?? '';
      seenSystem = sys;
      return {
        message: { role: 'assistant', content: '子任务完成：3 个文件' },
        usage: { promptTokens: 11, completionTokens: 4 },
        finishReason: 'stop',
      };
    },
  };
  const tool = createDelegateTool({
    models: () => [
      { ref: 'c_ds/deepseek-chat', label: 'DeepSeek / deepseek-chat', provider: 'deepseek', model: 'deepseek-chat', available: true },
    ],
    resolve: (spec) => {
      if (spec === '' || spec === 'deepseek' || spec === 'c_ds/deepseek-chat') {
        return { ok: true, handle: { provider, providerId: 'deepseek', model: 'deepseek-chat', ref: 'c_ds/deepseek-chat', label: 'DeepSeek / deepseek-chat', connectionId: 'c_ds' } };
      }
      return { ok: false, error: `找不到模型「${spec}」` };
    },
    registry: () => reg,
    defaultLabel: () => 'DeepSeek / deepseek-chat',
    onUsage: (u) => seen.push({ prompt: u.provider, usagePrompt: u.usage.promptTokens }),
  });

  const ok = await tool.run({ prompt: '统计一段话', model: 'deepseek', maxSteps: 3 }, ctxFor('/tmp', 'workspace-write'));
  assert.equal(ok.ok, true, ok.output);
  assert.match(ok.output, /子 Agent 完成.*DeepSeek/);
  assert.match(ok.output, /子任务完成：3 个文件/);
  assert.match(seenSystem, /子 Agent/);
  const data = ok.data as { model: string; steps: number; usage: { promptTokens: number } };
  assert.equal(data.model, 'c_ds/deepseek-chat');
  assert.equal(data.usage.promptTokens, 11);
  assert.equal(seen.length, 1);

  const bad = await tool.run({ prompt: 'x', model: 'gpt-unknown' }, ctxFor('/tmp'));
  assert.equal(bad.ok, false);
  assert.match(bad.output, /找不到模型/);
  const empty = await tool.run({ prompt: '   ' }, ctxFor('/tmp'));
  assert.equal(empty.ok, false);
});

test('Orchestrator：子 Agent 模型清单与解析（连接优先、支持模型名模糊匹配、不污染主模型）', () => {
  const dir = tempDir('orch');
  const orch = new Orchestrator({ provider: 'mock', apiKey: undefined, concurrency: 1, dataDir: path.join(dir, '.guys') });
  const conn = orch.connections.save({
    label: 'DeepSeek 便宜',
    provider: 'deepseek',
    protocol: 'chat',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKey: 'sk-test-1234',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  } as never);

  const list = orch.subagentModels();
  const refs = list.map((c) => c.ref);
  assert.ok(refs.includes(`${conn.id}/deepseek-chat`));
  assert.ok(refs.includes(`${conn.id}/deepseek-reasoner`), '连接下的模型列表都应可被选');
  assert.ok(list.some((c) => c.ref.startsWith('mock/')));

  const byRef = orch.resolveSubagentModel(`${conn.id}/deepseek-reasoner`);
  assert.equal(byRef.ok, true);
  if (byRef.ok) {
    assert.equal(byRef.handle.model, 'deepseek-reasoner');
    assert.equal(byRef.handle.providerId, 'deepseek');
    assert.equal(byRef.handle.connectionId, conn.id);
  }
  const byModel = orch.resolveSubagentModel('deepseek-chat');
  assert.equal(byModel.ok, true);
  if (byModel.ok) assert.equal(byModel.handle.model, 'deepseek-chat');
  const byFuzzy = orch.resolveSubagentModel('reasoner');
  assert.equal(byFuzzy.ok, true);
  if (byFuzzy.ok) assert.equal(byFuzzy.handle.model, 'deepseek-reasoner');
  const byEmpty = orch.resolveSubagentModel('');
  assert.equal(byEmpty.ok, true);
  if (byEmpty.ok) assert.equal(byEmpty.handle.providerId, 'mock');

  const missing = orch.resolveSubagentModel('nonexistent-model');
  assert.equal(missing.ok, false);
  // 解析子模型不改变主 provider / 当前配置
  assert.equal(orch.status().provider, 'mock');
  // 工具注册表里有 agent.delegate，且系统提示清单非空
  assert.ok(orch.tools.has('agent.delegate'));
  assert.ok(orch.status().execPolicyRules === 0);
  assert.match(orch.subagentModelsPrompt(), /deepseek-chat/);
});

/* ---------------------------------------------------------------- */
/* 5. 沙箱只读工作区（fsProfile=read-only）                            */
/* ---------------------------------------------------------------- */

test('沙箱：writable=false 时命名空间里工作区只读、其他隔离不变', async (t) => {
  const box = new Sandbox(() => ({
    mode: 'namespace',
    image: 'node:22-alpine',
    cpu: 1,
    memoryMb: 256,
    timeoutMs: 8_000,
    network: false,
    pids: 128,
    writable: false,
  }));
  if (!(await box.namespaceAvailable())) {
    t.skip('当前内核不允许非特权用户命名空间');
    return;
  }
  const work = tempDir('ns-ro');
  fs.writeFileSync(path.join(work, 'seed.txt'), 'seed', 'utf8');
  const res = await box.run(
    'echo work=$(cat seed.txt); echo write=$( (echo x > inside.txt && echo ok) || echo blocked ); echo tmp=$( (echo x > /tmp/ok && echo ok) || echo blocked )',
    { cwd: work },
  );
  assert.equal(res.mode, 'namespace');
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /work=seed/);
  assert.match(res.stdout, /write=blocked/);
  assert.match(res.stdout, /tmp=ok/);
  assert.equal(fs.existsSync(path.join(work, 'inside.txt')), false);
});
