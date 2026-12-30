# LWT 资源中心（resource-hub）使用指南

> **运行环境 / 入口**：LWT 插件页进入「资源中心」（`subpath_proxy` 托管路由，宿主分配本地回环端口 `127.0.0.1:{port}`，默认推荐端口 `18128`）
> **v0.2.2** 已在 pfd71 热更新。登录 LWT 后进入 [资源中心](/plugins/resource-hub/)，在搜索结果中选择预览或下载，再到本地库保存 TXT。

统一聚合公开或已授权的古籍、电子书、诗词及本地授权目录，提供多来源异步检索、限长纯文本预览、后台断点续传下载、纯 Go 编码/简繁/EPUB/PDF 文本层提取、SQLite 持久化与本地成品库管理。

---

## 一、资源中心（`resource-hub`，LWT 插件子路径入口）

### 1. 现在有什么用（已落地并通过离线自动化行为测试）
- **SQLite 持久化与旧数据无损迁移**：采用纯 Go 静态驱动 `modernc.org/sqlite`（`CGO_ENABLED=0`、WAL 模式、版本化 SQL 迁移），数据库保存于 `stateDir/db/resource-hub.db`。升级时若检测到旧版 `db/state.json`，会在单事务内无损导入全部设置、任务、文件、收藏、历史与同步元数据，并将原文件保留为 `state.json.migrated.bak`。
- **多来源聚合检索与故障隔离（P0 + 公网适配加固）**：
  - Git 目录树（殆知阁 `daizhige`）：支持按树 SHA 增量更新；当上游 `recursive=1` 返回 `truncated=true` 时自动降级为有界子树分段遍历（默认上限 64 子树 / 深度 4），避免大仓库静默丢书目。
  - JSON 数据集（中华诗词 `chinese-poetry`）：支持单路径与多分片（`options.paths`，上限 16 分片），兼容真实上游 `title`/`rhythmic`（宋词）、`paragraphs`/`content`（诗经）、`chapter`/`section` 字段，严格保留诗句换行与中文路径编码。 内置配置默认仅载入全唐诗 poet.tang.0.json 分片。
  - Project Gutenberg 沿用来源 ID `gutendex`，通过官方 CSV 书目搜索作者和标题，按需提供 TXT。书目缓存 24 小时，首次检索需下载目录，每次最多展示 50 条。通用 REST JSON 适配器仍可独立配置。
  - 授权本地目录（`local-library`）及免编译扩展协议（P1：`html-css`、`mediawiki`、`opds`）。
- **版本预览、后台续传与纯 Go 中文文本处理（P0 + P1 + P2）**：
  - 限长 16 KiB 纯文本预览自动裁剪被截断的尾部多字节中文字符，避免合法 UTF-8/GBK 中文 TXT 误报编码不确定。
  - 编码检测与转码基于纯 Go `golang.org/x/text`（UTF-8/UTF-16 BOM、GB18030/GBK、Big5），不依赖外部 `iconv` 命令；遇到非法字节拒绝静默丢字并标记需确认。
  - 支持基于 `ETag`/`Last-Modified`、`206 Partial Content`、`Content-Range` 的断点续传、幂等入队、非法状态 `409`、删任务保留成品及重启恢复保暂停。
  - 支持纯 Go OpenCC 简繁转换（`s2t`/`t2s`/`s2tw`/`tw2s`/`s2hk`/`hk2s`）、EPUB/XML/PDF 文本层提取（含 50 MiB 输入与 20 MiB 文本上限及扫描件 `PDF_NO_TEXT_LAYER` 提示）、本地 TXT 章节合并与全文检索。
- **可选远程导出与外部引擎（P2，默认全部关闭）**：
  - **WebDAV / S3 远程导出**：默认禁用（未启用返回 `403`）；启用后强制 HTTPS、显式 `allowedHosts` 与公网 IP 绑定，凭据仅支持环境变量引用（`usernameRef`/`passwordRef`/`accessKeyRef`/`secretKeyRef`），不存储明文密钥。
  - **可选 aria2 JSON-RPC 2.0**：默认禁用且不自动安装外部进程；支持 `aria2.getVersion` 连通性测试与服务端校验后的 HTTP 计划委派，访问本机回环需显式勾选 `allowLoopback`。
- **P3 可选联动（无宿主契约时不伪造，未授权外部写入永久关闭）**：
  - **标准 MCP 只读工具接口**（`POST /api/v1/integrations/mcp`，默认关闭）：提供 `initialize`、`tools/list`、`tools/call`（仅限只读 `resource_search`、`resource_preview`、`library_list`、`library_search`），拒绝任何未授权写入工具。
  - **本地安全结构化导出**（`POST /api/v1/integrations/export`）：输出 ReferenceRAG 分块 JSONL（`rag-jsonl`）、TTS 朗读分段（`tts-segments`）与相对路径目录清单（`catalog-manifest`），仅写入 `stateDir/exports/`。
  - `GET /api/v1/integrations/capabilities` 如实声明本地能力与宿主契约缺失项（宿主通知、宿主机磁盘写入、进程外适配器均保持关闭）。

### 2. 怎么使用（4 步上手）
1. **打开入口**：登录 LWT 管理台，进入「插件中心」启动并打开「资源中心」（仅限 LWT 管理员会话访问）。
2. **检索与预览**：在「搜索」页筛选类型、格式与语言，输入书名/作者/诗句点击「搜索」；可按条目切换多格式，点击「预览」核对编码与许可。
3. **入队与本地库处理**：可选导出简繁转换后单项或批量入队（权限不明 `unknown` 条目自动跳过并仅提供出处链接）；在「本地库」可执行保存下载、简繁转换导出、章节合并、全文检索及 RAG/TTS 安全导出。
4. **来源与高级设置**：在「来源管理」可执行健康检查、索引同步、启用/禁用、编辑与删除自定义来源及脱敏导入导出；在「设置」中按需显式开启 WebDAV/S3、aria2 或只读 MCP 接口。

---

## 二、安全边界、实测范围与真实缺口

- 单实例共享库复用宿主会话。匿名访问返回 401。上线前应核实目标用户组的可见性，避免在共享库保存敏感文档。
- **网络与路径防护**：出站请求默认仅允许 HTTPS（443）与显式 `allowedHosts`，拨号时解析并绑定公网 IP，每跳重定向复核，拒绝回环/私网/链路本地/云元数据地址；客户端不可提交任意下载 URL；本地读写严格拦截路径穿越与符号链接逃逸。
- **停用与回退方式**：停用 `resource-hub` 仅停止进程，**不会删除 `stateDir` 下的 SQLite 数据库、备份 `state.json.migrated.bak`、原始下载与导出成品**；如需回退，恢复上一版本二进制即可（若回退至 `v0.1.0` JSON 存储，可从 `db/state.json.migrated.bak` 恢复旧快照）。
- **已验证项（离线样本与自动化测试）**：
  - `CGO_ENABLED=0 go test -v ./...`：SQLite 持久化与旧 `state.json` 无损迁移、Git 目录树 `truncated=true` 子树补全、中华诗词多分片与 `rhythmic`/`content` 字段解析、纯 Go GB18030/GBK/Big5 与 16 KiB 截断中文 UTF-8 预览、OpenCC 简繁转换、PDF 文本层提取与空文本层拦截、WebDAV/S3 默认禁用与开启后签名上传、aria2 默认禁用与 JSON-RPC 检测、MCP 只读工具与写操作拒绝、RAG/TTS/清单安全导出，以及全部 P0/P1 安全与续传回归。
  - `node --test ui/ui.test.mjs`：过期搜索结果不覆盖新结果、桌面/移动共享勾选与格式选择、批量入队跳过 `unknown` 权限条目、子路径相对 API 路径与 `401` 会话失效提示。
- **pfd71 验收记录（2026-12-30）**
  - 通过宿主反代查询殆知阁“黄帝内经”、中华诗词“春”、Gutenberg “Pride”，三个来源均返回结果和文本预览。
  - Chromium 使用宿主会话在 1366 和 375 像素宽度下验证搜索、预览及设置页。下载《重广补注黄帝内经素问》UTF-8 文件共 336610 字节，SHA-256 与库记录一致，插件重启后原件及导出件可读。
  - WebDAV、S3、aria2 未连接真实账号。ReferenceRAG、TTS 及清单仅提供本地导出，MCP 仅支持只读操作。尚未实现直接写入知识库、宿主磁盘浏览联动、语音任务、通知推送及进程外扩展。

---

## 一句话总结
**资源中心 (`resource-hub` v0.2.2)** 以纯 Go 静态二进制（SQLite + 原生中文编码/简繁/PDF 文本层处理）与原生 ESM 界面在严格 SSRF 与只读默认边界内完成多来源检索、断点续传与安全导出。
