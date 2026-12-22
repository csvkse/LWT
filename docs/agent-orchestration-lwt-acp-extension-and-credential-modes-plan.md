# agent-orchestration × LWT ACP 扩展、上游凭据托管与远程三态注入模式：可行性与架构方案

> 状态：调研与架构设计（仅新增文档，不修改任何代码、脚本、配置或清单）
> 范围：`agent-orchestration` 可选前置安装扩展、`skilldata/env` 上游凭据托管、远程 ACP 三态凭据注入（`ephemeral` / `remote-default` / `remote-profile`）、LWT 现有基础设施复用与分阶段落地。
> 安全约定：全文所有密钥、Token、密码、地址均为占位符（`sk-proj-test-secret-key-1234567890`、`lwt_acp_<REDACTED>`、`lwt_live_<REDACTED>`、`<PLUGIN_BEARER_TOKEN>`、`example.com`、`<ADMIN_PASSWORD>`）。真实凭据只存在于被 `.gitignore` 忽略的 `env/` 文件（`0600`），不写入文档、日志、审计或提交。

---

## 0. 结论摘要（已按实查与讨论修订）

| 议题 | 结论 | 关键理由 |
| :--- | :--- | :--- |
| 问题 1：AO 是否需要 LWT 前置安装扩展 | **不做硬依赖；采用“可选、默认关闭、只读 `doctor` + 显式确认后委托”的薄适配器** | `scripts/setup-remote-acp.mjs` 是 LWT 拓扑与节点凭据的唯一事实源；AO 作为跨项目通用技能不复制 SSH/安装/配置逻辑，只负责能力发现、`--dry-run` 预览、并发锁与消费脱敏 JSON 报告 |
| 问题 2：AO 是否在 `~/.agent-skills-data/env/credentials.env`（容器实路径 `/app/data/plugins_data/volumes/paseo/home/.agent-skills-data/env/credentials.env`）维护上游 Key | **无需新造密钥仓库；直接复用 AO 既有 `infra/injection.py`（`acpxEnv` 变量名引用 + `resolve_secret`）** | AO **已经**具备该设计（`codex.py`/`acpx.py`/`advisor.py` 均已复用），当前唯一缺口是 `acp_http.py` 尚未调用 `resolve_env_injection()`。通道 Token 放此文件（必需）；高频临时注入的常用上游 Key 可按需放此文件（`0600`、不入库）；远端托管的 Key 继续留在远端 `agents-hub`/`ai-gateway` Vault，不强制复制 |
| 问题 3：远程 ACP 三态凭据注入模式 | **可行且最小改动；新增互斥的 `credentialMode`（`ephemeral` \| `remote-default` \| `remote-profile`），默认 `remote-default`，失败 fail-closed** | 未来每新增一种 `acp-http` 服务，AO 只需新增一条「端点 + 通道 `authEnv` + `credentialMode`」Profile：`ephemeral` 复用 `resolve_env_injection()` 注入 `acpxEnv`（服务端 `plugins/acp-http` 已就绪）；`remote-default` 走远端默认配置；`remote-profile` 只传具名 Provider ID，由服务端向 `agents-hub` 解析（禁传任意路径或明文 Key） |
| 并发与审计边界 | **按请求独立 `cmd.Env` + 双向脱敏；审计只记录 `credentialMode`、`remoteProfile`（仅名称）与 `envKeys`（仅键名）** | 严禁污染 `os.Setenv` 或共享 `~/.claude` 配置；`ephemeralEnv` 仅限 HTTPS Ingress 或回环/SSH 隧道传输 |
| 长期目标态 | **优先结合 `ai-gateway` 虚拟 Client Key（远端零真实上游 Key）** | 真实上游 Key 集中托管在 `ai-gateway` AES-GCM Vault，支持细粒度限流与随时吊销 |

---

## 1. 调研边界与既有事实（源码核实）

### 1.1 调研边界（外部技能目录不可读）

- 外部路径 `/data/lwt/.agents/skills/agent-orchestration` 在当前沙箱内读取被环境策略拒绝（命令需额外审批），**本次未读取其任何源码、未引用其文件行号**。
- 因此本文关于 `agent-orchestration` 的客户端行为、`skilldata/env/credentials.env`、Profile/Task 字段命名均作为**契约提案**给出，不声称其现状；落地前须在可读环境下与实际 `acp_http.py` 适配器逐项对齐（见 §9 待确认项）。
- 本仓库内所有路径与行号均已核实。

### 1.2 已落地且可复用的仓库事实

| 能力 | 源码证据 | 对本文设计的意义 |
| :--- | :--- | :--- |
| 一键远程 ACP 启用脚本 | `scripts/setup-remote-acp.mjs:1-18`（流程说明）、`:52-83`（参数解析）、`:221-278`（agents-hub 查询/安装）、`:280-296`（SSH 定位二进制）、`:298-320`（启动 acp-http）、`:322-360`（配置合并/写入）、`:362-381`（SSH 只读读取 `secrets.json`，不回显）、`:383-432`（`.agent` 分节幂等写入 `0600`）、`:434-485`（4 项鉴权探针）、`:508-572`（`--dry-run` 纯计划）、`:625-656`（脱敏 JSON 报告） | 这是 LWT 侧“安装/配置/验收”的单一事实源；AO 扩展不应复制其中任何网络/SSH/凭据逻辑 |
| 临时环境变量白名单与校验 | `plugins/acp-http/internal/backend/ephemeral.go:31-48`（`EphemeralEnvWhitelist`，含 5 个模型/子代理变量与 `CLAUDE_CODE_CONTEXT_WINDOW`）、`:71-105`（白名单/控制字符/大小/`*_BASE_URL` 校验与 secret 收集）、`:107-136`（仅 `https` 或回环 `http`）、`:140-164`（`BuildChildEnv` 复制并剔除内部键 `LWT_INTERNAL_SECRET`/`LWT_ACP_TOKEN`/`LWT_STATE_DIR`，`:62-66`） | `remote-profile` 解析出的凭据应复用同一校验与 `BuildChildEnv` 路径，避免形成第二套注入实现 |
| 临时隔离配置目录 | `plugins/acp-http/internal/backend/ephemeral.go:56-60`（仅允许 `settings.json`/`config.toml`/`claude.json`）、`:170-247`（拒绝 OAuth/refresh token `:187-192`；`0700` 临时目录 + `0600` 文件 + 幂等清理 `:209-244`；按 `claude`/`codex`/其他映射 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`HOME`） | 并发隔离与“不污染共享配置”的现成机制 |
| 请求处理与三态当前实现 | `plugins/acp-http/internal/server/server.go:339-352`（仅解码 `cwd/agent/mode/sessionId/ephemeralEnv/acpxEnv/ephemeralConfig/prompt`，**无 `credentialMode`/`remoteProfile`**）、`:409-424`（合并别名并拒绝冲突值）、`:433-441`（传输安全，Ingress 需 `X-Forwarded-Proto != http` 或回环）、`:442-445`（后端能力 fail-closed）、`:446-449`（`ephemeralConfigEnabled` 开关）、`:450-464`（`maxConcurrentEphemeral` 背压）、`:466-504`（校验、临时目录、子进程环境）、`:527-533`（动态 secret + 插件 Bearer + 内部密钥脱敏列表）、`:537-590`（SSE 出口脱敏）、`:592-638`（非流式出口脱敏） | `ephemeral` 已闭环；`remote-default` 即“无凭据字段”的现有行为；`remote-profile` 为新增缺口 |
| 审计字段 | `plugins/acp-http/internal/model/types.go:72-83`（`AuditEvent` 已含 `EnvKeys`、`CredentialMode`、`EphemeralIsolated`；无 `RemoteProfile`）、`server.go:563-576`、`:610-621`（成功/失败均记录） | 扩展审计只需增加“名称”字段，严禁值字段 |
| 能力与配置模型 | `plugins/acp-http/internal/model/types.go:6-42`（`AgentConfig`/`Config` 均无密钥字段，`EphemeralConfigEnabled`/`MaxConcurrentEphemeral` 已有）、`server.go:183-184`（能力探测返回 `ephemeralEnv`/`ephemeralConfig`） | 可在能力探测中增加 `credentialModes` 与 `remoteProfileResolution` 标志，便于 AO 做兼容降级 |
| 鉴权链路 | `plugins/acp-http/plugin.json:42-53`（`/acp` 使用 `plugin_bearer`）、`src/LinuxWebTool.WebHost/Features/Plugins/Ingress/IngressAuthStrategies.cs:211-220`（`PluginBearerAuthStrategy`）、`:333`（注册）、`PluginOutboundHeaderPolicy.cs:20-34`（`plugin_bearer` 不注入内部密钥）、`ApiKeyMiddleware.cs:298`（仅 `Bearer lwt_live_`）、`server.go:93-110`（`rpcAuthorized`：内部密钥或插件 `secrets.json` Bearer） | 通道鉴权 Token 与上游模型 Key 是两类不同凭据，三态模式都必须先过通道鉴权 |
| 契约门禁 | `scripts/check-acp-ingress-contracts.mjs`（ ingress 契约、`CheckEphemeralEnvParity` 对齐 `ClaudeManagedEnvKeys`、脱敏契约 3 组检查；测试见 `tests/frontend/acp-remote-contracts.test.mjs`） | 新增三态字段时应扩展门禁与回归，而非新建平行校验 |
| `agents-hub` Provider 模型 | `plugins/agents-hub/internal/provider/provider.go:34-63`（`Profile`：`id/label/kind/baseUrl/model/smallModel/contextWindow/agents/keyEnv`）、`:345-353`（`ClaudeManagedEnvKeys` 单一事实源）、`plugins/agents-hub/internal/hub/providers.go:23-56`（`ProviderView` 仅含非密钥字段 + `hasKey`，`GET /providers` 不回显 Key）、`:137-155`（`ProviderUpsertRequest` 仅写入时带 `apiKey`）、`plugins/agents-hub/internal/store/store.go:273-342`（`provider-secrets.json` 按 Provider ID 存 Key，`0600`、原子写） | 天然适合作为 `remote-profile` 的服务端具名凭据来源；但需新增“供其他插件按名解析”的内部接口，且要评估其“明文落盘 0600”与 `ai-gateway` 加密 Vault 的差异 |
| `agents-hub` 隔离环境模式 | `plugins/agents-hub/internal/hub/accounts.go:1309-1322`（`accountLoginEnv`：claude→`CLAUDE_CONFIG_DIR`、codex→`CODEX_HOME`、cmdc/agy→独立 `HOME`）、`account_status.go:567-606`（`buildIsolatedCLIEnv` 最小环境白名单 + PATH/代理/CA） | `remote-profile` 如需 P1 隔离，可复用同一映射 |
| `agents-hub` 账号 OAuth | `accounts.go:1309+`、登录态独立 staging 目录与账号快照机制（`provider-secrets.json` 之外） | 远端 OAuth 登录态应在远端 `agents-hub` 内登录/维护，不跨机复制 |
| `ai-gateway` Vault / Client Key | `plugins/ai-gateway/internal/store/vault.go:25-123`（AES-256-GCM 加密渠道 Key）、`plugins/ai-gateway/internal/store/store.go:606-636`（`CreateClient`：生成明文仅返回一次、存 `KeyHash`、可设 `allowedAliases`/`allowedProtocols`/`rpm`）、`:638-655`（`RevokeClient`） | 目标态：远端只持虚拟/可吊销 Client Key，真实上游 Key 不出网关 |
| 宿主插件互通 | `plugins/agents-hub/internal/interop/client.go`（宿主透明互通网关客户端）、`src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginHostBrokerEndpoints.cs:54-81`（受控宿主代理端点） | `remote-profile` 的服务端解析可考虑复用宿主互通/受控内部端点，避免跨插件直读卷文件 |

### 1.3 当前实现与三态目标的差距（观察 vs 推断）

**已观察事实**：

1. `acp-http` 目前只识别 `ephemeralEnv`/`acpxEnv`/`ephemeralConfig`；未携带这些字段时 `childEnv` 为 `nil`，子进程继承插件进程环境（`server.go:426-504`、`cli_direct.go:120-121`、`stdio_acp.go:40-41`），即当前“隐式 remote-default”。
2. `acp-http` 审计中 `credentialMode` 仅在 `ephemeral` 路径被赋值为 `"ephemeral"`（`server.go:479,499-501`），默认路径为空字符串；无 `remoteProfile` 字段。
3. 没有任何代码把请求体中的“另存/已有 Provider 名称”解析为凭据；`acp-http` 与 `agents-hub` 无直接调用关系（`agents-hub` 的 `GET /providers` 仅返回 `ProviderView`，不含 Key）。
4. `agent-orchestration` 侧字段现状未知（外部目录不可读），因此以下字段名为**建议契约**。

**推断/待验证**：

- `remote-profile` 若采用“服务端向 `agents-hub` 解析”，需要 `agents-hub` 新增仅回环/内部鉴权的解析端点（或经宿主互通通道），并明确是否返回明文 Key 给 `acp-http` 内存；该接口当前不存在。
- `claude`/`codex`/`agy` 在子进程环境与共享 `~/.claude` 配置并存时的优先级与并发缓存写入行为，仍需在目标节点实测（既往文档 `docs/acp-http-ephemeral-credential-injection-feasibility-and-architecture-plan.md:287` 已列为待验证）。

---

## 2. 问题 1：agent-orchestration 是否需要可选可插拔的 LWT 前置安装扩展

### 2.1 两种职责归属对比

| 方案 | 内容 | 优点 | 风险 |
| :--- | :--- | :--- | :--- |
| **方案 A：仅 LWT 仓库自持 `scripts/setup-remote-acp.mjs`**（现状） | AO 不感知 LWT；由 LWT 侧文档与脚本完成接入 | 零跨项目耦合；凭据与拓扑只留在 LWT；升级互不影响；脚本已含 `--dry-run`、探针、幂等与脱敏 | AO 调用方需要自行发现“该目标环境如何接入”；跨项目使用体验依赖人工查文档 |
| **方案 B：AO 内置硬编码的 LWT 插件/扩展** | AO 直接实现登录、SSH、插件 REST、`secrets.json` 读取与 `.agent` 写入 | 一键体验好 | 双向版本强耦合；通用技能被 LWT 私有拓扑（节点号、容器名、端口、`/plugins/acp-http/...`）污染；两套实现必然漂移；凭据处理面扩大；违反了 AO 作为跨项目通用技能的可移植性 |
| **方案 C（推荐）：AO 可选、默认关闭的薄适配器/清单，委托目标仓库声明脚本** | AO 通过“可选扩展声明/能力发现”探测目标仓库是否提供 `setup-remote-acp`（如仓库清单或脚本 `--help`/`--dry-run` 契约）；先只读 `doctor`，用户显式确认后才以子进程方式委托执行，并仅消费脚本输出的脱敏 JSON 报告 | 单一实现源仍在 LWT；AO 不接触凭据与 SSH 细节；无扩展时平滑降级为“请手工运行仓库脚本”；版本通过报告 schema 解耦 | 需要约定脚本 CLI 与 JSON 报告 schema/版本；需要并发锁与权限边界 |

**推荐方案 C**，核心原则：

1. **单一事实源**：安装、SSH 定位、插件配置、`.agent` 写入、探针验收继续由 `scripts/setup-remote-acp.mjs` 实现；AO 扩展不复制其中任何逻辑。
2. **依赖方向单向**：AO → 目标仓库声明的 setup 脚本（子进程调用）；LWT 不依赖 AO，也不在 `acp-http` 中引入 AO 专用协议之外的分支。
3. **可选扩展清单（opt-in manifest）**：目标仓库（或 AO 侧本地扩展目录）声明形如 `adapter: lwt-acp`、`setupScript: scripts/setup-remote-acp.mjs`、`contractVersion: 1`、`capabilities: ["dry-run", "probe", "json-report"]`；AO 启动/调用时只在用户启用该扩展后加载。缺失扩展时保持通用行为。
4. **只读 doctor 优先**：`doctor` 只做文件存在性、脚本 `--help`/`--dry-run`（纯本地，`setup-remote-acp.mjs:508-572` 已保证零网络/零写入）与本地配置完整性检查；不登录、不 SSH、不写远端。
5. **显式确认后执行**：任何写操作（`allowWrites`、安装 Agent、PUT 配置、写 `.agent`）必须由用户显式确认（如 `confirm: true` / 交互确认），默认关闭；在非交互/CI 环境默认拒绝写操作。
6. **不把节点与凭据带进 AO 主配置**：AO 扩展配置只保存非敏感引用（目标环境名、节点标识、`authEnv` 名称、脚本路径），不保存 `WEB_ADMIN_PASSWORD`、SSH 口令/私钥、`lwt_acp_*` Token、上游 API Key。
7. **结构化输出与降级**：扩展只解析脚本 stdout JSON（`ok`、`agentEnvMode`、`probe.cases`、`logs` 已脱敏，`setup-remote-acp.mjs:625-656`）；对未知字段宽容、对 `contractVersion` 不兼容显式报错并降级为手工提示。

### 2.2 并发、权限与安全边界

- **并发**：同一目标节点同一时间只允许一个安装/配置任务。建议在 AO 侧使用按 `targetEnv + node + agent` 命名的互斥锁/租约（例如本地锁文件或编排器任务锁），并在 LWT 脚本侧保持幂等（`.agent` 分节 `upsertAcpSection` 已幂等：`setup-remote-acp.mjs:394-423`）；锁只防并发重复执行，不承担鉴权。
- **最小权限**：扩展调用脚本时继承最小环境，不向子进程泄漏 AO 自身持有的上游模型 Key（只传入执行脚本所需的环境变量名/文件路径，凭据由脚本自行读取 `env/` 文件）；子进程 stdout/stderr 仅作为数据记录，日志统一二次脱敏（`lwt_acp_*`/`lwt_live_*`）。
- **远端写入红线**：默认禁止自动写远端节点（不自动触发 `agents-hub` 安装、不自动 `PUT` 插件配置、不自动重启插件）；用户明确确认后才执行，且失败不自动重试写操作。
- **凭据隔离**：AO 主配置/扩展清单不承载凭据；凭据归属见 §3。安装产物 `.agent` 由 LWT 脚本以 `0600` 写入并保留既有键（`setup-remote-acp.mjs:425-432`）。
- **审计**：扩展记录调用意图（目标、动作、dry-run/execute、结果码），不记录任何 Token/密码明文或脚本回传的 `bodyPreview` 中的潜在敏感内容。

---

## 3. 问题 2：`agent-orchestration` 是否应在 `skilldata/env/credentials.env` 维护上游 Key

### 3.1 先区分三类凭据（生命周期与归属完全不同）

| 类别 | 示例（占位符） | 生命周期 | 归属/唯一落点 | 是否适合集中在 AO `skilldata/env` |
| :--- | :--- | :--- | :--- | :--- |
| ① 通道鉴权 Token | `LWT_PROD71_ACP_TOKEN`、`LWT_PROD77_ACP_TOKEN`（`lwt_acp_*`） | 随 `acp-http` 插件实例轮换；调用方必须每次持有 | LWT 节点 `.agent` 文件（`setup-remote-acp.mjs:383-391`），来源为容器 `secrets.json` | **不适合**跨项目集中；AO 只需按 `authEnv` 名称引用并确保调用进程可读对应值 |
| ② 上游模型 API Key / 订阅 Key | `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`OPENAI_API_KEY`、`GEMINI_API_KEY` | 按 Provider/账号轮换，可能按任务选择不同 Key | 短期：本机密钥源或远端 `agents-hub` 具名 Provider / `ai-gateway` Vault；目标态：仅网关 Vault | **仅作为可选本机过渡，不作为共享事实源**；绝不能入 AO 仓库/配置/日志 |
| ③ 远端 OAuth 登录态 | `.credentials.json`、refresh token、`auth.json`、onboarding 元数据 | 随登录/刷新轮换，刷新会回写磁盘 | 远端容器内 `agents-hub` 账号体系（staging/快照登录） | **禁止**跨机复制；`acp-http` 已显式拒绝 `.credentials.json` 与 `refresh_token`（`ephemeral.go:187-192`） |

**关键区分**：通道鉴权用于“谁可以调用远端 ACP”，上游模型 Key 用于“远端 Agent 以谁的身份调用模型”。二者不可混用，也不应共用同一个存储/命名空间。

### 3.2 四种托管方案对比

| 方案 | 描述 | 多设备同步 | 泄露爆炸半径 | 轮换成本 | 与 `agents-hub`/`ai-gateway` 关系 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **A. `skilldata/env/credentials.env` 集中托管** | AO 技能数据目录内维护单一 env 文件，按 provider/profile 命名引用 | 若该目录随技能/Git/云盘同步，则凭据扩散到所有设备与备份；需强制 `0600`、gitignore、权限审计 | 大：单一文件包含多上游 Key + 通道 Token，任一宿主/备份泄露全量失守 | 每处副本都要手工同步；轮换易残留旧值 | 与 `agents-hub`（`provider-secrets.json`）和 `ai-gateway` Vault 形成第三份凭据副本，易冲突 | **仅降级为可选本机过渡**：仅单机、`0600`、明确不纳入任何同步/仓库/打包；不作为默认或推荐主方案 |
| **B. 复用 OS 环境变量 / Vault / 密钥管理器** | 调用进程从系统环境、1Password/Doppler/Vault 等按名称注入；AO 只保存“引用名” | 由密钥管理器统一同步/授权，可按设备/用户签发 | 小到中：可按用户/设备最小权限，支持短期令牌 | 集中轮换、即时生效 | 与 CI runner secrets 模式一致；不与 `agents-hub` 持久化配置冲突 | **推荐用于通道 Token 与过渡期上游 Key 注入口** |
| **C. 复用 LWT `ai-gateway` 虚拟 Client Key（远端零真实上游 Key）** | 远端 `ephemeral`/`remote-profile` 仅注入网关 Client Key + `ANTHROPIC_BASE_URL` 等；真实 Key 只在 `ai-gateway` 加密 Vault | 虚拟 Key 可按调用方签发，独立吊销 | 最小：泄露的是可吊销、可限流、可限模型/协议的虚拟 Key；真实 Key 不出网关 | 网关侧集中轮换真实 Key；客户端无需改 | 直接复用 `vault.go:25-123`、`store.go:606-655`；与 `agents-hub` Provider 互不冲突（可把 `agents-hub` Provider 指向网关） | **目标态首选**；`docs/acp-http-remote-agent-enablement-playbook.md§4` 的“根因 C”已给出现有网关启用前置条件 |
| **D. 任务发起时临时注入（stdin/env，不落盘）** | AO 在发起 `session/prompt` 时从本机密钥源解析引用，构造 `ephemeralEnv` 放入请求体，服务端只进子进程环境、不落盘 | 无需同步文件 | 中：随请求体经 HTTPS/回环传输；服务端按请求隔离与脱敏 | 改密钥源即可 | 即现有 P0 `ephemeral` 通道（`server.go:409-504`） | **推荐作为过渡期与临时任务的组合项**（与 B 组合）；不适合长期多人共享同一高价值 Key |

### 3.3 推荐组合（明确）

1. **通道鉴权 Token**：由本机密钥源/OS 环境变量按 `authEnv` 名称注入（方案 B）；值仍以目标节点 `.agent`（LWT 侧）为准，AO 不另存一份。
2. **上游模型凭据**：
   - 目标态：方案 C（`ai-gateway` 虚拟 Key，远端零真实 Key）。
   - 过渡态：方案 D（任务级临时 `ephemeral`，引用本机密钥源）+ `remote-profile`（复用远端 `agents-hub` 已保存的具名 Provider）；不要在 AO 内复制 `agents-hub` 已托管的 Key。
   - 禁止：把上游 Key 写入 AO 仓库、Profile 明文、日志、审计、命令行参数；禁止跨机复制 OAuth 登录态。
3. **`skilldata/env/credentials.env` 的定位**：如已有该文件，仅允许作为**单机可选的本地引用载体**，必须满足：`0600`、不入版本库/技能包/同步盘、不存通道 Token 与 OAuth、不存真实上游 Key 的长期副本（优先存“引用”如 `keyring://...`/`env://...` 或在读取端由密钥管理器注入）；文件存在与否不影响三态模式语义（不注入不存在的变量，缺失即 fail-closed）。
4. **避免重复建设**：远端具名 Provider 凭据只由 `agents-hub` 维护（`provider-secrets.json`）；网关渠道 Key 只由 `ai-gateway` Vault 维护；AO 只维护“引用名/模式选择”，不维护第三份密钥库。若需本机便捷缓存，明确标记为用户个体、不进共享配置，并优先考虑由密钥管理器同步。

---

## 4. 问题 3：远程 ACP 三态凭据注入模式（`ephemeral` / `remote-default` / `remote-profile`）

### 4.1 模式定义

| 模式 | 含义 | 凭据来源 | 客户端是否发送密钥 | 服务端是否注入子进程 env | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ephemeral` | 单次请求临时注入（现有 P0+P1） | 调用方本机密钥源（经 `ephemeralEnv`/`ephemeralConfig` 传入；或客户端按引用解析后填入） | 是（仅白名单键；传输必须 HTTPS Ingress 或回环/SSH 隧道） | 是（独立 `cmd.Env`；可选临时 ConfigDir） | 临时任务、过渡期、按任务切换 Key |
| `remote-default`（默认） | 不携带任何请求级凭据，沿用远端插件进程/已配置的默认环境与 `agents-hub` 已激活配置 | 远端节点自身环境/配置/OAuth | 否 | 否（保持现有继承行为） | 远端已完成登录/配置、无需按请求切换 |
| `remote-profile` | 客户端只指定远端具名凭据 Profile（如 `agents-hub` Provider ID）；服务端按名解析并注入 | 远端 `agents-hub` 已保存的具名 Provider（或服务端白名单内映射） | 否（只传名称） | 是（仅白名单键，复用 `ValidateEphemeralEnv`/`BuildChildEnv`） | 多 Provider/多账号切换且不希望真实 Key 离开远端；配合 `ai-gateway` 虚拟 Key 最佳 |

### 4.2 字段契约与优先级（草案，待与 AO 实际适配器对齐）

**Profile 级（AO 配置，`acp-http` Profile）**：

```json
{
  "adapter": "acp-http",
  "endpointUrl": "https://<lwt-host>/plugins/acp-http/acp",
  "remoteCwd": "/data/lwt/works/example-repo",
  "remoteAgent": "claude",
  "authEnv": "LWT_PROD77_ACP_TOKEN",
  "credentialMode": "remote-default",
  "remoteProfile": "",
  "ephemeralEnvFrom": {
    "ANTHROPIC_AUTH_TOKEN": "AO_ANTHROPIC_TOKEN",
    "ANTHROPIC_BASE_URL": "AO_ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL": "AO_ANTHROPIC_MODEL"
  },
  "ephemeralConfig": { "isolate": false },
  "allowTaskCredentialOverride": false
}
```

**Task 级（单次任务覆盖）**：

```json
{
  "credentialMode": "remote-profile",
  "remoteProfile": "claude-gateway-prod",
  "ephemeralEnvFrom": {},
  "ephemeralConfig": null
}
```

**语义与优先级**：

1. **默认值**：未声明 `credentialMode` 时等价于 `remote-default`（与现有实现完全兼容，不发送任何凭据字段）。
2. **优先级**：Task 级 > Profile 级 > 默认 `remote-default`。
3. **覆盖护栏**：
   - Task 级仅在 `allowTaskCredentialOverride=true` 时允许覆盖 Profile 级的 `credentialMode` 或 `remoteProfile`；否则 Task 声明不同模式/不同 Profile 时客户端 **fail-closed**（本地报错，不发起请求）。
   - `ephemeralEnvFrom` 只是“引用名 → 本地环境变量名”的映射，**不得**在 Profile/Task 中直接写明文值；若检测到值形似明文（如 `sk-` 前缀或与引用名相同却不是环境变量名），客户端应拒绝并提示。
   - 模式互斥：`ephemeral` 必须至少提供 `ephemeralEnvFrom` 解析结果或 `ephemeralConfig.files`；`remote-profile` 必须提供非空 `remoteProfile` 名称，且不得同时携带 `ephemeralEnv`/`acpxEnv`/`ephemeralConfig`；`remote-default` 不得携带上述任何字段。冲突时客户端拒绝；服务端同样拒绝（双端 fail-closed）。
4. **`remoteProfile` 命名约束**：仅允许 Provider ID 形态（如 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`），不接受绝对/相对路径、URL、`..`、空格、控制字符；绝不接受“文件路径”或“内联配置”。

### 4.3 客户端（`acp_http.py` / AO 适配器）行为

| 模式 | 请求体发送 | 不发送 | 缺失凭据时 |
| :--- | :--- | :--- | :--- |
| `ephemeral` | `params.ephemeralEnv`（由 `ephemeralEnvFrom` 引用在本地解析后的白名单键值；或请求级显式映射）；可选 `params.ephemeralConfig`；建议附带 `params.credentialMode: "ephemeral"` 以显式审计 | 引用名本身、本地密钥源路径、OAuth 文件内容、非白名单变量、URL query 中的任何凭据 | **fail-closed**：任一被引用变量缺失/为空、`*_BASE_URL` 非 `https`（回环例外由服务端判定）、或值含 `\0\r\n` → 本地报错，不发请求，不打印值 |
| `remote-default` | 仅标准参数（`cwd/agent/mode/sessionId/prompt`），建议附带 `params.credentialMode: "remote-default"`（可选） | `ephemeralEnv`/`acpxEnv`/`ephemeralConfig`/`remoteProfile` 的任何值 | 本地无凭据要求；仍必须提供通道鉴权 `Authorization: Bearer <authEnv 对应值>`；缺失通道 Token 直接失败（不发起无鉴权请求） |
| `remote-profile` | 仅 `params.credentialMode: "remote-profile"` + `params.remoteProfile: "<name>"` | 任何 Key/Token/BaseURL/文件路径/环境变量值 | `remoteProfile` 为空/格式非法 → 本地 fail-closed；服务端解析失败（不存在、无 Key、Agent 不匹配、服务不可用）→ 服务端返回明确 JSON-RPC 错误，客户端不自动回退到 `remote-default` 或本地凭据（禁止静默降级） |

**传输与日志要求（客户端）**：

- 所有模式都先校验 `endpointUrl`：`https://` 或回环/隧道；`ephemeral` 额外依赖服务端传输安全校验（`server.go:433-441`）。
- 客户端日志/错误消息对解析后的所有 secret 值注册脱敏（类似服务端 `secretValues`），且不记录请求体原文；通道 Token 与上游 Key 分别脱敏。

### 4.4 服务端（`plugins/acp-http`）行为

#### 4.4.1 请求解析与校验（新增字段）

在 `handleSessionPrompt` 参数结构中新增（当前位于 `server.go:339-352`）：

```json
{
  "credentialMode": "ephemeral | remote-default | remote-profile",
  "remoteProfile": "<provider-id-name>"
}
```

校验顺序建议：

1. **模式规范化与互斥**：
   - 缺省：若携带 `ephemeralEnv`/`acpxEnv`/`ephemeralConfig` 则按 `ephemeral`（兼容旧客户端）；否则 `remote-default`。
   - 若显式 `credentialMode` 与携带字段冲突（例如 `remote-default` + `ephemeralEnv`，或 `remote-profile` + `ephemeralEnv`）→ `-32602`。
   - 非法枚举值 → `-32602`。
2. **通道鉴权不变**：三种模式都先经过 `rpcAuthorized`（`server.go:93-110`）；通道 Token 与模式无耦合。
3. **传输安全**：`ephemeral` 与 `remote-profile` 都要求 `(isIngress && X-Forwarded-Proto != http) || isLoopback`（复用 `server.go:433-441` 逻辑），否则 `-32010`；`remote-default` 不新增该限制（保持现有行为）。
4. **后端能力**：`ephemeral` 与 `remote-profile` 都要求 `adapter.SupportsEphemeralEnv()`（`strategy.go:39`、`cli_direct.go:24`、`stdio_acp.go:24`），否则 `-32011`；`stdio-acp` 禁止携带凭据注入。
5. **背压**：`maxConcurrentEphemeral` 计数覆盖 `ephemeral` **与** `remote-profile`（两者都会构造请求级凭据 env），防止并发解析/注入击穿（当前仅覆盖 ephemeral：`server.go:450-464`）。
6. **`ephemeralConfig.isolate`**：仅 `ephemeral` 允许客户端请求；`remote-profile` 的隔离策略由服务端配置决定（默认关闭，P1 可对 `remote-profile` 服务端强制 isolate），客户端不得通过 `remote-profile` 传递 `ephemeralConfig`。

#### 4.4.2 `remote-profile` 服务端安全解析（关键设计）

**禁止**：

- 接受客户端传入的文件路径、`settings.json` 内容、任意环境变量来源、Provider ID 以外的自由文本；
- 跨插件直接读取 `agents-hub` 卷内文件（形成私有耦合与权限扩散；`agents-hub` 的 Key 存在 `provider-secrets.json`，`plugins/agents-hub/internal/hub/providers.go:23-56` 明确 `GET /providers` 不返回 Key）；
- 把解析出的 Key 写入任何共享配置/磁盘。

**推荐解析路径（P1）**：

1. 服务端维护“远程 Profile 解析器”接口，首选通过 **宿主受控内部通道** 或 **`agents-hub` 新增的内部解析端点**按名称查询：
   - 请求输入仅为 `{ providerId: "<name>", agent: "<kind>" }`；
   - `agents-hub` 校验 Provider 存在、`hasKey`、Provider 归属 Agent 与 `acp-http` 请求的 Agent `kind` 匹配（`provider.Profile.Agents` 约束，见 `providers.go:42-56`）；
   - 返回 `{ baseUrl, model, smallModel, contextWindow, keyEnv, apiKey }` 仅在受控通道/回环内传输；**`acp-http` 不缓存、不落盘**；
   - 内部端点必须使用插件间鉴权（如平台注入的内部头/宿主互通，参考 `PluginHostBrokerEndpoints.cs` 与 `agents-hub/internal/hub/server.go` 的 `X-LWT-Internal-Secret` 校验模式），且仅监听回环，不暴露到普通 `/plugins/agents-hub/` 控制面；若平台现有 `plugin_bearer` 语义不注入内部密钥（`PluginOutboundHeaderPolicy.cs:29`），需为该内部调用单独设计鉴权通道，不能复用外部 `/acp` 路由的鉴权假设。
2. `acp-http` 将解析结果**映射为白名单 env**（仅协议族所需键，复用 `EphemeralEnvWhitelist` 与 `ValidateEphemeralEnv`，`ephemeral.go:31-105`）：
   - Anthropic：`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`（或 `ANTHROPIC_API_KEY`，与 `agents-hub` `renderClaude` 语义对齐：设置 `ANTHROPIC_AUTH_TOKEN` 时删除 `ANTHROPIC_API_KEY`，见 `provider.go:357-372` 附近）、`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_OPUS_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_HAIKU_MODEL`、`ANTHROPIC_DEFAULT_FABLE_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`、`CLAUDE_CODE_CONTEXT_WINDOW`（与 `ClaudeManagedEnvKeys` 对齐，`provider.go:345-353`）。
   - OpenAI/Gemini 协议族按白名单映射；未知字段忽略或拒绝，不注入任意键。
3. 通过现有 `BuildChildEnv(os.Environ(), overrides)` 构造独立 `cmd.Env`，并注册动态 secret 脱敏列表（`server.go:527-533`）；不写 `os.Setenv`，不触碰共享 `~/.claude/settings.json`。
4. **可选回退**：若 P1 尚未实现 `agents-hub` 内部解析端点，可先在服务端配置中声明静态“具名 Profile 环境映射”（仍只接受名称，不接受客户端路径/值；服务端配置本身不含明文 Key，而是引用插件进程环境变量名）。但这只是过渡，不推荐长期维护第二套 Provider 清单；目标仍是 `agents-hub` 具名 Provider 或 `ai-gateway` Client Key。

**并发与交叉影响**：

- **环境变量层**：每个请求独立 `PromptRequest.Env`（`strategy.go:19`），`cli_direct.go:116-128` 与 `stdio_acp.go:36-55` 每次请求新建 `exec.CommandContext` 并设置 `cmd.Env`，不使用进程级 `os.Setenv`；并发 `remote-profile` A 与 `ephemeral` B、`remote-default` C 互不串扰。
- **共享状态层（残留风险）**：CLI 仍可能读写共享 `~/.claude`、`~/.codex`（会话/缓存/onboarding/统计）。若并发请求使用不同 Profile/账号，共享目录中的缓存元数据可能交叉污染，或某 CLI 把 token 写入本地缓存。缓解：
  - P0/P1：文档明确风险；默认不修改共享配置；
  - P1：为 `remote-profile` 提供**服务端强制**的 `ephemeralConfig.isolate`（`0700` 临时目录 + `0600` 预置最小配置 + `defer` 清理），映射规则复用 `accountLoginEnv`（`accounts.go:1309-1322`）与 `buildIsolatedCLIEnv`（`account_status.go:567-606`）；
  - 禁止在 `remote-default` 请求中并发触发 `agents-hub` 的账号/Provider 切换（切配置是“持久化切换”语义，可能与请求级注入冲突）；`agents-hub` 的激活接口与 `acp-http` 的按请求注入属于不同层级，推荐后者不依赖前者。
- **限制**：`maxConcurrentEphemeral` 对 `remote-profile` 同样生效；`remote-profile` 内部解析调用应设短超时与失败计数，避免 `acp-http` 请求被上游插件阻塞（当前请求超时由 `RequestTimeoutSeconds` 控制，`server.go:506-508`）。

#### 4.4.3 审计与脱敏

扩展现有 `AuditEvent`（`plugins/acp-http/internal/model/types.go:72-83`）新增字段（**仅名称**）：

```go
RemoteProfile     string `json:"remoteProfile,omitempty"`     // 仅 Provider ID 名称
CredentialSource  string `json:"credentialSource,omitempty"`  // request-env | agents-hub-provider | remote-default
RemoteResolvedBy  string `json:"remoteResolvedBy,omitempty"`  // agents-hub / static-config / none
```

- 三种模式所有成功/失败审计都记录：`CredentialMode`（`ephemeral`/`remote-default`/`remote-profile`）、`RemoteProfile`（仅名称）、`EnvKeys`（仅键名列表，已脱敏排序）、`EphemeralIsolated`。
- **绝不记录**：任何 env 值、Provider 解析返回的 Key/BaseURL 原文、客户端 `ephemeralEnvFrom` 的引用值、`.agent` 文件内容。
- 错误消息、SSE chunk、聚合文本、stderr 全部经动态 `secretValues` 脱敏（`server.go:527-533, 561-566, 608-613`；`ephemeral.go:99-101` 已把非模型键加入 secret 列表；模型键与 `CLAUDE_CODE_CONTEXT_WINDOW` 不视为 secret）。
- 契约门禁扩展：`scripts/check-acp-ingress-contracts.mjs` 增加对 `credentialMode`/`remoteProfile` 校验、审计仅名称字段、`remoteProfile` 不接受路径的静态断言；`tests/frontend/acp-remote-contracts.test.mjs` 同步增加夹具负例。

### 4.5 最小 JSON-RPC 契约草案

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "session/prompt",
  "params": {
    "cwd": "/data/lwt/works/example-repo",
    "agent": "claude",
    "mode": "plan",
    "credentialMode": "remote-profile",
    "remoteProfile": "claude-gateway-prod",
    "prompt": [{ "type": "text", "text": "PONG" }]
  }
}
```

兼容与错误码：

| 情况 | 处理 | 错误码（建议） |
| :--- | :--- | :--- |
| 旧客户端仅带 `ephemeralEnv`/`acpxEnv`/`ephemeralConfig` | 视为 `ephemeral`，行为不变 | 现有 `-32602` / `-32010` / `-32011` / `-32012` / `-32013` / `-32014` |
| 无任何凭据字段 | 视为 `remote-default`，行为不变 | — |
| 非法 `credentialMode` 或字段组合冲突 | 拒绝 | `-32602` |
| `remoteProfile` 缺失/格式非法/含路径 | 拒绝（在服务端校验而非信任客户端） | `-32602` |
| `remote-profile` 在非 HTTPS 非回环传输 | 拒绝 | `-32010` |
| 后端不支持请求级 env（`stdio-acp`） | 拒绝 | `-32011` |
| 远端 Profile 不存在/无 Key/Agent 不匹配 | 拒绝，不静默回退 | 新增 `-32015 remote_profile_unavailable`（或复用 `-32602`，需与 AO 对齐） |
| 解析服务不可用/超时 | 拒绝 | 新增/复用 `-32015`，审计失败 |
| `credentialMode=ephemeral` 但 `ephemeralConfig` 含 OAuth | 拒绝 | 现有 `-32012` |

能力探测：`/api/v1/status`（或现有能力对象，`server.go:183-184`）增加：

```json
{
  "credentialModes": ["ephemeral", "remote-default", "remote-profile"],
  "remoteProfileResolution": "agents-hub"
}
```

AO 客户端据此降级：远端未声明 `remote-profile` 时，配置 `remote-profile` 直接报错，不发送请求。

---

## 5. 现有基础设施复用评估与业界方案对比

### 5.1 复用清单（仓库内）

| 资产 | 复用方式 | 需新增/注意 |
| :--- | :--- | :--- |
| `scripts/setup-remote-acp.mjs` | 继续作为 LWT 侧唯一安装/配置/探针脚本；AO 可选扩展只做 `--dry-run` 发现与显式委托 | 补充稳定的 `contractVersion`/机器可读能力声明（如 `--json-schema` 或在 `--dry-run` 输出加入 `contractVersion`），供 AO 判断兼容性；不把 LWT 私有细节搬进 AO |
| `plugins/acp-http`（`ephemeral.go`、`server.go`、`model/types.go`、`plugin.json`） | 复用白名单、`BuildChildEnv`、传输校验、并发限制、动态脱敏、审计结构；新增 `credentialMode`/`remoteProfile` 解析与审计字段 | 当前 `ephemeralConfig` 仅 `ephemeral` 路径；`remote-profile` 需要服务端解析器与内部调用鉴权；SSE/非流式脱敏已补齐（`server.go:531-533, 557-566, 595-613`） |
| `plugins/agents-hub`（`providers.go`、`accounts.go`、`account_status.go`、`store.go`、`provider/provider.go`） | 具名 Profile 的唯一凭据源；复用 `accountLoginEnv`/`buildIsolatedCLIEnv` 隔离映射与 `ClaudeManagedEnvKeys` 对齐；`provider-secrets.json` 已 `0600` 原子写 | 需新增“内部按名解析 Provider（含 Key）供受控插件调用”的端点/通道；需明确其明文落盘 0600 与 Vault 加密的差异；`GET /providers` 保持不回显 Key |
| `plugins/ai-gateway`（`vault.go`、`store.go`、协议代理） | 目标态虚拟 Client Key + BaseURL；真实 Key 仅存 Vault；Client Key 可吊销/限流/限模型 | 需在节点启用数据面与至少一个 active Client Key（既有经验书“根因 C”）；`acp-http` 当前不内置 ai-gateway 集成，仍通过 `ephemeral`/`remote-profile` 注入虚拟 Key 即可 |
| `scripts/check-acp-ingress-contracts.mjs` 与 `tests/frontend/acp-remote-contracts.test.mjs` | 扩展门禁覆盖三态字段与审计红线；保持现有 ingress/ephemeral parity/redaction 断言 | 新错误码与字段需纳入契约测试与文档 |
| `plugins/container-ssh` | 保持 `ssh -N -L` 隧道作为回环传输替代；不承担凭据分发 | 隧道仅承载通道鉴权与（过渡期）`ephemeral` 请求体 |

### 5.2 业界主流方案对比

| 方案/实践 | 机制 | 与三态 ACP 的映射 | 优点 | 局限/取舍 |
| :--- | :--- | :--- | :--- | :--- |
| Terraform Provider / Ansible 模块化插件 | 目标系统声明能力，编排器通过插件/Provider 调用，状态与凭据由目标系统管理；`plan`/`apply` 分离 | 对应“AO 可选扩展 + `doctor`(plan) + 显式执行(apply)”；安装逻辑留在目标仓库 | 职责清晰、可版本化、可按插件启用/禁用 | 需要稳定契约与能力协商；插件生态管理成本 |
| GitHub Actions / Buildkite Runner Secrets | secrets 由平台/运行器按名称注入到 job 环境，日志自动 mask；不写入仓库 | 对应方案 B（OS/密钥管理器按名注入）+ 服务端请求级环境隔离与脱敏 | 轮换集中、默认不落盘、日志脱敏成熟 | 依赖受控执行环境；短期静态 secret 仍有暴露面 |
| Vault / 1Password / Doppler `envFrom` 引用注入 | 配置只写引用（路径/键名），运行时由 Agent/侧车解析短期凭据；支持动态 secret | 对应 `ephemeralEnvFrom`（只写引用）+ `remote-profile`（远端引用解析）+ 长期 OIDC/STS | 最小权限、可审计、可短时效 | 需要额外基础设施与身份联邦；容器内需可达 |
| LiteLLM / Cloudflare AI Gateway / LWT `ai-gateway` 虚拟 Key | 客户端只持可吊销虚拟 Key，真实上游 Key 在网关 Vault，集中限流/审计/协议转换 | 对应 `ai-gateway` Client Key（`CreateClient`/`RevokeClient`）作为 `ephemeral`/`remote-profile` 注入值 | 远端零真实 Key、泄露半径最小、轮换无需改远端 | 网关成为关键路径；需配置别名/模型映射与数据面；延迟与可用性需治理 |
| 传统 `.env` / 挂载卷长期密钥 | 长期 Key 落盘或挂卷共享 | 不推荐作为目标态；仅对应 `remote-default` 下远端自持配置 | 简单 | 无法细粒度审计/按请求隔离；泄露半径大；轮换困难 |

---

## 6. 推荐决策与分阶段落地计划（P0 / P1 / P2）

### 6.1 决策结论（做 / 不做 / 分阶段）

| 决策项 | 结论 |
| :--- | :--- |
| AO 是否内置 LWT 硬编码扩展 | **不做** |
| AO 是否提供可选薄扩展/适配器 | **P2 做（可选、默认关闭、委托目标仓库脚本、只读 doctor 优先、显式确认写操作）**；P0 仅文档化契约 |
| AO 是否在 `skilldata/env/credentials.env` 集中维护上游 Key | **不做主方案**；仅允许单机可选本地引用载体（`0600`、不入库/不同步），默认推荐 OS/密钥管理器引用 + `ai-gateway` 虚拟 Key |
| 三态凭据模式 | **P0/P1 分阶段做**：先固化契约与兼容默认（`remote-default` = 现状）；`ephemeral` 保持现有；`remote-profile` 在 P1 通过 `agents-hub` 具名 Provider 解析落地 |
| `remote-profile` 接受客户端路径/内联值 | **严禁**；只接受 Provider ID 名称 |
| 远端 OAuth 跨机复制 | **不做**；远端 `agents-hub` 维护登录态 |
| 并发隔离 | P0 保持独立 `cmd.Env`；P1 对 `remote-profile` 提供/强制临时隔离配置目录选项 |

### 6.2 P0：契约文档化与兼容加固（最小可逆，无行为破坏）

1. **契约冻结**：确定 `credentialMode`/`remoteProfile`/`ephemeralEnvFrom` 字段名、枚举、错误码与审计字段；与 AO 实际 `acp_http.py` 对齐（外部目录可读环境）。
2. **服务端兼容解析**：`acp-http` 解析 `credentialMode`/`remoteProfile` 并做互斥校验；未携带字段完全走现有路径；`remote-default` 审计显式记录 `credentialMode: "remote-default"`（或保持空值并文档说明，需统一）。
3. **能力探测**：`/api/v1/status` 增加 `credentialModes`（`ephemeral`、`remote-default`）；`remote-profile` 暂不声明或声明为 `planned`，避免 AO 误调用。
4. **AO doctor（只读）**：可选扩展清单读取 + 目标仓库 `setup-remote-acp.mjs --help`/`--dry-run` 可用性检查；不写远端、不读取凭据值。
5. **文档与红线**：补充 `docs/`（本文）与既有经验书交叉链接；明确 `skilldata/env` 禁止存通道 Token/OAuth/长期真实 Key，若存在须 `0600` 且不被同步。
6. **门禁**：扩展 `scripts/check-acp-ingress-contracts.mjs` 的新字段/兼容性静态断言（`credentialMode` 枚举、禁止 `remoteProfile` 路径字符、审计字段仅名称）。

### 6.3 P1：`remote-profile` 安全解析、并发隔离与审计完善

1. **`agents-hub` 内部具名解析**：新增仅内部/回环可达的 Provider 解析接口（或复用宿主受控互通通道）：
   - 输入仅 `providerId` + `agentKind`；校验存在、`hasKey`、Agent 匹配；
   - 输出受控字段（Key/BaseURL/Model/ContextWindow/KeyEnv），不落日志、不返回给普通外部控制面；
   - 鉴权独立于外部 `plugin_bearer`（避免 `PluginOutboundHeaderPolicy.cs:29` 不注入内部密钥的语义冲突）。
2. **`acp-http` 解析器与注入**：
   - `remote-profile` 走同一 `ValidateEphemeralEnv`/`BuildChildEnv` 路径；
   - `maxConcurrentEphemeral` 覆盖 `ephemeral` + `remote-profile`；
   - 传输安全对 `remote-profile` 同样强制；
   - 解析超时/失败 fail-closed，无静默回退；
   - 可选服务端配置 `remoteProfileIsolation`：为 `remote-profile` 自动创建临时 ConfigDir（复用 `ephemeral.go:170-247`、`accounts.go:1309-1322`），防止共享 `~/.claude` 竞争。
3. **审计与脱敏**：新增 `remoteProfile`/`credentialSource`/`remoteResolvedBy`；确保 SSE/非流式/stderr/错误/审计全出口脱敏覆盖解析出的 Key；`mask` 规则覆盖网关虚拟 Key 前缀。
4. **客户端**：`acp_http.py` 实现三态发送逻辑、引用解析、fail-closed、本地脱敏；`remote-profile` 仅发送名称；禁止静默回退。
5. **测试矩阵**：
   - 三态字段互斥与非法组合拒绝；
   - `ephemeral` + `remote-profile` + `remote-default` 并发混合调用（stub adapter 回显 env 断言隔离）；
   - `remote-profile` 不存在/无 Key/Agent 不匹配/服务超时 fail-closed；
   - 非 HTTPS 非回环下 `remote-profile` 拒绝；
   - 审计仅名称/键名、无明文；SSE/聚合文本脱敏；
   - 旧客户端零回归（无字段路径）；
   - 契约门禁与前端/Go 单测纳入 `verify-fast`。

### 6.4 P2：AO 可选扩展落地与目标态（网关虚拟 Key + 短时凭据）

1. **AO 可选扩展/适配器**：
   - 扩展清单（`adapter: lwt-acp`、`setupScript`、`contractVersion`、能力声明）；
   - `doctor`（只读）→ 展示 `--dry-run` 计划 → 用户显式确认 → 委托执行；按目标锁互斥；继承最小环境；结构化解析 JSON 报告并脱敏；
   - 无扩展/版本不匹配时平滑降级为手工指引；默认关闭，禁止自动写远端。
2. **目标态凭据**：远端节点启用 `ai-gateway` 数据面，创建按调用方/任务限定的 Client Key（`allowedAliases`/`allowedProtocols`/`rpm`，`ai-gateway/internal/store/store.go:606-636`）；`ephemeral`/`remote-profile` 仅注入虚拟 Key + `ANTHROPIC_BASE_URL` 等；真实上游 Key 仅存 Vault（`vault.go:72-123`），定期轮换/吊销（`store.go:638-655`）。
3. **长期演进**：如需更高安全等级，接入 OIDC/STS/短时效 Token 或 Vault Agent；`remote-profile` 可逐步只保留 `ai-gateway` 具名 Profile，移除对静态上游 Key 的依赖。

### 6.5 回滚 / 隔离策略

- **回滚**：`credentialMode` 字段全部为可选；服务端对未知/未启用字段的旧客户端保持默认行为；若 `remote-profile` 不稳定，可仅通过能力探测不声明该模式实现“软下线”，或在服务端配置开关禁用解析器并返回明确错误；AO 侧可将 Profile 改回 `ephemeral` 或 `remote-default`，无需回滚安装脚本。
- **隔离**：`remote-profile` 解析失败/服务不可用绝不回退到默认凭据或本地 Key；`ephemeral` 与 `remote-profile` 使用独立请求级 env 与脱敏集合；临时目录请求结束清理；不修改共享 `~/.claude` 配置；通道 Token 与上游凭据分离存储/脱敏；AO 扩展失败不影响 LWT 侧已配置的 ACP 服务。
- **红线**：任何路径/版本都不得把明文 Key/Token/密码写入仓库、文档、AO 主配置、命令参数、审计或日志；不得跨机复制 OAuth；不得让 AO 自动写远端节点。

---

## 7. 风险与验收清单

### 7.1 风险清单

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| `remote-profile` 解析接口设计不当导致 Key 经 HTTP/日志泄露 | 凭据泄露 | 仅内部/回环受控通道、独立鉴权、短超时不缓存不落盘、动态脱敏、审计仅名称 |
| `agents-hub` Provider Key 为 `provider-secrets.json` 明文 0600（非加密） | 容器内文件读取风险 | 依赖容器最小权限与卷隔离；长期目标迁移到 `ai-gateway` 虚拟 Key/加密 Vault；不在 AO 复制第二份 |
| 并发请求共享 `~/.claude`/`~/.codex` 状态串扰 | 账号/缓存交叉污染或失败 | 请求级 env 隔离 + P1 临时 ConfigDir 隔离（`0700`/`0600`/清理）+ 限制并发 |
| 客户端与外部 AO 字段命名不一致（本次外部目录不可读） | 契约错配 | P0 先对齐实际 `acp_http.py`；服务端兼容别名（如现状 `acpxEnv`）与显式拒绝冲突值 |
| AO 扩展权限过大或并发重复执行安装脚本 | 远端状态抖动/误写 | 默认关闭、只读 doctor 优先、显式确认、互斥锁、脚本幂等、不自动重试写操作 |
| `skilldata/env` 被同步/打包/入库 | 多设备与备份扩散 | 强制 `0600`、gitignore/打包排除、敏感值引用化、禁止通道 Token/OAuth/长期真实 Key 落盘 |
| `idempotent` 清理依赖 `defer`，进程崩溃残留临时目录 | 磁盘残留凭据文件 | 临时目录位于受控 state 卷、启动/定期清理、权限 `0700`/`0600`；请求级 env 不落盘 |
| `stdio-acp` 后端或未来长驻会话复用 | 请求级 env 串扰 | 现有 `SupportsEphemeralEnv()=false` fail-closed；`remote-profile` 同样受能力门禁限制 |

### 7.2 验收清单

- [ ] P0：三态字段契约文档与兼容解析通过单测；无字段旧请求零回归；`/api/v1/status` 能力探测正确。
- [ ] P0：契约门禁（`scripts/check-acp-ingress-contracts.mjs`）与 `tests/frontend/acp-remote-contracts.test.mjs` 通过；新增负例覆盖非法模式/路径型 `remoteProfile`。
- [ ] P0：AO doctor 仅只读；无显式确认时绝不发起远端写操作。
- [ ] P1：`remote-profile` 仅接受 Provider ID；服务端经受控通道解析，不存在/无 Key/Agent 不匹配/超时均 fail-closed，无静默回退。
- [ ] P1：并发混合（`ephemeral` + `remote-profile` + `remote-default`）stub 回显测试证明 env 互不串扰；`maxConcurrentEphemeral` 覆盖两种注入模式。
- [ ] P1：审计事件仅含 `credentialMode`、`remoteProfile`（名称）、`envKeys`（键名）、`remoteResolvedBy`；响应/SSE/stderr/错误/日志全出口检索不到任何注入值明文。
- [ ] P1：传输安全测试：非 HTTPS 非回环的 `ephemeral`/`remote-profile` 均被拒绝（`-32010`）；`stdio-acp` 被拒绝（`-32011`）；OAuth 文件/refresh token 被拒绝（`-32012`）。
- [ ] P2：AO 可选扩展仅通过目标仓库声明脚本委托执行，带并发锁、显式确认、结构化脱敏报告；未启用扩展时通用行为不受影响。
- [ ] P2：远端节点启用 `ai-gateway` 数据面并仅注入可吊销虚拟 Client Key；真实上游 Key 不出网关 Vault；轮换/吊销演练通过。
- [ ] 全阶段：仓库、文档、日志、审计、配置中无任何真实凭据；示例与测试夹具全部使用占位符/动态生成并在日志脱敏。

---

## 8. 待确认项（需在可读外部目录/实测环境补齐）

1. `agent-orchestration` 实际 `acp_http.py` 的 Profile/Task 配置结构、字段命名与错误处理（本次外部目录不可读；需确认是否已有 `acpxEnv`/`ephemeralEnv`/envFrom 等约定）。
2. `skilldata/env/credentials.env` 的真实路径、权限、是否随技能同步/打包、读取优先级（需在设计落地前核查，避免误判为“天然安全”）。
3. `agents-hub` 与 `acp-http` 之间可用的内部鉴权/互通机制（宿主互通网关或专用内部端点）的部署形态与端口/权限边界。
4. 目标节点 `claude`/`codex`/`agy` 在子进程 env 与共享配置目录并存时的凭据优先级、onboarding 行为与并发缓存写入特性（需实机验证）。
5. `ai-gateway` 在目标节点启用数据面、创建/轮换虚拟 Client Key 及模型 alias 映射的运维步骤（沿用既有经验书与插件 README）。

---

> 维护约定：本文只记录已核实的仓库内证据与显式标注的假设/待确认项；所有示例凭据与地址均为占位符；落地代码或脚本前须先完成 P0 契约对齐与安全评审。
