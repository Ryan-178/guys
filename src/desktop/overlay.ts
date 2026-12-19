/**
 * 桌面标注叠加层（对应 OpenSky 的 overlay / label 窗口：label / box / line / 编号徽章）。
 *
 * - Linux / macOS：一个常驻 python3 + tkinter 小进程，把标注画成「无边框、置顶、不抢焦点」的小窗口，
 *   TTL 到期自动消失（本机与 Xvfb 实测通过）；
 * - Windows：每个标注起一个一次性 PowerShell(WPF) 透明全屏画布进程，显示 ttl 后退出（clear 时直接结束）；
 * - 都不可用时退化为 NullOverlay：操作仍然生效，只是没有视觉标注（返回值里会说明）。
 *
 * 坐标一律是物理截图像素（由 controller 换算并裁剪到屏幕内）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { findCommand } from '../runtime/computer.js';

export type OverlayMark =
  | { kind: 'label'; x: number; y: number; text: string }
  | { kind: 'point'; x: number; y: number; text?: string }
  | { kind: 'box'; x: number; y: number; w: number; h: number; text?: string }
  | { kind: 'line'; x: number; y: number; w: number; h: number }
  | { kind: 'numbers'; points: Array<{ x: number; y: number; n: number }> };

export interface OverlayService {
  readonly backend: string;
  available(): boolean;
  show(marks: OverlayMark[], ttlMs?: number): Promise<boolean>;
  clear(): void;
  close(): void;
}

/* ------------------------- python3 + tkinter ------------------------- */

export const PY_OVERLAY = String.raw`
import sys, json, select
import tkinter as tk
root = tk.Tk()
root.withdraw()
screen_w = root.winfo_screenwidth()
screen_h = root.winfo_screenheight()
windows = []
timer = None

def clear():
    global timer
    if timer is not None:
        try:
            root.after_cancel(timer)
        except Exception:
            pass
        timer = None
    for w in windows:
        try:
            w.destroy()
        except Exception:
            pass
    del windows[:]

def make_badge(text, x, y, w, h, bg, fg, font_size=13):
    t = tk.Toplevel(root)
    t.overrideredirect(True)
    try:
        t.attributes('-topmost', True)
    except Exception:
        pass
    t.configure(bg=bg)
    tk.Label(t, text=text, bg=bg, fg=fg, font=('Helvetica', font_size, 'bold'), padx=0, pady=0).pack(fill='both', expand=True)
    px = max(0, min(screen_w - w, int(x)))
    py = max(0, min(screen_h - h, int(y)))
    t.geometry('%dx%d+%d+%d' % (w, h, px, py))
    t.update_idletasks()
    windows.append(t)

def show(marks, ttl):
    clear()
    for m in marks:
        k = m.get('kind')
        if k in ('label', 'point'):
            text = (m.get('text') or ('●' if k == 'point' else ''))[:400]
            t = tk.Toplevel(root)
            t.overrideredirect(True)
            try:
                t.attributes('-topmost', True)
            except Exception:
                pass
            tk.Label(t, text=text, bg='#FFD400', fg='#111111', font=('Helvetica', 13, 'bold'), padx=10, pady=5, bd=2, relief='solid').pack()
            t.update_idletasks()
            w = t.winfo_reqwidth()
            h = t.winfo_reqheight()
            x = int(m['x']) - w // 2
            y = int(m['y']) - h - 14
            if y < 0:
                y = int(m['y']) + 16
            px = max(0, min(screen_w - w, x))
            py = max(0, min(screen_h - h, y))
            t.geometry('+%d+%d' % (px, py))
            windows.append(t)
        elif k in ('box', 'line'):
            x = int(m['x']); y = int(m['y']); w = max(4, int(m['w'])); h = max(2, int(m['h']))
            col = '#FF3B30' if k == 'box' else '#0A84FF'
            th = 3
            edges = [(x, y, w + th, th), (x, y + h, w + th, th), (x, y, th, h + th), (x + w, y, th, h + th)]
            for (ex, ey, ew, eh) in edges:
                make_badge('', ex, ey, ew, eh, col, col, 1)
            if m.get('text'):
                t = tk.Toplevel(root)
                t.overrideredirect(True)
                try:
                    t.attributes('-topmost', True)
                except Exception:
                    pass
                tk.Label(t, text=str(m['text'])[:400], bg=col, fg='#FFFFFF', font=('Helvetica', 11, 'bold'), padx=6, pady=2).pack()
                t.update_idletasks()
                px = max(0, min(screen_w - t.winfo_reqwidth(), x))
                py = max(0, min(screen_h - t.winfo_reqheight(), y - t.winfo_reqheight() - 2))
                t.geometry('+%d+%d' % (px, py))
                windows.append(t)
        elif k == 'numbers':
            for p in m.get('points', []):
                bx = int(p['x']) - 16
                by = int(p['y']) - 13
                make_badge(str(p['n']), bx, by, 32, 26, '#FFD400', '#111111', 12)
    if ttl:
        global timer
        timer = root.after(int(ttl), clear)

def poll():
    try:
        while True:
            r, _, _ = select.select([sys.stdin], [], [], 0)
            if not r:
                break
            line = sys.stdin.readline()
            if not line:
                clear()
                root.quit()
                return
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            op = msg.get('op')
            if op == 'show':
                show(msg.get('marks', []), msg.get('ttl', 4000))
            elif op == 'clear':
                clear()
            elif op == 'quit':
                clear()
                root.quit()
                return
    except Exception:
        pass
    try:
        root.after(25, poll)
    except Exception:
        pass

sys.stdout.write('ready\n')
sys.stdout.flush()
root.after(25, poll)
root.mainloop()
`;

class PythonOverlay implements OverlayService {
  readonly backend = 'tkinter';
  private child: ChildProcess | null = null;
  private ready: Promise<boolean> | null = null;
  private python: string;

  constructor(python: string) {
    this.python = python;
  }

  available(): boolean {
    return true;
  }

  private start(): Promise<boolean> {
    if (this.ready) return this.ready;
    this.ready = new Promise<boolean>((resolve) => {
      let ok = false;
      let settled = false;
      const done = (v: boolean) => {
        if (settled) return;
        settled = true;
        ok = v;
        resolve(v);
        if (!v && this.ready) {
          // 启动失败后允许下次重试
          this.ready = null;
        }
      };
      let child: ChildProcess;
      try {
        child = spawn(this.python, ['-I', '-B', '-c', PY_OVERLAY], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
      } catch {
        done(false);
        return;
      }
      this.child = child;
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (String(chunk).includes('ready')) done(true);
      });
      child.stdin?.on('error', () => {});
      child.once('error', () => done(false));
      child.once('exit', () => {
        if (this.child === child) this.child = null;
        this.ready = null;
        done(false);
      });
      const timer = setTimeout(() => done(ok), 4000);
      timer.unref?.();
    });
    return this.ready;
  }

  async show(marks: OverlayMark[], ttlMs = 4000): Promise<boolean> {
    if (!(await this.start())) return false;
    try {
      this.child?.stdin?.write(JSON.stringify({ op: 'show', marks, ttl: ttlMs }) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  clear(): void {
    try {
      this.child?.stdin?.write('{"op":"clear"}\n');
    } catch {
      // 进程已退出
    }
  }

  close(): void {
    try {
      this.child?.stdin?.write('{"op":"quit"}\n');
    } catch {
      // 进程已退出
    }
    try {
      this.child?.kill();
    } catch {
      // ignore
    }
    this.child = null;
    this.ready = null;
  }
}

/* ------------------------- Windows：PowerShell WPF ------------------------- */

export const WIN_OVERLAY_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
$input64 = [Console]::In.ReadToEnd().Trim()
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($input64)) | ConvertFrom-Json
$sw = [double][System.Windows.SystemParameters]::PrimaryScreenWidth
$sh = [double][System.Windows.SystemParameters]::PrimaryScreenHeight
$win = New-Object System.Windows.Window
$win.WindowStyle = [System.Windows.WindowStyle]::None
$win.AllowsTransparency = $true
$win.Background = [System.Windows.Media.Brushes]::Transparent
$win.Topmost = $true
$win.ShowInTaskbar = $false
$win.ShowActivated = $false
$win.WindowState = [System.Windows.WindowState]::Maximized
$canvas = New-Object System.Windows.Controls.Canvas
$canvas.Background = [System.Windows.Media.Brushes]::Transparent
$win.Content = $canvas
function Brush($hex) { return (New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.ColorConverter]::ConvertFromString($hex))) }
function Add-Badge($text, [double]$x, [double]$y, [double]$w, [double]$h, $bg, $fg, [double]$size) {
  $b = New-Object System.Windows.Controls.Border
  $b.Background = Brush $bg
  $b.BorderBrush = Brush '#111111'
  $b.BorderThickness = New-Object System.Windows.Thickness(1)
  $tb = New-Object System.Windows.Controls.TextBlock
  $tb.Text = [string]$text
  $tb.Foreground = Brush $fg
  $tb.FontWeight = [System.Windows.FontWeights]::Bold
  $tb.FontSize = $size
  $tb.TextAlignment = [System.Windows.TextAlignment]::Center
  $tb.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $b.Child = $tb
  $b.Width = $w; $b.Height = $h
  $canvas.Children.Add($b) | Out-Null
  if ($x -lt 0) { $x = 0 }; if ($y -lt 0) { $y = 0 }
  if ($x + $w -gt $sw) { $x = $sw - $w }; if ($y + $h -gt $sh) { $y = $sh - $h }
  [System.Windows.Controls.Canvas]::SetLeft($b, $x)
  [System.Windows.Controls.Canvas]::SetTop($b, $y)
}
foreach ($m in $payload.marks) {
  $x = [double]$m.x; $y = [double]$m.y
  switch ([string]$m.kind) {
    'label' {
      $w = 18 + 8.2 * ([string]$m.text).Length; if ($w -lt 60) { $w = 60 }
      $bx = $x - $w / 2; $by = $y - 42; if ($by -lt 0) { $by = $y + 18 }
      Add-Badge $m.text $bx $by $w 32 '#FFD400' '#111111' 15
    }
    'point' {
      $t = [string]$m.text; if (-not $t) { $t = '●' }
      $w = 18 + 8.2 * $t.Length; if ($w -lt 40) { $w = 40 }
      Add-Badge $t ($x - $w / 2) ($y - 42) $w 32 '#FFD400' '#111111' 15
    }
    'box' {
      $w = [double]$m.w; $h = [double]$m.h
      $r = New-Object System.Windows.Shapes.Rectangle
      $r.Stroke = Brush '#FF3B30'; $r.StrokeThickness = 3; $r.Width = $w; $r.Height = $h
      $canvas.Children.Add($r) | Out-Null
      [System.Windows.Controls.Canvas]::SetLeft($r, $x); [System.Windows.Controls.Canvas]::SetTop($r, $y)
      if ($m.text) { Add-Badge ([string]$m.text) $x $y 10 22 '#FF3B30' '#FFFFFF' 12 }
    }
    'line' {
      $w = [double]$m.w; $h = [double]$m.h
      $r = New-Object System.Windows.Shapes.Rectangle
      $r.Stroke = Brush '#0A84FF'; $r.StrokeThickness = 3; $r.Width = $w; $r.Height = $h
      $canvas.Children.Add($r) | Out-Null
      [System.Windows.Controls.Canvas]::SetLeft($r, $x); [System.Windows.Controls.Canvas]::SetTop($r, $y)
    }
    'numbers' {
      foreach ($p in $m.points) { Add-Badge ([string]$p.n) ([double]$p.x - 16) ([double]$p.y - 13) 32 26 '#FFD400' '#111111' 14 }
    }
  }
}
$win.Show()
$end = (Get-Date).AddMilliseconds([double]$payload.ttl)
while ((Get-Date) -lt $end) {
  [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([Action]{}, [System.Windows.Threading.DispatcherPriority]::Background)
  Start-Sleep -Milliseconds 30
}
$win.Close()
`;

function psEncode(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

class WindowsOverlay implements OverlayService {
  readonly backend = 'wpf';
  private child: ChildProcess | null = null;
  private shell: string;

  constructor(shell: string) {
    this.shell = shell;
  }

  available(): boolean {
    return true;
  }

  show(marks: OverlayMark[], ttlMs = 4000): Promise<boolean> {
    this.clear();
    return new Promise<boolean>((resolve) => {
      const payload = Buffer.from(JSON.stringify({ marks, ttl: ttlMs }), 'utf8').toString('base64');
      const script = WIN_OVERLAY_PS1;
      let child: ChildProcess;
      try {
        child = spawn(this.shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', psEncode(script)], {
          stdio: ['pipe', 'ignore', 'ignore'],
          windowsHide: true,
        });
      } catch {
        resolve(false);
        return;
      }
      this.child = child;
      const timer = setTimeout(() => resolve(true), 1200);
      timer.unref?.();
      child.once('error', () => resolve(false));
      child.once('spawn', () => resolve(true));
      // 脚本自己读 stdin 拿到这段 base64（避免超长命令行）
      try {
        child.stdin?.end(payload, 'utf8');
      } catch {
        // ignore
      }
    });
  }

  clear(): void {
    if (this.child && this.child.exitCode === null) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
    }
    this.child = null;
  }

  close(): void {
    this.clear();
  }
}

/* ------------------------- 空实现 ------------------------- */

export class NullOverlay implements OverlayService {
  readonly backend = 'none';
  available(): boolean {
    return false;
  }
  async show(): Promise<boolean> {
    return false;
  }
  clear(): void {}
  close(): void {}
}

/* ------------------------- 工厂与探测 ------------------------- */

export interface OverlayProbe {
  available: boolean;
  backend: 'tkinter' | 'wpf' | 'none';
  reason?: string;
}

export function createOverlay(platform: NodeJS.Platform | string = process.platform, env: NodeJS.ProcessEnv = process.env): OverlayService {
  if (platform === 'win32') {
    const shell = env.SystemRoot
      ? `${env.SystemRoot.replace(/\\+$/, '')}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
      : findCommand('powershell') ?? findCommand('pwsh');
    return shell ? new WindowsOverlay(shell) : new NullOverlay();
  }
  const python = env.GUYS_PYTHON || (platform === 'linux' ? '/usr/bin/python3' : findCommand('python3') ?? 'python3');
  return new PythonOverlay(python);
}

/** 探测当前环境是否能显示标注窗口（跑一次 python3 -c "import tkinter"） */
export function probeOverlay(platform: NodeJS.Platform | string = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<OverlayProbe> {
  if (platform === 'win32') {
    const shell = findCommand('powershell') ?? findCommand('pwsh');
    return Promise.resolve(
      shell ? { available: true, backend: 'wpf' } : { available: false, backend: 'none', reason: '没找到 PowerShell' },
    );
  }
  if (platform !== 'linux' && platform !== 'darwin') {
    return Promise.resolve({ available: false, backend: 'none', reason: '不支持的平台' });
  }
  const python = env.GUYS_PYTHON || (platform === 'linux' ? '/usr/bin/python3' : findCommand('python3') ?? 'python3');
  const args = platform === 'linux' && !env.GUYS_PYTHON ? ['-c', 'import tkinter'] : ['-I', '-B', '-c', 'import tkinter'];
  return new Promise((resolve) => {
    execFile(python, args, { timeout: 3000 }, (error) =>
      resolve(
        error
          ? { available: false, backend: 'none', reason: '没有可用的 python3 + tkinter（Debian/Ubuntu：apt install python3-tk）' }
          : { available: true, backend: 'tkinter' },
      ),
    );
  });
}