import type { Tool } from '../types.js';
import { argNumber, argString } from './registry.js';
import type { BackgroundTasks, BackgroundTask } from '../runtime/background.js';

function line(t: BackgroundTask): string {
  const age = Math.round((Date.now() - t.startedAt) / 1000);
  return `${t.id}  [${t.state}]  ${t.command.slice(0, 120)}${t.description ? ` — ${t.description}` : ''}  (${age}s)`;
}

/**
 * 后台任务工具：查看 / 读取输出 / 终止。
 * 与 shell.run(background:true) 配套；完成时 Worker 会收到自动通知，不需要轮询。
 */
export function createBackgroundTools(getBackground: () => BackgroundTasks | undefined): Tool[] {
  const listTool: Tool = {
    risk: 'low',
    schema: {
      name: 'shell.list',
      description: '列出当前任务启动的后台命令（id、状态、命令、已运行时间）。',
      parameters: { type: 'object', properties: {} },
    },
    async run(_args, ctx) {
      const bg = getBackground();
      const items = bg?.list(ctx.task.id) ?? [];
      if (!items.length) return { ok: true, output: '当前没有后台任务。' };
      return { ok: true, output: items.map(line).join('\n'), data: { count: items.length } };
    },
  };

  const outputTool: Tool = {
    risk: 'low',
    schema: {
      name: 'shell.output',
      description:
        '读取后台命令的输出和状态。默认立即返回；带 waitMs（最多 600000）则最多等这么久直到它结束。结束的后台任务也会自动通知，不需要反复轮询。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'shell.run(background:true) 返回的后台任务 id' },
          waitMs: { type: 'number', description: '最多等待多少毫秒（可选，默认 0 立即返回）' },
        },
        required: ['id'],
      },
    },
    async run(args, ctx) {
      const bg = getBackground();
      if (!bg) return { ok: false, output: '后台任务池不可用' };
      const id = argString(args, 'id') || argString(args, 'taskId') || argString(args, 'task_id');
      if (!id) return { ok: false, output: '缺少 id 参数' };
      const waitMs = Math.max(0, Math.min(600_000, argNumber(args, 'waitMs', 0)));
      const probe = bg.get(id);
      if (!probe) return { ok: false, output: `找不到后台任务 ${id}（用 shell.list 查看当前任务的后台命令）` };
      if (probe.taskId !== ctx.task.id) return { ok: false, output: `后台任务 ${id} 不属于当前任务` };
      const task = waitMs > 0 ? await bg.wait(id, waitMs) : probe;
      if (!task) return { ok: false, output: `找不到后台任务 ${id}` };
      const out = bg.readOutput(id);
      const head = `${id} [${task.state}] exit=${task.exitCode ?? '—'} · ${task.command}`;
      const body = out.trim() ? out.trim() : '（还没有输出）';
      return {
        ok: task.state === 'done' || task.state === 'running',
        output: `${head}\n--- output ---\n${body}`,
        data: { id, state: task.state, exitCode: task.exitCode ?? null },
      };
    },
  };

  const stopTool: Tool = {
    risk: 'low',
    schema: {
      name: 'shell.stop',
      description: '终止一个还在运行的后台命令（整个进程组/进程树）。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '后台任务 id' } },
        required: ['id'],
      },
    },
    async run(args, ctx) {
      const bg = getBackground();
      if (!bg) return { ok: false, output: '后台任务池不可用' };
      const id = argString(args, 'id') || argString(args, 'taskId');
      const task = id ? bg.get(id) : undefined;
      if (!task) return { ok: false, output: `找不到后台任务 ${id ?? ''}` };
      if (task.taskId !== ctx.task.id) return { ok: false, output: `后台任务 ${id} 不属于当前任务` };
      if (task.state !== 'running') return { ok: true, output: `${id} 已经结束（${task.state}），无需终止。` };
      bg.stop(id);
      return { ok: true, output: `已终止后台任务 ${id}（${task.command}）` };
    },
  };

  return [listTool, outputTool, stopTool];
}