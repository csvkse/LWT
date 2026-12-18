# Phase 2 本地交互预览 PoC（单入口、零新增监听）

独立原型：在既有 LWT 页面路径下，用**一次性隔离浏览器上下文 + 仅针对精确插件页面 URL 的 Playwright 路由覆盖**，验证“不透明沙箱 iframe + 严格 CSP + 受控 broker + 帧绑定 MessageChannel”的本地交互预览可行性。**不修改应用、不部署、不安装插件、不开放新端口、不增加域名、不依赖 Service Worker/HTTPS/扩展/远端 Chromium。**

## 文件

- `preview.js`：可复用原型。导出 `FIXTURE`、`buildShellHtml()` 等；包含可信外壳（解析、严格结构/CSS 白名单、broker、诊断）与不可信子帧运行时（仅 `createElement`/`textContent` 渲染）。
- `verify.cjs`：真实浏览器验收（Playwright + 已安装 Chromium），任一声明失败退出非零。
- 报告与截图：`artifacts/live-acceptance/pb-interactive-preview/report.md`、`preview-before.png`、`preview-after.png`。

## 复现

前置：本机已安装 Node.js、Playwright 模块与 Chromium（当前证据见报告）；仓库根目录存在 `env/.envprodfordev`（凭据仅在运行时读取，不打印、不写入日志/截图）。

```powershell
# 在仓库根目录执行（PowerShell / Git Bash 均可）
node tools/proxy-browser-preview-poc/verify.cjs
```

可选环境变量（用于切换目标/路径，不传则使用默认值）：

```powershell
$env:LWT_TARGET_URL='http://10.126.1.70:5272'
$env:LWT_ENV_FILE='env/.envprodfordev'
$env:PLAYWRIGHT_MODULE='E:/Content/Caches/npm-cache/_npx/9833c18b2d85bc59/node_modules/playwright'
$env:CHROMIUM_EXECUTABLE='E:/Content/Caches/ms-playwright/chromium-1248/chrome-win64/chrome.exe'
node tools/proxy-browser-preview-poc/verify.cjs
```

脚本行为：

1. 以真实登录态访问 ProdForDev70（默认 `http://10.126.1.70:5272`），登录 `/app/#/login`（**不拦截/不模拟认证**）。
2. 携带真实会话，对既有插件页面路径 `/api/Plugins/proxy-browser/Assets/index.html` 做一次**未拦截**的真实读取并记录状态/大小（只读）。
3. 之后仅在一次性隔离上下文内，对该**精确 URL** 做浏览器内 Playwright 路由覆盖，返回本 PoC 的可信外壳页面；服务器零改动。
4. 驱动嵌套不透明沙箱 iframe 中的真实 UI：渲染、样式、经 broker 授权的合成图片、页面链接跳转/返回、真实输入与提交、未知动作/消息拒绝、拒绝后可信动作恢复、清理。
5. 输出结构化 JSON（仅路径/状态/计数/合成文案；不输出 Cookie、Token、密码或真实页面内容）。

## 信任边界

- **可信外壳（LWT 同源，宿主持有会话）**：持有可信代码与 broker；只接收子帧经 `MessagePort` 发来的有界动作/请求；从不向子帧传 URL、Token、Cookie 或父窗口引用。
- **不可信预览内容**：在 `sandbox="allow-scripts allow-forms"`（**无 `allow-same-origin`**）的嵌套 iframe 中，以 `srcdoc` 加载；携带 nonce CSP：`default-src 'none'; script-src 'nonce-…'; style-src 'nonce-…'; img-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`。
- **解析与模型**：用真实 `DOMParser` 解析夹具 HTML，按严格标签/属性白名单生成结构模型；用真实 `CSSStyleSheet` 解析 CSS，仅保留白名单声明；`<script>`、事件处理器、外部 URL、iframe、内联 style/URL、`@import`、`url()` 均被剥离并在解析报告计数。子帧只接收清洗后的模型。
- **能力通道**：子帧先仅向父窗口发送 `lwt-preview-ready`；父窗口校验 `event.source === iframe.contentWindow` 与 `event.origin === 'null'` 后创建 `MessageChannel`，将 `port2` 转移进子帧；之后只走端口并校验动作/参数/长度/字段/资源 ID。子帧无任意导航、无 fetch、无 URL 输入。

## 替换为现有 LWT 服务的接入点（PoC 未实施）

- 当前 `FIXTURE`、`parseFixturePage()`、`handleAction()`、`handlePortMessage()`、`loadResource()` 使用本地合成夹具。
- 接入真实 LWT 时：由可信外壳/插件服务端通过既有 ingress/auth 或专用 capability 通道获取上游内容，在服务端完成白名单/EgressGuard、大小/超时限制与解析清洗；向前端只下发结构模型；动作/表单/图片由服务端 capability broker 校验并返回结果；子帧协议无需改变，仅替换可信端的 fixture 来源。
- **平台依赖**：现有通用消息桥只接受同源 `event.origin`（拒绝 `"null"`），不能直接把 opaque iframe 塞入并在通用桥放行；需要平台提供受控沙箱预览入口/专用端口握手、强制安全头、剥离 LWT 凭据（`lwt_token` 当前 JS 可读）、以及服务端动作 broker 与资源上限。PoC 不弱化或改动现有平台安全设置。

## 已知范围与限制

- 仅在 Chromium 实测；PoC 为浏览器内原型，未接入真实网页抓取/改写引擎。
- 预览为结构/样式白名单兼容模式：复杂选择器、`@media`、外部字体/图片、模块脚本、SPA、Cookie/storage/Service Worker/弹窗/下载/WebSocket 均不支持。
- 表单仅支持夹具声明的合成字段（text/email/textarea），结果由本地 broker 合成，不写入服务器。
- 截图仅截取合成预览卡片区域（`#preview-card`），不含真实 LWT 页面、Cookie、Token 或私密内容。
