# 0012 设置页同时管理 mcp-client：跨插件状态服务、来源标签、配置留在 mcp-client

- 状态：已接受
- 日期：2026-12-09

## 背景

mcp-ui（ADR 0006）只管理 DSH 自带 `mcp-manager` 的服务器。mcp-client（ADR 0011）有自己的 `servers` 配置（profile 行 id `mcp-client`），设置页看不到也改不了，工具开关也没有入口：mcp-ui 的工具流只按 mcp-manager 的服务器名前缀归属工具。用户把 `repl` 迁到 mcp-client 后，设置页只显示 mcp-manager 里被停用的那条。需求：一个页面可视化管理两类服务器，保留逐工具的并行与启用开关（issue #16 第 2 项）。

宿主事实（`docs/hosts/dsh.md`「设置读写与 secret（rc.5）」）：

- mcp-client 的 `servers` 已是 volatile，设置命名空间 `mcp-client` 可读写；只改 volatile 字段时 Loader 发 `loader/volatile-update`，不重载插件，mcp-client 的 `reconcile` 只重连变化的服务器。
- 非 volatile 字段不进设置命名空间，写它会被拒。
- 远程设置读取给的是求值后的配置，只去掉 `role('secret')` 字段；整条写回会丢掉被去掉的值、或把 `!!js` 变成明文。逐路径 `mutate` 不碰的字段原样保留，`{ __jsExpr }` 落盘为 `!!js`。
- Cordis 4.1.0 不支持 optional inject（ADR 0006）。

## 决策

1. **配置仍存放在 mcp-client 自己的行里**，页面经 `ctx.remote.settings.mutate('mcp-client', ops, revision)` 写。不在 mcp-ui 另存一份，不搬进 mcp-manager。
2. **mcp-client 提供服务 `mcpClient`**（契约在 `plugins/mcp-client/core/src/service.ts`，宿主无关）：`list()`、`restart(name)`、`probe(name)`，状态变化发事件 `mcp-client/status`。状态取值 `disabled`、`invalid`、`skipped`（缺值或 mcp-manager 冲突，冲突带 `server` 与 `kind`）、`connecting`、`retrying`、`connected`、`auth-rejected`。`reason`、`lastError` 去掉配置里的 headers、env 值。adapter 只做注册：在等首批连接前 `ctx.provide`。
3. **mcp-ui 每次 `ctx.get('mcpClient')`，不声明依赖**，订阅 `mcp-client/status`；服务缺失或形状不对时 mcp-client 部分为空。浏览器到 mcp-client 的动作（重启、探测）走 mcp-ui 自己的远程命名空间 `mcpTools` 新增的两个直接方法，mcp-client 保持没有界面代码。
4. **来源标签**：`mcpTools.watch` 的每一行带 `source`（`mcp-manager` | `mcp-client`），页面分两区，行键为 `来源:名字`。mcp-client 的行按它报告的工具全名认领工具，mcp-manager 的行按前缀认领其余工具，所以 mcp-manager 里停用的同名条目不会抢走工具。
5. **敏感值**：mcp-client 的 `headers`、`env` 值标 `role('secret')`，浏览器只拿到键名与是否有值。页面编辑按字段逐条写，未改的 secret 不发送；新值写 `${env:NAME}` 时存成 `!!js process.env.NAME`。`auth` 只收凭据名（ADR 0011 第 10 条）。
6. **`listen`、`skills` 下放到每个服务器条目**，插件级的值作为默认。条目字段在 volatile 的 `servers` 里，改了进条目键，沿用已有的重连逻辑。插件级字段不改成 volatile。
7. **条目规则只有一份**：mcp-client core 增加子路径 `@zhangliang0115/mcp-client-core/entry`（不加载 MCP SDK 与 Node 内置模块），mcp-ui core 以 workspace 依赖引用它校验表单，mcp-ui 的 dsh 以 type-only 方式引用服务契约。浏览器 bundle 由 esbuild 打进这部分代码。写入期 mcp-client 不加 `internal/config` 业务校验：激活时同一钩子也会运行，加了会让一个坏条目挡住整个插件，与 0.2.2「缺值只跳过该服务器」的决定冲突；手写的坏条目在服务里显示为 `invalid`。
8. **工具开关不改 code-mode**：并行与禁用都按工具全名判断（code-mode `executor.ts:201-203` 只在工具未声明 `isConcurrencySafe` 时套名单；`tools/pre-execute` 按 `call.name` 拒绝），mcp-client 注册的定义不声明 `isConcurrencySafe`，名字与自带客户端相同。
9. **版本配套**：mcp-ui 0.3.0 单独可用（只有 mcp-manager 区）；mcp-client 区需要 mcp-client `>= 0.3.0`。

## 后果

- 好：一个页面管理两类服务器，改动即时生效；令牌不进浏览器，`!!js` 写法在编辑后保留；用户的 `repl` 场景（mcp-manager 停用、mcp-client 连接）在两边卡片都说清楚。
- 坏：mcp-ui 依赖 mcp-client core 的源码子路径（仓库内 workspace 依赖），两个插件要一起发版；`mcpTools` 远程描述文件仍是手写的，新增了两个直接方法，只在宿主侧与测试里验证，桌面版浏览器端未实测。
- mcp-manager 的同类泄露不在本次范围：它的 schema 没有 secret 标记，页面拿到求值后的 env、headers，编辑整条写回会把 `!!js` 写成明文。已记入报告，未改。
- 跟进：桌面版界面验收；mcp-manager 侧的 secret 处理需要上游 schema 或页面改为逐字段写，另行决定。

## 验证（2026-12-09，DSH 0.2.2-rc.5 无头，独立 DSH_HOME）

- 服务与流：`mcpClient.list()` 给出 4 个服务器（2 个 connected、1 个端点冲突 skipped、1 个缺值 skipped）；`mcpTools.watch` 6 行，来源标签与工具归属正确。
- 热生效：`settings.mutate` 新增服务器 658 ms 后 connected，再停用后工具注销；`!!js` 原样保留；describe 不含 env 值，令牌在报告与会话文件里检索无命中。
- 工具开关：并行名单里的 mcp-client 工具两次并发 1515 ms，不在名单里的 3009 ms；被禁用的 mcp-client 工具得到拒绝文本。

## 备选方案

- **mcp-ui 直接读写 profile 的 `cordis.patch.yml`**：绕过设置服务的 revision 与校验，与 DSH 的配置编辑器并发写同一文件。不选。
- **把 mcp-client 的服务器登记进 mcp-manager（`ctx.mcpManager.register`）**：仍由自带客户端连接（ADR 0011 备选），解决不了协议问题。不选。
- **mcp-client 自己出一个 typert remote**：第三方 remote 的挂载方式只在 mcp-ui 上实测过；两个包各挂一套，浏览器端要多等一个命名空间。不选。
- **插件级 `listen`、`skills` 改成 volatile**：需要另写「listen 变了怎么重连、skills 变了怎么重注册」；条目级覆盖复用已有逻辑。不选。
- **沿用显示层遮罩**：值仍到浏览器，整条写回会丢失或明文化 `!!js`。不选。
- **契约放进 `packages/portable`**：这是 mcp-client 自己的配置规则与服务，不是宿主中立的跨插件契约；改 portable 需要另行确认。不选。
