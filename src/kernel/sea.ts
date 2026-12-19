/**
 * Node SEA（Single Executable Application）运行时的访问层。
 *
 * 打包成单个 exe 之后，`web/` 和 `assets/` 不再在磁盘上，
 * 而是作为 SEA 资产嵌在二进制里。这里把「读资产」收成四个函数，
 * 开发态（普通 node 进程）一律返回 null/空，调用方自然回落到文件系统。
 *
 * 用 `process.getBuiltinModule` 而不是 `require('node:sea')`：
 * 这样同一份代码在 ESM 与 CJS 构建里都能跑，不用为打包再分一套源码。
 */
type SeaModule = {
  isSea?: () => boolean;
  getAsset?: (key: string, encoding?: 'utf8' | 'base64' | 'binary') => string | ArrayBuffer;
  getRawAsset?: (key: string) => ArrayBuffer;
  getAssetKeys?: () => string[];
};

function seaModule(): SeaModule | null {
  const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof get !== 'function') return null;
  try {
    return (get('node:sea') as SeaModule) ?? null;
  } catch {
    return null;
  }
}

export function isSea(): boolean {
  try {
    return Boolean(seaModule()?.isSea?.());
  } catch {
    return false;
  }
}

export function seaKeys(): string[] {
  try {
    return seaModule()?.getAssetKeys?.() ?? [];
  } catch {
    return [];
  }
}

/** 文本资产；读不到返回 null（不抛，调用方自己决定回落） */
export function seaText(key: string): string | null {
  try {
    const value = seaModule()?.getAsset?.(key, 'utf8');
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** 二进制资产；读不到返回 null */
export function seaBuffer(key: string): Buffer | null {
  try {
    const raw = seaModule()?.getRawAsset?.(key);
    return raw ? Buffer.from(raw) : null;
  } catch {
    return null;
  }
}
