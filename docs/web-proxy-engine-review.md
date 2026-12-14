# Web Proxy 引擎审查：Ultraviolet / Scramjet / Rammerhead

> 状态：只读公开官方仓库资料，2026-12-14。未安装、未运行、未实测。无法确认处标“待核”。
> 关联：[proxy-browser-feasibility.md](proxy-browser-feasibility.md)、[proxy-browser-rewrite-diagnosis.md](proxy-browser-rewrite-diagnosis.md)。

## 1. 结论

**有条件支持服务器代访和本地渲染。** 若严格要求由服务器请求并改写网页，优先评估 Rammerhead。若更看重本地渲染与统一服务器出口，先验证 Scramjet v2.1.0。两者均无法仅凭文档承诺任意网站可用或所有请求均走服务器。

- **Ultraviolet** 已归档、官方声明由 Scramjet 取代，不适合新项目。
- **Scramjet** 是三者中最新的一代，仍是实验性项目；请求在**用户浏览器**内由 service worker 拦截，跨域流量经 Wisp 后端转发。它是“本地渲染 + 服务器中转字节”，不是服务器渲染。
- **Rammerhead** 在 Node 端使用 testcafe-hammerhead 代理并改写内容，客户端执行脚本。代理服务需承担站点会话和明文内容保护责任。

独立代理源是本项目的安全设计选择。路径前缀可以限制 Service Worker（SW）控制范围，却不能隔离同源存储和脚本权限。平台子路径只承载可信地址栏和控制界面。

## 2. 逐项审查

### 2.1 Ultraviolet

- 官方主仓通过 SW 拦截 HTTP 请求，源码使用 BareClient。仍需配套传输及服务端出口。
- 仓库已归档，“fully unsupported”“superseded by Scramjet”。
- 许可文件与包声明不一致，详见末尾证据表。
- 判定：仅作历史参考。

### 2.2 Scramjet

- 自述“experimental interception-based web proxy”，用 interception / rewriting / sandboxing 在浏览器内运行任意外站内容，绕过 CORS。
- 构建需要 Rust、wasm-bindgen、Binaryen、wasm-opt，说明核心改写器是 WASM；构建复杂度明显高于纯 JS。
- v2.1.0 开发服务提供 Wisp 中继。它承担连接转发，不能假定网关能从外层 WS 路径判断每个目标。
- 官方 demo 的 SW 用 shouldRoute 判断是否接管 fetch。实际嵌入环境的控制范围与存储分区待验证。
- v2.1.0 核心包声明 AGPL-3.0-only。
- 判定：可做技术验证，不建议作为生产依赖。

### 2.3 Rammerhead

- Node 服务端使用 testcafe-hammerhead，会话同步 Cookie 与 localStorage。
- [官方自述](https://github.com/binary-person/rammerhead)提到 Google 登录限制，不能据此推定其他网站均兼容。
- 源码可确认继承 Hammerhead Proxy 并提供会话管理。需验证会话文件权限、销毁时机与多用户隔离。包声明 MIT。
- 判定：三者中与“服务器代访”最接近，但会话与改写层的安全边界需单独审计。

## 3. 能力对比

| 维度 | Ultraviolet | Scramjet | Rammerhead |
| :--- | :--- | :--- | :--- |
| 代访位置 | 浏览器 SW + Bare/Wisp 后端 | 浏览器 SW + Wisp 后端 | Node 服务端改写 |
| 渲染位置 | 本地浏览器 | 本地浏览器 | 本地浏览器 |
| HTTPS 明文边界 | 取决于传输实现与 TLS 终点 | Wisp 中继不等同于解密，需确认 TLS 终点 | 参与改写的内容对服务端可见 |
| 管理台同源子路径 | 不建议 | 不建议 | 不建议 |
| 维护状态 | 归档 | v2 稳定版，v3 预发布 | 未归档，见末尾快照 |
| 许可 | 声明冲突 | AGPL-3.0-only | 包标 MIT |

## 4. 接入方式比较

1. **子路径挂载**。`/plugins/web-proxy/` 只加载可信控制台。沿用 DSH 的 web 入口，避免把目标地址交给 LWT_OPEN_WORKBENCH。SW 默认作用域受脚本目录限制，扩大控制范围也不能解决同源权限问题。
2. **独立站点**。可信控制台内嵌专用 HTTPS 代理站点。不同端口仍可能共享 Cookie，建议使用不同可注册域。需新增证书与路由，先验证跨站 iframe 的 SW 和存储能力。
3. **服务端改写（Rammerhead 形态）**：可在独立源后由 Node 完成，平台网关只做转发；但服务器需处理 SSRF、DNS 重绑定、重定向与子资源出口策略，风险不低于隔离浏览器。

## 5. 独立域隔离

- 必须与平台管理源不同 host（最好不同 registrable domain），避免 Cookie、localStorage、SW 越界。
- 代理源不得携带平台 Cookie。拟议流程为可信控制台向平台申请一次性短效票据，绑定登录会话、代理受众和有效期，通过限定来源与窗口的消息交付给可信引导页，禁止放入 URL。兑换后由服务端校验每次会话访问与 WS 握手，登出时撤销并断开存量连接。代理域不接收平台令牌。
- 代理域下发的 Cookie 不得设置到平台域；响应头需剥离 `Set-Cookie` 的宽 Domain。
- 目标策略在实际建连处执行，覆盖每条复用流、重定向、IPv4/IPv6、DNS 变化及子资源。仅开放核准的公网 Web 目标，排除平台自身、内网、回环、链路本地及元数据服务。无法限制通用中继用途时不得上线。限制每用户并发、带宽和空闲时长。
- service worker 是持久化状态：回退时仅停插件不够，需保留注销页或 kill-switch SW，否则用户浏览器会继续拦截该源请求。

## 6. 可测验收

- 两个自有测试域名，A 禁止嵌入、B 记录请求；确认 A/B 只见代理出口 IP，未见平台 Cookie/Authorization/内部头。
- 验证 SW 注册 scope、注销后行为、Worker、WebSocket、动态 import、跨站重定向、登录与验证码。
- 断网、代理后端宕机、会话过期时页面必须显式报错，不得静默直连。
- 跨源验证要求代理页面不能读取平台数据或完成未授权状态变更，代理 Cookie 不影响平台登录。记录同一测试页的首屏 p95、客户端长任务、服务端 CPU/RSS 和出口字节，与远端画面方案同条件比较。

## 7. 回退

- 先停发票据、拒绝新连接、撤销会话并断开存量连接。保留原 HTTPS 源提供清理响应，验证 SW 注销与缓存清理后再撤入口。离线客户端不能保证即时清理，不复用旧域承载可信内容。
- 停止中继与代理进程，清除服务端会话和临时数据，复查旧凭据无法重连。
- 平台侧保持默认关闭，回退不影响 `/app/`、`/api/`、`/plugins/dsh`、`/plugins/web-vscode`。

## 8. 待核清单

- 实际引入的精确包、传输库和依赖许可证，及其与部署方式的兼容性。
- Scramjet service worker 的 scope 与注册路径要求。
- Rammerhead 会话存储及外部代理选项能否受服务端统一约束。
- 三者对 WebSocket、Worker、跨站 Cookie 的实际支持矩阵，需实测。

## 上游证据与版本选择（2026-12-14）

| 候选 | 直接证据 | 对本项目的影响 |
| --- | --- | --- |
| Ultraviolet | [仓库声明](https://github.com/titaniumnetwork-dev/Ultraviolet)已停止支持，2026-11-21 归档。[uv.sw.js](https://github.com/titaniumnetwork-dev/Ultraviolet/blob/main/src/uv.sw.js) 初始化 BareClient。[LICENSE](https://github.com/titaniumnetwork-dev/Ultraviolet/blob/main/LICENSE) 为 AGPL v3，[package.json](https://github.com/titaniumnetwork-dev/Ultraviolet/blob/main/package.json) 却写 MIT。 | 可研究旧架构，不选作新产品依赖。不能按 MIT 元数据直接放行。 |
| Scramjet | [发布记录](https://github.com/MercuryWorkshop/scramjet/releases)列出稳定版 v2.1.0 与预发布 v3.0.0-alpha.1。[核心包](https://github.com/MercuryWorkshop/scramjet/blob/v2.1.0/packages/core/package.json)标注 AGPL-3.0-only 和实验性质。[示例 SW](https://github.com/MercuryWorkshop/scramjet/blob/v2.1.0/packages/demo/public/sw.js)选择性接管 fetch，[开发服务](https://github.com/MercuryWorkshop/scramjet/blob/v2.1.0/devserver.ts#L37-L47)将升级连接交给 Wisp，开发配置允许私网与回环。 | 试验固定 v2.1.0，记录包哈希和依赖清单。不得直接部署开发服务。上线前按实际分发和修改方式复核许可证及源码交付要求。 |
| Rammerhead | [主分支快照](https://github.com/binary-person/rammerhead/commit/9d1bafa000e1b31de24379a7620389a3ecbfe1d9)提交于 2026-10-27 UTC，查询时未归档。[包声明](https://github.com/binary-person/rammerhead/blob/9d1bafa000e1b31de24379a7620389a3ecbfe1d9/package.json)为 MIT。[代理类](https://github.com/binary-person/rammerhead/blob/9d1bafa000e1b31de24379a7620389a3ecbfe1d9/src/classes/RammerheadProxy.js)继承 Hammerhead Proxy，[路由](https://github.com/binary-person/rammerhead/blob/9d1bafa000e1b31de24379a7620389a3ecbfe1d9/src/server/setupRoutes.js)以 GET 创建和删除会话。[README](https://github.com/binary-person/rammerhead)说明 Cookie 和 localStorage 同步。 | 维护时效不能从一次提交推定。必须封闭原生会话管理入口，由认证服务代理状态变更，验证会话归属、缓存清除与存储销毁。 |

### 两个容易误判的验收条件

- **服务器代访**。Scramjet 的示例只接管匹配的请求。客户端能够渲染页面，不能证明所有流量都从服务器发出。在授权测试环境中让客户端只能访问平台与代理域，让服务器能访问两个测试站。比较正常网络与受限网络下的资源、动态导入、跳转、WS 和登录模拟结果，并记录客户端连接尝试与目标侧来源。关掉中继后新请求必须失败，不能退回直连。若要求对任意页面保证客户端零直连，仅靠 JS 改写不足以提供该保证。
- **源隔离**。[Service Worker 注册规则](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register)限定安全上下文、来源和控制范围。独立代理域只隔开管理台，多个目标共用代理源时仍依赖引擎模拟站点隔离。用两个目标写入同名 Cookie、IndexedDB 和 localStorage，再切换账户、退出并重开，交叉读取必须为零。清理时同时检查 SW、Cache Storage、服务端会话及旧连接。若跨站 iframe 无法注册或存储，仅独立窗口可用，应判定“工作台即浏览器”未通过。
