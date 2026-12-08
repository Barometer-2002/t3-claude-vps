# 从旧版迁移到 1.3

1.3 在本机和 VPS 上使用独立的 `.claude-vps/v2` 安装目录。T3 Code、ACP 和 `chat` 使用[当前安装器](SETUP.md)。CodexHost 插件沿用 `v1.2.1`。

1. 在源码目录运行 `node .\src\cli\manage.mjs configure`。找到已有配置时，它会沿用 SSH 主机和可用的机器标识与远端项目根目录。未找到 SSH 主机时用 `--ssh-host` 指定。在安装前核对 `%USERPROFILE%\.claude-vps\v2\config.json` 中的连接与目录配置。[配置参考](CONFIGURATION.md)
2. 运行 `install`。已有旧版的标准 T3 注册时，安装器可保留其 Claude 用户目录，并记录先前的 Provider 注册。若旧版使用自定义启动器，安装器可能提示 `T3 provider claude-vps belongs to a different configuration`。确认该实例就是要迁移的实例后，再加 `--confirm-takeover`。
3. 运行 `diagnose --live`，再从实际客户端用本地测试文件核对读写、审批和会话恢复。检查完成前，保留旧版文件及 VPS 项目目录。
4. 如需恢复先前的 T3 Provider 注册，运行 `node .\src\cli\manage.mjs rollback`。ACP 客户端在配置中改回先前的启动命令。[运维与排障](OPERATIONS.md)
