# 兼容说明与多入口共存

大多数用户按 [安装指南](SETUP.md) 采用 **T3 Code 独立模式** 即可。若本机已使用 CodexHost 桌面宿主，或同时需要标准 ACP v1 客户端，可按需组合安装，共享同一份 VPS 桥接与 Windows 工作区运行时。

---

## 客户端与安装组合清单

| 目标组合 | 前置配置参数 | 安装命令 | 是否需要 CodexHost |
| --- | --- | --- | :---: |
| **T3 Code 原生** | `--t3-only` | `pwsh -NoProfile -File .\install.ps1 -T3Only` | 否 |
| **T3 Code 原生 + ACP v1**（推荐） | `--t3-only` | `pwsh -NoProfile -File .\install.ps1 -T3Only -WithAcp` | 否 |
| **仅 ACP v1 包装器** | `--t3-only` | `pwsh -NoProfile -File .\install.ps1 -AcpOnly` | 否 |
| **CodexHost 插件** | `--host-root <路径>` | `pwsh -NoProfile -File .\install.ps1` | 是 |
| **CodexHost + T3 原生** | `--host-root <路径>` | `pwsh -NoProfile -File .\install.ps1 -WithT3` | 是 |
| **CodexHost + T3 + ACP** | `--host-root <路径>` | `pwsh -NoProfile -File .\install.ps1 -WithT3 -WithAcp` | 是 |

各类接入模式的功能对比与能力上限见 [四种接入方式全量对比](COMPARISON.md)。

---

## CodexHost 插件兼容边界

- **适配器要求**：最低支持 `@codexhost` 适配器 `0.20.0`（详见 [dependency-policy.json](../installer/dependency-policy.json)），实际兼容以安装探针与真实会话为准；VPS 除基础依赖外需额外具备 `npm`。
- **路径检测保护**：配置中包含 `hostRoot` 时部署会准备受管适配器。如系统环境变量设置了非标准 `CODEXHOST_DATA_DIR` 或 `CODEXHOST_PLUGIN_DIRECTORY`，部署会提前保护性停止，以免覆盖自定义环境。
- **安装后激活**：结束正在运行的桥接任务 → `codexhost stop` → 重开宿主 → 选择 **Claude VPS Bridge** 并运行测试任务。

---

## ACP v1 宿主兼容要求

- 入口文件 `%USERPROFILE%\.claude-vps\acp\claude-vps-acp.exe` 通过 **stdio** 与兼容 **ACP v1** 的任意桌面编辑器或宿主通信，内部固定封装官方 `@agentclientprotocol/claude-agent-acp@0.113.0`。
- 当前已完整兼容并支持标准会话能力声明：`initialize`、`session/new`、`session/prompt`、`session/cancel`、`session/list`、`session/load`（含历史工具卡片重放）、`session/resume`、`session/fork`、`session/set_title`、`session/delete`、`session/set_mode` 与 `session/set_config_option`。
- 因跨机与本机隔离边界要求：客户端自身的 `fs`/`terminal` 能力、`sse`/`acp` MCP 传输以及 `providers/*`/`logout` 方法会被包装器刻意拦截或禁用；详细技术原理见 [ACP v1 指南](ACP.md)。
