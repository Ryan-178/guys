import { spawn } from 'node:child_process';
import type { Tool } from '../types.js';
import { argNumber, argString } from './registry.js';
import type { BackgroundTasks } from '../runtime/background.js';
import type { Sandbox } from '../runtime/sandbox.js';
import type { ExecResult } from '../runtime/sandbox.js';
import { shellSpec } from '../kernel/util.js';

export type { ExecResult } from '../runtime/sandbox.js';

const MAX_OUTPUT = 8000;

export function exec(
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      signal: opts.signal,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs ?? 60_000);

    child.stdout.on('data', (b: Buffer) => {
      if (stdout.length < MAX_OUTPUT * 2) stdout += b.toString();
    });
    child.stderr.on('data', (b: Buffer) => {
      if (stderr.length < MAX_OUTPUT * 2) stderr += b.toString();
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  return `${text.slice(0, MAX_OUTPUT)}\n…（输出已截断，原长 ${text.length} 字符）`;
}

/**
 * shell.run 现在默认走沙箱：有配额、有超时、环境变量里的 Key 会被清掉。
 * 保留 `exec` 给 git 工具与人工终端 —— 它们需要在宿主上直接操作仓库。
 */
export function createShellTool(
  sandbox?: () => Sandbox | undefined,
  getBackground?: () => BackgroundTasks | undefined,
): Tool {
  return {
  risk: 'medium',
  schema: {
    name: 'shell.run',
    description:
      '在任务工作区内执行一条 bash 命令并返回输出。用于构建、测试、运行脚本。耗时或长期运行的命令（装依赖、构建、起服务、监听、长跑脚本）把 background 设为 true：立即返回后台任务 id，不阻塞你继续做别的事；完成会自动通知，之后可用 shell.output / shell.stop 查看或终止。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        timeoutMs: { type: 'number', description: '超时毫秒数，默认 60000（后台任务默认 30 分钟）' },
        background: { type: 'boolean', description: '设为 true 在后台运行，不等待结束（不要自己再加 &）' },
        description: { type: 'string', description: '后台任务的一句话说明（可选）' },
      },
      required: ['command'],
    },
  },
  async run(args, ctx) {
    const command = argString(args, 'command');
    if (!command) return { ok: false, output: '缺少 command 参数' };
    ctx.report(`$ ${command}`);
    if (args.background === true) {
      const bg = getBackground?.();
      if (!bg) return { ok: false, output: '后台任务池不可用，只能前台执行' };
      const timeoutMs = argNumber(args, 'timeoutMs', 30 * 60_000);
      const started = bg.start({
        taskId: ctx.task.id,
        command,
        cwd: ctx.workspace,
        description: argString(args, 'description') || undefined,
        timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
      });
      return {
        ok: true,
        output: [
          `已在后台启动：${started.id}${started.pid ? `（pid ${started.pid}）` : ''}`,
          `$ ${command}`,
          '不用等它结束，继续做别的事；完成时会自动通知你，也可以随时用 shell.output 查看输出（带 waitMs 可等待），shell.stop 终止。',
        ].join('\n'),
        data: { backgroundId: started.id, pid: started.pid },
      };
    }
    const box = sandbox?.();
    const timeoutMs = argNumber(args, 'timeoutMs', 60_000);
    const res = box
      ? await box.run(command, { cwd: ctx.workspace, timeoutMs, signal: ctx.signal })
      : await exec(shellSpec(command).file, shellSpec(command).args, { cwd: ctx.workspace, timeoutMs, signal: ctx.signal });

    const parts = [
      `$ ${command}`,
      `exit=${res.code}${res.timedOut ? ' (timeout)' : ''}${res.mode && res.mode !== 'none' ? ` · ${res.mode}` : ''}`,
    ];
    if (res.stdout.trim()) parts.push(`--- stdout ---\n${clip(res.stdout.trim())}`);
    if (res.stderr.trim()) parts.push(`--- stderr ---\n${clip(res.stderr.trim())}`);

    return {
      ok: res.code === 0 && !res.timedOut,
      output: parts.join('\n'),
      data: { code: res.code, timedOut: res.timedOut, sandbox: res.mode ?? 'none' },
    };
  },
  };
}

/** 无沙箱版本：仅在测试或工具单独使用时兜底 */
export const shellTool = createShellTool();
