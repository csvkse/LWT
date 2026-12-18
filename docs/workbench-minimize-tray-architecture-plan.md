# 工作台最小化到托盘与工作区托盘架构方案

> 日期：2026-12-18  
> 范围：宿主前端 `src/LinuxWebTool.WebHost/wwwroot/app/**`，重点审计 `views/WorkbenchView.js`、`components/AppLayout.js`、`components/FloatingActionDock.js`、`store/floatingActions.js`、`router/index.js`、`frontend-gate.cjs` 与 `scripts/token-lint.cjs`。  
> 性质：只读核实 + 架构设计；本文件不修改任何业务源码。  
> 证据口径：行号均来自当前工作区实测文件；拆分后行数按 `frontend-gate.cjs` 同款 `content.split(/\r?\n/).length` 计算。  
> 凭据口径：全文仅使用占位符与示例域名，不含任何真实密钥、密码或线上地址。

---

## 0. 结论速览

| 目标 | 结论 | 关键依据 |
| --- | --- | --- |
| 最小化到托盘 | 在 `WorkbenchView` 工具条与折叠拖拽胶囊新增「最小化到托盘」动作，仅改变状态并导航离开，不卸载、不移动 iframe | `WorkbenchView.js:549-603`、`:605-641`；`router/index.js:16` |
| 恢复零重载 / 零网络 / 零状态丢失 | **唯一可行路径**：把工作台 iframe 从路由视图迁出，放入 `AppLayout` 下常驻的顶层 iframe 池；路由切换只切换 CSS 可见性与交互属性 | Vue `<KeepAlive>` 失活会移动 DOM，iframe 浏览上下文被销毁；见第 2 章 |
| 工作区托盘 | 复用 `registerFloatingAction` 注册 `workbench-tray` 动作；新增独立 Teleport 托盘弹层/抽屉，不改 `FloatingActionDock.js` 的结构 | `floatingActions.js:120-212`、`FloatingActionDock.js:271-394` |
| 行数门禁 | `AppLayout.js` 与 `FloatingActionDock.js` 已贴近 400 行硬顶，必须先拆分 `AppLayout`，托盘 UI 独立成模块 | `frontend-gate.cjs:778-788`；实测 `AppLayout.js` 400 行、`FloatingActionDock.js` 396 行 |
| 第三方库 | 不引入任何新运行时依赖与构建步骤；复用 Vue 响应式、Teleport、现有碰撞协调器与设计令牌 | 仓库零构建 ESM 架构；`package.json` 无前端构建链 |
| 内存策略 | 默认最多保留 3 个工作台（移动端 2 个），超出时按 LRU 淘汰最久未使用的**最小化**工作台并 Toast 提示，活动工作台不淘汰 | 每工作台最多 2 个 iframe（控制台 + 工作台），需显式上限 |
| 登出清理 | 登出或用户身份变化时立即销毁全部 iframe；同用户 Token 续约只广播新 Token，不重建 iframe | `store/auth.js:24-27` 续约也会修改 `auth.token`；`AppLayout.js:66-68` 当前任何 token 变化都会递增 `keepAliveEpoch` |

---

## 1. 现状审计（已验证代码事实）

### 1.1 路由与 `<KeepAlive>` 现状

| 位置 | 已验证事实 |
| --- | --- |
| `router/index.js:16` | `/workbench/:id` 路由：`name: 'workbench'`、`meta: { title: '应用工作台', fullscreen: true, keepAlive: true }` |
| `router/index.js:15` | `/plugins` 路由 `meta.keepAlive: true`，受 `FE-KEEPALIVE-ROUTE` 保护（`frontend-gate.cjs:792-813`） |
| `AppLayout.js:66-68` | `keepAliveEpoch` 在 `auth.token` 任意变化时自增：`if (next !== prev) keepAliveEpoch.value += 1` |
| `AppLayout.js:368-373` | `<KeepAlive :key="keepAliveEpoch" :max="16">` 只缓存 `meta.keepAlive` 路由；组件 key 为 `currentRoute.name` |
| `AppLayout.js:367-374` | 所有视图都渲染在 `<main>` 内的 `<router-view>` 中；路由切换时非激活视图交由 `KeepAlive` 失活处理 |
| `WorkbenchView.js:506-511` | 监听 `pluginId` 变化，立即 `resetPluginState()` 并 `loadPlugin()`；因此同路由名 `workbench` 切插件时旧实例会被重置，所有 iframe `key` 递增（`:253-254`） |
| `WorkbenchView.js:519-522` | `onActivated` 仅调用 `refreshPluginIfChanged()`；没有专门的 iframe 保活宿主 |
| `AppLayout.js:188` / `WorkbenchView.js:547` / `tokens.primitive.css:139-148` | 工作台根节点 `fixed inset-0 z-modal`（`--z-modal: 80`）；`FloatingActionDock` 为 `--z-fab: 41`。因此工作台激活时全局悬浮坞被工作台层完全覆盖，只有最小化回到普通页面后悬浮坞才可见 |

**关键结论 1**：当前「收起」(`collapsed`) 只是隐藏工具条并显示一个可拖拽胶囊（`WorkbenchView.js:369-372`、`:605-641`），路由仍停留在 `/workbench/:id`，iframe 留在同一 DOM 子树中；它**不是**最小化到托盘。若用户通过导航、浏览器返回或 `LWT_NAVIGATE` 离开 `/workbench/:id`，`KeepAlive` 会失活 `WorkbenchView`，其模板内的两个 iframe（`:644-666`）随组件 DOM 一起被移出文档，返回时浏览器重新创建浏览上下文并重新加载。

### 1.2 `WorkbenchView.js` 职责与数据流（688 行）

| 范围 | 职责 | 与托盘相关的风险 |
| --- | --- | --- |
| `:17-40` | `lwt_workbench_entries` 本地存储读写（最多 80 条） | 经 `readUiStorage/writeUiStorage`，满足 `FE-STORAGE` |
| `:49-75` | 插件元数据、加载/错误、折叠、两个 iframe 引用/挂载/就绪、`activePane`、URL/标题、增强与色彩状态 | 所有运行时状态都挂在视图实例上，视图失活/卸载即丢失 |
| `:92-101` | `consoleUrl` 依赖 `PluginUrlResolver` 且拼接 `auth.token` 查询参数 | **Token 续约改变 `auth.token` 会让 `:src` 变化，即使 iframe 节点仍在也可能触发重新导航**；保活模型必须冻结入口 URL |
| `:103-114` | `hasWorkbench`、当前 pane、当前 URL / iframe / ready / title | 单例视图只支持一个插件工作台 |
| `:126-226` | iframe 就绪轮询（`MutationObserver`、30s 超时）、错误文档识别、回退控制台、URL/pane 监听 | 逻辑可迁移到每入口 Frame 控制器 |
| `:233-257` | `resetPluginState()` 递增两把 iframe `key`、清空状态 | 切插件 id 时无条件销毁全部 iframe |
| `:259-325` | `loadPlugin()` 请求 `API.plugins.item(id)`，解析静态/持久化工作台 URL，运行中直达工作台 | 视图每次重建都会重新请求插件元数据 |
| `:327-372` | 返回、切控制台/工作台、配置保存、刷新（仅递增 key）、新标签页、折叠 | `switchToConsole/Workbench` 当前依赖 `v-show` 保留两个 iframe |
| `:385-412` | `applyEnhance()`：`applyWorkbenchEnhancers` 注入样式 + `watchWorkbenchColor` 跟随主色；卸载时 `disposeEnhancers()`（`:524-528`）会清理注入节点 | 视图卸载会清掉 iframe 内注入样式；保活宿主必须接管增强与色彩生命周期 |
| `:416-446` | `usePluginIframeBridge` 统一 `postMessage` 桥；`onOpenWorkbench` 处理动态工作台 URL；`onNavigate` 转 `router.push` | 单 iframe 目标；多入口池需要动态目标解析且保持来源校验 |
| `:448-497` | `handleIframeLoad`：错误文档回退、投递 Token/环境、Paseo 根节点就绪探测 | 需从视图迁移到每入口 Frame Slot |
| `:546-603` | 工具条：返回插件中心、标题、状态点、控制台/工作台切换、增强、配置、刷新、新标签页、收起 | 新增「最小化到托盘」按钮位置；移动端已有豁免（`frontend-gate.cjs:1018`）但按钮密度需控制 |
| `:605-641` | 折叠态悬浮胶囊（可拖拽、展开、返回、切 pane、刷新、新标签页） | 需补充「最小化到托盘」动作 |
| `:643-682` | 内容区：两个 `<iframe>`（`v-if` 挂载 + `v-show` 切换）、加载遮罩、错误/空态 | **iframe 必须迁出此文件**，否则无法跨路由存活；`v-show` 使用 `display:none` 也会造成非激活 pane 零尺寸 |
| `:684` | `PluginConfigDrawer` | 视图保留 |

### 1.3 `AppLayout.js` 审计（400 行，零余量）

| 位置 | 已验证事实 |
| --- | --- |
| 文件总行数 | `wc -l` 为 399；按门禁算法 `split(/\r?\n/).length` 为 **400**，上限为 `<= 400`（`frontend-gate.cjs:785-787`），**再加任意一行即违规** |
| `:22-23` | 绑定 `bindFloatingActionRouter(router)`；`isPublic` 来自 `route.meta.public` |
| `:30-64` | 移动端底部导航与页面标题 |
| `:67-68` | `keepAliveEpoch` 监听 `auth.token`（含续约） |
| `:121-124` | `handleLogout()` 调用 `logout()` 后跳转 `/login` |
| `:188-284` | 顶栏 header（含桌面下拉导航与右侧操作） |
| `:285-365` | `SelfUpdateBanner` 与移动端抽屉菜单（`Teleport to="body"`，`role="dialog"`） |
| `:367-374` | `<main>` + `<router-view>` + `<KeepAlive>` |
| `:377-387` | 移动端底部导航与页脚 |
| `:389-396` | 全局覆盖层：`FilesTerminalSwitcher`、`FloatingActionDock`、`ToastHost`、`ModalHost`、`ActionSheetHost`、`CommandPalette`、`AssistantPanel`、`CredentialDialog` |

**关键结论 2**：新增常驻 iframe 宿主与托盘宿主必须挂载在 `AppLayout` 顶层（不能放在 `router-view`/`KeepAlive` 内）。由于 `AppLayout.js` 已无行数余量，实施时必须先抽取顶栏/移动端抽屉到子组件，为新增挂载点与路由绑定腾出空间，同时保留 `<KeepAlive>` 以满足 `FE-KEEPALIVE-ROUTE`。

### 1.4 `FloatingActionDock.js` 与 `floatingActions.js` 审计

| 位置 | 已验证事实 |
| --- | --- |
| `FloatingActionDock.js` 行数 | 按门禁算法 **396 行**，仅余 4 行到 400 上限 |
| `FloatingActionDock.js:15-21` | 移动端判定 `(max-width: 767px)` |
| `:30-58` | 路由切换动作收缩时 180ms 稳定窗口，避免 Speed-Dial 闪回单按钮 |
| `:60-63` | `singleAction`（移动端单动作直触）、`showSpeedDial`（移动端 >=2 动作）、`anyBadgeDot` |
| `:67-82` | 仅桌面端注册 `useFloatingDrag` + `getFloatingCoordinator`（`collisionId: 'floating-dock'`, `priority: 20`, 锚点 `{right:24,bottom:24}`） |
| `:84-197` | 菜单开合、双击/长按快捷动作、外部 `pointerdown` 关闭、右键屏蔽（含 Teleport 遮罩坐标兜底） |
| `:203-249` | 媒体查询与全局监听、卸载清理、`onActivated` 收起菜单、移动端清除残留 transform |
| `:271-394` | 模板：根容器 `data-floating-dock="true"` + `data-assistant-fab="true"`；移动端单按钮、桌面堆叠、Speed-Dial 菜单、Teleport 遮罩 |
| `floatingActions.js:28-64` | 描述符字段：`id/label/icon/priority/order/variant/visible/disabled/badgeDotClass/ariaLabel/dataAttrs/onClick/mobileGroup/mobileOnly/desktopOnly/pinBottom/shortcut/route/autoDisposeOnRouteLeave`；**没有数值 badge 字段** |
| `floatingActions.js:95-100` | 排序：`pinBottom` 最后，其次 `priority` 降序、`order` 升序、注册序号 |
| `floatingActions.js:120-149` | `registerFloatingAction` 幂等覆盖；`updateFloatingAction` 基于旧描述符合并 patch |
| `floatingActions.js:163-187` | 路由路径绑定与 `autoDisposeOnRouteLeave` 清理 |
| `floatingActions.js:192-212` | `useFloatingActionRegistration` 组件作用域自动清理，支持 `update/setVisible` |
| `components.css:660-887` | `.floating-dock` / `.floating-dock-btn` / `.floating-dock-count` / `.floating-dock-menu*` / `.floating-dock-scrim` / 响应式与低高度规则 |
| `useFloatingDrag.js:112-114` | `pointerdown` 即刻 `isDragging.value = true`，调用方须同步给 iframe 加 `pointer-events-none`（受 `FE-IFRAME-DRAG-GUARD` 约束） |
| `floatingCollision.js:147-359` | 单例碰撞协调器：注册元素、测量 `getBoundingClientRect`、`ResizeObserver` 调度、视口/锚点求解 |

**关键结论 3**：托盘动作应通过 `useFloatingActionRegistration` 注册到现有 dock，而不是在 dock 内硬编码业务；托盘管理弹层独立成组件并通过 Teleport 渲染到 `body`。`FloatingActionDock.js` 只做最小增量（渲染可选 `badgeCount`），避免越过 400 行。

### 1.5 iframe 消息桥、增强与色彩

| 位置 | 已验证事实 |
| --- | --- |
| `usePluginIframeBridge.js:10-40` | 当前仅接受 `event.source === iframeRef.value.contentWindow`，且 `isActiveRef` 为假时丢弃消息；处理 `LWT_NAVIGATE` / `LWT_OPEN_WORKBENCH` |
| `usePluginIframeBridge.js:46-67` | `postPluginEnv(token)` 投递 `LWT_PLUGIN_ENV`（`'*'`），包含 pluginId、端口、token、hostname |
| `usePluginIframeBridge.js:69-75` | 组件挂载/卸载成对注册 `window.addEventListener('message')` |
| `WorkbenchView.js:459-467` | 非激活 pane 加载完成时也会直接投递 `{ type: 'lwt:env', token, pluginId }` |
| `workbenchEnhancer.js:220-389` | 同源样式注入、滚动条模板、L2 原子、自定义资产/JS；`cleanup` 移除注入节点与监听 |
| `workbenchColor.js:274-318` | `paletteToCssVars` 把采样色板映射为 `--surface-*` / `--action-*` 等 CSS 变量 |
| `workbenchColor.js:320-383` | `watchWorkbenchColor` 用 `MutationObserver` + `matchMedia` 监听 iframe 文档颜色变化，返回 `cleanup()` |
| `PluginWebviewModal.js:231-239` | 另一个 iframe 使用方（弹窗内 iframe，非工作台路由），继续复用现有 `usePluginIframeBridge` 契约，不在本次托盘改造范围 |

### 1.6 前端门禁与契约门禁（实施必须满足）

| 规则 | 位置 | 对本方案的约束 |
| --- | --- | --- |
| `FE-FILE-SIZE-LIMIT` | `frontend-gate.cjs:778-788` | 视图 <= 2000 行，**非视图 <= 400 行**。`AppLayout.js` 400、`FloatingActionDock.js` 396 必须拆分/严控增量；新模块按 <=400 规划 |
| `FE-KEEPALIVE-ROUTE` | `frontend-gate.cjs:792-813` | `AppLayout` 必须保留 `<KeepAlive>`，`/plugins` 必须保留 `keepAlive: true` |
| `FE-IFRAME-DRAG-GUARD` | `frontend-gate.cjs:821-830` | 同文件同时出现 `<iframe>` 与 `@pointerdown`/`useFloatingDrag` 时，每个 `<iframe>` 标签必须含 `pointer-events-none` 绑定；新 Frame Host/Slot 的 iframe 模板必须显式带 `:class="{ 'pointer-events-none': ... }"` |
| `FE-IFRAME-MSG-SOURCE` | `frontend-gate.cjs:839-845` | 禁止裸注册 `window.addEventListener('message')`，必须复用 `usePluginIframeBridge` |
| `FE-POPOVER-TELEPORT` | `frontend-gate.cjs:832-837` | 名称以 `Popover.js` 结尾且含 `fixed/absolute` 的组件必须 `<Teleport to="body">`；托盘弹层遵守该命名与实现 |
| `FE-ARIA-DIALOG` / `FE-MODAL-BACKDROP-DISMISS` | `frontend-gate.cjs:697-735` | 固定全屏遮罩必须 `role="dialog"` + `aria-modal="true"` + 可访问名，并绑定 `@click.self`（或显式锁定） |
| `FE-FIXED-OVERLAY-MARGIN` | `frontend-gate.cjs:443-453` | `fixed inset-0` 覆盖层禁止非零外边距并必须有 `z-overlay..z-command` 语义层级类 |
| `FE-CONTAINER-HEIGHT-LIMIT` | `frontend-gate.cjs:567-598` | 含 `v-for` 的托盘列表容器必须有 `max-h-*` 或 `flex-1 min-h-0` + `overflow-y-auto` |
| `FE-EMPTY-STATE` | `frontend-gate.cjs:754-762` | 视图级 `v-for` 需空态；托盘组件虽为组件，仍建议复用 `EmptyState` 保持一致 |
| `FE-STORAGE` / `FE-NO-FETCH` | `frontend-gate.cjs:335-346` | 新 store 只能通过 `api/client.js` 的 `readUiStorage/writeUiStorage/http` 访问存储与网络；禁止裸 `localStorage` / `fetch` |
| `FE-IMPORT-BOUNDARY` / `FE-IMPORT-EXPORT` | `frontend-gate.cjs:353-402` | `store/` 不得 import `views/components`；`components` 不得 import `views`；具名导入符号必须真实导出 |
| `FE-TOKEN-ONLY` / `FE-TOKEN-COLOR` / `FE-TOKEN-CONTRAST` | `frontend-gate.cjs:619-687` | 仅用语义令牌类，禁止裸 Hex、默认调色板、纯白纯黑、`text-[9|10|11px]`、任意 z、`transition-all`；语义色文字不得叠透明度，语义底色 <=20% |
| `FE-TEMPLATE-REF` / `FE-TEMPLATE-VALUE-REF` / `FE-TEMPLATE-TAG-BALANCE` | `frontend-gate.cjs:403-407, 484-511` | 模板事件写 `method()`；不写 `.value`；标签开闭平衡 |
| `FE-ICON-EMOJI` / `FE-STYLE-LAYERING` | `frontend-gate.cjs:744-776` | 按钮仅用 `AppIcon`；全局样式只放 `design-system/` |
| `FE-CRLF-FORBIDDEN` | `frontend-gate.cjs:897-903` | 新增 `.js/.css/.html` 必须 LF |
| 设计系统缓存版本 | `wwwroot/app/index.html:12-16` | 改 `design-system/*.css` 后 5 个 `<link>` 的 `?v=` 必须同步递增（当前 `20261218f`）；`tests/frontend/floating-dock.test.mjs:471-474` 断言 5 个版本一致 |
| UI/Agent 契约 | `scripts/verify-ui-and-agent-contracts.mjs:186-216` | 断言 `usePluginIframeBridge` 内含 `event.source !== iframeWindow`、`isActiveRef`、成对监听、`postPluginEnv` 返回；并检查 `PluginWebviewModal.js` 与 `WorkbenchView.js` 导入该桥、不得裸监听。**把桥迁移到 Frame Host 时必须同步更新该消费者清单** |
| 现有行为测试 | `tests/frontend/workbench-iframe-loading.test.mjs`（WB-01..WB-09） | 直接加载 `WorkbenchView.js` 并断言 `workbenchIframeRef/workbenchMounted/activePane/handleIframeLoad` 等；改造后需迁移到 store + Frame Slot 的测试边界并保留等价行为断言 |
| 现有悬浮坞测试 | `tests/frontend/floating-dock.test.mjs`（DOCK-01..15） | 覆盖率注册、可见性、Speed-Dial、移动端禁碰撞、Teleport 遮罩、右键屏蔽、CSS 版本一致性；扩展 `badgeCount` 时保持既有断言 |
| UI 助手排除 | `assistant/AssistantScreenshot.js:44-47`、`assistant/registry-dom.js:9` | 排除 `data-assistant-panel`、`data-assistant-fab`、`data-floating-dock`；新增帧宿主/托盘需加入排除集合 |

### 1.7 其他已验证事实

- `store/auth.js:24-27`：`onTokenRenewed` 会把新 Token 写回 `auth.token`；`renewToken()`（`:58-70`）也会更新 `auth.token`。因此「`auth.token` 变化 = 退出」是不成立的，现有 `keepAliveEpoch` 在续约时也会递增。
- `store/auth.js:84-90`：`logout()` 把 `auth.token` 置空并清 `localStorage` 与 cookie。
- `utils/icons.js:103`：已有 `minimize` 图标被工作台「收起」使用；托盘需要新增语义图标（建议 `tray`），避免与「收起工具条」混淆。
- `src/LinuxWebTool.WebHost/wwwroot/app/design-system/components.css` 由 `app/index.html:12-16` 强缓存 7 天，改动必须升版本号。
- `PluginUrlResolver.js:75-117`：`getWebviewUrl` / `getGatewayUrl` 会在传入 token 时拼接 `?token=`；`hasIndependentWorkbench`（`:127-145`）决定是否存在独立业务工作台。
- 页面完整刷新（F5 / 新标签页）会销毁所有 iframe 与内存状态；`lwt_workbench_entries` 只保存 URL/标题供重新打开，不保存运行时状态。这是浏览器模型边界，不在「最小化/恢复」承诺范围内。

---

## 2. 为什么 Vue `<KeepAlive>` 救不了 iframe，以及业界方案对比

### 2.1 `<KeepAlive>` 的真实机制

1. Vue 3 的 `<KeepAlive>` 在组件失活（deactivate）时，把组件根 DOM 节点从原父节点 `removeChild`，移动到一个**未挂载的隐藏容器**（`storageContainer`）中；激活时再移动回原父节点。
2. 按 HTML 规范，`<iframe>` 元素一旦从文档移除（包括 `removeChild`、跨父节点 `appendChild`、`<Teleport>` 切换目标、`v-if` 销毁、`innerHTML` 重写），其嵌套浏览上下文（nested browsing context）即被销毁；重新插入时会创建一个全新的文档、重新执行脚本、重新建立 WebSocket、重新创建编辑器/终端状态。三大引擎（Blink/Gecko/WebKit）行为一致。
3. 因此，即使把 iframe 保持在同一组件实例中，只要节点的父链发生移除或移动，就无法满足「零重载、零网络、零状态丢失」。`<KeepAlive>` 只能保住 Vue 组件自身状态（比如筛选关键字、滚动位置），保不住任意第三方插件页面内部的 WebSocket、xterm 回滚缓冲、Monaco 未保存标签、Paseo 会话等。
4. 当前 `WorkbenchView` 的 `console`/`workbench` 双 iframe 已经用 `v-if` + `v-show` 保留（`WorkbenchView.js:644-666`），但只要路由离开 `/workbench/:id` 触发组件失活，整个 DOM 被移走，同样会重载。

### 2.2 iframe 保活策略对比

| 方案 | 是否保活 | 优点 | 致命问题 / 适用性 |
| --- | --- | --- | --- |
| Vue `<KeepAlive>` / `v-if` 缓存组件 | 否 | 无实现成本 | DOM 被移动或销毁，iframe 必然重载；不可行 |
| `<Teleport>` / Portal 迁移节点 | 否 | 可解决层级 | Teleport 目标切换 = DOM 移动 = iframe 重载；不可行 |
| `display: none` 隐藏 | 是（通常不销毁浏览上下文） | 不占据布局，简单 | 布局盒坍缩为 0，`ResizeObserver` 触发 0 尺寸，xterm.js/Monaco/Canvas 等按 0 宽高重排，恢复后常出现尺寸错乱、内容不可见；同时对 `display:none` 的跨域 iframe 行为在不同引擎上存在差异风险。**不推荐** |
| `visibility: hidden; opacity: 0; pointer-events: none` + `inert` | 是 | 保留完整布局盒与尺寸；不触发 0 尺寸 resize；不响应交互/焦点；视觉完全不可见 | 隐藏 iframe 的定时器/WebSocket 仍运行，需配合内存上限与 LRU；页面重绘时仍保留渲染状态（可接受） |
| `content-visibility: hidden` | 不推荐 | 可跳过渲染 | 引入布局包含与固有尺寸变化，对 iframe 尺寸/`ResizeObserver` 影响与兼容性风险高 |
| 移到屏幕外（`left: -9999px` / `translate3d(-200vw)`） | 是 | 不改显示属性 | 仍需维护真实几何；与 `position: fixed`/滚动/坐标换算容易互相干扰，且视口变化可能触发内部滚动；不如同槽位叠放简单 |
| 固定全屏同槽位叠放 + `visibility` 切换 | 是 | 所有 iframe 共享同一几何矩形，激活/恢复无需改尺寸，零重排；实现最简 | 需要严格控制层级与 `pointer-events`；隐藏帧仍占内存（用 LRU 控制） |
| 把工作台放到独立浏览器标签/窗口 | 是（标签内） | 天然保活 | 无法提供统一托盘切换与徽标；脱离 LWT 外壳与鉴权/主题；用户要求托盘在浮动坞内 |
| 状态序列化后重建（如保存终端输出/编辑器内容再恢复） | 否（重载） | 可跨刷新 | 对任意第三方插件页不可行；WebSocket/Canvas/私有状态无法完整序列化；必然触发网络请求，不满足硬性要求 |
| 服务端截图/远程浏览器流 | 是（服务端） | 客户端轻 | 架构复杂度与资源成本高，完全偏离 LWT 前端 ESM 体系；不采用 |

### 2.3 业界参考与取舍

| 场景 / 产品 | 做法 | 对本项目的启示 |
| --- | --- | --- |
| Chrome / Edge 标签页与 Memory Saver | 每个标签是独立顶层文档，后台标签保留浏览上下文；内存压力下整标签丢弃后重载 | 浏览器能保活是因为文档从不被移出；Web 应用里只能用「顶层常驻 iframe 池」模拟，并显式 LRU 淘汰 |
| VS Code 桌面/Web 的 Webview 面板 | 隐藏面板保留 webview DOM（或使用持久容器切换可见性），不通过卸载组件保存状态 | 采用常驻容器 + 可见性切换；状态与 UI 外壳解耦 |
| JupyterLab / Notebook 多标签 | 标签切换不销毁输出区与 widget，依赖持久 DOM 与 `visibility`/布局切换 | 同槽位叠放避免尺寸抖动，尤其适合 xterm/Monaco 等对零尺寸敏感的组件（本项目插件如 web-vscode、paseo、cloudcli、agents-hub 均属此类） |
| Electron 应用「最小化到托盘」 | 隐藏 `BrowserWindow`（不销毁 webContents），托盘菜单恢复 | 对应到 Web：隐藏 iframe 槽位但不销毁；托盘 = 应用内管理入口 |
| 常见前端库（`react-activation`、各类 `keep-alive` 插件、`iframe-resizer`） | 前者只管组件树；后者只管 iframe 尺寸同步 | 无库能迁移已存在 iframe 的浏览上下文；不引入新依赖 |
| 悬浮坞/托盘交互（Notion、Linear、Chrome Tab Search） | 顶部标签栏或独立列表浮层，显示数量徽标、最近活跃排序、关闭/关闭全部 | 本项目已有唯一 `FloatingActionDock`，选择在其中注册 `workbench-tray` 动作 + 响应式浮层/底部抽屉，避免新增全局入口 |
| 悬浮定位库（Floating UI 等） | 提供定位/碰撞 | 仓库已有 `useFloatingDrag` + `floatingCollision`，且设计系统要求零新增依赖；自研 Teleport 弹层并复用令牌更一致 |

### 2.4 推荐架构决策

**采用「顶层常驻 iframe 池 + 同槽位 CSS 可见性切换 + 图标化托盘管理」**：

1. **iframe 池挂载在 `AppLayout` 顶层**（与 `router-view` 同级、位于 `KeepAlive` 之外），只要用户处于登录态且池内有条目就永不因路由切换卸载或移动。
2. **每个工作台入口 = 1 条 `WorkbenchEntry`**，拥有独立的 iframe 槽位（内部可含控制台与工作台两个 iframe）；槽位始终保持完整几何矩形，激活/最小化只切换 `visibility/opacity/pointer-events/inert/aria-hidden`，**绝不使用 `display:none`、`v-if` 或 DOM 移动**。
3. **`WorkbenchView` 降级为纯外壳**（工具条、折叠胶囊、设置/增强弹层、加载/错误遮罩），不再持有 iframe；路由变化只驱动 store 的 `activeId`。
4. **工作区托盘**：`WorkspaceTrayHost` 通过 `useFloatingActionRegistration` 注册 `workbench-tray` 动作（带最小化计数徽标）；点击打开独立的 `WorkspaceTrayPopover`（Teleport 到 `body`，桌面为右下浮层、移动端为底部抽屉）。
5. **内存上限**：默认 3 个入口（移动端 2 个），超过时按 LRU 淘汰最久未使用的最小化入口。
6. **显式刷新与恢复彻底分离**：恢复只切可见性；刷新才递增对应 iframe 的 `epoch`，重建该 iframe。
7. **Token 续约与登出分离**：续约仅向所有存活 iframe 广播新 Token；登出/身份变化立即销毁全部 iframe 与托盘状态。

---

## 3. 详细架构设计

### 3.1 分层与挂载位置

```text
AppLayout (保留 <KeepAlive>，抽取 Header/MobileDrawer 后 < 300 行)
├── <header> AppHeader
├── <main>
│   └── <router-view>
│       ├── KeepAlive 缓存的普通视图（/plugins 等，维持现状）
│       └── WorkbenchView（仅外壳：工具条/折叠胶囊/遮罩/配置抽屉，无 iframe）
├── <FloatingActionDock />          ← 仍负责统一渲染动作；新增 badgeCount 显示
├── <WorkbenchFrameHost />          ← 新增：常驻 iframe 池（fixed 层，z = --z-modal - 1）
│   └── <WorkbenchFrameSlot v-for="entry in pool.entries" :key="entry.id" />
│       ├── <iframe console>       ← 永不因路由/最小化卸载；仅 visibility/inert 切换
│       └── <iframe workbench>     ← 同上
├── <WorkspaceTrayHost />           ← 新增：注册 workbench-tray 动作 + 渲染 Teleport 托盘弹层
├── <WorkspaceTrayPopover />        ← 新增：Teleport to body，桌面浮层 / 移动端底部抽屉
└── 其他全局覆盖层（Toast/Modal/Assistant… 位置不变）
```

路由关系：

- `/workbench/:id` 仍由 `router/index.js:16` 定义，`keepAlive: true` 可保留（`WorkbenchView` 已无 iframe，缓存外壳无副作用且满足 `FE-KEEPALIVE-ROUTE` 体系一致性）。
- 真正的保活对象从「路由组件」变为「iframe 池条目」：去 `/plugins`、`/files`、`/terminal` 等页面时，条目进入 `minimized`，iframe 槽位隐藏但仍在文档中。
- 浏览器返回、导航菜单、插件 iframe 内 `LWT_NAVIGATE` 导致的离开工作台路由，统一由工作区路由钩子视为**自动最小化**（保留状态）；只有显式「返回插件中心 / 关闭 / 托盘关闭 / 关闭全部 / 登出 / 淘汰」才销毁 iframe。

### 3.2 几何、层级与可见性（零重排关键）

**现有几何**（`WorkbenchView.js:547-682`）：

- 根节点 `fixed inset-0`，头部 `h-11`（44px），内容区在其下占满剩余高度；折叠态头部隐藏，内容区占满全屏。
- 作用域：iframe 位于 `<main>` 内的路由组件，但 `fixed inset-0` 相对视口定位。

**新几何**：

| 层 | 定位与层级 | 行为 |
| --- | --- | --- |
| `WorkbenchFrameHost`（`.workbench-frame-host`） | `position: fixed; inset: 0; z-index: calc(var(--z-modal) - 1); pointer-events: none;`（即 79，位于 `--z-modal: 80` 之下） | 永不随路由卸载；仅承载槽位；对 UI 助手/截图标记排除属性 |
| `WorkbenchFrameSlot`（`.workbench-frame-slot`） | `position: absolute; left:0; right:0; bottom:0; top: var(--workbench-frame-top, 44px); overflow: hidden;` | 默认 `visibility: hidden; opacity: 0; pointer-events: none; z-index: 0;`；`inert` + `aria-hidden="true"`。激活态 `.is-active`：`visibility: visible; opacity: 1; pointer-events: auto; z-index: 1;`，移除 `inert` 与 `aria-hidden` |
| 槽位内双 iframe | 两个 iframe 均 `position:absolute; inset:0; width:100%; height:100%; border:0;` | 非当前 pane 的 iframe 用 `visibility: hidden; opacity: 0; pointer-events: none`（**不用 `display:none`**）；当前 pane 可见。两个 iframe 均满足 `FE-IFRAME-DRAG-GUARD` 的字面 `pointer-events-none` 绑定 |
| `WorkbenchView` 外壳 | 根节点 `fixed inset-0 z-modal bg-transparent pointer-events-none flex flex-col`，并应用 `workbenchPaletteStyle` | 头部 `pointer-events-auto bg-surface-1 ...`；加载/错误遮罩区域 `pointer-events-auto`；折叠胶囊 `pointer-events-auto`；其余透明区域不拦截帧交互 |
| `WorkspaceTrayPopover` | Teleport 到 `body`；遮罩/容器 `fixed inset-0 z-sheet`（或桌面 `z-dropdown`，见 3.8） | 高于 dock（`--z-fab: 41` / 展开 `--z-dropdown: 70`）与工作台外壳（80），与现有弹窗层级一致 |

**几何同步**：

- 条目新增 `frameTop`（数值 px）：`collapsed ? 0 : 44`，仅在 `collapsed` 切换时更新；最小化时保持不变，恢复时若 `collapsed` 未变则槽位矩形完全一致。
- 槽位外层不随折叠/最小化改变宽高；视口 resize 时隐藏槽位仍随视口变化，浏览器会向 iframe 派发 resize（保持存活），恢复时尺寸已正确，无需重建。
- 激活/恢复时**不添加过渡动画或 transition**（避免延迟与视觉闪烁）；仅瞬时切类。
- 不读取/写入 iframe 的 `src`、`key`、`v-if`；恢复路径不触发 Vue 重建 `iframe` 元素。

**冲突与层级说明**：

- 工作台激活时（`z-modal: 80` + 全屏外壳）覆盖 `FloatingActionDock`（`z-fab: 41`），所以托盘操作只会在普通页面或最小化后通过 dock 打开；`WorkspaceTrayHost` 仍全局注册，但当路由是 `/workbench/:id` 且存在活动工作台时 dock 被覆盖，符合现有全屏交互。
- 工作台外壳背景透明后，若加载中/错误遮罩需要不透明背景，应在对应遮罩元素上单独设置 `bg-surface-0`（保持现有 `:668-681` 视觉），不要给根节点加不透明底。
- 折叠胶囊拖拽时：`WorkbenchView` 继续使用 `useFloatingDrag`（`WorkbenchView.js:77-82`）；`isDraggingFloat` 写入条目 `dragging` 状态，Frame Slot 的 iframe 绑定 `:class="{ 'pointer-events-none': entry.dragging }"`（同时满足 `FE-IFRAME-DRAG-GUARD`）。这样拖过 iframe 上方不会丢指针事件。

### 3.3 每入口双 iframe 与 URL 冻结

`WorkbenchEntry` 持有：

- 元数据缓存：`plugin`（`API.plugins.item` 响应快照）、`pluginState`、`pluginName`、`workbenchTitle`；
- **冻结 URL**：`consoleUrl`、`workbenchUrl` 在首次打开或显式重载时解析并存入条目，不再做成依赖 `auth.token` 的 `computed`。原因：`WorkbenchView.js:92-101` 当前把 `auth.token` 拼进 URL；`auth.token` 续约变化会导致 `:src` 变化，即便 iframe 未被移动也会触发新导航。恢复路径必须保证 `src` 字符串完全不变。
- `activePane: 'console' | 'workbench'`、`userSwitchedToConsole`、`hasWorkbench`；
- 两个 iframe 的独立运行态：`consoleMounted/workbenchMounted`、`consoleReady/workbenchReady`、`consoleEpoch/workbenchEpoch`（显式刷新计数）、`iframeLoading`、`iframeLoadError`、`loadError`；
- 外观态：`colorPreset`、`sampledColor`、`paletteStyle`、`enhanceStatus`、`collapsed`、`frameTop`；
- 生命周期：`phase: 'loading' | 'active' | 'minimized' | 'closing'`（见第 4 章）、`createdAt`、`lastActiveAt`。

**沿用现有行为**：

- 运行中插件首次打开直达工作台、跳过控制台（`WorkbenchView.js:295-299`）；
- 工作台错误文档/超时自动回退控制台（`:143-156`、`:189-197`、`:448-457`）；
- `LWT_OPEN_WORKBENCH` 动态工作台 URL 更新并持久化 `lwt_workbench_entries`（`:416-442`）；关闭条目前可继续用 `saveWorkbench`；
- 控制台/工作台切换保持不刷新：切换只改 `entry.activePane` 与两个 iframe 的可见性类，不改 key/src。

### 3.4 iframe 池容量与 LRU 淘汰

| 项 | 设计 |
| --- | --- |
| 容量 | `MAX_ENTRIES = 3`（`window.matchMedia('(max-width: 767px)').matches` 时为 2）；每入口最多 2 iframe，即最多 4~6 个存活浏览上下文 |
| 淘汰候选 | 仅 `phase === 'minimized'` 的条目；按 `lastActiveAt` 升序，先淘汰最久未使用 |
| 淘汰时机 | 创建新条目导致条目数 > 上限时；切换/恢复不淘汰当前活动条目 |
| 淘汰动作 | 与该条目正常关闭相同：`phase='closing'` → 清理增强/监听/定时器 → iframe `src='about:blank'`（尽快中止网络）→ 移除槽位 DOM → 从 store 删除；`toast.warning('已关闭最久未使用的工作区「X」以释放内存')` |
| 不淘汰 | 当前路由活动条目永不被自动淘汰；用户显式关闭除外 |
| 配置 | 常量集中定义在 `store/workbenchPool.js` 顶部，便于后续调整；不新增用户设置页 |

补充说明：隐藏 iframe 的 WebSocket、定时器不会因 `visibility: hidden` 停止（浏览器可能降低渲染优先级），这是保活换来的成本；LRU 上限与「关闭全部」是主要控制手段。不做自动 `location.reload` 或空闲卸载，避免违背零重载承诺。

### 3.5 元数据缓存与零请求恢复

| 动作 | 是否请求 `API.plugins.item` | 是否请求 iframe 资源 | 说明 |
| --- | --- | --- | --- |
| 首次打开 `/workbench/id` | 是（1 次，必要时并同步偏好） | 是（正常首次加载） | 沿用 `loadPlugin` + `syncPluginWorkbenchPrefs` |
| 最小化 | 否 | 否 | 仅状态与路由变化 |
| 从托盘恢复（同会话已存在） | **否** | **否** | 直接激活条目；`src`、`key`、iframe 节点均不变 |
| 托盘切换到另一个已最小化工作台 | 否 | 否 | 旧活动条目转最小化，新条目转活动 |
| 深链打开未缓存插件 | 是（新条目） | 是 | 已有最小化条目保持不动 |
| 显式「刷新」按钮 | 否（除配置保存后的既有逻辑） | 是，仅当前 pane 的 iframe | 递增当前 pane 的 `epoch` |
| 配置保存 | 是（沿用 `handleConfigSaved`，`WorkbenchView.js:348-352`） | 是 | 现有语义保留 |
| 页面整页刷新/F5 | 是 | 是 | 内存池清空，属于浏览器边界 |

实现要点：

- `openOrActivate(pluginId)` 先查 `entries[pluginId]`：存在则直接 `restore`，不调用加载逻辑；不存在才创建并加载。
- 入口已存在且处于 `minimized`/`active` 时，禁止因路由进入再次触发 `resetPluginState`。
- 偏好同步（`syncPluginWorkbenchPrefs`）仅在首次加载条目时执行，不参与恢复路径。

### 3.6 增强、色彩与主题的生命周期

| 事项 | 设计 |
| --- | --- |
| 归属 | 增强（`applyWorkbenchEnhancers`）与色彩监听（`watchWorkbenchColor`）从 `WorkbenchView` 迁移到 `WorkbenchFrameSlot` 的每入口控制器；`WorkbenchView` 只保留 `WorkbenchEnhancePopover` UI 并触发「应用」 |
| 注入时机 | iframe 首次 `load` 完成、用户点击「应用」、配置保存后显式刷新时；仅在对应 pane 的同源 iframe 上执行，跨域状态如实返回 `cross-origin` |
| 最小化时 | **不调用 `enhanceCleanup`**（保留注入的 `<style data-lwt-enhancer>`、自定义 HTML/JS 效果）；可调用 `colorWatch.cleanup()` 暂停 `MutationObserver` 采样以省 CPU；保留 `colorPreset/sampledColor/paletteStyle` |
| 恢复时 | 不重载 iframe；若之前暂停了颜色监听则重新 `watchWorkbenchColor`；若偏好已变则重跑 `applyWorkbenchEnhancers`（其内部 `upsertStyle` 幂等）；重新采样并写回 `paletteStyle` |
| 清理时机 | 仅条目关闭/被淘汰、iframe 显式刷新（销毁前）、或插件被卸载时调用 `enhanceCleanup` 与颜色 `cleanup` |
| 色板呈现 | `paletteToCssVars` 结果同时绑定到 Frame Slot 外层与 `WorkbenchView` 外壳根节点，保证头部/胶囊与 iframe 外框同色；`data-workbench-color` 保留在 `WorkbenchView` 外壳 |
| 全局亮/暗主题 | 宿主外壳、托盘、dock 使用语义 CSS 变量自动切换；iframe 内部主题由插件自身决定，增强器中的 `customCss`/`behavior:*` 能力保持现状，不强行注入全局主题切换脚本 |
| 嵌入 iframe 的 `color-scheme` | 继续由现有 `applyWorkbenchEnhancers` 按滚动条/增强配置控制，不改变契约 |

### 3.7 消息桥与安全边界

- 保留单一 `window.addEventListener('message')` 注册点（`usePluginIframeBridge.js`），满足 `FE-IFRAME-MSG-SOURCE` 与 `verify-ui-and-agent-contracts.mjs`：
  - 既有 `iframeRef/isActiveRef/pluginRef` 接口保持兼容，供 `PluginWebviewModal.js` 继续使用；
  - 新增可选入参（例如 `resolveTarget` 或动态 active ref）：返回 `{ iframe, plugin, pluginId, active }`，默认行为与原接口一致；
  - 校验逻辑保持 `event.source === iframeWindow` 与 `isActiveRef`；只有当前活动条目的 iframe 消息才允许触发 `LWT_NAVIGATE` / `LWT_OPEN_WORKBENCH`；后台最小化 iframe 的消息丢弃（避免旧工作台劫持当前路由）；
  - 导出纯函数 `postPluginEnvToFrame(iframe, plugin, token)`（或内部复用）用于 iframe `load` 时投递 `LWT_PLUGIN_ENV`；同时保留 `WorkbenchView.js:461-467` 的 `lwt:env` 消息格式，在加载完成时向对应 iframe 投递；
  - 消费方清单更新：`scripts/verify-ui-and-agent-contracts.mjs:205-216` 中 `WorkbenchView.js` 改为新的 Frame Host/Slot 路径；`WorkbenchView` 不再导入桥，也不得裸监听。
- 动态工作台回调（`onOpenWorkbench`）作用于当前活动条目：更新 `workbenchUrl`/`workbenchTitle`、持久化、必要时激活工作台 pane；`auto && userSwitchedToConsole` 的既有保护（`WorkbenchView.js:426-433`）保留。
- `onNavigate` 触发 `router.push`；路由钩子会按 3.9 处理工作台切换与最小化。

### 3.8 工作区托盘交互与 FloatingActionDock 集成

**动作注册**（在 `WorkspaceTrayHost.js` 内调用 `useFloatingActionRegistration`）：

```js
{
  id: 'workbench-tray',
  label: '工作区托盘',
  ariaLabel: `工作区托盘，${minimizedCount} 个已最小化工作台`,
  icon: 'tray',                 // 在 utils/icons.js 新增
  variant: 'secondary',
  priority: 14,                 // 现有：assistant 15、Fab 10、switcher 5
  order: 30,
  visible: () => pool.minimizedCount > 0,
  badgeCount: pool.minimizedCount,
  onClick: () => { pool.openTray(); },
}
```

- 通过 `watch` 在最小化数量/标签变化时调用 `registration.update({ badgeCount, ariaLabel })`。
- 没有最小化条目时不注册可见动作（`visible: false`），避免占用 Speed-Dial 菜单；所有工作台都在活动态时 dock 被工作台层覆盖，无需显示。
- `floatingActions.js` 扩展：`normalizeDescriptor` 增加 `badgeCount`（仅保留非负整数，0/空为 0），`updateFloatingAction` 合并时保留；保持既有字段与排序不变（`+3~5 行`，220 → ~225）。
- `FloatingActionDock.js` 增量：在移动端单按钮、桌面堆叠按钮、Speed-Dial 菜单项三处渲染 `badgeCount`（`<span v-if="action.badgeCount" class="floating-dock-badge">{{ action.badgeCount }}</span>`，3 行），并保证 `aria-label` 已包含数量信息（由动作描述符传入）。当前 396 行 → 预计 399 行，仍 ≤400；**禁止在 dock 内新增其他逻辑**。
- 样式：在 `design-system/components.css` 增加 `.floating-dock-badge`（语义令牌：`--action` / `--on-action` / `--space-*` / `--font-meta` / `--radius-pill`；位置避开 `.floating-dock-dot`，可放右上角 `top: -4px; right: -4px`，若同时存在 dot 则错开/合并）；同时增加 `.workbench-frame-host`、`.workbench-frame-slot`、`.is-active`、`.workspace-tray-*` 样式；5 个 `<link>` 版本从 `20261218f` 递增为 `20261218g`。

**托盘弹层 `WorkspaceTrayPopover.js`**：

- `<Teleport to="body">`（满足 `FE-POPOVER-TELEPORT`）。
- 桌面端（`min-width: 768px`）：`fixed inset-0 z-sheet pointer-events-none bg-transparent` 容器，内部面板固定于右下、dock 上方（如 `right: var(--space-5); bottom: calc(var(--space-5) + 56px)`），`max-h-[60vh]`，`panel panel-raised shadow-2xl`；外部 `pointerdown` / Esc / 点击遮罩关闭。
- 移动端（`max-width: 767px`）：底部抽屉 `fixed inset-0 z-sheet bg-scrim flex items-end justify-center p-2.5`，面板 `w-full max-w-[26rem] max-h-[78dvh]`；沿用 `WorkbenchEnhancePopover.js:233-353` 的 Teleport 模式与 ARIA 契约。
- 根节点必须 `role="dialog" aria-modal="true" aria-label="工作区托盘"` 且 `@click.self="close()"`（满足 `FE-ARIA-DIALOG` / `FE-MODAL-BACKDROP-DISMISS`）。
- 内容结构：
  - 头部：标题「工作区托盘」、最小化数量、关闭按钮；
  - 列表：`v-for="entry in pool.minimizedEntries"`，每行显示 `AppIcon` + 标题（`workbenchTitle || pluginName`）+ 插件 ID/状态点 + 操作按钮「恢复」（主操作，调用 `pool.restore(id)`）、「关闭」（调用 `pool.close(id)`，带 `aria-label="关闭工作台 X"`）；列表容器必须 `flex-1 min-h-0 overflow-y-auto` 或 `max-h-[..] overflow-y-auto`，行内避免 `truncate` 与 `overflow-*` 同元素（`FE-OVERFLOW-CONFLICT`）；
  - 空态：复用 `EmptyState`（或等价空态分支）；
  - 底部：「关闭全部 (N)」危险按钮，需二段确认（首次点击变为「确认关闭全部」，超时/关闭弹层复位），防止误丢终端/编辑器状态；`disabled` 当列表为空；
  - 所有按钮带 `@contextmenu.prevent`（与 dock 一致，避免长按菜单）、最小 44px 触控区（移动端令牌/样式），无 emoji。
- 宿主标记：弹层根节点与 Frame Host 根节点加 `data-workspace-tray="true"` / `data-workbench-frame-host="true"`；同时在 `AssistantScreenshot.js:44-47` 与 `assistant/registry-dom.js:9` 的排除条件中追加这两个属性，避免 UI 助手 DOM 快照/签名包含 iframe 池或托盘弹层。也为托盘弹层根节点加 `data-assistant-fab="true"` 作为现有排除体系的双保险（两者择一即可，建议新属性 + 更新两处判断）。
- 关闭/恢复后的路由：
  - `restore(id)`：`router.push('/workbench/' + encodeURIComponent(id))`，store 监听路由后立即将条目设为 `active` 并隐藏托盘；
  - 关闭当前活动条目：先 `router.replace(fallback)`，再销毁；
  - 关闭最小化条目：仅销毁，不影响当前路由。

**移动端 Speed-Dial 行为**：

- 存在托盘动作 + 助手/页面 Fab 时，dock 在 `<768px` 渲染 Speed-Dial；点击触发展开菜单，点击「工作区托盘」执行 `runAction`（关闭菜单并触发 `onClick`），随后托盘底部抽屉打开。`FloatingActionDock.js:168-175` 的外部点击关闭只处理 `menuOpen`，且 `runAction` 已先置 `menuOpen=false`，不会立即关闭托盘。
- 仅存在托盘动作时（例如其他动作不可见），移动端 `singleAction` 直接渲染 44px 圆形按钮，单击即打开托盘，徽标数字仍显示。
- 托盘打开时按 Esc 只关闭托盘；关闭后焦点返回 dock 触发按钮（可访问性）。
- 桌面拖拽：dock 仅在桌面注册碰撞协调器；拖拽期间若有可见 iframe（活动工作台场景被 z-modal 覆盖，dock 不可点击；普通页面下最小化槽位已 `pointer-events: none`），仍由 Frame Slot 的 `pointer-events-none` 绑定与 `useFloatingDrag.js:112-114` 即时状态保证事件不被 iframe 吞掉。

### 3.9 路由同步与导航语义

- 新增 `bindWorkbenchRouter(router)`（模式同 `bindFloatingActionRouter`，`floatingActions.js:171-187`），在 `AppLayout` setup 调用：
  - `router.afterEach(to => ...)`：
    - 记录非工作台路径 `lastNonWorkbenchPath`（如 `/plugins`、`/files`、`/terminal`），用于最小化/关闭时返回；
    - 若 `to.name === 'workbench'`：`openOrActivate(to.params.id)`（已存在条目直接激活，零请求零重建；否则新建并加载）；
    - 若当前有活动条目且新路由不是同一工作台：将活动条目转为 `minimized`（自动最小化，不销毁 iframe）；
    - 若新路由是另一个工作台：旧活动条目转 `minimized`，新条目激活（同一路由名切换由 store 处理，不触发 `resetPluginState`）。
  - `minimize(id)`：仅当当前路由是该工作台时 `router.replace(lastNonWorkbenchPath || '/plugins')`；条目标记 `minimized`。
  - `restore(id)`：`router.push('/workbench/' + encodeURIComponent(id))`。
  - `close(id)`：如果关闭的是当前活动条目，先 `router.replace(fallback)`；然后销毁；若无条目则清理托盘状态。
- `WorkbenchView` 中：
  - 「返回插件中心」保留现有语义：`pool.close(id)` 后跳 `/plugins`（显式关闭，销毁 iframe，避免隐藏累积）；
  - 新增「最小化到托盘」按钮（头部工具条 + 折叠胶囊）：调用 `pool.minimize(id)`，不销毁 iframe；图标使用新增托盘/最小化语义图标（建议 `tray` 或专用 `minimize-to-tray`，避免复用 `minimize` 造成「收起」混淆），带 `title` 与 `aria-label="最小化到托盘"`；
  - `handleReload` 改为调用 `pool.reloadPane(id, activePane)`（递增 `entry.consoleEpoch/workbenchEpoch`，由 Frame Slot 重建对应 iframe）；
  - `handleConfigSaved` 保持 `loadPlugin`（重新取插件元数据）+ 显式重载当前 pane；
  - `toggleCollapsed` 更新 `entry.collapsed` 与 `entry.frameTop`；
  - `WorkbenchView` 不再保留 `loadPlugin/resetPluginState/handleIframeLoad/usePluginIframeBridge` 等逻辑；通过 `activeEntry` 计算属性读取 store；若无活动条目（路由未匹配/已关闭）显示错误/空态，不自行渲染 iframe。
- `/workbench/:id` 深链到已最小化插件：直接进入活动态且无新请求；深链到新插件：新建条目，原有最小化条目保留（受容量上限约束，必要时淘汰最旧最小化条目）。
- 浏览器返回：从普通页面按返回键回到 `/workbench/:id` 会激活已存在条目（零重载）；从工作台按返回离开会最小化而非销毁。

### 3.10 鉴权、登出与插件状态

**Token 生命周期**（修改 `AppLayout.js:67-68` 或被抽取的会话绑定逻辑）：

1. `next` 为空（`logout()` / Token 失效）：立即 `closeAllWorkbenches({ immediate: true })`（不导航，由现有登出/守卫负责跳转），递增 `keepAliveEpoch`（保留现有清理 `KeepAlive` 缓存行为）。
2. `prev` 与 `next` 均非空且属于同一用户（例如 `auth.js:24-27` 滑动续约）：**不销毁任何条目**；调用 `pool.broadcastToken(next)`，向所有存活 iframe 投递 `LWT_PLUGIN_ENV`（含新 token）与 `lwt:env`；不改变冻结的 `entry.consoleUrl`（避免 iframe 因 `:src` 变化重载）。是否递增 `keepAliveEpoch`：现有行为会清空其余 KeepAlive 缓存；为控制范围，可保持现有 watch 行为不变，但 iframe 池必须独立处理续约而非跟随销毁；建议后续单独把 `keepAliveEpoch` 改为仅在登出/身份变化时递增（不在本次必需范围）。
3. 身份变化（不同用户名/主体）：按登出处理，销毁全部条目与托盘状态，防止跨账号残留页面数据。
4. 用户主动退出（`AppLayout.js:121-124` + 移动端抽屉退出按钮）：走 `auth.token=''` watch，自动清理；确保清理在导航到 `/login` 前或同时执行，iframe 先 `about:blank` 再移除。

**插件停止/重启/卸载（最小化期间）**：

- 宿主当前没有全局插件状态事件总线；框架层不轮询，恢复路径**不自动刷新**，保证零请求、零重载。
- 条目保留加载时的 `pluginState` 快照与标题；恢复进入工作台时，若快照 `pluginState !== 2`（非运行），在工具条状态点旁显示非阻塞提示（如「插件可能已停止，可点击刷新」）；不弹阻塞弹窗、不自动 reload。
- 插件重启后 iframe 内连接可能失效：同样仅提示，用户点击「刷新」显式重建当前 pane；提供「刷新」即 `pool.reloadPane`。
- 插件被卸载：已打开条目在显式刷新/重新进入时若 `API.plugins.item` 返回失败，则显示 `loadError` 并允许用户从托盘关闭；若用户从插件中心删除当前活动插件，下一次导航或显式刷新时清理条目（不新增全局卸载拦截，避免扩大范围）。
- 显式「刷新」按钮语义不变：只影响当前 pane；不重置其他最小化条目。

---

## 4. 状态模型与生命周期状态机

### 4.1 条目数据结构（`store/workbenchPool.js`）

```js
// 响应式状态（逻辑示意）
state = reactive({
  entries: {},              // Record<pluginId, WorkbenchEntry>
  order: [],                // 最近活跃顺序（MRU 尾部）
  activeId: '',             // 当前活动工作台 pluginId
  trayOpen: false,
  lastNonWorkbenchPath: '/plugins',
  maxEntries: 3,            // 移动端 2
});

// WorkbenchEntry（可序列化/响应式字段）
{
  id: pluginId,
  pluginId,
  phase: 'loading' | 'active' | 'minimized' | 'closing',
  plugin: null,             // 元数据快照
  pluginName: '',
  pluginState: 0,
  workbenchTitle: '',
  consoleUrl: '',           // 冻结 URL（含一次生成时的 token）
  workbenchUrl: '',         // 冻结 URL
  hasWorkbench: false,
  activePane: 'console' | 'workbench',
  userSwitchedToConsole: false,
  consoleMounted: false,
  workbenchMounted: false,
  consoleReady: false,
  workbenchReady: false,
  consoleEpoch: 0,          // 仅显式刷新递增
  workbenchEpoch: 0,
  loading: true,
  iframeLoading: false,
  iframeLoadError: '',
  loadError: '',
  colorPreset: 'follow',
  sampledColor: null,
  paletteStyle: null,
  enhanceStatus: { status: 'idle' },
  collapsed: false,
  frameTop: 44,
  dragging: false,
  createdAt: 0,
  lastActiveAt: 0,
}
// 非响应式控制器：Map<pluginId, { refs, observer, timers, enhanceCleanup, colorWatch, seqs }>
```

### 4.2 生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> idle: 无条目
    idle --> loading: openWorkbench(pluginId)\n路由进入/托盘无记录
    loading --> active: 插件元数据就绪\niframe 挂载（首载）
    loading --> error: API 失败/加载失败
    error --> active: 重试/刷新
    error --> closing: 关闭

    active --> minimized: minimize()\n或路由离开工作台
    minimized --> active: restore()/切换回来\n（仅 CSS 可见性，零重载）

    active --> active: 显式刷新\n(epoch++ 重建当前 pane)
    active --> active: 切换 console/workbench\n(可见性切换，零重载)
    minimized --> minimized: 插件状态提示更新\nToken 续约广播（不重载）

    active --> closing: close()/closeAll()/logout/淘汰
    minimized --> closing: close()/closeAll()/logout/淘汰
    closing --> [*]: 移除条目、销毁 iframe 与控制器
```

**事件转换表**

| 当前状态 | 事件 | 守卫/条件 | 动作 | 目标状态 | 网络/iframe 影响 |
| --- | --- | --- | --- | --- | --- |
| idle | 路由进入 `/workbench/:id` | 无条目 | 创建条目；加载插件元数据；解析并冻结 URL；挂载 slot | loading → active | 1 次元数据请求 + iframe 首次加载 |
| idle | 托盘/代码调用 `open(id)` | 无条目 | 同上，并 push 路由 | loading → active | 同上 |
| loading | 元数据/iframe 成功 | 最新请求序号 | 设置 ready，应用增强/色彩 | active | 首次加载完成 |
| loading / active | 加载失败（API / 错误文档 / 30s 超时） | workbench 失败优先回退 console | `fallbackToConsole` 或 `loadError` | active（含错误遮罩）或 error | 回退不增加新条目 |
| active | `minimize(id)` | 路由属于该 id | 记录 `lastActiveAt`；phase=minimized；`router.replace(fallback)` | minimized | **零网络/零重建** |
| active | 路由离开到非工作台 | 非显式 close | 同上（自动最小化） | minimized | **零网络/零重建** |
| active | 路由进入另一工作台 B | B 存在或新建 | A→minimized；B 激活（存在则零请求，新则加载） | B active | 切换零影响 A |
| minimized | `restore(id)` | 条目存在 | `activeId=id`；phase=active；`router.push('/workbench/id')`；切 `.is-active` | active | **零网络/零重建** |
| active | `switchToConsole/Workbench` | 双 iframe 已挂载 | 仅切换 pane 可见性类，保留两个 iframe 状态 | active | 零网络/零重建 |
| active | `reloadPane(id, pane)` | 显式点击刷新/配置保存 | 仅递增对应 `epoch`；重新等待就绪、重新应用增强 | active | 仅当前 pane 重新请求 |
| active/minimized | Token 续约 | 同用户、新 token 非空 | `broadcastToken`；不修改冻结 URL；不重建 iframe | 不变 | 仅 postMessage |
| active/minimized | Token 清空/用户变化 | `!next` 或身份不同 | `closeAll({ immediate: true })`；销毁全部 iframe；清空托盘 | 条目全部 closing→idle | iframe 销毁；无额外请求 |
| active/minimized | `close(id)` | 条目存在 | 若为活动条目先离开路由；清理增强/监听；iframe `about:blank` 后移除；删除条目 | closing → idle | 中止该帧 |
| active/minimized | `closeAll()` | 用户确认/登出 | 逐个 close；活动条目先离开路由 | closing → idle | 全部销毁 |
| active/minimized | 新条目导致超上限 | 存在 `minimized` 候选 | 按 `lastActiveAt` 升序淘汰最旧 | 被淘汰条目 closing→idle | 被淘汰帧销毁 + Toast |
| minimized | 插件停止/重启 | 外部状态变化（如有） | 仅更新 `pluginState`/提示文案 | minimized | 零重载 |
| minimized | 显式 `reloadPane`（如未来支持） | 仅用户操作 | 重建该 pane | minimized | 仅该帧 |
| minimized | 插件被卸载且被显式操作触发 | item 404 | 设置 `loadError`；可关闭 | minimized/active | 下一次显式加载失败 |

### 4.3 不变量（测试必须守住）

1. **零移动不变量**：从 `active/minimized` 之间转换时，iframe DOM 节点引用（`iframeRef`）、`src` 属性、Vue `key` 均不得变化；`epoch` 仅在显式刷新时递增。
2. **单活动不变量**：同一时刻最多一个条目 `phase === 'active'`（对应 `/workbench/:id`）；其余存在条目为 `minimized`。
3. **可见性不变量**：非活动槽位必须同时具备 `visibility: hidden`、`opacity: 0`、`pointer-events: none`、`inert`、`aria-hidden="true"`；禁止 `display: none`。
4. **恢复零请求不变量**：恢复已有条目不调用 `http`、不调用 `loadPlugin`、不修改 `consoleUrl/workbenchUrl`。
5. **几何稳定不变量**：最小化/恢复不改变槽位的 `width/height`（仅 `collapsed` 改变 `frameTop`）。
6. **来源校验不变量**：只有活动条目 iframe 的 `postMessage` 能触发导航/打开工作台；后台帧消息被丢弃；无任何视图裸注册 `message` 监听。
7. **登出清空不变量**：`auth.token` 为空或用户变化后，`entries` 为空、DOM 中无工作台 iframe、dock 的 `workbench-tray` 动作不可见。
8. **行数不变量**：所有新增/修改的非视图模块 <= 400 行（门禁口径）；视图 <= 2000 行。

---

## 5. 模块拆分与文件改动清单

> 行数为预估；实施后以 `frontend-gate.cjs` 实测为准。所有新增文件 UTF-8 无 BOM、LF 换行。

### 5.1 新增模块

| 文件（相对 `wwwroot/app/`） | 预估行数 | 职责 | 关键门禁约束 |
| --- | --- | --- | --- |
| `store/workbenchPool.js` | ~320 | 响应式条目表、FSM 动作、容量/LRU、插件元数据加载与缓存、URL 冻结、路由绑定（`bindWorkbenchRouter`）、Token 广播/登出清理、托盘开合状态、`lastNonWorkbenchPath` | 不得 import views/components；存储仅用 `readUiStorage/writeUiStorage`；网络仅用 `api/client.js` 的 `http`；<=400 |
| `utils/workbenchFrameRegistry.js` | ~140 | 非响应式映射：`pluginId -> { getActiveIframe, getIframe(pane), postEnv, applyEnhance, startColorWatch, stopColorWatch, dispose, reloadPane }`；供 store 调用 DOM 能力而不直接 import 组件 | `store -> utils` 合法；<=400 |
| `components/workbench/WorkbenchFrameHost.js` | ~130 | 顶层固定帧层；遍历池条目渲染 `WorkbenchFrameSlot`；挂载唯一 `usePluginIframeBridge`（动态活动目标）；同步 `activeId`/拖拽态；`data-workbench-frame-host="true"`；仅使用 `visibility`/`inert` 控制 | 含 `<iframe`（位于子组件）但本文件若含 `@pointerdown`/`useFloatingDrag` 需满足 `FE-IFRAME-DRAG-GUARD`；不得裸 `message` 监听；<=400 |
| `components/workbench/WorkbenchFrameSlot.js` | ~320 | 单条目双 iframe 槽位；迁移 `WorkbenchView.js:126-226, 448-497` 的就绪等待、错误回退、PWA/Paseo 探测、`lwt:env` 投递；`applyWorkbenchEnhancers` 与 `watchWorkbenchColor` 生命周期；向 registry 注册控制器；绑定色板变量；iframe 显式 `pointer-events-none` 拖拽守卫；`data-workbench-frame-slot` | `FE-IFRAME-DRAG-GUARD`；`FE-TOKEN-*`；无 fetch/storage；<=400 |
| `components/workbench/WorkspaceTrayHost.js` | ~110 | 通过 `useFloatingActionRegistration` 注册 `workbench-tray` 动作并响应式更新 `badgeCount/ariaLabel/visible`；渲染 `WorkspaceTrayPopover`（受 `pool.trayOpen` 控制）；`render()` 返回 `null` 或仅 Teleport 子组件 | 不新增悬浮 DOM（沿用 DOCK-13 测试约束）；<=400 |
| `components/workbench/WorkspaceTrayPopover.js` | ~300 | Teleport 到 `body` 的托盘管理弹层；桌面右下浮层 + 移动端底部抽屉；列表（恢复/关闭）、关闭全部二段确认、空态、Esc/外点关闭、焦点返回；`data-workspace-tray="true"` + `data-assistant-fab="true"` | `FE-POPOVER-TELEPORT`；`FE-ARIA-DIALOG`；`FE-MODAL-BACKDROP-DISMISS`；`FE-FIXED-OVERLAY-MARGIN`；`FE-CONTAINER-HEIGHT-LIMIT`；`FE-TOKEN-*`；`FE-ICON-EMOJI`；<=400 |

### 5.2 修改模块

| 文件 | 改动 | 行数影响 / 预算 |
| --- | --- | --- |
| `components/AppLayout.js` | **先抽取**顶栏到 `components/AppHeader.js`（~220 行）与移动端抽屉到 `components/AppMobileDrawer.js`（~130 行），把 `AppLayout` 降至约 230–260 行；再新增导入/挂载 `<WorkbenchFrameHost />`、`<WorkspaceTrayHost />`，调用 `bindWorkbenchRouter(router)`，调整 `auth.token` watch 的续约/登出分支；清理时解绑 | 当前门禁口径 400 行；抽取后余量充足；必须保留 `<KeepAlive>`（`FE-KEEPALIVE-ROUTE`）；抽取组件需满足 `FE-ARIA-DIALOG`（移动端抽屉已有 `role="dialog"`）与模板规则 |
| `views/WorkbenchView.js` | 移除 iframe DOM、`loadPlugin/resetPluginState/wait/fallback/handleIframeLoad/usePluginIframeBridge/applyEnhance` 的 DOM 逻辑；改为读取 `activeEntry`；保留工具条、折叠胶囊拖拽、配置抽屉、增强弹层、加载/错误遮罩；新增「最小化到托盘」按钮（头部 + 折叠胶囊）；刷新/配置保存改走 pool；`collapsed` 写入 entry 并同步 `frameTop`；`dragging` 写入 entry | 当前 688 行；移除 iframe/加载代码后约 400–480 行，远低于视图 2000 行上限；模板不再含 `<iframe>`；不再导入桥（同步更新契约脚本） |
| `components/FloatingActionDock.js` | 三处动作按钮渲染可选 `badgeCount`（移动端单按钮、桌面堆叠、Speed-Dial 菜单项）；不新增其他逻辑 | 当前 396 → 预计 399 行（<=400） |
| `store/floatingActions.js` | `normalizeDescriptor` 增加 `badgeCount` 非负整数归一化；描述符保留字段 | 当前 220 → ~225 行 |
| `composables/usePluginIframeBridge.js` | 兼容现有 `iframeRef/isActiveRef` 用法；支持动态目标解析（`resolveTarget` 或动态 `iframeRef`）；导出 `postPluginEnvToFrame`；保持来源校验、成对监听与 `postPluginEnv` 返回值契约 | 当前 81 → ~130 行；保持 `verify-ui-and-agent-contracts.mjs:186-216` 的正则契约 |
| `utils/icons.js` | 新增 `tray`（或 `minimize-to-tray`）图标路径 | +1 行；不得使用 emoji |
| `design-system/components.css` | 新增 `.workbench-frame-host` / `.workbench-frame-slot` / `.is-active` / `.workspace-tray-*` / `.floating-dock-badge` 等样式，全部使用语义令牌；禁止 `display:none` 保活、禁止 `transition-all` | 仅 CSS；同步 `index.html:12-16` 五个 `?v=` 为 `20261218g` |
| `assistant/AssistantScreenshot.js` | `isExcludedNode` 追加 `data-workbench-frame-host`、`data-workspace-tray`（或依赖 `data-assistant-fab` 双保险） | +1~2 行 |
| `assistant/registry-dom.js` | `isAssistantOwnElement` 追加同样两个属性 | +1~2 行 |
| `router/index.js` | **无需改动**（保留 `/workbench/:id` 与 `keepAlive: true`）；如实施时决定去除工作台视图 KeepAlive，需确认 `FE-KEEPALIVE-ROUTE` 仅约束 `/plugins` 且补充回归测试 | 无变化优先 |
| `scripts/verify-ui-and-agent-contracts.mjs` | 消费者清单把 `WorkbenchView.js` 替换为 `components/workbench/WorkbenchFrameHost.js`（及其桥使用方式），保持桥自身正则断言 | 必要契约同步 |
| `tests/frontend/workbench-iframe-loading.test.mjs` | 将 WB-01..WB-09 的插件加载/回退/直达断言迁移到 `store/workbenchPool.js` + `WorkbenchFrameSlot` 测试夹具（或保留 store 等价导出）；新增最小化恢复零重载断言 | 测试迁移，不得降低既有行为覆盖 |
| `tests/frontend/floating-dock.test.mjs` | 增加 `badgeCount` 归一化/渲染断言；保持既有 DOCK-01..15 与 CSS 版本一致断言 | 仅追加 |
| `docs/` 与前端门禁（可选） | 可在 `frontend-gate.cjs` 增补规则 `FE-WORKBENCH-PERSISTENT-IFRAME`：断言 `WorkbenchView.js` 不含 `<iframe`，Frame Host/Slot 使用 visibility 而非 `v-if` 切换活动条目的 iframe，且 iframe 标签含 `pointer-events-none` 绑定；同步 `docs/dev/architecture-gates.md` | 属于门禁增强，建议在实现项中与测试一起落地；若新增规则需遵守基线只减不增原则 |

### 5.3 依赖方向与复用关系

```text
views/WorkbenchView.js
  -> store/workbenchPool.js
  -> store/auth.js (token/userName only if needed)
  -> components/plugins/WorkbenchEnhancePopover.js (保留)
  -> components/plugins/PluginConfigDrawer.js (保留)
  -> utils/workbenchColor.js (仅样式/预设展示，如需)

store/workbenchPool.js
  -> api/client.js (http, readUiStorage, writeUiStorage)
  -> config.js (API)
  -> utils/pluginUrlResolver.js
  -> utils/workbenchFrameRegistry.js
  -> store/auth.js (token 获取；同层允许)

components/workbench/WorkbenchFrameSlot.js
  -> utils/workbenchFrameRegistry.js
  -> utils/workbenchEnhancer.js
  -> utils/workbenchColor.js
  -> utils/pluginUrlResolver.js (仅类型/URL 判断，如需)
  -> store/workbenchPool.js (更新状态)
  -> store/auth.js

components/workbench/WorkbenchFrameHost.js
  -> components/workbench/WorkbenchFrameSlot.js
  -> composables/usePluginIframeBridge.js
  -> store/workbenchPool.js

components/workbench/WorkspaceTrayHost.js
  -> store/floatingActions.js (useFloatingActionRegistration)
  -> store/workbenchPool.js
  -> components/workbench/WorkspaceTrayPopover.js

components/workbench/WorkspaceTrayPopover.js
  -> components/AppIcon.js
  -> components/EmptyState.js
  -> store/workbenchPool.js
  -> store/auth.js (不直接使用)
```

禁止事项：`store/` 不 import 组件/视图；`components/` 不 import `views/`；任何组件不裸用 `fetch/localStorage/sessionStorage`；不新增第三方依赖、不引入构建步骤；不改后端 API/协议、不做数据库迁移。

---

## 6. 边界情况与处理

| 场景 | 处理策略 | 验证点 |
| --- | --- | --- |
| **Vue KeepAlive 失活导致重载** | iframe 完全移出路由视图，挂载在 AppLayout 顶层常驻宿主；路由切换不卸载宿主 | 最小化/恢复后 iframe 节点引用相同、`src` 不变、计数器/WebSocket 状态保留 |
| **移动端 Speed-Dial** | 托盘动作注册到 dock；>=2 动作时进入菜单，`runAction` 先关菜单；弹层为底部抽屉 `z-sheet`；仅剩单动作时直触按钮；徽标计数可见；44px 触控 | `<768px` 展开/收起、外点关闭不误关弹层、Esc 关闭、托盘打开期间遮罩正确 |
| **拖拽避让（dock / 折叠胶囊）** | 折叠胶囊拖拽时写 `entry.dragging`，iframe 绑定 `pointer-events-none`；dock 桌面拖拽仅在非活动工作台页面出现，隐藏槽位 `pointer-events:none`；`useFloatingDrag` 不把移动端注册进协调器（保持 DOCK-07） | 拖拽经过 iframe 上方不丢事件；移动端无残留 transform；`FE-IFRAME-DRAG-GUARD` 通过 |
| **主题 / 色板同步** | 冻结 URL；最小化只暂停色彩采样不清理注入样式；恢复重挂监听并复用已存 `paletteStyle`；Frame Slot 与外壳同时消费色板变量；全局亮暗随语义令牌自动切换 | 恢复后 iframe 样式未丢、主色未闪烁；增强弹层「应用」立即生效；跨域 iframe 显示 `cross-origin` 且不报错 |
| **Token 续约** | 同用户续约仅广播新 Token（`LWT_PLUGIN_ENV` / `lwt:env`），不改 iframe `src`；不销毁条目 | 续约后 iframe 不重载、网络无 document 请求；新 Token 已送达 |
| **登出 / 身份切换** | `auth.token` 空或用户变化触发 `closeAll`：iframe 先 `about:blank` 再移除、清空池/托盘/dock 动作；保留 `keepAliveEpoch` 清理其他视图 | 登出后 DOM 无工作台 iframe、托盘动作消失、重新登录无旧账号页面残留 |
| **插件停止/重启（最小化期间）** | 恢复不自动 reload、不请求；显示非阻塞状态提示；用户显式刷新才重建当前 pane | 停止插件后恢复不触发网络；提示可见；刷新后恢复加载/回退逻辑 |
| **插件卸载** | 显式打开/刷新遇到 404 显示错误并允许关闭；不新增全局卸载钩子 | 卸载后托盘可关闭残留条目；不崩溃 |
| **显式刷新按钮** | 仅递增当前 pane 的 `epoch`，只重建该 iframe；等待/回退逻辑沿用；不触碰其他条目 | 刷新触发且仅触发当前 pane 的文档请求；其他最小化条目状态不变 |
| **深链到另一工作台** | 路由 `afterEach` 解析新 id：已有则激活，否则新建；旧活动条目自动最小化；超出容量按 LRU 淘汰最旧最小化条目（不淘汰新激活条目），并 Toast | 深链切换 A→B 后 A 仍在托盘；恢复 A 零重载；容量淘汰提示 |
| **浏览器返回 / 自动最小化** | 路由离开工作台自动最小化；显式「返回插件中心」与托盘「关闭」才销毁 | 返回普通页后托盘计数 +1；恢复零重载；返回按钮为销毁路径 |
| **控制台/工作台双 pane** | 每条目两个 iframe 均常驻；切换仅改可见性类（不用 `v-show` 的 `display:none`）；各自独立 epoch/ready/错误回退 | 切换 pane 不重建、不丢状态；Paseo 工作台错误回退只影响 workbench 帧 |
| **UI 助手 DOM 快照/截图** | Frame Host 与 Tray Popover 标记 `data-workbench-frame-host` / `data-workspace-tray` 并加入 `AssistantScreenshot.js`、`registry-dom.js` 排除；iframe 内部不遍历 | 助手快照/签名不含工作台 iframe 与托盘文本；现有 `assistant-mvp.test.mjs` 通过 |
| **多工作台并发内存** | 默认上限 3（移动端 2）；每入口最多 2 iframe；LRU 淘汰最小化条目；托盘显示「关闭全部」二段确认 | 打开第 4 个最小化工作台触发最旧淘汰与 Toast；关闭全部释放所有槽位 |
| **整页刷新 / 浏览器崩溃** | 运行时状态不可跨整页刷新保存；清空池；`lwt_workbench_entries` 仅用于重新打开 URL | 刷新后托盘为空、工作台正常重载（文档明确边界） |
| **`isPublic`（登录页）** | `WorkbenchFrameHost`/`WorkspaceTrayHost` 在公开路由不渲染或池已清空；登出即销毁 | 登录页无隐藏 iframe、无托盘动作 |
| **移动端低高度视口** | dock 层叠（`--tabbar-height`）与底部抽屉 `max-h-[78dvh]` 自适应；托盘面板避开安全区 | `max-height: 700px` 与 `max-width: 767px` 下可操作 |

---

## 7. 验收标准与测试计划

### 7.1 自动化测试

| 层级 | 用例（建议） | 断言 |
| --- | --- | --- |
| Store FSM 单元测试（Node `vm`，参考 `floating-dock.test.mjs:13-24` 的加载方式） | `WT-01` 打开/激活/最小化/恢复/关闭转换 | phase 转换正确；最小化/恢复不改变 `consoleUrl/workbenchUrl/consoleEpoch/workbenchEpoch/consoleReady/workbenchReady` |
| | `WT-02` LRU 淘汰与容量 | 上限 3/2；只淘汰 `minimized` 且最旧；活动条目不淘汰；Toast 回调 |
| | `WT-03` 路由绑定 | 进入 `/workbench/A` 创建；进入 `/plugins` 最小化不销毁；进入 `/workbench/B` A 最小化 B 激活；深链命中已有条目不加载 |
| | `WT-04` 显式刷新 | 仅递增指定 pane `epoch`；其他帧与条目不变 |
| | `WT-05` 并发/关闭全部/关闭单个 | 活动/最小化分别关闭；`lastNonWorkbenchPath` 回退正确；关闭全部清空池与托盘状态 |
| | `WT-06` 鉴权 | Token 续约同用户仅广播且不销毁/不重建；空 Token 或用户变化销毁全部；不发起 `http` 恢复请求 |
| | `WT-07` 插件状态提示 | 最小化期间状态变化不改 iframe/不触发 fetch；恢复只更新提示 |
| 组件/模板契约测试（Node `vm` + 源码断言，参考 `floating-dock.test.mjs`、`workbench-iframe-loading.test.mjs`） | `WT-08` 常驻宿主与可见性 | Frame Host 模板/逻辑不使用 `v-if` 切换已有条目；槽位用 `.is-active` + `visibility` + `inert` + `aria-hidden`，无 `display:none` 保活；`src`/`key` 只受显式 `epoch` 控制 |
| | `WT-09` 双 iframe 与拖拽守卫 | iframe 标签含 `pointer-events-none` 绑定；`dragging` 为真时生效；`FE-IFRAME-DRAG-GUARD` 通过 |
| | `WT-10` 消息桥安全 | 仅 `usePluginIframeBridge` 注册 `message`；后台帧消息不触发导航；动态工作台回调只作用于活动条目；契约脚本通过 |
| | `WT-11` 托盘 UI 契约 | Teleport 到 body；`role="dialog"`/`aria-modal`/`aria-label`/`@click.self`；列表容器有高度约束；空态；无 emoji；按钮阻止右键菜单；关闭全部二段确认 |
| | `WT-12` 助手排除 | 新属性加入 `AssistantScreenshot.js` 与 `registry-dom.js`；`assistant-mvp.test.mjs` 通过 |
| | `WT-13` 行数/令牌/契约 | `frontend-gate.cjs`、`token-lint.cjs`、`verify-ui-and-agent-contracts.mjs` 全通过；`AppLayout`/`FloatingActionDock`/新非视图模块 ≤400 行 |
| 既有测试回归 | `floating-dock.test.mjs` DOCK-01..15、`workbench-color-follow`、`workbench-prefs-sync`、`workbench-iframe-loading`（迁移后 WB-01..09）、`mobile-responsive-gates`、`overflow-and-clip-guard`、`navigation-and-mobile-ui-gates`、`assistant-mvp` | 全绿；新增 `badgeCount` 不破坏排序/可见性/移动端直触与 Speed-Dial |

建议命令（实现项落地后执行）：

```powershell
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/token-lint.cjs
node scripts/verify-ui-and-agent-contracts.mjs
node --experimental-vm-modules --test `
  tests/frontend/floating-dock.test.mjs `
  tests/frontend/workbench-iframe-loading.test.mjs `
  tests/frontend/workbench-color-follow.test.mjs `
  tests/frontend/workbench-prefs-sync.test.mjs `
  tests/frontend/assistant-mvp.test.mjs `
  tests/frontend/mobile-responsive-gates.test.mjs `
  tests/frontend/navigation-and-mobile-ui-gates.test.mjs `
  tests/frontend/overflow-and-clip-guard.test.mjs
```

### 7.2 真机/在线验收（需在实现项执行）

1. **零重载/零请求硬指标**：进入一个有持续状态的插件工作台（例如 Paseo / web-vscode / cloudcli，打开终端执行输出或编辑器输入未保存内容）→ 记录 iframe 节点引用（可在控制台临时标记 `window.__wbFrame`）与 Network 面板请求计数 → 点击「最小化到托盘」→ 切到 `/plugins` → 从托盘恢复：
   - iframe 节点引用不变、`src` 不变；
   - Network 面板无新的 document/asset/API 请求（不含无关页面轮询）；
   - 终端滚动回显/编辑器未保存内容/WebSocket 连接保持，页面内状态零丢失；
   - 恢复操作主观瞬时（目标 < 100ms，无 loading 遮罩闪烁）。
2. **多工作台切换**：打开 A 最小化，打开 B 最小化，托盘列出两条；恢复 A、再恢复 B 均零重载；验证 LRU 上限与「关闭全部」二段确认。
3. **显式刷新**：点击刷新仅当前 pane 重新加载；最小化状态其他工作台不受影响。
4. **鉴权**：同用户 Token 续约（或模拟 `auth.token` 变更）不重载 iframe；登出后 iframe 全部销毁、托盘消失；重新登录无旧页面内容。
5. **移动端**：`<768px` 下 Speed-Dial 展开进入「工作区托盘」、抽屉可滚动、44px 按钮、遮罩点击关闭、Esc 关闭；低高度视口（`max-height: 700px`）布局正常。
6. **拖拽与层级**：折叠胶囊拖拽跨过 iframe 不卡死；活动工作台覆盖 dock；最小化后 dock 显示计数徽标。
7. **助手隔离**：打开 UI 助手请求 DOM 快照/截图，确认不包含工作台 iframe 内容与托盘弹层文本。
8. **插件生命周期**：最小化期间停止/重启插件，恢复不自动重载，提示可见；手动刷新恢复正确。
9. **门禁**：上述自动化命令全部通过；若在目标环境执行，按 `AGENTS.md` 使用 `-FrontendOnly` 静态热更到 Dev/ProdForDev 实例验证，不动正式生产。

### 7.3 回滚策略

- **无后端/数据库/协议变更**：本方案只涉及 `wwwroot/app` 前端静态资源与测试/契约脚本；无数据迁移、无持久化格式变更（`lwt_workbench_entries` 保持原格式）。
- **代码回滚**：实现项按独立提交落地；回滚时 `git revert` 对应提交，或恢复上一版本的 `wwwroot/app` 静态文件；通过现有前端静态热更（`scripts/deploy-remote.ps1 -FrontendOnly`，约 4–5 秒）即可回退目标环境，无需重建镜像/容器。
- **运行时降级**：若需在前端保留开关，可在 `store/workbenchPool.js` 导出 `ENABLE_WORKBENCH_TRAY = true/false`；关闭时隐藏「最小化到托盘」按钮与 `workbench-tray` 动作，`/workbench/:id` 保持旧式进入/离开（iframe 由 Frame Host 管理仍在内存中，或按开关回退为视图内 iframe 的旧路径需避免双路径复杂度——推荐回滚直接用 git/静态资源版本，不长期保留双路径）。
- **回滚影响**：回滚后页面刷新会丢弃所有保活 iframe（与当前行为一致）；无持久化脏数据；不影响插件进程、终端会话与数据库。
- **回滚验证**：回滚后重跑前端门禁与工作台基本打开/关闭/控制台切换回归，确认无残留托盘动作与空白工作台。

---

## 8. 实施顺序建议（给后续实现项）

1. 抽取 `AppHeader.js` / `AppMobileDrawer.js`，使 `AppLayout` 脱离 400 行红线；跑门禁确认基线不变。
2. 新增 `store/workbenchPool.js` + `utils/workbenchFrameRegistry.js`，编写 `WT-01..07` 单元测试（先失败后实现）。
3. 新增 `WorkbenchFrameHost.js` / `WorkbenchFrameSlot.js`，迁移 `WorkbenchView` 的 iframe 加载/等待/回退/增强逻辑、桥与拖拽守卫；更新 `usePluginIframeBridge.js` 与契约脚本/既有 WB 测试。
4. 改造 `WorkbenchView.js` 为外壳，新增最小化入口；接管 `collapsed/frameTop/dragging`。
5. 扩展 `floatingActions.js` + `FloatingActionDock.js` 的 `badgeCount`，新增 `WorkspaceTrayHost.js` / `WorkspaceTrayPopover.js`、CSS 与图标、`index.html` 版本号。
6. 接入 `AppLayout` 与鉴权 lifecycle，补充助手排除、测试与在线验收，最后按 `docs/ui/standards/frontend-ui-and-interaction-handbook.md` 检查双端视觉与交互。

---

*本方案基于 2026-12-18 工作区实测源码编写；所有行号与门禁规则以该版本为准。*
