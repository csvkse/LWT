# 通用AI助手执行预算、引用稳定性与截断交互优化方案（架构评审版）

## 1. 现场证据与原方案审核结论

基于 2026-12-27 在 `pfd70`（`10.126.1.70:5272`）的移动端实测与审计日志（`21:03`、`23:01`、`23:10`），结合工作区源码核查，原初稿方案存在以下设计缺口，本版按**状态机、适配器模式、策略模式**与**软件工程全流程**完成重构：

| 审核维度 | 源码实证与原方案缺口 | 本版优化决策 |
|---|---|---|
| **状态机边界** | `agent.go:882` 触发 `cfg.MaxSteps` 时直接调用 `abortTurn(..., "error", CodeLimitReached)`，把**可恢复的预算暂停**与**不可恢复的技术失败**混为一谈 | 拆分终态：`PAUSED_LIMIT`（可续跑暂停）、`STOPPED_DOOM_LOOP`（无进展早停）、`FAILED_ERROR`（技术失败），严禁把预算耗尽归类为系统错误 |
| **策略模式** | 步数上限与重复调用检测耦合在主循环 `if` 分支中；`registry.js` 的 `resolveRef` 硬编码全页 `domSignature(doc)` 校验 | 抽象 `BudgetPolicy`（步数预算 + 死循环策略）与 `RefValidationStrategy`（元素级 `isConnected` 策略），支持按配置/环境切换与表驱动单测 |
| **适配器模式** | 后端 `turn_completed` 与前端消息卡片直接耦合字段，缺少新旧客户端兼容层 | 增加 `TurnOutcomeAdapter`（服务端事件适配）与 `ContinuationAdapter`（前端一键续跑适配），旧前端无破坏性变更 |
| **基础设施复用** | `store.Config` 已内置 `MaxSteps`；`plugins/ui-assistant/go.mod` 为纯 Go 1.24 标准库（零外部依赖）；前端为零构建原生 ESM + Vue 3 | 100% 复用现有基础设施，不引入重量级状态机/编排/浏览器驱动库 |
| **工程闭环** | 缺少契约冻结、特性开关、可观测指标口径与回退SOP | 补齐需求基线、契约矩阵、V1–V6 测试矩阵、灰度与回退标准 |

---

## 2. 本地基础设施与第三方库适配性调研

| 评估对象 | 业界参考方案 | 本地基础设施现状 | 适配性结论 |
|---|---|---|---|
| **多步执行与预算控制** | LangGraph / OpenAI Agents SDK（25–50 步预算 + Doom-loop 检测） | Go 1.24 纯标准库（`go.mod` 零第三方依赖），`store.Config.MaxSteps` 已存在 | **复用本地**：借鉴其“步数预算 + 重复签名早停”策略，用 Go 纯函数实现，不引入外部编排框架 |
| **状态机管理** | XState / looplab/fsm | 后端 `session.Transition`、前端 `AssistantCardState.js` 纯状态函数 | **复用本地**：沿用现有显式状态表与纯转换函数，避免增加前端打包或 Go 外部依赖 |
| **DOM 引用稳定性** | Playwright / Stagehand / Browser-Use（校验 `route + isConnected + visibility`） | 前端原生 DOM API + `registry.js` / `registry-dom.js` | **复用本地**：直接用原生 `el.isConnected` 替代整页 `domSignature`，零依赖消除动态刷新误杀 |
| **截断交互与组件** | Claude Code / Cursor（状态横幅 + 一键 Continue） | Vue 3 原生 ESM + `AssistantMessages.js` + `AssistantPanelSession.js` | **复用本地**：在现有消息气泡内扩展受控横幅，遵循 `frontend-gate.cjs` 约束 |
| **图表与设计验证** | Mermaid C4 / State / Sequence | 仓库内置 `plugins/obsidian-vault/ui/vendor/mermaid.min.js` | **复用本地**：沿用原架构文档图表规范并离线校验 Mermaid 语法 |

---

## 3. 统一图表设计语言（C4 组件、状态机与时序）

沿用项目架构文档的 Mermaid 规范（`C4Component`、`stateDiagram-v2`、`sequenceDiagram`）。

### 3.1 C4 组件与模式边界图

```mermaid
C4Component
    title 通用AI助手执行预算、引用校验与截断续跑架构（目标）
    Container_Boundary(browser, "浏览器 (零构建 ESM + Vue 3)") {
        Component(messages, "消息视图", "AssistantMessages.js", "渲染气泡、截断横幅与一键续跑按钮")
        Component(session_fe, "会话状态机", "AssistantPanelSession.js", "管理轮次气泡、续跑适配器")
        Component(registry, "UI 动作注册表", "registry.js", "通过 RefValidationStrategy 校验元素引用")
    }
    Container_Boundary(plugin, "ui-assistant 插件 (Go 1.24 stdlib)") {
        Component(engine, "执行引擎", "internal/agent", "驱动轮次状态机与工具循环")
        Component(budget, "预算与早停策略", "BudgetPolicy", "StepBudget + DoomLoopGuard 策略判定")
        Component(adapter, "轮次结果适配器", "TurnOutcomeAdapter", "将内部终态映射为兼容 SSE 载荷")
        Component(cfg, "配置存储", "internal/store", "托管 MaxSteps 与 allowR3 开关")
    }
    Rel(engine, budget, "每步评估继续/暂停/早停")
    Rel(engine, cfg, "读取 MaxSteps / allowR3")
    Rel(engine, adapter, "输出结构化终态")
    Rel(adapter, session_fe, "推送 turn_completed / limitReached", "SSE")
    Rel(session_fe, messages, "驱动截断提示与续跑状态")
    Rel(messages, session_fe, "触发一键继续执行")
    Rel(engine, registry, "下发 ui.snapshot / ui.click / ui.fill", "SSE / HTTP")
```

### 3.2 轮次执行预算状态机

```mermaid
stateDiagram-v2
    [*] --> RUNNING: 接收用户消息或续跑指令 (step = 0)
    RUNNING --> RUNNING: 工具成功且策略放行 (step += n)
    RUNNING --> COMPLETED: 模型输出最终回复 (无工具调用)
    RUNNING --> PAUSED_LIMIT: BudgetPolicy 判定达到 MaxSteps
    RUNNING --> STOPPED_DOOM_LOOP: DoomLoopGuard 判定连续 3 次同参无进展
    RUNNING --> FAILED_ERROR: 模型/传输/不可恢复异常
    PAUSED_LIMIT --> RUNNING: 用户点击「继续执行」开启新轮次
    COMPLETED --> [*]
    STOPPED_DOOM_LOOP --> [*]
    FAILED_ERROR --> [*]
```

### 3.3 预算耗尽、结构化暂停与一键续跑时序图

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户 / AssistantMessages
    participant F as AssistantPanelSession
    participant E as Go 执行引擎 + BudgetPolicy
    participant R as 浏览器 registry.js
    U->>F: 发起操作指令
    F->>E: POST /messages
    loop BudgetPolicy == CONTINUE
        E->>R: SSE tool_request (ui.snapshot / ui.fill)
        R->>R: ElementConnectedStrategy 校验 route + isConnected + TTL
        R-->>E: POST tool-results (ok)
        E->>E: 更新 step 与最近 3 次调用签名
    end
    alt BudgetPolicy == PAUSED_LIMIT
        E-->>F: SSE turn_completed (limitReached=true, stepsUsed, maxSteps)
        F->>U: 气泡底部渲染「已达步数上限」横幅 +「继续执行」按钮
        U->>F: 点击「继续执行」
        F->>E: POST /messages ("继续执行剩余步骤")
    else BudgetPolicy == STOPPED_DOOM_LOOP
        E-->>F: SSE turn_completed (doomLoop=true, reason)
        F->>U: 气泡底部渲染「检测到重复无进展操作，已自动暂停」提示
    end
```

---

## 4. 核心设计模式落地方案

### 4.1 策略模式（Strategy Pattern）

1. **后端执行预算策略 `BudgetPolicy`**（`plugins/ui-assistant/internal/agent/budget.go`）
   - 统一纯函数接口：`Evaluate(state BudgetSnapshot, nextCalls []ToolCall) BudgetDecision`
   - 返回决策枚举：`Continue` | `PauseLimit` | `StopDoomLoop`
   - **默认参数**：`store.DefaultConfig().MaxSteps` 由 `12` 提升至 `25`（保留配置可调，范围 `1..50`）。
   - **死循环早停策略**：记录单轮内最近 3 次工具调用签名 `(name, argsHash, ok, errorCode)`；连续 3 次完全一致且无进展时返回 `StopDoomLoop`，避免无意义耗尽 25 步。
2. **浏览器引用校验策略 `RefValidationStrategy`**（`src/LinuxWebTool.WebHost/wwwroot/app/assistant/registry.js`）
   - **默认策略（`element_connected`）**：校验 `ref` 格式 + TTL 未过期 + `route` 一致 + `el.isConnected !== false`。页面其他区域（倒计时、网速、插件状态轮询）刷新不再误杀 `ref`。
   - **严格回退策略（`full_dom_signature`）**：保留原 `domSignature(doc)` 作为可配置/测试回退策略，确保向后兼容与灰度回退能力。

### 4.2 适配器模式（Adapter Pattern）

1. **服务端轮次结果适配器 `TurnOutcomeAdapter`**
   - 触发 `PauseLimit` / `StopDoomLoop` 时，不再走 `abortTurn("error")`，而是通过统一适配器输出兼容的 `turn_completed` 事件（附加可选字段 `limitReached`、`doomLoop`、`stepsUsed`、`maxSteps`、`pendingTools`、`limitReason`）。
   - **向后兼容**：旧前端忽略新增可选字段，仍能正常结束 loading；新前端识别后渲染对应状态横幅。
2. **前端续跑适配器 `ContinuationAdapter`**（`AssistantMessages.js` + `AssistantPanelSession.js`）
   - 将气泡内的「继续执行」按钮点击统一适配为新一轮 `sendText('继续执行剩余步骤')`，自动由 `lastAssistant()` 在新用户消息下方创建新气泡，避免串入旧消息。
   - 权限提示增强：当 `allowR3=false` 时，在系统提示中明确告知模型当前 `allowR3` 关闭状态，避免模型误导用户“没有通道”，而是准确指引到“插件中心 → 通用AI助手 → 配置”开启。

---

## 5. 软件工程全流程交付计划

| 阶段 | 交付物与放行门禁 |
|---|---|
| **1. 需求与基线** | 固化当前基线：单轮 `MaxSteps=12`、`STALE_REF` 误杀率、`LIMIT_REACHED` 触发占比 |
| **2. 契约冻结** | 冻结 `turn_completed` 新增可选字段（`limitReached` / `doomLoop` / `stepsUsed` / `maxSteps` / `limitReason`），确认旧前端零破坏 |
| **3. TDD 与实现** | 先补齐 V1–V6 自动化测试，再分别落地 `budget.go`、`registry.js` 与 `AssistantMessages.js`；严格遵守 `frontend-gate.cjs`（单文件 ≤400 行、移动端防裁切） |
| **4. 回归与竞态门禁** | `go test -race ./...` + `assistant-mvp.test.mjs` + `frontend-gate.cjs` + `verify-ui-and-agent-contracts.mjs` 全绿 |
| **5. 灰度发布** | 经用户授权后按变更范围执行 `ui-assistant` 插件热更 + 主站 `FrontendHotSync`（零容器停机），运行 `ASST-*` 在线快检与移动端真机验证 |
| **6. 可观测与回退** | 审计日志按 `PAUSED_LIMIT` / `STOPPED_DOOM_LOOP` / `STALE_REF` 分类统计；异常时通过插件热更回退二进制或切换 `RefValidationStrategy` 回退 |

### 5.1 验证矩阵（V1–V6）

| 编号 | 测试场景 | 预期结果 |
|---|---|---|
| **V1** | 页面存在定时刷新节点，先 `ui.snapshot` 再 `ui.fill` / `ui.click` | 元素级校验通过，不再误报 `STALE_REF` |
| **V2** | 路由切换或目标弹窗关闭后调用旧 `ref` | `route` 不一致或 `isConnected === false`，准确返回 `STALE_REF` |
| **V3** | 单轮连续执行 16 步正常 UI 操作（默认 `MaxSteps=25`） | 顺利完成，不被 12 步硬掐断 |
| **V4** | 测试环境设 `MaxSteps=3` 触发预算耗尽 | 服务端输出 `turn_completed(limitReached=true, stepsUsed=3, maxSteps=3)`，气泡底部显示提示横幅与「继续执行」按钮；点击后自动续跑并在新气泡展示进度 |
| **V5** | 连续 3 次相同参数且无进展的工具调用 | `DoomLoopGuard` 提前终止并提示原因，不空耗完 25 步 |
| **V6** | 新服务端 + 旧前端兼容测试 & 手机窄屏 UI 校验 | 旧前端正常结束 loading 无报错；窄屏下横幅 `flex-wrap` 不溢出、按钮不裁切 |
