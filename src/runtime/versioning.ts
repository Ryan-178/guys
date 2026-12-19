import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 工作区版本化。
 *
 * 没有仓库的任务以前是「一堆裸文件」：模型改错了只能靠它自己撤销，人也回不去。
 * 这里给每个工作区塞一个本地 git 仓库，每轮结束自动提交一次，于是：
 * - 能看 diff（每一轮模型改了什么）；
 * - 能回滚到任意一轮（`checkout <sha>`）；
 * - 不依赖远端，不产生网络副作用。
 *
 * 设计取舍：不用 `git commit` 的复杂选项，也不碰用户的全局 git 配置；
 * 全部用 `-c` 覆盖。git 不存在时整段静默降级，不影响任务本身。
 */
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Guys Agent',
  GIT_AUTHOR_EMAIL: 'agent@guys.local',
  GIT_COMMITTER_NAME: 'Guys Agent',
  GIT_COMMITTER_EMAIL: 'agent@guys.local',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(args: string[], cwd: string, timeout = 20_000): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    timeout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: GIT_ENV,
  });
}

export function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { timeout: 5_000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function initialized(dir: string): boolean {
  return existsSync(resolve(dir, '.git'));
}

/** 给工作区建一个本地仓库并做第一次提交；已经有仓库就跳过 */
export function initVersioning(dir: string, label: string): boolean {
  if (initialized(dir)) return true;
  try {
    git(['init', '-q', '-b', 'guys'], dir);
    // 模型常生成体积大的构建产物，别让它们进快照
    writeFileSync(
      resolve(dir, '.gitignore'),
      ['node_modules/', 'dist/', '.cache/', '*.log', 'attachments/', ''].join('\n'),
      'utf8',
    );
    git(['add', '-A'], dir);
    git(['-c', 'user.name=Guys Agent', '-c', 'user.email=agent@guys.local', 'commit', '-q', '--no-verify', '-m', `init: ${label}`.slice(0, 120)], dir);
    return true;
  } catch {
    return false;
  }
}

export interface Snapshot {
  sha: string;
  at: number;
  message: string;
}

/** 每轮结束打一个快照。工作区没变化就不产生空提交 */
export function snapshotWorkspace(dir: string, message: string): Snapshot | undefined {
  if (!initialized(dir)) return undefined;
  try {
    git(['add', '-A'], dir);
    const status = git(['status', '--porcelain'], dir).trim();
    if (!status) return latestSnapshot(dir) ?? undefined;
    git(['-c', 'user.name=Guys Agent', '-c', 'user.email=agent@guys.local', 'commit', '-q', '--no-verify', '-m', message.slice(0, 200)], dir);
    return latestSnapshot(dir) ?? undefined;
  } catch {
    return undefined;
  }
}

export function latestSnapshot(dir: string): Snapshot | undefined {
  if (!initialized(dir)) return undefined;
  try {
    const out = git(['log', '-1', '--format=%H%x09%ct%x09%s'], dir).trim();
    if (!out) return undefined;
    const [sha, at, ...rest] = out.split('\t');
    return { sha: sha!, at: Number(at) * 1000, message: rest.join('\t') };
  } catch {
    return undefined;
  }
}

/** 工作区最初那次提交（/rewind 0 回到对话开始前） */
export function firstSnapshot(dir: string): Snapshot | undefined {
  if (!initialized(dir)) return undefined;
  try {
    const root = git(['rev-list', '--max-parents=0', 'HEAD'], dir).trim().split('\n').pop();
    if (!root) return undefined;
    const out = git(['show', '-s', '--format=%H%x09%ct%x09%s', root], dir).trim();
    if (!out) return undefined;
    const [sha, at, ...rest] = out.split('\t');
    return { sha: sha!, at: Number(at) * 1000, message: rest.join('\t') };
  } catch {
    return undefined;
  }
}

/** 倒序列出快照，最多 limit 条 */
export function listSnapshots(dir: string, limit = 50): Snapshot[] {
  if (!initialized(dir)) return [];
  try {
    const out = git(['log', `-${limit}`, '--format=%H%x09%ct%x09%s'], dir).trim();
    if (!out) return [];
    return out.split('\n').map((line) => {
      const [sha, at, ...rest] = line.split('\t');
      return { sha: sha!, at: Number(at) * 1000, message: rest.join('\t') };
    });
  } catch {
    return [];
  }
}

/**
 * 回滚到某个快照。
 *
 * 用「先存档、再回放」而不是直接 reset：
 * 1. 把当前状态提交成 `rollback: before <sha>`（存档点 A）；
 * 2. `reset --hard <sha>` 把工作区变成目标快照的样子；
 * 3. `reset --soft A` 把 HEAD 拉回存档点，索引里仍是目标树；
 * 4. 提交 `rollback: to <sha>`。
 *
 * 这样回滚本身是一条新提交：历史不丢、随时能再回滚回去，
 * 也不会因为一次手滑把一整轮的工作从分支上抹掉。
 */
export function rollbackTo(dir: string, sha: string): { ok: true; restoreSha: string } | { ok: false; error: string } {
  if (!initialized(dir)) return { ok: false, error: '这个工作区没有版本记录' };
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return { ok: false, error: '快照 id 不合法' };
  const ident = ['-c', 'user.name=Guys Agent', '-c', 'user.email=agent@guys.local'];
  try {
    const saved = snapshotWorkspace(dir, `rollback: before ${sha.slice(0, 8)}`);
    const anchor = saved?.sha ?? git(['rev-parse', 'HEAD'], dir).trim();
    git(['reset', '--hard', sha], dir);
    git(['reset', '--soft', anchor], dir);
    git([...ident, 'commit', '-q', '--no-verify', '-m', `rollback: to ${sha.slice(0, 8)}`], dir);
    const restore = latestSnapshot(dir);
    return { ok: true, restoreSha: restore?.sha ?? sha };
  } catch (err) {
    return { ok: false, error: (err as Error).message.slice(0, 200) };
  }
}

/** 一轮的改动摘要：多少个文件、加删行数 */
export function diffSummary(dir: string): string | undefined {
  if (!initialized(dir)) return undefined;
  try {
    const out = git(['show', '--stat', '--format=%s', 'HEAD'], dir).trim();
    return out.split('\n').slice(1, 12).join('\n').trim() || undefined;
  } catch {
    return undefined;
  }
}
