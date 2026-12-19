import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { shellSpec } from './util.js';

/**
 * 工具钩子（对标 Claude Code 的 hooks）。
 *
 * 为什么需要：Policy 管的是「这个动作能不能做」，钩子管的是「在这之前/之后还要做什么」——
 * 自动格式化、跑 lint、把改动同步到另一个目录、拦下某个不该发生的写入。
 * 这类事用提示词要求模型做不可靠（它会忘），用钩子做是机械的。
 *
 * 语义（和 Claude Code 对齐）：
 * - `preToolUse`：工具执行前跑。退出码 **2 = 阻止**，stderr 作为拒绝理由回给模型；
 *   其它非零码只记一条警告，不阻断（避免一个 eprintln 就把任务卡死）。
 * - `postToolUse`：工具执行后跑，退出码不影响结果，输出进轨迹，用于观测/收尾。
 * - `matcher` 是工具名的正则，`^shell\\.run$` 之类；不填=全部。
 *
 * 安全：命令只是本地 shell 片段，由用户自己在 hooks.json 里写，属于「用户授权过的动作」。
 * 所以给它的环境变量是清洗过的（不含 Key），并带超时，避免把工作台拖死。
 */
export interface HookCommand {
  /** 工具名正则，例如 "^shell\\.run$" 或 "^(github|git)\\." */
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

export interface HookConfig {
  preToolUse?: HookCommand[];
  postToolUse?: HookCommand[];
  /** 用户提交提示词时（退出码 2 = 阻止这一轮；stdout 会作为附加上下文交给模型） */
  userPromptSubmit?: HookCommand[];
  /** 上下文压缩前（stdout 追加为本次摘要的额外要求） */
  preCompact?: HookCommand[];
  /** 任务结束时（输出只记录到轨迹，不阻断） */
  stop?: HookCommand[];
  /** 新会话第一轮开始前（输出作为附加上下文） */
  sessionStart?: HookCommand[];
}

export type HookEvent = 'preToolUse' | 'postToolUse' | 'userPromptSubmit' | 'preCompact' | 'stop' | 'sessionStart';

export interface HookPayload {
  tool?: string;
  args?: Record<string, unknown>;
  prompt?: string;
  summary?: string;
  result?: string;
  extra?: string;
}

export interface HookResult {
  blocked: boolean;
  reason: string;
  output: string;
}

const SECRET_ENV = /^(.*_(API_KEY|TOKEN|SECRET|PASSWORD)|ANTHROPIC_.*|OPENAI_.*|DEEPSEEK_.*|GEMINI_.*|XAI_.*|GH_TOKEN|GITHUB_TOKEN|AWS_.*|GUYS_(ASR|SEARCH)_KEY)$/i;

function sanitizedEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || SECRET_ENV.test(k)) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

export class HookRunner {
  private config: HookConfig = {};
  private readonly file: string;
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = resolve(dataDir, 'hooks.json');
    mkdirSync(dataDir, { recursive: true });
    this.reload();
  }

  reload(): HookConfig {
    if (!existsSync(this.file)) {
      this.config = {};
      return this.config;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as HookConfig;
      // 只接受形状正确的条目：宁可不跑，也不要跑一条读错的命令
      const clean = (list?: HookCommand[]): HookCommand[] =>
        (list ?? []).filter((h) => h && typeof h.command === 'string' && h.command.trim().length > 0).map((h) => ({
          command: h.command,
          matcher: typeof h.matcher === 'string' ? h.matcher : undefined,
          timeoutMs: Math.min(120_000, Math.max(1_000, Number(h.timeoutMs) || 10_000)),
        }));
      this.config = {
        preToolUse: clean(parsed.preToolUse),
        postToolUse: clean(parsed.postToolUse),
        userPromptSubmit: clean(parsed.userPromptSubmit),
        preCompact: clean(parsed.preCompact),
        stop: clean(parsed.stop),
        sessionStart: clean(parsed.sessionStart),
      };
    } catch {
      this.config = {};
    }
    return this.config;
  }

  get path(): string {
    return this.file;
  }

  save(config: HookConfig): { ok: boolean; error?: string } {
    try {
      writeFileSync(this.file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      this.config = this.reload();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** 当前配置（用于 /api/hooks 展示；命令内容可以给，因为它本来就是本机配置） */
  snapshot(): HookConfig {
    return {
      preToolUse: [...(this.config.preToolUse ?? [])],
      postToolUse: [...(this.config.postToolUse ?? [])],
      ...(this.config.userPromptSubmit ? { userPromptSubmit: [...this.config.userPromptSubmit] } : {}),
      ...(this.config.preCompact ? { preCompact: [...this.config.preCompact] } : {}),
      ...(this.config.stop ? { stop: [...this.config.stop] } : {}),
      ...(this.config.sessionStart ? { sessionStart: [...this.config.sessionStart] } : {}),
    };
  }

  private matches(hook: HookCommand, tool: string): boolean {
    if (!hook.matcher) return true;
    try {
      return new RegExp(hook.matcher).test(tool);
    } catch {
      // 正则写坏了：不执行这条钩子，避免把每个工具调用都拦掉
      return false;
    }
  }

  private execEvent(
    hook: HookCommand,
    event: HookEvent,
    payload: HookPayload,
    workspace: string,
  ): { code: number; out: string; err: string } {
    const env = sanitizedEnv({
      GUYS_EVENT: event,
      GUYS_TOOL: payload.tool ?? '',
      GUYS_ARGS: JSON.stringify(payload.args ?? {}).slice(0, 20_000),
      GUYS_PROMPT: (payload.prompt ?? '').slice(0, 20_000),
      GUYS_SUMMARY: (payload.summary ?? '').slice(0, 20_000),
      GUYS_RESULT: (payload.result ?? '').slice(0, 20_000),
      GUYS_EXTRA: (payload.extra ?? '').slice(0, 20_000),
      GUYS_WORKSPACE: workspace,
      GUYS_DATA_DIR: this.dataDir,
    });
    try {
      const shell = shellSpec(hook.command);
      const res = execFileSync(shell.file, shell.args, {
        cwd: workspace,
        env,
        timeout: hook.timeoutMs ?? 10_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, out: String(res ?? ''), err: '' };
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string; message?: string };
      return { code: e.status ?? 1, out: String(e.stdout ?? ''), err: String(e.stderr ?? e.message ?? '') };
    }
  }

  private runHooks(
    event: HookEvent,
    payload: HookPayload,
    workspace: string,
    opts: { allowBlock?: boolean; outputCap?: number } = {},
  ): HookResult {
    const list = (this.config[event] ?? []).filter((h) => this.matches(h, payload.tool ?? event));
    const outputs: string[] = [];
    const cap = opts.outputCap ?? 500;
    for (const hook of list) {
      const r = this.execEvent(hook, event, payload, workspace);
      if (r.out.trim()) outputs.push(r.out.trim().slice(0, cap));
      if (r.code === 2 && opts.allowBlock !== false) {
        return {
          blocked: true,
          reason: (r.err || r.out || `${event} 钩子阻止了这次动作`).trim().slice(0, 800),
          output: outputs.join('\n'),
        };
      }
      if (r.code !== 0 && r.err.trim()) outputs.push(`钩子退出 ${r.code}：${r.err.trim().slice(0, 300)}`);
    }
    return { blocked: false, reason: '', output: outputs.join('\n') };
  }

  /** 执行前钩子：退出码 2 表示阻止 */
  pre(tool: string, args: Record<string, unknown>, workspace: string): HookResult {
    return this.runHooks('preToolUse', { tool, args }, workspace);
  }

  /** 执行后钩子：只看输出，不阻断 */
  post(tool: string, args: Record<string, unknown>, workspace: string, result: string): string {
    return this.runHooks(
      'postToolUse',
      { tool, args: { ...args, result: result.slice(0, 5_000) }, result },
      workspace,
      { allowBlock: false, outputCap: 300 },
    ).output;
  }

  /** 用户提交提示词：退出码 2 阻止这一轮；用默认 500 字输出上限 */
  userPromptSubmit(prompt: string, workspace: string): HookResult {
    return this.runHooks('userPromptSubmit', { prompt }, workspace, { outputCap: 2000 });
  }

  /** 新会话开始：只注入输出，不阻断 */
  sessionStart(info: string, workspace: string): HookResult {
    return this.runHooks('sessionStart', { extra: info }, workspace, { allowBlock: false, outputCap: 2000 });
  }

  /** 压缩前：输出作为摘要的额外要求；退出码 2 也不会跳过压缩，只把原因写进要求 */
  preCompact(summary: string, workspace: string): HookResult {
    return this.runHooks('preCompact', { summary }, workspace, { allowBlock: false, outputCap: 2000 });
  }

  /** 任务结束：只记录，不阻断 */
  stop(summary: string, workspace: string, extra = ''): HookResult {
    return this.runHooks('stop', { summary, extra }, workspace, { allowBlock: false, outputCap: 1500 });
  }
}
