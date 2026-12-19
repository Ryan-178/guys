import { existsSync, readFileSync, readdirSync, rmSync, statSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Tool, ToolContext } from '../types.js';
import { FsGuard } from '../kernel/fsguard.js';
import {
  createComputerDriver,
  formatComputerCommand,
  parseComputerCommand,
  ComputerError,
  type ComputerCommand,
  type ComputerConfig,
  type ComputerDriver,
  type ShotInfo,
} from '../runtime/computer.js';

/**
 * 桌面操作工具：computer.screen / computer.act。
 *
 * 和 Freefall 一致，动作语言是「一行一条命令」；和 Opensky 一致，驱动层跨三端。
 * 截图会作为图片随工具结果一起进入下一轮对话（多模态），模型是「看着屏幕」在操作，
 * 而不是凭坐标猜。截图像素坐标为准，Retina 等缩放由驱动内部换算。
 */

export interface ComputerToolsOptions {
  config: () => ComputerConfig;
  /** 测试注入用：默认真实系统驱动 */
  driver?: ComputerDriver;
}

/** 随消息内联发送的截图上限：太大就不内联，只落文件 */
export const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024;

function actionsOf(args: Record<string, unknown>): string[] {
  const raw = args.actions ?? args.action;
  if (Array.isArray(raw)) return raw.map((a) => String(a ?? '').trim()).filter(Boolean);
  if (typeof raw === 'string') {
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }
  return [];
}

export function createComputerTools(opts: ComputerToolsOptions): Tool[] {
  const driver = opts.driver ?? createComputerDriver();
  let latestShot: ShotInfo | null = null;
  let shotSeq = 0;

  const screenTool: Tool = {
    risk: 'low',
    schema: {
      name: 'computer.screen',
      description:
        '截取用户当前主屏幕。截图会作为图片直接附带给你（需要支持视觉的模型），同时返回截图像素宽高与保存路径。' +
        '坐标以截图左上角为原点、单位为截图像素；之后 computer.act 的坐标都按这张截图来。' +
        '每次做动作前后各截一张：先看当前界面，动作后再确认结果。',
      parameters: {
        type: 'object',
        properties: {
          out: { type: 'string', description: '可选：保存路径（相对工作区）。省略则存到 .computer/screens/' },
        },
      },
    },
    async run(args: Record<string, unknown>, ctx: ToolContext) {
      const cfg = opts.config();
      if (!cfg.enabled) return { ok: false, output: '桌面操作已在配置中关闭（GUYS_COMPUTER=0）。' };
      const raw = typeof args.out === 'string' ? args.out.trim() : '';
      let target: { abs: string; rel: string; note?: string };
      try {
        target = shotPath(ctx, raw, ++shotSeq);
      } catch (err) {
        return { ok: false, output: `错误：${(err as Error).message}` };
      }
      let shot: ShotInfo;
      try {
        shot = await driver.screenshot(target.abs);
      } catch (err) {
        const msg = err instanceof ComputerError ? err.message : (err as Error).message;
        return { ok: false, output: `截图失败：${msg}` };
      }
      latestShot = shot;
      if (!target.note) pruneScreens(dirname(shot.path));

      let inline = true;
      let bytes = 0;
      try {
        bytes = statSync(shot.path).size;
        if (bytes > MAX_INLINE_IMAGE_BYTES) inline = false;
      } catch {
        inline = false;
      }
      const rel = target.note ? shot.path : relative(ctx.workspace, shot.path);
      const parts = [
        `已截取屏幕：${shot.width}×${shot.height} 像素（缩放倍率 ${shot.scale}，逻辑屏幕 ${shot.screenWidth}×${shot.screenHeight}，后端 ${shot.backend}）。`,
        `保存为 ${rel}${target.note ? `（${target.note}）` : ''}，大小 ${(bytes / 1024).toFixed(0)} KB。`,
        inline
          ? '截图已随本条工具结果发给你：坐标以截图左上角 (0,0) 为原点，单位是截图像素。'
          : `截图超过 ${Math.round(MAX_INLINE_IMAGE_BYTES / 1024 / 1024)}MB，未内联发送（避免撑爆上下文）；可以缩小窗口或降低分辨率后再截。`,
      ];
      const images = inline
        ? [{ mime: 'image/png', data: readFileSync(shot.path).toString('base64') }]
        : undefined;
      return {
        ok: true,
        output: parts.join(''),
        images,
        data: {
          path: rel,
          width: shot.width,
          height: shot.height,
          scale: shot.scale,
          screenWidth: shot.screenWidth,
          screenHeight: shot.screenHeight,
          backend: shot.backend,
          bytes,
        },
      };
    },
  };

  const actTool: Tool = {
    risk: 'medium',
    schema: {
      name: 'computer.act',
      description:
        '在用户桌面上执行鼠标/键盘动作。actions 是字符串数组，每个元素一行命令，按顺序执行：' +
        '`click x y [left|right|middle] [xN]`、`double x y`、`move x y`、`drag x1 y1 x2 y2`、' +
        '`scroll x y dx dy`（dy>0 向下滚）、`type "文本"`、`press ctrl+l`（组合键用 + 连接）、`wait 500`（毫秒）、' +
        '`open "应用/网址/路径"`。坐标是 computer.screen 截图的像素坐标（左上角 0,0）。' +
        '动手前会先校验全部命令，任意一条不合法则一条都不执行；执行后请再 computer.screen 确认效果。',
      parameters: {
        type: 'object',
        properties: {
          actions: {
            type: 'array',
            items: { type: 'string' },
            description: '按顺序执行的命令行，例如 ["click 320 240", "type \\"hello\\"", "press enter"]',
          },
        },
        required: ['actions'],
      },
    },
    async run(args: Record<string, unknown>, ctx: ToolContext) {
      const cfg = opts.config();
      if (!cfg.enabled) return { ok: false, output: '桌面操作已在配置中关闭（GUYS_COMPUTER=0）。' };
      const lines = actionsOf(args);
      if (lines.length === 0) {
        return { ok: false, output: '没有可执行的动作：actions 需要至少一条命令行。' };
      }
      // 先整体校验：解析失败就一条都不执行，避免做了一半的界面状态
      const commands: ComputerCommand[] = [];
      for (let i = 0; i < lines.length; i++) {
        try {
          commands.push(parseComputerCommand(lines[i]!));
        } catch (err) {
          return {
            ok: false,
            output:
              `第 ${i + 1} 条命令解析失败：「${lines[i]}」→ ${(err as Error).message}。所有动作都没有执行。\n` +
              '可用写法：click x y [left|right|middle] [xN] / double x y / move x y / drag x1 y1 x2 y2 / ' +
              'scroll x y dx dy / type "文本" / press ctrl+l / wait 500 / open "目标"',
          };
        }
      }
      const formatted = commands.map(formatComputerCommand);

      if (cfg.dryRun) {
        return {
          ok: true,
          output: `试运行（dry-run）：已校验 ${formatted.length} 条动作，但没有真正操作鼠标键盘：\n${formatted.map((l) => `- ${l}`).join('\n')}`,
          data: { dryRun: true, actions: formatted, backend: 'dry-run' },
        };
      }

      try {
        const res = await driver.act(commands, latestShot);
        return {
          ok: true,
          output: `已执行 ${res.executed.length} 条动作（${res.backend}）：\n${res.executed.map((l) => `- ${l}`).join('\n')}\n请调用 computer.screen 截图确认效果。`,
          data: { backend: res.backend, actions: res.executed, dryRun: false },
        };
      } catch (err) {
        const msg = err instanceof ComputerError ? err.message : (err as Error).message;
        return { ok: false, output: `桌面操作失败：${msg}` };
      }
    },
  };

  return [screenTool, actTool];
}

/** 截图落盘路径：默认 .computer/screens/；只读工作区退到系统临时目录（观察不该被写权限卡住） */
function shotPath(ctx: ToolContext, raw: string, seq: number): { abs: string; rel: string; note?: string } {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const name = `shot-${stamp}-${seq}.png`;
  const custom = raw && !isAbsolute(raw) ? resolve(ctx.workspace, raw) : null;
  if (isAbsolute(raw)) {
    const guard = new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
    guard.assert(raw, 'write');
    mkdirSync(dirname(raw), { recursive: true });
    return { abs: raw, rel: raw };
  }
  const abs = custom ?? resolve(ctx.workspace, '.computer', 'screens', name);
  try {
    const guard = new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile });
    guard.assert(abs, 'write');
    mkdirSync(dirname(abs), { recursive: true });
    return { abs, rel: relative(ctx.workspace, abs) };
  } catch (err) {
    if (ctx.fsProfile === 'read-only') {
      const fallback = resolve(tmpdir(), 'guys-computer', name);
      mkdirSync(dirname(fallback), { recursive: true });
      return { abs: fallback, rel: fallback, note: '工作区只读，截图落在系统临时目录' };
    }
    throw err;
  }
}

/** 默认截图目录只保留最近 40 张，防止一次长会话把工作区塞满（只动我们自己命名的 shot-*.png） */
function pruneScreens(dir: string, keep = 40): void {
  try {
    const files = readdirSync(dir)
      .filter((f) => /^shot-.*\.png$/.test(f))
      .sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      rmSync(resolve(dir, f), { force: true });
    }
  } catch {
    // 清理失败不影响截图本身
  }
}

/** 给测试 / 诊断：检查某路径是否存在且像 PNG（不读整个文件） */
export function isPngFile(file: string): boolean {
  try {
    if (!existsSync(file) || statSync(file).size < 32) return false;
    const head = readFileSync(file).subarray(0, 8);
    return head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  } catch {
    return false;
  }
}