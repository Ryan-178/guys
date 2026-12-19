import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

/**
 * 命令策略（execpolicy）—— 借鉴 Codex 的 execpolicy：用「前缀规则」决定一条 shell 命令能不能跑。
 *
 * 为什么 Policy 之外还要这一层：Policy 看的是风险档位（medium → 自主模式下放行），
 * 但团队总有一些「不管什么模式都不许在这台机器上跑」的命令（`npm publish`、`terraform destroy`、
 * `git push origin main`……）。把它写进提示词会被模型忘掉；写成前缀规则是确定性的。
 *
 * 规则粒度是「命令 + 前几个参数」：
 *   { "prefix": ["npm", "publish"], "decision": "forbid", "justification": "发布走 CI" }
 *   { "prefix": ["pytest"], "decision": "allow" }            ← 明确放行，免去风险累计打扰
 *
 * 匹配方式：
 * - 一条命令按 `;` `&&` `||` `|` `&` 换行 切成若干段（引号内的不算分隔符），每段**分别**匹配——
 *   否则 `echo hi && rm -rf xxx` 会因为前缀是 echo 而漏网；
 * - 段首的 `FOO=bar` 环境变量赋值会跳过；第一个词取 basename（`/bin/rm` 与 `rm` 等价）；
 * - 命中多条时：**更长的前缀更具体**，长度相同则 forbid 赢（deny 优先）；
 * - `bash -c "…"` / `sh -c "…"` 这类嵌套命令递归展开，再匹配。
 */

export type ExecDecision = 'allow' | 'forbid';

export interface ExecRule {
  prefix: string[];
  decision: ExecDecision;
  justification?: string;
}

export interface ExecVerdict {
  decision: ExecDecision | 'none';
  matched?: string[];
  justification?: string;
}

interface PolicyFile {
  rules?: ExecRule[];
}

/** 把一行命令切成若干「简单命令」的词数组 */
export function tokenizeCommand(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: '"' | "'" | '' = '';
  const pushToken = () => {
    if (inToken) {
      tokens.push(cur);
      cur = '';
      inToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1;
        cur += command[i];
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += 1;
      cur += command[i];
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      pushToken();
      continue;
    }
    // 分隔符：; | & 换行（&& || 会被拆成两个空段，无所谓）
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      pushSegment();
      continue;
    }
    cur += ch;
    inToken = true;
  }
  pushSegment();

  // 去掉段首的 FOO=bar 赋值，并对嵌套 shell 展开
  const out: string[][] = [];
  const visit = (tokens: string[], depth: number) => {
    let start = 0;
    while (start < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start]!)) start += 1;
    const head = tokens.slice(start);
    if (!head.length) return;
    out.push(head);

    // bash/sh/zsh -c "…"：里面的字也算命令
    const shell = basename(head[0]!);
    if (depth < 3 && /^(ba|z|da|k)?sh$/.test(shell)) {
      const cIdx = head.indexOf('-c');
      if (cIdx >= 0 && head[cIdx + 1]) {
        for (const nested of tokenizeCommand(head[cIdx + 1]!)) visit(nested, depth + 1);
      }
    }
  };
  for (const seg of segments) visit(seg, 0);
  return out;
}

function normalizeToken(tok: string, index: number): string {
  return index === 0 ? basename(tok) : tok;
}

/**
 * 纯函数版：给一组规则和一条命令，得出裁决（单测和 ExecPolicyStore 共用）。
 * 多段命令里只要有一段命中 forbid 就整条拒绝（不能因为前面某段被 allow 就放行后面的越界段）；
 * 同一优先取更长的前缀（更具体）。
 */
export function evaluateCommand(command: string, rules: ExecRule[]): ExecVerdict {
  if (!rules.length) return { decision: 'none' };
  let bestForbid: { rule: ExecRule; len: number } | undefined;
  let bestAllow: { rule: ExecRule; len: number } | undefined;

  for (const tokens of tokenizeCommand(command)) {
    for (const rule of rules) {
      if (!rule.prefix.length || rule.prefix.length > tokens.length) continue;
      let ok = true;
      for (let i = 0; i < rule.prefix.length; i += 1) {
        if (normalizeToken(tokens[i]!, i) !== rule.prefix[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const len = rule.prefix.length;
      const slot = rule.decision === 'forbid' ? 'forbid' : 'allow';
      const cur = slot === 'forbid' ? bestForbid : bestAllow;
      if (!cur || len > cur.len) {
        if (slot === 'forbid') bestForbid = { rule, len };
        else bestAllow = { rule, len };
      }
    }
  }

  const best = bestForbid ?? bestAllow;
  if (!best) return { decision: 'none' };
  return { decision: best.rule.decision, matched: best.rule.prefix, justification: best.rule.justification };
}

export class ExecPolicyStore {
  readonly path: string;
  private list: ExecRule[] = [];

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.path = resolve(dataDir, 'execpolicy.json');
    this.reload();
  }

  reload(): ExecRule[] {
    this.list = [];
    if (!existsSync(this.path)) return this.list;
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as PolicyFile;
      if (Array.isArray(parsed.rules)) this.list = sanitizeRules(parsed.rules);
    } catch {
      // 文件坏了：当作没有规则，不让启动失败（并在保存时覆盖修好）
    }
    return this.list;
  }

  rules(): ExecRule[] {
    return this.list;
  }

  snapshot(): { rules: ExecRule[]; path: string } {
    return { rules: this.list, path: this.path };
  }

  save(rules: ExecRule[]): ExecRule[] {
    this.list = sanitizeRules(rules);
    writeFileSync(this.path, `${JSON.stringify({ rules: this.list }, null, 2)}\n`, 'utf8');
    return this.list;
  }

  evaluate(command: string): ExecVerdict {
    return evaluateCommand(command, this.list);
  }
}

/** 只接受形状正确的规则：prefix 是非空字符串数组，decision 只能是 allow / forbid */
export function sanitizeRules(raw: unknown): ExecRule[] {
  if (!Array.isArray(raw)) return [];
  const out: ExecRule[] = [];
  for (const entry of raw.slice(0, 500)) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const prefix = Array.isArray(r.prefix) ? r.prefix.filter((t): t is string => typeof t === 'string' && t.length > 0) : [];
    if (!prefix.length) continue;
    const decision = r.decision === 'allow' ? 'allow' : r.decision === 'forbid' ? 'forbid' : null;
    if (!decision) continue;
    out.push({
      prefix: prefix.slice(0, 8),
      decision,
      justification: typeof r.justification === 'string' ? r.justification.slice(0, 200) : undefined,
    });
  }
  return out;
}