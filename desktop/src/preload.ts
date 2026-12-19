/**
 * 预加载脚本：只暴露一个只读标记，告诉页面「你在桌面窗口里」。
 * 页面本身仍然是普通网页（没有 Node 权限），沙箱打开。
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('guysDesktop', {
  showItemInFolder: (file: string) => ipcRenderer.invoke('guys:show-item', file),
  isDesktop: true,
  platform: process.platform,
  electron: process.versions.electron,
});