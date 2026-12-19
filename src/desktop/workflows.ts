/**
 * 保存的工作流（移植自 OpenSky 的 app/workflows.js）。
 *
 * 文本命令：
 *   save workflow find-text ["find on page","type {{query}}"]
 *   run workflow find-text with ferry tickets
 *   run workflow select-view {"section":"Reports","heading":"Overview"}
 *   list workflows
 *   delete workflow find-text
 *
 * 步骤支持：任意本地命令（type / scroll / open / press / click 等）、`wait`、`wait for <控件名>`（最多等 4 秒）、
 * `expect <控件名>`（查一次）、`click <控件名>`（按无障碍控件名定位并点击）。
 * 输入占位符 `{{name}}` 只能出现在 type / click / wait for / expect 的文字里，且必须独占整段文本。
 * 回放时敏感步骤一律走审批（保存的序列可能跨会话存在，不能沿用之前的免审批）。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { local, validateSteps, withoutCommandPrefix, MAX_STEPS, type DesktopStep } from './commands.js';
import { findLabel, hit, type ControlItem } from './controls.js';

export const request = (text: string): string => withoutCommandPrefix(text.trim());

export function managesWorkflows(text: string): boolean {
  return /^(?:(?:save|delete)\s+workflow|list\s+workflows)\b/i.test(request(text));
}

export function isWorkflow(text: string): boolean {
  return managesWorkflows(text) || /^run\s+workflow\b/i.test(request(text));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Check the workflow JSON.');
  }
}

export interface CompiledWorkflow {
  steps: DesktopStep[];
  fields: string[];
}

/** 把保存的步骤行编译成步骤数组；占位符收集到 fields */
export function compileWorkflow(lines: unknown, platform: NodeJS.Platform | string = process.platform): CompiledWorkflow {
  if (!Array.isArray(lines) || !lines.length || lines.length > MAX_STEPS) {
    throw new Error('Expected 1–' + MAX_STEPS + ' workflow steps.');
  }
  const fields = new Set<string>();
  const steps = lines.map((line: unknown) => {
    if (typeof line !== 'string' || line.length > 5000) throw new Error('Expected a local command.');
    const command = line.trim();
    if (/^wait$/i.test(command)) return { action: 'wait' } as DesktopStep;
    const target = /^(click|wait for|expect) (.+)$/i.exec(command);
    const step: DesktopStep = target
      ? { action: target[1]!.toLowerCase(), text: target[2]!.trim() }
      : (local(command, 'auto', platform) ?? (undefined as unknown as DesktopStep));
    if (!step) throw new Error('Unknown workflow step.');
    const field = /^\{\{([a-z][a-z0-9_]{0,31})\}\}$/i.exec(step.text || '');
    if (field && (target || step.action === 'type')) {
      fields.add(field[1]!);
      step.field = field[1]!;
    } else if (step.action === 'type' || /[{}]/.test(line)) {
      throw new Error('Use a separate input such as type {{query}}.');
    }
    if (!target) validateSteps([step], platform);
    return step;
  });
  return { steps, fields: [...fields] };
}

/** 把用户给的输入绑定到工作流字段；值只能填进它指定的文本字段 */
export function bindWorkflow(
  compiled: CompiledWorkflow,
  argument: string | undefined,
  single: string | undefined,
): DesktopStep[] {
  const { steps, fields } = compiled;
  const inputs: unknown = single
    ? fields.length === 1
      ? { [fields[0]!]: single }
      : null
    : argument
      ? parseJson(argument)
      : {};
  const record = inputs as Record<string, unknown> | null;
  if (
    !record ||
    Array.isArray(record) ||
    typeof record !== 'object' ||
    Object.keys(record).length !== fields.length ||
    fields.some(
      (k) =>
        !Object.hasOwn(record, k) || typeof record[k] !== 'string' || !(record[k] as string).trim() || (record[k] as string).length > 5000,
    )
  ) {
    throw new Error(fields.length ? 'Expected inputs · ' + fields.join(', ') : 'This workflow takes no inputs.');
  }
  // 先解析命令再填值：值只能进它指定的文字字段
  return steps.map(({ field, ...step }) => {
    const out: DesktopStep = { ...step };
    if (field) out.text = record[field] as string;
    if (['click', 'wait for', 'expect'].includes(out.action) && out.text != null && (!out.text.trim() || out.text.length > 96)) {
      throw new Error('Expected a control name up to 96 characters.');
    }
    return out;
  });
}

/** 原子写 workflows.json（同目录临时文件 + rename，0600） */
export function saveWorkflowFile(file: string, workflows: Record<string, unknown>): void {
  const next = file + '.' + randomUUID();
  try {
    writeFileSync(next, JSON.stringify(workflows), { mode: 0o600, flag: 'wx' });
    renameSync(next, file);
  } finally {
    rmSync(next, { force: true });
  }
}

export interface WorkflowReplayHost {
  /** 当前前台窗口的可交互控件（0–1000 坐标） */
  map(): Promise<ControlItem[]>;
  /** 核对控件仍然存在且未变 */
  matches(item: ControlItem): Promise<boolean>;
  /** 执行单个普通步骤（内部处理审批、接管检测、截图验证）；返回是否通过验证（unverified=false 表示通过） */
  runStep(step: DesktopStep): Promise<{ ok: boolean; unverified: boolean }>;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Cancelled');
}

/** 回放已绑定的步骤。返回 OpenSky 的结束语："Workflow complete" 或 "No visible change. Workflow paused." */
export async function replayWorkflow(steps: DesktopStep[], host: WorkflowReplayHost): Promise<string> {
  const { signal } = host;
  const sleep = host.sleep ?? defaultSleep;
  let expectedWindow: string | undefined;
  let unverified = false;
  const checkWindow = (items: ControlItem[]) => {
    if (expectedWindow && items.some((item) => item.target.window !== expectedWindow)) {
      throw new Error('The active window changed.');
    }
  };
  const pause = async (ms: number) => {
    checkSignal(signal);
    await sleep(ms);
    checkSignal(signal);
  };
  for (const step of steps) {
    checkSignal(signal);
    if (step.action === 'wait') {
      await pause(400);
      continue;
    }
    if (step.action === 'label') {
      // 标注步骤本身没有可见变化要求，直接交给执行器（不设 expectedWindow 检查）
    }
    const waiting = step.action === 'wait for';
    const expect = step.action === 'expect';
    if (waiting || expect) {
      const until = Date.now() + 4000;
      for (;;) {
        checkSignal(signal);
        const items = await host.map();
        checkSignal(signal);
        checkWindow(items);
        const item = findLabel(items, { label: step.text });
        if (item) {
          if (!(await host.matches(item))) throw new Error('The workflow target changed.');
          checkSignal(signal);
          expectedWindow ??= item.target.window;
          break;
        }
        if (!waiting || Date.now() >= until) throw new Error('Expected one matching control in the active window.');
        await pause(150);
      }
      continue;
    }
    if (step.action === 'label') {
      const res = await host.runStep(step);
      if (res.unverified) {
        unverified = true;
        break;
      }
      continue;
    }
    const named = step.action === 'click' && Boolean(step.text);
    let actual = step;
    if (named || expectedWindow) {
      const items = await host.map();
      checkSignal(signal);
      checkWindow(items);
      if (expectedWindow && !items.length) throw new Error('The active window changed.');
      expectedWindow = undefined;
      if (named) {
        const item = findLabel(items, { label: step.text });
        if (!item || hit(items, item.x, item.y) !== item) {
          throw new Error('Expected one matching control in the active window.');
        }
        if (!(await host.matches(item))) throw new Error('The workflow target changed.');
        checkSignal(signal);
        actual = { action: 'click', x: item.x, y: item.y };
      }
    }
    const res = await host.runStep(actual);
    if (res.unverified) {
      unverified = true;
      break;
    }
  }
  checkSignal(signal);
  return unverified ? 'No visible change. Workflow paused.' : 'Workflow complete';
}

export interface WorkflowOptions {
  /** 存放 workflows.json 的目录 */
  directory: string;
  /** 语音输入：禁止保存/删除，尾部标点去掉 */
  voice?: boolean;
  platform?: NodeJS.Platform | string;
  /** 回放宿主；list/save/delete 不需要 */
  replay?: WorkflowReplayHost;
}

export function workflowsFile(directory: string): string {
  return join(directory, 'workflows.json');
}

export function readWorkflows(directory: string): Record<string, unknown> {
  const file = workflowsFile(directory);
  if (!existsSync(file)) return {};
  const data = parseJson(readFileSync(file, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Check the saved workflows.');
  return data as Record<string, unknown>;
}

export function listWorkflows(directory: string): string[] {
  return Object.keys(readWorkflows(directory)).sort();
}

/** 解析并执行一条工作流命令（save / delete / run / list） */
export async function workflow(text: string, options: WorkflowOptions): Promise<string> {
  const { directory, voice } = options;
  const platform = options.platform ?? process.platform;
  const line = voice ? request(text).replace(/[.?!。]+$/u, '').trimEnd() : request(text);
  mkdirSync(directory, { recursive: true });
  const file = workflowsFile(directory);
  const workflows = readWorkflows(directory);
  if (/^list\s+workflows(?:,?\s+please)?$/i.test(line)) {
    return Object.keys(workflows).sort().join(', ') || 'No saved workflows';
  }
  const match = /^(save|delete|run)\s+workflow\s+([a-z][a-z0-9 -]*?)(?: (?:with (.+)|([\[{].*)))?$/i.exec(line);
  if (!match) throw new Error('Check the workflow name and arguments.');
  const operation = match[1]!;
  const words = match[2]!;
  const single = match[3];
  const argument = match[4];
  const verb = operation.toLowerCase();
  if (voice && verb !== 'run') throw new Error('Type changes to saved workflows in the bar.');
  const name = words.trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(name)) {
    throw new Error('Use a short workflow name with letters, numbers or hyphens.');
  }
  const exists = Object.hasOwn(workflows, name);
  if (verb === 'save') {
    if (exists) throw new Error('This workflow already exists.');
    const definition = parseJson(argument ?? '');
    const compiled = compileWorkflow(definition, platform);
    workflows[name] = definition;
    saveWorkflowFile(file, workflows);
    return 'Saved ' + [name, ...compiled.fields].join(' · ');
  }
  if (!exists) throw new Error('Workflow not found.');
  if (verb === 'delete') {
    if (single || argument) throw new Error('Specify only a workflow name.');
    delete workflows[name];
    saveWorkflowFile(file, workflows);
    return 'Deleted ' + name;
  }
  const bound = bindWorkflow(compileWorkflow(workflows[name], platform), argument, single);
  if (!options.replay) throw new Error('Workflow replay host is not configured.');
  return replayWorkflow(bound, options.replay);
}