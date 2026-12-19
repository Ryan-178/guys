/** 应用版本：桌面版启动时会用 app.getVersion() 覆盖 GUYS_VERSION，保证与安装包一致 */
export const GUYS_VERSION = '1.7.0';

export function appVersion(): string {
  return process.env.GUYS_VERSION?.trim() || GUYS_VERSION;
}

export function compareVersions(a: string, b: string): number {
  const norm = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .map((x) => parseInt(x, 10) || 0);
  const x = norm(a);
  const y = norm(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}