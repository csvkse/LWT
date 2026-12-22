# ACP-HTTP 临时一次性环境变量 / 凭据注入：可行性、并发安全与架构方案

> 状态：调研与设计（仅文档，不改业务代码）
> 范围：`plugins/acp-http`（服务端）、`agent-orchestration` 的 `acp-http` 适配器（客户端契约）、LWT Ingress 鉴权链路、`plugins/agents-hub` / `plugins/ai-gateway` 可复用设施。
> 安全约定：本文所有密钥、Token、地址均为占位符（`sk-proj-test-secret-key-1234567890`、`<PLUGIN_BEARER_TOKEN>`、`tunnel_0123456789abcdef0123456789abcdef`、`example.com`）。

---

## 0. 结论摘要

| 议题 | 结论 |
| :--- | :--- |
| API Key / Auth Token / Base URL 单次注入 | **可行且推荐**。只需按请求构造独立 `cmd.Env` 切片（不触碰进程级 `os.Setenv`），配合白名单与环境变量脱敏即可落地 P0。 |
| OAuth 登录态（`.credentials.json` / refresh token）临时注入 | **有条件可行 / 默认不建议**。refresh token 会轮换、并发刷新会互相失效，复制整份凭据到临时 `CLAUDE_CONFIG_DIR`/`CODEX_HOME` 会产生“用完即弃的登录态漂移”；应优先改为 API Key / 网关 Token / 短时效 STS Token。 |
| 纯 `cmd.Env` vs 临时 ConfigDir | P0：纯 `cmd.Env` 注入（API Key/BaseURL/Model），复用现有 `cmd.Dir`；P1：为需要隔离读写或“零残留”的场景增加临时 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`，`defer os.RemoveAll`，且不得覆盖常驻多账号配置。 |
| Ingress `bearer_token` 401 根因 | `BearerTokenAuthStrategy` 只接受 `security.SecretValue`（清单未提供，恒空）或平台生成的 `plugin.InternalSecret`；平台 API Key 与插件 `secrets.json` 的 `bearerToken` 均不在比较集合内，故 401。 |
| stdio-acp 交叉影响 | 当前每次请求独立拉起子进程并退出（非长驻复用），但仍禁止对其做“按请求凭据注入后复用会话”；若未来引入长驻会话，必须 fail-closed 拒绝携带 `env` 的请求。 |
| 传输安全 | 凭据仅允许经 HTTPS（Ingress）或 `127.0.0.1` 回环 / `ssh -N -L` 隧道传输；HTTP 明文或 `allowInsecureHttp` 下必须拒绝携带 `env`。 |
| 业界方向 | 长期首选“远端无真实 Key”的网关代签（AI Gateway / LiteLLM / Cloudflare AI Gateway）+ 短时效 Token；单次 Env 注入是过渡期最小改动方案。 |

---

## 1. 现状核查（源码证据）

### 1.1 `plugins/acp-http` 服务端

- **启动与子进程**：
  - `cmd/acp-http/main.go:24-27` 读取 `PORT` / `LWT_STATE_DIR`；`server.New` 读取 `LWT_INTERNAL_SECRET`（`internal/server/server.go:47`）。
  - **CLI 直驱** `internal/backend/cli_direct.go:116-128`：`exec.CommandContext(ctx, bin, args...)`，设置 `cmd.Dir = req.Cwd`、`cmd.Stdin`、stdout/stderr 管道；**未设置 `cmd.Env`**，子进程完整继承插件进程环境（`os.Environ()` 语义），因此当前无法按请求注入或剔除环境变量。
  - **stdio-ACP** `internal/backend/stdio_acp.go:36-55`：同样未设置 `cmd.Env`；每次 `Execute` 启动一个 JSON-RPC 子进程，结束 `defer stdin.Close(); cmd.Wait()`，**无跨请求子进程复用**。`initialize` / `session/new` / `session/prompt` 见 `stdio_acp.go:93-142`。
  - Agent 配置模型 `internal/model/types.go:6-49`：`AgentConfig` 仅含 `id/backend/kind/binary/model/args/readOnlyArgs/writeArgs/allowUnenforcedReadOnly/enabled`，无任何 per-request env 或凭据字段；`Config` 仅含非密钥配置。
- **请求处理与鉴权**：
  - 路由注册 `internal/server/server.go:116-135`：`POST /acp`、`POST /`（兼容剥前缀 Ingress）、`/api/v1/*` 控制面（`guardControl` 校验 `X-LWT-Internal-Secret`，`server.go:70-86`）。
  - RPC 鉴权 `rpcAuthorized` `server.go:88-104`：
    1. 若携带匹配 `LWT_INTERNAL_SECRET` 的 `X-LWT-Internal-Secret`，视为来自已通过 Ingress 鉴权的可信转发（`server.go:89-92`）；
    2. 否则校验 `Authorization: Bearer <token>` 与 `store.GetSecrets().BearerToken` 常量时间比较（`server.go:93-103`）。
  - 插件 Bearer Token 在启动时自动生成并持久化到 `secrets.json`（0600），前缀 `lwt_acp_`（`internal/store/store.go:81-107`）；支持轮换（`store.go:109-116`）。
  - `session/prompt` 参数仅解码 `cwd/agent/mode/sessionId/prompt`（`server.go:330-344`），**当前不存在 `env`/`credentials` 字段**，任何客户端额外字段都会被忽略。
  - `handleExport` 导出直连/Ingress Profile（`server.go:230-268`）；注意 Ingress Profile 的 `authEnv` 写作 `LWT_ACP_INTERNAL_SECRET`（`server.go:253`），但服务端实际读取的是 HTTP 头 `X-LWT-Internal-Secret` 与进程环境 `LWT_INTERNAL_SECRET`（`server.go:47,74`），两者命名不一致，易误导客户端。
- **脱敏与审计**：
  - `internal/mask/mask.go:8-26`：内置正则匹配 `Bearer <token>`、`sk-*`、`gh[pousr]_*`；`Redact(raw, secrets...)` 仅对长度 ≥ 6 的字面量做替换（`mask.go:18-20`）。`Preview` 输出首尾各 4 字符（`mask.go:29-37`）。
  - `server.go:446,485`：错误路径用 `mask.Redact(execErr.Error(), bearerSecret, s.internalSecret)` 脱敏后写入审计/响应。
  - **缺口**：SSE 流式输出 `sseSink.OnChunk`（`server.go:520-548`）与非流式聚合文本未经过脱敏；若 CLI 在 stdout 回显任何环境变量/密钥，会原样进入响应。审计仅记录 action/agent/mode/duration/success/detail（`internal/model/types.go:69-78`），当前不记录 env 键名或注入来源。
- **Ingress 清单**：`plugin.json:28-95`，`/acp` 路由 `security.auth="bearer_token"`（`plugin.json:52-54`），SSE 不缓冲（`plugin.json:55-58`）；监听 `127.0.0.1:{port}`（`plugin.json:14-20`），默认端口 `18104`（`plugin.json:21-27`）。

### 1.2 平台侧 LWT Ingress 鉴权路径

- 路由匹配后执行 `EvaluateSecurity`（`PluginIngressMiddleware.cs:104`，实现见 `PluginIngressMiddleware.Security.cs:11-38`），委托 `IngressAuthStrategyRegistry`（`IngressAuthStrategies.cs:301-333`）。
- `BearerTokenAuthStrategy`（`IngressAuthStrategies.cs:190-208`）：
  - 仅由 `BearerAuthorizationTokenExtractor` 提取 `Authorization: Bearer <token>`（`IngressAuthStrategies.cs:63-85`）；
  - 比对 `IngressSecretMatcher.IsMatch`（`IngressAuthStrategies.cs:31-49`），**仅接受**：
    1. `security.SecretValue`（`IngressAuthStrategies.cs:38`；清单元数据模型中存在 `IngressSecurityConfig.SecretValue`，`PluginIngressModels.cs:158-170`，但全仓除测试外无任何赋值路径，实际恒为 `null`）；
    2. `plugin.InternalSecret`（平台为插件实例生成的内部密钥，`IngressAuthStrategies.cs:43`）。
- 鉴权通过后，Ingress 仅对非 `auth:none` 路由注入 `X-LWT-Internal-Secret = plugin.InternalSecret`（`PluginOutboundHeaderPolicy.cs:20-33,85-92`；调用点 `PluginIngressMiddleware.cs:178-191,284-289`）；外部入站的 `X-LWT-*` 头一律剥离（`PluginOutboundHeaderPolicy.cs:58-80`）。
- **401 根因判定**：
  - 平台管理员登录态/API Key 不参与 `bearer_token` 策略比较（该策略只认 `secretValue`/`internalSecret`），因此用平台 API Key 访问 `/plugins/acp-http/acp` 必得 401；
  - 插件 `secrets.json` 中的 `lwt_acp_*` 是 acp-http 自身生成的 Bearer Token，Ingress 也不知道它，所以直连可用、经 Ingress 仍 401；
  - 两条链路语义**互斥且命名错位**：直连/SSH 隧道用插件 `bearerToken`，Ingress 用平台 `plugin.InternalSecret`（且导出文案误写 `LWT_ACP_INTERNAL_SECRET`）。

### 1.3 客户端 `agent-orchestration` 边界与既有命名

- 本仓库内不存在 `agent-orchestration` 适配器源码；外部技能目录 `/data/lwt/.agents/skills/agent-orchestration` 在本次会话的允许工作目录之外（`ls/grep` 被环境拒绝），**本次未读取外部实现**，以下基于仓库内契约与文档：
  - `plugins/acp-http/README.md:3-16` 声明 JSON-RPC 2.0 Streamable HTTP/SSE `POST /acp`，双鉴权通道，导出 Profile 字段 `authEnv`（`server.go:236-258`）。
  - 现有服务端请求参数只有一个 `params` 对象，含 `cwd/agent/mode/sessionId/prompt`；客户端若按 `acp-http` 适配器发送额外扩展字段，需要服务端显式解码才能生效。
  - 命名约定：仓库内无 `acpxEnv` / `acpxConfig` 的生产引用；`agents-hub` 与相关文档使用 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`、`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_MODEL`/`CLAUDE_CODE_CONTEXT_WINDOW` 等 Agent 原生环境变量名（见 `plugins/agents-hub/README.md:93-117`、`internal/hub/account_status.go:608-620`、`internal/hub/accounts.go:1309-1321`）。设计上建议新增的扩展字段沿用 `acpxEnv`/`acpxConfig` 语义（或 `params.ephemeralEnv` / `params.ephemeralConfig` 并保留别名），但以客户端实际契约为准，需在实现前对齐。
- **推理/假设**：客户端可能把 env 放在请求根或 `params` 下；P0 只有服务端契约一部分可独立交付，客户端需同步适配，故此文档将字段形状与兼容策略列为显式决策点。

### 1.4 可复用设施

- **`plugins/agents-hub`**：
  - 已有“隔离临时代理目录 + 原生环境变量”模式：`accountLoginEnv`（`internal/hub/accounts.go:1309-1321`）为 claude 返回 `CLAUDE_CONFIG_DIR=<stagingDir>`，codex 返回 `CODEX_HOME=<stagingDir>`，agy 返回独立 `HOME` + `XDG_CONFIG_HOME`；
  - `buildIsolatedCLIEnv`（`internal/hub/account_status.go:567-606`）构造最小化环境（PATH/HOME/TERM/LANG + 代理与 CA 变量），避免继承敏感进程环境；可复用其白名单思路与 PATH 拼接逻辑；
  - 临时目录创建/清理已有先例：`prepareIsolatedStagingDir` + `os.RemoveAll`（`accounts.go:1620-1646,1585-1592`）、`os.MkdirTemp` + `defer os.RemoveAll`（`accounts.go:696-700`）；
  - Provider 写入原生配置（`README.md:93-119`），但它是**持久化账号切换**语义，不适合直接承担并发请求级注入。
- **`plugins/ai-gateway`**：
  - 已实现渠道密钥 AES-GCM 加密存储（`internal/store/vault.go:17-123`）与 OpenAI/Anthropic/Gemini 协议互转、SSE 转发、熔断与审计（`plugin.json:7`）；可作为“远端零真实 Key、使用网关临时/虚拟 Key”的长期方案后端（P2）。当前 acp-http 未集成 ai-gateway。
- **`plugins/remote-build` 与 `plugins/container-ssh`**：
  - `remote-build` 已有 `SharedEnvProfiles`/`SecretEnvKeys` 从插件进程环境按名注入构建脚本、并对敏感环境变量注册 scrubber（`internal/runner/runner.go:57-61,1037-1056,1507-1508`；`internal/runner/audit.go:116`），其“按名白名单 + 日志清洗”可复用为审计/脱敏参考；但其是构建任务注入，不直接承载单次 HTTP 请求。
  - `container-ssh` 明确支持 `AllowTcpForwarding yes` 建立 `ssh -N -L` 隧道连接 acp-http（`plugins/container-ssh/README.md:9-10`），是安全的直连传输通道。

---

## 2. 可行性与边界区分

### 2.1 短生命周期凭据（API Key / Auth Token / Base URL）

| 类型 | 示例环境变量 | 单次注入可行性 | 说明 |
| :--- | :--- | :--- | :--- |
| Anthropic API Key | `ANTHROPIC_API_KEY` | 可行 | Claude Code 读取进程环境；与 OAuth 登录态可并存，优先级需实测（通常显式 API Key 优先于缓存凭据） |
| Anthropic 网关 Token / Base URL | `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` | 可行 | 与 `agents-hub` 写入 `~/.claude/settings.json` 的键一致（`providers.go` 相关测试与 README:97），可指向 ai-gateway 或第三方网关 |
| OpenAI / Codex | `OPENAI_API_KEY`（可选 `OPENAI_BASE_URL`） | 可行 | Codex 同时支持 `CODEX_HOME` 下 `auth.json`/`config.toml`；纯 env 路径需实测当前版本识别规则 |
| Gemini / agy | `GEMINI_API_KEY`（可选 `GOOGLE_GEMINI_BASE_URL`） | 可行 | `agents-hub` 通过 `env.sh` 导出同名变量（`providers.go:1082-1100`） |
| 模型/上下文 | `ANTHROPIC_MODEL`、`CLAUDE_CODE_CONTEXT_WINDOW` 等 | 可行 | 纯配置值，非密钥，但仍需白名单限制 |

**结论**：对“claude 报错 Not logged in · Please run /login”的当前问题，在 77 节点 acp-http 请求中注入 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL`（必要时 `ANTHROPIC_MODEL`）即可绕过登录态，P0 可闭环。

### 2.2 OAuth 登录态（`.credentials.json` / refresh token）

- 与 API Key 的本质差异：
  1. **可变状态**：OAuth access token 过期会触发 refresh，refresh token 往往一次性轮换并回写磁盘；若在临时目录注入，刷新后的新 token 随临时目录销毁，导致原账号凭据失效或需要重复登录；
  2. **并发竞争**：同一 refresh token 并发刷新会触发互斥/吊销（provider 侧旋转检测），多请求同时使用同一账号可能随机失败；
  3. **文件形态**：Claude 使用 `~/.claude/.credentials.json`（或 `CLAUDE_CONFIG_DIR` 下），Codex 使用 `CODEX_HOME/auth.json`，还涉及 `~/.claude.json` 的 onboarding/账号元数据，纯环境变量无法表达；
  4. **审计与残留**：凭据文件落盘会扩大泄密面（临时目录、崩溃残留、`/proc/<pid>/environ` 外还有文件句柄）。
- **结论**：**默认拒绝**在请求体携带 OAuth 凭据/refresh token。若业务确需多账号，推荐由 `agents-hub` 维护持久化账号并在服务端切换，或改用短时效 API Key/STS Token；仅在 P1 可选支持“只读复制 + 独立临时 ConfigDir + 禁止回写 + defer 清理 + 并发互斥”的受限模式，并明确标记为实验能力。

### 2.3 纯 `cmd.Env` vs 临时 `HOME`/配置文件

| 方案 | 优点 | 缺点 | 建议 |
| :--- | :--- | :--- | :--- |
| 纯 `cmd.Env` | 改动最小；天然按进程隔离；无文件残留 | CLI 仍读写共享 `~/.claude`、`~/.codex`（会话/onboarding/统计缓存），并发时可能出现本地状态竞争；若 CLI 把 token 写入日志缓存则可能落到共享目录 | **P0 采用**，配合独立 `cmd.Env` + 只读/最小共享状态；不注入 HOME 覆盖 |
| 临时 `CLAUDE_CONFIG_DIR`/`CODEX_HOME` | 完全隔离配置与会话；可零残留；避免污染 `/root/.claude` | 空目录可能触发首次 onboarding 阻塞；OAuth 凭据需复制且刷新不回写；需 `0700` + `defer os.RemoveAll`；需要并发唯一目录 | **P1 可选**（可通过请求开关或服务端配置启用）；必须预置最小非密钥配置（如跳过 onboarding 的 `settings.json`）并只读挂载/复制必要文件 |
| 覆盖 `HOME` | 隔离更彻底 | 会破坏 PATH/工具配置/mise shim 等；影响面大 | 不推荐（除非完全复刻 agents-hub 的 `buildIsolatedCLIEnv` 白名单） |

---

## 3. 安全、并发与交叉影响（重点）

### 3.1 传输层安全

- **强制条件**（服务端校验，缺一即拒绝请求中的 `env`）：
  1. 请求经 Ingress（携带合法 `X-LWT-Internal-Secret`）时，默认视为已终结 TLS；如平台配置了非 TLS 对外暴露，需由 Ingress 转发 `X-Forwarded-Proto: https` 并在 acp-http 校验；无法确认 TLS 时拒绝。
  2. 直连时必须满足：`RemoteAddr` 为回环地址（`127.0.0.1`/`::1`）**或**请求来自 `ssh -N -L` 隧道（回环），且服务端监听保持 `127.0.0.1`（`plugin.json:14-20`）。
  3. 任何配置为 `allowInsecureHttp=true`（未来新增选项）或显式 HTTP 明文公网入口的场景，**拒绝携带 `env`**，返回 JSON-RPC 错误码（建议 `-32010 insufficient_transport_security`）。
- 不通过 URL query 传递凭据；请求体不落盘、不回显；服务端日志（若有）不得打印原始 body。

### 3.2 并发隔离

- **禁止** `os.Setenv` / 修改全局环境 / 写入共享 `~/.claude` 配置文件；每个请求必须：
  1. 基于 `os.Environ()` 复制一份独立切片，应用请求级覆盖（仅白名单键），显式删除被禁止继承的敏感键（如 `LWT_INTERNAL_SECRET`、`LWT_ACP_TOKEN` 等平台内部变量不应传给 Agent 子进程）；
  2. 将切片赋给本次 `exec.CommandContext` 的 `cmd.Env`（`cli_direct.go:116`、`stdio_acp.go:36` 各请求独立命令对象，天然并发安全）；
  3. 对请求内 `prompt` / `cwd` / `sessionId` 与 `env` 的组合不做跨请求缓存。
- 临时目录（P1）必须 `os.MkdirTemp(base, "acp-cred-*")`（`0700`），每请求唯一，`defer os.RemoveAll`，并在 `cmd.Wait()` 之后清理；不得在服务端全局 stateDir 下保留长期凭据。
- 审计事件只记录 `envKeys`（键名列表）、凭据来源类型（`request-ephemeral`）与结果，不记录值；`activeCancels` 并发取消逻辑（`server.go:400-411`）与 env 无共享可变状态，保持现状。

### 3.3 日志与脱敏

- 将本次请求注入的所有值注册为**动态 secret 列表**，在以下出口统一 `mask.Redact(text, secrets..., bearerSecret, internalSecret)`：
  - 错误消息（现有 `server.go:446,485`）；
  - **SSE 流式 chunk（新增，修当前缺口 `server.go:520-548`）与非流式 `finalText`（`server.go:491-494`）**；
  - `stderrBuf` 捕获文本（`cli_direct.go:180-184`、`stdio_acp.go:165-169`）；
  - 审计 `Detail`（`server.go:447,453,486,490`）。
- `mask.Redact` 当前仅替换长度 ≥ 6 的字面量（`mask.go:18-20`）；对短 token 应直接拒绝或补充规则。正则模式（`mask.go:8-12`）需覆盖常见前缀（`sk-ant-`、`lwt_acp_` 等）并保持幂等。
- **残留风险提示**：
  - `cmd.Env` 会出现在 Linux `/proc/<pid>/environ`（同 UID 或具备 `ptrace` 权限的进程可读）。应说明：容器内同 UID 进程仍可能读取，需通过容器隔离/最小权限降低；短期缓解是不落盘、尽快退出、不将 env 值写入命令行参数（避免 `ps` 泄漏）；
  - 子进程可能将 env 写入自身日志或缓存；P1 临时 ConfigDir + 清理可降低。
  - 请求级 env 值在 Go 内存中应避免长时间驻留，请求结束后释放引用；审计不含值。

### 3.4 `stdio-acp` 后端交叉影响

- 现状：`stdio_acp.go:36-55` 每请求启动独立子进程并等待退出，**不存在长驻进程复用**，因此按请求构造 `cmd.Env` 不会造成多租户串扰。
- 但存在两类风险：
  1. **未来复用假设**：若引入长驻 stdio-ACP 会话池，ACL/凭据会绑定到进程生命周期，单次 `env` 无法逐请求变化；必须 **fail-closed**：请求携带 `env` 且后端为 `stdio-acp`（或任何复用会话的后端）时直接拒绝，除非后端显式声明 `SupportsEphemeralEnv`；
  2. **持久化状态串扰**：stdio agent（如 opencode/acpx）仍会读写共享 HOME/配置目录，若其持久化认证状态，也会与 cli-direct 共享；P0 仅注入 env 且默认白名单，不自动复制凭据文件。
- `mode: "plan"` 的只读 fail-closed 逻辑（`server.go:386-395`）保持不变；注入 `env` 不应降低只读约束。

### 3.5 与现有插件的交叉影响

- **`agents-hub`**：其账号切换写入持久化配置（`~/.claude/settings.json`、`~/.codex/config.toml` 等），与请求级 env 的优先级需明确：进程环境变量通常优先于配置文件，因此单次注入不会破坏已保存账号，但也可能“覆盖”当前激活 Provider 的行为；建议在响应/日志中提示 `envOverride`，且禁止请求级 env 修改 `CLAUDE_CONFIG_DIR` 指向 agents-hub 的受管目录（防止并发账号污染）。
- **`ai-gateway`**：长期可让 acp-http 请求仅携带短时效网关 Key，`ANTHROPIC_BASE_URL` 指向 ai-gateway；真实上游 Key 只存在于 ai-gateway 的加密 Vault（`plugins/ai-gateway/internal/store/vault.go`），远端容器无真实 Key，天然满足零残留。
- **`remote-build`**：两者都涉及环境变量注入，但 remote-build 是构建任务级；其 `scrubber`/审计脱敏模式可复用，不共享请求上下文。无直接代码耦合，无需修改。
- **`container-ssh`**：作为 `ssh -N -L` 隧道提供方，保持 `AllowTcpForwarding yes` 即可；不新增凭据传输职责，隧道内仍走 `127.0.0.1:18104` + 插件 Bearer Token。

---

## 4. 现有基础设施与第三方方案对比

### 4.1 优先复用（仓库/标准库）

| 资产 | 复用方式 |
| :--- | :--- |
| Go 标准库 `os/exec`、`os.MkdirTemp`、`context` | 按请求构造 `cmd.Env` 切片；P1 临时目录 `0700` + `defer os.RemoveAll`；沿用 `CommandContext` 超时取消（`server.go:397-399`） |
| `internal/mask`（`plugins/acp-http/internal/mask/mask.go`） | 扩展动态 secret 列表注入与 SSE/文本出口脱敏；新增 `lwt_acp_` 等模式 |
| `internal/store`（`store.go:34-54,97-116`） | 复用 0600 文件权限、原子写入模式；请求级 temp dir 不需要持久化存储 |
| `agents-hub` 环境白名单与账号映射 | 复用 `buildIsolatedCLIEnv` 的 PATH/代理/CA 白名单思路和 `accountLoginEnv` 的 ConfigDir 映射（`account_status.go:567-606`、`accounts.go:1309-1321`） |
| `ai-gateway` Vault + 协议代理 | P2 首选后端：网关持有真实 Key，acp-http 只注入虚拟/短时效 Key 与 BaseURL |
| `remote-build` scrubber 审计思路 | 参考敏感环境变量注册与日志清洗（`runner.go:57-61`、`audit.go:116`） |

### 4.2 业界主流方案对比

| 方案 | 代表实践 | 与 acp-http 适配度 | 取舍 |
| :--- | :--- | :--- | :--- |
| OIDC / 短时效 Token（STS、Vault Agent） | AWS STS、HashiCorp Vault 动态凭证、GCP Workload Identity | 高（长期） | 需要身份联邦/侧车，改造成本高；Token 短寿命、可吊销、审计完整 |
| Gateway 代理代签（远端零真实 Key） | LiteLLM Proxy、Cloudflare AI Gateway、LWT `ai-gateway` | **最高（长期）** | 远端只持网关虚拟 Key；集中限流/审计/轮换；需要网关可达且延迟/可用性受控 |
| Per-request Env Whitelist | Docker/CI runner secret injection（GitHub Actions `env`、GitLab masked vars） | **最高（短期）** | 改动最小、可逆；进程环境可见性与子进程日志泄漏需脱敏兜底 |
| 临时隔离 ConfigDir + Zero-retention | SaaS runner 临时 HOME/工作区、用完即焚容器 | 中 | 隔离彻底但需处理 onboarding/刷新回写；适合配合 P1 |
| 长期常驻 Key 挂载卷 | 传统 `.env` / 卷注入 | 低（不满足“临时一次性”） | 容易被其他租户/请求复用，无法细粒度审计，不推荐作为目标态 |

**建议路线**：短期以 Per-request Env Whitelist（P0）解决登录态缺失；中期引入短期 Token/网关虚拟 Key 与临时 ConfigDir（P1）；长期迁移到 ai-gateway / 网关代签 + 短时效凭证（P2），使远端容器不持有真实上游 Key。

---

## 5. 推荐落地方案与分阶段实施计划

### 5.0 Ingress 鉴权差异解决建议（独立问题）

1. **短期（P0 文档/导出修正）**：
   - 明确 `/acp` 两条链路二选一：① 直连/`ssh -N -L` 使用 `secrets.json` 的 `lwt_acp_*` Bearer Token；② Ingress 仅用于控制台/平台会话，或由平台侧按需配置路由级 `SecretValue`（如未来支持清单引用平台密钥管理）；修正导出 `authEnv` 文案（`server.go:253`）与实际头名不一致。
   - 若必须经 Ingress 调 `/acp`，调用方需持有平台生成的 `plugin.InternalSecret`（由平台管理），不应使用平台管理员 API Key，也不能使用插件 `secrets.json` Token。
2. **中期（P1 可选增强）**：
   - 为 Ingress `bearer_token` 增加策略能力：支持“透传 `Authorization` 给上游插件并以其 401/200 为准（plugin_bearer）”，或允许 platform 将 acp-http 轮换后的 token 绑定到路由 `security.SecretValue`（需密钥托管，禁止明文写清单）。
   - 推荐优先级：**直连/SSH 隧道为主，Ingress 仅用于有 TLS 终止与平台身份体系的场景**；避免把平台 API Key 当作插件 Bearer Token。

### 5.1 P0：最小可逆的请求级环境变量注入

**目标**：单次 `session/prompt` 可携带受白名单约束的临时凭据（API Key/Token/BaseURL），不修改进程环境、不写入共享配置、错误与响应脱敏，且对 `stdio-acp` fail-closed。

**请求契约（草案）**：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "session/prompt",
  "params": {
    "cwd": "/data/lwt/works/example-repo",
    "agent": "claude",
    "mode": "plan",
    "prompt": [{"type": "text", "text": "..."}],
    "ephemeralEnv": {
      "ANTHROPIC_API_KEY": "sk-proj-test-secret-key-1234567890",
      "ANTHROPIC_BASE_URL": "https://gateway.example.com",
      "ANTHROPIC_MODEL": "claude-sonnet-example"
    }
  }
}
```

- 兼容别名：`acpxEnv`（与 `agent-orchestration` 对齐，若客户端已使用该名则优先识别；两者同时出现且冲突时拒绝）。`acpxConfig` 若承载非密钥配置，P0 仅允许 `env` 子字段映射，其余拒绝（P1 再支持临时 ConfigDir）。
- 环境变量白名单（P0，最小集）：
  - `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL`
  - `OPENAI_API_KEY`、`OPENAI_BASE_URL`
  - `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`
  - 可选非密钥：`CLAUDE_CODE_CONTEXT_WINDOW`
  - 其余键一律拒绝（返回 `-32602 invalid_ephemeral_env_key`），包括 `PATH`、`HOME`、`LD_PRELOAD`、`NODE_OPTIONS`、`LWT_*`、`HTTP_PROXY` 等。
- 值校验：字符串、最大长度（如 8 KiB/值、总 32 KiB）、禁止换行/NUL、禁止空键；`*_BASE_URL` 必须 `https://`（回环 `http://127.0.0.1` 需显式允许且仅限本机/隧道场景）。
- 拒绝规则：
  1. 传输不安全（非 HTTPS Ingress 且非回环/隧道）→ `-32010`；
  2. 请求携带 `ephemeralEnv`，但 agent 所属后端 `stdio-acp`（或 adapter 未声明支持请求级 env）→ `-32011 backend_does_not_support_ephemeral_env`（fail-closed）；
  3. 请求同时尝试通过 `ephemeralConfig` 注入 OAuth 凭据（`.credentials.json`/refresh token 字段）→ `-32012 oauth_ephemeral_not_supported`；
  4. `env` 中出现白名单外键或超限 → `-32602`；
  5. `mode: "plan"` 只读约束仍按现有逻辑校验（`server.go:386-395`），不得因注入跳过。
- 执行流程：
  1. 解析并校验 `ephemeralEnv`；
  2. 构造 `env := os.Environ()` 副本，剔除不应继承的平台内部键（至少 `LWT_INTERNAL_SECRET`、`LWT_ACP_TOKEN`、`LWT_STATE_DIR`），再按白名单覆盖；
  3. 通过 `PromptRequest` 新增 `Env []string` 字段传递给 adapter；`cli_direct.go` 与 `stdio_acp.go` 仅在非空时设置 `cmd.Env = req.Env`（空值时保持现有继承行为以免回归）；
  4. 收集 `secretValues`，对 `mask.Redact` 现有出口 + SSE/文本出口全部脱敏；
  5. 审计新增 `envKeys` 与 `credentialMode: "ephemeral"`，不含值；
  6. 请求结束即丢弃 env 引用。
- 代码触点（实现阶段）：
  - `plugins/acp-http/internal/model/types.go`（如需扩展审计字段）；
  - `plugins/acp-http/internal/backend/strategy.go`（`PromptRequest` 增加 `Env`/能力声明）；
  - `plugins/acp-http/internal/backend/cli_direct.go:116`、`stdio_acp.go:36`；
  - `plugins/acp-http/internal/server/server.go:330-506`；
  - `plugins/acp-http/internal/mask/mask.go`；
  - `plugins/acp-http/plugin.json`（可增加 `capabilities.ephemeralEnv=true` 供客户端探测）。
- **单测矩阵（P0）**：
  1. 合法白名单 env 传给 stub adapter，`cmd.Env` 含键值且不修改 `os.Environ()`；
  2. 并发 2+ 请求不同 Key 互不串扰（用 stub/shell 脚本回显 env，断言彼此隔离）；
  3. 非白名单键（`PATH`、`LD_PRELOAD`、`LWT_*`）被拒绝；
  4. `stdio-acp` + env 请求 fail-closed；
  5. 传输不安全场景拒绝（测试可构造非回环 RemoteAddr / 非 TLS 且无 Ingress 头）；
  6. 错误 stderr / SSE chunk 中含注入值被替换为 `[REDACTED]`；
  7. 审计记录只含键名不含值；
  8. 未携带 env 的既有请求行为完全兼容（现有 `server_test.go` 回归）。

### 5.2 P1：隔离配置目录与短期凭证增强

- 增加 `ephemeralConfig` 可选对象：
  - `isolate: true` → 为本次请求创建 `0700` 临时目录，按 agent 类型注入 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `HOME`（沿用 `agents-hub` 映射），必要时预置最小非密钥配置（禁用 onboarding 的数据，不含任何凭据），执行后 `defer os.RemoveAll`；
  - 明确禁止写入/回写 OAuth refresh token；如支持只读凭据快照，必须声明 `readOnlyCredentialSnapshot` 且禁止刷新，失败时给出明确错误而非回写；
  - 服务端配置项：`ephemeralConfigEnabled`（默认关）、`maxConcurrentEphemeral`（背压）、临时目录根（必须位于插件 state/runtime 卷内且 0700）。
- 审计与可观测性：新增请求级采样指标（成功/拒绝/脱敏次数）、`/api/v1/status` 展示能力开关；可选对 `/proc/<pid>/environ` 风险在 README 提示。
- 安全增强：对 `ephemeralEnv` 增加 TTL 上限（如 10 分钟）、日志中对 `sk-ant-`/`lwt_acp_` 等增加正则；考虑在请求结束时对内存中的 secret 字符串做清零（Go string 不可变，至少减少持有引用）。
- Ingress 鉴权增强：实现 P1 的 `plugin_bearer` 透传或平台密钥绑定方案，并在导出中给出正确示例（直连用 `lwt_acp_*`，Ingress 用平台托管密钥/会话，不使用管理员 API Key）。

### 5.3 P2：网关代签与零真实 Key

- 在 77 等远端节点配置 acp-http 默认指向 `ai-gateway`（或外部 LiteLLM/Cloudflare AI Gateway），请求只注入短期/虚拟网关 Key 与 `ANTHROPIC_BASE_URL`；
- 真实上游 Key 仅存于 ai-gateway 加密 Vault（复用 `plugins/ai-gateway/internal/store/vault.go`），按租户/请求限流审计；
- 进一步接入 OIDC/STS 或 Vault Agent 动态凭证，实现短时效、可吊销、自动轮换；acp-http 侧仅保留“凭证类型 = gateway_token”模式，移除长期 Key 依赖。

---

## 6. 风险与验收清单

- **已验证事实**：当前 acp-http 无请求级 env/config 字段、`cmd.Env` 未设置、SSE 文本未脱敏、Ingress `bearer_token` 仅比 `secretValue`/`plugin.InternalSecret`（`SecretValue` 无赋值路径）、导出 `authEnv` 命名不一致、stdio-acp 每请求独立进程。
- **待实现/待验证假设**：claude/codex/agy 在容器当前版本下对纯 env（`ANTHROPIC_API_KEY` vs `ANTHROPIC_AUTH_TOKEN`+`BASE_URL`）的优先级与可用性需在 77 节点实测；`acpxEnv`/`acpxConfig` 客户端真实字段名需在实现前与 `agent-orchestration` 对齐；临时 `CLAUDE_CONFIG_DIR` 空目录是否触发 onboarding 需实测并在 P1 预置最小配置。
- **验收红线**：无明文凭据写入仓库/日志/审计；并发测试通过；未携带 env 的既有请求零回归；Ingress 401 现象在文档与导出中明确解释并提供二选一路径；不允许 OAuth refresh token 被默认接受。
