# 更新记录

本 fork 的发行记录从 1.0.0 开始。当前安装和迁移见 [安装指南](docs/SETUP.md) 与 [迁移说明](docs/SETUP.md#5-从-1x-迁移)。上一版的源码、文档和安装命令见 [v1.2.1](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)。

## 1.3.0 · 2026-12-23

**1.3 的首个正式版。** 程序代码与 alpha.3 相同，这次只更新版本号和文档。从 1.x 升级请先看 [升级前必读](#升级前必读)，再按 [迁移说明](docs/SETUP.md#5-从-1x-迁移) 操作；已装 alpha 版的，用新版源码重新安装即可。

相对 1.2.1 的主要变化，细节见下面三个预发布版的记录：

- **重写为纯 Node 实现**，移除 Python 代码和 CodexHost 插件。
- **读取与搜索**改用 fastctx，锁定 0.2.3 并随桥接安装，不受全局版本影响。
- **命令**改用 Claude 原生 `Bash`，经 SSH 反向隧道在本机 PowerShell 7 或 Git Bash 中执行。
- **新增原生终端入口** `claude-vps`，与 T3 Code、ACP 共用同一套本机执行环境。
- **安装、诊断、回滚和卸载**统一由 `src/cli/manage.mjs` 完成，并提供 `install.cmd` / `uninstall.cmd` 引导。

### 验收状态（2026-12-23）

- 源码门禁：源码与公开内容检查通过。
- 隔离测试：154 项过 153 项，剩下一项受 [已知问题](docs/OPERATIONS.md#已知问题) 中的目录联接问题影响。
- 已安装运行环境：以相同程序代码的 alpha.3 验证，在已有的 alpha.1 安装上升级，在线诊断通过。
- 真实客户端：T3 Code 会话的读、搜、改和终端正常，审批卡片与 Diff 在 alpha.1 时人工确认过。原生终端和 ACP 入口未执行。

## 1.3.0-alpha.3（预发布）

**修复：全局 fastctx 升级后，桥接读不了文件。** fastctx 0.2.6 把 `read` 改名为 `inspect_local_file`，而 alpha.1 和 alpha.2 直接使用全局安装的那份，读取和修改已有文件随之失效。用过这两版的请升级。

### 改动

- fastctx 锁定为 0.2.3，随桥接装进各自的版本目录，不再查找全局安装。
- 不再需要预先安装 fastctx，安装过程改为需要 npm。
- 连接 fastctx 时核对所需工具，不兼容时报出版本、路径和缺少的工具。T3 Code 和 ACP 在会话启动时就检查。
- 新旧两种工具名都能识别。没有默认采用 0.2.6，是因为它的 `glob` 不再按 `.gitignore` 过滤，会列出 `node_modules` 和 `.git`。
- `diagnose` 检查当前版本自带的 fastctx，失败时给出原因。

### 文档

- 环境要求改为表格；运维文档按诊断、终端、升级、回滚、断线重新编排；安全说明的终端部分拆成条目，并补充安装时下载的依赖。
- 已知问题补充两条：`device-*` 终端里 Win32 `ssh.exe` 会卡住；后台进程可能读不了目录联接。alpha.1 记录的“测试未全过，原因未查明”即来自这两处。

### 验收状态（2026-12-22）

- 通过：源码与公开内容检查；在临时目录安装后，用真实账号经 VPS 完成列文件、读取、审批后修改和 PowerShell 读回。
- 通过（2026-12-23 补验）：在已有的 alpha.1 安装上升级，在线诊断通过，升级后的 T3 Code 会话读写正常。
- 部分通过：154 项本地隔离测试过 153 项，剩下一项受上述目录联接问题影响。
- 未执行：原生终端和 ACP 入口的真实验收。

## 1.3.0-alpha.2（预发布）

只改文档和署名，程序代码与 alpha.1 相同；功能变化见下面的 alpha.1。

- README 重写：说明三层分工和终端、T3 Code、ACP 三种用法，单列用到的开源项目。
- 设计说明、更新记录扩写；安全说明补充文件访问范围的取舍。
- 第三方声明补上：`read` / `grep` / `glob` 的工具说明改编自 [fastctx](https://github.com/yc-duan/fastctx)。
- 写明终端模式与本地原生的差别，其中**本机 Hooks 在终端模式下不执行**。终端入口尚未做真实验收。

## 1.3.0-alpha.1（预发布）

**1.3 是一次重写。** 两端的 Python 代码和 CodexHost 插件全部移除，只保留 Node 实现；相对 1.2.1 改动 170 个文件，删约 1.7 万行，增约 1 万行。设计与取舍见 [设计说明](docs/ARCHITECTURE.md)。它不能原地覆盖升级，需按 [迁移说明](docs/SETUP.md#5-从-1x-迁移) 安装到独立的 `.claude-vps/v2` 目录，可与 1.x 并存。

重写的方向是三层分开（交互与执行在 Windows，决策在 VPS）和直接复用现成实现：读与搜索改用 [fastctx](https://github.com/yc-duan/fastctx)，命令改用 Claude 原生 `Bash` 加 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) 的回环 `sshd` 做法，ACP 沿用 [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)。

### 升级前必读

- **文件访问范围扩大。** 1.2.1 把读写限制在项目根目录内；1.3 的文件工具可访问当前 Windows 用户能访问的任何路径。需要收窄请配置 `Read(...)` / `Edit(...)` 权限规则。
- **默认拒绝 VPS 本地命令和 `scp` / `sftp`。** 需要时设 `allowVpsBash: true`。
- **断线不再续传。** 中途断开即结束会话，未返回结果的写入和命令需自行核对，再 `--resume`。
- **没有任务管理器。** `run` / `job` 及 `reclaim` 取消，命令结束后子进程一并回收，常驻服务需用独立进程启动。

### 移除

- CodexHost 插件接入（继续使用 [v1.2.1](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)）。
- 工作区工具 `list`、`search`、`batch`、`media`、`run`、`job`；现在只有 `read`、`grep`、`glob`、`edit`、`write`。旧的 `list` / `search` / `media` 权限规则自动映射。
- 超过 5 MiB 图片的自动压缩；首轮附带的目录树与 Git 状态摘要。
- 环境变量 `CLAUDE_VPS_IMPORT_CLAUDE_MCP`、`CLAUDE_VPS_TRUSTED_MCP_SERVERS`、`CLAUDE_VPS_WORKSPACE_MCP`、`CLAUDE_VPS_WORKSPACE_SNAPSHOT`、`CLAUDE_VPS_ATTACHMENT_DIRS` 和 `CLAUDE_VPS_MEDIA_*`。`~/.claude.json` 里的 MCP 服务仍默认导入，要关闭某个服务请用覆盖层。

### 依赖变化

| | 1.2.1 | 1.3 |
| --- | --- | --- |
| Windows | Node 24+、Python 3.11+、ripgrep、PowerShell 7、OpenSSH 客户端 | Node 22+（ACP 24+）、PowerShell 7、OpenSSH **含 `sshd.exe`**、fastctx；`device-bash` 需 Git for Windows |
| VPS | Node 24+、Python 3、Bash | Node 22+、Bash、Claude Code 2.1.0+ |

### 文件与媒体

- 读、批读、搜索、Glob、图片、PDF 与十六进制查看统一由私有 `fastctx.exe serve` 提供。批读只把实际返回的文件记为已读。
- `edit`（单块与原子 `edits[]`）和 `write` 保留写锁、编码/BOM/CRLF、Diff 与覆写保护；覆盖已有文件前必须先读过且未被外部改动。
- 单帧上限 16 MiB，超限的调用返回可重试错误，会话不断开。

### 终端

- 改用 Claude 原生 `Bash`：本机回环 `sshd.exe` + 反向 `-R` 隧道，`device-pwsh` / `device-bash` 以单引号 heredoc 传脚本（适配自 CC Desk Tunnel，Apache-2.0）。
- 本机 `Bash(...)` 规则匹配 heredoc 正文，覆盖控制结构前缀、PowerShell 别名和拼接命令词。
- 反向转发端口监听在非回环地址或无法核验时拒绝启动。
- 启用 SSH 复用时，终端隧道沿实际命中的路由单独建立。

### 权限与本机环境

- 路径级文件规则可按路径拒绝或询问，对链接和 8.3 短文件名同样生效。
- 本机命令型 Hooks 由 VPS 上的 Claude Code 触发、在 Windows 执行，需要时镜像会话转录。
- 子目录和按路径限定的规则在首次访问匹配文件时注入。
- ACP 拦截范围扩大到 `read_text_file`、`write_text_file`、`terminal`、`create_terminal`。
- 仓库 `.mcp.json` 的服务须经 Windows 用户级配置批准。

### 安装与部署

- 提供 `install.cmd` / `uninstall.cmd` 引导和 `src/cli/manage.mjs`（配置、安装、诊断、回滚、卸载）。
- 切换远端版本前校验中继协议，本地激活失败时尝试恢复原目标。
- 默认会话关闭 Claude 的内置自动记忆。

### 许可

- 仓库仍为 LGPL-3.0-only。移植文件保留 Apache-2.0 归属，新增 `LICENSE-APACHE-2.0`、`NOTICE`。

### 验收状态（2026-12-11）

- 通过：源码与公开内容检查（本地及 CI）；T3 `approval-required` 编辑的审批卡片与 Diff（人工确认）；默认配置拒绝 `scp` / `sftp`。
- 部分通过：152 项本地隔离测试在 12-09 一次全过；12-11 复跑时单一环境内未全过，原因未查明。
- 未执行：本版源码的完整重装验证；ACP 客户端验收。
- 发布前验收项见 [贡献指南](CONTRIBUTING.md#发布前验收)。

## 1.2.1 · 2026-12-02

升级需要同时更新 Windows 端和 VPS 端。

- **结构化工作区 MCP**：新增远端 MCP 服务（`remote/mcp-workspace.py`，1.x 源码），提供 `mcp__windows-workspace__read/list/search/batch/edit/write`，与 `windows-workspace` CLI 共用权限检查和工具卡片展示。T3 原生与独立模式默认开启，ACP 默认关闭（`CLAUDE_VPS_WORKSPACE_MCP`）。内置服务占用 `windows-workspace` 名称，同名的自定义 MCP 会报错。
- **SSH 连接复用**：Windows 端常驻守护进程与远端复用服务（`remote/ssh-mux-server.mjs`，1.x 源码）共用一条 SSH 连接；确认请求未派发时回退直连，结果未知时不重放（`CLAUDE_VPS_SSH_MUX=0` 关闭）。
- **按 Git Worktree 隔离写锁**：不同 Linked Worktree 的写操作和命令可以并行，同一 Worktree 的根目录与子目录仍然互斥。
- **默认导入本机 MCP**：共享 Shim 现在默认只读导入 `~/.claude.json` 中的 `mcpServers`（含当前项目条目），其中的 Stdio 服务会在 Windows 本机启动；`CLAUDE_VPS_IMPORT_CLAUDE_MCP=0` 关闭。另支持 `~/.claude-vps/mcp-servers.json` 覆盖层，并新增 `manage-shim.mjs mcp-check` 连通检查。
- **大图片与 PDF 预处理**：超过 5 MiB 的图片在 Windows 端压缩副本后传输，PDF 支持 `pages` 分页导出；原文件不变（`CLAUDE_VPS_MEDIA_AUTO_COMPRESS=0` 关闭自动处理）。
- **首轮项目摘要**：会话首轮附带限长 4 KiB 的两层目录树与 Git 状态（`CLAUDE_VPS_WORKSPACE_SNAPSHOT=0` 关闭）。

## 1.2.0 · 2026-12-01

- **ACP v1 完整会话管理与双向隔离镜像**：新增本地会话镜像（`acp/session-mirror.mjs`）与远端镜像脚本（`remote/acp-session-mirror.mjs`），通过独立 `CLAUDE_CONFIG_DIR` 与按需单次 SSH 增量同步支持 `session/list`、`session/load`（支持历史 `windows-workspace` 工具卡片重放）、`session/fork`（分叉首次 `--resume` 自动安全回传 VPS）、`session/set_title` 与 `session/delete`；保持严格工作区身份校验与 `O_NOFOLLOW` 边界，不暴露其他 Windows 项目或 VPS 本机历史。
- **文档全面重写与四种接入对比**：新增四种接入方式全量对比（`docs/COMPARISON.md`，自 1.3 起移除），系统对比 T3 原生接入、T3 + `Claude VPS`、T3 + ACP 与 ACP 本身的功能覆盖与宿主边界；全面更新 `README.md` 与 `docs/*.md`，在首页内置 AI Agent 自动引导安装提示词并重绘双栏分层架构图。
- **ACP `initialize` 校验修复**：调整 `shim/claude-vps-shim.mjs` 中 `prepareInitializeControlRequest` 对已暂存顶层 `mcpServers` 的检查顺序，保留嵌套 `settings`/环境变量隔离，修复 T3 Code 下 `acpRegistry` 创建会话拦截本地 MCP 传递的错误。

## 1.1.2 · 2026-12-01

- 技能等能力的 YAML 元数据无效时仅跳过该能力并报告路径；显式调用错误能力时阻断，项目规则和权限错误仍保持阻断。
- 将 CodexHost 专用工具说明从通用工作区提示词中分离，仅在 CodexHost 受管入口加载；独立客户端在身份可确认时附带客户端标记。
- 增加中断任务写锁的显式回收：检查任务和租约身份、心跳与进程，已启动命令须由操作者确认后代进程已退出，保留回收后的租约记录。

## 1.1.1 · 2026-11-28

- ACP v1 客户端可用 `session/resume` 在重启后继续同一 Windows 工作区的 Claude 会话。
- 重写安装、配置、客户端使用、安全和维护文档，补充 ACP v1 专用指南，并按实际源码说明权限、附件、断线和恢复限制。

## 1.1.0 · 2026-11-27

- T3 Shim 把工作区操作呈现为 Read、Grep、Glob、Bash、Edit 和 Write 工具事件，可以附带本机生成的编辑差异。
- 新增 [ACP v1 包装器](docs/SETUP.md#acp-v1)，与 T3 接入共享 Windows Shim。独立模式的安装和诊断可跳过 CodexHost 适配器。
- VPS relay 合并宿主的 `initialize.appendSystemPrompt` 与桥接说明。文本读取增加 1 基行号参数。
- 执行侧拒绝未映射的工作区动作。安装器跳过未变更的本机文件，对暂时性 Windows 文件锁重试，并提供独立接入卸载。

## 1.0.1 · 2026-11-23

- **T3 额度刷新**。对话轮次结束时，shim 按最小间隔向 VPS 上的 Claude Code 补查额度，并在轮次结果前发送 5 小时和 7 天窗口的更新。查询超时或额度暂不可用时，照常返回对话结果。
- **Windows 写锁恢复**。Bridge 在启动命令前先记录启动意图。原执行器确认已退出后，如果记录表明命令尚未启动，或任务已有可靠的结束状态，下一个任务可以回收旧锁。执行结果仍不明的任务继续持有写锁，防止同一项目被并发写入。

## 1.0.0 · 2026-11-23

**T3 Claude VPS（`t3-claude-vps`）** 首个正式版本发布：聚焦 T3 Code 官方 `claudeAgent` 原生 Shim（`t3-native/`），同时完整保留上游 `0.14.1` 核心桥接底座与 CodexHost 0.20.0+ 插件兼容性（遵循 LGPL-3.0-only）。

**官方 `claudeAgent` 原生 Shim（`t3-native/` + `remote/claude-stream-relay.mjs`）**

- 注册独立的 `claude-vps`（显示名 **Claude VPS**，`driver: claudeAgent`）实例与专属 `claude-home`，完全不修改默认 `claudeAgent`、不触碰本机 `~/.claude`，也不修改 T3 Code 任何程序文件。
- Windows 轻量启动器（`claude-vps-shim.cs` → `.exe`）+ Node 代理（`claude-vps-shim.mjs`）经单条免密 SSH 直连 VPS `remote/claude-stream-relay.mjs`，直通原版官方 Claude Code `stream-json` 协议：
  - 原生支持顶部 **5h / 7d 实时额度圆环**（`get_usage` + `rate_limit_event`）、单套原生权限（`can_use_tool`）、原生 `textGeneration`（自动标题、Commit、PR 描述与 Review Guide）、`--resume` / `--fork-session`、`effort` / `ultracode` / `fastMode` 与缓存过期自动压缩。
  - 支持启动期多 SSH 线路自动故障切换（`SshRoutes.firstAvailable` + 启动前帧缓冲）、发送消息时自动展开 Windows 本机 `.claude/{skills,commands}`（替换 `$ARGUMENTS` 不劫持内置命令）、自动授权 T3 附件路径，并将 `bridge-instructions.md` 与本机项目规则合并入 `initialize.appendSystemPrompt`。
- **本机全量 MCP 代理与安全策略（`http-mcp-client.mjs` + `mcp-policy.mjs`）**：
  - 在 Windows 端代理 T3 内置 `127.0.0.1` HTTP MCP 与自定义 HTTP / Stdio MCP，按本机配置的 `url`、`headers` 或 `env` 连接服务或启动进程，并校验配置字段。
  - `LocalHttpMcpClient` 支持流式逐事件解析 SSE（收到匹配 JSON-RPC `id` 即刻返回，不等待长连接 EOF）、请求与 `DELETE` 关闭超时控制，明确区分会话失效（`-32001`）与结果不明（`-32002`）且严禁盲目重放有副作用调用。
  - 在 `tools/call` 前统一按本机当前权限模式（Plan 模式 Fail-Closed 仅放行只读白名单工具及显式声明 `readOnlyHint: true` 且非破坏性的自定义工具）、`T3_MCP_ALLOW_TOOLS` / `T3_MCP_DENY_TOOLS` 及本机项目 `.claude/settings*.json` `permissions.deny` 规则拦截。
- **远端读图 / PDF 路径双向回映射**：
  - 在 Windows 侧 `media-export` 执行时记录 VPS `.bridge-media/<session>/<sha256>.<ext>` 与 Windows 原始绝对路径映射（按 `projectId` 持久化至 `media-path-cache.json` 兼容 `--resume`）。
  - 自动将流向 T3 Code 的原生 `Read`（含分块 `stream_event` `input_json_delta`、`assistant` `tool_use`、`user` `tool_use_result`、Markdown 内联引用及 `can_use_tool` 审批弹窗）回映射为 Windows 原始路径，并在 `control_response.updatedInput` 回传时反向还原为 VPS 路径，确保 T3 Code 读图预览渲染正常。
- **本机 Hook 阻断、主动停止与断线任务找回**：
  - `UserPromptSubmit` 返回 `HOOK_BLOCKED` 等阻断错误时立即终止提交并向 T3 返回清晰原因，同时保持会话可继续。
  - `control_request: interrupt` 与 `SIGINT` / `SIGTERM` 接入本机 `cancel-jobs` 轮次任务取消并等待确认；SSH 中途意外断线时查询并保留原 Windows 任务 `requestId` 与状态，在后续/续接会话上下文中自动带出，禁止盲目重放。
- **原子暂存升级、回滚与状态区分**：
  - `manage-native.mjs` 支持 `.manage.lock`、Provider 归属校验、保留用户自定义配置、独立暂存目录编译并执行离线 `--self-test` 与实时 `--version --live` 校验后再原子切换与并发修改检测，失败自动回滚；`status` 明确区分 `cachedVersion`、`liveCheck` 与 `offlineSelfTest`。

**核心桥接、安装与文档**

- `remote/workspace-guard.py` 采用零改写设计（移除全部 `updatedInput` 改写，未转义单引号直接拒绝并提示 `\u0027`），修复 `auto` 模式下并发调用触发分类器拒批的问题，并放行 `ToolSearch`、任务工具与 `ExitPlanMode` / `EnterPlanMode`。
- `installer/configure.py` 与 `install.ps1` 支持 `--t3-only` / `-T3Only`（纯 T3 独立部署，无需 CodexHost）与 `-WithT3`（T3 + CodexHost 共存）；`plugin/manifest.json` 升级至 `1.0.0`。
- 移除过渡期的 Local ACP 适配器（`t3/`），将 `bridge-installation.mjs` 与 `mcp-policy.mjs` 收敛进 `t3-native/`，精简主分支结构并完成全套文档与深浅色矢量图示重绘。

---

## 上游基线记录（`vv-get-ti/claude-vps-bridge`）

### 0.14.1 · 2026-11-18

- 线路切换时记录归类后的失败原因与时间（例如 `dns-failed`、`cloudflared-error`、`connection-timeout`），`diagnose.mjs` 一并显示；原始 SSH/cloudflared 报错只在内存中归类，不写盘也不输出。

### 0.14.0 · 2026-11-18

适配官方 CodexHost 0.20.0 及以上版本，两端跟随官方最新版（已验证 0.21.0）。插件不修改宿主文件。

**宿主与依赖**

- VPS 依赖跟随官方 `@codexhost/cli` 最新版（最低 0.20.0）。新版本先通过包版本、插件 API 和适配器加载检查才启用，不通过则保留当前版本；升级校验同时比对依赖版本、适配器哈希、插件版本和协议，旧进程不会被误报为已升级。旧依赖保留，可随事务回滚。
- 插件版本只在 `plugin/manifest.json` 中定义，远端 health 读取同一来源。
- 插件不再复刻上游规则：fork 的轮次边界以官方适配器为准（0.21.0 起同一轮任意记录都可作为检查点），附件继承按官方实际保留的轮次授权；委派 CLI 的会话引用按通用规则校验，`thread answer` 等新子命令无需改插件。
- 从 CodexHost 任务中运行安装或停用时，宿主注入的默认 `CODEXHOST_DATA_DIR` 不再被当成自定义目录而阻断；三处检查共用同一判断。
- 删除为 CodexHost 0.16.1 提供的附件修复包和 `compatibility/` 目录；官方自 0.17.0 起已包含该修复。
- 部署按受管文件清单删除不再发布的文件，可随事务回滚；无法确认归属的文件保持原状。曾在本地试验的 VPS 启动预算脚本已撤回并随之移除。

**投递与附件**

- 投递结果区分三种：确定没送出、对端明确拒绝、结果未知。结果未知时向宿主报告异常，宿主暂停队列且不重放，避免同一条指令被执行两次。
- 只发图片、不写文字的消息不再丢图；图片和文档混排时只登记标记为图片的文件，正文中的路径仍不会成为附件。
- 重复读取同一图片或 PDF 时，本机重新核验权限和内容哈希后复用远端缓存，不再重复传输完整内容；缓存丢失或损坏时只补取一次纯读取。
- 大工具响应分块收集后一次拼接，上限仍为 48 MiB。

**会话与委派**

- SSH 连接仍在却长时间收不到数据时，只要待处理的都是只读请求、且没有进行中的轮次或本机操作，就重连原 relay，用原请求编号取回结果，不重新提交。
- 传输改为桥接协议 3：两个方向按小块发送并按字节确认，控制消息和小回复可以插队，大响应不再堵住模型列表、健康检查等请求；超时或取消的请求按原编号通知 VPS 停止发送剩余部分，写操作仍为结果未知。
- 同一会话的并发读取合并；历史未变化时只传“未变化”标记，只追加了新轮次时只传新增部分。
- 新增可选 `sshRoutes`：支持直连、本机 SOCKS5 代理和 cloudflared，按顺序选路，失败或停滞时自动切换；插件自带 SOCKS5 转发。安装、诊断、升级校验共用同一套线路。
- VPS 观测每条 SSH 连接的实际入口，`diagnose.mjs` 显示当前线路、实际入口、两者是否一致和最近一次切换原因。
- 安装后需要执行 `codexhost stop` 再打开 CodexHost 才会生效：插件由共享后台加载，只关闭桌面窗口不会重新加载。`diagnose.mjs` 新增 `plugin-activation`，对比已安装与宿主实际加载的版本；安装器结束时给出启用命令。
- 账号额度查询不再阻塞打开会话、输出、追加指令和取消；查询失败时保留上次可靠数据。
- 委派中的子任务可以用 `thread send --steer true` 实时追加指令，沿用原写入预留；终态读取与追加同时发生时保留写锁。
- `windows-workspace` 字段写错（例如把 `argv` 写成 `args`）时直接报错并列出允许字段，不再静默返回帮助；所有操作的字段由同一份定义校验。
- 使用 `--format text` 启动委派不会再被记成结果未知、导致写锁无法释放；需要读取任务身份和终态的命令改用 JSON 执行，`compact` 照常返回。
- 关闭请求在远端确认后才完成；SSH 字节转发改用有界缓冲的轻量进程；补齐原生后台任务、本机持久任务和浏览器会话的空闲释放保护，状态未知时不回收。

### 0.13.6 · 2026-10-30

- 本机任务启动失败时区分三种情况：请求没送达、被拒绝、送达但没回复。只有最后一种才是结果不确定，并提示先用原编号查询。
- 用同一个编号重新提交时，从未被接收的任务会正常启动；已经接收的任务不会重复执行。

### 0.13.5 · 2026-10-30

- 给 Claude 的使用说明改为中文，默认用简体中文回复；用户规则指定其他语言时按规则执行。

### 0.13.4 · 2026-10-30

- 给 Claude 的使用说明明确语言要求：面向用户的文字（包括进度说明）按用户规则指定的语言书写，没有规则时跟随用户的语言，不受说明和工具输出是英文的影响。

### 0.13.3 · 2026-10-30

- 断线提示：回复进行中，重连超过 8 秒会在对话里显示“连接中断，正在重连”，恢复后提示一次；短暂抖动不提示。
- 多次重连失败时，说明发生了什么以及恢复后怎么继续，而不只显示底层错误。
- 提示由本机插件生成，断线期间也能显示。

### 0.13.2 · 2026-10-30

- 修复网络中断时插件导致整个 CodexHost 宿主退出的问题：所有插件与会话方法在断线时都返回结果或已知值，不再抛出未处理的错误。
- 修复 Windows 上命令已完成却被记为中断的问题：状态文件被其他程序短暂占用时稍后重试，同一文件的写入按顺序进行。
- 断线错误会写明是哪个操作失败；任务编号不合规时说明允许的字符。

### 0.13.1 · 2026-10-30

- 修正给 Claude 的 SSH 远程脚本写法：PowerShell 管道会在末尾补 CRLF，改为在远端用 `tr -d` 去掉。

### 0.13.0 · 2026-10-30

- 文件改动卡片在修改发生时出现在对话中，与原生 Codex 一致；回合结束只保留宿主自带的汇总卡片。
- 源码按运行位置整理为 `plugin/`（本机插件）、`remote/`（VPS 端）和 `installer/`（安装脚本），安装后的目录结构不变，已安装用户直接升级即可。
- 配置说明移至 `docs/CONFIGURATION.md`；附件修复下载链接指向最新版本。

### 0.12.0 · 2026-10-30

- 不再在聊天中插入“Windows 正在执行…”进度提示；短暂断线重连也不再提示，只在连接不可用时报错。
- 插件追加的提示不再占用 Claude 最终回答的位置；停止任务时只在确实停止了本机任务或无法确认时提示。
- 文件改动卡片只显示改动处及上下 3 行，不再把整个文件显示为重写。
- 返回给 Claude 的结果去掉进程号、令牌和日志路径，改动只返回增删行数，减少上下文占用。
- 项目规则每轮只注入一次，不再随每次工具调用重复出现；批量请求的上下文去重。
- Claude Code 保存的超长工具输出可以用 Read 分页读回，仅限当前会话自己的输出。
- 精简给 Claude 的使用说明，补充 JSON 中单引号的写法。
- 安装说明改用 `python`，下载链接指向最新版本。

### 0.11.1 · 2026-10-30

- 精简公开仓库与下载包，测试和性能脚本保留在本地开发目录。
- 清理测试说明与旧链接，保留源码语法、安装文件及公开内容检查。
- 桥接功能和安装流程保持不变。

### 0.11.0 · 2026-10-30

- 提供独立的 CodexHost 0.16.1 附件修复包，支持版本检查、备份与恢复。
- 对齐 CodexHost 0.16.1，受管理的远端 Claude 适配器固定为 0.16.1。

- 修复字面编辑中的特殊字符展开，以及目录搜索绕过文件级权限的问题。
- 搜索结果完整保存并分页读取；终态日志支持原始字节读取，不再卡在残缺字符。
- 结构化附件保留来源，普通正文路径不再自动上传；支持 UNC 路径，大附件交给 Claude 决定处理方法。
- 根目录和子目录共用规则导入解析；修复会话打开/关闭竞态与 relay 空锁恢复。
- 新链路使用单调控制序号去重，持续使用不再累积到固定请求次数上限。

- 命令完整输出保留在本机，不再轮转覆盖；聊天显示末尾预览，支持按任务分页读取全部输出，写入失败明确报错。
- 移除插件内置视频抽帧、FFmpeg 专用配置与诊断；工具和处理方法由 Claude 选择。
- 安装、升级与停用不再修改宿主；附件只消费公开接口输入，文本入口限制明确提示。
- 补齐远端登录 shell 程序发现、Claude 可执行校验、Python 选择与 SSH 路径诊断。
- 委派只使用当前会话的父线程与项目，移除全局最近会话回退和内部 mapping-store 查询。
- 保留原生模型与思考强度选择，实际响应模型仅在后台记录，不向聊天追加标注。
- 修复远端事件的会话身份映射，避免回合完成时出现身份持久化错误。
- 动态转发运行中追加能力；保留上游提示词缓存绝对到期值。
- 增加保留数据的停用/卸载入口与相关隔离测试。
- 插件展示名称改为 Claude VPS Bridge。
- 更新中文首页、文档导航和图标。
- 添加常见问题与中文反馈模板。

### 0.10.1

- 修复恢复会话时重复播报规则、Skills 和配置说明的问题。
- 规则、能力或兼容状态发生变化时才提示。
- 本机认证、接口和模型环境变量单独列出，不再计入兼容问题。

### 0.10.0

- 改进 SSH 连接恢复、队列和日志管理。
- 完善后台任务恢复、进程树取消、项目写入协调与 Git worktree 隔离。
- 合并回合准备请求，减少两端往返。
- 增加可选工具管理、诊断与任务日志维护入口。
