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
