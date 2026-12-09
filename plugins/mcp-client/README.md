# MCP 客户端（mcp-client）

DSH 插件。用官方 TypeScript SDK `@modelcontextprotocol/client` 2.5.0 连接 MCP 服务器，按 MCP 2026-07-28 工作。它与 DSH 自带的 `dsh-mcp-client` 并存，用来连接需要 2026-07-28 新功能的服务器。服务器可以在设置页「MCP」（插件 mcp-ui 0.3.0 或更新）里增删改启停。决策见 [ADR 0011](../../docs/decisions/0011-dsh-mcp-client-2026.md) 与 [ADR 0012](../../docs/decisions/0012-mcp-ui-manages-mcp-client.md)，安装见 [INSTALL.md](INSTALL.md)。

| 宿主 | 状态 | 版本 |
|---|---|---|
| DSH | experimental | 0.3.0，DSH `>= 0.2.2-rc.5`；设置页管理需要 mcp-ui `>= 0.3.0` |
| Claude Code、Pi | 不支持 | 见 `plugin.meta.json` |

## 做什么

- **版本协商**：固定 2026-07-28。首个请求是 `server/discover`，HTTP 头带 `MCP-Protocol-Version: 2026-07-28`、`Mcp-Method`，之后每个请求的 `_meta` 带协议版本、clientInfo 与 clientCapabilities。服务器不提供 2026-07-28 时连接失败，不回退。
- **工具**：注册为 `mcp__<server>__<tool>`，命名与结果投影（文本、图片落盘）沿用 DSH 自带客户端。`tools/list` 遵守 `ttlMs`/`cacheScope`：新鲜时不重复请求，过期后在下一次调用该服务器结束后重新获取，不做后台轮询（`ttlMs` 为 0 的情况见「限制」）。
- **超时**：每个请求默认 120000 ms（`toolCallTimeoutMs`，与 code-mode 的 `timeoutMs` 相同）。工具定义不设宿主层 `timeoutMs`。服务器返回 task 时，轮询只受调用方取消控制，不受单个请求的超时限制。
- **tasks 扩展**（`io.modelcontextprotocol/tasks`）：按 `pollIntervalMs` 调 `tasks/get`（上限 30 秒，默认 1 秒）；`input_required` 时向用户提问，用 `tasks/update` 回答，同一 key 只问一次；调用方取消时发 `tasks/cancel`；`failed` 把 JSON-RPC 错误交给模型。
- **多轮请求（MRTR）与 elicitation**：只声明 `elicitation.form`。`tools/call` 返回 `input_required` 时，表单字段转成 DSH 的用户提问（`ctx.userQuestions.ask`），第一题是「提供 / 拒绝」；用户回答后用新的请求 id 重试并原样回传 `requestState`。最多 8 轮。没有提问服务、用户中止或 URL 模式时回答 `cancel`。
- **subscriptions/listen**：服务器在 capabilities 里声明 `listChanged` 时打开长连接；收到 `tools/list_changed` 立即重新注册工具。非正常断开后按 2 秒起的指数退避重新 listen，并把订阅的列表当作已变化。
- **skills 扩展**（`io.modelcontextprotocol/skills`）：作为 DSH 的一个 skill 提供方（`ctx.skills.registerProvider`，名字 `mcp-client`）。
  - skill 名为 `<skillPrefix>-<name>`（前缀默认是服务器名），同一服务器内重名时再加路径段；描述以 `[MCP <server>]` 开头，`source` 为 `mcp:<server>`。
  - 列出 skill 时不读文件；加载时才读 `SKILL.md`，由 SDK 校验 size、digest 与 frontmatter，校验失败不加载。
  - 加载的内容前面加一段来源说明，提示这是服务器提供的不可信内容；frontmatter（包括 `allowed-tools`）不传给 DSH。
  - 排序优先级低于项目与用户 skill（rank 900），不会遮蔽本地 skill。按 `skills/list` 的 `ttlMs` 让 DSH 目录失效。
- **stdio 服务器**：用 `command`、`args`（不经 shell）、`env`、`cwd` 启动子进程，协议同样固定 2026-07-28。子进程环境是父进程环境去掉名字像凭据的变量与 `DSH_*`，再加上 `env`；子进程的 stderr 丢弃，不进宿主日志。子进程退出时本插件注销它的工具并重新启动，工具重新注册。
- **resources 与服务器说明**：服务器注册到 DSH 的 MCP 资源工具（`ctx.mcpResources.register`），skill 的辅助文件经这些工具读取；`instructions` 以 `### MCP server: <name>` 进入系统提示词，上限 32768 字节。
- **OAuth（不需要浏览器）**：HTTP 服务器可以声明 `auth`，用 OAuth `client_credentials` 授权，支持三种客户端认证：客户端密钥（`client-credentials`，`client_secret_basic`）、私钥签名的 JWT 断言（`private-key-jwt`）、预先签好的 JWT 断言（`static-jwt`），分别对应 SDK 的 `ClientCredentialsProvider`、`PrivateKeyJwtProvider`、`StaticPrivateKeyJwtProvider`。
  - 首个请求不带令牌；服务器回 401 后，SDK 按受保护资源元数据（RFC 9728）找到授权服务器，取令牌并重试。令牌过期或被吊销时同样经 401 重新取令牌，不用 refresh token。
  - 凭据只发给 `issuer` 指定的授权服务器；服务器宣称的授权服务器与 `issuer` 不同时拒绝连接，不发送凭据。令牌端点必须是 https（本机回环地址除外，SDK 规则）。
  - 配置里只写凭据名（`clientSecretRef`、`privateKeyRef`、`assertionRef`），不写值。连接时先从 DSH 凭据（`ctx.credentials`；本地凭据提供方依次读凭据文件、启动环境、项目 `.env`、DSH home 的 `.env`）读取，profile 没有凭据服务时读进程环境变量。凭据名对应的值更新（`credentials/reference-updated`）时重连该服务器。
  - 授权服务器拒绝客户端凭据（OAuth 错误码 `invalid_client` 或 `unauthorized_client`，SDK 已先丢弃缓存再试过一次）时，该服务器不再按退避重连，日志写一条 `rejected the client credentials` 说明原因与引用的凭据名，不含凭据值。凭据更新事件或该服务器的配置变化后恢复连接。其他连接失败（网络、服务器没有 2026-07-28、凭据缺失）仍按 1 秒起、上限 60 秒的退避重试。
  - **预签断言（`static-jwt`）在要求断言只能使用一次的授权服务器上，令牌过期后无法再取新令牌，长期运行请用 `private-key-jwt`。** 同一个断言（同一个 `jti`）第二次提交会被拒绝；RFC 7523 允许授权服务器这样做。实测依据：2026-12-09 对第三方授权服务器 oidc-provider 9.16.1，令牌过期后的第二次取令牌被拒绝，授权服务器记录 `invalid_client: client assertion tokens must only be used once`，工具调用返回 `client authentication failed`。
  - 对第三方授权服务器的验证（oidc-provider 9.16.1，DSH 自带 Node v24.21.0 下运行打包产物，2026-12-09）：`client-credentials` 与 `private-key-jwt` ES256 的首次调用和令牌过期后的重新取令牌都通过；`private-key-jwt` RS256 只测了首次调用；`static-jwt` 首次调用通过，过期后不能重新取令牌；错误密钥得到 `invalid_client`，停止重试，日志不含密钥。DSH 桌面版里没有测过。
  - 读到的密钥、私钥、断言、`client_id:secret` 的 base64 形式、取到的访问令牌，都从本连接的错误信息与日志里替换为 `[redacted]`；SDK 的认证警告写进宿主日志，不写 `console`。
- **prompts、completion**：core 的 `McpConnection` 实现了 `listPrompts`、`getPrompt`、`complete`，DSH adapter 不把它们暴露给模型，也不注册命令。
- **状态服务 `mcpClient`**（0.3.0 起）：供其他插件用 `ctx.get('mcpClient')` 读取（契约在 `core/src/service.ts`，不依赖 SDK 的子路径 `@zhangliang0115/mcp-client-core/entry` 导出）。
  - `list()`：每个已配置服务器一项，按名字排序：`state`（`disabled`、`invalid`、`skipped`、`connecting`、`retrying`、`connected`、`auth-rejected`）、`reason`（无效或跳过的原因，只写字段路径）、`conflict`（挡住它的 mcp-manager 服务器与「同名 / 同一端点」）、协议版本、已注册的工具全名、skill 数、失败次数、上次错误。`reason` 与上次错误里出现的 `headers`、`env` 值替换为 `[redacted]`。
  - `restart(name)`：重连一个在运行的服务器，重置退避，也会解除「认证被拒」的暂停；对停用、无效或被跳过的服务器报错。
  - `probe(name)`：用该服务器当前的条目另开一个连接（停用的也可以），列出工具与 skills 后关闭，不注册任何东西；30 秒上限。
  - 任一视图变化后发事件 `mcp-client/status`（无参数）。

## 与 DSH 自带 MCP 的边界

| 组件 | 职责 | 本插件的关系 |
|---|---|---|
| `dsh-mcp-client` | 一个服务器一个实例，capabilities 为空，超时 60 秒 | 并存；只复用它导出的 `createMcpToolDefinition` |
| `mcp-manager` | DSH 自带客户端的服务器清单 | 只读：本插件启动和 `mcp-manager/status` 变化时读取，同名或同一端点（URL，或命令加参数）且未停用的服务器本插件不连 |
| `mcp-ui` | 设置页界面、并行与禁用名单 | mcp-ui 0.3.0 起经设置命名空间 `mcp-client` 读写本插件的 `servers`，经服务 `mcpClient` 显示状态、重启与探测；并行与禁用名单按工具全名生效，对本插件注册的工具同样有效（无头 DSH 实测见 ADR 0012） |
| `code-mode` | `run_code` 执行器 | 不改；本插件的工具与其他工具一样经过流水线 |

**同一服务器不连两次**：要让某个服务器走本插件，先在 `mcp-manager`（设置页「MCP」）里停用它，再写进本插件的 `servers`。停用后本插件会自动连上，不需要重启。

## 配置

插件行 id 为 `mcp-client`，配置在 profile 的 `cordis.patch.yml` 里该行的 `config` 下。`servers` 是 volatile 字段：在设置页「MCP」里改（或经 `ctx.remote.settings.mutate('mcp-client', …)` 改）后立即生效，只重连改动了的服务器，不重载插件。`headers` 与 `env` 的值在设置里是 secret：设置页与远程设置读取都拿不到值，只知道键名与是否有值。

| 字段 | 默认 | 说明 |
|---|---|---|
| `servers` | `{}` | 服务器表，键是服务器名（`[A-Za-z0-9_-]{1,32}`） |
| `servers.<name>.transport` | 必填 | `stdio` 或 `streamable-http` |
| `servers.<name>.url`、`headers` | — | HTTP 端点与请求头（值是字面量，不展开模板） |
| `servers.<name>.command`、`args`、`env`、`cwd` | — | stdio 子进程；父进程环境去掉名字像凭据的变量与 `DSH_*` |
| `servers.<name>.enabled` | `true` | 是否连接 |
| `servers.<name>.toolCallTimeoutMs` | `120000` | 每个请求的超时 |
| `servers.<name>.skillPrefix` | 服务器名 | skill 名前缀，kebab-case |
| `servers.<name>.auth.type` | — | `client-credentials`、`private-key-jwt` 或 `static-jwt`；不写 `auth` 时不做 OAuth，行为与 0.1.0 相同 |
| `servers.<name>.auth.clientId` | 必填 | OAuth `client_id` |
| `servers.<name>.auth.issuer` | 必填 | 授权服务器的 `issuer`，https（回环地址可用 http）；凭据只发给它 |
| `servers.<name>.auth.scope` | — | 申请的 scope，空格分隔 |
| `servers.<name>.auth.clientSecretRef` | `client-credentials` 必填 | 客户端密钥的凭据名（`[A-Za-z_][A-Za-z0-9_]*`） |
| `servers.<name>.auth.privateKeyRef`、`algorithm` | `private-key-jwt` 必填 | PKCS#8 PEM 私钥的凭据名；`RS256`/`RS384`/`RS512`/`PS256`/`PS384`/`PS512`/`ES256`/`ES384`/`ES512` |
| `servers.<name>.auth.assertionRef` | `static-jwt` 必填 | 预签 JWT 断言的凭据名 |
| `servers.<name>.listen` | 插件级 `listen` | 这个服务器是否打开 `subscriptions/listen` |
| `servers.<name>.skills` | 插件级 `skills` | 是否把这个服务器的 MCP skills 交给 DSH |
| `listen` | `true` | 各服务器 `listen` 的默认值；不是 volatile，设置页改不了，改它要编辑 profile 并重启 |
| `skills` | `true` | 各服务器 `skills` 的默认值；同上 |

`headers`、`env` 的值和 `args` 的元素允许缺失（例如 `!!js process.env.X` 而 `X` 没有设置）。缺失时插件照常激活，只跳过这一个服务器，写一条 warn 日志 `mcp-client(<name>): skipped: servers.<name>.<字段路径>: no value ...`，日志只有字段路径、不含任何值；其余服务器照常连接。补上值并让配置重新加载（或重启 DSH）后，这个服务器会连上。非字符串的值仍然报配置错误。

## 网络

插件只连接 `servers` 里配置的地址（HTTP URL 或本机子进程），没有内置的目标主机。

## 限制

- **OAuth 授权码流程**：不做需要浏览器的授权码流程，也不做动态客户端注册；只支持预先注册好的客户端走 `client_credentials`。只需要静态令牌的服务器仍可在 `headers` 里写 `Authorization`（与 `auth` 不能同时用）。
- **OAuth 只接 streamable-http**：stdio 服务器不能声明 `auth`。
- **令牌只在内存里**：重启或重连后重新取令牌。
- **只支持 2026-07-28**：旧版服务器请继续用 DSH 自带客户端。
- **stdio 的服务器端请求**：2026-07-28 没有服务器到客户端的请求通道，服务器提问只经 `input_required`。
- **订阅资源更新**：`resourceSubscriptions` 由 core 支持，adapter 没有让模型订阅具体资源的入口。
- **设置页**：本插件自己没有界面；`servers` 由 mcp-ui 0.3.0 的设置页管理，没装 mcp-ui 时手写在 profile 配置里。写入期只做 schema 校验，条目规则（传输字段、URL、`auth`）由设置页在写入前用本插件 core 的同一套规则检查；手写的无效条目在服务里显示为 `invalid`，不影响其他服务器。
- **凭据模板**：`headers`、`env` 等字段不展开 DSH 的 `${credential:…}` 模板；凭据只经 `auth` 的 `*Ref` 字段读取。
- **子 agent 的提问**：DSH 的 `userQuestions.ask` 拒绝子 agent 发起的提问（`DELEGATED_CALLER`），子 agent 调用的工具若要求用户输入，本插件回答 `cancel`。
- **tools/list 的 `ttlMs` 为 0 时**：已注册的工具保持到 `list_changed` 或重连，不在每次调用后重新获取；`ttlMs` 大于 0 时，过期后在下一次调用结束后重新获取，列表没变就不重新注册。

## 结构

```text
core/  McpConnection（协商、工具、tasks、MRTR、listen、skills、prompts、OAuth 与脱敏）、elicitation 映射、服务器条目与冲突判定、skill 命名、mcpClient 服务契约
       src/entry.ts：不加载 SDK 与 Node 内置模块的子路径（条目与 auth 校验、冲突判定、服务契约），设置页的浏览器 bundle 用它
dsh/   Cordis 插件：工具注册、skill 提供方、资源与系统提示词、用户提问、mcp-manager 冲突检查、mcpClient 服务
```

core 的 stdio 端到端测试用 `core/test/fixture/stdio-server.ts`：一个讲 2026-07-28 的最小 stdio 服务器（`server/discover`、`tools/list`、`tools/call`），能回显自己的 cwd、argv 与环境变量，也能按要求退出。

core 的契约测试用 `core/test/fixture/http-fixture.ts`：一个讲 2026-07-28 的最小 Streamable HTTP 服务器，记录每个请求的 HTTP 头；设置 `oauth` 后它同时提供受保护资源元数据、授权服务器元数据与 `client_credentials` 令牌端点。
