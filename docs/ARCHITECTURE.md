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
- **shell 工具不是真沙箱**：只有路径白名单 + Policy，没有命名空间隔离。生产环境必须换容器。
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
