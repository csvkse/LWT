# pfd70 服务器探针中心（`server-probe`）前端 UI/UX 审查与可执行优化方案

> **审查日期**：2026-12-30
> **审查范围**：[`plugins/server-probe/ui/index.html`](../plugins/server-probe/ui/index.html)（99 行）、[`plugins/server-probe/plugin.json`](../plugins/server-probe/plugin.json)（127 行），并交叉核对后端 [`plugins/server-probe/cmd/server-probe/main.go`](../plugins/server-probe/cmd/server-probe/main.go)、[`plugins/server-probe/cmd/lwt-probe-agent/main.go`](../plugins/server-probe/cmd/lwt-probe-agent/main.go)、[`plugins/_shared/lwtkit/fsm.go`](../plugins/_shared/lwtkit/fsm.go)、[`plugins/_shared/lwtkit/sse.go`](../plugins/_shared/lwtkit/sse.go) 及宿主设计系统 [`tokens.semantic.css`](../src/LinuxWebTool.WebHost/wwwroot/app/design-system/tokens.semantic.css)、[`theme.js`](../src/LinuxWebTool.WebHost/wwwroot/app/store/theme.js)、[`usePluginIframeBridge.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/usePluginIframeBridge.js)。
> **声明**：本文档为只读调研与方案交付物，未修改 `plugins/server-probe` 源码。文中明确区分**源码事实（Observed）**、**行为推断（Inferred）**与**待真机/浏览器复验项（Unverified）**。

---

## 1. 现状盘点（基于源码事实）

### 1.1 页面结构与插件承载形态
- **单文件内联架构**：`plugins/server-probe/ui/index.html` 共 99 行，由内联 `<style>`（L7–L32）、扁平 DOM 骨架（L34–L45：`div.header` → `div#stats` → `div#grid` → `div#toast`）与内联 `<script type="module">`（L46–L97）构成，无外置样式/模块拆分。
- **宿主挂载模式**：`plugin.json`（L34–L60）通过 `ingress.routes[0]` 声明 `purpose: "web"`、`transport.mode: "subpath_proxy"`、`bufferPolicy: "unbuffered"`（支持 SSE 流式推送），在 LWT 主界面中以同源 iframe 形式嵌入（亦可独立通过 `/plugins/server-probe/` 访问）。
- **视觉组件构成**：顶部标题与操作栏（搜索框、刷新按钮、复制 Agent 接入命令主按钮）+ 3 枚状态统计胶囊 + CSS Grid 节点卡片列表 + 右下角固定 Toast。

### 1.2 前后端能力落差盘点
交叉核对 `main.go` 与 `lwtkit/fsm.go` 后，发现后端已具备较完整的监控与状态机能力，但前端仅消费了约 40%：

| 维度 | 后端实际提供（源码事实） | 前端当前呈现（`index.html`） | 缺口 |
| :--- | :--- | :--- | :--- |
| **指标字段** | `HostMetrics`（`main.go:21-34`）含 `cpuPercent`、`memPercent`、`diskPercent`、`load1`、`lastMessage`、`updatedAt` | 仅渲染 `load1` 与 `memPercent`（L69–L72） | CPU、磁盘、故障原因（`lastMessage`）、数据新鲜度（`updatedAt`）全部丢失 |
| **历史趋势** | `GET /api/nodes/{id}/history`（`main.go:375-379`，120 点 `MetricRing`） | 未调用 | 无法查看节点历史曲线或波动趋势 |
| **FSM 状态** | `lwtkit/fsm.go:13-23` 定义 10 种状态：`Initializing`、`Healthy`、`Suspect`、`Degraded`、`Unhealthy`、`Recovering`、`CircuitOpen`、`HalfOpen`、`Maintenance`、`Orphaned` | 仅 L21–L24 为 5 种状态定义色板；L62 将非 `Healthy` 全部归入「异常/告警」 | 5 种状态退化为灰底无区分；初始化/维护/恢复中状态被误计为告警 |
| **Agent 探测** | `POST /api/nodes/{id}/install-agent` 返回 `{ ok: true, probe: "<uname & systemctl>" }`（`main.go:394`） | 仅提示固定文案「已探测远端环境，准备下发 Agent」（L55） | 丢弃真实探测结果，无法指导后续安装 |
| **跨插件联动** | `plugin.json:68-73` 允许 `service-manager`、`k8s-manager` 互调 | 使用相对路径 `<a href="../service-manager/?hostId=...">`（L76–L77） | 嵌入 iframe 中直接跳走会替换当前子页面，与宿主导航脱节 |

### 1.3 七维审查摘要
1. **CSS Design Tokens**：仅在 `:root` 定义 6 个非标短变量（`--bg`、`--card`、`--border`、`--text`、`--muted`、`--accent`），组件与 JS 内联样式存在 13 处硬编码 `#hex` 色值，未对齐项目 `tokens.semantic.css` 及全局语义令牌命名。
2. **暗/亮主题一致性**：完全缺失 `[data-theme="light"]` 与 `[data-theme="dark"]` 映射，也未读取宿主 `localStorage['lwt_theme']` 或监听主题同步；宿主切亮色时呈现割裂暗块。
3. **视口边界与移动端/嵌入式响应式**：未检测 `window.self !== window.top`（缺 `.is-embedded`）；无独立滚动容器高度限制（缺 `max-height: min(70vh, 640px)`、`scrollbar-gutter: stable`、`min-height: 0`）；`#toast` 位于右下角 `20px` 处直接撞击宿主悬浮球热区；卡片与元信息缺 `min-width: 0` 与断字保护。
4. **无障碍（a11y）与键盘交互**：触控区高度不足（按钮 ~24–29px，输入框 13px 触发 iOS 缩放）；0 处 `:focus-visible`；0 处 `prefers-reduced-motion`；缺 `<label>`/`aria-label`、`aria-live`、`role="progressbar"` 与 `<header>`/`<main>` 语义地标。
5. **信息密度与状态反馈**：加载态仅初始纯文本「加载中...」；请求错误静默 `catch(() => {})`；SSE 断连无提示；刷新无 loading 态；HTTP 内网下剪贴板失败仍提示「已复制」。
6. **渲染与刷新抖动**：后端 `handleTransition` 每轮询 1 台主机即广播全量 `metrics` 快照（`main.go:237`），前端收到后每次整块 `grid.innerHTML` 重建，导致焦点丢失、过渡动画失效、点击中断。
7. **门禁覆盖盲区**：主应用 `frontend-gate.cjs` 仅扫描 `wwwroot/app`；`tests/frontend/overflow-and-clip-guard.test.mjs` 虽扫描 `plugins/*/ui/*.html`，但规则仅匹配 `.agent-card`/`.provider-card`/`.container-card`，未覆盖 `server-probe` 的 `.card`、Token、嵌入态与无障碍项。

---

## 2. 问题清单（附源码证据与影响分级）

> 分级标准：**P0** = 安全漏洞、功能不可用、核心状态失真或严重跨主题/嵌入遮挡；**P1** = 显著可用性/移动端/a11y 缺陷、关键监控信息缺失或渲染抖动；**P2** = 交互细节打磨、架构解耦与门禁补齐。

| 编号 | 级别 | 维度 | 源码证据（文件:行号 / 选择器） | 问题描述与用户影响 |
| :--- | :--- | :--- | :--- | :--- |
| **SP-01** | **P0** | 安全 / DOM 注入 | `index.html:64-80`（`grid.innerHTML = ...`）、`index.html:75`（`onclick="installAgent('${n.hostId}')"`）、`index.html:53`（`window.installAgent`） | **未转义插值与内联事件风险**：直接拼接 `n.name`、`n.hostId`、`n.platform`、`n.state` 到 `innerHTML`；若 Push Agent 或远端主机名含 `<`、`'`、`"` 等字符，可触发同源 DOM XSS 或导致按钮语法错误失效；同时违背 `FE-HTML-INLINE` 原则。 |
| **SP-02** | **P0** | 错误态 / 离线感知 | `index.html:82`（`fetch('api/nodes')...catch(() => {})`）、`index.html:94-95`（`new EventSource(...)`）、`index.html:53-56`（`installAgent`） | **异常全静默与断连无感知**：`load()` 不校验 `r.ok` 且吞掉异常，502/401 时页面卡死在「加载中...」或滞留陈旧数据；SSE 未监听 `onopen`/`onerror`，断连后无状态指示；`installAgent` 无 `try/catch` 与防连点锁，异常直接报未捕获 Promise 错误。 |
| **SP-03** | **P0** | 主题与 Design Tokens | `index.html:8`（`:root`）、`index.html:15,21-24,27,30-31`（11 处 CSS `#hex`）、`index.html:62`（2 处内联 `style="color:#..."`） | **亮色主题缺失与 13 处硬编码色值**：未定义 `[data-theme="dark"]` / `[data-theme="light"]` 及标准语义令牌（`--surface-bg`、`--surface-card`、`--text-primary`、`--text-muted`、`--accent-primary`、`--border-subtle`），与宿主亮色模式严重割裂。 |
| **SP-04** | **P0** | 嵌入式适配 / 悬浮避让 | `index.html:35-42`（`.header`）、`index.html:31`（`#toast { bottom:20px; right:20px; }`） | **缺 `.is-embedded` 去重顶栏且 Toast 撞击宿主悬浮球**：在宿主 iframe 内移动端重复显示顶栏标题与刷新按钮挤压首屏；固定在右下角 `20px` 的 `#toast` 与宿主 `64×64` 悬浮球热区重叠，导致反馈不可见或误触。 |
| **SP-05** | **P1** | 性能 / 渲染抖动 | `index.html:58-81,95`（`es.addEventListener('metrics', ... render())`）+ 后端 `main.go:237` | **高频全量 `innerHTML` 重建**：服务端每探活 1 台主机即广播全量列表，前端无合并/无增量 diff 直接清空重建 `grid.innerHTML`，导致进度条 `transition:width .3s` 失效、键盘焦点丢失、移动端滚动或点击按钮中途被打断。 |
| **SP-06** | **P1** | 信息密度与诊断价值 | `index.html:69-73`（仅展示 `load1` + `memPercent`）vs `main.go:21-34,375-379` | **关键监控与告警根因缺失**：未展示后端已返回的 `cpuPercent`、`diskPercent`、`lastMessage`、`updatedAt`，未接入 `/api/nodes/{id}/history` 历史数据；且 L62 将 `Initializing`/`Maintenance`/`Recovering` 误计入「异常/告警」，5 种 FSM 状态无专属样式。 |
| **SP-07** | **P1** | 触控与无障碍（a11y） | `index.html:13`（`input, button` 13px/29px）、`index.html:30`（`.btn` 12px/24px）、`index.html:28`（`transition`）、`index.html:38,44` | **触控、焦点、降动效与语义全面缺位**：按钮高度不足（未达桌面 `36px`/移动 `44px` 基线）、输入框 `<16px` 致 iOS 自动缩放；缺 `:focus-visible` 焦点环、缺 `@media (prefers-reduced-motion: reduce)`；缺 `<label>`、`aria-live`、`role="progressbar"` 及 `<main>` 地标。 |
| **SP-08** | **P1** | 视口边界与文本溢出 | `index.html:10`（`body`）、`index.html:19-20`（`.grid`, `.card`）、`index.html:67,69`（`<strong>`, `.meta`） | **无界列表与长文本撑破风险**：缺少滚动容器高度约束（`max-height: min(70vh, 640px)`、`overflow-y: auto`、`scrollbar-gutter: stable`、`min-height: 0`）；`.card` 缺 `min-width: 0`，长主机名/FQDN 缺 `overflow-wrap: anywhere` 或省略截断，窄屏下易挤压右侧 `.badge` 或产生横向溢出。 |
| **SP-09** | **P1** | 跨平台渲染 / 视觉降噪 | `index.html:36`（`<h1>📡 ...</h1>`）、`index.html:17-18,62`（`.stats`） | **依赖彩色 Emoji 与 KPI 栅格不齐**：标题使用 `📡` 在无 Emoji 字体的 Linux WebView 中易渲染为豆腐块 `□`（应改用内联 SVG）；3 枚 `.stats` 胶囊在 `390px` 窄屏下折行参差，应改为 `2×2` 紧凑网格并复用为快速状态筛选器。 |
| **SP-10** | **P2** | 交互反馈可靠性 | `index.html:51`（`toast` 未 `clearTimeout`）、`index.html:88-92`（`navigator.clipboard?.writeText`） | **Toast 竞态与 HTTP 环境假复制成功**：连续触发 Toast 会被旧定时器提前隐藏；在 `http://192.0.2.70:5272` 等非安全上下文下 `navigator.clipboard` 不可用或抛错，但代码忽略失败仍提示「已复制接入命令」。 |
| **SP-11** | **P2** | 路径拼接边界 | `index.html:89`（`${location.origin}${location.pathname}api/agent/ingest`） | **无尾斜杠路径拼错 URL**：若访问路径为 `/plugins/server-probe`（缺少末尾 `/`），会拼出 `/plugins/server-probeapi/agent/ingest` 无效接入地址；且未展示 `--id`、`--interval` 等 `lwt-probe-agent` 可选参数。 |
| **SP-12** | **P2** | 筛选、排序与详情钻取 | `index.html:37-41`（仅单搜索框）、`index.html:64-80`（扁平卡片） | **运维检索与钻取能力不足**：搜索框无清空按钮，缺状态/模式筛选与负载排序；无节点详情视图（`data-mode="list|detail"`）以承载历史曲线、探测日志与折叠 `<details>` 原始诊断 JSON。 |
| **SP-13** | **P2** | 嵌入式跨插件导航 | `index.html:76-77`（`<a href="../service-manager/?hostId=...">`） | **iframe 内相对跳转脱离宿主路由**：在嵌入式工作台中点击「关联服务/关联 K8s」会直接覆盖当前 iframe 内容，宿主侧栏与面包屑不同步；应优先通过 `window.parent.postMessage({ type: 'LWT_NAVIGATE', ... })` 通知宿主跳转，独立模式再降级相对链接。 |
| **SP-14** | **P2** | 架构与门禁覆盖 | `index.html:1-99`（单文件内联）、`tests/frontend/overflow-and-clip-guard.test.mjs:52-66` | **门禁未覆盖探针中心**：静态/单测门禁未校验 `plugins/server-probe/ui/` 的硬编码色值、`.is-embedded`、触控尺寸、`window.prompt/confirm` 禁用及内联事件，后续回归缺乏自动拦截。 |

---

## 3. 分阶段可执行优化方案

### 3.1 实施路线总览

| 阶段 | 目标与范围 | 解决的问题编号 | 预计改动文件（实施阶段） | 验收重点 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1：底座合规与 P0 止血** | 拆分 `styles.css` + `app.js`；消除 XSS/内联事件；落地双主题 Design Tokens 与宿主主题同步；接入 `.is-embedded` 与悬浮球避让；补齐错误态/SSE 断连态/HTTP 剪贴板降级 | SP-01 ~ SP-04、SP-07、SP-09、SP-10、SP-11 | `plugins/server-probe/ui/{index.html,styles.css,app.js}` | 0 硬编码色值、0 内联 `on*`、双主题切换正常、嵌入态无双顶栏/无遮挡、断网/502 可恢复 |
| **Phase 2：信息架构与移动端 Drill-down 升级** | `2×2` 可交互 KPI 概览 + 状态/模式筛选；卡片补齐 CPU/内存/磁盘/负载/`lastMessage`/`updatedAt`；`<dialog>` Agent 接入向导；`<=768px` 双态 Drill-down（`data-mode="list|detail"`）展示 `/api/nodes/{id}/history` 迷你趋势图与折叠 `<details>` 原始 JSON；嵌入态 `LWT_NAVIGATE` 桥接 | SP-06、SP-08、SP-12、SP-13 | `plugins/server-probe/ui/{index.html,styles.css,app.js}` | 10 种 FSM 状态精确映射、`390×844` 零横向溢出、详情态自动隐藏列表工具栏 |
| **Phase 3：渲染性能优化与机检门禁固化** | SSE 250ms 合并 + `hostId` 键值增量 DOM 更新（零焦点丢失）；固化静态门禁与 Playwright 视觉/交互巡检脚本 | SP-05、SP-14 | `plugins/server-probe/ui/app.js`、`tests/frontend/server-probe-ui-gate.test.mjs` | 高频 SSE 下焦点不丢、DOM 复用率 >95%、门禁命令退出码 0 |

---

### 3.2 CSS Design Tokens 规范化方案（Phase 1）

同时满足项目宿主 [`tokens.semantic.css`](../src/LinuxWebTool.WebHost/wwwroot/app/design-system/tokens.semantic.css) 的配色阶梯与全局体验规范的语义变量约定，**组件选择器内禁止出现任何裸 `#hex` / `rgb()` / `rgba()` 与 `!important`**：

```css
/* plugins/server-probe/ui/styles.css */
:root,
[data-theme="dark"] {
  color-scheme: dark;
  /* 核心语义令牌（与宿主 dark surface 阶梯对齐） */
  --surface-bg: #070b11;
  --surface-card: #0e1621;
  --surface-elevated: #162231;
  --surface-sunken: #04070b;
  --text-primary: #e6edf5;
  --text-secondary: #b6c4d4;
  --text-muted: #8b9eb3;
  --accent-primary: #38bdf8;
  --accent-primary-hover: #7dd3fc;
  --on-accent: #06121a;
  --border-subtle: #1b2836;
  --border-default: #2a3a4c;
  --border-control: #5a6c80;

  /* 语义状态令牌（覆盖 FSM 全部 10 种状态分组） */
  --status-ok-bg: #0c2d1c;
  --status-ok-fg: #86efac;
  --status-warn-bg: #3b2408;
  --status-warn-fg: #fde68a;
  --status-danger-bg: #3f1215;
  --status-danger-fg: #fca5a5;
  --status-info-bg: #102a43;
  --status-info-fg: #93c5fd;
  --status-muted-bg: #1e293b;
  --status-muted-fg: #cbd5e1;

  /* 布局与安全区令牌 */
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-pill: 999px;
  --touch-min-desktop: 36px;
  --touch-min-mobile: 44px;
  --fab-safe-right: 76px; /* 避让宿主右下角 64x64 悬浮球 */
}

[data-theme="light"] {
  color-scheme: light;
  --surface-bg: #f7f9fc;
  --surface-card: #ffffff;
  --surface-elevated: #f2f6fb;
  --surface-sunken: #eaf0f8;
  --text-primary: #0b1724;
  --text-secondary: #3a4c60;
  --text-muted: #506377;
  --accent-primary: #0369a1;
  --accent-primary-hover: #0284c7;
  --on-accent: #ffffff;
  --border-subtle: #e6edf6;
  --border-default: #cdd8e4;
  --border-control: #6e8196;

  --status-ok-bg: #e7f5ee;
  --status-ok-fg: #166534;
  --status-warn-bg: #fbf3e2;
  --status-warn-fg: #92400e;
  --status-danger-bg: #fbeaea;
  --status-danger-fg: #991b1b;
  --status-info-bg: #e8f0fc;
  --status-info-fg: #1e40af;
  --status-muted-bg: #e2e8f0;
  --status-muted-fg: #334155;
}
```

- **主题同步机制（同源免侵入）**：
  1. 启动时按优先级解析：`window.parent?.document?.documentElement?.getAttribute('data-theme')`（`try/catch` 同源安全读取）→ `localStorage.getItem('lwt_theme')`（与宿主 `store/theme.js` 的 `THEME_KEY = 'lwt_theme'` 保持一致）→ `matchMedia('(prefers-color-scheme: light)')`。
  2. 监听 `storage` 事件（捕获宿主切主题写入 `lwt_theme`）及 `MutationObserver`（同源监听宿主 `<html data-theme>` 属性变更），实现 0 延迟双主题同步。
- **强制基线约束**：
  - 所有按钮/链接/筛选胶囊：`min-height: var(--touch-min-desktop)`（`36px`），`@media (max-width: 768px)` 下升级为 `min-height: var(--touch-min-mobile)`（`44px`）+ `touch-action: manipulation`。
  - 所有 `<input>`/`<select>`：`font-size: 16px`（移动端防 iOS 自动缩放）。
  - 统一焦点环：`:is(button, a, input, select, summary, [tabindex]):focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 2px; }`。
  - 降动效守卫：`@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none; transition: none; scroll-behavior: auto; } }`。
  - 视口边界：外层主容器采用 `display: flex; flex-direction: column; min-height: 0;`，节点列表滚动容器设 `max-height: min(70vh, 640px); overflow-y: auto; scrollbar-gutter: stable;`，卡片设 `min-width: 0;`，主机名与元信息设 `overflow-wrap: anywhere;`。

---

### 3.3 布局、嵌入式适配与交互重构方案（Phase 1 + Phase 2）

#### 1. 嵌入式去重与宿主悬浮球避让
- 入口脚本检测 `if (window.self !== window.top) document.documentElement.classList.add('is-embedded');`。
- `@media (max-width: 768px)` 且 `.is-embedded` 生效时：
  - 隐藏与宿主重复的 `.topbar-brand`（标题与大刷新按钮），仅保留紧凑单行工具条（搜索 + 状态筛选 + `⋯` 更多菜单入口，右侧不与底部热区冲突）。
  - `#toast` 在移动端改置于顶部安全区（`top: 12px; left: 12px; right: 12px;`）或底部居中并预留 `padding-right: var(--fab-safe-right)`（`>=76px`），彻底避开宿主右下角 `64×64` 悬浮球。
  - 全页仅保留 1 个 Primary CTA（「接入 Agent」），刷新、筛选、详情返回等次要按钮一律采用幽灵/边框样式，禁止彩色 Emoji，全部图标改用 `16×16` 内联 SVG（`aria-hidden="true"`）。

#### 2. 信息分层、FSM 全状态映射与 KPI 交互
- **KPI 紧凑网格（`2×2`）**：在移动端使用 `grid-template-columns: repeat(2, minmax(0, 1fr))`（桌面 4 列），展示「全部节点」「健康」「预警/降级」「异常/熔断」，点击卡片直接切换对应状态过滤器（带 `aria-pressed`），避免将 `Initializing`/`Maintenance` 误算入异常。
- **10 种 FSM 状态语义映射表**：
  - `Healthy` → 健康（`--status-ok-*`）
  - `Suspect` / `Degraded` → 疑似抖动 / 性能降级（`--status-warn-*`）
  - `Unhealthy` / `CircuitOpen` → 异常 / 已熔断（`--status-danger-*`）
  - `Initializing` / `Recovering` / `HalfOpen` → 初始化 / 恢复中 / 半开探测（`--status-info-*`）
  - `Maintenance` / `Orphaned` → 维护中 / 已失联归档（`--status-muted-*`）
- **卡片指标与新鲜度**：
  - 紧凑展示 3 条资源条（CPU / 内存 / 磁盘，每条含 `role="progressbar"` + `aria-valuenow` + 阈值变色：`>=85%` 告警色、`>=75%` 预警色，与 `lwtkit/fsm.go` 的 `DegradeHighMark=85` / `DegradeLowMark=75` 对齐）。
  - 底部元信息行展示 `platform/arch · mode · Load1 · 更新于 Xs 前`；若 `updatedAt` 超过 60s 显示「数据陈旧」微标；若存在 `lastMessage` 且非 `ok`，以单行截断警示条展示原因，点击进入详情查看完整诊断。

#### 3. Master-Detail 移动端双态 Drill-down 与原生 `<dialog>`
- **节点详情态（`data-mode="list|detail"`）**：
  - 桌面端可采用右侧抽屉或主从分栏；`<=768px` 禁止上下堆叠，切换 `data-mode="detail"` 时自动隐藏列表专用标题、KPI 网格与工具栏，以贴边全屏视图展示：单行顶栏（`← 返回 | 节点名称 | ⋯`）→ 实时指标概览 → `/api/nodes/{id}/history` 轻量内联 SVG 折线图（Load1 / Mem / Disk）→ 快捷操作（探测 Agent、关联服务、关联 K8s）→ 原始 `HostMetrics` + 最近错误折叠 `<details><summary>原始诊断 JSON</summary><pre>...</pre></details>`。
  - 切换视图/返回列表时强制关闭已打开的 `<dialog>` 或菜单抽屉，杜绝状态残留。
- **Agent 接入向导（原生 `<dialog>`，严禁 `window.prompt/confirm`）**：
  - 点击「接入 Agent」打开原生 `<dialog>`（移动端自适应 Bottom Sheet 样式，支持遮罩点击与 `Esc` 关闭）。
  - 安全拼接入口 URL：`new URL('api/agent/ingest', location.href.endsWith('/') ? location.href : location.href + '/').toString()`，彻底根治缺尾斜杠导致的 URL 拼接错误。
  - 提供可选 `--id` 与 `--interval` 表单输入实时生成命令，并提供一键复制（优先 `navigator.clipboard.writeText`，在 HTTP 非安全上下文自动降级为 `textarea` + `document.execCommand('copy')`；两者均失败时明确提示「自动复制受限，请手动选中复制」并自动选中命令文本，杜绝假成功）。

#### 4. 跨插件导航桥接
- 对「关联服务」「关联 K8s」操作：在 `.is-embedded` 模式下优先发送同源 `window.parent.postMessage({ type: 'LWT_NAVIGATE', path: '/plugins', query: { plugin: 'service-manager', hostId } }, window.location.origin)`（与宿主 `usePluginIframeBridge.js:89-92` 契约一致）；非嵌入模式下保留标准 `<a href="../service-manager/?hostId=...">` 链接。

---

### 3.4 性能、轮询与渲染防抖优化方案（Phase 3）

1. **SSE 状态机与连接可观测性**：
   - 在工具栏右侧展示轻量连接徽章（`实时已连接` / `重连中…` / `已降级轮询`），绑定 `es.onopen` 与 `es.onerror`。
   - 若 SSE 连续失败超过 3 次或浏览器进入后台（`document.visibilityState === 'hidden'`），暂停高频渲染；SSE 断连期间启动 `15s` 退避轮询兜底，恢复 `onopen` 后自动停止轮询。
   - `fetch('api/nodes')` 增加 `AbortController`（防并发竞态）、显式校验 `if (!r.ok) throw new Error(...)`，失败时展示可点击「重试」的错误横幅而不清空已有快照。
2. **高频 SSE 帧合并（Coalescing）与键值增量更新（Keyed Reconciliation）**：
   - 收到 `metrics` 事件时仅写入 `pendingNodes` 并调度 `250ms` 节流/合并（或 `requestAnimationFrame`），将后端多节点逐台广播产生的脉冲合并为单次渲染。
   - 为每张节点卡片维护 `Map<hostId, HTMLElement>`（`data-host-id`），节点已存在时**仅原地更新变更的 `textContent`、状态类名与进度条 `style.width`**，绝不整块重写 `grid.innerHTML`；仅在节点增删或排序变化时调整 DOM 顺序。
   - **收益**：按钮点击不被打断、键盘焦点 100% 保留、进度条 CSS 过渡平滑生效、避免 `innerHTML` 带来的 XSS 风险（全部使用 `textContent` + `document.createElement` + 事件委托 `grid.addEventListener('click', ...)`）。
3. **Toast 定时器防竞态**：维护模块级 `toastTimer`，每次触发前 `clearTimeout(toastTimer)`，并为 `#toast` 声明 `role="status" aria-live="polite" aria-atomic="true"`。

---

## 4. 可机检的前端视觉与交互验收门禁设计

### 4.1 现有门禁覆盖 vs 拟议新增覆盖

| 检查项 | 现有覆盖情况（源码事实） | 拟议新增覆盖（`tests/frontend/server-probe-ui-gate.test.mjs` + Playwright） |
| :--- | :--- | :--- |
| 裸 `minmax(>=300px, 1fr)` | 已由 `overflow-and-clip-guard.test.mjs:25-36` 覆盖（`index.html:19` 当前合规） | 保持复用，不重复造轮子 |
| 卡片 `min-width: 0` 与断字 | `overflow-and-clip-guard.test.mjs:52-66` 仅覆盖 `.agent-card`/`.provider-card`/`.container-card` | **新增**：覆盖 `server-probe` 的 `.node-card`、`.node-title`、`.node-meta` |
| 硬编码色值 / `!important` | 仅 `wwwroot/app` 的 `frontend-gate.cjs` (`FE-TOKEN-ONLY`)，未覆盖插件 | **新增**：静态扫描 `plugins/server-probe/ui/*.css`，禁止 `:root`/`[data-theme]` 定义块外出现 `#hex`/`rgb(`/`rgba(` 及 `!important` |
| 内联事件 / `innerHTML` XSS / `prompt` / `confirm` | 仅主应用 `FE-HTML-INLINE`，未覆盖插件 | **新增**：静态扫描 `plugins/server-probe/ui/*.{html,js}`，禁止 `on\w+=`、`window.prompt(`、`window.confirm(`，并执行 `node --check` |
| 嵌入态、主题、a11y、降动效 | **无覆盖** | **新增**：静态断言 `[data-theme="dark"]` & `[data-theme="light"]`、`.is-embedded`、`:focus-visible`、`prefers-reduced-motion`、`max-height: min(70vh, 640px)`、`scrollbar-gutter: stable`、无 Emoji 标题 |
| 真实视口/交互/视觉巡检 | **无覆盖** | **新增**：Playwright `390×844`（独立态 + 模拟 iframe 嵌入态）与 `1440×900`（暗/亮双主题）自动化断言与截图抽检 |

### 4.2 可量化验收断言矩阵（供 Phase 1–3 实施后执行）

| 验收类别 | 视口 / 运行条件 | 可量化断言 | 合理例外与误报控制 |
| :--- | :--- | :--- | :--- |
| **语法与安全静态检查** | Node CLI（离线） | `node --check plugins/server-probe/ui/app.js` 退出码 `0`；`0` 处 `window.prompt`/`window.confirm`/`onclick=`；`0` 处业务规则内硬编码 `#hex` 与 `!important` | 允许 `:root` 与 `[data-theme="dark"|"light"]` 变量定义块内声明色值 |
| **移动端零溢出与触控基线** | Playwright `390×844`（含注入 64 字符长主机名与错误文案） | `document.documentElement.scrollWidth <= clientWidth`；`0` 个 `console.error` / `pageerror`；所有可见可点击元素 `rect.height >= 44`；所有 `<input>`/`<select>` `fontSize >= 16px` | 仅统计可见且非 `disabled` 的交互控件；进度条等非交互元素排除 |
| **嵌入态与悬浮球避让** | Playwright `390×844`（在宿主测试壳 iframe 内加载） | `html.is-embedded` 存在；顶部无重复大标题；Toast 与底部操作栏不与右下角 `64×64` 热区相交（`right >= 72px` 或位于顶部） | 独立全屏打开时允许展示完整顶栏 |
| **双主题与对比度** | Playwright `1440×900`（`data-theme="dark"` 与 `"light"` 切换） | 切换 `data-theme` 后 `body` 背景与文字计算色值实际变化；无透明/白底白字；长列表容器存在 `overflow-y: auto` 且高度受限 | — |
| **状态完备性与防抖** | Playwright Mock `/api/nodes`（空数组、502 错误、10 种 FSM 状态、1s 内连发 10 次 SSE） | 空态/错误态均渲染明确引导与重试按钮；连续 SSE 推送期间聚焦卡片按钮 `document.activeElement` 不丢失；点击卡片进入 `data-mode="detail"` 后列表工具栏隐藏，返回时 `<dialog>` 自动关闭 | — |
| **目视抽检** | 至少 1 张 `390×844` 嵌入态截图 + 1 张 `1440×900` 亮色截图 | 无 Emoji 豆腐块 `□`、无三层套娃边框、视觉主次清晰（每屏仅 1 个 Primary CTA） | — |

### 4.3 建议接入位置与执行命令
- **单元测试接入**：新增 `tests/frontend/server-probe-ui-gate.test.mjs`，由现有 `node --test tests/frontend/*.test.mjs` 或 `node scripts/verify-ui-and-agent-contracts.mjs` 自动纳管。
- **插件热更与在线验收**（实施代码改动后按 `AGENTS.md` 规范执行）：
  - 前端热更：`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin server-probe`（或针对 pfd70 节点热更，零容器停机）
  - 静态门禁：`node --check plugins/server-probe/ui/app.js && node --test tests/frontend/server-probe-ui-gate.test.mjs tests/frontend/overflow-and-clip-guard.test.mjs`

---

## 5. 事实、推断与未验证项边界说明

- **已核实源码事实**：上述 14 项问题（SP-01 ~ SP-14）的源码行号、选择器、后端 `HostMetrics` 字段、10 种 FSM 状态、SSE 广播时机、宿主 `lwt_theme` 与 `usePluginIframeBridge` 协议均直接读取仓库源码核实。
- **基于源码的行为推断**：iOS Safari `<16px` 输入框缩放、HTTP 非安全上下文下 `navigator.clipboard` 不可用导致假成功、以及多节点轮询触发高频 `innerHTML` 重建导致焦点丢失，均基于标准浏览器行为与 Go 后端循环广播逻辑推断。
- **未执行项（本次任务边界外）**：未对 `plugins/server-probe` 执行代码修改、未启动 pfd70 真机浏览器实测截图（待进入 Phase 1 实施阶段后，按 §4.2 断言矩阵使用 Playwright 完成真机/仿真前后对比验证）。
