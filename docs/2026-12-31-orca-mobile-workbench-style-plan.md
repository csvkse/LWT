# Orca 移动端工作台样式方案 A（反代层零侵入注入）技术设计

> **日期**：2026-12-31
> **目标插件**：`plugins/orca`（Orca v1.4.315 无头 `orcad` + 同源子路径 Web 客户端 `/plugins/orca/web/web-index.html`）
> **方案定性**：**方案 A — 反代层零侵入注入**。不修改上游 `web-index.html` 与哈希化静态资源，不改动 E2EE-v2 RPC / WebSocket 帧，不引入侧车容器；由 LWT 插件自有的 `web-proxy.js` 在服务端注入一份移动端样式表与一段移动端运行时 shim，实现手机浏览器 / 内嵌 WebView 下可用、可读、可触控的 Orca 工作台。
> **评审来源**：综合开发专家（dev_architect）与 LWT 插件专家（lwt_plugin_expert）联合结论。本文所有代码锚点均以当前仓库工作区为准。

---

## 1. 背景与现状分析

### 1.1 现状链路（实证）

Orca 插件的 Web 工作台经过三层：

| 层级 | 位置 | 现状 |
| :--- | :--- | :--- |
| LWT 平台 Ingress | `plugins/orca/plugin.json:24-65` | `subpath_proxy` + `platform_session`，将 `/plugins/orca/*` 转发到控制面桥接端口（`port: 18105`），`rewrite.cookiePath/location = true`。 |
| 桥接路由 | `plugins/orca/lib/bridge.js:42-48`, `bridge.js:218-221`, `bridge.js:251-256` | `resolveRoute()` 对 `isWebPath(urlPath)` 交给 `webProxy.handle()`；`upgrade` 交给 `webProxy.handleUpgrade()`。`createWebProxy` 注入 `getPort` / `authorized` / `getPairingUrl`。 |
| 同源子路径反代 | `plugins/orca/lib/web-proxy.js:26-27`, `:41-175`, `:233-240`, `:253-327`, `:329-391` | `MOUNT = (LWT_INGRESS_PREFIX \|\| '/plugins/orca') + '/web'`；`handle()` 剥离 `/web` 后转发到 `127.0.0.1:<orcadPort>`；对 HTML 响应解码后调用 `injectShimIntoHtml()`，在 `<head>` 起始处插入 `<script src="${MOUNT}/__lwt_shim.js"></script>`，并设 `Cache-Control: no-store`；非 HTML 静态资源保留 gzip/br 透传（`:292-308`）。 |
| 现有 `__lwt_shim.js` | `plugins/orca/lib/web-proxy.js:41-175` | 已做 4 件事：① `<=767px` 表单控件 `font-size:16px !important` 防 iOS 自动放大（`:46-54`）；② `#pairing=orca://...` 解码并重写为同源 `ws(s)://<host>${MOUNT}`（`:55-87`）；③ `window.WebSocket` 兜底重写（`:88-117`）；④ `window.api.projects` 同源 RPC 垫片（`:118-172`）。 |
| 上游 Web 客户端 | 运行卷 `.../orca/runtime/current/web-client/web-index.html`（实测 6898 B） | `<html class="web-shell">`，`<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />`，主入口 `./assets/web-DKg2UHqW.js`，`assets/` 下约 2308 个内容哈希文件（rolldown/vite 产物）。另有 `index.html`/`popout.html`/`space.html`。 |
| 插件控制台页 | `plugins/orca/ui/index.html:242`, `:404` | 控制台自身已有 `max-width: 900px / 767px` 响应式（`:48`, `:64`），并通过 `window.open(WEB_URL, '_blank')` 打开 Web 工作台。**本方案不针对控制台页，仅针对上游 `web-index.html`。** |

结论：**反代层已经承担了“为上游 HTML 注入同源脚本”的唯一职责**，且已有成熟的门禁与回归测试（`tests/frontend/orca-plugin-contract.test.mjs` 的 `ORCA-02/04/05/05b/09`），在反代层追加 CSS 资源与移动端 shim 是成本最低、回归面最小的落点。

### 1.2 痛点（手机端现状）

1. **桌面布局直接下压**：上游 `web-shell` 为桌面多栏（侧边导航 + 会话列表 + 终端/编辑器区），窄屏下侧栏挤占视口、横向溢出，主内容被压扁。
2. **触控热区过小**：导航项、会话操作按钮、标签页关闭等沿用桌面尺寸（< 32px），误触率高。
3. **软键盘与底部输入区遮挡**：iOS Safari / WKWebView 下 `100vh` 不随键盘收缩，底部 Composer 被键盘覆盖；`viewport-fit=cover` 下刘海/Home Indicator 未预留安全区。
4. **终端体验**：xterm 终端在窄屏下字号偏小、横向滚动与页面纵向滚动手势冲突，长会话切换成本高。
5. **无法一键降级**：若上游改版导致样式错位，缺少不改代码即可关闭的开关。

### 1.3 约束与原则

- **零侵入上游**：不 copy/modify `web-client/` 下任何文件；插件升级 / 上游换版无需重新补丁。
- **不碰协议与鉴权**：`handleUpgrade()` 与 E2EE-v2 帧保持原样；注入资源仍受 `platform_session` 保护。
- **桌面端零回归**：所有样式只在窄屏 + 触控条件下生效；默认开启但可一键关闭。
- **未发布项目零兼容包袱**：不保留多套历史字段/双轨旧参数，只保留一个明确开关与降级参数。
- **热更友好**：全部改动位于 `plugins/orca/lib/*` 与 `plugin.json`，可走 `-HotUpdatePlugin orca` 秒级热更。

---

## 2. 专家组联合架构设计（方案 A：反代层零侵入注入）

### 2.1 反代路由与资源组织

#### 2.1.1 新增资源路由

在 `web-proxy.js` 的 `handle()` 中，沿用 `/__lwt_shim.js` 的拦截方式（当前位于 `stripWebPrefix()` 之后的 `/__lwt_*` 命名空间，见 `web-proxy.js:262-272`）：

| 路由（相对 `MOUNT`） | 内容 | Content-Type | 缓存策略 |
| :--- | :--- | :--- | :--- |
| `/__lwt_shim.js`（已有，扩展） | 配对重写 + WS 重写 + `window.api.projects` + 移动端运行时（见 2.2.5） | `application/javascript; charset=utf-8` | `no-store`（含动态 `orcad` 端口） |
| `/__lwt_mobile.css`（新增） | 移动端覆盖样式（纯静态文本，随插件文件发布） | `text/css; charset=utf-8` | `private, max-age=86400, immutable`，URL 带内容版本 `?v=<sha256前8位>` |
| `/__lwt_mobile.js`（新增，可选拆分） | 移动端运行时：视口/软键盘、抽屉手势、降级检测 | `application/javascript; charset=utf-8` | `private, max-age=86400, immutable`，URL 带 `?v=` |

> **拆分建议**：`__lwt_shim.js` 保持“同步、极小、必须在 React 启动前执行”的定位（配对重写 + `window.api` 拦截必须在 module 脚本执行前完成，见 `web-proxy.js:234-237` 的无 `defer` 同步注入）。移动端运行时**不依赖**同步执行，拆为独立的 `/__lwt_mobile.js` 并在注入时加 `defer`，避免拖慢首屏。资源文本放在新文件 `plugins/orca/lib/mobile-workbench.js`（导出 `css`、`js`、`version`），由 `web-proxy.js` 在模块加载时读取并计算版本号。

#### 2.1.2 HTML 注入点与顺序

改造 `injectShimIntoHtml(html, opts)`（`web-proxy.js:233-240`）：

```html
<!-- 注入到 <head> 起始标签之后，顺序固定 -->
<link rel="stylesheet" href="/plugins/orca/web/__lwt_mobile.css?v=ab12cd34" media="(max-width: 767px)">
<script src="/plugins/orca/web/__lwt_shim.js"></script>
<script defer src="/plugins/orca/web/__lwt_mobile.js?v=ab12cd34"></script>
```

要点：
- **幂等**：沿用现有 `html.includes(token)` 守卫；新增标记 `lwt-orca-mobile`，避免重复注入（上游未来可能已带同名资源）。
- **触发条件**：仅对 `content-type` 含 `text/html` 且 `200` 的 `GET` 响应注入（现有逻辑 `web-proxy.js:290-320` 已满足）；`HEAD` 不注入（`:292`）。
- **CSS `media` 属性**：在 HTML 解析阶段即让桌面浏览器不下载/不应用移动样式（零桌面开销）；同时 CSS 内部仍用 `@media (max-width: 767px)` 包裹，双重保险。若使用“触控平板”策略（`pointer: coarse` 且宽 `<=1024px`），以 `media="(max-width: 1024px) and (pointer: coarse)"` 或仅在 CSS 内判断（见 2.2.1）。
- **版本号**：`version = sha256(css + js).slice(0, 8)`，随文件内容变化自动变化，HTML 保持 `Cache-Control: no-store`（现有 `:317`），无需额外失效逻辑。
- **多入口 HTML**：`popout.html` / `space.html` 若同样命中 `.html` 且 `isHtmlCandidatePath()`（`web-proxy.js:189-192`）同样会被注入；移动样式应写成“仅命中存在的结构即生效”的防御性规则，不假设一定是主页面。

#### 2.1.3 开关判定（服务端 + 客户端）

- **服务端（`web-proxy.js`）**：
  - 读取配置 `mobileWorkbenchStyle`（见 2.3）：`off` → 不注入任何移动资源（也不注册 `/__lwt_mobile.*` 路由，返回 404）。
  - 读取请求 Cookie `lwt_orca_mobile`：`0` → 本次不注入；`1` → 强制注入（即使配置为 `off` 也仅用于排障，不改变 `off` 语义；**约定：配置 `off` 时 URL/Cookie 不可覆盖**，避免运维误开）。
  - 读取请求 query（仅对 HTML 导航请求）：`?lwt_mobile=0` → 响应追加 `Set-Cookie: lwt_orca_mobile=0; Path=${MOUNT}; Max-Age=86400*30; SameSite=Lax`，本次不注入；`?lwt_mobile=1` → `Set-Cookie: lwt_orca_mobile=; Path=${MOUNT}; Max-Age=0`（恢复默认）。Cookie 由服务端下发后，后续同前缀资源与导航请求自动携带；`handle()` 不消费该 query 转发上游时需剥离 `lwt_mobile` 参数（避免上游路由误判）。
- **客户端（`__lwt_mobile.js`）**：启动时检查 `matchMedia('(max-width: 767px)')` 与 `navigator.maxTouchPoints`；不满足则立即 `return` 且不绑定任何监听（桌面端零行为）。

> 注意：`plugins/orca/plugin.json` 的 ingress 使用 `rewrite.cookiePath: true`，下发 Cookie 的 `Path` 必须显式为 `${MOUNT}`（即 `/plugins/orca/web`），避免被改写或过宽。

### 2.2 移动端核心样式与交互方案

> **设计基线**：上游 DOM 为哈希化打包产物（`assets/web-DKg2UHqW.js` 等），CSS Modules 类名可能带哈希后缀，**不可依赖具体哈希**。Phase 0 需在真机/DevTools 抓取 DOM 快照，固化一份“选择器契约”；样式文件只使用契约内的稳定锚点（语义属性/`data-*`/`role`/可见结构），并全部包裹在 `@media` 与 `:where()` 之外的可覆盖层，配合 `body.lwt-mw-active` 根类名（由 `__lwt_mobile.js` 确认锚点存在后才添加）。

#### 2.2.1 视口与软键盘

- 根容器：`html.lwt-mw-active, html.lwt-mw-active body { height: 100%; overscroll-behavior: none; }`，应用壳层用 `height: var(--lwt-vvh, 100dvh)`；由 `__lwt_mobile.js` 监听 `window.visualViewport` 的 `resize` 写入 `--lwt-vvh = visualViewport.height + 'px'`（并更新 `--lwt-kb = max(0, innerHeight - visualViewport.height)`），解决 iOS 键盘弹出时 `100dvh` 不收缩问题。
- 安全区：`padding-top: env(safe-area-inset-top)` / `padding-bottom: calc(var(--lwt-safe-bottom, 0px) + env(safe-area-inset-bottom))`，配合上游已有的 `viewport-fit=cover`。
- 防自动放大：保留现有 `font-size:16px !important`（`web-proxy.js:51`）；移动 CSS 对所有输入类控件统一 `min-height: 36px`（对齐 LWT 移动令牌 `--mobile-control-h: 36px`）且字号 `>=16px`。
- 横向溢出：`html.lwt-mw-active body { overflow-x: hidden; }`，主内容区 `min-width: 0; max-width: 100vw;`。

#### 2.2.2 侧边栏抽屉化

- 定位：上游根布局中的一级 `nav`/`aside`（语义锚点，契约固化）在 `<=767px` 下 `position: fixed; inset: 0 auto 0 0; width: min(86vw, 320px); transform: translateX(-100%); transition: transform .2s ease; z-index: 60;`，展开态 `.lwt-mw-drawer-open` 时 `translateX(0)` 并叠加 `.lwt-mw-backdrop` 半透明遮罩（点击/右滑关闭）。
- 触发：顶部栏左侧固定“菜单”按钮（`__lwt_mobile.js` 动态插入，`aria-label="打开导航"`，`44×44px`）与一个“返回/关闭抽屉”热区；当上游 DOM 缺失可识别的导航容器时，抽屉按钮隐藏，页面退化为单栏。
- 行为：选择导航项后自动关闭抽屉；`Escape` 无效于触屏，改为遮罩点击 + 左滑手势；抽屉打开时锁定主区域滚动（`overflow:hidden` + `touch-action:none` 仅作用于遮罩）。
- 会话列表：若上游为双栏（导航 + 会话列表），窄屏下将会话列表作为第二层抽屉或默认折叠，主区域（对话/终端）占满 `100vw`。

#### 2.2.3 顶部栏与触控热区

- 顶部栏：压缩为单行 `height: 48px`，`position: sticky; top: 0`，背景沿用上游深色主题变量并加 `backdrop-filter: blur(8px)`（WebView 不支持时降级为纯色）。
- 触控热区：所有可交互元素 `min-width/min-height: 40px`（紧凑图标按钮 44×44 命中区，用 `::before` 透明扩展，不改变视觉尺寸），`touch-action: manipulation` 去除 300ms 延迟与双击缩放；相邻按钮间距 `>=8px`。
- 字号：正文 `14px`，次要信息 `12px`，代码/终端默认 `13px`（见 2.2.4）。
- 弹窗/菜单：全屏底部 Sheet 化（`max-height: 85vh; overflow-y: auto; border-radius: 16px 16px 0 0; padding-bottom: env(safe-area-inset-bottom)`），避免桌面居中弹窗在窄屏溢出；长菜单 `-webkit-overflow-scrolling: touch`。

#### 2.2.4 终端与输入区

- **输入区（Composer）**：`position: sticky; bottom: 0; padding-bottom: calc(8px + env(safe-area-inset-bottom));`，键盘弹出时通过 `--lwt-kb` 追加底部偏移（或通过 `--lwt-vvh` 已收缩的壳层高度自然贴底）；多行输入 `max-height: 30vh; overflow-y: auto`；发送按钮 `44×44px`。
- **终端（xterm）**：
  - 容器 `width: 100%; min-width: 0; height: 100%;`；`.xterm` 字号通过 CSS 变量 `--lwt-term-font: 13px`（上游若使用 xterm `fontSize` 选项，则同时由 `__lwt_mobile.js` 在检测到 `.xterm` 时下发一个最小覆盖样式，不做 API 调用，避免侵入）。
  - 手势：终端容器 `touch-action: pan-y`，禁止页面级回弹；横向滚动限制在终端内部 `overflow-x: auto`。
  - 触屏专用按键条：在终端聚焦时于输入区上方插入一行快捷按键（`Esc` / `Tab` / `Ctrl` / `↑` / `↓` / `←` / `→`），通过合成 `KeyboardEvent` 发送到当前聚焦的 xterm textarea（**仅派发事件，不调用上游内部 API**）；若无法定位 textarea 则不显示按键条。
  - 键盘避让：终端聚焦时滚动到底部，确保光标不在软键盘下方（`visualViewport` 变化后 `scrollIntoView({block:'end'})` 限流 100ms）。
- **代码/文件区**：只读展示区允许横滑；编辑器类区域窄屏默认全宽并隐藏行号栏以外装饰（仅在契约匹配时生效）。

#### 2.2.5 运行时 shim（`__lwt_mobile.js` 职责边界）

| 职责 | 说明 |
| :--- | :--- |
| 门控 | 非窄屏或非触控直接退出；`window.matchMedia` 变化时动态启停（旋转屏幕）。 |
| 锚点探测 | 检查契约中的关键容器（根布局、侧栏、主区、composer）是否存在；全部/关键项存在才 `document.documentElement.classList.add('lwt-mw-active')`；缺失时写 `lwt-mw-degraded` 并仅在 `console.debug` 输出（不产生 `pageerror`）。 |
| 视口变量 | 维护 `--lwt-vvh` / `--lwt-kb`；节流 100ms。 |
| 抽屉控制 | 注入菜单按钮/遮罩、切换类名、管理 `aria-expanded`、滚动锁。 |
| 终端按键条 | 动态插入，聚焦 xterm textarea 时显示，派发 `KeyboardEvent`。 |
| 降级入口 | 不提供 UI；通过 2.3 的 URL 参数由服务端下发 Cookie 生效。 |

**约束**：`__lwt_mobile.js` 全部逻辑包在 `try/catch` 中，任何异常都不得影响上游应用启动；不得覆盖 `window.api`、`WebSocket`、`fetch`、`history` 等已有垫片行为；不得调用未文档化的上游内部对象。

### 2.3 配置开关与一键降级

#### 2.3.1 配置项（`plugin.json` + `config.js`）

在 `plugins/orca/plugin.json` 的 `configSchema.properties`（`plugin.json:196-203` 附近）新增：

```json
"mobileWorkbenchStyle": {
  "type": "string",
  "title": "移动端工作台样式",
  "enum": ["on", "off"],
  "default": "on",
  "description": "在反代层为 Orca Web 客户端注入移动端布局样式（仅作用于 <=767px 窄屏；可通过 ?lwt_mobile=0 临时关闭）"
}
```

配套改动：
- `plugins/orca/lib/config.js`：`DEFAULT_CONFIG` 增加 `mobileWorkbenchStyle: 'on'`；`sanitizeConfig()` 归一化为 `next.mobileWorkbenchStyle === 'off' ? 'off' : 'on'`；`pickKnown()` 会自动收录（遍历 `DEFAULT_CONFIG` 键）。**不加入 `RESTART_KEYS`**（`bridge.js:51-54`），因为该值由 `createWebProxy` 每次请求动态读取，无需重启 `orcad` 或桥接进程。
- `plugins/orca/lib/bridge.js:42-48`：`createWebProxy({ ..., getMobileStyle: () => configStore.loadConfig().mobileWorkbenchStyle })`。
- 环境变量覆写（可选）：`ORCA_MOBILE_STYLE=off` 在 `config.js` 的 `DEFAULT_CONFIG` 初始化时生效（仅首次/默认值，配置显式保存后以 `config.json` 为准）。

#### 2.3.2 一键降级（不改配置、不改代码）

| 方式 | 用法 | 生效范围 |
| :--- | :--- | :--- |
| URL 参数 | `.../web/web-index.html?lwt_mobile=0` | 服务端下发 Cookie `lwt_orca_mobile=0`（`Path=${MOUNT}`，30 天），之后该浏览器不再注入；`?lwt_mobile=1` 清除 Cookie 恢复。 |
| 控制台配置 | `configSchema.mobileWorkbenchStyle = off`（或控制面 `POST /_control/config`） | 全局立即生效（下一次 HTML 请求），优先级最高，URL/Cookie 不可覆盖。 |
| 请求头（排障） | `X-LWT-Orca-Mobile: 0` | 仅当次 HTML 请求不注入（不落 Cookie），供 curl/自动化验证。 |

> `lwt_mobile` 参数在转发上游前必须被剥离，不进入 `orcad` query；仅对 HTML 导航请求处理，静态资源与 WS 不受影响。

---

## 3. 详细改动清单

| # | 文件路径 | 职责与改动内容 | 是否新增 |
| :---: | :--- | :--- | :---: |
| 1 | `plugins/orca/lib/mobile-workbench.js` | 导出 `MOBILE_CSS`、`MOBILE_JS`、`version`（sha256 前 8 位）。CSS 以 `@media (max-width: 767px)` + `html.lwt-mw-active` 限定；JS 为门控/锚点探测/视口变量/抽屉/终端按键条。纯字符串模板，无外部依赖。 | 是 |
| 2 | `plugins/orca/lib/web-proxy.js` | ① `createWebProxy` 增加 `getMobileStyle` 选项；② `handle()` 注册 `/__lwt_mobile.css`、`/__lwt_mobile.js`（读 `MOBILE_CSS/JS`，HEAD 支持，缓存头与 `?v=` 校验）；③ `injectShimIntoHtml(html, { injectMobile, version })` 追加 `<link media>` 与 `defer` 脚本（幂等标记 `lwt-orca-mobile`）；④ HTML 处理分支解析 `lwt_mobile` query 与 `lwt_orca_mobile` Cookie、`X-LWT-Orca-Mobile`，下发/清除 Cookie 并剥离 query；⑤ `mobileWorkbenchStyle === 'off'` 时不注入且移动资源 404。不修改 `handleUpgrade()`。 | 改 |
| 3 | `plugins/orca/lib/config.js` | `DEFAULT_CONFIG.mobileWorkbenchStyle = 'on'`；`sanitizeConfig()` 归一化；`pickKnown()` 自动支持。 | 改 |
| 4 | `plugins/orca/lib/bridge.js` | `createWebProxy` 调用处传入 `getMobileStyle`。不改 `RESTART_KEYS`。 | 改 |
| 5 | `plugins/orca/plugin.json` | `configSchema.properties.mobileWorkbenchStyle` 新增。`version` 建议按发版节奏递增（如 `1.1.0`）。 | 改 |
| 6 | `tests/frontend/orca-plugin-contract.test.mjs` | 新增 ORCA-10（见第 5 节）：CSS/JS 路由 200 + 缓存头 + HEAD；HTML 注入顺序与幂等；`off`/Cookie/query/Header 四种关闭路径；桌面端不注入条件的媒体查询存在；移动 JS 在服务端文本中不触碰 `window.api`/`WebSocket`。 | 改 |
| 7 | `docs/plugin-development-guide/15-orca-plugin-research-build-and-lessons.md` | 在 ORCA-GATE 映射表追加 `ORCA-GATE-06`（移动端注入必须保留降级开关且不修改上游 bundle），并在指南 README 无新增项（已登记）。 | 改（可选，随交付） |

**不改动的文件（红线）**：`plugins/orca/ui/index.html`、运行卷 `web-client/**`、`plugins/orca/lib/orca.js`（不触碰 `orcad` 启动参数）、任何 `assets/` 上游产物。

---

## 4. 风险矩阵与治理策略

| 风险 | 概率 | 影响 | 治理策略 |
| :--- | :---: | :---: | :--- |
| **上游 DOM 结构/类名随版本变化**（哈希后缀、语义属性改名） | 高 | 中（样式部分失效） | ① 选择器契约集中在 `mobile-workbench.js` 顶部常量并注释“为什么”；② 运行时锚点探测，缺失即不添加 `lwt-mw-active`，页面回退为上游原样（宁可不生效也不错位）；③ 回归门禁 ORCA-10 固定检查契约选择器清单存在；④ 每次升级 `orcaVersion` 后必须重跑移动端真机验收；⑤ 使用语义/结构锚点优先，禁止依赖带哈希的类名。 |
| **iOS WKWebView / Safari 差异**（`100dvh`、`visualViewport`、安全区、橡皮筋） | 中 | 高 | `--lwt-vvh` 优先于 `100dvh`；`overscroll-behavior:none` + `touch-action`；保留 `font-size:16px` 防放大；真机清单覆盖 iOS Safari 与 LWT 移动浏览器。 |
| **Android WebView / 微信浏览器差异**（键盘 `adjustResize` 导致 `innerHeight` 与 `visualViewport` 不同步、`backdrop-filter` 缺失） | 中 | 中 | 键盘高度取 `innerHeight - visualViewport.height` 与 `orientationchange` 后重算；`backdrop-filter` 用 `@supports` 降级；不依赖 `dv(s)h` 单一生效。 |
| **桌面端回归** | 低 | 高 | CSS 由 `media="(max-width: 767px)"` + CSS 内 `@media` 双重限定；JS 门控 `matchMedia` + 触控判断；桌面端不加载移动资源、不绑定监听；ORCA-10 验证注入标签 `media` 属性；真机验证 `>=768px` DOM 类名无变化。 |
| **与既有 `__lwt_shim.js` 冲突**（`window.api`、`WebSocket`、`#pairing`） | 低 | 高 | 移动运行时独立文件，不修改原有 shim 逻辑；注入顺序保持 shim 同步在前、移动 JS `defer` 在后；ORCA-05/05b/02 原有测试必须全部通过。 |
| **Cookie 污染 / 误关闭** | 低 | 中 | Cookie 限定 `Path=${MOUNT}`、`SameSite=Lax`、30 天；`?lwt_mobile=1` 可清除；配置页可见当前开关；`off` 时 URL 无法覆盖。 |
| **子路径前缀变化**（`LWT_INGRESS_PREFIX` 非默认） | 低 | 中 | 所有注入 URL 使用 `MOUNT` 常量（`web-proxy.js:27`）；Cookie Path 使用同一 `MOUNT`；测试中覆盖自定义前缀场景。 |
| **热更时短暂断连** | 中 | 中 | `-HotUpdatePlugin orca` 会重启桥接进程，Web 工作台 WS 会话短暂断开（需刷新恢复）；在低峰执行；不影响 `orcad` 及其终端会话（桥接重启不杀 `orcad`，`bridge.js` 仅托管）。 |
| **CSP / 内联样式限制** | 低 | 低 | 注入为同源外链资源；现有 `copyResponseHeaders` 已剔除上游 CSP/X-Frame-Options（`web-proxy.js:217`），无需改动。 |

---

## 5. 分阶段实施路线与热更新 / 真机验收门禁

### 5.1 阶段划分

| 阶段 | 内容 | 产出 | 完成判定 |
| :---: | :--- | :--- | :--- |
| **P0 侦察（半天）** | 在 ProdForDev 实例打开 `/plugins/orca/web/web-index.html`，用 Chrome DevTools 移动仿真（375×812 / 390×844）抓取 DOM 结构：根布局、侧栏、会话列表、主区、终端、Composer 的稳定选择器；记录上游 `web-index.html` 版本指纹。 | 选择器契约清单（写入 `mobile-workbench.js` 顶部常量 + 本文附录或 RCA） | 契约中每个锚点在真机 DOM 中 `querySelector` 命中且跨一次硬刷新稳定 |
| **P1 注入骨架（1 天）** | 新增 `mobile-workbench.js` 占位 CSS/JS；`web-proxy.js` 路由、注入、缓存头、Cookie/query/Header/配置开关；`config.js`/`bridge.js`/`plugin.json`；ORCA-10 契约测试。 | 可热更的插件代码 + 自动化测试 | `node --test tests/frontend/orca-plugin-contract.test.mjs` 全绿；curl 验证 4 种关闭路径 |
| **P2 布局与触控（1.5 天）** | 视口/安全区、侧栏抽屉 + 遮罩、顶部栏、触控热区、弹窗 Sheet 化。 | `mobile-workbench.js` CSS/JS 主体 | 375×812 与 390×844 下无横向滚动、侧栏可开合、所有主按钮命中区 `>=40px` |
| **P3 终端与输入区（1 天）** | Composer 贴底与键盘避让、xterm 字号/手势、快捷按键条、滚动锁。 | 同上 | iOS Safari 与 Android Chrome 软键盘弹出时 Composer 可见；终端可纵向滚动不卡顿；快捷键可输入 |
| **P4 真机验收与门禁固化（半天）** | 双节点对齐、真机清单执行、文档与 ORCA-GATE-06 登记。 | 验收记录 + 文档 | 下方 5.3 清单全部通过，桌面端回归通过 |

### 5.2 热更新与改动生效路径

> 仅在插件代码（`plugins/orca/`）改动，属于“插件微服务逻辑修复”，遵循插件热更新铁律，**不重建容器**。

```powershell
# ProdForDev 节点 70（默认开发验收节点）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -HotUpdatePlugin orca
# 或 Dev 节点
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev -HotUpdatePlugin orca
```

- `-HotUpdatePlugin orca` 会打包 `plugins/orca` 并调用 `POST /api/Plugins/orca/Restart` 重拉桥接服务（`scripts/deploy-remote.ps1:1306-1340`），`orcad` 与其终端会话保持运行，Web 端需刷新一次重连 WS。
- 若从 `pfd70` 容器内操作自身，遵守自宿主守卫：`-HotUpdatePlugin` 不触发容器重启，属于允许通道；跨节点优先。
- 本地验证命令（无需部署即可跑）：

```bash
node --test tests/frontend/orca-plugin-contract.test.mjs
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
```

### 5.3 移动端浏览器验收清单（真机 / 仿真）

**环境**：`http://192.0.2.70:5272/plugins/orca/web/web-index.html`（ProdForDev 70）或对应 Dev 地址；账号与密码按环境凭据读取，不在文档中记录。

| 编号 | 检查项 | 预期 | 设备/模式 |
| :--- | :--- | :--- | :--- |
| M-01 | 注入资源可达 | `curl -sI .../web/__lwt_mobile.css?v=...` → `200 text/css`；HTML 源码含 `lwt-orca-mobile` 标记一次 | 任意 |
| M-02 | 桌面端零回归 | 1280px 宽打开：无 `lwt-mw-active` 类；布局与改前一致；HTML 仍注入 `<link media="(max-width:767px)">` 但不下载/不生效 | Desktop Chrome |
| M-03 | 窄屏基础布局 | 375×812 与 390×844：无横向滚动条，主内容占满宽度，顶部栏单行 | DevTools 仿真 + iOS Safari |
| M-04 | 侧栏抽屉 | 点击菜单按钮侧栏滑出，遮罩点击关闭，选择会话后自动收起，抽屉开启时背景不滚动 | iOS Safari / Android Chrome |
| M-05 | 触控热区 | 主要按钮/导航项命中区 `>=40px`，无 300ms 延迟、无双击缩放 | 真机 |
| M-06 | 软键盘与输入区 | 聚焦 Composer 弹出软键盘后输入框与发送按钮可见，不遮住光标；收起后恢复 | iOS Safari + Android Chrome |
| M-07 | 终端 | 终端可纵向滚动、字号可读、快捷按键条在聚焦时显示且按键生效 | 真机 |
| M-08 | 会话与核心链路 | 打开项目/会话、发送消息、接收流式输出、配对链接逻辑正常（原有 shim 未受影响） | 真机 |
| M-09 | 一键降级 | 访问 `?lwt_mobile=0` 后刷新恢复上游原样；`?lwt_mobile=1` 恢复移动样式；控制台配置 `off` 后所有请求均不注入 | DevTools 仿真 |
| M-10 | 控制台无错误 | 页面无未捕获 `pageerror`；`console.debug` 之外无新增 error；降级时无报错 | 全部 |
| M-11 | 旋转与多入口 | 竖屏→横屏动态启停生效；`popout.html` / `space.html` 不出现明显错位（若存在） | 真机 |
| M-12 | 双节点对齐 | 70/71 节点 `plugins/orca/lib/web-proxy.js`、`lib/mobile-workbench.js`、`plugin.json` SHA256 一致；`/health` 正常 | 运维校验 |

**回归门禁**：
- 自动化：`ORCA-01 ~ ORCA-10` 全绿（含原有 ORCA-02/04/05/05b/09）；
- 前端通用门禁：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`（不涉及主站前端改动，仅作兜底）；
- 真机清单 M-01 ~ M-12 记录留档（`artifacts/` 下，不入库）。

### 5.4 回滚预案

1. **用户级**：浏览器访问 `?lwt_mobile=0` 立即恢复上游原样，无需发版。
2. **全局级**：控制台将 `mobileWorkbenchStyle` 设为 `off`，下一次 HTML 请求即停止注入（无需重启）。
3. **代码级**：`git revert` 本次提交后 `-HotUpdatePlugin orca` 热更回退（秒级）。

---

## 附录 A：ORCA-10 自动化测试要点

1. 构造 mock 上游返回含 `<head>` 的 HTML，断言响应包含 `<link ... __lwt_mobile.css?v=... media="(max-width: 767px)">`、`__lwt_shim.js`（同步、在 module 脚本前）、`__lwt_mobile.js`（`defer`），且重复注入不产生第二份。
2. 请求 `__lwt_mobile.css` / `__lwt_mobile.js`：`200`、正确 `Content-Type`、`HEAD` 无 body、`?v=` 错误参数返回 `400` 或忽略（按实现二选一并断言）。
3. `getMobileStyle: () => 'off'`：HTML 不含 `lwt-orca-mobile`；移动资源返回 `404`；query `?lwt_mobile=1` 不覆盖。
4. Cookie `lwt_orca_mobile=0` 或 Header `X-LWT-Orca-Mobile: 0`：HTML 不注入移动资源但仍保留原有 shim 注入。
5. `?lwt_mobile=0` 导航：响应带 `Set-Cookie`（`Path=/plugins/orca/web`），且转发上游的 URL 不含 `lwt_mobile`。
6. 自定义 `LWT_INGRESS_PREFIX=/custom` 时注入路径与 Cookie Path 均以 `/custom/web` 开头。

## 附录 B：术语与参考

- Schema 参考：[`docs/2026-12-31-orca-plugin-bot-project-association-rca.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/2026-12-31-orca-plugin-bot-project-association-rca.md)（同一反代层垫片范式）
- 插件开发手册：[`docs/plugin-development-guide/15-orca-plugin-research-build-and-lessons.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/plugin-development-guide/15-orca-plugin-research-build-and-lessons.md)
- 主站前端双端规范：[`docs/ui/standards/frontend-ui-and-interaction-handbook.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/ui/standards/frontend-ui-and-interaction-handbook.md)（移动令牌 `--mobile-control-h: 36px` 等，仅用作尺寸基线，插件内不依赖主站 CSS）
