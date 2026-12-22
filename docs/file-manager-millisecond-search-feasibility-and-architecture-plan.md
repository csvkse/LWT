# LinuxWebTool 文件管理「毫秒级快速搜索」可行性与架构方案调研报告

> 调研日期：2026-12-22  
> 范围：仅基于仓库只读代码分析与公开方案资料，不包含构建、部署或实机压测。文中所有延迟、内存、条目上限均为候选参数或验收目标，需在目标 Linux 主机（SSD/HDD、overlayfs、SMB/NFS）实测确认。  
> 约束：生产目标为 .NET 10 Native AOT（Alpine Linux / musl x64/arm64），单容器多目标文件系统（container / host / docker:<id>），前端为原生 ESM 无打包。

---

## 1. 目标边界与结论（Executive Summary）

### 1.1 结论摘要

**可行，但必须拆分为「文件名/路径搜索」与「文件内容全文搜索」两条能力线，并严格限定「毫秒级」的适用条件。**

1. **当前已具备“单目录毫秒级过滤”**：`FilesView.js` 已对当前目录 `entries` 做前端本地过滤（`FilesView.js:183-193`），每次 `GET /api/Files` 返回单层目录（`FilesController.cs:32-38`）。这满足“目录内筛选”，但不满足“跨目录/递归/全盘搜索”。
2. **跨目录文件名快速搜索可行，推荐“按需构建、可持久化的路径索引 + 热索引查询”**，而不是对整盘实时递归。热索引在 10 万~100 万条目规模下可做到 **P50 ≤ 10~20 ms、P95 ≤ 50~100 ms**（单次查询、结果截断、进程内缓存/本地 SQLite 命中）；**冷启动首次全量遍历不可能毫秒级**，百万文件在 SSD 上通常秒级~分钟级，HDD/网络挂载更慢，必须异步构建并展示进度/降级。
3. **文件内容全文搜索复杂度显著更高**（需读取文件内容、处理编码/二进制/压缩包/大文件/排除规则，且磁盘 IO 与 CPU 成本大）。建议**首期不纳入**，作为独立可选 Phase 3，复用同一索引框架但默认关闭、按目录白名单开启、限制文件大小与类型。
4. **三类目标必须隔离索引**：
   - `container`：当前 LWT 容器文件系统（含 SMB/WebDAV/rclone 挂载融合，见 `ContainerFileSystemAdapter.ListAsync` 与 `SmbDirectoryReader`）。
   - `host`：通过 `/proc/1/root` 穿透宿主（`HostPathResolver.cs:10-96`），仅特权容器可用，**默认不应自动全盘索引宿主**，需用户显式授权根目录。
   - `docker:<id>`：其他 Docker 容器，运行中通过 `/proc/<pid>/root`，停机回退 Docker Archive Tar（`DockerContainerFileSystemAdapter.cs:328-404`）；容器生命周期动态变化，索引需按 `targetId` 隔离并随容器销毁失效。
5. **外部工具（plocate/ripgrep/fd）不是首选主路径**：生产 Alpine 镜像未预装这些工具（`Dockerfile:44` 仅装 bash/findutils/util-linux-misc 等），且需要额外包体积、权限与跨目标（host/docker）命令封装；可作为可选加速器或降级/对照基准，而非核心依赖。**SQLite FTS5 复用现有 `Microsoft.Data.Sqlite` 依赖最能契合 AOT 与零新增运行时**。

### 1.2 「毫秒级」定义边界

| 场景 | 目标延迟（候选） | 是否可达 | 说明 |
| :--- | :--- | :--- | :--- |
| 当前目录本地过滤（前端） | < 16 ms（一帧） | 已具备 | 仅过滤已加载 `entries`，不跨目录（`FilesView.js:183-193`） |
| 热索引单关键词文件名查询（≤10 万条） | P50 ≤ 10 ms，P95 ≤ 50 ms | 可行 | 内存字典/前缀树或 SQLite FTS5/SQLite 本地查询 |
| 热索引查询（100 万条，结果截断 200） | P50 ≤ 20 ms，P95 ≤ 100 ms | 可行（需实测） | 取决于索引形态、磁盘、是否走 FTS5 trigram |
| 热索引查询（网络挂载/NFS/SMB） | 不承诺毫秒级 | 不建议纳入默认索引 | `SmbDirectoryReader` 目录读取即设 5 秒超时、并发槽 3（`SmbDirectoryReader.cs:14,42-43`） |
| 首次冷启动全盘/百万文件索引构建 | 秒级 ~ 分钟级（非毫秒） | 仅异步构建 | 必须后台执行、可取消、可查看进度、可回退实时遍历 |
| 内容全文搜索（未建内容索引） | 不承诺毫秒级 | 需独立索引与 IO 预算 | 首期不纳入，见 Phase 3 |

---

## 2. 现有基础设施盘点与复用性评估

### 2.1 后端文件管理模块

目录：`src/LinuxWebTool.WebHost/Features/Files/`

| 组件 | 关键位置 | 现状能力 | 对搜索的复用价值 |
| :--- | :--- | :--- | :--- |
| `FilesController` | `Routes/FilesController.cs:13-462` | `Authorize`；`List/ReadContent/WriteContent/Mkdir/Rename/Delete/Upload/Download/Copy/Move/Link/Extract/Compress/Properties/CalcSize/Checksum/Permissions/Thumbnail/Hls/Epub/Archive/Favorites`；无 `Search` 端点 | 可直接新增 `Search` 端点；统一的 `ResolveAdapter(target)` 与只读/权限门禁可复用（`FilesController.cs:18-28`） |
| `IFileSystemTargetAdapter` | `Adapters/IFileSystemTargetAdapter.cs:9-107` | 统一 `ListAsync`、读写、传输、属性等契约，默认返回 501 的可选能力 | 建议新增可选 `SearchAsync` 或独立 `IFileSearchIndex` 服务，避免污染所有适配器强制实现 |
| `FileSystemAdapterFactory` | `Factories/FileSystemAdapterFactory.cs:9-31` | 按 `target` 路由：`host`、`docker:*`、默认 `container` | 索引键直接使用规范化后的目标标识：`container` / `host` / `docker:<id>` |
| `ContainerFileSystemAdapter` | `Adapters/ContainerFileSystemAdapter.cs:21-155`、`.Transfer.cs:364-425` | `ListAsync` 支持 SMB 融合（`smbRoot`）、`dirsOnly` 与 `ProbeHasSubdirs`；`CheckFileAccessAsync` 做 API Key 路径范围 `PathScopeGuard` + `ISecurityPolicyEngine` 策略评估（`ContainerFileSystemAdapter.cs:39-65`） | 权限校验与路径规范化必须复用；`BuildEntries` 展示的条目字段（名称、路径、目录、大小、修改时间、扩展名、文本性、软链）可直接作为索引 Schema 基线 |
| `HostPiercingFileSystemAdapter` | `Adapters/HostPiercingFileSystemAdapter.cs:19-101`、`.Transfer.cs:189-231` | 通过 `HostPathResolver.ResolvePhysicalPath` 映射到 `/proc/1/root`；`EnsurePrivileged` 检查特权；`BuildEntries` 不跟随软链递归 | 宿主索引必须复用 `HostPathResolver.NormalizePosixPath`、`IsPseudoOrSpecialFileSystem` 与 `EnsurePrivileged`，并显式用户授权根目录 |
| `DockerContainerFileSystemAdapter` | `Adapters/DockerContainerFileSystemAdapter.cs:19-404`、`.Operations.cs:279-313` | 运行中走 `/proc/<pid>/root`；停机或受限走 Docker Archive Tar 流式解析；`ExtractContainerId` 解析 `docker:` 目标 | 运行中可复用物理路径遍历与权限规则；停机容器不适合建大索引（Tar 流式成本高），应只做实时单层搜索或标记不可索引 |
| `ReadOnlyMountDetector` | `Adapters/ReadOnlyMountDetector.cs` | 只读挂载保护与写路径拦截 | 索引构建只读访问，可复用挂载类型/只读判断辅助决定是否排除 |
| `FileOperationService` | `Services/FileOperationService.cs:1-447`、`.Helpers.cs:1-302` | 复制/移动/链接/压缩/解压，静态工具类，支持 `CancellationToken`，目录复制逐项枚举（`FileOperationService.Helpers.cs:13-22`） | 搜索索引不直接复用其遍历；但所有写操作（上传、重命名、删除、复制、移动、解压、写内容）是**索引失效通知点**，应通过统一事件/钩子触发增量更新 |
| 其他服务 | `FilePreviewExtraService*`、`FilePropertiesService`、`LinuxStatxHelper`、`VideoHlsStreamService` | 预览、属性、校验和、HLS 转码 | 只读预览与 `LinuxStatxHelper` 可借鉴元数据/编码探测；搜索索引不应阻塞这些重 IO 任务 |
| `FileFavoriteStore` | `Services/FileFavoriteStore.cs:33-100` | JSON 文件 + `SemaphoreSlim` + 临时文件原子替换 | 可作为小型配置/元数据持久化范式；但百万级路径索引不适合纯 JSON，应使用 SQLite |

关键观察：

- `ListAsync` 是**单层目录枚举**，无递归搜索接口；`BuildEntries` 在 `dirsOnly=true` 时额外对每个子目录调用 `ProbeHasSubdirs`，目录树逐层懒加载（`useDirectoryTree.js:115-160`）。因此现有“筛选”仅作用于当前层。
- 前端多标签、目标切换、路径记忆、收藏夹均已存在（`FilesView.js:81-100, 644-655`），未来搜索 UI 可复用当前 target / path 上下文与标签体系。
- `FilesController` 的 `ResolveAdapter` 将 `target` 写入 `HttpContext.Items["FilesTarget"]`（`FilesController.cs:18-25`），搜索端点需保持相同请求上下文，以便 `CheckFileAccessAsync` 与安全策略引擎生效。

### 2.2 前端文件管理模块

| 组件 | 关键位置 | 现状 | 搜索接入点 |
| :--- | :--- | :--- | :--- |
| `FilesView.js` | `wwwroot/app/views/FilesView.js:1-1972` | 当前目录列表、筛选（`filterText`、`debouncedFilter`、`filteredEntries` 183-193）、排序、虚拟滚动（`createFileListWindow`）、隐藏文件开关、多标签、目标切换（`switchTarget` 644-655）、上传/复制/移动/压缩/解压、收藏夹、拖拽 | 顶部筛选框可保留“当前目录筛选”，新增“全局搜索”模式/弹窗；结果列表复用虚拟滚动与条目组件 |
| `components/files/*` | `DirectoryTreePicker.js`、`FileRowMenu.js`、`FilePropertiesModal.js`、`FileOpsModals.js`、`MobileBreadcrumbSheet.js`、`CopyPathButton.js`、`FavoritesManageModal.js` 等 | 目录树按需懒加载（`useDirectoryTree` 单层 `dirsOnly=true`）；移动端/桌面端适配 | 搜索结果项可复用 `FileRowMenu`、收藏与路径跳转；移动端沿用现有抽屉/卡片模式 |
| `utils/fileListWindow.js`、`useFilesDragDrop.js`、`store/filesClipboard.js`、`filesClipboard.js` | 虚拟窗口、拖拽、剪贴板 | 已有大目录性能门禁与测试（`tests/frontend/files-large-dir-perf.test.mjs`） | 搜索结果分页/截断需与虚拟滚动窗口协调，避免渲染大量结果 |
| API 配置 | `wwwroot/app/config.js:123-138` | `API.files.*` 无 search 项 | 新增 `search`、`indexStatus` 等端点常量 |

现有前端 `filterText` 仅匹配 `entry._nameLower.includes(q)`，对单目录大列表已有防抖（`FILTER_DEBOUNCE_MS` ≈ `FILE_LIST_WINDOW_DEFAULTS.searchDebounceMs`），但没有后端查询、取消请求或跨目录能力。

### 2.3 持久化、缓存、后台任务与现有方案文档

| 基础设施 | 证据 | 复用评估 |
| :--- | :--- | :--- |
| SQLite（`Microsoft.Data.Sqlite` 10.0.12） | `Directory.Packages.props:9`；`Infrastructure.csproj:15`；`DbSetup.cs:1-19`；`ServiceCollectionExtensions.cs:53` 使用 `Data Source={dataPaths.PathFor("linuxweb.db")}` | **直接复用**连接工厂与数据目录；但隔离考虑：搜索索引建议使用**独立数据库文件**（如 `file-index-<scope>.db` 或 `file-search.db`）避免主库写锁与体积膨胀，独立 VACUUM/清理；可复用 `EnsureSqliteOptions`（`DbSetup.Helpers.cs:24-31`，默认 `Default Timeout=30`）与 WAL 配置经验 |
| FTS5 | 当前 `DbSetup.Initialize`（`DbSetup.cs:19-460+`）无任何 FTS5 表/虚表；`Microsoft.Data.Sqlite` 打包的 SQLite 原生库通常可用 FTS5，但需在目标 Alpine musl/AOT 产物中验证 `PRAGMA compile_options` 与 `CREATE VIRTUAL TABLE ... USING fts5(...)` | **新增能力**，需做启动自检与降级（无 FTS5 时回退普通 B-tree/LIKE/内存索引） |
| 数据路径 | `DataPaths.PathFor` 统一到 `/app/data`（`Dockerfile:229-231` 单卷持久化；`HotBundle`/自更新备份包含 data） | 索引可放 `/app/data` 持久化，但要纳入容量上限、清理、升级 schema 版本与备份策略 |
| 缓存 | 主进程未见通用内存搜索索引；`DiskStatusCacheService` 等为 30s 容量快照（见 `docs/disk-explorer-scan-performance-and-short-ttl-cache-feasibility.md:93`）；`WatchFolderService` 有 `ConcurrentDictionary` 轮询快照与 `FileSystemWatcher` inotify 事件（`WatchFolderService.cs:1-20, 276-297`） | **可借鉴**短 TTL、同键并发合并、轮询+事件双模式；目录搜索索引需更严格的内存预算与淘汰 |
| 后台任务 | `Quartz.Extensions.Hosting`（`Directory.Packages.props:11`）与 `BackgroundService`（`WatchFolderService`） | **可复用** `BackgroundService` 做索引构建/校验收敛任务；不建议用 Quartz 做每请求搜索 |
| DiskExplorer 插件 | `plugins/disk-explorer/plugin.json`（`profile: Resident`、`runtime: native` Go、`resources.limits.memory=256Mi`、`pids=50`）；`internal/scanner/fastwalk.go`、`engine.go:56-74` 过滤 `/proc,/sys,/dev,/run`；`capabilities/detector.go` 探测宿主穿透 | **参考与对照，不直接复用其代码**（Go 插件，扫描的是空间占用而非文件名索引）；可复用其多目标策略、伪文件系统过滤、进度/取消/快照思路；必要时可作为后续 Go 侧车搜索插件模板 |
| 现有磁盘/文件方案文档 | `docs/disk-explorer-scan-performance-and-short-ttl-cache-feasibility.md`、`disk-explorer-progressive-snapshot-and-live-navigation-feasibility.md`、`disk-explorer-interaction-optimization-and-incremental-drilldown-feasibility-study.md`、`docs/container-terminal-and-file-manager-feasibility-study-and-architecture-plan.md`、`docs/files-monaco-editor-design-and-contract.md` | 明确建议：短 TTL、同键合并、有界扫描、版本化快照、避免 UI 阻塞、不默认全盘/不跟随软链；旧方案文档提到“全局搜索”尚未落地（该文档 159 行仅提及契约兼容） | **直接复用设计原则与验收指标口径**；搜索索引方案应与之保持一致（目标隔离、快照/代次、显式刷新、可取消、超时） |
| `FileSystemWatcher`（inotify） | `WatchFolderService.cs:276-297` 已使用 `FileSystemWatcher`，并注明网络挂载通常不支持 inotify 需轮询 | 仅适合**热目录少量 watch** 或事件补充；百万目录全量 watch 会触发 `fs.inotify.max_user_watches` 限制，需预算与回退轮询 |

### 2.4 Native AOT、镜像体积与依赖约束

- `LinuxWebTool.WebHost.csproj:3-10`：`IsAotCompatible=true`、`JsonSerializerIsReflectionEnabledByDefault=false`、开发模式关闭 AOT；生产 `Dockerfile:118-165` 使用 `linux-musl-x64/arm64` + `PublishAot=true`，并将 `wwwroot/**` 嵌入程序集（`csproj:24`）。
- 现有 WebHost 直接依赖仅 6 个包（`csproj:25-30`），Infrastructure 已含 `Microsoft.Data.Sqlite`、`Dapper/Dapper.AOT`、`Quartz`、`SSH.NET` 等（`Directory.Packages.props`）。
- 生产镜像 `Dockerfile:44` 安装 bash/procps/findutils/util-linux-misc/cifs-utils/rclone/fuse3/ffmpeg 等，**无 plocate/mlocate/fd/ripgrep/sqlite3 CLI**；Alpine musl 下新增外部二进制需考虑 glibc 兼容、包体积、许可证与 `arm64` 构建链路。
- AOT 友好性排序：**现有 `Microsoft.Data.Sqlite`（已生产使用） > 纯 BCL 内存索引（`Dictionary`/Trie/排序数组） > 轻量纯 C# 无反射库 > 带反射/动态代码生成的 Lucene.NET 类库 > 外部原生二进制/独立搜索引擎**。
- 镜像体积：任何内嵌搜索引擎（如 Meilisearch/Tantivy/Lucene）都会显著增加镜像与常驻内存；**不推荐**。
- 多架构：必须同时支持 `linux-musl-x64` 与 `linux-musl-arm64`；纯托管 SQLite + BCL 方案天然跨架构，外部 Go 侧车需双架构静态构建（现有 `plugins/_runtime/build-native-plugins.sh` 已知模式）。

### 2.5 复用性分级

| 分类 | 内容 |
| :--- | :--- |
| **直接复用** | `IFileSystemTargetAdapter` 目标路由与 `FileSystemAdapterFactory`；`CheckFileAccessAsync` + `PathScopeGuard` + `ISecurityPolicyEngine`；`HostPathResolver` 规范化/伪文件系统判断/`CanPierceHost`；`FileEntryResponse`/`FileListResponse` 字段模型；前端 `FilesView` 虚拟滚动/条目菜单/收藏夹/标签；`DataPaths` + `Microsoft.Data.Sqlite` + `BackgroundService`；DiskExplorer 的目标/过滤/取消/快照设计原则 |
| **需要扩展** | 新增 `FilesSearchController` 或 `FilesController` 子路由；新增搜索索引服务与 SQLite 独立库/FTS5 schema；新增文件操作索引失效钩子（在 `FilesController` 写端点与 `FileOperationService` 调用处发布事件）；前端新增全局搜索 UI、请求取消、索引状态/进度/降级提示；`IFileSystemTargetAdapter` 可选扩展或独立提供目标遍历器；观测指标与限流配额 |
| **不适合直接复用** | 直接对 `HostPiercingFileSystemAdapter.ListAsync` 递归（无深度/条目/挂载边界控制，可能拖垮 WebHost）；复用 `SmbDirectoryReader` 做全量索引（5s 超时、并发槽 3、限制输出 4MiB，只适合单目录读取）；复用 DiskExplorer Go 二进制作为库（它是独立 HTTP 插件，能力是空间扫描而非搜索）；把索引存入主 `linuxweb.db`（写锁竞争、库体积与备份/升级耦合）；Docker 停机容器 Tar 全量建索引（流式成本高、语义不稳定） |

---

## 3. 第三方库调研与业界主流方案对比

### 3.1 候选库/工具调研

| 方案 | 原理/能力 | AOT/镜像/部署适配 | 优势 | 风险与限制 |
| :--- | :--- | :--- | :--- | :--- |
| **SQLite 普通表 + B-tree** | `(scope, root, name)` 或规范化路径前缀索引；支持前缀/精确/排序 | 已有依赖，AOT 已验证；单文件持久化 | 零新增依赖、事务/崩溃恢复、内存占用可控、可增量 | 子串/通配搜索需 `LIKE '%x%'` 全表扫描，不满足毫秒级；需前缀或额外倒排 |
| **SQLite FTS5（unicode61/prefix）** | 按词元（空格/标点分词）索引；支持前缀查询 `abc*` | 同上；需验证目标 SQLite 构建包含 FTS5 | 英文/路径片段前缀快、排序/高亮可用、持久化 | 中文文件名按 unicode61 不分词（连续名整体一 token），子串查询需 trigram |
| **SQLite FTS5（trigram tokenizer）** | 三元组子串索引，支持 `MATCH 'abc'` 任意位置子串（查询 ≥3 字符） | 需 SQLite ≥ 3.34（`Microsoft.Data.Sqlite` 10 对应 SQLite 新版本通常支持，需实测 `PRAGMA compile_options`） | 子串/中英文/路径片段搜索均可命中；沿用 SQLite | 索引体积约为原文数倍；<3 字符需回退；路径中每个 trigram 增多，写放大；FTS5 排序/过滤仍需 join 主表 |
| **内存倒排 / Trigram / Trie / 排序数组** | 进程内构建文件名字典、前缀数组或 trigram 倒排；配合短路、结果上限 | 纯 C#，AOT 友好；随进程重启丢失，需重建 | 极低查询延迟（微秒~毫秒）、实现可控 | 100 万条目内存约数百 MB（取决于设计），需严格预算/淘汰；与多目标、热更新生命周期需协调；重启冷启动 |
| `plocate` / `mlocate` | 系统级文件名索引（FRCODE 压缩倒排），`locate` 毫秒级查询；`updatedb` 周期重建或 `plocate-updatedb` 增量 | Alpine 未预装，需 `apk add plocate`（musl 包存在与否需核实）；跨容器/宿主执行需命令封装；镜像体积/权限 | 成熟、压缩率高、查询极快、百万级索引磁盘小 | 仅覆盖单一命名空间；容器内 `updatedb` 只能索引容器，宿主机需通过 nsenter 在宿主执行；`updatedb` I/O 冲击大；无法直接复用 LWT 的 API Key 路径范围与安全策略；Docker 容器目标不适用 |
| `fd` | Rust 并行目录遍历，支持正则/glob/忽略规则；默认尊重 `.gitignore` | Alpine 需额外安装；命令封装可做实时搜索 | 速度快、语法强、单二进制 | 每次实时遍历，百万目录/全盘仍非毫秒；无法持久化热结果；跨目标需命令包装；安全策略与结果授权需二次过滤 |
| `ripgrep` (`rg --files` / 内容搜索) | Rust 并行遍历 + 正则内容搜索；`--files` 仅文件名 | Alpine `ripgrep` 包可装；体积约数 MB | 内容搜索事实标准、忽略规则完善、尊重 gitignore | 实时遍历非毫秒；内容搜索 IO/CPU 高；容器/host/docker 多目标命令封装；默认忽略隐藏/二进制需与 LWT 语义对齐 |
| `inotify`（Linux） | 目录/文件事件通知，`FileSystemWatcher` 已封装 | .NET 内置；`WatchFolderService.cs:276-297` 已用 | 本地盘增量实时，延迟低 | 每个目录需 watch，受 `fs.inotify.max_user_watches` / `max_user_instances` 限制；递归 watch 在百万目录不可行；网络挂载/overlayfs 覆盖场景不可靠；事件合并/溢出处理复杂 |
| `fanotify` | 挂载点级事件（可监控整个文件系统） | 需 `CAP_SYS_ADMIN`（特权容器才可能），配置复杂 | 大范围事件、避免每目录 watch | 权限要求高、与容器安全模型冲突、事件队列溢出、umask/mount mark 语义复杂；**不建议默认启用** |
| **Go 侧车插件（LWT 插件架构）** | 复用 `plugins/*` Resident 原生插件模式（`plugin.json`：`runtime: native`、`profile: Resident`、cgroups 限额 `PluginCgroupManager.cs:16-68`）；单静态二进制，HTTP+SSE | 已有插件构建/热更/保活/限额/鉴权链路（`disk-explorer` 为范例） | 可把重 IO/CPU 遍历与索引进程隔离在插件 cgroup（CPU/内存/PIDs 限额），崩溃不波及 WebHost；Go 并发遍历成熟；可独立热更新 | 需插件 API 代理与鉴权（`X-LWT-Internal-Secret`）；插件内访问 `host` 需 nsenter/权限；与主系统文件操作失效通知需跨进程通道；多一个进程与端口资源；仍需与主系统权限模型对齐 |
| `Tantivy`（Rust 全文/倒排库） | Lucene 风格倒排，支持持久化、增量、排序、分词 | .NET 需 P/Invoke 或独立进程；musl/arm64 需交叉编译；镜像新增原生库 | 性能强、索引压缩好 | 引入原生构建链与 AOT/跨平台复杂度；主要面向内容搜索；对文件名搜索偏重 |
| `Bleve`（Go 全文索引） | Go 原生倒排索引，支持持久化/查询 | 适合 Go 侧车；CGO 可选 | 与 Go 插件契合、功能全 | 仍是侧车方案复杂度；索引体积与内存需评估；中文分词需配置 |
| `Lucene.NET` | .NET 成熟全文检索 | 依赖反射/动态代码/大量小文件索引，Native AOT 与裁剪风险高；镜像/内存重 | 功能完整 | **与 Native AOT + 低内存容器约束不匹配**，不推荐 |
| `Meilisearch` | 独立搜索服务，开箱即用、毫秒级 | 额外容器/二进制、REST 端口、内存与磁盘占用大；多目标权限/映射需自建 | 搜索体验好、支持中文 | 过重，违背单二进制/低资源/容器化约束；引入独立状态服务与运维面，不推荐 |

### 3.2 业界主流产品方案对比

| 产品/方案 | 核心机制 | 文件名搜索体验 | 内容搜索 | 对 LWT 的借鉴与差异 |
| :--- | :--- | :--- | :--- | :--- |
| **Windows Everything** | 读取 NTFS MFT + USN Journal 实时增量，维护内存/持久化索引 | 全盘百万级毫秒~亚毫秒，实时性高 | 可选内容索引（较慢/需配置） | 说明“毫秒级”依赖文件系统级元数据日志（MFT/USN）；Linux 无统一等价物，ext4/xfs/btrfs 无通用用户态变更日志，不能照搬 |
| **macOS Spotlight** | 系统级元数据导入器（mdworker）+ 集中索引数据库 | 毫秒级（索引就绪后），后台持续索引 | 强（元数据/内容） | 依赖 OS 服务与统一索引守护；LWT 容器化多目标无此底座，需自建后台索引与排除规则 |
| **Linux `plocate`** | `updatedb` 周期扫描 + FRCODE 压缩倒排；`locate` 毫秒查询 | 热索引毫秒；冷/新增文件需等待更新或 `updatedb` | 无 | 可借鉴“压缩倒排 + 后台更新”思路；但跨容器/宿主/权限模型难统一，且不能按 API Key 路径范围隔离 |
| **VS Code / fzf / ripgrep** | 编辑器工作区索引/实时遍历 + 模糊匹配；`rg` 实时遍历 | 工作区内快（有缓存/限范围），大目录/全盘非毫秒 | `rg` 强 | 借鉴“限定工作区根 + 忽略规则 + 流式结果 + 取消”；LWT 应按用户当前根目录/授权范围按需索引，而非默认全盘 |
| **FileBrowser** | Go 单二进制 Web 文件管理器；搜索多为当前目录/限定范围遍历（按版本不同） | 目录内快，跨目录取决于实现/规模 | 有限/无默认全文 | 与 LWT 定位接近：单二进制、低依赖；LWT 可利用更强后端索引能力做差异化 |
| **Alist / OpenList** | 聚合多种存储驱动；搜索依赖各存储驱动 API/本地索引 | 受远端驱动延迟限制 | 部分驱动支持 | 借鉴“驱动能力分层 + 不支持索引时降级实时搜索”；LWT 的 SMB/WebDAV/rclone 挂载应默认标记为 slow/不可索引 |
| **1Panel / CasaOS** | 管理面板 + 文件管理（通常基于主机/容器单层浏览） | 单目录浏览，少有全局毫秒索引 | 一般不提供 | 说明“文件管理”面板通常不做全盘索引；LWT 若做需明确边界与资源配额 |
| **Duc / QDirStat / Ncdu**（见 DiskExplorer 文档） | 预构建扫描数据库/快照浏览 | 打开已建快照快，重建慢 | 无 | 借鉴“持久化快照 + 显式刷新 + 时间戳/代次”；搜索索引同样应暴露 `builtAt/stale` |

### 3.3 面向 LWT 约束的多维度选型矩阵

评分说明：★越多越好；“实现复杂度”★越多表示越复杂/成本越高（供权衡）。延迟基于热索引、结果截断的定性预估，需实测。

| 方案 | 热查询延迟 | 常驻内存 | 磁盘/索引体积 | 冷启动/构建 | 增量同步 | AOT 兼容 | 新增依赖/体积 | 实现复杂度 | 运维/交叉影响风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 前端当前目录过滤（现状） | 极快（<1 帧） | 低 | 无 | 无 | 随列表刷新 | 不涉及 | 无 | 低 | 低 | 保留为默认目录筛选 |
| **内存文件名索引（按根/目标）** | 极快（μs~ms） | 中高（需预算） | 0（可选快照） | 需遍历 | 需事件/轮询重建 | 极佳 | 0 | 中 | 中（内存、进程重启、热更新） | **Phase 1 可做热目录/小范围** |
| **SQLite 普通表（前缀索引）** | 快（ms） | 低 | 中 | 需遍历 | 容易（UPSERT/DELETE） | 极佳（已有） | 0 | 中低 | 低（独立库 + WAL） | **Phase 2 持久化路径索引骨架** |
| **SQLite FTS5 trigram** | 快（ms~数十 ms，视规模） | 低（页缓存） | 中高（数倍原文） | 需遍历 + 建索引 | 可增量（写放大需控制） | 极佳（需验证 FTS5 编译） | 0 | 中 | 中（写锁/索引体积/重建） | **Phase 2 子串/中文推荐** |
| 内存倒排/Trigram | 极快 | 高 | 0/可选 | 需遍历 | 复杂 | 极佳 | 0 | 中高 | 中高（内存） | 特定热目录优化 |
| plocate/mlocate | 极快 | 低 | 低（压缩） | 慢（updatedb） | 弱/周期 | 需外部二进制 | 中（包 + 跨架构） | 中高（多目标/权限） | 高（宿主/容器/I/O 冲击） | 仅作可选实验/对照 |
| fd / rg 实时遍历 | 非毫秒（视规模） | 低 | 无 | 无 | 实时 | 需外部二进制 | 中 | 中 | 中（进程/IO/权限） | 降级实时遍历/兜底 |
| inotify/FileSystemWatcher | 事件低延迟 | 低 | 无 | 无 | 实时但受限制 | 内置 | 0 | 中 | 高（watch 上限/网络盘失效） | 仅热目录事件补充，非全量 |
| fanotify | 低延迟 | 低 | 无 | 无 | 实时 | 需 P/Invoke | 0 | 高 | 高（CAP_SYS_ADMIN） | 不推荐默认 |
| Go 侧车插件 | 取决于内部实现 | 独立 cgroup 限额 | 可独立 | 可后台 | 跨进程通知 | 需静态 Go 构建 | 中（插件目录/端口） | 高 | 中（隔离好，链路多） | **Phase 3/重负载遍历可选** |
| Tantivy/Bleve | 快 | 中 | 中 | 需构建 | 支持 | 差/需侧车 | 高 | 高 | 中高 | 不推荐首期 |
| Lucene.NET | 快 | 中高 | 中高 | 需构建 | 支持 | **差（反射/裁剪）** | 高 | 高 | 高 | 不推荐 |
| Meilisearch | 快 | 高 | 高 | 需服务 | 支持 | 不涉及（独立服务） | 很高 | 高 | 高（运维面） | 不推荐 |

**选型结论**：采用「前端当前目录过滤（现有） + 主进程后台索引服务 + 独立 SQLite（普通表前缀 + FTS5 trigram 可选） + 有界内存结果缓存」为主方案；外部 `rg/fd/plocate` 仅作为可选降级/实验/基准；重遍历可按压测结果在 Phase 3 外置为 Go 插件侧车（复用 cgroup 隔离）。

---

## 4. 并发控制与交叉影响专项分析（核心重点）

### 4.1 IO / CPU / 内存冲击

1. **百万级目录遍历成本**：`Directory.EnumerateFileSystemInfos` 递归在 .NET 主进程执行会占用线程池与 IO；即使异步也会与请求处理、预览、终端、转码共享容器 CPU/IO。必须：
   - 独立后台任务 + **全局并发上限**（建议初始：每目标 1 个构建任务、全局 2 个；I/O 并发可配置 1~4，HDD/NFS 固定 1）；
   - 降低调度优先级（`nice`/ionice 仅对子进程有效；主进程内通过限速/让出 + 批量 sleep/yield 控制）；
   - 条目数、深度、耗时硬上限与可取消（`CancellationToken`），超限返回 `partial` 并保留已提交前缀；
   - 流式批量提交（如每 2000~5000 条或 500ms 提交一次），避免长时间持有大列表。
2. **伪文件系统与特殊文件**：必须复用 `HostPathResolver.IsPseudoOrSpecialFileSystem`（`/proc,/sys,/dev`，`HostPathResolver.cs:90-96`）并扩展 `/run`（DiskExplorer `engine.go:56-74` 已过滤 `/proc,/sys,/dev,/run`）；跳过设备文件、FIFO、socket；不跟随符号链接（现有 `BuildEntries` 与递归打包均跳过 `ReparsePoint`，见 `ContainerFileSystemAdapter.Transfer.cs:382-425`、`HostPiercingFileSystemAdapter.Transfer.cs:232-250`）。
3. **overlayfs**：容器根 `/` 为 overlayfs，遍历会穿透到 lowerdir/upperdir 合并视图，可能出现大量镜像层文件与重复 inode；建议容器目标默认只索引用户显式根（如 `/app/data`、用户工作目录、挂载点），**不默认索引 `/`**。`/proc/1/root` 的宿主视图同理不应默认全盘。
4. **NFS/SMB/FUSE 网络挂载**：`SmbDirectoryReader` 已限制并发槽 3、单次 5 秒超时和 4MiB 输出（`SmbDirectoryReader.cs:14,42-43,100-107`），说明网络挂载读取可能阻塞。索引构建必须：
   - 默认**排除网络/远程文件系统**（可通过 `/proc/mounts`/`mountinfo` 识别 `cifs,nfs,nfs4,sshfs,fuse.*`，参考现有 `LinuxMountInfoParser`/`MountStateMachineService`）；
   - 用户显式纳入时强制单并发、长超时、可取消、失败即跳过整个挂载点并标记 `excluded`；
   - 遍历使用 `lstat` 类元数据，避免触发网络文件内容读取。
5. **目录硬链接/循环**：POSIX 目录硬链接受限，但 bind mount/符号链接可形成环；采用 `(st_dev, st_ino)` 访问集合去重（注意内存/预算）与不跟随软链；跨设备默认不穿越（类似 `OneFileSystem`）。
6. **内存**：结果集必须分页/截断（如默认 `limit=100`、最大 `limit=500`，总匹配数单独计数或上限计数）；禁止把百万路径 `List<string>` 长期驻留；SQLite 页缓存与索引缓存设上限；内存索引需 `MemoryBudgetBytes` 与 LRU/TTL 淘汰。

### 4.2 与现有模块的交叉影响

| 模块 | 潜在影响 | 缓解措施 |
| :--- | :--- | :--- |
| **DiskExplorer 扫描** | 两者均为递归遍历，同时运行会争抢磁盘 IO/CPU；`disk-explorer` 已有任务状态机与 180s 预算（见 `docs/disk-explorer-scan-performance-and-short-ttl-cache-feasibility.md`、`plugins/disk-explorer/internal/fsm/manager.go`） | 全局 I/O 配额/协作：检测活跃扫描时降低索引构建并发或排队；索引默认只覆盖用户根；可观测同机 IO 压力；不共享 Go 插件内部任务 |
| **FileOperationService 增删改移/上传/解压** | 索引与实际文件不一致，出现幽灵结果或漏结果 | 在 `FilesController` 写端点（`WriteContent/Mkdir/Rename/Delete/Upload/Copy/Move/Link/Extract/Compress/SetPermissions`）与 `FileOperationService` 成功后发布**失效事件**：按目标+路径前缀标记受影响根为 `stale`，批量合并去抖（如 1~2 秒），下一次搜索或后台任务做增量对账；不要求写操作同步等索引，避免拖慢写路径 |
| **HotBundle / lwt-launcher / 自更新** | WebHost 进程重启、二进制/插件切换，内存索引丢失；升级可能改变 schema | 索引持久化在 `/app/data`（随卷保留）；启动时校验 `schemaVersion`/`indexFormatVersion`，不兼容则后台重建；内存索引仅作热缓存可随时丢弃；升级/回滚不应因索引缺失阻塞文件管理；避免索引库纳入热更新覆盖路径（位于 data 卷） |
| **插件微服务（常驻保活）** | 若用 Go 插件侧车，插件被停止/热更/崩溃会影响搜索；插件 cgroup 限额（`PluginCgroupManager.cs:16-68`）可能限制索引构建内存/PIDs | 首选主进程内索引以降低外部依赖；侧车模式下搜索端点需检测插件健康并降级实时遍历；合理配置插件 `resources.limits`；索引状态可见、错误可诊断；遵循插件热更新而非重启容器 |
| **Docker 容器生命周期** | 容器创建/启动/停止/删除导致 `docker:<id>` 目标索引失效或 PID 变化（`ProcRoot` 路径改变） | 索引以 `docker:<id>` 为 key，不永久缓存；查询时校验容器存在与 `inspect.Running/Pid`；容器停止/重启后标记索引 `stale` 并后台重建或实时降级；停机容器不建持久索引（Tar 模式仅支持单层实时搜索）；可通过 Docker 事件或查询时短 TTL `InspectContainerAsync` 校验 |
| **终端 / 预览 / HLS 转码** | 大量搜索遍历/内容索引与终端 IO、ffmpeg 转码争抢资源 | 文件名索引仅元数据、限并发；内容搜索默认关闭且仅在空闲/显式触发；`VideoHlsStreamService`/转码已有任务可观测，索引构建让路或降优先级；搜索请求走独立限流，不占满线程池 |
| **定时任务 / 备份同步** | 备份/同步大量文件时叠加索引 IO | 后台构建读取系统负载或通过共享 IO 闸门（如全局信号量）避让；允许配置暂停窗口；增量对账合并 |

### 4.3 OS 资源与配额影响

- **inotify 上限**：`fs.inotify.max_user_watches`、`fs.inotify.max_user_instances`。递归监听百万目录通常需要百万级 watches，会耗尽配额并影响容器内其他依赖（`WatchFolderService` 也使用 `FileSystemWatcher`）。策略：
  - 默认不启用全量递归 watch；
  - 仅对“热根目录 + 深度/目录数预算”内启用有限 watch（如 ≤ 4096/8192 watches），超出自动降级周期对账；
  - 捕获 `IOException`/配额错误并记录指标，不崩溃；
  - 网络挂载不启用 inotify（代码已注明，`WatchFolderService.cs:297`）。
- **fanotify**：需要 `CAP_SYS_ADMIN`，仅在特权容器可能可用；不应作为默认路径，且需处理事件队列溢出（`FAN_Q_OVERFLOW`）与 mount mark。建议不实现，或作为明确开关的高级能力后置。
- **文件描述符（FD）**：并发遍历若使用 `FileSystemEnumerable`/`DirectoryInfo` 大量并发可同时打开多目录句柄；需限制并发遍历任务与单个任务句柄存活时间，及时 dispose；对 `EMFILE` 捕获并退避。SQLite 连接使用短生命周期或单连接池，避免泄漏。
- **进程/线程与 CPU**：主进程内索引用 `Task`/`Channel` 固定 worker 数（如 2~4），不使用无界 `Task.Run`；尊重 `CancellationToken`；避免同步阻塞线程池。若采用 Go 侧车，利用现有 cgroup `cpu.max/memory.max/pids.max` 隔离（`PluginCgroupManager.cs`）。
- **磁盘空间**：SQLite 索引与 WAL 文件占用 `/app/data` 卷；设置最大索引体积/条目上限与定期 `PRAGMA optimize`/`VACUUM`（谨慎，低峰执行）；FTS5 trigram 索引体积较大，需预算与开关。
- **SQLite 并发**：启用 WAL、`busy_timeout`（如 5000ms）；单写者（后台构建/增量更新）与多读者（搜索请求）分离；短查询不持有事务；避免与主 `linuxweb.db` 同一文件，防止锁竞争与备份体积相互影响。

### 4.4 并发请求治理

1. **前端防抖与取消**：搜索框输入防抖（复用 `createSearchDebouncer`，如 150~250ms）、中文 IME `compositionstart/end` 处理（参考 `FilesView.js:296-302`）；每次新请求 `AbortController` 取消旧请求，或传递请求序号丢弃迟到响应；最小查询长度（如 1~2 字符对子串搜索可能昂贵，结合索引策略设阈值）。
2. **并发合并（Singleflight）**：相同 `(target, scope, query, options)` 的并发查询合并为一次执行；相同索引根的后台构建合并为一个任务（参考 DiskExplorer 文档建议的“同键并发合并”，`docs/disk-explorer-scan-performance-and-short-ttl-cache-feasibility.md:59`）；注意单请求取消不应取消共享任务，最后订阅者离开/超时才取消。
3. **请求限流与配额**：按用户/API Key 限制搜索 QPS、最大 `limit`、最大结果扫描/匹配数；超时（如 2s）返回部分结果与 `timedOut=true`；大结果只返回分页游标。
4. **读写隔离**：搜索只读已提交的代次（immutable generation/flush 后可见）；后台构建先写临时库/临时表或分批在事务中提交，完成后原子切换代次（或 `generation` 字段）；避免阻塞文件列表、预览、终端；搜索不触发同步全量遍历（`ensure` 仅排队/复用进行中任务）。
5. **写操作与索引竞争**：文件写操作不等待索引更新；索引更新以事件驱动的增量对账 + 周期校准（如根目录 mtime 扫描或全量低频校验）结合；增量更新失败只标记 stale，不阻断文件操作；避免在写路径做同步索引 upsert。
6. **多目标隔离**：索引 schema 与查询必须带 `targetKey`（`container`、`host`、`docker:<id>`）与授权 `scope`（API Key Id / allowedPaths）；不同目标不共享结果缓存；宿主与容器即使路径字符串相同也严格隔离；Docker 容器 ID 变化即视为新目标。
7. **路径规范化与符号链接**：查询根与存储路径统一 `HostPathResolver.NormalizePosixPath` 或 `FileBrowserPath.Normalize`；不跟随符号链接；存储规范化虚拟路径与物理路径映射分离（host 用 `/proc/1/root` 物理遍历、虚拟路径对外）；`..` 与控制字符拒绝（`HostPathResolver.cs:24-47`）。

### 4.5 安全与权限边界

- **路径越权**：搜索请求必须经过与 `ListAsync` 相同的 `CheckFileAccessAsync`（`PathScopeGuard.IsAllowed` + `SecurityPolicyEngine`，`ContainerFileSystemAdapter.cs:39-65`、`HostPiercingFileSystemAdapter.cs:29-57`）；查询根必须落在授权路径内，结果返回前再次按 scope 过滤（防御索引中历史遗留路径）；API Key 仅允许部分根时，索引也应只覆盖授权根或按结果过滤，**不能通过全局索引泄露其他路径**。
- **符号链接逃逸**：遍历不跟随软链；结果中的软链标注 `isSymlink`；打开/预览仍走现有适配器二次校验；宿主路径不得通过 `/proc/1/root/../../` 或绝对软链跳回容器（现有 `ResolvePhysicalPath` 对绝对软链重映射，`HostPathResolver.cs:53-84`）。
- **隐藏/敏感目录默认排除**：默认排除 `.git`（可选开关）、`node_modules`、`/proc,/sys,/dev,/run`、`/app/data`（凭据/SQLite/JWT 密钥）、`.ssh`、`/data/lwt/.agents` 等敏感或高噪声路径；`showHidden` 仅影响结果过滤，不应改变默认索引排除危险的系统/凭据目录；用户显式添加根时需确认警告。
- **跨容器数据泄漏**：`docker:<id>` 目标需校验调用者 API Key 是否允许该容器/模块（`ApiKeyMiddleware.cs:144-180`、`DockerContainerFileSystemAdapter.CheckFileAccessAsync` 现状）；索引库必须按目标分区并查询时强制 `targetKey`，严禁跨目标聚合结果；容器内路径 `/proc/<pid>/root` 内容不落盘到共享可被其他 scope 查询的表。
- **索引内容泄露**：文件名索引可能包含路径与文件名等敏感元数据；索引文件落盘于 `/app/data` 需权限收敛（容器 `appuser`，卷权限遵循现有 data 目录约定）；日志与可观测输出不打印完整敏感路径/内容；API 响应不返回物理路径 `/proc/1/root/...`。

---

## 5. 推荐架构与分阶段落地方案

### 5.1 推荐架构（Phase 2 目标态）

```mermaid
flowchart LR
    subgraph FE["前端 FilesView"]
        UI["搜索框 / 全局搜索面板"]
        DB["防抖 + AbortController"]
        WIN["虚拟滚动/结果分页"]
        UI --> DB --> WIN
    end

    subgraph WEB["LinuxWebTool.WebHost (.NET 10 Native AOT)"]
        C["FilesSearchController\nGET /api/Files/Search\nPOST /api/Files/Index/Ensure\nGET /api/Files/Index/Status"]
        AUTH["Authorize + ApiKeyMiddleware\nPathScopeGuard + SecurityPolicyEngine"]
        SVC["FileSearchService\nSingleflight / 限流 / 结果截断"]
        IDX["FileIndexCoordinator\n目标隔离 / 代次 / 后台任务"]
        CRAWL["FileIndexCrawler (bounded)\n伪FS/软链/挂载/条目预算"]
        DB[(SQLite 独立库\nfile-search.db\npaths 表 + FTS5 trigram)]
        CACHE["有界内存热点缓存 (TTL/LRU)"]
        C --> AUTH --> SVC
        SVC --> CACHE
        SVC --> DB
        IDX --> CRAWL --> DB
    end

    subgraph FS["目标文件系统"]
        T1["container /app/data 等"]
        T2["host /proc/1/root (显式授权)"]
        T3["docker:<id> /proc/<pid>/root"]
    end

    subgraph OPS["现有模块"]
        FOP["FilesController 写操作\nFileOperationService"]
        DE["DiskExplorer 扫描"]
        PL["插件 cgroup 限额 / 常驻插件"]
    end

    FE --> C
    CRAWL --> T1
    CRAWL --> T2
    CRAWL --> T3
    FOP -. "失效事件 (target, 路径前缀)" .-> IDX
    DE -. "IO 让路/协作" .-> CRAWL
    PL -. "资源预算边界" .-> CRAWL
```

核心设计要点：

- **索引独立于主业务库**：`/app/data/file-search.db`（或按目标 `file-search-<hash>.db`），WAL 模式、单写多读、带 `schema_version`；不污染 `linuxweb.db`（`ServiceCollectionExtensions.cs:53`）。
- **Schema 草案**（SQLite）：
  ```sql
  -- 逻辑表示；具体列类型与 FTS5 可用性按启动探测调整
  CREATE TABLE IF NOT EXISTS path_entry (
    scope_key TEXT NOT NULL,      -- 授权作用域/用户隔离键
    target_key TEXT NOT NULL,     -- container | host | docker:<id>
    root_path TEXT NOT NULL,      -- 索引根（虚拟路径）
    path TEXT NOT NULL,           -- 规范化虚拟路径（主键组成）
    name TEXT NOT NULL,
    name_lower TEXT NOT NULL,
    parent_path TEXT NOT NULL,
    is_dir INTEGER NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mtime_utc TEXT NOT NULL,
    is_symlink INTEGER NOT NULL DEFAULT 0,
    extension TEXT,
    generation INTEGER NOT NULL,
    PRIMARY KEY (scope_key, target_key, path)
  );
  CREATE INDEX IF NOT EXISTS idx_path_lookup ON path_entry(scope_key, target_key, root_path, name_lower);
  -- 若目标 SQLite 支持 FTS5 trigram：
  -- CREATE VIRTUAL TABLE path_fts USING fts5(path, name, content='path_entry', content_rowid='rowid', tokenize='trigram');
  CREATE TABLE IF NOT EXISTS index_state (
    scope_key TEXT NOT NULL,
    target_key TEXT NOT NULL,
    root_path TEXT NOT NULL,
    state TEXT NOT NULL,          -- idle | building | ready | stale | partial | error | excluded
    generation INTEGER NOT NULL DEFAULT 0,
    indexed_entries INTEGER NOT NULL DEFAULT 0,
    built_at_utc TEXT,
    last_error TEXT,
    PRIMARY KEY (scope_key, target_key, root_path)
  );
  ```
- **查询策略**：
  1. 规范化查询与权限校验；
  2. 若热缓存命中（短 TTL，如 5~15s）直接返回；
  3. 若 FTS5 trigram 可用且查询长度 ≥ 3：`path_fts MATCH` 结合 scope/target/根过滤 + `ORDER BY`（目录优先/相关度/名称） + `LIMIT`；否则用 `name_lower` 前缀/`LIKE` 回退（仅对已索引小范围）或内存前缀结构；
  4. 若索引未就绪：返回 `indexState=building` 与进度，可选“同时执行受限实时搜索”（`mode=live`，有超时/条目上限），不阻塞等待全量构建完成；
  5. 结果统一映射为 `FileEntryResponse`（复用现有字段：`Name, Path, IsDirectory, Size, Modified, Extension, IsTextual, IsSymlink, HasSubdirs`）。
- **增量更新**：
  - 主通道：写操作成功事件（去抖合并）→ 按 `(scope, target, root)` 标记受影响路径/根为 `stale`；
  - 后台对账：对有事件根做增量扫描（比较 mtime/目录条目），或低频（如空闲窗口/用户手动刷新）全根校准；
  - 可选：对热根（watch 预算内）启用 `FileSystemWatcher` 事件加速，超预算自动回退对账；
  - Docker 目标：查询前校验容器 running/PID，变化则重建或降级；
  - `POST /api/Files/Index/Ensure` 显式触发/刷新（类似 DiskExplorer“重新扫描”），旧索引在构建期间仍可服务并标注时间/代次。
- **默认排除规则**（配置可覆盖）：
  - 伪文件系统：`/proc`, `/sys`, `/dev`, `/run`；
  - 容器/宿主体积与数据敏感：`/app/data`, `/data/lwt/.agents`（可按部署配置）、`**/.ssh`, `**/.gnupg`；
  - 高噪声（可开关）：`node_modules`, `.git`, `dist`, `target`, `obj`, `bin`（默认对文件名搜索可只索引不展开 `node_modules`/`.git` 深度）；
  - 网络挂载：`cifs`, `nfs`, `nfs4`, `sshfs`, `fuse.*` 默认不自动索引（显式纳入时单并发、可取消、失败标记 excluded）；
  - 单条目大小/文件数/深度/耗时上限；不跟随软链；不跨 `st_dev`（可配置）。
- **资源配额默认候选**：索引条目上限（如 100 万/根，全局 200 万，可配置）；全局同时构建任务 ≤ 2；单任务遍历并发 1~4；结果默认 `limit=100`、最大 500；查询超时 2s；SQLite 页缓存 ~16~32 MiB；索引库体积上限（如 512 MiB，触发提示/清理）。

### 5.2 建议的模块边界

```text
src/LinuxWebTool.WebHost/Features/Files/
├── Routes/
│   ├── FilesController.cs                 (保持现有；可新增 Search 端点或单独 Controller)
│   └── FilesSearchController.cs           (新增：Search / Index/Ensure / Index/Status)
├── Adapters/
│   └── ... (复用 ListAsync/CheckFileAccess；新增搜索不侵入全部适配器)
├── Services/
│   ├── FileSearchService.cs               (查询编排、权限、截断、singleflight、缓存)
│   ├── FileIndexCoordinator.cs            (目标/根索引状态机、代次、后台任务)
│   ├── FileIndexCrawler.cs                (有界遍历：伪FS/软链/挂载/条目预算/取消)
│   ├── FileIndexStore.cs                  (SQLite 独立库/FTS5 可用性探测/迁移)
│   ├── FileIndexInvalidation.cs           (写操作事件→stale 合并)
│   └── FileSearchOptions.cs               (配置项/默认排除规则/资源配额)
└── Contracts (或 Contracts 项目)          (Search 请求/响应 DTO + JSON 源生成注册)
```

前端：

```text
wwwroot/app/
├── views/FilesView.js                     (新增全局搜索入口/面板；保留当前目录筛选)
├── components/files/FileSearchPanel.js    (新增：结果列表、状态、取消/刷新、降级提示)
├── config.js                              (新增 API.files.search / indexStatus / indexEnsure)
└── utils/fileListWindow.js 等             (复用虚拟窗口与防抖)
```

### 5.3 API 契约草案

```http
GET /api/Files/Search
  ?target=container|host|docker:<id>
  &path=/some/root                     # 查询范围根；默认当前路径或用户授权根
  &q=report                            # 关键词（文件名/路径；默认最小 1~2 字符）
  &mode=name|path|content              # 首期仅 name/path；content 未来可选
  &limit=100&cursor=<opaque>           # 分页/截断
  &includeHidden=false
  &caseSensitive=false
  &refresh=false                       # 显式绕过热缓存并触发/排队重建
  &liveFallback=true                   # 索引未就绪时允许受限实时遍历
  &timeoutMs=2000

200 OK
{
  "success": true,
  "data": {
    "target": "container",
    "root": "/app/data",
    "query": "report",
    "entries": [ /* FileEntryResponse 数组，复用现有字段 */ ],
    "total": 42,
    "truncated": false,
    "nextCursor": null,
    "tookMs": 8,
    "index": {
      "state": "ready",              // ready | building | stale | partial | excluded | error | idle
      "generation": 7,
      "builtAtUtc": "2026-12-22T10:00:00Z",
      "indexedEntries": 120345,
      "coverage": "complete",        // complete | partial | live
      "message": null
    },
    "source": "index"                // index | cache | live
  }
}
```

- `POST /api/Files/Index/Ensure`：body `{ target, path, force?: bool, includeHidden?: bool }`，异步触发构建/刷新，返回 `{ state, generation, jobId }`；避免前端同步等待全盘遍历。
- `GET /api/Files/Index/Status?target=&path=`：返回进度/条目数/错误/时间；可用于 UI 状态条与“重新索引”按钮。
- 错误与降级：权限拒绝 403（复用 `CheckFileAccessAsync` 错误结构）；目标不可用 404/400；索引未就绪返回 200 + `index.state=building`（若 live fallback 则带 `source=live`/`coverage=partial`）；超时返回部分结果 + `timedOut=true`（或 206 风格的可选字段，保持 JSON 兼容）。
- 所有 DTO 使用 `AppJsonSerializerContext` 源生成序列化（项目 `JsonSerializerIsReflectionEnabledByDefault=false`，见 `csproj:7`），确保 Native AOT 无反射问题。

### 5.4 前端交互与降级体验

1. 保留现有目录内筛选（`filterText`）作为默认输入行为，不破坏现有用户习惯与虚拟滚动。
2. 新增“搜索范围”切换：当前目录 / 当前目标（按索引根选择，如 `/app/data`、用户工作目录、宿主显式授权根）；输入时触发后端搜索（防抖 150~200ms，`AbortController` 取消旧请求）。
3. 结果展示：目录优先、高亮匹配片段、显示来源路径/大小/时间；点击结果跳转到所在目录并定位（复用现有 `applyFocus`/`openInNewTab` 思路）；支持复制路径、收藏、进入所在目录。
4. 索引状态：`building` 显示进度与“索引仍在构建，以下为实时结果/已索引部分”；`stale` 显示“可能不是最新，点击刷新”；`excluded` 说明该挂载/目录不支持索引；错误可重试；不显示无限 loading。
5. 超时/未就绪回退：若后端实时遍历受限（条目/时间上限）返回部分结果，明确标注“结果不完整”；全部失败时回退到当前目录过滤并在 UI 提示；移动端沿用现有抽屉/卡片与工具条规范（遵循 AGENTS.md 第 9 节与前端门禁）。
6. 不新增未捕获 console error；遵循 `FE-CONTAINER-HEIGHT-LIMIT`、虚拟滚动与 `AppIcon` 等前端规范。

### 5.5 分阶段落地方案

| 阶段 | 内容 | 触发条件 | 收益 | 代价/风险 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0（基线保留与优化）** | 保持当前目录本地过滤；优化现有 `FilesView` 过滤性能/大目录体验（已具备虚拟滚动与防抖）；补充搜索相关前端契约与测试基线 | 当前 | 零风险，立即改善当前目录体验 | 不解决跨目录搜索 |
| **Phase 1（热目录受限实时搜索）** | 新增 `GET /api/Files/Search` 实时遍历模式（不持久化）：仅对单个根、限深度/条目/时间、单并发、伪FS/软链/网络挂载排除、权限复用；前端新增“搜索当前目录/当前根”入口与取消/截断/超时提示 | 用户需要跨子层搜索但尚未引入索引；可作为 Phase 2 的 live fallback | 低实现成本、无索引存储/一致性负担；可作为索引不可用时的降级路径 | 百万文件非毫秒；需严格预算避免拖垮主进程；仍需与 DiskExplorer/转码 IO 协调 |
| **Phase 2（持久化路径索引 + FTS5）** | 独立 SQLite 索引库（`path_entry` + FTS5 trigram 自检/降级）；后台 `FileIndexCoordinator` 按需/显式构建，代次化提交；写操作失效事件 + 周期对账；多目标隔离；热缓存；搜索 API 接入索引并保留 live fallback；默认排除规则/配额/可观测指标；UI 索引状态与刷新 | Phase 1 验证权限/过滤/前端交互；实测确认常查根目录规模与冷构建可接受 | 热查询达到毫秒级；跨重启复用；统一多目标与权限 | 新增索引一致性、磁盘/内存预算、FTS5 兼容性验证、后台任务与交叉影响治理 |
| **Phase 3（可选扩展）** | ① 可选内容全文搜索（独立内容索引，白名单目录/文件大小/文本类型/编码，ripgrep 或 SQLite FTS5 方案，默认关闭）；② 重遍历外置 Go 插件侧车（复用 LWT 插件 cgroup 隔离、SSE 进度），用于超大宿主/多根索引；③ 可选 `plocate`/`fd`/`rg` 适配器作为实验/对照；④ 热根 inotify 增量（受预算约束） | Phase 2 压测显示主进程遍历成为瓶颈或用户明确需要内容搜索/宿主全局索引 | 更强能力与隔离性 | 依赖/镜像体积/权限/运维复杂度上升；需单独安全与资源验收 |

**最务实推荐**：先做 **Phase 0 + Phase 1**（快速交付、零持久化风险），同时按 **Phase 2** 的模块边界设计代码（`FileSearchService` / `FileIndexCoordinator` 接口、target/scope 键、事件失效钩子），使 Phase 1 的 实时遍历自然成为索引未就绪时的降级路径。内容搜索与 Full-disk host 索引明确后置并需用户确认。

### 5.6 可观测指标与验收标准

| 维度 | 指标/验收标准（候选） |
| :--- | :--- |
| **性能（热索引）** | 10 万条目单根查询 P50 ≤ 10 ms、P95 ≤ 50 ms；100 万条目（结果截断）P50 ≤ 20 ms、P95 ≤ 100 ms；缓存命中 P95 ≤ 20 ms；端到端（含网络/JSON）P95 ≤ 150~300 ms；需在目标 SSD/HDD 实测并区分路径长度、结果数、FTS5/前缀模式 |
| **冷启动/构建** | 后台构建可取消、超时/条目上限生效；10 万条目构建时间与 CPU/内存峰值有基线；UI 构建期间可正常浏览/预览/终端；不阻塞 WebHost 请求（并发压测下文件列表 P95 无可感知退化） |
| **内存/磁盘** | 索引服务常驻内存增量 ≤ 配置预算（如 64 MiB 热缓存 + SQLite 页缓存上限）；索引库体积有上限与清理策略；无无界增长；`/app/data` 卷剩余空间不足时安全降级 |
| **并发压测** | 20 个等价并发搜索只执行一次索引查询/构建（singleflight 命中）；50 个并发搜索不触发全量遍历；取消/断开后后台任务在合理时间释放（≤ 1~2s）；写操作并发期间不出现索引锁阻塞文件写 |
| **交叉影响** | 同时运行 DiskExplorer 扫描、文件复制/解压、终端/预览/转码时，搜索/索引可观测 IO/CPU 让路，无请求超时雪崩；文件列表/预览/终端 P95 无显著回归；不产生孤儿进程/FD 泄漏 |
| **安全** | API Key `AllowedPaths` 受限时搜索结果严格落在授权范围；宿主/容器/docker 目标结果不串扰；软链/`..`/控制字符/伪文件系统逃逸负例全部拒绝或过滤；不泄露物理 `/proc/1/root` 路径与凭据目录 |
| **AOT/构建** | `linux-musl-x64` 与 `linux-musl-arm64` 下 PublishAot 构建成功；无 trim/AOT 警告新增；FTS5 不可用时自动降级（或明确状态）不崩溃；JSON 源生成 DTO 正常 |
| **前端与回归** | 现有 `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs` 及相关 `tests/frontend/*` 通过；浏览器无 console error；移动端/桌面端布局与键盘操作正常；大目录虚拟滚动不回归 |
| **运维/可观测** | 指标：查询次数/耗时 P50/P95、缓存命中率、索引条目数/代次/时间、构建耗时与取消数、条目上限触发、跳过挂载/伪FS/错误数、stale 次数、SQLite 大小、全局并发任务数；日志不输出敏感路径/内容，可定位失败原因 |

---

## 6. 风险清单与决策建议

### 6.1 关键风险与缓解

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| 全盘/大目录遍历拖垮 WebHost（CPU/IO/内存） | 文件列表、预览、终端、其他接口变慢或 OOM | 默认不索引 `/` 与网络挂载；按需根索引；后台任务限并发/条目/深度/耗时；可取消；Phase 3 可外置 Go 插件 cgroup 隔离（`PluginCgroupManager`）；内存/磁盘预算与淘汰 |
| 索引与文件系统不一致（写操作、容器生命周期、外部分改动） | 返回已删除文件/漏新文件，用户误解 | 写操作事件失效 + 代次/时间戳；`stale` 可见；显式刷新/后台对账；Docker 目标查询时校验容器状态；索引结果点击/预览仍走实时适配器校验 |
| SQLite FTS5 在 Alpine musl/AOT 产物不可用或行为差异 | 子串搜索失效或构建异常 | 启动 `PRAGMA compile_options`/最小 FTS5 表自检；无 FTS5 自动降级到普通表/前缀 + 内存回退；CI/验收加入双架构 AOT 构建与运行时探测测试 |
| FTS5 trigram 索引体积/写放大 | 磁盘占用高、构建慢、更新抖动 | 仅对启用根构建；限制条目与路径长度；批量事务提交；按需重建/压缩；可配置禁用 trigram 仅做前缀/内存索引 |
| inotify 配额耗尽/QEMU 事件丢失 | 热更新失效、其他监听功能（WatchFolderService）受影响 | 默认不递归 watch；热根 watch 预算；捕获配额异常回退轮询；不与转码监听争抢；网络盘不启用 |
| 多目标/权限越权与跨容器泄漏 | 安全红线 | 全链路复用 `PathScopeGuard`/策略引擎与 `CheckFileAccessAsync`；索引与缓存强制 `targetKey+scopeKey`；结果二次过滤；默认排除凭据数据目录；负例测试与安全评审 |
| 宿主机全局索引暴露系统文件/增大攻击面 | 隐私与合规风险，I/O 干扰宿主 | 默认关闭 host 全盘索引；需用户显式确认根目录/权限；沿用宿主保护/伪FS 排除；可配置管理员开关与审计日志 |
| HotBundle/自更新/插件热更与索引格式演进 | 索引损坏/启动失败/升级回滚后不可用 | 索引独立于发布包（`/app/data`）；`schemaVersion` 校验+后台重建；内存缓存放弃可恢复；索引失败不影响主服务启动与文件管理 |
| 与 DiskExplorer/转码/备份同步 IO 竞争 | 整体体验下降 | 全局 IO 协调/暂停窗口/低并发；监控活跃重任务；文档明确不建议同时全盘建索引与全盘扫描 |
| 前端搜索体验/陈旧状态/请求竞态 | 结果闪烁、旧响应覆盖新查询、误以为完整 | 防抖 + AbortController + 请求序号；`index.state/coverage/builtAt` 显式展示；分页/截断提示；超时回退当前目录过滤 |

### 6.2 需要用户确认的取舍项

1. **是否纳入文件内容全文搜索？** 建议首期仅文件名/路径搜索；内容搜索作为 Phase 3 可选项，需确认覆盖目录白名单、文件类型/大小上限、中文分词/编码策略与 IO 预算。
2. **是否允许宿主机（host）全局索引？** 建议默认禁止自动全盘，仅允许用户在特权环境显式选择根目录并确认风险；是否提供管理员全局开关？
3. **是否接受引入外部轻量工具（plocate/fd/ripgrep）或独立插件侧车？** 建议首期不引入，保持主进程 + SQLite 零新增依赖；若实测主进程遍历影响主业务，再评估 Go 侧车（复用现有插件 cgroup 隔离与热更新）或 `rg/fd` 作为显式可选加速器。
4. **索引默认范围与排除规则**：默认索引根（仅用户访问过的目录 vs 预置 `/app/data`、工作目录）、`node_modules/.git` 是否排除、网络挂载是否默认排除、索引体积/条目上限/保留时长。
5. **索引持久化与隐私**：是否允许索引落盘于 `/app/data`（随备份/升级保留），以及备份同步是否排除索引库；多用户/API Key 场景下索引是否按 scope 物理隔离（独立库/分区）还是逻辑隔离（字段过滤）。
6. **Docker 容器目标索引策略**：仅运行中容器建立索引，还是对频繁访问容器也支持持久化？停机容器是否只做实时单层搜索？
7. **Phase 1 实时搜索的默认上限**：接受“非毫秒级但可立即用”的降级体验，还是要求索引就绪后才开放搜索入口？

---

## 附录：关键证据索引

- 文件路由与目标调度：`src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs:13-38`、`Factories/FileSystemAdapterFactory.cs:9-31`
- 适配器契约：`Adapters/IFileSystemTargetAdapter.cs:9-107`
- 容器适配器列表/权限/SMB/构建条目：`Adapters/ContainerFileSystemAdapter.cs:21-155`、`:39-65`、`.Transfer.cs:364-425`
- 宿主穿透与路径解析：`Adapters/HostPiercingFileSystemAdapter.cs:19-101`、`.Transfer.cs:189-251`、`Infrastructure/Shared/Support/HostPathResolver.cs:10-96`
- Docker 容器适配器：`Adapters/DockerContainerFileSystemAdapter.cs:19-410`、`.Operations.cs:279-313`
- 文件操作：`Services/FileOperationService.cs:1-170`、`.Helpers.cs:1-60`
- 收藏夹持久化范式：`Services/FileFavoriteStore.cs:33-100`
- 前端过滤/加载/目标切换：`wwwroot/app/views/FilesView.js:81-100, 183-193, 507-562, 644-655`；目录树懒加载：`composables/useDirectoryTree.js:54-160`；API 配置：`config.js:123-138`
- SQLite/AOT/依赖：`Directory.Packages.props:9-13`、`Infrastructure/LinuxWebTool.Infrastructure.csproj:15`、`Infrastructure/Shared/Persistence/DbSetup.cs:1-19`、`DbSetup.Helpers.cs:24-31`、`ServiceCollectionExtensions.cs:53`、`WebHost/LinuxWebTool.WebHost.csproj:3-30`
- 构建与镜像：`Dockerfile:15-46, 118-165, 170-231`、`Dockerfile.dev:1-100`、`Dockerfile.prodfordev:1-70`
- 插件与资源隔离：`plugins/disk-explorer/plugin.json`、`plugins/disk-explorer/internal/scanner/engine.go:56-74`、`internal/scanner/fastwalk.go`、`internal/target/*.go`、`Infrastructure/Features/Plugins/Supervisor/PluginCgroupManager.cs:16-68`
- 事件监听与网络挂载：`Infrastructure/Features/Transcode/Adapters/WatchFolderService.cs:1-20, 276-297`、`Infrastructure/Features/Mount/Adapters/SmbDirectoryReader.cs:14, 42-43, 100-107`
- 既有方案与边界：`docs/disk-explorer-scan-performance-and-short-ttl-cache-feasibility.md:5-104`、`docs/disk-explorer-progressive-snapshot-and-live-navigation-feasibility.md:5-143`、`docs/disk-explorer-interaction-optimization-and-incremental-drilldown-feasibility-study.md`、`docs/container-terminal-and-file-manager-feasibility-study-and-architecture-plan.md:159`

## 补充实测（2026-12-22）低占用文件名搜索

低占用优先时，建议默认使用独立 SQLite B-tree，FTS5 trigram 改为按需开启。以下为临时库微基准，原文的整机性能目标仍待验证。

| 文件数 | 主库 MiB | 进程 RSS 增量 MiB | 前缀查询均值 ms | 无命中子串均值 ms |
|---:|---:|---:|---:|---:|
| 100,000 | 3.88 | 2.66 | 0.047（无命中） | 9.29 |
| 1,000,000 | 38.85 | 2.66 | 0.053（返回 50 条） | 99.60 |

Python SQLite 3.45.1，单连接 cache_size=-2048。文件表以 (name,dir) 为主键，WITHOUT ROWID，每 100 个文件共用一条目录路径。文件名为序号从零起乘 2654435761 的 16 位补零十六进制串加 -report.pdf。写入提交后分别执行 GLOB '0001a*' 和 LIKE '%zzzz%'，LIMIT 50，各取 10 次均值。RSS 为相对打开数据库前的采样差值，不含系统文件缓存，也不代表峰值或 .NET 服务内存。主库大小未计日志、重建副本和 FTS。查询未计目录还原、权限复核和网络耗时。

建议先限制一个后台写入任务，流式分批提交，查询最多两条连接，每连接页缓存目标 2 MiB。长文件名、稀疏目录和多目标会增加磁盘用量。按实际库大小为重建副本及日志预留空间，空间不足时暂停重建。若必须支持任意位置快速匹配，再对真实文件名测量 FTS5 增量，尤其单独验证一至两个汉字的短查询。

## 77 节点实现验证（2026-12-22）

本次在 77 的隔离临时工作区使用 .NET 10.0.405，执行 JIT Debug 构建及 `tests/FileSearchSmoke` 的 `--bench` 用例。采用实际 FileIndexStore、普通模式、2 MiB SQLite 页缓存目标，按每批 2,000 条写入。每 100 个文件共享一个父目录，文件名为 16 位小写十六进制串加 `-report.pdf`，保留大小、时间和类型标记。目录去重，文件名为小写时只保存一次。每组查询预热一次后执行五次取均值。

| 条目 | 主库 | 精确（1 条） | 前缀（50 条） | 包含（无命中） |
|---:|---:|---:|---:|---:|
| 10 万 | 5.66 MiB | 0.99 ms | 2.38 ms | 18.04 ms |
| 100 万 | 56.53 MiB | 1.40 ms | 2.65 ms | 292.83 ms |

百万条普通包含查询超过了 150 ms 的初始目标。已知名称开头时建议选择前缀。任意位置匹配可选 FTS5，当前只验证了其功能，未做百万条 FTS5 压测。以上仅计数据库查询，排除授权复查、挂载解析、网络及页面渲染。文件名大小写混合、长路径、目录密度和多目标会改变占用。未计 WAL、重建副本或进程 RSS，不能据此承诺 16 MiB 内存上限。

同一测试项目用真实临时目录覆盖实时回退、按需建库、模式与大小写、短中文、隐藏项、子目录写入后刷新和清除。轻量模式对已收录的单一变更子目录执行局部扫描，其他情况可退回全量刷新。外部深层变化未接入递归监听。使用步骤见 [文件搜索指南](feature-guides/file-search.md)。
