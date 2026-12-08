# 安装指南

## 1. 准备两端

Windows 需要 Node.js 22+、PowerShell 7、Win32-OpenSSH（含 `ssh.exe`、`sshd.exe` 和 `ssh-keygen.exe`）、`fastctx.exe` 及 .NET Framework 4 的编译器 `csc.exe`。可通过 `npm install -g fastctx` 安装 fastctx，也可在配置中指定现有二进制的路径。需要 `device-bash` 时安装 Git for Windows。安装 ACP 包装器需要 Windows Node.js 24+ 和 npm。

VPS 需要普通用户的可写主目录、Bash、Node.js 22+ 和已登录的 Claude Code 2.1.0+。在 VPS 上安装和登录 Claude Code。使用 T3 Code 时，先启动一次客户端以生成用户设置目录。[Claude Code 安装](https://code.claude.com/docs/en/setup) · [账号认证](https://code.claude.com/docs/en/authentication)

## 2. 验证 SSH

在 Windows 的 `%USERPROFILE%\.ssh\config` 中配置主机别名。下例使用占位主机名和用户名。

```sshconfig
Host my-linux-host
    HostName vps.example.com
    User YOUR_LINUX_USER
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
```

首次连接时，按 VPS 控制台提供的主机指纹核对后写入 `known_hosts`。随后在 PowerShell 中验证非交互登录，并确认远端能找到 Node.js 和 Claude Code。

```powershell
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes my-linux-host 'command -v node claude'
```

如果远端非交互 Shell 找不到命令，配置时用 `--remote-node` 与 `--remote-claude` 指定 VPS 上的绝对路径。[配置参考](CONFIGURATION.md)

## 3. 配置、安装与验收

解压完整发行包，双击 `install.cmd`。安装引导会选择接入方式、读取或配置 SSH 连接、检查本机依赖、部署中继、安装启动器并运行在线诊断。若 Windows 因下载来源限制运行，先核对发行包的 SHA-256，再在 ZIP 的属性中解除锁定并重新解压。

也可以在解压目录的 PowerShell 7 中运行以下命令。

```powershell
.\install.ps1 -SshHost my-linux-host -Mode T3
```

- `-Mode` 支持 `T3`、`Acp`、`Both` 和 `Chat`。选择 `Acp` 或 `Chat` 时跳过 T3 注册。[ACP 配置](ACP.md)
- 使用非默认 VPS 路径时，可传 `-RemoteRoot`、`-RemoteNode` 或 `-RemoteClaude`。已有对应版本的 VPS 中继时可用 `-SkipRemote`，安装后仍会检查连接和登录状态。
- 诊断通过后，用准备好的本地测试文件验证实际客户端。T3 Code 应显示本机文件内容与 Read 卡片，编辑测试文件时可核对审批和 Diff。ACP 使用安装输出的 Agent 命令验证读文件和会话重连。`chat` 从安装输出的终端入口启动，可用只读命令验证终端映射。[T3 Code 指南](T3CODE.md) · [运维与排障](OPERATIONS.md)
- 已有旧版安装时，可先确认继承的连接配置、工作区根目录和 T3 Provider 路径。[从旧版迁移](COMPATIBILITY.md)

## 4. 卸载或恢复原有 T3 注册

结束正在使用桥接的会话，再双击 `uninstall.cmd` 或在 PowerShell 7 中运行 `.\uninstall.ps1`。卸载会移除受管理的 Windows 版本和启动器，并恢复此前的 T3 Provider 注册。重新加载 T3 Code 后生效。手动添加的 ACP Agent 命令在对应客户端中移除或改回原路径。

本机项目、会话数据、VPS 中继、Claude 登录状态与 Windows 连接配置默认保留。需要同时删除 Windows 的桥接连接配置时，运行 `.\uninstall.ps1 -RemoveConfig`。如果只是恢复 T3 注册，可运行 `node .\src\cli\manage.mjs rollback`。[运维与排障](OPERATIONS.md)

将安装或卸载交给 Agent 时，使用 [Agent 安装指南](AGENT-INSTALL.md)。
