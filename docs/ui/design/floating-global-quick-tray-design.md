# 悬浮按钮容器「全局快捷托盘」可行性调研与可扩展架构方案

> 调研日期：2026-12-19
> 范围：纯架构调研、基础设施复用盘点、第三方库与业界主流方案对比、可扩展方案设计；本文档不包含源码改动。
> 结论均基于已读取的仓库源码与现行门禁约束。

---

## 1. 结论摘要

1. **完全可行，且基础设施已具备约 80%**。仓库已拥有成熟的**唯一悬浮坞宿主** [FloatingActionDock.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js)、**响应式动作注册表** [floatingActions.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/store/floatingActions.js)、**桌面端拖拽与碰撞协调器** [floatingCollision.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/floatingCollision.js) 以及**已落地的「工作区托盘」最小化范式** [workbenchTray.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/store/workbenchTray.js) / [WorkbenchTrayPopover.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/WorkbenchTrayPopover.js)。
2. **推荐「复用现有底座 + 轻量全局快捷托盘扩展」方案，不引入第三方窗口/布局库**（不引入 `dockview`、`WinBox.js`、`Floating UI` / `Radix`）。原因：当前前端为**零构建 Vanilla ESM**（无打包器）且已有 `frontend-gate.cjs` 严格门禁（`FE-STORAGE`、`FE-POPOVER-TELEPORT`、400 行模块预算、`FE-IFRAME-DRAG-GUARD`、移动端 44px 触控与右键屏蔽）。
3. **关键设计边界（避免破坏已有能力）**：
   - 将 **「最小化托盘（Global Quick Tray）」** 作为 `FloatingActionDock` 内的一等可扩展动作项（`id: 'global-tray'`），**与现有 `workbench-tray`（插件工作台保活托盘）正交共存，或作为同一托盘的分区视图**——推荐 **Phase 1 做「统一全局快捷托盘」分区聚合**（`快捷工具` 分区：AI 助手 / 终端 / 文件管理 + 扩展槽；`保活工作台` 分区：条件展示或继续复用 `workbenchTray` 数据源）。
   - **「全局访问」与「页面态保活」必须区分**：
     - **AI 助手**：本身已是顶层单例面板 [AssistantPanel.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanel.js)（挂载于 `AppLayout` 之外的 `Teleport to="body"`，状态常驻内存），只需把其入口收拢进全局托盘，**可立即实现零重载打开/收起 + 状态红点/运行态徽标透传**。
     - **终端 / 文件管理**：当前是 `KeepAlive` 路由视图（[TerminalView.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/views/TerminalView.js) / [FilesView.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js)），且 [AppLayout.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/AppLayout.js) 已开启 `<KeepAlive :max="16">`。因此推荐**分阶段落地**：
       - **Phase 1（低风险，立即可用）**：全局托盘容器 + 注册表 `globalTray.js` + 置入「AI 助手（原位打开/最小化） / 终端（路由直达并复用 `terminalLocation` 目录记忆）/ 文件管理（路由直达并复用 `terminalLocation` 目录联动）」，保留 `FilesTerminalSwitcher` 在 `/files` 与 `/terminal` 之间双向联动能力或并入托盘。
       - **Phase 2（增强，按需选做）**：提供「**迷你浮窗/底部抽屉模式（Overlay Mode）**」——在不离开当前页面（例如查看插件或系统监控）的情况下，原地弹出终端/文件管理浮层（仍复用 `TerminalView` / `FilesView` 或其轻量包装，需解决 xterm `ResizeObserver`、KeepAlive 实例唯一性与 `z-index` 层级）。
4. **必须同步关注的一处既有门禁现状**：`tests/frontend/floating-dock.test.mjs` 的 `DOCK-13` 仍断言 `index.html` 中有 `5` 个 `design-system/*.css?v=...` 链接，但当前因新增 `video-player.css` 实际为 `6` 个（其余 22/23 项 `floating-dock` 与 `workbench-tray` 测试均通过）。落地时需同步处理该断言。

---

## 2. 现有基础设施盘点与复用评估

| 现有模块 | 路径 | 当前职责 | 可复用程度 |
| :--- | :--- | :--- | :--- |
| 唯一悬浮坞宿主 | [FloatingActionDock.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js) | 桌面端垂直堆叠 + 拖拽；移动端单按钮直触 / 多项 Speed-Dial；统一右键/长按屏蔽、Esc/外点收起、徽标点与 `badgeCount` 渲染、`data-floating-dock`/`data-assistant-fab` 截图排除 | **100% 复用**（托盘触发按钮本身作为普通 action 注册进 dock，零独立固定 DOM） |
| 悬浮动作注册表 | [floatingActions.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/store/floatingActions.js) | 幂等注册/覆盖/token 防误删、`priority`/`order`/`pinBottom`/`shortcut`/`route`/`mobileOnly`/`desktopOnly`/`badgeCount`/`badgeDotClass`、响应式排序 | **100% 复用**（若引入 `group`/`tray` 元数据只需极小增量扩展，或独立建 `globalTray.js` 保持职责纯粹） |
| 碰撞协调与拖拽 | [floatingCollision.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/floatingCollision.js) / [useFloatingDrag.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/composables/useFloatingDrag.js) | 桌面端 `translate3d` 防重叠、视口安全边距夹紧、iframe `pointer-events-none` 防吞事件 | **100% 复用**（托盘按钮随 dock 整体拖动，不新增第二套拖拽） |
| 最小化托盘范式 | [workbenchTray.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/store/workbenchTray.js) / [WorkbenchTrayPopover.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/WorkbenchTrayPopover.js) | `Teleport to="body"`、`role="dialog" aria-modal="true"`、桌面右下浮层 / 移动端底部抽屉、`@click.self` + Esc + 焦点回落、CSS `.workspace-tray-*` 样式 | **直接借鉴样式与交互契约**（可抽取公共 Popover 壳或复用 `.workspace-tray-panel` 令牌） |
| AI 助手面板 | [AssistantPanel.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanel.js) / [AssistantPanelLayout.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelLayout.js) | 顶层单例、`float`/`dock`/`fullscreen` 三态布局、运行/离线状态点（`assistantBadgeDotClass`）、已注册 `id: 'ui-assistant'` | **高度可复用**（只需对外暴露 `open`/`toggle`/`status` 控制钩子或移交托盘注册） |
| 文件↔终端联动 | [FilesTerminalSwitcher.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/FilesTerminalSwitcher.js) / [terminalLocation.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/store/terminalLocation.js) | 在 `/files` 与 `/terminal` 间双向携带 `cwd`/`path`/`target` 与递增 `open` nonce | **高度可复用**（作为托盘内「终端」「文件管理」项的跳转/目录同步策略） |
| 路由与保活 | [AppLayout.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/AppLayout.js) / [router/index.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/router/index.js) | `<KeepAlive :max="16">` 已缓存 `/files`、`/terminal`、`/plugins`、`/system`、`/services` 等核心视图 | **直接复用**（Phase 1 切页秒回，无需额外保活容器） |
| 全局命令面板 | [CommandPalette.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/CommandPalette.js) | `Ctrl+K` 搜索插件与路由、`useLowHeightNavDock` 低高度移动端入口 | **可联动**（托盘底部或快捷区可提供「全局快搜」入口） |
| 图标注册表 | [icons.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/icons.js) | 已含 `bot`、`terminal`、`folder`、`tray`、`minimize`、`maximize`、`search`、`close`、`layers` | **零新增依赖** |

### 当前悬浮坞已注册的动作清单（真实扫描结果）

| id | 注册来源 | 桌面可见 | 移动可见 | 优先级/位置 | 说明 |
| :--- | :--- | :---: | :---: | :--- | :--- |
| `ui-assistant` | `AssistantPanel.js` | 是（面板关闭时） | 是（面板关闭时） | `priority: 15, order: 5` | AI 助手入口，带运行/离线红点 |
| `workbench-tray` | `workbenchTray.js` | 仅 `minimizedCount > 0` | 仅 `minimizedCount > 0` | `priority: 14, order: 30` | 插件工作台保活托盘 |
| `page-fab:<path>` | `Fab.js`（Plugins/Files/RemoteHosts） | 否（`mobileOnly: true`） | 是（对应页面） | `priority: 10, order: 10` | 页面主新建动作 |
| `files-terminal-switcher` | `FilesTerminalSwitcher.js` | 是（仅 `/files` `/terminal`） | 是（仅 `/files` `/terminal`） | `priority: 5, order: 50` | 文件↔终端双向切换 |
| `low-height-search` / `low-height-nav` | `useLowHeightNavDock.js` | 否 | 仅高度 ≤700px | `pinBottom: true` | 低高视口快搜/菜单导航 |

**现状痛点**：
1. 桌面端若后续再把「终端」「文件管理」「AI 助手」全平铺进 `FloatingActionDock`，右下角垂直按钮柱会拉长到 **4~6 颗圆形按钮**，遮挡表格操作列且缺少文字标签辨识度；
2. 移动端若平铺多项，Speed-Dial 菜单会混杂「**当前页面动作**（如新建插件）」与「**全局常驻工具**（AI 助手/终端/文件/工作台托盘）」，层次不清；
3. `ui-assistant` 与 `workbench-tray` 各自独立管理显隐和弹层，缺少一个**统一的、可扩展的「全局快捷托盘」注册契约**（后续插件、日志监视器、任务队列、远程主机快连等无法声明式接入）。

---

## 3. 第三方库评估与业界主流方案对比

### 3.1 第三方库复用评估（适配 LWT 零构建 Vanilla ESM + 安全门禁）

| 候选方案 | 定位 | 与 LWT 兼容性 | 引入代价 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **自研复用现有 Dock + Tray 体系** | `globalTray.js` 注册表 + `GlobalTrayPopover.js` | **原生兼容**：零构建 ESM、复用 `AppIcon`/`Teleport`/设计令牌/`floatingCollision`、满足 400 行预算与全部门禁 | 极低（约 2 个 ≤250 行新模块 + 小量 CSS） | **强烈推荐（主方案）** |
| **Floating UI (`@floating-ui/dom`)** | Popover 智能定位/翻转/防越界 | 需引入 vendored ESM 包；但托盘是固定锚点（桌面右下/移动底部抽屉），无需复杂动态参照元素跟踪 | 低~中（增加静态资源与版本维护） | 不需要（除非未来做自由锚点级联子菜单） |
| **WinBox.js** | 桌面式自由拖拽/缩放/最小化悬浮窗口 | 零依赖可 vendoring，但与现有 `useAssistantPanelLayout`（浮窗/dock/全屏）和 `WorkbenchTrayHost`（保活 iframe）形成**双套窗口管理器**，移动端体验差 | 高（样式覆写、z-index/ARIA/焦点管理冲突） | **不推荐**（仅 Phase 2 若明确需要桌面多窗口并发终端时再局部评估） |
| **dockview** | VS Code 式分屏/拖拽停靠工作台 | 面向完整 IDE 布局，体量大、主要面向 React/构建管线；与 LWT 路由驱动多页架构冲突 | 极高 | **不推荐** |
| **Radix UI / Headless UI** | 无障碍 Popover/Dialog 原语 | 绑定 React/特定框架构建，不符合纯原生 Vue 3 ESM 约束 | 极高 | **不推荐** |

### 3.2 业界主流全局快捷托盘 / 面板方案对比

| 产品/形态 | 核心交互 | 状态/保活策略 | 扩展机制 | 可借鉴点 |
| :--- | :--- | :--- | :--- | :--- |
| **VS Code（Bottom Panel + Status Bar / Secondary Sidebar）** | 固定快捷入口切出终端/输出/AI Chat，支持最大化/停靠/最小化，后台状态徽标持续可见 | 面板视图状态与 DOM 常驻，切换不丢会话 | `contributes.viewsContainers` 声明式注册 | **统一注册契约**（id/icon/label/badge/order/action）与**状态指示透传** |
| **macOS Dock / Windows 任务栏托盘（System Tray / Overflow）** | 常驻核心项（少量固定）+ 折叠溢出处（Tray Popover）展示后台最小化窗口与系统工具 | 最小化只隐藏视图，托盘角标汇总运行/提醒数量 | 应用/后台服务自动挂载到托盘区 | **“核心直达 + 托盘收纳 + 徽标聚合”**：托盘本身在悬浮坞里只占 1 颗按钮 |
| **Intercom / Linear / Raycast Quick Launcher** | 右下角单颗触发球（或快捷键）呼出分组弹层，上半区常用工具，下半区后台/最近会话 | 弹出层轻量，关闭即失焦，支持 Esc 与外点关闭 | 插件/动作注册表动态渲染 | **桌面紧凑浮层 + 移动端底部抽屉**，带简短副标题和键盘快捷键提示 |
| **1Panel / 宝塔 / Cockpit 运维面板** | 全局悬浮球/侧栏快开终端、文件管理、任务进度或助手，跨页面保持操作上下文 | 终端会话在后端持久化，前端重连/复用或路由保活 | 菜单/工具栏插件化 | **「带着当前上下文跳终端/文件」**（如保留 `terminalLocation` 目录记忆） |

**综合最佳实践**：
- **不要把所有全局工具都堆成 FloatingActionDock 上的一排独立圆形按钮**；
- 在 `FloatingActionDock` 中只放一个 **「全局托盘（`global-tray`）」** 入口按钮（桌面端可与 `ui-assistant` 形成极简 1~2 颗形态，或把 AI 助手也收进托盘只保留 **1 颗托盘触发球 + 可选页面主按钮**）；
- 托盘内部按**语义分区**展示：「**快捷工具**」（AI 助手 / 终端 / 文件管理 + 未来扩展）、「**后台工作区**」（复用 `workbenchTray` 已最小化条目，零重载恢复）、「**全局快捷**」（如 `Ctrl+K` 全局快搜，可选）。

---

## 4. 推荐架构设计（基于现有基础设施最小增量扩展）

### 4.1 架构分层图

```mermaid
flowchart TB
  subgraph Dock["FloatingActionDock（唯一右下角悬浮宿主）"]
    Trigger["触发项: global-tray\n(聚合徽标角标/状态点)"]
    PageFab["页面主动作: Fab\n(仅移动端当前页)"]
    LowHeight["低高视口: 快搜/菜单\n(pinBottom)"]
  end

  subgraph Store["全局托盘注册表 store/globalTray.js"]
    Builtin["内置项\n• assistant (AI 助手)\n• terminal (Web 终端)\n• files (文件管理)"]
    Ext["可扩展槽\nregisterGlobalTrayItem()\n(插件/任务/日志/快连...)"]
    WB["保活工作区源\n(直接消费 workbenchTray)"]
  end

  subgraph UI["GlobalTrayPopover.js (Teleport to body)"]
    SecTools["快捷工具区\n(卡片/列表 + 状态徽标 + 副标题)"]
    SecWB["已最小化工作区区\n(复用 restore/close/closeAll)"]
    SecFooter["底部辅助\n(全局快搜 / 视图切换提示)"]
  end

  Builtin --> Store
  Ext --> Store
  WB --> UI
  Store --> Trigger
  Store --> UI
  Trigger -->|"点击/快捷键"| UI
```

### 4.2 核心模块拆分（均控制在 ≤300 行，严格满足 400 行预算）

1. **`src/LinuxWebTool.WebHost/wwwroot/app/store/globalTray.js`**（新建，纯状态与注册表，零 DOM）：
   - 对外 API（与 `floatingActions.js` 风格完全一致，含幂等 token 保护）：
     - `registerGlobalTrayItem(descriptor)` → 返回幂等 `unregister()`
     - `unregisterGlobalTrayItem(id)`
     - `updateGlobalTrayItem(id, patch)`
     - `useGlobalTrayItems()` / `listGlobalTrayItems(section)`
     - `globalTrayOpen`（`computed` 读写）/ `openGlobalTray()` / `closeGlobalTray()` / `toggleGlobalTray()`
     - `useGlobalTrayRegistration(descriptorOrFactory)`（自动 `onScopeDispose` 清理）
   - **标准化 `descriptor` 字段**：
     ```js
     {
       id: 'assistant' | 'terminal' | 'files' | '<plugin-or-feature-id>',
       label: 'AI 助手',               // 主文案
       description: '页面协助与操作',   // 副文案（可选）
       icon: 'bot',                    // 复用 icons.js 注册名
       section: 'tools',               // 'tools' | 'workspace' | 'system'（可扩展）
       priority: 100,                  // 高者在前
       order: 10,                      // 同优先级升序
       visible: true | (ctx) => bool,  // 动态显隐
       disabled: false,
       badgeCount: 0 | () => number,   // 如后台终端数 / 最小化工作区数 / 未读通知
       badgeDotClass: '',              // 如运行中 bg-action animate-pulse / 离线 bg-danger
       active: false | () => boolean,  // 当前是否打开/处于该路由
       shortcutHint: '',               // 可选快捷键提示（如 Alt+A / Alt+T）
       onClick: (ctx) => void,         // { router, route, closeTray }
       keepTrayOpen: false,            // 点击后是否自动收起托盘（默认 false 即点击收起）
     }
     ```
   - **徽标聚合规则**（供 `FloatingActionDock` 上的 `global-tray` 触发按钮显示）：
     - `totalBadgeCount` = 所有可见项 `badgeCount` 之和 + `workbenchTray.minimizedCount`（若启用聚合）；
     - `aggregateDotClass` = 按严重度取最高：`bg-danger`（离线/错误）> `bg-action animate-pulse`（运行中/生成中）> `bg-warning`（待处理）> 空。

2. **`src/LinuxWebTool.WebHost/wwwroot/app/components/GlobalTrayPopover.js`**（新建，复用 `.workspace-tray-*` 样式体系）：
   - `Teleport to="body"`、`role="dialog"`、`aria-modal="true"`、`aria-label="全局快捷托盘"`、`data-global-tray="true"`、`data-assistant-fab="true"`（自动排除在 AI 助手截图/DOM 快照外）。
   - **双端自适应形态**：
     - 桌面端：右下角锚定悬浮面板（位于触发按钮上方，宽 `min(24rem, calc(100vw - 1.5rem))`，最大高度 `65dvh`）；
     - 移动端：底部弹出 Sheet（带轻遮罩、`@click.self` 关闭、`max-h-[78dvh]`、按钮保持 44px 热区与 `hit-target`）。
   - **交互细节**：
     - 支持 `Esc` 关闭、外点关闭（排除触发按钮与 `[data-floating-dock="true"]`）、关闭后焦点回落到触发按钮；
     - `快捷工具` 区采用**紧凑宫格或双列卡片**展示 AI 助手 / 终端 / 文件管理（扩展项自动追加）；
     - `后台工作区` 区**仅在 `workbenchTray.entries.length > 0` 时渲染**，直接复用现有 `restore` / `close` / `closeAll`（二段确认），避免出现两颗重复的“托盘”按钮；
     - 底部可放轻提示 + 可选「全局快搜 (`Ctrl+K`)」按钮。

3. **`src/LinuxWebTool.WebHost/wwwroot/app/components/GlobalTrayHost.js`**（新建，零 DOM 容器，挂载于 `AppLayout.js`）：
   - 注册唯一的 `global-tray` 入口到 `FloatingActionDock`；
   - 默认内置注册 3 个全局工具（也可通过开关/配置调整）：
     1. **AI 助手 (`assistant`)**：直接调用 `AssistantPanel` 暴露的全局开关方法（建议抽一个极小 `store/assistantPanelState.js` 或沿用事件/回调注入，避免循环依赖），状态点（运行中/离线）和面板展开态 `active` 实时同步；**不离开当前页面**。
     2. **终端 (`terminal`)**：跳转 `/terminal`；若当前在 `/files` 则自动携带 `cwd`/`target`（复用 `FilesTerminalSwitcher` 的路径与 `normalizeTerminalTarget` 逻辑），若已在 `/terminal` 则标注「当前」，并可显示活跃后台终端数角标（按需读取轻量缓存，避免额外轮询）；
     3. **文件管理 (`files`)**：跳转 `/files`；若当前在 `/terminal` 则自动携带 `terminalLocation.path` / `terminalLocation.target`（复用已有双向记忆），若已在 `/files` 则标注「当前」。
   - 监听 `router.afterEach` 更新当前态；`onBeforeUnmount` 统一注销。

4. **既有模块最小改动点**：
   - [AssistantPanel.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanel.js)：支持 `trayHosted` 或通过 `registerGlobalTrayItem({ id: 'assistant', ... })` 接入（保留 `AssistantPanelLayout` 三态布局完全不变）；**不在 `FloatingActionDock` 上重复放独立的 `ui-assistant` 按钮**（或保留配置项切换「独立直出 / 收纳进托盘」）。
   - [workbenchTray.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/store/workbenchTray.js)：`registerTrayFloatingAction` 可增加可选参数（如 `dockButton: false`），当由 `GlobalTrayHost` 聚合展示时不再在 dock 重复注册第二颗 `workbench-tray` 按钮，**零破坏已有单元测试**（默认 `true` 保持向后兼容）。
   - [FilesTerminalSwitcher.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/FilesTerminalSwitcher.js)：其路径/目标传递逻辑抽成纯函数（约 30 行），供托盘里的「终端」「文件管理」复用；避免在 dock 里同时出现重复切换按钮。
   - [AppLayout.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/AppLayout.js)：挂载 `<GlobalTrayHost v-if="!isPublic" />`（仅 1 行）。

---

## 5. 关键交互与门禁兼容性核查

| 维度 | 风险/约束 | 设计对策 |
| :--- | :--- | :--- |
| **与 `FloatingActionDock` 兼容** | `DOCK-03/04/09/13` 依赖现有 dock 行为与 `data-floating-dock` | 托盘触发按钮仅是注册进 `floatingActions` 的标准 action，不修改 dock 的拖拽、右键屏蔽、Speed-Dial 逻辑；所有按钮继续保留 `@contextmenu.prevent` |
| **移动端单手体验** | 移动端同时存在 `global-tray` 与页面 `<Fab>` 时会自动折叠为 Speed-Dial，再点一次才进托盘（变成“两级菜单”） | **建议策略**：移动端在无页面 `<Fab>` 时 `global-tray` 直接为 44px 单按钮直触弹出底部抽屉；有 `<Fab>` 时仍走 Speed-Dial，或允许长按/快捷手势直开托盘。待实施前确认交互偏好 |
| **UI 助手截图/快照污染** | 托盘弹层可能挡住页面元素或被助手识别为业务 DOM | 根容器与 Teleport 遮罩统一加 `data-assistant-fab="true"` 与 `data-global-tray="true"`（复用 [AssistantScreenshot.js](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantScreenshot.js) 排除规则） |
| **AI 助手打开时隐藏触发冲突** | 目前 `ui-assistant` 在面板打开时 `visible: () => !layout.open.value`；若改用 `global-tray`，用户仍需在助手打开时能切去终端/文件 | `global-tray` 始终可见（或在助手全屏态隐藏），在托盘内点击「AI 助手」执行 toggle（开/收），点击「终端/文件」可收起浮窗或保持并跳转 |
| **终端/文件状态保活（Phase 1 vs 2）** | Phase 1 切路由会离开当前页面视野，但 `<KeepAlive :max="16">` **已保留** DOM/筛选/滚动/xterm 会话 | Phase 1 满足“任意页面快速切换且不丢状态”；若要求“不离开当前监控/日志页，以浮窗弹出终端或文件管理”，走 Phase 2 轻量 Overlay（需独立处理 `z-index` 与 `TerminalView` 唯一实例挂载） |
| **存储与安全门禁 (`FE-STORAGE`)** | 不得在视图/组件直接读写 `localStorage` | 注册表为内存响应式态；若后续增加「用户自定义固定/排序托盘项」，统一经 `api/client.js` 读写 |
| **CSS 缓存版本 (`index.html`)** | 改动 `design-system/*.css` 需同步递增版本号 | 优先复用 `.workspace-tray-*` 现有样式类，或新增少量规则并同步递增 `index.html` 全部 `design-system/*.css?v=` 版本号，同时修正 `DOCK-13` 的链接数量断言（5 → 动态校验） |
| **模块体积限制 (`WT-08`)** | 非视图模块 ≤ 400 行 | `globalTray.js`（~160 行）、`GlobalTrayPopover.js`（~220 行）、`GlobalTrayHost.js`（~140 行）均远低于阈值 |

---

## 6. 分阶段落地建议与验收指标

### Phase 1（推荐优先实施：统一全局快捷托盘，低风险、零第三方依赖）
- 新增 `store/globalTray.js`、`components/GlobalTrayPopover.js`、`components/GlobalTrayHost.js`；
- 将 **AI 助手（原位切换浮窗/状态指示）**、**终端（复用目录记忆/智能切目录）**、**文件管理（复用目录记忆）** 注册进托盘；
- 聚合现有 **工作区托盘（`workbenchTray`）**，仅在有最小化工作台时显示分区，避免双托盘按钮；
- 保留可扩展 `registerGlobalTrayItem()` API，附简短接入示例注释，供未来插件中心/任务进度/远程主机等接入；
- 补充 `tests/frontend/global-tray.test.mjs`，覆盖注册/覆盖/幂等注销、分组排序、徽标聚合、三项内置工具跳转/开关、`workbenchTray` 聚合与 `Esc`/外点关闭，并修正 `floating-dock.test.mjs` 的 `DOCK-13` 版本号数量断言。

### Phase 2（可选增强：原地浮窗模式 + 用户自定义排序/插件扩展）
- **终端 / 文件管理原地迷你浮窗/底部抽屉**：不切换主路由即可在当前页呼出终端或浏览文件（需抽离 `TerminalPanel` / 解决与 `TerminalView` 的会话单例及 `ResizeObserver` 互斥，避免双 WS 连接）；
- **插件/功能声明式接入**：支持插件 manifest 或运行态通过 `registerGlobalTrayItem()` 注入快捷入口（例如“日志监视”“转码队列进度”“最近远程主机”）；
- **托盘个性化**：经 `api/client.js` 持久化固定/隐藏/排序，支持键盘快捷键直达（如 `Alt+A` / `Alt+T` / `Alt+F`）。

### Phase 1 验收标准
1. 在任意非登录页面（`/`、`/system`、`/plugins`、`/services`、`/gateway` 等）右下角悬浮坞点击托盘即可 1 步访问 **AI 助手 / 终端 / 文件管理**；
2. 点击 AI 助手原地打开/收起，生成中/离线状态点准确冒泡到托盘触发按钮；
3. 从 `/files` 或 `/terminal` 通过托盘互相切换时，完整保留并传递当前 `path/cwd` 与 `target`（`container`/`host`/`docker:*`）；
4. 存在最小化插件工作台时，托盘角标正确累加且内部可零重载恢复/关闭工作台；
5. 桌面端与移动端 `390×844` 均无横向溢出、遮挡异常或右键菜单泄漏，`frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs` 及新增/既有前端测试全通过。
