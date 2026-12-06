# ACP v1 使用与镜像架构指南

## v2 安装与客户端配置

在 Windows 上完成 [v2 快速开始](../README.md#快速开始) 的 SSH 和配置步骤，再从源码根目录安装。若只使用 ACP，可追加 `--skip-t3`。

```powershell
node .\src\cli\manage.mjs install --with-acp
node .\src\cli\manage.mjs diagnose
```

安装将锁定的 `@agentclientprotocol/claude-agent-acp@0.113.0` 放在对应版本目录。把安装输出中的 `local.acpPath` 填入客户端的自定义 ACP stdio Agent 命令字段。T3 的 `acpRegistry` 可使用 `source: registry`、`agentId: claude-acp` 和对应的 `commandPath`。每次升级后使用新输出的路径。

会话镜像位于 v2 的 `state/acp/claude-config`，列表按项目获取，加载或恢复时按需同步完整会话。客户端显示和所提供的会话操作随宿主而异。[隔离验收范围](V1-V2-对比.md)

## v1 指南记录

在任意支持自定义 **ACP v1 stdio Agent** 的 Windows 客户端（Zed、JetBrains、第三方 ACP 宿主或 T3 Code 的 ACP 通道）中，都可以使用 `claude-vps-acp.exe` 接入远端 VPS 上的 Claude Code。

包装器在内部直接启动官方锁定的 `@agentclientprotocol/claude-agent-acp`（`0.113.0`），通过 `CLAUDE_CODE_EXECUTABLE` 把底层 CLI 指给共享 [Shim](../shim/claude-vps-shim.mjs)，再配合 [工作区展示转换层](../acp/workspace-presenter.mjs) 和 [本地会话镜像](../acp/session-mirror.mjs)，使前端调用表现得尽量贴近本地官方 Claude Code，同时保证账号留在 VPS、文件操作与本地 MCP 留在 Windows。

与原生 T3 `Claude VPS`、T3 原生本机接入的详细能力差异见 [四种接入方式全量对比](COMPARISON.md)。

---

## 安装

先完成 [SSH 检查与两端依赖准备](SETUP.md#2-配置免密-ssh-与-vps-登录)。在源码根目录执行：

```powershell
# 1. 仅安装 ACP（自动包含共享 Shim 与 VPS 远端镜像脚本部署）
python .\installer\configure.py --ssh-host my-linux-host --t3-only
pwsh -NoProfile -File .\install.ps1 -AcpOnly

# 如已有 T3 原生接入并希望共用共享 Shim：
pwsh -NoProfile -File .\install.ps1 -T3Only -WithAcp

# 2. 验证包装器与共享 Shim 状态
node .\acp\manage-acp.mjs status
```

---

## 客户端接入配置

### 通用第三方 ACP v1 客户端

在客户端自定义 ACP Agent 配置中填写：

- **命令（Command）**：`claude-vps-acp.exe` 的绝对路径，默认 `%USERPROFILE%\.claude-vps\acp\claude-vps-acp.exe`（不展开环境变量的输入框请填完整路径）。
- **参数（Args）**：留空。
- **连接方式（Transport）**：`stdio`。
- **工作目录（`cwd`）**：你的 Windows 项目根目录绝对路径。

登录与模型认证完全使用 VPS 上官方 Claude Code 的登录状态，客户端无需单独登录。

### 在 T3 Code 中通过 ACP 通道测试/使用（可选）

> **重要提示**：在 T3 Code 里日常开发强烈建议直接使用原生 **[`Claude VPS`](T3CODE.md)**（不走 ACP）。T3 自身的通用 `acpRegistry` 驱动会屏蔽或未接通多项原生特性。

如要在 T3 Code 里启用 `Claude VPS ACP` 并解锁官方 `claude-acp` 图标与 `isClaude` 子代理识别：
- 若仅以 **本地自定义命令**（`source: "local"`）添加，T3 UI 会隐藏实例图标且不触发 `claude-acp` 子代理识别。
- 在 `%USERPROFILE%\.t3\userdata\settings.json` 的 `providerInstances` 中，可将实例设为 `"source": "registry"` + `"agentId": "claude-acp"` + `"commandPath": "C:\\Users\\YOUR_USER\\.claude-vps\\acp\\claude-vps-acp.exe"`（`driver: "acpRegistry"`）。这样 T3 会直接展示官方图标并启用 `isClaude` 子代理卡片识别，而实际启动的依然是 `claude-vps-acp.exe`。
- 但**即使切换为 `registry` 模式，受 T3 宿主 `acpRegistry` 自身限制**：T3 仍不会显示顶部 **5h / 7d 额度环**，统计面板的 **累计令牌 / 平均缓存命中** 仍显示 `—`（T3 未对 `claude-acp` 开启 `reportsPerTurnPromptUsage`），且不支持会话内热切模型、不断流实时插话与 UI 会话分叉。

---

## ACP v1 能力范围与安全收窄

| 能力项 | 状态 | 具体说明 |
| --- | --- | --- |
| **新建会话与多轮交互** | ✅ 支持 | 通过共享 Shim 经 SSH 连接 VPS Claude Code，支持图片/PDF 附件缓存映射。 |
| **文件读写与命令卡片** | ✅ 支持 | 移除客户端 `clientCapabilities.fs` 与 `terminal`，让桥接统一通过 `windows-workspace` 在 Windows 安全执行，并由 `workspace-presenter` 转为标准 `read` / `edit` / `search` / `execute` 与审批 Diff 卡片。 |
| **会话列表 (`session/list`)** | ✅ 支持 | 按 Windows `cwd` 从 VPS 按需增量同步变更会话的头尾元信息，严密隔离其他 Windows 项目与 VPS 本机历史。 |
| **加载回放 (`session/load`)** | ✅ 支持 | 拉取完整会话记录并通过官方 SDK 重放历史；重放前即绑定项目路径，历史中的 `windows-workspace` 调用同样还原为规范卡片。 |
| **跨重启续接 (`session/resume`)** | ✅ 支持 | 校验会话必须归属当前 Windows 项目，同步完整上下文后恢复对话。 |
| **会话分叉 (`session/fork`)** | ✅ 支持 | 基于本机隔离镜像创建分叉会话，并在分叉首次启动 `--resume` 前安全回传 VPS（`wx` 防覆写）。 |
| **改名与删除 (`set_title` / `delete`)** | ✅ 支持 | `session/set_title` 追加 `custom-title` 到 VPS；`session/delete` 同步移除 VPS 远端与本机镜像记录。 |
| **客户端本地 MCP** | 🟡 受控支持 | 放行 **Streamable HTTP** 与 **Stdio**（实际驻留 Windows `LocalMcpHub`，凭据不出机）；明确拒绝独立 **`sse`** 与 **`acp`** 传输（`-32602`）。 |
| **Provider 与认证控制** | ❌ 安全关闭 | 禁用 `providers/*`、`logout`、危险 `extraArgs` 及含密钥的 `env` / `settings` 覆盖，保住 VPS 登录态与本地凭据隔离。 |

---

## 本地隔离会话镜像（工作原理与资源消耗）

为了让 ACP 客户端获得**与本地直接调用 Claude Code 几乎无异的历史体验**，同时把 VPS 额外资源开销压到最低，包装器采用**按需单次 SSH + 本地隔离 `CLAUDE_CONFIG_DIR`** 的双端镜像方案（无常驻轮询进程，也不在正常对话每轮回传全量 `.jsonl`）：

1. **隔离目录**：包装器把官方 `claude-agent-acp` 的 `CLAUDE_CONFIG_DIR` 固定指向 `<acpDir>\claude-config`（可用 `CLAUDE_VPS_ACP_MIRROR_DIR` 覆盖），完全不触碰 Windows 原有 `%USERPROFILE%\.claude`。
2. **项目边界锁死**：Windows 与 VPS 通过 `workspace-map.mjs` 的 `.windows-project.json`（含 `machineId`、`projectId` 与规范路径）严格绑定。[远端镜像脚本](../remote/acp-session-mirror.mjs) 只扫描当前 Windows 工作区对应协调目录内的 `.jsonl`，且校验文件非常规链接（`O_NOFOLLOW`）及记录内 `cwd`。
3. **路径透明还原**：同步到 Windows 镜像目录时，自动把记录中的 VPS 协调目录 `cwd` 还原为 Windows `localCwd` 并同步修改时间 `mtime`，使官方 `@anthropic-ai/claude-agent-sdk` 在枚举、回放、分叉和改名时直接认出正确路径。
4. **低开销策略**：
   - **`session/list`**：客户端附上本地 `.mirror-index.json` 中已知会话的 `(mtimeMs, size)`；未变更文件传 **0 字节**；新建/变更文件仅提取头部 64 KiB + 尾部 64 KiB（`≤ 128 KiB` 的小会话直接作为完整镜像缓存），并带 2 秒同工作区内存缓存覆盖分页翻页。
   - **`session/load` / `session/resume` / `session/fork`**：仅在本地缺失、此前仅同步了头尾摘要或远端 `(mtimeMs, size)` 变化时才按需拉取全量文件；已是最新完整镜像时传 **0 字节**。
   - **`session/fork` 回传**：本地分叉后立刻首次拉起 Shim `--resume <forkId>` 时，若索引识别为未上传分叉，才在启动中继前一次性把分叉记录 `cwd` 还原为 VPS 路径并 `wx` 写入 VPS，后续再次恢复不再重传。

---

## 验证与卸载

安装完成与修改后可执行：

```powershell
# 运行状态、打包匹配、自检与本地 stdio 握手验证
node .\acp\manage-acp.mjs status

# 仅移除 ACP 包装器（保留共享 Shim、核心桥接和 T3 原生接入）
pwsh -NoProfile -File .\install.ps1 -AcpOnly -Uninstall
```

使用 `-AcpDir` 或 `-ShimDir` 自定义路径时，维护与卸载需传入相同参数；完整排障说明见 [运维与排障](OPERATIONS.md)。
