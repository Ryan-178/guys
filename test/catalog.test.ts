import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CatalogStore, bakeSeed, normalize } from '../src/kernel/catalog.js';
import { priceOf, setPriceResolver } from '../src/kernel/pricing.js';

const sample = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    env: ['ANTHROPIC_API_KEY'],
    api: 'https://api.anthropic.com',
    doc: 'https://docs.anthropic.com',
    models: {
      'claude-opus-5': {
        id: 'claude-opus-5',
        name: 'Claude Opus 5',
        family: 'claude-opus',
        cost: { input: 5, output: 25, cache_read: 0.5 },
        limit: { context: 1_000_000, output: 128_000 },
        tool_call: true,
        reasoning: true,
        modalities: { input: ['text', 'image'], output: ['text'] },
        release_date: '2026-07-24',
      },
    },
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    env: ['DEEPSEEK_API_KEY'],
    api: 'https://api.deepseek.com',
    models: {
      'deepseek-v4-flash': {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        cost: { input: 0.15, output: 0.6 },
        limit: { context: 1_048_576, output: 393_216 },
        tool_call: true,
      },
    },
  },
};

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'guys-catalog-'));
}

test('目录：裁剪只保留需要的字段，未知字段不进入结果', () => {
  const cat = normalize(sample);
  assert.equal(cat.providers.length, 2);
  const anthropic = cat.providers.find((p) => p.id === 'anthropic')!;
  assert.deepEqual(anthropic.env, ['ANTHROPIC_API_KEY']);
  assert.equal(anthropic.api, 'https://api.anthropic.com');
  const model = anthropic.models[0]!;
  assert.deepEqual(model.cost, { input: 5, output: 25, cacheRead: 0.5 });
  assert.equal(model.limit?.context, 1_000_000);
  assert.equal(model.toolCall, true);
  // 原样不保留的字段
  assert.equal((model as unknown as Record<string, unknown>).attachment, undefined);
});

test('目录：结构不合法时拒绝，而不是吃掉错误变成空目录', () => {
  assert.throws(() => normalize({ foo: { name: 'empty' } }), /没有任何提供商/);
  assert.throws(() => normalize('nope'), /根不是对象/);
});

test('目录：加密预置文件可被本机读取，改一个字节就拒绝加载', () => {
  const dir = tempDir();
  const seedPath = path.join(dir, 'seed.enc');
  const { payload, sha256 } = bakeSeed(sample);
  fs.writeFileSync(seedPath, payload);
  fs.writeFileSync(`${seedPath}.sha256`, `${sha256}\n`);

  const store = new CatalogStore(dir, seedPath);
  const loaded = store.load(true);
  assert.equal(loaded.providers.length, 2);
  assert.equal(store.status().source, 'seed');
  assert.equal(store.price('claude-opus-5')?.input, 5);
  assert.equal(store.contextWindow('deepseek-v4-flash'), 1_048_576);

  // 篡改：sha256 不匹配必须拒绝，退回空目录并报错
  const tampered = Buffer.from(payload);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
  fs.writeFileSync(seedPath, tampered);
  const broken = new CatalogStore(dir, seedPath).load(true);
  assert.equal(broken.providers.length, 0);
});

test('目录：运行期缓存加密落盘，重新打开仍可读且不被明文泄露', async () => {
  const dir = tempDir();
  const seedPath = path.join(dir, 'seed.enc');
  const { payload } = bakeSeed(sample);
  fs.writeFileSync(seedPath, payload);

  const store = new CatalogStore(dir, seedPath);
  const server = await startStub(JSON.stringify(sample));
  try {
    const result = await store.sync({ url: server.url });
    assert.equal(result.ok, true);
    assert.equal(result.providers, 2);
  } finally {
    await server.close();
  }

  const cacheFile = path.join(dir, 'catalog.enc');
  assert.equal(fs.existsSync(cacheFile), true);
  const raw = fs.readFileSync(cacheFile);
  assert.equal(raw.includes(Buffer.from('claude-opus-5')), false, '缓存不能是明文 JSON');
  assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);

  const reopened = new CatalogStore(dir, seedPath).load(true);
  assert.equal(reopened.providers.length, 2);
});

test('目录：同步失败不动旧数据（保留上一份可用目录）', async () => {
  const dir = tempDir();
  const seedPath = path.join(dir, 'seed.enc');
  const { payload } = bakeSeed(sample);
  fs.writeFileSync(seedPath, payload);

  const store = new CatalogStore(dir, seedPath);
  store.load();
  const bad = await store.sync({ url: 'http://127.0.0.1:1/api.json', timeoutMs: 800 });
  assert.equal(bad.ok, false);
  assert.equal(store.load().providers.length, 2, '失败后仍能用旧目录');
});

test('计价：目录价目优先，缺项掉回本地表', () => {
  const dir = tempDir();
  const seedPath = path.join(dir, 'seed.enc');
  fs.writeFileSync(seedPath, bakeSeed(sample).payload);
  const store = new CatalogStore(dir, seedPath);

  setPriceResolver((provider, model) => {
    const cost = store.price(model, provider);
    return cost ? { in: cost.input, out: cost.output } : undefined;
  });
  try {
    // 目录只给了 in/out，缓存单价按 10% / 1.25 倍补齐（各家口径不同，先按主流估）
    assert.deepEqual(priceOf('anthropic', 'claude-opus-5'), { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    // 目录里没有这个型号 → 本地正则兜底（本地表自带缓存读价，写价按 1.25 倍补）
    assert.deepEqual(priceOf('deepseek', 'deepseek-reasoner'), {
      in: 0.55,
      out: 2.19,
      cacheRead: 0.14,
      cacheWrite: 0.6875,
    });
    assert.deepEqual(priceOf('mock', 'anything'), { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
  } finally {
    setPriceResolver(undefined);
  }
});

async function startStub(body: string): Promise<{ url: string; close: () => Promise<void> }> {
  const { createServer } = await import('node:http');
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/api.json`, close: () => new Promise((r) => server.close(() => r())) };
}
