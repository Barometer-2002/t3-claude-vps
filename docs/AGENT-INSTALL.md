# Agent 安装指南

按用户的安装授权执行。默认目标是让 Windows 上的 T3 Code 使用 Linux VPS 中已登录的 Claude Code。用户已指定 ACP 或独立终端时，按其选择执行。

## 安装

1. 进入解压后的发行包目录，确认存在 `install.ps1`、`uninstall.ps1` 和 `src/cli/manage.mjs`。检查 Windows 和 PowerShell 7。T3 与 `chat` 需要 Node.js 22+，ACP 需要 Node.js 24+ 与 npm。本机还需要 Win32-OpenSSH、`fastctx.exe` 和 .NET Framework 4 编译器。缺失项见[安装指南](SETUP.md#1-准备两端)。
2. 优先复用现有桥接配置。需要新建连接且无法从现有配置确定目标时，只向用户确认 VPS 的 SSH 别名。用当前用户的 SSH 配置检查非交互登录和主机指纹。VPS 需要 Bash、Node.js 22+ 和已登录的 Claude Code 2.1.0+。账号需要登录时，由用户在 VPS 上通过官方流程完成，Agent 只读取登录状态。[验证 SSH](SETUP.md#2-验证-ssh)
3. 安装会切换 T3 Provider 的启动路径，正在运行的桥接会话可能中断，先确认没有会话在执行，或先告知用户。从发行包目录执行安装。已有可用的桥接配置时省略 `-SshHost`。用户指定其他接入方式时，把 `T3` 改为 `Acp`、`Both` 或 `Chat`。

```powershell
.\install.ps1 -SshHost my-linux-host -Mode T3 -Yes
```

4. 安装命令返回成功后，使用另一份临时测试文件验证真实客户端中的本机读取。用户授权编辑测试文件时，通过 T3 核对审批和 Diff。ACP 使用安装输出里的 Agent 命令，独立终端使用输出里的启动入口。报告源码、隔离测试、已安装运行环境、真实客户端四层结果，标明每层实际执行的检查。在线诊断通过时可以确认中继和登录状态，完整模型回合需通过客户端另行验证。

遇到同名 T3 Provider 的所有权冲突时，先核对该实例的来源和原启动路径。用户确认接管后才可使用 `-ConfirmTakeover`。如果只需要验证安装结果，可运行 `node .\src\cli\manage.mjs diagnose --live`。安装完成后应提示用户重新加载 T3 Code，ACP 设置使用新输出的命令。

## 卸载与验证

1. 确认用户要求卸载，等正在执行的桥接会话结束。
2. 从发行包目录运行 `.\uninstall.ps1 -Yes`。这会恢复原有 T3 Provider 注册并移除本机受管理的启动器和版本目录。仅在用户同时授权删除 Windows 桥接连接配置时，加 `-RemoveConfig`。项目、会话数据和 VPS 部署默认保留，由设备所有者另行管理。
3. 运行 `node .\src\cli\manage.mjs status`，检查当前版本记录已移除。原来有 T3 Provider 时，核对状态中的启动器路径已恢复。原来没有对应 Provider 时，核对 `claude-vps` 已从 T3 设置移除。若用户手动注册过 ACP，按授权移除对应项或恢复原路径。
