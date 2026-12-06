# T3 Code 使用指南

## v2 接入与验证

按 [v2 快速开始](../README.md#快速开始) 部署，再运行 `node .\src\cli\manage.mjs diagnose --live`。在 T3 Code 中选择 `Claude VPS` 并发送一条本地文件读取请求，随后可用测试文件核对审批、Diff 与回合后的额度更新。

桥接读取 Windows 的 `.claude/settings*.json`。`permissions.deny` 优先。Plan 模式阻止写入、命令执行和工具副作用，自定义 MCP 的只读工具需要完成发现、声明 `readOnlyHint: true` 和 `destructiveHint: false`，并由本机权限或 `CLAUDE_VPS_TRUSTED_MCP_SERVERS` 信任。`T3_MCP_ALLOW_TOOLS` 和 `T3_MCP_DENY_TOOLS` 可约束 T3 内置工具。

查看当前的 [功能对照与验收范围](V1-V2-对比.md)。

## v1 使用记录

安装后，T3 Code 用户设置中会注册一个独立的 **Claude VPS** Provider（实例 ID `claude-vps`，驱动 `claudeAgent`），拥有专属 `claude-home`。它与你原有的本机 Claude Provider 完全隔离并存，不改写原 `~/.claude`，也不修改 T3 Code 自身安装包文件。

如想对比 T3 原生接入、`Claude VPS`、T3 + ACP 与纯 ACP 的全部功能差异，见 [四种接入方式全量对比](COMPARISON.md)。

---

## 首次配置与验证

1. 按 [安装指南](SETUP.md) 完成 SSH、配置生成与部署，确认 `node .\t3-native\manage-native.mjs status` 各项探针通过。
2. 打开或重载 T3 Code，在右上角/模型选择器中选中 **Claude VPS**，打开一个本地 Windows 测试项目。
3. 发送一条只读验证指令（例如读取仓库 `README.md` 前几行），确认通过 Windows 工作区正确读出本地文件内容。
4. 按需使用测试文件验证：审批确认提示、本地 MCP 工具调用、图片/PDF 拖入预览，以及重启 T3 后的会话续接与分叉。

---

## 原生能力全貌

因为 **Claude VPS** 直接对接 T3 Code 原生的 `claudeAgent`（`stream-json`）通道，以下原生体验均已完整打通：

| 功能领域 | 实现机制与表现 |
| --- | --- |
| **5h / 7d 实时额度环 & 统计明细** | Shim 转发官方 `stream-json` 流，并在对话轮次结束按最小间隔主动向 VPS CLI 发送 `get_usage`，回传 `rate_limit_event` 更新顶部 5 小时 / 7 天额度环；累计令牌、平均缓存命中率、单轮费用与输出速率均完整显示。 |
| **模型控制与 `textGeneration`** | 支持会话内热切换模型、`effort` / `ultracode` / `fastMode` 切换，以及 T3 自动生成会话标题、Commit 消息、PR 描述与 Review Guide。 |
| **实时插话、分叉与回滚** | 完整支持运行中不断流实时插话（Active Steering）、会话分叉（`--fork-session`）、从指定历史轮次分叉以及 `--resume-session-at` 对话截断回滚；分叉与源会话共用当前 Windows 项目目录。 |
| **原生工具卡片与 Diff 预览** | 内置结构化工作区 MCP 工具（`mcp__windows-workspace__read/list/search/batch/edit/write`）与 `windows-workspace` CLI 共用同一套权限与 `stream-presenter.mjs` 展示层，统一还原为 T3 原生 `Read`、`Edit`、`Write`、`Grep`、`Glob` 与 `Bash` 卡片并在批准修改时展示 Diff 补丁（设 `CLAUDE_VPS_WORKSPACE_MCP=0` 可切回纯 CLI，`CLAUDE_VPS_RAW_TOOL_FRAMES=1` 可查看原始帧）。 |
| **SSH 复用与多 Worktree 并行** | Windows 端提供带闲置自动退出的本机命名管道 SSH 复用守护（`ssh-mux.mjs` + 远端 `ssh-mux-server.mjs`），减少新会话、标题生成与探测的重复握手延迟（远端未升级时自动回退直连）；同时按规范化 Git Worktree 根目录隔离写锁，支持多 Worktree 并行修改互不阻塞，且同一 Worktree 内父子目录共享互斥锁。 |
| **本机规则、`Skills` 与 Hooks** | 自动扫描 Windows 项目的 `AGENTS.md`、`CLAUDE.md`、`CLAUDE.local.md`、`.claude/rules/`；Shim 在输入 `/skill` 或 `/command` 时展开 Windows 本机 `.claude/{skills,commands}`（替换 `$ARGUMENTS`，不劫持内置命令）；并执行受支持的 `UserPromptSubmit` 与工作区命令 Hooks。 |
| **本机 MCP 代理** | 默认自动只读继承你本机 `~/.claude.json` 中的 `mcpServers`（含匹配当前项目路径的 `projects[cwd].mcpServers`），并叠加 `%USERPROFILE%\.claude-vps\mcp-servers.json`（覆盖/按项 `null` 屏蔽）及宿主下发的 `--mcp-config` / `mcp_set_servers`；由 Windows 进程内的 `LocalMcpHub` 连接本机 Streamable HTTP MCP 或拉起 Stdio MCP（工具读写执行权限与本机原生一致），URL、Headers、Auth Token 与 Env 全部留在 Windows，VPS 上仅通过 `mcp-local.py` 转发调用。 |
| **图片与 PDF 附件** | `windows-workspace media` 将图片/PDF 导出到 VPS 会话缓存（单文件上限 5 MiB；超 5 MiB 图片默认在 Windows 通过原生 `.NET System.Drawing` 或 `ffmpeg` 自动降采样为 JPEG 临时副本，大 PDF 支持 `pages` 分页或借本机 `qpdf`/`pypdf`/`pymupdf` 自动截取首页区间；无可用后端或仍超限时原件留在 Windows，原文件始终不变），Shim 维护 `.bridge-media` 到 Windows 源文件的映射，确保审批和读图预览卡片正常显示。详见 [附件与本机媒体](ATTACHMENTS.md)。 |

---

## 权限体系与 Plan 模式

每次工作区操作和本地 MCP 工具调用，都需要通过 **宿主客户端审批** 与 **Windows 桥接执行门** 双重校验；命令或 Stdio MCP 获准后，以当前 Windows 用户的本地系统权限执行：

1. **项目规则引擎**：读取项目及本机 `.claude/settings.json` / `.claude/settings.local.json`，按 **`permissions.deny` → `permissions.ask` → `permissions.allow`** 优先级判定。
2. **一次性审批绑定**：遇到 `ask` 规则或待审批写操作时，桥接会把审批按规范化请求摘要一次性绑定到当前 `sessionId`，并在本地执行时原子消费，防止参数被篡改重放。
3. **MCP 工具策略（`mcp-policy.mjs`）**：
   - T3 内置编排 MCP 受 `T3_MCP_ALLOW_TOOLS` / `T3_MCP_DENY_TOOLS` 约束；
   - **Plan 模式下**，仅放行内置只读白名单工具，或已通过发现且显式声明 `readOnlyHint: true` 与 `destructiveHint: false` 的可信自定义工具（缺省视为潜在破坏性并拦截）。

---

## 常见问题排查

| 现象 | 排查方式 |
| --- | --- |
| T3 里找不到 `Claude VPS` 或状态异常 | 运行 `node .\t3-native\manage-native.mjs status`，检查 `liveCheck`、T3 数据目录（`T3CODE_HOME`）与注册路径；更新后重启/重载 T3。 |
| 状态显示 `usesLegacyLocation` 为真 | 当前实例仍指向旧路径 Shim，运行 `pwsh -NoProfile -File .\install.ps1 -T3Only` 自动迁移到共享 `%USERPROFILE%\.claude-vps\shim`。 |
| 某本地 MCP 工具没有出现或调用被拒 | 检查 `permissions.deny` / `permissions.ask`、Plan 模式只读声明、`CLAUDE_VPS_TRUSTED_MCP_SERVERS` 及两端桥接版本是否一致。 |
| Windows 命令输出出现中文乱码 | 在环境配置中显式设置 `CLAUDE_VPS_CONSOLE_ENCODING`（如 `utf8` 或 `gbk`）。 |
| 中断任务后提示写锁被占 | 按 [运维与排障](OPERATIONS.md#4-断线任务核对与写锁回收) 先查询任务状态确认子进程退出后再显式 `reclaim`。 |

环境变量清单与 SSH 选路设置见 [配置参考](CONFIGURATION.md)。
