# LWT 资源中心（resource-hub）使用指南

> **运行环境 / 入口**：LWT 插件页进入「资源中心」（`subpath_proxy` 托管路由，宿主分配本地回环端口 `127.0.0.1:{port}`，默认推荐端口 `18128`）
> **v0.3.2** 已在 pfd71 热更新并验证。登录 LWT 后进入 [资源中心](/plugins/resource-hub/)，在搜索结果中选择预览、朗读或下载，再到本地库保存 TXT 或经同源宿主会话联动其他插件。

统一聚合公开或已授权的古籍、电子书、诗词及本地授权目录，提供多来源异步检索、限长纯文本预览、后台断点续传下载、纯 Go 编码/简繁/EPUB/PDF 文本层提取、SQLite 持久化与本地成品库管理。

---

## 智能归档（工作区源码，默认关闭）

将已登记的 UTF-8 文本交给指定执行配置处理，生成可检索的 Markdown 摘要、可回查的章节引用和归档清单。普通搜索、刷新和预览不调用模型。原稿与生成物沿用本地库的共享可见范围。请只选允许共享和发送给该模型的材料。

### 准备

此功能需从新源码构建插件。仓库旧二进制和已部署的 0.3.2 实例不包含本次变更。升级前备份状态目录，首次启动将 SQLite 迁移至 v6。每个状态目录仅运行一个实例。

由管理员按[执行器说明](../../plugins/resource-hub/worker/README.md)部署隔离的 AO worker。将以下示例写入插件状态目录的 `agent.json`，替换为宿主已认证的管理员名称，文件只允许服务账号读取。可选的 collectorSocket 仅在按[采集器说明](../../plugins/resource-hub/worker/collector.md)验证代理和出口隔离后配置，否则删除该字段。配置在插件启动时读取。

```json
{
  "admin": "<已授权管理员>",
  "socket": "/run/resource-hub-agent/worker.sock",
  "collectorSocket": "/run/resource-hub-collector/collector.sock"
}
```

宿主代理需要传递可信用户身份和内部密钥。不要在网页或配置文件填写内部密钥。未配置时页面提示不可用。能力列表来自工作进程的审核清单，列表可见只说明配置已加载，模型连通性需单独验证。

### 使用

1. 从「资源中心 → 智能归档 → 管理 Agent 智能源」新增来源。填写 ID、名称，选执行配置、1–8 个审核过的文本 Skill、模板、输出语言和要点数。勾选启用并保存。Skill 按清单顺序加载，模板变量由工作进程渲染一次。
2. 在本地库点击「智能归档」，或在智能归档页多选原稿。若已启用采集器，可先粘贴 B 站、抖音或 YouTube 单条视频地址并点击「获取字幕并登记原稿」。这一步会访问平台，只有勾选授权转写后才允许提取音频转写。已知时长最多 15 分钟，站点限制、字幕缺失和服务超时可能导致失败。采集超时后先查看本地库再决定是否重试。
3. 选择来源，可预约未来 30 天内的一次执行。点击「预览并确认归档」，确认文件、发送字节数、执行配置、Skill 和模板后提交。每份原稿最大 128 KiB，串行处理，最多排队 50 份。预约按确认的时间执行，插件停机期间到期的任务在恢复后继续。停用来源会阻止排队任务执行。
4. 在归档记录中查看原稿、summary.md、chapters.json 和 manifest.json。引用段号按非空行计数。入库失败时重试复用已生成文件，模型执行失败后重试可能再次计费。状态未知时先核对网关和执行器记录，再点「核对后关闭」。取消本地任务不保证远端停止计费。
5. 在本地库按摘要正文检索，需要时显式选择 ReferenceRAG 目标知识库导入。相同原稿、来源修订和执行资产默认复用已有结果。需要新版本时修改并保存来源后重新预览。

### 运行边界

当前由资源 Hub 管理来源、快照、任务和入库，独立工作进程处理模型及可选的视频采集。没有自动安装市场 Skill、周期调度或自动选库。停用前先取消预约并核对在途任务，再移除配置和重启插件。保留数据库及 exports/agent 目录，回退旧版本前先检查迁移兼容性。

---

## 一、资源中心（`resource-hub`，LWT 插件子路径入口）

### 1. 现在有什么用（已落地并通过离线自动化行为测试）
- **SQLite 持久化与旧数据无损迁移**：采用纯 Go 静态驱动 `modernc.org/sqlite`（`CGO_ENABLED=0`、WAL 模式、版本化 SQL 迁移），数据库保存于 `stateDir/db/resource-hub.db`。升级时若检测到旧版 `db/state.json`，会在单事务内无损导入全部设置、任务、文件、收藏、历史与同步元数据，并将原文件保留为 `state.json.migrated.bak`。
- **多来源聚合检索与故障隔离（P0 + 公网适配加固）**：
  - Git 目录树（殆知阁 `daizhige`）：支持按树 SHA 增量更新；当上游 `recursive=1` 返回 `truncated=true` 时自动降级为有界子树分段遍历（默认上限 64 子树 / 深度 4），避免大仓库静默丢书目。
  - JSON 数据集（中华诗词 `chinese-poetry`）：基于 SQLite 独立索引库（`stateDir/indexes/chinese-poetry.poetry.db`，WAL + 8 MiB 页缓存上限），默认首次搜索仅载入首片 `全唐诗/poet.tang.0.json`；支持在「来源管理」显式启用**完整唐宋分片自动发现**（Git Tree + 目录回退，覆盖全唐诗/全宋诗/全宋词）、按频率限制逐片增量索引、遇 `429`/暂停保留已完成分片并增量恢复，以及实时进度查看。
  - Project Gutenberg 沿用来源 ID `gutendex`，通过官方 CSV 书目搜索作者和标题，按需提供 TXT。书目缓存 24 小时，首次检索需下载目录，每次最多展示 50 条。通用 REST JSON 适配器仍可独立配置。
  - 授权本地目录（`local-library`）及免编译扩展协议（P1：`html-css`、`mediawiki`、`opds`）。
- **版本预览、后台续传与纯 Go 中文文本处理（P0 + P1 + P2）**：
  - 限长 16 KiB 纯文本预览自动裁剪被截断的尾部多字节中文字符，避免合法 UTF-8/GBK 中文 TXT 误报编码不确定。
  - 编码检测与转码基于纯 Go `golang.org/x/text`（UTF-8/UTF-16 BOM、GB18030/GBK、Big5），不依赖外部 `iconv` 命令；遇到非法字节拒绝静默丢字并标记需确认。
  - 支持基于 `ETag`/`Last-Modified`、`206 Partial Content`、`Content-Range` 的断点续传、幂等入队、非法状态 `409`、删任务保留成品及重启恢复保暂停。
  - 支持纯 Go OpenCC 简繁转换（`s2t`/`t2s`/`s2tw`/`tw2s`/`s2hk`/`hk2s`）、EPUB/XML/PDF 文本层提取（含 50 MiB 输入与 20 MiB 文本上限及扫描件 `PDF_NO_TEXT_LAYER` 提示）、本地 TXT 章节合并与全文检索。
- **可选远程导出与外部引擎（P2，默认全部关闭，已完成隔离服务闭环验证）**：
  - **WebDAV / S3 远程导出**：默认禁用（未启用返回 `403`）；启用后强制 HTTPS、显式 `allowedHosts` 与公网 IP 绑定，凭据仅支持环境变量引用（`usernameRef`/`passwordRef`/`accessKeyRef`/`secretKeyRef`），不存储明文密钥；设置页与本地库均提供 WebDAV 与 S3 完整配置及一键推送。
  - **可选 aria2 JSON-RPC 2.0**：默认禁用且不自动安装外部进程；支持 `aria2.getVersion` 连通性测试，启用后下载引擎将服务端校验后的 HTTP 计划委派至 `aria2.addUri` 并轮询 `aria2.tellStatus`（取消/暂停调用 `aria2.forceRemove`），完成后统一经过 SHA-256 校验、原子发布与 UTF-8 导出。
- **P3 真实契约联动与安全进程外适配器（用户显式操作、默认不外发）**：
  - **四插件同源宿主会话联动**：
    - **ReferenceRAG 直接导入**：本地库点击「导入 ReferenceRAG」，经同源 `/plugins/reference-rag/health` 与 `/api/knowledge-bases` 选择启用的普通知识库，确认后以 JSON 字段 Title、Content、SourceKey 将 UTF-8 正文提交至 `/api/knowledge-bases/{kbId}/documents`（同时保留本地 JSONL 分块导出）。
    - **local-tts 在线朗读**：本地库（经 `/api/v1/files/{id}/excerpt` 提取受限片段）与预览弹窗点击「朗读 (TTS)」，调用 `/plugins/local-tts/api/voices` 与 `POST /api/synthesize` 并内嵌 `<audio>` 播放 `/plugins/local-tts/api/audio/{audioId}`。
    - **disk-explorer 浏览定位**：本地库点击「磁盘定位」，经 `/api/v1/files/{id}/location` 获取容器内目录，调用 `POST /plugins/disk-explorer/api/scans` 并打开 `/plugins/disk-explorer/?path=...&target=container&auto=1`。
    - **notify-center 显式通知**：默认绝不自动外发；仅在用户显式点击文件或任务的「发送通知」时调用 `POST /plugins/notify-center/api/v1/notify` 并反馈投递结果或 `401`/`503` 错误。
  - **安全进程外资源适配器（`out-of-process`）**：仅支持本地管理员在 `stateDir/adapters/allowlist.json` 预配置固定绝对路径可执行文件；网页端仅可引用 `options.adapterId`，严禁指定命令/参数/任意路径；无 Shell 直接执行，强制限时（≤30s）、限输出（≤4 MiB），且 `Resolve` 严禁返回 `local-file` 并对 `http` 计划强制复核网络下载策略。源码样例见 `plugins/resource-hub/examples/sample-oop-adapter/`。
  - **标准 MCP 只读工具接口**（`POST /api/v1/integrations/mcp`，默认关闭）：提供 `initialize`、`tools/list`、`tools/call`（仅限只读 `resource_search`、`resource_preview`、`library_list`、`library_search`），拒绝任何未授权写入工具。
  - `GET /api/v1/integrations/capabilities` 如实声明全部联动入口与本地管理员白名单适配器 ID（不暴露宿主机文件路径）。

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
- **已验证项（离线样本、隔离测试服务与自动化行为测试）**：
  - `CGO_ENABLED=0 go test -v ./...`：SQLite 持久化与旧 `state.json` 无损迁移、Git 目录树 `truncated=true` 子树补全、中华诗词默认首片搜索与唐宋全量分片自动发现/429 限流暂停/增量恢复、安全进程外适配器白名单/禁网页命令/限时/限输出/禁 `local-file`/域名拦截及样例单测、隔离 WebDAV/S3/aria2 全链路下载发布闭环、文件定位 `/location` 与朗读片段 `/excerpt`、OpenCC/PDF/EPUB/MCP 只读与 P0/P1 安全回归。
  - `node --test ui/ui.test.mjs`：过期搜索结果不覆盖新结果、桌面/移动共享状态、批量入队跳过 `unknown`、子路径相对 API 与 `401` 提示，以及 ReferenceRAG、local-tts、disk-explorer、notify-center 四插件同源契约调用与 `503`/`401` 错误反馈。
## pfd71 验收记录（2026-12-31）

- 资源中心 v0.3.2 和 local-tts v0.1.0 均经宿主会话访问。语音插件的裸端口直连健康检查要求鉴权，未认证返回 401。通过 LWT 登录后检查 `/plugins/local-tts/health`。
- 中华诗词已完成 335/335 个分片，共 332905 条。重启后复查数量一致。查询李白、蘇軾及明月幾時有均返回结果，关键词匹配标题、作者和正文。
- 如单片连接不稳定，可将官方仓库 master 的 ZIP 存为 `stateDir/indexes/chinese-poetry.zip`。索引器从 GitHub 获取清单，逐片核对 Git blob ID，匹配后直接读取，缺失或版本不符时按来源配置下载。归档无需展开。首次发现及后续更新清单需要联网。
- 朗读使用插件私有目录下的 Piper 1.9.3、中文超文音色 `zh_CN-chaowen-medium` 和 g2pW。运行时位于 local-tts 的 `stateDir/piper-1.9.3`，音色与 MODEL_CARD 位于 `stateDir/models`。迁移节点需同时迁移这两个目录并确认插件专属 PATH、Linux x86_64 和 Python 3.12 环境。在线与自动降级开关均关闭。浏览器实测朗读短句，音频 HTTP 206，约 2.98 秒。
- Chromium 验证 1366 与 375 像素窗口。磁盘定位返回 202 并打开目录。ReferenceRAG 健康与知识库目录为真实请求，读取 3 个知识库。文档提交和通知发送在浏览器拦截验证，未在目标库写入文档或给收件人发送消息。
- WebDAV、S3、aria2 使用隔离测试服务验证，未配置真实外部账号。进程外适配器示例见 [示例说明](../../plugins/resource-hub/examples/sample-oop-adapter/README.md)。仅登记管理员审核过的程序，命令白名单无法隔离程序自身的系统权限。
