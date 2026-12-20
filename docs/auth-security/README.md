# 统一认证、授权与 API / MCP / OAuth 安全工程指南 (`docs/auth-security/`)

> 本手册沉淀自 **LinuxWebTool (LWT)** 零历史兼容统一认证重构与 **InfiniWeb (DNSPodForNETCore)** 多用户双 Token RTR / 双向 OAuth 2.1 & OIDC 联邦 / Step-Up MFA / WebDAV / 多 SPA 零 `localStorage` 改造的跨项目实战经验（原始设计参考：[unified-auth-and-authorization-architecture-plan.md](../architecture/unified-auth-and-authorization-architecture-plan.md)）。
>
> **目标**：提供一套**语言与框架无关、可直接复用到其他 Web / REST API / OAuth & OIDC / MCP Server / WebDAV / 插件网关项目**的审计方法论、架构设计模式、处理流程、性能优化技巧、扩展 SOP 与自动化防回归门禁及验收脚本体系。

---

## 1. 分册导航（按需阅读）

| 分册 | 主题 | 适用场景 |
| :--- | :--- | :--- |
| **[01. 全链路审计流程与实战避坑清单](01-audit-methodology-and-pitfalls.md)** | 6 步系统化安全审计法、**20 类高频漏洞反模式**（含 OAuth/OIDC、MFA、Step-Up DoS、WebDAV、MCP 代理串号、Linux URI 陷阱、仓库私钥治理与 STRIDE 映射）、10 条跨项目 `grep` 快速初筛命令 | 接手存量项目做登录/OAuth/API/MCP/网关/仓库安全审查 |
| **[02. Web / API / OAuth / MCP / 插件网关处理流程与架构模式](02-api-mcp-plugin-auth-flows.md)** | `CallerIdentity` 单一真相源、全站 `HttpOnly` Cookie + CSRF、双 Token RTR + 双向 OAuth/OIDC + Step-Up MFA、多 SPA 平滑退场 `localStorage`、Header-only `Scopes` API Key、MCP SSE 所有者绑定、热路径性能优化与跨平台加密技巧 | 设计或重构单租户/多租户认证授权与高性能鉴权管线 |
| **[03. 日常维护、扩展 SOP 与跨项目落地手册](03-extension-and-maintenance-playbook.md)** | 新增 API 模块 / MCP 工具 / 媒体直链 / 插件路由 / OAuth 联邦源与次级协议（WebDAV）的标准 SOP、仓库凭据卫生与自签证书托管、应急响应、跨技术栈（.NET/Go/Node/Python）10 项移植清单 | 迭代新增业务模块、团队日常维护、新项目复用 |
| **[04. 自动化门禁、测试矩阵与验证命令速查](04-gates-scripts-and-verification.md)** | 后端架构/OAuth/仓库卫生/前端/插件/凭据六维自动化门禁、**24 条安全负向回归用例**、零依赖 Node.js 全链路契约验收脚本、Playwright 多 SPA 闭环验收清单与 `curl` 冒烟模板 | CI 门禁固化、上线前回归验证、开发实例与真机在线验收 |

---

## 2. 十二条认证与授权黄金军规（跨项目通用）

1. **单一真相源（Single Source of Truth）**：所有入口（管理员会话、集群主控、API Key、短效票据、插件互调）在认证管线阶段统一归一化为不可变 `CallerIdentity`（含 `Kind`、`SubjectId`、`SecurityStamp`、`TokenJti`、`Scopes`、`ResourceBoundary`），下游控制器/引擎/代理严禁重复手写验签。
2. **浏览器零 `localStorage` JWT**：前端浏览器会话全部由服务端下发的 `HttpOnly; SameSite=Lax`（HTTPS 下加 `Secure`）Cookie 承载；前端仅维护内存态 `authenticated` 布尔标志，杜绝 XSS 窃取长效令牌与 `document.cookie` 镜像。
3. **Cookie 写操作强制 CSRF 防护**：凡仅凭 `HttpOnly` Cookie 认证的非安全方法（`POST`/`PUT`/`PATCH`/`DELETE`），统一经过 `Origin == Host` 与 `Sec-Fetch-Site != cross-site` 守卫；显式携带 `Authorization: Bearer` 或 `X-Api-Key` 的非浏览器客户端不受影响。
4. **凭据严禁进入 URL Query**：彻底禁止 `?token=`、`?access_token=`、`?apiKey=`、`?key=` 在 REST API、WebSocket、HLS `.m3u8`、插件 iframe URL 中透传；外部播放器/跨上下文直链一律签发短寿命、强绑定精确路径与 `scopeKey` 的 `tkt_*` 资源票据（`SingleUse` 原子单次消费或 `Windowed` 窗口复用）。
5. **服务端真退出 + 双密钥平滑轮换**：JWT 必带 `kid` + `jti` + `stamp`；单设备退出持久化吊销 `jti` 至数据库并同步内存 O(1) 黑名单；全设备退出与改密轮换 `SecurityStamp` 并主动断开该主体全部 MCP SSE 长连接与关联票据；签名密钥支持 `current`/`previous` 双密钥无感轮换。
6. **密码哈希强 KDF + 零明文回退**：统一使用标准 PHC 格式（如 `$pbkdf2-sha256$i=600000$<salt>$<hash>` 或 Argon2id）+ 恒定时间比对（`FixedTimeEquals`）+ 最小 12 位长度；凭据与密钥文件强制原子写入且 POSIX 权限收敛为 `0600`。
7. **API Key 采用 `Scopes` 数组 + Fail-Closed 边界**：用标准化 `Scopes` JSON 数组（如 `api:access`、`mcp:invoke`、`audit:read`）替代平铺布尔列，实现新增模块零表结构变更；资源白名单（如 MCP `AllowedTools`）严格遵循 **Fail-Closed**（`null`/`[]`/非法格式一律拒绝全部，仅显式 `["*"]` 允许通配）。
8. **批量接口与路径匹配防绕过**：`BatchExecute` 等批量编排入口必须对列表内每一项独立执行白名单与安全策略引擎校验；HTTP 路径白名单必须先做多轮解码检测并显式拒绝 `..`、`\`、`%2e` 及同级前缀碰撞（`/plugins/foo` 绝不能匹配 `/plugins/foo2`）。
9. **MCP 长连接强绑定所有者与资源有界**：`GET /mcp/sse` 建立的会话强绑定创建者身份，`POST /mcp/message` 跨身份/跨 Key 注入一律 `403`；RPC 请求体硬上限 `2 MiB`（超限 `413`）、推送队列有界（防慢消费者 OOM）、总会话数有上限且自动回收空闲会话。
10. **反代/插件出站头集中裁决**：所有代理转发路径统一经单一策略类（`PluginOutboundHeaderPolicy`）无条件剥离入站 `X-LWT-*` 头；**匿名/公开路由（`auth: "none"` / `Anonymous` / `PublicPath`）严禁注入平台内部密钥**；第三方反代子路径下保留上游自带的 `Authorization` 头不被平台抢占。
11. **双向 OAuth/OIDC 与账户主权隔离 + 全登录入口防爆破**：账户主权端点（改密、注销、MFA、OAuth 授权管理）仅允许第一方会话，严禁向第三方 OAuth Token 开放；所有密码核验入口（主登录、Legacy `GetJwtToken`、外部登录 `bind-existing`、改密）必须共享同一套账号锁定与限流策略，且启用 MFA 的账号严禁经 `bind-existing` 或静态 Token 绕过；未登录前置 Step-Up（如忘记密码）失败仅锁挑战会话，绝不能远程踢断受害者在线会话。
12. **零仓库私钥/运行日志托管 + 跨平台安全兼容**：严禁将 `.pfx`/`.p12` 私钥、硬编码证书密码或含真实 OpenID/PII 的运行期日志提交至 Git（本地/容器缺省采用按需自动生成 `0600` 自签证书 + 随机密码 sidecar）；跨平台路径与加密代码必须显式防范 Linux `Uri.TryCreate("/path", UriKind.Absolute)` 误判 `file://` 与 OpenSSL 版本差异（如 ML-KEM 原生/托管双后端回退）。

---

## 3. 全链路统一鉴权管线全景图

```mermaid
flowchart TD
    Req["入站请求 (HTTP / WebSocket / SSE)"] --> Fwd["UseForwardedHeaders\n仅信任配置白名单反代 IP/CIDR"]
    Fwd --> Gate["节点门禁 / 路由匹配 / UseRateLimiter\nLogin & ChangeCredential 绑定 auth-strict"]
    Gate --> AuthN["UseAuthentication (JWT Bearer + 全站 HttpOnly Cookie)\n跳过 Bearer lwt_ | /plugins/* Cookie 优先\n验签 kid + SecurityStamp + !IsRevoked(jti)"]
    AuthN --> ApiKey["ApiKeyMiddleware (Header-only: X-Api-Key / Bearer lwt_)\n5m TTL 缓存 + 预解析 ResourceBoundary\n通道 + 模块 Scopes + 路径防穿越"]
    ApiKey --> Ticket["ResourceTicketMiddleware (GET/HEAD/WS ?ticket=tkt_*)\n精确路径 + ScopeKey + SecurityStamp\nSingleUse 原子销毁 / Windowed 窗口校验"]
    Ticket --> Csrf["CsrfOriginGuardMiddleware\n仅对 Cookie-only 写操作校验 Origin & Sec-Fetch-Site"]
    Csrf --> AuthZ["UseAuthorization + 控制器/引擎细粒度裁决"]

    AuthZ --> Rest["REST API\nBatchExecute 逐条校验\nStorage/Kv 仅 Admin 或自身 Secret"]
    AuthZ --> Mcp["MCP (/mcp, /mcp/sse, /mcp/message)\n2MiB 限体 | 会话所有者绑定\nFail-Closed 工具投影 | 并行插件发现"]
    AuthZ --> Plug["插件/网关反代 (/plugins/*, /s/*, /proxy/*)\nPluginOutboundHeaderPolicy\n剥离入站 X-LWT-* | 匿名路由零内部密钥"]
```

---

## 4. 关联源码与门禁锚点（LWT 参考实现）

- **契约与权限矩阵**：[AuthSecurityModels.cs](../../src/LinuxWebTool.Contracts/Features/Security/Contracts/AuthSecurityModels.cs)、[ApiKeyPermissionMatrix.cs](../../src/LinuxWebTool.Application/Features/Security/ApiKeyPermissionMatrix.cs)
- **凭据、轮换、吊销与票据**：[PasswordHasher.cs](../../src/LinuxWebTool.Infrastructure/Features/Security/Adapters/PasswordHasher.cs)、[AdminCredentialService.cs](../../src/LinuxWebTool.Infrastructure/Features/Security/Adapters/AdminCredentialService.cs)、[JwtIssuer.cs](../../src/LinuxWebTool.Infrastructure/Features/Security/Adapters/JwtIssuer.cs)、[TokenRevocationService.cs](../../src/LinuxWebTool.Infrastructure/Features/Security/Adapters/TokenRevocationService.cs)、[ResourceTicketService.cs](../../src/LinuxWebTool.Infrastructure/Features/Security/Adapters/ResourceTicketService.cs)、[SecureFileWriter.cs](../../src/LinuxWebTool.Infrastructure/Shared/Support/SecureFileWriter.cs)
- **中间件与网关策略**：[ApiKeyMiddleware.cs](../../src/LinuxWebTool.WebHost/Shared/Middleware/ApiKeyMiddleware.cs)、[ResourceTicketMiddleware.cs](../../src/LinuxWebTool.WebHost/Shared/Middleware/ResourceTicketMiddleware.cs)、[CsrfOriginGuardMiddleware.cs](../../src/LinuxWebTool.WebHost/Shared/Middleware/CsrfOriginGuardMiddleware.cs)、[JwtRenewalMiddleware.cs](../../src/LinuxWebTool.WebHost/Shared/Middleware/JwtRenewalMiddleware.cs)、[PluginOutboundHeaderPolicy.cs](../../src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginOutboundHeaderPolicy.cs)
- **MCP 端点与引擎**：[McpEndpoints.cs](../../src/LinuxWebTool.WebHost/Features/Mcp/Endpoints/McpEndpoints.cs)、[McpServerEngine.cs](../../src/LinuxWebTool.WebHost/Features/Mcp/Engine/McpServerEngine.cs)、[DynamicPluginMcpToolProvider.cs](../../src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.cs)
- **前端零 `localStorage` 会话层**：[auth.js](../../src/LinuxWebTool.WebHost/wwwroot/app/store/auth.js)、[client.js](../../src/LinuxWebTool.WebHost/wwwroot/app/api/client.js)、[ApiKeysView.js](../../src/LinuxWebTool.WebHost/wwwroot/app/views/ApiKeysView.js)
- **自动化防回归门禁**：[AuthArchitectureTests.cs](../../tests/LinuxWebTool.ArchitectureTests/AuthArchitectureTests.cs)、[UnifiedAuthSecurityTests.cs](../../tests/LinuxWebTool.IntegrationTests/UnifiedAuthSecurityTests.cs)、[frontend-gate.cjs](../../src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs)、[check-plugin-security-gates.mjs](../../scripts/check-plugin-security-gates.mjs)
