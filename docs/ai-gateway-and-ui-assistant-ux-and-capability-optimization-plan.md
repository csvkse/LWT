# AI 网关与 UI 通用助手交互、UI、API 与能力全面优化方案

> 日期：2026-12-17  
> 范围：`plugins/ai-gateway`、`plugins/ui-assistant`、宿主前端 `wwwroot/app/assistant/*` 与插件配置页，以及相关设计规范、门禁与本地 vendor 资产。  
> 性质：只读核实 + 方案设计；本方案不修改任何业务源码。  
> 证据口径：代码行号均来自当前工作区（存在未提交修改，未触碰）。截图现象依据用户转述（三张截图未随本任务以文件形式附带），凡关键判断均已回到源码二次核实；无法从代码证实的部分明确标注为「推断/待验证」。  
> 凭据口径：全文仅使用占位符（`https://api.example.com/v1`、`sk-proj-test-placeholder`、`127.0.0.1`），不含任何真实密钥或线上域名。

---

## 0. 结论速览

| 问题 | 核实结论 | 核心优化方向 | 阶段 |
| --- | --- | --- | --- |
| 1. 上游渠道 vs 模型别名 | 后端已实现「渠道（加密 Key + 协议 + 熔断）」与「别名（逻辑名 + 优先级目标列表）」分离；但 UI 把表单常驻挤在表格下方、目标只能用逗号文本手写、表格 `word-break: break-all` 导致断词竖排，且别名不可编辑、渠道模型许可与额外请求头未暴露 | 抽屉/弹窗表单、可视化目标行编辑器、渠道/模型下拉自动填充、一键「同名透传」/快捷建别名、两行紧凑表格 + 操作区 `nowrap` | P1（表格/布局 P0 可先做） |
| 2. 常规模型 API 与模型列表 | 已实现 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1/models`、`/v1beta/models`、Gemini 两个动作；缺失 `/models`、`/v1/models/{id}`、`/v1beta/models/{id}`（GET）、`/v1/messages/count_tokens`（现 501）、渠道模型同步接口。截图 2 的 `GET /models` 404 根因：网关只挂 `/v1/` 与 `/v1beta/`，而 `agents-hub` 探测固定拼 `{baseUrl}/models` | 增加根路径 `/models` 别名与模型详情端点；实现 `POST /api/channels/{id}/sync-models`；`agents-hub` 探测改为协议感知候选路径；模型列表按 ClientKey 作用域过滤，并支持显式开关的模型透传 | P0 根路径别名 + P1 完整端点与同步 |
| 3. UI 助手交互增强 | 面板消息是 `whitespace-pre-wrap` 纯文本；`provider.go` 不解析 `reasoning_content` / `<think>`，不解析 usage；工具卡只有名称/风险/状态，无参数预览、耗时、结果；无复制/重试/编辑/停止/历史；最后一个 SSE 订阅者断开时活跃轮次会被直接永久取消 | 阶段状态机 + 停止按钮；可折叠思考卡；结构化工具卡（R0–R3 徽章、参数、耗时、脱敏结果折叠）；marked + DOMPurify + 高亮库本地自托管；消息复制/重试/编辑；会话持久化与历史；输入框 Enter 发送 + 图片粘贴；可拖宽/全屏面板 | P0 修会话误杀与动作按钮；P1 主体验；P2 图片与会话历史 |
| 4. 设计规范对齐 | 宿主已有完整三层设计系统与 40+ 前门门禁；`ai-gateway/ui` 与 `ui-assistant/ui` 完全独立硬编码深色 Hex、未消费语义令牌；`AssistantPanel` 已用 Tailwind 语义类但缺密度/布局规范与可调整尺寸；`/app/design-system/*` 与 `/app/vendor/*` 是公开同源静态资源可被插件页面复用 | 两个插件 UI 改用宿主语义令牌/组件契约（同源 `<link>`），表格采用 `SmbMountsView` 两行紧凑模式，弹层改抽屉并满足 `role="dialog"`/`aria-modal`/`@click.self`，`AssistantPanel` 拆分模块以避开 400 行门禁 | P1 |
| 5. 全面体检 | 发现 2 个 P0 级真实缺陷：① `backend.js` 白名单精确大小写匹配，模型自然写出 `/api/plugins` 被本地策略拒绝；② `transport.js` 将任何数组截断到 50 项，`ui.snapshot` 的 `nodes` 默认 120 项因此被砍到 50。另有工具目录与前端实现不一致、`untrusted` 包装与截断形态、同协议 SSE 透传导致 `tok=0`、无熔断重置、无 ClientKey 接入片段、会话断线即取消等 | 见第 6 章缺陷清单与 P0/P1/P2 路线图 | P0/P1/P2 |

---

## 1. 核实范围、基线与可复用资产

### 1.1 已核实文件与关键证据

| 领域 | 文件 | 核实要点 |
| --- | --- | --- |
| 网关数据面 | `plugins/ai-gateway/internal/proxy/proxy.go` | 路由匹配 `matchEndpoint`（934–995）、鉴权与模型解析（137–267）、渠道遍历与同协议透传判定（296–540）、`handleModels`（575–604）、流式转发（670–791）、usage 统计（855–866） |
| 网关入口 | `plugins/ai-gateway/cmd/ai-gateway/main.go` | 仅注册 `/v1/`、`/v1beta/`，无 `/models`（72–80） |
| 网关控制面 | `plugins/ai-gateway/internal/hub/hub.go` | API 仅 `/status /settings /channels /aliases /clients /logs /audit`（111–139）；渠道测试（471–567）；别名无单条 GET/PATCH，仅 PUT/DELETE（584–680） |
| 网关存储 | `plugins/ai-gateway/internal/store/store.go` | `Channel`/`AliasTarget`/`Alias`/`ClientKey`/`LogEntry` 模型（31–100）；`AllowedModels`、`ExtraHeaders` 已存在 |
| 网关协议 | `plugins/ai-gateway/internal/protocol/*.go` | `ModelsBody` 三种形状（canonical.go:579–628）；OpenAI 跨协议强制 `stream_options.include_usage`（openai.go:290–295）；Anthropic `thinking` 跨协议丢弃（anthropic.go:95–96）；OpenAI 流解码忽略 `reasoning_content`（openai.go:450–510） |
| 熔断 | `plugins/ai-gateway/internal/breaker/breaker.go` | 成功清零、冷却后半开、`Reset` 只删状态；无控制面手动重置（126–240） |
| 网关 UI | `plugins/ai-gateway/ui/index.html` | 单文件 627 行，原生 CSS 硬编码 Hex；表格 `word-break: break-all`（68–72）；三张常驻表单（132–218）；目标文本域 CSV（186–188）；别名表格只有删除（379–394）；无编辑别名（530–553） |
| agents-hub 探测 | `plugins/agents-hub/internal/hub/providers.go` | `probeURL := baseURL + "/models"`，仅 agy 特判；404 仍判 reachable（1214–1261） |
| UI 助手 Provider | `plugins/ui-assistant/internal/provider/provider.go` | `wireRequest` 无 `stream_options`/usage（102–116）；`sseChunk` 只解析 `content` 与 `tool_calls`（312–331）；无 reasoning（333–435） |
| UI 助手 Agent | `plugins/ui-assistant/internal/agent/agent.go` | `MaxToolResultBytes = 64KB`（23）；`toolContent` 包装 `untrusted:true`（576–593）；截断变成字符串 `preview`（595–606）；断线取消与取消语义（314–360）；工具事件只发 `callId/ok/truncated`（762–788）；system prompt（558–567） |
| UI 助手会话 | `plugins/ui-assistant/internal/session/session.go` | FSM 与 `CANCELLED` 终态（20–90）；重连快照只含元数据（104–125）；`Cancel` 关闭 SSE（242–254）；广播对慢消费者直接丢弃（270–284） |
| UI 助手服务端 | `plugins/ui-assistant/internal/server/server.go` | 路由无取消轮次、无消息历史、无会话列表（124–140）；删除会话即取消（418–433）；最后一个订阅者断开调用 `OnClientDisconnected`（509–560） |
| UI 助手工具目录 | `plugins/ui-assistant/internal/policy/catalog.go` | 暴露 `ui.focus/ui.highlight/ui.open_workbench/ui.iframe_*` 及 `file_write/file_delete/terminal_execute_command/command_run/systemd_action/docker_action/plugin_edit_code/plugin_debug_run` 等（60–110）；`api.get` schema 只约束 `^/api/...`（66） |
| UI 助手插件页 | `plugins/ui-assistant/ui/index.html` | 独立极简配置页，硬编码 Hex、emoji 标题、审计为 `<pre>` JSON 文本（8–25、31–74、142–152） |
| 宿主助手面板 | `wwwroot/app/assistant/AssistantPanel.js` | 358 行；固定 `w-[min(26rem,...)]`、`max-h-[72vh]`（279）；消息纯文本 `whitespace-pre-wrap`（318）；工具卡仅名称/风险/摘要（309–314）；输入 `ctrl.enter` 发送（324） |
| 宿主助手适配 | `wwwroot/app/assistant/backend.js` | `GET_ROUTES` 仅 8 条精确路径（17–26）；`isAllowedGet` 大小写敏感 `GET_ROUTES.includes(pathname)`（94–97）；`stripApiPrefix`（76–83） |
| 宿主快照/传输 | `registry.js`、`registry-dom.js`、`transport.js`、`policy.js` | 快照默认 120、最大 300、先序遍历全元素（registry.js:75–121、161–168）；`domSignature` 每次全量遍历上限 4000（registry-dom.js:94–114）；传输层 `sanityData` 默认 `maxArray: 50`（transport.js:189–196）；`DEFAULT_LIMITS`（policy.js:30–34） |
| 设计系统 | `wwwroot/app/design-system/*.css`、`wwwroot/frontend-gate.cjs`、`scripts/token-lint.cjs`、`docs/ui/interface/*` | 语义令牌三层、亮暗主题、`data-table`/`badge`/`btn`/`input`/`list-viewport` 契约、40+ 门禁规则 |
| 插件 UI 契约测试 | `tests/frontend/overflow-and-clip-guard.test.mjs` | 扫描 `plugins/**/ui/*.html|css` 裸 `minmax(Npx,1fr)` 与关键类断字；但未覆盖令牌/ARIA/色值 |
| 静态资源 | `src/LinuxWebTool.WebHost/Composition/PipelineExtensions.cs` | `UseStaticFiles` 在鉴权中间件之前；`/app/vendor`、`/app/design-system` 缓存 7 天（61–90） |
| 本地 vendor | `wwwroot/app/vendor/` | 已有 `vue`、`vue-router`、`xterm`、`uplot`、`tailwind`、`monaco`、`devtools-api`；**没有** Markdown 渲染、HTML 清洗、代码高亮库 |
| 现有方案文档 | `docs/ai-gateway-assistant-plugin-feasibility-and-architecture-plan.md`、`docs/frontend-ui-assistant-plugin-feasibility-and-architecture-plan.md`、`docs/feature-guides/ai-gateway-and-ui-assistant.md` | MVP 范围、协议矩阵、FSM、权限矩阵、验收约定 |

### 1.2 设计系统硬约束（改造必须遵守）

来自 `tokens.semantic.css`、`components.css`、`frontend-gate.cjs` 头部规则注释与 `docs/ui/interface/ui-interface-design-system-and-switch-plan.md`：

- 颜色只允许语义令牌 / 语义 Tailwind 类：`surface-0..4`、`border-subtle/default/strong/control`、`text-primary/secondary/muted/disabled`、`action*`、`accent*`、`success/warning/danger/info`；禁止裸 Hex、Tailwind 默认调色板、纯黑纯白。
- 语义色文字禁止叠加不透明度；自着色底（`bg-<semantic>/N`）不超过 20%。
- 最小字号 12px（`--font-meta` / `text-xs`）；圆角父 ≥ 子；间距 4pt 基；海拔只用于浮层（`shadow-lg` 等）；`z-*` 只走语义类。
- `data-table`：`th` `nowrap`；表格必须有横向滚动护栏；列表容器必须有高度上限（`.list-viewport` / `.modal-list-viewport` / `flex-1 min-h-0 overflow-y-auto`）。
- 模态/抽屉：`role="dialog"` + `aria-modal="true"` + 可访问名；遮罩点击关闭用 `@click.self` 或 `data-backdrop-dismiss="locked"`。
- 宽网格必须写 `minmax(min(100%, Npx), 1fr)`，禁止裸 `minmax(340px, 1fr)`。
- `FE-FILE-SIZE-LIMIT`：`wwwroot/app` 非 views 单文件 ≤ 400 行（`AssistantPanel.js` 已 358 行，新功能必须拆分模块）。
- `FE-API-OWNERSHIP` / `FE-NO-FETCH` / `FE-STORAGE`：API 路径常量只在 `config.js`；`fetch` 只在 `api/client.js`；存储只在 `api/client.js`、`store/auth.js`、`store/theme.js`（其他组件使用 `readUiStorage`/`writeUiStorage` 导出函数）。
- 插件 `ui/index.html` 不在 `frontend-gate.cjs` 的扫描目录内，但受 `tests/frontend/overflow-and-clip-guard.test.mjs` 部分扫描；本方案要求主动对齐全部令牌与 ARIA 规则。

### 1.3 第三方库/业界方案对比（复用优先）

| 能力 | LWT 现有资产 | 业界参考 | 建议选型 | 理由 |
| --- | --- | --- | --- | --- |
| 基础 UI 运行时 | Vue 3 + ESM + Tailwind 语义类，已本地自托管 | Open WebUI（Svelte）、LobeChat（React/Next） | 不引入新框架 | 零构建与门禁体系耦合已稳定 |
| 图标 | `AppIcon.js` + `icons.js` | Lucide | 扩展 `icons.js` 语义图标 | 遵守 `FE-ICON-EMOJI`，零新依赖 |
| Markdown 渲染 | 无 | Open WebUI / LobeChat 均用 marked 或 markdown-it；CopilotKit 用 react-markdown | **`marked`**（ESM 单文件本地 `vendor/marked.esm.js`） | 体积小（~35KB min）、零构建可直接 importmap、流式增量 parse 友好；`markdown-it` 更大但插件生态多，本场景不需要 |
| XSS 清洗 | 无 | DOMPurify 业界标准 | **`DOMPurify`**（`vendor/dompurify.esm.js`） | 唯一被广泛审计的浏览器 HTML sanitizer；必须与 marked 配套，禁止直接 `v-html` 未清洗输出 |
| 代码高亮 | 已有 `monaco`（极重，仅编辑器场景） | highlight.js / Prism / Shiki | **`highlight.js` core + common languages**（按需注册）或 `Prism` 精简版 | Monaco 不适合聊天消息内联代码块；highlight.js 约 100KB 含常用语言，零构建 UMD/ESM 可自托管；Shiki 依赖 WASM/主题加载过重 |
| JSON 树/结果折叠 | 无 | Open WebUI 折叠块 | 自研轻量 `<details>` + 等宽输出块（复用 `.output-block`/`--sunken`） | 数据量小，无需组件库；保持零依赖与脱敏可控 |
| 网关功能参考 | 自研 Go 网关 | New-API / One-API：渠道模型拉取与映射、模型列表按令牌分组过滤、渠道测速/自动禁用；LiteLLM：`/model/info`、路由 fallback、usage/cost | 只借鉴接口语义，不引入运行时依赖 | 现有数据面/协议转换/SSRF/熔断已自成体系 |
| Agent 交互参考 | 自研 | Open WebUI / LobeChat：思考折叠、工具调用卡、消息编辑重发、停止生成、会话历史；CopilotKit：可中断生成、前端动作注册表 | 借鉴交互形态，不引入 React 依赖 | 保持 Vue 与现有协议 |
| 前端本地方案 | 已有 `tailwind.js` 本地构建版、`vue` 本地 ESM | — | 新增 vendor 文件同目录自托管并登记来源/版本/许可证 | 符合「内网零外网依赖」约束（`app/index.html:10`） |

---

## 2. 问题一：上游渠道 vs 模型别名

### 2.1 通俗心智模型

**把 AI 网关想成一个「快递分拨中心」：**

- **上游渠道（Channel）= 一条真实运输线路 + 承运商账号**。它承载物理连接：供应商地址（Base URL）、协议格式（OpenAI / Anthropic / Gemini / Responses）、加密保存的 API Key、认证头风格、是否允许 HTTP/私网、超时、优先级、允许模型、额外请求头，以及熔断器健康状态。渠道不面向最终用户命名，它回答「请求从哪里出去、用谁的凭证、走哪种协议」。
- **模型别名（Alias）= 货架上贴给消费者的商品名（SKU）**。客户端只认别名（例如 `fast-chat`），别名再指向一个有序的目标列表：`(channelId, upstreamModel, priority)`。它回答「客户端请求这个名字时，优先走哪条线路、对应上游哪个真实模型、第一条熔断后如何按优先级回退」。别名也是协议解耦层：同一别名可以被 OpenAI / Anthropic / Gemini 三种入口分别调用，由网关转成渠道协议。

一句话：**渠道解决「物理可达与凭证安全」，别名解决「逻辑命名与路由弹性」。** 先建渠道，再建别名；客户端永远只看到别名和 ClientKey。

```mermaid
flowchart LR
  C[客户端 / Agent] -->|ClientKey + 别名 fast-chat| G[AI 网关数据面]
  G --> A[模型别名 fast-chat<br/>priority 排序]
  A -->|p1| CH1[渠道 openai-main<br/>openai_chat + 加密 Key]
  A -->|p2 故障回退| CH2[渠道 backup-gw<br/>openai_chat + 另一供应商]
  CH1 --> U1[(api.example.com)]
  CH2 --> U2[(backup.example.com)]
```

### 2.2 现状核实

- 数据模型已正确分层：`Channel`（协议、BaseURL、AuthStyle、Enabled、AllowInsecureHTTP、AllowPrivate、Priority、AllowedModels、ExtraHeaders、TimeoutMs）与 `Alias{Alias, Enabled, Strategy, Targets[{ChannelID, UpstreamModel, Priority}]}`、`ClientKey{AllowedAliases, AllowedProtocols, RateLimitRpm}` 均在 `store.go:31–71`。
- 运行时路由：按 `Priority` 升序尝试目标，`sameProtocol` 时仅重写 body 的 `model`，跨协议时走 canonical 编解码；渠道失败按熔断与可重试状态继续下一个目标（`proxy.go:266–540`）。
- 控制面已有渠道 CRUD + `POST /api/channels/{id}/test`、别名 PUT/DELETE、ClientKey 创建/撤销、日志/审计（`hub.go:111–139`）。
- 但以下能力缺失或未暴露：
  - 无别名单条查询/编辑表单；UI 保存即重置，无法回填编辑（`ui/index.html:530–553`，表格仅删除 `379–394`）。
  - 无渠道模型拉取/同步；`AllowedModels` 与 `ExtraHeaders` 在 `channelRequest` 支持（`hub.go:263–264`），但 UI 表单完全没有对应字段，`channelView` 也未返回 `extraHeaders`（`hub.go:378–401`）。
  - 无渠道熔断手动重置接口；渠道测试成功/失败不重置熔断状态（`hub.go:471–567`）。
  - 别名仅支持 `strategy=priority`（`hub.go:616–626`）；无权重/轮询（可作为 P2，不建议 MVP 引入复杂度）。
  - ClientKey 明文仅在创建时出现一次（`hub.go:728–740`），但页面只提供「复制裸 Key」，没有按协议生成即用配置片段。

### 2.3 截图 1 暴露的真实 UI 痛点与代码根因

| 现象 | 代码根因 | 影响 |
| --- | --- | --- |
| 表格列过窄，`upstre/am-ai2`、`opena/i_cha/t`、`删/除` 竖排断词 | `td.mono, .mono { word-break: break-all; }`（`ui/index.html:72`）被无条件用于表格单元格；表格列没有最小宽度与 `nowrap` 操作区；`main` 网格 `minmax(min(100%,360px),1fr)`（36）在窄栏内两列表格互相挤压 | 可读性极差，操作按钮竖排，误触风险 |
| 表单常驻挤占高度 | 每个 `section` 同时包含 `.table-wrap { max-height: 320px }` 与完整 `<form>`（120–192、194–220），`section` 还有 `max-height: calc(100vh - 120px)`（42） | 表格可视行数被压缩；新建/编辑与列表滚动互相争抢空间；窄屏时整页过长 |
| 目标列表需手写逗号文本 | `<textarea id="al-targets">` 占位 `my-channel, gpt-4o-mini, 1`，提交时按逗号解析（186–188、533–538） | 渠道 ID 与模型名错误只能靠服务端报错；无法看到已有目标；容易写错字段顺序 |
| 无编辑/无快捷绑定 | 别名表格只有「删除」；渠道表格有「编辑/测试/删除」，但没有「创建别名」入口 | 每次修改别名都要删除重建；「渠道 → 别名」两步操作割裂 |
| 状态与反馈弱 | 仅顶部 `#banner` 展示错误；测试渠道结果用 `showError` 复用错误条；按钮无 loading/disabled 状态（测试除外） | 操作结果容易误解（成功测试也走 banner 清除路径） |
| 其他 | `renderClients` 作用域用 `join('<br>')` 后再 `esc` 再替换 `<br>`（403–411），可读性一般；删除依赖原生 `window.confirm` | 不符合宿主对话框规范与可访问性 |

### 2.4 目标交互与 UI 设计

#### 2.4.1 信息架构

保留单页工作台，但改为「顶部工具栏 + 概览统计 + 标签分区（或分栏卡片）+ 抽屉表单」：

1. **顶部工具栏**：标题、数据面状态徽章（启用/禁用）、版本、快照版本、监听地址、最后刷新时间；主操作「刷新」；危险操作「禁用/启用数据面」（二次确认）。
2. **概览统计条**：渠道总数/健康/熔断、别名总数/启用、活跃 ClientKey/总数、请求速率/错误率（来自日志）、Token 用量（来自日志）。数值使用 `tabular-nums`。
3. **主内容**：三张可折叠/可切换面板——「上游渠道」「模型别名」「客户端 Key」；日志与审计放在下方整宽面板（带筛选与分页）。
4. **抽屉表单**：新建/编辑渠道、别名、ClientKey 全部走右侧抽屉（桌面 `max-w-[480px]`，移动端全屏 `Sheet`）；列表区不再常驻表单。

#### 2.4.2 表格规范（复用 `SmbMountsView.js` 两行紧凑模式）

参照 `wwwroot/app/views/SmbMountsView.js:497–562`：

- 每张表外包 `.panel.overflow-x-auto.list-viewport`，表格 `min-w-[...]`（渠道/别名表至少 `min-w-[56rem]`，日志表 `min-w-[64rem]`），确保窄屏横向滚动而非挤压断词。
- 单元格采用「主行 + 次行」：
  - 渠道表：主行 = 名称 + `ID` 等宽徽章；次行 = 协议徽章 + 认证方式；Base URL 单独列 `font-mono text-xs truncate max-w-[18rem]` 并带 `title` 全文；状态列 = 健康徽章（`badge-success/warning/danger`）+ Key 状态 + 启用状态；次行显示最近错误码（`max-w-[14rem] truncate`）。
  - 操作列固定 `whitespace-nowrap`，按钮组 `inline-flex items-center justify-end gap-1 whitespace-nowrap`，按钮文案固定「编辑」「测试」「同步模型」「建别名」「删除」，不再竖排。
  - 别名表：主行 = 别名（等宽）+ 启用徽章；目标列每行渲染为「渠道名称（ID）→ 上游模型（等宽）· 优先级 pN」，按 priority 排序，最多展示前 3 个 + 「+N」折叠详情；操作列「编辑」「快速建 Key」「删除」。
  - ClientKey 表：名称/ID 两行；状态徽章；作用域用可换行 chip（别名范围、协议范围、RPM）；操作列「配置片段」「撤销」。
- 所有表格空态用统一空态组件（图标 + 说明 + 主 CTA），符合 `FE-EMPTY-STATE`。
- 错误/成功反馈统一为页面级 `Toast`（成功自动消失）与 `role="alert"` 内联错误；测试渠道结果在对应行内或抽屉内展示（成功显示延迟与 HTTP 状态，失败显示脱敏原因），不再复用全局错误条。

#### 2.4.3 渠道抽屉

- 分组：
  1. **基础**：ID（新建可填、编辑只读，`placeholder=my-channel`）、名称、上游协议（带中文说明：`openai_chat` OpenAI 兼容 / `anthropic_messages` Claude / `gemini_native` Gemini / `openai_responses` OpenAI Responses）、认证方式、Base URL。
  2. **凭证**：上游 Key（`type=password`、`autocomplete=new-password`，只写；已配置时 placeholder「已配置，留空保留」+「清空 Key」勾选；写入后立即清空输入并提示）。**任何时刻不回显明文**。
  3. **连接与安全（可折叠高级项）**：优先级、超时、允许 HTTP、允许私网、额外请求头（键值行编辑器，禁止 Host/Cookie/Authorization 等敏感头，前端与服务端双重校验）。
  4. **模型范围**：允许模型（多选 chip，来源为「同步模型」结果，可留空 = 不限制）。提供「从上游拉取模型」按钮，调用 `POST /api/channels/{id}/sync-models`（需已保存 ID 与 Key；新建时先保存再拉取，或拉取用表单暂存值由服务端临时探测——推荐先保存草稿再同步，避免把未保存 Key 传两遍）。
- 底部固定操作条：取消 / 测试连接 / 保存。
- 保存前前端校验：ID 正则 `^[a-z0-9][a-z0-9_-]{1,63}$`、Base URL 形状、协议与认证方式组合提示（Anthropic 通常 `x-api-key`、Gemini `x-goog-api-key`、OpenAI 兼容 `bearer`，允许改）。

#### 2.4.4 别名抽屉（核心体验提升）

- 字段：别名（等宽输入，实时校验无空白、≤200）、启用开关、策略（MVP 固定 `priority`，下拉展示但不提供其它值）、目标列表。
- **可视化目标行编辑器**：每行 = 渠道下拉（显示「名称 (id) · 协议 · 健康」）+ 上游模型输入（原生 `<datalist>` 自动补全已同步模型，允许手填）+ 优先级数字 + 上移/下移/删除按钮；底部「＋ 添加目标」。不再要求逗号文本。
- 校验：至少 1 个目标；`channelId` 必须存在；`upstreamModel` 非空；相同 `channelId + upstreamModel` 去重提示；优先级建议自动递增（1,2,3…）但允许手改。
- **快捷入口**：
  - 渠道行「建别名」：打开抽屉并预填第一个目标（该渠道 + 已选/首个同步模型或空），别名默认建议 `{channelName}-{model}` 或「同名透传」。
  - **同名透传向导**：输入/选择上游模型名 `gpt-4o-mini`，一键生成别名同名 `gpt-4o-mini` 指向该目标——这是业界（New-API/One-API）最常见用法，满足「客户端直接填上游模型名、网关负责路由与容灾」。
  - 渠道行「按模型批量建别名」：选择一个渠道并同步模型后，勾选多个模型批量创建同名别名（跳过已存在），一次性打通常见场景。
  - 「快速建 Key」：从别名行跳转 ClientKey 抽屉并预选 `allowedAliases=[alias]`。
- 编辑时回填目标列表；支持启用/禁用切换（PUT 全量目标）；删除需确认对话框（显示被哪些客户端 Key 作用域引用则提示，后端不阻止但提醒）。

#### 2.4.5 ClientKey 抽屉与接入片段

- 字段：名称、RPM（0 不限）、允许别名（多选 chip，空 = 全部）、允许协议（多选 chip，空 = 全部）。
- 创建成功后展示一次性明文面板：`code` 块 + 「复制 Key」+「隐藏」；并生成接入片段标签页，按协议给出占位符配置（绝不写入日志，片段中 Key 用刚生成的值但只在内存中）：
  - **Claude Code / Anthropic**：`ANTHROPIC_BASE_URL=http://<gateway-host>:18096`、`ANTHROPIC_AUTH_TOKEN=<CLIENT_KEY>`、`ANTHROPIC_MODEL=<alias>`（注意宿主 `agents-hub` 会剥 `/v1` 的既有约定）。
  - **Codex / OpenAI Responses**：`base_url = "http://<gateway-host>:18096/v1"`、`wire_api = "responses"`、`model = "<alias>"`。
  - **OpenAI 兼容 / curl**：`OPENAI_BASE_URL=http://<gateway-host>:18096/v1`、`curl .../v1/chat/completions -H "Authorization: Bearer <CLIENT_KEY>" -d '{"model":"<alias>",...}'`。
  - **Gemini / agy**：`baseUrl = http://<gateway-host>:18096/v1beta`、`x-goog-api-key: <CLIENT_KEY>`、model 填别名。
  - **UI 助手**：Base URL `http://127.0.0.1:18096/v1`、模型 `example-model`、Key `<CLIENT_KEY>`。
- 每段落右上角「复制」按钮；Key 面板关闭后不可再取回（后端只存哈希），撤销后立即失效。

### 2.5 API 与数据模型增量（问题 1 相关）

| 方法与路径 | 说明 | 鉴权 | 备注 |
| --- | --- | --- | --- |
| `GET /api/channels/{id}/models` | 返回已缓存的上游模型列表与同步时间 | 平台会话 | 新字段 `models[]`、`modelsSyncedAt` |
| `POST /api/channels/{id}/sync-models` | 主动拉取上游模型（协议感知 URL + SSRF 校验 + 8s 超时 + 5000 上限） | 平台会话 | 审计 `channel.sync_models`；不落盘任何 Key；响应含 `count` 与 `models[]` |
| `POST /api/channels/{id}/reset-health` | 手动清除熔断失败计数并回到 closed（禁用状态保持 disabled） | 平台会话 | 审计 `channel.reset_health`；与 `test` 分离 |
| `GET /api/aliases/{alias}` | 单条读取用于编辑回填 | 平台会话 | 现有仅 PUT/DELETE |
| `POST /api/aliases/bulk`（可选 P2） | 「按模型批量建同名别名」 | 平台会话 | 幂等跳过已存在；返回 created/skipped |
| 扩展 `GET /api/channels` / `channelView` | 增加 `extraHeaders`（脱敏值）、`modelsCount`、`modelsSyncedAt`、`breaker{failures, openedUntil, nextProbeAt}` | 平台会话 | 注意 `extraHeaders` 可能含自定义鉴权值——若包含敏感键名则掩码 |

存储扩展：`Channel` 增加 `Models []string`、`ModelsSyncedAt string`（仅控制面缓存，不进入数据面快照的热路径选择，可与通道配置同文件但需版本迁移；或单独 `models.json` 降低快照拷贝成本——建议后者）。

### 2.6 验收要点

- 渠道表单不再常驻；`1440×900`、`1024×768`、`390×844` 三档下表格无断词竖排、操作按钮单行、无横向页面溢出。
- 新建渠道 → 同步模型 → 一键同名透传 → 客户端 `GET /v1/models` 可见 → 用该 Key 发起一次请求成功。
- 别名编辑回填正确；重复目标提示；删除引用中的渠道返回 409 冲突并在 UI 展示。
- 保存/测试/同步/删除均有明确 busy/成功/失败反馈，刷新不丢失当前展开状态（可选）。
- 后端单测：`hub_test.go` 覆盖 sync-models URL 构造/协议解析/SSRF 拒绝/上限、reset-health、别名 GET；前端行为测试覆盖目标行编辑器与同名透传请求体。

---

## 3. 问题二：AI 网关常规模型 API 接口与模型列表

### 3.1 已实现 vs 缺失端点（代码核实）

`matchEndpoint`（`proxy.go:934–995`）与 `main.go:72–80` 的实际路由：

| 端点 | 状态 | 证据/行为 |
| --- | --- | --- |
| `GET /v1/models`、`GET /v1/models/` | ✅ 已实现 | 按请求头 `anthropic-version` 区分 Anthropic / OpenAI 形状；返回**启用的别名**并按 ClientKey `AllowedAliases` 过滤（`proxy.go:575–604`） |
| `GET /v1/models/{id}` | ❌ 缺失 | 未匹配，返回 404 `unsupported_endpoint` |
| `GET /models`、`GET /models/{id}` | ❌ 缺失 | 未在 mux 注册，404 |
| `GET /v1beta/models`、`/v1beta/models/` | ✅ 已实现 | Gemini 形状 `{models:[{name:"models/<alias>",...}]}`（`canonical.go:602–618`） |
| `GET /v1beta/models/{model}` | ❌ 缺失 | 仅接受 `POST` 动作（`proxy.go:968–971` 对非 POST 返回 405） |
| `POST /v1beta/models/{model}:generateContent` | ✅ | 必须 `model` 路径，支持别名 |
| `POST /v1beta/models/{model}:streamGenerateContent` | ✅（需 `?alt=sse`） | 非 sse 返回 400 `sse_required` |
| `POST /v1/chat/completions` | ✅ | OpenAI Chat |
| `POST /v1/messages` | ✅ | Anthropic Messages |
| `POST /v1/messages/count_tokens` | ❌ 显式 501 | `proxy.go:961–962` 返回 `unsupported_endpoint` |
| `POST /v1/responses` | ✅ | OpenAI Responses |
| `POST /v1/embeddings` 等其它常规端点 | ❌ 未支持 | 若上游支持，可按 P2 规划透传白名单；当前设计范围外 |
| 渠道模型同步接口 | ❌ 缺失 | 控制面只有 `POST /channels/{id}/test` 做一次 `/models` 探活（`hub.go:471–567`），不返回模型列表 |

### 3.2 截图 2 的 `GET http://127.0.0.1:18096/models` 404 根因

1. `agents-hub` 的 provider 探活固定 `probeURL := baseURL + "/models"`（`plugins/agents-hub/internal/hub/providers.go:1215`），只对 `agy` 特判为 `/v1beta/models`。
2. 网关只注册 `/v1/` 与 `/v1beta/`（`main.go:78–79`），`/models` 落到网关控制面 `h.ServeHTTP` 默认分支，返回 404。
3. 当 agents-hub 中配置的是 **Anthropic 形态的根 Base URL**（`http://127.0.0.1:18096`，按使用指南 Claude 会剥离 `/v1`），探活就打到 `/models`；若配置 `http://127.0.0.1:18096/v1` 则打 `/v1/models` 实际是 200。
4. 更糟的是 `providers.go:1259–1262` 对 404 输出「端点已连通（/models 返回 404，属部分兼容网关常见行为）」并把 `reachable` 判为 true——截图显示 404 却可能被视作连通，提示文案也误导用户以为网关不兼容。

**结论**：这是「网关缺少根路径兼容别名」+「agents-hub 探测不按协议归一化」+「提示语义模糊」三因叠加。双侧都要修，不能只靠用户改 Base URL。

### 3.3 目标端点矩阵与解析规则

| 方法与路径 | 协议形状 | 行为 |
| --- | --- | --- |
| `GET /models` | 同 `/v1/models`（按 `anthropic-version` 头判断 Anthropic 形状） | **根路径别名**，解决探测与松散客户端；与 `/v1/models` 共用 `handleModels` |
| `GET /models/{id}` | 单模型详情 | 存在且允许则返回；否则 404 `model_not_found` |
| `GET /v1/models` | OpenAI/Anthropic | 已实现；扩展过滤与透传开关（见 3.4） |
| `GET /v1/models/{id}` | OpenAI/Anthropic | 返回单个模型对象（`object:"model"` 或 Anthropic `model` 对象） |
| `GET /v1beta/models` | Gemini | 已实现；扩展 `pageSize`/`pageToken` 可选（P2） |
| `GET /v1beta/models/{model}` | Gemini（兼容 `models/` 前缀） | 返回单个 `{name:"models/<alias>",...}`；注意与 POST 动作路由区分：仅 `GET` 走详情，含 `:` 的路径仍走动作 |
| `POST /v1/messages/count_tokens` | Anthropic | 从 501 改为可用：优先同协议 Anthropic 上游目标透传；无 Anthropic 目标时返回本地估算 `{input_tokens:N}` 并附 `X-LWT-Token-Estimate: heuristic`；明确文档说明误差（见 3.7） |
| `POST /v1/embeddings`（等） | OpenAI | P2 可选：仅当别名目标为支持该端点的渠道时透传；未配置返回 501 并给出明确错误码 |

路由解析注意点：

- `matchEndpoint` 对 `GET /v1beta/models/{model}` 与 `POST .../{model}:action` 的判定顺序：先匹配含 `:` 的动作路径，再匹配无 `:` 的详情；保留 `models/` 前缀归一化（现有注释已要求 `代理支持 models/ 前缀`，需在实现中落实）。
- `handleModels` 与 `handleModelItem` 必须共享同一套「可见模型集合」函数，避免列表与详情不一致。
- 所有数据面端点统一要求 ClientKey（`proxy.go:165–170`），`/models` 同样不能豁免鉴权；但未启用数据面时返回 404 `gateway_disabled`（与现有一致）。

### 3.4 模型列表：作用域过滤与可选透传

**默认（推荐，安全优先）：只暴露别名。**

- 过滤条件：`alias.Enabled == true`；ClientKey `AllowedAliases` 非空时取交集；协议作用域不直接过滤列表（同一别名可跨协议），但响应可加非标准字段 `x_lwt_protocols` 供调试（或仅在控制面展示）。
- 排序稳定（按别名排序，与 `SortedAliases` 一致），空列表返回合法空数组而非 `null`。
- 响应示例（OpenAI 形状，占位）：

```json
{
  "object": "list",
  "data": [
    { "id": "example-model", "object": "model", "created": 0, "owned_by": "lwt-ai-gateway" }
  ]
}
```

- Anthropic 形状：`{"data":[{"type":"model","id":"example-model","display_name":"example-model","created_at":"1970-01-01T00:00:00Z"}],"has_more":false,"first_id":"...","last_id":"..."}`（已实现，`canonical.go:580–600`）。
- Gemini 形状：`{"models":[{"name":"models/example-model","displayName":"example-model","supportedGenerationMethods":["generateContent","streamGenerateContent"]}]}`。

**可选：模型透传开关（默认关闭）。**

- 新增配置（设置或 ClientKey 级）：
  - `Settings.ExposeUpstreamModels`（全局，默认 `false`）
  - `ClientKey.ExposeUpstreamModels`（可选布尔，缺省跟随全局；仅控制面可改）
- 开启后：
  - `GET /v1/models` 额外合并：所有启用且未熔断渠道的模型集合 = `channel.AllowedModels`（非空）或已同步缓存 `channel.Models`，标记 `owned_by: "lwt-upstream:<channelId>"`（控制面可辨识；如担心泄露供应商信息，可改为通用 `lwt-upstream` 并只在日志中记录渠道）。
  - 客户端直接以「上游模型名」作为 `model` 请求时：若别名表中无同名别名，且 ClientKey 允许透传，则按渠道 `Priority` 构造临时目标（仅使用 `AllowedModels` 包含该模型、或开放未限制的渠道）。
- 安全与成本提示：透传会绕过「别名白名单」的治理语义，也让模型可看到未治理的上游模型名；因此默认关闭，开启需在设置页二次确认，并在 UI 标注「实验性」，ClientKey 作用域页明确提示。
- **不建议**把上游模型默认并入列表：会把「模型治理」退回直连，且不同渠道同名模型如何选路会产生歧义；默认只列别名 + 明确开关是 New-API/One-API 的折中做法。

### 3.5 渠道模型同步设计

`POST /api/channels/{id}/sync-models`：

1. 读取渠道与已加密 Key（仅内存解密，不落日志）。
2. SSRF 校验 `baseUrl`（复用 `ssrf.Guard.ValidateBaseURL` 与现有渠道 policy）。
3. 按协议构造 URL（已有 helper：`OpenAIModelsURL` / `AnthropicModelsURL` / `GeminiModelsURL`，`canonical.go:312–335`），但需修正「根 Base URL」兼容：
   - OpenAI Chat/Responses：候选 `{base}/v1/models`，若 base 以 `/v1` 结尾直接 `{base}/models`。
   - Anthropic：`NormalizeBaseURL(base, ["/v1"], "/v1/models")`（现有实现已会补 `/v1`）。
   - Gemini：`{base}/v1beta/models`。
4. 解析三种响应形状（OpenAI `data[].id`、Anthropic `data[].id`、Gemini `models[].name` 去 `models/` 前缀），去重、排序、截断到 5000 条、每条 ≤200 字符。
5. 写入渠道缓存 `Models` + `ModelsSyncedAt`，审计 `channel.sync_models`（result `ok`/`fail`，不记录模型列表全文）。
6. 失败时返回脱敏原因（认证失败/超时/SSRF 拒绝/响应格式不支持），保留旧缓存不清空。
7. `POST /api/channels/{id}/test` 复用同一探测逻辑，但明确返回 `modelsProbe: {urlPath, status, count?}`，成功后可自动触发一次同步（或由 UI 显式触发，推荐后者以控制频率）。

### 3.6 agents-hub 探活与 UI 联动修复

- `providers.go` 探活改为协议/形态感知候选链：根据 provider kind（anthropic / openai / agy）及 Base URL 是否带版本后缀，依次尝试 `{base}/v1/models`、`{base}/models`（Anthropic）或 `{base}/v1beta/models`（agy）；首 2xx 即成功，记录实际命中路径。404 文案改为「未找到模型端点（已尝试 ...）；请确认 Base URL 是否包含 /v1 或 /v1beta，或网关是否实现了 /v1/models」。
- 网关侧同时提供 `/models` 别名后，历史配置也能直接通过。
- agents-hub 的 provider 表单如已有模型输入，建议增加「从网关拉取模型」按钮（调用 `/v1/models`），数据源即别名列表。

### 3.7 `count_tokens` 与其他常规能力

- `POST /v1/messages/count_tokens`：Claude Code 等 Anthropic 客户端可能调用。实现路径：
  - MVP：解析请求（同 `/v1/messages` 的协议校验/鉴权/模型作用域），若主目标为 `anthropic_messages` 渠道则原样转发（重写 model），响应透传；否则使用确定性 tokenizer 近似估算（例如按 UTF-8 字节/字符启发式：CJK 约 1 字 ≈ 1~1.5 token，英文约 4 字符 ≈ 1 token；明示 `X-LWT-Token-Estimate: heuristic`）。估算误差可能影响客户端上下文压缩策略，因此文档需注明。
  - P2：接入轻量 tokenizer 库（如 tiktoken 端口）提升精度，但会增加二进制体积与依赖，需单独评估。
- 其余常规接口（embeddings/images/audio/moderation）：当前网关定位是对话 + 工具调用；不要盲目加入半成品。可用「端点白名单透传」作为 P2：只有当别名目标渠道声明支持时才允许转发，其它返回 501 并带 `supported_endpoints` 提示。

### 3.8 验收要点

- `curl` 占位验证（`<CLIENT_KEY>` 为占位符）：
  - `GET /models`、`GET /v1/models`、`GET /v1/models/<alias>`、`GET /v1beta/models`、`GET /v1beta/models/<alias>` 均 200，形状正确，未授权 401，禁用数据面 404。
  - ClientKey 限定别名时列表只含允许别名，访问未允许别名详情 404。
  - 透传开关关闭时上游模型不可见；开启后列表含标记模型且可直接调用。
  - `POST /api/channels/{id}/sync-models` 对三种协议返回模型列表并持久化；SSRF 私网/非法 URL 被拒绝；超时返回脱敏错误。
  - agents-hub 对根 Base URL 与 `/v1` Base URL 两种配置探测均成功；对不可达网关失败提示准确。
- 单测：`proxy_test.go`（新增路由/鉴权/过滤/形状/透传）、`hub_test.go`（sync/reset）、`providers_test.go`（探活候选链）。

---

## 4. 问题三：UI 通用助手交互增强

### 4.1 现状核实（截图 3 现象与代码对应）

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| Markdown 渲染 | ❌ 纯文本 `whitespace-pre-wrap` | `AssistantPanel.js:318` |
| 思考/推理展示 | ❌ provider 只读取 `delta.content` 与 `delta.tool_calls`；SSE 事件类型无 reasoning | `provider.go:312–331`、`protocol.js:6–9` |
| 阶段状态 | 只有全局 `处理中…`/`连接中…`，无 规划/思考/工具/生成 细分 | `AssistantPanel.js:36–43`、`agent.go:426–475` 内部状态未映射到 UI 文案 |
| 工具卡片 | 仅 `name` + `risk` + `summary`；丢失 `arguments`、耗时、结果、审批状态；最多 20 张且与消息时间线分离 | `AssistantPanel.js:87–98, 309–314`；`agent.go:712–718, 767–768` |
| 停止生成 | ❌ 无请求取消端点；`CancelSession` 是会话终态并关闭 SSE | `server.go:124–140`、`session.go:242–254` |
| 复制/重试/编辑 | ❌ | `AssistantPanel.js:266–356` |
| 输入快捷键 | 仅 `ctrl.enter`；无 Enter 发送、无 IME 保护、无图片粘贴 | `AssistantPanel.js:324` |
| 会话历史/清空 | ❌ 无会话列表、无消息回放；刷新即丢历史；旧会话直到 2 小时过期/进程重启 | `session.go:104–125, 172`、`server.go:509–560` |
| 断线容错 | 最后一个 SSE 订阅者断开且轮次活跃 → 立即 `CancelSession` 终态杀死会话 | `agent.go:343–360`、`server.go:543–546` |
| 面板尺寸 | 固定 `w-[min(26rem,...)]`、`max-h-[72vh]`，不可调整、不可全屏 | `AssistantPanel.js:279` |
| 模型配置 | 独立页仅 Base URL/模型/温度/R3 开关；无模型列表拉取/测试连接 | `plugins/ui-assistant/ui/index.html`、`server.go:288–326` |
| 工具目录一致性 | 目录暴露 8 个未实现的 ui.* 与多个未实现的 file_write/file_delete/terminal_execute_command 等 | `catalog.go:60–110` vs `registry.js:294` vs `backend.js:135–227` |

### 4.2 阶段状态与实时响应指示

**目标**：在消息流顶部/输入区上方展示当前轮次阶段与耗时，用户随时知道助手在做什么，并可随时停止。

阶段映射（由后端 `state` 事件 + 新增细粒度事件驱动）：

| 阶段 | 触发 | UI 文案 | 视觉 |
| --- | --- | --- | --- |
| `IDLE` | 会话就绪 | 空闲 | 状态点 + 只读/读写标签 |
| `PLANNING` | 用户消息已接受，尚未收到首 token | 规划中… | 脉冲点 / spinner |
| `THINKING` | 收到 `assistant_reasoning_delta` 且尚无正文 | 思考中… | 紫色/强调色脉冲（`accent`），可折叠思考卡自动展开 |
| `GENERATING` | 收到 `assistant_delta` | 生成中… | `action` 脉冲 + 已生成字符数/耗时（可选） |
| `EXECUTING_TOOL` | `tool_request` 到 `tool_result` 之间 | 调用工具 `<name>`… | 工具卡 spinner + 耗时计时 |
| `AWAITING_APPROVAL` | `approval_request` | 等待你的确认 | 警示色；审批弹窗置顶 |
| `COMPLETED` / `ERROR` / `CANCELLED` | `turn_completed` / `error` / `cancelled` | 完成·耗时 Xs / 失败 / 已停止 | 对应语义色，不叠加文字透明度 |

实现要点：

- 前端用 `turnPhase` 状态由事件推导；保留 `busy` 兼容；`turn_started` 或首个事件启动 `performance.now()` 计时器，每 200ms 刷新已耗时（`tabular-nums`，组件卸载清理）。
- 输入框上方/底部显示「阶段徽章 + 耗时 + 停止按钮」；停止按钮仅在忙碌阶段显示，调用新端点 `POST /api/sessions/{id}/cancel-turn`（见 4.7），成功后把当前 assistant 消息标记 `cancelled` 并保留已生成内容。
- 工具执行阶段在工具卡内单独显示计时与状态，不必等待全局阶段。

### 4.3 可折叠思考卡片（Reasoning / Thinking）

**后端改造：**

1. `provider.go`：
   - `wireRequest` 增加 `StreamOptions *struct{ IncludeUsage bool }`（`stream_options: {include_usage:true}`），并解析响应中的 `usage`（prompt/completion/total）填入 `ChatResponse.Usage`，供 UI 与审计统计。
   - `Message` / `ChatResponse` 增加 `Reasoning string`（可选）；`Stream` 接口增加回调（或扩展签名）：`onDelta(content)` + `onReasoning(text)`。
   - `sseChunk.Choice.Delta` 增加 `ReasoningContent string`（`reasoning_content`，DeepSeek/通义/OpenRouter 等常用）、`Reasoning string`（部分供应商）；同时兼容流式正文中内联 `<think>...</think>`：
     - 建议最小实现：解析 `reasoning_content`/`reasoning` 直接透传为 reasoning 回调；对 `<think>` 标签在 SSE 聚合层做轻量状态机（跨 chunk 缓冲，避免把标签切开漏判），开启 `</think>` 后切换回 content。
   - 流结束时将 reasoning 存入 `ChatResponse.Reasoning`，但**不回写到下一轮 `wireRequest` 的 assistant 消息**（多数 OpenAI 兼容上游不接受历史里的 reasoning 字段；若未来支持可配置）。
2. `agent.go`：
   - 新增 SSE 事件 `assistant_reasoning_delta`（`{messageId, delta}`），在 `prov.Stream` 回调中经 `policy.RedactString` 后广播；同时维护到当前消息内存结构（可选，用于重连回放）。
   - `assistant_delta` 保持现状；reasoning 与 content 可交错，前端按 `messageId` 分别累积。
   - 审计里可记录 `reasoningChars`（仅元数据，不存正文）。
3. **ai-gateway 联动**（否则经网关访问 Anthropic/Responses 上游时思考会丢失）：
   - 现状：同协议透传保留原始 reasoning 字段；跨协议时 `anthropic.go:95–96` 丢弃 thinking，`openai.go` 解码忽略 `reasoning_content`（`450–510`），`openai_responses.go:109–110` 丢弃 reasoning item。
   - 建议：canonical `Response`/`StreamEvent` 增加 `ReasoningText` 事件/字段；OpenAI Chat 解码读取 `reasoning_content`/`reasoning`；Anthropic 解码把 `thinking` block 映射为 reasoning 事件（忽略签名，仅用于展示；跨协议写回历史时仍遵循「不把签名发给不支持方」）；OpenAI Chat 编码在目标为 OpenAI 兼容时输出 `delta.reasoning_content`；Anthropic 编码在 `thinking` 块时可按需输出 `thinking_delta`（需请求方支持）；Gemini 映射 `thought` part（P2）。此改造对同协议零影响，且只是增量事件。

**前端展示：**

- 每条 assistant 消息下渲染 `<ThinkingBlock>`：
  - 生成中：默认展开，标题「思考中…（已 X 字 · 耗时 Ys）」，带脉冲指示；用户可手动折叠。
  - 完成后：自动折叠为一行「已思考 Xs（点击展开）」，使用 `accent` 语义色 + 小图标；保留原文供查看（等宽/行高 1.5，`max-h` + 内部滚动，使用 `--sunken` 背景）。
  - 无 reasoning 时不渲染该块，不占空间。
- 折叠动画复用 `components.css` 的 `lwt-collapse-grid`（0fr↔1fr，零 JS 测量）。
- 注意脱敏：reasoning 与 content 同样经过 `policy.RedactString`，不显示系统提示词或工具原始密钥。

### 4.4 结构化工具调用卡片

**事件与数据契约增强（`agent.go`）：**

- `tool_request` 现有 payload：`callId/name/arguments/risk/deadlineMs/approvalId`（`agent.go:712–718`）。前端要保存 `name`、`risk`、`arguments`（脱敏摘要而非全量大对象）、`argsSummary`、`startedAt`。
- 建议在 `tool_request` 增加：`title`（工具中文名）、`argsSummary`（服务端 `policy.SummarizeArgs` 已生成，见 `agent.go:643`）、`riskReason`（可选）。
- `tool_result` 增加：`durationMs`、`summary`（脱敏后短文本，如「返回 24 个插件」）、`preview`（对展示安全的压缩结果，≤4KB；服务端完成 `sanitizeToolData` 后再生成）、`truncated`、`resultKind`。**不要把完整 `data` 广播给 UI**，避免二次暴露与带宽。
- 审批事件：`approval_request` 已带 `argsSummary/impact/strongConfirm`；工具卡在 `AWAITING_APPROVAL` 显示「等待确认」并高亮，审批通过/拒绝后更新为 `running/denied`。

**卡片设计：**

- 每条 assistant 消息的时间线中嵌入工具卡（而不是当前顶部独立 `toolCards` 列表），按 `callId` 与消息关联；同一轮次的多个工具按顺序排列。
- 卡片头部：状态图标（spinner/✓/✗/盾牌）+ 工具中文标题 + 等宽工具名（`text-xs`）+ **风险徽章**：
  - `R0`：`badge` 中性或 `badge-info`（只读）
  - `R1`：`badge-action`（低风险可逆 UI）
  - `R2`：`badge-warning`（需审批写操作）
  - `R3`：`badge-danger`（高危强确认）
  - `R4`：不暴露（若出现直接显示拒绝态）
  - 徽章后跟 `riskReason` tooltip。
- 头部右侧：耗时（`durationMs` 完成后显示，运行时实时计时）+ 状态文案（执行中/已完成/失败/超时/已取消/策略拒绝/已拒绝）。
- 主体默认折叠：一行参数摘要（等宽、可截断、`title` 全文）；展开后显示参数 JSON 预览（脱敏、等宽 `.output-block`、最大高度）与结果预览（成功/失败原因、结果 JSON/文本、`truncated` 提示「结果过长已截断」）。审批记录（谁/何时/approve/deny）以小字展示。
- 失败/策略拒绝使用 `danger` 语义色，不叠加透明度；卡片边框 `border-danger/40`，底色 `bg-danger/10`（≤20%）。
- 审批弹窗保持现有独立模态，但补充：调用参数摘要（已有）、工具中文名、风险说明、过期倒计时（`expiresInMs` 已有）、键盘焦点管理（初始聚焦「拒绝」更安全）。

### 4.5 Markdown 渲染、代码块与消息操作

**依赖（本地自托管）：**

- 在 `wwwroot/app/vendor/` 增加：
  - `marked.esm.js`（或对应版本 ESM 构建）
  - `purify.es.js`（DOMPurify）
  - `highlight.esm.js` + 所需语言注册（或采用 core + common 包）
- `wwwroot/app/index.html` importmap 不强制加全局名（可在模块内相对导入 `./vendor/...`），并由 `package.json` 文档登记版本与许可证；遵守 `FE-IMPORT-BOUNDARY`。
- 若希望完全不引库的兜底：保留一个极简渲染器（转义 HTML + 识别 fenced code + 换行），但正式能力必须依赖 marked + DOMPurify，禁止自写不完整 Markdown 解析器。

**渲染与安全：**

- `MarkdownMessage.js`（新模块）：
  - `marked.parse(text, { gfm: true, breaks: true })` → `DOMPurify.sanitize(html, { ALLOWED_TAGS, ALLOWED_ATTR, FORBID_TAGS: ['style','script','iframe','form','input'] })`。
  - 外链强制 `target="_blank" rel="noopener noreferrer"`；图片仅允许 `https:`/`http:`/`data:image`，可配置禁图开关；禁止内联事件与 `javascript:` URL。
  - 代码块：`highlight.js` 自动语言检测可选（限制语言列表，未知语言按纯文本）；代码块头部显示语言标签 + 「复制」按钮（`navigator.clipboard.writeText`，失败降级提示手动复制）；行内代码使用等宽与浅色底。
  - 表格/引用/列表/任务列表样式全部走语义令牌与 `.output-block`/`surface-2`，不引入原始 Hex。
  - 流式性能：生成中每 80–120ms 或 `requestAnimationFrame` 合并一次重渲染；已闭合的旧消息用 `v-memo`/key 避免重复解析；长代码块流式时先纯文本后完成后高亮，避免每 chunk 全量高亮卡顿。
  - 复制：消息级「复制」复制原始 Markdown（不是渲染后的 HTML），代码块级复制代码内容；复制成功短暂显示「已复制」状态（aria-live）。
- 错误与工具消息保持结构化渲染，不把工具结果当 Markdown 注入（避免 prompt 内容回流成 HTML）。

**消息操作：**

| 操作 | 触发位置 | 行为与后端需求 |
| --- | --- | --- |
| 复制消息 | assistant 消息底部操作条 | 复制原始文本/Markdown；用户消息也可复制 |
| 重试 | assistant 消息底部（最后一条或任意） | 请求 `POST /api/sessions/{id}/regenerate`：服务端丢弃该轮及之后的 assistant/tool 消息（保留用户原文），以相同用户文本开启新轮次；或客户端保留原文调用新端点。需服务端支持 history 截断（见 4.7） |
| 编辑重发 | 用户消息悬停/操作条 | 进入行内编辑态（textarea，保存/取消）；提交后调用 `POST /api/sessions/{id}/messages` 带 `replaceFromMessageId` 或先调用 `truncate` 再发送；仅允许编辑最近可回滚位置或任意用户消息并截断其后历史（明确提示会丢弃后续轮次） |
| 清空会话 | 面板头部「新对话」/清空 | 调用 `DELETE /api/sessions/{id}`（取消并删除当前会话）后创建新会话；或新增 `POST /api/sessions/{id}/reset` 保留 session 清空 history（推荐后者，避免租约标识变化） |
| 会话历史 | 头部历史按钮 | 列表展示历史会话（标题、最后时间、消息数），点击加载/恢复；需服务端持久化（P2） |
| 重新生成期间 | 禁用发送与编辑 | 防止并发轮次；`SESSION_BUSY` 错误已存在 |

### 4.6 输入框与粘贴体验

- 快捷键：`Enter` 发送、`Shift+Enter` 换行；必须检查 `event.isComposing`（中文输入法组合态不触发发送）；`Ctrl/Cmd+Enter` 仍兼容发送。
- 自适应高度：`textarea` 1–6 行自动增高（CSS `field-sizing: content` 可用时配合 `max-height` + 滚动兜底）。
- 字符上限提示：与后端 `MaxUserTextBytes = 8000` 对齐，接近上限显示计数（`text-xs text-muted`），超出禁用发送。
- 粘贴图片（P2，视模型能力）：
  - 监听 `paste` 事件中的 `clipboardData.items` 图片文件；校验类型（png/jpeg/webp/gif）、大小（建议 ≤5MB 或压缩到 ≤2MB）、数量（单条 ≤4 张）。
  - 生成缩略图预览条（可删除，带 alt 描述输入可选）；发送时转为 OpenAI content parts（`[{type:"text",...},{type:"image_url",image_url:{url:"data:image/...;base64,..."}}]`）。
  - 后端 `provider.go` 的 `Message.Content` 由 `string` 改为支持 `any`（already `wireMessage.Content any`，但 `provider.Message.Content` 是 string）；需扩展消息结构并确认网关 canonical 支持 image（Anthropic/Gemini 跨协议图片已有部分支持：`anthropic.go:75–82` 涉及 image source；OpenAI↔Anthropic 跨协议只支持 base64）。
  - 若当前配置模型不支持视觉（无法自动判断），在发送前提示「当前模型可能不支持图片，仍要发送？」或由服务端返回明确错误；先做前端能力开关 `supportsVision` 配置更稳。
- 草稿保留：切换页面/关闭面板不丢失未发送文本（会话内内存即可，可选持久化到后端/`readUiStorage`，注意 `FE-STORAGE` 只能通过 `api/client.js` 导出函数）。
- 快捷提示（可选）：空态提供 3–4 个示例问题按钮（只读场景），点击填入输入框而非直接发送，降低误触发。

### 4.7 会话生命周期、停止与历史（关键逻辑修复）

现状问题：

1. `OnClientDisconnected` 在最后一个 SSE 订阅者断开且 `run.active` 时直接 `CancelSession(sess, "client_disconnected")`（`agent.go:343–360`），而 `Cancel` 把会话置为终态 `CANCELLED` 并关闭所有订阅（`session.go:242–254`）。网络抖动、刷新页面、移动端切后台都会永久杀死正在进行的对话。
2. 没有轮次级取消接口；前端无停止按钮。
3. 会话仅在内存、无消息回放；`Snapshot` 只有元数据（`session.go:104–125`）。

目标设计：

- **区分「会话关闭」与「轮次中断」**：
  - 新增 `Engine.InterruptTurn(sess, reason)`：
    - 取消当前 `run.cancel` 上下文，拒绝待审批（`StatusExpired`/`reason=turn_cancelled`），清理 pending tools，发送 `cancel_tool` 给前端忽略迟到结果，等待 `runTurn` 退出（或带超时强制），重置 `run.active=false`；
    - 会话状态回到可继续状态（新增非终态 `StateInterrupted` 或复用 `StateError`/`StateCompleted` 并允许从 `CANCELLED` 之外转换；推荐在 FSM 中增加 `INTERRUPTED -> PLANNING/COMPLETED/CANCELLED`，避免污染 `CANCELLED` 终态），广播 `turn_cancelled {messageId, reason}` 与 `state`；
    - 不关闭 SSE 订阅，用户可立即发送下一条。
  - 新增路由 `POST /api/sessions/{id}/cancel-turn`（body `{clientId}`，校验租约），返回 202；幂等：无活跃轮次返回 409 `SESSION_IDLE` 或 200 `{alreadyIdle:true}`。
  - 保留 `DELETE /api/sessions/{id}` 作为会话关闭（现有 `CancelSession`）。
  - `OnClientDisconnected` 改为**宽限期**：记录 disconnectAt，启动例如 30–60s 定时器（可配置 `disconnectGraceSec`）；期间重连则取消定时器；超时仍无订阅才中断轮次（而非杀会话），或仅标记 wait for approval 过期。绝不因短暂断线进入 `CANCELLED` 终态。
- **消息历史与回放**：
  - 服务端 `run.history` 已是完整消息（含 tool_calls/tool results），但只存在 `runState` 内存中；扩展为会话级 `transcript`（用户可见消息 + 助手消息 + reasoning 可选 + 工具卡事件摘要），随轮次更新。
  - SSE `hello` 事件携带 `{session, messages, turn:{active, phase}, lastEventSeq}`，或在订阅后补发 `transcript` 事件；所有广播事件带递增 `seq`，客户端检测缺口并在重连后拉取 `GET /api/sessions/{id}/messages?afterSeq=` 补齐（同时解决当前 `Broadcast` 慢消费者丢弃事件的问题，`session.go:270–284`）。
  - `GET /api/sessions/{id}/messages` 返回脱敏后的消息与工具摘要（不返回大结果全文）；`POST /api/sessions/{id}/messages` 支持 `replaceFromMessageId` 实现编辑/重试的截断语义（仅当无活跃轮次且校验租约）。
  - 会话持久化（P2）：把 transcript（脱敏、可配置保留数量/条数、默认不含 reasoning 正文或仅短期）写入插件 `state-dir` 下 `sessions.json`/JSONL，进程重启可恢复；列表接口 `GET /api/sessions?limit=...`（按创建时间倒序，只返回当前 actor 可见会话——平台会话已鉴权，actor 可记录用户名/令牌指纹，避免多用户互看；若平台单管理员场景可全部可见并标注）。
  - 过期清理：现有 2 小时 `ExpiresAt` 需要真正执行清理（当前 Manager 是否定时清理需核查，方案要求每小时清理过期会话与 transcript，保留上限）。
- **前端会话管理**：
  - 首次打开创建会话；头部提供「新对话」「历史（P2）」「刷新/重连」；
  - 刷新页面后通过 `sessionId` 恢复（可选保存到 `sessionStorage` 仅通过 `api/client.js` 导出 helper，或由后端按客户端/用户最近会话恢复；最简 P1 是刷新后新建会话，P2 再持久化）；
  - 会话锁定（另一标签页控制）显示「接管」按钮（现有 `takeoverSession` 保留）。

### 4.8 面板形态与可访问性

- **可调宽度**：面板左侧边缘增加拖拽手柄（`role="separator" aria-orientation="vertical" aria-label="调整助手面板宽度"`，支持鼠标 Pointer Events 与键盘左右键 16px 步进）；宽度范围 320–720px，默认 416px；记录到用户偏好（通过 `api/client.js` 的 `readUiStorage`/`writeUiStorage`，符合 `FE-STORAGE`）；窄屏（<640px）禁用拖拽并改为底部全屏面板（高度 `calc(100dvh - tabbar)` 或安全区）。
- **全屏展开**：头部增加全屏切换按钮；全屏时面板占据主视图区（保留关闭/还原），消息区 `flex-1 min-h-0 overflow-y-auto`，避免与主页面滚动冲突（参照 `FE-CONTAINER-HEIGHT-LIMIT`）。
- **不依赖 iframe**：面板在宿主 Vue 内直接渲染，`Teleport to body` 已处理层级；拖拽时无 iframe 穿透问题（但若页面有 iframe，拖拽期间按 `FE-IFRAME-DRAG-GUARD` 处理——面板本身无 iframe，保持即可）。
- **可访问性**：面板 `role="dialog" aria-label`（非模态可 `aria-modal="false"`，现有）；消息区 `role="log" aria-live="polite"`（流式时避免整段 live 重复朗读，可只 live 状态）；按钮带 `aria-label`；Esc 在非忙碌且无审批时关闭；焦点进入面板后不强制 trap（非模态），但全屏/移动端按模态 trap。
- **移动端**：底部按钮悬浮位置避让 `--tabbar-height`；输入框不遮挡；键盘弹起用 `100dvh` 与 `interactive-widget=resizes-content`。

### 4.9 协议/事件增量契约（UI 助手）

| 事件/端点 | 方向 | 新/改 | 载荷（关键字段） |
| --- | --- | --- | --- |
| `assistant_reasoning_delta` | S→C SSE | 新增 | `{messageId, delta}` |
| `assistant_delta` | S→C | 保留 | `{messageId, delta}` |
| `tool_request` | S→C | 扩展 | 增加 `title, argsSummary, riskReason`（保留现有 `arguments`） |
| `tool_result` | S→C | 扩展 | 增加 `durationMs, summary, preview, resultKind`；保留 `callId, ok, truncated, error` |
| `turn_completed` | S→C | 扩展 | 增加 `durationMs, usage:{promptTokens,completionTokens,totalTokens}`（可选） |
| `turn_cancelled` | S→C | 新增 | `{messageId, reason}` |
| `transcript` / `hello.messages` | S→C | 扩展 | 历史消息快照 + `lastEventSeq` |
| 所有 SSE 事件 | S→C | 扩展 | 顶层 `seq` 单调递增 |
| `POST /api/sessions/{id}/cancel-turn` | C→S | 新增 | `{clientId}` |
| `POST /api/sessions/{id}/messages` | C→S | 扩展 | 可选 `replaceFromMessageId` |
| `POST /api/sessions/{id}/regenerate` | C→S | 新增 | `{clientId, messageId?}` 截断最后一轮并重发 |
| `GET /api/sessions/{id}/messages` | C→S | 新增 | 分页/`afterSeq` |
| `GET /api/sessions` | C→S | 新增（P2） | 历史列表 |
| `POST /api/config/test` / `GET /api/models` | C→S | 新增（P1） | 服务端安全探测已配置模型端点并返回模型 ID 列表（复用 `OpenAIClient` 的 SSRF 策略），供配置页下拉选择，避免浏览器直连上游 |

同时需更新 `wwwroot/app/assistant/protocol.js` 的 `SSE_EVENT_TYPES`、`transport.js` 事件分派、`sse-link.js` 连接与 `seq` 续传。

### 4.10 验收要点

- 流式期间显示阶段（规划/思考/生成/调用工具）、耗时与停止按钮；点击停止后 2s 内停止、保留已输出内容、可立即继续提问；断网 5s 恢复不终止会话。
- 使用支持 `reasoning_content` 的模型时出现折叠思考卡，不泄漏到最终 Markdown 正文；完成后自动折叠。
- 工具调用卡片展示中文名、R0–R3 徽章、参数摘要、耗时、结果折叠；R2 审批流正常；R3 强确认正常；策略拒绝/超时有清晰样式。
- Markdown 表格/列表/代码块渲染正确，XSS 载荷（`<img onerror>`、`<script>`、`javascript:` 链接）被清除；代码块复制成功；消息复制/重试/编辑可用。
- `Enter` 发送、`Shift+Enter` 换行、中文输入法候选回车不误发送；图片粘贴（若启用）有缩略图、可移除、超限提示。
- 面板可拖宽（最小/最大约束）、记忆宽度、全屏切换、移动端全屏无遮挡；`prefers-reduced-motion` 下折叠/脉冲降级。
- 静态门禁：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/token-lint.cjs`、`node --experimental-vm-modules --test tests/frontend/assistant-mvp.test.mjs` 及新增前端测试全部通过；新增非视图文件 ≤400 行。
- 后端：`go -C plugins/ui-assistant test -count=1 ./...` 覆盖 provider reasoning/usage 解析、cancel-turn、disconnect grace、transcript、history 截断；新增前端协议测试。

---

## 5. 问题四：对齐项目前端设计规范统一两个插件的 UI 与交互

### 5.1 规范对齐原则

1. **单一事实源**：颜色/圆角/间距/字号/阴影/层级全部消费宿主 `design-system` 语义令牌，不在插件里复制一套 `:root`。
2. **静态资源复用**：`PipelineExtensions.cs:61–90` 表明 `/app/design-system/*.css` 与 `/app/vendor/*` 由宿主静态文件中间件直接提供（在鉴权中间件之前），且缓存 7 天。插件页面同为宿主同源（`/plugins/<id>/...`），可以直接：

```html
<link rel="stylesheet" href="/app/design-system/tokens.primitive.css" />
<link rel="stylesheet" href="/app/design-system/tokens.semantic.css" />
<link rel="stylesheet" href="/app/design-system/foundations.css" />
<link rel="stylesheet" href="/app/design-system/components.css" />
```

  - 优点：零重复、主题切换（`data-theme`）自动生效、与宿主同视觉基线、插件包体积不变。
  - 风险与兜底：若宿主路由前缀未来变化（目前固定 `/app/`），需同步调整；若插件页面需要脱离宿主独立运行（当前插件 ingress 始终在宿主同源下，不构成真实场景），可加最小 CSS 兜底或改为构建期拷贝 token 文件。建议在仓库门禁中加一条契约测试：扫描 `plugins/*/ui/index.html`，若引用设计系统则路径必须为上述四项。
  - 主题：插件页 `html` 默认 `data-theme="dark"`（与宿主默认一致），可从 `prefers-color-scheme` 或宿主 iframe/父窗口不可直接共享；最简策略是跟随宿主：宿主可在插件 iframe URL 或 query 传 `?theme=light|dark`（工作台已有 iframe 桥接可扩展），独立页默认 dark 并提供右上角切换（写入 URL/localStorage 谨慎；插件页自有 JS 可使用 localStorage，但需遵守隐私最小化；也可只跟随 `prefers-color-scheme` 并默认 dark）。方案建议：**插件页监听宿主 `postMessage` 的 theme 变更（复用现有 iframe 桥）并默认 dark**。
3. **组件契约复用**：`.panel`, `.panel-raised`, `.btn`, `.btn-primary`, `.btn-xs`, `.btn-danger`, `.input`, `.badge*`, `.data-table`, `.list-viewport`, `.modal-list-viewport`, `.output-block`, `.lwt-collapse-grid`（`components.css`）。
4. **交互规范**：
   - 抽屉/弹窗：`role="dialog" aria-modal="true" aria-label`；遮罩 `bg-scrim-strong`；点击遮罩关闭（未保存脏态时二次确认或 `data-backdrop-dismiss="locked"`）；Esc 关闭；焦点管理（打开聚焦首个输入，关闭还原触发按钮）；`FE-ARIA-DIALOG`/`FE-MODAL-BACKDROP-DISMISS`。
   - 加载态：所有异步按钮有 `disabled` + 文案变化（「保存中…」「同步中…」）；首屏 skeleton 或「加载中…」；错误 `role="alert"`；成功 Toast `aria-live="polite"`。
   - 空态：图标 + 一句说明 + 主操作按钮（`FE-EMPTY-STATE`）。
   - 危险操作：确认对话框明确对象与影响（渠道删除若被别名引用显示 409 原因；ClientKey 撤销说明立即失效）。
   - 无 emoji 作为图标（`FE-ICON-EMOJI`）：用内联 SVG（参考 `AppIcon` 的 path 风格）替换 `🤖`、`🧠` 等；插件 manifest 的 `icon` 字段若宿主支持可保留，但页面按钮/标题不直接用 emoji。

### 5.2 `plugins/ai-gateway/ui/index.html` 具体改造

**结构：**

- 移除内联 `<style>` 中所有 Hex 定义与 `:root`；仅保留插件私有布局类（前缀 `.gw-`），颜色/字号/圆角全部 `var(--...)`。
- 布局：`body` `height:100dvh; display:flex; flex-direction:column; overflow:hidden; background: var(--surface-0)`；`main` 使用 `repeat(auto-fit, minmax(min(100%, 380px), 1fr))` 或纵向单列卡片（工作台插件通常宽度有限，推荐单列分区 + 顶部统计条，避免两栏互挤）。
- 顶栏：`header` 背景 `var(--surface-1)`，底部 `1px solid var(--border-subtle)`；标题 `h1` 18–20px；徽章 `.badge`；按钮 `.btn`/`.btn-primary`/`.btn-danger`；刷新按钮显示上次刷新时间。
- 统计条：4 张 `.panel` 小卡（渠道/别名/ClientKey/近 1h 请求与错误率），数值 `font-variant-numeric: tabular-nums`，图标 16px。
- 分区：三张 `.panel`（可折叠）含标题栏（标题 + 计数 + 主操作按钮「新建渠道/新建别名/创建 Key」）与表格；表格容器 `.list-viewport` + `overflow-x-auto`。
- 表单全部迁移到 `dialog` 抽屉（右滑入动画 `transform`，遵守 `prefers-reduced-motion`）：
  - 抽屉容器 `fixed inset-0 z-modal flex justify-end bg-scrim-strong`（`role="dialog" aria-modal="true" @click.self`）；
  - 面板 `w-full max-w-[480px] h-full bg-surface-1 border-l border-line-default flex flex-col`；
  - 头部 `px-5 pt-4 pb-3`（参考 `PluginInspectorSheet` 检查器头部内边距测试），内容 `flex-1 overflow-y-auto px-5 py-4`，底部操作条 `border-t px-5 py-3`。
  - 渠道/别名/ClientKey 三个抽屉共用一个基础组件（纯原生 JS 函数或轻量模板函数，零构建）。
- 别名目标编辑器：用 `<template>`/DOM API 构建行；每行 `grid grid-cols-[1fr_1fr_72px_auto] gap-2`（窄屏折行）；渠道 `<select>` 显示 `${name} (${id})`；模型输入 `<input list="models-<channelId>">` 配 `<datalist>`。
- 日志/审计表：增加筛选（状态码、错误码、别名、渠道）与「加载更多」分页（默认 100，上限 500）；日志时间显示相对/绝对 tooltip；Token 展示 `p/c/t` 并标注「usage 缺失」时的提示；不再一次渲染全量 innerHTML。
- 所有图标：内联 SVG（复制、刷新、测试、同步、编辑、删除、关闭、加号、拖拽手柄）。

**交互细节：**

- 顶栏数据面切换：点击后弹出确认对话框（说明禁用后所有 `/v1/*` 请求 404），显示忙碌态，成功后 Toast 并刷新状态。
- 渠道测试：行内或抽屉内显示结果（状态码/延迟/消息），同时刷新健康；不再用全局错误条承载成功。
- 删除别名/客户端：确认对话框；删除渠道冲突（409）在对话框内展示引用信息。
- 模型同步：按钮在渠道行与抽屉内；同步中禁用；完成后显示「已同步 N 个模型 · 时间」，并刷新模型范围选择器。
- 移动端（<720px）：统计条 2 列，表格横向滚动，抽屉全屏，按钮触控高度 ≥44px（`--control-lg` 或 `min-h-[44px]`）。

### 5.3 `plugins/ui-assistant/ui/index.html` 具体改造

- 引入宿主设计系统 CSS（同 5.1）；删除硬编码 `:root` 与亮/暗媒体查询；`body` 使用 `surface-0`/`text-primary`。
- 页面结构：顶栏（标题 + 状态徽章组：版本、策略版本、Key 状态、活动会话）；主体 `max-w-[960px]` 单列卡片：
  1. **运行状态**：状态卡（Key 已/未配置、活动会话、启动时间），无 emoji；提供「刷新状态」。
  2. **模型配置**：字段使用 `.field`/`.input` 布局（label 在上、说明在下）；Base URL 占位 `https://api.example.com/v1`（或 `http://127.0.0.1:18096/v1`），提供「测试连接 / 获取模型列表」按钮（调用新增后端探测接口，返回模型下拉，自动填模型名）；温度用数字输入 + 说明；API Key 只写：已配置时显示 `已配置（不回显）` 徽章 + 输入框「输入新 Key 以替换」+ 独立「写入 Key」按钮，绝不回显值；R3 开关使用警告色说明卡（开启后仍逐次强确认）；保存按钮带忙碌态与成功/失败内联提示。
  3. **审计日志**：由 `<pre>` JSON 改为 `data-table`：时间、工具/动作、风险徽章（R0–R3）、结果徽章（成功/失败/拒绝/超时）、耗时、错误码、参数摘要（默认截断 + 点击展开详情 `details`）；支持按结果/风险筛选与刷新；长文本 `max-w` + `truncate` + `title`，不破坏布局；空态说明。
- 可访问性：`<h1>` 页面标题；表单 `label for`；按钮 `type` 明确；错误 `role="alert"`；状态 `aria-live="polite"`。
- 约 207 行 → 约 300–350 行（仍单文件可接受；若超过 400 行考虑拆 `ui/app.js` + `ui/styles.css`，注意 `plugin.json` `ui.entry` 与静态资源服务方式，需验证 ingress 对同目录资产的转发；当前 `handleUI` 仅服务 `/index.html`，若拆文件需同步扩展 `handleUI` 或改为内嵌——建议先保持单文件并控制体量）。

### 5.4 `AssistantPanel.js` 改造与模块拆分

当前 358 行，新增大量交互必然超 `FE-FILE-SIZE-LIMIT`（非 views ≤400 行）。拆分为 `wwwroot/app/assistant/` 下模块（均 ≤400 行，遵守导入边界）：

| 模块 | 职责 |
| --- | --- |
| `AssistantPanel.js` | 面板壳、会话/传输编排、头部、尺寸/全屏、审批弹窗编排 |
| `AssistantConversation.js` | 消息列表、滚动管理、消息操作条（复制/重试/编辑）、空态 |
| `MarkdownMessage.js` | marked + DOMPurify + highlight.js 渲染、代码块复制 |
| `ThinkingBlock.js` | 可折叠思考块、生成中脉冲与耗时 |
| `ToolCallCard.js` | 工具调用卡片（风险徽章、参数/结果折叠、状态/耗时） |
| `AssistantComposer.js` | 输入框自适应、快捷键/IME、字符计数、粘贴图片、发送/停止 |
| `AssistantSessionMenu.js`（P2） | 新对话、历史列表、清空 |
| `assistant/policy.js`/`transport.js`/`backend.js`/`protocol.js` | 对应增量（事件类型、快照限制、路径归一化等） |

面板视觉规范：

- 容器：标题栏 `surface-2` + 底边 `border-line-subtle`；内容区 `surface-1`；消息气泡：用户 `bg-action/15`（现有；注意 `bg-action/15 ≤ 20%` 合规）；助手消息透明/`surface-2` 卡片，Markdown 段落行高 1.6，代码块 `--sunken` 背景。
- 宽度/高度：默认 `w-[26rem]`，拖拽后 `style.width` 夹紧 `[320, 720]`；高度默认 `max-h-[72vh]`，全屏 `inset-0`/`inset-x-3 inset-y-3`（由 Teleport 到 body）+ `z-modal`；移动端 `<640px` 固定底部全屏 `inset-x-0 bottom-[calc(var(--tabbar-height)+env(safe-area-inset-bottom))] top-12` 或全屏。
- 不使用 `!important` 堆叠覆盖；不复刻全局 `.btn`/`.panel` 定义（`FE-STYLE-LAYERING`）。
- 图标扩展 `AppIcon` 需要的语义图标（copy、retry、edit、stop、history、new-chat、expand/collapse、brain/thinking、tool/wrench、chevron），遵守单一图标库风格。
- 长文本/URL/代码块防溢出：`min-w-0`、`break-words`/`overflow-wrap:anywhere`（代码块 `overflow-x-auto`，不撑破面板）。
- 布局测试：窄屏 360px、常规 1280px、全屏三档截图/自动化检查；拖拽后左右无重叠；审批弹窗在最上层且可键盘操作。

### 5.5 验收与门禁扩展

- 新增/扩展测试：
  - `tests/frontend/assistant-mvp.test.mjs`：事件协议新增字段、Markdown XSS 清洗、思考/工具卡状态、停止/重试消息构造、Enter/IME 行为（可用纯函数测试）。
  - `tests/frontend/overflow-and-clip-guard.test.mjs`：增加插件 UI 令牌/ARIA 检查（可选新规则 `PLUGIN-UI-TOKEN`：禁止 `plugins/*/ui/*.html` 出现 `#rrggbb` 与 `rgb(...)` 字面量、禁止 `🤖`/`🧠` emoji 出现在按钮/标题、要求的 `<link>` 存在）。
  - 对网关与助手插件静态页跑 `node --test tests/frontend/*.mjs` 相关子集。
- 手工/自动化验收：Chrome DevTools MCP 检查桌面与移动视口，无 console error，列表容器不突破视口，搜索/清空不破坏状态（沿用 AGENTS.md §5 质量红线）。

---

## 6. 问题五：全面体检、分期路线与选型验收

### 6.1 缺陷与欠缺清单（按级别）

#### P0：立即可修、高收益

| # | 缺陷 | 证据 | 影响 | 修复设计 |
| --- | --- | --- | --- | --- |
| P0-1 | **`backend.js` 路径大小写敏感导致 LLM 调 `/api/plugins` 被策略拒绝** | `backend.js:17–26` 白名单是 `API.plugins.list()` 等规范大小写（`/Plugins`、`/Plugins/Discovery`）；`backend.js:94–97` 用 `GET_ROUTES.includes(pathname)` 精确匹配；`catalog.go:66` `api.get` 只给正则 `^/api/...`，没有任何大小写/规范路径说明；LLM 自然写小写 `/api/plugins` | 模型最常查的插件列表被本地策略拒绝，用户看到「策略拒绝」但路由其实存在；截图 3 的核心挫败点 | ① 白名单匹配改为规范化比较（lowercase 映射到 canonical 路径，同时保留原始 query）；② 建立「语义端点目录」：为高频 GET 提供 `operationId -> 规范路径`（如 `plugins.list`、`system.status`、`mounts.list`），工具 schema 给出枚举/示例；③ `stripApiPrefix` 后统一处理前导/尾随斜杠与大小写；④ 对拒绝错误返回可用路径示例（不含敏感信息）；⑤ 新增单测：`/api/plugins`、`/api/Plugins`、`/API/PLUGINS` 均映射到 `/Plugins`，受保护路径仍拒绝 |
| P0-2 | **`ui.snapshot` 截断过早，看不到完整插件卡片列表** | ① `registry.js:164–166` 默认 `maxNodes=120`，且 `walk` 把每个 `div/span` 都计入；② `transport.js:189–196` `sanityData` 默认 `maxArray: 50`，把 `data.nodes`（数组）砍到 50 项；③ `registry-dom.js:74–92` `collectText` 200 字预算；④ `domSignature` 每次全量走 4000 节点 | 模型永远只能看到页面顶部约 50 个元素，插件卡片、下方按钮完全不可见；多轮操作易误判「页面没有」 | ① `sanityData` 支持按工具/字段覆盖限制：对 `ui.snapshot` 放行 `maxArray`（如 400）或对 `nodes` 使用专用序列化；② 快照只收集交互/语义节点（可交互元素、带 role/aria-label/标题的容器、`data-assistant-*` 标注），跳过纯布局包装，显著降低节点数；③ 支持 `container`（CSS 选择器/区域 id，如 `#plugin-list`）、`keyword`、`role`、`interactiveOnly` 参数与 `maxNodes`（默认仍 120，最大 300）；④ 返回 `totalNodes/matchedNodes/truncated/regions[]` 摘要，模型可针对性二次查询；⑤ 插件列表等关键区域建议在 DOM 加 `data-assistant-region="plugins"`，`ui.snapshot` 可按 region 取；⑥ `domSignature` 用 MutationObserver 维护版本或节流缓存，ref 失效判断改比对 `mutationVersion`，减少 O(n) 全量遍历；⑦ 补充测试覆盖 120+ 节点不被 50 截断 |
| P0-3 | **工具目录与前端实现不一致（幽灵工具）** | `catalog.go:60–110` 暴露 `ui.focus`、`ui.highlight`、`ui.open_workbench`、`ui.iframe_snapshot/click/fill`、`file_write`、`file_delete`、`terminal_execute_command`、`command_run`、`systemd_action`、`docker_action`、`plugin_edit_code`、`plugin_debug_run` 等；前端 `registry.js:294` 只有 8 个 `ui.*`，`backend.js:135–227` 只有 9 个处理器；`transport.js:172–179` 对未实现工具返回 `UNKNOWN_TOOL` | 模型可能选择目录中存在的工具，审批通过后执行失败；浪费步数、混淆用户；与「目录冻结」承诺不符 | ① 客户端在创建会话时上报能力清单（`POST /api/sessions` 带 `capabilities: ['ui.snapshot', ...]`），服务端 `Catalog.ModelToolsFor(capabilities)` 只暴露已实现工具；② 或者立即补齐实现（`ui.focus`/`ui.highlight`/`ui.open_workbench` 实现成本低；iframe 工具需跨同源 iframe 与 ref 作用域设计；MCP 类工具由 `mcp.call_tool` 统一代理而非独立目录项）；③ 对 `file_write` 等依赖 MCP 的工具统一映射为 `mcp.call_tool` 或在前端实现真实调用；④ 增加契约测试：catalog 暴露集合 ⊆ 前端可执行集合（除非显式声明 capability 降级） |

#### P1：核心体验跃升

| # | 缺陷 | 证据 | 影响 | 修复设计 |
| --- | --- | --- | --- | --- |
| P1-1 | **断线即永久取消会话** | `agent.go:343–360`、`server.go:543–546`、`session.go:242–254` | 刷新页面/网络抖动直接杀死当前对话并进入终态，刷新后重建新会话丢上下文 | 见 4.7：轮次中断与断线宽限期；`CANCELLED` 仅用于显式关闭 |
| P1-2 | **无消息历史/回放/持久化** | `session.go:104–125, 172`（内存、2h 过期）；`server.go:509–560` 只发 `hello` 元数据；`run.history` 仅内存 | 刷新丢上下文；刷新后旧会话占用内存直到过期；无法继续历史对话 | transcript + `seq` 续传 + `GET messages` + 持久化（P2）+ 会话列表/删除/清理 |
| P1-3 | **无停止生成端点/按钮** | `server.go:124–140` 无 cancel 路由；`AssistantPanel` 无按钮 | 长输出/工具循环无法中止，只能关页面（还会触发 P1-1） | `cancel-turn` 路由 + `InterruptTurn` + `turn_cancelled` 事件 + UI 停止按钮 |
| P1-4 | **provider 不解析 reasoning 与 usage** | `provider.go:102–116` 无 `stream_options`/usage 字段；`312–331` 只读 content/tool_calls | 思考过程丢失；UI/审计无 token 用量统计；无法做限额/成本提示 | 见 4.3：`reasoning_content`/`reasoning`/`<think>` + usage 解析 + 新增事件；网关同步桥接 reasoning |
| P1-5 | **工具卡信息与时间线缺失** | `AssistantPanel.js:87–98, 309–314`；`agent.go:767` 只发 `callId/ok/truncated`；`tool_request` 的 `arguments` 被忽略；风险徽章无样式；卡片与消息分离 | 用户无法核对工具参数与结果，审批前后无上下文；风险等级不可视 | 见 4.4：事件补齐 `title/argsSummary/durationMs/summary/preview`；卡片嵌入消息时间线；风险语义徽章 |
| P1-6 | **AI 网关同协议 SSE 透传导致日志 `tok=0`** | `proxy.go:688–720` 同协议流直接字节转发，不做解码；`proxy.go:729–731` 的 usage 采集只在跨协议分支；`openai.go:290–295` 仅跨协议编码时强制 `stream_options.include_usage`；`proxy.go:221–247` 仅当客户端自带 `include_usage` 才影响跨协议编码 | 网关管理页/审计中同协议流请求 Token 恒为 0（日志 `tok=0`）；无法统计用量或做配额 | ① 同协议流加「旁路解析」：用轻量 SSE 分帧读取器解析 `usage`（OpenAI chunk `usage`、Anthropic `message_start/message_delta`、Gemini `usageMetadata`），不修改转发字节，仅写日志；② 若客户端未要求 usage，不强制改写出站请求避免破坏未知字段（保持透明）；③ 当上游未返回 usage 时记录 `usageSource=estimated` 可选估算（标注非精确）；④ 日志展示区分「上游返回/缺失/估算」；⑤ 单测覆盖同协议 OpenAI/Anthropic/Gemini 流 usage |
| P1-7 | **渠道健康状态无手动重置、状态语义有限** | `breaker.go:201–240` 无重置 API；`hub.go:403–421` `channelHealth` 把 `open`/`half_open`/`disabled` 映射；`hub.go:471–567` 测试不影响熔断；`channelView` 无失败计数/冷却剩余 | 管理员无法在修复上游后立即恢复；半开状态显示为 `half_open` 但请求仍需探测；失败原因不可见 | 新增 `POST /api/channels/{id}/reset-health` + `Breaker.ResetHealth(id)`（保留 disabled 语义、清失败计数与 `lastError`，回到 closed）；`test` 成功时也清除失败计数；`channelView/status` 返回 `failures`、`openedUntil`、`nextProbeAt`、`recentEvents`；UI 行内「重置健康」按钮+状态标签 |
| P1-8 | **ClientKey 缺少快捷接入片段与复制** | `hub.go:728–740` 仅返回一次明文；`ui/index.html:196–207, 555–588` 只有裸 Key 复制 | 用户要手写 Claude/Codex/cmdc/agy/curl 配置，易错 | 见 2.4.5：一次性面板内提供协议片段标签页 + 复制 + 占位符说明；不落日志 |
| P1-9 | **UI 助手 `api.get` 白名单明显小于功能指南承诺** | `backend.js:17–26` 仅 `/Overview`、`/SystemStatus`、`/Plugins`、`/Plugins/Discovery`、`/Services/Environment`、`/Workflows`、`/Schedules`、`/Logs/Operations`；`docs/feature-guides/ai-gateway-and-ui-assistant.md` 声称可查询挂载/历史等；`config.js` 有 `SmbMounts/RcloneMounts/WebDavMounts/History/SmbMounts/Support` 等 | 用户让助手看挂载状态会被拒绝，能力与宣传不符 | 扩展只读白名单（按 `config.js` `API` 逐项核对，排除受保护资源）：`/SmbMounts`、`/SmbMounts/Support`、`/RcloneMounts`、`/RcloneMounts/Support`、`/WebDavMounts`、`/WebDavMounts/Support`、`/History`、`/Commands`、`/SystemStatus/History`、`/Logs/Files` 等；引入「语义操作表」让模型按操作名而非裸路径调用；保持 `PROTECTED_PATTERN` 与 `isProtectedAPIPath` 双重防线 |
| P1-10 | **`untrusted:true` 包装与截断格式影响模型阅读** | `agent.go:576–606`：结果包裹 `{"untrusted":true,"ok":true,"data":...}`；超限时 `{"truncated":true,"preview":"<被转义的 JSON 字符串>"}`；`transport.js:189–196` 再截断数组；`agent.go:570` 二次截断 | ① 多一层 `data` 包裹增加 token，部分模型把 `untrusted` 当业务字段反馈；② `preview` 是 JSON 字符串内嵌，模型看到大量转义引号，难以继续读取结构化数据；③ 双重截断无游标，模型不知道被截了什么 | ① 保留 `untrusted:true` 作为防注入标记（安全收益明确，且 system prompt 已说明），但把业务数据直接放在顶层：`{untrusted:true, ok:true, ...data 字段...}` 或 `{untrusted:true, ok:true, data:...}` 二选一并统一；建议保持 `data` 键以兼容测试，但在 system prompt 与工具描述中说明 `data` 是工具结果；② 截断改为结构化：`{untrusted:true, ok:true, data:<原结构>, truncated:true, truncatedFields:[...], totalCount, hint:"use container/filter to narrow"}`，不要字符串化整个预览；③ 服务端与前端各层截断共用同一预算并传递 `truncated` 标志与计数（先汇总再裁剪）；④ 为 `ui.snapshot`/`api.get` 等提供分页/过滤参数而非只靠截断；⑤ 加模型可读性测试/人工评估（用占位 Mock 上游验证工具消息可被正确续写） |

#### P2：中长期增强

| # | 项目 | 说明 |
| --- | --- | --- |
| P2-1 | 会话持久化与历史列表 | 见 4.7；需与平台会话 actor 绑定、保留策略（条数/天数）、脱敏与磁盘配额 |
| P2-2 | 图片粘贴与多模态消息 | 见 4.6；需 provider 多模态消息结构、网关图片跨协议能力核对、配置开关 |
| P2-3 | 模型透传与上游模型合并 | 见 3.4；默认关闭、二次确认 |
| P2-4 | 网关 `embeddings/images/audio` 透传白名单 | 仅当明确需求且渠道能力声明存在时；避免半成品接口 |
| P2-5 | 别名策略扩展（加权/轮询/按 Header 路由） | 当前 `priority` 足够；新增需数据模型、UI、测试、文档同步，非必要不做 |
| P2-6 | 用量统计与成本估算 | 日志已有 tokens；增加按时间/别名/渠道聚合、可选单价配置（占位字段，不内置供应商价格）；不记录正文 |
| P2-7 | `count_tokens` 精确 tokenizer | 见 3.7；先启发式后评估体积 |
| P2-8 | 网关设置页 | 目前只有数据面开关；补全 `maxConcurrency`、超时、熔断阈值、冷却、日志级别、允许私网默认值等只读/可写表单（`hub.go:200–206` 已支持字段） |
| P2-9 | UI 助手 iframe 内操作工具 | `ui.iframe_snapshot/click/fill` 需要同源/跨源边界、ref 作用域与安全策略，建议在 P1 能力协商中先隐藏而非半实现 |
| P2-10 | 审计日志导出/保留 | 控制面与助手审计的筛选、分页、清理；注意脱敏 |

### 6.2 性能与可靠性观察

- **网关**：
  - `handleModels` 每次遍历全部别名，量小可接受；若模型透传合并渠道模型需缓存并随配置变更失效。
  - 同协议流逐字节转发性能好；新增 usage 旁路解析需注意**不能缓冲整条流**，用增量 SSE 行解析器（现有 `protocol.NewReader` 可复用，但需保证对未知事件零改动并仅提取字段）。
  - 每请求构建 SSRF guard 与 http client 已缓存 client（`proxy.go:606–620`）；渠道 URL 校验每请求进行 DNS 解析，可考虑缓存已验证主机（注意防 DNS rebinding 语义，不宜简单缓存 IP 结果）。
  - `refreshAll` 前端同时 6 个请求可接受；日志轮询 15s 仅日志；可改为按需/指数退避（页面隐藏时暂停已有）。
- **UI 助手**：
  - `domSignature` 每次 `resolveRef` 全量遍历 DOM（最多 4000 节点）是主要前端开销，连续工具调用（snapshot → click → snapshot）会重复 O(n)；改 MutationObserver 版本号或对 signature 做短时缓存（同一事件循环内复用）。
  - `sanitizeValue` 在对每个工具结果做深度克隆，配合 `JSON.stringify` 两次（客户端→服务端→模型历史）成本可控但大结果要注意预算；截断应在源头（snapshot 过滤、api 查询分页）而不是事后。
  - `session.Broadcast` 满队列直接丢弃（`session.go:270–284`）会在慢网络/移动端丢 `assistant_delta`，导致文本缺字；改为事件 `seq` + 客户端补拉，或将 delta 合并/增大缓冲并记录丢弃指标；至少对 `assistant_delta` 不允许静默丢弃。
  - SSE 写循环没有 per-write deadline（`server.go:540–570`），慢客户端可能阻塞会话协程；加 `http.NewResponseController(w).SetWriteDeadline` 与心跳检测。
  - `provider.go` SSE scanner 单行缓冲上限 2MB（`provider.go:335`），大工具参数可能超限报错，可提升或流式聚合；已有限制足够常规场景，文档注明。
- **前端**：
  - Markdown 流式重渲染需节流与组件缓存；长对话列表可考虑 `v-memo` 或窗口化（P2）。
  - 面板拖拽用 Pointer Events + `requestAnimationFrame` 限频，避免触发布局抖动。

### 6.3 安全与一致性复核

- **凭据**：网关上游 Key 加密存盘不回显（`store/vault.go` + `channelView.hasKey`）；ClientKey 只存哈希、创建时一次性明文（`hub.go:728–740`）——方案中新增的模型同步、测试、接入片段必须保持该红线，片段显示后不写入日志、不进入 URL 查询。
- **SSRF**：渠道保存/测试已有 `ssrf.Guard`；同步模型必须复用，不能仅靠前端校验；`agents-hub` 探活也应加 SSRF 约束（当前 `providers.go:1220` 用裸 `http.Client` 且未限制私网？——属既有风险，建议在 P1 同步复核，不扩大本方案范围，仅记录）。
- **UI 助手权限**：默认只读；R2 审批绑定 `approvalId + argsHash + callId`；R3 需 `allowR3` + 强确认；R4 永禁。新增的取消/重试/编辑接口必须校验 `clientId` 租约与会话归属，不能绕过审批；取消轮次要 Deny 待审批单。
- **XSS**：Markdown 必须经 DOMPurify；工具结果与页面快照永远按文本渲染（`textContent` 或转义），禁止把模型输出直接 `v-html`；外链加 `rel`。
- **信息泄露**：日志与审计不含正文/Key；模型列表透传默认关闭；reasoning 与工具结果同样经过 `RedactString`/`RedactJSON`；会话 transcript 持久化前再次脱敏并设保留上限。
- **一致性**：`catalog.go` 与 `registry.js`/`backend.js` 工具名、风险、schema 必须由测试保证一致；`ui.snapshot` 的 ref TTL/失效规则在拆分区域快照后仍需保证 ref 唯一且与当前 DOM 版本绑定。

### 6.4 分期实施路线图

| 阶段 | 任务 | 涉及文件 | 预估 | 验收 |
| --- | --- | --- | --- | --- |
| **P0-1** | 修复会话断线误杀 + 轮次取消后端/前端基础 | `agent.go`、`session.go`、`server.go`、`AssistantPanel.js`/`transport.js` | 0.5–1 天 | 刷新/断网不杀会话；停止按钮生效；后端单测 |
| **P0-2** | `backend.js` 路径大小写归一 + 语义只读端点扩展 + 单测 | `backend.js`、`policy.js`、`catalog.go`、`assistant-mvp.test.mjs` | 0.5 天 | `/api/plugins` 等可访问；受保护路径仍拒绝；测试通过 |
| **P0-3** | 修复 `ui.snapshot` 截断（传输限制按工具覆盖 + 交互节点过滤 + region/keyword + 截断元数据） | `registry.js`、`registry-dom.js`、`transport.js`、`catalog.go` | 0.5–1 天 | 120+ 节点完整回传；插件卡片可见；ref 仍有效 |
| **P0-4** | 工具目录/实现一致性（能力协商或补实现） | `catalog.go`、`server.go`、`transport.js`、`registry.js`、`backend.js` | 0.5–1 天 | 暴露工具均可执行；契约测试通过 |
| **P0-5** | `ui.snapshot`/`untrusted` 结果形态与截断结构修正 | `agent.go`、`transport.js`、`policy.js` | 0.5 天 | 结果可读、截断有结构提示；脱敏不回归 |
| **P1-1** | UI 助手现代对话体验（阶段状态、停止、思考卡、工具卡、Markdown/复制/重试/编辑、输入体验） | 新增前端模块、`provider.go`、`agent.go`、`server.go`、`protocol.js`、`vendor/*`、`index.html` | 3–5 天 | 第 4.10 节全部验收；门禁与测试通过 |
| **P1-2** | 网关模型端点补齐（`/models`、单模型详情、`count_tokens`）+ ClientKey 作用域/透传开关 + agents-hub 探测修复 | `proxy.go`、`main.go`、`canonical.go`、`hub.go`、`providers.go`、测试 | 1–2 天 | 第 3.8 节；`GET /models` 200；探活双形态通过 |
| **P1-3** | 网关控制面增强：渠道模型同步、健康重置、`extraHeaders`/`allowedModels` 暴露、别名 GET/编辑、ClientKey 片段 | `hub.go`、`store.go`、`breaker.go`、`ui/index.html`、测试 | 1–2 天 | 第 2.6 节；同步/重置/编辑/片段可用 |
| **P1-4** | 网关同协议 SSE usage 旁路解析 + 日志展示修正 | `proxy.go`、协议解析辅助、`ui/index.html`、测试 | 0.5–1 天 | 同协议流日志有 tokens；不改变转发字节 |
| **P1-5** | 两个插件 UI 令牌化重做（设计系统 link、抽屉、两行表格、语义状态） | `plugins/ai-gateway/ui/index.html`、`plugins/ui-assistant/ui/index.html`、测试 | 1–2 天 | 视觉/响应式/无硬编码色值；overflow 门禁通过 |
| **P1-6** | `AssistantPanel` 尺寸调整/全屏/移动端与模块拆分 | `AssistantPanel.js` 及新模块、`icons.js` | 1–2 天 | 拖拽/全屏/移动端验收；文件行数门禁 |
| **P2-1** | 会话持久化与历史列表、重连回放、清理 | `session.go`、`store.go`（助手）、`server.go`、前端 | 2–3 天 | 刷新恢复；历史切换；重启可恢复 |
| **P2-2** | 图片粘贴/多模态消息、网关 reasoning 跨协议桥接完善 | `provider.go`、协议层、前端 | 2–4 天 | 按模型能力开关；XSS/大小限制测试 |
| **P2-3** | 用量/成本统计、网关设置页、模型透传开关、审计导出 | 控制面/前端 | 2–3 天 | 聚合准确；仅元数据 |
| **P2-4** | 证据化验收接入 `accept-live.ps1` 用例（`PLG-*`、`FE-*`、`UI-*`） | `scripts/acceptance-cases.json` | 持续 | `accept-live.ps1 -DryRun` 与在线快检通过 |

### 6.5 第三方库选型对比表（细化）

| 库 | 候选 | 许可证 | 体积/依赖 | 维护活跃度 | 本项目适配 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| Markdown | `marked` | MIT | 单文件 ESM，零依赖，~35KB min | 高 | 同步 parse 快，GFM 表格/任务列表完善，可传自定义 renderer 加代码块复制按钮 | **采用** |
| Markdown | `markdown-it` | MIT | ~100KB，插件生态多 | 高 | 能力过剩，需额外配置 | 备选 |
| Markdown | `micromark` | MIT | 模块化但多包 | 高 | 零构建 importmap 多文件繁琐 | 不采用 |
| 清洗 | `DOMPurify` | Apache-2.0/MPL-2.0 双许可 | 单文件，零依赖，~20KB | 高 | 浏览器端标准，配置白名单简单 | **采用（强制）** |
| 高亮 | `highlight.js` | BSD-3-Clause | core + common ~100KB | 高 | 自动语言检测 + 主题可定制为语义 token CSS；按需只注册常用语言 | **采用（精简语言集）** |
| 高亮 | `Prism` | MIT | 核心小，插件式 | 中 | 需 CSS 主题与语言文件管理 | 备选 |
| 高亮 | `Shiki` | MIT | WASM/主题大，首屏慢 | 高 | 不适合零构建小面板 | 不采用 |
| 高亮 | 现有 `monaco` | MIT（已本地） | 数 MB + worker | 高 | 仅适合文件编辑器；聊天内联代码块加载代价过高 | 不采用 |
| 图标 | 现有 `AppIcon.js` | 项目内 | 0 | — | 已有统一接口；扩展 path 即可 | **采用** |
| 状态管理 | Vue 3 reactive/computed | MIT（已本地） | 0 | — | 面板状态规模小 | **采用** |
| SSE | 浏览器 `EventSource` + 现有 `sse-link.js` | — | 0 | — | 需扩展 `seq`/补拉/心跳；不引入重连库 | **采用** |
| 网关参考 | New-API / One-API / LiteLLM | 各自开源 | 仅参考语义 | — | 借鉴模型同步、列表过滤、fallback、usage 语义；不引入 Go 依赖 | 参考 |

> 自托管流程建议：新增文件放 `wwwroot/app/vendor/`，文件名带版本或更新 `vendor/README`（若不存在则文档记录来源/版本/许可证/SHA256），并在 `frontend-gate.cjs` 的 `walk` 中 vendor 目录已被排除；同时遵守 `tests/frontend/esm-import-integrity.test.mjs`（若 importmap 使用则登记）。

### 6.6 总体验收标准与风险

**验收清单（汇总）**

1. **静态门禁**：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/token-lint.cjs`、`node --test tests/frontend/overflow-and-clip-guard.test.mjs tests/frontend/assistant-mvp.test.mjs`（及新增门禁）全部通过。
2. **Go 单测**：`go -C plugins/ai-gateway test -count=1 ./...`、`go -C plugins/ai-gateway vet ./...`、`go -C plugins/ui-assistant test -count=1 ./...`、`go -C plugins/ui-assistant vet ./...`、`go -C plugins/agents-hub test ./...` 全部通过（仅改宿主机相关代码时）。
3. **契约与在线**：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -DryRun` 通过；Dev 环境 `-Mode AutoOnly`（及新增 `PLG-*` 用例）通过；浏览器按 AGENTS.md §5 巡检 `#/plugins`、`#/workbench/ai-gateway`、`#/workbench/ui-assistant`、`#/system`，无 console error。
4. **功能验收**：第 2.6、3.8、4.10、5.5 节逐项勾选；三张截图对应现象全部消失（断词竖排、常驻表单、`/models` 404、纯文本无卡片、`/api/plugins` 策略拒绝、快照截断）。
5. **安全负例**：未带/错误 ClientKey 401；数据面禁用 404；ClientKey 作用域外模型 403/404；SSRF 私网/非法 URL 拒绝；XSS 载荷被清洗；R2 无审批拒绝、R3 无强确认拒绝、R4 永远拒绝；审计无 Key/正文；模型同步/测试/片段不回显上游 Key。

**风险与缓解**

- 方案 5.1 复用 `/app/design-system/*`：若未来宿主静态路径变化或插件需离线独立打开，需准备 token 文件拷贝脚本/兜底；短期以契约测试防回归。
- `ui.snapshot` 过滤交互节点后可能漏掉纯文本上下文（如标题/说明文字）；设计为「交互节点 + 语义文本摘要 + region 全量选项」，并在测试中覆盖插件列表卡片文本/按钮。
- 网关同协议 usage 旁路解析需严格不改写字节且对未知事件容错；先以缓存 SSE 行解析器实现并加模糊测试/单测。
- 会话持久化涉及用户数据与磁盘配额，需明确保留天数/条数、脱敏、清理任务；默认仅本地单管理员场景，后续扩展到多用户必须绑定 actor。
- 图片上传增加请求体大小与安全面（data URL 膨胀约 33%）；受 `maxRequestBodyBytes = 1MB`（`server.go:27`）限制，必须先调整上限/走独立上传端点并做类型/尺寸校验，否则功能会直接 413——这是实现图片粘贴前必须解决的前置约束。
- `agents-hub` 探活当前为未加固的裸 HTTP 客户端；本方案只要求修正候选路径与提示，若上线环境需防 SSRF，应另立最小修复项（不在本次文档写入变更）。

**开放问题（实施前确认）**

1. 模型透传开关是否允许全局开启，还是仅按 ClientKey（推荐仅按 ClientKey + 全局默认关闭）。
2. 思考内容是否需要持久化到会话历史（推荐默认只保留当前会话内存，持久化只存正文与工具摘要，避免思考原文长期落盘）。
3. UI 助手是否坚持「只接 OpenAI 兼容协议」通过网关访问 Anthropic/Gemini，还是直连原生 Anthropic；本方案按现有 OpenAI-compatible provider 设计，通过网关桥接。
4. 会话历史的可见范围（按平台用户隔离 vs 单管理员全可见）需在 P2 前确认。
5. 截图文件本身未随任务附带；如截图中的具体字段/文案与本文描述有出入，以实际截图补充后微调对应章节即可，方案结构不变。

---

## 附录 A：关键交互状态机（UI 助手前端）

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Connecting: 发送首条消息/打开面板
  Connecting --> Planning: 会话就绪 + 消息已接受
  Connecting --> Offline: 创建会话失败/插件不可用
  Offline --> Connecting: 重试连接
  Planning --> Thinking: 收到 reasoning delta
  Thinking --> Generating: 收到 content delta
  Thinking --> Executing: tool_request
  Planning --> Generating: 直接收到 content
  Planning --> Executing: tool_request
  Planning --> AwaitingApproval: approval_request
  Executing --> Planning: tool_result（继续下一步）
  AwaitingApproval --> Executing: 审批通过
  AwaitingApproval --> Planning: 审批拒绝/取消
  Generating --> Executing: tool_request
  Generating --> Completed: turn_completed（无工具）
  AwaitingApproval --> Interrupted: cancel-turn / 宽限期超时
  Generating --> Interrupted: cancel-turn
  Planning --> Interrupted: cancel-turn
  Executing --> Interrupted: cancel-turn
  Interrupted --> Planning: 用户新消息
  Completed --> Planning: 用户新消息
  Generating --> Error: error 事件
  Error --> Planning: 用户重试/新消息
```

> 会话级 FSM（服务端）保持 `IDLE/PLANNING/STREAMING/EXECUTING_TOOL/AWAITING_APPROVAL/COMPLETED/ERROR/CANCELLED`，新增非终态 `INTERRUPTED`（或轮次状态外置），`CANCELLED` 仅由显式删除/接管断开超时关闭触发；断线宽限期不与终态耦合。

## 附录 B：问题 1 UI 表单字段与后端字段映射

| 抽屉 | 前端字段 | 后端字段（`hub.go`/`store.go`） | 备注 |
| --- | --- | --- | --- |
| 渠道 | id / name / upstreamProtocol / authStyle / baseUrl | 同名字段 | id 编辑只读 |
| 渠道 | apiKey（只写）/ clearKey | `apiKey` / `clearKey` | 二者互斥（服务端校验） |
| 渠道 | enabled / allowInsecureHttp / allowPrivate / priority / timeoutMs | 同名字段 | `enabled` 指针缺省保持 |
| 渠道 | extraHeaders 键值行 | `extraHeaders` | 服务端拒绝敏感/禁用头 |
| 渠道 | allowedModels 多选 | `allowedModels` | 需新增 `channelView` 返回 + models 缓存 |
| 别名 | alias / enabled / strategy | 同名字段 | strategy 仅 `priority` |
| 别名 | targets[] = {channelId, upstreamModel, priority} | `targets` | 可视化行编辑；排序后提交 |
| ClientKey | name / rateLimitRpm / allowedAliases[] / allowedProtocols[] | `clientRequest` | 协议枚举校验在后端 |
| ClientKey | （只读产物）apiKey 明文 + 接入片段 | `POST /api/clients` 返回的 `apiKey` | 仅显示一次；片段本地拼装，不额外发请求 |

## 附录 C：核实用到的命令（只读）

```powershell
rg --files plugins/ai-gateway plugins/ui-assistant src/LinuxWebTool.WebHost/wwwroot/app/assistant docs/ui
git status --short
rg -n 'HandleFunc|matchEndpoint|handleModels|stream_options|include_usage' plugins/ai-gateway
rg -n 'reasoning|stream_options|toolContent|OnClientDisconnected|CancelSession' plugins/ui-assistant
rg -n 'GET_ROUTES|sanityData|maxArray|buildSnapshot|whitespace-pre-wrap' src/LinuxWebTool.WebHost/wwwroot/app/assistant
```

> 本文档为纯只读核实产出，未运行构建/测试（不改业务代码），未写入或打印任何真实凭据。
