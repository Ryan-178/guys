import express, { type Request, type Response } from 'express';
import { createServer as createHttpsServer } from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { mediaCapabilities } from '../kernel/media.js';
import { computerCapabilities } from '../runtime/computer.js';
import type { Orchestrator } from '../orchestrator.js';
import { WebSink } from '../channels/web.js';
import { GitHubSink } from '../channels/github.js';
import { FeishuSink } from '../channels/feishu.js';
import { readMount, workspaceOf } from '../runtime/workspace.js';
import { diffSummary, listSnapshots, rollbackTo } from '../runtime/versioning.js';
import { id, log, now, openUrl, COLORS } from '../kernel/util.js';
import { authMiddleware, assertBindSafety, pageBootstrap, resolveAuthToken } from './auth.js';
import { requireRole, tenantMiddleware, tenantOf } from './tenants.js';
import { auditToCsv, auditToJsonl, buildAudit } from '../kernel/audit.js';
import { computeSlo, renderMetrics } from '../kernel/metrics.js';
import { readTodos } from '../tools/todo.js';
import { BUILTIN_COMMANDS } from '../kernel/builtin-commands.js';
import { seaKeys, seaText } from '../kernel/sea.js';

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
  // API 也要防 symlink：任务可以创建链接，startsWith 防不住「父目录是链接」
  let cur = resolve(root);
  for (const part of r.split(sep)) {
    if (!part) continue;
    cur = resolve(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) throw new Error('路径越界：经过符号链接');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
  }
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

/**
 * 退出钩子：无控制台的窗口形态下，用户只能从界面（或 `Guys.exe stop`）让它退出，
 * 所以「怎么关」是一条真实的产品路径，不是附赠。
 */
let shutdownHandler: (() => void) | undefined;

export function onShutdown(fn: (() => void) | undefined): void {
  shutdownHandler = fn;
}

export function createApp(orch: Orchestrator, authToken?: string) {
  const app = express();
  const token = authToken ?? resolveAuthToken(orch.config);
  // GUYS_TENANT：一租户一进程时，这个进程只认这一个租户（硬隔离的落点）
  const pinnedTenant = process.env.GUYS_TENANT?.trim();
  const fallbackTenant = {
    id: pinnedTenant || 'default',
    name: pinnedTenant ? `租户 ${pinnedTenant}` : '本机',
    token,
    role: 'admin' as const,
    createdAt: 0,
  };
  // 鉴权放在静态资源之前：任何 /api/* 请求都必须先过令牌，页面种子只作用于回环
  app.use(pageBootstrap(token));
  app.use(authMiddleware(token, (presented) => Boolean(orch.tenants.byToken(presented))));
  // 鉴权之后补身份：租户决定「能做什么」，令牌决定「能不能进来」
  app.use(tenantMiddleware(orch.tenants, fallbackTenant, token));
  if (pinnedTenant) {
    // 一租户一进程：外来的、属于别的租户的令牌在这里直接拒掉，不给「只读也算进去」的机会
    app.use((req, res, next) => {
      const ctx = tenantOf(req);
      if (ctx.tenant.id !== pinnedTenant) {
        res.status(403).json({ error: `这个实例只服务租户 ${pinnedTenant}`, tenant: ctx.tenant.id });
        return;
      }
      next();
    });
  }
  app.use(requireRole());
  const web = new WebSink();
  orch.use(web).use(new GitHubSink()).use(new FeishuSink());

  // 20MB 音频转 base64 约 26.7MB，JSON 上限必须留出编码膨胀空间
  app.use(express.json({ limit: '36mb' }));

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

  app.post('/api/shutdown', (req, res) => {
    if (!shutdownHandler) return res.status(501).json({ error: '这个实例不支持远程退出' });
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 200) : '界面点击退出';
    res.json({ ok: true, closing: true, reason });
    // 让响应先出去，再关：前端来得及显示「正在退出」
    setTimeout(() => shutdownHandler?.(), 120);
  });

  app.get('/api/models', (_req, res) => {
    res.json({ models: orch.models(), current: { provider: orch.config.provider, model: orch.config.model } });
  });

  app.post('/api/model', (req, res) => {
    const connectionId = typeof req.body?.connectionId === 'string' ? req.body.connectionId : '';
    const pickedModel = typeof req.body?.model === 'string' ? req.body.model : undefined;
    if (connectionId) {
      const activated = orch.activateConnection(connectionId, pickedModel);
      if (!activated.ok) return res.status(400).json(activated);
      return res.json({
        ok: true,
        models: orch.models(),
        current: { provider: orch.config.provider, model: orch.config.model, connectionId },
        contextWindow: orch.contextWindowFor(),
      });
    }
    const provider = String(req.body?.provider ?? '');
    const model = typeof req.body?.model === 'string' ? req.body.model : undefined;
    const result = orch.setModel(provider as never, model);
    if (!result.ok) return res.status(400).json(result);
    res.json({ ...result, models: orch.models(), current: { provider: orch.config.provider, model: orch.config.model } });
  });

  /* ---------------------------------------------------------------- */
  /* 模型连接：独立页面 + 增删改测                                        */
  /* ---------------------------------------------------------------- */

  app.get('/api/connections', (_req, res) => {
    res.json(orch.connectionsView());
  });

  const PROVIDERS = new Set(['deepseek', 'anthropic', 'openai', 'gemini', 'grok', 'zhipu', 'compatible']);
  const PROTOCOLS = new Set(['chat', 'responses', 'messages', 'generateContent']);

  app.post('/api/connections', (req, res) => {
    try {
      if (!PROVIDERS.has(String(req.body?.provider ?? ''))) {
        return res.status(400).json({ error: '不认识的 provider' });
      }
      if (!PROTOCOLS.has(String(req.body?.protocol ?? ''))) {
        return res.status(400).json({ error: '不认识的协议类型' });
      }
      const connection = orch.saveConnection({
        id: typeof req.body?.id === 'string' ? req.body.id : undefined,
        label: String(req.body?.label ?? ''),
        provider: String(req.body?.provider ?? 'compatible') as never,
        protocol: String(req.body?.protocol ?? 'chat') as never,
        baseUrl: String(req.body?.baseUrl ?? ''),
        model: String(req.body?.model ?? ''),
        apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
        models: Array.isArray(req.body?.models) ? req.body.models.map(String) : undefined,
        enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
        preset: typeof req.body?.preset === 'string' ? req.body.preset : undefined,
        note: typeof req.body?.note === 'string' ? req.body.note : undefined,
      });
      res.json({
        connection: orch.connectionsView().connections.find((c) => c.id === connection.id),
        view: orch.connectionsView(),
        activeId: orch.connections.activeConnectionId,
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/connections/:id', (req, res) => {
    try {
      const existing = orch.connections.get(req.params.id);
      if (!existing) return res.status(404).json({ error: '连接不存在' });
      if (req.body?.provider !== undefined && !PROVIDERS.has(String(req.body.provider))) {
        return res.status(400).json({ error: '不认识的 provider' });
      }
      if (req.body?.protocol !== undefined && !PROTOCOLS.has(String(req.body.protocol))) {
        return res.status(400).json({ error: '不认识的协议类型' });
      }
      const connection = orch.saveConnection({
        ...existing,
        id: existing.id,
        label: typeof req.body?.label === 'string' ? req.body.label : existing.label,
        baseUrl: typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : existing.baseUrl,
        model: typeof req.body?.model === 'string' ? req.body.model : existing.model,
        protocol: typeof req.body?.protocol === 'string' ? (req.body.protocol as never) : existing.protocol,
        provider: typeof req.body?.provider === 'string' ? (req.body.provider as never) : existing.provider,
        apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
        models: Array.isArray(req.body?.models) ? req.body.models.map(String) : existing.models,
        enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : existing.enabled,
      });
      res.json({
        connection: orch.connectionsView().connections.find((c) => c.id === connection.id),
        view: orch.connectionsView(),
        activeId: orch.connections.activeConnectionId,
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/connections/:id', (req, res) => {
    const removed = orch.deleteConnection(req.params.id);
    if (!removed) return res.status(404).json({ error: '连接不存在' });
    res.json({ ok: true, view: orch.connectionsView(), activeId: orch.connections.activeConnectionId });
  });

  app.post('/api/connections/:id/activate', (req, res) => {
    const result = orch.activateConnection(req.params.id);
    if (!result.ok) return res.status(400).json(result);
    res.json({
      ...result,
      view: orch.connectionsView(),
      models: orch.models(),
      current: { provider: orch.config.provider, model: orch.config.model },
    });
  });

  app.post('/api/connections/test', async (req, res) => {
    const result = await orch.testConnection({
      id: typeof req.body?.id === 'string' ? req.body.id : undefined,
      baseUrl: String(req.body?.baseUrl ?? ''),
      protocol: String(req.body?.protocol ?? 'chat') as never,
      model: String(req.body?.model ?? ''),
      apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
      record: req.body?.record !== false,
    });
    res.json(result);
  });

  app.post('/api/connections/models', async (req, res) => {
    const result = await orch.fetchConnectionModels({
      id: typeof req.body?.id === 'string' ? req.body.id : undefined,
      baseUrl: String(req.body?.baseUrl ?? ''),
      protocol: String(req.body?.protocol ?? 'chat') as never,
      apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
    });
    res.json(result);
  });

  app.get('/api/flags', (_req, res) => {
    res.json(orch.flags());
  });

  app.post('/api/flags', (req, res) => {
    const patch: { thinking?: boolean; research?: boolean; selfCheck?: boolean } = {};
    if (typeof req.body?.thinking === 'boolean') patch.thinking = req.body.thinking;
    if (typeof req.body?.research === 'boolean') patch.research = req.body.research;
    if (typeof req.body?.selfCheck === 'boolean') patch.selfCheck = req.body.selfCheck;
    res.json(orch.setFlags(patch));
  });

  /* ---------------------------------------------------------------- */
  /* 语音输入                                                           */
  /* ---------------------------------------------------------------- */

  app.get('/api/voice', (_req, res) => {
    res.json({ ...orch.asr.status(), browserFallback: true });
  });

  app.get('/api/voice/diagnose', async (_req, res) => {
    res.json(await orch.asr.diagnose());
  });

  app.post('/api/voice/transcribe', async (req, res) => {
    const audio = typeof req.body?.audio === 'string' ? req.body.audio : '';
    const mime = String(req.body?.mime ?? 'audio/webm');
    const lang = typeof req.body?.lang === 'string' ? req.body.lang : undefined;
    if (!audio) return res.status(400).json({ error: '缺少 audio（base64）' });

    const status = orch.asr.status();
    if (!status.available) return res.status(501).json({ error: status.reason ?? '未配置语音转写服务', available: false });

    try {
      const buf = Buffer.from(audio.replace(/^data:[^;]+;base64,/, ''), 'base64');
      res.json(await orch.transcribe(buf, mime, lang));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /* ---------------------------------------------------------------- */
  /* 提示词优化                                                         */
  /* ---------------------------------------------------------------- */

  app.post('/api/prompt/optimize', async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    const mode = ['concise', 'balanced', 'detailed'].includes(String(req.body?.mode))
      ? (String(req.body.mode) as 'concise' | 'balanced' | 'detailed')
      : 'balanced';
    if (!text) return res.status(400).json({ error: 'text 不能为空' });

    try {
      res.json(await orch.optimize(text, mode));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /* ---------------------------------------------------------------- */
  /* Agent 集群                                                         */
  /* ---------------------------------------------------------------- */

  app.get('/api/clusters', (_req, res) => {
    res.json({ clusters: orch.store.listClusters() });
  });

  app.get('/api/clusters/:id', (req, res) => {
    const cluster = orch.store.clusters.get(req.params.id);
    if (!cluster) return res.status(404).json({ error: 'cluster not found' });
    res.json({ cluster, tasks: orch.clusterTasks(cluster.id) });
  });

  app.post('/api/clusters', async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json({ error: 'text 不能为空' });

    const ids: string[] = Array.isArray(req.body?.attachments) ? req.body.attachments.map(String) : [];
    const attachments = ids.map((i) => orch.getAttachment(i)).filter((a): a is NonNullable<typeof a> => Boolean(a));

    try {
      const out = await orch.formCluster(text, {
        channel: 'http',
        threadKey: String(req.body?.threadKey ?? 'web:cluster'),
        actor: String(req.body?.actor ?? 'user'),
        size: Number(req.body?.size ?? 3),
        attachments,
      });
      res.json(out);
    } catch (err) {
      log('api', `集群创建失败：${(err as Error).message}`, COLORS.red);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* ---------------------------------------------------------------- */
  /* 分布式执行节点                                                      */
  /* ---------------------------------------------------------------- */

  const nodeAuthorized = (req: Request): boolean => {
    const token = orch.config.nodeToken;
    if (!token) return false;
    const header = String(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${token}`);
    const actual = Buffer.from(header);
    // 长度不同直接 false，避免 timingSafeEqual 抛错；长度一致才做常量时间比较
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };

  app.get('/api/nodes', (_req, res) => {
    res.json(orch.nodesSnapshot());
  });

  app.get('/api/sandbox', async (_req, res) => {
    res.json(await orch.sandbox.status());
  });

  /* ---------------------------------------------------------------- */
  /* 仓库挂载 与 工作区版本                                             */
  /* ---------------------------------------------------------------- */

  /* ---------------------------------------------------------------- */
  /* 模型目录（models.dev）                                              */
  /* ---------------------------------------------------------------- */

  /* ---------------------------------------------------------------- */
  /* 租户与权限                                                         */
  /* ---------------------------------------------------------------- */

  app.get('/api/commands', (_req, res) => {
    const builtin = BUILTIN_COMMANDS.map((c) => ({
      name: c.name,
      description: c.description,
      argumentHint: c.argumentHint ?? null,
      source: 'builtin' as const,
    }));
    const custom = orch.slashCommands().map((c) => ({
      name: c.name,
      description: c.description,
      argumentHint: c.argumentHint ?? null,
      source: c.source,
    }));
    res.json({ commands: [...builtin, ...custom] });
  });

  app.get('/api/todos/:taskId', (req, res) => {
    res.json({ taskId: req.params.taskId, items: readTodos(resolve(orch.config.dataDir, 'todos'), req.params.taskId) });
  });

  app.get('/api/tenants', (req, res) => {
    const me = tenantOf(req).tenant;
    res.json({
      current: { id: me.id, name: me.name, role: me.role },
      tenants: orch.tenants.list().map((t) => ({ id: t.id, name: t.name, role: t.role, createdAt: t.createdAt, note: t.note, tokenHint: `${t.token.slice(0, 8)}…` })),
    });
  });

  app.post('/api/tenants', (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    const role = req.body?.role as 'viewer' | 'operator' | 'admin';
    if (!name) return res.status(400).json({ error: '缺少 name' });
    if (!['viewer', 'operator', 'admin'].includes(role)) return res.status(400).json({ error: 'role 只能是 viewer / operator / admin' });
    const tenant = orch.tenants.add({ name, role, note: typeof req.body?.note === 'string' ? req.body.note : undefined });
    // 令牌只在创建时回显一次：之后列表里只有前缀
    res.json({ tenant: { id: tenant.id, name: tenant.name, role: tenant.role, token: tenant.token } });
  });

  app.delete('/api/tenants/:id', (req, res) => {
    if (!orch.tenants.remove(req.params.id)) return res.status(404).json({ error: '没有这个租户' });
    res.status(204).end();
  });

  app.get('/api/mcp', (_req, res) => {
    res.json({
      servers: orch.mcp.status(),
      configs: orch.mcp.configs(),
      tools: orch.mcp.tools().map((t) => t.schema.name),
    });
  });

  app.post('/api/mcp', async (req, res) => {
    const servers = Array.isArray(req.body?.servers) ? req.body.servers : [];
    try {
      const result = await orch.mcp.save(servers);
      res.json({ ...result, servers: orch.mcp.status() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** 逐工具清单：运维页要给每个工具一个「试调用」入口 */
  app.get('/api/mcp/tools', (_req, res) => {
    res.json({ tools: orch.mcp.catalog() });
  });

  /**
   * 手动试调用一个 MCP 工具。
   * 不建任务、不写轨迹之外的东西，但等于「替用户在机器上执行一次工具」，
   * 所以限 admin、限 20 秒，并把结果原样回给界面。
   */
  app.post('/api/mcp/call', async (req, res) => {
    const server = String(req.body?.server ?? '').trim();
    const tool = String(req.body?.tool ?? '').trim();
    if (!server || !tool) return res.status(400).json({ error: '需要 server 与 tool' });
    let args: Record<string, unknown> = {};
    const rawArgs = req.body?.args;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs) as Record<string, unknown>;
      } catch {
        return res.status(400).json({ error: '参数不是合法 JSON' });
      }
    } else if (rawArgs && typeof rawArgs === 'object') {
      args = rawArgs as Record<string, unknown>;
    }
    const started = Date.now();
    const result = await orch.mcp.callDirect(server, tool, args);
    // 手动试调用等同「替人在机器上执行一次工具」，审计里必须留痕
    orch.store.write('mcp.call', {
      server,
      tool,
      ok: result.ok,
      ms: Date.now() - started,
      args: JSON.stringify(args).slice(0, 2000),
      actor: String((req as unknown as { tenant?: { id?: string } }).tenant?.id ?? 'default'),
    });
    res.json({
      ok: result.ok,
      output: result.output,
      ms: Date.now() - started,
      ...(result.data ? { data: result.data } : {}),
    });
  });

  app.post('/api/mcp/reconnect', async (_req, res) => {
    orch.mcp.close();
    await orch.mcp.connectAll();
    res.json({ servers: orch.mcp.status() });
  });

  app.get('/api/hooks', (_req, res) => {
    res.json({ ...orch.hooks.snapshot(), path: orch.hooks.path });
  });

  /* 子 Agent 可选模型（agent.delegate 的 model 参数取值） */
  app.get('/api/subagent-models', (_req, res) => {
    res.json({ models: orch.subagentModels(), default: orch.config.subagentModel || null });
  });

  /* 媒体生成能力（一句话成片依赖的视频/音乐模型与 ffmpeg） */
  app.get('/api/media/status', (_req, res) => {
    res.json(mediaCapabilities(orch.config.media));
  });

  /* computer use：截图 + 键鼠注入的能力探测（不直接执行动作，动作只走任务里的 computer.* 工具与审批） */
  app.get('/api/computer/status', (_req, res) => {
    res.json(computerCapabilities(orch.config.computer));
  });

  /* OpenSky 风格桌面指令：状态 / 本地即时命令 / 审批确认（不经模型） */
  app.get('/api/desktop/status', async (_req, res) => {
    try {
      res.json(await orch.desktop.status());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/desktop/command', async (req, res) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text : '';
      const language = typeof req.body?.language === 'string' ? req.body.language : undefined;
      const voice = req.body?.voice === true;
      res.json(await orch.desktop.handle(text, { language, voice }));
    } catch (err) {
      res.status(500).json({ handled: false, error: (err as Error).message });
    }
  });

  app.post('/api/desktop/confirm', async (req, res) => {
    try {
      const id = typeof req.body?.id === 'string' ? req.body.id : '';
      const allow = req.body?.allow === true;
      res.json(await orch.desktop.confirm(id, allow));
    } catch (err) {
      res.status(500).json({ handled: false, error: (err as Error).message });
    }
  });

  /* execpolicy：命令前缀规则（allow / forbid） */
  app.get('/api/execpolicy', (_req, res) => {
    res.json(orch.execPolicy.snapshot());
  });

  app.post('/api/execpolicy', (req, res) => {
    const rules = orch.execPolicy.save(req.body?.rules ?? []);
    res.json({ rules });
  });

  app.post('/api/hooks', (req, res) => {
    const body = req.body ?? {};
    const result = orch.hooks.save({ preToolUse: body.preToolUse, postToolUse: body.postToolUse });
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(orch.hooks.snapshot());
  });

  /* ---------------------------------------------------------------- */
  /* 审计导出 / 指标 / SLO                                              */
  /* ---------------------------------------------------------------- */

  app.get('/api/audit/export', (req, res) => {
    const format = String(req.query.format ?? 'jsonl') === 'csv' ? 'csv' : 'jsonl';
    const from = req.query.from ? Number(req.query.from) : undefined;
    const to = req.query.to ? Number(req.query.to) : undefined;
    const me = tenantOf(req);
    // 非管理员只能导自己的租户；admin 可以指定 tenant=all 导全部
    const tenantQuery = typeof req.query.tenant === 'string' ? req.query.tenant : undefined;
    const tenant = me.tenant.role === 'admin' ? (tenantQuery === 'all' ? undefined : (tenantQuery ?? me.tenant.id)) : me.tenant.id;
    const rows = buildAudit(orch.store.allRecords(), orch.store.listTasks(), {
      from: Number.isFinite(from) ? from : undefined,
      to: Number.isFinite(to) ? to : undefined,
      taskId: typeof req.query.task === 'string' ? req.query.task : undefined,
      type: typeof req.query.type === 'string' ? req.query.type : undefined,
      tenant,
      limit: Number(req.query.limit) || undefined,
    });
    res.setHeader('content-type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="guys-audit-${now()}.${format === 'csv' ? 'csv' : 'jsonl'}"`);
    res.send(format === 'csv' ? auditToCsv(rows) : auditToJsonl(rows));
  });

  app.get('/api/slo', (_req, res) => {
    res.json(computeSlo(orch.store));
  });

  app.get('/metrics', async (_req, res) => {
    const nodes = orch.nodesSnapshot();
    const sandbox = await orch.sandbox.status();
    res.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(
      renderMetrics({
        store: orch.store,
        sandboxMode: sandbox.mode,
        sandboxHardIsolation: sandbox.mode === 'docker' || sandbox.mode === 'namespace',
        nodes: { total: nodes.total ?? 0, online: nodes.online ?? 0, leases: nodes.leases ?? 0, queued: nodes.queued ?? 0 },
        mcpTools: orch.mcp.tools().length,
        catalogProviders: orch.catalog.status().providers,
        startedAt: orch.statusStartedAt(),
      }),
    );
  });

  /* ---------------------------------------------------------------- */
  /* 用量与成本                                                         */
  /* ---------------------------------------------------------------- */

  app.get('/api/usage', (req, res) => {
    const days = Number(req.query.days ?? 30);
    const summary = orch.usage.summary(Number.isFinite(days) ? days : 30);
    res.json({
      ...summary,
      // 订阅套餐（token plan）也按目录价估算：面板上这些数字是「值多少钱」，不是「账单」
      basis: '目录价估算（models.dev）',
      recent: orch.usage.recent(20),
    });
  });

  /* ---------------------------------------------------------------- */
  /* 技能（Skills）                                                     */
  /* ---------------------------------------------------------------- */

  app.get('/api/skills', (_req, res) => {
    const skills = orch.skills.list();
    res.json({
      skills,
      total: skills.length,
      enabled: skills.filter((s) => s.enabled).length,
      builtin: skills.filter((s) => s.source === 'builtin').length,
    });
  });

  app.get('/api/skills/:slug', (req, res) => {
    const content = orch.skills.get(req.params.slug);
    if (!content) return res.status(404).json({ error: '没有这个技能' });
    res.json(content);
  });

  /**
   * 安装：三种输入都收。
   * - `{ path }`：服务器本地目录（含 SKILL.md），适合开发者
   * - `{ zip }`：base64 的 zip，覆盖网页里拖包/选包
   * - `{ text, name }`：直接贴一段 SKILL.md
   * base64 是刻意选的：不引 multipart 依赖，且前端 FileReader 两行就能拿到。
   */
  app.post('/api/skills', (req, res) => {
    const body = (req.body ?? {}) as { path?: unknown; zip?: unknown; text?: unknown; name?: unknown };
    const path = typeof body.path === 'string' ? body.path.trim() : '';
    const text = typeof body.text === 'string' ? body.text : '';
    const zip = typeof body.zip === 'string' ? body.zip : '';
    const name = typeof body.name === 'string' ? body.name : '';
    if (!path && !text && !zip) return res.status(400).json({ error: '需要 path / zip / text 之一' });
    try {
      const meta = orch.skills.install({
        dir: path || undefined,
        text: text || undefined,
        zip: zip ? Buffer.from(zip.replace(/^data:[^,]+,/, ''), 'base64') : undefined,
        slug: name || undefined,
      });
      res.status(201).json({ skill: meta });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/skills/:slug', (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    if (!orch.skills.setEnabled(req.params.slug, enabled)) return res.status(404).json({ error: '没有这个技能' });
    res.json({ ok: true, slug: req.params.slug, enabled });
  });

  app.delete('/api/skills/:slug', (req, res) => {
    if (!orch.skills.remove(req.params.slug)) return res.status(404).json({ error: '没有这个技能' });
    res.json({ ok: true, slug: req.params.slug });
  });

  app.get('/api/catalog/status', (_req, res) => {
    res.json({ ...orch.catalog.status(), digest: orch.catalog.digest() });
  });

  app.get('/api/catalog/providers', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const limit = Math.min(2000, Number(req.query.limit) || 500);
    // 只回传连接页要用的字段：不要把几百个模型的完整能力位都推给前端
    const providers = orch.catalog.providers(q, limit).map((p) => ({
      id: p.id,
      name: p.name,
      env: p.env,
      api: p.api,
      doc: p.doc,
      models: p.models.slice(0, 400).map((m) => ({
        id: m.id,
        name: m.name,
        cost: m.cost,
        context: m.limit?.context,
        toolCall: m.toolCall,
        reasoning: m.reasoning,
        status: m.status,
      })),
    }));
    res.json({ providers });
  });

  app.get('/api/catalog/price', (req, res) => {
    const model = String(req.query.model ?? '');
    if (!model) return res.status(400).json({ error: '缺少 model' });
    const provider = typeof req.query.provider === 'string' ? req.query.provider : undefined;
    res.json({
      model,
      cost: orch.catalog.price(model, provider) ?? null,
      context: orch.catalog.contextWindow(model, provider) ?? null,
    });
  });

  app.post('/api/catalog/sync', async (req, res) => {
    const url = typeof req.body?.url === 'string' ? req.body.url : undefined;
    const result = await orch.catalog.sync(url ? { url } : {});
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.get('/api/repos', (_req, res) => {
    res.json({ repos: orch.repos.list() });
  });

  app.post('/api/repos', (req, res) => {
    const path = typeof req.body?.path === 'string' ? req.body.path : '';
    const result = orch.repos.add({ path, name: req.body?.name, branch: req.body?.branch });
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json({ repo: result.repo });
  });

  app.delete('/api/repos/:id', (req, res) => {
    const removed = orch.repos.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: '没有这个仓库' });
    res.status(204).end();
  });

  app.get('/api/tasks/:id/snapshots', async (req, res) => {
    const task = orch.store.tasks.get(req.params.id);
    if (!task) return res.status(404).json({ error: '任务不存在' });
    const dir = workspaceOf(orch.config.dataDir, task);
    res.json({
      workspace: dir,
      mount: await readMount(dir),
      snapshots: listSnapshots(dir, 40),
      diff: diffSummary(dir),
    });
  });

  app.post('/api/tasks/:id/rollback', async (req, res) => {
    const task = orch.store.tasks.get(req.params.id);
    if (!task) return res.status(404).json({ error: '任务不存在' });
    const sha = typeof req.body?.sha === 'string' ? req.body.sha : '';
    const dir = workspaceOf(orch.config.dataDir, task);
    const result = rollbackTo(dir, sha);
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  });

  app.get('/api/sandbox/diagnose', async (_req, res) => {
    res.json(await orch.sandbox.diagnose());
  });

  app.post('/api/nodes/register', (req, res) => {
    if (!nodeAuthorized(req)) return res.status(401).json({ error: '节点令牌不正确' });
    try {
      const node = orch.registerNode(
        {
          name: String(req.body?.name ?? 'node'),
          capacity: Number(req.body?.capacity ?? 1),
          labels: Array.isArray(req.body?.labels) ? req.body.labels.map(String) : [],
          version: req.body?.version ? String(req.body.version) : undefined,
          sandbox: req.body?.sandbox ? String(req.body.sandbox) : undefined,
        },
        typeof req.body?.token === 'string' ? req.body.token : orch.config.nodeToken,
      );
      res.json({ nodeId: node.id, name: node.name, capacity: node.capacity });
    } catch (err) {
      res.status(403).json({ error: (err as Error).message });
    }
  });

  app.post('/api/nodes/:id/claim', async (req, res) => {
    if (!nodeAuthorized(req)) return res.status(401).json({ error: '节点令牌不正确' });
    if (!orch.nodes?.get(req.params.id)) return res.status(404).json({ error: '节点未注册' });
    const lease = await orch.claimLease(
      req.params.id,
      Number(req.body?.free ?? 1),
      Number(req.body?.waitMs ?? 20_000),
    );
    if (!lease) return res.status(204).end();
    res.json(lease);
  });

  app.post('/api/nodes/:id/heartbeat', (req, res) => {
    if (!nodeAuthorized(req)) return res.status(401).json({ error: '节点令牌不正确' });
    const running = Array.isArray(req.body?.running) ? req.body.running.map(String) : [];
    res.json(orch.nodeHeartbeat(req.params.id, running));
  });

  app.post('/api/nodes/:id/events', (req, res) => {
    if (!nodeAuthorized(req)) return res.status(401).json({ error: '节点令牌不正确' });
    const events = Array.isArray(req.body?.events) ? req.body.events.slice(0, 200) : [];
    try {
      orch.applyNodeEvents(req.params.id, String(req.body?.leaseId ?? ''), events);
      res.json({ ok: true });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  app.post('/api/nodes/:id/result', (req, res) => {
    if (!nodeAuthorized(req)) return res.status(401).json({ error: '节点令牌不正确' });
    const state = req.body?.state === 'done' ? 'done' : 'failed';
    try {
      orch.completeNodeLease(req.params.id, {
        leaseId: String(req.body?.leaseId ?? ''),
        state,
        result: req.body?.result,
        error: req.body?.error,
        failureKind: req.body?.failureKind,
        usage: req.body?.usage,
        selfCheck: req.body?.selfCheck,
        files: Array.isArray(req.body?.files) ? req.body.files.slice(0, 400) : [],
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  app.get('/api/nodes/:id/approvals', async (req, res) => {
    if (!nodeAuthorized(req)) return res.status(401).json({ error: '节点令牌不正确' });
    const approvalId = String(req.query.approval ?? '');
    if (!approvalId) return res.status(400).json({ error: '缺少 approval' });
    const decision = await orch.nodeDecision(req.params.id, approvalId, Number(req.query.wait ?? 25_000));
    res.json({ decision: decision ?? null });
  });

  /* ---------------------------------------------------------------- */
  /* 触发器：cron / watch(fs、ci、github issue) / webhook                 */
  /* ---------------------------------------------------------------- */

  app.get('/api/triggers', (_req, res) => {
    res.json({ triggers: [...orch.store.triggers.values()] });
  });

  app.post('/api/triggers', (req, res) => {
    const kind = String(req.body?.kind ?? 'watch');
    const spec = String(req.body?.spec ?? '').trim();
    const goal = String(req.body?.goal ?? '').trim();
    if (!['cron', 'watch', 'webhook'].includes(kind)) return res.status(400).json({ error: 'kind 必须是 cron / watch / webhook' });
    if (!spec || !goal) return res.status(400).json({ error: 'spec 与 goal 都不能为空' });

    const trigger = orch.scheduler.add({
      id: id('trg'),
      kind: kind as 'cron' | 'watch' | 'webhook',
      spec,
      title: String(req.body?.title ?? goal).slice(0, 60),
      goal,
      priority: Math.max(0, Math.min(3, Number(req.body?.priority ?? 2))),
      enabled: true,
      lastFiredAt: undefined,
    });
    res.json({ trigger });
  });

  app.post('/api/triggers/:id/toggle', (req, res) => {
    const trigger = orch.store.triggers.get(req.params.id);
    if (!trigger) return res.status(404).json({ error: 'trigger not found' });
    const enabled = req.body?.enabled === undefined ? !trigger.enabled : Boolean(req.body.enabled);
    orch.store.write('trigger.updated', { id: trigger.id, enabled });
    res.json({ trigger: orch.store.triggers.get(trigger.id) });
  });

  app.get('/api/tasks', (req, res) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const me = tenantOf(req).tenant.id;
    const tasks = orch.store
      .listTasks()
      .filter((t) => !state || t.state === state)
      // 多租户时只看自己的任务；历史任务没有 tenant 字段，归默认租户
      .filter((t) => (t.tenant ?? 'default') === me)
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
    const root = workspaceOf(orch.config.dataDir, task);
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

    const root = workspaceOf(orch.config.dataDir, task);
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

    const conversationId = typeof req.body?.conversationId === 'string' && req.body.conversationId ? req.body.conversationId : undefined;
    if (conversationId && !orch.store.conversations.get(conversationId)) {
      return res.status(404).json({ error: '会话不存在或已被删除' });
    }

    const eventOpts = {
      channel,
      threadKey,
      actor: String(req.body?.actor ?? 'user'),
      meta: {
        ...(attachments.length ? { attachments } : {}),
        ...(conversationId ? { conversationId } : {}),
        // 仓库 id 只是登记表里的引用：任务拿不到任意路径，只能挂工作台登记过的仓库
        ...(typeof req.body?.repo === 'string' && req.body.repo ? { repo: req.body.repo } : {}),
        ...(req.body?.repoMode === 'copy' ? { repoMode: 'copy' } : {}),
        // 租户由服务端决定，不接受客户端自报：否则谁都能把任务挂到别人名下
        tenant: tenantOf(req).tenant.id,
      },
    };
    try {
      // 内置命令（/plan /compact /context /init /memory /rewind /permissions /help）直接执行，不发给模型
      const builtin = await orch.executeBuiltin(text, eventOpts);
      if (builtin.handled) return res.json(builtin);
      const tasks = await orch.submit(text, eventOpts);
      const convId = tasks[0]?.conversationId;
      const conversation = convId ? orch.store.conversations.get(convId) : undefined;
      res.json({ tasks, conversation });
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

  /* ---------------------------------------------------------------- */
  /* 会话：续聊靠 /api/tasks + conversationId；这里管归档与永久删除        */
  /* ---------------------------------------------------------------- */

  app.get('/api/conversations', (_req, res) => {
    res.json({
      conversations: orch.store.listConversations().map((c) => ({
        ...c,
        tasks: orch.store.tasksOfConversation(c.id),
      })),
    });
  });

  app.post('/api/conversations/:id/archive', (req, res) => {
    const archived = req.body?.archived !== false;
    const conversation = orch.archiveConversation(req.params.id, archived);
    if (!conversation) return res.status(404).json({ error: '会话不存在' });
    res.json({ ok: true, conversation });
  });

  app.delete('/api/conversations/:id', (req, res) => {
    const ok = orch.deleteConversation(req.params.id);
    if (!ok) return res.status(404).json({ error: '会话不存在' });
    res.json({ ok: true, deleted: req.params.id });
  });

  /* ---------------------------------------------------------------- */
  /* 应用内更新：检查 / 下载 / 安装                                       */
  /* ---------------------------------------------------------------- */

  app.get('/api/update', (_req, res) => {
    res.json(orch.updateState());
  });

  app.post('/api/update/check', async (_req, res) => {
    res.json(await orch.checkUpdate());
  });

  app.post('/api/update/download', (_req, res) => {
    const state = orch.updateState();
    if (!state.hasUpdate || !state.assetUrl) {
      return res.status(400).json({ ...state, error: '还没有可下载的更新，请先检查更新' });
    }
    if (state.state !== 'downloading') void orch.downloadUpdate();
    res.json({ started: true, ...orch.updateState() });
  });

  app.post('/api/update/install', (req, res) => {
    const result = orch.installUpdate();
    res.json({ ...result, state: orch.updateState() });
    if (result.ok && shutdownHandler) {
      // 给响应留一点时间发出去；Windows 安装器会先结束旧进程再覆盖安装
      setTimeout(() => shutdownHandler?.(), Number(req.body?.delayMs ?? 800));
    }
  });

  app.post('/api/approvals/:id', (req, res) => {
    const action = String(req.body?.action ?? '');
    const note = String(req.body?.note ?? '');
    const by = String(req.body?.by ?? 'user');
    if (action === 'approve') {
      const remembered = req.body?.remember === true ? orch.rememberApproval(req.params.id) : null;
      return res.json({ ok: orch.approve(req.params.id, by, note), ...(remembered ? { remembered } : {}) });
    }
    if (action === 'reject') return res.json({ ok: orch.reject(req.params.id, by, note) });
    res.status(400).json({ error: 'action 必须是 approve 或 reject' });
  });

  /* ---------------------------------------------------------------- */
  /* 权限规则：用户级 + 项目级 allow / ask / deny                        */
  /* ---------------------------------------------------------------- */

  app.get('/api/permissions', (req, res) => {
    const convId = typeof req.query.conversationId === 'string' ? req.query.conversationId : '';
    const conv = convId ? orch.store.conversations.get(convId) : undefined;
    const workspace = conv?.workspace ?? (typeof req.query.workspace === 'string' && req.query.workspace ? req.query.workspace : undefined);
    res.json({ rules: orch.permissions.entries(workspace), merged: orch.permissions.merged(workspace) });
  });

  app.post('/api/permissions', (req, res) => {
    const behavior = String(req.body?.behavior ?? '') as 'allow' | 'ask' | 'deny';
    const rule = String(req.body?.rule ?? '').trim();
    const scope = req.body?.scope === 'project' ? 'project' : 'user';
    const conv = typeof req.body?.conversationId === 'string' ? orch.store.conversations.get(req.body.conversationId) : undefined;
    const workspace = conv?.workspace ?? (typeof req.body?.workspace === 'string' && req.body.workspace ? req.body.workspace : undefined);
    const out = orch.permissions.add(behavior, rule, { scope, workspace });
    if (!out.ok) return res.status(400).json({ error: out.error ?? '规则不合法' });
    res.json({ ok: true, rule: out.rule, rules: orch.permissions.entries(workspace) });
  });

  app.delete('/api/permissions', (req, res) => {
    const behavior = String(req.body?.behavior ?? '') as 'allow' | 'ask' | 'deny';
    const rule = String(req.body?.rule ?? '').trim();
    const scope = req.body?.scope === 'project' ? 'project' : 'user';
    const conv = typeof req.body?.conversationId === 'string' ? orch.store.conversations.get(req.body.conversationId) : undefined;
    const workspace = conv?.workspace ?? (typeof req.body?.workspace === 'string' && req.body.workspace ? req.body.workspace : undefined);
    const ok = orch.permissions.remove(behavior, rule, { scope, workspace });
    res.json({ ok, rules: orch.permissions.entries(workspace) });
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
    res.json({
      facts: orch.memory.all(),
      items: orch.memory.list().map(publicFact),
      vectors: orch.memory.vectorStatus(),
    });
  });

  app.post('/api/memory', (req, res) => {
    const fact = String(req.body?.fact ?? req.body?.text ?? '').trim();
    if (!fact) return res.status(400).json({ error: 'fact 不能为空' });
    const tags = Array.isArray(req.body?.tags) ? (req.body.tags as unknown[]).map(String) : [];
    const created = orch.memory.add(fact, { tags });
    res.json({ ok: Boolean(created), facts: orch.memory.all(), items: orch.memory.list().map(publicFact) });
  });

  app.delete('/api/memory/:id', (req, res) => {
    const removed = orch.memory.forget(req.params.id);
    res.json({ ok: removed > 0, removed, items: orch.memory.list().map(publicFact) });
  });

  app.get('/api/dataset', (_req, res) => {
    res.json(orch.dataset());
  });

  app.post('/api/dataset/consent', (req, res) => {
    const consent = Boolean(req.body?.consent);
    orch.setDatasetConsent(consent, req.body?.notice !== false);
    res.json({ ok: true, ...orch.dataset() });
  });

  app.post('/api/dataset/export', (_req, res) => {
    const result = orch.exportDataset();
    if (!result.ok) return res.status(400).json(result);
    res.json({ ...result, stats: orch.dataset().stats });
  });

  app.get('/api/costs', (_req, res) => {
    res.json(orch.costSummary());
  });

  /** 记忆检索预览：界面上点一下就能看到「这句话会带哪些记忆进去」 */
  app.get('/api/memory/recall', (req, res) => {
    const q = String(req.query.q ?? '');
    res.json({ query: q, hits: orch.memory.recall(q, 6).map(publicFact) });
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
      clusters: orch.store.listClusters(),
      conversations: orch.store.listConversations(),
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

  /* ---------------------------------------------------------------- */
  /* 通用告警钩子：监控 / CI / 任何能发 HTTP 的东西都能叫醒 Guys           */
  /* ---------------------------------------------------------------- */

  app.post('/api/alerts/:token', async (req, res) => {
    const token = req.params.token;
    const configured = orch.config.alertToken;
    const fromTrigger = [...orch.store.triggers.values()].some((t) => t.kind === 'webhook' && t.spec === token);
    if (!fromTrigger && (!configured || token !== configured)) {
      return res.status(403).json({ error: '告警令牌不正确' });
    }

    const title = String(req.body?.title ?? '外部告警').slice(0, 80);
    const text = String(req.body?.text ?? req.body?.message ?? '').slice(0, 4000);
    const priority = Math.max(0, Math.min(3, Number(req.body?.priority ?? 2)));
    res.json({ accepted: true });

    await orch.submit(`${title}\n\n${text}`.trim(), {
      channel: 'system',
      threadKey: `alert:${token}`,
      actor: 'alert',
      meta: { alert: title, priority },
    }).catch(() => undefined);
  });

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
  const embeddedWeb = embeddedWebFiles();
  if (embeddedWeb.size > 0) {
    // 单文件 exe：页面在二进制里，没有 web/ 目录可读
    for (const [path, file] of embeddedWeb) {
      app.get(path, (_req, res) => res.type(file.mime).send(file.body));
    }
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const index = embeddedWeb.get('/index.html');
      if (!index) return next();
      res.type('html').send(index.body);
    });
  } else if (existsSync(webDir)) {
    app.use(express.static(webDir, { extensions: ['html'] }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(resolve(webDir, 'index.html'));
    });
  }

  return app;
}

/** SEA 里以 web/ 开头的资产 → 路由表；普通运行时返回空 Map */
function embeddedWebFiles(): Map<string, { body: string; mime: string }> {
  const out = new Map<string, { body: string; mime: string }>();
  for (const key of seaKeys()) {
    if (!key.startsWith('web/')) continue;
    const text = seaText(key);
    if (text === null) continue;
    const path = `/${key.slice(4)}`;
    out.set(path, { body: text, mime: mimeFor(path) });
  }
  // 静态页面的友好路径：/connections → connections.html（和 express.static 的 extensions 行为一致）
  for (const [path, file] of [...out]) {
    if (path.endsWith('.html')) {
      const alias = path.slice(0, -5);
      if (!out.has(alias)) out.set(alias, file);
    }
  }
  return out;
}

function mimeFor(path: string): string {
  if (path.endsWith('.html')) return 'html';
  if (path.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  if (path.endsWith('.json')) return 'application/json; charset=utf-8';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.webmanifest')) return 'application/manifest+json';
  if (path.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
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
  // 绑非回环地址又没有令牌时这里会抛错：故意让启动失败，而不是默默开一个无鉴权端口
  const { host, token } = assertBindSafety(orch.config);
  const app = createApp(orch, token);
  return new Promise((resolvePromise, rejectPromise) => {
    const display = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    const tls = orch.config.tlsCert && orch.config.tlsKey ? {
      cert: readFileSync(orch.config.tlsCert!, 'utf8'),
      key: readFileSync(orch.config.tlsKey!, 'utf8'),
      minVersion: 'TLSv1.2' as const,
    } : undefined;

    const onListening = () => {
      log('server', `工作台已启动 ${tls ? 'https' : 'http'}://${display}:${port}`, COLORS.green);
      if (process.env.GUYS_OPEN === '1') {
        const url = `${tls ? 'https' : 'http'}://${display}:${port}/`;
        openUrl(url);
        log('server', `已在浏览器打开 ${url}；没弹出来就手动访问它（GUYS_OPEN=0 可关闭自动打开）`, COLORS.dim);
      }
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        const transport = tls ? 'https 已启用' : '当前是 http，节点令牌会明文过网；建议配 GUYS_TLS_CERT / GUYS_TLS_KEY';
        log('server', `监听 ${host}：访问需要令牌（见 ${orch.config.dataDir}/auth-token）；${transport}`, COLORS.yellow);
      }
      resolvePromise({ close: () => server.close() });
    };

    const server = tls
      ? createHttpsServer(tls, app).listen(port, host, onListening)
      : app.listen(port, host, onListening);
    server.on('error', rejectPromise);
  });
}

export { id, now };


/** 向量是内部数据（384 个浮点），API 不往界面上倒；只给可展示的字段 */
function publicFact(fact: {
  id: string;
  text: string;
  tags: string[];
  taskId?: string;
  createdAt: number;
  lastUsedAt?: number;
  hits: number;
}) {
  return {
    id: fact.id,
    text: fact.text,
    tags: fact.tags,
    taskId: fact.taskId,
    createdAt: fact.createdAt,
    lastUsedAt: fact.lastUsedAt,
    hits: fact.hits,
  };
}
