import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import type { Tool, ToolContext } from '../types.js';
import { argNumber, argString } from './registry.js';
import { FsGuard, type FsAccess } from '../kernel/fsguard.js';

const MAX_READ = 20_000;

/**
 * 所有文件操作都被钉死在任务工作区内 —— 这是 Policy 之外的第二道物理边界。
 * 具体规则在 kernel/fsguard.ts：三档权限 + 受保护元数据 + symlink 边界。
 */
function guardOf(ctx: ToolContext): FsGuard {
  return new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
}

function inside(ctx: ToolContext, p: string, access: FsAccess = 'read'): string {
  const verdict = guardOf(ctx).assert(p, access);
  return verdict.abs;
}

export const readTool: Tool = {
  risk: 'low',
  schema: {
    name: 'fs.read',
    description: '读取工作区内的一个文本文件。可选 offset/limit 按行切片。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区的路径' },
        offset: { type: 'number', description: '起始行号（0 基）' },
        limit: { type: 'number', description: '最多读多少行' },
      },
      required: ['path'],
    },
  },
  async run(args, ctx) {
    const path = argString(args, 'path');
    if (!path) return { ok: false, output: '缺少 path 参数' };
    const abs = inside(ctx, path, 'read');
    const raw = await readFile(abs, 'utf8');
    const offset = argNumber(args, 'offset', 0);
    const limit = argNumber(args, 'limit', 0);
    let text = raw;
    if (offset > 0 || limit > 0) {
      const lines = raw.split('\n');
      text = lines.slice(offset, limit > 0 ? offset + limit : undefined).join('\n');
    }
    if (text.length > MAX_READ) text = `${text.slice(0, MAX_READ)}\n…（已截断，原文件 ${raw.length} 字符）`;
    return { ok: true, output: text, data: { path, bytes: raw.length } };
  },
};

export const listTool: Tool = {
  risk: 'low',
  schema: {
    name: 'fs.list',
    description: '列出工作区内某个目录的直接子项。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '目录，默认 .' } },
    },
  },
  async run(args, ctx) {
    const path = argString(args, 'path', '.');
    const abs = inside(ctx, path, 'read');
    const entries = await readdir(abs, { withFileTypes: true });
    const lines = entries
      .filter((e) => !e.name.startsWith('.git'))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 200)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return { ok: true, output: lines.join('\n') || '（空目录）', data: { path, count: lines.length } };
  },
};

export const writeTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'fs.write',
    description: '在工作区内创建或覆盖一个文本文件。父目录会自动创建。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区的路径' },
        content: { type: 'string', description: '完整文件内容' },
      },
      required: ['path', 'content'],
    },
  },
  async run(args, ctx) {
    const path = argString(args, 'path');
    const content = argString(args, 'content');
    if (!path) return { ok: false, output: '缺少 path 参数' };
    const abs = inside(ctx, path, 'write');
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
    ctx.report(`已写入 ${path}（${content.length} 字符）`);
    return { ok: true, output: `已写入 ${path}`, data: { path, bytes: content.length } };
  },
};

export const searchTool: Tool = {
  risk: 'low',
  schema: {
    name: 'fs.search',
    description: '在工作区内按正则搜索文本，返回命中行。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript 正则' },
        path: { type: 'string', description: '搜索起点目录，默认 .' },
        maxResults: { type: 'number', description: '最多返回多少行，默认 50' },
      },
      required: ['pattern'],
    },
  },
  async run(args, ctx) {
    const pattern = argString(args, 'pattern');
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'i');
    } catch (e) {
      return { ok: false, output: `正则非法：${(e as Error).message}` };
    }
    const start = inside(ctx, argString(args, 'path', '.'), 'read');
    const max = argNumber(args, 'maxResults', 50);
    const hits: string[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (hits.length >= max || depth > 6) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (hits.length >= max) return;
        if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist') continue;
        const abs = resolve(dir, e.name);
        if (e.isDirectory()) {
          await walk(abs, depth + 1);
          continue;
        }
        const info = await stat(abs).catch(() => null);
        if (!info || info.size > 512 * 1024) continue;
        const text = await readFile(abs, 'utf8').catch(() => null);
        if (!text) continue;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i]!)) {
            hits.push(`${relative(ctx.workspace, abs)}:${i + 1}: ${lines[i]!.trim().slice(0, 200)}`);
            if (hits.length >= max) return;
          }
        }
      }
    };

    await walk(start, 0);
    return { ok: true, output: hits.join('\n') || '（无命中）', data: { hits: hits.length } };
  },
};
