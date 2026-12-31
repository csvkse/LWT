# 信息获取与风向舆论监听插件（`signal-watch`）调研与架构实施方案

> **文档状态**：架构调研与设计方案（已完成对照仓库真实现状的架构审核与优化，仅设计，未实施代码与部署）
> **目标插件 ID**：`signal-watch`（中文名建议：`风向哨兵 / 信息与舆论监听`）
> **适用基线**：LinuxWebTool (LWT) Plugin Schema v3.1 + 平台级动态 MCP（`DynamicPluginMcpToolProvider`）
> **核心原则**：严格区分**仓库现状（已核实）**与**方案建议（待实施）**；优先复用平台与共享库能力，零宿主侵入（不改 C# 宿主代码）。

---

## 0. 架构审核与关键修订记录

> 本节记录对照本仓库真实源码（`DynamicPluginMcpToolProvider`、`PluginOutboundHeaderPolicy`、`PluginSubpathForwarder`、`PluginUniversalMatrixModels`、`lwtkit/fsm.go`、`lwtkit/notify.go`、`frontend-gate.cjs` 及 `obsidian-vault`/`notify-center`/`remote-browser`/`socks5-proxy`/`server-probe` 标杆插件）完成的审核修正项。

| 编号 | 审核维度 | 原方案偏差 / 缺失 | 修订后方案（已落入正文） | 核实依据 |
| :--- | :--- | :--- | :--- | :--- |
| **R1** | **`notify-center` 互调契约** | 直接复用 `lwtkit.NotifyClient` 发往 `:18102/api/events`（缺鉴权头且字段名 `dedupKey` 与真实接口不符） | 改为走宿主标准互调 `POST ${LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke` → `/api/v1/notify`（携带 `X-LWT-Internal-Secret` 与 `dedupeKey`），并登记 `allowedCallers` | `plugins/notify-center/README.md:8`、`lwtkit/notify.go:31-45` |
| **R2** | **`lwtkit` FSM 语义拆分** | 将主题突增指标直接喂入 `TargetStateMachine.DegradeHighMark` 并期望进入 `Suspect` 与触发告警 | 核实 `fsm.go` 在 `Success=true` 路径会单次直跳 `StateDegraded` 且不触发告警；拆分为「信源健康复用 `lwtkit.TargetStateMachine`」+「主题突增独立 3 态迟滞确认机」 | `plugins/_shared/lwtkit/fsm.go:167-230` |
| **R3** | **`remote-browser` 协同路径** | 假设 `remote-browser`（`:18091`）可直接作为 `external_http` 渲染接口返回正文 | 核实 `remote-browser` 仅暴露桥接控制 API（`/status`、`/lock`）与 `:18093` 受控 CDP 代理；改为「查锁 → 受控 CDP 临时 Tab 渲染（15s 硬超时）→ 失败自动降级链」 | `plugins/remote-browser/plugin.json`、`lib/bridge.js:1-35` |
| **R4** | **`socks5-proxy` SSRF 绕过封堵** | 开启 `socks5_plugin` 时未约束 DNS 解析侧，易绕过本地 `DialContext` SSRF 防护 | 规定本地先解析 DNS 并校验公网 IP，再向 SOCKS5 代理拨号字面量 IP（保留原 Host/SNI）；仅白名单官方域名允许代理侧解析 | `plugins/socks5-proxy/plugin.json:15-100` |
| **R5** | **X API v2 落地细节** | 配置示例直接用 `username` 拼 `/2/users/{{id}}/tweets`，缺分页与 Thread 合并规则 | 补齐 `username -> user_id` 解析缓存（TTL 24h）、每用户独立 `since_id` 游标与翻页上限、按 `conversation_id` + 同作者 `replied_to` 的 Self-Thread 合并算法 | X API v2 规范与第 2.4(3) 节 |
| **R6** | **MCP 契约与 `plugin.json` 精校** | 误将宿主 `MaxRpcBodyBytes=2MiB` 标为出站响应上限；缺 `build.targetOs` 与恒定时间密钥比较 | 区分宿主入站 `2 MiB` 上限与插件出站 `256 KiB` 预算；补齐 `build.targetOs: "linux"`、`subtle.ConstantTimeCompare` 及 `GET/POST /mcp` 行为对齐 | `McpEndpoints.cs:22`、`PluginUniversalMatrixModels.cs:35`、`obsidian-vault/internal/mcp/handler.go` |
| **R7** | **SQLite 并发与 Shadow 重建 + 异步轮询** | 未细化 SQLite 写锁冲突、重建期间阻塞及前端轮询退避机制 | 明确单写连接池 + 独立只读池、Shadow DB 离线重建原子切换、持久化 `jobs.json` 断点状态与 UI `setTimeout` 指数退避恢复轮询 | 仓库异步维护经验书与第 3.3 / 5.4 / 6.2 节 |

---

## 1. 可行性评估与技术选型证据

### 1.1 仓库现状核查（已核实证据）

| 能力维度 | 仓库现状（已核实） | 源码 / 文档证据 | 对 `signal-watch` 的意义 |
| :--- | :--- | :--- | :--- |
| **插件规范与形态** | Schema v3.1 支持 `Resident` 常驻微服务、`ui.entry: "web"`、`subpath_proxy`、`platform_session` 与 `{stateDir}` 持久化隔离 | [`docs/plugin-development-guide/01-architecture-and-manifest-spec.md`](plugin-development-guide/01-architecture-and-manifest-spec.md#L1-L240)、[`docs/plugin-development-guide/20-plugin-webview-routing-and-container-dep-drift-experience-and-gates.md`](plugin-development-guide/20-plugin-webview-routing-and-container-dep-drift-experience-and-gates.md#L88-L96) | 无需新增任何平台特性，直接落地为标准 `manifestVersion: 3` 常驻微服务 |
| **平台级动态 MCP** | 宿主已实现 `DynamicPluginMcpToolProvider`：自动发现运行中且 `interface.mcp.enabled=true` 的插件，并行探测 `POST /mcp` 的 `tools/list`（缓存 TTL `30s`，探测超时 `5s`，调用超时 `30s`），监听插件变更即时失效，按 `toolPrefix` 过滤并透传 `X-LWT-Caller-Plugin: mcp` 与 `X-LWT-Internal-Secret` | [`src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.cs#L19-L235)、[`DynamicPluginMcpToolProvider.Protocol.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.Protocol.cs#L11-L233)、[`PluginUniversalMatrixModels.cs`](../src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginUniversalMatrixModels.cs#L46-L72) | 插件只需实现标准 Streamable HTTP JSON-RPC 2.0 `/mcp` 端点，即自动汇入宿主 `/mcp` 与 `/mcp/sse`，受 API Key `AllowPlugins` + `AllowedTools` Fail-Closed 双重权限控制 |
| **出站安全头策略** | `PluginOutboundHeaderPolicy` 剥离一切外部入站 `X-LWT-*` 头，仅对受认证路由/MCP 调用注入 `X-LWT-Internal-Secret` | [`src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginOutboundHeaderPolicy.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginOutboundHeaderPolicy.cs#L1-L95) | 插件后端可安全信任 `X-LWT-Internal-Secret` 鉴权，零自建登录系统 |
| **Go MCP 参考实例** | `obsidian-vault`（`:18108`）已落地零第三方依赖的 Go Streamable HTTP MCP Handler 与 `interface.mcp` 声明 | [`plugins/obsidian-vault/plugin.json`](../plugins/obsidian-vault/plugin.json#L132-L148)、[`plugins/obsidian-vault/internal/mcp/handler.go`](../plugins/obsidian-vault/internal/mcp/handler.go#L48-L114) | 可直接沿用成熟的 Go MCP 协议骨架，降低协议兼容风险 |
| **共享 Go 内核 `lwtkit`** | `plugins/_shared/lwtkit` 已提供防抖状态机 `fsm.go`（N-of-M、迟滞阈值、熔断退避）、原子 JSON 存储 `store.go`、SSE 推送 `sse.go`（注：`notify.go` 当前直连 `:18102/api/events`，与 `notify-center` 真实 `/api/v1/notify` 契约不同） | [`plugins/_shared/lwtkit/fsm.go`](../plugins/_shared/lwtkit/fsm.go#L1-L260)、[`store.go`](../plugins/_shared/lwtkit/store.go#L1-L84)、[`notify.go`](../plugins/_shared/lwtkit/notify.go#L1-L51) | 直接 `replace => ../../_shared/lwtkit` 复用信源健康 FSM 与原子存储；通知推送改走宿主标准 `/api/Plugins/Invoke` → `notify-center` `/api/v1/notify` |
| **周边协同插件** | 已有 `notify-center`（`:18102`，真实接口 `POST /api/v1/notify`，支持 `dedupeKey` 与 `allowedCallers`）、`ai-gateway`（`:18096` 统一 LLM 网关）、`socks5-proxy`（`:18080` 代理出口，`portConflictPolicy: avoid`）、`remote-browser`（`:18091` 桥接控制 + `:18093` 受控 CDP 代理）、`reference-rag`（`:18126` 知识库检索） | [`plugins/notify-center/README.md`](../plugins/notify-center/README.md#L7-L8)、[`plugins/ai-gateway/plugin.json`](../plugins/ai-gateway/plugin.json#L22-L100)、[`plugins/socks5-proxy/plugin.json`](../plugins/socks5-proxy/plugin.json#L98-L103)、[`plugins/remote-browser/lib/bridge.js`](../plugins/remote-browser/lib/bridge.js#L1-L35) | 通知、可选语义总结、代理出口、CDP 渲染与知识库联动均有现成基础设施可复用，但须严格对接各自真实接口与安全边界 |
| **端口分配现状** | 已扫描全部 `plugins/*/plugin.json`：基础设施段已占用 `18130`（`k8s-manager`）、`18131`（`server-probe`）、`18133`（`service-manager`）；`18132` 与 `18134` 当前空闲 | `plugins/k8s-manager/plugin.json:23`、`plugins/server-probe/plugin.json:23`、`plugins/service-manager/plugin.json:23` | **建议**：分配 `18134`（`portConflictPolicy: "strict"`），避开基础设施段相邻预留位 |
| **平台超时与网关红线** | 启动就绪探针 `15s` 未响即 `Degraded`；MCP 单次调用 `CallTimeout = 30s`；宿主 `/mcp` 入站请求体上限 `MaxRpcBodyBytes = 2 MiB`；YARP 反代经 `PluginSubpathForwarder.ResolveRequestConfig` 钳制 `activityTimeoutSeconds` 至 `10~3600s`（`unbuffered` 默认 `600s`） | [`DynamicPluginMcpToolProvider.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.cs#L24)、[`McpEndpoints.cs`](../src/LinuxWebTool.WebHost/Features/Mcp/Endpoints/McpEndpoints.cs#L22)、[`PluginSubpathForwarder.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs#L42-L62) | 抓取、重算、索引重建必须异步化（`202 Accepted` + `runId`/`jobId`），`/health` 纯内存秒回，Ingress 配置 `unbuffered` + `activityTimeoutSeconds: 1800` |

### 1.2 「补平台 vs 写插件」判据结论（依据分册 14）

- **现状判定**：宿主已具备 `subpath_proxy`、`DynamicPluginMcpToolProvider`、持久化卷 `{stateDir}`、Supervision 守护、统一静态门禁与 `notify-center` / `ai-gateway` 联动底座。
- **建议结论**：**零宿主侵入**（不修改 `src/LinuxWebTool.*`）。唯一跨插件配置项是在实施阶段将 `"signal-watch"` 登记进 `plugins/notify-center/plugin.json` 的 `security.allowedCallers`（如需告警推送）；其余信息采集、归档、去重与风向计算均属领域特有语义，应完全收敛在 `plugins/signal-watch/` 内。

### 1.3 技术栈选型对比（建议）

| 候选方案 | 运行时依赖与容器漂移风险 | 内存与启动 | 并发采集与文本归档 | 综合判定 |
| :--- | :--- | :--- | :--- | :--- |
| **纯 Go 静态 ELF (`CGO_ENABLED=0`) + `modernc.org/sqlite` + `embed.FS` 原生 ESM UI（推荐）** | 零容器外部依赖，不受 HotBundle 底座漂移影响（天然通过 `PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE`）；`go build` 5~8s 热更 | 常驻 ~25–60 MiB，启动 <200ms | Goroutine 原生高并发采集 + 令牌桶限流 + WAL FTS5 毫秒检索 | **首选推荐**，与 `obsidian-vault` / `server-probe` / `notify-center` / `ai-gateway` 完全一致 |
| Python (FastAPI + Scrapy/Playwright) | 需容器预装 Python/venv 或走分册 11 自举运行时，依赖重、Alpine musl 编译轮子易失败 | 常驻 150–400 MiB，启动数秒 | 生态丰富但与 LWT 5s 热更与 256Mi 配额冲突 | 不推荐作为主引擎；仅作为外部可选适配器协议的扩展语言 |
| Node.js 桥接 (`plugins/_runtime`) | 需托管 Node 运行时，依赖树大，适合包装既有 npm 生态 CLI（如 `dsh`/`cloudcli`） | 常驻 80–180 MiB | 适合渲染类任务，非纯 Go 轻量归档最优解 | 不推荐为主引擎；动态 JS 页面按需可选调用既有 `remote-browser` |

---

## 2. 多源采集架构与可扩展适配器协议

### 2.1 总体分层设计（建议）

```mermaid
flowchart LR
    Sched["调度器 Scheduler<br/>(Cron/Interval + 速率预算 + FSM闸门)"] --> Reg["适配器注册表 AdapterRegistry"]
    Reg --> A1["WebAdapter<br/>(HTML/RSS/Atom/Sitemap)"]
    Reg --> A2["ApiAdapter<br/>(REST/GraphQL/社区开放API)"]
    Reg --> A3["PaperAdapter<br/>(arXiv/Crossref/OpenAlex/PubMed)"]
    Reg --> A4["ExternalAdapter<br/>(HTTP Webhook / 受控子进程协议 v1)"]
    A1 & A2 & A3 & A4 --> Norm["归一化管线 Normalizer<br/>(字段映射/时间UTC/语言检测)"]
    Norm --> Dedup["三级去重引擎<br/>(CanonicalKey -> SHA256 -> SimHash)"]
    Dedup --> Arch["本地文本归档<br/>archives/category/YYYY/MM/YYYY-MM-DD/"]
    Dedup --> DB["SQLite WAL + FTS5 索引<br/>+ Checkpoints"]
    DB --> Trend["风向指标引擎 + 偏差防护<br/>(可选 ai-gateway 语义增强)"]
    Trend --> TFSM["主题风向 3 态迟滞确认机<br/>(N连续确认 + 迟滞 + 冷却 + 覆盖率守卫)"]
    TFSM --> Notify["宿主 /api/Plugins/Invoke<br/>→ notify-center (/api/v1/notify)"]
    Reg -.->|"采集健康样本"| SFSM["lwtkit.TargetStateMachine<br/>(信源 N-of-M + 熔断退避)"]
    SFSM -.-> Notify
```

### 2.2 统一适配器接口与归一化模型（建议）

#### 核心 Go 接口（内置适配器）
```go
type SourceAdapter interface {
    Type() string                                           // "web_rss" | "web_html" | "http_api" | "paper_arxiv" | "paper_openalex" | "external_http" | "external_exec"
    Capabilities() AdapterCapabilities                      // SupportsCursor, SupportsETag, SupportsBackfill, MaxItemsPerRun
    ValidateConfig(cfg json.RawMessage) error               // 静态校验 URL/SSRF 策略/选择器/映射规则
    Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error)
}
```

#### 归一化信息项 `SignalItem`（Schema v1）
| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `item_id` | string | 稳定主键：`sha256(source_id + ":" + canonical_uid)[:24]` |
| `source_id` / `source_family` | string | 信源 ID 与独立信源族（如 `github`、`arxiv`、`hn`、`tech_media`，用于跨源共振去偏） |
| `category` | string | 业务分类标识（正则 `^[a-z0-9][a-z0-9_-]{0,31}$`，如 `ai_models`、`infra_cloud`、`security`、`papers_ai`） |
| `kind` | string | `web` / `feed` / `api_post` / `paper` / `release` / `external` |
| `canonical_url` | string | 规范化 URL（去 `utm_*`/`ref`/`fbclid`、统一小写 host、排序 query） |
| `external_uid` | string | 源内稳定 ID（如 `arxiv:2612.01234v1`、`doi:10.1145/...`、`hn:42019381`） |
| `title` / `summary` / `body_ref` | string | 标题、精简摘要（<=1000 字符）；长正文外置 `raw/<item_id>.md` 并记录 `content_sha256` |
| `authors` / `domain` / `lang` | []string / string | 作者列表、规范域名、检测语言（`zh`/`en`/`ja` 等） |
| `published_at` / `fetched_at` | RFC3339 (UTC) | 发布时间（缺省回退抓取时间并标记 `published_estimated: true`）与采集时间 |
| `metrics` | object | 源原生互动指标（`upvotes`、`comments`、`stars`、`citations`，缺失为 `null` 而非 `0`） |
| `dedup` | object | `canonical_key`、`content_sha256`、`simhash64`、`cluster_id`、`revision` |
| `metadata` | object | 源特有扩展字段（如论文 `doi`/`arxiv_categories`/`pdf_url`，API `tags`） |

### 2.3 四类核心适配器规范与配置示例（建议）

#### （1）网页与订阅源适配器（`web_rss` / `web_html`）
- **采集机制**：优先 RSS/Atom/JSON Feed；无 Feed 时使用 HTML 列表页 + CSS 选择器抽取（纯 Go `golang.org/x/net/html` + CSS selector，零 CGO），支持条件请求（`If-None-Match` / `If-Modified-Since` 返回 `304` 零流量跳过）与 `robots.txt` 规则缓存。
- **合规边界**：不内置任何 CAPTCHA/反爬挑战绕过逻辑；遇 `403/429/503` 或人机验证页立即标记 `blocked_challenge` 并进入 `lwtkit` 退避，绝不重试风暴。

```json
{
  "id": "src-lwn-kernel",
  "name": "LWN Linux Kernel News",
  "category": "infra_linux",
  "sourceFamily": "tech_media",
  "adapterType": "web_rss",
  "schedule": "*/30 * * * *",
  "politeness": { "minIntervalSec": 60, "respectRobotsTxt": true, "timeoutSec": 15 },
  "config": {
    "feedUrl": "https://lwn.net/headlines/rss",
    "fetchFullArticle": false,
    "htmlFallbackSelectors": { "item": "article.post", "title": "h2 a", "link": "h2 a@href", "time": "time@datetime" },
    "maxItemsPerRun": 50
  }
}
```

#### （2）开放接口适配器（`http_api`）
- **采集机制**：声明式 HTTP 方法、分页游标（`cursor` / `page` / `since_id`）、JSONPath 字段映射；自动识别 `Retry-After` 与 `X-RateLimit-Remaining` 动态降速；鉴权凭据仅允许引用 `envRefs` 中的键名（`${ENV:GITHUB_TOKEN}`），严禁明文落盘。

```json
{
  "id": "src-hn-front",
  "name": "Hacker News AI/Infra",
  "category": "tech_community",
  "sourceFamily": "community_hn",
  "adapterType": "http_api",
  "schedule": "*/20 * * * *",
  "config": {
    "url": "https://hn.algolia.com/api/v1/search_by_date",
    "method": "GET",
    "query": { "tags": "story", "hitsPerPage": "50", "numericFilters": "created_at_i>{{checkpoint.watermark_unix}}" },
    "itemsPath": "$.hits",
    "mapping": {
      "external_uid": "$.objectID",
      "title": "$.title",
      "canonical_url": "$.url",
      "summary": "$.story_text",
      "authors": ["$.author"],
      "published_at": "$.created_at",
      "metrics.upvotes": "$.points",
      "metrics.comments": "$.num_comments"
    },
    "cursorNextPath": "$.hits[0].created_at_i",
    "authEnvRef": ""
  }
}
```

#### （3）学术论文适配器（`paper_arxiv` / `paper_openalex` / `paper_crossref`）
- **采集机制**：支持 arXiv Atom API / OAI-PMH（按学科分类如 `cat:cs.AI OR cat:cs.SE`、遵守 arXiv 3 秒间隔礼貌要求）及 OpenAlex / Crossref REST API；自动解析 `arXiv ID + 版本号（v1/v2）` 与 `DOI`，同一论文修订版关联 `revision` 链而非重复计数；默认只存标题/摘要/作者/机构/引用数与 `pdf_url` 链接，不自动拉取大体积 PDF。

```json
{
  "id": "src-arxiv-ai-se",
  "name": "arXiv cs.AI & cs.SE Daily",
  "category": "papers_ai",
  "sourceFamily": "academic_arxiv",
  "adapterType": "paper_arxiv",
  "schedule": "0 */6 * * *",
  "politeness": { "minIntervalSec": 5, "timeoutSec": 25 },
  "config": {
    "categories": ["cs.AI", "cs.CL", "cs.SE"],
    "keywords": ["agent", "mcp", "wasm", "inference"],
    "sortBy": "lastUpdatedDate",
    "maxResults": 100,
    "trackRevisions": true
  }
}
```

#### （4）可扩展外部适配器协议（`Adapter Extension Protocol v1`）
为支持用户自定义数据源（如内部论坛、特定行业站点、Python/Node 脚本），提供两种受控扩展传输模式，共享同一 JSON Envelope 契约：
- **`external_http`**：调用本地或白名单 HTTP 服务（`POST /v1/fetch`），携带 `X-SignalWatch-Signature`（HMAC-SHA256）。
- **`external_exec`**：调用 `{stateDir}/adapters/` 白名单目录内的可执行文件（直接 `exec.CommandContext`，禁止 `sh -c`，通过 `stdin/stdout` 交换单行 JSON，受内存/超时/无网络凭据隔离约束）。

**协议请求 Envelope（插件 → 外部适配器）**：
```json
{
  "protocolVersion": "1.0",
  "action": "fetch",
  "sourceId": "src-custom-forum",
  "category": "industry_news",
  "checkpoint": { "cursor": "2026-12-30T12:00:00Z", "etag": "\"v42\"", "watermark_unix": 1798632000 },
  "limits": { "maxItems": 100, "timeoutSec": 20 },
  "config": { "board": "releases" }
}
```
**协议响应 Envelope（外部适配器 → 插件）**：
```json
{
  "protocolVersion": "1.0",
  "status": "ok",
  "errorCode": "",
  "retryAfterSec": 0,
  "nextCheckpoint": { "cursor": "2026-12-31T01:00:00Z", "etag": "\"v43\"", "watermark_unix": 1798678800 },
  "items": [
    {
      "external_uid": "post-98211",
      "canonical_url": "https://example.org/releases/98211",
      "title": "Runtime v2.4 Released",
      "summary": "Reduced cold start latency by 40%...",
      "authors": ["release-bot"],
      "published_at": "2026-12-31T00:45:00Z",
      "metrics": { "upvotes": 128, "comments": 19 }
    }
  ]
}
```
错误码语义：`RATE_LIMITED`（遵循 `retryAfterSec` 退避）、`TRANSIENT_ERROR`（计入 FSM 失败次数）、`CHALLENGE_BLOCKED`（暂停并告警人工处理，不强行重试）、`CONFIG_INVALID`（直接禁用源并提示修复）。

### 2.4 原文抓取、清洗与重点平台（Claude / ChatGPT / X KOL）适配方案（建议）

针对需要**完整留存原文**（而非仅存标题和摘要）的场景，以及关注 **Claude（Anthropic）**、**ChatGPT（OpenAI）**、**X（Twitter）知名用户/KOL** 等高价值信息源的需求，在现有适配器与归档底座上补充以下规范：

#### （1）原文抓取与清洗管线（Full-Text Pipeline）
每个信源可通过 `contentMode` 独立控制抓取深度：
- `metadata_only`：仅保留列表/Feed 提供的标题与摘要（默认，最低带宽与存储开销）。
- `full_text`：对每条新增项跟进 `canonical_url` 拉取原文，经纯 Go 正文抽取（去导航/页脚/脚本/广告，保留标题层级、代码块、引用块与原图 URL，默认不自动下载大体积二进制媒体），转为规范化 Markdown 落盘至 `archives/<category>/<YYYY>/<MM>/<YYYY-MM-DD>/raw/<item_id>.md`，并在 `items.jsonl` 中记录 `body_ref` 与 `content_sha256`。
- `rendered_full_text`：针对纯 HTTP 无法获取正文的 SPA/JS 动态渲染页面，协同 LWT 现有 `remote-browser`（控制面 `:18091` + 受控 CDP 代理 `:18093`）：
  1. 先查 `GET http://127.0.0.1:18091/status` 与 `/lock`：若容器未运行或处于人工接管锁定态（`locked: true`），**不抢占浏览器**，立即标记 `RENDER_LOCKED`/`RENDER_UNAVAILABLE` 并按回退链降级；
  2. 经 `http://127.0.0.1:18093/json/version` 建立轻量 CDP 会话，新建隔离临时 Tab 加载目标 URL（先经 SSRF 校验）、等待 DOM/网络静默（硬超时 `15s`，严禁全局阻塞），提取正文 DOM 后立即关闭 Tab 释放内存；
  3. **多级回退链与失败判据**：`rendered_full_text`（超时/锁冲突/人机验证页）→ 自动降级 `full_text`（纯 HTTP 抽取）→ 若仍失败或正文为空则降级 `metadata_only`（写入 `content_degraded: true` 与 `degrade_reason`），绝不因单篇渲染失败阻断整批采集。
- **配额、限流与代理出口 SSRF 闭环**：
  - 单篇原文硬上限 `512 KiB`（超出截断并标记 `body_truncated: true`）；单次采集上限 `500` 条；全局日写入配额默认 `200 MiB/天`（触顶自动触发告警并将低优先级信源临时降级为 `metadata_only`）。
  - 支持按源配置 `network.proxyMode: "direct" | "socks5_plugin"`（复用 `socks5-proxy`，默认 `127.0.0.1:18080`，支持通过配置/环境变量覆盖实际端口及 `envRefs` 认证凭据）。
  - **代理出口 SSRF 防绕过铁律**：因 `socks5-proxy` 默认 `allowed_subnets: "*"`，若直接传域名给代理（SOCKS5h）将绕过本地 `DialContext` 校验！因此默认采用**本地 DNS 解析 → 校验全部 IP 为公网单播 → 向 SOCKS5 拨号已校验的字面量 IP**（保持 HTTP `Host` 与 TLS `ServerName` 为原域名）；仅对内置受信任官方域名白名单（如 `api.x.com`、`www.anthropic.com`、`openai.com`）允许显式开启 `proxyDnsResolve: true` 以规避本地 DNS 污染，**严禁对用户任意自定义 URL 开启代理侧 DNS 解析**。

#### （2）重点平台适配矩阵与合规边界

| 目标信息源 | 推荐适配器 | 原文获取方式 | 凭据 / 协同依赖 | 合规与风控边界 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude（Anthropic 官方博客、发布说明、文档更新、GitHub）** | `web_rss` / `web_html` + `full_text` | 公开网页/Feed 直接抽取 Markdown 原文；JS 渲染页按需切 `rendered_full_text`（`remote-browser`） | 无需登录；可选 `socks5-proxy` | 仅限公开页面；**不包含**个人账号私有 Claude 对话记录（私有会话应走官方导出，不做爬虫抓取） |
| **ChatGPT（OpenAI 官方博客、Release Notes、开发者社区）** | `web_rss` / `web_html` / `http_api` + `full_text` | 官方公开页与 Discourse 开放 JSON 接口直接拉取完整正文与楼层回复 | 无需登录；可选 `socks5-proxy` | 同上，仅限公开内容；遇 Cloudflare/人机挑战标记 `CHALLENGE_BLOCKED` 退避，不绕过验证 |
| **X（Twitter）有名用户 / KOL 推文（路径 A：官方 API，推荐）** | `http_api` + `full_text` | 调用 X API v2 按指定用户 ID 列表拉取推文原文、引用推文与互动指标；同一作者连续自回复自动聚合为单篇 Thread Markdown | `envRefs` 注入 `X_BEARER_TOKEN`；可选 `socks5-proxy` | 最稳定合规；需按官方 API 档位配置 `schedule` 与 `minIntervalSec` 控制额度消耗 |
| **X（Twitter）有名用户 / KOL 推文（路径 B：RSS / 聚合桥接）** | `web_rss` / `http_api` | 对接用户自建的合规 RSS 桥接或第三方聚合 API | 按桥接源配置 | 依赖上游桥接可用性，断流时由 `coverage_ratio` 与 FSM 自动告警 |
| **X（Twitter）有名用户 / KOL 推文（路径 C：外部自定义适配器）** | `external_http` / `external_exec` | 接入用户自定义采集器或受控 `remote-browser` 会话，按 `Adapter Extension Protocol v1` 输出标准 `SignalItem` | 独立运行与配置 | 严禁内置验证码破解或高频硬撞；遇登录墙/429 立即返回 `CHALLENGE_BLOCKED` / `RATE_LIMITED` |

#### （3）典型信源配置示例（Claude / OpenAI / X KOL）

```json
[
  {
    "id": "src-anthropic-news",
    "name": "Anthropic News & Releases",
    "category": "ai_models",
    "sourceFamily": "vendor_anthropic",
    "adapterType": "web_html",
    "contentMode": "full_text",
    "schedule": "0 */2 * * *",
    "network": { "proxyMode": "socks5_plugin" },
    "config": {
      "url": "https://www.anthropic.com/news",
      "selectors": { "item": "article a", "title": "h3", "link": "@href", "time": "time@datetime" },
      "articleSelector": "main article",
      "maxBodyBytes": 524288
    }
  },
  {
    "id": "src-openai-news",
    "name": "OpenAI News & Changelog",
    "category": "ai_models",
    "sourceFamily": "vendor_openai",
    "adapterType": "web_rss",
    "contentMode": "full_text",
    "schedule": "0 */2 * * *",
    "network": { "proxyMode": "socks5_plugin" },
    "config": {
      "feedUrl": "https://openai.com/news/rss.xml",
      "fetchFullArticle": true,
      "maxBodyBytes": 524288
    }
  },
  {
    "id": "src-x-ai-kols",
    "name": "X AI KOL Watchlist",
    "category": "ai_opinion",
    "sourceFamily": "social_x",
    "adapterType": "http_api",
    "contentMode": "full_text",
    "schedule": "*/30 * * * *",
    "network": { "proxyMode": "socks5_plugin", "proxyDnsResolve": true },
    "config": {
      "xApiMode": "user_timeline_v2",
      "authEnvRef": "X_BEARER_TOKEN",
      "watchlistUsernames": ["karpathy", "sama", "AnthropicAI", "OpenAI"],
      "maxResultsPerUser": 20,
      "maxPagesPerUser": 2,
      "excludeRetweets": true,
      "excludeRepliesToOthers": true,
      "mergeSelfThread": true
    }
  }
]
```

**X API v2 采集、游标与 Self-Thread 合并细则**：
1. **`username -> user_id` 解析缓存**：X API v2 `/2/users/:id/tweets` 路径仅接受数字 `user_id`；插件在配置加载与每 24h 批量调用 `GET /2/users/by?usernames=...` 解析并持久化映射至 `source_checkpoints.extra_json.user_id_map`，解析失败单用户告警而不阻断其他用户。
2. **每用户独立游标与额度护栏**：在 `source_checkpoints.extra_json.since_ids[user_id]` 保存各 KOL 最新推文 Snowflake ID；增量拉取携带 `since_id` 与 `tweet.fields=created_at,public_metrics,conversation_id,referenced_tweets,author_id,note_tweet`（读取长推文完整 `note_tweet.text`），单轮单用户最多翻 `maxPagesPerUser=2` 页（使用 `meta.next_token`），并在遇到 `x-rate-limit-remaining == 0` 时按 `x-rate-limit-reset` 精确休眠至窗口重置。
3. **Self-Thread 合并与引用处理**：按 `conversation_id` 分组，仅将同一 `author_id` 且 `referenced_tweets` 包含 `type == "replied_to"` 指向同作者前序推文的连续链路按 `created_at` 升序合并为单篇 Markdown（以根推文 ID 为 `external_uid`；若后续轮次作者追加自回复，触发 L2 `revision+1` 追加修订）；纯转推（`retweeted`）默认跳过防刷屏放大，引用推文（`quoted`）以 Markdown `>` 引用块附于正文末尾。

---

## 3. 本地文本归档与增量去重恢复设计

### 3.1 按分类与日期的本地文本归档布局（建议）

严格遵守军规 17（代码目录与持久卷物理隔离），所有数据落盘于 `{stateDir}`（容器内 `/app/data/plugins/signal-watch/`）：

```text
{stateDir}/
├── config/
│   ├── sources.json                  # 信源与适配器配置（lwtkit.AtomicSaveJSON 原子写）
│   └── topics.json                   # 风向追踪主题、词典与告警阈值策略
├── archives/                         # 权威本地文本归档（Archive-as-Source-of-Truth）
│   └── <category>/                   # 如 ai_models / papers_ai / infra_linux
│       └── <YYYY>/
│           └── <MM>/
│               └── <YYYY-MM-DD>/
│                   ├── items.jsonl   # 追加写入的规范化记录（UTF-8 LF，每行末尾含 entry_sha256）
│                   ├── digest.md     # 当日分类摘要 Markdown（可供 obsidian-vault / reference-rag 读取）
│                   └── raw/
│                       └── <item_id>.md   # 超过 4 KiB 的正文/论文长摘要外置文本
├── index/
│   └── signal.db                     # modernc.org/sqlite (WAL 模式：去重索引/FTS5/游标/指标快照)
└── state/
    ├── runs.jsonl                    # 采集运行审计日志（按大小轮转）
    ├── jobs.json                     # 异步维护/采集任务状态（原子写；重启将未完成任务标为 interrupted）
    └── reindex.lock                  # 索引重建互斥锁
```

- **时间归桶约定**：统一以信息项的 `published_at`（UTC，若缺失则取 `fetched_at`）映射 `<YYYY>/<MM>/<YYYY-MM-DD>`，确保跨时区信源归档确定性；界面展示层按用户本地时区渲染。
- **冷热治理**：支持配置保留策略（默认热归档 90 天明文可读，超过阈值可按月离线归档为 `.jsonl.gz` 或清理 `raw/` 仅保留 `items.jsonl` 摘要与元数据）。

### 3.2 三级增量去重机制（建议）

| 层级 | 键 / 算法 | 解决的问题 | 命中后行为 |
| :--- | :--- | :--- | :--- |
| **L1 规范化源键** | `(source_id, canonical_uid)` + `canonical_url` 规范化（去跟踪参数、统一大小写与尾部斜杠） | 同一信源重复拉取、分页重叠窗口（lookback）重复抓取 | 跳过写入；若 `metrics` 更新超过阈值则仅更新 SQLite 指标表（不重复写归档行） |
| **L2 内容精确指纹** | `content_sha256 = sha256(normalize(title + "\n" + body))` | 同一文章跨多个 RSS/聚合源原样搬运；或同一论文/文章发生修订 | 若 `canonical_uid` 相同但 `content_sha256` 变化 → 记为 `revision+1` 追加修订记录；若不同源但指纹相同 → 归并到首个 `cluster_id`，不计入独立新增声量 |
| **L3 近重复聚类** | 64-bit `SimHash`（英文按 3-gram/词、中文按 2-gram，加权 IDF）+ 4×16-bit 分桶倒排索引，7 天滑动窗口内汉明距离 `<= 3` | 标题微调、洗稿转载、多平台同步转发导致的舆论假性暴涨 | 归入已有 `cluster_id` 并记录 `duplicate_of`，更新簇内 `unique_domains` 与 `member_count` |

### 3.3 增量游标、崩溃恢复与索引重建（建议）

1. **写入顺序与幂等协议（Write-Ahead Archive）**：
   - 步骤 A：若正文 >4 KiB，先写 `raw/<item_id>.md.tmp` → `fsync` → `os.Rename` 原子落盘；
   - 步骤 B：以 `O_APPEND` 追加单行 JSON 至 `items.jsonl`（带 `entry_sha256` 校验字段），单批次结束 `fsync`；
   - 步骤 C：在 SQLite 单事务内写入 `items_index`、`fts_items`、`dedup_simhash` 并推进 `source_checkpoints`（`cursor`、`etag`、`watermark_ts`、`last_run_id`）。
2. **启动自愈（Crash Recovery）**：
   - 进程启动时扫描最近 2 天的 `items.jsonl` 尾部：若最后一行未以 `\n` 结尾或 JSON 解析失败（断电半行），先备份坏尾到 `state/corrupt_tails.log` 后截断至最后一个合法换行位；
   - 对比 `items.jsonl` 尾部 `item_id` 与 SQLite 索引：若归档领先于索引（步骤 B 成功但步骤 C 中断），自动增量补录缺失行并推进游标，实现 **At-Least-Once 采集 + 幂等落盘 = Effectively-Once 归档**。
3. **断点续抓与回溯窗**：
   - 每个信源保存独立 `checkpoint`（`watermark_ts` + `cursor` + `etag`）；拉取时自动施加可配置 `lookback_sec`（默认 600s）抵消上游发布时间乱序，重叠部分由 L1 去重无感吸收。
4. **全量/按期 Shadow DB 原子重建索引**：
   - 当 `signal.db` 损坏或升级表结构时，通过 `POST /api/maintenance/reindex`（支持 `requestId` 幂等，加互斥锁后立即返回 `202 Accepted` + `{ accepted: true, jobId, state: "queued" }`，任务状态持久化至 `{stateDir}/state/jobs.json`，重启时未完成任务自动标为 `interrupted`）在后台执行 **Shadow DB 离线构建**：
     1. 新建临时库 `{stateDir}/index/signal.db.rebuild`（启用 WAL、建表与 FTS5 虚表），流式遍历 `{stateDir}/archives/` 全量回放并分批事务提交（每 1000 条提交一次，控制内存与 IO）；
     2. 执行 `PRAGMA integrity_check` 与 FTS5 `integrity-check` 校验通过；
     3. 短暂获取写入门禁暂停入库（通常 `< 500ms`），增量补齐重建期间新追加到 `items.jsonl` 的尾部记录；
     4. 原子切换读写句柄并 `os.Rename` 覆盖 `signal.db`（同时清理旧 `-wal`/`-shm`），失败时仅删除 `.rebuild` 临时文件，线上旧索引零受损。

---

## 4. 风向指标体系、算例与系统性偏差防护

### 4.1 可复现风向指标定义（0-Token 基线 + 可选语义增强）

所有核心趋势指标均可在**不消耗 LLM Token** 的条件下纯本地计算；当配置了 `ai-gateway` 独立 Client Key 时，可按需对高热簇执行结构化情绪/立场精标（带原文证据句）。

1. **去重加权有效声量（Effective Volume, $V_t$）**
   按 SimHash 簇 $C_t$ 聚合而非原始条数，对每个簇内独立域名数 $k_c$ 做对数阻尼并封顶（默认 $\kappa = 2.5$），乘以信源族基础权重 $w_c \in [0.5, 1.5]$：
   $$V_t = \sum_{c \in C_t} w_c \cdot \min\bigl(1 + \ln(k_c),\; \kappa\bigr)$$
2. **鲁棒热度突增指数（Robust Burst Score, $Z_t$）**
   对过去 $W=14$ 天同主题的有效声量序列计算中位数 $\tilde{\mu}$ 与绝对中位差 $\text{MAD} = \text{median}(|V_i - \tilde{\mu}|)$，折算鲁棒标准差 $\tilde{\sigma} = 1.4826 \times \text{MAD}$，加下限 $\sigma_{\min} = 2.0$ 防小基线除零爆炸：
   $$Z_t = \frac{V_t - \tilde{\mu}}{\max(\tilde{\sigma},\; \sigma_{\min})}$$
3. **跨源共振度（Cross-Source Resonance, $R_t \in [0, 1]$）**
   统计当日命中该主题的独立信源族数 $F_{\text{hit}}$（如 `academic_arxiv`、`community_hn`、`github`、`tech_media`）占该主题订阅信源族总数 $F_{\text{total}}$ 的比例，并要求每个信源族至少 2 个独立作者/域名计为有效共振：
   $$R_t = \frac{F_{\text{hit}}}{F_{\text{total}}}$$
4. **贝叶斯收缩情绪/立场净值（Shrunk Net Sentiment, $S_t \in [-1, 1]$）**
   对簇级情绪分 $s_c \in [-1, 1]$（规则词典基线或 `ai-gateway` 结构化标注）按有效样本数 $n = |C_t|$ 向先验 $s_0 = 0$ 收缩（先验强度 $m = 5$）：
   $$S_t^{\text{shrunk}} = \frac{\sum_{c \in C_t} s_c + m \cdot s_0}{n + m}$$
5. **综合风向动量（Trend Momentum, $M_t$）与双状态机防抖**
   $$M_t = \max(0, Z_t) \cdot (0.5 + 0.5 \cdot R_t)$$
   为避免与 `lwtkit.TargetStateMachine` 源码语义冲突（已核实 `lwtkit/fsm.go:167-230`：`Success=true` 路径命中 `DegradeHighMark` 会单次直跳 `StateDegraded` 且不触发告警与 `AlertCooldown`），系统采用**双状态机解耦**：
   - **信源采集健康 FSM（直接复用 `lwtkit.TargetStateMachine`）**：每次采集成功/失败作为 `SampleResult` 喂入，原生复用 `FailThreshold=3` → `Unhealthy`（`ShouldAlert=true` + `AlertCooldown`）→ `CircuitThreshold=10` → `CircuitOpen`（抖动指数退避）→ `HalfOpen` → `Recovering` → `Healthy`；遇 `CHALLENGE_BLOCKED` 直接切换长退避（如 6h）或 `StateMaintenance` 并通知人工介入。
   - **主题风向突增 FSM（独立轻量 3 态迟滞确认机）**：`Normal` → 当 $M_t \ge \text{HighMark}(3.0)$ 且 `sample_clusters >= 3` 且 `coverage_ratio >= 0.70` 时进入 `Candidate` → 连续 $N=2$ 个评估窗口确认后跃迁 `Alerting` 并按 `AlertCooldown`（默认 6h）推送通知 → 仅当 $M_t \le \text{LowMark}(2.2)$ 时回落 `Normal`，彻底消除边界抖动与误报风暴。

### 4.2 端到端数值算例（以主题 `mcp-runtime` 为例）

假设某日采集到与 `mcp-runtime` 相关的原始条目 **42 条**，订阅信源族共 $F_{\text{total}} = 4$（`academic_arxiv`、`community_hn`、`github`、`tech_media`），过去 14 天该主题有效声量基线中位数 $\tilde{\mu} = 6.0$，$\text{MAD} = 1.5$（则 $\tilde{\sigma} = 1.4826 \times 1.5 = 2.224 > \sigma_{\min}=2.0$）：

1. **三级去重与刷屏阻尼**：
   - 42 条原始条目经 L1/L2/L3 去重后归并为 **10 个独立事件簇**：
     - 簇 #1（核心发布新闻，媒体转载 20 篇、涉及 12 个独立域名，$w=1.0$）：阻尼贡献 $\min(1 + \ln(12), 2.5) = \min(3.485, 2.5) = \mathbf{2.50}$（若不阻尼会被夸大为 20！）；
     - 簇 #2~#4（3 篇 arXiv 论文，$k_c=1, w=1.2$）：贡献 $3 \times 1.2 \times 1.0 = \mathbf{3.60}$；
     - 簇 #5~#8（4 个社区深度讨论，$k_c=2, w=1.0$）：贡献 $4 \times 1.0 \times (1 + \ln 2) = 4 \times 1.693 = \mathbf{6.77}$；
     - 簇 #9~#10（2 个 GitHub Release，$k_c=1, w=1.1$）：贡献 $2 \times 1.1 \times 1.0 = \mathbf{2.20}$。
   - **当日有效声量**：$V_t = 2.50 + 3.60 + 6.77 + 2.20 = \mathbf{15.07}$。
2. **突增指数**：$Z_t = (15.07 - 6.0) / 2.224 = \mathbf{4.08}$。
3. **跨源共振度**：4 个信源族中有 3 个满足有效共振（`tech_media`、`community_hn`、`academic_arxiv`，`github` 仅 2 条但同作者降权后计 1 不达标），$R_t = 3 / 4 = \mathbf{0.75}$。
4. **综合动量**：$M_t = 4.08 \times (0.5 + 0.5 \times 0.75) = 4.08 \times 0.875 = \mathbf{3.57} > 3.0$，且 `sample_clusters=10 >= 3`、`coverage_ratio=1.0 >= 0.70`，主题风向 FSM 进入 `Candidate` 状态；下一评估窗口再次确认后跃迁 `Alerting` 并触发通知。
5. **贝叶斯情绪收缩对比**：
   - 本例 $n = 10$ 簇情绪分之和 $\sum s_c = +5.2$，收缩后 $S_t^{\text{shrunk}} = 5.2 / (10 + 5) = \mathbf{+0.35}$（中性偏正，置信度 `high`）；
   - 对比小样本场景：若某冷门话题仅 $n = 2$ 条均为 `-1.0` 负面，未收缩为 `-1.00`（误导性极强），收缩后 $S_t^{\text{shrunk}} = -2.0 / (2 + 5) = \mathbf{-0.29}$ 且标注 `confidence: "low"`，有效防止小样本误报。

### 4.3 系统性偏差防护矩阵（建议）

| 偏差类型 | 典型失真表现 | 防护机制 | 输出契约可观测字段 |
| :--- | :--- | :--- | :--- |
| **转载与刷屏放大偏差** | 1 篇通稿被 50 家站群转载导致热度暴涨 50 倍 | L3 SimHash 聚类 + 独立域名对数阻尼封顶 $\kappa$ + 单作者/单域名每日权重上限（per-author cap） | `raw_count` vs `cluster_count` vs `effective_volume` 并列展示 |
| **小样本极端值偏差** | 2 条极端评论得出 `sentiment = -1.0` 或基线为 `0` 导致涨幅 `∞` | $\sigma_{\min}$ 鲁棒分母 + 贝叶斯收缩（$m=5$）+ `min_clusters >= 3` 告警门槛 | `confidence: "low"|"medium"|"high"`、`sample_clusters` |
| **采样断流/幸存者偏差** | 某关键源被限流或宕机，面板误判为“舆论热度骤降” | 拆分采集健康度与业务声量（遵循分册 14 状态语义拆分）；计算信源覆盖率 `coverage_ratio` | `coverage_ratio < 0.70` 时强制打标 `partial_coverage: true` 并抑制“骤降”结论 |
| **语种与时区偏差** | 英文源与中文源混合导致词频失衡；跨时区造成凌晨假波谷 | 统一 UTC 归桶 + 按语种分通道词典/分词 + 14 天滚动基线含星期周期参考 | `lang_breakdown`、`timezone: "UTC"` |
| **情绪/LLM 幻觉偏差** | 反讽、技术负面词（如 "kill process"、"zero-day fix"）被误判为负面舆论 | 技术领域停用/豁免词表 + 可选 `ai-gateway` 强制返回 JSON 结构化 `evidence_quotes`（原文摘录） | `sentiment_method: "lexicon"|"llm"`、`evidence_quotes[]` |

---

## 5. API、MCP、管理与使用契约

### 5.1 `plugin.json`（Schema v3.1 清单建议）

```json
{
  "manifestVersion": 3,
  "id": "signal-watch",
  "name": "风向哨兵",
  "category": "Monitoring",
  "version": "0.1.0",
  "description": "多源信息获取、按分类日期本地文本归档、三级增量去重与防偏差风向舆论监听微服务（原生支持平台动态 MCP）",
  "icon": "🧭",
  "profile": "Resident",
  "runtime": "native",
  "entrypoint": "signal-watch",
  "source": "package",
  "target": "container",
  "arguments": ["serve", "--listen", "127.0.0.1:{port}", "--state-dir", "{stateDir}"],
  "network": {
    "mode": "port",
    "port": 18134,
    "portEnv": "PORT",
    "portConflictPolicy": "strict",
    "authMode": "inherit"
  },
  "ingress": {
    "enabled": true,
    "scope": "standard",
    "routes": [
      {
        "name": "signal-watch-console",
        "purpose": "web",
        "match": { "path": "/", "pathType": "Prefix", "aliases": [], "headers": {} },
        "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
        "security": { "auth": "platform_session" },
        "transport": { "mode": "subpath_proxy", "bufferPolicy": "unbuffered", "activityTimeoutSeconds": 1800 },
        "rewrite": { "cookiePath": true, "location": true },
        "fallback": { "onUnauthorized": "reject_json", "onFailure": "status_code_502" }
      }
    ]
  },
  "security": {
    "allowedCallers": ["mcp", "mcp-bridge", "ui-assistant", "agents-hub", "obsidian-vault", "reference-rag"]
  },
  "supervision": { "autoRestart": true, "autoStart": false, "flappingThresholdSec": 20, "maxCrashRetries": 3 },
  "ui": { "entry": "web", "title": "风向哨兵", "icon": "🧭" },
  "archetype": { "profile": "Resident", "lifecycle": "SourceCompiled", "protocol": "Http", "language": "go" },
  "layout": { "sourceEntry": "cmd/signal-watch/main.go", "targetArtifact": "signal-watch", "storageDir": "storage", "runtimeDir": "run" },
  "build": {
    "toolchain": "go",
    "targetOs": "linux",
    "command": "CGO_ENABLED=0 go build -trimpath -ldflags \"-s -w\" -o signal-watch ./cmd/signal-watch",
    "fallbackCommand": "go build -o signal-watch ./cmd/signal-watch",
    "artifacts": ["signal-watch"],
    "watch": ["cmd/**/*.go", "internal/**/*.go", "ui/**/*"],
    "autoCompileOnSave": true,
    "timeoutSeconds": 120,
    "cleanTargets": ["signal-watch"]
  },
  "interface": {
    "protocol": "Http",
    "endpoint": "http://127.0.0.1:{port}",
    "healthEndpoint": "/health",
    "services": {
      "signal-watch-api": {
        "description": "多源信息归档检索、采集触发与风向趋势分析服务",
        "operations": ["listSources", "triggerFetch", "searchItems", "getDailyDigest", "getTrends"]
      }
    },
    "mcp": {
      "enabled": true,
      "endpoint": "/mcp",
      "transport": "streamable_http",
      "toolPrefix": "signal_",
      "tools": [
        { "name": "signal_list_sources", "description": "列出已配置信源、健康状态与采集覆盖率", "riskLevel": "Read" },
        { "name": "signal_search_items", "description": "按分类、日期范围、关键词与去重簇检索归档信息", "riskLevel": "Read" },
        { "name": "signal_get_item_detail", "description": "读取单条信息元数据、外置正文与相似簇成员", "riskLevel": "Read" },
        { "name": "signal_get_daily_digest", "description": "读取指定分类与日期的本地 Markdown 归档摘要", "riskLevel": "Read" },
        { "name": "signal_get_trends", "description": "查询主题风向指标（有效声量、Z-score、共振度、收缩情绪与置信度）", "riskLevel": "Read" },
        { "name": "signal_trigger_fetch", "description": "异步触发指定或全部信源采集，立即返回 runId（不阻塞）", "riskLevel": "Execute" },
        { "name": "signal_get_run_status", "description": "查询异步采集或索引重建任务进度与统计", "riskLevel": "Read" },
        { "name": "signal_upsert_source", "description": "新增或更新信源及适配器配置（自动执行 SSRF 与 Schema 校验）", "riskLevel": "Execute" },
        { "name": "signal_manage_topic", "description": "创建或更新风向追踪主题与告警阈值", "riskLevel": "Execute" },
        { "name": "signal_delete_source", "description": "停用或删除指定信源（保留历史本地归档文本）", "riskLevel": "Dangerous" }
      ]
    }
  },
  "probes": {
    "liveness": { "type": "HttpCheck", "url": "http://127.0.0.1:{port}/health", "timeoutSeconds": 3 },
    "readiness": { "type": "HttpCheck", "url": "http://127.0.0.1:{port}/health", "timeoutSeconds": 3 }
  },
  "resources": {
    "limits": { "cpu": "1000m", "memory": "256Mi", "pids": 64 },
    "requests": { "cpu": "50m", "memory": "32Mi" }
  }
}
```

### 5.2 HTTP REST API 契约（经 `/plugins/signal-watch/` 挂载）

| 域 | 端点 | 语义与约束 |
| :--- | :--- | :--- |
| **探针** | `GET /health` | 纯内存秒回（`<50ms`），返回 `{ status, uptimeSec, sourcesTotal, sourcesHealthy, lastFetchAt }`，禁止触发外网探测 |
| **信源管理** | `GET /api/sources`、`POST /api/sources`、`PUT /api/sources/{id}`、`DELETE /api/sources/{id}` | CRUD 均走 Schema + SSRF 校验；删除默认保留历史归档 |
| **采集执行** | `POST /api/sources/{id}/test`、`POST /api/sources/{id}/run`、`POST /api/runs/trigger` | `test` 仅试抓前 5 条不落盘（超时 10s）；`run`/`trigger` 一律返回 `202 Accepted` + `{ runId }` 异步执行 |
| **运行观测** | `GET /api/runs`、`GET /api/runs/{runId}`、`GET /api/events/stream` | SSE 500–1000ms 聚合成帧推送采集进度、风向跃迁与告警状态 |
| **归档检索** | `GET /api/items?category=&from=&to=&q=&dedupMode=cluster\|raw&limit=`、`GET /api/items/{id}`、`GET /api/archives/tree`、`GET /api/archives/daily/{category}/{date}` | 默认 `dedupMode=cluster` 隐藏重复搬运，支持一键展开同簇转载源 |
| **风向主题** | `GET /api/trends?window=24h\|7d\|14d&category=`、`GET /api/trends/{topicId}`、`POST/PUT/DELETE /api/topics` | 返回有效声量、突增 $Z_t$、共振度 $R_t$、收缩情绪 $S_t$、覆盖率与置信度 |
| **运维恢复** | `POST /api/maintenance/reindex`、`GET /api/stats` | 异步从 `{stateDir}/archives/` 重建 SQLite/FTS5 索引；返回存储占用与去重压缩比 |

### 5.3 MCP 接入契约（严格对齐宿主现状）

- **协议端点**：`GET /mcp` 返回服务元信息（对齐 `obsidian-vault`），`POST /mcp` 处理 Streamable HTTP JSON-RPC 2.0（支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`），参考 [`plugins/obsidian-vault/internal/mcp/handler.go`](../plugins/obsidian-vault/internal/mcp/handler.go#L55-L110)。
- **鉴权、超时与响应体积红线**：
  1. 对 `POST /mcp` 强制校验请求头 `X-LWT-Internal-Secret` 与环境变量 `LWT_INTERNAL_SECRET`（使用 `crypto/subtle.ConstantTimeCompare` 防时序攻击，缺失或不等返 `401`）；同时将单次入站请求体限制为 `2 MiB`（与宿主 `McpEndpoints.MaxRpcBodyBytes` 一致）；
  2. 所有工具名严格以 `signal_` 开头（匹配 `DynamicPluginMcpToolProvider.MatchesPrefix`）；
  3. 宿主 `DynamicPluginMcpToolProvider` 强制单次调用 `CallTimeout = 30s`（注意：`2 MiB` 是宿主 `/mcp` 入站请求体上限而非出站硬截断，但为保护 LLM 上下文与网关内存，插件侧主动控制单次工具出站响应 `<= 256 KiB`：列表默认 `limit=20`、正文默认截断 `<= 4 KiB` 并支持 `offset/maxChars` 分段读取）；耗时采集/重建一律走 `signal_trigger_fetch` 秒回 `runId` + `signal_get_run_status` 轮询；
  4. 工具清单同时声明在 `plugin.json`（冷备兜底，需确保 `riskLevel` 与实测一致）与 `/mcp` 实时 `tools/list`（带完整 JSON Schema）。

### 5.4 管理与使用契约（Webview 与跨插件联动）

- **Webview 控制台**：`ui.entry: "web"`（严格满足 `PLUGIN-WEBVIEW-RELATIVE-API-GATE`），纯原生 ESM + `embed.FS`；严禁 `alert()/confirm()/prompt()`，统一非阻塞 Toast；遵循 `* { box-sizing: border-box }`、`flex-wrap: wrap`、`auto-fill minmax(300px, 1fr)`；前端相对路径 API 兼容 `/plugins/signal-watch/api/*`。
  - **轮询与写操作容错规范**：异步采集/索引重建轮询统一使用 `setTimeout` 递归调度（禁用 `setInterval`）+ `inFlight` 单请求守卫 + 指数退避（`base=1500ms`、2x 增长、封顶 `12000ms`、`±20%` 抖动，推进或手动操作立即重置）；写请求携带 `requestId` 与有界超时（`15s`），遇 `502/503/504`/超时自动切入服务端任务状态对账恢复，不直接误判失败。
- **四大视图**：① 风向总览（突增榜、跨源共振、覆盖率告警条）；② 信源与适配器管理（启停、试抓预览、FSM 健康徽章）；③ 分类日期归档浏览器（树形目录、全文检索、簇折叠/展开）；④ 话题策略与通知审计。
- **跨插件联动**：
  - `notify-center`：确认态风向跃迁或信源持续故障时，经宿主标准互调接口 `POST ${LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke`（头携带 `X-LWT-Internal-Secret: ${LWT_INTERNAL_SECRET}`，`pluginId: "notify-center"`，`actionOrPath: "/api/v1/notify"`，载荷含 `dedupeKey: "signal-watch:<topicId>:<date>"`）推送通知（需在实施阶段将 `"signal-watch"` 登记至 `plugins/notify-center/plugin.json` 的 `security.allowedCallers`）；
  - `ai-gateway`（可选）：独立 Client Key 调用 `http://127.0.0.1:18096/v1/chat/completions`，按簇生成中文摘要与结构化证据情绪；不可用或超时（15s）时自动降级 0-Token 规则模式；
  - `obsidian-vault` / `reference-rag`（可选）：通过只读共享归档路径或 `/api/archives/daily/{category}/{date}` 导出当日 Markdown 简报，实现个人知识库沉淀。

---

## 6. 安全与性能设计

### 6.1 安全纵深防御（建议）

| 威胁面 | 防护措施 |
| :--- | :--- |
| **SSRF 与内网探测（最高风险）** | 自定义 `http.Transport.DialContext`：DNS 解析后校验实际连接 IP，**默认拒绝** `127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`0.0.0.0/8`、`::1`、`fc00::/7`、`fe80::/10`；限制重定向 <= 5 次且每次跳转复检 IP（防 302 绕过与 DNS Rebinding）；仅允许 `http`/`https` 协议 |
| **响应体与解压炸弹** | 单次请求 `io.LimitReader` 限制（网页 5 MiB、API 10 MiB）；gzip/deflate 解压上限 16 MiB；单次运行最多写入 500 条防磁盘撑爆 |
| **路径穿越与目录注入** | `category` 严格校验 `^[a-z0-9][a-z0-9_-]{0,31}$`，`date` 校验 `^\d{4}-\d{2}-\d{2}$`，所有归档路径经 `filepath.Clean` 并断言位于 `{stateDir}/archives/` 前缀内 |
| **外部适配器命令注入** | `external_exec` 仅允许 `{stateDir}/adapters/` 内非符号链接可执行文件，禁止 `sh -c`，不继承宿主敏感环境变量（仅透传 `PATH` 与显式白名单变量） |
| **凭据零泄露** | 第三方 API Key 仅通过 LWT `envRefs` 或加密 secrets 注入；所有日志、错误响应与 MCP 返回执行脱敏（与宿主 `ISecretScrubber` 双重兜底） |
| **采集伦理与合规** | 默认遵守 `robots.txt` 与每域名速率限制；严禁内置 CAPTCHA 破解、登录态劫持或绕过付费墙功能 |
| **Webview XSS 防御** | 外部抓取的标题、摘要、正文与 Markdown 渲染一律做 HTML 转义/白名单净化，禁止未转义 `innerHTML` |

### 6.2 性能与资源预算（建议）

- **内存、存储与 SQLite 并发治理**：Go 静态二进制常驻目标 `< 60 MiB`（硬上限 `256Mi`、`pids: 64`）；SQLite 采用**单写连接池**（`writeDB.SetMaxOpenConns(1)`）+ **独立只读连接池**（`readDB.SetMaxOpenConns(4)`，`mode=ro`），统一设置 `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA mmap_size=33554432;` 并定时执行 `PRAGMA wal_checkpoint(TRUNCATE)`，彻底避免高并发读写下的 `SQLITE_BUSY` 与 WAL 膨胀。
- **采集并发控制**：全局采集 Worker 池（默认 6 并发）+ 每域名独立令牌桶（默认 1 req/2s，arXiv 1 req/5s）+ SingleFlight 合并手工重复触发；`GET /api/stats` 的磁盘占用统计采用异步扫描 + `30s` TTL 缓存（写入/清理后显式失效），严禁轮询触发全量目录遍历。
- **延迟目标**：`/health` `< 50ms`；MCP 检索类工具 `< 300ms`；异步触发类 `< 150ms`；每日 10,000 条归档场景下 FTS5 检索 `< 100ms`，SimHash 近重复查重 `< 2ms/条`。

---

## 7. 分阶段实施路线与验收门禁

### 7.1 分阶段实施计划（建议）

| 阶段 | 交付范围 | 退出标准 |
| :--- | :--- | :--- |
| **Phase 1：骨架与归档底座** | `plugin.json`、`cmd/signal-watch`、SSRF 防护 HTTP 客户端、`web_rss`/`web_html`/`paper_arxiv` 适配器、按分类日期归档 + 三级去重 + 崩溃恢复 + SQLite WAL/FTS5 | 静态编译通过；单元测试含 `-race` 覆盖 SSRF、去重与断电半行恢复 |
| **Phase 2：开放 API、扩展协议与风向引擎** | `http_api` 适配器、`Adapter Extension Protocol v1`、风向指标引擎（$V_t/Z_t/R_t/S_t/M_t$ + 偏差防护）、`lwtkit` FSM 防抖与 `notify-center` 联动 | 算例数值单测 100% 精确匹配；小样本与断流覆盖率降级用例通过 |
| **Phase 3：MCP 与 Webview 控制台** | `/mcp` Streamable HTTP Handler（10 个 `signal_*` 工具 + `X-LWT-Internal-Secret` 校验）、纯原生 ESM 四视图控制台、可选 `ai-gateway` 摘要增强 | 宿主 `POST /mcp` 自动发现全部 `signal_*` 工具；Webview 无 404/溢出 |
| **Phase 4：门禁加固与真机验收** | 接入全仓静态门禁、增补 `SIGNAL-GATE-01~04` 契约检查、`-HotUpdatePlugin signal-watch` 零停机热更与端到端真机回归 | 全部静态门禁、竞态测试、在线 API/MCP 与 Playwright 验收全绿 |

### 7.2 验收检查清单（对齐仓库既有门禁体系）

1. **构建与竞态验证**：
   - `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o signal-watch ./cmd/signal-watch`（遵循 `REMOTE-BUILD-FIRST`，严禁引入 CGO 依赖）；
   - `go test -race ./...` 覆盖：SSRF 私有网段/302 跳转拦截、L1/L2/L3 去重、`items.jsonl` 截断恢复与 `reindex` 重建、第 4.2 节算例精确数值断言、`lwtkit` FSM 状态跃迁。
2. **仓库既有静态门禁（必须全绿）**：
   - `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`（验证 `PLUGIN-INGRESS-PURPOSE-GATE`、`PLUGIN-WEBVIEW-RELATIVE-API-GATE`、`PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE`）；
   - `node .githooks/security-gate.cjs --full`（零凭据泄露）；
   - `node scripts/verify-ui-and-agent-contracts.mjs`。
3. **在线与 MCP 真机验收（含输入、预期与失败判据）**（实施后由部署流程触发）：
   - **零停机热更**：执行 `-HotUpdatePlugin signal-watch`（或 `node scripts/hot-update-plugin.mjs --plugin signal-watch`）；**预期**：`GET /plugins/signal-watch/health` 返 `200` 且 `< 50ms`，容器内其他插件 PID 无变化；**失败判据**：探针超 `15s` 进 `Degraded`、端口 `18134` 冲突或容器重启。
   - **MCP 动态发现与鉴权**：向宿主 `POST /mcp` 发送 `tools/list` 与 `tools/call`；**预期**：自动发现全部 10 个 `signal_*` 工具，`signal_trigger_fetch` `< 150ms` 返回 `runId`，`signal_search_items` 返回体积 `<= 256 KiB`，未授权 API Key 或缺失 `X-LWT-Internal-Secret` 直连被 `401`/Fail-Closed 拒绝；**失败判据**：工具缺失、单次调用超 `30s` 超时或未授权调用放行。
   - **浏览器与归档验收**：Playwright 在 `1024/1280/1440` 三档宽度下验证 `/plugins/signal-watch/`；**预期**：零 `pageerror`、无横向溢出（`scrollWidth <= innerWidth`）、零阻塞弹窗、`items.jsonl` 与 `digest.md` 按 `{stateDir}/archives/<category>/<YYYY>/<MM>/<YYYY-MM-DD>/` 落盘且 Shadow 重建前后检索结果一致；**失败判据**：任何静态资源/相对 API 出现 `404`、出现 `SQLITE_BUSY` 或重建中断导致主索引损坏。

### 7.3 回退方案（实施与上线期）

- **触发条件**：热更后 `/health` 失败或进程崩溃循环（触发 `flappingThresholdSec`）、MCP `tools/list` 异常影响宿主发现、内存持续超 `256Mi` 限制或 `signal.db` 出现不可恢复读写错误。
- **回退操作**：
  1. **插件二进制回退**：恢复上一版本 `signal-watch` 产物并执行 `-HotUpdatePlugin signal-watch`（或直接通过插件中心停用 `signal-watch`，零影响宿主与其他插件）；
  2. **索引回退**：由于归档采用 Archive-as-Source-of-Truth，删除异常 `index/signal.db*` 后重启并触发 `POST /api/maintenance/reindex` 即可从 `{stateDir}/archives/` 无损重建；
  3. **跨插件配置回退**：若 `notify-center` 联动异常，仅需从 `plugins/notify-center/plugin.json` 的 `security.allowedCallers` 移除 `"signal-watch"` 并热更 `notify-center`。
- **恢复验证**：确认 `GET /plugins/signal-watch/health` 返 `200`（或停用状态清理干净）、宿主 `POST /mcp` 正常响应且无残留错误日志。
