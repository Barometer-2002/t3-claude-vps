# 运维与排障

## 诊断与恢复

运行 `node .\src\cli\manage.mjs diagnose` 检查本机工作区自检、配置、`fastctx.exe` MCP 握手、`windowsSsh`（`sshd.exe` / `ssh-keygen.exe` / `pwsh` 7+ / Git Bash）、启动器与 T3 注册。追加 `--live` 后使用已配置的 SSH 路由检查 VPS relay（协议版本与 CLI 版本）和 Claude 登录状态。若检查失败，诊断输出各环节状态并返回非零退出码。

### 终端执行与长任务注意事项

- 终端命令通过 VPS 官方原生 `Bash` 经单引号 heredoc 调用 `device-pwsh`（PowerShell 7）或 `device-bash`（Git Bash）：
  - 整段脚本经 stdin 传入。命令自己要读 stdin（如 `git` 凭据提示、`more`、`python -`）时，`device-pwsh` 里写 `$null | <cmd>`，`device-bash` 里写 `<cmd> < /dev/null`。不要写 `< NUL`：PowerShell 7 不支持 `<` 重定向，会让整段脚本解析失败；Git Bash 里也没有 `NUL` 这个文件。
  - SSH 会话结束时，本机 Win32 `Job Object`（`KILL_ON_JOB_CLOSE`）会终止 `sshd.exe` 及其全部子进程，`Start-Process` 启动的进程也不例外（实测：同一条命令内仍存活，下一条命令就已被终止）。1.x 的 `reclaim` 机制不再存在。
  - 需要在命令结束后继续运行的任务（开发服务器等），用 CIM 创建独立进程，输出重定向到文件，之后用 `read` 或 `Get-Content -Tail` 查看；实测这样启动的进程在会话结束后仍存活。该进程不受桥接管理，用 `Stop-Process -Id <ProcessId>` 手动停止：

```powershell
$command = 'conhost.exe --headless pwsh.exe -NoProfile -Command "node server.mjs *> C:\path\to\project\server.log"'
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; CurrentDirectory = 'C:\path\to\project' }
```

- `chat` 1× 模式默认通过会话回环 HTTP 端点的 `PreToolUse` 命令钩子执行同一套 Windows 策略；若无钩子，默认**不**暴露 `device-*` 别名（仅在显式传 `--unsafe-terminal` 或配置 `allowUnsafeChatTerminal: true` 时启用，并打印无规则校验警告）。
- 默认拒绝 `scp / sftp`。需要排查桥接并显式开启 `allowVpsBash: true` 时，按 [配置与权限说明](CONFIGURATION.md#连接配置) 评估 VPS 访问范围。

`node .\src\cli\manage.mjs rollback` 可单独恢复先前的 T3 Provider 注册。需要同时移除本机启动器和版本目录时，使用 [卸载引导](SETUP.md#6-卸载或恢复原有-t3-注册)。远端版本目录由 VPS 单独管理。

## 升级与断线恢复

- 使用 `install` 同时更新 Windows 启动器与 VPS relay。使用 ACP 时追加 `--with-acp`，并将宿主中的 Agent 命令更新为输出里的 `local.acpPath`。
- 部署先验证远端新版本，再切换 `current`。若切换后本机激活前失败，安装器会尝试恢复远端链接。输出提示远端状态未确认时，先核对该路由上的 `current`，再决定是否重试。手动 `rollback` 恢复的是 T3 Provider 注册。
- 会话只在建连阶段切换 SSH 路由。中途断线时，请先检查上次工具调用的结果，再决定是否重新发起写入或命令。`chat --resume` 恢复交互会话。`chat --no-mcp` 禁用 MCP 服务，启用终端时仍挂接命令钩子。

## 常见诊断结果

| 现象 | 核对项 |
| --- | --- |
| `fastctx` 检查失败 | 自带副本缺失时重新安装；在源码目录直接运行时先执行 `npm ci --prefix deps`。设置过 `fastctxPath` 或 `CLAUDE_VPS_FASTCTX` 时核对该路径；提示缺少工具说明版本不兼容。 |
| Windows 检查找不到 `sshd.exe` | 核对 `opensshDir`、`pwshExecutable`，再重新运行 `diagnose`。 |
| 非交互 SSH 找不到 Node.js 或 Claude Code | 用 `--remote-node`、`--remote-claude` 在配置中指定 VPS 上的绝对路径。 |
| SSH 报主机密钥或认证错误 | 核对路由对应的 SSH 别名、VPS 指纹、凭据与免密连接。 |
| 本机诊断通过，客户端仍打不开 | 核对客户端注册的启动器路径。ACP 升级后需更新宿主保存的路径，T3 Code 需重新加载 Provider。 |

## 已知问题

- 经跳板（`ProxyCommand`）连接 VPS 时，超时只结束主 `ssh`，跳板子进程残留并占住管道，`manage install` / `status --live` 会一直挂起。临时办法：用 `Invoke-CimMethod` + `conhost.exe --headless` 脱离会话运行安装。修复方向：超时时结束整棵进程树。
- 经回环 `sshd` 启动的进程访问目录联接或链接时可能报“不受信任的装入点”（如 WinGet 的 `rg.exe`）；是否由会话限制引起尚未验证。

## 常见问题

**Claude Code 和项目文件各运行在哪里？** Claude Code 和登录态在 VPS，Windows 本机保留项目文件、工具与审批。项目工具调用需要经过 SSH 往返。额度和计费由所使用的 Claude 服务决定。

**T3 Code 选哪个入口？** 日常使用选原生 `Claude VPS`，可以使用 T3 的工具卡片和审批。需要连接其他支持 ACP v1 stdio 的宿主时，再安装 ACP 包装器。[安装与使用](SETUP.md#4-客户端使用)

**本机 MCP 的凭据留在哪里？** HTTP/SSE 请求头和 stdio 子进程环境由 Windows 本机的 MCP 代理管理，VPS 通过桥接发起工具调用。项目 `.mcp.json` 需要用户批准后才进入代理。[配置参考](CONFIGURATION.md#本机-mcp)

**图片或 PDF 无法读取？** 先确认客户端传入了仍可读取的本机文件路径。整个传输帧上限 16 MiB，PDF 可以减少页数，单张图片超限需要先压缩。[读取图片、PDF 与二进制](SETUP.md#读取图片pdf-与二进制)

**为什么找不到旧版的 `run / job`？** 1.3 把命令执行交给 Claude Code 原生 `Bash`，经 `device-pwsh / device-bash` 返回 Windows。文件工具由 `windows-workspace` 提供。[架构说明](ARCHITECTURE.md#3-文件与终端如何分工)

**升级到 1.3 时需要先卸载 1.x 吗？** 不需要。可保留旧安装，用本版安装器迁移 T3 注册并验证客户端。[从 1.x 迁移](SETUP.md#5-从-1x-迁移)

**如何反馈问题？** 先运行 `node .\src\cli\manage.mjs diagnose`，报告脱敏版本、客户端入口、报错阶段和最小复现步骤。安全问题走私密报告通道。[安全说明](../SECURITY.md)
