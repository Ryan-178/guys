import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Tool, ToolContext } from '../types.js';
import { argNumber, argString } from './registry.js';
import { FsGuard } from '../kernel/fsguard.js';
import {
  applyOps,
  emptyProject,
  inspectProject,
  listProjects,
  loadProject,
  projectDuration,
  projectFile,
  renderProject,
  saveProject,
  sanitizeName,
  type EditProject,
} from '../kernel/editing.js';
import type { LocalAsr } from '../voice/local-asr.js';

/**
 * 剪辑工具：让模型「用坐标和秒数剪片」，而不是背 ffmpeg 滤镜。
 *
 * 省 token 的三条约定：
 * 1. 工程在磁盘上，上下文里只留一句 `edit.open` 的摘要；
 * 2. 每次只发增量 ops（`["trim","c2",1.5]` 这种），不重发整条时间线；
 * 3. inspect 输出是紧凑文本（每片段一行），不带 JSON 括号和重复字段名。
 */

export interface EditToolsOptions {
  /** 数据目录下的工程根（默认 getter 指向 workspace 由工具内部取） */
  asr: () => LocalAsr | undefined;
}

function projectOf(ctx: ToolContext, name: string): EditProject | undefined {
  return loadProject(ctx.workspace, name);
}

function openOrCreate(ctx: ToolContext, name: string, args: Record<string, unknown>, reset: boolean): EditProject {
  if (!reset) {
    const existing = projectOf(ctx, name);
    if (existing) return existing;
  }
  return emptyProject(name, {
    width: argNumber(args, 'width', 1280),
    height: argNumber(args, 'height', 720),
    fps: argNumber(args, 'fps', 30),
  });
}

function guardWrite(ctx: ToolContext, abs: string): void {
  new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile }).assert(abs, 'write');
  mkdirSync(dirname(abs), { recursive: true });
}

function guardRead(ctx: ToolContext, abs: string): void {
  new FsGuard({ workspace: ctx.workspace, profile: ctx.fsProfile }).assert(abs, 'read');
}

function absIn(ctx: ToolContext, p: string): string {
  return isAbsolute(p) ? p : resolve(ctx.workspace, p);
}

function summary(p: EditProject, note: string): string {
  const total = projectDuration(p);
  const counts = p.tracks.filter((t) => t.elements.length).map((t) => `${t.id}:${t.elements.length}`);
  return `${note}\n${inspectProject(p)}\n${p.width}×${p.height} · ${total.toFixed(2)}s · 片段 ${counts.join(' ') || '0'}`;
}

export function createEditTools(opts: EditToolsOptions): Tool[] {
  const open: Tool = {
    risk: 'low',
    schema: {
      name: 'edit.open',
      description:
        '打开或新建一个剪辑工程（时间线存在 workspace/edit/<名字>.json）。已存在则直接载入，不会清空。' +
        '新建时默认 1280×720@30、三条轨道 V1（主画面）/ T1（文字）/ A1（音频）。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '工程名（也是文件名），缺省 project' },
          width: { type: 'number', description: '画布宽，默认 1280' },
          height: { type: 'number', description: '画布高，默认 720' },
          fps: { type: 'number', description: '帧率，默认 30' },
          reset: { type: 'boolean', description: 'true 则重建同名工程（会清空时间线）' },
        },
      },
    },
    async run(args, ctx) {
      const name = sanitizeName(argString(args, 'name', 'project') || 'project');
      const reset = args.reset === true;
      const existed = Boolean(projectOf(ctx, name));
      const project = openOrCreate(ctx, name, args, reset);
      const file = projectFile(ctx.workspace, project.name);
      guardWrite(ctx, file);
      saveProject(ctx.workspace, project);
      return {
        ok: true,
        output: summary(project, existed && !reset ? `已载入工程 ${name}` : `已新建工程 ${name}`) + `\n文件：${relative(ctx.workspace, file)}`,
        data: { project: project.name, file: relative(ctx.workspace, file) },
      };
    },
  };

  const apply: Tool = {
    risk: 'medium',
    schema: {
      name: 'edit.apply',
      description:
        '对时间线发一批增量操作（一次最多 40 条，原子生效：任一条失败则整批不落盘）。\n' +
        '对象写法：{"op":"trim","id":"c2","dur":3}；数组简写更省 token：["trim","c2",3]。\n' +
        '支持：add(加素材) / text(加字) / trim(改入点或时长) / move(挪位置) / split(切一刀) / rm(删) / ' +
        'speed(变速) / vol(音量) / fade(淡入淡出) / mute(静音) / bgm(循环配乐) / subs(挂字幕) / clear(清空) / size(改画布)。\n' +
        '数组参数顺序：["add",轨道,文件,起点,in?,时长?] ["text",文字,起点,时长,字号?,颜色?] ["trim",id,in?,时长?] ' +
        '["move",id,起点] ["split",id,切点] ["rm",id] ["speed",id,倍率] ["vol",id,音量] ["fade",id,淡入,淡出] ' +
        '["bgm",文件,音量?] ["subs",字幕文件] ["clear",轨道?]。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: '工程名，缺省 project' },
          ops: { type: 'array', description: '操作数组', items: { type: 'object' } },
        },
        required: ['ops'],
      },
    },
    async run(args, ctx) {
      const name = sanitizeName(argString(args, 'project', 'project') || 'project');
      const current = projectOf(ctx, name) ?? emptyProject(name);
      const ops = Array.isArray(args.ops) ? (args.ops as unknown[]) : [];
      if (!ops.length) return { ok: false, output: '错误：ops 不能为空。' };
      let next: EditProject;
      try {
        next = applyOps(current, ops);
      } catch (err) {
        return { ok: false, output: `未改动：${(err as Error).message}` };
      }
      // 素材存在性先验：避免渲染到最后才发现路径错
      const missing: string[] = [];
      for (const track of next.tracks) {
        for (const el of track.elements) {
          if (el.kind === 'text' || !el.src) continue;
          const abs = absIn(ctx, el.src);
          try {
            guardRead(ctx, abs);
          } catch (err) {
            missing.push(`${el.id}: ${(err as Error).message}`);
            continue;
          }
          if (!existsSync(abs)) missing.push(`${el.id}: 文件不存在 ${el.src}`);
        }
      }
      if (missing.length) return { ok: false, output: `未改动（素材有问题）：\n${missing.slice(0, 6).join('\n')}` };
      const file = projectFile(ctx.workspace, next.name);
      guardWrite(ctx, file);
      saveProject(ctx.workspace, next);
      return {
        ok: true,
        output: summary(next, `已应用 ${ops.length} 条操作`),
        data: { project: next.name, ops: ops.length, duration: projectDuration(next) },
      };
    },
  };

  const inspect: Tool = {
    risk: 'low',
    schema: {
      name: 'edit.inspect',
      description: '看当前时间线的紧凑视图（每片段一行：id、素材、起止、入点、变速、音量）。改片前先看它，不要凭记忆。',
      parameters: {
        type: 'object',
        properties: { project: { type: 'string', description: '工程名，缺省 project；传 * 列出所有工程' } },
      },
    },
    async run(args, ctx) {
      const name = argString(args, 'project', 'project') || 'project';
      if (name === '*') {
        const names = listProjects(ctx.workspace);
        return { ok: true, output: names.length ? `工程：${names.join('、')}` : '还没有工程：先 edit.open。' };
      }
      const project = projectOf(ctx, sanitizeName(name));
      if (!project) return { ok: false, output: `没有工程 ${name}：先 edit.open。` };
      return { ok: true, output: inspectProject(project), data: { duration: projectDuration(project) } };
    },
  };

  const render: Tool = {
    risk: 'high',
    schema: {
      name: 'edit.render',
      description:
        '把时间线渲染成 mp4（服务端编译 ffmpeg，模型不写滤镜）。默认 1280×720 / 工程分辨率；preview=true 出 640×360 快速预览。' +
        '渲染前会校验素材与字幕文件，失败会指出具体片段。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: '工程名，缺省 project' },
          out: { type: 'string', description: '输出路径（相对工作区），默认 out/<工程名>.mp4' },
          preview: { type: 'boolean', description: 'true 出低清快剪预览' },
          subtitles: { type: 'string', description: '临时覆盖字幕文件（srt/vtt），不写回工程' },
        },
      },
    },
    async run(args, ctx) {
      const name = sanitizeName(argString(args, 'project', 'project') || 'project');
      const project = projectOf(ctx, name);
      if (!project) return { ok: false, output: `没有工程 ${name}：先 edit.open 再 add。` };
      if (!projectDuration(project)) return { ok: false, output: '时间线是空的：先 add 片段。' };
      const preview = args.preview === true;
      const rawOut = argString(args, 'out', '').trim() || `out/${project.name}${preview ? '-preview' : ''}.mp4`;
      const abs = absIn(ctx, rawOut);
      try {
        guardWrite(ctx, abs);
      } catch (err) {
        return { ok: false, output: `错误：${(err as Error).message}` };
      }
      const subs = argString(args, 'subtitles', '').trim();
      if (subs && !existsSync(absIn(ctx, subs))) return { ok: false, output: `字幕文件不存在：${subs}` };
      if (project.subs && !existsSync(absIn(ctx, project.subs.path))) {
        return { ok: false, output: `工程字幕文件不存在：${project.subs.path}（可用 subs 重新挂，或 clear 清掉）` };
      }
      ctx.report(`渲染 ${project.name}…`);
      try {
        const { plan } = await renderProject(project, {
          out: abs,
          workspace: ctx.workspace,
          preview,
          subtitles: subs || undefined,
          signal: ctx.signal,
          onProgress: (line) => ctx.report(line.slice(0, 120)),
        });
        const size = existsSync(abs) ? statSync(abs).size : 0;
        return {
          ok: true,
          output: `已渲染 ${relative(ctx.workspace, abs)} · ${plan.duration.toFixed(2)}s · ${(size / 1024 / 1024).toFixed(1)}MB · ${plan.inputs} 路输入${plan.hasAudio ? ' · 含音轨' : ' · 无音轨'}`,
          data: { file: relative(ctx.workspace, abs), duration: plan.duration, bytes: size },
        };
      } catch (err) {
        return { ok: false, output: `渲染失败：${(err as Error).message}` };
      }
    },
  };

  const caption: Tool = {
    risk: 'medium',
    schema: {
      name: 'edit.caption',
      description:
        '本地转写（FunASR，离线不上传）并挂到工程：给一个音视频文件，生成 srt 写进 workspace，同时把 subs 挂到时间线。' +
        '要「逐句改字幕」时用 textOps=true，把每句变成 T1 上的文字片段。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '音视频文件（相对工作区或绝对路径）' },
          project: { type: 'string', description: '要挂字幕的工程，缺省 project；不传 project 且 asText=false 时只出 srt' },
          srt: { type: 'string', description: '字幕输出路径，默认 subs/<文件名>.srt' },
          textOps: { type: 'boolean', description: 'true 则把每句转成文字片段（不用字幕滤镜，可逐句调样式）' },
          attach: { type: 'boolean', description: '是否写回工程，默认 true' },
        },
        required: ['file'],
      },
    },
    async run(args, ctx) {
      const raw = argString(args, 'file').trim();
      if (!raw) return { ok: false, output: '错误：file 不能为空。' };
      const abs = absIn(ctx, raw);
      try {
        guardRead(ctx, abs);
      } catch (err) {
        return { ok: false, output: `错误：${(err as Error).message}` };
      }
      if (!existsSync(abs)) return { ok: false, output: `文件不存在：${raw}` };
      const asr = opts.asr();
      if (!asr) return { ok: false, output: '本地 ASR 未启用（GUYS_ASR_LOCAL=0）。' };
      ctx.report('本地转写中…');
      let result;
      try {
        result = await asr.transcribe(abs, { signal: ctx.signal, onProgress: (l) => ctx.report(l) });
      } catch (err) {
        return { ok: false, output: `转写失败：${(err as Error).message}` };
      }
      const srtPath = argString(args, 'srt', '').trim() || `subs/${raw.replace(/\.[^.]+$/, '').split(/[\\/]/).pop() ?? 'audio'}.srt`;
      const srtAbs = absIn(ctx, srtPath);
      try {
        guardWrite(ctx, srtAbs);
      } catch (err) {
        return { ok: false, output: `错误：${(err as Error).message}` };
      }
      const { writeFileSync } = await import('node:fs');
      writeFileSync(srtAbs, result.srt, 'utf8');

      const attach = args.attach !== false;
      let tail = '';
      if (attach) {
        const name = sanitizeName(argString(args, 'project', 'project') || 'project');
        const project = projectOf(ctx, name) ?? emptyProject(name);
        if (args.textOps === true) {
          const ops = result.segments.map((s) => ({ op: 'text', text: s.text, at: s.startMs / 1000, dur: Math.max(0.4, (s.endMs - s.startMs) / 1000) }));
          const next = applyOps(project, ops.slice(0, 200));
          guardWrite(ctx, projectFile(ctx.workspace, next.name));
          saveProject(ctx.workspace, next);
          tail = `\n已写成 ${ops.length} 条文字片段 → ${next.name}`;
        } else {
          project.subs = { path: srtPath, offset: 0 };
          project.updatedAt = Date.now();
          guardWrite(ctx, projectFile(ctx.workspace, project.name));
          saveProject(ctx.workspace, project);
          tail = `\n已挂到工程 ${project.name}`;
        }
      }
      const head = result.segments.slice(0, 3).map((s) => `${(s.startMs / 1000).toFixed(2)}s ${s.text}`).join('\n');
      return {
        ok: true,
        output: `转写完成：${result.segments.length} 句 · ${result.audioSeconds.toFixed(2)}s 音频 · ${result.elapsed}s 耗时（FunASR/${result.model}）\n字幕：${srtPath}${tail}\n${head}${result.segments.length > 3 ? '\n…' : ''}`,
        data: { srt: srtPath, segments: result.segments.length, text: result.text },
      };
    },
  };

  return [open, apply, inspect, render, caption];
}