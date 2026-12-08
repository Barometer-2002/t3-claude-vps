# ACP v1 使用与镜像架构指南

## v2 安装与客户端配置

ACP 安装需要 Node.js 24 或更高版本和 npm。在 Windows 上完成 [v2 快速开始](../README.md#快速开始) 的 SSH 和配置步骤，再从源码根目录安装。若只使用 ACP，可追加 `--skip-t3`。

```powershell
node .\src\cli\manage.mjs install --with-acp
node .\src\cli\manage.mjs diagnose
```

安装将锁定的 `@agentclientprotocol/claude-agent-acp@0.113.0` 放在对应版本目录。把安装输出中的 `local.acpPath` 填入客户端的自定义 ACP stdio Agent 命令字段。T3 的 `acpRegistry` 可使用 `source: registry`、`agentId: claude-acp` 和对应的 `commandPath`。每次升级后使用新输出的路径。

会话镜像位于 v2 的 `state/acp/claude-config`，列表按项目获取，加载或恢复时按需同步完整会话。客户端显示和所提供的会话操作随宿主而异。[架构说明](ARCHITECTURE.md)

宿主支持时，可在同一个 Windows 项目下验证 `session/list`、`session/load` 和 `session/fork`。会话镜像按项目绑定，分叉产生新的会话记录，仍使用同一个 Windows 工作区。卸载 v2 使用 `node .\src\cli\manage.mjs uninstall`。[运维与排障](OPERATIONS.md)
