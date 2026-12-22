# 上游与第三方许可

T3 Claude VPS 采用 [LGPL-3.0-only](LICENSE)，随附该许可引用的 [GPL v3 全文](LICENSE-GPL-3.0)。上游来源为 [claude-vps-bridge](https://github.com/vv-get-ti/claude-vps-bridge) 的 `0.14.1`（`0acd8a0`）。项目变更见 [更新记录](CHANGELOG.md)。

## 源码中包含的改编代码

| 来源 | 位置 | 许可 |
| --- | --- | --- |
| [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel)（`479f0ee`） | `src/core/git-bash.mjs`、`src/core/windows-ssh.mjs`、`src/core/prepare-ssh.ps1`、`src/core/component-host.ps1`，以及 `src/remote/relay.mjs` 中回环 `ssh_config` 的固定 `RemoteCommand` heredoc 布局 | Apache-2.0；全文见 [LICENSE-APACHE-2.0](LICENSE-APACHE-2.0)，署名见 [NOTICE](NOTICE)。被改编的文件头部保留来源与版权声明 |

改编文件继续保留其 Apache-2.0 声明；本项目其余部分按 LGPL-3.0-only 提供。

`src/core/fastctx.mjs` 中 `read`、`grep`、`glob` 的工具说明与参数定义改编自 [fastctx](https://github.com/yc-duan/fastctx)（已删改）。

## 运行时调用的外部程序

这些程序不在仓库内，也不随本项目分发，各自保留自己的许可：

| 程序 | 用途 | 许可 |
| --- | --- | --- |
| [fastctx](https://github.com/yc-duan/fastctx) | 本机读取、搜索、Glob（`fastctx serve`）；`manage install` 时按 [`deps/package-lock.json`](deps/package-lock.json) 从 npm 安装 0.2.3 | MIT OR Apache-2.0 |
| Win32-OpenSSH | 本机回环 `sshd.exe`，承载 `device-*` 终端 | BSD 类许可 |
| PowerShell 7 | `device-pwsh` 终端的 shell | MIT |
| Git for Windows | `device-bash` 终端的 shell | GPL-2.0 及各组件许可 |
| Claude Code | VPS 上的官方客户端 | Anthropic 的服务条款 |
| `@agentclientprotocol/claude-agent-acp` 0.113.0 及其传递依赖 | 可选 ACP 包装器；`manage install --with-acp` 时按 [`acp/package-lock.json`](acp/package-lock.json) 从 npm 安装 | Apache-2.0；传递依赖见各包随附的许可文件 |

仓库根目录的 `package.json` 没有任何 npm 运行时依赖。ACP 依赖只在启用 `--with-acp` 时安装，安装后需保留各包随附的许可文本。Claude Code 和 T3 Code 由各自权利方提供，仓库源码包内只有桥接实现、构建脚本及相关资料。
