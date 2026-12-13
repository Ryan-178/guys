/**
 * Guys — 领域模型
 *
 * 整个系统的状态只由「事件日志（Journal）」推导出来。
 * 这里的类型即日志里能承载的全部事实，任何运行时对象都必须是它的投影。
 */

export type ChannelKind = 'cli' | 'http' | 'github' | 'feishu' | 'cron' | 'system';

/** 从任意渠道进入系统的一条原始刺激 */
export interface InboundEvent {
  id: string;
  channel: ChannelKind;
  /** 会话/线程键：同一来源的消息共享，用于上下文聚合与去重 */
  threadKey: string;
  actor: string;
  text: string;
  meta: Record<string, unknown>;
  at: number;
}

export type TaskState =
  | 'queued' // 已入队，等 worker
  | 'running' // worker 正在执行
  | 'waiting_approval' // 卡在人工审批闸口
  | 'blocked' // 依赖未满足 / 被外部阻塞
  | 'done'
  | 'failed'
  | 'cancelled';

export interface TaskBudget {
  maxSteps: number;
  maxTokens: number;
  maxWallMs: number;
}

export interface TaskUsage {
  steps: number;
  tokens: number;
  startedAt?: number;
  endedAt?: number;
}

export interface TaskOrigin {
  channel: ChannelKind;
  threadKey: string;
  eventId: string;
  actor: string;
}

export interface TaskResult {
  summary: string;
  artifacts: Artifact[];
  /** 给「人」看的一段结论，Router 会把它聚合进 digest */
  digest: string;
}

export interface Artifact {
  kind: 'file' | 'branch' | 'pr' | 'url' | 'note';
  title: string;
  ref: string;
}

/** 随任务一起投递的附件：落在 dataDir/attachments，执行时复制进任务工作区 */
export interface TaskAttachment {
  id: string;
  name: string;
  /** dataDir 下的绝对路径 */
  ref: string;
  bytes: number;
}

export interface Task {
  id: string;
  title: string;
  /** 一句话目标，喂给模型的 system 部分 */
  goal: string;
  /** 更细的验收说明（可选） */
  detail?: string;
  origin: TaskOrigin;
  /** 0 = 闲事 1 = 普通 2 = 重要 3 = 紧急 */
  priority: number;
  state: TaskState;
  /** 依赖的任务 id，全部 done 后才可运行 */
  deps: string[];
  workerId?: string;
  attempts: number;
  budget: TaskBudget;
  usage: TaskUsage;
  result?: TaskResult;
  error?: string;
  tags: string[];
  attachments?: TaskAttachment[];
  /** 人类对结论的反馈，落在日志里 */
  feedback?: 'up' | 'down';
  createdAt: number;
  updatedAt: number;
}

export type WorkerState = 'idle' | 'busy' | 'offline';

export interface WorkerInfo {
  id: string;
  name: string;
  state: WorkerState;
  taskId?: string;
  /** 最近一次心跳，用于 Watchdog 判定僵死 */
  heartbeatAt: number;
  /** 当前步数，便于 UI 显示进度 */
  step: number;
  tokens: number;
  startedAt?: number;
}

/* ------------------------------------------------------------------ */
/* 审批                                                                */
/* ------------------------------------------------------------------ */

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export type Verdict = 'allow' | 'ask' | 'deny';

export interface ActionDescriptor {
  /** 工具名，例如 fs.write / shell.run / git.push */
  tool: string;
  args: Record<string, unknown>;
  /** 由 Policy 计算得出 */
  risk?: RiskLevel;
  /** 人类可读的一句话描述，直接出现在审批卡上 */
  summary?: string;
}

export interface PolicyDecision {
  verdict: Verdict;
  risk: RiskLevel;
  reason: string;
}

export interface Approval {
  id: string;
  taskId: string;
  workerId: string;
  action: ActionDescriptor;
  decision: PolicyDecision;
  state: 'pending' | 'approved' | 'rejected' | 'expired';
  requestedAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
  note?: string;
}

/* ------------------------------------------------------------------ */
/* Agent 运行轨迹                                                      */
/* ------------------------------------------------------------------ */

export type TraceKind =
  | 'task.created'
  | 'task.state'
  | 'agent.thinking'
  | 'agent.message'
  | 'tool.call'
  | 'tool.result'
  | 'approval.requested'
  | 'approval.resolved'
  | 'worker.report'
  | 'system';

export interface TraceEntry {
  id: string;
  taskId: string;
  workerId?: string;
  kind: TraceKind;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  at: number;
}

/* ------------------------------------------------------------------ */
/* 模型层                                                              */
/* ------------------------------------------------------------------ */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  /** assistant 请求调用工具时存在 */
  toolCalls?: ToolCall[];
  /** role = tool 时对应哪一次调用 */
  toolCallId?: string;
  name?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onToken?: (delta: string) => void;
  /** 扩展思考：provider 原生支持就用原生，否则退化为提示词要求 */
  thinking?: boolean;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResponse {
  message: ChatMessage;
  usage: ChatUsage;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
  /** 模型的推理过程（仅原生支持扩展思考的 provider 会给） */
  reasoning?: string;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string;
  /** 是否原生支持扩展思考；不支持时由调用方退化为提示词模式 */
  readonly supportsThinking?: boolean;
  chat(req: ChatRequest): Promise<ChatResponse>;
}

/* ------------------------------------------------------------------ */
/* 工具层                                                              */
/* ------------------------------------------------------------------ */

export interface ToolContext {
  task: Task;
  workspace: string;
  signal: AbortSignal;
  /** 工具内部想上报进度时调用 */
  report: (text: string) => void;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  /** 结构化结果，会写进 trace 供 UI 渲染 */
  data?: Record<string, unknown>;
}

export interface Tool {
  schema: ToolSchema;
  /** 该工具的基础风险；Policy 会结合参数再上调 */
  risk: RiskLevel;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

/* ------------------------------------------------------------------ */
/* 触发器                                                              */
/* ------------------------------------------------------------------ */

export interface Trigger {
  id: string;
  kind: 'cron' | 'webhook' | 'watch';
  /** cron: "0 9 * * 1-5"；webhook: 事件名；watch: 资源标识 */
  spec: string;
  title: string;
  goal: string;
  priority: number;
  enabled: boolean;
  lastFiredAt?: number;
}

/* ------------------------------------------------------------------ */
/* 运行配置                                                            */
/* ------------------------------------------------------------------ */

export type AutonomyMode =
  | 'observe' // 只读，只出方案不落地
  | 'supervised' // 每一次写操作都要批
  | 'autonomous' // 只批高危（默认）
  | 'yolo'; // 全自动，只记录

export interface GuysConfig {
  autonomy: AutonomyMode;
  concurrency: number;
  defaultBudget: TaskBudget;
  /** 模型提供方：deepseek / anthropic / mock */
  provider: 'deepseek' | 'anthropic' | 'mock';
  model: string;
  apiKey?: string;
  baseUrl?: string;
  serverPort: number;
  dataDir: string;
  /** 最多允许多少条待审批，超过则自动降级为排队 */
  maxPendingApprovals: number;
  /** 扩展思考：让模型先推理再动手 */
  thinking: boolean;
  /** Research 模式：允许并鼓励先查资料再动手 */
  research: boolean;
}
