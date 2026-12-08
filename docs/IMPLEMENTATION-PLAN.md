# 重构实施计划与验收门禁

本计划记录基线 `28b59cc` 之后的收口步骤。每一步以实测门禁为准，完成后更新状态。

## 总体状态

| 步骤 | 范围 | 状态 |
| --- | --- | --- |
| **Step 0** | 提交已验证的 117/117 `v2-rewrite` 本地基线快照（`28b59cc`） | 已完成 |
| **文档清理** | 整理旧版安装、配置、运维和架构说明，当前指南使用本版安装入口 | 已完成 |
| **Step 1** | 文件与媒体层：内置 `fastctx` 薄封装、精简 `workspace.mjs`、保留混合媒体块与 16 MiB 帧预算、聚合去重；删 `media.mjs`、`stageProjectMedia`、`push`/`pull`/`sftp`/`forward` | 已完成 |
| **Step 2** | 终端层：移植 `cc-desk-tunnel` 回环 `sshd.exe`、启用 VPS 原生 `Bash` 与 `device-pwsh`/`device-bash` 别名、`PreToolUse` 白名单与 heredoc `Bash(...)` 规则校验；删 `runner.mjs`、`persistent-runner.mjs` | 已完成 |
| **Step 3** | 完成安装器与文档收尾，复核评审意见，验证 Windows 安装和实际客户端 | 当前源码已装为现用版本，两端在线诊断通过，T3 对话已实测。T3 审批卡片与 Diff 界面未验收。 |

---

## Step 1：文件与媒体层

### 改动清单
1. **新增 `src/core/fastctx.mjs`**：
   - 解析顺序：`config.fastctxPath` → `env.CLAUDE_VPS_FASTCTX` → `~/.fastctx/bin/fastctx.exe` → `PATH` / npm 全局 `fastctx`。
   - 私有拉起 `fastctx.exe serve`（stdio），仅暴露 `read`、`grep`、`glob`（关闭 `replace`），原样保留参数 schema（含 `files[]` 1–32 批读、`encoding`、`view="hex"`、`pages`、`pdf_mode`、`filter_mode`、`sort`）。
   - 门面维护会话已读表：`normalizePath(path) -> { mtimeMs, size }`（规范化大小写、斜杠、junction、`\\?\` 前缀）；**仅登记成功读取且读取前后版本一致的文件**（含 batch 内各成功项），`grep`/`glob` 不写入；写入在 `withWriter` 持锁内复核该版本及可选 `expectedHash`，`edit`/`write` 成功后刷新。
   - 透传原始混合内容块，按**最终序列化帧**校验 16 MiB 预算；PDF/批量超限返回可重试分页提示，**单图超限无法分页时提供有界缩图或返回明确缩图要求**，不关闭子进程或会话。
2. **收敛 `src/core/workspace.mjs` 的职责**：
   - 删除自研 `read`、`list`、`search`、`batch`、`rg` 启动/解码与 `media`。
   - 保留 `edit`（支持单块 `oldText`/`newText` 与原子 all-or-nothing `edits[]`、BOM/CRLF 保留、歧义行号报错、T3 `unifiedDiff`）与 `write`（新建豁免；覆盖已有文件时在 `withWriter` 持锁内复核门面已读表的 `mtimeMs` + `size` 及可选 `expectedHash`，未读或已变则拒绝并提示先 `read`）。
3. **适配与去重**：
   - `src/core/mcp.mjs` **与 `src/t3/adapter.mjs`（宿主 SDK 转发）共用去重策略**：把 `fastctx` 设为内置保留名防止覆盖；逐页过滤 `tools/list`，在 `tools/call` 转发前拒绝聚合 MCP（如 `magpie`）中的重复 `fastctx__*`、`terminator` 文件/命令工具与 `run_code`。
   - `src/core/permissions.mjs` & `src/core/project.mjs`：同步迁移 `list`/`search` 的权限、配置过滤与原生展示映射；原生 `Read`/`Glob`/`Grep` 及旧 `list`/`search`/`batch` 别名映射到统一 `windows-workspace`（`read`/`glob`/`grep`），严格 `deny → ask → allow`。
   - `src/core/context.mjs` & `src/core/hooks.mjs`：路径规则钩子覆盖 `read` 的 `file_path` 与 `files[].path`（路径规范化）。
   - `src/t3/adapter.mjs` & `acp/workspace-presenter.mjs`：修复 `extractResultText` 吞图问题，保留混合内容块（`image` + `text`），适配批量 `read(files[])` 卡片。
   - `src/remote/relay.mjs`：更新默认只读授权列表；移除 `stageProjectMedia` / `stage_media` 并提升 `PROTOCOL_VERSION`。
4. **删除**：
   - `src/core/media.mjs`
   - `src/core/ssh.mjs` / `src/t3/bridge.mjs` / `src/cli/interactive.mjs` 中独立的 `push`、`pull`、`sftp`、`forward` 子命令包装（保留 `chat` 内部 `-R` 隧道）。

### Step 1 验收门禁
- 文本单读、1–32 批读、GB18030/UTF-16、`glob(filter_mode="all")`、`grep` 中文与正则均通过；
- 未读覆盖拒绝、已读后外部修改拒绝、新建豁免、连续 `edit`/`write` 刷新记录均通过；
- `edits[]` 任一块失败时文件保持原样（all-or-nothing）；
- 聚合器 `tools/list` 与直接 `tools/call` 均拦截重复 `fastctx__*`、`terminator` 文件/命令工具与 `run_code`；
- **端到端媒体用例**：读 1 张普通图片（含 >5 MiB 大图）、读 1 页 PDF 渲染图、触发 1 次超 16 MiB 响应并确认返回可重试分页错误且会话不断开；核实 T3 粘贴图片附件路径可达。

---

## Step 2：终端层（CCDT 回环 `sshd.exe` + 原生 `Bash`）

### 改动清单
1. **移植 `cc-desk-tunnel`（`Apache-2.0`，commit `479f0ee`）**：
   - 新增 `src/core/windows-ssh.mjs`、`src/core/git-bash.mjs`、`src/core/prepare-ssh.ps1`、`src/core/component-host.ps1` 与仓库根目录 `NOTICE`。
   - 普通用户权限启动 `127.0.0.1:<port>` `sshd.exe`，单 SID DACL，一次性 Ed25519 主机与登录密钥，`KILL_ON_JOB_CLOSE` Job Object，孤儿目录按目录名/时间/所有者 PID 清理。
2. **隧道与远端配置**：
   - `src/t3/bridge.mjs` / `src/core/ssh.mjs`：为每个会话建立终端 `-R 127.0.0.1:<remotePort>:127.0.0.1:<localSshdPort>` 反向转发（`ssh-mux` 启用时走同路由独立 OpenSSH 连接），沿用 `GatewayPorts` 非回环拒止校验：监听地址不是回环、或无法核验时一律终止会话。
   - `src/remote/relay.mjs`：在有 hook 能力的会话中启用官方原生 **`Bash`**，写入 `0600` 临时 `ssh_config`（固定 `RemoteCommand` 的 `device-pwsh`、`device-bash` 别名）与私钥，退出时清理并保留 PID 感知过期回收。
   - **`chat` 1× 模式钩子与开关**：由临时 `settings.json` 注册钩子，经会话 HTTP 通道调用 Windows 判定器。正常挂接钩子时可用 `device-*` 别名。显式启用无钩子终端时，启动会打印“无规则校验”提示。
3. **提示词与权限门禁**：
   - 提示词固定要求单引号 heredoc（`ssh device-pwsh <<'PS' ... PS` / `ssh device-bash <<'SH' ... SH`），注明读 stdin 的命令在 PowerShell 写 `$null | cmd`、Git Bash 写 `cmd < /dev/null`；长任务脱离会话用 CIM `Win32_Process.Create`（`Start-Process` 启动的进程会随会话结束被终止，见 `docs/OPERATIONS.md`）。
   - **T3 / ACP / `chat` 统一 fail-closed 钩子**（修复 `adapter.mjs:509` 钩子异常仅返回提示的问题）：钩子不可用、超时或返回无效结果时**阻止执行**。
   - **迁移旧 Bash 策略**（`project.mjs:52`、`permissions.mjs:71`）：启用原生 `Bash` 时同步迁移权限，不再只映射到已删除的 `run`；只接受完整匹配的单条别名命令与带引号 heredoc，强制使用会话 `ssh_config`；按目标 shell（`pwsh` / `bash`）解析并判定实际执行脚本，无法可靠判定时拒绝，`ask` 交原生审批（现行默认见 `SECURITY.md`：`allowVpsBash` 默认关闭且拒绝 `scp`/`sftp`，设为 `true` 才放开 VPS 本地命令）。
   - `src/t3/adapter.mjs`：原生 `Bash` 卡片展示内层 Windows 命令。
4. **删除与清单同步**：
   - `src/core/runner.mjs`、`src/core/persistent-runner.mjs`（确认全部用例通过后整文件删除），**并在同一提交更新 `scripts/check.mjs` 必需文件清单**（加入 `fastctx.mjs`、CCDT 替代模块与 `.ps1` 脚本）。

### Step 2 验收门禁
- 本机普通用户账户完成 `sshd.exe` 启动、公钥认证、主机指纹固定与退出清理；
- `device-pwsh` 与 `device-bash` 分别验证中文路径、空格路径、退出码、编码、`$null |` / `< /dev/null` stdin；
- `PreToolUse` hook 拦截非白名单 VPS 本地命令、拦截 heredoc 外链式注入、正确命中 heredoc 内 `Bash(...)` `deny`/`ask`/`allow`；
- 验证单命令取消与 SSH 断开清理；`chat` 1× 有钩子时发布 `device-*`，启用无钩子终端时打印提示。

---

## Step 3：收尾、集中审查与真机验收

1. 更新 `scripts/check.mjs` 必需文件清单与 `src/cli/manage.mjs` 安装清单（纳入 `prepare-ssh.ps1`、`component-host.ps1`、`NOTICE`）及 `diagnose` 检查（`fastctx.exe` 握手、`sshd.exe`、`pwsh` 7、Git Bash）。
2. 同步更新 `README.md`、`docs/ATTACHMENTS.md`、`docs/CONFIGURATION.md`、`docs/OPERATIONS.md`、`docs/SETUP.md`、`docs/T3CODE.md`、`docs/ACP.md`。
3. 运行全量隔离测试和源码门禁。对进入发布包的暂存内容运行 `node scripts/check-public.mjs --staged` 与 `git diff --cached --check`。
4. **集中提交 Codex 独立审查 1 次**，按原责修复所有 P0/P1 并复验。
5. 执行 `manage.mjs install`、`manage.mjs diagnose --live` 与真实 `claude-vps` 实机验收，分别记录四层验收结果后交付用户确认。

### 本次候选验收记录

候选版本的支持范围为 Windows 本地工作区与 Linux VPS。以下为 2026-12-07 对现用安装的记录。

| 层次 | 1.3.0-alpha.1 |
| --- | --- |
| 源码门禁 | `check.mjs` 与 `check-public.mjs`（工作区）通过。 |
| 隔离测试 | 150 项中 149 项通过。失败项依赖读取目录联接，该测试机的进程读联接返回 `UNKNOWN`（脱离测试单独复现）。 |
| 已安装运行环境 | 从当前源码安装为现用版本（2026-12-08 的权限与提示词改动为原位替换三个文件并单独部署中继），`diagnose --live` 全部通过（中继协议 3、Claude Code 2.1.337、已登录）。 |
| 真实客户端验收 | T3 对话完成完整模型回合，工作区读写、PowerShell、`scp` 双向传输可用；`chat` 启动到工作区信任提示；`auto` 模式的新会话在 VPS 上写入、`Read`、删除临时文件通过。ACP v1 初始化与会话列表只在此前的独立试用版验证过，现用安装未带 ACP。T3 审批卡片与 Diff 界面未执行验收。 |
