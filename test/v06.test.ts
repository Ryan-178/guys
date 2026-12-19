import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_PRESETS, ConnectionStore, maskKey, normalizeBaseUrl } from '../src/kernel/connections.js';
import { endpointOf, explainHttpError, redactSecrets } from '../src/providers/probe.js';
import { createProvider } from '../src/providers/index.js';
import type { GuysConfig, WireProtocol } from '../src/types.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'guys-v06-'));
}

function baseConfig(overrides: Partial<GuysConfig> = {}): GuysConfig {
  return {
    provider: 'compatible',
    model: 'glm-5.3',
    protocol: 'chat',
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test',
    dataDir: tempDir(),
    ...overrides,
  } as GuysConfig;
}

test('预设覆盖智谱 / DeepSeek / OpenCode Go，且默认模型在列表里', () => {
  const ids = CONNECTION_PRESETS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, '预设 id 不能重复');

  for (const id of ['deepseek', 'zhipu', 'zai', 'opencode-go', 'custom-openai', 'custom-anthropic']) {
    assert.ok(ids.includes(id), `缺少预设 ${id}`);
  }

  for (const preset of CONNECTION_PRESETS) {
    if (preset.baseUrl) assert.match(preset.baseUrl, /^https?:\/\//, `${preset.id} 的 Base URL 不合法`);
    if (preset.defaultModel) {
      assert.ok(preset.models.includes(preset.defaultModel), `${preset.id} 的默认模型不在模型列表里`);
    }
    if (preset.id.startsWith('custom-')) {
      assert.equal(preset.baseUrl, '', '自定义预设不该硬编码端点');
    }
  }

  const go = CONNECTION_PRESETS.find((p) => p.id === 'opencode-go')!;
  assert.equal(go.baseUrl, 'https://opencode.ai/inference/go/openai/v1');
  assert.equal(go.protocol, 'chat');

  const zhipu = CONNECTION_PRESETS.find((p) => p.id === 'zhipu')!;
  assert.equal(zhipu.provider, 'zhipu');
  // Coding Plan 走通用端点，不要 Anthropic 端点
  assert.doesNotMatch(zhipu.baseUrl, /anthropic/);
});

test('maskKey 只留头尾，短 Key 不会漏出中段', () => {
  assert.equal(maskKey('sk-1234567890abcdef'), 'sk-1…cdef');
  assert.equal(maskKey('short'), 'sh****');
  assert.equal(maskKey('12345678'), '12****');
  assert.equal(maskKey('123456789'), '1234…6789');
});

test('ConnectionStore 落盘 0600，重启后能读回并保持激活项', () => {
  const dir = tempDir();
  const store = new ConnectionStore(dir);
  assert.equal(store.list().length, 0);

  const saved = store.save({
    label: '我的智谱',
    provider: 'zhipu',
    protocol: 'chat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/',
    model: 'glm-4.6',
    models: ['glm-4.6', 'glm-4.5'],
    apiKey: 'sk-zhipu-secret',
    preset: 'zhipu',
  });

  assert.equal(saved.baseUrl, 'https://open.bigmodel.cn/api/paas/v4', '尾部斜杠应被去掉');
  assert.deepEqual(saved.models, ['glm-4.6', 'glm-4.5']);

  store.activate(saved.id);
  assert.equal(store.activeConnectionId, saved.id);
  assert.equal(store.active()?.label, '我的智谱');

  const mode = statSync(store.path).mode & 0o777;
  assert.equal(mode, 0o600, `connections.json 权限应为 0600，实际 ${mode.toString(8)}`);

  const raw = JSON.parse(readFileSync(store.path, 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.activeId, saved.id);
  assert.match(raw.items[0].apiKey, /^enc:v2:/, 'Key 必须以多层密文落盘');
  // 不同次封存同一明文得到不同密文（随机盐/随机 IV），且密文里不能直接看到明文
  const another = new ConnectionStore(tempDir());
  const again = another.save({ label: 'x', provider: 'zhipu', protocol: 'chat', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6', apiKey: 'sk-zhipu-secret' });
  assert.notEqual(JSON.parse(readFileSync(another.path, 'utf8')).items[0].apiKey, raw.items[0].apiKey);
  assert.equal(raw.items[0].apiKey.includes('sk-zhipu-secret'), false, '文件里不能出现明文 Key');
  assert.equal(new ConnectionStore(dir).get(saved.id)?.apiKey, 'sk-zhipu-secret', '重新打开必须能解出明文');

  const reopened = new ConnectionStore(dir);
  assert.equal(reopened.activeConnectionId, saved.id);
  assert.equal(reopened.get(saved.id)?.model, 'glm-4.6');

  const masked = reopened.masked();
  assert.equal('apiKey' in masked[0], false, 'masked 不能带出 apiKey');
  assert.equal(masked[0].hasKey, true);
  assert.match(masked[0].keyHint ?? '', /^sk-z/);
});

test('编辑连接：留空 Key 不覆盖，停用与删除都能落盘', () => {
  const store = new ConnectionStore(tempDir());
  const saved = store.save({
    label: 'OpenCode',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'kimi-k3',
    apiKey: 'sk-go',
    preset: 'opencode-go',
  });

  const edited = store.update(saved.id, { label: 'OpenCode Go', enabled: false });
  assert.equal(edited.label, 'OpenCode Go');
  assert.equal(edited.apiKey, 'sk-go', '留空 Key 应保留原值');
  assert.equal(edited.enabled, false);
  assert.equal(store.get(saved.id)?.enabled, false);

  assert.equal(store.remove(saved.id), true);
  assert.equal(store.get(saved.id), undefined);
  assert.equal(store.remove(saved.id), false);
});

test('拒绝没有协议头或没有模型的连接', () => {
  const store = new ConnectionStore(tempDir());
  assert.throws(
    () =>
      store.save({
        label: '坏的',
        provider: 'compatible',
        protocol: 'chat',
        baseUrl: 'api.example.com/v1',
        model: 'x',
        apiKey: 'k',
      }),
    /http/,
  );

  assert.throws(
    () =>
      store.save({
        label: '没有模型',
        provider: 'compatible',
        protocol: 'chat',
        baseUrl: 'https://example.com/v1',
        model: '   ',
        apiKey: 'k',
      }),
    /模型/,
  );

  assert.throws(
    () =>
      store.save({
        label: '没有 Key',
        provider: 'compatible',
        protocol: 'chat',
        baseUrl: 'https://example.com/v1',
        model: 'x',
      }),
    /API Key/,
  );
});

test('endpointOf 按四套协议拼路径，不重复 /v1', () => {
  const cases: Array<[string, WireProtocol, string]> = [
    ['https://api.deepseek.com/v1', 'chat', 'https://api.deepseek.com/v1/chat/completions'],
    ['https://api.deepseek.com/v1/', 'chat', 'https://api.deepseek.com/v1/chat/completions'],
    ['https://api.openai.com/v1', 'responses', 'https://api.openai.com/v1/responses'],
    ['https://api.anthropic.com', 'messages', 'https://api.anthropic.com/v1/messages'],
    ['https://api.anthropic.com/v1', 'messages', 'https://api.anthropic.com/v1/messages'],
    [
      'https://generativelanguage.googleapis.com/v1beta',
      'generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
    ],
  ];
  for (const [base, protocol, want] of cases) {
    assert.equal(endpointOf(base, protocol, 'gemini-2.5-pro'), want);
  }
});

test('createProvider 按连接协议分派，并带上可读的来源名', () => {
  const chat = createProvider(baseConfig({ provider: 'compatible', protocol: 'chat' }));
  assert.equal(chat.name, 'compatible');

  const messages = createProvider(baseConfig({ provider: 'compatible', protocol: 'messages', apiKey: 'sk-a' }));
  assert.equal(messages.name, 'compatible');

  const zhipu = createProvider(
    baseConfig({ provider: 'zhipu', protocol: 'chat', baseUrl: undefined, model: 'glm-4.6' }),
  );
  assert.equal(zhipu.name, 'zhipu');
});

test('损坏的连接文件不会让工作台起不来', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'connections.json'), '{ not json');
  const store = new ConnectionStore(dir);
  assert.equal(store.list().length, 0);
  assert.ok(
    readdirSync(dir).some((f) => f.includes('.broken-')),
    '坏文件应被备份成 .broken-*',
  );
});


test('normalizeBaseUrl 只收干净的版本号地址', () => {
  assert.equal(normalizeBaseUrl(' https://api.openai.com/v1/ '), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('https://api.deepseek.com'), 'https://api.deepseek.com');
  assert.equal(
    normalizeBaseUrl('https://opencode.ai/inference/go/openai/v1'),
    'https://opencode.ai/inference/go/openai/v1',
  );

  for (const bad of [
    'api.example.com/v1',
    'ftp://example.com/v1',
    'https://user:pass@example.com/v1',
    'https://example.com/v1?api-version=1',
    'https://example.com/v1#x',
    'https://api.openai.com/v1/chat/completions',
    'https://api.anthropic.com/v1/messages',
  ]) {
    assert.throws(() => normalizeBaseUrl(bad), Error, `应当拒绝 ${bad}`);
  }
});

test('OpenCode Go 保存时自动补会话头，且再次保存不会换会话', () => {
  const store = new ConnectionStore(tempDir());
  const saved = store.save({
    label: 'OpenCode Go',
    provider: 'compatible',
    protocol: 'chat',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'kimi-k3',
    apiKey: 'sk-go',
    preset: 'opencode-go',
  });
  assert.match(saved.headers?.['x-opencode-session'] ?? '', /^oc_/);
  assert.match(saved.headers?.['user-agent'] ?? '', /^Guys\//);

  const edited = store.update(saved.id, { label: 'OpenCode Go 2' });
  assert.equal(edited.headers?.['x-opencode-session'], saved.headers?.['x-opencode-session'], '会话头应保持不变');
});

test('lastTest 记录验证结果，改端点 / 模型 / Key 后清空', () => {
  const store = new ConnectionStore(tempDir());
  const saved = store.save({
    label: 'DeepSeek',
    provider: 'deepseek',
    protocol: 'chat',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKey: 'sk-one',
  });

  store.recordTest(saved.id, { ok: true, latencyMs: 812, model: 'deepseek-chat' });
  const after = store.get(saved.id)!;
  assert.equal(after.lastTest?.ok, true);
  assert.equal(after.lastTest?.latencyMs, 812);
  assert.ok(after.lastTest?.at);

  // 只改名不算改端点，验证结论保留
  const renamed = store.update(saved.id, { label: 'DeepSeek 主力' });
  assert.equal(renamed.lastTest?.ok, true);

  const masked = store.masked();
  assert.equal(masked[0].lastTest?.ok, true, 'masked 可以带 lastTest，但不能带 Key');
  assert.equal('apiKey' in masked[0], false);

  // 换模型 = 上次结论不再代表现在
  const changed = store.update(saved.id, { model: 'deepseek-reasoner' });
  assert.equal(changed.lastTest, undefined);
});

test('错误翻译会脱敏并给出可执行提示', () => {
  const raw = '{"error":{"message":"Incorrect API key provided: sk-live-abcdef1234567890"}}';
  const shown = explainHttpError(401, raw);
  assert.match(shown, /401/);
  assert.match(shown, /API Key|Key/);
  assert.ok(!shown.includes('sk-live-abcdef1234567890'), '不能把 Key 原文回显');
  assert.match(shown, /sk-\*\*\*/);

  assert.match(explainHttpError(404, ''), /Base URL|模型/);
  assert.match(explainHttpError(429, ''), /限流|额度/);
  assert.equal(redactSecrets('Bearer abcdefghijklmnop'), 'Bearer ***');
});
