/**
 * OpenSky 本地即时命令解析（移植自 saadkamal/opensky 的 app/commands.js、app/shortcuts.js、app/languages.js）。
 *
 * 设计原则沿用 OpenSky：能本地确定的事不打扰模型——「向下滚动」「打开计算器」「新建标签页」
 * 这类短语直接翻译成一步桌面动作；任何含糊、带附加条件的句子原样交还给模型/任务。
 */
import { PHRASES, type PhraseRow } from './phrases.js';

export interface DesktopStep {
  action: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  text?: string;
  dy?: number;
  seconds?: number;
  /** 模板占位字段（工作流内部使用） */
  field?: string;
}

export const MAX_STEPS = 8;

/* ------------------------------------------------------------------ */
/* 应用 / 文件夹名表                                                    */
/* ------------------------------------------------------------------ */

export const FOLDERS = ['desktop', 'downloads', 'documents', 'pictures', 'videos'];

/** 程序表：key 统一名 → [macOS 应用名, Windows 启动目标]（Linux 表在 apps.ts） */
export const PROGRAMS: Record<string, [string, string]> = {
  calendar: ['Calendar', 'outlookcal:'],
  mail: ['Mail', 'mailto:'],
  calculator: ['Calculator', 'calc.exe'],
  notes: ['Notes', 'notepad.exe'],
  files: ['Finder', 'explorer.exe'],
  browser: ['Safari', 'https://www.google.com'],
  settings: ['System Settings', 'ms-settings:'],
  music: ['Music', 'spotify:'],
  camera: ['Photo Booth', 'microsoft.windows.camera:'],
  spotify: ['Spotify', 'spotify:'],
  chrome: ['Google Chrome', 'chrome.exe'],
  slack: ['Slack', 'slack:'],
  textedit: ['TextEdit', 'notepad.exe'],
  notepad: ['TextEdit', 'notepad.exe'],
};

/** Windows 额外支持的按固定安装位置/包 ID 启动的应用（移植自 app/windows-apps.js） */
export const WINDOWS_APPS = ['edge', 'word', 'excel', 'vscode', 'whatsapp', 'teams'] as const;

/** 模型/口语里常见的同义应用名 */
export const ALIASES: Record<string, string> = {
  safari: 'browser',
  'web browser': 'browser',
  'default browser': 'browser',
  'google chrome': 'chrome',
  'microsoft edge': 'edge',
  'microsoft word': 'word',
  'microsoft excel': 'excel',
  'microsoft teams': 'teams',
  'visual studio code': 'vscode',
  'vs code': 'vscode',
  finder: 'files',
  'file explorer': 'files',
  'system settings': 'settings',
  'system preferences': 'settings',
  'photo booth': 'camera',
  'apple music': 'music',
};

export function appNamesFor(platform: NodeJS.Platform | string = process.platform): string[] {
  const names = [...Object.keys(PROGRAMS), ...FOLDERS];
  if (platform === 'win32') names.push(...WINDOWS_APPS);
  return names;
}

/** "Chrome"、"Google Chrome.app"、"Safari" 都解析成表里的程序名 */
export function appName(text: string): string {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\.app$/, '');
  return Object.hasOwn(ALIASES, name) ? ALIASES[name]! : name;
}

/* ------------------------------------------------------------------ */
/* 快捷键归一化                                                        */
/* ------------------------------------------------------------------ */

const CHORD_PATTERN =
  '(?:(?:primary|ctrl|alt|shift|meta)\\s*\\+\\s*){0,4}(?:[a-z0-9,./=[\\]-]|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown)';
const CHORD_ONLY = new RegExp('^' + CHORD_PATTERN + '$', 'i');

/** 人类与模型对同一个键的各种写法 → 规范写法（primary 表示 macOS 的 ⌘ / 其他平台的 Ctrl） */
export const ALIAS_KEYS: Record<string, string> = {
  control: 'ctrl',
  ctl: 'ctrl',
  cmd: 'primary',
  command: 'primary',
  win: 'meta',
  windows: 'meta',
  super: 'meta',
  os: 'meta',
  gui: 'meta',
  option: 'alt',
  opt: 'alt',
  return: 'enter',
  cr: 'enter',
  esc: 'escape',
  del: 'delete',
  bs: 'backspace',
  spacebar: 'space',
  'space bar': 'space',
  arrowup: 'up',
  arrow_up: 'up',
  'arrow up': 'up',
  arrowdown: 'down',
  arrow_down: 'down',
  'arrow down': 'down',
  arrowleft: 'left',
  arrow_left: 'left',
  'arrow left': 'left',
  arrowright: 'right',
  arrow_right: 'right',
  'arrow right': 'right',
  pgup: 'pageup',
  page_up: 'pageup',
  'page up': 'pageup',
  prior: 'pageup',
  pgdn: 'pagedown',
  page_down: 'pagedown',
  'page down': 'pagedown',
  next: 'pagedown',
  equal: '=',
  equals: '=',
  minus: '-',
  dash: '-',
  hyphen: '-',
  comma: ',',
  period: '.',
  dot: '.',
  slash: '/',
  forwardslash: '/',
  bracketleft: '[',
  leftbracket: '[',
  bracketright: ']',
  rightbracket: ']',
};

/**
 * 保留空段：`+delete`、`ctrl++a`、`ctrl+enter+` 归一化后仍含空段，
 * 会被 CHORD_ONLY 与驱动层拒绝，而不是悄悄删掉一段变成别的快捷键。
 */
export function normalizeShortcut(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*\+\s*/g, '+')
    .split('+')
    .map((part) => (Object.hasOwn(ALIAS_KEYS, part) ? ALIAS_KEYS[part]! : part))
    .join('+');
}

export function isChord(value: string): boolean {
  return CHORD_ONLY.test(value);
}

/** 把 primary 解析成当前平台真实的修饰键名（darwin→meta，其他→ctrl） */
export function resolveChord(value: string, platform: NodeJS.Platform | string = process.platform): string[] {
  const normalized = normalizeShortcut(value);
  if (!CHORD_ONLY.test(normalized)) throw new Error('Unsupported shortcut');
  const parts = normalized.split('+');
  const key = parts.pop()!;
  const mods = parts.map((m) => (m === 'primary' ? (platform === 'darwin' ? 'meta' : 'ctrl') : m));
  return [...mods, key];
}

/* ------------------------------------------------------------------ */
/* 口语前缀 / 句尾                                                      */
/* ------------------------------------------------------------------ */

/** 工作流也接受这些前缀；注意值保持大小写敏感 */
export function withoutCommandPrefix(input: string): string {
  return input
    .replace(/^(?:hey,?\s+)?open\s*sky,?\s+/i, '')
    .replace(/^(?:please,?\s+)?(?:can|could)\s+you\s+/i, '')
    .replace(/^please,?\s+/i, '');
}

export function spoken(input: string): string {
  const text = input
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, '')
    .trim()
    .replace(/\s+/g, ' ');
  return withoutCommandPrefix(text).replace(/,? please$/, '');
}

export function chineseCommands(language = 'auto'): boolean {
  return ['auto', 'zh', 'zh-Hans', 'zh-Hant'].includes(language);
}

/* ------------------------------------------------------------------ */
/* 多语言短语表（只做精确匹配）                                          */
/* ------------------------------------------------------------------ */

const WHISPER_CODES = new Set(
  `af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fr gl
   gu ha haw he hi hr ht hu hy id is it ja jw ka kk km kn ko la lb ln lo lt lv
   mg mi mk ml mn mr ms mt my ne nl nn no oc pa pl ps pt ro ru sa sd si sk sl
   sn so sq sr su sv sw ta te tg th tk tl tr tt uk ur uz vi yi yo zh fo`.split(/\s+/),
);

const OTHER_CODES = `ab ace ak ast awa az-Arab bal ban bem bho bm brx ckb co cv
 doi dyo dv dz ee eo ff fil fon fy ga gd gom gsw hil hmn ig ilo jv kab kam kg
 ki kok kr ks ku ky lg lu lua luo mai mni mos nd nds new nso ny om or os pcm
 raj rn rw sat sc scn se sg ss st syr ti tn ts ug ve wal wo xh yue za zgh zu
 zh-Hans zh-Hant pt-BR pt-PT sr-Latn pa-Arab nb`.split(/\s+/);

const SUPPORTED_LANGUAGES = new Set([...WHISPER_CODES, ...OTHER_CODES]);
for (const code of ['tl', 'jw', 'no']) SUPPORTED_LANGUAGES.delete(code);

export function languageCode(value: unknown): string {
  return typeof value === 'string' && SUPPORTED_LANGUAGES.has(value) ? value : 'auto';
}

function phraseId(id: string): string | undefined {
  if (Object.hasOwn(PHRASES, id)) return id;
  if (id === 'zh-Hans') return 'zh';
  if (id === 'pt-PT') return 'pt';
  return undefined;
}

function shortcutLanguage(id: string): string | undefined {
  return id === 'zh-Hant' ? 'zh' : phraseId(id);
}

export function normalizePhrase(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/[\u064B-\u0652\u0640]/gu, '')
    .replace(/\s+/gu, ' ')
    .trimEnd()
    .replace(/[。.!！?？؟۔।።]+$/u, '')
    .trim();
}

interface PhraseHit {
  command: 'up' | 'down' | 'calculator' | 'browser';
  languages: Set<string | undefined>;
}

const PHRASE_MAP = new Map<string, PhraseHit>();
for (const [code, row] of Object.entries(PHRASES as Record<string, PhraseRow>)) {
  for (const command of ['up', 'down', 'calculator', 'browser'] as const) {
    const raw = row[command];
    if (!raw) continue;
    for (const text of Array.isArray(raw) ? raw : [raw]) {
      const key = normalizePhrase(text);
      const prior = PHRASE_MAP.get(key);
      if (prior && prior.command !== command) {
        // 理论上的跨语言撞词：保留先注册的，不让后注册的覆盖
        continue;
      }
      if (!prior) PHRASE_MAP.set(key, { command, languages: new Set() });
      PHRASE_MAP.get(key)!.languages.add(shortcutLanguage(code));
    }
  }
}

export function quickCommand(input: string, language = 'auto'): DesktopStep | undefined {
  const hit = PHRASE_MAP.get(normalizePhrase(input));
  if (!hit) return undefined;
  const id = languageCode(language);
  if (id !== 'auto' && !hit.languages.has(shortcutLanguage(id)) && !hit.languages.has('en')) return undefined;
  if (hit.command === 'up' || hit.command === 'down') {
    return { action: 'scroll', dy: hit.command === 'up' ? -600 : 600 };
  }
  return { action: 'open', text: hit.command };
}

/* ------------------------------------------------------------------ */
/* 浏览器 / 文本编辑快捷短语（shortcuts.js）                              */
/* ------------------------------------------------------------------ */

const KEY_PHRASES: Record<string, string> = {
  'new tab': 'primary+t',
  'open a new tab': 'primary+t',
  'open new tab': 'primary+t',
  'next tab': 'ctrl+tab',
  'previous tab': 'ctrl+shift+tab',
  'last tab': 'primary+9',
  'reopen closed tab': 'primary+shift+t',
  'reopen the last tab': 'primary+shift+t',
  'address bar': 'primary+l',
  'select the address bar': 'primary+l',
  'focus the address bar': 'primary+l',
  'find on page': 'primary+f',
  'find on this page': 'primary+f',
  'zoom in': 'primary+=',
  'zoom out': 'primary+-',
  'reset zoom': 'primary+0',
  'actual size': 'primary+0',
  'page down': 'pagedown',
  'page up': 'pageup',
  'select all': 'primary+a',
  'copy selection': 'primary+c',
  'copy the selection': 'primary+c',
  'copy selected text': 'primary+c',
  'bold the selection': 'primary+b',
  'bold selected text': 'primary+b',
  'italicize the selection': 'primary+i',
  'italicize selected text': 'primary+i',
  'underline the selection': 'primary+u',
  'underline selected text': 'primary+u',
};

const NAVIGATION: Record<string, [mac: string, other: string]> = {
  'go back': ['primary+[', 'alt+left'],
  'go forward': ['primary+]', 'alt+right'],
  'switch apps': ['primary+tab', 'alt+tab'],
  'scroll to the top': ['primary+up', 'ctrl+home'],
  'scroll to the bottom': ['primary+down', 'ctrl+end'],
  'start of line': ['primary+left', 'home'],
  'end of line': ['primary+right', 'end'],
  'select to the start of the line': ['primary+shift+left', 'shift+home'],
  'select to the end of the line': ['primary+shift+right', 'shift+end'],
  'select previous word': ['alt+shift+left', 'ctrl+shift+left'],
  'select next word': ['alt+shift+right', 'ctrl+shift+right'],
};

const press = (text: string): DesktopStep => ({ action: 'press', text });

export function shortcut(text: string, platform: NodeJS.Platform | string = process.platform): DesktopStep | undefined {
  if (Object.hasOwn(NAVIGATION, text)) {
    return press(NAVIGATION[text]![platform === 'darwin' ? 0 : 1]);
  }
  if (Object.hasOwn(KEY_PHRASES, text)) return press(KEY_PHRASES[text]!);
  const relative = /^(?:go|switch) to (?:the )?((?:next|previous|last) tab)$/.exec(text);
  if (relative) return press(KEY_PHRASES[relative[1]!]!);
  const tab = /^(?:go to |switch to )?tab ([1-9])$/.exec(text);
  if (tab) return press('primary+' + tab[1]!);
  const arrow = /^press (?:the )?(left|right|up|down) arrow(?: key)?$/.exec(text);
  if (arrow) return press(arrow[1]!);
  const scroll =
    /^scroll (up|down)(?: (a (?:little(?: bit)?|bit)(?: more)?|more|again|\d+))?$/.exec(text);
  if (scroll) {
    const direction = scroll[1]!;
    const amount = scroll[2];
    const dy = amount?.startsWith('a ')
      ? 200
      : !amount || amount === 'more' || amount === 'again'
        ? 600
        : Number(amount);
    return { action: 'scroll', dy: direction === 'up' ? -dy : dy };
  }
  if (/^(?:right|double)[ -]click$/.test(text)) {
    return { action: text.startsWith('right') ? 'right_click' : 'double_click' };
  }
  if (/^(?:take a |copy a )?screenshot$/.test(text)) {
    return { action: 'copy_region', x: 0, y: 0, w: 1000, h: 1000 };
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* 本地命令主入口（commands.js 的 local）                                */
/* ------------------------------------------------------------------ */

const ARROWS_ZH: Record<string, string> = { 左: 'left', 右: 'right', 上: 'up', 下: 'down' };

export function local(
  input: string,
  language = 'auto',
  platform: NodeJS.Platform | string = process.platform,
): DesktopStep | undefined {
  const typed = /^type ([\s\S]+)$/i.exec(input.trimStart());
  if (typed && typed[1]!.trim()) return { action: 'type', text: typed[1]! };
  const label = /^label ([\s\S]+)$/i.exec(input.trim());
  if (label) return { action: 'label', text: label[1]!, x: 500, y: 400 };
  if (chineseCommands(language)) {
    if (/^(?:打开|打開|开启|開啟) *(?:Google +)?Chrome[。！.!]?$/i.test(input.trim())) {
      return { action: 'open', text: 'chrome' };
    }
    const arrow = /^按下?向([左右上下])[键鍵][。！.!]?$/.exec(input.trim());
    if (arrow) return { action: 'press', text: ARROWS_ZH[arrow[1]!] };
  }
  const text = spoken(input);
  const open = /^open (?:up )?(?:(?:my|the) )?([a-z ]+?)(?: (app|folder))?$/.exec(text);
  if (open) {
    const name = appName(open[1]!);
    const kind = open[2];
    if (
      (kind !== 'app' && FOLDERS.includes(name)) ||
      (kind !== 'folder' &&
        (Object.hasOwn(PROGRAMS, name) ||
          (platform === 'win32' && (WINDOWS_APPS as readonly string[]).includes(name))))
    ) {
      return { action: 'open', text: name };
    }
  }
  const step = shortcut(text, platform);
  if (step) return step;
  // 「press ...」保留标点键（press primary+.），依次尝试原始文本、去前缀、口语形态
  const key = /^press ([\s\S]+)$/i;
  const spaced = input.trim().replace(/\s+/g, ' ');
  for (const candidate of [input.trim(), withoutCommandPrefix(spaced), text]) {
    const chord = key.exec(candidate);
    if (!chord) continue;
    const normalized = normalizeShortcut(chord[1]!);
    if (CHORD_ONLY.test(normalized)) return { action: 'press', text: normalized };
  }
  if (text === 'click') return { action: 'click' };
  const record = /^record (\d+)(?: seconds?)?$/.exec(text);
  if (record) return { action: 'record', seconds: Number(record[1]) };
  return quickCommand(input, language);
}

/**
 * 「再滚动一点」追问解析：只有上一次本地滚动成功且 15 秒内同向才生效；
 * 永远不从模型上一步动作里推断方向、坐标或点击。
 */
export class LocalCommands {
  private previous: { at: number; direction: number } | null = null;
  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly platform: NodeJS.Platform | string = process.platform,
  ) {}

  reset(): void {
    this.previous = null;
  }

  match(input: string, language = 'auto'): DesktopStep | undefined {
    const previous = this.previous;
    this.reset();
    if (
      previous &&
      this.now() - previous.at < 15000 &&
      (/^(?:a little more|a bit more|scroll a little more)$/.test(spoken(input)) ||
        (chineseCommands(language) && /^(?:再滚动一点|再滾動一點|再捲動一點)[。！？.!?]?$/.test(input.trim())))
    ) {
      return { action: 'scroll', dy: previous.direction * 200 };
    }
    return local(input, language, this.platform);
  }

  completed(step: DesktopStep): void {
    if (step.action === 'scroll' && step.dy) {
      this.previous = { at: this.now(), direction: Math.sign(step.dy) };
    }
  }
}

/* ------------------------------------------------------------------ */
/* OpenSky 的 desktop 工具 schema 与校验（0–1000 归一化坐标）             */
/* ------------------------------------------------------------------ */

export const DESKTOP_ACTIONS = [
  'open',
  'move',
  'click',
  'double_click',
  'right_click',
  'scroll',
  'press',
  'type',
  'label',
  'box',
  'line',
  'copy_region',
  'record',
  'wait',
] as const;

export function desktopToolSchema(platform: NodeJS.Platform | string = process.platform) {
  const number = { type: 'number', minimum: 0, maximum: 1000 };
  return {
    type: 'object',
    required: ['steps'],
    properties: {
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_STEPS,
        items: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: [...DESKTOP_ACTIONS] },
            x: number,
            y: number,
            w: number,
            h: number,
            text: {
              type: 'string',
              description: 'Literal typing, label, shortcut or app name: ' + appNamesFor(platform).join(', '),
            },
            dy: { type: 'integer', description: 'Scroll amount. Positive down.' },
            seconds: { type: 'number', description: 'Recording length, 1–15 seconds' },
          },
        },
      },
    },
  };
}

/** 原地规范化并校验 OpenSky 风格的步骤数组；任何一条不合法就抛错（调用方保证不执行任何一步） */
export function validateSteps<T extends DesktopStep[]>(steps: T, platform: NodeJS.Platform | string = process.platform): T {
  const names = appNamesFor(platform);
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS) {
    throw new Error(`Expected 1–${MAX_STEPS} actions`);
  }
  for (const s of steps) {
    if (!s || !(DESKTOP_ACTIONS as readonly string[]).includes(s.action)) throw new Error('Unsupported action');
    const { action: a, x, y, w, h } = s;
    if (['open', 'type', 'press', 'label'].includes(a) && (typeof s.text !== 'string' || !s.text || s.text.length > 5000)) {
      throw new Error('Invalid text');
    }
    if (a === 'open') {
      const name = appName(s.text!);
      if (!names.includes(name)) throw new Error('Unsupported app');
      s.text = name;
    }
    if (a === 'press') {
      s.text = normalizeShortcut(s.text!);
      if (!CHORD_ONLY.test(s.text)) throw new Error('Unsupported shortcut');
    }
    if (a === 'scroll' && (!Number.isInteger(s.dy) || Math.abs(s.dy!) > 3000)) {
      throw new Error('Invalid scroll amount');
    }
    if (a === 'record' && (!Number.isInteger(s.seconds) || s.seconds! < 1 || s.seconds! > 15)) {
      throw new Error('Record 1–15 seconds');
    }
    if (['move', 'label', 'line', 'box', 'copy_region'].includes(a) || x != null || y != null) {
      if (![x, y].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1000)) {
        throw new Error('Invalid position');
      }
    }
    if (
      ['box', 'line', 'copy_region'].includes(a) &&
      (![w, h].every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0) ||
        x! + w! > 1000 ||
        y! + h! > 1000)
    ) {
      throw new Error('Invalid region');
    }
  }
  return steps;
}