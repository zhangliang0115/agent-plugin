# repl-server MCP 协议

- 状态：已冻结（2026-11-18），实现以本文为准；工具面 7 个已实现并有测试
- 协议版本：MCP `2026-07-28`（modern）；legacy `initialize` 兼容 `2025-11-25` 与 `2026-07-28`
- 设计依据：learn-ai `claude-code/自建设计/` 01 §4.2、02 §4.2–4.4、03 §2、06 §3.1
- 传输：Streamable HTTP（stateful），`/mcp`；stdio 通过独立 bridge 转 HTTP

## 1. 端点

| 路径 | 用途 | 鉴权 |
|---|---|---|
| `/mcp` | MCP 端点 | `Authorization: Bearer <client-token>`；宽松模式允许全局 `mcp-token` 或无 token |
| `/admin/*` | 管理 API 与静态页 | `admin-token` 或同源 Cookie |
| `/health` | 存活检查 | 无 |

默认只绑 `127.0.0.1`，校验 `Host` 为 `127.0.0.1` / `localhost`（比较时先剥端口）。远程访问用 `--host` 改绑定地址，用 `--allowed-hosts` 显式放行域名（逗号分隔，支持 `*` 和 `*.ts.net` 后缀）；非 loopback 绑定必须同时给 `--strict-auth`，否则拒绝启动。

`/admin/api/*` 是管理面 HTTP 端点，**不属于本文的 MCP 契约**；其端点总表、请求/响应形状与错误码见 [`admin-api.md`](admin-api.md)（同为 L1 契约，`docs:check` 校验其端点与代码路由一致）。

### 1.1 启动与数据根

```bash
repl-server --port 8787            # HTTP daemon；--port 0 允许，实际端口写 stderr
repl-server --stdio --url http://127.0.0.1:8787/mcp --token-file <path>

# 远程 / 反代：绑定所有地址，只放行本机与 tailnet 域名
repl-server --host 0.0.0.0 --allowed-hosts '*.ts.net,127.0.0.1,localhost' \
  --strict-auth
```

- 数据根：`AGENTS_HOME`，默认 `~/.agents`；状态在 `$AGENTS_HOME/repl-server/`。
- 严格模式：`--strict-auth`；默认宽松。非 loopback 绑定时宽松模式会直接拒绝启动。
- `--admin-require-token`：关闭管理端自动登录。默认对来自 loopback 的请求生效（本机浏览器，或 Tailscale Serve 等本机反代），静态 GET 会用 `admin-token` 自动换 session；直连 8787 的远程客户端仍需 token。关闭自动登录后，打开管理端用 `/admin?token=<admin-token>` 或启动日志里的一次性 bootstrap token 交换 session。
- `--allowed-hosts '*'` 关闭 Host 校验，只应在前面已有可信反向代理或私有网络时使用。
- 服务本身只讲 HTTP；远程 HTTPS 由 Tailscale Serve 等反代终止 TLS（例如 `tailscale serve --bg --https=8443 http://127.0.0.1:8787`，再用 `https://<node>.<tailnet>.ts.net:8443/mcp`）。
- `claude` 二进制：`REPL_CLAUDE_BIN` > `PATH` 里的 `claude`。
- stdio 模式是 1:1 bridge：要求 daemon 已运行，stdin/stdout 只走 JSON-RPC，server-initiated requests（roots/list、elicitation）双向转发；缺 token 或 daemon 不可达时以退出码 2 结束并写 stderr。
- 单实例锁：`$AGENTS_HOME/repl-server/state.db.lock`，内容 `{pid, startedAt}`。启动时若 PID 不存在或不是 repl-server，按 stale 重写；并发启动仍用 `O_EXCL` 保证只有一个赢家。

### 1.2 SDK 边界

`@modelcontextprotocol/sdk@1.32.2` 的 `LATEST_PROTOCOL_VERSION` 是 `2025-11-25`，没有 `server/discover`，本机 registry 也不可用。**最终不引入 SDK**：Streamable HTTP、`Mcp-Session-Id`、JSON-RPC 分发、tasks 与连接第三方 server 的客户端适配层（`HttpMcpClient` / `StdioMcpClient`）全部手写。`server` 与 `core` 没有任何运行时依赖（`server/package.json` 只有 `esbuild` 一个 devDependency）。

## 2. 身份

| 字段 | 来源 | 可信 |
|---|---|---|
| `binding` | `client_bindings.token_hash` 反查 | 是 |
| `client` | `clientInfo.name/version`（`_meta` 或 legacy initialize） | 否，不用于鉴权；用于审计展示，宽松模式下 `clientInfo.name` 还参与未绑定客户端归属键（客户端键）的派生（§3.2） |
| `identity` | 服务端判定 | `bound` / `unbound` |

凭证矩阵：

| 请求头 | 宽松（默认） | 严格 |
|---|---|---|
| 客户端 token，命中绑定 | `bound` | `bound` |
| OAuth access token（本机授权服务器签发），授权页选了绑定且绑定仍在 | `bound` | `bound` |
| OAuth access token，绑定已删除（或授权页改为必选之前签发、当时没选绑定） | `unbound` | 403 |
| 全局 `mcp-token` | `unbound` | 401 |
| 无 `Authorization` | `unbound` | 401 |
| 未知/格式错 token | 401 | 401 |

严格模式（`--strict-auth`）只放行已绑定的客户端，所以严格模式下每个请求都有 binding，任务与执行会话都按 binding 归属。没有绑定的 OAuth token 返回 HTTP 403：`WWW-Authenticate: Bearer error="insufficient_scope", error_description="client binding required in strict mode"`（配了本机 OAuth 时再追加 `resource_metadata`），body 是 `{ "error": { "code": "FORBIDDEN", "reason": "unbound_client", "message": … } }`，`message` 写明需要先绑定客户端以及两种绑定办法：在 MCP 客户端里重新授权并在授权页选一个绑定，或在管理界面（`/admin`）的客户端页新建绑定、改用它的客户端 token；并说明 OAuth 授权只接受回环连接，远端直连只能改用客户端 token。用 403 而不用 401，是因为 token 本身有效，缺的是权限（RFC 6750 §3.1）；401 `invalid_token` 会让客户端丢弃 token 并自动重走授权，没有可选绑定时会反复循环。宽松模式（默认，本地无授权）的行为不变。

每个请求重查绑定；删除或轮换后旧会话立即 401（OAuth token 的绑定被删除时，严格模式 403，宽松模式降为 `unbound`）。OAuth 授权持久化在 `state.db`（见 §2.1），access token 与 refresh token 有效期 365 天，服务重启后仍然有效。

### 2.1 本地 OAuth 授权

服务端同时是一个最小的 OAuth 2.1 授权服务器，给 MCP 客户端提供自动认证。所有 OAuth 路径走与 `/mcp` 相同的 Host 允许列表；`/register`、`/authorize`（GET 与 POST）、`/token` 另外要求 TCP 对端（`remoteAddress`）是回环地址，非回环对端一律 403，不看 `Host` 头，授权页也不会把绑定列表发给它。本机反向代理（例如 Tailscale Serve）转发的请求对端是回环，照常放行；直连的远端设备不能授权，要用管理端新建的客户端 token。两个 `/.well-known/*` 元数据端点不限对端。

| 端点 | 方法 | 作用 |
|---|---|---|
| `/.well-known/oauth-protected-resource` | GET | PRM（RFC 9728）：`resource` 为 `<base>/mcp`，`authorization_servers` 为 `<base>` |
| `/.well-known/oauth-authorization-server` | GET | AS 元数据（RFC 8414） |
| `/register` | POST | 动态客户端注册，返回 `client_id`；`redirect_uris` 每一项都必须是 `https`，或主机为 `127.0.0.1`、`localhost`、`[::1]` 的 `http`（RFC 8252 §7.3），有一项不符就整体 400 `invalid_redirect_uri` |
| `/authorize` | GET | 授权页（客户端名、redirect URI、resource），页内带服务端签发的 `csrf_token` |
| `/authorize` | POST | 允许/拒绝；先校验 `Origin` 与 `Host` 同源、`csrf_token` 是本页签发给同一 `client_id` 且未过期的，任一不符 403；允许时还必须带已存在的 `binding_id`，302 回 `redirect_uri` 带 `code` 和 `state`；缺 `binding_id` 或绑定不存在返回 400 提示页，不签发授权码 |
| `/token` | POST | `authorization_code` 与 `refresh_token` 两种 grant |

约束：

- 严格与宽松模式下，`/mcp` 的 401 都带 `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource"`，客户端据此发现授权服务器。
- 授权码一次性、60 秒有效，绑定 `client_id`、`redirect_uri` 和 PKCE S256 校验；`resource` 参数存在时必须等于 `<base>/mcp`。
- 授权页列出 `client_bindings`，**必须选一个**，没有「不绑定」选项：选中的绑定随 token 生效，之后的请求拿完整 binding（配额、可见范围、默认 workspace），审计记 binding。一个绑定都没有时，「允许访问」按钮不可用，页面提示先在管理端（`/admin`）的客户端页新建绑定；「拒绝」不需要选绑定。服务端同样校验：允许时缺 `binding_id` 或绑定不存在，返回 400 提示页（写明要选绑定、没有绑定时去管理端新建），不签发授权码。绑定随后被删除时，token 在宽松模式降级为 `unbound`，在严格模式返回 403（见 §2）。
- 授权页 CSRF：每次 GET 签发一个 64 位十六进制的 `csrf_token`，绑定该 `client_id`，10 分钟有效，只在内存里，最多同时保留 256 个，满了先丢最早签发的。这个上限由所有客户端共用：本机进程连续打开授权页会把用户正在用的令牌挤掉，用户提交时得到 403，从 MCP 客户端重新发起授权后可以继续，期间不会签发授权码。授权端点只处理回环对端的请求，所以能挤掉令牌的只有本机进程；查询参数里带来的 `csrf_token` 不会回填进页面。POST 产生结果（签发授权码或拒绝）后令牌作废；被拒的提交（Origin 不符、缺绑定等）不作废，用户在同一页改正后可以再提交。POST 缺 `Origin` 也按不同源处理。
- 回环对端、同源与 CSRF 只挡远端和跨站请求，挡不住本机进程：本机进程可以先 GET 授权页拿到令牌再提交。本机默认部署下这一点与管理端对回环自动登录的做法一致。
- access token 与 refresh token 均为 365 天；refresh 轮换后旧 refresh 立即失效。
- 授权写入 `state.db` 的 `oauth_authorizations`（schema v11），服务重启后仍然有效；启动时清理到期行。客户端注册（含 redirect URI）仍在内存，上限 64 个；重连的客户端重新注册、拿新的 `client_id`，旧 token 不受影响。
- `<base>` 默认 `http://127.0.0.1:<port>`；`/authorize` 的 `<base>` 与 PRM 一致，避免 issuer 随 Host 头漂移。

## 3. 方法

### 3.1 `server/discover`

请求：

```json
{
  "jsonrpc": "2.0", "id": 1, "method": "server/discover",
  "params": { "_meta": {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { "name": "claude-code", "version": "2.1.327" },
    "io.modelcontextprotocol/clientCapabilities": {}
  } }
}
```

响应：

```json
{
  "jsonrpc": "2.0", "id": 1,
  "result": {
    "resultType": "complete",
    "supportedVersions": ["2026-07-28"],
    "capabilities": { "tools": {}, "resources": {}, "extensions": { "io.modelcontextprotocol/tasks": {}, "io.modelcontextprotocol/skills": {} } },
    "_meta": { "io.modelcontextprotocol/serverInfo": { "name": "repl-server", "version": "0.11.0" } },
    "instructions": "<静态短提示，见 §5>",
    "ttlMs": 3600000,
    "cacheScope": "public"
  }
}
```

### 3.2 legacy `initialize`

只给不实现 discover 的客户端。接受 `2025-11-25`（legacy 稳定版）与 `2026-07-28`（modern，兼容入口）两个版本，响应回显请求的 `protocolVersion`。无论请求哪个版本，响应都是 legacy 形状：`protocolVersion` + 顶层 `serverInfo`，没有 `supportedVersions`、`resultType`；`capabilities.tools` 为空对象，不声明 modern 的 tasks 与 skills 扩展，`instructions` 同样返回。

**未知版本回退**：`protocolVersion` 缺失、非字符串或空字符串返回 `-32602`；其余不支持的版本按 2025-11-25 规范回退到服务端支持的最新 legacy 版本 `2025-11-25`，结果里的 `protocolVersion` 用回退值，不再返回 `-32600`。回退只适用于 `initialize`，`server/discover` 的 `_meta` 版本 pin 仍只接受 `2026-07-28`。

**会话建立规则**：MCP `2026-07-28` 去掉了协议层会话与 `Mcp-Session-Id`，所以只有 legacy 客户端有传输会话。不带（或带空值）`Mcp-Session-Id` 的 `initialize` 在**鉴权通过之后**隐式建立 legacy 传输会话，响应头返回 `Mcp-Session-Id`，之后带该头的请求沿用它（响应继续回写该头）；鉴权失败（401/403）不建会话。带了未知/过期 `Mcp-Session-Id` 返回 404，让客户端重新建连。同时存活的传输会话最多 1024 个，满了之后新的 `initialize` 返回 HTTP 503 `TOO_MANY_SESSIONS`，已有会话不受影响，空闲 60 分钟过期或 `DELETE` 后腾出名额。这个上限是全局共享的，不按客户端或绑定分配：宽松模式下任何能连到服务的调用方都能用无 token 的 `initialize` 把它占满，使其他 legacy 客户端在 60 分钟内无法新建会话（modern 请求不建会话，不受影响）。宽松模式只面向回环部署，能占满上限的只有本机进程；严格模式下只有持有效凭据的客户端能建会话。其余不带会话头的请求都按 modern 处理：不建传输会话、响应不带 `Mcp-Session-Id`，请求作用域（`identity.mcp`，审计里的 `mcp` 字段）改用**客户端键** `ck_<32 hex>`，由认证身份（binding id、OAuth 客户端 id、全局 token 或无 token 四类之一，不含 token 原文或其哈希）加 `clientInfo.name` 做 SHA-256 派生，不含 `clientInfo.version`。同一凭据、同一客户端名的请求得到同一个键。客户端键只在宽松模式下决定归属（未绑定客户端的任务与执行会话按它归属）；严格模式只放行已绑定客户端（§2），归属一律取 binding，执行会话 key 为 `(binding, workspace)`，客户端键只作诊断与审计用。**宽松模式下的归属**：宽松模式面向回环部署，非回环监听必须加 `--strict-auth`（见 §1）。未绑定客户端的归属键由凭据类别与客户端自报的 `clientInfo.name` 派生，所以凭据相同、自报名字相同的未绑定客户端共享任务、执行会话（沙箱变量与 `state`）和配额：同机两个无 token 的 Claude Code 窗口在同一 workspace 共用一个 worker，变量互相覆盖；本机进程自报同一个名字就进入同一执行会话，持有 `taskId` 就能取回任务；不带 `clientInfo` 的请求全部落在同一个键上。管理端对回环对端自动登录。要求隔离的客户端使用严格模式，或各自使用一个绑定。**实测依据**：Claude Code 2.1.327 的 `claude -p` 只带会话头发首个 `server/discover`，后续 `tools/list`、`tools/call` 不带会话头；严格按"首个请求必须是 discover"校验会让工具永远注册不上。协议版本可以放在 `_meta` 的 `io.modelcontextprotocol/protocolVersion`，也可以放在 `MCP-Protocol-Version` 请求头，两种都接受。请求头缺失时放行；值是任一已发布的 MCP 修订（`2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25`、`2026-07-28`，即 `KNOWN_PROTOCOL_VERSIONS`）时放行，因为 legacy 客户端在 initialize 之后的请求里可能一直带它自己请求的修订，即使 `initialize` 回给它的是回退版本；其余值（格式不对、未知的早期或未来日期）在任何会话与鉴权处理之前返回 HTTP 400（`initialize` 与 `server/discover` 除外：前者在 body 里协商版本并按 §3.2 回退，较旧的客户端可能在 `initialize` 上就带自己的版本头；后者按 `_meta` 版本 pin 协商，用 JSON-RPC 错误回复不支持的 pin，带更新修订请求头来探测的客户端也照常拿到 discover 结果），body 为 `{ "error": { "code": "UNSUPPORTED_PROTOCOL_VERSION", "message": …, "supportedVersions": [ … ] } }`。这条依据的是 2025-06-18 起的 Streamable HTTP 传输规范（对无效或不支持的该头返回 400）；2026-07-28 的 transports 页未能核对。请求头不决定 modern/legacy；`server/discover` 另外校验 `_meta` 里的版本 pin。`server/discover` 的 `_meta` 版本 pin 不是 `2026-07-28` 时返回 JSON-RPC `-32600`，`data.supportedVersions` 带支持列表。`GET /mcp` 保持 SSE 通道；不需要时返回 405。

### 3.3 `tools/list`

返回 6 或 7 个工具，顺序固定：**有效声明** tasks 的客户端看不到 `wait_tasks`（6 个），其余客户端 7 个。有效声明 = 本次请求在 `_meta` 里声明了 `io.modelcontextprotocol/tasks`，且该客户端绑定的 `agent` 不是 `kiro`。完整顺序是 `run_script`、`search_tools`、`describe_tools`、`wait_tasks`、`report_problem`、`save_script`、`search_scripts`，有效声明时只去掉 `wait_tasks`。结果固定带 `resultType: "complete"`（与 `tools` 同级）；协议修订 `2026-07-28` 要求 modern 结果必须带该字段，缺省不再视为 complete。每个工具带：

- `description`：`run_script` 按本次请求可见的 MCP server 动态拼接，UTF-8 ≤2048 字节。静态部分只写工具做什么、`visibleTools`/`excludeTags` 的权限边界，用法与编排指向 MCP skill；`## MCP servers (server id, category, visible tool count)` 段每行 `<id>  [<category>]  <N> tools`，数字是该客户端当前可见/已发现的工具数，0 表示暂无可见工具；不打印 summary、工具名或 env 标签。固定核心与末尾 `Call` 与发现指引优先保留，server 行从列表尾部截断。其余工具一句话。可见 server 列表只在这一处，`instructions` 只留指针。
- `inputSchema`：见 §4
- `_meta: { "anthropic/alwaysLoad": true }`
- `annotations`：`run_script`、`report_problem` 与 `save_script` 不设；`search_tools`、`describe_tools`、`search_scripts` 设 `readOnlyHint: true`、`idempotentHint: true`；`wait_tasks`（仅无有效 tasks 声明的客户端可见）只设 `readOnlyHint: true`——它消费结果，重试返回 `ALREADY_CONSUMED` 而不是同一份结果，不能声称幂等
- 结果顶层带 `ttlMs: 0`、`cacheScope: "private"`：2026-07-28 的列表结果必须带缓存提示；工具可见性按 binding 与目录变化，不做客户端缓存

**方法表（v1）**：`server/discover`、`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/templates/list`、`resources/read`、`skills/list`、`skills/get`、`tasks/get`、`tasks/cancel`、`tasks/update`。除 legacy `initialize` 外，modern 结果都带 `resultType`；`ping` 返回 `{ "resultType": "complete" }`。`resources/*` 只发布本 server 的技能文件（见 §3.5），不支持 prompts/logging/subscriptions；`resources/directory/read` 不实现；未知方法 `-32601`；批量请求不支持。

### 3.4 `tools/call`

六或七种工具名（取决于客户端是否声明 tasks）。只有 `run_script` 可能返回 task；其余工具永远同步返回 `resultType: "complete"`。这些工具都是 MCP 顶层工具，不在 `run_script` 的 `tools` 对象里，脚本内不可调用；`run_script` 的 description 会写明发现类工具在脚本之外使用。`report_problem`、`save_script`、`search_scripts` 不占 eval 预算。

#### 同步结果

```json
{
  "jsonrpc": "2.0", "id": 2,
  "result": {
    "resultType": "complete",
    "content": [{ "type": "text", "text": "<repl-output eval=\"12\">...</repl-output>" }],
    "isError": false
  }
}
```

- 媒体（图片/PDF）作为额外 `content` 块追加，**不进 XML**。
- 不返回 `structuredContent`，不声明 `outputSchema`。
- 失败时 `isError: true`，`content[0].text` 仍是 `<repl-output>`，正文含 `<error>`。

#### 异步结果

判定逐请求读 `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`，再叠加客户端绑定的 `agent`：绝不向未声明 tasks 的客户端返回 `task`：

| 条件 | 返回 |
|---|---|
| 有效声明 tasks（请求已声明且 `agent` 不是 `kiro`），且 `async: true` | `CreateTaskResult`（`taskId` 由客户端轮询） |
| 其余 `async: true`（未声明，或 `agent = kiro`） | `resultType: "complete"`，带同一组 task 字段和 `content` |
| 有效声明 tasks，且 `async` 未传/false，且 `timeout > 30000` | `CreateTaskResult` |
| 其余 | 同步 `CallToolResult` |

两条异步路径在派发时都创建 MCP task，`taskId` 统一是客户端可见的 `t_...`；`wait_tasks` 与 `tasks/get` 都接收它。core 内部的 eval 任务 id 不再出现在任何客户端可见字段里。

`CreateTaskResult`：

```json
{
  "resultType": "task",
  "taskId": "t_01J...",
  "status": "working",
  "createdAt": "2026-11-18T06:00:00.000Z",
  "lastUpdatedAt": "2026-11-18T06:00:00.000Z",
  "ttlMs": 9000000,
  "pollIntervalMs": 500
}
```

不能消费 `task` 的客户端（Kiro，或本次请求未声明 tasks）拿到字段相同的 complete 结果：

```json
{
  "resultType": "complete",
  "taskId": "t_01J...",
  "status": "working",
  "createdAt": "2026-11-18T06:00:00.000Z",
  "lastUpdatedAt": "2026-11-18T06:00:00.000Z",
  "ttlMs": 9000000,
  "pollIntervalMs": 500,
  "content": [
    {
      "type": "text",
      "text": "<repl-output eval=\"7\" run=\"<uuid>\" async=\"true\" task=\"t_01J...\"></repl-output>"
    }
  ],
  "isError": false
}
```

`content` 不是可选装饰：`resultType: "complete"` 的 `CallToolResult` 必须带 `content`，Kiro 1.5.49 的 `decodeResult` 会按 `CallToolResult` 校验并拒绝缺字段的结果。`agent = kiro` 的绑定即使请求声明了 tasks，也走这一行：Kiro 不支持 tasks 扩展，返回 `task` 会被它判为不支持的结果类型。

`ttlMs` 是任务映射的进程安全保留期（9000000 ms），从创建时刻起算；脚本本身没有运行时长上限。

### 3.5 技能与 `resources`

server 通过 MCP Skills 扩展（`io.modelcontextprotocol/skills`）发布自己的使用说明，只服务内置的 `skills/zl-repl-server/SKILL.md`：不聚合上游 server 的技能，不做目录配置，`resources/directory/read` 不实现，扩展对象为空 `{}`。该扩展只属于 modern `server/discover`；legacy `initialize` 不声明。

构建把整个 `skills/` 目录复制到 `dist/skills/`；运行时从模块所在目录向上逐级查找 `<dir>/skills/zl-repl-server/SKILL.md`，找到即用。找不到时 catalog 为空：`skills/list` 返回空数组，`skills/get` 与 `resources/read` 一律 `-32602`，server 照常启动。

技能清单只由 `skills/list` 发布，`resources/list` 固定返回空数组：这里的每个文件都属于某个技能，再列一遍只会让客户端把同一批 URI 看到两次。文件内容仍按扩展规范用 `resources/read` 读，URI 取自 `skills/list` 的 `resources` 字段。

这些方法的结果都带 `resultType: "complete"`、`ttlMs: 300000`、`cacheScope: "public"`：

| 方法 | params | result |
|---|---|---|
| `skills/list` | 任意（忽略 `cursor`） | `{ "resultType", "skills": Skill[], "ttlMs", "cacheScope" }` |
| `skills/get` | `{ "uri": string }` | `{ "resultType", "skill": Skill, "ttlMs", "cacheScope" }` |
| `resources/list` | 任意 | `{ "resultType", "resources": [], "ttlMs", "cacheScope" }`（清单在 `skills/list`，这里不重复） |
| `resources/templates/list` | 任意 | `{ "resultType", "resourceTemplates": [], "ttlMs", "cacheScope" }`（不支持 URI 模板，返回空数组而不是 `-32601`） |
| `resources/read` | `{ "uri": string }` | `{ "resultType", "contents": [{ "uri", "mimeType", "text"?, "blob"? }], "ttlMs", "cacheScope" }` |

- `Skill`：`{ "uri", "frontmatter", "resources": [{ "uri", "digest", "size" }] }`。本 server 的唯一技能 uri 是 `skill://zl-repl-server/SKILL.md`；支持文件用 `skill://zl-repl-server/<相对路径>`。
- `frontmatter` 保留 SKILL.md 的全部字段（当前 `name`、`description`、`argument-hint`）。解析器只支持单行 `key: value` 标量（成对引号会被去掉）；出现缩进续行或多行/嵌套字段时报错，需要换 YAML 解析器。
- `resources` 是完整文件清单：SKILL.md 加目录内全部支持文件，递归扫描、跳过隐藏文件、SKILL.md 排第一。`digest` 为 `sha256:<64 位小写 hex>`，`size` 为原始字节数。构建会复制整个目录，所以清单必须覆盖目录内所有文件。
- `resources/read`：UTF-8 文本返回 `text`，非 UTF-8 返回 `blob`（base64）。`mimeType` 按扩展名：`.md` → `text/markdown`、`.json` → `application/json`、`.py` → `text/x-python`、`.sh` → `text/x-sh`、`.ts` → `text/typescript`；其余 UTF-8 用 `text/plain`，非 UTF-8 用 `application/octet-stream`。
- `uri` 缺失、空字符串或不是字符串：`skills/get` 与 `resources/read` 返回 `-32602`，消息为 `<method> requires a non-empty uri string`。
- `uri` 合法但不是本 server 服务的技能/资源：`skills/get` 返回 `-32602`（`No skill is served at <uri>`），`resources/read` 返回 `-32602`（`No resource is served at <uri>`）。`resources/directory/read` 仍是未知方法 `-32601`。

## 4. 工具 schema

### `run_script`

```json
{
  "type": "object",
  "properties": {
    "code": { "type": "string" },
    "scriptName": { "type": "string" },
    "scriptVersion": { "type": "integer", "minimum": 1 },
    "args": { "type": "object" },
    "activateOnSuccess": { "type": "boolean" },
    "timeout": {
      "type": "integer",
      "minimum": 1,
      "description": "Deadline in milliseconds, not seconds. Omit it for no deadline; values above the cap (600000 sync, 7200000 async) are clamped, not rejected."
    },
    "async": { "type": "boolean", "default": false },
    "workspace": { "type": "string" },
    "visibleTools": { "type": "array", "items": { "type": "string" } },
    "excludeTags": { "type": "array", "items": { "type": "string" } }
  },
  "additionalProperties": false
}
```

- `code`、`scriptName` 二者恰好给一个；都不给、给多个（含 `code` 与 `scriptName` 同给）或 `scriptName` 为空字符串返回 `INVALID_ARGUMENT`。`args`、`scriptVersion`、`activateOnSuccess` 只在脚本模式（`scriptName` 或 legacy `scriptId`）合法。
- `scriptId` 是系统生成的内部编号，不出现在 schema。旧客户端仍可传 `scriptId`（仅未被模型看到的隐藏兼容）：服务端在参数校验前把它剥离，只按 ID 执行；`scriptId` 与 `scriptName` 同传、或与 `code` 同传返回 `INVALID_ARGUMENT`。
- `scriptName` 按全局唯一名称解析为内部 `scriptId` 后继续执行：名称只用于定位，不做 ID/名称互相回退；名称不存在返回 `SCRIPT_NOT_FOUND`（消息带名称），解析后仍走与 ID 相同的状态、版本、权限与参数校验，审计与运行历史记录解析出的真实 `scriptId`，但工具 schema 与结果只出现名称。
- 脚本模式（`scriptName` 或 legacy `scriptId` 解析出的 id）：省略 `scriptVersion` 用 active 版本，没有 active 返回 `SCRIPT_NOT_ACTIVE`；`exact` 版本不接受参数，`parameterized` 版本按 `inputSchema` 校验 `args`；draft 只能显式带 `scriptVersion` 执行，任何调用方都可以测试；active 版本对全局开放。脚本库是全局命名空间，`workspace` 只决定执行会话，不参与脚本可见性。
- `activateOnSuccess` 目标版本必须是 draft；同步和异步都支持：成功 settle 时在写入 `script_runs` 的同一事务里激活，失败保持 draft；settle 时版本已非 draft（被并发激活/归档）则不改状态、执行结果仍正常返回并记录实际状态；激活不检查调用方是否为创建人。成功后该版本变为 active、旧 active 变为 superseded。
- `run_script` 每次执行都会归档到 `script_runs`（保留 90 天）：成功的 code 模式保存源码，脚本模式保存 `scriptId` / `scriptVersion` / `scriptMode` / `args`，并把 `args` 的 JSON 摘要写入 `args_preview`（上限 512 字符）；摘要先脱敏再截断，完整 `args` 仍按原文存 `args_json`（已知风险）。`eval_start` / `eval_end` / `async_dispatch` 的 `argsPreview` 同样是脱敏值；扫描到疑似密钥时另带 `secretWarnings`（按 `field` / `kind` / `severity` / `count` 聚合，不含原文），只作提示，不阻断执行。归档写失败只记日志，不回滚执行结果。
- `timeout`：可选，正整数毫秒；省略表示不设截止时间（同步与 `async: true` 相同），没有默认值。显式值超过 L2 上限时**钳到上限**而不是报错：同步 600000，`async: true` 7200000。单次同步执行切片仍受 L0（5s）保护，超时会终止该切片。0、负数或非有限值返回 `INVALID_ARGUMENT`。
- `workspace` 取 realpath 后参与执行会话 key：已绑定客户端按 `(binding, workspace)` 识别，跨传输会话复用；未绑定客户端（只在宽松模式下存在，严格模式拒绝，见 §2）按 `(请求作用域, workspace)` 识别，legacy 的作用域是 `Mcp-Session-Id`，modern 的是客户端键（§3.2），所以同一凭据、同一客户端名的 modern 请求跨请求共用执行会话。换 workspace 新建执行会话，变量与 `state` 不继承。
- `visibleTools` 内置工具用裸名，MCP 工具用 `<server>.<tool>`；只收窄，不放大。

**workspace 数量配额**：现代协议无传输会话，按 MCP 会话的 workspace 配额已移除；宽松模式下，未绑定客户端以请求作用域（legacy 传输 id，或 modern 客户端键）作为 owner 参与 binding 级配额，共用一个客户端键的 modern 客户端共用这一份配额；严格模式下配额只按 binding 计。

### `search_tools`

`tools/list` 每次请求生成该定义：`server` 的 `enum` 是本次请求可见的 MCP server id（含 idle / 0 工具 server，去重排序）；`category` / `tags.items` 的 `enum` 只含本次请求可见工具里实际存在的值（去重排序）。对应集合为空时属性保留但不给 `enum`。`tools/call` 用同一份定义校验，enum 外的值返回 `INVALID_ARGUMENT`。

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string", "maxLength": 200,
      "description": "Matches tool names, effective tags and descriptions. An empty query returns the server overview without server, or that group's tools with server."
    },
    "server": {
      "type": "string", "enum": ["<可见 MCP server id>"],
      "description": "Narrows results only; values must come from this schema's enum when present."
    },
    "category": {
      "type": "string", "enum": ["<可见分类>"],
      "description": "Narrows results only; values must come from this schema's enum when present."
    },
    "tags": {
      "type": "array", "items": { "type": "string", "enum": ["<可见标签>"] },
      "description": "Narrows results only; every tag must match (all-of); values must come from this schema's enum when present."
    },
    "max": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 }
  },
  "additionalProperties": false
}
```

- 空 `query` 未传 `server`：返回 server 概览，每项 `{ "name", "kind": "mcp", "server", "category?", "summary?", "tags?", "toolCount", "description" }`。
- 空 `query` 传 `server`：返回该 server 的 MCP 工具列表（仍受 `category`/`tags`/`max` 收窄），按规范名排序。
- 非空 `query`：先走 `tools_fts` 的 FTS5 MATCH（按 Han/字母数字连续片段分词，保留大小写与重复，最多取前 32 个 token，每个 token 加引号做前缀匹配并用 `OR` 连接，按 `bm25` 计分），再把 `query` 按空白切词、转小写后按固定小批（每批 16 个词）执行 LIKE 子串扫描并合并结果；LIKE 批次另带工具名与 `<server>.<tool>` 的精确等值条件，纯标点工具名（如 `+++`）由此可达。匹配字段为工具名、生效 description、生效 tags（tool tags 与 server tags 的并集）；display_name、server id、server summary 不参与关键词匹配。`server`/`category`/`tags` 只做结构化收窄，`tags` 是 all-of。
- 非空 `query` 的排序：先按 `scoreTool` 分数降序，再按 FTS `bm25` 升序（LIKE-only 命中没有 bm25，排在同分 FTS 命中之后），最后按规范名升序。精确名只通过 `scoreTool` 的 +10 得分体现，没有独立的精确名层级，因此 `max` 截断后的子集不保证与纯快照路径一致。空 `query` 仍走快照概览/列表。
- 非空 `query` 的已知限制：非 ASCII 字符的大小写折叠与变音符号等价不保证命中（LIKE 的 `lower()` 只折叠 ASCII）；server id 与 server summary 不作为匹配字段，纯 server id 查询（如 `pg-main`）本身不命中；但 server id 被分隔符拆出的普通词（如 `pg`、`main`）若同时出现在工具名/description/tags 中，工具仍会作为正常关键词命中。
- 结果项 `{ "name": "<server>.<tool>", "kind": "builtin"|"mcp", "server?", "category?", "summary?", "description?", "tags?" }`。
- 可见性：`allowed_servers` 只约束 MCP 工具（builtin 不受约束）；`allowed_tags` 对有效 tags 做 any-of 且同样约束 builtin；空列表表示全部不可见。

### `describe_tools`

```json
{
  "type": "object",
  "properties": {
    "names": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 10 }
  },
  "required": ["names"],
  "additionalProperties": false
}
```

返回 `{ "tools": [{ "name", "inputSchema" }] }`，按请求顺序返回全部 schema，不做字符预算截断。`names` 超过 10 个是参数校验失败（`INVALID_ARGUMENT`）。名字未知或对该客户端不可见时**不使整次调用失败**：已知工具的 schema 照常返回在 `tools`，未知名单放在 `unknown`；`result.isError` 仍为 `false`。

### `wait_tasks`

仅对无有效 tasks 声明的客户端暴露。有效声明了 tasks 的客户端调用它返回 `-32602`，应改用 `tasks/get`。

```json
{
  "type": "object",
  "properties": {
    "taskIds": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 600000, "default": 270000 }
  },
  "required": ["taskIds"],
  "additionalProperties": false
}
```

返回：

```json
{
  "ok": true,
  "timedOut": false,
  "events": [
    { "taskId": "t_01J...", "evalId": 7, "status": "completed",
      "result": "...", "stdout": "...", "elapsedMs": 480000 }
  ],
  "pending": 0
}
```

- `taskIds` 必填，1 个或多个，元素是 `run_script` 异步回执里的 `t_...`（不是 core 内部的 eval 任务 id）：只等这些任务，没有按 owner 全量收取的兜底，所以正常调用不会误取别人的任务。owner 是 `bindingId ?? mcpSessionId`：已绑定客户端跨传输会话、跨 workspace 可见（同一 binding 下的多个项目共用一个 owner，知道 `taskId` 即可收取，属有意决策，与 `tasks/get` 同作用域）；未绑定客户端（只在宽松模式下存在）随请求作用域隔离（legacy 为传输 id，modern 为客户端键）。
- 任一个 `taskId` 未知、已过期或属于其他 owner，整次调用返回工具层错误 `TASK_NOT_FOUND`、`isError: true`，不会走 gateway，也不会消耗其它结果。
- 事件里的 `taskId` 改写回对应的 `t_...`，`evalId` 仍是执行会话内的数字 id。
- 事件额外带 `runId`；脚本执行还带 `entryMode`、`scriptId`、`scriptVersion`、`scriptMode`、`argsPreview`（code 模式没有后五项）。`argsPreview` 是 `args` 的 JSON 摘要，上限 512 字符；完整参数只留在 `script_runs.args_json`。
- 结果消费一次；重复取返回 `ALREADY_CONSUMED`。
- 未知 id：`{ "ok": false, "error": { "code": "UNKNOWN_TASK", "unknownIds": [] } }`，同时 `isError: true`。
- `status`：`completed` / `failed` / `cancelled`。

### `report_problem`

依据 06 §3.1 的冻结 schema。它是第 5 个工具：调用形状是 `report_problem({...})`，不能用 `tools.` 前缀。所有顶层工具都不进入 `run_script` 的脚本工具面。

```json
{
  "type": "object",
  "properties": {
    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
    "detail": { "type": "string", "minLength": 1, "maxLength": 20000 },
    "severity": { "type": "string", "enum": ["low", "medium", "high", "critical"] },
    "context": { "type": "object", "additionalProperties": true }
  },
  "required": ["title", "detail", "severity"],
  "additionalProperties": false
}
```

- `title` / `detail` 按 trim 后的 Unicode 码点计数；`context` 的 8192 字节上限只在服务端强制。
- 成功返回 `{ "ok": true, "reportId": "rep_...", "duplicate": false }`；去重命中返回已有 id 且 `duplicate: true`。
- 永远同步返回，不参与 task 判定、不占 `run_script` 的调用预算。

### `save_script`

```json
{
  "type": "object",
  "properties": {
    "runId": { "type": "string" },
    "scriptName": { "type": "string" },
    "baseVersion": { "type": "integer", "minimum": 1 },
    "mode": { "type": "string", "enum": ["exact", "parameterized"] },
    "name": { "type": "string", "minLength": 1, "maxLength": 120 },
    "description": { "type": "string", "minLength": 1, "maxLength": 2000 },
    "tags": { "type": "array", "items": { "type": "string" }, "maxItems": 10 },
    "code": { "type": "string" },
    "inputSchema": { "type": "object" },
    "exampleArgs": { "type": "object" },
    "changelog": { "type": "string", "maxLength": 1000 }
  },
  "additionalProperties": false
}
```

- 创建（不带 `scriptName`）：`mode`、`name`、`description` 必填。`exact` 必须有 `runId`，来源执行必须成功、未过期且 `entry_mode='code'`；保存其原始代码为 active v1，零参数。`parameterized` 必须有 `code` 与 `inputSchema`，`runId` 可选（只作来源）；保存为 draft v1，不进入 `search_scripts`。
- 脚本名全局唯一，冲突返回 `SCRIPT_NAME_CONFLICT`；`workspace` 不再是脚本属性，所有 agent 都可创建全局脚本。`created_by` 记录创建人（调用方 `binding ?? mcp`），每个版本的 `created_by` 记录保存该版本的调用方；任何调用方都可以带 `scriptName` 更新任何脚本，创建人不变，不按创建人限制。
- 有 `scriptName` 即更新该脚本：`name` 是本次写入后的脚本名（可重命名），`scriptName` 只是目标脚本，二者可同时出现；`scriptName` 不存在返回 `SCRIPT_NOT_FOUND`，不执行。`scriptId` 是系统生成的内部编号，不出现在 schema；旧客户端传 `scriptId` 时服务端在校验前剥离并按 ID 更新，`scriptId` 与 `scriptName` 同传返回 `INVALID_ARGUMENT`。只传 `name` / `description` / `tags` 时直接改元数据、不产生版本；改 `code` / `inputSchema` 时必须带 `baseVersion`，新增 draft 版本，旧 active 不变；`baseVersion` 与最新版本不一致返回 `SCRIPT_VERSION_CONFLICT`。每个脚本的 `mode` 固定（以 `scripts.mode` 为准），切换 mode 返回 `SCRIPT_MODE_CONFLICT`，需要新脚本。`exact` 的创建与更新都必须给 `runId`（来源执行须成功、未过期且 `entry_mode='code'`），代码取自来源 run，提交 `code` 返回 `INVALID_ARGUMENT`，`inputSchema` / `exampleArgs` 只能为空对象或省略；该来源 `runId` 写入新版本的 `verified_run_id`。`parameterized` 的 `runId` 可选，只记来源。
- `inputSchema` 只支持 P1 子集：根 `type: "object"`，属性类型 `string` / `integer` / `boolean` / `object` / `array`，关键字 `enum` / `minLength` / `maxLength` / `minimum` / `maximum` / `minItems` / `maxItems` / `items`，根 `required` 与 `additionalProperties: false`；超出返回 `SCRIPT_INPUT_SCHEMA_INVALID`。未声明的参数一律拒绝。
- `parameterized` 保存时编译一次代码；语法错误或超过 1 MiB 返回 `SCRIPT_CODE_INVALID`。1 MiB 与 `/mcp` 请求体上限一致。
- 保存时对 `code` 与 `exampleArgs` 做密钥扫描；有发现时在返回值 `warnings` 中给出聚合结果（`field` / `kind` / `severity` / `count`，不含原文）。只告警：不拒绝保存、不改写代码、不阻断后续执行。
- 返回 `{ "scriptName", "version", "status", "activeVersion", "mode", "warnings" }`；`scriptId` 不出现在工具结果，内部与管理端接口仍使用它。成功与失败都会写一条 `script_saved` 审计事件（`ok`、`scriptId`、`version`、`mode`、`name`、`sourceRunId`、`error`；成功事件另带 `warnings`）。

### `search_scripts`

```json
{
  "type": "object",
  "properties": {
    "query": { "type": "string", "maxLength": 200 },
    "tags": { "type": "array", "items": { "type": "string" }, "maxItems": 10 },
    "limit": { "type": "integer", "minimum": 1, "maximum": 20, "default": 10 }
  },
  "additionalProperties": false
}
```

返回 `{ "scripts": [{ "scriptName", "description", "tags", "mode", "activeVersion", "inputSchema", "exampleArgs", "useCount", "lastUsedAt", "updatedAt" }] }`；工具结果不含 `scriptId`（管理端搜索接口仍返回内部 `scriptId` 与 `name`）。`mode` 来自 `scripts.mode`，同一脚本所有版本相同。只返回 active 脚本；draft / disabled / archived 不返回。非空 `query` 先走 `scripts_fts` 的 FTS5 MATCH（每个词加引号并做前缀匹配，按 `bm25` 排序，名称权重最高）；MATCH 无命中、非法或纯空白查询回退 LIKE，以保证中文中间子串仍能命中。空 `query` 按 `updated_at DESC` 列表。脚本库是全局命名空间，没有 workspace 过滤。

## 5. `instructions`

`instructions` 只有两行（≤400 字符）：一句定位，加一句指针「用法见 MCP skill，先 `skills/list`，再读它列出的文件」。

其余内容不在任何两处重复：脚本内调用、`Promise.all` 并行、结果与错误语义、异步任务都在技能正文（§3.5）；工具 description 只写工具做什么、权限边界和本次请求的数据；本次可见的 MCP server 列表只在 `run_script` 的 description（≤2KB，见 §3.3）。不支持技能扩展的客户端只能拿到 `instructions` 与工具 schema，完整指南需要用户在本地单独安装技能。

## 6. 任务方法

### `tasks/get`

返回完整 Task：`{ resultType: "complete", taskId, status, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs, runId?, scriptId?, scriptVersion?, scriptMode?, argsPreview?, result?, error? }`。

- `status`：`working | input_required | completed | failed | cancelled`
- `completed` 的 `result` 是 `CallToolResult` 形状
- 幂等读取，不消费 `wait_tasks` 队列
- 任务索引进程级，按 `binding` 校验归属；过期返回 `TASK_EXPIRED`

### `tasks/cancel`

请求 `{ taskId }`，空确认必须带 `{ "resultType": "complete" }`。脚本收到协作式中止；已结束的任务返回当前终态。

### `tasks/update`

不产生 `input_required`，空确认 `{ "resultType": "complete" }`；未知 key 忽略。

## 7. 结果信封

```xml
<repl-output eval="12" run="<uuid>" async="true" task="t_01J..." reset="1" restored="lastGood" truncated="1">
<log>...</log>
<result>...</result>
</repl-output>
```

- `eval`：执行会话内的 `evalId`
- `run`：本次执行的 `runId`（UUID v4），每次执行都不同；异步回执在派发时就有
- `async` / `task`：无有效 tasks 声明的客户端 `async: true` 的派发回执；`task` 是 MCP task id（`t_...`），与结果顶层的 `taskId` 相同。有效声明 tasks 时改为 `CreateTaskResult`，信封只出现在 `tasks/get` 的 `result.content` 里
- `reset="1"`：worker 重建后的第一条结果
- `restored`：`state` 恢复成功
- `truncated="1"`：服务端在返回前按 L5 上限截断字段/日志/媒体后置位。截断必须在 server 内先做——客户端再截断会让模型看到断裂的 JSON 片段（01 §8.1）；媒体超限的数量另由 `imagesOmitted` / `documentsOmitted` 体现
- 文本中的 `&`、`<`、`>` 转义
- 失败时出现 `<error>`；`<log>` 含 stdout 与 stderr
- `state` 序列化后超过 1 MiB 时无法保存，本次执行按失败返回（同步 `isError: true`，异步任务 `failed`），`<error>` 提示缩小 `state`；本次已发生的工具调用不回滚
- 内置工具 `Bash` 的 `stdout` 恰为 30000 字符时，上游很可能已静默截断，返回对象在原字段外多一个 `error`（启发式，可能误报）

## 8. 错误码

| code | 场景 |
|---|---|
| `INVALID_ARGUMENT` | schema 校验失败、timeout 非正整数、`describe_tools` 超过 10 个名字 |
| `WS_INVALID` | workspace 不存在或不是目录 |
| `CAPACITY_EXCEEDED` | 执行会话/绑定配额已满且无可淘汰 |
| `TASK_NOT_FOUND` | `wait_tasks` 的 `taskId` 未知、过期或属于其他 owner |
| `UNKNOWN_TASK` | `wait_tasks` 已解析到 MCP task，但对应 eval 任务不存在 |
| `ALREADY_CONSUMED` | 同一任务结果被二次收取 |
| `TASK_EXPIRED` | 任务超过 TTL |
| `MCP_QUEUE_FULL` | 第三方池的 binding 队列已满 |
| `MCP_CALL_TIMEOUT` | 单次 MCP 调用超时 |
| `MCP_SERVER_NOT_FOUND` | 目标第三方 server 不存在 |
| `MCP_SERVER_DISABLED` | 目标 server 已停用 |
| `MCP_SERVER_UNAVAILABLE` | 连接失败、进程退出或正在退役 |
| `MCP_TOOL_NOT_FOUND` | 目标工具不存在 |
| `MCP_TOOL_DISABLED` | 工具已停用 |
| `MCP_TOOL_ERROR` | 上游工具返回 `isError: true` |
| `MCP_PROTOCOL_ERROR` | 上游 JSON-RPC / transport 协议错误 |
| `MCP_SESSION_EXPIRED_RETRY` | 上游 HTTP 会话过期；可重连重试，不重放 |
| `MCP_CALL_CANCELLED` | 调用被取消（含发现扫描取消） |
| `MCP_CALL_FAILED` | core 工具桥的传输类调用失败 |
| `MCP_DISCOVERY_PREPARE_FAILED` | 懒加载预热（`search`）失败，业务调用未发出；`retryable` 取决于失败原因 |
| `MCP_DISCOVERY_TOOL_STALE` | 工具已不在最近一次扫描结果中；不可重试，需重新扫描 |
| `EXCLUSIVE_TIMEOUT` | `exclusive` 等待超过 30s |
| `REPORT_RATE_LIMITED` | `report_problem` 超过每 owner 的 1 小时 20 条上限；带 `retryAfterMs` |
| `REPORT_FAILED` | `report_problem` 落库失败 |
| `REPORT_UNAVAILABLE` | 服务未接线（只可能出现在测试） |
| `SCRIPT_RUN_NOT_FOUND` | `runId` 不存在或归档未写入 |
| `SCRIPT_RUN_NOT_SUCCESSFUL` | 来源执行失败或没有可复用代码 |
| `SCRIPT_RUN_EXPIRED` | 来源归档超过 90 天 |
| `SCRIPT_NOT_FOUND` | `scriptName` 没有对应脚本（legacy `scriptId` 不存在时同样返回） |
| `SCRIPT_VERSION_NOT_FOUND` | 版本不存在 |
| `SCRIPT_VERSION_NOT_DRAFT` | `activateOnSuccess` 目标不是 draft |
| `SCRIPT_VERSION_CONFLICT` | `baseVersion` 与最新版本不一致 |
| `SCRIPT_NAME_CONFLICT` | 脚本名已被占用（全局唯一） |
| `SCRIPT_ARGS_INVALID` | 参数不满足版本 `inputSchema` |
| `SCRIPT_DISABLED` / `SCRIPT_ARCHIVED` | 脚本或版本不可执行 |
| `SCRIPT_MODE_CONFLICT` | 更新版本试图改变脚本的 exact/parameterized 模式 |
| `SCRIPT_CODE_INVALID` | 代码语法错误或超过 1 MiB |
| `SCRIPT_INPUT_SCHEMA_INVALID` | `inputSchema` 超出 P1 子集 |
| `SCRIPT_NOT_ACTIVE` | 脚本没有 active 版本且未显式给 `scriptVersion` |
| `SCRIPT_FORBIDDEN` | 已弃用：0.10.0 起不再返回；此前表示非创建人更新脚本或测试 draft 版本。客户端遇到旧版本服务时仍可能收到 |

工具层错误一律 `isError: true`，正文是 `<repl-output>`；JSON-RPC 层只用于协议错误（未知方法、参数不是对象）。`describe_tools` 的 `unknown` 不是错误，`isError` 仍为 `false`。

**错误通道映射**：

| 场景 | 通道 |
|---|---|
| 路径不存在、Host 不允许、JSON 解析失败 | HTTP 400/403/404 |
| 未知方法、参数不是对象、批量请求 | JSON-RPC `-32601` / `-32602` / `-32600` |
| `WS_INVALID`、`CAPACITY_EXCEEDED`、`MCP_QUEUE_FULL`、`MCP_CALL_TIMEOUT`、`MCP_CALL_CANCELLED`、`MCP_DISCOVERY_PREPARE_FAILED`、`MCP_DISCOVERY_TOOL_STALE`、工具执行失败 | `CallToolResult` + `isError: true`，正文 `<repl-output><error>` |
| `tasks/get` 未知/过期 | JSON-RPC `-32602`，`data: { code: "TASK_NOT_FOUND" \| "TASK_EXPIRED" }` |
| 上游（第三方 MCP）返回 `CreateTaskResult` | 第一版不支持，工具层 `UPSTREAM_TASK_UNSUPPORTED` |

**命名两层，同时存在**：协议/模型层的规范名是 `<server>.<tool>`（`search_tools`、`describe_tools`、`visibleTools`）；脚本内访问器是 `tools.mcp.<server>.<tool>`。两者不互相替代。

**任务归属**：`owner = bindingId ?? mcpSessionId`，其中 `mcpSessionId` 是请求作用域。严格模式只放行已绑定客户端，owner 一律是 binding。绑定客户端按 binding 校验；以下未绑定的两种情况只出现在宽松模式：未绑定 legacy 客户端只能访问同一 `Mcp-Session-Id` 创建的任务，重连后旧任务不可见（返回 `TASK_NOT_FOUND`）；未绑定 modern 客户端按客户端键（§3.2）校验，同一凭据、同一客户端名的后续请求可以 `tasks/get` 到之前创建的任务，换凭据或换客户端名返回 `TASK_NOT_FOUND`。

**`DELETE /mcp`**：只作用于 legacy 传输会话，仍必须带 `Mcp-Session-Id`（缺失或空值 400 `MISSING_SESSION`，与 POST 把空值当作没带一致；未知 404）；modern 客户端没有可删的会话，它的执行会话和任务只按下面的空闲计时与 task TTL 回收。删除时只销毁该传输下**未绑定**的执行会话：取消其所有在飞 eval（task 状态 `cancelled`），终止 worker/serve，删除这些执行会话的 task store，返回 204；之后这些任务 `tasks/get` / `tasks/cancel` 返回 `TASK_NOT_FOUND`。已绑定客户端的执行会话与任务属于 binding，不随传输关闭销毁。审计 `exec_end.reason = "delete"`。

**空闲计时**：legacy 传输会话用 `lastRequestAt`（60min）；执行会话用 `lastEvalAt`（60min）；容量 LRU 淘汰看 `lastEvalAt`，且必须无在飞 eval 且超过 `evictIdleMs`（默认 5min）。`tasks/get` / `search_tools` 不更新 `lastEvalAt`。

**测试钩子（生产默认不变）**：`REPL_TEST_CLOCK` 注入可控时钟（task TTL、idle 回收）；`REPL_CAPACITY_*` 覆盖容量默认值。两者只在 `NODE_ENV !== "production"` 时生效。

## 9. 兼容性测试

`test/fixtures/mcp-probe/` 里的 fixture server 覆盖：

1. discover 形状与 `instructions`
2. 未声明 tasks 的客户端得到同步结果
3. 声明 tasks 且 `timeout > 30000` 得到 `CreateTaskResult`
4. `tasks/get` 轮询到 `completed`
5. `tasks/cancel` 返回 `resultType: "complete"`
6. 无有效 tasks 声明的客户端 `async: true` 得到 `resultType: "complete"` + 同一 `taskId`；有效声明的得到 `CreateTaskResult`
7. `wait_tasks` 按 `taskIds` 收取、事件里的 `taskId` 映射回 MCP id、二次收取、未知 id 返回 `TASK_NOT_FOUND`
8. `agent = kiro` 的绑定即使请求声明 tasks 也走 complete 路径，且 `tools/list` 仍暴露 `wait_tasks`
