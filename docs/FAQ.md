# 常见问题

## Claude Code 和项目文件各运行在哪里？

Claude Code 和登录态在 VPS，Windows 本机保留项目文件、工具与审批。项目工具调用需要经过 SSH 往返。额度和计费由所使用的 Claude 服务决定。

## T3 Code 应该选哪个入口？

日常使用选原生 `Claude VPS`，这样可以使用 T3 的工具卡片和审批等能力。需要连接其他支持 ACP v1 stdio 的宿主时，可以安装并配置 ACP 包装器。只用 T3 Code 或 ACP 时可直接执行 v2 安装步骤。[T3 指南](T3CODE.md) · [ACP 指南](ACP.md)

## ACP 会话分叉会复制 Windows 项目吗？

分叉会创建新的会话记录，继续使用同一个 Windows 工作区。想隔离文件改动时，可以在另一个 Git worktree 中开启会话。客户端可用的会话操作随宿主而异。[ACP 指南](ACP.md)

## 本机 MCP 的凭据留在哪里？

HTTP/SSE 请求头和 stdio 子进程环境由 Windows 本机的 MCP 代理管理。VPS 通过桥接发起工具调用。本机项目的 `.mcp.json` 需要用户批准后才进入代理。[配置参考](CONFIGURATION.md#本机-mcp)

## 图片或 PDF 无法读取怎么办？

先确认客户端传入了仍可读取的本机文件路径。整个传输帧的上限为 16 MiB，包含编码和封装开销。PDF 可以减少读取页数，单张图片超限时需要先压缩或降采样。[附件指南](ATTACHMENTS.md)

## 如何反馈问题？

先运行 `node .\src\cli\manage.mjs diagnose`，报告脱敏版本、客户端入口、报错阶段和最小复现步骤。安全问题走私密报告通道。[安全说明](../SECURITY.md)
