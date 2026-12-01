# 架构与数据流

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
    SHIM <-->|"SSH / stream-json"| RELAY["VPS Claude CLI Relay<br/>(claude-stream-relay)"]
    MIRROR <-->|"按需单次 SSH (list/fetch/fork/delete/retitle)"| RMIRROR["VPS 远端镜像脚本<br/>(acp-session-mirror)"]
    RELAY --> CLAUDE["VPS 官方 Claude Code"]
    ADAPTER --> CLAUDE
    SHIM --> LOCAL["Windows 工作区执行门<br/>(读写/搜/命令/锁/规则)"]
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
| `remote/claude-stream-relay.mjs` | 在 VPS 端启动官方 `claude` CLI 与双向工具隧道，合并桥接工作区提示与宿主附加系统提示。 |
| `remote/acp-session-mirror.mjs` | 在 VPS 端响应单次按需镜像指令（`list` / `fetch` / `upload_fork` / `delete` / `retitle`），严格校验工作区绑定与 `O_NOFOLLOW` 文件归属。 |
| `plugin/`、`remote/remote-server.mjs` | 面向 CodexHost 宿主的 Harness Adapter API（协议 3）与公共诊断/选路/运行时模块。 |
| `plugin/runtime/`、`remote/tool-bridge.mjs` | Windows 工作区统一执行门：实现路径越界防护、文件写入内容哈希、写入协调锁、项目规则/Hooks 执行、`job-broker` 长任务管理及媒体导出。 |
| `installer/` | 环境探测、`configure.py`、`prepare-local.py`、`prepare-mcp.py` 与支持回滚日志的两端事务部署器 `deploy-transaction.py`。 |

---

## 项目身份边界与写入安全门

1. **项目身份指纹**：Windows 本机利用首次生成的 UUID `machine-id` 与规范化项目根目录路径计算出 `projectId`；VPS 端 `workspace-map.mjs` 在协调工作区下维护 `.windows-project.json` 校验该身份绑定，防止不同 Windows 机器、不同项目或 VPS 本机项目之间相互串线。
2. **双端 Schema 与路径守卫**：[工作区动作 Schema](../plugin/runtime/workspace-request-schema.json) 同时约束 VPS 工具端与 Windows 执行门。任何读写、搜索或删除在 Windows 落地前均需解析真实路径并验证不可通过符号链接逃逸出项目根目录。
3. **写入协调锁与同步 Hooks**：结构化编辑（`edit` / `write`）及本地命令生命周期共用基于项目标识的写入协调锁，且修改可要求传入原文件 `expectedHash` 防止覆盖外部修改；执行前匹配 `.claude/settings*.json` 与同步 `command` Hook。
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
| **图片与 PDF 附件缓存** | Windows 源图 + VPS 会话缓存 | 单文件 ≤ 5 MiB 经安全通道导出供远端 `Read` 查看，每次复用核对权限与内容哈希；客户端预览优先映射回 Windows 原文件。详见 [附件指南](ATTACHMENTS.md)。 |
| **安装事务与回滚日志** | 两端各自保留 | 位于 Windows `transactions/` 与 VPS 备份暂存目录，供故障回滚使用。 |
