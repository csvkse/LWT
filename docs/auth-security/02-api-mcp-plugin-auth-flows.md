# 02. Web / API / OAuth / MCP / 插件网关处理流程与架构设计模式

> 本文档提炼统一认证授权体系中的**核心领域模型、7 条端到端处理流程**以及**高并发/高安全/跨平台工程实现技巧**，供单租户与多用户 OAuth/OIDC 项目直接参照或按需裁剪。

---

## 1. 核心领域模型：全链路统一 `CallerIdentity`

避免不同中间件各自往 `HttpContext.Items` / `Claims` 塞零散字段，用不可变记录作为全链路单一真实源：

```csharp
public enum CallerKind
{
    Anonymous = 0,
    AdminSession = 1,   // 管理员 JWT（HttpOnly Cookie 或 CLI Bearer）
    AgentMaster = 2,    // 集群主控节点（AgentModeGateMiddleware）
    ApiKey = 3,         // 第三方/Agent 细粒度 API Key
    PluginInternal = 4, // 内部插件互调（X-LWT-Internal-Secret）
    ResourceTicket = 5, // 短寿命资源票据（tkt_*，仅限 GET/HEAD/WS）
}

public sealed record ResourceBoundary(
    string? AllowedPaths,
    string? AllowedHostIds,
    string? AllowedCommandIds,
    FrozenSet<string>? AllowedMcpTools,
    bool AllowAllMcpTools);

public sealed record CallerIdentity(
    CallerKind Kind,
    string SubjectId,
    string DisplayName,
    string? SecurityStamp,
    string? TokenJti,
    string? ApiKeyId,
    bool FromCookie,
    FrozenSet<string> Scopes,
    ResourceBoundary Boundary);
```

### 为什么这套模型具备高扩展性与高性能？
- **零表变更扩展模块**：API Key 权限收口为单列 `Scopes` JSON 数组（如 `["api:access","mcp:invoke","plugins:access","audit:read"]`），后续每增加一个新业务域，只需在 `ApiScopes` 追加一个常量并在中间件登记一行映射，无需 `ALTER TABLE` 新增布尔列。
- **预解析边界消除热路径分配**：`ApiKeyService` 在加载入 `5 分钟 TTL` 内存缓存时一次性解析 `Scopes`（`FrozenSet<string>`）与 `AllowedMcpTools`（`FrozenSet<string>` + `AllowAllMcpTools`），每次 REST / MCP 请求都是 O(1) 零分配查询。

---

## 2. 流程一：浏览器管理员登录、滑动续约、改密与真退出

```mermaid
sequenceDiagram
    autonumber
    participant Browser as 浏览器 SPA (零 localStorage JWT)
    participant RL as RateLimiter + Lockout
    participant Auth as AuthController
    participant Cred as AdminCredentialService (0600)
    participant Rev as TokenRevocationService (SQLite+Mem)
    participant MCP as McpEndpoints

    Browser->>RL: POST /api/Auth/Login {userName, password}
    RL->>Auth: 通过 auth-strict (60次/5min) & UTC 锁定检查
    Auth->>Cred: PasswordHasher.Verify (PHC PBKDF2-SHA256 600k)
    Cred-->>Auth: 校验通过，返回当前 SecurityStamp
    Auth-->>Browser: Set-Cookie: lwt_token=<jwt>; HttpOnly; SameSite=Lax (+ JSON {token, expiresAt} 供 CLI)

    Note over Browser,Auth: 后续同源请求 fetch(..., { credentials: 'same-origin' }) 自动携带 Cookie

    Browser->>Auth: POST /api/Auth/Logout { allSessions }
    alt allSessions = false (单设备退出)
        Auth->>Rev: RevokeAsync(jti, exp) 写入 SQLite revoked_token + 内存黑名单
    else allSessions = true 或 ChangeCredential (全设备失效)
        Auth->>Cred: RotateSecurityStamp() 原子覆写 admin.json (0600)
        Auth->>Rev: ClearAllAsync() & RevokeBySecurityStamp(oldStamp)
        Auth->>MCP: DisconnectByOwner(AdminSession, userName) 立即踢断 SSE
    end
    Auth-->>Browser: Delete-Cookie: lwt_token (Max-Age=0)
```

### 关键工程技巧
- **全站 Cookie 优先且不劫持第三方子应用 Header**：
  - 在 `JwtBearerEvents.OnMessageReceived` 中：
    1. 若请求已由 `AgentMaster` 认证，直接跳过；
    2. 若 `Authorization: Bearer lwt_*`（属于 API Key 前缀），直接跳过交给 `ApiKeyMiddleware`；
    3. `/plugins/*` 路径下**优先读取 `lwt_token` Cookie**，避免第三方插件前端发送自己的 `Authorization` 头时被宿主 JWT 处理器抢占报错；
    4. 其他路径若无 `Authorization: Bearer`，自动回退读取 `lwt_token` Cookie；
    5. **绝对不读取 `Request.Query["token"]`**。
- **同源 Cookie CSRF 守卫（`CsrfOriginGuardMiddleware`）**：
  - 仅在 `caller.FromCookie == true` 且方法为 `POST`/`PUT`/`PATCH`/`DELETE` 时触发。
  - 若 `Sec-Fetch-Site` 为 `cross-site` 直接 `403`；若存在 `Origin` 头则要求其 `Authority` 严格等于 `Request.Host`（否则 `403`）；纯 CLI / Bearer / API Key 请求零额外开销。
- **前后端最小改动协同**：
  - 浏览器 SPA 在 `main.js` 启动时直接调用 `GET /api/Auth/Check`（`credentials: 'same-origin'`）还原 `auth.authenticated` 内存态；
  - `POST /api/Auth/Login` 同时返回 JSON `{ token, expiresAt, userName }` 与 `Set-Cookie`，让运维脚本、自动化测试与浏览器 SPA 无缝共存。

---

## 3. 流程二：REST API + API Key 三级权限裁决

```mermaid
flowchart TD
    A["ExtractKeyFromHeaders\n仅 X-Api-Key 或 Authorization: Bearer lwt_*"] -->|缺失| B["/mcp -> 401\n其余放行给 [Authorize]/网关"]
    A -->|存在| C["ApiKeyService.ValidateWithBoundaryAsync\nSHA-256 查 5m TTL 缓存\n校验 IsEnabled & ExpiresAt"]
    C -->|无效| D["401 Unauthorized"]
    C -->|有效| E["一级：通道裁决\n/api -> api:access\n/mcp -> mcp:invoke"]
    E -->|拒绝| F["403 Forbidden"]
    E -->|通过| G["二级：模块与路径裁决\n管理路由一律禁止 API Key\n/api/Logs & /api/History -> audit:read\n/plugins/* -> plugins:access + 防穿越 IsPathPermitted"]
    G -->|通过| H["三级：控制器/策略引擎细粒度裁决\nCommandsController.BatchExecute 逐条查 AllowedCommandIds\nRemoteHosts 查 AllowedHostIds\nISecurityPolicyEngine 拦截高危命令/路径"]
```

### 关键工程技巧
- **防穿越 HTTP 路径匹配（`TryNormalizeSafeHttpPath`）**：
  1. 先对原始字符串做特征拦截：包含 `\`, `..`, `%2e`, `%2f`, `%5c`, `%25`（双重编码）或 ASCII 控制字符一律返回 `false`；
  2. 解码一次后再次拒绝 `..` 与 `\`；
  3. 前缀通配 `/plugins/remote-build/*` 严格要求请求路径等于 `/plugins/remote-build` 或以 `/plugins/remote-build/` 开头，彻底杜绝 `/plugins/remote-build2` 越权。
- **缓存失效双清**：`ApiKeyService.InvalidateCache(keyHash, keyId)` 同步清理 `_cache` 与 `_lastTouched`，且禁用/删除 Key 时同时调用 `policyEngine.InvalidateCache()` 与 `McpEndpoints.DisconnectByOwner(CallerKind.ApiKey, id)`。

---

## 4. 流程三：MCP Streamable HTTP & SSE 安全隔离与并行发现

```mermaid
sequenceDiagram
    autonumber
    participant Agent as AI Agent / MCP Client
    participant MW as ApiKeyMiddleware
    participant Ep as McpEndpoints
    participant Eng as McpServerEngine
    participant Dyn as DynamicPluginMcpToolProvider

    Agent->>MW: GET /mcp/sse (Header: X-Api-Key)
    MW-->>Ep: 注入 CallerIdentity(ApiKey, id, Boundary)
    Ep->>Ep: PruneIdleSessions(>15m) & 校验 Sessions < 128
    Ep->>Ep: 创建 BoundedChannel(256) 并绑定 Owner(Kind, SubjectId, Stamp)
    Ep-->>Agent: SSE event: endpoint -> /mcp/message?sessionId=xxx

    Agent->>Ep: POST /mcp/message?sessionId=xxx (<= 2 MiB)
    Ep->>Ep: 校验 Caller == Session.Owner (不匹配 -> 403)
    Ep->>Ep: ReadBoundedBodyAsync(2 MiB) (超限 -> 413)
    Ep->>Eng: HandleRequestAsync(tools/list 或 tools/call)
    Eng->>Eng: Fail-Closed 校验 Boundary.AllowAllMcpTools / AllowedMcpTools
    Eng->>Dyn: GetToolsAsync / TryExecuteAsync
    Dyn->>Dyn: Task.WhenAll 并行探测各插件 + 注入 X-LWT-Internal-Secret
    Eng-->>Ep: McpRpcResponse
    Ep-->>Agent: 写入 BoundedChannel (慢消费者满队列则主动断连 503)
```

### 关键工程技巧
- **为什么 `AllowedTools` 必须 Fail-Closed？**
  - 当 API Key 创建表单或外部脚本漏传 `allowedTools` 或传 `[]` 时，Fail-Open 会静默授予全部高危 MCP 工具（终端执行、文件写入等）。
  - 统一规范为 JSON 数组：`"[]"` / `null` / 非法 JSON → 拒绝全部；`["*"]` → 允许所属模块全部工具；`["tool_a","tool_b"]` → 精确白名单。
- **反 DoS 组合拳**：
  - 严禁对网络流直接 `StreamReader.ReadToEndAsync()`；统一使用分块 `MemoryStream` 读取，超过 `MaxRpcBodyBytes`（2 MiB）立即中断并返回 `413 Payload Too Large`。
  - SSE 推送通道改为 `Channel.CreateBounded<string>(256)`，当 `TryWrite` 返回 `false` 时立即 `Terminate()` 并移除慢消费者会话。

---

## 5. 流程四：短效资源票据（替代 URL `?token=`）

针对**同源浏览器无法覆盖的极少数场景**（例如：用户点击「复制外链到 VLC/MPV 外部播放器」、第三方下载器拉取文件、跨上下文媒体直链），用 `ResourceTicketService` + `ResourceTicketMiddleware` 替代长效 JWT：

| 维度 | 旧方案（`?token=<admin-jwt>`） | 新方案（同源 Cookie + `?ticket=tkt_*`） |
| :--- | :--- | :--- |
| **同源浏览器 `<img>`/`<video>`/WS/HLS** | 拼入长效管理员 JWT | **URL 零凭据**，浏览器自动携带 `HttpOnly` Cookie |
| **外部播放器 / 独立下载器** | 拼入长效管理员 JWT | 调用 `POST /api/Auth/Ticket` 签发短效 `tkt_`（48 hex） |
| **权限范围** | 整站全量管理员权限（含删库/改密） | 严格绑定**单一路由路径 + 精确 `scopeKey`**（文件路径或 HLS sessionId），且仅限 `GET`/`HEAD`/WS |
| **防重放与失效** | 泄露后数天内无限复用 | `SingleUse` 用 `Interlocked.Exchange` 原子单次消费即毁；`Windowed` 绑定 `SecurityStamp`，改密/全退立即作废 |

---

## 6. 流程五：插件与反代网关出站头安全策略

所有插件反代（YARP `subpath_proxy`、`http_reverse_proxy`、`sse`、控制面转发以及旧式 `/plugins/{id}/*` 网关）全部收口至单一策略类 `PluginOutboundHeaderPolicy`：

```text
入站请求
  │
  ├─► Step 1: 无条件剥离全部入站 X-LWT-* 头（阻断客户端伪造 X-LWT-Auth-User / X-LWT-Internal-Secret）
  │
  ├─► Step 2: 依据路由鉴权模式裁决出站密钥：
  │      • auth == "none" / AuthType == "Anonymous" / AuthType == "PublicPath"  ──► resolvedSecret = null（严禁注入！）
  │      • platform_session / AdminSession / ApiKey / secret_token / bearer_token ──► resolvedSecret = plugin.InternalSecret
  │
  └─► Step 3: 仅当 resolvedSecret 非空时注入 X-LWT-Internal-Secret
```

---

## 7. 流程六：多用户双 Token RTR + 双向 OAuth/OIDC + 阶梯 MFA（Step-Up）

适用于包含**多用户注册、TOTP/Passkey 强二因子、外部 OAuth 联邦登录（GitHub/Google）以及自建 OAuth 2.1 / OIDC 授权服务器（OpenIddict）**的系统：

```mermaid
sequenceDiagram
    autonumber
    participant SPA as 多 SPA 浏览器 (/app, /spa)
    participant Auth as AuthController + CredentialBoundary
    participant RTR as DualTokenAuthService (CAS + FamilyId)
    participant StepUp as StepUpVerificationService
    participant OAS as OpenIddict AS (/connect/token, /logout)

    SPA->>Auth: POST /api/Auth/Login {userName, password}
    Auth->>Auth: 校验 auth_login 限流 & LockoutEndUtc (423 + Retry-After)
    alt 账号已启用 TOTP / Passkey
        Auth->>StepUp: CreateSession(scope="auth:login:mfa")
        Auth-->>SPA: 200 {mfaRequired:true, challengeId} (绝不下发任何 Cookie)
        SPA->>Auth: POST /api/Auth/Login/Mfa {challengeId, method, proof}
    end
    Auth->>RTR: IssueInitialTokenPair(serverFp="UA|IP")
    Auth-->>SPA: Set-Cookie: infiniweb_at (HttpOnly, Lax, /, 5~15m)<br/>Set-Cookie: infiniweb_rt (HttpOnly, Strict, /api/Auth, 14d)

    Note over SPA,RTR: Access Token 过期 -> 401 -> 跨 Tab 锁静默轮换
    SPA->>Auth: POST /api/Auth/Refresh (自动带 infiniweb_rt + Origin/Sec-Fetch-Site)
    Auth->>Auth: CredentialBoundary CSRF 同源校验 (跨站 -> 403)
    Auth->>RTR: CAS 原子轮换 (强制 Rotate=true, 10s 宽限期防多 Tab 抖动)
    alt 检测到不同指纹重放已轮换 RT
        RTR->>RTR: RevokeEntireFamily(familyId) 全族连坐吊销
    end
    Auth-->>SPA: 200 + 刷新 infiniweb_at & infiniweb_rt 双 Cookie

    Note over SPA,OAS: OAuth AS 与主站登出联动
    SPA->>Auth: POST /api/Auth/Logout
    Auth->>RTR: RevokeByRawToken(rt)
    Auth->>OAS: RevokeSessionAsync(Identity.Interactive) + 删全套 Cookie
```

### 关键设计要点
1. **双 `HttpOnly` Cookie 最小作用域隔离**：
   - `AccessToken` Cookie（如 `infiniweb_at`）：`HttpOnly; SameSite=Lax; Path=/; Secure=Request.IsHttps`，短生命周期（5~15m），覆盖 `/api/*`、同源 WebSocket 与多 SPA 共享登录态。
   - `RefreshToken` Cookie（如 `infiniweb_rt`）：`HttpOnly; SameSite=Strict; Path=/api/Auth; Secure=Request.IsHttps`，绝不随普通业务/静态请求发送。
   - **API/CLI 兼容不破坏**：`Login`/`Refresh` 响应体仍可保留 JSON `{ accessToken, refreshToken }` 供 CLI、移动端与集成测试使用；`RequestCredentials.Read` 遵循**显式 `Authorization`/API Key Header 优先、无 Header 时回退读 `infiniweb_at`（标记 `FromCookie=true`）**，避免浏览器的后台 Cookie 与 Swagger/API Key 头产生 `400 ambiguous_credentials`。
2. **Cookie CSRF 守卫同时覆盖 `at` 与 `rt`**：
   - 写请求（`POST`/`PUT`/`PATCH`/`DELETE`）凡经 `FromCookie`（`infiniweb_at`）或携带 `infiniweb_rt` 访问 `/Refresh`/`/Logout` 且无显式 `Authorization` 头时，强制校验 `Sec-Fetch-Site`（仅放行 `same-origin`/`none`）与 `Origin`/`Referer` 严格同源（含归一化默认端口 80/443），跨站一律 **`403 csrf_origin_rejected`**。
3. **未登录前置 Step-Up 与已登录 Step-Up 爆炸半径隔离**：
   - 忘记密码（`auth:password:reset`）、登录 MFA（`auth:login:mfa`）与匿名防刷（`auth:public:*`）连续失败仅锁定挑战会话与跨会话防刷窗口；**只有已登录会话内的敏感操作提权（`expectedUserId` 非空且非前置 Scope）连续失败才撤销在线会话**。
4. **OAuth 授权服务器生产加固**：
   - 生产环境通过配置加载持久化 X.509 PFX 签名/加密证书，仅在未配置时回退开发证书；
   - `/connect/token` 在 `authorization_code`、`refresh_token`、`device_code` 全授权类型下复核 `account.SecurityVersion`、`client.Status == Enabled` 及未撤销的 `OAuthAccountGrant`；
   - `/connect/logout` 撤销数据库交互会话并拒绝无 `id_token_hint` 的跨站 GET 登出；
   - 客户端注册回调校验 `RedirectUris` 与 `PostLogoutRedirectUris` 严格限制 `http`/`https`（即使在 `Development` 也禁止 `javascript:`/`data:`）。

---

## 8. 流程七：存量多 SPA 前端平滑退场 `localStorage`（Cookie-First 迁移模式）

当项目同时维护多个原生 ESM / Vue SPA（例如主站 `/app` + 后台管理 `/spa`）且存在既有客户端单元测试时，按以下 5 步即可零破坏完成 `localStorage` 令牌清零：

1. **启动与登出主动清理历史残留键**：模块初始化与 `clear()`/`doLogout()` 时显式 `localStorage.removeItem(...)` 清除所有旧键（`userToken`、`ddns_token`、`apijson_auth_token`、`legacyUserToken`），杜绝升级后旧 XSS 遗留凭证残留。
2. **令牌严格驻留内存（RAM-only）**：`auth.state.token` 与 `client.js` 中的 `memoryAccessToken` 仅存 JS 内存态（绝不读写 `localStorage`），用于当前标签页复制示例/显式 Header；页面刷新后内存清空完全正常。
3. **硬刷新保活与路由守卫协同**：
   - 切忌写 `if (auth.state.token && !auth.state.verified) await auth.init()`——因为刷新后 `auth.state.token` 为空字符串，会导致直接误跳 `/login`！
   - 正确写法：引入 `state.initialized` 标志，路由守卫与 `onMounted` 统一在 `!state.verified && !state.initialized` 时调用 `auth.init()` -> `GET /api/Auth/Me`（`credentials: 'same-origin'` 自动带 `HttpOnly` Cookie）-> 遇 `401` 自动触发 `navigator.locks` 跨 Tab 锁调用 `POST /api/Auth/Refresh` 并重放一次。
   - `isLoggedIn` 判定改为 `computed(() => state.verified)`（不再强依赖 `!!state.token`）。
4. **全量 `fetch` 统一 `credentials: 'same-origin'` 与空 Bearer 防御**：
   - 附件下载、SSE 实时通知（`connectRealtime`）、`/spa` 各子视图（Logs/Metrics/ConfigCenter）统一走 `authHeaders()` / `bearerHeaders()` + `credentials: 'same-origin'`，切忌硬拼 `'Bearer ' + store.authToken.value`（Cookie-only 刷新后 `authToken` 为空会导致发出畸形头 `Authorization: Bearer `）。
5. **原生 ESM 零构建项目的语法防踩坑**：
   - 无打包工具时，浏览器直接解析 ES Module，重复 `import { auth }` 会直接白屏报错 `Identifier 'auth' has already been declared`（而剥离 `import` 的 `new Function` 单元测试测不出来！）。
   - **铁律**：每次改完前端模块必须执行 `node --check <file>` 批量语法校验 + 真实浏览器（Playwright）冷启/硬刷新/跨 SPA SSO/退出验收。

---

## 9. 高并发、高安全与跨平台底层实现技巧速查

| 场景 | 推荐实现 | 避免的反模式 |
| :--- | :--- | :--- |
| **敏感文件落盘**（`admin.json`、`jwt-secret.key`、自签 `.pfx`/`.pwd`） | 写同目录 `.tmp` → Linux `UnixFileMode.UserRead \| UserWrite` (`0600`) → `File.Move(..., overwrite: true)` | 直接 `File.WriteAllText`（半写损坏 + 默认 `0644` 权限过宽） |
| **热配置内存读取**（`AdminAccount`、密钥环） | `record` 不可变对象 + `Volatile.Read` / `Interlocked.Exchange`；依赖 `IConfiguration` 时绑定 `IConfiguration.GetReloadToken()`（`IChangeToken`）缓存解析快照 | 多线程改可变对象；每请求通过反射重新绑定 `IConfiguration` 密钥环 |
| **JWT 类型快速识别（区分一/第三方 Token）** | 切片定位前两个 `.` → `Base64UrlEncoder.DecodeBytes` + `JsonDocument.Parse` 轻量检查 `alg`/`client_id`/`scope` | 每请求 `new JwtSecurityTokenHandler().ReadJwtToken(...)`（高 GC 分配） |
| **安全快照缓存防击穿与即时失效** | FusionCache 走 `GetOrSetAsync`（Single-Flight 防并发击穿），负结果用零时长避免缓存空洞；所有改密/改角色/禁启用/删号/全退路径显式调用 `_snapshotCache?.Invalidate(userId)` | 手写 `TryGet` + 查库 + `Set`（并发击穿 DB）；改状态后忘记驱逐快照缓存 |
| **API Key 缓存与 `LastUsedAt` 去抖** | 按需开关有界 TTL `MemoryCache`（如 30s）+ 全部写操作主动 `Invalidate`；`LastUsedAt` 60s 内存去抖并在请求内同步落库 | 每次请求同步 `UPDATE api_key SET LastUsedAt`；或在内存库测试环境下用无跟踪 `Task.Run` 写库导致连接释放竞态 |
| **所有密钥/密码/BasicAuth 比对** | `CryptographicOperations.FixedTimeEquals(utf8A, utf8B)`（先比长度） | `string.Equals(secretA, secretB)`（时序侧信道风险） |
| **JWT 签名密钥轮换** | JSON 密钥环 `{ current: {kid, key}, previous: {kid, key} }` + `IssuerSigningKeyResolver` 按 `kid` 匹配 | 单密钥硬替换（轮换瞬间踢掉全站在线用户） |
| **Linux/Windows 相对回调 URI 校验** | 先判 `redirect == expectedRelativePath`，仅 `!valid && !redirect.StartsWith("//") && Uri.TryCreate(..., UriKind.Absolute, out var uri) && !uri.IsFile` 才走绝对 URL 校验 | 直接 `if (Uri.TryCreate(redirect, UriKind.Absolute, out var uri))`（Linux 下 `/path` 误判为 `file://`） |
| **后量子算法（ML-KEM-768）跨平台兼容** | `Lazy<MLKemService>` + 优先 .NET 10 原生 `MLKem.IsSupported`，不支持（OpenSSL < 3.5）时自动回退 `BouncyCastle.Cryptography` 纯托管 FIPS-203 `MLKemParameters.ml_kem_768` | 静态字段直接 `MLKem.GenerateKey(...)`（旧 OpenSSL 容器 `TypeInitializationException` 永久瘫痪） |
| **本地/容器 TLS 证书零入库托管** | 外部未配路径时用内置 `CertificateRequest` 生成 RSA-2048 自签证书 + 32B 随机 `.pwd`（均 `0600`）存入 `App_Data/Certificates/`，临期（<7 天）自动轮换 | 把 `server.pfx` 与 `"Password": "ServerPassword123"` 提交到 Git |
| **Native AOT JSON 序列化** | 全部 DTO 注册到 `[JsonSerializable]` 源生成上下文并显式传 `JsonTypeInfo` | 反射版 `JsonSerializer.Serialize(obj)`（AOT 运行时崩溃） |
| **登录防爆破锁定时间** | 全程 `DateTimeOffset.UtcNow` / `TimeProvider` + 成功登录后清空计数 + 失败计数带窗口重置 | 本地时区 `DateTime.Now`（夏令时/容器时区漂移异常） |
