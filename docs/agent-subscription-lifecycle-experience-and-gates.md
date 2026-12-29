# Agent 官方订阅账号生命周期：可复用经验书与自动化门禁

> **文档定位**：经验书（Playbook）+ 门禁说明，面向 `agents-hub` 多 Agent 官方订阅账号生命周期治理
> **覆盖对象**：`agy` / `claude` / `codex` / `cmdc` 官方 OAuth 订阅凭据；`agents-hub`（Go）+ `paseo`（Node bridge）
> **配套材料**：根因调研与根治记录见 `docs/agents-hub-agy-old-account-expiry-rca-and-remediation.md`；自动化门禁见 `scripts/check-agent-account-lifecycle-gates.mjs`
> **关键源码**：`plugins/agents-hub/internal/hub/account_status.go`、`account_quota.go`、`accounts.go`、`internal/store/accounts.go`、`plugins/paseo/lib/bridge.js`

---

## 0. 问题域一页速览

同类故障（“老账号显示过期”“切号后仍用旧账号”“重启后回退到旧 token”）在表面上是 4~5 个不同 bug，**合并到共性根因只有 4 类**：

| 共性根因 | 典型现象 | 对应门禁 |
| --- | --- | --- |
| C1 状态机把“短期 access_token 到期”等同于“账号过期” | 带 `refresh_token` 的老账号被标红 `expired` | `GATE-ACCT-REFRESHABLE` |
| C2 凭据文件的跨 HOME 收敛/回写缺少身份守卫 | 旧进程反向覆写、A 账号凭据写进 B 账号快照 | `GATE-ACCT-IDENTITY-GUARD` |
| C3 凭据“磁盘态”与“进程态”未解耦 | 切号后旧会话仍用旧账号（常驻 ACP/app-server 内存 token） | `GATE-ACCT-RESIDENT-RECYCLE` |
| C4 状态/存储结构混入明文身份与凭据 | 明文 email / raw token 落盘或出现在状态响应 | `GATE-ACCT-NO-PLAIN-SECRET` |

排障时**先归类到 C1~C4**，再进入下面的 SOP，可避免“按事件逐个打补丁”。

---

## 1. 分析与处理流程（标准 SOP）

### 1.1 现象分流（决定后续全部动作）

第一步永远是**分流**，不要直接改代码。

```
账号状态异常
├── ① 静态状态 = expired / refreshable ?
│   ├── 凭据文件含非空 refresh_token 且 access_token 已到期  →  假性过期（C1）
│   ├── 凭据文件无 refresh_token（或结构残缺 stub）         →  真性失效（需重登）
│   └── L2 在线探测返回 invalid_grant / revoked             →  真性失效（上游撤销，见 1.5）
├── ② 账号实际可用但新会话拿到旧身份                         →  进程残留污染（C3）
└── ③ 账号 A 的快照出现账号 B 的身份/凭据                    →  反向覆写 / 跨账号串号（C2）
```

判定要点（顺序固定）：

1. **看 `refresh_token` 存在性，不看 `access_token` 到期时间**：`access_token` 是分钟~小时级短期令牌，`refresh_token` 才是长期凭据。到期 ≠ 失效。
2. **看 `credentialShape`**：`api-key` / `stub` / `oauth` 三态互斥，`stub` 表示凭据文件结构不完整（不是“过期”）。
3. **区分静态判定（L1）与在线探测（L2）**：L1 只看本地结构+本地时间；`invalid_grant` 这类上游结论只能来自 L2。
4. **区分“文件事实”与“进程事实”**：磁盘凭据已切换，不等于正在跑的 ACP/app-server 已切换。

### 1.2 磁盘凭据结构脱敏核查

目标：**在不读取、不打印任何 secret 明文的前提下**确认凭据结构。

- 只用**结构探针**：读取 JSON → 仅输出 key 路径、`refresh_token` 是否非空（布尔）、`expiry` 时间、身份字段的**哈希**（`sha256(email)` 或 `sha256(account_id)`）。
- 禁止：`cat`/`jq .` 整份凭据、打印 `access_token`/`refresh_token`/`id_token` 任一子串、把凭据贴进 issue/日志/文档。
- 每个 Agent 的凭据字段形状不同，核查表（**只看结构，不看值**）：

| Agent | 凭据文件（相对 HOME） | access_token 路径 | refresh_token 路径 | 身份字段（→ 哈希） |
| --- | --- | --- | --- | --- |
| `agy` | `.gemini/oauth_creds.json` | `token.expiry` | `token.refresh_token` 或顶层 `refresh_token` | `id_token_email` |
| `claude` | `.claude/.credentials.json` | `claudeAiOauth.expiresAt` | `claudeAiOauth.refreshToken` | `claudeAiOauth` 内身份字段 |
| `codex` | `.codex/auth.json` | 内嵌 expiry | `tokens.refresh_token` | `tokens.account_id`（优先）/`tokens.login_owner_id` |
| `cmdc` | `~/.cmdc/...` 凭据文件 | 内嵌 expiry | `refreshToken` / `refresh_token` | `email` |

- 核查入口在代码侧已统一为两个函数，人工核查也用同一套语义：
  - `credentialHasRefreshToken(agent, name, data)` —— 是否存在有效 refresh token；
  - `credentialEmailHash(agent, name, data)` —— 身份哈希（空串表示“无可验证身份”）。

### 1.3 进程树 / 镜像 HOME 追踪

多 Agent 场景下同一个 Agent 会存在**多份 HOME 镜像**（operator / CloudCLI / Paseo / Orca 等）。凭据漂移往往来自“某个镜像被某个长驻进程改写”。

追踪步骤：

1. **列出所有镜像路径**：`s.accountTargetPaths(agent, names)` 给出规范 HOME 目标集合；`classifyHomeRole(home)` 区分 primary/镜像角色。
2. **逐镜像取 (结构、mtime、身份哈希)**，仅输出 `path + shape + mtime + identityHash 前 8 位`；**同一 Agent 若出现两个不同身份哈希 → 立即判定 C2 跨账号污染**。
3. **进程树定位写入者**：`/proc/<pid>/stat` 取 `ppid` + `/proc/<pid>/cmdline` 取命令行，按 `paseo` 根（`@getpaseo/`、`paseo daemon run`、bridge 自身 pid）做 BFS 求后代集合，再按 Agent 形态精准匹配：
   - `agy` → `agy acp`
   - `codex` → `codex app-server`
   - `claude` → `claude`（排除 `claude-code-router`）
   - `cmdc` → `cmdc`
4. **判定污染方向**：若某 live 文件的身份哈希 ≠ 活跃快照身份哈希，且其 mtime 更新 → 该 live 文件是**旧常驻进程回写**（不是“更新的好凭据”），必须拒绝采纳。

### 1.4 根治实施顺序（不可颠倒）

1. **先修状态机**（C1）：`deriveStaticStatus` 的到期分支先判 `hasRefresh` → `refreshable`，再判 `expired`；`fetchAgyQuota` 在置 `quotaStateExpired` 前同样先判 `credentialHasRefreshToken`。
2. **再加身份守卫**（C2）：
   - `ReconcileActiveAccountMirrors` 计算 `snapIdentity` 与 `liveIdentity`，只有 `sameIdentity` 且结构化 OAuth 才允许 live 候选晋升为 winner；非同一身份的文件被活跃快照覆盖修复。
   - `autoWritebackActiveAccountLocked` 要求快照身份非空（否则 `return false`，保持 `ACCOUNT_DRIFT` 严格性），且 live 身份必须等于快照身份，否则 `return false` 拦截。
   - `checkAccountSwitchLocked` 中 `autoWritebackActiveAccountLocked` **必须早于** `accountDriftPathsLocked` 执行，否则强切会先报漂移、丢弃老账号的最新刷新成果。
3. **再解耦进程态**（C3）：`switchAccount` 成功后调用 `recyclePaseoAgentBestEffort(agent)`，经宿主透明 `interop` 网关请求 Paseo `POST /api/v1/recycle-agent`；Paseo 侧 `recyclePaseoAgentProcesses(agent)` 仅遍历 Paseo 进程树后代、按 Agent 精准 `SIGTERM`，按需懒加载重建（**不做全量重启**，避免并发风暴与 refresh_token 重放风控）。
4. **最后守脱敏边界**（C4）：`store.Account` 只存 `EmailHash`（`json:"emailHash,omitempty"`），不存明文 `email`/token；`accountStatusInfo`/`accountHomeStatus` 只输出 `emailMasked`，响应中不出现 `"email":` / `"access_token":` / `"refresh_token":` / `"id_token":` 明文键。

### 1.5 双节点零停机热更验收 SOP

根治代码必须**在真机上以热更方式验收**，而不是只跑单测。

1. **两节点同时热更**：热更包推到两个节点，逐节点替换插件二进制/资源；验收窗口内两节点都保持对外可用（零停机）。
2. **在线接口验收（只读，不打明文）**：
   - `GET /accounts` → 校验每个账号 `state ∈ {valid, refreshable, expiring_soon, expired, revoked, api_key, stub, missing}`，且响应体**不含**明文 email/token 键。
   - `POST /accounts/quota`（当前生效账号）→ 校验带 `refresh_token` 的老账号不再被短路为 `quotaStateExpired`。
   - `POST /accounts/{id}/probe` → 对非活跃老账号隔离 L2 探测，刷新后回写快照。
3. **切号链路验收**：`POST /accounts/{id}/switch` → 响应必须含 `paseoRecycled`（数值），并在 warnings 里体现回收数量；随后在 Paseo 内新开会话，确认拿到**新账号**身份。
4. **残留进程反查**：切号后立即抓 `/proc` 的 `agy acp` / `codex app-server` 进程列表，确认旧进程已退出（或被重建为加载新凭据的进程）。
5. **镜像一致性反查**：切换完成后对每个 Agent 遍历全部镜像 HOME，身份哈希必须**唯一**（全部等于活跃快照身份哈希）。
6. **handler 签名反查（易漏点）**：真机报 400/空 body 时，优先怀疑路由读体方式——Paseo bridge 必须用 `await readBody(req, MAX_BODY_BYTES)`，不能手写 `req.on('data')`（与 bridge 读体中间件冲突，会拿到空 body 或挂起）。
7. **回滚就绪**：保留上一版热更包与快照备份；确认回滚后 `ACCOUNT_DRIFT` 保护仍然生效（回滚不得放宽身份守卫）。

---

## 2. 经验技巧（高复用）

### 2.1 OAuth 2.0：短期 access_token 与长期 refresh_token 必须分离判定

- 结论：**“到期”是一个关于 `access_token` 的事实，“失效”是一个关于 `refresh_token`（或上游撤销）的事实**，两者不得合并成一个布尔。
- 落地写法（Go）：
  ```go
  hasRefresh := credentialHasRefreshToken(agent, name, data)
  switch {
  case now.After(exp):
      if hasRefresh { info.State = accountStateRefreshable; return info } // 假性过期
      info.State = accountStateExpired; return info                        // 真性过期
  case exp.Sub(now) <= accountExpiringSoonWin:
      info.State = accountStateExpiringSoon
  }
  ```
- 反向坑：`expiresAt` 未来也不代表一定可用（refresh token 可能已被撤销）；这类结论只能由 L2 在线探测给出。
- 代码评审提问：**“这里判 `expired` 之前，问过 `refresh_token` 吗？”**

### 2.2 Refresh Token Rotation & Reuse Detection 的风控边界

- 主流 OAuth 提供方（Google 系 / Auth0 系等）在开启 Rotation 后：每次刷新返回**新** `refresh_token`，旧值立即失效；若旧值再次被使用，会被判定为 **reuse**，可能**连带撤销整个 token family**（用户被迫重新登录）。
- 直接推论（本项目的关键设计约束）：
  1. **切号前后不得并行刷新同一账号**：并发刷新同一 `refresh_token` 极易触发 reuse detection。这就是“不做全量重启、只按需 `SIGTERM` 回收”的根本原因——避免多个进程同时用同一旧 `refresh_token` 抢刷新。
  2. **刷新结果必须回写快照**：轮换后的新 `refresh_token` 若只留在 live HOME、没写回快照，下次收敛/切号就会回退到已失效的旧值 → 这正是 C2 的成因之一。
  3. **“更新的凭据”判定必须基于身份 + 结构化，而不是仅 mtime**：mtime 只能表达“谁后写”，不能表达“谁属于这个账号”。
  4. **强切（force）也要先回写**：先 `autoWritebackActiveAccountLocked` 保存老账号刷新成果，再走漂移拦截，避免用户为绕开漂移而永久丢失老账号的新 token。
  5. **不要做后台高频保活刷新**：对 Rotation 体系，定时刷新会把“低频可用”变成“持续消费 refresh_token”，风险收益比差；只在切号/探测时按需刷新。

### 2.3 身份哈希守卫（防跨账号回写 / 串号）

- 统一用**单向哈希**做身份比较：`sha256Hex(normalize(email))`；`codex` 用 `sha256Hex("codex:account_id:"+id)`。哈希同时满足“可比对”与“不泄露”。
- 三值语义必须写清：
  - `snapIdentity == liveIdentity` → 同一账号，允许采纳更新的 live 凭据；
  - `liveIdentity != "" && snapIdentity != "" && liveIdentity != snapIdentity` → **跨账号污染**，拒绝采纳、用活跃快照覆盖修复；
  - 任一侧为空 → **无可验证身份**，回写场景一律 `return false`（宁可报漂移，不可写错账号）。
- 评审要点：任何“覆盖凭据文件”的代码路径，必须能回答“这次覆盖的身份依据是什么”。

### 2.4 长驻子进程（ACP / app-server）与磁盘凭据解耦回收

- 现象：`agy acp`、`codex app-server`、`claude` 这类 ACP/app-server 进程启动时加载一次凭据并常驻内存；切号只换磁盘文件 → 旧进程继续用旧账号，且在旧 `access_token` 到期时用旧 `refresh_token` 刷新并**写回磁盘**（C3 → C2 的污染闭环）。
- 解法要点：
  1. **切号 = 换盘 + 回收进程**：`switchAccount` 成功后必须联动回收，返回体透出 `paseoRecycled` 便于验收。
  2. **精准回收**：只遍历 Paseo 进程树后代（bridge pid + `@getpaseo/` + `paseo daemon run` 根做 BFS），只匹配目标 Agent 的常驻形态，`SIGTERM` 优雅退出。
  3. **按需懒加载重建**：不重启 Paseo daemon，不清空会话存储；下一条消息自然拉起新进程加载新凭据。
  4. **best-effort 语义**：回收失败不阻断切号（记 warning），但必须留痕。
- 附带坑：回收接口本身必须能读到 JSON body。`bridge.js` 内路由必须 `await readBody(req, MAX_BODY_BYTES)`；手写 `req.on('data')` 会与统一读体中间件冲突（body 已被消费），表现为“切号成功但回收数为 0”或 400。

### 2.5 真机热更验收：反查 handler 签名与读体契约

- 静态测试通过 ≠ 真机可用。热更验收必须**从外部接口打进去**（`GET /accounts`、`POST /accounts/{id}/switch`、`POST /api/v1/recycle-agent`）。
- 常见“只在真机复现”的三类问题：
  1. **读体方式错**：`req.on('data')` vs `await readBody(req, ...)` → body 为空。
  2. **进程残留**：接口返回成功但 `/proc` 里旧进程仍在。
  3. **镜像未收敛**：活跃 HOME 已更新，其他镜像仍是旧身份（或反之被旧进程覆写）。
- 验收记录只写**哈希前缀 + 状态枚举 + 进程数**，不写凭据内容。

---

## 3. 通用脚本

### 3.1 脱敏凭据 schema 核查（人工/CI 通用，只输出结构）

> 只读结构，**不输出任何 token/email 明文**；输出身份哈希前 8 位用于跨镜像比对。

```bash
# 用法: node -e '<脚本>' <agent> <credential-file>
# 输出: {shape, hasRefresh, expiresAt, identityHash8, mtime}
node -e '
const fs=require("fs"),crypto=require("crypto");
const [agent,file]=process.argv.slice(1);
const raw=fs.readFileSync(file,"utf8");
let p={};try{p=JSON.parse(raw)}catch{}
const s=(v)=>(typeof v==="string"&&v.trim()?v.trim():"");
const h=(v)=>v?crypto.createHash("sha256").update(v.toLowerCase()).digest("hex").slice(0,8):"";
let hasRefresh=false,exp="",ident="",shape="stub";
if(agent==="agy"){const t=p.token||{};hasRefresh=!!(s(t.refresh_token)||s(p.refresh_token));exp=s(t.expiry);ident=s(p.id_token_email);shape=t.access_token||t.refresh_token?"oauth":(p.api_key||p.gemini_api_key?"api-key":"stub");}
else if(agent==="claude"){const o=p.claudeAiOauth||{};hasRefresh=!!s(o.refreshToken);exp=o.expiresAt?new Date(Number(o.expiresAt)).toISOString():"";ident=s(o.email);shape=o.accessToken||o.refreshToken?"oauth":"stub";}
else if(agent==="codex"){const t=p.tokens||{};hasRefresh=!!s(t.refresh_token);ident=s(t.account_id)||s(t.login_owner_id);shape=t.access_token||t.refresh_token?"oauth":"stub";}
else if(agent==="cmdc"){hasRefresh=!!(s(p.refreshToken)||s(p.refresh_token));exp=s(p.expiry);ident=s(p.email);shape=hasRefresh?"oauth":"stub";}
console.log(JSON.stringify({agent,shape,hasRefresh,expiresAt:exp,identityHash8:h(ident),mtime:fs.statSync(file).mtime.toISOString()}));
' agy "$HOME/.gemini/oauth_creds.json"
```

要点：脚本只输出 `hasRefresh` 布尔、时间、哈希前缀——可直接贴进排障记录。

### 3.2 多节点在线接口验收脚本（零依赖，只读）

```bash
# 用法: AGENTS_HUB_TOKEN=*** node -e '<脚本>' http://node1:8080 http://node2:8080
node -e '
const nodes=process.argv.slice(1),tok=process.env.AGENTS_HUB_TOKEN||"";
const j=async(u,opt={})=>{const r=await fetch(u,{...opt,headers:{Authorization:"Bearer "+tok,"Content-Type":"application/json",...(opt.headers||{})}});return {status:r.status,body:await r.json().catch(()=>null)};};
const forbidden=["\"email\":","\"access_token\":","\"refresh_token\":","\"id_token\":"];
(async()=>{
  for(const base of nodes){
    const acc=await j(base+"/api/v1/accounts");
    const raw=JSON.stringify(acc.body||{});
    const leak=forbidden.filter(k=>raw.includes(k));
    const states=(acc.body?.accounts||[]).map(a=>`${a.id}:${a.state}${a.emailMasked?"":"(noMask)"}`);
    console.log(JSON.stringify({node:base,status:acc.status,states,plaintextLeak:leak}));
    const sw=await j(base+"/api/v1/accounts/"+(process.env.PROBE_ACCOUNT_ID||"")+"/switch",{method:"POST",body:JSON.stringify({force:false})});
    console.log(JSON.stringify({node:base,switchStatus:sw.status,paseoRecycled:sw.body?.paseoRecycled}));
  }
})();
'
```

（把 token 放环境变量，禁止写进命令历史或文档。）

### 3.3 本任务新增门禁脚本用法

```bash
# 直接执行；退出码 0 = 全部通过，非 0 = 有违规并逐条打印 [规则] 文件: 定位
node scripts/check-agent-account-lifecycle-gates.mjs
```

脚本为零依赖 Node ESM，导出 `extractGoFunction` / `extractGoStruct` / `runAllChecks` / `runChecksOn`（`runChecksOn(files)` 可注入变异源码做门禁自检/回归）。

**4 条门禁的机检内容**：

| 门禁 | 检查对象 | 关键断言 |
| --- | --- | --- |
| `GATE-ACCT-REFRESHABLE` | `account_status.go`（`credentialHasRefreshToken`、`deriveStaticStatus`）+ `account_quota.go`（`fetchAgyQuota`） | 必须覆盖 4 个 Agent 的 refresh 字段；`deriveStaticStatus` 必须 `hasRefresh := credentialHasRefreshToken(...)`，且到期分支内 `refreshable` 判定先于 `expired`、并以 `if hasRefresh {` 守卫；`fetchAgyQuota` 必须在 `quotaStateExpired` 前调用 `credentialHasRefreshToken` |
| `GATE-ACCT-IDENTITY-GUARD` | `account_status.go`（`credentialEmailHash`）+ `accounts.go`（`ReconcileActiveAccountMirrors`、`autoWritebackActiveAccountLocked`、`checkAccountSwitchLocked`） | `credentialEmailHash` 必须返回 SHA-256 并覆盖 `id_token_email` 与 `tokens.account_id`；收敛必须计算 `snapIdentity`/`liveIdentity` 且晋升前置 `if sameIdentity &&`；回写必须有 `liveEmail == "" \|\| snapEmail != liveEmail { return false` 与 `snapEmail == "" { ... return false`；`checkAccountSwitchLocked` 中回写必须先于漂移检查 |
| `GATE-ACCT-RESIDENT-RECYCLE` | `accounts.go`（`switchAccount`、`recyclePaseoAgentBestEffort`）+ `plugins/paseo/lib/bridge.js` | 切号必须调用 `recyclePaseoAgentBestEffort` 并透出 `paseoRecycled`；必须打到 `/api/v1/recycle-agent`；bridge 必须有 `recyclePaseoAgentProcesses`（`/proc` + `cmdline` + `SIGTERM` + `agy acp` / `codex app-server`）；`POST /api/v1/recycle-agent` 路由必须 `await readBody(req,` 且禁止 `req.on('data'|'end')` |
| `GATE-ACCT-NO-PLAIN-SECRET` | `internal/store/accounts.go`（`Account`、`AccountsState`）+ `account_status.go`（`accountStatusInfo`、`accountHomeStatus`） | 禁止明文 `Email`/`AccessToken`/`Token`/`RefreshToken`/`Password`/`Secret`/`APIKey` 字段；必须保留 `EmailHash`（`json:"emailHash,omitempty"`）；状态结构禁止明文 `Email` 与任何 token 字段、必须保留 `emailMasked`；模块必须实际使用 `maskEmail`/`sha256Hex`；响应不得出现 `"email":`/`"access_token":`/`"refresh_token":`/`"id_token":` 明文键 |

**是否挂载到 `scripts/verify-fast.mjs`：评估结论与理由**

- 适合挂载：`verify-fast.mjs` 已在 `[6/7]` 段集中串行挂载同类静态门禁（`check-plugin-security-gates.mjs`、`check-tts-and-learning-plugin-gates.mjs`、`check-notify-center-gates.mjs`），本门禁与其风格、耗时量级（毫秒级、纯文本扫描、零依赖）完全一致，不引入 dotnet/go 依赖。
- 建议的最小接入（一行，位于 `check-notify-center-gates.mjs` 之后）：
  ```js
  runStep('[6/7] Agent Account Lifecycle Root-Cause Gate', process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-agent-account-lifecycle-gates.mjs')]);
  ```
- 本次**未改动** `verify-fast.mjs`：任务约束将写入范围限定为本经验书与门禁脚本，避免在未同步调整 `[6/7]` 步数计数/文档清单的情况下改动共享快检入口。上述 diff 可直接复用，属后续一次性接线工作。

---

## 4. 典型问题与解法（按共性根因合并）

### 4.1 C1 状态机把短期令牌到期判成账号过期

- **表现**：老账号（`agy`/`claude`/`codex`/`cmdc`）明明还能用，UI 却标红 `expired`，用户被迫重新登录；额度查询直接返回“本地 OAuth 凭据已过期且无 refresh_token”。
- **根因**：静态状态机只看 `expiresAt`，`now.After(exp)` 即置 `expired`，未询问 `refresh_token`；额度查询同理，把可续期账号短路成 `quotaStateExpired`。
- **解法**：引入统一的 `credentialHasRefreshToken` 并让到期分支二分为 `refreshable` / `expired`；额度查询在置 expired 前先做同一判定。
- **防复发**：`GATE-ACCT-REFRESHABLE`（含“refreshable 必须先于 expired”顺序断言）。

### 4.2 C2 凭据收敛/回写缺少身份守卫 → 反向覆写与跨账号串号

- **表现**：账号 A 的快照里出现账号 B 的身份；切号后刚刷新的老账号凭据丢失；重启后回退到已失效的旧 token。
- **根因（同一根因的三种形态）**：
  1. 多 HOME 收敛只按“结构化优先 + mtime/expiry 择优”选 winner，旧常驻进程写回的旧账号文件因 mtime 更新而被采纳；
  2. 切号前不回写 live 中的最新刷新态，强切丢弃老账号新 token；
  3. 回写不校验身份，live 若是别的账号会被写进当前账号快照。
- **解法**：`credentialEmailHash` 统一身份；收敛要求 `sameIdentity` 才允许 live 晋升（否则用活跃快照覆盖修复）；回写要求快照身份非空且与 live 身份相等（否则 `return false` 交回 `ACCOUNT_DRIFT`）；回写必须早于漂移检查。
- **防复发**：`GATE-ACCT-IDENTITY-GUARD`。

### 4.3 C3 凭据“磁盘态”与“进程态”未解耦 → 长驻进程残留

- **表现**：切号接口成功，但 Paseo 中部分会话仍用上一个账号；一段时间后磁盘凭据又被“刷回”旧账号。
- **根因**：ACP/app-server 常驻进程启动时加载一次凭据到内存，切号只换盘；旧进程在旧 `access_token` 到期时用旧 `refresh_token` 刷新并写回磁盘（与 C2 形成污染闭环）。
- **解法**：`switchAccount` 成功后经 `interop` 调 Paseo `POST /api/v1/recycle-agent`；Paseo 侧按进程树 + Agent 形态精准 `SIGTERM`，按需懒加载重建；返回 `paseoRecycled`。路由读体统一 `await readBody(req, MAX_BODY_BYTES)`。
- **防复发**：`GATE-ACCT-RESIDENT-RECYCLE`（含读体契约断言）。

### 4.4 C4 状态/存储结构泄露明文身份与凭据

- **表现**：账号元数据文件出现明文 email；状态接口响应出现明文 email 或 raw token 键。
- **根因**：存储结构与响应结构未强制“只存哈希、只回脱敏”，靠调用方自觉。
- **解法**：`store.Account` 仅保留 `EmailHash`；状态结构仅 `emailMasked`；模块级强制使用 `maskEmail` / `sha256Hex`。
- **防复发**：`GATE-ACCT-NO-PLAIN-SECRET`。

### 4.5 现有基础设施与第三方方案复用性评估（业界对比）

| 方案 | 能解决什么 | 在本项目容器化场景下的取舍 |
| --- | --- | --- |
| **现有基础设施（本项目）**：`agents-hub` 快照目录 `account-snapshots/` + 多 HOME 镜像 + `credentialHasRefreshToken`/`credentialEmailHash` + `interop` 网关 + Paseo 进程树回收 | 多 Agent 多账号、多 HOME 镜像、容器内无桌面会话、按需切换 | **主路径（采纳）**。已经覆盖身份守卫、快照原子写、漂移保护；增量改造成本最低，且与 `ACCOUNT_DRIFT` 语义天然一致 |
| **`golang.org/x/oauth2` 的 `TokenSource` / `ReuseTokenSource`** | 进程内把 `access_token` 过期自动刷新并缓存，线程安全 | **局部可借鉴，不整体替换**。`ReuseTokenSource` 的“先复用、临近过期再刷新、单飞刷新”正是我们需要的进程内语义；但它假定**单进程独占一份凭据**，无法解决多 HOME 镜像一致性、身份哈希守卫、跨进程（Paseo 常驻子进程）协调，也无法阻止 Rotation 下的并发刷新。可将其并发模型（single-flight + 过期缓冲窗口）吸收进 `credentialHasRefreshToken`/探测路径，而不是把凭据所有权交给它 |
| **OS Keyring / Secret Service（gnome-keyring、keyctl、Windows Credential Manager）** | 把 refresh_token 从明文文件移入受保护的系统密钥库 | **不采纳为唯一凭据源**。容器/无桌面会话下 Secret Service 常不可用；且 CLI 原生 Agent（`agy`/`codex`/`claude`）自身读写固定 HOME 下的文件，强行改源会与 CLI 冲突。可作为**未来可选的加密后端**（文件内容加密后再落 `account-snapshots/`），但身份守卫、镜像收敛、进程回收三件事与后端无关，必须先做 |
| **HashiCorp Vault / 1Password CLI / `pass` 等外部密钥管理** | 集中托管、审计、动态租约、跨节点同步 | **不采纳为运行时依赖**。引入外部服务依赖（网络、凭据引导、故障域）与“双节点零停机热更、容器自包含”的部署模型冲突；且 OAuth refresh_token 是**有状态轮换凭据**，Vault 类“动态租约”模型与 Rotation + Reuse Detection 不匹配（外部重复读取/刷新会触发 reuse 撤销）。仅在需要**跨节点统一审计**时考虑以只写方式导出哈希/事件，不托管 token |
| **自建集中式“账号代理进程”（单一 owner 独占 refresh）** | 从根本上消除多进程并发刷新与 reuse 风险 | **方向正确但成本高**，需要重写 Agent CLI 的凭据读取路径（不可行，CLI 只认文件）。因此采用**折中**：以“切号即回收常驻进程 + 单飞刷新 + 身份守卫”在文件模型下逼近单一 owner 语义 |
| **`oauth2` + 本地加密文件 + `flock` 文件锁（业界常见组合）** | 进程间互斥刷新、避免 reuse | **可增量吸收**：在按需刷新/探测路径上加文件锁（`flock`）实现跨进程单飞；与本项目“不做后台高频保活”原则一致，风险可控。已纳入后续演进建议，不在本次改动范围 |

**结论**：本项目的**文件快照 + 多 HOME 收敛 + 身份哈希守卫 + 进程回收**架构在容器化、多 Agent、CLI 强绑定 HOME 的约束下是正确的主路径；`golang.org/x/oauth2` 仅借鉴其 single-flight/过期窗口思想，OS Keyring 与 Vault 类方案作为可选加密/审计后端，不作为运行时必需依赖。

---

## 5. 验收清单（可直接复用）

- [ ] `node scripts/check-agent-account-lifecycle-gates.mjs` 退出码 0
- [ ] 带 `refresh_token` 的到期账号状态为 `refreshable`（非 `expired`），额度查询不短路为 expired
- [ ] 跨账号 live 文件不会污染活跃快照；无身份文件触发 `ACCOUNT_DRIFT` 而非静默回写
- [ ] `POST /accounts/{id}/switch` 返回 `paseoRecycled`；切号后 `/proc` 无旧 `agy acp` / `codex app-server`
- [ ] `POST /api/v1/recycle-agent` 能正确读到 JSON body（`await readBody`），不再出现空 body/400
- [ ] `GET /accounts` 响应不含明文 email/token 键，仅有 `emailMasked`
- [ ] 双节点热更期间接口持续可用；全镜像 HOME 身份哈希唯一
