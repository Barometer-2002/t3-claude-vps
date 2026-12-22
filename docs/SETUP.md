# 安装与使用

本文按顺序覆盖：准备环境、验证 SSH、安装、各客户端的使用、从 1.x 迁移、卸载。

## 1. 准备两端

| | 必需 | 按需 |
| --- | --- | --- |
| **Windows** | PowerShell 7；Node.js 22+（含 npm）；Win32-OpenSSH（`ssh.exe`、`sshd.exe`、`ssh-keygen.exe`）；.NET Framework 4 编译器 `csc.exe` | `device-bash`：Git for Windows；ACP：Node.js 24+ |
| **Linux VPS** | 普通用户的可写主目录；Bash；Node.js 22+；已登录的 Claude Code 2.1.0+ | |

- 读取和搜索用的 fastctx 不需要自己装。安装器按 `deps/package-lock.json` 从 npm 下载锁定版本，放进桥接自己的版本目录，与全局安装的 fastctx 互不影响。
- Claude Code 在 VPS 上安装和登录。[安装](https://code.claude.com/docs/en/setup) · [账号认证](https://code.claude.com/docs/en/authentication)
- 使用 T3 Code 时，先启动一次客户端以生成用户设置目录。

## 2. 验证 SSH

在 Windows 的 `%USERPROFILE%\.ssh\config` 中配置主机别名。下例使用占位主机名和用户名。

```sshconfig
Host my-linux-host
    HostName vps.example.com
    User YOUR_LINUX_USER
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
```

首次连接时，按 VPS 控制台提供的主机指纹核对后写入 `known_hosts`。随后在 PowerShell 中验证非交互登录，并确认远端能找到 Node.js 和 Claude Code。

```powershell
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes my-linux-host 'command -v node && command -v claude'
```

如果远端非交互 Shell 找不到命令，配置时用 `--remote-node` 与 `--remote-claude` 指定 VPS 上的绝对路径。[配置参考](CONFIGURATION.md)

## 3. 配置、安装与验收

在完整的源码目录里双击 `install.cmd`。安装引导依次选择接入方式、读取或配置 SSH 连接、检查本机依赖、安装启动器和 fastctx、部署中继，最后运行在线诊断。若 Windows 因下载来源限制运行，先核对下载文件的 SHA-256，再在 ZIP 的属性中解除锁定并重新解压。

也可以在该目录的 PowerShell 7 中运行以下命令。

```powershell
.\install.ps1 -SshHost my-linux-host -Mode T3
```

- `-Mode` 支持 `T3`、`Acp`、`Both` 和 `Chat`。选择 `Acp` 或 `Chat` 时跳过 T3 注册。
- 使用非默认 VPS 路径时，可传 `-RemoteRoot`、`-RemoteNode` 或 `-RemoteClaude`。已有对应版本的 VPS 中继时可用 `-SkipRemote`，安装后仍会检查连接和登录状态。
- 已有旧版安装时，先看 [第 5 节](#5-从-1x-迁移)。
- 诊断通过后，按下一节用准备好的本地测试文件验证实际客户端。

### 交给 Agent 执行

让 Agent 安装或卸载时，要求它按本文执行，并遵守以下约束。

- 优先复用现有桥接配置（可省略 `-SshHost`）。确定不了目标时只确认 VPS 的 SSH 别名。VPS 上的 Claude 账号登录由设备所有者完成。
- 安装会切换 T3 Provider 的启动路径，正在运行的桥接会话可能中断，执行前先确认或告知。非交互执行加 `-Yes`。
- 遇到同名 T3 Provider 的所有权冲突，先核对来源和原启动路径，用户确认接管后才用 `-ConfirmTakeover`。
- 卸载需要用户明确要求，删除连接配置（`-RemoveConfig`）需另行授权。卸载后用 `node .\src\cli\manage.mjs status` 核对。
- 报告分源码、隔离测试、已安装运行环境、真实客户端四层，只写实际执行过的检查。

## 4. 客户端使用

### T3 Code

重新加载 T3 Code，选择 **Claude VPS** 并发送一条本地文件读取请求。T3 Code 应显示本机文件内容与 Read 卡片，编辑测试文件时可核对审批、Diff 与回合后的额度更新。

桥接读取 Windows 的 `.claude/settings*.json`，按 `deny → ask → allow` 处理匹配的本地规则。Claude Code 和 T3 Code 处理 Plan 模式与工具审批，本地规则在 Plan 模式下仍然适用。`T3_MCP_ALLOW_TOOLS` 和 `T3_MCP_DENY_TOOLS` 可约束 T3 内置 MCP 工具。

### ACP v1

用 `-Mode Acp` 或 `-Mode Both` 安装，也可以在源码目录运行：

```powershell
node .\src\cli\manage.mjs install --with-acp
node .\src\cli\manage.mjs diagnose
```

只使用 ACP 时可追加 `--skip-t3`。安装会把锁定的 `@agentclientprotocol/claude-agent-acp@0.113.0` 放在对应版本目录。把安装输出中的 `local.acpPath`（即 `claude-vps-acp.exe` 的完整路径）填入客户端自定义 stdio Agent 的命令字段。T3 的 `acpRegistry` 可使用 `source: registry`、`agentId: claude-acp` 和对应的 `commandPath`。每次升级后改用新输出的路径。

会话镜像位于 `state/acp/claude-config`，列表按项目获取，加载或恢复时按需同步完整会话。宿主支持时，可在同一个 Windows 项目下验证 `session/list`、`session/load` 和 `session/fork`。分叉会创建新的会话记录，仍使用同一个 Windows 工作区；想隔离文件改动时，请在另一个 Git worktree 中开启会话。客户端可用的会话操作随宿主而异。

### 独立终端

用 `-Mode Chat` 安装，在 Windows 项目目录运行安装器输出的 `claude-vps.cmd`。用只读命令验证终端映射。恢复会话和关闭 MCP 的参数见 [运维与排障](OPERATIONS.md#升级与断线恢复)。

### 读取图片、PDF 与二进制

文本、多文件批量读、图片、PDF 与二进制十六进制统一通过 `mcp__windows-workspace__read` 读取，底层是随桥接安装的 fastctx。T3 Code 粘贴或拖入的本地图片和 PDF，按其本机绝对路径直接读取，使用当前 Windows 用户权限与本地权限规则。

| 文件类型 | 读取方式与限制 |
| --- | --- |
| 文本 / 代码 / 配置 | 单文件 `file_path` 或批量 `files=[{ path, offset, limit, encoding }]`（1–32 个文件），按行分页。 |
| 图片（PNG / JPG / GIF / WebP / BMP） | 单文件 `file_path`，原始 MCP `image` 块直接透传，不压平成纯文本。 |
| PDF | 单文件 `file_path`，支持 `pages`（如 `"1-5"`、`"3,8"`）与 `pdf_mode`（`"text"` 或 `"image"`，图片模式默认 4 页）。 |
| 二进制 / 原始字节 | 单文件 `file_path` + `view="hex"`。 |

完整 JSON-RPC 传输帧上限为 **16 MiB**（含 base64 与外层封装余量）。超限时返回可重试错误，不会断开 `fastctx` 子进程或当前会话：文本和批量读缩小 `limit` 或拆少 `files[]`；PDF 缩小 `pages` 范围；单张图片无法分页，需先在 Windows 本机压缩或降采样。

## 5. 从 1.x 迁移

1.3 在本机和 VPS 上使用独立的 `.claude-vps/v2` 安装目录（`v2` 是目录代际，不是版本号），可与 1.x 并存。CodexHost 插件沿用 [v1.2.1](https://github.com/Barometer-2002/t3-claude-vps/tree/v1.2.1)。

### 迁移步骤

1. 在源码目录运行 `node .\src\cli\manage.mjs configure`。找到已有配置时，它会沿用 SSH 主机和可用的机器标识与远端项目根目录。未找到 SSH 主机时用 `--ssh-host` 指定。安装前核对 `%USERPROFILE%\.claude-vps\v2\config.json`。[配置参考](CONFIGURATION.md)
2. 运行 `install`。已有旧版的标准 T3 注册时，安装器可保留其 Claude 用户目录，并记录先前的 Provider 注册。若旧版使用自定义启动器，安装器可能提示 `T3 provider claude-vps belongs to a different configuration`。确认该实例就是要迁移的实例后，再加 `--confirm-takeover`。
3. 运行 `diagnose --live`，再从实际客户端用本地测试文件核对读写、审批和会话恢复。检查完成前，保留旧版文件及 VPS 项目目录。
4. 如需恢复先前的 T3 Provider 注册，运行 `node .\src\cli\manage.mjs rollback`。ACP 客户端在配置中改回先前的启动命令。[运维与排障](OPERATIONS.md)

### 两代差异

| 能力 | 1.2.1 | 1.3 |
| --- | --- | --- |
| 安装与诊断 | 旧版安装器、插件及共享 Shim | Windows / VPS 分别部署到各自的 `.claude-vps/v2`，统一使用 `src/cli/manage.mjs`。 |
| Windows 文件 | 旧工作区运行时负责读、搜、媒体与写入 | `read / grep / glob` 由随桥接安装的 fastctx 提供。`edit / write` 由 Windows 工作区执行层管理权限、写锁、覆写保护与 Diff。 |
| Windows 命令 | 工作区 `run / job`，由旧后台执行器管理 | 原生 `Bash` 经 SSH 反向转发到 Windows 回环 `sshd.exe`，调用 `device-pwsh / device-bash`。终端进程生命周期由该会话管理。 |
| 客户端 | T3 原生、ACP、CodexHost 插件 | T3 原生、ACP、`chat`。CodexHost 插件继续安装 1.2.1。 |

两代都用数字 3 标识各自的桥接协议，这个数字不代表安装目录、命令或运行时接口兼容。用同一份源码安装 Windows 端与 VPS relay，旧客户端继续指向其配套的旧安装。

### 停用旧版入口

迁移验证通过后，仅在不再需要对应旧入口时执行下表。命令在对应旧版源码目录的 PowerShell 7 中运行。

| 旧版本 | 入口 | 命令与结果 |
| --- | --- | --- |
| 1.0.0–1.0.1 | T3 原生 | `pwsh -NoProfile -File .\install.ps1 -T3Only -Uninstall`。移除旧注册和旧启动器文件，保留 `claude-home`。 |
| 1.1.0–1.2.1 | T3 原生 | `pwsh -NoProfile -File .\install.ps1 -T3Only -Uninstall`。移除旧注册，保留 `claude-home` 与共享 Shim。 |
| 1.1.0–1.2.1 | ACP | `pwsh -NoProfile -File .\install.ps1 -AcpOnly -Uninstall`。移除包装器和依赖，保留已有镜像。旧客户端条目需在对应客户端内移除。 |
| 1.0.0–1.2.1 | CodexHost | `pwsh -NoProfile -File .\install.ps1 -Disable`。从启用清单停用插件，其后重启 CodexHost 宿主。 |

如果当前 `claude-vps` 已由 1.3 接管，不要对该注册执行旧版 T3 卸载。要退出 1.3 时，先按下一节卸载或用 `node .\src\cli\manage.mjs rollback` 恢复原注册，再决定是否停用旧入口。自定义 T3、ACP 或 Shim 目录沿用旧安装的相应参数。上述操作保留 VPS 登录态和历史。

## 6. 卸载或恢复原有 T3 注册

结束正在使用桥接的会话，再双击 `uninstall.cmd` 或在 PowerShell 7 中运行 `.\uninstall.ps1`（等价于 `node .\src\cli\manage.mjs uninstall`）。卸载会移除受管理的 Windows 版本和启动器，并恢复此前的 T3 Provider 注册。重新加载 T3 Code 后生效。手动添加的 ACP Agent 命令在对应客户端中移除或改回原路径。

本机项目、会话数据、VPS 中继、Claude 登录状态与 Windows 连接配置默认保留。需要同时删除 Windows 的桥接连接配置时，运行 `.\uninstall.ps1 -RemoveConfig`。如果只是恢复 T3 注册，可运行 `node .\src\cli\manage.mjs rollback`。[运维与排障](OPERATIONS.md)
