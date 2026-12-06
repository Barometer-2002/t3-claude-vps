# 安装指南

v2 的安装与部署命令见 [快速开始](../README.md#快速开始)。本页以下步骤对应 v1 的安装器。

本指南说明如何在 **Windows 本机** 与 **Linux VPS** 上完成前置检查、SSH 配对与首次部署。如想先比较 **T3 Code 原生、Claude VPS、T3 ACP 与纯 ACP** 的差异再决定安装组合，请先查看 [四种接入方式全量对比](COMPARISON.md)。

---

## 两端依赖

| 环境 | 必需组件与说明 |
| --- | --- |
| **Windows 本机** | **Node.js 24+**、**npm**、**PowerShell 7**（`pwsh`）、**OpenSSH 客户端**（`ssh`）、**Python 3.11+**；项目文本搜索需要 **ripgrep (`rg`)**；编译本机启动器 `.exe` 需要 .NET Framework 附带的 `csc.exe`。 |
| **Linux VPS** | **Bash**、**Python 3**、**Node.js 24+**、**官方 Claude Code CLI**（`claude`），使用拥有可写主目录的普通用户（不建议用无家目录系统账号）。PDF 渲染功能按需依赖 `pdftoppm`。 |
| **客户端宿主** | T3 Code 需至少安装并启动过一次以生成 `%USERPROFILE%\.t3`；如用于外部 ACP 客户端，准备支持 ACP v1 stdio 的宿主。 |

Claude Code 的安装与账号登录全部在 Linux VPS 终端完成，请参阅 [Claude Code 官方安装](https://code.claude.com/docs/en/setup) 与 [认证文档](https://code.claude.com/docs/en/authentication)。

---

## 1. 获取源码

```powershell
git clone https://github.com/Barometer-2002/t3-claude-vps.git
cd t3-claude-vps
```

---

## 2. 配置免密 SSH 与 VPS 登录

在 Windows `%USERPROFILE%\.ssh\config` 中定义 SSH 主机别名（示例使用虚构地址与占位用户名）：

```sshconfig
Host my-linux-host
    HostName vps.example.com
    User YOUR_LINUX_USER
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
```

首次交互登录以 VPS 控制台指纹为准写入 `known_hosts`，随后验证免密与远端依赖：

```powershell
# 1. 验证 Windows 非交互免密 SSH（部署与会话均依赖 StrictHostKeyChecking=yes）
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes my-linux-host 'printf "SSH_READY\n"'

# 2. 登录 VPS 核对命令行依赖并确认 Claude 已登录
ssh -t my-linux-host
```

在 VPS 终端内确认：

```bash
command -v python3 node claude
claude --version
claude auth status
# 若未登录：
claude auth login
```

> **若非交互 Shell 找不到 `node` 或 `claude`**：在下一步运行 `configure.py` 时通过 `--remote-node` 与 `--remote-claude` 传入 VPS 上的绝对路径（详见 [配置参考](CONFIGURATION.md)）。

---

## 3. 生成配置并部署

在源码根目录的 **PowerShell 7** 中执行：

### 方案一（推荐）：T3 Code 原生 `Claude VPS`（可附带 ACP）

```powershell
# 生成独立模式配置
python .\installer\configure.py --ssh-host my-linux-host --t3-only

# 仅部署 T3 原生接入（如需同时安装 ACP 包装器，加上 -WithAcp）
pwsh -NoProfile -File .\install.ps1 -T3Only -WithAcp

# 检查核心状态、Shim 与注册状态
node .\t3-native\manage-native.mjs status
node .\acp\manage-acp.mjs status
```

### 方案二：仅部署 ACP v1 包装器（不修改 T3 配置）

```powershell
python .\installer\configure.py --ssh-host my-linux-host --t3-only
pwsh -NoProfile -File .\install.ps1 -AcpOnly
node .\acp\manage-acp.mjs status
```

> **提示**：配置器默认写入仓库根目录的 `bridge-config.local.json` 并保留已有配置文件。若使用非默认数据目录或共存 CodexHost，参阅 [配置读取顺序](CONFIGURATION.md#连接配置) 与 [兼容说明](COMPATIBILITY.md)。

---

## 4. 部署后实机验证

1. **核心与链路诊断**：运行 `node .\plugin\diagnose.mjs --json`，核对远端 `claude-stream-relay` 健康探针与双工工具握手均为 `PASS`。
2. **T3 Code 验证**：重载或重启 T3 Code，打开任意本地 Windows 项目，选中 **Claude VPS**，发送一条只读提示读取项目内已知文本文件，确认返回本机文件内容与标准 Read 卡片。
3. **ACP v1 验证**：在目标 ACP 客户端配置 `%USERPROFILE%\.claude-vps\acp\claude-vps-acp.exe`（stdio），新建对话后测试退出重连并调用 `session/list`、`session/load`、`session/fork`、`session/set_title` 与 `session/delete`。
4. **写入测试**：使用可丢弃的临时测试文件验证权限审批确认与编辑 Diff 卡片。

日常升级、事务回滚与常见故障排查见 [运维与排障](OPERATIONS.md)。
