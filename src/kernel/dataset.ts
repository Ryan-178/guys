import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Store } from './store.js';
import { now } from './util.js';

/**
 * 数据集构建：把「任务 → 对话/推理/工具调用/结论」还原成一条可训练样本。
 *
 * 三条底线：
 * 1. **默认不收集**。只有用户在设置里明确打开「参与改进」才会导出；
 * 2. 只导出模型侧内容与工具名，不导出密钥、附件正文、文件绝对路径；
 * 3. 导出的是本地 JSONL，何时上传、传给谁，由用户自己决定。
 */
export interface DatasetSample {
  id: string;
  taskId: string;
  title: string;
  goal: string;
  state: string;
  createdAt: number;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  reasoning: string[];
  tools: Array<{ name: string; args: unknown; verdict?: string }>;
  result?: string;
}

/**
 * 导出前的脱敏：训练样本里不能出现密钥、Token、密码和用户主目录绝对路径。
 * 这不是「尽量」——只要命中常见凭据形态就必须替换，宁可损失一点上下文。
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted-token]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted-token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-key]'],
  [/((?:api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*)\S+/gi, '$1[redacted]'],
  [/\/home\/[A-Za-z0-9._-]+/g, '~'],
  [/\/Users\/[A-Za-z0-9._-]+/g, '~'],
  [/[A-Za-z]:\\Users\\[^\\\s]+/g, '~'],
];

export function redactForDataset(text: string, max = 20000): string {
  let out = text;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out.length > max ? `${out.slice(0, max)}\n…（已截断）` : out;
}

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth-limit]';
  if (typeof value === 'string') return redactForDataset(value, 2000);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      out[k] = redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface DatasetStats {
  consent: boolean;
  tasks: number;
  samples: number;
  reasoning: number;
  toolCalls: number;
  lastExport?: string;
}

export function buildSamples(store: Store, limit = 500): DatasetSample[] {
  const samples: DatasetSample[] = [];

  for (const task of store.tasks.values()) {
    if (task.state !== 'done' && task.state !== 'failed') continue;
    // 只有「真的产生过模型输出」的任务才有训练价值
    const traces = store.traces.get(task.id) ?? [];
    const thinking = traces.filter((t) => t.kind === 'agent.thinking');
    const messages = traces.filter((t) => t.kind === 'agent.message');
    if (!thinking.length && !messages.length) continue;

    const reasoning: string[] = [];
    const toolCalls: DatasetSample['tools'] = [];
    for (const t of traces) {
      if (t.kind === 'agent.thinking' && t.title === '推理' && t.body.trim()) reasoning.push(redactForDataset(t.body));
      if (t.kind === 'tool.call') {
        toolCalls.push({
          name: t.title,
          args: redactValue(t.data?.args ?? null),
          verdict: t.data?.verdict ? redactForDataset(String(t.data.verdict), 2000) : undefined,
        });
      }
    }

    const convo: DatasetSample['messages'] = [{ role: 'user', content: redactForDataset(task.goal) }];
    for (const m of messages) {
      const content = m.body.trim();
      if (content) convo.push({ role: 'assistant', content: redactForDataset(content) });
    }

    samples.push({
      id: task.id,
      taskId: task.id,
      title: redactForDataset(task.title, 500),
      goal: redactForDataset(task.goal),
      state: task.state,
      createdAt: task.createdAt,
      messages: convo,
      reasoning,
      tools: toolCalls,
      result: redactForDataset(task.result?.digest ?? task.error ?? '', 10000),
    });
    if (samples.length >= limit) break;
  }

  return samples.sort((a, b) => b.createdAt - a.createdAt);
}

export function statsOf(store: Store, consent: boolean, lastExport?: string): DatasetStats {
  const samples = buildSamples(store);
  return {
    consent,
    tasks: samples.length,
    samples: samples.length,
    reasoning: samples.reduce((n, s) => n + s.reasoning.length, 0),
    toolCalls: samples.reduce((n, s) => n + s.tools.length, 0),
    lastExport,
  };
}

export function exportSamples(samples: DatasetSample[], dataDir: string): { path: string; count: number } {
  const dir = resolve(dataDir, 'dataset');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const file = resolve(dir, `guys-${stamp}.jsonl`);
  const body = samples.map((s) => JSON.stringify(s)).join('\n');
  writeFileSync(file, body ? `${body}\n` : '', 'utf8');
  return { path: file, count: samples.length };
}
