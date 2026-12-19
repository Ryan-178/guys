import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import type {
  Approval,
  ChannelKind,
  Cluster,
  Conversation,
  GuysConfig,
  InboundEvent,
  ModelProvider,
  PolicyDecision,
  Task,
  TaskAttachment,
  TaskBudget,
} from './types.js';
import { Journal } from './kernel/journal.js';
import { Store } from './kernel/store.js';
import {
  DEFAULT_CONTEXT_WINDOW,
  PROVIDER_SPECS,
  defaultBaseUrl,
  defaultModel,
  loadConfig,
  resolveApiKey,
  type ProviderName,
} from './kernel/config.js';
import { Policy, summarizeAction } from './agent/policy.js';
import { Router, type ChannelSink } from './agent/router.js';
import { Worker, type WorkerDeps } from './agent/worker.js';
import { planCluster } from './agent/cluster.js';
import { buildClusterFromPlan } from './agent/cluster-build.js';
import { polishTranscript } from './agent/promptsmith.js';
import { Memory } from './agent/memory.js';
import { buildSamples, exportSamples, statsOf } from './kernel/dataset.js';
import { optimizePrompt, type OptimizeMode, type OptimizeResult } from './agent/promptsmith.js';
import { createProvider } from './providers/index.js';
import { createDefaultTools } from './tools/index.js';
import { createSkillTools } from './tools/skills.js';
import { createDelegateTool, type SubagentModelChoice, type SubagentResolveResult } from './tools/subagent.js';
import { createMediaTools } from './tools/media.js';
import { scoreTool } from './tools/score.js';
import { createComputerTools } from './tools/computer.js';
import { createDesktopTools, desktopPrompt } from './tools/desktop.js';
import { createEditTools } from './tools/edit.js';
import { createAsrTools } from './tools/asr.js';
import { DesktopRouter } from './desktop/router.js';
import { mediaCapabilities } from './kernel/media.js';
import { computerCapabilities, computerPrompt } from './runtime/computer.js';
import { docxWriteTool, officeReadTool, xlsxWriteTool } from './tools/office.js';
import { SkillStore } from './kernel/skills.js';
import { BUILTIN_SKILLS } from './kernel/builtin-skills.js';
import { exec } from './tools/shell.js';
import { Asr } from './voice/asr.js';
import { LocalAsr, localAsrConfigFromEnv } from './voice/local-asr.js';
import { Scheduler } from './runtime/scheduler.js';
import { Watchdog } from './runtime/watchdog.js';
import { clusterWorkspace, workspaceOf, workspacePath } from './runtime/workspace.js';
import { firstSnapshot, listSnapshots, rollbackTo, snapshotWorkspace } from './runtime/versioning.js';
import { RepoRegistry } from './runtime/repos.js';
import { CatalogStore } from './kernel/catalog.js';
import { McpRegistry } from './tools/mcp.js';
import { HookRunner } from './kernel/hooks.js';
import { ExecPolicyStore } from './kernel/execpolicy.js';
import { PermissionStore, deriveAllowRule } from './kernel/permissions.js';
import { TenantRegistry } from './server/tenants.js';
import { expandSlash, loadCommands } from './kernel/commands.js';
import { BUILTIN_COMMANDS, BUILTIN_COMMAND_NAMES, builtinHelpText, parseBuiltinCommand } from './kernel/builtin-commands.js';
import { instructionSources, projectInstructions } from './agent/context.js';
import { summarizeWithModel } from './agent/compact.js';
import type { SlashCommand } from './kernel/commands.js';
import { setPriceResolver } from './kernel/pricing.js';
import { UsageLedger } from './kernel/usage.js';
import { Sandbox, sandboxLimits } from './runtime/sandbox.js';
import { NodeRegistry, RemoteExecutor, type Executor, type NodeEvent, type NodeInfo, type NodeLease, type NodeRegistration, type NodeResultPayload } from './runtime/nodes.js';
import { Embedder, embedConfigFromEnv } from './agent/embedding.js';
import { CONNECTION_PRESETS, ConnectionStore, protocolForCatalog, type ConnectionPreset } from './kernel/connections.js';
import { listModels, testConnection, type ProbeResult } from './providers/probe.js';
import type { ModelConnection, WireProtocol } from './types.js';
import { id, log, now, COLORS } from './kernel/util.js';
import { BackgroundTasks } from './runtime/background.js';
import { Updater, type UpdateState } from './kernel/updater.js';
import { appVersion } from './kernel/version.js';

export interface ModelOption {
  provider: ProviderName;
  /** 展示名，例如 OpenAI / Gemini / Grok */
  label: string;
  /** 这家走的是哪套协议，排错时比品牌名有用 */
  protocol: string;
  model: string;
  available: boolean;
  reason?: string;
  /** 是否原生支持扩展思考 */
  thinking: boolean;
  /** 来自用户自己建的连接；有值时切换模型用 connectionId，不用 provider */
  connectionId?: string;
  source?: 'builtin' | 'env' | 'connection';
  baseUrl?: string;
  models?: string[];
  /** 各模型的上下文窗口（来自 models.dev；拿不到就不放） */
  contextWindows?: Record<string, number>;
}

export interface RuntimeFlags {
  thinking: boolean;
  research: boolean;
  /** 结论自检：任务收尾前让模型自己判一次，不通过就带着意见补一轮 */
  selfCheck: boolean;
}

/** 人在工作台里直接发起的动作（终端命令 / 写文件），同样要过策略闸口 */
interface HumanAction {
  taskId: string;
  kind: 'shell' | 'write';
  command?: string;
  path?: string;
  content?: string;
}

export type HumanResult =
  | { state: 'done'; output: string }
  | { state: 'pending'; approvalId: string; reason: string }
  | { state: 'denied'; reason: string };

export interface BuiltinResult {
  handled: boolean;
  title?: string;
  notice?: string;
  conversation?: Conversation;
  tasks?: Task[];
}

/**
 * Orchestrator：把内核零件装成一台机器。
 * 对外只暴露几件事 —— 投递、审批、取消、查状态，以及运行期开关（模型 / 思考 / Research）。
 */
export class Orchestrator {
  readonly config: GuysConfig;
  readonly store: Store;
  readonly router: Router;
  readonly scheduler: Scheduler;
  readonly watchdog: Watchdog;
  readonly policy: Policy;
  readonly workers: Worker[] = [];
  readonly memory: Memory;
  readonly asr: Asr;
  /** 本地 FunASR：离线转写，剪辑字幕就用它 */
  readonly localAsr: LocalAsr;
  readonly sandbox: Sandbox;
  readonly embedder: Embedder;
  readonly nodes?: NodeRegistry;
  readonly connections: ConnectionStore;
  readonly repos: RepoRegistry;
  readonly catalog: CatalogStore;
  readonly mcp: McpRegistry;
  readonly hooks: HookRunner;
  /** 命令前缀规则（execpolicy），存 <dataDir>/execpolicy.json */
  readonly execPolicy: ExecPolicyStore;
  /** 权限规则（allow / ask / deny），用户级存 settings.json，项目级存 <workspace>/.guys/settings.json */
  readonly permissions: PermissionStore;
  /** 子 Agent 的 provider 缓存：key 含连接 updatedAt / 模型，连接一改就自然失效 */
  private readonly subproviderCache = new Map<string, ModelProvider>();
  readonly tenants: TenantRegistry;
  /** 用量账本：按调用记 token 与成本，面板从这里出数 */
  readonly usage: UsageLedger;
  /** 技能库：技能落 dataDir/skills，装了才能被 worker 看到 */
  readonly skills: SkillStore;
  readonly sinks = new Map<ChannelKind, ChannelSink>();
  readonly tools: ReturnType<typeof createDefaultTools>;
  /** OpenSky 风格本地桌面指令路由（即时命令 / 编号选择 / 工作流 / 标注） */
  readonly desktop: DesktopRouter;
  /** 后台命令池：shell.run(background:true) 与 shell.output/stop/list */
  readonly background: BackgroundTasks;
  /** 应用内更新：检查 / 下载 / 安装 */
  readonly updater: Updater;

  private provider: ModelProvider;
  private readonly workerDeps: WorkerDeps;
  private readonly attachments = new Map<string, TaskAttachment>();
  private readonly pendingHuman = new Map<string, HumanAction>();
  private readonly remote = new Map<string, RemoteExecutor>();
  private readonly settingsFile: string;
  private startedAt = now();

  /** 给 /metrics 用：进程启动时刻 */
  statusStartedAt(): number {
    return this.startedAt;
  }
  private nodeTimer?: NodeJS.Timeout;

  constructor(config: Partial<GuysConfig> = {}) {
    this.config = loadConfig(config);
    mkdirSync(this.config.dataDir, { recursive: true });
    this.settingsFile = resolve(this.config.dataDir, 'settings.json');
    this.loadSettings();

    // 主日志按 16MB 轮转：长跑工作台不会把 journal.jsonl 撑成无界文件
    const journal = new Journal(resolve(this.config.dataDir, 'journal.jsonl'), {
      maxBytes: Number(process.env.GUYS_JOURNAL_MAX_BYTES ?? 16 * 1024 * 1024),
      keepTail: 300,
    });
    this.store = new Store(journal);
    journal.setSnapshotter(() => this.store.snapshot());
    this.connections = new ConnectionStore(this.config.dataDir);
    this.repos = new RepoRegistry(this.config.dataDir);
    this.catalog = new CatalogStore(this.config.dataDir);
    this.mcp = new McpRegistry(this.config.dataDir);
    this.hooks = new HookRunner(this.config.dataDir);
    this.execPolicy = new ExecPolicyStore(this.config.dataDir);
    this.permissions = new PermissionStore(this.config.dataDir);
    this.tenants = new TenantRegistry(this.config.dataDir);
    // 计价优先走 models.dev 目录，缺项再掉回本地表
    setPriceResolver((provider, model) => {
      const cost = this.catalog.price(model, provider);
      return cost
        ? {
            in: cost.input,
            out: cost.output,
            cacheRead: cost.cacheRead ?? cost.input * 0.1,
            cacheWrite: cost.cacheWrite ?? cost.input * 1.25,
          }
        : undefined;
    });
    this.applyStoredConnection();

    this.embedder = new Embedder(() => embedConfigFromEnv(this.config.provider));
    this.memory = new Memory(this.config.dataDir, this.embedder);
    this.policy = new Policy(this.config.autonomy, this.execPolicy, this.permissions);
    this.sandbox = new Sandbox(() => sandboxLimits(this.config));
    if (this.config.nodesEnabled) this.nodes = new NodeRegistry(this.config.nodeToken);

    const provider = createProvider(this.config);
    this.provider = provider;
    this.skills = new SkillStore(this.config.dataDir);
    // 内置技能来自代码常量，装了不会因为升级被覆盖；用户删掉后也不再回来
    try {
      this.skills.seedBuiltins(BUILTIN_SKILLS);
    } catch {
      // 内置技能装不上不影响启动
    }
    this.desktop = new DesktopRouter({
      platform: process.platform,
      env: process.env,
      config: this.config.desktop,
      computerEnabled: () => this.config.computer.enabled,
      directory: resolve(this.config.dataDir, 'desktop'),
    });
    this.background = new BackgroundTasks(this.config.dataDir);
    this.updater = new Updater(this.config.dataDir, { version: appVersion() });
    const tools = createDefaultTools({
      search: () => ({
        provider: this.config.searchProvider,
        key: this.config.searchKey,
        baseUrl: this.config.searchBaseUrl,
      }),
      sandbox: () => this.sandbox,
      mcp: () => this.mcp.tools(),
      todoDir: resolve(this.config.dataDir, 'todos'),
      background: () => this.background,
    });
    for (const tool of createSkillTools(() => this.skills)) tools.register(tool);
    tools.register(docxWriteTool).register(xlsxWriteTool).register(officeReadTool);
    // 媒体创作：media.video / media.music / media.mux（一句话成片流水线）
    for (const tool of createMediaTools({ config: () => this.config.media })) tools.register(tool);
    tools.register(scoreTool); // media.score：ABC 记谱 → MIDI + WAV（离线录制，无需 Key）
    // 原生剪辑环境：edit.open / apply / inspect / render / caption（时间线 JSON + 增量 ops + 服务端 ffmpeg）
    for (const tool of createEditTools({ asr: () => this.localAsr })) tools.register(tool);
    // 本地 ASR：FunASR 离线转写，长音频不上传
    for (const tool of createAsrTools({ local: () => this.localAsr, cloud: () => this.asr })) tools.register(tool);
    // Computer use：computer.screen / computer.act（看屏幕截图 + 鼠标键盘注入；GUYS_COMPUTER=0 可关）
    if (this.config.computer.enabled) {
      for (const tool of createComputerTools({ config: () => this.config.computer })) tools.register(tool);
      // OpenSky 风格桌面动作：desktop.act（0–1000 归一化坐标、标注/录屏/裁剪/动作后验证）
      if (this.config.desktop.enabled) {
        for (const tool of createDesktopTools({ router: () => this.desktop, platform: process.platform })) tools.register(tool);
      }
    }
    // 子 Agent 委派：模型由主 Agent 在调用时自选（连接/内置 provider 都行），用量按 subagent 记账
    tools.register(
      createDelegateTool({
        models: () => this.subagentModels(),
        resolve: (spec) => this.resolveSubagentModel(spec),
        registry: () => this.tools,
        defaultLabel: () => this.config.subagentModel?.trim() || `${this.provider.name}/${this.provider.model}`,
        onUsage: (u) =>
          this.usage.record({
            kind: 'subagent',
            provider: u.provider,
            model: u.model,
            connectionId: u.connectionId,
            usage: u.usage,
            taskId: u.taskId,
          }),
      }),
    );
    this.tools = tools;
    this.localAsr = new LocalAsr(this.config.dataDir, localAsrConfigFromEnv(process.env));
    this.asr = new Asr(
      () => ({
        provider: this.config.asrProvider,
        key: this.config.asrKey,
        baseUrl: this.config.asrBaseUrl,
        model: this.config.asrModel,
        localEnabled: this.localAsr.enabled,
      }),
      fetch,
      () => this.localAsr,
    );
    log('guys', `provider=${provider.name} model=${provider.model} autonomy=${this.config.autonomy}`, COLORS.cyan);
    log(
      'guys',
      `${searchLine(this.config)} 语音=${this.asr.status().available ? this.config.asrProvider : '浏览器识别'}`,
      COLORS.gray,
    );

    this.usage = new UsageLedger(this.config.dataDir);

    const deps: WorkerDeps = {
      store: this.store,
      tools,
      provider,
      policy: this.policy,
      dataDir: this.config.dataDir,
      onStream: (taskId, delta) => this.streamListeners.forEach((fn) => fn(taskId, delta)),
      onFinished: (task) => this.afterTask(task),
      flags: () => this.flags(),
      hooks: () => this.hooks,
      skillsSummary: () => this.skills.promptSummary(),
      fsProfile: () => this.config.fsProfile,
      subagentModels: () => this.subagentModelsPrompt(),
      memory: async (query: string) => (await this.memory.recallSemantic(query)).map((f) => f.text),
      background: this.background,
      computer: () =>
        this.config.computer.enabled
          ? computerPrompt(undefined, this.config.computer.dryRun) +
            (this.config.desktop.enabled ? desktopPrompt() : '')
          : '',
      onUsage: (u) =>
        this.usage.record({
          kind: u.kind,
          provider: u.provider,
          model: u.model,
          usage: u.usage,
          taskId: u.taskId,
          connectionId: u.connectionId ?? this.config.connectionId,
        }),
    };
    this.workerDeps = deps;

    for (let i = 0; i < Math.max(0, this.config.concurrency); i++) {
      const name = `worker-${String.fromCharCode(65 + i)}`;
      this.workers.push(new Worker(id('wk'), name, deps));
    }

    this.router = new Router({
      store: this.store,
      provider,
      config: this.config,
      sinks: this.sinks,
      acquireExecutor: () => this.acquireExecutor(),
      capacity: () => this.capacity(),
      memory: async (query: string) => (await this.memory.recallSemantic(query)).map((f) => f.text),
    });

    this.scheduler = new Scheduler({ store: this.store, router: this.router });
    this.watchdog = new Watchdog(this.store, () => this.executors(), {}, () => this.router.dispatch());

    // 集群状态不是独立维护的：任何任务状态变化后重新对一次账，避免两套真相
    this.store.subscribe((change) => {
      if (change.kind === 'task') this.reconcileClusters();
    });
  }

  /* --------------------------- 生命周期 --------------------------- */

  private streamListeners = new Set<(taskId: string, delta: string) => void>();

  onStream(fn: (taskId: string, delta: string) => void): () => void {
    this.streamListeners.add(fn);
    return () => this.streamListeners.delete(fn);
  }

  start(): void {
    // 旧数据没有会话记录：每条老任务补一个单轮会话，侧栏才能统一按会话展示/归档/删除
    this.ensureConversations();
    // MCP：后台连接，连不上不阻塞工作台（单个 server 失败只影响它自己的工具）
    void this.mcp.connectAll().then(() => {
      const n = this.mcp.tools().length;
      if (n > 0) log('mcp', `外部工具就绪：${n} 个`, COLORS.green);
    });
    // 目录过期就后台同步一次：不阻塞启动，失败了继续用预置/缓存，不打扰用户
    if (process.env.GUYS_CATALOG_AUTO_SYNC !== '0') {
      const age = Date.now() - (this.catalog.status().fetchedAt || 0);
      const stale = age > 7 * 24 * 3600 * 1000;
      if (stale) {
        setTimeout(() => {
          void this.catalog.sync().then((r) => {
            if (r.ok) log('catalog', `模型目录已同步：${r.providers} 个连接商 / ${r.models} 个模型`, COLORS.green);
            else log('catalog', `目录同步失败（继续用本地副本）：${r.error}`, COLORS.yellow);
          });
        }, 5_000).unref?.();
      }
    }
    this.watchdog.recoverOrphans();
    this.watchdog.start();
    this.scheduler.start();
    this.router.dispatch();
    log(
      'guys',
      `就绪，${this.workers.length} 个本地 worker 待命` +
        (this.nodes ? ` · 分布式节点已开启（${this.nodes.online(this.config.nodeStaleMs).length} 在线）` : ''),
      COLORS.green,
    );

    // 节点掉线：把它的执行体摘掉，任务回到队列由别人接手
    if (this.nodes) {
      this.nodeTimer = setInterval(() => {
        for (const dead of this.nodes!.expire(this.config.nodeStaleMs)) {
          this.remote.get(dead.id)?.detach();
          this.remote.delete(dead.id);
          log('nodes', `- ${dead.name} 离线`, COLORS.yellow);
        }
        // 节点活着但租约过期：任务不能一直挂在 running 上，交回队列让别人接
        for (const lease of this.nodes!.reap()) {
          const executor = this.remote.get(lease.nodeId);
          if (!executor) continue;
          log('nodes', `租约过期：${lease.task.title}`, COLORS.yellow);
          executor.expireLease(lease.taskId, lease.id);
        }
      }, 5_000);
      this.nodeTimer.unref?.();
    }
  }

  stop(): void {
    try {
      this.background.dispose();
    } catch {
      /* 忽略 */
    }
    this.mcp.close();
    this.watchdog.stop();
    this.scheduler.stop();
    if (this.nodeTimer) clearInterval(this.nodeTimer);
    for (const w of this.workers) w.cancel('系统关闭');
    for (const r of this.remote.values()) r.cancel('系统关闭');
  }

  /* --------------------------- 执行体与节点 --------------------------- */

  private executors(): Executor[] {
    return [...this.workers, ...this.remote.values()];
  }

  private acquireExecutor(): Executor | null {
    const local = this.workers.find((w) => !w.busy && !w.info.taskId);
    if (local) return local;
    if (!this.nodes) return null;
    for (const node of this.nodes.online(this.config.nodeStaleMs)) {
      const executor = this.remote.get(node.id) ?? this.makeRemote(node);
      if (executor && !executor.busy) return executor;
    }
    return null;
  }

  private capacity(): number {
    const remote = this.nodes
      ? this.nodes
          .online(this.config.nodeStaleMs)
          .reduce((sum, n) => sum + n.capacity, 0)
      : 0;
    return this.workers.length + remote;
  }

  private makeRemote(node: NodeInfo): RemoteExecutor {
    const executor = new RemoteExecutor(node, this.nodes!, {
      store: this.store,
      dataDir: this.config.dataDir,
      config: () => this.config,
      flags: () => this.flags(),
      onDone: (task) => this.afterTask(task),
    });
    this.remote.set(node.id, executor);
    return executor;
  }

  private afterTask(task: Task): void {
    // 每轮结束给工作区打一个快照：模型这一轮动了什么有据可查，改坏了能回到上一轮
    try {
      const dir = workspaceOf(this.config.dataDir, task);
      const snap = snapshotWorkspace(dir, `round ${task.attempts + 1} [${task.id.slice(-6)}]: ${task.title}`);
      if (snap) {
        this.store.write('task.updated', { id: task.id, snapshot: { sha: snap.sha, at: snap.at }, updatedAt: now() });
      }
    } catch {
      // 版本化是增强能力，失败不影响任务结论
    }
    void this.router.onTaskFinished(task);
    // 自动记忆：只在任务成功时抽取，失败只留失败归因，不留「经验」。
    // 集群成员只看到目标的一个侧面，逐条抽取会污染记忆；等汇总者交付后再抽一次。
    const clusterMember = Boolean(task.cluster && task.cluster.role !== '汇总');
    if (task.state === 'done' && !clusterMember) {
      void this.memory
        .extract(this.provider, task, this.config)
        .then((facts) => {
          if (facts.length) log('guys', `记忆 +${facts.length} 条`, COLORS.gray);
        })
        .catch(() => undefined);
    }
  }

  registerNode(reg: NodeRegistration, token: string | undefined): NodeInfo {
    if (!this.nodes) throw new Error('未启用分布式节点：启动时设置 GUYS_NODES=1 并配置 GUYS_NODE_TOKEN');
    const node = this.nodes.register(reg, token);
    this.makeRemote(node);
    return node;
  }

  nodeHeartbeat(nodeId: string, running: string[]): { cancel: string[] } {
    const res = this.nodes?.heartbeat(nodeId, running) ?? { cancel: [] };
    this.remote.get(nodeId)?.heartbeat();
    return res;
  }

  claimLease(nodeId: string, free: number, waitMs: number): Promise<NodeLease | undefined> {
    if (!this.nodes) return Promise.resolve(undefined);
    return this.nodes.claim(nodeId, waitMs, free);
  }

  applyNodeEvents(nodeId: string, leaseId: string, events: NodeEvent[]): void {
    const executor = this.remote.get(nodeId);
    if (!executor) throw new Error('未知节点');
    executor.applyEvents(leaseId, events, nodeId);
  }

  completeNodeLease(nodeId: string, payload: NodeResultPayload): void {
    const executor = this.remote.get(nodeId);
    if (!executor) throw new Error('未知节点');
    executor.complete(nodeId, payload);
  }

  nodeDecision(nodeId: string, approvalId: string, waitMs: number) {
    if (!this.nodes) return Promise.resolve(undefined);
    return this.nodes.waitDecision(nodeId, approvalId, waitMs);
  }

  nodesSnapshot() {
    return (
      this.nodes?.summary() ?? {
        total: 0,
        online: 0,
        queued: 0,
        leases: 0,
        nodes: [],
        enabled: false,
      }
    );
  }

  /* --------------------------- 对外动作 --------------------------- */

  use(sink: ChannelSink): this {
    this.sinks.set(sink.kind, sink);
    return this;
  }

  /** 当前可用的 slash 命令（按 dataDir / ~/.guys / 各仓库的 .guys/commands 汇总） */
  slashCommands(): SlashCommand[] {
    return loadCommands({
      dataDir: this.config.dataDir,
      repoRoots: this.repos.list().map((r) => r.path),
    }).filter((c) => !BUILTIN_COMMAND_NAMES.has(c.name));
  }

  async submit(text: string, opts: Partial<InboundEvent> = {}): Promise<Task[]> {
    const meta: Record<string, unknown> = { ...(opts.meta ?? {}) };
    // 直接调 submit('/plan ...') 也支持（服务端会先走 executeBuiltin，这里兜底 CLI/测试入口）
    const directBuiltin = parseBuiltinCommand(text);
    if (directBuiltin?.name === 'plan') {
      if (!directBuiltin.args) throw new Error('用法：/plan <要实现的目标>');
      meta.planMode = true;
      text = directBuiltin.args;
    }
    // /review 这类命令在入口处就展开成完整提示词，模型看到的是展开结果，
    // 而不是一个它不认识的斜杠。命令信息留在 meta 里，审计还能追到"用的是哪条命令"。
    const expanded = expandSlash(text, this.slashCommands());
    if (expanded.command) meta.command = expanded.command.name;
    const channel = opts.channel ?? 'http';

    // 会话：一条消息属于某个会话；同一会话里可以继续追问，共享工作区与前几轮结论
    let conv: Conversation | undefined;
    const requestedConv = typeof meta.conversationId === 'string' && meta.conversationId ? meta.conversationId : undefined;
    if (requestedConv) {
      conv = this.store.conversations.get(requestedConv);
      if (!conv) throw new Error('会话不存在或已被删除');
      if (conv.archived) this.archiveConversation(conv.id, false);
      meta.history = this.conversationHistory(conv);
      meta.workspace = conv.workspace;
      meta.conversationId = conv.id;
    } else {
      const convId = id('conv');
      const workspace = resolve(this.config.dataDir, 'workspaces', `conv-${convId}`);
      conv = {
        id: convId,
        title: briefTitle(expanded.text),
        workspace,
        threadKey: opts.threadKey ?? `web:${convId}`,
        turns: [],
        archived: false,
        createdAt: now(),
        updatedAt: now(),
      };
      this.store.write('conversation.created', conv);
      meta.conversationId = conv.id;
      // 首轮不指定 workspace：任务用自己 id 的目录，等任务建好后再把会话工作区绑过去；
      // 之后追问才带上 meta.workspace，沿用同一个目录。
    }

    // 上下文预算跟着当前模型走：models.dev 有上下文窗口就用它，没有就按默认 1M
    const contextWindow = this.contextWindowFor(this.config.provider, this.config.model);
    const baseBudget: TaskBudget = { ...this.config.defaultBudget, ...(meta.budget as TaskBudget | undefined) };
    // 上下文预算直接等于当前模型的上下文窗口（models.dev），不再是写死的 200K
    meta.budget = { ...baseBudget, maxTokens: contextWindow };

    const event: InboundEvent = {
      id: opts.id ?? id('evt'),
      channel,
      threadKey: opts.threadKey ?? conv.threadKey,
      actor: opts.actor ?? 'user',
      text: expanded.text,
      meta,
      at: now(),
    };
    const firstTurn = conv.turns.length === 0;
    const tasks = await this.router.submit(event);
    // 把本轮任务记到会话账本上（Router 可能拆成多个任务，或开了集群）
    const turns = [...conv.turns];
    for (const t of tasks) if (!turns.includes(t.id)) turns.push(t.id);
    const first = tasks[0] ? this.store.tasks.get(tasks[0].id) ?? tasks[0] : undefined;
    const boundWorkspace = firstTurn && first ? first.workspace ?? workspacePath(this.config.dataDir, first.id) : conv.workspace;
    conv.workspace = boundWorkspace;
    this.store.write('conversation.updated', { id: conv.id, turns, updatedAt: now(), workspace: boundWorkspace });
    return tasks;
  }

  /** 取当前模型（或指定模型）的上下文窗口：优先 models.dev 目录，查不到用默认 1M */
  contextWindowFor(provider: ProviderName = this.config.provider, model: string = this.config.model): number {
    try {
      const direct = provider !== 'compatible' && provider !== 'mock' ? this.catalog.contextWindow(model, provider) : undefined;
      const found = direct ?? this.catalog.contextWindow(model);
      if (found && found >= 8000) return found;
    } catch {
      /* 目录不可用时走默认 */
    }
    return DEFAULT_CONTEXT_WINDOW;
  }

  /** 把前几轮的用户请求与结论压成一段上文（给 Router 与 Worker 理解追问用） */
  conversationHistory(conv: Conversation, maxChars = 8000): string {
    const all = this.store.tasksOfConversation(conv.id);
    const from = conv.summary ? Math.max(0, Math.min(conv.summaryThrough ?? 0, all.length)) : 0;
    const parts: string[] = [];
    if (conv.summary) parts.push(`【此前会话摘要（系统压缩，覆盖前 ${from} 轮）】\n${conv.summary}`);
    for (let i = from; i < all.length; i++) {
      const t = all[i]!;
      const conclusion = t.result?.digest ?? t.error ?? (t.state === 'running' || t.state === 'queued' ? '（这一轮还没结束）' : '');
      parts.push(`【第 ${i + 1} 轮】用户：${t.goal.slice(0, 600)}${conclusion ? `\n结论：${conclusion.slice(0, 1200)}` : ''}`);
    }
    let text = parts.join('\n---\n');
    if (text.length > maxChars) {
      if (conv.summary) {
        const head = conv.summary.slice(0, Math.max(0, maxChars - 2000));
        const tailBudget = Math.max(0, maxChars - head.length - 80);
        text = `【此前会话摘要（部分）】\n${head}\n…\n${text.slice(-tailBudget)}`;
      } else {
        text = text.slice(-maxChars);
      }
    }
    return text;
  }

  /** 归档 / 取消归档会话：归档后保留数据（可用于后续优化/导出），但默认从会话列表收起 */
  archiveConversation(id: string, archived = true): Conversation | undefined {
    const conv = this.store.conversations.get(id);
    if (!conv) return undefined;
    const next: Conversation = { ...conv, archived, archivedAt: archived ? now() : undefined, updatedAt: now() };
    this.store.write('conversation.updated', next);
    return next;
  }

  /** 永久删除会话：先停掉其中还在跑的任务，再删任务、轨迹、审批与共享工作区 */
  deleteConversation(id: string): boolean {
    const conv = this.store.conversations.get(id);
    if (!conv) return false;
    for (const t of this.store.tasksOfConversation(id)) {
      if (['queued', 'running', 'waiting_approval', 'blocked'].includes(t.state)) {
        try {
          this.cancel(t.id);
        } catch {
          /* 忽略 */
        }
      }
    }
    this.store.write('conversation.deleted', { id, turns: conv.turns });
    try {
      const root = resolve(this.config.dataDir);
      const ws = resolve(conv.workspace);
      if (ws.startsWith(root) && ws !== root) rmSync(ws, { recursive: true, force: true });
    } catch {
      /* 工作区删不掉不影响会话删除 */
    }
    log('guys', `已删除会话「${conv.title}」`, COLORS.yellow);
    return true;
  }

  /** 给旧数据补会话（只做一次，幂等） */
  private ensureConversations(): void {
    for (const task of this.store.listTasks()) {
      const conv = task.conversationId ? this.store.conversations.get(task.conversationId) : undefined;
      if (conv) {
        if (!conv.turns.includes(task.id)) {
          this.store.write('conversation.updated', { id: conv.id, turns: [...conv.turns, task.id], updatedAt: now() });
        }
        continue;
      }
      const convId = task.conversationId ?? id('conv');
      if (!this.store.conversations.has(convId)) {
        const created: Conversation = {
          id: convId,
          title: task.title || briefTitle(task.goal),
          workspace: task.workspace ?? workspacePath(this.config.dataDir, task.id),
          threadKey: task.origin?.threadKey ?? 'web:main',
          turns: [task.id],
          archived: false,
          createdAt: task.createdAt ?? now(),
          updatedAt: task.updatedAt ?? task.createdAt ?? now(),
        };
        this.store.write('conversation.created', created);
      }
      if (!task.conversationId) this.store.write('task.updated', { id: task.id, conversationId: convId });
    }
  }

  /* --------------------------- 内置斜杠命令 --------------------------- */

  /** 内置命令由这里直接执行（不发给模型、不消耗 token）；返回 handled=false 表示不是内置命令 */
  async executeBuiltin(text: string, opts: Partial<InboundEvent> = {}): Promise<BuiltinResult> {
    const parsed = parseBuiltinCommand(text);
    if (!parsed) return { handled: false };
    const { name, args } = parsed;
    const convId = typeof opts.meta?.conversationId === 'string' && opts.meta.conversationId ? opts.meta.conversationId : undefined;
    const conv = convId ? this.store.conversations.get(convId) : undefined;
    const meta = { ...(opts.meta ?? {}) };

    switch (name) {
      case 'plan': {
        if (!args) return { handled: true, title: '计划模式', notice: '用法：`/plan <要实现的目标>`。模型会先只读探索、提交实施计划，经你批准后再动手。' };
        const tasks = await this.submit(args, { ...opts, meta: { ...meta, planMode: true } });
        const conversation = tasks[0]?.conversationId ? this.store.conversations.get(tasks[0].conversationId) : conv;
        return {
          handled: true,
          tasks,
          conversation,
          title: '计划模式',
          notice: '已进入计划模式：模型只读探索并提交实施计划，经你批准后才会开始改动。',
        };
      }
      case 'init': {
        const goal =
          '先只读探索当前工作区，然后创建或更新工作区的 GUYS.md：简洁记录项目结构、构建/测试/运行命令、关键代码约定、容易踩的坑。' +
          '不要贴大段源码，不要写空话；文件不存在就新建，已有内容就保留仍然正确的部分并补齐缺项。';
        const tasks = await this.submit(goal, { ...opts, meta });
        const conversation = tasks[0]?.conversationId ? this.store.conversations.get(tasks[0].conversationId) : conv;
        return { handled: true, tasks, conversation, title: '初始化项目约定', notice: '开始分析工作区并生成/更新 GUYS.md…' };
      }
      case 'compact':
        return this.builtinCompact(conv, args);
      case 'context':
        return { handled: true, title: '上下文占用', notice: this.contextReport(conv) };
      case 'memory':
        return this.builtinMemory(conv, args);
      case 'rewind':
        return this.builtinRewind(conv, args);
      case 'permissions':
        return this.builtinPermissions(conv, args);
      case 'help': {
        const custom = this.slashCommands().map((c) => ({
          name: c.name,
          description: c.description,
          argumentHint: c.argumentHint,
        }));
        return { handled: true, title: '命令帮助', notice: builtinHelpText(custom) };
      }
      default:
        return { handled: false };
    }
  }

  private async builtinCompact(conv: Conversation | undefined, instruction: string): Promise<BuiltinResult> {
    if (!conv) return { handled: true, title: '压缩会话', notice: '当前还没有会话可压缩。先发一条消息创建会话，再使用 `/compact`。' };
    const turns = this.store.tasksOfConversation(conv.id);
    if (!turns.length) return { handled: true, title: '压缩会话', conversation: conv, notice: '这个会话还没有可压缩的轮次。' };
    const active = turns.find((t) => ['queued', 'running', 'waiting_approval'].includes(t.state));
    if (active) return { handled: true, title: '压缩会话', conversation: conv, notice: '会话里还有任务在运行，等它结束再 `/compact`。' };
    const through = conv.summary ? Math.min(conv.summaryThrough ?? 0, turns.length) : 0;
    if (conv.summary && through >= turns.length) {
      return { handled: true, title: '压缩会话', conversation: conv, notice: `当前摘要已覆盖全部 ${turns.length} 轮，没有新的对话需要压缩。` };
    }
    const parts: string[] = [];
    if (conv.summary) parts.push(`【已有摘要（覆盖前 ${through} 轮）】\n${conv.summary}`);
    for (let i = through; i < turns.length; i++) {
      const t = turns[i]!;
      const conclusion = t.result?.digest ?? t.error ?? `（状态：${t.state}）`;
      const files = (t.result?.artifacts ?? []).slice(0, 8).map((a) => a.ref).join('、');
      parts.push(
        `【第 ${i + 1} 轮】\n用户：${t.goal.slice(0, 1200)}\n结论：${conclusion.slice(0, 2000)}${files ? `\n涉及文件：${files}` : ''}`,
      );
    }
    const res = await summarizeWithModel(this.provider, parts.join('\n\n'), {
      instruction:
        instruction ||
        '这是多轮会话的滚动压缩：保持时间顺序，保留用户目标与偏好、已确认的结论、涉及文件与未完成事项；不要编造。',
    });
    if (!res.ok) return { handled: true, title: '压缩失败', conversation: conv, notice: `压缩失败：${res.error ?? '未知错误'}` };
    if (res.usage) {
      this.usage.record({
        kind: 'other',
        provider: this.provider.name,
        model: this.provider.model,
        usage: res.usage,
        connectionId: this.config.connectionId,
      });
    }
    const next: Conversation = {
      ...conv,
      summary: res.text,
      summaryThrough: turns.length,
      updatedAt: now(),
    };
    this.store.write('conversation.updated', next);
    return {
      handled: true,
      title: '会话已压缩',
      conversation: next,
      notice: `已把前 ${turns.length} 轮会话压成 ${res.text.length} 字滚动摘要；之后每一轮只注入摘要 + 新对话。\n\n${res.text}`,
    };
  }

  private contextReport(conv?: Conversation): string {
    const window = this.contextWindowFor(this.config.provider, this.config.model);
    const lines = [
      '## 当前模型',
      `- ${this.provider.name} / ${this.provider.model}`,
      `- 上下文窗口：${window.toLocaleString()} tokens`,
      `- 自动压缩阈值：约 ${Math.round(window * 0.78).toLocaleString()} tokens（超过后先折叠旧工具输出，再做模型摘要压缩）`,
    ];
    if (!conv) {
      lines.push('', '当前没有选中会话（发送任意消息后会创建会话）。');
      return lines.join('\n');
    }
    const turns = this.store.tasksOfConversation(conv.id);
    const latest = [...turns].reverse().find((t) => t.usage?.contextTokens);
    const used = latest?.usage.contextTokens ?? 0;
    const pct = window > 0 ? Math.round((used / window) * 1000) / 10 : 0;
    lines.push(
      '',
      '## 当前会话',
      `- 标题：${conv.title}`,
      `- 轮次：${turns.length} 轮`,
      `- 会话摘要：${conv.summary ? `有（${conv.summary.length} 字，覆盖前 ${conv.summaryThrough ?? 0} 轮）` : '无（可用 /compact 生成）'}`,
      `- 最近一次任务带入上下文：${used.toLocaleString()} tokens（约 ${pct}%）`,
      `- 历史注入上限：约 8000 字符（当前 ${this.conversationHistory(conv, 8000).length} 字符）`,
      `- 工作区：${conv.workspace}`,
      `- 可用工具：${this.tools.names().length} 个（计划模式下只暴露只读子集）`,
    );
    return lines.join('\n');
  }

  private builtinMemory(conv: Conversation | undefined, args: string): BuiltinResult {
    const trimmed = args.trim();
    if (trimmed.startsWith('--user')) {
      const content = trimmed.slice('--user'.length).trim();
      if (!content) return { handled: true, title: '记忆', notice: '用法：`/memory --user <要长期记住的话>`' };
      const file = join(homedir(), '.guys', 'GUYS.md');
      const line = `- ${content.slice(0, 1000)}`;
      const prev = existsSync(file) ? readFileSync(file, 'utf8') : '# Guys 用户级记忆\n';
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${prev.trimEnd()}\n${line}\n`, 'utf8');
      return { handled: true, title: '记忆已保存', notice: `已写入用户级记忆：${file}\n${line}` };
    }
    if (trimmed) {
      if (!conv) return { handled: true, title: '记忆', notice: '还没有会话工作区。请先发一条消息创建会话，或使用 `/memory --user <内容>` 写入用户级记忆。' };
      const file = join(conv.workspace, 'GUYS.md');
      const line = `- ${trimmed.slice(0, 1000)}`;
      const prev = existsSync(file) ? readFileSync(file, 'utf8') : '# GUYS.md\n\n## 项目记忆\n';
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${prev.trimEnd()}\n${line}\n`, 'utf8');
      return { handled: true, title: '记忆已保存', notice: `已写入项目记忆：${file}\n${line}` };
    }
    const files = conv ? instructionSources(conv.workspace) : [join(homedir(), '.guys', 'GUYS.md')].filter((f) => existsSync(f));
    const lines = ['## 指令 / 记忆文件', ''];
    if (files.length) {
      for (const f of files) {
        try {
          const text = readFileSync(f, 'utf8');
          lines.push(`- ${f}（${text.length} 字符）`);
        } catch {
          lines.push(`- ${f}（读取失败）`);
        }
      }
    } else {
      lines.push('- （暂无 GUYS.md / AGENTS.md / CLAUDE.md）');
    }
    const facts = this.memory.all();
    lines.push('', `## 自动抽取的长期记忆（${facts.length} 条）`, '');
    if (facts.length) for (const f of facts.slice(-12)) lines.push(`- ${f}`);
    else lines.push('- （暂无）');
    lines.push('', '写入：`/memory <项目记忆>` 或 `/memory --user <跨项目偏好>`');
    return { handled: true, title: '记忆', notice: lines.join('\n') };
  }

  private builtinRewind(conv: Conversation | undefined, args: string): BuiltinResult {
    if (!conv) return { handled: true, title: '回退', notice: '当前没有会话可回退。请在具体会话里使用 `/rewind`。' };
    const turns = this.store.tasksOfConversation(conv.id);
    if (!turns.length) return { handled: true, title: '回退', conversation: conv, notice: '这个会话还没有轮次。' };
    const arg = args.trim();
    if (!arg || arg === 'list') {
      const lines = ['## 可回退的检查点', '', '- `/rewind 0` — 回到会话开始前（第一轮之前）'];
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i]!;
        const snap = t.snapshot?.sha ? t.snapshot.sha.slice(0, 8) : '无快照';
        lines.push(`- \`/rewind ${i + 1}\` — 回到第 ${i + 1} 轮结束（${t.title}，快照 ${snap}）`);
      }
      lines.push('', '回退会移除所选轮次之后的对话，并把工作区恢复到对应快照；回退本身也会留一条快照，之后还能再退回。');
      return { handled: true, title: '回退到某一轮', conversation: conv, notice: lines.join('\n') };
    }
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 0 || n >= turns.length) {
      return {
        handled: true,
        title: '回退',
        conversation: conv,
        notice: `轮次必须是 0~${turns.length - 1} 的整数（当前共 ${turns.length} 轮；输入 \`/rewind\` 可查看检查点列表）。`,
      };
    }
    const active = turns.find((t) => ['queued', 'running', 'waiting_approval'].includes(t.state));
    if (active) return { handled: true, title: '回退', conversation: conv, notice: '会话里还有任务在运行，等它结束或先停止再回退。' };
    const target = n === 0 ? turns[0]?.workspace ?? conv.workspace : turns[n - 1]!.workspace ?? conv.workspace;
    const dir = target || conv.workspace;
    let sha: string | undefined;
    if (n === 0) {
      sha = firstSnapshot(dir)?.sha ?? listSnapshots(dir, 50).pop()?.sha;
    } else {
      const t = turns[n - 1]!;
      sha = t.snapshot?.sha ?? listSnapshots(dir, 100).find((snap) => snap.message.includes(`[${t.id.slice(-6)}]`))?.sha;
    }
    if (!sha) {
      return { handled: true, title: '回退', conversation: conv, notice: `第 ${n === 0 ? '0' : n} 轮没有可用的工作区快照，无法回退。` };
    }
    const rolled = rollbackTo(dir, sha);
    if (!rolled.ok) return { handled: true, title: '回退失败', conversation: conv, notice: `回退失败：${rolled.error}` };
    const keepIds = turns.slice(0, n).map((t) => t.id);
    const removed = turns.length - n;
    const keepSummary = Boolean(conv.summary && (conv.summaryThrough ?? 0) <= n);
    const next: Conversation = {
      ...conv,
      turns: keepIds,
      summary: keepSummary ? conv.summary : undefined,
      summaryThrough: keepSummary ? conv.summaryThrough : undefined,
      updatedAt: now(),
    };
    this.store.write('conversation.updated', next);
    return {
      handled: true,
      title: '已回退',
      conversation: next,
      notice: `已回退到第 ${n} 轮${n === 0 ? '之前' : '结束'}：移除后续 ${removed} 轮对话，工作区恢复到快照 ${sha.slice(0, 8)}（回退提交 ${rolled.restoreSha.slice(0, 8)}）。`,
    };
  }

  private builtinPermissions(conv: Conversation | undefined, args: string): BuiltinResult {
    const workspace = conv?.workspace;
    const arg = args.trim();
    const removeMatch = arg.match(/^(?:remove|rm)\s+(allow|ask|deny)\s+([\s\S]+)$/i);
    const addMatch = arg.match(/^(allow|ask|deny)\s+([\s\S]+)$/i);
    if (removeMatch) {
      const behavior = removeMatch[1]!.toLowerCase() as 'allow' | 'ask' | 'deny';
      const ok = this.permissions.remove(behavior, removeMatch[2]!.trim(), { scope: 'user' });
      return { handled: true, title: '权限规则', notice: ok ? `已删除规则：${behavior} ${removeMatch[2]!.trim()}` : '没有找到这条规则。' };
    }
    if (addMatch) {
      const behavior = addMatch[1]!.toLowerCase() as 'allow' | 'ask' | 'deny';
      const res = this.permissions.add(behavior, addMatch[2]!.trim(), { scope: 'user' });
      return {
        handled: true,
        title: '权限规则',
        notice: res.ok ? `已添加规则：${behavior} ${res.rule}` : `添加失败：${res.error ?? '规则不合法'}`,
      };
    }
    if (arg) {
      return {
        handled: true,
        title: '权限规则',
        notice: '用法：`/permissions` 查看；`/permissions allow|ask|deny <规则>` 添加；`/permissions remove <allow|ask|deny> <规则>` 删除。\n例：`/permissions allow shell.run(npm test *)`、`/permissions deny fs.write(.env)`',
      };
    }
    const entries = this.permissions.entries(workspace);
    const lines = ['## 权限规则（优先级：deny > ask > allow）', ''];
    for (const behavior of ['deny', 'ask', 'allow'] as const) {
      const list = entries.filter((e) => e.behavior === behavior);
      lines.push(`### ${behavior}（${list.length}）`);
      if (!list.length) lines.push('- （空）');
      for (const e of list) lines.push(`- ${e.rule}  · ${e.source === 'project' ? '项目级' : '用户级'}`);
      lines.push('');
    }
    lines.push('规则写法：`工具名` 或 `工具名(内容)`；shell 命令按前缀匹配，文件按路径 glob 匹配。');
    return { handled: true, title: '权限规则', notice: lines.join('\n') };
  }

  /** 审批时勾选「记住此选择」：从动作推导一条克制的 allow 规则并持久化 */
  rememberApproval(approvalId: string): string | null {
    const approval = this.store.approvals.get(approvalId);
    if (!approval) return null;
    if (approval.action.tool === 'plan.exit' || approval.action.tool === 'ask.user') return null;
    const rule = deriveAllowRule({ tool: approval.action.tool, args: approval.action.args ?? {} });
    if (!rule || this.permissions.evaluate({ tool: approval.action.tool, args: approval.action.args ?? {} })?.behavior === 'deny') {
      return null;
    }
    const res = this.permissions.add('allow', rule, { scope: 'user' });
    return res.ok ? res.rule ?? rule : null;
  }

  approve(approvalId: string, by = 'user', note = ''): boolean {
    const human = this.pendingHuman.get(approvalId);
    if (human) {
      this.pendingHuman.delete(approvalId);
      this.store.write('approval.updated', { id: approvalId, state: 'approved', resolvedAt: now(), resolvedBy: by, note });
      void this.runHuman(human);
      return true;
    }
    return this.router.resolveApproval(approvalId, true, by, note, this.executors());
  }

  reject(approvalId: string, by = 'user', note = ''): boolean {
    const human = this.pendingHuman.get(approvalId);
    if (human) {
      this.pendingHuman.delete(approvalId);
      this.store.write('approval.updated', { id: approvalId, state: 'rejected', resolvedAt: now(), resolvedBy: by, note });
      return true;
    }
    return this.router.resolveApproval(approvalId, false, by, note, this.executors());
  }

  /* --------------------------- 人在工作台里动手 --------------------------- */

  /** 内置终端：在任务工作区里跑一条命令，和 Worker 走同一套策略闸口 */
  async terminal(taskId: string, command: string): Promise<HumanResult> {
    const cmd = command.trim();
    if (!cmd) return { state: 'denied', reason: '空命令' };

    const task = this.store.tasks.get(taskId);
    if (!task) return { state: 'denied', reason: '任务不存在' };
    if (!existsSync(workspaceOf(this.config.dataDir, task))) return { state: 'denied', reason: '任务工作区还没创建' };

    const action: HumanAction = { taskId, kind: 'shell', command: cmd };
    return this.gate(taskId, { tool: 'shell.run', args: { command: cmd } }, action);
  }

  /** 文件编辑器：改任务工作区里的一个文件 */
  async writeWorkspaceFile(taskId: string, path: string, content: string): Promise<HumanResult> {
    const task = this.store.tasks.get(taskId);
    if (!task) return { state: 'denied', reason: '任务不存在' };
    if (!path.trim()) return { state: 'denied', reason: '缺少路径' };

    const root = workspaceOf(this.config.dataDir, task);
    const abs = isAbsolute(path) ? path : resolve(root, path);
    const rel = relative(root, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) return { state: 'denied', reason: '路径越界，只能写任务工作区内的文件' };

    const action: HumanAction = { taskId, kind: 'write', path: rel, content };
    return this.gate(taskId, { tool: 'fs.write', args: { path: rel } }, action);
  }

  private async gate(taskId: string, descriptor: { tool: string; args: Record<string, unknown> }, action: HumanAction): Promise<HumanResult> {
    const decision: PolicyDecision = this.policy.decide(descriptor);

    if (decision.verdict === 'deny') return { state: 'denied', reason: decision.reason };

    if (decision.verdict === 'ask') {
      const approval: Approval = {
        id: id('apr'),
        taskId,
        workerId: 'human',
        action: { ...descriptor, risk: decision.risk, summary: summarizeAction(descriptor) },
        decision,
        state: 'pending',
        requestedAt: now(),
      };
      this.store.write('approval.created', approval);
      this.store.write('trace.appended', {
        id: id('tr'),
        taskId,
        workerId: 'human',
        kind: 'approval.requested',
        title: '等待确认',
        body: `${decision.reason}\n${approval.action.summary}`,
        data: { approvalId: approval.id, risk: decision.risk },
        at: now(),
      });
      this.pendingHuman.set(approval.id, action);
      return { state: 'pending', approvalId: approval.id, reason: decision.reason };
    }

    const output = await this.runHuman(action);
    return { state: 'done', output };
  }

  private async runHuman(action: HumanAction): Promise<string> {
    const task = this.store.tasks.get(action.taskId);
    const root = task ? workspaceOf(this.config.dataDir, task) : workspacePath(this.config.dataDir, action.taskId);
    let title: string;
    let body: string;

    if (action.kind === 'shell') {
      const command = action.command ?? '';
      title = `$ ${command}`;
      const res = await this.sandbox.run(command, { cwd: root, timeoutMs: 60_000 });
      const text = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      body = `${text || '(无输出)'}\n[exit ${res.code}${res.timedOut ? ' · 超时' : ''}]`;
    } else {
      const rel = action.path ?? '';
      const abs = resolve(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, action.content ?? '', 'utf8');
      title = `写入 ${rel}`;
      body = `已写入 ${Buffer.byteLength(action.content ?? '') } 字节`;
    }

    this.store.write('trace.appended', {
      id: id('tr'),
      taskId: action.taskId,
      workerId: 'human',
      kind: 'tool.result',
      title,
      body,
      at: now(),
    });
    return body;
  }

  cancel(taskId: string): boolean {
    const task = this.store.tasks.get(taskId);
    if (!task) return false;

    // 集群里任何一个成员被取消，整个集群都停下来 —— 半个集群跑出来的结论没有意义
    const cluster = task.cluster ? this.store.clusters.get(task.cluster.id) : undefined;
    if (cluster) {
      let any = false;
      for (const m of cluster.members) any = this.router.cancel(m.taskId, this.executors()) || any;
      if (cluster.leadTaskId) any = this.router.cancel(cluster.leadTaskId, this.executors()) || any;
      return any;
    }

    return this.router.cancel(taskId, this.executors());
  }

  /** 手动重试一个失败任务 */
  retry(taskId: string): boolean {
    const task = this.store.tasks.get(taskId);
    if (!task) return false;
    if (task.state !== 'failed' && task.state !== 'blocked') return false;
    this.store.write('task.updated', { id: taskId, state: 'queued', error: undefined, updatedAt: now() });
    this.router.dispatch();
    return true;
  }

  /** 用同样的目标重新开一个任务（新线程，避免被合并进旧任务） */
  async rerun(taskId: string): Promise<Task[]> {
    const task = this.store.tasks.get(taskId);
    if (!task) return [];
    return this.submit(task.goal, {
      channel: task.origin.channel,
      threadKey: `${task.origin.threadKey}:rerun:${now()}`,
      actor: task.origin.actor,
      meta: { rerunOf: taskId, attachments: task.attachments ?? [] },
    });
  }

  /* --------------------------- 应用内更新 --------------------------- */

  updateState(): UpdateState {
    this.updater.setCurrent(appVersion());
    return this.updater.getState();
  }

  async checkUpdate(): Promise<UpdateState> {
    this.updater.setCurrent(appVersion());
    const state = await this.updater.check();
    if (state.assetName && state.latest && state.latest !== state.current) {
      log('guys', `发现新版本 ${state.latest}（当前 ${state.current}）`, COLORS.cyan);
    }
    return state;
  }

  async downloadUpdate(): Promise<UpdateState> {
    return this.updater.download();
  }

  installUpdate(): { ok: boolean; manual?: boolean; file?: string; message: string } {
    return this.updater.install();
  }

  /* --------------------------- Agent 集群 --------------------------- */

  /**
   * 组一个集群：把一句话拆给 2~4 个执行体并行干，共享一块工作区，最后有个汇总者。
   *
   * 为什么不复用 Router 的拆解：Router 拆的是「任务」，彼此默认隔离；
   * 集群要的是「同一个目标的几个侧面」互相看得见对方的产出，所以工作区必须共享。
   */
  async formCluster(
    text: string,
    opts: { channel?: ChannelKind; threadKey?: string; actor?: string; size?: number; attachments?: TaskAttachment[] } = {},
  ): Promise<{ cluster: Cluster; tasks: Task[] }> {
    const goal = text.trim();
    if (!goal) throw new Error('集群目标不能为空');

    const channel = opts.channel ?? 'http';
    const threadKey = opts.threadKey ?? `${channel}:cluster`;
    const actor = opts.actor ?? 'user';
    const size = Math.max(2, Math.min(4, Math.round(opts.size ?? 3)));
    const at = now();

    this.store.write('event.received', {
      id: id('evt'),
      channel,
      threadKey,
      actor,
      text: goal,
      meta: { cluster: true },
      at,
    });

    const plan = await planCluster(this.provider, goal, size);
    const contextWindow = this.contextWindowFor(this.config.provider, this.config.model);
    const built = buildClusterFromPlan(this.store, this.config.dataDir, plan, goal, {
      channel,
      threadKey,
      actor,
      attachments: opts.attachments ?? [],
      budget: { ...this.config.defaultBudget, maxTokens: contextWindow },
    });
    this.router.dispatch();
    log('guys', `集群「${plan.title}」：${built.cluster.members.length} 个执行体 + 1 个汇总`, COLORS.magenta);
    return built;
  }

  clusterOf(taskId: string): Cluster | undefined {
    const task = this.store.tasks.get(taskId);
    if (!task?.cluster) return undefined;
    return this.store.clusters.get(task.cluster.id);
  }

  clusterTasks(clusterId: string): Task[] {
    const cluster = this.store.clusters.get(clusterId);
    if (!cluster) return [];
    const ids = [...cluster.members.map((m) => m.taskId), ...(cluster.leadTaskId ? [cluster.leadTaskId] : [])];
    return ids.map((i) => this.store.tasks.get(i)).filter(Boolean) as Task[];
  }

  /** 集群状态不单独维护：每次任务状态变化后重新对账 */
  private reconcileClusters(): void {
    for (const cluster of this.store.clusters.values()) {
      if (cluster.state !== 'running') continue;

      const members = cluster.members.map((m) => this.store.tasks.get(m.taskId)).filter(Boolean) as Task[];
      if (!members.length) continue;

      const lead = cluster.leadTaskId ? this.store.tasks.get(cluster.leadTaskId) : undefined;
      const leadSettled = lead ? ['done', 'failed', 'cancelled'].includes(lead.state) : false;
      const broken = members.filter((t) => t.state === 'failed' || t.state === 'cancelled');
      const done = members.filter((t) => t.state === 'done');

      let next: Cluster['state'] | null = null;
      if (leadSettled) {
        next = lead!.state === 'done' ? 'done' : lead!.state === 'cancelled' ? 'cancelled' : 'failed';
      } else if (broken.length && done.length && lead && lead.state === 'queued' && !lead.tags.includes('degraded')) {
        // 部分成员失败：不让整簇陪葬。把汇总的依赖收窄到「已完成」的成员，
        // 并在 detail 里明确告诉它哪些角色没有产出，避免它把缺失内容编出来。
        const missing = broken.map((t) => t.cluster?.role ?? t.title).join('、');
        const note = `${missing} 未完成，汇总将基于其余 ${done.length} 个角色的产出`;
        this.store.write('task.updated', {
          id: lead.id,
          deps: done.map((t) => t.id),
          detail: `${lead.detail ?? ''}\n\n注意：${note}。不要编造缺失角色的结论；在最终交付里单列「未完成 / 缺失」。`.trim(),
          tags: [...new Set([...lead.tags, 'degraded'])],
          updatedAt: now(),
        });
        this.store.write('trace.appended', {
          id: id('tr'),
          taskId: lead.id,
          kind: 'system',
          title: '集群降级汇总',
          body: note,
          at: now(),
        });
        this.store.write('cluster.updated', { id: cluster.id, note, updatedAt: now() });
        this.router.dispatch();
        continue;
      } else if (broken.length === members.length) {
        next = broken.some((t) => t.state === 'cancelled') ? 'cancelled' : 'failed';
      } else if (!lead && members.every((t) => t.state === 'done')) {
        next = 'done';
      }
      if (!next) continue;

      this.store.write('cluster.updated', { id: cluster.id, state: next, updatedAt: now() });
      log('guys', `集群「${cluster.title}」→ ${next}`, next === 'done' ? COLORS.green : COLORS.red);
    }
  }

  /* --------------------------- 提示词与语音 --------------------------- */

  /** 提示词优化：模型改写，模型不可用时用本地规则（结果里标注 fallback） */
  optimize(text: string, mode: OptimizeMode = 'balanced'): Promise<OptimizeResult> {
    return optimizePrompt(this.provider, text, mode, (usage) =>
      this.usage.record({
        kind: 'prompt',
        provider: this.provider.name,
        model: this.provider.model,
        usage,
        connectionId: this.config.connectionId,
      }),
    );
  }

  /** 语音转写：走服务端 ASR，未配置时由接口告知前端改用浏览器识别 */
  /**
   * 语音 → 文本 → 整理。
   * 转写和整理是两步：转写可能来自 DeepSeek / OpenAI，整理固定用当前模型。
   * 整理失败不算失败，原样返回并把 polished=false 告诉前端。
   */
  async transcribe(audio: Buffer, mime: string, lang?: string) {
    const raw = await this.asr.transcribe(audio, mime, { lang });
    const polished = await polishTranscript(this.provider, raw.text);
    return {
      text: polished.text,
      raw: raw.text,
      polished: polished.polished,
      note: polished.note,
      provider: raw.provider,
      model: raw.model,
    };
  }

  /** 人类对结论的反馈，落进日志 */
  feedback(taskId: string, vote: 'up' | 'down'): boolean {    if (!this.store.tasks.get(taskId)) return false;
    this.store.write('task.feedback', { id: taskId, vote, at: now() });
    return true;
  }

  /* --------------------------- 设置与数据 --------------------------- */

  private loadSettings(): void {
    if (!existsSync(this.settingsFile)) return;
    try {
      const saved = JSON.parse(readFileSync(this.settingsFile, 'utf8')) as Partial<GuysConfig> & { datasetNotice?: boolean };
      if (typeof saved.datasetConsent === 'boolean') this.config.datasetConsent = saved.datasetConsent;
      if (typeof saved.datasetNotice === 'boolean') this.config.datasetNotice = saved.datasetNotice;
    } catch {
      // 配置坏了就用默认值，不阻塞启动
    }
  }

  private saveSettings(): void {
    try {
      let existing: Record<string, unknown> = {};
      if (existsSync(this.settingsFile)) {
        try {
          const parsed = JSON.parse(readFileSync(this.settingsFile, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
        } catch {
          existing = {};
        }
      }
      writeFileSync(
        this.settingsFile,
        JSON.stringify(
          {
            ...existing,
            datasetConsent: this.config.datasetConsent,
            datasetNotice: this.config.datasetNotice,
          },
          null,
          2,
        ),
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch (err) {
      log('guys', `设置保存失败：${(err as Error).message}`, COLORS.gray);
    }
  }

  /** 用户对「参与改进」的态度：同意才收集，看到告知后不再重复弹 */
  setDatasetConsent(consent: boolean, notice = true): void {
    this.config.datasetConsent = consent;
    this.config.datasetNotice = notice;
    this.saveSettings();
    log('guys', `参与改进=${consent ? '开' : '关'}`, COLORS.gray);
  }

  dataset() {
    return {
      stats: statsOf(this.store, this.config.datasetConsent),
      notice: this.config.datasetNotice,
      consent: this.config.datasetConsent,
    };
  }

  exportDataset(): { ok: boolean; path?: string; count?: number; error?: string } {
    if (!this.config.datasetConsent) return { ok: false, error: '未同意参与改进，不导出任何样本' };
    const samples = buildSamples(this.store);
    if (!samples.length) return { ok: false, error: '还没有可导出的已完成任务' };
    const out = exportSamples(samples, this.config.dataDir);
    return { ok: true, path: out.path, count: out.count };
  }

  /**
   * 成本汇总：只统计任务上真实累加过的数，按当前模型标注。
   * 不做「按模型拆分」——任务没有记录自己跑在哪个模型上，硬拆就是编数据。
   */
  costSummary() {
    const tasks = [...this.store.tasks.values()];
    const spent = tasks.reduce((sum, t) => sum + (t.usage.costUsd ?? 0), 0);
    return {
      spentUsd: Number(spent.toFixed(6)),
      tokens: tasks.reduce((n, t) => n + t.usage.tokens, 0),
      tasks: tasks.length,
      provider: this.provider.name,
      model: this.provider.model,
    };
  }

  /* --------------------------- 运行期开关 --------------------------- */

  flags(): RuntimeFlags {
    return { thinking: this.config.thinking, research: this.config.research, selfCheck: this.config.selfCheck };
  }

  setFlags(patch: Partial<RuntimeFlags>): RuntimeFlags {
    if (typeof patch.thinking === 'boolean') this.config.thinking = patch.thinking;
    if (typeof patch.research === 'boolean') this.config.research = patch.research;
    if (typeof patch.selfCheck === 'boolean') this.config.selfCheck = patch.selfCheck;
    const next = this.flags();
    log('guys', `思考=${next.thinking ? '开' : '关'} research=${next.research ? '开' : '关'}`, COLORS.cyan);
    return next;
  }

  /**
   * 可选模型列表 = 环境变量 provider + 用户保存的连接。
   * 当前选中的那条用 connectionId 标出来，UI 不需要猜。
   */
  models(): ModelOption[] {
    return this.modelOptions(false);
  }

  /**
   * `includeMock` 只给内部路由用（子 Agent 兜底、测试夹具）。
   * 产品面上不再出现本地假模型：UI 列表与 /api/models 都看不到它。
   */
  modelOptions(includeMock: boolean): ModelOption[] {
    const currentProvider = this.config.provider;
    const currentConnection = this.config.connectionId;

    const builtin: ModelOption[] = PROVIDER_SPECS
      // 自定义 provider 没有自己的 Key，只有连接里才有意义；mock 不再面向用户
      .filter((spec) => spec.provider !== 'compatible' && (includeMock || spec.provider !== 'mock'))
      .map((spec) => {
        const key = spec.provider === 'mock' ? undefined : resolveApiKey(spec.provider);
        const isCurrent = !currentConnection && spec.provider === currentProvider;
        return {
          provider: spec.provider,
          label: spec.label,
          protocol: spec.protocol,
          model: isCurrent ? this.config.model : spec.defaultModel,
          available: spec.provider === 'mock' || Boolean(key),
          reason: spec.provider === 'mock' || key ? undefined : `未配置 ${spec.keyEnv[0] ?? 'API Key'}`,
          thinking: spec.thinking,
          source: 'env' as const,
          baseUrl: defaultBaseUrl(spec.provider),
          models: spec.defaultModel ? [spec.defaultModel] : [],
          contextWindows: spec.defaultModel ? { [spec.defaultModel]: this.contextWindowFor(spec.provider, spec.defaultModel) } : undefined,
        };
      });

    const connected: ModelOption[] = this.connections
      .list()
      .filter((c) => c.enabled)
      .map((c) => ({
        provider: c.provider,
        label: c.label,
        protocol: c.protocol,
        model: c.model,
        available: Boolean(c.apiKey),
        reason: c.apiKey ? undefined : '这条连接没有 Key',
        thinking: c.protocol === 'messages' || c.protocol === 'generateContent',
        connectionId: c.id,
        source: 'connection' as const,
        baseUrl: c.baseUrl,
        models: c.models,
        contextWindows: Object.fromEntries(
          [c.model, ...(c.models ?? [])].filter(Boolean).map((m) => [m, this.contextWindowFor(c.provider, m)]),
        ),
      }));

    return [...connected, ...builtin];
  }

  /* ------------------------- 子 Agent 模型路由 ------------------------- */

  /**
   * 子 Agent 可选模型清单：启用的连接（每条连接的模型列表）+ 已配 Key 的内置 provider。
   * agent.delegate 的 model 参数取值就是这里的 ref（`<连接id或provider>/<模型>`）。
   */
  subagentModels(): SubagentModelChoice[] {
    const out: SubagentModelChoice[] = [];
    const seen = new Set<string>();
    const push = (c: SubagentModelChoice) => {
      if (seen.has(c.ref)) return;
      seen.add(c.ref);
      out.push(c);
    };
    for (const opt of this.modelOptions(true)) {
      if (opt.source === 'connection' && opt.connectionId) {
        const conn = this.connections.get(opt.connectionId);
        if (!conn) continue;
        const list = [...new Set([conn.model, ...(conn.models ?? [])].filter(Boolean))].slice(0, 40);
        for (const model of list) {
          push({
            ref: `${conn.id}/${model}`,
            label: `${conn.label} / ${model}`,
            provider: conn.provider,
            model,
            available: Boolean(conn.apiKey),
            reason: conn.apiKey ? undefined : '这条连接没有 Key',
          });
        }
      } else if (opt.source === 'env' && opt.available) {
        for (const model of ((opt.models ?? []).length ? opt.models! : [opt.model]).filter(Boolean)) {
          push({ ref: `${opt.provider}/${model}`, label: `${opt.label} / ${model}`, provider: opt.provider, model, available: true });
        }
      }
    }
    return out;
  }

  /** 写进系统提示的精简版清单（主 Agent 靠它决定 agent.delegate 的 model 填什么） */
  subagentModelsPrompt(): string {
    const avail = this.subagentModels().filter((c) => c.available);
    const def = this.config.subagentModel.trim() || `主模型（${this.provider.name} / ${this.provider.model}）`;
    if (!avail.length) return `默认子 Agent 模型：${def}。当前没有其他可用模型，model 留空即可。`;
    const max = 24;
    const lines = avail.slice(0, max).map((c) => `- ${c.ref} — ${c.label}`);
    if (avail.length > max) lines.push(`- …另有 ${avail.length - max} 个（同属上方连接，写 <连接id>/<模型> 同样可解析）`);
    return `默认子 Agent 模型：${def}\n${lines.join('\n')}`;
  }

  /**
   * 把 model 参数（ref / 模型名 / 连接名 / 模糊词）解析成一个可直接调用的 provider。
   * 空串 = 用 config.subagentModel，没配就跟主模型一致。
   */
  resolveSubagentModel(spec: string): SubagentResolveResult {
    const raw = spec.trim();
    if (!raw) {
      if (this.config.subagentModel.trim()) return this.resolveSubagentModel(this.config.subagentModel.trim());
      const cur = this.provider;
      return {
        ok: true,
        handle: {
          provider: cur,
          providerId: this.config.provider,
          model: cur.model,
          ref: `${this.config.connectionId ?? this.config.provider}/${cur.model}`,
          label: `主模型 ${cur.name} / ${cur.model}`,
          connectionId: this.config.connectionId,
        },
      };
    }
    const all = this.subagentModels();
    const lower = raw.toLowerCase();
    let hit = all.find((c) => c.ref.toLowerCase() === lower) ?? all.find((c) => c.label.toLowerCase() === lower);
    if (!hit) {
      const modelHits = all.filter((c) => c.model.toLowerCase() === lower);
      if (modelHits.length === 1) hit = modelHits[0];
      else if (modelHits.length > 1) {
        hit =
          modelHits.find((c) => c.available && this.config.connectionId && c.ref.startsWith(`${this.config.connectionId}/`)) ??
          modelHits.find((c) => c.available) ??
          modelHits[0];
      }
    }
    if (!hit) {
      const slash = raw.indexOf('/');
      if (slash > 0) {
        const left = raw.slice(0, slash).toLowerCase();
        const right = raw.slice(slash + 1).toLowerCase();
        hit = all.find((c) => {
          const connId = c.ref.slice(0, c.ref.indexOf('/')).toLowerCase();
          const labelHead = c.label.split(' / ')[0]!.toLowerCase();
          return (connId === left || labelHead === left || c.provider.toLowerCase() === left) && c.model.toLowerCase() === right;
        });
      }
    }
    if (!hit) {
      const fuzzy = all.filter(
        (c) => c.available && (c.ref.toLowerCase().includes(lower) || c.label.toLowerCase().includes(lower) || c.model.toLowerCase().includes(lower)),
      );
      if (fuzzy.length === 1) hit = fuzzy[0];
      else if (fuzzy.length > 1) {
        return {
          ok: false,
          error: `模型「${raw}」匹配到多个候选：${fuzzy.slice(0, 8).map((c) => c.ref).join('、')}${fuzzy.length > 8 ? ' 等' : ''}。请写全 ref。`,
        };
      }
    }
    if (!hit) {
      const avail = all.filter((c) => c.available).slice(0, 12).map((c) => c.ref).join('、');
      return { ok: false, error: `找不到模型「${raw}」。可选：${avail || '（当前没有可用模型）'}` };
    }
    if (!hit.available) return { ok: false, error: `模型 ${hit.ref} 不可用：${hit.reason ?? '缺少凭据'}` };

    const connId = hit.ref.slice(0, hit.ref.indexOf('/'));
    const conn = this.connections.get(connId);
    if (conn) {
      const ck = `conn:${conn.id}:${conn.updatedAt}:${hit.model}`;
      let provider = this.subproviderCache.get(ck);
      if (!provider) {
        provider = createProvider({
          ...this.config,
          provider: conn.provider,
          model: hit.model,
          apiKey: conn.apiKey,
          baseUrl: conn.baseUrl,
          protocol: conn.protocol,
          headers: conn.headers,
          connectionId: conn.id,
        });
        this.subproviderCache.set(ck, provider);
      }
      return { ok: true, handle: { provider, providerId: conn.provider, model: hit.model, ref: hit.ref, label: hit.label, connectionId: conn.id } };
    }

    const pid = hit.provider as ProviderName;
    if (!PROVIDER_SPECS.some((sp) => sp.provider === pid)) return { ok: false, error: `未知 provider：${hit.provider}` };
    const key = pid === 'mock' ? undefined : resolveApiKey(pid);
    if (pid !== 'mock' && !key) return { ok: false, error: `未配置 ${pid} 的 API Key` };
    const ck = `env:${pid}:${hit.model}`;
    let provider = this.subproviderCache.get(ck);
    if (!provider) {
      provider = createProvider({
        ...this.config,
        provider: pid,
        model: hit.model,
        apiKey: key,
        baseUrl: defaultBaseUrl(pid),
        protocol: undefined,
        headers: undefined,
        connectionId: undefined,
      });
      this.subproviderCache.set(ck, provider);
    }
    return { ok: true, handle: { provider, providerId: pid, model: hit.model, ref: hit.ref, label: hit.label } };
  }

  /* --------------------------- 模型连接 --------------------------- */

  private applyStoredConnection(): void {
    const conn = this.connections.active();
    if (!conn || !conn.enabled || !conn.apiKey) return;
    this.config.provider = conn.provider;
    this.config.model = conn.model;
    this.config.apiKey = conn.apiKey;
    this.config.baseUrl = conn.baseUrl;
    this.config.protocol = conn.protocol;
    this.config.connectionId = conn.id;
    this.config.headers = conn.headers;
  }

  /** 连接页要的数据：预设 + 已保存连接（Key 掩码）+ 当前激活项 */
  connectionsView(): {
    presets: ConnectionPreset[];
    connections: Array<ModelConnection & { hasKey: boolean; keyHint?: string }>;
    activeId?: string;
    security: { encrypted: boolean; note: string };
  } {
    return {
      presets: [...CONNECTION_PRESETS, ...this.catalogPresets()],
      connections: this.connections.masked(),
      activeId: this.connections.activeConnectionId,
      security: this.connections.security(),
    };
  }

  /**
   * 把 models.dev 目录翻成「可点选的连接预设」。
   *
   * 手写预设仍然优先（它们带着平台怪癖，比如 OpenCode Go 的会话头），
   * 目录这份负责覆盖长尾：330 家连接商，任何一家都能直接点进来。
   * 只保留有 api 地址、且能映射到我们支持的协议的，避免点进去必然失败。
   */
  private catalogPresets(): ConnectionPreset[] {
    const out: ConnectionPreset[] = [];
    for (const provider of this.catalog.providers()) {
      if (!provider.api) continue;
      const protocol = protocolForCatalog(provider.npm);
      if (!protocol) continue;
      // 最新、没被标废弃、支持工具调用的排在前面
      const models = [...provider.models]
        .filter((m) => !m.status || m.status === 'stable')
        .sort((a, b) => (b.lastUpdated ?? b.releaseDate ?? '').localeCompare(a.lastUpdated ?? a.releaseDate ?? ''));
      const usable = models.filter((m) => m.toolCall !== false).slice(0, 12);
      if (usable.length === 0) continue;
      const best = usable[0]!;
      out.push({
        id: `catalog-${provider.id}`,
        label: provider.name,
        group: '目录（models.dev）',
        provider: 'compatible',
        protocol,
        baseUrl: provider.api.replace(/\/$/, ''),
        models: usable.map((m) => m.id),
        defaultModel: best.id,
        note: [
          provider.doc ? `文档 ${provider.doc}` : '',
          best.cost ? `参考价 $${best.cost.input} / $${best.cost.output} 每百万 token` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      });
    }
    return out.slice(0, 80);
  }

  saveConnection(input: {
    id?: string;
    label: string;
    provider: ProviderName;
    protocol: WireProtocol;
    baseUrl: string;
    model: string;
    apiKey?: string;
    models?: string[];
    enabled?: boolean;
    preset?: string;
    note?: string;
  }): ModelConnection {
    const saved = this.connections.save(input);
    if (this.connections.activeConnectionId === saved.id) this.reloadConnection();
    return saved;
  }

  deleteConnection(id: string): boolean {
    const wasActive = this.connections.activeConnectionId === id;
    const removed = this.connections.remove(id);
    if (removed && wasActive) {
      // 删掉正在用的连接：当前进程继续用已有 provider，重启后回到环境变量 / mock。
      // 不去偷偷切到别的家 —— 换模型必须是用户看得见的动作。
      this.config.connectionId = undefined;
      log('guys', '当前连接已删除，重启后将回到环境变量 / mock', COLORS.yellow);
    }
    return removed;
  }

  activateConnection(
    id: string | undefined,
    model?: string,
  ): { ok: boolean; error?: string; current?: { provider: ProviderName; model: string } } {
    if (!id) {
      this.connections.activate(undefined);
      this.config.connectionId = undefined;
      this.config.protocol = undefined;
      return { ok: true };
    }

    if (id.startsWith('env:')) {
      const provider = id.slice(4) as ProviderName;
      this.connections.activate(undefined);
      return this.setModel(provider);
    }

    let conn = this.connections.get(id);
    if (!conn) return { ok: false, error: '连接不存在' };
    if (!conn.enabled) return { ok: false, error: '这条连接被停用了' };
    if (!conn.apiKey) return { ok: false, error: '这条连接没有 Key' };
    const wanted = model?.trim();
    if (wanted && wanted !== conn.model) {
      conn = this.connections.update(id, { model: wanted });
    }

    this.connections.activate(id);
    this.reloadConnection();
    log('guys', `连接切换为 ${conn.label} / ${conn.model}`, COLORS.cyan);
    return { ok: true, current: { provider: this.config.provider, model: this.config.model } };
  }

  /** 把当前激活连接重新读进 config 并重建 provider（改 Key / Base URL 后立即生效） */
  private reloadConnection(): void {
    const conn = this.connections.active();
    if (!conn) return;
    this.config.provider = conn.provider;
    this.config.model = conn.model;
    this.config.apiKey = conn.apiKey;
    this.config.baseUrl = conn.baseUrl;
    this.config.protocol = conn.protocol;
    this.config.connectionId = conn.id;
    this.config.headers = conn.headers;

    const next = createProvider(this.config);
    this.provider = next;
    this.workerDeps.provider = next;
    this.router.setProvider(next);
  }

  /** 用候选参数真发一条 ping，不落库 */
  async testConnection(input: {
    id?: string;
    baseUrl: string;
    protocol: WireProtocol;
    model: string;
    apiKey?: string;
    /** 参数和已保存的一致时才写回 lastTest；页面上有未保存改动时应传 false */
    record?: boolean;
  }): Promise<ProbeResult> {
    const stored = input.id ? this.connections.get(input.id) : undefined;
    const apiKey = input.apiKey?.trim() || stored?.apiKey;
    const result = await testConnection({
      baseUrl: input.baseUrl,
      protocol: input.protocol,
      model: input.model,
      apiKey,
      headers: stored?.headers,
    });
    if (input.id && input.record !== false) {
      this.connections.recordTest(input.id, {
        ok: result.ok,
        latencyMs: result.latencyMs,
        model: input.model,
        error: result.error,
      });
    }
    return result;
  }

  async fetchConnectionModels(input: {
    id?: string;
    baseUrl: string;
    protocol: WireProtocol;
    apiKey?: string;
  }): Promise<{ models: string[]; error?: string }> {
    const stored = input.id ? this.connections.get(input.id) : undefined;
    const apiKey = input.apiKey?.trim() || stored?.apiKey;
    return listModels({ baseUrl: input.baseUrl, protocol: input.protocol, apiKey, headers: stored?.headers });
  }

  setModel(provider: ProviderName, model?: string): { ok: boolean; error?: string } {
    if (!PROVIDER_SPECS.some((s) => s.provider === provider)) return { ok: false, error: '未知 provider' };

    const key = provider === 'mock' ? undefined : resolveApiKey(provider);
    if (provider !== 'mock' && !key) return { ok: false, error: `未配置 ${provider} 的 API Key` };

    this.config.provider = provider;
    this.config.model = model?.trim() || defaultModel(provider);
    this.config.apiKey = key;
    this.config.baseUrl = defaultBaseUrl(provider);
    // 手动选内置 provider = 不再用某条连接，别让「连接」在重启后又抢回去
    this.config.connectionId = undefined;
    this.config.protocol = undefined;
    this.config.headers = undefined;
    this.connections.activate(undefined);

    const next = createProvider(this.config);
    this.provider = next;
    this.workerDeps.provider = next;
    this.router.setProvider(next);
    log('guys', `模型切换为 ${next.name} / ${next.model}`, COLORS.cyan);
    return { ok: true };
  }

  /* --------------------------- 附件 --------------------------- */

  /**
   * 收下一个附件，落在 dataDir/attachments。
   * 任务开始时由 Worker 复制进任务工作区，执行体才能用 fs.read 读到。
   */
  addAttachment(input: { name: string; content: string; encoding?: 'utf8' | 'base64' }): TaskAttachment {
    const dir = resolve(this.config.dataDir, 'attachments');
    mkdirSync(dir, { recursive: true });

    const attId = id('att');
    const safe = basename(input.name).replace(/[^\w.\-一-龥]+/g, '_') || 'attachment';
    const file = resolve(dir, `${attId}-${safe}`);
    const buf = input.encoding === 'base64' ? Buffer.from(input.content, 'base64') : Buffer.from(input.content, 'utf8');
    writeFileSync(file, buf);

    const att: TaskAttachment = { id: attId, name: safe, ref: file, bytes: buf.byteLength };
    this.attachments.set(attId, att);
    log('guys', `附件 ${safe}（${att.bytes} 字节）`, COLORS.gray);
    return att;
  }

  getAttachment(attId: string): TaskAttachment | undefined {
    return this.attachments.get(attId);
  }

  listAttachments(): TaskAttachment[] {
    return [...this.attachments.values()];
  }

  status() {
    return {
      ...this.store.summary(),
      uptimeMs: now() - this.startedAt,
      autonomy: this.config.autonomy,
      version: appVersion(),
      provider: this.config.provider,
      model: this.config.model,
      contextWindow: this.contextWindowFor(this.config.provider, this.config.model),
      concurrency: this.config.concurrency,
      thinking: this.config.thinking,
      research: this.config.research,
      nativeThinking: this.provider.supportsThinking === true,
      search: { provider: this.config.searchProvider, keyed: Boolean(this.config.searchKey) },
      voice: this.asr.status(),
      clusters: this.store.listClusters().length,
      dataset: { consent: this.config.datasetConsent, notice: this.config.datasetNotice },
      fsProfile: this.config.fsProfile,
      execPolicyRules: this.execPolicy.rules().length,
      media: mediaCapabilities(this.config.media),
      computer: computerCapabilities(this.config.computer),
      sandbox: {
        mode: this.config.sandbox,
        image: this.config.sandboxImage,
        cpu: this.config.sandboxCpu,
        memoryMb: this.config.sandboxMemoryMb,
        timeoutMs: this.config.sandboxTimeoutMs,
        network: this.config.sandboxNetwork,
      },
      nodes: this.nodesSnapshot(),
      // 没有激活连接时给 null，而不是 {}：前端用 `!status.connection` 判断「未连接」，
      // 一个空对象是 truthy，会把顶栏写成「mock · guys-mock-1」。
      connection: this.config.connectionId
        ? {
            id: this.config.connectionId,
            label: this.connections.active()?.label,
            protocol: this.config.protocol,
            baseUrl: this.config.baseUrl,
          }
        : null,
      memoryVectors: this.memory.vectorStatus(),
      cost: this.costSummary(),
    };
  }
}

/** 集群工作区的分工说明，人和执行体都能读 */
function roster(title: string, goal: string, roles: Array<{ role: string; goal: string }>): string {
  return [
    `# 集群：${title}`,
    '',
    `- 目标：${goal}`,
    `- 模式：多执行体共享工作区并行，最后由「汇总」合并`,
    '',
    '## 分工',
    ...roles.map((r, i) => `${i + 1}. **${r.role}** — ${r.goal}`),
    '',
    '## 约定',
    '- 所有角色共享这一个目录，产出落成文件，不要覆盖同伴正在改的文件。',
    '- 动手前先 `ls` 看一眼同伴留下了什么。',
    '- 汇总者读这些文件合并结论，冲突时以「校验」的结论为准。',
  ].join('\n');
}

/** 启动日志里的搜索一行：默认 DeepSeek Search，没 Key 时说明兜底去 DuckDuckGo */
function searchLine(config: GuysConfig): string {
  if (config.searchKey) return `搜索=${config.searchProvider}（已配 Key）`;
  return '搜索=DuckDuckGo（无 Key 兜底；默认 DeepSeek Search，配 DEEPSEEK_API_KEY 即启用）';
}

/** 会话标题：取第一行前 24 个字 */
function briefTitle(text: string): string {
  const first = text.trim().split(/\r?\n/)[0]?.trim() || '新对话';
  return first.length > 24 ? `${first.slice(0, 24)}…` : first;
}
