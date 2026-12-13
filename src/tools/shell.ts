import { spawn } from 'node:child_process';
import type { Tool } from '../types.js';
import { argNumber, argString } from './registry.js';

const MAX_OUTPUT = 8000;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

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

export const shellTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'shell.run',
    description: '在任务工作区内执行一条 bash 命令并返回输出。用于构建、测试、运行脚本。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        timeoutMs: { type: 'number', description: '超时毫秒数，默认 60000' },
      },
      required: ['command'],
    },
  },
  async run(args, ctx) {
    const command = argString(args, 'command');
    if (!command) return { ok: false, output: '缺少 command 参数' };
    ctx.report(`$ ${command}`);
    const res = await exec('bash', ['-lc', command], {
      cwd: ctx.workspace,
      timeoutMs: argNumber(args, 'timeoutMs', 60_000),
      signal: ctx.signal,
    });

    const parts = [`$ ${command}`, `exit=${res.code}${res.timedOut ? ' (timeout)' : ''}`];
    if (res.stdout.trim()) parts.push(`--- stdout ---\n${clip(res.stdout.trim())}`);
    if (res.stderr.trim()) parts.push(`--- stderr ---\n${clip(res.stderr.trim())}`);

    return {
      ok: res.code === 0 && !res.timedOut,
      output: parts.join('\n'),
      data: { code: res.code, timedOut: res.timedOut },
    };
  },
};
