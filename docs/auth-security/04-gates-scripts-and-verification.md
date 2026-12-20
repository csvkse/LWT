# 04. 自动化门禁、测试矩阵与验证命令速查

> 安全改造如果不固化为自动化门禁，往往会在 2~3 个迭代后因新接口或快捷绕路而回退。本文档整理全套**防回归静态门禁、安全负向测试用例清单与常用验证命令**。

---

## 1. 六维自动化防回归门禁矩阵

| 层级 | 门禁脚本 / 测试类 | 强制守护的不变量 |
| :--- | :--- | :--- |
| **L1 后端认证架构门禁** | [AuthArchitectureTests.cs](../../tests/LinuxWebTool.ArchitectureTests/AuthArchitectureTests.cs)<br>[ArchitectureTests.cs](../../tests/LinuxWebTool.ArchitectureTests/ArchitectureTests.cs) | • `ARCH-AUTH-01`：`JwtIssuer.cs` 之外禁止调用 `ValidateTokenAsync` / `ReadJsonWebToken`<br>• `ARCH-AUTH-02`：`src/` 下严禁出现 `Request.Query["apiKey"\|"key"\|"token"\|"lwt_token"]`<br>• `ARCH-AUTH-03`：`"X-LWT-Internal-Secret"` 字面量仅允许出现在白名单集中策略类<br>• `ARCH-AUTH-04`：禁止 `PasswordHasher` 出现 `SHA256.HashData`、禁止 `WebsiteProxy` 原始 Cookie 绕过、强制恒定时间密钥比对<br>• `LinuxArch024`：全部 Controller 必须在 `ApiKeyMiddleware` 显式声明权限归属<br>• `LinuxArch065`：校验 `AuthController` 下发 `HttpOnly` Cookie 且不读取 `Query["token"]` |
| **L1b OAuth / 次级协议 / MCP 门禁** | `OAuthGovernanceGateTests.cs`（多用户 OAuth/OIDC 项目通用模板） | • 禁止 `LocalOAuthScheme` 读取 `Query["access_token"]` 或 `Query.TryGetValue("access_token", ...)`<br>• 禁止 `AccountController` 与 `UserGrantsController` 暴露 `LocalOAuthScheme`<br>• 强制限流策略覆盖主登录、Legacy `GetJwtToken`、`bind-existing` 与 `change-password`<br>• 强制 WebDAV Basic Handler 校验 `Active`、`AllowApi`、`storage` Scope、`AllowedResources` 与 `KeySecurityVersion`<br>• 禁止 MCP 会话跟踪回退 `ctx.Connection.Id`，强制归属校验与 `2 MiB` Body 上限 |
| **L2 前端静态、ESM 语法与零存储门禁** | [frontend-gate.cjs](../../src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs)<br>`node --check <esm.js>` | • `FE-AUTH-01`：严禁 `/app`、`/spa` 全部认证与请求模块通过 `localStorage`/`sessionStorage` 读写 JWT 令牌或写 `document.cookie`<br>• `FE-WS-REMOTE-AUTH`：WS URL 严禁拼接 `?token=` 或传 `auth.token`<br>• **ESM 语法预检**：原生零构建项目在热更前对全部改动 JS 执行 `node --check`，防止重复 `import` 导致浏览器首屏白屏 |
| **L3 插件安全门禁** | [check-plugin-security-gates.mjs](../../scripts/check-plugin-security-gates.mjs) | 扫描全仓 Go 插件源码与 `plugin.json`：禁止弱鉴权、强制回环监听、禁止无上限 `ReadAll`、校验端口与反代契约 |
| **L4 凭据与仓库卫生门禁** | [.githooks/security-gate.cjs](../../.githooks/security-gate.cjs)<br>仓库卫生单测 | • 扫描暂存区/全仓阻断硬编码密钥、API Key、JWT、私钥与 `.env` 提交<br>• 断言仓库零 `.pfx`/`.p12` 私钥、零硬编码证书密码、零 `App_Data/WeChat_*` 运行期日志，且 `.gitignore` 无 `!*.pfx` 例外 |
| **L5 运行态全接口安全扫描** | `scripts/api-test-security.mjs`（多端点项目参考） | 对开发实例自动遍历 OpenAPI 端点，零写入检测匿名绕过、伪造 `alg:none` JWT、Query 凭证、CORS、安全头与注入堆栈泄露 |

---

## 2. 二十四条必测安全负向回归用例清单

新项目落地或修改认证/授权逻辑后，以下 24 条用例（基础 16 条 + 多用户 OAuth/MFA/次级协议/跨平台扩展 8 条）应按项目能力范围保持 100% 绿灯：

| 编号 | 场景 | 预期结果 | LWT 参考测试 |
| :---: | :--- | :--- | :--- |
| **T-01** | PHC PBKDF2-SHA256 随机盐哈希，拒绝旧 64-hex SHA-256 与明文 | 同密码两次哈希不同；旧哈希与明文均返回 `false` | `PasswordHasherTests` |
| **T-02** | 双密钥 JWT 轮换 | `RotateSigningKey()` 后旧 `kid` 与新 `kid` Token 均验签通过 | `RemoteHostDownloadAuthTests` |
| **T-03** | 登录下发 `HttpOnly SameSite=Lax` Cookie 并支持全站 API | 仅带 Cookie 访问 `/api/Auth/Check`、`/api/Overview` 返回 `200` | `UnifiedAuthSecurityTests` |
| **T-04** | 单设备主动退出（`POST /api/Auth/Logout`） | 退出前 `200`，退出后同一 Token 立即 `401` | `UnifiedAuthSecurityTests` |
| **T-05** | 改密最小 12 位限制 | `<12` 位新密码返回 `400` | `UnifiedAuthSecurityTests` |
| **T-06** | Cookie-only CSRF 守卫 | 跨站 `Origin` 或 `Sec-Fetch-Site: cross-site` POST 返回 `403`；同源返回 `200` | `UnifiedAuthSecurityTests` |
| **T-07** | 短效资源票据单次消费防重放 & 拒绝 `?token=` | 错路径 `401`；首次匹配 `200`；二次重放 `401`；旧 `?token=` `401` | `UnifiedAuthSecurityTests` |
| **T-08** | API Key Header-only，拒绝 Query 传参 | `X-Api-Key` / `Bearer lwt_` 返回 `200`；`?apiKey=` / `?key=` 返回 `401` | `ApiKeyFunctionalTests` |
| **T-09** | `audit:read` 独立隔离 | 未授 `audit:read` 访问 `/api/History`、`/api/Logs` 返回 `403`；`DELETE /api/History` 始终 `403` | `ApiKeyFunctionalTests` |
| **T-10** | 批量执行逐条权限拦截 | `BatchExecute` 含未授权 `CommandId` 或受限 Key 传临时命令返回 `403` | `ApiKeyFunctionalTests` |
| **T-11** | 路径白名单防目录穿越与前缀碰撞 | `..`、`%2e%2e`、`%252e%252e`、`\`、`/foo2` 全部返回 `false` | `ApiKeyPermissionMatrixTests` |
| **T-12** | MCP `AllowedTools` Fail-Closed | `null`/`""`/`[]`/非 JSON 字符串返回 0 工具且调用被拒；仅 `["*"]` 全量放行 | `ApiKeyPermissionMatrixTests`<br>`McpTwoLevelTreeAndDispatchUnitTests` |
| **T-13** | MCP SSE 会话所有者隔离 | 另一把有效 API Key 向他人 `sessionId` 发送 `POST /mcp/message` 返回 `403` | `McpFunctionalTests` |
| **T-14** | MCP 请求体 `2 MiB` 上限 | 超 2 MiB JSON-RPC POST 返回 `413 Payload Too Large` | `McpFunctionalTests` |
| **T-15** | 网站代理禁止原始 Cookie 绕过 | 伪造 `Cookie: lwt_token=forged` 访问 `/s/<alias>/` 返回 `401` | `GatewayFunctionalTests` |
| **T-16** | 插件反代匿名路由零内部密钥注入 | `auth: "none"` 剥前缀但不注入 `X-LWT-Internal-Secret`；`platform_session` 验签后注入 | `PluginSubpathProxyTests`<br>`UnifiedAuthSecurityTests` |
| **T-17** | 外部登录 `bind-existing` MFA 与锁定拦截 | 已启 TOTP/Passkey 账号凭密码绑定被拒；连续输错密码触发 `LockoutEndUtc` 锁定 | `AuthAuditRemediationTests` |
| **T-18** | 未登录前置 Step-Up（忘记密码）失败不踢在线会话 | 连续 5 次错码仅锁挑战会话，`SecurityVersion` 与受害者在线 Refresh Token 均保持有效 | `AuthAuditRemediationTests` |
| **T-19** | 次级协议（WebDAV Basic API Key）五重校验 | 禁用/仅 MCP/无 `storage` Scope/越界路径/旧 `KeySecurityVersion` 的 Key 一律 `401`/`403` | `AuthAuditRemediationTests` |
| **T-20** | API Key 状态机与护栏策略 Fail-Closed | `Clone` 保留 `AllowedResources`/`GuardrailPolicyId`；`AdminToggle` 拒绝复活 `Revoked`/`SuspendedByPasswordChange`；护栏缺失/超 CIDR/只读写请求返回 `403` | `AuthAuditRemediationTests` |
| **T-21** | 双 `HttpOnly` Cookie（`at`+`rt`）CSRF 与 RTR 宽限期 | 跨站 `Origin`/`Sec-Fetch-Site: cross-site` 调用 `LogoutAll`/`Refresh` 拦 `403 csrf_origin_rejected`；同源 10s 宽限期返回 `409`，异指纹重放连坐吊销全族 | `AuthAuditRemediationTests`<br>`DualJwtRefreshRotationTests` |
| **T-22** | Linux 下相对 OAuth 回调 URI 与非法 Scheme 拦截 | `/api/identity/external-login/callback/github` 在 Linux 通过；`javascript:`/`data:`/`//evil` 均被拒 | `ExternalProviderConfigurationTests`<br>`AuthAuditRemediationTests` |
| **T-23** | FIPS-203 ML-KEM-768 跨平台封装/解封装闭环 | 无论底层 OpenSSL 是否支持原生 ML-KEM，均输出 1184B 公钥、1088B 密文、32B 一致共享密钥与 AES-GCM 解密成功 | `AuthAuditRemediationTests`<br>`AnonymousEndpointRedlineTests` |
| **T-24** | 本地 TLS 自签证书按需生成与 `0600` 权限复用 | 未配外部 `.pfx` 时自动生成自签证书与 `.pwd`（Linux 均为 `0600`），二次加载复用同一指纹 | `AuthAuditRemediationTests` |

---

## 3. 常用验证命令速查

> 提醒：在 LWT 仓库中，直接执行本地 `dotnet build/test` 受 `REMOTE-BUILD-FIRST` 门禁保护；首选远端构建 `node scripts/build-remote-first.mjs`。经用户明确许可采用本地构建时，需携带 `LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="<原因>"`；在 Paseo 容器内运行测试时建议前缀 `env -u LWT_RUNTIME_DIR` 隔离环境变量。

### 3.1 前端、安全与插件门禁（秒级，零 `.NET` 依赖）

```bash
# 1. 全仓敏感凭据扫描
node .githooks/security-gate.cjs --full

# 2. 前端架构与安全门禁（含 FE-AUTH-01 与 FE-WS-REMOTE-AUTH）
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs

# 3. 设计令牌与插件安全门禁 + UI/Agent 契约
node scripts/token-lint.cjs && \
  node scripts/check-plugin-security-gates.mjs && \
  node scripts/verify-ui-and-agent-contracts.mjs

# 4. 关键认证相关前端单测（需 --experimental-vm-modules）
node --experimental-vm-modules --test \
  tests/frontend/nodes-and-switcher.test.mjs \
  tests/frontend/plugin-url-resolver.test.mjs \
  tests/frontend/workbench-tray.test.mjs \
  tests/frontend/login-request-timeout.test.mjs
```

### 3.2 `.NET` 认证与授权定向回归测试

```bash
# 1. 认证安全架构门禁（ARCH-AUTH-01~04 + 控制器归属 + Cookie/Query 门禁）
env -u LWT_RUNTIME_DIR LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="auth regression verification" \
  dotnet test tests/LinuxWebTool.ArchitectureTests/LinuxWebTool.ArchitectureTests.csproj \
  -c Release --nologo \
  --filter "FullyQualifiedName~AuthArchitectureTests|FullyQualifiedName~LinuxArch024|FullyQualifiedName~LinuxArch065|FullyQualifiedName~PreviewFeaturesUnitTests"

# 2. 认证/密码/票据/权限矩阵/MCP 单元测试
env -u LWT_RUNTIME_DIR LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="auth regression verification" \
  dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj \
  -c Release --nologo \
  --filter "FullyQualifiedName~PasswordHasherTests|FullyQualifiedName~RemoteHostDownloadAuthTests|FullyQualifiedName~ApiKeyPermissionMatrixTests|FullyQualifiedName~McpTwoLevelTreeAndDispatchUnitTests|FullyQualifiedName~DynamicPluginMcpToolProviderTests"

# 3. 端到端认证/API Key/MCP/网关/插件反代集成测试
env -u LWT_RUNTIME_DIR LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="auth regression verification" \
  dotnet test tests/LinuxWebTool.IntegrationTests/LinuxWebTool.IntegrationTests.csproj \
  -c Release --nologo \
  --filter "FullyQualifiedName~UnifiedAuthSecurityTests|FullyQualifiedName~ApiKeyFunctionalTests|FullyQualifiedName~McpFunctionalTests|FullyQualifiedName~GatewayFunctionalTests|FullyQualifiedName~ApiIntegrationTests|FullyQualifiedName~PluginSubpathProxyTests"
```

### 3.3 部署后真机 `curl` 安全冒烟模板（任意项目通用）

将 `BASE_URL`、`ADMIN_PASS` 与 `API_KEY` 替换为目标测试环境（严禁把真实凭据写入脚本或日志）：

```bash
BASE_URL="http://127.0.0.1:5272"
COOKIE_JAR="$(mktemp)"
trap 'rm -f "$COOKIE_JAR"' EXIT

# 1. 登录并验证 Set-Cookie 具备 HttpOnly + SameSite=Lax
curl -sS -D - -c "$COOKIE_JAR" -o /dev/null \
  -H "Content-Type: application/json" \
  -d "{\"userName\":\"admin\",\"password\":\"${ADMIN_PASS}\"}" \
  "${BASE_URL}/api/Auth/Login" | grep -iE '^(HTTP/|set-cookie:)'

# 2. 仅凭 HttpOnly Cookie 访问受保护接口 -> 200
curl -sS -o /dev/null -w "Cookie Check: %{http_code}\n" -b "$COOKIE_JAR" "${BASE_URL}/api/Auth/Check"

# 3. 跨站 Origin + Cookie POST -> 必须 403 (CSRF 守卫)
curl -sS -o /dev/null -w "Cross-Origin POST: %{http_code}\n" -X POST \
  -b "$COOKIE_JAR" -H "Origin: https://evil.example" "${BASE_URL}/api/Auth/Renew"

# 4. 伪造原始 lwt_token Cookie 访问受保护端点 -> 必须 401
curl -sS -o /dev/null -w "Forged Cookie: %{http_code}\n" \
  -H "Cookie: lwt_token=forged.invalid.value" "${BASE_URL}/api/Overview"

# 5. Query 传参 API Key -> 必须 401；Header 传参 -> 200/403(按 Scope)
curl -sS -o /dev/null -w "Query apiKey: %{http_code}\n" "${BASE_URL}/api/Overview?apiKey=${API_KEY}"
curl -sS -o /dev/null -w "Header X-Api-Key: %{http_code}\n" -H "X-Api-Key: ${API_KEY}" "${BASE_URL}/api/Overview"

# 6. 主动退出后复用同一 Cookie -> 必须 401 (服务端 jti 真吊销)
curl -sS -o /dev/null -w "Logout: %{http_code}\n" -X POST \
  -b "$COOKIE_JAR" -H "Origin: ${BASE_URL}" -H "Content-Type: application/json" \
  -d '{"allSessions":false}' "${BASE_URL}/api/Auth/Logout"
curl -sS -o /dev/null -w "Post-Logout Check: %{http_code}\n" -b "$COOKIE_JAR" "${BASE_URL}/api/Auth/Check"
```

### 3.4 零依赖 Node.js 全链路在线契约验收模板（双 Cookie + CSRF + RTR + 自动清理）

适用于对开发实例执行**可重复、零残留**的全链路认证契约实测（支持 MFA 管理员环境——自动注册一次性测试账号并在结束时自助注销）：

```javascript
// 运行：BASE_URL=http://127.0.0.1:30859 node verify-auth-live.mjs
import assert from 'node:assert/strict';

const base = process.env.BASE_URL || 'http://127.0.0.1:30859';
const user = `acpt${Date.now().toString(36).slice(-6)}`;
const pass = 'AcptLive#2026!Secure';

// 1. 注册临时账号并登录，校验双 HttpOnly Cookie 属性
assert.equal((await fetch(`${base}/api/Auth/Register`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userName: user, password: pass }),
})).status, 200);

const loginRes = await fetch(`${base}/api/Auth/Login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userName: user, password: pass }),
});
assert.equal(loginRes.status, 200);
const cookies = loginRes.headers.getSetCookie();
const at = cookies.find(c => c.startsWith('infiniweb_at='));
const rt = cookies.find(c => c.startsWith('infiniweb_rt='));
assert.ok(at && /httponly/i.test(at) && /samesite=lax/i.test(at));
assert.ok(rt && /httponly/i.test(rt) && /samesite=strict/i.test(rt));
const atPair = at.split(';', 2)[0];
const rtPair = rt.split(';', 2)[0];

// 2. 纯 Cookie 调 /Me（无 Authorization 头）-> 200
assert.equal((await fetch(`${base}/api/Auth/Me`, { headers: { Cookie: atPair } })).status, 200);

// 3. 跨站 CSRF 拦截（分别覆盖 at Cookie 与 rt Cookie）-> 403 csrf_origin_rejected
for (const [path, cookie] of [['/api/Auth/LogoutAll', atPair], ['/api/Auth/Refresh', rtPair]]) {
  const r = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, 'csrf_origin_rejected');
}

// 4. 同源 Refresh 双轮换 + 同源 Logout 全清并吊销
const refRes = await fetch(`${base}/api/Auth/Refresh`, {
  method: 'POST',
  headers: { Cookie: rtPair, Origin: base, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
  body: '{}',
});
assert.equal(refRes.status, 200);
const rt2Pair = refRes.headers.getSetCookie().find(c => c.startsWith('infiniweb_rt=')).split(';', 2)[0];
assert.notEqual(rt2Pair, rtPair);

const outRes = await fetch(`${base}/api/Auth/Logout`, {
  method: 'POST',
  headers: { Cookie: `${atPair}; ${rt2Pair}`, Origin: base, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
  body: '{}',
});
assert.equal(outRes.status, 200);
assert.equal((await fetch(`${base}/api/Auth/Refresh`, {
  method: 'POST', headers: { Cookie: rt2Pair, Origin: base, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: '{}',
})).status, 401);

// 5. 重登并自助注销临时账号，保证开发库零残留
const reloginAt = (await fetch(`${base}/api/Auth/Login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userName: user, password: pass }),
})).headers.getSetCookie().find(c => c.startsWith('infiniweb_at=')).split(';', 2)[0];
const delRes = await fetch(`${base}/api/identity/account/delete`, {
  method: 'POST',
  headers: { Cookie: reloginAt, Origin: base, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: pass, confirm: true, reason: 'live_acceptance_cleanup' }),
});
assert.ok(delRes.status === 200 || delRes.status === 202);
console.log('[PASS] Full live auth contract & cleanup verified.');
```

### 3.5 Playwright 真实浏览器多 SPA 闭环验收清单（零 `localStorage` 专项）

针对每个独立 SPA 入口（如 `/app` 与 `/spa`）依次完成以下 6 步浏览器实测（优先用独立测试账号，测完清理）：

1. **ESM 语法预检（发版前 1 秒）**：`for f in <changed_js>; do node --check "$f"; done`（拦截重复 `import` 等裸 ESM 白屏错误）。
2. **历史残留清零验证**：在目标域名预先写入 `localStorage.setItem('userToken'|'ddns_token'|'apijson_auth_token', 'stale.jwt')`，硬刷新进入登录页，断言所有历史键立即变为 `null` 且无未捕获 JS Error。
3. **独立表单登录与零暴露验证**：通过该 SPA 自身表单登录成功后，执行页面求值断言：
   - `Object.keys(localStorage).some(k => /token|jwt|auth/i.test(k)) === false`；
   - `document.cookie` 不包含 `infiniweb_at` / `infiniweb_rt` / `lwt_token`（证明严格 `HttpOnly`）。
4. **硬刷新保活验证**：携带新查询参数强制整页重载（彻底清空 JS 内存）直达受保护子路由（如 `/app/#/notifications`、`/spa#/security`），断言不跳登录页/不弹登录框、顶部显示当前用户名且 `0 JS Console Errors`。
5. **跨 SPA 无感 SSO 验证**：在同一浏览器上下文直接访问另一 SPA 入口，断言凭共享 `HttpOnly` Cookie 直接认证成功且 `localStorage` 保持零令牌。
6. **独立退出与复刷验证**：点击当前 SPA 退出/断开连接按钮后再次强制整页重载，断言已跳回登录页/弹出登录框（服务端 Cookie 已清除且刷新家族已吊销）。

---

> 回到总纲：[`docs/auth-security/README.md`](README.md)
