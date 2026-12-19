import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * 文件读写沙箱（FsGuard）。
 *
 * 借鉴 Codex 的权限模型，但只保留能在**单进程 Node**里真正落地的部分：
 *
 * 1. 三档权限：`read-only`（只读）/ `workspace-write`（默认，工作区内可读写）/
 *    `full`（完全放开，仅调试用）。这就是 Codex 的 :read-only / :workspace / :danger-full-access。
 * 2. 不管哪一档，工作区里的**受保护元数据**一律不可写：`.git`、`.guys`、`.agents`、`.aws`、`.ssh`。
 *    Codex 的 `PROTECTED_METADATA_PATH_NAMES` 是同一组名字 —— 理由也一样：
 *    Agent 可以改代码，但不能改「记录 Agent 规则的东西」（.git 钩子、项目指令、凭据目录）。
 * 3. 冲突优先级：deny > write > read；更具体的规则胜过更宽的规则（这里用「所有命中里 deny 赢」简化）。
 * 4. 符号链接：先把最深的已存在祖先 realpath 出来再判边界，`link -> /etc` 这类逃逸会被挡住；
 *    但指向**工作区内部**的链接是允许的（Codex 的 follow_symlinks 语义）。
 * 5. 读越界：`workspace-write` 与 `read-only` 都不允许读到工作区之外（比 Codex 默认更严）——
 *    Guys 的 fs.* 从来只承诺「工作区内」，不承诺「整块磁盘可读」。
 */

export type FsProfile = 'read-only' | 'workspace-write' | 'full';

export type FsAccess = 'read' | 'write';

export interface FsGuardOptions {
  workspace: string;
  profile?: FsProfile;
  /** 额外允许写入的目录（绝对路径），用于多仓库/共享缓存这类场景 */
  writableRoots?: string[];
  /** 额外拒绝的 glob（相对工作区，如 `**\/*.lock`），命中即拒，优先于所有允许 */
  deny?: string[];
}

export interface FsVerdict {
  allowed: boolean;
  reason?: string;
  /** 解析后的绝对路径（未跟 symlink 的最后一段） */
  abs: string;
  /** 真实路径（深祖先已 realpath） */
  real: string;
  /** 相对工作区的 posix 路径；在工作区外时为空串 */
  rel: string;
  inside: boolean;
}

/** 受保护的元数据名：工作区内这些路径只读不写（Codex 的 PROTECTED_METADATA_PATH_NAMES） */
export const PROTECTED_METADATA_NAMES: readonly string[] = ['.git', '.guys', '.agents', '.aws', '.ssh'];

export function isProtectedMetadata(relPosix: string): boolean {
  const segs = relPosix.split('/').filter(Boolean);
  if (!segs.length) return false;
  // .git 在任意深度都保护（子模块也是 git）；
  // 其余几个只在工作区顶层保护（嵌套同名目录可能是用户自己的业务数据）
  if (segs.includes('.git')) return true;
  return PROTECTED_METADATA_NAMES.slice(1).includes(segs[0]!);
}

/**
 * 极简 glob：`**` 跨目录，`*` 不跨 `/`，`?` 单字符。
 * 不引依赖：只会用到这三条，引一个 minimatch 为三行正则不值当。
 */
export function globToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, '/').replace(/^\/+/, '');
  let out = '';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        // `**/` 匹配零或多级目录；单独的 `**` 匹配任意字符
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

export function matchGlob(glob: string, relPosix: string): boolean {
  try {
    return globToRegExp(glob).test(relPosix);
  } catch {
    return false;
  }
}

/** 把「最深的已存在祖先」realpath 出来，再拼回不存在的尾巴 —— 不存在的文件也能判边界 */
function realpathDeep(target: string): string {
  const tail: string[] = [];
  let cur = target;
  for (let hops = 0; hops < 64; hops += 1) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return target;
      tail.push(basename(cur));
      cur = parent;
    }
  }
  return target;
}

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export class FsGuard {
  private readonly workspaceAbs: string;
  private readonly workspaceReal: string;
  private readonly profile: FsProfile;
  private readonly writableReal: string[];
  private readonly deny: RegExp[];

  constructor(opts: FsGuardOptions) {
    this.workspaceAbs = resolve(opts.workspace);
    this.workspaceReal = realpathDeep(this.workspaceAbs);
    this.profile = opts.profile ?? 'workspace-write';
    this.writableReal = (opts.writableRoots ?? []).map((p) => realpathDeep(resolve(p)));
    this.deny = (opts.deny ?? []).filter(Boolean).map(globToRegExp);
  }

  /** 解析边界：不抛错，返回 verdict 让调用方组装人能看懂的信息 */
  check(target: string, access: FsAccess): FsVerdict {
    const raw = String(target ?? '').trim();
    if (!raw) {
      return { allowed: false, reason: '路径为空', abs: '', real: '', rel: '', inside: false };
    }
    // 允许用 ~ 指工作区？不。只按工作区相对路径或绝对路径解析。
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(this.workspaceAbs, raw);
    const real = realpathDeep(abs);
    const relRaw = relative(this.workspaceReal, real);
    const inside = within(this.workspaceReal, real);
    const rel = inside ? relRaw.split(sep).join('/') : '';

    const denyHit = this.deny.find((re) => re.test(rel) || re.test(real.split(sep).join('/')));
    if (denyHit) {
      return { allowed: false, reason: `路径命中拒绝规则（${denyHit.source}）`, abs, real, rel, inside };
    }

    if (inside) {
      if (access === 'write') {
        if (this.profile === 'read-only') {
          return { allowed: false, reason: '当前文件策略为 read-only：只读，不写盘', abs, real, rel, inside };
        }
        if (isProtectedMetadata(rel)) {
          return {
            allowed: false,
            reason: `${rel || '.'} 属于受保护的元数据（.git / .guys / .agents / .aws / .ssh），Agent 不可写`,
            abs,
            real,
            rel,
            inside,
          };
        }
      }
      return { allowed: true, abs, real, rel, inside };
    }

    // ---- 工作区之外 ----
    if (this.profile === 'full') return { allowed: true, abs, real, rel, inside };

    if (access === 'write' && this.writableReal.some((root) => within(root, real))) {
      return { allowed: true, abs, real, rel, inside };
    }

    return {
      allowed: false,
      reason:
        access === 'write'
          ? `路径越界：${raw} 不在工作区 ${this.workspaceAbs} 内`
          : `路径越界：${raw} 不在工作区 ${this.workspaceAbs} 内（当前策略不允许读工作区之外）`,
      abs,
      real,
      rel,
      inside,
    };
  }

  /** 代码里用这个：越界直接抛错（工具层 catch 之后变成 ok:false 给模型看） */
  assert(target: string, access: FsAccess): FsVerdict {
    const verdict = this.check(target, access);
    if (!verdict.allowed) throw new Error(verdict.reason ?? `路径不可访问：${target}`);
    return verdict;
  }
}

/** 敏感文件（凭据类）：不拦，但 Policy 会把它升到 critical 让人确认 */
export function isSensitivePath(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  if (/(^|\/)(\.env(\.[^/]+)?|\.npmrc|\.netrc|\.pypirc|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.p12|.*\.pfx|credentials(\.json)?)$/i.test(p)) {
    return true;
  }
  return /(^|\/)(\.ssh|\.aws|\.gnupg)(\/|$)/i.test(p);
}

/** 给状态面板/提示词用的一句话描述 */
export function describeProfile(profile: FsProfile): string {
  if (profile === 'read-only') return '只读（不能修改工作区）';
  if (profile === 'full') return '完全放开（可读写任意路径，仅调试用）';
  return '工作区内可读写；.git / .guys / .agents / .aws / .ssh 不可写';
}

export function fsProfileFromEnv(raw: string | undefined): FsProfile {
  const v = (raw ?? '').toLowerCase();
  if (v === 'read-only' || v === 'readonly' || v === 'ro') return 'read-only';
  if (v === 'full' || v === 'danger-full-access' || v === 'unrestricted') return 'full';
  return 'workspace-write';
}

/** 给测试/诊断用：判断一个 lstat 是否 symlink（不抛错） */
export function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}