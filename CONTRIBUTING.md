# 贡献指南

请在源码仓库中开发并依托隔离环境验证改动；个人部署目录中的私人配置文件、SSH 别名、登录状态、日志与未审查截图均不得进入 Git 历史。

---

## 代码结构与修改指南

- **客户端入口与协议适配**（`t3-native/`、`acp/`、`shim/`）：修改协议解析、流展示或 `workspace-presenter` / `session-mirror` 时，需同时核对共享 Shim 与另一端（T3 原生或 ACP）的兼容性，以及 [四种接入方式全量对比](docs/COMPARISON.md) 的准确性。
- **共享核心与跨端工作区**（`plugin/`、`remote/`、`installer/`）：改动公共底座前确认同时兼容 T3 原生、ACP 与 CodexHost 三条路线，并遵守 [扩展工具接口指南](docs/EXTENDING.md) 与 [Fork 规范](docs/FORK_CHANGES.md)。
- **文档与公开声明**：更新功能或能力边界后，同步更新 `README.md` 与 `docs/*.md`，并在公开示例中使用 `my-linux-host`、`vps.example.com`、`YOUR_USER` 等脱敏占位值。

---

## 本地检查与测试流程

1. 优先针对变动模块运行定向 `node --test`，改动收敛后运行全量隔离测试：

```powershell
node --test tests/*.test.mjs
```

2. 发布、暂存或提交分支前，按顺序执行完整静态检查、自检、空白符检查与公开防泄漏扫描：

```powershell
python .\scripts\check.py
git diff --check
python .\scripts\check-public.py
# 若已执行 git add 准备提交，再检查实际暂存区：
python .\scripts\check-public.py --staged
git diff --cached --check
```

CI 会在 Windows 与 Linux 上运行静态语法校验、公开内容检查、`--self-test --pure` 自检，并在 Windows 上实际编译启动器验证。

---

## 临时产物管理

- 本地测试脚本放在 `tests/` 或 `_checks/`，临时导出放在 `output/`；正式文档引用图片放在 `docs/assets/`（`scripts/check-public.py` 对随附图片校验固定路径与 SHA-256，新增图片需同步更新并人工审阅）。
- 清理临时产物时保留 `transactions\` 中的跨机恢复记录与用户数据；旧日志与快照清理参阅 [运维与排障](docs/OPERATIONS.md#5-日志清理与卸载)。
