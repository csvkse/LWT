# pfd70 `service-manager` 前后端与浏览器 E2E 优化验收报告

## 1. 概述与优化总览

本报告总结 `service-manager`（全类型服务管理中心）插件在**前端工程与 UX 重构**、**后端多协议探活与清单路由收敛**、**静态门禁与 6 维真机浏览器 E2E 自动化验收**三个维度的优化成果与实测验收证据。

### 1.1 资产清单

| 类别 | 文件 | 职责与变更说明 |
| :--- | :--- | :--- |
| **清单与路由** | [`plugins/service-manager/plugin.json`](../plugins/service-manager/plugin.json) | `ui.entry` 由 `"ui/index.html"` 收敛为 `"web"`，对齐宿主 `subpath_proxy` Ingress 路由与前端路由门禁 |
| **后端微服务** | [`plugins/service-manager/cmd/service-manager/main.go`](../plugins/service-manager/cmd/service-manager/main.go) | Go 常驻微服务，内置 9 协议策略探活、lwtkit 防抖 FSM、依赖级联告警抑制、`SSEHub` 实时推送与 `high-risk:confirm` 二次确认受控启停 |
| **前端视图** | [`plugins/service-manager/ui/index.html`](../plugins/service-manager/ui/index.html) | 去除内联 `<style>`/`<script>` 与 Emoji 图标，改为内联 SVG、主从分栏 `data-mode="list|detail"`、原生 `<dialog>`（新增/高危确认/更多菜单）与折叠 `<details>` |
| **前端样式** | [`plugins/service-manager/ui/styles.css`](../plugins/service-manager/ui/styles.css) | 语义化双主题令牌（`dark`/`light`）、零裸色值、零 `!important`、视口高度与 `scroll-padding-top: 8px` 首卡防裁切、`.is-embedded` 嵌入态与 Toast 避让 FAB、移动端 `390x844` 44px 触控与 16px 字号基线、显式 `[hidden] { display: none; }` 守卫 |
| **前端逻辑** | [`plugins/service-manager/ui/app.js`](../plugins/service-manager/ui/app.js) | 宿主 `lwt_theme` 主题同步、10 种 FSM 状态与 9 种协议完整映射、`cardRegistry` 键值增量 DOM + `250ms` SSE 帧合并防焦点丢失、`inFlightActions` 防连点锁、`high-risk:confirm` 二次确认交互与 `LWT_NAVIGATE` 跨插件桥接 |
| **前端静态门禁** | [`tests/frontend/service-manager-ui-gate.test.mjs`](../tests/frontend/service-manager-ui-gate.test.mjs) | 4 项自动化静态门禁（文件拆分/语法、CSS 零裸色与边界规则、HTML/JS 零 XSS 与核心契约、正反例自测），实测 **4/4 PASS** |
| **通用 E2E 引擎** | [`tests/smoke/lib/plugin-e2e-runner.mjs`](../tests/smoke/lib/plugin-e2e-runner.mjs) | 提供 Playwright 动态加载、Chromium 路径探测、截图目录解析与敏感信息脱敏原语 |
| **真机 E2E 脚本** | [`tests/smoke/pfd70-service-manager-e2e.mjs`](../tests/smoke/pfd70-service-manager-e2e.mjs) | 复用通用引擎原语，对 `service-manager` 执行完整 6 维真机 Chromium 验收与 CRUD 闭环校验，零明文凭据 |

---

## 2. 前后端与测试优化总结

### 2.1 前端 UI/UX 与工程优化
1. **三文件职责解耦与安全基线**：彻底拆分旧版单文件 `index.html`（含内联 `<style>` 与内联脚本），消除 `innerHTML` 拼接、内联 `on*` 事件与 `window.prompt/confirm`，全部改用安全 DOM API、`textContent` 与原生 `<dialog>`。
2. **双主题与无障碍对比度**：建立 `:root` / `[data-theme="dark"]` / `[data-theme="light"]` 完整语义令牌体系，联动宿主 `localStorage['lwt_theme']`、`StorageEvent`、`MutationObserver` 与 `prefers-color-scheme`；零裸色值、零 `!important`，并内置 `:focus-visible` 与 `prefers-reduced-motion`。
3. **10 FSM 状态与 9 协议全量覆盖**：完整映射 `Initializing` / `Healthy` / `Suspect` / `Degraded` / `Unhealthy` / `CircuitOpen` / `Recovering` / `HalfOpen` / `Maintenance` / `Orphaned` 与 `http` / `https-tls` / `tcp` / `dns` / `postgres` / `mysql` / `redis` / `systemd` / `docker`。
4. **实时流稳定性与防误操作**：使用 `Map` 键值增量更新卡片（`cardRegistry`）配合 `250ms` SSE 帧合并及 3 次失败自动降级 `15s` 轮询，保证实时推送下搜索框焦点零丢失；引入 `inFlightActions`（`Set`）防连点锁保护启停/重启/删除流程。
5. **嵌入态与移动端适配**：通过 `window.self !== window.top` 自动挂载 `.is-embedded`，隐藏重复 `.topbar` 并暴露紧凑菜单与底部抽屉；Toast 在桌面嵌入态通过 `--fab-safe-right: 76px` 避让右下角 `64×64` FAB 热区，在移动端（`<= 768px`）置顶显示；列表容器配置 `max-height: min(70vh, 640px)`、`scrollbar-gutter: stable`、`scroll-padding-top: 8px` 防首卡裁切；显式声明 `[hidden] { display: none; }` 杜绝隐藏元素穿帮。

### 2.2 后端与插件清单优化
1. **Ingress 入口标准化**：[`plugins/service-manager/plugin.json`](../plugins/service-manager/plugin.json) 将 `ui.entry` 更新为 `"web"`，与 `ingress.routes`（`subpath_proxy` + `platform_session` 鉴权）完全对齐，未授权访问反代路径时严格 Fail-Closed 返回 `401` JSON。
2. **多协议探活与受控生命周期**：后端基于 `ProbeStrategy` 支持 9 类协议探活（含 TLS 证书剩余天数、Redis `PING/PONG`、PostgreSQL `SSLRequest`、MySQL v10 握手与远端 Systemd/Docker 检查），配合 `lwtkit.TargetStateMachine`、上游 `dependsOn` 级联告警抑制与 `PrepareConfirm`/`ConsumeConfirm` 高危二次确认。

### 2.3 测试与验收体系建设
1. **静态回归门禁**：`node --test tests/frontend/service-manager-ui-gate.test.mjs` 全部 **4/4 PASS**（耗时 `356ms`），锁定样式令牌、零 XSS、嵌入态与契约不回退。
2. **6 维真机 E2E 验收脚本**：[`tests/smoke/pfd70-service-manager-e2e.mjs`](../tests/smoke/pfd70-service-manager-e2e.mjs) 复用 [`tests/smoke/lib/plugin-e2e-runner.mjs`](../tests/smoke/lib/plugin-e2e-runner.mjs) 原语；当目标实例服务列表为空时自动注入临时自检 HTTP 目标并同步探活，验收结束后在 `finally` 中自动 `DELETE` 清理，确保空库场景下也能真实验证首卡边界防裁切、搜索过滤与详情钻取且零数据残留。

---

## 3. 6 维真机浏览器 E2E 验收实测结果

### 3.1 实测环境与执行信息
- **执行时间**：`2026-12-30T04:59:55Z` — `2026-12-30T05:00:07Z`（总耗时 `12.37s`）
- **语法检查**：`node --check tests/smoke/pfd70-service-manager-e2e.mjs`（退出码 `0`）
- **真机结果**：**6/6 PASS**（`ok: true`，退出码 `0`）
- **运行时环境**：
  - Node.js：`v22.24.0`
  - Playwright：`/tmp/pw/node_modules/playwright/index.mjs`
  - Chromium：`130.0.6723.31`（`/data/lwt/sf_data/_xdg/cache/ms-playwright/chromium-1140/chrome-linux/chrome`）
- **验证目标（零明文凭据）**：
  - 工作区新版 UI 实测实例：`http://127.0.0.1:18933/`（同构 `plugins/service-manager/service-manager` 二进制 + 重构后 `plugins/service-manager/ui/`）
  - pfd70 实时宿主反代入口探测：`http://127.0.0.1:5270/plugins/service-manager/`

### 3.2 6 维验收结果矩阵

| 编号 | 验收维度 | 状态 | 实测关键指标与证据 |
| :---: | :--- | :---: | :--- |
| **1** | 路由与网络零 404/5xx | **PASS** | 全链路捕获 `26` 个 HTTP 响应，`0` 个 4xx/5xx、`0` 个异常失败请求；`GET /health` 返回 `200`（`plugin=service-manager, status=ok`）；`GET /api/services` 返回 `200` 并通过 9 协议与 10 FSM 状态校验（`e2e-seed-*`：`http/Healthy/1ms`）；反代入口 `http://127.0.0.1:5270/plugins/service-manager/` 未带凭据返回 `401` JSON（Fail-Closed） |
| **2** | 控制台零异常 | **PASS** | 全生命周期累计 `console.error = 0`，未捕获 `pageerror = 0` |
| **3** | 暗/亮双主题切换与对比度 | **PASS** | `dark`：`bg=rgb(7, 11, 17)` / `fg=rgb(230, 237, 245)`，WCAG 对比度 **`16.71:1`**；切换 `light`：`bg=rgb(247, 249, 252)` / `fg=rgb(11, 23, 36)`，WCAG 对比度 **`17.13:1`**（均远高于 AA `4.5:1` 基线） |
| **4** | 桌面 + 移动端 `390x844` 零溢出、首卡防裁切与 `[hidden]` 不可见性 | **PASS** | 桌面 `1280x800`：`scrollWidth=1280 / clientWidth=1280`（溢出 `0px`），首卡 `topDeltaPx=8px`（`topClipped=false`、`viewportTopClipped=false`、`bottomClipped=false`、`doubleVerticalScroll=false`），`13` 个 `[hidden]` 元素 `0` 违规；移动 `390x844`：`scrollWidth=390 / clientWidth=390`（溢出 `0px`），`<40px` 触控目标 `0` 个，`<16px` 输入框 `0` 个，首卡 `topDeltaPx=8px` 零裁切，`13` 个 `[hidden]` 元素 `0` 违规 |
| **5** | 核心交互与详情钻取 | **PASS** | 7/7 子步骤通过：初始渲染 `1` 张卡片；搜索无匹配归零且 `#clearSearchBtn` 显隐准确恢复；KPI 筛选（`healthy`/`danger`/`all`）`aria-pressed` 同步；协议类型筛选（`http`→`all`）；原生 `#addServiceDialog` 新增服务并闭环关闭；详情页钻取（`data-mode="detail"`、原始 JSON `<details>` 默认折叠、返回隐藏 `#detailView`）；原生 `#confirmDialog` 删除临时服务并恢复初始数量 |
| **6** | 嵌入态 Toast 避让与实时流稳定 | **PASS** | 桌面与移动 iframe 均挂载 `.is-embedded`，隐藏重复 `.topbar`（`display: none`）并展示 `.embedded-more-btn`（`display: flex`）；双端嵌入态均通过零溢出、`topDeltaPx=8px` 与 `[hidden]` 零违规审计；经 `#embeddedMoreBtn` → `#sheetProbeNowBtn` 触发 Toast（「全量探活完成」）：桌面 Toast `rect=[1096..1204, 739.2..780]` 避让右下角 FAB `[1216..1280, 736..800]`（`overlapsFab=false`），移动 Toast 置顶 `rect=[12..378, 12..52.8]` 避让 FAB `[326..390, 780..844]`（`overlapsFab=false`）；SSE 保持 `实时已连接`，`2500ms` 窗口内 `#searchInput` 焦点与输入值 `http` 零丢失 |

---

## 4. 关键发现、同步提示与后续建议

1. **pfd70 在线目录同步提示**：实测探测 `pfd70` 运行中实例 `http://127.0.0.1:18133` 的 `/health`（`200 OK`）与 `/api/services`（`200 []`）均正常，但容器运行目录 `/app/data/plugins/service-manager/ui/` 目前仍保留 12 月 29 日重构前的单文件 `index.html`（`5266B`），尚未同步工作区新版 `ui/{index.html,styles.css,app.js}`。完成插件热更新同步后，可直接对默认地址 `http://127.0.0.1:18133` 复跑 `node tests/smoke/pfd70-service-manager-e2e.mjs` 完成线上复验。
2. **通用引擎扩展建议**：`service-manager` 在 `.is-embedded` 嵌入态下于桌面与移动端均隐藏了 `.topbar`（通过 `#embeddedMoreBtn` → `#moreDialog` 承载低频操作），而 [`tests/smoke/lib/plugin-e2e-runner.mjs`](../tests/smoke/lib/plugin-e2e-runner.mjs) 目前仅提供 `mobileToastTrigger` 回调、桌面端仍仅支持单点击 `toastTriggerSelector`。建议后续为通用引擎补充可选的 `desktopToastTrigger` 回调，以便进一步收薄各插件业务 E2E 脚本。

---

## 5. 复跑与回归命令

```bash
# 1. 语法门禁与前端静态门禁
node --check tests/smoke/pfd70-service-manager-e2e.mjs
node --test tests/frontend/service-manager-ui-gate.test.mjs

# 2. 默认针对 pfd70 service-manager（18133）与反代入口（5270）执行 6 维真机验收（零凭据）
node tests/smoke/pfd70-service-manager-e2e.mjs

# 3. 自定义目标地址与截图目录（截图默认落盘至 AO_SCRATCH_DIR 或 tests/smoke/test-results/service-manager）
SERVICE_MANAGER_URL="http://127.0.0.1:18133" \
SERVICE_MANAGER_PROXY_URL="http://127.0.0.1:5270/plugins/service-manager/" \
node tests/smoke/pfd70-service-manager-e2e.mjs
```
