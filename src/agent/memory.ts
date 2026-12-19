import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GuysConfig, ModelProvider, Task, ToolSchema } from '../types.js';
import { id, now, safeJson } from '../kernel/util.js';
import { Embedder, cosine, localEmbed } from './embedding.js';

export interface MemoryFact {
  id: string;
  text: string;
  tags: string[];
  /** 从哪个任务学到的，便于回溯 */
  taskId?: string;
  createdAt: number;
  lastUsedAt?: number;
  hits: number;
  /** 本地向量（永远存在）：离线、可复现，检索的兜底 */
  vec?: number[];
  /** 本地向量版本，换维度时自愈 */
  vecModel?: string;
  /** 远程语义向量：只有配了 embedding 才有，带模型名，防止混维度 */
  svec?: { model: string; vec: number[] };
}

interface MemoryFile {
  version: 2;
  facts: MemoryFact[];
}

const EMIT_FACTS: ToolSchema = {
  name: 'emit_facts',
  description: '把这次协作里值得长期记住的事实写出来。没有就返回空数组。',
  parameters: {
    type: 'object',
    properties: {
      facts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '一句独立成立的事实，不超过 80 字' },
            tags: { type: 'array', items: { type: 'string' }, description: '1~3 个标签，例如 repo、偏好、环境' },
          },
          required: ['text'],
        },
        description: '最多 3 条；宁缺毋滥',
      },
    },
    required: ['facts'],
  },
};

/**
 * 长期记忆：越用越聪明的那部分。
 *
 * 设计取舍：
 * - 事实是**一条一句**的结构化记录，不是把整段对话塞进去；
 * - 检索是**向量 + 关键词的混合**：每条事实都带本地向量（离线可用），
 *   配了 OpenAI / Gemini 的 embedding 时再升级成真语义向量；两者不混用，避免维度打架；
 * - 排序始终保留关键词与时间衰减：向量负责「意思像」，关键词负责「确实是这个词」，
 *   只有向量会把「不要用 npm」和「用 npm 安装」判成同一件事；
 * - 自动抽取宁缺毋滥，模型不可用时不抽取，绝不把任务标题当「记忆」灌进去。
 */
export class Memory {
  private readonly dir: string;
  private readonly file: string;
  private readonly legacyFile: string;
  private facts: MemoryFact[] = [];

  constructor(
    dataDir: string,
    private readonly embedder?: Embedder,
  ) {
    this.dir = resolve(dataDir, 'memory');
    this.file = resolve(this.dir, 'facts.json');
    this.legacyFile = resolve(dataDir, 'MEMORY.md');
    mkdirSync(this.dir, { recursive: true });
    this.load();
  }

  /** 向量层现状，给 UI / 状态接口看 */
  vectorStatus(): { local: number; semantic: number; provider: string } {
    const label = this.embedder?.label ?? 'local';
    return {
      local: this.facts.filter((f) => f.vec?.length).length,
      semantic: this.facts.filter((f) => f.svec?.model === label).length,
      provider: this.embedder?.available ? label : `local:${this.facts.length ? 'hash' : 'empty'}`,
    };
  }

  /** 兼容旧接口：Router 只要字符串 */
  all(): string[] {
    return this.facts.slice(0, 80).map((f) => f.text);
  }

  list(): MemoryFact[] {
    return [...this.facts].sort((a, b) => b.createdAt - a.createdAt);
  }

  add(text: string, opts: { tags?: string[]; taskId?: string } = {}): MemoryFact | undefined {
    const clean = normalizeFact(text);
    if (!clean) return undefined;

    const key = factKey(clean);
    const existing = this.facts.find((f) => factKey(f.text) === key) ?? this.facts.find((f) => sameFact(f.text, clean));
    if (existing) {
      // 抽取器可能换个说法把同一件事再说一遍：合并而不是新增一条近似重复
      if (clean.length > existing.text.length) existing.text = clean;
      existing.tags = [...new Set([...existing.tags, ...(opts.tags ?? [])])].slice(0, 3);
      if (opts.taskId && !existing.taskId) existing.taskId = opts.taskId;
      this.flush();
      return existing;
    }

    const fact: MemoryFact = {
      id: id('mem'),
      text: clean,
      tags: (opts.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 3),
      taskId: opts.taskId,
      createdAt: now(),
      hits: 0,
      vec: localEmbed(`${clean} ${(opts.tags ?? []).join(' ')}`),
      vecModel: `local:${localEmbed('x').length}`,
    };
    this.facts.push(fact);
    // 上限防止无限膨胀：超出后丢最久没被用到的
    if (this.facts.length > 400) {
      this.facts.sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt));
      this.facts = this.facts.slice(0, 400);
    }
    this.flush();
    return fact;
  }

  forget(keyword: string): number {
    const key = keyword.trim();
    if (!key) return 0;
    const before = this.facts.length;
    this.facts = this.facts.filter((f) => !f.text.includes(key) && !f.id.includes(key));
    this.flush();
    return before - this.facts.length;
  }

  /** 检索：关键词 + 本地向量 + 时间衰减 + 命中次数 */
  recall(query: string, limit = 6): MemoryFact[] {
    if (!this.facts.length) return [];
    limit = Math.max(1, Math.min(20, Math.round(limit) || 6));
    const tokens = tokenize(query);
    if (!tokens.length) return this.list().slice(0, limit);
    const qvec = localEmbed(query);

    const picked = this.rank(tokens, limit, (fact) => ({ vec: fact.vec ?? localEmbed(fact.text), semantic: false }), { local: qvec });
    this.touch(picked.map((p) => p.fact));
    return picked.map((p) => p.fact);
  }

  /**
   * 语义检索：有远程 embedding 就升级成真向量，失败原样退回本地。
   * Router 可以 await 它；没有配 Key 时行为和 recall 一致，不会更慢。
   */
  async recallSemantic(query: string, limit = 6): Promise<MemoryFact[]> {
    if (!this.embedder?.available || !this.facts.length) return this.recall(query, limit);
    const label = this.embedder.label;
    const tokens = tokenize(query);
    if (!tokens.length) return this.list().slice(0, limit);

    limit = Math.max(1, Math.min(20, Math.round(limit) || 6));
    try {
      const missing = this.facts.filter((f) => f.svec?.model !== label).slice(0, 96);
      if (missing.length) {
        const vectors = await this.embedder.embed(missing.map((f) => `${f.text} ${f.tags.join(' ')}`));
        missing.forEach((fact, i) => {
          const vec = vectors[i];
          if (vec?.length) fact.svec = { model: label, vec };
        });
        this.flush();
      }
      const [qvec] = await this.embedder.embed([query], 'query');
      if (!qvec?.length) return this.recall(query, limit);

      const picked = this.rank(
        tokens,
        limit,
        (fact) =>
          fact.svec?.model === label
            ? { vec: fact.svec.vec, semantic: true }
            : { vec: fact.vec ?? localEmbed(fact.text), semantic: false },
        { local: localEmbed(query), remote: qvec },
      );
      this.touch(picked.map((p) => p.fact));
      return picked.map((p) => p.fact);
    } catch {
      // 远程挂了不能把记忆检索一起拖死
      return this.recall(query, limit);
    }
  }

  private rank(
    tokens: string[],
    limit: number,
    vectorOf: (fact: MemoryFact) => { vec: number[]; semantic: boolean },
    queryVec: { local: number[]; remote?: number[] },
  ): Array<{ fact: MemoryFact; score: number }> {
    // 英文/数字词（pnpm、docker、issue）比中文二元组更有辨识度：
    // 「命令」这种通用词命中一次不能算相关，否则「装依赖」会命中「命令行」。
    const weightOf = (t: string) => (/^[a-z0-9_]+$/.test(t) ? 3 : 1);
    const totalWeight = tokens.reduce((sum, t) => sum + weightOf(t), 0);

    const scored = this.facts.map((fact) => {
      const factTokens = new Set(tokenize(`${fact.text} ${fact.tags.join(' ')}`));
      let overlap = 0;
      for (const t of tokens) if (factTokens.has(t)) overlap += weightOf(t);
      const keyword = overlap / Math.max(1, totalWeight);
      const vector = vectorOf(fact);
      // 远程向量和本地向量维度不同，不能混算：每条事实用它自己那一套的查询向量
      const q = vector.semantic ? queryVec.remote : queryVec.local;
      const sim = q ? Math.max(0, cosine(q, vector.vec)) : 0;
      const semantic = vector.semantic;
      const days = Math.max(0, (now() - (fact.lastUsedAt ?? fact.createdAt)) / 86_400_000);
      const recency = 1 / (1 + days / 30);
      const usage = Math.min(fact.hits, 5) * 0.04;
      // 语义模式下向量更可信；本地哈希向量只作为补充
      // 本地哈希向量会给出「长得像」的假相似（中文二元组哈希碰撞），
      // 所以它的权重压得比关键词低；真语义向量才敢给高权重。
      const score = semantic
        ? keyword * 1.2 + sim * 1.8 + recency * 0.3 + usage
        : keyword * 1.6 + sim * 0.8 + recency * 0.3 + usage;
      return { fact, score, sim, keyword, semantic };
    });

    const threshold = 0.55;
    return scored
      .filter((s) => s.score >= threshold && (s.keyword >= 0.15 || s.sim > (s.semantic ? 0.25 : 0.3)))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  private touch(picked: MemoryFact[]): void {
    if (!picked.length) return;
    const at = now();
    for (const fact of picked) {
      fact.lastUsedAt = at;
      fact.hits += 1;
    }
    this.flush();
  }

  /**
   * 任务结束后自动抽取。只有真模型才做 —— mock 时静默跳过，
   * 避免「假记忆」污染后续规划。
   */
  async extract(provider: ModelProvider, task: Task, config: GuysConfig): Promise<MemoryFact[]> {
    if (provider.name === 'mock') return [];
    const digest = task.result?.digest ?? task.error ?? '';
    if (!digest && !task.title) return [];

    try {
      const res = await provider.chat({
        messages: [
          {
            role: 'system',
            content: [
              '你负责从一次任务协作里提炼「下次还用得上」的长期事实。',
              '',
              '## 值得记的',
              '- 用户稳定的偏好与约束（技术栈、风格、不要做什么）；',
              '- 项目/仓库的固定事实（路径、分支、构建命令、部署方式）；',
              '- 踩过的坑与结论（某个报错的原因、某个接口的限制）。',
              '',
              '## 不要记的',
              '- 这次任务的具体过程、临时文件、一次性指令；',
              '- 从对话里推不出来的猜测；',
              '- 任何密钥、口令、个人信息。',
              '',
              '没有值得记的就返回空数组。最多 3 条，每条都要能独立看懂。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: [
              `任务标题：${task.title}`,
              `任务目标：${task.goal}`,
              `结论：${digest.slice(0, 1500)}`,
              `标签：${task.tags.join(', ') || '（无）'}`,
              `自主性：${config.autonomy}`,
            ].join('\n'),
          },
        ],
        tools: [EMIT_FACTS],
        temperature: 0.2,
        maxTokens: 600,
      });

      const call = res.message.toolCalls?.[0];
      if (!call) return [];
      const parsed = safeJson<{ facts?: Array<{ text?: string; tags?: string[] }> }>(call.arguments, {});
      const stored: MemoryFact[] = [];
      for (const item of (parsed.facts ?? []).slice(0, 3)) {
        const fact = this.add(item.text ?? '', { tags: item.tags, taskId: task.id });
        if (fact) stored.push(fact);
      }
      return stored;
    } catch {
      // 抽取失败不影响任务结果，也不写脏数据
      return [];
    }
  }

  private load(): void {
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as MemoryFile;
        this.facts = (parsed.facts ?? [])
          .filter((f) => f && typeof f.text === 'string')
          .map((f) => ({ ...f, tags: Array.isArray(f.tags) ? f.tags.map(String).slice(0, 3) : [] }));
        // 旧库没有向量：补齐本地向量，下一次检索就能用
        let patched = false;
        for (const fact of this.facts) {
          if (!fact.vec?.length) {
            fact.vec = localEmbed(`${fact.text} ${fact.tags.join(' ')}`);
            fact.vecModel = `local:${fact.vec.length}`;
            patched = true;
          }
        }
        if (patched) this.flush();
        return;
      } catch {
        // 文件坏了就当作空库，但先备份，别直接覆盖用户的记忆
        const backup = `${this.file}.broken-${now()}`;
        try {
          writeFileSync(backup, readFileSync(this.file));
        } catch {
          /* 备份失败也不阻塞启动 */
        }
      }
    }
    this.migrateLegacy();
  }

  /** 旧的 MEMORY.md 一行一条，迁进来后继续保留原文件 */
  private migrateLegacy(): void {
    if (!existsSync(this.legacyFile)) return;
    const lines = readFileSync(this.legacyFile, 'utf8')
      .split('\n')
      .map((l) => l.replace(/^[-*]\s*/, '').trim())
      .filter((l) => l && !l.startsWith('#'));
    for (const line of lines) this.add(line, { tags: ['legacy'] });
  }

  private flush(): void {
    const payload: MemoryFile = { version: 2, facts: this.facts };
    // 记忆是用户资产：临时文件 + rename，进程被杀也不会留下半个 JSON
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* 某些文件系统不支持 chmod，不影响使用 */
    }
    // 人可读的那份继续维护，方便直接看
    writeFileSync(
      this.legacyFile,
      `# Guys 长期记忆\n\n> 结构化数据在 memory/facts.json；这份是方便直接阅读的副本。\n\n${this.facts
        .map((f) => `- ${f.text}`)
        .join('\n')}\n`,
      'utf8',
    );
  }
}

/** 只用于「是不是同一句」：忽略空白与标点，不动真正的内容 */
function factKey(text: string): string {
  return normalizeFact(text).toLowerCase().replace(/[\s，。；：、,.!?！？;:'"“”‘’()（）\[\]【】-]+/g, '');
}

function sameFact(a: string, b: string): boolean {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (!ta.size || !tb.size) return false;
  let overlap = 0;
  for (const t of ta) if (tb.has(t)) overlap += 1;
  const union = ta.size + tb.size - overlap;
  return union > 0 && overlap / union >= 0.82;
}

function normalizeFact(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/^[-*·\d.]+\s*/, '')
    .replace(/^(记住|注意)[:：]?\s*/, '')
    .trim()
    .slice(0, 200);
}

/**
 * 极简分词：英文按词、中文按二元组。
 * 没有引第三方分词器 —— 记忆条目短，二元组足以命中。
 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  for (const word of lower.match(/[a-z0-9_]+/g) ?? []) {
    if (word.length >= 2) tokens.add(word);
  }

  const cjk = lower.replace(/[^\u4e00-\u9fa5]+/g, ' ');
  for (const run of cjk.split(/\s+/)) {
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    if (run.length === 1) tokens.add(run);
  }

  return [...tokens];
}
