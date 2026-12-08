# T3 Code 使用指南

## v2 接入与验证

按 [安装与首次使用](../README.md#安装与首次使用) 部署，再运行 `node .\src\cli\manage.mjs diagnose --live`。在 T3 Code 中选择 `Claude VPS` 并发送一条本地文件读取请求，随后可用测试文件核对审批、Diff 与回合后的额度更新。

桥接读取 Windows 的 `.claude/settings*.json`，按 `deny → ask → allow` 处理匹配的本地规则。Claude Code 和 T3 Code 处理 Plan 模式与工具审批，本地规则在 Plan 模式下仍然适用。`T3_MCP_ALLOW_TOOLS` 和 `T3_MCP_DENY_TOOLS` 可约束 T3 内置 MCP 工具。

查看当前的 [架构说明](ARCHITECTURE.md) 与 [实施计划](IMPLEMENTATION-PLAN.md)。
