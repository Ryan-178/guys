import { spawn } from 'node:child_process';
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
  // GUYS_JSON=1 时日志走 stderr：stdout 只留一个 JSON 对象，管道和 jq 才不会被日志污染
  const out = process.env.GUYS_JSON === '1' ? process.stderr : process.stdout;
  out.write(`${COLORS.dim}${t}${COLORS.reset} ${color}${scope.padEnd(10)}${COLORS.reset} ${msg}\n`);
}

/**
 * 用系统默认浏览器打开一个地址。
 *
 * 单文件 exe 双击启动时，用户看到的是黑窗，不是工作台——
 * 所以启动完成后替他打开页面。失败就静默：服务器/无桌面环境下没浏览器是正常的，
 * 不该因为打不开浏览器就让服务起不来。
 */
export function openUrl(url: string): void {
  const stdio = process.env.GUYS_DEBUG ? 'inherit' : 'ignore';
  try {
    const child =
      process.platform === 'win32'
        ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio })
        : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 没浏览器就算了
  }
}

/**
 * 「跑一条命令行」的平台差异收在一处。
 *
 * Linux/macOS 走 bash -lc（登录 shell，PATH 和用户一致）；
 * Windows 没有 bash，用 cmd /d /s /c —— /d 跳过 AutoRun，/s 保留原始引号，
 * 这样 `foo "a b"` 这类命令的语义跟用户手动输入一致。
 */
export function shellSpec(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] };
  }
  return { file: '/bin/bash', args: ['-lc', command] };
}

/** 杀进程树：Windows 没有进程组，改用 taskkill /T；失败就杀单进程 */
/**
 * 杀掉一棵进程树。
 *
 * Linux/macOS 有进程组，`kill(-pid)` 一次带走；Windows 没有，
 * `taskkill /T` 只能顺着「当前快照里的父子关系」找——如果孙子已经和父进程脱钩
 * （父进程先退出、或被 double-fork 式地"放手"），它就漏掉了。
 * 所以这里先把整棵子树快照下来，再自底向上逐个 taskkill：
 * 漏网的那个 PID 也在清单里，照样杀。
 */
export function killTree(pid: number | undefined, child?: { kill: (sig?: NodeJS.Signals) => boolean }): void {
  void killTreeAsync(pid, child);
}

export async function killTreeAsync(
  pid: number | undefined,
  child?: { kill: (sig?: NodeJS.Signals) => boolean },
): Promise<void> {
  if (!pid) {
    child?.kill('SIGKILL');
    return;
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      child?.kill('SIGKILL');
      return;
    }
  }

  // Windows：先快照，再自底向上杀
  try {
    const tree = await winDescendants(pid);
    for (const id of tree.reverse()) {
      await runQuiet('taskkill', ['/PID', String(id), '/F', '/T']);
    }
    await runQuiet('taskkill', ['/PID', String(pid), '/F', '/T']);
    // 第二轮：这一小段时间里新生的孩子，靠 /T 兜
    const left = await winDescendants(pid);
    for (const id of left.reverse()) await runQuiet('taskkill', ['/PID', String(id), '/F']);
  } catch {
    child?.kill('SIGKILL');
  }
}

/** 跑一个短命令，不抛错、不等太久 */
function runQuiet(file: string, args: string[]): Promise<void> {
  return new Promise((resolvePromise) => {
    try {
      const p = spawn(file, args, { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        p.kill('SIGKILL');
        resolvePromise();
      }, 4_000);
      p.on('error', () => {
        clearTimeout(timer);
        resolvePromise();
      });
      p.on('close', () => {
        clearTimeout(timer);
        resolvePromise();
      });
    } catch {
      resolvePromise();
    }
  });
}

/**
 * 列出 root 的全部子孙 PID（不含 root 自己）。
 * 优先 PowerShell 的 CIM 查询；没有 PowerShell 就退 wmic；都失败返回空数组。
 */
async function winDescendants(root: number): Promise<number[]> {
  const pairs = await winProcessPairs();
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of pairs) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid)!.push(pid);
  }
  const out: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  const seen = new Set<number>(queue);
  while (queue.length) {
    const current = queue.shift()!;
    out.push(current);
    for (const kid of children.get(current) ?? []) {
      if (!seen.has(kid)) {
        seen.add(kid);
        queue.push(kid);
      }
    }
  }
  return out;
}

function winProcessPairs(): Promise<Array<[number, number]>> {
  const ps = [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
  ];
  return new Promise((resolvePromise) => {
    let out = '';
    let p;
    try {
      p = spawn('powershell', ps, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolvePromise([]);
      return;
    }
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      resolvePromise(parsePairs(out));
    }, 6_000);
    p.stdout?.on('data', (b: Buffer) => {
      if (out.length < 4_000_000) out += b.toString();
    });
    p.on('error', () => {
      clearTimeout(timer);
      resolvePromise([]);
    });
    p.on('close', () => {
      clearTimeout(timer);
      const pairs = parsePairs(out);
      if (pairs.length) resolvePromise(pairs);
      else resolvePromise(wmicPairs()); // PowerShell 被策略禁用时退 wmic
    });
  });
}

function wmicPairs(): Promise<Array<[number, number]>> {
  return new Promise((resolvePromise) => {
    let out = '';
    let p;
    try {
      p = spawn('wmic', ['process', 'get', 'ProcessId,ParentProcessId', '/format:csv'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolvePromise([]);
      return;
    }
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      resolvePromise(parseWmic(out));
    }, 6_000);
    p.stdout?.on('data', (b: Buffer) => {
      if (out.length < 4_000_000) out += b.toString();
    });
    p.on('error', () => {
      clearTimeout(timer);
      resolvePromise([]);
    });
    p.on('close', () => {
      clearTimeout(timer);
      resolvePromise(parseWmic(out));
    });
  });
}

function parsePairs(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

/** wmic csv：Node,ParentProcessId,ProcessId */
function parseWmic(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split(',');
    if (cells.length < 3) continue;
    const ppid = Number(cells[1]);
    const pid = Number(cells[2]);
    if (Number.isFinite(pid) && Number.isFinite(ppid)) out.push([pid, ppid]);
  }
  return out;
}
