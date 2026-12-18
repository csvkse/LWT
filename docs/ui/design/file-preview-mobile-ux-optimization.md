# 文件预览弹窗移动端 UX 调研与修复方案

- 日期：2026-12-18
- 范围：`FilePreviewModal` 及其 `preview/*` 面板（重点 320–430px 移动端视口）
- 约束：纯原生 ESM + Vue 3 + Tailwind 零构建；不引入重型第三方库；不改 C# 后端

## 1. 结论

移动端问题集中在四处：**工具栏 `justify-center + overflow-x-auto` 反模式裁切**、**图片舞台容器 `min-w-0` 缺失被工具栏撑宽导致双滚动条/偏移/导航按钮错位**、**打开时聚焦关闭按钮产生蓝色焦点框**、**信息抽屉仅挂在桌面工具栏导致移动端不可达**。全部可用现有基础设施在原生组件内修复，无需引入 Viewer.js/PhotoSwipe/PDF.js 等重型库。

## 2. 业界方案对比

| 方案 | 移动端核心交互 | 可复用点 | 不采用原因 |
| :--- | :--- | :--- | :--- |
| iOS QuickLook / 相册 | 全屏沉浸、底部分页点/工具条、单指左右滑切图、双指缩放、下拉关闭 | 单指横向切图阈值、未放大才切图、聚焦容器不聚焦按钮 | 原生系统能力，Web 需自行实现 |
| AList / OpenList | 列表内点击预览，图片/视频/PDF 使用轻量弹窗，移动端依赖浏览器原生控件 | 图片缩放/旋转工具栏、相邻文件切换、更多菜单收纳低频操作 | 移动端工具栏易拥挤，无统一焦点与抽屉契约 |
| Nextcloud Files | 全屏 Viewer，移动端底部工具条自动折叠、手势缩放与左右切换 | 溢出菜单收纳信息/下载/全屏，单实例浮层 | 依赖框架与较重的 Viewer 组件体系 |
| FileBrowser | 卡片/缩略图入口，预览弹窗精简，移动端以浏览器原生能力为主 | 紧凑头部、移动端优先内容区 | 交互深度有限，缺少图片手势与信息抽屉 |

**取舍**：保留现有 Vue 原生组件与 `.preview-toolbar` 设计令牌，借鉴原生相册「未放大单指横滑切图 + 溢出菜单收纳低频操作 + 聚焦弹窗根容器」模式。

## 3. 现有基础设施复用

- 设计令牌与 `.preview-toolbar` / `.preview-icon-btn` / `.preview-select`（36px 统一控件高度，移动端 44px 热区外扩）。
- `PreviewToolbar` 溢出菜单（Teleport 到 body、Esc 关闭、焦点恢复）。
- `PreviewInfoDrawer` 的 `toggleOpen` 与全局 `I` 快捷键监听（单实例复用）。
- `ImagePreviewPane` 的离屏双缓冲、延迟加载提示、指针捕获、双指缩放与 `stepSibling` 相邻切换。
- `FilePreviewModal` 的焦点陷阱、Esc 层级、历史记录与下拉关闭手势。

## 4. 根因与修复

1. **底部工具栏左右裁切 + 横向滚动条**：`justify-center` 与 `overflow-x-auto` 同时作用时，Flex 溢出把左侧内容推入负滚动区不可达。改为移动端 `flex-wrap justify-start`、桌面 `sm:flex-nowrap sm:justify-center`，移除 `overflow-x-auto`，窄屏自然换行且零横向滚动。
2. **双滚动条 / 图片偏左 / 导航按钮错位**：图片根容器与舞台缺少 `min-w-0`，工具栏最小内容宽度撑宽整个纵向 flex 容器，舞台宽度超出视口且高度链失配。补齐根容器 `min-w-0 flex-1 overflow-hidden`、舞台 `min-w-0`，图片 `block max-w-full max-h-full object-contain`。
3. **打开弹窗大蓝色焦点框**：初始化直接聚焦关闭按钮。改为聚焦 `modalRef` 根容器（`tabindex="-1"` + `outline-none`），保留焦点陷阱与 Tab/Esc 行为。
4. **头部偏高 + 移动端信息抽屉不可达**：压缩头部垂直内边距/间距与拖拽条高度；保留桌面 `PreviewInfoDrawer` 单实例并暴露 ref，在移动端「更多操作」菜单新增「文件信息」项调用同一实例的 `toggleOpen`，避免双实例重复监听 `I`。
5. **移动端单指横滑切图**：未放大（`imageZoom <= 1.01 && !imageActualSize`）且存在相邻项时，追踪触摸单指位移，水平位移 > 50px 且大于垂直位移 1.2 倍才在抬起时切换上一张/下一张；放大状态、纵向手势、双指缩放不触发，且滑动切图后不残留平移偏移。
6. **其他面板巡检**：`TextPreviewPane` 工具栏已 `flex-wrap`；`AudioPreviewPane` / `PdfPreviewPane` / `EpubPreviewPane` / `ArchivePreviewPane` / `CsvPreviewPane` / `VideoPlayerPane` 未出现 `justify-center + overflow-x-auto` 反模式，且关键文本容器具备 `min-w-0`/`truncate` 或卡片降级。新增全仓静态门禁防止回归。

## 5. 防回归门禁

- `tests/frontend/flicker-guard.test.mjs` 新增 `FLICKER-05`：全仓禁止 `justify-center` 与 `overflow-x-auto` 同元素；断言图片工具栏换行左对齐、滑动切图阈值与未放大约束、弹窗根容器聚焦无边框、信息抽屉单实例与移动端溢出菜单入口。
- `tests/frontend/mobile-file-preview.test.mjs` 补充行为断言：单指左右滑切图方向/阈值/放大与纵向抑制、工具栏防裁切、移动端文件信息菜单可达、初始聚焦落点。
