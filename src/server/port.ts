import { createServer } from 'node:net';

/**
 * 端口占用这件事，不该让用户看堆栈。
 *
 * 双击 exe 时最常见的情况是「上一次的 Guys 还开着」，此时正确的反应不是报错退出，
 * 而是把浏览器指到已经在跑的那个实例；如果占用者是别的程序，就顺延一个端口。
 */

/** 端口能不能绑（只 bind 不 listen 业务） */
export function portFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

/** 这个端口上是不是一个活着的 Guys：拿本地令牌问一次 /api/status */
export async function isGuysAt(port: number, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { provider?: unknown };
    return typeof body.provider === 'string';
  } catch {
    return false;
  }
}

/**
 * 选一个能用的端口。
 * - 端口上已有 Guys（令牌对得上）→ 直接复用，不重复启动第二个实例抢同一份数据；
 * - 端口被别的程序占着 → 顺延，最多试 10 个。
 */
export async function pickPort(opts: {
  host: string;
  port: number;
  token: string | undefined;
}): Promise<{ port: number; existing: boolean }> {
  if (await isGuysAt(opts.port, opts.token)) return { port: opts.port, existing: true };
  if (await portFree(opts.port, opts.host)) return { port: opts.port, existing: false };
  for (let delta = 1; delta <= 10; delta += 1) {
    const next = opts.port + delta;
    if (await portFree(next, opts.host)) return { port: next, existing: false };
  }
  throw new Error(`端口 ${opts.port}~${opts.port + 10} 都被占用`);
}
