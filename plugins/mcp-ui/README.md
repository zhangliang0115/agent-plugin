# MCP 设置页（mcp-ui）

在 DSH 桌面版的设置页增加「MCP」标签，用来管理 MCP 服务器（DSH 自带的 mcp-manager 与插件 mcp-client 两类），并设置每个工具是否支持并行、是否启用。决策见 [ADR 0006](../../docs/decisions/0006-dsh-mcp-ui.md) 与 [ADR 0012](../../docs/decisions/0012-mcp-ui-manages-mcp-client.md)。

## 做什么

- 页面分两区，每张卡片带来源标签：
  - 「mcp-manager（DSH 自带客户端）」：列出 `mcp-manager` 中配置的服务器和未配置但仍在清理的服务器，显示实时状态与工具数。
  - 「mcp-client（新协议）」：插件 mcp-client `>= 0.3.0` 激活时出现，列出它的服务器，显示状态（连接中、已连接、重连中、已跳过、配置有误、认证被拒、已停用）、协议版本、工具与 skill 数；可添加、编辑、删除、启停、重启、探测。表单覆盖 transport、url/headers、command/args/env/cwd、工具调用超时、skill 前缀、listen、skills 与 `auth`（三种非交互 OAuth，只填凭据名）。没有装 mcp-client 时这一区换成一行提示，页面其余部分照常。
  - 同一个服务器只能由一边连接：mcp-client 的服务器因 mcp-manager 里同名或同一端点的服务器仍启用而被跳过时，两边的卡片都写明原因和该停用哪一条；mcp-manager 里已停用、同名服务器由 mcp-client 连接的，也会注明。
- 每台服务器可以启停、重启、编辑、删除（删除需要二次确认）。
- 展开服务器可以探测工具列表，逐个勾选「支持并行」，或勾选「该服务器全部工具」（`mcp__<server>__*`）。
- 保存的并行名单写入本插件的配置项 `parallelTools`。Code Mode 读取它（经服务 `mcpParallel`）决定 `run_code` 子调用能否同时运行。
- 工具开关对两类服务器一样：名单里存的是模型看到的工具全名 `mcp__<server>__<tool>`，mcp-client 注册的工具名与自带客户端相同。
- 每个工具可以用「启用」勾选框禁用。被禁用的工具在任何预设下调用都会被拒绝（`tools/pre-execute`，拒绝文本为「工具 <name> 已被用户在 MCP 设置里禁用。」）。在 Code Mode 下它还会从模型的工具列表里隐藏。禁用名单保存在配置项 `disabledTools`，服务 `mcpDisabled` 供 Code Mode 读取。

## 限制

- 并行只在 Code Mode 预设下生效。其他预设使用 DSH 原生执行器，本插件不影响它们。
- 禁用在其他预设下只拒绝调用，不隐藏工具：原生执行器的工具注册没有按条件隐藏的选项，模型仍能看到被禁用的工具。
- 修改服务器会重建它的实例，期间它的工具短暂不可用。
- 服务器配置由各自的插件保存：mcp-manager 的在其设置命名空间 `mcp-manager`，mcp-client 的在 `mcp-client`。本插件不另存一份。
- 敏感值：mcp-client 的 headers、env 值在设置里是 secret，浏览器拿不到值，编辑时显示为 `••••••` 并保持原值；新值可写 `${env:变量名}`，保存为环境变量引用。mcp-manager 的 env、headers 只在显示时隐藏：它的 schema 没有把这些值标为 secret，设置读取会把求值后的值交给浏览器，编辑后整条写回会把 `!!js` 写法变成明文。建议在 mcp-manager 的条目里用 `${credential:REF}`。
- mcp-client 的 `listen`、`skills` 插件级默认值不是 volatile，设置页只能改每个服务器自己的覆盖值。
- 与 mcp-client 的配套：本插件 0.3.0 的 mcp-client 区需要 mcp-client `>= 0.3.0`（服务 `mcpClient`、`headers`/`env` secret 化）。
- 客户端 bundle 能否被桌面版加载、界面的视觉效果，尚未在桌面版上验证（见 INSTALL.md）。

## 结构

| 路径 | 职责 |
|---|---|
| `core/` | 宿主无关的模型：服务器条目校验、并行名单、工具名解析、状态文案、两类来源的合并、mcp-client 表单与设置路径操作（条目规则来自 mcp-client core 的 `entry` 子路径）。纯 TS，`node --test` 测试。 |
| `dsh/src/index.ts` | DSH 宿主半部：配置 `parallelTools`、`disabledTools`（volatile），服务 `mcpParallel`、`mcpDisabled`、`mcpTools`。 |
| `dsh/src/tools-source.ts` | 读 `mcpManager`、`mcpClient`（每次 `ctx.get`，不声明 inject）与工具注册表，订阅三个变化事件。 |
| `dsh/src/client/` | 浏览器半部：设置页与数据读写。打包为 `dist/client.js`。 |
| `dsh/cordis.patch.yml` | 部署层的插件行 `mcp-ui`，使客户端 bundle 被扫描加载。 |

安装步骤见 [INSTALL.md](INSTALL.md)。
