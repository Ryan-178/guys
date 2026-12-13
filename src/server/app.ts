import express, { type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import type { Orchestrator } from '../orchestrator.js';
import { WebSink } from '../channels/web.js';
import { GitHubSink } from '../channels/github.js';
import { FeishuSink } from '../channels/feishu.js';
import { workspacePath } from '../runtime/workspace.js';
import { id, log, now, COLORS } from '../kernel/util.js';

interface FileEntry {
  path: string;
  bytes: number;
  dir: boolean;
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

const MAX_PREVIEW_BYTES = 256 * 1024;

function safeJoin(root: string, rel: string): string {
  const abs = isAbsolute(rel) ? rel : resolve(root, rel);
  const r = relative(resolve(root), abs);
  if (r.startsWith('..') || isAbsolute(r)) throw new Error('路径越界');
  return abs;
}

async function listWorkspace(root: string, dir = '', depth = 0, out: FileEntry[] = []): Promise<FileEntry[]> {
  if (depth > 3 || out.length >= 200) return out;
  const abs = dir ? safeJoin(root, dir) : root;
  const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (out.length >= 200) break;
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      out.push({ path: rel, bytes: 0, dir: true });
      await listWorkspace(root, rel, depth + 1, out);
      continue;
    }
    const info = await stat(resolve(abs, e.name)).catch(() => null);
    if (info) out.push({ path: rel, bytes: info.size, dir: false });
  }
  return out;
}

function looksBinary(buf: Buffer): boolean {
  const probe = buf.subarray(0, 8192);
  for (const byte of probe) if (byte === 0) return true;
  return false;
}

export function createApp(orch: Orchestrator) {
  const app = express();
  const web = new WebSink();
  orch.use(web).use(new GitHubSink()).use(new FeishuSink());

  app.use(express.json({ limit: '8mb' }));

  /* ---------------------------------------------------------------- */
  /* 可观测                                                             */
  /* ---------------------------------------------------------------- */

  app.get('/api/status', (_req, res) => {
    res.json({
      ...orch.status(),
      webClients: web.size,
      dataDir: orch.config.dataDir,
      pid: process.pid,
    });
  });

  app.get('/api/models', (_req, res) => {
    res.json({ models: orch.models(), current: { provider: orch.config.provider, model: orch.config.model } });
  });

  app.post('/api/model', (req, res) => {
    const provider = String(req.body?.provider ?? '');
    const model = typeof req.body?.model === 'string' ? req.body.model : undefined;
    const result = orch.setModel(provider as never, model);
    if (!result.ok) return res.status(400).json(result);
    res.json({ ...result, models: orch.models(), current: { provider: orch.config.provider, model: orch.config.model } });
  });

  app.get('/api/flags', (_req, res) => {
    res.json(orch.flags());
  });

  app.post('/api/flags', (req, res) => {
    const patch: { thinking?: boolean; research?: boolean } = {};
    if (typeof req.body?.thinking === 'boolean') patch.thinking = req.body.thinking;
    if (typeof req.body?.research === 'boolean') patch.research = req.body.research;
    res.json(orch.setFlags(patch));
  });

  app.get('/api/tasks', (req, res) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const tasks = orch.store
      .listTasks()
      .filter((t) => !state || t.state === state)
      .map((t) => ({
        ...t,
        traces: undefined,
        pendingApprovals: orch.store.pendingApprovals().filter((a) => a.taskId === t.id).length,
      }));
    res.json({ tasks });
  });

  app.get('/api/tasks/:id', (req, res) => {
    const task = orch.store.tasks.get(req.params.id);
    if (!task) return res.status(404).json({ error: 'task not found' });
    res.json({
      task,
      trace: orch.store.traceOf(task.id),
      approvals: [...orch.store.approvals.values()].filter((a) => a.taskId === task.id),
    });
  });

  app.get('/api/workers', (_req, res) => {
    res.json({ workers: [...orch.store.workers.values()] });
  });

  app.get('/api/approvals', (_req, res) => {
    res.json({ approvals: orch.store.pendingApprovals() });
  });

  app.get('/api/journal', (req, res) => {
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit ?? 200) || 200));
    res.json({ records: orch.store.tailRecords(limit) });
  });

  /* ---------------------------------------------------------------- */
  /* 任务工作区：列文件 / 预览                                          */
  /* ---------------------------------------------------------------- */

  app.get('/api/tasks/:id/files', async (req, res) => {
    const task = orch.store.tasks.get(req.params.id);
    if (!task) return res.status(404).json({ error: 'task not found' });
    const root = workspacePath(orch.config.dataDir, task.id);
    if (!existsSync(root)) return res.json({ files: [] });
    try {
      res.json({ files: await listWorkspace(root) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/files', async (req, res) => {
    const taskId = String(req.query.taskId ?? '');
    const rel = String(req.query.path ?? '');
    const task = orch.store.tasks.get(taskId);
    if (!task) return res.status(404).json({ error: 'task not found' });
    if (!rel) return res.status(400).json({ error: '缺少 path' });

    const root = workspacePath(orch.config.dataDir, taskId);
    try {
      const abs = safeJoin(root, rel);
      const info = await stat(abs);
      if (info.isDirectory()) return res.status(400).json({ error: '这是目录' });

      if (req.query.raw === '1') {
        const buf = await readFile(abs);
        res.type(MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream');
        return res.send(buf);
      }

      if (info.size > MAX_PREVIEW_BYTES) {
        return res.json({ path: rel, bytes: info.size, tooLarge: true, text: null, binary: false });
      }
      const buf = await readFile(abs);
      const binary = looksBinary(buf);
      res.json({
        path: rel,
        bytes: info.size,
        binary,
        text: binary ? null : buf.toString('utf8'),
        mime: MIME[extname(abs).toLowerCase()] ?? null,
      });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  app.put('/api/files', async (req, res) => {
    const taskId = String(req.body?.taskId ?? '');
    const path = String(req.body?.path ?? '');
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    try {
      const result = await orch.writeWorkspaceFile(taskId, path, content);
      res.status(result.state === 'denied' ? 400 : 200).json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* ---------------------------------------------------------------- */
  /* 动作                                                               */
  /* ---------------------------------------------------------------- */

  app.post('/api/tasks/:id/terminal', async (req, res) => {
    const command = String(req.body?.command ?? '');
    try {
      const result = await orch.terminal(req.params.id, command);
      res.status(result.state === 'denied' ? 400 : 200).json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/attachments', (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const encoding = req.body?.encoding === 'base64' ? 'base64' : 'utf8';
    if (!name) return res.status(400).json({ error: 'name 不能为空' });
    if (!content) return res.status(400).json({ error: 'content 不能为空' });

    try {
      res.json({ attachment: orch.addAttachment({ name, content, encoding }) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/tasks', async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json({ error: 'text 不能为空' });

    const channel = (req.body?.channel ?? 'http') as 'http' | 'feishu' | 'github';
    const threadKey = String(req.body?.threadKey ?? `${channel}:main`);

    const ids: string[] = Array.isArray(req.body?.attachments) ? req.body.attachments.map(String) : [];
    const attachments = ids.map((i) => orch.getAttachment(i)).filter(Boolean);

    try {
      const tasks = await orch.submit(text, {
        channel,
        threadKey,
        actor: String(req.body?.actor ?? 'user'),
        meta: attachments.length ? { attachments } : {},
      });
      res.json({ tasks });
    } catch (err) {
      log('api', `提交失败：${(err as Error).message}`, COLORS.red);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/tasks/:id/cancel', (req, res) => {
    res.json({ ok: orch.cancel(req.params.id) });
  });

  app.post('/api/tasks/:id/retry', (req, res) => {
    res.json({ ok: orch.retry(req.params.id) });
  });

  app.post('/api/tasks/:id/rerun', async (req, res) => {
    try {
      const tasks = await orch.rerun(req.params.id);
      if (!tasks.length) return res.status(404).json({ error: 'task not found' });
      res.json({ tasks });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/tasks/:id/feedback', (req, res) => {
    const vote = req.body?.vote === 'down' ? 'down' : req.body?.vote === 'up' ? 'up' : null;
    if (!vote) return res.status(400).json({ error: 'vote 必须是 up 或 down' });
    res.json({ ok: orch.feedback(req.params.id, vote) });
  });

  app.post('/api/approvals/:id', (req, res) => {
    const action = String(req.body?.action ?? '');
    const note = String(req.body?.note ?? '');
    const by = String(req.body?.by ?? 'user');
    if (action === 'approve') return res.json({ ok: orch.approve(req.params.id, by, note) });
    if (action === 'reject') return res.json({ ok: orch.reject(req.params.id, by, note) });
    res.status(400).json({ error: 'action 必须是 approve 或 reject' });
  });

  app.post('/api/autonomy', (req, res) => {
    const mode = String(req.body?.mode ?? '');
    if (!['observe', 'supervised', 'autonomous', 'yolo'].includes(mode)) {
      return res.status(400).json({ error: '非法模式' });
    }
    orch.policy.mode = mode as typeof orch.policy.mode;
    orch.config.autonomy = mode as typeof orch.config.autonomy;
    res.json({ ok: true, mode });
  });

  app.get('/api/memory', (_req, res) => {
    res.json({ facts: orch.memory.all() });
  });

  app.post('/api/memory', (req, res) => {
    const fact = String(req.body?.fact ?? '').trim();
    if (!fact) return res.status(400).json({ error: 'fact 不能为空' });
    orch.memory.add(fact);
    res.json({ ok: true, facts: orch.memory.all() });
  });

  /* ---------------------------------------------------------------- */
  /* 事件流                                                             */
  /* ---------------------------------------------------------------- */

  app.get('/api/events', (req: Request, res: Response) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('snapshot', {
      status: orch.status(),
      tasks: orch.store.listTasks(),
      workers: [...orch.store.workers.values()],
      approvals: orch.store.pendingApprovals(),
      flags: orch.flags(),
    });

    const detach = web.attach({ write: (chunk: string) => res.write(chunk) });
    const offStore = orch.store.subscribe((change) => send('change', change));
    const offRecord = orch.store.onRecord((record) => send('journal', record));
    const offStream = orch.onStream((taskId, delta) => send('token', { taskId, delta }));

    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    heartbeat.unref?.();

    req.on('close', () => {
      clearInterval(heartbeat);
      offStore();
      offRecord();
      offStream();
      detach();
    });
  });

  /* ---------------------------------------------------------------- */
  /* 外部钩子                                                           */
  /* ---------------------------------------------------------------- */

  app.post('/api/hooks/github', async (req, res) => {
    const event = String(req.headers['x-github-event'] ?? 'unknown');
    const payload = req.body ?? {};

    if (event === 'issues' && payload.action === 'opened') {
      const repo = payload.repository?.full_name ?? 'unknown/repo';
      const issue = payload.issue ?? {};
      res.json({ accepted: true });
      await orch.submit(`仓库 ${repo} 的 issue #${issue.number}：${issue.title}\n\n${issue.body ?? ''}`, {
        channel: 'github',
        threadKey: `gh:${repo}:issue:${issue.number}`,
        actor: payload.sender?.login ?? 'github',
        meta: { repo, issue: issue.number },
      });
      return;
    }

    res.json({ accepted: false, event });
  });

  app.post('/api/hooks/feishu', async (req, res) => {
    // 飞书事件订阅的 URL 校验
    if (req.body?.type === 'url_verification') {
      return res.json({ challenge: req.body.challenge });
    }

    const event = req.body?.event ?? {};
    const text: string =
      event.message?.content ? safeTextContent(event.message.content) : String(req.body?.text ?? '');
    const chatId = event.message?.chat_id ?? 'feishu:unknown';

    res.json({ ok: true });
    if (text.trim()) {
      await orch.submit(text, {
        channel: 'feishu',
        threadKey: `feishu:${chatId}`,
        actor: event.sender?.sender_id?.open_id ?? 'feishu-user',
      });
    }
    return;
  });

  /* ---------------------------------------------------------------- */
  /* 静态工作台                                                         */
  /* ---------------------------------------------------------------- */

  const webDir = resolve(process.env.GUYS_WEB_DIR ?? resolve(process.cwd(), 'web'));
  if (existsSync(webDir)) {
    app.use(express.static(webDir, { extensions: ['html'] }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(resolve(webDir, 'index.html'));
    });
  }

  return app;
}

function safeTextContent(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { text?: string };
    return parsed.text ?? '';
  } catch {
    return raw;
  }
}

export function serve(orch: Orchestrator, port = orch.config.serverPort): Promise<{ close: () => void }> {
  const app = createApp(orch);
  return new Promise((resolvePromise) => {
    const server = app.listen(port, () => {
      log('server', `工作台已启动 http://localhost:${port}`, COLORS.green);
      resolvePromise({ close: () => server.close() });
    });
  });
}

export { id, now };
