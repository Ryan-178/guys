/**
 * 发布前把 models.dev 的 api.json 烘焙成 assets/models.catalog.enc。
 * 用法：pnpm catalog:bake   （需要网络；失败时用 --from 指本地快照）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { bakeSeed } from '../src/kernel/catalog.js';

const arg = process.argv.find((a) => a.startsWith('--from='));
const fromLocal = arg ? arg.slice('--from='.length) : undefined;
const url = 'https://models.dev/api.json';

const raw = fromLocal
  ? JSON.parse(readFileSync(fromLocal, 'utf8'))
  : await fetch(url, { headers: { 'user-agent': 'guys-catalog-bake' } }).then(async (r) => {
      if (!r.ok) throw new Error(`models.dev ${r.status}`);
      return r.json();
    });

const { payload, sha256 } = bakeSeed(raw);
// 二进制留在本地给打包用；仓库里提交的是 base64 文本（diff 可读、任何同步通道都吃得下）
writeFileSync('assets/models.catalog.enc', payload);
writeFileSync('assets/models.catalog.enc.b64', payload.toString('base64'));
writeFileSync('assets/models.catalog.enc.sha256', `${sha256}\n`);
console.log(
  `assets/models.catalog.enc  ${(payload.length / 1024).toFixed(0)} KB  sha256=${sha256.slice(0, 12)}`,
);
console.log(`assets/models.catalog.enc.b64  ${(payload.toString('base64').length / 1024).toFixed(0)} KB（提交这个）`);
