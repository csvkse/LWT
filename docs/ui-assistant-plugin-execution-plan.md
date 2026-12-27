# 通用AI助手跨插件执行根治方案（同源 Iframe 适配 + 声明式能力策略）

## 1. 问题定义与审核结论

2026-12-27 在 `pfd70`（`10.126.1.70:5272`）的移动端真机验证中，通用AI助手已能稳定打开「系统清理与优化助手」（`system-cleaner`）工作台，但无法执行插件内的「扫描发现 / 清理」操作，暴露出两个结构性断层：

1. **界面层断层**：插件控制台运行在宿主工作台/弹窗的 `<iframe :src="/plugins/<id>/...">` 内，`registry.js` 的 `ui.snapshot` / `ui.click` / `ui.fill` 仅扫描主站宿主 `document`，无法感知同源插件 `iframe.contentDocument`。
2. **能力层断层**：`backend.js` 的 `api.create` 白名单仅覆盖主站核心 API，不放行插件反代子路径；同时 `system-cleaner` 等插件尚未暴露受控的 MCP/Action 工具给 `ui-assistant`。

**根治原则**：不靠放宽主站 API 白名单（会破坏最小权限边界），也不引入重型外部浏览器驱动；采用 **策略模式（优先声明式 MCP/Action，其次同源 Iframe 适配，最后受控引导降级）+ 适配器模式 + 显式状态机**，在既有安全边界（R0–R4、同源校验、脱敏）内一次打通全仓插件执行能力。

---

## 2. 本地基础设施与第三方库适配性调研

| 评估维度 | 业界主流参考 | 本地基础设施现状 | 适配性结论 |
|---|---|---|---|
| **同源 Iframe 操作** | Playwright `frameLocator` / Browser-Use `frame_id` | 插件经宿主 Ingress 同源反代（`ingress.enabled: true`，`authMode: "inherit"`），`PluginWebviewModal.js` / `WorkbenchView.js` 渲染同源 `<iframe>` | **复用本地**：浏览器原生 `iframe.contentDocument` + `try/catch` 同源守卫，零依赖实现 `IframeDocumentAdapter` |
| **结构化插件调用** | MCP (Model Context Protocol) / OpenAI Tool Calling | `ui-assistant` 已内置 `LocalMCP` 客户端与 `policy.ClassifyDynamicMCP` 风险分级；`mcp-bridge` 已运行 | **复用本地**：高频插件优先通过现有 MCP 通道暴露受控工具，沿用 R0–R4 审批流 |
| **权限与安全边界** | 最小权限原则、同源策略（SOP）、不可信数据隔离 | `policy.Evaluate`（R0–R4 + `allowR3`）、`redactString`、`isSensitiveElement` | **复用本地**：插件 `iframe` 内元素同样强制走敏感字段过滤与 R0–R4 策略，严禁插件自降风险等级 |
| **外部重型库评估** | Puppeteer / Playwright Server / LangChain | Go 1.24 零依赖 + 前端零构建 Vue 3 ESM | **不引入**：容器内常驻重型驱动会带来内存/句柄风险，现有原生 DOM + MCP 已满足全部需求 |

---

## 3. 统一图表设计语言（C4 组件、状态机与时序）

### 3.1 C4 组件与模式边界图

```mermaid
C4Component
    title 通用AI助手跨插件执行架构（策略 + 适配器 + 安全边界）
    Container_Boundary(browser, "浏览器 (零构建 ESM)") {
        Component(registry, "UI 动作注册表", "registry.js", "统一调度主站与同源插件 DOM 动作")
        Component(iframe_adapter, "同源 Iframe 适配器", "IframeDocumentAdapter", "发现活动可见同源 iframe，封装 contentDocument 扫描与 ref 校验")
        Component(plugin_frame, "插件 Webview Iframe", "/plugins/<id>/...", "同源插件控制台界面（如 system-cleaner）")
    }
    Container_Boundary(plugin, "ui-assistant 插件 (Go 1.24)") {
        Component(engine, "执行引擎", "internal/agent", "维护跨插件执行状态机与预算")
        Component(strategy, "执行路由策略", "PluginExecutionStrategy", "按 MCP > 同源 Iframe > 引导降级 选择路径")
        Component(policy_mod, "策略与审批", "internal/policy / hitl", "R0-R4 风险判定与人工强确认")
        Component(local_mcp, "本地 MCP 适配器", "LocalMCP", "直接调用插件暴露的结构化 MCP 工具")
    }
    Rel(engine, strategy, "决策执行通道")
    Rel(engine, policy_mod, "校验风险与审批")
    Rel(strategy, local_mcp, "优先级 1: 结构化 MCP 调用")
    Rel(strategy, registry, "优先级 2: 同源 Iframe UI 操作", "SSE / HTTP")
    Rel(registry, iframe_adapter, "委托扫描与定位")
    Rel(iframe_adapter, plugin_frame, "同源访问 contentDocument", "DOM API")
```

### 3.2 跨插件执行状态机

```mermaid
stateDiagram-v2
    [*] --> RESOLVING_TARGET: 收到插件内操作意图
    RESOLVING_TARGET --> EXECUTING_MCP: 命中已注册插件 MCP 工具
    RESOLVING_TARGET --> CHECKING_IFRAME: 无 MCP 工具，探测活动插件 iframe
    CHECKING_IFRAME --> EXECUTING_IFRAME: 同源且可见且已就绪
    CHECKING_IFRAME --> GUIDED_FALLBACK: 跨域 / 未打开 / 受 R4 限制
    EXECUTING_MCP --> AWAITING_APPROVAL: R2/R3 需人工确认
    EXECUTING_IFRAME --> AWAITING_APPROVAL: R2/R3 需人工确认
    AWAITING_APPROVAL --> EXECUTING_MCP: 审批通过
    AWAITING_APPROVAL --> EXECUTING_IFRAME: 审批通过
    AWAITING_APPROVAL --> FAILED: 审批拒绝或过期
    EXECUTING_MCP --> SUCCEEDED: 执行成功
    EXECUTING_IFRAME --> SUCCEEDED: 执行成功
    EXECUTING_MCP --> FAILED: 接口/超时错误
    EXECUTING_IFRAME --> FAILED: 元素失联/执行失败
    GUIDED_FALLBACK --> [*]: 输出明确引导，停止空转
    SUCCEEDED --> [*]
    FAILED --> [*]
```

### 3.3 同源插件 Iframe 扫描与点击时序图

```mermaid
sequenceDiagram
    autonumber
    participant E as Go 执行引擎
    participant R as registry.js
    participant A as IframeDocumentAdapter
    participant F as 插件 iframe (system-cleaner)
    E->>R: ui.snapshot (keyword="扫描", includeIframe=true)
    R->>A: discoverActiveSameOriginFrames(document)
    A->>F: 校验同源 + 可见性 + contentDocument.readyState
    alt 同源且可见
        A-->>R: 返回 frame 元数据 (frameKey, title, doc)
        R->>R: 扫描宿主 + 活动插件 iframe，生成带 frameKey 的 ref
        R-->>E: 返回可交互节点 (含 context="系统清理与优化助手 [iframe]")
        E->>R: ui.click (ref="el_xxx")
        R->>A: resolveRef 校验 route + frame.isConnected + el.isConnected + TTL
        A->>F: 触发安全点击
        F-->>R: DOM 响应
        R-->>E: tool_result (ok=true)
    else 跨域或不可访问
        A-->>R: 返回 crossOrigin=true 标记
        R-->>E: 明确标注 iframe 不可穿透，触发 GUIDED_FALLBACK
    end
```

---

## 4. 核心设计模式落地方案

### 4.1 适配器模式：`IframeDocumentAdapter`（阶段 1，立即打通全仓插件）

在 `src/LinuxWebTool.WebHost/wwwroot/app/assistant/registry-iframe.js`（保持 `registry.js` ≤400 行）实现：

1. **活动同源 Iframe 发现**：
   - 仅扫描当前可见（`offsetWidth > 0 && offsetHeight > 0`）的插件 `<iframe>`（来自 `PluginWebviewModal` 或 `WorkbenchView`）。
   - 使用 `try { const d = frame.contentDocument; ... } catch { return { crossOrigin: true }; }` 严格隔离跨域异常，永不抛未捕获错误。
2. **统一 DOM 扫描与上下文标记**：
   - 将同源 `iframe.contentDocument.body` 接入现有 `walk(el, depth, context)`，默认 `context` 为插件标题（如 `系统清理与优化助手 [插件页]`），按钮自动可被 `keyword` 检索。
   - 同样执行 `isSensitiveElement` 与 `redactString`，杜绝读取插件内密码/Token 输入框。
3. **跨文档 `ref` 校验**：
   - `refs` 表项增加 `frame` 引用；`resolveRef` 校验 `route` 一致 + `(!entry.frame || entry.frame.isConnected !== false)` + `entry.element.isConnected !== false` + TTL 未过期。
   - 卸载或切换插件工作台时，旧 `iframe` `isConnected === false`，自动返回 `STALE_REF`。
4. **安全红线**：
   - 仅支持同源 `iframe`，绝不绕过浏览器同源策略。
   - 若页面存在不可访问的跨域 `iframe`，在 `ui.snapshot` 结果中返回 `crossOriginIframes: N` 提示，避免模型盲搜。

### 4.2 策略模式：`PluginExecutionStrategy`（阶段 2，高频插件结构化直连）

1. **策略优先级**：`DeclarativeMcpStrategy` > `SameOriginIframeStrategy` > `GuidedFallbackStrategy`。
2. **高频插件 MCP 化（以 `system-cleaner` 为首）**：
   - 暴露只读扫描工具（如 `system_cleaner__scan`，自动归类为 `R0`）与受控执行工具（如 `system_cleaner__prune_plan`，归类为 `R2/R3`）。
   - 策略层强制以 `policy.ClassifyDynamicMCP` 与审批系统裁决，插件不可自行降级风险。

---

## 5. 软件工程全流程交付计划

| 阶段 | 交付内容与放行门禁 |
|---|---|
| **阶段 1（P0，立即可落地）** | 新增 `registry-iframe.js`（`IframeDocumentAdapter`），接入 `registry.js` 的 `ui.snapshot` / `resolveRef`，更新 `systemPrompt` 说明同源插件页可直接扫描操作、跨域才降级引导 |
| **阶段 2（P1，结构化增强）** | 为 `system-cleaner` 等高频插件补充 MCP 只读/写工具，接入 `PluginExecutionStrategy` 优先级路由 |
| **门禁与回归** | `assistant-mvp.test.mjs` 新增 V1–V5 测试 + `frontend-gate.cjs`（确保 `registry.js` ≤400 行）+ `go test -race ./...` |
| **灰度与验收** | 热更新至 `pfd70`，真机打开「系统清理与优化助手」并让通用AI助手直接点击「开始扫描/体检」，验证零 `STALE_REF` 与零越权 |
| **回退预案** | `registry.js` 支持 `includeIframe: false` 开关；异常时前端热同步秒级回退 |

### 5.1 验证矩阵（V1–V6）

| 编号 | 测试场景 | 预期结果 |
|---|---|---|
| **V1** | 宿主页面包含可见同源插件 `iframe`，调用 `ui.snapshot(interactiveOnly: true, keyword: "扫描")` | 命中 `iframe` 内「开始扫描」按钮，返回有效 `ref` 与 `[插件页]` 上下文 |
| **V2** | 使用 V1 的 `ref` 调用 `ui.click` / `ui.fill` | 准确在 `iframe` 内触发点击/输入，返回 `ok: true` |
| **V3** | 关闭插件弹窗或卸载 `iframe` 后再调用旧 `ref` | `frame.isConnected === false`，准确返回 `STALE_REF` |
| **V4** | 存在跨域 `iframe`（访问 `contentDocument` 抛 `SecurityError`） | 不抛异常，返回 `crossOriginIframes: 1` 提示，不阻断宿主扫描 |
| **V5** | 插件 `iframe` 内存在 `type="password"` 或敏感字段 | 被 `isSensitiveElement` 跳过，不泄漏任何凭据 |
| **V6** | 手机端 `pfd70` 真机打开 `system-cleaner` 让助手执行只读扫描 | 助手直接定位并点击插件内扫描按钮，无 `LIMIT_REACHED` |
