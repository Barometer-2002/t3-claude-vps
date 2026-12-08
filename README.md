<p align="center">
  <img src="docs/assets/icon.svg" width="72" height="72" alt="">
</p>
<h1 align="center">T3 Claude VPS</h1>
<p align="center"><strong>Claude 账号留在 VPS，代码、工具与 MCP 留在你的 Windows 电脑上。</strong></p>
<p align="center">
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-1.3.0--alpha.1-D97757?style=flat" alt="Version 1.3.0-alpha.1"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/actions/workflows/checks.yml"><img src="https://img.shields.io/github/actions/workflow/status/Barometer-2002/t3-claude-vps/checks.yml?branch=main&amp;style=flat&amp;label=main%20build" alt="Build (main)"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Barometer-2002/t3-claude-vps?style=flat" alt="License"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/stargazers"><img src="https://img.shields.io/github/stars/Barometer-2002/t3-claude-vps?style=flat" alt="Stars"></a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#升级卸载与日常管理">升级与卸载</a> ·
  <a href="#文档">文档</a>
</p>

---

## 适用场景

Claude Code 登录在一台个人 Linux VPS 上，而代码仓库、编译器和 MCP 工具都在 Windows 上。本项目让 T3 Code、ACP v1 客户端或独立终端使用 VPS 上的 Claude Code，同时在 Windows 读写文件、执行命令和运行 MCP。项目文件无需同步到 VPS，本机 MCP 的连接凭据留在 Windows。

当前版本 **1.3.0-alpha.1** 是预发布候选。它在 Windows 和 VPS 各使用独立的 `.claude-vps/v2` 目录，与 1.x 并存，目录名里的 `v2` 不是版本号。

## 工作原理

<p align="center">
  <img src="docs/assets/v2-architecture.svg" width="880" alt="Windows 客户端经 SSH 连接 VPS。文件和 MCP 调用返回 Windows，终端通过 SSH 反向转发执行。">
</p>

1. **请求到 VPS**：Windows 启动器经 SSH 连接 VPS 中继，由 VPS 上已登录的官方 Claude Code 发出模型请求。
2. **文件与 MCP 回 Windows**：`read`、`grep`、`glob` 由本机私有 FastCtx 执行，`edit`、`write` 由工作区执行层检查权限、写锁和覆写条件并返回 Diff。本机 MCP 与 Hooks 也在 Windows 执行。
3. **命令回 Windows**：原生 `Bash` 经 SSH 反向转发到 Windows 回环 `sshd`，执行 PowerShell 或 Git Bash。默认拒绝 VPS 本机命令和 `scp` / `sftp`。

详见 [架构说明](docs/ARCHITECTURE.md)、[配置参考](docs/CONFIGURATION.md) 和 [安全说明](SECURITY.md)。

## 入口

| 入口 | 安装参数 | 使用方式 |
| --- | --- | --- |
| T3 Code | `-Mode T3` | 打开 Windows 项目，在模型选择器选 **Claude VPS**。[使用说明](docs/SETUP.md#t3-code) |
| ACP v1（stdio） | `-Mode Acp` | 在客户端添加自定义 Agent，命令填安装器输出的 `claude-vps-acp.exe` 路径。[使用说明](docs/SETUP.md#acp-v1) |
| 独立终端 | `-Mode Chat` | 在 Windows 项目目录运行安装器输出的 `claude-vps.cmd`。[使用说明](docs/SETUP.md#独立终端) |
| T3 Code + ACP | `-Mode Both` | 同时注册 T3 Provider 并安装 ACP 包装器。 |

仍需要 CodexHost 插件时，继续使用 [v1.2.1](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)。

## 快速开始

**环境要求**

- Linux VPS：已登录的 Claude Code 2.1.0+、Node.js 22+、Bash。
- Windows：PowerShell 7、Node.js 22+、Win32-OpenSSH、FastCtx、.NET Framework 4 编译器。ACP 另需 Node.js 24+ 与 npm。

依赖和 SSH 配置见 [安装指南](docs/SETUP.md)。

**安装**

获取源码目录（`git clone` 或下载源码 ZIP 并完整解压），然后双击 [install.cmd](install.cmd)，或在该目录的 PowerShell 7 中运行下面的命令。先把 `my-linux-host` 换成你的 SSH 别名，并确认非交互 SSH 能找到 VPS 上的 Node.js 和 Claude Code。

~~~powershell
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes my-linux-host 'command -v node && command -v claude'
.\install.ps1 -SshHost my-linux-host -Mode T3
~~~

也可以把安装交给 Agent，见 [Agent 安装指南](docs/AGENT-INSTALL.md)。

**验证**

T3 Code 已打开时先重新加载客户端。在 Windows 测试项目里创建 `bridge-check.txt` 并写入一行，让 Claude 读取并复述。再运行 `node .\src\cli\manage.mjs diagnose --live` 检查两端与登录状态。

## 升级、卸载与日常管理

| 操作 | 命令或说明 |
| --- | --- |
| 查看安装状态 | `node .\src\cli\manage.mjs status` |
| 诊断 Windows、VPS 与 Claude 登录 | `node .\src\cli\manage.mjs diagnose --live` |
| 恢复此前的 T3 Provider 注册 | `node .\src\cli\manage.mjs rollback` |
| 卸载本机 1.3 | 双击 [uninstall.cmd](uninstall.cmd)，详见 [安装指南](docs/SETUP.md#6-卸载或恢复原有-t3-注册) |
| 从 1.x 升级、停用旧入口 | [迁移说明](docs/SETUP.md#5-从-1x-迁移) |
| 排障 | [运维与排障](docs/OPERATIONS.md) |

## 文档

| 文档 | 内容 |
| --- | --- |
| [安装与使用](docs/SETUP.md) | 环境、SSH、安装、T3 / ACP / 独立终端的使用、图片与 PDF 读取、从 1.x 迁移、卸载 |
| [Agent 安装指南](docs/AGENT-INSTALL.md) | 交给 Agent 执行安装和卸载时使用 |
| [配置参考](docs/CONFIGURATION.md) | 连接配置、权限开关、本机 MCP |
| [运维与排障](docs/OPERATIONS.md) | 诊断、升级、已知问题、常见问题 |
| [架构说明](docs/ARCHITECTURE.md) · [安全说明](SECURITY.md) | 模块分工与信任边界 |
| [验收记录](docs/IMPLEMENTATION-PLAN.md) · [贡献指南](CONTRIBUTING.md) · [变更记录](CHANGELOG.md) | 开发与发布 |

---

本项目 fork 自 [vv-get-ti/claude-vps-bridge](https://github.com/vv-get-ti/claude-vps-bridge)，采用 [LGPL-3.0-only](LICENSE)。第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
