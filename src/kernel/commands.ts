import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * 自定义 slash 命令（对标 Claude Code 的 `.claude/commands`）。
 *
 * 一个 `.md` 文件就是一条命令，文件名即命令名：
 *   `.guys/commands/review.md`  →  `/review`
 *
 * 可选 frontmatter：
 *   ---
 *   description: 代码审查
 *   argument-hint: <文件路径>
 *   ---
 *
 * 正文里 `$ARGUMENTS` 会被替换成 `/review` 后面的全部文本，
 * 没有占位符时把参数追加到末尾——两种写法都对，不用逼人背语法。
 */
export interface SlashCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  /** 来自哪一层，用于展示与排错 */
  source: string;
}

const MAX_BODY = 16 * 1024;

function parse(text: string): { meta: Record<string, string>; body: string } {
  if (!text.startsWith('---')) return { meta: {}, body: text };
  const end = text.indexOf('\n---', 3);
  if (end === -1) return { meta: {}, body: text };
  const head = text.slice(3, end);
  const body = text.slice(text.indexOf('\n', end + 1) + 1);
  const meta: Record<string, string> = {};
  for (const line of head.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_-]+)\s*:\s*(.*)$/);
    if (m) meta[m[1]!.toLowerCase()] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body };
}

function readDir(dir: string, source: string): SlashCommand[] {
  if (!existsSync(dir)) return [];
  const out: SlashCommand[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const name = entry.name.slice(0, -3).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    if (!name) continue;
    try {
      const raw = readFileSync(join(dir, entry.name), 'utf8');
      const { meta, body } = parse(raw);
      out.push({
        name,
        description: (meta.description ?? body.split('\n')[0] ?? '').trim().slice(0, 120) || name,
        ...(meta['argument-hint'] ? { argumentHint: meta['argument-hint'] } : {}),
        body: body.slice(0, MAX_BODY).trim(),
        source,
      });
    } catch {
      // 单个文件坏了不该让整批命令消失
    }
  }
  return out;
}

export interface CommandSources {
  dataDir: string;
  /** 仓库根：让项目自己的命令跟着仓库走 */
  repoRoots?: string[];
}

export function loadCommands(sources: CommandSources): SlashCommand[] {
  const dirs: Array<[string, string]> = [
    [resolve(sources.dataDir, 'commands'), 'data'],
    [join(homedir(), '.guys', 'commands'), 'user'],
  ];
  for (const root of sources.repoRoots ?? []) dirs.push([join(root, '.guys', 'commands'), 'repo']);
  // 后面的覆盖前面的：项目自己的命令优先级最高
  const byName = new Map<string, SlashCommand>();
  for (const [dir, tag] of dirs) for (const cmd of readDir(dir, tag)) byName.set(cmd.name, cmd);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export interface ExpandedPrompt {
  /** 展开后的文本；没命中命令就返回原文 */
  text: string;
  command?: SlashCommand;
  args: string;
}

export function expandSlash(text: string, commands: SlashCommand[]): ExpandedPrompt {
  const trimmed = text.trim();
  const match = trimmed.match(/^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return { text, args: '' };
  const name = match[1]!.toLowerCase();
  const args = (match[2] ?? '').trim();
  const cmd = commands.find((c) => c.name === name);
  // 没这条命令就当普通文本发出去，别让"以 / 开头的路径"变成意外
  if (!cmd) return { text, args };
  const body = cmd.body.includes('$ARGUMENTS')
    ? cmd.body.replace(/\$ARGUMENTS/g, args)
    : args
      ? `${cmd.body}\n\n${args}`
      : cmd.body;
  return { text: body, command: cmd, args };
}
