# 大目录性能、TXT/PDF 阅读器与图片/漫画阅读模式实施设计

- 日期：2026-12-18
- 范围：主系统文件管理（`FilesView`）、文件预览弹窗（`FilePreviewModal` 及 `preview/*`）、文件列表/读取/缩略图后端、可选 AI 图片翻译链路
- 性质：只读调研 + 方案设计；本文档外未修改任何业务源码、测试或插件
- 约束：纯原生 ESM + Vue 3 + Tailwind 零构建、离线/内网可用、遵循 `frontend-gate.cjs` 与 `docs/ui/standards/frontend-ui-and-interaction-handbook.md`
- 证据口径：行号基于 2026-12-18 当前工作区；【事实】为代码/文档直接证据，【推断】为调用链或渲染行为推导，【待验证】为需真机/大数据集确认项
- 安全：全程未读取 `env/.env*`；示例与配置不得写入真实密钥、密码或令牌

---

## 0. 结论摘要

1. **大目录卡顿有两个独立瓶颈，不能只靠调大虚拟阈值解决**：
   - **后端**：`ListAsync` 每次请求同步枚举整个目录、逐项 `stat`、按目录优先 + 名称排序后一次性序列化全部条目；无分页、无快照缓存、枚举循环不检查取消令牌（`ContainerFileSystemAdapter.cs:132-148, 737-766`）。
   - **前端**：桌面表格与移动端卡片**同时挂载**（仅用 CSS 隐藏另一套）；移动端明确关闭虚拟化（`isMobileViewport` 时 `isVirtualized=false`），导致移动端两套列表都渲染全部 N 条；即使桌面开启虚拟化，`filteredEntries` 每次筛选/隐藏/排序都复制并全量重排（`FilesView.js:139-176, 1364-1459`）。
2. **TXT 阅读器目前只是“大号纯文本预览”，不是阅读器**：默认只取 256KB，追加时把全文重新拼成一个字符串并整块 `v-html` 重绘；无章节/TOC、无阅读进度、无主题/行距/版心；移动端工具栏把编码、换行、字号、搜索、复制全部塞进 `flex-wrap`，搜索框被挤到不可用；高亮和匹配数各自全量正则扫描（`previewContent.js:8, 94-120, 157-160`，`TextPreviewPane.js:75-90, 157-183`）。
3. **PDF 移动端“三层套娃”是真实的嵌套工具栏**：弹窗顶栏 + `PdfPreviewPane` 内部工具栏 + `<iframe>` 浏览器 PDF 阅读器工具栏；且 `PdfPreviewPane` 内又嵌套了一个 `.preview-toolbar`（`PdfPreviewPane.js:24-35`）。应让弹窗统一持有操作入口，PDF 面板只保留内容舞台与兜底提示。
4. **图片阅读需要从“单图查看器”升级为“序列阅读器”**：当前 `ImagePreviewPane` 已有缩放/平移/旋转/双指/相邻预加载/进度记忆基础，但只支持单图模式，`siblings` 顺序依赖列表当前排序（`FilesView.js:1466`），工具栏在移动端会换行，且全屏时与弹窗各自有一个退出按钮（`FilePreviewModal.js:245`、`ImagePreviewPane.js:364`）。
5. **两个参考项目中可借鉴的重点**：
   - ReferenceRAG：章节正则策略、按行区间/窗口读取、行块 LRU、邻近预取与锚点补偿、排版偏好/阅读进度 LRU、TOC 命中统计、沉浸模式。
   - Cartoon（Rust/Tauri）：单页/垂直连续/水平连续三模式、当前页前后纹理窗口、邻近预加载、自然排序、阅读进度持久化、垂直条漫宽度调节、惯性滚动与键盘导航。
   - **翻译阅读说明**：在可定位的两个 Cartoon 源码目录（`D:/D/WorkArchives/Rust/_Project/Cartoon`、`D:/D/WorkArchives/Rust/_Project/TauriCartoon`）中未发现 OCR/翻译源码；用户原始路径 `D:/D/【3】工作项目经验-WorkTest/.../Cartoon` 在当前机器不存在。因此“翻译阅读”按**新建可选能力**设计，复用现有 `ai-gateway` 的视觉模型通道，不虚构参考实现。
6. **路线**：先做零构建、低风险的前端渲染治理（单一列表树、统一虚拟窗口、排序缓存、移动端工具栏重组），再做后端分页快照与阅读器按行接口；PDF.js、第三方漫画/翻译库均作为按需延迟项，不默认引入。

---

## 1. 大目录打开卡顿：根因定位与设计方案

### 1.1 用户路径与调用链

目标路径：`/data/lwt/rd/r755/f/文本/精校小说`（位于容器/宿主挂载卷上）。

```
FilesView.onMounted / route watch
  → load(path)
    → http(GET /api/Files?path=...&target=container)            FilesView.js:395-405
      → FilesController.List                                   FilesController.cs:61-66
        → adapter.ListAsync                                    ContainerFileSystemAdapter.cs:65-149
          → BuildEntries(normalized)                            :737-766
            → EnumerateFileSystemInfos + OrderBy + ThenBy       :739-741
            → 逐项 Attributes/LastWriteTimeUtc/Length           :745-757
          → Results.Ok(FileListResponse(... entries ...))       :148
    → entries.value = enrichEntries(result.data.entries)        FilesView.js:602-610, 422-424
    → 模板同时渲染桌面 table 与移动端卡片                        FilesView.js:1366-1459
```

### 1.2 后端证据

| 证据 | 位置 | 影响 |
| :--- | :--- | :--- |
| 全量枚举 + 服务端排序，无 `limit` / `offset` | `ContainerFileSystemAdapter.cs:737-766` | 每次打开目录都是 O(N) 文件系统元数据访问 + O(N log N) 排序；大目录无法先返回首屏 |
| `ListAsync` 返回全部 `entries` | `:132-148` | JSON 体积随 N 线性增长，包含每项 `Name/Path/Size/Modified/Extension/IsTextual/IsSymlink`；典型 10k 项目录响应可达数 MB（【推断】，取决于路径与元数据长度） |
| 同步枚举阻塞请求线程 | `:135` 调用静态 `BuildEntries`；`EnumerateFileSystemInfos()` 为同步 API | 即使签名是 `async Task<IResult>`，实际在请求线程内同步扫描；大目录或慢挂载会占住工作线程 |
| 枚举循环不检查 `CancellationToken` | `:737-766` | 用户切目录/断开请求后后端仍继续扫描和分配对象 |
| 宿主/Docker 适配器同样全量 | `HostPiercingFileSystemAdapter.cs:85-99, 401-430`；`DockerContainerFileSystemAdapter.cs:78-101, 556-585` | 修复必须覆盖所有 target，不能只改 container |
| Docker 停机降级路径读整包 tar | `DockerContainerFileSystemAdapter.cs:111-148` | 大目录会额外产生 tar 流式解析开销，分页需要在该分支保留兜底 |
| 列表 DTO 无分页字段 | `Shared/Routes/ApiResponses.cs:72-73` | 前后端没有协商 `total/nextOffset/hasMore` 的现成契约 |

补充：`FilesController.cs:61-66` 很薄，只做目标适配与转发，因此分页/缓存最好落在适配器层或新增服务层，而不是在 Controller 里做特例。

### 1.3 前端证据

| 证据 | 位置 | 影响 |
| :--- | :--- | :--- |
| `filteredEntries` 每次依赖变化都 `filter` 后 `[...list].sort` | `FilesView.js:139-159` | 即使只是输入筛选词或切换隐藏文件，也重新 O(N) 过滤 + O(N log N) 排序；`Intl.Collator` 每次比较调用 |
| 虚拟化只对桌面生效 | `:161` `isVirtualized = !isMobileViewport && length > 80`；`:171-176` 移动端返回完整列表 | 移动端打开大目录必定全量建 DOM；普通桌面 <=80 条也全量 |
| 桌面表格和移动卡片同时存在于 DOM | `:1366` `hidden md:table`；`:1414` `md:hidden`；两者都 `v-for="entry in visibleEntries"` | CSS 隐藏不会卸载组件；移动端两套都渲染全量 N，桌面端也重复渲染 `visibleEntries`（额外 DOM/内存/Vue 更新） |
| 滚动事件直接写响应式 `scrollTop` | `:191-196` | 每个 scroll 事件触发 `virtualRange`/`visibleEntries` 重算与重渲染，未按 `requestAnimationFrame` 合并 |
| 路由聚焦使用全文档查询 | `:340-359` `document.querySelectorAll('[data-entry-name=...]')` | 由于两套列表都带 `data-entry-name`，会扫描隐藏节点；大列表下 `scrollIntoView` 还会触发额外布局 |
| 行内收藏判断反复线性扫描 | `:481-483`、`:1396`、`:1448` | `isFavoritePath` 内部 `findIndex`（`store/fileFavorites.js:66-68`）；每行多次调用，收藏数量最多 50，属于次生开销 |
| 筛选防抖 150ms | `:32, 234-240`；`:242-245` 重置滚动 | 对大列表偏短；每次筛选完成又重置滚动并重新排序，输入期间会多次触发布局 |
| `PreviewStatus`/弹窗不是瓶颈 | `FilePreviewModal.js:291-302` | 大目录卡顿发生在列表阶段，预览内容加载与列表无关 |

**节点数量估算（【推断】）**：按当前模板，一条桌面行含 `tr + 4 td + 若干 div/span/AppIcon/按钮`，约 10–20 个元素；移动卡片约 8–15 个。N=10,000 时，移动端两套列表同时存在，DOM 元素量级约 20 万；即使 `.list-viewport` 使用了 `contain: paint layout`（`design-system/components.css:361-367`），`contain` 只能限制绘制/布局传播，不能减少节点创建、Diff 和样式计算成本。

**结论**：首要修复不是“再加一个 `v-if`”，而是：单一列表树 + 桌面/移动统一窗口化 + 排序结果缓存 + 滚动 rAF 合并 + 服务端分页/快照；只改其中一项都只能缓解局部。

### 1.4 零构建原生 ESM 下的最优方案

#### 阶段 A：前端渲染治理（P0，不改 API 也能立即收益）

1. **只挂载当前断点的一套列表**
   - 用 `isMobileViewport` 控制 `v-if`（或动态组件），桌面仅挂载 `FilesTable`，移动仅挂载 `FilesMobileList`；禁止再用 `hidden md:table` / `md:hidden` 同时保留两棵 `v-for` 树。
   - 断点切换只在 `matchMedia` 变化时切换一次，不随滚动变化。
2. **统一虚拟窗口 composable**
   - 新增纯函数核心 `virtualWindowCore.js`（计算范围/间距/边界，可单测）与组件侧 `useFileVirtualWindow.js`（监听滚动、`ResizeObserver`、rAF 合并）。
   - 桌面行高固定 `40px`（与现 `ROW_HEIGHT` 一致，`FilesView.js:33`）；移动端改为**固定高度紧凑行**（建议 56–60px）。行内“展开操作”不再把下一行高度撑开，而是改为底部 `openSheet` / 操作抽屉；这样无需动态行高测量，窗口计算稳定。
   - 阈值降到 40–80 左右，且不再排除移动端；窗口为 `overscan=12`，只渲染 `[start, end)`；用上下 spacer 保持滚动条高度（桌面保留 `<tr>` spacer；移动用上下 padding/占位 div）。
   - 滚动回调只记录最新 `scrollTop`，用 `requestAnimationFrame` 每帧最多更新一次；卸载时取消 rAF。
3. **拆分“排序缓存”和“筛选”**
   - `sortedEntries = computed(() => sortedEntriesOf(entries.value, sortKey, sortAsc))`：只在 `entries`、`sortKey`、`sortAsc` 变化时排序一次。
   - `filteredEntries = computed(() => filterSorted(sortedEntries.value, debouncedQuery, showHidden))`：筛选保持已排序顺序，**不再调用 `sort`**；O(N) 过滤，输出可继续供虚拟窗口切片。
   - 名称排序键在 `enrichEntries` 时预计算（保留 `_nameLower`，增加 `_sortName` 只做一次 lower/normalize；自然数字顺序仍由 `Intl.Collator(undefined,{numeric:true,sensitivity:'base'})` 一次性排序承担）。
   - 大数据集如需进一步避免主线程排序卡顿，阶段 B 由服务端排序；前端不再引入 Web Worker 排序的复杂度（除非实测 >50k 条仍超预算，见 §8 风险）。
4. **搜索/防抖/输入法**
   - 防抖保持 `200–250ms`（比现 150ms 更适合大列表），并监听 `compositionstart/compositionend`，中文输入法组合期间不发筛选；筛选变化时只重置一次滚动并丢弃过期渲染。
   - 桌面显示“命中 X / Y”；移动端搜索输入框不与一串按钮共处一行（见 §2 阅读器同样原则）。
5. **聚焦与收藏 O(1)**
   - `favoritePathSet = computed(() => new Set(favorites.value.map(f => normalizeFavoritePath(f.path))))`，模板用 `Set.has` 替代每行 `isFavoritePath` 扫描。
   - `applyFocus` 先通过已排序数组 `findIndex` 定位索引，直接设置 `scrollTop = index * rowHeight` 并更新窗口；`nextTick` 只在 `listViewportRef` 内按唯一 `data-entry-path` 查找当前窗口节点，不再全局 `querySelectorAll`。若索引在当前窗口外，虚拟列表滚动后按索引重算，不依赖目标节点已存在。
6. **加载与刷新状态**
   - `load()` 成功前保留旧列表（加 `aria-busy`/遮罩）或显示骨架，避免旧内容直接消失造成闪烁；错误态保留“重试”与当前路径。刷新时清空排序缓存仅由 `entries` 引用变化自然触发。

#### 阶段 B：后端分页 + 目录快照（P1，面向真正超大目录）

**目标**：首屏只传输和解析一页；同一目录的翻页/筛选不重复枚举；修改操作后缓存失效。

**新增 API 契约（保留旧 `GET /api/Files` 完全兼容）**：

```
GET /api/Files/Page
  query: path, target=container|host|docker:<id>
         offset=0, limit=200 (clamp 50..500)
         sort=name|size|modified, order=asc|desc
         query=<子串>, includeHidden=true|false
  response: {
    path, parent, name, isRoot, isVirtualRoot, target, isReadOnly,
    entries: FileEntryResponse[],
    total: number,            // 应用 hidden/query 后的命中总数
    rawTotal: number,         // 目录原始项数
    offset, limit,
    hasMore: boolean,
    nextOffset: number|null,
    snapshotId: string,       // 快照/版本标识
    generatedAt: string
  }
```

- **服务端流程**：
  1. `DirectorySnapshotCache` 按 `(target, normalizedPath)` 查找快照；快照保存已枚举的条目、原始顺序/各排序索引、创建时间与目录 mtime。
  2. 未命中时调用适配器枚举一次（建议在 `IFileSystemTargetAdapter` 上新增 `ListEntriesAsync(path, ct)` 返回强类型条目；现有 `ListAsync` 复用它并保持旧响应），枚举循环每 256 项 `ct.ThrowIfCancellationRequested()`；`BuildEntries` 的 LINQ 排序改为显式自然序比较器，避免每次重复排序。
  3. 快照 TTL 建议 10–15 秒（轮询/高频刷新场景可配置），LRU 控制最多 8–16 个目录/总条目上限，防止大目录缓存吃内存；写操作（Mkdir/Write/Upload/Rename/Delete）成功后按 `(target, parentPath)` 主动失效，手动刷新可带 `refresh=1` 绕过。
  4. 对 `query`/`includeHidden` 过滤后按 `offset/limit` 切片；排序在快照建立时完成一次，后续分页 O(1) 切片。
  5. 响应头可附 `ETag: snapshotId`，前端刷新携带 `If-None-Match` 可选；首版不做复杂协商，保持简单。
- **排序一致性**：服务端使用与前端 `Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })` 语义一致的自然序比较器（目录优先，再按名称/大小/时间；比较器需单测 `1.jpg < 2.jpg < 10.jpg`、中文/大小写/目录优先）。分页模式下前端**不再二次重排**，只做展示格式化。
- **为何不在 Controller 直接分页**：Controller 只做鉴权与适配器解析；`HostPiercing`、`Docker`、SMB 分支都必须共享能力，放服务层/适配器接口能避免分支漏改。
- **冷启动现实**：首次打开仍需一次 O(N) 枚举与排序；分页解决的是 JSON 体积、解析、DOM 和重复访问。若实测首次枚举仍超预算，再考虑快照落盘或目录索引器（超出本期范围，列入风险）。
- **前端渐进加载**：
  - 首屏请求 `offset=0&limit=200`，渲染第一页；已知 `total` 时滚动条可立即反映总量。
  - 用户滚动到已加载窗口尾部/距尾部 2 屏时预取下一页（200–300 条，按顺序追加）；维护 `loadedEntries` 与 `loadedThrough`，不改变窗口计算方式。
  - 若用户要跳转到未加载的焦点/筛选结果：将 `focus`/搜索交给服务端定位（`focusName` 或 `query` 由后端返回命中页与 `focusOffset`），前端先请求该页再定位；不得假设目标在已加载数组中。
  - 筛选输入防抖后走服务端 `query` 请求；用请求序列号丢弃旧响应（若 `http()` 已有 `AbortSignal` 能力则同时取消，见 `api/client.js` 封装，不绕过统一请求层）。
  - 小目录（total <= 200）可只请求一页；保持旧接口回退开关（`usePagedFiles` 特性常量），便于灰度与回滚。
- **兼容性**：`GET /api/Files` 旧完整接口继续工作；移动端/宿主/Docker 在 P1 先走 `DirectorySnapshotCache` 包装，后续再优化 Docker tar 与 SMB 专用读取。

#### 阶段 C：可选项（不默认）

- 虚拟窗口上增加“已加载范围”轻提示与后台预取节流；对 >50k 条目录可将自然排序放到服务端后台任务/落盘索引。
- 指标埋点：列表首屏耗时、后端枚举耗时、快照命中率、传输字节数、客户端排序耗时、长任务（`PerformanceObserver` longtask）；只记元数据，不记文件名以外内容，遵守脱敏要求。

#### 方案对比与取舍

| 方案 | 首屏 | 交互滚动 | 改造成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| 仅调大 `VIRTUAL_THRESHOLD` 或只优化 CSS | 差（仍全量传输/解析/建节点） | 中 | 低 | 不采用 |
| 纯前端虚拟化（不动后端） | 中（传输与解析仍 O(N)） | 好 | 低–中 | 作为 P0 立即落地 |
| 前端虚拟化 + 后端分页快照 | 好（首屏一页） | 好 | 中 | 推荐 P1 目标 |
| 服务端渲染 HTML 列表 | 首屏好 | 需整页刷新/前端交互退化 | 高，不符合 SPA/ESM 架构 | 不采用 |
| 引入第三方虚拟列表/DataTable | 好 | 好 | 增加 vendor/构建依赖 | 不采用（原生 composable 足够） |

---

## 2. TXT / PDF 文本阅读器

### 2.1 现状问题与证据

#### TXT（`reader` / `text` 模式）

| 问题 | 证据 | 用户可见后果 |
| :--- | :--- | :--- |
| 只加载 256KB，追加是整段拼接 | `previewContent.js:8` `DEFAULT_MAX_BYTES = 262144`；`:94-120` 追加内容到同一个 `content`；`:157-160` `loadMore` | 读小说需反复点“加载更多”；每次追加都重渲染全文，越大越卡；文件仍标记 `truncated` 并禁用保存（`FilePreviewModal.js:74`、`:253`） |
| 每次追加按 `mode=text` 请求，可能再次自动检测编码 | `previewContent.js:91-93` 追加请求带 `encoding` 原值；后端 `ReadChunkAsync` 每块重新判断 `encoding == auto`（`ContainerFileSystemAdapter.cs:235-286`） | 分块边界与自动检测组合下可能出现编码判断漂移或乱码；应一次检测、全窗口复用 |
| 整段内容一次 `v-html` 渲染 | `TextPreviewPane.js:183` `<pre v-html="highlighted">`；`highlightSegments` 在 `:83` 全量扫描并拼 HTML 字符串 | 256KB 尚可，1–5MB 时首次渲染、换行重排、搜索替换都阻塞主线程 |
| 搜索 / 匹配数重复全量正则 | `TextPreviewPane.js:83-90` 同一 query 分别 `highlightSegments` 与 `.match(regex)`；没有预编译/上限/分块 | 输入每个字符（未防抖）都全量扫描两次；大文本输入卡顿 |
| 无章节、目录、阅读进度 | 文件中没有 TXT 章节解析/进度逻辑；只有 `WRAP_KEY`、`FONT_KEY` 两个偏好（`:9-10`） | 小说无法按章跳转；关闭再开回到顶部 |
| 移动端工具栏挤压搜索框 | `TextPreviewPane.js:157` 工具栏 `flex-wrap`；`:158-172` 同时放编码 select、换行、A-/A+、px、搜索 input、匹配数、复制全文 | 320–430px 下搜索输入被压缩到只剩几个字宽/占位符截断（用户截图“查扌”），且工具栏占多行高度 |
| 无排版主题/行距/版心/字体，仅字号与换行 | `TextPreviewPane.js:78-81, 112-121` | 长文阅读舒适度不足，与 EPUB/阅读器体验不一致 |

#### PDF

| 问题 | 证据 | 影响 |
| :--- | :--- | :--- |
| 三层顶栏：弹窗顶栏 + PDF 内工具栏 + iframe 内置 PDF 工具栏 | `FilePreviewModal.js:246-290`；`PdfPreviewPane.js:25-33`；`:34` `<iframe>` | 移动端垂直空间被大量占用，实际 PDF 可视高度很小 |
| PDF 工具栏内又嵌套一个 `.preview-toolbar` | `PdfPreviewPane.js:25` 外层 `.preview-toolbar`，`:28` 内层 `.preview-toolbar` | 结构冗余，窄屏尺寸计算与换行不可控 |
| 外层留白 | `PdfPreviewPane.js:24` `p-2 sm:p-3`；`iframe` 上还有 `rounded` | 移动端进一步压缩内容高度 |
| 无页/缩放/目录/搜索等控制 | 原生 iframe 能力取决于浏览器；当前只有“新标签页打开/下载/说明” | 体验取决于浏览器内建 PDF 查看器；但本期先解决高度与重复栏，PDF.js 见阶段设计 |
| 移动端“新标签页打开”可能被浏览器拦截/不支持内联 | 说明文字已承认（`PdfPreviewPane.js:26, 33`） | 需保留可发现的新标签/下载兜底，但不该常驻占高 |

### 2.2 ReferenceRAG 可借鉴点清单

> 路径：`E:/Works/CSharp/PrivateProject/Web/ReferenceRAG`

| 借鉴点 | 参考位置 | 设计提炼与适配 |
| :--- | :--- | :--- |
| 小说章节正则分层 | `Infrastructure/ReferenceRAG.Infrastructure/Features/FileSystem/TocExtractionStrategy.cs:49-95` | 卷/部（Level 1：`第X卷/部/篇`、`卷X`、`Part`）；章/回/节与 `Chapter`（Level 2）；序/楔子/前言/后记/番外/`Prologue` 等（Level 2）；中文数字序号章节（限长、排除句末标点）。适配为后端 `NovelChapterScanner`，当前行 `trim` 后长度 ≤80，排除以 `。/”/」` 结尾，避免正文句子误判 |
| 章节上限与安全 | `FileReaderService.cs:230-360` 元数据扫描时最多收集 5000 个标题；代码块/ frontmatter 状态机 | 本仓 TXT 无 Markdown 语义时只需章节扫描；设置标题上限（如 2000/5000）与扫描字节/行数上限；失败降级“无章节”，不阻塞正文 |
| 按行区间读取，而非固定字节块 | `FileReaderService.cs` 的 `ReadChunk` / `FileLineRangeResult` 契约 | 后端提供 `startLine/lineCount` 行窗口；一次检测编码；避免前端拼接 256KB 块和章节跳转错位 |
| 行块 LRU 缓存 | `wwwroot/app/services/reader/ReaderWindowStrategy.js:18-109` | `maxLines` 默认 2000、`LineChunkCache` 16 块 LRU；前端窗口裁剪只保留当前 ± 上下文，回看命中缓存 |
| 邻近预取与续读动作 | `PrefetchPolicy.js:11-25`；`ContinuationPolicy.js:14-40` | 距边界 < 1500px 预取；自动向下只追加不移动视口；向上 prepend 必须保持锚点；手动跳转才聚焦目标行 |
| 锚点捕获/恢复 | `VirtualListAdapter.js:18-54, 75-160` | 折行导致行高变化时，以“首个可见行 + 相对偏移”为锚点；恢复时先按索引滚动再叠加 `delta`，不依赖节点仍在 DOM |
| 排版偏好持久化 | `LayoutPreference.js:9-34, 75-102` | 偏好键：换行、行号、版心、主题、字体、字号、行距、窗口最大行数、分页模式；本仓改用 `readUiStorage/writeUiStorage`，不直接访问 localStorage |
| 阅读进度 LRU | `LayoutPreference.js:9, 75-102` | 存 `line` + `updatedAt`，最多 50 条，重插保持最近使用；本仓增加 `target` 与 `percent`、防抖与关闭 flush |
| 安全高亮分段 | `TextLayoutStrategy.js:37-105` | 预编译一次正则；`HIGHLIGHT_MAX_MATCHES=64`；返回 `{text, match}` 分段，不拼 HTML/不 `v-html`，天然防 XSS |
| 排版主题/版心/字体预设 | `TextLayoutStrategy.js:108-169` | 窄/中/全版心（680/840/100%）、默认/羊皮纸/护眼绿/暗夜主题、sans/serif/mono 字体；适配 LWT 语义令牌 |
| 沉浸式与 TOC 命中统计 | `views/Reader.js:622-660`（Zen + OS 全屏）、`:1109-1130`（TOC 命中热区）、`:3631-3650`（底部进度条）、`:2800+`（桌面/移动目录） | 全屏隐藏 chrome、细进度条、目录抽屉；本仓由弹窗统一持有全屏与退出按钮，避免双退出 |
| 窗口加载/预取/锚点实现 | `views/Reader.js:1440-1902` | 初始窗口、距边界预取、prepend 锚点、LRU、窗口裁剪的完整交互顺序，可直接作为行为测试用例来源 |

**不便直接照搬**：ReferenceRAG 使用 Naive UI 的虚拟列表与 Vue 组件生态；LWT 是零构建原生 ESM，不引入 Naive UI。改用“按行窗口 + 行 DOM”而非固定像素虚拟行，因为 TXT 折行后行高可变。

### 2.3 业界方案对比（TXT / PDF）

> 以下为公开产品体验与常见实现归纳，未在本机逐一验证其源码。

| 方案 | TXT/电子书核心做法 | PDF 核心做法 | 可借鉴 | 不采用/差异 |
| :--- | :--- | :--- | :--- | :--- |
| **Legado（阅读）** | TXT 章节规则 + 目录抽屉、字体/背景/行距/边距、阅读进度与书签、换源/缓存、分章加载 | 非主场景 | 章节规则、阅读排版与进度记忆、移动端单手操作 | Android 原生生态；本仓需 Web/ESM 与后端行接口 |
| **Calibre-Web** | 浏览器阅读 TXT/EPUB，分页/流式模式、书签、字体/主题/间距偏好 | 浏览器/内置查看器或下载 | 阅读偏好、分页/滚动双模式、进度恢复 | 服务端模板渲染偏重；本仓 SPA 壳层不同 |
| **Kavita** | 书架/阅读器、进度、书签、连续/分页、字体主题 | 内置 PDF 阅读器（常用 PDF.js 方案），缩放/适配/目录/页码 | PDF 工具栏收敛为一层、连续滚动与进度 | 引入 PDF.js 资产与 worker；本仓当前零依赖优先 |
| **微信读书 Web** | 连续/翻页、目录、进度、字体/背景/行距、笔记、全屏沉浸 | PDF 非核心 | 移动端顶部/底部控制克制、阅读设置收纳、全屏沉浸 | 商业产品能力多，不强求对齐笔记/社交 |
| **浏览器原生 PDF（Chrome/Safari/Edge）** | — | 内建工具栏、连续滚动、缩放、搜索、打印/下载；移动端能力因浏览器而异，可能不内联 | 零依赖、可用即最优；用外层最小化 chrome 把空间让给它 | 无法统一控制目录/主题/进度；移动端兼容性需兜底 |

**结论**：TXT 采用“后端章节/行接口 + 前端窗口阅读器”自建；PDF 先做**弹窗 chrome 收敛 + iframe 全出血 + 行动作复用**，把 PDF.js 作为有明确需求时的懒加载增强（沿用 `docs/ui/design/file-preview-ui-and-interaction-optimization-plan.md` 的 P2 暂缓结论，但调整触发条件为“移动端无法内联/需要统一页码与目录”）。

### 2.4 TXT 阅读器目标设计

#### 2.4.1 后端契约（新增，不改旧 Content 接口语义）

旧 `GET /api/Files/Content` 继续服务代码/JSON/HEX/普通文本与兼容调用；新增阅读器接口（建议 `Features/Files/Routes/FileReaderController.cs`，路由 `api/Files/Reader`）：

1. `GET /api/Files/Reader/Meta?path=&target=&encoding=auto`
   ```json
   {
     "path": "…", "size": 12345678, "encoding": "utf-8",
     "totalLines": 42000, "indexed": true, "indexTruncated": false,
     "isBinary": false,
     "chapters": [
       { "index": 0, "title": "第一卷 序章", "level": 1, "line": 1 },
       { "index": 1, "title": "第一章 剑气", "level": 2, "line": 120 }
     ],
     "maxReadableLines": 2000000
   }
   ```
   - 一次编码探测（BOM/UTF-8 校验/GB18030 等现有规则）；用户手选编码时重算并返回新 `encoding`。
   - 章节扫描：流式读取，不保留全文；标题识别采用 §2.2 的规则；达到 `MaxReaderIndexBytes`（建议 64MB）或 `MaxReaderLines`（建议 2,000,000）后停止并返回 `indexed:false`/`indexTruncated:true`，前端降级现有块读取。
   - 超长单行保护：若单行超过阈值（如 32k 字符）且无换行，返回 `indexed:false` 或建议 `text` 模式，避免一行渲染爆炸。
   - 只读；复用 `FileSystemAdapterFactory`、路径规范化、`CheckFileAccessAsync`、`ReadOnlyMountDetector` 语义；`target=host`/docker 同现有 List/Content 行为。
   - 索引缓存：`ReaderIndexCache` 以 `(physicalPath, size, mtimeUtc, encoding)` 为键，LRU（建议 16–32 个文件），仅存行起始 offset 与 chapters；文件变化自动失效；不缓存全文。
2. `GET /api/Files/Reader/Range?path=&target=&encoding=utf-8&startLine=1&lineCount=200`
   ```json
   {
     "path": "…", "encoding": "utf-8", "totalLines": 42000,
     "startLine": 1, "endLine": 200,
     "lines": ["第一行文本", "…"],
     "hasPrev": false, "hasNext": true,
     "nextStartLine": 201
   }
   ```
   - 行号从 1 开始；`lineCount` 夹在 50–500（窗口大小由前端选）；返回行文本数组（UTF-8 JSON，不再由前端拼接字节块）。
   - 不按字节切割多字节字符；换行统一为 LF 逻辑表示（原文 CRLF 不回写，只读）。
   - 不允许写回/保存；文件在读取期间变化时通过缓存键 mtime/大小失效并返回明确错误码重试。
3. `GET /api/Files/Reader/Search?path=&target=&encoding=&q=&limit=200&prefixChars=40`
   - 可选增强：流式扫描全文件（限制最大扫描字节/行数），返回命中 `{line, column, excerpt, chapterIndex}` 与 `totalHits`（可截断）；响应携带 `truncated`，前端展示“仅前 N 条”。小文件可在前端当前窗口内即时搜索，避免每键请求；大文件用服务端搜索 + 前端窗口高亮。
   - 首版可先不做全文件搜索接口，只做当前加载窗口/已加载块搜索与章节跳转；接口契约先定义，便于后续无破坏增强。

接口安全/兼容要求：
- 所有新 DTO 需纳入 Native AOT 的 JSON 源生成上下文（与现有 `FileListResponse/FileContentResponse` 同处注册），避免反射序列化在 AOT 下失败。
- 前端 API 路径只写在 `wwwroot/app/config.js` 的 `API.files.*`（满足 `FE-API-OWNERSHIP`），经 `http()` 统一鉴权/节点代理；不得直接 `fetch`。
- 保留旧 Content 的 256KB/2MB 块行为；`FilePreviewModal` 的 `needsTextContent` 分流：`reader` 模式走新 Reader 接口，`text/code/json/hex` 保持原路径。

#### 2.4.2 前端信息架构与布局

- **桌面**：
  - 弹窗顶栏保留文件信息、模式切换、下载、关闭、全屏（统一由 `FilePreviewModal` 持有）。
  - 阅读器顶部一行工具条：`目录` 按钮、当前章节标题/上一章/下一章、查找、阅读设置、进度；桌面左侧可展开固定目录栏（宽度约 260–280px），正文版心居中（窄/中/全）。
  - 目录栏：章节列表（标题 + 层级缩进），当前章节高亮；章节多时只渲染可见段/虚拟窗口；点击章节调用 `Range` 加载目标行附近窗口并滚动到锚点。
- **移动端**：
  - 顶部弹窗栏压缩为单行（标题 + 关闭/更多已有模式）；阅读器自身只保留一条**单行**底部控制条：`上一章`、`目录 · 章节名（截断）`、`下一章`；其余入口（搜索、设置、进度、字体）进“更多/设置”抽屉。
  - 搜索不放在常驻多控件行：点击搜索后展开**占满内容宽度的查找条**（输入框 `flex-1 min-w-0` + 上一处/下一处/关闭），避免再次出现 `查扌` 截断；关闭查找后恢复阅读。
  - 设置使用底部 sheet（复用 `store/sheet.js`/`openSheet` 或现有抽屉模式）：字体、字号、行距、版心、主题、换行；改动即时预览并持久化。
- **全屏/沉浸**：
  - 由 `FilePreviewModal` 唯一持有 `isFullscreen` 与退出按钮；正文面板进入全屏后隐藏弹窗顶栏（现有 `v-show="!isFullscreen"`），但不再额外渲染第二个退出按钮。
  - 阅读器可显示自动淡出的极简进度胶囊（进度百分比、目录、设置），不含“退出”按钮；按 `F` 或 `Esc` 由弹窗统一处理（Esc 层级：关闭抽屉/查找 → 退出全屏 → 关闭弹窗）。
  - 全屏态去边：`FilePreviewModal` 全屏 panel 保持 `p-0`、`rounded-none`、`border-0`（现有 `:244`），阅读正文区域无额外卡片边框；图片同规则（见 §3.6）。

#### 2.4.3 窗口加载算法（不依赖动态高度虚拟列表）

TXT 折行后行高可变，固定 `ROW_HEIGHT` 虚拟化会错位。采用“行窗口 + 锚点恢复”：

1. **窗口大小**：每次加载约 200 行（可配置 100–500），对应约 32–64KB 中文文本；DOM 同时只保留当前窗口（必要时保留上一个窗口用于回滚），总数不超过约 400 行。
2. **初始加载**：`Meta` 取编码与章节；有阅读进度则 `Range(startLine=进度行附近)`，否则从第 1 行；`Range` 返回后设置正文滚动顶部。
3. **向下续读**：滚动接近底部（距底 < 1500px，借鉴 `PrefetchPolicy`）且 `hasNext` 时，预取 `nextStartLine` 并追加到当前窗口；自动续读保持视口不动（只追加 DOM，不重置 `scrollTop`）；当窗口行数超过上限（如 600 行），以当前首个可见行为锚点裁剪顶部，并补偿滚动偏移。
4. **向上回看**：接近顶部且 `hasPrev` 时 prepend 上一窗口；prepend 前捕获首个可见行及其 `getBoundingClientRect().top`，插入后用该行新 `top` 差值补偿 `scrollTop`（参考 `VirtualListAdapter.captureAnchor/restoreAnchor`；不要用 `scrollIntoView` 或 `nextTick + 宽度估算` 二次补偿）。
5. **章节/进度跳转**：目标行不在当前窗口时清空旧窗口、加载目标附近窗口，再定位到目标行；不要先渲染全文再滚动。跳转完成后重置锚点与窗口状态，避免旧 `scroll` 回调回写。
6. **锚点保存**：滚动时节流读取首个可见行号（`data-line`）与相对偏移，写入“当前行”；关闭/卸载/切章时立即 flush 到 `readUiStorage`。滚动过程不每个像素写存储。
7. **折叠/换行/字号变化**：排版变化会改变行高；以当前首个可见行为锚点，变更后 `nextTick` 重新计算其位置并恢复；窗口大小与缓存不受影响。
8. **搜索高亮**：只在当前窗口（及其缓存窗口）生成高亮分段；不要对全文拼 HTML。使用安全分段渲染（每行生成文本节点 + `<mark>` 子节点），或对超长行按需分段；匹配数来源与高亮共用一次正则编译，设置单行/全文上限（如 64/500），超出提示。
9. **缓存**：前端 `ReaderWindowCache` 以 `(path, encoding, startLine)` 为键，LRU 16 个窗口；文件/编码变化清空；服务端 `ReaderIndexCache` 提供行 offset 快速定位。缓存键必须包含 `target`，避免容器/宿主同路径混淆。

#### 2.4.4 章节规则与误判控制

后端 `NovelChapterScanner` 采用 ReferenceRAG 的分层正则思想（独立实现、加控制）：

- 卷/部：`^(第[零一二三四五六七八九十百千万0-9]+[卷部篇]|卷[...]+|Part\s+[0-9IVX]+)([\s:：\-\.].*)?$`
- 章/回/节：`^(第[...]+[章节回]|Chapter\s+[0-9IVX]+)([\s:：\-\.].*)?$`
- 特殊章节：`序|序言|序章|楔子|引子|前言|后记|尾声|番外(篇)?|Prologue|Epilogue|Preface`（可带副标题）
- 中文数字序号：`^[一二三四五六七八九十百千万零〇]{1,6}(?:\s[...]{1,4})?[\s\u3000]+\S.{0,45}$` 或独立纯数字行；排除句号/引号/括号结尾。
- 行 `trim` 长度 ≤80；仅匹配独立行（不匹配正文中间出现）；最多 5000 章；标题重复可保留但 TOC 显示可去重提示。
- 不扫描二进制/超长行；若章节数为 0，返回空数组，前端把“目录”按钮置灰或隐藏，不报错。
- 单元测试覆盖：中文章节/卷、英文 Chapter/Part、序跋番外、中文数字、正文句子不误判、超长行/无换行文件降级、上限截断。

#### 2.4.5 偏好与进度存储契约

统一使用 `readUiStorage/writeUiStorage`（`api/client.js:7-22`），禁止业务模块直接 `localStorage`（`FE-STORAGE`）：

```text
lwt.reader.prefs.v1 {
  wrap: true, fontFamily: "sans|serif|mono", fontSize: 17,
  lineHeight: 1.7, width: "narrow|medium|full",
  theme: "auto|sepia|green|night", showLineNumbers: false
}
lwt.reader.progress.v1 {
  "<target>|<path>": { line: 1234, chapterIndex: 2, percent: 0.18, updatedAt: 176... }
}
```

- 进度最多保留 50 条，写入前删除再插入维持 LRU；只保存 line + 章节索引 + 百分比，不保存全文。
- 写入节流 300–500ms；关闭/卸载/切文件 flush；读取失败/隐私模式静默回退默认值。
- 恢复策略：打开文件后若找到进度且行号有效，直接定位并 toast 提示“已恢复上次阅读位置”；不弹阻塞确认框。失效进度（越界/文件已改）静默忽略并可清理。
- 打开时若识别到超长/二进制/索引失败，回退现有块读取并显示原因，不写错误进度。

#### 2.4.6 PDF 阅读器设计

**P0（本期主线，零依赖）**：

1. **移除 PDF 面板独立工具栏**：`PdfPreviewPane` 不再渲染 `.preview-toolbar` 或嵌套 `.preview-toolbar`；只保留内容舞台 `<iframe>`、加载提示、失败兜底（下载/新标签）。
2. **操作入口上收**：`FilePreviewModal` 桌面顶栏已有“下载”；在模式菜单/移动端溢出菜单增加“新标签页打开 PDF”动作（由子面板通过事件/属性声明能力，或在 modal 中按 `mediaKind === 'pdf'` 显示）。移动端只保留**弹窗顶栏一层** + 浏览器 PDF 阅读器自身栏，不再叠加第三层。
3. **全出血舞台**：PDF 分支去掉 `p-2 sm:p-3` 外框留白；非全屏时只保留必要的 1px 分隔或无圆角；全屏时 `p-0`、无圆角边框。iframe 使用 `w-full flex-1 min-h-0 border-0`。`title` 保留可访问名称。
4. **说明不常驻**：把“无法内联时请新标签页打开/下载”从常驻工具栏移到“更多/说明”菜单项或首次失败提示，避免占高；保留 `aria-expanded` 语义的入口由弹窗菜单承担。
5. **兜底可见**：当用户点击新标签/下载按钮时，仍使用授权 URL（`buildAuthorizedUrl` 生成，不拼接令牌到模板）；iframe 加载失败/空白时给一键兜底入口。注意同源 iframe 无法可靠探测内部 PDF 渲染是否成功，不能假装精准错误检测；以“内容区加载超时提示 + 操作入口可发现”为准。

**P1（按需，PDF.js 增强）**：

- 触发条件：移动端目标浏览器无法内联 PDF、或产品明确要求统一页码/目录/文本搜索/主题。
- 方案：vendor 官方 `pdfjs-dist` ESM 构建到 `wwwroot/app/vendor/pdfjs/`（锁定版本与许可证 Apache-2.0），仅当用户选择“增强阅读”或自动兜底时动态 `import()`；worker 同源静态路径，字体/CMap 资源按需随包；不引入构建工具。
- 契约：`PdfJsPane` 提供单页/连续滚动、缩放/适应宽度、页码跳转、目录（若 PDF outline 存在）、搜索、阅读进度；解析失败回退 iframe。需评估文件体积（核心 + worker 约 1MB+，以实际打包为准）、CSP `worker-src`/`script-src`（当前代码中未见 CSP 中间件，但需在部署层确认）、字体与离线可用性。
- 不默认启用：遵循零构建/离线/首屏预算，不让所有用户为未使用的 PDF.js 付出加载成本。

---

## 3. 图片 / 漫画阅读模式与翻译阅读

### 3.1 现状问题与证据

| 问题 | 证据 | 说明 |
| :--- | :--- | :--- |
| 仅有单图查看，无垂直条漫/翻页模式 | `ImagePreviewPane.js` 全文件：缩放/平移/旋转/双指/相邻切换；模板只有一个 `<img>`（`:346`）与左右箭头（`:352-353`） | 打开漫画目录时只能一张张切，长条图需手动滚动单图，无法连续阅读 |
| 页面序列依赖列表当前排序与筛选结果 | `FilesView.js:1466` 传 `:siblings="filteredEntries"`；`FilePreviewModal.js:44-49` 过滤同 `mediaKind` | 用户按大小/时间排序时，图片翻阅顺序会错乱；漫画应按文件名自然顺序（`1,2,10`）独立排序 |
| 缩略图与原图策略已有基础 | `ImagePreviewPane.js:50-51` 缩略图请求 `w=1920`；`:171-176` 放大 >1.1 切原图；`:71-84` 相邻预加载；`FilePreviewExtraService.cs:29-33, 39-78` 缓存 800 张、并发 3、ffmpeg 转码 | 可复用于漫画页；需注意 `host` 目标缩略图能力差异与并发门限 |
| 移动端底栏会换行、`缩略图` 文案可能断行 | `ImagePreviewPane.js:355` `flex-wrap ... sm:flex-nowrap`；`:355-367` 同时放缩放百分比、尺寸、缩小/放大/旋转/1:1/适应/全屏/原图-缩略图/计数 | 320–430px 下多控件换行，带文字按钮被挤压，出现 `[缩略图]` 折行/高度抖动 |
| `1:1` 与“适应”分开，且圆形箭头图标重复 | `ImagePreviewPane.js:362-363`；`:364` 全屏图标；`AppIcon` 中 `refresh` 用于适应窗口，`rotateCw` 用于旋转 | 工具栏中部出现两个近似“↻”的旋转/重置语义，用户难以区分；应合并为单一“适应/1:1”切换，并只保留旋转的 `rotateCw` 图标 |
| 全屏双击退出按钮 | `FilePreviewModal.js:245` 全屏右上角退出按钮；`ImagePreviewPane.js:364` 图片工具栏又有全屏切换按钮；`:344` 舞台仍有 `rounded border`，`:343` 有 `p-2 sm:p-3` | 全屏态同时出现弹窗退出与图片工具栏退出；全屏仍有边距/圆角，未真正去边 |
| 无阅读进度/模式记忆 | `ImagePreviewPane.js` 无 `readUiStorage`；只有内存状态 `imageZoom` 等 | 关闭后回到第一张；模式/宽度偏好不保存 |
| 无翻译阅读 | 本仓图片面板无 OCR/翻译；`ai-gateway` 仅作为独立插件提供 LLM 网关 | 需按可选能力设计，不可假装已有翻译链路 |

### 3.2 Cartoon 参考项目可借鉴点

可定位源码：

- Rust/egui 版：`D:/D/WorkArchives/Rust/_Project/Cartoon`（`src/reader.rs`、`src/bookshelf.rs`、`src/utils.rs`、`src/main.rs`）
- Tauri + Vue 版：`D:/D/WorkArchives/Rust/_Project/TauriCartoon`（`src/views/Pages/Reader.vue`、`Explorer.vue`）
- 原始用户路径 `D:/D/【3】工作项目经验-WorkTest/C#/【个人项目】/跨平台/Cartoon` 不存在；以上为当前机器可定位的 Cartoon 项目。已检查两个目录中 `translate/translation/OCR/翻译` 关键字，**未发现翻译阅读源码**。`_Software/Cartoon/CartoonReader` 仅为运行时数据/日志，无源码。

| 借鉴点 | 参考位置 | 设计提炼与适配 |
| :--- | :--- | :--- |
| 三种阅读模式 | `Cartoon/src/reader.rs:63-86`（SinglePage / ContinuousVertical / ContinuousHorizontal）；`TauriCartoon/.../Reader.vue:28-45` | 本仓提供单页、垂直连续（条漫）、水平翻页/连续；移动端默认垂直或单页可按上次偏好恢复 |
| 单页适配方式 | `reader.rs:88-95` `SinglePageFit::{FitHeight, FitWidth}`；`:513-560` 单页渲染 | 单页模式支持适应高度/宽度切换；与 `1:1` 合并为适应/原始像素切换 |
| 纹理窗口与预加载 | `reader.rs:120-180`：保留当前页 ±30 页纹理；预取前 10 / 后 5，最多 5 并发；`:157-163` 释放窗口外纹理 | Web 端用按页挂载窗口 + 缩略图 URL 预取（2–3 页前瞻、1 页回看），避免 1000 张图一次性创建/解码；长图需处理浏览器解码尺寸上限 |
| 自然排序 | `utils.rs`/`bookshelf.rs` 使用 `human_sort`；`:142-230` 排序 | 页序列用 `Intl.Collator(...numeric:true)` 对文件名排序，独立于列表排序；目录内仅取图片 |
| 阅读进度持久化 | `utils.rs:54-105` DB `page_count/last_read_page`；`:241-265` `update_read_progress`；`TauriCartoon Reader.vue:194-258` | 本仓用 `readUiStorage` 存 `{ index, offset, updatedAt }`，按 target+path 键；进入恢复页并滚动到页内偏移 |
| 垂直条漫宽度调节 | `TauriCartoon Reader.vue:47-65` 底部滑杆 `imageScale`（20–100%） | 垂直模式提供“适合宽度/宽度百分比”滑杆，手机端可单手调；默认 100% 宽度、桌面居中限制最大宽度 |
| 平滑滚动/惯性 | `reader.rs:570-690`（`scroll_delta_remainder` 平滑）；`TauriCartoon Reader.vue:275-450` 物理引擎 | Web 端优先使用原生滚动 + `scroll-snap`/CSS `overscroll-behavior: contain`，不重复造惯性物理引擎；只在翻页模式做点击/滑动/键盘 |
| 键盘与翻页 | `reader.rs:321-385` 方向键/PageUp/PageDown/空格；`:622-628` 上下页 | 垂直模式方向键按页跳；单页/翻页模式 ←/→ 翻页；空格下一页；Esc 退出全屏由弹窗统一 |
| 封面/可见区懒加载 | `bookshelf.rs:245-320` 仅加载可见区封面；`TauriCartoon Explorer.vue:62-80` 封面 | 漫画阅读器只解码视口附近页面；缩略图/封面列表同理 |

**Web 端需超越/规避 Cartoon 的点**：
- TauriCartoon 垂直模式把所有 `<img>` 放在 DOM 中依赖 `loading="lazy"`，超长漫画仍有大量节点与高度未知问题；本仓采用窗口挂载 + 占位高度 + 锚点补偿。
- Rust 版 `README` 指出超长图纹理尺寸限制（如 8192/16384px 可能失败）；Web 端大长图应通过后端缩略图/分段请求降低单图高度，或在客户端检测 `naturalHeight` 超大时按宽度分片渲染（可选增强，先做检测与回退）。
- 任务提到的“翻译阅读”无源码可借鉴；按 §3.5 新建，使用 `ai-gateway` 视觉能力。

### 3.3 业界方案对比（图片/漫画）

> 公开产品体验归纳，未在本机逐一验证源码。

| 方案 | 阅读模式 | 垂直条漫/翻页 | 翻译/叠加 | 可借鉴 | 不采用/差异 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Komga** | Web 阅读器：单页/双页、连续垂直、webtoon、从右到左、适应宽度/高度、阅读进度/书签 | 支持连续滚动与翻页；页间预加载 | 不以内置翻译为主，依赖外部工具 | 阅读模式与进度模型、图像序列自然排序、进度恢复 | 服务端媒体库/OPDS 体系重；本仓是文件目录直接预览 |
| **Kavita** | 浏览器阅读器：单页/双页、连续垂直、webtoon、缩放/适应、键盘/点击区、进度 | 支持连续与翻页；章节/卷 | 无内置翻译或依赖扩展 | 移动端控制条收敛、阅读设置在抽屉、双击缩放 | 后端漫画库模型重；不引入 |
| **Mihon（Tachiyomi 后继）** | Android：单页/双页/连续垂直/webtoon、RTL、点击区、预加载、进度 | 业界成熟的手势与预加载模型 | 通过扩展/外部翻译，非核心 | 未放大才横滑翻页、进度/预加载窗口、阅读方向 | 原生 Android；Web 需处理浏览器手势与滚动冲突 |
| **Pixiv Comic Web** | 网页漫画：单页/连续垂直、点击/滚动、缩放、页面指示 | 以内容为中心的全屏阅读 | 平台侧翻译/本地化配套（非通用源码） | 全屏沉浸、隐藏 chrome、页面指示简洁 | 商业平台；不照搬其网络/账号体系 |
| **本仓方向** | 原生 Vue/ESM：单页、垂直条漫、水平翻页；可选翻译覆盖层 | 窗口挂载 + 缩略图预取 + 原生滚动 + 进度记忆 | 通过可选 AI 视觉接口生成气泡/整页译文 | 复用现有手势/缩略图/弹窗/存储 | 不引入 Viewer.js/PhotoSwipe 等重型库 |

### 3.4 图片/漫画阅读模式目标设计

#### 3.4.1 入口与模式

- 在图片预览工具栏/更多菜单加入“阅读模式”：`单页`（现有行为）、`垂直条漫`、`水平翻页`；移动端默认记住上次模式（`lwt.image.reader.prefs.v1`），首次默认 `单页`，若当前目录判定为漫画页（多张竖向图片）可由用户一键切换，不自动改变行为。
- 阅读序列 `pages`：
  - 来源为当前目录同 `mediaKind === 'image'` 的条目；在 `FilesView` 或 `FilePreviewModal` 生成**自然文件名排序**的 `readerPages`（目录优先不适用，仅文件；过滤隐藏文件规则遵循列表当前 `showHidden` 结果；不跟随列表的 size/time 排序）。
  - 页面标识用 `target + path`；当前 `previewEntry` 在序列中的索引作为进度。
  - 序列很大时 `pages` 只保留轻量 DTO（path/name），不预请求图片。
- 模式切换保持当前页索引；在垂直模式切换到单页时滚动到当前页顶部；单页切换到垂直模式时定位到当前页。

#### 3.4.2 单页模式（保留并增强）

- 复用现有缩放、平移、旋转、双指、滚轮、相邻切换、原图/缩略图回退（`ImagePreviewPane.js:94-320`）。
- 修复 §3.6 的三项细节；单页是默认模式与兜底模式，不改变既有键盘 `←/→/0/1/+/-/R` 契约（`0/1` 仍分别对应适应/1:1，尽管按钮合并为一个切换控件）。
- 相邻预加载继续使用 `new Image()` 预取缩略图（遵循不绕过请求层的约定），但预取数量与浏览器内存受控（当前最多 40 个 URL，`:79` 保留）。

#### 3.4.3 垂直条漫模式

- **容器**：独立滚动容器（`overflow-y: auto; overscroll-behavior: contain; scrollbar`），位于弹窗内容区，铺满可用高度；全屏态去边。
- **页面列表**：按自然序渲染；每页为 `<img>` + 占位容器。占位比例先使用估计值（如 3:4 或上一张已加载页面的比例），图片 `load` 后以 `naturalWidth/naturalHeight` 更新比例；高度变化时用锚点补偿防止阅读位置跳动。
- **窗口挂载**：仅挂载当前可见页 ±2–3 页（以及预取页）的 `<img>`；其余使用占位高度 + `content-visibility: auto; contain-intrinsic-size` 的容器（原生 CSS，无库）。用 `IntersectionObserver` 或滚动位置计算当前页/挂载范围。
- **图片地址**：优先缩略图接口（按设备像素比与容器宽度请求合适宽度，如 `w=1080` 或 `w=1440`，不超过后端 2560 上限），同时保留原图 URL 兜底；当前 `ImagePreviewPane` 的 `w=1920` 偏大，长漫画会浪费解码/带宽，应按视口尺寸取 `Math.min(2560, ceil(cssWidth * dpr))` 并对同宽度缓存复用。放大查看/点击某页可切换到原图或单页模式。
- **预取与限流**：仅预取当前页后 2 页、前 1 页；后端缩略图并发门限为 3（`FilePreviewExtraService.cs:31`），前端不要挂载几十张同时请求；失败时回退原图并显示该页错误/重试，不阻塞其他页。
- **滚动与进度**：
  - 当前页由 `IntersectionObserver`/位置计算取“顶部最接近视口顶部的可见页”；计算比例后更新顶部/悬浮页码 `当前 / 总数`；进度条可拖动跳页。
  - 进度存 `{ index, offsetRatio, updatedAt }`（偏移为当前页内比例，避免仅存页索引丢失页内位置）；节流写入，关闭/切页 flush。
  - 恢复时先按估计高度定位到页索引，再在图片加载后按 `offsetRatio` 微调；使用锚点补偿避免布局抖动。
- **宽度调节**：底部/顶部设置条提供“适应宽度 / 宽度百分比（如 40%–100%）”滑杆；默认移动端 100%，桌面最大宽度约 900–1200px 居中；宽度变化保持当前页锚点。参考 `TauriCartoon Reader.vue:47-65`。
- **大长图**：图片高度超过阈值（如 4096/8192px）时，后端缩略图按宽度缩放可缓解；若仍超限/解码失败，提示“该页过长，单独打开/放大查看”并允许切单页，避免整页崩溃。分片渲染列为后续增强，不在 P0 强做。

#### 3.4.4 水平翻页模式

- 单页翻页：左右按钮/点击区域（移动端左 1/6 上一页、右 1/6 下一页，避开中间操作）、键盘 ←/→/空格；支持 RTL（从右到左）开关（漫画常见，持久化）。
- 宽屏可选双页：当视口宽 ≥ 900px 且用户开启“双页”时，按封面单页后成对显示；移动端保持单页。零构建用两天 flex 容器即可，需处理奇数页对齐与 RTL 顺序。
- 翻页保持当前页预加载下一张缩略图；不与垂直滚动混用手势，避免浏览器下拉刷新/回弹冲突。

#### 3.4.5 进度/偏好存储

```text
lwt.image.reader.prefs.v1 {
  mode: "single|vertical|paged", fitWidth: 100, rtl: false,
  doublePage: false, useThumbnail: true
}
lwt.image.progress.v1 {
  "<target>|<directory>|<current path>": { index, offsetRatio, updatedAt }
}
```

- 进度按目录序列或当前图片路径保存；目录内新增/删除图片导致索引偏移时，同时保存当前文件 path，恢复优先按 path 查当前索引，找不到再退回 index。最多保留 50 条 LRU。
- 全部走 `readUiStorage`/`writeUiStorage`，不直接访问 `localStorage`；切换序列/模式不污染单图偏好。

### 3.5 翻译阅读设计（可选、默认关闭、需显式同意）

**现状复用评估**：
- `ai-gateway` 插件提供 OpenAI/Anthropic/Gemini 协议接入与互转、流式/工具、密钥加密存储与 ClientKey 管理（`plugins/ai-gateway/plugin.json`、`docs/feature-guides/ai-gateway-and-ui-assistant.md`）；其代理测试已覆盖 `image_url` data URL 视觉消息（`plugins/ai-gateway/internal/proxy/proxy_test.go:79`）。
- 但 `ai-gateway` 数据面在容器内 `127.0.0.1:18096`，插件 ingress 当前只暴露控制台 subpath（`plugin.json` routes），浏览器不应直接持有网关 ClientKey；主系统前端应调用**本机 WebHost 新接口**，由后端服务侧读取配置/调用网关，密钥永不下发浏览器（参考 `ui-assistant` 配置接口不返回 `apiKey` 的模式）。

**能力分层**：
1. **P0（不做 AI）**：提供“外部翻译工具”说明/复制当前图片路径或导出；不误称已支持翻译。
2. **P1（可选，管理员已配置模型时）**：阅读工具栏出现“翻译当前页”；首次点击弹出明确同意说明（图片将发送至已配置的模型服务；可取消；默认不自动发送）。后端读取图片（必要时按长边 ≤1568px 缩放/转 JPEG data URL 以控制 token 与带宽），调用已配置的视觉模型，返回 JSON：
   ```json
   {
     "regions": [
       { "x": 0.12, "y": 0.20, "w": 0.30, "h": 0.08,
         "source": "…原文…", "translation": "…译文…" }
     ],
     "fullTextSource": "…",
     "fullTextTranslation": "…",
     "model": "alias", "truncated": false
   }
   ```
   坐标为相对图片宽高（0–1），前端按原图显示区域绝对定位气泡层；点击气泡切换“原文/译文/隐藏”。若模型无法给出可靠边界框，降级为整页译文面板（侧栏/底部 sheet），不把错误坐标硬叠在图上。
3. **P2**：批量翻译/预翻译页面、缓存到服务端按内容哈希复用、术语表/语言选择、本地 OCR 模型（超范围）。

**接口与安全契约**：
- 路由建议 `POST /api/Files/Reader/ImageTranslation`，请求仅含 `path,target,targetLang,pageIndex?`，不接收任意 URL（避免 SSRF）；后端校验路径授权与图片类型，读取本地文件。
- 后端通过配置的内部 ClientKey/别名调用 `http://127.0.0.1:18096/v1/...`，或由平台插件路由/服务发现提供；不把密钥或上游响应头回传前端；日志只记录模型别名、耗时、状态，不记录图片内容/译文正文。
- 仅在用户显式开启并同意后发送；关闭/未配置时按钮不可见或禁用并说明“未配置翻译模型”。发送前提示外部传输风险；不自动上传浏览/预加载的图片。
- 超时（如 60s）、并发限制（如同时 1–2 页）、取消（切页/关闭时取消请求）、失败可重试且不影响普通阅读；返回内容做 HTML 转义/纯文本渲染，禁止 `v-html`。
- 缓存键：`sha256(图片bytes或 path+size+mtime) + targetLang + modelAlias + promptVersion`；缓存放内存 LRU/服务端本地临时缓存，不跨用户共享敏感图片 (或个人图片按用户/会话隔离)。
- 成本/尺寸限制：单页文件大小上限（如 20MB）、输出缩放、最多区域数；大图先缩略图再送模型。

### 3.6 上一轮图片预览 3 个收尾细节的落地方案

1. **合并 `1:1 / 适应`，消除双 `↻` 图标**
   - 工具栏只保留一个“适应/1:1”切换按钮（按钮文案/图标随状态变化，`aria-pressed` 标识当前是否为 1:1），点击等价于现有 `toggleActualOrFit()`（`:194`）；双击图片仍切换；键盘 `0`/`1` 仍分别直达适应/1:1（保持兼容）。
   - 旋转只保留 `rotateCw` 图标；删除重复的圆形箭头语义按钮（当前 `:363` 的 `refresh` 与 `:361` 的 `rotateCw` 视觉相近），并在 `aria-label/title` 明确“旋转 90°”与“适应窗口/1:1”。
   - 更新 `tests/frontend/mobile-file-preview.test.mjs` 中关于按钮文案/`1:1` 的断言，新增“只存在一个旋转类图标按钮”的静态/行为断言。
2. **移动端底栏单行，防止 `[缩略图]` 折行**
   - 移动端工具栏容器固定 `flex-nowrap`、`min-w-0`、`overflow-hidden`，禁止 `flex-wrap` 与 `overflow-x-auto`（避免旧问题“裁切/横向滚动”回归）。
   - 单行只保留高频主操作：`缩小`、缩放百分比、`放大`、`适应/1:1`、`更多`（溢出菜单）；`旋转`、`原图/缩略图`（用图标 + `aria-label`，或收进“更多”）、尺寸、页码计数、全屏（由弹窗持有，见下）移入溢出菜单/次级 sheet。
   - “原图/缩略图”若保留在底栏，使用固定宽度图标按钮（不渲染会折行的中文标签，或在宽屏 `sm:` 才显示文字）；确保 320px 下所有按钮 `shrink-0`、百分比徽标 `min-w` 固定，任何子项不换行。
   - 溢出菜单复用现有 `PreviewToolbar` 的 Teleport/焦点/Esc 能力（`components/preview/PreviewToolbar.js`），避免另造弹层。
3. **全屏态去边且避免双退出按钮**
   - 所有权：`FilePreviewModal` 是唯一的全屏状态与退出入口。全屏时顶部栏隐藏，保留 `FilePreviewModal.js:245` 的右上角退出按钮；`ImagePreviewPane` **不再渲染自己的全屏按钮**（移除 `:364` 或仅保留一个非全屏“进入全屏”入口并调用 `$emit('toggle-fullscreen')`，全屏时隐藏；更简洁是只由弹窗顶栏/菜单触发）。
   - `FilePreviewModal` 全屏 panel 已是 `p-0`、`rounded-none`、`border-0`（`:244`）；`ImagePreviewPane` 根容器在全屏时去掉 `p-2 sm:p-3`，舞台去掉 `rounded border`（`:343-344`），改为 `p-0`、`border-0`、`rounded-none`、背景铺满。单页与垂直/翻页模式共用该全屏契约。
   - 键盘 `Esc`：先关闭溢出菜单/翻译弹层 → 退出全屏 → 关闭弹窗（保持 `FilePreviewModal.js:205-210` 层级）；全屏退出按钮只有一个，`aria-label` 唯一。

---

## 4. 基础设施复用、第三方依赖与业界对比汇总

### 4.1 可复用基础设施

| 设施 | 位置 | 复用方式 | 注意点 |
| :--- | :--- | :--- | :--- |
| 预览工具栏令牌/样式 | `design-system/components.css:983-1128`；`tokens.primitive.css` | 所有新工具栏继续使用 `.preview-toolbar`、`.preview-icon-btn`，保持 36px 桌面/移动控件契约 | 移动端不可用 `flex-wrap` 破坏单行；修改 CSS 必须同步 `index.html` 缓存版本且注释不能出现 `*/` |
| 溢出菜单组件 | `components/preview/PreviewToolbar.js` | 图片次级操作、PDF 打开方式、阅读器设置/更多 | Teleport 到 body；Esc/焦点恢复已有行为，直接复用 |
| 统一请求/授权/存储 | `api/client.js:7-35`：`readUiStorage/writeUiStorage/http/buildAuthorizedUrl` | 进度/偏好、缩略图 URL、新 Reader API | 业务模块禁止直接 `localStorage`/裸 `fetch`；API 路径只进 `config.js` |
| 缩略图服务 | `FilePreviewExtraService.cs:29-78`（`w` 240–2560、缓存 800、并发 3） | 图片单页/垂直漫画/预取；按视口 DPR 选宽 | `host` 目标缩略图可能不可用，需回退原图；长图解码限制 |
| 分块读取 | `ContainerFileSystemAdapter.cs:27-32, 185-360`（4KB–2MB，offset/nextOffset/encoding） | 代码、HEX、普通文本兜底；Reader 接口复用编码/路径/权限逻辑 | 阅读器按行窗口不要退化为 256KB 字节拼接 |
| 路径与权限 | `FilesController`、`CheckFileAccessAsync`、`ReadOnlyMountDetector`、adapter factory | 新 Reader/Page 接口统一复用 | 覆盖 container/host/docker/SMB；只读红线 |
| 预览弹窗壳层 | `FilePreviewModal.js`（历史、手势、焦点陷阱、Esc、全屏、文件导航、信息抽屉） | 阅读器/漫画共用，保持返回焦点与单实例 | 需拆分并明确全屏退出所有权，避免子面板重复按钮 |
| 模式与文件导航 | `previewTypes.js`、`PreviewFileNav.js`、`MediaPreviewPane.js` | 扩展阅读模式选项/序列导航 | 图片序列需自然排序而非列表排序 |
| EPUB 交互模式 | `EpubPreviewPane.js:194-235`（目录抽屉、章节上下、字号、进度） | TXT 阅读器布局/目录抽屉/进度键命名借鉴 | EPUB 使用 `v-html` 渲染富文本，TXT 不得直接照搬未转义 HTML |
| 设计系统 sheet/Fab | `store/sheet.js`、`Fab.js`、`openSheet` | 移动端阅读设置、图片操作抽屉 | 遵守移动端单行 toolbar/抽屉规范 |
| AI 网关 | `plugins/ai-gateway/plugin.json`、`docs/feature-guides/ai-gateway-and-ui-assistant.md`、代理测试视觉用例 | 可选翻译后端的能力出口 | 数据面内部地址/ClientKey 不下发浏览器；需后端代理、显式同意、审计脱敏 |
| 验收/门禁 | `scripts/accept-live.ps1`、`scripts/acceptance-cases.json`、`tests/frontend/*.test.mjs`、`frontend-gate.cjs` | 扩展示例用例与静态门禁 | 现有测试断言可能依赖旧标记，需同步更新并在 PR 说明 |

### 4.2 零构建第三方库权衡

| 候选 | 用途 | 体积/维护 | 结论 |
| :--- | :--- | :--- | :--- |
| 无库（原生 ESM + Vue + CSS） | 列表虚拟窗口、TXT 窗口、漫画滚动、PDF iframe | 0 额外资产 | **默认方案** |
| `pdfjs-dist` | 统一 PDF 渲染/目录/搜索/页码 | 约 1MB+ 核心/worker + 字体/CMap；Apache-2.0；需 CSP/worker 适配 | 仅当 iframe 移动端不可用或明确需要统一控制时，按需 vendor 懒加载（P2） |
| Viewer.js / PhotoSwipe 等 | 图片/漫画查看器 | 额外样式/手势体系，与本仓设计令牌、翻译/漫画序列集成成本高 | 不采用 |
| 虚拟列表库（如 TanStack Virtual） | 列表/正文虚拟化 | 需 vendor/构建或额外适配；本仓已有简单固定行窗口需求 | 首版不采用；若未来 >50k 且多种可变高度场景再评估 |
| `hls.js`/`mpegts.js` | 视频（非本任务） | 已有暂缓结论 | 保持暂缓 |

---

## 5. 分阶段落地契约

### 5.1 阶段 P0：零构建止血（1–2 人日，低风险）

**范围**：只改前端列表渲染与图片/PDF 工具栏 + 少量纯函数抽取，不改 API 契约。

1. **FilesView 列表治理**
   - 桌面表格/移动卡片二选一挂载（`v-if`）。
   - 新增 `utils/virtualWindowCore.js`（纯函数）+ `components/files/useFileVirtualWindow.js`：桌面/移动统一窗口化，移动端启用；rAF 合并滚动；`overscan=12`。
   - 排序缓存与筛选分离；筛选防抖 220ms + IME 组合保护；收藏 `Set` 化；`applyFocus` 按索引定位。
   - 移动端行内操作改为固定高度行 + 操作 sheet，消除动态行高。
   - 验收：10k 条目移动/桌面仅一套列表、节点数受窗口约束、排序仅一次、滚动无明显长任务（具体见 §7）。
2. **PDF/图片收尾**
   - 移除 `PdfPreviewPane` 嵌套工具栏/外框留白；PDF 操作上收弹窗溢出菜单；iframe 全出血。
   - 图片工具栏合并 `1:1/适应`、移动单行 + 溢出菜单、全屏去边与单退出按钮。
   - 更新既有测试中断言旧 `flex-wrap`、PDF `preview-toolbar`、双按钮的用例，新增对应行为测试。
3. **不包含**：TXT 新阅读器、漫画多模式、翻译、后端分页、PDF.js。

### 5.2 阶段 P1：阅读器与分页契约（3–5 人日，中等风险）

**后端**：
- `FilesController` 之外新增 `FileReaderController`（`GET /api/Files/Reader/Meta|Range|Search?`），及 `FileReaderService`/`NovelChapterScanner`/`ReaderIndexCache`。
- 列表分页 `GET /api/Files/Page` + `DirectoryPageService`/`DirectorySnapshotCache`，先覆盖 container/host/docker/SMB 现有适配器路径；写操作失效；旧 `GET /api/Files` 保持兼容。
- DTO 与 Native AOT JSON 源生成上下文注册；单元/集成测试覆盖章节正则、编码、行范围、权限、分页/失效。
- 权限、只读挂载、二进制/超限降级、路径穿越防御保持现有标准。

**前端**：
- `FilePreviewModal` 按 §6 拆分（先拆壳层/状态/键盘）。
- 新增 TXT 阅读器模块（`preview/reader/*`）：Meta 加载、TOC 抽屉、行窗口/锚点/预取、进度/偏好、查找条、设置 sheet、全屏胶囊/进度条。
- 图片阅读模式：`preview/image/*`（状态与手势拆分、单页/垂直/翻页、自然序列、进度/宽度、窗口挂载与预取）。
- 文件列表接入分页渐进加载（特性开关回退旧完整列表）。
- 验收：TXT 5–20MB 小说可分段阅读/章节跳转/进度恢复/移动搜索不截断；图片 100+ 页漫画垂直连续滚动无全量解码；大目录分页首屏与滚动达标。

### 5.3 阶段 P2：可选增强（按需，不阻塞 P0/P1）

- PDF.js 懒加载增强（仅在触发条件满足时引入，附许可证与安全/csp 评估）。
- 图片翻译阅读（后端代理 AI 网关、明确同意、缓存/取消/降级）。
- 大目录二级优化：>50k 条目服务端索引/后台预生成快照；前端性能埋点与验收用例扩展。
- 图片长图分片、双页/RTL 细节、TXT 全文件搜索接口前端接入。

### 5.4 兼容/回滚要求

- 旧 `GET /api/Files`、`GET /api/Files/Content` 不删除、不改变字段语义；新接口通过特性开关/前端能力探测启用。
- 新阅读模式均为显式切换或新增按钮，不改变 `.txt` 默认打开路径的既有行为（先保证 `reader` 模式默认仍可读；可在 P1 默认使用新 Reader 接口但保留回退到旧 Content 的开关）。
- 图片单页模式保留所有现有手势/快捷键；全屏/工具栏改动需通过回归测试。
- 若后端分页/Reader 接口异常，前端显示明确错误并提供重试/旧接口回退，不空白。
- 缓存/LRU 只存派生数据，不修改源文件；写操作后失效；避免把大文件内容长期驻留内存。

---

## 6. 文件拆分与 400 行门禁规划

### 6.1 当前基线（2026-12-18）

| 文件 | 当前行数 | 门禁/余量 |
| :--- | ---: | :--- |
| `wwwroot/app/views/FilesView.js` | 1527 | 视图上限 2000；接近，加入阅读/分页逻辑会超 |
| `components/FilePreviewModal.js` | 317 | 非视图上限 400；现有测试 `PREVIEW-OPT-01` 还断言 `<=320` |
| `components/preview/TextPreviewPane.js` | 202 | 余量 198 |
| `components/preview/ImagePreviewPane.js` | 370 | 余量 30，新增模式必然超限 |
| `components/preview/PdfPreviewPane.js` | 37 | 余量充足，但结构需重写 |
| `components/preview/previewContent.js` | 280 | 余量 120；不要塞入阅读器逻辑 |
| `components/preview/MediaPreviewPane.js` | 50 | 路由壳层 |
| `components/preview/EpubPreviewPane.js` | 约 240 | 可复用交互，不强行合并 |

门禁依据：`frontend-gate.cjs:778-789`（非视图 >400 失败，视图 >2000 失败）；`FE-API-OWNERSHIP`/`FE-STORAGE`/`FE-IMPORT-BOUNDARY` 等（此前文档已列）。

### 6.2 目标拆分（每个非视图文件目标 ≤300–350，硬上限 400）

**文件列表/大目录**

| 文件 | 责任 | 目标行数 |
| :--- | :--- | ---: |
| `views/FilesView.js` | 路由/标签/操作编排壳层，组合子组件 | ≤800–900 |
| `components/files/FileDesktopTable.js` | 桌面表格 + 虚拟 spacer 渲染 | ≤260 |
| `components/files/FileMobileList.js` | 移动固定行卡片 + 操作入口 | ≤220 |
| `components/files/FileActionSheet.js` | 行内操作底部 sheet 内容 | ≤180 |
| `components/files/useFileListLoader.js` | load/分页/筛选请求、竞态序列号、错误态 | ≤280 |
| `components/files/useFileVirtualWindow.js` | 滚动/rAF/窗口、焦点定位 | ≤220 |
| `utils/virtualWindowCore.js` | 范围/间距/锚点纯函数（无 Vue） | ≤150 |
| `utils/naturalSort.js` | 自然排序/键生成（列表、图片序列共用） | ≤120 |
| `components/files/fileListFormat.js` | enrich/format/icon 纯函数 | ≤160 |
| 新后端 `Features/Files/Services/DirectoryPageService.cs` + `DirectorySnapshotCache.cs` | 分页/快照/失效 | 各自 ≤300（C# 无 400 硬门禁，仍保持单一职责） |
| 新后端 `Features/Files/Services/FileReaderService.cs` + `NovelChapterScanner.cs` + `ReaderIndexCache.cs` | 元数据/行窗口/章节/缓存 | 各自 ≤300 |

**预览弹窗/阅读器**

| 文件 | 责任 | 目标行数 |
| :--- | :--- | ---: |
| `components/FilePreviewModal.js` | 壳层/组合/全屏与子面板路由 | ≤300（现有测试 <=320 保留或下调） |
| `components/preview/PreviewHeader.js` | 顶栏标题/模式/操作/移动溢出 | ≤220 |
| `components/preview/usePreviewModalState.js` | 内容模式/编码/保存/历史/手势/快捷键 | ≤300 |
| `components/preview/previewKeyboard.js` | 快捷键纯函数/Esc 层级 | ≤120 |
| `components/preview/TextPreviewPane.js` | 保留 text/json/hex 展示（轻量改动） | ≤260 |
| `components/preview/reader/ReaderPreviewPane.js` | TXT 阅读器布局壳层 | ≤300 |
| `components/preview/reader/useReaderController.js` | Meta/Range/窗口/预取/进度编排 | ≤320 |
| `components/preview/reader/readerWindowCore.js` | 窗口/锚点/裁剪纯函数 | ≤200 |
| `components/preview/reader/readerHighlight.js` | 正则编译/安全分段/上限 | ≤140 |
| `components/preview/reader/ReaderToolbar.js` | 桌面/移动阅读工具栏 + 查找条 | ≤220 |
| `components/preview/reader/ReaderTocDrawer.js` | 目录抽屉 + 章节虚拟/滚动 | ≤220 |
| `components/preview/reader/ReaderSettingsSheet.js` | 排版/主题设置 | ≤180 |
| `components/preview/reader/readerPreferences.js` | prefs/progress 读写/LRU/防抖 | ≤180 |
| `components/preview/PdfPreviewPane.js` | 原生 iframe 舞台 + 兜底 + 可访问性 | ≤120 |
| `components/preview/pdf/pdfJsLoader.js` + `PdfJsPane.js`（P2） | 懒加载/增强渲染 | 各 ≤300 |

**图片/漫画**

| 文件 | 责任 | 目标行数 |
| :--- | :--- | ---: |
| `components/preview/ImagePreviewPane.js` | 模式壳层/序列/分发（原路径保留） | ≤300 |
| `components/preview/image/useImageViewer.js` | 缩放/平移/旋转/双指/轮播状态 | ≤300 |
| `components/preview/image/ImageStage.js` | 单页舞台渲染/加载/错误/导航 | ≤240 |
| `components/preview/image/ImageToolbar.js` | 单行主操作 + 溢出菜单 + 1:1/适应合并 | ≤220 |
| `components/preview/image/comicSequence.js` | 自然序列/进度/索引解析纯函数 | ≤140 |
| `components/preview/image/useComicReader.js` | 垂直/翻页控制器、窗口挂载、锚点 | ≤320 |
| `components/preview/image/ComicVerticalReader.js` | 垂直条漫舞台/占位/宽度滑杆 | ≤260 |
| `components/preview/image/ComicPagedReader.js` | 水平翻页/双页/RTL | ≤240 |
| `components/preview/image/imageTranslation.js` | 翻译覆盖层/气泡/同意与状态（P2） | ≤280 |
| `components/preview/image/imageProgress.js` | 图片阅读 prefs/progress 存储 | ≤150 |

**测试与门禁同步**
- 新增纯函数单测：`virtualWindowCore`、`naturalSort`、`readerWindowCore`、`readerHighlight`、`readerPreferences`、`comicSequence`、`imageTranslation`（格式化/错误态）。
- 行为测试：列表仅挂载一套、移动虚拟窗口、排序只执行一次；TXT 行窗口/章节跳转/进度恢复/移动查找条；图片工具栏单行、无重复退出、全屏无边框、垂直翻页/进度。
- 现有静态断言需更新：`PREVIEW-OPT-01`（FilePreviewModal 行数上限与模板断言）、`MOBILE-FILE-PREVIEW-05`（PDF `preview-toolbar`、图片 `flex-wrap` 等），更新时以新行为为准，不为了过测保留错误结构。
- 新增 API 路径只写入 `config.js`；新组件不跨 import `views/`；CSS 改动同步 `wwwroot/app/index.html` 对应 `?v=` 版本。

---

## 7. 验收标准

### 7.1 大目录性能验收

测试夹具：在 Dev 容器临时目录生成 10,000 个混合条目（含目录/文件/中文名/数字名），以及 1,000 条小目录回归；不在仓库工作区创建临时文件。只允许清理自己创建的测试目录。

| 编号 | 验收项 | 通过标准 |
| :--- | :--- | :--- |
| DIR-01 | 单一列表树 | 移动视口渲染后 DOM 只包含移动列表（或桌面只含表格）；不存在隐藏的重复 `data-entry-name` 树；`querySelectorAll('[data-entry-name]').length` 约等于窗口行数 |
| DIR-02 | 虚拟窗口 | 10k 条目下，桌面/移动 DOM 行数均 ≤ 窗口可见行数 + 2×overscan（固定常量断言/测试）；滚动始终不随 N 线性增长 |
| DIR-03 | 排序缓存 | 切换筛选词/隐藏文件不触发排序（单测 spy 比较器调用次数为 1 次排序）；排序切换才重排 |
| DIR-04 | 搜索防抖/输入法 | 输入过程仅防抖结束后筛选一次；IME 组合期间不筛选；结果在 250ms 防抖 + 渲染预算内 |
| DIR-05 | 滚动响应 | 10k 条目下桌面/移动滚动无 >100ms 长任务（目标帧率稳定；用 DevTools Performance 记录）；rAF 合并生效 |
| DIR-06 | 聚焦 | 深路径 `#/files?path=...&focus=<名字>` 能滚动到目标且不扫描不可见节点；目标在分页未加载区时能服务端定位后到达 |
| DIR-07 | 分页契约（P1） | `GET /api/Files/Page` 返回 `total/rawTotal/hasMore/nextOffset/snapshotId`；limit 生效；分页顺序与旧完整列表自然排序一致（1,2,10 回归）；越界 offset 返回空页；权限错误与旧接口一致 |
| DIR-08 | 快照失效 | 新增/重命名/删除后再次请求看到变化；未修改目录重复请求快照命中（单测/日志指标）；TTL/LRU 不跨目标串数据 |
| DIR-09 | 多目标回归 | container/host/docker（运行中与停机降级）列表行为正确，旧 `GET /api/Files` 仍工作 |
| DIR-10 | 端到端 | 目标路径 `/data/lwt/rd/r755/f/文本/精校小说`（若可访问）首屏可用行出现时间较基线显著下降；目标：Dev 环境 10k 条目 ≤1.2s（首屏可见行），移动端交互可接受（【待真机实测】记录基线与结果，不伪造数字） |

### 7.2 TXT/PDF 阅读器验收

| 编号 | 验收项 | 通过标准 |
| :--- | :--- | :--- |
| TXT-01 | 章节解析 | 含中文章/卷、英文 Chapter/Part、序跋番外的测试 TXT 返回正确层级/行号；正文中带句号的“第一章……”不误判；>5000 章或超长行按上限降级标记 |
| TXT-02 | 行窗口读取 | `Range` 返回指定行、`hasPrev/hasNext`、编码一致、无乱码（UTF-8/GB18030/UTF-16 样本）；越界夹取；只读；权限校验 |
| TXT-03 | 大文件阅读 | 5–20MB TXT 打开不一次性渲染全文；同时 DOM 行数受窗口上限约束（如 ≤600 行）；滚动触底/触顶按窗口续读并保持锚点不跳动 |
| TXT-04 | 目录/跳转 | 桌面侧栏/移动抽屉显示章节并高亮当前章；点击章节加载目标窗口并定位；无章节时按钮优雅降级 |
| TXT-05 | 进度记忆 | 阅读到中段关闭再打开恢复到同一行（允许 1–2 行误差），LRU 最多 50 条；文件变化/越界进度丢弃；写入节流且关闭 flush |
| TXT-06 | 排版偏好 | 字号/行距/字体/主题/版心/换行即时生效并在重开/刷新后保留；全屏隐藏 chrome 且只有一个退出按钮；`Esc` 层级正确 |
| TXT-07 | 移动端可用性 | 320–430px 宽下，阅读工具栏不挤压正文；点击查找展开全宽查找条，输入框可完整显示（不再出现 `查扌` 截断）；目录/设置不横向溢出 |
| TXT-08 | 查找安全 | `&`/`<`/`<img onerror>` 等文本按纯文本显示，不执行脚本；高亮与匹配数一致且有上限；中文/大小写匹配行为明确 |
| TXT-09 | 编码切换 | 切换编码重载 Meta/Range 并正确显示；不清空用户偏好；失败显示明确错误可重试 |
| PDF-01 | 顶栏层数 | PDF 打开时 `PdfPreviewPane` 不再输出独立 `.preview-toolbar`；移动端只存在弹窗顶栏 + 浏览器 PDF 栏；新标签页/下载入口可从弹窗溢出菜单到达 |
| PDF-02 | 高度 | 390×844 移动视口中 iframe 占满弹窗剩余高度，无外层留白/圆角边框阻挡；全屏无边框；
| PDF-03 | 兜底 | 不支持内联的浏览器/环境下可发现“新标签页打开”和“下载”；iframe 失败不白屏且有动作入口 |
| PDF-04 | 兼容 | 桌面/移动打开常见 PDF 不引入 console error；模式切换、Esc、全屏、下载仍可用；如启用 PDF.js，验证懒加载失败可回退 iframe |

### 7.3 图片/漫画阅读模式验收

| 编号 | 验收项 | 通过标准 |
| :--- | :--- | :--- |
| IMG-01 | 序列顺序 | 多图目录即使列表按大小/时间排序，阅读序列仍按自然文件名（1,2,10）排序；非图片文件不进入序列 |
| IMG-02 | 三种模式 | 单页/垂直/翻页可切换并保持当前页；模式偏好刷新后恢复；单页既有缩放/平移/旋转/双指/相邻切换回归通过 |
| IMG-03 | 垂直条漫 | 100+ 页目录滚动流畅；仅挂载视口附近图片（或 lazy/CSS 窗口符合预算）；占位高度与加载后锚点不跳动；页码/进度正确；宽度滑杆保持锚点 |
| IMG-04 | 预取/限流 | 仅预取邻近页面，不一次请求全部；缩略图失败回退原图并显示错误；切换到原图/单页可用；不绕过授权 URL |
| IMG-05 | 翻页/键盘 | 翻页模式左右按钮、点击区、←/→/空格、RTL 开关工作；垂直/翻页手势不互相触发；全屏 Esc 正确 |
| IMG-06 | 单行底栏 | 320px 宽下图片底栏单行、无 `flex-wrap` 折行、无横向滚动/裁切；`原图/缩略图` 按钮不出现文字折行；低频操作可从溢出菜单到达 |
| IMG-07 | 图标/合并 | `1:1/适应` 为单一状态切换按钮且 `aria-pressed` 正确；只存在一个旋转类图标按钮；不存在双 `↻` 语义 |
| IMG-08 | 全屏 | 全屏态内容四边贴边（无 padding/圆角/边框）；只有一个退出按钮（`data-testid="preview-exit-fullscreen"`）；Esc/按钮均可退出 |
| IMG-09 | 进度 | 关闭再打开恢复到上次页面与页内偏移；LRU 50；目录新增/删除后优先按文件 path 定位，失败回退索引 |
| IMG-10 | 翻译（启用时） | 默认不发送图片；首次明确同意后才请求；密钥不出现在浏览器/响应；返回译文按纯文本/安全定位渲染；失败/超时不阻塞阅读；关闭/取消停止请求；缓存键隔离 |

### 7.4 回归验证命令（实施后执行）

```powershell
# 静态门禁（非视图 <=400 行、API 所有权、存储所有权、容器高度等）
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/token-lint.cjs
node scripts/verify-ui-and-agent-contracts.mjs

# 前端相关行为测试（实施后按新文件清单增补）
node --experimental-vm-modules --test tests/frontend/mobile-file-preview.test.mjs tests/frontend/preview-optimization.test.mjs tests/frontend/flicker-guard.test.mjs tests/frontend/files-tabs.test.mjs

# 后端单测（按新增测试项目实际路径执行）
dotnet test tests/... --filter "FullyQualifiedName~Files|FullyQualifiedName~Reader"

# 真机/在线验收（P1 后扩展 acceptance-cases.json，使用 qa-smoke-* 临时目录并清理）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode AutoOnly
```

说明：本次调研不修改业务源码，因此以上命令为**实施后**验证计划；本次只完成了静态证据核对（未读取任何 env 文件）。

---

## 8. 风险、边界与待确认事项

1. **冷启动全量枚举仍不可避免（P1）**：分页缓存解决重复访问与传输/DOM，不解决第一次枚举 O(N)。若 `/data/lwt/rd/...` 实际为网络挂载且 `stat` 极慢，需进一步评估 SMB/远程挂载的专用目录读取器、服务端索引或异步快照（需测量后决定）。
2. **自然排序一致性**：.NET 与 JS `Intl.Collator` 在中文、Locale、数字前导零等细节可能有差异；分页模式下必须用跨端测试夹具锁定顺序，不能前端二次排序与后端分页混用。
3. **宿主/Docker/慢挂载**：容器内本地路径最快；`host`/SMB/Docker 停机 tar 降级可能成为瓶颈；先统一契约与回退，避免为单一路径优化破坏权限与隔离边界。
4. **TXT 行索引内存/编码边界**：UTF-16/GB18030 行 offset 计算与 BOM/非法字节修复需专门测试；超大文件（>64MB/超长无换行）必须明确降级，不做静默截断。
5. **折行可变高度**：TXT 与垂直漫画都依赖锚点补偿；需真机测 Safari/iOS 与 Android Chrome 的滚动锚定差异（`overflow-anchor` 与服务端/浏览器回弹）。
6. **PDF 能力差异**：原生 iframe 在 iOS/部分移动浏览器可能不内联或体验差；P0 只能改善 chrome，无法统一页码/目录；如产品要求跨端一致，需批准 P2 PDF.js 的资产体积、worker/CSP 与许可证评估。
7. **翻译阅读的合规/成本**：向外部模型发送用户图片属于外发数据，必须显式同意、可关闭、不默认启用、密钥不下发；模型返回坐标可靠性不一，需整页降级方案。`ai-gateway` 当前插件 ingress 不直接暴露数据面 `/v1` 给浏览器，后端代理方案需与平台配置/密钥管理方案对齐。
8. **图片长图/巨大图**：浏览器单边解码上限（常见 8192/16384px）及内存；需在目标设备实测，必要时增加分片或直接下载/单页策略。
9. **现有测试耦合**：多个测试用正则直接断言旧模板结构（如 PDF `preview-toolbar`、图片 `flex-wrap`、`FilePreviewModal <=320`），拆分/调整模板时需同步更新为行为断言，不能保留旧结构骗过门禁。
10. **功能范围确认**：图片“翻译阅读”在参考项目中无源码；本方案将其作为可选 P2，若本期要求必须交付，需要先确认可用的视觉模型别名、语言范围、隐私授权文案与后端凭据配置方式。

---

## 9. 证据索引（关键文件与行号）

- 列表前端：`src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js:32-36, 139-176, 191-196, 234-245, 340-360, 395-452, 602-610, 1364-1460, 1463-1474`
- 列表后端：`src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs:61-66`；`Adapters/ContainerFileSystemAdapter.cs:132-148, 737-766`；`Adapters/HostPiercingFileSystemAdapter.cs:85-99, 401-430`；`Adapters/DockerContainerFileSystemAdapter.cs:78-101, 111-148, 556-585`；`Shared/Routes/ApiResponses.cs:12, 72-73`
- 预览壳层：`components/FilePreviewModal.js:24-25, 50-57, 74, 202-245, 246-302`
- 文本预览：`components/preview/TextPreviewPane.js:9-10, 75-90, 112-121, 155-199`；`components/preview/previewContent.js:8, 44, 79-138, 152-166`
- PDF：`components/preview/PdfPreviewPane.js:24-35`；`components/preview/MediaPreviewPane.js:34-52`
- 图片：`components/preview/ImagePreviewPane.js:50-84, 94-195, 334-368`
- 缩略图：`Features/Files/Services/FilePreviewExtraService.cs:29-78`
- 读取块：`Adapters/ContainerFileSystemAdapter.cs:27-32, 185-360`
- 前端存储/API：`wwwroot/app/api/client.js:7-35`；`wwwroot/app/config.js:135-160`
- 门禁：`wwwroot/frontend-gate.cjs:778-789`；`tests/frontend/preview-optimization.test.mjs:74-108`；`tests/frontend/mobile-file-preview.test.mjs:648-780`
- ReferenceRAG：`Infrastructure/ReferenceRAG.Infrastructure/Features/FileSystem/TocExtractionStrategy.cs:49-95`；`.../FileReaderService.cs:180-360`；`Business/ReferenceRAG.Business/wwwroot/app/services/reader/{LayoutPreference.js,ReaderWindowStrategy.js,PrefetchPolicy.js,ContinuationPolicy.js,VirtualListAdapter.js,TextLayoutStrategy.js}`；`.../views/Reader.js:622-660, 1109-1130, 1440-1902, 3631-3650`
- Cartoon：`D:/D/WorkArchives/Rust/_Project/Cartoon/src/reader.rs:63-180, 321-385, 570-810`；`src/utils.rs:54-105, 241-265`；`src/bookshelf.rs:142-230, 245-320`；`D:/D/WorkArchives/Rust/_Project/TauriCartoon/src/views/Pages/Reader.vue:28-260, 275-450`
- AI 网关：`plugins/ai-gateway/plugin.json`；`plugins/ai-gateway/internal/proxy/proxy_test.go:79`；`docs/feature-guides/ai-gateway-and-ui-assistant.md`
