import type { ExecPolicyStore } from '../kernel/execpolicy.js';
import type { PermissionStore } from '../kernel/permissions.js';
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
    test: (a) => (a.tool === 'fs.write' || a.tool === 'fs.edit') && isOutsideWorkspace(str(a, 'path')),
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
  'web.search': 'low',
  'computer.screen': 'low',
  'computer.act': 'medium',
  'desktop.act': 'medium',
  'edit.open': 'low',
  'edit.inspect': 'low',
  'edit.apply': 'medium',
  'edit.render': 'high',
  'edit.caption': 'medium',
  'asr.status': 'low',
  'asr.transcribe': 'medium',
  'task.note': 'low',
  'fs.write': 'medium',
  'fs.edit': 'medium',
  'fs.patch': 'medium',
  'plan.enter': 'low',
  'plan.exit': 'low',
  'ask.user': 'low',
  'shell.run': 'medium',
  'agent.delegate': 'medium',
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

  if (action.tool === 'fs.write' || action.tool === 'fs.edit') {
    const path = str(action, 'path');
    if (/\.(env|pem|key|p12)$/.test(path) || /secret|credential|id_rsa/i.test(path)) {
      risk = max(risk, 'critical');
    }
  }

  if (action.tool === 'fs.patch') {
    // 补丁文本里提到的路径（含 Move to 目标）命中敏感文件 → 升到 critical
    const patch = str(action, 'patch');
    const paths = [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1]!.trim());
    if (paths.some((p) => /\.(env|pem|key|p12)$/.test(p) || /secret|credential|id_rsa/i.test(p))) {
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
    case 'fs.edit':
      return `编辑文件：${str(action, 'path')}`;
    case 'plan.enter':
      return '进入计划模式（只读探索）';
    case 'plan.exit':
      return '提交实施计划，等待用户批准';
    case 'ask.user': {
      const qs = Array.isArray(action.args?.questions) ? (action.args.questions as Array<{ question?: string }>) : [];
      const head = qs.map((q) => String(q?.question ?? '').trim()).filter(Boolean).slice(0, 2).join('；');
      return `向用户提问（${qs.length} 题）${head ? `：${head.slice(0, 80)}` : ''}`;
    }
    case 'fs.patch': {
      const patch = str(action, 'patch');
      const n = [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File): /gm)].length;
      const first = patch.match(/^\*\*\* (?:Add File|Update File|Delete File): (.+)$/m)?.[1]?.trim();
      return `应用补丁：${n} 个文件${first ? `（${first}${n > 1 ? ' 等' : ''}）` : ''}`;
    }
    case 'agent.delegate':
      return `派子 Agent（${str(action, 'model') || '默认模型'}）：${str(action, 'prompt').slice(0, 80)}`;
    case 'git.push':
      return `推送分支：${str(action, 'branch') || '当前分支'}`;
    case 'git.commit':
      return `提交：${str(action, 'message')}`;
    case 'github.pr':
      return `创建 PR：${str(action, 'title')}`;
    case 'github.merge':
      return `合并 PR：#${str(action, 'number')}`;
    case 'computer.screen':
      return '截取当前屏幕';
    case 'computer.act': {
      const raw = action.args?.actions;
      const list = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/\r?\n/).filter(Boolean) : [];
      const head = list.slice(0, 3).join('；');
      return `操作桌面（${list.length} 步）：${head}${list.length > 3 ? ' …' : ''}`;
    }
    case 'desktop.act': {
      const raw = action.args?.steps;
      const steps = Array.isArray(raw) ? raw : [];
      const head = steps
        .slice(0, 4)
        .map((st) => {
          const row = st && typeof st === 'object' ? (st as Record<string, unknown>) : {};
          const action = typeof row.action === 'string' ? row.action : '';
          const text = row.text != null ? ` "${String(row.text).slice(0, 30)}"` : '';
          const pos = row.x != null && row.y != null ? ` (${row.x},${row.y})` : '';
          return `${action}${pos}${text}`;
        })
        .join('；');
      return `桌面动作（${steps.length} 步）：${head}${steps.length > 4 ? ' …' : ''}`;
    }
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

  /** execPolicy / permissions 可选：传了就把命令前缀规则与 allow/ask/deny 规则接进决策 */
  constructor(
    public mode: AutonomyMode,
    private readonly execPolicy?: ExecPolicyStore,
    private readonly permissions?: PermissionStore,
  ) {}

  /** 兼容旧调用：风险分已取消（连续写操作不再升级审批） */
  clearSession(_session: string): void {
    /* 无需清理 */
  }

  decide(action: ActionDescriptor): PolicyDecision {
    const risk = escalate(action);
    const descriptor: ActionDescriptor = { ...action, risk, summary: action.summary ?? summarizeAction(action) };

    for (const rule of ABSOLUTE_DENY) {
      if (rule.test(descriptor)) {
        return { verdict: 'deny', risk: 'critical', reason: `拒绝：${rule.reason}` };
      }
    }

    // 用户/项目权限规则：deny > ask > allow，在绝对拒绝之后、模式判定之前生效
    if (this.permissions) {
      const hit = this.permissions.evaluate(descriptor);
      if (hit) {
        if (hit.behavior === 'deny') {
          return { verdict: 'deny', risk, reason: `权限规则禁止：${hit.rule}` };
        }
        if (hit.behavior === 'ask') {
          return { verdict: 'ask', risk, reason: `权限规则要求确认：${hit.rule}` };
        }
        // allow 规则不能突破 observe 的只读边界
        if (this.mode === 'observe' && risk !== 'low') {
          return { verdict: 'deny', risk, reason: 'observe 模式：不落地任何写操作，只输出方案' };
        }
        return { verdict: 'allow', risk, reason: `权限规则允许：${hit.rule}` };
      }
    }

    // 命令前缀规则（execpolicy）：在绝对拒绝之后、模式判定之前生效
    if (descriptor.tool === 'shell.run' && this.execPolicy) {
      const command = str(descriptor, 'command');
      const verdict = command ? this.execPolicy.evaluate(command) : { decision: 'none' as const };
      if (verdict.decision === 'forbid') {
        return {
          verdict: 'deny',
          risk: 'high',
          reason: `命令策略禁止：${verdict.justification ?? verdict.matched?.join(' ') ?? command}`,
        };
      }
      if (verdict.decision === 'allow') {
        // allow 规则只免去审批/风险升级，不能突破 observe 的只读边界
        if (this.mode !== 'observe' || risk === 'low') {
          return { verdict: 'allow', risk, reason: `命令策略放行：${verdict.matched?.join(' ') ?? command}` };
        }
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

    // autonomous：工作区内的普通读写（low/medium）直接放行。
    // 不再因为「连续写了几次」就升级审批 —— 那会打断正常的连续编辑；
    // 只有真正高危（碰系统/敏感路径、危险命令等）才问人。
    if (risk === 'critical') return { verdict: 'ask', risk, reason: 'autonomous 模式：critical 风险需人工确认' };
    if (risk === 'high') return { verdict: 'ask', risk, reason: 'autonomous 模式：high 风险需人工确认' };
    return { verdict: 'allow', risk, reason: `autonomous 模式：${risk} 风险自动放行` };
  }
}
