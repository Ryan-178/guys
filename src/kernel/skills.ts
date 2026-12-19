import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { zipRead } from './zip.js';

/**
 * 技能（Skills）：把「一类活该怎么干」沉淀成可装可卸的说明书，按需加载进上下文。
 *
 * 设计取舍（对标 Claude Code 的 skill 目录 + 渐进披露）：
 * - 不把技能全文塞进 system prompt。只放一行「名字 + 什么时候用」，模型判断需要时再 skill.read 读全文。
 *   100 个技能也不会把上下文撑爆，这是能不能长期长技能的关键。
 * - 安装尽量无摩擦：拖一个 .zip、贴一段 markdown、指一个本地目录，三种都能装。
 * - 技能是纯文本 + 可选附带文件，不执行任何代码，所以不需要沙箱；安装本身不扩大攻击面。
 */

export interface SkillMeta {
  slug: string;
  name: string;
  description: string;
  version?: string;
  /** 什么时候该用它（解析自 description 或 frontmatter.when） */
  when?: string;
  enabled: boolean;
  source: string;
  installedAt: number;
  bytes: number;
  files: number;
}

interface IndexEntry {
  name?: string;
  description?: string;
  version?: string;
  when?: string;
  enabled: boolean;
  source: string;
  installedAt: number;
}

interface Index {
  version: 1;
  skills: Record<string, IndexEntry>;
  /** 用户删过的内置技能：重启后不再自动装回来（墓碑） */
  removed?: string[];
}

const MAX_SKILL_BYTES = 4 * 1024 * 1024;
const MAX_SKILLS = 200;
const MAX_BODY_CHARS = 120_000;

/** slug 只允许小写字母数字与连字符：它会变成目录名，必须挡住 ../ 之类 */
export function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || `skill-${Date.now().toString(36)}`;
}

/** 极简 frontmatter 解析：只认 `key: value`，够覆盖 name/description/version/when */
export function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const data: Record<string, string> = {};
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data, body: text };
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const value = kv[2].trim().replace(/^["']|["']$/g, '');
    if (value) data[kv[1].toLowerCase()] = value;
  }
  // 去掉 frontmatter 后紧跟的空行，不然正文会以空行开头
  return { data, body: text.slice(m[0].length).replace(/^\r?\n+/, '') };
}

/** 没有 frontmatter 时，从一级标题和第一段正文里推名字与用途 */
function inferMeta(body: string): { name: string; description: string } {
  const lines = body.split(/\r?\n/);
  const titleLine = lines.find((l) => /^#\s+\S/.test(l));
  const name = titleLine ? titleLine.replace(/^#\s+/, '').trim() : '';
  const para = lines
    .filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('---'))
    .slice(0, 3)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { name, description: para.slice(0, 220) };
}

export interface SkillContent {
  meta: SkillMeta;
  body: string;
  /** 技能目录里除 SKILL.md 之外的附带文件（相对路径） */
  files: string[];
}

export class SkillStore {
  private index: Index;

  constructor(private readonly dataDir: string) {
    const dir = this.root();
    mkdirSync(dir, { recursive: true });
    this.index = this.load();
  }

  private root(): string {
    return join(this.dataDir, 'skills');
  }

  private indexFile(): string {
    return join(this.root(), 'index.json');
  }

  private load(): Index {
    try {
      const parsed = JSON.parse(readFileSync(this.indexFile(), 'utf8')) as Index;
      if (parsed && parsed.version === 1 && parsed.skills) return parsed;
    } catch {
      // 首次运行或索引坏了：按磁盘上的目录重建，别让用户丢已装的技能
    }
    const empty: Index = { version: 1, skills: {}, removed: [] };
    for (const slug of this.diskDirs()) {
      const skillMd = join(this.root(), slug, 'SKILL.md');
      if (!existsSync(skillMd)) continue;
      const text = readFileSync(skillMd, 'utf8');
      const { data, body } = parseFrontmatter(text);
      empty.skills[slug] = {
        name: data.name,
        description: data.description,
        version: data.version,
        enabled: true,
        source: 'recovered',
        installedAt: statSync(skillMd).mtimeMs,
      };
      void body;
    }
    this.index = empty;
    this.save();
    return empty;
  }

  private diskDirs(): string[] {
    try {
      return readdirSync(this.root(), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  private save(): void {
    mkdirSync(this.root(), { recursive: true });
    writeFileSync(this.indexFile(), `${JSON.stringify(this.index, null, 2)}\n`, 'utf8');
  }

  private bytesOf(slug: string): { bytes: number; files: number } {
    let bytes = 0;
    let files = 0;
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          files += 1;
          try {
            bytes += statSync(full).size;
          } catch {
            // 文件恰好在统计时被删：忽略
          }
        }
      }
    };
    try {
      walk(join(this.root(), slug));
    } catch {
      // 目录不存在：返回 0
    }
    return { bytes, files };
  }

  list(): SkillMeta[] {
    return Object.entries(this.index.skills)
      .map(([slug, e]) => {
        const { bytes, files } = this.bytesOf(slug);
        return {
          slug,
          name: e.name || slug,
          description: e.description || '',
          version: e.version,
          when: e.when,
          enabled: e.enabled,
          source: e.source,
          installedAt: e.installedAt,
          bytes,
          files,
        } satisfies SkillMeta;
      })
      .sort((a, b) => (a.enabled === b.enabled ? a.name.localeCompare(b.name) : a.enabled ? -1 : 1));
  }

  get(slug: string): SkillContent | null {
    const entry = this.index.skills[slug];
    if (!entry) return null;
    const dir = join(this.root(), slug);
    const skillMd = join(dir, 'SKILL.md');
    if (!existsSync(skillMd)) return null;
    const text = readFileSync(skillMd, 'utf8');
    const { data, body } = parseFrontmatter(text);
    const files: string[] = [];
    const walk = (current: string, prefix: string) => {
      for (const e of readdirSync(current, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (rel === 'SKILL.md') continue;
        if (e.isDirectory()) walk(join(current, e.name), rel);
        else files.push(rel);
      }
    };
    try {
      walk(dir, '');
    } catch {
      // 忽略
    }
    const { bytes, files: count } = this.bytesOf(slug);
    return {
      meta: {
        slug,
        name: data.name || entry.name || slug,
        description: data.description || entry.description || '',
        version: data.version || entry.version,
        when: data.when || entry.when,
        enabled: entry.enabled,
        source: entry.source,
        installedAt: entry.installedAt,
        bytes,
        files: count,
      },
      body: body.slice(0, MAX_BODY_CHARS),
      files,
    };
  }

  setEnabled(slug: string, enabled: boolean): boolean {
    const entry = this.index.skills[slug];
    if (!entry) return false;
    entry.enabled = enabled;
    this.save();
    return true;
  }

  remove(slug: string): boolean {
    const entry = this.index.skills[slug];
    if (!entry) return false;
    if (entry.source === 'builtin') {
      this.index.removed = [...new Set([...(this.index.removed ?? []), slug])];
    }
    delete this.index.skills[slug];
    rmSync(join(this.root(), slug), { recursive: true, force: true });
    this.save();
    return true;
  }

  /**
   * 装一个技能。三种输入：
   * - `dir`：本地目录（含 SKILL.md）
   * - `zip`：zip 包（bytes），包里可以多一层根目录
   * - `text`：一段 markdown（自带 frontmatter 最好）
   */
  install(input: { dir?: string; zip?: Buffer; text?: string; slug?: string; source?: string }): SkillMeta {
    if (Object.keys(this.index.skills).length >= MAX_SKILLS) throw new Error(`技能数量已达上限 ${MAX_SKILLS}`);
    let body = '';
    let files: Array<{ name: string; data: Buffer }> = [];
    let source = input.source ?? 'local';

    if (input.dir) {
      const dir = resolve(input.dir);
      if (!existsSync(join(dir, 'SKILL.md'))) throw new Error(`目录里没有 SKILL.md：${dir}`);
      const walk = (current: string, prefix: string) => {
        for (const e of readdirSync(current, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${e.name}` : e.name;
          if (e.isDirectory()) walk(join(current, e.name), rel);
          else files.push({ name: rel, data: readFileSync(join(current, e.name)) });
        }
      };
      walk(dir, '');
      const main = files.find((f) => f.name === 'SKILL.md');
      if (!main) throw new Error('目录里没有 SKILL.md');
      body = main.data.toString('utf8');
      source = input.source ?? `dir:${basename(dir)}`;
    } else if (input.zip) {
      if (input.zip.length > MAX_SKILL_BYTES) throw new Error('技能包超过 4MB');
      const entries = zipRead(input.zip);
      const skillEntries = [...entries.entries()].filter(([name]) => name.endsWith('SKILL.md'));
      if (!skillEntries.length) throw new Error('压缩包里找不到 SKILL.md');
      // 取层级最浅的那个 SKILL.md 当入口，同时把它的目录当作技能根
      skillEntries.sort((a, b) => a[0].split('/').length - b[0].split('/').length);
      const [rootName, rootData] = skillEntries[0];
      const rootDir = dirname(rootName);
      body = rootData.toString('utf8');
      for (const [name, data] of entries) {
        if (rootDir && !name.startsWith(`${rootDir}/`) && name !== rootName) continue;
        const rel = rootDir ? name.slice(rootDir.length + 1) : name;
        if (!rel || rel === 'SKILL.md') continue;
        files.push({ name: rel, data });
      }
      source = input.source ?? 'zip';
    } else if (input.text) {
      body = input.text;
      source = input.source ?? 'paste';
    } else {
      throw new Error('没有给技能内容（dir / zip / text 三选一）');
    }

    if (body.length < 20) throw new Error('SKILL.md 内容太短，至少写清楚这个技能干什么、怎么用');
    const total = files.reduce((n, f) => n + f.data.length, 0);
    if (total > MAX_SKILL_BYTES) throw new Error('技能附带文件超过 4MB');

    const { data, body: text } = parseFrontmatter(body);
    const inferred = inferMeta(text);
    const name = data.name || inferred.name || input.slug || '未命名技能';
    const description = (data.description || inferred.description || '').slice(0, 400);
    const slug = slugify(input.slug || data.name || inferred.name || `skill-${Date.now().toString(36)}`);

    // 同名覆盖：允许用新版替换旧版，避免装两次出现两份
    const dir = join(this.root(), slug);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), body, 'utf8');
    for (const file of files) {
      const target = resolve(dir, file.name);
      // zip 里可能带 ../ 的恶意路径，解出来必须还在技能目录内
      if (!target.startsWith(resolve(dir))) throw new Error(`技能包里有越界路径：${file.name}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.data);
    }

    if (this.index.removed?.includes(slug)) {
      this.index.removed = this.index.removed.filter((s) => s !== slug);
    }
    this.index.skills[slug] = {
      name,
      description,
      version: data.version,
      when: data.when,
      enabled: true,
      source,
      installedAt: Date.now(),
    };
    this.save();
    const meta = this.list().find((s) => s.slug === slug);
    if (!meta) throw new Error('安装后读取失败');
    return meta;
  }

  /**
   * 注入 system prompt 的技能清单：只有名字和「什么时候用」。
   * 空列表返回空串，调用方直接跳过这一段。
   */
  promptSummary(limit = 40): string {
    const enabled = this.list().filter((s) => s.enabled);
    if (!enabled.length) return '';
    const rows = enabled.slice(0, limit).map((s) => {
      const when = s.when || s.description || '（无说明）';
      return `- ${s.name}（${s.slug}）：${when.slice(0, 160)}`;
    });
    const more = enabled.length > limit ? `\n…还有 ${enabled.length - limit} 个，用 skill.list 查看` : '';
    return rows.join('\n') + more;
  }

  /**
   * 预置内置技能。只在「没装过」时写入：用户停用或删掉后不会被重新塞回来。
   * 内置技能来自代码常量（见 builtin-skills.ts），不依赖仓库目录，SEA 里同样可用。
   */
  seedBuiltins(builtins: Array<{ slug: string; text: string }>): number {
    let installed = 0;
    for (const item of builtins) {
      const slug = slugify(item.slug);
      if (this.index.skills[slug]) continue;
      if (this.index.removed?.includes(slug)) continue;
      try {
        this.install({ text: item.text, slug: item.slug, source: 'builtin' });
        installed += 1;
      } catch {
        // 单个内置技能坏掉不影响启动
      }
    }
    return installed;
  }
}

/** 判断一个路径像不像技能包（给 API 做输入校验用） */
export function looksLikeSkillFile(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return ext === '.zip' || ext === '.md' || basename(path).toUpperCase() === 'SKILL.MD';
}