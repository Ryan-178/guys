import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Request, RequestHandler } from 'express';

/**
 * 多租户与 RBAC。
 *
 * 现实约束先说清楚：Guys 是单进程工作台，工作区、记忆、沙箱都是进程级资源。
 * 所以这里的多租户是**权限与归属层面的隔离**，不是内核级隔离：
 * - 每个令牌属于一个租户，任务/审计记录带 tenant，列表按租户过滤；
 * - 角色决定能做什么：viewer 只能看，operator 能发任务/审批，admin 还能改配置；
 * - 真要「互不可见」的硬隔离，走 `GUYS_TENANT=<id>` 一租户一进程（dataDir 分目录），
 *   compose 里已经按这个思路给了两组服务。
 *
 * 单用户场景完全不受影响：没有 tenants.json 时就是默认租户 + 你手里的那个令牌。
 */
export type Role = 'viewer' | 'operator' | 'admin';

export interface Tenant {
  id: string;
  name: string;
  token: string;
  role: Role;
  createdAt: number;
  /** 说明用：谁的机器、哪个团队 */
  note?: string;
}

export interface TenantFile {
  version: 1;
  tenants: Tenant[];
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

export class TenantRegistry {
  private readonly file: string;
  private tenants: Tenant[] = [];

  constructor(dataDir: string) {
    this.file = resolve(dataDir, 'tenants.json');
    mkdirSync(dataDir, { recursive: true });
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as TenantFile;
        this.tenants = (parsed.tenants ?? []).filter((t) => t && typeof t.token === 'string' && t.role);
      } catch {
        this.tenants = [];
      }
    }
  }

  /** 默认租户不落盘：单用户场景不需要额外文件 */
  list(): Tenant[] {
    return [...this.tenants];
  }

  add(input: { name: string; role: Role; note?: string }): Tenant {
    const tenant: Tenant = {
      id: `t_${randomBytes(6).toString('hex')}`,
      name: input.name.trim().slice(0, 40) || 'team',
      token: `guys_${randomBytes(24).toString('base64url')}`,
      role: input.role,
      createdAt: Date.now(),
      ...(input.note ? { note: input.note.slice(0, 120) } : {}),
    };
    this.tenants.push(tenant);
    this.save();
    return tenant;
  }

  remove(id: string): boolean {
    const before = this.tenants.length;
    this.tenants = this.tenants.filter((t) => t.id !== id);
    if (this.tenants.length === before) return false;
    this.save();
    return true;
  }

  /** 按令牌找租户：常量时间比较，避免拿时间侧信道枚举令牌 */
  byToken(token: string): Tenant | undefined {
    for (const t of this.tenants) {
      const a = Buffer.from(t.token);
      const b = Buffer.from(token);
      if (a.length === b.length && timingSafeEqual(a, b)) return t;
    }
    return undefined;
  }

  private save(): void {
    writeFileSync(this.file, `${JSON.stringify({ version: 1, tenants: this.tenants }, null, 2)}\n`, { mode: 0o600 });
  }
}

/** 路由 → 最低角色。默认：读 admin 之外都可读，写要 operator，改配置要 admin */
export function requiredRole(method: string, path: string): Role {
  const m = method.toUpperCase();
  if (path.startsWith('/api/tenants') || path.startsWith('/api/mcp') || path.startsWith('/api/hooks')) return 'admin';
  if (path.startsWith('/api/connections') || path.startsWith('/api/model') || path.startsWith('/api/settings')) return 'admin';
  if (path === '/api/sandbox' || path.startsWith('/api/sandbox/')) return 'admin';
  if (path.startsWith('/api/repos')) return m === 'GET' ? 'operator' : 'admin';
  if (path.startsWith('/api/catalog') && m === 'POST') return 'admin';
  if (path.startsWith('/api/dataset')) return 'admin';
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'viewer';
  return 'operator';
}

export function roleAllows(role: Role, need: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[need];
}

export interface TenantContext {
  tenant: Tenant;
  /** 单用户模式下为 true：默认令牌就是 admin，行为和以前一致 */
  singleTenant: boolean;
}

/** 把租户挂在 req 上，供后续路由读（不改变原有鉴权结果，只补身份） */
export function tenantMiddleware(registry: TenantRegistry, fallback: Tenant, token: string): RequestHandler {
  return (req, _res, next) => {
    const presented =
      String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') ||
      String(req.headers['x-guys-token'] ?? '') ||
      (typeof req.query?.token === 'string' ? req.query.token : '') ||
      cookieToken(req) ||
      '';
    const matched = presented ? registry.byToken(presented) : undefined;
    const tenant = matched ?? (presented === token ? fallback : undefined);
    (req as Request & { tenant?: TenantContext }).tenant = tenant
      ? { tenant, singleTenant: !matched }
      : { tenant: { ...fallback, role: 'viewer' }, singleTenant: !matched };
    next();
  };
}

export function tenantOf(req: Request): TenantContext {
  return (req as Request & { tenant?: TenantContext }).tenant ?? {
    tenant: { id: 'default', name: 'default', token: '', role: 'admin', createdAt: 0 },
    singleTenant: true,
  };
}

/** 角色闸口：不够就 403，并说清楚差什么 */
export function requireRole(): RequestHandler {
  return (req, res, next) => {
    const ctx = tenantOf(req);
    const need = requiredRole(req.method, req.path);
    if (!roleAllows(ctx.tenant.role, need)) {
      res.status(403).json({
        error: `权限不足：${ctx.tenant.role} 不能执行需要 ${need} 的操作`,
        role: ctx.tenant.role,
        need,
      });
      return;
    }
    next();
  };
}

function cookieToken(req: Request): string {
  const raw = String(req.headers.cookie ?? '');
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'guys_token') return rest.join('=');
  }
  return '';
}
