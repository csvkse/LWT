# `story-studio`（故事工坊）外部小说导入与章节重写可行性调研与架构实施文档

> **文档状态**：可行性调研与架构设计定稿（待评审后进入分阶段实施）
> **日期**：2027-01-01
> **适用插件**：`plugins/story-studio`（AI 故事工坊，Go 1.24 常驻微服务 + 原生 ESM 前端）
> **设计原则**：未发布项目零历史兼容包袱（不引入多套旧字段探测与冗余垫片）；严格遵守 `128Mi` 内存 / `30` PID 插件资源上限；优先复用仓库既有能力（`CommitReviewed` 事务日志、Prefix Cache 动态尾管线、ReferenceRAG 联动、`resource-hub` 纯 Go 编码解码实践）；严格区分**源码/实测已证实事实（Observed）**与**待核实项（Unverified）**。

---

## 1. 执行摘要与直接结论

### 1.1 对用户核心问题的明确回答

> **结论概览**：无论是当前本地仓库最新 `HEAD`（`15e8465d`），还是 `pfd71` 节点线上运行的 `story-studio` 实例，**均不支持“外部小说导入”，且仅支持极有限的“选区局部改写”，尚不支持真正的“整章/多章定向重写”。**

| 能力维度 | 当前支持状态 | 源码与运行态实证（Observed） | 与用户期望的真实差距 |
| :--- | :--- | :--- | :--- |
| **① 导入小说** | **不支持** | 1. `internal/service/novel.go:325` 与 `bridge.go:182-326` 的 `import_excerpt` **仅支持从站内 RP 会话提取选定回合**改编至 `bible`/`outline`/`chapter`。<br>2. `internal/store/markdown.go` 与 `docs/2026-12-31-story-studio-folder-sync.md` 的文件夹同步仅针对已建作品的内部结构（`private/chapters/<chId>.md` + `.story-studio/chapters/<chId>.json`），不认领外部小说原稿。<br>3. `internal/server/server.go:121-139` 无任何小说上传、分章、导入路由；`ui/app.js:917-965` 与 `ui/workbench.js:294-350` 无任何“导入小说”入口。 | 缺少外部文件（TXT/MD/EPUB/DOCX/ZIP）与长文本粘贴导入、自动编码识别（GBK/GB18030/UTF-16/UTF-8）、智能分卷/分章与异常章人工修正预览、大文件流式防 OOM 落盘，以及可选 AI 逆向提取摘要/大纲/设定 Bible。 |
| **② 重写章节** | **仅支持选区局部改写（不支持整章/多章重写）** | 1. `internal/service/novel.go:416-438` 的 `rewrite` 强制调用 `textRange()` 校验 UTF-16 精确选区（`start/end/original`），仅注入前后各 500 字上下文、最大生成预算 2000 字，无整章入口。<br>2. `generate`（`novel.go:400-419`）仅按细纲从零覆盖生成，**不传入原章正文**，会丢失原有剧情与细节。<br>3. `chat`（`novel.go:469-564`）与统一 AI 助手（`assistant.go:216`）受限于 120KB 全书 JSON 上限、单轮非流式 JSON 封装、强制唯一子串匹配（`novel.go:228`）以及提示词明令“避免重写整章”。 | 缺少单章整章定向重写（带原稿+保留约束+前后章衔接锚点）、重写风格/维度预设、多候选并排段落 Diff 对比、多章串行批量重写队列（带上下文滑动窗口与新摘要接力）、Job 断点续跑与并发写锁治理。 |

### 1.2 可行性结论与推荐方案

**总体可行性：高度可行。** 推荐采用 **“纯 Go 流式解析 + 磁盘 Staging + 异步任务状态机（FSM）+ 复用 `CommitReviewed` 原子事务与 Prefix Cache 管线”** 的低侵入演进架构，零宿主 C# 代码修改，零重量级外部运行时依赖（仅引入仓库 `plugins/resource-hub` 已验证的 `golang.org/x/text` 用于 GBK/GB18030/Big5 严格解码，EPUB/DOCX/ZIP 全部基于 Go 标准库 `archive/zip` + `encoding/xml`）。

| 阶段 | 核心交付 | 预估工作量 | 价值与风险收益 |
| :--- | :--- | :--- | :--- |
| **Phase 1（导入 MVP）** | TXT/MD/EPUB/DOCX/ZIP 流式上传与编码探测 + 策略分章引擎 + 磁盘 Staging 预览/手动合拆 + 原子批量入库 + 前端导入向导 | 3 ~ 4 人天 | 立即打通外部小说迁入闭环，支持百万字级长篇在 `128Mi` 内稳定导入 |
| **Phase 2（单章/选区重写升级）** | 单章整章重写（`chapter_rewrite`）+ 选区精修增强（维度预设/前后文衔接锚点）+ 分段行级 Diff 审阅 + 撤销融合 | 2 ~ 3 人天 | 直接补齐单章高保真重写痛点，100% 复用 `CommitReviewed` 安全网 |
| **Phase 3（多章批量重写与任务队列）** | `RewriteJob` 持久化状态机 + 按作品互斥租约 + Prefix Cache 静态前缀批处理 + 逐章审阅/全批候审双模式 + 断点续跑与并发冲突三方比对 | 3 ~ 4 人天 | 解决长篇“改人设/改视角/修节奏”跨章连贯重写难题 |
| **Phase 4（AI 逆向解析与 RAG 闭环）** | 导入后可选异步 AI 逆向流水线（批量章节摘要 → Map-Reduce 反推大纲/Bible/人物）+ 联动 `memory/` 与 ReferenceRAG 对账索引 | 2 ~ 3 人天 | 实现“导入老书 → 还原设定集 → 语义记忆召回 → 连贯重写/续写”完整闭环 |

---

## 2. 现状精准核查与 pfd71 版本对齐报告

### 2.1 本地仓库 `plugins/story-studio/` 源码核查（Observed）

| 模块 / 文件位置 | 现状事实（Observed） | 对本次方案的直接约束与可复用资产 |
| :--- | :--- | :--- |
| `plugins/story-studio/plugin.json:1-156` | 版本 `0.1.0`，Go 原生常驻进程（`CGO_ENABLED=0`），`subpath_proxy`（`unbuffered` 支持 SSE），鉴权 `platform_session`；**资源硬上限：`memory: 128Mi`、`cpu: 500m`、`pids: 30`**。 | **关键约束**：绝不可将几十 MB 小说原文或全书候选 Proposal 常驻内存；必须采用流式解析 + 磁盘 Staging + 有界并发（goroutine 池 ≤ 2）。 |
| `plugins/story-studio/go.mod:1-3` | `go 1.24`，**零外部依赖**（纯 Go 标准库）。 | 可继续保持极轻量二进制；仅按需引入 `golang.org/x/text`（同仓 `plugins/resource-hub/go.mod` 已使用 `v0.24.0`），避免 CGO 或外部二进制依赖。 |
| `internal/server/server.go:19, 121-139` | `decodeJSON` 默认 `maxBodyBytes = 2 MiB`；小说路由覆盖 CRUD、`preview`/`apply`/`draft`/`history`/`export`/`memory`/`chapters/{chId}`；另在 `assistant.go:154-213` 已有 `handleUploadAssistantFile` multipart 上传范式（`http.MaxBytesReader`）。 | 小说导入上传端点需使用独立流式 `multipart/form-data`（上限可配，默认 30 MiB），不能走 2 MiB 的 `decodeJSON`。 |
| `internal/server/novel.go:16-119` | `s.reviews` 为纯内存 `map[string]candidate`（最多 64 条，15 分钟 TTL）；`previewNovel` 返回 `{token, proposal}`，`applyNovel` 消费 token 并调用 `Store.CommitReviewed`。 | 适合单章或少量修改审阅；**不适合存放数百章导入数据或跨小时的批量重写任务**，后两者必须持久化到磁盘作业目录。 |
| `internal/service/novel.go:19-46, 311-565` | `Preview()` 支持 15 个 `r.Kind`：`cast`/`world`/`import_excerpt`/`delete_chapter`/`reorder_chapters`/`undo`/`restore`/`outline`/`split`/`ask`/`chat`/`generate`/`continue`/`rewrite`/`summary`。`splitPlan` 限制每批 ≤ 20 章；`editPlan` 限制 ≤ 60 编辑 / ≤ 20 章；`converse` 限制整书 JSON ≤ 120,000 字节。 | 现有审阅流极其严谨，可让单章整章重写直接接入 `Preview` 体系，而大体积导入与多章异步重写则需独立 Job Service 并最终复用 `CommitReviewed`。 |
| `internal/context/pipeline.go:286-378` & `prefix_cache_opt.go:32-112` | `AssembleNovelChapter` 将世界观/角色/总纲/前情摘要放于 `system`，章节任务放于 `user`；`DynamicTailPayload` + `InjectRAGMemoriesIntoMessages` 将动态 Lorebook 与 RAG 记忆追加到 `user` 尾部，保护 LLM Prompt Prefix Cache。 | 多章批量重写天然契合此模式：将全书固定设定与批量重写总规范固化在 `system` 前缀，单章原稿/衔接上下文/RAG 放于 `user` 尾部，最大化跨章 Prefix Cache 命中率。 |
| `internal/store/commit.go:108-323`、`markdown.go:1-182`、`project_files.go:1-128` | 原生一章一 Markdown 存储：`private/` 与 `memory/` 双区 + `.story-studio/chapters/<chId>.json` 侧文件；`CommitReviewed` 持 `s.mu` 锁校验 `Project.Revision`、`DocumentsHash`、`Chapter.Revision`、`BodyHash`，写 `pending.json` 崩溃恢复日志并滚动保留最近 30 份 `undo-*.json`。 | **三大注意**：① 章节 Markdown 强制首行 `# 标题\n\n正文` 且 UTF-8/LF；② `GetNovel()`（`store.go:536`）当前一次性读全书所有章正文，千章小说会放大内存；③ 30 步撤销上限要求批量导入/批量重写**必须合并为单次事务提交**。 |
| `internal/store/memory.go:1-110` & `ui/memory.js:1-82` | `memory/` 仅包含作者显式勾选纳入记忆的文件，经 `MemorySnapshot` 计算校验令牌后由前端调用 ReferenceRAG Folder 连接器对账，自动排除当前章 `chapters/<chId>.md`。 | 导入新书章节默认落入 `private/`，绝不未经确认自动暴露给 RR；已纳入记忆的章节在重写应用后需触发 `memory.schedule(projectId)` 增量对账。 |
| `ui/novel.js:1-75` & `ui/workbench.js:1-655` | `drafts()` 实现 800ms 防抖串行自动保存；`refreshExternal()` 每 15s + `focus` 轮询单章 `revision`/`body_hash`；`comparison()` 为单区间首尾公共前后缀裁剪；`workbench.js` 提供“✍️ 正文 / 📝 细纲与摘要 / ⚙️ 作品设定”三段聚焦界面。 | ① 启动导入/重写前必须调用 `flush()` 落盘草稿；② `comparison()` 仅能显示单块 Diff，整章重写需升级为行/段落级 Diff 视图；③ 作业审阅期需避免与 `refreshExternal()` 产生提示抖动。 |

### 2.2 pfd71 运行状态与版本对齐核查（Observed vs Unverified）

在严格遵守**只读、零修改、不读取/打印任何凭据**原则下，对 `pfd71` 与本地运行环境执行了非侵入探测：

| 核查项 | 探测方式 | 实测结果（Observed / Unverified） | 结论与对齐判断 |
| :--- | :--- | :--- | :--- |
| **pfd71 宿主可达性** | `GET http://192.0.2.71:5272/health` | **Observed (HTTP 200)**：`{"status":"healthy","version":"1.0.0","framework":"10.0.16","os":"Linux","architecture":"X64","uptimeSeconds":1333670,"database":true}` | pfd71 宿主机容器在线运行正常（连续运行约 15.4 天）。 |
| **pfd71 插件 Ingress 路由** | `GET http://192.0.2.71:5272/plugins/story-studio/health` | **Observed (HTTP 401/403 鉴权响应)**：`{"message":"微服务 Ingress 访问拒绝: 需要平台管理员登录会话"}` | `story-studio` 插件在 pfd71 上已注册且 `platform_session` 守卫生效。 |
| **pfd71 远端构建通道** | `node scripts/build-remote-first.mjs --check-only` | **Observed**：`pfd71` 宿主机直连超时，`pfd71-container` (priority=18) 健康可用。 | 后续代码实施后可通过受控远端构建 + 插件热更对齐 pfd71。 |
| **本机同容器运行态对比** | 对比工作区 `plugins/story-studio/story-studio` 与运行态 `/app/data/plugins/story-studio/story-studio` + `GET http://127.0.0.1:18125/api/rag/status` | **Observed**：工作区二进制 SHA256 `62c32107...`（`Jan 1 03:42`，对应 commit `15e8465d`）；运行态二进制 SHA256 `2fbc7428...`（`Dec 31 13:18`，无 `internal/rag` 与 `internal/store/markdown.go`），`GET /api/rag/status` 返回 `404`。 | 当前容器内运行态尚滞后于最新 commit `15e8465d`（Markdown 工作区与 RAG 联动尚未热更上线）。 |
| **pfd71 插件精确 Commit / SHA256** | — | **Unverified（受只读与无凭据红线限制）**：未登录 pfd71 获取管理员会话 Cookie，也未 SSH 修改/读取 pfd71 容器内二进制。 | **无论 pfd71 运行于 `15e8465d` 还是更早版本，均不含外部小说导入与整章/多章重写能力**（因仓库最新 `HEAD` 自身尚未实现）。 |

**运维/开发者只读核验 pfd71 精确版本对齐的方法**（需授权环境下执行）：
1. **接口特征探测**（在已登录 pfd71 的浏览器 DevTools 或带会话 Cookie 调用）：请求 `GET /plugins/story-studio/api/rag/status` —— 返回 JSON 状态对象表示已升级至 `15e8465d`（含 Markdown 工作区与 RAG）；返回 `404` 表示停留在 `15e8465d` 之前。
2. **二进制指纹比对**（经授权节点只读命令）：对比工作区 `sha256sum plugins/story-studio/story-studio` 与 pfd71 容器内 `/app/data/plugins/story-studio/story-studio` 的 SHA256。

---

## 3. 候选方案比较与本地技术复用调研

### 3.1 外部小说格式解析技术选型

| 候选路线 | 覆盖格式与编码 | 依赖体积与内存表现 | 维护成本与风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A（推荐）：纯 Go stdlib + `golang.org/x/text`** | TXT/MD（BOM/UTF-8/UTF-16/GB18030/GBK/Big5）、EPUB（`archive/zip` + OPF/NCX/XHTML `encoding/xml`）、DOCX（`archive/zip` + `word/document.xml`）、ZIP 批量文本 | 二进制增量 `< 1.5 MiB`，零 CGO，流式处理峰值堆内存 `< 25 MiB`（安全落入 `128Mi` 限制） | 极低；同仓 `plugins/resource-hub/internal/processor/{encoding,epub}.go` 已验证纯 Go 解码与 Zip Bomb 防护 | **强烈推荐** |
| **方案 B：调用宿主或外部 Python / Pandoc / Calibre CLI** | 格式覆盖最全（含 MOBI/AZW3/PDF） | 需容器额外打包运行时，违背 `story-studio` 独立 Go 单二进制设计与 `pids: 30` / `128Mi` 限制 | 高；部署镜像膨胀、跨进程僵尸风险、容器差异大 | 否决（MOBI/PDF 交由 `resource-hub` 转 UTF-8 TXT 后导入） |
| **方案 C：引入多个第三方 Go 解析库（如 `unioffice`、`go-epub`、`chardet`）** | 覆盖广 | 部分库为闭源商业协议（如 `unioffice`）或全量加载 DOM 易 OOM | 中高；依赖树膨胀、许可证风险 | 否决 |

**本地资产复用与关键升级点（对比 `plugins/resource-hub/internal/processor`）**：
1. **复用并流式化编码探测**（源自 `resource-hub/internal/processor/encoding.go:25-238`）：
   - 沿用“BOM → 显式指定 → `utf8.Valid` → 严格 GB18030/GBK（`looksLikeGBK` + 拒绝 `utf8.RuneError`）→ Big5 → 不确定则 `NeedsConfirm` 拒绝静默乱码”的安全策略。
   - **关键升级**：`resource-hub` 将整文件读入内存；`story-studio` 改为**仅采样前 64 KiB（经 `TrimTruncatedTrailingBytes` 裁切截断尾字节）做编码探测**，随后通过 `transform.NewReader(file, enc.NewDecoder())` + `bufio.Scanner` 流式逐行读取，内存占用从 $O(N)$ 降至 $O(1)$。
2. **升级 EPUB 解析顺序**（改进 `resource-hub/internal/processor/epub.go:25-39`）：
   - `resource-hub` 按文件名排序 `.xhtml`，会导致 `ch1.xhtml, ch10.xhtml, ch2.xhtml` 乱序。
   - `story-studio` 必须解析 `META-INF/container.xml` → OPF `<metadata>`（自动提取书名/作者/简介）+ `<manifest>` + `<spine>` 线性阅读序，并结合 NCX（EPUB2）或 `nav.xhtml`（EPUB3）映射精准章标题，无目录时再退化为正文 `<h1>/<h2>` 或正则分章。

### 3.2 章节重写架构模式选型

| 候选路线 | 机制描述 | 优点 | 缺陷 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 1：扩展 `POST /api/novels/{id}/preview` 同步完成所有重写** | 单章和批量都走一次 HTTP/SSE 请求 | 接口少 | 批量重写 10 章需 5~15 分钟，浏览器断网/切换标签即全丢；无法暂停审阅、单章重试或重启恢复 | 否决（仅适用于**单章**与**选区**即时重写） |
| **方案 2（推荐）：双轨融合（单章走 `Preview` + 批量走持久化 `RewriteJob` FSM）** | ① 选区精修与单章整章重写复用 `Preview` + `CommitReviewed` 毫秒级直达；② 多章批量重写（或超长章分段重写）由持久化 `RewriteJob` 状态机驱动，支持 SSE 订阅、逐章/整批审阅采纳、失败重试与断点续跑 | 简单场景零额外操作步骤；重度长篇场景具备工业级可靠性、高 Prefix Cache 命中率与并发冲突防护 | 需维护一套轻量 Job 持久化目录与单作品互斥锁（~400 行 Go 代码） | **强烈推荐** |

---

## 4. 模块一：外部小说导入架构方案（Novel Import Pipeline）

### 4.1 架构分层与设计模式

采用 **“适配器（FormatParser） + 策略（SplitStrategy） + 管道（ImportPipeline） + 磁盘 Staging + 状态机（ImportJob FSM）”** 的高内聚解耦设计：

```mermaid
flowchart LR
    U["用户上传文件 / 粘贴文本"] --> Up["HTTP Multipart / Text API\n(MaxBytesReader ≤ 30MiB)"]
    Up --> Stg["落盘原始文件\n.imports/&lt;jobId&gt;/source.bin"]
    Stg --> A{"FormatParser 适配器"}
    A -->|.txt / .md| P1["TextParser\n(64KiB 采样探测 + transform 流式解码)"]
    A -->|.epub| P2["EPUBParser\n(container.xml → OPF spine + NCX/NAV)"]
    A -->|.docx| P3["DOCXParser\n(word/document.xml + Heading 样式识别)"]
    A -->|.zip| P4["ZIPParser\n(ZipSlip/Bomb 校验 + 自然排序提取)"]
    P1 & P2 & P3 & P4 --> S{"SplitStrategy 分章策略"}
    S -->|原生结构| S1["NativeStructureStrategy"]
    S -->|正则卷章| S2["RegexChapterStrategy"]
    S -->|无标题兜底| S3["LengthFallbackStrategy"]
    S1 & S2 & S3 --> Diag["异常章诊断\n(过短/过长/跳号/重号/广告检测)"]
    Diag --> Disk["磁盘 Staging 索引\n.imports/&lt;jobId&gt;/manifest.json\n+ chapters/0001.md ..."]
    Disk --> Prev["前端分章预览与人工修正\n(合并/拆分/改名/删广告/换编码重跑)"]
    Prev --> Commit["Store.CommitImportBatch\n(单事务写入 private/ + 幂等键)"]
    Commit --> Opt{"可选 AI 逆向解析 Job"}
    Opt -->|批量摘要| AI1["章摘要 + BeatSheet"]
    AI1 -->|Map-Reduce| AI2["反推总纲 / Bible / 人物"]
    AI2 --> Mem["用户确认纳入 memory/ → RR 对账"]
```

### 4.2 支持格式、安全护栏与编码识别细则

| 格式 | 大小 / 安全护栏 | 结构提取与正文化规范 |
| :--- | :--- | :--- |
| **TXT**（含纯文本粘贴） | 单文件 ≤ 30 MiB；粘贴文本 ≤ 5 MiB；拒绝含 NUL 字节的二进制伪装文件 | 64 KiB 采样探测（BOM → UTF-8 → UTF-16LE/BE → GB18030 → GBK → Big5）；若置信度 `uncertain`，状态机停在 `ENCODING_CONFIRM`，前端展示前 2KB 多编码试译预览供用户手动指定；统一规范化换行为 LF，去除首尾不可见控制字符。 |
| **Markdown (`.md`)** | 单文件 ≤ 30 MiB；若含 YAML Frontmatter 自动解析 `title`/`author`/`tags`/`premise` | 支持按 `# ` / `## ` 标题自动切分，正文内部子标题（`###` 及以下）原样保留；符合 `store/markdown.go` 的 `# 标题\n\n正文` 往返契约。 |
| **EPUB (`.epub`)** | 压缩包 ≤ 30 MiB；**总解压体积 ≤ 50 MiB**；文件条目 ≤ 2000；严禁路径穿越与外部 DTD 实体展开 | 解析 `META-INF/container.xml` → OPF `<metadata>`（书名/简介）+ `<spine>` 顺序读取 XHTML；用 `xml.Decoder`（`Strict=false`）跳过 `<script>/<style>`，将 `<p>/<div/br/li/h1..h6>` 转为段落换行；结合 NCX/NAV 赋予章标题。 |
| **DOCX (`.docx`)** | 压缩包 ≤ 30 MiB；`word/document.xml` 解压 ≤ 50 MiB | 读取 `word/document.xml` 与 `word/styles.xml`：识别 `<w:pStyle>` 为标题样式（`Heading1`/`Heading2`/`标题 1` 等）的段落为高置信度章界；合并 `<w:t>`、`<w:br/>`、`<w:tab/>` 还原纯文本段落。 |
| **ZIP (`.zip`)** | 压缩包 ≤ 30 MiB；总解压 ≤ 50 MiB；单包文本文件 ≤ 2000；拒绝符号链接与 `..` 路径 | 仅扫描包内 `.txt`/`.md`（自动跳过 `__MACOSX/` 与隐藏文件），按自然数排序（`2.txt` 排在 `10.txt` 前）；提供两种策略：①“一文件一章”（文件名去扩展名作章名）；②“合并后按正则分章”。 |

### 4.3 智能分章策略与卷/章层级处理

1. **内置正则策略簇（可切换预设 + 支持用户自定义正则，后端强制 RE2 线性时间引擎，杜绝 ReDoS）**：
   - `zh_standard`（默认中文网文）：
     - 卷标题：`^\s*(?:第[零一二三四五六七八九十百千万〇两0-9]+[卷部篇辑]|卷[零一二三四五六七八九十百千万〇两0-9]+|外传|番外卷)(?:[\s:：—\-·].*)?$`
     - 章标题：`^\s*(?:第[零一二三四五六七八九十百千万〇两0-9]+[章节回集幕话]|[（(]?[0-9]{1,4}[）)][\.、\s]+|(?:楔子|序章|序幕|引言|前言|终章|尾声|番外|后记))(?:[\s:：—\-·].*)?$`
   - `en_chapter`：`^\s*(?:Chapter|Part|Prologue|Epilogue)\s+[0-9IVXLCDM]+(?:[\s:：—\-].*)?$`
   - `markdown_h1_h2`：`^#{1,2}\s+(.+)$`
   - `custom`：用户自定义正则（编译校验 + 限制匹配行长 ≤ 120 字符，防止把长对话误识别为章标题）。
2. **卷/章层级建模（零冗余兼容）**：
   - 在 `model.NovelChapter` 新增可选元数据字段 `Volume string \`json:"volume,omitempty"\``（存放在 `.story-studio/chapters/<chId>.json` 侧文件，**不污染 Markdown 正文文件**，从而不触发无意义的 RR 重索引）。
   - 前端目录树可按 `volume` 自动分组折叠展示；章号 `ChapterNo` 始终保持全书连续正整数 `1..N`，与现有 `CommitReviewed` 唯一章号约束 100% 兼容。
3. **异常章节自动标注与人工修正操作**：
   - 解析阶段对每章自动计算 `word_count` 与诊断标签 `warnings[]`：
     - `too_short`（`< 100` 字，疑似空章、卷扉页或广告声明）
     - `too_long`（`> 15,000` 字，疑似漏分章）
     - `number_gap` / `duplicate_title`（解析章号跳跃或标题重复）
     - `prologue_preamble`（正文开头位于第一章之前的简介/声明文字，自动归为“序言/简介候选”而非丢失）
   - 预览阶段支持非破坏性修正（仅修改 Staging `manifest.json` 的偏移指针/元数据，毫秒级响应）：
     - **合并至上一章**（`merge_prev`）
     - **在指定行/段落拆分**（`split_at`）
     - **剔除章节**（`exclude`，如删除版权页/求月票页）
     - **重命名标题/卷名**（`rename`）
     - **切换编码/分章预设重新解析**（`reparse`）

### 4.4 磁盘 Staging、大文件入库与幂等/去重

1. **磁盘 Staging 目录结构**（完全隔离于 `novels/`，永不被 RR 扫描）：
   ```text
   <stateDir>/.imports/<importId>/
     job.json            ImportJob 状态、选项、编码结果、幂等哈希、过期时间 (TTL 2h)
     source.bin          上传原始文件（Commit 成功或过期后立即清理）
     chapters/
       000001.md         解析落盘的 UTF-8/LF 章节正文（预览按需分页读，不常驻 RAM）
       000002.md
   ```
   服务启动与每 15 分钟后台清理超过 2 小时的过期 `.imports/<id>` 目录；最多同时保留 8 个活跃 Staging 任务（防磁盘打满）。
2. **入库模式与幂等/去重**：
   - **目标模式**：`create_new`（新建小说）或 `append_existing`（追加到已有小说末尾，章号自动顺延 `maxChapterNo + 1`，可选按标题/内容哈希去重跳过已存在章节）。
   - **幂等键**：`imp_<sha256(source_bytes)[:16]>_<sha256(target_novel_id+split_rule)[:8]>`，提交时原子写入 `NovelProject.ImportedKeys`（扩展容量至保留最近 128 条）；重复提交直接返回已有 `novel_id` 与幂等提示，不产生重复作品或重复章节。
3. **原子批量落盘与千章性能护栏（`Store.CommitImportBatch`）**：
   - 针对 `create_new`：在临时目录 `<stateDir>/novels/.creating-<novelId>/` 顺序流式写入所有 `private/chapters/<chId>.md`、sidecar JSON 与 `project.json`，全部 `Sync()` 完成后单次 `os.Rename` 原子切换至 `novels/<novelId>` —— **崩溃零半成品、零额外 `undo-*.json` 膨胀**。
   - 针对 `append_existing`：走 `CommitReviewed` 同构事务，单次提交产生 **1 个新 `Revision` 与 1 份 `undo-*.json`**（仅记录 `Added: []string` 章节 ID 列表，体积仅几 KB！），一键「撤销上次保存」即可整批回滚本次导入。
   - **同步优化 `Store.GetNovel`（性能必备）**：新增 `GetNovelMeta(id)`（`listChaptersLocked(id, false)` 只读元数据，不加载正文）供目录列表、导入去重与作业调度使用，同时前端 `GET /api/novels/{id}?bodies=none` + 按需 `GET /api/novels/{id}/chapters/{chId}`（路由 `server.go:137` 已存在！）避免 1000 章导入后单次响应数十 MB 导致前后端 OOM。

### 4.5 Import Job 状态机（FSM）

```mermaid
stateDiagram-v2
    [*] --> UPLOADED : POST /api/novels/import/upload
    UPLOADED --> PARSING : 后台 Worker 启动流式解码与分章
    PARSING --> ENCODING_CONFIRM : 编码置信度 uncertain
    ENCODING_CONFIRM --> PARSING : 用户指定编码并 reparse
    PARSING --> PREVIEW_READY : 解析完成并生成 Staging 清单
    PREVIEW_READY --> PARSING : 用户切换分章规则 / 编码重跑
    PREVIEW_READY --> PREVIEW_READY : 人工修正 (合并/拆分/剔除/改名)
    PREVIEW_READY --> COMMITTING : POST /api/novels/import/{jobId}/commit
    COMMITTING --> COMMITTED : CommitImportBatch 成功 (清理 source.bin)
    COMMITTING --> PREVIEW_READY : 乐观锁冲突 / 写入失败 (可重试)
    COMMITTED --> ENRICHING_AI : 用户可选启动 AI 逆向解析
    ENRICHING_AI --> COMPLETED : 摘要/大纲/Bible 候选生成完毕 (待审阅应用)
    ENRICHING_AI --> PARTIAL_ENRICHED : 部分章节 LLM 失败 (可续跑)
    PARTIAL_ENRICHED --> ENRICHING_AI : 用户点击重试失败项
    COMMITTED --> COMPLETED : 跳过 AI 逆向解析
    PARSING --> FAILED : 文件损坏 / 超限 / ZipBomb
    UPLOADED --> CANCELLED : 用户取消
    PREVIEW_READY --> CANCELLED : 用户放弃
    PREVIEW_READY --> EXPIRED : 超过 2h TTL 自动回收
    COMPLETED --> [*]
    CANCELLED --> [*]
    EXPIRED --> [*]
    FAILED --> [*]
```

### 4.6 可选 AI 逆向解析流水线（Reverse-Engineering Pipeline）

为避免“导入 300 章瞬间耗尽 Token / 触发限流”，AI 逆向解析设计为**显式勾选、可限定章节范围、可暂停/断点续跑、所有设定变更走审阅确认**的异步子流水线：
1. **Step 1 · 逐章摘要与节拍抽取**：对选定范围章节（如前 20 章或全书）按并发度 `1`（受限流保护）调用 LLM，提取每章 ≤200 字 `Summary` 与结构化 `BeatSheet`（时间/地点/出场人物/核心冲突/伏笔）；每完成 1 章立即落盘侧文件，中途取消不丢已完成进度。
2. **Step 2 · 分层 Map-Reduce 设定反推**：
   - 每 10~15 章摘要汇总为 1 份“卷级阶段提要”（Map）；
   - 将卷级提要归约生成 `Premise`、`OutlineMD`、`StyleGuide`、`Bible`（世界观规则、势力、伏笔清单）以及候选 `Cast` 列表（Reduce）；
   - 产出物封装为标准 `Proposal`（或持久化 Review 草案），**绝不静默覆盖作者已有总纲/设定**，须经审阅弹窗对比确认后经 `CommitReviewed` 应用。
3. **Step 3 · ReferenceRAG 联动**：导入与逆向解析完成后，在界面提供引导卡片（复用 `workbench.js:611-647` 与 `ui/memory.js`），由作者显式勾选需要纳入 `memory/` 的章节或 `world.md`/`outline.md`，触发 RR 目录对账索引，严格维持 `private/` 与 `memory/` 边界。

---

## 5. 模块二：章节重写引擎架构方案（Chapter Rewrite Engine）

### 5.1 三档重写粒度与统一策略矩阵

| 模式 | `mode` 值 | 适用场景 | 执行通路 | 上下文装配策略 |
| :--- | :--- | :--- | :--- | :--- |
| **选区精修增强** | `selection` | 改写某一段落/对白/动作描写 | 同步 SSE `POST /api/novels/{id}/preview`（升级现有 `rewrite`） | 选中原文 + 前 800 字 / 后 600 字上下文 + 本章细纲 + 预设重写维度 + RAG（≤800 tok） |
| **单章整章重写** | `chapter` | 整章重写文风、视角、节奏、增强冲突或修订情节 | 同步 SSE `POST /api/novels/{id}/preview`（支持保存为最多 3 份候选对比；超长章 `>6000字` 自动转分段或 Job） | 静态全书设定前缀 + 前 N 章摘要窗口 + **上一章末尾 600 字衔接段 + 下一章开头 400 字衔接锚点** + 原章正文 + 细纲 + 保留约束清单 + RAG（≤1800 tok，排除当前章） |
| **多章批量重写队列** | `batch` | 连续 2~50 章统一换视角（第一→第三人称）、重构配角人设、去 AI 味精修、重写一整卷 | 持久化异步 `RewriteJob`（`POST /api/novels/{id}/rewrite-jobs` + SSE 进度订阅） | **串行接力推进**：共享 Byte-Stable 静态 `system` 前缀（高 Prefix Cache 命中）；第 $k$ 章生成时动态注入第 $k-1$ 章**最新重写后的末尾衔接段与新摘要**，彻底消除跨章割裂 |

### 5.2 重写维度预设与保留约束（Prompt Engineering Contract）

用户可单选/组合预设维度，并填写 `instruction` 与 `preserve_constraints`（硬性保留清单，如“保留女主发现密信的桥段与末尾悬念”）：
- `polish_prose`（文笔润色 / 去 AI 味）：保留全部情节与对白骨架，消除模板腔、增强五感与具象动作；
- `pacing_tighten`（紧凑节奏 / 精简注水）：压缩重复内心独白与无效过场，拉高冲突密度；
- `expand_scene`（细节扩写 / 电影感展开）：按目标字数（如 2500/3500 字）放慢关键拍、充实环境光影与微表情；
- `shift_pov`（视角转换）：如第一人称 ↔ 第三人称有限视角，严格维护信息差与称谓一致；
- `dialogue_vivid`（对白重塑）：强化人物口癖、潜台词与性格反差（结合 `Cast` 性格字段）；
- `plot_revision`（剧情重构）：按更新后的 `BeatSheet` 与修改指令重构本章走向，同时对齐后文衔接锚点。

### 5.3 Prefix Cache 友好上下文组装与超长章分段机制

完全遵循 `internal/context/prefix_cache_opt.go` 的静态前缀 + 动态尾部范式，新增 `storyctx.AssembleNovelChapterRewrite(...)`：

1. **System Message（Byte-Stable 静态前缀，多章批处理期间字节 100% 不变）**：
   - 角色定位与重写铁律（禁止输出解释/寒暄、严格遵守保留约束与前后章衔接锚点）
   - `[作品文风指南]`（`proj.StyleGuide`）
   - `[世界观设定]`（`world.Name`, `world.GlobalRules`）
   - `[核心人物表]`（`chars` 列表）
   - `[本书设定与伏笔]`（`proj.Bible`）
   - `[作品总纲]`（`proj.OutlineMD`）
   - `[本批次重写总要求]`（`job.Presets` + `job.GlobalInstruction` + `job.PreserveConstraints`）
2. **User Message（逐章变化，不破坏 Prefix Cache）**：
   - `[前文剧情摘要窗口]`：最近 12 章摘要（批量模式下优先取**已重写章节的新摘要**，确保因果延续）；
   - `[上一章末尾衔接段]`：上一章（优先已重写版）最后 600 字，要求新章开头自然承接时间/地点/动作；
   - `[下一章开头衔接锚点]`：下一章最前 400 字（若存在），提示结尾须自然过渡至该场景（如属剧情大改，用户可勾选“忽略后章锚点”）；
   - `[本章信息]`：章号、标题、细纲 `BeatSheet`、单章补充要求、目标字数范围；
   - `[待重写原章正文]`：原章 `ContentMD`；
   - `AppendDynamicTail(...)`：本轮触发的世界书 Lorebook + ReferenceRAG 召回记忆（`ExcludeSourceKeys: ["chapters/" + ch.ID + ".md"]` 严格排除当前章自召回）。
3. **超长章分段重写策略（`> 6000` 汉字自动启用）**：
   - 当原章超过 6000 字时，为防止单次 LLM 输出触及 `finish_reason="length"`（`internal/llm/client.go:420` 强校验 `RequireComplete: true` 会直接报错），按空行/场景分隔符将原章切分为每段 2500~3500 字的逻辑块；
   - 依次对块 $1..M$ 执行重写，块 $m$ 携带块 $m-1$ 新写末尾 400 字 + 块 $m+1$ 原文开头 200 字作为双侧衔接，最后拼接为完整候选正文并统一生成新摘要。

### 5.4 Rewrite Job 状态机与并发/竞态治理

```mermaid
stateDiagram-v2
    [*] --> CREATED : POST /api/novels/{id}/rewrite-jobs
    CREATED --> QUEUED : 获取作品 BookMutationLock 校验通过
    QUEUED --> RUNNING : Worker 启动，取下一个 PENDING 章节
    RUNNING --> PAUSED_FOR_REVIEW : [review_each] 单章生成完成，等待人工审阅
    RUNNING --> RUNNING : [auto_stage_all] 写入候选正文+新摘要，推进下一章
    RUNNING --> READY_TO_APPLY : [auto_stage_all] 全部目标章生成完毕
    PAUSED_FOR_REVIEW --> RUNNING : 用户采纳或跳过当前章，继续下一章
    PAUSED_FOR_REVIEW --> RUNNING : 用户修改指令并重跑当前章
    READY_TO_APPLY --> COMPLETED : 用户勾选全部/部分章节原子应用 (CommitReviewed)
    PAUSED_FOR_REVIEW --> COMPLETED : 最后一章审阅完成
    RUNNING --> PAUSED_ON_ERROR : 单章 LLM 超时/限流/截断 (已生成章保留)
    PAUSED_ON_ERROR --> RUNNING : 用户点击重试当前失败章
    PAUSED_ON_ERROR --> CANCELLED : 用户终止任务
    RUNNING --> CANCELLED : 用户主动取消 (Abort ctx)
    PAUSED_FOR_REVIEW --> CANCELLED : 用户终止剩余章节
    READY_TO_APPLY --> CANCELLED : 用户放弃全部候选
    COMPLETED --> [*]
    CANCELLED --> [*]
```

**核心并发、抖动与竞态治理机制**：

```mermaid
sequenceDiagram
    participant UI as 前端 workbench.js
    participant Draft as drafts() 800ms防抖
    participant API as story-studio Server
    participant Lock as BookMutationLock
    participant Store as Store.CommitReviewed
    participant Mem as memoryQueue (RR)

    UI->>Draft: 1. 用户启动单章/批量重写前强制 flush()
    Draft->>API: PUT /api/novels/{id}/draft (落盘未保存手稿)
    API->>Store: CommitReviewed (Revision R → R+1)
    Store-->>UI: 返回最新 Revision R+1 与 BodyHash H0

    UI->>API: 2. POST /api/novels/{id}/rewrite-jobs (携带 base_revision=R+1)
    API->>Lock: 校验该作品无其他活跃写作业 (并发冲突返回 409)
    API->>API: 持久化 .story-studio/jobs/<jobId>.json (记录每章 base_body_hash=H0)
    API-->>UI: 202 Accepted {job_id}

    loop 串行逐章生成 (后台 Worker，可被 SSE 订阅)
        API->>API: LLM 流式生成 → 写入 .story-studio/jobs/<jobId>/cand_<chId>.md
        API-->>UI: SSE event: chapter_delta / chapter_ready
    end

    Note over UI,API: 若期间用户切回编辑器手动修改了第k章，Autosave 将磁盘 BodyHash 变为 H1

    UI->>API: 3. POST /api/novels/{id}/rewrite-jobs/{jobId}/apply (selected_chapter_ids)
    API->>Store: CommitReviewed (校验 Project.Revision & 每章 base_body_hash == H0)
    alt 无外部/手动改动 (H0 == 当前磁盘 Hash)
        Store-->>API: 单次原子事务提交 (1个 Revision, 1份 undo-*.json)
        API-->>UI: 200 OK {project, chapters}
        UI->>Mem: 若含 in_memory 章节，触发 memory.schedule(novelId) 增量对账
    else 发生并发冲突 (H0 != H1)
        Store-->>API: 409 Conflict + conflict_chapters[{chId, base, current, candidate}]
        API-->>UI: 前端弹出三方比对（原基线 / 当前手稿 / AI重写稿），由作者勾选解决
    end
```

**五道并发与稳定性护栏**：
1. **单作品写作业租约（`BookMutationLock`）**：内存 `map[novelID]activeLease` 限制同一小说同时最多运行 1 个写作业（Import Commit / Batch Rewrite / AI Reverse Enrich），防止多个后台任务交替抢写与互踩摘要；全局后台 LLM Worker 信号量上限设为 `2`，保护 `128Mi` 内存与 `30` PID 限制。
2. **乐观锁双校验（`Project.Revision` + `Chapter.BodyHash`）**：Rewrite Job 创建时快照每章 `base_revision` 与 `base_body_hash`；应用时若作者或其他窗口修改了目标章，`CommitReviewed` 拒绝覆盖并返回三方对比数据，绝不静默丢稿。
3. **整批单事务 + 一键回滚**：`auto_stage_all` 模式下批量采纳 $K$ 章时，通过单次 `CommitReviewed(p, changedChapters, nil, refs)` 原子提交，仅消耗 1 个 `undo-*.json` 槽位；作者不满意时点一次「撤销上次保存」即可全批无损复原。
4. **重启断点续跑**：Job 状态与每章已生成的候选正文均原子落盘在 `<stateDir>/novels/<novelId>/.story-studio/jobs/<jobId>/`（在 `.story-studio/` 下，**绝不会暴露给 RR `memory/` 目录**）；进程重启后，所有未终态的 `RUNNING` 任务自动收敛为 `PAUSED_ON_ERROR`（原因：`服务重启中断，可点击继续`），已生成的章节候选 100% 保留。
5. **前端防抖与 `refreshExternal` 协调**：打开重写审阅或运行批量任务时暂停自动 `load()` 覆写编辑器；仅当采纳成功后统一刷新 `state.activeNovel` 与当前章节；且 `drafts()` 队列在提交重写前强制 `flush()`，杜绝“旧正文送审重写”竞态。

---

## 6. 核心数据结构与 API 契约

### 6.1 数据模型扩展（`internal/model` & `internal/store`）

在遵循零历史兼容包袱的前提下，仅做最小化、强类型的字段增量：

```go
// 1. internal/model/model.go - NovelChapter 增加卷信息（仅存侧文件 .json，不污染 .md 正文）
type NovelChapter struct {
    // ... 现有字段保持不变 ...
    Volume string `json:"volume,omitempty"` // 可选：卷名，如 "第一卷 潜龙在渊"
}

// 2. internal/store/import_job.go - 外部小说导入作业（落盘 .imports/<id>/job.json）
type ImportJob struct {
    ID               string               `json:"id"`
    Status           string               `json:"status"` // uploaded|parsing|encoding_confirm|preview_ready|committing|committed|enriching_ai|partial_enriched|completed|failed|cancelled
    Filename         string               `json:"filename"`
    Format           string               `json:"format"` // txt|md|epub|docx|zip|paste
    SourceSize       int64                `json:"source_size"`
    SourceSHA256     string               `json:"source_sha256"`
    DetectedEncoding string               `json:"detected_encoding"`
    EncodingConf     string               `json:"encoding_confidence"` // high|medium|uncertain
    SplitStrategy    string               `json:"split_strategy"`      // auto|zh_standard|en_chapter|markdown|length|custom
    CustomRegex      string               `json:"custom_regex,omitempty"`
    TargetMode       string               `json:"target_mode"`         // create_new|append_existing
    TargetNovelID    string               `json:"target_novel_id,omitempty"`
    Title            string               `json:"title"`
    Premise          string               `json:"premise,omitempty"`
    Chapters         []ImportChapterEntry `json:"chapters"`
    TotalWords       int                  `json:"total_words"`
    CommittedNovelID string               `json:"committed_novel_id,omitempty"`
    Error            string               `json:"error,omitempty"`
    CreatedAt        time.Time            `json:"created_at"`
    ExpiresAt        time.Time            `json:"expires_at"`
}

type ImportChapterEntry struct {
    Index      int      `json:"index"`
    Volume     string   `json:"volume,omitempty"`
    Title      string   `json:"title"`
    WordCount  int      `json:"word_count"`
    Preview    string   `json:"preview"` // 前 160 字摘要，完整正文按需从 staging 文件读
    Warnings   []string `json:"warnings,omitempty"` // too_short|too_long|number_gap|duplicate_title|prologue_preamble
    Excluded   bool     `json:"excluded,omitempty"`
    FilePath   string   `json:"-"` // 内部 staging 路径，不暴露给前端
}

// 3. internal/store/rewrite_job.go - 章节批量重写作业（落盘 novels/<id>/.story-studio/jobs/<jobId>/job.json）
type RewriteJob struct {
    ID                  string               `json:"id"`
    NovelID             string               `json:"novel_id"`
    Status              string               `json:"status"` // queued|running|paused_for_review|ready_to_apply|paused_on_error|completed|cancelled
    ReviewPolicy        string               `json:"review_policy"` // review_each|auto_stage_all
    BaseProjectRevision int64                `json:"base_project_revision"`
    Presets             []string             `json:"presets,omitempty"`
    GlobalInstruction   string               `json:"global_instruction"`
    PreserveConstraints string               `json:"preserve_constraints,omitempty"`
    TargetWords         int                  `json:"target_words,omitempty"`
    UseNextAnchor       bool                 `json:"use_next_anchor"`
    AutoSummary         bool                 `json:"auto_summary"`
    Items               []RewriteChapterItem `json:"items"`
    CurrentIndex        int                  `json:"current_index"`
    Error               string               `json:"error,omitempty"`
    CreatedAt           time.Time            `json:"created_at"`
    UpdatedAt           time.Time            `json:"updated_at"`
}

type RewriteChapterItem struct {
    ChapterID        string `json:"chapter_id"`
    ChapterNo        int    `json:"chapter_no"`
    Title            string `json:"title"`
    BaseRevision     int64  `json:"base_revision"`
    BaseBodyHash     string `json:"base_body_hash"`
    Status           string `json:"status"` // pending|generating|ready_for_review|applied|discarded|failed
    ChapterNote      string `json:"chapter_note,omitempty"` // 单章补充要求
    CandidateWords   int    `json:"candidate_words,omitempty"`
    CandidateSummary string `json:"candidate_summary,omitempty"`
    Attempts         int    `json:"attempts"`
    Error            string `json:"error,omitempty"`
}
```

### 6.2 REST & SSE API 契约

所有新路由均挂载在 `story-studio` 原生 `/api/` 命名空间下，自动继承宿主 `subpath_proxy` 与 `platform_session` 鉴权：

#### A. 外部小说导入接口

| 方法与路径 | 请求体 / 查询参数 | 响应与语义 |
| :--- | :--- | :--- |
| `POST /api/novels/import/upload` | `multipart/form-data`（`file` ≤ 30MiB，`encoding` 可选，`split_strategy` 可选，`custom_regex` 可选）或 `application/json`（`{text, title, split_strategy}` 粘贴模式） | `202` / `200` 返回 `ImportJob` 摘要（含 `id`、`status`、`detected_encoding`、`chapters` 目录页）。超限时返回 `413`。 |
| `GET /api/novels/import/{jobId}` | `?page=1&page_size=100` | 返回 `ImportJob` 状态与分页章节目录（不含全量正文，防前端卡顿）。 |
| `GET /api/novels/import/{jobId}/chapters/{idx}` | — | 读取单章完整预览正文（用于预览弹窗检查与定位拆分点）。 |
| `POST /api/novels/import/{jobId}/reparse` | `{encoding, split_strategy, custom_regex, max_chunk_words}` | 基于已落盘的 `source.bin` 重跑编码解码与分章策略，返回更新后的 `ImportJob`。 |
| `PATCH /api/novels/import/{jobId}/chapters` | `{op: "merge_prev"\|"split_at"\|"exclude"\|"include"\|"rename", index, line_no?, title?, volume?}` | 人工微调分章结果，即时更新 Staging 清单并返回受影响章节。 |
| `POST /api/novels/import/{jobId}/commit` | `{target_mode, target_novel_id?, title, premise?, style_guide?, dedupe_by_title?, start_ai_enrich?, enrich_range?}` | 原子写入作品与章节，返回 `{novel, imported_count, skipped_count, enrich_job_id?}`；幂等重复提交返回 `200` + `idempotent: true`。 |
| `DELETE /api/novels/import/{jobId}` | — | 取消并立即删除 `.imports/{jobId}` 目录。 |
| `GET /api/novels/import/{jobId}/events` | `Accept: text/event-stream` | 订阅大文件解析进度与可选 AI 逆向解析进度（`progress` / `chapter_summarized` / `proposal_ready` / `error` / `done`）。 |

#### B. 章节重写接口

| 方法与路径 | 请求体 / 查询参数 | 响应与语义 |
| :--- | :--- | :--- |
| `POST /api/novels/{id}/preview`（**扩展现有接口**） | 新增 `kind: "chapter_rewrite"`，补充字段：`presets[]`、`preserve_constraints`、`use_next_anchor`、`context_window_chars`；同步增强现有 `kind: "rewrite"` 支持 `presets[]` | 保持原有 SSE（`rag_meta` → `delta` → `done`）与 `{token, proposal}` 审阅契约，随后走既有 `POST /api/novels/{id}/apply` 提交。 |
| `POST /api/novels/{id}/rewrite-jobs` | `{revision, chapter_ids[], review_policy, presets[], global_instruction, preserve_constraints, target_words, use_next_anchor, auto_summary, chapter_notes?: {chId: note}}` | 创建并入队多章批量重写任务；若该作品已有活跃写作业则返回 `409 Conflict`。 |
| `GET /api/novels/{id}/rewrite-jobs` | — | 列出当前作品的活跃与最近 10 条重写作业摘要。 |
| `GET /api/novels/{id}/rewrite-jobs/{jobId}` | — | 获取作业详情与每章状态。 |
| `GET /api/novels/{id}/rewrite-jobs/{jobId}/events` | `Accept: text/event-stream` | 实时订阅批量重写流式进度（`chapter_start` / `delta` / `rag_meta` / `chapter_ready` / `chapter_error` / `job_paused` / `job_done`）。 |
| `GET /api/novels/{id}/rewrite-jobs/{jobId}/chapters/{chId}/diff` | — | 返回该章重写候选的完整原稿基线、当前磁盘正文与候选重写稿，以及后端计算的分段 Diff 块（防浏览器对大章做耗时 diff）。 |
| `POST /api/novels/{id}/rewrite-jobs/{jobId}/chapters/{chId}/retry` | `{chapter_note?, presets?}` | 重跑单章（失败重试或对不满意候选调整指令重生成）。 |
| `POST /api/novels/{id}/rewrite-jobs/{jobId}/apply` | `{chapter_ids[], force_resolve?: {chId: "candidate"\|"keep_current"}}` | 原子提交选定的已重写章节（走 `CommitReviewed`）；如遇 `BodyHash` 冲突返回 `409` 与三方对比载荷；在 `review_each` 模式下自动唤醒下一章生成。 |
| `POST /api/novels/{id}/rewrite-jobs/{jobId}/control` | `{action: "pause"\|"resume"\|"cancel"}` | 暂停、恢复（含服务重启后断点续跑）或终止任务。 |

---

## 7. 前端交互流程设计（零构建原生 ESM）

严格沿用 `plugins/story-studio/ui/` 的原生 ESM、轻量 `<dialog>` 弹窗及移动端适配规范，新增 3 个模块化前端文件（避免继续膨胀 `workbench.js` 与 `app.js`）：

1. **`ui/import-wizard.js`（外部小说导入向导）**：
   - **入口**：① 小说侧边栏顶部 `+ 新建` 旁新增 `📥 导入小说` 按钮（`ui/app.js:924`）；② 作品「更多操作」菜单中新增 `📥 导入章节（追加至本书）`（`ui/workbench.js:330`）。
   - **三步向导流**：
     - **Step 1 上传/粘贴**：拖拽/选择 `.txt/.md/.epub/.docx/.zip` 或切换“直接粘贴长文本”；可预设目标（新建/追加）与分章规则。
     - **Step 2 分章预览与修正**：顶部显示编码徽章（置信度低时高亮红框并展示多编码试译下拉框）、总章数/总字数/异常章筛选芯片（仅看异常）；左侧虚拟滚动/分页目录列表，支持单章勾选剔除、合并至上一章、改标题/卷名；右侧展示当前选中章正文预览并支持“在此行拆分为新章”。
     - **Step 3 确认入库与可选 AI 增强**：填写书名/文风，勾选“入库后自动后台提取前 N 章摘要与反推设定 Bible（默认关闭，按需开启）”，点击导入并展示进度条；完成后自动打开新作品。
2. **`ui/rewrite-studio.js`（章节重写与批量队列工作台）**：
   - **入口**：① 正文工具栏在 `改写选区` 旁新增 `🔄 重写本章`（单章整章重写）与 `📚 批量重写`（多章队列）；② 章节目录弹窗（`workbench.js:378`）支持多选章节一键发起“批量重写所选章节”。
   - **单章重写弹窗**：顶部可选重写维度标签（去 AI 味 / 紧缩节奏 / 细节扩写 / 视角转换 / 剧情重构）、填写补充指令与“必须保留的剧情点”、勾选“参考下章开头防断层”；流式生成后进入**分段并排/行内 Diff 视图**（`ui/diff.js`），支持“换一版重新生成（保留最多 3 版切换）”与“采用本章重写”。
   - **批量重写抽屉/弹窗**：顶部状态栏显示 `已完成 3 / 8 章 · Prefix Cache 命中友好 · 暂停/继续/终止`；章节队列卡片逐行标示状态（排队/生成中/待审阅/已应用/失败重试）；点击任一待审阅章即可查看段落 Diff 并单章采纳/重写，或点击「一键原子应用全部已审阅章节」。
3. **`ui/diff.js`（轻量段落/行级 Diff 组件）**：
   - 替代 `ui/novel.js:58-67` 仅支持单处变更裁剪的 `comparison()`，按段落 LCS 生成增删改高亮块，支持“只看变动段”折叠切换，大章节渲染耗时 `< 16ms`。

---

## 8. 与现有功能的交叉影响分析矩阵

| 现有子系统 | 交互/影响点 | 潜在风险 | 治理措施 |
| :--- | :--- | :--- | :--- |
| **原生 Markdown 工作区与文件夹同步**（`internal/store/markdown.go`, `docs/2026-12-31-story-studio-folder-sync.md`） | 导入与重写均写入 `private/` 或 `memory/` 下的 `<chId>.md` 与 `.story-studio/chapters/<chId>.json` | 1. 临时 Staging/Job 文件若误放 `memory/` 会污染 RR 索引。<br>2. 标题含 `\r\n` 或非 UTF-8 字节会破坏 `loadBody()` 往返校验。<br>3. 外部编辑器同时修改章节。 | 1. Staging 严格放 `.imports/`，Job 严格放 `.story-studio/jobs/`。<br>2. 导入与重写入库前强制清洗标题换行、统一 UTF-8/LF。<br>3. `CommitReviewed` 写前复核磁盘 `BodyHash`，冲突即阻断并返回三方比对。 |
| **ReferenceRAG 知识库联动**（`internal/service/rag.go`, `ui/memory.js`） | ① 导入大量章节后若自动索引会打爆 RR（`512Mi` / `60 RPM`）；② 重写章节时可能召回旧版自身正文 | ① 大批量自动入库触发限流或 OOM；② 重写时自召回旧文导致模型原地复读旧段落。 | ① 导入章节**默认全部落 `private/`（`InMemory: false`）**，不自动触发 RR；由作者按需分批勾选纳入记忆。<br>② 重写检索强制传 `ExcludeSourceKeys: ["chapters/" + ch.ID + ".md"]`；对已纳入 `memory/` 的章，重写采纳后复用 `memory.schedule(projectId)` 的 15s 合并防抖对账。 |
| **统一 AI 创作助手 & MCP 工具**（`internal/service/assistant.go`, `tools.go`） | 导入超长小说（数百章）后助手调用 `BuildAssistantContext` 或 `workspace_manifest` | 500 章目录一次性塞进助手 Prompt 会撑爆 Context Window。 | `workspace_manifest` 与 `BuildAssistantContext` 对 `len(chapters) > 60` 的作品自动启用**焦点窗口截断**（展示前 10 章 + 当前章前后各 15 章 + 末 10 章，提示可用 `grep_novel`/`read_chapter` 按需读取），避免助手超限报错。 |
| **Autosave (`drafts()`) 与外部编辑轮询 (`refreshExternal()`)** | 作者正在编辑时触发重写或重写采纳覆盖正文 | 未保存草稿丢失，或 15s 轮询在重写弹窗打开时反复弹出“另一窗口已更新”抖动。 | 启动单章/批量重写前强制 `await flush()`；重写采纳通过 `CommitReviewed` 推进 `Revision` 后同步刷新前端内存对象；批处理生成阶段仅写 `.story-studio/jobs/`，不触碰活动章节文件，零干扰正常阅读。 |
| **RP 衍生试演联动**（`internal/service/crud.go:13-26`） | 重写某章节改变了剧情走向，但已有基于该章截点的衍生 RP 会话 | 衍生 RP 快照与最新小说剧情不一致。 | 批量/单章重写预览与采纳提示中复用 `affectedRPSessions(novelID, touchedChapterIDs)` 展示非阻塞级联提醒，保持与删章/重排一致的 UX 规范。 |
| **插件资源配额**（`plugin.json:142-151`） | `memory: 128Mi`、`pids: 30`、`cpu: 500m` | 30MiB 小说全量读入 RAM 或高并发解压/LLM 导致 OOM Killed。 | 流式解码 + 磁盘 Staging + 分页目录 API + `GetNovelMeta` 按需读正文 + 全局 Worker 信号量（解析并发 ≤ 1，LLM 后台并发 ≤ 2）+ `MaxUncompressedBytes = 50MiB` Zip Bomb 硬拦截。 |

---

## 9. 分阶段实施步骤、可机检验收门禁与回退策略

### 9.1 分阶段实施路线

1. **Phase 1（导入引擎与大书底座）**：
   - `go.mod` 引入 `golang.org/x/text`；
   - 新增 `internal/importer/`（`encoding.go`、`parser_text.go`、`parser_epub.go`、`parser_docx.go`、`parser_zip.go`、`splitter.go`、`service.go`）；
   - `internal/store/` 新增 `GetNovelMeta`、`CommitImportBatch` 及 `NovelChapter.Volume`；
   - `internal/server/import.go` 注册导入路由；前端新增 `ui/import-wizard.js` 并接入 `app.js`/`workbench.js`；
   - 优化 `workbench.js` 与 `GET /api/novels/{id}` 支持目录元信息先行加载 + 章节正文按需拉取。
2. **Phase 2（单章整章重写与选区增强）**：
   - `internal/context/pipeline.go` 新增 `AssembleNovelChapterRewrite`（静态前缀 + 前后章衔接锚点 + 保留约束 + RAG 排除当前章）；
   - `internal/service/novel.go` 扩展 `kind: "chapter_rewrite"` 与 `rewrite` 预设维度；
   - 前端新增 `ui/diff.js` 与单章重写弹窗（支持最多 3 版候选对比与分段 Diff）。
3. **Phase 3（多章批量重写作业与并发治理）**：
   - `internal/store/rewrite_job.go` 实现持久化作业存储与启动自愈；
   - `internal/service/rewrite_job.go` 实现 `BookMutationLock`、串行接力 Worker、超长章自动分段、三方冲突检测与整批单事务 `CommitReviewed`；
   - `internal/server/rewrite.go` 实现作业 REST + SSE 端点；前端新增 `ui/rewrite-studio.js`。
4. **Phase 4（AI 逆向解析与 RAG 闭环）**：
   - 在 `internal/service/import_enrich.go` 实现异步章摘要 + Map-Reduce 设定反推（产出审阅 Proposal）；
   - 接入 `workbench.js` 引导纳入 `memory/` 对账流程与 `tools.go` 长篇目录窗口保护。

### 9.2 可机检验收门禁（Acceptance Gates）

所有验收门禁均基于真实文件/真实 HTTP 端点/Go 单元测试与集成测试执行，禁止仅测无意义的纯 Mock：

| 门禁编号 | 验证场景与输入 | 预期结果（Pass Criteria） | 失败判据（Fail Criteria） |
| :--- | :--- | :--- | :--- |
| **IMP-GATE-01（多格式与编码保真）** | 分别上传 UTF-8、GB18030、GBK、UTF-16LE TXT，以及标准 EPUB（含乱序文件名+OPF spine）、DOCX（Heading1/2）、ZIP（含 `1.txt, 2.txt, 10.txt`）与损坏/混合乱码文件 | ① 正常样本 100% 无乱码、EPUB 按 spine 序、ZIP 按 `1→2→10` 序；② 混合不确定编码返回 `status=encoding_confirm` 且不静默丢字；③ 含 `../` 或 >50MiB 压缩炸弹被拒绝（HTTP 400/413）。 | 出现 `U+FFFD` 替换字符、章节顺序错乱、或压缩炸弹导致进程 OOM/穿透。 |
| **IMP-GATE-02（大文件流式与内存红线）** | 导入 15 MiB / 500 章中文 TXT（~500 万字），执行解析 → 人工合并 1 章 + 拆分 1 章 + 剔除 1 章 → `commit` → 重复 `commit` | ① 全程进程 RSS `< 96 MiB`（留足 `128Mi` 安全余量）；② `commit` 后磁盘 `private/chapters/` 精确为 499 个 UTF-8/LF `.md` 文件且均通过 `loadBody()` 校验；③ 重复提交命中幂等键不新增重复作品/章节。 | RSS 突破 `110 MiB`、出现半成品目录、或重复提交产生双份数据。 |
| **IMP-GATE-03（导入隔离与撤销）** | 对已有作品执行 `append_existing` 导入 50 章，随后执行「撤销上次保存」 | ① 50 章导入仅递增 1 个 `Revision`、生成 1 份 `undo-*.json`，全部落 `private/`（`in_memory=false`）；② 撤销后 50 章文件与元数据完整回滚且原章节无损。 | 产生 50 份撤销日志挤掉历史、误入 `memory/`、或撤销残留孤儿 `.md` 文件。 |
| **REW-GATE-01（单章整章重写与衔接保真）** | 对第 2 章（已有 2500 字，第 1 章与第 3 章均有正文）发起 `chapter_rewrite`（带 `preserve_constraints` 与 `use_next_anchor=true`） | ① 发往 LLM 的消息确认包含原章正文、第 1 章末尾衔接段、第 3 章开头锚点且排除 `chapters/<ch2>.md` 的 RAG 自召回；② SSE 流式正常完成并可通过分段 Diff 审阅应用；③ 采纳后 `SummaryStale=true`（若未自动重提摘要）且可一键撤销。 | 未传原章正文、未排除当前章 RAG、或流式截断后静默写入残稿。 |
| **REW-GATE-02（多章串行队列、Prefix Cache 与重启恢复）** | 对第 1~4 章创建 `RewriteJob`（`auto_stage_all`），在第 2 章完成后模拟进程重启，随后调用 `resume` 完成第 3~4 章并整批 `apply` | ① 4 章发往 LLM 的 `system` 消息字节完全一致（SHA256 100% 相同，保障 Prefix Cache）；② 第 3 章输入包含第 2 章重写后的新衔接段与新摘要；③ 重启后第 1~2 章候选不丢失、状态自动收敛为可恢复态；④ 整批 `apply` 仅产生 1 个 `Revision` 且可一键全批撤销。 | 重启丢失已生成候选、`system` 前缀抖动破坏缓存、或跨章衔接使用旧正文。 |
| **REW-GATE-03（并发冲突与 Autosave 防丢稿）** | 在 `RewriteJob` 生成第 2 章候选期间，通过 `PUT /api/novels/{id}/draft` 手动修改第 2 章正文并保存，随后尝试 `apply` 该批任务 | ① `apply` 严格返回 `409 Conflict` 且携带三方比对载荷（基线/当前手稿/重写候选），磁盘手稿未被覆盖；② 同一作品并发发起第二个 `RewriteJob` 被 `BookMutationLock` 返回 `409` 拦截。 | 静默覆盖作者手稿，或两个重写任务交叉写坏章节文件。 |
| **REG-GATE-01（回归与前端静态门禁）** | 执行 `go test ./...`（覆盖 `internal/importer`, `internal/service`, `internal/store`, `internal/server`）、`node scripts/verify-ui-and-agent-contracts.mjs`、`src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 与 `story-studio` 插件热更新验收 | 全部单测、契约门禁与浏览器无 `pageerror` 校验通过，且原 RP / 设定库 / 划词改写 / RAG 召回零回归。 | 任一单测失败、前端 Console 报错或现有功能回归。 |

### 9.3 回退策略（Rollback Plan）

| 触发条件 | 回退操作 | 恢复验证标准 |
| :--- | :--- | :--- |
| 插件热更后 `story-studio` 启动失败、RSS 持续逼近 `128Mi`、或线上出现导入/重写不可预期缺陷 | 1. **二进制回滚**：回切上一稳定 `story-studio` ELF 二进制并调用 `POST /api/Plugins/story-studio/Restart`（零宿主停机，耗时 `< 2s`）。<br>2. **无损数据清理**：删除未完成临时目录 `<stateDir>/.imports/*` 与 `<stateDir>/novels/*/.story-studio/jobs/*`；已导入作品或已采纳重写均为标准 Markdown 作品格式，旧版 `story-studio` 可直接读取（侧文件未知字段 `volume` 会被 Go JSON 反序列化安全忽略）。<br>3. **内容级回退**：若某作品误采纳批量重写，作者可直接在作品菜单点击「撤销上次保存」恢复至上一 `Revision`。 | 1. `GET /health` 返回 `200 OK`；<br>2. 既有小说/RP 会话/设定库读写正常，无 `ErrConflict` 或加载报错；<br>3. 容器内存稳定在 `16~48 MiB` 区间。 |
