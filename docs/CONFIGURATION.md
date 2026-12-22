# 配置参考

## 连接配置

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

`sshMux: true` 允许复用 SSH 会话（启用时终端反向 `-R` 隧道通过同路由独立 OpenSSH 连接建立）。`CLAUDE_VPS_SSH_MUX=0` 可在当前进程环境禁用复用。

常用可选字段：

| 字段 | 说明 |
| --- | --- |
| `remoteNode` / `remoteClaude` | VPS 上非交互 Shell 可调用的 `node` / `claude` 绝对路径。 |
| `fastctxPath` | Windows 本机 `fastctx.exe` 绝对路径，也可用环境变量 `CLAUDE_VPS_FASTCTX` 指定。默认使用版本目录里自带的锁定版本，不查找全局安装。改用 0.2.6 时，`glob` 不再按 `.gitignore` 过滤。 |
| `opensshDir` | 包含 `sshd.exe`、`ssh-keygen.exe`（及可选 `sftp-server.exe`）的目录（默认优先 `C:\Program Files\OpenSSH`，次选 `C:\Windows\System32\OpenSSH`）。 |
| `pwshExecutable` | PowerShell 7（`pwsh.exe`）路径。 |
| `enableTerminal` | 布尔值，默认启用；设为 `false` 时不启动本机回环 `sshd.exe`。 |
| `allowVpsBash` | 布尔值，默认 `false`：原生 `Bash` 只放行 `ssh device-*`，拒绝 `scp`/`sftp`，原生 `Read` 只读本会话的工具输出与任务日志。设为 `true` 后可操作 VPS 并传文件（排查桥接用），命令交 Claude 当前权限模式审查，仍受本地 `Bash(...)` 规则约束。 |
| `allowUnsafeChatTerminal` | 布尔值，默认 `false`；仅在 `chat` 1× 模式无法使用 HTTP `PreToolUse` 钩子时才放行 `device-*`。命令行 `--unsafe-terminal` 更强：即使钩子可用也不挂钩子，直接放行 `device-*`。两种情况都不执行本地 `Bash(...)` 规则、VPS 命令检查与目录规则注入，启动时打印“无规则校验”警告。 |
| `allowedWorkspaceTools` / `disabledWorkspaceTools` | 过滤 `windows-workspace` 暴露的工具（旧 `list`/`search`/`media` 会自动映射到 `glob`/`grep`/`read`）。 |
| `forwards` | `chat` 模式下额外附加的回环 `-R` 端口转发列表（例如 `["3000:3000"]`）。 |

## 项目规则与 Hooks

桥接读取 Windows 上的 `.claude/settings*.json` 与 `.claude/` 规则，在本机判定权限并执行本地命令型 Hooks。路径级规则的覆盖范围和 `chat` 的审批行为见 [安全说明](../SECURITY.md)。

## 本机 MCP

连接和子进程都在 Windows。支持 stdio、Streamable HTTP 和 SSE。生效顺序从低到高为：

1. `~/.claude.json` 顶层 `mcpServers`。
2. 当前项目 `.mcp.json` 中已获得用户批准的服务。
3. `~/.claude.json` 中匹配项目目录的 `projects[cwd].mcpServers`。
4. `~/.claude-vps/mcp-servers.json`，可通过 `mcpOverrideFile` 指定其他文件。
5. 宿主传入的 MCP 配置。

项目 `.mcp.json` 的批准来自本机 `~/.claude.json` 对应项目条目或 `~/.claude/settings.json`。`enabledMcpjsonServers` 可按名称批准，`enableAllProjectMcpServers: true` 则批准全部项目声明，`disabledMcpjsonServers` 优先。stdio 服务可以启动 Windows 本机程序，授权前应审阅服务命令和参数。覆盖层可用 `null` 或 `"disabled": true` 关闭上一层同名服务。

`windows-workspace` 和 `fastctx` 为保留服务名。外部工具默认按需发现，可信服务可以指定 `alwaysLoad: true`。工具筛选支持 `allowedTools` 与 `disabledTools`。[MCP 信任边界](../SECURITY.md)
