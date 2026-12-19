import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 无控制台启动（Windows GUI 子系统 / 双击 exe / 被服务管理器拉起）时，
 * stdout/stderr 的句柄可能是无效的：第一次 `process.stdout.write` 就会抛 EBADF，
 * 而日志、进度、甚至 uncaughtException 的处理都在写它 —— 一抛就直接死了。
 *
 * 这里把两个流包一层：正常写就走原路；写失败就落到 `<dataDir>/guys.log`，
 * 再把错误事件吞掉。开发态（终端里跑）行为完全不变。
 */
export function guardStdio(logFile: string): { logFile: string; fallback: boolean } {
  mkdirSync(dirname(logFile), { recursive: true });
  let fallback = false;
  let sink: WriteStream | null = null;

  const openSink = (): WriteStream | null => {
    if (sink) return sink;
    try {
      sink = createWriteStream(logFile, { flags: 'a' });
      sink.on('error', () => {
        sink = null;
      });
    } catch {
      sink = null;
    }
    return sink;
  };

  const wrap = (stream: NodeJS.WriteStream, tag: string) => {
    const original = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    const patched = (chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
      try {
        return original(chunk, encoding, callback);
      } catch {
        fallback = true;
        const out = openSink();
        if (out) {
          try {
            out.write(`${tag} ${String(chunk)}`);
          } catch {
            /* 日志也写不进去就算了，不能因为日志把进程带走 */
          }
        }
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') {
          try {
            (done as () => void)();
          } catch {
            /* 忽略 */
          }
        }
        return true;
      }
    };
    (stream as unknown as { write: typeof patched }).write = patched;
    // 异步错误（EPIPE 等）同样不该让进程崩掉
    stream.on('error', () => {});
  };

  wrap(process.stdout, 'out');
  wrap(process.stderr, 'err');
  return { logFile, fallback };
}