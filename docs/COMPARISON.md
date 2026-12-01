# 四种接入方式全量对比（原生 vs T3 Bridge vs T3 ACP vs ACP 本身）

想一句话看懂区别：**T3 Code 的 `Claude VPS` 原生入口负责在 T3 里几乎零损耗地复刻官方全部高级特性；`Claude VPS ACP` 负责把“VPS 账号 + Windows 本地干活”的标准能力打包成通用 ACP v1 接口供外部 ACP 客户端复用，并补全全套本地镜像历史管理。**

本文把实际会面对的 **4 种接入方式** 拉到同一套维度里拆开对比，明确指出：
1. **每种方式与官方本机原生接入的本质差异在哪里；**
2. **哪些能力在协议层已经实现、哪些受制于 T3 Code 宿主本身的 `acpRegistry` 上限；**
3. **本项目的 `claude-vps-acp` 与官方原版 `@agentclientprotocol/claude-agent-acp` 之间有哪些相同点与安全边界差异。**

---

## 一、四种接入方式的架构与协议链路

```mermaid
flowchart TB
    subgraph M1["① T3 Code 原生接入（官方本机直连）"]
        A1["T3 Code (claudeAgent 驱动)"] -->|"stream-json（本机管道）"| B1["本机 Claude CLI（本机 IP/账号 + 本机改代码）"]
    end
    subgraph M2["② T3 Code + Claude VPS（本项目原生桥接 · 主力推荐）"]
        A2["T3 Code (claudeAgent 驱动)"] -->|"stream-json"| B2["Windows Shim (claude-vps-shim)"]
        B2 -->|"SSH 双工隧道"| C2["VPS Relay ──▶ VPS Claude CLI（固定 VPS IP/账号）"]
        B2 <-->|"windows-workspace / LocalMcpHub"| D2["Windows 本机项目读写、测试与 MCP"]
    end
    subgraph M3["③ T3 Code + ACP（本项目 ACP 接入 T3 acpRegistry）"]
        A3["T3 Code (acpRegistry 驱动)"] -->|"ACP v1"| B3["Windows claude-vps-acp + 隔离会话镜像"]
        B3 -->|"stream-json"| C3["Windows Shim ──▶ SSH ──▶ VPS Claude CLI"]
    end
    subgraph M4["④ ACP 协议接入本身（Zed / JetBrains / 通用 ACP 客户端）"]
        A4["任意 ACP v1 客户端"] -->|"ACP v1"| B4["claude-vps-acp（跨机 VPS）或官方 claude-agent-acp（纯本机）"]
    end
```

### 一览选型表

| 对比维度 | ① T3 Code 原生接入<br>(`claudeAgent` 直连本机) | ② T3 Code + **Claude VPS**<br>(本项目原生桥接 · 推荐主力) | ③ T3 Code + **ACP**<br>(本项目 `claude-vps-acp` 接 T3) | ④ **ACP 协议接入本身**<br>(`claude-vps-acp` 接第三方 ACP 客户端) |
| --- | --- | --- | --- | --- |
| **底层协议栈** | `stream-json` 直连本机 | `stream-json` → Shim → SSH → VPS Relay | ACP v1 → `claude-vps-acp` → Shim → SSH → VPS | ACP v1（外层）+ 内部按需转发或本机执行 |
| **账号 / IP 出口** | ❌ 本机 Windows | ✅ **固定 Linux VPS** | ✅ **固定 Linux VPS** | 🟡 `claude-vps-acp` 走 **VPS**；官方包走本机 |
| **源码 / MCP 执行位置** | 本机 Windows | ✅ **本机 Windows** | ✅ **本机 Windows** | ✅ 本机 Windows |
| **与原生方式的本质区别** | 基准参考（无跨机隔离） | **95%+ 追平原生 T3 体验**，只把账号/请求路由迁到 VPS 并加强本地安全隔离 | 多了一层 ACP 翻译，且受 **T3 通用 `acpRegistry` 驱动阉割**，丢失多项原生统计与交互 | 通用标准协议，不绑定 T3；通过本地镜像目录让外部 ACP 客户端几乎感受不到后方是 VPS |
| **Token / 费用 / 速度** | 基准 | 同一官方 Claude 模型，**不省额度**；工具密集轮次因 SSH 往返略慢 | 同一模型与 SSH 链路；比原生桥接再多一层 ACP 协议转译 | 取决于所接 ACP 客户端的实现与场景 |
| **适用定位** | 仅本机直连、无需固定 VPS IP | **T3 Code 日常开发首选主力** | 仅作兼容验证或统一走 ACP 注册表时使用 | **Zed / JetBrains / 其他支持 ACP v1 stdio 的客户端** |

---

## 二、全维度功能覆盖明细表

> 阅读图例：
> - **✅ 完整支持**：功能与体验完整可用。
> - **🟡 部分 / 降级 / 需条件**：功能可用但受协议粒度、宿主 UI 或大小约束有所折中。
> - **❌ 不支持**：该接入通道下不可用（文中注明是 **协议/宿主自身限制** 还是 **安全边界裁剪**）。

### 2.1 网络出口、账号与安全隔离

| 功能项 | ① T3 原生接入 | ② T3 + Claude VPS（本项目原生） | ③ T3 + ACP（本项目 ACP 接 T3） | ④ ACP 本身（`claude-vps-acp` / 官方 ACP 对比） |
| --- | --- | --- | --- | --- |
| **账号固定 VPS 出口 IP** | ❌ 随本机网络波动 | ✅ **固定 VPS 登录态与出口 IP** | ✅ **固定 VPS 登录态与出口 IP** | ✅ `claude-vps-acp` 走 VPS（官方包走本机） |
| **多 SSH 链路故障切换** | — 无 | ✅ `direct` / `socks5` / `cloudflared` 启动选路 | ✅ 复用共享 Shim 与选路 | ✅ `claude-vps-acp` 复用共享 Shim（官方无） |
| **本机敏感凭据不出机** | — 全在本机 | ✅ 含 `KEY`/`TOKEN`/`ANTHROPIC*` 等环境变量及 MCP 鉴权头**留在 Windows** | ✅ 同左，且拦截 ACP `extraArgs`/`env`/`settings` 注入 | ✅ `claude-vps-acp` 拦截（官方包直接跑本机） |
| **工作区路径越界与写入锁** | 🟡 依赖 CLI 权限提示 | ✅ **双重校验 + 唯一写锁协调器**（结构/路径/内容哈希/Hooks） | ✅ 同左，走 `windows-workspace` 执行门 | ✅ `claude-vps-acp` 剥离客户端 `fs`/`terminal`，全走安全门 |
| **断连 / 中断后任务回收** | ❌ 普通子进程中断 | ✅ 保留持久本机任务编号，支持 `job status` 与 **受控 `reclaim` 回收写锁** | ✅ 同左（复用 Windows Runner 与 Shim） | ✅ `claude-vps-acp` 复用（官方包直接结束进程） |
| **客户端内切换 Provider / 登出** | ✅ 随本机 `claude` | ❌ 登录态统一留在 VPS（仅探针检测） | ❌ **安全禁用**：拦截 `providers/*` 与 `logout` | 🟡 `claude-vps-acp` 禁用；官方本机包开放 |

### 2.2 对话流、模型切换与上下文控制

| 功能项 | ① T3 原生接入 | ② T3 + Claude VPS（本项目原生） | ③ T3 + ACP（本项目 ACP 接 T3） | ④ ACP 本身（`claude-vps-acp` vs 官方 ACP） |
| --- | --- | --- | --- | --- |
| **流式正文 / 思考摘要** | ✅ 完整 | ✅ **100% 追平** | ✅ 完整 | ✅ 完整 |
| **运行中不断流实时插话 (`Steering`)** | ✅ 不打断正在执行的工具 | ✅ **100% 追平** | 🟡 **降级**（T3 驱动中断当前轮后重发） | ❌ ACP 标准以 `session/cancel` + 新 `prompt` 为主 |
| **会话内热切换模型** | ✅ 直接切换 | ✅ **100% 追平** | ❌ **不支持**（T3 `acpRegistry` 写死 `false`） | 🟡 可用 `session/set_config_option`（官方支持即支持） |
| **推理强度 / 模式（`effort` / `fastMode`）** | ✅ 完整 | ✅ **100% 追平** | 🟡 仅部分映射为 `configOptions` | 🟡 通过 `session/set_config_option` / `set_mode` 暴露 |
| **系统 / 开发者级上下文注入与 Handoff** | ✅ 原生支持 | ✅ **支持**（并合并 Windows 规则与桥接说明） | 🟡 **降级**（T3 仅能用合成用户消息传递 Handoff 上下文） | ❌ 非 ACP 标准原语 |
| **下一轮建议提示词 (`promptSuggestions`)** | ✅ 支持 | ✅ **支持** | ❌ T3 `acpRegistry` 未接 | ❌ 非 ACP 通用 UI 能力 |
| **本机 `/skill` 与 `/command` 展开** | ✅ CLI 原生读取 | ✅ **支持**（Shim 展开 Windows `.claude/{skills,commands}` 而不劫持内置命令） | ✅ 同左（复用 Shim） | ✅ `claude-vps-acp` 复用（官方包读本机） |

### 2.3 会话生命周期与历史镜像

| 功能项 | ① T3 原生接入 | ② T3 + Claude VPS（本项目原生） | ③ T3 + ACP（本项目 ACP 接 T3） | ④ ACP 本身（`claude-vps-acp` vs 官方 ACP） |
| --- | --- | --- | --- | --- |
| **新建多轮会话 (`session/new`)** | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 完整对齐官方 |
| **跨重启按 ID 续接 (`session/resume`)** | ✅ 支持 | ✅ **支持**（`--resume` 校验原项目归属） | ✅ **协议与 Shim 均支持**（注：T3 UI 能力标靠本地历史驱动） | ✅ **完全支持**（校验属于当前 Windows 项目后秒级拉取同步） |
| **枚举历史会话 (`session/list`)** | 🟡 由 T3 本地 SQLite 管理 | 🟡 由 T3 本地 SQLite 管理 | 🟡 **后端协议已实现**；但 T3 自己管列表，平时不调它 | ✅ **完全支持**：按 Windows `cwd` 按需增量同步头尾元数据（未改传 0 字节），绝不暴露其他项目或 VPS 本机历史 |
| **加载会话并重放历史 (`session/load`)** | 🟡 T3 本地存消息 | 🟡 T3 本地存消息 | 🟡 **后端协议已实现**；重连时 T3 优先读本地记录或走 `resume` | ✅ **完全支持**：按需拉取完整 `.jsonl`，并在重放期间即把历史 `windows-workspace` 还原为读/改卡片 |
| **会话分叉 (`session/fork` / `--fork-session`)** | ✅ 原生分叉与按轮分叉 | ✅ **支持**（`--fork-session` / `--resume-session-at`） | ❌ **T3 UI 不显示**：T3 在 `AcpProviderCapabilitiesV2` 中硬编码 `canForkThread: false` | ✅ **完全支持**：在本机隔离镜像分叉后首次续接自动安全回推 VPS 并恢复上下文 |
| **会话改名 (`session/set_title`)** | ✅ 本地 + 远端 | ✅ 支持 | ✅ **双向支持** | ✅ **完全支持**：同步追加官方 `custom-title` 记录到 VPS |
| **会话删除 (`session/delete`)** | ✅ 由 T3 管理 | ✅ 由 T3 管理 | 🟡 T3 自己管线程，不一定下发 ACP `delete` | ✅ **完全支持**：校验项目归属后双向删除 VPS 与本机镜像记录 |
| **按历史某轮截断回滚** | ✅ `--resume-session-at` | ✅ **支持** | ❌ 仅能回滚 T3 文件快照，对话需重建替换会话 | 🟡 取决于客户端是否传入 AIR/cursor 分叉点 |

### 2.4 工具操作、界面卡片与媒体附件

| 功能项 | ① T3 原生接入 | ② T3 + Claude VPS（本项目原生） | ③ T3 + ACP（本项目 ACP 接 T3） | ④ ACP 本身（`claude-vps-acp` vs 官方 ACP） |
| --- | --- | --- | --- | --- |
| **文件读写与命令执行还原为原生卡片** | ✅ 原生 Read / Edit / Bash | ✅ **`stream-presenter` 完整还原** Read / Edit / Write / Grep / Glob / Bash 与 Diff 卡片 | ✅ **`workspace-presenter` 完整还原** `read` / `edit` / `search` / `execute` 与 Diff 预览 | ✅ **`claude-vps-acp` 提供卡片增强**（含回放历史卡片）；官方本机包无跨机转换需求 |
| **Todo 列表 / Plan 模式审批** | ✅ 原生支持 | ✅ **支持**（并由 Windows 端再做策略兜底） | 🟡 Plan 文案作为普通工具/文本输出，T3 `emitsProposedPlan: false` | ✅ `session/request_permission` + Diff 内容完整透传 |
| **结构化问答 (`AskUserQuestion`)** | ✅ 原生表单卡片 | ✅ **支持** | 🟡 T3 侧以通用权限/交互兜底 | 🟡 取决于目标 ACP 客户端支持 |
| **子代理 (`Subagents`) 展示与并发状态** | ✅ 原生卡片与并发状态 | ✅ **支持** | 🟡 设为 `source: "registry"` + `agentId: "claude-acp"` 可解锁 T3 的 `isClaude` 子代理识别；`source: "local"` 无此优化 | ✅ 与官方 `claude-agent-acp` v1 行为一致 |
| **图片 / PDF 附件读取与预览** | ✅ 原生读取，无 5 MiB 导出上限 | ✅ **支持**（通过 `media-export` 缓存并在卡片中映射回 Windows 路径，单文件 **≤ 5 MiB**） | ✅ 同左（复用 Shim 的媒体映射，单文件 **≤ 5 MiB**） | ✅ 同左；官方本机包直读本地无 5 MiB 限制 |

### 2.5 MCP 扩展能力

| 功能项 | ① T3 原生接入 | ② T3 + Claude VPS（本项目原生） | ③ T3 + ACP（本项目 ACP 接 T3） | ④ ACP 本身（`claude-vps-acp` vs 官方 ACP） |
| --- | --- | --- | --- | --- |
| **T3 内置 `t3-code` 编排工具** | ✅ 直连 | ✅ **本机 `LocalMcpHub` 代理，支持 `T3_MCP_*` 精细规则与 Plan 只读检验** | ✅ **完全可用**（经 `initialize` 投递给 Shim 代理，不外泄 URL/Token） | — 无 T3 宿主时仅走标准自定义 MCP |
| **Streamable HTTP MCP** | ✅ 支持 | ✅ **在 Windows 建连代理，凭据不出机** | ✅ **完全支持** | ✅ **完全支持** |
| **独立 SSE 传输 MCP** | ✅ 支持 | ✅ `LocalHttpMcpClient` 原生流式支持 | ❌ **在 ACP 层明确拦截**（返回 `-32602`） | 🟡 `claude-vps-acp` 禁用；官方本机包支持 |
| **本机 Stdio MCP** | ✅ 支持 | ✅ **在 Windows 启动子进程** | ✅ **完全支持**（在 Windows 经 `LocalMcpHub` 运行） | ✅ 支持 |
| **ACP-over-MCP（反向代理到客户端）** | — 不适用 | — 不适用 | ❌ **有意禁用**（统一收口走 `LocalMcpHub`） | 🟡 `claude-vps-acp` 禁用；官方包可选 |

### 2.6 用量统计、额度环与 T3 界面集成

| 功能项 | ① T3 原生接入 | ② T3 + Claude VPS（本项目原生） | ③ T3 + ACP（本项目 ACP 接 T3） | ④ ACP 本身（协议实发情况） |
| --- | --- | --- | --- | --- |
| **顶部 5 小时 / 7 天订阅额度环** | ✅ 完整显示 | ✅ **100% 追平**（Shim 回合结束主动 `get_usage` + `rate_limit_event`） | ❌ **T3 界面不显示**（**原因在 T3 宿主**：通用 `acpRegistry` 驱动未接 `usageLimits`） | 🟡 协议层已透传 `_meta["_claude/rateLimit"]`，是否显示完全取决于具体客户端是否读取 |
| **上下文窗口进度条 & 单轮费用** | ✅ 完整显示 | ✅ **完整显示** | ✅ **正常显示**（消费 ACP `usage_update`） | ✅ `usage_update` + `session/prompt.usage` 正常返回 |
| **累计令牌 & 平均缓存命中率 & `tok/s`** | ✅ 完整计算 | ✅ **100% 追平** | ❌ **在 T3 显示 `—`**（**原因在 T3 宿主**：T3 未对 `claude-acp` 开启 `reportsPerTurnPromptUsage`，丢弃了回传明细） | ✅ **`session/prompt` 返回值里已包含完整 `inputTokens` / `outputTokens` / `cachedReadTokens` / `cachedWriteTokens`** |
| **后台文本生成（自动标题 / Commit / PR）** | ✅ 原生支持 | ✅ **支持** | ❌ T3 `acpRegistry` 未作为原生 `textGeneration` Provider 接入 | — 属于 T3 自身业务功能 |
| **T3 内官方品牌图标** | ✅ 官方 Claude 图标 | ✅ 官方 Claude 图标（独立命名 **Claude VPS**） | 🟡 `source: "local"` 无图标；切为 `source: "registry"` + `agentId: "claude-acp"` + `commandPath` 后**可显示官方图标** | — 取决于外部客户端对 ACP Registry 图标的实现 |

---

## 三、专项对照：`claude-vps-acp` vs 官方本机 `claude-agent-acp`

很多使用者会关心：**既然我们的 ACP 包装器底层本来就启动了官方 `@agentclientprotocol/claude-agent-acp@0.113.0`，那么用它和直接跑官方本机版到底差在哪？**

答案是：**前端行为 95% 以上与官方完全一致，甚至“不看桥接背后完全像是在调用本地 Claude Code”；只有 4 类围绕跨机安全的底层差异：**

| 对比维度 | 官方本机 `claude-agent-acp` | 本项目 `claude-vps-acp` | 差异原因说明 |
| --- | --- | --- | --- |
| **本地目录外观与历史隔离** | 直接读写 `%USERPROFILE%\.claude\projects\` | 使用独立隔离目录 `<acpDir>\claude-config\` 作为 `CLAUDE_CONFIG_DIR` | 既不会污染本机 `~/.claude`，也能在其中构建与 VPS 一一对应的 Windows 项目虚拟镜像；`list`/`load`/`fork`/`retitle`/`delete` 均直接走官方 SDK 逻辑，但严格隔绝其他 Windows 项目和 VPS 本机历史 |
| **客户端 `fs` / `terminal` 能力** | 原样接收，让客户端直接读写文件或开终端 | **主动从 `initialize.clientCapabilities` 中剥离 `fs`、`terminal` 及 `terminal_output`/`jetbrains.air`** | 防止客户端绕开 `windows-workspace` 路径校验、`.claude/settings*.json` 权限规则、Hooks 与写入协调锁直接操作本机 |
| **历史同步与资源消耗** | 零跨机通信，纯读本地磁盘 | **零常驻后台，纯按需单次 SSH 增量同步** | `list` 仅传变更过文件的头尾 64 KiB（未变传 0B，带 2s 缓存）；`load`/`fork`/`resume` 按需确认完整 `.jsonl`（已一致传 0B）；本地分叉在首次续接前通过 create-only（`wx`）单向补传 VPS |
| **传输安全与认证锁死** | 允许 `sse` / `acp` MCP、允许客户端透传敏感 `env`/`settings`/`extraArgs` 及 `logout`/`providers/*` | **仅放行 Streamable HTTP & Stdio MCP**；阻断 `sse`、`acp`、`providers/*`、`logout`、`extraArgs` 危险参数和敏感 `env`/`settings` | 保住“认证态锁在 VPS、密钥与本地 MCP URL/Token 留在 Windows”的跨机安全基线 |

---

## 四、选型结论与常见误区

1. **在 T3 Code 里主力干活，选哪种？**
   👉 永远优先用 **② T3 Code + `Claude VPS`（原生 `t3-native` 接入）**。它是目前唯一在 T3 里同时给你 **固定 VPS IP + 本机改代码 + 5h/7d 实时额度环 + 累计令牌与平均缓存命中率 + 不停流实时插话 + 原生分支回滚** 的满血方案。
2. **什么时候需要用 ③ / ④ ACP 接入？**
   👉 当你需要在 **T3 Code 之外的第三方 ACP 客户端**（如 Zed、JetBrains 等只支持 ACP 协议的工具）中复用“VPS 账号 + Windows 本机执行”能力时，使用 **④ `claude-vps-acp.exe`**；此时它已经完整支持 `list` / `load` / `fork` / `delete` / `set_title` / `resume` 与历史工具卡片还原。把它接入 T3 Code（③）主要用于备用、验证，或统一在 ACP Registry 中管理。
3. **用了这个项目能不能省额度、降 Token 或比本机更快？**
   👉 **不能。** 远端跑的依然是官方 Claude Code 和同一家模型，Token 消耗规律与账号额度完全一致；且每次调用本机工具都要多经一次 Windows ↔ VPS 的 SSH 往返，速度不可能比纯本机直连更快。项目解决的是 **“固定 VPS 出口防风控 + 不放弃 Windows 本地代码/编译/MCP 环境”**，而不是省钱或加速。
