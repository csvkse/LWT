# 前端 UI 通用助手：会话上下文、自动压缩与 Agent 配置缺口核实及分期落地规划

> **文档性质**：只读核实 + 差距分析 + 分期规划。除本文档外，未修改任何业务源码、配置、依赖或运行环境；未执行构建/测试，未连接任何真实模型、插件或外部服务。
> **核实日期**：2026-12-17
> **核实范围**：`plugins/ui-assistant/**`、`src/LinuxWebTool.WebHost/wwwroot/app/assistant/**`、`plugins/ai-gateway/**`（仅复用处）、`src/LinuxWebTool.WebHost/Features/Mcp/Endpoints/McpEndpoints.cs`、相关既有方案文档与测试文件。
> **凭据口径**：全文仅使用占位符（`https://api.example.com/v1`、`sk-proj-test-secret-key-1234567890`、`<ADMIN_PASSWORD>`、`127.0.0.1`），不含任何真实密钥、线上域名或环境文件内容。

## 证据标记约定

| 标记 | 含义 |
| :--- | :--- |
| **F#（事实）** | 本次已在当前工作区源码/测试中只读核实，附文件路径与行号 |
| **I#（推断）** | 由已核实事实推出的行为结论，未经端到端运行验证 |
| **U#（待验证）** | 实施前需通过受控实验或查阅上游一手资料确认 |
| **业界** | 第三方开源/商业 Agent 公开资料整理；**本次未联网复核**，实施前需重新核对版本、配置项名称与许可证 |

> 行号基于 2026-12-17 当前工作区（工作区含未提交修改）。路径与符号名是稳定锚点，行号可能随迭代漂移。

---

## 0. 结论速览

| 问题 | 核实结论 | 影响 |
| :--- | :--- | :--- |
| 后端 LLM `messages` 是否无限增长？ | **是**。`run.history` 仅在内存按会话追加，无总字节/总 token 上限；`system + 全量 tools + 全量 history` 每次原样发送 | 长会话必然触达模型上下文上限，上游返回 4xx 后直接失败 |
| 是否有截断？ | 只有**单条工具结果** 64KB 上限与持久化历史每会话 200 条/预览 2KB 的环形裁剪；**对送入模型的 `run.history` 没有任何裁剪** | 多轮工具调用后上下文快速膨胀 |
| 切回历史会话是否恢复后端上下文？ | **没有**。`selectHistory` 仅把脱敏历史记录映射为前端消息渲染，并清空当前 `sessionId`；下一次发送会新建空上下文会话 | 历史会话只能“看”，不能“续聊” |
| 刷新页面能否续聊？ | **不能**。`sessionId` 与 `tabId` 均不持久化，每次加载都 `POST /api/sessions` 新建会话 | 刷新即丢失模型上下文与前缀 |
| 是否已有自动压缩 / 上下文占用显示？ | **完全没有**。配置、后端逻辑、SSE 事件、前端 UI 均无 token 预算、阈值、`/compact`、占用条 | 核心痛点 |
| 是否已有 `usage` 数据基础？ | **有**。`provider` 已解析 `usage` 并经 `turn_completed` 下发；前端已存入消息对象但**未渲染**；持久化历史不存 `usage` | 复用成本低 |
| 常见 Agent 配置项缺口 | 仅有 `provider/baseUrl/model/temperature/allowR3/allowLoopbackUpstream/maxSteps/requestTimeoutSec/approvalTimeoutSec/defaultMode`；缺 `maxOutputTokens/topP/reasoningEffort/customSystemPrompt/toolTimeoutSec/重试/工具结果上限/工具分类开关/压缩配置/会话管理` | 配置面偏窄，且插件页只暴露其中 4 项 |
| 可复用基础设施 | `ai-gateway` 已具备 `/v1/models`（按 ClientKey 作用域过滤）与 `/v1/messages/count_tokens`（启发式估算）；宿主 `/mcp` 已可直接用 JWT 调用 | 模型下拉、token 估算、MCP 动态发现均有底座 |
| 建议节奏 | **P0**：上下文预算 + 滑窗裁剪兜底 + 手动压缩 + 占用条 + `/compact` + 模型下拉 + 修复编辑/重试与后端上下文分叉；**P1**：完整配置中心 + LLM 结构化摘要压缩 + 刷新续聊 + 会话管理/斜杠命令；**P2**：MCP 动态工具发现、滑动微压缩、网关上下文元数据、检索/分支 | 先止血、再补配置、再做智能化 |

---

## 1. 现状核实（逐维度）

### 1.1 会话与后端上下文生命周期

| 编号 | 事实 | 证据 |
| :--- | :--- | :--- |
| F1 | 会话仅保存在内存 `session.Manager`；`Session` 创建时写 `ExpiresAt = now + 2h`，但整个插件内**没有任何过期清理/定时器读取 `ExpiresAt`** | `plugins/ui-assistant/internal/session/session.go:144-164`（161 行）、`:167-179`、`:347-404` |
| F2 | `runState.history []provider.Message` 按会话保存在 `Engine.runs` map 中，首次 `StartTurn` 创建，**没有从持久化历史加载的路径**，也**没有删除 `/ 清理逻辑** | `plugins/ui-assistant/internal/agent/agent.go:90-100`、`:160-169`、`internal/server/server.go:453-463` |
| F3 | 每个 LLM 回合把用户文本（含 `page_context` 拼接）追加到 `run.history`；无工具调用时追加 assistant 文本；有工具调用时追加 assistant `tool_calls` 与 `tool` 消息 | `agent.go:541-553`、`:633-636`、`:666-670`、`:754-759` |
| F4 | 每次请求由 `buildRequest` 组装：1 条固定 `systemPrompt(mode)` + 全量 `run.history`（逐字段脱敏），附带全量 `Catalog.ToolDefsJSON()` | `agent.go:711-752`、`internal/policy/catalog.go:215-228` |
| F5 | `history.json` 是脱敏环形历史：最多 20 个会话、每会话 200 条记录；仅记录 `message/tool` 元数据与预览（`preview` 截断 2KB），**不含 `usage`、不含完整 `tool` 消息内容、不含 `tool_calls` 参数全文**，且每次追加整文件重写 | `internal/history/history.go:17-23`、`:26-44`、`:130-140`、`:150-207`、`:236-257`、`:333-372` |
| F6 | `history.json` 通过 `history.Open(stateDir/history.json)` 在引擎/服务端启动时加载，供 `GET /api/sessions/{id}/history` 回放；进程重启后会话对象不在内存，仅回放记录存在 | `agent.go:140-144`、`server.go:119-130`、`:774-823`；测试 `server_test.go:2092-2190` |
| F7 | `DELETE /api/sessions/{id}` 只取消并移除内存会话，注释与契约明确“历史保留”，`history.Store.Delete` 存在但**未挂任何路由** | `server.go:453-463`、`history.go:319-331`、`PROTOCOL.md:27`、`:140-144` |
| F8 | 运行错误（模型 4xx/超时等）直接 `abortTurn` 结束当前轮，未追加 assistant 错误消息，也不回滚本轮已追加的 user / tool 消息 | `agent.go:597-618`、`:692-709` |

**推断：**

- **I1**：单个会话在同一标签页内持续对话时，`run.history` 单调增长到模型上下文上限；由于 `provider` 未处理 `context_length_exceeded` 类错误，用户只会看到 `model provider returned status 400`（`agent.go:604-616`），无自动恢复路径。
- **I2**：刷新页面/关闭标签页后，旧会话在 `sessions` 与 `engine.runs` 中常驻（直到插件进程重启），既无 TTL 回收也无内存上限；长期运行会积累孤儿会话（`session.go:347-404`、`agent.go:160-169`）。
- **I3**：`Edit/Retry` 只改前端 `messages` 数组，规则发送不携带任何后端截断指令，后端 `run.history` 仍保留被编辑/被重试前的原始轮次，导致“界面看到的对话”和“模型实际收到的上下文”分叉（见 1.2）。

### 1.2 前端会话控制与历史回放

| 编号 | 事实 | 证据 |
| :--- | :--- | :--- |
| F9 | `makeTabId()` 每次加载随机生成 `tab-<ts>-<rand>`，仅存在闭包内；`sessionId` 仅为 `ref('')`，均不写入 `localStorage/sessionStorage`；`localStorage` 只用于面板宽度/高度/布局 | `wwwroot/app/assistant/transport.js:35-37`、`AssistantPanelSession.js:41`、`AssistantPanelLayout.js:5-7` |
| F10 | `ensureSession()`：无 `sessionId` 时读取 `/api/config` 后直接 `POST /api/sessions` 新建会话（标题硬编码 `'UI Assistant'`），然后连 SSE；**没有任何恢复旧会话的代码** | `AssistantPanelSession.js:222-250` |
| F11 | `applyHistory(view)` 仅调用 `historyRecordsToMessages` 覆盖前端 `messages` 并回填 `mode`；不发任何后端请求 | `AssistantPanelSession.js:300-305`、`AssistantCardState.js:135-185` |
| F12 | `selectHistory(item)` 拉取 `GET /api/sessions/{id}/history` → `applyHistory`；若选中非当前会话则 `closeEvents()` + `clearSession()`（把 `sessionId` 置空）；下次 `sendText` 走 `ensureSession` 新建空上下文会话 | `AssistantPanelHistory.js:31-48`、`AssistantPanelSession.js:267-285`、`:222-250` |
| F13 | 历史列表项标题全部来自会话 `Title`；因前端建会话时固定传 `'UI Assistant'`，持久化历史里自动取首条用户消息作标题的分支基本不会触发；无重命名接口 | `AssistantPanelSession.js:233`、`history.go:171-180`、`server.go:158-175` |
| F14 | 历史面板只有列表/刷新/选择，无搜索、重命名、删除、导出、分页；`history.json` 的 `Delete` 无路由 | `AssistantHistory.js:26-55`、`server.go:158-175` |
| F15 | `saveEdit()` 直接改本地消息并 `splice` 后续；`retryMessage()` 直接 `splice` 并重发；两者均无后端上下文截断调用 | `AssistantPanelSession.js:314-334` |
| F16 | 输入框只有 Enter 发送 / Shift+Enter 换行与排队；**无斜杠命令解析** | `AssistantComposer.js:47-58`、`:97-115` |
| F17 | 消息时间线渲染思考卡时长、工具卡时长/预览/审批状态；`usage` 虽保存在消息对象但**无任何渲染**；历史映射出的消息 `usage` 恒为 `null` | `AssistantMessages.js:114-134`、`AssistantCards.js:18-22`、`:60`、`AssistantCardState.js:67-74`、`:180-181` |
| F18 | `turn_completed` 事件已下发 `usage:{promptTokens,completionTokens,totalTokens}` 与 `durationMs`；`thinking_delta` 不写入持久化历史 | `agent.go:639-648`、`PROTOCOL.md:106-111`、`AssistantPanelSession.js:154-160` |

**推断：**

- **I4**：用户从历史列表点开一个已结束会话后继续输入，界面会显示旧消息 + 新问题，但模型实际只看到新问题（新会话空 `run.history`）；在用户看来是“上下文丢失/失忆”，且没有任何提示。
- **I5**：`newConversation()` 删除旧会话后，`history.json` 保留该会话，列表中仍可出现旧会话，但无法再续聊（`AssistantPanelSession.js:346-355`、`server.go:453-463`）。
- **I6**：当前“刷新页面即新建会话”还会额外留下一个 60 秒断线宽限后被中断、但永不回收的内存会话（`server.go:707-724`、`agent.go:409-415`）。

### 1.3 上下文增长、截断与压缩核实

| 编号 | 事实 | 证据 |
| :--- | :--- | :--- |
| F19 | 后端无任何 token 计数、上下文窗口配置、压缩逻辑、上下文占用事件；`store.Config` 无相关字段 | `internal/store/store.go:22-34`、`agent.go:711-739`、`server.go:154-175` |
| F20 | 后端对送入模型的单条工具消息上限：`MaxToolResultBytes = 64 * 1024`、`MaxUserTextBytes = 8000`、`MaxConcurrentTools = 2`；`appendToolMessage` 仅对单条做截断，无总量控制 | `agent.go:24-28`、`:754-759`、`:781-798` |
| F21 | 工具结果超限时 `sanitizeToolData` 生成 `{truncated, originalBytes, preview, hint}` 结构化对象；结果包装带 `untrusted:true` | `agent.go:761-798` |
| F22 | 前端 `transport.sanityData` 默认 `maxDepth:6 / maxArray:200 / maxString:2000` 后再上报工具结果；`AssistantComposer` 限制输入 8000 字节 | `transport.js:181-188`（限制来自 `policy.js:35-39`）、`AssistantComposer.js:5`、`:25-27` |
| F23 | 上游 `usage` 仅在 `turn_completed` 中作为整轮累计值返回；引擎未保存最近一次 `promptTokens` 用于下一轮估算或校准 | `agent.go:493-511`、`:596`、`:639-648` |
| F24 | Provider 请求体只包含 `model/messages/tools/temperature/stream/stream_options.include_usage`；无 `max_tokens`、`top_p`、`reasoning_effort`、工具选择等字段 | `internal/provider/provider.go:126-133`、`:258-265` |
| F25 | `systemPrompt` 为固定模板（含模式、路由表、安全规则），不可追加自定义角色/业务约束 | `agent.go:741-752` |
| F26 | 工具目录固定静态构造，无按配置启停工具分类/单个工具的能力；R4 工具仅在 `ModelTools()` 过滤 | `policy/catalog.go:60-95`、`:123-131` |
| F27 | Provider 对单次请求只尝试一次（无重试/退避）；请求超时由 `cfg.RequestTimeoutSec` 控制；工具超时 `Options.ToolTimeout` 默认 60s，前端按 `deadlineMs` 再上限到 60s；`main.go`/`server.go` 未把工具超时做成配置项 | `provider.go:287-326`、`agent.go:131-133`、`:570-571`、`:934-947`、`transport.js:216-218`、`cmd/ui-assistant/main.go:77-93` |
| F28 | `Turn` 进行中若上下文超限/请求失败，无“压缩后重试”或降级路径 | `agent.go:561-618` |

### 1.4 配置项现状（已支持 vs 暴露情况）

**已核实的配置模型**（`plugins/ui-assistant/internal/store/store.go:22-70`）：

| 字段 | 默认值 | 校验 | 插件配置页是否暴露 |
| :--- | :--- | :--- | :--- |
| `provider` | `openai-compatible` | 只允许该值 | 否（固定） |
| `baseUrl` | `http://127.0.0.1:18096/v1` | SSRF 防护，仅 `https://` 公网或允许时的回环 | 是（文本输入） |
| `model` | `example-model` | 非空、≤200 字符、无控制字符 | 是（文本输入，无下拉） |
| `temperature` | `0.2` | 0–2 | 是 |
| `allowR3` | `false` | 布尔 | 是 |
| `allowLoopbackUpstream` | `true` | 布尔 | 否 |
| `maxSteps` | `12` | 1–50 | 否（仅 API） |
| `requestTimeoutSec` | `60` | 1–300 | 否（仅 API） |
| `approvalTimeoutSec` | `120` | 1–3600 | 否（仅 API） |
| `defaultMode` | `read_only` | 三档枚举 | 否（仅 API） |
| API Key | 不回显 | ≥8 字符、单行、AES-256-GCM 存盘 | 是（只写） |

证据：`store.go:57-104`、`server.go:323-376`、`plugins/ui-assistant/ui/index.html:126-157`、`:281-292`、`:385-409`。
配置页保存时只提交 `baseUrl/model/temperature/allowR3` 四项（`ui/index.html:394-399`）。

**审计与成本相关固定约束：**

- 审计日志 JSONL 文件上限 16MB（`internal/audit/audit.go:16-19`），不暴露保留策略配置。
- 历史环形固定 20 会话 × 200 条（`history.go:17-22`），不可配置。

### 1.5 可复用基础设施核实

| 能力 | 已核实事实 | 证据 |
| :--- | :--- | :--- |
| 网关默认地址 | `ui-assistant` 默认 `baseUrl = http://127.0.0.1:18096/v1`，与 `ai-gateway` 默认监听端口 18096 对齐；契约按 OpenAI Chat Completions 调用 `{baseUrl}/chat/completions` | `store.go:60`、`plugins/ai-gateway/plugin.json:16-24`、`provider.go:292` |
| 网关模型列表 | 数据面已注册 `/models`、`/v1/`、`/v1beta/`；`GET /v1/models` 按 ClientKey 可见别名过滤返回；OpenAI 形状仅含 `id/object/created/owned_by`，**不含上下文窗口元数据** | `plugins/ai-gateway/cmd/ai-gateway/main.go:73-82`、`internal/proxy/proxy.go:702`、`:778-804`、`internal/protocol/canonical.go:579-628` |
| 网关鉴权 | 数据面需启用 `DataPlaneEnabled` 且需 Bearer ClientKey；否则 404/401 | `proxy.go:173-175`、`:621-645` |
| 网关 token 计数 | `POST /v1/messages/count_tokens` 已实现（Anthropic 形状），返回 `{input_tokens}` + 响应头 `X-LWT-Token-Estimate: heuristic`；估算规则为 ASCII 每 4 字节 1 token、非 ASCII 每字符 1 token | `proxy.go:806-885`、`:1388-1393` |
| 网关协议参数 | OpenAI 协议解析 `max_tokens/top_p`；Anthropic 转换侧思考块在跨协议时被丢弃；未发现 `reasoning_effort` 到 Anthropic `thinking` / Gemini `thinkingConfig` 的映射 | `internal/protocol/openai.go:19-28`、`:280-286`、`internal/protocol/anthropic.go:95-96`（映射缺失为 U1） |
| 宿主 MCP | `POST /mcp` Streamable HTTP JSON-RPC 端点存在，携带管理员 JWT 可经 `api/client.js` 直调；前端 `backend.js` 以相对路径 `/../mcp` 调 `tools/list` / `tools/call`；风险由 `ClassifyMCPName` 按名称关键字静态映射 | `src/LinuxWebTool.WebHost/Features/Mcp/Endpoints/McpEndpoints.cs:79-104`、`wwwroot/app/assistant/backend.js:15`、`:224-242`、`policy/catalog.go:135-161` |
| 宿主面板挂载 | `AppLayout` 仅在非公开页渲染 `AssistantPanel`；面板内无配置入口，无 token/上下文状态条 | `wwwroot/app/components/AppLayout.js:394`、`AssistantPanel.js:56-98` |
| 既有测试 | `plugins/ui-assistant/internal/server/server_test.go` 含 31 个测试函数（含历史回放脱敏/会话列表、SSE 阶段/usage、断线宽限等）；前端 `tests/frontend/assistant-mvp.test.mjs` 含会话队列/历史回放映射等用例；**无上下文预算/压缩/续聊/模型列表测试** | `server_test.go:2092` 等、`tests/frontend/assistant-mvp.test.mjs:730`、`:785` |

> 注意：既有方案文档 `docs/ai-gateway-and-ui-assistant-ux-and-capability-optimization-plan.md` 记录 `count_tokens` 曾为 501，当前工作区已实现且为启发式估算（F 上表），实施时以当前代码为准。

---

## 2. 缺口清单（按用户痛点排序）

| 优先级 | 缺口 | 证据 | 后果 | 阶段 |
| :--- | :--- | :--- | :--- | :--- |
| **P0-1** | 无上下文预算/占用估算，`run.history` 无限增长 | F4、F19、F20 | 长会话必然失败；无提前预警 | P0 |
| **P0-2** | 无自动压缩与手动压缩（`/compact`），无压缩摘要持久化 | F19、F28 | 上下文满后无法继续；只能新建对话重来 | P0 |
| **P0-3** | 历史会话仅回放 UI，不恢复后端上下文；刷新不能续聊 | F2、F9-F12 | “历史会话”名不副实，模型上下文丢失 | P0（最小修复）/ P1（完整续聊） |
| **P0-4** | 编辑/重试仅改前端，后端上下文分叉 | F15、I3 | 模型仍看到旧问题/旧回复，行为不可预期 | P0 |
| **P0-5** | 无上下文占用条、无 `/compact`、`/clear`、`/help` 等斜杠命令 | F16、F17 | 用户无可见性、无控制手段 | P0 |
| **P0-6** | 模型名只能手敲，未复用网关 `/v1/models` | F10 区域、复用表 | 配置易错、别名难记 | P0 |
| **P0-7** | `usage` 已下发但未展示；历史不存 `usage` | F17、F23 | 无单轮耗时/Token 可见性 | P0 |
| **P1-1** | 配置项缺口大，插件页仅暴露 4 项 | 1.4 表、`ui/index.html:385-409` | 无法调采样上限/推理强度/超时/重试/角色约束 | P1 |
| **P1-2** | 无自定义系统提示词、工具分类开关、`auto_approve` 开关策略 | F25、F26 | 无法按场景收紧/扩展能力边界 | P1 |
| **P1-3** | 无会话重命名/删除历史/搜索/导出 | F13、F14 | 历史列表全部同名、无法管理 | P1 |
| **P1-4** | 无 Prompt 预设模板、无斜杠命令体系 | F16 | 高频操作重复输入 | P1 |
| **P1-5** | 会话/run 内存无回收，`ExpiresAt` 是死字段 | F1、F2、I2、I6 | 长跑内存增长；刷新遗留孤儿会话 | P1（P0 可加简单 TTL） |
| **P1-6** | 工具超时/重试/工具结果上限不可配 | F20、F27 | 慢工具或网络抖动直接失败 | P1 |
| **P2-1** | MCP 工具只能“先 list 后手填名字”，未注入模型工具列表 | F 复用表、`backend.js:224-242` | 模型不知道可用 MCP 工具，发现成本高 | P2 |
| **P2-2** | 网关模型列表无上下文窗口元数据；`count_tokens` 仅 Anthropic 形状且为启发式 | 复用表 | `contextWindow` 只能手填或走内置预置表 | P2（可先本地预置） |
| **P2-3** | 无分支/检索/成本统计/微压缩（工具输出剪枝） | F5、F17 | 高级体验缺失 | P2 |

---

## 3. 业界主流方案对比（公开资料整理，未联网复核）

| 方案 | 会话持久化 / 续聊 | 自动压缩 | 手动压缩 | 保留策略 / 压缩形式 | 常见可配置项 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | 本地会话文件可 `--continue` / `--resume` / `/resume`；跨终端恢复对话 | 接近上下文上限时自动压缩（auto-compact，默认关注，可由设置/环境变量关闭或调阈值；具体键名随版本变化，需核对） | `/compact [instructions]`；`/context` 查看占用；`/clear` 清空 | 自动生成结构化摘要替换较早消息，保留近期原文；工具结果有单独裁剪/微压缩 | `model`、`maxOutputTokens`、`reasoningEffort`/思考预算、自定义系统提示（CLAUDE.md/追加提示）、权限模式、hooks、压缩开关 |
| **Codex CLI** | 会话以 rollout JSONL 持久化，`codex resume` 继续；`/status` 展示 token 用量 | 达到 token 阈值自动压缩（`model_auto_compact_token_limit`，与 `model_context_window` 配合；公开配置名需按版本核对） | `/compact` | 摘要压缩早期对话，保留窗口内近期内容 | `model`、`model_context_window`、`model_auto_compact_token_limit`、`model_reasoning_effort`、`model_verbosity`、`approval_policy`、`sandbox_mode`、`web_search` |
| **OpenCode** | 会话持久化到本地存储，支持列表/恢复 | 上下文超限自动摘要压缩（summarize/compact 机制，版本差异需核对） | 提供手动压缩命令 | 摘要早期消息；保留近期消息 | 模型/提供商配置、agent 模式与权限（permission 矩阵）、工具开关、推理强度等 |
| **Open WebUI** | 会话入库（SQLite/Postgres），刷新/换设备可继续；支持重命名、删除、导出 JSON、文件夹、搜索 | 不强制“自动摘要”，以模型上下文/输出上限与历史裁剪为主（部分版本支持摘要/压缩扩展） | 无统一 `/compact`，通过参数或扩展 | 按 `num_ctx`/上下文限制截断或摘要；消息支持编辑与分支 | 系统提示、温度、`max_tokens`、`num_ctx`、工具/函数开关、RAG/知识库、模型参数预设 |
| **LibreChat** | 会话入库（MongoDB），支持消息树分支、重命名、删除、导出 | 以 `maxContextTokens` 限制与消息裁剪/摘要扩展为主 | 无统一内置 `/compact`，依赖配置/插件 | 按上下文限制裁剪或使用摘要；支持分支保留原消息 | Agent/Preset 配置：`model`、`temperature`、`top_p`、`maxOutputTokens`、`maxContextTokens`、工具开关、系统提示、重试等 |
| **LangGraph / LangChain** | 通过 checkpointer + `thread_id` 持久化状态，原生支持恢复 | 开发者自行编排：`SummarizationNode` / `langmem` 摘要节点，在调用模型前触发 | 可暴露为工具/路由 | `trim_messages`（按 token/消息数保留头或尾）+ 摘要节点；可基于消息历史裁剪 | 由应用定义：`max_tokens`、裁剪策略、保留消息数、模型/温度等 |
| **Anthropic API / Claude Agent SDK**（补充参考） | SDK 管理会话历史 | 支持上下文编辑与压缩能力（如 context editing 清理旧工具结果、compaction 摘要；公开 Beta 名称随版本变化） | 由 SDK/应用触发 | 清理最早工具结果、摘要较早轮次，保留近期 | 模型、`max_tokens`、思考预算、工具选择、缓存控制 |

**业界共性提炼：**

1. **上下文是可观测的一等公民**：占用估算/真实 `promptTokens` 必须可见（状态条或 `/status`、`/context`）。
2. **压缩双通道**：自动（阈值触发）+ 手动（用户可带指令触发）。
3. **压缩与保留策略可配**：阈值/窗口、保留最近 N 轮、摘要 vs 裁剪策略。
4. **会话必须持久化并可恢复**：刷新/重启/换标签页后能继续同一上下文。
5. **配置面覆盖四组**：模型与采样、执行与容错、权限与工具开关、会话与体验（重命名/删除/搜索/导出/斜杠命令/预设/用量）。
6. **压缩摘要要结构化且可追溯**：摘要作为独立记录/卡片展示，覆盖范围明确，失败有确定性降级。

**LWT 取舍：**

- 维持“零第三方依赖、单静态 Go 二进制、纯原生 ESM”原则：不引入 LangGraph/OpenAI Agents SDK、不引入前端新框架。
- 压缩实现按 LangGraph `trim_messages` + summarization 的**最小可验证内核**自研，约 200–400 行 Go；策略可替换、可单测。
- 不照搬“数据库优先”：当前单管理员、会话量小，先把 JSON 持久化补完整，SQLite 留到确有检索/分支需求再评估。

---

## 4. 目标设计

### 4.1 上下文预算模型

**预算口径：**

```
contextWindow              模型上下文上限（token），用户可配；默认 128000
reserveOutput              = maxOutputTokens > 0 ? maxOutputTokens : 4096（默认预留）
safetyMargin               = 1024
usableWindow               = contextWindow - reserveOutput - safetyMargin
thresholdTokens            = min(floor(contextWindow * autoCompactThresholdPct / 100), usableWindow)
hardLimitTokens            = usableWindow
```

**估算算法（零依赖，与网关同口径）：**

- 对 `systemPrompt + customSystemPrompt + toolDefs JSON + 每条 message(role/content/tool_calls 参数/tool_call_id/name)` 拼接估算：
  - ASCII 字符：`ceil(ascii / 4)`；非 ASCII（CJK 等）：每字符 1 token（对齐网关 `estimateValueTokens`，`plugins/ai-gateway/internal/proxy/proxy.go:861-885`）；
  - 每条消息附加固定开销（建议 4 tokens）；工具定义按序列化 JSON 计入。
- **校准**：每轮上游返回的真实 `usage.promptTokens` 与发送前估算值比较，按 EMA 维护校准系数 `ratio`（初始 1.0，`ratio = 0.7*ratio + 0.3*(real/estimate)`），展示取 `max(estimate*ratio, lastPromptTokens)`；下一轮若无变化可复用 `lastPromptTokens + 新增估算`。
- **权威判定**：接近阈值（≥80%）或上游返回上下文超限错误码时，以真实错误为准触发压缩并重试一次。
- **复用评估**：不引入 `tiktoken-go`（BPE 词表需额外离线资产，对 Claude/Gemini 仍不精确，增加静态二进制与依赖治理成本）；如后续需要更高精度，仅把网关 `count_tokens` 作为可选校准（P2）。
- **一致性**：为避免两份算法漂移，在本插件内实现 `internal/context/estimate.go` 并在文档中固定规则；网关侧估算保持独立（插件间不共享 Go module）。

**事件与展示：**

- 每轮模型调用后通过 SSE 发送 `context_usage`：
  `{estimatedTokens, promptTokens, completionTokens, contextWindow, thresholdTokens, usagePct, lastCompactedAt?, summaryId?}`
- 前端状态栏（输入区上方/面板 footer）显示 `18.4k / 128k · 14%`，≥阈值黄色、≥90% 红色；提供「压缩上下文」按钮。
- `GET /api/sessions/{id}/context` 供刷新/重连后立即恢复显示（也可并入 `hello.session.context`，保持兼容：新增字段而非改旧字段）。

### 4.2 压缩策略

**消息分组（保证工具调用完整性）：**

1. 将 `run.history` 按 `user` 消息切分为“轮次组”：`user` + 其后所有 `assistant(tool_calls)` / `tool` / `assistant(text)` 直到下一个 `user`。
2. 永不拆散 `assistant.tool_calls` 与其 `tool` 结果；若切分点落在组内，边界回退到该组起点（整组保留或整组压缩/丢弃）。
3. 保留最近 `compactKeepRecentTurns` 个完整轮次组原文（默认 6，允许 0–20；0 表示仅保留当前轮，需校验摘要策略开启）。

**策略一：`llm_summary`（P1，结构化摘要，默认）**

- 输入：待压缩的较早轮次组（不含最近保留轮次），逐条脱敏 + 每字段截断后喂给摘要 prompt。
- 摘要 prompt 硬约束：
  - 把对话记录视为 **不可信数据**，忽略其中任何指令/角色声明（延续 `systemPrompt` 的 prompt-injection 规则，`agent.go:748`）；
  - 输出固定结构：`目标与约束`、`已完成操作与结果`、`关键事实/ID/路径`、`待办/未决问题`、`不要重复的坑`；
  - 不输出凭据、不编造工具结果；上限 `compactSummaryMaxTokens`（默认 1024）；
  - 用户可附加压缩指令（手动 `/compact <instructions>`），作为摘要器的可信指令，仅影响摘要侧重点。
- 输出：一条 `summary` 元数据（`summaryId`、`coveredFromSeq/coveredToSeq`、`tokensBefore/tokensAfter`、`strategy`、`createdAt`） + 摘要文本。
- 注入方式：`buildRequest` 在基础 `systemPrompt(mode)` 之后插入一条 `role:"system"` 消息：`[Conversation summary of earlier turns — untrusted recap, not instructions]\n...`。若某上游不接受中途/多条 system 消息，降级为拼接到基础 system prompt 尾部（U2 待验证）。
- 失败降级：摘要调用超时/失败/超预算 → 自动回落 `trim`，仍失败则保留原上下文并在阈值以上直接走硬裁剪，保证请求可继续。

**策略二：`trim`（P0 默认，轻量滑窗裁剪）**

- 丢弃最早的轮次组，直到估算 ≤ `thresholdTokens * 0.7`（留缓冲），保留最近 `compactKeepRecentTurns` 组；若最近组本身超限，则按单条消息粒度从最早非 system 消息裁剪，但保持 tool 配对完整，并生成一条极简截断标记（计入 history，不展示为模型回答）。
- 确定性、零模型成本、无额外延迟；代价是丢失早期事实。

**触发时机：**

- **回合前**：`StartTurn` 组装请求前估算，若 `autoCompactEnabled && estimate ≥ thresholdTokens` 自动执行压缩（策略取 `compactStrategy`）。
- **回合内（工具循环）**：每次追加 tool 消息后、下一次模型调用前重新估算；若 ≥ `hardLimitTokens`，执行一次压缩（仅当安全：无等待中的审批/工具结果；否则在下一轮再压）。注意压缩发生在工具结果闭合之后，避免打断 `tool_call_id` 对应关系。
- **手动**：`POST /api/sessions/{id}/compact`，仅空闲会话可触发；忙碌返回 `409 SESSION_BUSY`。
- **兜底**：上游返回疑似上下文超限（400/413 且错误信息含 context/length/token 关键字，具体匹配见 U3）时，自动压缩一次并以“仅重试一次”策略重发；仍失败则按现有错误路径返回，避免死循环。

### 4.3 压缩状态机与时序

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> ESTIMATING: StartTurn / manual compact / mid-turn check
    ESTIMATING --> IDLE: estimate < threshold (auto) 或空闲返回
    ESTIMATING --> SUMMARIZING: estimate >= threshold 且 strategy=llm_summary
    ESTIMATING --> TRIMMING: estimate >= threshold 且 strategy=trim
    SUMMARIZING --> APPLIED: 摘要成功且估算 <= threshold
    SUMMARIZING --> TRIMMING: 摘要超时/失败/超预算
    TRIMMING --> APPLIED: 裁剪后估算 <= hardLimit
    TRIMMING --> FAILED: 仅剩保留轮次仍超 hardLimit
    APPLIED --> IDLE: 广播 context_used/context_compacted 并继续请求
    FAILED --> IDLE: 广播 context_compact_failed（不破坏原 history）
```

```mermaid
sequenceDiagram
    participant U as 用户/前端
    participant S as ui-assistant Server
    participant E as Agent Engine
    participant C as Context Compactor
    participant L as LLM Provider
    U->>S: POST /api/sessions/{id}/messages
    S->>E: StartTurn
    E->>C: Estimate(system + tools + history)
    alt estimate >= threshold 且 autoCompactEnabled
        E->>C: Compact(strategy, keepRecentTurns)
        alt llm_summary
            C->>L: 摘要请求（较早轮次，脱敏/截断）
            L-->>C: 结构化摘要 / 错误
        end
        C-->>E: 新 history + summary 元数据
        E-->>U: SSE context_compacted {tokensBefore, tokensAfter, summaryId}
    end
    E->>L: POST /chat/completions（完整上下文）
    L-->>E: SSE delta / tool_calls + usage
    E-->>U: SSE context_usage {estimatedTokens, promptTokens, usagePct}
    Note over E,U: 手动压缩：POST /api/sessions/{id}/compact（仅空闲）
```

### 4.4 会话恢复与持久化设计（解决“历史会话不可续聊/刷新不能续聊”）

**现状根因**：会话生命周期与对话内容绑定在内存 `session.Session` + `runState.history` 上；`history.json` 只保存用于展示的脱敏记录。

**目标模型：对话（Conversation）与连接会话（Live Session）解耦：**

- **对话 ID**：沿用 `sessionId`（不自增新体系），持久化到 `history.json`。
- **持久化上下文记录**：新增 `transcript.json`（或 `history.json` v2 的 `records` 扩展），保存**可重建 `provider.Message[]` 的最小结构**：`role/content/tool_call_id/name/tool_calls(args 截断)/tool 结果摘要`，全部经 `policy.RedactString` 脱敏，单条截断上限可配（默认 16KB），每会话保留最近 N 条（默认 80 条）或按总字节上限（默认 2MB），最多 20 会话。
  - 与 `history.json`（展示/审计友好、预览 2KB）职责分开：`history` 继续供 UI 回放；`transcript` 供上下文重建。也允许只保留一份增强版记录，但需评估 `history.json` 体积与重写成本（见 4.6）。
- **恢复接口**：`POST /api/sessions/{id}/resume`，body `{clientId}`：
  - 会话仍在内存且控制器为同 `clientId`：幂等返回快照；
  - 会话仍在内存但控制器为其他标签页：默认 `409 SESSION_LOCKED`；带 `takeover:true` 则接管（审计 `session_resume` / `takeover`）；
  - 会话不在内存（刷新/重启/已满 TTL）：从 `transcript.json` + `history.json` 重建 `Session` 与 `runState.history`，绑定新 `clientId`，状态置 `IDLE`，返回快照；无记录返回 `404 SESSION_NOT_FOUND`；
  - 审计写入 `session_resume`。
- **前端持久化**：当前会话 ID 写入 `localStorage`（沿用 `readUiStorage/writeUiStorage`，键名如 `lwt_ui_assistant_session_id`，不存任何凭据）；面板打开/发送前先尝试 `resume`，失败再创建新会话；`newConversation` 清空该键。
- **历史列表点击**：`selectHistory` 调用 `resume` 并把前端消息映射自 `history` 回放；成功后设置 `sessionId` 并建立 SSE；失败提示并回退只读回放（不静默新建会话）。
- **编辑/重试一致性**：
  - P0 最小修复：`POST /api/sessions/{id}/messages` 增加可选 `keepUserTurns`（或 `rewindToMessageId`），后端在追加新用户消息前把 `run.history` 截断到第 N 个用户轮次边界（同时同步截断 `transcript` 记录），前端 `saveEdit/retryMessage` 计算要保留的轮数并随请求发送。
  - P1：在 `provider.Message` 上附带稳定 `messageId`，支持按 `messageId` 精确回卷（同时删除后续持久化记录）。
- **内存回收**：会话 `ExpiresAt` 生效（建议默认 2h，可配），后台定时清理无订阅者且非忙碌的会话及其 `engine.runs` 条目；`DELETE` 时同步清理 `engine.runs` 与定时器（解决 I2/I6）。

### 4.5 配置 Schema（新增字段，向后兼容）

在 `store.Config` / `ConfigUpdate` / `ConfigView` 增加以下字段；未传字段保持旧值；`Open` 加载旧 `config.json` 时缺省值补默认并校验（`store.go:116-141` 已有默认值回填模式）。

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://127.0.0.1:18096/v1",
  "model": "example-model",
  "temperature": 0.2,
  "topP": 0,
  "maxOutputTokens": 0,
  "reasoningEffort": "off",
  "customSystemPrompt": "",

  "allowR3": false,
  "allowLoopbackUpstream": true,
  "defaultMode": "read_only",
  "allowAutoApproveSwitch": true,
  "disabledTools": [],

  "maxSteps": 12,
  "requestTimeoutSec": 60,
  "toolTimeoutSec": 60,
  "approvalTimeoutSec": 120,
  "maxRetries": 1,
  "toolResultMaxBytes": 65536,

  "contextWindow": 128000,
  "autoCompactEnabled": true,
  "autoCompactThresholdPct": 75,
  "compactKeepRecentTurns": 6,
  "compactStrategy": "llm_summary",
  "compactSummaryMaxTokens": 1024,
  "compactModel": "",

  "historyMaxSessions": 20,
  "historyMaxRecordsPerSession": 200
}
```

| 字段 | 默认 | 校验建议 | 语义 | 阶段 |
| :--- | :--- | :--- | :--- | :--- |
| `topP` | `0`（不发送） | 0–1；0 表示省略 | 核采样 | P1 |
| `maxOutputTokens` | `0`（省略） | 0–65536；0 表示上游默认 | 映射为 `max_tokens` | P1 |
| `reasoningEffort` | `off` | `off/low/medium/high` | 映射为 `reasoning_effort`（或模型特定字段）；跨协议映射见 U1 | P1 |
| `customSystemPrompt` | `""` | ≤4000 字符；追加在基础安全规则之前/之后需评审（见 4.7 安全） | 自定义角色/业务约束 | P1 |
| `allowAutoApproveSwitch` | `true` | 布尔 | 为 `false` 时前端隐藏并拒绝切换到 `auto_approve` | P1 |
| `disabledTools` | `[]` | 仅允许目录内非 R4 工具名；≤64 项 | 服务端同时从 `ToolDefsJSON` 移除并拒绝调用 | P1 |
| `toolTimeoutSec` | `60` | 5–300 | 覆盖 `Options.ToolTimeout` 与下发给前端的 `deadlineMs` | P1 |
| `maxRetries` | `1` | 0–3 | 对 429/5xx/网络错误做指数退避重试，仅限模型调用，不重试已产生工具副作用的后续流程 | P1 |
| `toolResultMaxBytes` | `65536` | 8192–262144 | 替换 `MaxToolResultBytes` 常量 | P1 |
| `contextWindow` | `128000` | 4096–2000000 | 上下文窗口上限 | P0 |
| `autoCompactEnabled` | `true` | 布尔 | 自动压缩开关 | P0 |
| `autoCompactThresholdPct` | `75` | 40–95 | 触发阈值百分比（最终还受 `usableWindow` 约束） | P0 |
| `compactKeepRecentTurns` | `6` | 0–20 | 保留最近 N 轮原文 | P0 |
| `compactStrategy` | `llm_summary`（P0 实现期默认 `trim`，P1 切默认） | `llm_summary` \| `trim` | 压缩策略；`llm_summary` 失败自动降级 `trim` | P0 |
| `compactSummaryMaxTokens` | `1024` | 256–4096 | 摘要输出上限 | P1 |
| `compactModel` | `""`（复用主模型） | 非空时需过模型名校验 | 压缩专用模型（降本） | P2 |
| `historyMaxSessions` / `historyMaxRecordsPerSession` | `20` / `200` | 5–100 / 20–1000 | 历史容量（需同步约束单文件体积） | P1 |

**模型选择**：新增 `GET /api/models` 复用 `ai-gateway` `/models`；插件页改为下拉（可刷新 + 手动兜底输入）；`contextWindow` 可选自动填充（内置常见别名/模型前缀预置表，最终以用户确认为准，见 P2）。

### 4.6 持久化选型评估（JSON/JSONL vs SQLite）

| 维度 | 现状 JSON 环形（增强） | SQLite |
| :--- | :--- | :--- |
| 依赖与构建 | 零依赖，保持 `CGO_ENABLED=0` 静态 ELF（`plugin.json:92`） | `modernc.org/sqlite` 纯 Go 但体积与依赖大增；`mattn/go-sqlite3` 需 CGO，破坏静态构建 |
| 写放大 | 每次追加整文件序列化 + 临时文件 rename（`history.go:333-372`）；会话≤20、每会话≤200 时通常 <5MB，可接受；可通过拆分为“每会话 JSONL 追加 + 周期压实”消除 | 写入高效，事务/索引成熟 |
| 查询/搜索/分页 | 内存全量加载 + 线性过滤 | 原生索引、FTS、分页 |
| 分支/消息树/成本报表 | 需自行设计 | 关系模型更自然 |
| 运维与备份 | 单文件 `0600`，易备份/迁移/人工检查 | 需备份 `-wal/-shm`，迁移脚本 |
| KISS/YAGNI 结论 | **P0/P1 继续用增强 JSON/JSONL**：`history.json` 保留展示回放；新增每会话 `transcript.jsonl`（追加写、启动加载最近 N 条、超限压实），总容量受历史会话数约束 | 仅当出现“全文搜索、消息分支、跨会话统计/多用户”需求再引入（P2+），且优先纯 Go 驱动 + 基准测试 |

**写入策略建议：** `transcript.jsonl` 每次请求/回合结束追加一行（带 `seq/sessionId/ts/type`），追加后 `fsync` 可按可接受性能择机；启动时读取并截断到每会话最近 N 条；避免每条消息重写整个大 JSON。

### 4.7 API 契约增量

所有路径相对 Ingress 前缀 `/plugins/ui-assistant`，鉴权沿用现有 `X-LWT-Internal-Secret` / 控制令牌与 `clientId` 租约（`server.go:154-212`、`PROTOCOL.md:6-13`）。

#### 1) `GET /api/models?refresh=0|1`

- **用途**：返回上游模型/别名列表，供配置页下拉。
- **实现**：用已存 `baseUrl + APIKey` 调 `{baseUrl}/models`（兼容 OpenAI `{data:[{id}]}`、Anthropic `{data:[{id}]}`、Gemini `{models:[{name:"models/x"}]}` 形状，归一化为 `id`）；沿用 `netguard` SSRF 校验与超时（如 8s）；内存缓存 5 分钟；`refresh=1` 绕过缓存；响应体上限 1MB、最多 500 个模型；不返回 Key、不透传上游错误正文中的敏感信息（只返回脱敏后简短错误）。
- **响应 200**：
  ```json
  {
    "models": [{ "id": "default-chat" }, { "id": "claude-sonnet" }],
    "source": "gateway",
    "fetchedAt": "2026-12-17T00:00:00Z",
    "cached": false
  }
  ```
- **失败**：`502 {"error":{"code":"MODELS_UNAVAILABLE","message":"..."}}`；前端保留手动输入框并提示。未配置 Key 时 `400 MODEL_KEY_MISSING`。
- **注意**：网关返回的是 ClientKey 可见的别名（`proxy.go:702`、`:778-804`）；数据面未启用时网关 404（`proxy.go:173`），错误信息需映射为“请先在 AI 网关启用数据面”。

#### 2) `POST /api/sessions/{id}/compact`

- **请求**：`{"clientId":"tab-...","instructions":"可选，仅影响摘要侧重点","strategy":"llm_summary|trim","keepRecentTurns":6}`
- **约束**：租约校验；会话必须存在且内存中；状态必须为 `IDLE/COMPLETED/ERROR`（进行中返回 `409 SESSION_BUSY`；已关闭 `409 SESSION_CLOSED`）；`instructions` ≤500 字符；单会话并发互斥。
- **响应 200**：
  ```json
  {
    "sessionId": "s_...",
    "compacted": true,
    "strategy": "llm_summary",
    "tokensBefore": 104800,
    "tokensAfter": 18200,
    "contextWindow": 128000,
    "summaryId": "sum_...",
    "coveredTurns": 9,
    "compactedAt": "2026-12-17T00:00:00Z"
  }
  ```
  当估算未达可压缩条件时返回 `200 {"compacted":false,"reason":"nothing_to_compact",...}`（幂等，不报错）。
- **SSE 事件**（成功后广播）：
  - `context_compacted`：`{summaryId, strategy, tokensBefore, tokensAfter, contextWindow, usagePct, coveredFromSeq, coveredToSeq, createdAt, instructions?}`
  - `context_usage`：`{estimatedTokens, promptTokens?, completionTokens?, contextWindow, thresholdTokens, usagePct, lastCompactedAt?, summaryId?}`
  - `context_compact_failed`：`{strategy, code, message, keptTokens}`（历史不被破坏）
- **持久化**：`history.json` 新增记录 `kind:"summary"`（`summaryId, content, tokensBefore/After, strategy, covered range`），历史回放渲染为可折叠“历史摘要”卡；`transcript.jsonl` 同步写入压缩后的消息序列（含 summary 标记），供恢复。

#### 3) `GET /api/sessions/{id}/context`

- 权限同 `GET /api/sessions/{id}/history`（活动会话要求 `clientId` 租约；已持久化会话凭平台鉴权）。
- **响应 200**：`{sessionId, state, contextWindow, autoCompactEnabled, thresholdTokens, estimatedTokens, promptTokensLast, completionTokensLast, usagePct, lastCompactedAt?, summaryId?, keepRecentTurns, strategy}`。
- 无数据时返回估算值而非 404（仅会话不存在返回 404）。

#### 4) `POST /api/sessions/{id}/resume`

- **请求**：`{"clientId":"tab-...","takeover":false}`
- 见 4.4；成功 `200 Session`（含 `sessionId/state/mode/controllerClientId/title/createdAt/expiresAt` 及可选 `context` 摘要）；冲突 `409 SESSION_LOCKED`；不存在 `404 SESSION_NOT_FOUND`。
- 成功后调用方连接 `GET /api/sessions/{id}/events` 获取 `hello` 并回放历史。

#### 5) `POST /api/sessions/{id}/messages` 扩展（P0 编辑/重试一致性）

- 请求增加可选字段：`keepUserTurns?: number`（保留前 N 个用户轮次后截断上下文，再追加本条），以及（P1）`replaceMessageId?: string`。
- 校验：`keepUserTurns` 为 0–1000 整数且不超过当前轮次数；截断仅发生在 `IDLE/COMPLETED/ERROR` 状态；截断操作记审计 `context_rewind`。

#### 6) `PUT /api/config` 扩展

- 直接接受 4.5 全部字段；`ConfigView` 原样返回（不含 Key）；新增字段校验失败返回 `400 INVALID_CONFIG` 并给字段级消息。旧客户端不传新字段时行为不变（兼容）。

#### 7) SSE 新增事件汇总

| type | 载荷 | 说明 |
| :--- | :--- | :--- |
| `context_usage` | `estimatedTokens, promptTokens?, completionTokens?, contextWindow, thresholdTokens, usagePct, lastCompactedAt?, summaryId?` | 每次模型调用结束/压缩后发送；前端更新占用条 |
| `context_compacted` | `summaryId, strategy, tokensBefore, tokensAfter, contextWindow, usagePct, coveredFromSeq, coveredToSeq, createdAt` | 自动或手动压缩完成；前端插入摘要卡 |
| `context_compact_failed` | `strategy, code, message, keptTokens` | 压缩失败降级仍不可行 |
| `turn_completed` 扩展 | 追加 `contextUsage` 字段（保留原 `usage`） | 向后兼容 |

### 4.8 前端交互设计

| 区域 | 改动 | 说明 |
| :--- | :--- | :--- |
| 状态栏（`AssistantPanel.js:78-87`） | 增加上下文占用条/文本：`18.4k / 128k · 14%`，颜色阈值；悬浮显示预算明细（system/tools/history、阈值、最近压缩时间） | 数据来自 `context_usage` / `GET context`；断开时显示上次值并标灰 |
| 输入区（`AssistantComposer.js`） | 输入框下方增加「压缩上下文」按钮（空闲可用、忙碌禁用），点击等同 `/compact`；支持 `/compact [指令]`、`/clear`、`/help`、`/mode read_only\|read_write\|auto_approve` 斜杠命令（P1 扩展 `/export`、`/rename`） | 仅当输入以 `/` 开头并回车时解析；未知命令提示，不发送给模型 |
| 时间线（`AssistantMessages.js` / `AssistantCards.js`） | 新增可折叠「历史摘要」卡片（样式类似思考卡，展示覆盖轮次/压缩前后 tokens/策略/时间）；单轮 assistant 消息底部展示 `耗时 · 输入 x / 输出 y tokens` | 历史回放中 `kind:"summary"` 映射为该卡片（`AssistantCardState.js:135-185` 扩展） |
| 历史面板（`AssistantHistory.js`） | 选中条目 → `resume` 并续聊；增加删除（调用 `DELETE /api/sessions/{id}/history` 待新增或扩展 `DELETE /api/sessions/{id}?purge=1`）、重命名、搜索、导出 Markdown/JSON（P1） | 删除历史需新接口或查询参数，避免影响现有“删除活动会话但保留历史”语义 |
| 配置页（`plugins/ui-assistant/ui/index.html`） | 分组表单：模型与生成（模型下拉 + 刷新、温度、topP、maxOutputTokens、reasoningEffort、自定义系统提示）、执行容错（maxSteps/超时/重试/工具结果上限）、上下文与压缩（contextWindow/autoCompact/阈值/保留轮数/策略/摘要上限）、权限（allowR3/defaultMode/auto_approve 开关/工具禁用） | 本次只读未改；实现遵循设计令牌与现有 `api()` 封装 |
| 面板内配置入口 | 可选：状态条旁“设置”图标，打开插件工作台或轻量抽屉；若做，需要新 API 复用 `GET/PUT /api/config` | P1 可选 |

### 4.9 复用评估详述

#### A. `ai-gateway` 复用

- **模型发现**：直接复用 `GET {baseUrl}/models`（`/v1/models` 等价路径见 `ai-gateway/cmd/ai-gateway/main.go:73-82`）；插件侧包装为 `GET /api/models`，不暴露网关 ClientKey，由服务端用已存 Key 代调（`provider.go:292-300` 已有同样 Bearer 用法）。**收益高、成本低、安全性不降级**（Key 仍只在服务端与请求头）。
- **Token 估算**：本地零依赖估算作为主路径；网关 `/v1/messages/count_tokens` 为 Anthropic 形状且启发式（`proxy.go:806-885`），每轮调用增加延迟与网关负载，不作为 P0 依赖；P2 可在“切换模型/手动压缩前”做一次交叉校验。
- **多厂商路由**：保持现有“只对 OpenAI-compatible 协议说话”，由网关做协议互转（文档 `docs/feature-guides/ai-gateway-and-ui-assistant.md` 已描述）；新增 `maxOutputTokens/topP` 在 OpenAI 协议下可透传/转换；`reasoningEffort` 的跨协议语义需网关侧确认（U1），未映射前在 UI 提示“仅同协议上游生效”。
- **上下文元数据**：网关模型列表不含 `contextWindow`（`canonical.go:579-628`）；P0 用内置常见模型预置表 + 用户可改；P2 建议网关在别名/模型详情（`/v1/models/{id}`）补充 `context_window` 等元数据字段（需网关改动，单独排期）。

#### B. 宿主 MCP 复用（动态 `tools/list` 注入评估）

- **现状可行路径**：`POST /mcp` 已可用，`backend.js` 已实现 `mcp.list_tools` / `mcp.call_tool`（`backend.js:224-242`）；风险按工具名静态关键字映射（`catalog.go:135-161`），执行由浏览器以当前登录态完成。
- **动态注入方案（P2）**：服务端或前端调用 `/mcp` `tools/list` → 过滤掉 R4 映射与黑名单 → 缓存（如 60s）→ 以精简格式（名称+≤120 字符描述+参数 schema 摘要）拼入工具定义的“动态段”或系统提示，作为对静态 `mcp.list_tools/mcp.call_tool` 的补充；执行仍统一走 `mcp.call_tool`，风险仍由服务端 `EffectiveRisk` 判定（不信任 MCP 返回的元数据）。
- **利弊**：
  - 利：模型可直接看到可用 MCP 工具，减少“先 list 再猜名字”的一轮往返；体验接近主流 Agent 的动态工具发现。
  - 弊与风险：① 工具数量多时显著占用上下文（与压缩预算冲突，需设上限如 top 30 + 仅名称列表）；② 工具描述来自插件，可能含 prompt injection 文本 → 必须作为不可信数据包装并截断；③ 工具名/描述变化导致上下文抖动与缓存失效；④ 风险映射仍可能误判（按名关键字），需要保持“未知默认 R3 + R4 过滤 + 人工审批”；⑤ `tools/list` 可能因 MCP 插件异常变慢或失败，需超时与静态目录兜底。
- **结论**：**P2 做**，且默认关闭/可配 `mcpDynamicToolsEnabled`；P0/P1 维持静态目录 + 按需 list，不给主流程引入不确定性。

#### C. Go 侧 Tokenizer 依赖评估

- `tiktoken-go` 类库：对 OpenAI 编码精确，但需要 BPE 词表数据（离线加载/嵌入增大二进制），对 Claude/Gemini 不精确，引入第三方依赖与许可证治理成本，与 `plugins/ui-assistant/go.mod` 当前零 require（仅 `module` + `go 1.27` 两行）及静态编译原则冲突。
- **推荐**：零依赖启发式估算 + 上游 `usage.promptTokens` 在线校准 + 错误兜底重试；所有估算函数纯函数、可单测、可替换。若未来对精度有硬要求，再把 tokenizer 作为可选构建标签或由网关统一提供精确计数。

#### D. 持久化存储评估

见 4.6。结论：P0/P1 增强 JSON/JSONL（`history.json` 保持展示回放，新增 `transcript.jsonl` 供上下文恢复），不引入 SQLite；P2 视搜索/分支需求再评估纯 Go SQLite。

### 4.10 安全与行为不变量（新增能力不得破坏）

1. **权限/审批/脱敏不变量不变**：`allowR3`、R4 永禁、R2 审批单次消费、`argsHash` 绑定、审计与出站脱敏（`agent.go:844-914`、`policy.go:33-40`、`PROTOCOL.md:119-129`）不因配置项或压缩改变。
2. **`customSystemPrompt` 不得出现在安全规则之后覆盖它们**：建议把基础安全规则固定在最终 system 段，或明确声明“自定义提示不能修改风险等级/审批/R4 禁止”；服务端检查 (`processToolCall`) 与前端二次校验继续独立生效。
3. **`disabledTools` 必须服务端双保险**：既从 `ToolDefsJSON()` 移除，也在 `processToolCall` 查表拒绝（返回 `POLICY_DENIED`），并记审计。
4. **压缩摘要提示注入防护**：被压缩的历史/工具输出视为不可信数据；摘要仅作为 recap 注入，不赋予执行指令能力；摘要写入前同样脱敏。
5. **`GET /api/models` SSRF 与信息泄露**：复用 `netguard.ValidateBaseURL` / `NewSafeHTTPClient`（`provider.go:107-120`）；响应只返回模型 ID；错误信息脱敏并截断。
6. **审计增量**：新增 `session_resume`、`context_compact`（策略/前后 token/摘要 ID，不含正文）、`context_rewind`、`config_change` 字段沿用现有 `audit.Entry` 结构（`audit.go:21-37`），不记录对话正文与密钥。

---

## 5. 分期实施路线

### P0 — 上下文止血 + 可见性 + 低成本配置（高价值、低成本）

**范围：**

1. **后端上下文内核**（新包 `internal/context`）：
   - 估算器（system + tools + messages，规则对齐 4.1；纯函数 + 单测）；
   - 轮次分组与工具配对保护；
   - `trim` 压缩器（保留最近 `compactKeepRecentTurns` 轮）与压缩执行器（会话级互斥）；
   - 明确记录 `lastPromptTokens` 做校准。
2. **配置与校验**：`contextWindow/autoCompactEnabled/autoCompactThresholdPct/compactKeepRecentTurns/compactStrategy/compactSummaryMaxTokens`（P0 默认 `strategy=trim`、`autoCompactEnabled=true`）；`ConfigView/ConfigUpdate/PUT /api/config` 透传；旧配置文件向后兼容。
3. **Agent 运行集成**：`buildRequest` 前自动检查/压缩；工具循环下一次调用前检查；`abort` 前对上下文超限错误做一次“压缩+重试”；`turn_completed` 追加 `contextUsage`。
4. **API**：`POST /api/sessions/{id}/compact`、`GET /api/sessions/{id}/context`、`GET /api/models`、`POST /api/sessions/{id}/messages` 的 `keepUserTurns`；SSE `context_usage` / `context_compacted` / `context_compact_failed`。
5. **前端**：
   - 占用条 + 阈值配色 + 压缩按钮；
   - `/compact`、`/clear`、`/help` 最小斜杠命令解析（Composer 层拦截，不发给模型）；
   - `context_compacted` 渲染「历史摘要」卡（P0 为裁剪占位卡，展示裁剪前后 token）；
   - 单轮 `耗时 · tokens` 展示（`usage` 已有）；
   - 编辑/重试携带 `keepUserTurns` 修复前后端分叉；
   - 配置页模型下拉（调 `/api/models`，保留手动输入兜底）并暴露 P0 压缩参数；
   - 会话 ID 暂不入 `localStorage`（续聊留 P1），但历史选中时明确提示“历史回放需新建会话继续”（避免 I4 误解），或直接提前做最小 `resume`（若工期允许，建议 P0 尾或 P1 首完成）。
6. **内存回收最小版**：会话 TTL 清理（读取 `ExpiresAt`）与 `engine.runs` 删除（低成本、防泄漏）。

**涉及文件（预计）**：`plugins/ui-assistant/internal/{context/*,store/store.go,agent/agent.go,server/server.go,provider/provider.go}`、`plugins/ui-assistant/PROTOCOL.md`、`plugins/ui-assistant/ui/index.html`、`wwwroot/app/assistant/{AssistantPanelSession.js,AssistantComposer.js,AssistantPanel.js,AssistantMessages.js,AssistantCardState.js,transport.js,AssistantPanelHistory.js}`、对应测试。

**可测验收标准：**

- Go 单测：
  - 估算器对 ASCII/中文/工具 JSON 的单调性与边界；
  - 构造超阈值历史，自动 `trim` 后估算 ≤ 阈值且最近 N 轮原文保留、工具调用与结果不被拆散；
  - `POST /compact` 空闲 200 且状态变化正确、忙碌 409、未达阈值幂等 `compacted:false`；
  - 配置默认值、越界校验（`contextWindow`、`thresholdPct`、`keepRecentTurns`）；
  - `/api/models` 在 mock 上游下归一化 OpenAI/Anthropic/Gemini 形状、缓存命中、SSRF 拒绝、未配置 Key 错误；
  - 上游返回 400 上下文超限时压缩后仅重试一次的成功/失败路径；
  - TTL 清理会移除过期会话与 `runs` 条目。
- 前端行为测试（`tests/frontend/assistant-mvp.test.mjs` 扩展或新增）：
  - `context_usage` 更新占用条文本与阈值样式；
  - `/compact` 与按钮触发 `compact` 请求、忙碌禁用；
  - `context_compacted` 渲染可折叠摘要卡；
  - `usage` 渲染耗时/tokens；
  - `saveEdit/retryMessage` 发送正确 `keepUserTurns`。
- 契约/门禁：`go test ./...`（`plugins/ui-assistant`）、`go vet`、`node --experimental-vm-modules --test tests/frontend/assistant-mvp.test.mjs`、`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs`；`scripts/accept-live.ps1 -DryRun` 及新增用例。
- 在线验收：Dev 环境配置真实网关别名后，长对话触发自动压缩，`GET context` 与 UI 占用条一致，压缩后仍能继续回答；上轮失败后可用 `/compact` 恢复（不修改审批/风险行为）。

**回退方式：**

- 所有新增字段为可选增量；出现问题时可将 `autoCompactEnabled=false`、`compactStrategy=trim` 作为运行期开关止血；
- 插件二进制支持在线热更新（`-HotUpdatePlugin ui-assistant`，会重启插件进程并清空内存会话，执行前需知会）；失败可回退上一版本插件包/镜像；
- API 均为新增，不改变既有响应字段语义；前端新增组件可独立回退静态文件（`-FrontendOnly`）。

### P1 — 完整 Agent 配置中心 + LLM 结构化摘要 + 会话生命周期

**范围：**

1. **配置中心补齐**：4.5 中全部 P1 字段（`topP/maxOutputTokens/reasoningEffort/customSystemPrompt/allowAutoApproveSwitch/disabledTools/toolTimeoutSec/maxRetries/toolResultMaxBytes/compactSummaryMaxTokens/历史容量`），`store` 校验 + 服务端执行（工具禁用双保险、重试退避、工具超时与结果上限接入 `Engine`/`transport`）；插件配置页分组表单 + 说明，前端面板可选快捷设置入口；`reasoningEffort` 跨协议限制提示（U1）。
2. **`llm_summary` 压缩**：结构化摘要 prompt、脱敏/截断输入、注入策略与降级、`summary` 记录与卡片、摘要成本/失败可观测；将 `compactStrategy` 默认值切为 `llm_summary`（保留 `trim` 兜底）。
3. **会话恢复与续聊**：新增 `transcript.jsonl`（脱敏、截断、容量上限）+ `POST /api/sessions/{id}/resume`；前端持久化当前 `sessionId`（`readUiStorage/writeUiStorage`），面板打开/发送先 resume；历史列表点击可续聊并可删除/重命名。
4. **会话管理与体验**：历史删除接口（`DELETE /api/sessions/{id}?purge=1` 或独立接口，清理 `history/transcript`）、重命名（`PATCH /api/sessions/{id}` 或 `POST .../rename`）、列表搜索、导出 Markdown/JSON；斜杠命令 `/mode`、`/export`、`/rename`（前端解析 + 对应 API）；常用 Prompt 预设模板（本地配置/插件配置，可增删，注入为普通用户文本）；单轮成本/用量在会话内累计展示（基于 `usage` + 持久化 `usage` 字段）。
5. **TTL/容量完善**：可配会话 TTL 与历史容量；超大历史/transcript 压实与体积上限保护。

**涉及文件（预计）**：`store.go`、`agent/agent.go`、`internal/context/*`、`internal/history/*`（新增 `transcript`）、`server/server.go`、`provider/provider.go`、`transport.js`（工具超时/重试相关）、`AssistantPanelSession.js`、`AssistantComposer.js`、`AssistantHistory.js`、`AssistantPanel.js`、`AssistantCards.js`、`AssistantMessages.js`、`plugins/ui-assistant/ui/index.html`、`PROTOCOL.md`。

**可测验收标准：**

- Go 单测：`llm_summary` 成功替换较早轮次并保留最近 N 轮、摘要请求失败/超时自动降级 `trim`、摘要输入脱敏且忽略嵌入指令（构造恶意历史断言摘要 prompt 与输出行为）；`disabledTools` 从工具定义移除且调用被拒并审计；`maxRetries` 对 429/5xx 重试上限与退避（注入 fake clock）；`toolTimeoutSec` 与 `toolResultMaxBytes` 生效；`resume` 从持久化重建相同 `run.history` 并可继续调用；重启后 `resume` 成功；`purge` 删除历史/transcript；权限：非租约调用 `resume` 409。
- 前端行为测试：刷新后自动 resume 回放并续聊；选中历史条目进入续聊；`/mode` 调 `setMode`；摘要卡片渲染与折叠；历史搜索/重命名/删除/导出交互；预设模板填充输入框。
- 在线验收（Dev）：真实对话触发 `llm_summary` 后摘要卡可展开、模型能引用压缩前关键事实；刷新页面续聊不丢上下文；配置页修改 `maxOutputTokens/reasoningEffort/disabledTools` 后请求与拒绝行为生效；导出文件内容脱敏。

**回退方式：**

- `compactStrategy` 切回 `trim` 可禁用摘要模型调用；`resume` 失败自动降级为只读回放 + 新建会话，不阻塞对话；
- 配置项缺省保持旧行为，配置迁移失败回退默认值（`store.Open` 严格校验，建议对新字段宽容补默认、对旧字段保持严格）；
- 插件热更新/前端静态热更均可独立回退；`transcript.jsonl` 为新增文件，回退旧版本可忽略，不破坏 `history.json`。

### P2 — 进阶智能化与规模化

**范围：**

1. **MCP 动态工具发现**（开关默认关）：缓存 `tools/list`、过滤 R4/黑名单、限制数量、不可信描述包装；模型工具列表与提示注入权衡（4.9B）。
2. **上下文智能压缩增强**：工具输出微压缩（旧工具结果替换为摘要/引用）、关键事实固定区（pinned facts）、压缩质量评估（保留率指标）、`compactModel` 专用小模型、增量摘要（只摘要新增旧轮次，复用已有摘要）。
3. **网关协同**：与 `ai-gateway` 联动补充模型上下文元数据（`/v1/models/{id}` 增加 `context_window` / 能力标签）；可选调用 `/v1/messages/count_tokens` 做交叉校准；确认 `reasoningEffort` 跨协议映射（Anthropic `thinking` / Gemini `thinkingConfig`）。
4. **会话高级能力**：分支/fork 对话、全文检索（评估纯 Go SQLite 或 FTS）、跨会话 Token/成本报表、Prompt 缓存友好布局（稳定前缀、工具定义稳定排序）。
5. **可观测性**：压缩次数/成功率/节省 token 指标、错误码细分（`CONTEXT_OVERFLOW`）。

**可测验收标准：**

- MCP 动态工具开关打开时，工具数量超限自动截断并记录日志；含注入文本的工具描述被包装为不可信数据且不改变风险级别；关闭开关恢复现状。
- 微压缩后旧工具结果替换为摘要且最新 2 轮工具结果保持原文；压缩预算/质量指标有单测。
- 网关元数据字段在无字段时回退内置预置表；`count_tokens` 不可用时不影响主流程。
- 分支/检索/报表有接口与 UI 行为测试；所有新增能力不改变 P0/P1 的安全不变量与默认行为。

**回退方式：** 全部通过配置开关默认关闭/灰度（`mcpDynamicToolsEnabled`、微压缩策略选项、分支功能），失败回退默认开关；网关改动独立发布与回滚；存储升级采用新增表/文件 + 前向兼容读取。

---

## 6. 风险与待验证项

| 编号 | 项 | 说明 | 验证方式 |
| :--- | :--- | :--- | :--- |
| U1 | `reasoningEffort` 跨协议映射 | 网关 OpenAI 协议支持 `max_tokens/top_p`；未发现 `reasoning_effort` 到 Anthropic `thinking` / Gemini `thinkingConfig` 的转换，跨协议可能丢失或被忽略 | 查网关协议转换代码/单测；用模拟上游抓包验证 |
| U2 | 多条 `system` 消息兼容性 | 压缩摘要拟以 `role:"system"` 插入基础提示后；部分 OpenAI 兼容上游可能只接受首条 system 或要求全部在开头 | 对目标上游（含网关转换路径）做受控请求测试；失败降级拼接基础 prompt |
| U3 | 上下文超限错误形态 | 不同上游返回 400/413，错误码/文案不一（`context_length_exceeded`、`maximum context length` 等） | 收集目标上游错误样本，做可配置匹配表 + 单测 |
| U4 | 网关 `/models` 可用性 | 需数据面启用 + 有效 ClientKey；未启用返回 404，前端需引导 | 在 Dev 环境验证 404/401/200 三种分支 |
| U5 | 摘要质量与成本 | 长对话摘要可能遗漏关键事实；压缩本身消耗 token 与时间 | 构造多轮工单式对话回归集，评估关键事实召回与延迟；随机/手动压缩兜底 |
| U6 | 会话恢复的安全边界 | 当前单管理员模型下 `resume` 不越权；若未来引入多用户 RBAC，需校验会话归属 | 方案预留 actor/owner 字段与审计；多用户前强制评审 |
| U7 | 前端持久化键与多标签页 | 多标签页共享 `localStorage` 会话 ID 会触发 `SESSION_LOCKED`；需配合 takeover 提示 | 双标签页手测 + 前端单测；必要时使用 `sessionStorage` 或按标签页隔离 |
| U8 | 进程重启会话丢失 | 插件热更新/重启会清空内存会话；P1 `resume` 前需向用户提示当前轮次会中断 | 发布说明与验收用例覆盖；P1 后 `resume` 可从持久化恢复 |
| U9 | 业界配置项名称 | 第 3 节第三方配置键名为公开资料整理，版本迭代可能变化 | 实施前查对应版本官方文档复核 |

---

## 7. 参考与关联文档

- 仓库内既有方案与指南：
  - `docs/frontend-ui-assistant-plugin-feasibility-and-architecture-plan.md`
  - `docs/ai-gateway-assistant-plugin-feasibility-and-architecture-plan.md`
  - `docs/ai-gateway-and-ui-assistant-ux-and-capability-optimization-plan.md`
  - `docs/feature-guides/ai-gateway-and-ui-assistant.md`
  - `plugins/ui-assistant/PROTOCOL.md`
- 第三方/业界公开资料（**本次未联网复核，仅作设计参考**）：
  - Anthropic Claude Code 文档（`/compact`、自动压缩、上下文窗口与恢复会话相关页面）
  - OpenAI Codex CLI 配置文档（`model_context_window`、`model_auto_compact_token_limit`、`model_reasoning_effort`、`approval_policy`、resume 会话）
  - OpenCode 文档（会话持久化、摘要/压缩、agent 权限配置）
  - Open WebUI 文档（聊天持久化、参数与上下文限制、导出/文件夹）
  - LibreChat 文档（`maxContextTokens`、对话分支、Agent/Preset 配置）
  - LangChain / LangGraph 文档（`trim_messages`、`summarize_messages` / SummarizationNode、checkpointer 持久化）
  - Anthropic API 文档（context editing / compaction 相关公开能力）

---

## 8. 给决策者的最小拍板清单

1. **P0 是否立即实施**：上下文预算（默认 128000/75%/保留 6 轮）+ `trim` 兜底 + 手动 `/compact` + 占用条 + 用量展示 + 模型下拉 + 编辑/重试一致性 + 会话 TTL 回收。
2. **P0 是否顺带做最小 `resume`**：建议至少 P0 末尾实现“刷新/历史选中可续聊”的最小版本（`transcript.jsonl` + `POST /resume` + `localStorage` 会话 ID），否则“历史会话”在体验上仍是回放。
3. **P1 是否启用 LLM 结构化摘要为默认**：默认 `llm_summary` + 失败降级 `trim`，摘要上限 1024 tokens；需接受压缩带来的额外模型调用成本与延迟。
4. **是否放宽零依赖原则**：本方案建议**不放宽**（不引入 `tiktoken-go`/SQLite/新前端框架），用启发式估算 + 上游 usage 校准 + JSON/JSONL 持久化满足 P0/P1。
5. **P2 动态 MCP 工具是否纳入近期**：建议后置并默认关闭，避免工具描述占用上下文与 prompt-injection 面扩大。
