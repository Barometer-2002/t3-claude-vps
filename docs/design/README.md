# 架构设计与对照文档体系（L0 · 总览入口）

本文档体系采用**渐进式分层结构（L0 → L3）**，完整阐述 `t3-claude-vps` v2 的分布式 Harness 架构、官方原生运行与本方案的全程数据流对照、全量功能板块效果判断，以及后续演进专属前端与专属 CLI 的扩展底座。

---

## 一句话看懂核心设计

**账号登录态与唯一官方 Claude Code 思考决策层物理锁死在 Linux VPS；代码读写、高标准本地工具、本机配置/Hooks/MCP 与客户端高仿真交互界面全部留在 Windows 本机。**

整套系统严守**两个清晰分离的层面**与**一条协议无关的可靠双向通道**：

```mermaid
flowchart TB
    subgraph L1["层面一：高仿真本地镜像前端层（Windows · 对外 100% 贴合宿主协议）"]
        T3["T3 Code 原生驱动<br/>(claudeAgent / stream-json)"]
        ACP["通用 ACP v1 客户端<br/>(Zed / JetBrains / 其他外壳)"]
        FUT["未来可扩展：<br/>专属前端 UI / 专属本地 CLI"]
        ADAPT["T3 适配器 src/t3/adapter.mjs<br/>· stream-json 双向控制<br/>· 原生工具卡片与 Diff 还原<br/>· 5h/7d 额度环与实时插话"]
        ACPW["ACP 包装器 acp/<br/>· 能力裁剪 + 卡片美化<br/>· 增量会话镜像 session-mirror"]
        T3 <--> ADAPT
        ACP <--> ACPW <--> ADAPT
        FUT -.->|"直接复用下层 Core & Wire"| CORE
    end

    subgraph L2["层面二：高标准 Windows 本地执行 Harness（Windows · 独立于任何外壳）"]
        CORE["本地执行内核 src/core/<br/>· workspace.mjs (rg 搜索/glob · 流式读 · batch · edit/write)<br/>· persistent-runner.mjs (持久任务 · 写锁 · reclaim)<br/>· permissions.mjs (本地显式 allow/ask/deny 规则)<br/>· mcp.mjs + mcp-http.mjs (Stdio/HTTP/SSE 路由与裁剪 · 凭据零出境)<br/>· context.mjs + hooks.mjs + transcripts.mjs (规则/Skills/Hooks)"]
    end

    subgraph NET["横切传输底座（Windows ↔ VPS）"]
        MUX["src/core/ssh.mjs + ssh-mux.mjs + socks-connect.mjs<br/>单条常驻 SSH 多路复用 · 多线容灾 · 启动前自动回退 · 建立后绝不重放"]
    end

    subgraph VPS["VPS 思考与决策层（Linux VPS · 固定 IP · 官方登录态）"]
        RELAY["src/remote/relay.mjs + ssh-mux-server.mjs"]
        CLAUDE["官方 Claude Code CLI (v2.1+)<br/>· 禁用 VPS 本地文件/Shell 工具<br/>· 保留原生思考/规划/问答/子代理/联网/ToolSearch<br/>· 所有本机动作经 SDK MCP + Hook 回调流回 Windows"]
        RELAY <--> CLAUDE
    end

    ADAPT <--> CORE
    ADAPT <==> MUX <==> RELAY
```

---

## 为什么必须坚持“两层做透”，而不是“双 Claude 反代”或“SSHFS 挂载”？

| 备选方案 | 为什么不采用 | 本方案的不可替代优势 |
| --- | --- | --- |
| **本机直跑原生 `claude` + 网络代理** | 存在 DNS/IPv6/辅助域名漏流、切网休眠回源、本机系统/时区/代理环境变量暴露风险 | 官方 `claude` 进程与账号物理锁死在纯净固定 IP 的 Linux VPS，Windows 零登录态、零直连模型端点 |
| **本地 `claude` ↔ VPS `claude` 协议转换（CLI-to-API 包装）** | VPS 端被迫清空所有官方工具并挂满影子 MCP、叠加或覆写 System Prompt，载荷形态直接落入消费级订阅反包装风控红区 | VPS 只跑**唯一一个**官方 `claude` 主循环，保留其官方规划/问答/子代理/联网工具，按标准 SDK MCP 与 Hook 协议扩展本地能力 |
| **放行 VPS 原生工具 + 跨公网 SSHFS 挂载本地目录** | `Grep`/`Glob` 跨公网元数据 RTT 灾难、VPS `Bash` 仍是 Linux 无法运行 Windows 工具链、跨系统锁冲突且安全门失效 | Windows 本地直接运行 `ripgrep`、PowerShell 7、Worktree 写锁与危险删除解析，跨机仅传结构化结果 |

---

## 渐进式阅读路径

按需逐层深入，每份文档各司其职：

| 层级 | 文档 | 解决什么问题 |
| --- | --- | --- |
| **L0 总览** | 本文（`docs/design/README.md`） | 架构定位、双层切分原则、为什么选这条路线 |
| **L1 全程数据流** | [全程数据流对照：官方单机 vs v2 桥接](DATAFLOW.md) | 按一次真实对话从敲回车到结束的全程 6 阶段，逐步并排走完官方运行与本方案的数据流、协议帧与源码模块 |
| **L2 功能与效果对照** | [全量功能板块对照与效果差异判断](CAPABILITY-MATRIX.md) | 8 大功能板块逐项对照官方与本方案，明确标注 **反超 / 追平 / 略弱** 及客观工程判断 |
| **L3 扩展与演进** | [基于双层底座构建专属前端与专属 CLI](EXTENDING-FRONTENDS.md) | 如何在不动执行内核的前提下，把这套底座复用到专属前端 UI、专属本地 CLI、WSS 穿透与断线续流 |

> 如需查 v1 → v2 迁移细节，另见 [v1 与 v2 功能对照](../V1-V2-对比.md)；日常安装与排障见 [安装指南](../SETUP.md) 与 [运维与排障](../OPERATIONS.md)。
