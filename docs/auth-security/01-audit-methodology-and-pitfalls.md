# 01. 认证授权全链路审计流程与实战避坑清单

> 本文档总结如何对一个包含 **Web 管理台 + REST API + OAuth/OIDC 双向认证 + API Key + MCP Server + WebDAV/次级协议 + 反代/插件网关** 的系统开展系统化安全、逻辑与性能审查，并提炼 **20 类**在真实项目中反复出现的隐蔽漏洞反模式。

---

## 1. 六步系统化审计流程（可直接套用到任意项目）

每次审查或接手新项目时，建议严格按**数据流从外到内、从启动到运行时**的 6 个阶段逐层摸排，避免只看登录 Controller 而遗漏中间件、WebSocket、反代和数据库迁移脚本：

```mermaid
flowchart LR
    S1["1. 入口测绘\n列出全部 HTTP/WS/SSE/代理入口\n与 AllowAnonymous 端点"] --> S2["2. 静态资产与启动脚本\n审计密码哈希、密钥文件权限\n与 DB 启动迁移脚本"]
    S2 --> S3["3. 会话全生命周期\n登录/限流/改密/续约/退出\nCookie 属性与 CSRF"]
    S3 --> S4["4. API Key 与权限矩阵\n凭据提取位置、缓存失效\n批量接口、路径与资源边界"]
    S4 --> S5["5. MCP / 流式 / 媒体端点\n长连接归属、Body/队列上限\nFail-Closed 工具过滤、票据"]
    S5 --> S6["6. 反代 / 插件 / 侧车网关\n入站头清洗、出站密钥注入\n匿名路由与存储隔离"]
```

### 各阶段必查核心问题

1. **阶段 1 — 入口测绘（Attack Surface Inventory）**：
   - 全局搜索所有 `[AllowAnonymous]`、匿名路由、Minimal API `Map*`、WebSocket Upgrade 入口、Reverse Proxy / YARP 路由。
   - 检查静态资源扩展名放行逻辑（如 `.js`/`.html`）是否位于 `/api`、`/mcp` 鉴权判定之前——曾有项目因后缀放行导致 `/api/Admin.js` 绕过认证。
2. **阶段 2 — 静态凭据、证书与启动迁移（Boot & Persistence Audit）**：
   - 核对密码算法（是否存在无盐 SHA-256、MD5、明文比对回退？）、JWT/OAuth 签名密钥与证书落盘权限（是否默认 `0644` 被同机低权限进程可读？OAuth AS 生产重启是否仍使用临时开发证书导致全站 Token 失效？）。
   - **排查 Git 跟踪的私钥与运行期日志**：检查仓库是否误提交 `.pfx`/`.p12`/`.key` 私钥、硬编码证书密码（如 `appsettings.json`）、以及因重构后 `.gitignore` 路径过期导致的 `App_Data/` 第三方回调日志（含用户 OpenID/PII）。
   - **重点排查数据库启动迁移脚本**：检查是否存在历史数据清洗逻辑误把新字段置空或放宽权限（如本次真实发现的 `AUTH-00`）。
3. **阶段 3 — 会话生命周期、MFA 与 OAuth/OIDC（Session, MFA & Federation）**：
   - **排查全部密码核验入口**：除主登录外，逐一核查 Legacy 登录（如 `GetJwtToken`/`/Auth/login`）、外部登录绑定（`bind-existing`）、改密（`ChangePassword`）与静态令牌换票接口——是否都覆盖了限流、账号锁定（`LockoutEndUtc`）与 MFA 强校验？
   - **排查未登录前置 Step-Up 的 DoS 爆炸半径**：忘记密码、预登录 MFA 挑战连续失败 N 次时，只应锁定当前挑战会话与防刷窗口，**严禁递增目标用户 `SecurityVersion` 或撤销其在线 Refresh Token**（否则匿名攻击者可凭用户名远程踢掉任意在线用户）。
   - **排查 OAuth/OIDC 双向边界**：资源服务器是否允许 `?access_token=` 传参？账户主权接口（`AccountController`、`UserGrantsController`）是否错误挂载了第三方 OAuth Scheme？`/connect/token` 在 `authorization_code`/`refresh_token`/`device_code` 全类型下是否复核了 `SecurityVersion`、客户端 `Enabled` 状态与未撤销 `Grant`？`/connect/logout` 是否撤销 DB 交互会话且防跨站 GET 登出？设备指纹是否盲信客户端请求头（如 `X-Device-Fingerprint`）导致宽限期误杀？
   - 退出接口是否真的在服务端吊销令牌并同步清理全部 Cookie（`at`、`rt`、`Identity.Interactive`、`reauth_ticket`）？改密/降权/禁用用户时是否同步递增 `SecurityVersion` 与 `KeySecurityVersion` 并主动失效快照缓存？
4. **阶段 4 — API Key、次级协议与授权矩阵（Authorization & Scoping）**：
   - API Key 是否只从请求头读取？是否残留 `?apiKey=`/`?key=`？
   - **排查次级协议复用 API Key**（如 WebDAV Basic Auth、MQTT、Webhook）：是否完整校验了 5 重不变量——① `Status == Active` ② 通道开关（`AllowApi`） ③ 业务 `Scopes` ④ 资源路径边界（`AllowedResources`） ⑤ `Owner.KeySecurityVersion == Key.OwnerKeySecurityVersion`？
   - **排查 API Key 全生命周期状态机**：`Clone` 是否漏拷 `AllowedResources`/`GuardrailPolicyId`？管理员开关 `AdminToggle` 能否错误复活 `Revoked` 或 `SuspendedByPasswordChange` 的 Key？`Update` 是否同步刷新权限矩阵表？护栏策略（Guardrail）是真实 Fail-Closed 执行还是空桩？
   - 缓存是否有 TTL？禁用/删除/改权限后是否同步清理全部缓存及辅助字典（防内存慢泄漏）？
   - **逐个排查批量/编排/快捷接口**（如 `BatchExecute`、`QuickExecute`、`Invoke`、`Import`）：中间件通常只校验 URL 路径段，Body 里的 `ids[]` 或目标资源极易漏检！
5. **阶段 5 — MCP、WebSocket 与媒体流（Real-Time & Streaming）**：
   - SSE/WS 建立的 `sessionId` 是否绑定了创建者身份？**严禁以 `HttpContext.Connection.Id` 作为会话回退键**（反向代理 HTTP/1.1 Keep-Alive 或 HTTP/2 多路复用会导致不同用户共享同一 TCP 连接 ID，引发跨用户会话串号！）。
   - `ReadToEndAsync()` 读取请求体是否有字节上限？下行推送 `Channel` 是否有界？并发会话数和空闲时间是否有上限（用有界 `MemoryCache` 替代无界 `ConcurrentDictionary`）？
   - 工具白名单为空 `[]` 或解析异常时是 **Fail-Closed（拒绝全部）** 还是 **Fail-Open（放行全部）**？
   - 视频 HLS `.m3u8`、图片缩略图、文件下载、终端 WS 是否把长效管理员 JWT 拼进 URL？
6. **阶段 6 — 反代、网关与插件侧车（Proxy & Sidecar Boundaries）**：
   - 代理转发前是否无条件剥离客户端伪造的内部头（`X-LWT-*`、`X-Internal-*`、`X-Auth-User`）？
   - **匿名路由（`auth: "none"` / `PublicPath`）转发到上游时，是否误注入了平台内部密钥？**
   - 上游网关鉴权是否只判断了 Cookie 存在性而未验签？密钥比对是否全部使用恒定时间算法？
   - 子应用自带 `Authorization` 头（如第三方 OAuth/API）时，宿主中间件是否会抢占解析导致误报 `401`？

---

## 2. 二十类高频漏洞反模式与根治对照表

下表将跨项目审计重构中实际暴露并根治的 40+ 项真实问题归纳为 **20 类通用反模式**，便于后续代码评审直接对照：

| # | 反模式名称 | STRIDE | 典型脆弱代码特征 | 实际危害 | 根治方案 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **1** | **启动迁移误清权限边界** (`AUTH-00`) | E | 迁移脚本把 `AllowedPaths` 转为模板后执行 `UPDATE api_key SET AllowedPaths = NULL` | 重启后所有受限路径的 API Key 静默提权为全路径可访问 | 严禁迁移脚本静默清空安全边界列；零兼容重构时显式重建 Schema 并加测试锁死 |
| **2** | **无盐快哈希 + 明文回退** | S / I | `SHA256.HashData(pwd)`；`if (stored == input) return true;` | 离线 GPU 每秒数十亿次爆破；配置文件泄露直接拿到可用密码 | 强制 PHC `$pbkdf2-sha256$i=600000$`（或 Argon2id）+ 12 位最小长度 + 删除一切旧回退 |
| **3** | **前端假退出 + `localStorage` JWT** | S / I | `logout() { localStorage.removeItem('token'); }` | 令牌被窃后至过期前（如 7 天）完全无法吊销；任意 XSS 直接读走长效管理员 JWT | 全站 `HttpOnly SameSite=Lax` Cookie + `POST /api/Auth/Logout`（持久化 `jti` 黑名单 / 轮换 `SecurityStamp`） |
| **4** | **URL Query 透传长效凭据** | I | `?token=<jwt>`、`?apiKey=<key>`、`index.m3u8` 写入 `&token=` | 令牌泄露到浏览器历史、Nginx/代理访问日志、Referer 头、共享播放列表 | API Key 仅限请求头；同源资源走 `HttpOnly` Cookie；跨上下文直链改用短效绑定路径的 `tkt_*` 票据 |
| **5** | **原始 Cookie 存在性绕过** | S / E | `if (!string.IsNullOrEmpty(Request.Cookies["lwt_token"])) isAuthenticated = true;` | 攻击者发送 `Cookie: lwt_token=anything` 即可直接绕过网站代理鉴权 | 严禁业务层手读 Cookie 判断登录态，必须只信任 `UseAuthentication` 验签后的 `HttpContext.User` / `CallerIdentity` |
| **6** | **批量接口绕过单条白名单** | E | 中间件跳过 `BatchExecute` 路径段校验，Controller 又未逐条核验 Body | 受限 `AllowedCommandIds` 的 API Key 通过批量接口执行任意未授权指令或临时脚本 | 控制器层遍历 `CommandIds` 与 `Commands[]` 逐条校验命令白名单、主机白名单与策略引擎 |
| **7** | **白名单 Fail-Open 歧义** | E | `if (string.IsNullOrEmpty(allowedTools) \|\| list.Count == 0) return true;` | 前端误传空数组 `[]` 或 JSON 解析异常时，受限 Key 意外获得全部高危 MCP 工具 | 统一 **Fail-Closed**：`null`/`""`/`[]`/格式错误一律拒绝全部；仅显式 `["*"]` 才允许通配 |
| **8** | **路径白名单目录穿越与前缀碰撞** | E | `requestPath.StartsWith(prefix)` 未规范化 `..`/`%2e%2e` 且未校验 `/` 边界 | `/plugins/a/../b` 或 `/plugins/a2` 绕过 `/plugins/a/*` 限制 | 拒绝 `..`、`\`、`%2e`、`%25`（双重编码）与控制字符，按完整路径段（`/` 边界）匹配 |
| **9** | **MCP SSE 会话劫持与无界 DoS** | S / D | `Sessions[sessionId]` 不记录所有者；`ReadToEndAsync()` 无上限；`CreateUnbounded` Channel | 任意其他 Key/会话向他人 SSE 注入工具调用；单次 500MB POST 或慢消费者打爆内存 | 会话强绑定 `(CallerKind, SubjectId, SecurityStamp)`；Body 硬限 `2 MiB`（`413`）；有界队列（256）+ 会话上限（128）+ 空闲回收 |
| **10** | **匿名反代路由泄露内部密钥** | E | 转发器无条件 `req.Headers.Add("X-Internal-Secret", secret)` | 访问 `auth: "none"` 或 `PublicPath` 的匿名访客携带了可信内部密钥，直接触发上游特权接口 | 抽离 `PluginOutboundHeaderPolicy`，统一剥离入站内部头并规定匿名/公开路由返回 `secret = null` |
| **11** | **插件存储/互调把 API Key 当管理员** | E | `if (User.Identity?.IsAuthenticated == true) return true;` | 任意普通 API Key 可跨插件读写其他插件私有 KV/事件总线或无视 `AllowedPaths` 调用内部服务 | 明确区分 `CallerKind`：私有存储仅允许 `AdminSession`/`AgentMaster` 或插件自身 `FixedTimeEquals` 密钥；`Invoke` 按 `plugins:access` + `AllowedPaths` 裁剪 |
| **12** | **无白名单信任 `X-Forwarded-For` 与串行探测超时** | S / D | 无条件取 `X-Forwarded-For` 第一个 IP；`foreach` 串行探测 N 个插件 MCP（5s×N） | 攻击者伪造 `X-Forwarded-For` 绕过登录限流/锁定；单插件卡顿拖垮全局 `tools/list` | 启用 `ForwardedHeadersOptions` 受信 CIDR 白名单；插件发现改为 `Task.WhenAll` 并行探测 + 短 TTL 缓存 |
| **13** | **OAuth 令牌越权访问账户主权与 Query 泄露** | E / I | `AccountController`/`UserGrantsController` 挂载 `LocalOAuthScheme`；`OnMessageReceived` 读 `?access_token=` | 第三方 OAuth 客户端借 `account.manage` 或泄露的 URL 令牌篡改用户密码、MFA 或授权列表 | 账户主权与授权管理仅开放第一方 JWT Scheme；OAuth 资源服务器强制 Header-only 并拦截多凭据冲突（`Ambiguous`） |
| **14** | **外部登录 `bind-existing` 绕过 MFA 与锁定** | S / E | 绑定已有本地账号时仅校验密码，未查 `LockoutEndUtc` 与 `TotpEnabled`/`HasPasskey` | 攻击者拿到泄露密码即可绕过 TOTP/Passkey 强二因子，通过绑定自有 GitHub/Google 直接接管账号 | 统一纳入 `auth_login` 限流 + `LockoutEndUtc` 锁定；已启 MFA 账号严禁凭密码静默绑定登录 |
| **15** | **未登录 Step-Up 失败全局踢人 DoS** | D | `ForgotPassword` / 预登录 MFA 连续 5 次失败调用 `InvalidateSecurityVersionAsync` 与撤销全量 RT | 匿名攻击者只需知道受害者用户名，5 次错码即可远程踢断受害者所有在线设备 | 明确区分未登录前置 Scope（`auth:password:reset`/`auth:login:mfa`/`auth:public:*`），仅锁挑战会话，严禁触碰受害者在线会话 |
| **16** | **次级协议复用 API Key 漏检五重边界** | E | WebDAV Basic Handler 仅验证 Key 存在，未查 `Status`/`AllowApi`/`Scopes`/`AllowedResources`/`KeySecurityVersion` | 已吊销、仅限 MCP、受限目录或改密挂起的 API Key 可通过 WebDAV 读写全盘文件 | 所有次级协议（WebDAV/MQTT/Webhook）统一复用五重校验；跨 DDD 模块可通过只读契约 DTO 透传 `KeySecurityVersion` |
| **17** | **API Key 状态机漏洞与护栏空桩** | E | `Clone` 丢弃 `AllowedResources`/`GuardrailPolicyId`；`AdminToggle` 复活 `Revoked` Key；`SecurityGuardrailStrategy` 直接返回放行 | 克隆受限 Key 变成全权 Key；已吊销/改密挂起 Key 被误激活；IP/只读护栏形同虚设 | `Clone`/`Update` 完整拷贝并同步权限矩阵；禁止复活 `Revoked`/`SuspendedByPasswordChange`；护栏缺失或配置畸形一律 Fail-Closed |
| **18** | **MCP 代理连接 ID 串号与客户端指纹伪造** | S / D | 无用户标识时用 `ctx.Connection.Id` 做会话键；ExternalLogin 信任客户端 `X-Device-Fingerprint` 头 | 反代 TCP Keep-Alive 复用引发跨用户会话串号；伪造指纹导致 RTR 宽限期冲突误杀全族令牌 | MCP 会话键严格取已认证主体标识 + 有界 `MemoryCache`；设备指纹全链路统一由服务端按 `UA\|IP` 计算 |
| **19** | **仓库跟踪私钥证书、硬编码密码与 PII 日志** | I | `.gitignore` 放行 `!**/Certificates/*.pfx` 且目录路径过时，导致 `server.pfx`、`ServerPassword123` 与 `App_Data/WeChat_*` 入库 | 源码泄露即等价于 TLS 私钥与真实用户 OpenID/聊天回调记录泄露 | 从 Git 清退私钥与运行日志并收紧 `.gitignore`；本地/容器缺省按需生成 `0600` 自签证书 + 随机密码 sidecar；CI 门禁锁死 |
| **20** | **Linux `Uri.TryCreate` 陷阱与 OpenSSL PQC 兼容崩塌** | D | `if (Uri.TryCreate("/api/...", UriKind.Absolute, out var uri))`；静态字段直接调用 `MLKem.GenerateKey(...)` | Linux 下 `/path` 被解析为 `file://` 绝对 URI 导致所有相对回调被拒；OpenSSL < 3.5 容器静态构造 `PlatformNotSupportedException` 永久毒化控制器 | 相对路径校验与绝对路径用 `else if (... && !uri.IsFile)` 互斥；后量子算法用 `Lazy<T>` + `MLKem.IsSupported` 原生/BouncyCastle 纯托管双后端回退 |

> STRIDE 缩写：`S` Spoofing（身份伪造）、`T` Tampering（篡改）、`R` Repudiation（抵赖）、`I` Information Disclosure（信息泄露）、`D` Denial of Service（拒绝服务）、`E` Elevation of Privilege（权限提升）。

---

## 3. 跨项目快速初筛命令集（复制即用）

审查任何新项目（.NET / Node / Go / Python）时，可先用以下 10 条只读搜索命令在 2 分钟内定位高危点：

```bash
# 1. 排查 URL Query 传凭据（?token= / ?access_token= / ?apiKey= / ?key=）
grep -rn --exclude-dir=bin --exclude-dir=obj --exclude-dir=node_modules \
  -E 'Query\[["'\''](token|access_token|apiKey|key|lwt_token)["'\'']\]|Query\.TryGetValue\(["'\''](token|access_token|apiKey|key)["'\'']|searchParams\.get\(["'\''](token|access_token|apiKey|key)["'\'']\)' src/

# 2. 排查手写 JWT 验签（可能绕过统一黑名单/SecurityStamp 校验）
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'ValidateTokenAsync|ReadJsonWebToken|new JwtSecurityTokenHandler|jwt\.verify\(|ParseWithClaims' src/

# 3. 排查前端把 Token 写入 localStorage / sessionStorage / document.cookie
grep -rn --exclude-dir=node_modules --exclude-dir=vendor \
  -E '(localStorage|sessionStorage)\.(set|get)Item\([^)]*(token|Token|AUTH_KEY)|document\.cookie\s*=' src/

# 4. 排查不安全的密钥字符串直比（非恒定时间）与原始 Cookie 存在性判断
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'string\.Equals\([^)]*(Secret|Token|Password)|Cookies\.TryGetValue\(["'\''][^"'\'']*token' src/

# 5. 排查无上限请求体读取与无界异步队列/字典（MCP / SSE / Webhook DoS 风险）
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'ReadToEndAsync|CreateUnbounded|io\.ReadAll\(' src/

# 6. 排查内部信任头（X-Internal-* / X-LWT-*）是否在多处散落注入
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'X-[A-Z0-9_-]*(Internal|Secret|Auth-User|Caller)' src/

# 7. 排查反代连接复用串号（Connection.Id 做会话键）与客户端伪造指纹头
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'Connection\.Id|X-Device-Fingerprint' src/

# 8. 排查 Linux 下 Uri.TryCreate(..., UriKind.Absolute) 误判 POSIX 相对路径为 file://
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'Uri\.TryCreate\([^)]*UriKind\.Absolute' src/

# 9. 排查 Git 跟踪的私钥证书、硬编码密码与运行期 PII 日志
git ls-files | grep -iE '\.(pfx|p12|key|pem)$|App_Data/|WeChat_' || true

# 10. 排查所有密码验证入口（对照限流策略与账号锁定表，防遗漏次级入口）
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'ValidateCredentials|VerifyPassword|bind-existing|GetJwtToken|ChangePassword' src/
```

---

> 下一步：阅读 **[02. Web / API / MCP / 插件网关处理流程与架构模式](02-api-mcp-plugin-auth-flows.md)**，查看各项根治方案的标准架构设计与时序流程。
