import type { ChannelSink } from '../agent/router.js';
import { log, COLORS } from '../kernel/util.js';

const API = 'https://api.github.com';

/**
 * GitHub 回写：把结论作为评论贴回触发它的 issue/PR。
 * threadKey 形如 `gh:owner/repo:issue:123`。
 */
export class GitHubSink implements ChannelSink {
  readonly kind = 'github' as const;

  async send(threadKey: string, text: string): Promise<void> {
    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
    const match = /^gh:([^:]+):(?:issue|pr):(\d+)$/.exec(threadKey);
    if (!token || !match) {
      log('github', `跳过回写（缺 token 或 threadKey 非 issue）：${threadKey}`, COLORS.gray);
      return;
    }
    const [, repo, number] = match;
    const res = await fetch(`${API}/repos/${repo}/issues/${number}/comments`, {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ body: text }),
    });
    if (!res.ok) {
      log('github', `回写失败 ${res.status}`, COLORS.red);
    }
  }
}
