# Agent 配置中心：多 Provider / 多模型治理、统一 API 代理网关与多 Agent 状态治理 —— 可行性与架构方案

> **文档定位**：评估在 `plugins/agents-hub`（Agent 配置中心）内新增三项能力——① 多模型提供者（Provider）/ 多模型（Model）注册与生命周期治理；② 统一 API 代理与逻辑模型别名转发网关；③ **多 Agent（`claude` / `codex` / `agy` / `opencode` 等）状态查询与管理，云侧 `cloudcli` 优先、本地轻量探测回退**——的可行性、边界、契约与分期落地路径。
> **调研日期**：2026-12-15（第三项能力同日增量调研，见 §2.1 的 F40~F57、§4.4~§4.5、§7.9~§7.13、§8.4、§11.2、§12.6）
> **调研方式**：只读核实 `plugins/agents-hub` 现有 Go 源码、`plugins/cloudcli` 的 Node 桥接与 Agent 发布实现、LWT 平台插件 Ingress / 鉴权 / 端口 / 共享环境变量 / 跨插件凭据机制，以及 `chatgpt-channel` / `mcp-bridge` / `dsh` / `web-vscode` 的真实模型端点使用方式。**未修改任何业务源码**，未读取任何凭据明文。
> **关联文档**：
> - [`agent-config-hub-plugin-feasibility-and-architecture-plan.md`](agent-config-hub-plugin-feasibility-and-architecture-plan.md)（本插件立项与 Provider 一期实现记录，§14.6）
> - [`cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md`](cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md)（CloudCLI 桥接与运行时安装的立项文档）
> - [`agent-orchestration-configurable-execution-modes-and-efficiency-architecture-plan.md`](agent-orchestration-configurable-execution-modes-and-efficiency-architecture-plan.md)（`agy` / `acpx` 等适配器的既有命名与只读/写入语义）
> - [`plugin-development-guide/12-multi-agent-model-endpoint-configuration.md`](plugin-development-guide/12-multi-agent-model-endpoint-configuration.md)（三 Agent 渲染契约）
> - [`plugin-development-guide/03-network-ingress-and-stealth-tunnel.md`](plugin-development-guide/03-network-ingress-and-stealth-tunnel.md)（Ingress / 子路径反代 / 超时）
> - [`plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md`](plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)（平台缺口与超时约束）

---

## 1. 结论摘要

| 维度 | 结论 |
| :--- | :--- |
| 多 Provider / 多模型是否可行 | ✅ 可行。现有 `provider.Profile` 已含 `ID/Kind/BaseURL/Model/Agents`，`store.Settings.Providers` 已是切片；缺口只是「一个 Provider 只能挂一个模型」与「没有启用/禁用状态」 |
| 统一 API 代理是否可行 | ✅ 可行。代理数据面是 Go 标准库能力（`net/http` + `httputil.ReverseProxy` 或自写转发循环），**不需要引入任何新依赖**（`plugins/agents-hub/go.mod` 当前零第三方依赖） |
| 应内嵌于 agents-hub 还是独立插件 | ✅ **内嵌 agents-hub**，但严格分为「控制面（现有治理）」与「数据面（新增转发）」两条互不污染的路由树。理由见 ADR-1 |
| 协议转换是否要做 | ❌ **MVP 不做**。只做「协议保持 + 模型名改写」；跨协议翻译（OpenAI↔Anthropic）放到 Phase 2，理由是现有四类消费者各自已说自己的协议（见 §4.3 事实 F13/F14） |
| 是否复用 mcp-bridge | ❌ 不复用为 LLM 网关。`mcp-bridge` 的 `internal/gateway` 是 **MCP 工具协议**编排（工具清单/白名单/后端会话），隧道是与 OpenAI Secure MCP Tunnel 的 **MCP** 通道，不是 chat/completions 数据面。可借鉴其 `SecretsVault`（AES-256-GCM）与鉴权取舍 |
| 多 Agent 状态治理是否可行 | ✅ 可行且**不需要重写安装器**。`cloudcli` 已通过 `agents.verify` 产出 `ok/absent/broken` 三态、`probeVersion` 探测版本、`publishToPath` 发布 PATH shim，并通过 `GET /status.agents` 对外暴露；`agents-hub` 已有 `detectAgents` + `/agents`（F40~F48）。缺口是「统一契约、来源标注、写能力编排、健康探针」四件事 |
| `agy`（Antigravity CLI）现状 | ⚠️ **仓内与 cloudcli 均未纳管**。`AGENT_SPECS` 只有 `claude`/`codex`；`provider.DefaultTargets` 只有三 Agent；仓内 `agy` 仅出现在编排技能与本机（`C:\Users\hlr\AppData\Local\agy\bin\agy.EXE`，`agy --version` = `1.5.30`，设置文件 `~/.gemini/antigravity-cli/settings.json`）。属**推断**而不能作为既定事实的部分见 I14~I17 |
| `cloudcli` 优先策略是否可行 | ✅ 可行。`cloudcli` 桥接已具备 `GET /status`（含 agents）/ `POST /agents/repair` / `POST /agents/publish`，鉴权为桥接令牌 + `LWT_INTERNAL_SECRET`（F44、F51）；`agents-hub` 只需实现 `AgentStatusProvider` 责任链与能力协商，不必重复安装逻辑 |
| 最大技术风险 | ⚠️ 四处：① `main.go` 全局 `WriteTimeout: 120s` 会截断 SSE 长流；② 现有 `auth()` 的 `isJWT` 是「三段点号 + 长度」的形状判断（伪造可过），而新数据面会持有真实上游 Key，必须一并收紧；③ Ingress 的 YARP `ActivityTimeout` 默认 100 秒空闲会断流，需要心跳；④ **双头管理**：若 agents-hub 自行执行安装/升级，会与 cloudcli 的版本树、shim 与 PATH 块互相覆盖（F41、F45） |
| 推荐形态 | `agents-hub` 单进程 + 单监听端口：控制面 `/providers`、`/models`、`/routes`、`/clients`、`/agents/*`；数据面 `/v1/*`。数据面默认关闭（`proxy.enabled=false`），逐客户端 Key 鉴权，默认只监听回环。Agent 治理一律 **cloudcli 优先、本地探测降级**，写操作只在 cloudcli 不可用时本地下发，并在响应中显式标注 `source` |
| 一期范围 | 多模型注册、Provider/Model 启停、逻辑别名路由、`/v1/models`、`/v1/chat/completions`、`/v1/messages`、流式 SSE、请求日志（脱敏）、客户端 Key；**Agent 只读治理**（`GET /agents`、`GET /agents/{id}/status`、`POST /agents/{id}/probe`） |
| 明确不做（本文档范围） | 计费/配额账本、多租户隔离、语义缓存、Guardrails、跨账号 Key 池负载均衡、模型微调管理；**不新建第二个 Agent 安装器**，不做 OAuth 流程自动化，不接管 cloudcli 的 CloudCLI 进程生命周期 |

---

## 2. 调研方法与证据基线

### 2.1 已核实事实（Facts）

> 所有行号基于 2026-12-15 工作区状态。行号可能随代码演进而漂移，符号名与文件路径是稳定锚点。

| 编号 | 事实 | 证据 |
| :--- | :--- | :--- |
| F1 | 插件形态：`Resident` + `native`（Go），主端口 `18084`，`portEnv=PORT`，`portConflictPolicy=avoid` | `plugins/agents-hub/plugin.json:9-27` |
| F2 | Ingress 仅一条路由：`path="/"`、`Prefix`、`stripPrefix=true`、`auth=platform_session`、`transport=http_reverse_proxy`、`bufferPolicy=default` | `plugins/agents-hub/plugin.json:28-59` |
| F3 | 资源上限：CPU `1000m`、内存 `256Mi`、`pids 60` | `plugins/agents-hub/plugin.json:144-154` |
| F4 | Provider 数据模型：`Profile{ID, Label, Kind(anthropic\|openai), BaseURL, Model, SmallModel, ContextWindow, Agents[]}` —— **一个 Provider 只能声明一个主模型** | `plugins/agents-hub/internal/provider/provider.go:26-44` |
| F5 | 校验规则：ID 限 `[A-Za-z0-9_-]`、`baseUrl` 必须以 `http(s)://` 开头、`model` 必填、`agents` 默认全集 | `plugins/agents-hub/internal/provider/provider.go:89-140` |
| F6 | 三渲染器：Claude 写 `settings.json` 的 `env`（剥 `/v1`、写 `ANTHROPIC_MODEL`、`CLAUDE_CODE_CONTEXT_WINDOW`）；Codex 文本级 upsert `[model_providers.<id>]`；OpenCode 合并 `provider.<id>` | `plugins/agents-hub/internal/provider/provider.go:147-291` |
| F7 | Codex 只支持 OpenAI wire；Anthropic 端点必须依赖上游提供 OpenAI 兼容面，否则「该 profile 对 Codex 不可用」 | `plugins/agents-hub/internal/provider/provider.go:217-234` |
| F8 | 持久化：`Settings.Providers []ProviderProfile` + **单个** `ActiveProvider`；`ProviderTargets` 按 agent 覆盖写入路径 | `plugins/agents-hub/internal/store/store.go:20-53` |
| F9 | API Key 存储：`provider-secrets.json`，`0600`，**按 Provider ID 明文存放**，无加密 | `plugins/agents-hub/internal/store/store.go:256-320` |
| F10 | 控制面端点：`GET /providers`、`PUT /providers/{id}`、`DELETE /providers/{id}`、`POST /providers/{id}/preview`、`POST /providers/{id}/activate` | `plugins/agents-hub/internal/hub/server.go:105-109` |
| F11 | 鉴权：接受桥接令牌（`X-CloudCLI-Bridge-Token` / `X-Agents-Hub-Token`）或「形状合法」的 JWT；`isJWT` 只判断「两个点 + 长度 > 40」 | `plugins/agents-hub/internal/hub/server.go:137-179` |
| F12 | 写操作双闸门：`Settings.AllowWrites` + 请求体 `confirm=true`；所有写操作落审计 | `plugins/agents-hub/internal/hub/server.go:194-206`、`internal/hub/providers.go:67-79` |
| F13 | 激活 Provider 只写 Agent 配置文件（异步 job），不做请求转发 | `plugins/agents-hub/internal/hub/providers.go:188-263` |
| F14 | 删除 Provider 只删 profile 与密钥，**不回滚**已写入的 Agent 配置 | `plugins/agents-hub/internal/hub/providers.go:127-161` |
| F15 | HTTP 服务器超时：`ReadHeaderTimeout 10s`、`ReadTimeout 30s`、`WriteTimeout 120s`、`IdleTimeout 120s` | `plugins/agents-hub/cmd/agents-hub/main.go:63-71` |
| F16 | 插件二进制零第三方依赖（`go.mod` 仅 `module` + `go 1.27`） | `plugins/agents-hub/go.mod:1-3` |
| F17 | 插件根目录解析顺序：`AGENTS_ROOT` → `/lwt/agents` → `/host-root/...` → `/root/.agents` → `/proc/1/root/...` | `plugins/agents-hub/cmd/agents-hub/main.go:189-206` |
| F18 | 控制令牌：`--control-token-file` → `AGENTS_HUB_TOKEN` → `state/control.token`（`0600`，随机 32 字节 hex） | `plugins/agents-hub/cmd/agents-hub/main.go:115-161` |
| F19 | UI 是零构建 ESM 单页；Provider 表单只有单个「模型」输入框，表格每行只显示一个模型 | `plugins/agents-hub/ui/index.html:165-230`、`:479-498` |
| F20 | 凭据扫描规则（anthropic/openai/github/aws/私钥/bearer）已存在，输出只含位置与掩码 | `plugins/agents-hub/internal/guard/guard.go:31-52` |
| F21 | 平台 Ingress 鉴权模式：`inherit` / `platform_session` / `secret_token`（header / query / WS 子协议）/ `none`；另有 `allowedSubnets` CIDR | `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginIngressModels.cs:155-163`、`src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs:565-663` |
| F22 | 平台保留路由：`/api/`、`/app/`、`/assets/`、`/terminal`、`/health` 等，插件不得声明；`stealth` 下还禁止声明 `/` | `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/HostReservedRoutes.cs:12-25`、`:52-79` |
| F23 | 标准轨挂载 `/plugins/{id}/...`；同一插件内多路由按「精确 +200 / 最长前缀每字符 +1（上限 100）/ 请求头 +500 / WS 子协议 +1000」评分仲裁 | `PluginIngressMiddleware.cs:411-465`、`:462-495` |
| F24 | YARP 转发器：`AllowResponseBuffering=false`（SSE 逐块透传）、禁用代理/重定向/自动解压/Cookie；转发前剔除伪造 `X-LWT-*` 并注入 `X-LWT-Internal-Secret` | `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs:27-39`、`docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md:267` |
| F25 | Ingress 空闲超时：YARP `ActivityTimeout` 默认 **100 秒**，完全无字节的 SSE 会被取消，需应用层心跳 | `docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md:276` |
| F26 | 具名内部端口契约：`network.extraPorts[{name,port,env}]`，注入 `PORT_<NAME>` 与 `LWT_PLUGIN_PORT_<NAME>`，Ingress 用 `{port:name}` 引用；**端口可能被 `avoid` 策略避让** | `docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md:209-244`、`src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs:18-46` |
| F27 | 平台级共享环境配置集 `SharedEnvProfiles`：管理员写入 `plugins_data/shared_env_profiles.json`（0600），插件用清单 `EnvRefs` 声明引用，启动时注入进程环境；API 只回变量名 | `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.EnvProfiles.cs:8-12`、`:147-190`、`PluginModels.cs:194-199` |
| F28 | 自定义动作超时 **30 秒**；启动就绪探针 15 秒 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Supervisor/PluginResiliencePipeline.cs:25-37`、`docs/plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md:113-120` |
| F29 | `cloudcli` 启动 Agent 时可用 `secrets.anthropicApiKey` 注入 `ANTHROPIC_API_KEY`；桥接鉴权为「桥接令牌 + `LWT_INTERNAL_SECRET`」 | `plugins/cloudcli/lib/cloudcli.js:110-115`、`plugins/cloudcli/lib/bridge.js:38-60`、`plugins/_runtime/lib/server.js:100-152` |
| F30 | `web-vscode` 不给 IDE 复制凭据文件，而是**读取某个 `settings.json` 的 `env` 块**并只转发 `ANTHROPIC_*` / `CLAUDE_CODE_*`；候选顺序为 CloudCLI 卷 → `/root` | `plugins/web-vscode/lib/claude-env.js:23-75`、`:104-127` |
| F31 | `dsh` 通过 `deepseekBaseUrl` 生成 `lwt-model.patch.yml`，把 provider 硬编码为 `lwt-gateway`、模型名 `defaultModel`（默认 `deepseek-v4-flash`）写进补丁；`DEEPSEEK_BASE_URL` 同时注入环境 | `plugins/dsh/lib/config.js:51-52`、`plugins/dsh/lib/service.js:47`、`:86-125` |
| F32 | `chatgpt-channel` 的 `worker.py` 仅 16 行，对任意 GET 返回一段 JSON，**不是真实的多渠道网关**；其 manifest 描述与实现不一致 | `plugins/chatgpt-channel/worker.py:1-16`、`plugins/chatgpt-channel/plugin.json:1-8` |
| F33 | `mcp-bridge` 是 MCP 协议网关：`internal/gateway` 做工具清单/调用编排，`internal/tunnel` 维护 OpenAI Secure MCP Tunnel 状态机，`internal/backend/sse.go` 是 **MCP SSE 客户端** | `plugins/mcp-bridge/internal/gateway/gateway.go:24-80`、`internal/tunnel/controller.go:16-28`、`internal/backend/sse.go:11-50` |
| F34 | `mcp-bridge` 已有 AES-256-GCM 密钥库（主密钥 `secrets.key`，`0600`，32 字节） | `plugins/mcp-bridge/internal/state/secrets.go:1-65` |
| F35 | `socks5-proxy` 是仓内唯一使用 `net/http/httputil.ReverseProxy` 的 Go 插件（正向代理场景） | `plugins/socks5-proxy/cmd/socks5-proxy/http_server.go:172-190` |
| F36 | 仓内已有 SSE 实现范式：`disk-explorer` 用 `http.ResponseController` + `SetWriteDeadline` + 15 秒心跳注释帧 | `plugins/disk-explorer/internal/server/server.go:326-360` |
| F37 | `agents-hub` 在本仓库只有一个提交（`d7307c6`），属于新建组件，无历史兼容包袱 | `git log --oneline -- plugins/agents-hub` |
| F38 | 验收体系：`scripts/accept-live.ps1` 三种 runner（`http-probe` / `container-check` / `ui-guided`），用例声明在 `scripts/acceptance-cases.json`，JWT 运行时从 `env/.env*` 取，报告自动脱敏 | `scripts/accept-live.ps1:200-300`、`docs/testing/live-acceptance-sop.md:10-50` |
| F39 | 插件数据面被其它插件发现的方式目前只有两类：配置文件渲染（F6）与共享环境变量注入（F27）；没有服务发现 API | 综合 F6/F27/F30/F31 |
| F40 | `cloudcli` 内置 Agent 清单只有两项：`claude`（`@anthropic-ai/claude-agent-sdk` 四个平台包，`runner=direct`，`minBytes=1MiB`）与 `codex`（`@openai/codex` 的 `bin/codex.js`，`runner=node`，`minBytes=1024`）。**没有 `opencode` 可执行文件定义**，也没有 `agy`/`gemini`/`cursor` | `plugins/cloudcli/lib/agents.js:51-79` |
| F41 | Agent 探测实现为「候选相对路径 + 存在性判断 + 最小体积阈值」：`locate()` 逐个 `fs.existsSync`，`verify()` 输出 `state ∈ {ok, absent, broken}` 并带 `path`/`sizeBytes`；`broken` 与 `absent` 语义分离（缺 Codex 不算故障） | `plugins/cloudcli/lib/agents.js:86-125` |
| F42 | 版本探测直接 `spawnSync(<binary> --version)`（`.js` 走受管 Node），超时 8 秒，取 stdout+stderr 首行 | `plugins/cloudcli/lib/agents.js:381-396` |
| F43 | PATH 发布：`publishToPath()` 选首个可写目录（`/usr/local/sbin`、`/usr/local/bin`，否则 `~/.local/bin` 并追加带标记块的 `~/.bashrc`/`~/.profile`）；ELF 用符号链接、JS 用包装脚本；`unpublish()` 只删自己生成（含 `# managed by lwt-cloudcli-agents` 标记）的条目 | `plugins/cloudcli/lib/agents.js:298-378`、`:35-36`、`:253` |
| F44 | 包装脚本会注入配置目录回退：`claude` → `CLAUDE_CONFIG_DIR`（回退到 CloudCLI 卷 `home/.claude`），`codex` → `CODEX_HOME`（`home/.codex`）；仅在调用方 HOME 无该配置且变量未设时生效 | `plugins/cloudcli/lib/agents.js:67`、`:76`、`:262-287` |
| F45 | Agent 损坏修复是「删除平台包目录 + 定向 `npm install --no-save` 重装」，仅针对已 `broken` 的项；这是 cloudcli 独有的安装能力，非通用安装器 | `plugins/cloudcli/lib/agents.js:127-161` |
| F46 | 桥接对 Agent 的读接口是 `GET /status`，其中 `agents` 字段由 `describeAgents()` 生成：`{installed, shimDir, exposed, items[{id,label,state,sizeBytes,path,shim,version}]}`；结果缓存 60 秒（`spawnSync` 会阻塞事件循环） | `plugins/cloudcli/lib/bridge.js:81-165`、`:175` |
| F47 | 桥接对 Agent 的写接口只有两个：`POST /agents/repair`（重装损坏包并重新发布）与 `POST /agents/publish`（仅重新发布，不下载）；二者在 `cloudcli` 未安装时返回 409 | `plugins/cloudcli/lib/bridge.js:336-382` |
| F48 | Agent 相关调用走桥接鉴权：桥接令牌 `x-cloudcli-bridge-token` 或平台注入的 `X-LWT-Internal-Secret`；**不保留 JWT 形状回退**（注释明确「伪造三段令牌绝不可通过」） | `plugins/cloudcli/lib/bridge.js:50-61`、`plugins/_runtime/lib/server.js:121-145` |
| F49 | `agents-hub` 已有只读 Agent 探测：`GET /agents` → `detectAgents()`，固定候选 `claude`/`codex`/`opencode`；返回 `{id,path,version,source}`，`source` 只有 `path` 与 `cloudcli` 两个取值；无健康检查、无 shim、无 broken 态 | `plugins/agents-hub/internal/hub/server.go:537-572` |
| F50 | `agents-hub` 的 cloudcli 回退探测是**硬编码路径表**（`runtime/current/node_modules/@anthropic-ai/...`、`@openai/codex/bin/codex.js`），体积 < 1024 视为不可用；不存在 `opencode` 键，因此 `opencode` 只能靠 PATH 命中 | `plugins/agents-hub/internal/hub/materialize.go:216-243` |
| F51 | 版本探测复用 `versionOf()`：8 秒 context 超时，`.js` 走 PATH 上的 `node`，取首行；失败返回空串（被上层当作「未检测到」） | `plugins/agents-hub/internal/hub/materialize.go:245-271` |
| F52 | `agents-hub` 的 Provider 渲染目标只有三个 Agent 常量：`AgentClaude/AgentCodex/AgentOpencode`；`DefaultTargets(home)` 给出 `settings.json`/`config.toml`/`opencode.json` 三个具体路径；`Normalize` 对白名单外的 agent 直接报 `unsupported agent` | `plugins/agents-hub/internal/provider/provider.go:46-85`、`:126-136` |
| F53 | `agents-hub` 写路径白名单 `allowedRoots` 目前写死 `/root/.claude`、`/root/.codex`、`/root/.config/opencode`，另加 `.agents` 根、`cloudcliVolume`、提示词/技能目标目录；符号链接先解析再判前缀 | `plugins/agents-hub/internal/hub/policy.go:14-57` |
| F54 | `agents-hub` 的 CloudCLI 卷布局假设与 cloudcli 实际一致：`<volume>/home/.claude/settings.json`、`<volume>/home/.codex/config.toml`、`<volume>/home/.config/opencode/opencode.json`；`ProviderTargets` 可按 agent 覆盖 | `plugins/agents-hub/internal/hub/providers.go:318-349`、`plugins/cloudcli/lib/cloudcli.js:70-92` |
| F55 | `agents-hub` 的 `cloudcliVolume` 默认空、需人工填写，且 `syncCloudcliMirrors()` 在未配置时直接报错；说明两插件之间**目前只有「共享卷路径」这一种契约**，没有运行期服务发现 | `plugins/agents-hub/internal/store/store.go:29-30`、`:69`、`internal/hub/materialize.go:273-285`、`ui/index.html:151-152` |
| F56 | 平台层已有的跨插件调用面：`GET /api/Plugins/Discovery`（服务目录）与 `POST /api/Plugins/Invoke`（按 `pluginId` 转发到插件 Action/Path），二者在 `[Authorize]` 控制器内；**平台不向插件进程注入其它插件的端口或内部密钥**，只注入自身插件身份与宿主地址（`LWT_PLUGIN_ID`、`LWT_STATE_DIR`、`LWT_HOST_*`、`LWT_INGRESS_PREFIX`、`LWT_INTERNAL_SECRET`） | `src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs:501-514`、`src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs:88-157`、`src/LinuxWebTool.Infrastructure/Features/Plugins/Strategies/ResidentExecutionStrategy.cs:218` |
| F57 | `agy`（Antigravity CLI）在本仓库**没有任何生产代码引用**：仅出现在编排技能与本机环境。本机 `agy --version` 返回 `1.5.30`，可执行文件位于 `C:\Users\hlr\AppData\Local\agy\bin\agy.EXE`；其设置文件按二进制内嵌字符串为 `~/.gemini/antigravity-cli/settings.json`（本机实际存在，含 `model`/`agentMode`/`toolPermission` 等非密钥项），MCP 配置在 `~/.gemini/config/mcp_config.json`；子命令含 `install`、`models`、`login/logout`、`mcp`、`acp`、`update`、`usage`。**容器内是否同样存在尚未验证（U7）** | 本机只读核查 + `docs/agent-orchestration-configurable-execution-modes-and-efficiency-architecture-plan.md:24`（`agy` 仅作为适配器名出现） |

### 2.2 关键推断（Inference，有代码依据但未端到端验证）

| 编号 | 推断 | 依据 |
| :--- | :--- | :--- |
| I1 | 「上游换模型就要改多处配置」是真实痛点，而非假设：`cloudcli`（env）、`web-vscode`（读 settings.json）、`dsh`（写 model patch）、三个 CLI 配置文件各自保存模型名，任一上游变更至少要改 3~4 处 | F6、F29、F30、F31 |
| I2 | 逻辑别名代理能把这些「模型名」从「真实上游模型」解耦：所有消费者统一写 `lwt-default`，真实模型只在 agents-hub 内改一次 | 由 I1 直接推出 |
| I3 | 数据面与现有控制面共用单端口不会冲突：控制面路由均为具名段（`/providers`、`/config`、`/jobs`），`/v1/*` 是全新命名空间 | F10、`internal/hub/server.go:81-117` |
| I4 | 若通过平台 Ingress 暴露数据面，SSE 长流会被 100 秒空闲超时切断，因此应用层必须发心跳；直连回环端口不受此限 | F24、F25 |
| I5 | `WriteTimeout: 120s` 是硬上限：即使上游持续输出，单条连接写操作累计超 120 秒也会被断开；需在流式 handler 内用 `ResponseController.SetWriteDeadline(time.Time{})` 逐请求取消 | F15、F36 |
| I6 | 现有 `isJWT` 放行形状合法的伪造令牌；一旦同进程持有真实上游 Key，该弱点从「读配置」升级为「盗用上游额度」，应在实现数据面之前修掉 | F11、F9 |
| I7 | `pids 60` 与 `256Mi` 对「数十路并发 SSE」偏紧：Go 每连接数枚线程 + 每流 ~64KiB 缓冲，建议数据面上线前调整为 `512Mi` / `pids 120` | F3、F16 |
| I8 | `chatgpt-channel` 目前是占位实现，不能作为数据面依赖；它的集成只能作为「未来消费者」，不能作为验收对象 | F32 |
| I9 | `agents-hub` 与 `cloudcli` 对「Agent 是否可用」的判断标准已经**不一致**：cloudcli 有 `broken`（存在但被截断）态，agents-hub 的 `/agents` 把失败折叠成「不在列表里」；同一容器里两个面板可能同时显示 `claude 可用` 与 `无 Agent` | F41、F49、F51 |
| I10 | `agents-hub` 的 `/agents` 每次请求都会同步 spawn 最多三个 `--version` 进程（8 秒超时/个），UI 轮询即为重复开销；cloudcli 已用 60 秒缓存规避，agents-hub 没有 | F46、F49、F51、`ui/index.html:423-430` |
| I11 | 若 `agents-hub` 自行实现安装/升级，会与 cloudcli 抢同一批对象：版本树（`runtime/versions/<ver>`）、`current` 符号链接、`/usr/local/sbin` 下的 shim、`~/.bashrc` 中的标记块。任何一方「重装」都会让另一方的缓存与状态失真 | F43、F45、F46 |
| I12 | `agy` 的能力面与 claude/codex 不同构：它是单二进制 + 自有子命令（`install/models/login/mcp`），且当前只出现在 Windows 宿主。若容器内没有该二进制，「状态查询」只能返回 `absent`，`source` 必须是 `local-probe` 而非任何云侧来源 | F57 |
| I13 | `opencode` 在 cloudcli 侧**没有可执行文件定义**（只有 `OPENCODE_CONFIG_DIR` 环境变量与配置目录），因此「cloudcli 能报 opencode 状态」不成立；agents-hub 的 `source: cloudcli` 分支对 opencode 恒为未命中 | F40、F50、`plugins/cloudcli/lib/cloudcli.js:75`、`:90` |
| I14 | `agy` 若有配置渲染需求，其落点最可能是 `~/.gemini/antigravity-cli/settings.json`（二进制内嵌字符串与本机文件同时指向该路径），但**该文件是「CLI 设置」而非「provider 表」**，能否承载第三方 base URL/模型别名尚未验证 | F57、U8 |
| I15 | 只要 `cloudcli` 在运行，它应当是 Agent 安装状态的**唯一真相源**：它的 `verify()` 已含「截断/损坏」这一真实故障模式，重新实现一遍只会引入第二套判定标准 | F41、F45、I9 |
| I16 | 「cloudcli 优先」不会显著增加耦合：agents-hub 只需读取 `cloudcliVolume` + 一个可配置的 bridge 地址/令牌；把 bridge 调用封装在单个接口后，cloudcli 缺席时退化为纯本地探测，无编译期依赖 | F55、F56、F46 |
| I17 | 用 `POST /api/Plugins/Invoke` 作为跨插件通道在语义上可行（它能定位 cloudcli 并转发），但它是**平台管理员会话面**（`[Authorize]`），插件进程无法直接用平台会话调用；因此 agents-hub 走 cloudcli 桥接的**直连回环 + 桥接令牌/内部密钥**更简单，Invoke 只作为 UI 侧兜底 | F56、F48 |

### 2.3 待验证项（Unverified）

| 编号 | 待验证 | 验证方式 |
| :--- | :--- | :--- |
| U1 | 目标上游网关是否同时提供 `/v1/messages` 与 `/v1/chat/completions`（决定协议保持策略是否覆盖 Codex/OpenCode） | 在 Dev 容器用占位 Key 向上游发 OPTIONS/无效请求，看路由是否存在 |
| U2 | 上游返回的 SSE 是否带 `usage`（决定能否在代理侧统计 token） | 抓一次真实流式响应样本（脱敏后记录事件名序列） |
| U3 | Ingress `secret_token` 模式下，浏览器与 CLI 的凭据分发如何避免把 Key 写进 manifest | 评估 `EnvRefs` + 应用层 Key 双轨，见 §9.2 |
| U4 | 平台 `ActivityTimeout` 是否可配置（若可配则可省心跳） | 检索 YARP 配置注入点；当前文档明确「不可配」 |
| U5 | Windows 主机的 Agent 是否也需要指向代理（本机无容器内回环） | 取决于是否通过 Ingress 暴露；留待 Phase 2 |
| U6 | `PluginManager` 是否会在插件重启后重放 `EnvRefs`（影响代理地址轮换后的自动生效） | 读 `ApplySharedEnvToManifest` 调用点 |
| U7 | Dev/Official 容器内是否安装了 `agy`、`opencode` 二进制，以及它们是否在 `PATH` 上（决定多 Agent 治理能否覆盖它们） | `accept-live.ps1 -RemoteExec "for b in agy opencode claude codex; do command -v \$b; done"`（只读） |
| U8 | `agy` 是否支持第三方 base URL / 自定义模型端点（决定它能否被纳入 Provider 渲染，还是只做状态治理） | 只读查看 `~/.gemini/antigravity-cli/settings.json` 的键集合；再查官方文档；**不执行登录、不改配置** |
| U9 | `cloudcli` 桥接端口在 agents-hub 内如何可靠发现：agents-hub 进程能否读到平台为 cloudcli 分配的端口（平台只注入自身参数，F56），是否只能靠「固定 18085 + `avoid` 避让后的实际值」 | 在 Dev 容器内同时启动两插件，检查 `docker exec ... env | grep -i port` 与 cloudcli `config.json` 的实际端口 |
| U10 | `cloudcli` 的 `bridgeToken` 是卷内随机值（`secrets.json`，0600，F51 注释），agents-hub 若需调用必须先获得该令牌；是否用 `LWT_INTERNAL_SECRET` 替代（cloudcli 接受它，F48）需确认 cloudcli 的运行身份 | 读 `createAuthorizer` 调用面 + 实际请求一次 `GET /status` 观察 401/200 |
| U11 | 「损坏」判定的阈值（1MiB / 1024B）是否对 `agy` 等单二进制同样适用；不同 Agent 的最小体积应有独立阈值还是统一「可执行且 `--version` 成功」 | 用 `agy --version` 与非零文件做只读实验；结论前不改代码 |
| U12 | 本机 `~/.claude`、`~/.codex`、`~/.config/opencode` 与 CloudCLI 卷内同名目录**同时存在**时，哪个才是 Agent 实际读取的（`CLAUDE_CONFIG_DIR`/`CODEX_HOME` 只在 shim 中回退，F44） | 在容器内 `cat /proc/<agent-pid>/environ` 观察实际生效变量 |

---

## 3. 需求边界

### 3.1 目标

| 编号 | 目标 | 验收锚点 |
| :--- | :--- | :--- |
| G1 | 一个 Provider 下可注册**多个模型**，各自独立启停 | `GET /providers` 返回 `models[]`；`PATCH /models/{id}` 可单独禁用 |
| G2 | Provider 支持启用/禁用/异常三态治理，禁用后不再被路由选中 | 禁用 Provider 上的模型请求返回 `503 provider_disabled` |
| G3 | 逻辑模型别名（Route）：`alias → [(provider, model), ...]`，支持优先级回退 | 修改 alias 指向后，未重启消费者即生效 |
| G4 | 统一数据面：`/v1/models`、`/v1/chat/completions`、`/v1/messages`、`/v1/responses`（Phase 1） | 三个 CLI 指向代理后均可正常完成一次对话 |
| G5 | 流式 SSE 端到端透传，逐块刷新，客户端断开即取消上游 | 首个 token 延迟增量 < 50ms；断连后上游连接 1 秒内关闭 |
| G6 | 客户端 Key（ProxyClientKey）：按消费者发放、可撤销、可限定可用 alias | 无 Key 401；越界 alias 403 |
| G7 | 全部写操作可审计；代理请求只记元数据，不落 prompt/response | 审计列表可见 `route-change`；请求日志无正文 |
| G8 | 上游密钥加密落盘，接口/日志/预览均不回显 | 磁盘文件不可直接读出明文；预览显示 `***` |
| G9 | 统一 Agent 只读视图：列出 `claude`/`codex`/`agy`/`opencode` 的安装、版本、路径、配置绑定、代理接入状态、认证状态与健康结论，且**每项都标注来源** `source ∈ {cloudcli, local-probe}` 与 `capabilities[]` | `GET /agents` 返回 `items[].source` 与 `items[].capabilities`；cloudcli 缺席时仍返回完整条目（状态为 `absent`），不返回空列表 |
| G10 | **cloudcli 优先**：cloudcli 运行且桥接可达时，Agent 安装状态/版本/修复/发布一律以 cloudcli 的答案为准，agents-hub 不重复实现安装 | 同一容器内 cloudcli 与 agents-hub 的 `claude` 状态一致；`GET /agents` 的 `source=cloudcli` 条目占多数 |
| G11 | 优雅降级：cloudcli 未装/未运行/不可达/未纳管某 Agent 时，回落本地探测（PATH + 版本 + 配置文件存在性），并在响应与 UI 标注降级原因 | `source=local-probe` + `degradedReason`；不出现 5xx，不出现「伪成功」 |
| G12 | 管理态写操作有闸门：安装/修复/发布只经由 cloudcli 执行；本地下发仅限「重新探测」与「配置绑定」，且统一受 `allowWrites` + `confirm` 约束并落审计 | 无 `confirm` 返回 400；cloudcli 不可用时写操作返回 `409 upstream_unavailable` 而不是静默改走本地安装 |
| G13 | 不制造「双头配置」：agents-hub 只写 Agent 配置文件（Provider 绑定），从不触碰 cloudcli 的版本树、shim、PATH 块或 `config.json` | 代码层面无对 `runtime/versions`、`/usr/local/sbin`、`~/.bashrc` 的写调用；审计中只有 `agent-binding` 类动作 |

### 3.2 非目标（明确不做）

- **不做**计费、充值、配额账本与账单导出（One API / New API 的核心域）。
- **不做**多租户（组织/项目/成员 RBAC）；本平台是单管理员实例。
- **不做**语义缓存、Prompt 缓存、Guardrails（内容审核）、模型评测。
- **不做**同 Provider 多账号 Key 池与权重负载均衡（可以留字段，不实现调度）。
- **不做**对话历史存储与回放。
- **不做**替代 LiteLLM 的全协议矩阵（embeddings / images / audio / rerank 首期不做，`/v1/embeddings` 视需求后置）。
- **不做**把现有三份 Agent 配置格式改成「只认代理」；旧直连 Provider 必须继续可用。
- **不做**第二个 Agent 安装器：不下载 npm 包、不管理版本树、不写 PATH shim、不编辑 `~/.bashrc`；这些全部属于 `cloudcli`（F43、F45）。
- **不做** OAuth / 设备码登录自动化：`claude /login`、`agy login`、Codex 登录都是交互式流程，agents-hub 只**报告**认证状态与引导文案，不代跑。
- **不做** Agent 会话/任务编排：`POST /agent/run`、会话续跑属于 `cloudcli` 与 `dsh` 的职责，agents-hub 不复制。
- **不做** `agy` 的 Provider 渲染，除非 U8 证实其设置文件可承载第三方端点；在证实之前只做状态治理。
- **不做**未经平台会话的跨插件「Actions 互调」编排（agents-hub 只直连 cloudcli 桥接，见 I17）。

### 3.3 约束

| 约束 | 影响 |
| :--- | :--- |
| `agents-hub` 目前零第三方依赖 | 代理只能用标准库；不引入 LiteLLM/Envoy 类外部进程 |
| 自定义动作 30 秒超时（F28） | 任何「测试连通性 / 拉取上游模型列表」都必须是短请求或异步 job |
| Ingress 100 秒空闲超时（F25） | 经 Ingress 的 SSE 必须应用层心跳（建议 15 秒） |
| 平台保留路由（F22） | 数据面不能占用 `/api/`、`/app/`、`/assets/`、`/terminal` |
| 插件只播种缺失目录 | 新增字段必须由 `store.normalize` 兜底默认值，不能依赖「覆盖已有 settings.json」 |
| 单管理员会话模型 | 客户端 Key 是「消费者身份」，不是「用户身份」；不构建 RBAC |
| 凭据红线（AGENTS.md §7） | 文档、日志、测试夹具一律占位符；上游 Key 只在请求体出现一次 |
| 容器内可能无 curl（历史事实） | 验收脚本用 `wget`；`accept-live.ps1` 的 `container-check` 走 `docker exec` |
| 平台不向插件注入其它插件的端口/密钥（F56） | agents-hub 只能用「已知的回环端口 + 桥接令牌/内部密钥」或共享卷路径定位 cloudcli；地址必须可配置并有明确失败态 |
| `cloudcli` 桥接的 `GET /status` 会 `spawnSync` 探测版本（F42、F46） | agents-hub 不得在每次 `/agents` 请求上同步扇出进程；必须自带 TTL 缓存，聚合调用也需短超时（建议 5 秒） |
| cloudcli 只纳管 `claude`/`codex`（F40） | 对 `agy`/`opencode` 必须走本地探测分支，不能宣称 `source=cloudcli` |
| Agent 可执行文件在容器内可能根本不存在（U7） | 「查询」必须能表达 `absent`，且 UI 不得把 `absent` 渲染为错误或红色告警 |
| `allowedRoots` 为白名单（F53） | 新增 Agent（如 `agy`）的配置路径必须先加入白名单，否则写入会被拒绝——这是有意的安全约束，不要绕过 |

---

## 4. 现状与差距

### 4.1 现有能力拼图

```mermaid
graph LR
    subgraph Hub["agents-hub 现状"]
        REG["Provider 注册<br/>单模型"]
        REN["三 Agent 渲染器"]
        ACT["activate 异步任务"]
        SEC["provider-secrets.json<br/>明文 0600"]
        AUD["审计 + Job"]
    end

    subgraph Consumers["模型端点消费者"]
        CL["Claude Code<br/>settings.json env"]
        CX["Codex<br/>config.toml"]
        OC["OpenCode<br/>opencode.json"]
        CC["CloudCLI<br/>ANTHROPIC_API_KEY"]
        VS["web-vscode<br/>读 settings.json env"]
        DSH["dsh<br/>lwt-model.patch.yml"]
    end

    subgraph Upstream["上游"]
        GW["第三方网关 / 官方 API"]
    end

    REG --> REN --> ACT
    ACT --> CL
    ACT --> CX
    ACT --> OC
    CC --> CL
    VS --> CL
    DSH --> GW
    CL --> GW
    CX --> GW
    OC --> GW
    SEC -.被渲染进.-> CL
```

**结论**：配置分发链已通，但**每个消费者各自持有真实模型名与上游地址**，没有收敛点。

### 4.2 差距矩阵

| 差距 | 现状证据 | 需要补什么 |
| :--- | :--- | :--- |
| 一 Provider 一模型 | F4、F19 | `models[]` 子集合 + 独立启停 |
| 无 Provider 生命周期 | F8 只有 `ActiveProvider` 单值 | `enabled` / `health` / `lastError` / `disabledReason` |
| 无逻辑别名 | 无对应结构 | `Route{alias, targets[], strategy, fallbackOn}` |
| 无数据面 | F13 只写文件 | `/v1/*` 转发 + 流式 |
| 密钥明文落盘 | F9 | AES-GCM 加密 + 迁移 |
| 鉴权形状判断 | F11 | 改为「桥接令牌 / 平台内部密钥 / 客户端 Key」三选一 |
| 无每消费者配额 | — | 客户端 Key 的 `rpm` / `maxConcurrent`（最小实现） |
| 无请求可观测 | 只有操作审计 | 请求日志环（元数据）+ `/proxy/stats` |
| 配置漂移不可见 | F30 说明有消费者「读别人的文件」 | `/status` 暴露 `proxy.baseUrl` 与 `consumers[]` 绑定关系 |
| Agent 状态契约不统一 | F49、F50、F51；cloudcli 另有 `broken` 态（F41） | 统一 `AgentDescriptor` + `AgentRuntimeStatus`，含 `source`/`capabilities`/`degradedReason` |
| Agent 状态无缓存 | `/agents` 每请求同步 spawn（I10） | 进程内 TTL 缓存（与 cloudcli 的 60 秒对齐）+ 显式 `POST /agents/{id}/probe` 强刷 |
| 双头判定风险 | I9、I11 | cloudcli 优先；本地探测只作降级，且实现为独立接口以便替换 |
| `agy` 完全缺位 | F57 | 以「数据驱动」的 Agent 定义扩展，而不是再写死一组 if |
| 配置绑定与代理接入不可见 | F44（cloudcli 不管绑定）、F6（渲染产物） | `AgentConfigBinding` 回读实际配置文件，展示真实生效值而非「应当写入值」 |

### 4.3 消费者协议事实（决定是否做协议转换）

| 消费者 | 说的协议 | 证据 | 走代理需要什么 |
| :--- | :--- | :--- | :--- |
| Claude Code | Anthropic `/v1/messages` | F6（剥 `/v1`、写 `ANTHROPIC_MODEL`） | 仅 base URL + 模型名 |
| Codex | OpenAI `responses` 或 `chat` | F6、F7 | 仅 base URL + 模型名（wire 必须匹配） |
| OpenCode | 按 `npm` 包决定（anthropic / openai-compatible） | F6 | 仅 `baseURL` + `models` 键 |
| CloudCLI 内 Claude | 同 Claude Code | F29 | 同 Claude Code |
| dsh | pi-ai provider + `baseURL` | F31 | 仅 baseURL + 模型名 |
| web-vscode | 透传 `ANTHROPIC_*` | F30 | 无需改动（读同一份 settings.json） |

> **关键结论**：所有现存消费者**都已经说自己的协议**，它们缺的不是翻译，而是「一个稳定地址 + 一个稳定模型名」。因此 MVP 采用 **pass-through + 模型名改写**，跨协议翻译是可选增强而非前置条件。

### 4.4 现状：`cloudcli` 的 Agent 能力边界（只读核实）

`cloudcli` 是本仓库目前唯一**真正拥有 Agent 安装与发布能力**的组件（F40~F48）。它做到的与没做到的要分清：

| 能力 | 现状 | 证据 | 对 agents-hub 的含义 |
| :--- | :--- | :--- | :--- |
| 清单 | 固定两项 `claude`、`codex` | F40 | `agy`/`opencode` 不可能由 cloudcli 报出 |
| 安装状态 | `ok` / `absent` / `broken`（截断判定） | F41 | 这是**唯一**含「损坏态」的判定，必须复用而非重写 |
| 版本 | `--version` 首行，8 秒超时，60 秒缓存 | F42、F46 | 可直接透传；agents-hub 侧不要再叠加一层无缓存探测 |
| 路径 | 版本树内真实路径 + 已发布的 shim 路径 | F41、F43 | 两个字段都要暴露，否则无法判断「装了但终端用不到」 |
| 配置绑定 | **不管理**。只有 shim 的 `CLAUDE_CONFIG_DIR`/`CODEX_HOME` 回退 | F44 | Provider → Agent 的绑定完全属于 agents-hub（F6、F54） |
| 代理接入状态 | **不感知**。`anthropicApiKey` 只影响 `ANTHROPIC_API_KEY` | `plugins/cloudcli/lib/cloudcli.js:112-115` | 「是否指向代理」只能由 agents-hub 读配置文件判断 |
| 认证状态 | **不探测**。`POST /agent/run` 只能从上游错误文本反推 `not logged in` / `unauthori[sz]ed` | `plugins/cloudcli/lib/bridge.js:305-324` | agents-hub 若要做认证态，只能做「配置文件里有无凭据字段」这种弱信号，且必须标注为弱推断 |
| 管理动作 | 只有 `repair` 与 `publish`（npm 定向重装 / 重发 shim） | F45、F47 | 安装/升级/卸载**不存在**；不要假装存在 |
| 鉴权 | 桥接令牌 + `LWT_INTERNAL_SECRET`，无 JWT 回退 | F48 | agents-hub 调用时必须带其一，否则 401 |
| 生命周期 | 插件 `autoStart=false`，桥接进程常驻但 CloudCLI 子进程可停 | `plugins/cloudcli/plugin.json:69-74` | 「cloudcli 可达」需分别判断：桥接 `/health` 与 CloudCLI 子进程 `/health` |

**结论**：cloudcli 能覆盖「安装态 + 版本 + 路径 + 修复」，**完全不能覆盖**「配置绑定 + 代理接入 + 认证态」。这正好与 agents-hub 的既有能力互补，二者不是重复而是分层。

### 4.5 现状：`agents-hub` 已有的 Agent 相关代码

| 位置 | 已实现 | 缺口 |
| :--- | :--- | :--- |
| `GET /agents`（`server.go:545-572`） | 三候选、PATH 优先、cloudcli 卷回退、`source` 两值 | 无 `broken` 态、无 `label`、无 `shim`、无 `capabilities`、无 `degradedReason`、无缓存、无 `agy` |
| `probeCloudcliAgent`（`materialize.go:216-243`） | 硬编码 claude/codex 两个路径表 + 体积阈值 | 与 cloudcli 的 `AGENT_SPECS` 是**两份平行真相**；cloudcli 改了包名/路径，这里静默失效（I9） |
| `provider.DefaultTargets` / `Normalize`（`provider.go:46-140`） | 三 Agent 配置路径与渲染 | `agy` 未纳入；白名单是硬编码 map，新增 Agent 需改代码而非加数据 |
| `resolveTargets`（`providers.go:318-349`） | CloudCLI 卷优先、`ProviderTargets` 覆盖 | 只覆盖三 Agent；不校验文件是否存在/可写 |
| `allowedRoots`（`policy.go:14-37`） | 白名单写入边界 | `agy` 路径（`~/.gemini/...`）不在列表，未来写入会被拒 |
| UI「内置 Agent」页（`ui/index.html:349-360`） | 三列表格：Agent / 版本 / 来源 / 路径 | 无状态徽标、无来源区分样式、无「探测」按钮、无降级提示 |

---

## 5. 多维度可行性分析

### 5.1 定位边界：配置分发中心 vs 数据面网关

| 维度 | 纯配置分发（现状） | 增加数据面（本方案） |
| :--- | :--- | :--- |
| 变更生效方式 | 改文件，消费者下次启动/轮询生效 | 改路由，下一请求生效（无需重启消费者） |
| 上游切换影响面 | 3~4 处配置文件 | 1 处路由 |
| 故障域 | 配置写错 → 消费者启动失败 | 代理故障 → 所有消费者同时不可用（新风险） |
| 密钥暴露面 | Key 分发到每个消费者配置/环境 | Key 只在 agents-hub 内，消费者只见客户端 Key |
| 运维复杂度 | 低 | 中（需要健康检查、回退、限流） |

**判定**：数据面是**真实收益**（I1/I2），但会引入单点。缓解：默认关闭、可逐 alias 回退到直连、保留旧写入路径不变。数据面只做「解析 + 转发」，不承载业务逻辑（不判定「2xx 是否真成功」，那属于各插件语义，见平台缺口文档 §3.4）。

### 5.2 内嵌 vs 独立插件 vs 复用 mcp-bridge

| 方案 | 复用 | 复杂度 | 主要风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 内嵌 agents-hub，同进程单端口** | Provider 模型、store、audit、job、UI、鉴权 | 低 | 控制面与数据面耦合在同一进程 | ✅ 推荐 |
| B. 内嵌 agents-hub，额外具名端口 | 同上 + `extraPorts` 契约 | 中 | 端口可能被避让，地址不稳定（F26） | 备选（若需独立超时/隔离） |
| C. 新独立插件 `llm-gateway` | 平台 Ingress + `_runtime` | 中高 | Provider 配置要跨插件同步；两套 UI；配额与生命周期重复 | ❌ 一期不做 |
| D. 复用/扩展 mcp-bridge | 密钥库、隧道状态机 | 高 | 协议域不同（MCP 工具 vs LLM chat），强行合并会污染两套语义 | ❌ 拒绝 |
| E. 外挂 LiteLLM / One API 容器 | 成熟 | 高 | 新增镜像、新增端口、新增凭据面；与「插件即能力」原则冲突 | ❌ 仅作对标 |

### 5.3 性能

| 关注点 | 分析 |
| :--- | :--- |
| 转发开销 | Go `httputil.ReverseProxy` 或手写 `io.Copy` 循环，单跳增量通常 < 2ms；瓶颈在上游 TLS 与首 token，不在代理 |
| 流式 | 必须 `Flush` 每个 SSE 事件；`AllowResponseBuffering=false` 已在平台侧（F24），插件侧不得包 `bufio.Writer` 而不刷新 |
| 超时 | 连接超时 10s（可配）、首字节 60s（可配）、空闲 120s（配合 15s 心跳）；整个请求不设硬超时（流式可能持续数分钟） |
| 并发 | 每流 goroutine×2 + 2 个 32KiB 缓冲；100 路并发约 6~10MiB，`512Mi` 上限充裕 |
| 内存上限 | 现 `256Mi`/`pids 60`（F3）；建议数据面上线前调至 `512Mi`/`pids 120`（I7） |
| 连接复用 | 共享 `http.Transport`（`MaxIdleConnsPerHost=64`、`ForceAttemptHTTP2=true`），避免每请求 TLS 握手 |
| 大响应体 | 流式不落内存；非流式设 32MiB 上限并把超限转为 `502 response_too_large` |

### 5.4 安全

| 威胁 | 场景 | 缓解 |
| :--- | :--- | :--- |
| 上游密钥泄露 | 同进程被 SSRF 或伪造令牌读取 | 加密落盘（AES-GCM + `secrets.key` 0600）；接口永不回显；预览掩码；收紧 `isJWT` |
| 数据面被公网滥用 | 数据面经 Ingress 暴露且无鉴权 | 默认 `proxy.enabled=false`；客户端 Key 必填；`allowedSubnets` 可限内网；`secret_token` 可叠加 |
| SSRF | Provider `baseUrl` 指向 `http://169.254.169.254/` 或内网管理面 | scheme 白名单 + 解析后 IP 分类（拒 loopback/link-local/metadata，私网需显式开关）+ 禁止重定向 + 不复用客户端 Host |
| Key 侧信道 | 日志/错误体带上游 Key | 统一脱敏函数（复用 `guard` 规则 + 精确值替换） |
| 越权 alias | 客户端 A 使用只允许 B 的模型 | 客户端 Key 作用域匹配（`aliasPatterns`），403 `scope_denied` |
| 资源耗尽 | 单客户端打满并发 | 每 Key `maxConcurrent` + `rpm` 令牌桶；全局并发上限 |
| 请求走私 | 客户端伪造 `X-LWT-*` / `Host` | 出站前重建头（白名单：`content-type`、`accept`、`anthropic-version`、`anthropic-beta`、`openai-*`），不复用入站 Host |
| 提示词外泄 | 请求日志落正文 | 默认只记元数据（alias/模型/状态/耗时/字节数/token 数），正文仅 debug 且脱敏+轮转 |

### 5.5 复杂度与设计模式取舍（KISS / YAGNI）

| 变化点 | 候选模式 | 是否采用 | 理由 |
| :--- | :--- | :--- | :--- |
| 上游协议族（anthropic/openai） | 策略 | ✅ 最小策略 | 只有「构造路径 + 认证头 + 模型字段位置」三个差异点，函数表足够 |
| Provider 生命周期 | 状态机 | ✅ 轻量状态机 | 需要 `enabled/disabled/degraded/circuitOpen` 与自动恢复，布尔量不够（平台缺口文档 §3.2 同类教训） |
| 路由解析 + 回退 | 责任链 | ⚠️ 用一个有序切片循环即可 | 引入 Chain 抽象没有第二实现 |
| 请求装饰（鉴权/限流/日志/超时） | 装饰器/中间件 | ✅ `http.Handler` 链 | Go 惯用，零额外概念 |
| 客户端 Key 与 Provider 来源 | 工厂 | ❌ | 构造逻辑各一处，工厂只是间接层 |
| 配置热更新通知 | 观察者 | ⚠️ Phase 2 | MVP 用「原子快照指针 + 每请求读」，无需事件总线 |
| 计量/计费 | — | ❌ | 非目标 |

### 5.6 多 Agent 治理：职责边界与「cloudcli 优先」可行

#### 5.6.1 查询态 vs 管理态

| 维度 | 查询态（只读，可自由轮询） | 管理态（写，需 `allowWrites` + `confirm`） |
| :--- | :--- | :--- |
| 安装状态 | 是否安装、`ok/absent/broken`、体积、版本 | 安装 / 升级 / 卸载 —— **仅 cloudcli 可执行**（F45） |
| 可执行位置 | 版本树真实路径 + PATH shim 路径（两字段） | 重新发布 shim（`POST /agents/publish`，cloudcli） |
| 配置绑定 | 当前绑定到哪个 Provider / 逻辑别名；实际配置文件里的生效值 | 切换绑定（写 Agent 配置文件）= **agents-hub 独有** |
| 代理接入 | 是否指向 `proxy.baseUrl`；代理是否启用 | 启用/禁用代理接入（改绑定 + 重渲染） |
| 认证状态 | 弱信号：配置文件是否含凭据字段；强信号：一次真实调用（不做） | 登录引导（输出命令与文档链接，不代跑） |
| 连通性健康 | `--version` 是否成功（8 秒）+ 可选 `cloudcli` 桥接健康 | 健康自检（异步 job 或 202 + 短请求） |
| 生命周期 | cloudcli 桥接是否可达、CloudCLI 子进程状态 | 启停 CloudCLI（**属于 cloudcli，仅代理转发**） |

**边界红线**：查询态绝不 spawn 长命令；管理态绝不在 cloudcli 可达时绕过它执行安装类动作（G10、G12）。

#### 5.6.2 三种候选设计模式

| 模式 | 形态 | 优点 | 缺点 | 采纳 |
| :--- | :--- | :--- | :--- | :--- |
| A. 适配器（`AgentStatusProvider`） | 每个数据源实现同一接口：`List/Get/Probe/Act` | 数据源可替换；测试可用假实现；cloudcli 缺席时仅换实现 | 需要定义清晰的能力矩阵，否则接口会被写成最小公倍数 | ✅ 采纳 |
| B. 责任链（`CloudCLIFirst → LocalProbe`） | 依次询问，首个「有能力回答」者胜出 | 与「cloudcli 优先」语义一一对应；降级路径天然存在 | 需要「能力协商」判定，否则 cloudcli 对 `agy` 也会给出空答案却被当成权威 | ✅ 采纳（与 A 组合） |
| C. 双写/双实现（各自安装） | agents-hub 也实现安装器 | 「不依赖 cloudcli」 | 直接违反 G13；两套 npm/PATH 状态必然漂移（I11） | ❌ 拒绝 |

**能力协商（Capability Negotiation）**：每个 Provider 声明 `Supports(agentID) bool` 与 `Actions(agentID) []string`。cloudcli Provider 的 `Supports` 只对 `{claude, codex}` 为真（F40），并且 `Actions` 只有在桥接 `/status` 成功后才包含 `repair`/`publish`；本地 Provider 的 `Supports` 对所有已知 Agent 为真但 `Actions` 只有 `probe`。

**降级判据（任一成立即降级，绝不静默）**：

1. 未配置 `cloudcliBridge` 地址；
2. 桥接 `GET /health` 非 200 或超时（建议 2 秒）；
3. 桥接 `GET /status` 返回非 200 或 `installed=false`；
4. 该 Agent 不在 cloudcli 的 `AGENT_SPECS` 中（`agy`、`opencode`，F40、I13）。

降级后 `source=local-probe`，并在条目上带 `degradedReason ∈ {bridge_unconfigured, bridge_unreachable, cloudcli_not_installed, agent_not_managed_by_cloudcli}`。

#### 5.6.3 进程隔离与命名空间

| 维度 | 现状 | 影响 |
| :--- | :--- | :--- |
| 同容器、同 PID 命名空间 | 两插件都是 `target=container` 的 Resident 进程 | 可以 `127.0.0.1:<port>` 直连，无需端口映射 |
| 不同数据卷 | agents-hub `{stateDir}`、cloudcli 自有卷 | 跨卷只能通过**路径**（`cloudcliVolume`，F55）或 HTTP，不能共享内存态 |
| `HOME` 不同 | cloudcli 以卷内 `home/` 作为 HOME 启动 CloudCLI（`cloudcli.js:70-92`）；agents-hub 以容器 `/root` 为默认 | 同一 Agent 可能有两份配置（U12）；「实际生效」必须从进程环境读，不能假设 |
| 端口 | cloudcli 主端口 18085（`portEnv=PORT`，`avoid`），agents-hub 18084（`avoid`） | 端口可能被避让（F26）；cloudcli 桥接地址必须可配置且可从 `cloudcliVolume/config.json` 读实际值（U9） |
| 权限 | cloudcli 清单声明 `process:spawn`；agents-hub 只声明 `network:listen` + `filesystem:read/write`。**`permissions` 目前是声明性元数据，平台代码中未发现按它做运行时拦截**（`PluginModels.cs:212` 仅反序列化） | 「agents-hub 不装 Agent」因此只能是**设计承诺**，不是平台强制；需要靠代码评审与 ADR 维持，不能指望沙箱兜底 |
| 资源限额 | 两插件都受 cgroup v2 限额（agents-hub `256Mi`/`pids 60`） | agents-hub 若同步扇出多个 `--version` 子进程，会同时吃 pids 与内存（I10、I7） |

#### 5.6.4 安全边界

| 威胁 | 场景 | 缓解 |
| :--- | :--- | :--- |
| 命令注入 | 「探测」接受任意 Agent 名或参数 | 探测命令用**固定白名单表**（`agent id → argv`），不接受用户提供的命令/参数；`exec.LookPath` + 绝对路径 |
| 令牌泄露 | 把 cloudcli `bridgeToken` 写进 settings/日志 | 优先用 `LWT_INTERNAL_SECRET`（F48、U10）；不得已存令牌时按 F9 的加密方案，接口只回 `hasToken` |
| OAuth / API Key 回显 | `/agents/{id}/status` 返回配置文件内容 | 只回「键存在与否」与掩码值；`guard` 规则二次过滤（F20） |
| SSRF（经桥接地址） | `cloudcliBridge` 被指到任意主机 | 只允许 `127.0.0.1` / `localhost` / 显式私网开关；拒绝重定向 |
| 超时放大 | cloudcli `/status` 内部 `spawnSync`（F42），agents-hub 再叠加超时 | 聚合调用总超时 5 秒；超时即降级并记 `degradedReason=bridge_timeout` |
| 熔断 | cloudcli 反复超时拖慢控制台 | 简单计数器：连续 3 次失败后 60 秒内直接走本地分支，并暴露 `circuitOpen` |

---

## 6. 业界方案对标

| 方案 | 核心范式 | 值得借鉴 | 应裁剪（本场景过度设计） |
| :--- | :--- | :--- | :--- |
| **LiteLLM**（Python Proxy） | `model_list` 中 `model_name`（别名）+ `litellm_params`（真实 provider/model/api_base）；router 负责 fallback/重试/负载；virtual keys 带预算 | 别名与真实模型的分离、fallback 链、`/v1/models` 暴露别名、按 key 限流 | 100+ provider 适配层、预算账本、缓存、Admin UI、Postgres |
| **One API / New API**（Go） | 「渠道 Channel」承载上游与 Key，「模型映射」做别名，「令牌 Token」做客户端鉴权与额度 | 渠道启停、模型映射表、令牌作用域 | 额度/充值/邀请/多租户、渠道权重与自动禁用（依赖探测频率） |
| **CLIProxyAPI**（Go） | 把 CLI 的 OAuth 会话包装成 OpenAI 兼容 API，按账号轮换 | 「本地 CLI 只需一个固定 base URL」的形态 | OAuth 会话池、账号轮换（本场景上游是 API Key 而非 CLI 登录） |
| **Portkey Gateway** | 配置中心 + 路由配置（fallback/loadbalance/条件路由）+ guardrails | 路由配置与转发解耦、按请求覆写 | Guardrails、条件路由 DSL（JSON 逻辑表达式）、边缘部署 |
| **OpenRouter** | 托管市场，按模型/价格/可用性路由，统一 OpenAI 协议 | `/v1/models` 元数据（context、价格）与客户端探测体验 | 市场、计费、provider 排序偏好（可留字段） |
| **Bifrost**（Go） | 高性能 LLM + MCP 网关，强调低延迟与多 provider | Go 侧连接复用与流式实现范式 | 完整 MCP 编排（已由 mcp-bridge 承担） |
| **Kong AI Gateway** | 插件式网关：upstream + route + AI 插件（限流、日志、缓存） | 「网关职责分层」：路由/认证/限流各自独立 | 依赖 Kong 运行时、声明式 CRD、语义缓存 |

**共性提炼（本方案采纳）**：

1. **别名是核心抽象**，不是附属功能（LiteLLM `model_name`、One API 模型映射、OpenRouter 模型 id）。
2. **Provider 与 Key 分离**，Key 可替换而不动路由。
3. **启停是状态而非删除**（One API 渠道禁用、LiteLLM 从 model_list 摘除）。
4. **客户端凭据与上游凭据分离**（virtual key / token）。

**明确裁剪**：计费账本、多租户、渠道权重调度、语义缓存、Guardrails、Prometheus 全量指标体系。

---

## 7. 目标架构

### 7.1 系统上下文（C4 Level 1）

```mermaid
graph TB
    Admin["管理员<br/>浏览器控制台"]
    CLI["容器内 Agent CLI<br/>claude / codex / opencode"]
    PLG["其它插件<br/>cloudcli / web-vscode / dsh"]
    EXT["外部客户端<br/>可选，经 Ingress"]

    subgraph LWT["LWT 平台"]
        ING["Plugin Ingress<br/>platform_session / secret_token"]
        HUB["agents-hub<br/>控制面 + 数据面"]
        ENVP["SharedEnvProfiles<br/>EnvRefs 注入"]
    end

    UP1["上游 Provider A<br/>Anthropic 兼容"]
    UP2["上游 Provider B<br/>OpenAI 兼容"]

    Admin -->|HTTPS| ING --> HUB
    EXT --> ING
    CLI -->|loopback /v1| HUB
    PLG -->|loopback /v1 或 Ingress| HUB
    HUB -->|渲染配置 / 发布 baseUrl| PLG
    ENVP --> PLG
    HUB -->|HTTPS 流式| UP1
    HUB -->|HTTPS 流式| UP2
```

### 7.2 容器/组件（C4 Level 2-3）

```mermaid
graph LR
    subgraph Process["agents-hub 单进程"]
        direction TB
        subgraph CP["控制面 /providers /models /routes /clients /status"]
            AUTH["auth: 桥接令牌 / 内部密钥 / 平台会话"]
            PAPI["Provider & Model API"]
            RAPI["Route API"]
            KAPI["ClientKey API"]
            PROBE["连通性探测 job"]
        end
        subgraph DP["数据面 /v1/*"]
            KAUTH["客户端 Key 鉴权"]
            RESOLVE["路由解析<br/>alias → target"]
            REWRITE["模型名改写<br/>JSON 最小编辑"]
            FWD["转发器<br/>流式 / 非流式"]
            LIMIT["限流 / 并发闸门"]
            LOG["请求日志环（元数据）"]
        end
        ST["store: settings.json / secrets.enc / audit.json"]
        SNAP["原子路由快照<br/>atomic.Pointer"]
        VAULT["密钥库<br/>AES-256-GCM"]
    end

    UP["上游 HTTP(S)"]

    PAPI --> ST
    RAPI --> ST
    KAPI --> ST
    ST --> SNAP
    SNAP --> RESOLVE
    KAUTH --> LIMIT --> RESOLVE --> REWRITE --> FWD --> UP
    FWD --> LOG
    VAULT --> FWD
    PROBE --> UP
```

### 7.3 数据模型（ER）

```mermaid
erDiagram
    PROVIDER ||--o{ MODEL : serves
    PROVIDER ||--o| PROVIDER_SECRET : has
    ROUTE ||--|{ ROUTE_TARGET : ordered_by
    MODEL ||--o{ ROUTE_TARGET : referenced_by
    PROVIDER ||--o{ ROUTE_TARGET : referenced_by
    CLIENT_KEY ||--o{ CLIENT_KEY_SCOPE : limits
    ROUTE ||--o{ CLIENT_KEY_SCOPE : allowed_by
    CLIENT_KEY ||--o{ REQUEST_LOG : issues
    ROUTE ||--o{ REQUEST_LOG : resolved_as

    PROVIDER {
        string id PK
        string label
        string kind "anthropic|openai"
        string base_url
        bool enabled
        string health "unknown|healthy|degraded|circuitOpen"
        int timeout_ms
        int max_concurrency
        bool allow_private_network
        string last_error
        datetime updated_at
    }
    PROVIDER_SECRET {
        string provider_id PK
        blob ciphertext "AES-256-GCM"
        string nonce
        string key_version
    }
    MODEL {
        string id PK "providerId/model"
        string provider_id FK
        string upstream_model
        string label
        bool enabled
        int context_window
        int max_output_tokens
        string capability "chat|responses|embedding"
    }
    ROUTE {
        string alias PK "lwt-default"
        bool enabled
        string strategy "priority|round_robin"
        int max_attempts
        int request_timeout_ms
        bool expose_in_models
    }
    ROUTE_TARGET {
        string alias FK
        int priority
        string model_id FK
        int weight
    }
    CLIENT_KEY {
        string id PK
        string label
        string key_hash "sha256"
        bool enabled
        int rpm
        int max_concurrent
        datetime expires_at
        datetime last_used_at
    }
    CLIENT_KEY_SCOPE {
        string client_id FK
        string alias_pattern "lwt-*"
    }
    REQUEST_LOG {
        int id PK
        datetime at
        string client_id
        string alias
        string model_id
        int status
        int latency_ms
        int bytes_in
        int bytes_out
        bool stream
        string fallback_path
        string error_code
    }
```

### 7.4 状态机

#### 7.4.1 Provider 生命周期

```mermaid
stateDiagram-v2
    [*] --> Disabled : 新建默认
    Disabled --> Enabled : 管理员启用
    Enabled --> Probing : 首次使用 / 手动探测
    Probing --> Healthy : 2xx 或 4xx（可达）
    Probing --> Degraded : 连接失败 / 5xx / 超时
    Healthy --> Degraded : 连续 N 次失败
    Degraded --> CircuitOpen : 失败率超阈值
    CircuitOpen --> HalfOpen : 冷却到期
    HalfOpen --> Healthy : 探测成功
    HalfOpen --> CircuitOpen : 探测失败
    Degraded --> Disabled : 管理员禁用
    Healthy --> Disabled : 管理员禁用
    CircuitOpen --> Disabled : 管理员禁用
```

> **语义约定**：`enabled` 是管理员意图，`health` 是运行时观测，**两个独立事实不得合并成一个布尔量**（平台缺口文档 §3.2 的同类教训）。禁用是「不参与路由」，删除才是「移除记录」。

#### 7.4.2 Model 状态

```mermaid
stateDiagram-v2
    [*] --> Enabled : 随 Provider 创建
    Enabled --> Disabled : 管理员禁用 / 上游 404 model_not_found
    Disabled --> Enabled : 管理员启用
    Enabled --> Deprecated : 标记弃用（仍可路由，UI 警示）
    Deprecated --> Disabled : 到期
```

#### 7.4.3 路由解析与降级

```mermaid
stateDiagram-v2
    [*] --> Resolving
    Resolving --> Rejected : alias 不存在 / 未启用
    Resolving --> Candidate : 取最高优先级可用 target
    Candidate --> Rejected : 全部 provider/model 不可用
    Candidate --> Forwarding : 选中 target
    Forwarding --> Succeeded : 2xx（含流式正常结束）
    Forwarding --> Retryable : 连接错误 / 408 / 429 / 5xx（未开始写响应）
    Retryable --> Candidate : 还有预算与候选
    Retryable --> Failed : 预算耗尽
    Forwarding --> Failed : 非重试状态码 / 流已开始后中断
    Rejected --> [*]
    Succeeded --> [*]
    Failed --> [*]
```

**硬约束**：响应一旦开始写出（首字节已 flush），**禁止**再切换上游；重试只发生在「未提交响应头」阶段。

### 7.5 路由判定表

设：`alias.enabled`、`provider.enabled`、`provider.health`、`model.enabled`、是否存在可用 fallback target、客户端 Key 作用域是否允许。

| # | alias | provider | model | health | 作用域 | 剩余候选 | 决策 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | 不存在 | — | — | — | — | — | `404 model_not_found` |
| 2 | 禁用 | — | — | — | — | — | `503 alias_disabled` |
| 3 | 启用 | 禁用 | — | — | 允许 | 有 | 跳到下一候选 |
| 4 | 启用 | 禁用 | — | — | 允许 | 无 | `503 provider_disabled` |
| 5 | 启用 | 启用 | 禁用 | — | 允许 | 有 | 跳到下一候选 |
| 6 | 启用 | 启用 | 禁用 | — | 允许 | 无 | `503 model_disabled` |
| 7 | 启用 | 启用 | 启用 | circuitOpen | 允许 | 有 | 跳到下一候选 |
| 8 | 启用 | 启用 | 启用 | circuitOpen | 允许 | 无 | `503 upstream_unavailable` |
| 9 | 启用 | 启用 | 启用 | healthy/degraded | 允许 | — | 转发；上游 429/5xx 且有候选则回退 |
| 10 | 启用 | 启用 | 启用 | 任意 | **拒绝** | — | `403 scope_denied`（不泄露 alias 详情） |
| 11 | 启用 | 启用 | 启用 | 任意 | 允许 | — | 但 Key 未配置 | `503 provider_no_key` |
| 12 | 启用 | 启用 | 启用 | 任意 | 允许 | — | 协议不匹配（如 Anthropic 路由被 `/v1/chat/completions` 命中） | `400 protocol_mismatch`（Phase 2 前） |

### 7.6 时序：流式转发

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端 CLI
    participant D as agents-hub 数据面
    participant S as 路由快照
    participant V as 密钥库
    participant U as 上游 Provider

    C->>D: POST /v1/messages (stream=true, Bearer ck_xxx)
    D->>D: 校验客户端 Key（sha256 + 常量时间比较）
    D->>D: 作用域 / 限流 / 并发闸门
    D->>S: 读原子快照解析 alias
    S-->>D: target{provider, model}
    D->>V: 解密上游 Key
    V-->>D: 明文（仅内存）
    D->>D: 改写 body.model 为真实模型名
    D->>U: POST /v1/messages (上游 Key, 白名单头)
    U-->>D: 200 text/event-stream
    D->>D: 取消本请求写超时（SetWriteDeadline 零值）
    D-->>C: 200 + 逐事件 flush
    loop 每 15s 无数据
        D-->>C: ": keepalive" 注释帧
    end
    U-->>D: message_stop
    D-->>C: 结束帧并关闭
    D->>D: 写请求日志（元数据），更新 client.lastUsedAt
    Note over C,U: 客户端断连 → 取消上游 context → 关闭上游连接
```

### 7.7 时序：上游模型切换「无感生效」

```mermaid
sequenceDiagram
    autonumber
    actor A as 管理员
    participant UI as 控制台
    participant API as 控制面
    participant ST as store
    participant SNAP as 原子快照
    participant CLI as 客户端（下一次请求）

    A->>UI: 把 lwt-default 的目标从<br/>providerA/gpt-x 改为 providerB/claude-y
    UI->>API: PUT /routes/lwt-default {confirm:true}
    API->>API: 校验（target 存在 / model 启用 / 协议兼容）
    API->>ST: 原子写 settings.json
    API->>SNAP: 构建新不可变快照并原子替换
    API-->>UI: 200 + 新快照版本号
    Note over CLI: 无需重启、无需改配置
    CLI->>API: POST /v1/chat/completions (model=lwt-default)
    API->>SNAP: 读新快照 → providerB/claude-y
    API-->>CLI: 正常响应（模型已切换）
```

### 7.8 配置分发联动（可选，Phase 2）

```mermaid
graph LR
    ROUTE["Route: lwt-default"] --> RENDER["渲染器扩展"]
    RENDER --> F1["~/.claude/settings.json<br/>ANTHROPIC_BASE_URL=代理<br/>ANTHROPIC_MODEL=lwt-default"]
    RENDER --> F2["~/.codex/config.toml<br/>base_url=代理<br/>模型=lwt-default"]
    RENDER --> F3["opencode.json<br/>models.lwt-default"]
    RENDER --> F4["dsh lwt-model.patch.yml<br/>model: lwt-default"]
    RENDER --> F5["SharedEnvProfiles 建议值<br/>LWT_LLM_BASE_URL / LWT_LLM_MODEL"]
```

> 渲染器已有「增量合并」语义（F6），扩展只需在 `Render` 中把 `Profile.Model` 换成别名并写代理 base URL；不破坏旧直连模式（新增 `mode: direct|proxy` 字段）。

### 7.9 组件视图：多 Agent 治理（C4 Level 3）

```mermaid
graph TB
    subgraph UI["agents-hub 控制台"]
        AV["内置 Agent 视图<br/>状态 / 来源徽标 / 能力矩阵"]
    end

    subgraph Hub["agents-hub 进程"]
        AAPI["/agents 控制面<br/>聚合 + 缓存 + 仲裁"]
        CHAIN["AgentStatusProvider 责任链"]
        CLI_P["CloudCLIProvider<br/>Supports={claude,codex}"]
        LOC_P["LocalProbeProvider<br/>Supports=全部已知"]
        BIND["ConfigBindingReader<br/>回读真实配置文件"]
        PROXYC["ProxyAttachReader<br/>读 baseUrl/model"]
        CACHE["TTL 缓存 60s + 熔断计数器"]
    end

    subgraph CC["cloudcli 进程（同容器）"]
        BR["桥接 :18085<br/>x-cloudcli-bridge-token / X-LWT-Internal-Secret"]
        VER["agents.verify / publishToPath<br/>repair（npm 定向重装）"]
    end

    subgraph FS["文件系统"]
        VOL["cloudcli 卷<br/>runtime/versions + home/.claude|.codex|.config/opencode"]
        PATH["/usr/local/sbin 或 ~/.local/bin<br/>shim"]
        CFG["Agent 配置文件<br/>settings.json / config.toml / opencode.json"]
        AGY["~/.gemini/antigravity-cli/settings.json<br/>（待验证，U8）"]
    end

    AV --> AAPI --> CHAIN
    CHAIN --> CLI_P
    CHAIN --> LOC_P
    CLI_P -->|GET /status<br/>POST /agents/repair| BR
    BR --> VER --> VOL
    VER --> PATH
    LOC_P --> PATH
    LOC_P --> VOL
    AAPI --> BIND --> CFG
    AAPI --> PROXYC --> CFG
    BIND -.只读.-> AGY
    AAPI --> CACHE
```

**说明**：
- `CloudCLIProvider` 与 `LocalProbeProvider` 互不调用；由 `CHAIN` 决定谁回答，避免「降级实现里又调一次 cloudcli」的递归。
- `ConfigBindingReader` / `ProxyAttachReader` **只有一个实现**且只读文件：无论 cloudcli 是否可用，绑定与代理接入状态都来自 agents-hub 自己读取，不存在双来源。
- `agy` 的配置文件仅作为只读探测目标；是否写入取决于 U8。

### 7.10 Agent 状态机

```mermaid
stateDiagram-v2
    [*] --> Unknown : 首次请求
    Unknown --> Absent : 未找到可执行文件 / 桥接报 absent
    Unknown --> Installed : --version 成功
    Absent --> Installed : 安装完成（cloudcli repair/publish 后复探）
    Installed --> Broken : 体积低于阈值 / --version 失败
    Broken --> Installed : cloudcli repair 成功
    Installed --> Degraded : 配置文件存在但绑定缺失或代理地址不可达
    Degraded --> Installed : 绑定修复
    Installed --> Unknown : 缓存过期且探测超时
    Broken --> Absent : 版本树被清理
```

**语义约定**（与 ADR-4 同源）：
1. `Absent` 不是错误，是合法状态；UI 用中性色，不弹告警。
2. `Broken` **只能**由 cloudcli 的 `verify` 语义产生（截断/不可执行），本地探测不臆造 `Broken`，只能给 `Installed(version empty)` 并标 `probeFailed=true`；否则会出现「本地说坏了、cloudcli 说好的」的分裂（I9）。
3. `Degraded` 仅用于「装了但用不上」：配置文件缺失、绑定指向不存在的 Provider、代理地址不可达。它不影响 `Installed` 事实。

### 7.11 时序：cloudcli 优先的查询

```mermaid
sequenceDiagram
    autonumber
    participant UI as 控制台
    participant H as agents-hub /agents
    participant C as 缓存
    participant CC as cloudcli 桥接
    participant FS as 文件系统

    UI->>H: GET /agents
    H->>C: 读 (ttl 60s)
    alt 缓存命中
        C-->>H: 上次聚合结果
    else 缓存未命中
        H->>H: 读 settings.cloudcliBridge（地址 + 是否启用）
        alt 未配置 / 熔断中
            H->>H: 标记 degradedReason=bridge_unconfigured|circuit_open
        else 已配置
            H->>CC: GET /status（总超时 2s）
            alt 200 且 installed
                CC-->>H: agents.items[{id,state,version,path,shim}]
                H->>H: 采用 cloudcli 答案（source=cloudcli）
            else 非 200 / 超时 / installed=false
                H->>H: 熔断计数 +1，degradedReason=bridge_unreachable|cloudcli_not_installed
            end
        end
        loop 每个已知 Agent（claude/codex/agy/opencode）
            alt 已有 cloudcli 答案且 Supports(agent)
                H->>H: 保留 cloudcli 条目
            else
                H->>FS: LookPath + <bin> --version（8s）
                FS-->>H: path / version（可能为空）
                H->>H: source=local-probe，必要时 agent_not_managed_by_cloudcli
            end
            H->>FS: 读 Agent 配置文件（绑定 / baseUrl / model）
            H->>H: 合并 binding + proxyAttach + capabilities
        end
        H->>C: 写缓存（含每项 source 与 degradedReason）
    end
    H-->>UI: { items[], sources{cloudcli:bool, localProbe:bool}, fetchedAt }
```

### 7.12 时序：cloudcli 优先的管理动作

```mermaid
sequenceDiagram
    autonumber
    actor A as 管理员
    participant H as agents-hub
    participant CC as cloudcli 桥接
    participant FS as 文件系统

    A->>H: POST /agents/claude/actions/repair {confirm:true}
    H->>H: requireWrites + confirm 校验 + 审计开始
    H->>H: 能力协商：cloudcli 可用且 Supports(claude) 且 Actions 含 repair？
    alt 满足
        H->>CC: POST /agents/repair（超时 30s，与自定义动作上限对齐）
        alternate 200
            CC-->>H: { repaired[], stillBroken[], path, agents[] }
            H->>H: 失效缓存；审计 success
            H-->>A: 200 + 结果（source=cloudcli）
        else 超时 / 5xx
            H->>H: 审计 failed；不回落本地安装
            H-->>A: 502 + code=upstream_action_failed（附 hint：去 cloudcli 控制台）
        end
    else 不满足（cloudcli 未运行 / 不纳管 / 动作不支持）
        H-->>A: 409 + code=upstream_unavailable + capabilities 说明
        Note over H: 绝不静默改走「本地安装」，因为不存在本地安装器（G13）
    end

    A->>H: PUT /agents/claude/binding {providerId, confirm:true}
    H->>H: 校验 provider 存在 + target 在白名单（policy.allowedRoots）
    H->>FS: 备份 + 原子写配置文件（provider.Render）
    H->>H: 失效缓存；审计 agent-binding
    H-->>A: 200 + 回读的真实生效值
```

### 7.13 数据源仲裁判定表

设：`B`=cloudcli 桥接健康（可配置 + `/health` 200 + `/status` 200）、`S`=该 Agent 被 cloudcli 纳管（`AGENT_SPECS` 含之）、`P`=操作类型（读/写）。

| # | B | S | 操作 | 决策 | `source` | 返回语义 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | ✅ | ✅ | 读状态 | 用 cloudcli `items` | `cloudcli` | 含 `state ∈ ok/absent/broken`、`version`、`path`、`shim` |
| 2 | ✅ | ✅ | repair / publish | 转发 cloudcli | `cloudcli` | 200/502；**不回落** |
| 3 | ✅ | ❌ | 读状态 | 本地探测 | `local-probe` | `degradedReason=agent_not_managed_by_cloudcli` |
| 4 | ✅ | ❌ | repair | 拒绝 | — | `409 unsupported_action`（能力矩阵显式说明原因） |
| 5 | ❌ | — | 读状态 | 本地探测 | `local-probe` | `degradedReason ∈ {bridge_unconfigured, bridge_unreachable, cloudcli_not_installed, bridge_timeout, circuit_open}` |
| 6 | ❌ | — | repair / publish | 拒绝 | — | `409 upstream_unavailable` + `hint` 指向 cloudcli 控制台 |
| 7 | 任意 | 任意 | probe（重新探测） | 本地 + 可选 cloudcli 强制刷新 | 同 1/3/5 | 202 + `jobId` 或同步短结果；**总是失效缓存** |
| 8 | 任意 | 任意 | 读绑定 / 读代理接入 | agents-hub 自己读文件 | `local-read` | 永不依赖 cloudcli；文件缺失返回 `binding=null` 而非 500 |
| 9 | 任意 | 任意 | 改绑定 | agents-hub 写文件 | `local-write` | 受 `allowWrites` + `confirm`；目标必须在 `allowedRoots` |
| 10 | 任意 | 任意 | 安装 / 升级 / 卸载 | **不存在该动作** | — | `404 unknown_action`；不要以 `501` 暗示「以后会做」 |
| 11 | ✅ | ✅ | 读认证态 | cloudcli 不提供，本地弱信号 | `local-read` | `authSignal ∈ {configured, unknown}`，**不输出 `loggedOut`** |
| 12 | 任意 | `agy` | 任意写（含渲染） | 仅在 U8 证实后允许 | — | 之前一律 `409 unsupported_action` |

> 与 §7.5 的关系：§7.5 管「模型请求怎么路由」，本表管「Agent 状态与动作怎么取数」。二者共用同一套 `enabled/health` 双事实原则，不得把 `source=local-probe` 当作「不可信因此丢弃」，也不得把 `source=cloudcli` 当作「永远新鲜」（它有 60 秒缓存，F46）。

---

## 8. 契约设计

### 8.1 数据面（对外，客户端 Key 鉴权）

| 方法 | 路径 | 说明 | 备注 |
| :--- | :--- | :--- | :--- |
| GET | `/v1/models` | 列出 `expose_in_models=true` 的别名（OpenAI 列表形状） | 无需 Key 也可配置为公开只读；默认需要 Key |
| GET | `/v1/models/{alias}` | 单个别名元数据（context、最大输出、能力） | 别名不存在 → 404 |
| POST | `/v1/chat/completions` | OpenAI Chat Completions，`stream` 支持 | 目标 Provider `kind` 必须为 `openai` |
| POST | `/v1/responses` | OpenAI Responses（Codex wire=`responses`） | Phase 1 |
| POST | `/v1/messages` | Anthropic Messages，`stream` 支持 | 目标 Provider `kind` 必须为 `anthropic` |
| POST | `/v1/embeddings` | 向量化 | Phase 3（非目标默认关闭） |

**鉴权头**：`Authorization: Bearer ck_<id>_<secret>`（或 `X-LWT-Proxy-Key`）。Key 只存 sha256，明文仅在创建响应中出现一次。

**统一错误体**（与现有控制面风格一致，见 `server.go:130-132`）：

```json
{
  "ok": false,
  "code": "model_disabled",
  "error": "model 'providerA/gpt-x' is disabled",
  "requestId": "req-8f3a9e2c",
  "alias": "lwt-default"
}
```

错误码表：

| HTTP | code | 触发 |
| :-: | :--- | :--- |
| 400 | `bad_json` / `protocol_mismatch` | 请求体非法 / 协议与目标 Provider 不兼容 |
| 401 | `missing_client_key` / `invalid_client_key` | 无 Key / Key 不匹配或已撤销 |
| 403 | `scope_denied` | Key 不允许该 alias |
| 404 | `model_not_found` | alias 未注册 |
| 413 | `body_too_large` | 请求体超限（默认 8MiB） |
| 429 | `rate_limited` / `concurrency_limited` | 触发 Key 限流 |
| 502 | `upstream_connect_failed` / `upstream_bad_response` | 连接失败 / 上游响应不可解析 |
| 503 | `alias_disabled` / `provider_disabled` / `model_disabled` / `provider_no_key` / `upstream_unavailable` | 见 §7.5 |
| 504 | `upstream_timeout` | 首字节超时 |

### 8.2 控制面（新增，沿用现有鉴权 + `allowWrites` + `confirm`）

```yaml
openapi: 3.1.0
info: { title: agents-hub model control plane, version: 1.1.0 }
servers: [{ url: /plugins/agents-hub }]
security: [{ bridgeToken: [] }, { internalSecret: [] }]
paths:
  /providers:
    get:  { summary: 列表（含 models[]、enabled、health），永不回显 Key }
    post: { summary: 新建 Provider（可同时带 models[]） }
  /providers/{id}:
    put:    { summary: 全量更新（profile + models），confirm=true }
    patch:  { summary: 局部更新（enabled / label / timeoutMs / baseUrl） }
    delete: { summary: 删除（可选 purgeModels=true；不回滚已写入的 Agent 配置） }
  /providers/{id}/models:
    get:  { summary: 该 Provider 下的模型列表 }
    post: { summary: 新增模型 }
  /providers/{id}/secret:
    put:    { summary: 写入/轮换上游 Key（加密落盘，响应仅 hasKey） }
    delete: { summary: 清除 Key }
  /providers/{id}/probe:
    post: { summary: 202 + jobId：探测连通性（短超时，异步） }
  /models/{modelId}:
    patch:  { summary: enabled / label / contextWindow / maxOutputTokens }
    delete: { summary: 删除（若被 Route 引用则 409 route_referenced） }
  /routes:
    get:  { summary: 别名列表（含解析后的 target 链） }
    post: { summary: 新建别名 }
  /routes/{alias}:
    put:    { summary: 全量替换（targets 有序） }
    patch:  { summary: enabled / strategy / maxAttempts / timeoutMs }
    delete: { summary: 删除（被 ClientKey 引用则 409 key_referenced） }
  /clients:
    get:  { summary: 客户端 Key 列表（只返回前缀与 hasKey、lastUsedAt） }
    post: { summary: 创建，返回一次性明文 key }
  /clients/{id}:
    patch:  { summary: enabled / rpm / maxConcurrent / scopes }
    delete: { summary: 撤销 }
  /proxy/status:
    get:  { summary: enabled、监听地址、快照版本、并发数、近 1 分钟成败计数 }
  /proxy/logs:
    get:  { summary: 最近请求元数据（脱敏，?limit=100） }
  /status:
    get:  { summary: 扩展：新增 proxy.baseUrl 与 consumers[] 绑定关系 }
```

**JSON Schema 摘要（Route）**：

```json
{
  "$id": "lwt.agentshub.route.v1",
  "type": "object",
  "required": ["alias", "targets"],
  "properties": {
    "alias": { "type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{0,63}$" },
    "enabled": { "type": "boolean", "default": true },
    "strategy": { "enum": ["priority", "round_robin"], "default": "priority" },
    "maxAttempts": { "type": "integer", "minimum": 1, "maximum": 3, "default": 2 },
    "requestTimeoutMs": { "type": "integer", "minimum": 1000, "maximum": 600000, "default": 120000 },
    "exposeInModels": { "type": "boolean", "default": true },
    "targets": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "required": ["modelId"],
        "properties": {
          "modelId": { "type": "string" },
          "priority": { "type": "integer", "minimum": 0, "default": 0 },
          "weight": { "type": "integer", "minimum": 0, "default": 1 }
        }
      }
    }
  }
}
```

### 8.3 兼容映射（旧 → 新）

| 旧结构 | 新结构 | 迁移规则 |
| :--- | :--- | :--- |
| `ProviderProfile.Model`（单值） | `Provider.Models[0].UpstreamModel` | 启动时若 `Models` 为空且 `Model` 非空，自动生成一条模型 |
| `Settings.ActiveProvider` | `Route{alias=provider.ID, targets=[该 provider 的首模型]}` | 自动补一条同名 alias，保持 `activate` 语义 |
| `PUT /providers/{id}`（旧 body） | 仍接受，`models` 省略时沿用旧行为 | 响应新增字段，不删旧字段 |
| `provider-secrets.json`（明文） | `provider-secrets.enc.json`（AES-GCM） | 首次启动迁移：加密写入新文件，旧文件改名 `.legacy` 并 `0600`，日志提示人工删除 |

### 8.4 Agent 治理数据模型

```mermaid
erDiagram
    AGENT_DESCRIPTOR ||--o| AGENT_RUNTIME_STATUS : observed_as
    AGENT_DESCRIPTOR ||--o{ AGENT_CONFIG_BINDING : binds
    AGENT_DESCRIPTOR ||--o{ AGENT_ACTION_CAPABILITY : offers
    AGENT_CONFIG_BINDING }o--|| PROVIDER : points_at
    AGENT_CONFIG_BINDING }o--o| ROUTE : aliases_to

    AGENT_DESCRIPTOR {
        string id PK "claude|codex|agy|opencode"
        string label
        string vendor "anthropic|openai|google|community"
        string kind "cli|sdk-binary"
        bool known "静态注册表命中"
        string definition_source "builtin|plugin-manifest"
    }
    AGENT_RUNTIME_STATUS {
        string agent_id PK
        string state "unknown|absent|installed|broken|degraded"
        string version
        string path "版本树真实路径"
        string shim "PATH 上的入口（可空）"
        int size_bytes
        string source "cloudcli|local-probe"
        string degraded_reason "枚举，见 7.13"
        bool probe_failed
        string probe_error "脱敏后的短文本"
        datetime observed_at
        int ttl_seconds
        string auth_signal "configured|unknown"
    }
    AGENT_CONFIG_BINDING {
        string agent_id PK
        string config_path "实际读取的文件"
        string provider_id FK "可空"
        string route_alias "可空"
        string base_url "回读的生效值"
        string model "回读的生效值"
        bool proxy_attached
        string binding_source "local-read"
        bool file_exists
        string render_mode "direct|proxy"
        datetime updated_at
    }
    AGENT_ACTION_CAPABILITY {
        string agent_id PK
        string action "probe|repair|publish|bind|install|upgrade|uninstall"
        bool supported
        string executor "cloudcli|agents-hub|none"
        string requires "allowWrites+confirm|none"
        string reason "不支持时的原因"
    }
```

**JSON 示例（`GET /agents`，字段全部可空，数组永不为 null）**：

```json
{
  "ok": true,
  "fetchedAt": "2026-12-15T08:00:00Z",
  "sources": { "cloudcli": true, "localProbe": true },
  "cloudcli": { "configured": true, "reachable": true, "installed": true, "circuitOpen": false },
  "items": [
    {
      "id": "claude",
      "label": "Claude Code",
      "vendor": "anthropic",
      "state": "installed",
      "version": "2.x.y",
      "path": "<cloudcliVolume>/runtime/current/node_modules/@anthropic-ai/.../claude",
      "shim": "/usr/local/sbin/claude",
      "sizeBytes": 0,
      "source": "cloudcli",
      "degradedReason": null,
      "probeFailed": false,
      "authSignal": "configured",
      "capabilities": [
        { "action": "probe", "supported": true, "executor": "agents-hub" },
        { "action": "repair", "supported": true, "executor": "cloudcli" },
        { "action": "publish", "supported": true, "executor": "cloudcli" },
        { "action": "bind", "supported": true, "executor": "agents-hub" },
        { "action": "install", "supported": false, "executor": "none", "reason": "cloudcli 未提供安装动作" }
      ],
      "binding": {
        "configPath": "<cloudcliVolume>/home/.claude/settings.json",
        "fileExists": true,
        "providerId": "gateway-a",
        "routeAlias": null,
        "baseUrl": "https://gateway.example.com",
        "model": "lwt-default",
        "proxyAttached": true,
        "renderMode": "direct"
      }
    },
    {
      "id": "agy",
      "label": "Antigravity CLI",
      "vendor": "google",
      "state": "absent",
      "version": null,
      "path": null,
      "shim": null,
      "source": "local-probe",
      "degradedReason": "agent_not_managed_by_cloudcli",
      "probeFailed": false,
      "authSignal": "unknown",
      "capabilities": [
        { "action": "probe", "supported": true, "executor": "agents-hub" },
        { "action": "repair", "supported": false, "executor": "none", "reason": "cloudcli 不纳管 agy" }
      ],
      "binding": null
    }
  ]
}
```

**硬约束**：
1. `source` 必填，取值仅 `cloudcli` / `local-probe`；`binding` 相关字段的 `bindingSource` 恒为 `local-read`。
2. `authSignal` 只允许 `configured` / `unknown`；**禁止**输出 `loggedIn`/`loggedOut`——cloudcli 自己也只能从错误文本反推（§4.4）。
3. `degradedReason` 是闭集，UI 按枚举给固定文案，不拼接自由文本。
4. `capabilities` 必须显式列出 `install`/`upgrade`/`uninstall` 为 `supported:false`，防止 UI 猜。

### 8.5 Agent 治理 REST 契约

| 方法 | 路径 | 语义 | 闸门 |
| :--- | :--- | :--- | :--- |
| GET | `/agents` | 聚合列表（缓存 60 秒），含 `sources`/`capabilities`/`binding` | 只读 |
| GET | `/agents/{id}` | 单 Agent 详情（不额外 spawn，复用缓存） | 只读 |
| GET | `/agents/{id}/capabilities` | 能力矩阵 + 每项的执行者与原因 | 只读 |
| POST | `/agents/{id}/probe` | 强制失效缓存并重新探测；`?refresh=cloudcli` 时同时强刷 cloudcli（若可达） | 只读副作用（不写文件），但会 spawn，故限流：每 Agent ≥5 秒一次 |
| POST | `/agents/{id}/actions/{action}` | `action ∈ repair|publish`；转发 cloudcli | `allowWrites` + `confirm:true` + 审计 |
| PUT | `/agents/{id}/binding` | 设置/清除 Provider 绑定并渲染配置文件 | `allowWrites` + `confirm:true` + `allowedRoots` + 审计 |
| GET | `/agents/status` | 精简聚合：`{cloudcli:{...}, counts:{installed,absent,broken,degraded}, circuitOpen}` | 只读 |

**统一错误码（补充 §8.1 表）**：

| HTTP | code | 触发 |
| :-: | :--- | :--- |
| 404 | `unknown_agent` | `{id}` 不在静态注册表 |
| 404 | `unknown_action` | 动作不存在（含 install/upgrade/uninstall） |
| 409 | `upstream_unavailable` | cloudcli 不可达且该动作只由 cloudcli 执行（表 7.13 #6） |
| 409 | `unsupported_action` | 能力矩阵 `supported:false`（表 7.13 #4、#10、#12） |
| 502 | `upstream_action_failed` | cloudcli 返回 5xx 或超时 |
| 429 | `probe_throttled` | `probe` 过于频繁 |
| 400 | `confirm_required` / `read_only` | 与现有双闸门一致（F12） |

**服务发现与鉴权对接（不硬编码端口/密钥）**：

| 项 | 方案 | 依据 |
| :--- | :--- | :--- |
| cloudcli 地址 | 优先读 `cloudcliVolume/config.json` 的 `cloudcliPort`（须先判 `platformWebPort()` 注入值，因为平台端口可能避让）；其次用 `settings.cloudcliBridge` 显式覆盖；默认 `http://127.0.0.1:18085` | `plugins/cloudcli/lib/config.js:40-52`、`:97-98`、F26、U9 |
| 凭据 | 首选 `LWT_INTERNAL_SECRET`（cloudcli 的 `createAuthorizer` 接受 `X-LWT-Internal-Secret`）；否则需读取 cloudcli `secrets.json` 的 `bridgeToken`——**这让 agents-hub 具备跨插件读密钥能力，默认不开启**，仅在管理员显式填写桥接令牌（按其 F9 方案加密存储）后启用 | F48、U10 |
| 平台侧通道 | 不用于进程间调用（`/api/Plugins/Invoke` 需要平台会话，I17）；仅在 UI 需要「去 cloudcli 控制台」时给出链接 | F56 |
| 超时 | `/health` 2s、`/status` 2s、`/agents/repair` 30s（与自定义动作上限一致） | F28、F42 |
| 禁止 | 不把 cloudcli 端口/令牌写入 `plugin.json`、`settings.json` 明文、文档或 Git | AGENTS.md §7 |

---

## 9. 关键实现要点

### 9.1 单端口双路由树

```go
// 控制面沿用现有 auth()；数据面用客户端 Key 鉴权，二者互不共享凭据。
mux.HandleFunc("GET /health", s.handleHealth)                 // 公开
mux.Handle("GET /providers", s.auth(http.HandlerFunc(s.handleProviders)))
// ... 现有控制面路由不变 ...

// 数据面（proxy disabled 时统一 404，避免暴露能力）
mux.Handle("GET /v1/models", s.proxyGate(s.handleModels))
mux.Handle("POST /v1/messages", s.proxyGate(s.handleMessages))
mux.Handle("POST /v1/chat/completions", s.proxyGate(s.handleChatCompletions))
mux.Handle("POST /v1/responses", s.proxyGate(s.handleResponses))
```

- `proxyGate`：`proxy.enabled=false` → `404`；否则校验客户端 Key、限流、写响应头。
- 路由命名空间天然不重叠（`/v1/` vs 现有全部控制面路径），无需在 Ingress 上加正则。
- 若需经 Ingress 暴露，新增一条 `match.path="/v1"` 的路由即可：评分规则下「最长前缀」胜出（F23），`auth` 选 `secret_token` 或 `none`（后者依赖应用层 Key）。

### 9.2 客户端 Key 分发（不落仓库）

| 消费者 | 分发方式 | 说明 |
| :--- | :--- | :--- |
| 容器内 Agent CLI | 平台 `SharedEnvProfiles`（`EnvRefs`）或渲染进 Agent 配置的 `env` 块 | 与现有 `ANTHROPIC_AUTH_TOKEN` 同级；值只存在运行时环境 |
| `cloudcli` / `web-vscode` | 复用其现有「读 settings.json env 块」路径（F30） | 无需改这两个插件 |
| `dsh` | 其 manifest 已有 `extraEnv` 机制（F31） | 通过平台共享环境注入 |
| 外部客户端 | 控制台一次性展示 + 手工配置 | 明文只出现一次 |

> **禁止**：把客户端 Key 写进 `plugin.json`、`acceptance-cases.json`、文档或 Git。`socks5-proxy` 的 `secretValue` 直写清单是反例，不应复制（`plugins/socks5-proxy/plugin.json:136`）。

### 9.3 流式实现

```go
func (s *Server) streamProxy(w http.ResponseWriter, r *http.Request, up *http.Response, alias string) error {
    // 1) 取消本请求的服务器写超时（否则 WriteTimeout=120s 会截断长流）
    rc := http.NewResponseController(w)
    _ = rc.SetWriteDeadline(time.Time{})

    copyHeaders(w.Header(), up.Header, allowedResponseHeaders)
    w.WriteHeader(up.StatusCode)
    _ = rc.Flush()

    upCtx, cancel := context.WithCancel(r.Context())   // 客户端断连即取消
    defer cancel()

    buf := make([]byte, 32*1024)
    for {
        n, err := up.Body.Read(buf)
        if n > 0 {
            _ = rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
            if _, werr := w.Write(buf[:n]); werr != nil { return werr }
            if ferr := rc.Flush(); ferr != nil { return ferr }
        }
        if err != nil { break }
    }
    return nil
}
```

要点：
- **必须**逐事件 `Flush`，不可包 `bufio.Writer`（平台侧已关闭缓冲，F24）。
- 心跳由上游数据自然产生；若上游长时间静默（长思考），由定时器每 15 秒写 `: keepalive\n\n`（与 `disk-explorer` 范式一致，F36），既保活也穿透 Ingress 100 秒空闲限制（F25）。
- 客户端断开时必须 `cancel()` 上游请求，否则上游继续计费。

### 9.4 模型名改写（最小编辑）

```go
// 使用 json.Decoder.UseNumber 保留数字精度；只改 model 字段，其余键原样回写。
dec := json.NewDecoder(bytes.NewReader(body))
dec.UseNumber()
var payload map[string]any
if err := dec.Decode(&payload); err != nil { /* 400 bad_json */ }
payload["model"] = resolved.UpstreamModel
out, _ := json.Marshal(payload)
```

> 不用「正则替换 `"model": "..."`」：会误伤 tools schema 或 system 文本中的同名字符串。

### 9.5 SSRF 防护

```text
ValidateBaseURL(raw, allowPrivate):
  u ← url.Parse(raw)
  ASSERT u.Scheme ∈ {https} OR (u.Scheme == http AND provider.allowInsecureHttp)
  ASSERT u.Host != ""
  ips ← net.LookupIP(u.Hostname)            // 保存解析结果，转发时复用同一 Transport 的 DNS
  FOR EACH ip:
     REJECT IF ip.IsLoopback()
     REJECT IF ip.IsLinkLocalUnicast() OR ip.IsLinkLocalMulticast()
     REJECT IF ip == 169.254.169.254        // 云元数据
     REJECT IF ip.IsUnspecified()
     REJECT IF isPrivate(ip) AND NOT allowPrivate
  client.CheckRedirect ← func(...) error { return http.ErrUseLastResponse }
```

- 出站头白名单：`content-type`、`accept`、`accept-encoding`、`anthropic-version`、`anthropic-beta`、`openai-beta`、`openai-organization`、`user-agent`（固定为 `lwt-agents-hub/1.1`）。
- 删除入站 `Cookie`、`X-LWT-*`、`X-Forwarded-*`、`Host`。
- 响应头白名单：`content-type`、`request-id`、`x-request-id`、`anthropic-ratelimit-*`、`openai-processing-ms`、`retry-after`；**不透传** `Set-Cookie`。

### 9.6 密钥加密与迁移

复用 `mcp-bridge` 已验证的形态（F34）：`state/secrets.key`（32 字节，`0600`）→ AES-256-GCM，`AAD = providerID`，`nonce` 随机 12 字节，存储 `{v:2, nonce, ciphertext}`。迁移在 `store.Open` 后执行一次，幂等。

### 9.7 快照与热更新

- `Settings` 变更后构建**不可变** `Snapshot{version, providers, models, routes, clients}`，`atomic.Pointer` 替换；数据面每请求读一次指针。
- 目的：避免每请求加锁；路由变更为 O(1) 生效，无需重启消费者。
- 快照版本号暴露在 `/proxy/status`，便于排查「为什么请求还走旧上游」。

### 9.8 可观测性

| 项 | 实现 |
| :--- | :--- |
| 请求日志 | 环形 500 条（复用 `store` 的审计形态），字段见 ER `REQUEST_LOG`；不存正文 |
| 计数 | 每 alias/provider 的成功/失败/429/5xx 计数（进程内，重启清零） |
| 审计 | 所有控制面写操作沿用 `s.audit(...)` |
| 日志脱敏 | 输出前统一过 `maskSecret` + `guard` 规则；Key 只打印前 4 位与长度 |

### 9.9 Agent 治理的实现骨架（最小接口）

```go
// internal/agent 包：一个接口、两个实现、一个聚合器。
// 零新依赖：HTTP 用 net/http，探测用 os/exec，缓存用 time + mutex。

type StatusProvider interface {
    Name() string                                  // "cloudcli" | "local-probe"
    Supports(agentID string) bool                  // 能力协商：不认识就返回 false
    List(ctx context.Context) ([]Status, error)    // 稳态调用；不得返回部分结果 + 错误
    Probe(ctx context.Context, agentID string) (Status, error)
}

// Actions 单独成接口：只有 cloudcli 实现它。
// 用「接口隔离」而不是「在 StatusProvider 上塞一个 ErrNotSupported」，
// 这样编译期就能看出 agents-hub 没有安装实现。
type ActionProvider interface {
    Actions(agentID string) []Capability
    Execute(ctx context.Context, agentID, action string) (ActionResult, error)
}

type Aggregator struct {
    providers []StatusProvider        // 固定顺序：[cloudcli, local]
    actions   []ActionProvider        // 目前只有 cloudcli
    cache     *ttlCache               // key=agentID, ttl=60s
    breaker   *simpleBreaker          // 3 次失败 → 60s 直连跳过
}

// 仲裁逻辑全部集中在聚合器，handler 不写 if cloudcli。
func (a *Aggregator) List(ctx context.Context) Snapshot { ... }
```

**为什么不是一个 `interface{ List(); Repair(); Install() }`**：
- 若把 `Install` 放进同一接口，两个实现都得写 `Install`，本地实现只能写 `panic`/`ErrUnsupported`，等于给「第二个安装器」留了入口（ADR-8）。
- 接口隔离后，`ActionProvider` 只有 cloudcli 一个实现，代码评审时新增实现会被立刻看见。

**缓存与熔断的实测约束**：cloudcli 的 `/status` 内部对每个 Agent 执行 `spawnSync`（F42），60 秒缓存（F46）；agents-hub 若在自己的 TTL 内再次调用，会把 cloudcli 的缓存价值放大——因此 agents-hub 的 TTL 建议 **不短于** 60 秒，`POST /agents/{id}/probe` 才是唯一的强刷入口。

---

## 10. 决策记录（ADR）

### ADR-1：数据面内嵌 agents-hub，而非新插件或复用 mcp-bridge

- **背景**：Provider 配置、密钥、渲染、审计都已在 agents-hub；消费者需要稳定地址与模型别名。
- **选项**：A 内嵌单端口；B 内嵌额外端口；C 新插件；D 扩展 mcp-bridge；E 外挂 LiteLLM。
- **决定**：A。
- **理由**：配置与转发共享同一份数据模型，避免两处状态机同步（C 的最大成本）；mcp-bridge 的协议域是 MCP 工具调用，混入 chat 数据面会让两套语义互相污染（D）；外挂方案新增镜像、端口与凭据面，违背平台「插件即能力」的收敛原则（E）。B 的额外端口无法保证稳定（`avoid` 会避让，F26），而单端口已可通过 `httptest` 与路径前缀做到隔离。
- **代价**：控制面与数据面同进程，代理故障会影响控制台；通过「数据面独立超时 + 独立并发闸门 + `proxy.enabled` 开关」限制影响面。

### ADR-2：转发实现用标准库 `httputil.ReverseProxy` + 自定义 `Rewrite` / `ModifyResponse`

- **选项**：自写 `io.Copy` 循环；`httputil.ReverseProxy`；引入第三方网关库。
- **决定**：`ReverseProxy`（非流式与流式共用），流式场景配 `FlushInterval: -1`（立即刷新）。
- **理由**：标准库已处理 hop-by-hop 头、连接复用与 `FlushInterval` 语义；`go.mod` 保持零依赖（F16）；仓内已有 `socks5-proxy` 使用先例（F35）。
- **代价**：需要显式关闭 `Set-Cookie` 透传、重定向跟随与自动解压（默认 `Transport` 会自动加 `Accept-Encoding`，必须显式禁用以免上游返回压缩流导致逐块 flush 失效）。

### ADR-3：MVP 只做协议保持 + 模型名改写，不做跨协议翻译

- **理由**：四类现存消费者各自已说自己的协议（§4.3）；跨协议翻译需处理 tool_use / thinking / stop_reason / 流式事件名映射，是 LiteLLM 级工程量，且每一处都是静默错误源。
- **决定**：`/v1/messages` 只路由到 `kind=anthropic`；`/v1/chat/completions`、`/v1/responses` 只路由到 `kind=openai`；不匹配返回 `400 protocol_mismatch`。
- **后续**：Phase 2 若确有「Anthropic 端点服务 Codex」需求，再引入独立 `internal/translate` 包，且只在显式开启时生效。

### ADR-4：Provider 健康状态与管理员启停分离

- **理由**：平台缺口文档已记录「合并布尔量导致假故障」的教训（§3.2）。
- **决定**：`enabled`（意图）与 `health`（观测）双字段；路由只要求 `enabled && health != circuitOpen`；`degraded` 仍可尝试（作为最后候选）。

### ADR-5：客户端 Key 与上游 Key 分离，客户端 Key 只存哈希

- **决定**：`sha256(key)` 落盘；比较时先哈希再 `subtle.ConstantTimeCompare`（与 `_runtime/lib/server.js` 的 `constantTimeEqual` 同思路）。
- **理由**：即使 `settings.json` 泄漏也无法直接使用；撤销只需删哈希。

### ADR-6：不做计费/多租户/缓存

- **理由**：当前实例是单管理员平台，消费者是容器内固定几个 CLI 与插件；计费与配额账本会引入对账、精度、结算周期等完全无关的复杂度。
- **保留扩展点**：`MODEL` 上保留 `capability`，`REQUEST_LOG` 保留 `bytes_in/bytes_out`，未来若需统计可在不改表的前提下聚合。

### ADR-7：持久化继续用 JSON 文件，不引入数据库

- **理由**：数据量级为「个位数 Provider、十几个模型、几条路由、几个 Key」；`store` 已有原子写与互斥（F8/F9）。引入 SQLite 会新增 CGO/迁移面，与当前零依赖形态冲突。
- **代价**：请求日志只能进程内环形缓冲，重启丢失；这对「排障」够用，对「审计」不够——若未来需要持久审计，再单独落盘。

### ADR-8：Agent 状态的单一真相源是 `cloudcli`，agents-hub 只做适配与叠加

- **背景**：`cloudcli` 已经拥有 Agent 的下载、校验（含截断态）、修复、PATH 发布与版本探测（F40~F47）；`agents-hub` 另有一份硬编码探测表（F50）。两份判定标准已经出现漂移（I9），且 `agents-hub` 若再实现安装器必然与 cloudcli 抢版本树/shim/PATH 块（I11）。
- **选项**：
  - A. agents-hub 也实现安装器（双头）；
  - B. 完全依赖 cloudcli，cloudcli 缺席时不显示 Agent；
  - C. cloudcli 优先 + 本地只读降级（适配器 + 责任链 + 能力协商）。
- **决定**：C。
- **理由**：
  1. 「安装/修复」是**写共享文件系统**的动作，只能有一个执行者；cloudcli 已经承担且有真实故障模式（截断二进制）的处理经验（F41、F45）。
  2. 「绑定到哪个 Provider / 是否走代理」是 agents-hub 的既有领域（F6、F54），cloudcli 明确不管理（§4.4）；若交给 cloudcli，会把两插件的职责重新揉在一起。
  3. B 会让「cloudcli 未安装」这一常见状态变成「什么都看不到」，而本地探测（PATH + `--version`）成本极低、无副作用（F49）。
- **代价**：
  1. 需要能力协商（否则 cloudcli 对 `agy` 给出的空答案会被误当权威），实现上多一层 `Supports()`。
  2. 两种 `source` 的语义要在 UI 上明确标注，否则运维会以为两个面板数据冲突。
  3. 降级态天然「信息更少」：本地探测给不出 `broken`，只能给 `probeFailed`（§7.10 约束 2）。
- **被否决方案的残余价值**：若未来 cloudcli 被移除，只需实现 `LocalProbeProvider` 的写能力（并取得 `process:spawn`），聚合器与契约不变——这是接口隔离带来的可逆性。

### ADR-9：非 cloudcli 纳管 Agent（`agy` 等）以「注册表 + 能力声明」扩展，而不是改渲染器分支

- **背景**：`agy` 在当前仓库、cloudcli 清单与容器中都没有生产引用（F57、U7）；它是否会成为长期支持项尚不确定。同时 `provider.Normalize` 的 Agent 白名单是硬编码 map（F52），`allowedRoots` 也是硬编码（F53）——每加一个 Agent 就要改三处代码。
- **选项**：
  - A. 在 `provider.go` 里加 `case "agy"` 与对应渲染器；
  - B. 建立 `AgentDescriptor` 注册表（id / label / vendor / 配置路径 / 探测 argv / 能力），渲染器按「协议族」而非「Agent 名」分派；
  - C. 不做 `agy`，等 cloudcli 纳管。
- **决定**：B，且**分两步**：第一步只做只读治理（状态/版本/配置路径探测），第二步在 U8 证实其设置文件可承载第三方端点后才允许 `bind`。
- **理由**：
  1. `agy` 的形态与 claude/codex 不同构：单二进制 + 自有 `install/models/login/mcp` 子命令（F57），把它塞进「三渲染器 switch」会制造第四个特例。
  2. 注册表让「新增 Agent」变成加数据而非改逻辑，也天然支持「能力矩阵按 Agent 声明」（§8.4），满足 G9/G12。
  3. C 的问题是把「状态可见性」也一并推迟——而只读探测几乎零成本，且能立刻回答「这台机器上到底有什么」。
- **代价**：
  1. 注册表需要一个稳定的 `AgentDescriptor` 契约（已在 §8.4 定义），未来变更需兼容。
  2. 渲染器重构（按协议族分派）会触及既有三 Agent 代码路径，必须用现有单测（`provider_test.go`）锁住「字节不变」。
  3. 在 U8 结论出来之前，`agy` 的 `bind` 能力必须显式 `supported:false`，否则就是虚构能力。
- **明确不做**：不在注册表里加入「安装命令」字段——那等于把安装器能力重新引进来（ADR-8）。

---

## 11. 分期实施路线

| 阶段 | 范围 | 关键交付 | 预估 |
| :--- | :--- | :--- | :--- |
| **MVP** | 多模型 + 启停 + 别名 + 两个数据面端点 + 流式 + 客户端 Key | `Model`/`Route`/`ClientKey` 结构、`/v1/models`、`/v1/messages`、`/v1/chat/completions`、SSE、请求日志、UI 三张表 | 3~4 天 |
| **Phase 1** | 生产可用性 | `/v1/responses`、健康探测 job、回退链、限流与并发闸门、密钥加密与迁移、`isJWT` 收紧、`/proxy/status`、资源上限调整 | 2~3 天 |
| **Phase 2** | 分发联动与可选翻译 | 渲染器 `mode: proxy`（别名下发）、`SharedEnvProfiles` 建议值、`internal/translate`（OpenAI↔Anthropic，默认关闭）、UI 连通性测试台 | 3~4 天 |
| **Phase 3** | 增强（按需） | `/v1/embeddings`、Prometheus 指标、按 alias 的 token 统计、语义缓存 | 视需求 |

**MVP 必须同时包含的安全项**（不等 Phase 1）：
1. `proxy.enabled` 默认 `false`；
2. 客户端 Key 必填且只存哈希；
3. SSRF 基础校验（scheme + loopback/link-local 拒绝 + 禁止重定向）；
4. 出站头白名单 + 响应头过滤（不透传 `Set-Cookie`）；
5. 日志零正文、Key 掩码。

### 11.2 多 Agent 治理的独立分期（与上表并行，互不阻塞）

| 阶段 | 范围 | 关键交付 | 预估 |
| :--- | :--- | :--- | :--- |
| **A-MVP** | 只读统一视图 | `AgentDescriptor` 静态注册表（`claude`/`codex`/`agy`/`opencode`）；`StatusProvider` 接口 + `LocalProbeProvider`；`GET /agents` 换成新契约（含 `source`/`capabilities`/`degradedReason`）；60 秒 TTL 缓存；UI 状态徽标 + 来源徽标 | 1~1.5 天 |
| **A-1** | cloudcli 优先 | `CloudCLIProvider`（`/health` + `/status`）；能力协商；熔断计数器；`sources` 与 `degradedReason` 全链路；`POST /agents/{id}/probe` | 1 天 |
| **A-2** | 配置绑定与代理接入 | `ConfigBindingReader`（三 Agent + `agy` 只读）；`GET /agents/{id}` 返回 `binding`；`PUT /agents/{id}/binding`（`allowWrites`+`confirm`+`allowedRoots`+审计）；渲染回读校验 | 1.5~2 天 |
| **A-3** | 管理动作透传 | `ActionProvider` 只由 cloudcli 实现；`POST /agents/{id}/actions/{repair|publish}`；30 秒超时与 `upstream_action_failed` 语义；UI 按钮按 `capabilities` 显隐 | 0.5~1 天 |
| **A-4** | `agy` 深化（条件触发） | 仅当 U7（容器内存在）与 U8（可承载第三方端点）均证实后：`agy` 渲染器 / `bind` 能力 / `allowedRoots` 扩展 | 视结论 |

**A-MVP 的硬性要求**：
1. `/agents` 不得在 `cloudcli` 不可达时返回 5xx 或空数组（G11）；
2. 任一 `spawn` 都有超时，且并发受 `pids 60` 约束（F3、I10）；
3. 响应中不得出现任何配置文件正文或凭据值（F20、AGENTS.md §7）；
4. `install`/`upgrade`/`uninstall` 必须显式 `supported:false`（表 7.13 #10）。

**依赖关系**：A-1 依赖 `cloudcli` 已在 Dev 容器运行；A-2 依赖 A-MVP 的注册表；A-3 依赖 A-1 的能力协商；代理数据面（§11 主表 Phase 1）与 A-2 共享「配置文件回读」逻辑，但**不互相阻塞**。

---

## 12. 验收标准

### 12.1 单元测试（`go test ./...`）

| 编号 | 用例 | 断言 |
| :--- | :--- | :--- |
| U-01 | `NormalizeModel` 校验 | 空 id / 非法字符 / 超长 → 错误 |
| U-02 | 旧配置迁移 | `ProviderProfile{Model}` → 自动生成单模型 + 同名 alias；重复迁移幂等 |
| U-03 | 路由解析 | 判定表 §7.5 的 1~12 行逐条覆盖（表驱动） |
| U-04 | 优先级与回退 | 首候选禁用 → 选次候选；全部禁用 → 对应错误码 |
| U-05 | 模型名改写 | 只改 `model` 字段；`tools` 内同名字符串保持不变；数字精度不丢 |
| U-06 | 客户端 Key | 明文不落盘；哈希比较常量时间；过期 Key 拒绝 |
| U-07 | 作用域 | `lwt-*` 通配匹配；不匹配 403 |
| U-08 | 脱敏 | 任何响应/日志不含上游 Key 与客户端 Key 明文 |
| U-09 | SSRF | `http://169.254.169.254`、`http://127.0.0.1`、`file://` 全部拒绝；私网需开关 |
| U-10 | 状态机 | `enabled/health` 组合转移符合 §7.4.1 |

### 12.2 集成 / 契约测试（`httptest` 假上游）

| 编号 | 场景 | 断言 |
| :--- | :--- | :--- |
| C-01 | 非流式 `/v1/chat/completions` | 上游收到改写后的 `model`；响应体原样；无 `Set-Cookie` |
| C-02 | 流式 SSE | 客户端按事件到达顺序收到 ≥3 个事件；首事件延迟 < 200ms |
| C-03 | 流式中途上游断开 | 客户端收到连接关闭而非挂死；请求日志 `status=502` |
| C-04 | 客户端中途断开 | 假上游 1 秒内观察到 `ctx.Done()` |
| C-05 | 429 回退 | 首候选 429 → 次候选成功；日志 `fallback_path="p1>p2"` |
| C-06 | 响应已开始后上游 500 | **不**回退；客户端收到已写出的部分 + 断开 |
| C-07 | 协议不匹配 | `kind=anthropic` 的 alias 走 `/v1/chat/completions` → 400 `protocol_mismatch` |
| C-08 | `/v1/models` | 只列出 `expose_in_models=true` 且 alias 启用；形状符合 OpenAI 列表 |
| C-09 | 并发闸门 | 超过 `maxConcurrent` → 429 `concurrency_limited` |
| C-10 | 快照原子替换 | 改路由后新请求立即走新目标，进行中的流不受影响 |

### 12.3 安全负例

| 编号 | 请求 | 期望 |
| :--- | :--- | :--- |
| S-01 | 无 `Authorization` 访问 `/v1/messages` | 401 `missing_client_key` |
| S-02 | 伪造 `Authorization: Bearer aaa.bbb.ccc`（形状合法）访问 `/providers` | 401（收紧 `isJWT` 后必须拒绝） |
| S-03 | 已撤销客户端 Key | 401 `invalid_client_key` |
| S-04 | Key 作用域外 alias | 403 `scope_denied`，响应不泄露 alias 是否存在 |
| S-05 | Provider `baseUrl` 指向 `http://169.254.169.254/latest/meta-data/` | 保存时 400 `unsafe_base_url` |
| S-06 | 上游返回 `Set-Cookie` | 客户端收不到该头 |
| S-07 | 请求体 9MiB | 413 `body_too_large`，上游未收到请求 |
| S-08 | 调试日志开启 | 日志中 Key 为 `sk-***`，正文被截断且过脱敏 |
| S-09 | `proxy.enabled=false` 时访问 `/v1/*` | 404（不暴露能力） |
| S-10 | 重复创建同名 alias / 删除被引用模型 | 409 `alias_exists` / `route_referenced` |

### 12.4 在线验收（`accept-live.ps1` 对接建议）

在 `scripts/acceptance-cases.json` 追加（**不修改执行器**）：

```jsonc
{
  "id": "PLG-04",
  "module": "plugins.agentshub.proxy",
  "title": "agents-hub 模型代理鉴权边界与禁用态负例",
  "runner": "http-probe",
  "steps": [
    { "name": "负例：无客户端 Key 访问 /v1/models 必须 401",
      "method": "GET", "path": "/plugins/agents-hub/v1/models", "auth": false, "expectStatus": 401 },
    { "name": "负例：伪造三段令牌访问 /providers 必须 401",
      "method": "GET", "path": "/plugins/agents-hub/providers", "auth": false,
      "headers": { "Authorization": "Bearer fake.invalid.token" }, "expectStatus": 401 },
    { "name": "控制台读取代理状态（平台会话）",
      "method": "GET", "path": "/plugins/agents-hub/proxy/status", "auth": true, "expectStatus": 200 }
  ],
  "cleanup": []
},
{
  "id": "CLI-02",
  "module": "container.agentshub.proxy",
  "title": "容器内直连代理完成一次非流式与一次流式请求",
  "runner": "container-check",
  "steps": [
    { "name": "非流式请求（Key 从容器内状态目录读取，不写入用例）",
      "command": "docker exec {{CONTAINER}} sh -lc 'K=$(sed -n 1p /app/data/plugins/agents-hub/state/qa-client.key); wget -qO- --header=\"Authorization: Bearer $K\" --header=\"Content-Type: application/json\" --post-data=\"{\\\"model\\\":\\\"lwt-qa\\\",\\\"messages\\\":[{\\\"role\\\":\\\"user\\\",\\\"content\\\":\\\"ping\\\"}]}\" http://127.0.0.1:18084/v1/chat/completions'",
      "expectContains": "\"id\"" }
  ],
  "cleanup": []
}
```

> 说明：
> - 负例一律用 `http-probe`（可声明静态头，无需真实 Key）。
> - 正例走 `container-check`：Key 在容器内读取（`qa-client.key` 由验收准备步骤通过控制面创建，属 `qa-smoke-*` 命名并清理），**不进入用例 JSON**。
> - 容器内可能无 `curl`，统一用 `wget`；命令末尾加 `|| true` 以免 `wget` 非零码被误判为脚本失败（平台缺口文档 §4.2）。
> - 流式断言建议单独一条 `container-check`，用 `wget -qO- ... | grep -c 'event:'`，阈值 `>= 3`。

### 12.5 静态与质量门禁

| 门禁 | 命令 | 期望 |
| :--- | :--- | :--- |
| 构建 | `CGO_ENABLED=0 go build ./...`（在 `plugins/agents-hub`） | 通过 |
| 格式与静态检查 | `gofmt -l .` / `go vet ./...` | 无输出 |
| 单测 | `go test ./...` | 全绿 |
| 凭据门禁 | `node .githooks/security-gate.cjs --full` | 通过（插件目录无真实 Key） |
| 契约回归 | `node scripts/verify-ui-and-agent-contracts.mjs` | 通过 |
| 前端门禁 | `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 或仓内既有等价入口 | 通过；控制台无 `pageerror` |

### 12.6 多 Agent 治理的验收

#### 12.6.1 单元测试

| 编号 | 用例 | 断言 |
| :--- | :--- | :--- |
| A-U01 | 注册表完整性 | 四个 Agent 都有 `id/label/vendor/configPath/probeArgv`；`agy` 的 `bind` 为 `false` |
| A-U02 | 能力协商 | `CloudCLIProvider.Supports("agy")==false`、`Supports("claude")==true`；`opencode` 恒为 `false`（F40、I13） |
| A-U03 | 仲裁表驱动 | §7.13 的 12 行逐条覆盖，含 `B/S/P` 全组合 |
| A-U04 | 降级原因闭集 | 只可能产生枚举里的 5 个值；不出现自由文本 |
| A-U05 | 缓存 | TTL 内不重复 spawn；`probe` 强制失效；并发请求只 spawn 一次（singleflight 语义） |
| A-U06 | 熔断 | 连续 3 次桥接失败后 60 秒内不再请求 cloudcli，且 `circuitOpen=true` |
| A-U07 | 状态映射 | cloudcli `broken` → 本地 `broken`；云端 `absent` → `absent`；本地探测失败 → `installed`+`probeFailed`（**不产生 broken**） |
| A-U08 | 绑定回读 | 三 Agent 配置文件各写一份夹具，`baseUrl`/`model` 回读与渲染一致；文件缺失返回 `binding=null` |
| A-U09 | 写闸门 | 无 `confirm` → 400；`allowWrites=false` → 403 `READ_ONLY`；目标越界 → 拒绝 |
| A-U10 | 脱敏 | 响应/日志不含任何 Key、token、配置文件正文 |

#### 12.6.2 集成测试（`httptest` 假 cloudcli）

| 编号 | 场景 | 断言 |
| :--- | :--- | :--- |
| A-C01 | 假 cloudcli 返回 `claude=ok, codex=broken` | agents-hub `source=cloudcli`；`codex.state=broken`；不额外 spawn |
| A-C02 | 假 cloudcli 返回 500 | 降级 `source=local-probe`，`degradedReason=bridge_unreachable`，HTTP 200 |
| A-C03 | 假 cloudcli 超时 5 秒 | agents-hub 在 2 秒内降级返回（不得等待 cloudcli 的 8 秒 spawn） |
| A-C04 | 假 cloudcli `installed=false` | 全部条目 `source=local-probe`，`degradedReason=cloudcli_not_installed` |
| A-C05 | `repair` 转发成功 | 假 cloudcli 收到 `POST /agents/repair`；agents-hub 返回 `repaired[]`；缓存失效 |
| A-C06 | `repair` 时桥接不可达 | `409 upstream_unavailable`；**未发生任何本地安装副作用**（文件系统快照不变） |
| A-C07 | `agy` 的 `repair` | `409 unsupported_action`，且响应含 `reason` |
| A-C08 | `PUT /agents/claude/binding` | 配置文件被原子写、旧文件进 `backups/`、审计出现 `agent-binding` |
| A-C09 | 桥接路径越界 | `cloudcliBridge=http://example.com` → 保存时拒绝（非 loopback 且未开私网开关） |
| A-C10 | 令牌缺失 | 未配置 `LWT_INTERNAL_SECRET` 且无桥接令牌 → 不发起请求，直接 `degradedReason=bridge_unconfigured`（避免无谓 401 风暴） |

#### 12.6.3 降级负例（重点）

| 编号 | 条件 | 期望 |
| :--- | :--- | :--- |
| A-S01 | `cloudcli` 插件被禁用 | `/agents` 仍 200；`sources.cloudcli=false`；每条带 `degradedReason` |
| A-S02 | `cloudcli` 运行但 CloudCLI 未安装 | `degradedReason=cloudcli_not_installed`，不误报 `broken` |
| A-S03 | `cloudcli` 桥接只接受内部密钥而 agents-hub 未持有 | `degradedReason=bridge_unconfigured`（不是 `bridge_unauthorized` 的模糊 401） |
| A-S04 | Agent 二进制存在但 `--version` 非零退出 | `state=installed` + `probeFailed=true` + `probeError` 截断脱敏 |
| A-S05 | 容器内无 `agy` | `state=absent`，UI 中性色，无 console error |
| A-S06 | 同时配置了 `cloudcliVolume` 与 `cloudcliBridge`，但两者指向不同实例 | 以 `cloudcliBridge` 为准并回 `binding.configPath` 的实际来源；日志记录一次 `config_mismatch` |
| A-S07 | 高频轮询 `/agents` | 60 秒内最多 1 次云侧调用 + 1 次本地探测；`pids` 不增长 |

#### 12.6.4 `accept-live.ps1` 用例建议（零执行器改动）

```jsonc
{
  "id": "PLG-05",
  "module": "plugins.agentshub.agents",
  "title": "agents-hub 多 Agent 只读视图与降级标注",
  "runner": "http-probe",
  "steps": [
    { "name": "读取 Agent 列表（平台会话）",
      "method": "GET", "path": "/plugins/agents-hub/agents", "auth": true,
      "expectStatus": 200, "expectContainsAll": ["\"items\"", "\"source\"", "\"capabilities\""] },
    { "name": "负例：未知 Agent 必须 404",
      "method": "GET", "path": "/plugins/agents-hub/agents/not-an-agent", "auth": true,
      "expectStatus": 404, "expectContains": "unknown_agent" },
    { "name": "负例：install 不是合法动作（不得暗示将实现）",
      "method": "POST", "path": "/plugins/agents-hub/agents/claude/actions/install", "auth": true,
      "body": { "confirm": true }, "expectStatus": 404, "expectContains": "unknown_action" },
    { "name": "负例：repair 无 confirm 必须 400",
      "method": "POST", "path": "/plugins/agents-hub/agents/claude/actions/repair", "auth": true,
      "body": {}, "expectStatus": 400, "expectContains": "CONFIRM_REQUIRED" }
  ],
  "cleanup": []
},
{
  "id": "CLI-03",
  "module": "container.agentshub.agents",
  "title": "容器内核对 agents-hub 与 cloudcli 的 Agent 口径一致",
  "runner": "container-check",
  "steps": [
    { "name": "cloudcli 桥接的 claude 状态",
      "command": "docker exec {{CONTAINER}} sh -lc 'wget -qO- --header=\"X-LWT-Internal-Secret: $LWT_INTERNAL_SECRET\" http://127.0.0.1:18085/status 2>/dev/null | grep -o \"\\\"id\\\":\\\"claude\\\"[^}]*\" || true'",
      "expectContains": "claude" },
    { "name": "agents-hub 的同一 Agent（经回环端口）",
      "command": "docker exec {{CONTAINER}} sh -lc 'wget -qO- --header=\"X-Agents-Hub-Token: $(sed -n 1p /app/data/plugins_data/volumes/agents-hub/state/control.token)\" http://127.0.0.1:18084/agents 2>/dev/null | grep -o \"\\\"id\\\":\\\"claude\\\"[^}]*\" || true'",
      "expectContains": "claude" }
  ],
  "cleanup": []
}
```

> 说明：
> - 负例全部走 `http-probe`，不依赖任何真实 Agent 是否存在——因此该用例在「什么都没装」的容器里也应当通过（这正是降级契约要证明的事）。
> - `container-check` 只做「同一 Agent 在两侧都能取到」的口径核对，**不断言版本相同**（cloudcli 有 60 秒缓存，agents-hub 也有缓存，瞬时不一致是合法的）。
> - 令牌一律从容器内文件/环境读取，**不写进用例 JSON**（与 §12.4 一致）。

---

## 13. 回退与兼容策略

| 失败点 | 回退动作 | 影响 |
| :--- | :--- | :--- |
| 代理整体异常 | `proxy.enabled=false`（控制台一个开关） | 消费者继续走已写入的直连配置；控制面不受影响 |
| 单 alias 上游故障 | 把该 alias 改为直连目标，或禁用 alias | 仅该别名的消费者受影响 |
| 某 Provider Key 失效 | 禁用该 Provider，路由自动落到下一候选 | 无停机 |
| 配置写坏 | `settings.json` 由 `store` 原子写；保留上一版备份（扩展 `backupFile`） | 可回滚到上一份快照 |
| 密钥迁移失败 | 保留 `provider-secrets.json.legacy`，进程以只读模式启动并报警 | 不丢密钥；需人工确认 |
| 资源不足 | 关闭数据面或降低 `maxConcurrent` | 控制面仍可用 |
| 需要彻底移除 | 删除新增路由与结构体；旧字段保持不动（`Provider.Model` 不删） | 与现状完全兼容 |

**兼容红线**：
1. 现有 `GET/PUT/DELETE /providers`、`preview`、`activate` 的请求/响应**向后兼容**（只增字段）。
2. `~/.claude/settings.json`、`~/.codex/config.toml`、`opencode.json` 的渲染结果在 `mode=direct` 下**字节不变**。
3. 不改变 `AllowWrites` + `confirm` 双闸门语义。
4. 不改平台 C# 代码；Ingress 若需暴露 `/v1`，只加一条 manifest 路由（属插件侧改动）。
5. `GET /agents` 从「数组」变为「对象 + `items`」属于破坏性变更：必须保留一个兼容窗口——`GET /agents?legacy=1` 返回旧形状，或新契约上线时同步改 UI（推荐后者，且 UI 与后端同一次发布，本项目无外部消费者）。

### 13.1 多 Agent 治理的回退

| 失败点 | 回退动作 | 影响 |
| :--- | :--- | :--- |
| `cloudcli` 桥接不稳定 | 把 `cloudcliBridge.enabled=false`，全量走 `local-probe` | 失去 `broken` 判定与 `repair` 能力，但状态仍可见（G11） |
| 桥接令牌/内部密钥不可用 | 不配置桥接凭据，仅保留卷路径 + PATH 探测 | 同上；不会出现 401 循环 |
| 新契约导致 UI 报错 | 回退到旧 `GET /agents` 形状（保留一个版本的 `legacy=1` 分支） | 仅影响内置 Agent 页 |
| `agy` 探测拖慢接口 | 从注册表移除 `agy` 或把其 `probe` 标为 `on-demand` | 状态变为 `unknown`，不影响其他 Agent |
| 绑定写入出错 | `store` 已有 `backups/`（`materialize.go:190-203`）；按备份还原并审计 | 可逐文件回滚 |
| 需要彻底移除 | 删除 `/agents/*` 新路由与 `internal/agent` 包；恢复旧 `detectAgents` | 与现状完全兼容 |

---

## 14. 风险登记

| 编号 | 风险 | 等级 | 缓解 |
| :--- | :--- | :---: | :--- |
| R1 | 数据面成为单点，故障时所有 Agent 同时不可用 | 高 | 默认关闭；逐 alias 可回退直连；连续性探测 + 回退链 |
| R2 | 上游 Key 集中后泄露影响面放大 | 高 | AES-GCM 落盘；接口零回显；收紧 `isJWT`；数据面默认仅回环 |
| R3 | SSE 被平台 100 秒空闲超时切断 | 中 | 15 秒心跳注释帧；直连回环可绕开 Ingress |
| R4 | `WriteTimeout: 120s` 截断长回答 | 中 | `ResponseController.SetWriteDeadline(time.Time{})` 逐请求取消 |
| R5 | 协议不匹配导致 Codex 指向 Anthropic 端点后静默失败 | 中 | 保存时校验 `kind` 与目标端点族；`protocol_mismatch` 显式 400 |
| R6 | 内存/pid 上限不足导致 OOM 或 fork 失败 | 中 | 上调至 `512Mi`/`pids 120`；全局并发上限 |
| R7 | 模型名改写破坏请求（如 tool schema 内同名） | 中 | 只改顶层 `model` 键；表驱动测试覆盖 |
| R8 | 消费者仍读旧直连配置，切换后行为不一致 | 中 | `/status` 暴露 `consumers[]` 绑定关系；Phase 2 渲染器统一下发 |
| R9 | 请求日志泄露提示词 | 中 | 默认只存元数据；debug 模式脱敏 + 上限 + 轮转 |
| R10 | 无数据库导致日志重启丢失 | 低 | 明确范围；需要时再落盘 |
| R11 | 双头管理：agents-hub 与 cloudcli 各自安装/判定，导致版本树、shim、PATH 块互相覆盖 | 高 | ADR-8：agents-hub 不实现安装器；`ActionProvider` 只由 cloudcli 实现；`install/upgrade/uninstall` 显式不支持 |
| R12 | 状态脑裂：两面板对同一 Agent 给出不同结论 | 高 | 统一 `AgentDescriptor`/`AgentRuntimeStatus`；cloudcli 优先；`source` 必填；`broken` 只来自 cloudcli（§7.10 约束 2） |
| R13 | 桥接不可达被误显示为「Agent 没装」 | 中 | `degradedReason` 区分「未配置/不可达/未安装/不纳管」；UI 用不同文案 |
| R14 | agents-hub 同步扇出 `--version` 拖垮 `pids 60` / 事件循环 | 中 | 60 秒 TTL + singleflight + 每 Agent 5 秒节流；必要时加 `pids` 上限 |
| R15 | 跨插件读取 cloudcli 令牌扩大凭据面 | 中 | 默认只用 `LWT_INTERNAL_SECRET`；令牌仅管理员显式填写并加密落盘，接口只回 `hasToken` |
| R16 | `agy` 的能力被文档「承诺」而实现未跟上（虚构事实） | 中 | ADR-9 两步走；U7/U8 未证实前 `bind` 为 `supported:false` |
| R17 | 本地探测与 cloudcli 的阈值/判定不一致引发误报 `broken` | 中 | 本地探测只产出 `probeFailed`，不产出 `broken`（A-U07） |
| R18 | 新契约破坏既有 UI | 低 | 后端与 UI 同批发布；保留一个版本的 `legacy=1` |

---

## 15. 待办与验证清单（实施前）

1. 确认 U1（上游是否双协议）——决定 MVP 是否能覆盖 Codex/OpenCode。
2. 确认 U2（SSE 是否含 usage）——决定是否需要自行估算 token。
3. 先修 `isJWT`（F11），再上数据面；否则同进程持 Key 后风险升级。
4. 调整 `plugin.json` 资源上限（F3）与可选新增 `/v1` Ingress 路由。
5. 与 `cloudcli` / `dsh` 确认「读代理地址」的落点（settings.json 环境块 / manifest `extraEnv` / `EnvRefs`），避免第四种发现方式。
6. 在 Dev 容器（5271）用占位 Key 跑通 S-01~S-10 与 C-01~C-10，再考虑生产。

### 15.1 多 Agent 治理的开工前置

1. **U7**：确认 Dev/Official 容器内 `agy` / `opencode` 是否存在且可执行；若都不存在，A-MVP 仍可交付（展示 `absent`），但 A-4 必须暂缓。
2. **U10**：确定 agents-hub 调 cloudcli 的凭据来源（`LWT_INTERNAL_SECRET` 优先）。在此之前，A-1 只能以「未配置」形态交付降级分支。
3. **U9**：确定 cloudcli 桥接端口的可靠发现方式（平台避让后 `config.json` 是否被改写）。若不可靠，`cloudcliBridge` 必须是显式配置项。
4. **U12**：确认「同一 Agent 两份配置」时哪个生效；`binding` 的「回读」必须读实际生效路径，否则会展示一个 Agent 根本不读的文件。
5. **U8**：`agy` 是否可承载第三方端点。未证实前，`agy` 的 `bind`/渲染一律 `supported:false`（ADR-9）。
6. 先做 **A-MVP 的契约冻结**（`AgentDescriptor` / `AgentRuntimeStatus` / `AgentConfigBinding` / `AgentActionCapability`），再动 UI——否则会重复改前端。
7. 确认 `~/.gemini/...` 这类新路径是否需要加入 `policy.allowedRoots`；**加白名单是安全决策**，需在 ADR 中单独记录，不能顺手放开。
8. 在 Dev 容器同时运行两插件，跑通 A-S01~A-S07（尤其 A-S07 的 pids 不增长），再动生产。
