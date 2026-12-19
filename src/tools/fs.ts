import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import type { FileReadState, Tool, ToolContext } from '../types.js';
import { argNumber, argString } from './registry.js';
import { FsGuard, type FsAccess } from '../kernel/fsguard.js';

const MAX_READ = 20_000;
const MAX_READ_LINES = 2000;

function stateKey(abs: string): string {
  return resolve(abs);
}

function readState(ctx: ToolContext, abs: string): FileReadState | undefined {
  return ctx.fileState?.get(stateKey(abs));
}

function saveReadState(ctx: ToolContext, abs: string, info: { mtimeMs: number; size: number }, full: boolean): void {
  ctx.fileState?.set(stateKey(abs), { mtimeMs: info.mtimeMs, size: info.size, readAt: Date.now(), full });
}

/** 文件存在但本轮没读过 / 读后被外部改过时，拒绝整文件覆盖或精确编辑 */
async function requireFreshRead(
  ctx: ToolContext,
  abs: string,
  displayPath: string,
  opts: { fullNeeded?: boolean } = {},
): Promise<{ ok: true; exists: boolean } | { ok: false; output: string }> {
  const info = await stat(abs).catch(() => null);
  if (!info || !info.isFile()) return { ok: true, exists: false };
  if (!ctx.fileState) return { ok: true, exists: true };
  const st = readState(ctx, abs);
  if (!st) {
    return {
      ok: false,
      output:
        `先读后写：${displayPath} 已存在，但本轮还没有读过它。` +
        `请先调用 fs.read 读取现状（不要凭想象覆盖）；小改动优先用 fs.edit 做精确替换。`,
    };
  }
  if (Math.abs(st.mtimeMs - info.mtimeMs) > 1 || st.size !== info.size) {
    return {
      ok: false,
      output: `${displayPath} 在你上次读取之后被修改过（可能是外部改动）。请重新 fs.read 确认最新内容后再写入。`,
    };
  }
  if (opts.fullNeeded && !st.full) {
    return {
      ok: false,
      output: `${displayPath} 上次只读了片段。整文件覆盖前请先用 fs.read（不带 offset/limit）完整读一遍；如果只是局部修改，用 fs.edit 更省 token。`,
    };
  }
  return { ok: true, exists: true };
}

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
    const info = await stat(abs);
    const offset = Math.max(0, Math.floor(argNumber(args, 'offset', 0)));
    const requestedLimit = Math.floor(argNumber(args, 'limit', 0));
    const lines = raw.split('\n');
    // 末尾换行不算额外一行，避免“5 行的文件显示共 6 行”
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const start = Math.min(offset, lines.length);
    const limit = requestedLimit > 0 ? Math.min(requestedLimit, MAX_READ_LINES) : MAX_READ_LINES;
    const slice = lines.slice(start, start + limit);
    const numbered = slice.map((line, i) => `${start + i + 1}\t${line}`).join('\n');
    const truncatedChars = numbered.length > MAX_READ;
    let text = truncatedChars ? `${numbered.slice(0, MAX_READ)}\n…（输出超过 ${MAX_READ} 字符已截断）` : numbered;
    const moreLines = start + slice.length < lines.length;
    if (moreLines) text += `\n…（共 ${lines.length} 行，已显示第 ${start + 1}~${start + slice.length} 行；用 offset/limit 继续读取）`;
    const full = start === 0 && !moreLines && !truncatedChars;
    saveReadState(ctx, abs, info, full);
    const notice = raw.length === 0 ? '（空文件）' : text;
    return { ok: true, output: notice, data: { path, bytes: raw.length, lines: lines.length, full } };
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
    const fresh = await requireFreshRead(ctx, abs, path, { fullNeeded: true });
    if (!fresh.ok) return { ok: false, output: fresh.output };
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
    const info = await stat(abs).catch(() => null);
    if (info) saveReadState(ctx, abs, info, true);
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


export const editTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'fs.edit',
    description:
      '对工作区内的已有文本文件做精确替换（只需给出要改的片段，不用重发整个文件，省 token 也更安全）。' +
      'oldText 必须在文件中恰好命中一处；要替换多处请传 replaceAll:true 或提供更长的上下文。' +
      '修改已有文件前必须先 fs.read；整文件重写只用于新文件或彻底重写。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区的路径' },
        oldText: { type: 'string', description: '要被替换的原文（精确匹配，包含空白与换行）' },
        newText: { type: 'string', description: '替换后的文本（可为空字符串，表示删除）' },
        replaceAll: { type: 'boolean', description: '替换所有匹配（默认 false，只允许唯一匹配）' },
      },
      required: ['path', 'oldText', 'newText'],
    },
  },
  async run(args, ctx) {
    const path = argString(args, 'path');
    const oldText = argString(args, 'oldText');
    const newText = argString(args, 'newText');
    if (!path) return { ok: false, output: '缺少 path 参数' };
    if (!oldText) return { ok: false, output: 'oldText 不能为空；要新建文件或整文件重写请用 fs.write。' };
    if (oldText === newText) return { ok: false, output: 'oldText 与 newText 相同，没有需要修改的内容。' };
    const abs = inside(ctx, path, 'write');
    const fresh = await requireFreshRead(ctx, abs, path);
    if (!fresh.ok) return { ok: false, output: fresh.output };
    if (!fresh.exists) return { ok: false, output: `文件不存在：${path}。新建文件请用 fs.write（父目录会自动创建）。` };
    const raw = await readFile(abs, 'utf8');
    const count = raw.split(oldText).length - 1;
    if (count === 0) {
      return { ok: false, output: `没有找到 oldText（${path}）。请先用 fs.read 确认原文（包括缩进与换行），再精确匹配。` };
    }
    const replaceAll = args.replaceAll === true;
    if (count > 1 && !replaceAll) {
      return { ok: false, output: `oldText 在 ${path} 中命中了 ${count} 处。请提供更长的上下文使其唯一，或设置 replaceAll:true。` };
    }
    const next = replaceAll ? raw.split(oldText).join(newText) : raw.replace(oldText, newText);
    await writeFile(abs, next, 'utf8');
    const info = await stat(abs).catch(() => null);
    if (info) {
      const prev = readState(ctx, abs);
      saveReadState(ctx, abs, info, prev?.full ?? false);
    }
    const firstAt = raw.indexOf(oldText);
    const line = raw.slice(0, firstAt).split('\n').length;
    ctx.report(`已编辑 ${path}（第 ${line} 行${count > 1 && replaceAll ? `，共 ${count} 处` : ''}）`);
    return {
      ok: true,
      output: `已编辑 ${path}：替换 ${replaceAll ? count : 1} 处（首次命中在第 ${line} 行）。`,
      data: { path, replacements: replaceAll ? count : 1, line },
    };
  },
};
