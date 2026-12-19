# 贡献指南

Guys 是完全开源的（MIT）。欢迎提 issue、改代码、写文档，也欢迎只来提一个「这里设计得不对」。

## 跑起来

```bash
pnpm install
pnpm demo        # 零 Key 跑通整条链路
pnpm start       # 工作台 http://localhost:4310
```

提交前请本地通过：

```bash
pnpm typecheck   # tsc --noEmit
pnpm test        # node:test，全部用例
pnpm build       # tsup 产物
```

## 改代码的几条硬约束

1. **状态只从日志来**。不要新增「运行时才有、重启就丢」的状态；新状态一律走 `Store.write(type, data)` + `Store.apply` 投影。
2. **策略是代码，不是提示词**。任何「能不能做」的判断写在 `src/agent/policy.ts`，不要指望模型自觉。
3. **不假装成功**。没有 Key、接口 404、模型没返回，都要如实报错或明确回落，并在 UI 上说清楚。
4. **模型层只做协议适配**。`src/providers/*` 不掺业务；新增一家后端 = 新增一个适配器 + `PROVIDER_SPECS` 一行。
5. **绝对拒绝清单不许放宽**。`rm -rf /`、`sudo`、强推、合并 PR 这些即使在 `yolo` 也拦。

## 新增一个模型后端

1. 在 `src/providers/` 写适配器，实现 `ModelProvider.chat()`，把工具调用/结果映射成该家的格式；
2. 在 `src/kernel/config.ts` 的 `PROVIDER_SPECS` 与 `KEY_ENV` 登记（默认模型、Base URL、Key 环境变量、协议）；
3. 在 `src/providers/index.ts` 的 `createProvider` 接上；
4. 在 `test/` 里用假 fetch 断言请求体形状 —— 不要打真接口。

## 新增一个工具

1. 实现 `Tool`（`schema` / `risk` / `run`），放进 `src/tools/` 并在 `createDefaultTools` 注册；
2. 在 `src/agent/policy.ts` 的 `BASE_RISK` 标注基础风险，必要时在 `escalate()` 里按参数上调；
3. 文件读写一律限定在任务工作区内。

## 提交信息

用一句话说清楚「改了什么、为什么」。不要求 Conventional Commits，但请不要写 `update`。

## 安全问题

不要在 issue 里贴 Key、Token、内网地址。发现策略绕过（例如某种 shell 写法能逃过拒绝清单）请直接开 issue 描述复现方式，不要公开利用脚本。
