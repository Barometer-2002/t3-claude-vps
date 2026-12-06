# 贡献指南

在源码仓库开发并使用隔离目录验证。私有配置、SSH 别名、登录状态、日志与未经审查的截图留在个人部署目录。公开示例使用 `my-linux-host`、`vps.example.com`、`YOUR_USER` 等占位值。

## 代码结构

- `src/core/` 提供 Windows 工作区工具、任务、连接、项目身份、权限和本机 MCP。选配 MCP 的失败应由工具模块处理。
- `src/t3/` 处理宿主 stream-json 和工具卡片。`acp/` 通过官方 ACP 适配器使用同一个 Windows 启动器。
- `src/remote/` 依赖随发布复制的共享协议文件。安装器变更时同时验证源码运行与安装后的目录布局。

## 本地检查

开发先跑受影响模块的定向测试，改动收敛后运行全量本地测试。隔离测试放 `tests/` 或 `_checks/`，两者均在公开分发范围外。

```powershell
node --test --test-name-pattern=workspace tests/workspace.test.mjs
node --test tests/*.test.mjs
node scripts/check.mjs
git diff --check
node scripts/check-public.mjs
```

已经暂存时，对实际暂存内容运行下列检查并审阅差异。

```powershell
node scripts/check-public.mjs --staged
git diff --cached --check
```

CI 在 Windows 和 Linux 上执行静态和公开内容检查，并在 Windows 编译启动器。源码、隔离安装、升级到 VPS 后的状态和客户端验收分别记录。
