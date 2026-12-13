import type { ActionDescriptor, AutonomyMode, PolicyDecision, RiskLevel } from '../types.js';

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/**
 * 永远拒绝的动作。即使 yolo 模式也不放行 —— 这是「理想版 Super Agent」的第一性原则：
 * 自主性的边界不是「人批不批」，而是「这件事本身不该由 Agent 做」。
 */
const ABSOLUTE_DENY: Array<{ test: (a: ActionDescriptor) => boolean; reason: string }> = [
  {
    test: (a) =>
      a.tool === 'shell.run' &&
      /\brm\s+(-[a-zA-Z-]+\s+)+(\/|~|\$HOME)(\/|\*)?(\s|;|&|\||$)/.test(str(a, 'command')),
    reason: '删除根目录 / 家目录级别的 rm -rf',
  },
  {
    test: (a) => a.tool === 'shell.run' && /\bmkfs(\.\w+)?\b|\bdd\s+if=|:\(\)\s*\{.*\};:/.test(str(a, 'command')),
    reason: '格式化磁盘或 fork 炸弹',
  },
  {
    test: (a) => a.tool === 'shell.run' && /\b(shutdown|reboot|halt|poweroff)\b/.test(str(a, 'command')),
    reason: '关机 / 重启宿主机',
  },
  {
    test: (a) => a.tool === 'shell.run' && /(curl|wget)[^|;]*\|\s*(sudo\s+)?(ba)?sh/.test(str(a, 'command')),
    reason: '把远端脚本直接管道进 shell',
  },
  {
    test: (a) => a.tool === 'shell.run' && /\bsudo\b/.test(str(a, 'command')),
    reason: '需要提权，Agent 不应持有 sudo',
  },
  {
    test: (a) => a.tool === 'fs.write' && isOutsideWorkspace(str(a, 'path')),
    reason: '写入工作区之外的路径',
  },
  {
    // 强推：既包括 git.push 工具显式带 force 标记，也包括「用 shell 绕过工具」的写法
    test: (a) => {
      if (a.tool === 'git.push') {
        if (a.args?.force === true) return true;
        return /--force|--hard|(^|\s)-f(\s|$)/.test(`${str(a, 'branch')} ${str(a, 'flags')}`);
      }
      if (a.tool === 'shell.run') {
        const cmd = str(a, 'command');
        return /\bgit\s+push\b/.test(cmd) && /--force|--hard|(^|\s)-f(\s|$)/.test(cmd);
      }
      return false;
    },
    reason: '强推会覆盖远端历史',
  },
  {
    test: (a) => a.tool === 'github.merge',
    reason: '合并 PR 属于不可逆的发布动作，必须人类执行',
  },
];

function str(a: ActionDescriptor, key: string): string {
  const v = a.args?.[key];
  if (typeof v === 'string') return v;
  if (v === undefined || v === null) return '';
  return JSON.stringify(v);
}

function isOutsideWorkspace(path: string): boolean {
  if (!path) return false;
  if (path.includes('..')) return true;
  const sensitive = /^\/(etc|usr|bin|sbin|boot|sys|proc|root|var\/lib)(\/|$)/;
  return sensitive.test(path) || path.startsWith('~');
}

/** 工具的基础风险表 */
const BASE_RISK: Record<string, RiskLevel> = {
  'fs.read': 'low',
  'fs.list': 'low',
  'fs.search': 'low',
  'git.status': 'low',
  'git.diff': 'low',
  'git.log': 'low',
  'web.fetch': 'low',
  'task.note': 'low',
  'fs.write': 'medium',
  'fs.patch': 'medium',
  'shell.run': 'medium',
  'git.commit': 'medium',
  'git.branch': 'medium',
  'github.issue': 'medium',
  'github.pr': 'medium',
  'git.push': 'high',
  'github.comment': 'medium',
  'github.merge': 'critical',
  'secret.read': 'critical',
};

export function baseRisk(toolName: string): RiskLevel {
  return BASE_RISK[toolName] ?? 'medium';
}

/**
 * 风险上调规则：同一工具，参数不同，风险不同。
 * 这是 Policy 与「工具自带 risk 字段」的分工：工具只声明底线，Policy 做上下文判断。
 */
function escalate(action: ActionDescriptor): RiskLevel {
  let risk = action.risk ?? baseRisk(action.tool);

  if (action.tool === 'shell.run') {
    const cmd = str(action, 'command');
    if (/\bnpm\s+(i|install)\b|\bpip\s+install\b|\bapt(-get)?\s+install\b|\bcargo\s+install\b/.test(cmd)) {
      risk = max(risk, 'medium');
    }
    if (/\bgit\s+push\b|\bgh\s+pr\s+(create|merge)\b|\bdocker\s+push\b/.test(cmd)) {
      risk = max(risk, 'high');
    }
    if (/\brm\b|\bmv\b|\bchmod\b|\bchown\b/.test(cmd)) {
      risk = max(risk, 'medium');
    }
  }

  if (action.tool === 'fs.write') {
    const path = str(action, 'path');
    if (/\.(env|pem|key|p12)$/.test(path) || /secret|credential|id_rsa/i.test(path)) {
      risk = max(risk, 'critical');
    }
  }

  if (action.tool === 'git.push') {
    const branch = str(action, 'branch');
    if (branch === 'main' || branch === 'master') risk = max(risk, 'critical');
  }

  return risk;
}

function max(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

export function summarizeAction(action: ActionDescriptor): string {
  const a = action.args ?? {};
  switch (action.tool) {
    case 'shell.run':
      return `执行命令：${str(action, 'command')}`;
    case 'fs.write':
      return `写入文件：${str(action, 'path')}`;
    case 'fs.patch':
      return `修改文件：${str(action, 'path')}`;
    case 'git.push':
      return `推送分支：${str(action, 'branch') || '当前分支'}`;
    case 'git.commit':
      return `提交：${str(action, 'message')}`;
    case 'github.pr':
      return `创建 PR：${str(action, 'title')}`;
    case 'github.merge':
      return `合并 PR：#${str(action, 'number')}`;
    default: {
      const keys = Object.keys(a).slice(0, 3);
      return `${action.tool}(${keys.map((k) => `${k}=${str(action, k).slice(0, 40)}`).join(', ')})`;
    }
  }
}

/**
 * 策略引擎：把「动作 + 自主性模式」映射成 allow / ask / deny。
 *
 * 三种模式的语义（详细矩阵见 docs/POLICY.md）：
 *   observe    → 只读；任何写操作 deny
 *   supervised → 读放行，写一律问
 *   autonomous → 读/写放行，高危问（默认）
 *   yolo       → 除绝对拒绝清单外全放行（仍记录全部动作）
 */
export class Policy {
  private readonly modeOrder: AutonomyMode[] = ['observe', 'supervised', 'autonomous', 'yolo'];

  constructor(public mode: AutonomyMode) {}

  decide(action: ActionDescriptor): PolicyDecision {
    const risk = escalate(action);
    const descriptor: ActionDescriptor = { ...action, risk, summary: action.summary ?? summarizeAction(action) };

    for (const rule of ABSOLUTE_DENY) {
      if (rule.test(descriptor)) {
        return { verdict: 'deny', risk: 'critical', reason: `拒绝：${rule.reason}` };
      }
    }

    if (this.mode === 'observe') {
      if (risk === 'low') return { verdict: 'allow', risk, reason: 'observe 模式：只读动作放行' };
      return { verdict: 'deny', risk, reason: 'observe 模式：不落地任何写操作，只输出方案' };
    }

    if (this.mode === 'supervised') {
      if (risk === 'low') return { verdict: 'allow', risk, reason: 'supervised 模式：只读放行' };
      return { verdict: 'ask', risk, reason: `supervised 模式：${risk} 风险动作需人工确认` };
    }

    if (this.mode === 'yolo') {
      return { verdict: 'allow', risk, reason: 'yolo 模式：除绝对拒绝清单外全部放行' };
    }

    // autonomous
    if (risk === 'critical') return { verdict: 'ask', risk, reason: 'autonomous 模式：critical 风险需人工确认' };
    if (risk === 'high') return { verdict: 'ask', risk, reason: 'autonomous 模式：high 风险需人工确认' };
    return { verdict: 'allow', risk, reason: `autonomous 模式：${risk} 风险自动放行` };
  }
}
