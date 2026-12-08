# 附件与媒体读取

文本、多文件批量读、图片、PDF 与二进制十六进制统一通过 `mcp__windows-workspace__read`（底层由本机 `fastctx.exe serve` 执行）直接读取，不再保留独立的 `media` 工具、Python/PyMuPDF 依赖或 VPS `.bridge-media` 暂存缓存。

| 文件类型 | 读取方式与限制 |
| --- | --- |
| **文本 / 代码 / 配置** | 单文件 `file_path` 或批量 `files=[{ path, offset, limit, encoding }]`（1–32 个文件），按行分页。 |
| **图片（PNG / JPG / GIF / WebP / BMP）** | 单文件 `file_path`，原始 MCP `image` 块直接透传，不压平成纯文本。 |
| **PDF** | 单文件 `file_path`，支持 `pages`（如 `"1-5"`、`"3,8"`）与 `pdf_mode`（`"text"` 或 `"image"`，图片模式默认 4 页）。 |
| **二进制 / 原始字节** | 单文件 `file_path` + `view="hex"`。 |

## 帧预算与超限处理

- 完整 JSON-RPC 传输帧上限为 **16 MiB**（含 base64 与外层封装余量）。
- 超限时返回可重试错误，不会断开 `fastctx` 子进程或当前会话：
  - 文本 / 批量读：缩小 `limit` 或拆少 `files[]` 后重试；
  - PDF：缩小 `pages` 页码范围后重试；
  - 单张图片：单图无法分页，需先在 Windows 本机压缩或降采样后再读。
- T3 Code 粘贴或拖入的本地图片/PDF 按其本机绝对路径直接读取，使用当前 Windows 用户权限与本地权限规则。
