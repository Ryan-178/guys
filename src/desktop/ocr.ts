/**
 * 屏幕文字 OCR 定位（移植自 OpenSky 的 app/pointing.js matchLabel / readWords）。
 *
 * OpenSky 内嵌 tesseract.js worker；Guys 单文件 exe 不带 wasm，改为调用系统里的 `tesseract`
 *（若已安装；本构建环境与多数 Linux 发行版可 apt install tesseract-ocr）。没有 tesseract 时安静返回 null，
 * 由无障碍控件表或视觉模型接手。
 */
import { execFile } from 'node:child_process';
import { findCommand } from '../runtime/computer.js';

export interface OcrWord {
  text: string;
  /** 0–1 */
  confidence: number;
  rect: { left: number; top: number; right: number; bottom: number };
  /** 位 1（2）：这是该行最后一个词 */
  flags: number;
}

/** 与 OpenSky 相同的判定：整行、唯一、高置信、英文/数字标签才算命中 */
export function matchLabel(
  words: OcrWord[],
  target: string,
  width: number,
  height: number,
): { x: number; y: number } | null {
  const clean = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const full = clean(target).replace(/^(?:the )/, '');
  // "the copy link" 可能指 "Copy link" 按钮，或 "Copy" 链接
  const names = [full, full.replace(/ (?:button|tab|link)$/, '')];
  if (names[1]!.length < 2 || /[^\x00-\x7f]/.test(target)) return null;
  const matches: Array<{ x: number; y: number }> = [];
  let line: Array<OcrWord & { text: string }> = [];
  for (const word of words) {
    const text = clean(word.text);
    if (text) line.push({ ...word, text });
    if (!(word.flags & 2)) continue;
    if (line.length > 1 && line[0]!.confidence < 0.65 && /^(?:ii|ll|il|li|1)$/.test(line[0]!.text)) line.shift();
    if (names.includes(line.map((w) => w.text).join(' ')) && line.every((w) => w.confidence >= 0.78)) {
      const rects = line.map((w) => w.rect);
      const x = Math.round((500 * (rects[0]!.left + rects.at(-1)!.right)) / width);
      const y = Math.round(
        (500 * (Math.min(...rects.map((r) => r.top)) + Math.max(...rects.map((r) => r.bottom)))) / height,
      );
      if (x >= 0 && x <= 1000 && y >= 0 && y <= 1000) matches.push({ x, y });
    }
    line = [];
  }
  return matches.length === 1 ? matches[0]! : null;
}

/** 解析 tesseract TSV 输出为词列表（带行尾标志） */
export function parseTesseractTsv(tsv: string): OcrWord[] {
  const rows = tsv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (rows.length < 2) return [];
  const header = rows[0]!.split('\t');
  const col = (name: string) => header.indexOf(name);
  const iLevel = col('level');
  const iBlock = col('block_num');
  const iPar = col('par_num');
  const iLine = col('line_num');
  const iLeft = col('left');
  const iTop = col('top');
  const iWidth = col('width');
  const iHeight = col('height');
  const iConf = col('conf');
  const iText = col('text');
  if ([iLevel, iBlock, iPar, iLine, iLeft, iTop, iWidth, iHeight, iConf, iText].some((i) => i < 0)) return [];
  const words: OcrWord[] = [];
  let lastLineKey = '';
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r]!.split('\t');
    if (Number(cols[iLevel]) !== 5) continue;
    const text = cols[iText] ?? '';
    if (!text.trim()) continue;
    const lineKey = `${cols[iBlock]}:${cols[iPar]}:${cols[iLine]}`;
    if (words.length && lineKey !== lastLineKey) words[words.length - 1]!.flags |= 2;
    lastLineKey = lineKey;
    const left = Number(cols[iLeft]);
    const top = Number(cols[iTop]);
    const w = Number(cols[iWidth]);
    const h = Number(cols[iHeight]);
    const conf = Number(cols[iConf]);
    words.push({
      text,
      confidence: Number.isFinite(conf) ? conf / 100 : 0,
      rect: { left, top, right: left + w, bottom: top + h },
      flags: 0,
    });
  }
  if (words.length) words[words.length - 1]!.flags |= 2;
  return words;
}

export function tesseractAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GUYS_TESSERACT || findCommand('tesseract'));
}

export function readWords(
  pngPath: string,
  opts: { lang?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<OcrWord[] | null> {
  const env = opts.env ?? process.env;
  const bin = env.GUYS_TESSERACT || findCommand('tesseract');
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      bin,
      [pngPath, 'stdout', '--psm', '11', '-l', opts.lang ?? 'eng', 'tsv'],
      { timeout: opts.timeoutMs ?? 8000, maxBuffer: 4 * 1024 * 1024, env },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          resolve(parseTesseractTsv(String(stdout)));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/** 在截图里找一处唯一、高置信的英文文字标签并返回 0–1000 中心坐标 */
export async function readLabel(
  pngPath: string,
  target: string,
  width: number,
  height: number,
  opts: { lang?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ x: number; y: number } | null> {
  const words = await readWords(pngPath, opts);
  if (!words) return null;
  return matchLabel(words, target, width, height);
}