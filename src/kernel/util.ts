import { randomBytes } from 'node:crypto';

/** 短 id：前缀 + 8 位 base36，日志里可读、不重复 */
export function id(prefix: string): string {
  const rand = randomBytes(6).readUIntBE(0, 6).toString(36).slice(-8);
  return `${prefix}_${rand}`;
}

export function now(): number {
  return Date.now();
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`;
}

/** 粗略 token 估算：中英混排按 2.6 字符/token 计，足够做预算闸口 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.6);
}

export function safeJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** 带节流的进度上报，避免工具刷爆 trace */
export function throttle<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let last = 0;
  return (...args: A) => {
    const t = Date.now();
    if (t - last < ms) return;
    last = t;
    fn(...args);
  };
}

export const COLORS = {
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

export function log(scope: string, msg: string, color = COLORS.gray): void {
  const t = new Date().toISOString().slice(11, 19);
  process.stdout.write(`${COLORS.dim}${t}${COLORS.reset} ${color}${scope.padEnd(10)}${COLORS.reset} ${msg}\n`);
}
