# 安装 MCP 设置页（mcp-ui）

## DSH

本节未在 DSH 桌面版上实测。下文的构建、打包和 CLI 检查是在本仓库里跑过的；0.3.0 与 mcp-client 0.3.0 同装的无头验证（DSH 0.2.2-rc.5，独立 `DSH_HOME`）见「验证」。桌面版的「添加插件」与设置页显示属于未验证步骤，标注见各小节。

### 前置条件

- DSH 版本：`>= 0.2.2-rc.3`；要管理 mcp-client 的服务器需要 `>= 0.2.2-rc.5`（mcp-client 的要求）。0.3.0 在 `0.2.2-rc.5` 上做过无头验证。
  - 设定 `<dsh>`：macOS 桌面版为 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`。如果 `command -v dsh` 有输出，用它的路径。
  - 检查：`"<dsh>" --version`，预期输出 `0.2.2-rc.3` 或更新的版本。
- Node：`>= 22.19`（检查：`node -v`）。
- pnpm：仓库锁定 `10.6.3`（检查：`pnpm -v`）。
- `<repo>` 是本仓库的绝对路径，用 `git rev-parse --show-toplevel` 在仓库内获取。
- `mcp-manager`（DSH 官方 MCP 管理器）必须已挂载。桌面版的 `desktop` profile 默认挂载它。
- 可选：插件 mcp-client `>= 0.3.0`（`@zhangliang0115/mcp-client-dsh`），安装见 `plugins/mcp-client/INSTALL.md`。不装时页面只有 mcp-manager 区。mcp-client 0.2.x 与本插件 0.3.0 同装时，页面同样只有 mcp-manager 区，mcp-client 的服务器看不到。

### 安装

在 `<repo>` 执行：

```bash
pnpm install
```

预期输出包含 `Done in`。

在 `<repo>/plugins/mcp-ui/dsh` 执行：

```bash
pnpm run build
mkdir -p /tmp/mcp-ui-pkg && pnpm pack --pack-destination /tmp/mcp-ui-pkg
```

预期：`/tmp/mcp-ui-pkg/zhangliang0115-mcp-ui-0.3.0.tgz` 存在。下文用 `<tgz>` 表示这个路径。

安装到桌面版（未实测）：在 DSH 桌面版的插件页选择「添加插件」，填入 `<tgz>`，安装后重启 DSH。桌面版的 `desktop` profile 由 Electron 独占，CLI 不能检查它的组合树。

用 CLI 在测试 profile 中检查（未实测，仅说明命令形式）：

```bash
test -d ~/.dsh/profiles/<profile> || "<dsh>" --profile <profile> --from-default-profile headless --dump-config > /dev/null
"<dsh>" plugin --profile <profile> add <tgz>
```

`<profile>` 是测试用的名称，例如 `mcp-ui-test`，不能使用 `desktop` 或 `web`。第一条命令只在 profile 不存在时运行，因为它会覆盖已有的 profile。

### 配置

本插件没有需要手写的配置项。`parallelTools` 由设置页的「支持并行」勾选写入，不要手改。

| 名称 | 是否必填 | 说明 | 取值方式 |
|---|---|---|---|
| `parallelTools` | 否 | 支持并行的工具名单，默认为空 | 设置页勾选时写入 `mcp-ui` 命名空间 |
| `disabledTools` | 否 | 被禁用（调用会被拒绝）的工具名单，默认为空 | 设置页「启用」勾选时写入 `mcp-ui` 命名空间 |

服务器本身在各自插件的配置中：mcp-manager 区的增删改写入命名空间 `mcp-manager`，mcp-client 区的写入命名空间 `mcp-client`（即 profile 里 `id: mcp-client` 那一行的 `config.servers`）。

### 验证

在 `<repo>/plugins/mcp-ui/core` 执行：

```bash
pnpm test
```

预期输出包含 `ℹ fail 0`。

在 `<repo>/plugins/mcp-ui/dsh` 执行：

```bash
pnpm test
pnpm run build
tar -tzf /tmp/mcp-ui-pkg/zhangliang0115-mcp-ui-0.3.0.tgz | grep -E "dist/client.js|dist/index.js"
```

预期：测试输出包含 `ℹ fail 0`；`tar` 列出 `package/dist/client.js` 与 `package/dist/index.js`。

安装到测试 profile 后（未实测）：

```bash
"<dsh>" --profile <profile> --dump-config | grep -n "mcp-ui"
```

预期：输出中有 `id: mcp-ui` 与 `name: '@zhangliang0115/mcp-ui'` 所在的行。没有输出说明插件行没有进入组合树，先检查 `plugin add` 是否成功。

无头验证（已实测，2026-12-09，DSH 0.2.2-rc.5）：独立 `DSH_HOME` 里装本插件 0.3.0、mcp-client 0.3.0、code-mode 0.5.0（headless overlay）和一个只用于验证的探针插件，`mcp-manager` 配两个服务器、mcp-client 配四个。

- 宿主服务 `mcpTools.watch` 的第一份列表有 6 行：`mcp-manager` 的 `repl`（disabled）与 `dupmgr`（connected）；`mcp-client` 的 `dup`（skipped，带 `conflict`）、`fx`、`gap`（skipped）、`repl`（connected，工具 `mcp__repl__echo`、`mcp__repl__slow` 归在这一行，不归 mcp-manager 的同名行）。
- `mcpTools.restartClient('fx')` 返回 `{ ok: true }`，`mcpTools.probeClient('fx')` 返回协议 `2026-07-28` 与两个工具名。
- `parallelTools: [mcp__fx__slow]`、`disabledTools: [mcp__fx__echo]` 时，`run_code` 里两次并发 `mcp__fx__slow({ ms: 1500 })` 用时 1515 ms，不在名单里的 `mcp__repl__slow` 同样两次用时 3009 ms；调用 `mcp__fx__echo` 得到「工具 mcp__fx__echo 已被用户在 MCP 设置里禁用。」。

界面未实测：无头环境里没有浏览器，页面渲染只用 `dsh/test/page-render.test.ts` 的假 React 检查了结构与写入的操作。

桌面版验证（未实测）：重启 DSH 后，设置页左侧导航出现「MCP」标签，有「mcp-manager（DSH 自带客户端）」与「mcp-client（新协议）」两区。能看到服务器列表和实时状态，展开服务器能列出工具并勾选「支持并行」「启用」。

### 卸载（未实测）

```bash
"<dsh>" plugin --profile <profile> remove @zhangliang0115/mcp-ui
```

桌面版在插件页直接卸载，然后重启 DSH。

### 常见问题

- 设置页没有「MCP」标签 → 客户端 bundle 没有被加载。`cordis.patch.yml` 的 `mcp-ui` 行只会出现在部署层；桌面版是否加载第三方 client bundle 尚未验证。先确认插件页里已安装该插件，并重启 DSH。
- 「Settings 中缺少 mcp-manager 或 mcp-ui 配置」→ `mcp-manager` 没有挂载，或本插件的 host 半部没有激活。用上面的 `--dump-config` 检查两行是否都在。
- 页面提示「没有检测到 mcp-client 插件」→ mcp-client 没有安装、没有激活或低于 0.3.0。按 `plugins/mcp-client/INSTALL.md` 装 0.3.0 并重启 DSH。
- mcp-client 的服务器显示「已跳过」→ 卡片里写了原因：mcp-manager 里同名或同一端点的服务器仍启用（到 mcp-manager 区停用它），或某个 env/header 引用的环境变量没有设置。
- 保存 mcp-client 服务器时报「mcp-client 校验：…」→ 条目不符合 mcp-client 的规则（例如 `auth` 与请求头 `Authorization` 同时写、凭据名里写了密钥本身）。按提示改正。
- 勾选「支持并行」后没有效果 → 并行只在 Code Mode 预设下生效。另外 `code-mode-dsh` 需要读取服务 `mcpParallel` 的版本才会使用这份名单；该版本的状态见 `plugins/code-mode`。
- 保存时报「配置已在别处修改」→ 另一处写入了配置，页面数据已过期。页面会自动刷新，重新操作即可。
