# 架构说明

这份文档解释 Guys 为什么长成这样。想改代码之前先读它，能省掉一半的返工。

---

## 一、唯一的真相来源：事件日志

系统里所有状态——任务、worker、审批、触发器——都不是「运行时对象」，而是**日志的投影**。

```
写入路径只有一条：
  业务动作 ──▶ Store.write(type, data) ──▶ Journal.append（落盘）──▶ Store.apply（改内存）──▶ 通知订阅者

读取路径：
  启动时 ──▶ Journal.read() ──▶ 逐条 apply ──▶ 内存状态完全一致
```

这带来三个直接好处：

1. **崩溃可回放**。进程被 kill，重启后状态与崩溃前一致（最多丢最后半行，解析时跳过）。
2. **可审计**。任何一条「为什么它写了这个文件」都能顺着 `trace.appended` 找到当时策略给的理由。
3. **可测试**。测试不需要 mock 数据库，构造日志就行。

代价：日志会变长。所以有 `Journal.compact()`：留一条 snapshot + 尾部原始事件。目前没自动触发，属于运维手动操作。

### 事件类型

| 类型 | 语义 |
| --- | --- |
| `event.received` | 从渠道进来的一条原始刺激 |
| `task.created` / `task.updated` | 任务生命周期 |
| `worker.updated` | 执行体心跳与占用 |
| `trace.appended` | 执行轨迹（思考、工具调用、结果、审批） |
| `approval.created` / `approval.updated` | 审批生命周期 |
| `task.feedback` | 人对结论的投票（`up` / `down`），投影到 `task.feedback` |
| `trigger.created` / `trigger.updated` | 调度器触发器 |
| `snapshot` | 压缩后的基线 |

---

## 二、一次请求的完整时序

```
① 渠道进来
   POST /api/tasks {text}
        │
② Router.submit
   ├─ event.received 落库
   ├─ 去重：同 threadKey + 相似 goal 的活跃任务 → 合并，不再新建
   ├─ 规划：provider.chat(tools=[emit_plan]) → {reply, tasks[]}
   ├─ task.created × N（deps 用下标转成真实 id）
   └─ sink.send(threadKey, reply)  ← 先给人一个「我接了」的回执
        │
③ Router.dispatch
   ├─ 取队列里 priority 最高、依赖已满足的任务
   ├─ 从池子里借一个空闲 worker
   └─ worker.run(task)   ← 不 await，立即返回，继续派下一个
        │
④ Worker.run（agent loop）
   ├─ prepareWorkspace → .guys/workspaces/<taskId>
   ├─ messages = [system(任务+边界), user(goal)]
   └─ 循环：
        provider.chat(messages, tools) 
          ├─ 有 toolCalls → 对每个调用过 Policy
          │     ├─ allow → tool.run
          │     ├─ ask   → approval.created，任务转 waiting_approval，等 Promise
          │     └─ deny  → 把拒绝原因作为工具结果喂回去，让它换方案
          └─ 无 toolCalls → 拿到最终结论，退出循环
        │
⑤ 收尾
   ├─ task.updated{state:'done', result}
   ├─ Router.onTaskFinished → dispatch（唤醒依赖它的任务）
   └─ sink.send(threadKey, formatReport(task))
        │
⑥ 全程
   Store 的每次变更 → SSE 'change' → 前端增量更新
   provider 的 token → SSE 'token'  → 打字机效果
```

---

## 三、任务状态机

```
                ┌─────────┐
     submit ───▶│ queued  │
                └────┬────┘
                     │ dispatch + 借到 worker
                     ▼
                ┌─────────┐   Policy=ask    ┌──────────────────┐
                │ running │◀───────────────▶│ waiting_approval │
                └────┬────┘   人批准/拒绝     └──────────────────┘
                     │
        ┌────────────┼────────────┬──────────────┐
        ▼            ▼            ▼              ▼
     ┌──────┐   ┌────────┐   ┌─────────┐   ┌───────────┐
     │ done │   │ failed │   │ blocked │   │ cancelled │
     └──────┘   └────────┘   └─────────┘   └───────────┘
                     │            │
                     └──── retry ─┴──▶ queued
```

- `blocked` 只由依赖产生（上游失败），不会自己恢复。
- `waiting_approval` 超过 30 分钟被 Watchdog 自动拒绝，避免永久挂起。
- 终态任务不会被 `retry` 之外的东西改动。

---

## 四、并发与背压

并发有三个闸口，任何一个满了就停止派发：

1. `config.concurrency` —— 同时 `running` 的任务数上限。
2. worker 池大小 —— 借不到空闲 worker 就排队。
3. `maxPendingApprovals` —— 待审批堆积过多时（当前仅在配置层预留，未强制）应降级为排队。

`Router.dispatch()` 用一个 `dispatching` 布尔做重入保护：`onTaskFinished` 里再次调用它不会递归炸栈。

**为什么不做全局队列？** 因为任务量级是「几十」，不是「几十万」。数组 + `find` 就够，引入队列反而增加部署成本。

---

## 五、失败模式与对策

| 失败 | 现象 | 谁处理 | 怎么处理 |
| --- | --- | --- | --- |
| 进程崩溃 | 半行日志 | Journal | 解析时跳过坏行 |
| 崩溃时有 running 任务 | 状态卡在 running | Watchdog.recoverOrphans | 找不到对应 worker → 重排 |
| worker 卡死 | 心跳不再更新 | Watchdog.sweep | 120s 无心跳 → abort + 重排（最多 2 次） |
| 单任务跑太久 | 一直不结束 | Watchdog | 超 maxWallMs 直接判失败 |
| 模型返回乱格式 | 解析不出工具调用 | Router.plan | 退化成单任务，不丢请求 |
| 工具抛异常 | 执行中断 | Worker.runTool | 把错误当工具结果喂回模型 |
| 审批没人理 | 任务永久 waiting | Watchdog | 30 分钟后自动拒绝 |
| 依赖任务失败 | 下游永远排队 | Router.nextRunnable | 标 blocked 并写明原因 |
| provider 401/超时 | 任务失败 | Worker | 记为 failed，等人工 retry |

原则：**任何异常都不能让系统静默停住**。要么重试，要么升级成人能看见的失败。

---

## 六、扩展点

### 加一个工具

```ts
// src/tools/mytool.ts
export const myTool: Tool = {
  risk: 'low',                       // 声明底线风险，Policy 会在此基础上调
  schema: { name: 'my.do', description: '...', parameters: {...} },
  async run(args, ctx) {
    // ctx.workspace 是任务隔离目录；ctx.signal 支持取消
    return { ok: true, output: '...' };
  },
};
// src/tools/index.ts 里 register(myTool)
// src/agent/policy.ts 的 BASE_RISK 里补一行
```

### 加一个渠道

实现两样东西：一个 `ChannelSink`（能回写），一个 HTTP 入口（能收消息）。

```ts
export class MySink implements ChannelSink {
  readonly kind = 'cli' as const;   // 需要先在 ChannelKind 里加
  async send(threadKey: string, text: string) { /* ... */ }
}
orch.use(new MySink());
```

### 加一个模型 provider

只需要实现 `ModelProvider.chat()`，返回 `{message, usage, finishReason}`。`openai-compatible.ts` 就是模板：任何 OpenAI 兼容端点改 `baseUrl` 即可，不用新写。

---

## 七、几个刻意的取舍

**1. 为什么 Router 用工具调用而不是让它输出 JSON 文本？**

因为 JSON 文本会被模型的「解释性文字」污染，需要额外解析容错。强制 `tools=[emit_plan]` 相当于给模型一个 schema 约束，成功率明显更高。`mock` provider 也是靠这个约定工作的。

**2. 为什么每个任务一个空目录，而不是直接操作仓库？**

因为并行任务会互相踩文件。现在用独立目录 + `GUYS_TASK.md` 提供上下文；下一步是 `git worktree`，让任务能真的改代码又不互相冲突（见 ROADMAP）。

**3. 为什么策略是代码而不是提示词？**

提示词可以被「忽略前面的指令」绕过，代码不能。而且策略需要出现在审批卡上——「为什么拦你」必须是可读的字符串，不是模型的自我辩解。

**4. 为什么不用现成的 agent 框架？**

因为核心诉求是**常驻 + 多任务 + 可回放**，这三件事在「一次对话 = 一个 agent」的框架里都要绕。内核只有 6 个文件，自己写比适配便宜。

---

## 八、已知的坑

- **日志无限增长**：`compact()` 有实现但没自动调用，长期跑需要加定时压缩。
- **shell 工具默认在沙箱里跑**：docker、命名空间、进程配额三档；但 `process` 兜底模式没有文件系统隔离，界面上会写明。
- **worker 池是进程内的**：`concurrency` 调大只是多开 Promise，CPU 密集任务仍会互相拖慢。
- **mock provider 的脚本是写死的**：它只证明链路通，不代表模型能力，别拿它评估效果。

---

## 九、人在回路：工作台里的终端与文件编辑器也过 Policy

工作台右栏的「终端」和「Artifacts 编辑」不是另一个后门。`Orchestrator.terminal()` 和
`Orchestrator.writeWorkspaceFile()` 走的是和 Worker 完全相同的闸口：

```
人输入命令 / 保存文件
   └─ gate(action, risk)      ← 同一份 Policy：绝对拒绝清单 + 四档自主性
        ├─ allow → runHuman() 立即执行
        ├─ ask   → pendingHuman 表里挂一张审批卡，批准后才执行
        └─ deny  → 直接拒，并把原因写进轨迹
   └─ 执行结果写 trace.appended，workerId = 'human'
```

三点含义：

1. **人和 Agent 的动作在同一条时间线上**，回放时能看出「这行命令是人敲的」。
2. **绝对拒绝清单对人也生效**，`sudo`、越界写入在终端里同样被拦。
3. `pendingHuman` 与 Worker 的审批是两张表，`approve()` 先查 human 再查任务，避免 id 冲突。

另外两个和等待相关的细节：Worker 等待审批期间有 15s 心跳（否则 Watchdog 会把「正在等人类」
误判成卡死而取消任务）；`rerun()` 会换一个 `threadKey`，否则新任务会被去重逻辑合并回旧任务。

---

## 十、上下文、思考与 Research

- **上下文压缩**：`foldedCount(messages, keepTail=14)` 算出被折叠的消息数；Worker 在折叠量
  增加时写一条标题为「上下文压缩」的系统轨迹，界面上的压缩次数由它统计。
- **扩展思考**：`ModelProvider.supportsThinking` 为真时走原生 `thinking` 参数（Anthropic），
  推理内容落成标题「推理」的可展开轨迹；否则退化为提示词里的「推理要求」段，并在界面上
  标注「提示词」而不是「原生」，不假装原生。
- **Research**：`web.fetch` 是常驻只读工具——仅 http/https、拒绝私网/回环/链路本地/CGNAT、
  15s 超时、只取文本。开关打开时在系统提示词里追加一段要求先查证再下结论。
- **附件**：先落 `dataDir/attachments`，任务开始时复制进 `workspaces/<taskId>/attachments/`，
  系统提示词里列出文件名，Worker 用 `fs.read` 读取。文件名做 basename 清洗，防目录穿越。

---

## 十一、工作台

`web/` 是无框架三栏布局：左栏（会话 / Projects / 模型 / 设置）、中央对话画布、右栏按需面板
（Artifacts 预览与编辑 / 详情 / 终端 / 日志）。设计取向是「阅读优先」：暖色画布、衬线标题、
消息用段落块而不是大气泡，强调色只给主动作按钮。

Projects 不另建持久化模型，直接从 `origin.threadKey` 派生：
`gh:owner/repo:issue:12` → `owner/repo`，`web:` / `http:` → 网页，`cli:` → 终端，
`feishu:` → 飞书，`cron:` → 定时。点击即过滤会话列表。

「详细 / 摘要」是纯前端过滤：摘要只保留对话、结论和审批，其余步骤折叠。

---

## 十二、多模型：一家一套协议，抹平在适配器里

`ModelProvider` 只有一个方法 `chat(ChatRequest): ChatResponse`。四家后端各有一个适配器，
把「消息 / 工具调用 / 工具结果 / 用量 / 推理」翻译成各自的形状：

| 后端 | 端点 | 工具定义 | 工具结果回填 |
| --- | --- | --- | --- |
| DeepSeek | `POST /chat/completions` | `tools[].function` | `role:'tool'` + `tool_call_id` |
| Grok (xAI) | `POST /chat/completions` | 同上 | 同上 |
| Claude | `POST /v1/messages` | `tools[].input_schema` | `tool_result` 内容块 |
| OpenAI | `POST /responses` | 扁平 `{type:'function', name, parameters}` | `function_call_output` item |
| Gemini | `POST /models/{model}:generateContent` | `functionDeclarations` | `functionResponse`（按函数名匹配） |

`PROVIDER_SPECS`（`src/kernel/config.ts`）是唯一登记处：默认模型、Base URL、Key 环境变量、
协议、是否原生支持扩展思考。加一家后端 = 一个适配器 + 一行登记 + 一个假 fetch 测试。

Gemini 的 schema 会拒 `additionalProperties`，适配器会递归清掉；OpenAI 的 gpt-5/o 系列
不接受自定义 temperature，也会跳过。这类「一家的怪癖」只允许出现在适配器里。

---

## 十三、Agent 集群

集群不是新的执行单元，而是「谁在替同一个目标干活」的一份账：

- `Cluster{id,title,goal,workspace,strategy,members,leadTaskId}` 落在 Store；
- 成员任务带 `cluster{id,role,index,total}` 与共享的 `workspace`；
- 工作区在 `dataDir/clusters/<clusterId>`，写一份 `GUYS_CLUSTER.md` 说明分工，
  每个成员的任务说明单独成文件（`GUYS_TASK-<n>-<role>.md`），避免并发覆盖；
- 集群状态**不单独维护**：每次任务变化后 `reconcileClusters()` 对账 ——
  汇总任务 done → 集群 done；任一成员 failed → failed；任一取消 → 整簇取消；
- **部分失败不连坐**：只要还有成员完成，汇总任务的依赖就收窄到完成者，
  detail 里明确写「哪些角色没交付、不要编造」，集群标 `degraded` 并在界面警示；
  全部成员失败才判 failed。模型给的角色会去重、去空、截断，少于两个角色退回固定分工。

为什么共享工作区：并行改同一个仓库时，隔离目录会让「汇总」拿不到同伴的产出；
共享 + 分文件约定，比事后合并便宜。

---

## 十四、长期记忆：可解释的相关性，而不是黑箱向量

`Memory`：

- 事实一条一句，存 `dataDir/memory/facts.json`（同时维护 `MEMORY.md` 供人直接读）；
- 检索 = 关键词重合（英文按词、中文按二元组）× 2 + 时间衰减 × 0.3 + 命中次数 × 0.04，
  阈值 0.45 取前 6 条；每次被用过就 `hits += 1`，界面上能看到「共 N 条，检索取前 6 条」；
- 抽取：任务成功结束后让模型用 `emit_facts` 输出 ≤3 条「下次还用得上」的事实，
  失败/无模型时静默跳过 —— 不用任务标题冒充记忆。

v0.5 起改为「本地 hash 向量兜底 + 可选远程 embedding」：不配任何 Key 也能离线跑，
配了 OpenAI / Gemini 才升级语义向量；排序始终混合关键词、向量、时效与命中次数，
不把最终判断交给单一黑箱分数。

---

## 十五、数据收集：默认关，导出才算

- 对话、推理摘要、工具调用本来就在 Journal 里（崩溃恢复需要），这不是「收集」，是运行前提；
- **能不能用于改进模型**是另一个开关：`datasetConsent` 默认 false，首次运行弹窗告知，
  设置里可随时关；
- `buildSamples()` 只取已完成/已失败且有过模型输出的任务，产出
  `{messages, reasoning[], tools[], result}`；导出前统一过 `redactForDataset()`：
  `sk-*`、Bearer、GitHub token、AWS key、`api_key=*` / `password=*` 等常见凭据替换成占位符，
  `/home/<user>`、`/Users/<user>` 收成 `~`，文本与工具参数按深度/长度截断；
- 导出是本地写 `dataDir/dataset/*.jsonl`，上传与否由用户决定；
- 未同意时 `POST /api/dataset/export` 直接 400，不存在「悄悄导出」的路径。

---

## 十六、成本与风险累计

- 单价表在 `src/kernel/pricing.ts`（美元 / 百万 token），先按型号前缀匹配，再按品牌兜底；
  Worker 每次调用累加 `costUsd`，落在 `task.usage.costUsd`；
- 这是**估算**，用于「这个任务花了多少」的相对感知，不是账单；
- 风险累计在 `Policy`：同一任务内 `low=0/medium=1/high=2/critical=3` 累加，
  到 4 就升级为一次人工确认，确认后归零（避免之后每步都弹）；任务结束清理。

---

## 十七、语音链路：格式先对齐，再谈识别

DeepSeek 的 `/v1/tools/asr` 只认 **16 位 PCM WAV** 或 **Ogg Opus**，上限 8 MiB / 120 秒，
没有 language 参数（语种自动识别）。浏览器 `MediaRecorder` 多数出 WebM/Opus，直接发会 400。

所以 `Asr` 做两件事：

1. **采集端优先要 Ogg Opus**：`MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')` 成立就用它，
   省一次转码；
2. **服务端兜底转码**：拿到 WebM/MP4/MP3 时用 `ffmpeg -i pipe:0 -ac 1 -ar 16000 -c:a libopus -b:a 32k -f ogg pipe:1`
   转成单声道 16 kHz Ogg Opus（120 秒约 0.5 MB，稳稳低于 8 MiB）。ffmpeg 不存在或转码失败时
   **不把原文件硬发**，而是记录真实原因并尝试 OpenAI 兼容端点。

OpenAI 兼容端点仍是 `model` + 可选 `language` 的老形状；两条路径共用「拿到文本后再让模型
整理口语」这一步。前端从 `/api/voice` 读 `maxBytes` / `maxSeconds`，到 120 秒自动收尾，
避免录完才被拒。

v0.7 又往前一步：服务端在**发请求前**量时长。WAV 直接解析 RIFF/fmt/data 头；
WebM/Ogg/M4A/MP3 用 `ffprobe`。超过上限直接报「请分段录制」，不再让用户等完整上传。
`/api/voice/diagnose` 会检查 Key、ffmpeg（WebM→Ogg）、ffprobe（时长预检）是否就位。

---

## 十八、分布式 worker：一条 HTTP 长轮询，而不是一个消息队列

主机可以 `GUYS_CONCURRENCY=0` 退化成纯协调节点：自己不跑执行体，所有任务都交给远程节点。

Guys 的部署目标是「一条命令起来」。引入 Redis / NATS 会把自托管成本翻三倍，
所以节点协议只用了 HTTP：

```
节点                                    主机
 │  POST /api/nodes/register  ──────────▶ 校验 Authorization 头，登记 capacity
 │  POST /api/nodes/:id/claim (long poll) ▶ 有租约就返回任务快照，没有就挂 20s
 │  POST /api/nodes/:id/events ─────────▶ 轨迹 / 运行状态 / 审批请求
 │  POST /api/nodes/:id/heartbeat ──────▶ 刷新 lastSeen；响应里带取消指令
 │  GET  /api/nodes/:id/approvals ──────▶ 长轮询人的决定
 │  POST /api/nodes/:id/result ─────────▶ 最终状态 + 改动文件
```

四条设计约束：

1. **租约绑定节点 + 心跳续租**：租约里带 `nodeId`，别的节点来领也拿不走；TTL 90 秒，
   节点心跳里只要还报告这个任务就续期，不报告就让它过期。主机每 5 秒 `reap()` 一次，
   过期租约对应任务重新排队，并向旧节点下发 `cancel:<taskId>`，避免两个执行体同时写一个工作区。
2. **事件必须校验归属**：节点只能写自己租约对应任务的轨迹，且 `sanitizeTaskPatch` 只放行
   `state(running/waiting_approval)/attempts/usage/error/failureKind/selfCheck`。
   最终 `done/failed` 只认 `result` 接口，避免节点用一条 update 把任务改成 done。
3. **工作区是快照，不是共享盘**：进入时主机把 `GUYS_TASK*.md`、附件和文本文件发过去，
   结束时节点回传新增/修改的文本文件（单文件 ≤256KB、总量 ≤6MB、最多 400 个、深度 8，
   跳过 symlink / 二进制 / `.git` / `node_modules`）。超过上限会在任务说明里明确写「文件未同步全」，
   不让模型以为看到的是全部。删除不传播 —— 这条写在 README 里，不假装是全量同步。
4. **事件至少一次且按任务隔离**：节点可能同时跑多个任务，每个租约的订阅只上报自己任务的变更；
   outbox 发送失败保留原批次，2 秒退避重试，单批最多 200 条
   （与服务端上限一致）；主机按 `trace.id` 去重。结果回传最多重试 5 次。
   取消指令不「发一次就删」，等下一轮心跳确认任务已不在 running 才清理，节点侧用集合防重复。

审批在远端不是「节点自己决定」：Worker 的 `requestApproval` 钩子把审批发回主机，
主机界面点批准后，节点长轮询拿到决定再继续。节点等不到人会按拒绝处理，不会无限挂住。

---

## 十九、沙箱与配额：先把「跑飞」的成本关进盒子

`shell.run` 默认不再直接跑在宿主机上：

| 模式 | 隔离 | 配额 | 诚实边界 |
| --- | --- | --- | --- |
| `docker` | 独立容器、断网、只读根、只挂任务工作区、`--cap-drop=ALL`、`no-new-privileges`、`--init` | `--cpus`、`--memory`、`--pids-limit`、`nofile`、超时 `rm -f` | 镜像里没有的工具就是没有；不会给你装 |
| `namespace` | **不需要 docker**：user + mount + pid + net 四个命名空间，`chroot` 到 tmpfs 新根，`/usr` `/etc` 只读 bind，工作区 bind 到 `/work`，宿主家目录不可达，默认断网 | `ulimit -v`（地址空间）、`-f`、`-t`、`-c 0`，超时杀整个进程组 | userns 里 uid 0 只映射到当前用户，读不到 `/etc/shadow`；挂不上 `/proc`（所以没有 `ps`，同时也堵掉 `/proc/self/root` 这条逃逸面）；普通用户改不了 cgroup，内存用 `RLIMIT_AS` 而不是 cgroup |
| `process` | 独立进程组、`ulimit -c 0/-f/-t` | CPU 时间、文件大小、超时杀整组 | **没有内存/文件系统硬隔离**（能读宿主机用户可读文件），也不设 `ulimit -u`（会把 bash 自己 fork 死） |
| `none` | 无 | 只有超时 | 只用于调试 |

环境变量按黑名单清洗（`*_API_KEY`、`*_TOKEN`、`*_SECRET`、各家前缀，以及
`NODE_OPTIONS`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`BASH_ENV`、`ENV` 这些能改变加载行为的变量），
容器也不继承宿主环境 —— Key 不进子进程，是沙箱的第一条，不是附加项。
取消时不仅杀 `docker run`，还显式 `docker rm -f`，避免容器留在后台。
`GET /api/sandbox/diagnose` 把命名空间、docker、镜像、资源限制、网络五项拆开检查，缺什么直接说。

### 19.1 为什么不用 bwrap / nsjail / firejail

不是不想用，是这些都得装机（多数还要 setuid 或 root 安装）。Guys 的目标是 `npx guys` 起手就能跑，
所以选了内核原语 `unshare` + `chroot`：任何 Linux 都能用，不需要装包、不需要 root，
配置上只需要 `kernel.unprivileged_userns_clone=1`（现代发行版默认就是开着的）。

代价是三个明确的取舍：没有 `/proc`、内存限是 `RLIMIT_AS`、`pivot_root` 方案被放弃
（旧根摘不掉，索性用 `chroot` + 不留外部 fd，逃逸面一样封死）。这些写在文档里，而不是假装没有。

### 19.2 三个模式的选法

`auto`（默认）：docker → 命名空间 → 进程配额，逐级降级并在 UI 上标明当前档位。
显式 `docker` 而机器上没有 docker 时**拒绝执行**（返回 `none`），不偷偷换成弱隔离 ——
「我说了要容器」和「其实没容器」是两件不同的事，不能混同。


---

## 二十、向量记忆：本地兜底，远程增强，绝不混维度

- 每条事实落库时算一条 384 维本地向量：英文词 + 中文单字/二元组，FNV-1a 哈希入桶，
  次线性词频 + L2 归一化。零依赖、离线、同文本同向量。
- 事实文件用「临时文件 + rename」原子写，权限 0600；加载时校验 `tags` 类型，
  坏数据不会让整个记忆模块在 `.join` 上崩掉。
- 近似重复（只差空白/标点，或 token Jaccard 很高）会合并标签、保留更长文本，不重复堆同一句话。
- 查询向量用 `RETRIEVAL_QUERY`，事实向量用 `RETRIEVAL_DOCUMENT`；远程 query 只和远程事实算，
  本地 hash query 只和本地事实算，维度不同绝不混算。
- 配了 OpenAI / Gemini 的 Key 时，`recallSemantic` 会把缺失的事实批量升级成真 embedding，
  带着模型名一起存（`svec.model`）；换模型自动重建，**不同维度的向量永不混算**。
- 排序是混合的：`关键词权重 + 向量相似度 + 时效 + 命中次数`。英文/数字词权重 ×3，
  避免「命令行」这种通用词把「装依赖」判成相关；本地向量权重压到 0.8，
  只有真语义向量才给 1.8 —— 哈希碰撞的假相似不该盖过关键词。
- 远程挂了就退回本地，不让记忆检索成为新的单点故障。

---

## 二十一、主动感知：三种入口，一个原则

| 入口 | 判断依据 | 防抖 |
| --- | --- | --- |
| `fs:/绝对路径` | mtime + size，深度 3、最多 300 个文件 | 首轮只建基线；同一触发器 60s 内只触发一次 |
| `ci:owner/repo` | GitHub Actions 最近 5 次 run，只看新的 failure/timed_out | 首次只记最新 run，不把历史失败当刚发生 |
| `github:issues[:label]` | issue number 递增 | 已见集合 |
| `POST /api/alerts/<token>` | 外部直接投递，可带 priority 0~3 | 无（外部系统自己负责去重） |

原则：**只对「新发生的变化」叫醒人**。启动时把历史状态当新闻推送，是最快让人关掉通知的方式。

---

## 二十二、模型连接：把「一家一套协议」收进一张表

设置里原来只有「环境变量决定 provider」。这对单人起步够用，一旦要接智谱、OpenCode Go
或公司网关就不够了：同一个 OpenAI 兼容协议下，端点、模型名、鉴权头都可能不同。
连接层的做法是把「品牌」降级成预设，把「怎么发请求」显式写成两个字段：

```ts
interface ModelConnection {
  id, label;
  provider: ProviderName;      // 内置实现：deepseek/zhipu/anthropic/openai/...
  protocol: WireProtocol;      // chat | responses | messages | generateContent
  baseUrl, apiKey, model;
  models: string[];            // 可切换的种子 + 远程拉取结果
  headers?: Record<string, string>; // 平台要求的额外头（如 OpenCode 的会话头）
  lastTest?: { ok, latencyMs, at, model, error? }; // 最近一次真发请求的结论
  enabled, preset?, note?;
}
```

- **协议决定适配器，provider 决定默认值与计费**。`compatible` 是「没有品牌」的 provider，
  按 `protocol` 分派到 `OpenAICompatibleProvider` / `OpenAIResponsesProvider` /
  `AnthropicProvider` / `GeminiProvider`；日志里仍能看出是谁。
- **Base URL 只到版本号**。`endpointOf()` 统一拼 `/chat/completions`、`/responses`、
  `/v1/messages`（base 已带 `/v1` 就不重复）、`/models/{model}:generateContent`。
  用户不需要记住谁要 `/v1`、谁不要。
- **存储是本地文件，Key 静态加密**。`dataDir/connections.json`，`{version:1,activeId,items}`，
  临时文件 + rename 原子写，`chmod 0600`；`apiKey` 落盘前经 `SecretBox` 多层加密（具体算法与格式不对外披露），
  主密钥取本机密钥文件或由 `GUYS_SECRET` 派生；老明文 / 旧版密文读取后自动重封；
  老明文文件在 `load()` 时自动迁移。损坏时备份成 `.broken-<ts>` 再从空库启动。
  API 出口一律走 `masked()`，只给 `hasKey` 与 `keyHint`；`lastTest` 可以带出，Key 不能。
- **激活是一条显式路径**。`activateConnection()` 写 `activeId`、覆盖 config、重建 provider、
  同步 Worker 与 Router。手动 `setModel(provider)` 会清掉 `connectionId`，
  避免「重启后又被连接抢回去」这种隐形状态。
- **测活与发现都真发请求**。`testConnection()` 发 16 token 的 ping，错误码翻成
  「原因 + 可执行建议」，回显前清洗 Key；成功/失败只写 `lastTest`，不动 `updatedAt`，
  所以测一次连接不会把它顶到列表最前。`listModels()` 按协议换鉴权头，Gemini 会翻页并过滤
  不支持的模型。两者失败都不会破坏已保存的连接。
- **改了什么，什么就失效**。`normalizeBaseUrl()` 挡住用户名密码、查询串和具体端点；
  改 Base URL / 模型 / 协议 / Key 会清掉 `lastTest`，避免旧结论给新配置背书。
  页面用 `signature()` 快照对比维护「未保存」状态，`beforeunload` 拦截误关。
- **平台怪癖收在连接层**。OpenCode Go 不带 `x-opencode-session` 会直接 400，连接保存时
  自动生成并落盘，`probe` 与四个 provider 都合并 `headers`，业务层不用知道这件事。
- **回退不偷偷摸摸**。删掉正在用的连接，当前进程继续用已有 provider，重启后回到环境变量 / mock；
  没有 Key 的连接不会静默变 mock，模型列表里直接标不可用。

这套设计的边界是「防文件外泄，不防本机账号」：Key 在文件里是密文，但进程内存里仍是明文，
拿到你系统账号的人依旧能读本机密钥文件或直接调 API。不引系统密钥链依赖（避免三端各一套），
也不用「加密」当安慰剂；能接受这个前提再用连接页，否则继续走环境变量。

---

## 二十三、接入安全：默认只听回环

工作台本体暴露的是「能在你机器上跑命令」的能力，所以鉴权不是可选项。

- **默认 `127.0.0.1`**：`GUYS_HOST` 不设时只绑回环。想给局域网用必须显式改地址，
  并且同时给 `GUYS_AUTH_TOKEN` —— 否则启动直接失败，不存在「以为只有本机能连」的中间态。
- **令牌**：32 字节随机串，落盘 `dataDir/auth-token`（0600），也可用 `GUYS_AUTH_TOKEN` 覆盖。
  四种携带方式：`Authorization: Bearer`、`X-Guys-Token`、`?token=`、cookie `guys_token`。
- **cookie 只种给回环**：页面首次打开时，如果来源是回环且没带令牌，就把令牌写进
  `HttpOnly; SameSite=Strict` 的 cookie。前端零改动，跨站请求又带不上它。
- **写操作校验同源**：`POST/PUT/DELETE` 带 `Origin` 且与 `Host` 不一致时 403。
  非浏览器客户端（curl / 节点 / SDK）不带 `Origin`，不受影响。
- **节点接口独立令牌**：`/api/nodes/*` 走 `GUYS_NODE_TOKEN`，常量时间比较，不共用工作台令牌。
- **能上 https 就上**：`GUYS_TLS_CERT` / `GUYS_TLS_KEY` 同时给出时以 https（TLS ≥1.2）启动；
  节点默认拒绝用明文 http 连非回环协调者，内网自建才加 `--insecure`，并在日志里写明。

## 二十四、仓库挂载与工作区版本

任务要能改真代码，才能叫「干活」。

- **登记表而不是任意路径**：仓库先经 `POST /api/repos` 登记到 `dataDir/repos.json`，
  任务只带 `repo` 这个 **id**。模型和任务都无法指定任意路径，否则等于把整台机器交出去。
- **worktree 优先**：`git worktree add --force -b guys/<taskId 后 8 位> <workspace> HEAD`。
  独立分支、主线不动，任务结束给的是可 push / 可开 PR 的分支名；同一任务重试时退回 checkout 同名分支。
- **非 git 目录退化为复制**：`cp -a`，并在 `.guys-mount.json` 里写清「这是副本，改动不会回到原仓库」，
  同时在结果里说明，不让用户误以为改了源仓库。
- **每轮一个快照**：没有仓库的任务在 `prepareWorkspace` 时 `git init`（`.gitignore` 排除
  `node_modules`/`dist`/`attachments`），`afterTask` 里 `git add -A` + commit。
  工作区没变化就不产生空提交。`GET /api/tasks/:id/snapshots` 看历史与 diff。
- **回滚也是可回滚的**：`POST /api/tasks/:id/rollback` 不是把分支重置回旧提交，而是
  「存档当前状态 → 把目标树放回工作区 → 在该存档点之上提交一条 `rollback: to <sha>`」。
  历史一条不少，手滑回滚也能再回滚回来。
- **并发写冲突不静默覆盖**：远端回传时按派发时刻的文件指纹逐文件比对，
  同伴改过就保留同伴版本、本次版本另存 `.guys/conflicts/<peer>/<path>`，
  冲突路径写进 `result.notes` 并记 `workspace.conflict` 事件。

## 二十五、模型目录：一份可换的快照，而不是一张手写表

连接页要回答三个问题：有哪些连接商、某个模型多少钱、上下文多大。这三个答案都在变，所以不写死：

1. **入口**：`src/kernel/catalog.ts` 的 `CatalogStore`。`normalize()` 只保留用得上的字段（连接商 id/name/env/api/doc/npm，模型 id/name/family/价格/上下文/工具能力/状态/模态），6.9MB 的原始 JSON 裁完是几百 KB。
2. **两条路**：
   - 实时：`sync()` 拉 `https://models.dev/api.json`（20s 超时、24MB 上限），失败**不动旧数据**；
   - 离线：仓库里预烘焙 `assets/models.catalog.enc`（压缩 + 加密），加载时先校验同名 `.sha256`，不匹配直接拒绝——这是完整性层，不是保密层。
3. **落点**：同步结果缓存到 `dataDir/catalog.enc`，密钥是本机随机生成的 `dataDir/catalog.key`（0600），和预置文件的固定口令分开：预置文件换机器能读，缓存文件出了这台机器读不了。
4. **消费**：`pricing.ts` 通过 `setPriceResolver()` 先问目录价，缺项才回落本地正则单价表；连接页预设由目录翻出来（`protocolForCatalog()` 按 `npm` 猜协议），手写的四条预设仍然保留。

## 二十六、可扩展的三个挂点：MCP / 钩子 / 项目指令

| 挂点 | 文件 | 语义 |
| --- | --- | --- |
| MCP | `dataDir/mcp.json` → `src/tools/mcp.ts` | stdio 行协议或 http Streamable；`initialize → notifications/initialized → tools/list → tools/call`；工具名 `mcp__<server>__<tool>`，默认 `medium` 风险，环境变量清洗掉所有 Key |
| 钩子 | `dataDir/hooks.json` → `src/kernel/hooks.ts` | `preToolUse` / `postToolUse`，正则匹配；`preToolUse` 退出码 2 = 阻止（stderr 作为理由），其它非零只记警告 |
| 项目指令 | 工作区 `GUYS.md` / `AGENTS.md` / `CLAUDE.md` → `src/agent/context.ts` | 8KB 上限注入 system prompt；超了截断并标注，不静默只读一半 |

自定义命令（`src/kernel/commands.ts`）在**入口处**展开：`/review src/x` 变成那篇 md 的正文 + 参数，模型看到的是自然语言，`meta.command` 留着给审计追。展开失败（没有这条命令）就原样发出，绝不吞用户的话。

## 二十七、审计与指标：两件不同的事

- **审计**（`src/kernel/audit.ts`）回答「谁在什么时候做了什么」。只取有审计意义的 8 类事件（任务创建/状态、审批、工具调用与结果、并发冲突、收到的消息），模型增量不进审计——那是日志噪声不是行为记录。出口两种：JSONL（机器）与 CSV（审计表），CSV 按 RFC 4180 转义。
- **指标**（`src/kernel/metrics.ts`）回答「现在健康吗」。`/metrics` 输出 Prometheus 文本，`/api/slo` 输出人看的结论。三条目标写死在代码里（成功率 ≥90%、p95 ≤20 分钟、审批通过率 ≥50%），改目标就改代码，避免「目标漂在 PPT 里」。

界面：`/settings`（`web/settings.html` / `.js` / `.css`）把目录、MCP、钩子、租户、审计下载与 SLO 收在一页。它不缓存业务状态：改完就重拉一次，避免界面和真实配置各说各话；`/api/mcp` 同时返回 `servers`（连接结果）与 `configs`（配置原文），因为「连的是什么」和「连上没有」是两件事。

多租户：`src/server/tenants.ts` 的 `requiredRole()` 是一张路由→最低角色的映射表，`/api/tasks` 列表按 `task.tenant` 过滤，提交时租户由服务端注入（客户端自报无效）。`GUYS_TENANT` 非空时，属于别的租户的令牌在中间件这一层就被 403，不给「只读也算进去」的机会。

## 二十八、单文件分发：Node SEA，而不是 Tauri

目标只有两个：拿到一个能双击的可执行文件，机器上不需要 Node；同一套源码出 **Windows / macOS / Linux × x64 / arm64 六个目标**。

Tauri 这条线在本仓库行不通：bundler 在 Linux 上产不出 Windows 安装包，还要 Rust + MSVC/NSIS 一整条工具链，而 Guys 本体是纯 JS 服务（无原生依赖），为它引一套 Rust 构建纯属绕路。

实际方案是 **Node SEA**：`tsup` 以 CJS 打一个 bundle（`noExternal` 全量内联，单文件里没有 `node_modules`），把 `web/` 页面与 `assets/models.catalog.enc` 作为 SEA assets 一并嵌入 blob，再注入各平台官方 node 二进制（`scripts/build-exe.mjs`）。六个目标共用同一份 bundle 与 blob，只有底座不同——所以「一份逻辑、六个壳」不是靠六套代码，而是靠一次编译六次注入。

三个平台的注入流程并不对称，差别都在签名与段上，脚本按目标分别处理：

| 目标 | 底座 | 注入后必须做的事 |
| --- | --- | --- |
| win32-x64 / arm64 | `node.exe` | 注入前清 PE 证书目录（注入破坏签名），注入后 resedit 写图标 + 版本资源 |
| linux-x64 / arm64 | tar 里的 `bin/node` | 无（ELF 没签名机制），只补 `chmod +x` |
| darwin-x64 / arm64 | tar 里的 `bin/node` | 必须 `--macho-segment-name NODE_SEA` 建独立段，再用 `rcodesign` 重做 ad-hoc 签名 |

最后一条是硬约束：macOS 的 arm64 内核在 exec 时校验 Mach-O 签名，postject 往 `__LINKEDIT` 后面追加内容会让原签名失效，进程直接被 `SIGKILL`（报「killed: 9」）。所以脚本在 darwin 目标上注入完立刻调 `rcodesign sign --ad-hoc`，把 `LC_CODE_SIGNATURE` 重算到文件尾；`rcodesign` 从 `indygreg/apple-platform-rs` 的 GitHub release 取静态 linux-musl 包，存在即跳过下载。这是「能跑」与「双击就死」的分界，不是可选优化。

为此源码里多了三处适配，都是「不能假装跨平台」的地方：

- `src/kernel/sea.ts`：`isSea / seaKeys / seaText / seaBuffer`，用 `process.getBuiltinModule('node:sea')` 取模块，开发态返回空，调用方自动回落文件系统；
- `src/server/app.ts` 静态段：有内嵌资产就建内存路由表（含 `/settings` 这种省 `.html` 的别名），否则 `express.static`；
- `src/kernel/config.ts`：SEA 下数据目录默认落在 **可执行文件同目录的 `guys-data/`**，不跟着 cwd 跑（拖到快捷方式里 cwd 可能是 `System32`）；目录不可写时按平台退到 `%LOCALAPPDATA%\Guys` / `~/.local/share/guys` / `~/Library/Application Support/Guys`。

命令解释器也收敛到 `shellSpec()`：Linux/macOS 是 `bash -lc`，Windows 是 `cmd /d /s /c`；进程树终止用 `killTree()`（Windows 走 `taskkill /T`，没有进程组可用）。沙箱按内核能力自动选级：Linux 有 `unshare` 用命名空间，有 docker 用容器，Windows / macOS 没有等价原语就如实退到 `process` 模式，不谎报隔离级别。

产物签名状态：Windows 无 Authenticode（首次 SmartScreen 提示），macOS 只有 ad-hoc（首次需右键打开或去 quarantine 属性）。这两条都是分发事实，真正的无提示分发需要付费证书 + 公证，不在「双击能用」的范围内。

## 二十九、运维页的「试调用」与 Windows 的进程树

MCP 接上以后，用户最容易卡在「它到底能干什么、参数怎么填」。`/api/mcp/tools` 把每个工具连 server 名、原始名、暴露名、参数 schema、风险位一起吐出来，`/settings` 里每个工具一行，点「试调用」就把参数框展开——参数示例从 schema 的 `required` 现推，不用用户自己猜。

这条路径不建任务、不走审批，但它等于「替人在机器上执行一次工具」，所以：限 admin、20 秒硬超时（server 卡住不能把 HTTP 拖死）、结果写 `mcp.call` 审计事件（谁、调了哪个 server 的哪个工具、成没成、多少毫秒）。

进程树终止是另一个「看起来能用、实际会漏」的地方。Linux 有进程组，`kill(-pid)` 一次带走；Windows 没有，`taskkill /T` 只能顺着当下快照里的父子关系找——父进程先退出、子进程被"放手"之后，孙子就漏了。现在的做法是先 `Get-CimInstance Win32_Process` 把整棵子树快照下来（PowerShell 被策略禁用就退 `wmic`），再自底向上逐个 `taskkill /F`，最后再扫一轮补杀。快照里有的 PID，即使父子链已经断了也照样杀得到。

## 三十、用量账本：一行一条，失败了也不丢整本

成本这件事，做错的方式只有两种：**没记账**（数字是猜的）和**记成账单**（让人以为要付这么多）。
`src/kernel/usage.ts` 只解第一个问题，第二个靠文案解决。

- 落盘形式是 JSONL 追加：`dataDir/usage.jsonl`，一行一条调用。追加写没有事务，崩了最多丢最后半行（读取时跳过不完整行）。
- 一条记录长这样：`{ts, kind, provider, model, connectionId?, taskId?, input, output, cacheRead, cacheWrite, reasoning, cost}`。
  `cost` 在写入时就固化下来——价目表以后会变，但「当时这一笔值多少钱」不该被后来的同步改写。
- 口径统一在 `ChatUsage`：`promptTokens` 只装**未缓存**的输入。OpenAI/DeepSeek/Gemini 的 `prompt_tokens` 本来就含缓存命中部分，
  适配器负责减掉；Anthropic 的 `input_tokens` 天然不含。这一步不做，缓存命中率会算成 100%。
- 聚合 `summary(days)` 返回：窗口汇总、逐日序列（缺的日期补 0，图上不能断线）、按模型分组、以及**上一个等长窗口**用于环比。
- `/api/usage?days=7|30` 再拼上 `basis: '目录价估算（models.dev）'`，让前端不必自己解释这个数字是什么。
- 面板是手写 SVG（`web/usage.js`）：三根折线 + 一个环图。引图表库为了三根线不值当，而且图表库的主题变量很难跟着深浅色走。

特意没做的：预算告警。原因是没有可靠的价格承诺，用估算值去「停任务」会误伤。

## 三十一、技能：渐进披露，而不是把说明书塞满上下文

技能的价值不在「能装」，在**装一百个也不炸上下文**。所以分两层：

1. **清单**：`SkillStore.promptSummary()` 只给「名字 + 什么时候用」，注入 system prompt 的一段。
2. **正文**：模型判断需要时调 `skill.read`，一次读一个 `SKILL.md`。

实现要点：

- 目录结构 `dataDir/skills/<slug>/SKILL.md`（附带文件同目录），索引 `index.json`。索引坏了或丢了，启动时按磁盘重建——不能因为一个 JSON 坏掉就让用户以为自己没装过技能。
- `slug` 会被清洗成 `[a-z0-9-]`：它是目录名，必须挡住 `../`。zip 解包时每个条目再校验一次解析后的绝对路径仍在技能目录内。
- 三种安装入口都是同一段代码：本地目录（开发者）、zip（拖包）、纯文本（贴一段）。zip 用自写的 `src/kernel/zip.ts`，不引第三方包。
- **墓碑**：删掉内置技能后记进 `index.removed`，重启不再自动装回来。用户的删除是一种意图，不能被「预置逻辑」覆盖。
- 停用的技能不进清单，`skill.read` 也直接拒绝——避免「UI 里关了，模型还在用」。

## 三十二、原生 Office：zip + 几段固定 XML，不需要 LibreOffice

`src/kernel/zip.ts`（读写）+ `src/kernel/office.ts`（docx / xlsx 语义层）。

- 为什么自己写而不是 `jszip` + `docx` + `exceljs`：分发形态是单文件可执行，依赖越多包越大、越容易在别人机器上炸；而 docx/xlsx 的**最小合法集**只有 8~12 个 XML 部件。
- docx 部件：`[Content_Types].xml`、`_rels/.rels`、`word/document.xml`、`word/_rels/document.xml.rels`、`word/styles.xml`、`word/numbering.xml`、`docProps/*`。
  样式（标题、列表缩进、引用左边线、代码底纹）都在 `styles.xml`，编号定义在 `numbering.xml`（bullet=1、decimal=2）。
- xlsx 部件：`xl/workbook.xml` + `xl/_rels/workbook.xml.rels` + `xl/worksheets/sheetN.xml` + `xl/sharedStrings.xml` + `xl/styles.xml`。
  数字写成 `<v>` 数值型（Excel 里能直接算），字符串进共享表；表头 style 索引 1（加粗 + 浅底），首行冻结靠 `pane ySplit=1`。
- 校验方式是**用别人的解析器读回来**：`unzip -t` 验容器完整，`python-docx` / `openpyxl` 验语义（样式名、冻结、数字类型、列宽）。
  只验「我的 reader 能读我的 writer」等于自己给自己判卷。
- 工具的边界和 `fs.write` 一致：路径解析到工作区之外直接拒绝，不因为是 Office 就放宽。

`office.read` 把 docx 还原成接近 Markdown 的文本、xlsx 还原成制表符分隔的行，给模型复核用——写完之后自己读一遍，比声称「已生成」可信。

## 三十三、文件读写沙箱：FsGuard（对齐 Codex 的三档权限）

`src/kernel/fsguard.ts`。所有 `fs.*` 工具（读、写、列表、搜索、补丁）走同一个守卫，而不是各写各的 `startsWith(workspace)`。

- 三档 `fsProfile`：`read-only`（一切写拒）/ `workspace-write`（默认，工作区内可读写）/ `full`（放开，调试用）。由 `GUYS_FS_PROFILE` 或配置决定，热切换立即生效；`read-only` 时 shell 沙箱也把工作区挂成只读（docker `:ro`、namespace `mount -o remount,bind,ro`）。
- 边界判断先做 `realpath`：解析**最深已存在祖先**的真实路径，再比工作区——新文件（还不存在）也能判，指向区外的 symlink 直接拒。旧逻辑「任何 symlink 都拒」误伤合法链接，现在只拒越界的。
- 受保护元数据：`.git`（任意深度）与工作区顶层的 `.guys/.agents/.aws/.ssh` 永远不许写，读不限（与 Codex 的 `PROTECTED_METADATA_PATH_NAMES` 同思路）。
- 结论带 `abs/real/rel/inside/reason`，拒绝时把原因说清楚，模型能换路而不是盲试。

## 三十四、apply_patch：fs.patch（Codex 补丁语法移植）

`src/kernel/patch.ts` + `src/tools/patch.ts`。大文件局部修改不必整篇 `fs.write`：只发改动的那几行，省 token、也不会把没读到的内容覆盖丢。

- 语法与 Codex 一致：`*** Begin Patch / End Patch`、`*** Add File:` / `*** Delete File:` / `*** Update File:`（可带 `*** Move to:`）、`@@` 或 `@@ 上下文行`、行首 ` `/`-`/`+`、`*** End of File`。
- 定位是四级宽松匹配：精确 → 忽略行尾空白 → 两端 trim → Unicode 标点归一化（`seekSequence`）。找不到就整份拒绝，不做部分应用。
- 原子落盘：同目录临时文件 + `rename`，保留原文件权限；中途失败按备份回滚。所有涉及路径（含 Move to 目标）先过 FsGuard。
- Policy 对 `fs.patch` 也做敏感文件升级：补丁文本里出现 `.env`/`.pem`/`secret` 等直接升 `critical`。

## 三十五、命令前缀策略：execpolicy

`src/kernel/execpolicy.ts`，存 `<dataDir>/execpolicy.json`（`GET/POST /api/execpolicy`）。

- 规则形态 `{ prefix: ["npm","publish"], decision: "forbid", justification }`，有 `allow` / `forbid` 两种裁决；在 Policy 的绝对拒绝之后、模式判定之前生效（`allow` 不能突破 observe 的只读边界）。
- 一条命令按 `; && || | &` 换行切段分别匹配（引号内的不算），段首 `FOO=bar` 跳过，首词取 basename；`bash -c "…"` 递归展开再匹配。
- **多段命令里任何一段命中 forbid 就整条拒绝**（deny > allow），避免 `echo hi && rm -rf x` 因前缀是 echo 漏网；同一优先级内更长前缀更具体。

## 三十六、子 Agent 自主选模型：agent.delegate

`src/agent/subagent.ts` + `src/tools/subagent.ts` + `Orchestrator.subagentModels/resolveSubagentModel`。

- 主 Agent 可以按任务难度给每个子任务挑模型：`agent.delegate({ prompt, model: "<连接id>/<模型>" | "provider/模型" | 模型名子串, tools?, maxSteps? })`。留空用 `GUYS_SUBAGENT_MODEL`，没配就跟主模型一致。
- 解析是**临时 provider**：用连接的 key/baseUrl/protocol 新建实例并缓存，不改全局 provider、不动当前连接。
- 子 Agent 有独立上下文与工具白名单（默认只读 + 当前档位允许的 `fs.write/fs.patch`；`shell.run`/`git.*` 要显式点名）；**没有** `agent.delegate`（防递归）；步数硬上限 24；每步用量按 `kind=subagent` 进账本。
- 可选模型清单写进主 Agent 系统提示（最多 24 条），`/api/models` 仍只有主模型列表。

## 三十七、一句话成片：视频 + 音乐 + 开源剪辑引擎

`src/kernel/media.ts`（协议网关）+ `src/tools/media.ts`（三个工具）+ 内置技能 `one-shot-video`。

- `media.video`：MiniMax 视频。H3 系列走 V2（`POST /v2/video_generation` 多模态 content → `GET /v2/query/video_generation/{task_id}` 直接给 URL）；Hailuo/T2V/I2V 走 V1（创建 → query 拿 `file_id` → `/v1/files/retrieve` 换下载地址）。工具内轮询到完成并下载到工作区。
- `media.music`：两家可切——MiniMax `/v1/music_generation`（`music-3.0/2.6/1.5`，`data.audio` 可能是 hex / base64 / URL，按形状解码）与 StepFun StepAudio 3 Music（`/v1/audio/music/submit` → `/v1/audio/music/query`，SUCCESS 给 base64）。`instrumental=true` 出纯器乐配乐。配乐单调的解法是**每次按片子内容单独写风格描述** + 两家互补，写进了技能。
- `media.mux`：开源剪辑引擎 ffmpeg。统一分辨率/帧率（scale+pad+sar）→ concat → 配乐循环铺满（`-stream_loop -1`、音量可调、`-shortest`）→ 可压 `subtitles` 字幕 → H.264/AAC mp4。
- 能力探测 `GET /api/media/status`：视频/音乐模型是否配了 Key、默认模型、ffmpeg 是否可用。素材是标准 mp4/mp3，可直接拖进 Kdenlive / Shotcut / DaVinci 继续剪。

## 三十八、本地作曲链路：ABC 记谱 → MIDI → WAV（media.score）

`src/kernel/score.ts` + `src/tools/score.ts`，内置技能 `music-compose`。

- **动机**：音乐模型 API 要 Key、排队、按秒计费，曲风只能「描述」；让文本模型直接写 ABC 记谱——一份规范化、可校验、可版本管理的纯文本——再把谱「录」出来，控制力强得多，而且完全离线。
- **ABC 子集解析**：头部 `X/T/M/L/Q/K/V`（`V:name program=32` 设 GM 音色），音符大小写八度、`^ _ =` 临时记号、调号（升降号表）、时值倍率与附点、和弦 `[CEG]`、休止 `z`、连音线 `-`、小节线只作分隔；多声部 = 多条 `V:`。解析失败抛 `ScoreError` 并返回可读原因。
- **MIDI 导出**：标准 SMF format 1（480 PPQ，Track 0 放速度/拍号/Track 名元事件，每声部一轨含 Program Change 与 Note On/Off，VLQ 编码）。可在任意 DAW / 剪辑软件里继续改音色重录。
- **离线合成器**：纯 JS 无依赖。按 GM 音色号分 9 类音色（钢琴/拨弦/贝斯/钟琴/长笛/铜管/风琴/主音/铺底），加法合成 + ADSR 包络，>4 声部自动叠加，Schroeder 混响（4 梳状 + 2 全通）可调，软限幅 tanh 后输出 44.1kHz/16-bit 单声道 WAV。
- **链路**：ACP/系统提示 → 文本模型输出 ABC → `media.score({ abc, out })` → `.mid` + `.wav` → 直接作为 `media.mux` 的 `music` 参数合成成片（v14 测试端到端验证）。
- 工具要求写路径过 FsGuard；空谱 / 无音符 / 越界路径都返回可读错误。

## 三十九、Computer use：截图 + 键鼠注入（参考 Freefall / Opensky）

`src/runtime/computer.ts`（驱动 + 动作语法）+ `src/tools/computer.ts`（`computer.screen` / `computer.act`）+ 内置技能 `computer-use`。

- **两个开源参考**：[freefall](https://github.com/walidboulanouar/freefall)（macOS 语音 + 屏幕 agent）与 [opensky](https://github.com/saadkamal/opensky)（三端桌面 agent）。借鉴的不是它们的语音/实时视频通道，而是桌面这一层：一行一条命令的宽松语法（`click(10, 20)`、`doubleclick`、`key`→`press`、`sleep`→`wait` 都能认）、坐标以截图像素为准并按 frame 缩放（Retina）、dry-run、以及「截图 → 动作 → 再截图」的闭环提示词。
- **不引依赖的三端驱动**：
  - Windows：PowerShell（`-EncodedCommand` 传 UTF-16LE base64 脚本）× 内嵌 C# 调 user32：`SetProcessDPIAware` + `PrimaryScreen.Bounds` 截图（`System.Drawing`），`SetCursorPos` / `mouse_event` 点拖滚，`SendInput` 发键盘事件与 `KEYEVENTF_UNICODE` 输入任意文字（含中文/emoji）。整批动作一次 PowerShell 进程执行。
  - macOS：`screencapture -x` 截图，`osascript` 的 Finder 桌面 bounds 求逻辑尺寸 → `scale = 像素宽 / 逻辑宽`，动作坐标除回逻辑点后交给 JXA（`osascript -l JavaScript`）+ CoreGraphics `CGEventCreateMouseEvent` / `CGEventCreateScrollWheelEvent` / `CGEventCreateKeyboardEvent`；文字输入用 `pbcopy` + `meta+v`（中文/换行最稳）。
  - Linux（X11）：截图按 scrot → gnome-screenshot → import → spectacle 依次尝试（Wayland 用 grim），全失败再报可读错误；键鼠走 `xdotool`（`mousemove` / `click --repeat` / `mousedown..mouseup` / `type --clearmodifiers --` / `key`），`meta` 映射为 `super`。没有 `DISPLAY` 的 headless 机器直接判不可用并给出原因。
- **整体校验**：`computer.act` 先把所有命令行解析成 `ComputerCommand` 判别联合；任意一行失败则返回第几条错在哪，**一条都不执行**（避免界面停在半截状态）。之后才交给驱动按顺序执行。
- **多模态闭环**：`ToolResult.images?: ChatImage[]` → Worker 在该轮所有 `tool` 消息之后追加一条 `user` 消息携带截图（OpenAI Chat 的 tool 消息只能带文本，所以必须另起 user 消息；Anthropic 并进紧跟 tool_result 的同一条 user 消息；Gemini 并进 user parts；Responses 用 `input_image`）。`compactMessages` 只保留最近一条带图消息，其余图片剥离，原数组不动。`computer.screen` 截图上限定为 6MB，超限只落文件不内联。截图为观察产物：工作区只读时退到系统临时目录。
- **策略与开关**：`computer.screen` 低风险（observe 也放行），`computer.act` 中风险（supervised 逐一确认、autonomous 放行、observe 拒绝）；`GUYS_COMPUTER=0` 不注册工具；`GUYS_COMPUTER_DRY_RUN=1` 只校验输出、不调用驱动；`GET /api/computer/status` 与 `Orchestrator.status().computer` 透出能力与不可用原因。
- **测试（v15）**：语法/别名/错误路径、三端键码映射、PNG IHDR 解析、环境探测（headless / X11 / Wayland / darwin / win32）、工具 dry-run 与回滚语义、Policy、Worker 多模态注入与 `compactMessages` 剥图、四个 provider 的图片序列化；以及一条真实 X11 集成测试（xev 窗口验证点击 root 坐标、左/右键、滚轮按钮 4/5 与逐个 keysym 的键盘输入），无图形会话的环境自动跳过。

## 四十、Desktop Kit：OpenSky 桌面指令层（v1.4）

目录 `src/desktop/`，入口 `DesktopRouter`，与 `src/runtime/computer.ts`（像素坐标驱动）互补：`computer.*` 给模型自由看屏发命令，Desktop Kit 负责「能本地确定的事不打扰模型」与「控件/编号/工作流/审批」。

- `phrases.ts`（67 语言短语表，由 OpenSky `phrases.json` 生成）、`commands.ts`（`local / shortcut / quickCommand / spoken / validateSteps`、应用表与别名、`LocalCommands` 15 秒滚动追问）。
- `apps.ts`：三端启动规划（macOS `open -a` / Windows `cmd start` + 固定安装路径与包 ID / Linux 程序名映射 + `xdg-open`）。
- `png.ts`：纯 JS PNG 编解码、裁剪、逐像素差异（供动作后截图对比与局部复制）。
- `controls.ts` + `control-scripts.ts`：无障碍控件表。Linux 常驻 python3 AT-SPI 助手（`python3-dbus` + `python3-xlib`，经 X11 取窗口几何），Windows PowerShell .NET UI Automation，macOS 无 AX 桥（空适配器）。统一清洗控件名、唯一匹配 `findLabel`、命中 `hit`、指认解析 `pointTarget`。
- `ocr.ts`：tesseract `--psm 11 tsv` 解析与整行唯一匹配（0–1000 归一化：`x = 500*(left+right)/width`）。
- `overlay.ts`：标注/编号浮层；Linux/macOS 常驻 python3 tkinter 置顶透明窗，Windows 一次性 WPF 透明窗，降级 NullOverlay。
- `numbers.ts`：`show / hide / click N`（中英数字词），最多 48 个、20 秒有效；列表消费后再审批，审批通过按原控件重验 `matches` 后点击。过期/无效编号直接本地返回 `No matching number.`，绝不猜。
- `workflows.ts`：`save / list / delete / run`、`{{field}}` 编译绑定、回放主机 `WorkflowReplayHost`（`map / matches / runStep`）：`wait for` 4 秒轮询、`expect` 只查一次、`click 控件名` 必须命中唯一控件、活动窗口变化中止、动作无可见变化则暂停并放弃剩余步骤。文件 `<dataDir>/desktop/workflows.json`（0600）。
- `controller.ts`：`DesktopController`——步骤执行（归一化坐标 → 截图坐标 → 驱动）、`needsReview / asksFor / mutates`、指针接管检测（tolerance 6/10/16）、动作后截图 diff 与 `unverified` 语义、录屏、剪贴板、启动应用。复用 `NativeComputerDriver`。
- `router.ts`：`DesktopRouter.handle(text)` 优先级：工作流 → 编号 → 指认标注 → 本地命令/快捷键 → 口语追问；需要审批时创建 pending（`confirm(id, allow)`）；`desktop.act` 工具通过 `runToolSteps` 走同一套审批/执行管线。审批模式 `all / clicks / never`，编号与工作流敏感步骤永远审批。
- 工具与接线：`src/tools/desktop.ts` 注册 `desktop.act`（risk medium；`supervised` 询问、`autonomous` 视 `needsReview` 询问、`observe` 拒绝）；`scripts` 在 `composeBuiltinPolicies` 中归为 `medium`，`summarizeAction` 输出「桌面动作（N 步）」。`Orchestrator` 暴露 `desktop: DesktopRouter`，`GUYS_COMPUTER` 与 `GUYS_DESKTOP` 同时开启时注册工具；HTTP `/api/desktop/{status,command,confirm}` 与 Web 输入框快速路径（命中即执行，不建任务）。配置见 `desktopConfigFromEnv`（`GUYS_DESKTOP*`、`GUYS_TESSERACT`、`GUYS_PYTHON`）。

**测试**：`test/v16.test.ts` 25 例（含真实 X11 tkinter 浮层、tesseract OCR 与真 xdotool 滚动）。

## 四十一、原生剪辑环境：时间线 + 增量 ops + 服务端 ffmpeg（v1.5）

`src/kernel/editing.ts`（数据模型 / ops / 渲染编译）+ `src/tools/edit.ts`（五个工具）。设计参照 [OpenCut](https://github.com/OpenCut-app/OpenCut) 的时间线（`Track / TimelineElement / startTime / duration / trimStart / retime.rate / text element`），目标不是做一个 GUI 剪辑器，而是**让模型用最少的 token 剪片**。

- **工程 = JSON 时间线**：`workspace/edit/<name>.json`，`{version,name,width,height,fps,tracks[],subs?}`。轨道 `V*`（画面）/`A*`（声音）/`T*`（文字），元素 `{id,kind,src,at,dur,in,speed,volume,muted,text,size,color,bg,fadeIn,fadeOut,loop}`。默认 `V1/T1/A1`，`V2+` 是叠加层。
- **增量 ops**：`add / text / trim / move / split / rm / speed / vol / fade / mute / bgm / subs / clear / size`。对象写法与数组简写等价（`["trim","c2",1.5]`），一次 ≤40 条，**先深拷贝再逐条应用**——任一条抛错整批丢弃，错误带「第几条 + 原因」。片段 id 自动 `c1…`，按 `at` 排序。
- **省 token 的三个决定**：① 时间线留在磁盘，上下文只带 `edit.open` 的摘要；② 每次只发 ops，不重发全量；③ `edit.inspect` 是纯文本一行一片段（时间码 `mm:ss.ss`），不是 JSON。
- **渲染编译**（`planRender`）：V1 按 `at` 自动插黑场 `color` → 逐段 `scale/pad/setsar/fps/settb/format` → `setpts=(PTS-STARTPTS)/speed` → `concat`；V2+ 每段 `setpts=PTS+at/TB` 后 `overlay=eof_action=pass:enable='between(t,a,b)'`；文字 `drawtext` 用 `textfile=`（避免引号/冒号/百分号转义地狱）+ `expansion=none`，字体自动找 Noto Sans CJK / 雅黑 / 苹方，`GUYS_EDIT_FONT` 可覆盖；字幕 `subtitles` 压在最上层（字号按画面高度 6%）；音频每段 `atrim/asetpts/atempo/volume/adelay` 后 `amix normalize=0` + `alimiter`，BGM 用 `-stream_loop -1` 按工程剩余时长裁。输出 H.264/AAC、`+faststart`，预览模式 640×360/ultrafast。
- **校验与错误**：素材必须过 FsGuard 且存在；`add` 必须给 `dur`；`trim` 最短 0.05s；源片段不够长时按 `ffprobe` 结果截断并给出提示；空时间线、字幕缺失、轨道类型不符都在渲染前拦下。
- **`edit.caption`**：调本地 FunASR 出 SRT 并挂到工程（`subs`），或把每句变成 `T1` 的文字片段（`textOps`）。
- **测试（v18）**：ops 语义与原子性、轨道类型/时长/文字长度校验、inspect 文本、SRT 往返、`planRender` 滤镜图断言、真 ffmpeg 渲染（时长/音轨/文件大小）、工具串跑（open→apply→inspect→render）。

## 四十二、本地 ASR：为什么是 FunASR（v1.5）

`src/voice/local-asr.ts`（引擎 + 侧车）+ `src/tools/asr.ts`（`asr.status` / `asr.transcribe`）。候选是阿里达摩院 **FunASR** 与百度 + 清华 **WeNet**，最终只接 FunASR：

- **任务形状决定选型**：剪辑字幕是批式「整段音频 → 句级字幕」。FunASR 的 `paraformer-zh + fsmn-vad`（可选 `ct-punc`）就是这条流水线（长音频切句、热词）；WeNet 的核心优势是**低延迟流式**（实时对话），批式场景用不上，还要自己补标点与 VAD。
- **CPU 友好 / 两条后端**：首选 **GGUF（llama.cpp）**——`llama-funasr-sensevoice` 静态二进制 + `sensevoice-small-q8.gguf`（243MB）+ `fsmn-vad.gguf`（1.7MB），无 Python、实测峰值内存约 267MB、5.5s 中文音频约 1.8s，支持 `--srt` 的版本直接出字幕，0.1.9 release 只出纯文本（按标点与总时长估时轴）；三个文件放在 `<dataDir>/asr/gguf/` 就自动启用。没有 GGUF 就退回 Python 侧车：`fsmn-vad` 切句（前后垫 150ms）→ 逐段 `paraformer` 识别；`ct-punc` 默认关（开则峰值 ~6GB，关 ~3GB），关时 `applyPunctuation` 按句补「。」并切长句。WeNet 要到同等中文效果，工程量大；将来做「边说边出字」再并列接入。
- **侧车进程**：脚本内容内嵌在 TS 里（`SIDECAR_SOURCE`），按内容哈希写到 `<dataDir>/asr/sidecar.py`，避免打包后找不到脚本；`python` 路径、线程数、热词、缓存目录都可配。`AutoModel.generate` 按 VAD 段逐段识别、逐段补标点，拼出 `segments`；拿不到句级时间戳时按标点切句、按时长均摊（`approximateSegments`）。GGUF 路径读 `--srt` 产物，解析失败再退回 stdout 文本。
- **离线承诺**：`provider=local` 时音频只在本机；没装 FunASR 就明确报错并给安装命令，**不静默回退云端**。云端仍是 `deepseek` / `openai`（`Asr` 类），两条路共用 `/api/voice`。
- **接线**：`Orchestrator.localAsr` 注入 `Asr`（`provider=local` 时把 buffer 落临时文件再转写）与 `edit.caption`；`asr.status` 汇总本地引擎版本/设备/线程与云端配置。

## 四十三、桌面版：Electron 壳 + 一键安装包（v1.6）

- **为什么是 Electron 而不是继续用浏览器**：用户要的是「一个应用窗口」，不是浏览器标签页。Tauri 在 Linux 上出不了 Windows 安装包、还要 Rust/MSVC 工具链；Guys 本体是纯 JS，Electron 直接复用同一份服务端 bundle，Linux 上就能交叉打出 Windows / macOS / Linux 三端桌面包与 Windows NSIS 安装程序。
- **同进程服务**：`desktop/src/main.ts` 里 `new Orchestrator()` + `serve()` 与窗口同在一个主进程；esbuild 把 `main.ts`（连同整个 `src/` 与 express/zod）打成 `desktop/dist/main.cjs`（约 2 MB，CJS），preload 单独 240 B。不需要用户装 Node，也不依赖单文件的 SEA 机制。
- **资源定位**：打包后 `web/` 与 `assets/models.catalog.enc*` 作为 `extraResources` 放在 `resources/`，主进程用 `GUYS_WEB_DIR` / `GUYS_ASSETS_DIR` 指过去（`catalog.ts` 新增 `GUYS_ASSETS_DIR`）；数据目录与 SEA 版同一套便携规则：exe 同级 `guys-data/`，不可写才退用户目录（Electron 下由 `resolveDataDir()` 决定并写进 `GUYS_DATA_DIR`）。
- **关闭语义**：窗口关闭 → `window-all-closed` → `shutdown()`：清 `runtime.json`（只删 pid 是自己的）→ `orch.stop()` + `server.close()` → `app.exit(0)`。`POST /api/shutdown`（界面左下角「退出」）和 `before-quit`（Cmd/Ctrl+Q、系统注销）都走同一个 `shutdown()`，`stopping` 幂等标记防重入。`app.on('before-quit')` 里 `preventDefault()` 后再走 `shutdown()`，保证清理一定发生。若数据目录上已有别的 Guys 实例（`pickPort().existing`），窗口直接连它，关窗口时 `POST /api/shutdown` 把它一并收掉。
- **安全边界**：`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`；preload 仅 `contextBridge.exposeInMainWorld('guysDesktop', {...})`；`setWindowOpenHandler` 与 `will-navigate` 把外链交给 `shell.openExternal`，窗口白名单只放本地工作台 URL。
- **单实例**：`app.requestSingleInstanceLock()`，第二次启动直接退出并 `restore/focus` 已有窗口。
- **Windows 一键安装（无 wine）**：electron-builder 的 `nsis` 目标在 Linux 上要调 wine 预生成卸载器，所以 `dist:win` 只让它出 `win-unpacked` + 便携 zip，再用 NSIS 官方 Linux 版 `makensis` 编译 `desktop/installer/guys.nsi`：`RequestExecutionLevel user` 按用户安装到 `%LOCALAPPDATA%\Programs\Guys`、`Page instfiles` 单页进度、`SetAutoClose` + `.onInstSuccess` 装完即启动、桌面/开始菜单快捷方式、`WriteUninstaller` 生成卸载器、注册 `HKCU\...\Uninstall\Guys`、`VIAddVersionKey` 中文版本信息。卸载删程序文件但**保留 `guys-data\`**。升级覆盖前 `taskkill /IM Guys.exe` 解除文件占用。
- **实测（Linux Xvfb）**：dev 与打包后的 `linux-unpacked/Guys`、`Guys-1.6.0-linux-x86_64.AppImage` 均起窗并加载工作台；CDP 读到 `window.guysDesktop.isDesktop === true`；点标题栏 × 与 `POST /api/shutdown` 两条路径都能让端口关闭、进程清零、`runtime.json` 删除；第二次启动不产生新实例；复用已有 SEA 服务时关窗口能把 SEA 进程收掉。Windows 安装包用 `7za l` 验证为 `NSIS-3 Unicode`、含 `Guys.exe`/`resources/app.asar`/`web`/`assets`，PE 子系统 = GUI(2)，版本资源含 ProductName=Guys / 1.6.0。


## 四十四、v1.7：会话续聊、后台任务、模型切换器、上下文窗口、应用内更新

- **会话（Conversation）**：`types.ts` 新增 `Conversation { id, title, workspace, turns[], archived, ... }`；`store.conversations` 是新增投影，事件为 `conversation.created/updated/deleted`，删除事件会把该会话的 Task、Trace、Approval、Cluster 一并从投影里清掉（永久删除）。`Orchestrator.submit` 每次都会把消息归到某个会话：带 `meta.conversationId` 就是续聊——自动带入 `conversationHistory()`（前几轮用户原话 + 结论，裁剪 8KB）并把会话绑定的工作区作为 `meta.workspace`；首轮不预设工作区，任务建好后把 `conversation.workspace` 绑到首个任务自己的工作区（兼容旧测试与旧数据）。`Router` 把这些字段写进 Task（`conversationId / history / workspace`），`workerSystemPrompt` 在有 `history` 时注入「本会话上文」段。旧数据在 `Orchestrator.start()` 里由 `ensureConversations()` 幂等补成单轮会话。
- **归档 / 删除**：`archiveConversation()` 只改 `archived/archivedAt`（数据保留，可被导出/用于后续优化）；`deleteConversation()` 先 `cancel` 活跃任务，再写 `conversation.deleted`，并删除位于 dataDir 内的会话工作区。接口：`GET /api/conversations`、`POST /api/conversations/:id/archive`、`DELETE /api/conversations/:id`。前端侧栏直接列「对话」（全部 / 进行中 / 已完成 / 已归档），悬停出现归档与删除按钮，删除有二次确认弹窗。
- **后台任务**：`runtime/background.ts` 的 `BackgroundTasks` 用 `spawn(detached)` + 日志文件管理后台进程，状态 `running/done/failed/stopped/timeout`（默认 30 分钟超时）。`shell.run` 新增 `background: true`：立即返回 `bg_xxx` 任务 id，不占用 Worker 循环；命令结束/被终止后生成「通知」，Worker 在每轮模型调用前 `drainNotices(taskId)` 并把 `<后台任务通知> + 输出末尾` 作为一条 user 消息塞进上下文（和 Claude Code 的 TaskNotification 思路一致，不靠轮询）。配套工具 `shell.list / shell.output（带 waitMs 可等待）/ shell.stop` 只允许操作本任务的后台命令；Worker 收尾时 `stopAllForTask()` 清理残留进程。
- **模型自主决定集群**：去掉前端「集群」开关与 `/api/clusters` 的表单入口（接口保留给自动化）；`Router` 的 `emit_plan` schema 新增可选 `cluster { title, roles[] }`，由规划模型自行判断是否值得并行。`agent/cluster-build.ts` 抽出 `buildClusterFromPlan()`，Router 与 `Orchestrator.formCluster()` 共用：写 `GUYS_CLUSTER.md` 分工说明、建共享工作区的成员任务 + 依赖全部成员的「汇总」任务、写 `cluster.created`。集群成员同样带 `conversationId / history`。
- **上下文窗口与进度条**：`catalog.contextWindow(model, provider)` 本来就读 models.dev 的 `limit.context`，现在真正接进预算：`Orchestrator.contextWindowFor()` 先按 provider 查、再全局查，查不到用 `DEFAULT_CONTEXT_WINDOW = 1_000_000`（`config.ts`，替换原来写死的 200K）；`submit()` 把 `budget.maxTokens` 设为该窗口，集群构建同理。`TaskUsage` 新增 `contextTokens`（最近一次请求带入的 prompt + cacheRead + cacheWrite）与 `contextWindow`；Worker 每步响应后立即 `patchTask({ usage })`，不再等任务结束才更新，因此顶栏进度条每步都会动。`fitContext()` 用 `estimateTokens` 按窗口预算压缩：先常规 `compactMessages()`，必要时缩短保留尾部，最后兜底裁剪超长单条消息；取消了原来按累计 tokens 判超预算的逻辑（累计用量 ≠ 上下文大小）。
- **模型切换器**：`/api/models` 的每个选项附带 `contextWindows`（每个模型各自的窗口上限）；`POST /api/model` 支持 `{connectionId, model}`，`activateConnection(id, model?)` 会先 `connections.update` 持久化模型再激活。前端模型弹层改为可搜索列表：按连接分组展开所有模型、显示上下文窗口/原生思考、↑↓ + Enter 即切，当前项带 ✓，底部保留「管理模型连接…」入口。
- **停止与策略**：`Policy.decide()` 去掉 autonomous 模式按 `riskScore` 累计升级的逻辑（连续普通写操作直接放行，只有 high/critical 与绝对禁止清单才拦截/询问）；`clearSession()` 保留为空操作兼容旧调用。前端输入区新增 `#btnStop`（有活跃任务时显示），点击对当前对话所有活跃轮次调用 `POST /api/tasks/:id/cancel`；`Esc` 在无弹层/无命令补全时同样触发 `stopConversation()`。
- **密钥箱多层化**：`SecretBox` 升级为多层混合加密（每次封存使用随机材料，多层不同手段首尾嵌套、逐层校验），接口与落盘格式版本随之升级；`open()` 仍兼容旧版密文与明文读取，`needsUpgrade()` 让 `ConnectionStore` 在下次保存时自动重新封存。具体算法、派生方式与密文格式只在实现里，README / POLICY / ARCHITECTURE / 连接页统一只写「本机加密存储」，测试里有一条断言防止这些细节回流到文档。
- **安装、更新与数据目录**：NSIS 增加 `Page directory` + 自定义 `DirText`（记住上次目录；静默 `/S` 更新沿用注册表 InstallDir）；桌面版数据目录改为 `app.getPath('userData')/guys-data`（`%APPDATA%\Guys\guys-data`），首次启动若新目录为空则从旧 exe 同级 `guys-data/` 复制迁移，卸载/换目录不动数据。`kernel/updater.ts` 的 `Updater` 检查 GitHub Release（或 `GUYS_UPDATE_URL` 自定义源，`parseRelease()` 两种格式都认），`pickAsset()` 按平台/架构挑选安装包，`download()` 流式落盘到 `<dataDir>/updates/` 并上报进度；Windows 下 `install()` 以 `/S` 拉起 NSIS 安装器（其 `.onInit` 结束旧进程、装完自启动），Linux AppImage 通过后台 shell 替换文件后重启，其它平台返回 `manual + file`。路由：`GET /api/update`、`POST /api/update/check|download|install`（安装成功后调用 `shutdownHandler`）；设置弹层新增「版本与更新」区（检查、进度条、下载、立即安装并重启 / 打开所在文件夹），菜单 `帮助 → 检查更新…` 调 `window.__guysCheckUpdate()`，启动后 3.5s 静默检查（12h 一次，发现新版本 toast 提示）。桌面 preload 新增 `showItemInFolder`（`ipcMain.handle('guys:show-item')`），`GUYS_VERSION` 由 `app.getVersion()` 注入，`/api/status` 带 `version` 与 `contextWindow`。
- **测试（v19）**：续聊/共享工作区/历史/归档/永久删除/旧数据迁移；后台任务立即返回、通知一次性、停止与清理、工具权限隔离；连接内切模型与 `contextWindows`；Router 模型自主开集群（分工文件、共享工作区、汇总依赖）；密钥箱多层密文随机性、错误密钥拒绝、v1 兼容与自动升级、文档不泄露加密细节；更新器版本比较、资产挑选、从本地更新源检查并下载。


## 四十五、v1.8：计划模式、权限规则、先读后写、分层压缩与生命周期钩子

这一轮把 Coding Agent 的几项核心工作方式落进了后端与前端，全部为独立实现：

- **权限规则**（`src/kernel/permissions.ts`）：规则文法是 `ToolName` 或 `ToolName(内容)`；`shell.run` 支持前缀/通配（如 `npm test *` 同时匹配 `npm test` 与 `npm test -- --watch`），`fs.*` 支持路径 glob（`**` 递归、`*` 单段）；合并用户级与项目级规则后按 `deny > ask > allow` 决策。`Policy.decide()` 在绝对拒绝清单之后、模式矩阵之前应用规则；`deriveAllowRule()` 从已批准动作推导克制的规则（命令取前 1~2 个词，文件取具体路径）。API 为 `GET/POST/DELETE /api/permissions`，审批接口支持 `remember: true`。
- **计划模式**（`plan.enter` / `plan.exit` + Worker 状态机）：`PLAN_MODE_TOOLS` 白名单在工具暴露与执行两处同时生效；`plan.exit` 走统一的人工握手（Approval.action.tool = `plan.exit`），批准后在同一任务内恢复全部工具继续执行，驳回则把修改意见作为工具结果回给模型继续修订。`/plan <目标>` 由 Orchestrator 直接建单任务并置 `planMode`。
- **向用户提问**（`ask.user`）：1~4 题、每题 2~4 选项、支持多选；同样复用人工握手，回答作为工具结果回传；前端提问卡把选项与自定义补充拼成结构化回答。
- **先读后写 + `fs.edit`**：`ToolContext.fileState` 记录每个文件的 mtime/size/是否完整读取；`fs.read` 输出行号；`fs.write` 覆盖已有文件前要求 fresh full read；`fs.edit` 要求 `oldText` 唯一匹配（或 `replaceAll`）；外部改动会使读取状态失效。
- **上下文压缩**（`src/agent/compact.ts`）：`microcompactMessages` 只折叠较早的长工具输出；阈值触发时 `compactMessagesWithModel` 用无工具调用生成七段式摘要并替换消息；会话级 `/compact` 写 `Conversation.summary / summaryThrough`，`conversationHistory` 只注入摘要与新轮次。预算仍以模型窗口为准。
- **内置命令**（`src/kernel/builtin-commands.ts` + `Orchestrator.executeBuiltin`）：`/plan` `/compact` `/context` `/init` `/memory` `/rewind` `/permissions` `/help`；命令由 `/api/tasks` 入口先识别，内置命令结果直接返回 `notice`，不创建任务（`/plan`、`/init` 除外）。
- **Hooks 生命周期**（`src/kernel/hooks.ts`）：新增 `userPromptSubmit`（退出码 2 阻止本轮，stdout 作为补充上下文）、`sessionStart`、`preCompact`、`stop`，环境变量补充 `GUYS_EVENT / GUYS_PROMPT / GUYS_SUMMARY / GUYS_RESULT / GUYS_EXTRA`。
- **系统提示与探索子代理**（`src/agent/context.ts`、`src/agent/subagent.ts`）：环境快照、多级项目指令、记忆、计划模式段落；`explore` 子代理硬只读（点名写工具也不放行），结论要求带路径/行号证据。
