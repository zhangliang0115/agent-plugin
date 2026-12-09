# 0011 DSH 的 MCP 2026-07-28 客户端：独立插件自带官方 SDK

- 状态：已接受
- 日期：2026-12-09

## 背景

用户要求 DSH 完整支持 MCP 2026-07-28。DSH 0.2.2-rc.5 自带的 `dsh-mcp-client` 有这些缺口（宿主事实见 `docs/hosts/dsh.md`「MCP 客户端（rc.5）」）：

- client capabilities 写死为 `{}`（`dsh-mcp-client/src/connection.ts:285`），服务器不能发起 elicitation，也看不到 tasks、skills 扩展；
- 「必需 task」的工具一调用就报错（`src/tools.ts:306`）；
- 工具调用默认超时 60000 ms（`src/index.ts:46`），repl-server 的长 `run_script` 被截断；
- 自带 SDK 是 2.2.0，没有 skills 扩展；`subscriptions/listen` 未接。

插件没有入口改自带客户端的 capabilities 或连接方式。约束：不改 repl-server（它只是被连接的服务器），不做已弃用的 Roots、Sampling、Logging。

阶段 0 实测（`@modelcontextprotocol/client` 2.5.0 对本机 repl-server 0.11.0）：`versionNegotiation: { mode: { pin: '2026-07-28' } }` 时首个请求是 `server/discover`，头 `MCP-Protocol-Version: 2026-07-28`；SDK 的 `LATEST_PROTOCOL_VERSION` 仍是 2025-11-25，默认协商是 `legacy`。SDK 自带 skills 客户端（`./ext/skills`），tasks 只有扩展接口（`ClientExtension`、`acceptResultType`），没有轮询实现。

## 决策

新增插件 `plugins/mcp-client`（发布包 `@zhangliang0115/mcp-client-dsh`），与自带客户端并存。

1. **自带官方 SDK 2.5.0，打包进 `dist`**。DSH profile 里没有这个版本，自带的 2.2.0 在 `dsh-mcp-client` 内部；用 esbuild 把 SDK 与 core 打成单文件，`@deepseek-ai/*` 保持 external。DSH 内置 Node 24.21.0，SDK 要求 `>=20`，打包产物在 DSH 的 Node 下能加载（交付说明有命令输出）。
2. **固定 2026-07-28，不用 `auto`**。`auto` 在 HTTP 上探测超时也会报错，而回退到旧版会掩盖配置错误；旧版服务器继续用自带客户端。
3. **tasks 在 core 里自己轮询**。用自定义 `ClientExtension` 声明 `io.modelcontextprotocol/tasks` 并接受 `resultType: task`，`tools/call` 走 `client.request(req, 放行 schema)`；轮询、`tasks/update`、`tasks/cancel` 按规范写在 `McpConnection` 里。task 的总时长只受调用方取消控制。
4. **MRTR 手动处理**。`tools/call` 用 `allowInputRequired: true`，由 core 把 `inputRequests` 交给调用方的 elicitation 处理函数，再用新请求 id 重试并回传 `requestState`。这样提问能带上发起调用的 agent（DSH 的 `userQuestions.ask` 需要它来定位界面）。
5. **elicitation 映射到 DSH 用户提问**。只声明 `elicitation.form`；表单字段转成 `ctx.userQuestions.ask` 的问题，第一题「提供 / 拒绝」；失败一律回答 `cancel`。
6. **skills 用 `ctx.skills.registerProvider`，不用 `ctx.skills.register`**。`register` 需要一开始就给出全文，违反扩展规范的「按需读取」。提供方的 `list` 只用 `skills/list` 的条目，`get` 才读 `SKILL.md` 并校验；名字加服务器前缀，来源写进描述与 `source`，不传 frontmatter（`allowed-tools` 不生效），rank 900 排在本地 skill 之后。
7. **工具命名与结果投影沿用 DSH**。命名算法与 `publicToolName` 相同（有对照测试），结果投影直接用 `dsh-mcp-client` 导出的 `createMcpToolDefinition`，所以服务器从自带客户端迁过来时工具名、会话历史、权限规则与 `mcp-ui` 名单都不变。
8. **同一服务器不连两次**。本插件有自己的 `servers` 配置（行 id `mcp-client`，volatile）。启动、配置变化和 `mcp-manager/status` 事件时读 `ctx.mcpManager.list()` 与其 `servers` 配置：同名或同一端点、且未停用的服务器，本插件不连并记警告。用户在 `mcp-manager` 停用后，本插件自动接管。
9. **超时**：每个请求默认 120000 ms，等于 code-mode 的 `timeoutMs`；工具定义不设宿主层 `timeoutMs`。
10. **OAuth：0.2.0 只做不需要浏览器的 `client_credentials`（客户端密钥、私钥 JWT、预签 JWT），授权码流程不做**。授权码流程要打开浏览器并接收回调，DSH 插件没有对应的界面扩展点能在本机无头环境里验证；静态 `Authorization` 头仍可用，且不能与 `auth` 同时配置。非交互方式只对 fixture 服务器验证过，本机 repl-server 不支持 `client_credentials`。授权码流程仍记在 issue #15。从 0.2.1 起，授权服务器以 `invalid_client` 或 `unauthorized_client` 拒绝凭据时，该服务器停止重连，等凭据更新事件或配置变化再恢复，这样错误凭据不会被反复发出。
11. **prompts、completion 只在 core 实现**，adapter 不暴露给模型；要不要做成命令待用户定（issue #16）。

## 后果

- 好：repl-server 的 tasks、skills、长调用在 DSH 里可用；新功能不依赖 DSH 升级。
- 坏：多了一份 SDK（约 1 MB 的 bundle）；配置不在设置页里，要手写；依赖 `createMcpToolDefinition`、`mcpResources`、`skills`、`userQuestions` 这些 pre-stable 接口，升级 DSH 要重跑 adapter 测试。
- 用户迁移一个服务器要做两步：在 `mcp-manager` 停用，在本插件配置。
- 跟进：OAuth 授权码流程、设置页界面、prompts 的去向、`resourceSubscriptions` 的模型入口。

## 备选方案

- **给 `dsh-mcp-client` 打补丁**：改的是宿主安装目录，升级即丢，且无法分发。已排除。
- **用 `@modelcontextprotocol/ext-tasks` 0.2.3**：对 2026-07-28 服务器要求调用方提供 `rawDispatch` 与 `v2RequestFraming`，等于把 SDK 的请求层再包一层；规范的轮询逻辑不到 100 行，自己写更直接，少一个实验性依赖。
- **用 SDK 的 MRTR 自动应答（`autoFulfill`）**：处理函数拿不到调用它的 DSH agent，提问无法定位到发起调用的会话。
- **`mode: 'auto'`**：见决策第 2 条。
- **读 `mcp-manager` 的服务器清单作为连接清单**：会和自带客户端连同一个服务器两次、工具名冲突；且插件不能替用户停用自带实例。
- **`ctx.mcpManager.register` 登记服务器**：登记的服务器仍由自带客户端连接，解决不了 capabilities 问题。
