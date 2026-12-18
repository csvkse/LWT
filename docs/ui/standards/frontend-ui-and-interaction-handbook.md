# LinuxWebTool 前端移动端与桌面端 UI / 交互设计规范与工程手册

> 本文档为 LinuxWebTool (LWT) 全站前端（纯原生 Vanilla ESM + Vue 3 + Tailwind Play CDN + 自托管 Design Tokens）的**长期工程活文档**。沉淀双端（桌面端 `>= 768px` / 移动端 `<= 767px`）设计令牌、页面结构、组件交互、可插拔悬浮操作坞、防闪烁稳定性机制、高频踩坑复盘与自动化门禁，供后续所有新页面、新弹窗与插件开发直接复用。

---

## 1. 架构前提与设计原则

1. **零构建直出**：主系统前端无 Webpack/Vite 构建流程，直接加载 `src/LinuxWebTool.WebHost/wwwroot/app/design-system/*.css` 与本地自托管 `./vendor/tailwind.js`。
2. **令牌驱动、双端分治**：
   - 桌面端追求高信息密度、多列表格与快捷运维效率；
   - 移动端（`<= 767px`）坚持**单行主工具栏 + 折叠抽屉 + 零横向滚动卡片 + 单入口悬浮坞 + 紧凑贴底页脚**，首屏优先露出核心业务内容。
3. **门禁即契约**：所有样式、布局、组件体积与交互约束均由自动化脚本强制守卫，禁止用扩充基线或手写 `!important` 绕过。

---

## 2. 设计令牌体系（Design Tokens）

令牌文件按加载顺序位于 `src/LinuxWebTool.WebHost/wwwroot/app/design-system/`：
1. `tokens.primitive.css`（基础色阶、字号、间距、圆角、控件高度、海拔、移动端令牌）
2. `tokens.semantic.css`（语义底色、文字、边框、状态色，支持暗/亮主题翻转）
3. `foundations.css`（Reset、`scrollbar-gutter: stable`、焦点环、海拔类 `.z-*`、滚动锁）
4. `components.css`（`.panel`、`.btn`、`.input`、`.select`、`.badge`、`.mobile-toolbar`、`.floating-dock`、`.empty-state` 等）
5. `shell.css`（顶栏、`.mobile-tabbar`、`.terminal-keybar`、低高视口适配）

### 2.1 基础与桌面端核心令牌

| 类别 | 令牌 | 值 / 约束 |
| :--- | :--- | :--- |
| **字号** | `--font-display / h1 / h2 / h3 / body / meta` | `28 / 20 / 16 / 14 / 14 / 12px`（**最小字号 `12px = text-xs`**，禁止 `text-[11px]`） |
| **间距** | `--space-1` ~ `--space-8` | `4 / 8 / 12 / 16 / 24 / 32 / 48 / 64px`（4pt 基） |
| **圆角** | `--radius-xs / sm / md / lg / xl / pill` | `4 / 6 / 8 / 12 / 16 / 999px`（父容器圆角 ≥ 子控件圆角） |
| **控件高度** | `--control-sm / md / lg` | `28 / 36 / 44px` |
| **布局高度** | `--nav-height` / `--tabbar-height` | `56px` / `64px`（低高视口 `<= 700px` 自动降为 `0px`） |
| **海拔（z-index）** | `.z-base(0) < .z-sticky(10) < .z-nav(40) < .z-fab(41) < .z-overlay(60) < .z-dropdown(70) < .z-modal(80) < .z-sheet(85) < .z-toast(90) < .z-command(95)` | 严禁硬编码 `z-[999]` |

### 2.2 移动端专属令牌（`@media (max-width: 767px)`）

核心理念：**视觉高度克制在 `36px / 32px` 档，避免按钮撑成笨重方砖；触控热区由 `.hit-target::after` 伪元素隐式向外扩充 `6px` 补足 `44px` 易点范围**。

| 令牌 / 组件类 | 值 | 用途与约束 |
| :--- | :--- | :--- |
| `--mobile-control-h` | `36px` | 移动端常规控件统一高度：工具栏内 `.input` / `.select` / `.btn` / `.btn-xs` 严格等高 |
| `--mobile-control-h-sm` | `32px` | 卡片内操作按钮、筛选胶囊（`.mobile-chip`）紧凑高度 |
| `--mobile-control-px` / `--mobile-control-font` | `10px` / `13px` | 移动端控件水平内边距与字号 |
| `--mobile-radius-control` | `var(--radius-md)` | 移动端控件统一圆角 |
| `--mobile-toolbar-pad` / `--mobile-toolbar-gap` | `6px 8px` / `6px` | `.mobile-toolbar` 容器内边距与子项间距 |
| `--mobile-hit-inflate` | `6px` | `.btn.hit-target::after` 隐式热区外扩量 |
| `.mobile-icon-btn` | `36×36px` | 工具栏方形图标按钮（如刷新） |
| `.mobile-chip` | `32px` | 终端/筛选快捷指令紧凑胶囊 |

> [!IMPORTANT]
> **静态资源缓存版本铁律**：后端 `PipelineExtensions.cs` 对 `/app/design-system/*` 设置了 `max-age=604800`（7 天强缓存）。**凡修改 `design-system/*.css`，必须同步递增 `wwwroot/app/index.html` 中 5 个 `<link>` 的 `?v=YYYYMMDDx` 查询串**，否则真实浏览器会继续加载旧缓存。

---

## 3. 双端页面结构与交互规范

### 3.1 页头、导航与页脚（`AppLayout.js`）
- **去重标题**：移动端顶部导航栏已展示当前页面名称，页面正文中与顶栏重复的 H1/副标题在移动端必须使用 `hidden md:block` / `hidden md:flex` 隐藏（桌面端保留）。
- **低高视口自适配**：`@media (max-height: 700px) and (max-width: 767px)` 自动隐藏顶部 `.app-header` 与底部 `.mobile-tabbar`（将 `--nav-height` 与 `--tabbar-height` 置为 `0px`），把垂直空间 100% 还给内容区；同时通过 `composables/useLowHeightNavDock.js` 自动向 `FloatingActionDock` 注册「菜单导航」与「全局快搜」动作项，单手从右下角 Speed-Dial 统一完成切页与检索。
- **页脚与底部留白**：
  - 移动端展示极简紧凑单行页脚（`LinuxWebTool · 仅限内网使用`，`py-2 text-xs text-fg-muted`）；桌面端展示完整说明（`py-3`）。
  - `.app-main` 移动端底部间距保持紧凑 `0.75rem`；`.list-viewport` 内部 `padding-bottom: 3.5rem`（刚好让末行滚出单个 `44px` 悬浮坞，杜绝 `8rem`+`5rem` 双重黑边）。
  - `.mobile-tabbar-space` **必须限定在 `@media (max-width: 767px)` 内**，防止桌面端页脚被误加 `76px` 底部黑边。

### 3.2 移动端单行折叠工具栏（`.panel.mobile-toolbar`）
所有含搜索、筛选、分组、统计或多项操作的视图，移动端顶部**禁止多层卡片堆叠**，必须收敛为一行：
```html
<div class="panel mobile-toolbar md:hidden" data-testid="xxx-mobile-toolbar">
  <input v-model="query" type="search" class="input min-w-0" placeholder="搜索…" aria-label="搜索" />
  <button type="button" class="btn btn-xs hit-target whitespace-nowrap shrink-0"
          :aria-expanded="String(filtersOpen)" aria-controls="xxx-mobile-filters"
          @click="filtersOpen = !filtersOpen">
    <AppIcon name="sliders" :size="14" /> 筛选
  </button>
  <button type="button" class="btn btn-xs hit-target mobile-icon-btn shrink-0"
          aria-label="刷新" @click="load()"><AppIcon name="refresh" :size="14" /></button>
  <button type="button" class="btn btn-xs btn-primary hit-target whitespace-nowrap shrink-0"
          @click="openCreate()"><AppIcon name="plus" :size="14" /> 新建</button>
</div>
<div v-if="filtersOpen" id="xxx-mobile-filters" class="md:hidden panel p-2.5 flex flex-wrap gap-1.5">
  <!-- 次要筛选/统计/分组操作 -->
</div>
```
- **铁律**：
  1. 工具栏容器禁止加 `flex-wrap`；主输入框必须带 `min-w-0`（CSS 自动赋予 `flex: 1 1 0%; width: auto`）；
  2. 工具栏内所有 `.btn` 必须带 `hit-target` 与 `whitespace-nowrap`，**禁止手写 `!py-*` / `!px-*` / `!h-*` / `min-h-[*]` / `text-xs` 覆写控件高度或字号**；
  3. 折叠触发按钮必须声明 `aria-expanded` 与 `aria-controls`（对应受门禁 `FE-MOBILE-TOOLBAR-COLLAPSE` 校验）。

### 3.3 数据表格与空态规范
- **零横向滚动表格（`FE-MOBILE-NO-HSCROLL-TABLE`）**：凡视图或子组件（`app/views/*.js` 与 `app/components/**/*.js`）中存在 `min-w-[>=24rem]` 的宽 `<table>`，必须同时提供：
  - 桌面端：`hidden md:block`（或 `hidden lg:block`）渲染原表格；
  - 移动端：`md:hidden`（或 `lg:hidden`）渲染紧凑卡片/键值列表，卡片底部操作栏统一使用 `.card-actions` 或等宽紧凑 `btn btn-xs hit-target`。
- **统一空态（`EmptyState`）**：禁止手写简陋纯文本空态或缩进窄卡片；统一包在 `panel w-full` 中复用 `components/EmptyState.js`（图标 + 标题 + 简明说明 + 主操作按钮）。
- **诊断/帮助/警告块默认折叠**：如媒体转码硬件加速探针详情、安装引导等大段说明默认折叠为单行状态条，首屏优先呈现核心表单或列表。

### 3.4 弹窗、表单、徽章与图标规范
- **表单网格**：所有两列弹窗/表单网格统一写 `grid-cols-1 sm:grid-cols-2`，禁止移动端硬写 `grid-cols-2` 把输入框或复选卡片挤成细长竖条。
- **单层滚动**：弹窗/抽屉内层滚动列表仅在 `md:` 及以上启用独立滚动，移动端保持整弹窗单层自然滚动，杜绝双滚动条。
- **防折字与防徽章叠字**：开关/单选标签配 `whitespace-nowrap` 或允许父容器 `flex-wrap` 换行，禁止挤成一字一行竖排；长文本芯片/命令白名单使用 `max-w` + `truncate` 或可换行块，禁止固定高度单行 `.badge` 换行溢出叠字。
- **统一图标体系**：业务界面一律使用 `<AppIcon name="..." :size="14|16" />`，禁止在按钮、标题、状态卡片中混用原生 emoji（如 `⚡` / `🐳` / `📁`）。

---

## 4. 可插拔统一悬浮操作坞（`FloatingActionDock`）

全站右下角悬浮动作统一收口至唯一宿主 `app/components/FloatingActionDock.js` 与响应式注册表 `app/store/floatingActions.js`，禁止各页面自行 `position: fixed; bottom: ...; right: ...` 抢占右下角坐标。

### 4.1 交互规则
- **移动端（`< 768px`）**：
  - 可见动作 `=== 1` 个：直接渲染单个 `44px` 圆形按钮，点击直接触发 `onClick`；
  - 可见动作 `>= 2` 个：自动收拢为 **1 个 Speed-Dial 主入口**（带数量角标与状态圆点），点击向上展开带中文标签的垂直菜单（层级提升至 `--z-dropdown: 70`，高于遮罩 `--z-overlay: 60`），支持点击遮罩 / `Esc` / 选中后自动收起；支持 `pinBottom: true` 将「全局快搜」「菜单导航」固定锚定在菜单最底部贴近拇指，并支持 `shortcut: 'double-tap' | 'long-press'` 快捷手势（双击 220ms 窗口内不闪开列表直达全局快搜、单击展开、长按直达菜单导航）；
  - 移动端**不启用**拖拽与碰撞协调器（`dragEnabled = !isMobile && draggable`），避免行内 `translate3d` 叠加 `fixed` 把按钮推出视口。
- **桌面端（`>= 768px`）**：按 `priority` 垂直堆叠展示全部非 `mobileOnly` 可见项，统一拖拽与避让管理。

### 4.2 三种零侵入接入方式
1. **命令式注册**（全局模块/插件）：
   ```js
   import { registerFloatingAction } from '../store/floatingActions.js';
   const unregister = registerFloatingAction({
     id: 'my-plugin-action', label: '快捷操作', icon: 'bolt',
     priority: 20, variant: 'secondary', route: '/my-view',
     mobileOnly: false, onClick: () => openPanel(),
   });
   ```
2. **组合式自动清理**：使用 `useFloatingActionRegistration(descriptor)`，随 Vue `effectScope` / 组件卸载自动注销。
3. **页面级声明式新建按钮**：继续在视图模板中使用 `<Fab icon="plus" label="新建" @click="openCreate()" />`，`Fab.js` 已改造为零 DOM 适配器（自动带 `mobileOnly: true`，在 `mounted` 注册、`updated` 同步、`beforeUnmount` 注销）。

---

## 5. 切页防闪烁与运行时稳定性规范

1. **Tailwind Play CDN 预热 + 空闲路由预加载（`utils/routePreload.js`）**：
   - 登录后通过 `requestIdleCallback` 一次性注入离屏预热节点，触发 Tailwind Play CDN 批量编译高频原子类并常驻 `<style>`，同步预拉取高频路由 ESM 模块，消除首次切页 1~2 帧裸样式闪动（FOUC）。
2. **路由滚动与高频页保活（`router/index.js` + `AppLayout.js`）**：
   - 配置 `scrollBehavior`（前进/后退恢复 `savedPosition`，新路由归零 `{ top: 0 }`）；
   - 高频运维视图启用 `meta: { keepAlive: true }`（`AppLayout` `<KeepAlive :max="12">`），退出登录/切换账号时通过 `keepAliveEpoch` 自动销毁缓存实例。
3. **KeepAlive 生命周期防泄漏**：
   - 凡启用 `keepAlive: true` 且含 `setInterval` / 轮询 / WebSocket / `window.resize` 的视图，**必须配齐 `onDeactivated`（暂停轮询/挂起 WS/解绑监听）与 `onActivated`（恢复并轻量刷新）**。
4. **首帧防误闪空态与防自锁**：
   - 列表视图 `loading` 初始值设为 `ref(true)`，加载占位放在空态 `v-else-if` 之前并设置合理 `min-h` 防高度塌缩；
   - **防自锁铁律**：当 `loading` 初始为 `true` 时，**严禁用 `if (loading.value) return` 做 `load()` 防重入守卫**，必须使用独立的 `let loadInFlight = false` 标志，否则首次挂载即自锁永远卡在「加载中…」。
5. **悬浮坞路由防闪跳**：`FloatingActionDock` 在路由切换微任务窗口内保留多动作快照，避免旧页 `Fab` 卸载与新页挂载之间 Speed-Dial 闪回单按钮。

---

## 6. 高频踩坑与根因复盘（Lessons Learned）

| 踩坑现象 | 精确根因 | 固化防线 |
| :--- | :--- | :--- |
| 改了 `components.css` 但线上样式完全不生效、工具栏贴边 | `/app/design-system/*` 有 7 天强缓存，`index.html` 未递增 `?v=` | 改 CSS 必递增 `?v=` + `mobile-responsive-gates.test.mjs` 校验全部带 `?v=` |
| `components.css` 后半段移动端样式整块失效 | 注释内写了 `p-*/gap-*`，其中的 `*/` 提前闭合了 CSS 注释块 | 注释内严禁出现 `*/` + 测试用例校验注释早闭 |
| Tailwind Play CDN 覆盖了自定义 `.mobile-toolbar` 的 `padding`/`gap` | Play CDN 运行时向 `<head>` 末尾注入 `<style>`，同为 `(0,1,0)` 特异性靠后胜出 | `padding`/`gap`/`flex-wrap` 用双类保护，但 **`display` 必须保持单类** 以免压过 `md:hidden` |
| 桌面端页脚下方多出 `76px` 纯黑空白 | `shell.css` 的 `.mobile-tabbar-space` 未包在 `@media (max-width: 767px)` 内，泄漏到桌面端 `<footer>` | `.mobile-tabbar-space` 严格限定 `@media (max-width: 767px)` + 回归断言 |
| 移动端悬浮按钮突然凭空消失 | 移动端仍把 `FloatingActionDock` 注册进 `useFloatingDrag`，`translate3d` 叠加 `fixed` 把按钮推出视口 | 移动端禁用拖拽协调器并清理行内 `transform` + `DOCK-07` 测试 |
| 挂载管理页永远卡在「加载中…」 | `loading = ref(true)` + `load()` 第一行 `if (loading.value) return` 自锁 | 独立 `loadInFlight` 防重入 + `KEEPALIVE-02` 断言 |
| 卡片内远程地址重复显示 | `mount.name` 含 `\` 而 `remoteAddress` 含 `/`，直接 `!==` 判重失效 | 统一斜杠与尾斜杠规范化（`normalizeRemoteKey`）后再判重 |

---

## 7. 自动化门禁与回归验证清单

任何前端 UI、CSS、布局、弹窗或视图改动提交与热更前，**必须全量通过以下本地门禁**：

```powershell
# 1. 前端静态与架构门禁（含 FE-MOBILE-TOOLBAR-COLLAPSE / FE-MOBILE-NO-HSCROLL-TABLE / FE-FILE-SIZE-LIMIT 等）
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs

# 2. UI & Agent 契约校验
node scripts/verify-ui-and-agent-contracts.mjs

# 3. 设计令牌对比度与关系 Linter
node scripts/token-lint.cjs

# 4. 核心移动端、悬浮坞、切页稳定性与 UI 助手回归测试
node --experimental-vm-modules --test tests/frontend/assistant-mvp.test.mjs tests/frontend/mobile-responsive-gates.test.mjs tests/frontend/floating-dock.test.mjs tests/frontend/route-transition-stability.test.mjs
```

验证通过后，按 `AGENTS.md` 最小粒度热更新规范同步至目标环境（零停机，约 3~5 秒）：
```powershell
# ProdForDev（5272）前端热更
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -FrontendOnly
```

---

## 8. 关联参考文档

- 移动端交互演进方案：[`docs/ui/design/mobile-ui-interaction-design-and-refactor-plan.md`](../design/mobile-ui-interaction-design-and-refactor-plan.md)
- 设计系统切换与令牌说明：[`docs/ui/interface/ui-interface-design-system-and-switch-plan.md`](../interface/ui-interface-design-system-and-switch-plan.md)
- 桌面与移动导航审计：[`docs/ui/design/desktop-and-mobile-navigation-ui-audit-and-optimization-plan.md`](../design/desktop-and-mobile-navigation-ui-audit-and-optimization-plan.md)
