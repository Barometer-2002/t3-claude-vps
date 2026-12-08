# 从旧版迁移到 1.3

1.3 在本机和 VPS 上使用独立的 `.claude-vps/v2` 安装目录。T3 Code、ACP 和 `chat` 使用[当前安装器](SETUP.md)。CodexHost 插件沿用 `v1.2.1`。

1. 在源码目录运行 `node .\src\cli\manage.mjs configure`。找到已有配置时，它会沿用 SSH 主机和可用的机器标识与远端项目根目录。未找到 SSH 主机时用 `--ssh-host` 指定。在安装前核对 `%USERPROFILE%\.claude-vps\v2\config.json` 中的连接与目录配置。[配置参考](CONFIGURATION.md)
2. 运行 `install`。已有旧版的标准 T3 注册时，安装器可保留其 Claude 用户目录，并记录先前的 Provider 注册。若旧版使用自定义启动器，安装器可能提示 `T3 provider claude-vps belongs to a different configuration`。确认该实例就是要迁移的实例后，再加 `--confirm-takeover`。
3. 运行 `diagnose --live`，再从实际客户端用本地测试文件核对读写、审批和会话恢复。检查完成前，保留旧版文件及 VPS 项目目录。
4. 如需恢复先前的 T3 Provider 注册，运行 `node .\src\cli\manage.mjs rollback`。ACP 客户端在配置中改回先前的启动命令。[运维与排障](OPERATIONS.md)

## 两代架构与兼容边界

| 能力 | 1.2.1 | 1.3 候选 |
| --- | --- | --- |
| 安装与诊断 | 旧版安装器、插件及共享 Shim | Windows / VPS 分别部署到各自的 `.claude-vps/v2`，统一使用 `src/cli/manage.mjs`。 |
| Windows 文件 | 旧工作区运行时负责读、搜、媒体与写入 | `read / grep / glob` 由本机私有 `fastctx.exe serve` 提供。`edit / write` 由 Windows 工作区执行层管理权限、写锁、覆写保护与 Diff。 |
| Windows 命令 | 工作区 `run / job`，由旧后台执行器管理 | 原生 `Bash` 经 SSH 反向转发到 Windows 回环 `sshd.exe`，调用 `device-pwsh / device-bash`。终端进程生命周期由该会话管理。 |
| 客户端 | T3 原生、ACP、CodexHost 插件 | T3 原生、ACP、`chat`。CodexHost 插件继续安装 1.2.1。 |

两代都用数字 3 标识各自的桥接协议。该数字无法代表安装目录、命令或运行时接口兼容。使用同一候选源码安装 v2 的 Windows 端与 VPS relay；旧客户端继续指向其配套的旧安装。

## 停用旧版入口

升级试用时保留旧版文件和 Provider 恢复记录。迁移验证通过后，仅在不再需要对应旧入口时执行下表。命令在对应旧版源码目录的 PowerShell 7 中运行。

| 旧版本 | 入口 | 命令与结果 |
| --- | --- | --- |
| 1.0.0–1.0.1 | T3 原生 | `pwsh -NoProfile -File .\install.ps1 -T3Only -Uninstall`。移除旧注册和旧启动器文件，保留 `claude-home`。 |
| 1.1.0–1.2.1 | T3 原生 | `pwsh -NoProfile -File .\install.ps1 -T3Only -Uninstall`。移除旧注册，保留 `claude-home` 与共享 Shim。 |
| 1.1.0–1.2.1 | ACP | `pwsh -NoProfile -File .\install.ps1 -AcpOnly -Uninstall`。移除包装器和依赖，保留已有镜像。旧客户端条目需在对应客户端内移除。 |
| 1.0.0–1.2.1 | CodexHost | `pwsh -NoProfile -File .\install.ps1 -Disable`。从启用清单停用插件，其后重启 CodexHost 宿主。 |

如果当前 `claude-vps` 已由 v2 接管，不对该注册执行旧版 T3 卸载。要退出 v2 时，先用本版的卸载引导或 `node .\src\cli\manage.mjs rollback` 恢复原注册，再决定是否停用旧入口。自定义 T3、ACP 或 Shim 目录沿用旧安装的相应参数。上述操作保留 VPS 登录态和历史。[本版卸载及恢复](SETUP.md#4-卸载或恢复原有-t3-注册)
