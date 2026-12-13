import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Orchestrator } from './orchestrator.js';
import { serve } from './server/app.js';
import { CliSink, LogSink } from './channels/cli.js';
import { COLORS, log, now } from './kernel/util.js';
import type { Task } from './types.js';

/* 极简 .env 解析，不引依赖 */
function loadDotEnv(): void {
  const file = resolve(process.cwd(), '.env');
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
  process.stdout.write(`  ${color}·${COLORS.reset} ${COLORS.bold}${title}${COLORS.reset}${body ? `\n    ${body}` : ''}\n`);
}

async function waitAll(orch: Orchestrator, tasks: Task[]): Promise<void> {
  const ids = new Set(tasks.map((t) => t.id));
  const off = orch.store.subscribe((change) => {
    if (change.kind === 'trace' && ids.has(change.entry.taskId)) printTrace(change);
    if (change.kind === 'approval' && change.approval.state === 'pending' && ids.has(change.approval.taskId)) {
      process.stdout.write(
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

async function main(): Promise<void> {
  loadDotEnv();
  const [command = 'serve', ...rest] = process.argv.slice(2);

  if (command === 'serve' || command === 'server') {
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

    const { close } = await serve(orch);
    const shutdown = () => {
      log('guys', '正在关闭…', COLORS.yellow);
      orch.stop();
      close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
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

  if (command === 'run') {
    const text = rest.join(' ').trim();
    if (!text) {
      console.error('用法：guys run "要做什么"');
      process.exit(1);
    }
    const orch = new Orchestrator();
    orch.use(new CliSink()).use(new LogSink());
    orch.start();
    const tasks = await orch.submit(text, { channel: 'cli', threadKey: 'cli:run', actor: 'cli' });
    await waitAll(orch, tasks);
    orch.stop();
    for (const t of tasks) {
      const latest = orch.store.tasks.get(t.id);
      console.log(`\n${latest?.state === 'done' ? COLORS.green + '✔' : COLORS.red + '✖'} ${latest?.title}${COLORS.reset}`);
      console.log(latest?.result?.digest ?? latest?.error ?? '');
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

  if (command === 'status') {
    const orch = new Orchestrator();
    console.log(orch.status());
    return;
  }

  console.log(`Guys — 持久化多任务 Super Agent

用法：
  guys serve              启动工作台（默认 http://localhost:4310）
  guys chat               终端交互
  guys run "任务"         跑一次就退出
  guys demo               零依赖演示整条链路
  guys status             打印当前状态

环境变量见 .env.example，或直接 GUYS_PROVIDER=deepseek DEEPSEEK_API_KEY=... guys serve`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

export { now };
