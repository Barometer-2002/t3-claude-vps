# 常见问题（FAQ）

## 1. 这套方案能省额度、减少 Token 消耗或比本机更快吗？

**不能。** 远端跑的是同一套官方 Claude Code 并连接同一模型服务，Token 计费与额度规律与本机直连完全一致；工具读写还要额外走一次 Windows ↔ VPS 的 SSH 往返，速度不可能快过纯本机直连。它的核心价值是 **“账号固定在 VPS 防环境波动风控 + 代码、测试和本机 MCP 继续留在熟悉的 Windows 环境执行”**。

## 2. 在 T3 Code 里，应该用 `Claude VPS` 还是 `Claude VPS ACP`？

**主力日常开发永远优先用原生 `Claude VPS`（`claudeAgent` 驱动）。**

两者背后的模型与 VPS 账号完全一致，但 T3 Code 对自家的通用 `acpRegistry` 驱动做了大量功能裁剪——在 T3 中走 ACP 无法显示顶部 **5h / 7d 订阅额度环**，统计面板的 **累计令牌与平均缓存命中率** 会显示为 `—`，且不支持会话内热切模型、不停流实时插话与 UI 分叉。`Claude VPS ACP` 主要用于 **接入 T3 以外的标准 ACP v1 客户端**（如 Zed / JetBrains 等）或在 ACP 通道做兼容验证。完整对照见 [四种接入方式全量对比](COMPARISON.md)。

## 3. ACP 客户端现在支持会话列表、回放和分叉了吗？会不会把 VPS 上的其他项目混进来？

**已全部支持，且绝对隔离。**

最新版本的 `claude-vps-acp` 内置了按需双向镜像（`acp/session-mirror.mjs` + `remote/acp-session-mirror.mjs`）：
- 支持 `session/list`、`session/load`（自动还原历史 `windows-workspace` 调用卡片）、`session/fork`、`session/set_title`、`session/delete` 与 `session/resume`；
- 每次操作均严格按 Windows `cwd` 与 VPS 协调目录 `.windows-project.json` 校验项目归属，绝不会混入其他 Windows 项目或 VPS 本机的原生历史；
- 无后台常驻进程，`list` 对未变更会话传 **0 字节**，变更会话只拉取头尾元信息，不白白消耗 VPS 资源。详见 [ACP v1 指南](ACP.md)。

## 4. 为什么我的本地 MCP 密码、Token 和本地环境变量不会传到 VPS？

Shim 在本机预先拦截 `--mcp-config`、`mcp_set_servers` 及包含 `ANTHROPIC`、`API_KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`BASE_URL`、`AUTH` 等敏感字段的环境变量：真实 HTTP/SSE 连接和 Stdio MCP 子进程全部运行在 Windows 的 `LocalMcpHub` 内，VPS 端只收到不含敏感信息的 `mcp-local.py --server <name>` 存根。

## 5. 只用 T3 Code 或 ACP，还需要安装 CodexHost 吗？

不需要。使用 `python .\installer\configure.py --ssh-host <你的别名> --t3-only` 即可生成完全独立的配置，不要求安装或启用 CodexHost。

## 6. 已经在用上游 `vv-get-ti/claude-vps-bridge`，怎么平滑切到本 fork？

保留现有的 `bridge-config.local.json`、插件目录和 VPS 工作区根目录（如使用了 CodexHost），按 [兼容说明](COMPATIBILITY.md) 选择对应组合重新运行 `install.ps1` 部署，然后运行 `node .\plugin\diagnose.mjs --json` 核对并恢复已有会话即可。

## 7. 会话分叉（Fork）会复制整个 Windows 项目目录吗？

**不会。** 无论是原生 `--fork-session` 还是 ACP `session/fork`，分叉的都是对话上下文，仍然共用同一个 Windows 项目目录；若需要并行修改代码隔离文件，请先手动建立 Git worktree，再在新工作区目录打开会话。

## 8. 拖入或粘贴的图片/PDF 在聊天里打不开怎么排查？

依次核对：[附件指南](ATTACHMENTS.md) 中的 **5 MiB 单文件上限**、Windows 源文件是否被删除/移动、T3 是否把可读路径传给了 Shim（自定义路径可配 `CLAUDE_VPS_ATTACHMENT_DIRS`），以及客户端界面本身是否支持预览该格式。

## 9. 如何反馈问题或上报安全隐患？

提交 Issue 前请先运行状态命令确认阶段，附上脱离隐私信息的版本、接入模式（T3 原生 / ACP / CodexHost）、报错阶段及最小复现步骤：
- T3 原生、ACP 包装器、Shim 与本地 MCP 问题提交至本仓库；
- 确定可在上游独立复现的基础工作区或 CodexHost 问题可同步反馈给 [上游仓库](https://github.com/vv-get-ti/claude-vps-bridge)；
- 安全漏洞请严格按 [安全说明](../SECURITY.md) 的私密渠道披露。
