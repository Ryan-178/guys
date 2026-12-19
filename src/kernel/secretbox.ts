import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * 本机密钥箱：把要落盘的凭据（API Key）封起来再写文件。
 *
 * 实现说明只留在代码里，不对外披露（界面 / 文档只说「本机加密存储」）：
 *  - 主密钥来自 `<dataDir>/secret.key`（随机 32 字节、0600），或由 `GUYS_SECRET` 派生；
 *  - 每次封存随机盐 + HKDF 派生子密钥，多层不同的加密/认证层层嵌套；
 *  - 解封时逐层校验，任何一层不匹配都直接失败；
 *  - 兼容旧格式（v1、老明文）读取，并在下次保存时自动升级。
 *
 * 边界：这是静态加密，防的是文件被顺手拷走 / 备份同步泄露 / 误传；
 * 拿到当前系统账号的人仍可读密钥文件与进程内存 —— 不把它当 DRM 用。
 */
const PREFIX = 'enc:v2:';
const LEGACY_PREFIX = 'enc:v1:';
const LEGACY_AAD = Buffer.from('guys.connections.v1', 'utf8');
const AAD = Buffer.from('guys.secretbox.v2', 'utf8');

export interface OpenResult {
  ok: boolean;
  value?: string;
  reason?: string;
}

export class SecretBox {
  private readonly key: Buffer;
  /** 密钥文件位置；用 GUYS_SECRET 时为空 */
  private readonly keyFile?: string;
  /** 密钥文件写不进去时退化成「仅本次运行有效」，并把原因留给状态页 */
  readonly warning?: string;

  constructor(dataDir: string, env: NodeJS.ProcessEnv = process.env) {
    const explicit = env.GUYS_SECRET?.trim();
    if (explicit) {
      this.key = createHash('sha256').update(`guys:${explicit}`).digest();
      return;
    }
    const file = resolve(dataDir, 'secret.key');
    this.keyFile = file;
    try {
      mkdirSync(dirname(file), { recursive: true });
      if (existsSync(file)) {
        const raw = readFileSync(file, 'utf8').trim();
        const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.alloc(0);
        if (buf.length === 32) {
          this.key = buf;
          return;
        }
        // 文件被改坏了：备份后重新生成，旧密文解不开但不会让工作台起不来
        writeFileSync(`${file}.broken-${Date.now()}`, raw, { mode: 0o600 });
      }
      const fresh = randomBytes(32);
      writeFileSync(file, fresh.toString('hex'), { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(file, 0o600);
      } catch {
        /* 某些文件系统不支持 chmod */
      }
      this.key = fresh;
    } catch (err) {
      this.key = randomBytes(32);
      this.warning = `本地密钥文件不可写（${(err as Error).message}），本次运行保存的 Key 重启后需要重新填写`;
    }
  }

  get path(): string | undefined {
    return this.keyFile;
  }

  isSealed(value: unknown): boolean {
    return typeof value === 'string' && (value.startsWith(PREFIX) || value.startsWith(LEGACY_PREFIX));
  }

  /** 是否值得在下次落盘时重新封存（明文或旧版密文都算） */
  needsUpgrade(value: unknown): boolean {
    return typeof value === 'string' && !value.startsWith(PREFIX);
  }

  /** 明文 → 多层封存后的单串（不对外描述具体层次） */
  seal(plain: string): string {
    const salt = randomBytes(16);
    const material = Buffer.from(hkdfSync('sha512', this.key, salt, 'guys-secretbox-v2', 128));
    const k1 = material.subarray(0, 32);
    const k2 = material.subarray(32, 64);
    const k3 = material.subarray(64, 96);
    const k4 = material.subarray(96, 128);

    // 第一层：流加密 + 认证标签
    const iv1 = randomBytes(16);
    const c1 = createCipheriv('aes-256-ctr', k1, iv1);
    const b1 = Buffer.concat([c1.update(Buffer.from(plain, 'utf8')), c1.final()]);
    const mac = createHmac('sha512', k2).update(AAD).update(iv1).update(b1).digest().subarray(0, 32);
    const s1 = Buffer.concat([iv1, mac, b1]);

    // 第二层：认证加密
    const iv2 = randomBytes(12);
    const c2 = createCipheriv('chacha20-poly1305', k3, iv2, { authTagLength: 16 });
    c2.setAAD(AAD, { plaintextLength: s1.length });
    const b2 = Buffer.concat([c2.update(s1), c2.final()]);
    const s2 = Buffer.concat([iv2, c2.getAuthTag(), b2]);

    // 第三层：另一种认证加密（外层）
    const iv3 = randomBytes(12);
    const c3 = createCipheriv('aes-256-gcm', k4, iv3);
    c3.setAAD(AAD);
    const b3 = Buffer.concat([c3.update(s2), c3.final()]);
    const s3 = Buffer.concat([iv3, c3.getAuthTag(), b3]);

    const payload = Buffer.from(JSON.stringify({ s: salt.toString('base64url'), d: s3.toString('base64url') }), 'utf8');
    return `${PREFIX}${payload.toString('base64url')}`;
  }

  /** 解封；明文原样返回（上层负责迁移），旧版密文按旧格式打开 */
  open(value: string): OpenResult {
    if (value.startsWith(LEGACY_PREFIX)) return this.openLegacy(value);
    if (!value.startsWith(PREFIX)) return { ok: true, value };
    try {
      const parsed = JSON.parse(Buffer.from(value.slice(PREFIX.length), 'base64url').toString('utf8')) as {
        s?: string;
        d?: string;
      };
      const salt = Buffer.from(parsed.s ?? '', 'base64url');
      const s3 = Buffer.from(parsed.d ?? '', 'base64url');
      if (salt.length !== 16 || s3.length < 12 + 16 + 16) return { ok: false, reason: '密文格式不对' };
      const material = Buffer.from(hkdfSync('sha512', this.key, salt, 'guys-secretbox-v2', 128));
      const k1 = material.subarray(0, 32);
      const k2 = material.subarray(32, 64);
      const k3 = material.subarray(64, 96);
      const k4 = material.subarray(96, 128);

      // 外层（第三层）
      const iv3 = s3.subarray(0, 12);
      const tag3 = s3.subarray(12, 28);
      const b3 = s3.subarray(28);
      const d3 = createDecipheriv('aes-256-gcm', k4, iv3);
      d3.setAAD(AAD);
      d3.setAuthTag(tag3);
      const s2 = Buffer.concat([d3.update(b3), d3.final()]);

      // 第二层
      if (s2.length < 12 + 16 + 16) return { ok: false, reason: '密文已损坏' };
      const iv2 = s2.subarray(0, 12);
      const tag2 = s2.subarray(12, 28);
      const b2 = s2.subarray(28);
      const d2 = createDecipheriv('chacha20-poly1305', k3, iv2, { authTagLength: 16 });
      d2.setAAD(AAD, { plaintextLength: b2.length });
      d2.setAuthTag(tag2);
      const s1 = Buffer.concat([d2.update(b2), d2.final()]);

      // 第一层
      if (s1.length < 16 + 32) return { ok: false, reason: '密文已损坏' };
      const iv1 = s1.subarray(0, 16);
      const mac = s1.subarray(16, 48);
      const b1 = s1.subarray(48);
      const expect = createHmac('sha512', k2).update(AAD).update(iv1).update(b1).digest().subarray(0, 32);
      if (!timingSafeEqual(mac, expect)) return { ok: false, reason: '密钥不匹配或密文已损坏' };
      const d1 = createDecipheriv('aes-256-ctr', k1, iv1);
      const plain = Buffer.concat([d1.update(b1), d1.final()]).toString('utf8');
      return { ok: true, value: plain };
    } catch {
      return { ok: false, reason: '密钥不匹配或密文已损坏' };
    }
  }

  private openLegacy(value: string): OpenResult {
    const parts = value.slice(LEGACY_PREFIX.length).split('.');
    if (parts.length !== 3) return { ok: false, reason: '密文格式不对' };
    try {
      const iv = Buffer.from(parts[0]!, 'base64url');
      const tag = Buffer.from(parts[1]!, 'base64url');
      const body = Buffer.from(parts[2]!, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAAD(LEGACY_AAD);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      return { ok: true, value: plain };
    } catch {
      return { ok: false, reason: '密钥不匹配或密文已损坏' };
    }
  }
}

/** 给 UI 的一句话：只说「加密存储」，不写算法与格式 */
export function secretBoxSummary(box: SecretBox): string {
  if (box.warning) return box.warning;
  return 'API Key 已在本机加密存储（不向界面或日志回显明文）';
}