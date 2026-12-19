/**
 * 内置 slash 命令（对标 Claude Code 的 /plan /compact /context /init /memory /rewind /permissions /help）。
 * 与 `.guys/commands/*.md` 自定义命令不同：内置命令由 Orchestrator 直接执行，不发给模型，
 * 不消耗 token，也不会被同名自定义命令覆盖。
 */
export interface BuiltinCommandSpec {
  name: string;
  description: string;
  argumentHint?: string;
}

export const BUILTIN_COMMANDS: BuiltinCommandSpec[] = [
  { name: 'plan', description: '先只读探索并产出实施计划，经你批准后再动手', argumentHint: '<目标>' },
  { name: 'compact', description: '把当前会话前文压成滚动摘要，释放上下文', argumentHint: '[补充要求]' },
  { name: 'context', description: '查看当前上下文窗口、占用与摘要状态' },
  { name: 'init', description: '分析工作区并生成/更新项目约定 GUYS.md' },
  { name: 'memory', description: '查看记忆文件，或写入项目/用户记忆', argumentHint: '[内容 | --user 内容]' },
  { name: 'rewind', description: '回退工作区与对话到之前某一轮（0=开始前）', argumentHint: '[轮次]' },
  { name: 'permissions', description: '查看或增删工具权限规则', argumentHint: '[allow|ask|deny|remove <规则>]' },
  { name: 'help', description: '列出全部内置命令与自定义命令' },
];

export const BUILTIN_COMMAND_NAMES = new Set(BUILTIN_COMMANDS.map((c) => c.name));

export function parseBuiltinCommand(text: string): { name: string; args: string } | null {
  const m = String(text ?? '').trim().match(/^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  if (!BUILTIN_COMMAND_NAMES.has(name)) return null;
  return { name, args: (m[2] ?? '').trim() };
}

export function builtinHelpText(custom: Array<{ name: string; description?: string; argumentHint?: string }> = []): string {
  const lines = ['## 内置命令', ''];
  for (const cmd of BUILTIN_COMMANDS) {
    lines.push(`- \`/${cmd.name}${cmd.argumentHint ? ` ${cmd.argumentHint}` : ''}\` — ${cmd.description}`);
  }
  if (custom.length) {
    lines.push('', '## 自定义命令（.guys/commands）', '');
    for (const cmd of custom) {
      lines.push(`- \`/${cmd.name}${cmd.argumentHint ? ` ${cmd.argumentHint}` : ''}\` — ${cmd.description || '（无描述）'}`);
    }
  }
  lines.push(
    '',
    '## 小技巧',
    '- 输入框里打 `/` 会弹出命令面板，↑↓ 选择、Tab/Enter 补全。',
    '- 复杂任务先 `/plan 目标`：模型只读探索并提交计划，你批准后才会动手。',
    '- 会话太长时 `/compact`：把前文压成滚动摘要，后续只带摘要与新对话。',
    '- 权限规则：`/permissions allow shell.run(npm test *)` 之后同类命令不再询问。',
  );
  return lines.join('\n');
}
