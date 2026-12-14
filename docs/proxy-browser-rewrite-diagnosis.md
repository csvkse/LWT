# 代理网页改写方案诊断（工作台与网关调用链）

> 状态：诊断稿 · 2026-12-14
> 基线 53a1ebc 加本地未提交变更。仅只读源码与公开资料，未部署、未实测。
> 关联：[proxy-browser-feasibility.md](proxy-browser-feasibility.md)、[web-proxy-engine-review.md](web-proxy-engine-review.md)。

## 1. 结论

**不推荐在管理平台同源路径下改写任意网页。** 目前工作台把 iframe 当作可信插件，直接加载外站有令牌误发风险，同源代理还会让外站脚本共享管理台的源。独立代理域加专用改写引擎可试验本地渲染。若要求不受信页面绝不在客户端执行，或必须保证客户端不直连，优先隔离远端浏览器。

## 2. 调用链核对

### 2.1 工作台

- 路由：`src/LinuxWebTool.WebHost/wwwroot/app/router/index.js:15`，`/workbench/:id` 全屏加载 `WorkbenchView.js`。
- 地址来源：`WorkbenchView.js:37-45`，优先插件独立网关，否则 `getWebviewUrl(plugin, auth.token)`；`overrideUrl` 可覆盖。
- iframe：`WorkbenchView.js:220`，`sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals allow-popups"`。含 `allow-same-origin`，同源时脚本可读写宿主存储。
- 任意 URL：`WorkbenchView.js:146-152` 只校验 `type` 与 `url`，不校验 `event.source`/`event.origin`。
- token：`WorkbenchView.js:126-144` 在 iframe load 后 `postMessage(..., '*')` 发送 `LWT_PLUGIN_ENV`，含 `auth.token`、端口、hostname。`PluginWebviewModal.js` 有同模式实现。
- 增强器：`workbenchEnhancer.js:216` 直接读 `iframe.contentDocument`；`:307` 起在 iframe 内执行自定义 JS。同源即等同工作台权限。

### 2.2 网关

- 入口：`PluginIngressMiddleware.cs:148-183`。仲裁后 `PluginGatewayRouteResolver.TryResolve`（`:153`），再走 `PluginEntryBootstrapper` 与 `PluginSubpathForwarder`（`:168-173`）。
- 挂载前缀：`PluginGatewayRouteResolver.cs:184-193`，standard 轨固定 `/plugins/{id}`，stealth 轨用声明全局路径。
- 改写能力：`PluginSubpathProxyTransformer.cs:138-165` 仅改写 `Set-Cookie` 的根 `Path` 与 `Location`；`PluginIngressModels.cs:146-152` 明确 `BodyRootRelative` 无效，声明“动态 import / Worker / WebSocket URL 无法安全正则重写”。
- 转发器：`PluginSubpathForwarder.cs:28-39`，`UseProxy=false`、禁重定向、不使用转发器 Cookie 容器（不代表过滤请求 Cookie）、关缓冲。
- 保留路由：`HostReservedRoutes.cs:10-23` 保护 `/api/`、`/app/`、`/assets/`、`/terminal` 等；`:61-62` 禁止插件声明全局根路径 `/`。

结论：网关是“子路径应用托管”设计，不是通用网页代理。它能服务平台自有 SPA，不能承担外站绝对 URL、Cookie Domain、Worker、WebSocket 的语义改写。

## 3. 动态网页代理的真实边界

1. **跨域嵌入**：目标站 `X-Frame-Options` / CSP `frame-ancestors` 可拒绝，客户端直嵌也无法满足“服务器代访”。
2. **service worker 不能跨源**：改写型引擎的 SW 只能控制自身 origin 及 scope。若挂在 `/plugins/x/`，它无法接管别站页面；若把外站内容投到平台源，则外站脚本进入平台同源。
3. **绝对路径与协议**：大量站点硬编码 `/api`、`wss://host`、`location.origin`、`new Worker('/x.js')`，仅改响应体文本既不完备也不安全。
4. **Cookie 与存储**：`Domain`、`HttpOnly`、`SameSite`、`Secure` 与外站 localStorage 无法在子路径下等价复现；登录、验证码兼容率需按站点验证。
5. **响应头**：CSP、COOP/COEP、CORP、SRI 会与新源冲突，且平台网关目前不改这些头。
6. **WebSocket**：网关升级连接、引擎转发目标 WSS、鉴权失效时关闭连接是三个独立验收点。
7. **消息下发**：移除 `allow-same-origin` 也不会阻止父窗口用通配 targetOrigin 向当前 iframe 发送令牌。

## 4. 风险与收益

**收益**：页面由客户端渲染，一般可省去服务端每会话浏览器进程与画面编码。文字选择、滚动和输入可在本地完成。相应代价是客户端脚本改写与执行负担，带宽优势取决于页面资源量和缓存命中率。

**风险**：
- 同源外站脚本可能读取可访问的存储并以用户身份调用管理 API。HttpOnly 只限制脚本读取 Cookie 值。
- 服务端代访需约束 DNS、最终连接地址、重定向、子资源、WS 和并发，防止访问内部服务及滥用出口。
- 代理如保存站点会话或记录完整 URL，需控制权限、保留期限与清理。
- 网站框架和浏览器策略变更可能引发兼容性回归，需维护测试样本。

**决策边界**：已知自有应用优先沿用平台网关。公开网页的本地交互可在独立域试验专用引擎。未实测前不对两条路线的总成本排序。

## 5. 建议

1. **先加固**（与可行性稿 §5.1 一致）：两处消息处理校验 `source`/`origin`/`pluginId`；token 改用明确 `targetOrigin` 且只发给插件自身控制台；工作台入口只接受平台拼装 URL 或插件声明的 `entry`。
2. **外站浏览**走隔离远端浏览器，宿主不收 HTML，只收帧与文本状态。
3. **跨源工作台**使用可信外壳嵌套独立代理域，不向代理域下发平台凭据或注入增强器。需 SW 的引擎依赖有效源，不可直接套用去掉 `allow-same-origin` 的沙箱配置。
4. 若坚持验证改写路线，先做离线原型，用两个自有域名证明 Cookie、Worker、WebSocket、重定向、登录五类场景，且不得接入生产会话。

## 6. 待核

- `PluginWebviewModal.js:197-201,227-238` 也处理覆盖地址并发送令牌。待验证两入口的加固能否兼容 VS Code 的动态端口。
- `subpath_proxy` 对 WebSocket Upgrade 的实际行为。
- 现有 iframe 增强器在跨源插件上的降级路径是否已被任何测试覆盖。
