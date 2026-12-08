# 仓库架构约束与协作规范

本文档定义 `t3-claude-vps`（`v2-rewrite`）的唯一仓库级工程约束。

## 1. 定位与核心原则

- **定位**：把运行在**单租户个人 Linux VPS** 上的官方 Claude Code 决策层，桥接到 Windows 本机项目、工具、配置/Hooks 与客户端前端（T3 Code `stream-json`、ACP v1、`chat` 1× 交互终端）。
- **单一最佳实现原则**：每个基础能力只保留一个实现，禁止长期并存双轨或重复手搓轮子：
  - **读 / 批读 / 搜 / Glob / 图片 / PDF**：通过 `windows-workspace` 统一薄封装私有拉起 **`fastctx.exe serve`**（`MIT OR Apache-2.0`，关闭 `replace`），不自研文件扫描、编码猜测、PDF 转图或媒体暂存。
  - **精细写入**：保留 `windows-workspace` 极薄 `edit`（支持单块与原子 `edits[]`）+ `write`（含 `withWriter` 写锁、BOM/CRLF 保留、T3 `unifiedDiff` 与已读覆写保护）。
  - **终端执行**：保留 VPS 官方 Claude 原生 **`Bash`**，复用 **`cc-desk-tunnel`**（`Apache-2.0`）普通用户回环 `sshd.exe` + 反向 `-R` 隧道方案（`device-pwsh` / `device-bash` 固定 `RemoteCommand` + 单引号 heredoc 传脚本）。
  - **特殊 / 外挂 MCP**：LSP、浏览器、记忆、文档等按需挂载在 Windows 侧，并在发现（`tools/list`）与派发（`tools/call`）两层屏蔽与内置能力重叠的聚合工具（如 `magpie` 中的 `fastctx__*`、`terminator` 文件/命令工具与 `run_code`）。
  - **非桥接功能不做**：项目文件在 Windows 本机，不内置独立文件传输子系统（偶发传档走系统或 SSH 自带 `scp`/`sftp`）。
- **依赖边界**：
  - `src/remote/relay.mjs` 保持**零 npm 依赖**，仅依赖 `node:*` 与同目录 `wire.mjs`（单/少文件原子部署到 VPS）。
  - `src/core/*` 不得反向导入 `src/t3/`、`src/cli/`、`src/remote/`。
  - 禁止将外部大型二进制（如 `fastctx.exe`）提交进 git 仓库；通过路径解析与 `manage.mjs install`/`diagnose` 校验。
  - 复用 `cc-desk-tunnel`（`Apache-2.0`）或其他开源代码时，必须保留上游版权、许可证说明与 `NOTICE`。

## 2. 信任模型与安全底线

- **单租户个人 VPS 模型**：假定 VPS 为用户本人可控主机，不防同 UID 自家 VPS 进程窃取本机会话私钥；安全机制聚焦于**强制执行本地 `Bash(...)` 与文件权限规则**（`deny → ask → allow`）、**防止反向转发绑定到非回环地址**（`GatewayPorts` 拒止）以及**本地 MCP 凭据不出 Windows**。默认只在 Windows 上工作（用户 2026-12-08 决定）：VPS 原生 `Bash` 只放行 `ssh device-*`，拒绝 `scp`/`sftp`，原生 `Read` 只读本会话的工具输出与任务日志；排查桥接时可设 `allowVpsBash: true` 放开。
- `chat` 1× 交互模式通过本地 HTTP `PreToolUse` hook 校验终端命令；hook 无法挂载时默认不暴露 `device-*` SSH 别名，仅在用户显式传 `--unsafe-terminal`（或配置 `allowUnsafeChatTerminal`）时启用，并打印无规则校验警告。
- 禁止用夸大或营销措辞写文档（如“反超原生”“95%+ 完美复刻”），只陈述可验证的事实与已知取舍。

## 3. 仓库卫生与发布

- 此源码仓库仅维护可公开代码、示例与文档；上级目录与个人部署目录属于独立环境。
- 私有配置、凭据、聊天记录、运行报告、任务状态、安装事务及未审查截图不得提交。
- 使用不泄露私人邮箱的 git 作者标识（如 `users.noreply.github.com`）。
- 测试与性能脚本留在本地开发目录（`tests/` 已忽略），验证使用隔离数据，真实账号验收单独记录。

## 4. 验证与运维命令

- 开发时先跑定向测试：`node --test --test-name-pattern=... tests/<file>.test.mjs`；改动收敛后跑全量隔离测试：`node --test tests/*.test.mjs`。
- 每次提交或发布前运行：`node scripts/check.mjs`、`node scripts/check-public.mjs --staged`，并审阅暂存差异。
- 验收报告必须严格分列四层：**源码门禁 / 隔离测试 / 已安装运行环境 / 真实客户端验收**，未实测项如实写“未执行”。
- Windows 通过 SSH 执行 VPS 维护脚本时，使用单引号 here-string 经标准输入传给 `ssh <host> "tr -d '\r' | bash -s"`，避免嵌套引号与 CRLF 污染。

## 5. 文档入口

- 架构与模块归属：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 当前重构实施计划与门禁：[docs/IMPLEMENTATION-PLAN.md](docs/IMPLEMENTATION-PLAN.md)
- 安全边界与漏洞披露：[SECURITY.md](SECURITY.md)
- 贡献与检查方式：[CONTRIBUTING.md](CONTRIBUTING.md)
