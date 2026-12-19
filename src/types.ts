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
  /** 最近一次请求实际带进上下文的 token 数（含缓存命中），用来画上下文进度条 */
  contextTokens?: number;
  /** 该任务所用模型的上下文窗口上限（来自 models.dev；未知时为默认值） */
  contextWindow?: number;
  /** 估算成本（美元），按内置单价表算，仅用于自我预警 */
  costUsd?: number;
  /** 本轮任务里做过多少次上下文压缩（模型摘要） */
  compactions?: number;
  startedAt?: number;
  endedAt?: number;
  /** 等人类审批的累计时长；看门狗用它把「人不在」从执行时间里扣掉 */
  approvalMs?: number;
}

/**
 * 会话（一段可以持续追问的对话）。
 * 一轮任务 = 一条 Task；同一会话里的多轮任务共享工作区与上文，由 turns 串起来。
 */
export interface Conversation {
  id: string;
  title: string;
  /** 所有轮次共用的工作区（追问时能看到前面产出的文件） */
  workspace: string;
  threadKey: string;
  /** 按时间顺序排的 task id */
  turns: string[];
  archived: boolean;
  archivedAt?: number;
  /** 会话级滚动摘要：/compact 生成，后续轮次只带摘要 + 之后的轮次 */
  summary?: string;
  /** 摘要覆盖到第几轮（turns 的下标 + 1） */
  summaryThrough?: number;
  createdAt: number;
  updatedAt: number;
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
  /** 系统级备注：冲突、降级、未挂仓库等，不冒充模型结论 */
  notes?: string[];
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

/** 集群成员在自己任务上的身份，Worker 靠它判断「我是谁、同伴在做什么」 */
export interface TaskClusterRef {
  id: string;
  role: string;
  index: number;
  total: number;
  /** 同伴的角色名，用来避免重复劳动 */
  peers: string[];
}

/** 计划模式状态：只读探索 → 提交计划等待批准 → 批准执行 / 驳回修改 */
export interface TaskPlan {
  state: 'exploring' | 'awaiting_approval' | 'rejected' | 'approved';
  content?: string;
  feedback?: string;
  updatedAt: number;
}

/** 一次 ask.user 的结构化选择题 */
export interface AskQuestionOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: AskQuestionOption[];
}

/** 失败归因：只分能指导下一步动作的几类 */
export type FailureKind = 'environment' | 'permission' | 'model' | 'budget' | 'requirement' | 'unknown';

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
  /** 失败归因，决定是重试、换 Key 还是回去问人 */
  failureKind?: FailureKind;
  /** 自检结论：站不站得住 */
  selfCheck?: { ok: boolean; note: string };
  tags: string[];
  attachments?: TaskAttachment[];
  /** 归属租户：多租户时列表按它过滤；单用户时是 default */
  tenant?: string;
  /** 指定仓库 id（repos.json 里登记的）：任务从这个仓库的 HEAD 拉分支干活 */
  repo?: string;
  /** 仓库挂载方式：默认 worktree（独立分支），copy 是复制一份工作副本 */
  repoMode?: 'worktree' | 'copy';
  /** 属于哪个会话（同一会话里可以继续追问） */
  conversationId?: string;
  /** 计划模式：只读探索并提交计划，用户批准后才允许动手 */
  planMode?: boolean;
  plan?: TaskPlan;
  /** 本轮结束后工作区快照，/rewind 用它回退 */
  snapshot?: { sha: string; at: number };
  /** 追问时带上的前几轮摘要（用户原话 + 上一轮结论），让执行体看懂「它/这个」指什么 */
  history?: string;
  /** 属于某个集群时的身份（成员任务才有） */
  cluster?: TaskClusterRef;
  /** 集群成员共享的工作区；不设置时用 dataDir/workspaces/<taskId> */
  workspace?: string;
  /** 人类对结论的反馈，落在日志里 */
  feedback?: 'up' | 'down';
  createdAt: number;
  updatedAt: number;
}

/* ------------------------------------------------------------------ */
/* Agent 集群                                                          */
/* ------------------------------------------------------------------ */

export type ClusterState = 'running' | 'done' | 'failed' | 'cancelled';

export interface ClusterMember {
  taskId: string;
  role: string;
  index: number;
}

/**
 * 集群：一个目标拆给多个执行体，共享一块工作区，最后有一个汇总者。
 * 它本身不是执行单元，只是一份「谁在替同一个目标干活」的账。
 */
export interface Cluster {
  id: string;
  title: string;
  goal: string;
  workspace: string;
  state: ClusterState;
  strategy: 'role' | 'fanout';
  members: ClusterMember[];
  /** 汇总成员的任务 id；它依赖全部成员 */
  leadTaskId?: string;
  /** 降级汇总的原因（成员失败但仍有可用产出），给 UI 直接显示 */
  note?: string;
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
  /** 归属的会话/任务，用于累计风险分 */
  session?: string;
  /** 任务工作区：用于加载项目级权限规则 */
  workspace?: string;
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

/** 随消息一起发给多模态模型的一张图片（base64，不带 data: 前缀） */
export interface ChatImage {
  mime: string;
  data: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  /** 多模态：user 消息可以附带图片（computer.screen 的截图走这里进对话） */
  images?: ChatImage[];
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
  /**
   * 输入 token 的**未缓存**部分。
   * 各家口径不一：OpenAI / DeepSeek / Gemini 的 prompt 里已经包含了缓存命中的部分，
   * Anthropic 的 input_tokens 只算没命中缓存的新 token。所以解析时统一折算成
   * 「未缓存输入 + 缓存读 + 缓存写」三段，计价才不会把缓存又按原价算一遍。
   */
  promptTokens: number;
  completionTokens: number;
  /** 命中 prompt cache 的输入 token */
  cacheReadTokens?: number;
  /** 写入 prompt cache 的输入 token（Anthropic 的 cache_creation） */
  cacheWriteTokens?: number;
  /** 其中属于推理的 token（已含在 completionTokens 里，只用于展示） */
  reasoningTokens?: number;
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

/** 本轮任务里对某个文件的读取记录：没读过就不许覆盖，读后被外部改过要重新读 */
export interface FileReadState {
  mtimeMs: number;
  size: number;
  readAt: number;
  /** 是否完整读过（不带 offset/limit） */
  full: boolean;
}

export interface ToolContext {
  task: Task;
  workspace: string;
  signal: AbortSignal;
  /** 当前文件策略档位；fs.* 工具按它判边界（不传默认 workspace-write） */
  fsProfile?: FsProfile;
  /** 当前是否处于计划模式（只读探索） */
  planMode?: boolean;
  /** 本轮已读文件状态；Worker 传入，子 Agent 复用 */
  fileState?: Map<string, FileReadState>;
  /** 计划模式：进入只读探索（由 Worker 写入任务状态） */
  enterPlanMode?: () => void;
  /** 计划模式：提交计划并等待用户批准；返回是否批准与反馈 */
  submitPlan?: (plan: string) => Promise<{ approved: boolean; feedback?: string }>;
  /** 向用户提选择题并等待回答 */
  askUser?: (questions: AskQuestion[]) => Promise<{ answered: boolean; text: string }>;
  /** 工具内部想上报进度时调用 */
  report: (text: string) => void;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  /** 多模态结果（如 computer.screen 的截图）：Worker 会把它们作为紧随其后的 user 消息发给模型 */
  images?: ChatImage[];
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

/** 沙箱：auto 有 docker 就用，process 只用 ulimit，none 只做超时 */
export type SandboxMode = 'auto' | 'docker' | 'namespace' | 'process' | 'none';

/**
 * 文件读写沙箱档位（对齐 Codex 的三档权限）：
 * read-only 只读；workspace-write 工作区内可读写（默认）；full 完全放开（仅调试）。
 */
export type FsProfile = 'read-only' | 'workspace-write' | 'full';

export type AutonomyMode =
  | 'observe' // 只读，只出方案不落地
  | 'supervised' // 每一次写操作都要批
  | 'autonomous' // 只批高危（默认）
  | 'yolo'; // 全自动，只记录

export interface GuysConfig {
  /** provider 层额外请求头，来自当前激活的连接 */
  headers?: Record<string, string>;
  autonomy: AutonomyMode;
  concurrency: number;
  defaultBudget: TaskBudget;
  /** 模型提供方：deepseek / anthropic / mock */
  provider: ProviderName;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  serverPort: number;
  /** 监听地址。默认只绑回环，改成 0.0.0.0 必须同时设置 authToken，否则拒绝启动 */
  serverHost: string;
  /**
   * 工作台 API 令牌。不设置时启动自动生成并写进 dataDir/auth-token（0600），
   * 回环访问靠 cookie 自动带上；绑非回环地址时必须有它。
   */
  authToken?: string;
  /** 可选的 TLS 证书/私钥路径：同时设置就用 https 启动，节点令牌不再明文过网 */
  tlsCert?: string;
  tlsKey?: string;
  dataDir: string;
  /** 最多允许多少条待审批，超过则自动降级为排队 */
  maxPendingApprovals: number;
  /** 扩展思考：让模型先推理再动手 */
  thinking: boolean;
  /** Research 模式：允许并鼓励先查资料再动手 */
  research: boolean;
  /** 结论自检：收尾前让模型自判一次，不通过就补一轮 */
  selfCheck: boolean;
  /** 联网搜索：默认 DeepSeek Search API（与模型同一把 Key），没有则回落到 DuckDuckGo HTML */
  searchProvider: SearchProvider;
  searchKey?: string;
  searchBaseUrl?: string;
  /** 语音转写：openai = 任意 OpenAI 兼容 /audio/transcriptions；none = 只用浏览器自带识别 */
  asrProvider: AsrProvider;
  asrKey?: string;
  asrBaseUrl?: string;
  asrModel: string;
  /**
   * 是否同意把对话与推理摘要用于改进模型（默认关）。
   * 只有打开后 /api/dataset/export 才会真正导出样本。
   */
  datasetConsent: boolean;
  /** 是否已经看过告知（避免每次启动都弹） */
  datasetNotice: boolean;
  /* ---- 沙箱与配额 ---- */
  sandbox: SandboxMode;
  /** 容器镜像：需要自带 sh；默认 node 镜像，便于跑 JS 工具链 */
  sandboxImage: string;
  sandboxCpu: number;
  sandboxMemoryMb: number;
  /** 单条命令的硬超时，也是任务内 shell 的默认上限 */
  sandboxTimeoutMs: number;
  sandboxNetwork: boolean;
  sandboxPids: number;
  /** 文件读写沙箱档位；read-only 时 shell 沙箱也把工作区只读挂载 */
  fsProfile: FsProfile;
  /** 子 Agent 默认模型（agent.delegate 不传 model 时用；留空 = 跟主模型一致） */
  subagentModel: string;
  /** 媒体生成（视频 / 音乐）配置：「一句话成片」用 */
  media: import('./kernel/media.js').MediaConfig;
  /** Computer use（看屏幕 + 操作鼠标键盘）配置 */
  computer: import('./runtime/computer.js').ComputerConfig;
  /** OpenSky 风格本地桌面指令（即时命令 / 编号选择 / 工作流 / 标注 / 录屏）配置 */
  desktop: import('./desktop/controller.js').DesktopConfig;
  /* ---- 分布式 worker ---- */
  /** 允许别的机器注册成执行节点；默认关，本地单机不需要 */
  nodesEnabled: boolean;
  /** 节点注册令牌；为空时拒绝注册，避免任何人往你的机器上派任务 */
  nodeToken?: string;
  /** 节点多久没心跳判定离线 */
  nodeStaleMs: number;
  /* ---- 主动感知 ---- */
  /** 通用告警 Webhook 的令牌：POST /api/alerts/<token> */
  alertToken?: string;
  /** 当前启用的连接 id（来自 connections.json）；为空时用环境变量/内置 provider */
  connectionId?: string;
  /** 通用第三方连接走的协议 */
  protocol?: WireProtocol;
}

export type ProviderName =
  | 'mock'
  | 'deepseek'
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'grok'
  /** 智谱 BigModel / Z.ai，OpenAI Chat Completions 兼容 */
  | 'zhipu'
  /** 通用第三方：协议由连接自己声明（Kimi、MiniMax、OpenRouter、OpenCode 等） */
  | 'compatible';

/** 线上的协议，不是品牌。同一个品牌可能同时提供多种协议。 */
export type WireProtocol = 'chat' | 'responses' | 'messages' | 'generateContent';

/**
 * 一条「模型连接」：用户自己填的 Key / Base URL / 模型，落在本地。
 * 它不是 provider 本身 —— provider 是代码里的适配器，连接是用户账号的凭据。
 */
export interface ModelConnection {
  id: string;
  label: string;
  provider: ProviderName;
  protocol: WireProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** 已知模型列表，来自预设或远程拉取 */
  models: string[];
  enabled: boolean;
  preset?: string;
  note?: string;
  /** 平台要求的额外请求头（如 OpenCode Go 的 x-opencode-session）；不参与 UI 展示 */
  headers?: Record<string, string>;
  /** 最后一次真发请求的结果；改端点 / 模型 / Key 会清掉，避免拿旧结论骗人 */
  lastTest?: {
    ok: boolean;
    latencyMs: number;
    at: number;
    model: string;
    error?: string;
  };
  createdAt: number;
  updatedAt: number;
}

export type SearchProvider = 'deepseek' | 'tavily' | 'serper' | 'bing' | 'brave' | 'duckduckgo';

export type AsrProvider = 'deepseek' | 'openai' | 'local' | 'mock' | 'none';
