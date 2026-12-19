import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { Sandbox } from '../src/runtime/sandbox.js';
import { Journal } from '../src/kernel/journal.js';
import { applyWorkspaceMerged, hashWorkspace, hashText } from '../src/runtime/sync.js';
import { RepoRegistry, mountRepo } from '../src/runtime/repos.js';
import { initVersioning, latestSnapshot, listSnapshots, rollbackTo, snapshotWorkspace } from '../src/runtime/versioning.js';
import { assertBindSafety, authMiddleware, pageBootstrap, resolveAuthToken } from '../src/server/auth.js';
import { loadConfig } from '../src/kernel/config.js';
import type { SandboxLimits } from '../src/runtime/sandbox.js';
import type { GuysConfig } from '../src/types.js';

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `guys-${tag}-`));
}

function limits(patch: Partial<SandboxLimits> = {}): SandboxLimits {
  return { mode: 'namespace', image: 'node:22-alpine', cpu: 1, memoryMb: 256, timeoutMs: 8_000, network: false, pids: 128, ...patch };
}

function gitOk(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------- */
/* 1. 无 docker 的命名空间硬隔离                                       */
/* ---------------------------------------------------------------- */

test('沙箱：auto 在没有 docker 时选中命名空间，而不是软配额', async () => {
  const box = new Sandbox(() => limits({ mode: 'auto' }));
  const status = await box.status();
  const docker = await box.dockerAvailable();
  if (docker) {
    assert.equal(status.mode, 'docker');
  } else if (status.namespace) {
    assert.equal(status.mode, 'namespace', '有命名空间就必须用它，不能退回 process');
  } else {
    assert.equal(status.mode, 'process');
  }
});

test('沙箱：命名空间模式下家目录不可见、/usr 只读、工作区可写、断网、内存有上限', async (t) => {
  const box = new Sandbox(() => limits({ mode: 'namespace' }));
  if (!(await box.namespaceAvailable())) {
    t.skip('当前内核不允许非特权用户命名空间');
    return;
  }
  const work = tempDir('ns');
  fs.writeFileSync(path.join(work, 'seed.txt'), 'seed', 'utf8');

  const res = await box.run(
    [
      'echo home=$(ls -a /home 2>/dev/null | wc -l)',
      'echo work=$(cat seed.txt)',
      'echo write=$( (echo x > inside.txt && echo ok) || echo blocked )',
      'echo usr=$( (echo x > /usr/pwn 2>/dev/null && echo writable) || echo readonly )',
      'echo net=$( (timeout 3 sh -c \'exec 3<>/dev/tcp/1.1.1.1/80\' 2>/dev/null && echo online) || echo offline )',
      'echo shadow=$( (cat /etc/shadow >/dev/null 2>&1 && echo readable) || echo denied )',
      'echo proc=$(ls /proc 2>/dev/null | wc -l)',
    ].join('; '),
    { cwd: work },
  );

  assert.equal(res.mode, 'namespace');
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /home=0/, '宿主家目录不该出现在沙箱里');
  assert.match(res.stdout, /work=seed/);
  assert.match(res.stdout, /write=ok/);
  assert.match(res.stdout, /usr=readonly/);
  assert.match(res.stdout, /net=offline/);
  assert.match(res.stdout, /shadow=denied/, '用户命名空间里的 uid 0 不能读宿主 /etc/shadow');
  assert.ok(fs.existsSync(path.join(work, 'inside.txt')), '工作区写入要落到宿主的真实目录');
});

test('沙箱：地址空间上限是硬的（超限分配直接失败）', async (t) => {
  const box = new Sandbox(() => limits({ mode: 'namespace', memoryMb: 192 }));
  if (!(await box.namespaceAvailable())) {
    t.skip('当前内核不允许非特权用户命名空间');
    return;
  }
  const res = await box.run('python3 -c "x=bytearray(400*1024*1024); print(len(x))" 2>&1 | tail -1', { cwd: tempDir('mem') });
  assert.match(res.stdout + res.stderr, /MemoryError|cannot allocate/i);
});

/* ---------------------------------------------------------------- */
/* 2. Journal 自动轮转                                                */
/* ---------------------------------------------------------------- */

test('Journal：超过阈值自动压缩成 snapshot，文件不会无限长', () => {
  const dir = tempDir('journal');
  const file = path.join(dir, 'journal.jsonl');
  const state = { tasks: [{ id: 'a' }] };
  const journal = new Journal(file, { maxBytes: 2_000, keepTail: 20, snapshot: () => state });
  for (let i = 0; i < 200; i += 1) journal.append('task.updated', { i, filler: 'x'.repeat(60) });
  const records = journal.read();
  assert.ok(records.some((r) => r.type === 'snapshot'), '压缩后要留下 snapshot');
  assert.ok(fs.statSync(file).size < 20_000, `轮转没生效：${fs.statSync(file).size}`);
  assert.ok(records.length < 200, '历史应该被折叠');
  assert.equal(journal.lastSeq > 0, true);
});

/* ---------------------------------------------------------------- */
/* 3. 集群并发写：冲突不静默覆盖                                       */
/* ---------------------------------------------------------------- */

test('工作区同步：同伴改过的文件不被静默覆盖，而是另存冲突副本', () => {
  const root = tempDir('merge');
  fs.writeFileSync(path.join(root, 'notes.md'), 'v1', 'utf8');
  const base = hashWorkspace(root);

  // 期间同伴把文件改成了 v2
  fs.writeFileSync(path.join(root, 'notes.md'), 'v2', 'utf8');

  const merged = applyWorkspaceMerged(root, [{ path: 'notes.md', content: 'v3-from-peer' }], base, 'writer-a');
  assert.deepEqual(merged.conflicts, ['notes.md']);
  assert.deepEqual(merged.written, []);
  assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), 'v2', '主文件保留同伴版本');
  const sidecar = path.join(root, '.guys', 'conflicts', 'writer-a', 'notes.md');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'v3-from-peer');

  // 没有冲突时正常写回
  const clean = applyWorkspaceMerged(root, [{ path: 'fresh.md', content: 'new' }], hashWorkspace(root), 'writer-a');
  assert.deepEqual(clean.written, ['fresh.md']);
  assert.equal(clean.conflicts.length, 0);
});

test('工作区同步：内容指纹稳定，不同内容不同指纹', () => {
  assert.equal(hashText('a'), hashText('a'));
  assert.notEqual(hashText('a'), hashText('b'));
});

/* ---------------------------------------------------------------- */
/* 4. 仓库挂载 与 工作区版本                                           */
/* ---------------------------------------------------------------- */

test('仓库：worktree 挂载出独立分支，原仓库主线不动', (t) => {
  if (!gitOk()) {
    t.skip('环境里没有 git');
    return;
  }
  const repoDir = tempDir('repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo', 'utf8');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', repoDir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', repoDir, 'commit', '-qm', 'init'], { stdio: 'ignore' });

  const registry = new RepoRegistry(tempDir('registry'));
  const added = registry.add({ path: repoDir, name: 'demo' });
  assert.equal(added.ok, true);
  if (!added.ok) return;

  const workspace = path.join(tempDir('wt'), 'task-1');
  const mount = mountRepo(added.repo, workspace, 'task-deadbeef', 'worktree');
  assert.equal(mount.mode, 'worktree');
  assert.match(mount.branch ?? '', /^guys\/deadbeef/);
  assert.equal(fs.readFileSync(path.join(workspace, 'README.md'), 'utf8'), '# demo');

  // 原仓库仍在 main，工作区的改动不出现在主线
  fs.writeFileSync(path.join(workspace, 'README.md'), '# changed by agent', 'utf8');
  const branchInRepo = execFileSync('git', ['-C', repoDir, 'branch', '--list', 'main'], { encoding: 'utf8' });
  assert.match(branchInRepo, /main/);
  assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# demo');
});

test('版本化：每轮快照可列举，回滚能把文件恢复到上一轮', (t) => {
  if (!gitOk()) {
    t.skip('环境里没有 git');
    return;
  }
  const dir = tempDir('ver');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'v1', 'utf8');
  assert.equal(initVersioning(dir, 'demo'), true);
  const first = latestSnapshot(dir);
  assert.ok(first?.sha);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'v2', 'utf8');
  const second = snapshotWorkspace(dir, 'round 2');
  assert.ok(second?.sha);
  assert.equal(listSnapshots(dir).length >= 2, true);

  const back = rollbackTo(dir, first!.sha);
  assert.equal(back.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'v1');
});

/* ---------------------------------------------------------------- */
/* 5. 工作台鉴权：默认只听回环，没有令牌不开门                          */
/* ---------------------------------------------------------------- */

test('鉴权：令牌持久化到 dataDir 且权限 0600', () => {
  const dataDir = tempDir('auth');
  const config = loadConfig({ dataDir, provider: 'mock' });
  const token = resolveAuthToken(config);
  assert.ok(token.length >= 20);
  const file = path.join(dataDir, 'auth-token');
  assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(resolveAuthToken(loadConfig({ dataDir, provider: 'mock' })), token, '重启后令牌不能变');
});

test('鉴权：绑 0.0.0.0 却没有显式令牌时拒绝启动', () => {
  const config = loadConfig({ dataDir: tempDir('bind'), provider: 'mock', serverHost: '0.0.0.0' });
  assert.equal(config.serverHost, '0.0.0.0');
  assert.throws(() => assertBindSafety({ ...config, authToken: undefined } as GuysConfig), /拒绝在 0\.0\.0\.0 上启动/);

  const withToken = assertBindSafety({ ...config, authToken: 'explicit-token' } as GuysConfig);
  assert.equal(withToken.token, 'explicit-token');
});

test('鉴权：中间件拦未授权请求、放行 cookie、挡跨站写', async () => {
  const token = 'test-token-123';
  const { default: express } = await import('express');
  const app = express();
  app.use(express.json());
  app.use(pageBootstrap(token));
  app.use(authMiddleware(token));
  app.get('/api/status', (_req, res) => res.json({ ok: true }));
  app.post('/api/tasks', (_req, res) => res.json({ ok: true }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${base}/api/status`);
    assert.equal(unauth.status, 401);

    const cookieRes = await fetch(`${base}/api/status`, { headers: { cookie: `guys_token=${token}` } });
    assert.equal(cookieRes.status, 200);

    const bearer = await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(bearer.status, 200);

    const crossSite = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { cookie: `guys_token=${token}`, 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ text: 'x' }),
    });
    assert.equal(crossSite.status, 403, '跨站构造的写请求必须被拒');

    const sameSite = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { cookie: `guys_token=${token}`, 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ text: 'x' }),
    });
    assert.equal(sameSite.status, 200);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
