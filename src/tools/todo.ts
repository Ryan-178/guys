import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Tool } from '../types.js';

/**
 * 待办清单（对标 Claude Code 的 TodoWrite）。
 *
 * 为什么值得单独做一个工具：长任务里模型最容易犯的错不是不会做，是**忘了做到哪**。
 * 把计划写进一个结构化清单，模型下一轮自己读回来，人的 UI 也能看见进度。
 * 清单落在任务目录里而不是工作区，避免污染用户仓库的 git 状态。
 */
export interface TodoItem {
  text: string;
  status: 'pending' | 'doing' | 'done';
}

export interface TodoStoreOptions {
  /** 存放目录：通常是 dataDir/todos */
  dir: string;
}

export function todoPath(dir: string, taskId: string): string {
  return resolve(dir, `${taskId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

export function readTodos(dir: string, taskId: string): TodoItem[] {
  try {
    const parsed = JSON.parse(readFileSync(todoPath(dir, taskId), 'utf8')) as { items?: TodoItem[] };
    return (parsed.items ?? []).filter((i) => i && typeof i.text === 'string');
  } catch {
    return [];
  }
}

export function writeTodos(dir: string, taskId: string, items: TodoItem[]): void {
  const file = todoPath(dir, taskId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ taskId, items }, null, 2)}\n`, 'utf8');
}

export function createTodoTool(opts: TodoStoreOptions): Tool {
  return {
    risk: 'low', // 只写自己的任务清单，不碰用户文件
    schema: {
      name: 'todo.write',
      description:
        '维护当前任务的待办清单。多步任务先写清单再动手；每完成一步就更新状态，能避免漏做和重复做。' +
        '再次调用时用完整清单覆盖（不是追加）。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: '完整清单，按顺序排列',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: '这一步做什么（一句短话）' },
                status: { type: 'string', enum: ['pending', 'doing', 'done'], description: '状态，默认 pending' },
              },
              required: ['text'],
            },
          },
        },
        required: ['items'],
      },
    },
    async run(args, ctx) {
      const raw = args.items;
      if (!Array.isArray(raw)) return { ok: false, output: '缺少 items 数组' };
      const items: TodoItem[] = [];
      for (const entry of raw.slice(0, 40)) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as { text?: unknown; status?: unknown };
        const text = String(item.text ?? '').trim().slice(0, 200);
        if (!text) continue;
        const status = item.status === 'doing' || item.status === 'done' ? item.status : 'pending';
        items.push({ text, status });
      }
      if (items.length === 0) return { ok: false, output: '清单是空的，至少写一条' };
      writeTodos(opts.dir, ctx.task.id, items);
      const done = items.filter((i) => i.status === 'done').length;
      ctx.report(`清单 ${done}/${items.length}`);
      // 回显清单：模型的下一步判断直接基于这次返回值，不靠记忆
      return {
        ok: true,
        output: items.map((i, n) => `${n + 1}. [${i.status === 'done' ? 'x' : i.status === 'doing' ? '>' : ' '}] ${i.text}`).join('\n'),
        data: { items, done, total: items.length },
      };
    },
  };
}
