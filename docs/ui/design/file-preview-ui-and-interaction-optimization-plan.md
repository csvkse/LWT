# 文件预览弹窗 UI / 内容 / 交互优化方案与选型调研

- 日期：2026-12-18
- 范围：主系统文件预览弹窗（`FilesView` 入口、`FilePreviewModal` 及其 `preview/*` 子面板、前端设计系统、相关文件 API 契约）
- 性质：只读调研 + 方案设计；除本文档外未修改任何业务源码、测试或插件
- 约束：纯原生 ESM + Vue 3 + Tailwind Play CDN 零构建；内网/离线可用；不新增 npm/构建流程；遵循 `docs/ui/standards/frontend-ui-and-interaction-handbook.md` 与 `frontend-gate.cjs` 全部门禁
- 证据口径：本文所有行号基于 2026-12-18 当前工作区；标注「事实」为代码/文档直接证据，「推断」为级联/行为推导，「待验证」为需浏览器或真机确认项

> **实施状态摘要（2026-12-18 更新）**
>
> - **P0 已落地**：`design-system/components.css` 新增 `.preview-toolbar` / `.preview-icon-btn` / `.preview-select` 契约，桌面/移动统一 36px 控件高度，移除手写 `h-8 leading-none`，`index.html` 缓存版本同步递增。
> - **P1 已落地**：拆分为 `preview/previewTypes.js`、`previewContent.js`、`PreviewToolbar.js`、`PreviewStatus.js`、`TextPreviewPane.js`、`EpubPreviewPane.js`、`ArchivePreviewPane.js`、`CsvPreviewPane.js`、`ImagePreviewPane.js`、`AudioPreviewPane.js`、`PdfPreviewPane.js`、`MarkdownPreviewPane.js`、`utils/markdown.js`，补齐模式能力过滤、安全 Markdown、实体安全高亮、JSON 折叠、CSV 搜索/分隔符、焦点陷阱/Esc 层级、移动端溢出菜单。
> - **P2 已落地**：P2-3 后端 `GET /api/Files/ArchiveEntry` 压缩包单条目只读提取预览（512KB 上限/20MB 下载、路径穿越与绝对路径拒绝、AOT JSON 注册）与 `ArchivePreviewPane` 预览/下载；P2-4 视频/媒体降级面板「前往转码」跳转 `#/transcode` 并预填路径；P2-5 全类型相邻导航 (`PreviewFileNav`) 与文件信息面板 (`PreviewInfoDrawer`, 快捷键 `I`)；新增 `tests/frontend/preview-optimization.test.mjs`。
> - **P2 暂缓项**：P2-1（HLS/FLV `hls.js`/`mpegts.js`）、P2-2（PDF.js）、P2-7（`markdown-it`/`DOMPurify`/`papaparse` 等第三方库）因需外网下载大体积 vendor 资源，按纯原生 ESM 零构建与离线约束暂缓引入。

---

## 1. 结论摘要

1. **截图中的高度不统一根因明确（事实 + 级联推断）**：顶部工具栏把原生 `<select>` 设为 `.input`（桌面 `36px` / 移动基于 `.hit-target` 推断为 `44px`），同时把右侧按钮设为 `.btn.btn-xs`（桌面 `28px` / 移动 `.btn.hit-target` 为 `32px`），且该头部没有命中 `.mobile-toolbar` 的等高规则，导致同一行控件高度差为桌面 `8px`、移动 `12px`；关闭按钮还是 `32×28` 的非正方形。
2. **同类不一致不是单点，而是弹窗内普遍存在**：文本工具栏、EPUB、压缩包、CSV、图片、PDF 各自手写 `h-8 leading-none`、`btn-xs`、`w-28/w-36` 等覆盖，形成 `28/32/36/44px` 四种高度和两种圆角/字号并存。
3. **代码结构已贴近门禁上限**：`FilePreviewModal.js` `398` 行、`ExtraFormatPreview.js` `396` 行、`videoPlayerController.js` `398` 行，非视图文件 `FE-FILE-SIZE-LIMIT` 上限 `400` 行（`frontend-gate.cjs:778-789`）。任何 P0/P1 改造必须先把逻辑或模板拆出，不能直接堆叠。
4. **现有基础设施复用率高，无需引入重型第三方库**：可复用本地 Monaco、`CodeEditor.js`、`AssistantMarkdown.js`、视频播放器全套模块与 `video-player.css`、设计令牌与 `components.css` 控件契约、`api/client.js` 的 `http/buildAuthorizedUrl/readUiStorage/writeUiStorage/httpDownload`、后端分块读取/缩略图/EPUB/压缩包 API。
5. **推荐路线**：
   - **P0（0.5–1 人日）**：建立统一的预览工具栏控件契约（新增 `.preview-toolbar` 规则），把弹窗内所有工具栏按钮/下拉/输入/图标按钮统一为同档高度、圆角、字号、间距与最小宽度；修复截图问题与所有子面板的 `h-8` 手写覆盖。
   - **P1（2–4 人日）**：按责任拆分 `FilePreviewModal` / `ExtraFormatPreview` / `MediaPreviewPane`，复用安全 Markdown 渲染器与 Monaco，补全模式过滤、加载/错误/空态、键盘与焦点可访问性、移动端单行工具栏 + 溢出菜单、各格式内容增强。
   - **P2（3–6 人日，可选）**：仅在有明确需求时再评估 HLS/FLV 动态库、PDF.js、后端压缩包条目预览/转码联动等；不默认引入大体积依赖。

---

## 2. 调研范围与现状基线

### 2.1 核实过的文件（事实）

| 类别 | 文件 | 当前行数 |
| :--- | :--- | ---: |
| 入口 | `src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js` | 1519（视图上限 2000） |
| 弹窗 | `src/LinuxWebTool.WebHost/wwwroot/app/components/FilePreviewModal.js` | 398 |
| 媒体 | `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/MediaPreviewPane.js` | 319 |
| 扩展格式 | `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/ExtraFormatPreview.js` | 396 |
| 视频 | `preview/VideoPlayerPane.js` 99、`videoPlayerController.js` 398、`videoPlayerCore.js` 332、`videoPlayerGestures.js` 210、`videoPlayerWindow.js` 193、`videoPlayerAutoHide.js` 117 | — |
| 编辑器 | `components/CodeEditor.js` 133、`utils/monacoLoader.js`、`utils/monacoLanguages.js`、`utils/monacoTheme.js` | — |
| Markdown | `assistant/AssistantMarkdown.js` | 183 |
| 设计系统 | `design-system/tokens.primitive.css` 175、`tokens.semantic.css` 177、`foundations.css` 120、`components.css` 1009、`shell.css` 381、`video-player.css` 465 | — |
| 入口样式 | `wwwroot/app/index.html:12-17`（6 个 `design-system/*.css`，版本串 `?v=20261218h`） | — |
| 门禁 | `wwwroot/frontend-gate.cjs` 1282、`scripts/token-lint.cjs` 290、`scripts/verify-ui-and-agent-contracts.mjs` | — |
| 后端契约 | `Features/Files/Routes/FilesController.cs`、`Adapters/ContainerFileSystemAdapter.cs`、`Services/FilePreviewExtraService.cs`、`wwwroot/app/config.js:138-152` | — |
| 现有测试 | `tests/frontend/mobile-file-preview.test.mjs`（6 项）、`tests/frontend/video-player.test.mjs`（13 项） | — |
| 规范/决策 | `docs/ui/standards/frontend-ui-and-interaction-handbook.md`、`docs/dev/media-preview-video-player-selection.md` | — |

### 2.2 基线验证（本次实际运行，只读）

```text
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs   → 通过（203 个文件）
node scripts/token-lint.cjs                              → 117 项通过，0 失败
node --experimental-vm-modules --test tests/frontend/mobile-file-preview.test.mjs tests/frontend/video-player.test.mjs
                                                          → 19 项全部通过
```

说明：以上仅证明现有静态门禁与单元测试基线为绿，不覆盖真实浏览器中的控件高度、焦点管理、滚动与触摸行为。

---

## 3. 现状与核心问题诊断

### 3.1 截图根因：顶部工具栏控件高宽不统一

**涉及代码**：`FilePreviewModal.js:328-353`。

- 顶部工具栏容器：`<div class="w-full shrink-0 sticky top-0 z-sticky flex flex-wrap items-center gap-2 px-3 sm:px-4 py-2.5 ... touch-none" data-testid="preview-topbar" ...>`（`:328`）。它**没有** `mobile-toolbar` / `toolbar-row` 类。
- 打开方式下拉：`<select v-model="mode" ... class="input hit-target w-28 sm:w-36 shrink-0" aria-label="打开方式">`（`:340`）。
- 右侧按钮组（`:339-352`）：
  - 保存：`btn btn-primary btn-xs hit-target`（`:346`）
  - 全屏预览：`btn btn-xs hit-target`（`:347-349`）
  - 下载：`btn btn-xs hit-target`（`:350`）
  - 关闭：`btn btn-xs hit-target` + `AppIcon name="close" :size="16"`（`:351`）

**CSS 级联证据（事实）**：

| 选择器/规则 | 位置 | 值 |
| :--- | :--- | :--- |
| `.btn` | `components.css:24-45` | `height: var(--control-md)` = `36px`；`border-radius: var(--radius-md)`；`font-size: 13px`；`padding: 0 12px` |
| `.btn-xs` | `components.css:122-127` | `height: var(--control-sm)` = `28px`；`border-radius: var(--radius-sm)`；`font-size: 12px`；`padding: 0 8px`（同特异性、源序在 `.btn` 之后，桌面生效） |
| `.input / .select` | `components.css:147-163` | `height: 36px`；`border-radius: var(--radius-sm)`；`font-size: 13px`；`padding: 0 12px` |
| `.hit-target` 桌面 | `components.css:527-532` | `min-width/height: var(--hit-min-desktop)` = `24px` |
| `.hit-target` 移动 | `components.css:521-526` | `min-height/min-width: 44px` |
| 移动 `.btn` | `components.css:538-544` | `height: 36px` |
| 移动 `.btn-xs` | `components.css:545-550` | `height: 32px` |
| 移动 `.input/.select` | `components.css:551-558` | `height: 36px`（未声明 `min-height`） |
| 移动 `.btn.hit-target` | `components.css:623-635` | `height/min-height: 32px`（特异性 `(0,2,0)`，覆盖 `.hit-target` 的 `44px`） |
| `.mobile-toolbar` / `.toolbar-row` 等高保护 | `components.css:473-512, 577-613` | 仅作用于这两类容器后代；本弹窗顶部未使用 |

**推导结果（推断，需浏览器 computed style 复核）**：

| 断点 | 下拉框 `<select class="input hit-target">` | 按钮 `.btn.btn-xs.hit-target` | 关闭按钮 |
| :--- | :--- | :--- | :--- |
| 桌面 `>=768px` | `36px` 高，宽 `w-36 = 144px` | `28px` 高，`28px` 圆角档 `6px`，字号 `12px` | 估算 `32×28px`（16 图标 + 左右 8 内边距），非正方形 |
| 移动 `<=767px` | `.input` 设 `height:36px`，但 `.hit-target` 设 `min-height:44px` 且无更特异覆盖，**实际高度 = 44px** | `.btn.hit-target` 显式 `height/min-height:32px`，另有 `::after` 外扩 `6px` 热区 | 宽约 `30–32px`，高 `32px` |

结论：截图中“下拉框明显高于右侧按钮”与上述级联完全一致；移动端差异更严重（推断 `44px` vs `32px`，差 `12px`）。桌面端同时存在圆角（`6px` vs `6px`，但 36px 输入框用 `--radius-sm` 偏小）、字号（`13px` vs `12px`）、内边距（`12px` vs `8px`）不统一。

**宽度问题（事实 + 推断）**：

- 下拉框使用固定 `w-28 sm:w-36`（`:340`），`自动 (十六进制)`、`压缩包清单`、`Markdown` 等最长选项在窄屏可能被截断；原生 `<select>` 箭头与内边距完全交给浏览器，跨浏览器宽度/字形不一致（待验证）。
- 文本按钮宽度随文案变化，没有统一最小宽度/内边距；图标按钮（关闭）只有内容宽度，没有 `36×36` 方形契约。
- 模式下拉总是展示全部 10 个选项（`:341-344`），对当前文件类型不适用的选项（如对 `.txt` 显示“媒体预览/EPUB 阅读/压缩包清单”）仍可选择，选择后会进入无意义或报错分支（`:134-150`、`ExtraFormatPreview.js:276-279`）。

### 3.2 弹窗内所有工具栏与控件逐项审计

| 面板/位置 | 代码位置 | 当前控件类 | 桌面高度（推断/事实） | 移动高度（推断/事实） | 问题 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 顶部工具栏 | `FilePreviewModal.js:339-352` | `input hit-target w-28 sm:w-36`；按钮 `btn-xs hit-target` | `36` vs `28` | `44` vs `32` | 截图主问题；`flex-wrap` 两行；无单行折叠/溢出菜单 |
| 文本工具栏（编码/换行/字号/查找） | `FilePreviewModal.js:354-371` | 编码 `select.input.hit-target.w-32`；按钮 `btn-xs hit-target`；查找 `input.hit-target.w-full sm:w-40` | `36` vs `28` | `44` vs `32` | 同顶部高度分裂；`<span class="text-line-strong">|</span>`（`:361`）把边框色当文字色；`A-/A+` 文本按钮无图标；查找只对 `reader` 模式生效（`:366-369`），`text` 模式无查找 |
| 二进制提示条 | `FilePreviewModal.js:372-374` | 纯文本 | — | — | 无“下载/切换模式”快捷按钮，提示文案提到但无可点操作 |
| 错误条 | `FilePreviewModal.js:375` | 纯文本 | — | — | 无“重试”按钮；错误和内容区混排，无 `role="alert"` |
| 加载态 | `FilePreviewModal.js:388` | 文末 `加载中…` | — | — | 不是覆盖层/骨架，切换模式或分块加载时内容区短暂空白；未设置 `aria-busy` |
| 截断恢复栏 | `FilePreviewModal.js:390-394` | `btn-xs hit-target` | `28` | `32` | 与顶部/文本工具栏不一致；CSV/JSON 等模式下“加载更多”不能突破 CSV 500 行解析上限（`ExtraFormatPreview.js:270`） |
| EPUB 顶部 | `ExtraFormatPreview.js:293-298` | `btn-xs hit-target h-8 leading-none` | `32`（Tailwind `h-8` 后注入覆盖） | `32`（`.btn.hit-target` 特异性更高） | 与顶部按钮 28 不一致；A-/A+ 文本按钮；目录图标按钮无固定宽 |
| EPUB 底部章节栏 | `ExtraFormatPreview.js:305-309` | `btn-xs hit-target h-8 leading-none` | `32` | `32` | 同上；中间目录按钮宽度随章节数文字变化 |
| EPUB 目录项 | `ExtraFormatPreview.js:319` | `btn-xs justify-start text-left` | `28` | `32` | 同屏出现 `28/32` 两种高度 |
| 压缩包工具栏 | `ExtraFormatPreview.js:329-333` | `badge`、`input w-full sm:w-48 h-8 leading-none` | `32` | `32`（Tailwind 覆盖） | 输入框 32px，若与顶部 36/44 并列不一致；手动 `h-8` 违反「工具栏控件禁止手写 `!h-*`/`min-h-*` 覆写」精神（手册 §3.2）；服务端返回的 `truncated` 未在 UI 展示（`ExtraFormatPreview.js:245-253` 未读取该字段，`FilePreviewExtraService.cs:20,664-668` 有 1000 条上限截断） |
| CSV 工具栏 | `ExtraFormatPreview.js:364-368` | 仅 badge/文本 | — | — | 无搜索、无分隔符切换、无列冻结；500 行后仅提示“仅显示前 500 行” |
| PDF 分支 | `MediaPreviewPane.js:260-266` | `btn-xs h-8 leading-none shrink-0`（**无** `hit-target`） | `32` | `32`（无 44px 热区扩展） | 按钮与顶部 28 不一致；移动端无伪元素热区；只有一行说明文字，没有页码/缩放/旋转 |
| 图片舞台导航箭头 | `MediaPreviewPane.js:288-289` | `btn btn-xs hit-target`，文本 `‹` `›` | `28` | `32` | 使用字符而非 `AppIcon`；与下方工具栏 32 不一致；无障碍标签已有 |
| 图片底部工具栏 | `MediaPreviewPane.js:291-302` | 缩放徽章 `badge h-8 py-0 px-2`；按钮 `btn-xs h-8 leading-none hit-target` | 按钮 `32`、徽章 `32` | `32` | 与顶部 28 不一致；手动 `h-8`/`py-0`/`px-2`；7 个操作在窄屏 `flex-wrap` 堆成多行；`1:1`/`缩略图` 用 `btn-primary` 表示激活态但无 `aria-pressed` |
| 音频分支 | `MediaPreviewPane.js:309-315` | 原生 `<audio controls class="w-full max-w-xl">` | 浏览器原生 | 浏览器原生 | 原生控件外观/高度不可控，与设计令牌不一致；无倍速/时间/下载常驻入口；仅失败时出现下载按钮 |
| 视频播放器控制层 | `VideoPlayerPane.js:63-93`、`video-player.css:85-111` | `btn btn-xs hit-target`；更多菜单项 `lwt-vp-more-item` | 按钮 `28` | 按钮 `32` | 自成一套覆盖层样式，整体一致但比顶部按钮小一档；`lwt-vp-more-menu` 等使用专用 CSS 变量；播放中央按钮 `btn btn-primary p-3 rounded-full`（`:45`）与 `.btn` 固定 `height:36px` 存在高度/内边距冲突（推断，待视觉验证） |
| 视频小窗还原按钮 | `VideoPlayerPane.js:26` | `btn btn-xs hit-target` | `28` | `32` | 与小窗标题行高度依赖内容，未定义方形图标契约 |

补充观察：

- **空态/错误态未复用规范**：`MediaPreviewPane.js:316` 为纯文本“当前文件不是受支持的媒体类型”；`ExtraFormatPreview.js:303,321,358,369` 为纯文本空态；手册 §3.3 要求统一复用 `components/EmptyState.js`（图标 + 标题 + 说明 + 主操作）。
- **字号/图标**：`AppIcon` 已注册 `file/folder/download/close/maximize/minimize/rotateCw/rotateCcw/volume/play/eye/listOrdered/book/image/film/copy/external` 等可用图标（`utils/icons.js` 注册表）；现有预览仍大量使用 `A-/A+`、`‹/›` 字符；未发现 emoji 违规，但视觉体系不统一。
- **颜色令牌**：预览内容区使用 `bg-surface-0`/`bg-surface-1`/`text-fg-*`/`border-line-*`，未使用已定义的 `--sunken` 下沉面；`FilePreviewModal.js:361` 用 `text-line-strong` 作为分隔符文字色；Markdown 渲染硬编码 Tailwind 类（`:35-45`）而非设计系统语义类，且 `renderMarkdown` 与 `AssistantMarkdown.renderMarkdown` 重复。

### 3.3 内容与交互问题

| 维度 | 现状（事实/证据） | 影响 |
| :--- | :--- | :--- |
| 模式切换 | 下拉含全部选项（`FilePreviewModal.js:341-344`）；`autoResolvedMode` 由扩展名和二进制决定（`:115-123`） | 无关选项导致空白/报错；用户难以判断当前格式支持哪些视图 |
| 模式可用性提示 | `binary` 时自动 `hex`（`:115-116`），但用户切到 `text` 时提示条条件 `binary && effectiveMode !== 'text'`（`:372`）才隐藏；`binary` 文本模式仍可读/保存约束见 `codeReadOnly`（`:136`） | 二进制文本模式行为易混淆 |
| 文本/代码 | `code` 走 Monaco（`:380-383`），`text/reader` 为 `<pre>`（`:384,387`）；字号仅 12–22px 范围（`:263-264`），无行号、无自动换行持久化、无查找（`text` 模式）、无复制按钮；`readerHtml` 先转义再对转义串做正则高亮（`:144-150`），关键词如 `amp` 可能命中 `&amp;` 内部实体导致显示损坏（推断，待单测/浏览器验证） | 可读性与可检索性不足；高亮存在实体边界缺陷 |
| Markdown | 自研 `renderMarkdown`（`:32-49`）仅支持 `#` 标题、无序列表、引用、代码围栏、行内代码、粗体；不支持链接、图片、表格、有序列表、删除线、嵌套列表；无代码块复制 | 实际 Markdown 文件渲染严重残缺；与助手 Markdown 能力割裂 |
| JSON | `JSON.parse` 后 `JSON.stringify(...,2)` 纯文本 `<pre>`（`:140-142, 386`）；非法 JSON 原样输出无错误提示；无折叠/搜索/路径复制 | 大 JSON 难定位 |
| CSV | 仅解析当前 `loaded` 文本，最多展示 500 行（`ExtraFormatPreview.js:267-274`），无搜索/排序/分隔符手动选择/导出；`showTextToolbar` 对 CSV 为真（`FilePreviewModal.js:135`），编码切换会重新加载但 CSV 仍只读前 500 行 | 大表/复杂 CSV 体验受限 |
| 压缩包 | 仅列清单（`ExtraFormatPreview.js:237-265, 327-360`）；不支持点击条目预览/解压；服务端 `truncated` 字段未读取；移动端卡片已实现（`:347-357`）且桌面表格 `hidden md:table`（`:337`）符合宽表门禁 | 无法进一步查看包内文件；截断无提示 |
| EPUB | 仅章节 HTML + 目录 + 字号（`ExtraFormatPreview.js:291-325`）；目录进度写入 `lwt.epub.progress:`（`:123,160`）通过 `writeUiStorage` 合规；无分页/主题/书签/搜索；`rewriteEpubImages` 只重写 `<img>` 并剥离 `style`（`:125-141`），SVG/链接/脚注行为未覆盖 | 阅读功能基础可用但能力有限；服务端已清理脚本/事件属性（`FilesController.cs:196` 注释），前端仍需保持 XSS 纵深防御 |
| 图片 | 缩放/旋转/平移/双指/滚轮/相邻切换/缩略图→原图已有（`MediaPreviewPane.js:109-234`）；但“缩略图”按钮文案在未选中时显示“缩略图”（`:299`）易误解当前状态；`useOriginalImage` 为 false 时显示的是缩略图却无明确加载质量标识；图片尺寸只在 `sm` 以上显示（`:293`）；键盘仅有 `←/→/0`（`:228-234`），无 `+/-/R`；`preloadAdjacentImages` 用 `new Image()` 预加载（`:88-89`）符合不绕过 http 门禁（非 `fetch`） | 细节与键盘可发现性不足 |
| 音频 | 原生 `<audio controls>`（`MediaPreviewPane.js:310`），失败才有下载按钮（`:311-314`）；无进度记忆/倍速/时长元信息 | 与视频体验差距大，原生控件不可统一风格 |
| PDF | `<iframe :src="mediaUrl">`（`MediaPreviewPane.js:265`），依赖浏览器内联 PDF；移动端说明+新标签打开（`:260-266`）；无下载常驻按钮（顶部有下载） | 移动端/受限浏览器可能空白；无页内工具栏 |
| 相邻导航 | `FilesView` 传入 `:siblings="filteredEntries"`（`FilesView.js:1460`），`mediaSiblings` 仅保留同 `mediaKind` 的图片或视频（`FilePreviewModal.js:108-113`）；`select-entry` 只更新 `previewEntry`（`FilesView.js:627-629`） | 相邻切换只覆盖当前筛选结果内的图片/视频，不覆盖其他文件类型；列表筛选变化会影响导航范围 |
| 全屏 | 顶部“全屏预览 (F)”控制弹窗自身铺满（`:268, 327, 347-349`）；视频内部另有全屏（`VideoPlayerPane.js:91`）；`Esc` 先退出弹窗全屏再关闭（`FilePreviewModal.js:295-300`）；视频控制器通过 `stopImmediatePropagation` 接管 F/Esc（`videoPlayerController.js:27-31`，测试 `VIDEO-08`） | 两层全屏概念并存，缺少视觉提示区分“窗口全屏”与“媒体全屏” |
| 历史/关闭 | `pushPreviewHistory/releasePreviewHistory/popstate`（`:215-223, 248-257`）已实现返回键关闭；脏数据关闭确认（`:278-290`）；触摸下滑关闭阈值 80px（`:11, 225-247`） | 基础良好；但顶部 `touch-none`（`:328`）与内部滚动区域交互需真机验证是否误拦截 |
| 可访问性 | `role="dialog" aria-modal="true" aria-label="文件预览"`（`:326`）；无 `aria-labelledby` 指向文件名；**无焦点陷阱、无初始聚焦、关闭后不恢复触发元素焦点**；无 `aria-busy`；无 `aria-live` 错误/状态；图片按钮激活态无 `aria-pressed`；下拉无与当前文件类型联动；`title` 仅部分按钮有 | 键盘与读屏体验不达规范；长按/焦点可穿出弹窗 |
| 移动端 | 顶部 `flex-wrap` + 标题 `basis-full`（`:328,330`），控件组 `flex-wrap`（`:339`）；未采用手册 §3.2 的单行工具栏 + 折叠/溢出模式；安全区已有 `env(safe-area-inset-*)`（`:161-170`） | 320–375px 宽度下控件换行、拥挤；高度分裂最明显 |
| 缓存版本 | `index.html:12-17` 实际有 **6** 个 `design-system/*.css` 链接（含 `video-player.css`），手册 §2.2/§6 写的是“5 个链路”；任何 CSS 变更必须同步递增受影响链接的 `?v=`（手工/测试待核对） | 文档与实现存在 1 个链接的计数偏差；不改版本会命中 7 天强缓存 |

### 3.4 代码结构与门禁合规性

| 门禁/规则 | 位置 | 现状与风险 |
| :--- | :--- | :--- |
| `FE-FILE-SIZE-LIMIT` | `frontend-gate.cjs:778-789` | 非视图 >400 行报错。`FilePreviewModal.js` 398、`ExtraFormatPreview.js` 396、`videoPlayerController.js` 398 均几乎无余量；P1 新增功能必须先拆分 |
| `FE-NO-FETCH` | `frontend-gate.cjs:335-338` | 预览组件均通过 `http()` 调用，符合；后续不得直接 `fetch` |
| `FE-STORAGE` | `frontend-gate.cjs:343-347` | 仅 `api/client.js` 白名单可直接访问 Web Storage；`ExtraFormatPreview`/`MediaPreviewPane` 已使用 `readUiStorage/writeUiStorage`，符合；新增偏好/进度必须沿用 |
| `FE-API-OWNERSHIP` / `FE-API-SIGNATURE` | `frontend-gate.cjs:306-333` | API 路径只能出现在 `config.js`；新端点须先在 `config.js` 声明并通过签名门禁 |
| `FE-TOKEN-ONLY` | `frontend-gate.cjs:619-632` | 禁止裸 Hex 与 9/10/11px 字号；当前预览模板多用 `text-xs`，符合；新增 CSS 不得引入裸色值 |
| `FE-TOKEN-CONTRAST` | `frontend-gate.cjs:669-685` | 语义色文字禁止叠不透明度、底色 ≤20%；`bg-action/20` 出现在 `FilePreviewModal.js:149` 的 `<mark>` 高亮，恰好 20% 边界，改造时建议改用语义高亮变量或保持 ≤20% |
| `FE-CONTAINER-HEIGHT-LIMIT` | `frontend-gate.cjs:567-600` | 压缩包/CSV 列表在 `flex-1 min-h-0 overflow-auto list-viewport` 内（`ExtraFormatPreview.js:336,370`），符合；拆分后须保留 |
| `FE-MOBILE-NO-HSCROLL-TABLE` | `frontend-gate.cjs:1049-1088` | 压缩包/CSV 桌面表 `hidden md:table` + 移动 `md:hidden` 列表（`:337,347,371,382`），符合；纯 `w-full` 表未声明 `min-w-[>=24rem]` 但已有移动降级，维持 |
| `FE-MOBILE-TOOLBAR-COLLAPSE` | `frontend-gate.cjs:1011-1046` | 仅扫描 `views/`，弹窗组件不在强制范围内；按手册精神建议移动端仍做单行工具栏 + 溢出/折叠菜单 |
| `FE-OVERFLOW-CONFLICT` | `frontend-gate.cjs:432-440` | 避免同元素 `truncate` 与 `overflow-*` 混用；新增工具栏文字按钮需注意 |
| `FE-ICON-EMOJI` | `frontend-gate.cjs:764-775` | 当前未触发；新增图标统一 `AppIcon` |
| `FE-IMPORT-BOUNDARY` | `frontend-gate.cjs:351-370` | `components` 禁止 import `views`；新拆分模块只能放 `components/preview/`、`components/`、`utils/`、`assistant/`（共享工具建议移至 `utils/`） |
| `FE-POPOVER-TELEPORT` | `frontend-gate.cjs:832-836` | 若新增 `*Popover.js` 定位面板必须 `Teleport` 到 body；溢出菜单建议按此实现 |
| `token-lint.cjs` | `scripts/token-lint.cjs` | 校验语义令牌关系（对比度、表面阶梯、间距/圆角递增、下沉面、遮罩），不校验控件尺寸；新增/修改令牌需保持其通过 |
| 缓存版本铁律 | 手册 §2.2、§6；`index.html:12-17` | 修改任何 `design-system/*.css` 后必须递增对应 `<link>` 的 `?v=`；当前实际 6 个链接需一并维护 |

### 3.5 后端文件预览/流式/转码能力边界（仅契约核实）

| 端点 | 位置 | 关键契约（事实） |
| :--- | :--- | :--- |
| `GET /Files/Content` | `FilesController.cs:71-75` | 参数 `path, target=container, mode=auto, offset=0, maxBytes=262144, encoding=auto`；支持 `container` 与 `host` 适配器 |
| 分块读取 | `ContainerFileSystemAdapter.cs:27-32, 185-260, 354-359` | `MinReadBytes=4096`、`MaxReadBytes=2MB`；前端固定请求 `maxBytes=262144`（`FilePreviewModal.js:181`）；`mode=auto` 遇二进制或 `mode=hex` 走十六进制，单次 `MaxHexBytes=16384`；返回 `content/mode/isBinary/truncated/totalBytes/offset/nextOffset/encoding` |
| `POST /Files/Content` | `FilesController.cs:79-82` | 只支持整文件文本保存（`path, content, target`），无二进制编辑/保存 |
| `GET /Files/Download?inline=true` | `FilesController.cs:126-131`、`ContainerFileSystemAdapter.cs:663-694` | 按扩展名解析 inline MIME，开启 `enableRangeProcessing: true`（视频/音频可范围请求）；`Cache-Control`：视频类 `private, max-age=3600`，其他 `private, max-age=60, must-revalidate` |
| `GET /Files/Thumbnail` | `FilesController.cs:174-180`、`FilePreviewExtraService.cs:14-18, 25-80` | 仅 `container` 目标（`PrepareContainerFileAsync` 拒绝非 container，`FilesController.cs:134-170`）；宽度夹紧 `240..2560`，ffmpeg 生成并缓存；失败返回 null 后控制器降级为原文件 inline |
| `GET /Files/EpubMeta / EpubChapter / EpubAsset` | `FilesController.cs:187-220`、`FilePreviewExtraService.cs:192-300` | 仅 `container`；章节 HTML 服务端清理脚本与事件属性（控制器注释）；图片/样式资源重写由前端与后端协作 |
| `GET /Files/Archive` | `FilesController.cs:222-229`、`FilePreviewExtraService.cs:627-720` | 仅 `container`；最多返回 `1000` 条（`MaxArchiveEntries`），超出返回 `truncated` |
| 转码 | `Features/Transcode/Routes/TranscodeController.cs` | 独立异步转码任务系统（预设/队列/取消/重跑），**不属于文件预览实时流式接口**；预览目前未与转码联动 |
| 前端 URL 助手 | `api/client.js` | `buildAuthorizedUrl` 生成鉴权地址（`:35`）；`readUiStorage/writeUiStorage`（`:7-25`）满足 `FE-STORAGE`；`httpDownload`（`:297`）统一下载；`http`（`:160`）统一错误处理 |

**由契约推导的现有限制（推断）**：

- `host` 目标下：缩略图/EPUB/压缩包接口会返回 400；图片会先请求缩略图失败再回退原图（`MediaPreviewPane.js:215-219`），会产生一次失败请求与短暂加载态；EPUB/压缩包则会直接报错。PDF 使用 inline 下载地址（`MediaPreviewPane.js:48,265`）可工作；文本/CSV 通过 `/Files/Content` 可工作。
- 前端请求 `maxBytes=262144`，后端允许到 2MB；大文本/CSV/JSON 只读首 256KB 并靠“加载更多/跳至尾部”追加；CSV 500 行解析上限与截断追加不联动。
- 图片缩略图默认 `w=1920`（`MediaPreviewPane.js:55`）与后端默认一致；放大到 `>1.1` 才切原图（`:129-131`），可缓解大图流量但首次放大有一次重新加载。

---

## 4. 现有基础设施与第三方库复用评估

### 4.1 项目内可复用资产（优先复用，事实）

| 资产 | 位置 | 可复用能力 | 建议用法 |
| :--- | :--- | :--- | :--- |
| Design Tokens | `tokens.primitive.css:82-175`、`tokens.semantic.css:16-177` | 控件高度 `--control-sm/md/lg=28/36/44`、移动 `--mobile-control-h=36` / `-h-sm=32`、圆角/间距/字号/海拔/下沉面/遮罩 | 新增 `.preview-toolbar` 直接消费 `--control-md` 与 `--mobile-control-h`，统一 36px 视觉档；不引入裸值 |
| 基础组件样式 | `components.css:24-211, 473-649` | `.btn`、`.btn-xs`、`.input/.select`、`.badge`、`.hit-target`、`.mobile-toolbar`/`.toolbar-row` 等高契约 | 扩展 `.preview-toolbar`（桌面/移动均等高、方形图标按钮、可选 `select` 箭头）；修复 `.input.hit-target` 移动 `min-height:44` 被顶高的问题 |
| 焦点/滚动/海拔 | `foundations.css:48-120`、`components.css:9-21` | 全局 `:focus-visible` 焦点环、滚动条、`scrollbar-gutter: stable`、`prefers-reduced-motion`、滚动锁、`.z-*` | 弹窗继续使用 `data-scroll-lock`/`z-sheet`；新增控件保持可聚焦且不写自定义焦点样式 |
| 视频播放器 | `preview/VideoPlayerPane.js`、`videoPlayerController.js`、`videoPlayerCore.js`、`videoPlayerGestures.js`、`videoPlayerWindow.js`、`videoPlayerAutoHide.js`、`design-system/video-player.css` | 格式探测、自定义控制层、手势、进度记忆、小窗拖拽、横竖屏、PiP、全屏、诊断、快捷键 | 原样复用；只统一按钮档位/修复中央播放按钮尺寸冲突；不引入视频库（与 `docs/dev/media-preview-video-player-selection.md` 决策一致） |
| Monaco 编辑器 | `vendor/monaco/`、`utils/monacoLoader.js`、`utils/monacoLanguages.js`、`utils/monacoTheme.js`、`CodeEditor.js` | 语法高亮、只读编辑、Ctrl+S、语言注册、主题适配、失败降级 textarea | `code` 模式继续使用；`readOnly` 可扩展用于 `json` 模式或大文本高亮（按需懒加载，注意内存与首屏；纯只读 JSON 可保留 `<pre>` 以省资源） |
| 安全 Markdown 渲染器 | `assistant/AssistantMarkdown.js:1-183` | 原始 HTML 全转义、URL 协议白名单（`:12-20`）、标题/列表/表格/引用/代码块/行内格式、代码复制按钮、`copyToClipboard` | 抽取到 `utils/markdown.js`（或复用导出），`AssistantMarkdown` 保持兼容 re-export；文件预览复用同一渲染器，移除 `FilePreviewModal.js:32-49` 的简化版 |
| 图标 | `components/AppIcon.js`、`utils/icons.js` | 统一 SVG 图标，已含 `download/close/maximize/minimize/rotateCw/rotateCcw/play/copy/external/listOrdered/book/image/film/eye` 等 | 替换 `‹/›`、`A-/A+`、关闭/全屏/下载按钮图标，统一 `size=14|16` |
| API/存储/下载 | `api/client.js`、`config.js:138-152` | `http`、`buildAuthorizedUrl`、`readUiStorage/writeUiStorage`、`httpDownload`；`API.files.*` 集中声明 | 新偏好键（字号/换行/模式偏好/最近模式）走 `readUiStorage/writeUiStorage`；不得引入 `localStorage` 直写 |
| 现有空态 | `components/EmptyState.js` | 图标 + 标题 + 说明 + 主操作 | 替换预览内纯文本空态/错误态 |
| 既有测试工具 | `tests/frontend/mobile-file-preview.test.mjs` 的 VM 合成模块、`tests/frontend/video-player.test.mjs` | 无浏览器下加载组件模板/逻辑的测试模式 | 新增纯函数与模板契约测试沿用该模式 |

### 4.2 可选第三方库评估（零构建 Vanilla ESM / 内网离线）

| 库 | 解决能力 | 许可/体积（公开资料参考，待引入前复核版本） | 与 LWT 约束匹配度 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| `markdown-it` + `DOMPurify` | 完整 CommonMark、表格、链接、代码高亮；HTML 消毒 | MIT；合计约 30–45 KB gzip（待实测） | 可 vendor 到 `wwwroot/app/vendor/`；但已有转义型渲染器可满足安全预览，引入需新增依赖审计与 XSS 回归 | **暂不引入**；P1 先复用/增强 `AssistantMarkdown.js`；若后续需要任务列表/脚注/公式再评估 |
| `highlight.js` / `Prism` | 轻量代码高亮 | BSD/MIT；按语言打包数 KB–数百 KB | Monaco 已随仓提供并用于 `code` 模式，重复引入增加体积与主题适配成本 | **不引入** |
| `pdfjs-dist` | 不依赖浏览器内联 PDF 的自定义 PDF 渲染、页码/缩放/文本层 | Apache-2.0；核心 + worker 约 1 MB+（待实测） | 需处理 worker 加载、字体/CMap 资源、CSP；移动端 iframe 限制场景有收益 | **P2 再评估**；P0/P1 保留 iframe + 新标签兜底 |
| `hls.js` / `mpegts.js` | MSE 播放 m3u8 / FLV | Apache-2.0；各约 40–50 KB gzip（参考） | 仅解决特定格式；需动态加载、错误恢复、许可证文件与体积预算 | **按需 P2**；遵循既有决策：当前原生探测 + 下载兜底，明确需要时动态 import vendor |
| `Plyr` / `Video.js` / `Shaka` | 现成视频皮肤/控制层/DASH | MIT / Apache-2.0；30–150 KB+ | 与现有自研控制层、手势、小窗、锁定、进度记忆高度重叠，样式隔离和二次改造成本高 | **不引入** |
| `papaparse` | 流式/健壮 CSV 解析（引号、换行、大文件） | MIT；约 7–10 KB gzip | 当前 `parseCsv` 已支持引号转义/换行（`ExtraFormatPreview.js:53-87`）；流式需改后端或增量追加 | **暂不引入**；P1 在现有解析器上补搜索/分隔符/行数提示；P2 若需要超大 CSV 再评估 |
| `jszip`/`fflate` | 前端解压展示包内文件 | MIT；约 10–30 KB | 与后端 `/Files/Archive` 职责重叠；大包解压放浏览器有内存/安全风险 | **不引入**；需要包内预览时优先后端新增只读提取接口 |
| `DOMPurify`（单用） | 前端 HTML 消毒（如 EPUB 章节） | Apache-2.0 / MPL-2.0；约 7 KB gzip | 服务端已清理 EPUB HTML，前端现有 `rewriteEpubImages` + `v-html`；可作为纵深防御 P2 评估 | **暂不引入**，P1 可先收紧 `<img>` 重写与禁用链接/iframe 策略 |
| `vue` 生态 UI 库 | 下拉/弹窗/焦点锁 | 体积大、与 Tailwind/设计令牌体系冲突 | 零构建 ESM 可用但会引入第二套设计系统 | **不引入** |

### 4.3 业界主流方案对比（公开产品形态概览，具体版本行为待实测）

| 产品/方案 | 预览入口与布局 | 工具栏/控件一致性 | 格式与内容能力 | 工程与安全特点 | 可借鉴点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **FileBrowser** | 列表双击/多选批量操作；右侧或弹窗预览；浅色简洁 | 工具栏按钮高度统一，图标+文字克制 | 文本/代码/图片/音视频/PDF/Office；内置编辑器与分享链接 | Go 单二进制，前端轻量 | 清晰的“文件信息 + 操作菜单”分层；预览与下载/分享操作集中 |
| **AList / OpenList** | 网盘式列表/网格，点击打开预览；移动端底部操作 | 控件紧凑统一，移动端 Bottom Sheet/全屏 | 依赖浏览器+MSE/PDF 能力；支持多存储、打包下载、文本/代码高亮 | 多驱动抽象，权限/签名链接 | 移动端全屏预览 + 底部操作栏；无能力格式统一降级为下载/外链 |
| **Nextcloud Files** | 文件应用内嵌 Viewer 遮罩/全屏；左右切换 | 统一设计系统（Nextcloud UI）按钮尺寸/圆角 | 图片（缩放/旋转/信息）、PDF、视频、文本/Markdown；插件式 Viewer | Viewer 插件协议化、按 MIME 注册 | Viewer 注册表/按能力声明可用视图；信息侧栏；键盘左右切换 |
| **VS Code / GitHub 文件预览** | 编辑器 Tab 或文件页内嵌；顶部文件路径 + 操作 | 编辑器工具条紧凑一致，图标按钮可辨 | 代码高亮/最小地图/查找；Markdown 渲染 + 代码复制；图片缩放；JSON 折叠（VS Code） | Web 端零构建不适用，但其交互范式成熟 | 只读代码保留语法高亮与查找；Markdown 代码块复制；JSON 折叠/搜索 |
| **macOS QuickLook** | 空格弹出居中浮层，保留上下文，Esc 关闭；多文件左右切换 | 原生系统统一工具栏；信息按钮/打开/分享 | 图片/PDF/音视频/文本/Office/压缩包，内容优先 | 系统级快速预览，少操作 | 内容最大化的轻量头部；元信息折叠；Esc 层级与焦点返回 |

**对比结论**：
- 业界共同点是「**按格式能力暴露有限视图 + 统一控件尺寸体系 + 内容区最大化 + 明确降级出口（下载/新标签）+ 键盘/焦点可预期**」，而不是在顶部堆叠所有模式。
- LWT 无需照搬某个产品的重型 Viewer 框架；应吸收「能力声明 + 统一工具栏 + 溢出菜单 + 信息层级 + 键盘/无障碍」四点，并保持纯 ESM/令牌体系。

---

## 5. 目标设计

### 5.1 设计原则

1. **控件只有两档**：弹窗 Chrome 工具栏统一 Tier A（`36px` 视觉高度），视频内部覆盖层控制条保留 Tier B 紧凑档（`32px`，新增令牌）；不再混用 `28/32/36/44`。
2. **内容优先**：顶部只保留标题/文件信息、打开方式、主操作；次要操作在桌面平铺、移动端收进溢出菜单；预览区最大化，不挤压内容。
3. **能力驱动而非全量枚举**：打开方式下拉仅展示当前文件类型可用视图，自动模式显示解析结果；不可用视图不出现。
4. **所有状态有反馈**：加载（骨架/进度）、错误（原因 + 重试）、空态（`EmptyState`）、截断/二进制/只读（状态条）、保存/复制（toast）。
5. **安全与门禁优先**：所有 HTML 渲染走转义/白名单；偏好与进度只走 `readUiStorage`；API 只走 `http`/`buildAuthorizedUrl`；文件行数始终低于门禁上限。

### 5.2 布局与信息层级

```text
┌─────────────────────────────────────────────────────────────┐
│ [标题 + 类型/大小/只读/截断徽章]   [打开方式▼] [保存][全屏][下载][关闭] │  ← 桌面：单行；移动：标题行 + 单行控件行
│ 文件路径（桌面显示，截断 + title 完整路径）                        │
├─────────────────────────────────────────────────────────────┤
│ 子面板工具栏（文本/EPUB/压缩包/CSV/图片）：单行，统一 Tier A        │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│                     预览内容区（flex-1 min-h-0）                │
│   代码/Monaco · 文本/Reader · Markdown · JSON · Hex · CSV     │
│   图片 · 视频 · 音频 · PDF · EPUB · 压缩包                     │
│                                                             │
├─────────────────────────────────────────────────────────────┤
│ 截断/分块栏（仅需要时）：已加载 x/y · [跳至尾部] [加载更多]        │
└─────────────────────────────────────────────────────────────┘
```

- 标题区：文件名（`truncate`，`title` 完整名）+ 类型徽章（来自 `autoModeLabel` / 扩展名）+ 大小 + `只读` + `已截断`；`h3` 加 `id` 供 `aria-labelledby`。
- 状态条：
  - 二进制提示：附「切换为十六进制」/「下载」操作；
  - 错误条：`role="alert"` + 「重试」按钮（重新执行上次 `loadContent`）；
  - 加载：内容区居中 spinner/骨架 + `aria-busy="true"`，避免旧内容与新加载态叠加（切换模式先 `clearLoaded` 已有）。
- 移动端头部：第一行文件信息 + 关闭方形按钮；第二行单行工具栏（打开方式 `flex:1 min-w-0` + 保存（仅代码模式，图标+短文字或 icon-only + aria-label）+ 溢出「更多」按钮），下载/全屏放入溢出菜单并在桌面保留文本按钮；`flex-wrap: nowrap`，溢出菜单 `Teleport to body`，含 `Esc` 关闭与焦点恢复。
- 面板尺寸：保持 `sm:max-w-5xl/6xl` 可配置；移动 `100dvh` 全屏；保留 `env(safe-area-inset-*)`。

### 5.3 控件尺寸 Token 规范

#### Tier A：弹窗 Chrome / 子面板工具栏（所有工具栏统一）

| 属性 | 桌面 `>=768px` | 移动 `<=767px` | 令牌/实现 |
| :--- | :--- | :--- | :--- |
| 视觉高度 | `36px` | `36px` | `var(--control-md)` / `var(--mobile-control-h)`（值恰为 36px） |
| 触控热区 | ≥24px（桌面） | ≥44px 视觉外扩 | 按钮用 `.hit-target::after` 外扩 `6px`（`components.css:636-640`）；下拉/输入高度保持 36px，不因 `.hit-target` 被顶到 44px |
| 图标方形按钮 | `36×36px` | `36×36px` | `.preview-toolbar .btn-icon` 或 `.btn.preview-icon-btn { width:36px; min-width:36px; padding:0; }` |
| 文本按钮 | 高 36，水平内边距 `12px`，最小宽 `36px` | 高 36，水平内边距 `10px`，最小宽 `36px` | `.preview-toolbar .btn` 覆盖 `.btn-xs` 的高度/字号 |
| 下拉/输入 | 高 36，水平内边距 `12px`，圆角 `8px` | 高 36，水平内边距 `10px`，圆角 `8px` | `.preview-toolbar .input/.select`；`height/min-height:36px` |
| 字号 | `13px` | `13px` | 与 `.btn`/`.input` 现有 13px 对齐；不出现 10/11px |
| 圆角 | `8px`（`--radius-md`） | `8px`（`--mobile-radius-control`） | 工具栏统一圆角，避免输入 6px/按钮 8px 混用 |
| 间距 | `8px`（`--space-2`） | `6px`（`--mobile-toolbar-gap`） | 工具栏容器 `gap` |
| 控件宽度策略 | 文本按钮自适应 + `min-width:36px`；下拉 `min-width: 9rem; max-width: 12rem` | 下拉 `flex:1 1 8rem; min-width:0; width:auto`；其他按钮 `shrink-0` | 去掉固定 `w-28 sm:w-36` 造成的截断；`select` 使用 `text-overflow: ellipsis`（原生支持有限，待浏览器验证） |

**CSS 契约建议（实现时放 `components.css` 的控件契约区，或新增 `design-system/preview.css` 并在 `index.html` 加链接与版本）**：

```css
/* 预览弹窗工具栏统一契约（消费令牌，不引入裸值） */
.preview-toolbar {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.preview-toolbar .btn,
.preview-toolbar .btn-xs {
  height: var(--control-md);
  min-height: var(--control-md);
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  font-size: 13px;
  line-height: 1;
  flex-shrink: 0;
  white-space: nowrap;
}
.preview-toolbar .input,
.preview-toolbar .select {
  height: var(--control-md);
  min-height: var(--control-md);
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  font-size: 13px;
}
.preview-toolbar .preview-icon-btn {
  width: var(--control-md);
  min-width: var(--control-md);
  padding: 0;
}
.preview-toolbar .preview-select {
  width: auto;
  min-width: 9rem;
  max-width: 12rem;
  flex-shrink: 0;
}
@media (max-width: 767px) {
  .preview-toolbar {
    gap: var(--mobile-toolbar-gap);
  }
  .preview-toolbar .btn,
  .preview-toolbar .btn-xs,
  .preview-toolbar .btn.hit-target,
  .preview-toolbar .btn-xs.hit-target {
    height: var(--mobile-control-h);
    min-height: var(--mobile-control-h);
    padding: 0 var(--mobile-control-px);
    border-radius: var(--mobile-radius-control);
    font-size: var(--mobile-control-font);
  }
  .preview-toolbar .input,
  .preview-toolbar .select,
  .preview-toolbar .input.hit-target {
    height: var(--mobile-control-h);
    min-height: var(--mobile-control-h);
    padding: 0 var(--mobile-control-px);
    border-radius: var(--mobile-radius-control);
    font-size: var(--mobile-control-font);
  }
  .preview-toolbar .preview-icon-btn {
    width: var(--mobile-control-h);
    min-width: var(--mobile-control-h);
    padding: 0;
  }
  .preview-toolbar .preview-select {
    flex: 1 1 8rem;
    width: auto;
    min-width: 0;
    max-width: none;
  }
}
```

说明：
- 该契约显式把 `.btn.hit-target`（移动 32px）与 `.input.hit-target`（移动 `min-height:44`）拉回统一 36px；按钮触控热区仍由 `.hit-target::after` 外扩到约 48×48（视觉 36 + 两侧 6px）。下拉/输入保持 36px 视觉，是否需要 44px 热区可通过包裹 label 或移动端行高留白补足（待真机确认；当前 `.mobile-toolbar` 也是 36px 视觉档）。
- 不要复用 `.mobile-toolbar` 到弹窗头部（其 `padding`/`display` 与滚动布局耦合），新增 `.preview-toolbar` 更可控；若评估可复用 `.toolbar-row`，需回归其 padding 对弹窗头部的影响。
- 禁止在模板继续手写 `h-8`、`leading-none`、`!h-*`、固定 `w-28/w-36`；统一由契约类控制。

#### Tier B：视频覆盖层控制条（媒体内紧凑档）

- 现状视频控件桌面 `28px`、移动 `32px`（`btn-xs` + 移动 `.btn.hit-target`），已与媒体覆盖层视觉协调；为避免一次改动引入过多回归，保留为独立档位：
  - 建议在 `tokens.primitive.css` 增加 `--control-compact: 32px`（桌面/移动统一 32px），视频控制条按钮（`VideoPlayerPane.js:71-91`）和未来音频自定义控制条使用 `--control-compact` 视觉高度；移动仍用 `.hit-target::after` 扩到 44px。
  - 中央播放按钮改为 `width/height: 48px/56px` token 化（如 `.lwt-vp-big-play`），不叠加 `p-3` 与 `.btn` 固定高度。
  - 该改动列 P1/P2（先确保现有 VIDEO-01..13 全绿）。

### 5.4 打开方式与模式能力矩阵

根据扩展名/二进制解析可用视图，不再显示无效选项：

| 文件类型 | 自动模式 | 可选视图（下拉） | 说明 |
| :--- | :--- | :--- | :--- |
| `.txt/.log` | 阅读 | 自动、阅读模式、纯文本 | 文本工具栏：编码、换行、字号、查找（统一支持） |
| `.md/.markdown` | Markdown | 自动、Markdown、阅读模式、纯文本、代码编辑器 | Markdown 支持安全渲染 + 代码复制；可切源码编辑（只读或可保存按权限） |
| `.json` | JSON | 自动、JSON、代码编辑器、纯文本 | 合法 JSON 格式化；可选折叠/搜索（P1） |
| 代码类（Monaco 支持扩展名） | 代码 | 自动、代码编辑器、纯文本、阅读模式 | 只读/可写由 `isReadOnly`、截断、二进制决定；保存按钮仅代码模式 |
| 二进制/未知 | 十六进制（或检测结果） | 自动、十六进制、纯文本、下载 | 二进制横幅带操作；十六进制单次 16KB 服务端上限说明 |
| 图片 | 媒体-图片 | 自动、媒体预览（图片）、十六进制、下载 | 图片工具栏：缩放百分比、尺寸、缩小/放大/旋转/1:1/适应/原图切换、上一张/下一张 |
| 视频 | 媒体-视频 | 自动、媒体预览（视频）、十六进制、下载 | 复用 VideoPlayerPane；全屏/小窗/倍速/手势/PiP |
| 音频 | 媒体-音频 | 自动、媒体预览（音频）、十六进制、下载 | P1 自定义音频控制条（播放/进度/时间/音量/倍速/下载），移动 36px 档 |
| PDF | 媒体-PDF | 自动、媒体预览（PDF）、下载 | 顶部/子工具栏提供「新标签页打开」「下载」；移动端降级说明折叠为单行状态条 |
| `.epub` | EPUB | 自动、EPUB 阅读、下载 | 仅 `container` 目标；目录/章节/字号/进度/上下章；错误态提供下载 |
| `.zip/.tar/.tgz/.tar.gz` | 压缩包 | 自动、压缩包清单、下载 | 仅 `container`；展示 `truncated` 提示；搜索/类型过滤；移动端卡片 |
| `.csv/.tsv` | 表格 | 自动、表格预览、纯文本、代码编辑器、下载 | 编码切换、搜索、分隔符、行列统计、500 行提示；截断栏联动说明 |
| 未识别文本扩展名 | 代码/文本 | 自动、纯文本、阅读、代码编辑器、十六进制、下载 | 避免出现无意义媒体/EPUB 选项 |

### 5.5 各格式内容与交互矩阵（目标）

| 格式 | 内容呈现 | 交互增强 | 状态/降级 |
| :--- | :--- | :--- | :--- |
| 纯文本/阅读 | 等宽字体、字号/换行、查找高亮 | 查找支持 `text` 与 `reader`；高亮在原文层面计算或安全分段避免破坏 HTML 实体；`Ctrl/Cmd+F` 聚焦查找框；复制全文/选区 | 截断提示 + 加载更多/跳尾；编码切换失败提示 |
| 代码 | Monaco 只读/可编辑，语言按路径识别 | 只读快捷键、查找（Monaco 内置）、复制、保存（有权限且未截断）、脏标记提示 | 截断/二进制/权限禁用保存；Monaco 失败降级 textarea（已有） |
| Markdown | 复用安全渲染器（标题/列表/表格/引用/链接/图片占位/代码块） | 代码块复制按钮（事件委托调用 `copyToClipboard`）、链接 `rel=noopener noreferrer`、目录可选 | 渲染失败/空文件提示；原始源码视图切换 |
| JSON | 格式化 + 行号；合法时提示有效 | 搜索、折叠节点（P1 可选，倾向用轻量自研而非新库）、复制路径（P2） | 解析失败展示原始文本 + 明确“JSON 语法无效” |
| CSV | 桌面表格 + 移动卡片，列头/行号 | 搜索过滤、分隔符自动/手动、列数/行数、复制单元格/行（P1） | 超过 500 行提示；加载更多与解析上限解耦（说明是预览上限） |
| 压缩包 | 桌面表格 + 移动卡片，路径/类型/大小/压缩后/时间 | 搜索、排序（P2）、点击文件请求后端提取预览（P2） | 1000 条截断提示；空包/错误态复用 EmptyState |
| EPUB | 章节正文 + 目录抽屉 + 返回顶部/章节进度 | 上/下一章、目录、字号、键盘左右、进度记忆（已有）、样式安全清理、图片失败占位 | 元数据/章节错误态 + 重试/下载；仅 container 提示 |
| 图片 | 适合窗口/1:1/缩放/旋转/平移/双指 | 工具栏统一 Tier A（图标+aria-label+tooltip）、键盘 `+/-/0/1/R/←→`、加载中骨架、原图/缩略图状态明确、尺寸/像素信息 | 缩略图失败自动回退原图（已有）；失败态提供下载原图；HEIC/TIFF 说明 |
| 视频 | 现有 VideoPlayerPane | 保持既有能力；修复中央播放按钮尺寸；统一诊断/快捷键面板样式 | 格式探测不支持/解码失败/下载兜底（已有） |
| 音频 | P1 自定义轻量控制条（或原生 `<audio>` 临时保留 + 统一外层容器） | 播放/暂停、进度拖动、时间、音量/静音、倍速、下载、进度记忆（复用 `videoPlayerCore` 的时间/存储辅助或新增音频核心纯函数） | 解码失败显示下载；移动 36px 档 |
| PDF | iframe 内联（保留） | 子工具栏「新标签页打开」「下载」；失败检测/说明折叠 | 仅 container 限制说明；P2 评估 PDF.js |
| Hex | 等宽十六进制，偏移提示 | 加载更多/跳尾保留；说明单次上限 | 二进制横幅可操作 |

### 5.6 快捷键体系

统一在 `FilePreviewModal` 层注册，子面板通过 props/事件声明自身支持；优先级从高到低：

1. 输入/编辑焦点：Monaco、Input、Textarea、Select、contentEditable 内不劫持字符键；`Esc` 在 Monaco 查找框/编辑器内先由子组件处理或冒泡到弹窗。
2. 视频全屏/菜单打开时：由 `videoPlayerController` 消费 `Esc`/`F`（现有 `VIDEO-08` 行为保持）。
3. 弹窗全屏状态：`Esc` 退出弹窗全屏；再次 `Esc` 关闭弹窗。
4. 溢出菜单/目录抽屉打开：`Esc` 先关闭浮层并恢复焦点。

| 场景 | 快捷键 | 行为 |
| :--- | :--- | :--- |
| 全局 | `Esc` | 按层级关闭菜单/目录 → 视频全屏 → 弹窗全屏 → 弹窗（有脏数据先确认） |
| 全局 | `F` | 弹窗全屏切换（视频全屏内由视频接管） |
| 全局 | `Ctrl/Cmd + S` | 保存（仅代码模式可保存；Monaco 内已有，保留） |
| 全局 | `?` | 打开快捷键说明浮层（仅非输入态） |
| 图片 | `←` / `→` | 上一张/下一张（同类型相邻文件） |
| 图片 | `+` / `-` | 放大/缩小 |
| 图片 | `0` | 适应窗口 / 1:1 切换（沿用现状） |
| 图片 | `1` / `R` | 1:1 / 旋转 90° |
| 阅读/文本 | `Ctrl/Cmd + F` | 聚焦文内查找框；`Enter` 下一个、`Shift+Enter` 上一个（P1）；`text` 模式同样可用 |
| EPUB | `←` / `→` | 上一章/下一章（已有，需避开输入与菜单） |
| 抽屉/弹出层 | `Tab` / `Shift+Tab` | 气泡层内循环焦点；关闭后回到触发按钮 |
| 弹窗 | `Tab` / `Shift+Tab` | 焦点陷阱在弹窗内（修复可访问性缺口） |

### 5.7 状态、反馈与可访问性

- **加载态**：每个面板内部提供 loading 覆盖层/骨架（`aria-busy="true"`），避免内容区突然空白；分块加载按钮显示 `加载中…` 且禁用。
- **错误态**：统一错误组件（`EmptyState` 或紧凑错误条）：图标 + 原因 + 「重试」+「下载」；`role="alert"`；错误不覆盖顶部路径信息。
- **空态**：空文件、无章节、空压缩包、无匹配搜索结果统一 `EmptyState` 紧凑模式。
- **Toast**：复制成功/失败、保存成功/失败沿用 `toast`；下载仍走 `FilesView.confirmAndDownload`（大文件二次确认保持）。
- **可访问性**：
  - `role="dialog" aria-modal="true" aria-labelledby="preview-title"`，标题 `h3` 带 id；
  - 打开时记录 `document.activeElement`，聚焦关闭按钮或标题容器（`tabindex="-1"`），关闭/卸载时恢复焦点；
  - 实现轻量焦点陷阱（监听 `keydown Tab`，收集可见可聚焦元素，首尾循环；不依赖第三方库）；
  - 切换/保存/错误状态使用 `aria-live="polite"` / `role="alert"`；
  - 切换按钮（1:1、原图、换行、锁定等）使用 `aria-pressed`；图标按钮全部有 `aria-label` + `title`；
  - 尊重 `prefers-reduced-motion`（全局已有 `foundations.css:74-80`），新动画使用令牌时长 `--dur-fast/base`。
- **滚动条与布局**：内容区继续 `flex-1 min-h-0 overflow-auto`；压缩包/CSV `list-viewport` 保留；移动端保持整弹窗单层滚动原则（手册 §3.4）：媒体/表格内部滚动只在必要舞台（图片/视频/PDF/表格）使用，避免外层+内层双滚动条；工具栏固定 `shrink-0`，内容区独立滚动。
- **主题**：暗/亮主题均由语义令牌驱动；Markdown 代码块/表格、Monaco 主题、视频控制层均适配两主题（`tokens.semantic.css` 已有两套值）；新增 CSS 不得写裸 Hex。

### 5.8 响应式与移动端

- `<=767px`：
  - 弹窗 `w-screen h-[100dvh] max-h-[100dvh] rounded-none`（已有）；
  - 头部两行：标题/信息 + 关闭；第二行 `.preview-toolbar` 单行（打开方式 `flex-1 min-w-0`、保存 icon-only 或短文案、更多按钮）；下载/全屏收进「更多」菜单（Teleport + 遮罩/Esc/焦点管理）；
  - 所有工具栏控件视觉 36px、按钮 `.hit-target::after` 扩 44px；不手写 `!h-*`/`!py-*`；
  - 图片底部 7 个操作 → 保留常用（缩小/放大/适应/原图切换）+ 更多（旋转/1:1/复制信息）或横向可滚动工具条（`overflow-x-auto` 内部不引起页面横向滚动）；表格/卡片按现有 `md:hidden` 方案保持；
  - 安全区：`env(safe-area-inset-*)` 保留（`FilePreviewModal.js:161-170`）；
  - 顶部下滑关闭手势保留，但避免 `touch-none` 影响子控件触摸滚动；验证范围建议限定标题/空白区（待真机验证）。
- `>=768px`：顶部单行 + 路径行；工具栏操作平铺；弹窗 `sm:max-w-5xl/6xl`、`sm:h-[88vh]`。
- 320px 极端宽度：不得横向滚动；下拉 `min-width:0`，文本 `truncate`；溢出菜单可用。

---

## 6. 模块拆分与架构设计（满足 `FE-FILE-SIZE-LIMIT`）

### 6.1 目标文件结构（P1 落地，所有非视图 ≤400 行）

| 文件（新增/改造） | 职责 | 预计行数 | 说明 |
| :--- | :--- | ---: | :--- |
| `components/FilePreviewModal.js` | 壳层：生命周期、模式/编码状态、内容加载、保存/脏检查、历史/手势/快捷键、组合子面板（模板精简） | ≤300 | 从 398 降低；加载逻辑抽 composable |
| `components/preview/previewContent.js`（或 `composables/usePreviewContent.js`） | 纯/响应式内容加载：分块、编码、offset、truncated、binary、保存、错误、重试、请求模式 | ≤220 | 可注入 `http` 便于单测；替代 `:171-213, 260-277` |
| `components/preview/previewTypes.js` | 纯函数：`mediaKindOf`、`extraFormatKindOf`、`availableModesFor`、`autoModeLabel`、`requestModeFor` | ≤180 | 便于测试模式能力矩阵；`mediaKindOf` 现有覆盖在 `FilePreviewModal.js:13-20` |
| `components/preview/PreviewToolbar.js` | 统一工具栏容器/溢出菜单组件（桌面平铺、移动折叠/更多、`aria-expanded`、Teleport、焦点恢复） | ≤180 | 注意不要以 `*Popover.js` 命名除非 Teleport；推荐直接 Teleport |
| `components/preview/PreviewStatus.js` | 二进制/错误/截断/空态统一展示（`EmptyState` 复用） | ≤120 | 统一 `role="alert"`/操作按钮 |
| `components/preview/TextPreviewPane.js` | reader/text/json/hex 纯展示 + 高亮查找（从 Modal 模板拆出） | ≤260 | 安全高亮、字号/换行、复制、JSON 格式化 |
| `components/preview/CodePreviewPane.js` | 包裹 `CodeEditor` + 降级 textarea + 保存按钮/快捷键（或保留在 Modal，视行数） | ≤120 | 复用 `components/CodeEditor.js` |
| `components/preview/MarkdownPreview.js` | 调用共享安全 Markdown 渲染 + 代码复制委托 | ≤120 | 替换 `FilePreviewModal.js:32-49` |
| `components/preview/MediaPreviewPane.js` | 媒体路由 + 公共获取 URL/错误兜底 | ≤180 | 从 319 降；拆出图片/PDF/音频 |
| `components/preview/ImagePreviewPane.js` | 图片缩放/平移/旋转/手势/工具栏/相邻导航 | ≤330 | 承接 `MediaPreviewPane.js:25-257,268-303` |
| `components/preview/AudioPreviewPane.js`（P1） | 音频自定义控制条/进度记忆/下载 | ≤220 | 纯函数放 `audioCore.js`（见下） |
| `components/preview/PdfPreviewPane.js` | iframe + 工具栏 + 新标签/下载降级 | ≤120 | 承接 `MediaPreviewPane.js:260-266` |
| `components/preview/ExtraFormatPreview.js` | 仅格式路由（epub/archive/csv 分发） | ≤80 | 从 396 大幅拆分 |
| `components/preview/EpubPreviewPane.js` | EPUB 元数据/章节/目录/字号/键盘/进度 | ≤260 | 承接 `ExtraFormatPreview.js:89-221,291-326` |
| `components/preview/ArchivePreviewPane.js` | 压缩包清单/搜索/截断提示/移动卡片 | ≤200 | 承接 `:223-265,327-361` |
| `components/preview/CsvPreviewPane.js` | CSV/TSV 表格/移动卡片/搜索/分隔符/500 行提示 | ≤240 | 承接 `:35-87,267-274,362-393`；纯解析抽 `preview/csvCore.js` ≤150 |
| `utils/markdown.js`（新增/抽取） | 共享安全 Markdown 渲染（来自 `assistant/AssistantMarkdown.js`），支持前缀/选项 | ≤220 | `AssistantMarkdown.js` 保留导出兼容，避免破坏 `tests/frontend/assistant-mvp.test.mjs` |
| `design-system/components.css` 或 `preview.css` | `.preview-toolbar` 契约、Tier B 令牌（如 `--control-compact`） | +~80 行 | 若新增 `preview.css`：`index.html` 加 `<link>` 并同步 `?v=`；改 `components.css` 则递增其 `?v=`（当前 `20261218h`），注意 6 个链接 |
| `components/preview/videoPlayerController.js` | 既有视频控制（398 行近上限）；仅必要小改，若新增逻辑须拆出纯函数 | 保持 ≤400 | 改动前先确认不越限 |
| `tests/frontend/preview-*.test.mjs`（新增） | 纯函数、模板契约、高亮/XSS、快捷键/焦点/工具栏类测试 | — | 见 §8.2 |

> 拆分原则：每个文件单一职责、模板与逻辑解耦、纯函数独立可测；拆分不改变对外 props/emits（`FilePreviewModal` 对 `FilesView` 的接口保持不变）。

### 6.2 数据流与状态边界

```text
FilesView(entry, siblings=filteredEntries, target, isReadOnly)
   │  @close / @select-entry / @saved / @download
   ▼
FilePreviewModal（show/entry/filePath 变化 → 重置/加载）
   ├─ previewTypes: mediaKind/extraKind/模式能力
   ├─ previewContent: loadContent/loadMore/loadTail/save/dirty/error/truncated
   ├─ PreviewToolbar + PreviewStatus
   └─ 子面板（props: filePath/fileName/target/loaded/...）
        ├─ TextPreviewPane / CodePreviewPane / MarkdownPreviewPane
        ├─ MediaPreviewPane → Image/Audio/Pdf/Video
        └─ ExtraFormatPreview → Epub/Archive/Csv
```

- 模式/编码/缩放/换行/字号偏好：局部 `ref` + `readUiStorage/writeUiStorage`（仅通过 `api/client.js`）；视频进度沿用现有键格式。
- `FilesView` 入口保持 `openEntry/closePreview/onSelectPreviewEntry/confirmAndDownload`（`FilesView.js:612-629, 1456-1465`）；如需全类型相邻导航，建议将 `siblings` 语义改为“当前目录非目录项”并在 `FilesView` 侧明确传入（需产品确认筛选范围，P2；P0 不动以控风险）。
- 历史记录：`pushPreviewHistory/releasePreviewHistory` 保持在 Modal；拆分后确保卸载清理不重复 `history.back()`（当前 `:313` unmount 调用 `releasePreviewHistory`）。
- 安全：所有 `v-html` 输入必须经转义/白名单；EPUB 章节继续服务端清理 + 前端 `rewriteEpubImages` 限制；Markdown 复用 `sanitizeUrl`；不在前端执行远程 HTML/脚本。

### 6.3 门禁与工程约束清单（实现时逐项检查）

- 行数：所有新增/修改非视图文件 ≤400 行；`FilesView` ≤2000；`videoPlayerController.js` 保持 ≤400。
- `fetch` 仅 `api/client.js`；API 路径仅 `config.js`；Web Storage 仅 `api/client.js` 白名单（使用 `readUiStorage/writeUiStorage`）。
- 所有图标 `AppIcon`；无裸 Hex；最小字号 12px；语义色不叠透明度、底色 ≤20%；不混用 `truncate` 与 `overflow-*`。
- 变更 `design-system/*.css` 必须递增 `index.html` 对应 `?v=`（注意实际 6 个链接）；CSS 注释内不得出现 `*/`。
- 新增移动端顶部工具栏保持单行 + 溢出/折叠语义（`aria-expanded`/`aria-controls`，Teleport）。
- 测试：保留 `MOBILE-FILE-PREVIEW-01..06` 与 `VIDEO-01..13` 全部通过；新增测试覆盖新模块。

---

## 7. P0 / P1 / P2 分级实施计划

> 工作量按 1 名熟悉项目的前端工程师估算，含自测与门禁，不含代码评审等待；收益/风险为相对判断。

### P0：统一控件尺寸与低风险一致性修复（建议优先交付）

**目标**：直接解决用户截图问题，统一弹窗内所有工具栏控件的高度/圆角/字号/间距/最小宽度，零新依赖、零 API 改动、低回滚风险。

**改动文件清单**：

1. `src/.../design-system/components.css`（或新增 `preview.css` + `index.html` 链接）：新增 `.preview-toolbar`、`.preview-icon-btn`、`.preview-select` 契约（桌面/移动均 36px，`select`/`input` 不再被 `.hit-target` 移动 44px 顶高）；如需 Tier B 可先加 `--control-compact` 到 `tokens.primitive.css`（可选）。
2. `wwwroot/app/index.html`：递增被修改/新增的 `design-system/*.css` 的 `?v=`（若新增 `preview.css` 加链接并更新 5/6 链接计数说明）。
3. `components/FilePreviewModal.js`：
   - 顶部控件组加 `.preview-toolbar`；下拉去掉 `w-28 sm:w-36` 改为 `preview-select`；保存/全屏/下载/关闭统一使用契约类（顶部改为 `.btn` 或直接由 `.preview-toolbar .btn-xs` 统一覆盖；关闭加 `preview-icon-btn`、保持 `aria-label`/标题）；
   - 文本工具栏、截断栏同样套 `.preview-toolbar`（截断栏可放独立动作组）；查找输入使用契约；
   - 仅做必要模板类替换，避免增加行数（当前 398 行，不得超 400；如超则先抽出小函数/模板片段，但 P0 目标保持行数 ≤398）。
4. `components/preview/ExtraFormatPreview.js`：EPUB 顶/底/目录、压缩包搜索、CSV 工具栏去掉手写 `h-8 leading-none`，统一 `.preview-toolbar`/`preview-icon-btn`/`preview-select`（当前 396 行，编辑器类替换尽量净增 0；如接近 400 先把模板拆出或把替换作为 P1 拆分前置）。
5. `components/preview/MediaPreviewPane.js`：PDF 按钮、图片底部工具栏/徽章、图片导航箭头统一 `.preview-toolbar` 与 Tier A 尺寸；去掉 `h-8`、`leading-none`、`py-0 px-2` 手写；图片导航 `‹/›` 改 `AppIcon`（或在 P0 仅统一类，P1 再换图标以减小视觉变更）。
6. 如改 `ExtraFormatPreview` 超 400 行风险高：P0 可只改 `components.css` + `FilePreviewModal` + `MediaPreviewPane`（均有余量或净增少），`ExtraFormatPreview` 的 `h-8` 统一延后到 P1 拆分时一起做；建议在实现前先做一次 `wc -l` 确认。

**收益**：截图问题彻底消除；所有面板控件视觉统一（36px Tier A），移动端 44px 误顶高修复；后续样式有单一契约可依。

**风险/权衡**：EPUB/压缩包/图片部分控件尺寸从 32 → 36 会使工具栏略高（约 4px），可接受且更易触控；需同步更新现有测试对 class/结构的断言（先检查 `mobile-file-preview.test.mjs` 对具体类名的断言，测试基线已绿）。

**估算**：0.5–1 人日。

### P1：结构拆分 + 界面/内容/交互全面优化（核心阶段）

**目标**：在 P0 统一视觉基础上，按规范补齐内容能力、状态反馈、响应式、可访问性与模块拆分，彻底移除 400 行门禁隐患。

**改动文件清单（分批次）**：

- **批次 1（拆分，不改行为）**：`FilePreviewModal.js`、`ExtraFormatPreview.js`、`MediaPreviewPane.js`，新增 `preview/previewTypes.js`、`preview/previewContent.js`、`preview/TextPreviewPane.js`、`preview/EpubPreviewPane.js`、`preview/ArchivePreviewPane.js`、`preview/CsvPreviewPane.js`、`preview/ImagePreviewPane.js`、`preview/PdfPreviewPane.js`、`preview/MarkdownPreview.js`；抽取 `utils/markdown.js` 并保持 `AssistantMarkdown.js` 兼容导出。
- **批次 2（工具栏组件与响应式）**：`PreviewToolbar.js`（移动溢出菜单 Teleport + Esc + 焦点恢复 + `aria-expanded/controls`）、`PreviewStatus.js`（EmptyState/错误重试/二进制/截断/`role=alert`/`aria-busy`）；`FilePreviewModal` 接入；图片/PDF/EPUB/压缩包/CSV 工具栏接入。
- **批次 3（内容与交互）**：
  - 模式能力过滤（`availableModesFor`，下拉只显示适用项）；
  - Markdown 切换共享安全渲染器 + 代码块复制；
  - 文本查找覆盖 `text` 模式、修复实体高亮；字号/换行偏好持久化（`readUiStorage/writeUiStorage`）；
  - JSON 合法提示/错误态；CSV 搜索/分隔符/行列统计/500 行提示；压缩包截断提示；
  - 图片工具栏图标 + 键盘 `+/-/1/R` + `aria-pressed`；PDF 子栏统一+移动说明折叠；
  - 可访问性：`aria-labelledby`、焦点陷阱、初始/返回焦点、菜单/抽屉焦点管理、`aria-live`；
  - 音频：P1 可先保留原生 `<audio>` 但统一外层布局/下载常驻入口；自定义控制条如排期允许再做（或放 P2）。
- **批次 4（测试与文档）**：新增 `tests/frontend/preview-core.test.mjs`、`preview-toolbar.test.mjs`、`preview-content.test.mjs`；更新现有测试；同步手册/文档（不在本任务修改范围，实施时按需更新）。

**收益**：功能完整度与规范性大幅提升；消除 3 个文件逼近 400 行的维护风险；可访问性/移动端体验达到手册要求；后续格式扩展只需新增面板+能力表。

**风险/权衡**：改动面较大，需分批提交并在每批后跑门禁与测试；拆分期间保持对外 props/events 与 API 调用不变，降低回归风险；视频控制器保持不动以保护 13 项视频测试。

**估算**：2–4 人日。

### P2：高级能力与可选依赖（按需决策）

**候选内容**：

1. **视频流扩展**：仅当明确需要浏览器内播放 HLS/FLV 时，动态 import vendor 版 `hls.js` / `mpegts.js`（Apache-2.0），补许可证/ThirdPartyNotices、体积预算（建议合计 ≤100 KB gzip）与错误恢复测试；当前结论维持 `docs/dev/media-preview-video-player-selection.md` 的原生探测+下载兜底。
2. **PDF.js**：当 iframe 在目标浏览器/移动端不可用成为阻塞时，再 vendor `pdfjs-dist`（处理 worker/字体/CSP/许可证），提供页码/缩放/文本层；否则保持轻量 iframe。
3. **压缩包条目预览/解压下载**：需要后端新增只读提取接口（需鉴权/路径安全/大小限制/临时文件清理），前端仅调用；不建议前端 `jszip` 全量解压。
4. **转码联动**：将“不支持格式”的下载兜底升级为「提交转码任务」（复用 `TranscodeController` 队列），需新增任务跳转与状态提示，属于功能扩展而非 UI 优化。
5. **全类型相邻导航 / 信息侧栏**：明确 `siblings` 语义与筛选范围，增加元信息（修改时间、权限、MIME、路径复制）；需产品确认是否忽略当前筛选。
6. **音频自定义控制条**：复用 `videoPlayerCore` 的时间/进度存储纯函数与设计令牌，补齐倍速/进度记忆。
7. **可选第三方库复核**：`markdown-it`+`DOMPurify`（仅当共享渲染器无法覆盖需求且完成安全审计）、`papaparse`（超大 CSV 流式）；引入前必须完成许可证、体积、离线、XSS/CSP 与回归评估。

**估算**：3–6 人日（按子项取舍，每项独立评估）。

---

## 8. 可测验收标准与回退方式

### 8.1 静态门禁（每次提交必跑，全部只读）

```powershell
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/verify-ui-and-agent-contracts.mjs
node scripts/token-lint.cjs
node --experimental-vm-modules --test tests/frontend/mobile-file-preview.test.mjs tests/frontend/video-player.test.mjs tests/frontend/overflow-and-clip-guard.test.mjs
```

验收要点：
- 所有命令退出码 0；`FE-FILE-SIZE-LIMIT` 无新增违规（目标文件拆分后各行数 ≤400，`FilesView` ≤2000）；
- 修改 CSS 时 `index.html` 对应 `design-system/*.css` 的 `?v=` 已递增（注意当前 6 个链接）；`token-lint` 117+ 项通过；
- 无裸 Hex/极小字号/emoji 图标/`fetch` 直调/Web Storage 直写/API 路径散落。

### 8.2 自动化单测（新增 `tests/frontend/preview-*.test.mjs`）

1. **控件契约/模板测试**：
   - 静态读取 `components.css` 断言 `.preview-toolbar` 存在且桌面/移动均声明 `height: var(--control-md)`/`var(--mobile-control-h)`、`.btn.hit-target` 与 `.input.hit-target` 被拉回统一高度；
   - 读取各预览模板断言工具栏容器含 `preview-toolbar`、无 `h-8 leading-none` 手写、图标按钮含 `preview-icon-btn`/`aria-label`（允许实现细节调整但需保持契约）。
2. **纯函数测试**：
   - `previewTypes`：扩展名→类型/自动模式/可用模式（覆盖 pdf/图片/视频/音频/txt/md/json/csv/epub/zip/tar.gz/未知/二进制）；
   - `previewContent`：分块 `loadContent/loadMore/loadTail`、offset/truncated/isBinary、保存成功/失败、`retry`、编码切换重置；
   - `csvCore`：引号转义、换行、CRLF、分隔符检测、TSV、空行、500 行截断；
   - Markdown/Reader：`<script>`、`javascript:`、`data:` URL 被阻断或转义；表格/链接/代码块渲染；`amp` 等关键词高亮不破坏 HTML 实体。
3. **交互行为测试（沿用 VM 合成模块模式）**：
   - `Esc` 层级（菜单 > 视频全屏 > 弹窗全屏 > 关闭）、`F`/`Ctrl+S`/`?`、输入态不劫持、视频 `VIDEO-08` 不回归；
   - 焦点：打开记录触发元素/初始焦点在弹窗内、Tab 循环不逃逸、关闭恢复焦点；
   - 移动溢出菜单：`aria-expanded` 状态、Esc 关闭、选择后关闭并恢复焦点；
   - 历史/脏数据关闭确认、相邻切换保留状态；
   - 现有 `MOBILE-FILE-PREVIEW-01..06` 与 `VIDEO-01..13` 全绿。

### 8.3 浏览器与移动端真机验收（Chrome DevTools MCP / 目标环境）

按 AGENTS.md §5/§5.1，优先在 Dev/ProdForDev 环境（不默认触碰生产 5270）执行并通过真实浏览器验证：

1. **控件高度/宽度实测**：
   - 打开预览弹窗，通过 `getBoundingClientRect()` 断言顶部所有控件（`<select>`、保存/全屏/下载按钮、关闭图标按钮）高度均为 `36px`（桌面/移动），关闭按钮宽高 `36×36`；同一行垂直居中对齐；
   - 子面板工具栏（文本、EPUB 顶/底、压缩包、CSV、图片、PDF）控件高度同为 36px，圆角/字号/间距一致；不存在 28/32/44 混用；
   - 视口 320/375/768/1280/1440px 下无横向滚动、无控件重叠/文字截断溢出（下拉长选项可用/溢出菜单可达）。
2. **格式与交互矩阵**：
   - 逐格式打开：txt/log/md/json/code/csv/zip/epub/图片/视频/音频/PDF/二进制，检查自动模式、模式下拉选项过滤、加载/完成/错误状态、截断加载更多/跳尾、保存与只读、下载按钮；
   - 图片缩放/旋转/拖动/双指/键盘；视频既有全屏/小窗/进度/手势/诊断；EPUB 目录/章节/字号/进度；CSV 搜索/移动卡片；压缩包移动卡片与截断提示；
   - `host` 目标下验证图片回退原图、EPUB/压缩包错误提示、PDF/文本/CSV 可用（如目标环境支持 host 目标）。
3. **键盘与可访问性**：
   - 纯键盘打开→焦点在弹窗内→Tab 循环→Esc 层级→关闭后焦点回到触发按钮；按钮 `aria-pressed`/图标 `aria-label` 可读；查找框 `Ctrl+F` 行为；无控制台 `pageerror`。
4. **响应式/视觉**：
   - 暗/亮主题、移动端安全区、`prefers-reduced-motion`、滚动条稳定、弹窗滚动锁（`data-scroll-lock`）、内容区不突破视口高度。
5. **记录与回退验证**：保存截图/控制台日志到验收产物目录（如 `artifacts/live-acceptance/...`，已被 `.gitignore` 忽略）；对 P0 前后各做一次高度测量对比。

### 8.4 回退方式

- P0/P1 均为纯前端静态资源改动，无数据库/API 变更，回退成本低：
  1. 代码回退：`git revert` 对应提交（或恢复指定前端文件），保留用户工作区其他修改；
  2. 仅前端热更回退：将上一稳定版本前端静态资源通过现有 `scripts/deploy-remote.ps1 -FrontendOnly`（Dev/Official/ProdForDev 按环境选择）覆盖，并确保 `index.html` 的 `?v=` 与回退后的 CSS 匹配，避免浏览器 7 天强缓存命中新版本 CSS；
  3. 若采用新 `preview.css`，回退时同步移除 `index.html` 的 `<link>`（或恢复旧 `index.html`）；若回退涉及新增 `--control-compact` 令牌，一并恢复 `tokens.primitive.css`；
  4. 失败特征：控件高度/布局异常优先回退 CSS 契约文件；面板逻辑回归优先回退拆分后的组件文件；视频相关回归优先恢复 `VideoPlayerPane/videoPlayerController` 与 `video-player.css`（本次方案默认不改视频控制逻辑，除 P1 小改外）。
- P2 若引入后端新接口：保持接口向后兼容（新增端点不删除旧端点），前端通过回退组件/开关停用新能力；引入第三方 vendor 文件时与功能开关一起可移除，并同步撤销 `ThirdPartyNotices`/许可证与 `index.html`/缓存版本变更。

---

## 9. 剩余风险与待验证项

1. **浏览器 computed style 待实测**：移动端 `<select class="input hit-target">` 实际是否 `44px`（由 `.hit-target` `min-height` 推断）、Tailwind Play CDN 注入的 `h-8` 与设计系统 `.btn-xs/.input` 的层叠优先级（当前推断 Tailwind 后注入胜出）需在真实浏览器确认后再定 P0 精确类替换。
2. **现有测试断言耦合**：`tests/frontend/mobile-file-preview.test.mjs` 可能断言了 `btn-xs`/`hit-target`/`h-8` 等具体类名或结构，P0/P1 修改模板后需更新测试并确保行为断言仍有效。
3. **`host` 目标预览能力不对称**：缩略图/EPUB/压缩包接口仅支持 `container`（`FilesController.cs:134-170`），图片回退原图、EPUB/压缩包报错是现状契约；若产品要求 host 全格式支持，需要后端扩展接口（对应 P2/后端任务），需单独评估权限与安全。
4. **大文件/大 CSV/大压缩包**：前端固定 `maxBytes=262144`、CSV 500 行解析上限、压缩包 1000 条服务端上限；P1 只能改善提示与交互，真正提升需后端分页/流式/提取接口。
5. **焦点陷阱与移动手势**：需真机验证顶部下滑关闭手势与 `touch-none` 是否阻断子控件触摸滚动；焦点陷阱在 Monaco/iframe/原生 select 中的循环行为需浏览器实测。
6. **文档计数偏差**：手册称 `design-system` 有 5 个 `<link>`，`index.html:12-17` 实际有 6 个（含 `video-player.css`）；实施时以实际文件为准，建议后续顺手校正文档（本次只读未改）。
7. **第三方库体积/许可证数据**：表 4.2 中体积为公开资料参考值，若进入 P2 引入流程，需以实际 vendor 版本重新测量 gzip 体积、核对许可证文件、CSP/worker 影响与 `ThirdPartyNotices`。
8. **质量基线**：本次未做浏览器截图复现与真机触摸验证；P0 完成后必须补充真实浏览器测量证据，不以静态测试替代。

---

## 10. 附录：本次调研的关键证据索引

- 顶部工具栏与弹窗模板：`FilePreviewModal.js:325-397`（控件 `:339-353`、文本工具栏 `:354-371`、内容分区 `:376-389`、截断栏 `:390-394`）
- 日志/历史/保存/关闭/快捷键：`FilePreviewModal.js:173-323`
- 媒体面板：`MediaPreviewPane.js:43-58`（URL/缩略图）、`:109-234`（图片交互/键盘）、`:258-318`（模板）
- 扩展格式：`ExtraFormatPreview.js:35-87`（CSV 解析）、`:125-221`（EPUB/键盘）、`:237-279`（压缩包/CSV 计算/监听）、`:289-395`（模板）
- 视频：`VideoPlayerPane.js:22-98`、`videoPlayerController.js:1-60`、`video-player.css:85-111`
- 控件样式：`components.css:24-59`（`.btn`）、`:122-127`（`.btn-xs`）、`:147-211`（`.input/.select`）、`:473-649`（工具栏/热区/移动端）
- 令牌：`tokens.primitive.css:121-175`、`tokens.semantic.css:20-177`
- 手册：`docs/ui/standards/frontend-ui-and-interaction-handbook.md:26-53`（令牌/缓存）、`:67-102`（工具栏/表格/弹窗/图标）、`:148-158`（踩坑）、`:162-178`（门禁）
- 门禁：`frontend-gate.cjs:306-370`、`:432-440`、`:567-600`、`:619-685`、`:764-789`、`:832-836`、`:1011-1101`；`scripts/token-lint.cjs:100-282`
- 预览入口：`FilesView.js:612-629, 1456-1465`；API 配置：`config.js:138-152`
- 后端契约：`FilesController.cs:61-82, 126-131, 134-229`；`ContainerFileSystemAdapter.cs:27-32, 185-260, 663-694`；`FilePreviewExtraService.cs:14-20, 25-80, 192-300, 627-720`；`TranscodeController.cs`
- 既有决策：`docs/dev/media-preview-video-player-selection.md:7-53`
