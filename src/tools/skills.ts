import type { SkillStore } from '../kernel/skills.js';
import type { Tool } from '../types.js';

/**
 * skill.* —— 技能的渐进披露入口。
 *
 * 系统提示里只列「名字 + 什么时候用」，模型真要动手时才 skill.read 拉全文。
 * 这一步不是为了省字，是为了让技能数量增长时上下文不跟着涨。
 */
export function createSkillTools(store: () => SkillStore | undefined): Tool[] {
  const listTool: Tool = {
    risk: 'low',
    schema: {
      name: 'skill.list',
      description: '列出已安装的技能（名字、用途、是否启用）。不确定有没有现成做法时先看这里。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '按关键词过滤（名字或用途里包含）' },
        },
      },
    },
    async run(args) {
      const s = store();
      if (!s) return { ok: false, output: '技能库未初始化' };
      const keyword = String(args.keyword ?? '').trim().toLowerCase();
      const all = s.list();
      const hits = keyword
        ? all.filter((k) => `${k.name} ${k.slug} ${k.description}`.toLowerCase().includes(keyword))
        : all;
      if (!hits.length) return { ok: true, output: keyword ? `没有匹配「${keyword}」的技能` : '还没有安装任何技能', data: { total: 0 } };
      const lines = hits.map(
        (k) => `- ${k.name}（${k.slug}）${k.enabled ? '' : ' [已停用]'}\n  ${k.description || '（无说明）'}`,
      );
      return {
        ok: true,
        output: `${hits.length} 个技能：\n${lines.join('\n')}`,
        data: { total: hits.length, skills: hits.map((k) => k.slug) },
      };
    },
  };

  const readTool: Tool = {
    risk: 'low',
    schema: {
      name: 'skill.read',
      description:
        '读取某个技能的完整说明（SKILL.md）。要按技能里的做法执行时先读它，不要凭名字猜流程。' +
        '技能目录里可能还有附带文件（脚本、模板），返回值里的 files 就是清单。',
      parameters: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: '技能 slug（skill.list 里有）' },
          file: { type: 'string', description: '要读的附带文件（相对技能目录），不传读 SKILL.md' },
        },
        required: ['slug'],
      },
    },
    async run(args) {
      const s = store();
      if (!s) return { ok: false, output: '技能库未初始化' };
      const slug = String(args.slug ?? '').trim();
      const content = s.get(slug);
      if (!content) return { ok: false, output: `没有这个技能：${slug}` };
      if (!content.meta.enabled) return { ok: false, output: `技能 ${slug} 已停用，先让用户启用` };
      const file = String(args.file ?? '').trim();
      if (file) {
        // 附带文件不进上下文：它们是给人执行用的（脚本、模板），模型要的是流程，不是把脚本念一遍
        return {
          ok: false,
          output: `只读 SKILL.md。这个技能的附带文件有：${content.files.join('、') || '无'}；需要执行什么就在流程里说明。`,
        };
      }
      const body = content.body;
      return {
        ok: true,
        output: body,
        data: { slug, name: content.meta.name, files: content.files, chars: body.length },
      };
    },
  };

  const installTool: Tool = {
    risk: 'medium',
    schema: {
      name: 'skill.install',
      description:
        '安装一个技能：给 dir（本地目录，含 SKILL.md）或 text（markdown 正文，可带 --- frontmatter 写 name/description）。' +
        '只有在用户明确要求「装这个技能」时才用；顺手装技能属于越界。',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: '本地技能目录（绝对路径）' },
          text: { type: 'string', description: '直接给出 SKILL.md 内容' },
          name: { type: 'string', description: '技能名（text 方式建议给）' },
        },
      },
    },
    async run(args, ctx) {
      const s = store();
      if (!s) return { ok: false, output: '技能库未初始化' };
      const dir = String(args.dir ?? '').trim();
      const text = String(args.text ?? '');
      if (!dir && !text) return { ok: false, output: '需要 dir 或 text' };
      try {
        const meta = s.install({ dir: dir || undefined, text: text || undefined, slug: String(args.name ?? '') || undefined });
        ctx.report(`装了技能 ${meta.name}`);
        return { ok: true, output: `已安装技能「${meta.name}」（${meta.slug}，${meta.files} 个文件）`, data: { slug: meta.slug } };
      } catch (err) {
        return { ok: false, output: `安装失败：${(err as Error).message}` };
      }
    },
  };

  return [listTool, readTool, installTool];
}