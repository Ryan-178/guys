import express, { type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Orchestrator } from '../orchestrator.js';
import { WebSink } from '../channels/web.js';
import { GitHubSink } from '../channels/github.js';
import { FeishuSink } from '../channels/feishu.js';
import { id, log, now, COLORS } from '../kernel/util.js';

export function createApp(orch: Orchestrator) {
  const app = express();
  const web = new WebSink();
  orch.use(web).use(new GitHubSink()).use(new FeishuSink());

  app.use(express.json({ limit: '2mb' }));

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

  /* ---------------------------------------------------------------- */
  /* 动作                                                               */
  /* ---------------------------------------------------------------- */

  app.post('/api/tasks', async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json({ error: 'text 不能为空' });

    const channel = (req.body?.channel ?? 'http') as 'http' | 'feishu' | 'github';
    const threadKey = String(req.body?.threadKey ?? `${channel}:main`);

    try {
      const tasks = await orch.submit(text, { channel, threadKey, actor: String(req.body?.actor ?? 'user') });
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
    });

    const detach = web.attach({ write: (chunk: string) => res.write(chunk) });
    const offStore = orch.store.subscribe((change) => send('change', change));
    const offStream = orch.onStream((taskId, delta) => send('token', { taskId, delta }));

    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    heartbeat.unref?.();

    req.on('close', () => {
      clearInterval(heartbeat);
      offStore();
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
