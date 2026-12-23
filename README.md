<p align="center">
  <img src="docs/assets/icon.svg" width="72" height="72" alt="">
</p>
<h1 align="center">T3 Claude VPS</h1>
<p align="center"><strong>Claude 在你的 VPS 上思考，在你的 Windows 电脑上干活。</strong></p>
<p align="center">
  <a href="https://github.com/Barometer-2002/t3-claude-vps/blob/main/CHANGELOG.md"><img src="https://img.shields.io/badge/version-1.3.0-D97757?style=flat" alt="Version 1.3.0"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/actions/workflows/checks.yml"><img src="https://img.shields.io/github/actions/workflow/status/Barometer-2002/t3-claude-vps/checks.yml?branch=main&amp;style=flat&amp;label=main%20build" alt="Build (main)"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Barometer-2002/t3-claude-vps?style=flat" alt="License"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/stargazers"><img src="https://img.shields.io/github/stars/Barometer-2002/t3-claude-vps?style=flat" alt="Stars"></a>
</p>
<p align="center">
  <a href="#三种用法">三种用法</a> ·
  <a href="#三层分开">三层分开</a> ·
  <a href="#用起来是什么样">能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#用到的开源项目">开源项目</a> ·
  <a href="#文档">文档</a>
</p>

https://github.com/user-attachments/assets/e4263c74-6b3e-45ff-a498-4313700e6ab2

---

对本机的 T3 Code 或 ACP 客户端来说，它就是一个 Claude Code。实际上 harness 被拆开了：**思考和决策交给 VPS 上的官方 Claude Code，工具在你的 Windows 电脑上执行，配置也读你本机的那一套。**

要解决的是这个处境：Claude 账号想固定登录在一台出口稳定的 VPS 上，本机不登录、不直连 Anthropic；可是项目、编译器、MCP 和 `CLAUDE.md` 全在本机。直接 SSH 上去用，Claude 面对的是 VPS 的文件系统；把账号搬回本机，又违背了初衷。

## 三种用法

同一套本机执行环境，三个入口，挑顺手的用。

| | 🖥️ 原生终端 | 🪟 T3 Code | 🔌 ACP 客户端 |
| --- | --- | --- | --- |
| **界面** | **Claude Code 原生终端界面** | T3 Code 图形界面 | 你用的编辑器或外壳 |
| **怎么打开** | 项目目录里敲 `claude-vps` | 模型选择器选 **Claude VPS** | 添加自定义 Agent |
| **安装参数** | `-Mode Chat` | `-Mode T3` | `-Mode Acp` |

`-Mode Both` 同时装 T3 和 ACP。

### 🖥️ 原生终端：像在本地敲 `claude`

~~~powershell
cd D:\code\my-project
claude-vps
~~~

安装器会把 `claude-vps` 放进 `%USERPROFILE%\.local\bin`（该目录已存在时）；如果提示找不到命令，改用安装器输出的 `claude-vps.cmd` 完整路径。

出现的就是 Claude Code 自己的终端界面。它不是仿写的：VPS 上的官方 `claude` 以交互模式运行，画面经 SSH 直接到你的终端，斜杠命令、权限提示、快捷键都是原版的。不同在于它操作的是你当前这个 Windows 目录。

~~~powershell
claude-vps chat --resume              # 接着上次聊
claude-vps chat --forward 3000:3000   # 把端口带到 VPS
~~~

和本地原生的差别：

- 读写文件显示为 `windows-workspace` 工具调用，不是原生的 Edit 卡片。
- 本机的 `CLAUDE.md`、规则、权限和 MCP 生效，但**本机 Hooks 不执行**。
- 本机自定义的 Skills / Commands 只以清单形式告诉模型，不会出现在 `/` 菜单里。

### 🪟 T3 Code：图形界面

打开 Windows 项目，模型选择器选 **Claude VPS**。改文件有 Diff，需要确认时弹审批卡片，还能看额度、用计划模式和 T3 自带的 MCP 工具。[使用说明](docs/SETUP.md#t3-code)

### 🔌 ACP：接到别的外壳

在支持 ACP v1（stdio）的客户端里添加自定义 Agent，命令填安装器输出的 `claude-vps-acp.exe` 路径。支持会话列表、续接、分叉、改名和删除。[使用说明](docs/SETUP.md#acp-v1)

## 三层分开

| 层 | 在哪 | 谁来做 |
| --- | --- | --- |
| 交互：输入、流式输出、审批、Diff、会话列表 | Windows | T3 Code、ACP v1 客户端，或独立终端 |
| 决策：模型请求、上下文、任务编排、账号登录 | VPS | 官方 Claude Code，经一个无 npm 依赖的中继收发 |
| 执行：读写文件、跑命令、MCP、Hooks、权限判定 | Windows | 本项目装配的本机环境 |

**它不是 API 反代。** 没有模拟接口，不改写发给模型的 HTTP 请求，也不把登录令牌取出来给别处用。和 Anthropic 通信的只有 VPS 上的官方 `claude` 进程。本项目桥接的是 Claude Code 对外的交互层：`stream-json`、MCP、工具审批和 Hooks。这不等于账号没有任何风险，服务条款仍需自己遵守。

## 用起来是什么样

**客户端里的交互照常工作**（指 T3 Code 和 ACP，终端模式的差别见[上面](#三种用法)）

- 流式回复、思考过程、子代理、`AskUserQuestion`、计划模式、随时中断。
- 工具调用显示为 Read / Grep / Glob / Edit / Write / Bash 卡片，改文件带 Diff，需要确认时弹审批。
- T3 Code 自带的 MCP 工具照常可用，调用回到本机执行。
- ACP 客户端可以列出、续接、分叉、改名和删除会话；5 小时与 7 天额度回报给客户端。

**干活用的是你本机的东西**

- 读、搜、改直接作用在本机文件上，项目不用同步，VPS 上不放代码。
- 模型用原生 `Bash` 发命令，实际跑在本机 PowerShell 7 或 Git Bash 里。
- 本机 MCP（stdio、Streamable HTTP、SSE）在 Windows 启动和连接，密钥与认证头不发给 VPS。

**本机的 Claude 配置继续生效**

- `CLAUDE.md` 与规则：全局的首轮注入，按路径限定的在第一次碰到匹配文件时注入。
- `settings.json` 里的 allow / ask / deny 权限规则。
- 命令型 Hooks：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`PreCompact` 等，在本机执行。
- Skills、Commands、Agents：模型拿到清单，用到时读本机文件。

**连接**

- 只走 SSH，不用在公网开新端口。可以配多条线路依次尝试（含本机 SOCKS5 代理），并可复用连接。
- 终端模式支持 `--forward` 把本机端口带到 VPS。

## 工具是怎么来的

原则是有现成的好实现就直接用，每种能力只留一个。

| 能力 | 实现 |
| --- | --- |
| `read` / `grep` / `glob`，含图片和 PDF | 随桥接安装的 [fastctx](https://github.com/yc-duan/fastctx)，版本锁定，它的 `replace` 和终端工具不开放 |
| `Bash` | Claude 原生工具；经 SSH 反向隧道进本机临时 `sshd`，做法改编自 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) |
| `edit` / `write` | 自己写的薄层：没读过或读后被改过的文件拒绝覆盖，保留编码与换行，同一 worktree 串行写入 |
| 联网搜索与抓取、待办、计划、子代理 | VPS 上 Claude Code 的原生工具 |

## 工作原理

<p align="center">
  <img src="docs/assets/v2-architecture.svg" width="880" alt="Windows 客户端经 SSH 连接 VPS。文件和 MCP 调用返回 Windows，终端通过 SSH 反向转发执行。">
</p>

以“修一个失败的测试”为例：

1. 你在 T3 Code 里发出请求，本机启动器经 SSH 交给 VPS 上的 Claude Code。
2. Claude 要看代码，`read` / `grep` 请求回到 Windows，读的是硬盘上的当前内容。
3. Claude 要改一行，T3 弹出审批卡片，你同意后本机写入并显示 Diff。
4. Claude 要跑测试，执行 `ssh device-pwsh`，经反向隧道进到本机的临时 `sshd`。

这个 `sshd` 只监听回环地址，密钥每次会话换一对，结束时连同子进程一起回收。细节见 [设计说明](docs/ARCHITECTURE.md)。

## 和相近做法的区别

| 做法 | 区别 |
| --- | --- |
| 本机直接跑 Claude Code | 体验最原生，但账号要登录在本机 |
| SSH 到 VPS 上跑 | 账号在 VPS，但操作的是 VPS 的文件和工具链 |
| [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) | 同样是 VPS 决策、操作本机，自带桌面和手机客户端，会话多端共用。本项目借了它的终端通道，区别在于接进现成的 T3 Code / ACP 客户端，读写走本机工具，权限、Hooks 和规则读本机配置 |

## 使用前要知道

- T3 Code 入口的读、搜、改和终端已用真实会话验证。**原生终端和 ACP 入口尚未做真实验收**，首次使用请先拿测试文件试一遍。
- 从 1.x 升级前，先看 [升级前必读](CHANGELOG.md#升级前必读)：文件访问范围、断线处理和后台任务都有变化。
- 只支持 Windows + Linux VPS，且 VPS 应由你**独占**。信任边界见 [安全说明](SECURITY.md)。
- 文件工具**不限制在项目目录内**，范围等于当前 Windows 用户权限，需要收窄请配权限规则。
- 默认不允许模型在 VPS 上执行命令或传文件。
- 中途断线会结束会话，不做续传；没返回结果的写入和命令要自己核对。

## 快速开始

**环境要求**

| | 必需 | 按需 |
| --- | --- | --- |
| **Windows** | PowerShell 7、Node.js 22+（含 npm）、Win32-OpenSSH（含 `sshd.exe`）、.NET Framework 4 编译器 | Git for Windows（`device-bash`）、Node.js 24+（ACP） |
| **Linux VPS** | 已登录的 Claude Code 2.1.0+、Node.js 22+、Bash | |

fastctx 由安装器下载，不需要自己装。

**安装**

下载源码并完整解压（或 `git clone`），双击 [install.cmd](install.cmd) 按引导走。也可以在该目录的 PowerShell 7 中运行下面的命令，把 `my-linux-host` 换成你的 SSH 别名。第一行确认免密登录可用、VPS 能找到 `node` 和 `claude`。

~~~powershell
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes my-linux-host 'command -v node && command -v claude'
.\install.ps1 -SshHost my-linux-host -Mode T3
~~~

也可以[交给 Agent 执行安装](docs/SETUP.md#交给-agent-执行)。

**验证**

重新加载 T3 Code，在模型选择器选 **Claude VPS**。在项目里放一个 `bridge-check.txt` 让它读出来，再运行 `node .\src\cli\manage.mjs diagnose --live` 检查两端与登录状态。

## 升级、卸载与日常管理

1.3 与 1.x 分目录安装（`.claude-vps/v2`，`v2` 不是版本号），可以并存。仍需要 CodexHost 插件时，继续使用 [v1.2.1](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)。

| 操作 | 命令或说明 |
| --- | --- |
| 升级 | 用新版源码重新运行 [install.cmd](install.cmd)，会话可能中断，先收尾再升级 |
| 查看安装状态 | `node .\src\cli\manage.mjs status` |
| 诊断 Windows、VPS 与 Claude 登录 | `node .\src\cli\manage.mjs diagnose --live` |
| 恢复此前的 T3 Provider 注册 | `node .\src\cli\manage.mjs rollback` |
| 卸载本机 1.3 | 双击 [uninstall.cmd](uninstall.cmd)，详见 [安装指南](docs/SETUP.md#6-卸载或恢复原有-t3-注册) |
| 从 1.x 升级、停用旧入口 | [迁移说明](docs/SETUP.md#5-从-1x-迁移) |
| 排障 | [运维与排障](docs/OPERATIONS.md) |

## 用到的开源项目

| 项目 | 在这里的角色 | 许可 |
| --- | --- | --- |
| [claude-vps-bridge](https://github.com/vv-get-ti/claude-vps-bridge) | 本项目的上游，fork 自 `0.14.1` | LGPL-3.0 |
| [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) | 回环 `sshd`、进程回收和终端别名布局的代码来源 | Apache-2.0 |
| [fastctx](https://github.com/yc-duan/fastctx) | 读取与搜索引擎（锁定 `0.2.3`），工具说明文字也沿用自它 | MIT 或 Apache-2.0 |
| [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) | ACP 入口底下的官方适配器（锁定 `0.113.0`） | Apache-2.0 |
| [Win32-OpenSSH](https://github.com/PowerShell/Win32-OpenSSH) | 本机 `sshd.exe` | BSD 类 |
| [PowerShell 7](https://github.com/PowerShell/PowerShell) · [Git for Windows](https://github.com/git-for-windows/git) | 终端的两种 shell | MIT · GPL-2.0 |

除前两项外，其余只在运行时调用或安装时下载，不随仓库分发。完整声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [安装与使用](docs/SETUP.md) | 环境、SSH、安装、各入口用法、从 1.x 迁移、卸载 |
| [配置参考](docs/CONFIGURATION.md) | 连接配置、权限开关、本机 MCP |
| [运维与排障](docs/OPERATIONS.md) | 诊断、升级、已知问题、常见问题 |
| [设计说明](docs/ARCHITECTURE.md) · [安全说明](SECURITY.md) | 取舍、流程、协议与信任边界 |
| [贡献指南](CONTRIBUTING.md) · [更新记录](CHANGELOG.md) | 开发与发布 |

---

本项目采用 [LGPL-3.0-only](LICENSE)，与 Anthropic 无隶属或认可关系。
