# agents-hub 订阅手动额度查询方案（调研与设计）

> 状态：调研完成，待阶段 2 实现。本文档只做设计与契约定义，不包含真实凭据、Token、Cookie、邮箱或环境变量值。
> 目标插件：`plugins/agents-hub`（Go 1.24，零第三方依赖，`CGO_ENABLED=0` 静态 ELF）。
> 日期：2026-12-22

---

## 1. 结论摘要

**推荐方案**：在 `agents-hub` 中新增**按需手动触发**的订阅额度查询接口 `POST /accounts/quota` 与对应 UI（顶部「查额度」按钮 + 账号卡片额度区）：

1. **零新增依赖**：仅使用 Go 标准库 `net/http`、`encoding/json`、`context`、`sync`，沿用现有 `internal/hub/account_status.go` 的 single-flight、TTL 缓存、超时与脱敏模式；不引入第三方 Go 库，不嵌入 Node 包。
2. **手动按需、绝不后台轮询**：仅在用户点击「查额度」（或显式 API 调用）时发起上游请求；默认复用 60s 缓存，`force=true` 才穿透；并发请求按 `agent`/`accountId` single-flight 合并。
3. **严格只读且不刷新 Token**：直接从本地凭据文件读取已有 OAuth access token；若本地已过期或缺失则直接返回 `expired` / `missing`，**绝不触发 OAuth refresh、登录或写操作**；只读模式（`allowWrites=false`）下仍可用。
4. **严格脱敏**：响应与日志中禁止出现原始 token、原始邮箱、完整上游响应体；仅返回百分比、窗口类型、重置时间、错误状态枚举与已有的 `emailMasked`。
5. **对无稳定接口的 Agent 优雅降级**：`claude`、`codex` 使用社区已验证的官方 Web 控制台内部接口（标注为非公开接口风险）；`agy` 本机 CLI 已提供 `agy usage --json`，优先评估以只读子进程封装、解析失败则返回 `unsupported`；`cmdc` 无公开额度接口，明确返回 `unsupported`，绝不猜测或伪造额度。
6. **风险可控**：所有上游请求设置 8s 超时、响应体上限（如 256 KiB）、`429` 映射 `rate_limited`、`401/403` 映射 `revoked`、解析失败映射 `parse_error`，不缓存错误态超过短 TTL（或仅缓存成功结果），避免放大故障。

---

## 2. 现有基础设施与复用评估

### 2.1 可直接复用的现有实现（已核实）

| 位置 | 现有能力 | 复用方式 |
| :--- | :--- | :--- |
| `internal/hub/account_status.go` | `accountProbeState`：`cache map[string]accountProbeCacheEntry`、`inFlight map[string]*accountProbeFlight`、`getCachedProbe` / `setCachedProbe` / `invalidateProbeCache` | 新增独立的 `accountQuotaState`（同样结构，60s TTL），避免污染 90s 状态探测缓存 |
| `internal/hub/account_status.go` | `runAccountProbeSingleFlight(ctx, cacheKey, force, fn)` | 参照实现配额版 single-flight；同一 key 并发只发一次上游请求 |
| `internal/hub/account_status.go` | `accountProbeTimeout = 8 * time.Second` | 配额请求复用 8s 超时上限 |
| `internal/hub/account_status.go` | `extractCredentialMeta` / `isStructuredClaudeCredential` / `isStructuredCodexCredential` | 复用凭据形态判定与 `expiresAt` 解析；额度解析可新增只读提取 access token 的私有函数（不导出、不序列化） |
| `internal/hub/account_status.go` | `maskEmail` / `extractMaskedEmailFromText` | 响应中的 `emailMasked` 统一复用，禁止返回原始邮箱 |
| `internal/hub/account_status.go` | `buildLiveHomeCLIEnv` / `resolveAgentExecutable` | 若阶段 2 采用 `agy usage --json` 子进程封装，可复用隔离环境与可执行文件解析（只读、无写操作） |
| `internal/hub/accounts.go` | `accountAgents`（`claude`/`codex`/`cmdc`/`agy`）、`accountWhitelist`、`accountCredentialHomes`、`accountTargetPaths`、`loadAccountSnapshot`、`findAccount`、`providerActiveForAgent` | 解析 `accountId`/`agent` 目标、读取当前生效凭据文件与已保存快照；不修改任何写路径 |
| `internal/hub/server.go` | `mux.HandleFunc("POST /accounts/probe", s.auth(s.handleAccountProbe))` | 同管线注册 `POST /accounts/quota`，沿用 `s.auth`；确认只读模式不拦 GET/只读 POST（与 `/accounts/probe` 一致） |
| `ui/index.html` | `api(path, options)`、`state.accounts`、`renderAccounts()`、`accountStateBadge()`、`probeAccounts()`、`.account-card`、`#btn-account-probe` | 新增 `quotaAccounts()` 与卡片额度区，复用现有 `fetch` 封装与渲染流程 |

### 2.2 已核实仓库内无现成 quota/usage 逻辑

- 在 `plugins/agents-hub` 的 `.go` / `.html` / `.js` 中检索 `quota|usage|five_hour|seven_day|wham/usage|oauth/usage`：无匹配（无既有额度实现）。
- `plugins/paseo` 仅出现 `usageHome` / `linkUsageAuth` 等凭据共享命名，不是额度查询功能。
- 结论：需要新增独立模块 `account_quota.go`，不改动现有状态探测语义。

### 2.3 为什么不引入第三方 Go 库 / 不嵌入 `ccusage` / 不走代理层改造

| 备选 | 评估 | 结论 |
| :--- | :--- | :--- |
| 引入第三方 Go 额度库 | 现有插件坚持零第三方依赖与静态无解释器 ELF；社区库多针对单一厂商且频繁跟随非公开接口变动，增加供应链与维护面 | **不引入**；标准库 `net/http` + `encoding/json` 足够 |
| 嵌入 `ccusage`（Node 包） | `ccusage` 读取本地 JSONL 日志估算日/周/月 token 与费用，**是离线估算而非实时剩余额度**；需要 Node 运行时与较大依赖树，且本地日志在容器内可能不完整 | **不嵌入**；明确区分「实时额度」与「本地估算」 |
| 改造代理层（Quotio / CLIProxyAPI 模式） | 这两者是集中式多账号代理池，追踪请求用量并故障转移；本插件已有凭据节点，嵌代理层会改变流量路径、引入多账号会话耦合，超出「手动查额度」范围 | **不改造**；保持被动只读查询 |
| 复用 `CodexBar` | Swift/macOS 应用，仅作为接口形态与请求头参考，不可直接复用代码 | **参考协议，不引代码** |

---

## 3. 业界主流方案对比

| 方案 | 数据来源 | 实时性 | 依赖/部署 | 接口稳定性 | 适用性结论 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **CodexBar** | Claude：`GET https://api.anthropic.com/api/oauth/usage`（`five_hour` / `seven_day`）；Codex：`GET https://chatgpt.com/backend-api/wham/usage`（`primary` / `secondary`） | 实时（需登录 OAuth token） | macOS/Swift 客户端 | 非公开内部接口，可能漂移、限流 | 协议可参考，按需手动请求 |
| **ccusage** | 本地 `~/.claude/`、`~/.codex/` JSONL 日志聚合 | 离线估算（非剩余额度） | Node 包/CLI | 日志格式变更风险 | 不采用；与实时额度定位不同 |
| **Quotio** | 代理层账号池集中统计与自动切换 | 近实时 | 独立代理服务 | 依赖代理流量 | 不采用；与现有插件架构不匹配 |
| **CLIProxyAPI** | 代理层多账号用量追踪与故障转移 | 近实时 | 独立代理服务 | 依赖代理流量 | 不采用 |
| **Paseo** | 无订阅额度查询（仅 `usageHome` 等凭据共享线索） | — | — | — | 无可复用实现 |
| **本方案（agents-hub）** | 按需读取本地已有 OAuth access token，直连厂商 Web 内部用量接口；无稳定接口的 Agent 返回 `unsupported`；`agy` 评估本地 CLI `usage --json` | 手动触发实时 | 零新增依赖、插件内置、静态 ELF | 对非公开接口做隔离、错误枚举与降级 | **推荐** |

> **风险声明**：Claude / Codex 的用量接口属于官方 Web 控制台内部接口，非公开稳定 API。任何上游字段变更、鉴权头调整、限流策略变化都可能导致 `parse_error` / `rate_limited` / `revoked`。因此必须：手动触发、默认缓存、错误隔离、绝不自动重试或后台轮询、绝不返回原始响应。

---

## 4. 四类 Agent 能力核实与查询策略

### 4.1 本机只读 CLI 核实结果

在目标环境仅执行了只读 help 命令（未打印任何凭据、邮箱或 token）：

- `cmdc whoami --help`：`Usage: cmd whoami [options]`，仅显示当前用户信息；`cmd --help` 顶层命令含 `status`、`whoami`、`info`、`config` 等，**无 quota/usage 子命令**；`cmd status --help` 仅 `--json  Output status as JSON for automation`（认证状态，不是额度）。
- `agy help`：子命令包含 **`usage   Show account quota usage`**；`agy usage --help` 输出：
  - `Usage: agy usage [flags]`
  - `Show account quota usage`
  - `--json` / `--output-format (text, json, stream-json)`
- `claude` / `codex`：现有 `account_status.go` 已确认凭据文件位置与结构（`claude`：`.claude/.credentials.json` 的 `claudeAiOauth`；`codex`：`.codex/auth.json`）。

> 未执行 `agy usage --json` 实际调用，以遵守「不打印真实账号信息 / 不触发潜在 token 刷新」约束；其 JSON 字段需在阶段 2 用测试账号离线核实，且解析必须对未知字段容错。

### 4.2 逐 Agent 设计

#### A. Claude（OAuth 订阅）

- **凭据来源**：复用 `accountWhitelist(provider.AgentClaude)` 指向的 `.claude/.credentials.json`；解析 `claudeAiOauth.accessToken`、`claudeAiOauth.expiresAt`、可选 `claudeAiOauth.subscriptionType`（仅用于展示类型，不返回原始值可考虑白名单映射）。
- **请求**：
  - `GET https://api.anthropic.com/api/oauth/usage`
  - 请求头：`Authorization: Bearer <accessToken>`、`anthropic-version: 2023-06-01`、`anthropic-beta: oauth-2025-04-20`、`Accept: application/json`、固定 `User-Agent`（如 `agents-hub/lwt`）
  - 禁止打印请求头；HTTP 客户端禁止自动跟随跨域重定向到不可信主机（或限制仅 https 同主机）。
- **响应解析（容错）**：
  - `five_hour`：`utilization`（0–100 数值）与 `resets_at`（ISO8601 时间）；映射为 `id=five_hour`, `label="5 小时"`。
  - `seven_day`：同上；映射为 `id=seven_day`, `label="7 天"`。
  - 若字段为 null/缺失：该窗口跳过或标记不可用，整体无可用窗口则 `parse_error`。
  - `utilization` 夹紧到 `[0,100]`；`remainingPercent = 100 - usedPercent`（仅服务端计算，不推断额度总量）。
- **错误映射**：`401/403` -> `revoked`；`429` -> `rate_limited`；超时/连接失败 -> `network_error`；非 2xx 其他 -> `network_error`；JSON 解析失败/字段缺失 -> `parse_error`。
- **风险等级**：中高（非公开接口、可能限流）；缓存 60s，`force=true` 仍做 single-flight；绝不自动刷新 token，若 `expiresAt` 已过期直接 `expired`。

#### B. Codex（ChatGPT OAuth 订阅）

- **凭据来源**：复用 `accountWhitelist(provider.AgentCodex)` 指向的 `.codex/auth.json`；读取 `tokens.access_token`、`tokens.account_id`（响应头需要）与 `last_refresh`。若为 `OPENAI_API_KEY` 形态（API Key）则不请求，直接返回 `api_key`。
- **请求**：
  - `GET https://chatgpt.com/backend-api/wham/usage`
  - 请求头：`Authorization: Bearer <access_token>`、`ChatGPT-Account-Id: <account_id>`（若存在）、`Accept: application/json`、固定 `User-Agent`
- **响应解析（容错）**：
  - 顶层可能含 `plan_type`（仅可选展示，做短白名单映射，不返回未知长文本）。
  - 限流窗口位于 `rate_limit.primary_window` / `rate_limit.secondary_window`（兼容部分版本顶层 `primary` / `secondary` 的形态）：
    - 使用率字段 `used_percent`（或 `utilization`）映射为 `usedPercent`；
    - 重置信息 `reset_at`（Unix 秒或 ISO8601）与 `reset_after_seconds` -> 计算 `resetsAt` 与 `resetAfterSeconds`；
    - 映射 `id=primary`, `label="主窗口"`；`id=secondary`, `label="次窗口"`。
  - 未知字段忽略；若两个窗口都不存在则 `parse_error`。
- **错误映射**：同 Claude；`401/403` -> `revoked`，`429` -> `rate_limited`。
- **风险等级**：中高（非公开接口）；`account_id` 属于账号标识，**不得原样返回或记录**，仅用于请求头。

#### C. Antigravity (`agy`)

- **已核实能力**：本机 CLI 顶层存在 `agy usage`，并支持 `--json` / `--output-format json`，语义为「Show account quota usage」。
- **阶段 2 推荐实现（只读子进程）**：
  - 复用 `resolveAgentExecutable("agy")` 与 `buildLiveHomeCLIEnv("agy", targetHome)`，执行 `agy usage --json`，`context.WithTimeout(8s)`，捕获受限长度 stdout（如 256 KiB），不继承无关环境变量、不写任何文件。
  - 解析返回 JSON 后仅提取白名单字段（配额窗口百分比/重置时间）；具体字段名以阶段 2 真实输出核实为准，解析器需宽松兼容并在不匹配时返回 `parse_error`。
  - **若子进程可能触发 token 刷新或需要交互**：先检查本地凭据 `expiresAt`，已过期直接 `expired`；设置非交互环境（无 TTY、stdin 关闭）；无法确认只读性时保守返回 `unsupported`，不强行调用。
  - 输出脱敏：不保留、不记录、不返回原始 stdout；只返回结构化窗口数据。
- **降级策略**：命令不存在/输出非 JSON/字段无法识别 -> `unsupported` 或 `parse_error`（无版本契约时优先 `unsupported` 并附 `reason` 说明「当前版本 CLI 输出未提供可解析额度字段」）。
- **风险等级**：中（CLI 版本升级可能变更 JSON 输出；子进程可能较慢）。

#### D. Command Code (`cmdc`)

- **已核实能力**：`cmd --help` 与 `cmd whoami --help` / `cmd status --help` 均无 quota/usage 命令；`cmd status --json` 仅认证状态。
- **结论**：**不发起任何上游额度请求**，直接返回：
  - `state: "unsupported"`，`reason: "Command Code 当前未提供公开的订阅额度查询接口"`。
- **风险等级**：无（明确不支持，避免猜测接口）。

### 4.3 通用降级与安全策略

1. **单次请求最多 8s**，总响应体读取上限 256 KiB（`io.LimitReader`），禁止打印或持久化上游 body。
2. **不自动重试**（特别是 429）；不后台定时刷新；不写日志敏感字段。
3. **只读**：仅读取凭据文件与快照；绝不调用 refresh endpoint、不写 `.credentials.json`/`auth.json`、不触碰工作台镜像。
4. **API Key 形态**：`state: "api_key"`，不查询、不伪装为订阅额度。
5. **本地 token 过期**：`state: "expired"`；不尝试刷新。
6. **缓存**：仅缓存非 `network_error`/`rate_limited` 结果 60s（或统一 60s 短缓存），`force=true` 失效并重新查询；错误响应带 `retryAfterSeconds`（来自 `Retry-After`，上限 300s）供 UI 提示，不自动轮询。

---

## 5. 精确后端契约

### 5.1 路由与鉴权

- 路由：`POST /accounts/quota`
- 注册位置：`internal/hub/server.go`，紧邻 `POST /accounts/probe`：`mux.HandleFunc("POST /accounts/quota", s.auth(s.handleAccountQuota))`
- 鉴权：复用 `s.auth`；**只读模式允许**（与 `/accounts/probe` 一致，不检查 `allowWrites`，不产生任何写副作用）。

### 5.2 请求体

```json
{
  "agent": "claude | codex | cmdc | agy（可选）",
  "accountId": "可选，指定已保存账号 ID",
  "force": false
}
```

- 校验规则：
  - `agent` 非空时必须是 `accountAgents` 成员，否则 `400 INVALID_AGENT`；
  - `accountId` 非空时必须存在于账号库且与 `agent` 一致（若同时给出）；否则 `404 ACCOUNT_NOT_FOUND`；
  - `agent` 与 `accountId` 均为空时：对四类 Agent 的当前生效账号/当前登录凭据并行查询（与 `/accounts/probe` 一致）；
  - `accountId` 指定时：从该账号快照读取凭据字节（`loadAccountSnapshot`），而非破坏性读取运行时文件；若快照缺失则 `missing`；快照读取仅内存使用，不返回原始字节；
  - 响应字段不得新增任何原始凭据字段。

### 5.3 并发、缓存与超时

- single-flight key：`quota:<agent>:<accountId|active>`（以账号维度隔离），并发请求合并为一次上游调用。
- 缓存 TTL：`60s`（`accountQuotaCacheTTL = 60 * time.Second`）；缓存键与 single-flight 一致。
- 上游请求超时：`8s`（复用 `accountProbeTimeout` 语义）；子进程 `agy` 同样 8s。
- 不缓存进行中的写/刷新状态；不触发 OAuth token refresh。

### 5.4 响应体（成功 HTTP 200）

```json
{
  "ok": true,
  "results": {
    "claude": {
      "agent": "claude",
      "accountId": "acc_xxx",
      "state": "ok",
      "source": "quota_api",
      "checkedAt": "2026-12-22T01:00:00Z",
      "cached": false,
      "emailMasked": "ab***@e***.com",
      "windows": [
        {
          "id": "five_hour",
          "label": "5 小时",
          "usedPercent": 12.5,
          "remainingPercent": 87.5,
          "resetsAt": "2026-12-22T05:00:00Z",
          "resetAfterSeconds": 14400
        },
        {
          "id": "seven_day",
          "label": "7 天",
          "usedPercent": 30.0,
          "remainingPercent": 70.0,
          "resetsAt": "2026-12-28T00:00:00Z",
          "resetAfterSeconds": 518400
        }
      ]
    },
    "codex": {
      "agent": "codex",
      "accountId": "acc_yyy",
      "state": "ok",
      "source": "quota_api",
      "checkedAt": "2026-12-22T01:00:00Z",
      "cached": false,
      "windows": [
        {
          "id": "primary",
          "label": "主窗口",
          "usedPercent": 40.0,
          "remainingPercent": 60.0,
          "resetsAt": "2026-12-22T04:00:00Z",
          "resetAfterSeconds": 10800
        },
        {
          "id": "secondary",
          "label": "次窗口",
          "usedPercent": 15.0,
          "remainingPercent": 85.0,
          "resetsAt": "2026-12-28T00:00:00Z",
          "resetAfterSeconds": 518400
        }
      ]
    },
    "agy": {
      "agent": "agy",
      "accountId": "",
      "state": "unsupported",
      "source": "none",
      "checkedAt": "2026-12-22T01:00:00Z",
      "cached": false,
      "reason": "当前版本未确认稳定的机器可读额度字段",
      "windows": []
    },
    "cmdc": {
      "agent": "cmdc",
      "accountId": "",
      "state": "unsupported",
      "source": "none",
      "checkedAt": "2026-12-22T01:00:00Z",
      "cached": false,
      "reason": "Command Code 当前未提供公开的订阅额度查询接口",
      "windows": []
    }
  }
}
```

字段约束：

- `state` 唯一错误枚举：`ok` | `unsupported` | `api_key` | `missing` | `expired` | `revoked` | `rate_limited` | `network_error` | `parse_error`。
- `emailMasked` 只允许 `maskEmail` 输出；无值则省略或空字符串。
- `windows` 每项：`id`、`label`、`usedPercent`（0–100）、`remainingPercent`（0–100）、`resetsAt`（RFC3339，可能为空）、`resetAfterSeconds`（非负整数，可能为 0 表示未知）。最多返回 4 个窗口。
- 响应中严禁出现：任何 token/access_token/refresh_token、完整邮箱、`account_id`、Cookie、Authorization 头、原始上游 JSON/文本、本机凭据路径内容。

### 5.5 错误语义

| state | HTTP 且语义 | 说明 |
| :--- | :--- | :--- |
| `ok` | 200 | 至少解析出一个有效窗口 |
| `unsupported` | 200 | Agent 无稳定接口，或 CLI 输出无可用契约字段 |
| `api_key` | 200 | 当前为 API Key 形态，非 OAuth 订阅凭据 |
| `missing` | 200 | 凭据缺失/快照缺失/结构不完整（stub 可映射 missing + reason） |
| `expired` | 200 | 本地 access token 已过期，未触发刷新 |
| `revoked` | 200 | 上游返回 401/403，凭据失效或被撤销 |
| `rate_limited` | 200 | 上游返回 429 或 Retry-After；不自动重试 |
| `network_error` | 200 | 超时、DNS、TLS、连接失败 |
| `parse_error` | 200 | 上游成功返回但响应结构无法识别 |

- 请求级参数错误使用现有 `writeErr`：`400 BAD_JSON` / `400 INVALID_AGENT` / `404 ACCOUNT_NOT_FOUND` / `500 ACCOUNTS_READ_FAILED`。
- 单项失败不导致整批失败；`results` 中每项独立携带 `state` 与 `reason`（`reason` 为简短中文可读说明，禁止包含上游原文）。
- `source` 枚举：`quota_api`（Claude/Codex HTTP）、`cli`（agy 子进程，阶段 2 若启用）、`cache`、`none`。

### 5.6 脱敏与日志红线

- 所有日志（含错误日志）只允许输出 `agent`、`accountId`、`state`、`httpStatus`（上游状态码）、耗时；禁止输出 token、Authorization、邮箱、完整 body。
- 单元测试使用 mock token/邮箱（如 `sk-test-super-secret`、`user@example.test`），并断言响应 JSON 不包含这些字符串。

---

## 6. 精确 UI 契约

### 6.1 入口与交互

- 在官方订阅账号区顶部操作栏 `#btn-account-probe`（`检测状态`）旁新增按钮 **`#btn-account-quota`「查额度」**：
  - 点击调用 `POST /accounts/quota`，请求体为当前 Agent 与 `force: true`（若上次结果在 60s 内可提示缓存，但手动点击语义允许 force）；点击期间禁用按钮并显示加载态（文字「查询中…」）。
  - 查询结果写入 `state.accounts.quota[agent]`（可选扩展 `state.accounts` 结构，不改变现有字段）。
- 每个已保存账号卡片（`.account-card`）增加额度区（`.account-quota`）：
  - 若对应账号有结果且 `state=ok`：渲染窗口进度条；
  - 若 `state` 为 `unsupported` / `api_key` / `missing` / `expired` / `revoked` / `rate_limited` / `network_error` / `parse_error`：渲染一行清晰的提示文本（复用现有浅色/告警色），不得伪造 0% 进度条；
  - 无结果时显示占位文案「点击「查额度」查看订阅额度」或隐藏进度条。
- 账号卡片可按 `accountId` 匹配结果；对当前生效账号（`activeId`）优先展示 `activeProbe` 已提供的脱敏邮箱；若接口结果带 `emailMasked` 可合并显示。

### 6.2 进度条与倒计时

- Claude 窗口：`five_hour` -> 标题「5 小时」；`seven_day` -> 标题「7 天」；优先显示 **已用百分比**（`usedPercent`）并同时可读剩余：`已用 42.5%`，进度条填充对应宽度。
- Codex 窗口：`primary` -> 「主窗口」；`secondary` -> 「次窗口」；同样显示百分比与进度条。
- 进度条样式：
  - 容器高度 6–8px、圆角、背景使用现有 CSS 变量；填充色按阈值区分：`<70%` 绿色/主题色，`70–89%` 琥珀色，`>=90%` 红色；
  - 宽度使用 `Math.max(0, Math.min(100, usedPercent))`，避免非法值撑破布局；
  - 每行右侧或下方显示重置时间：若 `resetsAt` 存在，格式化为本地时间 + 倒计时（如「4 小时 12 分后重置」）；倒计时基于 `checkedAt` 与 `resetsAt` 计算，并每分钟最多刷新一次（仅在有额度区时，页面隐藏/切走时停止，避免常驻定时器泄漏）。
- 刷新态：显示 `缓存` / 更新时间（`checkedAt` 本地时间）；`rate_limited` 显示「请求过于频繁，请稍后再试」，`revoked` 提示「凭据已失效，请重新登录」，`api_key` 提示「当前为 API Key，无订阅额度」，`unsupported` 显示接口 `reason`。
- XSS 防护：所有 `reason`/`label` 通过现有 `esc()` 转义；禁止 `innerHTML` 直接拼接未转义上游字段（虽然后端已白名单限制，前端仍必须转义）。

### 6.3 桌面与 390px 移动端排版

- 桌面端（`>=768px`）：
  - 额度区位于账号卡片头部信息下方、操作按钮下方，窗口列表以 `grid` 两列（Claude 5h/7d、Codex primary/secondary）或单列纵向排列；每行 `grid-template-columns: 1fr auto`，左侧标题+百分比，右侧重置时间。
  - 不改变 `.account-card` 既有的紧凑信息层级；进度条宽度自适应卡片宽度。
- 移动端（`<=390px` / `@media (max-width: 767px)` 现有断点）：
  - 窗口列表改为单列纵向堆叠，每行最小高度符合触控与可读性；百分比与重置时间换行或分两行显示，禁止横向溢出；
  - 顶部按钮区保持现有 `.actions` 换行布局；「查额度」按钮复用现有 `.sm` 尺寸，不新增大号控件；
  - 文本 `word-break: break-word`，倒计时与时间戳允许换行，不撑破卡片。
- 无障碍：进度条使用 `role="progressbar"`、`aria-valuemin=0`、`aria-valuemax=100`、`aria-valuenow` 与 `aria-label`（如「5 小时已用 42.5%」）；按钮禁用期间保留可读状态文本。

---

## 7. 阶段 2 实现清单

### 7.1 文件清单（≤4 个）

1. **新增** `plugins/agents-hub/internal/hub/account_quota.go`
   - `accountQuotaState`（mutex/cache/inFlight，60s TTL）与 `probeState` 同构；
   - `handleAccountQuota`：解析请求、校验 Agent/accountId、并发调用、汇总响应；
   - 凭据只读提取（Claude/Codex access token 与账号 ID）、`fetchClaudeQuota`、`fetchCodexQuota`、`agy` CLI 只读封装（或首版直接 `unsupported` 占位，按核实结果启用）、`cmdc` `unsupported`；
   - 安全 HTTP 客户端（8s 超时、响应体上限、禁止跨域重定向、固定 UA、无重试）；
   - 响应结构体与脱敏约束；`accountQuotaCacheTTL=60s`。
2. **修改** `plugins/agents-hub/internal/hub/server.go`
   - 注册 `POST /accounts/quota` -> `s.handleAccountQuota`（`s.auth`，只读可用）。
3. **新增** `plugins/agents-hub/internal/hub/account_quota_test.go`
   - `httptest` 模拟 Claude/Codex 响应解析（正常、字段缺失、null、异常百分比、未知字段）；
   - 错误映射：401/403 -> revoked、429 -> rate_limited、超时 -> network_error、坏 JSON -> parse_error；
   - 本地过期/缺失/API Key/unsupported（cmdc、agy 无字段）分支；
   - 断言响应 JSON 与日志不含 mock token、完整邮箱、原始上游响应体；
   - single-flight 并发合并计数（同一 key 仅 1 次上游请求）、60s 缓存与 `force` 穿透；
   - 只读模式（`allowWrites=false`）调用成功；不触发 token refresh（校验凭据文件 mtime/内容未变）。
4. **修改** `plugins/agents-hub/ui/index.html`
   - 新增「查额度」按钮、`quotaAccounts()` 请求与状态、`renderAccountQuota()` 进度条/倒计时/错误提示、390px 响应式样式与 `role=progressbar` 无障碍属性。

### 7.2 测试与回归门禁

- `cd plugins/agents-hub && go test ./...`
- `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`（如仓库门禁覆盖插件 UI 则按现有脚本执行）
- `node scripts/verify-ui-and-agent-contracts.mjs`
- 手动/自动化验收（目标容器内）：点击「查额度」验证：Claude/Codex 返回窗口与倒计时；`cmdc` 显示不支持；API Key 账号显示 API Key 提示；390px 宽度无横向溢出；无控制台错误；确认响应与日志中无敏感信息。

### 7.3 不在本阶段范围

- 后台定时轮询、额度告警推送、自动 token 刷新、多账号自动故障转移、`ccusage` 离线估算、代理层改造。
