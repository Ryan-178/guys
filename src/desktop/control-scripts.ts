// 由 OpenSky 的 app/controls/linux.js（AT-SPI 线协议）与 app/controls/windows.js（UI Automation）移植的内嵌脚本。
// 仅做了去除自指应用名的改动；协议与安全约束保持原样。

export const LINUX_ATSPI_HELPER = `
import dbus, hashlib, json, os, re, sys
from collections import deque
from Xlib import Xatom, display

ACCESSIBLE = 'org.a11y.atspi.Accessible'
COMPONENT = 'org.a11y.atspi.Component'
ACTION = 'org.a11y.atspi.Action'
REGISTRY = ('org.a11y.atspi.Registry', '/org/a11y/atspi/accessible/root')
# Numeric AtspiRole and AtspiStateType values are stable on the wire.
ROLES = {7: 'checkbox', 35: 'menuitem', 37: 'tab', 43: 'button',
         44: 'radio', 88: 'link', 130: 'switch'}
WINDOWS = {16, 23, 69}  # dialog, frame, window
INPUTS = {11, 40, 51, 52, 61, 79}  # combo, password, slider, spin, text, entry
ACTIVE = 1 << 1
VISIBLE = (1 << 25) | (1 << 30)  # showing and visible
ENABLED = (1 << 8) | (1 << 24)   # enabled and sensitive
EXCLUDED = (1 << 6) | (1 << 7) | (1 << 15) | (1 << 27)  # defunct, editable, iconified, stale
PRIVATE = re.compile(r'@|://|www\\.|(?:\\d[ -]?){6}|[\\w+=/-]{24}|\\b(?:sk-|gh[pousr]_|xox[baprs]-)|'
                     r'\\b(?:bearer|otp|password|passcode|secret|token|api[ _-]?key|verification code)\\b', re.I)

def identity(*parts):
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:32]

def xproperty(win, name, kind):
    prop = win.get_property(x.intern_atom(name, only_if_exists=True), kind, 0, 1)
    return prop.value[0]

def focused():
    wid = xproperty(root, '_NET_ACTIVE_WINDOW', Xatom.WINDOW)
    win = x.create_resource_object('window', wid)
    pid = xproperty(win, '_NET_WM_PID', Xatom.CARDINAL)
    if pid <= 1 or pid == os.getppid():
        return None
    focus = x.get_input_focus().focus
    for _ in range(8):
        if focus == win:
            return (wid, pid)
        if not focus or focus == root:
            break
        focus = focus.query_tree().parent
    return None

def unobstructed(wid, cx, cy):
    # Ask X which stacked window contains this point. Descend through
    # window-manager decorations without moving or sampling the pointer.
    top = root
    for _ in range(8):
        top = top.translate_coords(root, cx, cy).child
        if not top:
            break
        if top.id == wid:
            return True
    return False

def call(obj, method, signature='', *args, interface=ACCESSIBLE):
    return bus.call_blocking(*obj, interface, method, signature, args, timeout=0.15)

def prop(obj, name, interface=ACCESSIBLE):
    return call(obj, 'Get', 'ss', interface, name, interface='org.freedesktop.DBus.Properties')

def state(obj):
    bits = call(obj, 'GetState')[0]
    return bits if bits & VISIBLE == VISIBLE and not bits & EXCLUDED else 0

def children(obj):
    items = call(obj, 'GetChildren')
    if len(items) > 512:
        raise ValueError()
    return items

def active_window(pid):
    windows = []
    for app in children(REGISTRY):
        if not app[0].startswith(':'):
            continue
        owner = bus.call_blocking('org.freedesktop.DBus', '/org/freedesktop/DBus',
                                  'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
                                  's', (app[0],), timeout=0.15)
        if owner != pid:
            continue
        for win in children(app):
            if win[0] == app[0] and state(win) & ACTIVE and call(win, 'GetRole') in WINDOWS:
                windows.append(win)
    return windows[0] if len(windows) == 1 else None

def extents(obj):
    return call(obj, 'GetExtents', 'u', 0, interface=COMPONENT)

def hit(win, target):
    # Resolve the current hit independently. Never send a caller-provided
    # object path to D-Bus, and never use a coordinate click as a fallback.
    cx = target['x'] + target['width'] // 2
    cy = target['y'] + target['height'] // 2
    obj = win
    for _ in range(32):
        child = call(obj, 'GetAccessibleAtPoint', 'iiu', cx, cy, 0, interface=COMPONENT)
        if child[0] != win[0] or child == obj or child[1] == '/org/a11y/atspi/null':
            break
        if identity(child) == target['id']:
            return child
        if not state(child) or call(child, 'GetRole') in INPUTS | WINDOWS:
            break
        obj = child
    return None

def describe(obj, role, bits, frame, wid):
    if role not in ROLES or bits & ENABLED != ENABLED:
        return None
    left, top, width, height = extents(obj)
    fx, fy, fw, fh = frame
    if not (0 < width and 0 < height and max(0, fx) <= left and max(0, fy) <= top
            and left + width <= min(screen.width_in_pixels, fx + fw)
            and top + height <= min(screen.height_in_pixels, fy + fh)
            and unobstructed(wid, left + width // 2, top + height // 2)):
        return None
    name = prop(obj, 'Name')
    if not (0 < len(name) <= 96 and name.strip() and name.isprintable()) or PRIVATE.search(name):
        return None
    return dict(id=identity(obj), role=ROLES[role], name=name,
                x=left, y=top, width=width, height=height)

def snapshot(win, frame, wid):
    controls = []
    pending = deque([(win, 0)])
    seen = set()
    while pending and len(controls) < 64:
        obj, depth = pending.popleft()
        if obj in seen:
            continue
        seen.add(obj)
        bits = state(obj)
        if not bits:
            continue
        role = call(obj, 'GetRole')
        if role in INPUTS or (role in WINDOWS and obj != win):
            continue
        control = describe(obj, role, bits, frame, wid)
        if control and hit(win, control) == obj:
            controls.append(control)
        room = 256 - len(seen) - len(pending)
        if depth < 32 and room > 0:
            for child in children(obj)[:room]:
                if child[0] == win[0]:
                    pending.append((child, depth + 1))
    return controls

def verify(win, frame, owner, target, press):
    obj = hit(win, target)
    if not obj:
        return False
    role = call(obj, 'GetRole')
    if role == 43:
        if prop(obj, 'NActions', ACTION) != 1:
            return False
        if call(obj, 'GetName', 'i', 0, interface=ACTION).casefold() not in ('click', 'press', 'activate'):
            return False
    elif press:
        return False
    if describe(obj, role, state(obj), frame, owner[0]) != target:
        return False
    if not state(win) & ACTIVE or focused() != owner:
        return False
    return not press or bool(call(obj, 'DoAction', 'i', 0, interface=ACTION))

def main(request):
    global x, root, screen, bus
    x = display.Display()
    screen = x.screen()
    root = screen.root
    owner = focused()
    if not owner:
        return None
    address = dbus.SessionBus().call_blocking('org.a11y.Bus', '/org/a11y/bus',
              'org.a11y.Bus', 'GetAddress', '', (), timeout=0.15)
    bus = dbus.bus.BusConnection(address)
    win = active_window(owner[1])
    if not win:
        return None
    token, frame = identity(owner, win), extents(win)
    if request['op'] == 'snapshot':
        controls = snapshot(win, frame, owner[0])
        if state(win) & ACTIVE and focused() == owner:
            return dict(window=token, controls=controls)
        return None
    if token != request['window']:
        return False
    return verify(win, frame, owner, request['control'], request['op'] == 'press')

print(json.dumps(main(json.load(sys.stdin))))
`;

export const WIN_UIA_HELPER = `
$ErrorActionPreference = 'Stop'
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
# Use the installed .NET Framework's WPF assemblies directly. A name-only
# Add-Type can spend the entire input deadline searching for a module.
$wpf = [IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), 'WPF')
$references = foreach ($lib in 'WindowsBase', 'UIAutomationTypes', 'UIAutomationClient') {
  $file = [IO.Path]::Combine($wpf, $lib + '.dll')
  [void][Reflection.Assembly]::LoadFrom($file)
  $file
}
Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'))
Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows;
using System.Windows.Automation;

public sealed class ControlInfo {
  public string id, role, name;
  public double x, y, width, height;

  public bool Same(ControlInfo other) {
    return other != null && id == other.id && role == other.role && name == other.name &&
      x == other.x && y == other.y && width == other.width && height == other.height;
  }
}

public sealed class ActiveWindow {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, int flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pixel point);
  struct Pixel { public int x, y; }

  public string window;
  public List<ControlInfo> controls = new List<ControlInfo>();
  readonly IntPtr handle;
  readonly int owner, self;
  readonly AutomationElement root;
  readonly CacheRequest cache = new CacheRequest();
  readonly TreeWalker walker = TreeWalker.ControlViewWalker;
  readonly Stopwatch timer = Stopwatch.StartNew();
  int remaining = 512;
  AutomationElement target;

  static string Identity(AutomationElement element, string prefix) {
    int[] id = element.GetRuntimeId();
    if (id == null || id.Length == 0) throw new InvalidOperationException();
    using (var sha = SHA256.Create()) {
      var bytes = Encoding.UTF8.GetBytes(prefix + ":" + String.Join(".", id));
      return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }
  }

  public ActiveWindow(int self) {
    this.self = self;
    // PER_MONITOR_AWARE_V2 keeps the native hit test in UIA physical pixels.
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
      throw new InvalidOperationException();
    handle = GetForegroundWindow();
    GetWindowThreadProcessId(handle, out owner);
    if (self <= 0 || owner == self || owner <= 0 || !Active()) throw new InvalidOperationException();
    root = AutomationElement.FromHandle(handle);
    if (root.Current.ProcessId == self || root.Current.IsPassword || root.Current.IsOffscreen)
      throw new InvalidOperationException();
    using (var app = Process.GetProcessById(owner))
      window = Identity(root, owner + ":" + app.StartTime.Ticks + ":" + handle);
    cache.Add(AutomationElement.ControlTypeProperty);
    cache.Add(AutomationElement.ProcessIdProperty);
    cache.Add(AutomationElement.IsPasswordProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
  }

  public bool Active() {
    int pid;
    return handle != IntPtr.Zero && GetForegroundWindow() == handle &&
      GetWindowThreadProcessId(handle, out pid) != 0 && pid == owner &&
      IsWindowVisible(handle) && IsWindowEnabled(handle) && !IsIconic(handle);
  }

  bool Allowed(AutomationElement element) {
    var info = element.Cached;
    var type = info.ControlType;
    return info.ProcessId > 0 && info.ProcessId != self && info.IsEnabled && !info.IsPassword && !info.IsOffscreen &&
      type != ControlType.Edit && type != ControlType.ComboBox && type != ControlType.Spinner &&
      type != ControlType.Window;
  }

  static string Role(ControlType type) {
    if (type == ControlType.Button) return "button";
    if (type == ControlType.Hyperlink) return "link";
    if (type == ControlType.CheckBox) return "checkbox";
    if (type == ControlType.TabItem) return "tab";
    if (type == ControlType.RadioButton) return "radio";
    if (type == ControlType.MenuItem) return "menuitem";
    return null;
  }

  AutomationElement Hit(int x, int y) {
    var hwnd = WindowFromPoint(new Pixel { x = x, y = y });
    if (hwnd == IntPtr.Zero || GetAncestor(hwnd, 2 /* GA_ROOT */) != handle) return null;
    var element = AutomationElement.FromPoint(new Point(x, y));
    // A button's caption or icon can be the deepest element at its center.
    for (int i = 0; i < 4 && element != null; i++) {
      var type = element.Current.ControlType;
      if (type != ControlType.Text && type != ControlType.Image) return element;
      element = walker.GetParent(element);
    }
    return null;
  }

  ControlInfo Read(AutomationElement element) {
    var info = element.Cached;
    string role = Role(info.ControlType);
    var box = info.BoundingRectangle;
    if (role == null || box.IsEmpty || box.Width < 1 || box.Height < 1) return null;
    int x = checked((int)Math.Floor(box.X + box.Width / 2));
    int y = checked((int)Math.Floor(box.Y + box.Height / 2));
    var hit = Hit(x, y);
    if (hit == null || !Automation.Compare(element, hit)) return null;
    if (role == "button" && (bool)element.GetCurrentPropertyValue(AutomationElement.IsTogglePatternAvailableProperty))
      role = "switch";
    // Never cache Name across the tree or inspect text/value patterns.
    string name = element.Current.Name;
    if (String.IsNullOrWhiteSpace(name) || name.Length > 96) return null;
    return new ControlInfo {
      id = Identity(element, info.ProcessId.ToString()), role = role, name = name,
      x = box.X, y = box.Y, width = box.Width, height = box.Height
    };
  }

  bool Done() {
    return remaining <= 0 || timer.ElapsedMilliseconds >= 600 || controls.Count >= 96;
  }

  public void Walk() { Visit(root, 0); }

  void Visit(AutomationElement parent, int depth) {
    if (depth >= 32 || Done()) return;
    var node = walker.GetFirstChild(parent, cache);
    while (node != null && !Done()) {
      remaining--;
      if (Allowed(node)) {
        var row = Read(node);
        if (row != null) controls.Add(row);
        Visit(node, depth + 1);
      }
      if (Done()) return;
      node = walker.GetNextSibling(node, cache);
    }
  }

  public void Probe(int x, int y) {
    var hit = Hit(x, y);
    if (hit == null) return;
    var node = hit.GetUpdatedCache(cache);
    var ancestor = node;
    for (int depth = 0; depth < 32 && ancestor != null; depth++) {
      if (!Allowed(ancestor)) return;
      ancestor = walker.GetParent(ancestor, cache);
      if (ancestor != null && Automation.Compare(ancestor, root)) {
        var row = Read(node);
        object pattern;
        if (row != null && (row.role != "button" ||
            node.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))) {
          target = node;
          controls.Add(row);
        }
        return;
      }
    }
  }

  public bool Press() {
    object pattern;
    if (target == null || controls.Count != 1 || controls[0].role != "button" ||
        !target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return false;
    var current = target.GetUpdatedCache(cache);
    if (!Allowed(current) || !controls[0].Same(Read(current)) ||
        !current.Current.IsEnabled || !Active()) return false;
    ((InvokePattern)pattern).Invoke();
    return true;
  }
}
'@
$line = [Console]::ReadLine()
if ($null -eq $line) { exit 0 }
$request = ConvertFrom-Json -InputObject $line
$view = [ActiveWindow]::new($request.self)
if ($request.window) {
  if ($request.window -cne $view.window) { exit 1 }
  $view.Probe($request.x, $request.y)
} else {
  $view.Walk()
}
if (!$view.Active()) { exit 1 }
$writer.WriteLine((ConvertTo-Json -InputObject $view -Depth 4 -Compress))
if ($request.press -and [Console]::ReadLine() -ceq 'invoke') {
  $writer.WriteLine($view.Press().ToString().ToLowerInvariant())
}
`;
