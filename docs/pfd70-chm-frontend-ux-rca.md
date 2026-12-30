# pfd70 CHM 预览面板移动端与桌面端布局、交互与抖动根因分析与根治方案

> **审查范围（只读）**：
> - `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/ChmPreviewPane.js` (L1–266)
> - `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/useChmPreviewFsm.js` (L1–197)
> - `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/EpubPreviewPane.js` (L1–230)
> - `src/LinuxWebTool.WebHost/wwwroot/app/components/FilePreviewModal.js` (L1–315)
> - 关联设计系统与门禁基线：`preview-suite.css`、`tokens.semantic.css`、`tokens.primitive.css`、`components.css`、`foundations.css`、`tailwind.config.js`、`frontend-gate.cjs`、`flicker-guard.test.mjs`、`navigation-and-mobile-ui-gates.test.mjs`、`ChmHtmlSanitizer.cs`、`ChmHhcParser.cs`。
>
> **门禁对照**：`FE-FLICKER-GUARD`、`FE-SCROLLBAR-STABILITY`、`FE-NAV-MOBILE-UI-GUARDS`、`FE-TOKEN-ONLY`、`FE-TOKEN-COLOR`、`FE-TOKEN-CONTRAST`、`FE-TOOLBAR-OVERFLOW-SAFETY`、`FE-FILE-SIZE-LIMIT`、`FE-ARIA-DIALOG`、`FE-MODAL-BACKDROP-DISMISS`、`FE-STORAGE`。

---

## 1. 现状根因清单（已验证事实 vs 推论）

### 1.1 已验证事实（代码级证据）

| 编号 | 类别 | 代码位置 | 缺陷事实与直接后果 | 关联门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **F1** | 移动端目录挤压 | `ChmPreviewPane.js:50, 226` | `showToc = ref(true)` 无视口判断，且 `<aside class="w-64 max-w-[42vw] flex-none ...">` 始终处于 Flex 文档流。在 375px 竖屏（iPhone SE3）下目录强制占 `157.5px`（42%），叠加舞台 `p-5`（`40px`），正文有效宽度仅剩 **`177.5px`**（每行约 11 个汉字）。对比 `EpubPreviewPane.js:50, 211-225` 采用默认收起 + `absolute inset-0` 遮罩抽屉。 | `FE-NAV-MOBILE-UI-GUARDS` |
| **F2** | 移动端顶栏控件超载 | `ChmPreviewPane.js:209-221` + `components.css:1195-1330` | `.preview-toolbar` 为 `flex-wrap: nowrap`，顶栏单行塞入 7 个控件 + 标题区：`[目录 36px] + [标题 flex-1] + [上一页 36px] + [下一页 36px] + [舞台：亮色 ~84px] + [A- 36px] + [15px ~32px] + [A+ 36px]` + 间距与内边距合计约 **`326px`**。375px 屏下标题区被压至 `<49px`，360px 以下直接横向溢出裁切。 | `FE-TOOLBAR-OVERFLOW-SAFETY` |
| **F3** | 未注册语义令牌类失效 | `ChmPreviewPane.js:223, 238` + `tailwind.config.js:35-44` | `bg-accent-primary/60` 与 `bg-accent-primary/15` 在 `tailwind.config.js` 中**未注册**（仅注册了 `accent.DEFAULT/soft` 与 `action.*`），导致软加载进度条与目录当前选中项高亮底色在运行时静默透明；若改为 `bg-action/60` 又会触发 `FE-TOKEN-CONTRAST`（底色透明度上限 20%）。 | `FE-TOKEN-ONLY` / `FE-TOKEN-COLOR` / `FE-TOKEN-CONTRAST` |
| **F4** | 软加载条文档流推挤抖动 | `ChmPreviewPane.js:223` | `<div v-if="isSoftTopicLoading" class="h-0.5 w-full ... flex-none">` 位于正常 Flex 文档流中，每次快速切页在 0–150ms 间插入/移除 `2px` 高度，导致下方目录与正文整块上下跳动 `2px`。 | `FE-FLICKER-GUARD` / `FE-DND-FLICKER-GUARD` |
| **F5** | 切页超时卸载正文闪白 | `ChmPreviewPane.js:249, 261` + `useChmPreviewFsm.js:132-146` | `useChmPreviewFsm` 在 `selectTopic` 期间其实保留了 `snapshot.topicHtml`，但模板写为 `v-if="isMetaLoading || isHardTopicLoading"`，超过 150ms 即**销毁 `<article>`** 换上骨架屏，返回后重新挂载并重置滚动，违背 `FLICKER-04`（对比 `EpubPreviewPane.js:200` 使用 `(metaLoading || chapterLoading) && !chapterHtml` 保留旧正文）。 | `FE-FLICKER-GUARD` (`FLICKER-04`) |
| **F6** | 多级目录无法折叠且文件夹死按钮 | `ChmPreviewPane.js:15-27, 233-243` + `ChmHhcParser.cs:88-93` | `flattenToc()` 将整棵树一次性铺平渲染，无折叠/展开状态；HHC 中常见仅有子节点的文件夹项（`topic: null`），因 `:disabled="!item.topic"` 成为不可点击的灰显死按钮；且 `:key="item.topic + ':' + idx"` 使用数组下标，筛选时产生 DOM 复用错乱；无输入防抖与大目录视口裁剪。 | 交互可用性 / 性能 |
| **F7** | 移动端内联 `scrollbar-gutter` 留白 | `ChmPreviewPane.js:230, 248` + `foundations.css:126-135` | `foundations.css` 在 `@media (max-width: 767px)` 专门取消 `scrollbar-gutter: stable` 防止窄屏右侧出现空白槽位，但 `ChmPreviewPane` 通过内联 `style="scrollbar-gutter: stable"` 强行覆盖了移动端响应式策略。 | `FE-SCROLLBAR-STABILITY` |
| **F8** | 盲目重写 `<img>` 撑爆内联图标 | `ChmPreviewPane.js:9, 72-74` | `CHM_IMG_STYLE = 'max-width:100%;height:auto;display:block;margin:0.75rem auto'` 覆盖页面中**全部 `<img>`**，导致古董 CHM 中的 16px 导航箭头（`prev.gif`/`next.gif`）、列表小图标、行内公式被强行换行居中并附带 24px 垂直间距，彻底破坏页面结构。 | 正文排版 |
| **F9** | 缺乏 CSS 隔离与基础排版恢复 | `ChmHtmlSanitizer.cs:23-24` + `foundations.css:35` + `ChmPreviewPane.js:248, 261` | ① 后端未剥离 `<style>` 与内联 `style`/`bgcolor`/`<font color>`，CHM 内嵌 `<style>` 直接通过 `v-html` 注入宿主 DOM，会**全局污染整个 LWT 应用样式**；② `foundations.css:35` 将 `h1-h6, p, blockquote, dl, dd` 的 `margin` 归零，CHM 正文无专属 `.lwt-chm-prose` 样式，段落粘连成墙；③ 暗色舞台下内联黑字/白底表格对比度崩溃；④ 古董定宽 `<table>` 与 `<pre>` 无横向滚动包裹，在手机端撑破正文版心。 | `FE-TOKEN-CONTRAST` / `FE-OVERFLOW-CLIP-GUARD` |
| **F10** | 壳层集成与快捷键细节缺失 | `FilePreviewModal.js:240, 251-274` + `ChmPreviewPane.js:178-185` | ① `FilePreviewModal` 的打开方式 `<select>`（移动/桌面两处）未包含 `hasMode('chm')` 选项，且 L240 截断徽标排除列表遗漏 `'chm'`；② `ChmPreviewPane` 未像 `EpubPreviewPane.js:150-169` 那样拦截 `Escape`（`stopImmediatePropagation`）与焦点陷阱，移动端抽屉打开时按 `Esc` 会直接关闭整个预览弹窗。 | `FE-ARIA-DIALOG` / 键盘可达性 |

### 1.2 推论与待真机核验项

- **推论 H1（长目录卡顿）**：当 CHM 节点数超过 1,500（典型 Win32 / JDK / PHP 手册）时，当前一次性挂载数千个 `<button>` + 实时全量 `filter()` 在中低端手机浏览器中会导致首帧掉帧与输入卡顿（需在 pfd70 使用大体积 CHM 实测验证）。
- **推论 H2（透明黑字示意图暗色不可见）**：部分 CHM 含透明背景黑色线条 GIF/PNG 流程图，在暗色舞台（`#0e1621`）上会融入底色不可辨识，需要为图片提供浅色衬底或柔和反色策略验证。

---

## 2. 方案 (a)：移动端抽屉式目录与桌面端双栏布局根治方案

### 2.1 响应式布局状态机（断点对齐 `768px`）

以 `window.matchMedia('(min-width: 768px)')` 与 Tailwind `md`、`foundations.css`（`@media (max-width: 767px)`）保持严格一致：

| 视口模式 | 目录初始状态 | 目录呈现形态 | 选中章节后行为 | 宽度约束 |
| :--- | :--- | :--- | :--- | :--- |
| **移动端 (`< 768px`)** | **默认收起 (`false`)** | 浮层抽屉（`absolute inset-0 z-overlay`，不占据正文 Flex 宽度） | 自动收起抽屉并聚焦正文顶部，焦点恢复至 `tocBtnRef` | `w-72 max-w-[85vw]`（对齐 `EpubPreviewPane.js:213`） |
| **桌面端 (`>= 768px`)** | 读取持久化偏好 `readUiStorage('lwt.chm.tocOpen', true)`（默认展开） | 左侧常驻双栏（`flex-none border-r border-line-subtle`） | 保持展开，自动高亮并滚动当前项入视口 | `w-64 lg:w-72 shrink-0` |

> **视口切换（横竖屏旋转 / 窗口缩放）防抖策略**：仅在跨越 `768px` 断点时同步切换布局形态；从桌面缩窄到移动时强制收起抽屉（防止遮挡正文），避免在同侧 resize 时反复开关目录。

### 2.2 移动端浮层抽屉规范（满足 `FE-ARIA-DIALOG` 与无障碍）

参考 `EpubPreviewPane.js:211-225` 并补齐无障碍与键盘闭环：

```html
<!-- 移动端抽屉（仅 !isDesktop && showToc 时挂载，绝对定位在 ChmPreviewPane 内，不触发 fixed inset-0 冲突） -->
<div v-if="!isDesktop && showToc" class="absolute inset-0 z-overlay flex justify-start" role="dialog" aria-modal="true" aria-label="CHM 目录">
  <div class="absolute inset-0 bg-scrim" @click="closeToc()"></div>
  <aside ref="tocDrawerRef" class="relative w-72 max-w-[85vw] h-full min-h-0 flex flex-col bg-surface-1 border-r border-line-subtle shadow-lg">
    <!-- 抽屉头：标题 + 节点统计 + 全部折叠/展开 + 关闭按钮 -->
    <!-- 目录搜索框 + 树列表（overscroll-contain） -->
  </aside>
</div>
```

- **键盘闭环**：移动端抽屉打开时，在捕获阶段拦截 `Escape`（`preventDefault + stopPropagation + stopImmediatePropagation`）仅关闭抽屉不关闭外层 `FilePreviewModal`，并将焦点还给 `tocBtnRef`；`Tab / Shift+Tab` 在 `tocDrawerRef` 内循环（复用 `EpubPreviewPane.js:150-169` 的成熟模式）。
- **堆叠层级**：抽屉使用 `z-overlay`（`60`），处于 `FilePreviewModal`（`z-sheet: 85`）的局部堆叠上下文内，不会遮挡 `Teleport to="body"` 的 `PreviewToolbar` 溢出菜单（`z-toast: 90`）。

### 2.3 工具栏解耦与移动端底栏（解决 F2）

将单行超载的 `chm-toolbar` 按频率与视口解耦：

1. **顶部工具栏 (`chm-toolbar`)**：
   - **移动端 (`< 768px`)**：仅保留 4 项紧凑控件：`[目录按钮 36px]` + `[标题/当前主题名 flex-1 min-w-0]` + `[舞台明暗图标按钮 36px]` + `[字号 A-/A+ 或紧凑 Aa 弹出菜单 36px]`。固定宽度仅 `~126px`，标题区获得 **`>220px`** 展示空间，彻底消除挤压与溢出。
   - **桌面端 (`>= 768px`)**：完整保留 `[目录开关] [标题区] [上一页] [下一页] [舞台：亮色/暗色] [A- / 15px / A+]`。
2. **移动端底部翻页导航栏 (`md:hidden`，对齐 `EpubPreviewPane.js:206-210`)**：
   - 位于正文滚动区下方 `shrink-0 border-t border-line-subtle bg-surface-1`，包含 `[上一页]` + `[目录 · 第 N / M 页]` + `[下一页]`，拇指热区自然落于屏幕底部，同时与 `FilePreviewModal` 的顶部下滑关闭手势完全物理隔离。
3. **正文边距自适应**：
   - 将 `chm-stage` 的 `p-5` 改为 `px-3 py-3 sm:px-6 sm:py-5`，移动端正文可用宽度从 `177.5px` 提升至 **`351px`（+97.7%）**。
4. **FilePreviewModal 配套补全**：
   - 在 `FilePreviewModal.js` 移动/桌面两处 `<select>` 补充 `<option v-if="hasMode('chm')" value="chm">CHM 文档</option>`，并将 `'chm'` 加入 L240 的截断徽标排除数组。
5. **模块拆分（严守 `FE-FILE-SIZE-LIMIT <= 400 行`）**：
   - `ChmPreviewPane.js` 当前已 266 行，新增抽屉、目录树与正文归一化后极易突破 400 行门禁。强制拆分为：
     - `useChmTocTree.js`（目录树扁平化/折叠状态/祖先展开/防抖筛选/视口切片）
     - `chmHtmlNormalizer.js`（前端 `DOMParser` 安全净化、图片分类、表格包裹、亮/暗内联色清洗）
     - `ChmTocPanel.js`（目录面板纯展示组件，桌面侧栏与移动抽屉共用）
     - `ChmPreviewPane.js`（主壳层，控制在 `<= 260` 行）
     - 样式统一归口至 `preview-suite.css`（L5 页面层，零裸 Hex，仅消费语义令牌）。

---

## 3. 方案 (b)：多级目录树折叠/展开、长目录渲染与防抖动优化

### 3.1 多级目录树模型（`useChmTocTree.js`）

将后端 `ChmTocNodeDto { title, topic, children }` 规范化为带稳定主键的索引结构：

```js
// 规范化节点结构（一次性构建，O(N)）
// id: 稳定路径键（如 "0.3.1"），彻底替代易错的 topic + ":" + idx
{ id, parentId, title, titleLower, topic, depth, hasChildren, childCount }
```

- **默认展开策略**：
  - 总节点数 `<= 150`：默认展开 1 级（根节点），或全展开；
  - 总节点数 `> 150`：仅默认展开根节点与 `currentTopic` 的**完整祖先链**，避免万级节点一次性展开。
- **文件夹节点交互（根治 F6 死按钮）**：
  - 纯文件夹节点（`!item.topic && item.hasChildren`）：整行可点击，点击即切换 `toggleExpand(item.id)`，不再设置 `disabled`；
  - 混合节点（既有 `topic` 又有 `children`，CHM 非常常见）：左侧独立折叠箭头按钮（`hit-target` 或 `24×28px` 命中区）控制展开/折叠，标题区域点击加载 `topic`（且若折叠则自动展开其直接子节点）；
  - 叶子节点（`topic && !hasChildren`）：点击加载 `topic`，移动端自动关闭抽屉。
- **工具条快捷操作**：在目录搜索框旁提供极简「定位当前项」与「全部折叠」按钮，方便深层手册快速归位。
- **状态同步**：当用户通过「上一页/下一页」或正文内部链接 `data-chm-topic` 跳转时，自动展开目标节点的祖先链，并在目录可见时通过 `scrollIntoView({ block: 'nearest' })` 平滑滚入视口。

### 3.2 长目录渲染性能与筛选防抖

1. **搜索防抖（120ms）**：`tocQuery` 输入经 120ms 防抖后再触发 `visibleTocItems` 重算；清空按钮 `✕` 立即生效（0ms）。
2. **搜索结果语义**：筛选态下自动忽略折叠状态，匹配 `titleLower.includes(q)`，并在结果项副标题或缩进中保留父级上下文提示，同时展示匹配总数（如 `匹配 42 / 2,310 项`）。
3. **长列表有界渲染（`FE-CONTAINER-HEIGHT-LIMIT` + 60fps）**：
   - **轻量级方案（零第三方依赖，推荐首选）**：基于固定行高 `32px` 的窗口切片（`visibleStart` / `visibleEnd` + 上下 spacer 占位，overscan = 12 行），当可见节点 `> 250` 时自动启用虚拟滚动，DOM 节点恒定控制在 **~40 个**以内；`<= 250` 时直接渲染，兼顾原生查找体验。
   - **容器样式**：滚动区统一添加 `overscroll-contain` 与 `contain: paint layout; overflow-anchor: none;`（对齐 `components.css:359` 的 `.list-viewport` 契约），并将 `scrollbar-gutter: stable` 从内联 `style` 迁入 CSS 媒体查询 `@media (min-width: 768px)`，彻底消除移动端幽灵留白（F7）。

### 3.3 全链路防闪烁与防抖动（严格对齐 `FE-FLICKER-GUARD`）

| 抖动源 | 根治措施 | 对应门禁 |
| :--- | :--- | :--- |
| **顶栏下方 `2px` 进度条推挤内容（F4）** | 将 `chm-soft-progress` 移入内容区相对定位父容器内，改为 `absolute top-0 inset-x-0 h-0.5 pointer-events-none z-sticky bg-action animate-pulse`（不占文档流，0px 跳动，且修复 `bg-accent-primary/60` 未注册类）。 | `FE-FLICKER-GUARD` / `FE-TOKEN-COLOR` |
| **慢速切页销毁旧正文闪白（F5）** | 骨架屏条件改为 `v-if="(isMetaLoading || isHardTopicLoading) && !topicHtml"`；已有正文时保留 `<article>` 挂载，叠加 `:class="isTopicLoading ? 'opacity-60 transition-opacity' : 'opacity-100'"` 与 `:aria-busy="isTopicLoading ? 'true' : undefined"`（完全对齐 `EpubPreviewPane.js:200-203` 与 `FLICKER-04`）。 | `FE-FLICKER-GUARD` (`FLICKER-04`) |
| **重复前后翻页重复请求抖动** | 在 `useChmPreviewFsm.js` 内新增轻量内存 LRU 缓存（按 `filePath + topic` 缓存最近 12 页净化后响应，切换文件时清空），相邻翻页 0ms 命中，零闪烁。 | 交互流畅度 |
| **目录选中态透明度/令牌修复（F3）** | 选中项改为 `bg-action/15 text-action-soft font-medium`（已注册令牌，底色 15% <= 20% 门槛，对比度 >= 4.5:1）。 | `FE-TOKEN-COLOR` / `FE-TOKEN-CONTRAST` |

---

## 4. 方案 (c)：CHM 正文 HTML 亮/暗舞台隔离与古董排版适配方案

### 4.1 隔离策略选型：前端 `DOMParser` 归一化 + 作用域 Prose CSS（推荐）

对比三种隔离方案：

| 方案 | 优点 | 缺陷与不选/选用结论 |
| :--- | :--- | :--- |
| **A. `<iframe srcdoc>` 沙箱**（如 `HtmlPreviewPane.js`） | CSS 100% 物理隔离 | 无法复用 `onBodyClick` 的 `data-chm-topic` 内部跳转与锚点定位（需 postMessage 桥接且受 `FE-IFRAME-MSG-SOURCE` 约束）；`sandbox=""` 下鉴权图片加载与字号/主题/滚动同步复杂。 |
| **B. Shadow DOM 挂载** | 阻断 `<style>` 向外泄漏，同文档事件可读 | 需在 ShadowRoot 内重复注入语义令牌 CSS，且与 Vue `v-html` 声明式渲染配合需额外指令。 |
| **C. `DOMParser` 净化归一化 + `.lwt-chm-prose` 作用域样式（推荐）** | **零 `<style>` 泄漏**（前端兜底剥离 `<style>`/`<link>` 与危险属性）、无缝保留 `data-chm-topic` / `data-chm-hash` 点击委托、完美共享设计系统 `:data-theme` 令牌与字号响应、天然支持 `scrollToHashOrTop`。 | 需严格剥离外泄 `<style>` 并清洗古董内联色值与定宽属性（工程量小且可控）。 |

### 4.2 亮/暗舞台隔离设计（零裸 Hex，严格遵守 `FE-TOKEN-ONLY`）

在 `preview-suite.css`（L5 页面层）新增 `[data-testid="file-preview-modal"] .lwt-chm-stage` 与 `.lwt-chm-prose`：

1. **双舞台语义映射**：
   - 舞台根节点保持 `:data-theme="stageIsLight ? 'light' : 'dark'"`，同步持久化偏好 `lwt.chm.stageTheme`（默认 `'light'`，最贴近古董 CHM 原生设计预期）与 `lwt.chm.fontSize`。
   - **亮色纸张舞台 (`data-theme="light"`)**：外层画布 `var(--surface-0)`，桌面端正文区以 `var(--surface-1)`（纯白纸张）+ `1px solid var(--border-subtle)` + `var(--radius-md)` 承载，移动端全宽铺满避免双层边框浪费宽度；正文文字 `var(--text-primary)`，链接 `var(--action-soft)`。
   - **暗色护眼舞台 (`data-theme="dark"`)**：外层 `var(--surface-0)`，正文区 `var(--surface-1)`，正文 `var(--text-primary)`，次级说明 `var(--text-secondary)`，表格/代码块底色 `var(--surface-2)`，边框 `var(--border-subtle)`。
2. **古董内联色值清洗（解决暗色“黑字黑底”与“刺眼白块”）**：
   - 在 `chmHtmlNormalizer.js` 中，使用 `DOMParser` 遍历解析树：
     - **强制移除**：`<style>`、`<link>`、`<font>` 的 `color`/`face` 属性、所有元素的 `bgcolor`/`text`/`link`/`vlink`/`alink`/`background` 遗留属性；
     - **内联 `style` 清洗**：剥离 `background` / `background-color` / `color` / `font-family` / `font-size`（或改为 `data-chm-orig-color` 仅在亮色保留有限语义），保留结构性属性（如 `text-align`、`vertical-align`、`border-collapse`）；
     - 暗色舞台 CSS 兜底：`.lwt-chm-stage[data-theme="dark"] .lwt-chm-prose :where(p, div, span, li, td, th, font, h1, h2, h3, h4, h5, h6)` 统一继承 `color: inherit; background-color: transparent;`，确保 WCAG AA >= 4.5:1 对比度。
3. **恢复基础排版层级（修复 `foundations.css:35` 归零问题）**：
   - 在 `.lwt-chm-prose` 内显式恢复 `h1–h6`（字号比例 `1.5em–1.05em`、上下边距与 `h1/h2` 底部分隔线）、`p`（`margin: 0.65em 0`）、`ul/ol`（`padding-left: 1.5em; margin: 0.6em 0`）、`blockquote`（左侧 `3px solid var(--border-strong)` + `var(--surface-2)` 浅底）、`pre`（`overflow-x: auto; padding: var(--space-3); background: var(--surface-2); border-radius: var(--radius-sm)`）、`code`（等宽字体 + 柔和底色）、`a`（`color: var(--action-soft); text-decoration: underline`）。

### 4.3 图片分级适配方案（根治 F8 图标撑爆问题）

**彻底废弃** `ChmPreviewPane.js:9` 的全局一刀切 `CHM_IMG_STYLE`。改为 **「默认行内 + 块级大图识别 + 暗色防隐身」** 三层策略：

1. **默认行内规则（保护导航图标、小徽标、行内公式）**：
   ```css
   .lwt-chm-prose img {
     display: inline-block;
     max-width: 100%;
     height: auto;
     vertical-align: middle;
   }
   ```
2. **块级居中大图判定（`chmHtmlNormalizer.js` 静态 + 可选首帧判定）**：
   - **静态特征**：当 `<img>` 是 `<p>` / `<div>` / `<center>` / `<figure>` 的唯一实质子元素（无相邻文本节点、不在多图标并排导航栏内），或自带属性 `width >= 160` 时，附加类名 `lwt-chm-img-block`（`display: block; margin: 0.75rem auto;`）；
   - **小图标特征**：自带 `width <= 48` 或 `height <= 48`、位于 `<a>` 导航簇（相邻多个 `<a><img></a>`）或 `<h1>–<h6>`/`<li>` 行首时，保持 `inline-block` + `vertical-align: -0.15em; margin: 0 2px;`；
   - **保留懒加载与异步解码**：统一附加 `loading="lazy" decoding="async"`，避免长文档图片并发阻塞主线程。
3. **暗色舞台透明黑线图防隐身**：
   - 为 `.lwt-chm-stage[data-theme="dark"] .lwt-chm-prose img.lwt-chm-img-block` 增加柔和浅色垫底或圆角边框（例如在亮色语义变量下微调，严禁直接写裸 Hex，可通过 `background: rgb(var(--text-primary-rgb) / 0.08)` 或仅对透明图标叠加微亮衬底；同时避免对全彩照片做盲目 `invert(1)`）。

### 4.4 古董 `<table>` 与导航栏适配方案

1. **安全横向滚动包裹**：
   - `chmHtmlNormalizer.js` 遍历顶层 `<table>`（跳过嵌套内层表），移除表格与单元格上写死的像素宽度（`width` 属性、内联 `width`、`nowrap`），并包裹 `<div class="lwt-chm-table-wrap">`：
     ```css
     .lwt-chm-prose .lwt-chm-table-wrap {
       max-width: 100%;
       overflow-x: auto;
       -webkit-overflow-scrolling: touch;
       margin: var(--space-3) 0;
     }
     .lwt-chm-prose table {
       width: auto;
       max-width: 100%;
       border-collapse: collapse;
     }
     .lwt-chm-prose :where(th, td) {
       padding: var(--space-1) var(--space-2);
       border: 1px solid var(--border-subtle);
       vertical-align: top;
       overflow-wrap: break-word;
     }
     ```
2. **古董页眉/页脚导航表识别（`.lwt-chm-nav-table`）**：
   - 若某 `<table>` 仅有 1–2 行、无 `<th>`、单元格总数 `<= 4` 且主要由 `<a>` / 小图标组成（CHM 经典的「上一页 / 目录 / 下一页」顶部/底部表格栏），标记 `data-chm-layout="nav"`：去除硬边框（`border: 0`）、压缩内边距、`width: 100%`，避免被误渲染为丑陋的网格数据表。
3. **单列外框布局表降级**：
   - 对仅 1 列、用于古董页面居中定宽（如 `<table width="760"><tr><td>整页正文</td></tr></table>`）的外层包装表，在移动端 `@media (max-width: 767px)` 下移除边框与多余内边距并强制 `width: 100%`，防止出现嵌套窄槽。

---

## 5. 实施顺序与回归验证清单

> 本次任务为只读审查，以下为后续落地实施时的推荐拆分与门禁回归清单：

1. **Step 1（纯逻辑单测先行）**：新增 `useChmTocTree.js` 与 `chmHtmlNormalizer.js`，补充 `tests/frontend/chm-preview-ux.test.mjs` 覆盖：树折叠/展开、文件夹点击、祖先自动展开、`<style>` 剥离、小图标 vs 居中大图分类、定宽表格包裹、暗色内联色清洗。
2. **Step 2（样式与组件落地）**：在 `preview-suite.css` 新增 `.lwt-chm-stage` / `.lwt-chm-prose` / `.lwt-chm-table-wrap` 样式；抽离 `ChmTocPanel.js` 并重构 `ChmPreviewPane.js`（保持 `<= 400` 行）；补齐 `FilePreviewModal.js` 的 `chm` 模式选项与截断排除。
3. **Step 3（自动化门禁回归）**：
   - `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`
   - `node scripts/token-lint.cjs`
   - `node --test tests/frontend/chm-preview-fsm.test.mjs tests/frontend/flicker-guard.test.mjs tests/frontend/navigation-and-mobile-ui-gates.test.mjs`
4. **Step 4（真机/浏览器双视口验收）**：
   - 移动端 `375×667`（iPhone SE3）：目录默认收起、正文满宽无横向溢出、抽屉遮罩开关与 `Esc` 隔离、底部翻页栏可用、内联小图标不换行居中、宽表格独立横向滚动。
   - 桌面端 `1280×800`：双栏布局、目录树多级折叠/展开、亮/暗舞台切换对比度 >= 4.5:1、快速切页 0px 抖动且无骨架闪白。
