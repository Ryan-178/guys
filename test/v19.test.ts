import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { BackgroundTasks, backgroundNoticeText } from '../src/runtime/background.js';
import { createBackgroundTools } from '../src/tools/background.js';
import { SecretBox } from '../src/kernel/secretbox.js';
import { ConnectionStore } from '../src/kernel/connections.js';
import { Updater, parseRelease, pickAsset } from '../src/kernel/updater.js';
import { compareVersions } from '../src/kernel/version.js';
import { DEFAULT_CONTEXT_WINDOW } from '../src/kernel/config.js';
import { Router } from '../src/agent/router.js';
import { Store } from '../src/kernel/store.js';
import { Journal } from '../src/kernel/journal.js';
import { loadConfig } from '../src/kernel/config.js';
import type { InboundEvent, ModelProvider, Task, ToolContext } from '../src/types.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'guys-v19-'));

function build(dir: string, autonomy: 'autonomous' | 'supervised' = 'autonomous'): Orchestrator {
  return new Orchestrator({
    provider: 'mock',
    apiKey: undefined,
    autonomy,
    concurrency: 1,
    dataDir: path.join(dir, '.guys'),
  });
}

async function waitFor(fn: () => boolean, timeoutMs = 10_000, stepMs = 40): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待超时');
}

const settled = (orch: Orchestrator, taskId: string) =>
  ['done', 'failed', 'cancelled'].includes(orch.store.tasks.get(taskId)?.state ?? '');

/* ------------------------------------------------------------------ */
/* 会话：续聊 / 归档 / 永久删除                                          */
/* ------------------------------------------------------------------ */

test('会话续聊：同一对话里继续追问，沿用工作区并带上轮结论；归档可恢复，删除是永久删除', async () => {
  const dir = tempDir();
  const orch = build(dir);
  orch.start();

  const [t1] = await orch.submit('写一份项目说明', { channel: 'http' });
  assert.ok(t1?.conversationId, '每条消息都应归属一个会话');
  await waitFor(() => settled(orch, t1.id));

  const conv = orch.store.conversations.get(t1.conversationId!)!;
  assert.equal(conv.turns.length, 1);
  assert.equal(conv.archived, false);
  assert.ok(fs.existsSync(conv.workspace), '首轮会话工作区应绑定到首个任务的工作区');
  assert.equal(conv.workspace, path.join(orch.config.dataDir, 'workspaces', t1.id));

  // 模拟首轮在工作区里留下一个文件：追问必须能看到同一个目录
  fs.writeFileSync(path.join(conv.workspace, 'notes.md'), '第一轮的产出', 'utf8');

  const [t2] = await orch.submit('把刚才那份说明改短一点', {
    channel: 'http',
    meta: { conversationId: conv.id },
  });
  assert.equal(t2.conversationId, conv.id, '追问必须留在同一个会话');
  assert.equal(t2.workspace, conv.workspace, '追问沿用同一个工作区（前面写过的文件还在）');
  assert.match(t2.history ?? '', /写一份项目说明/, '追问要带上上一轮用户请求');
  assert.ok((t2.history ?? '').length > 10, '追问要带上上一轮结论/上文');
  assert.equal(orch.store.conversations.get(conv.id)!.turns.length, 2);
  await waitFor(() => settled(orch, t2.id));

  assert.equal(orch.contextWindowFor(), DEFAULT_CONTEXT_WINDOW, 'mock 模型没有目录条目时上下文窗口按 1M 兜底');
  assert.equal(t2.budget.maxTokens, DEFAULT_CONTEXT_WINDOW, '任务预算应等于当前模型的上下文窗口，而不是写死 200K');

  const usage = orch.store.tasks.get(t2.id)!.usage;
  assert.ok((usage.contextTokens ?? 0) > 0, '执行过程中要实时写入上下文用量（进度条的数据源）');
  assert.equal(usage.contextWindow, t2.budget.maxTokens);
  await waitFor(() => orch.store.traceOf(t2.id).some((x) => x.kind === 'worker.report'));

  // 归档：保留数据，只是打标记
  const archived = orch.archiveConversation(conv.id, true);
  assert.equal(archived?.archived, true);
  assert.ok(orch.store.conversations.has(conv.id));

  // 归档后继续追问自动取消归档
  const [t3] = await orch.submit('再加一句总结', { channel: 'http', meta: { conversationId: conv.id } });
  assert.equal(orch.store.conversations.get(conv.id)!.archived, false);
  await waitFor(() => settled(orch, t3.id));

  // 永久删除：会话、所有轮次任务、轨迹、工作区都没了
  const ws = orch.store.conversations.get(conv.id)!.workspace;
  assert.equal(orch.deleteConversation(conv.id), true);
  assert.equal(orch.store.conversations.has(conv.id), false);
  assert.equal(orch.store.tasks.has(t1.id), false);
  assert.equal(orch.store.tasks.has(t2.id), false);
  assert.equal(orch.store.traceOf(t1.id).length, 0);
  assert.equal(fs.existsSync(ws), false, '永久删除应清掉会话独占的工作区');
  assert.equal(orch.deleteConversation(conv.id), false, '重复删除返回 false');

  await assert.rejects(() => orch.submit('还在吗', { channel: 'http', meta: { conversationId: conv.id } }), /不存在/);

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧数据迁移：没有会话记录的老任务启动时自动补成单轮会话', () => {
  const dir = tempDir();
  const dataDir = path.join(dir, '.guys');
  const journal = new Journal(path.join(dataDir, 'journal.jsonl'));
  const store = new Store(journal);
  const oldTask: Task = {
    id: 'task_legacy',
    title: '老任务',
    goal: '老任务的目标',
    origin: { channel: 'cli', threadKey: 'cli:main', eventId: 'e', actor: 'u' },
    priority: 1,
    state: 'done',
    deps: [],
    attempts: 1,
    budget: { maxSteps: 24, maxTokens: 200_000, maxWallMs: 60_000 },
    usage: { steps: 1, tokens: 10 },
    tags: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
  store.write('task.created', oldTask);

  const orch = new Orchestrator({ provider: 'mock', apiKey: undefined, autonomy: 'autonomous', concurrency: 1, dataDir });
  orch.start();
  const conv = [...orch.store.conversations.values()].find((c) => c.turns.includes('task_legacy'));
  assert.ok(conv, '老任务应被补进一个会话');
  assert.equal(orch.store.tasks.get('task_legacy')?.conversationId, conv!.id);
  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 后台任务                                                            */
/* ------------------------------------------------------------------ */

test('后台任务：立即返回、不阻塞、结束后产出通知，可读输出与终止', async () => {
  const dir = tempDir();
  const bg = new BackgroundTasks(dir);
  const start = Date.now();
  const t = bg.start({
    taskId: 'task_bg',
    command: `node -e "setTimeout(() => { console.log('bg-done-marker'); }, 350)"`,
    cwd: dir,
    description: '延迟打印',
  });
  assert.ok(Date.now() - start < 300, '启动后台任务应立即返回，不能等命令跑完');
  assert.equal(t.state, 'running');
  assert.equal(bg.list('task_bg').length, 1);
  assert.equal(bg.drainNotices('task_bg').length, 0, '还在跑时没有通知');

  // 等待结束（wait 不靠轮询）
  const done = await bg.wait(t.id, 5000);
  assert.equal(done?.state, 'done');
  assert.equal(done?.exitCode, 0);
  assert.match(bg.readOutput(t.id), /bg-done-marker/);

  const notices = bg.drainNotices('task_bg');
  assert.equal(notices.length, 1, '结束后应产生一次完成通知');
  assert.equal(bg.drainNotices('task_bg').length, 0, '同一个通知不会重复下发');
  const text = backgroundNoticeText(notices[0]!, bg.readOutput(t.id));
  assert.match(text, /<后台任务通知>/);
  assert.match(text, /bg-done-marker/);
  assert.match(text, /已完成/);

  // 长跑进程：stop 可以终止，并记为 stopped
  const long = bg.start({ taskId: 'task_bg', command: 'node -e "setInterval(() => {}, 1000)"', cwd: dir });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(bg.stop(long.id), true);
  await bg.wait(long.id, 4000);
  assert.equal(bg.get(long.id)?.state, 'stopped');

  // 任务收尾统一清理
  const left = bg.start({ taskId: 'task_orphan', command: 'node -e "setInterval(() => {}, 1000)"', cwd: dir });
  assert.equal(bg.stopAllForTask('task_orphan'), 1);
  await bg.wait(left.id, 4000);
  assert.equal(bg.get(left.id)?.state, 'stopped');
  bg.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('后台任务工具：shell.list / shell.output / shell.stop 只认自己任务的后台命令', async () => {
  const dir = tempDir();
  const bg = new BackgroundTasks(dir);
  const tools = createBackgroundTools(() => bg);
  const [listTool, outputTool, stopTool] = tools;
  const ctx = (taskId: string): ToolContext => ({
    task: { id: taskId } as Task,
    workspace: dir,
    signal: new AbortController().signal,
    report: () => {},
  });

  const t = bg.start({ taskId: 'task_a', command: `node -e "console.log('tool-output-marker')"`, cwd: dir });
  await bg.wait(t.id, 4000);

  const listed = await listTool!.run({}, ctx('task_a'));
  assert.equal(listed.ok, true);
  assert.match(listed.output, new RegExp(t.id));
  assert.match(listed.output, /done/);

  const out = await outputTool!.run({ id: t.id, waitMs: 1000 }, ctx('task_a'));
  assert.equal(out.ok, true);
  assert.match(out.output, /tool-output-marker/);

  const foreign = await outputTool!.run({ id: t.id }, ctx('task_b'));
  assert.equal(foreign.ok, false, '别的任务不能读这个后台任务的输出');
  const foreignStop = await stopTool!.run({ id: t.id }, ctx('task_b'));
  assert.equal(foreignStop.ok, false);

  const missing = await outputTool!.run({ id: 'bg_nope' }, ctx('task_a'));
  assert.equal(missing.ok, false);

  // shell.run(background:true) 的接线：事件循环不被阻塞
  const { createShellTool } = await import('../src/tools/shell.js');
  const shell = createShellTool(undefined, () => bg);
  const began = Date.now();
  const res = await shell.run(
    { command: `node -e "setTimeout(() => console.log('from-shell-bg'), 300)"`, background: true, description: '测试' },
    ctx('task_a'),
  );
  assert.ok(Date.now() - began < 300, 'background:true 应立即返回');
  assert.equal(res.ok, true);
  assert.match(res.output, /已在后台启动/);
  const id = res.data?.backgroundId as string;
  await bg.wait(id, 4000);
  assert.match(bg.readOutput(id), /from-shell-bg/);
  bg.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 模型切换器：连接内指定模型 + 上下文窗口                               */
/* ------------------------------------------------------------------ */

test('模型切换：可以在同一条连接里直接切到指定模型，并带回该模型的上下文窗口', () => {
  const dir = tempDir();
  const orch = build(dir);
  const conn = orch.connections.save({
    label: 'DeepSeek',
    provider: 'deepseek',
    protocol: 'chat',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    apiKey: 'sk-test-key',
  });
  const switched = orch.activateConnection(conn.id, 'deepseek-reasoner');
  assert.equal(switched.ok, true);
  assert.equal(orch.status().model, 'deepseek-reasoner');
  assert.equal(orch.connections.get(conn.id)?.model, 'deepseek-reasoner', '选择要持久化到连接上');
  assert.ok(orch.contextWindowFor() >= 8000, '上下文窗口应是有效数值');
  const opt = orch.models().find((m) => m.connectionId === conn.id);
  assert.ok(opt?.contextWindows?.['deepseek-chat'], '模型选项带上每个模型的上下文窗口，选择器可直接展示');
  assert.ok((opt?.models ?? []).includes('deepseek-reasoner'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('模型自主决定集群：规划结果里带 cluster 时直接落成共享工作区的并行任务 + 汇总', async () => {
  const dir = tempDir();
  const dataDir = path.join(dir, '.guys');
  const store = new Store(new Journal(path.join(dataDir, 'journal.jsonl')));
  const config = loadConfig({ dataDir });
  const provider = {
    name: 'mock',
    model: 'fake',
    chat: async () => ({
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'c1',
            name: 'emit_plan',
            arguments: JSON.stringify({
              reply: '这个适合并行',
              cluster: {
                title: '并行调研',
                roles: [
                  { role: '调研A', goal: '调研方案 A 并写到 a.md' },
                  { role: '调研B', goal: '调研方案 B 并写到 b.md' },
                ],
              },
            }),
          },
        ],
      },
      usage: { promptTokens: 10, completionTokens: 5 },
      finishReason: 'tool_calls',
    }),
  } as unknown as ModelProvider;
  const router = new Router({
    store,
    provider,
    config,
    sinks: new Map(),
    acquireExecutor: () => null,
  });

  const convId = 'conv_cluster_test';
  const event: InboundEvent = {
    id: 'evt_c',
    channel: 'http',
    threadKey: `web:${convId}`,
    actor: 'user',
    text: '同时调研两个方案',
    meta: { conversationId: convId, budget: { maxSteps: 10, maxTokens: 500_000, maxWallMs: 60_000 } },
    at: Date.now(),
  };
  const tasks = await router.submit(event);
  assert.equal(tasks.length, 3, '2 个角色 + 1 个汇总');
  const clusters = store.listClusters();
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]!.members.length, 2);
  const workspaces = new Set(tasks.map((t) => t.workspace));
  assert.equal(workspaces.size, 1, '集群成员共享同一个工作区');
  const ws = [...workspaces][0]!;
  assert.ok(fs.existsSync(path.join(ws, 'GUYS_CLUSTER.md')), '共享工作区里应写入分工说明');
  assert.ok(tasks.every((t) => t.conversationId === convId), '集群任务属于同一会话');
  assert.equal(tasks[tasks.length - 1]!.deps.length, 2, '汇总任务依赖两个角色');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 密钥箱：多层加密 + 旧格式迁移 + 文档不披露                            */
/* ------------------------------------------------------------------ */

test('密钥箱：多层密文每次不同，错误密钥打不开，旧版 v1 密文能读并自动升级', () => {
  const dir = tempDir();
  const box = new SecretBox(dir, {});
  const a = box.seal('sk-super-secret');
  const b = box.seal('sk-super-secret');
  assert.match(a, /^enc:v2:/);
  assert.notEqual(a, b, '随机盐/随机 IV：同一明文两次封存密文不同');
  assert.equal(a.includes('sk-super-secret'), false);
  assert.deepEqual(box.open(a), { ok: true, value: 'sk-super-secret' });
  assert.equal(box.open('plain').value, 'plain', '明文原样返回，交给上层迁移');
  const tampered = `${a.slice(0, -2)}${a.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.equal(box.open(tampered).ok, false, '密文被改动必须解不开');

  // 换一个密钥（不同 GUYS_SECRET）打不开
  const other = new SecretBox(dir, { GUYS_SECRET: 'another-secret' });
  assert.equal(other.open(a).ok, false);

  // 旧版 v1 密文兼容：用同样的密钥按旧格式封一个，open 能读、needsUpgrade 为 true
  const legacyBox = new SecretBox(dir, { GUYS_SECRET: 'legacy-pass' });
  const key = createHash('sha256').update('guys:legacy-pass').digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('guys.connections.v1', 'utf8'));
  const ct = Buffer.concat([cipher.update('sk-legacy', 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const legacy = `enc:v1:${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
  assert.equal(legacyBox.needsUpgrade(legacy), true);
  assert.deepEqual(legacyBox.open(legacy), { ok: true, value: 'sk-legacy' });

  // ConnectionStore：v1 文件读得出来，并在下一次保存时重封成 v2
  const cdir = tempDir();
  const connPath = path.join(cdir, 'connections.json');
  fs.writeFileSync(
    connPath,
    JSON.stringify({
      version: 1,
      activeId: 'c1',
      items: [
        {
          id: 'c1',
          label: '旧连接',
          provider: 'zhipu',
          protocol: 'chat',
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          model: 'glm-4.6',
          models: ['glm-4.6'],
          apiKey: legacy,
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
    { mode: 0o600 },
  );
  const legacyStore = new ConnectionStore(cdir, { GUYS_SECRET: 'legacy-pass' });
  assert.equal(legacyStore.get('c1')?.apiKey, 'sk-legacy', '旧密文能读出来');
  legacyStore.activate('c1'); // 触发落盘迁移
  const raw = JSON.parse(fs.readFileSync(connPath, 'utf8'));
  assert.match(raw.items[0].apiKey, /^enc:v2:/, '旧密文保存后应自动升级成新版多层密文');
  assert.equal(new ConnectionStore(cdir, { GUYS_SECRET: 'legacy-pass' }).get('c1')?.apiKey, 'sk-legacy');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cdir, { recursive: true, force: true });
});

test('文档与界面不披露加密算法细节，只写「本机加密存储」', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files = [
    'README.md',
    'docs/POLICY.md',
    'docs/ARCHITECTURE.md',
    'web/connections.html',
  ];
  for (const rel of files) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const leak of ['AES-256-GCM', 'AES-256', 'ChaCha20', 'enc:v1', 'enc:v2', 'secret.key']) {
      assert.equal(text.includes(leak), false, `${rel} 不应出现加密实现细节：${leak}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* 更新器                                                              */
/* ------------------------------------------------------------------ */

test('更新器：版本比较 / 资产挑选 / 从更新源检查并可下载更新包', async () => {
  assert.equal(compareVersions('1.7.0', '1.6.0'), 1);
  assert.equal(compareVersions('v1.7.0', '1.7.0'), 0);
  assert.equal(compareVersions('1.6.9', '1.7.0'), -1);

  const parsed = parseRelease({
    tag_name: 'v1.8.0',
    body: '修了一些问题',
    assets: [
      { name: 'Guys-Setup-1.8.0-x64.exe', browser_download_url: 'http://x/setup.exe', size: 10 },
      { name: 'Guys-1.8.0-linux-x86_64.tar.gz', browser_download_url: 'http://x/linux.tar.gz', size: 10 },
      { name: 'Guys-1.8.0-mac-arm64.zip', browser_download_url: 'http://x/mac.zip', size: 10 },
    ],
  });
  assert.equal(parsed.version, '1.8.0');
  assert.equal(pickAsset(parsed.assets, 'win32', 'x64')?.name, 'Guys-Setup-1.8.0-x64.exe');
  assert.equal(pickAsset(parsed.assets, 'linux', 'x64')?.name, 'Guys-1.8.0-linux-x86_64.tar.gz');
  assert.equal(pickAsset(parsed.assets, 'darwin', 'arm64')?.name, 'Guys-1.8.0-mac-arm64.zip');

  // 本地更新源 + 下载
  const payload = Buffer.from('fake-installer-bytes');
  const server = http.createServer((req, res) => {
    if (req.url === '/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v9.9.9',
          body: '大版本',
          assets: [{ name: process.platform === 'win32' ? 'Guys-Setup-9.9.9-x64.exe' : 'Guys-9.9.9-linux-x64.tar.gz', browser_download_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/file`, size: payload.length }],
        }),
      );
      return;
    }
    if (req.url === '/file') {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const udir = tempDir();
  const updater = new Updater(udir, { updateUrl: `http://127.0.0.1:${port}/latest`, version: '1.7.0' });
  const checked = await updater.check();
  assert.equal(checked.state, 'available');
  assert.equal(checked.latest, '9.9.9');
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.assetName?.includes('9.9.9'), true);

  const downloaded = await updater.download();
  assert.equal(downloaded.state, 'downloaded');
  assert.ok(downloaded.file && fs.existsSync(downloaded.file), '更新包应下载到数据目录 updates/');
  assert.equal(fs.readFileSync(downloaded.file!, 'utf8'), 'fake-installer-bytes');
  assert.ok((downloaded.downloadedBytes ?? 0) >= payload.length);

  // 当前是 Linux 且没有 APPIMAGE 环境：不应假装能自动安装，给出文件位置即可
  if (process.platform === 'linux' && !process.env.APPIMAGE) {
    const inst = updater.install();
    assert.equal(inst.ok, false);
    assert.equal(inst.manual, true);
    assert.equal(inst.file, downloaded.file);
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(udir, { recursive: true, force: true });
});