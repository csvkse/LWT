# LinuxWebTool · 文件管理与多模态预览套件 UI 界面设计方案

> **文档定位**：基于【UI 界面设计工程】、【网页项目核心规范】、【色彩设计-主题色强调色规范】与【设计令牌-反面问题及设计门禁】，针对 LinuxWebTool（LWT）**文件管理（Files）与全模态文件预览套件（TXT 阅读器 / 图片预览 / 视频播放器 / 目录跳转浮层）**，不考虑历史兼容，给出完整的 UI 界面设计工程方案与可交互 HTML 预览。
>
> **交付物**：
> - 设计方案主体：[`files-and-preview-ui-design-plan.md`](./files-and-preview-ui-design-plan.md)（本文档）
> - 交互式 HTML 预览：[`files-and-preview-preview.html`](./files-and-preview-preview.html)（支持桌面端/移动端视口切换、暗色/亮色双主题切换、TXT 阅读器 / 图片预览 / 视频播放器 / 文件列表与目录跳转 Sheet 实景交互、令牌与对比度检查器）
> - 全局设计令牌基线：复用并演进 [`tokens.reference.css`](./tokens.reference.css) 与 [`ui-interface-design-system-and-switch-plan.md`](./ui-interface-design-system-and-switch-plan.md)

---

## 1. 现状实景审计（基于当前界面截图与代码实测）

结合当前移动端/桌面端实测界面（视频预览、图片预览、TXT 小说阅读器、目录跳转底部抽屉）与 `wwwroot/app/components/preview/` 源码，从 UI 界面设计工程视角识别出 **6 类结构性视觉与交互缺陷**：

| 编号 | 所在界面 | 观测现象（事实） | 违反的设计原理 / 工程规范 | 根因与目标解法 |
| :--- | :--- | :--- | :--- | :--- |
| **D1** | **TXT 阅读器（移动端）** | 顶部堆叠 **5 层控件行**（弹窗头 + 编码/目录/章切 + 主题/行距/换行/`A-` + `15px`/`A+`/全屏/复制 + 搜索框 + 分块加载提示条），底部再叠 **2 层栏**（章节栏 + 分段状态栏），正文阅读区被压缩至视口 **~33%** | 认知负荷理论（渐进披露缺失）、格式塔亲密性原则（`A-` 与 `15px`/`A+` 断裂换行）、Hick-Hyman 定律 | **折叠低频排版设置至 `Aa` 浮层抽屉**，搜索按需展开，移除顶部重复的「上一章/下一章」，将分块状态并入底部单行操作条；移动端正文区提升至 **≥80%** 视口高度 |
| **D2** | **TXT / 图片工具栏** | 工具栏内每个按钮、下拉框、徽章、输入框均自带独立 `border-default` 方框，形成 16+ 密集边框网 | 设计令牌反面问题 §3（边框泛滥导致视觉噪音）、§4（背景+边框+圆角多重信号打架） | **容器分组去边框化**：以统一胶囊容器（`surface-2` + 单层 `border-subtle`）承载内部无边框控件，仅在 `hover`/`active`/`selected` 时通过明度差与主题色表达状态 |
| **D3** | **图片预览（移动端）** | 弹窗内部画布额外存在一圈可见边框（与外层弹窗形成双层嵌套框）；底部栏中两个「图片图标」语义相近难以区分 | 格式塔共同区域原则、识别优于记忆（Nielsen #6）、形态层级约束 | 移除图片舞台冗余内边框，实现 **Edge-to-Edge 全出血画布**；底部栏合并为单层透明悬浮胶囊，区分单页/长图（垂直双页图标）与适应窗口（四角缩放图标） |
| **D4** | **视频预览（移动端）** | 居中大号实心青色播放圆钮遮挡字幕区；底部栏每个图标按钮均带独立外框；`只读` 琥珀色边框标签在深色沉浸头部过于抢眼 | 图底关系、色彩比例规范（Theme 仅用于主操作且面积 ≤15%，不应大面积遮挡媒体主体） | 中央播放态改为低干扰半透明暗底单色描边环（暂停时轻柔呈现，播放时彻底隐身）；控制栏按钮采用无框透明态 + 触摸按压高亮；`只读` 改为低饱和中性语义徽章 |
| **D5** | **目录跳转 Sheet（移动端）** | 7 层深目录逐级向右缩进，缺少垂直树状参考线，当前目录文字过淡且被挤到右侧边缘 | 格式塔连续性原则、可读性对比度（WCAG AA ≥4.5:1）、Fitts 定律 | 引入 `1px` `border-subtle` 树形垂直引导轨 + 缩进上限（超深层级横向可滚动或折叠祖先），当前目录以 `surface-2` + 左侧 `2px` 主题指示条高亮，行高严格 `44px` |
| **D6** | **样式归属与级联优先级** | 预览组件样式混杂在全局 `components.css`、`video-player.css` 与大量内联 Tailwind 字符串中，缺乏显式 CSS `@layer` 优先级声明与页面级目录边界 | 网页项目核心规范 §四（FE-DS：页面样式收敛于 Feature 自身，严禁跨层污染全局） | 建立 **6 层 CSS `@layer` 优先级契约** + **Feature 目录内聚 CSS**，彻底将文件管理与预览样式迁回 `features/files/` |

---

## 2. 框架与第三方库复用评估（业界主流方案对比）

遵循「优先评估现有基础设施与第三方 UI 库的复用性，按需调研可借鉴的库及对比业界主流方案」原则，结合 LWT **零构建（No-Build Native ESM）+ Alpine Native AOT 单二进制宿主 + Vue 3 运行时** 的硬约束，做如下评估：

| 方案 | 代表项目 / 技术栈 | 零构建兼容性 | 运行时体积 & 性能 | 设计令牌 & 门禁契合度 | 判定 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **方案 A（推荐）：自研 3-Tier Design Token + CSS `@layer` + Vue 3 ESM Headless 组合** | 借鉴 **Radix Primitives / Linear / Vercel Geist / Fluent 2** 的令牌分层与无障碍状态机，复用 LWT 现有 `design-system/` + `AppIcon` + `favicon.svg` | **100% 原生兼容**（零打包，热更 ~4s） | **极低**（CSS < 25KB，零额外 JS 运行时） | **完全可控**，与 `frontend-gate.cjs`、`token-lint.cjs` 无缝对接 | **采纳** |
| **方案 B：引入全量 Vue UI 组件库** | Naive UI / Element Plus / Ant Design Vue | 差（依赖打包 Tree-Shaking，UMD 全量引入 >800KB） | 高（样式覆盖易引发特异性战争，且与暗色双主题令牌冲突） | 差（内部自带色彩体系，易破坏 FE-DS 令牌白名单） | 否决 |
| **方案 C：Web Components UI 库** | Shoelace / Spectrum Web Components | 中（支持 ESM，但 Shadow DOM 隔离导致全局 Tailwind/令牌穿透成本高） | 中（~150KB+） | 中（自定义主题需重写大量 `::part()`） | 不推荐 |
| **方案 D：CSS-Only 令牌库借鉴** | Open Props / Tailwind v4 `@theme` | 理念可直接吸收（无需引入外部依赖） | 零运行时 | 高（本方案直接吸收其 4pt 空间阶梯、语义令牌与 `@layer` 思想） | **理念复用** |

### 关键复用决策
1. **复用已有 Brand Logo**：100% 复用 [`wwwroot/app/favicon.svg`](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/favicon.svg) 的终端提示符 `>_` + 圆角青色描边方块，按场景以 `currentColor` 或语义令牌适配暗色/亮色主题。
2. **复用单色图标契约**：严格执行「**不要使用彩色图标**」，全部功能图标采用 `24×24` 视口、`stroke="currentColor"`、`stroke-width="1.75"`、`stroke-linecap="round"` 单色线性 SVG，随文字语义色自动切换。
3. **复用并增强现有门禁资产**：延续 `scripts/token-lint.cjs`、`wwwroot/frontend-gate.cjs`（含 `FE-FLICKER-GUARD`、`FE-FILE-SIZE-LIMIT`、`FE-POPOVER-TELEPORT`），并新增 CSS `@layer` 与页面样式归属门禁规则。

---

## 3. 全局设计令牌与色彩设计体系

严格遵循【色彩设计-主题色强调色规范】与【设计令牌-反面问题及设计门禁】：**少色族，多色阶**；以 **Token 关系约束**（而非孤立色值）保证对比度、层级与区分度。

### 3.1 色彩角色分配与面积比例（Neutral + 1 Theme + 1 Accent + Status）

```text
Neutral（中性色 · 82%~88%） ──> 画布、表面层级、卡片、边框、正文与次要文字、常规图标
Theme  （主题色 Cyan · 8%~12%）──> 主按钮、激活导航、选中态、播放/加载进度条、Focus Ring、品牌标识
Accent （强调色 Violet · 1%~3%）──> 稀缺高阶能力专属（AI 图片翻译、AI 通用助手入口、智能章节解析标识）
Status （语义状态色 · 2%~4%）──> Success(绿) / Warning(琥珀) / Danger(红) / Info(蓝)，仅表达系统状态
```

> **红线约束**：
> - 业务与页面样式**严禁**直接引用 Primitive 色阶（`--n-*`、`--theme-*`、`--violet-*`）或裸 Hex，必须消费 Semantic 或 Component Token。
> - 除媒体内容本身外，界面严禁出现彩色图标；状态表达必须「文字/图标形态 + 状态色」双重编码，不单靠颜色传递信息（WCAG 1.4.1）。

### 3.2 三层令牌映射与 WCAG 2.2 AA 实算对比度

#### 表面层级（Surface 0 → Surface 4，明度单调可预测）

| Semantic Token | 用途 | 暗色映射（默认） | 暗色相对 `s-0` 对比 | 亮色映射 | 亮色层级补偿 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `--surface-0` | 页面画布 / 媒体暗场 | `#070b11` (`n-0`) | `1.00` | `#f5f8fc` | 画布基准 |
| `--surface-1` | 卡片 / 文件列表容器 / 弹窗主体 | `#0e1621` (`n-1`) | `1.08` | `#ffffff` | 纯白凸起 + `border-subtle` |
| `--surface-2` | 输入框 / 胶囊工具栏 / 次要按钮 | `#15202d` (`n-2`) | `1.20` | `#eff4fa` | 下沉控件面 + `border-default` |
| `--surface-3` | Hover 态 / 列表选中底 / 胶囊按钮激活 | `#1c2939` (`n-3`) | `1.34` | `#e4ecf6` | 交互反馈面 |
| `--surface-4` | 浮层 / Popover / `Aa` 设置面板 / Sheet 抬升区 | `#243346` (`n-4`) | `1.54` | `#ffffff` | `shadow-lg` + `border-default` |
| `--surface-sunken` | 代码/纯文本/终端沉入阅读面 | `#04070b` | 深于 `s-0` | `#edf2f8` | 沉入区分 |

#### 边框四档（解决「边界消失」与「满屏方框」两极问题）

| Semantic Token | 用途 | 暗色色值 | 亮色色值 | 规则 |
| :--- | :--- | :--- | :--- | :--- |
| `--border-subtle` | 分隔线、胶囊外轮廓、树形引导轨 | `#1b2836` | `#e4ecf5` | 低视觉权重，不抢正文注意力 |
| `--border-default` | 卡片外框、Modal/Sheet 边界 | `#2a3a4c` | `#ccd7e4` | 结构边界清晰但不刺眼 |
| `--border-strong` | 激活面板、Hover 边框强化 | `#41566d` | `#a4b6ca` | 仅用于交互聚焦过渡 |
| `--border-control` | 输入框/下拉框等非文本表单边界 | `#6b84a1` | `#6e8196` | 满足 **WCAG 1.4.11（≥3.0:1）** |

#### 文字、主题、强调与状态色（全部 ≥ WCAG AA 4.5:1）

| Semantic Token | 暗色色值 | 暗色 vs `s-1` | 亮色色值 | 亮色 vs `s-1` | 用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `--text-primary` | `#e9eff7` | **15.71:1** | `#0b1724` | **18.07:1** | 标题、文件名、小说正文 |
| `--text-secondary` | `#b6c4d4` | **10.24:1** | `#3a4c60` | **8.81:1** | 章节副标、文件元信息、次级正文 |
| `--text-muted` | `#93a5b8` | **7.20:1** | `#506377` | **6.19:1** | 时间戳、字节数、页码、快捷键提示 |
| `--text-disabled` | `#5a6c80` | `3.37` (豁免) | `#6a7c90` | `4.29` (豁免) | 禁用态（仍保持可辨识） |
| `--action` / `--on-action` | `#10a8c4` / `#082733` | **6.42** / **5.50** | `#0d6b7d` / `#ffffff` | **6.15** / **6.15** | 主按钮、进度条填充、选中指示 |
| `--action-soft` | `#57d9ee` | **10.88:1** | `#105264` | **8.76:1** | 链接、激活图标、当前路径高亮 |
| `--accent` / `--accent-surface` | `#a996ff` / `#1c1440` | **7.35:1** | `#4a309e` / `#f1efff` | **9.51:1** | **仅 AI 翻译 / AI 助手 / 智能能力** |
| `--success` / `--warning` / `--danger` / `--info` | `#34c98a` / `#e0a83a` / `#ff8f8f` / `#6fb0ff` | **8.08~8.54:1** | `#166534` / `#784e0a` / `#991b1b` / `#1e40af` | **7.09~8.72:1** | 系统状态提示（与状态底面配对） |

---

## 4. 样式层级优先度与页面样式隔离架构

严格落地【网页项目核心规范】与 `InfiniTool` 分层实践：**全局管令牌与原子，页面管布局与特性**，通过原生 CSS `@layer` 彻底消除样式覆盖冲突。

### 4.1 CSS `@layer` 六层优先级声明（低 → 高）

```css
/* 入口文件（按严格顺序注册层级，后声明层级优先级更高） */
@layer reset, tokens, foundations, components, page, overrides;
```

| 优先级 | Layer 名称 | 归属目录 | 允许编写的内容 | 禁止事项 |
| :--- | :--- | :--- | :--- | :--- |
| **L1（最低）** | `reset` | `design-system/reset.css` | 最小盒模型、滚动条、媒体基线 | 禁止出现业务类名 |
| **L2** | `tokens` | `design-system/tokens.primitive.css`<br>`design-system/tokens.semantic.css` | 原始色阶、双主题语义映射、排版/间距/圆角/海拔变量 | 禁止出现任何元素选择器样式 |
| **L3** | `foundations` | `design-system/foundations.css` | 字体栈、Focus Ring、无障碍 `.sr-only`、`prefers-reduced-motion` | 禁止硬编码色值 |
| **L4** | `components` | `design-system/components/*.css` | Button / CapsuleBar / Input / Badge / Sheet / Modal / Popover / Tree | 禁止依赖任何 Feature 领域语义 |
| **L5** | `page` | **`features/files/*.css`** | 文件列表网格、阅读器正文排版、图片舞台、视频控制栏、目录跳转树 | **严禁放入 `design-system/` 全局文件**；必须带 `.lwt-files-*` 或 `.lwt-pv-*` 作用域前缀 |
| **L6（最高）** | `overrides` | 极少数无障碍/打印/全屏状态覆盖 | `[hidden]`、`data-chrome="hidden"`、`:fullscreen` 覆盖 | 禁止滥用 `!important` |

### 4.2 页面级目录组织（不放入整体样式文件）

```text
wwwroot/app/
├─ design-system/                      # L1–L4：全局无业务设计系统
│  ├─ tokens.primitive.css
│  ├─ tokens.semantic.css
│  ├─ foundations.css
│  └─ components/
│     ├─ button.css                    # 按钮、图标按钮、胶囊工具组
│     ├─ surface.css                   # 卡片、Modal、BottomSheet、Popover
│     └─ form.css                      # 输入框、分段控制器、滑块
└─ features/
   └─ files/                           # L5：文件管理与预览 Feature 自治目录
      ├─ files.css                     # 文件列表、路径栏、移动端目录跳转 Sheet 样式
      ├─ preview-shell.css             # 预览弹窗/全屏外壳、单行顶栏、信息抽屉样式
      ├─ preview-reader.css            # TXT/MD/PDF 阅读器、Aa 设置面板、目录抽屉样式
      ├─ preview-media.css             # 图片全出血舞台、悬浮胶囊、视频 B 站交互层样式
      ├─ views/FilesView.js
      └─ preview/*.js
```

---

## 5. 从【UI 界面设计主要领域】重构四大核心场景

严格对齐《2 UI 界面设计工程》的排版、空间、形态、层次、控件、导航、状态反馈、动效、自适应与无障碍规范：

### 5.1 字体与排版（Typography Scale）
- **6 档受控字阶**（杜绝 9/10/11px）：`Display 28px` / `H1 20px` / `H2 16px` / `H3 14px (600)` / `Body 14px (400)` / `Meta 12px (500)`。
- **数字等宽**：文件大小、视频时间轴（`01:03 / 02:42`）、页码计数（`4 / 7`、`9 / 47`）强制启用 `font-variant-numeric: tabular-nums`，杜绝播放或翻页时宽度抖动。
- **阅读正文独立排版系统**：正文最大行宽 `66ch`（桌面居中阅读，移动端左右 `20px` 留白），字号支持 `14px–24px` 步进，行高 `1.6 / 1.8 / 2.0`，支持 **暗夜 / 暖纸 / 墨黑** 三套语义阅读主题。

### 5.2 空间、形态与层次（Spacing · Shape · Elevation）
- **4pt 间距阶梯**：元素内部 `4–8px` < 同组控件 `8–12px` < 容器内边距 `12–16px` < 区块间隔 `24–32px`。
- **父圆角 ≥ 子圆角（同心圆角法则）**：弹窗/Sheet `16px` (`--radius-xl`) → 内部面板/卡片 `12px` (`--radius-lg`) → 按钮/输入框 `8px` (`--radius-md`) → 徽章/小标签 `6px` (`--radius-sm`) → 胶囊工具栏 `999px` (`--radius-pill`)。
- **单一层级信号原则**：一级层级靠 **Typography**，二级靠 **Surface + Spacing**，三级靠 **Border-subtle**，强调仅用 **Theme/Accent**，浮层靠 **Surface-4 + Shadow-lg**——绝不同时叠加粗边框 + 亮底 + 重阴影。

### 5.3 四大场景重构方案（Before → After）

#### 场景 A：TXT 小说 / 长文本阅读器（移动端 & 桌面端）
1. **单行极简顶栏（48px）**：`[文件名 (truncate)] [只读微标] [查找 🔍] [排版 Aa] [全屏 ⛶] [×]`。
   - 桌面端可选展开精简工具条；移动端默认**零次级工具行**，将编码、主题（暗夜/暖纸/墨黑）、字号 `A- 16px A+`、行距 `1.6/1.8/2.0`、自动换行、复制全文全部收敛至 **`Aa` 底部/悬浮设置面板**（渐进披露）。
2. **按需展开搜索条**：点击顶栏 `🔍` 才滑出单行查找栏（关键词 + 匹配计数 `3/12` + 上/下一个 + 关闭），关闭后零占位。
3. **沉浸阅读舞台（占视口 ≥80%）**：点击正文中央区域可一键隐藏/唤出上下栏（沉浸模式）；章节标题与正文拉开清晰字号与段间距。
4. **单层底部导航栏（52px）**：合并原两层底栏为单行：`[☰ 目录] [‹ 上一章] [第 1 章 · 12%] [下一章 ›]`；若文件处于分块截断态，在底栏上方提供一条极简无边框状态细条（`已载 256/415 KB · 加载完整小说`），加载完毕自动平滑收起。

#### 场景 B：图片预览与长图/AI 翻译模式
1. **全出血无框舞台**：彻底去掉内部冗余 `border-default` 方框；暗场画布 `surface-0`，左上角轻量半透明计数胶囊 `4 / 7`，右上角全屏退出钮，点击舞台任意空白处同步淡出/淡入顶栏、计数胶囊与底部工具栏。
2. **统一悬浮胶囊工具栏（单外框、内部无框按钮）**：
   - 将 7 个散落方框按钮整合为单一悬浮胶囊：`[100%] | [1:1] [↻ 旋转] [⊞ 长图模式] [✦ AI 翻译] [⤢ 全屏]`。
   - **AI 翻译**使用 `--accent`（Violet）微弱点亮图标/激活胶囊，精准体现「Accent 仅用于 AI/高阶能力」的色彩规范。
   - 切换图片采用离屏 `decode()` 双缓冲 + 180ms 延迟角标，严格满足 `FE-FLICKER-GUARD`。

#### 场景 C：视频播放器（B 站风格手势 + 电影级低干扰控制层）
1. **低干扰中央舞台**：播放中无常驻遮罩；暂停时仅展示半透明暗底单色描边播放环（不滥用大块高饱和青色遮挡字幕）；手势拖拽（左右进度、左竖亮度、右竖音量、长按 2× 倍速）触发紧凑无模糊胶囊 HUD（严禁 `backdrop-blur`，遵守 `VIDEO-02` 性能红线）。
2. **渐变底部控制层**：底部采用纯黑线性渐变托底（无硬边框），进度条为 `3px`（拖拽时平滑扩至 `6px`）主题青色轨道；控制按钮全部采用无框 `36px` 触控区：`[▶] [🔊] [01:03 / 02:42] ··· [9/47] [1.0×] [⋯] [⛶]`。
3. **跨端与外部打开收敛**：`⋯` 菜单按平台自动过滤（iOS 原生分享 / Android Intent / 桌面端本地直链），两级折叠不拉长菜单高度。

#### 场景 D：文件管理与移动端「跳转到目录」Bottom Sheet
1. **顶部导航与路径栏**：复用现有 `favicon.svg` 品牌图标；顶部采用弹性 `flex-1 min-w-0` 防止标题与节点切换器重叠；路径栏以单一胶囊承载 `[↑] [当前路径 ▾] [✎] [↻] [工具 ▾]`。
2. **目录跳转 Bottom Sheet**：
   - 顶部拖拽指示胶囊 + 清晰标题栏（`跳转到目录` + 当前完整路径副标 + 关闭钮）。
   - **树状引导轨**：每级目录配有 `1px` `border-subtle` 纵向连接线与横向支线，单色线性目录图标；当前目录行高 `44px`，以 `surface-2` 背景 + 左侧 `2px` `--action` 竖条 + 右侧 `当前` 语义徽章明确标识，避免文字暗淡难以辨认。
   - 底部固定双操作栏：`[✎ 手动输入路径]`（次要）+ `[⎘ 复制当前路径]`（次要/确认反馈）。

---

## 6. 状态反馈、动效、自适应与无障碍契约

| 维度 | 工程规范要求 |
| :--- | :--- |
| **交互状态机** | 所有可交互控件必须定义完整 6 态：`Default` → `Hover`（Surface +1 档）→ `Active`（明度压暗 + `scale(0.98)`）→ `Selected`（`action/14%` 底 + `action-soft` 字/边）→ `Focus-visible`（`2px solid var(--action-focus)` + `2px` offset）→ `Disabled`（`--text-disabled`，`pointer-events: none`） |
| **动效与降级** | 仅允许过渡 `opacity / transform / color / background-color / border-color`（严禁 `transition: all`）；时长锁定 `120ms / 180ms / 240ms`；强制支持 `@media (prefers-reduced-motion: reduce)` |
| **触控与断点** | 桌面端控件基准 `32px/36px`，移动端视觉保持 `36px` 克制高度并通过 `::after` 扩展至 `≥44×44px` 触控热区（且 `.hit-target:not(.absolute):not(.fixed)` 避免覆盖定位） |
| **无障碍（WCAG 2.2 AA）** | 模态窗必须声明 `role="dialog" aria-modal="true"`，下拉菜单 `role="menu"`，支持 `Esc` 关闭与焦点归位；全部纯图标按钮必须具备 `aria-label` |

---

## 7. 前端工程门禁约束（可执行检查清单）

结合项目既有门禁与【网页项目核心规范 §四】，本方案落地时必须通过以下 6 道自动化门禁：

| 门禁编号 | 检查范围 | 判定标准（Hard Fail 条件） | 执行工具 |
| :--- | :--- | :--- | :--- |
| **FE-DS-01** | 语义令牌白名单 | 业务/页面 CSS 或模板出现裸 Hex、原始 `--n-*`/`--theme-*` 或未注册调色板类 | `node scripts/token-lint.cjs` |
| **FE-DS-02** | 色彩对比与层级 | 暗/亮双主题下正文对比度 `<4.5:1`、控件边界 `<3.0:1`、Surface 明度倒置 | `scripts/token-lint.cjs` 对比度矩阵 |
| **FE-LAYER-01** | 样式归属与级联 | 出现未包裹 `@layer` 的页面级覆盖规则，或 `features/files/` 专属样式写进 `design-system/` | `frontend-gate.cjs` 扩展检查 |
| **FE-ICON-01** | 单色图标禁令 | SVG 图标出现硬编码彩色 `fill`/`stroke`（Logo 品牌资产白名单除外） | `frontend-gate.cjs` |
| **FE-FLICKER-GUARD** | 视觉稳定性与布局 | `<img :key>` 闪烁、`justify-center` + `overflow-x-auto` 裁切、`.hit-target` 覆盖 `.absolute`、`backdrop-blur` 侵入视频播放层 | `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` |
| **FE-TEST-01** | 虚拟 DOM 交互测试 | JSDOM 覆盖 `Aa` 抽屉开关、搜索展开/收起、胶囊栏状态切换、Sheet 焦点与 `Esc` 关闭 | `node --test tests/frontend/*.test.mjs` |

---

## 8. 分期落地与回退策略

- **Phase 1（令牌与 `@layer` 地基）**：在 `design-system/` 建立 `@layer` 声明与胶囊工具组（`.lwt-capsule`）、树形列表（`.lwt-tree`）原子样式；不破坏其他页面。
- **Phase 2（TXT 阅读器与移动端减负）**：新建 `features/files/preview-reader.css`，将 `TextPreviewPane.js` 顶部 5 行控件收敛至单行顶栏 + `Aa` 浮层 + 按需搜索条，释放 80%+ 阅读视口。
- **Phase 3（图片全出血画布与视频电影级控制层）**：新建 `features/files/preview-media.css`，落地无内框舞台、统一悬浮胶囊栏、Accent AI 翻译标识与低干扰视频控制层。
- **Phase 4（目录跳转树形 Sheet 与门禁固化）**：新建 `features/files/files.css`，升级 `MobileBreadcrumbSheet.js` 垂直树形引导轨，同步补齐 JSDOM 单测与门禁检查。
- **回退方式**：所有样式按 Feature 目录独立加载，且不改后端与 API 契约；若需回退，仅需还原对应 `features/files/*.css` 与组件模板并执行 `-FrontendOnly`（~5s 零停机恢复）。
