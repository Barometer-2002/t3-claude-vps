# 架构说明（v2）

本文档为 `t3-claude-vps` v2 的唯一架构说明。旧的 `docs/design/` 多文件目录已移除。

## 1. 总体结构

v2 把文件和终端分成两条执行路径。文件工具经过 Windows 侧的 `windows-workspace` 调用，终端通过 Claude Code 原生 `Bash` 和独立的 SSH 反向转发回到 Windows。T3 和 ACP 的协议适配与 `chat` 的交互环境共用本地配置、策略和工具实现。

账号登录态与唯一官方 Claude Code 决策层运行在**单租户个人 Linux VPS**；项目文件、统一工具封装、本地规则/Hooks、外部 MCP 与前端适配运行在 **Windows 本机**。

```mermaid
flowchart TB
    subgraph L1["L1 · Windows 前端镜像层"]
        T3["T3 Code (stream-json)"]
        ACP["ACP v1 客户端"]
        CHAT["1x 交互终端 (claude-vps chat)"]
        ADAPT["src/t3/adapter.mjs + bridge.mjs"]
        ACPW["acp/ + acp-session-mirror.mjs"]
        T3 <--> ADAPT
        ACP <--> ACPW <--> ADAPT
    end

    subgraph L2["L2 · Windows 统一薄封装层"]
        FACADE["统一契约与策略\npermissions · project · context · hooks · transcripts\n16 MiB 帧预算 · withWriter 写锁 · 聚合去重"]
        FASTCTX["内置 fastctx.exe serve\nread(1-32批读/编码/hex/图/PDF) · grep · glob"]
        WRITE["极薄 edit(edits[]) + write\nBOM/CRLF · unifiedDiff · 覆写保护"]
        SSHD["CCDT 回环 sshd.exe\n127.0.0.1 · 一次性密钥 · Job Object\npwsh · Git Bash · sftp-server"]
        EXT["外部特殊 MCP (按需)\nLSP · 浏览器 · 记忆 · 文档"]
        FACADE --> FASTCTX
        FACADE --> WRITE
        FACADE --> EXT
    end

    subgraph NET["传输层 (Windows ↔ VPS)"]
        SSH["OpenSSH + 可选 ssh-mux\n反向 -R 隧道 (带 GatewayPorts 回环检查)\n· 终端 sshd 端口 (mux 开启时走独立同路由连接)\n· chat 模式 HTTP MCP 端口"]
    end

    subgraph VPS["VPS 思考决策层 (单租户个人 VPS)"]
        RELAY["src/remote/relay.mjs (零依赖)\n0700 会话目录 · 0600 ssh_config/私钥 · PID 感知清理"]
        CLAUDE["官方 Claude Code CLI\n保留原生 Bash / 规划 / 问答 / 子代理 / 联网 / ToolSearch\n禁用 VPS 本地 Read/Edit/Write/Glob/Grep/NotebookEdit"]
        RELAY <--> CLAUDE
        CLAUDE -->|"原生 Bash: ssh device-pwsh/bash <<'EOF'"| SSH
    end

    ADAPT <--> FACADE
    ADAPT <==> SSH <==> RELAY
    SSH <--> SSHD
    CHAT <-->|"PTY 与回环 HTTP（MCP / Hook）"| SSH
    CHAT <--> FACADE
```

---

## 2. 模块归属

| 层面 | 模块 | 职责 |
| --- | --- | --- |
| **前端镜像 (L1)** | `src/t3/adapter.mjs`、`src/t3/bridge.mjs` | `stream-json` 双向协议适配、原生工具卡片与 `structuredPatch` Diff、混合媒体内容块直通、额度事件、实时插话、热切模型 |
| **ACP 入口 (L1)** | `acp/claude-vps-acp.mjs`、`acp/session-mirror.mjs`、`acp/workspace-presenter.mjs`、`src/remote/acp-session-mirror.mjs` | ACP v1 stdio 包装、客户端能力收窄、隔离会话镜像与历史卡片呈现 |
| **交互终端 (L1)** | `src/cli/interactive.mjs` | `claude-vps chat` 1× 交互式终端（清除继承的 `CLAUDE_CODE_ENTRYPOINT` / `CLAUDE_AGENT_SDK_*`） |
| **文件只读/媒体封装 (L2)** | `src/core/fastctx.mjs` | 私有拉起本机 `fastctx.exe serve`（`MIT OR Apache-2.0`），在统一 `windows-workspace` 命名空间下提供 `read`、`grep`、`glob`（关闭 `replace`），维护规范化路径已读记录与 16 MiB 完整帧预算 |
| **文件写入 (L2)** | `src/core/workspace.mjs`、`src/core/task-coordination.mjs`、`src/core/atomic-file.mjs` | 极薄 `edit`（单块与原子 `edits[]`）+ `write`（新建/覆盖、BOM/CRLF 保留、Worktree 写锁、已读覆写保护、T3 `unifiedDiff`） |
| **终端执行 (L2, Step 2)** | `src/core/windows-ssh.mjs`、`src/core/git-bash.mjs`、`src/core/prepare-ssh.ps1`、`src/core/component-host.ps1` | 移植自 `cc-desk-tunnel`（`Apache-2.0`，保留 `NOTICE`）：普通用户回环 `sshd.exe`、单 SID DACL、一次性 Ed25519 密钥、Job Object 进程树回收、孤儿目录清扫 |
| **本地策略与环境 (L2)** | `src/core/permissions.mjs`、`src/core/project.mjs`、`src/core/context.mjs`、`src/core/hooks.mjs`、`src/core/transcripts.mjs` | `deny → ask → allow` 权限、`PreToolUse` `Bash` 检查与 heredoc 正文校验、`.claude/` 规则/Skills/Commands 展开、本地 Hook 回调与 transcript 同步 |
| **MCP 路由 (L2)** | `src/core/mcp.mjs`、`src/core/mcp-http.mjs` | 本地 Stdio/HTTP/SSE MCP 代理、凭据隔离、聚合 MCP 重复工具过滤（`fastctx__*`、`terminator` 文件/命令、`run_code`）、`chat` 回环 HTTP 桥 |
| **传输与中继** | `src/core/ssh.mjs`、`src/core/ssh-mux.mjs`、`src/core/socks-connect.mjs`、`src/shared/wire.mjs`、`src/shared/mux-streams.mjs`、`src/remote/relay.mjs`、`src/remote/ssh-mux-server.mjs` | SSH 多线容灾（建连前切换、建连后不重放）、可选 mux 复用、反向 `-R` 隧道与回环检查、VPS 零依赖 relay 与临时 `ssh_config` 生成 |
| **安装与诊断** | `src/cli/manage.mjs`、`src/launcher/launcher.cs`、`src/core/config.mjs` | 原子版本发布与回滚、Windows 启动器编译自检、T3 注册、`diagnose --live`（含 `fastctx` 与 `sshd.exe` 检查） |

---

## 3. 文件与终端如何分工

| 调用 | 执行与审批 | 退出后的行为 |
| --- | --- | --- |
| `read / grep / glob` | Windows 工作区经私有 `fastctx.exe serve` 读取项目内容，原生媒体结果沿桥接返回。 | 随会话关闭本机工具进程。 |
| `edit / write` | Windows 工作区校验项目路径、审批与覆写条件，通过 Worktree 写锁更新文件。 | 本机文件保留改动，返回哈希与 Diff。 |
| 原生 `Bash` | 本地策略校验设备别名和脚本，再经反向转发交给 Windows 回环 `sshd.exe`。`chat` 使用会话回环 HTTP Hook。 | 会话的 Job Object 回收子进程。通过终端直接写文件时，由 shell 自己执行，工作区写锁仅覆盖文件工具。 |

默认 `allowVpsBash: false`。VPS 原生 `Bash` 只接受受控设备命令，原生 `Read` 仅用于取回当前会话保存的输出。开启 VPS 访问的影响见 [安全说明](../SECURITY.md)。旧版任务运行器、媒体暂存和 CodexHost 插件接入保存在 1.x。版本迁移见 [兼容性说明](COMPATIBILITY.md)。

## 4. 暂未实施

以下能力暂未实施，后续按需单独立项：

- 用 `ssh2` 替换自研 `ssh-mux.mjs` + `ssh-mux-server.mjs`（1,061 行）
- 从 `src/t3/adapter.mjs` 拆出独立 `SessionController`
- 跨进程共享 MCP Hub（命名管道 + HMAC，参考 `cc-desk-tunnel`）
- Auto Memory 目录 Windows 本地双向托管
- WSS 443 传输层与 30–60s 断线帧序号 ACK 续流
- 默认内置 LSP MCP（当前可通过常规 MCP 配置按需挂载）

---

## 5. 第三方开源复用

- **`fastctx`**（`MIT OR Apache-2.0`）：提供 `read`、`grep`、`glob` 本地 Rust 执行引擎，由用户本机安装，不提交二进制进仓库。
- **`cc-desk-tunnel`**（`Apache-2.0`，commit `479f0ee`）：Step 2 移植 Windows 普通用户回环 `sshd.exe` 启动与 Job Object 监管脚本，保留版权与 `NOTICE`。
- 仓库自身 fork 自 `vv-get-ti/claude-vps-bridge`，遵循 [LICENSE](../LICENSE)（`LGPL-3.0-only`）。
