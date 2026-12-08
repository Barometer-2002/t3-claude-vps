# T3 Claude VPS

Claude Code 和登录态运行在 Linux VPS。T3 Code 或 ACP 客户端运行在 Windows，桥接把文件读写、命令、权限审批和本机 MCP 调用送回 Windows 执行。

当前预发布候选为 `1.3.0-alpha.1`。本地工作区支持 Windows，远端运行环境为 Linux VPS。新版桥接使用 `.claude-vps/v2` 安装目录。已有 `1.2.1` 或更早版本的环境可按迁移说明试用，CodexHost 插件继续使用 `v1.2.1`。[变更记录](CHANGELOG.md) · [迁移说明](docs/COMPATIBILITY.md)

## 快速开始

解压完整发行包后，双击 [install.cmd](install.cmd)，选择 T3 Code、ACP 或独立终端并按提示操作。卸载时双击 [uninstall.cmd](uninstall.cmd)。它会恢复此前的 T3 Provider 注册，默认保留 Windows 连接配置。

交给 Agent 安装时，可以复制下面这段话，并提供解压后的目录。

> 请按 [Agent 安装指南](docs/AGENT-INSTALL.md) 安装 T3 Claude VPS。默认接入 T3 Code，优先使用已有 SSH 配置。安装后请验证 VPS 连通、Claude 登录状态，并用隔离测试文件验收。

Windows 需要 Node.js 22+、Win32-OpenSSH（含 `ssh.exe`、`sshd.exe`、`ssh-keygen.exe`）、PowerShell 7（`pwsh.exe`）、本机 `fastctx.exe`（`npm install -g fastctx` 或通过 `fastctxPath` 指定）以及 .NET Framework 4 的编译器（`csc.exe`）；可选安装 Git for Windows 以启用 `device-bash`。VPS 需要 Node.js 22+、Bash 和已登录的 Claude Code 2.1.0 或以上版本。先确认 Windows 可以通过 SSH 别名非交互连接 VPS。

也可以在 PowerShell 7 中指定 SSH 别名和接入方式，将 `my-linux-host` 换成自己的 SSH 别名。

```powershell
.\install.ps1 -SshHost my-linux-host -Mode T3
```

重新加载 T3 Code，在模型选择器中选 **Claude VPS**，打开本地项目后用一条读取文件的请求验证。安装会注册独立的 `claude-vps` Provider，并为已有实例保留其 Claude 用户目录和先前的注册信息。[T3 接入](docs/T3CODE.md#v2-接入与验证)

| 入口 | 安装方式 |
| --- | --- |
| T3 Code 原生 `claudeAgent` | `.\install.ps1 -Mode T3`，适用于原生工具卡片、审批和使用量事件 |
| ACP v1 stdio | Windows 使用 Node.js 24+ 与 npm 后运行 `.\install.ps1 -Mode Acp`。同时注册 T3 用 `-Mode Both` |
| `chat` 1× 交互终端 | 安装后自动写入 `%USERPROFILE%\.claude-vps\v2\bin\claude-vps.cmd`（若 `%USERPROFILE%\.local\bin` 存在则同步写入）；直接运行 `claude-vps` 启动 `chat`，也支持 `claude-vps status` / `diagnose --live` / `--help` |
| CodexHost 插件 | 继续使用 `v1.2.1` 的插件和安装说明 |

[安装指南](docs/SETUP.md) · [ACP 配置](docs/ACP.md#v2-安装与客户端配置) · [从旧版迁移](docs/COMPATIBILITY.md) · [v1.2.1 源码及安装说明](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)

## 连接与工作区

- `configure` 将配置保存在 `%USERPROFILE%\.claude-vps\v2\config.json`。VPS 上默认安装到 `~/.claude-vps/v2`。可用 `--remote-node`、`--remote-claude` 指定非交互 Shell 能访问的可执行文件。
- `sshRoutes` 支持 SSH 别名，以及 `direct`、`cloudflared` 和无认证 `socks5` 路由。会话在建立前可切换路由。`configure --ssh-mux` 启用本机 SSH 复用守护，供远端已部署对应模块的会话使用。[连接配置](docs/CONFIGURATION.md#v2-连接配置)
- `windows-workspace` 统一暴露 5 个文件工具：`read`（单读、1–32 文件批读、多编码、hex、图片与 PDF 文本/渲染页）、`grep`、`glob` 由私有 `fastctx.exe serve` 承接；`edit`（单块与原子 `edits[]`）与 `write` 保留 BOM/UTF-16/CRLF、输出 `sha256` 与 `unifiedDiff`、执行 Worktree 写锁与会话已读覆写校验（新建豁免）。
- 终端执行保留 VPS 官方原生 **`Bash`**，经普通用户回环 `sshd.exe` + 反向 `-R` 隧道（含 `GatewayPorts` 非回环拒止）路由回 Windows，通过单引号 heredoc 调用 `device-pwsh`（PowerShell 7）与 `device-bash`（Git Bash），并由 Windows 侧 fail-closed `PreToolUse` 钩子执行本地 `Bash(...)` 权限规则，其余命令交 Claude 权限模式审查（见[配置](docs/CONFIGURATION.md)的 `allowVpsBash`）。会读 stdin 的命令在 PowerShell 里写 `$null | ...`，在 Git Bash 里写 `... < /dev/null`；需要在命令结束后继续运行的任务用 CIM `Win32_Process.Create` 脱离会话（`Start-Process` 启动的进程会随会话结束被终止）。[运维与故障排查](docs/OPERATIONS.md#v2-诊断与恢复)
- 本机 Claude MCP 配置支持 stdio、Streamable HTTP 和 SSE，凭据留在 Windows；同时在自有路由与宿主 SDK 转发两层屏蔽聚合 MCP（如 `magpie`）中重复的 `fastctx__*`、`terminator` 文件/命令工具与 `run_code`。钩子在 Windows 执行，`Stop`、`PreCompact` 等回调可读取同步到本地的 transcript。

## 状态与回滚

| 操作 | 命令 |
| --- | --- |
| 查看安装和注册信息 | `node .\src\cli\manage.mjs status` |
| 验证本机或两端 | `node .\src\cli\manage.mjs diagnose`，可加 `--live` 检查 VPS relay 与 Claude 登录状态 |
| 升级两端 | 重新运行 `.\install.ps1` 并选择原接入方式。ACP 客户端改用安装结果中的新命令 |
| 恢复原 T3 Provider 注册 | `node .\src\cli\manage.mjs rollback` |
| 卸载本机桥接并恢复此前的 T3 注册 | 双击 `uninstall.cmd`，或运行 `.\uninstall.ps1` |

[架构说明](docs/ARCHITECTURE.md) · [重构实施计划](docs/IMPLEMENTATION-PLAN.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) · [第三方声明](NOTICE)

本项目 fork 自 [vv-get-ti/claude-vps-bridge](https://github.com/vv-get-ti/claude-vps-bridge)，采用 [LGPL-3.0-only](LICENSE)。
