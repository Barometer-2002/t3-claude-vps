# 附件与本机媒体处理

如需让远端 Claude 读取本地文件，优先将文件放在当前 Windows 项目目录内并在消息里提供相对路径。桥接层会根据文件类型、宿主来源与权限规则安全传递内容。

## v2 当前读取方式

Windows 工作区的文本通过工作区 Read 返回命中的行。新版 Windows 启动器和 VPS 中继会协商直接媒体支持，模型只看到一个工作区文本读工具。

图片使用工作区媒体工具，Windows 端按需压缩后直接返回 MCP 图片。PDF 在 Windows 使用 Python 和 PyMuPDF 抽取所选页的文本，并生成 JPEG 页面预览。每次最多返回五页，可用 pages 参数指定后续页码，例如 6-10。单次媒体图片总量上限为 5 MiB。VPS 无需暂存原文件。

旧启动器或旧中继继续使用下列暂存路径。

---

## 各文件类型处理方式

| 文件类型 | 桥接与远端行为 |
| --- | --- |
| **文本、代码与配置** | 直接走 `windows-workspace read`，由 Windows 核对权限并返回指定行范围内容。 |
| **图片与 PDF 文档** | 通过 `windows-workspace media` 导出至 VPS 会话隔离缓存 `.bridge-media/<session>/<sha256>.<ext>`（单文件传输上限 **5 MiB**），远端 Claude 以原生 `Read` 查看。超过 5 MiB 的图片会在 Windows 端自动降采样压缩为 JPEG 临时副本后传输（原文件不变）；大 PDF 支持通过 `pages`（如 `"1-5"`）分页导出，未指定页码且本机装有 `qpdf` 或 Python `pypdf`/`pymupdf` 时会自动截取首页区间（设 `CLAUDE_VPS_MEDIA_AUTO_COMPRESS=0` 可关闭自动预处理）。 |
| **视频文件** | 不回传原始视频流，仅向远端返回 Windows 路径与体积，如需抽帧或转码可由 Claude 通过本机命令按权限执行。 |
| **CodexHost 内联图片** | CodexHost 本机入口上限为 32 MiB，但经 SSH 同步至 VPS 缓存仍受 **5 MiB** 限制。 |

---

## T3 Code 与 ACP 路径授权与卡片映射

- **路径白名单**：T3 Code 拖入或粘贴的图片/文件通常保存在用户附件目录。Shim 默认授权 T3 标准附件目录（可通过 `CLAUDE_VPS_ATTACHMENT_DIRS` 追加分号分隔的额外目录）；若系统临时附件已清理或超出 5 MiB，建议将副本保存进当前项目后以普通路径读取。
- **卡片与审批路径还原**：Shim 会按项目缓存 `.bridge-media/...` 到 Windows 原始路径的映射（跨 `--resume` 依然保留）；无论是卡片呈现还是触发权限弹窗，都能展示原始 Windows 文件路径与预览，批准后再由 Shim 把 `updatedInput` 换回远端缓存路径。

---

## 完整性校验与故障排查

每次向远端导出 `.bridge-media` 缓存前，Windows 都会校验工作区权限与源文件 SHA-256 哈希，VPS 端同步核对写入完整性；同会话内原生 `Read` 查看已缓存文件时校验会话隔离目录、文件类型与存在性（跨会话继承附件额外核验 SHA-256）。若图片或 PDF 无法正常预览，重点检查：
1. 单文件是否超过 **5 MiB**；
2. Windows 原文件是否仍存在且未被锁定/移动；
3. 宿主传出的路径是否在允许授权目录范围内，或客户端自身渲染器是否支持该 MIME 类型。
