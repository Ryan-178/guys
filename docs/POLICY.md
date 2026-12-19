# 自主性策略

> 一个 Agent 有多自主，不该由「模型今天心情如何」决定，而该由一条可读、可测、可审的规则决定。

Guys 把这件事做成了代码：`src/agent/policy.ts`。

---

## 一、两个维度

**动作风险（risk）** × **自主性档位（mode）** = **裁决（verdict）**

裁决只有三种：

- `allow` —— 直接做，记日志
- `ask` —— 停下来，弹审批卡，等人
- `deny` —— 不做，把原因作为工具结果喂回模型，让它换方案

---

## 二、风险分级

工具自己声明**基础风险**，Policy 再根据参数**上调**。

| 风险 | 典型动作 | 含义 |
| --- | --- | --- |
| `low` | 读文件、列目录、搜索、`git status/diff` | 只观察，无副作用 |
| `medium` | 写文件、改文件、跑命令、`git commit`、建 PR | 可逆，但要留下痕迹 |
| `high` | `git push`、`docker push` | 影响远端，别人能看见 |
| `critical` | 推 main、读密钥、写 `.env`、合并 PR | 不可逆或涉及敏感面 |

### 上调规则（节选）

| 条件 | 结果 |
| --- | --- |
| `fs.write` 的路径匹配 `.env` / `*.pem` / `*secret*` | → `critical` |
| `git.push` 的 branch 是 `main` / `master` | → `critical` |
| `shell.run` 里出现 `npm i` / `pip install` / `apt install` | → 至少 `medium` |
| `shell.run` 里出现 `git push` / `gh pr create` / `docker push` | → `high` |
| `shell.run` 里出现 `rm` / `mv` / `chmod` / `chown` | → 至少 `medium` |

---

## 三、档位矩阵

| mode | low | medium | high | critical |
| --- | --- | --- | --- | --- |
| `observe` | allow | **deny** | deny | deny |
| `supervised` | allow | **ask** | ask | ask |
| `autonomous`（默认） | allow | allow | **ask** | ask |
| `yolo` | allow | allow | allow | allow |

`observe` 的 `deny` 而非 `ask`，是刻意的：这个档位的语义是「只出方案」，如果允许人逐个批准，它就退化成了 `supervised`，失去「安全预览」的意义。

---

## 四、绝对拒绝清单

**这一节优先于上面所有矩阵。`yolo` 也拦。**

| 动作 | 理由 |
| --- | --- |
| `rm -rf /`、`~`、`$HOME` | 不可恢复 |
| `mkfs`、`dd if=`、fork 炸弹 | 破坏宿主 |
| `shutdown` / `reboot` / `halt` | 影响宿主可用性 |
| `curl ... \| sh` | 把远端脚本直接执行，不可审计 |
| 任何 `sudo` | Agent 不该持有提权 |
| 写工作区之外的路径（含 `..`、`/etc`、`~`） | 越界 |
| `git push --force` | 覆盖远端历史 |
| `github.merge`（合并 PR） | 发布动作必须人来做 |

设计意图：**「有人点同意」不是安全边界**。人会在半夜点同意，会连着点十个同意。有些动作的正确处理方式是「不做」，而不是「问一下」。

---

## 五、审批不是弹窗，是一次握手

```
Worker 想写文件
   │
   ├─ Policy: ask（supervised 模式下 medium 风险）
   │
   ├─ approval.created 落库      ← 任务转 waiting_approval
   ├─ trace: 「等待确认 / 为什么 / 要做什么」
   ├─ 前端：行内审批卡（允许 / 拒绝 / 查看任务）
   │
   ├─ 人点「允许」
   │     └─ approval.updated → Worker 的 Promise resolve(true) → 继续执行
   │
   └─ 人点「拒绝」
         └─ 不执行；把「人类拒绝了这一步，请给替代方案」作为工具结果喂回模型
```

关键点：

- **拒绝 ≠ 任务失败**。模型会收到拒绝原因，可以换方案。它经常能换成功。
- **超时 = 拒绝**。30 分钟无人处理，Watchdog 自动拒绝并留痕，任务不会永久挂起。
- **审批卡上有原文**。`action.summary` 是「写入文件：src/a.ts」这种人类可读的句子，不是 `{"path": ...}`。

### 人在工作台里做的动作，同样过这道闸

右栏的「内置终端」和「Artifacts 文件保存」不是后门：`Orchestrator.terminal()` 与
`Orchestrator.writeWorkspaceFile()` 走同一个 `gate()`。

| 场景 | 结果 |
| --- | --- |
| `autonomous` 下执行 `ls` | 直接执行，结果写轨迹（`workerId: 'human'`） |
| `supervised` 下执行 `echo hi` | 出一张审批卡，批准后才执行 |
| 任何档位下执行 `sudo ...` / 写工作区外 | 直接拒绝 |
| `observe` 下写文件 | 直接拒绝（observe 只读） |

这样人和 Agent 的动作在同一条时间线上，回放时能分清哪一步是谁做的；绝对拒绝清单对人也生效。

---

## 六、怎么调

### 全局

```bash
GUYS_AUTONOMY=supervised pnpm start
```

或界面上切（`POST /api/autonomy`）。

### 加一条规则

在 `ABSOLUTE_DENY` 里加一条：

```ts
{
  test: (a) => a.tool === 'shell.run' && /\bnc\s+-l/.test(str(a, 'command')),
  reason: '在宿主机上开监听端口',
}
```

在 `escalate()` 里加上调：

```ts
if (action.tool === 'github.pr' && /^main$/.test(str(action, 'base'))) {
  risk = max(risk, 'high');
}
```

### 写测试

策略是纯函数，测试成本极低。见 `test/policy.test.ts`，七个用例覆盖了四档 + 绝对清单 + 越界 + 升级。

---

## 七、还没解决的

- **组合风险**：单步都是 `low`，连起来可能是 `high`（读 100 个文件拼成一份导出）。现在没有跨步骤的累计判断。
- **语义越界**：`fs.write` 到 `src/` 是合法的，但如果那个文件是 `src/auth/password.ts`，人可能希望被问一下。现在只能靠文件名规则。
- **成本失控**：预算按 token 计，但一次 `shell.run` 可能跑出天价账单（云资源）。工具级预算还没有。

这三条是 ROADMAP 里 v0.4 的重点。

---

## 会话级风险累计（v0.4）

同样的动作，做第一次和做第十次不是一回事。`autonomous` 模式下：

- 每个任务维护一个风险分：`medium = 1`、`high = 2`、`critical = 3`，`low` 不计；
- 累计到 **4** 时，当前这一步升级为 `ask`，并说明「本任务累计风险分已达 4」；
- 人确认后分数归零 —— 不然后面每一步都要弹一次，反而逼人闭眼点同意；
- 任务结束（done/failed/cancelled）清理该任务的分数。

这条规则只影响 `autonomous`；`supervised` 仍然每个写操作都问，`observe` 仍然拒绝，
`yolo` 仍然除绝对拒绝清单外全放行。

## 失败归因（v0.4）

任务失败时会写一个 `failureKind`，决定下一步该做什么：

| 归因 | 典型特征 | 建议动作 |
| --- | --- | --- |
| `permission` | 401 / 403 / invalid api key | 换 Key 或补权限，不要盲目重试 |
| `budget` | 429 / 超 token 预算 / context length | 拆小任务或换长上下文模型 |
| `model` | provider 5xx / 模型返回异常 | 稍后重试或切换模型 |
| `environment` | ENOTFOUND / ECONNREFUSED / 超时 | 查网络、依赖、工作区 |
| `requirement` | 目标不清、歧义 | 回去问人，把 goal 写清楚 |
| `unknown` | 认不出 | 看轨迹原文 |

## 连接与 Key 的边界（v0.6）

- 连接页允许把 Key 存到本机 `connections.json`：**本机加密存储、0600、原子写入**，不向界面/日志回显明文。
  可用 `GUYS_SECRET` 作为本机密钥种子（不设则自动生成并存本机）；老明文 / 旧版密文在下次保存时自动重新封存。
  加密实现细节不对外披露（不写进界面与文档）。
  这防的是「文件被拷走 / 误同步」，**不防**拿到你系统账号的人——内存里仍是明文；README 与页面都写清楚了。
- 页面与 API 只回显掩码（`sk-t…7890`）。完整 Key 只在保存时上行一次，之后测试/拉模型由服务端从文件读取。
- 环境变量里的 Key 是只读来源：连接页只显示「已配置 / 未配置」，**不会把环境变量复制进文件**。
- 没有 Key 的连接不会被静默降级成 mock：模型列表标不可用，激活直接拒绝。
- 删除连接 = 删本机文件里的那把 Key；平台上的 Key 不受影响，也不会被工作台代删。
- 连接页的「测试模型」与「拉模型」会对用户填写的 Base URL 真发请求。错误回显前会清洗
  `sk-*` / `AIza*` / `Bearer *` / `api_key=*`，页面不展示完整 Key；验证状态只存在本机。
  这只应由本机用户操作；工作台默认只听回环并强制令牌，把地址改成 `0.0.0.0` 必须显式给
  `GUYS_AUTH_TOKEN`，否则拒绝启动；能用 https 就配 `GUYS_TLS_CERT/KEY`。

## 分布式、沙箱与导出的边界（v0.7）

- **节点注册只认请求头**：`Authorization: Bearer <GUYS_NODE_TOKEN>`，用 `timingSafeEqual` 比较；
  body 里的 `token` 仅为旧客户端保留，不构成第二套凭据。没有配置令牌时节点功能整体关闭。
- **节点只能写自己的租约**：事件、结果、审批都校验 `nodeId + leaseId`；轨迹补丁只放行运行态字段，
  `done/failed` 只认结果接口，节点不能靠一条 update 把任务改成完成。
- **租约是 90 秒的临时授权**：心跳续租、过期回收、旧节点收到 `cancel`。节点离线不会永久占住任务。
- **沙箱先减能力，再谈配额**：Docker 去掉全部 capability、禁止提权、限制文件描述符、取消即删容器；
  **没有 docker 时改用 Linux 命名空间**（user/mount/pid/net + chroot 到 tmpfs 新根），
  宿主家目录不可达、根只读、默认断网、内存走 `RLIMIT_AS`。只有内核连用户命名空间都不给时，
  才会落到 `process` 兜底 —— 那一档没有文件系统与内存硬隔离，界面与日志都会写明。
  显式要 docker 而机器没有 docker 时**拒绝执行**，不静默降级成弱隔离。
- **网页抓取把校验过的 IP 钉给连接层**：每一跳重新解析、逐条拒绝私网/回环/链路本地/IPv4-mapped IPv6，
  然后把通过校验的那个地址写进 socket 的 host，`Host` 与 TLS `servername` 仍用域名，响应体最多 2MB。
  DNS 重绑定窗口因此被消除，而不是「降低风险」。

## 仓库、版本与并发的边界（v0.8）

- **任务不能指定任意仓库路径**：仓库必须先经 `POST /api/repos` 登记，任务只带 id。
  登记表是安全边界，不是便利功能。
- **worktree 不改主线**：任务在 `guys/<taskId>` 分支上干活，主线 HEAD 不动；
  合并、push、开 PR 都是人来做，工作台不代替人做决定。
- **副本模式会明说**：仓库不是 git（或 worktree 失败）时复制一份工作副本，
  `.guys-mount.json` 与任务备注都写「改动不会回到原仓库」，不让用户误以为改了源仓库。
- **回滚不是重置分支**：每次回滚都生成一条新提交，旧状态仍在历史里；本地的快照仓库只防「模型这一轮改坏了」，防不了磁盘故障；
  要长期留存请自己 push 到远端。
- **冲突不静默覆盖**：集群成员并发写同一文件时，主文件保留同伴版本，本次版本另存
  `.guys/conflicts/`，并在任务备注与 `workspace.conflict` 事件里点名。宁可让用户看到冲突，
  也不替用户选一个「赢家」。
- **一个租约一个进程**：节点上的任务跑在独立子进程里（带独立堆上限），一个任务崩了不影响其它任务；
  `GUYS_NODE_ISOLATE=0` 可退回进程内模式，但那条路没有这层故障隔离。
- **数据集导出前脱敏**：常见 Key/Token/密码形态替换为占位符，用户主目录收成 `~`，文本与工具参数截断；
  导出仍是本地文件，默认关闭，未同意直接 400。
- **语音与提示词不会绕过模型边界**：转写文本先清洗再交给模型整理；整理结果跑偏时回退原文/本地规则，
  不把模型改写当成事实。

## 目录、多租户与审计的边界（v1.0）

- **目录加密 ≠ 保密**。`assets/models.catalog.enc` 的口令固定写在代码里，目的是防误改、防误提交、保证换机器后内容一致；拿到仓库的人当然能解开。要保密就别把目录当秘密，它是公开数据（models.dev）的快照。
- **同进程多租户是软隔离**。租户隔离的是「权限与归属」：各自的令牌、任务列表、审计记录。工作区、向量记忆、沙箱仍是进程级共享资源，同一个 workspace 目录不会被两个租户分开。要互不可见只有一种做法：`GUYS_TENANT=<id>` + 独立 `GUYS_DATA_DIR`，一租户一进程（compose 里有现成写法）。
- **审计只记事实**。导出的是 journal 里已经发生的事件，不做补写、不做概括。被 `preToolUse` 挡下的工具调用以「拒绝」记录在案，不是消失在日志里。
- **指标不猜**。`/metrics` 只从当前进程状态与任务记录计算，不引入外部时序库；p95 只统计已结束的任务，跑着的任务不算进耗时，避免把「正在干」误读成「超时」。
- **容器内没有硬隔离**。镜像里的 `GUYS_SANDBOX` 默认 `process`：容器里通常不允许再 `unshare`。`/metrics` 的 `guys_sandbox_hard_isolation` 会如实给 0。要硬隔离就在宿主机跑。


## v1.7 补充

- **自主写操作不因「连续次数」升级审批**：autonomous 模式下工作区内的普通读写（low/medium）直接放行；只有 high/critical 风险动作（如改敏感文件、推送、写系统路径）与绝对禁止清单才会询问/拦截。用户可随时用界面「停止」按钮或 Esc 中断当前对话的全部活跃任务。
- **会话数据**：对话可「归档」（保留数据，用于后续优化/导出）或「永久删除」（会话、任务、轨迹、审批与独占工作区一并删除，不可恢复）；追问沿用同一工作区并携带前几轮上文。
- **后台任务**：`shell.run(background:true)` 与 `shell.output/list/stop` 走同一套策略判定；后台进程默认 30 分钟超时，任务结束时统一清理；输出落本地日志文件，不进网络。
- **应用内更新**：只从配置的更新源（默认本仓库 GitHub Releases，可用 `GUYS_UPDATE_URL` 覆盖）获取版本信息与安装包；下载文件放在数据目录 `updates/`，Windows 以静默方式运行官方 NSIS 安装器，其它平台给出文件位置由用户手动安装。


## v1.8 补充：权限规则与计划模式

- **权限规则**：`allow / ask / deny` 三种行为，规则形如 `shell.run(npm test *)` 或 `fs.write(src/**)`。优先级固定为 `deny > ask > allow`；`allow` 只免去审批，不能突破 observe 档位的只读边界，也不能绕开绝对拒绝清单。审批卡勾选「记住此类操作」时只写入用户级规则，且从具体动作推导克制前缀；用户随时可用 `/permissions` 查看或删除。
- **计划模式**：`/plan` 或 `plan.enter` 进入后处于只读探索态，只暴露只读工具与 `plan.exit` / `ask.user`；提交计划本身不落盘，必须经人工批准（`plan.exit` 审批卡）才切回正常执行；驳回会保留计划模式并把意见交还模型。
- **先读后写**：已存在文件必须先 `fs.read` 才能写或编辑；片段读取不能整文件覆盖；读后文件被外部改动必须重读。`fs.edit` 只做唯一匹配替换，多处匹配要求 `replaceAll`。
- **先规划后压缩**：上下文接近窗口阈值时，先折叠旧长工具输出，再由模型生成摘要；摘要调用不带工具、单独记账；`/compact` 是同一机制的会话级手动入口。
