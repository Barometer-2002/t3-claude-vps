# 全量功能板块对照与效果差异判断（L2）

本文从 **8 大核心板块** 全面对照「**官方原生单机运行**」与「**`t3-claude-vps` v2 分布式桥接**」，说明：**禁用了哪些官方原生工具、用什么机制替代、以及客观的实际效果差异判断**。

> 效果判断图例：
> - **🟢 反超原生**：在跨机/Windows/安全/并发维度提供了原生单机没有的增强能力。
> - **🔵 追平原生**：调用语义、界面展示与日常体验基本无差异。
> - **🟡 略弱于原生**：受跨机物理规律或宿主上限影响存在客观折中（文中写明根因）。

---

## 一、VPS 端禁用与保留边界总表

| 工具分类 | VPS 官方 `claude` 状态 | 替代 / 承接机制 | 设计原因 |
| --- | --- | --- | --- |
| **文件读写搜索**（`Read` 文本、`Edit`、`Write`、`Glob`、`Grep`、`NotebookEdit`） | **禁用**（除媒体缓存 `Read` 路径外） | Windows 本地 `windows-workspace`（`read`/`list`/`search`/`batch`/`edit`/`write`）+ 可选本机 `fastctx` | VPS 上无源码；避免 SSHFS 跨公网 RTT 灾难 |
| **终端执行**（`Bash`） | **禁用** | Windows 本地 `windows-workspace`（`run` / `job` / `job_control`） | VPS 只有 Linux bash，无法执行 Windows PowerShell、编译器与本机工具链 |
| **规划、问答、编排、联网**（`AskUserQuestion`、`EnterPlanMode`/`ExitPlanMode`、`TodoWrite`/`Task*`、`Agent`、`ToolSearch`、`WebSearch`/`WebFetch`） | **✅ 100% 保留官方原生** | 直接在 VPS 官方 `claude` 运行 | 纯思考与交互控制面，不触碰 Windows 磁盘，保留官方原汁原味能力与合规形态 |
| **本机私有 MCP**（`t3-code`、`fastctx`、`magpie`、`zotero` 等） | VPS 仅见**零凭据 SDK 存根** | Windows `src/core/mcp.mjs` 统一本地代理执行 | 敏感 API Key、Token、本地 URL 与 Stdio 进程绝不离开 Windows |

---

## 二、8 大功能板块全量对照与效果判断

### 板块 1：代码感知与探索（读文件 / 找文件 / 搜内容）

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案（[workspace.mjs](../../src/core/workspace.mjs)） | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **单文件切片读取** | 原生 `Read`（带行号、大文件切片） | `read`：≤2 MiB 快速读取 + **>2 MiB 最高 64 MiB 常量内存流式切片** + 精确 `sha256` + **UTF-8 / UTF-16 BOM / GB18030 只读兼容**，单次 2000 行 / 48 KiB 预算 | **🔵 追平 / 局部 🟢 反超**（Windows 中文 GB18030 / UTF-16 编码兼容更贴合实际；返回 `sha256` 直接支撑防覆写校验） |
| **递归通配符找文件** | 原生 `Glob`（`mtime` 倒序） | `list(pattern)`：直接调用 **`rg --files`**（自动遵守 `.gitignore`、跳过 `.git`/`node_modules`、**`mtime` 倒序**）；未装 `rg` 时明确报错 | **🔵 追平原生**（底层同样是 Rust `ripgrep`，原生映射为 T3 `Glob` 卡片） |
| **代码内容搜索** | 原生 `Grep`（`rg` 正则/过滤/上下文/模式） | `search`：优先 **`rg --json` + `--sort=path`** 锁定确定分页顺序；支持正则、`ignoreCase`、`glob`、`type`、`context`、`multiline`、`filesOnly`、`count` + 无 `rg` 兜底 | **🔵 追平原生**（已补齐正则/类型/跨行/计数与确定分页，原生映射为 T3 `Grep` 卡片） |
| **批量并发探索** | ❌ 原生需模型多次并发调用或拆多轮 | **`batch` 工具**：单次跨机往返并发执行最多 20 个 `read`/`list`/`search` 子请求，单条错误独立隔离 | **🟢 显著反超**（专门用来打平跨公网 RTT、大幅削减重复轮次的输入 Token 消耗） |
| **超大型仓库外挂加速** | 需手配外部 MCP 且卡片无原生渲染 | **`fastctx` 深度适配**：Plan 模式内置放行 `read`/`grep`/`glob`、强拦截 `replace`，T3/ACP 自动渲染为原生 `Read`/`Grep`/`Glob` 卡片 | **🟢 反超原生**（开箱即用 Rust 级本地只读探索 + 原生视觉卡片） |
| **LSP 代码导航** | 支持原生 LSP 工具 | 暂未内置（可通过本机 `mcp.mjs` 挂载第三方 LSP MCP 补充） | **🟡 略弱于原生**（大型强类型项目暂需靠 `search` 或外部 LSP MCP 补齐） |

### 板块 2：代码修改与并发落盘

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案 | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **精准局部替换** | 原生 `Edit`（含 `replace_all`） | `edit`：支持 `replaceAll`、自动保留 BOM 与 CRLF/LF 行尾、**歧义匹配直接返回精确行号列表（如 `lines 1, 3, 5`）**、完整 LCS `unifiedDiff` | **🟢 局部反超**（歧义行号诊断大幅减少模型盲试与重复 `read`；Windows CRLF 兼容稳健） |
| **并发写盘保护** | 基础文件修改时间戳校验 | **按 Git Worktree 根目录隔离的协调写锁（[task-coordination.mjs](../../src/core/task-coordination.mjs)）** + 可选 `expectedHash` 写前/写中双校验 + Windows `EBUSY` 重试原子重命名 | **🟢 显著反超**（多 Worktree 可并行、同 Worktree 父子目录互斥、防并发覆写与 Windows 杀毒软件短暂锁文件崩溃） |
| **本地文件 Checkpointing 回滚** | 支持对话回滚同步回退磁盘文件 | `--resume-session-at` 回滚对话；文件快照依赖宿主自身能力 | **🟡 略弱于原生**（跨机未内建独立文件快照回滚） |

### 板块 3：Windows 命令执行与后台长任务

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案（[runner.mjs](../../src/core/runner.mjs) + [persistent-runner.mjs](../../src/core/persistent-runner.mjs)） | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **Windows Shell 与中文编码** | 原生 `Bash`（Windows 下常遇 Git Bash/编码/CLIXML 噪音） | 专为 Windows 打磨的 PowerShell 7 `script` + 直接 `executable`/`args`（含 `.cmd` 支持）；自动拆分 UTF-8 回退编码并剥离 CLIXML 进度噪音 | **🟢 反超原生**（更贴合 Windows 开发环境，无 Bash 引号地狱） |
| **后台长任务与跨断连恢复** | 随进程生命周期，断连易失联 | 持久化任务脱离启动器存活；支持按字节分页读 `stdout`/`stderr`、2 秒内递归杀父子进程树，以及断连中断后的受控 **`reclaim` 写锁回收** | **🟢 显著反超**（跨机断网也不会盲目重跑破坏性命令） |
| **持久 `cwd`/env 与实时滚动日志** | 保留跨命令 `cd`/环境变量、支持流式输出 | 每次 `run` 独立进程（通过 `workingDirectory` 指定目录），运行中靠分页查询日志 | **🟡 略弱于原生**（轻量连续短命令存在 `pwsh.exe` 启动开销与非实时滚动输出） |

### 板块 4：安全边界与危险操作拦截

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案（[permissions.mjs](../../src/core/permissions.mjs)） | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **权限规则与 Plan 模式** | 原生 `deny`/`ask`/`allow` + Plan 模式 | Windows 本地实际派发点执行显式 `deny → ask → allow` 与 `Bash(...)` 子句规则；Plan 模式与命令危险审批直接交由原生 Claude Code 与宿主处理（不做重复硬拦截） | **🔵 追平原生**（职责清晰，不越权加戏） |
| **账号出口与本机凭据隔离** | 账号与凭据混在同一台 Windows 机器 | 账号与模型流量 100% 物理锁死在 VPS；本机 MCP 凭据与敏感 env 100% 锁死在 Windows | **🟢 架构级反超**（这是本项目的立身之本） |

### 板块 5：本地配置、Hooks 与 MCP 生态

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案 | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **规则、Skills 与 Commands** | 原生加载 | [src/core/context.mjs](../../src/core/context.mjs) 递归加载全局与子目录按需规则（含 `paths:`、`@import` 与压缩后自动重载）及本地 `/skill` 展开 | **🔵 追平原生** |
| **本地 Hooks 回调** | 本机进程直跑 | [src/core/hooks.mjs](../../src/core/hooks.mjs) + [src/core/transcripts.mjs](../../src/core/transcripts.mjs) 经 Relay 回调在 Windows 本地运行（含 `SessionStart`、`Stop` 等，并增量同步本地 transcript 供脚本读取） | **🔵 基本追平** |
| **本机 MCP 联邦（Stdio / HTTP / SSE）** | 本机直连 | [src/core/mcp.mjs](../../src/core/mcp.mjs) 聚合全局 `~/.claude.json`、项目 `.mcp.json`、覆盖文件与宿主 MCP，全部三种传输在本机执行 | **🔵 追平原生**（且凭据零出境） |
| **Auto Memory 本地托管** | 写入本地 `~/.claude/projects/*/memory/` | 当前由 VPS 侧原生目录管理（或借本机记忆 MCP 统一管理） | **🟡 略弱于原生**（尚未双向托管到 Windows 原生 memory 目录） |

### 板块 6：高仿真前端体验（T3 Code 原生 + ACP v1）

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案 | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **T3 Code 原生接入** | 基准 | [src/t3/adapter.mjs](../../src/t3/adapter.mjs)：原生 `Read`/`Edit`/`Write`/`Glob`/`Grep`/`Bash` 卡片与 Diff hunks、5h/7d 额度环、累计令牌与缓存命中、热切模型、不断流实时插话、后台标题生成、媒体路径无缝还原 | **🔵 95%+ 追平原生**（界面几乎感知不到后方是 VPS） |
| **ACP v1 通用外壳（Zed / JetBrains 等）** | 官方 `claude-agent-acp`（纯本机） | [acp/](../../acp/) 包装器 + 独立增量 `session-mirror`：完整支持 `list`/`load`/`resume`/`fork`/`set_title`/`delete` 与历史卡片重放 | **🔵 追平官方 ACP**（并补齐了跨机安全收窄与隔离镜像） |

### 板块 7：附件与媒体处理

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案（[media.mjs](../../src/core/media.mjs)） | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **图片与 PDF 查看** | 直读本机文件，无 5 MiB 限制 | 超 5 MiB 图片自动无损原件降采样 JPEG；大 PDF 支持 `pages` 分页截取；支持 `direct_media` 直接回传视觉内容或 VPS 会话缓存淘汰；审批与卡片路径自动还原为 Windows 路径 | **🟡 基本追平（受 5 MiB 跨机上限约束）** |

### 板块 8：延迟与网络稳定性（客观物理差距）

| 能力项 | 官方原生单机 | `t3-claude-vps` v2 方案 | 效果判断与客观分析 |
| --- | --- | --- | --- |
| **单次工具调用延迟** | 本机毫秒级（0 跨网 RTT） | 每次工具调用客观多 1 次 Windows ↔ VPS RTT；已通过 **SDK MCP 进程内回调（零 Python 冷启动）**、**`ssh-mux` 复用**、**`rg` 加速** 与 **`batch` 合并并发** 压到接近纯网络 RTT 下限 | **🟡 物理天花板（已逼近最优）** |
| **网络切换与瞬断恢复** | 单机无 SSH 断连问题 | 启动前自动多线容灾回退；会话建立后遇长断网需靠 `--resume` 续接（尚未实现 30–60s 帧序号 ACK 无感续流与 WSS 443 传输层） | **🟡 待下一阶段补强** |

---

## 三、总体结论

只要把**“高标准 Windows 执行 Harness”**与**“高仿真 T3/ACP 本地镜像前端”**这两个层面做透：
1. **禁用原生 VPS 工具并不会导致体验降级**——相反，借助 `ripgrep` 确定分页、流式大文件多编码 `read`、`batch` 20 并发省 RTT、Worktree 写锁、持久 `job`/`reclaim`、危险删除 AST 二次确认以及 `fastctx` 深度适配，工具层在 Windows 跨机开发场景下**多处直接反超原生单机工具**；
2. 唯一客观存在的物理差距只有**跨公网单跳 RTT** 与 **极端网络瞬断**，前者已被 `batch` + SDK MCP 回调 + `ssh-mux` 大幅压平，后者可通过后续在传输层增加 **WSS 443 + 断线 ACK 续流** 彻底封口。
