# 重构状态与验收门禁

本文记录 1.3 重构的收口状态和验收门禁。模块职责见 [架构说明](ARCHITECTURE.md)，安全边界见 [安全说明](../SECURITY.md)，改动细节以 `git log` 为准，这里不重复。

## 总体状态

| 步骤 | 范围 | 状态 |
| --- | --- | --- |
| Step 0 | 提交已验证的 117/117 本地基线快照（`28b59cc`） | 已完成 |
| Step 1 | 文件与媒体层：内置 `fastctx` 薄封装、精简 `edit` / `write`、混合媒体块与 16 MiB 帧预算、聚合 MCP 去重 | 已完成 |
| Step 2 | 终端层：回环 `sshd.exe` + 原生 `Bash`、`device-pwsh` / `device-bash`、`PreToolUse` 白名单与 heredoc 规则校验 | 已完成 |
| Step 3 | 安装器与文档收尾、复核评审意见、Windows 安装与真实客户端验收 | T3 审批卡片与 Diff 界面已于 2026-12-11 人工验收通过。ACP 与完整重装验证未做，版本保持 alpha |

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
| 源码门禁 | 2026-12-09：在 `d502b1c` 的独立工作树与合并后的 main 上运行 `check.mjs`、`check-public.mjs` 通过。 |
| 隔离测试 | 2026-12-09：152 项全部通过。测试在主目录（路径含中文）下首次运行时，`manage.test.mjs` 里的 `uninstall.ps1` 用例因未解码 `import.meta.url` 而失败，改用 `fileURLToPath` 后通过。`tests/` 不在公开分发范围内。合并后复跑：在 SSH 派生的进程里单次最好 151/152，技能目录联接用例失败；同一用例在桌面会话的计划任务里通过，但该次另有回环守卫与 `conhost` 启动两项失败且未跑完。各失败项在另一种环境中均通过过，没有单次 152/152。 |
| 已安装运行环境 | 2026-12-09：从当前 Windows 启动器指向的 release 运行 `node src/cli/manage.mjs diagnose --live`，退出码 0。工作区、配置、fastctx 握手、Windows SSH、启动器、T3 注册、VPS 中继和认证共 8 项通过。中继协议 3，Claude Code 2.1.339，已登录。ACP 和 mux 两项跳过。本轮未重新安装，未核对远端中继文件哈希。 |
| 真实客户端验收 | 2026-12-07：T3 对话完成完整模型回合，工作区读写与 PowerShell 可用；`chat` 启动到工作区信任提示；`auto` 模式的新会话在 VPS 上写入、`Read`、删除临时文件通过。该次记录里的 `scp` 双向传输与默认配置不符（默认拒绝 `scp` / `sftp`），需在默认配置下复验。ACP v1 初始化与会话列表只在此前的独立试用版验证过，现用安装未带 ACP。2026-12-09：现用 VPS Claude 在 T3 的 approval-required 模式完成 Read → Edit → Read。该 Edit 的审批事件状态为 completed，客户端 file_change 事件仅替换样例第二行，独立计算的落盘 SHA-256 与预期一致。用户对“是否亲自看到并同意 Edit”和“是否在界面看到仅第二行变化的 Diff”两项核对的合并回复为“没看到”。两项均未获得人工确认，实际落盘已核对。2026-12-11 复验：`approval-required` 子线程完成 Read → Edit → Read，用户确认看到审批卡片并由本人点击允许，Diff 界面仅第二行变化（附界面截图，未入库）；落盘 SHA-256 与预期一致。同日在默认配置下，VPS 侧直接执行 `scp`、`sftp` 均被 `PreToolUse` 拒绝。 |

#### 首次 Edit 的审批记录

- 验收子线程运行模式为 `approval-required`。按同一工具调用核对，T3 在该子线程记入一个 `file-change` 审批请求。请求从创建到解决用时 48.515 秒，持久化决定为 `acceptForSession`（本会话允许）。
- 服务器跟踪记录了发往该子线程的 WebSocket `runtime-request.respond` 命令。编排器接收该命令，Claude 适配器处理响应，随后产生只替换第二行的 `file_change` 事件。编辑完成后独立复核文件哈希，与下方预期值一致。
- 服务器记录了覆盖响应时刻的该子线程订阅。现有跟踪缺少可关联的操作者、设备，以及卡片送达前台或完成渲染的回执。审批卡片和 Diff 的实际显示情况仍以现场观察为准。
- 独立评审（同日）认为这次授权的发起者无法归因，建议阻断 `approval-required` 模式的编辑验收。历史记录补不齐，这里登记为已知缺口，以按下面步骤重做一次现场验收替代追查（已于 2026-12-11 完成并通过）。

### 复验 T3 审批与 Diff

1. 在独立工作树中新建空目录，在其中以 UTF-8 无 BOM、LF 行尾创建 `sample.txt`。三行依次为 `first line`、`approval before`、`last line`，文件末尾保留 LF。初始 SHA-256 为 `1d27350adcd0d1f18b1b3e5d9d373a5bb7dc7ab9782861632f365ac1862722bc`。
2. 在 T3 选择现用 VPS Claude provider 和需要审批的模式，请它用工作区工具读取样例，再用一次 edit 将第二行改为 `approval after`。用户在审批卡片中核对工具和路径，点一次性允许。
3. 用户在 T3 的 Diff 中核对第二行的删除和新增，以及首尾行无变化。用 PowerShell 的 `Get-FileHash -Algorithm SHA256 -LiteralPath <样例路径>` 核对落盘 SHA-256 是否为 `e5882a241abca27d66c773b52e6cada9e401ec27043fd047cdee94fb8435c1d6`，分别记录界面和落盘结果。
