# 扩展底座：构建专属前端与专属 CLI 蓝图（L3）

`t3-claude-vps` v2 最大的长期价值不只是“给 T3 Code 或 Zed 当桥接器”——当你把 **层面一（高仿真协议前端）** 与 **层面二（Windows 本地执行 Harness + 双向传输底座）** 彻底解耦后，你实际上已经拥有了一套**可直接长出自己专属前端 UI 与专属 CLI 工具的分布式 Agent 内核**。

---

## 一、可 100% 零重写复用的内核资产

无论未来要造 **专属终端 CLI/TUI**、**专属桌面/Web 前端**，还是接入新的 IDE 协议，下面 6 个 `src/core/` + `src/remote/` 模块都可以**原封不动直接复用**：

| 内核模块 | 对外契约（稳定窄腰接口） | 复用价值 |
| --- | --- | --- |
| [src/core/workspace.mjs](../../src/core/workspace.mjs) | `createWorkspaceTools({ project, stageMedia, directMedia, writerRoot })` → `{ tools, execute, getMediaPathMap }` | 自带 `rg` 加速的 `read`/`list`/`search`/`batch`/`edit`/`write`/`media`，直接返回双轨 `{ modelResult, uiEvent }` |
| [src/core/persistent-runner.mjs](../../src/core/persistent-runner.mjs) + [runner.mjs](../../src/core/runner.mjs) | `createPersistentRunner(...)` → `{ tools, execute, cancelAll }` | 脱离前端进程存活的 Windows PowerShell / 可执行程序任务引擎、分页日志与 `reclaim` |
| [src/core/mcp.mjs](../../src/core/mcp.mjs) | `createMcpRouter({ workspace, runner, externalServers })` → `{ handleMcpMessage, consumeUiEvent, closeAll }` | 一站式 Stdio / Streamable HTTP / SSE 本机 MCP 联邦路由，凭据永不出机 |
| [src/core/permissions.mjs](../../src/core/permissions.mjs) | `createLocalPermissions({ projectRules, env })` → `decide(server, tool, args)` | 任何新前端天然继承本地显式 `deny`/`ask`/`allow` 规则与 `T3_MCP_*` 过滤（Plan 模式与命令审批交由原生 Claude Code 与宿主处理） |
| [src/core/context.mjs](../../src/core/context.mjs) + [hooks.mjs](../../src/core/hooks.mjs) + [transcripts.mjs](../../src/core/transcripts.mjs) | `loadProjectSnapshot`、`createProjectRuleContext`、`createHookBridge` | 完整复用用户已有的 `CLAUDE.md`/rules/Skills/Commands/Hooks 生态，零迁移成本 |
| [src/core/ssh.mjs](../../src/core/ssh.mjs) + [ssh-mux.mjs](../../src/core/ssh-mux.mjs) + [src/remote/relay.mjs](../../src/remote/relay.mjs) | [src/shared/wire.mjs](../../src/shared/wire.mjs) JSONL 帧通道（`claude_in` / `claude_out` / `stage_media` / `read_transcript`） | 协议无关的双向控制与数据底座，直接驱动 VPS 官方 Claude 大脑 |

---

## 二、怎么在这套底座上造自己的专属前端或 CLI？

```mermaid
flowchart LR
    subgraph NEW["未来只需新写：薄交互外壳（零执行业务逻辑）"]
        CLI["专属本地 CLI / TUI<br/>(终端交互 · Diff 高亮 · 快捷键审批)"]
        WEB["专属桌面 / Web / 手机端<br/>(WebSocket/HTTP 接入 · 会话列表 · 远程审批)"]
        IDE["已有：T3 原生 & ACP v1<br/>(src/t3/adapter.mjs + acp/)"]
    end

    subgraph CORE["已有 100% 复用：核心会话控制器 (Session Controller)"]
        CTRL["统一会话引擎<br/>· 驱动 relay.mjs<br/>· 直接消费 uiEvent（不再二次解析文本！）<br/>· 统一审批回调 & 中断/插话控制"]
    end

    subgraph EXEC["已有 100% 复用：Windows 本地执行 Harness"]
        W["workspace.mjs · persistent-runner.mjs<br/>mcp.mjs · permissions.mjs · hooks.mjs"]
    end

    CLI & WEB & IDE <--> CTRL <--> EXEC
```

### 1. 造“专属本地 CLI / TUI”比伪装 T3 更简单！
- 不再需要把 `windows-workspace` 的调用假装成 `stream-json` 里的 `Read`/`Edit` 字符串再让第三方宿主反向解析；
- 专属 CLI 可以**直接订阅核心层产出的结构化 `uiEvent`**（已经带有精确 `unifiedDiff`、`startLine`/`endLine`、`matches`、`stdout`/`stderr`、`exitCode`），渲染速度更快、信息零损耗；
- 直接复用 [src/core/project.mjs](../../src/core/project.mjs) 与 [src/core/config.mjs](../../src/core/config.mjs)，在任意 Windows 项目目录下敲一条命令就能启动带本地配置、本地 MCP、固定 VPS 账号的交互式终端！

### 2. 造“专属桌面 / Web / 手机端”只需在 Core 前面加一层 API 网关
- 本地执行内核保持作为 Windows 本机守护进程运行；
- 前端 UI 通过本地 HTTP/WebSocket（或经 VPS 反向注册的安全 WSS 通道）订阅 `uiEvent` 流、发送用户输入与审批决定；
- **关键优势**：即便从远端点击批准或查看进度，实际执行依然经过 Windows 本机的 `permissions.mjs`（显式本地规则）与 Worktree 写锁，安全性与桌面端完全一致。

---

## 三、底座下一阶段最值得补齐的 4 项基础设施

为了让未来的专属前端/CLI 直接站在一块“铁板”上，建议按以下顺序演进底座：

1. **P0 · 抽出独立的 `SessionController`（把 `src/t3/adapter.mjs` 里的通用会话编排与 T3 专属 `stream-json` 渲染拆开）**
   - 拆出后，T3 适配器只剩 150 行左右的格式映射；新写专属 CLI 或 Web 前端只需接 `SessionController` 的事件流即可。
2. **P1 · 传输层增加可选 WSS（443 端口 + 证书/SHA-256 指纹固定）与 30–60s 断线 ACK 续流**
   - 解决企业/校园受限网络封 22 端口问题，并让笔记本短合盖/切 Wi-Fi 时不断流、不丢思考帧。
3. **P1 · 补齐本地 Auto Memory 目录双向托管与 `~/.claude/agents/` 自动扫描**
   - 让用户的本地长期记忆与自定义子代理定义和规则/Skills 一样成为本地唯一真相源。
4. **P2 · 专属 CLI 原型（`t3-claude-vps chat` 或独立短命令）**
   - 基于 `SessionController` 直接提供终端流式交互、彩色 Diff 审批、后台任务面板与一键切换模型/Plan 模式。
