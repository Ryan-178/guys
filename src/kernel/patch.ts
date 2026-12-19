/**
 * apply_patch 的 TypeScript 移植（与 OpenAI Codex 的 apply_patch 同语法、同匹配语义）。
 *
 * 为什么值得自己写：模型改大文件时最常用的不是「整篇重写」（贵、容易把没看的内容改丢），
 * 而是「按上下文定位、只改这几行」。fs.write 只能整篇覆盖，于是模型要么重写整篇，
 * 要么用 shell 跑 sed —— 后者既不可审计、也容易在引号转义上翻车。
 *
 * 语法（逐字兼容 Codex）：
 *   *** Begin Patch
 *   *** Add File: path/to/new.ts          （每行以 + 开头）
 *   *** Delete File: path/to/old.ts
 *   *** Update File: path/to/file.ts
 *   *** Move to: path/to/renamed.ts       （可选，跟在 Update File 后）
 *   @@ 可选上下文行（先定位到这一行，再从它后面开始找）
 *    context（空格开头 = 原样保留）
 *   -removed
 *   +added
 *   *** End of File                        （锚定文件末尾）
 *   *** End Patch
 *
 * 匹配语义（seekSequence）：精确 → 忽略行尾空白 → 两端 trim → Unicode 标点归一化，
 * 沿 Codex 的 4 级宽松度；都没有就报错，**不模糊到猜错行**。
 */

export interface UpdateChunk {
  changeContext?: string;
  oldLines: string[];
  newLines: string[];
  isEndOfFile: boolean;
}

export interface HunkAdd {
  type: 'add';
  path: string;
  contents: string;
}
export interface HunkDelete {
  type: 'delete';
  path: string;
}
export interface HunkUpdate {
  type: 'update';
  path: string;
  movePath?: string;
  chunks: UpdateChunk[];
}
export type Hunk = HunkAdd | HunkDelete | HunkUpdate;

export class PatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchError';
  }
}

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const ADD = '*** Add File: ';
const DELETE = '*** Delete File: ';
const UPDATE = '*** Update File: ';
const MOVE = '*** Move to: ';
const EOF_MARKER = '*** End of File';
const CTX = '@@ ';

/* ------------------------------------------------------------------ */
/* 解析                                                                */
/* ------------------------------------------------------------------ */

export function parsePatch(patch: string): Hunk[] {
  if (typeof patch !== 'string' || !patch.trim()) throw new PatchError('补丁是空的');
  // 容忍外层代码围栏（模型很爱包一层 ```）
  let text = patch.replace(/^\s*```[a-zA-Z]*\s*\n/, '').replace(/\n```\s*$/, '');
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  // 去掉尾部的空行与纯空白行（END 之后不许有非空内容）
  while (rawLines.length && rawLines[rawLines.length - 1]!.trim() === '') rawLines.pop();

  if (rawLines[0]?.trim() !== BEGIN) {
    throw new PatchError("补丁第一行必须是 '*** Begin Patch'（可以外面包 ``` 代码围栏）");
  }
  if (rawLines[rawLines.length - 1]?.trim() !== END) {
    throw new PatchError("补丁最后一行必须是 '*** End Patch'");
  }

  const hunks: Hunk[] = [];
  let i = 1;
  const last = rawLines.length - 1;

  const pushHeader = (trimmed: string): 'add' | 'delete' | 'update' | null => {
    if (trimmed.startsWith(ADD)) {
      const path = trimmed.slice(ADD.length).trim();
      if (!path) throw new PatchError('*** Add File: 后面缺少路径');
      hunks.push({ type: 'add', path, contents: '' });
      return 'add';
    }
    if (trimmed.startsWith(DELETE)) {
      const path = trimmed.slice(DELETE.length).trim();
      if (!path) throw new PatchError('*** Delete File: 后面缺少路径');
      hunks.push({ type: 'delete', path });
      return 'delete';
    }
    if (trimmed.startsWith(UPDATE)) {
      const path = trimmed.slice(UPDATE.length).trim();
      if (!path) throw new PatchError('*** Update File: 后面缺少路径');
      hunks.push({ type: 'update', path, chunks: [] });
      return 'update';
    }
    return null;
  };

  let mode: 'none' | 'add' | 'delete' | 'update' = 'none';

  for (i = 1; i < last; i += 1) {
    const line = rawLines[i]!;
    const trimmed = line.trim();

    // 哪些行是「新的 hunk 头」：只在 update 之外由 pushHeader 判定；
    // 在 update 内部，行以 '*** ' 开头且命中头标记时也要切换
    const isMarker =
      trimmed.startsWith(ADD) || trimmed.startsWith(DELETE) || trimmed.startsWith(UPDATE);

    if (isMarker) {
      const kind = pushHeader(trimmed);
      mode = kind ?? 'none';
      continue;
    }

    if (mode === 'none') {
      throw new PatchError(`第 ${i + 1} 行不是合法的 hunk 头：'${trimmed}'`);
    }

    if (mode === 'add') {
      const hunk = hunks[hunks.length - 1] as HunkAdd;
      if (line.startsWith('+')) {
        hunk.contents += `${line.slice(1)}\n`;
      } else if (trimmed === '') {
        // 容忍模型在末尾留的空行（不加内容）
        if (i === last - 1) continue;
        hunk.contents += '\n';
      } else {
        throw new PatchError(`第 ${i + 1} 行：Add File 的内容行必须以 '+' 开头，收到 '${trimmed}'`);
      }
      continue;
    }

    if (mode === 'delete') {
      throw new PatchError(`第 ${i + 1} 行：Delete File 后面不该再有内容 '${trimmed}'`);
    }

    // mode === 'update'
    const hunk = hunks[hunks.length - 1] as HunkUpdate;

    // Move to 只能出现在 Update File 之后、第一个块之前
    if (hunk.chunks.length === 0 && !hunk.movePath && line.trimEnd().startsWith(MOVE)) {
      hunk.movePath = line.trimEnd().slice(MOVE.length).trim();
      if (!hunk.movePath) throw new PatchError('*** Move to: 后面缺少路径');
      continue;
    }

    if (line.trimEnd() === EOF_MARKER) {
      const chunk = hunk.chunks[hunk.chunks.length - 1];
      if (!chunk || (chunk.oldLines.length === 0 && chunk.newLines.length === 0)) {
        throw new PatchError('*** End of File 前面没有任何改动行');
      }
      chunk.isEndOfFile = true;
      continue;
    }

    const updateLine = line.trimEnd();
    const isEmptyCtxMarker = updateLine === '@@';
    const isCtxMarker = updateLine.startsWith(CTX);

    if (isEmptyCtxMarker || isCtxMarker) {
      const prev = hunk.chunks[hunk.chunks.length - 1];
      if (prev && prev.oldLines.length === 0 && prev.newLines.length === 0) {
        throw new PatchError(`第 ${i + 1} 行：'@@' 前面是一个空块，没有内容`);
      }
      hunk.chunks.push({
        changeContext: isCtxMarker ? updateLine.slice(CTX.length) : undefined,
        oldLines: [],
        newLines: [],
        isEndOfFile: false,
      });
      continue;
    }

    // 第一个块前必须出现 @@（Codex 的硬要求；没有 @@ 直接开改会让人读不懂）
    if (hunk.chunks.length === 0) {
      throw new PatchError(`第 ${i + 1} 行：update hunk 要以 @@ 开头，收到 '${line}'`);
    }
    const chunk = hunk.chunks[hunk.chunks.length - 1]!;

    if (line === '') {
      // 裸空行 = 空上下文行
      chunk.oldLines.push('');
      chunk.newLines.push('');
      continue;
    }
    if (line.startsWith(' ')) {
      chunk.oldLines.push(line.slice(1));
      chunk.newLines.push(line.slice(1));
      continue;
    }
    if (line.startsWith('-')) {
      chunk.oldLines.push(line.slice(1));
      continue;
    }
    if (line.startsWith('+')) {
      chunk.newLines.push(line.slice(1));
      continue;
    }
    throw new PatchError(
      `第 ${i + 1} 行：update 块里的每一行都要以 ' '（上下文）、'+'（新增）或 '-'（删除）开头，收到 '${line}'`,
    );
  }

  if (!hunks.length) throw new PatchError('补丁里没有任何文件改动');
  for (const h of hunks) {
    if (h.type === 'update' && h.chunks.length === 0 && !h.movePath) {
      throw new PatchError(`Update File ${h.path} 没有任何修改块`);
    }
  }
  return hunks;
}

/* ------------------------------------------------------------------ */
/* 查找与替换                                                          */
/* ------------------------------------------------------------------ */

function normalisePunct(s: string): string {
  return s
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F]/g, ' ');
}

/**
 * 与 Codex 的 seek_sequence 同语义：从 start 起找 pattern 的起始行号。
 * 宽松度逐级放宽，但只在「找不到」时才降级 —— 精确命中永远优先。
 */
export function seekSequence(
  lines: string[],
  pattern: string[],
  start: number,
  eof: boolean,
): number | null {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return null;

  const end = lines.length - pattern.length;
  const from = eof ? Math.max(lines.length - pattern.length, start) : start;
  if (from > end) return null;

  const tryLevel = (eq: (a: string, b: string) => boolean): number | null => {
    for (let i = from; i <= end; i += 1) {
      let ok = true;
      for (let k = 0; k < pattern.length; k += 1) {
        if (!eq(lines[i + k]!, pattern[k]!)) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
    return null;
  };

  return (
    tryLevel((a, b) => a === b) ??
    tryLevel((a, b) => a.trimEnd() === b.trimEnd()) ??
    tryLevel((a, b) => a.trim() === b.trim()) ??
    tryLevel((a, b) => normalisePunct(a) === normalisePunct(b))
  );
}

export interface Replacement {
  start: number;
  oldLen: number;
  newLines: string[];
}

/** 把所有块换算成对原文件行的替换区间；任何一块定位失败就整份失败（不做部分应用） */
export function computeReplacements(originalLines: string[], hunks: UpdateChunk[], path: string): Replacement[] {
  const replacements: Replacement[] = [];
  let lineIndex = 0;

  for (const chunk of hunks) {
    if (chunk.changeContext !== undefined) {
      const idx = seekSequence(originalLines, [chunk.changeContext], lineIndex, false);
      if (idx === null) {
        throw new PatchError(`在 ${path} 里找不到上下文行 '${chunk.changeContext}'`);
      }
      lineIndex = idx + 1;
    }

    if (chunk.oldLines.length === 0) {
      // 纯新增（@@ 后只有 + 行）：插在文件末尾 / 当前位置
      replacements.push({ start: originalLines.length, oldLen: 0, newLines: [...chunk.newLines] });
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);

    // 补丁末尾的空串常常只是「文件结尾换行」的占位，不在行数组里 —— 去掉它再试一次
    if (found === null && pattern[pattern.length - 1] === '') {
      pattern = pattern.slice(0, -1);
      if (newSlice[newSlice.length - 1] === '') newSlice = newSlice.slice(0, -1);
      found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);
    }

    if (found === null) {
      throw new PatchError(
        `在 ${path} 里找不到要替换的行（第 ${lineIndex + 1} 行之后）。期望的上下文：\n${chunk.oldLines.join('\n')}`,
      );
    }

    replacements.push({ start: found, oldLen: pattern.length, newLines: [...newSlice] });
    lineIndex = found + pattern.length;
  }

  replacements.sort((a, b) => a.start - b.start);

  // 两个替换区间重叠说明补丁自身有矛盾，宁可报错也不猜
  for (let i = 1; i < replacements.length; i += 1) {
    const prev = replacements[i - 1]!;
    const cur = replacements[i]!;
    if (prev.start + prev.oldLen > cur.start) {
      throw new PatchError(`${path} 的补丁块之间有重叠，无法确定替换顺序`);
    }
  }
  return replacements;
}

/** 按替换区间生成新内容；保留原文件的换行风格（CRLF / LF）与末尾换行 */
export function applyChunksToText(original: string, chunks: UpdateChunk[], path: string): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = original.endsWith('\n');
  const lines = original.replace(/\r\n/g, '\n').split('\n');
  if (trailingNewline) lines.pop();

  const replacements = computeReplacements(lines, chunks, path);
  const out: string[] = [];
  let cursor = 0;
  for (const r of replacements) {
    out.push(...lines.slice(cursor, r.start));
    out.push(...r.newLines);
    cursor = r.start + r.oldLen;
  }
  out.push(...lines.slice(cursor));
  const joined = out.join(eol);
  return trailingNewline || out.length ? `${joined}${eol}` : joined;
}

/** 把一份补丁应用到内存里的「路径 → 文本」快照上（供工具层与单测共用） */
export interface PatchFileOp {
  op: 'add' | 'delete' | 'update' | 'move';
  path: string;
  to?: string;
  before?: string;
  after?: string;
}

export interface PatchResult {
  ops: PatchFileOp[];
  /** 每个被改文件的新内容（删除的不在其中） */
  files: Map<string, string>;
  /** 被删除 / 被移走的路径 */
  removed: Set<string>;
}

export function applyPatchInMemory(
  hunks: Hunk[],
  read: (path: string) => string | null,
): PatchResult {
  const files = new Map<string, string>();
  const removed = new Set<string>();
  const ops: PatchFileOp[] = [];

  const current = (path: string): string | null => {
    if (files.has(path)) return files.get(path)!;
    if (removed.has(path)) return null;
    return read(path);
  };

  for (const h of hunks) {
    if (h.type === 'add') {
      if (current(h.path) !== null) {
        throw new PatchError(`Add File 失败：${h.path} 已存在（改已有文件请用 Update File）`);
      }
      files.set(h.path, h.contents);
      removed.delete(h.path);
      ops.push({ op: 'add', path: h.path, after: h.contents });
      continue;
    }
    if (h.type === 'delete') {
      const before = current(h.path);
      if (before === null) throw new PatchError(`Delete File 失败：${h.path} 不存在`);
      files.delete(h.path);
      removed.add(h.path);
      ops.push({ op: 'delete', path: h.path, before });
      continue;
    }
    // update
    const before = current(h.path);
    if (before === null) throw new PatchError(`Update File 失败：${h.path} 不存在`);
    const after = applyChunksToText(before, h.chunks, h.path);
    if (h.movePath && h.movePath !== h.path) {
      if (current(h.movePath) !== null) throw new PatchError(`Move to 失败：${h.movePath} 已存在`);
      files.delete(h.path);
      removed.add(h.path);
      files.set(h.movePath, after);
      removed.delete(h.movePath);
      ops.push({ op: 'move', path: h.path, to: h.movePath, before, after });
    } else {
      files.set(h.path, after);
      ops.push({ op: 'update', path: h.path, before, after });
    }
  }

  return { ops, files, removed };
}

/** 紧凑的变更摘要（给 trace / 工具返回值用）：`@@ -12,2 +12,3 @@` 风格，带行数变化 */
export function summarizeOps(ops: PatchFileOp[]): string {
  const lines: string[] = [];
  for (const op of ops) {
    if (op.op === 'add') {
      const n = (op.after ?? '').split('\n').filter((l) => l !== '').length;
      lines.push(`A ${op.path}（新增 ${n} 行）`);
    } else if (op.op === 'delete') {
      const n = (op.before ?? '').split('\n').filter(Boolean).length;
      lines.push(`D ${op.path}（删除 ${n} 行）`);
    } else if (op.op === 'move') {
      lines.push(`R ${op.path} → ${op.to}`);
    } else {
      const a = (op.before ?? '').split('\n');
      const b = (op.after ?? '').split('\n');
      let same = 0;
      const min = Math.min(a.length, b.length);
      for (let i = 0; i < min && a[i] === b[i]; i += 1) same += 1;
      let tail = 0;
      while (tail < min - same && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
      const del = Math.max(0, a.length - same - tail - (a[a.length - 1] === '' ? 1 : 0));
      const add = Math.max(0, b.length - same - tail - (b[b.length - 1] === '' ? 1 : 0));
      lines.push(`M ${op.path}（-${Math.max(1, del)} +${Math.max(1, add)} 行）`);
    }
  }
  return lines.join('\n');
}