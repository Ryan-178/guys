# Guys

**一个常驻、跨平台、多任务并行的 Super Agent 工作台。**

Guys 不是「一个聊天窗口里的助手」。它是待在后台的一套系统：接收来自网页、飞书、GitHub 的消息，把它们拆成任务，派给多个执行体并行推进，遇到高风险动作才回来找你。

> 定位：对标 WorkBuddy 这类「AI 同事」，但把重心放在**自主性边界**和**可回放**上——每一件事都能查到是谁、在哪一步、因为什么被允许或被拦下。

```
你：帮我把这个仓库的 lint 错误清掉，顺便看看 CI 为什么红

Guys（Router）：收到，拆成 2 个任务并行处理。
  ├─ worker-A ├─ 清理 lint 错误        → 改 12 个文件 → 提交
  └─ worker-B └─ 定位 CI 失败原因      → 读日志 → 结论：node 版本不一致
                ↓
        只有「推送分支」这一步回来问了你要不要放行
```

---

## 30 秒跑起来

```bash
pnpm install
pnpm demo          # 不需要任何 API Key，跑通完整链路
pnpm start         # 打开 http://localhost:4310
```

接真实模型：

```bash
cp .env.example .env
# 填入 DEEPSEEK_API_KEY 或 ANTHROPIC_API_KEY
GUYS_PROVIDER=deepseek pnpm start
```

---

## 它解决什么问题

普通 Agent 的瓶颈不在模型，在**人的注意力**：

| 普通 Agent | Guys |
| --- | --- |
| 一个会话 = 一个任务 | 一个 Router 管 N 个任务，并发受控 |
| 切窗口、手动跟进 | 任务有状态机，卡住会自动重试或升级 |
| 上下文留在聊天框里 | 全部落进只追加的事件日志，可回放 |
| 危险动作靠提示词约束 | 危险动作靠 Policy 代码拦截 |
| 关掉就没了 | 重启后从日志恢复，孤儿任务自动重排 |

---

## 架构

```
                    ┌──────────── 渠道层 ────────────┐
   Web / SSE ──────▶│                                │
   GitHub webhook ─▶│  InboundEvent (threadKey)      │
   Feishu webhook ─▶│                                │
   cron / watch ───▶└───────────────┬────────────────┘
                                    ▼
                        ┌───────────────────────┐
                        │        Router         │  拆解 · 合并 · 派发 · 汇总
                        │  全局上下文 / 长期记忆  │
                        └───────────┬───────────┘
                                    ▼
        ┌──────────────┬────────────┴────────────┬──────────────┐
        ▼              ▼                         ▼              ▼
   ┌─────────┐   ┌─────────┐               ┌─────────┐   ┌─────────┐
   │Worker A │   │Worker B │      ...      │Worker C │   │Worker D │
   └────┬────┘   └────┬────┘               └────┬────┘   └────┬────┘
        │             │                         │             │
        └─────────────┴───────┬─────────────────┴─────────────┘
                              ▼
                    ┌───────────────────┐
                    │       Policy      │  allow / ask / deny
                    └─────────┬─────────┘
                              ▼
                    ┌───────────────────┐
                    │  工具层 fs/shell   │  每个任务一个隔离工作区
                    │  git / github      │
                    └─────────┬─────────┘
                              ▼
                    ┌───────────────────┐
                    │  Journal (JSONL)  │◀── Store 投影 ──▶ SSE ──▶ UI
                    └───────────────────┘
              Watchdog 在侧面盯着心跳、超时、卡死的审批
```

### 六个零件

| 模块 | 职责 | 关键设计 |
| --- | --- | --- |
| **Router** | 拆任务、派任务、汇总结论 | 能一个任务做完就不拆；同线程的重复请求合并 |
| **Worker** | 单个任务的 agent loop | 只懂自己这一件事；预算耗尽就停，不硬撑 |
| **Policy** | 决定某个动作能不能做 | 策略是代码不是提示词；有绝对拒绝清单 |
| **Journal** | 只追加事件日志 | 所有状态由日志推导，崩溃可回放 |
| **Scheduler** | cron / watch / webhook 触发 | 定时任务和「盯住某个资源」是同一等公民 |
| **Watchdog** | 心跳、超时、孤儿任务 | 重启后自动把中断的任务捞回队列 |

---

## 自主性：四档，且有一份「永远不许」清单

`GUYS_AUTONOMY` 或界面右下角切换：

| 档位 | 读 | 写 | 高危 | 不可逆 |
| --- | --- | --- | --- | --- |
| `observe` | ✅ | ❌ 拒绝 | ❌ | ❌ |
| `supervised` | ✅ | ⏸ 问你 | ⏸ 问你 | ❌ |
| `autonomous`（默认） | ✅ | ✅ | ⏸ 问你 | ❌ |
| `yolo` | ✅ | ✅ | ✅ | ❌ |

**不管哪一档都不放行的**：`rm -rf /`、`mkfs`、关机、`curl ... | sh`、`sudo`、写工作区外的路径、强推、合并 PR。

理由很简单：自主性的边界不该由「人有没有空点同意」决定，有些事本身就不该交给 Agent。

详见 [docs/POLICY.md](docs/POLICY.md)。

---

## 用法

```bash
guys serve               # 工作台 http://localhost:4310
guys chat                # 终端交互，带实时轨迹
guys run "跑一次构建"     # 跑完就退出，适合 CI
guys demo                # 零 Key 演示
guys status              # 当前状态
```

### 接 GitHub

```bash
# 让 Guys 能读写仓库
export GITHUB_TOKEN=ghp_xxx
export GITHUB_REPO=you/repo

# 方式一：webhook（推荐）
# GitHub → Settings → Webhooks → Payload URL:
#   https://your-host/api/hooks/github
# 事件选 Issues

# 方式二：轮询某标签下的 issue
# 界面上没有，代码里一行：
# orch.scheduler.add({ kind:'watch', spec:'github:issues:guys',
#                      title:'接 issue', goal:'...', priority:2, enabled:true })
```

### 接飞书

```bash
export FEISHU_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/xxx
# 事件订阅地址：https://your-host/api/hooks/feishu
```

---

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/status` | 汇总状态（任务数、worker、审批数、模型） |
| `GET` | `/api/tasks` | 任务列表，`?state=running` 可过滤 |
| `GET` | `/api/tasks/:id` | 单任务 + 完整轨迹 + 审批记录 |
| `POST` | `/api/tasks` | `{text, channel?, threadKey?}` 投递一件事 |
| `POST` | `/api/tasks/:id/cancel` | 取消 |
| `POST` | `/api/tasks/:id/retry` | 重试失败任务 |
| `POST` | `/api/approvals/:id` | `{action:'approve'\|'reject', note?}` |
| `POST` | `/api/autonomy` | `{mode:'observe'\|'supervised'\|'autonomous'\|'yolo'}` |
| `GET` | `/api/events` | SSE：`snapshot` / `change` / `token` / `message` |
| `POST` | `/api/hooks/github` | GitHub webhook |
| `POST` | `/api/hooks/feishu` | 飞书事件订阅 |

---

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `GUYS_PROVIDER` | `mock` | `mock` / `deepseek` / `anthropic` |
| `GUYS_MODEL` | 按 provider | 例如 `deepseek-chat`、`claude-sonnet-4-5` |
| `GUYS_API_KEY` | — | 通用 Key（也可用 `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY`） |
| `GUYS_BASE_URL` | 按 provider | 任何 OpenAI 兼容端点（vLLM、Ollama、网关） |
| `GUYS_AUTONOMY` | `autonomous` | 见上表 |
| `GUYS_CONCURRENCY` | `4` | 同时跑几个 worker |
| `GUYS_PORT` | `4310` | 工作台端口 |
| `GUYS_DATA_DIR` | `.guys` | 日志、工作区、记忆的落点 |
| `GITHUB_TOKEN` / `GITHUB_REPO` | — | 开启 GitHub 读写与回写 |
| `FEISHU_WEBHOOK_URL` | — | 飞书群机器人回写 |

---

## 现在到哪一步了

**已经能跑通的**（v0.1，就是你现在看到的这个仓库）：

- ✅ Router 拆解 → 多 Worker 并行 → 依赖 DAG → 汇总回写
- ✅ 事件日志 + 崩溃恢复 + 孤儿任务重排
- ✅ Policy 四档自主性 + 绝对拒绝清单 + 人工审批闸口
- ✅ cron 调度、GitHub issue 轮询、GitHub/飞书 webhook 接入
- ✅ 三种 provider（DeepSeek / Claude / 零依赖 mock）
- ✅ 工具：文件读写/搜索、shell、git 全套、GitHub PR/issue/comment
- ✅ 三栏工作台（SSE 实时轨迹、行内审批卡、执行体面板、暗色模式）
- ✅ 31 个测试覆盖四档策略、强推/越界拦截、日志回放、cron 语义、端到端审批与取消链路

**还没做的**（诚实清单，见 [docs/ROADMAP.md](docs/ROADMAP.md)）：

- ⬜ 多仓库 / git worktree 隔离（现在每个任务是独立空目录）
- ⬜ 分布式 worker（远程执行机、队列）
- ⬜ 容器级沙箱（现在靠路径白名单 + Policy，不是内核隔离）
- ⬜ 语义长期记忆（现在是手写 markdown）
- ⬜ 成本核算与预算预警
- ⬜ 多租户与 RBAC

换句话说：**骨架和刹车都装好了，肌肉还在长。**

---

## 开发

```bash
pnpm typecheck     # tsc --noEmit
pnpm test          # node:test，31 个用例
pnpm build         # tsup → dist/index.js（98 KB）
```

代码结构：

```
src/
  kernel/      journal / store / config / util      （没有业务，只有事实）
  agent/       router / worker / policy / context   （决策与执行）
  providers/   deepseek / anthropic / mock
  tools/       fs / shell / git / github
  runtime/     scheduler / watchdog / workspace
  channels/    web / cli / github / feishu
  server/      express + SSE + 静态工作台
web/           三栏工作台（无框架）
test/          31 个用例
```

设计说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## License

MIT
