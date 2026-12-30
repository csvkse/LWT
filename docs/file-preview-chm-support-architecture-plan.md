# 文件管理器预览器新增 CHM 格式支持：可行性调研与架构设计方案

> **文档状态**：方案设计（Pre-Release / 零历史兼容负担）
> **适用项目**：LinuxWebTool (LWT) — .NET 10 Native AOT 后端 + 原生 Vue 3 ESM 零构建前端
> **创建日期**：2026-12-30
> **核心关注点**：CHM 格式解析适配性、抗抖动（Anti-Flicker / Anti-CLS）体系、现有功能交叉影响隔离、状态机（FSM）与适配器/策略模式（Adapter + Strategy）、无冗余兼容代码演进。

---

## 1. 结论摘要 (Executive Summary)

**结论：完全可行，且可低成本、高性能、高安全地集成至现有文件预览器体系。**

| 评估维度 | 结论与推荐选型 |
| :--- | :--- |
| **核心解析引擎** | **服务端 Alpine 原生 `libchm` (`chmlib`) + .NET 10 `[LibraryImport]` 源生成 P/Invoke**（O(1) 按需随机解压单条目，零磁盘临时目录解包，~50KB 镜像增量，100% Native AOT 兼容）。 |
| **中文编码支持** | 引入 `System.Text.Encoding.CodePages`，结合 CHM `#SYSTEM` LCID + HTML `<meta charset>` + BOM 三级嗅探，精准解码 GB18030 / GBK / Big5 / Shift_JIS / UTF-8。 |
| **核心设计模式** | 后端采用 **适配器模式 + 策略模式**（`IChmEngineAdapter` + `IChmEncodingStrategy` + `IChmContentSanitizer`）；前端采用 **显式有限状态机 (FSM)** 驱动加载、切页、防抖、错误恢复与双缓冲渲染。 |
| **抗抖动治理** | 单调递增事务号 (`generation`) + `AbortController` 消解竞态闪烁；**150ms 延迟骨架屏**（遵循 `FE-FLICKER-GUARD`）；`scrollbar-gutter: stable` 锁槽防横跳；CSS 变量动态调字号/主题零重载。 |
| **零兼容包袱原则** | 项目尚未正式发布，**严禁**引入多字段名兼容探测、旧版垫片或前后端双轨解析回退壳；前后端强制采用单一规范 camelCase 契约与 `JsonSerializerContext` 源生成序列化。 |

---

## 2. 需求分析与边界定义 (Software Engineering: Requirements)

### 2.1 功能性需求 (FR)
1. **自动识别与入口集成**：`previewTypes.js` 识别 `.chm` 扩展名，自动解析为 `chm` 预览模式（`availableModes` 仅暴露 `['auto', 'chm']`，屏蔽无意义的纯文本/代码编辑模式）。
2. **目录树导航 (TOC)**：解析 `.hhc` 文件构建多级可折叠目录树（若无 `.hhc` 或解析为空，自动降级为按内部 HTML 条目路径生成的扁平/目录索引）。
3. **正文阅读与资源内联**：按需读取指定 Topic HTML，安全清洗危险脚本与外部追踪，重写相对图片/CSS/内部页面链接，支持页内锚点（`#id`）与跨页跳转。
4. **阅读体验控制**：支持上一页/下一页、键盘方向键切页、字号调节、亮/暗舞台切换、阅读进度本地持久化（通过 `readUiStorage` / `writeUiStorage`）、目录搜索过滤。
5. **多目标环境一致**：无缝支持 `target=container`、`target=host`、`target=docker:<id>` 等现有文件系统目标。

### 2.2 非功能性需求 (NFR)
1. **零布局抖动 (CLS ≈ 0)**：切换章节、展开目录、调节字号、加载图片时，视口不发生横向滚动条跳动或工具栏挤压。
2. **零闪烁切页 (Zero-Flicker)**：快速连点目录节点或长按方向键时，不出现“白屏→Loading→旧页回跳→新页”的闪烁。
3. **强安全隔离**：彻底免疫 CHM 内部古老的 `ActiveXObject`、`javascript:`、`mk:@MSITStore:`、XSS 注入与 `../../` 路径穿越。
4. **AOT 与容器约束**：零反射（`JsonSerializerIsReflectionEnabledByDefault=false`）、无巨型外部依赖、无临时目录磁盘泄漏。

### 2.3 明确不做 (Non-Goals & 零兼容债务红线)
- **不做** CHM 内容的在线编辑与重新打包。
- **不做** 浏览器端 WASM 全量解压（避免 50MB+ CHM 导致移动端 OOM）。
- **不做** 兼容字段探测（拒绝类似 `['chapters', 'Chapters', 'toc', 'Toc']` 的历史兼容写法）。
- **不做** 旧版 API 适配层或双引擎自动热切换壳（除非编译期/启动期明确配置策略）。

---

## 3. 本地基础设施与业界主流方案调研

### 3.1 当前项目基础设施现状
通过代码库与运行环境实测，当前项目具备以下基础条件：
- **后端架构**：.NET 10 WebHost，开启 `IsAotCompatible=true` 与 `JsonSerializerIsReflectionEnabledByDefault=false`；已有成熟的多目标文件系统抽象 `IFileSystemTargetAdapter`（`Container` / `HostPiercing` / `DockerContainer`）与扩展预览服务 `FilePreviewExtraService`。
- **原生库生态**：`Dockerfile` / `Dockerfile.dev` 已内置 Alpine `build-base`、C 编译器与原生动态库加载机制（如 `liblinuxwebtool_pty.so`），具备极佳的 C 动态库 P/Invoke 土壤。
- **前端架构**：原生 Vue 3 ESM（无打包构建），已有 `FilePreviewModal.js` → `ExtraFormatPreview.js` → `*PreviewPane.js` 分层；内置严格的 `frontend-gate.cjs` 静态门禁（含 `FE-FLICKER-GUARD`、`FE-SCROLLBAR-STABILITY`、`FE-IFRAME-DRAG-GUARD` 等）。
- **本地 CLI 探测**：当前容器未预装 `7z`/`extract_chmLib`/`archmage`，Alpine 镜像运行期依赖精简，未引入冗余解包工具。

### 3.2 业界主流 CHM 解析方案对比

业界成熟产品（Calibre、Okular、SumatraPDF、xCHM、KchmViewer）几乎全部基于 **Jed Wing 的 `chmlib` (LGPL-2.1)** 或 **7-Zip LZX 解码器**。结合 LWT 的 .NET 10 Native AOT 特性，各方案对比如下：

| 维度 | 方案 A：服务端 `libchm` + `[LibraryImport]` (推荐) | 方案 B：服务端调用 `7zz` / `extract_chmLib` CLI | 方案 C：纯 C# 托管解析库 (ChmSharp 等) | 方案 D：前端浏览器 WASM 解析 |
| :--- | :--- | :--- | :--- | :--- |
| **读取机制** | **O(1) 随机定位按需解压单条目** | 全量解包到临时目录 | 内存流或随机读取 | 整文件下载至浏览器内存 |
| **大文件表现 (100MB+)** | 极快（毫秒级首屏，低内存） | 慢（磁盘 I/O 尖峰 + 清理难题） | 中等（LZX 实现易有边界 Bug） | 差（网络传输慢 + 移动端 OOM） |
| **Native AOT 兼容性** | **100% 兼容**（源生成 P/Invoke） | 兼容（Process 调度开销大） | 差（老旧库多依赖反射/旧 API） | 与后端无关 |
| **Docker 镜像增量** | **极小（~50 KB）** | 中等（`7zip` ~3-5 MB） | 极小 | 前端 vendor 增大 300KB~1MB |
| **维护成本** | 低（C ABI 极其稳定，20年未变） | 中（需管理临时目录、锁、超时） | 高（社区库已停止维护 10+ 年） | 高（需维护 WASM 胶水与内存释放） |
| **综合推荐度** | **★★★★★（首选）** | ★★☆☆☆（仅作调试参考） | ★☆☆☆☆（不推荐） | ★★☆☆☆（不推荐） |

> **关键发现**：`libchm` 的核心 API 仅 5 个函数（`chm_open`、`chm_close`、`chm_enumerate`、`chm_resolve_object`、`chm_retrieve_object`），C ABI 极其稳定，使用 .NET 10 `[LibraryImport("chm")]` 仅需约 80 行声明代码即可实现零反射、零 GC 压力的高性能封装。

---

## 4. 总体架构与设计模式

### 4.1 分层架构图

```mermaid
flowchart LR
    subgraph Frontend["前端 Vue 3 ESM (wwwroot)"]
        Modal["FilePreviewModal.js"]
        Router["ExtraFormatPreview.js"]
        Pane["ChmPreviewPane.js"]
        FSM["useChmPreviewFsm.js<br/>(有限状态机 + 防抖动调度)"]
        Toc["ChmTocTree.js<br/>(虚拟/轻量目录树)"]
        Stage["双缓冲安全沙箱舞台<br/>(iframe / 净化 DOM)"]
    end

    subgraph Backend["后端 .NET 10 Native AOT (Features/Files)"]
        Ctrl["FilesController<br/>/api/Files/Chm*"]
        Target["IFileSystemTargetAdapter<br/>(Container / Host / Docker)"]
        Svc["ChmPreviewService<br/>(编排 + 缓存 + 并发限流)"]
        Engine["IChmEngineAdapter<br/>(适配器接口)"]
        LibChm["LibChmNativeAdapter<br/>([LibraryImport] libchm)"]
        Enc["IChmEncodingStrategy<br/>(LCID/Meta/BOM 编码策略)"]
        San["IChmHtmlSanitizer<br/>(清洗 + 路径重写策略)"]
    end

    Modal --> Router --> Pane
    Pane --> FSM
    FSM --> Toc
    FSM --> Stage
    FSM -->|http / buildAuthorizedUrl| Ctrl
    Ctrl --> Target --> Svc
    Svc --> Engine --> LibChm
    Svc --> Enc
    Svc --> San
```

### 4.2 核心设计模式应用（类图）

采用 **适配器模式（Adapter）** 隔离底层 `libchm` 原生句柄生命周期，采用 **策略模式（Strategy）** 解耦编码探测与 HTML 清洗/重写逻辑，避免过程式面条代码：

```mermaid
classDiagram
    class IChmEngineAdapter {
        <<interface>>
        +Open(string filePath) IChmArchiveSession
    }
    class IChmArchiveSession {
        <<interface>>
        +EnumerateEntries() IReadOnlyList~ChmEntryInfo~
        +TryReadEntry(string internalPath, out byte[] data) bool
        +Dispose() void
    }
    class LibChmNativeAdapter {
        +Open(string filePath) IChmArchiveSession
    }
    class LibChmSession {
        -nint _handle
        -object _gate
        +EnumerateEntries() IReadOnlyList~ChmEntryInfo~
        +TryReadEntry(string internalPath, out byte[] data) bool
        +Dispose() void
    }
    class IChmEncodingStrategy {
        <<interface>>
        +DetectEncoding(int? lcid, ReadOnlySpan~byte~ sample) Encoding
    }
    class ChmEncodingStrategy {
        +DetectEncoding(int? lcid, ReadOnlySpan~byte~ sample) Encoding
    }
    class IChmHtmlSanitizer {
        <<interface>>
        +SanitizeAndRewrite(string rawHtml, ChmRewriteContext ctx) ChmSanitizedPage
    }
    class ChmHtmlSanitizer {
        +SanitizeAndRewrite(string rawHtml, ChmRewriteContext ctx) ChmSanitizedPage
    }
    class ChmPreviewService {
        -IChmEngineAdapter _engine
        -IChmEncodingStrategy _encoding
        -IChmHtmlSanitizer _sanitizer
        +GetMetaAsync(string path, CancellationToken ct) ChmMetaDto
        +GetTopicAsync(string path, string topic, string target, CancellationToken ct) ChmTopicDto
        +GetAssetAsync(string path, string entry, HttpContext ctx, CancellationToken ct) IResult
    }

    IChmEngineAdapter <|.. LibChmNativeAdapter
    IChmArchiveSession <|.. LibChmSession
    LibChmNativeAdapter ..> LibChmSession : creates
    IChmEncodingStrategy <|.. ChmEncodingStrategy
    IChmHtmlSanitizer <|.. ChmHtmlSanitizer
    ChmPreviewService --> IChmEngineAdapter
    ChmPreviewService --> IChmEncodingStrategy
    ChmPreviewService --> IChmHtmlSanitizer
```

> **设计要点**：
> 1. `LibChmSession` 内部持锁（`libchm` 单个 `chmFile*` 句柄非线程安全），并由短 TTL 的 LRU 句柄池管理（例如最多缓存 8 个打开的 CHM 句柄，空闲 60 秒自动释放，文件 `mtime`/`size` 变化立即失效），避免每次切页或加载一张图片都重新 `chm_open` 解析索引头。
> 2. 所有 DTO（`ChmMetaDto`、`ChmTocNodeDto`、`ChmTopicDto`）统一采用单一 camelCase 命名并注册至 `AppJsonSerializerContext`，零反射、零历史兼容别名。

---

## 5. 前端有限状态机 (FSM) 与抗抖动核心设计

### 5.1 预览器状态机定义

使用显式有限状态机 `useChmPreviewFsm.js` 替代分散的布尔标志位（杜绝 `metaLoading && !chapterLoading && error` 这类状态组合爆炸导致的界面闪烁）：

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> LoadingMeta : OPEN_FILE(filePath)
    LoadingMeta --> ErrorMeta : META_FAILED
    LoadingMeta --> Empty : META_OK (topics=0)
    LoadingMeta --> LoadingTopic : META_OK (defaultTopic)

    ErrorMeta --> LoadingMeta : RETRY

    LoadingTopic --> Ready : TOPIC_OK (gen 匹配)
    LoadingTopic --> LoadingTopic : SELECT_TOPIC (中断旧请求, gen++)
    LoadingTopic --> ErrorTopic : TOPIC_FAILED (gen 匹配)

    Ready --> LoadingTopicSoft : SELECT_TOPIC (gen++, 启动 150ms 延迟计时器)
    LoadingTopicSoft --> Ready : TOPIC_OK (<150ms 无Loading闪屏)
    LoadingTopicSoft --> LoadingTopic : TIMER_150MS_ELAPSED (展示骨架/进度条)
    LoadingTopicSoft --> ErrorTopic : TOPIC_FAILED (gen 匹配)

    ErrorTopic --> LoadingTopic : RETRY / SELECT_TOPIC

    Ready --> Idle : CLOSE / FILE_CHANGED
    LoadingTopic --> Idle : CLOSE / FILE_CHANGED
    LoadingTopicSoft --> Idle : CLOSE / FILE_CHANGED
```

### 5.2 五重抗抖动治理机制 (Anti-Flicker & Anti-CLS)

| 抖动类型 | 根因 | 根治方案 | 对应门禁 |
| :--- | :--- | :--- | :--- |
| **1. 快响应白屏闪烁** | 切页时立刻清空旧内容并显示 Spinner，50ms 后又替换为新内容 | 引入 **`LoadingTopicSoft` 过渡态**：150ms 内保持上一页可见，仅顶部显示极细进度条；超过 150ms 才切入骨架态。 | `FE-FLICKER-GUARD` |
| **2. 高频切页竞态回跳** | 用户连点目录 A→B→C，若 A 响应晚于 C，页面从 C 跳回 A | **单调递增 `generation` 事务号 + `AbortController`**：每次切页递增 `gen` 并 `abort()` 前序请求；响应回来时若 `resGen !== currentGen` 直接丢弃。 | `FE-FLICKER-GUARD` |
| **3. 滚动条出现/消失导致横向跳动** | 短章节无滚动条、长章节出现滚动条，导致正文宽度突跳 | 阅读舞台与 TOC 滚动容器强制声明 `scrollbar-gutter: stable` 与 `overflow-y: auto`，固定视口槽位。 | `FE-SCROLLBAR-STABILITY` |
| **4. 拖拽分隔条卡死/抖动** | 鼠标拖动 TOC 宽度分隔条经过右侧 iframe 时事件被 iframe 吞噬 | 拖拽开始时为 iframe 绑定 `pointer-events-none`，并在拖拽期间禁用 `transition`，释放后恢复。 | `FE-IFRAME-DRAG-GUARD` |
| **5. 字号/主题切换重排闪烁** | 改字号或暗色模式时重新拼接 `srcdoc` 导致 iframe 整页重载、滚动归零 | 在净化后的 HTML 容器中通过固定 CSS 变量（`--chm-font-size`、`--chm-bg`、`--chm-fg`）或统一主题类控制，**不重建 DOM/iframe**。 | `FE-TOKEN-ONLY` |

### 5.3 核心交互时序图（防竞态切页）

```mermaid
sequenceDiagram
    actor User
    participant Pane as ChmPreviewPane
    participant FSM as useChmPreviewFsm
    participant API as FilesController (/api/Files/ChmTopic)
    participant Svc as ChmPreviewService (libchm)

    User->>Pane: 点击目录节点 A
    Pane->>FSM: dispatch(SELECT_TOPIC, A)
    FSM->>FSM: gen=1, state=LoadingTopicSoft, startTimer(150ms)
    FSM->>API: GET /ChmTopic?topic=A (signal_1)

    Note over User,FSM: 40ms 后用户迅速点击节点 B
    User->>Pane: 点击目录节点 B
    Pane->>FSM: dispatch(SELECT_TOPIC, B)
    FSM->>API: abort(signal_1)
    FSM->>FSM: gen=2, resetTimer(150ms)
    FSM->>API: GET /ChmTopic?topic=B (signal_2)

    API-->>Svc: 读取 B 的 LZX 压缩块 + 编码转换 + HTML 清洗
    Svc-->>API: ChmTopicDto (html, baseDir, title)
    API-->>FSM: 200 OK (gen=2 匹配, 耗时 65ms < 150ms)
    FSM->>FSM: clearTimer, state=Ready (全程零 Loading 闪烁)
    FSM->>Pane: 原子替换舞台内容并平滑滚动至顶部/锚点
```

---

## 6. 后端接口契约与安全设计

### 6.1 REST API 契约（单一规范，无兼容冗余）

统一注册在 `wwwroot/app/config.js` 的 `API.files` 下（遵守 `FE-API-OWNERSHIP`）：

| 端点 | 方法 | 查询参数 | 返回结构 (camelCase) | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `/api/Files/ChmMeta` | `GET` | `path`, `target` | `{ title, defaultTopic, encoding, toc: ChmTocNode[], flatTopics: string[] }` | 解析 `#SYSTEM` 与 `.hhc`，返回元数据与目录树 |
| `/api/Files/ChmTopic` | `GET` | `path`, `target`, `topic` | `{ topic, title, html, prevTopic, nextTopic }` | 读取并清洗指定 Topic HTML，重写内部资源与链接 |
| `/api/Files/ChmAsset` | `GET` | `path`, `target`, `entry` | 二进制流 (`image/*`, `text/css`, etc.) | 按需提取图片/样式等静态资源，带 `Cache-Control: private, max-age=3600` 与 `ETag` |

### 6.2 安全防线设计
1. **路径穿越防护**：所有 `topic` 与 `entry` 参数统一经过 `ArchivePathGuard` 规范化（统一 `/`、剔除前导 `/`、拒绝 `..`、拒绝空字节 `\0`、大小写不敏感查表匹配真实条目）。
2. **HTML 净化与重写**：
   - 剔除 `<script>`、`<iframe>`、`<object>`、`<embed>`、`on*` 事件属性、`javascript:` / `vbscript:` / `mk:@MSITStore:` 协议。
   - 相对图片 `src` 重写为 `data-chm-asset="<normalizedEntry>"`，前端通过 `buildAuthorizedUrl(API.files.chmAsset, ...)` 注入鉴权 URL（与 EPUB 鉴权链路一致，不泄露长期 Token）。
   - 内部页面链接 `<a href="sub/page.htm#sec1">` 重写为 `data-chm-topic="sub/page.htm"` + `data-chm-hash="sec1"`，拦截默认跳转并由 FSM 驱动切换；外部 `http(s)://` 链接强制附加 `target="_blank" rel="noopener noreferrer"`。
3. **资源上限与防炸弹 (Zip/LZX Bomb)**：
   - 单条目解压上限：`MaxChmTopicBytes = 4 MiB`，`MaxChmAssetBytes = 16 MiB`。
   - 并发限流：`SemaphoreSlim(4, 4)` 限制并发解压，防止恶意大文件耗尽 CPU/内存。

---

## 7. 与现有功能的交叉影响分析与隔离矩阵

| 现有模块/功能 | 潜在交叉影响 | 隔离与适配措施 |
| :--- | :--- | :--- |
| **`FilePreviewModal.js`** | `needsTextContent`、`isExtraMode`、`showBinaryBar` 需纳入 `'chm'`；键盘 `ArrowLeft`/`ArrowRight`/`Escape` 可能冲突 | 将 `'chm'` 加入 `EXTRA_PATTERNS` 与排除集合；`ChmPreviewPane` 仅在焦点不在输入框且 TOC 抽屉关闭时响应方向键，`Escape` 优先关 TOC 抽屉并 `stopImmediatePropagation()`（复用 `EpubPreviewPane` 已验证模式）。 |
| **多目标文件系统 (`container`/`host`/`docker`)** | `host` 通过 nsenter 穿透，`docker:<id>` 需流式读取 | 对 `container` 与 `host`（已挂载 `/host` 或可直读路径）直接传给 `libchm`；对 `docker:<id>` 复用现有临时文件缓存策略（带 LRU 与自动清理）后再交由 `libchm` 打开。 |
| **前端静态门禁 (`frontend-gate.cjs`)** | 任意违规都会阻断 CI / `verify-fast.mjs` | 严守 `FE-API-OWNERSHIP`（路径进 `config.js`）、`FE-NO-FETCH`（走 `http()`）、`FE-STORAGE`（走 `readUiStorage`）、`FE-ICON-EMOJI`（全走 `AppIcon`）、`FE-TOKEN-ONLY`（禁裸 Hex/小字号）、`FE-EMPTY-STATE`（空目录走 `EmptyState`）。 |
| **Native AOT 构建与镜像体积** | 引入反射库会导致 AOT 裁剪报错或运行期崩溃 | 全程使用 `[LibraryImport]` + `AppJsonSerializerContext`；`Dockerfile` / `Dockerfile.dev` / `Dockerfile.prodfordev` 仅增加 `apk add --no-cache chmlib`（~50KB）。 |
| **KeepAlive 路由与多窗口切换** | 切换主导航标签页后返回文件管理，预览状态不应泄漏 | 模态框关闭或 `filePath` 变更时，FSM 立即 `abort()` 在途请求并重置状态，清理定时器与全局 `keydown` 监听。 |

---

## 8. 软件工程全流程实施路线图 (SDLC)

### 阶段 1：基础设施与后端核心（预计 1~1.5 天）
1. **容器依赖**：在 `Dockerfile`、`Dockerfile.dev`、`Dockerfile.prodfordev` 的 `apk add` 列表中新增 `chmlib`；在 `Directory.Packages.props` 与 `LinuxWebTool.WebHost.csproj` 新增 `System.Text.Encoding.CodePages`（AOT 兼容）。
2. **后端实现**：
   - `Features/Files/Services/Chm/IChmEngineAdapter.cs` & `LibChmNativeAdapter.cs`（`[LibraryImport]` + 短 TTL 句柄池）
   - `Features/Files/Services/Chm/ChmEncodingStrategy.cs` & `ChmHhcParser.cs`
   - `Features/Files/Services/Chm/ChmHtmlSanitizer.cs` & `ChmPreviewService.cs`
   - `Features/Files/Routes/FilesController.cs` 新增 `ChmMeta`、`ChmTopic`、`ChmAsset` 路由；DTO 注册至 `AppJsonSerializerContext`。

### 阶段 2：前端状态机与预览面板（预计 1 天）
1. `wwwroot/app/config.js` 注册 `API.files.chmMeta` / `chmTopic` / `chmAsset`。
2. `wwwroot/app/components/preview/previewTypes.js`、`FilePreviewModal.js`、`ExtraFormatPreview.js` 接入 `'chm'`。
3. 新建 `wwwroot/app/components/preview/useChmPreviewFsm.js`（FSM + 防抖动调度）与 `ChmPreviewPane.js`（双栏目录树 + 阅读舞台 + 快捷键 + 进度记忆）。

### 阶段 3：测试验证与门禁验收（预计 0.5 天）
1. **后端单元测试 (`xUnit`)**：
   - 构造最小合法 CHM 测试夹具（含 UTF-8 与 GB18030 中文页面、嵌套 `.hhc`、图片资源、恶意 `<script>` 与 `../` 路径）。
   - 验证：正常解析、编码识别、XSS 清洗、路径穿越拦截、超大条目拒绝、并发读取线程安全。
2. **前端自动化与静态门禁**：
   - 执行 `node scripts/verify-fast.mjs`（含 `frontend-gate.cjs`、`token-lint.cjs`、`verify-ui-and-agent-contracts.mjs`）。
   - 编写 `tests/frontend/chm-preview-fsm.test.mjs`：验证快速连点切页时 `generation` 丢弃过期响应、150ms 内不触发 Loading 态、错误重试恢复。
3. **浏览器真机验收**：
   - 使用内置浏览器打开真实中英文 CHM 文档，验证：目录展开/折叠、内部超链接与锚点跳转、图片加载、暗色/亮色舞台切换、无 Console Error、无横向滚动跳动。
4. **构建与部署验证**：
   - 遵循 `REMOTE-BUILD-FIRST` 门禁，通过 `node scripts/build-remote-first.mjs` 验证 Native AOT 构建零裁剪警告，并使用 `HotBundle` / `FrontendOnly` 完成在线热更验收。

---

## 9. 风险与应对清单

| 风险 | 影响 | 缓解策略 |
| :--- | :--- | :--- |
| 部分老旧 CHM 无 `.hhc` 或 `.hhc` 语法严重畸形 | 目录树为空 | 解析 `.hhc` 采用容错状态机/正则扫描 `<OBJECT type="text/sitemap">`，若结果为空则自动回退为按内部 `.htm`/`.html` 条目构建目录树。 |
| CHM 内部 HTML 使用 `frameset` 或古董级内联样式 | 布局错乱或暗色模式下文字不可读 | 识别 `frameset` 并将 frame 链接渲染为可点击导航列表；在暗色舞台下为 CHM 正文注入受控的语义化基础样式覆盖。 |
| Windows 本地开发环境无 `libchm.so` | 本地非容器调试不便 | LWT 生产与开发均运行在 Alpine Linux 容器中，且构建强制遵循 `REMOTE-BUILD-FIRST`；在单元测试中通过 Mock `IChmEngineAdapter` 实现跨平台秒级单测，集成测试在 Linux 容器内执行。 |
