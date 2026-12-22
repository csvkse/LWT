# 远程节点 ACP-HTTP 接入与临时凭据注入实战经验书

> 定位：把「远程 LWT 节点启用 ACP-HTTP Agent（claude/codex/agy）→ Ingress `plugin_bearer` 透传 → 请求级 `ephemeralEnv` 注入 → 真实 `PONG` 验收」沉淀为可复用 SOP、门禁与排障索引。
> 适用对象：LWT 主平台（C# Ingress/Auth）、`plugins/acp-http`、`plugins/agents-hub`、`plugins/ai-gateway`、`plugins/container-ssh` 及远程节点运维。
> 安全约定：全文密钥、Token、密码、地址均为占位符（如 `sk-proj-test-secret-key-1234567890`、`lwt_acp_probe_...`、`lwt_live_probe_...`、`example.com`、`<ADMIN_PASSWORD>`）。真实凭据只存在于被 `.gitignore` 忽略的 `env/` 文件（`0600`），严禁写入文档、日志、提交或命令回显。

---

## 1. 分析与处理流程

### 1.1 节点就绪检查（先只读，后动手）

目标：确认目标节点 Web 可达、容器可 SSH、插件运行态与 Agent 环境可用，避免带着错误假设进入配置阶段。

1. **读取节点配置**：从 `env/.env.<env>.<node>`（ProdForDev 默认 `env/.env.prodfordev.<node>`）获取 `DEPLOY_HOST`、`DEPLOY_PORT`、`DEPLOY_USER`、`WEB_ADMIN_PASSWORD`（或 `_PRIVATE_KEY`/`DEPLOY_SSH_PASSWORD`），不要在终端 `echo` 或展开这些值。
2. **Web 就绪**：登录 `POST /api/Auth/Login` 获取临时管理员 Token，随后只读查询：
   - `GET /api/Plugins/acp-http`（状态枚举：`2`/`running` 为运行中）；
   - `GET /plugins/agents-hub/agents`（确认目标 Agent 的 `installed`）；
   - `GET /plugins/acp-http/api/v1/config`（确认 `agents`、`allowedRoots`、`publicEndpointUrl`）。
3. **容器就绪**：通过 SSH 执行 `docker exec <CONTAINER> sh -c ...` 检查：
   - Agent 二进制绝对路径（优先 `/opt/node/bin/<agent>`，其次 `command -v` 并 `readlink -f`）；
   - `acp-http` 监听 `127.0.0.1:18104`（`plugin.json` 默认端口）；
   - `secrets.json` 位于 `/app/data/plugins_data/volumes/acp-http/state/secrets.json`（仅读取并统计长度，不回显明文）。
4. **网络路径判定**：
   - 宿主 Docker 路径（`deploy-remote.ps1` / Docker 镜像重建）与容器 SDK 路径（`container-ssh` 回环 `127.0.0.1:2222`）是两套入口，不要混用；
   - 远程 Agent 接入优先走 **HTTPS Ingress**；若只能直连，则必须是回环或 `ssh -N -L` 隧道（见 1.5、4.3）。

### 1.2 双 Host 分流（宿主 Docker / 容器 SDK / 远程 Agent）

| 场景 | 执行宿主 | 入口/通道 | 判断依据 |
| :--- | :--- | :--- | :--- |
| 宿主 Docker 操作（镜像/容器/插件卷） | 宿主机 SSH（`DEPLOY_USER@DEPLOY_HOST:DEPLOY_PORT`） | `docker exec <CONTAINER> ...` | 需要访问 Docker daemon 或容器文件系统 |
| 容器 SDK 编译（dotnet/go/node/gcc） | `container-ssh` 回环 SSH（容器内 `2222`） | remote-build `*-sdk` 节点（`scripts/remote-build-nodes.json`） | 节点无宿主 Docker 权限或需容器内工具链 |
| 远程 Agent 调用 | LWT Ingress（HTTPS） | `POST {baseUrl}/plugins/acp-http/acp` | `auth: plugin_bearer` 透传 `Authorization: Bearer`，由插件自校验 |
| 本地兜底（仅授权后） | 本地工作区 | `LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON=...` | 所有远端构建节点不可用且用户明确许可 |

要点：远程构建/编译必须遵循 `REMOTE-BUILD-FIRST`，不要直接用本地 `dotnet build/publish`、`go build`、`docker build`（会被 `scripts/check-remote-build-guard.cjs` 拦截）。

### 1.3 `agents-hub` 安装 Agent

1. 查询：`GET /plugins/agents-hub/agents`，定位 `id == <agent>` 的条目；`installed !== true` 才触发安装。
2. 开启写入并安装：
   - `PUT /plugins/agents-hub/config`，body `{ "allowWrites": true, "confirm": true }`；
   - `POST /plugins/agents-hub/agents/<agent>/install`，记录返回的 `jobId`；
   - 轮询 `GET /plugins/agents-hub/jobs/<jobId>`，状态 `succeeded` 才继续；`failed/cancelled/interrupted` 立即终止并保留错误信息（最多等待约 180s）。
3. 刷新校验：`GET /plugins/agents-hub/agents?refresh=1` 确认 `installed: true`。
4. 二进制定位（关键）：不要假设 `PATH` 含 `/opt/node/bin`；经 SSH 在容器内按顺序探测 `/opt/node/bin/<agent>`、`/usr/local/bin/<agent>`、`/usr/bin/<agent>`、`$HOME/.local/bin/<agent>`，再做 `command -v` 回退，最终用 `readlink -f` 取**绝对路径**。

### 1.4 `acp-http` 启动与绝对路径绑定

1. 状态检查：`GET /api/Plugins/acp-http`；非运行态调用 `POST /api/Plugins/acp-http/Start`，轮询至 `2`/`running`（上限 25s）。
2. 读取现有配置：`GET /plugins/acp-http/api/v1/config`（失败时使用默认骨架）。
3. 合并并 `PUT` 配置（保留既有字段）：
   - `agents[]` 中目标 Agent 设置 `binary: "<绝对路径>"`、`enabled: true`、`backend: "cli-direct"`；
   - `allowedRoots` 默认含 `/data/lwt/works`；
   - `defaultRemoteCwd: "/data/lwt/works"`；
   - `publicEndpointUrl: "{baseUrl}/plugins/acp-http/acp"`；
   - `authEnvName: "LWT_PROD<node>_ACP_TOKEN"`。
4. 确认 `plugin.json` 的 `/acp` 路由为 `auth: "plugin_bearer"`、`stripPrefix: false`、SSE 不缓冲（`transport.mode: sse`）。
5. 绑定绝对路径的原因：`ssh`/`docker exec` 非交互 Shell 的默认 `PATH` 常不含 `/opt/node/bin`，且 `mise`/版本管理器可能遮蔽同名二进制；绝对路径可消除「同一命令在终端可用、插件进程不可用」的漂移。

### 1.5 `ephemeralEnv` 单次注入与零落盘原则

- **契约**：`session/prompt` 的 `params.ephemeralEnv`（兼容别名 `acpxEnv`，两者同键异值直接拒绝 `-32602`）。不要在 URL query 传凭据。
- **白名单校验**：只允许 `plugins/acp-http/internal/backend/ephemeral.go` 中 `EphemeralEnvWhitelist` 的键；值禁止 `\0\r\n`、长度单值 ≤ 8 KiB、总量 ≤ 32 KiB；`*_BASE_URL` 仅允许 `https://`（回环 `http://127.0.0.1/localhost/[::1]` 仅在传输安全判定为回环时放行）。
- **传输安全（fail-closed）**：请求携带 `ephemeralEnv` 时必须满足二者之一，否则 `-32010 insufficient_transport_security`：
  1. 经 Ingress（携带匹配 `LWT_INTERNAL_SECRET` 的 `X-LWT-Internal-Secret`）且 `X-Forwarded-Proto != http`；
  2. 直连来源为回环地址（`127.0.0.1`/`::1`，含 `ssh -N -L` 隧道）。
- **后端能力**：仅支持请求级 env 的 adapter 才能接收；`stdio-acp` 等未声明能力后端返回 `-32011 backend_does_not_support_ephemeral_env`。
- **OAuth 禁止**：`ephemeralConfig.files` 含 `.credentials.json` 或内容含 `refresh_token`/`refreshToken` 时返回 `-32012 oauth_ephemeral_not_supported`。
- **并发与零落盘**：
  - 每次请求基于 `os.Environ()` 复制独立切片，剔除 `LWT_INTERNAL_SECRET`、`LWT_ACP_TOKEN`、`LWT_STATE_DIR` 后再合并白名单覆盖，**严禁 `os.Setenv`**；
  - 不写共享 `~/.claude`、`~/.claude.json` 或插件 state 目录；
  - 可选 `ephemeralConfig.isolate` 才在 `stateDir/ephemeral` 下创建 `0700` 临时目录、`0600` 文件并在请求结束后 `RemoveAll`（由 `ephemeralConfigEnabled` 与 `maxConcurrentEphemeral` 控制）；
  - 审计仅记录 `envKeys`、`credentialMode: "ephemeral"`、`ephemeralIsolated`，不含值；错误、SSE chunk 与聚合文本出口统一经 `mask.Redact` 脱敏。

### 1.6 `plugin_bearer` Ingress 透传

1. 插件清单：`plugins/acp-http/plugin.json` 中 `/acp` 使用 `security.auth: "plugin_bearer"`。
2. 平台策略：`IngressAuthStrategies.cs` 中 `PluginBearerAuthStrategy` 只校验 `Authorization: Bearer <非空>` 即放行，**不**接受平台管理员 API Key/会话代替插件 Token；原始 `Authorization` 头透传给插件。
3. 出站头策略：`PluginOutboundHeaderPolicy.ResolveInternalSecretForIngress` 对 `none` 与 `plugin_bearer` 均返回 `null`，不注入 `X-LWT-Internal-Secret`，确保请求只能走插件 `secrets.json` 常量时间比对，不触发 `rpcAuthorized` 的可信转发旁路。
4. 插件侧鉴权：`rpcAuthorized` 仅接受两种路径——匹配 `X-LWT-Internal-Secret`（平台可信转发）或 `Authorization: Bearer` 与 `secrets.json.bearerToken`（前缀 `lwt_acp_`）常量时间匹配。
5. 凭据落盘（`.agent` 文件）：
   - 目标文件 `env/.env.<env>.<node>.agent`，权限强制 `0600`；
   - 通过安装脚本的托管分节 `# === ACP-HTTP 远程 Agent 配置 ===` 幂等写入 `ACP_ENDPOINT_URL`、`ACP_AGENT`、`ACP_REMOTE_CWD`、`ACP_AUTH_ENV`、`LWT_PROD<node>_ACP_TOKEN`；
   - 保留原有 `LWT_URL`、`LWT_API_KEY` 等字段，替换旧 ACP 字段；日志脱敏 `lwt_acp_*`/`lwt_live_*`，Token 仅输出长度与前 8 位预览。

### 1.7 4 项鉴权探针 + 真实 `PONG` 验收

**A. 4 项鉴权探针**（`scripts/setup-remote-acp.mjs` 内置，`POST {endpointUrl}`，`initialize`）：

| 探针 | 请求凭据 | 期望结果 | 验证点 |
| :--- | :--- | :--- | :--- |
| `missing_bearer` | 无 `Authorization` | `401`，非 JSON-RPC 错误体 | Ingress 拒绝缺失令牌 |
| `forged_bearer` | 伪造 `lwt_acp_probe_forged_token_0000000000` | `401` 且为 JSON-RPC 错误 | `plugin_bearer` 放行后由插件常量时间校验拒绝 |
| `invalid_lwt_live` | 伪造 `lwt_live_probe_invalid_token_0000000000` | `401`，非 JSON-RPC 错误体 | 平台 API Key 前缀不得被误当插件 Token；不触发管理员鉴权旁路 |
| `valid_token` | `.agent` 中真实 `LWT_PROD<node>_ACP_TOKEN` | `200` 且 JSON-RPC `result.protocolVersion` 存在 | 全链路 Ingress → 插件鉴权 → 初始化成功 |

**B. 真实 `PONG` 验收**（探针之外必须做，验证模型与凭据注入真实可用）：

1. 发送 `initialize` 后，调用 `session/prompt`：
   - `cwd` 位于 `allowedRoots`（如 `/data/lwt/works`）；
   - `agent` 为已配置 Agent；
   - `mode` 按需 `plan`/`work`；
   - `ephemeralEnv` 注入协议族白名单变量（例如 Anthropic 侧 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_*_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`、`CLAUDE_CODE_CONTEXT_WINDOW`）。
2. 判定：响应 `stopReason: "end_turn"` 且文本包含 `PONG`；审计记录含 `credentialMode: "ephemeral"`、`envKeys` 仅键名；服务端日志/响应/审计中搜不到任何注入值明文。
3. 回归：未携带 `ephemeralEnv` 的既有请求行为不变；`mode: "plan"` 只读约束不因注解放松。

---

## 2. 经验技巧

### 2.1 `ephemeralEnv` 白名单与 `agents-hub` `ClaudeManagedEnvKeys` 对齐

- 单一事实源：Claude Code 的自定义模型契约已在 `plugins/agents-hub/internal/provider/provider.go` 的 `ClaudeManagedEnvKeys` 与 `renderClaude` 中固化；`acp-http` 白名单必须与其非密钥模型变量对齐，至少包含：
  - `ANTHROPIC_MODEL`
  - `ANTHROPIC_DEFAULT_OPUS_MODEL`
  - `ANTHROPIC_DEFAULT_SONNET_MODEL`
  - `ANTHROPIC_DEFAULT_HAIKU_MODEL`
  - `ANTHROPIC_DEFAULT_FABLE_MODEL`
  - `CLAUDE_CODE_SUBAGENT_MODEL`
  - `CLAUDE_CODE_CONTEXT_WINDOW`
- 原因：`claude 2.1.354` 等版本遇到本地模型目录不认识的自定义/网关模型 ID 时，会按默认 tier 推断模型或直接报 `unrecognized_model`；必须全 tier 覆盖并在 `ContextWindow > 0` 时显式注入上下文窗口。缺一不可。
- 脱敏分层：`*_MODEL` 与 `CLAUDE_CODE_CONTEXT_WINDOW` 属于**非密钥配置**，加入白名单但不加入 `secretValues` 脱敏集合；其余凭据类键（API Key/Auth Token）必须进入脱敏集合。
- 扩展协议族（OpenAI/Gemini）时按同样原则：只放行该协议族明确需要的键，禁止把 `PATH`、`HOME`、`LD_PRELOAD`、`NODE_OPTIONS`、`HTTP_PROXY`、`LWT_*` 放入白名单。

### 2.2 `.agent` 分节存储与 `0600` 权限收敛

- 文件命名统一 `env/.env.<env>.<node>.agent`（如 `env/.env.prodfordev.77.agent`），位于 `.gitignore` 忽略目录；创建/更新后显式 `chmod 0600`，Windows 上允许 best-effort 失败但不得放宽权限。
- 使用固定分节标记 `# === ACP-HTTP 远程 Agent 配置 ===`，脚本只增删该节与受管键，保留 `LWT_URL`、`LWT_API_KEY` 等其它分节内容；重复执行保持幂等。
- 读取 Token 仅经 SSH 从容器 `secrets.json` 读入内存，写入文件时直接落盘；日志只打印长度与 `前8位...` 预览，并对 `lwt_acp_*`/`lwt_live_*` 做正则脱敏。
- 轮换 Token 后重新执行脚本即可覆盖同一受管键；禁止把 Token 写入仓库、镜像、文档、命令行参数或工单。

### 2.3 远端编译与 SSH 密码模式

- 编译遵循 `REMOTE-BUILD-FIRST`：先 `node scripts/build-remote-first.mjs --check-only`，按 `scripts/remote-build-nodes.json` 的 `priority` 选择节点；本地构建仅在所有远端不可用且获得用户明确许可后，带 `LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="<原因>"` 执行。
- 无 SSH 私钥（仅 `DEPLOY_SSH_PASSWORD`）时，Node 脚本统一使用 `SSH_ASKPASS` 机制：
  - 在系统临时目录（`os.tmpdir()`）写入 `0700` 的一次性 askpass 脚本，内容只从环境变量读取口令（不把密码写入脚本或命令行）；
  - 设置 `SSH_ASKPASS=<脚本>`、`SSH_ASKPASS_REQUIRE=force`、`DISPLAY` 兜底，配合 `-o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`；
  - 在 `finally` 中删除 askpass 脚本，所有 `ssh` 与流式上传调用显式传入含口令的 `env`。
- 有 `_PRIVATE_KEY` 时写入 `0600` 临时文件并使用 `-i`，结束后删除；两种模式互斥，优先私钥。

### 2.4 凭据传输安全边界

- `ephemeralEnv` 只在 **HTTPS Ingress** 或 **回环 / `ssh -N -L` 隧道**（服务端判断 `RemoteAddr` 回环或可信 Ingress 且 `X-Forwarded-Proto != http`）下允许；其余场景必须 fail-closed（`-32010`），不得通过 `allowInsecureHttp` 或 URL query 绕过。
- 直连/SSH 隧道使用插件 `secrets.json` 的 `lwt_acp_*`；Ingress 使用 `plugin_bearer` 透传并仍由插件校验同一 Token；平台管理员 Token、`lwt_live_*` API Key 均不是插件 Token。
- `/proc/<pid>/environ` 对同 UID/具备 ptrace 权限进程可见；因此不落盘、不写命令行参数、短生命周期执行、请求结束释放引用，并保持容器最小权限。
- 审计与日志统一脱敏（命令错误、stderr、SSE chunk、聚合文本、审计 detail）；任何新增出口都要注册请求级 `secretValues`。

### 2.5 业界主流做法简要对比

| 方案 | 代表实践 | 优点 | 取舍 / 与 ACP-HTTP 适配 |
| :--- | :--- | :--- | :--- |
| Gateway 代签（远端零真实 Key） | LWT `ai-gateway`、LiteLLM、Cloudflare AI Gateway | 真实上游 Key 仅存网关 Vault；集中限流/审计/轮换；远端仅持虚拟 Key | 长期目标态；需网关可达、配置上游 Channel 与 `dataPlaneEnabled` |
| STS / 短时效 Token | AWS STS、Vault 动态凭证、GCP Workload Identity | 自动过期、可吊销、审计完整 | 长期方向；需身份联邦/侧车，改造量大 |
| Per-request Env Whitelist | CI runner secret 注入、本方案 `ephemeralEnv` | 改动最小、按请求隔离、可逆 | 短期首选；需白名单 + 脱敏 + 传输校验兜底 |
| 零信任隧道 | WireGuard/Tailscale、Cloudflare Tunnel、mTLS、`ssh -N -L` | 端到端加密、细粒度 ACL、不暴露公网端口 | 适合跨公网/跨网段；局域网内优先 HTTPS Ingress 或受控 SSH 转发 |

建议路线：短期 `ephemeralEnv` + `plugin_bearer` 解决可用性；中期在远端节点开启 `ai-gateway` 数据面，请求只带虚拟 Key；长期演进到网关代签 + 短时效 Token/OIDC。

---

## 3. 通用脚本与门禁

### 3.1 `scripts/setup-remote-acp.mjs`

- **职责**：一键完成远程节点 ACP-HTTP 接入：管理员登录 → `agents-hub` 查询/安装 Agent → SSH 定位二进制绝对路径 → 启动并 `PUT` 配置 `acp-http` → SSH 读取 `secrets.json`（不回显）→ 幂等写入 `.agent` 分节（`0600`）→ 执行 4 项 `plugin_bearer` 探针并输出 JSON 报告。
- **标准用法**：
  ```bash
  # 仅输出执行计划，不发请求/不写文件（先做这个）
  node scripts/setup-remote-acp.mjs --node 77 --dry-run

  # 正式接入（默认 agent=claude）
  node scripts/setup-remote-acp.mjs --node 77
  node scripts/setup-remote-acp.mjs --env env/.env.prodfordev.70 --agent codex

  # 跳过已确认的步骤
  node scripts/setup-remote-acp.mjs --node 77 --skip-install
  node scripts/setup-remote-acp.mjs --node 77 --skip-probe
  node scripts/setup-remote-acp.mjs --help
  ```
- **选项**：`--node <70|71|77>` 自动推导 `env/.env.prodfordev.<node>` 与 `.agent`；`--env <path>` 显式指定节点 env；`--agent claude|codex|agy`；`--agent-env <path>`；`--dry-run`（纯计划 JSON）；`--skip-install`；`--skip-probe`。
- **产物**：`.agent` 托管分节 + 控制台 JSON 报告（含 `ok`、`agentEnvMode: "0600"`、脱敏后的 Token 预览、探针逐项结果）；失败项包含 `bodyPreview` 便于定位但会截断脱敏。

### 3.2 `scripts/hot-update-bundle.mjs`

- **职责**：跨平台（Linux/macOS/Windows，无需 `pwsh`）容器内 HotBundle 热更新：探测 `/api/SelfUpdate/status` 的 `launcherActive`，显式选用 `/usr/share/dotnet/dotnet`（避开 `mise` 遮蔽），全量拷贝 `wwwroot` 防漂移，默认 `detachPlugins: true` 保活常驻插件；支持 SSH 私钥或 `DEPLOY_SSH_PASSWORD`（`SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`）上传。
- **标准用法**：
  ```bash
  node scripts/hot-update-bundle.mjs --target pfd70
  node scripts/hot-update-bundle.mjs --target pfd71 --policy WhenIdle --idle-grace 30
  node scripts/hot-update-bundle.mjs --env env/.env.prodfordev.70 --dry-run
  # 可选：--force --no-detach --policy Immediate|WhenIdle --build-only --container <name>
  ```
- **约束**：不得在容器内对自身容器执行整容器重启；前端/插件改动优先前端热更或插件热更；改完需用 `scripts/check-wwwroot-sync.mjs` 校验静态资源一致性。

### 3.3 `scripts/check-acp-ingress-contracts.mjs`（契约门禁）

- **职责（约定）**：静态断言 ACP-HTTP 与 LWT Ingress 契约未被回退，至少覆盖：
  1. `plugins/acp-http/plugin.json` 的 `/acp` 路由 `auth == "plugin_bearer"`；
  2. `ApiKeyMiddleware` 与 `PluginAuthGatewayEvaluator` 仅提取 `Bearer lwt_live_`，不得再以宽泛 `lwt_` 前缀截获 `lwt_acp_`；
  3. `PluginOutboundHeaderPolicy` 对 `plugin_bearer` 不注入 `X-LWT-Internal-Secret`；
  4. `IngressAuthStrategies` 注册 `plugin_bearer` 策略且只放行非空 Bearer 并透传 `Authorization`；
  5. `acp-http` 的 `ephemeralEnv` 白名单包含全部 `ClaudeManagedEnvKeys` 非密钥模型变量。
- **标准用法（脚本落盘后）**：`node scripts/check-acp-ingress-contracts.mjs`（接入 `verify-fast` / 发布前必跑）。
- **现状提示**：当前工作分支未检出该独立脚本；其核心运行时契约由 `scripts/setup-remote-acp.mjs` 的 4 组探针等价覆盖，静态断言应补齐后纳入门禁，避免仅靠手工验证。

### 3.4 `scripts/run-remote-build-smoke.mjs`

- **职责**：一键验证一个或多个 build 节点的 `remote-build` 可达性、工具链版本与最小编译能力；仅使用只读 health/probe 与独立临时 smoke 项目（`direct_tar` + `cachePreset none` + `remote_only`），不复用业务 `projectId`；凭据只在内存读取 `LWT_URL`/`LWT_API_KEY`，不打印不落盘；产出 `artifacts/remote-build-smoke/<runId>/report.json`。
- **标准用法**：
  ```bash
  node scripts/run-remote-build-smoke.mjs --dry-run
  node scripts/run-remote-build-smoke.mjs --nodes pfd71,pfd77 --require go,dotnet,node,gcc
  node scripts/run-remote-build-smoke.mjs --all --probe-only
  # 可选：--out <path> --timeout <秒> --no-audit --config <nodes.json> --lwt-rb <path>
  ```
- **配合门禁**：`scripts/build-remote-first.mjs --check-only`（远端优先）、`scripts/check-remote-build-guard.cjs`（阻断静默本地构建）、`scripts/check-remote-build-and-deploy-gates.mjs`（部署与审计门禁回归）。

---

## 4. 典型问题与解法（按共性根因汇总）

### 根因 A：凭据前缀与中间件策略边界错位

**症状**：有效插件 Token 经 Ingress 仍返回 `401`；或伪造 `lwt_live_*` 被异常放行/报错形态不一致；或 `plugin_bearer` 路由出现「不带 Token 也能通过」。

**机理与修复**：
1. **宽泛前缀误匹配**：`ApiKeyMiddleware` 与 `PluginAuthGatewayEvaluator` 曾用 `StartsWith("lwt_")` 提取 Bearer 并当作平台 API Key；`acp-http` 的插件 Token 前缀恰为 `lwt_acp_`，被误拦截/误判为 API Key。修复为仅识别 `lwt_live_`（平台 API Key 专用前缀），插件 Token 交由 Ingress `plugin_bearer` + 插件自身校验。
2. **内部密钥旁路**：`PluginOutboundHeaderPolicy` 此前仅对 `auth: none` 跳过注入 `X-LWT-Internal-Secret`；`plugin_bearer` 路由被注入后，`acp-http.rpcAuthorized` 命中「可信转发」分支直接放行，绕过 Bearer 校验。修复为 `none` 与 `plugin_bearer` 均不注入内部密钥，同时入站 `X-LWT-*` 头继续全量剥离。
3. **运维判别**：`missing_bearer`/`invalid_lwt_live` 返回非 JSON-RPC `401`（Ingress 拒绝），`forged_bearer` 返回 JSON-RPC `401`（插件拒绝），`valid_token` 返回 `200` + `initialize.result`。四者形态即代表边界正确。

### 根因 B：跨容器/跨环境工具链与模型契约漂移

**症状 1**：Agent 在 `agents-hub` 显示已安装、容器交互终端可运行，但 `acp-http` 启动子进程报 `exec: ... executable file not found`。
**解法**：`/opt/node/bin` 不在非交互/插件进程默认 `PATH`；必须经 SSH 解析绝对路径并写入 `acp-http` 配置 `agents[].binary`，同时优先用 `readlink -f` 消除 shim/软链指向差异，避免 `mise` 遮蔽。

**症状 2**：`claude 2.1.354` 调用自定义/网关模型报 `[claude-code:unrecognized_model] {"model":"stable-code-latest","query_source":"sdk"}`。
**解法**：
- `ephemeralEnv` 必须同时注入 `ANTHROPIC_MODEL`、四个 tier 覆盖 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL` 以及数值型 `CLAUDE_CODE_CONTEXT_WINDOW`（与 `agents-hub` `ClaudeManagedEnvKeys` 对齐）；
- 或（中期）在 `ai-gateway` 配置模型 alias，把客户端可见模型名映射到上游实际模型 ID；
- 排障时区分「模型契约缺失」与「凭据/传输错误」：前者发生在模型解析阶段，后者通常是 JSON-RPC `-32602`/`-32010`/HTTP 401/404。

### 根因 C：本地默认值误指向远端与 `sshd` 限制

**症状 1**：远端请求返回 `404 gateway_disabled`（`dataPlaneEnabled: false`）。
**机理**：调用方沿用本机默认 `http://127.0.0.1:18096`，该地址在远端指向 `ai-gateway`，而全新节点 `DataPlaneEnabled` 默认 `false`；且开启前强制要求至少 1 个 active client key，未满足时设置接口也返回冲突。
**解法**：
- 临时冒烟：`ephemeralEnv.ANTHROPIC_BASE_URL` 直接指向可达的 `https://` 上游端点（非回环必须 HTTPS），并配齐模型/上下文变量；
- 长期：在目标节点 `ai-gateway` 创建上游 Channel（加密存 Vault）与至少 1 个 active Client Key，再开启 `dataPlaneEnabled: true`，后续请求只注入虚拟/网关 Key；
- 不要用明文 `http://` 指向其他节点网关（会被非回环 `*_BASE_URL` 校验拒绝 `-32602`）。

**症状 2**：`ssh -N -L 18105:127.0.0.1:18104 -p 2256 ...` 报 `ConnectionResetError`，`-R` 报 `remote port forwarding failed`。
**机理**：宿主机 `sshd`（如端口 `2256`）禁用 TCP 转发（`AllowTcpForwarding no`，NAS/fnOS 常见安全基线）；这与容器内已开启 `AllowTcpForwarding yes` 的 `container-ssh` 插件（仅监听容器回环 `127.0.0.1:2222`，未映射宿主机）是两套独立服务，不可混淆。
**解法**：
- 短期最小放行（宿主机 `sshd_config.d`）：仅对运维用户与单个目标端口放行，`sshd -t` 校验后 reload：
  ```text
  Match User lwt
      AllowTcpForwarding local
      PermitOpen 127.0.0.1:18104
  ```
- 备选：经 `container-ssh` 建隧道（需把容器 `2222` 安全映射到宿主内网/专用口，可能涉及端口重建）；
- 目标态：直接走 HTTPS Ingress + `plugin_bearer`，免维护 SSH 隧道；跨公网再考虑零信任隧道（WireGuard/Tailscale/mTLS）。

### 根因 D：跨平台脚本兼容性

**症状 1**：Linux 环境执行 PowerShell 部署/热更脚本时，`tar.exe` 不存在、`Start-Process` 管道行为与 Windows 不一致、`pwsh` 不可用。
**解法**：统一优先 Node 脚本：`node scripts/setup-remote-acp.mjs`、`node scripts/hot-update-bundle.mjs`、`node scripts/run-remote-build-smoke.mjs`、`node scripts/verify-fast.mjs`；PowerShell 仅作为 Windows 便捷入口，不作为 Linux 容器硬依赖。

**症状 2**：`hot-update-bundle.mjs` 仅支持 `_PRIVATE_KEY`，使用 `DEPLOY_SSH_PASSWORD` 的节点报「缺少 SSH 私钥」或认证失败。
**解法**：已补齐 `withSshAuth`：无 `_PRIVATE_KEY` 时读取 `DEPLOY_SSH_PASSWORD`，生成临时 askpass 脚本并以 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force` 强制使用，同时把环境传给 `streamFileToSsh`；脚本结束 `finally` 清理临时 askpass。自检要点：`ssh` 前加 `-o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1`，避免无 TTY 时卡在密钥提示。

**症状 3**：容器内 `dotnet --version` 非 10.x（被 `mise` 遮蔽）。
**解法**：脚本显式使用 `/usr/share/dotnet/dotnet`；不依赖交互 Shell 的 `PATH` 顺序。

### 4.5 排障最小决策树（快捷索引）

1. `401`（非 JSON-RPC）→ 查 Ingress 策略/是否带 `Authorization: Bearer`/前缀是否被误判（根因 A）。
2. `401`（JSON-RPC）→ 查 `.agent` Token 是否与容器 `secrets.json` 一致、是否被轮换（1.6）。
3. `-32602 invalid_ephemeral_env_key` → 查白名单是否缺模型 key（根因 B）。
4. `-32010 insufficient_transport_security` → 查是否 HTTPS Ingress（`X-Forwarded-Proto` 非 http）或回环/隧道（1.5）。
5. `-32011 backend_does_not_support_ephemeral_env` → 后端是否为 `stdio-acp` 或未声明能力（1.5）。
6. `404 gateway_disabled` → 查 `ANTHROPIC_BASE_URL` 是否误指未启用的本地 `ai-gateway`（根因 C）。
7. `unrecognized_model` → 补齐 tier 模型变量与 `CLAUDE_CODE_CONTEXT_WINDOW`（根因 B）。
8. SSH `ConnectionResetError`/port forwarding failed → 查宿主机 `sshd` 转发策略与 `container-ssh` 区分（根因 C）。

---

> 维护约定：本经验书只写已验证能力与可复现命令；涉及真实凭据的字段一律以 `.agent` 文件为唯一落点，示例与日志保持占位符/脱敏形态。
