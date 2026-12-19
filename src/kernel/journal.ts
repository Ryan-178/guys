import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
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
 * - 压缩见 compact()：把历史折叠成一条 snapshot，保留尾部原始事件；
 * - 自动轮转：超过 maxBytes 就调 snapshotter 折一次，避免长跑任务把 JSONL 撑到几个 G。
 *   压缩走「写临时文件再 rename」，任何时刻被读到的都是完整文件。
 */
export interface JournalOptions {
  /** 超过这个字节数自动压缩一次；0 或未填表示不自动压缩 */
  maxBytes?: number;
  /** 压缩时保留多少条尾部原始事件 */
  keepTail?: number;
  /** 生成 snapshot 的回调：通常是 store 的当前状态 */
  snapshot?: () => unknown;
}

export class Journal {
  private seq = 0;
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly keepTail: number;
  private snapshotter?: () => unknown;
  private bytes = 0;

  constructor(file: string, opts: JournalOptions = {}) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    this.maxBytes = opts.maxBytes ?? 0;
    this.keepTail = opts.keepTail ?? 200;
    this.snapshotter = opts.snapshot;
    if (existsSync(file)) {
      const lines = parseLines(readFileSync(file, 'utf8'));
      this.seq = lines.length > 0 ? lines[lines.length - 1]!.seq : 0;
      this.bytes = statSync(file).size;
    }
  }

  /** 交给上层挂 snapshot 来源：Journal 本身不懂状态，只负责存 */
  setSnapshotter(fn: () => unknown): void {
    this.snapshotter = fn;
  }

  get sizeBytes(): number {
    return this.bytes;
  }

  get path(): string {
    return this.file;
  }

  get lastSeq(): number {
    return this.seq;
  }

  append(type: string, data: unknown): JournalRecord {
    const line = `${JSON.stringify({ seq: this.seq + 1, at: now(), type, data })}\n`;
    const record: JournalRecord = { seq: ++this.seq, at: now(), type, data };
    this.bytes += Buffer.byteLength(line);
    appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    this.rotateIfNeeded();
    return record;
  }

  /** 超过阈值就压缩：snapshotter 抛错也不能让业务写入受影响 */
  private rotateIfNeeded(): void {
    if (this.maxBytes <= 0 || this.bytes < this.maxBytes || !this.snapshotter) return;
    try {
      this.compact(this.snapshotter(), this.keepTail);
    } catch {
      // 压缩失败保留原文件，下次再试
    }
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
    const content = [head, ...tail].map((r) => JSON.stringify(r)).join('\n') + '\n';
    // rename 是原子的：读取方要么看到旧文件，要么看到新文件，不会看到半截
    const tmp = `${this.file}.compact`;
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, this.file);
    this.seq = tail.length > 0 ? tail[tail.length - 1]!.seq : 0;
    this.bytes = Buffer.byteLength(content);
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
