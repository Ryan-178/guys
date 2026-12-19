import { spawn } from 'node:child_process';

/** PowerShell 单引号字符串：内部单引号写两遍 */
function psQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * 原生提示框。只在 Windows 上用，且只在「没有控制台可看」的形态下调用：
 * 双击启动后黑窗没了，启动失败如果只写日志，用户看到的就是「点了没反应」。
 * 用 -EncodedCommand 传脚本，避免中文在 cmd 里被转码搞坏。
 */
export function messageBox(title: string, text: string): void {
  if (process.platform !== 'win32') return;
  const script =
    'Add-Type -AssemblyName PresentationFramework;' +
    `[System.Windows.MessageBox]::Show(${psQuote(text)},${psQuote(title)},'OK','Information') | Out-Null`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 弹不出来也不能影响退出流程
  }
}