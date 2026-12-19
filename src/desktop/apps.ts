/**
 * 打开应用 / 标准文件夹（移植并扩展自 OpenSky 的 app/commands.js 程序表、app/windows-apps.js、app/linux.js）。
 *
 * 只允许固定白名单里的程序与五个标准文件夹；Windows 不做 PATH 搜索，只认固定安装位置或精确的包 ID。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 as winPath } from 'node:path';
import { FOLDERS, PROGRAMS, WINDOWS_APPS } from './commands.js';
import { findCommand } from '../runtime/computer.js';

export interface LaunchPlan {
  file: string;
  args: string[];
  detached?: boolean;
  label: string;
}

export interface LaunchEnv {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform | string;
  exists?: (file: string) => boolean;
  has?: (bin: string) => boolean;
}

/** 五个标准文件夹在各平台的路径（Windows 用 USERPROFILE；Linux 用 XDG 变量或 ~ 约定） */
export function folderPath(name: string, env: NodeJS.ProcessEnv, home: string, platform: string): string {
  const cap = name.charAt(0).toUpperCase() + name.slice(1);
  if (platform === 'win32') return winPath.join(env.USERPROFILE || home, cap);
  if (platform === 'darwin') return join(home, cap);
  const xdg: Record<string, string> = {
    desktop: 'DESKTOP',
    downloads: 'DOWNLOAD',
    documents: 'DOCUMENTS',
    pictures: 'PICTURES',
    videos: 'VIDEOS',
  };
  const key = `XDG_${xdg[name]}_DIR`;
  return env[key] || join(home, cap);
}

/* ------------------------------ Linux ------------------------------ */

const LINUX_APPS: Record<string, string[]> = {
  browser: ['xdg-open', 'https://www.google.com'],
  mail: ['xdg-email'],
  calculator: ['gnome-calculator'],
  calendar: ['gnome-calendar'],
  notes: ['obsidian'],
  chrome: ['chromium'],
  music: ['spotify'],
  spotify: ['spotify'],
  slack: ['slack'],
  camera: ['snapshot'],
  settings: ['omarchy-menu'],
  textedit: ['gnome-text-editor'],
  notepad: ['gnome-text-editor'],
  files: ['xdg-open', ''],
};

export function linuxPlan(name: string, o: LaunchEnv = {}): LaunchPlan {
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  const has = o.has ?? ((b: string) => Boolean(findCommand(b)));
  if (FOLDERS.includes(name)) {
    return { file: 'xdg-open', args: [folderPath(name, env, home, 'linux')], detached: true, label: name };
  }
  if (name === 'files') return { file: 'xdg-open', args: [home], detached: true, label: name };
  if (name === 'settings' && !has('omarchy-menu') && has('gnome-control-center')) {
    return { file: 'gnome-control-center', args: [], detached: true, label: name };
  }
  const row = LINUX_APPS[name];
  if (!row) throw new Error('Unknown Linux application');
  return { file: row[0]!, args: row.slice(1), detached: true, label: name };
}

/* ------------------------------ Windows ------------------------------ */

const WIN_OFFICE = (exe: string) => ['Microsoft Office/root/Office16/' + exe, 'Microsoft Office/Office16/' + exe];

interface WinApp {
  label: string;
  paths?: string[];
  user?: string;
  id?: string;
}

export const WINDOWS_APP_TABLE: Record<string, WinApp> = {
  edge: { label: 'Microsoft Edge', paths: ['Microsoft/Edge/Application/msedge.exe'] },
  word: { label: 'Word', paths: WIN_OFFICE('WINWORD.EXE') },
  excel: { label: 'Excel', paths: WIN_OFFICE('EXCEL.EXE') },
  vscode: { label: 'VS Code', paths: ['Microsoft VS Code/Code.exe'], user: 'Programs/Microsoft VS Code/Code.exe' },
  whatsapp: { label: 'WhatsApp', id: '5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App' },
  teams: { label: 'Teams', id: 'MSTeams_8wekyb3d8bbwe!MSTeams' },
};

function isRealFile(file: string): boolean {
  try {
    return statSync(file).isFile() && realpathSync.native(file).toLowerCase() === file.toLowerCase();
  } catch {
    return false;
  }
}

/** 按 OpenSky 的规则规划 Windows 应用启动：固定路径 + 精确包 ID，绝不走 PATH 搜索 */
export function windowsPlan(name: string, o: LaunchEnv = {}): LaunchPlan {
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  const exists = o.exists ?? isRealFile;
  if (FOLDERS.includes(name)) {
    return { file: 'explorer.exe', args: [folderPath(name, env, home, 'win32')], detached: true, label: name };
  }
  if ((WINDOWS_APPS as readonly string[]).includes(name)) {
    const app = WINDOWS_APP_TABLE[name]!;
    if (app.id) {
      const root = env.SystemRoot || 'C:\\Windows';
      return { file: winPath.join(root, 'explorer.exe'), args: ['shell:AppsFolder\\' + app.id], detached: true, label: app.label };
    }
    const candidates: string[] = [];
    const add = (root: string | undefined, relative: string) => {
      if (!root || !/^[a-z]:[\\/]/i.test(root) || root.split(/[\\/]/).includes('..')) return;
      candidates.push(winPath.join(root, relative));
    };
    for (const root of new Set([env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']])) {
      for (const relative of app.paths ?? []) add(root, relative);
    }
    if (app.user) add(env.LOCALAPPDATA, app.user);
    const file = candidates.find(exists);
    if (!file) throw new Error(app.label + ' was not found in a standard Windows installation.');
    return { file, args: [], detached: true, label: app.label };
  }
  const row = PROGRAMS[name];
  if (!row) throw new Error('Unknown Windows application');
  const target = row[1];
  const ps = env.SystemRoot ? winPath.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  return {
    file: ps,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `Start-Process '${target.replace(/'/g, "''")}'`],
    detached: true,
    label: name,
  };
}

/* ------------------------------ macOS ------------------------------ */

export function darwinPlan(name: string, o: LaunchEnv = {}): LaunchPlan {
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  if (FOLDERS.includes(name)) {
    return { file: 'open', args: [folderPath(name, env, home, 'darwin')], detached: true, label: name };
  }
  const row = PROGRAMS[name];
  if (!row) throw new Error('Unknown macOS application');
  return { file: 'open', args: ['-a', row[0]], detached: true, label: name };
}

export function planApp(platform: NodeJS.Platform | string, name: string, o: LaunchEnv = {}): LaunchPlan {
  if (platform === 'darwin') return darwinPlan(name, o);
  if (platform === 'win32') return windowsPlan(name, o);
  return linuxPlan(name, o);
}

export type SpawnLike = typeof nodeSpawn;

/** 真正启动：spawn（detached + stdio ignore），spawn 成功即返回，不等应用退出 */
export function launchApp(
  platform: NodeJS.Platform | string,
  name: string,
  o: LaunchEnv & { spawn?: SpawnLike; has?: (bin: string) => boolean; exists?: (f: string) => boolean } = {},
): Promise<LaunchPlan> {
  const plan = planApp(platform, name, o);
  const spawn = o.spawn ?? nodeSpawn;
  if (platform !== 'win32' && !(o.has?.(plan.file) ?? Boolean(findCommand(plan.file)))) {
    return Promise.reject(new Error('Could not open ' + plan.file + '. Is it installed?'));
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(plan.file, plan.args, { detached: true, stdio: 'ignore' });
    } catch {
      reject(new Error('Could not open ' + plan.file + '. Is it installed?'));
      return;
    }
    const onError = () => {
      child.removeListener('spawn', onSpawn);
      reject(new Error('Could not open ' + plan.file + '. Is it installed?'));
    };
    const onSpawn = () => {
      child.removeListener('error', onError);
      child.unref?.();
      resolve(plan);
    };
    child.once('error', onError);
    child.once('spawn', onSpawn);
  });
}

export { existsSync as launchFileExists };