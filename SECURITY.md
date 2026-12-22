# 安全说明与信任边界

本项目把运行在 Linux VPS 上的官方 Claude Code 连接到 Windows 本机工作区。**请仅在单租户个人可控 VPS、可信 Windows 项目目录、合规 Claude 账号与可信本地 MCP 服务之间使用。**

---

## 1. 信任模型

- **单租户个人 VPS**：VPS 账户由使用者本人独占。架构**不**假设 VPS 已被同 UID 恶意进程攻破后仍能隔离本机 SSH 凭据；若需多租户或系统级硬隔离，请在独立虚拟机或容器中运行。
- **防护目标**：
  1. 防止模型误在 VPS 本地执行项目命令或修改 VPS 状态；
  2. 在 Windows 本地统一执行显式权限规则（先 `deny`，再 `ask`，后 `allow`）；
  3. 阻止 SSH 反向转发监听到非回环地址（如 `sshd` 配置了 `GatewayPorts yes`）；
  4. 本机外部 MCP 的 URL、认证头、环境变量与子进程保留在 Windows，不发送到 VPS；
  5. 账号登录态与模型网络出口保留在 VPS，不落盘到 Windows。

---

## 2. 各边界控制机制

| 边界区域 | 控制机制 |
| --- | --- |
| **权限判定顺序** | 本地权限检查严格按 `deny → ask → allow` 执行，任何 `ask` 规则不得遮蔽 `deny` 规则；执行 `T3_MCP_*` 过滤与 ACP 绕过拦截。 |
| **路径级文件规则** | `Read(...)`、`Edit(...)`、`Write(...)`、`Glob(...)`、`Grep(...)` 按调用路径及其解析结果判定，优先执行 `deny`。搜索范围可能覆盖受限制路径时会要求审批。无法解析的匹配模式（如 `[ ]`、`{ }`、`!`）退回整工具审批。T3 和 ACP 在适配器中逐次判定，`chat` 由 `PreToolUse` 请求 Claude 原生审批，HTTP MCP 派发点同时执行明确的 `deny`。 |
| **文件读取与媒体** | 通过 `windows-workspace` 统一薄封装调用底层 `fastctx`（关闭 `replace`）；原生 `Read`/`Glob`/`Grep` 规则映射到统一工作区工具名；按完整传输帧守住 16 MiB 预算，超限返回可重试分页错误。获准读取使用当前 Windows 用户权限。 |
| **文件写入** | `edit` / `write` 持有按 Git worktree 根目录隔离的写入协调锁（`withWriter`），并校验会话内已读记录（规范化路径 + `mtime` + `size`）以防盲目覆写；原子临时文件重命名落盘。 |
| **终端执行** | 只经本机回环 `sshd.exe` 执行，默认不放行 VPS 本地命令，见下面的[终端执行](#终端执行)。 |
| **已知取舍（文件范围）** | 文件工具不限制在项目根目录内（1.2.1 有此限制），能访问当前 Windows 用户可访问的任何路径。收窄依靠本地权限规则和客户端审批。 |
| **已知取舍（终端）** | 切至回环 SSH 终端后，shell 命令内产生的文件写入**不**持有 `withWriter` 写锁。 |
| **`chat` 1× 交互模式** | 本地 HTTP 桥只绑定回环地址，使用 32 字节会话 Bearer（`timingSafeEqual`）并校验 `Origin` 和 MCP 协议版本。默认有 `PreToolUse` 时才发布 `device-*`，由钩子检查终端命令和工作区调用。`allowUnsafeChatTerminal` 在缺少钩子时允许发布别名，`--unsafe-terminal` 则显式停用该钩子。启用无钩子终端时会提示“无规则校验”，本地 `Bash(...)` 规则、VPS 命令检查和目录规则注入随钩子停用。 |
| **ACP 能力收窄与会话隔离** | 移除客户端 `fs`/`terminal` 声明以防绕过执行门；拒绝符号链接（`O_NOFOLLOW`）；仅在已验证 `.windows-project.json` 的对应工作区内同步会话镜像。 |
| **外部 MCP 去重与凭据隔离** | 凭据、请求头与进程环境留在本机。聚合 MCP 中与内置工具重复的条目在发现和调用时按名称过滤。已接入的服务仍拥有它们各自的权限。仓库 `.mcp.json` 中的服务需要 Windows 用户级批准，stdio 服务以当前 Windows 用户权限启动。[MCP 配置与批准来源](docs/CONFIGURATION.md#本机-mcp) |
| **安装时下载的依赖** | fastctx 与可选的 ACP 适配器按仓库内的 lockfile 从 npm 安装，固定版本并校验完整性哈希，不运行安装脚本。会话只使用版本目录里的副本，除非显式设置 `fastctxPath` 或 `CLAUDE_VPS_FASTCTX`。 |

### 终端执行

**通道**

- 本机 `sshd.exe` 只监听 `127.0.0.1`。运行目录与一次性 Ed25519 密钥仅授权给当前用户，进程由 `KILL_ON_JOB_CLOSE` Job Object 监管。
- VPS 侧的临时 `ssh_config` 与私钥权限为 `0600`，退出时清理；残留目录在属主进程退出后按期回收。
- 启动前核对 `/proc/net/tcp[6]`：转发端口监听在非回环地址，或无法核验时，拒绝启动。

**放行范围**

- 默认只允许 `device-*`，拒绝 `scp` / `sftp` 与 VPS 本地命令；原生 `Read` 只读本会话的工具输出与任务日志。由 Windows 端的 `PreToolUse` 钩子（T3 路径为 `can_use_tool`）检查。
- 设 `allowVpsBash: true` 后，VPS 本地命令与非标准写法交给 Claude 当前权限模式审查：`auto` 由分类器审查，`bypassPermissions` 不审查。配置了本地 `Bash(...)` 的 `deny` / `ask` 时，无法核对的写法仍会被拒绝或要求审批。
- 放行 VPS 命令意味着模型能访问该账户可读写的一切，**包括 Claude 登录凭据与会话记录**。

**规则匹配**

- 本地 `Bash(...)` 规则匹配单引号 heredoc 的正文，拒绝裸 `\r`，PowerShell 的 `&` 按后台运算符切分。
- `deny` / `ask` 会穿透 `if/then/for/do/!` 前缀和 PowerShell 别名（`rm`、`del`、`kill` 等）。用引号、反斜杠或变量拼接的命令词视为动态命令，不自动放行。
- 这是静态文本分析，不是 shell 沙箱。已获准的脚本以当前 Windows 用户权限运行。

---

## 3. 报告安全漏洞

如发现潜在安全风险，请优先通过仓库私密安全报告通道提交；若暂不可用，请先在不泄露利用细节的前提下简要说明受影响模块，联系维护者转入私密沟通。

报告请包含受影响提交/版本、部署与权限配置，以及最小脱敏复现步骤。提交代码前必须运行 `node scripts/check-public.mjs --staged`。
