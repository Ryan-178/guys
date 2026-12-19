/**
 * 各家模型 API 对 function name 的字符集要求并不一致：
 *  - OpenAI Chat / Responses、Anthropic、DeepSeek 只接受 `[a-zA-Z0-9_-]+`
 *  - Guys 自己的工具名是 `fs.read`、`desktop.act` 这种带点的命名
 *
 * 序列化请求时把工具名映射成 provider 安全名（按本次 tools 列表做一一映射），
 * 解析响应时再映射回 Guys 的原始工具名，模型和执行层都无需感知这层转换。
 */
const MAX_LEN = 64;

export function safeToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  const base = cleaned || 'tool';
  return base.length > MAX_LEN ? base.slice(0, MAX_LEN) : base;
}

export class ProviderToolNames {
  private readonly forward = new Map<string, string>();
  private readonly backward = new Map<string, string>();

  constructor(names: Iterable<string> = []) {
    const used = new Set<string>();
    for (const original of names) {
      if (this.forward.has(original)) continue;
      const base = safeToolName(original).slice(0, MAX_LEN - 4);
      let safe = base;
      let n = 2;
      while (used.has(safe)) safe = `${base}_${n++}`;
      used.add(safe);
      this.forward.set(original, safe);
      this.backward.set(safe, original);
    }
  }

  /** Guys 工具名 → provider 安全名（未登记的历史工具名按同一规则现场清洗） */
  to(name: string): string {
    return this.forward.get(name) ?? safeToolName(name);
  }

  /** provider 返回的名字 → Guys 原始工具名 */
  from(name: string): string {
    return this.backward.get(name) ?? name;
  }
}
