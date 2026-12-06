# T3 Claude VPS

Claude Code 和登录态运行在 Linux VPS。T3 Code 或 ACP 客户端运行在 Windows，桥接把文件读写、命令、权限审批和本机 MCP 调用送回 Windows 执行。

## 快速开始

Windows 需要 Node.js 22+、OpenSSH 和 .NET Framework 4 的编译器。PowerShell 7 用于运行工作区 PowerShell 命令及相应 Hooks。VPS 需要 Node.js 22+、Bash 和已登录的 Claude Code 2.1.0 或以上版本。先确认 Windows 可以通过 SSH 别名非交互连接 VPS。

在 Windows 上从 v2 源码根目录执行以下命令，将 `my-linux-host` 换成自己的 SSH 别名。

```powershell
node .\src\cli\manage.mjs configure --ssh-host my-linux-host
node .\src\cli\manage.mjs install
node .\src\cli\manage.mjs diagnose --live
```

重新加载 T3 Code，在模型选择器中选 **Claude VPS**，打开本地项目后用一条读取文件的请求验证。安装会注册独立的 `claude-vps` Provider，并为已有实例保留其 Claude 用户目录和先前的注册信息。[T3 接入](docs/T3CODE.md#v2-接入与验证)

| 入口 | 安装方式 |
| --- | --- |
| T3 Code 原生 `claudeAgent` | `install`，适用于原生工具卡片、审批和使用量事件 |
| ACP v1 stdio | `install --with-acp`，也可以加 `--skip-t3`。客户端填入结果中的 `local.acpPath` |
| CodexHost 插件 | 继续使用 `v1.2.1` 的插件和安装说明 |

[ACP 配置](docs/ACP.md#v2-安装与客户端配置) · [v1 兼容说明](docs/COMPATIBILITY.md) · [v1 源码及安装说明](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)

## 连接与工作区

- `configure` 将配置保存在 `%USERPROFILE%\.claude-vps\v2\config.json`。VPS 上默认安装到 `~/.claude-vps/v2`。可用 `--remote-node`、`--remote-claude` 指定非交互 Shell 能访问的可执行文件。
- `sshRoutes` 支持 SSH 别名，以及 `direct`、`cloudflared` 和无认证 `socks5` 路由。会话在建立前可切换路由。`configure --ssh-mux` 启用本机 SSH 复用守护，供远端已部署对应模块的会话使用。[连接配置](docs/CONFIGURATION.md#v2-连接配置)
- `read` 返回 SHA-256，供 `edit` 和 `write` 的 `expectedHash` 使用。同一工作树的桥接写操作与命令共享写入协调锁。工具可以访问当前 Windows 用户可访问的绝对路径。
- `run` 返回可查询的 Windows 任务编号。用 `jobs` 查本项目任务，用 `job` 查状态或分页读日志，用 `job_control` 取消任务。会话断开后可在原项目重新查询。[任务与故障排查](docs/OPERATIONS.md#v2-诊断与恢复)
- 本机 Claude MCP 配置支持 stdio、Streamable HTTP 和 SSE。服务器地址、请求头和进程环境由 Windows 代理读取。钩子也在 Windows 执行，`Stop`、`PreCompact` 等回调可以读取从当前 VPS 会话同步的 transcript。

## 状态与回滚

| 操作 | 命令 |
| --- | --- |
| 查看安装和注册信息 | `node .\src\cli\manage.mjs status` |
| 验证本机或两端 | `node .\src\cli\manage.mjs diagnose`，可加 `--live` 检查 VPS relay 与 Claude 登录状态 |
| 升级两端 | 重新运行 `install`，使用 ACP 时加 `--with-acp`，并在客户端更新 `local.acpPath` |
| 恢复原 T3 Provider 注册 | `node .\src\cli\manage.mjs rollback` |
| 卸载本机 v2 | `node .\src\cli\manage.mjs uninstall` |

[目前的 v1/v2 功能对照与验收范围](docs/V1-V2-对比.md) · [架构与数据流](docs/ARCHITECTURE.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md)

本项目 fork 自 [vv-get-ti/claude-vps-bridge](https://github.com/vv-get-ti/claude-vps-bridge)，采用 [LGPL-3.0-only](LICENSE)。
