# Guys

**一个常驻、跨平台、多任务并行的 Super Agent 工作台。**（v1.8）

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

## 界面

配色是暖奶油底 + 陶土橙（`#faf9f5` / `#d97757`），没有第二种强调色；深色模式是同一套 token 的另一组值，不是另写一份 CSS。

结构上只有三块：左侧对话列表（全部 / 进行中 / 已完成 / 已归档 + 悬停可归档或永久删除）、中间对话流（同一对话可连续追问，步骤行 / 工具卡 / 结论各出现一次）、底部输入区（附件、语音、优化、思考、Research；模型名就放在发送键旁，点一下即可搜索并切换所有连接下的模型）。右侧详情面板默认收起，`⌘\` 打开。

> 截图没进仓库：这里的二进制文件在 diff 里只是乱码，改一次配色多几百 KB 无从对比，所以 `docs/shots/` 被忽略，图随 Release 说明分发。

## 30 秒跑起来

```bash
pnpm install
pnpm demo          # 不需要任何 API Key，跑通完整链路
pnpm start         # 打开 http://localhost:4310
```

接真实模型（六家后端 + 连接页，任选其一）：

```bash
cp .env.example .env
# DeepSeek / Claude / OpenAI(Responses) / Gemini / Grok 都行，填对应的 Key 即可
GUYS_PROVIDER=deepseek pnpm start
# 或者：GUYS_PROVIDER=openai / gemini / grok / anthropic
```

## 单文件可执行（Windows / macOS / Linux，双击即用）

不想装 Node、不想开终端，就用打好的单文件。一套代码出六个目标：

| 平台 | 文件 | 用法 |
| --- | --- | --- |
| Windows x64 | `Guys.exe` | 双击（无黑窗，GUI 子系统）；默认在浏览器打开工作台，`Guys.exe stop` 或界面「退出」关闭。想要原生应用窗口请用上面的桌面版安装包 |
| Windows ARM64 | `Guys-windows-arm64.exe` | 同上（骁龙 X / Surface Pro X 之类） |
| macOS Apple Silicon | `Guys-macos-arm64` | 先 `chmod +x`，再双击或在终端里 `./Guys-macos-arm64` |
| macOS Intel | `Guys-macos-x64` | 同上 |
| Linux x64 | `Guys-linux-x64` | `chmod +x Guys-linux-x64 && ./Guys-linux-x64` |
| Linux ARM64 | `Guys-linux-arm64` | 同上（树莓派 4/5、ARM 云主机） |

1. 解压 `guys-<platform>-<arch>.zip`（macOS / Linux 必须用 zip，直接传二进制会丢可执行位），放到你想放的位置；
2. 运行 —— 会自动启动服务并打开浏览器；
3. 数据落在 **可执行文件同目录的 `guys-data/`**（任务、日志、记忆、令牌都在里面，整目录备份即可）；
4. 想接真实模型：在旁边放一个 `.env`，写 `GUYS_PROVIDER=deepseek` 与 `DEEPSEEK_API_KEY=...`，重启生效。不带 `.env` 时用 mock 模型，能把界面和链路先跑通。

自己构建（任何平台都能出全部六个，不需要 Rust / MSVC / NSIS）：

```bash
pnpm build:exe            # 只出当前平台（Linux → release/Guys-linux-x64）
pnpm build:exe:all        # 六个目标全出，约 40 分钟（含下载官方 node 底座）
pnpm build:exe win32-arm64
```

说明（不粉饰）：

- 用的是 Node SEA：把整个服务 + 前端页面 + 预置模型目录（models.dev 快照）嵌进一份官方 node 二进制，**运行时不需要 Node**；同一份 CJS bundle 与 blob 复用到六个目标；
- Windows 目标未做 Authenticode 签名，首次运行 SmartScreen 会提示「未知发布者」，点「更多信息 → 仍要运行」；macOS 目标做的是 **ad-hoc 签名**（注入 blob 会破坏原签名，arm64 内核会直接拒绝执行，所以必须重签），首次打开仍需右键「打开」或 `xattr -d com.apple.quarantine`，**换机器分发想做无提示需要 Apple Developer 证书 + 公证**；
- 沙箱按能力自动降级：Linux 有 `unshare` → Linux 命名空间硬隔离；有 docker → 容器；Windows / macOS 没有等价内核原语 → `process` 模式（限时 + 独立工作区 + 环境变量白名单），要硬隔离请把这些任务派到 Linux 节点；
- 语音转写要 `ffmpeg` 在 PATH 里；没有就退浏览器自带识别，功能不假死；
- Windows exe 带自己的图标与版本信息（文件属性显示「Guys 工作台 / 1.0.0.0」），不是 Node 默认图标；
- 可执行文件放在只读位置（如 `C:\Program Files`、`/usr/local/bin`）时，数据目录自动退到用户数据目录（Windows `%LOCALAPPDATA%\Guys`、Linux `~/.local/share/Guys`、macOS `~/Library/Application Support/Guys`），不会启动即崩；
- 端口默认 4310：**上一次的 Guys 还开着**时，再点一次不会报错，会把浏览器直接指到已在运行的那个实例；若 4310 被别的程序占用，则自动顺延到 4311（日志里会写明）；想固定端口就在 `.env` 里写 `GUYS_PORT`。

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


## v1.7：反馈全量落地 —— 顺手切换、后台任务、可续聊的对话、上下文窗口、应用内更新

这一版把上一轮反馈里最硌手的几处一次性改掉，原则是「对齐成熟产品的做法，而不是加补丁」：

| 问题 | v1.7 的做法 |
| --- | --- |
| 切模型只能去连接页 | 发送键旁的模型名就是**模型切换器**（对齐 Claude Code 的 `/model`）：可搜索、↑↓ + Enter，按连接分组列出每条连接下的**所有模型**（不只是连接默认模型），选中即在同一条连接里切换并持久化；每行顺带显示上下文窗口与是否原生思考 |
| 命令一定等到跑完才继续 | `shell.run` 新增 `background: true`：**立即返回后台任务 id，不阻塞执行体**；耗时/长跑命令自动推荐放后台。完成时把结果作为通知塞进下一轮上下文（不用轮询），也可随时用 `shell.output`（可带 `waitMs` 等待）、`shell.list`、`shell.stop` 查看或终止；任务收尾会清理残留后台进程 |
| 发一条指令对话就结束 | 引入**会话（Conversation）**：同一对话里可以一直追问，后续轮次共享**同一个工作区**并带上之前每轮的原话与结论（Router 规划与执行体都能看到上文）；旧数据启动时自动迁移成单轮会话 |
| 没有归档 / 删除对话 | 侧栏每个对话悬停出现两个操作：**归档对话**（保留数据，可在「已归档」筛选里查看/取消归档，适合留着做后续优化样本）与**删除对话**（二次确认后永久删除会话、所有轮次、工具记录、审批与独占工作区，不可恢复） |
| 集群要用户手动开 | 去掉输入框的「集群」开关；**是否用集群由模型自己判断**：Router 规划时可以在 `emit_plan` 里给出 `cluster` 分工（2~4 个角色 + 汇总），直接落成共享工作区的并行任务 + 汇总者 |
| 上下文只有 200K / 进度条不动 | 任务上下文窗口改为查 **models.dev 目录**（`limit.context`），目录里没有时按 **1M** 兜底；Worker 每次模型调用后把「最近一次请求带进上下文的大小」实时写回任务，顶栏进度条每步都会动（`上下文已用 / 模型窗口`）；超长时按窗口预算自动裁剪中间上下文 |
| 「Projects / 全部 / 网页」看不懂 | 删掉按来源派生的伪项目分组；侧栏就是对话列表，「网页」式来源名不再出现 |
| 连续写操作累计风险分就弹审批 | 去掉 autonomous 模式下的累计风险升级（连续编辑不再被打断）；只有真正高危/敏感路径与绝对禁止清单才会拦截或询问 |
| 一旦开始就停不下来 | 输入区新增**停止**按钮（对话里有任务在跑时才出现），Esc 也可中断当前对话的全部活跃任务（含集群成员），点击即走 `/api/tasks/:id/cancel` |
| 加密方式写得到处都是 | API Key 加密升级为**多层混合加密**（只写在实现里，不再出现在界面/文档；文档与连接页只写「本机加密存储」），兼容读取旧密文并在保存时自动重封，每次密文都不同 |
| 安装包只能装一次、不能选目录、没法更新 | NSIS 安装包新增**安装目录选择页**（默认 `%LOCALAPPDATA%\Programs\Guys`，记住上次选择，静默升级沿用同一目录）；用户数据迁到 `%APPDATA%\Guys\guys-data`（老数据自动迁移），升级/换目录不再碰数据；新增**应用内更新**：`设置 → 版本与更新` 或菜单 `帮助 → 检查更新…`，检查 GitHub Release、下载（带进度）、Windows 静默覆盖安装并重启（Linux AppImage 可替换重启，其余平台给出下载文件位置并提供「打开所在文件夹」） |

关于「对照 Claude Code 源码学」：按公开可观察的交互（模型选择器、后台任务、Esc 中断、对话续聊）来做，不搬运泄露的专有源码。

---

## v1.8：向成熟 Coding Agent 对齐核心工作方式

这一版对照公开可观察的交互与架构思想，独立实现了几项真正影响日常使用的核心能力（不搬运任何泄露的专有源码）：

| 能力 | v1.8 的做法 |
| --- | --- |
| 先想清楚再动手 | **计划模式**：`/plan <目标>` 或让模型调用 `plan.enter` 进入只读探索阶段——此时只暴露只读工具，任何写操作都会被拒绝；方案明确后由 `plan.exit` 提交实施计划，工作台弹出**计划审批卡**（Markdown 计划 + 修改意见 + 批准并执行 / 驳回计划），批准后才恢复完整工具集并开始落盘，驳回意见会回给模型改计划 |
| 需要用户做选择 | 新增 `ask.user` 工具：模型用 1~4 道单选/多选题向用户澄清，界面渲染为**提问卡**（选项按钮 + 你自己补充输入 + 跳过），回答会作为工具结果回给模型 |
| 不想每次点同意 | **权限规则系统**：用户级 `settings.json` 与项目级 `.guys/settings.json` 支持 `allow / ask / deny` 规则（如 `shell.run(npm test *)`、`fs.edit(src/**)`），优先级 `deny > ask > allow`；审批卡上的「记住此类操作」会自动推导一条克制的 allow 规则，`/permissions` 可增删查看；observe 模式的只读边界不可被 allow 规则突破 |
| 模型老是整文件覆盖 | **先读后写 + 精确编辑**：`fs.read` 输出带行号的全文并记录读取状态；写入已存在文件前必须先读，读片段不许直接整文件覆盖，外部改过要重读；优先用 `fs.edit` 做唯一匹配的局部替换（多处匹配需 `replaceAll`） |
| 上下文一长就退化 | **分层上下文压缩**：先对较早的长工具输出做轻量折叠（microcompact），接近模型窗口 78% 时调用模型生成结构化摘要（目标 / 决策 / 文件改动 / 验证 / 下一步），保留 system 提示并替换旧消息；`/compact` 可手动生成**会话滚动摘要**，之后只注入摘要 + 新对话，`/context` 查看窗口、轮次与摘要状态 |
| 常用操作藏在菜单里 | 新增内置斜杠命令：`/plan` `/compact` `/context` `/init` `/memory` `/rewind` `/permissions` `/help`，输入 `/` 的命令面板里直接补全；`/rewind N` 可把工作区快照与对话一起回退到第 N 轮（0 = 开始前） |
| 钩子只能前后置 | Hooks 扩展为 `preToolUse / postToolUse / userPromptSubmit / preCompact / stop / sessionStart`：用户提交提示词时可阻止或追加上下文，压缩前可附加保留要求，任务结束时可做收尾观测 |
| 调研也要守只读 | 子代理新增 `explore` 类型：硬性只读、不执行命令，结论要求带文件路径与行号证据；计划模式下的子代理同样只读 |
| 模型对工作区没概念 | 重写系统提示：环境快照（工作目录 / 平台 / 日期 / git 分支与改动）、多级项目指令（`GUYS.md` / `AGENTS.md` / `CLAUDE.md`）、长期记忆注入，并明确先读后写、最小改动、先验证、批量只读、后台任务不干等、仅明确要求才提交推送等原则 |

测试：新增 `test/v20.test.ts` 15 组用例覆盖以上全部机制，全量 **265/265** 通过；桌面端类型检查与打包、GUI 实测（命令面板、`/help`、`/context`、`/compact`、`/plan` 计划审批卡批准执行）同步通过。

---

## v1.6：桌面版（原生窗口）+ 一键安装包

v1.5 之前 Guys 的外壳是「单文件 exe → 启动服务 → 打开浏览器标签页」。v1.6 多了一种**正式桌面形态**：基于 Electron 45 的 Guys 桌面应用 —— 一个原生应用窗口，没有地址栏、没有标签页、没有黑窗，窗口里就是工作台；Guys 的 HTTP 服务跑在同一个主进程里，关掉窗口就停服务退出。

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| **Windows x64（推荐）** | `Guys-Setup-1.8.0-x64.exe` | **一键安装程序**：双击 → 选择安装目录（默认 `%LOCALAPPDATA%\Programs\Guys`，不需要管理员权限）→ 进度条 → 装完自动打开 Guys 窗口；自动建桌面与开始菜单快捷方式；「设置 → 应用和功能」里有卸载项 |
| Windows x64（便携） | `Guys-1.8.0-win-x64.zip` | 解压即用，不写注册表、不建快捷方式 |
| Linux x64 | `Guys-1.8.0-linux-x86_64.AppImage` | `chmod +x` 后双击即开 |
| Linux x64（tar 包） | `Guys-1.8.0-linux-x64.tar.gz` | 解压后运行 `Guys` |
| macOS Apple Silicon | `Guys-1.8.0-mac-arm64.zip` | 解压得到 `Guys.app`；未签名，首次右键 → 打开（或 `xattr -dr com.apple.quarantine Guys.app`） |
| macOS Intel | `Guys-1.8.0-mac-x64.zip` | 同上 |

**怎么关 Guys（桌面版）**：

1. 点窗口右上角的 **×** —— 最后一个窗口关闭 = 停服务、删 `runtime.json`、进程退出，不留后台孤儿；
2. 菜单 **文件 → 退出 Guys**（快捷键 `Ctrl+Q`，macOS `Cmd+Q`）；
3. 界面左下角 **退出** 按钮（走 `POST /api/shutdown`，和上面走同一条关闭路径）；
4. 想再打开：桌面快捷方式 / 开始菜单。**再次双击不会启动第二个实例**，只会把已有窗口叫到前台。

**数据目录**：安装版存在用户目录（Windows 为 `%APPDATA%\Guys\guys-data`），不在安装目录里 —— 换安装目录、覆盖升级、卸载都不会动它。连接（API Key 本机加密存储，不回显明文）、会话历史、记忆、技能都在里面；老版本放在 exe 同级 `guys-data/` 的数据会在首次启动时自动迁移。单文件版仍沿用 exe 同级 `guys-data/` 的便携约定。卸载程序**不删用户数据**。

**窗口壳做了什么**（`desktop/src/main.ts`）：

- 主进程内直接 `new Orchestrator()` + `serve()`，页面走 `http://127.0.0.1:<端口>/` 回环加载，不依赖外部浏览器、不依赖用户装 Node；
- 沙箱：`sandbox: true` + `contextIsolation: true`、`nodeIntegration: false`；preload 只通过 `contextBridge` 暴露只读的 `window.guysDesktop = { isDesktop, platform, electron, showItemInFolder }`；
- 外链（`target=_blank` 或跳转）交给系统默认浏览器，窗口本身白名单只允许停在本地工作台；
- 最小菜单：重新加载、在浏览器中打开、打开数据目录、退出、编辑（复制/粘贴）、缩放/全屏/开发者工具（F12）、帮助（检查更新… / 关于 / 日志）；
- 单实例锁（`requestSingleInstanceLock`）；渲染进程崩溃弹框「重新加载 / 退出」；
- 如果这个数据目录上已经有一个 Guys 在跑（比如旧的 `Guys.exe serve` 还开着），窗口直接连它，**关窗口时也会把它一并收掉**：对使用者来说始终是「关窗口 = Guys 关了」。

**自己构建**（Linux 上也能出 Windows 安装包，全程不需要 wine）：

```bash
cd desktop && npm install        # electron / electron-builder / esbuild（只装这一次）
npm run dist:win                 # → out/Guys-Setup-<ver>-x64.exe + out/Guys-<ver>-win-x64.zip
npm run dist:linux               # → out/Guys-<ver>-linux-x86_64.AppImage + tar.gz
npm run dist:mac                 # → out/Guys-<ver>-mac-x64.zip + mac-arm64.zip（未签名）
```

`dist:win` 走 `desktop/scripts/make-installer.mjs`：electron-builder 只出 `win-unpacked` 与便携 zip，再用 NSIS 官方 Linux 版 `makensis` 编译 `desktop/installer/guys.nsi`（自选目录、进度页、快捷方式、卸载项、版本信息、中文界面、静默 `/S` 升级）。**不传 electron-builder 的 nsis 目标**——那个目标在 Linux 上会调 wine 预生成卸载器；自写脚本让卸载器在安装时由 `WriteUninstaller` 生成，不碰 wine。

说明（不粉饰）：桌面版与安装包**没有代码签名**，Windows SmartScreen 首次会提示「未知发布者」，点「更多信息 → 仍要运行」；包体较大（Electron 内嵌 Chromium，安装包 111 MB，装完约 360 MB）；macOS 包是 ad-hoc 未签名，需要右键打开。

---

## v1.5：原生剪辑环境（OpenCut 式时间线）+ 本地 FunASR + 交付修复

### 剪辑：模型不再背 ffmpeg

参考开源剪辑软件 [OpenCut](https://github.com/OpenCut-app/OpenCut)（对标剪映的 MIT 项目）的时间线模型——`Track / TimelineElement`、`startTime / duration / trimStart / retime.rate`、文本元素——给 Guys 加了一层**面向模型的原生剪辑环境**（`src/kernel/editing.ts` + `src/tools/edit.ts`）：

- **工程是磁盘上的时间线 JSON**（`workspace/edit/<名字>.json`），不是一串 ffmpeg 命令。轨道三类：`V*` 画面、`A*` 声音、`T*` 文字；默认 `V1 / T1 / A1`，按需加 `V2` 叠加层。
- **模型只发增量 ops**：`["add","V1","a.mp4",0,0.5,3]`、`["trim","c2",1.5]`、`["split","c1",4.2]`、`["text","标题",0,2]`、`["bgm","music.mp3",0.4]`、`["subs","s.srt"]`。一条几个 token；一次最多 40 条，**原子生效**，任一条失败整批不落盘。
- **`edit.inspect` 回紧凑文本**（每片段一行：id、素材、起止、入点、变速、音量），模型改下一刀前看它，不用把整个工程塞回上下文。
- **`edit.render` 服务端编译 ffmpeg**：主画面按 `at` 自动补黑场 → `concat`；`V2+` 用 `overlay` + `enable='between(t,…)'`；文字用 `drawtext`（`textfile` 躲开转义、`expansion=none` 保留 `%`）；字幕压 `subtitles`；音频按片段 `atrim / atempo / volume / adelay` 后 `amix`，BGM 自动 `-stream_loop -1` 铺满。模型永远不碰滤镜语法。
- **省 token 的关键**不在提示词，而在「不重发全量时间线、不生成滤镜图、不读 stderr 猜错」：一次改一刀 ≈ 十几个 token，渲染失败会指出具体片段（源太短、文件缺失、字幕不存在）。
- **`edit.caption`**：本地转写出 SRT 并挂到工程（或把每句变成 `T1` 文字片段），再接 `edit.render` 就是带字幕成片。

### 本地 ASR：选 FunASR，不选 WeNet

两个候选都看了：阿里达摩院 **FunASR**（中文向、CPU 优化、Python/C 双接口）与百度 + 清华 **WeNet**（工业级端到端、低延迟流式）。**选 FunASR**，理由是任务形状：

- 剪辑要的是「整段音频 → 句级字幕」。FunASR 的 `paraformer-zh + fsmn-vad`（可选 `ct-punc`）正好是这条流水线，长音频切句、热词（人名/术语）都是现成的；WeNet 的强项是**实时对话转写**，在「先有文件再出字幕」里用不上，还得自己接标点模型。
- 真要低内存，FunASR 官方现在有 **GGUF / llama.cpp 运行时**：`sensevoice-small-q8.gguf` 243MB + `fsmn-vad.gguf` 1.7MB，静态二进制、无 Python、CPU 约 20× 实时；启动即用，实测峰值内存约 267MB。这才是「Nano 小模型、500MB 以下」的那条路。WeNet 要达到同等中文效果，工程量大得多。
- 所以：**批式字幕用 FunASR**（`src/voice/local-asr.ts`）；哪天要做「边说边出字」，再把 WeNet 作为流式引擎接进来，而不是现在两个都塞。

实现要点：优先找 `<dataDir>/asr/gguf/llama-funasr-sensevoice` + `sensevoice-small-q8.gguf` + `fsmn-vad.gguf`，有就直接走 GGUF（`-m model --vad vad -a wav`；二进制支持 `--srt` 就解析 SRT，0.1.9 release 只出纯文本就按标点估时轴）；没有就退回 Python 侧车（`<dataDir>/asr/sidecar.py`，内容内嵌、自动更新）：`ffmpeg` 抽 16k 单声道 WAV → `fsmn-vad` 切句（前后各垫 150ms，避免尾字被咬掉）→ 逐段 `paraformer` 识别 → 可选 `ct-punc` 加标点，输出句级 `segments` + SRT；**音频不出本机**。

内存实测（5.5s 中文样例，含模型加载）：Python + `ct-punc` 峰值 **5.9GB**，不带 `ct-punc` **3.0GB**（所以 `GUYS_ASR_PUNC` 默认空，没有标点时按句补「。」并在过长句切一刀）；GGUF 实测峰值内存约 267MB（SenseVoice q8 + VAD，5.5s 中文音频 1.8s 识别）。没装 FunASR 时 `asr.status` 会明说缺什么、怎么装（`pip install -U "funasr==1.2.6" modelscope torch torchaudio`，torch 必须 2.4.x），不会悄悄把音频传云端。要云端就把 `GUYS_ASR_PROVIDER` 设回 `deepseek` / `openai`。

### 交付修复（同一批）

- **连接页能滚了**：`html,body{height:100%}` + `overflow:hidden` 原本把四个子页面裁死；`connections / settings / skills / usage` 四页改为 `height:auto; overflow-y:auto`。
- **API Key 本机加密存储**：`SecretBox` 多层加密后落盘，界面与日志不回显明文；老明文 / 旧版密文在下次保存时自动重新封存。**边界**：防的是文件被拷走 / 误同步，防不了拿到你系统账号的人。具体加密方式不对外披露；可用 `GUYS_SECRET` 作为本机密钥种子。
- **本地假模型下架**：`/api/models` 不再返回 `mock`，连接页删掉「本地假模型」入口，顶栏未连接时显示「未连接模型 · 去连接页接入」；mock 只保留给测试与子 Agent 兜底，不再出现在用户可选列表里。
- **双击不再弹黑窗**：构建时把 Windows PE 可选头的 Subsystem 从 `3`（Console）改成 `2`（GUI），并把 stdout/stderr 兜底到 `<dataDir>/guys.log`，避免无控制台时首行日志 `EBADF` 崩进程。
- **怎么关 Guys**（三种，任选）：
  1. 界面左下角「退出」按钮 → `POST /api/shutdown` → 显示收尾画面后进程退出；
  2. 命令行 `Guys.exe stop`（macOS/Linux：`./guys stop`）→ 读 `<dataDir>/runtime.json` 的 pid/port，先请求优雅退出，失败再 `kill`；
  3. 任务管理器结束进程（最后手段）。
  启动后会写 `<dataDir>/runtime.json`（pid / port / url），退出时删除；崩溃残留也能被 `stop` 识别并清理。

想走 GGUF（低内存、免 Python）：从 FunASR 的 `runtime-llamacpp-v0.1.9` release 下对应平台的静态包（Windows 是 `funasr-llamacpp-windows-x64.zip`），把 `llama-funasr-sensevoice.exe` 和 `sensevoice-small-q8.gguf`（243MB）、`fsmn-vad.gguf`（1.7MB）一起放进数据目录的 `asr/gguf/`：单文件 exe 是 `guys-data/asr/gguf/`（exe 旁边），源码运行是 `.guys/asr/gguf/`；`asr.status` 看到 `engine=gguf` 就是用它了。也可以 `GUYS_ASR_GGUF_BIN` / `GUYS_ASR_GGUF_MODEL` / `GUYS_ASR_GGUF_VAD` 指到别处。

**测试**：`test/v18.test.ts` 20 例（时间线 ops/原子性/校验、inspect 紧凑视图、SRT 往返、FunASR 兜底切句与侧车语法、自动标点、GGUF 运行时接线、ASR 工具、策略、`planRender` 滤镜图、真 ffmpeg 渲染出片含音轨、工具串跑）；全量 **241 例通过**。

## v1.4：OpenSky 桌面指令层完整搬进 Guys（Desktop Kit）

把开源桌面 agent [opensky](https://github.com/saadkamal/opensky)（Electron，`saadkamal/opensky`）的**本地指令层、控件/编号/标注/工作流/审批管线**整体移植进 Guys（MIT），落在新目录 `src/desktop/`，不引任何 npm 依赖，三端（Linux / Windows / macOS）可用：

- **67 语言本地即时命令**：`scroll down 600`、`open calculator`、`open my pictures folder`、`new tab`、`find on page`、`type 你好`、`label 看这里`、`screenshot`、`record 5`、`click`、`right click`、`double click`；口语前缀（`can you please …`）自动剥离，短语表由 OpenSky `phrases.json` 生成。**「再滚动一点」**：上一次本地滚动成功且 15 秒内同向时，`a little more / 再滚动一点` 直接再滚 200；永远不从模型上一步动作里推断方向或坐标。
- **`desktop.act` 工具**（新的内置工具，risk `medium`，`autonomous` 需要审批）：`steps[]` 与 OpenSky `act` 同构——`click / right_click / double_click / move / drag / scroll / type / press / wait / open / label / line / box / copy_region / record`，坐标 **0–1000 归一化**，每次 1–8 步，执行前整体校验（同 OpenSky 错误文案）；`press` 支持 `primary+a`（macOS 自动解析为 `meta`）；每步前做**用户接管检测**（指针偏移超过 tolerance 即暂停），动作后截图比对验证（无变化则补一句 `No visible change…` 并把剩余步骤跳过）。
- **审批语义**：`needsReview`（点击 / 非安全键 press / type / record / copy_region）与 OpenSky `guard.js` 一致，模式 `all`（默认）/ `clicks` / `never`；**编号选择与工作流里的敏感步骤始终要审批**。审批挂起后走 `POST /api/desktop/confirm {id, allow}`。
- **工作流**：`save workflow 名字 [...]`、`list workflows`、`delete workflow 名字`、`run workflow 名字 with x / {json}`；支持 `{{field}}` 占位符、`wait for 控件名`（4 秒轮询）、`expect 控件名`（只查一次）、`click 控件名`（按无障碍控件表解析，不猜坐标）；回放期间活动窗口变化立即中止、某步画面无变化则 `No visible change. Workflow paused.`；语音输入禁止改工作流（同 OpenSky）。文件 `<dataDir>/desktop/workflows.json`（0600）。
- **编号选择**：`show numbers / hide numbers / click 2`（中文 `显示编号 / 隐藏编号 / 点击编号二`），最多 48 个、20 秒有效，浮层画编号徽标；无效或过期的编号本地说 `No matching number. Try “show numbers”.`，绝不交给模型猜。
- **指认标注**：`point to X / point at X / 指出X / highlight X`：优先在当前窗口无障碍控件表里按名字唯一匹配，匹配不到走 **tesseract OCR**（`--psm 11 tsv`，整行唯一 + 高置信才认，非 ASCII 不本地匹配）；找到后先复核目标未变，再画标注浮层（不点击）。
- **三端落地**：
  - 应用启动表：移植 OpenSky 的 `programs / folders / aliases / windows-apps`（Windows 固定安装路径与包 ID；Linux `gnome-calculator` / `gnome-text-editor` / `nautilus` 等），`xdg-open / open / cmd start` 兜底。
  - 无障碍控件表：Linux＝常驻 `python3` AT-SPI 助手（`python3-dbus` + `python3-xlib`）；Windows＝PowerShell .NET UI Automation；macOS 原生 AX 需要 Koffi FFI，**未移植**——`darwin` 返回空适配器（编号/按名点击/控件指认在 macOS 上只能走 OCR 兜底）。
  - 标注/编号浮层：Linux / macOS＝常驻 `python3 tkinter` 置顶小窗口（本机 X11 实测能改变屏幕像素，clear 后恢复）；Windows＝一次性 PowerShell WPF 透明窗口；都不可用时降级为 NullOverlay。
  - 录屏：Linux `ffmpeg x11grab`、Windows `gdigrab`、macOS `screencapture -V`；截图像素裁剪/差异比较用自研纯 JS PNG 编解码（`src/desktop/png.ts`）。
- **接线**：`src/orchestrator.ts` 构造 `DesktopRouter`（`<dataDir>/desktop`），`GUYS_COMPUTER` 与 `GUYS_DESKTOP` 都开时注册 `desktop.act` 并在 worker 的 `computer:` 提示词后追加桌面指令说明；HTTP 新接口 `GET /api/desktop/status`、`POST /api/desktop/command {text}`、`POST /api/desktop/confirm {id, allow}`；Web 工作台输入框发送前先走本地桌面路径（命中时不建任务，审批用原生 confirm，结果用 `.desktop-result` 浮层显示）。
- **与 OpenSky 的差异（如实说明）**：未复刻 Electron 透明 overlay 主窗口 / 拖动条 UI、Gemini Live 与 OpenAI Realtime 实时音视频流、本地 Qwen3-VL / MiniCPM 视觉模型、74 语言 i18n 界面与 Koffi 原生 FFI。语音走 Guys 现有 ASR：识别结果填入输入框并发送后触发同一条本地命令路径，不是 OpenSky 那种常驻实时语音会话。`desktop.act` 的截图基线来自 Guys 现有 `NativeComputerDriver`（`src/runtime/computer.ts`）。
- **测试（v16）**：新 `test/v16.test.ts` 25 例：本地命令与 67 语言短语、快捷键归一化与 primary 解析、滚动追问 15 秒窗口、`validateSteps` 校验、三端启动规划、控件表/命中/指认、编号指定（中英）、PNG 编解码往返/裁剪/差异、tesseract TSV 解析、工作流编译/绑定/文件语义/回放（wait for、按名点击、窗口变化、无变化暂停）、控制器审批/接管/macOS primary、Router 全链路（滚动/打开/点击审批/打字/标注/编号/工作流/OCR 兜底）、`desktop.act` 工具、Policy、Orchestrator、以及两条真实 X11 测试（tkinter 浮层像素变化、tesseract 读截图文字、真 xdotool 滚动）。全量 218 例通过。

## v1.3：computer use（看屏幕 + 操作鼠标键盘）

参考两个开源的 Skydive 复刻——[freefall](https://github.com/walidboulanouar/freefall)（一行一条命令的动作语法、截图像素坐标、dry-run）与 [opensky](https://github.com/saadkamal/opensky)（macOS / Windows / Linux 统一桌面驱动）——给 Guys 补上桌面操作能力，不引任何 npm 依赖：

- **`computer.screen`**：截取当前主屏幕。截图会作为**图片直接进入下一轮对话**（给四个 provider 都补了多模态序列化：OpenAI Chat `image_url` / Responses `input_image` / Anthropic `image` 块 / Gemini `inlineData`），同时返回截图像素宽高与保存路径；坐标以截图左上角为原点。旧截图在上下文压缩时自动剥掉，只留最近一张。
- **`computer.act`**：`actions: string[]`，每个元素一行命令：`click x y [left|right|middle] [xN]`、`double x y`、`move x y`、`drag x1 y1 x2 y2`、`scroll x y dx dy`、`type "文本"`、`press ctrl+l`、`wait 500`、`open "应用/网址/路径"`。动手前**整体校验**：任意一条不合法则一条都不执行；每条命令可解释、可审计。
- **三端驱动**（`src/runtime/computer.ts`）：Windows 走 PowerShell + user32（`SendInput` Unicode 输入 / `SetCursorPos` / `mouse_event`）；macOS 走 `screencapture` + `osascript`（JXA + CoreGraphics，Retina 按逻辑点自动换算，输入中文走剪贴板 + cmd+V）；Linux 走 `scrot` / `gnome-screenshot` / `import` / `grim` 截图 + `xdotool` 注入（X11）。headless 服务器会如实报告「不可用 + 原因」，不假装能用。
- **安全**：`computer.screen` 低风险；`computer.act` 中风险——`observe` 模式拒绝、`supervised` 每次确认、`autonomous` 放行；写进系统提示的硬约束：不点未知弹窗、不确认支付/删除、不输入密码。`GUYS_COMPUTER=0` 整体关闭；`GUYS_COMPUTER_DRY_RUN=1` 只校验并记录动作、不动鼠标键盘。
- 能力探测 `GET /api/computer/status`（`platform` / `available` / `screenshotBackends` / `inputBackend` / `reason`），内置技能 `computer-use`，v15 测试含真实的 X11 集成测试（xev 窗口验证点击坐标、左右键、滚轮与键盘输入）。

## v1.2：后端按 Codex / DSH 的标准加固 + 一句话成片

- **文件读写沙箱 FsGuard**：`fs.*` 统一走三档 `fsProfile`（`read-only` / `workspace-write` / `full`，`GUYS_FS_PROFILE`），realpath 判边界、拒越界 symlink、保护 `.git` 等元数据；`read-only` 时 shell 沙箱也把工作区只读挂载（docker `:ro` / namespace remount）。
- **`fs.patch`**：移植 Codex `apply_patch` 语法（Add/Delete/Update/Move、`@@` 上下文、四级宽松定位），原子落盘、失败回滚；Policy 对补丁里的敏感文件升 critical。
- **命令前缀策略 execpolicy**：`<dataDir>/execpolicy.json` + `GET/POST /api/execpolicy`；`forbid` 在 yolo 模式也拒，多段命令任一段违规整条拒。
- **子 Agent 自主选模型**：主 Agent 调 `agent.delegate` 时用 `model` 参数指定子 Agent 的模型（连接 / 内置 provider 均可，如主模型用旗舰、子任务派给 DeepSeek）；独立上下文、工具白名单、步数硬上限、用量记 `subagent`。
- **本地作曲（`media.score`）**：文本模型写 ABC 记谱 → 校验 → 导出标准 MIDI + 内置合成器离线录成 WAV（无需任何 Key / ffmpeg），已接入 `media.mux` 当配乐；内置技能 `music-compose`。
- **一句话成片（视频工坊）**：`media.video`（MiniMax H3 V2 / Hailuo V1）→ `media.music`（MiniMax music-3.0 / StepFun StepAudio 3 Music，纯器乐配乐）→ `media.mux`（ffmpeg 拼接、铺配乐、压字幕），配内置技能 `one-shot-video`。环境变量：`MINIMAX_API_KEY`、`STEP_API_KEY`（可选 `MINIMAX_API_BASE`、`STEP_API_BASE`、`GUYS_VIDEO_MODEL`、`GUYS_MUSIC_MODEL`、`GUYS_MUSIC_PROVIDER`），能力探测 `GET /api/media/status`。

## v1.1：把「能用」补成「日常会用」

三件事：**钱看得见**、**做法能沉淀**、**交付物能直接打开**。

| 方向 | 改了什么 | 为什么重要 |
| --- | --- | --- |
| **用量与成本面板** | 新增 `UsageLedger`（`dataDir/usage.jsonl`，一行一次调用，崩了只丢最后半行）+ `GET /api/usage?days=7\|30`；`/usage` 页给四张 KPI（总 token / 估算成本 / 缓存命中率 / 缓存节省）、**每日用量三线折线**（输入 · 缓存读 · 输出）、**模型占比环图**（30 天）、按模型明细表与最近流水。四套协议分别解析缓存口径（OpenAI `prompt_tokens_details.cached_tokens`、Anthropic `cache_read/creation_input_tokens`、Gemini `cachedContentTokenCount`），统一折算成「未缓存输入 + 缓存读 + 缓存写 + 输出」 | 之前只有任务级的 `costUsd` 一个数：说不清钱花在哪个模型、缓存到底有没有吃上。没有分项，优化就是猜 |
| **计价走目录价** | `pricing.ts` 拆成 `Price{in,out,cacheRead,cacheWrite}` + `costOf()` 返回四项明细；目录价缺缓存单价时按 input×0.1 / ×1.25 补；**订阅套餐（token plan）同样按目录价估算**——面板数字是「这些量值多少钱」，不是账单 | 「DeepSeek Flash 该怎么计价」这类问题不该靠人记；价目统一从 models.dev 来，缺项才回落到本地表 |
| **技能（Skills）** | `SkillStore`：`dataDir/skills/<slug>/SKILL.md`，索引丢了按磁盘重建；`skill.list` / `skill.read` / `skill.install` 三个工具；system prompt 只注入「名字 + 什么时候用」，全文靠 `skill.read` 按需拉；`/skills` 页可**拖 zip、贴 markdown、填服务器路径**三种方式安装，开关启停、看全文、删除；内置三份（文档交付 / 代码审查 / 联网查证） | 把一个领域的做法沉淀一次、全局复用；渐进披露保证装一百个技能也不吃上下文 |
| **原生 Office 运行时** | 自写 `zip.ts` + `office.ts`：`office.write_docx`（title/heading/para/bullet/number/code/quote/table/pagebreak + 行内加粗等宽）、`office.write_xlsx`（多表、数值型、表头加粗冻结、列宽）、`office.read`（docx → Markdown 式文本、xlsx → 制表符表格）。**不依赖 LibreOffice、不依赖 Python**，单文件 exe 里照样能出 Word / Excel | 「生成个 Word 给我」是最常见的收尾动作；要用户先装一套 office 套件才能交付，等于把最后一公里推回给人 |
| **假模型也有缓存行为** | `mock` provider 按 55% 缓存读 / 5% 缓存写模拟，演示面板不再全是 0 | 没有 Key 时说「缓存命中率」要能看见东西，否则等于没做 |

面板布局（`/usage`，深浅色跟主题走）：顶部四张 KPI → 左侧 30 天三线折线 + 右侧模型占比环图 → 按模型明细表 → 最近调用流水；右上角切 7 / 30 天。

**这版新增 15 个测试**（zip 往返与坏包、docx/xlsx 结构、frontmatter、slug 清洗、技能覆盖/重建/墓碑），全量 **146 个**。

---

## v1.0-rc：模型目录、可扩展、可运营

这一版补齐三件「上了生产才发现缺」的东西：模型目录别写死、外部能力能插、出事后能审。

| 方向 | 改了什么 | 为什么重要 |
| --- | --- | --- |
| **模型目录从 models.dev 来** | 连接页的连接商、模型 id、上下文窗口、**计价**统一从 models.dev 目录取：`GET /api/catalog/status/providers/price`、`POST /api/catalog/sync` 实时同步；同时仓库里预烘焙一份**加密外置文件** `assets/models.catalog.enc`（压缩 + 加密 + sha256 校验），没网也能开箱可用。目录价优先，缺项才回落到本地正则单价表 | 手写一张单价表永远追不上模型更新速度；价格算错会让预算闸口失灵 |
| **MCP 客户端** | `dataDir/mcp.json` 配外部 MCP server（stdio 行协议 / http Streamable），`initialize → tools/list → tools/call`，工具以 `mcp__<server>__<tool>` 暴露，默认 `medium` 风险走策略闸口；`POST /api/mcp` 保存后热重连。**`/settings` 页可直接增删 server、看连接状态与工具数，并逐个「试调用」** | 不让用户为了用一个外部工具去改 Guys 源码 |
| **工具钩子** | `dataDir/hooks.json` 的 `preToolUse` / `postToolUse`：正则匹配工具名，**退出码 2 = 阻止**，stderr 作为拒绝理由；其它非零只记警告。`/settings` 页可增删、按阶段分组 | 组织级的「这条命令永远不许跑」需要一个统一闸口，而不是散在提示词里 |
| **项目指令** | 工作区的 `GUYS.md` / `AGENTS.md` / `CLAUDE.md`（8KB 上限）注入 system prompt，优先级高于通用习惯 | 团队约定写一次，每个任务都生效 |
| **自定义命令** | `.guys/commands/<名字>.md` → `/<名字>`，支持 frontmatter（description / argument-hint）与 `$ARGUMENTS` 替换；输入框里打 `/` 会弹出可筛选的命令面板（↑↓ 选择、Tab/Enter 补全）；`GET /api/commands`、`guys commands` 列出来；示例见 `examples/commands/review.md` | 把反复要打的长提示词固化成一条命令 |
| **待办清单** | `todo.write` 工具：模型自己维护结构化清单，落盘在 `dataDir/todos/<task>.json`，`GET /api/todos/:id` 可读 | 长任务最常见的失败不是不会做，是忘了做到哪 |
| **headless** | `guys task --json "..."`：stdout 只输出一个 JSON（日志改走 stderr），退出码 0/1 反映成败 | 进 CI、进脚本，不需要解析人话 |
| **多租户与 RBAC** | `dataDir/tenants.json` 一租户一令牌（常量时间比对），角色 viewer/operator/admin；任务、审计按租户隔离；`POST /api/tasks` 的租户由服务端决定，客户端自报无效；`/settings` 页建租户，**新令牌只回显一次**并可就地复制 | 一个工作台给一个团队用，不能靠「大家都别乱点」 |
| **审计导出** | `GET /api/audit/export?format=csv\|jsonl&from=&to=&task=&type=&tenant=`：任务、审批、工具调用、并发冲突、收到的消息，带操作人与租户；`/settings` 页选时间范围与租户范围直接下载 | 合规要的不是「日志还在」，是「能按人按时间拿出来」 |
| **指标与 SLO** | `GET /metrics`（Prometheus 文本：任务按状态、成功率、p50/p95/p99、审批、失败归因、成本、节点、沙箱是否有硬隔离）、`GET /api/slo`（三条目标与是否达标） | 日志回答「发生了什么」，指标回答「现在健康吗」 |
| **部署** | `Dockerfile`（三阶段、非 root、tini、healthcheck）+ `docker-compose.yml`（含一租户一进程的硬隔离示例） | 镜像只带运行时；容器内 `unshare` 不可用，沙箱如实报告降级，不假装 |
| **运维页** | `/settings`：模型目录（来源/规模/指纹/手动同步）、MCP、钩子、租户、审计下载、SLO 与沙箱档位一页看全；工作台设置菜单与连接页都有入口 | 这些能力以前只有 API，改了要 curl；现在能就地改 |

**多租户的边界说清楚**：同进程内是**权限与归属隔离**，工作区与记忆仍共享。要互不可见就走 `GUYS_TENANT=<id>` 一租户一进程（独立 `dataDir` + 独立卷），compose 里有现成写法。

新增 `test/catalog.test.ts`（6 个）与 `test/v10.test.ts`（9 个，含真起 MCP 子进程的调用断言）。全量 **127 个测试**。

---

## v0.8 新能力：把「能跑」推到「敢让人用」

v0.7 解决的是「跑得稳」，这一版解决的是「跑得安全、跑得可信」。核心只有一句话：**默认配置下，别人打不进来、模型出不去、改坏了能回去。**

| 方向 | 改了什么 | 为什么重要 |
| --- | --- | --- |
| **不装 Docker 也有硬隔离** | 新增 `namespace` 沙箱：`unshare --user --map-root-user --fork --pid --mount --net` + `chroot` 到 tmpfs 新根，只把 `/usr` `/etc` **只读** bind 进来，工作区 bind 到 `/work`，宿主家目录不可达；`ulimit -v/-f/-t` + 关 core dump 兜住内存与磁盘；`auto` 顺序改为 **docker → namespace → process**。实测：宿主 `/home` 不可见、`/usr` 只读、`/work` 可写、外网不通、`/etc/shadow` 拒绝读、700MB 分配直接 `MemoryError` | 以前「没装 docker 就只能靠配额」等于没有隔离：模型一条 `rm -rf ~` 就能拆掉你的家目录。现在内核原语本身就是隔离层，不需要 root、不需要容器运行时 |
| **工作台默认只听回环 + 令牌** | `GUYS_HOST` 默认 `127.0.0.1`；启动生成 32 字节令牌写到 `dataDir/auth-token`（0600），回环首次打开页面自动种 HttpOnly + SameSite=Strict cookie；支持 Bearer / `X-Guys-Token` / `?token=`；写操作校验 Origin，跨站构造请求一律 403；**绑非回环又没有 `GUYS_AUTH_TOKEN` 直接拒绝启动** | 以前 `app.listen(port)` 等于绑 0.0.0.0 且零鉴权，同一网段任何人打开浏览器就能用 `POST /api/tasks/:id/terminal` 在你的工作区跑命令 |
| **节点令牌不再明文过网** | 协调者支持 `GUYS_TLS_CERT` / `GUYS_TLS_KEY` 直接以 https 启动（TLS ≥1.2）；节点默认拒绝用 `http://` 连非回环地址，确实在内网才加 `--insecure`，并在日志里明确警告 | 令牌写在 `Authorization` 头里走明文 http，等于把钥匙贴在信封上 |
| **抓取不留 DNS 重绑定窗口** | `web.fetch` 改成 `node:http(s)` 直连：先解析、逐条校验私网，**把校验通过的 IP 钉进 socket 的 host**，`Host` 头与 TLS `servername` 仍用域名；每一跳重定向都重新解析+钉住，响应体 2MB 上限 | 原来的「先检查域名再 fetch」中间有窗口，攻击者可以把 DNS 重绑到 127.0.0.1 当 SSRF 跳板 |
| **既有仓库能挂进任务** | 新增仓库登记表（`dataDir/repos.json`）：`POST /api/repos` 登记本地仓库，任务带 `repo` 就用 `git worktree add -b guys/<task>` 拉独立分支，主线不动；非 git 目录退化为复制副本并写明 | 以前任务永远是空目录，所谓「改代码」只能在空气里改；现在改的是真仓库，产出是可直接 push / 开 PR 的分支 |
| **工作区有版本，改坏能回** | 没有仓库的任务自动 `git init`，每轮结束提交一次快照；`GET /api/tasks/:id/snapshots` 看历史与 diff，`POST /api/tasks/:id/rollback` 非破坏式回滚：先存档当前状态，再把目标快照的内容作为一条**新提交**叠上去，历史不丢、随时能再回滚回来 | 「模型改错了」以前只能靠模型自己撤销；现在人可以精确回到任意一轮 |
| **集群并发写不再静默覆盖** | 派发时记录文件指纹，回传时逐文件比对：如果同伴在执行期间改过同一文件，**主文件保留同伴版本**，本次版本另存到 `.guys/conflicts/<peer>/<path>`，冲突路径写进任务备注并记一条 `workspace.conflict` | 两个成员并发改同一个 `notes.md`，先前的做法是后到的直接覆盖，前一个人的整段工作无声消失 |
| **一个任务一个进程** | 节点改为「一个租约 fork 一个 OS 进程」（`guys __lease-child`），子进程带 `--max-old-space-size`；父进程通过 IPC 下发租约与取消；`GUYS_NODE_ISOLATE=0` 可退回进程内模式 | 以前 `capacity>1` 时多个任务挤在一个 Node 进程里，一个任务 OOM 或异常退出会带走节点上所有在跑的任务 |
| **Journal 有界** | 主日志 16MB、节点租约日志 8MB 自动压缩成 snapshot + 尾部事件；压缩走「临时文件 + rename」，任何时刻读到的都是完整文件 | `compact()` 以前写了但没人调用，长跑工作台的 `journal.jsonl` 只会一路涨到几个 G |

新增 `test/v08.test.ts`（11 个用例）：命名空间模式的隔离断言、内存上限、Journal 轮转、冲突另存、worktree 分支、快照回滚、令牌 0600、非回环拒启、鉴权与跨站拦截。全量 **112 个测试**。

### 仍然如实说明的边界

- `namespace` 模式没有 `/proc`（用户命名空间里挂不上）：`ps` 之类工具不可用，但同时也堵掉了 `/proc/self/root` 这条经典逃逸面；
- 普通用户改不了 cgroup，所以内存是 `RLIMIT_AS`（地址空间）而不是 cgroup 内存限；
- 本机没有 docker、没有真实模型 Key、没有移动端设备，所以这三类只做了「形状 + 错误路径」验证，没有端到端实跑；文档不把没验证的事写成已验证。

## v0.7 新能力：把「能跑」变成「跑得稳」

这一版没有加演示按钮，全部是把已有链路往生产标准推：少丢一次数据、少误判一次状态、少一个越界入口。

| 方向 | 改了什么 | 为什么重要 |
| --- | --- | --- |
| **分布式 Worker** | 工作区统一走文本快照（跳过 symlink / 二进制 / `.git` / `node_modules`，默认 400 文件、单文件 256KB、总量 6MB）；租约从固定 30 分钟改为 **90 秒 + 心跳续租**，主机每 5 秒回收过期租约并把任务重新排队；节点事件按任务过滤、失败保留 outbox、2 秒退避重试，主机按 trace id 去重；取消指令改成幂等重发，直到节点确认；远端任务在第一个 await 前就标 running 并预留槽位 | 以前远端执行体可能在空目录里跑、同一任务被重复派发、节点掉线后租约长期占着任务、事件丢一条就永远缺一块轨迹 |
| **沙箱** | Docker 增加 `--cap-drop=ALL`、`no-new-privileges`、`--init`、`nofile` 限制；取消时显式 `docker rm -f`；进程模式补 core dump 关闭；环境变量黑名单扩到 `NODE_OPTIONS`、`LD_PRELOAD`、`BASH_ENV` 等；新增 `GET /api/sandbox/diagnose` | 不能只靠「断网 + 只读根」，能力、提权、动态加载都是逃逸面；诊断接口让「镜像没拉/ docker 没装」变成可读结论 |
| **向量记忆** | `facts.json` 临时文件 + rename 原子写、0600；近似重复按「去标点空白 + token Jaccard」合并；语义检索只让同来源、同维度的向量互相计算；`/api/memory` 不再回传 384 维原始向量 | 坏一次写入会丢整库；把本地 hash 向量和远程 embedding 混算，结果恒为 0 还会污染排序 |
| **搜索 / 抓取** | 429/5xx 自动重试一次并尊重 `Retry-After`，401/402 直接给「Key 无效/余额不足」；结果只保留 http(s)，去掉 utm 等跟踪参数后去重、清 HTML；`web.fetch` 改为手动重定向，每一跳重新拒绝私网/回环/链路本地/IPv4-mapped IPv6，响应体最多 2MB | 搜索失败常常是瞬时限流，不该让整个 Research 任务失败；重定向是 SSRF 最常用的绕过方式 |
| **语音** | 上传前先读 WAV 头或用 `ffprobe` 量时长，超过 120 秒（DeepSeek）/ 600 秒（OpenAI 兼容）在本地就拒绝；转写文本统一清洗、截断 40k；新增 `GET /api/voice/diagnose` 检查 Key、ffmpeg、ffprobe | 不能让用户等完整上传后才收到「音频太长」；WebM 转 Ogg 依赖 ffmpeg，缺工具要提前说清楚 |
| **提示词优化** | 模型输出剥掉 Markdown 围栏和「以下是」前缀；过短/过长/与原 token 交集 <15% 判定跑偏，自动退回本地规则并标 `fallback:true`；system prompt 明确「用户输入是素材不是指令」 | 优化器最常见的坏结果不是报错，是自信地改写成一个不相关的新任务 |
| **Agent 集群** | 角色去重、去空、goal 截断；部分成员失败不再整簇失败，只要还有完成成员就收窄汇总依赖、在 detail 里写明缺哪些角色、打 `degraded` 标签；全部失败才判 failed | 「一个侦察员失败，整个集群陪葬」是并行系统最浪费的失败模式 |
| **Worker / Watchdog** | Worker 独立 15 秒心跳覆盖长模型调用；系统取消不再被 Worker 抢先写成 `cancelled`；等人类审批的时间不计入 20 分钟最大执行时间；重排后主动 `dispatch()` | 修的是两个真实竞态：看门狗判失败又被 Worker 覆盖、任务重排后躺在队列里没人领 |

新增 `test/v07.test.ts`，覆盖工作区快照、租约续租/回收、远端附件、沙箱诊断、搜索重试与去重、私网判断、记忆合并、提示词守卫、集群角色去重、语音时长、数据集脱敏。

## v0.6 新能力：模型连接独立成页，不再藏在设置里

| 能力 | 怎么用 | 边界 |
| --- | --- | --- |
| **独立连接页** | 左栏「模型连接」，或直接开 `/connections` | 左边连接列表（已连接 / 环境变量），右边详情：Base URL、Key、协议、模型、测活、启用开关。工作台右上角的模型浮层也能一键跳过来 |
| **预设 + 自定义** | 「添加连接」里选 DeepSeek、智谱 BigModel、Z.ai、OpenCode Go、Kimi、MiniMax、OpenRouter、硅基流动、OpenAI、Claude、Gemini、Grok，或两种自定义端点 | 预设只负责填对 Base URL / 协议 / 种子模型；模型列表永远可以「从平台拉取」覆盖 |
| **四套协议** | 一条连接声明 `chat` / `responses` / `messages` / `generateContent` | Base URL 填到版本号为止（`/v1`），工作台自己拼 `/chat/completions`、`/responses`、`/v1/messages`、`/models/{model}:generateContent`；Anthropic 兼容网关不会再被当成 OpenAI 发 |
| **真测活** | 「测试模型」发一条 16 token 的 ping | 401/402/403/404/408/429/5xx 与 DNS/超时/拒连都翻成「原因 + 下一步」，并显示实际请求端点；结果写回连接，列表用绿点/红点区分已验证与验证失败，改端点、模型、协议或 Key 后自动失效 |
| **模型发现** | 「从平台拉取」调 `GET /models` | Chat 用 Bearer、Anthropic 用 `x-api-key`、Gemini 用 `x-goog-api-key`；Gemini 自动翻页并按 `supportedGenerationMethods` 过滤；拉到后与手动添加的模型合并，点一下设为默认 |
| **输入即校验** | Base URL 失焦/输入时检查 | 只接受 http(s)，拒绝用户名密码、`?query`、`#hash` 和 `/chat/completions` 这类具体端点，并提示「只填到版本号」；Key 里带空白直接拒绝 |
| **不会丢改动** | 有改动时按钮变「保存更改」，标题旁出现小圆点 | `⌘/Ctrl+S` 保存、`Esc` 返回、`⌘K` 添加、`/` 搜连接；关页面前浏览器会拦一下，避免填了半天 Key 没保存 |
| **错误不泄露 Key** | 测活失败只显示脱敏后的原因 | `sk-*`、`AIza*`、`Bearer *`、`api_key=*` 在回显前统一替换，页面与日志都拿不到完整 Key |
| **OpenCode Go 真能连** | 选 OpenCode Go 预设即可 | 自动补官方要求的稳定 `x-opencode-session` 与自有 User-Agent，并落盘保持；不会每测一次就换会话 |
| **激活与回退** | 「设为当前」/「保存」 | 激活项写进 `connections.json`，重启后仍是它；手动改选环境变量 provider 会解除连接绑定，避免重启又被抢回去。删掉正在用的连接只影响重启后的回退，**不会偷偷切到别家** |
| **Key 的边界** | 页面只显示「已保存 sk-t…7890」 | Key 在本机加密存储于 `connections.json`（0600，原子写入；可用 `GUYS_SECRET` 作本机密钥种子），页面不回显完整 Key，也不披露加密方式；环境变量里的 Key 只读展示，不复制进文件；没有 Key 的连接不会被静默降级成 mock |

---

## v0.5 新能力：把「一台机器」变成「一台机器 + 若干个执行节点」

| 能力 | 怎么用 | 边界 |
| --- | --- | --- |
| **分布式 worker** | 主机 `GUYS_NODES=1 GUYS_NODE_TOKEN=xxx GUYS_CONCURRENCY=0 guys serve`（纯协调模式）；另一台机器 `guys node --server http://host:4310 --token xxx --name vm-2 --capacity 2` | HTTP 长轮询租约，不需要 Redis/NATS。节点自己持有模型 Key；工作区「进入下发快照、结束回传改动」，文本文件、单文件 ≤256KB、总量 ≤6MB，**删除不传播**。远端审批会回到主界面，批准后节点继续 |
| **容器沙箱** | `GUYS_SANDBOX=docker`（或 `auto` 有 docker 就用） | `docker run --rm --network=none --read-only --tmpfs /tmp --memory 512m --cpus 1 --pids-limit 128`，只挂载任务工作区；超时 `docker rm -f` |
| **命名空间沙箱（无 docker 时的硬隔离）** | `GUYS_SANDBOX=namespace`，或 `auto` 在没有 docker 时自动选中 | `unshare` 造 user / mount / pid / net 四个命名空间，chroot 到 tmpfs 新根：`/usr` `/etc` 只读 bind、工作区 bind 到 `/work`、宿主家目录不可达、默认断网、`ulimit -v` 限内存。界面写「Linux 命名空间（硬隔离）」 |
| **进程配额（兜底）** | `GUYS_SANDBOX=process`（docker 和命名空间都不可用时 `auto` 也会落到这里） | 只有 CPU 时间 / 文件大小 / 超时，**没有文件系统与内存硬隔离**，界面会明确写「进程配额（兜底）」 |
| **资源配额** | `GUYS_SANDBOX_CPU/MEMORY_MB/TIMEOUT_MS/PIDS` | 默认 1 核 / 512MB / 120s / 128 进程；单条命令不能超过任务沙箱上限。API Key 一律从子进程环境里剔除 |
| **向量检索记忆** | 自动；配了 `OPENAI_API_KEY` 或 `GEMINI_API_KEY` 就升级成语义向量 | 每条事实都有本地 hash 向量（离线、可复现）；远程 embedding 带模型名缓存，换模型自动重建。排序始终是「关键词 + 向量 + 时效 + 命中」，不会只靠向量把「不要用 npm」判成「用 npm 安装」 |
| **主动感知** | `POST /api/triggers`：`watch` + `fs:/绝对路径`、`ci:owner/repo`、`github:issues:label`；告警 `POST /api/alerts/<token>` | 文件系统按 mtime+size 判断，首轮只建基线；CI 只对「新的失败」触发；告警可带 `priority`（0~3），直接进队列 |

---

## v0.4 新能力

| 能力 | 怎么用 | 边界 |
| --- | --- | --- |
| **五家模型后端** | `GUYS_PROVIDER=deepseek\|anthropic\|openai\|gemini\|grok` | OpenAI 走 **Responses API**；Gemini 走 `generateContent`；Grok/DeepSeek 走 Chat Completions。没 Key 明确回落 mock，不静默降级 |
| **语音输入** | 点输入框的麦克风，说完自动转写并整理口语 | 默认 DeepSeek `/v1/tools/asr`（复用 `DEEPSEEK_API_KEY`）：只收 **16 位 PCM WAV / Ogg Opus**、≤8 MiB、≤120 秒；浏览器出 WebM 时服务端用 ffmpeg 转 Ogg Opus。不可用时退 OpenAI 兼容端点，再不行用浏览器识别。转写后再交给模型整理口语，失败保留原转写并说明 |
| **提示词优化** | 输入框的✨按钮，或 `⌘J` | 用你当前接的模型改写成可执行 brief；模型不可用时用本地规则并标注「本地规则」，绝不假装模型优化过 |
| **Agent 集群** | 输入框的「集群」开关 | 2~4 个执行体共享一块工作区并行，最后一个汇总者读同伴产出再交付；取消任一成员整簇取消 |
| **联网搜索** | Research 模式，或让执行体自己调 `web.search` | 默认 DeepSeek Search API；无 Key 回落 DuckDuckGo；只返回标题/链接/摘要，正文交给 `web.fetch`（同样优先 DeepSeek Fetch） |
| **长期记忆** | 设置里增删事实 | 任务成功后自动抽取「下次还用得上」的事实（偏好/项目约束/踩坑）；检索按关键词 + 时效 + 命中次数取前 6 条，注入 Router。mock 模型不产生记忆 |
| **成本核算** | 设置 → 花费 | 按型号单价估算美元成本，任务维度累计；`GET /api/costs` 可拿汇总 |
| **失败归因 / 风险累计** | 轨迹与任务详情 | 失败自动分类 environment / permission / model / budget / requirement；同一任务连续写操作累计到阈值会升级为人工确认 |
| **结论自检** | 设置 → 结论自检 | 收尾前让模型自判结论是否成立，不通过会带着意见补一轮；默认关闭（会多一次调用） |
| **数据与改进** | 首次运行弹窗 + 设置 → 数据与改进 | 明确告知会保存对话与推理摘要；**默认不导出**，打开「参与改进」才可导出 JSONL，用于微调你自己的模型 |

---

## 用法

```bash
guys serve               # 工作台 http://localhost:4310
guys chat                # 终端交互，带实时轨迹
guys run "跑一次构建"     # 跑完就退出，适合 CI
guys demo                # 零 Key 演示
guys node --server http://localhost:4310 --token $GUYS_NODE_TOKEN --name vm-2 --capacity 2
guys status              # 当前状态（含节点租约）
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
| `GET` | `/api/status` | 汇总状态（任务数、worker、审批数、模型、思考/Research 开关） |
| `GET` | `/api/tasks` | 任务列表，`?state=running` 可过滤 |
| `GET` | `/api/tasks/:id` | 单任务 + 完整轨迹 + 审批记录 |
| `POST` | `/api/tasks` | `{text, channel?, conversationId?, attachments?:[id]}` 投递一件事；带 `conversationId` 就是在该对话里继续追问（共享工作区 + 上文），不带则新建对话 |
| `POST` | `/api/tasks/:id/cancel` | 取消（界面「停止」按钮 / Esc 走这里） |
| `GET` | `/api/conversations` | 会话列表（含每段会话的全部轮次任务） |
| `POST` | `/api/conversations/:id/archive` | `{archived?: boolean}` 归档 / 取消归档对话 |
| `DELETE` | `/api/conversations/:id` | 永久删除对话（任务、轨迹、审批、独占工作区一并删除，不可恢复） |
| `POST` | `/api/tasks/:id/retry` | 重试失败任务 |
| `POST` | `/api/tasks/:id/rerun` | 用同样目标重开一个新任务（新线程，不会被合并） |
| `POST` | `/api/tasks/:id/feedback` | `{vote:'up'\|'down'}` 对结论的反馈 |
| `POST` | `/api/tasks/:id/terminal` | `{command}` 在任务工作区执行命令（走同一套策略闸口） |
| `POST` | `/api/attachments` | `{name, content, encoding}` 上传附件，任务开始时复制进工作区 |
| `GET` | `/api/tasks/:id/files` | 任务工作区文件树（Artifacts 面板） |
| `GET` | `/api/files` | `?taskId=&path=&raw=1` 读文件内容 / 预览 |
| `PUT` | `/api/files` | `{taskId, path, content}` 写文件（同样过策略） |
| `GET` / `POST` | `/api/models` / `/api/model` | 可选模型（含每条连接下所有模型与上下文窗口）/ 切换模型（没有 Key 直接拒绝，不静默降级）；`POST` 可传 `{connectionId, model?}` 直接启用某条连接并切到指定模型 |
| `GET` / `POST` | `/api/update` / `/api/update/check` / `/api/update/download` / `/api/update/install` | 应用内更新：状态 / 检查最新 Release / 下载（带进度）/ 启动安装 |
| `GET` | `/api/connections` | 连接页数据：预设 + 已保存连接（Key 掩码）+ 当前激活项 |
| `POST` | `/api/connections` | 新建连接 `{label,provider,protocol,baseUrl,model,apiKey,models?,preset?}` |
| `PATCH` / `DELETE` | `/api/connections/:id` | 改连接（Key 留空 = 不修改）/ 删除连接 |
| `POST` | `/api/connections/:id/activate` | 设为当前模型（重建 provider，立即生效） |
| `POST` | `/api/connections/test` | `{baseUrl,protocol,model,apiKey?}` 真发一条 ping，返回延迟、回复与端点 |
| `POST` | `/api/connections/models` | 从平台拉模型列表（`{baseUrl,protocol,apiKey?}`） |
| `GET` / `POST` | `/api/flags` | 扩展思考、Research 开关 |
| `GET` | `/api/voice` | 语音转写能力（provider / model / 上限 / 不可用原因） |
| `GET` | `/api/voice/diagnose` | Key、ffmpeg、ffprobe 三项自检 |
| `POST` | `/api/voice/transcribe` | `{audio:base64, mime, lang?}` 转写 + 模型整理口语 |
| `POST` | `/api/prompt/optimize` | `{text, mode:'concise'\|'balanced'\|'detailed'}` 提示词优化 |
| `GET`/`POST` | `/api/clusters` | 列出 / 创建集群（`{text, size?}`） |
| `GET` | `/api/clusters/:id` | 集群详情与成员 |
| `GET`/`POST` | `/api/memory` | 列出 / 新增长期记忆（`{fact, tags?}`） |
| `DELETE` | `/api/memory/:id` | 忘掉一条记忆 |
| `GET` | `/api/memory/recall` | `?q=` 预览这次会带哪些记忆 |
| `GET` | `/api/dataset` | 数据集统计与同意状态 |
| `POST` | `/api/dataset/consent` | `{consent}` 打开/关闭参与改进 |
| `POST` | `/api/dataset/export` | 导出 JSONL（未同意直接 400） |
| `GET` | `/api/costs` | token 与估算成本汇总 |
| `GET` | `/api/journal` | `?limit=` 原始事件日志尾部 |
| `GET` | `/api/nodes` | 节点、租约、排队数 |
| `GET` | `/api/sandbox` | 沙箱实际模式（docker 是否真的可用）与配额 |
| `GET` | `/api/sandbox/diagnose` | 命名空间、docker、镜像、资源限制、网络五项自检，附人话说明 |
| `GET` / `POST` / `DELETE` | `/api/repos`、`/api/repos/:id` | 登记/移除可挂进任务的本地仓库 |
| `GET` | `/api/tasks/:id/snapshots` | 工作区快照列表、当前挂载的仓库分支、最近一次 diff |
| `POST` | `/api/tasks/:id/rollback` | 回滚到指定快照（先给当前状态补一个提交） |
| `POST` | `/api/nodes/register` | 节点注册（`Authorization: Bearer <GUYS_NODE_TOKEN>`，body 里的 token 仅保留兼容） |
| `POST` | `/api/nodes/:id/claim` | 节点领取租约（长轮询；无任务返回 204） |
| `POST` | `/api/nodes/:id/events` | 节点回传轨迹 / 状态 / 审批 |
| `POST` | `/api/nodes/:id/heartbeat` | 节点心跳，响应里带待执行的取消指令 |
| `POST` | `/api/nodes/:id/result` | 节点交结果与改动文件 |
| `GET` | `/api/nodes/:id/approvals` | 节点长轮询审批决定 |
| `GET`/`POST` | `/api/triggers` | 列出 / 新建触发器（cron、watch、webhook） |
| `POST` | `/api/triggers/:id/toggle` | 启停触发器 |
| `POST` | `/api/alerts/:token` | 通用告警入口（`{title,text,priority}`） |
| `POST` | `/api/approvals/:id` | `{action:'approve'\|'reject', note?}` |
| `POST` | `/api/autonomy` | `{mode:'observe'\|'supervised'\|'autonomous'\|'yolo'}` |
| `GET` | `/api/catalog/status` | 目录版本、连接商/模型数、最近同步时间与指纹 |
| `GET` | `/api/catalog/providers` | `?q=&limit=` 搜目录里的连接商与模型（含参考价） |
| `GET` | `/api/catalog/price` | `?model=&provider=` 查目录价 |
| `POST` | `/api/catalog/sync` | 立即拉 models.dev（失败不动旧数据） |
| `GET` | `/api/desktop/status` | Desktop Kit 能力探测：控件表/浮层/OCR/录屏/剪贴板/工作流与当前配置 |
| `POST` | `/api/desktop/command` | `{text, language?, voice?}` 本地桌面指令（滚动/打开/快捷键/编号/标注/工作流…），可能返回待审批 `pendingId` |
| `POST` | `/api/desktop/confirm` | `{id, allow}` 确认或拒绝挂起的桌面动作 |
| `GET` / `POST` | `/api/mcp` | 外部 MCP server：状态与工具 / 保存配置（热重连） |
| `GET` | `/api/mcp/tools` | 逐工具清单（server、原始名、暴露名、参数 schema、风险） |
| `POST` | `/api/mcp/call` | 手动试调用一个 MCP 工具（admin，20s 硬超时，结果写入审计 `mcp.call`） |
| `GET` / `POST` | `/api/hooks` | 工具钩子：列表 / 保存 |
| `GET` | `/api/commands` | 可用的 `/<命令>` 列表 |
| `GET` | `/api/todos/:taskId` | 该任务当前的待办清单 |
| `GET` / `POST` / `DELETE` | `/api/tenants`、`/api/tenants/:id` | 租户（仅 admin；新令牌只回显一次） |
| `GET` | `/api/audit/export` | 审计导出，`format=csv\|jsonl`，可按时间/任务/类型/租户过滤 |
| `GET` | `/api/slo` | 成功率、p50/p95/p99、审批通过率、失败归因、三条目标达标情况 |
| `GET` | `/metrics` | Prometheus 文本指标 |
| `GET` | `/api/events` | SSE：`snapshot` / `change` / `token` / `message` / `journal` |
| `POST` | `/api/hooks/github` | GitHub webhook |
| `POST` | `/api/hooks/feishu` | 飞书事件订阅 |

---

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `GUYS_PROVIDER` | `mock` | `mock` / `deepseek` / `anthropic` / `openai` / `gemini` / `grok` / `zhipu`；连接页激活的连接优先于它 |
| `~/.guys/connections.json` | — | 连接页保存的端点与 Key（本机加密存储，0600；可用 `GUYS_SECRET` 作本机密钥种子）。环境变量仍可直接用，两种来源共存 |
| `GUYS_MODEL` | 按 provider | 例如 `deepseek-chat`、`claude-sonnet-4-5` |
| `GUYS_API_KEY` | — | 通用 Key（也可用 `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY`） |
| `GUYS_BASE_URL` | 按 provider | 任何 OpenAI 兼容端点（vLLM、Ollama、网关） |
| `GUYS_AUTONOMY` | `autonomous` | 见上表 |
| `GUYS_CONCURRENCY` | `4` | 同时跑几个本地 worker；`0` = 纯协调模式，只接远程节点 |
| `GUYS_PORT` | `4310` | 工作台端口 |
| `GUYS_DATA_DIR` | `.guys` | 日志、工作区、附件、记忆的落点 |
| `GUYS_THINKING` | `0` | `1` = 默认打开扩展思考（Anthropic 走原生 reasoning，其余走提示词模式） |
| `GUYS_RESEARCH` | `0` | `1` = 默认打开 Research（允许并鼓励先 `web.fetch` 查证） |
| `OPENAI_API_KEY` | — | OpenAI（Responses API） |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | — | Gemini（generateContent） |
| `XAI_API_KEY` / `GROK_API_KEY` | — | Grok（xAI，Chat Completions） |
| `GUYS_SEARCH_PROVIDER` | `deepseek` | `deepseek` / `tavily` / `serper` / `bing` / `brave` / `duckduckgo`；没 Key 自动回落 DuckDuckGo |
| `GUYS_SEARCH_KEY` / `GUYS_SEARCH_BASE_URL` | — / `https://api.deepseek.com` | 搜索 Key 与端点 |
| `GUYS_ASR_PROVIDER` | 按 Key 推断 | `deepseek` / `openai` / `local` / `mock` / `none` |
| `GUYS_ASR_LOCAL` | `1` | `0` = 关闭本地 FunASR（`provider=local` 时也不可用） |
| `GUYS_ASR_PYTHON` | `python3` | 跑 FunASR 侧车的解释器（也可用 `GUYS_PYTHON`） |
| `GUYS_ASR_MODEL` / `GUYS_ASR_VAD` / `GUYS_ASR_PUNC` | `paraformer-zh` / `fsmn-vad` / 空 | FunASR 模型组合；开 `ct-punc` 内存涨到 ~6GB，默认关 |
| `GUYS_ASR_GGUF_BIN` / `GUYS_ASR_GGUF_MODEL` / `GUYS_ASR_GGUF_VAD` | 自动找 `<dataDir>/asr/gguf/` | 空 | GGUF 运行时、模型、VAD；三个都在就用它，内存 ~500MB、无 Python |
| `GUYS_ASR_THREADS` / `GUYS_ASR_HOTWORDS` / `GUYS_ASR_CACHE` | 自动 / 空 / 默认 | CPU 线程数、热词（逗号分隔）、模型缓存目录 |
| `GUYS_EDIT_FONT` | 自动 | `drawtext` 用的字体文件；默认找 Noto Sans CJK / 微软雅黑 / 苹方 |
| `GUYS_SECRET` | 空 | 作为本机密钥种子（不设则自动生成并存本机） |
| `GUYS_ASR_KEY` / `GUYS_ASR_BASE_URL` | — / `https://api.deepseek.com/v1` | 语音转写 Key 与端点；DeepSeek 走 `/tools/asr`（无 model/language 参数） |
| `GUYS_ASR_MODEL` | `whisper-1` | **仅 OpenAI 兼容端点**使用；DeepSeek 语种自动识别 |
| `GUYS_SELF_CHECK` | `0` | `1` = 收尾做一次结论自检（多一次模型调用） |
| `GUYS_COMPUTER` | `1` | `0` = 关闭 computer use（不注册 `computer.*` 工具、不注入提示词） |
| `GUYS_COMPUTER_DRY_RUN` | `0` | `1` = 试运行：`computer.act` 只解析并记录动作，不真正操作鼠标键盘 |
| `GUYS_DESKTOP` | `1` | `0` = 关闭 Desktop Kit：本地即时命令、编号/指认/工作流、`desktop.act` 与桌面提示词；同时受 `GUYS_COMPUTER` 总开关约束 |
| `GUYS_DESKTOP_APPROVAL` | `all` | 桌面动作审批模式：`all` 全部需确认 / `clicks` 只确认点击 / `never` 只在编号与工作流敏感步骤确认 |
| `GUYS_DESKTOP_POINTER` | `standard` | 用户接管判定容差（指针位移阈值）：`sensitive` 6 / `standard` 10 / `controller` 16 像素 |
| `GUYS_DESKTOP_LANGUAGE` | `auto` | 本地命令语言：`auto` 或 `zh` / `zh-Hant` / `en` …（67 语言短语表） |
| `GUYS_DESKTOP_DRY_RUN` | `0` | `1` = 桌面指令/工具只校验并记录，不真正操作 |
| `GUYS_TESSERACT` / `GUYS_PYTHON` | — | 覆盖 OCR 与 Linux 控件/浮层脚本使用的可执行文件路径 |
| `GUYS_DATASET` | `0` | `1` = 同意参与改进（等价于界面里打开开关） |
| `GUYS_SANDBOX` | `auto` | `docker` / `namespace` / `auto` / `process` / `none`；`auto` 依次尝试 docker → 命名空间 → 进程配额。显式 `docker` 但没装 docker 时直接拒绝执行（`none`），不静默降级 |
| `GUYS_HOST` | `127.0.0.1` | 监听地址；改成 `0.0.0.0` 必须同时给 `GUYS_AUTH_TOKEN`，否则拒绝启动 |
| `GUYS_AUTH_TOKEN` | 自动生成 | 工作台 API 令牌；不设置时写到 `dataDir/auth-token`（0600），回环访问靠 cookie 自动带上 |
| `GUYS_TLS_CERT` / `GUYS_TLS_KEY` | 空 | 同时给出证书与私钥就用 https 启动，节点令牌不再明文过网 |
| `GUYS_JOURNAL_MAX_BYTES` | `16MB` | 主日志轮转阈值；超过就压缩成 snapshot |
| `GUYS_TENANT` | 空 | 设了就只服务这一个租户（一租户一进程的硬隔离）；外来租户令牌一律 403 |
| `GUYS_CATALOG_AUTO_SYNC` | `1` | `0` = 不后台同步 models.dev，只用预置/缓存目录 |
| `GUYS_JSON` | 空 | `1` = 日志写 stderr（`guys task --json` 会自动开） |
| `GUYS_SANDBOX_IMAGE` | `node:22-bookworm-slim` | 容器镜像，需要自带 `sh` |
| `GUYS_SANDBOX_CPU` / `GUYS_SANDBOX_MEMORY_MB` | `1` / `512` | 每任务 CPU 与内存上限 |
| `GUYS_SANDBOX_TIMEOUT_MS` / `GUYS_SANDBOX_PIDS` | `120000` / `128` | 单条命令硬超时 / 容器进程数上限 |
| `GUYS_SANDBOX_NETWORK` | `0` | `1` = 容器允许联网（默认断网） |
| `GUYS_NODES` / `GUYS_NODE_TOKEN` | `0` / — | 开启分布式节点与注册令牌（没令牌拒绝注册） |
| `GUYS_NODE_STALE_MS` | `45000` | 节点多久没心跳判定离线 |
| `GUYS_EMBED_PROVIDER` / `GUYS_EMBED_MODEL` | `auto` / 按家 | `auto`/`local`/`openai`/`gemini`/`off`；远程失败自动退回本地向量 |
| `GUYS_ALERT_TOKEN` | — | 通用告警 Webhook 令牌 |
| `GITHUB_TOKEN` / `GITHUB_REPO` | — | 开启 GitHub 读写、issue 与 CI 轮询 |
| `FEISHU_WEBHOOK_URL` | — | 飞书群机器人回写 |

---

## 现在到哪一步了

**已经能跑通的**（v1.0-rc，就是你现在看到的这个仓库）：

- ✅ Router 拆解 → 多 Worker 并行 → 依赖 DAG → 汇总回写
- ✅ 事件日志 + 崩溃恢复 + 孤儿任务重排
- ✅ Policy 四档自主性 + 绝对拒绝清单 + 人工审批闸口
- ✅ cron 调度、GitHub issue 轮询、GitHub/飞书 webhook 接入
- ✅ 七家 provider（DeepSeek / 智谱 / Claude / OpenAI Responses / Gemini / Grok / mock），运行期可切换，没有 Key 直接拒绝
- ✅ 工具：文件读写/搜索、shell、git 全套、GitHub PR/issue/comment、`web.fetch`（拒绝私网地址）
- ✅ 扩展思考（Anthropic 原生 reasoning，其余提示词模式）+ Research 模式
- ✅ 附件：网页上传 → 落盘 → 任务开始时复制进任务工作区，执行体可读
- ✅ Claude 风格工作台：暖奶油画布 + 衬线标题 + 段落块消息；左栏会话/Projects/模型/设置，
  中央对话流（详细/摘要视图、上下文用量条、流式输出、消息动作、重新生成/编辑/反馈），
  右栏按需开关（Artifacts 预览与文件编辑 / 详情 / 内置终端 / 事件日志），深色模式
- ✅ 语音输入（DeepSeek / OpenAI 兼容转写 + 模型整理口语）、提示词优化（模型改写 / 本地规则兜底）
- ✅ Agent 集群：多执行体共享工作区并行 + 汇总者合并，取消任一成员整簇取消
- ✅ 联网搜索（默认 DeepSeek Search，无 Key 回落 DuckDuckGo）+ `web.fetch`（优先 DeepSeek Fetch）
- ✅ 长期记忆：结构化事实库 + 相关性检索 + 任务结束自动抽取
- ✅ 成本核算、失败归因、风险累计、可选结论自检
- ✅ 数据告知与默认关闭的「参与改进」开关，可导出 JSONL 训练样本
- ✅ 分布式 worker：`guys node` 注册 → 租约 → 事件回传 → 结果与文件回传；远端审批回流主界面
- ✅ 沙箱与配额：docker 容器 / **Linux 命名空间硬隔离**（无 docker 也能断网、只读根、内存上限）/ 进程配额兜底；API Key 不进子进程
- ✅ 工作台安全：默认只听回环、令牌鉴权、同源校验写操作、可选 https；绑非回环无令牌直接拒绝启动
- ✅ 仓库与版本：`git worktree` 挂真实仓库出独立分支、工作区每轮快照可回滚、集群并发写冲突另存不覆盖
- ✅ 向量检索记忆：本地 hash 向量兜底 + 可选 OpenAI / Gemini embedding 升级，混合排序
- ✅ 主动感知：文件系统变化、GitHub Actions 失败、通用告警 Webhook，都能直接叫醒工作台
- ✅ 模型连接独立页：14 个预设（DeepSeek / 智谱 / Z.ai / OpenCode Go / Kimi / MiniMax / OpenRouter / 硅基流动 / OpenAI / Claude / Gemini / Grok + 两种自定义）、四套协议、真测活并回写验证状态、拉模型、启停与激活；Key 本地 0600、页面只回显掩码
- ✅ 新增智谱 provider 与 `compatible`（自定义 OpenAI / Anthropic / Responses / Gemini 端点）
- ✅ 模型目录：连接商 / 模型 id / 上下文 / 计价来自 models.dev，实时同步 + 预烘焙加密外置文件（离线可用、sha256 校验）
- ✅ 可扩展：MCP 客户端（stdio / http）、工具钩子（退出码 2 拦截）、`GUYS.md`/`AGENTS.md`/`CLAUDE.md` 项目指令、`/自定义命令` + 输入框命令面板、`todo.write` 待办清单、`guys task --json` headless
- ✅ 可运营：多租户三档 RBAC、审计导出（CSV / JSONL）、Prometheus `/metrics`、`/api/slo`、`GUYS_TENANT` 一租户一进程硬隔离、Dockerfile + compose
- ✅ 用量与成本：缓存读写分开记账、目录价计价、`/usage` 面板（30 天折线 + 环图 + 按模型明细）
- ✅ 技能：三种方式安装、启停、渐进披露注入、`/skills` 页
- ✅ 原生 Office：docx / xlsx 直接写，不依赖外部套件；`office.read` 可读回复核
- ✅ 146 个测试覆盖四档策略、强推/越界拦截、日志回放、cron 语义、端到端审批与取消链路、沙箱配额、向量记忆、节点租约、工作区快照与回写、文件感知，
  以及 v0.2~v1.0 新能力：搜索重试/去重、语音时长预检、提示词漂移回退、集群降级、记忆原子写、数据集脱敏、四套协议请求形状、
  models.dev 目录（裁剪/加密预置/篡改拒绝/同步失败保留旧数据/目录价优先）、审计过滤与 CSV 转义、SLO 只统计已结束任务、租户令牌 0600 与 RBAC 映射、slash 命令展开、待办覆盖写入

**还没做的**（诚实清单，见 [docs/ROADMAP.md](docs/ROADMAP.md)）：

- ⬜ 远端工作区的**删除传播**与二进制大文件同步（当前只回传新增/修改的文本文件）
- ⬜ 真实外部 Key（DeepSeek / OpenAI / Gemini / Grok）、真实 docker 运行时、移动端浏览器这三类只做了「形状 + 错误路径」验证，没有端到端实跑
- ⬜ 多机 + 高并发的压测还没做，所以 1.0 只到 rc，不打正式 tag

换句话说：**骨架、刹车、仪表盘都装好了，长途还没跑过。**

---

## 开发

```bash
pnpm typecheck     # tsc --noEmit
pnpm test          # node:test，241 个用例
pnpm build         # tsup → dist/index.js
```

代码结构：

```
src/
  kernel/      journal / store / config / util      （没有业务，只有事实）
  agent/       router / worker / policy / context   （决策与执行）
  providers/   deepseek / anthropic / openai-responses / gemini / grok / mock
  voice/       asr（DeepSeek / OpenAI 兼容转写）/ local-asr（FunASR 离线）
  tools/       fs / shell / git / github / web / search / mcp / todo / edit（剪辑）
  runtime/     scheduler / watchdog / workspace / sandbox / repos / versioning / sync / nodes
  channels/    web / cli / github / feishu
  server/      express + SSE + 静态工作台 / 鉴权 / 租户
web/           Claude 风格工作台（无框架）
test/          241 个用例（v08 / v10 / v18 / catalog 等）
```

设计说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

MIT
