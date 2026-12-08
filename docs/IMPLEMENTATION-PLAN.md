# 重构状态与验收门禁

本文记录 1.3 重构的收口状态和验收门禁。模块职责见 [架构说明](ARCHITECTURE.md)，安全边界见 [安全说明](../SECURITY.md)，改动细节以 `git log` 为准，这里不重复。

## 总体状态

| 步骤 | 范围 | 状态 |
| --- | --- | --- |
| Step 0 | 提交已验证的 117/117 本地基线快照（`28b59cc`） | 已完成 |
| Step 1 | 文件与媒体层：内置 `fastctx` 薄封装、精简 `edit` / `write`、混合媒体块与 16 MiB 帧预算、聚合 MCP 去重 | 已完成 |
| Step 2 | 终端层：回环 `sshd.exe` + 原生 `Bash`、`device-pwsh` / `device-bash`、`PreToolUse` 白名单与 heredoc 规则校验 | 已完成 |
| Step 3 | 安装器与文档收尾、复核评审意见、Windows 安装与真实客户端验收 | 进行中。T3 审批卡片与 Diff 界面未验收 |

## 验收门禁

**Step 1：文件与媒体层**

- 文本单读、1–32 批读、GB18030 / UTF-16、`glob(filter_mode="all")`、`grep` 中文与正则通过。
- 未读覆盖拒绝、已读后外部修改拒绝、新建豁免、连续 `edit` / `write` 刷新记录通过。
- `edits[]` 任一块失败时文件保持原样。
- 聚合器 `tools/list` 与直接 `tools/call` 均拦截重复的 `fastctx__*`、`terminator` 文件与命令工具、`run_code`。
- 端到端媒体：读 1 张普通图片（含大于 5 MiB 的大图）、读 1 页 PDF 渲染图、触发 1 次超 16 MiB 响应，确认返回可重试的分页错误且会话不断开；确认 T3 粘贴的图片附件路径可达。

**Step 2：终端层**

- 普通用户账户完成 `sshd.exe` 启动、公钥认证、主机指纹固定与退出清理。
- `device-pwsh`、`device-bash` 分别验证中文路径、空格路径、退出码、编码，以及 `$null |` / `< /dev/null` 的 stdin 处理。
- `PreToolUse` 拦截非白名单的 VPS 本地命令和 heredoc 外的链式注入，并正确命中 heredoc 内的 `Bash(...)` `deny` / `ask` / `allow`。
- 单命令取消与 SSH 断开后的清理；`chat` 有钩子时发布 `device-*`，启用无钩子终端时打印提示。

**Step 3：收尾**

- `scripts/check.mjs` 必需文件清单与 `manage.mjs` 安装清单覆盖新增模块，`diagnose` 检查 `fastctx.exe` 握手、`sshd.exe`、`pwsh` 7、Git Bash。
- 全量隔离测试与源码门禁通过；暂存内容通过 `node scripts/check-public.mjs --staged` 与 `git diff --cached --check`。
- 执行 `manage.mjs install`、`diagnose --live` 与真实客户端验收，分层记录。

## 本次候选验收记录

候选版本的支持范围为 Windows 本地工作区与 Linux VPS。

| 层次 | 1.3.0-alpha.1 |
| --- | --- |
| 源码门禁 | 2026-12-09：`check.mjs` 与 `check-public.mjs`（工作区）通过。 |
| 隔离测试 | 2026-12-09：152 项全部通过。测试在主目录（路径含中文）下首次运行时，`manage.test.mjs` 里的 `uninstall.ps1` 用例因未解码 `import.meta.url` 而失败，改用 `fileURLToPath` 后通过。`tests/` 不在公开分发范围内。 |
| 已安装运行环境 | 2026-12-07：从当时的源码安装为现用版本，`diagnose --live` 全部通过（中继协议 3、Claude Code 2.1.337、已登录）。之后的权限与提示词改动为原位替换三个文件并单独部署中继，未重新做完整安装验证。 |
| 真实客户端验收 | 2026-12-07：T3 对话完成完整模型回合，工作区读写与 PowerShell 可用；`chat` 启动到工作区信任提示；`auto` 模式的新会话在 VPS 上写入、`Read`、删除临时文件通过。该次记录里的 `scp` 双向传输与默认配置不符（默认拒绝 `scp` / `sftp`），需在默认配置下复验。ACP v1 初始化与会话列表只在此前的独立试用版验证过，现用安装未带 ACP。T3 审批卡片与 Diff 界面未验收。 |
