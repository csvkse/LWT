# agents-hub 集成 ui-assistant 模型配置与 MCP 管理方案

> 日期：2026-12-18  
> 范围：`plugins/agents-hub`、`plugins/ui-assistant`、LWT 宿主透明互调网关（`src/LinuxWebTool.WebHost/Features/Plugins/` 与 `src/LinuxWebTool.Infrastructure/Features/Plugins/`）。  
> 性质：只读调研 + 方案设计；本文不修改业务源码。  
> 证据口径：行号来自当前工作区。明确区分「已核实事实」与「待实现契约/推断」。  
> 凭据口径：全文仅使用占位符（`https://api.example.com/v1`、`sk-proj-test-secret-key-1234567890`、`127.0.0.1`），不含任何真实密钥、令牌或线上地址。

---

## 0. 结论速览

| 维度 | 结论 |
| --- | --- |
| 推荐通信路径 | 复用并最小扩展 LWT 宿主透明互调网关 `POST /api/Plugins/Invoke`。`agents-hub` 作为调用方，用自身 `LWT_INTERNAL_SECRET` 向宿主证明插件身份；宿主校验 `security.allowedCallers` 后，剔除调用方伪造的 `X-LWT-*` 头，注入目标插件 `ui-assistant` 的 `X-LWT-Internal-Secret` 与可信 `X-LWT-Caller-Plugin: agents-hub`，代理到 `127.0.0.1:<port>/<actionOrPath>`。 |
| 为什么不是文件直写 | `ui-assistant` 的模型 Key 在 AES-256-GCM 加密库（`vault.key` + `model-secret.enc`）中，不是明文配置文件；`agents-hub` 若直接读写其状态卷会绕过 `ui-assistant` 自身的鉴权与加密边界，并制造重启/并发一致性问题。 |
| 为什么不是直连回环端口 | 端口会由宿主动态分配/避让；`ui-assistant` 的 `control.token` 位于其私有状态目录，跨插件读取违反最小权限；且无法审计插件间调用。宿主网关已是既有设计入口。 |
| 网关现状缺口 | 现有 `Invoke` 仅支持平台 JWT（`[Authorize]`），插件进程没有 JWT；HTTP 分支不注入目标插件内部密钥；`PluginInvokeRequest` 只支持 `pluginId/actionOrPath/payload`，且代理仅能发 GET 或 POST；文档中宣称的 `targetPlugin/method/params` 与 `security.allowedCallers` 均未在代码中落地。**宿主网关扩展是前置条件**。 |
| ui-assistant 侧模型接入 | 新增 `POST /api/internal/integration/model/apply`（写模型配置与 Key）、`POST /api/internal/integration/model/restore`、`POST /api/internal/integration/status`；复用现有 `store.Config`/`store.Update`/`store.SetAPIKey`/`vault`，首轮接管前在 vault 内备份原配置与 Key，停用时原子恢复。写入后下一轮会话即时生效，无需重启。 |
| ui-assistant 侧 MCP 接入 | 现状只有浏览器上报的临时动态工具元数据（`POST /api/mcp/discover`），无持久 MCP 服务器配置。新增持久化 MCP 注册表（非敏感 `mcp_servers.json` + vault 加密 `mcp-secrets`）与最小 stdlib MCP 客户端（Phase 1 支持 `stdio` 与 Streamable HTTP；`sse` 明确报不支持或 Phase 2），工具纳入现有 `mcp__` 动态工具与 R0–R4 策略、审批、审计链路，但由服务端执行而非浏览器。 |
| agents-hub 侧适配 | `ui-assistant` 作为「插件型 Agent」加入 Provider 目标、MCP 目标与 Agent 目录（`Kind: "plugin"`，不可安装/卸载）；Provider 激活/停用与 MCP 同步分流到 HTTP 适配器，不再走文件渲染/文件写入。 |
| 安全红线 | Key 只写不回显；网关与插件日志不得记录请求体中的密钥；`/api/internal/integration/*` 必须同时要求目标内部密钥 + 可信 `X-LWT-Caller-Plugin: agents-hub`（普通浏览器经 Ingress 也会获得目标内部密钥，单靠内部密钥无法区分用户流量）；保持 `ui-assistant` R0–R4 边界，管理端点不进入模型工具目录。 |

---

## 1. 现状事实与调用链核实

### 1.1 agents-hub 侧

**Agent 目录与探测（CLI 中心）**

- `plugins/agents-hub/internal/hub/agents_mgr.go:54-99` 的 `agentCatalog` 仅列 9 个 CLI（`claude/codex/opencode/cmdc/gemini/qwen/pi/kimi/agy`），条目含 `Bin/PackageManager/ConfigPath/Manageable`；没有任何插件型 Agent 抽象。
- `handleAgents`（`agents_mgr.go:145`）与 `probeAgentStatus`（`agents_mgr.go:191`）通过 `exec.LookPath`、`~/.local/bin`、CloudCLI 卷探测安装状态与版本。
- `dsh` 不走 `agentCatalog`，而是在 MCP/Provider 适配里单独硬编码检测（`hub/mcp.go:141-174` `dshInstalled`、`hub/providers.go:1187-1202`）。说明「非 CLI 的本地目标」已存在先例，但缺少统一插件适配契约。

**Provider 配置同步（文件渲染模型）**

- 支持 Agent 集合来自 `provider.DefaultTargets`（`internal/provider/provider.go:72-93`），当前为 `claude/codex/opencode/cmdc/dsh/agy`；`provider.Normalize` 通过 `DefaultTargets("/root")` 校验 Agent，且强制单个 profile 只能绑定一个 Agent（`provider.go:159-190`）。
- 渲染是「文件合并 + 原子写」：`provider.Render` 分派到各 Agent 渲染器（`provider.go:189-207`），`provider.WriteTarget` 写临时文件再 rename（`provider.go:624-655`）。
- `hub/providers.go:630-820` 的 `applyProviderLocked` 完整链路是：校验写开关/目标 → 读原文件 → 记录 `ProviderRecovery`（原文件快照）→ `provider.Render` → `WriteTarget` → 写辅助凭据文件（如 dsh `secrets.json`、codex `auth.json`、agy `env.sh`）→ 记录指纹 → 更新 `ActiveByAgent`。停用/回滚依赖 `provider-recovery.json` 与 `provider.RevertManaged`。
- Provider 密钥单独存放在 `provider-secrets.json`（`internal/store/store.go:275,309-383`，`0600`），公开接口只返回 `hasKey` 布尔值（`hub/providers.go:22-56`）。
- 目标路径解析在 `hub/providers.go:1148-1220`（`resolveTargets`）：按 `HOME`、CloudCLI 卷、`LWT_VOLUME_DSH`、`ProviderTargets` 覆盖拼出文件路径。没有 HTTP/插件目标概念。

**MCP 统一管理与分发**

- `internal/mcp/mcp.go:47-62` 的 `AgentTarget{ID,Name,ConfigPath,Format,ExtraPaths}` 全部面向本地配置文件；`DefaultTargets`（`mcp.go:155-180`）当前返回 `claude/codex/opencode/cmdc/gemini/qwen/dsh`。
- 目录/绑定/密钥分仓：非敏感 `mcp_servers.json`、密钥 `mcp_secrets.json`（`0600`，`mcp.go:70-76, 302-333`），更新时对密钥字段用 `***` 占位保留旧值（`mcp.go:371-430`）；分发归属账本 `mcp_managed.json`（`mcp.go:65-66, 494-537`）。
- `Store.Sync`（`mcp.go:659-708`）遍历目标，`desiredForAgent` 取绑定服务器，调用 `syncTarget` → `renderContent`（`mcp.go:770+`）按格式写文件；`handleSyncMCP`（`hub/mcp.go:398-450`）只在已安装 Agent 上写入（`forceAll` 可覆盖）。`handlePreviewMCP`（`hub/mcp.go:372-395`）调用 `Store.Preview` 输出脱敏文件内容。
- `mcpTargets()`（`hub/mcp.go:29-111`）在 `DefaultTargets` 基础上按 CloudCLI/dsh 卷修正路径；`mcpAgentViews`（`hub/mcp.go:121-139`）返回给前端用于分发矩阵的 Agent 列。
- 前端 MCP 管理硬编码了短标签与列头（`ui/index.html:3032-3040`），但矩阵 Agent 列来自后端 `/mcp` 的 `agents`，因此后端加入目标即可渲染；Provider 侧则使用前端硬编码 `AGENT_LABELS`（`ui/index.html:1069-1076`）与 `provider.SupportedAgents()`。

**agents-hub 插件运行时与鉴权**

- `plugin.json:14-27`：`serve --listen 127.0.0.1:{port} --volume {stateDir}`，端口 18084，`portConflictPolicy: avoid`；`ingress` 使用 `platform_session`（`plugin.json:28-59`）。
- `plugin.json:127-148` 声明 `interface.services` 操作列表，但列表仅作发现元数据，未参与鉴权或路由。
- `hub/server.go:185-204` 鉴权接受 `X-CloudCLI-Bridge-Token` / `X-Agents-Hub-Token`（`BridgeTok`）或结构合法的平台 JWT；写接口另受 `AllowWrites + confirm` 双重门禁（`hub/server.go:236-250`）。
- `cmd/agents-hub/main.go:63-78, 123-157` 生成/持久化 `control.token` 到自身卷；未读取任何其他插件密钥。
- 环境变量由宿主投影（`PluginStandardEnvBuilder.cs:101-111, 130-140, 176-206`）：`LWT_PLUGIN_ID`、`LWT_VOLUME_DIR`、`LWT_STATE_DIR`、`LWT_VOLUMES_ROOT`、`LWT_HOST_INTERNAL_URL`、`LWT_PLUGIN_PORT`、`LWT_VOLUME_<REF>` 等。`LWT_INTERNAL_SECRET` 由 `ResidentExecutionStrategy.cs:226-238` 每进程随机生成并注入，每个插件各不相同。

### 1.2 ui-assistant 侧

**配置与密钥库**

- `internal/store/store.go:24-50` 定义 `Config`：`Provider/BaseURL/Model/Temperature/MaxOutputTokens/TopP/ReasoningEffort/CustomSystemPrompt/AllowR3/AllowAutoApprove/AllowLoopbackUpstream/DisabledToolGroups/MaxSteps/RequestTimeoutSec/ToolTimeoutSec/ApprovalTimeoutSec/MaxRetries/ToolResultMaxBytes/ContextWindow/AutoCompact*/SessionIdleTTLMin/DefaultMode`。
- `DefaultConfig()` 默认 `Provider=openai-compatible`、`BaseURL=http://127.0.0.1:18096/v1`（本机 `ai-gateway`）、`Model=example-model`；`Config.Validate()`（`store.go:119-210`）强制 `Provider=="openai-compatible"`、校验 `BaseURL`（SSRF 规则）、模型非空 ≤200、数值范围，以及 `auto_approve` 需 `allowAutoApprove=true`、`disabledToolGroups` 仅 `ui|api|mcp`。
- 持久化：`config.json`（`0600`，原子写 `store.go:408-447`）；模型 Key 通过 `store.SetAPIKey`（`store.go:388-397`）加密存入 `model-secret.enc`，主密钥 `vault.key` 由 `vault.Open` 生成（`internal/vault/vault.go:32-82`，AES-256-GCM，均 `0600`）。`ConfigView` 仅返回 `hasKey`（`store.go:53-56`），不返回 Key。
- 运行时读取：每轮会话在 `internal/agent/agent.go:331-335` 读取 `Store.Config()` 与 `Store.APIKey()` 构造 Provider；`/api/models` 也在 `server.go:1796-1815` 读最新配置。**因此配置落盘后下一轮会话立即生效，无需重启进程**（当前已核实）。

**HTTP 接口与鉴权**

- 路由在 `internal/server/server.go:198-241`：`/health` 公开；`/api/*` 进入鉴权中间件。
- `authorized`（`server.go:249-275`）接受：`X-LWT-Internal-Secret` 与 `InternalSecret`（来自环境变量 `LWT_INTERNAL_SECRET`，SHA-256 + 恒定时间比较），或 `X-Control-Token` / `Authorization: Bearer <controlToken>` 与本地 `control.token` 相同。`X-LWT-Auth-User` 仅作展示/审计 actor（`server.go:323` 附近）。
- 注意：平台 Ingress 对普通登录用户的请求同样会注入 `X-LWT-Internal-Secret`（见 1.3），所以现有鉴权无法区分「平台用户经 Ingress 请求」与「插件经互调网关请求」。这是内部管理端点必须增加来源标识的根本原因。
- 现有管理接口：`GET/PUT /api/config`、`PUT /api/config/secret`（`server.go:409-495`）、`GET /api/models`（`1796`）、`POST /api/mcp/discover`（`1739`）。`PUT /api/config` 与 `/api/config/secret` 分离且非事务（分别写 `config.json` 与 vault），Key 校验仅长度 ≥8 且不含换行（`store.go:388-393`）。

**MCP 现状（关键差异）**

- 没有持久化的 MCP 服务器清单或凭据；没有服务端 MCP 客户端。
- `Engine.RegisterDynamicMCP`（`internal/agent/context.go:124-155`）只把「前端上报的工具元数据」存入内存 `dynamic[sessionID]`（或 `"*"`），风险由 `policy.ClassifyDynamicMCP` 重算（`internal/policy/catalog.go:286-310`，凭据类 R4 丢弃），最多 30 个工具（`context.go:23`）。
- 工具执行：`internal/agent/agent.go:1262-1303` 把动态别名 `mcp__<name>` 重写为 `mcp.call_tool`，按静态风险与审批矩阵裁决后，通过浏览器 `tool_request` 下发；实际 JSON-RPC 调用在宿主前端 `wwwroot/app/assistant/backend.js:224-242` 发往 `/mcp`（宿主 `Features/Mcp/Endpoints/McpEndpoints.cs:79-80` 的 `POST /mcp`）。因此当前动态 MCP 既非持久化，也不由 `ui-assistant` 服务端执行/执行任意配置的第三方 MCP 服务器。

**ui-assistant 插件清单与环境**

- `plugin.json:14-27`：`serve --listen 127.0.0.1:{port} --state-dir {stateDir}`，端口 18097，`portConflictPolicy: strict`；`ingress` 为 `subpath_proxy` + `platform_session`（`plugin.json:28-63`）。
- `plugin.json:157-219` 声明了 `configSchema`（`provider/baseUrl/model/...`），但插件代码只从 `--state-dir`（即 `LWT_STATE_DIR = <volume>/state`）读取 `config.json`；宿主 `PluginManager.Config.cs:26-120` 把平台配置写到 `<volume>/config.json` 与 `<volume>/secrets.json`，**两者并不互通**。因此不能把平台声明式配置当成 ui-assistant 的真实配置源。
- 依赖仅 stdlib（`go.mod`：`go 1.24`，无 `require`）。

### 1.3 LWT 宿主插件通信接口现状

**入口与契约**

- `PluginsController` 类级 `[Authorize]`（`PluginsController.cs:13-14`），路由 `/api/Plugins` 在 `EndpointsMapper.g.cs:466-468` 又统一 `RequireAuthorization()`。
- 发现接口：`GET /api/Plugins/Discovery`（`PluginsController.cs:512-517`），由 `PluginBroker.DiscoverServices`（`PluginBroker.cs:19-120`）扫描插件清单 `interface.services` 生成。
- 互调接口：`POST /api/Plugins/Invoke`（`PluginsController.cs:519-526`）→ `PluginManager.InvokeServiceAsync`（`PluginManager.Broker.cs:15-59`）→ `PluginBroker.InvokeServiceAsync`（`PluginBroker.cs:132-310`）。
- 实际请求模型（`PluginUniversalMatrixModels.cs:121-129`）：
  ```json
  {
    "pluginId": "ui-assistant",
    "actionOrPath": "api/internal/integration/status",
    "payload": "{...json string...}",
    "contentType": "application/json",
    "headers": {"...": "..."}
  }
  ```
  响应 `PluginInvokeResponse{Success, StatusCode, Output, Error, Payload, ContentType, DurationMs, LatencyMs, Logs}`（`PluginUniversalMatrixModels.cs:131-143`）。
- HTTP 协议分支（`PluginBroker.cs:186-214`）：
  - 目标地址 `http://127.0.0.1:{port}/{actionOrPath}`；
  - `payload` 为空时发 **GET**，非空时发 **POST**（不能发 PUT/DELETE/PATCH）；
  - 只转发 `request.Headers`，**不注入目标插件的 `X-LWT-Internal-Secret`**；
  - 也不做调用方身份校验/ACL。

**文档与实现差距（需在设计中修正）**

- `docs/plugin-development-guide/10-dynamic-discovery-and-transparent-gateway.md:90-160` 描述的 `targetPlugin/method/params/service/timeoutMs` 请求体、自动提取调用方插件 ID 校验 `security.allowedCallers`、连续 3 次失败熔断，在当前 C# 实现中均不存在；`PluginManifest` 也没有 `security` 字段（`PluginModels.cs:128-184`）。
- 现有 `Invoke` 仅对持有平台 JWT 的浏览器/前端可用；插件进程（如 agents-hub）只有自己的 `LWT_INTERNAL_SECRET`，无法通过 `[Authorize]`，即使强行传入该头也不会被识别或转发。
- Ingress 内部头清洗存在两条路径：子路径转发 `PluginSubpathProxyTransformer.cs:76-90` 无条件剔除全部 `X-LWT-*` 再注入目标内部密钥；旧式转发 `Composition/PipelineExtensions.cs:196-221` 只剔除 `X-LWT-Internal-*` 与 `X-LWT-Plugin-Id/Auth-User/Auth-Type`。若新增可信头 `X-LWT-Caller-Plugin`，必须把旧路径也收敛为「剔除全部 `X-LWT-*`」，否则可被浏览器伪造。

### 1.4 已核实事实 vs 待验证/推断

- 已核实：上述所有代码路径、鉴权方式、文件存储位置、端口与清单字段；`ProviderBroker` 不做内部密钥注入；`PluginBroker` 仅支持 GET/POST；`ui-assistant` 现有动态 MCP 是内存态 + 浏览器执行；`agents-hub` 所有配置下发均为文件写入。
- 待验证/推断：
  - 宿主 `PluginBroker` 扩展后对插件调用的延迟与并发表现（单次 HTTP 回环调用，预计 <10ms；MCP `tools/list` 取决于目标 MCP 服务器，需单独超时）。
  - `ui-assistant` 服务端 stdio MCP 进程在 Alpine 容器内的 PATH/依赖可用性（与 agents-hub 共用容器 PATH，`npx` 等依赖由镜像/插件 dependency 提供）；需在目标容器实测。
  - `agents-hub` 通过互调网关探测 `ui-assistant` 在线状态时，若 `ui-assistant` 未启动/未安装，网关返回 503/404 的精确映射需按宿主实现补齐后验证。

---

## 2. 通信方案对比与推荐决策

### 2.1 候选方案

| 方案 | 做法 | 优点 | 主要问题 |
| --- | --- | --- | --- |
| A. 静态文件/卷直写 | agents-hub 直接改 ui-assistant 状态目录的 `config.json`、`vault` 或 MCP 文件 | 无需 HTTP；看起来最快 | 破坏插件隔离与最小权限；必须读取/解密或复制 `vault.key`；与运行中内存状态/并发写竞态；无审计；ui-assistant 重启或版本升级易损坏；Key 明文跨插件边界不可接受。**否决** |
| B. 插件直连 loopback HTTP | agents-hub 通过环境变量/卷找到 ui-assistant 端口与 `control.token`，直接调用 `/api/config` | 复用现有 REST | 端口动态分配（agents-hub 端口可避让，读取环境变量只能拿到自身端口）；跨插件读 `control.token` 违反隔离；直连绕过宿主审计与统一入口；后续接入更多插件 N×M 耦合。**不作为主方案** |
| C. 宿主透明互调网关（推荐） | 扩展 `POST /api/Plugins/Invoke` 支持插件自身内部密钥认证 + ACL + 注入目标内部密钥与可信调用方头；agents-hub 只配置目标插件 ID 与路径 | 复用既有 `interface.services`/Discovery/Invoke 设计；调用方无需知道目标端口与密钥；宿主集中审计/限流/限时；符合 AGENTS.md「优先通过 `POST /api/Plugins/Invoke` 通信，严禁私下硬编码私有端口」 | 需要宿主 C# 侧一次小范围增强；需定义插件调用方认证与目标内部端点来源校验；当前网关仅 GET/POST 与字符串 payload，需要约束目标接口为 POST JSON；需补全 ACL 与文档一致性。**推荐** |
| D. 浏览器前端分别调两个插件 | agents-hub 控制台直接调用 ui-assistant `/api/config` 与 `/api/mcp/discover` | 无需宿主改造成本 | 仅刷新用户会话时生效，后台 Provider 激活/MCP 同步无法自动触发；无法做原子恢复与审计关联；浏览器需要处理 Key 二次传递；无法服务无头/自动同步。**否决为集成通道** |

### 2.2 推荐方案：LWT 透明互调网关（方案 C）

**调用链（目标状态）**

```text
agents-hub (backend, 127.0.0.1:<portA>)
  │  POST http://127.0.0.1:<LWT_HOST_INTERNAL_PORT>/api/Plugins/Invoke
  │  Header: X-LWT-Internal-Secret: <agents-hub 自己的 LWT_INTERNAL_SECRET>
  │  Body: { pluginId:"ui-assistant", actionOrPath:"api/internal/integration/model/apply",
  │          payload:"<json>", contentType:"application/json" }
  ▼
LWT 宿主 PluginManager / PluginBroker
  ├─ 解析调用方：用请求携带的内部密钥与运行中插件内部密钥表恒定时间比对，得到 callerPluginId=agents-hub
  │   （不信任调用方自报 ID；平台 JWT 请求仍走原路径）
  ├─ ACL：目标插件清单 security.allowedCallers 必须包含 callerPluginId（或平台会话放行）
  ├─ 剔除所有入站 X-LWT-* 头
  ├─ 注入目标 ui-assistant 的 X-LWT-Internal-Secret
  ├─ 注入可信 X-LWT-Caller-Plugin: agents-hub（以及 X-LWT-Plugin-Id: ui-assistant）
  ├─ 方法约束：payload 为空 → GET；非空 → POST；超时上限/响应体上限；不记录 payload
  ▼
ui-assistant (127.0.0.1:<portB>)
  └─ 校验 X-LWT-Internal-Secret == 自身 LWT_INTERNAL_SECRET
     且 X-LWT-Caller-Plugin == "agents-hub"（/api/internal/integration/* 强制）
```

**宿主网关最小改动**

1. **调用方认证**：`PluginsController.InvokeService` 当前要求平台 JWT；新增「插件内部密钥」认证分支（建议独立 `PluginInteropController` 或对该 action 手动鉴权，避免破坏 `[Authorize]`）：
   - 若请求携带 `X-LWT-Internal-Secret`，由 `PluginManager` 用运行中常驻插件内部密钥做恒定时间比对，解析出 `callerPluginId`；匹配失败返回 401，不泄漏哪一项失败。
   - 平台 JWT 请求保持 `caller=platform-session`，兼容现有 Console 反射调试。
2. **目标密钥与可信头注入**：`PluginBroker` HTTP 分支中，删除调用方传入的全部 `X-LWT-*` 头，再按目标插件 `InternalSecret` 注入 `X-LWT-Internal-Secret`；插件调用分支额外注入 `X-LWT-Caller-Plugin`。平台 JWT 调用不注入 `X-LWT-Caller-Plugin`（或值为 `platform-session`），使目标内部端点拒绝浏览器会话。
3. **ACL**：为 `PluginManifest` 增加可选 `security.allowedCallers: []string`（清单 v3 已有文档约定），在 `PluginBroker`/`PluginManager` 中强制执行；`ui-assistant` 配置为 `["agents-hub"]`；未声明时默认拒绝插件调用（平台 JWT 不受影响）。
4. **Ingress 清洗收敛**：`PipelineExtensions.cs` 旧转发路径也改为剔除全部 `X-LWT-*`，与 `PluginSubpathProxyTransformer` 一致，确保 `X-LWT-Caller-Plugin` 不可被浏览器伪造。
5. **协议约束**：保持现有 `PluginInvokeRequest` JSON 模型不扩张（KISS）；因此 ui-assistant 内部集成端点**全部使用 POST + JSON**（包括读取类），规避网关只支持 GET/POST 的现状。网关按目标路径仅允许 `api/internal/integration/*`（或由 ACL + 目标鉴权兜底），默认超时 30s（宿主 `HttpClient` 现有超时），MCP 刷新若需更长，由 ui-assistant 异步或由 agents-hub 单次较短触发后轮询状态。

**调用方（agents-hub）约束**

- 不读取 ui-assistant 的 `control.token`、状态目录或 vault；只通过网关。
- 网关调用必须有界超时（建议模型应用/状态 8s，MCP 同步 15s，健康探测 2s）并映射目标 JSON 错误码；失败不回显请求体中的 Key。
- 插件被停用/未启动时，网关返回 503/404：UI 标记 `ui-assistant` 不可达，写操作失败并保留本地状态（不得静默成功）。

---

## 3. ui-assistant 侧接口契约与数据模型

### 3.1 内部端点（仅插件互调，前缀 `/api/internal/integration/`）

所有端点：
- 方法统一 `POST`，`Content-Type: application/json`，请求/响应体上限 256 KiB。
- 鉴权：`authorized(r)` 原有规则之外，额外要求 `X-LWT-Internal-Secret` 正确 **且** `X-LWT-Caller-Plugin == "agents-hub"`。浏览器经 Ingress 的请求只能带内部密钥、不会带可信 `X-LWT-Caller-Plugin`，因此返回 `401`（错误码 `INTEROP_UNAUTHORIZED`）。这些端点不进入模型工具目录（不是 R0–R4 工具）。
- 审计：记录 `actor="plugin:agents-hub"`、动作、revision、字段名与 `keySet` 布尔，不记录 Key、MCP env/header 值；响应永不回显密钥。

#### 3.1.1 `POST /api/internal/integration/status`

请求：`{}`  
响应 `200`：
```json
{
  "ok": true,
  "plugin": "ui-assistant",
  "version": "0.1.0",
  "model": {
    "managedBy": "agents-hub",
    "provider": "openai-compatible",
    "baseUrl": "https://api.example.com/v1",
    "model": "example-model",
    "contextWindow": 128000,
    "hasKey": true,
    "revision": "sha256:..."
  },
  "mcp": {
    "managedBy": "agents-hub",
    "revision": "sha256:...",
    "serverCount": 2,
    "toolCount": 5,
    "servers": [{"id": "lwt-browser-playwright", "transport": "stdio", "status": "ready|error|unsupported_transport", "toolCount": 3, "errorCode": ""}]
  }
}
```
`model.baseUrl` 等非敏感字段可返回；绝不包含 Key、MCP env/header 值。

#### 3.1.2 `POST /api/internal/integration/model/apply`

请求：
```json
{
  "source": "agents-hub",
  "profileId": "gateway-main",
  "provider": "openai-compatible",
  "baseUrl": "https://api.example.com/v1",
  "model": "example-model",
  "contextWindow": 128000,
  "apiKey": "sk-proj-test-secret-key-1234567890",
  "clearKey": false
}
```
- `provider` 仅接受 `openai-compatible`（由 agents-hub 适配器从 `kind=openai` 映射；`anthropic/openai-responses/official_api_key` 由 agents-hub 侧直接拒绝，或本端点返回 `400 UNSUPPORTED_PROVIDER`）。
- `baseUrl/model/contextWindow` 走现有 `Config.Validate`（`store.go:119-210`）；`contextWindow` 0 表示不改；仅覆盖模型相关字段（`provider/baseUrl/model/contextWindow`），**不触碰** `allowR3/allowAutoApprove/defaultMode/disabledToolGroups/approvalTimeoutSec` 等安全策略字段。
- `apiKey` 非空时写 vault（复用 `SetAPIKey` 规则 ≥8、无换行）；为空且 `clearKey=false` 表示保持现有 Key；`clearKey=true` 清除 Key。**响应与日志不含 Key**。
- 首次将 `managedBy` 置为 `agents-hub` 前，把当前 `Config`（非敏感）与当前 `apiKey`（若存在）快照到 vault 新条目 `agents-hub-model-backup`（JSON 加密，`0600`）；记录 `managedBy` 与 `modelRevision`。
- 原子性：先在内存构造并校验完整新配置，再依次写 Key/备份/配置；任一步失败回滚已写文件与内存状态，返回原错误码。成功后更新内存 `cfg`，后续会话在 `agent.go:331-335` 自动读取新配置。
- 响应 `200`：同 `status.model`（含 `hasKey`、`revision`、`managedBy`、`applied:true`）。
- 错误码：`400 INVALID_CONFIG`（复用现有校验消息，已脱敏）、`400 UNSUPPORTED_PROVIDER`、`401 INTEROP_UNAUTHORIZED`、`409 BACKUP_FAILED`、`500 STORE_FAILED`。

#### 3.1.3 `POST /api/internal/integration/model/restore`

请求：`{"source":"agents-hub"}`  
- 仅当 `managedBy == "agents-hub"` 时有效：从 vault 读取 `agents-hub-model-backup`，恢复 `Config` 与 Key（若备份无 Key 则清除当前 Key），删除备份与 `managedBy` 标记；否则幂等返回 `200 {restored:false}`。
- 响应：`200 {ok:true, restored:true, model:{...ConfigView 非敏感字段, hasKey}}`。
- 失败不得删除备份，返回 500；可由 agents-hub 重试。

#### 3.1.4 `POST /api/internal/integration/mcp/sync`

请求：
```json
{
  "source": "agents-hub",
  "revision": "sha256:...",
  "servers": [
    {
      "id": "lwt-browser-playwright",
      "name": "LWT Browser (Playwright)",
      "description": "Playwright MCP attached to the managed Chrome CDP endpoint.",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--cdp-endpoint", "http://127.0.0.1:18093"],
      "env": {},
      "headers": {}
    },
    {
      "id": "remote-docs",
      "name": "Docs MCP",
      "transport": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": {"Authorization": "Bearer sk-proj-test-secret-key-1234567890"}
    }
  ]
}
```
- 校验：最多 64 个 server；`id` 匹配 `^[A-Za-z0-9_-]{1,64}$`；`transport ∈ {stdio,http,sse}`；`stdio` 必须有非空 `command`、无 NUL、不得包含 shell 元字符解释（按 argv 直接执行，不拼 shell）；`http/sse` 必须为 `https://` 或回环 `http://127.0.0.1|localhost`（复用/对齐 `netguard` 规则，拒绝私网非回环、链路本地与 metadata 地址）；`args/env/headers` 大小与键数量上限；总值 ≤ 256 KiB。
- 持久化：非敏感字段写 `mcp_servers.json`（`0600`，`{schemaVersion:1, source:"agents-hub", revision, servers:[{id,name,description,transport,command,args,url,secretKeys?}]}`）；`env`/`headers` 整体加密写入 vault 条目 `mcp-secrets`（JSON：`{serverId:{env:{},headers:{}}}`，`0600`）。**密钥值不落非加密文件、不回显、不写审计。**
- 幂等：若 `revision` 与当前一致且服务器集合未变，直接返回 `200 {unchanged:true}`，不重启 MCP 连接、不重新发现工具。
- 替换语义：`servers` 是 agents-hub 管理的完整快照；上次由 agents-hub 管理的条目未出现在新快照中则删除（含对应密钥）；后续若支持手工本地条目，可用 `source` 区分并保留非 `agents-hub` 条目。
- 生效：保存后关闭已删除/变更的 MCP 会话，重建/延迟连接新服务器；同步失败（例如无法连接某些服务器）不阻塞配置保存：服务级 `status`/`errorCode` 返回给调用方，具体语义见 3.2。
- 响应 `200`：
  ```json
  {
    "ok": true,
    "revision": "sha256:...",
    "unchanged": false,
    "saved": 2,
    "removed": 1,
    "servers": [{"id":"lwt-browser-playwright","status":"ready","toolCount":3,"errorCode":""}],
    "toolCount": 5
  }
  ```
- 错误码：`400 INVALID_MCP_SNAPSHOT`、`401 INTEROP_UNAUTHORIZED`、`409 REVISION_CONFLICT`（可选乐观锁）、`500 STORE_FAILED`。

#### 3.1.5 `POST /api/internal/integration/mcp/refresh` / `mcp/clear`

- `refresh`：`{"source":"agents-hub"}`，强制重新建立/探测连接并执行 `tools/list`，返回同 sync 的服务器状态与工具数量；超时单服务器 10s，总体受调用超时限制（可先返回 `refreshing` 或同步完成，建议同步完成并让 agents-hub 设 15s 超时）。
- `clear`：`{"source":"agents-hub"}`，断开并移除 agents-hub 管理的全部 MCP 服务器与密钥，返回 `{ok:true, removed:n}`。

### 3.2 持久化数据模型

| 文件/条目 | 位置 | 权限 | 内容 |
| --- | --- | --- | --- |
| `config.json` | `{stateDir}/config.json`（既有） | `0600` | 现有 `store.Config`（非敏感）+ 新增可选 `managedBy`/`modelRevision`，字段向后兼容 |
| `model-secret.enc` | 既有 vault 条目 `model-secret` | `0600` | 当前模型 Key（AES-256-GCM） |
| `agents-hub-model-backup` | vault 条目（新增） | `0600` | 首次接管前快照：`{config:Config, apiKey:string}`（加密） |
| `mcp_servers.json` | `{stateDir}/mcp_servers.json`（新增） | `0600` | 非敏感 MCP 服务器元数据 + `source/revision` |
| `mcp-secrets` | vault 条目（新增） | `0600` | `map[serverId]{env,headers}`（加密 JSON） |
| `mcp_managed` 信息 | 可合并入 `mcp_servers.json` | `0600` | 上次同步的 server ID 列表，用于删除判定 |

建议新增 `internal/integration` 包承载校验/快照/备份逻辑，使用现有 `store.Store` 的互斥锁与原子写；`internal/mcpconfig` 承载 MCP 元数据与 vault 密钥合并；保持零第三方依赖。

### 3.3 服务端 MCP 客户端与工具生效机制

新增 `plugins/ui-assistant/internal/mcpclient/`（仅 stdlib）：

```go
type Tool struct {
    Name        string
    Title       string
    Description string
    InputSchema map[string]any
}
type Client interface {
    ListTools(ctx context.Context) ([]Tool, error)
    CallTool(ctx context.Context, name string, args map[string]any) (Result, error)
    Close() error
}
```

- **stdio**：`exec.CommandContext` 直接执行 `command` + `args`（绝不经 `sh -c`）；环境从宿主 `os.Environ()` 白名单/最小集（PATH/HOME/LANG/TMPDIR）叠加服务器 `env`（敏感值来自 vault）；stdin/stdout 按 MCP stdio 换行分隔 JSON-RPC 2.0 帧；握手 `initialize`（protocolVersion 取支持值）→ `notifications/initialized` → `tools/list` / `tools/call`；单行/总响应上限 8 MiB，stderr 限量读；调用超时使用 `Config.ToolTimeoutSec`；插件退出/服务器移除时关闭并等待进程退出（超时 kill）。
- **http（Streamable HTTP）**：`POST` JSON-RPC 到服务器 `url`，带 `Mcp-Session-Id` 回传、`Accept: application/json, text/event-stream`；支持 JSON 与 SSE 响应体解析；使用 `netguard.NewSafeHTTPClient`（由配置 `allowLoopbackUpstream` 控制回环；默认允许回环以支持本机 MCP）。`headers` 每次请求附带（来自 vault）。
- **sse（legacy）**：Phase 1 在 `status` 中标记 `unsupported_transport` 并跳过（不影响其他服务器同步）；Phase 2 再实现 GET 事件流 + endpoint POST，若需要。文档明确告知用户：agents-hub 支持 `sse` 定义，但 ui-assistant Phase 1 只执行 `stdio`/`http`。
- **工具注册**：
  - 对每个已连接 MCP 服务器的 `tools/list`，生成模型可见别名 `mcp__<serverId>__<toolName>`（各段清洗为 `[A-Za-z0-9_.-]`，总长 ≤60 rune/64 字节；非法或冲突的跳过并在状态中计数）；兼容现有 `validDynamicToolName` 与 `policy.DynamicWireName`（建议以完整别名直接作为 `DynamicTool.Name`，取代对原始名再拼前缀）。
  - 风险等级由 `policy.ClassifyDynamicMCP` 对工具名重算，R4 永不暴露，标题/描述经 `RedactString` + 截断（沿用 `context.go:124-155`）；服务器提供的 schema/描述视为不可信元数据，仅作为参数 schema 参考，仍经过 `policy.ValidateArgs`（动态工具参数目前较宽松，可保持现有 schema 校验并限制对象形状）。
  - 本地注册表工具优先于浏览器上报的同名动态工具；冲突时拒绝本地别名并记录 `skipped`，避免静默覆盖。
  - 单会话动态工具上限保持 30（`context.go:23`）；超限显式返回 `skipped` 数量，不静默截断。
- **执行路径**：
  - `agent.go` 现有分支 `if strings.HasPrefix(name, policy.DynamicMCPPrefix)`（`agent.go:1262`）在进入审批前识别别名是否属于本地 MCP 注册表：
    - 命中本地：风险/审批/审计/超时/速率限制完全复用现有 `mcp.call_tool` 流程（`RiskR3` 静态 + 动态重算；`allowR3` 与审批矩阵不变），审批通过后由服务端 `mcpclient.CallTool` 执行；结果以现有 `{"untrusted":true,"ok":true,"data":...}` 包装写入 tool 消息（超限截断），不向浏览器发送 `tool_request`。
    - 未命中本地：保持现有行为（浏览器 `tool_request` 执行宿主 `/mcp`）。
  - 审计记录 `toolName=mcp.call_tool`/来源 server、参数摘要经 `policy.RedactJSON`、耗时、结果预览脱敏；不记录 env/headers。
- **生命周期**：MCP 客户端按服务器懒加载/复用；`sync` 后旧连接关闭；引擎 `onDeactivated`/关闭时统一关闭；并发上限与超时隔离，防止挂死阻塞会话。MCP 连接失败不影响模型配置与会话创建，只在工具列表/状态中体现。

### 3.4 与现有接口的兼容性

- 现有 `/api/config`、`/api/config/secret`、`/api/mcp/discover`、浏览器工具执行路径保持可用；浏览器面板仍可查看/编辑模型配置，但 `managedBy=agents-hub` 时 UI 可显示「由 Agent 配置中心托管」提示（可选，不影响契约）。
- `GET /api/status` 可选增加 `managedBy` 字段；不改变现有字段语义。
- 所有新状态均落在现有 `stateDir`，不引入新环境变量；仅复用 `LWT_INTERNAL_SECRET` 与新增可信头。

---

## 4. agents-hub 侧适配器契约

### 4.1 Agent 注册与探测（插件型 Agent）

新增常量/元数据：
- `provider.AgentUIAssistant = "ui-assistant"`；`provider.AgentSpec` 或等价映射声明 `Kind: "plugin"`、`Description: "前端 UI 通用助手（LWT 插件）"`、`Capabilities: ["model-provider", "mcp"]`、`Manageable: false`。
- `SupportedAgents()` 返回集合包含 `ui-assistant`（Provider 表单可用）；文件渲染相关函数（`DefaultTargets`/`ReadTarget`/`WriteTarget`/`Render` 等）**不得**包含插件 Agent，或对插件 Agent 返回 `ErrPluginAgent`，以防文件回退路径误写。
- `provider.Normalize` 对 `ui-assistant` 的额外规则：
  - 仅允许 `type == "custom"`（或空默认 custom），`kind == "openai"`；拒绝 `anthropic`、`openai-responses`、`official_api_key`；`keyEnv` 必须为空；`smallModel` 可忽略或拒绝（建议拒绝非空，避免静默丢字段）。
  - `baseUrl` 需为 `http://` 或 `https://`（具体 SSRF 由 ui-assistant `Config.Validate` 最终裁决；agents-hub 侧给出同规则预检或把错误透传）。
  - `contextWindow` 若为 0 不发送；非 0 允许 4096–2000000（对齐 ui-assistant 校验）。
- Agent 目录（`hub/agents_mgr.go`）：
  - `AgentDefinition`/`AgentStatus` 增加 `Kind string`（`"cli"|"plugin"`，缺省 `cli` 保持兼容）与可选 `Source` 约定。
  - 新增插件型条目 `{ID:"ui-assistant", Name:"前端 UI 通用助手", Kind:"plugin", Manageable:false, Description:"由 ui-assistant 插件托管的模型与 MCP 目标"}`；`probeAgentStatus` 对 `Kind=="plugin"` 不执行 `exec.LookPath`，改调用互调网关健康探测（见 4.2），成功即 `installed=true`、`source="plugin"`、`version` 取响应 `version`（若取不到显示 `—`）；失败 `installed=false` 并记录原因在 `description`/`source` 或新增 `statusError`。
  - `handleAgentInstall/Update/Uninstall` 对 `Manageable=false` 已有拒绝路径（`agents_mgr.go:309-...`），插件条目保持不可安装/卸载；前端隐藏或禁用按钮并显示「插件 Agent」标签。
  - `agent-capability`：Provider `SupportedAgents` 与 MCP `mcpTargets` 均包含 `ui-assistant`；`/agents` 目录将其展示为已安装/未安装（在线/离线）。

### 4.2 互调客户端（agents-hub → LWT 网关）

新增 `plugins/agents-hub/internal/interop/client.go`（零第三方依赖）：

```go
type Client struct {
    BaseURL string        // 默认 LWT_HOST_INTERNAL_URL，回退 http://127.0.0.1:<LWT_HOST_INTERNAL_PORT>
    Secret  string        // 自身 LWT_INTERNAL_SECRET
    HTTP    *http.Client
}
func (c *Client) Invoke(ctx context.Context, targetPlugin, actionOrPath string, payload any) (Result, error)
```

- 读取自身环境变量：`LWT_INTERNAL_SECRET`（调用方身份证明）、`LWT_HOST_INTERNAL_URL`（标准投影 `PluginStandardEnvBuilder.cs:167-175`）。缺失时返回明确错误 `INTEROP_NOT_CONFIGURED`（UI 提示宿主不支持互调或插件以开发模式裸跑）。
- 请求：`POST {BaseURL}/api/Plugins/Invoke`，头 `Content-Type: application/json`、`X-LWT-Internal-Secret: <self secret>`；体为 `{pluginId:"ui-assistant", actionOrPath:"api/internal/integration/...", payload:"<json string>", contentType:"application/json"}`。
  - 所有业务动作使用 POST（宿主 Broker 只支持 GET/POST；内部端点路径带动作，如 `model/apply`、`model/restore`、`mcp/sync`、`mcp/refresh`、`mcp/clear`、`status`）。
- 解析 `PluginInvokeResponse`：非 2xx 或 `success=false` 时尽量解析 `output` 中的 `{"error":{"code","message"}}` 结构并映射为 `IntegrationError{Code, Message, Status}`；不得把含 Key 的请求体写入日志/错误。
- 超时：状态/健康 2s，Provider 应用/恢复 8s，MCP sync/refresh 15s（`http.Client` 按调用传 context）；响应大小上限 1 MiB；连接仅回环。
- 通用方法：`Status(ctx)`、`ApplyModel(ctx, payload)`、`RestoreModel(ctx)`、`SyncMCP(ctx, snapshot)`、`RefreshMCP(ctx)`、`ClearMCP(ctx)`。

### 4.3 Provider 同步适配器

- **预览**（`POST /providers/{id}/preview`）：若目标包含 `ui-assistant`，不调用 `provider.Render`；输出统一 `rendered` 结构：
  ```json
  {"agent":"ui-assistant","path":"plugin:ui-assistant/api/internal/integration/model","content":"{\n  \"provider\": \"openai-compatible\",\n  \"baseUrl\": \"https://api.example.com/v1\",\n  \"model\": \"example-model\",\n  \"contextWindow\": 128000,\n  \"apiKey\": \"***\"\n}"}
  ```
  Key 仅以 `***` 出现；无 Key 时显式提示将保留已存 Key（或未配置）。预览只读本地 profile/secrets，不要求 ui-assistant 在线；也可额外返回在线状态提示。
- **应用/激活**（`applyProviderLocked` 前置分支）：
  - 条件：`agent == ui-assistant`；仍要求 `cfg.AllowWrites`、单目标 profile、`confirm=true`、`accountRecoveryPending` 不适用。
  - 读取 `provider-secrets.json` 中该 profile 的 Key（为空可发送空/不发送 `apiKey`，由 ui-assistant 保留现有 Key；若 ui-assistant 也无 Key，成功但返回 `hasKey:false` 供 UI 警告）。
  - 调用 `interop.ApplyModel`，payload：`source:"agents-hub"`, `profileId`, `provider:"openai-compatible"`, `baseUrl`, `model`, `contextWindow`（>0 才带）, `apiKey`（非空才带）, `clearKey:false`。
  - 成功：更新 `ActiveByAgent[agent]=id` 并保存 settings，审计 `provider-activate`（记录 `profileId/model/keySet`，不记 Key）；返回 `{agent, path:"plugin:ui-assistant", registeredOnly:false, applied:{...ui-assistant 非敏感视图}}`。
  - 失败：不修改本地 settings/ActiveByAgent；返回 `502/409` 映射的 `IntegrationError`，并清理可能的临时状态。
  - **不写** `ProviderRecovery` 文件快照（无本地文件）；ui-assistant 自身负责备份/恢复。
  - 活跃 profile 编辑（`handlePutProvider` 中 active 重放）：先保存新 settings/secret，再调用 Apply；全部成功才提交内存状态；若 Apply 失败回滚 settings 与 secret 到旧值，并保持旧 active（ui-assistant apply 端点本身原子，不产生半状态）。若 Apply 成功但本地 settings 保存失败，则用旧 profile+旧 Key 再调一次 Apply 回滚（旧 Key 来自本地 secrets 已读取）。
  - 停用/删除：`handleProviderDeactivate` 分支 `agent == ui-assistant` 调用 `interop.RestoreModel`；成功后清空 `ActiveByAgent[agent]` 并保存；失败则保持 active 并返回错误，可重试。删除活跃 profile 已由 `PROVIDER_ACTIVE` 拦截。
- **Provider 测试**：`POST /providers/{id}/test` 对 `ui-assistant` 可沿用现有上游探测（验证 BaseURL/Key 可用），或调用 ui-assistant `/api/models` 走其受管 Key（更贴近真实链路）；建议复用现有探测逻辑并在插件不可达时给出明确提示；具体实现时以现有 `handleProviderTest` 分支为准，不改变其他 Agent 行为。
- **Agent 默认配置/文件编辑器**：
  - 注册 `uiAssistantDefaultsAdapter`（`internal/provider/defaults.go`）：`AgentID()="ui-assistant"`、`Schema()` 返回空（模型与 MCP 通过专门页面管理）、`Read` 返回只读摘要（可选调用 interop status，失败返回空 map）、`Apply` 返回明确错误「由 ui-assistant 插件托管，请在模型 Provider / MCP 页面修改」、`TargetPaths` 返回 `[]string{"plugin:ui-assistant"}`。
  - `allowedAgentConfigFiles` 不得把 `plugin:` 当文件路径；对 `ui-assistant` 返回空列表或专门错误，前端隐藏「高级配置文件编辑」。

### 4.4 MCP 矩阵分发适配器

- `hub/mcp.go`：
  - `mcpTargets()` 追加 `mcp.AgentTarget{ID:"ui-assistant", Name:"前端 UI 通用助手", ConfigPath:"plugin:ui-assistant/api/internal/integration/mcp/sync", Format:"plugin:ui-assistant"}`（放在 `DefaultTargets` 之后，不受 CloudCLI/dsh 路径覆盖影响）。`mcpTargets` 仍用于绑定校验与矩阵列展示。
  - `mcpAgentViews` 的 `Installed` 对 `ui-assistant` 使用 4.1 的插件探测（缓存 TTL 沿用 60s，健康探测 2s）；`ConfigPath` 显示 `plugin:ui-assistant`。
  - `handlePutMCPBindings` 无需改逻辑，`knownAgents` 自动包含 `ui-assistant`。
  - `handlePreviewMCP`：识别 `Format=="plugin:ui-assistant"` 时，从目录加载绑定该 Agent 的服务器（`LoadWithSecrets` 后按绑定过滤），生成不落盘、脱敏的 JSON 快照文本（`env/headers` 敏感键替换 `***`，含目标路径 `plugin:ui-assistant`、format 标识），返回 `{ok,agent,path,format,content}`；不展示本地文件路径。
  - `handleSyncMCP`：将 `targets` 分区：
    - 文件型：继续 `st.Sync(fileTargets, installed, forceAll)`。
    - `ui-assistant`：若未安装且 `!forceAll` → `SyncResult{Agent:"ui-assistant", Path:"plugin:ui-assistant", Status:"skipped", Error:"agent is not installed"}`；否则从 `LoadWithSecrets` + `bindings` 构造 `desiredForAgent("ui-assistant")`，生成规范 JSON（server 顺序按 id 排序、固定字段顺序）并计算 `revision = "sha256:"+hex(sha256(canonicalJSON))`（不含密钥明文？revision 可包含全部字段哈希但只作为摘要，不得反推；建议对含密钥快照哈希并只在内存使用），调用 `interop.SyncMCP(ctx, snapshot)`：
      - 成功：`SyncResult{Status:"synced", Written:服务器 ID 列表, Removed:上次 managed 中消失的 ID}`；更新 `mcp_managed.json` 中 `ui-assistant` 的受管列表（扩展 `mcp.Store` 暴露受管读写或新增 `SetManaged`）；审计 `mcp-sync`（不记录密钥）。
      - 失败：`SyncResult{Status:"error", Error:...}`，不更新 managed 账本（保持下次重试可识别差异）。
  - 删除服务器 / 改绑后的同步：下次 `POST /mcp/sync` 空快照会触发 ui-assistant `removed`；删除服务器本身已由 `DeleteServer` 删除目录/密钥/绑定（`mcp.go:465-492`）。
  - `Store.Sync` 内对 `plugin:` 格式加防御：若未分区直接调用，返回错误「plugin target requires HTTP sync adapter」，避免误走 `renderContent`/`writeAtomic`。
- 兼容：现有 `dsh`/`claude` 等文件同步完全不变；`forceAll` 行为对齐现有语义（只对已有目标生效）。

### 4.5 前端（`plugins/agents-hub/ui/index.html`）适配

- `AGENT_LABELS` 增加 `'ui-assistant': '前端 UI 通用助手'`；Agent 导航自动出现（`renderAgentNav` 遍历 labels）。
- 目标路径展示：`state.targets["ui-assistant"]` 取后端返回的 `plugin://ui-assistant` 或 `plugin:ui-assistant`（在 `handleProviders` 的 `targets` 中补充展示值，或前端对 `ui-assistant` 直接显示「LWT 插件（互调网关）」）。
- Provider 表单：
  - 当 `state.selectedAgent === 'ui-assistant'`：`p-type` 固定/仅显示 `custom`；`p-kind` 固定 `openai`（禁止 `anthropic`/`openai-responses`）；隐藏 `field-smallmodel`、`field-keyenv`、官方 Key 提示；`p-ctx` 保留并说明映射 `contextWindow`；BaseURL 提示支持 `https://` 或本机 `http://127.0.0.1:*`（ai-gateway）。
  - 保存前校验空/非法字段，避免把不支持字段提交到后端触发 400。
  - 停用/应用/测试按钮沿用现有流程；收到插件不可达错误时 toast 明确提示「ui-assistant 未运行/不可达」。
- Agent 目录卡片（`renderAgentsCatalog`，`ui/index.html:2524+`）：对 `kind === 'plugin'` 显示「插件」标签与来源说明，隐藏/禁用安装、更新、卸载按钮；显示在线/离线状态。
- Agent 默认策略与高级配置：`ui-assistant` 无 defaults schema 时隐藏保存按钮；隐藏/禁用「高级配置」文件编辑入口（或展示只读说明）。
- MCP：`MCP_AGENT_LABELS`（`ui/index.html:3032-3038`）与 `MCP_AGENT_SHORT_LABELS` 增加 `ui-assistant: 'UI 助手'`；矩阵列、批量栏、预览、receipt 均自动使用后端 `agents` 与 `results`；预览 `format` 显示 `plugin:ui-assistant`；同步结果 `path` 展示 `plugin:ui-assistant`。

### 4.6 数据与配置契约（agents-hub 存储）

- Provider：继续使用 `settings.json` 的 `Providers[].Agents=["ui-assistant"]` 与 `ActiveByAgent["ui-assistant"]`；密钥仍在 `provider-secrets.json`。不需要新表。
- MCP：继续使用 `mcp/mcp_servers.json`、`mcp/mcp_secrets.json`、`mcp/mcp_managed.json`；`mcp_managed.json` 新增 `"ui-assistant": ["serverId"...]` 记录上次成功同步集合，用于生成 `removed` 与检测偏差。
- 可选审计：`audit.json` 记录 `provider-activate/provider-deactivate/mcp-sync` 结果；不落任何 Key/env/header 值。

---

## 5. 精确文件改动清单

### 5.1 LWT 宿主侧（前置条件，独立 PR/变更）

| 文件 | 改动 |
| --- | --- |
| `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs` | `PluginManifest` 增加可选 `Security`（`PluginSecuritySpec`：`AllowedCallers []string`）并加入 `PluginJsonContext` / `AppJsonSerializerContext` 序列化声明（若需要）。 |
| `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginUniversalMatrixModels.cs` | 可选新增 `CallerPluginId`/`AuthMode` 字段到内部上下文（不改变现有 `PluginInvokeRequest` 外部 JSON 兼容性）；或保持请求模型不变，由控制器解析调用方后传递。 |
| `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.Broker.cs` | 解析 `X-LWT-Internal-Secret` → 遍历运行中常驻插件 `GetInternalSecret` 恒定时间比对得到 `callerPluginId`；新增 `InvokeServiceAsync` 重载接收 caller；校验 `manifest.Security.AllowedCallers`；调用 Broker 时传入目标内部密钥与 caller。 |
| `src/LinuxWebTool.Infrastructure/Features/Plugins/Broker/PluginBroker.cs` | HTTP 分支：剔除入站 `X-LWT-*` 头；注入目标 `X-LWT-Internal-Secret`；插件调用时注入 `X-LWT-Caller-Plugin` 与 `X-LWT-Caller-Auth: plugin`（或等价）；保留 GET/POST 判定与响应包装；增加响应体大小/超时保护、未知/未运行目标 503/404 映射、不记录请求体。 |
| `src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs` | `POST Invoke` 支持平台 JWT 与插件内部密钥二选一鉴权（可拆分独立 action/controller，避免弱化现有 `[Authorize]`）；校验请求体大小；对非平台 JWT 调用限制目标路径白名单（仅 `api/internal/integration/`）或交由 ACL+目标校验。 |
| `src/LinuxWebTool.Infrastructure/Features/Plugins/Strategies/ResidentExecutionStrategy.cs` | 保持不变（`LWT_INTERNAL_SECRET` 生成/注入已满足）；必要时暴露枚举运行中插件及密钥的线程安全方法供调用方解析。 |
| `src/LinuxWebTool.WebHost/Composition/PipelineExtensions.cs` | 旧式转发路径（196-221 行）改为剔除全部 `X-LWT-*` 头，与 `PluginSubpathProxyTransformer` 一致，阻断伪造 `X-LWT-Caller-Plugin`。 |
| `tests/LinuxWebTool.UnitTests/PluginUniversalMatrixAndBrokerTests.cs`（或新增测试文件） | 新增插件调用方鉴权、ACL 拒绝、`X-LWT-*` 清洗、目标内部密钥注入、GET/POST 分派、错误映射测试。 |
| `docs/plugin-development-guide/10-dynamic-discovery-and-transparent-gateway.md` | 修正请求模型与 ACL 说明，使其与实现一致（当前文档与实际契约不一致）。 |

### 5.2 ui-assistant 侧（`plugins/ui-assistant/`）

| 文件 | 改动 |
| --- | --- |
| `plugin.json` | 增加 `security.allowedCallers: ["agents-hub"]`（或按宿主最终字段名）；可选在 `interface.services.operations` 列出集成操作；明确 `configSchema` 非真实配置源（保留兼容或后续清理）。 |
| `internal/server/server.go` | 注册 `POST /api/internal/integration/status`、`model/apply`、`model/restore`、`mcp/sync`、`mcp/refresh`、`mcp/clear`；新增专用鉴权包装（内部密钥 + 可信 `X-LWT-Caller-Plugin=agents-hub`）；错误码/响应封装/脱敏日志。 |
| `internal/integration/handler.go`（新增） | 上述端点实现：请求校验、模型配置 apply/restore 事务、首次备份/恢复、MCP 快照保存/差异/清除、审计、revision 幂等。 |
| `internal/store/store.go` | 新增集成元数据读写（`managedBy/modelRevision` 与 MCP 非敏感注册表 `mcp_servers.json`），复用互斥锁/原子写（`writeJSONAtomic`）；新增备份/恢复所需快照辅助（不暴露原始 vault 密文）。 |
| `internal/vault/vault.go` | 复用现有 `Set/Get/Delete/Has`；无需算法改动（若需列举/删除确定条目可补简单方法）。 |
| `internal/mcpconfig/store.go`（新增） | MCP 服务器校验、规范化、revision 计算、`mcp-secrets` vault 合并、受管集合替换/清理、模型快照辅助。 |
| `internal/mcpclient/`（新增：`client.go`、`stdio.go`、`http.go`、`schema.go`） | 最小 stdlib MCP 客户端（JSON-RPC 2.0、initialize/tools/list/tools/call、进程与超时管理、响应上限、错误脱敏）；`sse` 明确报不支持（Phase 1）。 |
| `internal/agent/agent.go` / `internal/agent/context.go` | 工具列表合并本地 MCP 注册表工具；动态别名解析区分本地/浏览器；本地工具走服务端执行分支（审批/风险/审计/超时复用）；工具变更/断开清理；保持 R4/上限/untagged 处理。 |
| `internal/policy/catalog.go` | 原则上不改；确认动态命名与风险分类可复用（如需长度规则配合微调 `DynamicWireName`，保持现有测试通过）。 |
| `internal/server/server_test.go` / 新增 `internal/integration/*_test.go` / `internal/mcpclient/*_test.go` | 覆盖鉴权（缺 caller 头/错误源）、模型 apply/restore 原子性与 Key 不回显、MCP 快照校验/幂等/密钥隔离、工具注册与 R4 过滤、stdio/http 客户端握手与工具调用、策略审批。 |
| `PROTOCOL.md` | 记录新增内部端点与鉴权差异、MCP 持久化语义与 Phase 1 传输支持范围。 |

### 5.3 agents-hub 侧（`plugins/agents-hub/`）

| 文件 | 改动 |
| --- | --- |
| `internal/interop/client.go`（新增） | LWT 网关客户端：环境变量、认证头、JSON 信封、超时/大小限制、错误映射、状态/模型/MCP 方法；不日志请求体。 |
| `internal/provider/provider.go` | 新增 `AgentUIAssistant` 常量与插件 Agent 元数据；`Normalize` 接受 `ui-assistant` 并强制 `openai`/`custom`、拒绝不支持字段；文件渲染函数对插件 Agent 返回明确错误；`SupportedAgents` 包含插件 Agent（或新增 `FileAgents`/`PluginAgents` 区分）。 |
| `internal/provider/defaults.go` | 注册 `uiAssistantDefaultsAdapter`（只读摘要/空 schema/Apply 拒绝/虚拟 TargetPaths）。 |
| `internal/hub/providers.go` | `applyProviderLocked`/`handleProviderPreview`/`handleProviderActivate`/`handleProviderDeactivate`/`handlePutProvider` 活跃编辑回滚分支接入 `interop`；`resolveTargets` 等文件路径函数排除插件 Agent；`handleProviders` 的 `targets` 补充虚拟路径或元数据；`handleProviderTest` 处理插件目标提示；不将插件 Agent 写入 `ProviderRecovery` 文件快照。 |
| `internal/hub/agents_mgr.go` | `AgentDefinition`/`AgentStatus` 增加 `Kind`；新增 `ui-assistant` 插件条目；`probeAgentStatus` 对插件类型走互调健康探测；`handleAgentAction` 拒绝不可管理插件；缓存失效沿用现有逻辑。 |
| `internal/hub/mcp.go` | `mcpTargets` 加入 `ui-assistant`（`Format: "plugin:ui-assistant"`）；`mcpAgentViews` 插件在线状态；`handlePreviewMCP` 插件快照脱敏输出；`handleSyncMCP` 分区并调用 interop、更新 managed 账本；`handlePutMCPBindings` 自动支持新目标（确认 knownAgents）。 |
| `internal/mcp/mcp.go` | `Store` 暴露受管读写（`LoadManaged`/新增 `SetManaged` 或 `RecordManaged`）与按 Agent 取期望服务器（导出 `DesiredForAgent` 或复用 `LoadWithSecrets` + 绑定过滤）；`Sync`/`renderContent` 对插件格式防御性拒绝（或分区由 hub 保证）。 |
| `internal/hub/server.go` | 无强制改动；可选启动时探测插件 Agent 能力并纳入缓存、健康接口保持公开。 |
| `plugin.json` | 可选：`interface.services.operations` 更新（声明插件集成能力/说明）；无需新增卷引用（不共享前端插件状态）。 |
| `ui/index.html` | Agent 标签与插件型 Agent 渲染、Provider 表单字段/枚举限制与提示、隐藏文件编辑器/默认策略保存、MCP 标签与预览/同步结果文案适配。 |
| 测试：`internal/hub/*_test.go`、`internal/provider/*_test.go`、`internal/mcp/*_test.go`、新增 `internal/interop/client_test.go` | 假宿主网关 httptest 覆盖：Provider apply/restore 调用与回滚、密钥不落日志/响应、MCP 快照生成与 revision、绑定/预览脱敏、插件探测、Agent 目录 kind、MCP 同步分区与失败不改账本。 |

---

## 6. 安全边界、可测验收标准与回退方式

### 6.1 安全边界

1. **凭据不回显/不落明文**
   - `ui-assistant` 模型 Key 仅在 vault（`model-secret.enc`）与备份条目（加密）中存在；接口响应只返回 `hasKey`；错误统一 `policy.RedactString`。
   - `agents-hub` 继续将 Provider Key 存于 `provider-secrets.json`（`0600`）；预览/激活响应/日志只出现 `***` 或布尔值。
   - MCP `env/headers` 敏感键在 `agents-hub` 归入 `mcp_secrets.json`；同步到 `ui-assistant` 后只存于 vault `mcp-secrets`；`mcp_servers.json` 不含密钥值；两端日志、审计、错误、SSE 事件不得包含密钥。
   - 宿主网关不打印请求体/响应体中的敏感字段；只记录调用方、目标、路径、状态码、耗时。
2. **插件间认证与最小权限**
   - 仅可信宿主可注入目标 `X-LWT-Internal-Secret`；调用方不得提供/覆盖 `X-LWT-*`（Broker 与两条 Ingress 路径均剥离全部 `X-LWT-*`）。
   - 调用方身份由宿主用内部密钥解析，不信任自报头；`ui-assistant` 清单 `allowedCallers` 仅允许 `agents-hub`。
   - `/api/internal/integration/*` 要求目标内部密钥 + `X-LWT-Caller-Plugin=agents-hub` 双条件；平台登录用户即使经 Ingress 持有内部密钥也无法访问这些端点（浏览器面板仍走原有 `/api/config` 等用户态接口，行为不变）。
   - agents-hub 不访问 ui-assistant 状态卷/vault/`control.token`；ui-assistant 不访问 agents-hub 文件。
3. **接入特权端点不扩大模型能力**
   - 内部管理端点不是工具，不进入 `policy.Catalog`，模型无法调用；MCP 工具仍走既有 R0–R4：R4 过滤，R3 需 `allowR3` 与审批，`auto_approve` 规则不变，结果始终标记 `untrusted:true` 并以截断/脱敏回填。
   - MCP 服务器配置只接受 agents-hub 认证快照；stdio 以 argv 直接执行（无 shell），环境变量取最小集 + 声明值；http/sse 受 SSRF 规则约束（默认仅 https 公网与回环 http）；超时与输出上限强制。
   - 模型 Key 写入 `ui-assistant` 后仅由出站请求 `Authorization` 使用；`baseUrl` 仍受 `netguard` 限制，防止把 Key 发送到任意私网/metadata 地址。
4. **一致性与故障边界**
   - 模型 apply/restore 与 MCP 快照写入均原子（先校验后写，失败回滚/不改内存）；`agents-hub` 仅在调用成功后更新 `ActiveByAgent` / managed 账本，失败不伪造成功。
   - `ui-assistant` 停止/未安装时，agents-hub 显示不可达并阻止写操作；只读列表仍可用。
   - 审计保留操作者/目标/revision/结果，不保留秘密；`agents-hub` 仍然 `AllowWrites + confirm` 双重门禁。

### 6.2 可测验收标准（建议用例）

**A. 宿主网关（C# 单元/集成）**
1. 插件携带自身 `LWT_INTERNAL_SECRET` 调 `POST /api/Plugins/Invoke` → 200；密钥错误/缺失且无 JWT → 401。
2. 目标清单 `allowedCallers` 不含调用方 → 403；平台 JWT 调用保持既有行为。
3. 代理请求到目标后，目标收到的 `X-LWT-Internal-Secret` 等于目标自身密钥；调用方传入的伪造 `X-LWT-Caller-Plugin`/`X-LWT-Internal-Secret` 被剥离并被宿主可信值覆盖。
4. 旧式 Ingress 与子路径 Ingress 都剥离浏览器伪造的全部 `X-LWT-*` 头；浏览器访问 `/api/internal/integration/*` 返回 401。
5. `payload` 空 → GET、非空 → POST；目标未运行返回 503/错误映射；响应超时/超大按上限拒绝。

**B. ui-assistant（Go 测试 + 在线）**
1. 无/错 `X-LWT-Caller-Plugin` 或内部密钥时，所有 `/api/internal/integration/*` 返回 401；正确调用方返回 200。
2. `model/apply`：成功返回 `hasKey:true`，响应体/日志不含 Key；`GET /api/config` 仍只含 `hasKey`；非法 `baseUrl`/`model`/`provider` 返回 400 且原配置/Key 未变；`model/restore` 恢复首次接管前配置与 Key（含原有无 Key 情况）且幂等。
3. 模型配置生效：apply 后新建/继续会话（无需重启）使用新 BaseURL/model/Key；`/api/models` 反映新配置；已有会话下一轮读取新配置（对应 `agent.go:331-335`）。
4. `mcp/sync`：保存后 `mcp_servers.json` 无密钥明文、vault 有加密条目；同 revision 再次同步返回 `unchanged:true`；删除绑定后同步从状态与工具目录消失（含密钥清理）；超过上限/非法 ID/非法 URL 拒绝且不破坏旧状态。
5. MCP 工具生效：mock stdio/http MCP 服务器（测试夹具）`tools/list` 注册为 `mcp__...`；R4 工具不出现；R3 在 `allowR3=false` 拒绝、`allowR3=true` 需审批；审批通过后服务端执行并回填 `untrusted:true`；`disabledToolGroups=["mcp"]` 禁用；审计脱敏。
6. 浏览器既有动态 `/api/mcp/discover` 路径与宿主 `/mcp` 浏览器执行不被破坏；旧测试全部通过。
7. `go -C plugins/ui-assistant test ./...` 全部通过（含新增测试）。

**C. agents-hub（Go 测试 + 在线）**
1. `/agents` 返回 `ui-assistant` 插件条目（在线/离线状态正确，无安装/更新/卸载操作）；`/mcp` 的 `agents` 含 `ui-assistant`。
2. Provider：`PUT /providers/{id}` 允许 `ui-assistant` + `kind=openai`，拒绝 `anthropic`/`openai-responses`/`official_api_key`；`POST /providers/{id}/preview` 返回脱敏 `plugin:` 内容，不含 Key；`activate` 调用互调网关并在成功后才置 `ActiveByAgent`；网关失败/目标离线时不改本地状态；活跃编辑失败回滚旧值；`deactivate` 调用 `model/restore`，失败保持 active。
3. MCP：绑定矩阵可勾选 `ui-assistant`；`preview` 返回脱敏 JSON 快照；`sync` 对已安装/在线目标调用 `mcp/sync`，未安装且非 `forceAll` 返回 `skipped`；成功后 `mcp_managed.json` 记录该 Agent，失败不更新；取消绑定后再次同步触发删除；文件型 Agent 同步结果不回归。
4. 鉴权/写门禁：未开启 `AllowWrites` 时所有集成写操作仍被拒绝并返回清晰错误。
5. 回归：`go -C plugins/agents-hub test ./...`（含新增 interop/适配测试）。

**D. 在线联调与回归门禁**
- 目标环境（Dev/ProdForDev）确认两插件在 5271/5272 环境可互通：`curl` 通过宿主网关或浏览器控制台：
  - 配置一个指向本机 `ai-gateway` 的 `ui-assistant` Provider，应用后 `ui-assistant` 页面与 `/api/config` 显示新 `baseUrl/model` 且 `hasKey:true`；
  - MCP 绑定内置 Playwright/DevTools 预设到 `ui-assistant` 并同步，状态显示工具数，会话中可列出工具（ approvals 流程正常）；
  - 检查两端容器日志与审计无 Key/secret 明文。
- 现有门禁：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs`（若改前端）；`pwsh -File scripts/accept-live.ps1 -Target Dev -DryRun` 等与改动范围匹配执行。

### 6.3 回退方式

1. **代码回退（推荐，按变更单元）**
   - 宿主网关增强与 ui-assistant 内部端点/适配器分别独立提交；回退按顺序：
     a. 回退 agents-hub 适配器/UI（`interop`、Provider/MCP 插件分支），恢复仅 CLI/文件 Agent 行为；
     b. 回退 ui-assistant 内部端点与 MCP 客户端（插件恢复原有 `/api/config`、`/api/mcp/discover`）；
     c. 回退宿主网关变更（恢复 `Invoke` 仅平台 JWT 与不注密钥行为）。
   - 因新增端点/字段均为可选扩展，回退单侧不会破坏另一侧既有功能（agents-hub 在缺少插件目标时只是不显示该 Agent；ui-assistant 忽略新增路由）。
2. **运行期回退（不回退代码）**
   - Provider：在 agents-hub 点击 `ui-assistant` 当前 Provider 的停用 → 调用 `model/restore`，`ui-assistant` 恢复接管前模型配置与 Key，并清除 `managedBy` 标记；若备份损坏则返回错误并保留备份，需人工在 `ui-assistant` 页面重新保存配置。
   - MCP：在 agents-hub 取消 `ui-assistant` 的 MCP 绑定并点击同步（空快照）或调用 `mcp/clear`；`ui-assistant` 断开并清除 agents-hub 管理的 MCP 服务器与 vault 条目；浏览器上报表态工具不受影响。
   - 故障隔离：若宿主网关扩展存在异常，可在 agents-hub 配置/插件 UI 中停用插件目标入口（或将 `ui-assistant` 从支持列表临时移除），文件型 Provider/MCP 完全不受影响；`ui-assistant` 原有对话与浏览器工具链路继续工作。
   - 数据备份：`ui-assistant` 接管前快照（`agents-hub-model-backup`）在 restore 成功后才删除；失败时保留，支持重试恢复。`agents-hub` 的 `provider-secrets.json`/`mcp` 目录既有文件不受本次变更格式破坏，可直接人工核对/回填。

---

## 7. 实施顺序建议（最小风险路径）

1. **宿主网关增强**（认证/ACL/密钥注入/头清洗/单测）——独立可验证，不暴露业务端点。
2. **ui-assistant 集成端点与存储**（status/model apply+restore/MCP sync+clear，先不接工具执行）——用 mock/curl 验收鉴权与原子性。
3. **ui-assistant 服务端 MCP 客户端与策略接入**（stdio/http，工具注册与执行，R0–R4/审批/审计）——Go 测试 + 夹具 MCP。
4. **agents-hub interop 客户端与 Provider 适配**（预览/激活/停用/回滚、插件目录探测、UI）。
5. **agents-hub MCP 目标与分发**（矩阵/预览/同步/账本/UI）。
6. **在线联调与回归门禁**，更新 `PROTOCOL.md` 与插件开发指南中网关契约说明。
