# 变更记录

## 0.3.0（2026-12-09）

- 新增：服务 `mcpClient`（`ctx.get('mcpClient')`）：`list()` 给出每个已配置服务器的状态（`disabled`、`invalid`、`skipped`、`connecting`、`retrying`、`connected`、`auth-rejected`）、原因、mcp-manager 冲突、协议版本、工具全名、skill 数；`restart(name)` 重连并重置退避（也解除「认证被拒」的暂停）；`probe(name)` 另开连接列出工具与 skills 后关闭。任一视图变化后发事件 `mcp-client/status`。服务在等首批连接之前提供。
- 新增：每个服务器可写 `listen`、`skills`，不写时用插件级的值。条目字段在 `servers` 这个 volatile 字段里，设置页改了即生效；插件级 `listen`、`skills` 不变，仍需重启。skill 提供方现在总是注册，按服务器的 `skills` 决定是否列出。
- 变更：`headers`、`env` 的值在 schema 里标为 `role('secret')`。DSH 远程设置读取（设置页）拿不到这些值，只知道键名与是否有值；运行时行为不变。
- 变更：冲突判定结果带上 mcp-manager 一侧的服务器名与匹配方式（`server`、`kind: name | endpoint`）。
- core：新增子路径 `@zhangliang0115/mcp-client-core/entry`，不加载 MCP SDK 与 Node 内置模块，导出条目与 auth 校验、冲突判定、服务契约；auth 的校验部分从 `auth.ts` 拆到 `auth-rules.ts`，原导出不变。
- 配套：设置页管理需要 mcp-ui `>= 0.3.0`。clientInfo 版本改为 0.3.0。

## 0.2.3（2026-12-09）

- 文档：README 与 INSTALL.md 的 OAuth 小节写明，预签断言（`static-jwt`）在要求断言只能使用一次的授权服务器上，令牌过期后无法再取新令牌，长期运行请用 `private-key-jwt`。实测依据：oidc-provider 9.16.1 报 `invalid_client: client assertion tokens must only be used once`。
- 验证记录：对第三方授权服务器 oidc-provider 9.16.1（DSH 自带 Node v24.21.0 下运行打包产物）：`client-credentials`、`private-key-jwt` ES256 的首次调用与令牌过期后重新取令牌通过；`private-key-jwt` RS256 只测了首次调用；`static-jwt` 首次调用通过，过期后不能重新取令牌；错误密钥得到 `invalid_client`，插件停止重试，日志不含密钥。
- INSTALL.md 的 OAuth 小节标注改为「对真实授权服务器已测，DSH 桌面版内未实测」。
- 代码行为不变；clientInfo 版本改为 0.2.3。

## 0.2.2（2026-12-09）

- 修复：某个服务器的 `headers` 或 `env` 值、`args` 元素缺失时（例如 `!!js process.env.X` 而 `X` 未设置），DSH 配置校验报 `missing required value`，整个插件激活失败、所有服务器都不可用。现在配置 schema 允许这些值缺失，运行时只跳过这一个服务器，写 warn 日志 `mcp-client(<name>): skipped: servers.<name>.<字段路径>: no value ...`（只有字段路径、不含值），其余服务器照常连接；配置重新加载后可恢复。非字符串的值仍然报配置错误。
- clientInfo 版本改为 0.2.2。

## 0.2.1（2026-12-09）

- 修复：授权服务器以 `invalid_client` 或 `unauthorized_client` 拒绝客户端凭据时，不再按退避反复重连（之前每次都会把同一组错误凭据再发一遍，最长每 60 秒一次）。改为记一条错误日志，写明错误码和引用的凭据名，不含凭据值；凭据更新事件（`credentials/reference-updated`）或该服务器配置变化后恢复连接。
- 测试：新增 stdio 端到端测试，用真实的 stdio 子进程 fixture 覆盖 2026-07-28 协商、`tools/list`、`tools/call`、`command`/`args`/`env`/`cwd` 的传递、父进程凭据变量不传给子进程、子进程退出后重连并重新注册工具，并检查 `env` 值与子进程 stderr 不进日志。实现无需改动。
- clientInfo 版本改为 0.2.1。

## 0.2.0（2026-12-09）

- 新增：HTTP 服务器可选声明 `auth`，用 OAuth `client_credentials` 授权，不需要浏览器。三种客户端认证：`client-credentials`（客户端密钥，`client_secret_basic`）、`private-key-jwt`（私钥签名的 JWT 断言）、`static-jwt`（预签断言），用 SDK 2.5.0 的 `ClientCredentialsProvider`、`PrivateKeyJwtProvider`、`StaticPrivateKeyJwtProvider`。
- `auth.issuer` 必填，作为 SDK 的 `expectedIssuer`：凭据只发给这个授权服务器。
- 凭据只写名字（`clientSecretRef`、`privateKeyRef`、`assertionRef`），连接时从 DSH 凭据（`ctx.credentials`）读取，没有凭据服务时读进程环境变量；凭据更新事件触发重连。
- 读到的凭据与取到的令牌从错误信息和日志里替换为 `[redacted]`；SDK 认证警告写进宿主日志。
- 配置校验：`auth` 不能用于 stdio，不能与 `headers.Authorization` 同时写，不接受不属于所选 `type` 的字段；`*Ref` 不是变量名时报错且不回显它的值。
- 不声明 `auth` 的服务器行为不变：不发 `Authorization`、不读凭据。
- clientInfo 版本改为 0.2.0。

## 0.1.0（2026-12-09）

- 新增：DSH 插件 `@zhangliang0115/mcp-client-dsh`，自带 `@modelcontextprotocol/client` 2.5.0，与 DSH 自带的 `dsh-mcp-client` 并存。
- 版本协商固定为 2026-07-28：首个请求是 `server/discover`，之后每个请求带 `_meta`（协议版本、clientInfo、clientCapabilities）。服务器不提供 2026-07-28 时连接失败，不回退到 `initialize`。
- 客户端能力只声明 `elicitation.form` 与扩展 `io.modelcontextprotocol/tasks`；不声明已弃用的 roots、sampling、logging。
- 工具：沿用 DSH 的工具命名（`mcp__<server>__<tool>`）与结果投影（`createMcpToolDefinition`）；`tools/list` 按 `ttlMs`/`cacheScope` 由 SDK 缓存；每个请求的超时默认 120000 ms，与 code-mode 的 `timeoutMs` 一致，不设宿主层整体超时。
- tasks：服务器返回 `resultType: task` 时按 `pollIntervalMs` 轮询 `tasks/get`，`input_required` 时向用户提问并用 `tasks/update` 回答（同一 key 只问一次），调用方取消时发 `tasks/cancel`。「必需 task」的工具可以正常调用。
- MRTR：`tools/call` 返回 `input_required` 时把 `elicitation/create` 转成 DSH 的用户提问，用新的请求 id 重试并原样回传 `requestState`；最多 8 轮；没有提问服务或用户中止时回答 `cancel`。
- subscriptions/listen：服务器声明 `listChanged` 时打开长连接，收到 `tools/list_changed` 重新注册工具；非正常断开后退避重连并把订阅的列表当作已变化。
- skills：服务器声明 `io.modelcontextprotocol/skills` 时作为 DSH skill 提供方，名字加服务器前缀，描述标出来源，`SKILL.md` 只在加载时读取并校验 digest 与 frontmatter；`allowed-tools` 等 frontmatter 不生效。
- resources 与服务器说明：注册到 DSH 的 MCP 资源工具与系统提示词，与自带客户端相同。
- 与 `mcp-manager` 的边界：同名或同一端点的服务器若已在 `mcp-manager` 里启用，本插件跳过并记警告。
- core 里实现了 `prompts/list`、`prompts/get`、`completion/complete` 客户端方法，DSH adapter 不把它们暴露给模型。
