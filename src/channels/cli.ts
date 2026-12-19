import type { ChannelSink } from '../agent/router.js';
import { log, COLORS } from '../kernel/util.js';

/** 终端里跑时的回写：直接打印 */
export class CliSink implements ChannelSink {
  readonly kind = 'cli' as const;

  async send(_threadKey: string, text: string): Promise<void> {
    process.stdout.write(`\n${COLORS.cyan}Guys${COLORS.reset} ${text}\n\n`);
  }
}

/** headless（--json）模式：结论由 CLI 统一输出 JSON，通道层闭嘴 */
export class SilentSink implements ChannelSink {
  readonly kind = 'cli' as const;

  async send(): Promise<void> {
    // 故意不写任何东西
  }
}

/** 系统内部 / 定时任务：只写日志 */
export class LogSink implements ChannelSink {
  readonly kind = 'cron' as const;

  async send(_threadKey: string, text: string): Promise<void> {
    log('cron', text.replace(/\n/g, ' ⏎ '), COLORS.blue);
  }
}
