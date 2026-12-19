import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyWorkspace, collectWorkspace } from '../src/runtime/sync.js';
import { NodeRegistry, RemoteExecutor, writeBack } from '../src/runtime/nodes.js';
import { Sandbox, type SandboxLimits } from '../src/runtime/sandbox.js';
import { Memory } from '../src/agent/memory.js';
import { Embedder } from '../src/agent/embedding.js';
import { normalizeHits, createSearchTool } from '../src/tools/search.js';
import { isPrivateAddress } from '../src/tools/web.js';
import { optimizePrompt } from '../src/agent/promptsmith.js';
import { planCluster } from '../src/agent/cluster.js';
import { Asr } from '../src/voice/asr.js';
import { redactForDataset } from '../src/kernel/dataset.js';
import { loadConfig } from '../src/kernel/config.js';
import { Store } from '../src/kernel/store.js';
import { Journal } from '../src/kernel/journal.js';
import type { ModelProvider, Task } from '../src/types.js';

const dir = () => mkdtempSync(join(tmpdir(), 'guys-v07-'));
const signal = () => new AbortController().signal;
const limits = (o: Partial<SandboxLimits> = {}): SandboxLimits => ({
  mode: 'process', image: 'node:22-bookworm-slim', cpu: 1, memoryMb: 512,
  timeoutMs: 5_000, network: false, pids: 128, ...o,
});

function fakeProvider(name: string, args: unknown): ModelProvider {
  return {
    name,
    chat: async () => ({ message: { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'emit', arguments: JSON.stringify(args) }] } }),
  } as unknown as ModelProvider;
}

test('工作区同步：跳过 symlink / 二进制，回传拒绝路径穿越', () => {
  const root = dir();
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;');
  writeFileSync(join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
  symlinkSync('/etc/passwd', join(root, 'leak'));

  const snap = collectWorkspace(root);
  assert.deepEqual(snap.files.map((f) => f.path), ['src/a.ts'], '只同步普通文本文件');

  const out = dir();
  const written = applyWorkspace(out, [
    { path: 'src/b.ts', content: 'b' },
    { path: '../escape.txt', content: 'no' },
    { path: '/etc/passwd', content: 'no' },
  ]);
  assert.deepEqual(written, ['src/b.ts']);
  assert.equal(existsSync(join(out, '..', 'escape.txt')), false);
  assert.equal(writeBack(out, [{ path: 'x.txt', content: 'x' }]).length, 1);
});

test('节点租约：心跳续租、过期可回收，且租约携带工作区快照', async () => {
  const reg = new NodeRegistry('t');
  const node = reg.register({ name: 'n', capacity: 1 }, 't');
  const task = { id: 'task_1', title: 't' } as Task;
  const lease = reg.offer(node.id, task, loadConfig(), { thinking: false, research: false }, {
    files: [{ path: 'GUYS_TASK.md', content: 'hi' }],
    truncated: true,
  });
  assert.equal(lease.files?.[0]?.path, 'GUYS_TASK.md');

  const got = await reg.claim(node.id, 50, 1);
  assert.equal(got?.id, lease.id);
  lease.expiresAt = 1;
  reg.heartbeat(node.id, [task.id]);
  assert.ok(lease.expiresAt > Date.now(), '心跳里报了这个任务，就必须续租');

  lease.expiresAt = 1;
  reg.heartbeat(node.id, []);
  const expired = reg.reap();
  assert.equal(expired.some((l) => l.id === lease.id), true);
  assert.equal(reg.leaseOf(lease.id, node.id), undefined);
});

test('沙箱：诊断给出可执行结论，危险环境变量被清洗', async () => {
  const box = new Sandbox(() => limits());
  const d = await box.diagnose();
  assert.equal(d.checks.length >= 4, true);
  assert.equal(d.checks.some((c) => c.id === 'docker'), true);
  assert.equal(typeof d.status.imageReady, 'boolean');

  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  const res = await box.run('echo "[$NODE_OPTIONS]"', { cwd: process.cwd() });
  assert.match(res.stdout, /\[\]/, 'NODE_OPTIONS 不能带进子进程');
});

test('搜索：429 会重试一次，结果按规范化 URL 去重并清掉 HTML', async () => {
  let calls = 0;
  const fake = (async () => {
    calls += 1;
    if (calls === 1) return new Response('', { status: 429, headers: { 'retry-after': '0' } });
    return new Response(JSON.stringify({
      results: [
        { title: '<b>一</b>', url: 'https://a.com/x?utm_source=z#frag', snippet: '<i>s</i>' },
        { title: '重复', url: 'https://a.com/x', snippet: 'again' },
        { title: '二', url: 'https://b.com/y', snippet: 'ok' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  const tool = createSearchTool(() => ({ provider: 'deepseek', key: 'k' }), fake);
  const res = await tool.run({ query: 'x' }, { signal: signal() } as never);
  assert.equal(calls, 2);
  assert.equal(res.ok, true);
  const hits = (res.data as { hits: Array<{ title: string; url: string; snippet: string }> }).hits;
  assert.equal(hits.length, 2);
  assert.equal(hits[0]?.title, '一');
  assert.equal(hits[0]?.snippet, 's');

  const norm = normalizeHits([
    { title: 'a', url: 'https://a.com/x', snippet: '' },
    { title: 'a', url: 'https://a.com/x?spm=1', snippet: '' },
  ], 5);
  assert.equal(norm.length, 1);
});

test('网页抓取：私网判断覆盖 IPv4-mapped IPv6', () => {
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateAddress('10.1.2.3'), true);
  assert.equal(isPrivateAddress('198.18.0.1'), true);
  assert.equal(isPrivateAddress('224.0.0.1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('2001:4860:4860::8888'), false);
});

test('记忆：近似重复会合并，API 友好的字段不带向量', () => {
  const mem = new Memory(dir(), new Embedder(() => ({ provider: 'local', model: 'local-384' })));
  const a = mem.add('这个仓库用 pnpm，不要用 npm');
  const b = mem.add('这个仓库用 pnpm 不要用 npm');
  assert.equal(a?.id, b?.id, '同一件事换个说法应该合并');
  assert.equal(mem.list().length, 1);
  assert.equal(readFileSync(join((mem as unknown as { file: string }).file), 'utf8').includes('pnpm'), true);
});

test('提示词：围栏会被剥掉，跑偏的改写退回规则版', async () => {
  const good = fakeProvider('deepseek', {
    optimized: '```markdown\n## 目标\n把设置页的模型连接改成独立页面，保留原有的 Key 掩码与测活。\n\n## 交付\n可运行页面 + 验证结论。\n```',
    notes: ['按目标/交付重排'],
  });
  const r = await optimizePrompt(good, '把设置里的模型连接做成独立页面，保留 Key 掩码和测活', 'balanced');
  assert.equal(r.fallback, false);
  assert.equal(r.optimized.startsWith('## 目标'), true);

  const bad = fakeProvider('deepseek', {
    optimized: '今天南京天气不错，适合出门散步，顺便买一杯咖啡。'.repeat(3),
    notes: [],
  });
  const r2 = await optimizePrompt(bad, '把设置里的模型连接做成独立页面，保留 Key 掩码和测活', 'balanced');
  assert.equal(r2.fallback, true);
});

test('集群：模型给重复角色会被去重，只剩两个不同角色', async () => {
  const p = fakeProvider('deepseek', {
    title: '测试',
    roles: [
      { role: '侦察', goal: '看现状，写 recon.md' },
      { role: '侦察', goal: '再看一遍，写 recon2.md' },
      { role: '主攻', goal: '动手，写 impl.md' },
    ],
  });
  const plan = await planCluster(p, '目标', 3);
  assert.equal(plan.roles.length, 2);
  assert.deepEqual(plan.roles.map((r) => r.role), ['侦察', '主攻']);
});

test('语音：121 秒 WAV 在发请求前就被拒绝', async () => {
  const seconds = 121;
  const data = Buffer.alloc(44 + 16_000 * seconds);
  data.write('RIFF', 0, 'ascii');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVE', 8, 'ascii');
  data.write('fmt ', 12, 'ascii');
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16_000, 24);
  data.writeUInt32LE(16_000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36, 'ascii');
  data.writeUInt32LE(16_000 * seconds, 40);

  const asr = new Asr(() => ({ provider: 'deepseek', key: 'k', model: 'x', baseUrl: 'https://example.com/v1' }));
  await assert.rejects(() => asr.transcribe(data, 'audio/wav'), /超过 120 秒/);
});


test('远端执行体：租约带工作区快照，完成后只回写改动', async () => {
  const dataDir = dir();
  const store = new Store(new Journal(join(dataDir, 'journal.jsonl')));
  const att = join(dataDir, 'attachments', 'a.txt');
  mkdirSync(join(dataDir, 'attachments'), { recursive: true });
  writeFileSync(att, 'attachment-body');

  const task: Task = {
    id: 'task_remote',
    title: '远端任务',
    goal: '读附件并产出 out.md',
    origin: { channel: 'http', threadKey: 't', eventId: 'e', actor: 'u' },
    priority: 1,
    state: 'queued',
    deps: [],
    attempts: 0,
    budget: { maxSteps: 3, maxTokens: 1000, maxWallMs: 60_000 },
    usage: { steps: 0, tokens: 0 },
    tags: [],
    attachments: [{ id: 'att1', name: 'a.txt', ref: att, bytes: 15 }],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  store.write('task.created', task);

  const reg = new NodeRegistry('t');
  const node = reg.register({ name: 'remote', capacity: 1 }, 't');
  let finished: Task | undefined;
  const exec = new RemoteExecutor(node, reg, {
    store,
    dataDir,
    config: () => loadConfig(),
    flags: () => ({ thinking: false, research: false }),
    onDone: (t) => { finished = t; },
  });

  const running = exec.run(task);
  const lease = await reg.claim(node.id, 50, 1);
  assert.ok(lease);
  const paths = new Set(lease.files?.map((f) => f.path));
  assert.equal(paths.has('GUYS_TASK.md'), true, '任务说明必须随租约下发');
  assert.equal(paths.has('attachments/a.txt'), true, '附件必须随租约下发');

  exec.complete(node.id, {
    leaseId: lease.id,
    state: 'done',
    result: { summary: 'ok', digest: 'done', artifacts: [] },
    files: [{ path: 'out.md', content: 'produced' }],
  });
  await running;
  assert.equal(existsSync(join(dataDir, 'workspaces', task.id, 'out.md')), true);
  assert.equal(finished?.state, 'done');
});


test('数据集导出会去掉密钥与主目录', () => {
  const raw = 'key sk-abcdef1234567890 Bearer abc.def.ghi password=hunter2 路径 /home/alice/secret.txt';
  const red = redactForDataset(raw);
  assert.equal(red.includes('sk-abcdef1234567890'), false);
  assert.equal(red.includes('abc.def.ghi'), false);
  assert.equal(red.includes('hunter2'), false);
  assert.equal(red.includes('/home/alice'), false);
  assert.equal(red.includes('~'), true);
});

test('回写不会穿过 symlink 目录', () => {
  const root = dir();
  const outside = dir();
  symlinkSync(outside, join(root, 'link'), 'dir');
  applyWorkspace(root, [{ path: 'link/pwn.txt', content: 'escaped' }]);
  assert.equal(existsSync(join(outside, 'pwn.txt')), false);
});

test('取消后排队中的租约不能再被领取', async () => {
  const reg = new NodeRegistry('t');
  const node = reg.register({ name: 'n', capacity: 1 }, 't');
  const task = { id: 'task_q', title: 't' } as Task;
  const lease = reg.offer(node.id, task, loadConfig(), { thinking: false, research: false });
  reg.release(lease.id);
  assert.equal(await reg.claim(node.id, 1_000, 1), undefined);
});

test('task.updated 的 usage 是增量合并，不会抹掉审批等待时长', () => {
  const store = new Store(new Journal(join(dir(), 'journal.jsonl')));
  store.write('task.created', {
    id: 'task_u', title: 't', goal: 'g', detail: '', origin: { channel: 'http', threadKey: 'k', eventId: 'e', actor: 'u' },
    priority: 1, state: 'queued', deps: [], attempts: 0,
    budget: { maxSteps: 1, maxTokens: 1, maxWallMs: 1 }, usage: { steps: 0, tokens: 0, approvalMs: 500 },
    tags: [], createdAt: 1, updatedAt: 1,
  } as Task);
  store.write('task.updated', { id: 'task_u', usage: { steps: 2 } });
  assert.equal(store.tasks.get('task_u')?.usage.approvalMs, 500);
  assert.equal(store.tasks.get('task_u')?.usage.steps, 2);
});
