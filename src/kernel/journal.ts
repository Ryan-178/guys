import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { now } from './util.js';

export interface JournalRecord {
  seq: number;
  at: number;
  type: string;
  data: unknown;
}

/**
 * 只追加的 JSONL 事件日志。
 *
 * 设计取舍：
 * - 同步写（appendFileSync）+ 顺序号，保证单进程崩溃后能精确恢复到某一 seq；
 * - 不做 fsync 强一致，原型阶段够用；极端断电可能丢最后一行，
 *   读取时用 parseLines 容错跳过坏行。
 * - 压缩见 compact()：把历史折叠成一条 snapshot，保留尾部原始事件。
 */
export class Journal {
  private seq = 0;
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      const lines = parseLines(readFileSync(file, 'utf8'));
      this.seq = lines.length > 0 ? lines[lines.length - 1]!.seq : 0;
    }
  }

  get path(): string {
    return this.file;
  }

  get lastSeq(): number {
    return this.seq;
  }

  append(type: string, data: unknown): JournalRecord {
    const record: JournalRecord = { seq: ++this.seq, at: now(), type, data };
    appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  read(): JournalRecord[] {
    if (!existsSync(this.file)) return [];
    return parseLines(readFileSync(this.file, 'utf8'));
  }

  /** 折叠历史：一条 snapshot + 尾部 keepTail 条原始事件 */
  compact(snapshot: unknown, keepTail = 200): void {
    const records = this.read();
    const tail = records.slice(Math.max(0, records.length - keepTail));
    const head: JournalRecord = { seq: 0, at: now(), type: 'snapshot', data: snapshot };
    writeFileSync(this.file, [head, ...tail].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    this.seq = tail.length > 0 ? tail[tail.length - 1]!.seq : 0;
  }
}

export function parseLines(content: string): JournalRecord[] {
  const out: JournalRecord[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as JournalRecord);
    } catch {
      // 崩在半行：丢弃这一行
    }
  }
  return out;
}
