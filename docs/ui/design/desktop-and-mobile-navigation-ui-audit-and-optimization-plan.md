# 桌面端与移动端导航栏及界面设计深度排查与优化方案

> **文档性质**：只读根因调研、横向隐患排查与分期优化方案（**未修改任何业务源码**）
> **调研日期**：2026-12-14
> **适用范围**：`src/LinuxWebTool.WebHost/wwwroot/app/`（`AppLayout`、`MobileTabBar`、`TerminalView`、`TerminalKeyBar`、`FilesView`、`RemoteHostsView`、`shell.css`、`foundations.css`、`tailwind.config.js`、`navGroups.js`）
> **关联参考**：`AGENTS.md`、`docs/ui/design/mobile-ui-interaction-design-and-refactor-plan.md`

---

## 1. 调研基线与版本一致性核查

| 维度 | 核查结果 | 说明 |
| :--- | :--- | :--- |
| **代码仓库基线** | `HEAD = 53a1ebc` + 当前工作区未提交的前端/插件修改 | 静态分析直接基于工作区 `src/LinuxWebTool.WebHost/wwwroot/app/` |
| **运行态与构建产物一致性** | 纯原生 ESM + 本地 `vendor/tailwind.js`（Play CDN 零构建） | 开发实例 `http://10.126.1.70:5271/` 已通过 `deploy-remote.ps1 -FrontendOnly` 同步本地 `wwwroot/`，运行态与本地源码一致 |
| **取证方式** | 4 张实拍截图（桌面端远程主机页 + 移动端终端页/导航抽屉/文件页）+ 全量源码静态扫描 + CSS 规范推演 | 零凭据泄露；内置浏览器访问开发实例触发 `#/login` 重定向，按安全红线未绕过鉴权，故所有运行时现象以用户提供的 4 张真实截图与源码 1:1 对照验证 |
| **证据缺口说明** | 未在真机 iOS Safari 实测 `visualViewport` 软键盘弹起态的高度抖动 | 软键盘弹起时的 `--kb-inset` 行为需在 P0 实施后于真机（Android Chrome + iOS Safari）补测 |

---

## 2. 问题一：桌面端页面与导航栏存在什么问题？（图 1 实证）

### 2.1 导航栏问题

| 编号 | 症状（图 1 可见 / 交互可复现） | 直接原因（代码定位） | 根因与影响 |
| :--- | :--- | :--- | :--- |
| **D-NAV-1** | 页面向下滚动后，顶部导航栏**无法吸顶**（随页面滚出视口） | `AppLayout.js:171` 根容器声明 `overflow-x-hidden`，`AppLayout.js:172` 顶栏声明 `sticky top-0` | **CSS Overflow 规范机制**：对元素设置 `overflow-x: hidden` 会强制将其 `overflow-y` 计算值变为 `auto`，从而形成独立滚动容器并截断 `position: sticky` 的视口粘性锚定。桌面端与移动端同时受影响（亦是图 3 顶部 56px 空隙的直接诱因）。 |
| **D-NAV-2** | 顶栏右侧操作区按钮**高度参差不齐**：「快搜 K」明显高于相邻的「快捷」「设置」「主题」「退出」按钮 | `AppLayout.js:239`「快搜」按钮写了 `btn btn-xs hit-target min-h-[44px]`，未加响应式前缀；而相邻的 `PluginQuickDock`（line 245）、设置（line 254）、主题（line 257）、退出（line 260）均仅用 `btn-xs`（高度约 28px） | 移动端 44px 触控热区改造直接叠加到了桌面端通用类上，缺少 `md:min-h-0` 或 `h-8` 统一约束，破坏顶栏视觉基线对齐。 |
| **D-NAV-3** | 中等宽度桌面屏（768px–1024px）顶栏信息密度偏高 | `AppLayout.js:173` 在 `md` 断点一次性展开 5 组导航 + 右侧 6 个操作项 | 虽 `lg:inline` 隐藏了「快搜」文字与用户名，但仍建议统一按钮高度并在 `md` 断点收紧间距。 |

### 2.2 桌面端页面布局问题（以图 1 远程主机管理页为例）

- **筛选栏视觉割裂**（`RemoteHostsView.js:994-1013`）：外层使用 `flex-col sm:flex-row items-center justify-between`，左侧「协议过滤」下拉框固定 `w-36`，右侧搜索框固定 `sm:w-80`。在宽屏（1280px+）下，两者被 `justify-between` 推向两端，中间出现大块无意义留白，且搜索框缺乏 `flex-1 max-w-md` 弹性感。
- **页头徽章与操作区层级松散**（`RemoteHostsView.js:970-991`）：`多协议纳管` 徽章嵌在 `PageHeader` 内，而「刷新」「+ 添加远程主机」放在外层兄弟 `div` 中，导致三者在视觉节奏上不统一。

---

## 3. 问题二：移动端导航栏为何上下存在间隙，且能滚动后面内容？（图 3 实证）

### 3.1 症状与根因分层拆解

观察图 3（移动端点击右上角 `...` 展开导航抽屉），存在 **4 个叠加失效机制**：

1. **顶部约 56px 透明空隙（露出底层系统监控页 `14.7%` / `2.4 GB / 3.8 GB` 卡片）**
   - **直接原因**：`AppLayout.js:269` 抽屉遮罩定位为 `fixed inset-x-0 top-14 bottom-0`（即固定从 `y = 56px` 开始，假设 `<header>` 始终吸顶在 `0..56px`）。
   - **根因**：`AppLayout.js:171` 根容器 `overflow-x-hidden` 破坏了 `AppLayout.js:172` `<header class="sticky top-0">` 的吸顶行为。用户在底层页面向下滚动后，`<header>` 已滚出视口，此时打开抽屉，`y = 0..56px` 区域完全没有任何遮罩或顶栏覆盖，底层内容直接裸露。
2. **底部间隙（菜单下方与底部 TabBar 之间露出模糊的底层内容）**
   - **直接原因**：
     - `AppLayout.js:272` 抽屉内容卡片限制 `max-h-[78vh]`，未填满剩余视口高度；
     - `AppLayout.js:269` 遮罩层海拔为 `z-nav`（`40`），与 `MobileTabBar`（`shell.css:195` `z-nav: 40`）完全相同，且 `MobileTabBar` 位于 DOM 更靠后位置（line 333 > line 267），因此底部导航栏反向压在抽屉遮罩之上。
3. **遮罩层几乎完全透明（仅剩模糊，无压暗遮罩）**
   - **直接原因**：`AppLayout.js:269` 使用了 **`bg-surface-sunken-strong`**。
   - **根因**：核查 `tailwind.config.js:10-17` 与 `tokens.semantic.css`，**`surface.sunken-strong` 令牌从未定义**（仅定义了 `surface.sunken` 和 `scrim.strong`）。Tailwind Play CDN 对未注册类名不生成任何 CSS，导致遮罩层 `background-color` 为 `transparent`。
4. **打开抽屉后依然能滚动后面页面内容**
   - **直接原因**：`mobileMenuOpen` 为 `true` 时，既未对 `html` 施加滚动锁定（未绑定 `data-fullscreen-overlay` 或等效 `data-scroll-lock`），抽屉容器也未声明 `overscroll-behavior: contain`。
   - **根因**：手指触摸顶部 56px 空隙、底部透明遮罩区域，或在抽屉内部滚到尽头产生 scroll-chaining 时，滚动事件直接穿透到底层 `html` 文档流。

### 3.2 故障树（FTA）还原现场

```mermaid
flowchart TD
    TOP["图3症状: 移动端导航抽屉上下存在空隙 + 背景穿透滚动"]
    TOP --> A["顶部 56px 露出底层卡片"]
    TOP --> B["底部露出模糊背景 + TabBar 压层"]
    TOP --> C["底层页面可被直接滚动"]

    A --> A1["AppLayout.js:171 根容器 overflow-x-hidden 破坏 header sticky"]
    A --> A2["AppLayout.js:269 遮罩硬编码 top-14 假设顶栏常驻"]

    B --> B1["AppLayout.js:272 菜单面板 max-h-78vh 未贴合视口"]
    B --> B2["AppLayout.js:269 使用未定义类 bg-surface-sunken-strong 导致背景透明"]
    B --> B3["遮罩 z-nav(40) == MobileTabBar z-nav(40) 且 DOM 在前"]

    C --> C1["打开抽屉未锁定 html 滚动"]
    C --> C2["抽屉滚动区缺少 overscroll-behavior: contain"]
```

### 3.3 实际 vs 预期行为判定表

| 场景维度 | 当前实际行为 | 预期正确行为 |
| :--- | :--- | :--- |
| 页面滚动后打开菜单 | 顶栏已滚走，`top-14` 上方露出 56px 底层页面 | 顶栏改用 `overflow-x-clip` 恢复真吸顶；或抽屉改用 `<Teleport to="body">` + `fixed inset-0 z-sheet` 自带关闭头部，完全覆盖视口 |
| 遮罩背景色 | `bg-surface-sunken-strong` 无效 → 透明 | 使用已注册的语义类 `bg-scrim-strong`（暗/亮主题自适应压暗） |
| 抽屉层级与底部栏关系 | 遮罩 `z-nav` 被 `MobileTabBar` 盖住 | 抽屉提升至 `z-sheet`（85），高于 `z-nav`（40）与 `z-fab`（41） |
| 手指在遮罩或菜单边缘滑动 | 底层页面跟随滚动 | 抽屉打开时通过 `html:has([data-scroll-lock="true"])` 锁定宿主滚动，且抽屉内部声明 `overscroll-behavior: contain` |

---

## 4. 问题三：移动端界面设计存在哪些问题？能否优化？（图 2、图 3、图 4 实证）

### 4.1 严重交互缺陷（P0 — 直接阻断操作）

1. **终端软键栏被底部导航栏腰斩（图 2 实证）**
   - **代码定位**：`shell.css:95-100` `.terminal-keybar` 为 `position: fixed; bottom: calc(var(--kb-inset, 0px) + env(safe-area-inset-bottom, 0px)); z-index: var(--z-nav);`；`shell.css:190-198` `.mobile-tabbar` 为 `position: fixed; bottom: 0; height: calc(var(--tabbar-height) + env(safe-area-inset-bottom, 0px)); z-index: var(--z-nav);`。
   - **失效机制**：软键盘未弹起时 `--kb-inset = 0px`，两者在 `bottom: 0` 完全重合且同为 `z-nav`，`MobileTabBar` 在 DOM 靠后，直接遮盖软键栏第二行按键（图 2 底部可见第二行键帽被切成一半，无法点击）。
   - **优化方案**：
     - 方案 A（推荐，与原生终端 App 一致）：当终端页激活且软键栏显示时，软键盘收起态将 `.terminal-keybar` 的 `bottom` 抬升至 `calc(var(--tabbar-height) + env(safe-area-inset-bottom, 0px))`（软键盘弹起 `--kb-inset > 0` 时自动压回 `--kb-inset` 贴合键盘顶缘，且 `z-index` 提至 `z-fab` 或 `z-overlay`）；
     - 方案 B（更沉浸）：终端页属于全屏工作区，移动端可参考 Termux / Blink Shell，进入终端页或点击终端输入区时自动收起 `MobileTabBar`，释放 64px 垂直空间。

2. **工具栏横向溢出被 `<main class="overflow-x-hidden">` 静默裁切（图 2、图 4 实证）**
   - **图 2（终端页 `TerminalView.js:788`）**：`<div class="flex items-center gap-1.5 flex-wrap shrink-0">` 同时声明了 `flex-wrap` 与 `shrink-0`。在父级 `flex-wrap` 容器内，`shrink-0` 阻止子容器收缩，导致按钮组按单行 `max-content` 宽度撑出 390px 视口，「清屏」被拦腰截断，「重连」「全屏」彻底不可见。
   - **图 4（文件管理页 `FilesView.js:523`）**：页头容器 `<div class="flex items-center gap-2">` 缺少 `flex-wrap`，导致 `<PageHeader title="文件管理器">`（`flex-1 min-w-0`）被右侧两个 `shrink-0` 按钮组挤压到 0px（标题完全消失），同时「打包当前目录」被右边界截断。

### 4.2 移动端信息架构与视觉体验问题（P1 / P2）

| 编号 | 现象（截图实证） | 代码定位 | 优化方向 |
| :--- | :--- | :--- | :--- |
| **M-UX-1** | **移动端顶栏中间完全空白，缺乏位置感**（图 2、图 4） | `AppLayout.js:177` 仅在 `sm:inline` 显示 `LinuxWebTool`，`< 640px` 只剩左上角图标 | 移动端顶栏中间展示**当前路由页面标题**（由路由 `meta.title` 驱动），同时在子页面可复用统一顶栏标题，减少正文区重复占位。 |
| **M-UX-2** | **终端页移动端首屏信噪比极低**（图 2） | `TerminalView.js:735-862` 在终端画布上方堆叠了 4 层区块（Tab 栏 + 操作栏 + 3 行环境说明卡片 + 7 个快捷指令芯片），占去 ~55% 屏高 | 移动端默认将「终端环境说明」折叠为状态徽章（异常时才展开），「快捷指令」改为单行横向滑动胶囊（`overflow-x-auto flex-nowrap`），「操作按钮组」高频留 2–3 个、低频收纳进「更多」`ActionSheet`，把 65%+ 高度还给 PTY 画布。 |
| **M-UX-3** | **文件管理根目录双斜杠 `/ /` 与 FAB 遮挡表格**（图 4） | `FilesView.js:581-584` 根目录 `crumb.name === '/'` 仍前置 `<span>/</span>`；`FilesView.js:595` 表格 `min-w-[48rem]` 隐藏右侧操作列，右下角 `+` FAB 覆盖时间列 | 根目录面包屑去重；移动端文件列表改为**紧凑双行卡片列表**（左图标 + 文件名/大小时间 + 右侧 `...` 触发已有 `ActionSheetHost`），底部增加 `pb-20` 避免 FAB 遮挡最后一行。 |
| **M-UX-4** | **底部导航归属心智割裂**（图 4） | `navGroups.js:79-85` 将 `/files` 归在「终端」Tab 的 `matches` 中，导致用户在文件管理页看到底部高亮的是「终端」 | 移动端底部导航保持 4–5 个一级目的地时，文件管理作为高频核心功能建议独立或归入「文件/存储」，避免「在文件页高亮终端」的反直觉映射。 |
| **M-UX-5** | **移动端抽屉内缺少主题切换入口**（图 3） | `AppLayout.js:257` 主题切换按钮为 `hidden md:inline-flex`，而 line 315-324 的移动端抽屉底部仅收纳了「修改密码」和「退出登录」 | 在移动端抽屉底部账号操作区补齐「浅色/深色主题切换」入口。 |

---

## 5. 按失效机制横向排查全站同类隐患

通过全量静态扫描 `src/LinuxWebTool.WebHost/wwwroot/app/`（排除 `vendor/`），确认同类失效模式在全站的分布如下：

| 失效机制 | 命中数量 | 涉及位置 | 风险等级 |
| :--- | :--- | :--- | :--- |
| **1. `overflow-x-hidden` 破坏 `sticky` 吸顶** | 1 处（影响全站所有页面） | `components/AppLayout.js:171` | **P0** |
| **2. 未定义语义类 `bg-surface-sunken-strong`** | **6 处** | `AppLayout.js:269`、`DockerExecModal.js:164`、`RemoteHostsView.js:1492,1689`、`WorkflowsView.js:915,1024` | **P0** |
| **3. `flex-wrap` 与 `shrink-0` 混用导致窄屏裁切** | **6 处** | `TerminalView.js:788`、`PluginsView.js:585,615,763,795`、`PluginConfigDrawer.js:277` | **P0** |
| **4. 桌面端按钮误带无断点 `min-h-[44px]`** | **13 处**（2 文件） | `AppLayout.js:239`、`PluginInspectorSheet.js`（12 处，移动端 sheet 需确认是否仅限窄屏） | **P1** |
| **5. 移动端强制宽表 `min-w-[40rem..62rem]`** | **28 处**（16 文件） | `FilesView`、`HistoryView`、`LogsView`、`SchedulesView`、`SmbMountsView`、`TranscodeView`、`BackupSyncView`、`GatewayView`、`ApiKeysView`、`DockerSubmodule`、`SambaSubmodule`、`SystemdSubmodule` 等 | **P2** |

---

## 6. 基础设施复用评估与业界主流方案对比

- **现有基础设施完全可复用，无需引入任何新第三方库**：
  - 项目已有 `ActionSheetHost.js`（底部操作表）、`PageHeader.js`、`MobileTabBar.js`、`tokens.primitive.css` 海拔体系（`--z-nav: 40` / `--z-fab: 41` / `--z-overlay: 60` / `--z-sheet: 85`）以及刚落地的 `foundations.css` 全屏滚动锁机制（`html:has([data-fullscreen-overlay="true"])`），只需扩展为通用的 `data-scroll-lock="true"` 即可零 JS 泄漏地同时覆盖全屏视图与移动端抽屉。
  - CSS 原生 `overflow-x: clip`（Chrome 90+ / Firefox 81+ / Safari 16+，与项目已使用的 `:has()` 浏览器基线一致）可直接替代 `overflow-x-hidden`，在不创建滚动容器的前提下裁切横向溢出，彻底恢复 `position: sticky`。
- **业界主流方案对比**：

| 维度 | 业界主流（Material 3 / Cockpit / Termux Web） | 当前项目方案 | 建议演进 |
| :--- | :--- | :--- | :--- |
| 移动端抽屉遮罩 | 全屏 `fixed inset-0` + `z-sheet` + `overscroll-behavior: contain` + 宿主锁滚 | `top-14` + `z-nav` + 无效背景类 + 未锁滚 | 对齐主流：`<Teleport to="body">` 全屏遮罩 + 顶栏 `overflow-x-clip` |
| 移动端终端软键栏 | 贴合在底部 TabBar 上方，或进入终端时隐藏底部 TabBar | 与 TabBar 同在 `bottom: 0` 重叠 | 软键栏 `bottom` 感知 `--tabbar-height` 与 `--kb-inset` 互斥切换 |
| 移动端宽表格 | `< 768px` 切换为双行列表/卡片 + 行末 `ActionSheet` | 28 张表统一 `min-w-[48..62rem]` 横滑 | 高频页（文件/插件/历史）优先卡片化，其余低频运维表保留横滑并加滚动渐变提示 |

### 6.1 单套代码与样式维护边界评估（避免双套样式分裂）

- **现状结论**：当前移动端设计**并未**与桌面端独立成两套样式或两套页面，全站仍遵循**单套设计令牌 + 单套业务视图**：
  - **单套共享（90%+）**：`tokens.primitive.css`、`tokens.semantic.css`、`foundations.css`、`components.css`、全部 `views/*.js` 业务视图以及 `navGroups.js` 导航元数据均只有一份，通过 Tailwind 响应式断点（`sm:` / `md:` / `lg:`）适配，不存在 `mobile.css` 或 `views/mobile/`。
  - **仅外壳交互组件差异化**：仅在 `shell.css` 及少数外壳组件（`MobileTabBar.js`、`TerminalKeyBar.js`、`ActionSheetHost.js`、`.fab`）上补充了触屏平台交互。
- **双端互相干扰的真正原因**：并非因为“维护两套样式”，而是**在单套模板中打移动端补丁时缺少断点隔离与布局契约**——例如无断点手写 `min-h-[44px]` 撑歪桌面顶栏、新增 `MobileTabBar` 与 `.terminal-keybar` 抢占 `bottom: 0`、桌面单行工具栏未加 `flex-wrap min-w-0` 导致移动端裁切。
- **长期防分裂演进约束**：
  1. **严禁拆分两套 CSS / 两套页面**：坚持单套语义令牌与单套业务组件，列表页移动端卡片化在同一组件内通过 `md:hidden` / `hidden md:table` 共享同一份数据与事件处理器，不复制业务逻辑。
  2. **平台尺寸差异收口到原子类与 CSS 变量**：触控热区统一收口至 `.hit-target` 在 `@media (max-width: 767px)` 下生效（桌面端自动保持紧凑，禁止在模板中到处手写无断点的 `min-h-[44px]`）；底部固定组件统一通过 `--tabbar-height` 与 `--kb-inset` 协调，不硬编码 `bottom: 0` 抢层。
  3. **门禁兜底边界**：配合 §8 中的 4 条门禁，在单套维护成本下同时保障桌面端效率与移动端可用性。

---

## 7. 分期修复方案、验收标准与回退方式

### Phase 0（P0 止损，最小必要改动，预计 0.5 天）
1. `AppLayout.js:171`：`overflow-x-hidden` → `overflow-x-clip`，恢复全站顶栏 `sticky` 吸顶。
2. `AppLayout.js:239` 与 `components.css`：将 44px 触控热区收口到 `.hit-target` 的 `@media (max-width: 767px)`，并移除快搜按钮上无断点的 `min-h-[44px]`（或改为 `min-h-[44px] md:min-h-0`），修复桌面顶栏按钮高度错位。
3. `AppLayout.js:267-326`：移动端抽屉改为 `<Teleport to="body">` + `fixed inset-0 z-sheet bg-scrim-strong backdrop-blur-sm` + `data-scroll-lock="true"`，内层面板带关闭头与 `overscroll-behavior: contain`，并在抽屉底部补齐主题切换按钮；同步将全站其余 5 处 `bg-surface-sunken-strong` 替换为已注册的 `bg-scrim-strong` 或 `bg-surface-sunken`。
4. `foundations.css`：将现有 `html:has([data-fullscreen-overlay="true"])` 扩展支持 `[data-scroll-lock="true"]`。
5. `shell.css:99`：`.terminal-keybar` 的 `bottom` 改为 `calc(max(var(--kb-inset, 0px), var(--tabbar-height)) + env(safe-area-inset-bottom, 0px))`（或在终端全屏态 `--tabbar-height: 0px`），并将 `z-index` 设为 `var(--z-fab)`，彻底消除与 `MobileTabBar` 重叠。
6. `TerminalView.js:788` 与其余 5 处：移除 `flex-wrap` 容器上的 `shrink-0`（改为 `min-w-0 max-w-full`）；`FilesView.js:523` 补齐 `flex-wrap` 并修复根目录面包屑双斜杠。

### Phase 1（P1 移动端结构优化，预计 1 天）
1. 移动端顶栏中间展示当前路由标题；终端页移动端默认折叠环境说明卡片、快捷指令改单行横滑、次要按钮收纳至 `ActionSheet`。
2. `RemoteHostsView.js` 筛选栏搜索框改为 `flex-1 max-w-md`，优化桌面端留白比例。
3. 核查并调整 `PRIMARY_TABS` 的 `/files` 归属，消除「文件页高亮终端」的心智错位。

### Phase 2（P2 移动端高频列表卡片化，按需迭代）
- 优先改造 `FilesView`、`HistoryView`、`LogsView` 在 `< 768px` 下的列表呈现为紧凑双行卡片 + `ActionSheet`，消除 FAB 遮挡与 2.6 屏横向滚动。

### 验收标准（定量）
- **桌面端（1440×900）**：滚动任意长页面 500px 后，`header.getBoundingClientRect().top === 0`；顶栏右侧所有按钮高度偏差 `≤ 2px`。
- **移动端抽屉（390×844）**：向下滚动 300px 后打开菜单，遮罩 `top === 0` 且 `bottom === 844`，`getComputedStyle(backdrop).backgroundColor !== 'rgba(0, 0, 0, 0)'`，滚动抽屉时 `window.scrollY` 变化为 `0`。
- **移动端终端与文件页（390×844）**：`.terminal-keybar` 的 `bottom <= MobileTabBar.top`（零像素重叠）；所有顶部工具栏按钮 `right <= 390`（零裁切）；`document.documentElement.scrollWidth <= 390`。

### 回退方式
- 前端为零构建静态资源，回退仅需 `git checkout -- src/LinuxWebTool.WebHost/wwwroot/` 并执行 `powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -FrontendOnly`（4–5 秒零停机恢复）。

---

## 8. 防回归门禁设计（针对本次 4 类失效机制）

建议在 `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 及 `tests/frontend/` 中新增以下 4 条自动化门禁（均附正负例单元测试）：

| 门禁编号 | 拦截目标 | 正例（通过） | 负例（拦截） |
| :--- | :--- | :--- | :--- |
| **`FE-STICKY-ANCESTOR-OVERFLOW`** | 同一布局组件内同时存在 `sticky` 与 `overflow-x-hidden` 祖先 | `<div class="min-h-screen overflow-x-clip"><header class="sticky top-0">` | `<div class="min-h-screen overflow-x-hidden"><header class="sticky top-0">` |
| **`FE-TAILWIND-SEMANTIC-BG`** | 扫描所有 `bg-surface-*` / `bg-scrim*` 类名，校验是否在 `tailwind.config.js` 的 `colors` 注册表中真实存在 | `bg-scrim-strong`、`bg-surface-sunken`、`bg-surface-1/95` | `bg-surface-sunken-strong`（未注册，运行时静默透明） |
| **`FE-FLEX-WRAP-NO-SHRINK0`** | 禁止同一元素同时声明 `flex-wrap` 与 `shrink-0`（未配 `w-full`/`max-w-full`） | `class="flex items-center gap-1.5 flex-wrap min-w-0"` | `class="flex items-center gap-1.5 flex-wrap shrink-0"` |
| **`FE-MOBILE-FIXED-BOTTOM-STACK`** | 校验 `shell.css` 中 `.terminal-keybar` 的 `bottom` 必须显式计入 `--tabbar-height`（或由独立开关与 `.mobile-tabbar` 互斥），防止两者在 `bottom: 0` 重叠 | `bottom: calc(max(var(--kb-inset, 0px), var(--tabbar-height)) + env(safe-area-inset-bottom, 0px));` | `bottom: calc(var(--kb-inset, 0px) + env(safe-area-inset-bottom, 0px));` |
