import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Orchestrator } from '../src/orchestrator.js';
import { createSearchTool, parseDuckDuckGo } from '../src/tools/search.js';
import { Asr } from '../src/voice/asr.js';
import { heuristic, optimizePrompt } from '../src/agent/promptsmith.js';
import { fallbackRoles, planCluster } from '../src/agent/cluster.js';
import { resolveSearch } from '../src/kernel/config.js';
import { workerSystemPrompt } from '../src/agent/context.js';
import { MockProvider } from '../src/providers/mock.js';
import type { ChatResponse, ModelProvider, Task } from '../src/types.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'guys-v02-'));
}

async function waitFor(fn: () => boolean, timeoutMs = 15_000, stepMs = 40): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待超时');
}

const fakeCtx = {
  task: {} as Task,
  workspace: '/tmp',
  signal: new AbortController().signal,
  report: () => undefined,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/* ---------------------------------------------------------------- */
/* 搜索                                                              */
/* ---------------------------------------------------------------- */

test('web.search：DuckDuckGo 结果解析（含跳转链接还原）', () => {
  const html = `
  <div class="result results_links result__body">
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=abc">示例 <b>A</b></a>
    <a class="result__snippet">这是 A 的摘要</a>
  </div>
  <div class="result results_links result__body">
    <a class="result__a" href="https://example.org/b">示例 B</a>
    <a class="result__snippet">这是 B 的摘要</a>
  </div>`;

  const hits = parseDuckDuckGo(html, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.url, 'https://example.com/a');
  assert.equal(hits[0]!.title, '示例 A');
  assert.match(hits[0]!.snippet, /A 的摘要/);
  assert.equal(hits[1]!.url, 'https://example.org/b');
});

test('web.search：DeepSeek Search 默认走 /v1/tools/search，Bearer 鉴权', async () => {
  let captured: { url: string; headers: any; body: any } | null = null;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    captured = { url: String(url), headers: init.headers, body: JSON.parse(String(init.body)) };
    return jsonResponse({
      results: [
        {
          title: 'DeepSeek 发布 V4',
          url: 'https://example.com/v4',
          snippet: '短摘要',
          summary: '长摘要',
          rerank_score: 2.4,
        },
        { title: '', url: 'https://example.com/b', snippet: '', summary: '只有长摘要' },
      ],
    });
  }) as unknown as typeof fetch;

  const tool = createSearchTool(() => ({ provider: 'deepseek', key: 'sk-test' }), fakeFetch);
  const res = await tool.run({ query: 'DeepSeek V4', max: 5 }, fakeCtx);

  assert.equal(res.ok, true);
  assert.match(res.output, /搜索来源：deepseek/);
  assert.equal(captured!.url, 'https://api.deepseek.com/v1/tools/search');
  assert.equal((captured!.headers as any).authorization, 'Bearer sk-test');
  assert.deepEqual(captured!.body, { query: 'DeepSeek V4', count: 5, need_content: false });
  // snippet 为空时用 summary 兜底，不返回空摘要
  assert.match(res.output, /只有长摘要/);
});

test('搜索 provider 解析：默认 DeepSeek，其次商业 Key，最后 DuckDuckGo', () => {
  const env = (map: Record<string, string>) => (n: string) => map[n];

  assert.equal(resolveSearch(env({ DEEPSEEK_API_KEY: 'sk-x' })).provider, 'deepseek');
  assert.equal(resolveSearch(env({ DEEPSEEK_API_KEY: 'sk-x' })).key, 'sk-x');
  assert.equal(resolveSearch(env({})).provider, 'duckduckgo');
  assert.equal(resolveSearch(env({ TAVILY_API_KEY: 'tvly' })).provider, 'tavily');
  // 显式指定优先；指定了没 Key 就如实回落，不假装能搜
  assert.equal(resolveSearch(env({ GUYS_SEARCH_PROVIDER: 'brave', BRAVE_SEARCH_API_KEY: 'b' })).provider, 'brave');
  assert.equal(resolveSearch(env({ GUYS_SEARCH_PROVIDER: 'brave' })).provider, 'duckduckgo');
});

test('web.search：DeepSeek 402 / 401 报可读错误，不静默成功', async () => {
  const make = (status: number) =>
    (async () => new Response('{"error":{"message":"x"}}', { status })) as unknown as typeof fetch;

  const low = createSearchTool(() => ({ provider: 'deepseek', key: 'sk-test' }), make(402));
  const r1 = await low.run({ query: 'x' }, fakeCtx);
  assert.equal(r1.ok, false);
  assert.match(r1.output, /402/);
  assert.match(r1.output, /余额不足/);

  const bad = createSearchTool(() => ({ provider: 'deepseek', key: 'sk-test' }), make(401));
  const r2 = await bad.run({ query: 'x' }, fakeCtx);
  assert.equal(r2.ok, false);
  assert.match(r2.output, /Key 无效/);
});

test('web.search：Tavily 走真接口形状，返回带编号的结果', async () => {
  let captured: { url: string; body: any } | null = null;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    captured = { url: String(url), body: JSON.parse(String(init.body)) };
    return jsonResponse({
      results: [
        { title: 'Guys 仓库', url: 'https://github.com/Ryan-178/guys', content: '一个持久化 Super Agent' },
        { title: '文档', url: 'https://example.com/docs', content: '文档摘要' },
      ],
    });
  }) as unknown as typeof fetch;

  const tool = createSearchTool(() => ({ provider: 'tavily', key: 'tvly-test' }), fakeFetch);
  const res = await tool.run({ query: 'super agent 框架' }, fakeCtx);

  assert.equal(res.ok, true);
  assert.match(res.output, /搜索来源：tavily/);
  assert.match(res.output, /1\. Guys 仓库/);
  assert.match(res.output, /https:\/\/github\.com\/Ryan-178\/guys/);
  assert.equal((res.data?.hits as unknown[]).length, 2);
  assert.equal(captured!.url, 'https://api.tavily.com/search');
  assert.equal(captured!.body.api_key, 'tvly-test');
});

test('web.search：指定商业 provider 但没 Key 时如实报错，不假装搜到', async () => {
  const tool = createSearchTool(() => ({ provider: 'serper' }));
  const res = await tool.run({ query: 'x' }, fakeCtx);
  assert.equal(res.ok, false);
  assert.match(res.output, /未配置 serper 搜索 Key/);
});

/* ---------------------------------------------------------------- */
/* 语音                                                              */
/* ---------------------------------------------------------------- */

test('语音：mock 转写可用，格式与大小有边界', async () => {
  const asr = new Asr(() => ({ provider: 'mock', model: 'whisper-1' }));
  const status = asr.status();
  assert.equal(status.available, true);

  const out = await asr.transcribe(Buffer.from('fake'), 'audio/webm;codecs=opus');
  assert.equal(out.provider, 'mock');
  assert.ok(out.text.length > 0);

  await assert.rejects(() => asr.transcribe(Buffer.from('x'), 'image/png'), /不支持的音频格式/);
  await assert.rejects(() => asr.transcribe(Buffer.alloc(0), 'audio/webm'), /音频是空的/);
});

test('语音：OpenAI 兼容端点带 Bearer，返回文本；没 Key 时不可用', async () => {
  let seenUrl = '';
  let seenAuth = '';
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seenUrl = String(url);
    seenAuth = String((init.headers as Record<string, string>).authorization);
    return jsonResponse({ text: '帮我把这个仓库跑一遍测试' });
  }) as unknown as typeof fetch;

  const asr = new Asr(() => ({ provider: 'openai', key: 'sk-test', baseUrl: 'https://asr.example.com/v1/', model: 'whisper-1' }), fakeFetch);
  assert.equal(asr.status().available, true);

  const out = await asr.transcribe(Buffer.from('audio-bytes'), 'audio/wav', { lang: 'zh-CN' });
  assert.equal(out.text, '帮我把这个仓库跑一遍测试');
  assert.equal(seenUrl, 'https://asr.example.com/v1/audio/transcriptions');
  assert.equal(seenAuth, 'Bearer sk-test');

  const off = new Asr(() => ({ provider: 'none', model: 'whisper-1' }));
  assert.equal(off.status().available, false);
  await assert.rejects(() => off.transcribe(Buffer.from('x'), 'audio/webm'), /未配置语音转写服务/);
});

/* ---------------------------------------------------------------- */
/* 提示词优化                                                         */
/* ---------------------------------------------------------------- */

test('提示词优化：本地规则产出可执行结构，且不丢原文要求', () => {
  const original = '帮我把登录页面改好看点\n- 支持深色模式\n- 别动后端接口';
  const balanced = heuristic(original, 'balanced');

  assert.match(balanced.optimized, /## 目标/);
  assert.match(balanced.optimized, /## 要做/);
  assert.match(balanced.optimized, /## 约束/);
  assert.match(balanced.optimized, /## 交付/);
  assert.match(balanced.optimized, /支持深色模式/);
  assert.match(balanced.optimized, /别动后端接口/);
  assert.ok(balanced.notes.length > 0);

  const concise = heuristic(original, 'concise');
  assert.ok(concise.optimized.length < balanced.optimized.length, '简洁模式应更短');
  assert.match(concise.optimized, /交付：/);
});

test('提示词优化：模型可用时用模型结果，mock 时标注 fallback', async () => {
  const smart: ModelProvider = {
    name: 'deepseek',
    model: 'deepseek-chat',
    async chat(): Promise<ChatResponse> {
      return {
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'c1',
              name: 'emit_prompt',
              arguments: JSON.stringify({
                title: '登录页视觉改版',
                optimized: '## 目标\n把登录页改得更好看，保持后端接口不变。',
                notes: ['收敛了「好看」这个模糊词', '保留不改后端的约束'],
              }),
            },
          ],
        },
        usage: { promptTokens: 10, completionTokens: 10 },
        finishReason: 'tool_calls',
      };
    },
  };

  const out = await optimizePrompt(smart, '把登录页改好看点，别动后端', 'balanced');
  assert.equal(out.fallback, false);
  assert.match(out.optimized, /保持后端接口不变/);
  assert.deepEqual(out.notes.slice(0, 2), ['收敛了「好看」这个模糊词', '保留不改后端的约束']);

  const local = await optimizePrompt(new MockProvider(), '把登录页改好看点', 'balanced');
  assert.equal(local.fallback, true);
  assert.ok(local.notes.some((n) => n.includes('本地规则')));
});

/* ---------------------------------------------------------------- */
/* 集群                                                              */
/* ---------------------------------------------------------------- */

test('集群：无模型时按固定分工给出 2~4 个互不重叠的角色', () => {
  const plan = fallbackRoles('重构登录流程', 3);
  assert.equal(plan.length, 3);
  assert.deepEqual(plan.map((r) => r.role), ['侦察', '主攻', '校验']);
  assert.equal(new Set(plan.map((r) => r.role)).size, 3, '角色不能重复');
  for (const r of plan) assert.ok(r.goal.includes('重构登录流程'));
});

test('集群：规划失败会退回固定分工，不让请求失败', async () => {
  const broken: ModelProvider = {
    name: 'deepseek',
    model: 'x',
    async chat() {
      throw new Error('网络炸了');
    },
  };
  const plan = await planCluster(broken, '整理发布流程', 2);
  assert.equal(plan.roles.length, 2);
});

test('集群：成员共享工作区、汇总依赖全部成员、整体能收敛到 done', async () => {
  const dir = tempDir();
  const orch = new Orchestrator({
    provider: 'mock',
    autonomy: 'autonomous',
    concurrency: 3,
    dataDir: path.join(dir, '.guys'),
  });
  orch.start();

  const { cluster, tasks } = await orch.formCluster('把仓库现状整理成一份说明', { channel: 'cli', threadKey: 'v02-cluster', size: 2 });

  assert.equal(cluster.members.length, 2);
  assert.equal(tasks.length, 3, '2 个成员 + 1 个汇总');
  assert.equal(orch.store.clusters.get(cluster.id)?.state, 'running');

  const members = tasks.filter((t) => t.cluster?.role !== '汇总');
  const lead = tasks.find((t) => t.cluster?.role === '汇总')!;
  assert.equal(lead.deps.length, 2, '汇总必须依赖两个成员');
  assert.deepEqual(new Set(members.map((m) => m.workspace)), new Set([cluster.workspace]), '成员必须共享工作区');
  assert.equal(cluster.workspace, lead.workspace);

  assert.ok(fs.existsSync(path.join(cluster.workspace, 'GUYS_CLUSTER.md')), '应写下分工说明');

  await waitFor(() => orch.store.clusters.get(cluster.id)?.state === 'done');
  assert.equal(orch.store.tasks.get(lead.id)?.state, 'done');

  // 每个成员的任务说明按角色分文件，避免并行时互相覆盖；汇总者也有一份
  const files = fs.readdirSync(cluster.workspace);
  assert.equal(files.filter((f) => f.startsWith('GUYS_TASK-')).length, 3);
  assert.ok(files.some((f) => /GUYS_TASK-\d+-汇总\.md/.test(f)), '汇总者也要有自己的任务说明');
  assert.ok(files.includes('GUYS_CLUSTER.md'));

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('集群：取消任意成员，整簇一起停，状态记为 cancelled', async () => {
  const dir = tempDir();
  const orch = new Orchestrator({
    provider: 'mock',
    autonomy: 'autonomous',
    concurrency: 1,
    dataDir: path.join(dir, '.guys'),
  });
  orch.start();

  // 并发 1：成员排队，能稳定地停在中间状态
  const { cluster, tasks } = await orch.formCluster('慢慢整理一份长文档', { channel: 'cli', threadKey: 'v02-cancel', size: 2 });
  assert.equal(orch.cancel(tasks[0]!.id), true);

  await waitFor(() => orch.store.clusters.get(cluster.id)?.state === 'cancelled');
  // 取消是异步的：正在跑的那个执行体要等 abort 传下去才落地
  await waitFor(() => tasks.every((t) => ['done', 'failed', 'cancelled'].includes(orch.store.tasks.get(t.id)?.state ?? '')));
  assert.equal(orch.store.clusters.get(cluster.id)?.state, 'cancelled');
  for (const t of tasks) {
    assert.equal(orch.store.tasks.get(t.id)?.state, 'cancelled', '整簇都应停下');
  }

  orch.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('集群：执行体的系统提示里带角色与共享工作区约定', () => {
  const task = {
    title: '侦察 · x',
    goal: 'g',
    origin: { channel: 'cli', threadKey: 't', eventId: 'e', actor: 'a' },
    cluster: { id: 'c', role: '侦察', index: 0, total: 3, peers: ['主攻', '校验'] },
  } as Task;

  const prompt = workerSystemPrompt(task, '/ws');
  assert.match(prompt, /你在一个集群里/);
  assert.match(prompt, /侦察/);
  assert.match(prompt, /主攻、校验/);
  assert.match(prompt, /共享/);
});
