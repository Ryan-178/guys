import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { OpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import { GeminiProvider } from '../src/providers/gemini.js';
import { OpenAICompatibleProvider } from '../src/providers/openai-compatible.js';
import { createProvider } from '../src/providers/index.js';
import { Memory, tokenize } from '../src/agent/memory.js';
import { Asr, toOggOpus } from '../src/voice/asr.js';
import { Policy } from '../src/agent/policy.js';
import { classifyFailure } from '../src/agent/worker.js';
import { loadConfig } from '../src/kernel/config.js';
import { estimateCost, priceOf } from '../src/kernel/pricing.js';
import { MockProvider } from '../src/providers/mock.js';
import type { ChatRequest, ChatResponse, GuysConfig, Task } from '../src/types.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'guys-v04-'));
}

function withGlobalFetch<T>(stub: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  messages: [{ role: 'user', content: '你好' }],
  tools: [],
  ...over,
});

/* ---------------------------------------------------------------- */
/* 多模型接入                                                         */
/* ---------------------------------------------------------------- */

test('OpenAI Responses：input / function_call / function_call_output 都对上', async () => {
  let captured: { url: string; headers: any; body: any } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    captured = { url: String(url), headers: init.headers, body: JSON.parse(String(init.body)) };
    return new Response(
      JSON.stringify({
        status: 'completed',
        output: [
          { type: 'reasoning', summary: [{ type: 'summary_text', text: '先读文件' }] },
          { type: 'message', content: [{ type: 'output_text', text: '读完了' }] },
          { type: 'function_call', call_id: 'call_1', name: 'fs.read', arguments: '{"path":"a.ts"}' },
        ],
        usage: { input_tokens: 12, output_tokens: 7 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const provider = new OpenAIResponsesProvider('gpt-4.1', 'sk-test', 'https://api.openai.com/v1');
  const res = await withGlobalFetch(fake, () =>
    provider.chat(
      req({
        messages: [
          { role: 'system', content: '你是 Guys' },
          { role: 'user', content: '读 a.ts' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name: 'fs.list', arguments: '{}' }] },
          { role: 'tool', toolCallId: 'call_0', name: 'fs.list', content: 'a.ts' },
        ],
        tools: [{ name: 'fs.read', description: '读文件', parameters: { type: 'object', properties: {} } }],
      }),
    ),
  );

  assert.equal(captured!.url, 'https://api.openai.com/v1/responses');
  assert.equal(captured!.body.store, false);
  const kinds = captured!.body.input.map((i: any) => i.type ?? i.role);
  assert.deepEqual(kinds, ['system', 'user', 'function_call', 'function_call_output']);
  assert.equal(captured!.body.tools[0].type, 'function');
  assert.equal(res.message.content, '读完了');
  assert.equal(res.message.toolCalls?.[0]?.name, 'fs.read');
  assert.equal(res.reasoning, '先读文件');
  assert.equal(res.usage.promptTokens, 12);
  assert.equal(res.finishReason, 'tool_calls');
});

test('Gemini：角色映射、函数调用与 functionResponse 名称回填', async () => {
  let captured: { url: string; body: any; headers: any } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    captured = { url: String(url), body: JSON.parse(String(init.body)), headers: init.headers };
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { text: '思考中', thought: true },
                { text: '好的' },
                { functionCall: { name: 'web.search', args: { query: 'guys' } } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const provider = new GeminiProvider('gemini-2.5-pro', 'gm-test', 'https://generativelanguage.googleapis.com/v1beta');
  const res = await withGlobalFetch(fake, () =>
    provider.chat(
      req({
        messages: [
          { role: 'system', content: '系统提示' },
          { role: 'user', content: '查一下' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'gem_web_search_0', name: 'web.search', arguments: '{"query":"x"}' }] },
          { role: 'tool', toolCallId: 'gem_web_search_0', content: '结果' },
        ],
        tools: [
          {
            name: 'web.search',
            description: '搜索',
            parameters: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
          },
        ],
      }),
    ),
  );

  assert.match(captured!.url, /models\/gemini-2\.5-pro:generateContent$/);
  assert.equal(captured!.headers['x-goog-api-key'], 'gm-test');
  assert.equal(captured!.body.systemInstruction.parts[0].text, '系统提示');
  assert.deepEqual(
    captured!.body.contents.map((c: any) => c.role),
    ['user', 'model', 'user'],
  );
  assert.equal(captured!.body.contents[1].parts[0].functionCall.name, 'web.search');
  assert.equal(captured!.body.contents[2].parts[0].functionResponse.name, 'web.search');
  // Gemini 不接受 additionalProperties
  assert.equal(captured!.body.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);

  assert.equal(res.message.content, '好的');
  assert.equal(res.reasoning, '思考中');
  assert.equal(res.message.toolCalls?.[0]?.name, 'web.search');
  assert.deepEqual(JSON.parse(res.message.toolCalls?.[0]?.arguments ?? '{}'), { query: 'guys' });
});

test('createProvider：Grok / DeepSeek 走 chat completions，缺 Key 回落 mock', async () => {
  let url = '';
  let auth = '';
  const fake = (async (u: string, init: RequestInit) => {
    url = String(u);
    auth = (init.headers as any).authorization;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const base = loadConfig();
  const grok: GuysConfig = { ...base, provider: 'grok', model: 'grok-4', apiKey: 'xai-key', baseUrl: 'https://api.x.ai/v1' };
  const provider = createProvider(grok);
  assert.ok(provider instanceof OpenAICompatibleProvider);
  await withGlobalFetch(fake, () => provider.chat(req()));
  assert.equal(url, 'https://api.x.ai/v1/chat/completions');
  assert.equal(auth, 'Bearer xai-key');

  const noKey: GuysConfig = { ...base, provider: 'openai', model: 'gpt-4.1', apiKey: undefined };
  assert.ok(createProvider(noKey) instanceof MockProvider);
});

/* ---------------------------------------------------------------- */
/* 语音：DeepSeek /v1/tools/asr                                      */
/* ---------------------------------------------------------------- */

test('DeepSeek ASR：走 /tools/asr，只带 file，不带 model/language', async () => {
  let seenUrl = '';
  let seenAuth = '';
  let fields: string[] = [];
  let fileType = '';
  let fileSize = 0;

  const fake = (async (url: string, init: RequestInit) => {
    seenUrl = String(url);
    seenAuth = String((init.headers as Record<string, string>).authorization);
    const form = init.body as FormData;
    fields = [...form.keys()];
    const file = form.get('file') as File;
    fileType = file.type;
    fileSize = file.size;
    return new Response(
      JSON.stringify({ request_id: 'req_1', text: '上海今天天气怎么样？', duration_ms: 3200 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const asr = new Asr(
    () => ({ provider: 'deepseek', key: 'sk-ds', baseUrl: 'https://api.deepseek.com/v1', model: 'whisper-1' }),
    fake,
  );

  const status = asr.status();
  assert.equal(status.maxBytes, 8 * 1024 * 1024);
  assert.equal(status.maxSeconds, 120);
  assert.deepEqual(status.formats, ['wav', 'ogg']);

  // Ogg Opus 直接发，不触发转码
  const out = await asr.transcribe(Buffer.from('OggS-fake-opus'), 'audio/ogg;codecs=opus');
  assert.equal(out.text, '上海今天天气怎么样？');
  assert.equal(out.provider, 'deepseek');
  assert.equal(seenUrl, 'https://api.deepseek.com/v1/tools/asr');
  assert.equal(seenAuth, 'Bearer sk-ds');
  assert.deepEqual(fields, ['file']);
  assert.equal(fileType, 'audio/ogg');
  assert.equal(fileSize, Buffer.from('OggS-fake-opus').byteLength);
});

test('DeepSeek ASR：错误码翻成人话，WebM 转码失败不假装成功', async () => {
  const errors: number[] = [];
  const fake = (async () => {
    const code = errors.shift() ?? 200;
    if (code === 200) {
      return new Response(JSON.stringify({ text: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: code });
  }) as unknown as typeof fetch;

  const asr = new Asr(
    () => ({ provider: 'deepseek', key: 'sk-ds', baseUrl: 'https://api.deepseek.com/v1', model: 'whisper-1' }),
    fake,
  );

  errors.push(413);
  await assert.rejects(() => asr.transcribe(Buffer.from('OggS'), 'audio/ogg'), /8 MiB/);

  errors.push(429);
  await assert.rejects(() => asr.transcribe(Buffer.from('OggS'), 'audio/ogg'), /并发请求数超过上限/);

  errors.push(400);
  await assert.rejects(() => asr.transcribe(Buffer.from('OggS'), 'audio/ogg'), /PCM WAV 或 Ogg Opus/);

  // WebM 必须转码；假字节转不出来，就如实报错（而不是把 webm 硬发给 DeepSeek）
  await assert.rejects(() => asr.transcribe(Buffer.from('not-audio'), 'audio/webm'), /转码失败/);
});

test('语音转码：ffmpeg 能把 WAV 转成 Ogg Opus', async (t) => {
  // 用 ffmpeg 自己生成 0.3 秒静音 WAV，再转 Ogg，验证链路而不是伪造字节
  const { execFileSync } = await import('node:child_process');
  let wav: Buffer;
  try {
    wav = execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-t', '0.3', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1',
    ]);
  } catch {
    t.skip('环境里没有可用的 ffmpeg');
    return;
  }

  const ogg = await toOggOpus(wav);
  assert.equal(ogg.subarray(0, 4).toString('ascii'), 'OggS');
  assert.ok(ogg.byteLength > 100);
});

/* ---------------------------------------------------------------- */
/* 长期记忆                                                          */
/* ---------------------------------------------------------------- */

test('记忆：去重、按相关度检索、删掉后不再命中', () => {
  const mem = new Memory(tempDir());
  mem.add('这个仓库用 pnpm，不要用 npm', { tags: ['repo'] });
  mem.add('用户偏好极简命令行的安装方案', { tags: ['偏好'] });
  mem.add('这个仓库用 pnpm，不要用 npm'); // 重复

  assert.equal(mem.list().length, 2);

  const hits = mem.recall('pnpm 装依赖用什么命令', 3);
  assert.equal(hits[0]?.text.includes('pnpm'), true);
  assert.ok(hits[0]!.hits >= 1, '被用过要记一次命中');

  const removed = mem.forget(hits[0]!.id);
  assert.equal(removed, 1);
  assert.equal(mem.recall('pnpm 装依赖', 3).length, 0);
});

test('记忆：中文二元组能命中，mock 模型不产生假记忆', async () => {
  assert.ok(tokenize('部署到云主机').includes('云主'));

  const mem = new Memory(tempDir());
  const task = { id: 't1', title: '部署', goal: '部署到云主机', tags: [] } as unknown as Task;
  const stored = await mem.extract(new MockProvider('guys-mock-1'), task, loadConfig());
  assert.deepEqual(stored, []);
  assert.equal(mem.list().length, 0);
});

/* ---------------------------------------------------------------- */
/* 策略与归因                                                         */
/* ---------------------------------------------------------------- */

test('风险策略：autonomous 下连续写操作不再累计升级审批；高危操作仍会问人', () => {
  const policy = new Policy('autonomous');
  const write = { tool: 'fs.write', args: { path: 'a.ts' }, session: 'task-1' };

  // 连续 6 次普通写操作都应直接放行（「连续写了几次就弹审批」会打断正常编辑）
  const verdicts = [1, 2, 3, 4, 5, 6].map(() => policy.decide(write).verdict);
  assert.deepEqual(verdicts, ['allow', 'allow', 'allow', 'allow', 'allow', 'allow']);
  assert.equal(policy.decide(write).verdict, 'allow');

  // 高危（如往 .env 写内容 → critical）依然要人确认
  const danger = policy.decide({ tool: 'fs.write', args: { path: '.env' }, session: 'task-1' });
  assert.equal(danger.verdict, 'ask');
  // 绝对禁止清单仍然直接拒绝
  const forbidden = policy.decide({ tool: 'shell.run', args: { command: 'rm -rf /' }, session: 'task-1' });
  assert.equal(forbidden.verdict, 'deny');

  policy.clearSession('task-1');
  assert.equal(policy.decide(write).verdict, 'allow');
});

test('失败归因：按报错特征分类', () => {
  assert.equal(classifyFailure('provider openai 401: invalid api key'), 'permission');
  assert.equal(classifyFailure('超出 token 预算（300000 > 200000）'), 'budget');
  assert.equal(classifyFailure('fetch failed: ENOTFOUND api.example.com'), 'environment');
  assert.equal(classifyFailure('provider gemini 503: upstream'), 'model');
  assert.equal(classifyFailure('莫名其妙'), 'unknown');
});

/* ---------------------------------------------------------------- */
/* 成本                                                              */
/* ---------------------------------------------------------------- */

test('成本：按型号取单价，mock 不计费', () => {
  assert.equal(priceOf('mock', 'guys-mock-1').in, 0);
  assert.equal(priceOf('deepseek', 'deepseek-chat').out, 1.1);
  assert.ok(priceOf('anthropic', 'claude-opus-4-1').out > priceOf('anthropic', 'claude-sonnet-4-5').out);

  const cost = estimateCost('deepseek', 'deepseek-chat', 1_000_000, 1_000_000);
  assert.equal(Number(cost.toFixed(4)), 1.37);
});
