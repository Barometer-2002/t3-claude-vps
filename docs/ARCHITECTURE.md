# 架构与数据流

> **渐进式深度设计文档**：如需系统阅读 v2 分布式双层架构、官方单机与本方案的全程数据流对照、8 大功能板块效果判断及未来专属前端/CLI 扩展蓝图，请参阅 [架构设计与对照文档体系（L0–L3）](design/README.md)。

## v2 数据流

Windows 上的 `claude-vps.exe` 启动 `src/t3/bridge.mjs`，通过 SSH 与 VPS 的 `relay.mjs` 交换帧。Relay 启动官方 Claude Code CLI，转发 stream-json 及媒体和 transcript 请求。可选的 SSH 复用为不同会话提供独立通道。

工作区操作由 Windows 进程执行。`src/core/project.mjs` 负责项目身份，`workspace.mjs` 提供读写、搜索和媒体工具，`persistent-runner.mjs` 持久记录后台任务及日志。`permissions.mjs` 在工具派发时应用本机规则。T3 入口由 `src/t3/adapter.mjs` 转换工具卡片和审批信息。

ACP 包装器使用同一个 Windows 启动器。`acp/session-mirror.mjs` 从 VPS 上匹配的项目读取会话，镜像保存在本机桥接数据目录。上传分叉时保留目标项目绑定。

## v1 架构记录

项目的核心设计原则是 **身份与网络出口归 VPS，项目与扩展生态归 Windows**：官方 Claude Code 进程和账号登录态固定运行在 Linux VPS，模型产生的项目操作、本机 MCP 请求与权限审批沿着加密 SSH 通道回到 Windows 本地执行；T3 Code 原生入口与 ACP v1 入口共用同一套共享 Shim、VPS Claude CLI relay 与 Windows 工作区执行底座。

---

## 整体架构图

```mermaid
flowchart LR
    T3["T3 Code (claudeAgent)"] -->|"stream-json"| SHIM["Windows 共享 Shim<br/>(claude-vps-shim)"]
    ACP["ACP v1 客户端 / T3 ACP"] -->|"ACP v1"| WRAP["ACP 包装器<br/>(claude-vps-acp + workspace-presenter)"]
    WRAP -->|"CLAUDE_CONFIG_DIR"| MIRROR["本地隔离会话镜像<br/>(acp/session-mirror)"]
    WRAP -->|"stream-json"| SHIM
    HOST["CodexHost 宿主"] <-->|"SSH 协议 3"| ADAPTER["VPS 托管适配器入口"]
    SHIM <-->|"SSH / ssh-mux-v2 多路复用"| RELAY["VPS Claude CLI Relay<br/>(claude-stream-relay + ssh-mux-server)"]
    MIRROR <-->|"按需单次 SSH / 复用通道 (list/fetch/fork/delete/retitle)"| RMIRROR["VPS 远端镜像脚本<br/>(acp-session-mirror)"]
    RELAY --> CLAUDE["VPS 官方 Claude Code"]
    RELAY -.->|"Unix Socket (bridge_socket)"| WSMCP["远端结构化 MCP / PreToolUse<br/>(mcp-workspace + workspace-guard)"]
    ADAPTER --> CLAUDE
    SHIM --> LOCAL["Windows 工作区执行门<br/>(读写/搜/命令/Worktree 写锁/规则)"]
    HOST --> LOCAL
    SHIM --> MCP["Windows LocalMcpHub<br/>(HTTP / SSE / Stdio MCP)"]
```

---

## 核心模块职责

| 源码目录 / 文件 | 职责说明 |
| --- | --- |
| `t3-native/` | 在 T3 Code 用户配置中注册、检查与迁移独立的 **Claude VPS** Provider（`claudeAgent` 驱动）及专属 `claude-home`。 |
| `shim/` | 共享 Claude CLI 代理（`.cs` 启动器 + `claude-vps-shim.mjs`）：完成 SSH 选路、本机 `LocalMcpHub` 代理、`mcp-policy` 策略拦截、`usageSync` 额度刷新、`/skill` 展开、附件缓存路径还原、`stream-presenter` 原生工具卡片转换，以及 ACP 分叉首连上传。 |
| `acp/` | ACP v1 包装层（`claude-vps-acp.mjs`、`workspace-presenter.mjs`、`session-mirror.mjs`）：启动锁定的 `@agentclientprotocol/claude-agent-acp`，屏蔽本地 `fs`/`terminal` 能力与越权接口，美化工具卡片及历史回放，并通过隔离 `CLAUDE_CONFIG_DIR` 双向同步会话历史。 |
| `remote/claude-stream-relay.mjs` | 在 VPS 端启动官方 `claude` CLI 与双向工具隧道，按模式挂载结构化工作区 MCP（`mcp-workspace.py`）并合并桥接工作区提示与宿主附加系统提示。 |
| `remote/bridge_socket.py`、`remote/mcp-workspace.py`、`remote/workspace-guard.py`、`remote/windows-workspace` | 远端公共认证 Unix Socket 客户端、结构化工作区 MCP 服务、零二次派生 `PreToolUse` 权限守卫与 CLI 入口。 |
| `remote/ssh-mux-server.mjs`、`plugin/runtime/ssh-mux.mjs` | 双端 SSH 多路复用守护（`ssh-mux-v2`）：Windows 本地命名管道经双向 HMAC 握手复用单条常驻 SSH 上行，脱离调用方 Job Object 保活并在客户端断开时清理远端进程组；确认未派发时自动回退直连，结果未知绝不重放。 |
| `remote/acp-session-mirror.mjs` | 在 VPS 端响应单次按需镜像指令（`list` / `fetch` / `upload_fork` / `delete` / `retitle`），严格校验工作区绑定与 `O_NOFOLLOW` 文件归属。 |
| `plugin/`、`remote/remote-server.mjs` | 面向 CodexHost 宿主的 Harness Adapter API（协议 3）与公共诊断/选路/运行时模块。 |
| `plugin/runtime/`、`remote/tool-bridge.mjs` | Windows 工作区统一执行门：实现路径越界防护、文件写入内容哈希、按 Git Worktree 根（`writerId`）隔离的写入协调锁、单请求内环境复用、项目规则/Hooks 执行、`job-broker` 长任务管理及受限子进程媒体预处理导出。 |
| `installer/` | 环境探测、`configure.py`、`prepare-local.py`、`prepare-mcp.py` 与支持回滚日志的两端事务部署器 `deploy-transaction.py`。 |

---

## 项目身份边界与写入安全门

1. **项目身份指纹**：Windows 本机利用首次生成的 UUID `machine-id` 与规范化项目根目录路径计算出 `projectId`；VPS 端 `workspace-map.mjs` 在协调工作区下维护 `.windows-project.json` 校验该身份绑定，防止不同 Windows 机器、不同项目或 VPS 本机项目之间相互串线。
2. **双端 Schema 与路径守卫**：[工作区动作 Schema](../plugin/runtime/workspace-request-schema.json) 同时约束 VPS 工具端与 Windows 执行门。任何读写、搜索或删除在 Windows 落地前均需解析真实路径并验证不可通过符号链接逃逸出项目根目录。
3. **Worktree 写锁隔离与同步 Hooks**：系统在保持 `projectId`（与远端协调目录绑定）不变的前提下，按规范化 Git Worktree 根目录计算写锁键 `writerId`，使不同 Linked Worktree 之间写操作和命令完全并行、同一 Worktree 的根目录与子目录严格互斥；修改可要求传入原文件 `expectedHash` 防止覆盖外部修改，执行前匹配 `.claude/settings*.json` 与同步 `command` Hook。
4. **本地任务执行与快照分页**：命令由按需拉起的 Windows `job-broker` 独立托管，完整输出落盘保留，状态预览每流上限 64 KiB；代码搜索逐文件套用读取权限并将大结果集写入本地分页快照，旧日志由 [maintenance.mjs](../plugin/maintenance.mjs) 清理。

---

## 断线、中断与恢复机制

| 接入路线 | 断线与恢复语义 |
| --- | --- |
| **T3 Code / ACP（共享 Shim）** | 启动期通过 `SshRoutes.firstAvailable` 按配置顺序选路并缓存早期控制帧。若中途 SSH 断开或任务中断，已入队/运行的本地命令会保留持久化 `requestId`；重连后可查询任务终态与输出，确认子进程退出后方可显式 `reclaim` 回收项目写锁。会话本身可通过 `session/resume` / `session/load` 接着原 VPS 对话继续。 |
| **CodexHost（受管协议 3）** | 持久 `remote-server.mjs` relay 维护请求编号与确认游标，大响应分块、小响应优先；短时断连可在保留窗口内按游标恢复并去重，超出窗口时返回状态未知提示。 |

远端适配器最低版本要求见 [dependency-policy.json](../installer/dependency-policy.json)。

---

## 数据存放与跨机流向

| 数据类型 | 物理落盘位置 | 隐私与流向说明 |
| --- | --- | --- |
| **源码文件、搜索快照、任务日志** | Windows | 仅模型主动读取或回传的片段、搜索命中行和精简日志经过 VPS 进入对话上下文。 |
| **原生对话记录与分叉文件** | VPS（`~/.claude/projects/`） | ACP 启用时在 Windows `<acpDir>\claude-config\` 按需维护所属项目的脱敏副本镜像，不跨项目共享，不触碰本机 `~/.claude`。 |
| **Claude 账号凭据与模型线路** | Linux VPS | Windows 侧零凭据存储；ACP 禁用了 `logout` 与 `providers/*` 变更接口。 |
| **敏感环境变量与本机 MCP 鉴权** | 仅 Windows | 含 Key/Token/Auth 的环境变量、本地 HTTP MCP 的 URL/Authorization 头及 Stdio MCP 的启动配置均严禁发往 VPS。 |
| **图片与 PDF 附件缓存** | Windows 源图 + VPS 会话缓存 | 单文件 ≤ 5 MiB 经安全通道导出供远端 `Read` 查看，每次导出核对权限与内容哈希；客户端预览优先映射回 Windows 原文件。详见 [附件指南](ATTACHMENTS.md)。 |
| **安装事务与回滚日志** | 两端各自保留 | 位于 Windows `transactions/` 与 VPS 备份暂存目录，供故障回滚使用。 |
