import { xmlEscape, xmlUnescape, zipRead, zipWrite, type ZipEntry } from './zip.js';

/**
 * 原生 Office 运行时：直接读写 .docx / .xlsx，不依赖 LibreOffice、Python 或任何外部进程。
 *
 * 为什么值得自己写：模型替人产出文档是最常见的收尾动作，而「装个 LibreOffice 才能出 Word」
 * 在单文件分发里是致命的 —— 用户双击 exe，不该还需要先装一套 office 套件。
 * OOXML 本质就是 zip + 几个固定 XML，写对了 Word / Excel / WPS / Pages 都能打开。
 */

export type DocBlock =
  | { type: 'title'; text: string }
  | { type: 'heading'; level?: 1 | 2 | 3; text: string }
  | { type: 'para'; text: string }
  | { type: 'bullet'; text: string }
  | { type: 'number'; text: string }
  | { type: 'code'; text: string }
  | { type: 'quote'; text: string }
  | { type: 'pagebreak' }
  | { type: 'table'; header?: string[]; rows: string[][]; width?: number };

export interface DocxInput {
  title?: string;
  blocks: DocBlock[];
  author?: string;
}

const W_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

/** 行内标记：**加粗**、`等宽`、*斜体*。刻意只支持这三种，够用且不会猜错。 */
function runs(text: string, base?: { bold?: boolean; mono?: boolean; color?: string }): string {
  const out: string[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const push = (t: string, opts: { bold?: boolean; mono?: boolean; italic?: boolean }) => {
    if (!t) return;
    const props: string[] = [];
    if (opts.bold || base?.bold) props.push('<w:b/><w:bCs/>');
    if (opts.italic) props.push('<w:i/>');
    if (base?.mono || opts.mono) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>');
    if (base?.color) props.push(`<w:color w:val="${base.color}"/>`);
    const rpr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
    out.push(`<w:r>${rpr}<w:t xml:space="preserve">${xmlEscape(t)}</w:t></w:r>`);
  };
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index), {});
    const token = m[0];
    if (token.startsWith('**')) push(token.slice(2, -2), { bold: true });
    else if (token.startsWith('`')) push(token.slice(1, -1), { mono: true });
    else push(token.slice(1, -1), { italic: true });
    last = m.index + token.length;
  }
  push(text.slice(last), {});
  return out.join('');
}

function para(inner: string, opts: { style?: string; numId?: number; jc?: string; spacingAfter?: number } = {}): string {
  const ppr: string[] = [];
  if (opts.style) ppr.push(`<w:pStyle w:val="${opts.style}"/>`);
  if (opts.numId) ppr.push(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${opts.numId}"/></w:numPr>`);
  if (opts.spacingAfter !== undefined) ppr.push(`<w:spacing w:after="${opts.spacingAfter}"/>`);
  if (opts.jc) ppr.push(`<w:jc w:val="${opts.jc}"/>`);
  const props = ppr.length ? `<w:pPr>${ppr.join('')}</w:pPr>` : '';
  return `<w:p>${props}${inner}</w:p>`;
}

function table(block: Extract<DocBlock, { type: 'table' }>): string {
  const cols = Math.max(block.header?.length ?? 0, ...block.rows.map((r) => r.length), 1);
  const total = block.width ?? 9360; // A4 正文宽度（twip）
  const colW = Math.floor(total / cols);
  const grid = `<w:tblGrid>${Array.from({ length: cols }, () => `<w:gridCol w:w="${colW}"/>`).join('')}</w:tblGrid>`;
  const border =
    '<w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
      .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="D8D5CC"/>`)
      .join('') +
    '</w:tblBorders>';
  const row = (cells: string[], header: boolean) =>
    `<w:tr>${Array.from({ length: cols }, (_, i) => {
      const text = cells[i] ?? '';
      return (
        `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>` +
        `${header ? '<w:shd w:val="clear" w:color="auto" w:fill="F3F1EA"/>' : ''}</w:tcPr>` +
        `${para(runs(text, header ? { bold: true } : {}), { spacingAfter: 0 })}</w:tc>`
      );
    }).join('')}</w:tr>`;
  const head = block.header?.length ? row(block.header, true) : '';
  const body = block.rows.map((r) => row(r, false)).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>${border}</w:tblPr>${grid}${head}${body}</w:tbl>`;
}

function documentXml(input: DocxInput): string {
  const body: string[] = [];
  if (input.title) body.push(para(runs(input.title), { style: 'Title' }));
  for (const b of input.blocks) {
    switch (b.type) {
      case 'title':
        body.push(para(runs(b.text), { style: 'Title' }));
        break;
      case 'heading':
        body.push(para(runs(b.text), { style: `Heading${b.level ?? 1}` }));
        break;
      case 'para':
        body.push(para(runs(b.text)));
        break;
      case 'bullet':
        body.push(para(runs(b.text), { style: 'ListParagraph', numId: 1 }));
        break;
      case 'number':
        body.push(para(runs(b.text), { style: 'ListParagraph', numId: 2 }));
        break;
      case 'quote':
        body.push(para(runs(b.text, { color: '6B6862' }), { style: 'Quote' }));
        break;
      case 'code':
        // 代码块：按行拆成等宽段落，段前段后收紧，视觉上像一个整体
        for (const line of b.text.split('\n')) {
          body.push(para(runs(line || ' ', { mono: true }), { style: 'Code', spacingAfter: 0 }));
        }
        break;
      case 'table':
        body.push(table(b));
        body.push(para('', { spacingAfter: 0 }));
        break;
      case 'pagebreak':
        body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
        break;
      default:
        break;
    }
  }
  const sect =
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body>${body.join('')}${sect}</w:body></w:document>`;
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W_NS}>
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="288" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="240" w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="420" w:hanging="420"/><w:spacing w:after="80"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="420"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="D97757"/></w:pBdr></w:pPr><w:rPr><w:i/><w:color w:val="6B6862"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F5F3EE"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr></w:style>
</w:styles>`;

const NUMBERING_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W_NS}>
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="420"/></w:pPr><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/></w:rPr></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="singleLevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="420"/></w:pPr></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

const CONTENT_TYPES_DOCX = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

const ROOT_RELS_DOCX = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
</Relationships>`;

function coreProps(title: string, author: string): string {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xmlEscape(title)}</dc:title><dc:creator>${xmlEscape(author)}</dc:creator><cp:lastModifiedBy>${xmlEscape(author)}</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>
</cp:coreProperties>`;
}

const APP_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Guys</Application></Properties>`;

export function writeDocx(input: DocxInput): Buffer {
  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES_DOCX) },
    { name: '_rels/.rels', data: Buffer.from(ROOT_RELS_DOCX) },
    { name: 'word/document.xml', data: Buffer.from(documentXml(input)) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(DOC_RELS) },
    { name: 'word/styles.xml', data: Buffer.from(STYLES_XML) },
    { name: 'word/numbering.xml', data: Buffer.from(NUMBERING_XML) },
    { name: 'docProps/core.xml', data: Buffer.from(coreProps(input.title ?? 'Document', input.author ?? 'Guys')) },
    { name: 'docProps/app.xml', data: Buffer.from(APP_XML) },
  ];
  return zipWrite(entries);
}

/** 读 docx：还原成接近 Markdown 的纯文本，够模型理解和人复核 */
export function readDocx(buf: Buffer): string {
  const files = zipRead(buf);
  const xml = files.get('word/document.xml');
  if (!xml) throw new Error('不是有效的 docx：缺少 word/document.xml');
  const body = xml.toString('utf8');
  const lines: string[] = [];
  const blockRe = /<w:(p|tbl)\b[\s\S]*?<\/w:\1>/g;
  const textOf = (frag: string) =>
    [...frag.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => xmlUnescape(m[1])).join('');

  for (const m of body.matchAll(blockRe)) {
    const frag = m[0];
    if (m[1] === 'tbl') {
      for (const tr of frag.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
        const cells = [...tr[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)].map((c) => textOf(c[0]).trim());
        lines.push(`| ${cells.join(' | ')} |`);
      }
      lines.push('');
      continue;
    }
    const style = /<w:pStyle w:val="([^"]+)"/.exec(frag)?.[1] ?? '';
    const text = textOf(frag);
    if (/^Heading(\d)$/.test(style)) {
      const level = Number(style.slice(-1));
      lines.push(`${'#'.repeat(level)} ${text}`);
    } else if (style === 'Title') {
      lines.push(`# ${text}`, '');
    } else if (/<w:numPr>/.test(frag)) {
      // numId 1 = 项目符号，2 = 有序编号
      const numId = /<w:numId w:val="(\d+)"/.exec(frag)?.[1];
      lines.push(numId === '2' ? `1. ${text}` : `- ${text}`);
    } else if (style === 'Quote') {
      lines.push(`> ${text}`);
    } else {
      lines.push(text);
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// xlsx
// ---------------------------------------------------------------------------

export type Cell = string | number | boolean | null | undefined;

export interface SheetInput {
  name: string;
  rows: Cell[][];
  /** 列宽（字符数），不传按内容自动估 */
  widths?: number[];
  /** 表头加粗 + 冻结首行，默认 true */
  header?: boolean;
}

export interface XlsxInput {
  sheets: SheetInput[];
}

function colName(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function sheetNameSafe(name: string, fallback: string): string {
  const cleaned = name.replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31);
  return cleaned || fallback;
}

export function writeXlsx(input: XlsxInput): Buffer {
  const sheets = input.sheets.length ? input.sheets : [{ name: 'Sheet1', rows: [[]] }];
  const shared: string[] = [];
  const sharedIndex = new Map<string, number>();
  const strId = (s: string) => {
    const hit = sharedIndex.get(s);
    if (hit !== undefined) return hit;
    const id = shared.length;
    shared.push(s);
    sharedIndex.set(s, id);
    return id;
  };

  const sheetXmls = sheets.map((sheet, si) => {
    const name = sheetNameSafe(sheet.name, `Sheet${si + 1}`);
    sheet.name = name;
    const maxCols = Math.max(...sheet.rows.map((r) => r.length), 1);
    const widths =
      sheet.widths ??
      Array.from({ length: maxCols }, (_, c) => {
        const widest = Math.max(...sheet.rows.map((r) => String(r[c] ?? '').length), 8);
        return Math.min(60, Math.max(9, widest + 2));
      });
    const cols = `<cols>${widths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join('')}</cols>`;

    const rows = sheet.rows
      .map((row, ri) => {
        const cells = row
          .map((cell, ci) => {
            const ref = `${colName(ci)}${ri + 1}`;
            const style = sheet.header !== false && ri === 0 ? ' s="1"' : '';
            if (cell === null || cell === undefined || cell === '') return '';
            if (typeof cell === 'number' && Number.isFinite(cell)) return `<c r="${ref}"${style}><v>${cell}</v></c>`;
            if (typeof cell === 'boolean') return `<c r="${ref}"${style} t="b"><v>${cell ? 1 : 0}</v></c>`;
            // 看起来像数字的字符串保留成数字，Excel 里能直接算
            const raw = String(cell);
            const num = raw.trim() !== '' && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : null;
            if (num !== null && Math.abs(num) < 1e15 && raw.trim() === String(num)) {
              return `<c r="${ref}"${style}><v>${num}</v></c>`;
            }
            return `<c r="${ref}"${style} t="s"><v>${strId(raw)}</v></c>`;
          })
          .join('');
        return `<row r="${ri + 1}">${cells}</row>`;
      })
      .join('');

    const freeze = sheet.header !== false ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : '';
    return (
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<sheetViews><sheetView workbookViewId="0">${freeze}</sheetView></sheetViews>` +
      `${cols}<sheetData>${rows}</sheetData></worksheet>`
    );
  });

  const styleXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF3F1EA"/><bgColor indexed="64"/></patternFill></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `<dxfs count="0"/><tableStyles count="0"/>` +
    `</styleSheet>`;

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    sheets
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `</Types>`;

  const workbook =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
    sheets.map((s, i) => `<sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    `</sheets></workbook>`;

  const workbookRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    sheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${sheets.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    `</Relationships>`;

  const sharedXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">` +
    shared.map((s) => `<si><t xml:space="preserve">${xmlEscape(s)}</t></si>`).join('') +
    `</sst>`;

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes) },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      ),
    },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRels) },
    { name: 'xl/styles.xml', data: Buffer.from(styleXml) },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedXml) },
    ...sheetXmls.map((xml, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(xml) })),
  ];
  return zipWrite(entries);
}

/** 读 xlsx：还原成「工作表 → 行 → 单元格」 */
export function readXlsx(buf: Buffer): Array<{ name: string; rows: Cell[][] }> {
  const files = zipRead(buf);
  const workbook = files.get('xl/workbook.xml')?.toString('utf8');
  if (!workbook) throw new Error('不是有效的 xlsx：缺少 xl/workbook.xml');

  const shared: string[] = [];
  const sst = files.get('xl/sharedStrings.xml')?.toString('utf8');
  if (sst) {
    for (const si of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const text = [...si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlUnescape(m[1])).join('');
      shared.push(text);
    }
  }

  const names = [...workbook.matchAll(/<sheet\s[^>]*name="([^"]*)"/g)].map((m) => xmlUnescape(m[1]));
  const sheetFiles = [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort((a, b) => {
    const na = Number(/(\d+)/.exec(a)?.[1] ?? 0);
    const nb = Number(/(\d+)/.exec(b)?.[1] ?? 0);
    return na - nb;
  });

  return sheetFiles.map((file, si) => {
    const xml = files.get(file)!.toString('utf8');
    const rows: Cell[][] = [];
    for (const rowM of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: Cell[] = [];
      for (const cellM of rowM[1].matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cellM[1];
        const inner = cellM[2] ?? '';
        const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? '';
        const idx = ref ? [...ref].reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1 : cells.length;
        const type = /t="([^"]+)"/.exec(attrs)?.[1] ?? 'n';
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let value: Cell;
        if (type === 's') value = v === undefined ? null : (shared[Number(v)] ?? '');
        else if (type === 'inlineStr') {
          value = [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlUnescape(m[1])).join('');
        } else if (type === 'b') value = v === '1';
        else if (type === 'str') value = v === undefined ? '' : xmlUnescape(v);
        else value = v === undefined ? null : Number(v);
        while (cells.length < idx) cells.push(null);
        cells[idx] = value;
      }
      rows.push(cells);
    }
    return { name: names[si] ?? `Sheet${si + 1}`, rows };
  });
}

/** 把读回来的表拼成人能看的文本（给模型和终端看） */
export function xlsxToText(sheets: Array<{ name: string; rows: Cell[][] }>, maxRows = 200): string {
  return sheets
    .map((s) => {
      const rows = s.rows.slice(0, maxRows);
      const body = rows.map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c))).join('\t')).join('\n');
      const more = s.rows.length > maxRows ? `\n…（还有 ${s.rows.length - maxRows} 行未显示）` : '';
      return `## ${s.name}（${s.rows.length} 行）\n${body}${more}`;
    })
    .join('\n\n');
}