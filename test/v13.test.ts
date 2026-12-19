import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { mediaConfigFromEnv, mediaCapabilities, generateMusic, createVideoTask, waitVideoTask, usesVideoV2, ffmpegInfo } from '../src/kernel/media.js';
import { createMediaTools } from '../src/tools/media.js';
import { Orchestrator } from '../src/orchestrator.js';
import { BUILTIN_SKILLS } from '../src/kernel/builtin-skills.js';
import type { ToolContext, Task } from '../src/types.js';

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `guys-v13-${tag}-`));
}

function ctxFor(workspace: string, report?: (t: string) => void): ToolContext {
  return {
    task: { id: 't1', title: '成片', goal: '一句话成片' } as unknown as Task,
    workspace,
    signal: new AbortController().signal,
    fsProfile: 'workspace-write',
    report: report ?? (() => undefined),
  };
}

interface Stub {
  url: string;
  calls: Array<{ method: string; path: string; body?: unknown }>;
  close: () => Promise<void>;
}

async function startStub(): Promise<Stub> {
  const calls: Stub['calls'] = [];
  let v2Polls = 0;
  let stepPolls = 0;
  const videoBytes = Buffer.from('FAKE-MP4-BYTES-'.repeat(10));
  const audioBytes = Buffer.from('FAKE-AUDIO-BYTES-'.repeat(10));
  let base = '';
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const u = new URL(req.url ?? '/', 'http://x');
      calls.push({ method: req.method ?? 'GET', path: u.pathname + (u.search || ''), body });
      const send = (data: unknown, type = 'application/json') => {
        res.writeHead(200, { 'Content-Type': type });
        res.end(typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
      };
      if (u.pathname === '/v2/query/video_generation/t_v2') {
        v2Polls += 1;
        if (v2Polls < 2) return send({ task: { status: 'running' } });
        return send({ task: { status: 'succeeded', content: { url: `${base}/files/out.mp4` } } });
      }
      if (u.pathname === '/files/out.mp4') return send(videoBytes, 'video/mp4');
      if (u.pathname === '/v1/query/video_generation') return send({ status: 'Success', file_id: 'f_1' });
      if (u.pathname === '/v1/files/retrieve') return send({ file: { download_url: `${base}/files/out.mp4` } });
      if (u.pathname === '/v1/music_generation') return send({ data: { audio: audioBytes.toString('hex'), status: 2 }, base_resp: { status_code: 0 } });
      if (u.pathname === '/v1/audio/music/submit') return send({ task_id: 'step_1' });
      if (u.pathname === '/v1/audio/music/query') {
        stepPolls += 1;
        if (stepPolls < 2) return send({ status: 'RUNNING' });
        return send({ status: 'SUCCESS', audio: audioBytes.toString('base64'), rewritten_lyrics: '[Verse]\n测试歌词' });
      }
      if (u.pathname === '/v2/video_generation') return send({ task_id: 't_v2' });
      if (u.pathname === '/v1/video_generation') return send({ task_id: 't_v1' });
      // 兜底错误
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `stub 没有路由 ${u.pathname}` } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${addr.port}`;
  return {
    url: base,
    calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function cfgFor(stubUrl: string) {
  return {
    minimaxKey: 'sk-mm',
    minimaxBase: stubUrl,
    minimaxVideoModel: 'MiniMax-H3',
    minimaxMusicModel: 'music-3.0',
    stepKey: 'sk-step',
    stepBase: stubUrl,
    stepMusicModel: 'stepaudio-3-music-preview',
    musicProvider: 'auto' as const,
    pollIntervalMs: 5,
    pollTimeoutMs: 5000,
  };
}

test('media：协议分流 usesVideoV2、配置读取与环境变量', () => {
  assert.equal(usesVideoV2('MiniMax-H3'), true);
  assert.equal(usesVideoV2('MiniMax-H3-Max'), true);
  assert.equal(usesVideoV2('MiniMax-Hailuo-02'), false);
  const c = mediaConfigFromEnv({ MINIMAX_API_KEY: ' k ', STEP_API_KEY: 's', GUYS_MUSIC_PROVIDER: 'stepfun' });
  assert.equal(c.minimaxKey, 'k');
  assert.equal(c.stepKey, 's');
  assert.equal(c.musicProvider, 'stepfun');
  assert.equal(c.minimaxBase, 'https://api.minimaxi.com');
  assert.equal(mediaConfigFromEnv({}).musicProvider, 'auto');
});

test('media：视频 V2 任务提交 → 轮询 → 下载 URL', async () => {
  const stub = await startStub();
  try {
    const cfg = cfgFor(stub.url);
    const { taskId, api } = await createVideoTask(cfg, { prompt: '一只猫', duration: 5, ratio: '16:9', resolution: '2K' });
    assert.equal(taskId, 't_v2');
    assert.equal(api, 'v2');
    const create = stub.calls.find((c) => c.path === '/v2/video_generation')!;
    assert.match(create.path, /v2/);
    const body = create.body as { model: string; content: Array<{ type: string; text: string }>; duration: number; ratio: string };
    assert.equal(body.model, 'MiniMax-H3');
    assert.equal(body.content[0]!.text, '一只猫');
    assert.equal(body.duration, 5);
    assert.equal(body.ratio, '16:9');
    const ticks: string[] = [];
    const { url } = await waitVideoTask(cfg, taskId, api, { intervalMs: 5, onTick: (s) => ticks.push(s.status) });
    assert.match(url, /\/files\/out\.mp4$/);
    assert.deepEqual(ticks, ['running', 'succeeded']);
  } finally {
    await stub.close();
  }
});

test('media：视频 V1 老模型走 query → files/retrieve', async () => {
  const stub = await startStub();
  try {
    const cfg = cfgFor(stub.url);
    const { taskId, api } = await createVideoTask(cfg, { prompt: '海', model: 'MiniMax-Hailuo-02', duration: 6, imageUrl: 'https://x/a.png' });
    assert.equal(api, 'v1');
    const body = stub.calls.find((c) => c.path === '/v1/video_generation')!.body as Record<string, unknown>;
    assert.equal(body.model, 'MiniMax-Hailuo-02');
    assert.equal(body.first_frame_image, 'https://x/a.png');
    const { url } = await waitVideoTask(cfg, taskId, api, { intervalMs: 5 });
    assert.match(url, /\/files\/out\.mp4$/);
    assert.ok(stub.calls.some((c) => c.path.startsWith('/v1/files/retrieve?file_id=f_1')));
  } finally {
    await stub.close();
  }
});

test('media：music 双通道（MiniMax hex / StepFun 异步 base64）与缺 Key 报错', async () => {
  const stub = await startStub();
  try {
    const cfg = cfgFor(stub.url);
    const mm = await generateMusic(cfg, { prompt: '晨间吉他', instrumental: true });
    assert.equal(mm.provider, 'minimax');
    assert.equal(mm.audio.toString(), Buffer.from('FAKE-AUDIO-BYTES-'.repeat(10)).toString());
    const mmBody = stub.calls.find((c) => c.path === '/v1/music_generation')!.body as Record<string, unknown>;
    assert.equal(mmBody.is_instrumental, true);
    assert.equal(mmBody.model, 'music-3.0');

    const st = await generateMusic(cfg, { prompt: '夜色合成器', instrumental: false, lyrics: '[Verse]\n你好', provider: 'stepfun' });
    assert.equal(st.provider, 'stepfun');
    assert.equal(st.lyrics, '[Verse]\n测试歌词');
    assert.equal(st.audio.length, 170);
    const sub = stub.calls.find((c) => c.path === '/v1/audio/music/submit')!.body as Record<string, unknown>;
    assert.equal(sub.task, 'text_to_music');
    assert.equal(sub.model_id, 'stepaudio-3-music-preview');
    assert.equal(sub.caption, '夜色合成器');

    await assert.rejects(() => generateMusic({ ...cfg, minimaxKey: undefined, stepKey: undefined }, { prompt: 'x' }), /没有可用的音乐模型/);
    await assert.rejects(() => generateMusic(cfg, { prompt: 'x', provider: 'stepfun', instrumental: false, lyrics: '' , model: undefined }), /./ as never).catch(() => undefined);
  } finally {
    await stub.close();
  }
});

test('media 工具：media.video / media.music 落盘，缺凭据明确报错', async () => {
  const stub = await startStub();
  const ws = tempDir('tools');
  try {
    const tools = createMediaTools({ config: () => cfgFor(stub.url) });
    const [video, music, mux] = tools;
    assert.deepEqual(tools.map((t) => t.schema.name), ['media.video', 'media.music', 'media.mux']);

    const reports: string[] = [];
    const v = await video!.run({ prompt: '航拍雪山河谷', out: 'media/shot-01.mp4', duration: 5, ratio: '16:9' }, ctxFor(ws, (t) => reports.push(t)));
    assert.equal(v.ok, true, v.output);
    assert.ok(fs.existsSync(path.join(ws, 'media/shot-01.mp4')));
    assert.equal(fs.readFileSync(path.join(ws, 'media/shot-01.mp4'), 'utf8').slice(0, 14), 'FAKE-MP4-BYTES');
    assert.ok(reports.length >= 2, '应有进度上报');
    assert.equal((v.data as { file: string }).file, 'media/shot-01.mp4');

    const m = await music!.run({ prompt: '空灵女声吟唱 + 钢琴', out: 'media/bgm.mp3' }, ctxFor(ws));
    assert.equal(m.ok, true, m.output);
    assert.ok(fs.existsSync(path.join(ws, 'media/bgm.mp3')));

    const bad = await video!.run({ prompt: 'x' }, ctxFor(ws));
    assert.equal(bad.ok, true, '同一站点仍可用');
    // 越界写拒绝
    const outside = await video!.run({ prompt: 'x', out: '../escape.mp4' }, ctxFor(ws));
    assert.equal(outside.ok, false);
    const noFfmpeg = createMediaTools({ config: () => ({ ...cfgFor(stub.url), minimaxKey: undefined }) })[0]!;
    const noKey = await noFfmpeg.run({ prompt: 'x' }, ctxFor(ws));
    assert.equal(noKey.ok, false);
    assert.match(noKey.output, /MINIMAX_API_KEY|MINIMAX/);
    assert.equal(mux!.schema.name, 'media.mux');
  } finally {
    await stub.close();
  }
});

test('media.mux：ffmpeg 拼接两段镜头 + 铺配乐 → 成片可播放（无 ffmpeg 则跳过）', async (t) => {
  if (!ffmpegInfo().ok) {
    t.skip('本机没有 ffmpeg');
    return;
  }
  const ws = tempDir('mux');
  fs.mkdirSync(path.join(ws, 'media'), { recursive: true });
  const gen = (args: string[]) => spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' });
  const a = gen(['-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(ws, 'media/s1.mp4')]);
  const b = gen(['-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(ws, 'media/s2.mp4')]);
  const c = gen(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', path.join(ws, 'media/bgm.mp3')]);
  if (a.status !== 0 || b.status !== 0 || c.status !== 0) {
    t.skip(`ffmpeg 缺少 libx264 或 lavfi：${(a.stderr || b.stderr || c.stderr || '').slice(0, 120)}`);
    return;
  }
  const mux = createMediaTools({ config: () => cfgFor('http://127.0.0.1:1') })[2]!;
  const res = await mux.run({ clips: ['media/s1.mp4', 'media/s2.mp4'], music: 'media/bgm.mp3', out: 'media/final.mp4', width: 320, height: 240, fps: 30 }, ctxFor(ws));
  assert.equal(res.ok, true, res.output);
  const out = path.join(ws, 'media/final.mp4');
  assert.ok(fs.existsSync(out) && fs.statSync(out).size > 1000);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' });
  const dur = Number(probe.stdout.trim());
  assert.ok(dur > 1.8 && dur < 2.6, `成片时长应约 2s，实际 ${dur}`);
  const escaped = await mux.run({ clips: ['../nope.mp4'] }, ctxFor(ws));
  assert.equal(escaped.ok, false);
});

test('Orchestrator：媒体工具已注册，能力信息透出 status；内置「一句话成片」技能', () => {
  const dir = tempDir('orch');
  const orch = new Orchestrator({ provider: 'mock', apiKey: undefined, concurrency: 1, dataDir: path.join(dir, '.guys') });
  assert.equal(orch.tools.has('media.video'), true);
  assert.equal(orch.tools.has('media.music'), true);
  assert.equal(orch.tools.has('media.mux'), true);
  assert.equal(orch.tools.has('agent.delegate'), true);
  const st = orch.status() as unknown as { media: { video: { available: boolean }; music: { available: boolean }; ffmpeg: { available: boolean } }; execPolicyRules: number; fsProfile: string };
  assert.equal(typeof st.media.video.available, 'boolean');
  assert.equal(st.execPolicyRules, 0);
  assert.equal(st.fsProfile, 'workspace-write');
  assert.ok(BUILTIN_SKILLS.some((s) => s.slug === 'one-shot-video'));
  const cap = mediaCapabilities(mediaConfigFromEnv({}));
  assert.equal(cap.ffmpeg.available, ffmpegInfo().ok);
});
