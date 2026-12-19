/**
 * 编号选择（移植自 OpenSky 的 app/controls/numbers.js）：`show numbers` 给前台窗口里
 * 最多 48 个带名字的控件打上黄色编号徽章（20 秒有效），然后 `click 2` / `click number two` /
 * `点击编号二` 选择；编号选择始终需要审批，过期/含糊的编号本地直接拒绝，绝不交给模型猜。
 */
import { chineseCommands, spoken } from './commands.js';
import { hit, type ControlItem } from './controls.js';

const WORDS =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
for (const tens of ['twenty', 'thirty', 'forty']) {
  WORDS.push(tens, ...WORDS.slice(1, 10).map((one) => tens + ' ' + one));
}
const CHINESE = [...'零一二三四五六七八九'];
for (const tens of ['十', '二十', '三十', '四十']) {
  CHINESE.push(tens, ...CHINESE.slice(1, 10).map((one) => tens + one));
}

export const NUMBER_LIMIT = 48;
export const NUMBER_LIFETIME_MS = 20000;

function selection(value: string, names: string[]): number {
  const index = /^[1-9]\d?$/.test(value) ? Number(value) : names.indexOf(value);
  return index > 0 && index <= NUMBER_LIMIT ? index : 0;
}

export type NumberParse = 'show' | 'hide' | number | undefined;

/**
 * 解析编号指令。0 表示「形似编号选择但无效」——调用方必须本地拒绝，不能把过期编号/多余从句/部分匹配当普通文本。
 * undefined 表示不是编号指令。
 */
export function numberCommand(input: string, active = false, language = 'auto'): NumberParse {
  if (chineseCommands(language)) {
    const phrase = input.trim().replace(/[。！.!]$/, '');
    if (/^(?:显示编号|顯示編號)$/.test(phrase)) return 'show';
    if (/^(?:隐藏编号|隱藏編號)$/.test(phrase)) return 'hide';
    const pick = /^(?:点击编号|點擊編號) *(.*)$/s.exec(phrase);
    if (pick) return selection(pick[1]!, CHINESE);
    if (active && /^(?:点击|點擊)/.test(phrase)) return 0;
  }
  const text = spoken(input);
  if (/^show (?:the )?numbers$/.test(text)) return 'show';
  if (/^hide (?:the )?numbers$/.test(text)) return 'hide';
  const match = /^click (?:number )?(.+)$/.exec(text);
  if (!match) return active && text === 'click' ? 0 : undefined;
  const value = match[1]!.replaceAll('-', ' ');
  const index = selection(value, WORDS);
  if (index) return index;
  if (active || /^click (?:number\b|[+\-#]?\d|(?:fifty|sixty|seventy|eighty|ninety)\b)/.test(text) || WORDS.includes(value.split(' ')[0]!)) {
    return 0;
  }
  return undefined;
}

/** 计算徽章位置：锚在控件左上角，跳过中心不唯一命中或与已有徽章过近的控件（逻辑像素） */
export function layoutNumbers(
  items: ControlItem[],
  size: { width: number; height: number },
): { points: Array<{ x: number; y: number }>; targets: ControlItem[] } {
  const points: Array<{ x: number; y: number }> = [];
  const targets: ControlItem[] = [];
  const ordered = items.slice().sort((a, b) => a.top - b.top || a.left - b.left);
  for (const item of ordered) {
    if (hit(items, item.x, item.y) !== item) continue;
    const x = Math.max(18, Math.min(size.width - 18, Math.round((item.left * size.width) / 1000)));
    const y = Math.max(16, Math.min(size.height - 16, Math.round((item.top * size.height) / 1000)));
    if (points.some((p) => Math.abs(p.x - x) < 36 && Math.abs(p.y - y) < 32)) continue;
    points.push({ x, y });
    targets.push(item);
    if (targets.length === NUMBER_LIMIT) break;
  }
  return { points, targets };
}

export interface NumbersHost {
  /** 当前前台窗口的控件（0–1000 坐标） */
  map(): Promise<ControlItem[]>;
  /** 逻辑屏幕尺寸 */
  size(): { width: number; height: number };
  /** 在逻辑像素位置显示编号徽章 */
  show(points: Array<{ x: number; y: number }>, ttlMs: number): Promise<void>;
  hide(): void;
  /** 核对目标仍然有效后执行点击（内部走审批）；失败抛错 */
  select(item: ControlItem, n: number): Promise<void>;
  now?: () => number;
  lifetime?: number;
  onExpire?: () => void;
}

export class Numbers {
  private targets: ControlItem[] | null = null;
  private expires = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly host: NumbersHost) {}

  get active(): boolean {
    return Boolean(this.targets);
  }

  clear(): void {
    if (!this.active) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.targets = null;
    this.host.hide();
  }

  async run(command: 'show' | 'hide' | number): Promise<string> {
    if (command === 'show') {
      this.clear();
      const items = await this.host.map();
      const { points, targets } = layoutNumbers(items, this.host.size());
      if (!targets.length) return 'No supported controls found in the active window.';
      this.targets = targets;
      const lifetime = this.host.lifetime ?? NUMBER_LIFETIME_MS;
      this.expires = (this.host.now?.() ?? Date.now()) + lifetime;
      this.timer = setTimeout(() => {
        this.clear();
        this.host.onExpire?.();
      }, lifetime);
      this.timer.unref?.();
      await this.host.show(points, lifetime);
      return 'Say or type “click 1” or “hide numbers”.';
    }
    const now = this.host.now?.() ?? Date.now();
    const item = Number.isInteger(command) && now < this.expires ? this.targets?.[(command as number) - 1] : null;
    if (!item) {
      this.clear();
      return command === 'hide' ? 'Numbers hidden.' : 'No matching number. Try “show numbers”.';
    }
    // 先把列表消费掉再等待审批，避免重复/过期选择
    const chosen = item;
    this.clear();
    await this.host.select(chosen, command as number);
    return 'Done';
  }
}