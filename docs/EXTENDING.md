# 扩展工具与工作区接口指南

在向桥接增加新工具、工作区动作或第三方客户端适配之前，需首先明确 **执行位置（Windows 还是 VPS）**、**权限判定主体** 与 **失败及断线恢复语义**。核心基础桥接必须始终能够在可选扩展未安装或被禁用时独立运行。

---

## 扩展接入位置划分

| 扩展类别 | 归属模块 | 典型示例 |
| --- | --- | --- |
| **运行在 VPS 的外部服务** | `installer/prepare-mcp.py` 维护远端私有配置 | Tavily 搜索 |
| **桥接自管 Windows 工具** | `plugin/runtime/mcp-runtime.mjs` 维护生命周期与权限校验 | 本地 Playwright 浏览器 |
| **客户端传入本地 MCP** | `shim/http-mcp-client.mjs` + `shim/mcp-policy.mjs` | T3 内置 `t3-code`、自定义 HTTP / SSE / Stdio MCP |
| **新增工作区原子动作** | `plugin/runtime/workspace-request-schema.json` + `remote/` + `plugin/runtime/` | 读写/搜索/任务/隔离动作 |
| **ACP 协议扩展与镜像同步** | `acp/workspace-presenter.mjs` + `acp/session-mirror.mjs` + `remote/acp-session-mirror.mjs` | ACP v1 会话管理、展示卡片增强 |

---

## 扩展提交核对清单

1. **接口与配置分离**：清晰定义输入参数、数据流及依赖；公开文档与测试示例一律使用虚构域名、占位路径（如 `YOUR_USER`）与独立凭据机制。
2. **明确权限边界**：严格区分只读操作与写盘/启进程操作；凡接触本机文件、项目规则或目录写入，须经过 `projectInfo` / `verifyProject` 身份校验、路径防逃逸与写入协调锁。
3. **生命周期与可中断性**：写明子进程退出清理、请求取消、超时与 SSH 断连后的状态查询或回收方式，禁止盲目重放有副作用调用。
4. **隔离单测覆盖**：覆盖启用、未安装/禁用、权限拒绝、Plan 模式拦截、跨项目身份不匹配拒绝与并发场景。
5. **脱敏诊断**：状态和日志输出只包含阶段名、版本及脱敏错误类型，不得打印 Authorization 头、Secret 或用户代码原文。

所有修改均需遵循 [贡献指南](../CONTRIBUTING.md) 完成全部检查后方可提交。
