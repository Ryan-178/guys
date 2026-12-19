/**
 * desktop.act：OpenSky 风格的桌面动作工具（0–1000 归一化坐标，1–8 步/次）。
 *
 * 和 computer.act 的区别：坐标是 0–1000 的归一化网格（不依赖截图像素尺寸），动作集多了
 * label / box / line 标注、copy_region 复制区域、record 录屏、wait、以及按应用名 open；
 * 每一步之后做可见变化检测，没变化会提示模型「不要重复同一动作也不要假定成功」。
 */
import type { Tool, ToolContext } from '../types.js';
import { desktopToolSchema, validateSteps, type DesktopStep } from '../desktop/commands.js';
import { describeStep } from '../desktop/controller.js';
import type { DesktopRouter } from '../desktop/router.js';
import { ComputerError } from '../runtime/computer.js';

export interface DesktopToolOptions {
  router: () => DesktopRouter;
  platform?: NodeJS.Platform | string;
}

export function createDesktopTools(opts: DesktopToolOptions): Tool[] {
  const actTool: Tool = {
    risk: 'medium',
    schema: {
      name: 'desktop.act',
      description:
        '在用户桌面上执行 1–8 个有序动作（OpenSky 风格，坐标一律是 0–1000 的归一化网格，左上角 (0,0)、右下角 (1000,1000)）。' +
        '动作：open（打开应用/文件夹，如 chrome、calculator、files、downloads…）、move、click、double_click、right_click、' +
        'scroll（dy 正数向下，|dy|≤3000）、press（如 primary+t、ctrl+l、enter）、type（字面输入）、' +
        'label/box/line（在屏幕上画标注，标完用自然语言向用户说明）、copy_region（按 x,y,w,h 截取区域并复制到剪贴板）、' +
        'record（录屏 1–15 秒）、wait。动作前先 computer.screen 看一眼；批内每个动作后会自动比对截图，' +
        '没看到可见变化时剩余动作会被跳过——不要重复同一输入或假定成功，先重新截图确认。',
      parameters: desktopToolSchema(opts.platform ?? process.platform) as unknown as Record<string, unknown>,
    },
    async run(args: Record<string, unknown>, _ctx: ToolContext) {
      const router = opts.router();
      if (!router.enabled) return { ok: false, output: '桌面操作已在配置中关闭（GUYS_DESKTOP=0 / GUYS_COMPUTER=0）。' };
      const rawSteps = args.steps;
      if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
        return { ok: false, output: '没有可执行的步骤：steps 需要至少 1 个动作对象。' };
      }
      const steps: DesktopStep[] = [];
      try {
        for (let i = 0; i < rawSteps.length; i++) {
          const raw = rawSteps[i];
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Unsupported action');
          steps.push({ ...(raw as DesktopStep) });
        }
        validateSteps(steps, router.platform);
      } catch (err) {
        return {
          ok: false,
          output:
            `步骤校验失败：${(err as Error).message}。所有动作都没有执行。` +
            '\n可用 action：open / move / click / double_click / right_click / scroll / press / type / label / box / line / copy_region / record / wait；' +
            'x/y/w/h 为 0–1000 的数字；每批 1–8 步。',
        };
      }
      const planned = steps.map(describeStep);
      if (router.config.dryRun) {
        return {
          ok: true,
          output: `试运行（dry-run）：已校验 ${steps.length} 步但未执行：\n${planned.map((l) => `- ${l}`).join('\n')}`,
          data: { dryRun: true, planned },
        };
      }
      try {
        const res = await router.runToolSteps(steps);
        const lines: string[] = [];
        lines.push(`已执行 ${res.executed.length}/${steps.length} 步：`);
        for (const s of res.executed) lines.push(`- ${describeStep(s)}`);
        for (const a of res.artifacts ?? []) {
          if (a.path) lines.push(`产物：${a.path}`);
        }
        if (res.messages.length) lines.push(...res.messages.map((m) => `验证：${m}`));
        if (res.unverified) lines.push('屏幕上没有看到预期变化：不要重复同一动作或假定成功；先 computer.screen 重新确认当前界面。');
        return {
          ok: true,
          output: lines.join('\n'),
          data: {
            executed: res.executed.map(describeStep),
            unverified: res.unverified,
            artifacts: res.artifacts,
            messages: res.messages,
          },
        };
      } catch (err) {
        const msg = err instanceof ComputerError ? err.message : (err as Error).message;
        return { ok: false, output: `桌面操作失败：${msg}` };
      }
    },
  };
  return [actTool];
}
/** 随 computer 提示词一起注入的 desktop.act 使用说明 */
export function desktopPrompt(): string {
  return [
    '',
    '## desktop.act（OpenSky 风格桌面动作）',
    '- 坐标是 0–1000 的归一化网格（左上 (0,0)，右下 (1000,1000)），和 computer.screen 截图像素坐标不同，注意别混用。',
    '- 每批 1–8 步有序动作；常用：open 应用名（chrome/calculator/files/downloads…）、click/double_click/right_click、scroll(dy 正数向下)、press 快捷键（primary 在 macOS 是 ⌘、其他平台是 Ctrl）、type、label/box/line 标注、copy_region 截取区域、record 1–15 秒、wait。',
    '- 想「指给用户看」时用 label/box/line 在目标处标注，再用一句话说明；不要只说「在左上角」这类模糊方位。',
    '- 每个动作后会自动对比截图：若提示 No visible change，说明界面没反应——不要重复同一输入，也不要假定成功，先 computer.screen 重新观察。',
  ].join('\n');
}
