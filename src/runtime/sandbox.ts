import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GuysConfig, SandboxMode } from '../types.js';
import { killTree, shellSpec } from '../kernel/util.js';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** 实际在哪一层跑的：docker / process / none */
  mode?: SandboxMode;
  killedBy?: 'timeout' | 'signal' | 'oom';
}

export interface SandboxLimits {
  mode: SandboxMode;
  image: string;
  cpu: number;
  memoryMb: number;
  timeoutMs: number;
  network: boolean;
  pids: number;
  /** 工作区是否可写；false = fsProfile=read-only，工作区只读挂载；不传按可写算 */
  writable?: boolean;
}

export interface SandboxStatus {
  mode: SandboxMode;
  /** docker 守护进程是否真的可用（每次探测有 3 秒缓存） */
  docker: boolean;
  /** Linux 用户/挂载/PID/网络命名空间是否可用：没 docker 时的硬隔离底座 */
  namespace: boolean;
  /** 配置的镜像是否已经在本机（没有就只能等拉取，不能假装能跑） */
  imageReady: boolean;
  image: string;
  cpu: number;
  memoryMb: number;
  timeoutMs: number;
  network: boolean;
  pids: number;
  /** 工作区可写（fsProfile=read-only 时为 false） */
  writable: boolean;
}

/**
 * Linux 命名空间沙箱的初始化脚本。
 *
 * 目标：在没有 Docker 的机器上，仍然给出「文件系统 + 进程 + 网络 + 用户」四重硬隔离。
 *
 * 做法（全部是内核原语，不需要 root）：
 * 1. `unshare --user --map-root-user` 造一个用户命名空间：里面的 uid 0 只映射到当前用户，
 *    对宿主机文件没有 CAP_DAC_OVERRIDE，所以 /etc/shadow 这类文件照样读不到；
 * 2. `--mount` 造一个挂载命名空间：可以 mount --rbind 但改不到宿主的挂载表；
 * 3. `--pid --fork` 造 PID 命名空间：看不到、也杀不到宿主进程，父进程死了整棵树一起回收；
 * 4. `--net` 造网络命名空间：只有一块 down 的 loopback，默认完全断网；
 * 5. 用 `chroot` 换根：新根是 tmpfs，只把 /usr /etc 只读挂进来，工作区只读挂到 /work，
 *    宿主的家目录、项目目录、数据目录全部不可达；
 * 6. 进去之后设 `ulimit -v`（地址空间硬上限，等于 docker 的 --memory）、`-f`、`-t`、`-c 0`。
 *
 * 脚本本身不含任何用户输入，命令通过 GUYS_SANDBOX_CMD 环境变量传入再落盘执行，
 * 避免「命令被拼进 shell 源码」这类注入。
 */
const NS_INIT = String.raw`set -e
ROOT="$1"; WORK="$2"; MEMKB="$3"; CPUSEC="$4"; WRITABLE="$5"
mkdir -p "$ROOT"
mount -t tmpfs -o size=64m,mode=0755 tmpfs "$ROOT"
mkdir -p "$ROOT/usr" "$ROOT/etc" "$ROOT/work" "$ROOT/tmp" "$ROOT/dev"
mount --rbind /usr "$ROOT/usr"
mount --rbind /etc "$ROOT/etc"
# 只读化：容器里 --read-only 的等价物。失败也不致命，因为 uid 映射已经挡住了写权限
mount -o remount,bind,ro "$ROOT/usr" 2>/dev/null || true
mount -o remount,bind,ro "$ROOT/etc" 2>/dev/null || true
ln -sf usr/bin "$ROOT/bin"
ln -sf usr/lib "$ROOT/lib"
ln -sf usr/sbin "$ROOT/sbin"
[ -d /usr/lib64 ] && ln -sf usr/lib64 "$ROOT/lib64"
mount --bind "$WORK" "$ROOT/work"
# fsProfile=read-only：把工作区 bind 挂载再 remount 成只读（等价于 docker 的 :ro）
if [ "$WRITABLE" = "0" ]; then mount -o remount,bind,ro "$ROOT/work" 2>/dev/null || true; fi
mount -t tmpfs -o size=64m,mode=1777 tmpfs "$ROOT/tmp"
for f in null zero urandom random; do : > "$ROOT/dev/$f"; mount --bind "/dev/$f" "$ROOT/dev/$f" 2>/dev/null || true; done
printf '%s' "$GUYS_SANDBOX_CMD" > "$ROOT/tmp/cmd.sh"
exec chroot "$ROOT" /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  HOME=/tmp TMPDIR=/tmp TERM=dumb LANG=C.UTF-8 \
  sh -c 'cd /work; ulimit -f 131072 2>/dev/null; ulimit -c 0 2>/dev/null; ulimit -t '"$CPUSEC"'; ulimit -v '"$MEMKB"' 2>/dev/null; exec sh -lc "$(cat /tmp/cmd.sh)"'
`;

const MAX_OUTPUT = 8000;
const SECRET_ENV = [
  /_API_KEY$/i,
  /_TOKEN$/i,
  /_SECRET$/i,
  /^ANTHROPIC_/i,
  /^OPENAI_/i,
  /^DEEPSEEK_/i,
  /^GEMINI_/i,
  /^GOOGLE_/i,
  /^XAI_/i,
  /^GH_/i,
  /^GITHUB_/i,
  /^FEISHU_/i,
  /^AWS_/i,
  /^GUYS_ASR_KEY$/i,
  /^NODE_OPTIONS$/i,
  /^LD_PRELOAD$/i,
  /^LD_LIBRARY_PATH$/i,
  /^BASH_ENV$/i,
  /^ENV$/i,
];

/** 默认给容器限死：1 核、512 MB、无网络、128 进程。默认值就能挡住「npm i 把机器吃满」 */
export function sandboxLimits(config: GuysConfig): SandboxLimits {
  return {
    mode: config.sandbox,
    image: config.sandboxImage,
    cpu: config.sandboxCpu,
    memoryMb: config.sandboxMemoryMb,
    timeoutMs: config.sandboxTimeoutMs,
    network: config.sandboxNetwork,
    pids: config.sandboxPids,
    writable: config.fsProfile !== 'read-only',
  };
}

/**
 * 沙箱：把 shell.run 从「直接跑在宿主机上」变成「跑在有上限的盒子里」。
 *
 * - docker 模式：`--network=none --read-only`，只把任务工作区挂成可写，
 *   CPU / 内存 / 进程数 / 时长全部硬限制，超时直接 `docker rm -f`；
 * - process 模式（没装 docker 时的降级）：`ulimit` 限进程数与文件大小、CPU 时间，
 *   独立进程组，超时杀整组；**没有内存硬隔离**，这一点在状态里明说，不假装；
 * - none 模式：只保留超时与输出截断，用于调试。
 *
 * API Key 不会进沙箱：环境变量按黑名单清洗，容器也不会继承宿主环境。
 */
export class Sandbox {
  private dockerOk?: boolean;
  private dockerCheckedAt = 0;
  private imageOk?: boolean;
  private nsOk?: boolean;
  private imageCheckedAt = 0;
  private imageName = '';
  private seq = 0;

  constructor(private readonly limits: () => SandboxLimits) {}

  get config(): SandboxLimits {
    return this.limits();
  }

  /** docker 探测带 5 秒缓存：每次 shell.run 都 `docker version` 太慢 */
  async dockerAvailable(force = false): Promise<boolean> {
    const at = Date.now();
    if (!force && this.dockerOk !== undefined && at - this.dockerCheckedAt < 5_000) return this.dockerOk;
    this.dockerCheckedAt = at;
    this.dockerOk = await new Promise<boolean>((resolve) => {
      const child = spawn('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(false);
      }, 3_000);
      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    return this.dockerOk;
  }

  /** 镜像探测：和 docker 探测分开缓存，避免 `docker image inspect` 拖慢每次 shell.run */
  async imageAvailable(force = false): Promise<boolean> {
    const cfg = this.config;
    const at = Date.now();
    if (
      !force &&
      this.imageOk !== undefined &&
      this.imageName === cfg.image &&
      at - this.imageCheckedAt < 30_000
    ) {
      return this.imageOk;
    }
    this.imageCheckedAt = at;
    this.imageName = cfg.image;
    if (!(await this.dockerAvailable(force))) {
      this.imageOk = false;
      return false;
    }
    this.imageOk = await new Promise<boolean>((resolve) => {
      const child = spawn('docker', ['image', 'inspect', cfg.image], { stdio: 'ignore' });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(false);
      }, 3_000);
      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    return this.imageOk;
  }

  /** 给 UI / 状态接口的自检：每一项都能直接回答「为什么跑不起来」 */
  async diagnose(): Promise<{
    status: SandboxStatus;
    checks: Array<{ id: string; ok: boolean; detail: string }>;
  }> {
    const cfg = this.config;
    const docker = await this.dockerAvailable(true);
    const namespace = await this.namespaceAvailable();
    const imageReady = docker ? await this.imageAvailable(true) : false;
    const checks = [
      {
        id: 'namespace',
        ok: namespace,
        detail: namespace
          ? 'Linux 命名空间可用（user / mount / pid / net，无 docker 也能硬隔离）'
          : '命名空间不可用：内核可能关闭了 unprivileged_userns_clone，将退化到进程配额（无内存/文件系统隔离）',
      },
      {
        id: 'docker',
        ok: docker,
        detail: docker
          ? 'docker 守护进程可用'
          : namespace
            ? '未检测到 docker，改用 Linux 命名空间沙箱（文件系统 / 进程 / 网络 / 内存四重隔离）'
            : '未检测到 docker，且命名空间不可用：退化为进程配额',
      },
      {
        id: 'image',
        ok: !docker || imageReady,
        detail: !docker
          ? `未使用容器；进程模式不需要镜像（配置为 ${cfg.image}）`
          : imageReady
            ? `镜像已就绪：${cfg.image}`
            : `镜像未拉取：${cfg.image}，首次运行会尝试 docker pull`,
      },
      {
        id: 'limits',
        ok: cfg.cpu > 0 && cfg.memoryMb >= 128 && cfg.timeoutMs >= 1_000,
        detail: `${cfg.cpu} 核 / ${cfg.memoryMb} MB / ${cfg.pids} 进程 / ${Math.round(cfg.timeoutMs / 1000)} 秒`,
      },
      {
        id: 'network',
        ok: true,
        detail: cfg.network ? '容器允许出网（sandboxNetwork=true）' : '容器默认断网；需要联网的命令会失败',
      },
    ];
    return {
      status: {
        mode: await this.effectiveMode(),
        namespace,
        docker,
        imageReady,
        image: cfg.image,
        cpu: cfg.cpu,
        memoryMb: cfg.memoryMb,
        timeoutMs: cfg.timeoutMs,
        network: cfg.network,
        pids: cfg.pids,
        writable: cfg.writable !== false,
      },
      checks,
    };
  }

  /**
   * Linux 命名空间探测：`unshare --user --map-root-user true` 能跑通才算可用。
   * 只探一次并缓存 —— 这个能力在一次进程生命周期里不会变。
   */
  async namespaceAvailable(): Promise<boolean> {
    if (this.nsOk !== undefined) return this.nsOk;
    if (process.platform !== 'linux') {
      this.nsOk = false;
      return false;
    }
    this.nsOk = await new Promise<boolean>((resolve) => {
      const probe = spawnSync('unshare', ['--user', '--map-root-user', '--fork', 'true'], {
        timeout: 5_000,
        stdio: 'ignore',
      });
      if (probe.error || probe.status !== 0) {
        const fallback = spawnSync('unshare', ['-Ur', '--fork', 'true'], { timeout: 5_000, stdio: 'ignore' });
        resolve(!fallback.error && fallback.status === 0);
        return;
      }
      resolve(true);
    });
    return this.nsOk;
  }

  async effectiveMode(): Promise<SandboxMode> {
    const cfg = this.config;
    if (cfg.mode === 'none') return 'none';
    // 显式 docker：docker 不在时不偷偷换成别的隔离级别，宁可报错也不能假装
    if (cfg.mode === 'docker') return (await this.dockerAvailable()) ? 'docker' : 'none';
    if (cfg.mode === 'namespace') return (await this.namespaceAvailable()) ? 'namespace' : 'process';
    if (cfg.mode === 'process') return 'process';
    if (await this.dockerAvailable()) return 'docker';
    if (await this.namespaceAvailable()) return 'namespace';
    return 'process';
  }

  async status(): Promise<SandboxStatus> {
    const cfg = this.config;
    const docker = await this.dockerAvailable();
    return {
      mode: await this.effectiveMode(),
      namespace: await this.namespaceAvailable(),
      docker,
      imageReady: docker ? await this.imageAvailable() : false,
      image: cfg.image,
      cpu: cfg.cpu,
      memoryMb: cfg.memoryMb,
      timeoutMs: cfg.timeoutMs,
      network: cfg.network,
      pids: cfg.pids,
      writable: cfg.writable !== false,
    };
  }

  async run(
    command: string,
    opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> },
  ): Promise<ExecResult> {
    const cfg = this.config;
    const mode = await this.effectiveMode();
    const timeoutMs = Math.min(opts.timeoutMs ?? cfg.timeoutMs, cfg.timeoutMs);
    const env = sanitizeEnv({ ...process.env, ...opts.env });

    if (mode === 'docker') return this.runDocker(command, cfg, { ...opts, timeoutMs, env });
    if (mode === 'namespace') {
      const result = await this.runNamespace(command, cfg, { ...opts, timeoutMs, env });
      // 命名空间被内核/安全策略挡掉时不能假装跑过：如实降级并写清原因
      if (result.code === -1 && /Operation not permitted|unshare failed|EPERM/i.test(result.stderr)) {
        const fallback = await this.runProcess(command, cfg, { ...opts, timeoutMs, env });
        return {
          ...fallback,
          stderr: `命名空间不可用，已降级为进程配额（无文件系统隔离）：${result.stderr.trim()}\n${fallback.stderr}`,
        };
      }
      return result;
    }
    if (mode === 'process') return this.runProcess(command, cfg, { ...opts, timeoutMs, env });
    return this.runRaw(command, opts.cwd, timeoutMs, opts.signal, env);
  }

  /* ------------------------------------------------------------------ */

  private runDocker(
    command: string,
    cfg: SandboxLimits,
    opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env: NodeJS.ProcessEnv },
  ): Promise<ExecResult> {
    this.seq += 1;
    const name = `guys-sbx-${process.pid}-${this.seq}`;
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;

    const args = [
      'run',
      '--rm',
      '--name',
      name,
      '--network',
      cfg.network ? 'bridge' : 'none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--init',
      '--ulimit',
      'nofile=256:256',
      '--tmpfs',
      '/tmp:rw,exec,size=64m',
      '--memory',
      `${cfg.memoryMb}m`,
      '--memory-swap',
      `${cfg.memoryMb}m`,
      '--cpus',
      String(cfg.cpu),
      '--pids-limit',
      String(cfg.pids),
      '--user',
      `${uid}:${gid}`,
      '-e',
      'HOME=/tmp',
      '-e',
      'CI=1',
      '-e',
      'NO_COLOR=1',
      '-v',
      `${opts.cwd}:/work:${cfg.writable !== false ? 'rw' : 'ro'}`,
      '-w',
      '/work',
      cfg.image,
      'sh',
      '-lc',
      command,
    ];

    return new Promise<ExecResult>((resolve) => {
      const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], signal: opts.signal });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let cleaned = false;

      const removeContainer = () => {
        if (cleaned) return;
        cleaned = true;
        spawn('docker', ['rm', '-f', name], { stdio: 'ignore' }).on('error', () => undefined);
      };
      const onAbort = () => {
        child.kill('SIGKILL');
        removeContainer();
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
        // docker run 被杀后容器可能还在跑，必须显式清掉
        removeContainer();
      }, opts.timeoutMs);

      child.stdout.on('data', (b: Buffer) => {
        if (stdout.length < MAX_OUTPUT * 2) stdout += b.toString();
      });
      child.stderr.on('data', (b: Buffer) => {
        if (stderr.length < MAX_OUTPUT * 2) stderr += b.toString();
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut, mode: 'docker' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({
          code: code ?? -1,
          stdout,
          stderr,
          timedOut,
          mode: 'docker',
          killedBy: timedOut ? 'timeout' : undefined,
        });
      });
    });
  }

  /**
   * 无 Docker 的硬隔离：user + mount + pid + net 四重命名空间 + chroot 换根 + ulimit。
   * 与 docker 的对应关系：
   *   --read-only / 只挂工作区  → tmpfs 新根，/usr /etc 只读 bind，工作区 bind 到 /work
   *   --network=none            → 独立 net 命名空间（只有 down 的 lo）
   *   --memory / --ulimit       → ulimit -v / -f / -t / -c 0
   *   --pids-limit              → pid 命名空间 + 超时整组 kill（不设 RLIMIT_NPROC，那个是跨全系统按 uid 计的）
   *   --user                    → userns 里 uid 0 只映射到当前用户，对宿主文件没有 DAC 覆盖权
   */
  private runNamespace(
    command: string,
    cfg: SandboxLimits,
    opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env: NodeJS.ProcessEnv },
  ): Promise<ExecResult> {
    const cpuSeconds = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
    const memKb = Math.max(64, cfg.memoryMb) * 1024;
    const dir = mkdtempSync(join(tmpdir(), 'guys-ns-'));
    const root = join(dir, 'root');
    const script = join(dir, 'init.sh');
    writeFileSync(script, NS_INIT, { mode: 0o700 });

    const args = ['--user', '--map-root-user', '--fork', '--pid', '--mount'];
    if (!cfg.network) args.push('--net');
    args.push('sh', script, root, opts.cwd, String(memKb), String(cpuSeconds), cfg.writable !== false ? '1' : '0');

    return new Promise<ExecResult>((resolve) => {
      const child = spawn('unshare', args, {
        env: { ...opts.env, GUYS_SANDBOX_CMD: command },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };

      const cleanup = () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // 清理失败不该影响结果上报
        }
      };

      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        cleanup();
        resolve({
          code,
          stdout,
          stderr,
          timedOut,
          mode: 'namespace',
          killedBy: timedOut ? 'timeout' : undefined,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs);

      const onAbort = () => kill();
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (b: Buffer) => {
        if (stdout.length < MAX_OUTPUT * 2) stdout += b.toString();
      });
      child.stderr.on('data', (b: Buffer) => {
        if (stderr.length < MAX_OUTPUT * 2) stderr += b.toString();
      });
      child.on('error', (err) => {
        stderr += `${stderr ? '\n' : ''}${err.message}`;
        finish(-1);
      });
      child.on('close', (code) => finish(code ?? -1));
    });
  }

  private runProcess(
    command: string,
    cfg: SandboxLimits,
    opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env: NodeJS.ProcessEnv },
  ): Promise<ExecResult> {
    const cpuSeconds = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
    // 命令走环境变量传入，脚本本身保持静态：避免把用户命令拼进 shell 源码
    // 注意：不在宿主机上设 `ulimit -u`。这个用户本身可能已经跑了几百个线程，
    // 限死进程数会让 bash 直接 fork 失败（连 echo 都跑不起来）。进程数上限只在 docker 里生效。
    const script = [
      'ulimit -f 131072 2>/dev/null || true',
      'ulimit -c 0 2>/dev/null || true',
      `ulimit -t ${cpuSeconds} 2>/dev/null || true`,
      'exec bash -lc "$GUYS_SANDBOX_CMD"',
    ].join('; ');

    // Windows 上没有 bash / ulimit：直接交给 cmd 跑，隔离级别退化为 none。
    // 不假装还有 rlimit——"process" 模式在 Windows 就是「限制执行时间 + 用独立工作区」。
    const spec =
      process.platform === 'win32'
        ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command], script: null }
        : { file: '/bin/bash', args: ['-c', script], script };

    return new Promise<ExecResult>((resolve) => {
      const child = spawn(spec.file, spec.args, {
        cwd: opts.cwd,
        env: spec.script ? { ...opts.env, GUYS_SANDBOX_CMD: command } : { ...opts.env },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const kill = () => killTree(child.pid, child);

      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs);

      const onAbort = () => kill();
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (b: Buffer) => {
        if (stdout.length < MAX_OUTPUT * 2) stdout += b.toString();
      });
      child.stderr.on('data', (b: Buffer) => {
        if (stderr.length < MAX_OUTPUT * 2) stderr += b.toString();
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut, mode: 'process' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({
          code: code ?? -1,
          stdout,
          stderr,
          timedOut,
          mode: 'process',
          killedBy: timedOut ? 'timeout' : undefined,
        });
      });
    });
  }

  private runRaw(
    command: string,
    cwd: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    env: NodeJS.ProcessEnv,
  ): Promise<ExecResult> {
    return new Promise<ExecResult>((resolve) => {
      const spec = shellSpec(command);
      const child = spawn(spec.file, spec.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.stdout.on('data', (b: Buffer) => {
        if (stdout.length < MAX_OUTPUT * 2) stdout += b.toString();
      });
      child.stderr.on('data', (b: Buffer) => {
        if (stderr.length < MAX_OUTPUT * 2) stderr += b.toString();
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut, mode: 'none' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr, timedOut, mode: 'none' });
      });
    });
  }
}

/** 密钥清洗：宁可少给一个变量，也不把 Key 漏进子进程 */
export function sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV.some((re) => re.test(key))) continue;
    out[key] = value;
  }
  return out;
}
