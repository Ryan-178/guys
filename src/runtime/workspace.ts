import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Task } from '../types.js';
import { RepoRegistry, describeMount, mountRepo, type RepoMount } from './repos.js';
import { initVersioning } from './versioning.js';

/** 每个任务一个独立目录，物理隔离 worker，避免并行任务互相踩文件；集群成员共享一个目录 */
export function taskBriefName(task: Task): string {
  // 集群里多个执行体同时开工，写同一个 GUYS_TASK.md 会互相覆盖，所以按角色分文件
  return task.cluster
    ? `GUYS_TASK-${task.cluster.index + 1}-${slug(task.cluster.role)}.md`
    : 'GUYS_TASK.md';
}

const MOUNT_FILE = '.guys-mount.json';

/**
 * 建任务工作区时决定它的"底座"：
 * - 指定了仓库 → 从仓库 HEAD 拉 worktree 分支（或者复制一份），任务改的是真代码；
 * - 没指定 → 建一个本地 git 仓库，之后每轮自动提交，可以看 diff、可以回滚。
 */
export async function prepareWorkspace(dataDir: string, task: Task): Promise<string> {
  const dir = workspaceOf(dataDir, task);
  const file = taskBriefName(task);

  const lines = [
    `# ${task.title}`,
    '',
    `- 任务 ID: ${task.id}`,
    `- 目标: ${task.goal}`,
    task.detail ? `- 验收: ${task.detail}` : '',
    `- 来源: ${task.origin.channel} / ${task.origin.threadKey}`,
    task.cluster ? `- 集群角色: ${task.cluster.role}（第 ${task.cluster.index + 1} / ${task.cluster.total} 个）` : '',
    task.cluster ? `- 同区同伴: ${task.cluster.peers.join('、') || '无'}` : '',
    '',
    '> 这个文件由 Guys 自动生成，只用于给执行者提供上下文。',
  ].filter(Boolean);

  const alreadyMounted = existsSync(resolve(dir, MOUNT_FILE));
  if (!alreadyMounted && task.repo) {
    const repo = new RepoRegistry(dataDir).get(task.repo);
    if (repo) {
      // git worktree add 要求目标路径不存在：先把刚建的空目录清掉再挂
      rmSync(dir, { recursive: true, force: true });
      const mount = mountRepo(repo, dir, task.id, task.repoMode ?? 'worktree');
      await writeFile(
        resolve(dir, MOUNT_FILE),
        `${JSON.stringify({ repo: repo.name, path: repo.path, mode: mount.mode, branch: mount.branch, warning: mount.warning }, null, 2)}\n`,
        'utf8',
      );
      await writeFile(resolve(dir, file), lines.join('\n'), 'utf8');
      return dir;
    }
    // 仓库登记过但找不到：写进 GUYS_REPO.md 让模型知道底座缺失，而不是默默当空目录
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, file), lines.join('\n'), 'utf8');
    await writeFile(
      resolve(dir, 'GUYS_REPO.md'),
      `# 仓库不可用\n\n登记 id \`${task.repo}\` 在工作台里找不到，这次任务在空工作区里进行。\n`,
      'utf8',
    );
    initVersioning(dir, task.title);
    return dir;
  }

  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, file), lines.join('\n'), 'utf8');
  if (!alreadyMounted) initVersioning(dir, task.title);
  return dir;
}

/** 读工作区底座信息（挂的是哪个仓库、哪条分支） */
export async function readMount(dir: string): Promise<(RepoMount & { repoPath: string }) | undefined> {
  try {
    const raw = await readFile(resolve(dir, MOUNT_FILE), 'utf8');
    const parsed = JSON.parse(raw) as { repo: string; path: string; mode: 'worktree' | 'copy'; branch?: string; warning?: string };
    return {
      repo: { id: parsed.repo, name: parsed.repo, path: parsed.path, addedAt: 0 },
      mode: parsed.mode,
      branch: parsed.branch,
      warning: parsed.warning,
      repoPath: parsed.path,
    };
  } catch {
    return undefined;
  }
}

export { describeMount };

/**
 * 把任务附件复制进工作区。本地 Worker 与远端租约快照共用一套逻辑：
 * 远端节点上 ref 已经指向目标文件，这时不重复 copy，只确认存在。
 */
export async function stageAttachments(task: Pick<Task, 'attachments'>, workspace: string): Promise<string[]> {
  const list = task.attachments ?? [];
  if (list.length === 0) return [];

  const dir = resolve(workspace, 'attachments');
  await mkdir(dir, { recursive: true });

  const names: string[] = [];
  for (const att of list) {
    const safe = basename(att.name).replace(/[^\w.\-一-龥]+/g, '_') || 'attachment';
    const dest = resolve(dir, safe);
    try {
      if (resolve(att.ref) !== dest) await copyFile(att.ref, dest);
      if (await stat(dest).then(() => true).catch(() => false)) names.push(safe);
    } catch {
      // 单个附件复制失败不阻塞任务；Worker 会把缺失情况交给模型自己处理
    }
  }
  return names;
}

export function workspacePath(dataDir: string, taskId: string): string {
  return resolve(dataDir, 'workspaces', taskId);
}

/** 任务的工作区：集群成员用共享目录，其它任务用自己的目录 */
export function workspaceOf(dataDir: string, task: Pick<Task, 'id' | 'workspace'>): string {
  return task.workspace ?? workspacePath(dataDir, task.id);
}

export function clusterWorkspace(dataDir: string, clusterId: string): string {
  return resolve(dataDir, 'clusters', clusterId);
}

function slug(text: string): string {
  return text.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 24) || 'member';
}
