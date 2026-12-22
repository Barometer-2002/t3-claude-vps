# 运维与排障

## 诊断

```powershell
node .\src\cli\manage.mjs diagnose          # 只查本机
node .\src\cli\manage.mjs diagnose --live   # 再查 VPS 与 Claude 登录
```

| 范围 | 检查项 |
| --- | --- |
| 本机 | 工作区自检、连接配置、当前版本自带的 fastctx、`sshd.exe` / `ssh-keygen.exe` / PowerShell 7 / Git Bash、启动器、T3 注册 |
| `--live` 追加 | 经已配置的 SSH 路由检查中继的协议版本、Claude Code 版本和登录状态 |

任一项失败时，输出会列出各环节状态，并返回非零退出码。

## 终端与长任务

模型用 VPS 上的原生 `Bash`，以单引号 heredoc 把脚本交给 `device-pwsh`（PowerShell 7）或 `device-bash`（Git Bash）。

- **标准输入已被脚本占用。** 命令自己要读 stdin（如 `git` 凭据提示、`more`、`python -`）时，`device-pwsh` 里写 `$null | <cmd>`，`device-bash` 里写 `<cmd> < /dev/null`。不要写 `< NUL`：PowerShell 7 不支持 `<` 重定向，Git Bash 里没有 `NUL` 这个文件。
- **命令结束，子进程一并结束。** 本机 `Job Object` 会终止该次会话的全部子进程，`Start-Process` 启动的也不例外。
- **要长期运行的任务用独立进程。** 开发服务器等用 CIM 创建，输出重定向到文件，之后用 `read` 或 `Get-Content -Tail` 查看。它不受桥接管理，用 `Stop-Process -Id <ProcessId>` 手动停止：

```powershell
$command = 'conhost.exe --headless pwsh.exe -NoProfile -Command "node server.mjs *> C:\path\to\project\server.log"'
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; CurrentDirectory = 'C:\path\to\project' }
```

- **`chat` 的命令检查**由会话内的 `PreToolUse` 钩子完成。挂不上钩子时默认不提供 `device-*`，放开条件见 [配置参考](CONFIGURATION.md#连接配置) 的 `allowUnsafeChatTerminal`。
- **`scp` / `sftp` 默认拒绝。** 排查桥接需要开启 `allowVpsBash` 时，先看 [配置参考](CONFIGURATION.md#连接配置) 里它放开的范围。

## 升级与断线恢复

### 升级

用新版源码重新运行 `install.cmd`，或执行 `manage.mjs install`，两端一起更新。使用 ACP 时追加 `--with-acp`，再把宿主中的 Agent 命令改为输出里的 `local.acpPath`。

安装器先验证远端新版本再切换。切换后本机激活失败时，它会尝试恢复远端链接；若提示远端状态未确认，先核对该路由上的 `current`，再决定是否重试。

### 回滚

`node .\src\cli\manage.mjs rollback` 只恢复先前的 T3 Provider 注册。要一并移除本机启动器和版本目录，用 [卸载引导](SETUP.md#6-卸载或恢复原有-t3-注册)。VPS 上的版本目录需在 VPS 上自行清理。

### 断线

会话只在建连阶段切换 SSH 路由，中途断线即结束。先核对最后一次写入或命令的结果，再决定是否重做。`chat --resume` 恢复交互会话；`chat --no-mcp` 不启用 MCP 服务，终端的命令检查仍然有效。

## 常见诊断结果

| 现象 | 核对项 |
| --- | --- |
| `fastctx` 检查失败 | 重新运行安装器即可补齐自带的副本。设置过 `fastctxPath` 或 `CLAUDE_VPS_FASTCTX` 时核对该路径；提示缺少工具，说明所指版本不兼容。 |
| Windows 检查找不到 `sshd.exe` | 核对 `opensshDir`、`pwshExecutable`，再重新运行 `diagnose`。 |
| 非交互 SSH 找不到 Node.js 或 Claude Code | 用 `--remote-node`、`--remote-claude` 在配置中指定 VPS 上的绝对路径。 |
| SSH 报主机密钥或认证错误 | 核对路由对应的 SSH 别名、VPS 指纹、凭据与免密连接。 |
| 本机诊断通过，客户端仍打不开 | 核对客户端注册的启动器路径。ACP 升级后需更新宿主保存的路径，T3 Code 需重新加载 Provider。 |

## 已知问题

- **在 `device-*` 终端里运行 Win32 `ssh.exe` 会卡住。** 标准输入是管道时，它停在读取配置之前，`diagnose --live` 等需要连接 VPS 的命令因此不返回。请在普通的本机终端里运行，或按[上面的方法](#终端与长任务)用独立进程启动。Git 自带的 `ssh` 不受影响。
- **经跳板（`ProxyCommand`）连接时，安装可能一直挂起。** 超时只结束主 `ssh`，跳板子进程残留并占住管道，影响 `install` 和 `status --live`。临时办法同上。修复方向是超时后结束整棵进程树。
- **后台进程可能读不了目录联接。** 经回环 `sshd` 或 CIM 启动的进程访问目录联接时，会报 `UNKNOWN` 或“不受信任的装入点”，例如 WinGet 的 `rg.exe`、链接到别处的 Skill 目录。根因未明，可改用联接指向的真实路径。

## 常见问题

**Claude Code 和项目文件各运行在哪里？** Claude Code 和登录态在 VPS，Windows 本机保留项目文件、工具与审批。项目工具调用需要经过 SSH 往返。额度和计费由所使用的 Claude 服务决定。

**T3 Code 选哪个入口？** 日常使用选原生 `Claude VPS`，可以使用 T3 的工具卡片和审批。需要连接其他支持 ACP v1 stdio 的宿主时，再安装 ACP 包装器。[安装与使用](SETUP.md#4-客户端使用)

**本机 MCP 的凭据留在哪里？** HTTP/SSE 请求头和 stdio 子进程环境由 Windows 本机的 MCP 代理管理，VPS 通过桥接发起工具调用。项目 `.mcp.json` 需要用户批准后才进入代理。[配置参考](CONFIGURATION.md#本机-mcp)

**图片或 PDF 无法读取？** 先确认客户端传入了仍可读取的本机文件路径。整个传输帧上限 16 MiB，PDF 可以减少页数，单张图片超限需要先压缩。[读取图片、PDF 与二进制](SETUP.md#读取图片pdf-与二进制)

**为什么找不到旧版的 `run / job`？** 1.3 把命令执行交给 Claude Code 原生 `Bash`，经 `device-pwsh / device-bash` 返回 Windows。文件工具由 `windows-workspace` 提供。[设计说明](ARCHITECTURE.md#3-文件与终端如何分工)

**升级到 1.3 时需要先卸载 1.x 吗？** 不需要。可保留旧安装，用本版安装器迁移 T3 注册并验证客户端。[从 1.x 迁移](SETUP.md#5-从-1x-迁移)

**如何反馈问题？** 先运行 `node .\src\cli\manage.mjs diagnose`，报告脱敏版本、客户端入口、报错阶段和最小复现步骤。安全问题走私密报告通道。[安全说明](../SECURITY.md)
