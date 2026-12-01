# 配置参考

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

1. **项目指令**：桥接自动加载 Windows 本机及项目中适用的 `AGENTS.md`、`CLAUDE.md`、`CLAUDE.local.md`、`.claude/CLAUDE.md` 与 `.claude/rules/`（支持 YAML frontmatter `paths` 条件匹配），以及 `.claude/{skills,commands,agents}`。
2. **本地与项目权限**：从 `.claude/settings.json` 与 `.claude/settings.local.json` 读取 `permissions.allow`、`permissions.ask` 与 `permissions.deny`，严格按 **拒绝 → 询问审批 → 允许** 优先级评估。
3. **凭据隔离策略**：含 `ANTHROPIC`、`API_KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`CREDENTIAL`、`BASE_URL`、`AUTH` 等敏感关键字的本机环境变量及自定义 MCP Auth 头、URL 与 Stdio 命令绝不发往 VPS。
4. **Hooks 支持边界**：支持同步 `command` Hook（默认 PowerShell 运行）。遇到桥接未实现的异步/不兼容能力元数据或钩子时显式阻断或警告，不静默放行。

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

## 本机环境变量参考

| 环境变量 | 说明 |
| --- | --- |
| `CLAUDE_VPS_CONFIG` | 显式覆盖连接配置文件路径。 |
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
