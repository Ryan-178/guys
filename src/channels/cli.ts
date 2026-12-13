import type { ChannelSink } from '../agent/router.js';
import { log, COLORS } from '../kernel/util.js';

/** 终端里跑时的回写：直接打印 */
export class CliSink implements ChannelSink {
  readonly kind = 'cli' as const;

  async send(_threadKey: string, text: string): Promise<void> {
    process.stdout.write(`\n${COLORS.cyan}Guys${COLORS.reset} ${text}\n\n`);
  }
}

/** 系统内部 / 定时任务：只写日志 */
export class LogSink implements ChannelSink {
  readonly kind = 'cron' as const;

  async send(_threadKey: string, text: string): Promise<void> {
    log('cron', text.replace(/\n/g, ' ⏎ '), COLORS.blue);
  }
}
