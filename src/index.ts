import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Orchestrator } from './orchestrator.js';
import { onShutdown, serve } from './server/app.js';
import { pickPort } from './server/port.js';
import { loadConfig } from './kernel/config.js';
import { openUrl } from './kernel/util.js';
import { CliSink, LogSink, SilentSink } from './channels/cli.js';
import { COLORS, log, now } from './kernel/util.js';
import { isSea } from './kernel/sea.js';
import { guardStdio } from './kernel/stdio.js';
import { messageBox } from './kernel/notify.js';
import { runLeaseChild, runNode } from './node/agent.js';
import { hostname } from 'node:os';
import type { Task } from './types.js';

/* 极简 .env 解析，不引依赖 */
function loadDotEnv(): void {
  // 单文件 exe：配置放在 exe 旁边更符合直觉（双击时 cwd 未必等于 exe 所在目录）
  const candidates = isSea()
    ? [resolve(dirname(process.execPath), '.env'), resolve(process.cwd(), '.env')]
    : [resolve(process.cwd(), '.env')];
  for (const candidate of candidates) readEnvFile(candidate);
}

function readEnvFile(file: string): void {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

const TERMINAL = new Set(['done', 'failed', 'cancelled']);

/** 人看的进度走哪都行，headless 模式下 stdout 只许有一个 JSON */
function traceOut(): NodeJS.WritableStream {
  return process.env.GUYS_JSON === '1' ? process.stderr : process.stdout;
}

function printTrace(change: { kind: string; entry?: any }): void {
  if (change.kind !== 'trace' || !change.entry) return;
  const e = change.entry;
  const color =
    e.kind === 'tool.call'
      ? COLORS.yellow
      : e.kind === 'tool.result'
        ? COLORS.gray
        : e.kind === 'worker.report'
          ? COLORS.green
          : e.kind === 'approval.requested'
            ? COLORS.magenta
            : COLORS.cyan;
  const title = e.title ? `${e.title}` : '';
  const body = String(e.body ?? '').replace(/\n/g, '\n    ');
  if (!title && !body) return;
  traceOut().write(`  ${color}·${COLORS.reset} ${COLORS.bold}${title}${COLORS.reset}${body ? `\n    ${body}` : ''}\n`);
}

async function waitAll(orch: Orchestrator, tasks: Task[]): Promise<void> {
  const ids = new Set(tasks.map((t) => t.id));
  const off = orch.store.subscribe((change) => {
    if (change.kind === 'trace' && ids.has(change.entry.taskId)) printTrace(change);
    if (change.kind === 'approval' && change.approval.state === 'pending' && ids.has(change.approval.taskId)) {
      traceOut().write(
        `\n${COLORS.magenta}需要确认${COLORS.reset} ${change.approval.action.summary}\n` +
          `  ${COLORS.gray}原因：${change.approval.decision.reason}${COLORS.reset}\n` +
          `  ${COLORS.yellow}guys approve ${change.approval.id}${COLORS.reset} / ${COLORS.yellow}guys reject ${change.approval.id}${COLORS.reset}\n\n`,
      );
    }
  });

  try {
    while (true) {
      const all = [...ids].map((id) => orch.store.tasks.get(id)).filter(Boolean) as Task[];
      if (all.every((t) => TERMINAL.has(t.state))) break;
      await new Promise((r) => setTimeout(r, 400));
    }
  } finally {
    off();
  }
}

/** 数据目录里的节点令牌：用来判断端口上那个 Guys 是不是「自己人」 */
function readToken(dataDir: string): string | undefined {
  try {
    const raw = readFileSync(resolve(dataDir, 'auth-token'), 'utf8').trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

function envFlagUnset(name: string): boolean {
  return process.env[name] === undefined || process.env[name] === '';
}

/** 运行时信息：让 `Guys.exe stop` / 外部脚本知道这一份实例的端口与 pid */
function runtimeFile(dataDir: string): string {
  return join(dataDir, 'runtime.json');
}

function writeRuntime(dataDir: string, info: { pid: number; port: number; host: string; url: string }): void {
  try {
    writeFileSync(runtimeFile(dataDir), JSON.stringify({ ...info, startedAt: Date.now() }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    /* 写不进去只是少了停止入口，不影响服务 */
  }
}

function clearRuntime(dataDir: string): void {
  try {
    rmSync(runtimeFile(dataDir), { force: true });
  } catch {
    /* 忽略 */
  }
}

/** 无控制台的 exe 启动失败时，光写日志等于「点了没反应」 */
function fatal(title: string, text: string): void {
  console.error(`${title}：${text}`);
  if (isSea()) messageBox(title, text);
}

async function main(): Promise<void> {
  loadDotEnv();
  const [command = 'serve', ...rest] = process.argv.slice(2);

  // 双击 exe / Windows GUI 子系统启动时没有控制台：先给 stdout 兜个底，别让第一行日志把进程写崩
  if (command === 'serve' || command === 'server' || command === 'stop' || command === 'quit' || command === 'shutdown') {
    guardStdio(join(loadConfig({}).dataDir, 'guys.log'));
  }

  if (command === 'serve' || command === 'server') {
    // 双击 exe 没有控制台：默认替他把工作台开在浏览器里（终端用户可用 GUYS_OPEN=0 关掉）
    if (isSea() && envFlagUnset('GUYS_OPEN')) process.env.GUYS_OPEN = '1';

    // 端口冲突先说人话：上一次还开着就直接复用，被别的程序占了就顺延
    const baseConfig = loadConfig();
    const token = readToken(baseConfig.dataDir) ?? (process.env.GUYS_AUTH_TOKEN || undefined);
    const picked = await pickPort({
      host: baseConfig.serverHost,
      port: baseConfig.serverPort,
      token,
    });
    if (picked.existing) {
      const url = `http://${baseConfig.serverHost === '0.0.0.0' ? 'localhost' : baseConfig.serverHost}:${picked.port}/`;
      log('guys', `Guys 已经在 ${url} 运行，直接打开它（不重复启动第二个实例）`, COLORS.green);
      if (process.env.GUYS_OPEN === '1') openUrl(url);
      return;
    }
    if (picked.port !== baseConfig.serverPort) {
      log('guys', `端口 ${baseConfig.serverPort} 被占用（可能是别的程序），改用 ${picked.port}`, COLORS.yellow);
      process.env.GUYS_PORT = String(picked.port);
    }

    if (isSea()) {
      const config = loadConfig();
      log('guys', `Guys 工作台 · 数据在 ${config.dataDir}`, COLORS.dim);
      log('guys', '关闭工作台：界面左下角「退出」，或在本目录执行 Guys.exe stop', COLORS.dim);
    }

    const orch = new Orchestrator();
    orch.use(new CliSink()).use(new LogSink());
    orch.start();

    // 默认挂一个每日 9:30 的巡检示例，可用 GUYS_SEED_TRIGGERS=0 关闭
    if (process.env.GUYS_SEED_TRIGGERS !== '0') {
      orch.scheduler.add({
        id: 'trg_daily',
        kind: 'cron',
        spec: '30 9 * * *',
        title: '每日仓库巡检',
        goal: '巡检当前仓库：跑一次构建和测试，把失败项整理成一句话结论。',
        priority: 1,
        enabled: false,
      });
    }

    let served: { close: () => void };
    try {
      served = await serve(orch);
    } catch (err) {
      // 配置层面的安全问题在启动期就摊开说清楚，不要甩一段堆栈
      const msg = (err as Error).message ?? '';
      if (/EADDRINUSE/.test(msg)) {
        const port = /\d+\.\d+\.\d+\.\d+:(\d+)/.exec(msg)?.[1] ?? String(orch.config.serverPort);
        fatal(
          'Guys 启动失败：端口被占用',
          `端口 ${port} 被占用，可能是上一次的 Guys 还在后台跑，也可能是别的程序。\n\n` +
            `先试：Guys.exe stop（或任务管理器结束 Guys.exe）\n` +
            `换端口：在 exe 旁边的 .env 里写 GUYS_PORT=${Number(port) + 1}`,
        );
        orch.stop();
        process.exit(1);
      }
      fatal('Guys 启动失败', msg || '未知错误，日志在同目录的 .guys/guys.log');
      orch.stop();
      process.exit(1);
    }
    const { close } = served;
    const host = orch.config.serverHost;
    const display = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    writeRuntime(orch.config.dataDir, {
      pid: process.pid,
      port: orch.config.serverPort,
      host,
      url: `http://${display}:${orch.config.serverPort}/`,
    });
    const shutdown = () => {
      log('guys', '正在关闭…', COLORS.yellow);
      clearRuntime(orch.config.dataDir);
      orch.stop();
      close();
      process.exit(0);
    };
    // 界面上的「退出」和 `Guys.exe stop` 都走这一条
    onShutdown(shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (command === 'stop' || command === 'quit' || command === 'shutdown') {
    const config = loadConfig();
    const file = runtimeFile(config.dataDir);
    let info: { pid?: number; port?: number; host?: string } | undefined;
    try {
      info = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as typeof info) : undefined;
    } catch {
      info = undefined;
    }
    const port = info?.port ?? config.serverPort;
    const host = !info?.host || info.host === '0.0.0.0' || info.host === '::' ? '127.0.0.1' : info.host;
    const token = readToken(config.dataDir) ?? process.env.GUYS_AUTH_TOKEN ?? '';
    let closed = false;
    try {
      const res = await fetch(`http://${host}:${port}/api/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ reason: 'Guys.exe stop' }),
        signal: AbortSignal.timeout(4000),
      });
      closed = res.ok;
    } catch {
      closed = false;
    }
    if (!closed && info?.pid) {
      // 端口变了 / 接口被挡：退一步按 pid 收尸
      try {
        process.kill(info.pid, 'SIGTERM');
        closed = true;
      } catch {
        closed = false;
      }
    }
    if (closed) {
      clearRuntime(config.dataDir);
      log('guys', '已通知运行中的 Guys 退出', COLORS.green);
      // GUI 子系统下 cmd 里看不到这行，补一个原生提示框，避免「敲了没反应」的错觉
      if (isSea()) messageBox('Guys', '已关闭后台进程，可以关掉这个窗口了。');
      return;
    }
    fatal('没有找到运行中的 Guys', `没有实例响应（端口 ${port}）。它可能已经关了。`);
    process.exitCode = 1;
    return;
  }

  if (command === 'chat') {
    const orch = new Orchestrator();
    orch.use(new CliSink()).use(new LogSink());
    orch.start();

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    console.log(`${COLORS.cyan}Guys 已就绪${COLORS.reset}  输入任务，Ctrl+C 退出。`);
    console.log(`${COLORS.gray}审批：approve <id> / reject <id>；状态：status${COLORS.reset}\n`);

    for (;;) {
      const line = (await rl.question(`${COLORS.green}›${COLORS.reset} `)).trim();
      if (!line) continue;

      const [head, arg] = line.split(/\s+/, 2);
      if (head === 'approve' || head === 'reject') {
        const ok = head === 'approve' ? orch.approve(arg ?? '') : orch.reject(arg ?? '');
        console.log(ok ? '已记录' : '找不到这条审批');
        continue;
      }
      if (head === 'status') {
        console.log(orch.status());
        continue;
      }
      if (head === 'exit') break;

      const tasks = await orch.submit(line, { channel: 'cli', threadKey: 'cli:main', actor: 'local' });
      void waitAll(orch, tasks);
    }

    rl.close();
    orch.stop();
    return;
  }

  if (command === 'run' || command === 'task') {
    const flags = new Set(rest.filter((a) => a.startsWith('--')));
    const text = rest.filter((a) => !a.startsWith('--')).join(' ').trim();
    if (!text) {
      console.error('用法：guys run [--json] "要做什么"');
      process.exit(1);
    }
    const json = flags.has('--json');
    if (json) process.env.GUYS_JSON = '1'; // 日志改走 stderr
    const orch = new Orchestrator();
    if (json) orch.use(new SilentSink()).use(new LogSink());
    else orch.use(new CliSink()).use(new LogSink());
    orch.start();
    const started = Date.now();
    const tasks = await orch.submit(text, { channel: 'cli', threadKey: 'cli:run', actor: 'cli' });
    await waitAll(orch, tasks);
    orch.stop();

    if (json) {
      const rows = tasks.map((t) => {
        const latest = orch.store.tasks.get(t.id) ?? t;
        return {
          id: latest.id,
          state: latest.state,
          title: latest.title,
          ok: latest.state === 'done',
          digest: latest.result?.digest ?? null,
          error: latest.error ?? null,
          failureKind: latest.failureKind ?? null,
          artifacts: latest.result?.artifacts ?? [],
          usage: latest.usage ?? null,
        };
      });
      // headless 管道用：一行 JSON，退出码反映成败（0 = 全成，1 = 有失败）
      const summary = {
        ok: rows.every((r) => r.ok),
        tasks: rows,
        elapsedMs: Date.now() - started,
      };
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      process.exitCode = summary.ok ? 0 : 1;
      return;
    }

    for (const t of tasks) {
      const latest = orch.store.tasks.get(t.id);
      console.log(`\n${latest?.state === 'done' ? COLORS.green + '✔' : COLORS.red + '✖'} ${latest?.title}${COLORS.reset}`);
      console.log(latest?.result?.digest ?? latest?.error ?? '');
    }
    return;
  }

  if (command === 'commands') {
    const orch = new Orchestrator();
    const list = orch.slashCommands();
    if (list.length === 0) {
      console.log(`${COLORS.gray}还没有自定义命令。在 .guys/commands/<名字>.md 里写 md，就是一条 /<名字>。${COLORS.reset}`);
    }
    for (const cmd of list) {
      console.log(`${COLORS.cyan}/${cmd.name.padEnd(14)}${COLORS.reset} ${cmd.description} ${COLORS.dim}[${cmd.source}]${COLORS.reset}`);
    }
    return;
  }

  if (command === 'demo') {
    const orch = new Orchestrator({ provider: 'mock', autonomy: 'supervised' });
    orch.use(new CliSink()).use(new LogSink());
    orch.start();
    console.log(`${COLORS.dim}—— 演示：supervised 模式下，写文件会卡在审批闸口 ——${COLORS.reset}\n`);
    const tasks = await orch.submit('帮我把这个仓库的现状整理成一份笔记', {
      channel: 'cli',
      threadKey: 'cli:demo',
      actor: 'demo',
    });

    // 模拟「人」在 1.5 秒后点了同意
    setTimeout(() => {
      for (const a of orch.store.pendingApprovals()) {
        console.log(`${COLORS.gray}（自动模拟人工点击「允许」）${COLORS.reset}`);
        orch.approve(a.id, 'demo-user', '看起来没问题');
      }
    }, 1500);

    await waitAll(orch, tasks);
    orch.stop();
    const t = tasks[0];
    const latest = t ? orch.store.tasks.get(t.id) : undefined;
    console.log(`\n${COLORS.green}结论${COLORS.reset}\n${latest?.result?.digest ?? latest?.error ?? '(无)'}`);
    console.log(`\n${COLORS.gray}产出：${(latest?.result?.artifacts ?? []).map((a) => a.ref).join(', ') || '无'}${COLORS.reset}`);
    return;
  }

  if (command === '__lease-child') {
    // 内部命令：由 guys node 以子进程方式拉起，一个租约一个进程
    await runLeaseChild();
    return;
  }

  if (command === 'node') {
    const flags = parseFlags(rest);
    const server = flags.server ?? process.env.GUYS_SERVER ?? 'http://localhost:4310';
    const token = flags.token ?? process.env.GUYS_NODE_TOKEN;
    if (!token) {
      console.error('缺少节点令牌：guys node --token <GUYS_NODE_TOKEN> --server http://host:4310');
      process.exit(1);
    }
    const dataDir = resolve(flags.dataDir ?? process.env.GUYS_NODE_DATA ?? '.guys-node');
    await runNode({
      server,
      insecure: rest.includes('--insecure') || flags.insecure === '1',
      token,
      name: flags.name ?? hostname(),
      capacity: Number(flags.capacity ?? 1),
      dataDir,
      labels: flags.labels ? flags.labels.split(',').map((s) => s.trim()).filter(Boolean) : [],
    });
    return;
  }

  if (command === 'status') {
    const orch = new Orchestrator();
    console.log(orch.status());
    const nodes = orch.nodesSnapshot();
    console.log(`节点：${nodes.total} 个，租约 ${nodes.leases}，排队 ${nodes.queued}`);
    return;
  }

  console.log(`Guys — 持久化多任务 Super Agent

用法：
  guys serve              启动工作台（默认 http://localhost:4310）
  guys chat               终端交互
  guys run "任务"         跑一次就退出
  guys demo               零依赖演示整条链路
  guys node               作为执行节点接入主工作台
  guys status             打印当前状态
  guys stop               关闭正在运行的工作台（读 runtime.json；也认 quit / shutdown）

关闭工作台的三种方式：
  1) 界面左下角「退出」按钮；
  2) guys stop（Windows：Guys.exe stop）；
  3) 任务管理器结束进程（最后手段）。

节点：
  guys node --server http://localhost:4310 --token $GUYS_NODE_TOKEN --name vm-2 --capacity 2

环境变量见 .env.example，或直接 GUYS_PROVIDER=deepseek DEEPSEEK_API_KEY=... guys serve`);
}

/** `--key value` / `--key=value` 的极简解析 */
function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next && !next.startsWith('--')) {
      out[arg.slice(2)] = next;
      i += 1;
    } else {
      out[arg.slice(2)] = 'true';
    }
  }
  return out;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

export { now };
