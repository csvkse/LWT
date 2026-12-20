# Obsidian 笔记库插件：页面缺陷治理与移动端滑动侧栏响应式方案

> **状态**：待评审（Preview RFC，尚未修改业务代码）
> **关联文档**：
> - [obsidian-vault-manager-plugin-feasibility-and-architecture-plan.md](./obsidian-vault-manager-plugin-feasibility-and-architecture-plan.md)
> - [obsidian-vault-workspace-tabs-and-preferences-architecture-plan.md](./obsidian-vault-workspace-tabs-and-preferences-architecture-plan.md)
> **目标范围**：`plugins/obsidian-vault/`（纯原生零构建 ESM 前端 + Go `CGO_ENABLED=0` 内嵌后端）

---

## 1. 背景、目标与非目标

基于 `pfd71` 真机部署验收及用户反馈的 3 张现场截图，当前版本在桌面端（`1440×900`）视觉与多标签/持久化功能已跑通，但在 **页面细节一致性** 与 **移动端响应式交互** 上存在明显短板。

### 1.1 目标
1. **根治 P0/P1 页面缺陷**：同名大纲双高亮、搜索摘要 UTF-8 截断/Markdown 泄漏/无高亮、搜索框双 `×`、三处重复「只读」、滚动条原生上下箭头。
2. **落地移动端「默认全屏 + 左右滑动侧栏」体验**：默认专注全屏内容，支持从左滑出目录侧栏（文件/搜索/书签/标签/最近）、从右滑出大纲侧栏（大纲/反链/正链/属性），同时**规避系统返回手势冲突、横滑容器误触、无视觉提示**等移动 Web 常见陷阱。
3. **三档响应式断点 & 桌面/移动状态彻底解耦**：绝不让移动端抽屉开关状态污染桌面端 `preferences.json`。
4. **复用宿主设计规范、零新增重型第三方依赖**。

### 1.2 非目标
- 本轮不修改宿主 LWT 核心前端或后端接口。
- 不做双栏分屏编辑（维持单内容区多标签）。
- 不引入 React/Vue 或打包工具，维持零构建 ESM 与静态单文件嵌入。

---

## 2. 现存问题矩阵（截图 + 源码核实）

| 优先级 | 问题现象 | 源码位置与根因 | 影响 |
| :---: | :--- | :--- | :--- |
| **P0** | 大纲中多个同名标题同时高亮（如两处「创建的概念页面 (5 个)」） | `ui/outline.js` `isActive` / `hasActiveDescendant` 仅按 `n.text` 字符串比对；`ui/app.js` Scroll Spy 传 `cur.textContent` 而非唯一出现序 `key` | 长日志/周报定位错乱 |
| **P0** | 移动端顶栏重叠碰撞（`快跳 / 图谱` 压在 `Note (只读)` 下拉框上） | `ui/styles.css` `@media (max-width: 768px)` 未约束 `.topbar`，10+ 控件挤在窄屏 | 按钮不可点、标题不可读 |
| **P0** | 移动端左右侧栏同时展开、叠压且无遮罩，正文被挤没 | 直接复用桌面端持久化的 `leftCollapsed: false` / `rightCollapsed: false`；两栏同为 `position: fixed; z-index: 40`，无互斥与遮罩 | 手机端完全不可用，且污染桌面偏好 |
| **P0** | 搜索摘要截断残缺（`essages =`）、泄漏 Markdown 标记、无关键词高亮 | `internal/service/vault_service.go` 用 `lowerRaw` 的字节偏移直接切 `raw`（`makeSnippet`），存在大小写字节长偏移风险且未清洗 ```` ``` ````/`##`/`|`；`ui/app.js` 未标 `<mark>` | 扫描效率低 |
| **P1** | 搜索框出现双 `×` 清空按钮 | `ui/index.html` `<input type="search">` 触发 WebKit 原生 `::-webkit-search-cancel-button`，与自定义 `#btn-search-clear` 叠加 | 视觉冗余、误触 |
| **P1** | 「只读」状态三处重复 | `ui/app.js` 下拉框拼接 `[只读]`（库名已含 `(只读)`），顶栏 `#status-pill` 与底栏 `#sb-ro` 又重复显示 | 信息噪音、侵占窄屏 |
| **P1** | 滚动条露出原生上下三角箭头 | `ui/styles.css` 未隐藏 `::-webkit-scrollbar-button` | 暗色极简风格破绽 |
| **P1** | 缺安全区 / 动态视口 / 软键盘适配 | `ui/index.html` 缺 `viewport-fit=cover`；`.app-shell` 用 `100vh` 而非 `100dvh`；无 `visualViewport` 监听 | 刘海遮挡、地址栏跳动、软键盘光标错位 |
| **P2** | 触控热区偏小 & Unicode 符号字体不齐 | `.icon-btn.sm` `24px`、`.ws-tab-close` `16px`、`.outline-arrow` `14px`；`⊟/◎/◧/↻/⇅/⌕/✎` 跨 OS 基线不齐 | 手机误触率高 |

---

## 3. 移动端「默认全屏 + 左右滑动侧栏」可行性、隐患与解法

> 结论：**非常可行，且与 Obsidian Mobile 心智高度一致**；但**严禁做成“纯边缘盲滑、无替代按钮、无冲突保护”**，否则在真实手机浏览器与 LWT 宿主 iframe 内会频繁翻车。

### 3.1 核心隐患与工程化解法

| # | 典型问题 | 真实场景 | 优化解法 |
| :-: | :--- | :--- | :--- |
| **1** | **OS 系统返回手势冲突**（最致命） | iOS Safari / WKWebView 滑左边缘 `0–24px` 触发网页后退、滑右边缘触发前进；Android 全面屏手势左右边缘 `0–24px` 均触发系统返回 | ① **支持“正文非横滑区全区域水平轻扫”**（从 `28px ~ 屏幕宽-28px` 开始拖动，完美绕开系统边缘）；② **顶栏始终保留 1 键点击兜底**（`☰` / `◧`）；③ 根容器加 `overscroll-behavior-x: contain`。 |
| **2** | **横向滚动容器误触** | 代码块 `<pre>`、宽 GFM 表格、Mermaid SVG、Canvas、图谱、未换行的 CM6 编辑区都需要横向滚动 | 命中 **排除选择器矩阵**（见下表）时立即放弃抽屉手势，交回容器自身横滑。 |
| **3** | **无视觉提示（可发现性差）** | 首次打开只看到全屏正文，新用户不知道能左右滑出目录和大纲 | 极简顶栏左右常驻 `☰` / `◧` 图标 + 左右屏边极克制的半透明微握柄（可选 `3px×36px`，淡出/常驻低对比），零打扰弹窗教程。 |
| **4** | **斜向竖滑误触发抽屉** | 单手大拇指上下滚动长笔记时常带 15°–25° 横向偏移 | 严格 **Intent Lock（意图锁）**：位移死区 `12px`，且必须满足 `|dx| > |dy| * 1.45` 才锁定为水平抽屉拖拽，否则本次手势永久锁定为竖向滚动；多指（`activePointers > 1`）立即取消（放行双指缩放）。 |
| **5** | **浏览器返回键直接退出插件** | 用户拉开目录想按手机返回键收起抽屉，结果整个页面退回 LWT 首页 | 抽屉打开时执行 `history.pushState({ lwtObsDrawer: side })`；`popstate` 触发时优先关闭抽屉并消费返回，不退出路由。 |
| **6** | **宿主 iframe 嵌套与软键盘** | 嵌入 `/app/#/plugins/obsidian-vault` 时边界触控可能被外层拦截；弹键盘时 `fixed` 抽屉与底部输入错位 | 配合 `ui/viewport.js`（监听 `visualViewport`）动态写入 `--vv-height` 与 `--kb-inset`；拖拽期仅改 `transform: translate3d(...)` 合成层属性，零重排不抖动；编辑态默认仅靠顶栏按钮触发抽屉避免打断选字。 |

### 3.2 手势冲突排除矩阵（`target.closest(...)`）

当 `pointerdown` 落在以下任一元素内时，**不启动抽屉拖拽**（但仍允许点击顶栏按钮或拖拉已打开抽屉的遮罩关闭）：

- `pre`, `code`（仅块级横滑 `pre`）、`table`（位于宽滚动包装器内）
- `.cm-scroller`, `.cm-editor`（避免干扰文本选中与光标拖动；仅阅读模式/非编辑空白区启用全区滑）
- `.obs-mermaid-wrap`, `.obs-math-block`
- `.jc-stage`, `.graph-stage`, `.lightbox-stage`
- `.ws-tab-bar`（横向滚动标签条）
- `input`, `textarea`, `select`, `[contenteditable="true"]`
- `[data-no-drawer-swipe]`（显式豁免属性，便于后续扩展）

### 3.3 抽屉状态机与手势仲裁流程

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> DRAG_LEFT: 非排除区向右滑 (dx > 12, 锁水平)
    CLOSED --> DRAG_RIGHT: 非排除区向左滑 (dx < -12, 锁水平)
    CLOSED --> LEFT_OPEN: 点击顶栏 ☰
    CLOSED --> RIGHT_OPEN: 点击顶栏 ◧
    CLOSED --> SHEET_OPEN: 点击 标签N / 更多⋮

    DRAG_LEFT --> LEFT_OPEN: 偏移 > 35%W 或 速度 > 0.45px/ms
    DRAG_LEFT --> CLOSED: 未达阈值 (回弹 220ms)

    DRAG_RIGHT --> RIGHT_OPEN: 偏移 > 35%W 或 速度 > 0.45px/ms
    DRAG_RIGHT --> CLOSED: 未达阈值 (回弹 220ms)

    LEFT_OPEN --> CLOSED: 左滑 / 点遮罩 / Esc / 返回键
    RIGHT_OPEN --> CLOSED: 右滑 / 点遮罩 / Esc / 返回键
    SHEET_OPEN --> CLOSED: 点遮罩 / Esc / 返回键

    note right of LEFT_OPEN: 严格互斥：打开任一抽屉时，\n先关闭其他抽屉，且绝不直跳对侧
```

```mermaid
flowchart TD
    A["pointerdown (单指)"] --> B{"处于 Mobile 断点?"}
    B -- 否 --> Z["放行桌面逻辑"]
    B -- 是 --> C{"已打开抽屉?"}
    C -- 是 --> D["允许反向拖动关闭当前抽屉"]
    C -- 否 --> E{"命中排除矩阵\n(pre/table/cm/input...)?"}
    E -- 是 --> Z
    E -- 否 --> F["记录 startX, startY, startTime"]
    F --> G["pointermove: |dx|, |dy| < 12px?"]
    G -- 是 --> F
    G -- 否 --> H{"|dx| > |dy| * 1.45?"}
    H -- 否 --> I["锁为竖向滚动，放弃本次拖拽"]
    H -- 是 --> J["锁为水平抽屉拖拽\ntranslate3d 1:1 跟手 + Scrim 透明度联动"]
    J --> K["pointerup: 计算 offset & velocity"]
    K --> L{"offset > 0.35W\nOR velocity > 0.45px/ms?"}
    L -- 是 --> M["snap Open + pushState"]
    L -- 否 --> N["spring Close (220ms)"]
```

### 3.4 移动端导航形态 ADR 选型

| 方案 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :---: |
| **A. 纯全屏盲滑（无常驻按钮）** | 100% 极致屏占比 | OS 返回手势冲突无解、新用户不知道可滑出 | 否决 |
| **B. 极简 44px 顶栏 + 全区防冲突滑动 + 按需 Sheet** | 默认正文占比高达 **>92%**（零底部常驻栏遮挡）；既能**滑**又能**一键点**；贴合用户「默认全屏」诉求 | 搜索/快跳入口在顶栏或左抽屉（1~2 步可达） | **推荐（主方案）** |
| **C. 顶栏 + 常驻 56px 底部 5 项栏** | 单手底栏直达最高频 | 常驻底栏吞掉 56~90px 垂直阅读高度，横屏更拥挤 | 备选（仅在后续用户要求时作开关项） |

---

## 4. 三档响应式布局完整预览（ASCII 线框图）

### 4.1 Desktop（`≥ 1024px`）— 保持四列工作台，修复细节缺陷

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [☰] Obsidian 笔记库  [Note (6914) ▾] [+添加] [↻]        [快跳][图谱][任务] [◧] │  ← 去重[只读] & status-pill 仅显示瞬态
├──┬──────────────────────┬┬──────────────────────────┬┬─────────────────────┤
│  │ 文件 搜索 书签 标签 最近 ││ [📌Log] [AGENTS×] [+] [⌄]││ 大纲 反链 正链 属性  │
│R │──────────────────────││──────────────────────────││─────────────────────│
│i │ [你 好        ×]      ││ ← → Note / TNote / log.md││ [筛选大纲…    ] [⊟][◎]│  ← 单× + SVG图标
│b │ 共 18 条结果          ││         [Live|源码|阅读] ││ ▾ Wiki 操作日志     │
│b │ ▸ 【3】AI服务         ││──────────────────────────││   ▸ [04-28] auto    │
│o │   ...内容 "<mark>你好</mark>"... ││   Wiki 操作日志         ││   ▾ [04-19] ingest  │
│n │   (清洗MD, rune截取)  ││   （无刺眼滚动条箭头）     ││     创建的概念页面  │  ← 仅当前唯一key高亮
│  │                      ││                          ││   ▾ [04-12] ingest  │
│  │                      │├──────────────────────────┤│     创建的概念页面  │  ← 不再误高亮
│  │                      ││ TNote/...   1反链 2属性 只读││                     │
└──┴──────────────────────┴┴──────────────────────────┴┴─────────────────────┘
```

### 4.2 Tablet（`768px ~ 1023px`）— 两栏为主 + 右侧按需滑出

```text
┌──────────────────────────────────────────────────────────────────┐
│ [☰] [Note (6914) ▾] [+]               [快跳] [图谱] [任务] [◧ 大纲] │  ← 隐藏 brand 文字节省宽度
├───────────────────┬┬─────────────────────────────────────────────┤
│ 文件 搜索 书签 标签  ││ [📌Log] [AGENTS×] [+] [⌄]                    │
│ (窄宽 240px，可折) ││─────────────────────────────────────────────│
│ ▸ Note      4627  ││  全宽舒服阅读 / 编辑区                       │  ← 右侧大纲改为按需滑出抽屉
│ ▸ TNote      582  ││  (不再被左右两栏挤成一条缝)                  │     不挤占平板正文宽度
│                   │├─────────────────────────────────────────────┤
│                   ││ log.md                        1反链  只读    │
└───────────────────┴┴─────────────────────────────────────────────┘
```

### 4.3 Mobile（`< 768px`）— 默认全屏 + 左右滑动抽屉 + 弹层 Sheet

#### 状态 1：默认全屏阅读态（`CLOSED`，正文占比 > 92%）
```text
┌─────────────────────────────┐
│ [☰]  Wiki 操作日志  [2] [◧] [⋮] │  ← 44px 极简顶栏（[2]=标签数徽章）
├─────────────────────────────┤
│ ┆ ← 向右滑出目录  向左滑出大纲 → ┆ │  ← 仅语义示意，实际无文字，极细微握柄
│                             │
│  Wiki 操作日志              │
│                             │
│  [2026-07-15] ingest        │  ← 100dvh + safe-area-inset
│  • 变更：新增 1 个来源摘要   │  ← 非横滑区轻扫即可滑出左右抽屉
│  • 相关：WSL后台运行...      │  ← 代码块/表格内横滑正常滚动不误触
│                             │
│                             │
│                             │
│                             │
│                             │
├─────────────────────────────┤
│ log.md           1反链  只读 │  ← 精简 22px 底栏（+ safe-area-inset-bottom）
└─────────────────────────────┘
```

#### 状态 2：左滑出目录抽屉（`LEFT_OPEN`）
```text
┌───────────────────────┬─────┐
│ 文件 搜索 书签 标签 最近 │░░░░░│  ← 右侧半透明 Scrim 遮罩
│───────────────────────│░点░ │     点击遮罩 / 左滑 / 返回键关闭
│ [你 好            ×]   │░击░ │
│ 共 18 条结果           │░关░ │  ← 宽度 min(84vw, 320px)
│ ▸ 【3】AI服务          │░闭░ │  ← 投影 + translate3d 动画
│   "<mark>你好</mark>"… │░░░░░│
│ ▸ 5 谷歌显卡           │░░░░░│
│   …                    │░░░░░│
└───────────────────────┴─────┘
```

#### 状态 3：右滑出大纲抽屉（`RIGHT_OPEN`）
```text
┌─────┬───────────────────────┐
│░░░░░│ 大纲 反链 正链 属性    │
│░点░ │───────────────────────│
│░击░ │ [筛选大纲…     ][⊟][◎]│  ← touch 态行高放大至 36px+
│░关░ │ ▾ Wiki 操作日志        │
│░闭░ │   ▾ [04-19] ingest    │
│░░░░░│     创建的概念页面(5个)│  ← 唯一 key 高亮
│░░░░░│   ▾ [04-12] ingest    │
│░░░░░│     创建的概念页面(5个)│
└─────┴───────────────────────┘
```

#### 状态 4：顶栏 `[N]` 标签页 Sheet 与 `[⋮]` 更多菜单 Sheet
```text
┌─────────────────────────────┐   ┌─────────────────────────────┐
│        ── 拖拽条 ──          │   │        ── 拖拽条 ──          │
│ 已打开标签 (2)        [+快跳] │   │ 笔记库：Note (6914)   [切换▾]│
│ ─────────────────────────── │   │ [+ 添加目录]  [↻ 重新索引]  │
│ 📌 Wiki 操作日志      [取消] │   │ ─────────────────────────── │
│ 📄 AGENTS.md            [×] │   │ 关系图谱  ·  全局任务清单    │
│                             │   │ 切换模式：[Live | 源码 | 阅读]│
│ [关闭未固定标签]             │   │ 回收站 (.trash) · 设置与MCP │
└─────────────────────────────┘   └─────────────────────────────┘
```

---

## 5. 现有基础设施复用与业界方案对比

### 5.1 宿主 LWT 可复用资产（对齐规范、零跨包耦合）
因插件是独立 Go 内嵌 webview，不直接 ES-import 宿主 Vue SFC，而是 **1:1 对齐设计与直译零依赖原语**：
- `src/LinuxWebTool.WebHost/wwwroot/app/design-system/tokens.primitive.css`：对齐 z-index 层级（`--z-nav: 40` / `--z-overlay: 60` / `--z-dropdown: 70` / `--z-modal: 80` / `--z-sheet: 85` / `--z-toast: 90`），彻底杜绝抽屉与弹窗层叠错位。
- `src/LinuxWebTool.WebHost/wwwroot/app/design-system/shell.css`：复用 `100dvh` 与 `env(safe-area-inset-bottom)` 避让写法。
- `src/LinuxWebTool.WebHost/wwwroot/app/composables/useVisualViewport.js`：仅 38 行纯原生监听逻辑，去 Vue 化直译为 `plugins/obsidian-vault/ui/viewport.js`。
- `src/LinuxWebTool.WebHost/wwwroot/app/components/MobileTabBar.js` & `ActionSheetHost.js`：参考 `backdropPointerDown` 防拖选误关遮罩判定与 `aria-current` 无障碍属性。

### 5.2 第三方库评估
- **手势库（`hammer.js` / `vaul`）**：**不引入**。前者停更冗余，后者绑定 React；原生 Pointer Events 约 80 行即可实现带速度阈值与冲突保护的跟手抽屉。
- **搜索高亮（`mark.js`）**：**不引入**。转义正则 + `DocumentFragment` 安全替换约 25 行，与现有 `findbar.js` 同源。
- **图标（`lucide`）**：**不引入整包**，按需内联 8 个 `<svg>`（< 2 KiB），零外部请求。

### 5.3 业界主流方案对比
- **Obsidian Mobile**：左右滑动抽屉 + 顶部极简栏 + 标签计数 Sheet；最匹配本插件定位，**作为主参考**。
- **Notion Mobile**：三槽极简顶栏 + `⋯` 更多菜单收敛；**借鉴其顶栏降噪**。
- **Logseq Mobile**：强卡片流底部栏；不适合宽表/CM6/Folder Note 双栖体验。
- **VS Code Web Mobile**：桌面等比挤压，触控与阅读体验差；**明确规避**。

---

## 6. 契约、模块拆分与无侵入边界

### 6.1 后端改动（极小）
- `internal/service/vault_service.go`：
  - 修复 `makeSnippet`：改用安全的 rune 位置定位（在 `strings.ToLower` 同步校验或 `rune` 窗口扫描，彻底杜绝字节偏移越界），清洗 ```` ``` ```` / `##` / `**` / `|` 等噪点，优先按换行/标点截断并加 `…`。
  - `Search` 响应可选补充 `total` 字段（向下兼容）。
- `internal/model/preferences.go`：**不破坏现有 schema**；移动端抽屉状态纯运行时维护，绝不写入 `layout.leftCollapsed` / `layout.rightCollapsed`。

### 6.2 前端模块规划（`plugins/obsidian-vault/ui/`）
| 文件 | 变更 |
| :--- | :--- |
| `ui/viewport.js` *(新增)* | 断点判定（`desktop / tablet / mobile`、`matchMedia`）+ `visualViewport` 软键盘避让（直译自宿主 `useVisualViewport.js`） |
| `ui/drawer.js` *(新增)* | 互斥抽屉状态机、全区防冲突滑动手势（Pointer Events + 速度回弹 + Scrim 联动 + `history.pushState` 返回键拦截） |
| `ui/outline.js` *(修改)* | `activeText` → `activeKey`；`hasActiveDescendant` 改按 `key` 判定 |
| `ui/index.html` *(修改)* | 加 `viewport-fit=cover`；`#search-input` 规范化；加 `#drawer-backdrop`、移动端 `[N]` 标签徽章 / `[⋮]` 更多按钮、ActionSheet 容器、内联 SVG 图标 |
| `ui/styles.css` *(修改)* | 三档断点 CSS、`100dvh`、`env(safe-area-inset-*)`、`::-webkit-scrollbar-button { display: none }`、`::-webkit-search-cancel-button { display: none }`、`--z-*` 对齐、`@media (pointer: coarse)` 触控热区 |
| `ui/app.js` *(修改)* | Scroll Spy 改为绑定 `data-outline-key`；搜索摘要 `<mark>` 高亮 + 结果总数；只读徽章去重；接入 `viewport.js` 与 `drawer.js`（彻底解耦桌面与移动布局） |

---

## 7. 分期实施与验收矩阵

### 7.1 分期交付（支持一次落地或逐期推进）
- **Phase 1（P0 止血）**：大纲 `activeKey` 唯一高亮、搜索 `makeSnippet` 安全截断与清洗 + `<mark>` 高亮 + 总数、双 `×` 与三重「只读」去重、隐藏滚动条箭头、桌面/移动抽屉状态解耦。
- **Phase 2（滑动侧栏与三档响应式闭环）**：`ui/viewport.js` + `ui/drawer.js` + 极简三槽顶栏 + Scrim 遮罩 + `[N]` 标签 Sheet + `[⋮]` 更多 Sheet + `100dvh / safe-area / pushState` 返回键拦截。
- **Phase 3（体验精修）**：统一线性 SVG 图标、`pointer: coarse` 触控放大、搜索结果点击联动 `findbar` 高亮定位、轻微边握柄视觉引导。

### 7.2 可验证验收标准（Playwright + Go Test）
| 维度 | 验收场景 | 通过标准 |
| :--- | :--- | :--- |
| **Go 单测** | `makeSnippet` 含多字节 Unicode / 大小写变化字符 / 代码块 / 表格 / 开头命中 | 零 panic、无首字残缺、无围栏噪点 |
| **Desktop (`1440×900`)** | 打开 `TNote/知识库/log.md` 滚动到同名章节；搜索「你好」；检查状态与滚动条 | 大纲仅 **1 个**高亮项；搜索仅 **1 个 `×`** 且有 `<mark>` 高亮；滚动条无上下三角；「只读」仅底栏保留 1 处 |
| **Tablet (`820×1180`)** | 打开笔记后点开右抽屉 `◧` | 正文宽度充足无挤压；右栏以滑出抽屉呈现，点遮罩收起 |
| **Mobile (`390×844`)** | 初始加载（即使桌面端曾保持左右全开） | **默认全屏正文**，左右抽屉均关闭，无顶栏重叠；`prefers` 桌面字段未被覆写 |
| **Mobile 手势** | ① 正文向右/左滑；② 在 `<pre>` / `<table>` 上横滑；③ 斜向竖滑；④ 左开状态点遮罩/按返回键 | ① 顺滑跟手滑出对应抽屉且互斥；② 不误触抽屉；③ 保持竖向滚动；④ 收起抽屉不跳离页面 |
| **质量门禁** | Console / 安全扫描 | 0 Error / 0 Warning，`security-gate.cjs --full` 通过 |

### 7.3 回退策略
- 插件为独立 zip 热部署（`Stop → Import/Zip → Start`），零数据库迁移，可随时回滚上一构建二进制；
- `preferences.json` 保持完全向后兼容。

---

## 8. 待确认决策点

1. **默认移动导航形态**：确认按 **方案 B（极简 44px 顶栏 + 全区防冲突左右滑动抽屉 + `[N]` 标签 Sheet / `[⋮]` 更多 Sheet，无常驻 56px 底部栏）** 推进？
2. **实施节奏**：是 **Phase 1 → 2 → 3 一次性完整落地并部署 `pfd71` 多视口真机验收**，还是先只上 Phase 1？
