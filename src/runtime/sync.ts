import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

/**
 * 工作区同步：节点进来时拿一份文本快照，结束时把改动传回去。
 *
 * 刻意只做「文本、小文件、新增/修改」：
 * - 不跟 symlink（防止把工作区外的文件读进快照）；
 * - 不传二进制（NUL 字节直接跳过）；
 * - 删除不传播（远端删文件不会删掉主机的文件），这一点在 README / 节点页写明。
 */
export interface WorkspaceFile {
  path: string;
  content: string;
}

export interface SyncLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDepth: number;
}

export const DEFAULT_SYNC_LIMITS: SyncLimits = {
  maxFiles: 400,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 6 * 1024 * 1024,
  maxDepth: 8,
};

const SKIP_DIRS = new Set(['node_modules', '.git', '.guys', 'dist', 'build', '.cache', '.next', 'target']);

export function collectWorkspace(
  root: string,
  limits: Partial<SyncLimits> = {},
): { files: WorkspaceFile[]; truncated: boolean } {
  const o = { ...DEFAULT_SYNC_LIMITS, ...limits };
  const files: WorkspaceFile[] = [];
  let total = 0;
  let truncated = false;
  if (!existsSync(root)) return { files, truncated };

  const walk = (dir: string, depth: number): void => {
    if (depth > o.maxDepth || files.length >= o.maxFiles || total >= o.maxTotalBytes) {
      truncated = true;
      return;
    }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (files.length >= o.maxFiles || total >= o.maxTotalBytes) {
        truncated = true;
        return;
      }
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const abs = resolve(dir, name);
      let info;
      try {
        // lstat：符号链接本身就是文件，不跟进去，避免读到工作区外
        info = lstatSync(abs);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      if (!info.isFile() || info.size > o.maxFileBytes) {
        truncated = true;
        continue;
      }
      let buf: Buffer;
      try {
        buf = readFileSync(abs);
      } catch {
        continue;
      }
      if (buf.subarray(0, 8192).includes(0)) continue; // 二进制不回传
      const content = buf.toString('utf8');
      if (total + content.length > o.maxTotalBytes) {
        truncated = true;
        return;
      }
      total += content.length;
      files.push({ path: relative(root, abs).split(sep).join('/'), content });
    }
  };

  walk(root, 0);
  return { files, truncated };
}

/** 路径上任何一段是 symlink 都拒绝：resolve() 只防 `..`，防不了「父目录是链接」。 */
function hasSymlink(root: string, rel: string): boolean {
  let cur = resolve(root);
  for (const part of rel.split(sep)) {
    if (!part) continue;
    cur = resolve(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      // 不存在的后续路径不可能再是链接，直接放行
      break;
    }
  }
  return false;
}

export type WorkspaceHashes = Record<string, string>;

/** 内容指纹：用于判断「同伴在我离开之后改过这个文件」 */
export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/** 把当前工作区的文本文件哈希下来，作为回传时的比较基准 */
export function hashWorkspace(root: string, filesList?: WorkspaceFile[]): WorkspaceHashes {
  const list = filesList ?? collectWorkspace(root).files;
  const out: WorkspaceHashes = {};
  for (const f of list) {
    const abs = resolve(root, f.path);
    if (!existsSync(abs)) {
      out[f.path] = hashText(f.content);
      continue;
    }
    try {
      out[f.path] = hashText(readFileSync(abs, 'utf8'));
    } catch {
      out[f.path] = hashText(f.content);
    }
  }
  return out;
}

/**
 * 带冲突检测的写回。
 *
 * 场景：集群里两个成员共享一块工作区。A 离开时看到 notes.md 是 v1，
 * B 在 A 跑的过程中把它改成 v2，A 回来又带着「基于 v1」的 v3 要写。
 * 以前是直接覆盖 —— v2 就没了，而且没人知道。
 * 现在：发现 base ≠ 当前，就把远端版本另存到 .guys/conflicts/<peer>/<path>，
 * 原文件保持 B 的版本，冲突路径回给调用方，由它写进任务备注。
 */
export function applyWorkspaceMerged(
  root: string,
  files: WorkspaceFile[],
  base: WorkspaceHashes | undefined,
  peer: string,
): { written: string[]; conflicts: string[] } {
  const written: string[] = [];
  const conflicts: string[] = [];
  for (const file of files.slice(0, DEFAULT_SYNC_LIMITS.maxFiles)) {
    if (typeof file.path !== 'string' || typeof file.content !== 'string') continue;
    if (file.content.length > DEFAULT_SYNC_LIMITS.maxFileBytes) continue;
    if (!file.path || file.path.includes('\0')) continue;
    const abs = resolve(root, file.path);
    const rel = relative(resolve(root), abs);
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(root, rel) !== abs) continue;
    if (hasSymlink(root, rel)) continue;
    mkdirSync(dirname(abs), { recursive: true });
    const prev = existsSync(abs) ? readFileSync(abs, 'utf8') : undefined;
    if (prev === file.content) continue;

    const baseHash = base?.[file.path.split(sep).join('/')];
    const changedUnderneath = baseHash && prev !== undefined && hashText(prev) !== baseHash;
    if (changedUnderneath) {
      const safePeer = peer.replace(/[^\w.-]+/g, '_').slice(0, 32) || 'peer';
      const sidecar = resolve(root, '.guys', 'conflicts', safePeer, rel);
      mkdirSync(dirname(sidecar), { recursive: true });
      writeFileSync(sidecar, file.content, 'utf8');
      conflicts.push(rel.split(sep).join('/'));
      continue;
    }

    writeFileSync(abs, file.content, 'utf8');
    written.push(rel.split(sep).join('/'));
  }
  return { written, conflicts };
}

export function applyWorkspace(root: string, files: WorkspaceFile[]): string[] {
  const written: string[] = [];
  for (const file of files.slice(0, DEFAULT_SYNC_LIMITS.maxFiles)) {
    if (typeof file.path !== 'string' || typeof file.content !== 'string') continue;
    if (file.content.length > DEFAULT_SYNC_LIMITS.maxFileBytes) continue;
    if (!file.path || file.path.includes('\0')) continue;
    const abs = resolve(root, file.path);
    const rel = relative(resolve(root), abs);
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(root, rel) !== abs) continue;
    if (hasSymlink(root, rel)) continue;
    mkdirSync(dirname(abs), { recursive: true });
    const prev = existsSync(abs) ? readFileSync(abs, 'utf8') : undefined;
    if (prev === file.content) continue;
    writeFileSync(abs, file.content, 'utf8');
    written.push(rel.split(sep).join('/'));
  }
  return written;
}
