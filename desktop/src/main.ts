/**
 * Guys 桌面版（Electron 壳）—— 一个真正的原生窗口，不再是「浏览器里开个标签页」。
 *
 * 设计取向：
 * - 窗口即应用：Guys 的 HTTP 服务在 Electron 主进程里同进程启动，页面走回环加载，
 *   不依赖用户先开命令行，也不弹 cmd 黑窗；
 * - 关窗口 = 退出：关掉最后一个窗口就停服务、清 runtime.json、结束进程，不留后台孤儿；
 * - 数据目录沿用单文件 exe 的便携约定：exe 同级 `guys-data/`（写不进去才退到用户目录），
 *   从旧版 exe 迁移过来的人把 `guys-data` 放旁边就能直接读到连接与历史；
 * - 单实例：再次双击只把已有窗口叫到前台；
 * - 外链走系统浏览器，窗口本身不做导航（白名单只放本机工作台）。
 *
 * 这个文件被 esbuild 打成一个 CJS（dist/main.cjs），服务端代码全部内联，
 * 所以安装目录里不需要 node_modules，也不需要用户装 Node。
 */
import { app, BrowserWindow, Menu, dialog, ipcMain, nativeImage, shell, type MenuItemConstructorOptions } from 'electron';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Orchestrator } from '../../src/orchestrator.js';
import { onShutdown, serve } from '../../src/server/app.js';
import { pickPort } from '../../src/server/port.js';
import { loadConfig } from '../../src/kernel/config.js';
import { guardStdio } from '../../src/kernel/stdio.js';
import { CliSink, LogSink } from '../../src/channels/cli.js';

const APP_NAME = 'Guys';
app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId('com.guys.desktop');

/** 极简 .env：和单文件 exe 一致，exe 旁边的 .env 里写 GUYS_* / API Key */
function loadDotEnv(file: string): void {
  if (!existsSync(file)) return;
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (key && !(key in process.env)) process.env[key] = value;
    }
  } catch {
    /* 读不了就当没有 .env */
  }
}

/**
 * 数据目录：安装版放到用户目录（%APPDATA%/Guys/guys-data、~/.config/Guys/guys-data），
 * 不再放在安装目录里 —— 这样换安装目录、覆盖升级、卸载重装都不会动到连接和历史；
 * 老版本把 guys-data 放在 exe 同级，首次启动时自动复制过来（老目录保留，不删用户数据）。
 */
function resolveDataDir(): string {
  const fromEnv = process.env.GUYS_DATA_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  if (!app.isPackaged) return resolve(app.getAppPath(), '..', '.guys-desktop');
  const target = resolve(app.getPath('userData'), 'guys-data');
  const legacyDirs = [
    resolve(dirname(process.execPath), 'guys-data'),
    resolve(dirname(process.execPath), 'resources', 'guys-data'),
  ];
  try {
    mkdirSync(target, { recursive: true });
    const empty = readdirSync(target).length === 0;
    if (empty) {
      for (const legacy of legacyDirs) {
        if (legacy === target || !existsSync(legacy)) continue;
        try {
          if (readdirSync(legacy).length === 0) continue;
          cpSync(legacy, target, { recursive: true });
          break;
        } catch {
          /* 迁移失败就继续用空目录，至少能启动 */
        }
      }
    }
  } catch {
    /* 用户目录不可写时退回安装目录旁的旧方案 */
    const portable = resolve(dirname(process.execPath), 'guys-data');
    try {
      mkdirSync(portable, { recursive: true });
      const probe = resolve(portable, '.writable');
      writeFileSync(probe, 'ok');
      rmSync(probe, { force: true });
      return portable;
    } catch {
      return target;
    }
  }
  return target;
}

/** 页面与预置目录在安装包里的位置：extraResources 放到 resources/ 下（asar 之外，express 能直接读） */
function resolveResources(): { webDir: string; assetsDir: string; iconPath: string } {
  if (app.isPackaged) {
    const res = process.resourcesPath;
    return {
      webDir: join(res, 'web'),
      assetsDir: join(res, 'assets'),
      iconPath: join(res, 'icon.png'),
    };
  }
  const root = resolve(app.getAppPath(), '..');
  return { webDir: join(root, 'web'), assetsDir: join(root, 'assets'), iconPath: join(app.getAppPath(), 'build', 'icon.png') };
}

interface RunningServer {
  url: string;
  port: number;
  /** 停掉服务（自己起的：orch.stop + server.close；复用的已有实例：发 /api/shutdown） */
  stop: () => void;
}

let dataDir = '';
let mainWindow: BrowserWindow | null = null;
let orch: Orchestrator | null = null;
let running: RunningServer | null = null;
let stopping = false;

function runtimeFile(): string {
  return join(dataDir, 'runtime.json');
}

function writeRuntime(info: { pid: number; port: number; host: string; url: string }): void {
  try {
    writeFileSync(runtimeFile(), JSON.stringify({ ...info, desktop: true, startedAt: Date.now() }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    /* 少了 runtime.json 只是外部 stop 不方便 */
  }
}

function clearRuntime(): void {
  try {
    const raw = JSON.parse(readFileSync(runtimeFile(), 'utf8')) as { pid?: number };
    if (!raw.pid || raw.pid === process.pid) rmSync(runtimeFile(), { force: true });
  } catch {
    try {
      rmSync(runtimeFile(), { force: true });
    } catch {
      /* 忽略 */
    }
  }
}

/** 读数据目录里的令牌：和 CLI 一样，只认「自己人」 */
function readToken(dir: string): string | undefined {
  try {
    const raw = readFileSync(join(dir, 'auth-token'), 'utf8').trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

async function startServer(): Promise<RunningServer> {
  guardStdio(join(dataDir, 'guys.log'));
  const base = loadConfig();
  const token = readToken(base.dataDir) ?? process.env.GUYS_AUTH_TOKEN;
  const picked = await pickPort({ host: base.serverHost, port: base.serverPort, token });
  const host = base.serverHost;
  const display = host === '0.0.0.0' || host === '::' ? 'localhost' : host;

  if (picked.existing) {
    // 已经有一个 Guys 在这个数据目录上跑着（比如旧的 Guys.exe serve）：不重复起第二个，窗口直接连它
    const url = `http://${display}:${picked.port}/`;
    return {
      url,
      port: picked.port,
      stop: () => {
        // 窗口关了就把这份实例也收掉：对使用者来说「关窗口 = Guys 关了」
        void fetch(`http://127.0.0.1:${picked.port}/api/shutdown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token ?? ''}` },
          body: JSON.stringify({ reason: 'Guys 桌面版窗口关闭' }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => undefined);
      },
    };
  }
  if (picked.port !== base.serverPort) process.env.GUYS_PORT = String(picked.port);

  const instance = new Orchestrator();
  instance.use(new CliSink()).use(new LogSink());
  instance.start();
  const served = await serve(instance);
  orch = instance;

  const finalHost = instance.config.serverHost;
  const finalDisplay = finalHost === '0.0.0.0' || finalHost === '::' ? 'localhost' : finalHost;
  const url = `http://${finalDisplay}:${instance.config.serverPort}/`;
  writeRuntime({ pid: process.pid, port: instance.config.serverPort, host: finalHost, url });

  return {
    url,
    port: instance.config.serverPort,
    stop: () => {
      try {
        instance.stop();
      } catch {
        /* 忽略 */
      }
      try {
        served.close();
      } catch {
        /* 忽略 */
      }
    },
  };
}

/** 统一退出：只走这一条，保证服务、runtime.json、窗口一起清干净 */
function shutdown(exitCode = 0): void {
  if (stopping) return;
  stopping = true;
  if (orch) {
    try {
      clearRuntime();
    } catch {
      /* 忽略 */
    }
  }
  try {
    running?.stop();
  } catch {
    /* 忽略 */
  }
  running = null;
  orch = null;
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      win.destroy();
    } catch {
      /* 忽略 */
    }
  }
  app.exit(exitCode);
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? ([
          {
            label: APP_NAME,
            submenu: [
              { label: '关于 Guys', click: showAbout },
              { type: 'separator' },
              { role: 'hide', label: '隐藏 Guys' },
              { role: 'hideOthers', label: '隐藏其他' },
              { type: 'separator' },
              { label: '退出 Guys', accelerator: 'Cmd+Q', click: () => shutdown() },
            ],
          },
        ] as MenuItemConstructorOptions[])
      : []),
    {
      label: '文件',
      submenu: [
        {
          label: '重新加载界面',
          accelerator: 'CmdOrCtrl+R',
          click: () => mainWindow?.webContents.reload(),
        },
        {
          label: '在浏览器中打开',
          click: () => {
            if (running) void shell.openExternal(running.url);
          },
        },
        { label: '打开数据目录', click: () => void shell.openPath(dataDir) },
        { type: 'separator' },
        ...(isMac ? [] : ([{ label: '退出 Guys', accelerator: 'Ctrl+Q', click: () => shutdown() }] as MenuItemConstructorOptions[])),
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        {
          label: '开发者工具',
          accelerator: isMac ? 'Alt+Cmd+I' : 'F12',
          click: () => mainWindow?.webContents.toggleDevTools(),
        },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '检查更新…',
          click: () => {
            mainWindow?.webContents.executeJavaScript('window.__guysCheckUpdate && window.__guysCheckUpdate()').catch(() => undefined);
          },
        },
        { type: 'separator' },
        { label: '关于 Guys', click: showAbout },
        { label: '日志文件', click: () => void shell.openPath(join(dataDir, 'guys.log')) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function showAbout(): void {
  const options = {
    type: 'info' as const,
    title: '关于 Guys',
    message: `Guys ${app.getVersion()}`,
    detail:
      'Super Agent 工作台桌面版\n' +
      `数据目录：${dataDir}\n` +
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
    buttons: ['好的'],
  };
  if (mainWindow) void dialog.showMessageBox(mainWindow, options);
  else void dialog.showMessageBox(options);
}

function createWindow(url: string, iconPath: string): void {
  const icon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined;
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 660,
    title: APP_NAME,
    show: false,
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    icon,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  // 页面标题不覆盖窗口标题（工作台里切会话时标题别跟着乱跳）
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    mainWindow?.setTitle(APP_NAME);
  });
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    if (process.env.GUYS_DESKTOP_DEV === '1') mainWindow?.webContents.openDevTools({ mode: 'detach' });
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 外链走系统浏览器；窗口只允许停在本地工作台
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (target === url || target.startsWith(url)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || stopping) return;
    void dialog
      .showMessageBox({
        type: 'error',
        title: APP_NAME,
        message: '界面进程意外退出',
        detail: `原因：${details.reason}。可以重新加载界面，或退出重启 Guys。`,
        buttons: ['重新加载', '退出'],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => {
        if (response === 0) mainWindow?.webContents.reload();
        else shutdown();
      });
  });

  void mainWindow.loadURL(url);
}

async function boot(): Promise<void> {
  // 让内嵌服务端知道真实版本（安装包版本为准，而不是源码里的常量）
  process.env.GUYS_VERSION = app.getVersion();
  loadDotEnv(app.isPackaged ? join(dirname(process.execPath), '.env') : join(app.getAppPath(), '..', '.env'));
  ipcMain.handle('guys:show-item', (_e, file: string) => {
    try {
      shell.showItemInFolder(String(file ?? ''));
      return true;
    } catch {
      return false;
    }
  });
  dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });
  process.env.GUYS_DATA_DIR = dataDir;
  process.env.GUYS_OPEN = '0';

  const res = resolveResources();
  process.env.GUYS_WEB_DIR = res.webDir;
  process.env.GUYS_ASSETS_DIR = res.assetsDir;

  try {
    running = await startServer();
  } catch (err) {
    const message = (err as Error).message ?? '未知错误';
    dialog.showErrorBox('Guys 启动失败', `${message}\n\n数据目录：${dataDir}\n日志：${join(dataDir, 'guys.log')}`);
    app.exit(1);
    return;
  }

  // 界面上的「退出」按钮 → POST /api/shutdown → 走同一个 shutdown
  onShutdown(() => shutdown());

  buildMenu();
  createWindow(running.url, res.iconPath);
}

// ---- 单实例：第二次双击只唤起已有窗口 ----
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(boot);

  // 关掉最后一个窗口 = 退出（macOS 也如此：桌面版就是这一个窗口）
  app.on('window-all-closed', () => shutdown());

  // Cmd/Ctrl+Q / 系统注销、关机等路径
  app.on('before-quit', (event) => {
    if (stopping) return;
    event.preventDefault();
    shutdown();
  });

  app.on('activate', () => {
    if (!mainWindow && running && !stopping) {
      const res = resolveResources();
      createWindow(running.url, res.iconPath);
    }
  });
}