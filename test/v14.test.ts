import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { parseAbc, scoreToMidi, scoreToWav, scoreSummary, extractAbcFromText, keySignature, ScoreError, voiceKindForProgram } from '../src/kernel/score.js';
import { scoreTool } from '../src/tools/score.js';
import { Orchestrator } from '../src/orchestrator.js';
import { BUILTIN_SKILLS } from '../src/kernel/builtin-skills.js';
import { ffmpegInfo } from '../src/kernel/media.js';
import type { Task, ToolContext } from '../src/types.js';

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `guys-v14-${tag}-`));
}

function ctxFor(workspace: string): ToolContext {
  return {
    task: { id: 't1', title: '配乐', goal: '写曲' } as unknown as Task,
    workspace,
    signal: new AbortController().signal,
    fsProfile: 'workspace-write',
    report: () => undefined,
  };
}

const SONG = `X:1
T:晨光
M:4/4
L:1/8
Q:1/4=100
K:C
V:melody program=0
| C D E F G A B c | c B A G F E D C |
V:bass program=33
| C,2 C,2 G,,2 G,,2 | C,2 C,2 G,,2 G,,2 |
V:chords program=48
| [CEG]2 [CEG]2 [CEG]2 [CEG]2 | [CEG]2 [CEG]2 [GBd]2 [GBd]2 |
`;

test('ABC 解析：头部字段、音高/八度、时值、和弦、多声部与音色号', () => {
  const score = parseAbc(SONG);
  assert.equal(score.title, '晨光');
  assert.equal(score.tempo, 100);
  assert.equal(score.meterNum, 4);
  assert.equal(score.meterDen, 4);
  assert.equal(score.key, 'C');
  assert.equal(score.voices.length, 3);
  assert.deepEqual(score.voices.map((v) => v.program), [0, 33, 48]);

  const mel = score.voices[0]!.notes;
  assert.equal(mel.length, 16);
  assert.deepEqual(mel.slice(0, 8).map((n) => n.pitch), [60, 62, 64, 65, 67, 69, 71, 72]);
  assert.equal(mel[0]!.start, 0);
  assert.equal(mel[0]!.dur, 0.5);
  assert.equal(mel[8]!.start, 4); // 第二小节第一拍
  assert.equal(mel[15]!.pitch, 60);

  const bass = score.voices[1]!.notes;
  assert.deepEqual(bass.slice(0, 4).map((n) => n.pitch), [48, 48, 43, 43]); // C3 G2
  assert.equal(bass[0]!.dur, 1); // C,2 → L:1/8 × 2 = 1 拍

  const chords = score.voices[2]!.notes;
  assert.deepEqual(chords.slice(0, 3).map((n) => n.pitch), [60, 64, 67]); // C E G
  assert.equal(chords[0]!.dur, 1);

  const sum = scoreSummary(score);
  assert.equal(sum.notes, 16 + 8 + 8 * 3); // 和弦每个音都算一个音符 → 24
  assert.equal(sum.durationSec, 4.8); // 2 小节 × 4 拍 @100bpm
});

test('ABC 解析：升降号、调号、连音线、附点、休止与错误提示', () => {
  const acc = parseAbc('X:1\nM:4/4\nL:1/4\nK:C\n^F _B =F | ^^C __D | z2 z2 |');
  const p = acc.voices[0]!.notes.map((n) => n.pitch);
  assert.deepEqual(p, [66, 70, 65, 62, 60]); // ^F=66 _B=70 =F=65 ^^C=62 __D=60
  const d = parseAbc('X:1\nM:4/4\nL:1/4\nK:D\nF C |');
  assert.deepEqual(d.voices[0]!.notes.map((n) => n.pitch), [66, 61]); // D 大调：F# C#
  assert.equal(keySignature('Am').map['C'], 0);
  assert.equal(keySignature('F').map['B'], -1);

  const tie = parseAbc('X:1\nM:4/4\nL:1/4\nK:C\nC- C D2 E |');
  const tn = tie.voices[0]!.notes;
  assert.equal(tn[0]!.pitch, 60);
  assert.equal(tn[0]!.dur, 2); // 连音线合并
  assert.equal(tn[1]!.pitch, 62);
  assert.equal(tn[1]!.dur, 2); // D2 附点? 不是：D2 = 2 拍
  assert.equal(tn[2]!.pitch, 64);

  assert.throws(() => parseAbc('X:1\nK:C\n[CEG C D'), ScoreError);
  assert.throws(() => parseAbc('   '), ScoreError);
  assert.throws(() => parseAbc('X:1\nQ:abc\nK:C\nC'), ScoreError);
});

test('ABC 提取：能剥掉 ```abc 围栏与说明文字', () => {
  const wrapped = '好的，这是乐谱：\n```abc\nX:1\nT:测试\nM:4/4\nL:1/4\nK:C\nC D E F |\n```\n希望你喜欢';
  const abc = extractAbcFromText(wrapped);
  assert.match(abc, /^X:1/);
  assert.ok(parseAbc(abc).voices[0]!.notes.length === 4);
});

test('MIDI 导出：标准 SMF 头、轨道数、速度元事件、音符事件', () => {
  const score = parseAbc(SONG);
  const midi = scoreToMidi(score);
  assert.equal(midi.subarray(0, 4).toString('ascii'), 'MThd');
  assert.equal(midi.readUInt32BE(4), 6);
  assert.equal(midi.readUInt16BE(8), 1); // format 1
  assert.equal(midi.readUInt16BE(10), 4); // tempo track + 3 voices
  assert.equal(midi.readUInt16BE(12), 480); // PPQ
  assert.equal(midi.subarray(14, 18).toString('ascii'), 'MTrk');
  // 速度 100bpm → 600000 μs/quarter = 0x0927C0
  const tempoIdx = midi.indexOf(Buffer.from([0xff, 0x51, 0x03]));
  assert.ok(tempoIdx > 0);
  assert.equal(midi.readUIntBE(tempoIdx + 3, 3), 600000);
  // 音色切换 C0 33（bass）
  assert.ok(midi.includes(Buffer.from([0xc1, 33])));
  // 结束标记数量 = 轨道数
  const endCount = midi.toString('hex').split('ff2f00').length - 1;
  assert.equal(endCount, 4);
});

test('WAV 合成：RIFF 头正确、非静音、时长与乐谱匹配、各音色都能出声', () => {
  const score = parseAbc(SONG);
  const wav = scoreToWav(score, { reverb: 0 });
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 44100);
  assert.equal(wav.readUInt16LE(34), 16);
  const dataLen = wav.readUInt32LE(40);
  assert.equal(44 + dataLen, wav.length);
  // 峰值应明显非零
  let peak = 0;
  for (let i = 44; i < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
  assert.ok(peak > 8000, `峰值过低：${peak}`);
  const seconds = dataLen / 2 / 44100;
  assert.ok(seconds >= 4.8 && seconds <= 7, `时长不合理：${seconds}`);

  // 每种音色都能渲染且不全是 0
  for (const program of [0, 33, 48, 73, 80, 11, 24, 56, 16]) {
    const s = { title: 't', tempo: 120, meterNum: 4, meterDen: 4, key: 'C', voices: [{ name: 'v', program, notes: [{ start: 0, dur: 1, pitch: 64, velocity: 90 }] }] };
    const w = scoreToWav(s, { reverb: 0 });
    let pk = 0;
    for (let i = 44; i < w.length; i += 2) pk = Math.max(pk, Math.abs(w.readInt16LE(i)));
    assert.ok(pk > 1000, `program ${program} (${voiceKindForProgram(program)}) 没出声`);
  }
  // 空谱报错
  assert.throws(() => scoreToWav({ title: 'x', tempo: 100, meterNum: 4, meterDen: 4, key: 'C', voices: [{ name: 'v', program: 0, notes: [] }] }), ScoreError);
});

test('media.score 工具：写 .wav + .mid，错误谱返回可读错误，越界拒绝', async () => {
  const ws = tempDir('score');
  const ok = await scoreTool.run({ abc: SONG, out: 'media/bgm' }, ctxFor(ws));
  assert.equal(ok.ok, true, ok.output);
  assert.ok(fs.existsSync(path.join(ws, 'media/bgm.wav')));
  assert.ok(fs.existsSync(path.join(ws, 'media/bgm.mid')));
  assert.match(ok.output, /乐谱已录制/);
  assert.match(ok.output, /晨光/);
  const data = ok.data as { wav: string; mid: string; durationSec: number; notes: number };
  assert.equal(data.wav, 'media/bgm.wav');
  assert.equal(data.notes, 48);

  // 从文件读入
  fs.writeFileSync(path.join(ws, 'song.abc'), SONG, 'utf8');
  const fromFile = await scoreTool.run({ file: 'song.abc', out: 'media/second' }, ctxFor(ws));
  assert.equal(fromFile.ok, true, fromFile.output);

  const bad = await scoreTool.run({ abc: 'X:1\nK:C\n[CEG C D' }, ctxFor(ws));
  assert.equal(bad.ok, false);
  assert.match(bad.output, /解析失败|右括号/);

  const empty = await scoreTool.run({ abc: 'X:1\nK:C\nz z z z |' }, ctxFor(ws));
  assert.equal(empty.ok, false);

  const escape = await scoreTool.run({ abc: SONG, out: '../out' }, ctxFor(ws));
  assert.equal(escape.ok, false);
  assert.match(escape.output, /不在工作区/);
});

test('串起来：ABC → media.score 的 WAV 直接当 media.mux 配乐，成片时长与频谱非空', async (t) => {
  if (!ffmpegInfo().ok) {
    t.skip('本机没有 ffmpeg');
    return;
  }
  const ws = tempDir('chain');
  fs.mkdirSync(path.join(ws, 'media'), { recursive: true });
  const wavRes = await scoreTool.run({ abc: SONG, out: 'media/bgm' }, ctxFor(ws));
  assert.equal(wavRes.ok, true, wavRes.output);

  const gen = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=320x240:d=5:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(ws, 'media/shot.mp4')], { encoding: 'utf8' });
  if (gen.status !== 0) {
    t.skip(`ffmpeg 缺 libx264：${gen.stderr.slice(0, 100)}`);
    return;
  }
  const { createMediaTools } = await import('../src/tools/media.js');
  const mux = createMediaTools({ config: () => ({ minimaxKey: undefined, minimaxBase: 'http://x', minimaxVideoModel: 'm', minimaxMusicModel: 'm', stepKey: undefined, stepBase: 'http://x', stepMusicModel: 'm', musicProvider: 'none', pollIntervalMs: 10, pollTimeoutMs: 1000 }) })[2]!;
  const out = await mux.run({ clips: ['media/shot.mp4'], music: 'media/bgm.wav', out: 'media/final.mp4', width: 320, height: 240, fps: 30 }, ctxFor(ws));
  assert.equal(out.ok, true, out.output);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(ws, 'media/final.mp4')], { encoding: 'utf8' });
  const dur = Number(probe.stdout.trim());
  assert.ok(dur >= 4.6 && dur <= 5.4, `成片应约 5s，实际 ${dur}`);
  const audio = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path.join(ws, 'media/final.mp4')], { encoding: 'utf8' });
  assert.match(audio.stdout, /aac/);
});

test('Orchestrator：media.score 已注册，内置技能含 music-compose / one-shot-video', () => {
  const dir = tempDir('orch');
  const orch = new Orchestrator({ provider: 'mock', apiKey: undefined, concurrency: 1, dataDir: path.join(dir, '.guys') });
  assert.equal(orch.tools.has('media.score'), true);
  assert.equal(orch.tools.has('media.mux'), true);
  const slugs = BUILTIN_SKILLS.map((s) => s.slug);
  assert.ok(slugs.includes('music-compose'));
  assert.ok(slugs.includes('one-shot-video'));
  const videoSkill = BUILTIN_SKILLS.find((s) => s.slug === 'one-shot-video')!.text;
  assert.match(videoSkill, /media\.score/);
  const musicSkill = BUILTIN_SKILLS.find((s) => s.slug === 'music-compose')!.text;
  assert.match(musicSkill, /program=33/);
});
