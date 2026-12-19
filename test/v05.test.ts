import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox, type SandboxLimits } from '../src/runtime/sandbox.js';
import { localEmbed, cosine, Embedder } from '../src/agent/embedding.js';
import { Memory } from '../src/agent/memory.js';
import { NodeRegistry, sanitizeTaskPatch, writeBack } from '../src/runtime/nodes.js';
import { Scheduler } from '../src/runtime/scheduler.js';
import { Store } from '../src/kernel/store.js';
import { Journal } from '../src/kernel/journal.js';
import { loadConfig } from '../src/kernel/config.js';
import type { Task, Trigger } from '../src/types.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'guys-v05-'));
}

function limits(overrides: Partial<SandboxLimits> = {}): SandboxLimits {
  return {
    mode: 'process',
    image: 'node:22-bookworm-slim',
    cpu: 1,
    memoryMb: 512,
    timeoutMs: 10_000,
    network: false,
    pids: 128,
    ...overrides,
  };
}

/* ---------------------------------------------------------------- */
/* 沙箱与配额                                                         */
/* ---------------------------------------------------------------- */

test('沙箱：process 模式能跑命令，密钥不会进子进程', async () => {
  process.env.GUYS_TEST_SECRET_API_KEY = 'sk-must-not-leak';
  const box = new Sandbox(() => limits());
  const res = await box.run('echo "key=[$GUYS_TEST_SECRET_API_KEY] home=[$HOME]"', { cwd: process.cwd() });

  assert.equal(res.code, 0);
  assert.equal(res.mode, 'process');
  assert.match(res.stdout, /key=\[\]/, 'API Key 必须被清洗');
  assert.match(res.stdout, /home=\[.+\]/, '普通环境变量要保留');
});

test('沙箱：超时会杀掉整组进程，而不是只杀 shell', async () => {
  const box = new Sandbox(() => limits({ timeoutMs: 400 }));
  const started = Date.now();
  const res = await box.run('sleep 5 & wait', { cwd: process.cwd() });

  assert.equal(res.timedOut, true);
  assert.equal(res.killedBy, 'timeout');
  assert.ok(Date.now() - started < 4_000, '不能等 sleep 自己结束');
});

test('沙箱：显式指定 docker 但没有 docker 时拒绝执行，不静默降级', async () => {
  const box = new Sandbox(() => limits({ mode: 'docker' }));
  const mode = await box.effectiveMode();
  const docker = await box.dockerAvailable();
  assert.equal(mode, docker ? 'docker' : 'none');
  const status = await box.status();
  assert.equal(status.docker, docker);
});

/* ---------------------------------------------------------------- */
/* 向量记忆                                                           */
/* ---------------------------------------------------------------- */

test('向量：本地向量归一化且稳定，相近文本比无关文本更近', () => {
  const a = localEmbed('docker 构建镜像用 buildx');
  const b = localEmbed('docker buildx 构建镜像');
  const c = localEmbed('今天南京天气不错');
  const again = localEmbed('docker 构建镜像用 buildx');

  assert.equal(a.length, 384);
  assert.deepEqual(a, again, '同一文本必须得到同一向量');
  const norm = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9);
  assert.ok(cosine(a, b) > cosine(a, c), '相近文本相似度必须更高');
});

test('记忆：语义检索在没配远程 embedding 时退回本地，不会报错', async () => {
  const mem = new Memory(tempDir(), new Embedder(() => ({ provider: 'local', model: 'local-384' })));
  mem.add('这个仓库用 pnpm，不要用 npm');
  const hits = await mem.recallSemantic('pnpm 装依赖', 3);
  assert.equal(hits[0]?.text.includes('pnpm'), true);
  assert.equal(mem.vectorStatus().local, 1);
});

/* ---------------------------------------------------------------- */
/* 节点注册表                                                         */
/* ---------------------------------------------------------------- */

test('节点：令牌校验、租约只发给对应节点、事件字段被收窄', async () => {
  const reg = new NodeRegistry('secret');
  assert.throws(() => reg.register({ name: 'a', capacity: 1 }, 'wrong'), /令牌/);

  const a = reg.register({ name: 'a', capacity: 2 }, 'secret');
  const b = reg.register({ name: 'b', capacity: 1 }, 'secret');
  assert.notEqual(a.id, b.id);

  const task = { id: 'task_x', title: 't' } as Task;
  const lease = reg.offer(a.id, task, loadConfig(), { thinking: false, research: false });
  assert.equal(lease.nodeId, a.id);

  // b 来领，不能拿走 a 的租约
  const stolen = await reg.claim(b.id, 50, 1);
  assert.equal(stolen, undefined);
  const mine = await reg.claim(a.id, 50, 2);
  assert.equal(mine?.id, lease.id);
  assert.equal(reg.leaseOf(lease.id, b.id), undefined, '别的节点不能操作这条租约');

  const patch = sanitizeTaskPatch({ state: 'done', attempts: 2, origin: { channel: 'cli' } as never });
  assert.deepEqual(patch, { attempts: 2 }, '只允许运行中字段，最终状态由 result 决定');
});

test('节点：文件回传拒绝路径穿越，只写工作区内', () => {
  const root = tempDir();
  const written = writeBack(root, [
    { path: 'src/a.ts', content: 'export const a = 1;' },
    { path: '../escape.txt', content: 'nope' },
    { path: '/etc/passwd', content: 'nope' },
  ]);

  assert.deepEqual(written, ['src/a.ts']);
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'export const a = 1;');
  assert.equal(existsSync(join(root, '..', 'escape.txt')), false);
});

/* ---------------------------------------------------------------- */
/* 主动感知                                                           */
/* ---------------------------------------------------------------- */

test('主动感知：文件变化会触发任务，先建立基线再报变化', async () => {
  const dir = tempDir();
  const watched = join(dir, 'watched');
  mkdirSync(watched);
  writeFileSync(join(watched, 'a.txt'), 'one');

  const store = new Store(new Journal(join(dir, 'journal.jsonl')));
  const fired: Array<{ text: string; channel: string; meta: Record<string, unknown> }> = [];
  const router = {
    async submit(event: { text: string; channel: string; meta: Record<string, unknown> }) {
      fired.push({ text: event.text, channel: event.channel, meta: event.meta });
      return [];
    },
  };

  const scheduler = new Scheduler({ store, router: router as never, intervalMs: 10_000 });
  const trigger: Trigger = {
    id: 'trg_fs',
    kind: 'watch',
    spec: `fs:${watched}`,
    title: '目录变化',
    goal: '看看改了什么',
    priority: 2,
    enabled: true,
  };
  scheduler.add(trigger);

  await scheduler.tick();
  assert.equal(fired.length, 0, '首轮只建立基线');

  writeFileSync(join(watched, 'a.txt'), 'one-two');
  await scheduler.tick();
  assert.equal(fired.length, 1);
  assert.equal(fired[0]?.channel, 'system');
  assert.match(String(fired[0]?.meta.reason), /a\.txt/);

  await scheduler.tick();
  assert.equal(fired.length, 1, '同一分钟内不重复触发');
});
