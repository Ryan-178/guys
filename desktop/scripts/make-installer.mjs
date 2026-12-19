#!/usr/bin/env node
/**
 * Windows 一键安装包构建（纯 Linux 可跑，不需要 wine）：
 *
 *   1. electron-builder 打出 out/win-unpacked（dir）与 out/Guys-<ver>-win-x64.zip（便携 zip）；
 *      ——不传 nsis 目标，因为 electron-builder 的 nsis 会在 Linux 上调 wine 生成卸载器；
 *   2. 用 NSIS 官方 Linux 版 makensis 直接编译 installer/guys.nsi（卸载器由安装时 WriteUninstaller 生成，
 *      全程不碰 wine）；
 *   3. 产物：out/Guys-Setup-<ver>-x64.exe。
 *
 * 用法：node desktop/scripts/make-installer.mjs
 * 环境：ELECTRON_MIRROR / ELECTRON_BUILDER_BINARIES_MIRROR（国内加速）、NSISDIR（可选，指到解压后的 NSIS 目录）
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP = resolve(HERE, '..');
const ROOT = resolve(DESKTOP, '..');
const OUT = join(DESKTOP, 'out');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const quad = `${version.split('.').slice(0, 3).join('.')}.0`.replace(/[^\d.]/g, '') || '1.0.0.0';

function run(cmd, args, opts = {}) {
  console.log(`\n▸ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd: DESKTOP, stdio: 'inherit', ...opts });
}

function findMakensis() {
  const candidates = [];
  if (process.env.NSISDIR) candidates.push(join(process.env.NSISDIR, 'linux', 'makensis'));
  for (const base of [process.env.ELECTRON_BUILDER_CACHE, join(process.env.HOME ?? '', '.cache', 'electron-builder'), '/runtime/cache/user/electron-builder']) {
    if (!base || !existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      if (!name.startsWith('nsis-')) continue;
      const dir = join(base, name);
      const inner = readdirSync(dir).find((d) => d.startsWith('nsis-') && statSync(join(dir, d)).isDirectory());
      if (inner) candidates.push(join(dir, inner, 'linux', 'makensis'));
    }
  }
  const found = candidates.find((f) => existsSync(f));
  if (!found) {
    console.error('找不到 makensis。先让 electron-builder 下载一次 NSIS（或手动解压 electron-builder-binaries 的 nsis-3.0.4.1.7z），再用 NSISDIR 指过去。');
    process.exit(1);
  }
  return found;
}

// 每次都重新打桌面主进程 bundle，避免沿用上一次（旧版本）的 dist/main.cjs
run('node', [join(HERE, 'build.mjs')]);

// 1) 只出 win-unpacked + 便携 zip（--win dir zip 不走 nsis）
run(join(DESKTOP, 'node_modules/.bin/electron-builder'), ['--win', 'dir', 'zip', '--x64'], { env: process.env });

// 2) 自研 NSIS 脚本编译一键安装程序
const makensis = findMakensis();
const nsisDir = resolve(dirname(makensis), '..');
const payload = join(OUT, 'win-unpacked');
const outFile = join(OUT, `Guys-Setup-${version}-x64.exe`);
const icon = join(DESKTOP, 'build/icon.ico');
mkdirSync(OUT, { recursive: true });
run(makensis, [
  '-INPUTCHARSET', 'UTF8',
  `-DPAYLOAD_DIR=${payload}`,
  `-DOUTFILE=${outFile}`,
  `-DAPP_VERSION=${version}`,
  `-DAPP_VERSION_QUAD=${quad}`,
  `-DICON=${icon}`,
  join(DESKTOP, 'installer/guys.nsi'),
], { env: { ...process.env, NSISDIR: nsisDir } });

const size = (f) => `${(statSync(f).size / 1024 / 1024).toFixed(1)} MB`;
for (const f of [outFile, join(OUT, `Guys-${version}-win-x64.zip`)]) {
  if (existsSync(f)) console.log(`  ✓ ${f}  (${size(f)})`);
}
console.log('\n完成。');