# 安全说明与漏洞披露

v2 在 Windows 工具派发时执行本地权限检查。通过审批的工具使用当前 Windows 用户权限，可访问该用户有权操作的路径。远端会话文件与 hook transcript 的读取另有项目或会话归属检查。下表记录 v1 实现。

使用本桥接时，Windows 本机与 Linux VPS 共同参与命令编排与代理调用。请仅在完全信任的 Windows 项目目录、个人可控 VPS、合规 Claude 账号及可信 MCP 服务之间建立连接。

---

## 核心安全边界

| 边界区域 | 安全控制机制 |
| --- | --- |
| **VPS 上官方 Claude Code** | 独占账号登录状态与远端请求出口；ACP 模式禁用 `providers/*`、`logout` 与危险 `extraArgs` 篡改。 |
| **Windows 本地工作区** | 强制执行 `machineId` + `projectId` 身份绑定、真实路径（防符号链接逃逸）校验、内容哈希比对、写入协调锁及同步 Hooks；获准命令与 Stdio MCP 以当前 Windows 用户系统权限运行。 |
| **ACP 能力收窄与会话隔离** | 移除客户端 `fs`/`terminal` 声明以免绕过执行门；拦截 `sse`/`acp` MCP 与敏感 `env`/`settings`；`session/list`/`load`/`fork`/`delete`/`retitle` 仅在已验证 `.windows-project.json` 的对应工作区内按需同步，且通过 `O_NOFOLLOW` 拒绝符号链接，绝不暴露其他 Windows 项目或 VPS 本机历史。 |
| **MCP 与凭据隔离** | 含敏感关键字环境变量及本机 HTTP/Stdio MCP 的 URL、Auth Header 与 Env 全部保留在 Windows `LocalMcpHub` 内不跨机发送。 |
| **权限与 Plan 模式职责** | Windows 工具派发先检查显式 `deny`，再检查 `ask`，并执行 `T3_MCP_*` 过滤和 ACP 绕过拦截。原生工具名映射到工作区别名，带范围的非 Bash `deny` 和 `ask` 映射为工具级审批。派发会检查 `batch` 子项，生成的 Claude 权限设置也会把子工具的审批要求传递给 `batch`。`chat` 模式在本地 HTTP 派发点执行 `deny`，由原生 Claude Code 及宿主处理 `ask` 和 Plan 模式。需系统级硬隔离请在虚拟机或容器中运行。 |

---

## 报告安全漏洞

如发现潜在安全风险，请优先通过本仓库私密安全报告通道提交；若该通道暂不可用，请先在不泄露细节的情况下简要说明受影响模块并联系维护者转入私密沟通。

报告请提供受影响组件版本、部署与权限模式和最小脱敏复现步骤。提交代码前运行 `node scripts/check-public.mjs --staged`。数据流详情见 [架构与数据流](docs/ARCHITECTURE.md)。
