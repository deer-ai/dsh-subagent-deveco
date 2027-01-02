---
description: "面向选择委派后端、安装 Profile 捆绑包或配置无人值守 DevEco Code 委派的用户与开发者的 DevEco Code 一次性子智能体提供程序。"
kind: "package-bundle"
---

# @deer-ai/dsh-subagent-deveco

[English](README.md) | 中文

## 摘要

当委派任务需要在父会话的工作区中运行一个真实的、无人值守的 DevEco Code 会话时，把 `@deer-ai/dsh-subagent-deveco` 安装到 Profile 中。每次委派都会新启动一个 `deveco acp` 进程（ACP v1，走 stdio），针对单个自包含文本任务执行，只返回选定的答案或安全的失败诊断。本机已登录的 `deveco` CLI 继续拥有认证权威，本提供程序不创建任何 DSH 凭据；`permissionMode` 决定如何应答无人值守的权限请求。该捆绑包注册提供程序，把对应的委派工具作为全局工具加入，并提供设置页：读取账号模型列表，并为该行保存默认模型与推理等级。

## 目录

- [使用本包](#使用本包)
- [理解实现](#理解实现)
- [已知限制与后续工作](#已知限制与后续工作)

-----

<a id="使用本包"></a>
## 使用本包

当任务应委派给本机 DevEco Code CLI 登录背后的模型时，在 Web 或桌面版插件页启用 **DevEco Code 子智能体**。

### 前置条件

本机必须已安装并登录 `deveco` CLI（已对照 0.3.1-stable 验证）。DevEco Code 是一个 opencode 衍生的智能体 CLI：登录与配置位于 `~/.config/deveco`（opencode 兼容布局），模型目录由 CLI 自身提供——可用 `deveco models` 查看。

提供程序会按以下顺序自动解析本机安装：

1. 指向包根目录的 `DEVECO_HOME`；
2. Volta 工具布局（Windows 为 `%LOCALAPPDATA%\Volta\tools\shared\@deveco\deveco-code`，其他平台为 `~/.volta/tools/shared/@deveco/deveco-code`）；
3. npm 全局布局（Windows 为 `%APPDATA%\npm\node_modules\@deveco\deveco-code`，其他平台为 `~/.npm-global` 或 `/usr/local/lib/node_modules`）；
4. `DEVECO_BIN_PATH` 二进制文件，与官方 `bin/deveco` 启动器自身的覆盖约定一致。

启动计划优先使用包 postinstall 复制到 `bin/deveco.exe` 的原生二进制——安装时已为本机选定的平台变体（含 baseline）——并直接生成进程。这样目标进程留在 Host 的隐藏控制台启动路径上：官方 `bin/deveco` 启动器会以 `stdio: 'inherit'` 再生成一个子进程，在 Windows 上会为它分配一个可见的控制台窗口。当没有 postinstall 复制件时，回退到用 Node 运行启动器（`node <launcher> acp`）。`deveco.cmd` / `deveco.ps1` 之类的 shell 垫片不能直接使用——子进程接缝不经过 shell，直接按 argv 生成进程。可用 `command`（原生可执行文件、`bin/deveco` 启动器或其他 JavaScript 入口的绝对路径）覆盖，JavaScript 入口还可配合 `node` 指定运行时；旁边存在 `deveco.exe` 复制件的启动器条目会解析到该复制件。

### 安装捆绑包

启用捆绑包会通过常规捆绑包安装器安装包并选中其 profile 层。该层注册 `deveco` 提供程序，把 `subagent_deveco` 作为全局工具加入每个 Agent，并挂载捆绑包详情页背后的设置服务；在发生委派或探测之前不会启动任何子进程。仅在安装器提示需要重启时才重启。

禁用会取消选中该层并保留已安装的包。启用或禁用会在运行中的 Host 注册或移除全局工具，存活的 Agent 在下次请求时即可看到变化。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `providerName` | `deveco` | `ctx.subagents` 上非空的注册名；每个挂载实例需唯一 |
| `command` | 本机安装（见前置条件） | 原生 deveco 可执行文件、`bin/deveco` 启动器或 JavaScript 入口的绝对路径。`.cmd`/`.ps1` 之类的 shell 垫片会被拒绝 |
| `node` | Host 自带 Node | `command` 指向 JavaScript 入口时使用的 Node 可执行文件 |
| `model` | DevEco Code 自身默认 | 可选，为本实例的每次运行固定模型，如 `deveco/DeepSeek-V4.1-Flash-1214`；会对照账号模型目录校验 |
| `effort` | 模型默认 | 可选思考力度（`low` / `medium` / `high` / `max`），会对照所选模型校验 |
| `mode` | `build` | 每次运行固定的 DevEco Code 会话模式：`build`（完整智能体）、`goal`（目标驱动）、`plan`（只读规划）、`ask`（HarmonyOS 问答，只读） |
| `permissionMode` | `auto-approve` | 服务端 `session/request_permission` 请求的无人值守应答姿态 |
| `env` | `{}` | 显式子进程环境，叠加在凭据已清洗的父环境之上 |
| `disposeGraceMs` | `3000` | 共享托管范围各层终止之间的宽限毫秒数 |

| `permissionMode` 取值 | 行为 |
|---|---|
| `auto-approve` | 用 `allow_once` 选项应答每个权限请求（回退到 `allow_always` 或其他 allow 类选项）；没有 allow 选项时以取消应答 |
| `deny` | 拒绝每个服务端权限请求，需要权限的运行因此被拒 |

与 MiniMax Code 不同，DevEco Code 没有 `permissionMode` 配置项——姿态在 ACP 通道上由客户端应答。是否真的会收到权限请求取决于 CLI 自身的权限配置。

配置的 `model` 会对照 `session/new` 返回的 `model` 配置项校验；不在账号目录中时运行在启动阶段失败，而不是悄悄回退。配置的 `effort` 通过 `effort` 配置项下发，由服务端对照所选模型公开的选项校验；未公开的力度在启动阶段失败。下发顺序：先 `mode`，再 `model`，最后 `effort`。

捆绑包详情页承载模型设置：它在临时目录里跑一次一次性 ACP 握手来探测账号，列出该会话公布的模型及各模型的推理等级，并在选择时立即持久化——没有保存按钮；委派单个任务时仍可用参数覆盖这两项。当探测结果为 `deveco-missing` 时，页面用指向 [DevEco Code](https://gitcode.com/openharmony-sig/deveco-code) 的安装引导与「重新检测」按钮替代选择器，因此 CLI 不存在时不会提供任何可选项。

### 暴露的工具

捆绑包插入 Host 行 `tool-subagent-deveco`，因此 `subagent_deveco` 是对所有预设（含 minimal）可见的全局工具。后续用户补丁可以按 id 配置或禁用该行。若要在不选中捆绑包层的情况下挂载提供程序、工具与设置服务，可在 `cordis.patch.yml` 中插入相同的行：

```yaml
- insert:
    - id: subagent-deveco
      name: '@deer-ai/dsh-subagent-deveco'
    - id: tool-subagent-deveco
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: deveco
        toolName: subagent_deveco
        maxDepth: provider-managed
    - id: deveco-settings
      name: '@deer-ai/dsh-subagent-deveco/settings'
```

工具在接受任务时返回子智能体名称，并在完成时把结果投递给父 Agent。每次外部激活只运行一次，不接受后续输入或续跑。

### 你会得到什么

完成通知携带 DevEco Code 产生的最后一条非空助手消息，或一个停止原因加上可选的安全诊断。DevEco Code 运行自己的智能体循环与工具，其推理过程、工具活动与原始 stderr 都不进入父会话；只返回最终答案。不会创建本地子会话。

### 失败与恢复

启动失败发生在运行发布之前，以固定诊断拒绝委派，诊断中写明阶段（`initialize`、`session-start`、`configure`、`prompt`、`process` 或 `teardown`）和粗粒度类别。DevEco Code 在 JSON-RPC 错误响应中返回的产品级消息（例如模型不在目录中、力度非法）会被压平为一行、限制长度并附加到诊断；原始协议文本保留在 Host stderr 上。被取消的运行以 `aborted` 结算；完成但没有任何非空答案的回合以错误结算。

-----

<a id="理解实现"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节说明提供程序如何驱动 `deveco acp`，以及可观察行为从何而来；完整契约见[使用本包](#使用本包)。

### 设计概念

- **每次运行都是全新进程与会话。** 每次运行启动新的 ACP 服务器并开启一个会话、发送一个 prompt；没有续跑、延续或连接池。
- **CLI 登录是权威。** 提供程序不创建凭据、不加 API key；复用本机 CLI 已登录的账号，包括该账号的模型目录。
- **默认无人值守。** 运行从不询问用户：`auto-approve` 姿态用 allow 选项应答服务端权限请求，`deny` 则取消。其他任何服务端请求都会使运行失败。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`lib/index.js`](lib/index.js) | 插件入口：配置 schema、安装发现、提供程序注册 |
| [`lib/run.js`](lib/run.js) | 运行生命周期：启动计划解析、生成进程、发布、结算、取消、处置 |
| [`lib/wire.js`](lib/wire.js) | 最小 ACP v1 JSON-RPC 协议实现 |
| [`lib/probe.js`](lib/probe.js) | 只读设置探测：一次性握手、模型与推理等级目录 |
| [`lib/settings-service.js`](lib/settings-service.js) | Host Remote（`probe` / `save`），读写提供方行的配置 |
| [`lib/client.js`](lib/client.js) | 捆绑包详情页上的浏览器设置表单 |
| [`cordis.patch.yml`](cordis.patch.yml) | 注册提供程序、委派工具与设置服务的 profile 层 |

### 运行流程

Start 只接受非空文本块序列，并使用子代理服务选定的子工作目录。它通过子进程接缝在该目录生成 `node <bin/deveco> acp`，执行 `initialize` 握手，用 `session/new` 开会话，然后按顺序设置 `mode`、`model`、`effort`。只有这些步骤全部成功后运行才会被发布；更早的失败会以安全诊断拒绝委派。

已发布的运行恰好发送一个 `session/prompt`，并按 `messageId` 聚合 `agent_message_chunk` 更新。最后一条非空助手消息是答案权威；思考块、工具流量与非文本块从不被选中。终态 `stopReason` 值映射为 `completed`、`max-tokens`、`refusal`、`aborted` 或 error（`max_turn_requests` 也映射为带 `limit` 类别的 error）。取消会先以通知形式发送 `session/cancel`，再终止受管进程范围。

### 协议事实

已对照 DevEco Code（deveco）0.3.1-stable（opencode 衍生的 ACP 服务器）验证：

- `initialize` 协商 protocolVersion 1；服务端回报 `agentInfo` `{ name: "DevEco Code", version }` 与指向 CLI 自身登录流程的 `authMethods`。
- `session/new` 返回 `sessionId`、`configOptions`（id 为 `model`、`effort`、`mode`）与 `modes`（`availableModes`、`currentModeId`）。没有 `models.availableModels` 字段；模型校验使用 `model` 项的 `options[].value`。
- `session/set_config_option` 接受配置 id `mode` / `model` / `effort`，返回更新后的 `configOptions` 数组；未知配置 id（包括 `permissionMode`）会被以 JSON-RPC `-32602`（`Invalid params: unknown config option`）拒绝。
- `session/prompt` 的参数名是 `prompt`（内容数组）。助手文本以 `session/update` 通知流式下发，`sessionUpdate` 为 `"agent_message_chunk"` 并带每消息的 `messageId`；思考以 `"agent_thought_chunk"` 下发（有时与答案共用同一 messageId）。`tool_call`、`tool_call_update`、`usage_update`、`available_commands_update` 均为非答案流量。
- `session/cancel` 是客户端通知而非请求：以请求发送会被以 `-32601`（`Method not found`）拒绝。通知发出后，进行中的 `session/prompt` 以 `{ stopReason: "refusal" }` 和清零的用量结算；本地发起的取消会被提供程序映射为 `aborted`。
- 服务端 `session/request_permission` 提供 `kind` 为 `allow_once` / `allow_always`（外加拒绝类）的选项。是否收到请求取决于 CLI 自身的权限配置；在默认本机安装上，简单的工具使用（例如一条 shell 命令）全程没有任何请求。`auto-approve` 姿态按 kind 选择 allow 选项；`deny` 以 `cancelled` 应答。

</details>

-----

<a id="已知限制与后续工作"></a>
## 已知限制与后续工作

- **仅委派。** DevEco Code 模型不能被选为主会话模型。DevEco Code 运行自己的智能体循环，DSH 看不到其逐工具步骤；只有最终答案返回父会话。
- **模型与等级 id 属于 DevEco Code 自身。** 配置值必须是账号会话公布过的取值，设置页才是权威列表；未公布的取值会在配置阶段失败，而不是回退。
- **设置页探测要启动一次进程。** 读取模型列表会在临时目录执行一次真实 ACP 握手，并限时 45 秒；它从不提交提示。
- **每实例一个模型。** 目录把子智能体模型选择绑定到 DSH 自身的 LLM 提供程序，外部提供程序无法按次选择模型。要暴露多个模型，请用不同的 `providerName` 与工具名挂载多个实例。
- **依赖本机登录。** CLI 缺失、未登录或配置的模型不在账号目录中时，委派在启动阶段失败。账户余额不足之类的运行时错误会以 prompt 阶段的错误诊断返回。
- **实际的权限请求取决于 CLI 自身策略。** 插件按上文应答 ACP 层请求；本地 `~/.config/deveco` 的权限配置决定是否真的会有请求到达。
- **不是 LLM 提供程序桥。** 若要把这些模型注册进 DSH 主模型选择器，需要另一套机制（例如姊妹包 `@deer-ai/dsh-connect-deveco` 的中继方案）；该方案被有意排除在本提供程序范围之外。
