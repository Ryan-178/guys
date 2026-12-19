import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyOps,
  buildSrt,
  cuesToTextOps,
  emptyProject,
  inspectProject,
  parseSrt,
  planRender,
  probeMedia,
  projectDuration,
  renderProject,
  sanitizeName,
} from '../src/kernel/editing.js';
import { applyPunctuation, approximateSegments, LocalAsr, localAsrConfigFromEnv, SIDECAR_SOURCE } from '../src/voice/local-asr.js';
import { createEditTools } from '../src/tools/edit.js';
import { createAsrTools } from '../src/tools/asr.js';
import { Asr } from '../src/voice/asr.js';
import { baseRisk } from '../src/agent/policy.js';
import type { Task, ToolContext } from '../src/types.js';

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'guys-edit-test-'));
}

function fakeCtx(workspace: string): ToolContext {
  const task = { id: 't1', goal: 'edit', workspace, status: 'running' } as unknown as Task;
  return {
    task,
    workspace,
    signal: new AbortController().signal,
    report: () => {},
  };
}

/** 2 秒测试源：左边纯色 + 440Hz 正弦，省依赖 */
function makeClip(dir: string, name: string, color: string, seconds = 2, withAudio = true): string {
  const file = path.join(dir, name);
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:size=320x180:duration=${seconds}:rate=30`];
  if (withAudio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`);
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
  if (withAudio) args.push('-c:a', 'aac', '-shortest');
  args.push(file);
  execFileSync('ffmpeg', args);
  return file;
}

function makePng(dir: string, name: string, color: string): string {
  const file = path.join(dir, name);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:size=320x180:duration=1`, '-frames:v', '1', file]);
  return file;
}

/* ------------------------------------------------------------------ */

test('工程默认值：1280×720@30，V1/T1/A1 三条轨道', () => {
  const p = emptyProject('我的 片子');
  assert.equal(p.width, 1280);
  assert.equal(p.height, 720);
  assert.equal(p.fps, 30);
  assert.deepEqual(p.tracks.map((t) => t.id), ['V1', 'T1', 'A1']);
  assert.equal(p.name, '我的-片子');
  assert.equal(sanitizeName(''), 'project');
});

test('数组简写 add / text / trim / move / split / rm', () => {
  let p = emptyProject('ops');
  p = applyOps(p, [
    ['add', 'V1', 'a.mp4', 0, 1, 2],
    ['text', '标题', 0.5, 1.5],
  ]);
  assert.equal(p.tracks[0]!.elements.length, 1);
  const el = p.tracks[0]!.elements[0]!;
  assert.equal(el.at, 0);
  assert.equal(el.in, 1);
  assert.equal(el.dur, 2);
  assert.equal(el.id, 'c1');
  assert.equal(p.tracks[1]!.elements[0]!.text, '标题');

  p = applyOps(p, [['trim', 'c1', 1.5, 1], ['move', 'c1', 3]]);
  assert.equal(p.tracks[0]!.elements[0]!.in, 1.5);
  assert.equal(p.tracks[0]!.elements[0]!.dur, 1);
  assert.equal(p.tracks[0]!.elements[0]!.at, 3);

  p = applyOps(p, [['split', 'c1', 3.4]]);
  const [left, right] = p.tracks[0]!.elements;
  assert.equal(left!.dur, 0.4);
  assert.equal(right!.dur, 0.6);
  assert.equal(right!.at, 3.4);
  assert.equal(right!.in, 1.9);
  assert.equal(right!.id, 'c3'); // c2 是那条文字

  p = applyOps(p, [['rm', 'c1']]);
  assert.equal(p.tracks[0]!.elements.length, 1);
  assert.equal(p.tracks[0]!.elements[0]!.id, 'c3');
});

test('一条失败整批不生效（原子性），并指出第几条', () => {
  let p = emptyProject('atomic');
  p = applyOps(p, [{ op: 'add', src: 'a.mp4', at: 0, dur: 2 }]);
  const before = JSON.stringify(p);
  assert.throws(
    () =>
      applyOps(p, [
        { op: 'add', src: 'b.mp4', at: 2, dur: 1 },
        { op: 'trim', id: 'nope', dur: 1 },
      ]),
    /第 2 条操作失败/,
  );
  assert.equal(JSON.stringify(p), before);
});

test('校验：时长/轨道类型/文字长度/不认识的 op', () => {
  const p = emptyProject('v');
  assert.throws(() => applyOps(p, [{ op: 'add', src: 'a.mp4', at: 0 }]), /需要 dur/);
  assert.throws(() => applyOps(p, [{ op: 'add', track: 'T9', src: 'a.mp4', at: 0, dur: 1 }]), /不能放/);
  assert.throws(() => applyOps(p, [{ op: 'text', text: 'x'.repeat(301), at: 0, dur: 1 }]), /300/);
  assert.throws(() => applyOps(p, [{ op: 'wat' }]), /不认识的 op/);
  assert.throws(() => applyOps(p, []), /不能为空/);
});

test('变速/音量/淡入淡出/静音/mute 轨道', () => {
  let p = emptyProject('mix');
  p = applyOps(p, [
    { op: 'add', src: 'a.mp4', at: 0, dur: 4 },
    { op: 'speed', id: 'c1', rate: 2 },
    { op: 'vol', id: 'c1', level: 0.5 },
    { op: 'fade', id: 'c1', in: 0.5, out: 1 },
    { op: 'mute', track: 'A1', on: true },
  ]);
  const el = p.tracks[0]!.elements[0]!;
  assert.equal(el.speed, 2);
  assert.equal(el.volume, 0.5);
  assert.equal(el.fadeIn, 0.5);
  assert.equal(el.fadeOut, 1);
  assert.equal(p.tracks[2]!.muted, true);
});

test('bgm 自动建 A1 且标记循环；subs 挂字幕', () => {
  let p = emptyProject('bgm');
  p = applyOps(p, [
    { op: 'add', src: 'a.mp4', at: 0, dur: 5 },
    { op: 'bgm', src: 'music.mp3', volume: 0.3 },
    { op: 'subs', path: 's.srt', offset: 0.2 },
  ]);
  const bgm = p.tracks.find((t) => t.id === 'A1')!.elements[0]!;
  assert.equal(bgm.loop, true);
  assert.equal(bgm.volume, 0.3);
  assert.equal(p.subs?.path, 's.srt');
  assert.equal(p.subs?.offset, 0.2);
});

test('inspect 是紧凑文本：带时间码与关键参数', () => {
  let p = emptyProject('view');
  p = applyOps(p, [
    { op: 'add', src: 'a.mp4', at: 0, in: 0.5, dur: 2 },
    { op: 'text', text: '你好', at: 0.2, dur: 1 },
    { op: 'speed', id: 'c1', rate: 1.5 },
  ]);
  const text = inspectProject(p);
  assert.match(text, /^view · 1280×720 @30fps/);
  assert.match(text, /\[c1\] a\.mp4 00:00\.00–00:02\.00 in 00:00\.50 ×1\.5/);
  assert.match(text, /\[c2\]「你好」/);
  assert.equal(text.split('\n').length, 3);
});

test('SRT 解析 / 生成往返', () => {
  const srt = buildSrt([
    { startMs: 0, endMs: 1500, text: '第一句' },
    { startMs: 1600, endMs: 3200, text: '第二句' },
  ]);
  assert.match(srt, /00:00:00,000 --> 00:00:01,500/);
  const cues = parseSrt(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0]!.text, '第一句');
  assert.equal(cues[1]!.start, 1.6);

  const ops = cuesToTextOps(cues);
  assert.equal(ops.length, 2);
  assert.deepEqual((ops[0] as { op: string }).op, 'text');
});

test('没有句级时间戳时按时长均摊（FunASR 兜底）', () => {
  const segs = approximateSegments('第一句。第二句！第三句', 9);
  assert.equal(segs.length, 3);
  assert.equal(segs[0]!.startMs, 0);
  assert.equal(segs[2]!.endMs, 9000);
  assert.ok(segs[1]!.startMs >= segs[0]!.endMs);
});

test('没有标点模型时按句补标点，过长句切两段', () => {
  const segs = applyPunctuation([
    { startMs: 0, endMs: 1000, text: '第一句' },
    { startMs: 1000, endMs: 4000, text: '这一句特别长已经超过二十八个字符需要在中间切开否则字幕会铺满整个屏幕' },
  ]);
  assert.equal(segs[0]!.text, '第一句。');
  assert.equal(segs.length, 3);
  assert.match(segs[1]!.text, /，$/);
  assert.match(segs[2]!.text, /。$/);
  assert.ok(segs[1]!.endMs > segs[1]!.startMs);
});

test('GGUF 运行时：有二进制和模型就走 llama.cpp，读 stdout 的 SRT', { skip: process.platform === 'win32' || !HAS_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-gguf-'));
  const ggufDir = path.join(dir, 'asr', 'gguf');
  fs.mkdirSync(ggufDir, { recursive: true });
  fs.writeFileSync(path.join(ggufDir, 'sensevoice-small-q8.gguf'), 'x');
  fs.writeFileSync(path.join(ggufDir, 'fsmn-vad.gguf'), 'x');
  const bin = path.join(dir, 'fake-llama-funasr-sensevoice');
  fs.writeFileSync(
    bin,
    '#!/bin/sh\nprintf \'1\\n00:00:00,500 --> 00:00:02,000\\n欢迎使用本地剪辑\\n\\n2\\n00:00:02,100 --> 00:00:04,500\\n这是 GGUF 字幕测试\\n\\n\'\n',
  );
  fs.chmodSync(bin, 0o755);
  const wav = path.join(dir, 'a.wav');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', wav]);
  const local = new LocalAsr(dir, localAsrConfigFromEnv({ GUYS_ASR_GGUF_BIN: bin }));
  const status = await local.status();
  assert.equal(status.engine, 'gguf');
  assert.match(status.note, /500MB/);
  const r = await local.transcribe(wav);
  assert.equal(r.engine, 'gguf');
  assert.equal(r.segments.length, 2);
  assert.equal(r.text, '欢迎使用本地剪辑。这是 GGUF 字幕测试。');
  assert.match(r.srt, /00:00:00,500 --> 00:00:02,000/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('侧车脚本：内容稳定、可被 python 解析', () => {
  const cfg = localAsrConfigFromEnv({ GUYS_ASR_THREADS: '4', GUYS_ASR_HOTWORDS: '豆包, 剪辑' });
  assert.equal(cfg.threads, 4);
  assert.deepEqual(cfg.hotwords, ['豆包', '剪辑']);
  const file = path.join(tmpdir(), 'sidecar.py');
  fs.writeFileSync(file, SIDECAR_SOURCE);
  const py = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr);
});

test('本地 ASR：没装 funasr 时 status 说清怎么装，不假装可用', async () => {
  const local = new LocalAsr(tmpdir(), localAsrConfigFromEnv({ GUYS_ASR_PYTHON: 'python3' }));
  const status = await local.status();
  assert.equal(typeof status.available, 'boolean');
  assert.match(status.note, /FunASR/);
  if (!status.available) assert.match(status.install, /pip install/);
  const disabled = new LocalAsr(tmpdir(), localAsrConfigFromEnv({ GUYS_ASR_LOCAL: '0' }));
  assert.equal((await disabled.status()).available, false);
  await assert.rejects(() => disabled.transcribe('/tmp/none.wav'), /关闭/);
});

test('ASR 工具：status 汇总本地与云端；transcribe 缺文件直接拒', async () => {
  const workspace = tmpdir();
  const local = new LocalAsr(workspace, localAsrConfigFromEnv({ GUYS_ASR_LOCAL: '0' }));
  const cloud = new Asr(() => ({ provider: 'none', model: 'none' }));
  const tools = createAsrTools({ local: () => local, cloud: () => cloud });
  const status = await tools[0]!.run({}, fakeCtx(workspace));
  assert.match(status.output, /本地：不可用/);
  assert.match(status.output, /云端：不可用/);
  const bad = await tools[1]!.run({ file: 'nope.mp4' }, fakeCtx(workspace));
  assert.equal(bad.ok, false);
  assert.match(bad.output, /不存在/);
});

test('策略：剪辑渲染是高危，其余按表', () => {
  assert.equal(baseRisk('edit.render'), 'high');
  assert.equal(baseRisk('edit.apply'), 'medium');
  assert.equal(baseRisk('edit.inspect'), 'low');
  assert.equal(baseRisk('asr.transcribe'), 'medium');
});

test('probeMedia 读出时长与音轨', { skip: !HAS_FFMPEG }, async () => {
  const dir = tmpdir();
  const clip = makeClip(dir, 'a.mp4', 'red', 1.5);
  const probed = await probeMedia(clip);
  assert.ok(probed.duration > 1.4 && probed.duration < 1.7);
  assert.equal(probed.hasAudio, true);
});

test('planRender：主画面 + 叠加 + 文字 + 字幕 + 混音都进 filter_complex', { skip: !HAS_FFMPEG }, async () => {
  const dir = tmpdir();
  makeClip(dir, 'a.mp4', 'red', 2);
  makeClip(dir, 'b.mp4', 'blue', 2);
  makePng(dir, 'bg.png', 'black');
  fs.writeFileSync(path.join(dir, 's.srt'), buildSrt([{ startMs: 0, endMs: 1500, text: '字幕' }]));
  let p = emptyProject('plan', { width: 640, height: 360 });
  p = applyOps(p, [
    { op: 'add', src: 'a.mp4', at: 0, in: 0.2, dur: 1.4 },
    { op: 'add', track: 'V2', src: 'bg.png', at: 0.5, dur: 0.6 },
    { op: 'text', text: '98% 保留', at: 0.1, dur: 1 },
    { op: 'bgm', src: 'a.mp4', volume: 0.2 },
    { op: 'subs', path: 's.srt' },
  ]);
  const plan = await planRender(p, { out: path.join(dir, 'out.mp4'), workspace: dir });
  const filter = plan.args[plan.args.indexOf('-filter_complex') + 1]!;
  assert.match(filter, /\[b0\]null\[vcat\]|concat=n=1/);
  assert.match(filter, /overlay=/);
  assert.match(filter, /drawtext=.*textfile=/);
  assert.match(filter, /expansion=none/);
  assert.match(filter, /subtitles=/);
  assert.match(filter, /amix=.*normalize=0/);
  assert.equal(plan.hasAudio, true);
  assert.ok(plan.args.includes('-movflags'));
});

test('renderProject 真渲染：2 段拼接 + 文字 + 配乐，时长/音轨正确', { skip: !HAS_FFMPEG }, async () => {
  const dir = tmpdir();
  makeClip(dir, 'a.mp4', 'red', 1.2);
  makeClip(dir, 'b.mp4', 'blue', 1.2);
  let p = emptyProject('render', { width: 320, height: 180, fps: 24 });
  p = applyOps(p, [
    { op: 'add', src: 'a.mp4', at: 0, in: 0, dur: 0.8 },
    { op: 'add', src: 'b.mp4', at: 0.8, in: 0.2, dur: 0.8, speed: 1.2 },
    { op: 'text', text: '成片', at: 0, dur: 1.4 },
  ]);
  const out = path.join(dir, 'out.mp4');
  const { plan } = await renderProject(p, { out, workspace: dir });
  assert.equal(fs.existsSync(out), true);
  assert.ok(fs.statSync(out).size > 1000);
  assert.ok(Math.abs(plan.duration - 1.6) < 0.01);
  const probed = await probeMedia(out);
  assert.ok(probed.duration > 1.4 && probed.duration < 1.8);
  assert.equal(probed.hasAudio, true);
});

test('渲染前拦错：空时间线 / 素材不存在 / 字幕不存在', { skip: !HAS_FFMPEG }, async () => {
  const workspace = tmpdir();
  const tools = createEditTools({ asr: () => undefined });
  const ctx = fakeCtx(workspace);
  const empty = await tools[3]!.run({ project: 'none' }, ctx);
  assert.equal(empty.ok, false);

  const opened = await tools[0]!.run({ name: 'p1' }, ctx);
  assert.equal(opened.ok, true);
  const addMissing = await tools[1]!.run({ project: 'p1', ops: [{ op: 'add', src: 'nope.mp4', at: 0, dur: 1 }] }, ctx);
  assert.equal(addMissing.ok, false);
  assert.match(addMissing.output, /未改动/);
  assert.match(addMissing.output, /文件不存在|不存在/);

  const noProject = await tools[3]!.run({ project: 'p1' }, ctx);
  assert.equal(noProject.ok, false);
  assert.match(noProject.output, /时间线是空的/);
});

test('工具串起来：open → apply → inspect → render（工程落盘）', { skip: !HAS_FFMPEG }, async () => {
  const workspace = tmpdir();
  makeClip(workspace, 'a.mp4', 'green', 1.2);
  const tools = createEditTools({ asr: () => undefined });
  const ctx = fakeCtx(workspace);

  const open = await tools[0]!.run({ name: 'demo', width: 320, height: 180, fps: 24 }, ctx);
  assert.equal(open.ok, true);
  assert.match(open.output, /已新建工程 demo/);
  assert.equal(fs.existsSync(path.join(workspace, 'edit', 'demo.json')), true);

  const applied = await tools[1]!.run(
    { project: 'demo', ops: [['add', 'V1', 'a.mp4', 0, 0, 0.9], ['text', '自动化', 0, 0.9, 28]] },
    ctx,
  );
  assert.equal(applied.ok, true, applied.output);
  assert.match(applied.output, /已应用 2 条操作/);

  const inspected = await tools[2]!.run({ project: 'demo' }, ctx);
  assert.match(inspected.output, /\[c1\] a\.mp4/);

  const rendered = await tools[3]!.run({ project: 'demo', out: 'out/demo.mp4' }, ctx);
  assert.equal(rendered.ok, true, rendered.output);
  assert.match(rendered.output, /已渲染 out\/demo\.mp4/);
  assert.equal(fs.existsSync(path.join(workspace, 'out', 'demo.mp4')), true);

  const listed = await tools[2]!.run({ project: '*' }, ctx);
  assert.match(listed.output, /demo/);
});