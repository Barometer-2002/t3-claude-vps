<p align="center">
  <img src="plugin/icon.svg" width="72" height="72" alt="">
</p>
<h1 align="center">T3 Claude VPS</h1>
<p align="center"><strong>Claude 账号留在 VPS，代码、工具与 MCP 留在你的 Windows 电脑上。</strong></p>
<p align="center">
  <a href="https://github.com/Barometer-2002/t3-claude-vps/tags"><img src="https://img.shields.io/github/v/tag/Barometer-2002/t3-claude-vps?sort=semver&amp;style=flat&amp;label=version" alt="Version"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/actions/workflows/checks.yml"><img src="https://img.shields.io/github/actions/workflow/status/Barometer-2002/t3-claude-vps/checks.yml?branch=main&amp;style=flat&amp;label=build" alt="Build"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Barometer-2002/t3-claude-vps?style=flat" alt="License"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/stargazers"><img src="https://img.shields.io/github/stars/Barometer-2002/t3-claude-vps?style=flat" alt="Stars"></a>
  <a href="https://github.com/Barometer-2002/t3-claude-vps/forks"><img src="https://img.shields.io/github/forks/Barometer-2002/t3-claude-vps?style=flat" alt="Forks"></a>
</p>
<p align="center">
  <a href="#快速开始"><strong>快速开始</strong></a> ·
  <a href="#四种接入方式核心对比">接入对比</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#acp-v1-接入">ACP v1</a> ·
  <a href="#文档导航">文档</a>
</p>

---

## 这个项目解决什么问题

如果你需要 **Claude 账号长期固定在一台 Linux VPS 上登录、走固定 IP 发起模型请求**，但日常的代码仓库、编译器、测试套与本机 MCP 工具全部在 **Windows** 上：

**T3 Claude VPS** 在 Windows 客户端前提供与本机 Claude Code 一致的调用入口——模型认证与对话推理留在 VPS，代码读写、命令运行、权限审批、`CLAUDE.md` / `Skills`、以及本机 HTTP / Stdio MCP 全部留在 Windows 本机安全执行，且本机敏感凭据（API Key、Token、私有 MCP 鉴权头）绝不发往 VPS。

> 本项目 fork 自 [`vv-get-ti/claude-vps-bridge`](https://github.com/vv-get-ti/claude-vps-bridge)（基线 `0.14.1`），在继承其 Windows 工作区安全沙箱、写入协调锁与 CodexHost 适配器基础上，新增了 **T3 Code 原生驱动接入（`t3-native` + `shim`）** 与 **完整会话镜像能力的 ACP v1 包装器（`acp/`）**，支持在完全不安装 CodexHost 的情况下独立使用。详见 [Fork 说明](docs/FORK_CHANGES.md)。

---

## 四种接入方式核心对比

下面一眼看清 **T3 Code 原生本机**、**T3 + Claude VPS（本项目原生，主力推荐）**、**T3 + ACP** 以及 **ACP 本身（标准 ACP 客户端）** 的差异；**完整 6 大维度 30+ 项细则矩阵**见 👉 **[四种接入方式全量对比](docs/COMPARISON.md)**。

| 对比维度 | ① T3 Code 原生接入<br>(`claudeAgent` 直连本机) | ② T3 Code + **Claude VPS**<br>(本项目原生桥接 · **推荐主力**) | ③ T3 Code + **ACP**<br>(本项目 ACP 接入 T3) | ④ **ACP 协议接入本身**<br>(`claude-vps-acp` vs 官方本机 ACP) |
| --- | --- | --- | --- | --- |
| **账号 / 模型 IP 位置** | ❌ 本机 Windows | ✅ **固定 Linux VPS** | ✅ **固定 Linux VPS** | ✅ 本项目走 **VPS**（官方包走本机） |
| **代码 / 命令 / MCP 位置** | 本机 Windows | ✅ **本机 Windows** | ✅ **本机 Windows** | ✅ **本机 Windows** |
| **底层协议与通道** | `stream-json` 直连本机 | `stream-json` → Shim → SSH → VPS Relay | ACP v1 → `claude-vps-acp` → Shim → SSH → VPS | 标准 ACP v1 stdio 通道 |
| **5h / 7d 订阅额度环** | ✅ 支持 | ✅ **100% 追平** | ❌ 不显示（T3 `acpRegistry` 未接 `usageLimits`） | 🟡 协议已发 `_meta["_claude/rateLimit"]`，视客户端支持 |
| **累计令牌 & 平均缓存命中** | ✅ 完整计算 | ✅ **100% 追平** | ❌ 显示 `—`（T3 未对 `claude-acp` 开明细采集） | ✅ `session/prompt` 返回值已带完整 `usage` 明细 |
| **上下文进度条 & 单轮费用** | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 |
| **会话内热切换模型 / 实时插话** | ✅ 完整支持 | ✅ **100% 追平** | ❌ 不支持切模型 / 插话降级重发（T3 ACP 限制） | 🟡 `set_config_option` / `cancel` |
| **会话列表 / 加载回放 / 分叉 / 改名 / 删除** | 🟡 T3 管理 + CLI 分叉 | ✅ **100% 追平**（含按轮分叉与回滚） | 🟡 后端已全打通，但 T3 自己管列表且 UI 禁 `fork` | ✅ **`list` / `load` / `fork` / `resume` / `delete` / `set_title` 全部支持**（本机隔离镜像按需同步 VPS） |
| **Read / Edit / Diff 工具卡片** | ✅ 原生卡片 | ✅ **`stream-presenter` 完整还原** | ✅ **`workspace-presenter` 完整还原** | ✅ **完整还原**（含 `session/load` 历史卡片重放） |
| **本地 MCP & 凭据安全** | 本机直用 | ✅ **Streamable HTTP / SSE / Stdio**；密钥不出机 | ✅ **Streamable HTTP / Stdio**（禁 `sse`/`acp`） | ✅ 同左；且剥离 `fs`/`terminal` 走安全门 |
| **适用客户端与结论** | 无需 VPS 固定 IP 的本机直连 | **T3 Code 日常开发首选主力** | T3 内备用或与 ACP 注册表统一验证 | **Zed / JetBrains 等任意 ACP v1 客户端** |

---

## 工作原理

<p align="center">
  <img src="docs/assets/t3-architecture.svg" width="880" alt="Windows 上的 T3 Code 原生驱动、ACP v1 包装器与 CodexHost 通过共享 Shim、LocalMcpHub 和双向加密 SSH 连接 Linux VPS 上的中继、远端镜像脚本与官方 Claude Code CLI。">
</p>

1. **请求上行**：Windows 上的 `claude-vps-shim.exe` 对上游伪装成本地 Claude CLI（`stream-json`），经单条 SSH 选路隧道启动 VPS 端 `claude-stream-relay.mjs`，拉起 VPS 上已登录的官方 Claude Code 发出模型请求。
2. **工具回传本机执行**：Claude 调用 `windows-workspace`（读/写/改/搜/运行/媒体/任务）或本地 MCP 时，请求沿 SSH 反向隧道回到 Windows 工作区运行门与 `LocalMcpHub`，逐一通过路径隔离、写入协调锁、项目权限规则（`allow`/`ask`/`deny`/Plan 模式）与同步 Hooks 后落地本机，再把精简结果送回 VPS。
3. **界面与历史镜像**：
   - 原生入口经 `stream-presenter` 把远端操作无缝还原为 T3 原生 Read/Edit/Grep/Glob/Bash 与 Diff 审批卡片，并在回合结束补查 5h/7d 额度。
   - ACP 入口使用官方 `@agentclientprotocol/claude-agent-acp@0.113.0` + `workspace-presenter` + 独立隔离镜像目录 `CLAUDE_CONFIG_DIR`（零轮询、仅头尾按需增量同步），在跨项目绝对隔离的前提下完整打通 `session/list` / `load` / `fork` / `delete` / `set_title` / `resume`。

---

## 入口与安装方式

| 入口 | 说明 | 文档 |
| --- | --- | --- |
| **T3 Code 原生 (`Claude VPS`)** | 注册独立 Provider `claude-vps`（`claudeAgent` 驱动）与专属 `claude-home`，与原生本机配置并存、不篡改 T3 自身文件。 | [T3 Code 使用指南](docs/T3CODE.md) |
| **ACP v1 (`claude-vps-acp.exe`)** | 面向 Zed / JetBrains / T3 ACP 通道或其他支持 ACP v1 stdio 的客户端，自带按项目隔离的会话镜像。 | [ACP v1 指南](docs/ACP.md) |
| **CodexHost 插件** | 保留兼容上游 CodexHost 插件桌面宿主入口（协议 3）。 | [兼容说明](docs/COMPATIBILITY.md) |

---

## 快速开始

### 方式 A：让你的 AI Agent 引导安装（推荐）

如果你正在使用 Claude Code、Codex、Cursor 或 Antigravity 等编程助手，直接把下面这段提示词原封不动发给它，它会主动检查本机环境并一步步引导你完成部署：

```markdown
请帮我在当前 Windows 电脑部署 `https://github.com/Barometer-2002/t3-claude-vps`（参考仓库里的 `README.md` 和 `docs/SETUP.md`）。先检查本机环境和现有的 `~/.ssh/config`，再一步步主动询问并引导我确认要连哪台 VPS、选择哪种接入方式，帮我完成 SSH 连通与登录检查、配置部署和状态验证，最后指导我在客户端里完成首次测试。不要跳过安全校验，也不要把我的私人配置提交进源码。
```

### 方式 B：手动命令行部署

**前提**：Linux VPS 已安装 Node.js 24+、Python 3 及登录好官方 Claude Code；Windows 已有 Node.js 24+、PowerShell 7、Python 3.11+、ripgrep（`rg`）、.NET `csc.exe`，并可用公钥 SSH 免密登录 VPS（完整前置见 [安装指南](docs/SETUP.md)）。

在源码根目录打开 PowerShell 7，将 `my-linux-host` 替换为你的 SSH 别名：

```powershell
# 1. 生成独立连接配置
python .\installer\configure.py --ssh-host my-linux-host --t3-only

# 2. 部署 VPS 桥接与本地 T3 原生接入（如需同时安装 ACP 包装器，加上 -WithAcp）
pwsh -NoProfile -File .\install.ps1 -T3Only -WithAcp

# 3. 验证两端链路与就绪状态
node .\t3-native\manage-native.mjs status
```

打开 T3 Code，打开任意本地 Windows 项目，在模型/Provider 中选择 **Claude VPS** 即可开始使用。

---

## ACP v1 接入

若只需要 ACP 包装器（不注册 T3 原生实例），或希望与 T3 共用共享 Shim：

```powershell
# 仅安装 ACP v1 包装器（包含共享 Shim 与远端镜像脚本部署）
python .\installer\configure.py --ssh-host my-linux-host --t3-only
pwsh -NoProfile -File .\install.ps1 -AcpOnly

# 检查 ACP 状态与端到端自检
node .\acp\manage-acp.mjs status
```

在客户端自定义 ACP Agent 中填入 `%USERPROFILE%\.claude-vps\acp\claude-vps-acp.exe` 的完整路径（stdio 模式）。详见 [ACP v1 指南](docs/ACP.md)。

---

## 日常管理

| 操作 | 命令 |
| --- | --- |
| 核心桥接全量诊断 | `node .\plugin\diagnose.mjs --json` |
| 查看 T3 原生状态 | `node .\t3-native\manage-native.mjs status` |
| 查看共享 Shim 状态 | `node .\shim\manage-shim.mjs status` |
| 查看 ACP 包装器状态 | `node .\acp\manage-acp.mjs status` |
| 更新本地与 VPS 部署 | `pwsh -NoProfile -File .\install.ps1 -T3Only -WithAcp` |
| 仅卸载 T3 接入 | `pwsh -NoProfile -File .\uninstall.ps1` |
| 仅卸载 ACP 接入 | `pwsh -NoProfile -File .\install.ps1 -AcpOnly -Uninstall` |

更多事务回滚、日志清理与故障定位步骤见 [运维与排障](docs/OPERATIONS.md)。

---

## 文档导航

- **架构与选型**：[四种接入方式全量对比](docs/COMPARISON.md) · [架构与数据流](docs/ARCHITECTURE.md) · [Fork 说明](docs/FORK_CHANGES.md)
- **安装与配置**：[安装指南](docs/SETUP.md) · [配置参考](docs/CONFIGURATION.md) · [兼容说明](docs/COMPATIBILITY.md)
- **客户端使用**：[T3 Code 使用指南](docs/T3CODE.md) · [ACP v1 指南](docs/ACP.md) · [附件与本机媒体](docs/ATTACHMENTS.md)
- **运维与开发**：[运维与排障](docs/OPERATIONS.md) · [常见问题](docs/FAQ.md) · [扩展接口](docs/EXTENDING.md) · [安全说明](SECURITY.md) · [贡献指南](CONTRIBUTING.md)

---

本项目 fork 自 [`vv-get-ti/claude-vps-bridge`](https://github.com/vv-get-ti/claude-vps-bridge)，采用 [LGPL-3.0-only](LICENSE)。[版本标签](https://github.com/Barometer-2002/t3-claude-vps/tags) · [构建状态](https://github.com/Barometer-2002/t3-claude-vps/actions/workflows/checks.yml) · [更新记录](CHANGELOG.md) · [LINUX DO](https://linux.do/)
