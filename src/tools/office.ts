import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import type { Tool } from '../types.js';
import { readDocx, readXlsx, writeDocx, writeXlsx, xlsxToText, type DocBlock, type SheetInput } from '../kernel/office.js';

/**
 * office.* —— 原生产出 Word / Excel，不依赖 LibreOffice 或 Python。
 *
 * 沙箱里也允许写：这不引入新进程，只是往工作区里放文件，跟 fs.write 同级风险。
 * 路径约束和 fs.write 保持一致：解析到工作区之外就拒绝。
 */

function resolveInWorkspace(workspace: string, target: string): { path: string; outside: boolean } {
  const path = resolve(workspace, target);
  const rel = path.startsWith(workspace) ? path.slice(workspace.length) : '';
  return { path, outside: !rel || rel.startsWith('..') };
}

function ensureExt(path: string, ext: string): string {
  return extname(path).toLowerCase() === ext ? path : `${path}${ext}`;
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 校验并归一化 blocks，同时给出人类可读的错误，别让模型自己猜哪里错了 */
function normalizeBlocks(raw: unknown): { blocks: DocBlock[]; error?: string } {
  if (!Array.isArray(raw)) return { blocks: [], error: 'blocks 必须是数组' };
  const out: DocBlock[] = [];
  for (const [i, entry] of raw.entries()) {
    if (!entry || typeof entry !== 'object') return { blocks: [], error: `第 ${i + 1} 个 block 不是对象` };
    const b = entry as Record<string, unknown>;
    const type = String(b.type ?? 'para');
    const text = typeof b.text === 'string' ? b.text : '';
    if (type === 'table') {
      const rows = Array.isArray(b.rows)
        ? b.rows.filter(Array.isArray).map((r) => (r as unknown[]).map((c) => String(c ?? '')))
        : [];
      const header = Array.isArray(b.header) ? (b.header as unknown[]).map((c) => String(c ?? '')) : undefined;
      if (!rows.length && !header) return { blocks: [], error: `第 ${i + 1} 个 table 没有内容` };
      out.push({ type: 'table', header, rows });
      continue;
    }
    if (type === 'pagebreak') {
      out.push({ type: 'pagebreak' });
      continue;
    }
    if (!text.trim()) continue;
    if (type === 'heading') {
      const level = Number(b.level ?? 1);
      out.push({ type: 'heading', level: level === 2 || level === 3 ? level : 1, text });
    } else if (type === 'bullet' || type === 'number' || type === 'code' || type === 'quote' || type === 'title') {
      out.push({ type, text } as DocBlock);
    } else {
      out.push({ type: 'para', text });
    }
  }
  if (!out.length) return { blocks: [], error: 'blocks 里没有有效内容' };
  return { blocks: out };
}

export const docxWriteTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'office.write_docx',
    description:
      '生成 Word 文档（.docx），原生写出，不依赖 LibreOffice。' +
      'blocks 按顺序渲染：title / heading(level 1-3) / para / bullet / number / code / quote / table / pagebreak。' +
      '正文支持 **加粗**、*斜体*、`等宽` 三种行内标记。交付给人看的报告优先用它，而不是写 .txt 或 .md。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '输出路径（相对工作区），可以不带 .docx 后缀' },
        title: { type: 'string', description: '文档标题，写了会作为大标题放在最前面' },
        blocks: {
          type: 'array',
          description: '正文块，按顺序渲染',
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['title', 'heading', 'para', 'bullet', 'number', 'code', 'quote', 'table', 'pagebreak'],
              },
              text: { type: 'string', description: '文本内容（table / pagebreak 不用）' },
              level: { type: 'number', description: 'heading 的层级 1-3' },
              header: { type: 'array', items: { type: 'string' }, description: 'table 的表头' },
              rows: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'table 的数据行' },
            },
            required: ['type'],
          },
        },
      },
      required: ['path', 'blocks'],
    },
  },
  async run(args, ctx) {
    const rel = String(args.path ?? '').trim();
    if (!rel) return { ok: false, output: '缺少 path' };
    const { path, outside } = resolveInWorkspace(ctx.workspace, rel);
    if (outside) return { ok: false, output: `拒绝写到工作区之外：${rel}` };
    const { blocks, error } = normalizeBlocks(args.blocks);
    if (error) return { ok: false, output: `blocks 有问题：${error}` };

    const target = ensureExt(path, '.docx');
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '';
    const buf = writeDocx({ title: title || undefined, blocks });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, buf);

    const chars = JSON.stringify(blocks).length;
    ctx.report(`docx ${sizeLabel(buf.length)}`);
    const relPath = target.slice(ctx.workspace.length + 1);
    return {
      ok: true,
      output: `已生成 ${relPath}（${sizeLabel(buf.length)}，${blocks.length} 个块，约 ${chars} 字）`,
      data: { path: relPath, bytes: buf.length, blocks: blocks.length, format: 'docx' },
    };
  },
};

export const xlsxWriteTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'office.write_xlsx',
    description:
      '生成 Excel 表格（.xlsx），原生写出，不依赖 LibreOffice。' +
      '每张表给 name + rows（二维数组，第一行当表头，自动加粗并冻结）。数字会被写成数值型，能直接在 Excel 里算。' +
      '做数据整理、报价单、对账表、排期表优先用它。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '输出路径（相对工作区），可省略 .xlsx 后缀' },
        sheets: {
          type: 'array',
          description: '工作表列表',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '表名' },
              rows: {
                type: 'array',
                description: '二维数组，第一行为表头',
                items: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } },
              },
              widths: { type: 'array', items: { type: 'number' }, description: '列宽，可省略（自动估算）' },
              header: { type: 'boolean', description: '首行是否当表头（默认 true：加粗 + 冻结）' },
            },
            required: ['name', 'rows'],
          },
        },
      },
      required: ['path', 'sheets'],
    },
  },
  async run(args, ctx) {
    const rel = String(args.path ?? '').trim();
    if (!rel) return { ok: false, output: '缺少 path' };
    const { path, outside } = resolveInWorkspace(ctx.workspace, rel);
    if (outside) return { ok: false, output: `拒绝写到工作区之外：${rel}` };
    if (!Array.isArray(args.sheets) || args.sheets.length === 0) return { ok: false, output: 'sheets 不能为空' };

    const sheets: SheetInput[] = [];
    for (const [i, raw] of (args.sheets as unknown[]).slice(0, 20).entries()) {
      if (!raw || typeof raw !== 'object') return { ok: false, output: `第 ${i + 1} 张表不是对象` };
      const s = raw as Record<string, unknown>;
      const rows = Array.isArray(s.rows) ? (s.rows as unknown[][]).filter(Array.isArray) : [];
      if (!rows.length) return { ok: false, output: `表「${String(s.name ?? i + 1)}」没有 rows` };
      sheets.push({
        name: String(s.name ?? `Sheet${i + 1}`),
        rows: rows.map((r) => r.map((c) => (c === null || c === undefined ? null : (c as string | number)))),
        widths: Array.isArray(s.widths) ? (s.widths as number[]) : undefined,
        header: s.header !== false,
      });
    }

    const target = ensureExt(path, '.xlsx');
    const buf = writeXlsx({ sheets });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, buf);

    ctx.report(`xlsx ${sizeLabel(buf.length)}`);
    const relPath = target.slice(ctx.workspace.length + 1);
    const detail = sheets.map((s) => `${s.name} ${s.rows.length} 行`).join('、');
    return {
      ok: true,
      output: `已生成 ${relPath}（${sizeLabel(buf.length)}；${detail}）`,
      data: { path: relPath, bytes: buf.length, sheets: sheets.map((s) => ({ name: s.name, rows: s.rows.length })), format: 'xlsx' },
    };
  },
};

export const officeReadTool: Tool = {
  risk: 'low',
  schema: {
    name: 'office.read',
    description: '读取 .docx / .xlsx 内容（还原为文本）。改文档前先读，别凭猜。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（相对工作区）' },
        sheet: { type: 'string', description: 'xlsx 只读某一张表' },
        maxChars: { type: 'number', description: '最多返回多少字符，默认 12000' },
      },
      required: ['path'],
    },
  },
  async run(args, ctx) {
    const rel = String(args.path ?? '').trim();
    if (!rel) return { ok: false, output: '缺少 path' };
    const { path, outside } = resolveInWorkspace(ctx.workspace, rel);
    if (outside) return { ok: false, output: `拒绝读取工作区之外的文件：${rel}` };
    const ext = extname(path).toLowerCase();
    const maxChars = Math.min(80_000, Math.max(500, Number(args.maxChars ?? 12_000)));
    let buf: Buffer;
    try {
      buf = readFileSync(path);
    } catch (err) {
      return { ok: false, output: `读不到 ${rel}：${(err as Error).message}` };
    }
    try {
      let text: string;
      if (ext === '.docx') text = readDocx(buf);
      else if (ext === '.xlsx') {
        const sheets = readXlsx(buf);
        const only = typeof args.sheet === 'string' ? args.sheet : '';
        text = xlsxToText(only ? sheets.filter((s) => s.name === only) : sheets);
      } else {
        return { ok: false, output: `office.read 只认 .docx / .xlsx，收到 ${ext || '无后缀'}` };
      }
      const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字）` : text;
      return { ok: true, output: clipped, data: { path: rel, bytes: statSync(path).size } };
    } catch (err) {
      return { ok: false, output: `解析失败：${(err as Error).message}` };
    }
  },
};