import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { log, COLORS } from '../kernel/util.js';
import type { RiskLevel, Tool, ToolContext, ToolResult } from '../types.js';

/**
 * MCP（Model Context Protocol）客户端。
 *
 * 为什么必须有：Claude Code 的生态基本长在 MCP 上 —— GitHub、数据库、浏览器、
 * 内部系统，都是一个个 MCP server。没有 MCP 的 agent 只能用它自带的工具；
 * 有了 MCP，接一个新的外部能力不需要改 Guys 一行代码。
 *
 * 支持两种传输：
 * - `stdio`：拉起一个子进程，按 JSON-RPC 2.0 行协议通信（最常见）；
 * - `http`：POST JSON-RPC（Streamable HTTP），适合托管型 server。
 *
 * 安全取向：
 * - MCP 工具一律按 `risk: 'medium'` 起步，走 Policy 闸口，不会被当成只读工具悄悄执行；
 * - 工具名统一改成 `mcp__<server>__<tool>`，避免和内置工具撞名（撞名等于覆盖策略）；
 * - server 进程只继承清洗后的环境变量，不把 API Key 递进去。
 */

export interface McpServerConfig {
  name: string;
  /** 缺省 stdout */
  type?: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  /** 该 server 的工具风险等级，默认 medium */
  risk?: RiskLevel;
  /** 只暴露这些工具（不填=全部） */
  allow?: string[];
}

export interface McpToolInfo {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface McpServerStatus {
  name: string;
  type: 'stdio' | 'http';
  connected: boolean;
  tools: number;
  error?: string;
  pid?: number;
}

const PROTOCOL_VERSION = '2025-06-18';
const CALL_TIMEOUT_MS = 60_000;

/** 环境变量黑名单：MCP server 不该看到工作台的模型 Key */
const SECRET_ENV = /^(.*_(API_KEY|TOKEN|SECRET|PASSWORD)|ANTHROPIC_.*|OPENAI_.*|DEEPSEEK_.*|GEMINI_.*|XAI_.*|GH_TOKEN|GITHUB_TOKEN|AWS_.*|GUYS_(ASR|SEARCH)_KEY)$/i;

function sanitizedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SECRET_ENV.test(k)) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

interface RpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

export class McpServer {
  readonly config: McpServerConfig;
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private buffer = '';
  tools: McpToolInfo[] = [];
  error = '';
  connected = false;

  constructor(config: McpServerConfig) {
    this.config = { risk: 'medium', ...config };
  }

  get type(): 'stdio' | 'http' {
    return this.config.type ?? 'stdio';
  }

  status(): McpServerStatus {
    return {
      name: this.config.name,
      type: this.type,
      connected: this.connected,
      tools: this.tools.length,
      ...(this.error ? { error: this.error } : {}),
      ...(this.child?.pid ? { pid: this.child.pid } : {}),
    };
  }

  async connect(): Promise<boolean> {
    if (this.connected) return true;
    this.error = '';
    try {
      if (this.type === 'http') {
        if (!this.config.url) throw new Error('http 类型缺少 url');
      } else {
        if (!this.config.command) throw new Error('stdio 类型缺少 command');
        this.child = spawn(this.config.command, this.config.args ?? [], {
          cwd: this.config.cwd,
          env: sanitizedEnv(this.config.env),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.child.on('exit', (code) => {
          this.connected = false;
          this.error = `server 退出（code ${code}）`;
          this.failAll(new Error(this.error));
        });
        this.child.on('error', (err) => {
          this.connected = false;
          this.error = err.message;
          this.failAll(err);
        });
        this.child.stdout.setEncoding('utf8');
        this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
        this.child.stderr.setEncoding('utf8');
        this.child.stderr.on('data', (chunk: string) => {
          const line = String(chunk).trim();
          if (line) log('mcp', `${this.config.name}: ${line.slice(0, 200)}`, COLORS.gray);
        });
      }

      await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        clientInfo: { name: 'guys', version: '0.9' },
      });
      await this.notify('notifications/initialized', {});
      const list = (await this.request('tools/list', {})) as { tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }> };
      this.tools = (list.tools ?? [])
        .filter((t): t is { name: string } & typeof t => typeof t.name === 'string')
        .filter((t) => !this.config.allow || this.config.allow.includes(t.name))
        .map((t) => ({
          name: t.name,
          description: t.description ?? '',
          parameters: t.inputSchema ?? { type: 'object', properties: {} },
        }));
      this.connected = true;
      return true;
    } catch (err) {
      this.error = (err as Error).message;
      this.connected = false;
      this.child?.kill('SIGKILL');
      this.child = undefined;
      return false;
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    // stdio 传输是「一行一条 JSON」；也有 server 会不带换行直接写，容错处理缓冲里的多个对象
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.dispatch(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private dispatch(line: string): void {
    let msg: RpcResponse;
    try {
      msg = JSON.parse(line) as RpcResponse;
    } catch {
      return; // 非 JSON 的行（某些 server 的日志）直接忽略
    }
    if (typeof msg.id !== 'number') return; // 通知，不需要回应
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    clearTimeout(waiter.timer);
    if (msg.error) waiter.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    else waiter.resolve(msg.result);
  }

  private failAll(err: Error): void {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0' as const, id, method, params };
    if (this.type === 'http') {
      if (!this.config.url) throw new Error('http 类型缺少 url');
      const res = await fetch(this.config.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.config.headers ?? {}) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
      const text = await res.text();
      // Streamable HTTP 可能回 SSE 格式，取最后一条 data: 里的 JSON
      const jsonLine = text.includes('data:') ? (text.split('\n').filter((l) => l.startsWith('data:')).pop() ?? '').slice(5) : text;
      const parsed = JSON.parse(jsonLine) as RpcResponse;
      if (parsed.error) throw new Error(`${parsed.error.code}: ${parsed.error.message}`);
      return parsed.result;
    }
    if (!this.child) throw new Error('server 未启动');
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`MCP 调用超时：${method}`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.child!.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  private async notify(method: string, params: unknown): Promise<void> {
    if (this.type === 'http') return; // 通知对 http 传输可选，跳过
    if (!this.child) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.request('tools/call', { name, arguments: args });
  }

  close(): void {
    this.connected = false;
    this.child?.kill('SIGTERM');
    setTimeout(() => this.child?.kill('SIGKILL'), 3_000).unref?.();
    this.child = undefined;
  }
}

/** 把 MCP 返回的 content 数组压成一段文本（同时保留结构化结果） */
export function flattenMcpResult(result: unknown): ToolResult {
  const r = result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean; structuredContent?: unknown };
  const text = (r?.content ?? [])
    .map((c) => (c.type === 'text' ? (c.text ?? '') : c.type ? `[${c.type}]` : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  return {
    ok: !r?.isError,
    output: text || (r ? JSON.stringify(r).slice(0, 4000) : '(空结果)'),
    ...(r?.structuredContent ? { data: { structured: r.structuredContent } } : {}),
  };
}

export class McpRegistry {
  private readonly file: string;
  readonly servers: McpServer[] = [];
  private toolCache: Tool[] = [];

  constructor(dataDir: string) {
    this.file = resolve(dataDir, 'mcp.json');
    mkdirSync(dataDir, { recursive: true });
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { servers?: McpServerConfig[] };
      for (const cfg of parsed.servers ?? []) {
        if (!cfg || typeof cfg.name !== 'string') continue;
        if (cfg.enabled === false) continue;
        this.servers.push(new McpServer(cfg));
      }
    } catch (err) {
      log('mcp', `mcp.json 解析失败：${(err as Error).message}`, COLORS.yellow);
    }
  }

  status(): McpServerStatus[] {
    return this.servers.map((s) => s.status());
  }

  /**
   * 逐个工具的可调用清单：界面要能「点一下试试」，就得知道
   * 每个工具属于哪个 server、原始名字（不是 mcp__ 前缀的暴露名）、参数 schema。
   */
  catalog(): Array<{
    server: string;
    connected: boolean;
    name: string;
    exposed: string;
    description: string;
    parameters: Record<string, unknown>;
    risk: RiskLevel;
  }> {
    const out: ReturnType<McpRegistry['catalog']> = [];
    for (const server of this.servers) {
      for (const info of server.tools) {
        out.push({
          server: server.config.name,
          connected: server.connected,
          name: info.name,
          exposed: `mcp__${server.config.name}__${info.name}`.replace(/[^\w.-]/g, '_'),
          description: info.description,
          parameters: info.parameters,
          risk: server.config.risk ?? 'medium',
        });
      }
    }
    return out;
  }

  /**
   * 手动试调用一个工具（运维页用）。
   * 不走任务、不走审批，但要求 admin —— 它等同于「直接对别人的机器执行一次工具」。
   * 超时是硬的：MCP server 卡住不能让 HTTP 请求跟着卡住。
   */
  async callDirect(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<ToolResult> {
    const server = this.servers.find((s) => s.config.name === serverName);
    if (!server) return { ok: false, output: `没有这个 MCP server：${serverName}` };
    if (!server.connected) return { ok: false, output: `${serverName} 当前未连接` };
    if (!server.tools.some((t) => t.name === toolName)) {
      return { ok: false, output: `${serverName} 没有这个工具：${toolName}` };
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<ToolResult>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout({ ok: false, output: `调用超时（${timeoutMs} ms）` }), timeoutMs);
    });
    try {
      const result = await Promise.race([server.callTool(toolName, args), timeout]);
      return flattenMcpResult(result);
    } catch (err) {
      return { ok: false, output: `MCP 调用失败：${(err as Error).message}` };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 已保存的配置原文：界面要显示「连的是什么」，而 status 只有连接结果 */
  configs(): McpServerConfig[] {
    if (!existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { servers?: McpServerConfig[] };
      return (parsed.servers ?? []).filter((s) => s && typeof s.name === 'string');
    } catch {
      return [];
    }
  }

  /** 依次连接；单个 server 失败不影响其它，也不影响工作台启动 */
  async connectAll(): Promise<void> {
    for (const server of this.servers) {
      const ok = await server.connect();
      if (ok) log('mcp', `已连接 ${server.config.name}（${server.tools.length} 个工具）`, COLORS.green);
      else log('mcp', `连接 ${server.config.name} 失败：${server.error}`, COLORS.yellow);
    }
    this.rebuildTools();
  }

  private rebuildTools(): void {
    const tools: Tool[] = [];
    for (const server of this.servers) {
      if (!server.connected) continue;
      const risk: RiskLevel = server.config.risk ?? 'medium';
      for (const info of server.tools) {
        const exposed = `mcp__${server.config.name}__${info.name}`.replace(/[^\w.-]/g, '_');
        tools.push({
          schema: {
            name: exposed,
            description: `[MCP:${server.config.name}] ${info.description}`.slice(0, 800),
            parameters: info.parameters,
          },
          risk,
          async run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
            if (ctx.signal.aborted) return { ok: false, output: '已取消' };
            try {
              const result = await server.callTool(info.name, args);
              return flattenMcpResult(result);
            } catch (err) {
              return { ok: false, output: `MCP 调用失败：${(err as Error).message}` };
            }
          },
        });
      }
    }
    this.toolCache = tools;
  }

  tools(): Tool[] {
    return this.toolCache;
  }

  /** 写入 mcp.json 并热连接：新增的连上，删掉的断开 */
  async save(servers: McpServerConfig[]): Promise<{ connected: number; failed: Array<{ name: string; error: string }> }> {
    const kept = servers.filter((s) => s && typeof s.name === 'string');
    writeFileSync(this.file, `${JSON.stringify({ servers: kept }, null, 2)}\n`, { mode: 0o600 });
    for (const server of this.servers) server.close();
    this.servers.length = 0;
    for (const cfg of kept) {
      if (cfg.enabled === false) continue;
      this.servers.push(new McpServer(cfg));
    }
    const failed: Array<{ name: string; error: string }> = [];
    for (const server of this.servers) {
      const ok = await server.connect();
      if (!ok) failed.push({ name: server.config.name, error: server.error });
    }
    this.rebuildTools();
    return { connected: this.servers.filter((s) => s.connected).length, failed };
  }

  close(): void {
    for (const server of this.servers) server.close();
  }
}
