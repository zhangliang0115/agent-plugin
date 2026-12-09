# 安装 MCP 客户端（mcp-client）

## DSH

本节的构建、打包和独立 DSH home 里的命令行安装已实测（2026-12-09，DSH 0.2.2-rc.5，macOS；0.3.0 与 mcp-ui 0.3.0 同装的无头验证见下文「用设置页管理」）。桌面版 `desktop` profile 的「添加插件」与设置页界面未实测，标注见各小节。

### 前置条件

- DSH 版本：`>= 0.2.2-rc.5`。
  - 设定 `<dsh>`：macOS 桌面版为 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`。如果 `command -v dsh` 有输出，用它的路径。
  - 检查：`"<dsh>" --version`，预期输出 `0.2.2-rc.5` 或更新的版本。
- Node：`>= 22.19`（检查：`node -v`）。pnpm：仓库锁定 `10.6.3`（检查：`pnpm -v`）。
- `<repo>` 是本仓库的绝对路径，用 `git rev-parse --show-toplevel` 在仓库内获取。
- 要连接的 MCP 服务器支持协议 2026-07-28。旧版服务器继续用 DSH 自带的 MCP 客户端。
- 版本配套：要在设置页「MCP」里管理本插件的服务器，同时装 mcp-ui `>= 0.3.0`。mcp-ui 0.2.x 看不到本插件的服务器；本插件 0.2.x 没有 `mcpClient` 服务，mcp-ui 0.3.0 只显示 mcp-manager 的服务器并提示没有检测到本插件。

### 构建与打包

在 `<repo>` 执行：

```bash
pnpm install
```

预期输出包含 `Done in`。

在 `<repo>/plugins/mcp-client/dsh` 执行：

```bash
pnpm run build
mkdir -p /tmp/mcp-client-pkg && pnpm pack --pack-destination /tmp/mcp-client-pkg
tar -tzf /tmp/mcp-client-pkg/zhangliang0115-mcp-client-dsh-0.3.0.tgz
```

预期：`tar` 列出 `package/dist/index.js`、`package/cordis.patch.yml`、`package/package.json`、`package/locale/en.json`、`package/locale/zh.json`、`package/icon.svg`。下文用 `<tgz>` 表示 `/tmp/mcp-client-pkg/zhangliang0115-mcp-client-dsh-0.3.0.tgz`。

### 安装到测试 profile（命令行）

`<profile>` 是测试用的名称，例如 `mcpc`，不能用 `desktop` 或 `web`。要完全不碰现有 profile，先设一个独立的 DSH home：`export DSH_HOME=/tmp/dsh-home-mcpc`（DSH 从环境变量 `DSH_HOME` 读取 profile 根目录）。

```bash
test -d "${DSH_HOME:-$HOME/.dsh}/profiles/<profile>" || "<dsh>" --profile <profile> --from-default-profile headless --dump-config > /dev/null
"<dsh>" plugin --profile <profile> add <tgz>
```

第一条只在 profile 不存在时运行，因为 `--from-default-profile` 会覆盖已有 profile。预期第二条输出 `+ @zhangliang0115/mcp-client-dsh 0.3.0`。

### 安装到桌面版（未实测）

在 DSH 桌面版插件页选「添加插件」，填 `<tgz>`，重启 DSH。桌面版的 `desktop` profile 由 Electron 独占，命令行不能检查它的组合树。

### 配置

编辑 `<profile>` 目录下的 `cordis.patch.yml`（`${DSH_HOME:-$HOME/.dsh}/profiles/<profile>/cordis.patch.yml`），在顶层数组里加一项。文件里只有 `[]` 一行时，先删掉这一行。

```yaml
- id: mcp-client
  name: '@zhangliang0115/mcp-client-dsh'
  config:
    servers:
      <name>:
        transport: streamable-http
        url: <url>
        headers:
          Authorization: !!js process.env.<TOKEN_ENV>
```

| 名称 | 是否必填 | 说明 | 取值方式 |
|---|---|---|---|
| `<name>` | 是 | 服务器名，工具名前缀 `mcp__<name>__` | `[A-Za-z0-9_-]{1,32}`；要接管 `mcp-manager` 里已有的服务器时用同一个名字 |
| `<url>` | 是 | MCP 端点 | 例如 repl-server 为 `http://localhost:8787/mcp` |
| `<TOKEN_ENV>` | 否 | 放 `Bearer <token>` 的环境变量名 | `!!js` 让 token 留在环境里，不写进文件；服务器不需要鉴权时删掉 `headers` |
| `toolCallTimeoutMs` | 否 | 每个请求的超时，默认 `120000` | 写在 `<name>` 下 |
| `listen`、`skills` | 否 | 默认 `true` | 写在 `config` 下 |

stdio 服务器把 `transport` 改为 `stdio`，用 `command`、`args`、`env`、`cwd` 代替 `url`、`headers`。

**值缺失时的行为**：`headers`、`env` 的某个值或 `args` 的某个元素没有值时（最常见的是 `!!js process.env.<TOKEN_ENV>` 而启动 DSH 的环境里没有 `<TOKEN_ENV>`），插件仍然激活，只跳过这一个服务器，其余服务器照常连接。日志里有一条 warn：

```text
mcp-client(<name>): skipped: servers.<name>.headers.Authorization: no value (for example an unset environment variable); this server is skipped
```

日志只写字段路径，不写值。在启动 DSH 的环境里设置该变量后重启 DSH（或修改这一项配置让它重新加载），这个服务器会连上。

每个服务器还可以写 `listen: false` 或 `skills: false`，只对这个服务器关闭 `subscriptions/listen` 或 MCP skills；不写时用插件级的 `listen`、`skills`（默认都是 `true`）。

#### 用设置页管理（mcp-ui 0.3.0，界面未实测）

装了 mcp-ui 0.3.0 后，设置页「MCP」分两区：「mcp-manager（DSH 自带客户端）」与「mcp-client（新协议）」。在后一区添加、编辑、删除、启停、重启、探测本插件的服务器，保存后立即生效，不用重启 DSH。

- 请求头与环境变量的值不显示，编辑时显示为 `••••••`，保持不变即保留原值（包括 `!!js process.env.X` 这类写法）。新值写成 `${env:<变量名>}`，保存为 `!!js process.env.<变量名>`，不把明文写进 `cordis.patch.yml`。
- `auth` 只填凭据名。
- 被跳过的服务器显示原因：mcp-manager 里同名或同一端点的服务器仍启用时，提示到 mcp-manager 区停用哪一条。

无头验证（2026-12-09，DSH 0.2.2-rc.5，独立 `DSH_HOME`，本插件 0.3.0 + mcp-ui 0.3.0 + code-mode 0.5.0 + 一个只用于验证的探针插件）：

- 服务 `mcpClient` 列出 4 个服务器：`fx`、`repl` 为 `connected`（协议 2026-07-28，各 2 个工具），`dup` 为 `skipped`（`conflict: { server: dupmgr, kind: endpoint }`），`gap` 为 `skipped`（`servers.gap.env.MISSING: no value`）。
- `ctx.settings.describe({ redactSecrets: true })` 的 `mcp-client` 命名空间不含 `env` 的值，`secrets` 为 `fx.env.FX_TOKEN set: true`、`gap.env.MISSING set: false`；报告与会话文件里检索令牌值无命中。
- `ctx.settings.mutate('mcp-client', …)` 新增服务器 `late`，658 ms 后 `connected`；再写 `enabled: false` 后为 `disabled`、工具注销；写入后 `cordis.patch.yml` 里 `FX_TOKEN: !!js process.env.MCPUI_TOKEN` 原样保留。

#### OAuth（不需要浏览器，可选）（对真实授权服务器已测，DSH 桌面版内未实测）

实测范围：2026-12-09 用第三方授权服务器 oidc-provider 9.16.1，在 DSH 自带的 Node v24.21.0 下运行打包产物。`client-credentials`、`private-key-jwt` ES256 的首次调用与令牌过期后重新取令牌通过，`private-key-jwt` RS256 只测了首次调用，`static-jwt` 过期后不能重新取令牌（见下）。DSH 桌面版和 DSH 会话里连真实的 OAuth 服务器都没有测过。

服务器要求 OAuth、且客户端已在授权服务器上预先注册时，在 `<name>` 下加 `auth`，并删掉 `headers` 里的 `Authorization`（两者同时写会被拒绝）。下面三种写法选一种：

```yaml
        auth:
          type: client-credentials
          clientId: <client_id>
          issuer: <issuer>
          clientSecretRef: <SECRET_NAME>
```

```yaml
        auth:
          type: private-key-jwt
          clientId: <client_id>
          issuer: <issuer>
          privateKeyRef: <KEY_NAME>
          algorithm: ES256
```

```yaml
        auth:
          type: static-jwt
          clientId: <client_id>
          issuer: <issuer>
          assertionRef: <ASSERTION_NAME>
```

| 名称 | 说明 | 取值方式 |
|---|---|---|
| `<client_id>` | 预先注册的 OAuth 客户端 id | 授权服务器管理员提供 |
| `<issuer>` | 授权服务器的 `issuer` | 打开 `<url 的源>/.well-known/oauth-protected-resource`，取 `authorization_servers` 的值，再打开 `<该值>/.well-known/oauth-authorization-server`，取 `issuer`；授权服务器的 `grant_types_supported` 必须含 `client_credentials` |
| `<SECRET_NAME>`、`<KEY_NAME>`、`<ASSERTION_NAME>` | 凭据名，不是值 | `[A-Za-z_][A-Za-z0-9_]*`，例如 `MYSERVER_CLIENT_SECRET` |
| `scope` | 可选，申请的 scope | 写在 `auth` 下 |
| `algorithm` | 私钥算法 | `RS256`、`ES256` 等，与私钥类型一致 |

**预签断言（`static-jwt`）在要求断言只能使用一次的授权服务器上，令牌过期后无法再取新令牌，长期运行请用 `private-key-jwt`。** 实测依据：2026-12-09 对第三方授权服务器 oidc-provider 9.16.1，令牌过期后的第二次取令牌被拒绝，授权服务器记录 `invalid_client: client assertion tokens must only be used once`，工具调用返回 `client authentication failed`。遇到这种情况时，换一个新签的断言（凭据值更新后插件会重连），或改用 `private-key-jwt`。

把值存进 DSH 凭据，不写进 `cordis.patch.yml`。任选一种：

- 写进 `${DSH_HOME:-$HOME/.dsh}/.env`，一行一个，例如 `MYSERVER_CLIENT_SECRET=<值>`。PEM 私钥可以写成一行，换行处写成两个字符 `\n`。
- 在启动 DSH 的进程环境里导出同名变量。

profile 没有加载凭据服务时，插件只读进程环境变量。改了凭据值后插件会自动重连该服务器。

**同一个服务器不能同时由 `mcp-manager` 和本插件连接。** `mcp-manager` 里已启用的同名或同一端点的服务器，本插件会跳过并在日志里写 `mcp-client(<name>): not connected: ...`；设置页的 mcp-client 区显示「已跳过」与原因。要切到本插件，先在设置页「MCP」的 mcp-manager 区停用该服务器。

### 验证

在 `<repo>/plugins/mcp-client/core` 与 `<repo>/plugins/mcp-client/dsh` 各执行：

```bash
pnpm test
```

预期输出都包含 `ℹ fail 0`。

检查组合树：

```bash
"<dsh>" --profile <profile> --dump-config | grep -n -A3 "id: mcp-client"
```

预期：有 `- id: mcp-client` 与 `name: '@zhangliang0115/mcp-client-dsh'` 两行，下面是 `config.servers`。

真实会话（需要 profile 里配置好可用的模型；headless 模板默认用 DeepSeek 官方 API）：

```bash
"<dsh>" --profile <profile> --json "List every tool whose name starts with mcp__<name>__ and every skill whose name starts with <name>-." > /tmp/mcpc.jsonl
grep -o 'mcp__<name>__[A-Za-z0-9_-]*' /tmp/mcpc.jsonl | sort -u
```

预期：列出服务器的工具名；服务器提供 MCP skills 时，模型的回答里有 `<name>-<skill>` 形式的 skill 名。

### 卸载

```bash
"<dsh>" plugin --profile <profile> remove @zhangliang0115/mcp-client-dsh
```

然后删掉 `cordis.patch.yml` 里 `id: mcp-client` 那一项。用了独立 DSH home 的，直接删除该目录即可。

### 常见问题

- 日志 `mcp-client(<name>): not connected: mcp-manager already runs ...` → `mcp-manager` 里同名或同一端点的服务器仍启用。在设置页停用它，本插件会自动连接。
- 日志 `connect failed (...)` 并不断重试 → 服务器没有提供 2026-07-28（`server/discover` 的 `supportedVersions` 不含它），或鉴权失败（401）。鉴权失败时检查 `<TOKEN_ENV>` 是否在启动 DSH 的进程环境里。
- 日志 `mcp-client(<name>): skipped: servers.<name>.<字段>: no value ...` → 该字段引用的环境变量没有设置（见「配置」的「值缺失时的行为」），只有这个服务器被跳过。设置变量后重启 DSH。
- 日志 `credential "<名字>" is not configured` → `auth` 里引用的凭据名没有值。按上文「OAuth」把值写进 DSH home 的 `.env` 或进程环境。
- 日志 `the authorization server rejected the client credentials (invalid_client); not retrying until credential "<名字>" changes or this entry changes` → 客户端密钥、私钥或断言不对，或客户端没有 `client_credentials` 权限（`unauthorized_client`）。插件停止重试，不再向授权服务器发送这组凭据。改正凭据值（DSH 凭据存储会发出更新事件）或改这一项配置后会自动重连；只改了进程环境变量、DSH 收不到更新事件时，需要重启 DSH。日志里的凭据已替换为 `[redacted]`。
- 日志 `Authorization server mismatch` → `issuer` 与服务器宣称的授权服务器不一致；按上表重新取 `issuer`。
- 日志 `servers.<name>.auth...` → 配置字段写错：字段不属于所选 `type`、缺必填字段，或 `*Ref` 里写成了值而不是名字。
- `--dump-config` 报 YAML 解析错误，指向 `- id: mcp-client` → 文件里还留着 `[]` 一行。
- 工具出现但 skill 没有出现 → 服务器没有声明 `io.modelcontextprotocol/skills`，或 profile 没有挂载 `dsh-skill`，或这个服务器写了 `skills: false`。
- 设置页没有 mcp-client 区，提示「没有检测到 mcp-client 插件」→ 本插件没有激活或版本低于 0.3.0。用上文 `--dump-config` 检查行是否存在，再看日志里有没有激活失败。
