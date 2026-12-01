# Fork 说明与代码演进

**T3 Claude VPS（`t3-claude-vps`）fork 自 [`vv-get-ti/claude-vps-bridge`](https://github.com/vv-get-ti/claude-vps-bridge)。** 上游项目的核心能力是作为 **CodexHost** 插件将 VPS 上的 Claude Code 桥接到 Windows；本 fork 在保留上游核心工作区底座与 CodexHost 兼容性的前提下，构建了不依赖 CodexHost 的 **T3 Code 原生接入** 与 **全功能 ACP v1 协议包装与会话镜像体系**。

---

## 基线与许可证声明

| 项目 | 说明 |
| --- | --- |
| **上游仓库** | [`vv-get-ti/claude-vps-bridge`](https://github.com/vv-get-ti/claude-vps-bridge) |
| **Fork 基线** | `0.14.1`（上游提交 `0acd8a0`） |
| **当前仓库** | `t3-claude-vps`（版本自 `1.0.0` 起独立演进，当前基线见 [plugin/manifest.json](../plugin/manifest.json) 与 [CHANGELOG.md](../CHANGELOG.md)） |
| **开源协议** | 延续上游 **[LGPL-3.0-only](../LICENSE)**（附 [GPL-3.0 全文](../LICENSE-GPL-3.0)）；第三方组件声明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) |

---

## 为什么维护本 Fork

上游架构紧耦合 CodexHost 桌面宿主的 Harness API 与运行环境；但在 **T3 Code** 与 **通用 ACP 客户端**场景下，需要的是直接暴露给宿主的本地 Claude CLI (`stream-json`) 或标准 ACP v1 接口——且要求：
- 免装 CodexHost 即可独立配置与部署（`--t3-only`）；
- 完整保留 T3 Code 原生体验（5h/7d 实时额度环、累计令牌与缓存命中率、原生 Read/Edit Diff 卡片、`textGeneration`、实时插话与分叉回滚）；
- 将本地 HTTP/SSE/Stdio MCP 鉴权与敏感环境变量留在 Windows，VPS 只做安全存根；
- 在 ACP 下按需实现不漏项目隔离的会话列表、加载回放、分叉、改名与删除。

---

## 相对于上游的核心改动

### 一、本 Fork 新增模块

1. **共享 Claude CLI Shim 与工具流展示层（`shim/` + `t3-native/` + `remote/claude-stream-relay.mjs`）**
   - **`t3-native/manage-native.mjs`**：独立注册 `claude-vps`（**Claude VPS**，`driver: claudeAgent`）及专属 `claude-home`，与原生配置互不干扰。
   - **`shim/claude-vps-shim.mjs` & `claude-vps-shim.cs`**：经 SSH 连接 VPS `claude-stream-relay.mjs`，实现多线选路、`usageSync` 额度刷新、本地 `/skill` 与 `/command` 展开、T3 附件白名单授权与缓存路径还原。
   - **`shim/stream-presenter.mjs`**：把 `windows-workspace` 协议调用无感还原为 T3 原生 Read/Edit/Write/Grep/Glob/Bash 与带上下文 hunks 的 Diff 卡片。
   - **`shim/http-mcp-client.mjs` + `shim/mcp-policy.mjs` + `remote/mcp-local.py`**：本机代理 T3 内置与自定义 HTTP / SSE / Stdio MCP，敏感凭据全程留在 Windows；在 Windows 侧按规则、`T3_MCP_*` 与 Plan 只读约束逐次鉴权。

2. **ACP v1 包装与双端会话镜像（`acp/` + `remote/acp-session-mirror.mjs`）**
   - **`acp/claude-vps-acp.mjs` & `manage-acp.mjs`**：封装锁定版本的 `@agentclientprotocol/claude-agent-acp`，通过独立隔离 `CLAUDE_CONFIG_DIR` 与共享 Shim 对外提供标准 ACP v1 stdio 入口 `claude-vps-acp.exe`。
   - **`acp/workspace-presenter.mjs`**：剥离客户端 `fs`/`terminal` 能力，阻止越权接口与本地敏感覆盖；将工具审批与历史重放还原为标准卡片。
   - **`acp/session-mirror.mjs` + `remote/acp-session-mirror.mjs`**：低开销按需双向同步（`list` 元信息增量、2s 分页缓存、`load`/`resume`/`fork` 全量按需拉取、`fork` 首连自动回推 VPS、以及 `set_title`/`delete` 同步），严格限定在已验证身份的 Windows 工作区内。

### 二、在共享模块上的增强与调整

| 共享模块 | 相对于上游的改动 |
| --- | --- |
| `install.ps1` / `installer/` | 新增 `--t3-only` 配置与 `-T3Only`、`-WithT3`、`-AcpOnly`、`-WithAcp` 部署/卸载组合；加入本机原子替换锁与 `uninstall.ps1`；随事务部署 `claude-stream-relay.mjs`、`acp-session-mirror.mjs`、`mcp-local.py` 等文件。 |
| `plugin/` & `plugin/runtime/` | 扩展诊断与独立模式检测；分离 CodexHost 专用提示词与独立客户端提示词；增加带 `confirmedNoDescendants` 与后代进程校验的任务写锁回收（`reclaim`）；完善 `read` 1 基行号兼容。 |
| `remote/` | 在原工作区守卫、映射与传输底座上扩展 `mcp-local.py` 转发、远端 ACP 会话镜像校验与中断恢复保护。 |

### 三、延续上游的基础能力

- CodexHost 桌面插件加载入口、桥接协议 3 持久 relay、游标去重重连；
- `.windows-project.json` 跨机项目身份绑定、路径防逃逸、文件修改锁及 `workspace-request-schema.json` 基础安全门。

---

## 迁移与回同步注意事项

- 已有上游 CodexHost 用户直接切换到本 fork 时，原有插件 ID（`claude-vps`）、`bridge-config.local.json` 与 VPS 工作区映射目录保持兼容。
- 二次开发或向/从上游同步时，需特别注意 `plugin/runtime/` 与 `remote/` 属于三端（T3 原生、ACP、CodexHost）公共底座，改动后须运行仓库全量测试与 [CONTRIBUTING.md](../CONTRIBUTING.md) 规范的全部检查。
