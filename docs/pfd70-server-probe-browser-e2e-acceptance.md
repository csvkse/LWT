# pfd70 `server-probe` 通用浏览器自动化验收框架与 6 项真机验收报告

## 1. 概述与架构设计

本报告记录针对 `pfd70` 实例上 `server-probe`（服务器探针中心）插件构建的通用浏览器自动化验收框架，以及在 pfd70 实机 Chromium 上完成的 6 维端到端真机验收结果与问题审计。

### 1.1 资产清单

| 文件 | 角色 | 说明 |
| :--- | :--- | :--- |
| [`tests/smoke/lib/plugin-e2e-runner.mjs`](../tests/smoke/lib/plugin-e2e-runner.mjs) | 通用插件 6 维浏览器验收引擎 | 封装 Playwright/Chromium 动态探测、网络/控制台拦截、WCAG 对比度计算、桌面/移动端响应式与触控审计、iframe 嵌入态与 Toast 热区避让、SSE/轮询焦点稳定性与脱敏截图 |
| [`tests/smoke/pfd70-server-probe-e2e.mjs`](../tests/smoke/pfd70-server-probe-e2e.mjs) | `server-probe` 业务验收脚本 | 调用通用引擎对 `pfd70` `server-probe` 直连入口（`127.0.0.1:18131`）与反代入口（`127.0.0.1:5270/plugins/server-probe/`）执行完整 6 项真机验收，零明文凭据 |
| [`docs/pfd70-server-probe-browser-e2e-acceptance.md`](./pfd70-server-probe-browser-e2e-acceptance.md) | 真机验收报告 | 记录实测数据、覆盖矩阵、视觉目检发现的真实缺陷、CI 接入与回归指引 |

### 1.2 验收执行流水线

```mermaid
flowchart LR
  A["启动 Chromium (Headless)"] --> B["Ctx1: 桌面 1280x800"]
  B --> B1["验收 1: 路由/API 200 & 反代 401 Fail-Closed"]
  B --> B2["验收 3: dark/light 主题切换与 WCAG 对比度"]
  B --> B3["验收 5: 搜索/KPI/接入向导 Dialog/节点详情钻取"]
  B3 --> C["Ctx2: 移动 390x844"]
  C --> C1["验收 4: 零横向溢出 + 触控目标/字号审计"]
  C1 --> D["Ctx3: iframe 嵌入态 (桌面 + 移动)"]
  D --> D1["验收 6: .is-embedded / 顶栏去重 / Toast 避让 FAB / SSE 焦点稳定"]
  D1 --> E["汇总验收 1 & 2: 全链路零 404/5xx 与零 Console/PageError"]
```

---

## 2. 实测环境与运行命令

- **执行时间**：`2026-12-30T00:38:59Z` — `2026-12-30T00:39:10Z`（总耗时 `11.55s`）
- **运行命令**：`node tests/smoke/pfd70-server-probe-e2e.mjs`
- **退出码**：`0`（6/6 全部通过）
- **运行时环境**：
  - Node.js：`v22.24.0`
  - Playwright：`/tmp/pw/node_modules/playwright/index.mjs`（引擎自动探测，优先本地 `tests/smoke/node_modules`）
  - Chromium：`130.0.6723.31`（`/data/lwt/sf_data/_xdg/cache/ms-playwright/chromium-1140/chrome-linux/chrome`）
- **验收目标（零明文凭据）**：
  - 直连入口：`http://127.0.0.1:18131/`
  - 宿主反代入口探测：`http://127.0.0.1:5270/plugins/server-probe/`

---

## 3. 6 项真机验收结果矩阵

| 编号 | 验收维度 | 状态 | 实测关键指标与证据 |
| :---: | :--- | :---: | :--- |
| **1** | 路由与网络零 404/5xx | **PASS** | 全链路捕获 `23` 个 HTTP 响应，`0` 个 4xx/5xx、`0` 个异常失败请求；`GET /health` 返回 `200`（`plugin=server-probe, status=ok`）；`GET /api/nodes` 返回 `200` 且返回 3 个合法节点（`local[Healthy/local]`、`R7FN[Healthy/agentless-ssh]`、`S8[Degraded/agentless-ssh]`）；反代入口 `http://127.0.0.1:5270/plugins/server-probe/` 未带凭据返回 `401` JSON（Fail-Closed 符合 `platform_session` 规范） |
| **2** | 控制台零异常 | **PASS** | 全生命周期（桌面、双主题、交互钻取、移动端、嵌入态 SSE）累计 `console.error = 0`，未捕获 `pageerror = 0` |
| **3** | 暗/亮双主题切换 | **PASS** | `dark`：`bg=rgb(7, 11, 17)` / `fg=rgb(230, 237, 245)`，WCAG 对比度 **`16.71:1`**；切换 `light`（经 `localStorage['lwt_theme']` + `StorageEvent`）：`bg=rgb(247, 249, 252)` / `fg=rgb(11, 23, 36)`，WCAG 对比度 **`17.13:1`**（均远高于 AA `4.5:1` 基线） |
| **4** | 桌面 + 移动端 `390x844` 响应式 | **PASS** | 桌面 `1280x800`：`scrollWidth=1280 / clientWidth=1280`（溢出 `0px`）；移动 `390x844`：`scrollWidth=390 / clientWidth=390`（溢出 `0px`），`<40px` 触控目标 `0` 个，`<16px` 输入框 `0` 个 |
| **5** | 核心交互与详情钻取 | **PASS** | 初始渲染 `3` 张节点卡片；搜索无匹配项归零且清空按钮 `✕` 完整恢复 `3` 张卡片；KPI 筛选（`healthy=2`、`danger`、`all` 恢复 `3`）`aria-pressed` 同步准确；打开接入向导 `<dialog>` 修改 `--id`/`--interval` 实时生成 `104` 字符命令并正常关闭；钻取节点详情（`S8`）切换至 `data-mode="detail"`、原始诊断 JSON `<details>` 默认折叠、返回按钮恢复 `data-mode="list"` |
| **6** | 嵌入态与实时流稳定 | **PASS** | 桌面与移动 iframe 均自动挂载 `.is-embedded`；移动端嵌入态隐藏重复 `.topbar`（`display: none`）并展示 `.embedded-more-btn`（`display: flex`）；Toast 在桌面端位于 `right: 1204px`（安全避让右下角 `1216..1280px` 64×64 FAB 热区），移动端固定顶部 `top: 12..52.8px` 完全避让热区；SSE 状态保持 `实时已连接`，在 `2500ms` 实时流窗口内 `#searchInput` 焦点与输入值 `local` 零丢失 |

---

## 4. 真机视觉目检与真实前端缺陷发现

对真实 Chromium 截取的桌面端、移动端与嵌入态截图进行人工/视觉目检后，确认：
- **通过项**：全站采用内联 SVG，**零 Emoji 豆腐块（`□`）**；暗/亮双主题层次清晰；移动端 KPI 呈现紧凑 `2×2` 网格；嵌入态成功隐藏冗余顶栏并通过 Bottom Sheet 承载低频操作。
- **发现 1 项真实样式缺陷（待前端后续修复，本次验收严格遵守输出边界未改动插件源码）**：

| 严重度 | 问题位置 | 真实浏览器目检现象 | 根因定位 | 建议修复 |
| :---: | :--- | :--- | :--- | :--- |
| **P1（样式显示）** | `plugins/server-probe/ui/styles.css` | 1. 无报错时红色 `#errorBanner` 及其「重试」按钮仍占位可见<br>2. 搜索框为空时清空按钮 `#clearSearchBtn`（`×`）仍可见<br>3. 刚更新的节点卡片仍显示「数据陈旧」徽标（`.stale-badge`）<br>4. 未执行探测时详情页 `#detailProbeBox`（「远端环境探测结果」）仍渲染空框 | `styles.css` 为 `.error-banner`（`display: flex`）、`.clear-search-btn`（`display: inline-flex`）、`.stale-badge`、`#detailProbeBox` 等显式声明了 `display`，覆盖了浏览器默认 UA 规则 `[hidden] { display: none; }`，导致 HTML `hidden` 属性失效 | 在 `plugins/server-probe/ui/styles.css` 顶层基础规则中补充：<br>`[hidden] { display: none !important; }` |

---

## 5. 脱敏截图证据索引

截图已按隔离规则落盘至运行临时目录（本地独立运行时自动落盘至 gitignored 的 `tests/smoke/test-results/server-probe/`，不污染 Git 工作区）：

- `01-desktop-dark.png` — 桌面 `1280x800` 暗色主题首屏
- `02-desktop-light.png` — 桌面 `1280x800` 亮色主题切换
- `03a-agent-dialog.png` — 接入 Push Agent 原生 `<dialog>` 命令生成态
- `03b-node-detail.png` — 节点详情分栏钻取视图（含历史趋势 SVG 图表与默认折叠诊断 JSON）
- `04-mobile-390x844.png` — 移动端 `390x844` 独立视图（验证零溢出与触控基线）
- `05-embedded-desktop.png` — 桌面 iframe 嵌入态（验证 `.is-embedded` 与右下角 FAB 安全区 Toast）
- `05-embedded-mobile.png` — 移动 iframe 嵌入态（验证去重顶栏、`⋯` 菜单触发顶部 Toast 避让 FAB）

---

## 6. 复跑、扩展与 CI 接入指引

```bash
# 默认直连 pfd70 server-probe 并探测反代入口（零凭据）
node tests/smoke/pfd70-server-probe-e2e.mjs

# 自定义目标 URL 或截图输出目录
SERVER_PROBE_URL="http://127.0.0.1:18131" \
SERVER_PROBE_PROXY_URL="http://127.0.0.1:5270/plugins/server-probe/" \
E2E_SCREENSHOT_DIR="tests/smoke/test-results/server-probe" \
node tests/smoke/pfd70-server-probe-e2e.mjs
```

- **复用扩展**：新插件仅需创建薄业务脚本引入 `runPluginE2EAcceptance`（来自 `tests/smoke/lib/plugin-e2e-runner.mjs`），传入 `apiChecks`、`runCoreInteractions` 与 `embeddedOptions` 即可复用完整 6 维门禁。
- **未测项与局限说明**：未在无凭据条件下绕过反代鉴权测已登录态的宿主全页会话（遵守零明文凭据红线，反代入口仅验证未授权 `401` Fail-Closed）；如需在插件侧修复 P1 `[hidden]` 样式缺陷后回归，可在 `plugins/server-probe/ui/styles.css` 补齐规则后直接复跑上述验收命令。
- **回退方式**：本次新增为独立测试引擎、验收脚本与文档，无生产代码侵入；如需回退直接 `git rm` 上述 3 个新增文件即可。
