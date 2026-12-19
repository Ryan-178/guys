import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Tool, ToolContext } from '../types.js';
import { argString } from './registry.js';
import { FsGuard } from '../kernel/fsguard.js';
import { applyPatchInMemory, parsePatch, summarizeOps, PatchError } from '../kernel/patch.js';

function guardOf(ctx: ToolContext): FsGuard {
  return new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
}

/** 原子写：同目录临时文件 + rename。rename 在同一文件系统上是原子的，写到一半崩了不会留半个文件 */
function writeAtomic(target: string, content: string, mode?: number): void {
  const tmp = join(dirname(target), `.guys-patch-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  writeFileSync(tmp, content, 'utf8');
  try {
    if (mode !== undefined) chmodSync(tmp, mode & 0o777);
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw err;
  }
}

export const patchTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'fs.patch',
    description:
      '按上下文给工作区里的文本文件打补丁（与 Codex apply_patch 同语法）。' +
      '对大文件做局部修改优先用它，而不是 fs.write 整篇重写：只发改动的那几行，省 token，也不会把没读到的内容改丢。' +
      '格式：以 `*** Begin Patch` 开头、`*** End Patch` 结尾；' +
      '`*** Update File: 路径` 之后每个块以 `@@` 开头，行首 ` ` 是保留的上下文、`-` 是删除、`+` 是新增；' +
      '`*** Add File: 路径` 每行以 `+` 开头；`*** Delete File: 路径`；改完还可跟 `*** Move to: 新路径`。' +
      '上下文要写够（至少 2~3 行）确保唯一定位；定位失败会整份拒绝，不会改一半。',
    parameters: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description: '完整补丁文本，*** Begin Patch 到 *** End Patch',
        },
      },
      required: ['patch'],
    },
  },
  async run(args, ctx) {
    const text = argString(args, 'patch');
    if (!text.trim()) return { ok: false, output: '缺少 patch 参数' };
    const guard = guardOf(ctx);

    let hunks;
    try {
      hunks = parsePatch(text);
    } catch (err) {
      return { ok: false, output: `补丁格式错误：${(err as Error).message}` };
    }

    // 先做权限检查（写入前）：任何一个路径被拒，整份不应用
    for (const h of hunks) {
      const target = h.type === 'update' && h.movePath ? h.movePath : h.path;
      const v = guard.check(h.path, 'write');
      if (!v.allowed) return { ok: false, output: `补丁被文件沙箱拒绝：${v.reason}` };
      if (target !== h.path) {
        const v2 = guard.check(target, 'write');
        if (!v2.allowed) return { ok: false, output: `补丁被文件沙箱拒绝：${v2.reason}` };
      }
    }

    // 读入内存快照 → 全部计算成功才落盘（相当于「事务」）
    let result;
    try {
      result = applyPatchInMemory(hunks, (relPath) => {
        const v = guard.check(relPath, 'read');
        if (!v.allowed) return null;
        if (!existsSync(v.abs)) return null;
        try {
          if (lstatSync(v.abs).isDirectory()) return null;
          return readFileSync(v.abs, 'utf8');
        } catch {
          return null;
        }
      });
    } catch (err) {
      if (err instanceof PatchError) return { ok: false, output: `补丁没应用：${err.message}` };
      throw err;
    }

    // 落盘（带回滚：中途失败恢复原始文件）
    const backups: Array<{ path: string; content: string | null; mode?: number }> = [];
    const snap = (abs: string) => {
      if (backups.some((b) => b.path === abs)) return;
      if (existsSync(abs)) backups.push({ path: abs, content: readFileSync(abs, 'utf8'), mode: lstatSync(abs).mode });
      else backups.push({ path: abs, content: null });
    };

    try {
      for (const [relPath, content] of result.files) {
        const abs = resolve(guard.check(relPath, 'write').abs);
        snap(abs);
        mkdirSync(dirname(abs), { recursive: true });
        const mode = existsSync(abs) ? lstatSync(abs).mode : undefined;
        writeAtomic(abs, content, mode);
      }
      for (const relPath of result.removed) {
        if (result.files.has(relPath)) continue;
        const v = guard.check(relPath, 'write');
        if (!v.allowed) continue;
        snap(v.abs);
        if (existsSync(v.abs)) rmSync(v.abs, { recursive: true, force: true });
      }
    } catch (err) {
      for (const b of backups.reverse()) {
        try {
          if (b.content === null) {
            if (existsSync(b.path)) rmSync(b.path, { force: true });
          } else {
            writeFileSync(b.path, b.content, 'utf8');
            if (b.mode !== undefined) chmodSync(b.path, b.mode & 0o777);
          }
        } catch {
          // 回滚尽力而为，不掩盖原始错误
        }
      }
      return { ok: false, output: `补丁写盘失败，已回滚：${(err as Error).message}` };
    }

    const summary = summarizeOps(result.ops);
    ctx.report(`fs.patch：${result.ops.length} 个文件`);
    return {
      ok: true,
      output: `补丁已应用，共 ${result.ops.length} 个文件：\n${summary}`,
      data: { files: result.ops.length, ops: result.ops.map((o) => ({ op: o.op, path: o.path, to: o.to })) },
    };
  },
};