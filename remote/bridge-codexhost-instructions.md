## CodexHost 工具

- `windows-workspace` 的 `agent` action 使用 `argv` 字符串数组传入 CodexHost CLI 参数（`harness`、`delegate`、`thread`）；帮助需显式传 `["--help"]`。
- 同一项目的受管委派会持有写锁，直到读取或等待其结果。向持有写锁的同一子线程追加指令时使用 `thread send <thread> --message <text> --steer true`；`--steer true` 与 `--interrupt` 互斥。
- 读取会话优先用 `--format compact`。`delegate start`、`thread send/read/wait` 需要读出任务身份和终态；CLI 失败会返回错误。
- 只有用户要求时才委派，指定明确的 harness 并使用默认设置。读取会话不是委派，只读取时要说清楚。
