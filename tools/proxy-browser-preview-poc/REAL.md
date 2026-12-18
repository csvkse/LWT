# 真实白名单网站交互预览 PoC（独立集成验证）

> 范围：仅位于 `tools/proxy-browser-preview-poc/` 的独立 PoC；保留原有 `preview.js` / `verify.cjs` 原型不变。不修改线上服务、设置、部署、端口、域名、监听器、扩展或 Caddy，不写入 Git。

## 1. 用途与组成

- `real-preview.cjs`：独立 Node broker + 可信外壳/预览子帧运行时。
  - **真实复用插件模块**：直接加载仓库真实插件 `plugins/proxy-browser/lib/egress.js`（`EgressGuard`）与 `plugins/proxy-browser/lib/session-store.js`（`SessionManager`），验证其为真实插件类实例。
  - **真实公网出口**：所有上游页面、图片、GET 表单请求由 Node broker 发起；每次请求及每个重定向跳转都调用真实 `EgressGuard.check`（协议、用户信息、站点/资源主机白名单、DNS 解析、公网 IP 校验、证书校验）。响应流有字节上限（HTML/图片大小）、超时与内容类型限制；重定向目标同样经 `EgressGuard` 校验；只允许 HTTP 200-299。
  - **一次性隔离会话**：`SessionManager` 使用工作区外临时目录（`AO_SCRATCH_DIR` 或系统临时目录）创建临时会话、一次性 ticket 与 Cookie 续传；运行结束关闭会话、停止定时器并删除隔离目录。
  - **严格解析与渲染**：真实抓取的 HTML 用 `DOMParser` 结构化解析，只接受安全的文本/链接/图片/GET 表单模型；剥离脚本、外链样式、内联样式、事件属性、`href`、`action`、`src` 等；子帧只渲染白名单节点，不使用上游脚本或样式。
  - **不透明沙箱 + 限制性 CSP**：预览子帧 `sandbox="allow-scripts allow-forms"`（无 `allow-same-origin`），`referrerpolicy="no-referrer"`，文档带 nonce CSP：`default-src 'none'; script-src 'nonce-...'; style-src 'nonce-...'; img-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`。
  - **帧绑定有界动作通道**：外壳与子帧之间仅通过独立 MessageChannel 通信；动作仅限 `navigate(linkId)`、`resource-request(resourceId)`、`submit-form(formId, values)` 等已解析模型内的有限动作；未知动作/消息、非法 ID、越界字段、超长载荷均被拒绝，且不触发 broker 调用或网络请求。
  - **结构性防任意抓取**：子帧 cookie/storage/父窗口访问被拒；未经 CSP/broker 允许的 fetch/图片/弹窗被拦截；浏览器不直接访问任何上游；仅 broker 联系白名单上游。
- `verify-real.cjs`：完整浏览器 + broker 端到端验收脚本，生成 `artifacts/live-acceptance/pb-real-preview/report.md` 与脱敏截图。

## 2. 真实 vs 本地模拟传输边界

| 维度 | 性质 | 说明 |
| :--- | :--- | :--- |
| 既有 LWT 入口 `http://10.126.1.70:5272` 登录 + 只读资产 GET | **真实** | 使用既有 5272 入口，真实登录 `/app/#/login` 与一次未拦截只读 GET `/api/Plugins/proxy-browser/Assets/index.html`；不打印/记录凭据或 Cookie 值。 |
| 可信外壳交付（精确插件资产 URL 上覆） | **本地模拟传输** | 仅对精确 URL `/api/Plugins/proxy-browser/Assets/index.html` 的 GET 由浏览器内 Playwright `route.fulfill` 返回 PoC 外壳；不触达、不修改 LWT 服务端。 |
| 外壳到 broker 的动作通道 | **本地模拟传输** | Playwright 页面 `exposeBinding` 有界绑定（仅主帧可调用），非生产服务端路由。 |
| 上游网页/图片/GET 表单网络出口 | **真实** | 独立 Node broker 走真实 DNS + 公网 IP 校验 + TLS 证书校验 + 真实公网 HTTPS 请求，调用真实插件 `EgressGuard`/`SessionManager`。 |
| 预览子帧 | **真实 Chromium 边界** | 不透明 sandbox iframe + nonce CSP + MessageChannel。 |
| 浏览器进程沙箱 | **真实** | `chromiumSandbox: true`；检查 OS 进程树无 `--no-sandbox`/`disable-sandbox` 参数，并以 `chrome://sandbox` 正证据确认 Renderer/Lockdown/Untrusted/lowbox。若被禁用则明确失败。 |

> 注意：既有 LWT 入口为 LAN HTTP；本 PoC 只做真实登录与一次只读资产读取。外壳分发与 broker 动作通道为浏览器本地/Playwright 模拟传输，上游网络出口与插件 `EgressGuard`/`SessionManager` 是真实调用。

## 3. 选取的公网站点（只读、无害）

- 页面：`https://en.wikipedia.org/wiki/Web_browser`（公开条目）
- 允许资源主机：`thumb.wikimedia.org`，资源路径前缀 `/wikipedia/`
- 导航路径前缀：`/wiki/`、`/w/index.php`
- 验证内容：
  1. 真实抓取并解析的文章内容与真实批准图片（broker 拉取后以 `data:image/...;base64` 在沙箱子帧解码渲染）。
  2. 点击真实解析出的站内链接（`application` -> `/wiki/Application_software`）并返回原文。
  3. 真实 GET 搜索表单填入无害占位词 `lwt preview test` 并提交到 `/w/index.php`，结果页面回显输入词且 HTTP 200。
  4. 良性本地负向控制：未知动作/消息、非法 ID/越界字段/超长载荷、未授权 URL/协议/主机/路径/方法/重定向/大小上限，均在网络请求前被拒；拒绝后可信返回恢复。
  5. 隔离控制：子帧不透明源（`window.origin === null`）、无法访问父窗口文档/位置、cookie/storage 被拒、未授权 fetch/图片/弹窗被 CSP/沙箱阻断、broker 绑定拒绝子帧调用。
  6. 清理：销毁预览 iframe/MessagePort、关闭浏览器上下文与进程、关闭会话并删除工作区外隔离状态目录。

## 4. 复现命令

在仓库根目录执行（凭据仅在运行时从 `env/.envprodfordev` 读取，不打印、不写入报告/截图）：

```powershell
pwsh -NoProfile -Command "node tools/proxy-browser-preview-poc/verify-real.cjs"
```

产物：

- 报告：`artifacts/live-acceptance/pb-real-preview/report.md`
- 脱敏截图（仅裁剪可信 `#preview-card`：公开内容、上游主机/路径、HTTP 状态、资源/表单标记，不含真实 LWT 页面/凭据）：
  - `artifacts/live-acceptance/pb-real-preview/preview-article.png`
  - `artifacts/live-acceptance/pb-real-preview/preview-link.png`
  - `artifacts/live-acceptance/pb-real-preview/preview-form-result.png`

## 5. 已知范围与限制

- 仅验证单一明确范围的公网只读站点与一个真实 GET 搜索表单；不实现登录态、第三方 Cookie、JS/SPA、下载、弹窗、上传、WebSocket、任意站点通用渲染或生产服务端接入。
- 没有模拟上游 HTML、图片或表单结果；没有禁用证书校验、沙箱、出口守卫或白名单。
- 未对任何真实系统进行弱点探测；隔离测试仅使用良性本地控制输入。
