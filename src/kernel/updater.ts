import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { appVersion, compareVersions } from './version.js';

export interface UpdateAsset {
  name: string;
  url: string;
  size?: number;
}

export interface UpdateState {
  state: 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  current: string;
  latest?: string;
  hasUpdate?: boolean;
  notes?: string;
  publishedAt?: string;
  assetName?: string;
  assetUrl?: string;
  assetSize?: number;
  downloadedBytes?: number;
  file?: string;
  error?: string;
  checkedAt?: number;
  /** 当前平台能不能一键装（false 时下载完给出文件位置让用户手动装） */
  autoInstall?: boolean;
}

const DEFAULT_UPDATE_URL = 'https://api.github.com/repos/Ryan-178/guys/releases/latest';

function safeFileName(name: string): string {
  return basename(name).replace(/[^\w.\-]+/g, '_').slice(0, 120) || 'guys-update.bin';
}

/** 按当前平台/架构从发布资产里挑一个能装的包 */
export function pickAsset(assets: UpdateAsset[], platform = process.platform, arch = process.arch): UpdateAsset | undefined {
  const lower = (a: UpdateAsset) => a.name.toLowerCase();
  if (platform === 'win32') {
    return (
      assets.find((a) => /setup.*(x64|amd64).*\.exe$/i.test(a.name)) ??
      assets.find((a) => /win.*(x64|amd64).*\.exe$/i.test(a.name)) ??
      assets.find((a) => /setup.*\.exe$/i.test(a.name)) ??
      assets.find((a) => /win.*\.zip$/i.test(a.name))
    );
  }
  if (platform === 'linux') {
    const wantArm = arch === 'arm64';
    const matchArch = (a: UpdateAsset) => (wantArm ? /arm64|aarch64/i.test(a.name) : /x64|amd64|x86_64/i.test(a.name));
    return (
      assets.find((a) => /\.AppImage$/i.test(a.name) && matchArch(a)) ??
      assets.find((a) => /linux.*\.(tar\.gz|tgz)$/i.test(a.name) && matchArch(a)) ??
      assets.find((a) => /linux/i.test(a.name) && matchArch(a))
    );
  }
  if (platform === 'darwin') {
    const wantArm = arch === 'arm64';
    return (
      assets.find((a) => /\.(zip|dmg)$/i.test(a.name) && (wantArm ? /arm64/i.test(a.name) : /x64|intel/i.test(a.name))) ??
      assets.find((a) => /\.(zip|dmg)$/i.test(a.name))
    );
  }
  return assets.find((a) => /\.(exe|AppImage|zip|tar\.gz|tgz|dmg)$/i.test(lower(a)));
}

interface ParsedRelease {
  version?: string;
  notes?: string;
  publishedAt?: string;
  assets: UpdateAsset[];
}

/** 同时认 GitHub Releases API 和自定义更新源（{version, notes, url/assets}） */
export function parseRelease(raw: unknown): ParsedRelease {
  const root = (raw ?? {}) as Record<string, unknown>;
  const tag = String(root.tag_name ?? root.version ?? root.tag ?? '').trim();
  const version = tag.replace(/^v/i, '');
  const notes = typeof root.body === 'string' ? root.body : typeof root.notes === 'string' ? root.notes : undefined;
  const publishedAt = typeof root.published_at === 'string' ? root.published_at : undefined;
  const assets: UpdateAsset[] = [];
  if (Array.isArray(root.assets)) {
    for (const a of root.assets as Array<Record<string, unknown>>) {
      const name = String(a?.name ?? '');
      const url = String(a?.browser_download_url ?? a?.url ?? '');
      if (name && url) assets.push({ name, url, size: typeof a.size === 'number' ? a.size : undefined });
    }
  }
  if (typeof root.url === 'string' && /^https?:\/\//i.test(root.url) && assets.length === 0) {
    assets.push({ name: String(root.name ?? `Guys-${version || 'update'}`), url: root.url, size: typeof root.size === 'number' ? root.size : undefined });
  }
  if (typeof root.download_url === 'string' && assets.length === 0) {
    assets.push({ name: String(root.name ?? `Guys-${version || 'update'}`), url: root.download_url });
  }
  return { version: version || undefined, notes, publishedAt, assets };
}

function canAutoInstall(platform = process.platform, assetName?: string): boolean {
  if (!assetName) return false;
  if (platform === 'win32') return /\.exe$/i.test(assetName);
  if (platform === 'linux') return Boolean(process.env.APPIMAGE) && /\.AppImage$/i.test(assetName);
  return false;
}

export class Updater {
  readonly dataDir: string;
  private readonly updateUrl: string;
  private state: UpdateState;
  private downloading = false;

  constructor(dataDir: string, opts: { updateUrl?: string; version?: string } = {}) {
    this.dataDir = dataDir;
    this.updateUrl = opts.updateUrl ?? process.env.GUYS_UPDATE_URL?.trim() ?? DEFAULT_UPDATE_URL;
    this.state = { state: 'idle', current: opts.version ?? appVersion() };
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  /** 每次重查时同步当前版本（桌面版可能用 app.getVersion 覆盖） */
  setCurrent(version: string): void {
    this.state.current = version;
  }

  async check(): Promise<UpdateState> {
    this.state = { ...this.state, state: 'checking', error: undefined };
    try {
      const res = await fetch(this.updateUrl, {
        headers: { accept: 'application/vnd.github+json, application/json', 'user-agent': `guys/${this.state.current}` },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        const hint = res.status === 403 || res.status === 429 ? '（可能是 GitHub API 限流，稍后再试）' : '';
        throw new Error(`更新源返回 HTTP ${res.status}${hint}`);
      }
      const parsed = parseRelease(await res.json());
      if (!parsed.version) throw new Error('更新源没有返回版本号');
      const hasUpdate = compareVersions(parsed.version, this.state.current) > 0;
      const asset = pickAsset(parsed.assets);
      this.state = {
        ...this.state,
        state: hasUpdate ? 'available' : 'up-to-date',
        current: this.state.current,
        latest: parsed.version,
        hasUpdate,
        notes: parsed.notes?.slice(0, 4000),
        publishedAt: parsed.publishedAt,
        assetName: asset?.name,
        assetUrl: asset?.url,
        assetSize: asset?.size,
        downloadedBytes: 0,
        file: undefined,
        error: undefined,
        checkedAt: Date.now(),
        autoInstall: hasUpdate && canAutoInstall(process.platform, asset?.name),
      };
      return this.getState();
    } catch (err) {
      this.state = {
        ...this.state,
        state: 'error',
        error: (err as Error).message,
        checkedAt: Date.now(),
      };
      return this.getState();
    }
  }

  async download(): Promise<UpdateState> {
    if (this.downloading) return this.getState();
    if (!this.state.hasUpdate || !this.state.assetUrl || !this.state.assetName) {
      return { ...this.state, error: '还没有可下载的更新，请先检查更新' };
    }
    this.downloading = true;
    const assetUrl = this.state.assetUrl;
    const dir = join(this.dataDir, 'updates');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, safeFileName(this.state.assetName));
    const tmp = `${file}.part`;
    this.state = { ...this.state, state: 'downloading', downloadedBytes: 0, error: undefined };
    try {
      const res = await fetch(assetUrl, {
        headers: { 'user-agent': `guys/${this.state.current}` },
        redirect: 'follow',
        signal: AbortSignal.timeout(10 * 60_000),
      });
      if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || this.state.assetSize || 0;
      let got = 0;
      const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
      body.on('data', (chunk: Buffer) => {
        got += chunk.length;
        this.state.downloadedBytes = got;
        if (total > 0) this.state.assetSize = total;
      });
      await pipeline(body, createWriteStream(tmp));
      renameSync(tmp, file);
      this.state = {
        ...this.state,
        state: 'downloaded',
        file,
        downloadedBytes: got,
        autoInstall: canAutoInstall(process.platform, this.state.assetName),
      };
      return this.getState();
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* 忽略 */
      }
      this.state = { ...this.state, state: 'error', error: (err as Error).message };
      return this.getState();
    } finally {
      this.downloading = false;
    }
  }

  /**
   * 启动安装；返回 { ok, manual }。
   *  - Windows 安装包：静默运行 NSIS 安装器（/S），它会先结束旧的 Guys 再覆盖安装并启动新版；
   *  - Linux AppImage：替换当前 AppImage 文件并重启；
   *  - 其它（zip / dmg / tar.gz / 非 AppImage）：无法可靠自替换，返回文件路径让用户手动安装。
   */
  install(): { ok: boolean; manual?: boolean; file?: string; message: string } {
    const file = this.state.file;
    if (!file || !existsSync(file)) return { ok: false, message: '更新包还没下载完成' };
    this.state = { ...this.state, state: 'installing' };

    if (process.platform === 'win32' && /\.exe$/i.test(file)) {
      const child = spawn(file, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return { ok: true, message: '安装程序已启动，Guys 会退出并自动升级到新版本' };
    }

    if (process.platform === 'linux' && process.env.APPIMAGE && /\.AppImage$/i.test(file)) {
      const target = resolve(process.env.APPIMAGE);
      try {
        const staged = `${target}.new`;
        copyFileSync(file, staged);
        chmodSync(staged, 0o755);
        // 等当前进程退出后由后台 shell 替换再启动，避免「正在运行的文件被覆盖」
        const script = `sleep 2; mv -f "${staged}" "${target}"; chmod +x "${target}"; "${target}" >/dev/null 2>&1 &`;
        const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' });
        child.unref();
        return { ok: true, message: '正在替换 AppImage 并重启…' };
      } catch (err) {
        return { ok: false, manual: true, file, message: `自动替换失败：${(err as Error).message}；安装包在 ${file}` };
      }
    }

    return {
      ok: false,
      manual: true,
      file,
      message: `更新包已下载：${file}。当前平台请手动安装（解压/拖入应用目录后重启）。`,
    };
  }

  /** 清掉下载目录里的旧安装包（保留新的） */
  cleanupOld(keep?: string): void {
    const dir = join(this.dataDir, 'updates');
    try {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (keep && resolve(full) === resolve(keep)) continue;
        if (name.endsWith('.part')) rmSync(full, { force: true });
      }
    } catch {
      /* 忽略 */
    }
  }
}

/** 给状态接口用：文件大小（字节），没有文件返回 0 */
export function downloadedSize(file: string | undefined): number {
  if (!file) return 0;
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}