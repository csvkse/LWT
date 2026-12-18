# AI 网关助手（`ai-gateway`）插件可行性与架构实施方案

> **文档标识**：`LWT-AIGW-PLAN-2026-12-16`
> **状态**：可行性与架构规划（只读调研，未修改任何业务源码）
> **调研日期**：2026-12-16
> **调研方式**：只读核实 `AGENTS.md`、`docs/agents-hub-model-provider-and-api-proxy-feasibility-and-architecture-plan.md`、`docs/plugin-development-guide/`、`plugins/agents-hub`、`plugins/mcp-bridge`、`plugins/_runtime`、`plugins/*/plugin.json`、`src/LinuxWebTool.Infrastructure/Features/Plugins/`、`src/LinuxWebTool.WebHost/Features/Plugins/`、`scripts/acceptance-cases.json` 与 `scripts/deploy-remote.ps1`。**未读取 `env/.env*`，未发出任何真实上游请求。**
> **关联文档**：
> - [`agents-hub-model-provider-and-api-proxy-feasibility-and-architecture-plan.md`](agents-hub-model-provider-and-api-proxy-feasibility-and-architecture-plan.md)
> - [`agent-config-hub-plugin-feasibility-and-architecture-plan.md`](agent-config-hub-plugin-feasibility-and-architecture-plan.md)
> - [`plugin-development-guide/03-network-ingress-and-stealth-tunnel.md`](plugin-development-guide/03-network-ingress-and-stealth-tunnel.md)
> - [`plugin-development-guide/04-security-firewall-and-credentials.md`](plugin-development-guide/04-security-firewall-and-credentials.md)
> - [`plugin-development-guide/12-multi-agent-model-endpoint-configuration.md`](plugin-development-guide/12-multi-agent-model-endpoint-configuration.md)
> - [`plugin-development-guide/13-bridge-shared-runtime-library.md`](plugin-development-guide/13-bridge-shared-runtime-library.md)
> - [`plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md`](plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)

**证据标记约定**：

| 标记 | 含义 |
| :--- | :--- |
| **事实（F#）** | 已在当前工作区真实代码/文档中核实，附文件与行号 |
| **推断（I#）** | 由已核实事实推出，未经端到端运行验证 |
| **待验证（U#）** | 实施前必须用只读探测或受控实验确认 |
| **业界信息** | 第三方开源项目公开资料整理，本次未联网复核，实施前需重新核对版本与许可证 |

---

## 1. 结论摘要

| 维度 | 结论 |
| :--- | :--- |
| 是否可行 | ✅ 可行。核心是 Go 标准库可独立完成的 HTTP 反向代理 + JSON/SSE 协议适配，不依赖宿主新增能力 |
| 推荐形态 | ✅ **独立新插件 `ai-gateway`（名称「AI 网关助手」）**：`Resident` + `native` Go 静态二进制，单监听端口 `18096`，单端口双路由树（控制面 + 数据面）。**不内嵌 agents-hub**，也**不封装第三方网关**（ADR-1） |
| 与 agents-hub 关系 | 职责分离：`agents-hub` 继续做「Agent 配置文件渲染与切换」；`ai-gateway` 做「渠道/密钥/别名/协议转换/流式转发」。`agents-hub` 的 Provider 只需把 `baseUrl` 指向网关回环地址即可接入，MVP 不改 agents-hub 源码 |
| 技术栈与依赖 | Go 标准库，MVP 零第三方依赖（对齐 `agents-hub` 与 `mcp-bridge` 的 Go 静态二进制形态）；`CGO_ENABLED=0` 交叉编译，适合 Alpine/Ubuntu 双容器 |
| 协议范围 | MVP：OpenAI Chat Completions、Anthropic Messages、Gemini `generateContent` 的同协议透传 + 跨协议互转；`/v1/responses` 与 `/v1/models` 统一模型面在 MVP 包含「同协议直通 + 基础非流式/流式转换」，复杂状态特性显式拒绝 |
| 核心设计原则 | **同协议零翻译直通**（保真、低延迟、保留未知字段与 thinking 签名）；跨协议才进入规范化翻译层；仅在真实变化点引入适配器/策略/责任链/状态机等模式 |
| 安全基线 | 默认只监听回环；数据面默认关闭；客户端 Key 仅存 SHA-256 哈希；上游 Key 用 AES-256-GCM 加密落盘（`0600` 密钥文件）；控制面只信任平台注入的 `X-LWT-Internal-Secret`（恒定时间比较）；SSRF 出站校验；日志零正文、零 Key 回显 |
| 推荐端口 | `18096`（`18000–18999` 是平台端口池；已用端口见 F13）。使用 `portConflictPolicy: "strict"`，避免 `avoid` 静默换端口导致所有 Agent 配置失联 |
| 最大风险 | ① 跨协议语义有损（thinking 签名、工具参数流、Gemini schema 子集）；② 热更新/重启会中断在途长流；③ Ingress 默认 100 秒空闲超时；④ 平台不向其它插件注入本插件实际端口，需显式配置或共享环境；⑤ 同一容器内进程隔离有限（见 §5.6、§6.8） |
| 推荐节奏 | Phase 0 契约与骨架 → MVP（单协议直通 + 客户端 Key + 渠道管理 + OpenAI/Anthropic 双向转换）→ Phase 2（Gemini、Responses、熔断/回退、审计完善）→ Phase 3（多 Key、配额、外部暴露、指标） |

---

## 2. 调研方法与证据基线

### 2.1 已核实事实（Facts）

> 行号基于 2026-12-16 当前工作区（含未提交修改）。行号可能漂移，**路径与符号名是稳定锚点**。

| 编号 | 事实 | 证据 |
| :--- | :--- | :--- |
| F1 | `agents-hub` 是 `Resident` + `native` Go 插件，主端口 `18084`，`portEnv=PORT`，`portConflictPolicy=avoid`，Ingress 路由为 `path="/"`、`http_reverse_proxy`、`auth=platform_session` | `plugins/agents-hub/plugin.json:9-27`、`:28-59` |
| F2 | `agents-hub` 资源上限 `cpu 1000m / memory 256Mi / pids 60` | `plugins/agents-hub/plugin.json:144-175` |
| F3 | `agents-hub` 的 HTTP 路由表只有控制面端点（`/health`、`/status`、`/config`、`/providers`、`/agents`、`/mcp`、`/jobs`、`/audit` 等），**没有 `/v1/*` 数据面代理，也没有任何协议转发/转换代码** | `plugins/agents-hub/internal/hub/server.go:93-150`；全目录检索无 `ReverseProxy` / SSE 代理实现 |
| F4 | Provider 数据模型：`Profile{ID, Label, Kind, BaseURL, Model, SmallModel, ContextWindow, Agents, KeyEnv, Type}`；`Kind` 仅允许 `anthropic`、`openai`、`openai-responses`、空（默认 anthropic）；每份档案最多绑定一个 Agent | `plugins/agents-hub/internal/provider/provider.go:29-49`、`:144-181` |
| F5 | Provider 渲染目标已扩展为 6 类 Agent：`claude`、`codex`、`opencode`、`cmdc`、`dsh`、`agy`；渲染器按 Agent 分派 | `plugins/agents-hub/internal/provider/provider.go:52-93`、`:190-206` |
| F6 | Claude 渲染会剥离 Base URL 末尾 `/v1` 并写 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL`；Codex 保留 `/v1` 并写 `base_url`、`wire_api`（`responses` / `chat`）；OpenCode 写 `provider.<id>.options.baseURL` 与 `@ai-sdk/*`；DSH 写 `deepseekBaseUrl` + `modelProtocol`；`agy` 写 `gemini-api://<host>/models/<model>` | `plugins/agents-hub/internal/provider/provider.go:283-331`、`:397-498`、`:506-523`、`:739-817`；`plugins/dsh/lib/service.js:62`、`:114-129` |
| F7 | Provider 连通性测试只做一次 8 秒超时的 `GET {baseUrl}/models`（`agy` 为 `/v1beta/models`，带 `x-goog-api-key`）；不是数据面代理 | `plugins/agents-hub/internal/hub/providers.go:1164-1245` |
| F8 | 上游 Provider Key 存于插件状态目录的 `provider-secrets.json`（`0600`，**按 Provider ID 明文存储**，非加密）；对外 API 只回 `hasKey` 布尔值 | `plugins/agents-hub/internal/store/store.go:257-345`；`plugins/agents-hub/internal/hub/providers.go:16-24` |
| F9 | `agents-hub` 控制面鉴权接受桥接令牌或「形状合法」的 JWT（`strings.Count(value, ".") == 2 && len(value) > 40`），注释明确这是为平台 Ingress 兜底 | `plugins/agents-hub/internal/hub/server.go:170-212` |
| F10 | `agents-hub` 的 `http.Server` 超时：`ReadHeaderTimeout 10s`、`ReadTimeout 30s`、`WriteTimeout 120s`、`IdleTimeout 120s`；注释称「nothing streams for minutes」 | `plugins/agents-hub/cmd/agents-hub/main.go:66-74` |
| F11 | `agents-hub` 控制令牌优先级：`--control-token-file` → `AGENTS_HUB_TOKEN` → 状态目录 `control.token`（`0600`，随机 32 字节 hex） | `plugins/agents-hub/cmd/agents-hub/main.go:114-153` |
| F12 | `agents-hub` 的 `go.mod` 当前零第三方依赖（仅 `module` 与 `go 1.27`） | `plugins/agents-hub/go.mod:1-3` |
| F13 | 平台端口池 `MinPort=18000`、`MaxPort=18999`；`avoid` 冲突时自动避让到其它端口，`strict` 直接抛异常拒绝启动；主端口与具名 `extraPorts` 共用分配表 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Supervisor/PluginPortManager.cs:13-14`、`:131-190`、`:20-80` |
| F14 | 已声明插件端口占用（节选）：`18080` socks5-proxy、`18081/18082` dsh、`18083/18087` web-vscode、`18084` agents-hub、`18085/18086` cloudcli、`18088/18089` paseo、`18090` socks5-forwarder、`18091/18092/18093` remote-browser；`18010` chatgpt-channel | 各插件 `plugin.json`（只读扫描） |
| F15 | 具名内部端口通过 `extraPorts[{name,port,env}]` 声明，平台注入 `env`（缺省 `PORT_<NAME>`）与 `LWT_PLUGIN_PORT_<NAME>`；全有或全无回滚 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs:29-68`；`ResidentExecutionStrategy.cs:204-213` |
| F16 | 平台注入标准环境：`LWT_PLUGIN_ID`、`LWT_VOLUME_DIR`、`LWT_STATE_DIR`、`LWT_RUN_DIR`、`LWT_DATA_ROOT`、`LWT_AGENTS_ROOT`、`LWT_HOST_*`、`LWT_PLUGIN_INGRESS_PREFIX=/plugins/{id}`、按 `volumeRefs` 生成的 `LWT_VOLUME_<ID>` | `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs:80-150` |
| F17 | 插件环境清洗：清空父环境，仅保留白名单基础变量；变量名命中 `(PASSWORD|SECRET|TOKEN|KEY|JWT|CREDENTIAL|PRIVATE|AUTH)` 且未在 `manifest.Environment` 显式声明时被丢弃；平台在 spawn 时注入 `LWT_INTERNAL_SECRET` | `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginEnvironmentSanitizer.cs:15-87`；`ResidentExecutionStrategy.cs:238` |
| F18 | 共享环境配置集 `SharedEnvProfiles` 由 `manifest.envRefs` 合并；合并后的键会同时成为环境清洗器的显式白名单，因此敏感变量名也可被注入 | `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.EnvProfiles.cs:147-215` |
| F19 | Ingress 鉴权模式：`none` / `secret_token`（校验静态 `SecretValue` 或插件 `InternalSecret`，支持 header/query/WS 子协议）/ `platform_session`（只信任 `IsAuthenticated`）/ `inherit`；另有 `allowedSubnets` CIDR 过滤 | `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.Security.cs:12-100`；`src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginIngressModels.cs:155-163` |
| F20 | Ingress `subpath_proxy` 使用 YARP `IHttpForwarder`，`AllowResponseBuffering=false`（逐块透传 SSE）；转发前无条件剔除客户端 `X-LWT-*` 头，再注入可信 `X-LWT-Internal-Secret`；响应已开始写出时跳过 Cookie/Location 改写；`rewrite.bodyRootRelative` 未实现 | `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs:27-39`；`PluginSubpathProxyTransformer.cs:32-174` |
| F21 | 平台 Ingress 的 YARP `ActivityTimeout` 默认 **100 秒空闲**，无字节 SSE 会被取消，需要心跳注释帧；`subpath_proxy` 支持 WebSocket 101 与相对路径应用 | `docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md:249-288`（尤其是 `:276`） |
| F22 | Ingress manifest 路由字段包括 `match{path,pathType,aliases,headers}`、`target{type:allocatedPort|customPort,destination,stripPrefix,upstreamHost}`、`transport{mode:http_reverse_proxy|subpath_proxy|duplex_stream|sse,bufferPolicy:default|unbuffered}`、`rewrite{cookiePath,location,bodyRootRelative}`、`security{auth,tokenHeader,tokenQuery,tokenSubprotocolPrefix,secretValue,allowedSubnets}`、`fallback`、`entry` | `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginIngressModels.cs:1-175` |
| F23 | `mcp-bridge` 是 MCP 协议网关，使用 `path` 模式；其状态目录实现 AES-256-GCM 密钥库（`secrets.key` 32 字节、`0600`，`base64(nonce||ciphertext)`），审计日志 `0600`；`go.mod` 依赖 MCP SDK、OpenAI tunnel client 等大量模块 | `plugins/mcp-bridge/internal/state/secrets.go:15-105`；`plugins/mcp-bridge/internal/admin/audit.go:38`、`:103`；`plugins/mcp-bridge/go.mod`；`plugins/mcp-bridge/plugin.json:1-20` |
| F24 | `plugins/_runtime/lib/server.js` 的默认授权器：桥接令牌或 `X-LWT-Internal-Secret` 恒定时间比较（先各自 SHA-256）；遗留 JWT 形状回退默认关闭；这是 Node 桥接插件的既有安全基线 | `plugins/_runtime/lib/server.js:100-145` |
| F25 | `chatgpt-channel` 名为「渠道网关」，实际 `worker.py` 仅 16 行，只对任意 GET 返回一段固定 JSON，不是真实的多渠道/流式网关 | `plugins/chatgpt-channel/worker.py:1-16`；`plugins/chatgpt-channel/plugin.json` |
| F26 | 热更新脚本 `-HotUpdatePlugin <id>` 约定插件源码入口 `plugins/<id>/cmd/<id>/main.go`，默认二进制名 `<id>`，优先本地 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags "-s -w"`，在容器内做原子 inode 替换并通过 `POST /api/Plugins/<id>/Restart` 重拉 | `scripts/deploy-remote.ps1:557-712`（关键片段 `:570-594`、`:639-665`） |
| F27 | 平台插件自定义动作超时 30 秒、启动就绪探针 15 秒（既有调研事实） | `docs/agents-hub-model-provider-and-api-proxy-feasibility-and-architecture-plan.md:70`（F28） |
| F28 | 声明式验收框架：`scripts/acceptance-cases.json` + `scripts/accept-live.ps1`，runner 支持 `http-probe` / `container-check` / `ui-guided`；现有 `PLG-01` 等用例 | `scripts/acceptance-cases.json:1-160`；`AGENTS.md` §5.1 |
| F29 | `agents-hub` 的 `provider-secrets.json` 与 `control.token` 均在插件私有状态目录；跨插件只通过共享卷路径（如 `cloudcliVolume`）或 HTTP 回环交互，平台不注入其它插件端口/令牌（既有调研结论） | `docs/agents-hub-model-provider-and-api-proxy-feasibility-and-architecture-plan.md:97-98`；`PluginStandardEnvBuilder.cs` 全量字段核对 |
| F30 | 平台 `permissions` 为清单声明性元数据，未发现运行时强拦截逻辑（既有调研结论） | `docs/agents-hub-model-provider-and-api-proxy-feasibility-and-architecture-plan.md:390` 附近；需按 U12 复核 |

### 2.2 工程推断（Inference）

| 编号 | 推断 | 依据 |
| :--- | :--- | :--- |
| I1 | 「统一入口」价值成立：现有 6 类 Agent 的配置文件格式、Base URL 归一化规则（Claude 剥 `/v1`、Codex 保留 `/v1`、agy 用 `gemini-api://host/models/...`）各不相同，任何上游渠道变更都要逐个改配置；统一网关可把消费者固定到 `http://127.0.0.1:18096`，渠道切换只改网关路由 | F4–F7 |
| I2 | 独立插件优于内嵌 agents-hub：数据面是长连接、高并发、协议演进密集的组件，与 agents-hub 的短控制面请求在超时、资源、故障域、发布节奏上完全不同；同进程会迫使把 agents-hub 的 `WriteTimeout 120s`、`256Mi/60pids`、脆弱 `isJWT` 鉴权一起带进数据面 | F2、F3、F9、F10 |
| I3 | 不应封装成熟开源网关（LiteLLM/new-api/Bifrost 等）：它们引入新运行时/数据库/管理面，与 LWT「插件即单一静态二进制 + 平台 Ingress + 本地 JSON 存储」的收敛模型冲突，且会制造第二套端口、镜像与凭据面 | §4.3、§4.4 |
| I4 | 同协议直通是保真唯一现实选择：跨协议重新序列化会丢失未知字段、工具 schema 细节、thinking 签名、缓存控制；同协议请求只改 `model` 字段、响应原样透传，可把风险限制在真正需要翻译的路径 | F6、协议语义 |
| I5 | 单端口双路由树不会冲突：`agents-hub` 控制面路由均为具名段；新网关约定控制面 `/api/*` 与数据面 `/v1/*`、`/v1beta/*`，命名空间天然分离 | F3 |
| I6 | 若数据面经平台 Ingress 暴露，SSE 必须处理 100 秒空闲超时；本地 Agent 直连回环端口则不受此限 | F20、F21 |
| I7 | `agents-hub` 的 Provider 测试与渲染可直接复用为网关的「消费者接入说明」：Agent 配置侧不需要理解网关协议转换，只需拿到网关根地址 + 客户端 Key | F6、F7 |
| I8 | 插件默认端口 18096 目前无插件声明占用；若使用 `avoid`，冲突时静默换端口会让所有 Agent 失联，因此 `strict` + 显式失败更安全 | F13、F14 |
| I9 | 热更新/重启必然中断在途 SSE 流（进程被替换），必须把「中断可恢复」作为运维约定写进 UI/文档，而不是假装零中断 | F26 |
| I10 | 同一容器内所有插件可能以相同/高权限运行，回环监听不是强隔离边界；数据面仍需客户端 Key，不能把「只绑 127.0.0.1」当作唯一鉴权 | F19、F30 |
| I11 | 平台不提供跨插件服务发现，网关地址/客户端 Key 需通过显式配置、共享环境配置集 `envRefs` 或 agents-hub Provider 档案分发 | F18、F29 |
| I12 | 控制面鉴权应复制 `_runtime` 的 `X-LWT-Internal-Secret` 校验模式，而不是复制 agents-hub 的结构化 JWT 判断；这样浏览器只能经平台登录会话访问控制面，伪造头会被平台剥离 | F9、F19、F20、F24 |
| I13 | `chatgpt-channel` 不能作为网关基础或依赖，只能视为清理/替换候选 | F25 |
| I14 | 协议转换的难点集中在流式事件状态机、工具调用参数增量、thinking 签名、Gemini 路径模型与 schema 子集，而非 HTTP 转发本身 | §6.6、§6.8 |
| I15 | agents-hub 的 `provider-secrets.json` 明文存储不符合新网关凭据基线；新网关必须用 AES-256-GCM vault，同时保留「API 只回 hasKey」的接口约定 | F8、F23 |

### 2.3 待验证项（Unverified）

| 编号 | 待验证 | 验证方式 |
| :--- | :--- | :--- |
| U1 | 目标 Dev/Official 容器内是否已有可用于本地假上游的 Go 运行时/可执行文件，或验收是否只在宿主侧 `httptest` + 容器内健康探针完成 | `accept-live.ps1 -RemoteExec "docker exec {{CONTAINER}} sh -c 'command -v go; ls /app/plugins'"`（只读） |
| U2 | 平台 Ingress 的 100 秒空闲超时是否可配置；若可配置，插件心跳策略可降级 | 检索 YARP 配置注入点；当前文档明确「不可配」 |
| U3 | `portConflictPolicy: "strict"` 在插件启动失败时的 UI/状态机呈现是否清晰（避免用户误以为插件崩溃） | 阅读 `PluginManager` 启动失败路径并做一次受控端口占用实验 |
| U4 | 官方 Alpine `linuxwebtool` 镜像中 cgroup 是否启用 `pids`/`memory` 限制，以及 `GOMEMLIMIT` 如何生效 | 在 Dev 容器 `docker exec ... cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max`（只读） |
| U5 | 目标环境是否允许插件容器访问公网 HTTPS/HTTP 代理；是否需尊重 `HTTP_PROXY`/`HTTPS_PROXY`（平台白名单已注入） | 只读检查容器环境变量名（**不读值**）与网络出口策略 |
| U6 | Anthropic / OpenAI / Gemini 各自流式 SSE 的真实事件序列与 `usage` 出现时机（尤其 Gemini `usageMetadata`、OpenAI 是否返回 usage） | 用占位 Key 对受控测试端点抓脱敏事件名序列；不得输出真实 Key/正文 |
| U7 | Gemini `functionCall` 是否稳定携带 `id`；Gemini `parameters` JSON Schema 实际支持的子集（`oneOf`/`additionalProperties`/`$schema` 等） | 只读官方 OpenAPI 文档 + 受控测试端点 |
| U8 | Anthropic `thinking` 签名跨模型/跨渠道回传是否必然拒绝；不同版本 `anthropic-beta` 头要求 | 受控测试，先只用合成请求验证错误码 |
| U9 | 各 Agent CLI 对代理的兼容细节：`cmdc` 对 `openai-responses` 的 wire 支持、`agy` 对 `GOOGLE_GEMINI_BASE_URL` 的处理、OpenCode 的 `@ai-sdk/openai-compatible` 对 SSE 的容错 | 在 Dev 容器用占位端点 + 受控测试端点逐个连接网关 |
| U10 | `agents-hub` Provider 的 `provider-secrets.json` 是否需要迁移到加密存储（属于 agents-hub 自身改动，不属于本插件 MVP） | 独立评估，不在本方案实施范围 |
| U11 | 平台是否会在插件重启后重新注入/重放 `envRefs`，以及共享环境配置修改后是否要求重启插件 | 阅读 `ApplySharedEnvToManifest` 调用点与配置更新路径 |
| U12 | `permissions` 是否真的完全不拦截；若未来平台强制 `network:egress` 等权限，清单声明需提前对齐 | 检索 `PluginModels.cs` 与执行策略 |
| U13 | `Accept-Language`/`anthropic-beta`/`openai-beta` 等头部是否应透传；不同上游对多余头部的容忍度 | 受控测试 |
| U14 | 第三方网关（New-API/LiteLLM/Bifrost/CLIProxyAPI/OneHub/Veloera）当前版本、许可证、镜像体积与内存占用 | 实施前联网复核官方仓库/文档；本文件仅为公开资料量级对比 |
| U15 | 是否需要对外部客户端开放数据面（Ingress/FRP/EasyTier）；若需要，采用 `secret_token` 还是应用层 Key + CIDR | 与用户确认使用场景后再决定路由声明 |

### 2.4 证据缺口

- 本次未联网，§4.3 第三方方案对比中的版本/体积/内存为**量级估计**，不是实测。
- 本次未读取 `env/.env*`，也未对任何真实上游发请求，所有协议字段映射来自公开协议规范与仓内实现，需按 U6–U9 做受控验证。
- 本次未修改或运行任何业务代码，Go 测试命令为规划命令。

---

## 3. 目标、非目标与约束

### 3.1 目标

| 编号 | 目标 | 验收锚点 |
| :--- | :--- | :--- |
| G1 | 统一数据面接入 OpenAI（`/v1/chat/completions`、`/v1/responses`、`/v1/models`）、Anthropic Claude（`/v1/messages`）、Google Gemini（`/v1beta/models/{model}:generateContent`、`:streamGenerateContent`） | 三种协议客户端均能在同一端口完成一次对话与流式对话 |
| G2 | 协议互转：OpenAI Chat ↔ Anthropic Messages ↔ Gemini generateContent；同协议直通优先 | 黄金样例请求/响应对；同协议字节级透传（仅请求 `model` 改写与必要头处理） |
| G3 | 渠道（Channel）管理：上游协议、Base URL、鉴权方式、模型白名单、启停、连通性测试；Key 加密落盘、永不回显 | 控制面 CRUD + `POST /api/channels/{id}/test`（8 秒超时）；磁盘无明文 Key |
| G4 | 模型别名（Route/Alias）：`alias → [{channel, upstreamModel, priority}]`，支持优先级回退；`/v1/models` 只暴露别名 | 修改别名后无需重启客户端；`/v1/models` 形状按 ingress 协议返回 |
| G5 | 客户端凭据（ClientKey）：按消费者发放、可撤销、可限制可用别名/协议；只存哈希 | 无 Key 401；越界 alias 403；撤销后立即生效 |
| G6 | 流式 SSE：逐块刷新、零不必要的缓冲、客户端断开即取消上游、首字延迟开销可控 | 假上游延迟分块时，客户端在首块到达即收到；断开后上游 context 取消 |
| G7 | 渠道健康与熔断：连续失败熔断、半开探测、429 尊重 `Retry-After`；启停意图与观测健康分离 | 状态机单测；故障渠道不拖垮其它路由 |
| G8 | 安全：默认仅回环监听、数据面默认关闭、控制面只信平台内部密钥、SSRF 出站校验、日志脱敏 | 安全负例全部通过；API/日志/错误无 Key、无正文 |
| G9 | 可观测与审计：请求元数据环形日志（无正文）、控制面写操作审计、`X-Request-Id`、TTFB/延迟/token 统计（有 usage 时） | `/api/logs`、`/api/audit` 可用；日志无 prompt/response |
| G10 | 与 LWT 生态契合：标准 `plugin.json`、单二进制、可 `-HotUpdatePlugin ai-gateway`、支持 Go 测试与 `accept-live.ps1` 声明式验收 | `go -C plugins/ai-gateway test ./...`；容器内 `/health` 200；Ingress 控制台经 `platform_session` 可访问 |
| G11 | 与 `agents-hub` 协同：agents-hub Provider 可指向网关地址；MVP 不改 agents-hub 代码 | 在 agents-hub 新建 Provider `baseUrl=http://127.0.0.1:18096`（按 Agent 归一化规则）激活后，CLI 可经网关对话 |
| G12 | 资源与部署兼容：Alpine/Ubuntu 容器均可运行；单进程小内存；端口冲突显式失败；热更新后状态持久化恢复 | 容器内 `ss -tlnp` 只见预期端口；重启后配置/渠道/密钥/哈希仍在 |

### 3.2 非目标（明确不做）

- **不做**计费、充值、账单、多租户 RBAC、组织/项目/成员体系（One API / New-API 的主要产品域）。
- **不做**语义缓存、Prompt 缓存、Guardrails 内容审核、模型评测、RAG。
- **不做** OAuth/设备码登录自动化（CLIProxyAPI 的会话池形态）；本网关只管理 API Key 型上游。
- **不做**第二个 Agent 安装器或会话编排（属于 `cloudcli` / `dsh` / `paseo`）。
- **不做**模型微调、向量/图片/音频/重排等非对话端点的完整协议矩阵（`/v1/embeddings`、`/v1/images`、`/v1/audio` Phase 3 视需求评估）。
- **不做**持久化数据库（SQLite/Postgres）；MVP 用原子 JSON + 内存环形日志，对齐 agents-hub ADR-7。
- **不做**对第三方网关的封装/内嵌（ADR-1）。
- **不做**把 `agents-hub` 改为网关或把网关并入 `agents-hub`。
- **不做**未经用户允许的对外暴露；数据面 Ingress 路由默认不声明（本地回环优先）。
- **不做**修改任何现有业务源码；本文件仅交付方案文档。

### 3.3 约束

| 约束 | 依据/影响 |
| :--- | :--- |
| 插件主端口 `18000–18999`，`avoid` 可漂移、`strict` 直接失败 | F13；本方案选 `18096` + `strict`，端口漂移不可静默发生 |
| 清单 `network.mode: "port"` 在容器内监听回环；对外需经平台 Ingress | F15–F16、指南 03 §1.1 |
| 平台 Ingress 闲置 100 秒会断流 | F21；经 Ingress 的 SSE 需心跳或仅本地回环直连 |
| 平台 Ingress `subpath_proxy` 不缓冲响应，但会剥离所有 `X-LWT-*` 并注入内部密钥 | F20；控制面可依赖内部密钥鉴权 |
| 平台注入 `LWT_INTERNAL_SECRET`，并在代理请求中带 `X-LWT-Internal-Secret` | F17、F20；控制面鉴权基础 |
| 环境清洗器会丢弃敏感变量名，除非清单显式声明或经 `envRefs` | F17–F18；本插件不依赖外部环境变量存密钥，密钥在状态目录 vault |
| 插件自定义动作 30 秒超时、就绪探针 15 秒 | F27；渠道测试用 8 秒超时，批量任务需异步 job（沿用 agents-hub job 形态） |
| 热更新会重启进程，在途 SSE 中断 | F26、I9；UI 需提示、操作需避让活跃会话 |
| 平台无跨插件服务发现；不注入其它插件端口/令牌 | F29；地址须配置或经 `envRefs`/Provider 档案分发 |
| 同一容器内进程隔离有限；`permissions` 仅声明 | F30、I10；不把回环当唯一安全边界 |
| 凭据安全红线：文档/测试/日志一律占位符；禁止读取/输出 `env/.env*` 真实值 | `AGENTS.md` §7 |
| 单管理员会话模型 | 不做 RBAC；ClientKey 是消费者身份而非用户身份 |
| 宿主编译目标 .NET 10 / 插件容器 Alpine | Go 静态二进制无 libc 依赖，适配 Alpine/Ubuntu |

---

## 4. 现有基础设施与第三方方案评估

### 4.1 平台与仓库既有能力盘点

| 能力 | 现状 | 对本插件的意义 |
| :--- | :--- | :--- |
| 插件生命周期 | `Resident` 常驻、`native` Go 构建、健康探针、自动重启、cgroup 限额；热更新脚本支持任意 `plugins/<id>` | 直接复用；插件只需提供 `plugin.json`、`cmd/ai-gateway/main.go`、二进制 |
| 网络 Ingress | `subpath_proxy` + YARP 无响应缓冲 + 前缀剥离 + `X-LWT-*` 清洗 + 内部密钥注入 + `platform_session` | 控制台/控制 API 零自建反代即可挂到 `/plugins/ai-gateway/` |
| 端口管理 | 18000–18999 池、`avoid/strict`、具名 `extraPorts`、环境注入 | 主端口用 `strict`；不需要 `extraPorts`（单端口双路由树足够） |
| 凭据与密钥模式 | `mcp-bridge` 的 AES-256-GCM `SecretsVault`（`secrets.key` 32B `0600`）；`_runtime` 的恒定时间内部密钥授权器 | 直接借鉴实现范式（Go 标准库 `crypto/aes` + `crypto/cipher` + `crypto/subtle`） |
| 共享环境 | `SharedEnvProfiles` + `envRefs`，合并后成为清洗白名单 | Phase 2 可向消费者插件分发 `AI_GATEWAY_BASE_URL` / `AI_GATEWAY_CLIENT_KEY` |
| 配置渲染 | `agents-hub` 已能把 Provider 写进 6 类 Agent 配置，含 Base URL 归一化与密钥写入 | 网关无需重复做 Agent 配置渲染；通过 Provider 指向网关即可 |
| 验收 | `accept-live.ps1` + `acceptance-cases.json`（http-probe / container-check / ui-guided） | 新用例可零代码追加；`http-probe` 可测控制面与数据面负例 |
| 二进制/依赖基线 | `agents-hub` 零第三方依赖；`mcp-bridge` 依赖重但已有成熟 vault/audit | 新网关 MVP 保持零依赖；不把 mcp-bridge 作为网关依赖 |
| 已有「渠道网关」 | `chatgpt-channel` 仅占位实现 | 不可复用；未来可考虑清理或标注废弃，但不在本方案范围 |

### 4.2 可复用/不可复用清单

| 组件 | 决策 | 理由 |
| :--- | :--- | :--- |
| 平台 Ingress（`subpath_proxy`） | ✅ 复用 | 已具备前缀剥离、无缓冲、内部密钥、Cookie/Location 改写；无需插件自写反代 |
| 平台端口/环境/探针/热更新 | ✅ 复用 | 标准清单即可获得 |
| `mcp-bridge/internal/state` SecretsVault 思路 | ✅ 借鉴实现（不直接 import 跨模块） | 形态经过验证；新插件复制最小实现并加 AAD/密钥版本 |
| `plugins/_runtime/lib/server.js` 授权器语义 | ✅ 借鉴 | `X-LWT-Internal-Secret` + 桥接令牌，恒定时间比较，默认无 JWT 形状回退 |
| `agents-hub` 的 job/audit/原子写/store 结构 | ✅ 借鉴 | 控制面风格一致；但不复制其明文 secrets 与 `isJWT` |
| `agents-hub` Provider 渲染器 | ✅ 协同（不改代码） | 消费者配置层复用；网关地址即 Provider Base URL |
| `chatgpt-channel` | ❌ 不复用 | 16 行占位实现 |
| `mcp-bridge` 进程或代码 | ❌ 不嵌入 | MCP 工具协议域与 LLM 数据面不同；其依赖集过重且会混淆协议边界 |
| 第三方网关（New-API/LiteLLM 等） | ❌ MVP 不封装 | 见 §4.3、§4.4 |

### 4.3 业界主流方案对比矩阵

> **业界信息**（公开资料整理，本次未联网复核，需按 U14 重新确认版本/许可证/体积；体积与内存为量级估计）。

| 维度 | New-API（含 One-API 系） | LiteLLM Proxy | Bifrost | CLIProxyAPI | OneHub / Veloera | 自研 Go 轻量网关（本方案） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 主要语言/栈 | Go 后端 + React 前端；需关系型 DB（SQLite/MySQL/Postgres） | Python（FastAPI + 大量 SDK 依赖）；需 Python 运行时 | Go 单二进制（可选生态组件） | Go；面向 CLI OAuth 会话 | Go + Web 前端（One-API 衍生生态） | Go 标准库，`CGO_ENABLED=0` 单静态二进制 |
| 运行体积/内存量级 | 中～大（含前端/DB 驱动）；生产通常配外部 DB | 大（Python 生态数百 MB 级镜像；内存随进程数上升） | 中（单二进制 + 插件生态） | 小～中 | 中～大（同 One-API 系） | **小**（预计 ~10–20MB 二进制；常驻内存基线 ~20–40MiB，随并发流增长） |
| 协议转换完整度 | 高（多渠道 + OpenAI/Anthropic/Gemini/音频/图片等，社区适配多） | **最高**（100+ Provider，统一 OpenAI 入口 + Anthropic 兼容面） | 高（多 LLM Provider + MCP 支持） | 中（偏 CLI 会话转 OpenAI 兼容 API） | 高（One-API 系渠道生态） | **按需最小集**：OpenAI/Anthropic/Gemini 对话与工具调用；其余 Phase 3 |
| SSE/流式/Tool/Thinking 兼容 | 较成熟，但渠道行为差异由社区适配决定 | 成熟但版本迭代快，Python 性能与故障域较大 | 较成熟，低延迟设计 | 依赖 CLI 会话特性，不适合 API Key 渠道管理 | 同 One-API 系 | 同协议直通零翻译，跨协议自研事件状态机；可控可测但需自行维护 |
| 运维与管理面 | 自带完整管理台、令牌、额度、渠道权重/自动禁用 | 自带 Admin UI/配置 YAML、Router 回退/重试/预算/缓存 | 自带配置与可观测性，偏生产中台 | 轻控制面 | 自带 Web 管理台 | 复用 LWT 插件中心 + 本插件轻 UI（原生 ESM，零构建） |
| 维护成本 | 中（上游功能多、DB 迁移、前端构建） | 高（依赖更新频繁、Python 版本/依赖兼容） | 中 | 中 | 中（社区分叉） | **低～中**：自控代码量，小依赖，测试覆盖自建 |
| 与 LWT 插件体系契合度 | 低：需 DB、独立端口/管理台、与平台会话/Ingress/热更新模型不一致 | 很低：需 Python 运行时、大内存，违反零依赖/单二进制偏好 | 中：Go 单二进制可包，但仍引入外部配置/管理面与依赖树 | 中：Go 但定位 CLI OAuth，不匹配 API Key 渠道 | 低：同 One-API 系 | **高**：标准 Resident/native 插件、`plugin.json`、热更新、平台 Ingress、回环数据面 |
| 许可证/供应链风险 | 视分支而定，需复核 | 需复核 | 需复核 | 需复核 | 需复核 | 自控代码，仅标准库 |

**结论**：

1. **借鉴设计思想**：New-API 的「渠道（Channel）/模型映射/令牌」、LiteLLM 的「别名 → 真实上游 + fallback」、Bifrost 的「Go 单二进制低延迟」、CLIProxyAPI 的「本地程序只需一个固定 Base URL」。
2. **裁剪掉**：计费账本、多租户、数据库、完整 100+ Provider 适配、Admin SPA 框架、语义缓存、Guardrails、Prometheus 全量指标。
3. **不推荐封装**任何一个第三方网关作为 LWT 插件底座：它们都会引入第二套运行时/端口/配置/凭据管理面，与 LWT 的平台契约（Ingress、`LWT_INTERNAL_SECRET`、插件数据卷、热更新、cgroup、声明式验收）需要额外胶水层，长期维护成本高于自研最小集。

### 4.4 形态决策：独立插件 vs 复用 agents-hub vs 封装开源

| 方案 | 描述 | 优点 | 缺点/风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| A. 独立新插件 `ai-gateway` | Go 单进程单端口，控制面 + 数据面；agents-hub 通过 Provider Base URL 接入 | 故障域隔离、独立资源/端口/版本节奏、可零依赖、可热更新、安全基线独立；与 agents-hub 无编译耦合 | 需新增一套渠道/Key 管理 UI；地址/客户端 Key 需分发；两个插件状态需各自维护 | ✅ **推荐** |
| B. 内嵌 `agents-hub` | 在 agents-hub 内加 `/v1/*` 数据面 | 共享 Provider 数据模型、无新端口 | 数据面长流与 `WriteTimeout 120s`、`256Mi/60pids` 冲突；需先修 `isJWT` 与明文 secrets；控制面与数据面故障互相影响；agents-hub 发布面变宽 | ❌ 不作为首选；仅作为未来「控制台整合入口」的 UI 层链接 |
| C. 封装成熟开源（New-API/LiteLLM/Bifrost 等） | 作为插件子进程/容器运行 | 协议覆盖广、功能多 | 运行时/DB/内存/许可证/供应链/端口/凭据面复杂；与 LWT 热更新和 Ingress 契约不匹配；升级不可控 | ❌ MVP 及近期均不推荐 |
| D. 复用 `mcp-bridge` | 在 MCP 网关里加 LLM 数据面 | 已有 Go 服务与 vault | 协议域污染；mcp-bridge 依赖重（MCP SDK/OpenAI tunnel）；其定位是 MCP 工具编排 | ❌ 不推荐 |
| E. 外挂上游 SaaS/网关 | 直接配置公网网关 | 零开发 | 凭据外流、不可控、违背本地优先 | ❌ 不推荐 |

**ADR-1（推荐 A）**：`ai-gateway` 作为独立插件，拥有独立 `stateDir`、独立密钥库、独立端口与 cgroup；`agents-hub` 保持「Agent 配置中心」定位。两者通过**配置契约**协同：agents-hub Provider 的 `baseUrl` 指向网关，`apiKey` 存网关发放的 ClientKey；不需要跨插件进程调用。

**ADR-2（单端口双路由树）**：控制面 `/health`、`/api/*`、`/`（UI 静态）；数据面 `/v1/*`、`/v1beta/*`。不申请 `extraPorts`，减少端口避让与配置面；若未来有独立数据面端口需求（如隔离对外暴露），再评估 `extraPorts` + `namedPort` 路由。

**ADR-3（同协议直通 + 跨协议 IR 翻译）**：请求入口协议与选中渠道上游协议一致时，仅做请求 `model` 字段改写与头部安全处理，响应原样流式透传；不一致时才进入规范化中间表示（Canonical IR）翻译。避免「所有流量都解析再重编码」的保真损失与性能开销。

**ADR-4（默认关闭数据面）**：`dataPlaneEnabled=false` 时 `/v1/*` 与 `/v1beta/*` 返回 404，不暴露能力；启用后必须至少存在一个启用中的 ClientKey，否则拒绝启动或仍在 401 拒绝所有请求（见 §5.6）。

**ADR-5（客户端 Key 与上游 Key 彻底分离）**：ClientKey 只存 SHA-256 哈希，可撤销、可按别名/协议限制；上游 Key 加密存储于 vault，只在出站请求瞬间解密，绝不出现在响应、日志、审计、错误消息中。

---

## 5. 架构与模式设计

### 5.1 逻辑边界与职责

| 层 | 归属 | 职责 | 不负责 |
| :--- | :--- | :--- | :--- |
| Agent 配置层 | `agents-hub`（现有） | 选择 Agent、渲染配置文件、保存非密钥/密钥引用、切换与回滚 | 不转发请求、不做协议转换 |
| 网关控制面 | `ai-gateway` | 渠道/别名/ClientKey 管理、连通性测试、配置校验、审计、日志查询 | 不写 Agent 配置文件、不管理 Agent 安装 |
| 网关数据面 | `ai-gateway` | 鉴权、限流、别名路由、协议适配/转换、上游转发、SSE 流式、熔断回退 | 不持久化对话正文、不计费账本 |
| 平台层 | LWT WebHost | Ingress 鉴权/转发、端口/环境/探针/热更新/cgroup、共享环境配置集 | 不理解 LLM 协议、不注入其它插件凭据 |
| 上游 | 外部/内部 LLM API | 模型推理与流式输出 | — |

### 5.2 组件与包布局

```text
plugins/ai-gateway/
├── plugin.json
├── go.mod                        # module linuxwebtool.local/ai-gateway; go 1.27; 零第三方依赖
├── cmd/ai-gateway/main.go        # flag/env 解析、单监听、优雅退出
├── internal/
│   ├── config/                   # Settings 默认值与校验（含 dataPlaneEnabled/timeouts）
│   ├── store/                    # 原子 JSON、SecretsVault(AES-256-GCM)、不可变快照
│   ├── hub/                      # 控制面 HTTP 路由、/api/*、静态 UI
│   ├── auth/                     # 内部密钥恒定时间校验、ClientKey 哈希校验、限流
│   ├── route/                    # 别名解析、渠道选择、优先级回退
│   ├── protocol/
│   │   ├── canonical.go          # 规范化请求/响应/流事件/usage/错误
│   │   ├── openaichat/           # /v1/chat/completions 编解码 + SSE
│   │   ├── openairesponses/      # /v1/responses 编解码 + SSE
│   │   ├── anthropic/            # /v1/messages 编解码 + SSE
│   │   ├── gemini/               # /v1beta/... 编解码 + SSE
│   │   └── sse/                  # 通用 SSE 行解析/事件聚合/心跳
│   ├── upstream/                 # http.Transport、SSRF 守卫、重试、熔断器、健康探测
│   ├── obs/                      # 环形请求日志、审计、脱敏
│   └── guard/                    # 请求体限制、头白名单、敏感字段掩码
├── ui/index.html                 # 零构建 ESM 控制台（渠道/别名/ClientKey/日志/状态）
└── internal/**/*_test.go         # 单测 + httptest 假上游契约测试
```

**监听与路由树**（单端口 `127.0.0.1:18096`）：

```text
GET  /health                     公开，返回 {ok, version, listen, dataPlaneEnabled, snapshotVersion}
GET  /api/status                 内部密钥/管理令牌 → 聚合状态（不阻塞）
GET/PUT /api/config              读写设置（写需 confirm）
GET/PUT/DELETE /api/channels...  渠道 CRUD + POST /api/channels/{id}/test（8s）
GET/PUT/DELETE /api/routes...    别名 CRUD
GET/POST/DELETE /api/clients...  ClientKey 管理（创建时明文只返回一次）
GET  /api/logs, /api/audit       脱敏元数据
GET  /                            UI 静态资源（经 Ingress 时由平台登录会话保护）
--- 数据面（dataPlaneEnabled=false 时 404） ---
GET  /v1/models
POST /v1/chat/completions
POST /v1/responses
POST /v1/messages
POST /v1beta/models/{model}:generateContent
POST /v1beta/models/{model}:streamGenerateContent
```

### 5.3 设计模式取舍（高内聚、低耦合、KISS/YAGNI）

| 变化点 | 是否真实存在 | 选用模式 | 收益 | 复杂度/代价 | 决策 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 多种入口/上游协议编解码 | ✅ | **适配器（Adapter）**：每个协议一个 `IngressAdapter` / `UpstreamAdapter` | 新协议独立成包，互不影响；测试可针对单一协议黄金样例 | 需要统一 IR，处理有损映射 | ✅ 必要 |
| 同一协议的编解码实现选择 | ✅ | **工厂（Factory）**：按协议枚举返回适配器 | 消除 switch 蔓延；启动时注册表校验完整性 | 极低 | ✅ 必要（轻量） |
| 渠道选择与回退 | ✅ | **策略（Strategy）**：`RouteStrategy`（MVP `Priority`；Phase 2 可加 `RoundRobin`/`Weighted`） | 路由策略可替换、可单测；不把 fallback 逻辑塞进 handler | 中（需明确定义重试安全边界） | ✅ 必要 |
| 鉴权、限流、日志、脱敏、追踪 | ✅ | **责任链（Chain of Responsibility）**：数据面中间件链 | 横切关注点顺序明确：请求体限制 → 鉴权 → 限流 → 路由 → 转发 → 记录 | 低；避免万能 middleware 链过长 | ✅ 轻量使用（固定 5–6 个） |
| 渠道健康/熔断 | ✅ | **状态机（State Machine）**：`closed/open/half_open` + 启停意图分离 | 失败分类与冷却清晰可测；避免布尔开关导致「假故障」 | 中；需处理并发半开探测 | ✅ 必要 |
| 上游调用增强（重试、熔断、超时、日志） | ✅ | **装饰器（Decorator）**：`UpstreamCaller` 包装链 | 重试/熔断/日志可组合，但 MVP 建议仅 2 层（熔断 + 传输），避免洋葱 | 中；要保证「首字节后不重试」 | ⚠️ 仅保留熔断/传输最简实现，重试内聚在 route 层 |
| 配置变更通知 UI/缓存 | ❌（MVP 无） | **观察者（Observer）** | 无 | 引入回调生命周期/竞态 | ❌ 不做；用 `atomic.Pointer` 快照替换 |
| 会话/对话历史 | ❌ | 状态仓库/记忆模式 | 无 | 超出范围 | ❌ 不做 |
| 通用插件骨架抽象 | ❌（已有平台/`_runtime`） | 共享库 | 仅 Node 桥接插件需要 | Go 插件仅此一个，抽象无复用对象 | ❌ 不新增抽象 |

**核心原则**：

- **不为模式而模式**：MVP 只在「协议适配」「路由策略」「健康状态机」「中间件链」四处引入模式；其余用普通函数与结构体。
- **不可变快照**：控制面写配置后重建 `Snapshot`（渠道、别名、ClientKey 哈希、设置），用 `atomic.Pointer[Snapshot]` 原子替换；数据面每请求读一次；在途请求使用启动时快照，不中途切换。
- **单一写者**：状态写操作串行锁 + 原子临时文件 rename；不引入 DB。

### 5.4 请求生命周期与协议转换策略

1. **读取与限制**：数据面请求体上限（默认 16 MiB，可配）；`Content-Type` 校验；提取 ingress 协议（由路由决定）。
2. **鉴权**：从 `Authorization: Bearer` / `x-api-key` / `x-goog-api-key` 取 ClientKey；SHA-256 后恒定时间比较；校验 Key 状态与作用域（`allowedAliases`、`allowedProtocols`）。不接受 query 参数 Key（避免日志泄露；Gemini 客户端兼容性问题见 §6.8）。
3. **解析模型别名**：
   - OpenAI/Anthropic：请求体 JSON 的 `model` 字段；
   - Gemini：URL path 的 `{model}`（允许 `models/` 前缀），同时从 query 移除 `key`（若未来支持）避免透传；
   - `/v1/models`：按鉴权头判断返回形状（见 §6.8）。
4. **路由选择**：别名 → 候选渠道列表（按 priority）；过滤 `enabled=false`、病态渠道；按策略选择首个可用；若全部熔断返回 503。记录候选快照。
5. **请求改写**：
   - 同协议：解析 JSON（`UseNumber`）仅替换 `model` 为本渠道的 `upstream_model`，保留未知字段；重建 JSON；不允许客户端携带的敏感/跳石头（`Cookie`、`X-LWT-*`、`X-Forwarded-*`、`Host`）出站。
   - 跨协议：解码为 Canonical Request → 上游适配器编码为上游协议请求体/路径/头。
6. **上游出站**：SSRF 校验（scheme/解析 IP/私网策略/禁重定向）→ 构造上游请求头（按渠道认证方式替换凭据，不转发客户端认证头）→ 经共享 `http.Transport` 发送（禁用自动解压、禁用跟随重定向、独立连接池）。
7. **响应处理**：
   - 同协议非流式：透传状态码与白名单响应头与原始响应体（仍做大小上限与日志元数据提取）。
   - 同协议流式：逐块读上游 → 逐块 `Write` + `Flush`；不解析正文（可选轻量 SSE usage 观察器，默认关闭或只对 `usage` 行做旁路统计，不改变字节）。
   - 跨协议非流式：完整解码上游响应为 Canonical Response → 入口适配器编码响应。
   - 跨协议流式：上游 SSE 解码器产出 Canonical 事件流 → 入口 SSE 编码器按事件序列输出；支持工具调用增量、thinking 增量、usage、错误事件。
8. **记录与结束**：生成 `X-Request-Id`；记录状态、渠道、耗时、TTFB、bytes、usage（有则记）；客户端断连 → 取消上游请求 context；流结束处理错误与 `[DONE]`/`message_stop`。

### 5.5 流式 SSE 性能设计

| 关注点 | 设计要求 |
| :--- | :--- |
| 零额外缓冲 | 同协议透传直接 `io.CopyBuffer` 风格循环（32 KiB 缓冲）+ 每次写入后 `http.ResponseController.Flush()`；禁止在网关侧累积完整响应；不包 `bufio.Writer` 或仅用可显式 Flush 的 writer |
| 首字延迟（TTFB） | 转发路径不等待上游结束；同协议直通 TTFB 增量目标 p95 < 50ms（回环）；跨协议仅增加逐事件解析/编码开销，不为聚合整段内容而延迟首事件（工具调用参数除外，见 §6.8） |
| 写超时 | 数据面 handler 用 `http.NewResponseController(w).SetWriteDeadline(...)` 管理：每块写前设置较短写超时（如 30s）防止客户端卡死占用 goroutine；长流场景不设置固定总 `WriteTimeout`（或服务端统一不设 `WriteTimeout`，仅设置 `ReadHeaderTimeout`/`IdleTimeout`） |
| 背压 | 同步读上游、写客户端：客户端慢 → 写阻塞 → 停止读上游 → TCP 背压传回上游；不设无界 channel/goroutine 队列 |
| 客户端断开 | 请求 context 取消即取消上游请求（`context.WithCancel(r.Context())`）；记录 `client_cancelled`；防止上游继续生成浪费额度 |
| 超时预算 | 连接超时 10s、TLS 握手 10s、响应头超时（首字节）默认 120s 可配（thinking 模型可能长时间无输出）、流空闲超时默认 300s 可配、单请求最长流时长默认 0（不限）可配上限；非流式整体超时默认 300s 可配 |
| 心跳/空闲 | 回环直连不强制心跳；经平台 Ingress 时需穿透 100s 空闲限制（F21）：仅对跨协议翻译流在协议允许处发心跳（Anthropic `event: ping`、SSE 注释 `: keepalive\n\n`）；同协议直通若经 Ingress，可配置「静默超阈值后插入 SSE 注释帧」，但需评估客户端解析器对注释的容忍（U13） |
| 流中错误 | HTTP 200 已提交后不能改状态码：按入口协议发送流内错误（Anthropic `event: error`；OpenAI `data: {"error":...}` 后 `[DONE]`；Gemini 错误对象事件）并关闭；日志记 `stream_error` |
| 上游连接池 | 全局共享 `http.Transport`：`MaxIdleConns`/`MaxIdleConnsPerHost` 可配、`IdleConnTimeout`、`ForceAttemptHTTP2`；`DisableCompression=true`（防止透明 gzip 阻塞逐块刷新，且上游多为 JSON/SSE）；`Proxy=ProxyFromEnvironment`（U5） |
| 并发保护 | 全局并发流信号量默认 64；每客户端可选限流；超限返回 429/503（按入口协议格式） |

### 5.6 安全设计

| 面 | 措施 |
| :--- | :--- |
| 监听面 | `127.0.0.1:{port}` 默认仅回环；不绑定 `0.0.0.0`；`dataPlaneEnabled` 默认 false；控制面不公网直连 |
| 控制面鉴权 | 只信任平台注入的 `X-LWT-Internal-Secret`（与进程 `LWT_INTERNAL_SECRET` 恒定时间比较）；或本地管理令牌（`state/admin.token`，`0600`，可用 `AI_GATEWAY_ADMIN_TOKEN` 覆盖，仅用于本地运维/测试）；**不复制** agents-hub 的结构化 JWT 形状判断。经 Ingress 时平台已校验 `platform_session` 且剥离伪造 `X-LWT-*` 头（F19–F20） |
| 数据面鉴权 | 强制 ClientKey；Key 生成：32 字节随机 + 前缀 `lwt_gw_`，明文只在创建响应出现一次；存储：`sha256(key)` 十六进制，比较时哈希后 `subtle.ConstantTimeCompare`；支持 `revoked`、过期时间（Phase 2）、`allowedAliases`/`allowedProtocols`；无匿名模式 |
| 上游 Key | `SecretsVault`：`state/secrets.key` 32 字节随机（`0600`，`O_EXCL` 创建）→ AES-256-GCM；AAD 绑定 `channel:<id>:v1` 防密文跨渠道替换；存储 `secrets.json`（`0600`，目录 `0700`）；写接口空值表示保留原 Key，清空需显式 `clearKey=true`；任何接口只回 `hasKey`，不返回前缀/尾号/长度（降低侧信道） |
| Ingress 暴露策略 | 默认只声明控制台路由 `path="/"`、`auth=platform_session`、`transport=subpath_proxy`。**不默认声明数据面 Ingress 路由**：平台 `secret_token` 只认平台内部密钥而非 ClientKey，`auth=none` 会让数据面直接暴露；如确需外部访问（U15），显式增加 `/v1` 路由并同时满足：应用层强制 ClientKey + `allowedSubnets` 限制 + 文档告警；并注意平台静态清单不能随 `dataPlaneEnabled` 动态开关 |
| SSRF 防护 | 渠道 Base URL 校验：scheme 仅允许 `https`；`http` 需渠道显式 `allowInsecureHttp=true`；解析主机并拒绝 loopback/link-local/unspecified/multicast/云元数据（`169.254.169.254`）与默认私网段；若需访问本地模型服务，用渠道级 `allowPrivate=true` 或 CIDR 白名单显式放行；自定义 `DialContext` 对解析结果复检并直连选定 IP（防 DNS rebinding）；`CheckRedirect` 拒绝所有跳转（返回 `ErrUseLastResponse`，不跟随）；出站头白名单；不把客户端 `Host`/`Cookie`/`X-LWT-*`/`X-Forwarded-*` 传出 |
| 请求/响应头 | 入站只读取协议必需头（`Content-Type`、`Accept`、`anthropic-version`、`anthropic-beta`、`openai-beta`、`user-agent` 白名单）；出站固定/白名单化；响应头只透传 `content-type`、`request-id`/`x-request-id`、`retry-after`、限流相关头；**不透传 `Set-Cookie`** |
| 日志与错误脱敏 | 请求日志只记元数据（ID、客户端 Key ID、别名、渠道 ID、上游模型、状态码、错误码、耗时、TTFB、bytes、token 数、stream 标记）；绝不记 prompt/response 正文、不记 headers、不记 query；日志行输出前过 `maskSecret`；控制面审计只记动作/目标/结果；错误消息回显前确保不含 Key/上游响应敏感头 |
| 响应体/资源限制 | 请求体 16 MiB；非流式响应体读取上限（如 64 MiB）防止内存放大；并发信号量；单请求超时预算；`ReadHeaderTimeout 10s`；`IdleTimeout 120s`；进程使用 Go 标准库 pprof 默认关闭或仅本地调试开关（默认关） |
| 审计 | 渠道/别名/ClientKey/设置的所有写操作记审计（时间、动作、对象 ID、结果、来源 IP/UA 可选、无敏感值）；数据面不记正文 |
| 容器内边界 | 说明回环不是强隔离（I10）：同容器其他进程可访问端口，因此数据面 Key、控制面内部密钥校验缺一不可；`permissions` 仅声明，不作为安全保证 |
| 凭据卫生 | 仓储/文档/测试夹具只用占位符；不读/不写 `env/.env*`；`Acceptance` 运行时随机密钥并在日志脱敏 |

### 5.7 对现有 `agents-hub` 与 LWT 宿主的影响

| 对象 | 影响 | 缓解 |
| :--- | :--- | :--- |
| `agents-hub` | 无需改代码即可作为消费者配置层：Provider `baseUrl` 指向网关；但需人工/文档说明不同 Agent 的 Base URL 归一化（Claude 剥 `/v1`、Codex 保留 `/v1`、agy 用根地址） | 本方案不改 agents-hub；未来 Phase 2 可在 agents-hub UI 增加「使用本地 AI 网关」快捷预设（独立变更，需用户批准） |
| `agents-hub` 已有明文 secrets | 与本网关无关，但会并存两种凭据形态；不把网关上游 Key 写入 agents-hub | 网关自己的 vault 独立；agents-hub 的 key 只是客户端 Key，建议后续单独迁移（U10） |
| LWT WebHost | 控制台路由占用 `/plugins/ai-gateway/`；无宿主源码改动 | 使用标准 manifest；不触碰保留路由 |
| 端口池 | 占用 `18096`；`strict` 冲突时拒绝启动 | UI/文档明确错误；必要时调整端口并同步消费者配置 |
| 资源 | 新增常驻进程；预计基线内存 20–40MiB，建议 `limits.memory=512Mi`、`pids=120`、`cpu=1000m`；高并发流需压测后调整 | 用 cgroup 限额；全局并发信号量；请求体/响应体上限；热更新观察内存 |
| 热更新 | 重启会中断在途 SSE；`deploy-remote.ps1 -HotUpdatePlugin ai-gateway` 可用（需 `cmd/ai-gateway/main.go` 布局） | 文档/UI 提示；优先空闲窗口；保留旧二进制与状态备份；不改变 `agents-hub` 的 Provider 配置 |
| 共享环境 | 若消费者插件通过 `envRefs` 注入网关地址/Key，需其 manifest 声明 `envRefs` | MVP 不强制；作为 Phase 2 集成选项 |

### 5.8 关键风险与缓解

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| 协议转换有损（thinking 签名、工具 schema、远程图片） | 客户端 400 或模型行为异常 | 同协议直通；跨协议明确降级并返回 `warnings`（或日志）；默认拒绝远程图片跨协议；不伪造签名 |
| 流式事件顺序/终止符差异 | 客户端挂起或解析错误 | 事件状态机单测覆盖；完整终止序列（OpenAI `[DONE]`、Anthropic `message_stop`、Gemini 结束事件）；超时/断连清理 |
| 解析器边界（SSE 分块跨事件、CRLF、注释、空行） | 解析错位 | 使用增量行解析器；黄金样本 + 随机分块测试 |
| 数据面误暴露 | 凭据/额度滥用 | 默认回环 + 默认关闭 + 强制 ClientKey + 不默认声明 Ingress 数据路由 |
| 外部暴露路径鉴权不匹配 | 平台 `secret_token` ≠ ClientKey | 见 §5.6；若外部暴露必须应用层 Key + CIDR + 明确决策 |
| 热更新中断长流 | 用户可见失败 | 文档/UI 警示；客户端重试；不宣称零中断 |
| 端口冲突/漂移 | 所有 Agent 失联 | `portConflictPolicy: strict`；`/health` 与 UI 显示实际监听地址 |
| 上游凭据泄露 | 高 | AES-GCM vault、`0600`、无回显、日志脱敏、错误消息净化 |
| 资源耗尽（大请求/多流） | OOM/CPU | 请求体/响应体上限、并发信号量、cgroup、超时预算；Phase 2 加限流细化 |
| 第三方依赖供应链 | 风险 | MVP 零第三方依赖；若未来引入库需评审许可证与版本锁定 |

---

## 6. 规范建模

### 6.1 C4 上下文与组件图

```mermaid
flowchart TB
    subgraph Actors["外部/内部参与者"]
        ADMIN["管理员浏览器"]
        AGENTS["本机 Agent CLI / 插件<br/>claude / codex / cmdc / opencode / dsh / paseo / agy"]
        EXTCLI["可选外部客户端<br/>(Phase 3, 需显式授权)"]
    end

    subgraph LWT["LWT 宿主容器"]
        ING["PluginIngressMiddleware<br/>/plugins/ai-gateway/*<br/>platform_session → 注入 X-LWT-Internal-Secret"]
        AH["agents-hub<br/>(现有 Provider 配置中心)"]
        subgraph GW["plugins/ai-gateway 单进程 :18096"]
            CP["控制面 /api/* + UI"]
            DP["数据面 /v1/* /v1beta/*"]
            AUTH["auth<br/>ClientKey SHA-256 + 限流"]
            ROUTE["route<br/>别名解析 + 渠道选择"]
            IR["protocol<br/>同协议直通 / 跨协议 IR"]
            UP["upstream<br/>SSRF + Transport + 熔断"]
            SNAP["Snapshot atomic.Pointer"]
            VAULT["SecretsVault<br/>AES-256-GCM, 0600"]
            OBS["obs<br/>环形日志/审计/脱敏"]
        end
    end

    subgraph Upstreams["上游 LLM 渠道"]
        U1["OpenAI 兼容 /v1/chat/completions|responses"]
        U2["Anthropic /v1/messages"]
        U3["Gemini /v1beta/models:generateContent"]
        U4["私有/本地兼容端点<br/>(显式 allowPrivate)"]
    end

    ADMIN -->|HTTPS 平台会话| ING -->|平台已鉴权 + 内部密钥| CP
    CP <-->|原子写/快照| SNAP
    CP <-->|加密/解密| VAULT
    CP --> OBS
    AGENTS -->|回环 127.0.0.1:18096| DP
    EXTCLI -.->|可选/默认关闭| ING
    AH -.->|渲染 Provider baseUrl + ClientKey| AGENTS
    DP --> AUTH --> ROUTE --> IR --> UP
    ROUTE --> SNAP
    UP --> OBS
    UP -->|HTTPS 白名单/SSRF 校验| U1
    UP --> U2
    UP --> U3
    UP --> U4
```

```mermaid
flowchart LR
    subgraph RequestPath["请求处理链（数据面）"]
        A["http.Server :18096"] --> B["请求体上限<br/>MaxBytesReader"]
        B --> C["鉴权<br/>ClientKey 哈希比对"]
        C --> D["限流/并发信号量"]
        D --> E["解析协议 + model<br/>(body / URL path)"]
        E --> F["Alias 路由选择<br/>enabled + health"]
        F --> G{"入口协议 == 上游协议?"}
        G -->|是| H["Fast Path<br/>仅改 model，透传响应"]
        G -->|否| I["Canonical IR 解码/编码"]
        H --> J["Upstream Transport<br/>SSRF/熔断/超时"]
        I --> J
        J --> K["流式: 逐块 Flush<br/>非流式: 完整读取"]
        K --> L["响应头白名单<br/>+ 记录元数据"]
    end
```

### 6.2 请求/流式转换时序图

**A. 同协议直通流式（如 OpenAI Chat → OpenAI Chat 渠道）**

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端 (OpenAI SDK/CLI)
    participant G as ai-gateway :18096
    participant V as SecretsVault
    participant U as 上游 OpenAI 兼容渠道

    C->>G: POST /v1/chat/completions (Authorization: Bearer lwt_gw_***, model=alias, stream=true)
    G->>G: MaxBytesReader 校验；SHA-256(ClientKey) 恒定时间比对；限流
    G->>G: 解析 JSON (UseNumber)；alias → (channel, upstream_model)
    G->>G: 渠道健康检查（closed/half_open 才可用）
    G->>V: 解密 channel.apiKey（请求瞬间）
    G->>G: 改写 body.model=upstream_model；过滤头；SSRF 校验
    G->>U: POST {baseUrl}/v1/chat/completions (channel key)
    U-->>G: 200 text/event-stream（逐块）
    G->>G: 移除响应缓冲；写头；Flush
    loop 每个上游数据块
        U-->>G: chunk bytes
        G->>C: 原样字节（同协议不改写）
        G->>G: Write + Flush；更新 bytes/可选 usage 观察
    end
    U-->>G: data: [DONE]
    G->>C: data: [DONE]
    G->>G: 记录请求元数据（无正文）
    Note over C,G: 若客户端断开 → cancel 上游 context
```

**B. 跨协议转换流式（如 Anthropic Messages 入口 → OpenAI Chat 上游，翻译双向）**

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端 (Claude Code / Anthropic SDK)
    participant G as ai-gateway :18096
    participant U as 上游 OpenAI 兼容渠道

    C->>G: POST /v1/messages (x-api-key: lwt_gw_***, model=alias, stream=true)
    G->>G: 鉴权/限流/路由；SSRF 校验
    G->>G: Anthropic IngressAdapter.Decode → CanonicalRequest
    G->>G: OpenAI UpstreamAdapter.Encode → /v1/chat/completions body
    G->>U: POST /v1/chat/completions (stream=true, stream_options.include_usage 可选)
    U-->>G: 200 text/event-stream
    G->>C: 200 text/event-stream（先写协议头，等待首个可编码事件）
    loop OpenAI 流式 chunk
        U-->>G: data: chunk (delta.content / tool_calls / finish_reason)
        G->>G: OpenAI SSE Decode → CanonicalEvent[]
        G->>G: Anthropic SSE Encode → message_start / content_block_* / message_delta / message_stop
        G->>C: 逐事件写出 + Flush
    end
    U-->>G: data: [DONE]
    G->>G: 映射 finish_reason → stop_reason；usage → usage
    G->>C: message_stop
    G->>G: 记录元数据（usage/latency/TTFB）
```

**C. 渠道测试（控制面）**

```mermaid
sequenceDiagram
    participant B as 管理员浏览器
    participant I as 平台 Ingress
    participant G as ai-gateway 控制面
    participant V as SecretsVault
    participant U as 上游

    B->>I: POST /plugins/ai-gateway/api/channels/{id}/test
    I->>I: platform_session 校验；剥离客户端 X-LWT-*；注入 X-LWT-Internal-Secret
    I->>G: POST /api/channels/{id}/test
    G->>G: 校验内部密钥（恒定时间）
    G->>V: 解密渠道 Key
    G->>U: GET 探测路径（8s 超时，不跟随重定向）
    U-->>G: 状态码
    G-->>B: 200 {ok, statusCode, latencyMs, message}（不含 Key）
```

### 6.3 渠道健康/熔断状态机

```mermaid
stateDiagram-v2
    [*] --> Disabled: 管理员 enabled=false
    Disabled --> Closed: 管理员 enable（重置失败计数）
    Closed --> Closed: 请求成功（清零失败计数）
    Closed --> Open: 可重试失败（连接/超时/5xx/429）达阈值<br/>或 401/403 鉴权失败阈值
    Open --> HalfOpen: 冷却到期（Retry-After 或默认 cooldown）
    HalfOpen --> Closed: 单探测请求成功
    HalfOpen --> Open: 探测失败（重置冷却）
    Open --> Disabled: 管理员禁用
    HalfOpen --> Disabled: 管理员禁用
    Closed --> Disabled: 管理员禁用
```

**语义约束**：

- `enabled`（管理员意图）与 `health`（观测状态）分离；禁用渠道不参与路由；启用后从 `Closed` 开始。
- 失败分类：`retryable`（连接失败、TLS、超时、408、429、500、502、503、504、529）；`non_retryable`（400/404/413/422 等客户端错误不记渠道失败）；`auth_failed`（401/403 记入渠道级计数器，连续达到阈值后熔断并在 UI 提示检查 Key，但不回显 Key）。
- 429 优先采用 `Retry-After` 作为冷却时长（上限可配）。
- 半开态只允许一个探测请求通过；其它请求选择下一候选渠道；所有候选均不可用 → 503 `no_available_channel`。
- 熔断状态只在进程内存中保存；重启后重置为 `Closed`（避免持久化过期故障），`last_error` 可写入诊断日志但不含敏感内容；Phase 2 可持久化最近错误码。

### 6.4 数据流图（DFD）

```mermaid
flowchart LR
    subgraph External["不可信/外部边界"]
        CL["客户端请求<br/>ClientKey + prompt"]
        ADM["管理员控制台<br/>平台会话 Cookie"]
    end

    subgraph GW["ai-gateway 信任域（容器内回环）"]
        P1["1. 入口鉴权/限流"]
        P2["2. 协议适配 & 模型别名解析"]
        P3["3. 路由/熔断选择"]
        P4["4. 请求改写/翻译"]
        P5["5. 上游调用 + SSRF 校验"]
        P6["6. 响应/流编码"]
        D1[("设置/渠道/别名<br/>clients.json")]
        D2[("SecretsVault<br/>密文 + 0600")]
        D3[("元数据日志<br/>ring/审计")]
    end

    subgraph Up["上游边界"]
        U["上游 LLM API"]
    end

    CL -->|"ClientKey(哈希校验) + body"| P1 --> P2 --> P3 --> P4 --> P5
    ADM -->|"平台会话 → Ingress 注入内部密钥"| P6
    P3 <-->|"只读快照"| D1
    P5 <-->|"解密 channel key"| D2
    P5 -->|"HTTPS（凭据替换/头白名单）"| U
    U -->|"SSE/JSON"| P6 --> CL
    P1 -->|"无正文元数据"| D3
    P2 --> D3
    P5 --> D3
    P4 -. "脱敏后审计(写操作)" .-> D3
```

**信任边界与数据分类**：

- 客户端 prompt/response：仅内存中转，不落盘、不写日志。
- ClientKey：仅在入口哈希比对；明文只返回一次。
- 上游 Key：仅密文落盘；管理员 API 只暴露 `hasKey`。
- 配置（渠道/别名/客户端哈希/日志元数据）：JSON 落盘（目录 `0700`，`secrets.json`/`secrets.key` 为 `0600`）。

### 6.5 核心数据模型（ER）

```mermaid
erDiagram
    SETTINGS {
        bool dataPlaneEnabled
        string listen
        int maxBodyBytes
        int maxConcurrency
        int connectTimeoutMs
        int firstByteTimeoutMs
        int streamIdleTimeoutMs
        bool allowPrivateUpstreamsDefault
        string logLevel
    }

    CHANNEL {
        string id PK
        string name
        string upstreamProtocol "openai_chat|openai_responses|anthropic_messages|gemini_native"
        string baseUrl
        string authStyle "bearer|x-api-key|x-goog-api-key"
        bool enabled
        bool allowInsecureHttp
        bool allowPrivate
        string keyCiphertext
        int keyVersion
        int priority
        json allowedModels
        json extraHeaders
        int timeoutMs
        string createdAt
        string updatedAt
    }

    ROUTE_ALIAS {
        string alias PK
        bool enabled
        string strategy "priority"
        json targets "[{channelId, upstreamModel, priority}]"
        string updatedAt
    }

    CLIENT_KEY {
        string id PK
        string name
        string keyHash
        string keyPrefixHint
        string status "active|revoked"
        json allowedAliases
        json allowedProtocols
        int rateLimitRpm
        string createdAt
        string lastUsedAt
    }

    REQUEST_LOG {
        string requestId PK
        string clientKeyId
        string alias
        string channelId
        string upstreamModel
        string ingressProtocol
        string upstreamProtocol
        bool stream
        int httpStatus
        string errorCode
        int latencyMs
        int ttfbMs
        int bytesIn
        int bytesOut
        int promptTokens
        int completionTokens
        int totalTokens
        bool clientCancelled
        string createdAt
    }

    AUDIT_ENTRY {
        int id PK
        string action
        string target
        string result
        string createdAt
    }

    CHANNEL ||--o{ ROUTE_ALIAS : "被 targets 引用"
    CLIENT_KEY ||--o{ REQUEST_LOG : "产生"
    ROUTE_ALIAS ||--o{ REQUEST_LOG : "被路由"
    CHANNEL ||--o{ REQUEST_LOG : "被选择"
```

**持久化文件（状态目录 `{stateDir}`）**：

| 文件 | 内容 | 权限 |
| :--- | :--- | :--- |
| `settings.json` | `SETTINGS` | 目录 0700，文件 0600 |
| `channels.json` | 渠道非敏感字段（不含 Key） | 0600 |
| `routes.json` | 别名与目标 | 0600 |
| `clients.json` | ClientKey 哈希、作用域、状态 | 0600 |
| `secrets.key` | 32 字节 AES-256 主密钥 | 0600 |
| `secrets.json` | `{channelId: {v, nonce, ciphertext}}`（AAD 绑定渠道） | 0600 |
| `audit.json` | 审计条目（有上限） | 0600 |
| `logs.ring.json` | 请求元数据环形日志（上限 500） | 0600 |
| `admin.token` | 本地管理令牌（可选，仅本地直连/测试） | 0600 |

> 不使用 SQLite/关系库：数据量级为个位数～几十个渠道、少量别名/Key，原子 JSON 与 `mcp-bridge`/`agents-hub` 一致即可；未来若需持久审计/多实例再评估。

### 6.6 协议映射判定表

> 以下为协议规范级映射设计；**具体字段可用性与流事件细节需按 U6–U9 在受控环境验证**。`null`/未支持字段跨协议时默认丢弃并在日志记 `dropped_fields`（不打印值）。

#### 6.6.1 端点与路径

| 入口 | 入口路径 | 上游协议 | 上游路径与模型传递 |
| :--- | :--- | :--- | :--- |
| OpenAI Chat | `POST /v1/chat/completions` | OpenAI Chat | `{base}/v1/chat/completions`，body `model` |
| OpenAI Chat | 同上 | OpenAI Responses | `{base}/responses`（按上游 base 归一化），body `model` |
| OpenAI Chat | 同上 | Anthropic | `{base}/v1/messages`，body `model` |
| OpenAI Chat | 同上 | Gemini | `{base}/v1beta/models/{upstreamModel}:generateContent`（非流式）/`:streamGenerateContent?alt=sse`（流式） |
| OpenAI Responses | `POST /v1/responses` | OpenAI Responses | `{base}/responses`（同协议直通；`previous_response_id` 仅同渠道允许） |
| OpenAI Responses | 同上 | OpenAI Chat | `{base}/v1/chat/completions`（无状态转换；拒绝 `previous_response_id`/`store`/`background`） |
| OpenAI Responses | 同上 | Anthropic | `{base}/v1/messages`（无状态转换；同上拒绝） |
| OpenAI Responses | 同上 | Gemini | Gemini generateContent（无状态；同上拒绝） |
| Anthropic | `POST /v1/messages` | Anthropic | `{base}/v1/messages`，body `model` |
| Anthropic | 同上 | OpenAI Chat | `{base}/v1/chat/completions` |
| Anthropic | 同上 | OpenAI Responses | `{base}/responses`（Phase 2） |
| Anthropic | 同上 | Gemini | Gemini generateContent |
| Anthropic | `POST /v1/messages/count_tokens` | 任意 | MVP 拒绝 `501 unsupported_endpoint`（可本地估算后置） |
| Gemini | `POST /v1beta/models/{model}:generateContent` | Gemini | `{base}/v1beta/models/{upstreamModel}:generateContent` |
| Gemini | `POST /v1beta/models/{model}:streamGenerateContent` | Gemini | `{base}/v1beta/models/{upstreamModel}:streamGenerateContent?alt=sse`（若入口未带 `alt=sse`，MVP 可返回 `400 sse_required` 或按 Phase 2 聚合） |
| Gemini | 同上 | OpenAI Chat / Anthropic / Responses | 对应端点；流式按入口 `alt=sse` 输出 SSE |
| 模型列表 | `GET /v1/models` | — | 返回别名列表；带 `anthropic-version` 头时按 Anthropic 形状，否则 OpenAI 形状 |
| Gemini 模型列表 | `GET /v1beta/models` | — | 返回 `{models:[{name:"models/{alias}",...}]}` |

**Base URL 归一化**：渠道 `baseUrl` 允许带或不带 `/v1`、`/v1beta` 后缀；适配器负责：Anthropic 剥尾部 `/v1` 后拼 `/v1/messages`；OpenAI 保留/补全 `/v1`；Gemini 剥尾部 `/v1beta`/`/v1` 后拼 `/v1beta/models/...`；拒绝含用户信息（`user:pass@`）的 URL 与查询参数（或显式白名单）。这与 agents-hub `stripAPIVersion`/`AgyGatewayRoot` 的经验一致（F6、F7）。

#### 6.6.2 请求字段映射

| 概念 | OpenAI Chat | OpenAI Responses | Anthropic Messages | Gemini generateContent |
| :--- | :--- | :--- | :--- | :--- |
| 系统指令 | `messages[role=system/developer]` | `instructions` / `input` system 项 | 顶层 `system`（string 或 text blocks） | `systemInstruction.parts` |
| 对话轮次 | `messages[{role,content,...}]` | `input[]`（message/function_call_output 等） | `messages[{role:user|assistant,content:blocks}]` | `contents[{role:user|model,parts}]` |
| 用户文本 | `content` 字符串或 `[{type:"text",text}]` | `input` message content parts `input_text` | `content:[{type:"text",text}]` | `parts:[{text}]` |
| 图片 | `image_url`（URL 或 `data:<mime>;base64,...`） | `input_image` | `image.source`（`base64` 或 `url`） | `inlineData{mimeType,data}` / `fileData` |
| 文件/PDF | `input_file` | `input_file` | `document` block | `inlineData`/`fileData` |
| 模型 | `model` | `model` | `model` | URL path `{model}`（body 无 model） |
| 最大输出 | `max_tokens` / `max_completion_tokens` | `max_output_tokens` | `max_tokens`（必填） | `generationConfig.maxOutputTokens` |
| 采样 | `temperature`、`top_p`、`seed` | 同左（`temperature`/`top_p`） | `temperature`、`top_p`、`top_k` | `generationConfig.temperature/topP/topK/seed` |
| 停止序列 | `stop` | —（`truncation` 等） | `stop_sequences` | `generationConfig.stopSequences` |
| 工具定义 | `tools:[{type:"function",function:{name,description,parameters}}]` | `tools:[{type:"function",name,description,parameters}]` | `tools:[{name,description,input_schema}]` | `tools:[{functionDeclarations:[{name,description,parameters}]}]` |
| 工具选择 | `tool_choice: "auto|none|required|{type:function,...}"` | 同左（含 `auto`/`required`） | `tool_choice:{type:auto|any|tool|none,name?}` | `toolConfig.functionCallingConfig:{mode:AUTO|ANY|NONE,allowedFunctionNames?}` |
| 并行工具 | `parallel_tool_calls` | `parallel_tool_calls` | `tool_choice.disable_parallel_tool_use`（反向映射） | 不支持（丢弃） |
| 思考/推理 | `reasoning_effort`（部分模型） | `reasoning:{effort,summary}` | `thinking:{type:"enabled",budget_tokens}` | `generationConfig.thinkingConfig:{thinkingBudget,includeThoughts}` |
| 输出格式 | `response_format:{type:json_object|json_schema,...}` | `text.format` | 不直接支持（可用工具变通，MVP 丢弃并告警） | `generationConfig.responseMimeType/responseSchema` |
| 元数据 | `metadata`、`user` | `metadata`、`safety_identifier` | `metadata:{user_id}` | `safetySettings`、`cachedContent` |
| 流式 | `stream:true`（`stream_options.include_usage`） | `stream:true` | `stream:true` | `:streamGenerateContent?alt=sse` |
| 其他 | `n`、`logprobs`、`presence_penalty`、`frequency_penalty` | `store`、`previous_response_id`、`background` | `anthropic-beta` 头、`service_tier` | `candidateCount`、`topK` |

**跨协议降级规则**：

- `n > 1`：Anthropic/Gemini 不支持多候选时返回 `400 unsupported_parameter`（不静默只返回 1 个）。
- 远程图片 URL 跨协议：不主动抓取（SSRF/隐私风险）；仅接受 base64/data URL；远程 URL 返回 `400 unsupported_content`（Phase 3 可加受控 fetch）。
- Thinking/签名：跨协议默认不传递历史 thinking 块（避免伪造签名导致 400），只在同协议直通保留；Phase 2 可配置「保留文本、丢弃签名」。
- 工具 schema：Gemini `parameters` 仅支持 OpenAPI 子集，需要递归清洗（移除 `$schema`、`additionalProperties`、不支持的 `oneOf/anyOf` 组合，或转 `anyOf` 降级），并记录 `schema_simplified`。
- 未知字段：同协议保留；跨协议丢弃并在请求日志中记录字段名（不记值）。

#### 6.6.3 工具调用与 thinking 映射

| 场景 | 映射 |
| :--- | :--- |
| 工具调用（非流式） | OpenAI `message.tool_calls[{id,type:"function",function:{name,arguments(JSON string)}}]` ↔ Anthropic `assistant.content[{type:"tool_use",id,name,input(object)}]` ↔ Gemini `model.parts[{functionCall:{name,args(object),id?}}]` ↔ Responses `output[{type:"function_call",call_id,name,arguments}]` |
| 工具结果 | OpenAI `messages[{role:"tool",tool_call_id,content}]` ↔ Anthropic `user.content[{type:"tool_result",tool_use_id,content,is_error?}]` ↔ Gemini `user.parts[{functionResponse:{name,response,id?}}]` ↔ Responses `input[{type:"function_call_output",call_id,output}]` |
| 工具调用流式 | OpenAI `choices[].delta.tool_calls[{index,id,function:{name,arguments_delta}}]`；Anthropic `content_block_start(tool_use)+input_json_delta+content_block_stop`；Gemini `functionCall` 通常单块给出完整 `args`（对象）。**OpenAI/Anthropic → Gemini** 需缓冲参数增量直至完整再发 `functionCall`；**Gemini → OpenAI/Anthropic** 需将对象序列化为 arguments 字符串/JSON 增量。 |
| 工具 ID | Anthropic/Responses 必须有稳定 `id`；Gemini 部分版本不带 `id` → 网关生成 `call_<seq>`，回传 Gemini 时按 `functionResponse.name` 对应（必要时在会话内维护短期映射或仅按名称）。 |
| Thinking（Anthropic） | `content:[{type:"thinking",thinking,signature},{type:"redacted_thinking",data}]`；同协议直通保留；跨协议丢弃签名块。 |
| Reasoning（OpenAI） | Chat：`message.reasoning_content`（部分兼容端点）；Responses：`output[{type:"reasoning",summary/content}]`；转 Anthropic 仅转 thinking 文本且无签名（可能被 Anthropic 拒绝用于下一轮）→ 默认只返回给当前响应展示，不纳入下一轮上游历史。 |
| Thinking（Gemini） | `parts[{text, thought:true, thoughtSignature?}]`；`thoughtSignature` 为不透明签名，仅同协议保留；跨协议丢弃。 |

#### 6.6.4 结束原因（stop/finish reason）映射

| 语义 | OpenAI Chat `finish_reason` | OpenAI Responses `status/incomplete_details` | Anthropic `stop_reason` | Gemini `finishReason` |
| :--- | :--- | :--- | :--- | :--- |
| 正常结束 | `stop` | `completed` | `end_turn` | `STOP` |
| 达到长度上限 | `length` | `incomplete` + `max_output_tokens` | `max_tokens` | `MAX_TOKENS` |
| 工具调用 | `tool_calls`（旧 `function_call`） | `completed` + 含 `function_call` 输出 | `tool_use` | `STOP` + 含 `functionCall` part |
| 停止序列 | `stop` | `completed` | `stop_sequence` | `STOP`（无独立停止原因） |
| 内容过滤 | `content_filter` | `incomplete` + `content_filter` | `refusal` / `end_turn`（按版本） | `SAFETY` / `PROHIBITED_CONTENT` / `BLOCKLIST` / `RECITATION` |
| 其他/异常 | `null` 或错误 | `failed` | `pause_turn` / `model_context_window_exceeded` | `MALFORMED_FUNCTION_CALL` / `OTHER` / `LANGUAGE` |

**规则**：上游返回未知枚举时保留原值到日志、入口协议映射为最接近值（`stop`/`end_turn`/`STOP`），并带 `warnings`（非流式响应可附注，流式仅日志）。

#### 6.6.5 Usage 映射

| 语义 | OpenAI Chat / Responses | Anthropic | Gemini |
| :--- | :--- | :--- | :--- |
| 输入 | `prompt_tokens` / `input_tokens` | `input_tokens` | `promptTokenCount` |
| 输出 | `completion_tokens` / `output_tokens` | `output_tokens` | `candidatesTokenCount`（思考 token 另计见下） |
| 缓存命中 | `prompt_tokens_details.cached_tokens` / `input_tokens_details.cached_tokens` | `cache_read_input_tokens` | `cachedContentTokenCount` |
| 缓存写入 | — | `cache_creation_input_tokens` | — |
| 推理 token | `completion_tokens_details.reasoning_tokens` / `output_tokens_details.reasoning_tokens` | 含在 `output_tokens` 内 | `thoughtsTokenCount` |
| 总计 | `total_tokens` | 通常为两者之和（网关计算） | `totalTokenCount` |

**流式统计**：Anthropic `message_start` 带输入 usage、`message_delta` 带输出 usage；OpenAI Chat 仅在 `stream_options.include_usage=true` 时尾部有 usage chunk（网关**不擅自**改写客户端请求；如客户端未请求则日志 usage 记 0/未知）；Gemini `usageMetadata` 通常在末块或每块，取最后一次非空值。网关只做观测统计，**MVP 不做硬配额**（无本地 tokenizer，估算会与真实计费不符）。

#### 6.6.6 错误码映射

**内部规范错误码**：`invalid_request`、`unsupported_parameter`、`unsupported_endpoint`、`unsupported_feature`、`unauthorized`、`client_key_invalid`、`client_key_revoked`、`forbidden_scope`、`model_not_found`、`no_available_channel`、`gateway_disabled`、`request_too_large`、`rate_limited`、`upstream_auth_failed`、`upstream_rate_limited`、`upstream_timeout`、`upstream_unavailable`、`upstream_error`、`context_length_exceeded`、`content_filtered`、`stream_error`、`internal_error`。

| HTTP | 内部码示例 | OpenAI 形状 | Anthropic 形状 | Gemini 形状 |
| :--- | :--- | :--- | :--- | :--- |
| 400 | `invalid_request` / `unsupported_parameter` | `{"error":{"message":..,"type":"invalid_request_error","param":..,"code":..}}` | `{"type":"error","error":{"type":"invalid_request_error","message":..}}` | `{"error":{"code":400,"message":..,"status":"INVALID_ARGUMENT"}}` |
| 401 | `client_key_invalid` / `unauthorized` | `type:"authentication_error"` | `authentication_error` | `UNAUTHENTICATED` |
| 403 | `forbidden_scope` | `type:"permission_error"` | `permission_error` | `PERMISSION_DENIED` |
| 404 | `model_not_found` / `unsupported_endpoint` | `type:"not_found_error"` / `invalid_request_error` | `not_found_error` | `NOT_FOUND` |
| 413 | `request_too_large` | `type:"invalid_request_error"` | `request_too_large` | `FAILED_PRECONDITION` / `OUT_OF_RANGE` |
| 429 | `rate_limited` / `upstream_rate_limited` | `type:"rate_limit_error"` | `rate_limit_error` | `RESOURCE_EXHAUSTED` |
| 500/502/503/504 | `upstream_*` / `internal_error` | `type:"api_error"` / `server_error` | `api_error` / `overloaded_error`（529 上游映射为 503 或 429） | `INTERNAL` / `UNAVAILABLE` / `DEADLINE_EXCEEDED` |
| 流中错误 | `stream_error` | 发送 `data: {"error":{...}}` 后 `data: [DONE]`（并关闭） | `event: error\ndata: {"type":"error","error":{...}}` | 发送 `{"error":{...}}` 后关闭 |

**规则**：上游 4xx 尽量透传语义但不透传上游原始 body（避免 echo prompt/Key 片段）；`Retry-After` 保留；上游 529 作为 overloaded 语义处理，不直接暴露为未知 5xx。

### 6.7 核心契约

#### 6.7.1 控制面 OpenAPI 摘要（YAML 片段）

```yaml
openapi: 3.0.3
info:
  title: LWT AI Gateway Control API
  version: 1.0.0
servers:
  - url: http://127.0.0.1:18096
security:
  - InternalSecret: []
  - LocalAdminToken: []

paths:
  /health:
    get:
      security: []
      summary: 公开健康检查（只回非敏感状态）
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                required: [ok, version, dataPlaneEnabled, snapshotVersion]
                properties:
                  ok: { type: boolean }
                  version: { type: string }
                  dataPlaneEnabled: { type: boolean }
                  snapshotVersion: { type: integer }

  /api/status:
    get:
      summary: 控制面聚合状态
      responses:
        '200': { description: OK }
        '401': { description: 未授权 }

  /api/channels:
    get:
      summary: 列出渠道（永不返回上游 Key）
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                properties:
                  ok: { type: boolean }
                  channels:
                    type: array
                    items: { $ref: '#/components/schemas/ChannelView' }
    put:
      summary: 创建/更新渠道（需 confirm=true）
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [id, name, upstreamProtocol, baseUrl, authStyle]
              properties:
                id: { type: string, pattern: '^[a-z0-9][a-z0-9_-]{1,63}$' }
                name: { type: string }
                upstreamProtocol:
                  type: string
                  enum: [openai_chat, openai_responses, anthropic_messages, gemini_native]
                baseUrl: { type: string }
                authStyle:
                  type: string
                  enum: [bearer, x-api-key, x-goog-api-key]
                apiKey:
                  type: string
                  description: 写专用；留空表示保留已有 Key
                clearKey: { type: boolean, default: false }
                enabled: { type: boolean, default: true }
                allowInsecureHttp: { type: boolean, default: false }
                allowPrivate: { type: boolean, default: false }
                timeoutMs: { type: integer, minimum: 1000, maximum: 600000 }
                confirm: { type: boolean }
      responses:
        '200': { description: OK }
        '400': { description: 校验失败 }
        '409': { description: 状态冲突 }

  /api/channels/{id}:
    delete:
      summary: 删除渠道（被别名引用时 409）
      responses:
        '200': { description: OK }
        '409': { description: 被引用 }

  /api/channels/{id}/test:
    post:
      summary: 8 秒超时连通性探测（不回显 Key）
      responses:
        '200':
          description: 探测结果
          content:
            application/json:
              schema:
                type: object
                properties:
                  ok: { type: boolean }
                  statusCode: { type: integer }
                  latencyMs: { type: integer }
                  message: { type: string }

  /api/routes:
    get:
      summary: 列出模型别名
      responses:
        '200': { description: OK }
    put:
      summary: 创建/更新别名（需 confirm=true）
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [alias, targets, confirm]
              properties:
                alias: { type: string }
                enabled: { type: boolean, default: true }
                strategy: { type: string, enum: [priority], default: priority }
                targets:
                  type: array
                  minItems: 1
                  items:
                    type: object
                    required: [channelId, upstreamModel, priority]
                    properties:
                      channelId: { type: string }
                      upstreamModel: { type: string }
                      priority: { type: integer }

  /api/clients:
    get:
      summary: 列出 ClientKey（只回 id/name/status/作用域/哈希不可逆）
      responses:
        '200': { description: OK }
    post:
      summary: 创建 ClientKey（明文仅本次响应返回一次）
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [name, confirm]
              properties:
                name: { type: string }
                allowedAliases: { type: array, items: { type: string } }
                allowedProtocols:
                  type: array
                  items: { type: string, enum: [openai_chat, openai_responses, anthropic_messages, gemini_native] }
                rateLimitRpm: { type: integer, minimum: 1, maximum: 100000 }
                confirm: { type: boolean }
      responses:
        '200':
          description: 创建成功；apiKey 仅此一次出现
          content:
            application/json:
              schema:
                type: object
                properties:
                  ok: { type: boolean }
                  id: { type: string }
                  apiKey: { type: string, description: 仅本次返回，形如 lwt_gw_*** }
                  warning: { type: string }

  /api/clients/{id}:
    delete:
      summary: 撤销 ClientKey（立即生效）
      responses:
        '200': { description: OK }

  /api/logs:
    get:
      summary: 查询脱敏请求元数据（默认最近 100 条，最多 500）
      parameters:
        - { name: limit, in: query, schema: { type: integer, maximum: 500 } }
      responses:
        '200': { description: OK }

  /api/audit:
    get:
      summary: 查询控制面审计
      responses:
        '200': { description: OK }

components:
  securitySchemes:
    InternalSecret:
      type: apiKey
      in: header
      name: X-LWT-Internal-Secret
    LocalAdminToken:
      type: http
      scheme: bearer
  schemas:
    ChannelView:
      type: object
      required: [id, name, upstreamProtocol, baseUrl, authStyle, enabled, hasKey, health]
      properties:
        id: { type: string }
        name: { type: string }
        upstreamProtocol: { type: string }
        baseUrl: { type: string }
        authStyle: { type: string }
        enabled: { type: boolean }
        hasKey: { type: boolean }
        health: { type: string, enum: [healthy, degraded, open, half_open, disabled, unknown] }
        lastErrorCode: { type: string }
        updatedAt: { type: string, format: date-time }
```

#### 6.7.2 数据面契约摘要

| 方法 | 路径 | 鉴权 | 请求 | 响应 |
| :--- | :--- | :--- | :--- | :--- |
| GET | `/v1/models` | ClientKey | 无 | OpenAI `{object:"list",data:[{id,object:"model",created,owned_by}]}`；若携带 `anthropic-version` 头则返回 `{data:[{type:"model",id,display_name,created_at}],has_more:false,first_id,last_id}` |
| GET | `/v1beta/models` | ClientKey | 无 | `{models:[{name:"models/{alias}",displayName,description,version,...}]}` |
| POST | `/v1/chat/completions` | ClientKey | OpenAI Chat JSON；`stream` 可选 | OpenAI Chat JSON 或 SSE |
| POST | `/v1/responses` | ClientKey | OpenAI Responses JSON；`stream` 可选 | Responses JSON 或 SSE |
| POST | `/v1/messages` | ClientKey | Anthropic Messages JSON；`stream` 可选 | Anthropic Message JSON 或 SSE |
| POST | `/v1beta/models/{model}:generateContent` | ClientKey | Gemini GenerateContentRequest；`{model}` 可为别名或 `models/{alias}` | Gemini GenerateContentResponse JSON |
| POST | `/v1beta/models/{model}:streamGenerateContent` | ClientKey | 同上；需 `?alt=sse`（MVP） | Gemini SSE `data: {...}` |

数据面鉴权头（任一）：`Authorization: Bearer lwt_gw_***`、`x-api-key: lwt_gw_***`、`x-goog-api-key: lwt_gw_***`。不接受 query Key。

#### 6.7.3 `plugin.json` 建议片段

```json
{
  "manifestVersion": 3,
  "id": "ai-gateway",
  "name": "AI 网关助手",
  "category": "AI",
  "version": "1.0.0",
  "description": "统一 LLM 网关：OpenAI / Anthropic / Gemini 协议接入与互转、渠道与密钥管理、SSE 流式转发、熔断与审计",
  "icon": "🧠",
  "profile": "Resident",
  "runtime": "native",
  "entrypoint": "ai-gateway",
  "source": "package",
  "target": "container",
  "arguments": [
    "serve",
    "--listen",
    "127.0.0.1:{port}",
    "--state-dir",
    "{stateDir}"
  ],
  "network": {
    "mode": "port",
    "port": 18096,
    "portEnv": "PORT",
    "portConflictPolicy": "strict",
    "authMode": "inherit"
  },
  "ingress": {
    "enabled": true,
    "scope": "standard",
    "controlPlane": {
      "enabled": true,
      "prefix": "/_control",
      "stripControlPrefix": true,
      "auth": "platform_session"
    },
    "routes": [
      {
        "name": "ai-gateway-console",
        "purpose": "web",
        "match": {
          "path": "/",
          "pathType": "Prefix",
          "aliases": [],
          "headers": {}
        },
        "target": {
          "type": "allocatedPort",
          "destination": "127.0.0.1:{port}",
          "stripPrefix": true
        },
        "security": {
          "auth": "platform_session"
        },
        "transport": {
          "mode": "subpath_proxy",
          "bufferPolicy": "default"
        },
        "rewrite": {
          "cookiePath": true,
          "location": true
        },
        "fallback": {
          "onUnauthorized": "reject_json",
          "onFailure": "status_code_502"
        }
      }
    ]
  },
  "storage": {
    "enableKv": true
  },
  "supervision": {
    "autoRestart": true,
    "autoStart": true,
    "flappingThresholdSec": 20,
    "maxCrashRetries": 3
  },
  "ui": {
    "entry": "ui/index.html",
    "title": "AI 网关助手",
    "icon": "🧠"
  },
  "layout": {
    "sourceEntry": "cmd/ai-gateway/main.go",
    "targetArtifact": "ai-gateway",
    "storageDir": "storage",
    "runtimeDir": "run"
  },
  "archetype": {
    "profile": "Resident",
    "lifecycle": "SourceCompiled",
    "protocol": "Http",
    "language": "go"
  },
  "build": {
    "toolchain": "go",
    "command": "CGO_ENABLED=0 go build -ldflags \"-s -w\" -o ai-gateway ./cmd/ai-gateway",
    "fallbackCommand": "go build -o ai-gateway ./cmd/ai-gateway",
    "artifacts": ["ai-gateway"],
    "watch": ["cmd/**/*.go", "internal/**/*.go"],
    "timeoutSeconds": 120,
    "cleanTargets": ["ai-gateway"]
  },
  "interface": {
    "protocol": "Http",
    "endpoint": "http://127.0.0.1:{port}",
    "healthEndpoint": "/health",
    "services": {
      "ai-gateway": {
        "description": "LLM 统一网关数据面与控制面",
        "operations": [
          "status",
          "channels",
          "routes",
          "clients",
          "logs",
          "audit"
        ]
      }
    }
  },
  "resources": {
    "limits": {
      "cpu": "1000m",
      "memory": "512Mi",
      "pids": 120
    },
    "requests": {
      "cpu": "100m",
      "memory": "64Mi"
    }
  },
  "probes": {
    "liveness": {
      "type": "HttpCheck",
      "url": "http://127.0.0.1:{port}/health",
      "timeoutSeconds": 3
    },
    "readiness": {
      "type": "HttpCheck",
      "url": "http://127.0.0.1:{port}/health",
      "timeoutSeconds": 3
    }
  },
  "permissions": [
    "network:listen",
    "network:egress",
    "filesystem:read",
    "filesystem:write"
  ]
}
```

> **说明**：
> - 控制面路由使用 `subpath_proxy`（逐块透传、前缀剥离、注入内部密钥）；由于控制台是单页且只调用相对路径 `/plugins/ai-gateway/api/*`，平台剥前缀后上游看到 `/api/*`；`/_control` 控制面保留前缀可按需启用。
> - **数据面默认不经 Ingress 暴露**，因此清单中不声明 `/v1` 路由；本地 Agent 直连 `127.0.0.1:18096`。如未来决定对外暴露（U15），再显式添加 `/v1` 与 `/v1beta` 路由并做安全评审。
> - `storage.enableKv` 为既有清单惯例；本插件自身状态直接写 `{stateDir}`，不依赖平台 KV。
> - `portConflictPolicy: "strict"` 是有意选择（避免 Agent 配置指向错误端口）；若平台 UI 对启动失败显示不清（U3），实施前需确认。

#### 6.7.4 配置初始化默认值（`settings.json` 语义）

```json
{
  "dataPlaneEnabled": false,
  "listen": "127.0.0.1:18096",
  "maxBodyBytes": 16777216,
  "maxResponseBytes": 67108864,
  "maxConcurrency": 64,
  "connectTimeoutMs": 10000,
  "tlsHandshakeTimeoutMs": 10000,
  "firstByteTimeoutMs": 120000,
  "streamIdleTimeoutMs": 300000,
  "nonStreamTimeoutMs": 300000,
  "maxStreamDurationMs": 0,
  "defaultCooldownMs": 30000,
  "circuitFailureThreshold": 3,
  "circuitWindowMs": 60000,
  "allowPrivateUpstreamsDefault": false,
  "logLevel": "info"
}
```

### 6.8 建模过程中发现的结构/行为/数据/契约缺陷与规避

| # | 缺陷/陷阱 | 类型 | 证据/来源 | 规避措施 |
| :---: | :--- | :--- | :--- | :--- |
| D1 | 若把数据面内嵌 `agents-hub`，会被 `WriteTimeout: 120s` 截断长流 | 行为 | F10 | 独立插件；数据面不设固定全局 `WriteTimeout`，用 `ResponseController` 管理逐块写超时 |
| D2 | `agents-hub` 的 `isJWT` 仅做形状判断，伪造三段令牌可通过 | 安全 | F9 | 新插件控制面只信 `X-LWT-Internal-Secret`（恒定时间）或本地管理令牌；不复制该逻辑 |
| D3 | `agents-hub` 上游 Key 明文存 `provider-secrets.json` | 数据 | F8 | 新插件用 AES-256-GCM vault + AAD + `0600`；API 只回 `hasKey` |
| D4 | `/v1/models` 同时被 OpenAI 与 Anthropic 使用，但响应形状不同 | 契约 | 协议规范 | 按请求头 `anthropic-version` 判定返回 Anthropic 形状，否则 OpenAI 形状；文档明确 |
| D5 | Gemini 的 model 在 URL path 而非 body，且带 `:generateContent` 动作后缀 | 契约 | 协议规范 | 路由解析独立处理 `/{model}:{action}`，支持 `models/` 前缀；不把 Gemini 当成 body model 协议 |
| D6 | Gemini 流式默认可能返回 JSON 数组而非 SSE；`alt=sse` 才得到 SSE | 行为 | 协议规范（U6） | 上游调用强制 `alt=sse`；Gemini 入口未带 `alt=sse` 时 MVP 返回 `400 sse_required`（或 Phase 2 聚合为数组） |
| D7 | OpenAI Responses 的 `previous_response_id`/`store`/`background` 是上游状态绑定，跨渠道重试/故障切换会失败或串状态 | 行为 | 协议规范 | 含状态字段的请求只允许同协议直通且不跨渠道重试；跨协议转换时返回 `400 unsupported_feature` |
| D8 | Anthropic thinking 的 `signature`、Gemini `thoughtSignature` 是不可伪造的不透明签名，跨协议回传会 400 | 行为 | 协议规范（U8） | 同协议保留；跨协议默认丢弃 thinking 历史块/签名，仅在当前响应展示文本；不伪造签名 |
| D9 | 工具调用参数的流式形态不对称：Gemini `functionCall.args` 是完整对象，OpenAI/Anthropic 是增量字符串 | 行为/性能 | 协议规范（U7） | OpenAI/Anthropic→Gemini 缓冲完整参数后再发 `functionCall`（该工具调用 TTFB 延后）；Gemini→OpenAI/Anthropic 一次性发完整 arguments 增量；文档标注 |
| D10 | 同协议透传也要解析/重写请求体 `model`，JSON 重序列化会改变键顺序/格式并可能放大数字精度问题 | 数据 | 实现风险 | `json.Decoder.UseNumber()`；保留未知字段；请求体小（16MiB 上限）；响应体多数无需解析（同协议原样透传） |
| D11 | SSE 解析边界：跨 chunk 的事件、CRLF、多行 `data:`、注释行、`[DONE]`、`event: error` 在 200 内 | 行为 | 协议规范 | 增量行解析器；单元测试覆盖随机 chunk 切分；未知事件透传或记录后忽略；错误事件单独处理 |
| D12 | 流开始后 HTTP 状态码已固定，上游中途失败无法再返回 5xx | 行为 | HTTP 语义 | 按入口协议发流内错误事件并终止；日志记 `stream_error`；之前字节不得撤回 |
| D13 | 平台 Ingress `secret_token` 只校验平台内部密钥/静态 secret，不能校验 ClientKey；`auth: none` 会让数据面裸露 | 安全/契约 | F19、F21 | 数据面默认仅回环；不默认声明 Ingress 数据路由；若外部暴露必须应用层 ClientKey + CIDR + 显式决策 |
| D14 | 平台 Ingress 默认 100 秒空闲超时会切断静默的 SSE（长思考/慢首字） | 行为 | F21 | 本地直连回环为主；经 Ingress 时对翻译流发协议允许的心跳；心跳注释对严格客户端的兼容性按 U13 验证 |
| D15 | 热更新会重启进程，所有在途 SSE 被中断 | 运维 | F26 | UI/文档提示；优先空闲窗口；不宣称零停机；保留旧二进制与状态备份 |
| D16 | 若使用 `portConflictPolicy: avoid`，端口冲突会静默漂移，所有 Agent 配置失联且难排查 | 运维 | F13、I8 | 使用 `strict` 让冲突显式失败；`/health` 暴露实际监听地址（但 `PORT` 仍为平台注入值） |
| D17 | 平台不向其它插件注入本插件端口/密钥，Agent 需知道 `127.0.0.1:18096` 与 ClientKey | 集成 | F16、F29、I11 | MVP 文档 + agents-hub Provider 手工配置；Phase 2 通过 `envRefs` 共享 `AI_GATEWAY_BASE_URL` 与 `AI_GATEWAY_CLIENT_KEY`（需消费者清单声明） |
| D18 | 平台环境清洗器会丢弃名称含 `KEY`/`TOKEN`/`SECRET` 的自定义环境变量 | 集成 | F17 | 密钥不放环境变量，由插件自己从 vault 读写；共享环境必须走 `envRefs` 且成为显式白名单 |
| D19 | 同协议直通要替换上游凭据，但若保留客户端 `Authorization` 会凭据混淆或泄露 | 安全 | 实现风险 | 出站前删除全部客户端认证头/`Cookie`/`X-LWT-*`/`X-Forwarded-*`/`Host`，仅写渠道凭据与白名单头 |
| D20 | 远程图片 URL 跨协议需要网关代下载，可能变成 SSRF 或私网探测 | 安全 | 协议规范 | 跨协议只接受 base64/data URL；远程 URL 返回 `400 unsupported_content`（Phase 3 若做需走 SSRF 守卫） |
| D21 | 流式 usage 缺失/仅末块，无法仅凭事件流精确计费 | 数据 | 协议规范（U6） | MVP 只记录观测到的 usage 与字节数，不做硬 token 配额；配额/计费留待 Phase 3 |
| D22 | `retry` 在首字节后重试会导致重复输出/重复扣费 | 行为 | 实现风险 | 仅允许在请求体可重放且尚未向客户端写出任何响应字节时重试/切换渠道；流开始后禁止重试 |
| D23 | 多个 `X-LWT-*` 伪造头或 `X-LWT-Internal-Secret` 本地直连伪造 | 安全 | F20 | 控制面校验内部密钥固定值；数据面不接受内部密钥；平台 Ingress 已剥离客户端 `X-LWT-*`，本地直连必须仍带正确内部密钥 |
| D24 | 插件重启后内存熔断状态与环形日志丢失 | 数据 | 设计 | 可接受（日志是排障用）；重启后渠道从 `Closed` 开始；需要持久审计时 Phase 2 落盘追加 |
| D25 | `chatgpt-channel` 占位实现可能被误认为现成网关 | 运维 | F25 | 文档明确不可复用；不在本方案中引用/依赖；后续单独评估清理 |
| D26 | 端口严格模式若平台错误呈现不清晰，可能被误判为崩溃循环 | 运维 | U3 | 实施前验证 `PluginManager` 启动失败 UI；必要时在清单/文档固定端口并提示检查端口占用 |
| D27 | `X-LWT-*` 头在 Ingress 被剥离，客户端无法通过 Ingress 传自定义 `X-LWT-*` 调试头 | 契约 | F20 | 网关不使用 `X-LWT-*` 作为数据面协议头；客户端使用 `Authorization`/`x-api-key`/`x-goog-api-key` |
| D28 | 平台 Ingress `bodyRootRelative` 未实现，若 UI 写死根绝对路径 `/api/...` 会打穿到宿主 | 契约 | F20、指南 03 §4.5 | UI 全部使用相对路径（`./api/...` 或基于 `location` 计算的基址）；不依赖根绝对路径 |

---

## 7. 分期实施路线

### Phase 0：契约与骨架（0.5–1 天）

- 创建 `plugins/ai-gateway/`：`go.mod`（`linuxwebtool.local/ai-gateway`，`go 1.27`，零依赖）、`plugin.json`（§6.7.3）、`cmd/ai-gateway/main.go`（flag/env 解析、`127.0.0.1:{port}` 监听、`ReadHeaderTimeout`、`IdleTimeout`、优雅退出）、`/health`。
- 实现 `store` 原子 JSON + `SecretsVault`（AES-256-GCM + AAD）；实现 `atomic.Pointer` 快照。
- 实现控制面内部密钥中间件（`X-LWT-Internal-Secret` 恒定时间）与本地管理令牌；`/api/status`。
- **退出标准**：`go -C plugins/ai-gateway test ./...` 通过；`plugin.json` 可被平台识别；Dev 容器 `-HotUpdatePlugin ai-gateway` 后 `/health` 200；控制面无密钥 401、伪造 `X-LWT-*` 无效。

### Phase 1：MVP 可用网关（2–3 天）

- 控制面：
  - 渠道 CRUD + Key 加密写入/保留/清空 + 8 秒 `POST /api/channels/{id}/test`（SSRF 守卫、禁重定向）；
  - 别名 CRUD（priority 目标、校验渠道/模型存在）；
  - ClientKey 创建（明文一次）/列表/撤销 + 作用域校验；
  - 审计与环形请求日志（无正文）；
  - 最小 UI：状态、渠道（含 Key 写入不回显）、别名、ClientKey、日志、启停开关（原生 ESM、相对路径）。
- 数据面：
  - 鉴权/限流/并发信号量/请求体上限/TTFB 记录；
  - **同协议直通**：OpenAI Chat、Anthropic Messages、Gemini generateContent（非流式 + SSE）；
  - **跨协议转换**：OpenAI Chat ↔ Anthropic Messages（文本、系统、工具调用、usage、stop_reason、错误、SSE 事件）；Gemini 先支持 Gemini→OpenAI/Anthropic 与 OpenAI/Anthropic→Gemini 的基础文本 + 工具调用（工具参数缓冲按 D9）；
  - `/v1/models` 与 `/v1beta/models`；
  - 熔断器（closed/open/half_open）+ 优先级回退（仅首字节前可重试）；429 `Retry-After`；
  - 默认 `dataPlaneEnabled=false`，启用需至少一个 ClientKey。
- **退出标准**：契约测试覆盖 4 组协议对（同协议 3 + 跨协议最小 4 组合）黄金样例；流式测试证明零整段缓冲与断连取消；安全负例通过；容器内本地假上游或 `httptest` 完成端到端；`agents-hub` 新建 Provider 指向网关后，受控测试 CLI 完成一次带工具调用的对话（不读取真实 Key）。

### Phase 2：增强（2–3 天，按需）

- OpenAI `/v1/responses` 完整路径（同协议直通 + 无状态跨协议转换；状态字段显式拒绝）；
- `/v1/messages/count_tokens` 本地估算（可选）；
- 渠道多 Key 池（权重/轮换/失效切换）与 Key 版本/轮换；
- 客户端配额/限流细化（RPM、并发数、可选日预算——仅基于观测 usage）；
- 内容/字段告警：`warnings`、`schema_simplified`、`dropped_fields` 指标；
- 与 `agents-hub` 集成增强：文档/预设（不直接改 agents-hub 源码，除非用户单独批准）、`envRefs` 分发 `AI_GATEWAY_BASE_URL`/`AI_GATEWAY_CLIENT_KEY` 到选定插件；
- UI 增强：请求日志筛选、渠道健康历史（内存）、别名测试台；
- 外部暴露（仅在 U15 确认后）：数据面 Ingress 路由 + 严格 CIDR + ClientKey + 审计。

### Phase 3：高级（按真实需求触发）

- 外部客户端/多用户前的配额与计费账本（可能需要 SQLite，需单独架构评审）；
- 语义缓存、用量导出、Prometheus 指标；
- 更多端点（embeddings/images/audio/rerank）；
- 本地 tokenizer/精确预算；
- 若需要与 agents-hub 合并控制台入口：独立评审 UI 集成，不改变两插件进程边界。

---

## 8. 可测验收标准

### 8.1 单元测试（`go -C plugins/ai-gateway test ./...`）

| 测试域 | 必测项 |
| :--- | :--- |
| 协议适配 | 每种协议请求/响应/流事件的黄金样例；同协议请求仅改 `model` 且保留未知字段；数字精度（`UseNumber`）；路径归一化（`/v1`、`/v1beta`、尾斜杠） |
| 协议映射 | 系统角色、工具调用/结果、工具选择、stop_reason、usage、错误码、thinking 策略；`n>1`/状态字段/远程图片被拒绝；工具参数缓冲 |
| SSE | 增量解析跨 chunk 切分、CRLF/LF、多行 data、注释、`[DONE]`、`event: error`、未知事件；编码顺序与终止符；心跳注释 |
| 路由与熔断 | priority 选择、禁用/熔断过滤、半开单探测、429 `Retry-After`、首字节后禁止重试；状态机事件表 |
| 鉴权 | ClientKey 哈希比对恒定时间、撤销立即生效、作用域（alias/protocol）越界 403；控制面内部密钥校验；错误密钥 401 |
| 存储/加密 | AES-GCM 往返、AAD 篡改失败、错误密钥失败、`0600` 创建、原子写、重启恢复；快照不可变 |
| SSRF | scheme/主机/IP 表驱动：loopback、link-local、metadata、私网、重定向、DNS 重绑定、用户信息 URL |
| 脱敏 | 日志/错误/审计不含 Key/正文/认证头；`maskSecret` 规则 |
| 并发/资源 | 请求体超限 413；并发超限；客户端断开取消上游 context（用可观测 fake transport） |

### 8.2 契约 / 集成测试（`httptest` 假上游）

- 假上游按协议校验收到的方法/路径/头（渠道 Key 替换、无客户端凭据/`X-LWT-*`/`Cookie`）/body（`model` 改写）与 JSON 语义。
- 每个入口 × 上游（同协议 3 + 跨协议关键组合）验证响应状态、content-type、SSE 事件序列、usage/stop/error 映射。
- 流式：假上游每 200ms 发一块，断言客户端在首块到达后 < 500ms 内收到（证明未缓冲）；断言断开后上游 handler context 被取消；断言关闭后无 goroutine 泄漏（`goleak` 风格可用自定义检测，不引第三方依赖时用 WaitGroup/计数检查）。
- 控制面：`POST /api/channels` 后响应/列表/测试/日志中不出现写入的 Key；`GET /api/logs` 无 prompt/response 文本。
- 以 `agents-hub` 的 Provider 规格验证：网关根地址对 Claude（剥 `/v1`）、Codex（保留 `/v1`）、agy（`/v1beta`）三套路径均可达。

### 8.3 容器内真机探针（Dev 容器）

> 遵循 `AGENTS.md` §5.1/§7：使用占位凭据与受控本地假上游；不输出真实 Key。

1. **部署**：`powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev`（首次）或 `-HotUpdatePlugin ai-gateway`（后续热更）。
2. **只读探针**（`accept-live.ps1 -Target Dev -AutoOnly` 推荐以声明用例方式加入 `scripts/acceptance-cases.json`；实施时需用户批准修改该文件）：
   - `container-check`：`ss -tlnp` 确认仅 `127.0.0.1:18096` 监听；进程存在；`/health` 200；`/api/status` 无内部密钥 401。
   - `http-probe`（带管理员会话经 `/plugins/ai-gateway/`）：
     - 控制面未携带内部密钥/非法 JWT 401；
     - 创建 `qa-smoke-*` 渠道（`baseUrl=https://api.example.com/v1`，占位 Key）→ 响应无 Key，列表 `hasKey=true`；
     - 创建别名与 ClientKey → 明文仅创建响应出现一次；
     - 数据面未带 Key 401；错误 Key 401；正确 Key 但未启用数据面 404/401（按配置）；
     - 清理：`cleanup` 删除 `qa-smoke-*` 渠道/别名/ClientKey（不保留测试凭据）。
   - 若需真实数据面测试：容器内起一个受控本地假上游（仅测试用途，占位响应），创建渠道 `allowPrivate=true` 指向 `127.0.0.1:<testPort>`，验证 `GET /v1/models`、一次非流式与一次流式 SSE，然后清理；不在验收中访问真实公网 LLM。
3. **UI 验收**（`ui-guided`）：打开 `/plugins/ai-gateway/`，确认无未捕获 Console Error、高度约束、渠道 Key 不回显、创建/撤销客户端 Key、日志无正文。

### 8.4 自动化门禁与检查命令（规划）

```bash
# 插件单测与静态检查（实现后）
go -C plugins/ai-gateway test ./...
go -C plugins/ai-gateway vet ./...
go -C plugins/ai-gateway build ./cmd/ai-gateway

# 仓库既有门禁（不因本插件豁免）
node scripts/verify-ui-and-agent-contracts.mjs
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/token-lint.cjs
node .githooks/security-gate.cjs --full

# 验收表离线校验（若新增用例，需用户批准后再改 acceptance-cases.json）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -DryRun
```

### 8.5 验收通过判据（MVP 必须同时满足）

1. 默认状态下数据面不可用（404），启用后无 ClientKey 全部 401。
2. 三种协议同协议直通（非流式 + SSE）+ 至少 OpenAI Chat ↔ Anthropic Messages 双向跨协议翻译通过黄金样例。
3. 流式首块不等待上游结束；客户端断开上游取消；无响应整段缓冲。
4. 控制面/日志/错误/审计中不存在任何上游 Key 或 ClientKey 明文；磁盘上游 Key 为密文。
5. 安全负例（伪造内部密钥、越权别名、SSRF 私网/元数据/重定向、超大请求体、非法 JSON）全部拒绝且无泄露。
6. 容器内仅回环监听；`plugin.json` 严格端口失败可见；热更新后配置/密钥/哈希保持。
7. 仓库门禁脚本全部通过；文档与测试夹具无真实凭据。

---

## 9. 回退与兼容策略

| 场景 | 回退/兼容措施 |
| :--- | :--- |
| 初次上线前 | 默认 `dataPlaneEnabled=false`；不声明数据面 Ingress；不影响现有 `agents-hub` Provider 直连配置；可先只部署控制面观察 |
| 网关异常/高延迟 | 在 `agents-hub` 将对应 Agent 的当前 Provider 切换回原直连 Provider（现有 per-agent `activeByAgent` 切换/停用机制）；或直接把 Provider `baseUrl` 改回上游；不改任何 Agent 配置格式 |
| 配置/密钥损坏 | 控制面所有写入原子替换；升级/变更前导出/备份 `{stateDir}`（`channels.json`/`routes.json`/`clients.json`/`secrets.json`/`secrets.key`，权限保持 `0600`）；恢复时整目录替换并重启插件；备份不进入 Git |
| 热更新失败 | 按 `deploy-remote.ps1` 既有机制：旧进程可能仍在，重启 API 失败时用平台插件重启/回滚；保留上一版二进制副本 `ai-gateway.prev`（运维约定），必要时原子替换回旧二进制并重启 |
| 端口冲突（`strict`） | 启动失败不静默漂移；检查占用进程；确认后调整首选端口并同步更新消费者 `baseUrl`（或改用 Ingress 稳定路径，若已批准暴露） |
| 数据面版本兼容 | 控制面/数据面分开路由树；协议适配器按包隔离；旧客户端字段未知时同协议透传；跨协议变更以新增字段/显式错误而非静默改变语义 |
| 旧 `chatgpt-channel` | 本方案不修改它；若后续清理/替换，需单独评审并保留其 manifest 兼容性说明 |
| 回退后核对 | 确认目标 Agent 实际请求已直连原上游（查看 Agent 配置/日志）；确认网关不再收到流量；确认无遗留测试渠道/ClientKey；确认备份与临时文件清理 |

---

## 10. 待决策与待验证清单（实施前）

| 优先级 | 事项 | 负责决策/方式 |
| :---: | :--- | :--- |
| 高 | 是否批准新建 `plugins/ai-gateway/`（含 `plugin.json`、Go 代码、UI、测试） | 用户确认（本文件只读规划） |
| 高 | 是否确认端口 `18096` 与 `strict` 策略 | 用户/部署者确认；U3 |
| 高 | 是否需要对外部客户端暴露数据面（默认否） | 用户确认（U15）；若需要再设计 Ingress 策略 |
| 高 | 客户端 Key 分发方式：agents-hub Provider 手工配置 vs `envRefs` | 用户确认；MVP 先文档化手工配置 |
| 中 | 跨协议 thinking 处理默认策略（丢弃历史 thinking vs 仅文本） | 按 U8 受控验证后定稿 |
| 中 | Gemini 入口未带 `alt=sse` 的行为（拒绝 vs 聚合数组） | 按 U6 验证后定稿 |
| 中 | 是否保留 `/v1/responses` 在 MVP 的范围（当前建议 MVP 同协议直通，Phase 2 完整） | 用户确认范围 |
| 中 | 体系资源限额（512Mi/120pids）是否需要按并发压测调整 | 实施后压测 |
| 低 | 是否需要将 `agents-hub` 的明文 provider secrets 迁移/改为引用网关 | 单独立项（U10） |
| 低 | 第三方项目复核（许可证/当前版本/体积） | 若未来考虑复用组件时按 U14 复核 |

---

## 11. 附录

### 11.1 术语

| 术语 | 含义 |
| :--- | :--- |
| Channel（渠道） | 一个上游 LLM 端点 + 凭据 + 协议 + 模型约束 |
| Route/Alias（别名） | 客户端可见的模型名，映射到有序渠道/上游模型目标 |
| ClientKey | 发给本机 Agent/插件的网关访问密钥，只存哈希 |
| Upstream Key | 渠道的上游 API Key，AES-256-GCM 加密落盘 |
| Canonical IR | 跨协议转换时的内部规范化请求/响应/流事件模型 |
| Same-protocol Fast Path | 入口协议与上游协议一致时的直通路径（仅改 model） |
| TTFB | Time To First Byte，首字节/首事件延迟 |
| SSRF | Server-Side Request Forgery，服务端请求伪造 |

### 11.2 关键代码/文档锚点

| 锚点 | 路径 |
| :--- | :--- |
| 现有 Provider 架构方案 | `docs/agents-hub-model-provider-and-api-proxy-feasibility-and-architecture-plan.md` |
| 平台 Ingress 规范 | `docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md` |
| 安全与凭据红线 | `docs/plugin-development-guide/04-security-firewall-and-credentials.md`、`AGENTS.md` §7 |
| 多 Agent 端点渲染 | `docs/plugin-development-guide/12-multi-agent-model-endpoint-configuration.md` |
| 插件桥接共享库 | `docs/plugin-development-guide/13-bridge-shared-runtime-library.md` |
| 插件开发经验与平台缺口 | `docs/plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md` |
| `agents-hub` 路由/鉴权/存储 | `plugins/agents-hub/internal/hub/server.go`、`internal/store/store.go`、`cmd/agents-hub/main.go` |
| 平台 Ingress 转发实现 | `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs`、`Gateway/PluginSubpathForwarder.cs`、`Gateway/PluginSubpathProxyTransformer.cs` |
| 平台环境/端口/资源 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs`、`PluginEnvironmentSanitizer.cs`、`Supervisor/PluginPortManager.cs`、`Strategies/ResidentExecutionStrategy.cs` |
| 密钥库范式 | `plugins/mcp-bridge/internal/state/secrets.go`、`plugins/_runtime/lib/server.js` |
| 验收框架 | `scripts/acceptance-cases.json`、`scripts/accept-live.ps1`、`docs/testing/live-acceptance-sop.md` |
| 热更新脚本 | `scripts/deploy-remote.ps1`（`-HotUpdatePlugin` 段） |

### 11.3 一页纸结论

- **做**：新建独立 Go 插件 `ai-gateway`（「AI 网关助手」），单端口 `18096`，默认仅回环；控制面经平台 Ingress + `X-LWT-Internal-Secret`；数据面默认关闭、强制 ClientKey；同协议直通 + 跨协议适配器；AES-GCM 密钥库；SSRF/日志脱敏/超时/熔断。
- **不做**：不内嵌 `agents-hub`、不封装 New-API/LiteLLM 等外部网关、不做计费/多租户/DB/缓存/Agent 安装。
- **先做 MVP**：渠道/别名/ClientKey/审计 + OpenAI Chat ↔ Anthropic Messages 双向转换 + Gemini 基础接入 + SSE 零缓冲 + 安全负例；容器内只读探针与声明式验收配套。
- **最大注意**：跨协议有损边界（thinking 签名、工具参数流、Gemini schema/路径）、热更新中断长流、Ingress 100 秒空闲、端口严格模式、以及平台无跨插件服务发现。
