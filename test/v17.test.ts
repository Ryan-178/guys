import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderToolNames, safeToolName } from '../src/providers/names.js';
import { OpenAICompatibleProvider } from '../src/providers/openai-compatible.js';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import { OpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import type { ChatRequest } from '../src/types.js';

const PATTERN = /^[a-zA-Z0-9_-]+$/;

function reqWithDots(): ChatRequest {
  return {
    messages: [
      { role: 'system', content: 's' },
      { role: 'user', content: 'do it' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'fs.read', arguments: '{"path":"a.txt"}' }],
      },
      { role: 'tool', toolCallId: 'c1', name: 'fs.read', content: 'ok' },
    ],
    tools: [
      { name: 'desktop.act', description: '桌面', parameters: { type: 'object', properties: {} } },
      { name: 'fs.read', description: '读文件', parameters: { type: 'object', properties: {} } },
    ],
  };
}

test('工具名映射：点号转下划线、冲突加序号、可逆、长名截断', () => {
  assert.equal(safeToolName('desktop.act'), 'desktop_act');
  assert.equal(safeToolName('mcp.server.tool'), 'mcp_server_tool');
  assert.equal(safeToolName('...'), 'tool');
  const names = new ProviderToolNames(['fs.read', 'fs_read', 'desktop.act']);
  assert.equal(names.to('fs.read'), 'fs_read');
  assert.equal(names.to('fs_read'), 'fs_read_2');
  assert.equal(names.from('fs_read'), 'fs.read');
  assert.equal(names.from('fs_read_2'), 'fs_read');
  assert.equal(names.from(names.to('desktop.act')), 'desktop.act');
  for (const original of ['fs.read', 'fs_read', 'desktop.act', 'a'.repeat(100) + '.x']) {
    assert.match(names.to(original), PATTERN);
    assert.ok(names.to(original).length <= 64);
  }
});

test('OpenAI Chat 兼容层（DeepSeek）：请求里的工具名全部合法，响应名还原成 Guys 工具名', async () => {
  let captured: any = null;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    captured = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '',
              tool_calls: [{ id: 'c2', type: 'function', function: { name: 'desktop_act', arguments: '{"steps":[]}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  try {
    const provider = new OpenAICompatibleProvider('deepseek-chat', 'k', 'https://x/v1', 'deepseek');
    const res = await provider.chat(reqWithDots());
    assert.ok(captured);
    for (const t of captured.tools) assert.match(t.function.name, PATTERN);
    assert.equal(captured.tools[0].function.name, 'desktop_act');
    assert.equal(captured.tools[1].function.name, 'fs_read');
    assert.equal(captured.messages[2].tool_calls[0].function.name, 'fs_read');
    assert.equal(captured.messages[3].name, 'fs_read');
    assert.equal(res.message.toolCalls?.[0]?.name, 'desktop.act');
  } finally {
    globalThis.fetch = original;
  }
});

test('Anthropic / OpenAI Responses 也遵守同一套工具名映射', async () => {
  const original = globalThis.fetch;
  let captured: any = null;
  try {
    globalThis.fetch = (async (_url: any, init: any) => {
      captured = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ content: [{ type: 'tool_use', id: 't1', name: 'desktop_act', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const res = await new AnthropicProvider('m', 'k', 'https://x', 'anthropic').chat(reqWithDots());
    for (const t of captured.tools) assert.match(t.name, PATTERN);
    assert.equal(captured.messages.find((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_use')).content[0].name, 'fs_read');
    assert.equal(res.message.toolCalls?.[0]?.name, 'desktop.act');

    globalThis.fetch = (async (_url: any, init: any) => {
      captured = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ status: 'completed', output: [{ type: 'function_call', call_id: 'c3', name: 'desktop_act', arguments: '{}' }], usage: { input_tokens: 1, output_tokens: 1 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const res2 = await new OpenAIResponsesProvider('m', 'k', 'https://x/v1', 'openai').chat(reqWithDots());
    for (const t of captured.tools) assert.match(t.name, PATTERN);
    assert.equal(captured.input.find((i: any) => i.type === 'function_call').name, 'fs_read');
    assert.equal(res2.message.toolCalls?.[0]?.name, 'desktop.act');
  } finally {
    globalThis.fetch = original;
  }
});
