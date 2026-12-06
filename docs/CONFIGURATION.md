# 配置参考

## v2 连接配置

`node .\src\cli\manage.mjs configure --ssh-host my-linux-host` 写入 `%USERPROFILE%\.claude-vps\v2\config.json`。它会读取已有连接配置，复用机器身份和 Windows 项目对应的远端目录。运行桥接时可用 `CLAUDE_VPS_CONFIG` 指定配置文件。

配置文件可以包含按优先级排列的 `sshRoutes`。下例使用 SSH 别名及本机 SOCKS5 代理。

```json
{
  "sshHost": "my-linux-host",
  "sshRoutes": [
    "my-linux-host",
    { "kind": "socks5", "host": "my-linux-host", "proxyHost": "127.0.0.1", "proxyPort": 1080 }
  ],
  "sshMux": true
}
```

`sshMux: true` 允许复用 SSH 会话。`CLAUDE_VPS_SSH_MUX=0` 可在当前进程环境禁用复用。`remoteNode` 和 `remoteClaude` 接受 VPS 上的绝对路径。

## v1 配置记录

项目的连接参数、多线路选路、项目权限规则、可选 MCP 工具与本地环境变量分别配置。连接参数通过 `installer/configure.py` 生成，部署器原子推送到两端。

---

## 连接配置

安装器与诊断脚本按以下优先级查找连接配置：

1. `CLAUDE_VPS_CONFIG` 环境变量显式指定的文件路径（文件须存在）。
2. 源码根目录下的 `bridge-config.local.json`（默认受 `.gitignore` 保护）。
3. 已安装核心插件目录下的 `bridge-config.json`（默认 `%USERPROFILE%\.codexhost\plugins\claude-vps\bridge-config.json`）。

配置格式模板见 [examples/bridge-config.example.json](../examples/bridge-config.example.json)。

| 配置字段 | 说明 |
| --- | --- |
| `schemaVersion` | 配置结构版本，当前为 `1`。 |
| `sshHost` | `~/.ssh/config` 中定义的 SSH 别名或 `user@host`，来自 `--ssh-host`。 |
| `sshExecutable` | Windows 本机 `ssh.exe` 绝对路径，可用 `--ssh-executable` 覆盖。 |
| `hostRoot` | CodexHost 宿主根目录。设置此字段时启用 CodexHost 模式；省略则为独立（standalone）模式。 |
| `nodeExecutable` | 独立模式下 Shim 与 ACP 使用的 Node.js 24+ 绝对路径，可用 `--node-executable` 指定。 |
| `pwshExecutable` | PowerShell 7 绝对路径，由配置器自动探测。 |
| `remoteRoot` | VPS 桥接与中继安装路径，默认 `~/.codexhost/windows-bridge`。 |
| `remoteWorkspaceRoot` | VPS 协调工作区映射目录，默认 `~/windows-local-work`（修改后历史会话需同步调整）。 |
| `remoteClaudeExecutable` | VPS 上官方 `claude` CLI 路径，配置时自动探测或用 `--remote-claude` 指定。 |
| `remoteNodeExecutable` | VPS 上 Node.js 路径，未在默认 PATH 时用 `--remote-node` 指定。 |
| `legacy.enabled` | 默认 `false`；仅兼容性迁移或旧隧道调试开启。 |

---

## SSH 多线路选路（`sshRoutes`）

未配置 `sshRoutes` 时默认直连 SSH；配置 `sshRoutes` 后，安装器、诊断脚本与 Shim 按数组顺序依次探测并切换到首条可用链路：

```json
{
  "sshRoutes": [
    { "name": "via-tunnel", "proxy": { "type": "cloudflared", "hostname": "ssh.example.com" } },
    { "name": "via-socks", "proxy": { "type": "socks5", "host": "127.0.0.1", "port": 10808 } },
    { "name": "direct", "direct": true }
  ]
}
```

- `direct`：普通直连 SSH，不使用代理。
- `socks5`：通过内置 `socks-connect.mjs` 辅助转发到指定 `host` / `port`。
- `cloudflared`：调用本机 `cloudflared access ssh`，可在代理对象中用 `executable` 指定 `cloudflared.exe` 绝对路径。

---

## 项目规则、Hooks 与权限

1. **项目指令**：SDK 会话首次提交提示词时载入 Windows 的全局项目规则。带 `paths` 的规则及子目录规则在工作区文件工具命中时载入，自动或手动压缩后重新读取当前规则。Skills、命令与 Agent 目录在会话开始时提供。
2. **本地与项目权限**：从 `.claude/settings.json` 与 `.claude/settings.local.json` 读取 `permissions.allow`、`permissions.ask` 与 `permissions.deny`，严格按 **拒绝 → 询问审批 → 允许** 优先级评估。
3. **凭据隔离策略**：含 `ANTHROPIC`、`API_KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`CREDENTIAL`、`BASE_URL`、`AUTH` 等敏感关键字的本机环境变量及自定义 MCP Auth 头、URL 与 Stdio 命令绝不发往 VPS。
4. **Hooks 支持边界**：Windows 执行同步 `command` Hook。`SessionStart` 支持启动、恢复、清空及压缩，`PostCompact` 支持压缩后记录。默认使用 Bash，也可在 Hook 中指定 PowerShell。

## MCP 工具发现

工具发现使用 VPS 上 Claude Code 的原生 ToolSearch，继承 `ENABLE_TOOL_SEARCH`。支持工具级加载设置的版本会常驻基础工作区读写、搜索和命令工具，其他 MCP 工具可按需发现。支持服务器级设置的版本可在 Windows MCP 配置中用 `"alwaysLoad": true` 常驻一个服务器，或用 `"alwaysLoad": false` 延迟加载整个服务器。服务器仍可能在启动时响应发现请求。

---

## 可选内置 MCP 工具（Playwright / Tavily）

`installer/prepare-mcp.py` 维护独立于个人项目的可选 MCP 配置：Playwright 浏览器在 Windows 运行，Tavily 搜索由 VPS 发出。基础源码桥接与它们完全解耦。

```powershell
# 准备并部署 Playwright 本地浏览器支持
python .\installer\prepare-local.py --with-playwright
pwsh -NoProfile -File .\install.ps1 -T3Only

# 单独启停工具
python .\installer\prepare-mcp.py --playwright enable
python .\installer\prepare-mcp.py --playwright disable
python .\installer\prepare-mcp.py --import-tavily-from-codex 'C:\Users\YOUR_USER\.codex\config.toml'
python .\installer\prepare-mcp.py --disable-tavily
```

Playwright 常见调优字段：

| 参数 | 默认值 | 说明 |
| --- | ---: | --- |
| `idleTimeoutMs` | `600000` | 空闲自动退出毫秒数，`0` 表示维持到会话关闭。 |
| `requestTimeoutMs` | `95000` | 单次工具请求超时毫秒数。 |
| `maxClients` | `8` | 并发浏览器 MCP 客户端数上限。 |
| `maxPendingPerClient` | `32` | 单连接待处理调用数上限。 |
| `maxFrameBytes` | `8388608` | 单帧消息大小上限。 |

---

## 本机 MCP 自动复用与自定义清单

共享 Shim 默认**只读自动复用**你本机 `~/.claude.json` 中的 `mcpServers`（含顶层全局配置及与当前项目路径匹配的 `projects[cwd].mcpServers`，不修改 `~/.claude.json`，且仅在 Windows 本机通过 `LocalMcpHub` 代理执行，不把 URL/鉴权头/凭据发往 VPS），同时叠加 `%USERPROFILE%\.claude-vps\mcp-servers.json`（或 `CLAUDE_VPS_LOCAL_MCP_CONFIG`）与宿主下发的 `--mcp-config` / `mcp_set_servers`：

- **合并优先级**：`~/.claude.json` 全局 `mcpServers` → `~/.claude.json` 匹配当前项目的 `projects[cwd].mcpServers` → `~/.claude-vps/mcp-servers.json` 覆盖层 → 宿主动态 `--mcp-config` / `mcp_set_servers`。
- **支持传输**：`stdio` 与 Streamable HTTP（`http`）；从 `~/.claude.json` 自动导入时遇到不支持的 `sse`、`sdk` 或保留名条目会自动跳过并输出提示，不会阻断会话。
- **按项屏蔽或全局关闭**：可在 `~/.claude-vps/mcp-servers.json` 中将某个服务设为 `null` 或 `{ "disabled": true }` 单独屏蔽，或设置 `CLAUDE_VPS_IMPORT_CLAUDE_MCP=0` 关闭 `~/.claude.json` 自动导入。
- **安全边界**：仅自动读取用户自己的 `~/.claude.json`，不会自动执行第三方代码仓库内的 `.mcp.json`。
- **凭据不出机**：`command`、`args`、`env`、`url`、`headers` 均仅在 Windows 本机使用，VPS 端只收到 `mcp-local.py --server <name>` 存根。
- **配置模板**：参考 [examples/mcp-servers.example.json](../examples/mcp-servers.example.json)。
- **一键连通体检**：运行 `node .\shim\manage-shim.mjs mcp-check`（支持 `--config <路径>`、`--server <名称>`、`--timeout <毫秒>`、`--json`），在进对话前直接验证所有已加载本机 MCP（含来源标注）能否完成 `initialize` 握手与 `tools/list`。

---

## 本机环境变量参考

| 环境变量 | 说明 |
| --- | --- |
| `CLAUDE_VPS_CONFIG` | 显式覆盖连接配置文件路径。 |
| `CLAUDE_VPS_LOCAL_MCP_CONFIG` | 显式指定自定义本机 MCP JSON 文件路径（默认 `%USERPROFILE%\.claude-vps\mcp-servers.json`；显式指定时默认不再自动混入 `~/.claude.json`，文件不存在时立即报错）。 |
| `CLAUDE_VPS_IMPORT_CLAUDE_MCP` | 控制是否自动只读导入本机 `~/.claude.json` 中的 `mcpServers`（默认开启；设为 `0` 关闭，配合显式 `CLAUDE_VPS_LOCAL_MCP_CONFIG` 时设为 `1` 可强制合并）。 |
| `CLAUDE_VPS_MEDIA_AUTO_COMPRESS` | 设为 `0` 可关闭超 5 MiB 图片/PDF 的自动压缩与分页预处理（默认开启，原文件始终保持不变）。 |
| `CLAUDE_VPS_WORKSPACE_MCP` | 控制内置结构化工作区 MCP 工具（`mcp__windows-workspace__*`）：T3 原生与独立模式默认开启（设 `0` 可关闭并回退纯 `Bash windows-workspace`），ACP 模式（`CLAUDE_VPS_ACP=1`）默认关闭（设 `1` 可显式开启）。 |
| `CLAUDE_VPS_WORKSPACE_SNAPSHOT` | 设为 `0` 可关闭会话首轮自动注入的 2 层目录树与 Git 状态摘要（默认开启，严格限长 4 KiB）。 |
| `CLAUDE_VPS_SSH_MUX` | 设为 `0` 可关闭 Windows 本机常驻 SSH 连接复用守护进程，强制每次直连拉起 `ssh.exe`（默认开启，远端未部署 `ssh-mux-server.mjs` 时自动无感回退）。 |
| `CLAUDE_VPS_SSH_MUX_IDLE_MS` | 自定义 SSH 复用守护进程的闲置自动退出时长（毫秒，默认 `600000` 即 10 分钟）。 |
| `CLAUDE_VPS_PLUGIN_DIR` | 覆盖核心插件根目录（默认 `%USERPROFILE%\.codexhost\plugins\claude-vps`）。 |
| `CLAUDE_VPS_SHIM_DIR` | 自定义共享 Shim 目录（默认 `%USERPROFILE%\.claude-vps\shim`）。 |
| `CLAUDE_VPS_ACP_DIR` | 自定义 ACP 包装器目录（默认 `%USERPROFILE%\.claude-vps\acp`）。 |
| `CLAUDE_VPS_ACP_MIRROR_DIR` | 覆盖 ACP 本地隔离会话镜像 `CLAUDE_CONFIG_DIR` 目录（默认 `<acpDir>\claude-config`）。 |
| `CLAUDE_VPS_ACP_DISABLE_MIRROR` | 设为 `1` 时跳过 ACP 会话镜像远端 SSH 同步（供离线测试用）。 |
| `CLAUDE_VPS_SHIM_PATH` | 供 ACP 包装器显式指定 `claude-vps-shim.exe` 路径。 |
| `T3CODE_HOME` | 自定义 T3 Code 用户数据目录（默认 `%USERPROFILE%\.t3`）。 |
| `CLAUDE_VPS_CSC` / `CLAUDE_VPS_NODE` | 显式指定编译启动器用的 `csc.exe` 与运行用的 `node.exe`。 |
| `CLAUDE_VPS_ATTACHMENT_DIRS` | 额外允许授权给媒体导出的本机附件目录（分号分隔）。 |
| `T3_MCP_ALLOW_TOOLS` / `T3_MCP_DENY_TOOLS` | T3 内置 `t3-code` MCP 工具逗号分隔白名单 / 黑名单。 |
| `CLAUDE_VPS_TRUSTED_MCP_SERVERS` | 逗号分隔的可信自定义 MCP 服务器列表，`*` 表示信任全部。 |
| `CLAUDE_VPS_RAW_TOOL_FRAMES` | 设为 `1` 时关闭 T3 原生 `stream-presenter` 卡片转换，输出原始工具帧。 |
| `CLAUDE_VPS_PRESENT_WORKSPACE` | 设为 `1` 时强制启用原生 Shim 流卡片转换（注：ACP 模式的卡片转换默认在 `workspace-presenter` 开启）。 |
| `CLAUDE_VPS_CONSOLE_ENCODING` | 显式覆盖 Windows 命令输出编码解码方式。 |
