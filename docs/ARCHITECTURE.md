# 设计说明

本文说明 1.3 重写后的设计：为什么这么分、一次会话怎么走、各条边界在哪里。安全边界的完整条目见 [安全说明](../SECURITY.md)。目录名里的 `v2` 指安装目录代际，不是版本号。

## 1. 目标与取舍

目标是让本机的 T3 Code 和任意 ACP 客户端把它当成一个 Claude Code 来用，同时做到三件事：项目在本机操作，本机的 Claude 配置继续生效，只有思考和决策在 VPS。因此按层切分：

- **交互层（Windows）**：客户端协议、审批、卡片与 Diff。
- **决策层（VPS）**：账号登录态和官方 Claude Code，位于单租户个人 Linux VPS。
- **执行层（Windows）**：项目文件、工具、权限规则、Hooks 和 MCP。

切分点选在 Claude Code 自身的交互接口（`stream-json`、MCP、审批控制请求、Hooks），不在模型 API 上做反向代理：与 Anthropic 通信的只有 VPS 上的官方进程，Windows 不需要登录 Claude。

另一条原则是复用：能直接用的开源实现就不重写，自研部分只做衔接。从 npm 复用的程序都锁定版本，装进桥接自己的版本目录，不受全局安装和上游升级影响。

1.2.1 在两端用 Python 和 Node 自己实现读、搜、媒体处理、命令任务和断线续传。1.3 改为能复用就复用，两端只用 Node，各项能力只保留一个实现。

| 决定 | 换来什么 | 付出什么 |
| --- | --- | --- |
| 读、搜、Glob、图片、PDF 交给锁定版本的 fastctx | 不再维护扫描、编码识别和媒体暂存代码 | 每个版本目录多占约 50 MB，新版要主动适配；超过 16 MiB 的单张图片不再自动压缩 |
| 命令用 Claude 原生 `Bash`，经 SSH 反向转发到本机回环 `sshd` | 模型使用熟悉的工具；取消、退出码、流式输出由 SSH 和 shell 处理 | 没有任务管理器：命令结束即回收子进程；终端内写文件不受写锁保护 |
| 不再限制在项目根目录内 | 临时文件、跨仓库、下载目录可直接读写 | 文件工具的范围等于当前 Windows 用户权限，靠权限规则和审批收窄 |
| 断线即结束会话，不做续传 | 没有请求账本和游标恢复 | 中断的写入或命令结果需要人工核对，再用 `--resume` 继续对话 |
| 只保留 T3、ACP、`chat` 三个入口 | 一套本机执行层 | CodexHost 插件停留在 1.2.1 |

## 2. 总体结构

```mermaid
flowchart LR
    subgraph WIN["Windows"]
        HOST["T3 Code / ACP 客户端"]
        LAUNCH["启动器 + src/t3/bridge.mjs"]
        ADAPT["adapter.mjs\n协议适配 · 审批 · 卡片"]
        LOCAL["工具与策略\npermissions · hooks · context"]
        FILES["windows-workspace\nfastctx: read/grep/glob\nedit/write"]
        MCP["本机 MCP 路由"]
        SSHD["回环 sshd.exe\npwsh / Git Bash"]
        HOST <--> LAUNCH <--> ADAPT <--> LOCAL
        LOCAL --> FILES
        LOCAL --> MCP
    end
    subgraph VPS["个人 Linux VPS"]
        RELAY["relay.mjs（零 npm 依赖）"]
        CLAUDE["官方 Claude Code"]
        RELAY <--> CLAUDE
    end
    LAUNCH <==>|"SSH：JSON 帧"| RELAY
    CLAUDE -->|"ssh device-pwsh / device-bash\n经反向 -R 隧道"| SSHD
```

## 3. 文件与终端如何分工

| 调用 | 执行与审批 | 退出后的行为 |
| --- | --- | --- |
| `read / grep / glob` | MCP 请求回到 Windows，经私有 `fastctx.exe serve`（关闭 `replace`）读取。 | 随会话关闭本机工具进程。 |
| `edit / write` | 校验权限与覆写条件，持 Git Worktree 写锁，原子改名落盘。 | 本机保留改动，返回 SHA-256 与 Diff。 |
| 原生 `Bash` | 本机策略校验设备别名和脚本正文，再经反向转发交给回环 `sshd.exe`。 | Job Object 回收整棵进程树。 |

写入保护：覆盖已有文件前，本会话必须读过它，且之后没有被外部改过（按规范化路径、修改时间、大小）；可另传 `expectedHash`。沿用原文件的编码、BOM 和换行风格。`edits[]` 任一块匹配失败则整体不写。

默认 `allowVpsBash: false`：VPS 上的原生 `Bash` 只接受设备命令，原生 `Read` 只用于取回本会话保存的输出。Claude 在 VPS 上的 `Edit/Write/Glob/Grep` 不提供给模型。

## 4. 一次会话的生命周期

`src/t3/bridge.mjs` 的顺序如下。

1. **读取本机状态**：生成项目身份（`machine-id` + 规范化路径的哈希），快照 `CLAUDE.md`、规则、Skills、Commands、Agents、权限和 MCP 配置。
2. **启动终端**：普通用户权限起一个只监听 `127.0.0.1` 的 `sshd.exe`，生成一次性 Ed25519 密钥。
3. **连接 VPS**：按 `sshRoutes` 顺序选路，附加 `-R` 隧道。启动前检查转发端口只监听回环地址，查不了就拒绝启动。启用 mux 时隧道走同一路由上的独立 SSH 连接。
4. **握手**：中继检查 Claude Code ≥ 2.1.0，回报版本与能力。随后本机在后台连接 fastctx 并核对所需工具，不可用时直接报错，不等到第一次读取。
5. **启动 Claude**：Windows 发 `start` 帧（项目身份、CLI 参数、权限、MCP 名称、提示词、终端密钥）。中继在 `~/claude-vps-workspaces/` 下准备项目目录，建 0700 的会话目录写入 `ssh_config`、私钥、`settings.json`（关闭自动记忆）和提示词，然后启动 `claude`。
6. **转发回合**：双向转发 `stream-json`。适配器在中间处理审批、Hooks、MCP 请求和工具卡片。
7. **退出**：任一端结束即收尾，删除 VPS 会话目录，关闭本机 `sshd` 和 MCP 子进程。残留目录超过 24 小时且属主进程已退出时回收。

项目目录通过 `.windows-project.json` 绑定机器、项目和路径，同一项目复用目录，`--resume` 因此能找到历史。

## 5. 链路协议

一条 SSH 连接上按行传 JSON 帧，单帧上限 16 MiB，超限的 MCP 响应只让该次调用返回错误。

| 方向 | 帧 | 用途 |
| --- | --- | --- |
| 双向 | `handshake` | 协议版本；中继附带 CLI 版本与能力 |
| Windows → VPS | `start`、`claude_in`、`transcript_read`、`stop` | 启动、转发输入、按字节范围取转录、结束 |
| VPS → Windows | `claude_out`、`claude_err`、`transcript_chunk`、`exit`、`error` | 输出、日志、转录分块、退出与错误 |

`transcript_read` 只接受本会话 Hook 引用过、且位于 Claude 项目目录下的 `.jsonl`。

## 6. 工具调用与权限

一次工具调用要过三层。

1. **工具面**：VPS 只给模型一组固定的原生工具（提问、联网、待办与任务、计划模式、`ToolSearch`、子代理，以及受限的 `Bash` / `Read`），文件工具和外部 MCP 全部指回 Windows。宿主下发的 MCP 服务也换成回调桩，调用回到本机执行。
2. **本机规则**：`.claude/settings*.json` 按 `deny → ask → allow` 判定。`Read(...)`、`Edit(...)` 等原生规则映射到工作区工具，路径规则同时匹配请求路径和解析后的真实路径；无法解析的模式退回整工具 `ask`。`Bash(...)` 规则匹配 heredoc 正文，这是静态文本分析，不是沙箱。
3. **客户端审批**：`ask` 在 T3 / ACP 里弹审批卡片，60 秒不答按拒绝。其余按当前权限模式由 Claude Code 处理。客户端在 `initialize` 之前发消息会被拒绝，因为此时本机 `PreToolUse` 还没注册。

`T3_MCP_ALLOW_TOOLS` / `T3_MCP_DENY_TOOLS` 约束 T3 内置 MCP。外部聚合 MCP 里与内置能力重叠的工具，在列出和调用两处过滤。

## 7. 本机环境装配

- **规则**：用户、祖先目录和项目的 `CLAUDE.md` / 规则在首轮注入；按路径限定或子目录里的规则，在首次碰到匹配文件时注入，此时同批的写入会被打回要求重试。压缩或清空后重新加载。
- **Skills / Commands / Agents**：提示词只给名称、简述和路径。`/name` 在本机展开后发出。
- **Hooks**：只支持命令型。由 VPS 上的 Claude Code 决定何时触发，在 Windows 执行（默认 Git Bash，可指定 PowerShell）。需要 `transcript_path` 时先把转录增量镜像到本机。
- **MCP**：Windows 本机按层合并配置，支持 stdio、Streamable HTTP、SSE，见 [配置参考](CONFIGURATION.md#本机-mcp)。
- **额度显示**：回合结束时向 CLI 查询用量，补发 5 小时与 7 天事件。

## 8. 另外两个入口

- **ACP v1**：`acp/` 包装锁定版本的官方适配器，去掉客户端的 `fs` / `terminal` 能力，仍通过同一个 Windows 启动器。会话列表、加载、分叉依靠按项目隔离的本机镜像，需要时与 VPS 同步。
- **`chat`**：`src/cli/interactive.mjs` 在 VPS 开交互终端，本机起回环 HTTP 服务承接 MCP 和 `PreToolUse` 钩子。挂不上钩子时默认不提供 `device-*`。

## 9. 失败语义与数据位置

选路只发生在建连阶段。会话中途断开不重放任何请求，结果未知的写入和命令需要先核对。

| 数据 | 位置 |
| --- | --- |
| 项目文件、写锁、身份、转录镜像 | Windows |
| 对话记录 | VPS 的 `~/.claude/projects/` |
| 账号凭据 | 仅 VPS |
| 本机 MCP 的认证头、环境变量、子进程 | 仅 Windows |
| 终端一次性私钥 | 随 `start` 帧送到 VPS 会话目录（0600），会话结束删除 |
| 工具返回的内容 | 经 VPS 进入模型上下文 |

## 10. 模块归属

| 层面 | 模块 | 职责 |
| --- | --- | --- |
| 协议适配 | `src/t3/adapter.mjs`、`bridge.mjs` | `stream-json` 双向适配、卡片与 Diff、审批、会话装配 |
| 文件 | `src/core/fastctx.mjs`、`workspace.mjs`、`task-coordination.mjs`、`atomic-file.mjs` | 读搜封装、已读记录、编辑写入、写锁 |
| 终端 | `src/core/windows-ssh.mjs`、`git-bash.mjs`、`prepare-ssh.ps1`、`component-host.ps1`、`bash-policy.mjs` | 回环 `sshd`、ACL 与进程回收、命令检查 |
| 策略与环境 | `src/core/permissions.mjs`、`project.mjs`、`context.mjs`、`hooks.mjs`、`transcripts.mjs` | 权限、规则快照与注入、Hooks、转录 |
| MCP | `src/core/mcp.mjs`、`mcp-http.mjs` | 本机代理、去重、`chat` 的 HTTP 桥 |
| 传输 | `src/core/ssh.mjs`、`ssh-mux.mjs`、`socks-connect.mjs`、`src/shared/`、`src/remote/` | 选路、复用、帧协议、中继 |
| 入口与安装 | `acp/`、`deps/`、`src/cli/`、`src/launcher/`、`src/core/config.mjs` | ACP、锁定的 fastctx、`chat`、安装回滚诊断、启动器 |

依赖方向：`src/core/` 不反向导入 `src/t3/`、`src/cli/`、`src/remote/`；`src/remote/relay.mjs` 只依赖 Node 内置模块和 `wire.mjs`，部署时单独复制到 VPS。

## 11. 暂未实施

- 用 `ssh2` 替换自研 `ssh-mux.mjs` + `ssh-mux-server.mjs`（约 1,060 行）
- 从 `src/t3/adapter.mjs` 拆出独立 `SessionController`
- 跨进程共享 MCP Hub
- Auto Memory 目录的 Windows 本地托管
- WSS 443 传输与断线续流
- 默认内置 LSP MCP（可通过常规 MCP 配置挂载）

## 12. 第三方复用

| 项目 | 复用方式 |
| --- | --- |
| [claude-vps-bridge](https://github.com/vv-get-ti/claude-vps-bridge) `0.14.1` | 上游，本仓库由它 fork，遵循 [LICENSE](../LICENSE)（`LGPL-3.0-only`） |
| [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) `479f0ee` | 改编代码：回环 `sshd.exe` 启动、Job Object 监管、Git Bash 查找和 `RemoteCommand` 别名布局（`Apache-2.0`，保留版权与 `NOTICE`） |
| [fastctx](https://github.com/yc-duan/fastctx) `0.2.3` | `read`、`grep`、`glob` 引擎，按 `deps/` 的 lockfile 安装；工具说明文字改编自它 |
| [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) `0.113.0` | ACP 入口底下的适配器，按 `acp/` 的 lockfile 安装 |
| Win32-OpenSSH、PowerShell 7、Git for Windows | 运行时调用的 `sshd` 与 shell |

除改编代码外，这些程序都不进仓库。许可明细见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
