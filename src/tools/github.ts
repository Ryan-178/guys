import type { Tool } from '../types.js';
import { argString } from './registry.js';

const API = 'https://api.github.com';

function token(): string {
  const t = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '';
  return t.trim();
}

function repo(): { owner: string; name: string } | null {
  const slug = process.env.GITHUB_REPO ?? '';
  const [owner, name] = slug.split('/');
  if (!owner || !name) return null;
  return { owner, name };
}

async function gh(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
      authorization: `Bearer ${token()}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${json.message ?? text.slice(0, 200)}`);
  return json;
}

export const githubPrTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'github.pr',
    description: '在 GITHUB_REPO 指向的仓库里创建 Pull Request。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        head: { type: 'string', description: '源分支' },
        base: { type: 'string', description: '目标分支，默认 main' },
        draft: { type: 'boolean' },
      },
      required: ['title', 'head'],
    },
  },
  async run(args) {
    if (!token()) return { ok: false, output: '未配置 GITHUB_TOKEN，无法创建 PR。' };
    const target = repo();
    if (!target) return { ok: false, output: '未配置 GITHUB_REPO（形如 owner/repo），无法创建 PR。' };

    const payload = {
      title: argString(args, 'title'),
      body: argString(args, 'body'),
      head: argString(args, 'head'),
      base: argString(args, 'base', 'main'),
      draft: args.draft === true,
    };

    try {
      const pr = await gh(`/repos/${target.owner}/${target.name}/pulls`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      return {
        ok: true,
        output: `已创建 PR #${pr.number}：${pr.html_url}`,
        data: { number: pr.number, url: pr.html_url },
      };
    } catch (e) {
      return { ok: false, output: (e as Error).message };
    }
  },
};

export const githubIssueTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'github.issue',
    description: '在 GITHUB_REPO 里创建 issue。',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, body: { type: 'string' } },
      required: ['title'],
    },
  },
  async run(args) {
    if (!token()) return { ok: false, output: '未配置 GITHUB_TOKEN。' };
    const target = repo();
    if (!target) return { ok: false, output: '未配置 GITHUB_REPO。' };
    try {
      const issue = await gh(`/repos/${target.owner}/${target.name}/issues`, {
        method: 'POST',
        body: JSON.stringify({ title: argString(args, 'title'), body: argString(args, 'body') }),
      });
      return { ok: true, output: `已创建 issue #${issue.number}：${issue.html_url}`, data: { url: issue.html_url } };
    } catch (e) {
      return { ok: false, output: (e as Error).message };
    }
  },
};

export const githubCommentTool: Tool = {
  risk: 'medium',
  schema: {
    name: 'github.comment',
    description: '在 GITHUB_REPO 的某个 issue / PR 下发表评论。',
    parameters: {
      type: 'object',
      properties: { number: { type: 'number' }, body: { type: 'string' } },
      required: ['number', 'body'],
    },
  },
  async run(args) {
    if (!token()) return { ok: false, output: '未配置 GITHUB_TOKEN。' };
    const target = repo();
    if (!target) return { ok: false, output: '未配置 GITHUB_REPO。' };
    try {
      await gh(`/repos/${target.owner}/${target.name}/issues/${args.number}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body: argString(args, 'body') }),
      });
      return { ok: true, output: `已评论 #${args.number}` };
    } catch (e) {
      return { ok: false, output: (e as Error).message };
    }
  },
};
