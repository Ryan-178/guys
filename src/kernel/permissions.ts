import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ActionDescriptor } from '../types.js';

/**
 * 工具权限规则（对标 Claude Code 的 permissions.allow / ask / deny）。
 *
 * 规则写法：`ToolName` 或 `ToolName(内容)`，例如：
 *   shell.run(npm test)          命令前缀匹配
 *   fs.write(src/**)             工作区路径 glob
 *   web.fetch(https://docs.*)    URL 匹配
 * 匹配顺序全局一致：deny > ask > allow，最后才落到自主性档位（Policy）。
 *
 * 存储分两层：
 *   - 用户级：<dataDir>/settings.json 的 permissions
 *   - 项目级：<workspace>/.guys/settings.json 的 permissions
 * 两层是合并后一起判的：项目里写的 allow 不能覆盖用户写的 deny。
 */

export interface PermissionRules {
  allow: string[];
  ask: string[];
  deny: string[];
}

export type RuleBehavior = 'allow' | 'ask' | 'deny';
export type RuleScope = 'user' | 'project';

export interface PermissionEntry {
  behavior: RuleBehavior;
  rule: string;
  source: RuleScope;
}

export interface ParsedRule {
  tool: string;
  content?: string;
}

const BEHAVIORS: RuleBehavior[] = ['allow', 'ask', 'deny'];
const EMPTY: PermissionRules = { ask: [], allow: [], deny: [] };

function normalizeRules(input: unknown): PermissionRules {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const clean = (v: unknown): string[] =>
    Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, 500)
      : [];
  return { allow: clean(src.allow), ask: clean(src.ask), deny: clean(src.deny) };
}

function escapeRuleContent(content: string): string {
  return content.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function unescapeRuleContent(content: string): string {
  return content.replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\');
}

function findUnescaped(str: string, char: string, fromEnd = false): number {
  if (fromEnd) {
    for (let i = str.length - 1; i >= 0; i--) {
      if (str[i] !== char) continue;
      let slashes = 0;
      for (let j = i - 1; j >= 0 && str[j] === '\\'; j--) slashes += 1;
      if (slashes % 2 === 0) return i;
    }
  } else {
    for (let i = 0; i < str.length; i++) {
      if (str[i] !== char) continue;
      let slashes = 0;
      for (let j = i - 1; j >= 0 && str[j] === '\\'; j--) slashes += 1;
      if (slashes % 2 === 0) return i;
    }
  }
  return -1;
}

export function parsePermissionRule(rule: string): ParsedRule | null {
  const text = String(rule ?? '').trim();
  if (!text) return null;
  const open = findUnescaped(text, '(');
  if (open <= 0) return { tool: text };
  const close = findUnescaped(text, ')', true);
  if (close !== text.length - 1 || close <= open) return { tool: text };
  const tool = text.slice(0, open).trim();
  const raw = text.slice(open + 1, close);
  if (!tool) return null;
  if (!raw.trim() || raw.trim() === '*') return { tool };
  return { tool, content: unescapeRuleContent(raw) };
}

export function formatPermissionRule(tool: string, content?: string): string {
  const t = String(tool ?? '').trim();
  if (!t) return '';
  const c = content?.trim();
  return c ? `${t}(${escapeRuleContent(c)})` : t;
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args?.[key];
  if (typeof v === 'string') return v;
  if (v === undefined || v === null) return '';
  return JSON.stringify(v);
}

function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*' && pattern[i + 1] === '*') {
      out += '.*';
      i += 1;
      if (pattern[i + 1] === '/') i += 1;
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+?.()|{}[]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
}

function subjectsOf(action: ActionDescriptor): string[] {
  const args = action.args ?? {};
  switch (action.tool) {
    case 'shell.run':
      return [str(args, 'command')];
    case 'fs.read':
    case 'fs.write':
    case 'fs.edit':
      return [normalizePath(str(args, 'path'))];
    case 'fs.patch': {
      const patch = str(args, 'patch');
      const paths = [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) =>
        normalizePath(m[1]!.trim()),
      );
      return paths.length ? paths : [''];
    }
    case 'web.fetch':
      return [str(args, 'url')];
    case 'web.search':
      return [str(args, 'query')];
    case 'agent.delegate':
      return [str(args, 'prompt')];
    default: {
      const keys = Object.keys(args);
      return [keys.length ? `${action.tool} ${JSON.stringify(args)}` : ''];
    }
  }
}

function matchSubject(tool: string, pattern: string, subject: string): boolean {
  if (!subject) return false;
  if (tool === 'fs.read' || tool === 'fs.write' || tool === 'fs.edit' || tool === 'fs.patch') {
    const p = normalizePath(pattern);
    if (!/[*?]/.test(p)) {
      const s = normalizePath(subject);
      if (p.endsWith('/')) return s.startsWith(p);
      return s === p || s.startsWith(`${p}/`);
    }
    return globToRegExp(p).test(subject);
  }
  if (tool === 'shell.run' && pattern.trim().endsWith(' *')) {
    const prefix = pattern.trim().slice(0, -2).trim();
    if (subject === prefix || subject.startsWith(`${prefix} `) || subject.startsWith(`${prefix}\t`)) return true;
  }
  if (/[*?]/.test(pattern)) {
    const rx = new RegExp(
      `^${pattern
        .split('')
        .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : '\\^$+?.()|{}[]'.includes(ch) ? `\\${ch}` : ch))
        .join('')}$`,
    );
    return rx.test(subject);
  }
  if (tool === 'shell.run') {
    return subject === pattern || subject.startsWith(`${pattern} `) || subject.startsWith(`${pattern}\t`);
  }
  return subject === pattern || subject.startsWith(pattern);
}

/** 规则是否命中某个动作；allow 要求补丁涉及的所有路径都命中，deny/ask 任一命中即可 */
export function ruleMatchesAction(rule: ParsedRule, action: ActionDescriptor, behavior: RuleBehavior = 'ask'): boolean {
  if (!rule.tool) return false;
  if (rule.tool !== '*' && rule.tool !== action.tool) return false;
  if (!rule.content) return true;
  const subjects = subjectsOf(action);
  if (behavior === 'allow' && action.tool === 'fs.patch' && subjects.length > 1) {
    return subjects.every((s) => matchSubject(action.tool, rule.content!, s));
  }
  return subjects.some((s) => matchSubject(action.tool, rule.content!, s));
}

export function evaluatePermissionEntries(
  entries: PermissionEntry[],
  action: ActionDescriptor,
): { behavior: RuleBehavior; rule: string; source: RuleScope } | null {
  for (const behavior of ['deny', 'ask', 'allow'] as RuleBehavior[]) {
    for (const entry of entries) {
      if (entry.behavior !== behavior) continue;
      const parsed = parsePermissionRule(entry.rule);
      if (!parsed) continue;
      if (ruleMatchesAction(parsed, action, behavior)) {
        return { behavior, rule: entry.rule, source: entry.source };
      }
    }
  }
  return null;
}

export class PermissionStore {
  constructor(
    private readonly dataDir: string,
    /** 测试可覆盖项目规则文件名；默认 `.guys/settings.json` */
    private readonly projectRel = '.guys/settings.json',
  ) {}

  private userFile(): string {
    return resolve(this.dataDir, 'settings.json');
  }

  private projectFile(workspace: string): string {
    return resolve(workspace, this.projectRel);
  }

  private readPermissions(file: string): PermissionRules {
    if (!existsSync(file)) return { allow: [], ask: [], deny: [] };
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { permissions?: unknown };
      return normalizeRules(data?.permissions);
    } catch {
      return { allow: [], ask: [], deny: [] };
    }
  }

  private writePermissions(file: string, rules: PermissionRules): void {
    let data: Record<string, unknown> = {};
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
      } catch {
        data = {};
      }
    }
    data.permissions = normalizeRules(rules);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  userRules(): PermissionRules {
    return this.readPermissions(this.userFile());
  }

  projectRules(workspace?: string): PermissionRules {
    return workspace ? this.readPermissions(this.projectFile(workspace)) : { allow: [], ask: [], deny: [] };
  }

  merged(workspace?: string): PermissionRules {
    const user = this.userRules();
    const project = this.projectRules(workspace);
    return {
      allow: [...new Set([...user.allow, ...project.allow])],
      ask: [...new Set([...user.ask, ...project.ask])],
      deny: [...new Set([...user.deny, ...project.deny])],
    };
  }

  entries(workspace?: string): PermissionEntry[] {
    const out: PermissionEntry[] = [];
    const user = this.userRules();
    for (const behavior of BEHAVIORS) for (const rule of user[behavior]) out.push({ behavior, rule, source: 'user' });
    if (workspace) {
      const project = this.projectRules(workspace);
      for (const behavior of BEHAVIORS) for (const rule of project[behavior]) out.push({ behavior, rule, source: 'project' });
    }
    return out;
  }

  evaluate(action: ActionDescriptor): { behavior: RuleBehavior; rule: string; source: RuleScope } | null {
    return evaluatePermissionEntries(this.entries(action.workspace), action);
  }

  add(
    behavior: RuleBehavior,
    rule: string,
    opts: { scope?: RuleScope; workspace?: string } = {},
  ): { ok: boolean; rule?: string; error?: string } {
    if (!BEHAVIORS.includes(behavior)) return { ok: false, error: '规则类型只能是 allow / ask / deny' };
    const parsed = parsePermissionRule(rule);
    if (!parsed?.tool) return { ok: false, error: '规则不能为空' };
    const canonical = formatPermissionRule(parsed.tool, parsed.content);
    const scope = opts.scope === 'project' ? 'project' : 'user';
    if (scope === 'project' && !opts.workspace) return { ok: false, error: '项目级规则需要指定工作区' };
    const file = scope === 'project' ? this.projectFile(opts.workspace!) : this.userFile();
    const rules = this.readPermissions(file);
    if (!rules[behavior].includes(canonical)) rules[behavior].push(canonical);
    this.writePermissions(file, rules);
    return { ok: true, rule: canonical };
  }

  remove(behavior: RuleBehavior, rule: string, opts: { scope?: RuleScope; workspace?: string } = {}): boolean {
    if (!BEHAVIORS.includes(behavior)) return false;
    const parsed = parsePermissionRule(rule);
    if (!parsed?.tool) return false;
    const canonical = formatPermissionRule(parsed.tool, parsed.content);
    const scope = opts.scope === 'project' ? 'project' : 'user';
    const file = scope === 'project' ? this.projectFile(opts.workspace ?? '') : this.userFile();
    const rules = this.readPermissions(file);
    const next = rules[behavior].filter((r) => r !== canonical && r !== rule.trim());
    if (next.length === rules[behavior].length) return false;
    rules[behavior] = next;
    this.writePermissions(file, rules);
    return true;
  }
}

const TWO_WORD_PREFIX = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'git',
  'cargo',
  'go',
  'pip',
  'pip3',
  'python',
  'python3',
  'node',
  'deno',
  'tsx',
  'docker',
  'kubectl',
  'gh',
  'make',
  'dotnet',
  'mvn',
  'gradle',
]);

/** 从已批准的动作为「记住此选择」推导一条尽量克制的 allow 规则 */
export function deriveAllowRule(action: ActionDescriptor): string | null {
  const args = action.args ?? {};
  switch (action.tool) {
    case 'shell.run': {
      const cmd = str(args, 'command').trim();
      if (!cmd) return null;
      const tokens = cmd.split(/\s+/);
      const take = TWO_WORD_PREFIX.has(tokens[0]!) && tokens[1] && !tokens[1]!.startsWith('-') ? 2 : 1;
      const prefix = tokens.slice(0, take).join(' ');
      return formatPermissionRule('shell.run', `${prefix} *`);
    }
    case 'fs.read':
    case 'fs.write':
    case 'fs.edit': {
      const path = str(args, 'path').trim();
      return path ? formatPermissionRule(action.tool, normalizePath(path)) : null;
    }
    case 'web.fetch': {
      const url = str(args, 'url').trim();
      return url ? formatPermissionRule('web.fetch', url) : null;
    }
    case 'plan.exit':
    case 'ask.user':
    case 'plan.enter':
      return null;
    default:
      return formatPermissionRule(action.tool);
  }
}
