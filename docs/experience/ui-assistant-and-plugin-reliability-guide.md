# 通用AI助手与插件可靠性排障及工程化指导经验书

> 沉淀自 LinuxWebTool (`ui-assistant` + `system-cleaner` + 前端助手视图) 全链路故障复盘、真机验证与门禁治理实战。按**分析与处理流程、经验技巧、通用脚本、典型问题与解法**组织，面向跨会话复盘与新功能防回归。

---

## 一、分析与处理流程

遇到“助手执行超时、卡死、无法操作插件、移动端 UI 错位或宿主机假死”等跨层问题时，按以下五步闭环推进，严禁跳过证据直接猜根因：

1. **只读取证与边界界定**
   - 先核对目标容器与本地卷映射，按时间窗读取 `audit/audit.jsonl`（错误码、耗时、`browser_delivery` 阶段）与 `transcript.jsonl`（工具入参/出参）。
   - 区分**可证实事实**与**待验证假设**；审计事件混记生命周期、模型请求与工具调用时，禁止用 `ok / total` 估算任务成功率。
2. **分层定位断点**
   - **链路层**：当纯本地同步工具（如 `ui.get_route`）也耗尽完整 30s 预算，优先排查共享的 SSE 分发队列、控制权租约与 `POST /tool-results` 回传，而非大模型或业务 API。
   - **策略层**：对照 `policy.Evaluate(risk, mode, allowR3)`、`store/config.json` 持久化配置与系统提示词，排查“提示词引导的动作被当前模式禁止”或“全局 `allowR3=false` 阻断 R3 工具”。
   - **执行层**：区分主站 DOM、同源插件 `iframe`、跨域 `iframe` 与后端插件 API；对同步重 I/O（如 `docker /system/df`）优先查宿主机内存/磁盘压力。
3. **复用评估与架构选型（拒绝过度引入重型库）**

| 能力域 | 业界主流方案 | 本地基础设施现状 | 复用与选型结论 |
|---|---|---|---|
| **工具投递与断路** | OpenTelemetry Trace + Circuit Breaker | Go 1.24 纯标准库（`go.mod` 零第三方依赖）+ 审计 JSONL + 原生 EventSource | **复用本地**：用 Go 通道/锁 + 有界回执表 + 半开只读探测实现，不引入追踪 SDK 或通用重试中间件 |
| **执行预算与死循环** | Claude Code / Cursor / OpenAI Agents SDK（25–50 步 + Doom-loop Guard） | `store.Config.MaxSteps` + Go 主循环 | **复用本地**：默认 `12 → 25` 步，叠加连续 3 次同参无进展早停与向后兼容 `turn_completed` 截断适配 |
| **DOM 引用与 Iframe** | Playwright `frameLocator` / Stagehand / Browser-Use（`isConnected` + 同源 frame） | 零构建 Vue 3 ESM + `registry.js` 原生 DOM API + 同源插件 Ingress | **复用本地**：以 `route + frame.isConnected + el.isConnected + TTL` 替代全页 `domSignature`，新增 `IframeDocumentAdapter` |
| **重 I/O 审计防护** | Docker Engine API 分类型 `df` + Singleflight + TTL Cache | `system-cleaner` 纯 Go HTTP 客户端 | **复用本地**：默认 `?type=image&type=container&type=build-cache` 跳过全卷递归 `du`，叠加 Singleflight + 120s 缓存 + 10s 超时 |

4. **TDD + 最小粒度热更新**
   - 先补可复现的 Go `-race` 并发/状态机测试与 Node VM 前端单测，再改代码；通过 `frontend-gate.cjs` 与 `verify-ui-and-agent-contracts.mjs` 门禁。
   - 严格遵循敏捷更新矩阵：改插件 Go 代码用 `hot-update-plugin.mjs`（5–8s 零容器停机），改主站前端用 `-FrontendOnly`（3–5s 零容器停机），严禁无故重建容器。
5. **真机在线验收与门禁固化**
   - 在隔离目标（如 `pfd70`）校验线上静态资产、真实配置、SSE `hello` 建链与 `ASST-*` 安全边界。
   - 将共性根因提炼为静态/契约门禁，防止同类缺陷在后续迭代回潮。

---

## 二、经验技巧

1. **三类状态必须物理分离**：会话生命周期（`Session.Transition`）、单次工具投递（`PENDING → QUEUED → RECEIVED → ACCEPTED/EXPIRED/CANCELLED`）、前端连接与展示状态独立维护；终态只写一次，回执未确认时禁止自动重做写操作。
2. **不要把“可恢复的预算暂停”当成“系统错误”**：触达 `MaxSteps` 时应通过适配器输出带 `limitReached/stepsUsed/maxSteps` 的 `turn_completed`，先广播 `turn_completed` 再发兼容 `error`，否则前端 `case 'error'` 会提前封死气泡导致截断横幅丢失。
3. **修改默认值后必须核查持久化卷配置**：代码里把 `MaxSteps` 默认值从 `12` 调到 `25` 后，已运行环境的 `state/config.json` 仍可能保留旧值 `12`，验收前必须核对 `/api/config` 实测值。
4. **前端模块超 400 行立刻按单一职责拆分**：如 `transport.js` 抽出 `transport-delivery.js`、`registry.js` 抽出 `registry-iframe.js`，既满足 `FE-FILE-SIZE-LIMIT` 门禁，也降低回归半径。
5. **移动端 Flex 滚动区防压扁三件套**：子卡片加 `shrink-0`、多工具（>2 条）默认折叠为一行总览条、消息列表底部加 `pb-4`；同时注意 `flex-wrap` 容器本身不可叠加 `shrink-0`（遵循 `FE-FLEX-WRAP-NO-SHRINK0`）。
6. **`formatDuration` 必须显式判空与非正数防护**：JS 中 `Number(null) === 0`，直接 `value < 0` 会把 `null` 渲染成 `0ms`。
7. **永远警惕同步全量 `docker /system/df`**：在 ≤8GB 内存宿主机上，不带 `type` 的 `/system/df` 会对所有 Volume 执行全盘递归 `du`，极易打满磁盘 I/O 与内核缓存导致整机假死重启。

---

## 三、通用脚本

### 1. 快速聚合 `ui-assistant` 审计与工具调用时间线（只读）
```bash
python3 - <<'PY'
import json
from pathlib import Path
base = Path('/app/data/plugins_data/volumes/ui-assistant/state')
for l in (base / 'audit/audit.jsonl').read_text().splitlines()[-20:]:
    e = json.loads(l)
    print(e.get('ts'), e.get('tool'), e.get('risk'), e.get('errorCode'), e.get('durationMs'))
PY
```

### 2. 本地全套回归与门禁校验（Go 竞态 + 前端单测 + 架构/契约门禁）
```bash
(cd plugins/ui-assistant && GOCACHE=/tmp/lwt-ui-go go test -race ./internal/session ./internal/agent ./internal/server) \
  && (cd plugins/system-cleaner && GOCACHE=/tmp/lwt-cleaner-go go test -race ./...) \
  && node --experimental-vm-modules tests/frontend/assistant-mvp.test.mjs \
  && node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs \
  && node scripts/verify-ui-and-agent-contracts.mjs
```

### 3. 零停机热更新与在线快检（以 `pfd70` 为例）
```bash
node scripts/hot-update-plugin.mjs --plugin ui-assistant --target pfd70 --build
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -FrontendOnly
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Mode AutoOnly -CaseFilter "ASST-*"
```

### 4. Mermaid 文档图表离线语法校验
```bash
node -e '
const fs=require("fs"); require("./plugins/obsidian-vault/ui/vendor/mermaid.min.js");
const blocks=[...fs.readFileSync(process.argv[1],"utf8").matchAll(/```mermaid\n([\s\S]*?)```/g)].map(m=>m[1]);
Promise.all(blocks.map(b=>globalThis.mermaid.parse(b))).then(()=>console.log("OK:",blocks.length));
' docs/ui-assistant-plugin-execution-plan.md
```

---

## 四、典型问题与解法

| 共性根因分类 | 典型症状 | 根因定位 | 根治解法 | 对应防回归门禁 |
|---|---|---|---|---|
| **1. 投递回执与并发竞态** | 工具连续 30s 超时；回传失败前端仍报成功；重复事件重复执行 | SSE 广播满队列静默丢弃；未校验控制代次与 `deliveryId` 回执；无连续超时熔断 | 定向投递 + `tool-received`/`tool-receipt` 回执查询 + 幂等去重 + 2 次超时断路器与 `ProbeBrowser` 半开恢复 | 助手投递回执与并发安全契约 |
| **2. 执行预算与轮次气泡错位** | 12 步硬掐断无提示；发“继续”后下方空白、工具卡串入上一轮 | `MaxSteps=12` 偏紧且走 `abortTurn("error")`；`lastAssistant()` 未限定在最后一条 `user` 消息之后 | `MaxSteps=25` + 3 次同参 `DoomLoopGuard` + `turn_completed(limitReached)` 横幅与一键「继续执行」+ `lastUserIdx` 隔离 | 执行预算、死循环早停与轮次气泡隔离契约 |
| **3. DOM 语义缺失、引用误杀与 Iframe 隔离** | `ui.snapshot` 盲搜 9 次；页面倒计时触发 `STALE_REF`；无法点击插件页内按钮 | 插件卡片缺 `data-assistant-card`；`resolveRef` 校验整页 `domSignature`；未扫描同源插件 `iframe` | 卡片补齐 `data-assistant-card/title` + `context` 透传；改为 `route + frame.isConnected + el.isConnected + TTL`；新增 `registry-iframe.js` 同源适配器 + `system-cleaner` 结构化 API | UI 快照语义、元素级引用与同源 Iframe 契约 |
| **4. 移动端布局压扁与零值计时** | 12 条工具卡被压扁裁切；`已思考 0ms`/`耗时 0ms`；正文贴底被遮挡 | 工具卡缺 `shrink-0` 且 `max-h-72` 挤占正文；`formatDuration(null)` 误转 `0ms` | 卡片补 `shrink-0` + 单行紧凑化 + >2 条折叠总览 + `pb-4`；`formatDuration` 过滤 `null`/`<=0` | 移动端防裁切与零值计时契约 |
| **5. 插件重 I/O 审计打挂宿主机** | 请求 `/api/docker/audit` 导致 8GB 宿主机假死重启 | 无过滤 `GET /system/df` 同步递归扫描所有 Docker Volume，且无单飞合并与缓存 | 默认 `?type=image&type=container&type=build-cache` 跳过卷扫描 + Singleflight 单飞锁 + 120s 缓存 + 10s 短超时 | 插件重 I/O 审计防打挂宿主机契约 |
