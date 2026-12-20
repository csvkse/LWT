# 01. 认证授权全链路审计流程与实战避坑清单

> 本文档总结如何对一个包含 **Web 管理台 + REST API + API Key + MCP Server + 反代/插件网关** 的系统开展系统化安全、逻辑与性能审查，并提炼 12 类在真实项目中反复出现的隐蔽漏洞反模式。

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
2. **阶段 2 — 静态凭据与启动迁移（Boot & Persistence Audit）**：
   - 核对密码算法（是否存在无盐 SHA-256、MD5、明文比对回退？）、JWT 密钥生成与落盘权限（是否默认 `0644` 被同机低权限进程可读？）。
   - **重点排查数据库启动迁移脚本**：检查是否存在历史数据清洗逻辑误把新字段置空或放宽权限（如本次真实发现的 `AUTH-00`）。
3. **阶段 3 — 会话生命周期（Session Lifecycle）**：
   - 登录与改密是否都有防爆破（IP 限流 + 账号锁定 + 受信反代 `X-Forwarded-For` 白名单）？
   - 退出接口是否真的在服务端吊销令牌？改密后旧 JWT、旧 Cookie、活跃 WebSocket/SSE 是否立即失效？
   - 刷新令牌/滑动续约在 Cookie-only 模式下能否正常工作？是否会把新 token 错误泄露到响应体或跨站响应头？
4. **阶段 4 — API Key 与授权矩阵（Authorization & Scoping）**：
   - API Key 是否只从请求头读取？是否残留 `?apiKey=`/`?key=`？
   - 缓存是否有 TTL？禁用/删除/改权限后是否同步清理全部缓存及辅助字典（防内存慢泄漏）？
   - **逐个排查批量/编排/快捷接口**（如 `BatchExecute`、`QuickExecute`、`Invoke`、`Import`）：中间件通常只校验 URL 路径段，Body 里的 `ids[]` 或目标资源极易漏检！
5. **阶段 5 — MCP、WebSocket 与媒体流（Real-Time & Streaming）**：
   - SSE/WS 建立的 `sessionId` 是否绑定了创建者身份？别人拿到或猜到 `sessionId` 能否 `POST /mcp/message` 注入？
   - `ReadToEndAsync()` 读取请求体是否有字节上限？下行推送 `Channel` 是否有界？并发会话数和空闲时间是否有上限？
   - 工具白名单为空 `[]` 或解析异常时是 **Fail-Closed（拒绝全部）** 还是 **Fail-Open（放行全部）**？
   - 视频 HLS `.m3u8`、图片缩略图、文件下载、终端 WS 是否把长效管理员 JWT 拼进 URL？
6. **阶段 6 — 反代、网关与插件侧车（Proxy & Sidecar Boundaries）**：
   - 代理转发前是否无条件剥离客户端伪造的内部头（`X-LWT-*`、`X-Internal-*`、`X-Auth-User`）？
   - **匿名路由（`auth: "none"` / `PublicPath`）转发到上游时，是否误注入了平台内部密钥？**
   - 上游网关鉴权是否只判断了 Cookie 存在性而未验签？密钥比对是否全部使用恒定时间算法？
   - 子应用自带 `Authorization` 头（如第三方 OAuth/API）时，宿主中间件是否会抢占解析导致误报 `401`？

---

## 2. 十二类高频漏洞反模式与根治对照表

下表将本次重构中实际暴露并根治的 27 项问题归纳为 12 类跨项目通用反模式，便于后续代码评审直接对照：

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

> STRIDE 缩写：`S` Spoofing（身份伪造）、`T` Tampering（篡改）、`R` Repudiation（抵赖）、`I` Information Disclosure（信息泄露）、`D` Denial of Service（拒绝服务）、`E` Elevation of Privilege（权限提升）。

---

## 3. 跨项目快速初筛命令集（复制即用）

审查任何新项目（.NET / Node / Go / Python）时，可先用以下 6 条只读搜索命令在 1 分钟内定位高危点：

```bash
# 1. 排查 URL Query 传凭据（?token= / ?apiKey= / ?key=）
grep -rn --exclude-dir=bin --exclude-dir=obj --exclude-dir=node_modules \
  -E 'Query\[["'\''](token|access_token|apiKey|key|lwt_token)["'\'']\]|searchParams\.get\(["'\''](token|apiKey|key)["'\'']\)' src/

# 2. 排查手写 JWT 验签（可能绕过统一黑名单/SecurityStamp 校验）
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'ValidateTokenAsync|ReadJsonWebToken|jwt\.verify\(|ParseWithClaims' src/

# 3. 排查前端把 Token 写入 localStorage / sessionStorage / document.cookie
grep -rn --exclude-dir=node_modules \
  -E '(localStorage|sessionStorage)\.(set|get)Item\([^)]*token|document\.cookie\s*=' src/

# 4. 排查不安全的密钥字符串直比（非恒定时间）与原始 Cookie 存在性判断
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'string\.Equals\([^)]*(Secret|Token|Password)|Cookies\.TryGetValue\(["'\''][^"'\'']*token' src/

# 5. 排查无上限请求体读取与无界异步队列（MCP / SSE / Webhook DoS 风险）
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'ReadToEndAsync|CreateUnbounded|io\.ReadAll\(' src/

# 6. 排查内部信任头（X-Internal-* / X-LWT-*）是否在多处散落注入
grep -rn --exclude-dir=bin --exclude-dir=obj \
  -E 'X-[A-Z0-9_-]*(Internal|Secret|Auth-User|Caller)' src/
```

---

> 下一步：阅读 **[02. Web / API / MCP / 插件网关处理流程与架构模式](02-api-mcp-plugin-auth-flows.md)**，查看各项根治方案的标准架构设计与时序流程。
