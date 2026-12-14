# 插件中心代理浏览器可行性方案（工作台即浏览器）

> 状态：调研稿（未实施） · 2026-12-14
> 基线为 53a1ebc 加本地未提交变更（含 WorkbenchView.js），只读源码与公开资料，未部署或实测。
> 按“服务器代为浏览”理解需求。允许输入任意合规公网 HTTP(S) 地址，首期仅标准端口。非目标包括内网访问、系统级代理、绕过站点限制、持久登录与保证所有网站可用。

---

## 1. 结论

**有条件可行。** 推荐常驻插件提供可信工作台，服务器侧独立非特权服务运行 Chromium。地址栏、后退、前进、刷新与停止控制一个远端标签页。工作台只接收画面及纯文本状态，不加载外站 HTML。若无法提供隔离运行环境或受控出口，暂缓开放公网浏览。

不建议 iframe 直嵌任意外站，也不建议在现有子路径反代上做 HTML 改写。二者要么被目标站 `X-Frame-Options` / CSP 拦截，要么把外站脚本提升到平台同源，直接威胁管理会话。

落地前必须先做一项安全前置：收紧 `WorkbenchView` 的 URL 覆盖与 token 下发逻辑（见 §5.1）。否则“任意 URL 工作台”本身就是现有 token 泄露面。

---

## 2. 已核实事实（只读）

### 2.1 工作台与 iframe

- 工作台路由：`src/LinuxWebTool.WebHost/wwwroot/app/router/index.js:15`，`/workbench/:id` 全屏加载 `WorkbenchView.js`。
- iframe 地址：`WorkbenchView.js:45` 取 `overrideUrl || consoleUrl`；`:214-222` 以 `sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals allow-popups"` 加载。
- 任意 URL 覆盖：`WorkbenchView.js:146-152` 监听 `LWT_OPEN_WORKBENCH`，只校验 `type` 与 `url`，**不校验消息来源、不限制目标 origin**。
- token 下发：`WorkbenchView.js:131-138` 在 iframe load 后以 `postMessage(..., '*')` 发送 `LWT_PLUGIN_ENV`，载荷含 `auth.token`、端口与 hostname。`PluginWebviewModal.js:190-202`、`:225-242` 是同一模式的另一份实现。
- 同源增强器：`workbenchEnhancer.js:198-223` 直接读取 `iframe.contentDocument`；`:307-321` 还会在 iframe 内执行自定义 JS。也就是说，只要 iframe 与宿主同源，页面脚本即拥有与工作台相同的 DOM/存储访问能力。
- 现有插件 UI 通过 `LWT_OPEN_WORKBENCH` 打开自己的控制台或工作台：`plugins/web-vscode/ui/index.html:454-459`；dsh 则直接跳 `/plugins/dsh/`（`plugins/dsh/ui/index.html:451-454`）。

### 2.2 插件网关真实链路

- 子路径反代入口：`PluginIngressMiddleware.cs:148-183`。仲裁胜出后调用 `PluginGatewayRouteResolver.TryResolve`（`:153`），再取 `PluginEntryBootstrapper` 与 `PluginSubpathForwarder`（`:168-173`）。
- 挂载前缀：`PluginGatewayRouteResolver.cs:184-193`。standard 轨固定 `/plugins/{id}`；stealth 轨用声明的全局路径。
- 剥前缀与响应改写：`PluginSubpathProxyTransformer.cs:72-97` 剥挂载前缀并重写上游地址；`:138-165` 只改写 `Set-Cookie` 的根 `Path` 与 `Location`。
- 响应体改写明确未实现：`PluginIngressModels.cs:146-152` 注明 `BodyRootRelative` 是无效字段，“动态 import / Worker / WebSocket URL 无法安全正则重写”。
- 转发器使用解析后的 policy.Destination：`PluginSubpathForwarder.cs:28-39`，`UseProxy=false`、禁止自动重定向、禁用 Cookie、关闭响应缓冲。
- 宿主保留路由：`HostReservedRoutes.cs:10-23` 保护 `/health`、`/api/`、`/app/`、`/assets/`、`/terminal`；`:61-62` 禁止插件声明全局根路径 `/`。
- 两套现成工作台的差异：
  - dsh 使用 `subpath_proxy` + `namedPort` + 入口引导，`plugins/dsh/plugin.json:33-94`；一次性启动令牌由 `plugins/dsh/lib/service.js:133-218` 从子进程 stdout 捕获，`/entry` 交给平台重定向。
  - web-vscode 的 allocatedPort 对应 purpose=api。`plugins/web-vscode/lib/bridge.js:168` 返回 `lib/vscode.js:62-65` 的 publicUrl()，由主机与 IDE 端口构成，可能跨源。`utils/pluginUrlResolver.js:26` 对 Resident 区分 web 与 api，`WorkbenchView.js:36-45` 优先网关，否则静态控制台。推荐仿 DSH 声明 web，直接呈现浏览器。
- 现有 `socks5-forwarder` 插件具备 SOCKS5 与 HTTP CONNECT 入站（`cmd/socks5-forwarder/listener.go:151-162`、`:376`），清单声明 `network:egress`，但**没有 ingress 声明**，当前只服务容器/局域网侧，不是宿主浏览器的出网入口。

### 2.3 复用资产

- 插件桥接底座：`plugins/_runtime/lib/server.js:121-197`（`createAuthorizer`、`createBridgeServer`、公共 `/health`、按路由鉴权）；`plugins/_runtime/lib/runtime.js:33-241`（运行时安装与状态）。
- 子路径反代与鉴权：上述 `PluginSubpathProxyTransformer` / `PluginSubpathForwarder`；路由安全模式见 `PluginIngressModels.cs:155-163`。
- `tests/smoke/package.json` 有 Playwright 测试依赖，未确认可复用的生产浏览器服务。SOCKS5 只解决传输，工作台 iframe 无法凭此单独指定客户端代理。

---

## 3. 推断与待验证

| 编号 | 内容 | 性质 |
| :--- | :--- | :--- |
| A | 目标站可拒绝嵌入，直嵌默认由客户端访问，无法满足服务器出网 | 浏览器机制，具体站点待测 |
| B | `subpath_proxy` 对 WebSocket Upgrade 的透传未见到覆盖测试；YARP 本身支持升级，但 `PluginSubpathProxyTransformer` 没有 WS 场景用例 | 待验证 |
| C | `socks5-forwarder` 是否已发布到宿主或容器外、可否作为 Chromium 的出口代理 | 待验证 |
| D | CDP 画面流的 CPU、内存、带宽、输入延迟数字 | 推断/估算，需实测 |
| E | dsh 的 `trustedHosts` 与入口令牌方案只适用于“平台自有应用”，不能推广到任意外站 | 推断 |

---

## 4. 三条路线比较

| 维度 | A. iframe 直嵌 | B. 同源反代 + HTML 改写 | C. 隔离远程浏览器 |
| :--- | :--- | :--- | :--- |
| 网站兼容性 | 受嵌入策略限制 | SPA/Worker/WS 易碎 | 较高，验证码、DRM、硬件认证仍可能失败 |
| 页面保真/登录 | 差，第三方 Cookie 受限 | 差，Cookie/Domain/绝对 URL 难改 | 高，容器内完整会话 |
| 平台安全 | 若同源则极高风险；跨域则功能受限 | 外站脚本进入平台同源，不可接受 | 外站不接触宿主 DOM/token |
| 实现复杂度 | 最低 | 高且无底 | 中高（Chromium + 流通道） |
| 出网控制 | 用宿主网络，难隔离 | 同左 | 容器内可强制代理与 ACL |
| 移动端 | 尚可 | 尚可 | 需触控映射与视口自适应 |
| 结论 | 否决 | 否决（通用场景） | **推荐** |

iframe 直嵌还有一个被忽略的现状风险：即使不加 `allow-same-origin`，现有工作台仍会把 `auth.token` 以 `'*'` 广播给任意覆盖 URL。B 路线则等于主动把外站变成同源页面。

---

## 5. 最简安全方案

### 5.1 前置加固（宿主，必须先做）

1. 两处消息处理均校验 event.source 为当前 iframe、event.origin 为可信来源、pluginId 匹配，并由平台解析目标。新插件固定自身网关路径。既有 VS Code 仅接受平台确认的当前 IDE 源及端口，禁止任意覆盖。HTTPS 下需验证混合内容限制。
2. 移除对 `overrideUrl` 的 token 注入；`LWT_PLUGIN_ENV` 仅在目标为插件自身可信控制台时发送，并改用明确 `targetOrigin`。
3. 工作台入口不再接受“任意 URL”，只接受插件声明的 `entry` 或平台拼装的 `/plugins/{id}/`。

### 5.2 新增 `proxy-browser` 插件

```text
工作台（平台可信 UI：地址栏 + canvas/img）
        │  HTTPS / WebSocket，走 /plugins/proxy-browser/
        ▼
proxy-browser bridge（Node，127.0.0.1:{port}）
        │  私有认证控制通道，仅允许下述业务命令，CDP 留在隔离端
        ▼
独立非特权服务（Playwright + Chromium，临时 profile）
        │  强制出口代理
        ▼
策略出口逐连接校验 → 经插件中心服务器公网出口访问网站
```

- 任意网站只在容器 Chromium 打开；宿主只收到 JPEG 帧与页面元数据。
- 远程浏览器**不接收**平台 Cookie/JWT；插件 bridge 用平台会话鉴权，Chromium 侧使用空 profile。
- 默认阻断回环、私网、链路本地与云元数据地址（`127.0.0.0/8`、`10/8`、`172.16/12`、`192.168/16`、`169.254/16`），仅 http/https；`file:`、`chrome:`、`devtools:` 一律拒绝。需要访问局域网时由配置显式放开并审计。
- 解析 URL 后拒绝内嵌凭据。出口校验全部 IPv4/IPv6、映射地址及实际连接地址，拒绝非公网目标，按校验结果建立连接。重定向、弹窗、Worker 和子资源同样受限。浏览器代理参数不能单独承担隔离。
- 每用户单会话、空闲 30 分钟回收、临时 profile 关闭即删；下载默认关闭或落到隔离目录。
- 禁用摄像头、麦克风、定位、通知、剪贴板写入等权限。

### 5.3 复用库

- `plugins/_runtime/lib/server.js`：桥接鉴权、公共健康检查、JSON/body 读取。
- `plugins/_runtime/lib/runtime.js` 仅参考生命周期管理。独立服务固定浏览器与依赖版本，单独升级和回退。
- Playwright（运行时新增，测试侧已有 1.56.1）负责导航、输入、选择器；画面用 CDP `Page.startScreencast`，避免轮询截图。
- 可选 `ws` 做帧通道；若后续需要更低延迟，再评估 WebRTC/noVNC，不在首期引入。
- `socks5-forwarder` 仅为候选，须先证明能执行上述策略。若只需完整桌面，可用 noVNC + RFB 服务换取现成键鼠和显示支持，代价是维护桌面栈及地址栏同步。首期优先验证单页 CDP，若帧率或输入不达标再比较。

---

## 6. 契约

Ingress（由平台鉴权，不把任意外站放进 iframe）：

```json
{
  "enabled": true,
  "scope": "standard",
  "routes": [{
    "name": "proxy-browser-ui",
    "purpose": "web",
    "match": { "path": "/", "pathType": "Prefix" },
    "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
    "transport": { "mode": "subpath_proxy", "bufferPolicy": "default" },
    "security": { "auth": "platform_session" },
    "rewrite": { "cookiePath": true, "location": true }
  }]
}
```

Bridge API（相对插件挂载点）。平台会话必需，内部密钥只证明网关来源。`PluginIngressMiddleware.cs:659` 检查登录态，`PluginSubpathProxyTransformer.cs:79-90` 清除内部头并注入内部凭据。需另证或新增可信主体与登录会话绑定，不能信任前端传入的用户 ID。禁用旧 JWT 外形回退。

- `GET /health` → `{ok}`，不返回会话信息。
- `POST /session` `{url, viewport}` → `{sessionId, state, url}`
- `GET /session/{id}` → `{state, url, title}`
- `DELETE /session/{id}` → `{ok}`
- `WS /session/{id}/stream` 下发有序 JPEG 二进制帧与 `{type:"state", url, title, canGoBack, canGoForward}`。上行限定 navigate、back、forward、reload、stop、resize、input。按帧尺寸映射坐标，校验类型、尺寸与速率。地址栏以实际提交导航后的 URL 为准，标题只用文本渲染。
- 握手校验 Origin、平台会话及所有权，禁止 URL 携带令牌。HTTP 写操作校验 CSRF。Node upgrade 单独鉴权，不能假定普通 HTTP 中间件覆盖。若升级不通则停止试点，独立验证其他传输的鉴权等价性。
- 创建后 starting → ready ↔ navigating → closing → closed，启动失败也进入清理。重复关闭幂等。策略拒绝 403、非本人或不存在 404、超额 429、服务不可用 503。WS 返回同义错误码。审计只记匿名会话标识、结果、耗时，不记键盘、帧或完整地址。

---

## 7. 性能估算（待实测）

建议首轮以 1280×720、10 fps、单实例单会话做实验。平均每帧 40 KiB 时约 3.28 Mbit/s，未含协议开销。仅保留最新待发帧，及时确认 CDP 帧。建议 LAN RTT ≤20 ms 时输入到显示 p95 ≤250 ms、冷启动首帧 p95 ≤10 s，连续运行 30 分钟无队列增长。均为拟议门槛，无实测数据。

---

## 8. 分期验收与回退

| 阶段 | 内容 | 验收 | 回退 |
| :--- | :--- | :--- | :--- |
| P0 | 隔离原型、入口与身份验证 | 两处拒绝非法消息，外部窗口无令牌，DSH 与 VS Code 原入口可用，可信身份及出口均可验证 | 关闭试点入口，保留安全限制 |
| P1 | 单会话、导航、限额、审计与回收 | 下方四组测试通过，前进后退与重定向后地址一致，桌面和窄屏可操作 | 拒绝新会话，关闭 WS，停止隔离实例，清除临时数据并停插件 |
| P2 | 多标签、剪贴板、上传下载、移动触控、出口代理选择 | 上传/下载隔离；代理切换后出口 IP 变化；窄屏可用 | 关闭对应配置开关 |
| P3 | 多会话配额、审计、空闲回收 | 并发与 TTL 生效；审计不含凭据 | 回退到单会话上限 |

默认关闭。回退后确认无残留进程、临时目录和可用旧连接，复测两个参考插件。若可信会话标识缺失，需评估网关契约扩展及兼容性。

---

## 9. 设计取舍与风险

- **画质/延迟 vs 安全**：帧流比 WebRTC 简单、易审计，但视频与高动态页面体验差；首期接受。
- **容器特权**：依据 AGENTS.md 的特权部署假设，禁止在平台容器里直接启动浏览器。独立服务保留 Chromium 沙箱，不挂宿主目录、Docker socket 或平台环境，限制 CPU、内存、进程与临时盘。独立看门狗负责崩溃后回收。
- **SSRF**：仅靠 URL 字符串过滤不足，需在代理层按解析后 IP 拒绝私网；DNS 重绑定按每次连接校验。
- **合规**：任意网站意味着内容与登录凭据进入容器临时 profile；默认不持久化，关闭即清理。
- **不选 iframe/改写**的根本原因不是实现成本，而是同源边界：工作台增强器与 token 下发都建立在“iframe 是自家页面”这一前提上，任意外站不能共享该前提。
- **设计模式**：单个会话状态机处理并发导航、断线与回收，一个适配器封装浏览器协议。仅在第二个出口实际落地后引入策略接口，暂不建设工厂、事件总线或通用代理框架。

## 评审补充 · 上线前必须证明的边界

### 端到端验证方法

1. 准备两个自有测试域名和独立客户端，客户端与服务器出口应可区分。A 返回禁止嵌入的页面，由页面向 B 发图片、fetch、WSS 并触发一次跨站跳转。用随机测试编号关联两端记录。客户端网络面板只能看到平台资源和画面通道，A/B 只见约定的服务器出口，不能收到平台 Cookie、Authorization 或内部头。同 NAT 时以两端网络记录佐证。只看首页 IP 无法验收。
2. 用隔离实验网络的模拟服务覆盖重定向、混合 A/AAAA、解析变化、子资源和长连接。以受限目标收到的连接数为零作为判据。禁止使用真实云元数据服务做探测。浏览器网络空间只能经策略出口访问外网，禁止直连、外部 DNS 和 UDP 旁路。策略服务故障时停止导航。公网可达的平台自身域名、地址和管理入口也要排除。
3. 用同一账户的两个登录会话和第二账户分别测试。复制会话标识、跨站发起握手、登出后复连均应失败。登出时检查已建立的长连接是否被关闭。插件重启后不得恢复旧画面或站点存储。若平台无法提供可信的登录会话绑定及失效信号，先限定离线原型。
4. 固定 1280×720、同一测试页和网络条件，记录硬件、RTT、浏览器版本、冷启动首帧、输入到画面变化的 p95、总 RSS、CPU 与每秒传输字节。分别测静止、连续滚动和断网重连，至少重复 30 次。2 Mbit/s 持续一小时约 0.9 GB，纯算例。用实测峰值和预留容量定并发，慢客户端限制发送队列，超限断开并回收，不能拖垮控制台。

### 可复核资料

- [MDN frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors) 说明目标站点对嵌入方的限制。
- [noVNC RFB API](https://novnc.com/noVNC/docs/API.html) 要求 WebSocket 提供标准 RFB 流。已有 WS 转发只能承载协议，仍需服务端画面源和协议适配。
- [Playwright Docker](https://playwright.dev/docs/docker) 说明测试镜像处理不可信网站的限制。仓库 `tests/smoke/package.json` 的测试依赖可用于验收，不能证明具备生产沙箱。
- [OWASP SSRF 防护指南](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html) 讨论目标不可预先枚举时的应用层与网络层约束。
