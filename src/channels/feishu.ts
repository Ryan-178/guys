import type { ChannelSink } from '../agent/router.js';
import { log, COLORS } from '../kernel/util.js';

/**
 * 飞书群机器人回写。
 * 只支持文本消息即可覆盖 90% 场景；富文本卡片以后再加。
 */
export class FeishuSink implements ChannelSink {
  readonly kind = 'feishu' as const;

  constructor(private readonly webhookUrl = process.env.FEISHU_WEBHOOK_URL ?? '') {}

  async send(_threadKey: string, text: string): Promise<void> {
    if (!this.webhookUrl) {
      log('feishu', '未配置 FEISHU_WEBHOOK_URL，跳过回写', COLORS.gray);
      return;
    }
    const res = await fetch(this.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    });
    if (!res.ok) log('feishu', `回写失败 ${res.status}`, COLORS.red);
  }
}
