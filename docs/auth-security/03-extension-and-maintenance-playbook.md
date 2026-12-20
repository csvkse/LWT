# 03. 日常维护、功能扩展 SOP 与跨项目落地手册

> 本文档面向日常迭代开发者与跨项目复用场景，提供**“按图索骥”的标准操作流程（SOP）**，确保新增 API、MCP 工具、流式资源或插件路由时不会破坏既有安全边界。

---

## 1. 场景 A：新增一个 REST API 模块 / Controller

当项目新增业务控制器（例如 `MetricsExportController`，路由 `/api/MetricsExport`）时，严格按 4 步完成接入：

1. **定义或复用 Scope**（[AuthSecurityModels.cs](../../src/LinuxWebTool.Contracts/Features/Security/Contracts/AuthSecurityModels.cs)）：
   - 优先复用既有 `ApiScopes`；若属于独立敏感领域（如新的审计/备份/部署域），在 `ApiScopes` 新增常量（推荐 `<domain>:<action>` 小写命名，如 `deploy:exec`）并加入 `ApiScopes.All`。
   - **无需修改 SQLite 表结构**（`api_key.Scopes` 是 JSON 数组）。
2. **显式登记路由归属**（[ApiKeyMiddleware.cs](../../src/LinuxWebTool.WebHost/Shared/Middleware/ApiKeyMiddleware.cs)）：
   - 在 `CheckModulePermission` 中显式声明该路由前缀：
     - 若属系统高危管理接口（账号、安全策略、节点控制、系统自更新）：加入顶部的显式 `return false;` 列表（**仅限管理员会话**）。
     - 若允许 API Key 访问：绑定对应 `entity.HasScope(ApiScopes.Xxx)`，必要时附加路径/资源 ID 边界校验。
   - 提示：架构门禁 `LinuxArch024` 会自动拦截漏登记的新控制器。
3. **检查批量/复合入口与前端暴露**：
   - 若控制器存在接受 ID 数组或命令数组的端点（类似 `BatchExecute`），必须在 Action 内部对每条元素逐一校验资源白名单与安全策略引擎。
   - 若为最小 API 映射架构，同步更新 `EndpointsMapper.g.cs` 与 `AppJsonSerializerContext.cs`；若新增了 Scope，在前端 [ApiKeysView.js](../../src/LinuxWebTool.WebHost/wwwroot/app/views/ApiKeysView.js) 的 `SCOPE_FLAG_MAP` 与表单勾选区补齐展示。
4. **补充正/负向集成测试**：
   - 至少覆盖：匿名 `401`、无对应 Scope 的 API Key `403`、有对应 Scope 的 API Key `200`、URL `?apiKey=` 传参 `401`。

---

## 2. 场景 B：新增一个 MCP Tool 或动态插件 MCP

### B.1 内置静态 MCP Tool Provider
1. 实现 `IMcpToolProvider`：
   - `IsPermitted(ApiKeyEntity? callerKey)` 必须校验对应 Scope（`callerKey == null || callerKey.HasScope(...)`）。
   - `TryExecuteAsync` 内部涉及路径/主机/命令时，必须继续检查 `callerKey.AllowedPaths` / `AllowedHostIds` / `AllowedCommandIds` 及 `ISecurityPolicyEngine`。
2. 在 `McpCatalogRegistry.cs` 同步登记该工具名称、描述与风险等级（`Read` / `Execute` / `Dangerous`），保证架构门禁 `LinuxArch031`（Catalog 与 Provider 双向零孤儿）通过。
3. 编写单元测试验证 **Fail-Closed**：`AllowedTools = "[]"` 时 `tools/list` 不出现该工具、`tools/call` 返回 `Permission Denied`；仅当显式包含该工具名或 `["*"]` 时允许。

### B.2 外部动态插件暴露 MCP 工具
1. 插件 `plugin.json` 声明 `interface.mcp.enabled = true`、`endpoint`（必须以 `/` 开头、无 `..`）与 `toolPrefix`（防止工具名冲突与劫持）。
2. 插件自身校验 `X-LWT-Internal-Secret`（已由 `DynamicPluginMcpToolProvider` 在探测 `tools/list` 与转发 `tools/call` 时自动注入），且仅监听 `127.0.0.1`。
3. 如插件需限制谁能调用其 MCP，在 `plugin.json` 配置 `security.allowedCallers: ["mcp"]`。

---

## 3. 场景 C：新增媒体预览 / 文件下载 / WebSocket 端点

按调用场景决策，**严禁新增任何 `Request.Query["token"]`**：

| 调用方场景 | 推荐鉴权方式 | 开发要点 |
| :--- | :--- | :--- |
| **同源 Web 前端**（`<img>`、`<video>`、`<audio>`、`<iframe src>`、同源 `WebSocket`、同源 HLS `.m3u8`） | **同源 `HttpOnly` Cookie** | 端点直接加 `[Authorize]`（或检查 `context.User.Identity.IsAuthenticated`）；前端 URL 保持干净无 `?token=`；`fetch` 显式带 `credentials: 'same-origin'`。 |
| **外部播放器 / 独立下载器 / 跨源附着**（无法带 Cookie） | **短寿命资源票据 `tkt_*`** | 1) 前端先调用 `issueResourceTicket(resourcePath, { scopeKey, mode, ttlSeconds })`（位于 `store/auth.js`）；<br>2) 将返回的 `?ticket=tkt_...` 拼入只读 `GET`/WS URL；<br>3) 如需自定义 `scopeKey` 提取规则，在 [ResourceTicketMiddleware.cs](../../src/LinuxWebTool.WebHost/Shared/Middleware/ResourceTicketMiddleware.cs) 的 `ResolveScopeKey` 登记路径。 |
| **非浏览器 CLI / Agent / 脚本** | **`Authorization: Bearer <jwt>` 或 `X-Api-Key`** | 通过标准 HTTP Header 传递，绝不放进 URL。 |

---

## 4. 场景 D：新增或审查插件反代 / Ingress 路由

| 路由安全模式 (`security.auth`) | 适用场景 | 平台行为 | 安全红线 |
| :--- | :--- | :--- | :--- |
| `platform_session`（**默认首选**） | 插件管理控制台、Web 工作台、内部 API | 校验已验签的平台会话（Cookie/JWT 或具备 `plugins:access` + `AllowedPaths` 的 API Key），通过后注入 `X-LWT-Internal-Secret` | 插件必须校验 `X-LWT-Internal-Secret` 或仅信回环网关，不得信任客户端伪造头 |
| `bearer_token` / `secret_token` | 对外暴露的专用协议通道（如隧道、Webhook、ACP） | 通过 `IngressSecretMatcher` 恒定时间比对令牌，通过后转发 | 仅限特定路由开启，避免全插件裸奔 |
| `none` / `PublicPath` | 公开分享页（如全景图只读分享 `/s/`） | 匿名放行 | **`PluginOutboundHeaderPolicy` 强制不注入 `X-LWT-Internal-Secret`**；上游插件不得对无内部密钥请求开放任何管理写接口 |

---

## 5. 场景 E：日常运维与安全应急 SOP

### 5.1 疑似管理员密码或 JWT 泄露（秒级全站踢出）
1. **方式 1（在线接口）**：调用 `POST /api/Auth/Logout` 携带 `{ "allSessions": true }`（或修改密码 `POST /api/Auth/ChangeCredential`）：
   - 立即轮换 `SecurityStamp` 并落盘 `admin.json`（`0600`）；
   - 清空旧 `SecurityStamp` 关联的所有短效资源票据；
   - 立即断开管理员全部活跃 MCP SSE 会话。
2. **方式 2（签名密钥轮换）**：若怀疑 `jwt-secret.key` 泄露，调用 `JwtIssuer.RotateSigningKey()` 或删除 `data/jwt-secret.key` 后重启（单次轮换支持窗口期无缝过渡；删除文件重启则立即作废全站所有旧 JWT）。

### 5.2 疑似某个 API Key 泄露
- 在管理台禁用或删除该 API Key（`PUT /api/ApiKeys/{id}` 或 `DELETE /api/ApiKeys/{id}`）：
  - `ApiKeyService.InvalidateCache(keyHash, keyId)` 立即逐出缓存；
  - `McpEndpoints.DisconnectByOwner(CallerKind.ApiKey, id)` 立即踢断其全部活跃 SSE 连接；
  - 后续任何请求毫秒级返回 `401 Unauthorized`。

### 5.3 零历史兼容升级上线注意事项（部署到存量环境）
- 若存量节点的 `data/admin.json` 仍为旧版非 PHC 哈希：新版本启动时会拒绝加载旧哈希并按环境变量 `Admin__Password`（若未设置则生成随机强密码并写入 `0600` 的 `admin.json`）重新初始化。
- 若存量节点的 SQLite `api_key` 表为旧版 10 布尔列结构：`DbSetup.Security.cs` 的 `EnsureApiKeyScopesSchema` 会将其干净重建为 `Scopes` Schema；部署后需为自动化 Agent（如 `env/.env.prodfordev.71.agent`）重新签发最小权限 `Scopes` API Key。

---

## 6. 移植到其他项目的最小落地检查表（技术栈无关）

将本套体系复制到新项目（无论后端是 **.NET / Go / Node / Python**，前端是 **Vue / React / Vanilla**）时，按以下 8 项逐一勾选即可达到同等安全基线：

- [ ] **密码与密钥**：密码用 PBKDF2-SHA256(600k) 或 Argon2id + PHC 格式；密钥文件 `0600` 原子写入；所有密钥比对用恒定时间函数（.NET `CryptographicOperations.FixedTimeEquals` / Go `subtle.ConstantTimeCompare` / Node `crypto.timingSafeEqual` / Python `hmac.compare_digest`）。
- [ ] **JWT 与真退出**：JWT 含 `kid` + `jti` + `stamp`；实现 `POST /auth/logout` 写入持久化黑名单（SQLite/Redis）+ 内存镜像；提供 `allSessions` 轮换 `SecurityStamp`。
- [ ] **防爆破与反代**：登录和改密挂限流中间件 + 账号级 UTC 锁定；显式配置受信反代 CIDR，严禁无条件信任 `X-Forwarded-For`。
- [ ] **前端零 `localStorage` Token**：登录下发 `HttpOnly; SameSite=Lax`（HTTPS 加 `Secure`）Cookie；`fetch` 带 `credentials: 'same-origin'`；写操作加 `Origin == Host` + `Sec-Fetch-Site` CSRF 中间件。
- [ ] **API Key 现代化**：Header-only（禁 Query 传参）；单列 `Scopes` JSON 数组；TTL 缓存 + 预解析边界；Fail-Closed 白名单（仅 `["*"]` 通配）。
- [ ] **长连接与流式防护**：WebSocket/SSE/媒体直链用同源 Cookie 或短效 `SingleUse`/`Windowed` 票据；MCP/SSE 绑定会话所有者、限 Body 大小（`413`）、限队列容量与最大会话数。
- [ ] **网关/侧车出站头策略**：所有反代路径走唯一出站头策略函数，先剥离入站内部头，匿名/公开路由绝不注入内部信任密钥。
- [ ] **静态门禁入 CI**：将 `ARCH-AUTH-01~04`（禁手写验签/禁 Query 凭据/内部密钥集中注入/禁明文比对）与 `FE-AUTH-01`（禁前端存储 Token）写入自动化测试与 CI。
