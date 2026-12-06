# 运维与排障

## v2 诊断与恢复

运行 `node .\src\cli\manage.mjs diagnose` 检查本机工作区、配置、启动器与注册。追加 `--live` 后使用已配置的 SSH 路由检查 VPS relay 和 Claude 登录状态。若检查失败，诊断输出各环节状态并返回非零退出码。

原项目中用 `jobs` 找到任务编号，再用 `job` 读取状态及日志。若启动器或终端关闭，后台任务仍可独立继续。单独取消用 `job_control` 的 `cancel`。运行器异常退出且写锁未释放时，确认该任务的进程树已退出后使用同一编号调用 `job_control` 的 `reclaim` 和 `confirmedNoDescendants: true`。

`node .\src\cli\manage.mjs rollback` 恢复先前 T3 Provider 注册。`uninstall` 移除本机 v2 版本目录。远端版本目录由 VPS 单独管理。

## v1 运维记录

日常排障优先通过分级检查命令定位问题出在 **本机配置 / 核心桥接 / 共享 Shim / 远端 Relay / 宿主 UI** 哪一层，再决定重载客户端、重装注册还是恢复事务。所有管理命令均从源码根目录运行；自定义目录时沿用安装时的参数或环境变量。

---

## 1. 全链路状态检查

```powershell
# 1. 核心桥接与 VPS 双工链路诊断（去掉 --local 时默认连接 VPS 探活）
node .\plugin\diagnose.mjs --json
node .\plugin\diagnose.mjs --local --json

# 2. T3 Code 原生实例、共享 Shim 与 ACP 包装器分别检查（加 --offline 跳过 SSH）
node .\t3-native\manage-native.mjs status
node .\shim\manage-shim.mjs status
node .\acp\manage-acp.mjs status
```

- `diagnose.mjs` 检查两端依赖、协议版本、工作区写入锁及持久化任务状态（退出码 `0` 表示必需检查全部通过）。
- `manage-native` / `manage-shim` / `manage-acp` 会区分 **源码与已安装文件 SHA-256 匹配**、**离线自检（`--self-test`）**、**ACP stdio 握手自检** 与 **远端实时版本/连通探针**。
- `plugin-activation`（CodexHost 模式）对比已安装与宿主加载版本：`current` 为已生效，`stale` 需重启宿主，`not-loaded` 需确认插件启用。
- **状态探针不消耗模型配额**：真正模型请求、桌面界面渲染与权限审批需在客户端发送测试对话单独确认。

---

## 2. SSH 选路与连通性排查

`diagnose.mjs` 中的 `ssh-route` 与 `diagnostic-route` 分别记录近期会话线路与诊断新建连接的结果：
- VPS 看到直接外网/本机 IP 记为 `direct`，看到本地隧道/代理记为 `local-proxy`。
- 常见失败归因：`host-key-mismatch`（先用相同别名手动 `ssh` 确认主机指纹）、`auth-failed`（检查 `~/.ssh/config` 密钥与权限）、`handshake-timeout`、`route-helper-unavailable`（核对 `cloudflared` / `socks5`）。

---

## 3. 安全升级与事务回滚

### 升级步骤
1. 等待当前所有对话与后台命令任务结束，保留源码目录中的 `transactions\` 备份目录；查阅 [CHANGELOG.md](../CHANGELOG.md) 了解版本变更。
2. 重新执行对应的安装命令（例如 `pwsh -NoProfile -File .\install.ps1 -T3Only -WithAcp`）。安装器先完成双端准备、校验哈希并原子提交事务，最后再刷新注册。
3. 若远端已更新而本机某个客户端入口注册异常，可单独重跑 `node .\t3-native\manage-native.mjs install` 或 `node .\acp\manage-acp.mjs install`。
4. 重启客户端并在隔离/测试项目中抽查读写与续接。

### 跨机部署事务回滚
查看根目录 `installation-workspace.json` 的 `transaction` 字段，然后执行：

```powershell
python .\installer\deploy-transaction.py --rollback .\transactions\TRANSACTION_ID
```

回滚器会逐一校验备份与当前文件哈希（遇到冲突立即停下保护现场）。若仅是 T3/ACP 入口异常，还需分别运行对应的管理器恢复。

---

## 4. 断线任务核对与写锁回收

当 SSH 在命令执行期间中断或客户端异常退出时，本机 `job-broker` 启动的命令不会失去追踪，但可能继续持有项目写锁以防并发破坏：

1. 先以原 `requestId` 查询任务状态与输出（`windows-workspace '{"action":"job","requestId":"原任务ID","operation":"status"}'` 与 `"operation":"output"`）。
2. 如日志/系统确认命令进程树及所有后代进程均已退出，再执行显式写锁回收：

```text
windows-workspace '{"action":"job","requestId":"原任务ID","operation":"reclaim","confirmedNoDescendants":true}'
```

回收前会核对心跳是否过期、runner 与进程 PID 是否已消失、任务与租约身份是否一致；已启动的命令会记为 `failed`，租约记录改名保留以供复盘。若进程仍在运行，必须先确认归属后安全终止整棵进程树再重试，切勿盲目重跑破坏文件。

---

## 5. 日志清理与卸载

### 清理旧任务日志与搜索快照

在核心插件安装目录（默认 `%USERPROFILE%\.codexhost\plugins\claude-vps`）运行：

```powershell
node .\maintenance.mjs --dry-run --age-days 30
node .\maintenance.mjs --apply --age-days 30 --max-bytes 268435456
```

维护工具只清理超期已终结任务日志与搜索快照，**保留活跃任务、媒体缓存与部署事务**。

### 分层卸载

卸载前先结束使用对应入口的会话：

| 目标范围 | 命令 | 保留与清除内容 |
| --- | --- | --- |
| **仅卸载 T3 原生接入** | `pwsh -NoProfile -File .\uninstall.ps1` | 移除 T3 Provider 注册；保留 `claude-home`、共享 Shim、核心桥接与 VPS 历史。 |
| **仅卸载 ACP 包装器** | `pwsh -NoProfile -File .\install.ps1 -AcpOnly -Uninstall` | 移除 `%USERPROFILE%\.claude-vps\acp`（含镜像缓存）；保留共享 Shim 与 T3 接入。 |
| **停用 CodexHost 插件** | `pwsh -NoProfile -File .\install.ps1 -Disable` | 将 `claude-vps` 从启用清单移除并重载宿主。 |

---

## 6. 常见故障速查

| 故障现象 | 建议处理 |
| --- | --- |
| 远端找不到 `claude` 或 `node` | 在 VPS 终端 `command -v claude node` 确认绝对路径，更新配置后重新部署。 |
| 提示账号未登录或 Token 过期 | 在 VPS 终端运行 `claude auth login` 重新授权，随后在客户端新开或重连会话。 |
| ACP `session/load` / `list` 找不到会话 | 确认传入的 Windows `cwd` 与原项目规范路径一致，检查 VPS 端 `acp-session-mirror.mjs` 已随最新事务部署且 `.windows-project.json` 未被改动。 |
| 本机某个工具/MCP 不可用 | 核对权限规则（`allow`/`ask`/`deny`）、Plan 模式限制、`prepare-mcp.py` 启用状态及两端版本。 |
