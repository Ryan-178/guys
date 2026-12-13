import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Task } from '../types.js';

/** 每个任务一个独立目录，物理隔离 worker，避免并行任务互相踩文件 */
export async function prepareWorkspace(dataDir: string, task: Task): Promise<string> {
  const dir = resolve(dataDir, 'workspaces', task.id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    resolve(dir, 'GUYS_TASK.md'),
    [
      `# ${task.title}`,
      '',
      `- 任务 ID: ${task.id}`,
      `- 目标: ${task.goal}`,
      task.detail ? `- 验收: ${task.detail}` : '',
      `- 来源: ${task.origin.channel} / ${task.origin.threadKey}`,
      '',
      '> 这个文件由 Guys 自动生成，只用于给执行者提供上下文。',
    ]
      .filter(Boolean)
      .join('\n'),
    'utf8',
  );
  return dir;
}

export function workspacePath(dataDir: string, taskId: string): string {
  return resolve(dataDir, 'workspaces', taskId);
}
