#!/usr/bin/env node
/**
 * 桌面壳构建：
 *   1. esbuild 把 desktop/src/main.ts（连同整个 Guys 服务端）打成 dist/main.cjs；
 *   2. preload 单独打一份（沙箱预加载不能带 node 依赖）；
 *   3. 从 web/icon.svg 生成 512×512 的 build/icon.png（Linux / macOS 用）与 build/icon.ico（Windows 用）。
 */
import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP = resolve(HERE, '..');
const ROOT = resolve(DESKTOP, '..');
const DIST = join(DESKTOP, 'dist');

mkdirSync(DIST, { recursive: true });
mkdirSync(join(DESKTOP, 'build'), { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'info',
  legalComments: 'none',
};

await build({
  ...common,
  entryPoints: [join(DESKTOP, 'src/main.ts')],
  outfile: join(DIST, 'main.cjs'),
  external: ['electron'],
  // 服务端有些地方是动态导入 / 可选原生模块：不需要打进主包的原生件留空
  banner: { js: '/* Guys desktop shell — bundled, MIT */' },
});

await build({
  ...common,
  entryPoints: [join(DESKTOP, 'src/preload.ts')],
  outfile: join(DIST, 'preload.cjs'),
  external: ['electron'],
});

// 图标：有一份 512 的 png 就够了（electron-builder 自己会转 ico/icns）；这里先生成 png
const iconPng = join(DESKTOP, 'build/icon.png');
if (!existsSync(iconPng)) {
  try {
    const sharp = (await import(join(ROOT, 'node_modules/sharp/dist/index.mjs'))).default;
    const svg = readFileSync(join(ROOT, 'web/icon.svg'));
    await sharp(svg, { density: 512 }).resize(512, 512).png().toFile(iconPng);
    console.log('  icon.png 512×512 已生成');
  } catch (err) {
    console.warn('  [warn] 生成 icon.png 失败：', err.message);
  }
}
const icoSrc = join(ROOT, 'assets/icon.ico');
if (existsSync(icoSrc)) copyFileSync(icoSrc, join(DESKTOP, 'build/icon.ico'));

// 版本号与根 package.json 保持一致，避免两个地方各写各的
const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const dpkgPath = join(DESKTOP, 'package.json');
const dpkg = JSON.parse(readFileSync(dpkgPath, 'utf8'));
if (dpkg.version !== rootPkg.version) {
  dpkg.version = rootPkg.version;
  writeFileSync(dpkgPath, JSON.stringify(dpkg, null, 2) + '\n');
  console.log(`  desktop version → ${rootPkg.version}`);
}
console.log('desktop 构建完成 →', join(DIST, 'main.cjs'));
