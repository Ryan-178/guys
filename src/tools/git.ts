import type { Tool } from '../types.js';
import { argString } from './registry.js';
import { exec } from './shell.js';

async function git(ctx: { workspace: string; signal: AbortSignal }, args: string[]) {
  return exec('git', args, { cwd: ctx.workspace, signal: ctx.signal, timeoutMs: 60_000 });
}

export const gitStatusTool: Tool = {
  risk: 'low',
  schema: {
    name: 'git.status',
    description: '查看任务工作区的 git 状态（分支 + 改动文件）。',
    parameters: { type: 'object', properties: {} },
  },
  async run(_args, ctx) {
    const res = await git(ctx, ['status', '--short', '--branch']);
    return { ok: res.code === 0, output: (res.stdout || res.stderr).trim() || '（干净）' };
  },
};

export const gitDiffTool: Tool = {
  risk: 'low',
  schema: {
    name: 'git.diff',
    description: '查看未提交的改动。staged=true 时看已暂存部分。',
    parameters: {
      type: 'object',
      properties: { staged: { type: 'boolean' } },
    },
  },
  async run(args, ctx) {
    const staged = args.staged === true;
    const res = await git(ctx, ['diff', ...(staged ? ['--cached'] : [])]);
    return { ok: res.code === 0, output: (res.stdout || '（无改动）').slice(0, 12_000) };
  },
};

export const gitCommitTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'git.commit',
    description: '暂存全部改动并提交。只在工作区自身是 git 仓库时可用。',
    parameters: {
      type: 'object',
      properties: { message: { type: 'string', description: '提交信息' } },
      required: ['message'],
    },
  },
  async run(args, ctx) {
    const message = argString(args, 'message') || 'chore(guys): automated commit';
    const add = await git(ctx, ['add', '-A']);
    if (add.code !== 0) return { ok: false, output: `git add 失败：${add.stderr}` };
    const res = await git(ctx, ['commit', '-m', message]);
    return { ok: res.code === 0, output: (res.stdout || res.stderr).trim(), data: { message } };
  },
};

export const gitBranchTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'git.branch',
    description: '创建并切换到新分支。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  async run(args, ctx) {
    const name = argString(args, 'name');
    if (!name) return { ok: false, output: '缺少分支名' };
    const res = await git(ctx, ['checkout', '-b', name]);
    return { ok: res.code === 0, output: (res.stdout || res.stderr).trim(), data: { branch: name } };
  },
};

export const gitPushTool: Tool = {
  risk: 'high',
  schema: {
    name: 'git.push',
    description: '推送当前分支到远端。默认 origin。',
    parameters: {
      type: 'object',
      properties: {
        branch: { type: 'string', description: '分支名，默认当前分支' },
        remote: { type: 'string', description: '远端名，默认 origin' },
      },
    },
  },
  async run(args, ctx) {
    const branch = argString(args, 'branch');
    const remote = argString(args, 'remote', 'origin');
    const cmd = branch ? ['push', '-u', remote, branch] : ['push', remote, 'HEAD'];
    const res = await git(ctx, cmd);
    return {
      ok: res.code === 0,
      output: (res.stdout || res.stderr).trim(),
      data: { branch, remote, code: res.code },
    };
  },
};
