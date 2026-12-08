<p align="center">
  <img src="docs/assets/icon.svg" width="72" height="72" alt="">
</p>
<h1 align="center">T3 Claude VPS</h1>
<p align="center"><strong>Claude 账号留在 VPS，代码、工具与 MCP 留在你的 Windows 电脑上。</strong></p>
<p align="center">
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.3.0--alpha.1-D97757?style=flat" alt="Version v1.3.0-alpha.1"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/actions/workflows/checks.yml"><img src="https://img.shields.io/github/actions/workflow/status/Barometer-2002/t3-claude-vps/checks.yml?branch=main&amp;style=flat&amp;label=main%20build" alt="Build (main)"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Barometer-2002/t3-claude-vps?style=flat" alt="License"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/stargazers"><img src="https://img.shields.io/github/stars/Barometer-2002/t3-claude-vps?style=flat" alt="Stars"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/forks"><img src="https://img.shields.io/github/forks/Barometer-2002/t3-claude-vps?style=flat" alt="Forks"></a>
</p>
<p align="center">
  <a href="https://github.com/Barometer-2002/t3-claude-vps/releases/download/v1.3.0-alpha.1/t3-claude-vps-v1.3.0-alpha.1.zip"><strong>下载 Windows 安装包</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#四种接入方式对比">接入对比</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#acp-v1-接入">ACP v1</a> ·
  <a href="#文档导航">文档</a>
</p>
<p align="center"><sub>v1.3.0-alpha.1 预发布候选 · ZIP 直链在 GitHub Release 上传附件后生效</sub></p>

---

## 这个项目解决什么问题

如果 Claude Code 登录在一台个人 Linux VPS 上，而代码仓库、编译器和 MCP 工具都在 Windows 上，T3 Claude VPS 可以让客户端使用 VPS 上的 Claude Code，同时在 Windows 读写文件、执行命令和运行 MCP。项目文件无需同步到 VPS，本机 MCP 的连接凭据保留在 Windows。

---

## 四种接入方式对比

| 对比维度 | T3 Code 本机直连 | T3 Code + Claude VPS | T3 Code + ACP | 其他 ACP v1 客户端 |
| --- | --- | --- | --- | --- |
| Claude 登录与模型请求 | Windows | Linux VPS | Linux VPS | Linux VPS |
| 文件与终端执行 | Windows | Windows | Windows | Windows |
| 接入协议 | 本机 `stream-json` | `stream-json` 经 SSH 桥接 | ACP v1，经同一套桥接 | ACP v1 stdio，经同一套桥接 |
| 工具与会话界面 | T3 原生 | T3 原生工具卡片、审批和 Diff | 由 T3 ACP 界面呈现 | 工具卡片、会话列表和恢复随宿主支持 |

独立终端可直接运行交互式 Claude Code，会话中的本机工具走同一套桥接。

---

## 工作原理

<p align="center">
  <img src="docs/assets/v2-architecture.svg" width="880" alt="Windows 客户端经 SSH 连接 VPS。文件和 MCP 调用返回 Windows，终端通过 SSH 反向转发执行。">
</p>

1. **请求到 VPS**。Windows 启动器通过 SSH 连接 VPS 中继，由 VPS 上已登录的官方 Claude Code 发出模型请求。
2. **文件回 Windows**。`windows-workspace` 调用本机私有 FastCtx 做读、搜、列举。`edit` 和 `write` 由工作区执行层检查权限、锁和覆写条件，返回 Diff。本机 MCP 和 Hooks 同样在 Windows 执行。
3. **命令回 Windows**。原生 `Bash` 经 SSH 反向转发到 Windows 回环 `sshd`，执行 PowerShell 或 Git Bash。默认禁止 VPS 本机命令和 `scp` / `sftp`。

[架构与数据流](docs/ARCHITECTURE.md) · [配置与权限](docs/CONFIGURATION.md) · [安全说明](SECURITY.md)

---

## 入口与安装方式

| 入口 | 参数 | 安装后如何使用 |
| --- | --- | --- |
| T3 Code 原生 | `-Mode T3` | 打开 Windows 项目，在模型选择器选 **Claude VPS**。 |
| ACP v1 stdio | `-Mode Acp` | 在客户端添加自定义 Agent，命令使用安装器输出的 ACP 可执行文件路径。 |
| 独立终端 | `-Mode Chat` | 在 Windows 项目目录启动 `claude-vps.cmd`。 |
| T3 Code 与 ACP | `-Mode Both` | 同时注册 T3 Provider 和安装 ACP 包装器。 |

仍使用 CodexHost 插件时，继续用 [v1.2.1](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)。

---

## 快速开始

### 方式 A：让 Agent 引导安装

将完整解压后的候选包目录交给 Agent，请它按 [Agent 安装指南](docs/AGENT-INSTALL.md) 检查依赖和 SSH，再安装所需入口并验证本机文件读取。

### 方式 B：手动安装

Linux VPS 需要 **已登录的 Claude Code 2.1.0+、Node.js 22+ 和 Bash**。Windows 需要 **PowerShell 7、Node.js 22+、Win32-OpenSSH、FastCtx 与 .NET Framework 4 编译器**。ACP 在 Windows 上需要 Node.js 24+ 与 npm。[依赖和 SSH 配置](docs/SETUP.md)

解压完整 ZIP 后双击 [install.cmd](install.cmd)，选入口并输入 VPS 的 SSH 别名。也可在解压目录的 PowerShell 7 中运行下面的命令，先把 `my-linux-host` 换成自己的别名。SSH 输出 VPS 上的 Node.js 和 Claude Code 路径后，再执行安装。

~~~powershell
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes my-linux-host 'command -v node && command -v claude'
.\install.ps1 -SshHost my-linux-host -Mode T3
~~~

### 安装与首次使用

按上表启动所选入口。T3 Code 已经打开时，先重新加载客户端，再选择 **Claude VPS**。使用独立终端时，先在 PowerShell 进入本地项目目录，再运行安装器输出的命令。默认入口如下。

~~~powershell
& "$env:USERPROFILE\.claude-vps\v2\bin\claude-vps.cmd"
~~~

在 Windows 测试项目中创建 `bridge-check.txt`，写入任意一行。让 Claude 读取并复述，核对返回内容。[T3 Code 使用指南](docs/T3CODE.md)

---

## ACP v1 接入

只安装 ACP 时，在解压目录运行以下命令。

~~~powershell
.\install.ps1 -SshHost my-linux-host -Mode Acp
~~~

在客户端添加自定义 **stdio Agent**，把安装器输出的 `claude-vps-acp.exe` 完整路径填入命令字段。打开 Windows 项目后新建会话。客户端支持时，可在同一项目加载历史。升级后使用安装器给出的新路径。[ACP v1 指南](docs/ACP.md)

---

## 从旧版升级或卸载

v2 在 Windows 和 VPS 各使用独立的 `.claude-vps/v2` 目录。先保留旧版，用同一份新安装包更新两端，再验证新入口。旧版 `run / job` 改用 v2 的原生终端通道。

只停用旧入口时，在**对应旧版的解压目录**运行下表命令。v2 已接管同名 T3 Provider 时，由 v2 管理注册与回滚。要退出 v2 并停用旧 T3，先用 v2 回滚恢复原注册。

| 旧入口 | 在旧版目录运行 |
| --- | --- |
| T3 原生（1.0.0–1.2.1） | `pwsh -NoProfile -File .\install.ps1 -T3Only -Uninstall` |
| ACP（1.1.0–1.2.1） | `pwsh -NoProfile -File .\install.ps1 -AcpOnly -Uninstall` |
| CodexHost（1.0.0–1.2.1） | `pwsh -NoProfile -File .\install.ps1 -Disable` |

[旧版迁移、数据保留和回退](docs/COMPATIBILITY.md)

---

## 日常管理

| 操作 | 在 v2 解压目录运行 |
| --- | --- |
| 查看安装状态 | `node .\src\cli\manage.mjs status` |
| 诊断 Windows、VPS 和 Claude 登录状态 | `node .\src\cli\manage.mjs diagnose --live` |
| 恢复此前的 T3 Provider 注册 | `node .\src\cli\manage.mjs rollback` |
| 卸载本机 v2 | 双击 [uninstall.cmd](uninstall.cmd)。 |

[运维与排障](docs/OPERATIONS.md)

---

## 文档导航

- **架构与安全** · [架构说明](docs/ARCHITECTURE.md) · [安全说明](SECURITY.md)
- **安装与配置** · [安装指南](docs/SETUP.md) · [配置参考](docs/CONFIGURATION.md) · [迁移说明](docs/COMPATIBILITY.md)
- **客户端使用** · [T3 Code](docs/T3CODE.md) · [ACP v1](docs/ACP.md) · [附件与本机媒体](docs/ATTACHMENTS.md)
- **运维与开发** · [运维与排障](docs/OPERATIONS.md) · [常见问题](docs/FAQ.md) · [贡献指南](CONTRIBUTING.md)

---

本项目 fork 自 [vv-get-ti/claude-vps-bridge](https://github.com/vv-get-ti/claude-vps-bridge)，采用 [LGPL-3.0-only](LICENSE)。[变更记录](CHANGELOG.md)
