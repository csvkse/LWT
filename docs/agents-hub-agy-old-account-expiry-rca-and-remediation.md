# AgentHub 插件中 `agy` 登录新账号后老账号易过期问题调研与根治方案

> **文档状态**：根因调研与根治架构方案（只读分析，未改动运行代码）
> **涉及组件**：`plugins/agents-hub`（`accounts.go`、`account_status.go`、`account_login_pty.go`、`account_quota.go`）
> **调研日期**：2026-12-30

---

## 1. 问题背景与核心结论

用户反馈：**在 AgentHub 插件中为 `agy`（Antigravity CLI）登录新账号后，老账号非常容易显示“已过期”或切回后失效。**

通过对 `plugins/agents-hub` 源码与容器内真实 `agy`（v1.6.5）凭据落盘机制的逐层排查，结论如下：

> **核心结论**：`agents-hub` 在登录新账号时**已经正确做了目录隔离**（`HOME=stagingDir` + `XDG_CONFIG_HOME=stagingDir/xdg`），**不会在登录瞬间直接覆盖老账号的本地文件**。
> 导致“登录新账号后老账号容易过期”的真正原因，是 **1 个必现的“假性过期”状态判定缺陷** 与 **3 个叠加的“真性过期/凭据丢失”机制** 共同作用的结果：
>
> 1. **【P0 必现 · 假性过期】静态状态机只检查 1 小时有效期的 `access_token.expiry`，忽略了长期有效的 `refresh_token`**，且非活跃账号快照不会被自动刷新，切走 1 小时后必然被标红为 `expired`。
> 2. **【P1 常见 · 刷新成果丢失】切号前未将老账号在 live HOME 中刷新后的最新凭据回写到快照**，遇到 `ACCOUNT_DRIFT` 强制切换后，老账号快照永久停留在旧版本。
> 3. **【P1 偶发 · 多 HOME 进程竞态】`agy` 同时运行在 `/root`、CloudCLI、Paseo、Orca 多个 HOME**，切号后未重启的旧常驻进程可能继续用内存旧态刷新并回写磁盘，导致凭据漂移与镜像不同步。
> 4. **【P2 上游约束 · 真性撤销】Google OAuth2 上游的 `refresh_token` 策略**（同一账号重复授权/超限、长期闲置未刷新、`agy logout` 触发服务端 revoke、代理 IP 突变触发风控）会导致旧快照真正变为 `invalid_grant`。

---

## 2. 现有机制与真实凭据结构核查

### 2.1 `agy` 真实落盘凭据结构

在容器实测中（`/root/.gemini/antigravity-cli/antigravity-oauth-token-unified` 与 Paseo 镜像目录），`agy` 写入的 OAuth 凭据为标准 JSON（已脱敏）：

```json
{
  "token": {
    "access_token": "<str len=276>",
    "token_type": "Bearer",
    "refresh_token": "<str len=127>",
    "expiry": "2026-12-30T03:51:34.565603096+08:00"
  },
  "auth_method": "consumer",
  "unified": true,
  "id_token_email": "<str len=20>"
}
```

- `token.access_token`：短期访问令牌，Google OAuth2 默认有效期约 **1 小时**，`token.expiry` 记录的正是这个短期令牌的到期时间。
- `token.refresh_token`：长期刷新令牌，只要未被撤销，`agy` 在下次调用时会自动用它换取新的 `access_token`。
- 同目录下还存在 0 字节会话标记文件 `antigravity-oauth-token-unified-session`。

### 2.2 `agents-hub` 登录新账号的隔离链路

在 `plugins/agents-hub/internal/hub/accounts.go` 与 `account_login_pty.go` 中：

- `accountLoginEnv("agy", stagingDir)`（`accounts.go:1309-1321`）注入：
  - `HOME = stagingDir`
  - `XDG_CONFIG_HOME = filepath.Join(stagingDir, "xdg")`
- `handleAccountLoginPTYStart` 启动 `agy login --no-browser` 时，子进程完全运行在 `stagingDir` 中，捕获完成后写入 `account-snapshots/agy/<newAccountId>/`，并清理 `stagingDir`。
- **因此，登录新账号本身并不会覆盖老账号的快照文件或 live 文件。**

---

## 3. 根因深度剖析

### 根因 A（P0 · 必现）：静态状态判定把 `access_token` 过期误判为账号过期

**代码定位**：
- `plugins/agents-hub/internal/hub/account_status.go:265-279`（`extractCredentialMeta`）
- `plugins/agents-hub/internal/hub/account_status.go:309-328`（`deriveStaticStatus`）
- `plugins/agents-hub/internal/hub/account_quota.go:844-850`（`fetchAgyQuota`）

**机制缺陷**：
1. `extractCredentialMeta()` 仅提取 `token.expiry`，**完全没有读取和记录 `token.refresh_token` 是否存在**。
2. `deriveStaticStatus()` 中只要 `now.After(exp)`，就直接返回：
   ```go
   case now.After(exp):
       info.State = accountStateExpired
       info.Reason = "本地 access token 已过有效期（可检测状态确认能否自动刷新）"
       return info
   ```
3. `handleAccounts()` 渲染账号列表时，对所有非活跃账号只调用 `snapshotAccountStatus()`（L1 静态检查）；而 `handleAccountProbe()`（`account_status.go:936-1009`）**只探测当前 `active` 的 live HOME**，从不探测非活跃老账号。
4. **必然结果**：一旦你登录并切换到新账号，老账号不再处于 live HOME，没有 `agy` 进程替它续期 `access_token`。**最多 1 小时后**，老账号快照里的 `token.expiry` 必然晚于当前时间，UI 上立刻显示为 `expired`（已过期）——即使它的 `refresh_token` 仍然 100% 有效。

---

### 根因 B（P1 · 常见）：切号前未回写老账号的 live 刷新态，强切丢弃最新凭据

**代码定位**：
- `plugins/agents-hub/internal/hub/accounts.go:1865-1898`（`checkAccountSwitchLocked`）
- `plugins/agents-hub/internal/hub/accounts.go:1954-2120`（`switchAccount`）

**机制缺陷**：
1. 老账号 A 在使用期间，`/root`、`paseo/home`、`orca/home` 中的 `agy` 会不断自动刷新 `antigravity-oauth-token-unified`，导致 live 文件内容与 `account-snapshots/agy/<A>` 不一致。
2. 当用户登录新账号 B 并点击切换时，`checkAccountSwitchLocked()` 会检测到 `ACCOUNT_DRIFT`（当前凭据在 AgentHub 外被修改）。
3. 此时 `switchAccount()` **没有自动把老账号 A 最新刷新后的 live 凭据回写到 A 的快照中**。用户为了顺利切号，通常会选择 `force=true` 强制切换，直接用 B 覆盖所有 live 目标。
4. **后果**：老账号 A 的快照永远停留在最初捕获时的旧版本；如果期间发生过凭据刷新/轮换，最新态被永久丢弃。

---

### 根因 C（P1 · 偶发）：多 HOME 镜像与常驻进程并发回写污染

**代码定位**：
- `plugins/agents-hub/internal/hub/accounts.go:340-358`（`accountMirrorHomes`）
- `plugins/agents-hub/internal/hub/accounts.go:2063-2081`（`switchAccount` 写入目标）

**机制缺陷**：
1. `agy` 的凭据会被同时同步到多个 HOME：`/root`（primary）、`cloudcli/home`、`paseo/home`、`orca/home`。
2. `switchAccount()` 只做磁盘文件原子替换，并仅在返回结果中附带一条文本提示：`请新开终端或新会话使登录态生效`。
3. 实际上，Paseo、Orca 或后台 `agy` daemon 往往仍在运行中，内存中缓存着旧账号的 OAuth 会话。一旦旧进程触发自动刷新并落盘，就会把旧账号的 token 写回某个镜像 HOME，造成：
   - 镜像不同步（`mirrorOutOfSync=true`）；
   - 后续捕获或切换时发生凭据串号/漂移。

---

### 根因 D（P2 · 上游约束）：Google OAuth2 服务端导致的真性失效（`invalid_grant`）

即使本地逻辑完全无误，以下上游行为也会导致老账号快照**真正失效**：

1. **同一 Google 账号在多个槽位重复登录**：用户误用同一个 Google 账号登录新槽位，或频繁重新授权；Google OAuth2 对单个“用户 + Client ID”存在 Refresh Token 数量上限（通常 100 个，超限按 FIFO 吊销最旧的），且部分风控策略会在重复授权时收紧旧会话。
2. **长期闲置未刷新**：老账号切走后长期未被使用，Google OAuth refresh token 在长期不活跃或账号安全变更（改密、取消第三方授权、代理出口 IP 频繁切换触发风控）后会被服务端吊销。
3. **显式登出触发 Revoke**：在任意终端执行 `agy logout` 会向 Google 服务端发起 token 撤销，导致 `agents-hub` 中保存的同源快照立即真性失效。

---

## 4. 根治方案设计

从“**消除误报 -> 保护刷新态 -> 主动探活保活 -> 防止串号污染**”四个层次，给出可落地的根治方案：

### 4.1 P0：重构 `agy` 静态状态机，区分“短期令牌到期”与“账号真正失效”

1. **扩展凭据元数据提取**（`account_status.go`）：
   - 在 `extractCredentialMeta()` 中增加 `hasRefreshToken bool` 返回值（对 `agy` 检查 `token.refresh_token != ""`）。
2. **修正 `deriveStaticStatus()` 状态映射**：
   - 当 `now.After(exp)` 且 `hasRefreshToken == true` 时：
     - **不再标记为 `expired`**，而是标记为新状态 `refreshable`（或归类为 `valid` + `subState: "access_expired_refreshable"`）。
     - 文案明确告知用户：`短期访问令牌已到期，包含有效刷新令牌（切回使用或点击检测时将自动续期）`。
   - 仅当 `now.After(exp)` 且 **无 `refresh_token`**，或 **L2 探测返回 `invalid_grant` / `revoked` / `signed_out`** 时，才标红为 `expired` / `revoked`。
3. **同步修正 `fetchAgyQuota()`**：
   - `account_quota.go:844-850` 不应因静态 `access_token` 过期就直接短路返回 `quotaStateExpired`，而应允许当前活跃账号直接执行 `agy usage --json`（由 `agy` 自行完成刷新）。

### 4.2 P1：切号前自动回写老账号最新凭据（Auto-Writeback Before Switch）

1. **在 `switchAccount()` 覆盖 live 文件之前增加安全回写步骤**：
   - 读取当前 `state.ActiveByAgent[agent]`（老账号 A）的快照与所有 live HOME 中的凭据文件。
   - 选取最优候选（复用 `isBetterAccountCandidate`）。
   - **归属校验**：比对最优 live 凭据的 `id_token_email` 与老账号 A 快照的 `id_token_email`：
     - **一致且更新**：自动静默回写更新老账号 A 的快照（`SnapshotVersion++`，`CapturedFrom="auto-writeback"`），然后再切换到新账号 B，**无需触发 `ACCOUNT_DRIFT` 阻塞用户**。
     - **不一致**（说明用户在外部手动换了别的账号）：保留 `ACCOUNT_DRIFT` 拦截，防止把未知账号覆盖进老账号 A 的槽位。

### 4.3 P1：新增单账号隔离 L2 探测与按需刷新接口（`POST /accounts/:id/probe`）

1. **支持对非活跃老账号做隔离探测**：
   - 在临时 `0700` 目录中写入该账号快照及 `antigravity-oauth-token-unified-session`。
   - 使用 `buildIsolatedCLIEnv("agy", tmpDir)` 执行 `agy login --status`（或触发一次轻量 token 校验）。
   - 如果 `agy` 在隔离目录中完成了 `access_token` 刷新（文件哈希变化且仍为合法 OAuth 结构），**自动将刷新后的文件安全回写到该账号快照**，并更新 `expiresAt` 与缓存状态。
   - 若返回 `invalid_grant` / `revoked`，则明确标记为 `revoked` 并提示重新登录。
   - 探测结束后立即清理临时目录。

### 4.4 P2：防重复账号槽位校验 + 可选后台低频保活 + 进程一致性提示

1. **防重复账号槽位校验**：
   - 在 `captureStagingInternal` / `handleAccountCapture` 保存快照时，计算 `id_token_email` 的不可逆哈希（如 `sha256(lowercase(email))`）存入账号元数据（不泄露明文邮箱）。
   - 若发现新捕获的凭据与同 Agent 下另一个已有槽位邮箱哈希相同，在响应中返回明确提示/警告，避免同账号多槽位互相混淆或挤占 OAuth token 配额。
2. **可选后台低频保活（Keep-Alive）**：
   - 为 `agents-hub` 增加可配置的低频定时巡检（例如每 24 小时对非活跃 `agy` 账号执行一次隔离探测与刷新回写），既能防止长期闲置导致的 refresh token 失效，也能在真正被撤销时第一时间通过 `notify-center` 告警。
3. **切号后多进程一致性防护**：
   - 切号前/后检测是否存在运行中的 `agy` 进程（含 Paseo/Orca 子进程），在 UI 明确提示受影响的会话，并在切号后短暂忽略旧进程回写或提供一键“重新同步镜像”。

---

## 5. 优先级与实施路线图

| 阶段 | 改造项 | 解决的问题 | 风险与复杂度 |
| :--- | :--- | :--- | :--- |
| **Phase 1 (P0)** | `deriveStaticStatus` 与 `fetchAgyQuota` 识别 `refresh_token`，消除 1 小时假性过期 | 立即解决 90% 的“切走 1 小时就显示过期”问题 | 低（纯状态判定与 UI 文案） |
| **Phase 2 (P1)** | `switchAccount` 增加切号前同邮箱自动回写 + `POST /accounts/:id/probe` 隔离探活回写 | 解决 `force=true` 丢刷新态、无法验证老账号真实存活状态 | 中（需严格校验 `id_token_email` 防止串号） |
| **Phase 3 (P2)** | 邮箱哈希防重槽位告警 + 可选低频保活巡检 + 活跃进程检测提示 | 解决同账号重复授权、长期闲置失效与多 HOME 并发回写 | 中（需控制巡检频率与并发锁） |

---

## 6. 验证标准（后续实施验收用）

1. **假性过期消除**：为 `agy` 账号 A 构造 `expiry` 已过去 2 小时但 `refresh_token` 非空的快照，`GET /accounts` 返回状态为 `refreshable` 而非 `expired`。
2. **真性撤销识别**：对已撤销的快照执行 `POST /accounts/:id/probe`，正确返回 `revoked`；对有效快照执行探测，若 `agy` 刷新了 `access_token`，快照版本号递增且 `expiresAt` 更新。
3. **切号自动回写**：账号 A 在 live HOME 中 `expiry` 更新（同 `id_token_email`）后，直接切换到账号 B 无需 `force=true`，且切换完成后账号 A 的快照内容自动同步为最新 live 版本。
4. **防串号保护**：若 live HOME 中的 `id_token_email` 与当前活跃账号 A 不一致，切号仍正确拦截 `ACCOUNT_DRIFT`，绝不错误回写到 A 的快照。

---

## 7. 跨 Agent 订阅横向调研与统一根治（`claude` / `codex` / `cmdc` / `agy`）

### 7.1 四大 Agent 对比矩阵

| Agent | 凭据文件 | 假性过期风险 | 切号丢刷新（真性失效）风险 | 身份校验字段 | 已落地根治状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`agy`** | `.gemini/antigravity-cli/antigravity-oauth-token-unified` | 原本必现（1h `expiry`） | 中（刷新态丢失） | `id_token_email` | **已根治**（`refreshable` + 同邮箱自动回写 + 单账号隔离探活） |
| **`claude`** | `.claude/.credentials.json` | 原本必现（`expiresAt` 过期即标红，忽略 `refreshToken`） | 高（Anthropic `refreshToken` 轮换） | 无明文 `email`（保守走 `ACCOUNT_DRIFT` 保护） | **已消除假性过期**（带 `refreshToken` 判为 `refreshable`） |
| **`codex`** | `.codex/auth.json` | 无（仅 `last_refresh`，无 `expiresAt`） | **极高**（OpenAI Refresh Token 单次轮换 + Reuse Detection 整链吊销） | `tokens.account_id` / `tokens.login_owner_id` | **已根治切号丢轮换**（按 `account_id` 自动回写最新轮换 token，异账号仍拦截） |
| **`cmdc`** | `.commandcode/auth.json` | 仅 OAuth 形态可能存在（API Key 形态无） | 低（OAuth 含 `email`） | `email` | **已统一支持**（`refreshable` + 同邮箱自动回写） |

### 7.2 关键实现与验证记录

- **统一 `refreshable` 静态状态机**（`plugins/agents-hub/internal/hub/account_status.go`）：对所有 OAuth 订阅 Agent（`agy`、`claude`、`codex`、`cmdc`），当短期 `access_token` 过期但存在非空 `refresh_token`/`refreshToken` 时，统一标记为 `refreshable`（UI 展示为“可自动续期”），仅当缺少 `refresh_token` 或 L2 探测返回 `invalid_grant`/`revoked` 时标红 `expired`/`revoked`。
- **统一身份哈希与切号前自动回写**（`account_status.go` + `accounts.go`）：`credentialEmailHash()` 扩展支持 `codex` 的 `tokens.account_id`（优先）与 `tokens.login_owner_id`，以及 `agy` 的 `id_token_email`、`cmdc` 的 `email`。`switchAccount()` 切走活跃账号前，若 live HOME 存在同身份且更新的凭据（含 `codex` 轮换后的新 `refresh_token`），自动静默回写到老账号快照；若身份不匹配或无身份标识，仍严格触发 `ACCOUNT_DRIFT` 拦截防串号。
- **单账号隔离 L2 探活与刷新回写**（`POST /accounts/{id}/probe`）：支持对非活跃老账号在临时 `0700` 目录中隔离探测并回写刷新后的最新 token。
- **单测覆盖**：`TestDeriveStaticStatusTiers`、`TestAgyDeriveStaticStatusRefreshable`、`TestAccountSwitchAutoWritebackSameEmailAndBlockDifferentEmail`、`TestCodexSwitchAutoWritebackSameAccountIDAndBlockDifferentAccountID`、`TestAccountProbeSingleEndpoint`、`TestAccountDriftForceAndCaptureUpdate` 全部通过。

---

## 8. Paseo 切号后部分会话残留上个账号的根因与联动根治

### 8.1 根因
1. **长驻子进程内存缓存旧 Token**：Paseo 为会话拉起常驻进程（`agy acp`、`codex app-server`、`claude`），启动时加载一次凭据后常驻内存；切号仅替换磁盘文件，旧进程退出前会持续沿用旧账号。
2. **旧进程反向覆写磁盘**：未退出的旧常驻进程在旧 `access_token` 到期时，会用旧 `refresh_token` 自动刷新并把旧账号写回 Paseo HOME，导致新开会话也被回滚污染。

### 8.2 已落地根治方案（降低并发与风控风险）
- **身份守卫阻断反向覆写**（`plugins/agents-hub/internal/hub/accounts.go`）：`ReconcileActiveAccountMirrors()` 择优同步前校验身份哈希（`id_token_email` / `tokens.account_id`），拒绝采纳非当前活跃账号的回写文件，并用当前活跃快照覆盖修复。
- **切号联动回收 Paseo 旧常驻进程**（`plugins/paseo/lib/bridge.js` + `plugins/agents-hub/internal/hub/accounts.go`）：
  - `paseo` 新增 `POST /api/v1/recycle-agent`（仅遍历 Paseo 进程树后代，按 Agent 精准 `SIGTERM` 回收旧常驻进程，按需懒加载重建，不引发并发风暴）。
  - `agents-hub` 在 `switchAccount()` 成功后通过宿主透明 `interop` 网关自动触发回收，彻底消除新老账号并发混跑与旧 `refresh_token` 重放风控。
