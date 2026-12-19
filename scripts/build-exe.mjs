#!/usr/bin/env node
/**
 * 把 Guys 打成单文件可执行程序（Node SEA），一次覆盖三个平台。
 *
 *   node scripts/build-exe.mjs                 # 当前平台
 *   node scripts/build-exe.mjs all             # 六个目标一次全出
 *   node scripts/build-exe.mjs win32-x64 darwin-arm64
 *
 * 为什么不用 Tauri：Tauri 的 bundler 在 Linux 上出不了 Windows 安装包，
 * 且要 Rust + MSVC/NSIS 整条工具链；而 Guys 本体是纯 JS 服务，
 * Node 自带 SEA 就够把它封成「双击即用」的单文件，不需要额外运行时。
 *
 * 三个平台不是简单复制粘贴，差异都在这里收口：
 * - Windows：注入后清掉 Authenticode 证书目录（否则 SmartScreen 判定「签名损坏」），
 *   再把 PE 子系统从「控制台」改成「窗口」——双击时不再弹那个黑窗；
 *   最后用 resedit 换图标与版本信息；
 * - macOS：注入必须指定 --macho-segment-name；注入会破坏原签名，
 *   必须用 rcodesign 重做一次 ad-hoc 签名，否则 arm64 上内核直接拒绝执行；
 * - Linux：ELF 注入即可，没有签名这一层。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = join(ROOT, 'build/sea');
const TOOLS = join(BUILD, 'tools');
const CACHE = join(BUILD, 'cache');
const RELEASE = join(ROOT, 'release');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const NODE_VERSION = `v${process.versions.node}`;
const RCODESIGN_VERSION = '0.29.0';

/** 六个目标：产物名 / 平台 / 架构 */
const TARGETS = {
  'win32-x64': { out: 'Guys.exe', platform: 'win32', arch: 'x64' },
  'win32-arm64': { out: 'Guys-windows-arm64.exe', platform: 'win32', arch: 'arm64' },
  'linux-x64': { out: 'Guys-linux-x64', platform: 'linux', arch: 'x64' },
  'linux-arm64': { out: 'Guys-linux-arm64', platform: 'linux', arch: 'arm64' },
  'darwin-x64': { out: 'Guys-macos-x64', platform: 'darwin', arch: 'x64' },
  'darwin-arm64': { out: 'Guys-macos-arm64', platform: 'darwin', arch: 'arm64' },
};

function hostTarget() {
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  return `${platform}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
}

function step(msg) {
  process.stdout.write(`\n▸ ${msg}\n`);
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts });
}

function walk(dir, base = dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(relative(base, full).split(/[\\/]/).join('/'));
  }
  return out;
}

/* ---------------------------------------------------------------- */
/* 1. 资产清单：页面 + 预置模型目录                                   */
/* ---------------------------------------------------------------- */
function collectAssets() {
  const assets = {};
  for (const rel of walk(join(ROOT, 'web'))) assets[`web/${rel}`] = join(ROOT, 'web', rel);
  // 预置目录：仓库里放的是 base64 文本（二进制没法 review），打到 blob 里也是文本，
  // 运行时 base64 解码后再走 GCM 解密 —— 少一次「本地有 .enc / 仓库只有 .b64」的分叉
  const catalog = join(ROOT, 'assets/models.catalog.enc.b64');
  if (!existsSync(catalog)) {
    console.error('缺少 assets/models.catalog.enc.b64：先跑 `pnpm catalog:bake` 生成预置目录');
    process.exit(1);
  }
  const bytes = Buffer.from(readFileSync(catalog, 'utf8'), 'base64');
  const sha = createHash('sha256').update(bytes).digest('hex');
  assets['assets/models.catalog.enc.b64'] = catalog;
  return { assets, sha };
}

/* ---------------------------------------------------------------- */
/* 2. CJS bundle + SEA blob（六个目标共用一份）                        */
/* ---------------------------------------------------------------- */
function buildBlob(assets) {
  step('构建 CJS bundle（tsup.sea.config.ts）');
  run('npx', ['tsup', '--config', 'tsup.sea.config.ts']);
  const mainPath = join(BUILD, 'guys.cjs');
  if (!existsSync(mainPath)) throw new Error('CJS bundle 没生成');
  run(process.execPath, ['--check', mainPath]);
  console.log(`  guys.cjs ${(statSync(mainPath).size / 1024).toFixed(1)} KB`);

  step('生成 SEA blob');
  const configPath = join(BUILD, 'sea-config.json');
  const blobPath = join(BUILD, 'guys.blob');
  writeFileSync(
    configPath,
    JSON.stringify(
      { main: mainPath, output: blobPath, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, assets },
      null,
      2,
    ),
  );
  run(process.execPath, ['--experimental-sea-config', configPath]);
  console.log(`  guys.blob ${(statSync(blobPath).size / 1024 / 1024).toFixed(1)} MB`);
  return blobPath;
}

/* ---------------------------------------------------------------- */
/* 3. 取一份官方 node 当底座                                          */
/* ---------------------------------------------------------------- */
function download(url, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest) && statSync(dest).size > 1_000_000) return dest;
  console.log(`  下载 ${url}`);
  run('curl', ['-fsSL', '--retry', '3', '--retry-delay', '2', '--max-time', '600', '-o', dest, url]);
  return dest;
}

function baseBinary(target) {
  const t = TARGETS[target];
  if (t.platform === 'win32') {
    const name = t.arch === 'arm64' ? 'win-arm64' : 'win-x64';
    return download(`https://nodejs.org/dist/${NODE_VERSION}/${name}/node.exe`, join(CACHE, `node-${name}.exe`));
  }
  // 本机 x64 Linux 直接用当前进程，省一次下载
  if (t.platform === 'linux' && t.arch === process.arch && process.platform === 'linux') return process.execPath;
  const name = t.platform === 'darwin' ? `darwin-${t.arch}` : `linux-${t.arch}`;
  const ext = t.platform === 'darwin' ? 'tar.gz' : 'tar.xz';
  const archive = join(CACHE, `node-${name}.${ext}`);
  download(`https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-${name}.${ext}`, archive);
  const out = join(CACHE, `node-${name}`);
  if (!existsSync(out)) {
    const inner = `node-${NODE_VERSION}-${name}`;
    run('tar', ['-xf', archive, '-C', CACHE, `${inner}/bin/node`]);
    copyFileSync(join(CACHE, inner, 'bin/node'), out);
    rmSync(join(CACHE, inner), { recursive: true, force: true });
  }
  return out;
}

/* ---------------------------------------------------------------- */
/* 4. 各平台的收尾：签名 / 图标 / 版本信息                             */
/* ---------------------------------------------------------------- */

/** macOS：注入破坏原签名，必须重做一次 ad-hoc 签名，否则 arm64 上直接被杀 */
function adhocSignMac(file) {
  run(ensureRcodesign(), ['sign', file]);
  console.log('  已做 ad-hoc 签名');
}

function ensureRcodesign() {
  mkdirSync(TOOLS, { recursive: true });
  const bin = join(TOOLS, 'rcodesign');
  if (existsSync(bin)) return bin;
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const url =
    'https://github.com/indygreg/apple-platform-rs/releases/download/' +
    `apple-codesign%2F${RCODESIGN_VERSION}/apple-codesign-${RCODESIGN_VERSION}-${arch}-unknown-linux-musl.tar.gz`;
  const archive = join(TOOLS, 'rcodesign.tar.gz');
  download(url, archive);
  run('tar', ['-xf', archive, '-C', TOOLS]);
  const dir = join(TOOLS, `apple-codesign-${RCODESIGN_VERSION}-${arch}-unknown-linux-musl`);
  copyFileSync(join(dir, 'rcodesign'), bin);
  chmodSync(bin, 0o755);
  rmSync(dir, { recursive: true, force: true });
  rmSync(archive, { force: true });
  console.log(`  rcodesign ${execFileSync(bin, ['--version'], { stdio: 'pipe' }).toString().trim()}`);
  return bin;
}

/**
 * 图标不进制：从 web/icon.svg 现场生成 ico。
 * 二进制文件在 diff 里是一团乱码，改一次配色就多 300KB 无从对比的变更。
 */
async function ensureIcon() {
  const icoPath = join(ROOT, 'assets/icon.ico');
  if (existsSync(icoPath)) return icoPath;
  try {
    const sharp = (await import('sharp')).default;
    const pngToIco = (await import('png-to-ico')).default;
    const svg = readFileSync(join(ROOT, 'web/icon.svg'));
    const dir = join(BUILD, 'icons');
    mkdirSync(dir, { recursive: true });
    const sizes = [16, 24, 32, 48, 64, 128, 256];
    const pngs = [];
    for (const s of sizes) {
      const out = join(dir, `icon-${s}.png`);
      await sharp(svg, { density: 384 }).resize(s, s).png().toFile(out);
      pngs.push(out);
    }
    mkdirSync(join(ROOT, 'assets'), { recursive: true });
    writeFileSync(icoPath, await pngToIco(pngs));
    await sharp(svg, { density: 384 }).resize(256, 256).png().toFile(join(ROOT, 'assets/icon-256.png'));
    console.log('  assets/icon.ico 由 web/icon.svg 生成');
    return icoPath;
  } catch (err) {
    console.log(`  图标生成失败：${(err).message}`);
    return null;
  }
}

/**
 * 给 exe 换上自己的图标和版本信息。
 * 不做这一步，Windows 上显示的是 Node.js 的默认图标 —— 用户第一眼就会觉得「这是个脚本」。
 */
async function brandWindowsExe(file) {
  try {
    const { NtExecutable, NtExecutableResource, Resource, Data } = await import('resedit');
    const iconPath = await ensureIcon();
    if (!iconPath) {
      console.log('  跳过品牌化：assets/icon.ico 生成失败');
      return;
    }
    const exe = NtExecutable.from(readFileSync(file), { ignoreCert: true });
    const res = NtExecutableResource.from(exe);
    const iconFile = Data.IconFile.from(readFileSync(iconPath));
    Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      1,
      1033,
      iconFile.icons.map((icon) => icon.data),
    );
    const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
    let info = Resource.VersionInfo.fromEntries(res.entries)[0];
    if (!info) {
      info = Resource.VersionInfo.createEmpty();
      info.outputToResourceEntries(res.entries);
    }
    const lang = { lang: 1033, codepage: 1200 };
    info.setStringValues(
      lang,
      {
        FileDescription: 'Guys 工作台',
        ProductName: 'Guys',
        CompanyName: 'Ryan-178',
        LegalCopyright: 'MIT License',
        OriginalFilename: 'Guys.exe',
      },
      true,
    );
    const nums = version.split('-')[0].split('.').map((n) => Number(n) || 0);
    while (nums.length < 4) nums.push(0);
    info.setFileVersion(nums[0], nums[1], nums[2], nums[3], 1033);
    info.setProductVersion(nums[0], nums[1], nums[2], nums[3], 1033);
    info.outputToResourceEntries(res.entries);
    res.outputResource(exe);
    writeFileSync(file, Buffer.from(exe.generate()));
    console.log('  已写入图标与版本信息');
  } catch (err) {
    console.log(`  品牌化失败（不影响可运行性）：${err.message}`);
  }
}

/**
 * 把 PE 子系统从 IMAGE_SUBSYSTEM_WINDOWS_CUI(3) 改成 WINDOWS_GUI(2)。
 *
 * node.exe 本身是控制台程序，双击必然先弹一个黑窗、并且在整个运行期间挂着。
 * 改完子系统后双击直接进后台 + 自动开浏览器；代价是没有控制台可看，
 * 所以退出走界面按钮 / `Guys.exe stop` / 任务管理器，日志落在 <dataDir>/guys.log。
 */
function hideWindowsConsole(file) {
  const buf = readFileSync(file);
  const peOff = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(peOff) !== 0x00004550) throw new Error('不是 PE 文件（缺 PE 签名）');
  const optional = peOff + 24;
  const magic = buf.readUInt16LE(optional);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error('不认识的 PE 可选头');
  const subsystemOff = optional + 68;
  const before = buf.readUInt16LE(subsystemOff);
  if (before === 2) return false;
  buf.writeUInt16LE(2, subsystemOff);
  writeFileSync(file, buf);
  return true;
}

/** 去掉 PE 里的 Authenticode 签名：注入会改字节，签名必然失效，留着只会让 SmartScreen 判定「签名损坏」 */
function stripPeSignature(file) {
  const buf = readFileSync(file);
  const peOff = buf.readUInt32LE(0x3c);
  const magic = buf.readUInt16LE(peOff + 24);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error('不是 PE 文件');
  const dirs = peOff + 24 + (magic === 0x20b ? 112 : 96);
  const certEntry = dirs + 4 * 8;
  const certOffset = buf.readUInt32LE(certEntry);
  const certSize = buf.readUInt32LE(certEntry + 4);
  if (certOffset > 0 && certOffset + certSize <= buf.length) writeFileSync(file, buf.subarray(0, certOffset));
  const fixed = readFileSync(file);
  fixed.writeUInt32LE(0, certEntry);
  fixed.writeUInt32LE(0, certEntry + 4);
  writeFileSync(file, fixed);
}

/* ---------------------------------------------------------------- */
/* 5. 单个目标：注入 → 收尾 → 打包                                    */
/* ---------------------------------------------------------------- */
async function buildOne(target, blobPath) {
  const t = TARGETS[target];
  const outPath = join(RELEASE, t.out);
  step(`${target} → ${relative(ROOT, outPath)}`);

  copyFileSync(baseBinary(target), outPath);
  if (t.platform === 'win32') stripPeSignature(outPath);

  const args = ['--yes', 'postject', outPath, 'NODE_SEA_BLOB', blobPath, '--sentinel-fuse', FUSE, '--overwrite'];
  // Mach-O 必须显式指定段名，否则 postject 不知道往哪放
  if (t.platform === 'darwin') args.push('--macho-segment-name', 'NODE_SEA');
  run('npx', args);
  // 注入后的文件权限可能被复制成 0644
  chmodSync(outPath, 0o755);

  if (t.platform === 'darwin') adhocSignMac(outPath);
  if (t.platform === 'win32') await brandWindowsExe(outPath);
  if (t.platform === 'win32') {
    const changed = hideWindowsConsole(outPath);
    console.log(changed ? '  已切换为窗口子系统（双击不再弹黑窗）' : '  子系统已是窗口模式');
  }

  // 同时留一份 zip：macOS 上直接传二进制容易丢可执行位
  const zipPath = join(RELEASE, `guys-${target}.zip`);
  if (existsSync(zipPath)) rmSync(zipPath);
  run('zip', ['-q', '-j', zipPath, outPath]);

  console.log(`  ${t.out} ${(statSync(outPath).size / 1024 / 1024).toFixed(1)} MB · ${zipPath.split('/').pop()}`);
  return { target, outPath, zipPath };
}

/* ---------------------------------------------------------------- */
/* main                                                              */
/* ---------------------------------------------------------------- */
const argv = process.argv.slice(2).filter((a) => a && !a.startsWith('-'));
const wanted = argv.length === 0 ? [hostTarget()] : argv.includes('all') ? Object.keys(TARGETS) : argv;
for (const target of wanted) {
  if (!TARGETS[target]) {
    console.error(`不认识的目标：${target}。可选：${Object.keys(TARGETS).join(', ')}, all`);
    process.exit(1);
  }
}

const { assets, sha } = collectAssets();
console.log(`  ${Object.keys(assets).length} 个资产，目录指纹 ${sha.slice(0, 12)}…`);
mkdirSync(RELEASE, { recursive: true });
const blobPath = buildBlob(assets);

const done = [];
for (const target of wanted) done.push(await buildOne(target, blobPath));

console.log('\n完成：');
for (const d of done) console.log(`  ${d.target.padEnd(14)} ${relative(ROOT, d.zipPath)}`);