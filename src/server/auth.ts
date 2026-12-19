import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, RequestHandler } from 'express';
import type { GuysConfig } from '../types.js';

/**
 * 工作台本体的鉴权。
 *
 * 设计取舍（参考 Jupyter / Ollama 这类本机服务）：
 * - 默认只绑 127.0.0.1，此时"能连上"本身已经等价于"在本机有账号"；
 * - 仍然发令牌，因为同一台机器上的其他进程、以及浏览器里的第三方页面都可能来打接口；
 * - 令牌三种携带方式：`Authorization: Bearer`、`X-Guys-Token` 头、`?token=`、cookie；
 * - 回环请求首次访问页面时自动把令牌种进 HttpOnly + SameSite=Strict 的 cookie，
 *   这样前端零改动就能拿到权限，而跨站请求带不上这个 cookie；
 * - 写操作额外校验 Origin，挡住"同站但跨源"的构造请求；
 * - 绑非回环地址时，没有显式令牌就直接拒绝启动（fail closed），不靠"用户自己会注意"。
 */
const COOKIE = 'guys_token';
const COOKIE_MAX_AGE = 30 * 24 * 3600 * 1000;

export function resolveAuthToken(config: GuysConfig): string {
  if (config.authToken && config.authToken.trim()) return config.authToken.trim();
  const file = join(config.dataDir, 'auth-token');
  try {
    if (existsSync(file)) {
      const saved = readFileSync(file, 'utf8').trim();
      if (saved) {
        config.authToken = saved;
        return saved;
      }
    }
    const token = randomBytes(24).toString('base64url');
    mkdirSync(config.dataDir, { recursive: true });
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // 某些文件系统（如挂载的 tmpfs）不支持 chmod，忽略即可
    }
    config.authToken = token;
    return token;
  } catch {
    // 数据目录不可写时退化成进程内随机令牌：至少不会变成"无鉴权"
    const token = config.authToken ?? randomBytes(24).toString('base64url');
    config.authToken = token;
    return token;
  }
}

/** 绑非回环地址却没有令牌：宁可启动失败，也不静默开出无鉴权端口 */
export function assertBindSafety(config: GuysConfig): { host: string; token: string } {
  const host = (config.serverHost || '127.0.0.1').trim();
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  const explicit = Boolean(config.authToken && config.authToken.trim());
  if (!loopback && !explicit) {
    throw new Error(
      `拒绝在 ${host} 上启动：监听非回环地址时必须显式设置 GUYS_AUTH_TOKEN，` +
        '否则任何能访问该端口的人都能在你的机器上执行命令。' +
        '如果只是想本机使用，删掉 GUYS_HOST 即可（默认 127.0.0.1）。',
    );
  }
  return { host, token: resolveAuthToken(config) };
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieToken(req: Request): string {
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (cookies?.[COOKIE]) return cookies[COOKIE]!;
  // 没装 cookie-parser，手动解析，避免为一个字段多拉一个依赖
  const raw = String(req.headers.cookie ?? '');
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === COOKIE) return rest.join('=');
  }
  return '';
}

function presentedToken(req: Request): string {
  const header = String(req.headers.authorization ?? '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  const custom = req.headers['x-guys-token'];
  if (typeof custom === 'string' && custom) return custom;
  const query = req.query?.token;
  if (typeof query === 'string' && query) return query;
  return cookieToken(req);
}

export function isLoopback(req: Request): boolean {
  const ip = req.ip || req.socket.remoteAddress || '';
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip.startsWith('127.') ||
    ip === '::ffff:127.0.0.1'
  );
}

/** 写操作要求同源：Origin 存在且 Host 对不上就拒绝 */
function sameOrigin(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const origin = String(req.headers.origin ?? '');
  if (!origin) return true; // 非浏览器客户端（curl / nodes / SDK）不带 Origin
  try {
    const host = new URL(origin).host;
    return host === String(req.headers.host ?? '');
  } catch {
    return false;
  }
}

export function authMiddleware(token: string, extraVerifier?: (presented: string) => boolean): RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    // 节点接口有自己的一套令牌（GUYS_NODE_TOKEN），在各自路由里校验
    if (req.path.startsWith('/api/nodes')) return next();
    const presented = presentedToken(req);
    // 主令牌之外还认租户令牌：否则多租户只是建了张表，租户的令牌连门都进不来
    const ok = safeEqual(presented, token) || Boolean(presented && extraVerifier?.(presented));
    if (!ok) {
      res.status(401).json({ error: '缺少或错误的访问令牌', hint: '从 dataDir/auth-token 或 GUYS_AUTH_TOKEN 读取' });
      return;
    }
    if (!sameOrigin(req)) {
      res.status(403).json({ error: '跨站请求被拒绝' });
      return;
    }
    next();
  };
}

/**
 * 页面加载时把令牌种进 cookie，只对回环来源生效。
 *
 * 注意是「不对就重种」而不是「有就不种」：换数据目录、重启生成新令牌、
 * 或者手滑改了 GUYS_AUTH_TOKEN 之后，浏览器里的旧 cookie 会让人一直 401，
 * 而且看不出原因。回环请求本身就是本机用户，重种是安全的。
 */
export function pageBootstrap(token: string): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET') return next();
    if (!isLoopback(req)) return next();
    // 只对页面导航生效：API 调用不需要（也不该）每次重发 Set-Cookie
    const accept = String(req.headers.accept ?? '');
    if (!accept.includes('text/html')) return next();
    // 已经带着正确 cookie 就不用重种；但「用 ?token= 打开页面」必须顺手种上，
    // 否则页面自己的 fetch 全是 401（这个坑踩过一次：链接能打开，数据全空）
    if (safeEqual(cookieToken(req), token)) return next();
    res.setHeader(
      'Set-Cookie',
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(COOKIE_MAX_AGE / 1000)}`,
    );
    next();
  };
}
