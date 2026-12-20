# 02. Web / API / MCP / 插件网关处理流程与架构设计模式

> 本文档提炼统一认证授权体系中的**核心领域模型、5 条端到端处理流程**以及**高并发/高安全工程实现技巧**，供后续项目直接参照或按需裁剪。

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

## 7. 高并发与高安全底层实现技巧速查

| 场景 | 推荐实现 | 避免的反模式 |
| :--- | :--- | :--- |
| **敏感文件落盘**（`admin.json`、`jwt-secret.key`） | 写同目录 `.tmp` → Linux `UnixFileMode.UserRead \| UserWrite` (`0600`) → `File.Move(..., overwrite: true)` | 直接 `File.WriteAllText`（半写损坏 + 默认 `0644` 权限过宽） |
| **热配置内存读取**（`AdminAccount`） | `record` 不可变对象 + `Volatile.Read` / `Interlocked.Exchange` | 多线程直接修改可变实体属性或无锁读脏数据 |
| **所有密钥/密码/BasicAuth 比对** | `CryptographicOperations.FixedTimeEquals(utf8A, utf8B)`（先比长度） | `string.Equals(secretA, secretB)`（时序侧信道风险） |
| **JWT 签名密钥轮换** | JSON 密钥环 `{ current: {kid, key}, previous: {kid, key} }` + `IssuerSigningKeyResolver` 按 `kid` 匹配 | 单密钥硬替换（轮换瞬间踢掉全站在线用户） |
| **Native AOT JSON 序列化** | 全部 DTO 注册到 `[JsonSerializable]` 源生成上下文并显式传 `JsonTypeInfo` | 反射版 `JsonSerializer.Serialize(obj)`（AOT 运行时崩溃） |
| **登录防爆破锁定时间** | 全程 `DateTimeOffset.UtcNow` + 成功登录后清空计数 + 失败计数带窗口重置 | 本地时区 `DateTime.Now`（夏令时/容器时区漂移异常） |
