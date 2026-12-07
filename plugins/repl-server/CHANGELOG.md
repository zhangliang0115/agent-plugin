# 变更记录

## 0.11.0（2026-12-07）
### 变更（行为变更，收紧权限）
- 对齐 MCP 2026-07-28 规范：modern 请求（先发 `server/discover`）不再签发或依赖 `Mcp-Session-Id`；legacy 客户端（走 `initialize`）的会话头行为不变。`MCP-Protocol-Version` 头出现但不是已发布修订时返回 400（`server/discover` 与 `initialize` 不检查）。`tasks/list` 无残留引用。
- 严格鉴权（`--strict-auth`）下，没有绑定的 OAuth token 返回 403（`unbound_client`），提示先绑定客户端；严格模式放行的请求都有 binding，任务按 binding、执行会话按 binding 加 workspace 归属。宽松模式（本地无授权）保持原行为：未绑定客户端按「凭据加自报 `clientInfo.name`」派生归属键，同名客户端共享状态，只面向回环部署。
- OAuth 授权页的客户端绑定改为必选：必须从下拉里选一个绑定才能授权，缺失或不存在的绑定在服务端被拒绝，不签发授权码。此前允许不选，已签发的未绑定 token 不迁移（严格模式下返回 403）。
- OAuth 的 `/register`、`/authorize`、`/token` 只接受回环对端（按 TCP 对端地址判断，不看 `Host` 头）；授权页提交要求同源 `Origin` 与随页面下发、绑定该客户端、10 分钟有效的 CSRF 令牌；动态注册的回调地址只接受 https 或回环 http。只支持自定义 scheme 回调的客户端不能动态注册，改用 client token。
### 修复
- 未鉴权的 `initialize` 不再先创建会话；legacy 会话注册表加上限 1024，超限返回 503。
- 协议帧的请求与响应按服务端生成的请求序号配对，不再按客户端 JSON-RPC id 配对。
- `DELETE /mcp` 对空的 `Mcp-Session-Id` 与 POST 一致，视为缺失，返回 400。
- 管理端会话活动记录不再写 modern 请求的派生键。
### 已知限制
- Claude Code 收到 403 后是否重走授权，未实测。
- 会话上限与授权令牌上限（256）为全局共享，宽松模式下本机进程可以占满，空闲会话 60 分钟回收。
- 授权页的回环、同源和 CSRF 只挡远端与跨站请求，本机进程仍可自取令牌提交。

## 0.10.0（2026-12-04）
### 变更（行为变更，放宽权限）
- 脚本库不再按创建人限制：任何客户端都可以更新（`save_script` 带 `scriptName`）、激活（含 `activateOnSuccess`）、测试 draft 任何脚本。此前其他客户端保存他人创建脚本的新版本会得到 `SCRIPT_FORBIDDEN`，造成多会话维护同一批脚本时被阻塞。
- `scripts.created_by` 仍记录创建人且不变，`script_versions.created_by` 记录保存各版本的客户端，保存与激活的追溯方式不变。
- 错误码 `SCRIPT_FORBIDDEN` 已弃用，服务端不再返回；文档保留该码，供客户端兼容旧版本服务。`activationSkipped: "forbidden"` 同时移除。
- 未改动：`wait_tasks` 等任务按所属客户端隔离、工具可见性、密钥扫描、workspace 配额。

## 0.9.0（2026-12-03）
### 新增
- 管理端请求记录新增「执行方式」列：响应的 `resultType` 为 `task`、以及 `tasks/get` / `tasks/cancel` 显示「异步」，`complete` 显示「同步」，缺失显示 `—`。
### 修复
- `run_script` 同时提供 `code` 与 `scriptName` 时提示二者互斥；两者都缺失时才提示必填；`scriptName` 为空字符串明确报错，不再被 `code` 模式静默忽略。

## 0.8.0（2026-11-28）
### 变更（行为变更）
- `state` 序列化后超过 1 MiB 时，这次执行按失败返回（同步 `isError: true`，`async: true` 任务为 `failed`），错误信息提示缩小 `state`；本次已发生的工具调用不回滚。此前这种情况脚本显示成功，但 `state` 没有保存，下次 worker 重启还会静默恢复上一份旧快照。
- 内置工具 `Bash` 的 `stdout` 恰为 30000 字符时，返回对象在原字段（`stdout`、`stderr`、`exitCode` 等）之外多一个 `error`，提示上游很可能已截断。这是对上游实现细节的启发式判断，恰好 30000 字符的真实输出会被误报；上游提供截断标记后应改用标记。
### 新增
- 管理端图片缩略图设最小 64x64（像素保持清晰）并在图下加说明行「图片 N · 类型 · 大小」，1x1 这类极小图不再看起来像没渲染。

## 0.7.1（2026-11-28）
### 修复
- 0.7.0 的发布包里 `dist/web` 是 0.6.0 的旧前端（发布时漏了 web 构建），导致图片直显、点击放大、协议帧看图、≤1 MiB 自动加载在 0.7.0 里没有生效；服务端部分（`/logs/media`、`media` 字段）是新的。0.7.1 重新构建 web 后打包，功能以 0.7.0 条目的描述为准。

## 0.7.0（2026-11-28）
### 新增
- 管理端图片直显：写日志时把工具结果和协议帧里的图片、PDF 解码后按 sha256 存入 `payload/<日期>/media/`（同图去重），事件行新增 `media: [{sha256, mediaType, bytes}]`；新增只读接口 `GET /admin/api/logs/media?sha=&date=`。请求详情与「监控 / 请求记录 / 协议帧」直接显示缩略图，不再依赖「加载全文」，也不受 5 MB 渲染上限限制；点击缩略图可放大并在同一条记录的多张图之间切换。协议帧的脱敏格式（`{mimeType, bytes, sha256}`）不变。
- 外置正文 ≤ 1 MiB 时打开即自动加载，不再需要点「加载全文」；更大的保留按钮，> 5 MB 仍只提供下载。
### 注意
- 媒体文件不设单文件上限，占用计入 `log/` 的 2 GiB 预算，随 `payload/<日期>` 按天清理。0.7.0 之前写入的旧记录没有 `media` 字段，协议帧里看不到图。

## 0.6.0（2026-11-28）
### 新增
- 管理端请求详情：工具结果里的 `images` / `documents` 不再显示成 base64 长串，改为在「结构化」视图上方渲染缩略图（点击新标签页看大图）和 PDF 下载链接，JSON 树里只留 `mediaType` 与字节数。「原始报文」模式与协议帧脱敏（`{mimeType, bytes, sha256}`）保持不变。

## 0.5.0（2026-11-28）
### 新增
- 脚本沙箱新增 7 个纯数据全局：`URL`、`URLSearchParams`、`TextEncoder`、`TextDecoder`、`structuredClone`、`atob`、`btoa`，取自宿主 realm。`fetch`、`Buffer`、`process` 仍不提供，所有副作用继续走 `tools`。注意这些类来自宿主，与宿主返回的同名类对象做 `instanceof` 可能不一致。
### 变更
- skill 调用示例改为 `const { Read, mcp } = tools` 解构写法，并列出沙箱全局清单；server id 带连字符时用 `mcp['gitlab-a']`。

## 0.4.1（2026-11-27）
### 修复
- 服务端编辑抽屉加宽到 820px，env/header 键值行重排列宽（键名 260px 起），长键名不再被截断；三个控件统一为默认高度，修复「密钥引用」下拉与输入框上下不对齐。

## 0.4.0（2026-11-27）
### 新增
- 管理端 server 的 env/header 支持字面量：每项可选「普通值」或「密钥引用」，普通值作为配置直接保存，非敏感值（安装路径等）不再被强制写进密钥库。`ServerView` 新增 `envLiterals`/`headerLiterals` 返回字面量，`$secret` 的值仍不离开进程；密钥引用名可在编辑表单里改。
- AI 生成配置允许非敏感字面量：草稿的 `env`/`headers` 接受字符串值（命中凭据扫描仍返回 422 `AI_SECRET_LITERAL`），凭据继续用 `{"$secret":"NAME"}` 并登记在 `envKeys`/`headerKeys`；同一个键两者都出现返回 422。`PROMPT_VERSION` 升到 10。
### 变更
- 工具 description 精简为「做什么 + 权限边界 + 本次请求的数据」，用法与编排交给 MCP skill：`tools/list` 的 7 个工具定义 6577B → 4356B，其中描述文本 3150B → 630B；`search_tools` 的过滤语义移到 schema 字段说明。

## 0.3.5（2026-11-27）
### 变更
- `instructions` 精简为两行（约 190 字符）：只保留一句定位和「用法见 MCP skill」的指针。执行模型、`Promise.all` 并行、结果与错误语义、异步任务等细节只留在技能正文和工具 description 里，不再两处重复。不支持技能扩展的客户端需要在本地单独安装技能。

## 0.3.4（2026-11-27）
### 变更
- `resources/list` 固定返回空数组：技能清单统一由 `skills/list` 发布，同一批 URI 不再在两处重复出现。文件内容仍按扩展规范用 `resources/read` 读取，URI 取自 `skills/list` 的 `resources` 字段。

## 0.3.3（2026-11-27）
### 修复
- 新增 `resources/templates/list`，返回空的 `resourceTemplates`。此前该方法落到 `-32601`，server 声明了 resources 能力却不响应模板列表，Kiro 等客户端会记一条错误。

## 0.3.2（2026-11-27）
### 修复
- 管理端侧边栏的版本号不再写死，改为从 `/health` 读取，跟随实际运行的二进制；此前一直显示构建时手写的 v0.2.0。

## 0.3.1（2026-11-27）
### 变更
- 插件启动器修复：健康检查比对 `version`，与插件版本不一致时停掉占用端口的旧进程再起新的（只针对 LISTEN 进程，不再误伤连着管理端的浏览器）；下载改为优先 `curl`，走系统代理，node fetch 作兜底；启动等待从 8s 提到 20s。

## 0.3.0（2026-11-27）
### 新增
- 本地 OAuth 2.1 授权服务器（`docs/protocol.md` §2.1）：`/.well-known/oauth-protected-resource`、`/.well-known/oauth-authorization-server`、`/register`（动态注册）、`/authorize`（授权页）、`/token`（授权码 + PKCE S256、refresh 轮换）；`/mcp` 的 401 带 `resource_metadata`，MCP 客户端可以自动发现并完成授权。授权页可从 `client_bindings` 选择归属，token 继承完整绑定配置；选择不绑定时为 `unbound`。
- OAuth 授权持久化（`oauth_authorizations`，schema v11）：token 在服务重启后仍有效，access 与 refresh 均为 365 天；管理端 `GET /admin/api/clients` 的 `oauthAuthorizations` 字段列出在线授权的客户端、绑定与到期时间。
- MCP Skills 扩展（`io.modelcontextprotocol/skills`）：`server/discover` 声明 `resources` 与 skills 扩展，新增 `skills/list`、`skills/get`、`resources/list`、`resources/read` 发布内置 `skills/zl-repl-server/SKILL.md`（完整文件清单、sha256 摘要、5 分钟公共缓存）；构建把 `skills/` 复制到 `dist/skills/`，legacy `initialize` 的 capabilities 不变。
- 文档校验脚本：`pnpm docs:check` 校验版本副本（7 处）、`docs/protocol.md` 的数值（7 类事实，直接读运行时常量，正则失配也算失败）与 `docs/admin-api.md` 的端点表（根段级双向比对 `server/src/admin/*.ts`）；`pnpm docs:version` 按 `plugin.meta.json` 回写全部副本。
- `docs/admin-api.md`：管理端 `/admin/api/*` 的 L1 契约，从设计 03 §四、06 §五 抽出（鉴权、59 条端点总表、请求/响应形状、生效时机、SSE、审计查询、报告与告警端点、HTTP 错误码）；同时补上代码已服务但原表缺的 `/csrf`、`/session`、`/tags`、`/categories`。
- `core/src/version.ts` 改为由 `server/scripts/version.ts` 生成，`VERSION` 不再有第二处字面量。
- `tools/list` 刷新按「上游缺席即 stale」标记：新增 `markAbsentToolsStale()`，每次成功刷新把该 server 未返回的行置 `stale=1`，返回的行由 `upsertTool` 置 0，`stale_override` 不变（设计 03 §5.1、07 §1.2）。
- 连接池客户端 `listTools` 跟随 `nextCursor` 拉全分页（上限 100 页，重复 cursor 视为协议错误），让「缺席」判断有完整基准。
- 异步任务审计补齐 `async_dispatch`（`evalTaskId`/`evalId`/`ttlMs`/`exec`/身份）与 `task_cancel`（`by`/`honoured`）；binding 删除与传输销毁取消任务时也记 `task_cancel`（设计 02 §5.3）。
- `reports` 表保留策略：90 天 / 10000 行，只清 `closed` 且告警不在 `pending`/`sending` 的行，随生命周期 sweep 每小时执行（设计 06 §十 #3）。
- 显式 `timeout` 增加 L2 上限：同步 600s、异步 7200s，超出钳到上限；省略仍表示不设截止。
### 变更
- 分发方式改为 GitHub Release：`server/scripts/release.mjs` 把 `dist` 打成 `repl-server-<版本>.tar.gz` 并上传同名 `.sha256`，tag 为 `v<server 版本>`。Claude Code 插件（learn-ai 的 `cc-plugins/repl-server`）首次启动时下载并校验该资产，删掉了写死的本机仓库路径，换机器后无需本地构建。
- 异步派发统一使用 MCP task id：`run_script` 的所有异步路径都创建 MCP task，`wait_tasks` 的 `taskIds` 元素改为传 `t_...`（原为 core 的 eval 任务 id），事件里的 `taskId` 也映射回对应的 `t_...`；core 的 eval 任务 id 不再出现在客户端可见字段里。
- 有效声明 MCP tasks 的客户端（请求声明且 binding 的 `agent` 不是 `kiro`），`run_script({ async: true })` 返回 `CreateTaskResult`，由客户端自己 `tasks/get` 轮询；其余客户端得到字段相同的 `resultType: "complete"` 结果（含 `content`），用 `wait_tasks` 收取。`wait_tasks` 只对无有效声明的客户端暴露，有效声明方调用返回 `-32602`。
- `client_bindings` 新增 `agent`（`claude-code` / `kiro` / null，schema v10），管理 API 与客户端页面可编辑；迁移按 label 回填。`agent = kiro` 用于否决请求里的 tasks 声明，因为 Kiro 会拒绝 `resultType: "task"`，且其 complete 校验要求 `content`。
- `wait_tasks` 不再声明 `idempotentHint`：它消费结果，重试返回 `ALREADY_CONSUMED`（与设计 01 §4.2 一致）。
- `TASK_TTL_MS` / `TASK_POLL_INTERVAL_MS` 改为引用 `LIMITS`，去掉与 `core/src/constants.ts` 的重复字面量。
### 文档
- `docs/protocol.md` 校正 `truncated="1"`（服务端先截断，01 §8.1）、`timeout` 上限、`wait_tasks` 注解、SDK 边界（零依赖）；`docs/plan.md` 的 `srv-00-sdk-spike` 标为已取消。
- `docs/protocol.md` 改为把管理端形状指向 `docs/admin-api.md`，不再指向设计 06–08。
- `docs/protocol.md` 明确 `wait_tasks` 的 owner 作用域：已绑定客户端跨传输会话、跨 workspace 可见（`taskId` 必填且无按 owner 全量收取的兜底），与 `tasks/get` 同作用域；设计 02 §4.4「归属」同步为 binding 级并记录理由。

## 0.2.0（2026-11-22）
### 新增
- MCP 2026-07-28 端点与 Code Mode 工具面：`run_script`、`search_tools`、`describe_tools`、`wait_tasks`、`report_problem`；同步/异步 eval 与 MCP tasks 均可运行。
- 执行体：worker 沙箱、分层超时、进程账本与启动清扫；执行会话按 `(binding, workspace)` / `(Mcp-Session-Id, workspace)` 复用，容量与 LRU 淘汰可配置。
- 第三方 MCP 连接池、内置/官方工具、懒发现、并发闸门与密钥引用；管理端覆盖服务端、工具、客户端、密钥、标签、分类、告警、AI 配置、导入导出与发现。
- 管理端 Web：概览（资源采样、实时并发、在飞 eval）、审计事件、请求记录与协议帧、报告。
- 报告处理说明：详情页可保存 `resolution`（≤4000 字符），关闭时写 `resolved_at`、重开清空；`PATCH /admin/api/reports/:id` 支持只带 `resolution`，schema 升到 v7。
- 审计 JSONL、协议帧记录、资源采样落盘（`~/.agents/repl-server/metrics/`，14 天/200MB 保留）。
- 远程访问：`--host`/`REPL_SERVER_HOST` 改绑定地址，`--allowed-hosts`/`REPL_SERVER_ALLOWED_HOSTS` 配置 Host 允许列表（支持 `*` 与 `*.ts.net`）；非 loopback 绑定强制 `--strict-auth`；管理端自动登录只对 loopback 请求生效（含 Tailscale Serve 等本机反代），`--admin-require-token` 可显式关闭。
### 修复
- 构建产物补齐 worker 入口 `dist/entry.js` 与 keeper `dist/keeper.mjs`，修复从 `dist` 启动后 `run_script` 的 WORKER_KILLED 和 `claude mcp serve` 启动失败。
- 审计事件补齐规范字段：`tool_call` 的 `args`/`argsBytes`/`mode`/`seq`，`tool_result` 的 `outBytes`/`errorCode`/`ms`/`queueMs`，`eval_start` 的 `async`/`timeoutMs`，`eval_end` 的 `layer`/`calls`/`resultBytes`；事件抽屉增加输入/输出区。
- `run_script` 的错误信封在 V8 栈帧可用时追加用户代码的 `line`/`column`，并扣除 async IIFE 包装的一行偏移。
- 管理端取消 eval 写 `eval_cancel` 审计事件；`eval_end` 的 `error`/`worker_dead` 在审计状态中显示为失败。
- 卡死 eval 告警覆盖全部在飞 eval，每个 eval 只告警一次；约 2 秒未结算的取消会强制终止该执行会话的 worker。
- 内置工具 schema 在升级时按定义刷新；`wait_tasks` 的 `taskIds` 改为必填。
- `run_script` 的描述与 discover `instructions` 明确 `search_tools` / `describe_tools` 是 MCP 顶层工具，沙箱内不可调用。
- 资源与审计落盘的路径、限额与日志口径对齐设计文档。

## 0.1.0（2026-11-18）
### 新增
- 初始化 server 类插件骨架：`core` / `server` / `web` 三个包，`plugin.meta.json` 的 `hosts` 为 `{}`（ADR 0007）。
- `server` 提供最小 HTTP 入口与 `GET /health`，默认 `127.0.0.1:8787`，为后续 MCP 端点与管理 API 预留同一进程。
- `web` 与 `server` 的 esbuild 构建脚本；`web` 产物后续复制进 `server/dist/web`。
