# 全程数据流对照：官方原生单机 vs v2 分布式桥接（L1）

本文沿着**一次完整开发回合的数据流动全程**（阶段 0 → 阶段 5），把「**官方原生单机 Claude Code**」与「**`t3-claude-vps` v2 分布式桥接**」并排走一遍，明确每一个环节的**协议载体、执行主体、作用与区别**。

---

## 阶段 0：进程启动、环境装配与握手

| 维度 | 官方原生单机（T3 / ACP → 本机 `claude`） | `t3-claude-vps` v2 分布式桥接 |
| --- | --- | --- |
| **启动入口** | 宿主直接启动本机 `claude.exe`（`stream-json` 或官方 `claude-agent-acp`） | 宿主启动 [launcher.cs](../../src/launcher/launcher.cs) 编译出的 `claude-vps.exe` → 拉起 [src/t3/bridge.mjs](../../src/t3/bridge.mjs)（ACP 客户端经 [acp/claude-vps-acp.mjs](../../acp/claude-vps-acp.mjs) 再拉起同一启动器） |
| **本地配置装配** | 本机 `claude` 自行读取 `~/.claude/*`、`.claude/*`、`.mcp.json`、`~/.claude.json` | Windows 端在连网前由 [src/core/project.mjs](../../src/core/project.mjs) 生成 `projectId`/`writerId` 并加载项目快照（`CLAUDE.md`/`AGENTS.md`/`.claude/rules/`/Skills/Commands/权限规则）；[src/core/mcp.mjs](../../src/core/mcp.mjs) 聚合本机全局、项目与宿主 MCP（**全部 URL/Header/Token/Env 留在本机**） |
| **跨机通道建立** | 无（单机管道） | [src/core/ssh.mjs](../../src/core/ssh.mjs) 按路线（direct / SOCKS5 / cloudflared）优先经 [src/core/ssh-mux.mjs](../../src/core/ssh-mux.mjs) 复用常驻 SSH 隧道拉起 VPS [src/remote/relay.mjs](../../src/remote/relay.mjs)，完成 `PROTOCOL_VERSION` 与能力集（`transcript_read`, `direct_media`）握手 |
| **VPS 大脑初始化** | 本机直接运行模型客户端 | `relay.mjs` 在 VPS 协调目录拉起官方 `claude` CLI（`>= 2.1.0`）：**通过 `--tools` 仅放行纯思考/规划/问答/子代理/联网/ToolSearch 工具，禁用 VPS 原生文件与 Shell 工具**；同时通过 SDK MCP 存根注入 `windows-workspace` 与本机第三方 MCP 名称（零凭据） |

**核心区别**：在阶段 0 结束时，宿主已经拿到了与原生一致的 `initialize` 响应；VPS 上的官方 `claude` 已经拿到了脱敏的项目规则上下文与工具清单；**本机凭据从未出境，账号登录态从未落盘 Windows**。

---

## 阶段 1：用户输入、命令展开与前置钩子

```mermaid
sequenceDiagram
    participant Host as T3 Code / ACP 客户端
    participant Adapt as src/t3/adapter.mjs (Windows)
    participant Core as context.mjs + hooks.mjs (Windows)
    participant Relay as relay.mjs + 官方 claude (VPS)

    Host->>Adapt: user 消息 (stream-json)
    Adapt->>Core: 检测 /skill 或 /command (避开内置命令)
    Core-->>Adapt: 本地展开模板 ($ARGUMENTS)
    Adapt->>Relay: claude_in (user 帧)
    Relay->>Adapt: control_request (hook_callback: UserPromptSubmit)
    Adapt->>Core: 注入全局规则 + 执行本机 UserPromptSubmit Hook
    Core-->>Adapt: additionalContext
    Adapt-->>Relay: control_response (含本地上下文)
    Relay->>Relay: 官方 claude 组装 Prompt 发往 Anthropic
```

- **官方原生**：所有 `/skill` 展开、规则读取、`UserPromptSubmit` Hook 均在本机 `claude` 进程内完成。
- **v2 桥接**：
  - [src/t3/adapter.mjs](../../src/t3/adapter.mjs) 在消息发出前即完成本机 `.claude/{skills,commands}` 展开（不劫持 `/clear`、`/compact`、`/model` 等官方内置命令）；
  - [src/core/context.mjs](../../src/core/context.mjs) 在首轮注入脱敏后的全局规则，在后续碰到子目录文件时**按需增量注入局部目录规则**，不破坏 Prompt Cache；
  - [src/core/hooks.mjs](../../src/core/hooks.mjs) 响应 VPS 发回的 `hook_callback`，在 Windows 本地执行用户配置的命令 Hook。

---

## 阶段 2：思考决策与实时显示流回传

- **官方原生**：本机 `claude` 收到 Anthropic SSE 后，直接向宿主 stdout 写 `stream_event`（思考/正文/工具入参 delta）与 `assistant` 帧。
- **v2 桥接**：
  1. VPS 官方 `claude` 直接经 **VPS 固定 IP 与官方登录态**与 Anthropic 通信；
  2. `relay.mjs` 将官方 `claude` 的 stdout 包装为 `claude_out` 帧经 SSH 隧道实时推回 Windows；
  3. **高仿真显示层改写（关键点）**：
     - 普通文本与思考增量（`stream_event`）**零修改直通宿主**，打字机体验与原生一致；
     - 一旦检测到 `mcp__windows-workspace__*` 或 `mcp__fastctx__(read|grep|glob)` 等工具调用，[src/t3/adapter.mjs](../../src/t3/adapter.mjs) 缓冲工具入参 JSON，按 1:1 语义即时改写为原生 **`Read` / `Edit` / `Write` / `Glob` / `Grep` / `Bash`** 工具块发出——**T3 Code 看到的完全是官方原生工具流**。

---

## 阶段 3：工具调用拦截、双保险审批与 Windows 执行闭环

这是整个分布式架构的核心引擎所在：

```mermaid
sequenceDiagram
    participant Brain as 官方 claude (VPS)
    participant Relay as relay.mjs (VPS)
    participant Adapt as adapter.mjs (Windows)
    participant Perm as permissions.mjs (Windows)
    participant Exec as workspace.mjs / runner / Local MCP (Windows)
    participant Host as T3 Code UI (Windows)

    Brain->>Relay: 决定调用 mcp__windows-workspace__edit (或 fastctx / run)
    alt 触发审批
        Relay->>Adapt: control_request (can_use_tool)
        Adapt->>Host: 改写为原生 Edit/Bash 审批卡片 (附 Diff / 路径还原)
        Host-->>Adapt: control_response (allow / deny)
        Adapt-->>Relay: 还原原始 MCP 参数回传给 VPS claude
    end
    Brain->>Relay: control_request (mcp_message: tools/call)
    Relay->>Adapt: 转发至 Windows
    Adapt->>Perm: 本地显式规则检查 (settings.json deny/ask/allow 与 batch 子项)
    alt 本地显式 ask 规则要求确认
        Adapt->>Host: 发起本地确认弹窗 (cvps-approval-*)
        Host-->>Adapt: 用户明确批准
    end
    Adapt->>Exec: 在 Windows 执行 (rg搜索 / 流式读 / Worktree写锁原子写 / PowerShell任务 / 本机MCP)
    Exec-->>Adapt: 返回 modelResult (精简省Token) + uiEvent (结构化Diff/行号)
    Adapt-->>Relay: control_response (mcp_message result 给 VPS 大脑)
    Brain->>Relay: 输出 user (tool_result) 帧
    Relay->>Adapt: 转发 tool_result
    Adapt->>Host: 结合 uiEvent 渲染原生 Read/Edit Diff/Grep/Glob/Bash 卡片
```

**两处精妙的分轨设计（为什么能既省 Token 又保证原生卡片！）**：
- **给 VPS 大脑看 `modelResult`**：经过紧凑排版与字节预算裁剪（例如带行号文本、`sha256`、`batch` 合并结果、清晰错误行号），最大化节省上下文 Token；
- **给本地前端看 `uiEvent`**：通过 `toolUseId` 精确关联（见 `mcpRouter.consumeUiEvent(toolUseId)`），保留完整 `unifiedDiff` / `structuredPatch` / `filenames` / `stdout` / `stderr`，直接喂给 T3 Code 生成 100% 原生 Diff 卡片和可点击路径，**完全不走 VPS 兜圈子**。

---

## 阶段 4：中断、实时插话、压缩重载与断连恢复

| 场景 | 官方原生单机 | `t3-claude-vps` v2 分布式桥接 |
| --- | --- | --- |
| **用户实时插话（Steering）** | 本机 `claude` 在工具继续运行期间接收新 `user` 帧 | `adapter.mjs` 直接透传新 `user` 帧给 VPS，**不强杀进行中的本机工具**，等显式 `interrupt` 才中断 |
| **用户主动打断（`interrupt`）** | 终止当前轮思考与本机子进程 | `adapter.mjs` 立即取消挂起中的本机审批与额度等待，向 VPS 转发 `interrupt`，并调用 `onInterrupt` 取消进行中的工具调用（**后台 `run` 持久任务可独立存活由 `job` 查询或 `job_control` 显式终止**） |
| **上下文压缩（`compact` / `clear`）** | 本机重载项目规则 | VPS 触发 `SessionStart(compact/clear)` 回调 → [src/core/context.mjs](../../src/core/context.mjs) 重新扫描 Windows 最新规则文件并回传 `additionalContext` 覆盖旧快照 |
| **网络瞬断 / 启动失败** | 无跨机链路 | 启动前（未派发任何有副作用调用）[src/core/ssh.mjs](../../src/core/ssh.mjs) 自动切换备用路由或从 `ssh-mux` 回退直连；**会话建立后绝不静默重放有副作用指令**，后台命令通过 [src/core/persistent-runner.mjs](../../src/core/persistent-runner.mjs) 脱离启动器存活并可跨会话 `job` 查询或受控 `reclaim` 回收写锁 |

---

## 阶段 5：回合收尾、本地 `Stop` Hook、额度环与 ACP 历史镜像

1. **本地 `Stop` 等回调与增量 Transcript 镜像**：
   - 本地 Hook 脚本需要读取 `transcript_path`（而官方会话 JSONL 写在 VPS 上）；
   - [src/core/transcripts.mjs](../../src/core/transcripts.mjs) 通过 `relay.mjs` 的 `transcript_read` 能力**只拉取自上次偏移后的新增字节**镜像到本地缓存路径，再把本地路径传给 Windows Hook 执行。
2. **顶部 5h / 7d 订阅额度环同步**：
   - 回合结束时，若本次未收到原生双窗口 `rate_limit_event`，`adapter.mjs` 主动发一条轻量 `control_request(get_usage)`（带 2s 超时与 10s 节流），把 VPS 真实订阅额度补发为原生 `rate_limit_event` 驱动 T3 顶部额度环。
3. **ACP 历史会话按需镜像**（仅 ACP 客户端路径）：
   - [acp/session-mirror.mjs](../../acp/session-mirror.mjs) 与 [src/remote/acp-session-mirror.mjs](../../src/remote/acp-session-mirror.mjs) 通过独立 `CLAUDE_CONFIG_DIR` 按需完成 `list`（未变更 0 字节）、`load`/`resume`（按需拉取）、`fork`（首次恢复 `wx` 回推 VPS）、`set_title` 与 `delete`，严密锁死项目边界。
