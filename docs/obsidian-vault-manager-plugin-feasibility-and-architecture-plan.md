# Obsidian 文件夹笔记查看与管理插件（`obsidian-vault`）可行性论证与架构设计方案

> **文档状态**：Phase 1 + Option C 平台动态 MCP 注册已实施（2026-12-20）
> **制定日期**：2026-12-20
> **建议插件 ID**：`obsidian-vault`
> **建议默认端口**：`18108`（实测 `18080~18107` 已有插件占用，最新 `net-doctor` 为 `18107`）
> **对齐规范**：[LWT 插件开发全景规范 (Schema v3.1)](./plugin-development-guide/README.md) · [`AGENTS.md`](../AGENTS.md) · [`14. 插件开发经验与平台能力缺口`](./plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)

---

## 1. 结论摘要与范围定界

**完全可行（100% 满足全部 5 项确认决策），且已针对首期引入 CodeMirror 6、任意目录选择与首期 MCP 接入完成 5 项关键架构优化。**

> **v2 决策对齐与复核结论**：
> 1. **默认 Vault 为空、可选任意目录**：可行；内置目录浏览器 + `.obsidian/` 自动识别徽章 + 高危系统路径拦截，明确容器挂载可见范围（如 `rshared`）。
> 2. **首期即上 CodeMirror 6**：可行，但须优化为**开发期离线预打包单份 ESM Bundle**（含 `@codemirror/merge` 冲突对比），避免运行时依赖 CDN/构建工具与跨子路径加载 Monaco Worker 的复杂度。
> 3. **`CGO_ENABLED=0` 双底座通吃**：可行；Go 1.24 静态 ELF 同时直跑 Alpine（正式生产）与 Ubuntu（ProdForDev）。
> 4. **兼容 Obsidian 标准**：可行；新增 `.obsidian/` **只读配置适配器**（解析 `app.json`、`obsidian-folder-notes/data.json`），遵循 `shortest`/`relative`/`absolute` 链接规则、`aliases`、`attachmentFolderPath`、`userIgnoreFilters` 与 `.trash/`。
> 5. **首期接入 MCP**：可行，但核查仓库发现 **平台缺口**：宿主 `/mcp`（[`PluginsMcpToolProvider.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.cs)）目前为**硬编码**工具注册（`notify-center` 即硬编码于此），无动态声明式 MCP 注册机制。详见 §5.7 的 A/B/C 三条接入路线。

### 1.1 范围澄清（边界定义）

本文调研的是 **LinuxWebTool (LWT) 插件**——用于在浏览器内直接挂载、浏览、搜索、编辑与管理服务器磁盘上的 Obsidian Vault（原生 `.md` 文件夹笔记库），**而非**运行在 Obsidian 桌面端/移动端内部的社区插件。

两者协同而非互斥：用户仍可继续使用桌面/移动版 Obsidian 配合 Syncthing / Git / WebDAV / Self-Hosted LiveSync 维护笔记；本插件让用户**无需安装客户端、无需远程桌面串流**，即可在 LWT Web 控制台中低延迟查阅和管理笔记，并在后续阶段向 AI Agent（MCP）开放知识检索与维护能力。

### 1.2 核心推荐结论

| 决策维度 | 推荐选择 | 核心理由 |
| :--- | :--- | :--- |
| **后端形态** | Go 1.24 `CGO_ENABLED=0` 静态 ELF 常驻微服务（`profile: Resident`） | 生产镜像 [`Dockerfile`](../Dockerfile) 基于 `runtime-deps:10.0-alpine`（**无 Node/Python/Go 运行时**），而 `Dockerfile.prodfordev` 为 Ubuntu 24.04 glibc；Go 静态单二进制通吃两种底座、零运行时依赖、内存仅 ~15–40 MB。参照最新插件 [`plugins/notify-center`](../plugins/notify-center/plugin.json) 与 [`plugins/panorama-360`](../plugins/panorama-360/plugin.json)。 |
| **网络与鉴权** | `subpath_proxy` + `platform_session`（独立挂载 `/plugins/obsidian-vault/`） | 复用宿主 [`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs)，零新公网端口暴露，支持相对路径通信与 `lwt_token` Cookie 鉴权（附件 `<img>` 直连友好）。 |
| **前端架构** | 零构建纯原生 ESM + `embed.go` 内嵌，遵循暗黑赛博 Design System | 与 LWT 架构一致，零 Webpack/Vite 构建包袱；`ui/` 随二进制内嵌分发，支持在线热更新。 |
| **编辑器策略** | **Phase 1 即采用离线预打包 CodeMirror 6（Live Preview + 源码 + `@codemirror/merge` 冲突对比）** + Goldmark 阅读模式 | 更轻（gzip ~100–150 KB）、移动端与中文 IME 友好、主题完全统一，去掉跨路径加载 `/app/vendor/monaco` 的 Worker URL 风险；同时避免 Phase 1 开发一套 Monaco 再在 Phase 2 推倒重做。 |
| **Markdown 与索引** | 后端 `yuin/goldmark` + `goldmark-wikilink` + 自建轻量扩展；Phase 1 内存索引 → 按库规模升级 `modernc.org/sqlite` (FTS5) | 避免前后端双份解析器语义漂移；后端单源抽取 WikiLink、Backlink、Tag、Frontmatter 与 Folder Notes 元数据；保持 `CGO_ENABLED=0` 无 C 依赖。 |
| **Folder Notes 策略** | **兼容 Obsidian 标准（读取 `.obsidian/plugins/obsidian-folder-notes/data.json` + 三约定兜底）+ 默认虚拟目录仪表盘（零文件侵入）** | 尊重用户已有 Obsidian 目录与配置；打开文件夹默认即时聚合子笔记卡片/摘要，**不静默改写用户的 `.md` 文件**；物理 TOC 标记块更新设为显式可选动作。 |
| **Vault 选择与安全** | **默认空列表** → 引导页选择容器内任意可见目录（带 `.obsidian/` 识别徽章）+ `EvalSymlinks` 防逃逸 + ETag 乐观锁 + `.trash/` 安全删除 | 禁止默认挂载全盘；拦截 `/etc`、`/proc`、`/sys`、`/dev` 等高危系统目录读写；防止与桌面 Obsidian / Git / Syncthing 并发编辑时静默丢稿；默认只读保护 `.obsidian/` 目录。 |
| **MCP 集成** | **Phase 1 同步提供标准 MCP 能力**（插件自带 Streamable HTTP MCP 端点 `/mcp` + 待确认宿主 `/mcp` 聚合方式） | 支持 AI Agent 首期即通过 MCP 检索、阅读、创建与维护 Vault 笔记；写操作强制带 `expectedEtag` / `append` / `dryRun` 安全参数。 |

### 1.3 非目标定界（Non-Goals）

为防止范围蔓延，明确排除以下能力：
1. **不做** Obsidian 桌面端社区插件（JS 插件沙箱）的运行或兼容（如 Dataview JS、Templater 等）。
2. **不做** 在服务端运行无头 Electron / VNC 远程桌面镜像（资源成本高且交互体验差）。
3. **不做** 自有数据库取代裸 `.md` 文件（始终以磁盘上的纯 Markdown 文件为唯一事实源 SSOT）。
4. **不做** 替代 Syncthing / CouchDB LiveSync 的多端实时 CRDT 同步协议。
5. **不做** 侵入宿主 C# 核心代码（遵循“导入优先与零宿主侵入”军规；若需新增 MCP 透传或平台能力，须先评估并征得确认）。

---

## 2. 现有基础设施盘点与复用性评估（Fact-Check Baseline）

在方案设计前，已对仓库真实文件与运行约束进行核实：

### 2.1 可直接复用的 LWT 基础设施

| 设施 / 资产 | 仓库真实路径 | 复用方式 | 复用价值与注意事项 |
| :--- | :--- | :--- | :--- |
| **反代网关与鉴权** | [`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs) | `transport.mode: "subpath_proxy"` + `security.auth: "platform_session"` | 复用会话校验、保留路由守卫（`HostReservedRoutes` 拦截 `/api/*`、`/app/*`、`/assets/*`、`/terminal`、`/health`），支持 SSE 流式透传。 |
| **环境注入与存储隔离** | [`PluginStandardEnvBuilder.cs`](../src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs) | 读取 `LWT_VOLUME_DIR`、`LWT_STATE_DIR`、`LWT_SQLITE_PATH`、`LWT_DATA_ROOT`、`LWT_WORKSPACES_ROOT`、`PORT` | 索引缓存与 `vaults.json` 必须写入 `LWT_VOLUME_DIR` / `LWT_STATE_DIR`，热更新不丢失；笔记本体原地挂载，**绝不**拷贝至 `LWT_CODE_DIR`。 |
| **Webview 嵌入容器** | [`PluginWebviewModal.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginWebviewModal.js) | `sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"` | 支持 Pointer/Wheel 交互、剪贴板、文件下载与同源 Cookie。 |
| **设计系统与视觉令牌** | [`wwwroot/app/design-system/`](../src/LinuxWebTool.WebHost/wwwroot/app/design-system/) | 复用 `tokens.primitive.css`、`tokens.semantic.css`、`components.css`、`foundations.css` | 统一暗黑赛博主题变量，满足 `FE-CONTAINER-HEIGHT-LIMIT` 与 `FE-THEME-FORM-CONTROL-DARK`。 |
| **目录选择器组件** | [`DirectoryTreePicker.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/files/DirectoryTreePicker.js) | 借鉴其交互规范（输入路径直跳、展开祖先链、关键字过滤、禁用路径、目标徽章） | 插件独立托管在 `/plugins/obsidian-vault/`，建议后端提供轻量目录浏览接口 `/api/v1/fs/browse`（附 `.obsidian/` 识别徽章与权限/只读状态），前端复用同名交互心智，零侵入宿主。 |
| **Monaco 编辑器资源** | [`vendor/monaco/`](../src/LinuxWebTool.WebHost/wwwroot/app/vendor/monaco/) | **v2 降为备选/不默认依赖**（首期已切换 CM6 + `@codemirror/merge`） | 保留作为认知备选：仅在需要 VS Code 级代码文件编辑（如编辑 `.js`/`.css` 片段）时再按绝对路径 `/app/vendor/monaco` 懒加载。 |
| **文件树与路径工具** | [`utils/fileTree.js`](../src/LinuxWebTool.WebHost/wwwroot/app/utils/fileTree.js) + [`utils/filePaths.js`](../src/LinuxWebTool.WebHost/wwwroot/app/utils/filePaths.js) | 借鉴或直接参考 `buildFileTree`、`flattenFileTree`、`getAncestorDirectories`、`buildFileBreadcrumbs`、`getRelativePath` | 可快速构建支持展开折叠与祖先自动聚焦的多级目录树（注意扩展文件夹笔记徽章与单击打开策略）。 |
| **Go 插件样板与契约** | [`plugins/notify-center/`](../plugins/notify-center/) · [`plugins/panorama-360/`](../plugins/panorama-360/) | 借鉴 `embed.go`（`//go:embed all:ui`）、原子写盘模式、`interface.services` 声明、`security.allowedCallers` | 遵循仓库最新 Go 1.24 插件布局，兼容在线热更新。 |
| **跨插件协同生态** | `notify-center` · `mcp-bridge` / 宿主 `/mcp` | 通过 `POST /api/Plugins/Invoke` 互调或注册 MCP 工具 | 可选联动：AI 助手检索/沉淀笔记；监控或同步异常经 `notify-center` 推送。 |
| **多格式附件预览套件** | [`wwwroot/app/components/preview/`](../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/) | 参考其按类型分发逻辑（PDF/图片/音视频/Office/EPUB） | Obsidian Vault 常内嵌图片/PDF/音频；插件原生处理常见图片/PDF/音视频流式返回，Office/EPUB 等重格式可引导至宿主文件预览或 Phase 3 集成。 |

### 2.2 现有基础设施的边界与不可直接复用项

| 现有设施 | 限制与原因 | 应对策略 |
| :--- | :--- | :--- |
| **`Dockerfile` 运行时** | `runtime-deps:10.0-alpine`（musl），**无 Node.js / Python / Go 运行时** | 不可直接写 Node/Python 桥接脚本；采用 Go `CGO_ENABLED=0` 静态 ELF。 |
| **`plugins/_runtime/lib` 共享库** | 面向「Node 运行时自准备 + 侧车进程」（见[分册 13](./plugin-development-guide/13-bridge-shared-runtime-library.md)） | Go 原生单二进制无需 Node 自举与侧车监护，仅借鉴其原子写盘与状态拆分理念。 |
| **`wwwroot/app/utils/markdown.js`** | 零依赖正则行级渲染器（约 184 行），仅覆盖基础 GFM | **不足以**支撑 Obsidian 语法（无 `[[wikilink]]`、`![[embed]]`、Callout、Frontmatter、任务列表、`%%注释%%`、`==高亮==`、嵌套列表）。改为后端 Goldmark 权威解析 + 安全 HTML 输出，或仅在兜底/摘要场景使用。 |
| **`FilesController` / `FilesView`** | 面向通用单文件操作，无 Vault 概念 | 无 WikiLink 解析、无反向链接图、无 Tag/Frontmatter 聚合、无 Folder Notes 语义、无全文索引与 `.trash/` 语义。 |
| **宿主 MCP 工具注册** | [`PluginsMcpToolProvider.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.cs) · [`PluginsMcpToolProvider.Notify.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.Notify.cs) | 实测目前宿主 `/mcp` **不支持**插件声明式动态注册 MCP 工具，`notify_*` 为 C# 硬编码 | 按[分册 14](./plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)原则，不在未确认前擅改宿主 C#；插件侧先实现标准 Streamable HTTP `/mcp`，并在 §5.7 提供 A/B/C 三条接入路线供确认。 |
| **已分配端口段** | 实测 `plugins/*/plugin.json` 中 `18080~18107` 已被占用（`net-doctor` 为 `18107`） | 为 `obsidian-vault` 分配新端口 **`18108`**（`portConflictPolicy: "strict"`）。 |

> [!NOTE]
> **同源复用 Monaco 的关键约束**：实测 [`files-monaco-editor-design-and-contract.md`](./files-monaco-editor-design-and-contract.md#L53-L55) 指出，Monaco Worker 工厂在 Blob 内 `importScripts`，**必须使用绝对 URL**（例如 `window.location.origin + '/app/vendor/monaco/vs'`），否则子路径 `/plugins/obsidian-vault/` 下会 404；且 `loader.js` 只能注入一次。

---

## 3. 业界主流方案调研与对比

### 3.1 自托管 / Web 端查看与管理 Obsidian Vault 的五类路线

| 路线 / 代表项目 | 技术栈与部署形态 | 核心优势 | 核心局限（相对 LWT 场景） | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 容器化桌面 Obsidian**<br/>如 `obsidian-remote`、浏览器 Shim 类项目（如 `Ignis`） | Docker 内运行完整桌面 Obsidian + HTML5/VNC 串流（或试验性前端 Shim） | 原生体验与社区插件兼容性最完整（远程桌面流方案）。 | 内存开销大（常需数百 MB~1 GB+）、依赖 X11/glibc（与 Alpine 冲突）、画面串流延迟与移动端触控差、难以提供 REST/MCP API 融入 LWT 生态。 | 重度依赖桌面插件且不介意高资源开销的远程工作站。 |
| **B. 静态站点发布器**<br/>**Quartz**（`jackyzha0/quartz`） | Node.js / TypeScript 静态构建 + Nginx | Obsidian 生态发布标杆：原生支持 `[[wikilink]]`、反链、局部图谱、搜索、美观主题。 | **纯只读**（无法新建/编辑/移动/删除笔记），需要 Node 构建流程与重建延迟，不适合日常管理 Vault。 | 对外公开的 Digital Garden / 静态文档站。 |
| **C. Web 原生类 Obsidian 替代品**<br/>**SilverBullet**、**TriliumNext**、**Logseq** | SilverBullet（Web 原生 Markdown 工作台）/ TriliumNext（Node.js + 自有 SQLite）/ Logseq（local-first） | SilverBullet 对 Markdown 文件夹友好、可编程查询强；TriliumNext 树形笔记强大。 | 需独立容器/运行时；TriliumNext 脱离裸 `.md` 文件存储；对 Obsidian 特有约定（`.obsidian/`、Folder Notes、Canvas、Properties）并非一等兼容。 | 愿意迁移工具链、寻找 Obsidian 替代品的用户。 |
| **D. 私有同步后端 + 原生客户端**<br/>**Self-Hosted LiveSync**（CouchDB）、Syncthing、WebDAV/Nextcloud | 服务端仅做存储/同步，读写在本地 Obsidian App 完成 | 多端离线体验与桌面插件兼容性最佳，加密同步可靠。 | 解决的是「同步」而非「在浏览器里免装客户端查看和管理」；仍需在终端设备安装 Obsidian。 | 已有固定桌面/手机客户端的多端同步主力方案。 |
| **E. 轻量自研 Vault 插件（本方案）**<br/>借鉴 **Opensidian**（`markusbegerow/opensidian`）与 **IWE** 等轻量架构 | Go 静态 ELF 后端 + 文件监听/索引 + 原生 Web 前端 + `[[wikilink]]`/反链/图谱 | **零额外运行时、内存 ~15–40 MB、直接读写原生 `.md`、深度集成 LWT 鉴权/热更新/MCP/移动端、Folder Notes 一等支持**。 | 需要自行维护 Obsidian 扩展语法子集与前端交互，不兼容桌面端第三方 JS 插件。 | **LWT 服务器内置知识库查看、管理、快速编辑与 AI 协作**（推荐）。 |

### 3.2 Obsidian 社区「Folder Notes（文件夹笔记）」主流方案对比

用户需求明确聚焦于「**便于查看和管理 Obsidian 文件夹笔记**」。社区中已经形成成熟的 MOC（Map of Content）工作流，核心代表有三个插件：

| 社区插件 | GitHub 项目 | 核心理念 | 对本插件的可借鉴设计 |
| :--- | :--- | :--- | :--- |
| **Folder Notes** | [`LostPaul/obsidian-folder-notes`](https://github.com/LostPaul/obsidian-folder-notes) | 为每个文件夹绑定一篇同名/索引笔记，点击文件夹直接打开着陆页（类 Notion 页面），使文件夹与笔记合一。 | 1. 兼容多种存储约定（见 §5.3）；<br/>2. 目录树中点击**文件夹标题**打开笔记、点击**箭头**展开/收起子项；<br/>3. 文件夹缺失笔记时支持一键创建。 |
| **Waypoint** | [`IdreesInc/Waypoint`](https://github.com/IdreesInc/Waypoint) | 在指定标记范围内自动生成该目录及子目录的链接 TOC（目录树），保持 MOC 与文件系统同步。 | 用显式成对标记（如 `<!-- lwt:toc:start -->` / `<!-- lwt:toc:end -->`）隔离自动生成内容与用户手写正文，避免覆盖人工笔记。 |
| **Zoottelkeeper** | [`akosbalasko/zoottelkeeper-obsidian-plugin`](https://github.com/akosbalasko/zoottelkeeper-obsidian-plugin) | 监听 Vault 目录变化，自动为文件夹维护索引文件（支持增删改移动后同步更新）。 | 基于文件变更事件做增量索引刷新，但**默认不主动修改用户 `.md` 文件**（改为实时渲染「虚拟文件夹仪表盘」，用户显式确认才写回文件）。 |

---

## 4. 第三方库选型与复用性评估

### 4.1 后端 Go 核心库（原则：优先 `CGO_ENABLED=0` 纯 Go、零 C 依赖）

| 能力层 | 备选方案 | 评估结论 | 选型建议 |
| :--- | :--- | :--- | :--- |
| **Markdown AST 解析** | ① `yuin/goldmark` + `go.abhg.dev/goldmark/wikilink`<br/>② 纯前端解析（`marked`/`markdown-it`）<br/>③ 手写正则解析（类似 `utils/markdown.js`） | ③ 边界脆弱且难维护；② 若后端还要建反链/标签图谱，会造成前后端双份解析逻辑漂移；① Goldmark 是 Go 生态事实标准，AST 扩展清晰、默认安全、一次解析同时产出 HTML + 链接/标签/标题大纲。 | **选 `yuin/goldmark` + `goldmark-wikilink`**，再编写小型 AST 扩展处理 Callout（`> [!NOTE]`）、Embed（`![[...]]`）、`==高亮==`、`#标签`、`%%注释%%`、`^block-id`。 |
| **YAML Frontmatter** | `gopkg.in/yaml.v3`（或其维护分支） | 轻量成熟、纯 Go；支持解析 `title`、`aliases`、`tags`、`cssclasses`、`created`/`updated` 与任意自定义 Properties。 | **引入**。写回 Properties 时优先保留原始键序与未知字段，避免破坏桌面端 Dataview / Properties 数据。 |
| **索引与全文检索** | ① **内存倒排/子串索引 + JSON 原子缓存**<br/>② **`modernc.org/sqlite` + FTS5**<br/>③ `bleve` | ③ `bleve` 二进制体积与内存偏大、配置较重；① 零依赖、二进制 < 15MB、适合 `< 3,000` 篇笔记；② 纯 Go 无 CGo、支持 SQL 查询/排序/FTS5，但二进制会增加约 8–15 MB 且需注意**中文分词**。 | **Phase 1 用方案 ①**（与 `notify-center` 一致，极简极轻）；**Phase 2 按库规模升级方案 ②**，中文检索注意 FTS5 `trigram` tokenizer 至少需 3 字符匹配，**2 字中文词需自动回退 `LIKE` 或双字 n-gram 列**。 |
| **文件变更监听** | `fsnotify/fsnotify` + 轻量定时补偿扫描 | 跨平台成熟纯 Go；但 NFS / CIFS / 部分 Docker bind mount 下可能丢失 inotify 事件。 | **`fsnotify` 主监听（防抖 300ms）+ 手动刷新 / 可选低频增量 mtime 扫描兜底**。 |
| **静态资源打包** | Go 标准库 `embed` | 零外部依赖，与 [`plugins/notify-center/embed.go`](../plugins/notify-center/embed.go) 完全一致。 | **使用 `//go:embed all:ui`**，单二进制分发，热更新原子替换。 |
| **MCP 服务端 SDK** | ① **`mark3labs/mcp-go`**<br/>② **`modelcontextprotocol/go-sdk`**（官方） | ② 为官方标准实现，长期规范一致性最好；① 生态成熟、boilerplate 少，**Streamable HTTP** 与 SSE 开箱即用（`server.NewStreamableHTTPServer`）。 | 若插件自暴露 `/mcp` Streamable HTTP，**Phase 1 推荐评估 `mark3labs/mcp-go`**（落地最快）；若偏好官方长期演进且可接受少量 transport 适配，选 `modelcontextprotocol/go-sdk`。两者均为纯 Go，兼容 `CGO_ENABLED=0`。 |

### 4.2 前端编辑器对比（v2：首期直上 CodeMirror 6）

| 编辑器 | 底层架构 | Live Preview / 模式 | 中文与移动端 | 包体 / 集成成本（零构建约束） | LWT 适用结论 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **CodeMirror 6** | 函数式模块化状态树（Obsidian / SilverBullet 本体内核） | **最佳**：可定制行内 Live Preview（光标行展开源码，移开即渲染） | 移动端与输入法兼容性好（需守卫 `view.composing`） | **开发期单次 `esbuild` 预打包为 `ui/vendor/cm6-obsidian.bundle.js`**（估 ~300–450 KB / gzip ~100–150 KB），运行时零 Node 依赖 | **Phase 1（首期）首选**：同时含 `@codemirror/merge` 做冲突对比。 |
| **Monaco Editor** | VS Code 内核 | 源码高亮 + 双栏预览（不支持行内隐藏语法） | 桌面极佳，移动端偏弱 | 0 新增体积（复用 `/app/vendor/monaco`），但需处理子路径 Worker 绝对 URL | 不再作为默认编辑器（降为可选代码编辑兜底）。 |
| **Vditor** | Lute（Go 编译 TS/WASM） | 即时渲染（IR）+ 分栏 + WYSIWYG；内置 KaTeX/Mermaid | 中文文档好，功能全 | 包体较大，样式强耦合，暗黑赛博定制成本高 | 备选（若更看重开箱即用而非 Obsidian 风格一致）。 |
| **Milkdown** | ProseMirror + 插件体系 | 真 WYSIWYG（Notion 风格） | 良好 | 生态偏框架化，Obsidian 语法无损 Markdown round-trip 成本高 | 不推荐作为核心 Vault 编辑器。 |
| **ByteMD** | CodeMirror 6 + Remark/Rehype | 分栏预览 | 良好 | 轻量，但不是行内 Live Preview | 备选。 |
| **Toast UI Editor** | `toastmark` | 分栏 + WYSIWYG | 一般 | 维护放缓、包体偏重 | 不推荐。 |

**CM6 Live Preview 可借鉴的开源实现与落地优化**：
- **架构参考**：[**`silverbulletmd/silverbullet`**](https://github.com/silverbulletmd/silverbullet)（CM6 驱动的纯 Markdown 文件知识库，光标感知隐藏语法）与 [**`@atomic-editor/editor`**](https://github.com/atomic-editor/editor)（将 `inlinePreview`、`imageBlocks`、`tables`、`wikiLinks` 拆分为独立 CM6 模块）。
- **Phase 1 CM6 装饰范围（聚焦高价值、防过度工程）**：
  - **首期实现**：标题（`#`–`######`）、粗体/斜体/删除线/行内代码/`==高亮==`、引用与 **Callout（`> [!NOTE]`）**、可点击任务复选框（`- [ ]` / `- [x]`）、可点击 WikiLink（`[[target|alias]]`）与 `[[` 自动补全、标签（`#tag`）、分隔线、围栏代码块高亮、图片内嵌预览（`![[img.png]]`）、YAML Frontmatter 折叠/属性摘要、光标所在行自动展开原始语法。
  - **三视图切换**：`Live Preview（默认）` / `Source 源码模式` / `Reading 阅读模式（Goldmark 渲染 HTML）`——复杂表格与嵌套语法总有 100% 保真的阅读兜底。
  - **关键避坑（中文 IME）**：构建装饰的 `ViewPlugin` 必须守卫 `if (update.view.composing) return;`，防止拼音输入组合态被 `Decoration.replace` 打断导致吞字或光标跳动。
  - **零构建约束合规**：在开发机通过一次性脚本（如 `scripts/build-cm6-bundle.mjs` + `esbuild`）输出单个自包含 ESM 文件并提交为离线 vendor 资产；容器构建与运行时**完全不需要 Node.js**，也严禁外链 CDN。

### 4.3 关系图谱、JSON Canvas 与扩展渲染库

| 场景 | 候选库对比 | 选型建议 |
| :--- | :--- | :--- |
| **笔记关系图谱（Local / Global Graph）** | **D3-force**（Obsidian 原生路线，物理参数可控，Canvas 渲染轻量） vs **Cytoscape.js**（强于图算法与复合节点分组） vs **Sigma.js + Graphology**（WebGL 适合数万节点但卡片表现弱） vs **Apache ECharts**（配置简单但白板/图谱探索体验较硬） | **Phase 2 采用 `d3-force` + Canvas 2D**（几百~数千节点 60fps 流畅、包体极小、暗黑主题配色易控）；若后续超万级节点再评估 Sigma.js。 |
| **`.canvas`（JSON Canvas 开放规范）** | `.canvas` 本质是带绝对坐标 `(x, y, width, height)` 的矩形卡片与有向边，**并非**力导向图。 | **Phase 3 自写轻量 HTML/CSS 绝对定位 + SVG 连线视口**（支持平移/缩放/文本卡片/文件链接跳转/分组框），零重型库依赖。 |
| **Mermaid / LaTeX（KaTeX）** | 离线本地 vendor 脚本（严禁直连外网 CDN）。 | **Phase 2/3 按需懒加载**，仅在当前笔记含 ```` ```mermaid ```` 或 `$...$` 时动态加载本地静态资源。 |

---

## 5. 目标架构与核心技术方案

### 5.1 系统架构图

```mermaid
flowchart LR
    Browser["用户浏览器<br/>(CM6 Live Preview / Reading / Diff)"] -->|"HTTP/HTTPS + lwt_token Cookie<br/>/plugins/obsidian-vault/*"| Ingress["LWT C# WebHost<br/>PluginIngressMiddleware<br/>(subpath_proxy + platform_session)"]
    Agent["AI Agent / 外部 MCP 客户端"] -.->|"Streamable HTTP /mcp<br/>或宿主 /mcp (Option B/C)"| Svc
    Ingress -->|"StripPrefix 反向代理<br/>127.0.0.1:18108"| Svc["obsidian-vault Go 微服务<br/>(CGO_ENABLED=0 静态 ELF)"]

    subgraph GoInternal["obsidian-vault 内部模块"]
        API["HTTP API + SSE + MCP<br/>(/api/v1/*, /mcp, /health)"]
        VaultGuard["Vault 注册表与路径沙箱<br/>(默认空 + 高危路径拦截 + EvalSymlinks)"]
        ObsCfg[".obsidian/ 只读配置适配器<br/>(app.json / folder-notes data.json)"]
        FolderEngine["Folder Notes 识别引擎<br/>(Obsidian 标准 + 虚拟仪表盘)"]
        Parser["Goldmark Obsidian 解析器<br/>(WikiLink/Callout/Tag/Frontmatter)"]
        Indexer["索引与搜索引擎<br/>(Phase 1 内存 -> 进阶 SQLite FTS5)"]
        Watcher["fsnotify + 增量 mtime 兜底"]
        Assets["安全附件流与 .trash 回收站"]
    end

    Svc --> API
    API --> VaultGuard
    API --> ObsCfg
    API --> FolderEngine
    API --> Parser
    API --> Indexer
    API --> Assets
    Watcher --> Indexer
    VaultGuard --> VaultFS["用户选择的任意 Obsidian Vault 目录<br/>(原地读写 .md，绝不侵入 LWT_CODE_DIR)"]
    Indexer --> VolDir["LWT_VOLUME_DIR<br/>(vaults.json / index cache)"]
    Svc -.->|"可选通知"| Notify["notify-center"]
```

### 5.2 插件目录与持久化隔离（对齐 Schema v3.1）

```text
plugins/obsidian-vault/
├── plugin.json                # Schema v3.1 清单（端口 18108，subpath_proxy）
├── embed.go                   # //go:embed all:ui
├── go.mod / go.sum
├── cmd/obsidian-vault/
│   └── main.go                # CLI 入口：serve --listen 127.0.0.1:{port} --state-dir {stateDir}
├── internal/
│   ├── model/                 # Vault、NoteNode、FolderOverview、LinkEdge、Frontmatter
│   ├── security/              # 路径穿越校验、EvalSymlinks、高危根拦截、.obsidian 保护、HTML Sanitizer
│   ├── obsidianconfig/        # 只读解析 .obsidian/app.json 与 obsidian-folder-notes/data.json
│   ├── store/                 # LWT_VOLUME_DIR 下 vaults.json（默认空）与配置原子读写
│   ├── parser/                # Goldmark + WikiLink + Callout + Frontmatter + TOC 标记块
│   ├── folder/                # Folder Notes 约定识别与虚拟仪表盘聚合
│   ├── index/                 # 倒排/标签/反链图索引（预留 FTS5 接口抽象）
│   ├── watcher/               # fsnotify 防抖监听 + 低频增量补偿 + SSE 广播
│   ├── mcp/                   # Streamable HTTP MCP 工具定义（复用 Vault/Search/Note 服务层）
│   └── server/                # REST API、/api/v1/fs/browse、附件流、ETag 乐观锁、嵌入式 UI 托管
└── ui/                        # 纯原生 ESM 前端（零构建，复用 LWT CSS tokens）
    ├── index.html
    ├── app.js
    ├── vendor/
    │   └── cm6-obsidian.bundle.js  # 开发期 esbuild 预打包（含 CM6 + @codemirror/merge）
    ├── components/            # 空态引导/目录选择器、侧栏树、文件夹仪表盘、CM6 编辑器、阅读视图、搜索/反链
    └── styles/
```

**存储分离原则**：
- **`LWT_CODE_DIR`**（只读代码/二进制，热更新会整包覆写）：仅放二进制与嵌入静态资源。
- **`LWT_VOLUME_DIR`**（持久卷）：存放 `vaults.json`、用户偏好（默认 Folder Note 约定、排除规则）、索引缓存 `index.db` 与缩略图缓存。
- **用户 Vault 目录**（如 `/data/lwt/notes/my-vault`）：用户显式注册授权，**原地直接读写 `.md` 与附件**，插件卸载/升级/热更新绝不删除或损坏笔记。

### 5.3 Folder Notes（文件夹笔记）与 Obsidian 标准兼容机制

为深度兼容已有标准 Obsidian Vault，引擎新增 **`.obsidian/` 只读配置适配器**：
- **读取 `.obsidian/app.json`**：遵循用户的 `attachmentFolderPath`（附件目录）、`newFileFolderPath`（新建笔记默认目录）、`newLinkFormat`（`shortest` / `relative` / `absolute`）、`useMarkdownLinks` 与 `userIgnoreFilters`（忽略规则）。
- **读取 `.obsidian/plugins/obsidian-folder-notes/data.json`**（如已安装 LostPaul 插件）：自动识别用户设置的存储位置、索引文件名规则与「隐藏文件夹笔记」开关；若不存在该配置，则按以下顺序自动探测：
  1. **文件夹内同名**（`LostPaul/obsidian-folder-notes` 默认推荐）：`Projects/Projects.md`
  2. **文件夹内索引**：`Projects/index.md` 或 `Projects/README.md`
  3. **文件夹外同名**：`Projects.md`（与 `Projects/` 同级）
- **硬安全边界**：`.obsidian/` 目录一律**只读**，严禁插件写入或修改桌面端配置，防止同步冲突或损坏现有插件设置。
- **默认空 Vault 体验**：首次启动 `vaults.json` 为空时，展示引导页与目录浏览器（支持输入路径直跳、识别并高亮含 `.obsidian/` 的标准 Vault 文件夹）；**提示容器可见范围边界**——只能选择已挂载到容器内的路径（如 `prodfordev` 的 `/data/lwt`、`/root`），未挂载的宿主机路径需先配置 Docker 挂载卷。

**交互与展示设计**：
- **目录树徽章**：绑定了 Folder Note 的文件夹旁显示专属笔记小图标；**点击文件夹名称**直接打开其 Folder Note / 仪表盘，**点击折叠箭头**展开或收起子目录，避免把同名 `.md` 在树中重复显示（可在设置中切换「隐藏已绑定文件」）。
- **双层文件夹视图**：
  - **顶部（笔记正文区）**：若存在 Folder Note 则渲染其正文与 Frontmatter 属性；若不存在则提供「一键创建 Folder Note（按当前首选约定）」按钮。
  - **底部（虚拟目录仪表盘，默认开启、零文件侵入）**：后端实时聚合该文件夹下的直接子文件夹、笔记列表（标题、摘要、标签、修改时间、反链数），支持按更新时间/名称/标题排序、网格/列表切换与关键词过滤。
- **可选物理 TOC 同步**：仅当用户明确点击「写入/更新目录索引」时，在 Folder Note 的 `<!-- lwt:toc:start -->` 与 `<!-- lwt:toc:end -->` 标记之间生成标准 Obsidian `[[wikilink]]` 树；若标记不存在则追加到文末，绝不修改标记外的手写内容。
- **批量整理操作**：支持新建笔记、新建子文件夹（可选同步创建 Folder Note）、重命名/移动（Phase 2 可选提示或自动更新入站 `[[wikilink]]`）、删除至 `.trash/` 与回收站恢复。

### 5.4 安全、并发与边界防护矩阵

| 风险 / 边界场景 | 防御机制 |
| :--- | :--- |
| **路径穿越与软链逃逸** | 所有 API 接收 Vault 内相对路径；服务端强制 `filepath.Clean` + 禁止 `..` / 空字节 / 绝对路径 + `filepath.EvalSymlinks` 后校验 `strings.HasPrefix(resolved, vaultRealRoot + sep)`，失败返回 `403 Forbidden`。 |
| **误伤系统/桌面配置** | 默认忽略 `.git/`、`node_modules/`、`.DS_Store`；**默认只读保护 `.obsidian/`**（仅按需读取 `app.json` 中的附件目录 `attachmentFolderPath` 等只读配置，拒绝写/删请求）。 |
| **任意目录选择的系统保护** | 允许选择任意容器内可见目录，但对 `/`, `/etc`, `/proc`, `/sys`, `/dev`, `/bin`, `/sbin`, `/usr`, `/lib`, `/app/data` 默认**拒绝挂载或强制只读提示**；仅返回目录名用于浏览选择器（`/api/v1/fs/browse`），不暴露无关文件内容。 |
| **并发编辑冲突（与桌面 Obsidian / Git / Syncthing）** | `GET /api/v1/note` 返回 `ETag`（SHA256 内容哈希）；`PUT /api/v1/note` 支持 `If-Match` 乐观锁。若磁盘文件已被外部修改，返回 `409 Conflict` 并附最新内容哈希/正文，前端弹出对比对话框（使用 CM6 **`@codemirror/merge`**），用户选择「覆盖 / 另存为副本 / 采用磁盘版」，**绝不静默丢稿**。 |
| **写入中途崩溃导致文件损坏** | 保存笔记采用**同目录临时文件 + `fsync` + `os.Rename` 原子替换**；保留原有文件权限位。 |
| **误删笔记** | 删除默认执行移入 `<vault>/.trash/`（遵循 Obsidian 习惯，重名追加时间戳后缀），并提供回收站查看与一键还原接口。 |
| **XSS 与恶意链接** | Goldmark 默认转义/剔除原始 HTML；自定义 URL 校验阻断 `javascript:`、`vbscript:`、`data:`（白名单仅放行 `http/https/mailto/tel/#/` 及 Vault 内相对链接）。 |
| **附件鉴权与路径解析** | `![[image.png]]` / `![](rel/path.png)` 按 Obsidian 最短路径规则解析到真实附件文件，输出相对 URL `./api/v1/asset?vault=...&path=...`（依赖同源 `lwt_token` Cookie），**严禁**暴露 `http://localhost:<port>`（军规 #11）。支持 `Range` 断点续传与 `Cache-Control` ETag 缓存。 |
| **WikiLink 同名消歧** | 索引维护「规范相对路径表」与「文件名（stem）→ 路径列表」映射；优先匹配精确路径，其次同目录，再按最短路径规则匹配；解析失败标记为「断链（Ghost Link）」，点击可一键新建对应笔记。 |
| **中文全文搜索** | Phase 1 内存索引直接支持中文子串匹配（大小写不敏感）与路径/标签/标题加权排序；Phase 2 引入 `modernc.org/sqlite` FTS5 时，对于长度 `< 3` 的中文查询词自动走 `LIKE` 或双字 n-gram 辅助列，规避 `trigram` 最小 3 字符限制。 |
| **大目录与乱序请求** | 目录树支持懒加载/展开态记忆；前端切换笔记维护 `AbortController` + 递增 `seq`，丢弃陈旧响应；静态大附件（>10MB）流式透传不进内存。 |
| **网络挂载无 inotify** | `fsnotify` 事件防抖 `300ms` 增量更新单文件索引，同时提供手动「重新索引」按钮与可选后台低频 mtime 差量扫描。 |
| **移动端与视口规范** | 窄屏采用侧栏抽屉 + 底部快捷操作栏；遵循 `FE-CONTAINER-HEIGHT-LIMIT`（内部独立滚动容器，`flex-1 min-h-0 overflow-auto`）。 |

### 5.5 核心 REST API 契约草案

所有路径均相对于挂载前缀 `/plugins/obsidian-vault/`：

| 方法与路径 | 说明 | 关键参数 / 安全约束 |
| :--- | :--- | :--- |
| `GET /health` | 存活与就绪探针 | 返回 `{ ok, version, vaultCount, indexing }` |
| `GET /api/v1/fs/browse?path=...` | 目录选择器浏览（仅返回子目录名、是否只读、是否含 `.obsidian/` 标记） | 不返回任意文件内容；拦截 `/proc`、`/sys`、`/dev` 等伪文件系统 |
| `POST /mcp` | 标准 MCP Streamable HTTP 端点（工具见 §5.7） | 复用 `platform_session` 或 Bearer API Key 校验；写工具强制 `expectedEtag` / `append` / `dryRun` |
| `GET /api/v1/vaults` | 列出已注册 Vault 与状态（**首次默认为空 `[]`**） | 返回 ID、名称、根目录、笔记数、最近索引时间、只读标志、已识别的 Obsidian 配置摘要 |
| `POST /api/v1/vaults` / `DELETE /api/v1/vaults/{id}` | 注册 / 移除 Vault（仅解除挂载，**不删磁盘文件**） | 校验目录存在且可读；支持 `readOnly` 开关 |
| `GET /api/v1/tree?vault={id}&hideFolderNotes=true` | 获取目录树与 Folder Note 绑定关系 | 附带节点数、子项统计、绑定类型（`same-name`/`index`/`external`） |
| `GET /api/v1/folder-overview?vault={id}&path=...` | 获取文件夹仪表盘聚合数据 | 返回 Folder Note 摘要、子文件夹卡片、子笔记元数据列表、标签汇总 |
| `GET /api/v1/note?vault={id}&path=...` | 读取笔记（原始 Markdown + Goldmark HTML + Frontmatter + 大纲 + 响应头 `ETag`） | 仅允许 `.md` 文本；支持 `?raw=1` |
| `POST /api/v1/note` | 新建笔记或一键创建 Folder Note | 支持可选模板头、禁止覆盖已有文件 |
| `PUT /api/v1/note` | 保存笔记（要求请求头 `If-Match: <ETag>`） | 原子写盘；冲突返回 `409 Conflict` |
| `POST /api/v1/note/move` | 重命名或移动笔记/文件夹 | Phase 2 可选 `updateBacklinks: true` 预览/批量更新入站链接 |
| `DELETE /api/v1/note?vault={id}&path=...` | 安全删除（移入 `.trash/`） | 仅显式 `permanent=true` 时物理删除且需二次确认 |
| `POST /api/v1/folder/sync-toc` | 显式更新 Folder Note 内 `<!-- lwt:toc -->` 标记块 | 默认关闭自动调用，仅用户主动触发 |
| `GET /api/v1/search?vault={id}&q=...&tag=...&limit=50` | 搜索笔记（标题/正文/路径/标签/别名） | 返回命中片段高亮、分数、路径与 Folder Note 标记 |
| `GET /api/v1/links?vault={id}&path=...` | 查询指定笔记的正向链接（Outlinks）、反向链接（Backlinks）与断链 | Phase 2 扩展 `GET /api/v1/graph?vault={id}&center=...&depth=2` |
| `GET /api/v1/asset?vault={id}&path=...` | 安全读取 Vault 内图片/PDF/音频等附件 | 支持 `Range`、ETag 与白名单 `Content-Type`（`svg` 强制防脚本或 `attachment`） |
| `GET /api/v1/trash` / `POST /api/v1/trash/restore` | 浏览与还原 `.trash/` 内容 | 防覆盖同名文件 |
| `GET /api/v1/events?vault={id}` | SSE 增量变更推送 | 通知前端刷新当前目录树/外部更新提示（复用 `notify-center` SSE 模式） |

### 5.6 `plugin.json` 清单草案（Schema v3.1）

```json
{
  "manifestVersion": 3,
  "id": "obsidian-vault",
  "name": "Obsidian 笔记库",
  "category": "Productivity",
  "version": "0.1.0",
  "description": "轻量浏览、搜索、编辑与管理服务器上的 Obsidian Vault 文件夹笔记（支持 WikiLink、反向链接、Folder Notes 与关系图谱）",
  "icon": "🗂️",
  "profile": "Resident",
  "runtime": "native",
  "entrypoint": "obsidian-vault",
  "source": "package",
  "target": "container",
  "arguments": [
    "serve",
    "--listen",
    "127.0.0.1:{port}",
    "--state-dir",
    "{stateDir}"
  ],
  "network": {
    "mode": "port",
    "port": 18108,
    "portEnv": "PORT",
    "portConflictPolicy": "strict",
    "authMode": "inherit"
  },
  "ingress": {
    "enabled": true,
    "scope": "standard",
    "routes": [
      {
        "name": "obsidian-vault-console",
        "purpose": "web",
        "match": { "path": "/", "pathType": "Prefix", "aliases": [], "headers": {} },
        "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
        "security": { "auth": "platform_session" },
        "transport": { "mode": "subpath_proxy", "bufferPolicy": "default" },
        "rewrite": { "cookiePath": true, "location": true },
        "fallback": { "onUnauthorized": "reject_json", "onFailure": "status_code_502" }
      }
    ]
  },
  "supervision": {
    "autoRestart": true,
    "autoStart": false,
    "flappingThresholdSec": 20,
    "maxCrashRetries": 3
  },
  "ui": {
    "entry": "ui/index.html",
    "title": "Obsidian 笔记库",
    "icon": "🗂️"
  },
  "archetype": {
    "profile": "Resident",
    "lifecycle": "SourceCompiled",
    "protocol": "Http",
    "language": "go"
  },
  "layout": {
    "sourceEntry": "cmd/obsidian-vault/main.go",
    "targetArtifact": "obsidian-vault",
    "storageDir": "storage",
    "runtimeDir": "run"
  },
  "build": {
    "toolchain": "go",
    "command": "CGO_ENABLED=0 go build -ldflags \"-s -w\" -o obsidian-vault ./cmd/obsidian-vault",
    "fallbackCommand": "go build -o obsidian-vault ./cmd/obsidian-vault",
    "artifacts": ["obsidian-vault"],
    "watch": ["cmd/**/*.go", "internal/**/*.go", "ui/**/*"],
    "autoCompileOnSave": true,
    "timeoutSeconds": 120,
    "cleanTargets": ["obsidian-vault"]
  },
  "interface": {
    "protocol": "Http",
    "endpoint": "http://127.0.0.1:{port}",
    "healthEndpoint": "/health",
    "services": {
      "vault-api": {
        "description": "Obsidian Vault 检索、目录总览与笔记读写服务",
        "operations": ["listVaults", "searchNotes", "getNote", "folderOverview"]
      }
    }
  },
  "probes": {
    "liveness": { "type": "http", "path": "/health", "intervalSec": 30 }
  },
  "resources": {
    "limits": { "cpu": "1000m", "memory": "256Mi", "pids": 50 },
    "requests": { "cpu": "50m", "memory": "24Mi" }
  }
}
```

---

### 5.7 MCP 集成路线与平台缺口说明

核查 [`PluginsMcpToolProvider.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.cs) 证实：宿主统一 `/mcp` 端点目前**没有**动态插件 MCP 工具发现机制（`notify-center` 的 `notify_*` 工具是直接硬编码在 C# 中的）。按[分册 14](./plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)原则，列出三条路线供拍板（不擅自修改宿主 C#）：

| 路线 | 做法 | 优点 | 缺点 |
| :--- | :--- | :--- | :--- |
| **Option A（零宿主改动，推荐首期先落）** | 插件自身用 `mark3labs/mcp-go`（或官方 `go-sdk`）暴露标准 Streamable HTTP `/plugins/obsidian-vault/mcp`；同时宿主现有 `plugin_invoke` 亦可直接调用 REST API | 零侵入宿主 C#、支持独立热更新、任何支持 Streamable HTTP 的 MCP 客户端立即可用 | 宿主统一 `/mcp` 工具列表不会自动出现 `obsidian_*` |
| **Option B（仿 `notify-center` 最小宿主改动）** | 在宿主新增 `PluginsMcpToolProvider.Obsidian.cs` 硬编码转发 `obsidian_*` | 改动小，与 `notify-center` 现状一致，立刻出现在宿主 `/mcp` | 每新增一个插件都要改宿主 C#，继续积累硬编码 |
| **Option C（治本：补平台能力，需确认）** | 在 `plugin.json` 新增 `interface.mcp` 声明（或发现接口），由 `PluginsMcpToolProvider` 动态聚合转发并统一受 `AllowPlugins` / `allowedCallers` 管控 | 一次补平台、所有插件长期受益，零重复 C# 代码 | 涉及 C# 宿主、清单 Schema 与架构门禁评审 |

**首期建议暴露的 MCP 工具清单（安全优先）**：
- 只读：`obsidian_list_vaults`、`obsidian_list_folder`（含 Folder Note 与子项摘要）、`obsidian_search`、`obsidian_read_note`（返回正文 + Frontmatter + Outlinks/Backlinks + `etag`）、`obsidian_get_links`
- 受控写（默认支持 `dryRun` 与 Vault 级只读锁）：`obsidian_create_note`（不覆盖）、`obsidian_update_note`（强制 `expectedEtag` 或 `append: true`）、`obsidian_trash_note`（仅移入 `.trash/`，禁止物理删除与写 `.obsidian/`）

---

## 6. 关键架构决策记录（ADR 速览）

1. **为什么选 Go 静态 ELF (`CGO_ENABLED=0`)？**
   生产镜像 Alpine 无 Node/Python/Go 运行时；Go `CGO_ENABLED=0` 静态二进制通吃 Alpine 与 Ubuntu 双底座，预估体积 15–22 MB（不含 SQLite）或 25–35 MB（含 `modernc.org/sqlite`），启动 `< 50ms`，内存 `< 40MB`。
2. **为什么默认「虚拟文件夹仪表盘」而非自动往 `.md` 写 TOC？**
   避免插件在后台静默改动用户笔记引发 Git 噪音或与桌面端 Zoottelkeeper / Waypoint 冲突；用户有需要时可显式触发标记块同步。
3. **为什么 v2 改为首期即上 CodeMirror 6（离线预打包）？**
   避免先做一套 Monaco 再在 Phase 2 推倒重做；CM6 经开发期单次 `esbuild` 打包成 ~300–450 KB 单文件 ESM bundle（运行期零 Node 依赖），自带 `@codemirror/merge` 冲突对比，原生贴合 Obsidian Live Preview 与移动端/IME 体验；同时保留 Reading 阅读模式作为 100% 保真兜底。
4. **为什么默认空 Vault 且需要 `.obsidian/` 只读适配器？**
   用户可自由挂载已有标准 Obsidian Vault，同时确保 `.obsidian/` 配置（桌面插件与设置）绝不会被 Web 端误改写，并阻断 `/etc`、`/proc`、`/app/data` 等高危系统目录被误选。
5. **为什么将 Markdown 解析放在后端 Goldmark 而非纯前端？**
   反向链接、断链检测、标签聚合、MCP 检索与全文索引必须在后端扫描整个 Vault；后端统一使用 Goldmark AST 可确保「索引链接」与「页面渲染链接」100% 一致，同时天然阻断 XSS。
6. **为什么必须检查 `path` 之外的 `EvalSymlinks`？**
   Obsidian Vault 内常见软链；仅做字符串 `filepath.Clean` 无法阻止软链指向宿主敏感目录。

---

## 7. 分阶段实施路线图与验收标准

### 阶段划分

| 阶段 | 核心交付范围 | 关键风险与缓解 |
| :--- | :--- | :--- |
| **Phase 1 — 首期完整闭环（v2）** | 1. Go 1.24 `CGO_ENABLED=0` 插件骨架、Schema v3.1 清单与 `embed.go`；<br/>2. **默认空 Vault 引导** + `/api/v1/fs/browse` 目录选择器（识别 `.obsidian/` 徽章、拦截高危路径）；<br/>3. **`.obsidian/` 只读适配器**（`app.json` + `obsidian-folder-notes/data.json`）+ 三约定兜底 + 虚拟文件夹仪表盘；<br/>4. Goldmark GFM + Frontmatter + `[[wikilink]]`（按 Obsidian 规则消歧）+ Callout + 安全附件流；<br/>5. **CodeMirror 6 离线 Bundle（Live Preview 核心装饰 + Source 源码 + `@codemirror/merge` 冲突对比）** + Reading 阅读模式 + IME `composing` 保护；<br/>6. 内存关键词/标签搜索 + 增改移删（ETag 乐观锁 + `.trash/` 安全删除与还原）+ `fsnotify` / SSE；<br/>7. **首期 MCP Streamable HTTP 端点 `/mcp`**（只读 + 受控写；宿主 `/mcp` 聚合方式待 §5.7 拍板）。 | **风险**：CM6 Live Preview 中文输入法与复杂表格边界。<br/>**缓解**：`view.composing` 守卫 + 首期表格保留 Source/Reading 兜底，不强做表格富编辑 widget。 |
| **Phase 2 — 深度 Obsidian 体验** | 1. 反向链接（Backlinks）/ 正向链接 / 未解析断链面板与一键新建；<br/>2. **局部 & 全局关系图谱**（`d3-force` + Canvas 2D）；<br/>3. 物理 TOC 标记块同步（兼容 Waypoint/Zoottelkeeper）与移动文件时可选更新入站 WikiLink；<br/>4. 大库（`> 3,000` 篇）升级 **`modernc.org/sqlite` + FTS5**（含 2 字中文词兜底）；<br/>5. CM6 增强（表格预览 widget、行内数学/Mermaid 预览）。 | **风险**：`modernc.org/sqlite` 增大二进制体积约 8–15 MB；FTS5 `trigram` 不命中 2 字中文。<br/>**缓解**：按需编译/配置；`< 3` 字符查询自动回退 `LIKE`。 |
| **Phase 3 — 生态协同与高级格式** | 1. `.canvas`（JSON Canvas）只读 HTML/SVG 查看器；<br/>2. 本地离线 Mermaid / KaTeX 按需懒加载；<br/>3. Git 状态只读 badge 与 `notify-center` 提醒联动；<br/>4. 移动端抽屉交互与快捷建笔记打磨。 | 离线资产体积控制（重资产按需懒加载）。 |

### 质量与验收门禁

1. **后端单元测试（Go `go test ./...`）**：
   - 路径穿越防御（`../`、绝对路径、URL 编码逃逸、指向 Vault 外的软链）；
   - 高危目录拦截与 `.obsidian/` 写入拦截；
   - `.obsidian/app.json` 与 `obsidian-folder-notes/data.json` 只读解析及三约定回退；
   - WikiLink `shortest`/`relative`/`absolute` 解析、别名 `[[a|b]]`、锚点 `[[a#h1]]`、断链识别；
   - ETag 并发冲突返回 `409 Conflict` 且旧文件不被破坏；
   - XSS 负例（`<script>`、`javascript:`、`data:text/html`、含脚本的 SVG 附件）；
   - MCP 工具调用：只读检索、写工具 `expectedEtag` 冲突拒绝、`dryRun` 不落盘、禁止写 `.obsidian/`。
2. **CM6 离线打包与静态门禁**：
   - 打包脚本 `scripts/build-cm6-bundle.mjs` 可复现产物 `ui/vendor/cm6-obsidian.bundle.js`（零外网引用、LF 换行）；
   - `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 与 `node .githooks/security-gate.cjs --full` 全绿。
3. **双底座与真机浏览器验收**：
   - 编译 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64` 静态二进制，在 **Ubuntu ProdForDev** 与 **Alpine 正式容器**（按需验证）均可无依赖启动；
   - 浏览器巡检 `/plugins/obsidian-vault/`：空 Vault 引导 → 选择目录并识别 `.obsidian/` → 树展开与 Folder Note 绑定 → **CM6 Live Preview 中文拼音输入不吞字** → 外部修改触发 `@codemirror/merge` 冲突对比 → 附件图片与搜索 → `.trash/` 删除还原 → MCP 客户端实调检索与受控写，**零 `pageerror` 与 Console Error**。

---

## 8. 实施记录与后续演进（2026-12-20）

已按用户确认完成 **Option C（平台级动态 MCP 注册）** 与 **`obsidian-vault` Phase 1 全量闭环**：

### 8.1 已交付资产

1. **平台级动态 MCP 注册（Option C）**：
   - [`PluginUniversalMatrixModels.cs`](../src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginUniversalMatrixModels.cs)：新增 `PluginMcpSpec`、`PluginMcpToolDefinition` 与 `PluginInterfaceSpec.Mcp`；
   - [`PluginJsonContext.cs`](../src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginJsonContext.cs) 与 [`AppJsonSerializerContext.cs`](../src/LinuxWebTool.WebHost/Composition/AppJsonSerializerContext.cs)：完成 Native AOT 源生成序列化注册；
   - [`IMcpToolProvider.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/IMcpToolProvider.cs) & [`McpServerEngine.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/McpServerEngine.cs)：新增向后兼容 `IDynamicMcpToolProvider`，保持静态内置工具优先于动态插件工具；
   - [`DynamicPluginMcpToolProvider.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.cs) & [`DynamicPluginMcpToolProvider.Protocol.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.Protocol.cs)：按 `toolPrefix`、`allowedCallers`、短 TTL 缓存与 `OnPluginStateOrManifestChanged` 事件失效自动发现与转发 Streamable HTTP（JSON / SSE）工具；已在 [`ServiceCollectionExtensions.cs`](../src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs) 注册；
   - 单元测试：[`DynamicPluginMcpToolProviderTests.cs`](../tests/LinuxWebTool.UnitTests/DynamicPluginMcpToolProviderTests.cs)。
2. **`obsidian-vault` 插件（[`plugins/obsidian-vault/`](../plugins/obsidian-vault/)）**：
   - `CGO_ENABLED=0 GOOS=linux GOARCH=amd64` 静态 ELF 单二进制：**8.7 MB**（`go 1.24.0`，零 C 依赖，Alpine / Ubuntu 通吃）；
   - 离线预打包 CodeMirror 6 + `@codemirror/merge` ESM Bundle：[`ui/vendor/cm6-obsidian.bundle.js`](../plugins/obsidian-vault/ui/vendor/cm6-obsidian.bundle.js)（**612.3 KiB**，移除 `@codemirror/language-data` 后由 1.67 MiB 精简至 612 KiB；打包脚本位于 `plugins/obsidian-vault/tools/`）；
   - 默认空 Vault 引导 + `/api/v1/fs/browse` 目录选择器（`.obsidian/` 自动识别、高危目录拦截）；
   - `.obsidian/` 只读配置适配器（`app.json` + `obsidian-folder-notes/data.json`）、三约定 Fallback、虚拟文件夹仪表盘与显式 TOC 标记块同步；
   - 完整双链解析、中文检索、`ETag`/`If-Match` `409` 并发冲突并排对比、`.trash/` 软删还原、`fsnotify` + SSE 推送、以及 8 个 MCP 工具。

### 8.2 实测验证结果

- Go 单测 `go test -v ./...`：**5 组全绿**（parser 2 组 + service/security/trash/MCP 3 组）；
- 静态二进制端到端烟测：`/health`、内嵌 CM6 Bundle、Vault 注册、`.obsidian/` 自动识别与 MCP 中文搜索均通过；
- 前端门禁 `frontend-gate.cjs`（286 文件）：**通过**；
- 安全凭据门禁 `security-gate.cjs --full`（2290 文件）：**通过**；
- LF 换行检查：0 个 CRLF 文件。

### 8.3 后续演进（Phase 2 / Phase 3）

- **Phase 2**：局部/全局关系图谱（`d3-force` + Canvas 2D）、移动文件时可选批量更新入站 WikiLink、大库（>3,000 篇）按需接入 `modernc.org/sqlite` + FTS5；
- **Phase 3**：`.canvas`（JSON Canvas）只读可视化、本地离线 Mermaid / KaTeX 懒加载、Git 只读状态 badge 与 `notify-center` 联动。
