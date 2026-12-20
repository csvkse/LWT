# LinuxWebTool 统一认证、授权与插件鉴权架构重构方案（v2.0 最终审定·零历史兼容版）

> **制定日期**：2026-12-21  
> **版本**：v2.0（经软件工程终审、全仓调用链交叉验证定稿）  
> **核心红线**：**零历史兼容包袱** · **零新增第三方 NuGet 依赖** · **100% Alpine Native AOT 兼容** · **单一身份源（`CallerIdentity`）** · **默认失败关闭（Fail-Closed）**

---

## 1. 背景、设计目标与废除的历史包袱

### 1.1 工程目标
从软件工程扩展性与可维护性视角，彻底消除当前散落在控制器、中间件、WebSocket 端点、MCP 引擎与 4 条插件转发支路中的**重复验签、语义分叉、隐式放行与重启失忆漏洞**，建立内聚、可测试、由架构门禁自动守护的四层安全架构。

### 1.2 明确废除的历史兼容（Breaking Changes 清单）

| 序号 | 废除的历史包袱 | 替代标准方案 |
| :--- | :--- | :--- |
| 1 | 单轮固定盐 `SHA-256` 密码哈希与 `appsettings` 明文密码直比 | 唯一合法格式：PHC 标准 `$pbkdf2-sha256$i=600000$<salt>$<hash>` |
| 2 | 前端 `localStorage` 存 JWT + JS 手写 `document.cookie` | 浏览器统一走 `HttpOnly` Cookie（`credentials: 'same-origin'`）；仅无状态 CLI 脚本在内存中使用 `Login` 返回的 Bearer Token |
| 3 | URL 查询参数传长效凭据（`?token=<JWT>`、`?lwt_token=`、`?apiKey=`、`?key=`） | 同源请求（含 WebSocket / HLS / 预览）原生自动携带 `HttpOnly` Cookie；跨进程/外部播放器统一走短效 `ResourceTicket`（`?ticket=...`） |
| 4 | `DbSetup.Security.cs` 启动时将 `api_key.AllowedPaths` 迁移为文件策略并置 `NULL` | **立即废除该错误迁移代码**（该逻辑会在重启时清空 `/plugins/remote-build` 等 HTTP 路由作用域，造成严重越权） |
| 5 | `api_key` 表 10 个平铺布尔列 + 逗号拼接 `AllowedTools` + 空列表等价 `"*"` | 统一收敛为 **`Scopes` JSON 数组** + 显式 `["*"]` 通配；`null` 或 `[]` 一律拒绝（Fail-Closed） |
| 6 | `PluginIngressMiddleware.ForwardHttpRequestAsync` 旧非 YARP 转发分支与各端点手写 `ValidateTokenAsync` | 全部删除，统一收口至 YARP `PluginSubpathProxyTransformer` 与宿主唯一认证管线 |

---

## 2. 终审全量问题清单（共 27 项：含终审新捕获的 5 项深层耦合缺陷）

| ID | 级别 | 域 | 代码位置 | 问题描述 | 根治章节 |
| :--- | :---: | :--- | :--- | :--- | :---: |
| **AUTH-00** | **P0** | **持久化越权** | `DbSetup.Security.cs:30-82` | **【终审新发现】** 启动迁移把 HTTP 路由白名单 `AllowedPaths` 当作文件目录迁走并执行 `SET AllowedPaths = NULL`，导致受限插件 API Key 在容器重启后丢失路径限制 | §6.4 |
| AUTH-01 | P0 | MCP 借权 | `McpEndpoints.cs:51-76` | `POST /mcp/message?sessionId=...` 未校验调用方与 `session.ApiKey` 一致，可跨 Key 注入 JSON-RPC 借权执行 | §6.5 |
| AUTH-02 | P0 | 指令越权 | `ApiKeyMiddleware.cs` / `CommandsController.cs` | `BatchExecute` 跳过 `AllowedCommandIds` 白名单校验 | §6.4 |
| AUTH-03 | P0 | 失败开放 | `ApiKeyService.cs` / `ApiKeyPermissionMatrix.cs` | `AllowedTools = []` 存为 `null` 后被当作 `"*"` 放行全部工具 | §6.4 |
| AUTH-04 | P0 | 密码学 | `PasswordHasher.cs` | 单轮静态盐 SHA-256 + 明文配置回退，抗暴力破解能力极弱 | §6.1 |
| AUTH-05 | P0 | 会话吊销 | `AuthController.cs` / `auth.js` | 无服务端 `Logout` 与持久化吊销表，退出后已签发 Token 仍长期有效 | §6.2 |
| AUTH-06 | P0 | 资源耗尽 | `McpEndpoints.cs` | `/mcp` 与 `/mcp/message` 无请求体上限、`Channel.CreateUnbounded`、`Sessions` 无上限/超时 | §6.5 |
| AUTH-07 | P0 | 插件越权 | `PluginsController.cs:457-565` | `IsStorageAuthorized` 用非常量时间 `string.Equals`；且将任意 `ApiKey` 视同管理员放行跨插件私有 KV、事件总线与 `Invoke`（绕过 `allowedCallers`） | §6.6 |
| **AUTH-08** | **P0** | **插件网关** | `PluginIngressMiddleware.cs` / `PluginSubpathProxyTransformer.cs` / `PipelineExtensions.cs` | **【终审扩充】** 全部 3 条活跃转发路径（`subpath_proxy`、`ForwardHttpViaYarpAsync`、遗留 `/plugins/{id}/*`）对 `auth: "none"` / `Anonymous` / `PublicPath` 流量均无差别注入 `X-LWT-Internal-Secret` | §6.6 |
| **AUTH-09** | **P1** | **认证断链** | `ServiceCollectionExtensions.cs:314-327` | **【终审新发现】** `OnMessageReceived` 仅在 `/plugins` 下读 `lwt_token` Cookie；若前端移除 `localStorage` Bearer，所有 `/api/*`、WebSocket 终端与 HLS 将全量 401 | §6.2 |
| **AUTH-10** | **P1** | **验签分叉** | `TerminalEndpoints.cs` / `RemoteTerminalEndpoints.cs` / `ManagedNodeProxyEndpoints.cs` | **【终审新发现】** 3 处 WebSocket 端点各自手写 `ValidateTokenAsync(Query["token"])`，一旦引入 `jti` 吊销表将全部漏检形成旁路 | §6.3 |
| **AUTH-11** | **P1** | **多节点主体** | `AgentModeGateMiddleware.cs` | **【终审新发现】** 主控纳管 `/_agent/invoke/*` 注入第 4 类主体 `TokenType = "AgentMaster"`（在 `UseAuthentication` 前运行），统一身份模型必须原生兼容以免破坏跨节点代理 | §5.1 / §6.2 |
| **AUTH-12** | **P1** | **运维契约** | `AuthController.cs` vs `scripts/*.mjs` / `*.ps1` | **【终审新发现】** 部署/热更/验收脚本均依赖 `POST /api/Auth/Login` 返回 JSON `{ token }`；不能简单删除响应字段，而应保留响应供 CLI 内存使用、仅在浏览器端禁存 `localStorage` | §6.2 |
| AUTH-13 | P1 | 插件 MCP | `DynamicPluginMcpToolProvider.cs` | 转发插件 MCP 调用未注入 `X-LWT-Internal-Secret`，与插件侧 `PLG-GATE-01` 鉴权规范冲突 | §6.5 / §6.6 |
| AUTH-14 | P1 | HLS/预览 | `VideoHlsStreamService.cs` / `client.js` | 将管理员全权限 JWT 拼入 `index.m3u8` 每个 `.ts` 切片 URL 与预览链接 | §6.3 |
| AUTH-15 | P1 | 改密防护 | `AuthController.cs` | `ChangeCredential` 无失败限流、最小密码仅 6 位、改密成功未清理 Cookie | §6.1 / §6.2 |
| AUTH-16 | P1 | 并发与权限 | `AdminCredentialService.cs` / `JwtIssuer.cs` | `UpdateCredential` 无锁原地修改 `Account`；`admin.json` 与 `jwt-secret.key` 非原子写入且缺 `0600` 权限；无 `kid` 平滑轮换 | §6.1 |
| AUTH-17 | P1 | 限流时钟 | `AuthController.cs` | 手写 `Failures` 用本地时间 `DateTime.Now` 且超窗口未重置计数 | §6.2 |
| AUTH-18 | P1 | 审计越权 | `ApiKeyMiddleware.cs` | 仅开启 `AllowApi` 即可读 `/api/Logs` 与 `/api/History`；支持 URL Query 传 Key | §6.4 |
| AUTH-19 | P1 | 路径穿越 | `ApiKeyPermissionMatrix.cs` | `IsPathPermitted` 未解码/拦截 `..`、`\`、`%2e%2e`、`%2f` | §6.4 |
| AUTH-20 | P1 | 续期与反代 | `JwtRenewalMiddleware.cs` / `PipelineExtensions.cs` | Cookie-only 会话不触发滑动续期；启用 `ForwardedHeaders` 若不配受信代理白名单可被伪造 IP 绕过限流 | §6.2 / §6.7 |
| AUTH-21 | P1 | 同站 CSRF | `PipelineExtensions.cs` | Cookie 认证的写请求缺少 `Origin` / `Sec-Fetch-Site` 同源校验 | §6.7 |
| AUTH-22 | P2 | 管线损耗 | `ServiceCollectionExtensions.cs` | `Bearer lwt_live_...` 先被 `JwtBearerHandler` 当非法 JWT 解析失败一次 | §6.7 |
| AUTH-23 | P2 | 缓存泄漏 | `ApiKeyService.cs` | `_lastTouched` 删除 Key 后不清理；`_cache` 无 TTL | §6.4 |
| AUTH-24 | P2 | 探测串行 | `DynamicPluginMcpToolProvider.cs` / `McpServerEngine.cs` | 动态 MCP 插件串行探测（5s×N）；每次 `tools/call` 重复分配 `HashSet` | §6.5 |
| AUTH-25 | P2 | 路由冗余 | `ApiKeyMiddleware.cs` | `IsPublicRoute` 冗余包含 `/api/Auth/Check` | §6.7 |
| AUTH-26 | P2 | 守护缺失 | `tests/LinuxWebTool.ArchitectureTests` | 缺少编译期/单测期针对手写验签、手写内部密钥头与 Query Token 的架构门禁 | §8.1 |

---

## 3. 基础设施与第三方库复用评估（防重复造轮子 & 防过度设计）

### 3.1 仓库与 .NET 10 现有能力直接复用清单（**新增 NuGet 包数 = 0**）

| 领域能力 | 直接复用的现有基础设施 | 替代掉的手写/脆弱实现 |
| :--- | :--- | :--- |
| **慢哈希 KDF** | `.NET 10` `Rfc2898DeriveBytes.Pbkdf2` + `CryptographicOperations.FixedTimeEquals` | 替代静态盐 `SHA-256` 与 `string.Equals` |
| **滑动/固定窗限流** | `Microsoft.AspNetCore.RateLimiting`（ASP.NET Core 10 共享框架内置） | 替代 `AuthController` 手写 `ConcurrentDictionary Failures` |
| **持久化吊销与密钥存储** | 已有 `Microsoft.Data.Sqlite` + `Dapper.AOT` | 持久化 `revoked_token(jti, exp_utc)`，重启不丢吊销态 |
| **WebSocket / 资源票据** | 抽取泛化 `TerminalEndpoints.ConsumeAttachmentTicket` 已有模式为全局 `IResourceTicketService` | 消除 3 处端点手写 `?token=` JWT 验签与 HLS URL 嵌 JWT |
| **插件子路径反代** | 已有 YARP `PluginSubpathForwarder` + `PluginSubpathProxyTransformer` | 删除 `ForwardHttpRequestAsync` 死分支，统一内部头剥离与按需注入 |
| **内部调用身份核验** | 已有 `PluginInteropAuth`（SHA-256 + `FixedTimeEquals` + `allowedCallers`） | 替代 `PluginsController.IsStorageAuthorized` 手写比对 |
| **Tier 4 深度命令/路径沙箱** | 已有 `ISecurityPolicyEngine` + `ShellCommandLexer` + `PosixPathNormalizer` + `ISecretScrubber` | 保持 Tier 4 独立职责，不与 Tier 1-3 Scope 混杂 |
| **架构守护与门禁** | 已有 `LinuxWebTool.ArchitectureTests` + `scripts/check-plugin-security-gates.mjs` | 自动拦截未来回归代码 |

### 3.2 业界主流方案与第三方库对比决策矩阵

| 维度 | 业界方案 / 候选第三方库 | 优缺点评估 | **最终架构决议** |
| :--- | :--- | :--- | :--- |
| **身份底座** | `ASP.NET Core Identity` / `OpenIddict` / `Duende` / `Keycloak` | 功能全但重度依赖 EF Core/反射或外部容器，违背单二进制 Alpine Native AOT 与轻量运维定位 | **自研极简 `CallerIdentity` 核 + `ICallerResolver` 扩展点**（未来如需接企业 OIDC，仅增一个 Resolver 实现） |
| **密码哈希** | `Konscious.Security.Cryptography` / `libsodium`（Argon2id） vs stdlib `PBKDF2-HMAC-SHA256` | 原生 Argon2 需跨 `linux-x64`/`linux-arm64`/`musl`/`glibc` 维护额外 C 动态库；stdlib `PBKDF2-SHA256` 600,000 迭代获 OWASP/NIST 认可且 100% 纯托管 AOT | **stdlib `PBKDF2-HMAC-SHA256`（600k 迭代，PHC 字符串格式）**；保留 PHC 版本前缀，未来若 .NET BCL 原生内置 Argon2id 可无缝升级 |
| **会话载体** | 纯 `localStorage` Bearer vs 双 Token（Access+Refresh） vs **BFF `HttpOnly` Cookie + 滑动续签** | 同域 Web 管理台采用 BFF `HttpOnly` Cookie 天然免疫 XSS 窃取，且让同源 WebSocket / `<video>` / HLS / `<iframe>` 自动带认证，省去大量前端胶水代码 | **浏览器：BFF `HttpOnly` Cookie（`SameSite=Lax`, `Secure=Request.IsHttps`）；CLI/脚本：Header Bearer** |
| **权限模型** | RBAC 角色表 vs 数据库布尔列 vs **OAuth 2.0 风格层级 `Scopes` + 资源边界 + Tier 4 策略引擎** | 平铺布尔列每增模块需改 6 层代码；层级 `Scopes`（如 `commands:exec`、`plugins:access`、`audit:read`）零 Schema 变更即可扩展新业务域，且与未来 MCP OAuth 2.1 规范天然同构 | **四层正交模型**：Channel/Scope → Resource ID/Path 白名单 → `ISecurityPolicyEngine` AST 沙箱 |
| **威胁建模工具** | **STRIDE + C4 信任边界图 + 状态机验证** | 在编码前穷举伪造（S）、篡改（T）、抵赖（R）、泄露（I）、拒绝服务（D）、提权（E）六类威胁与对应门禁 | 已在 §4 / §5 完整落地 |

---

## 4. 软件工程核心视图（C4 组件边界 · 领域类图 · 状态机 · 时序图）

### 4.1 系统上下文与信任边界图（C4 Component & Trust Boundary）

```mermaid
flowchart TB
    subgraph Untrusted["外部非信任域 (Untrusted Clients)"]
        Browser["Web SPA / Plugin Iframe (HttpOnly Cookie)"]
        ExternalPlayer["外部播放器 / 一次性下载链接 (?ticket=...)"]
        AgentCli["Agent / lwt-rb / 运维脚本 (X-Api-Key 或 Bearer)"]
        MasterNode["主控 LWT 节点 (X-LWT-Agent-Token)"]
    end

    subgraph HostBoundary["LWT WebHost 宿主信任边界 (.NET 10 Native AOT)"]
        direction TB
        FH["1. ForwardedHeaders (仅信任白名单代理 CIDR)"]
        RL["2. RateLimiter & RequestSizeLimit"]
        AG["3. AgentModeGateMiddleware (识别 AgentMaster)"]
        CR["4. UnifiedCallerAuthMiddleware (产出唯一 CallerIdentity)"]
        CSRF["5. CsrfOriginGuard (仅拦截 Cookie 写请求)"]
        AZ["6. PermissionEvaluator (四层授权裁决)"]
        RN["7. JwtSlidingRenewal (仅 Admin 有效会话)"]

        FH --> RL --> AG --> CR --> CSRF --> AZ --> RN

        RN --> CoreAPI["核心业务 Controllers & Terminal WS"]
        RN --> McpHub["McpEndpoints & McpServerEngine (有界流 + 会话强绑定)"]
        RN --> ProxyGW["YARP PluginSubpathProxyTransformer (按 CallerIdentity 分级注入头)"]
        RN --> Broker["PluginHostBrokerEndpoints (代执 SSH/Docker 零私钥出境)"]
    end

    subgraph PluginBoundary["受限插件沙箱域 (127.0.0.1 Loopback Microservices)"]
        ResidentPlugin["常驻插件 (remote-build / tool-manager / net-doctor / obsidian-vault)"]
    end

    Browser --> FH
    ExternalPlayer --> FH
    AgentCli --> FH
    MasterNode --> FH
    McpHub -->|"IsCallerAllowed + X-LWT-Internal-Secret"| ResidentPlugin
    ProxyGW -->|"Admin/ApiKey: 注入 InternalSecret; Public/Anon: 剥离全部 X-LWT-*"| ResidentPlugin
    ResidentPlugin -->|"出示自身 InternalSecret 调受控能力"| Broker
```

### 4.2 统一身份与权限领域类图（Clean Architecture 解耦）

```mermaid
classDiagram
    class CallerIdentity {
        <<record>>
        +CallerKind Kind
        +string SubjectId
        +string DisplayName
        +string? SecurityStamp
        +string? TokenJti
        +string? ApiKeyId
        +FrozenSet~string~ Scopes
        +ResourceBoundary Boundary
        +bool IsAuthenticated
        +HasScope(string scope) bool
    }

    class CallerKind {
        <<enumeration>>
        Anonymous
        AdminSession
        AgentMaster
        ApiKey
        PluginInternal
    }

    class ResourceBoundary {
        <<record>>
        +IReadOnlyList~string~ AllowedPaths
        +FrozenSet~string~ AllowedHostIds
        +FrozenSet~string~ AllowedCommandIds
        +FrozenSet~string~ AllowedMcpTools
        +bool AllowAllTools
    }

    class ICallerResolver {
        <<interface>>
        +int Order
        +ResolveAsync(HttpContext ctx) ValueTask~CallerIdentity?~
    }

    class AgentMasterCallerResolver
    class JwtSessionCallerResolver
    class ApiKeyHeaderCallerResolver
    class ResourceTicketCallerResolver

    class PermissionEvaluator {
        +EvaluateHttp(CallerIdentity caller, HttpContext ctx) AuthzDecision
        +CanExecuteCommand(CallerIdentity caller, string cmdId) bool
        +CanInvokeMcpTool(CallerIdentity caller, string module, string tool) bool
    }

    class PluginOutboundHeaderPolicy {
        +Apply(HttpRequestMessage req, CallerIdentity caller, string authMode, string? pluginSecret) void
    }

    CallerIdentity *-- CallerKind
    CallerIdentity *-- ResourceBoundary
    ICallerResolver <|.. AgentMasterCallerResolver
    ICallerResolver <|.. JwtSessionCallerResolver
    ICallerResolver <|.. ApiKeyHeaderCallerResolver
    ICallerResolver <|.. ResourceTicketCallerResolver
    ICallerResolver ..> CallerIdentity : creates
    PermissionEvaluator ..> CallerIdentity : evaluates
    PluginOutboundHeaderPolicy ..> CallerIdentity : projects headers
```

### 4.3 凭证与会话全生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> Unauthenticated

    Unauthenticated --> AdminActive : POST /api/Auth/Login (PBKDF2 OK)
    Unauthenticated --> RateLimited429 : 5 分钟内连续失败 >= 10 次
    RateLimited429 --> Unauthenticated : 冷却窗口结束

    state AdminActive {
        [*] --> FreshJwt
        FreshJwt --> SlidingRenewed : 剩余寿命 <= 12h 自动换发新 jti
        SlidingRenewed --> FreshJwt
    }

    AdminActive --> SingleRevoked : POST /api/Auth/Logout (jti 写入 SQLite revoked_token)
    AdminActive --> GlobalRevoked : Logout(all=true) 或 ChangeCredential (旋转 SecurityStamp)
    AdminActive --> Expired : exp < UtcNow

    Unauthenticated --> ApiKeyActive : Header 携带有效 lwt_live_...
    ApiKeyActive --> ApiKeyDisabled : Toggle 禁用 / Delete (清缓存 + 主动断开关联 MCP SSE)
    ApiKeyActive --> ApiKeyExpired : ExpiresAt < UtcNow

    SingleRevoked --> [*]
    GlobalRevoked --> [*]
    Expired --> [*]
    ApiKeyDisabled --> [*]
    ApiKeyExpired --> [*]
```

### 4.4 关键跨组件安全交互时序图

```mermaid
sequenceDiagram
    actor Client as Browser / Agent CLI
    participant AuthMW as UnifiedCallerAuthMiddleware
    participant TicketSvc as ResourceTicketService
    participant McpEp as McpEndpoints
    participant Proxy as PluginSubpathProxyTransformer
    participant Plugin as Plugin (127.0.0.1)

    Note over Client,Plugin: 场景 A：同源终端 WebSocket 与外部播放器 Ticket 双轨收敛
    Client->>AuthMW: GET /api/terminal/ws/{sid} (同源自动带 HttpOnly Cookie)
    AuthMW->>AuthMW: JwtSessionCallerResolver 验签 + 查 SecurityStamp & SQLite revoked_token
    AuthMW-->>Client: 101 Switching Protocols (端点零手写 JWT 解析代码)

    Client->>TicketSvc: POST /api/Auth/Ticket { kind: "Windowed", path: "/v.mp4", ttl: 3600 }
    TicketSvc-->>Client: { ticket: "tkt_..." }
    Client->>AuthMW: GET /api/Files/Download?path=/v.mp4&ticket=tkt_... (外部 VLC 播放器)
    AuthMW->>TicketSvc: Validate(ticket, exactPath="/v.mp4", method="GET")
    TicketSvc-->>Client: 206 Partial Content

    Note over Client,Plugin: 场景 B：MCP SSE 会话强绑定与 Key 禁用级联断连
    Client->>McpEp: GET /mcp/sse (X-Api-Key: Key_A)
    McpEp->>McpEp: 注册 Session(id=S1, owner="ApiKey:Key_A", BoundedChannel=256)
    Client->>McpEp: POST /mcp/message?sessionId=S1 (X-Api-Key: Key_B)
    McpEp-->>Client: 403 Forbidden (owner mismatch: Key_B != Key_A)

    Note over Client,Plugin: 场景 C：插件公开路由与受控路由的内部密钥隔离
    Client->>Proxy: GET /plugins/demo/public/ping (authMode=hybrid, PublicPath 命中)
    Proxy->>Plugin: 剥离全部入站 X-LWT-*，不注入 X-LWT-Internal-Secret (X-LWT-Auth-Type: Anonymous)
    Client->>Proxy: POST /plugins/demo/api/save (AdminSession)
    Proxy->>Plugin: 注入 X-LWT-Internal-Secret + X-LWT-Auth-Type: AdminSession
```

---

## 5. STRIDE 威胁建模与控制措施映射表

| 威胁类别 | 具体攻击面 | 根治控制措施 | 验证门禁 |
| :--- | :--- | :--- | :--- |
| **S · 身份伪造** | 伪造 `X-LWT-Auth-Type`、`X-Forwarded-For`、URL 泄露 JWT/API Key | 入站无条件剥离 `X-LWT-*`；`ForwardedHeaders` 锁死受信代理白名单；废除 `?apiKey=`/`?token=`；`HttpOnly` Cookie | `PLG-GATE-01` + `AuthArchitectureTests` |
| **T · 篡改越界** | `AllowedPaths` 传入 `/plugins/a/../b` 或双重 URL 编码 | 解码后拒绝含 `..`、`\`、`\0`、`%2f` 的路径；规范化段匹配 | `ApiKeyPermissionMatrixTests` |
| **R · 抵赖与盲区** | 越权拒绝、限流触发、会话不匹配无统一追踪 | 标准化审计事件码（`auth.*` / `apikey.*` / `mcp.*`），脱敏记录 IP、主体 ID 与拒绝原因 | 审计日志契约单测 |
| **I · 信息泄露** | `admin.json` 明文密码/权限过宽、低权 Key 读 `/api/Logs`、`.m3u8` 嵌管理员 JWT | PHC 慢哈希 + `0600` 原子写；新增独立 `audit:read` Scope；HLS 同源走 Cookie、外放走单资源 Ticket | `security-gate.cjs` + 在线权限负例 |
| **D · 拒绝服务** | `/mcp` 超大 JSON、SSE 慢消费者堆积、动态插件探测串行阻塞、`_lastTouched` 泄漏 | `/mcp` 2 MiB 上限 + `BoundedChannel(256)` + `Sessions<=128` 15m 空闲回收；`Task.WhenAll` 并行探测；缓存带 TTL | 压力与边界单测 |
| **E · 权限提升** | `AllowedTools=[]` 变全放行、`BatchExecute` 绕过命令白名单、`/mcp/message` 借用他人会话、重启清空 `AllowedPaths`、API Key 调 `/Storage/Kv` 跨插件读写 | 空集合 Fail-Closed；`BatchExecute` 逐条校验；MCP 会话绑定 `CallerIdentity`；删除 `DbSetup` 清空 `AllowedPaths` 逻辑；KV 仅限管理员或本插件密钥 | 全套越权回归测试集 |

---

## 6. 分模块详细工程契约

### 6.1 密码学、密钥轮换与原子持久化
1. **`PasswordHasher`**：
   - 唯一格式：`$pbkdf2-sha256$i=600000$<base64-salt-16B>$<base64-hash-32B>`（`Rfc2898DeriveBytes.Pbkdf2` + `HashAlgorithmName.SHA256`）。
   - 移除旧版静态盐 SHA-256 与明文比对分支；最小密码长度提升至 **12 位**（允许任意可打印字符/密码短语）。
2. **`AdminCredentialService`**：
   - `AdminAccount` 改为不可变 `sealed record`，通过 `Volatile.Read` / `Interlocked.Exchange` 无锁读取与原子切换。
   - 抽取公共工具 `SecureFileWriter.WriteAtomic(path, bytes, unixMode: 0600)`：同目录写 `.tmp` → `Flush(true)` → Linux 下 `File.SetUnixFileMode(UserRead | UserWrite)` → `File.Move(overwrite: true)`，供 `admin.json` 与 `jwt-secret.key` 共用。
3. **`JwtIssuer`（支持平滑密钥轮换）**：
   - `jwt-secret.key` JSON 化存储 `{ "current": { "kid": "...", "secret": "..." }, "previous": { ... } }`（首次自动生成 64B 随机密钥，权限 `0600`）。
   - 签发携带 `sub`、`stamp`、`jti`（16B hex）、`iat`、`exp`（默认 **24h**，续签阈值 **12h**）及 Header `kid`；验签同时信任 `current` 与未过期的 `previous` 密钥。

### 6.2 登录、改密、持久化退出、限流与浏览器/CLI 双模契约
1. **内置限流（`Microsoft.AspNetCore.RateLimiting`）**：
   - 注册 `auth-strict` 策略：按客户端真实 IP（仅受信任代理才读 `X-Forwarded-For`）+ 目标账户双维度限流，5 分钟窗口上限 10 次失败，超限返回 `429` JSON，统一使用单调/UTC 时钟，自动回收空闲桶。
   - 同时挂载于 `POST /api/Auth/Login` 与 `POST /api/Auth/ChangeCredential`。
2. **兼容运维脚本且根除 XSS 落盘的 `Login` 契约**：
   - `POST /api/Auth/Login` 成功后：
     - **写 `HttpOnly` Cookie**：`lwt_token=<jwt>; Path=/; HttpOnly; SameSite=Lax`（当 `Request.IsHttps` 为真时追加 `Secure`）。
     - **保留 JSON 响应 `{ token, expiresAt, userName }`**：确保 `hot-update-bundle.mjs`、`deploy-remote.ps1`、`accept-live.ps1` 等无状态 CLI 脚本零改动继续工作。
     - **前端 `auth.js` / `client.js` 彻底删除 `localStorage` Token 读写与 `document.cookie` 赋值**：前端仅在内存保存 `{ authenticated: true, userName }`，所有 `fetch` 默认 `credentials: 'same-origin'`，XSS 无法再从 `localStorage` 或 `document.cookie` 盗走长期凭证。
3. **全站统一 `OnMessageReceived` 提取顺序**：
   - 若存在 `Authorization: Bearer <val>`：
     - `<val>` 以 `lwt_` 开头 → **立即跳过** JWT 解析（交由后续 `ApiKeyHeaderCallerResolver` 处理，消除无效解析开销）；
     - 请求路径位于 `/plugins/*` 且存在 `Request.Cookies["lwt_token"]` → **优先采用 `lwt_token` Cookie**，保留 `Authorization` 头原封不动透传给插件上游（兼容 CloudCLI / OpenWebUI 等自有 Bearer 的子应用）；
     - 其余情况提取 `<val>` 作为待验签 JWT。
   - 若未提取到 Bearer → **全站所有路径（含 `/api/*`、WebSocket 握手、HLS 切片）统一回退读取 `Request.Cookies["lwt_token"]`**。
4. **服务端退出与 SQLite 吊销表（`POST /api/Auth/Logout`）**：
   - SQLite 新增轻量表 `revoked_token (Jti TEXT PRIMARY KEY, ExpiresAtUtc INTEGER NOT NULL)`，启动与每小时清理 `ExpiresAtUtc < now` 的过期行，内存维护 `ConcurrentDictionary<string, long>` 热镜像保证 O(1) 零 IO 查询。
   - `Logout(allSessions: false)`：将当前 `jti` 写入 `revoked_token` 并 `Response.Cookies.Delete("lwt_token")`。
   - `Logout(allSessions: true)` 或 `ChangeCredential`：旋转 `SecurityStamp`、清空 `revoked_token`、删除 `lwt_token` Cookie，并主动关闭管理员名下的活跃 MCP SSE 流。

### 6.3 统一 `IResourceTicketService`（收口终端 WS、远程终端 WS、HLS 外放与文件直链）
- 废除 `TerminalEndpoints`、`RemoteTerminalEndpoints`、`ManagedNodeProxyEndpoints` 中各自手写的 `Query["token"]` JWT 验签代码：
  - 同源浏览器 WebSocket / `<video>` / `<img>` / HLS 播放直接依靠 §6.2 的 **`HttpOnly` Cookie** 自动通过认证管线；
  - 针对需复制给外部软件（如 VLC/PotPlayer 播放 HLS/原画、浏览器独立下载器、跨源一次性终端附着）的场景，统一调用 `POST /api/Auth/Ticket` 签发 `tkt_<48-hex>`：
    - **`SingleUse` 模式**：`Interlocked.Exchange` 原子单次消费即销毁（用于单次附件/归档下载、PTY 附着）；
    - **`WindowedResource` 模式**：绑定精确 `(CallerSubject, SecurityStamp, AllowedMethod="GET", NormalizedResourcePathOrHlsSessionId, ExpiresAtUtc)`，窗口期内允许同资源 Range / `.ts` 分片读取，绝不授予其它 API 权限。

### 6.4 API Key `Scopes` 模型、Fail-Closed 矩阵与 `DbSetup` 缺陷根治
1. **删除 `DbSetup.Security.cs` 中清空 `AllowedPaths` 的错误迁移代码**（修复 `AUTH-00`）。
2. **仅允许 Header 传参**：`X-Api-Key: lwt_live_...` 或 `Authorization: Bearer lwt_live_...`（彻底移除 `?apiKey=` / `?key=`）。
3. **标准化 `Scopes` JSON 数组**（替代 10 个布尔列）：
   - 标准 Scope 字典：`api:access`、`mcp:invoke`、`terminal:exec`、`schedules:manage`、`files:access`、`transcode:manage`、`gateway:manage`、`remote_hosts:access`、`services:manage`、`plugins:access`、`audit:read`（控制 `/api/Logs` 与 `/api/History` GET）。
   - `AllowedTools` 存为 JSON 数组：仅 `["*"]` 代表允许该 Key 已授权 Scope 下的全部工具；`[]` 或 `null` **代表允许 0 个工具（Fail-Closed）**。
4. **`BatchExecute` 逐条命令白名单校验**：`CommandsController.BatchExecute` 通过 `CallerIdentity` 对 `request.Commands` 每一项执行 `PermissionEvaluator.CanExecuteCommand(caller, cmd.Id)`，任一未命中立即整批返回 `403`。
5. **路径防穿越规范化**：`IsPathPermitted` 先检查原始串及解码串是否含 `\0`、`\`、控制字符或 `%2f`/`%5c`，按 `/` 切段拒绝任何 `.` / `..` 段后再做前缀段匹配（`/plugins/foo` 不匹配 `/plugins/foobar`）。
6. **有界缓存与联动断连**：`ApiKeyService` 缓存项附 `5 分钟` TTL 与预编译 `FrozenSet<string>`；禁用/删除 Key 时同步清理 `_cache`、`_lastTouched`、`SecurityPolicyEngine` 缓存，并回调 `McpEndpoints.DisconnectByApiKey(id)` 立即断开活跃长连接。

### 6.5 MCP 授权、会话强绑定与有界背压
1. **会话归属强绑定**：`McpSessionContext` 持有创建时的不可变 `CallerIdentity` 快照；`POST /mcp/message?sessionId=...` 必须验证当前请求 `CallerIdentity` 与会话创建者主体一致（`Kind` + `SubjectId` + `SecurityStamp`），否则返回 `403`。
2. **防 OOM 有界约束**：
   - `POST /mcp` 与 `/mcp/message` 强制 `[RequestSizeLimit(2 * 1024 * 1024)]`（超 2 MiB 返回 `413`）；
   - 下行队列改用 `Channel.CreateBounded<string>(new BoundedChannelOptions(256) { FullMode = BoundedChannelFullMode.DropWrite })`，慢消费者积压超时主动关闭会话；
   - 全局 `Sessions` 上限 `128`，后台 `PeriodicTimer(60s)` 清理超过 `15 分钟` 无收发活动的僵尸会话。
3. **动态插件工具并行探测与密钥闭环**：
   - `DynamicPluginMcpToolProvider.DiscoverBindingsAsync` 使用 `Task.WhenAll` 并行探测（单插件独立 5s 超时）；
   - 在 `IsCallerAllowed(manifest)` 通过后，向插件 `/mcp` 注入 `X-LWT-Internal-Secret: plugin.InternalSecret`、`X-LWT-Caller-Plugin: mcp`、`X-LWT-Auth-Type` 与 `X-LWT-Auth-User`。

### 6.6 插件网关、存储与互调统一头注入策略
1. **单一出口策略 `PluginOutboundHeaderPolicy.Apply(...)`**（统管 `PluginSubpathProxyTransformer`、`TryForwardControlPlaneAsync` 与 `PipelineExtensions` 兜底路由，并删除死代码 `ForwardHttpRequestAsync`）：
   - 第一步：无条件移除客户端传入的所有 `X-LWT-*` 请求头；
   - 第二步：仅当本次请求经宿主鉴权确认为 **`AdminSession`、`AgentMaster`、`ApiKey`（已过路径白名单）或合法受控插件调用**，且目标路由不是 `auth: "none"` / `Anonymous` / `PublicPath` 匿名放行时，才注入 `X-LWT-Internal-Secret`！匿名公开路径一律只传 `X-LWT-Auth-Type: Anonymous`。
2. **`PluginsController` 存储与互调收口**：
   - `IsStorageAuthorized(id)` 改用 `IngressSecretMatcher.FixedTimeEquals`，且**仅允许 `AdminSession` / `AgentMaster` 或出示 `id` 自身 `InternalSecret` 的宿主插件**访问私有 KV 与事件总线（普通 API Key 一律 `403`）。
   - `POST /api/Plugins/Invoke`：若调用方为 `ApiKey`，必须校验 `plugins:access` Scope 及目标插件路径 `/plugins/{targetId}` 白名单，且目标插件 `manifest.Security.AllowedCallers` 允许 `"apikey"` 或对应主体，严禁把普通 API Key 当作平台无限制会话。

### 6.7 全局中间件顺序、反代信任与同源 CSRF 防护
标准管线顺序：
1. `UseForwardedHeaders`：**默认仅信任 `127.0.0.1` / `::1`**，仅当显式配置 `ReverseProxy:TrustedCidrs` 时采纳对应网段的 `X-Forwarded-For` / `X-Forwarded-Proto`。
2. `UseRateLimiter`
3. `AgentModeGateMiddleware`（验证 `X-LWT-Agent-Token` 后产出 `AgentMaster` 身份）
4. `UseAuthentication` + `UnifiedCallerAuthMiddleware`（汇总 `AgentMaster` / `JwtSession` / `ApiKeyHeader` / `ResourceTicket`，写入 `HttpContext.Features.Set<CallerIdentity>(...)`）
5. `CsrfOriginGuardMiddleware`：当 `CallerIdentity.Kind == AdminSession` 且凭证来源于 Cookie（无显式 Header Token）且请求方法为 `POST`/`PUT`/`PATCH`/`DELETE` 时，强制要求 `Origin`（若存在）与当前 `Host` 同源，且 `Sec-Fetch-Site` 不得为 `cross-site`，否则返回 `403`。
6. `UseAuthorization`
7. `JwtRenewalMiddleware`（仅针对 Cookie/Bearer 管理员会话按阈值平滑续签，避开 `/plugins/*` 第三方 `Authorization` 头）
8. `PluginIngressMiddleware` & 路由端点

---

## 7. 分阶段落地路径（原子可验收）

| 阶段 | 交付范围 | 关键产物 | 风险控制 |
| :--- | :--- | :--- | :--- |
| **Phase 1：身份底座与密码/会话收口** | `CallerIdentity`、`PasswordHasher`(PBKDF2 600k)、`SecureFileWriter`(`0600`)、`JwtIssuer`(`kid`+`jti`+24h)、SQLite `revoked_token`、`RateLimiting`、`Logout`/`ChangeCredential`、全站 `OnMessageReceived` Cookie 读取、`CsrfOriginGuardMiddleware` | 后端核心安全层 | `Login` 保持返回 JSON `{ token }`，全部运维/验收脚本零中断 |
| **Phase 2：API Key Scopes、MCP 与插件网关收口** | 删除 `DbSetup` 清空 `AllowedPaths` 逻辑、`Scopes` JSON 数组、Header-only API Key、Fail-Closed `AllowedTools`、`BatchExecute` 逐条校验、`McpEndpoints` 会话绑定+有界流、`DynamicPluginMcpToolProvider` 并行+注入密钥、`PluginOutboundHeaderPolicy`、`PluginsController` KV/Invoke 收口 | API Key + MCP + 插件网关 | 同步更新 `env/.env.prodfordev.71.agent` 对应的测试 Key Scopes 并在 `pfd71` 跑通 `RB-*`/`TOOL-*`/`PLG-*` |
| **Phase 3：前端无 localStorage 化与 Ticket 收口** | `IResourceTicketService`（收口 Terminal WS / RemoteTerminal WS / NodeProxy WS / HLS 外放 / 文件直链）、前端 `auth.js` & `client.js` 移除 `localStorage` JWT、`ApiKeysView.js` 适配 `Scopes` 勾选与 `["*"]` 显式通配 | 前端 SPA + 预览/终端端点 | 同源 WebSocket/HLS/预览走 `HttpOnly` Cookie 零额外请求；外部播放器走 Ticket |
| **Phase 4：编译期架构测试与静态门禁固化** | `AuthArchitectureTests.cs` + 扩展 `scripts/check-plugin-security-gates.mjs` | 自动化防回归门禁 | 接入 `scripts/verify-fast.mjs` 与 CI |

---

## 8. 自动化守护门禁与最终验收标准

### 8.1 编译期与静态门禁（杜绝同类问题再生）
在 `tests/LinuxWebTool.ArchitectureTests/AuthArchitectureTests.cs` 与 `scripts/verify-fast.mjs` 中固化以下硬规则：
1. **`ARCH-AUTH-01`**：除 `JwtIssuer` 外，业务端点严禁直接调用 `TokenHandler.ValidateTokenAsync` 或 `ReadJsonWebToken`（防止旁路漏检 `SecurityStamp` 与 `revoked_token`）。
2. **`ARCH-AUTH-02`**：生产代码严禁读取 `Request.Query["apiKey"]`、`Request.Query["key"]`、`Request.Query["token"]`、`Request.Query["lwt_token"]`（仅 `ResourceTicketCallerResolver` 允许读取 `Request.Query["ticket"]`）。
3. **`ARCH-AUTH-03`**：除 `PluginOutboundHeaderPolicy` 与 `DynamicPluginMcpToolProvider` 外，严禁任何转发代码直接拼接 `"X-LWT-Internal-Secret"`。
4. **`ARCH-AUTH-04`**：严禁对密钥/令牌字段使用 `string.Equals` / `==` 比对，统一走 `CryptographicOperations.FixedTimeEquals`。
5. **`FE-AUTH-01`**（前端门禁 `frontend-gate.cjs`）：严禁前端任何模块将 `lwt_token` 写入 `localStorage`、`sessionStorage` 或 `document.cookie`。

### 8.2 端到端验收红线（12 项必过）
1. `Logout` 单会话退出后（含容器重启后），原 JWT / Cookie 访问 `/api/Auth/Check` 与 `/api/terminal/ws/*` 均返回 **`401`**。
2. 连续 10 次错误密码触发 `Login` 或 `ChangeCredential` 返回 **`429`**。
3. 浏览器控制台 `localStorage` 与 `document.cookie` 中均读不到 JWT，但页面刷新、在线终端 WebSocket、视频 HLS 播放、插件 Webview 全部正常工作。
4. 跨站 `Origin: http://evil.example` 携带 Cookie 发起 `POST /api/Auth/ChangeCredential` 返回 **`403`**。
5. `AllowedTools = []` 的 API Key 调用 `tools/list` 返回空数组，`tools/call` 拒绝执行。
6. 受限 `AllowedCommandIds` 的 API Key 调用 `BatchExecute` 含未授权指令 ID 返回 **`403`**。
7. 容器重启后，配置了 `AllowedPaths = "/plugins/remote-build"` 的 API Key 依然无法访问 `/plugins/tool-manager`（返回 **`403`**，验证 `AUTH-00` 根治）。
8. 持有 `Key_B` 向 `Key_A` 建立的 `POST /mcp/message?sessionId=...` 发送消息返回 **`403`**；发送 `>2 MiB` 请求体返回 **`413`**。
9. `?apiKey=...`、`?key=...`、`?token=...` 请求一律返回 **`401`**。
10. 普通 `ApiKey` 访问 `/api/Plugins/{id}/Storage/Kv` 返回 **`403`**；匿名访问 `PublicPath` 插件接口时上游收不到 `X-LWT-Internal-Secret`。
11. `data/admin.json` 与 `data/jwt-secret.key` 权限严格为 **`0600`** 且无明文密码。
12. 远端 `pfd71` 构建（含 Native AOT 编译门禁）、`verify-fast.mjs`、`accept-live.ps1` 全套用例 100% 通过。

---

## 9. 参考标准
- OWASP ASVS v4.0.3（V2 Authentication / V3 Session Management / V4 Access Control）
- OWASP Password Storage Cheat Sheet（PBKDF2-HMAC-SHA256 ≥ 600,000 iterations & PHC String Format）
- NIST SP 800-63B（Memorized Secret Verifiers & Rate Limiting）
- RFC 6750 §2.3（Bearer Token Usage — 禁止 URL Query 传递访问令牌）
- RFC 7519 / RFC 7517（JWT `jti` / `kid` 平滑密钥轮换）
- OAuth 2.0 for Browser-Based Applications（IETF BCP：BFF `HttpOnly` Cookie 架构模式）
- Model Context Protocol Streamable HTTP & Authorization Security Best Practices
