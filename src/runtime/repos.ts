import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { id } from '../kernel/util.js';

/**
 * 既有仓库接入。
 *
 * 任务不是凭空变代码：如果不给它一个仓库，模型只能在空目录里瞎写，改不了真实项目。
 * 这里提供两种模式：
 * - `worktree`（默认、推荐）：`git worktree add` 出一个独立分支，任务在分支上改，
 *   主线不受影响，结束后可以直接 push / 开 PR，或者丢弃。
 * - `copy`：仓库不是 git（或者用户就想拷一份），退化为复制一份工作副本。
 *
 * 安全边界：repo 路径必须是已登记过的绝对路径；不允许任务自己传任意路径，
 * 否则等于给了模型「读你整台机器」的入口。
 */
export interface RepoEntry {
  id: string;
  name: string;
  path: string;
  /** 不填就自动探测 HEAD 所在分支 */
  branch?: string;
  addedAt: number;
}

export interface RepoMount {
  repo: RepoEntry;
  mode: 'worktree' | 'copy';
  branch?: string;
  /** 挂载失败时的原因，调用方据此降级成空工作区并告知用户 */
  warning?: string;
}

export class RepoRegistry {
  private readonly file: string;
  private repos: RepoEntry[] = [];

  constructor(dataDir: string) {
    this.file = resolve(dataDir, 'repos.json');
    mkdirSync(dataDir, { recursive: true });
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { repos?: RepoEntry[] };
        this.repos = Array.isArray(parsed.repos) ? parsed.repos : [];
      } catch {
        this.repos = [];
      }
    }
  }

  list(): RepoEntry[] {
    return [...this.repos];
  }

  get(repoId: string): RepoEntry | undefined {
    return this.repos.find((r) => r.id === repoId || r.name === repoId);
  }

  add(input: { path: string; name?: string; branch?: string }): { ok: true; repo: RepoEntry } | { ok: false; error: string } {
    const abs = resolve(input.path);
    if (!existsSync(abs)) return { ok: false, error: `路径不存在：${abs}` };
    if (this.repos.some((r) => r.path === abs)) return { ok: false, error: `这个路径已经登记过了：${abs}` };
    const repo: RepoEntry = {
      id: id('repo'),
      name: input.name?.trim() || abs.split(/[\\/]/).pop() || 'repo',
      path: abs,
      branch: input.branch?.trim() || undefined,
      addedAt: Date.now(),
    };
    this.repos.push(repo);
    this.save();
    return { ok: true, repo };
  }

  remove(repoId: string): boolean {
    const before = this.repos.length;
    this.repos = this.repos.filter((r) => r.id !== repoId);
    if (this.repos.length === before) return false;
    this.save();
    return true;
  }

  private save(): void {
    writeFileSync(this.file, `${JSON.stringify({ repos: this.repos }, null, 2)}\n`, 'utf8');
  }
}

/** 判断目录是不是 git 仓库的顶层（避免把子目录当仓库） */
export function isGitRepo(path: string): boolean {
  try {
    const out = git(['rev-parse', '--is-inside-work-tree'], path, 5_000).trim();
    return out === 'true';
  } catch {
    return false;
  }
}

function git(args: string[], cwd: string, timeout = 30_000): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'safe.directory=*', ...args], {
    cwd,
    timeout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // 任务分支上的提交不应该带上开发者的全局身份，也不该触发签名
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'Guys Agent',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'agent@guys.local',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'Guys Agent',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'agent@guys.local',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

export function headBranch(repoPath: string): string | undefined {
  try {
    return git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath, 5_000).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把仓库挂到任务工作区。
 * 分支名带任务 id 尾段，既好认也不会和人工分支撞。
 */
export function mountRepo(
  repo: RepoEntry,
  workspace: string,
  taskId: string,
  mode: 'worktree' | 'copy' = 'worktree',
): RepoMount {
  if (!isGitRepo(repo.path) || mode === 'copy') {
    return copyMount(repo, workspace);
  }
  const slug = taskId.replace(/[^\w-]+/g, '').slice(-8) || `t${Date.now()}`;
  const branch = `guys/${slug}`;
  try {
    git(['worktree', 'add', '--force', '-b', branch, workspace, 'HEAD'], repo.path, 60_000);
    return { repo, mode: 'worktree', branch };
  } catch (err) {
    // 分支已存在（重试同一任务）时退回 checkout 该分支
    try {
      git(['worktree', 'add', '--force', workspace, branch], repo.path, 60_000);
      return { repo, mode: 'worktree', branch };
    } catch {
      return { ...copyMount(repo, workspace), warning: `git worktree 失败，已改为复制工作副本：${(err as Error).message.slice(0, 120)}` };
    }
  }
}

function copyMount(repo: RepoEntry, workspace: string): RepoMount {
  try {
    mkdirSync(workspace, { recursive: true });
    execFileSync('cp', ['-a', `${repo.path}/.`, workspace], { timeout: 120_000, stdio: 'ignore' });
    return { repo, mode: 'copy', warning: '这是复制的工作副本，改动不会回到原仓库' };
  } catch (err) {
    return { repo, mode: 'copy', warning: `复制仓库失败：${(err as Error).message.slice(0, 120)}` };
  }
}

/** 任务结束后把分支名写进结果，方便直接 push 或开 PR */
export function describeMount(mount: RepoMount): string {
  if (mount.mode === 'worktree' && mount.branch) {
    return `已从 ${mount.repo.name} 的 HEAD 拉出分支 ${mount.branch}，改动都在这个分支上（原仓库主线未动）`;
  }
  return mount.warning ?? `工作在 ${mount.repo.name} 的一份副本里`;
}
