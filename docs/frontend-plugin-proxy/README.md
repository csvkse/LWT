# 插件前端子路径转发

LinuxWebTool 可以在同一站点下将多个插件挂载到 `/plugins/<id>/`。当前建议是保留平台网关和各插件已验证的接入方式，先统一扫描与验收。遇到重复且行为一致的改写时，再提取小型共享函数。

- [Paseo 故障与修复记录](paseo-incident.md)
- [批量扫描与验收](verification.md)

## 浏览器地址与上游地址

```text
浏览器请求   /plugins/paseo/web/_expo/static/js/web/zh-CN-<hash>.js
平台网关     选择 Paseo，剥离 /plugins/paseo
插件桥接     剥离 /web
上游收到     /_expo/static/js/web/zh-CN-<hash>.js
```

网关靠插件前缀选路。浏览器直接请求主站的 `/_expo/…` 或 `/api/status` 时，仅凭路径无法确定它属于主站还是某个插件。浏览器侧若知道发起请求的 iframe，可以在请求发出前加上对应前缀。上游响应的 `Location: /login` 和 `Set-Cookie: Path=/` 也可能需要改写到插件路径。平台网关可复用 HTTP 转发、WebSocket 升级、SSE 和会话鉴权。 [子路径转发器](../../src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathProxyTransformer.cs)

## BASE_PATH 与配置来源

`BASE_PATH` 是应用在浏览器中的部署前缀，也常见于 `base`、`basePath`、`basename` 等设置。完整支持子路径需要资源、路由、API 和 WebSocket 使用兼容的前缀。网关可以剥离此前缀，上游仍用原有路径处理请求。上游生成的重定向、Cookie Path 和连接地址也要与公开入口一致。

排查时先找运行时配置文件或页面注入对象，再查构建变量和路由设置。构建变量可能已变成产物中的固定值，给容器新增环境变量不会更新这些产物。能重建时优先在构建源统一配置。只能使用预构建包时，可以针对已确认的位置改写，并在每次升级后验证命中情况。Paseo 的 Metro 资源表和守护进程连接地址是两个独立输入。

## 四个插件的接入方式

| 插件 | 浏览器入口 | 接入方式 |
| --- | --- | --- |
| Web VS Code | `/plugins/web-vscode/` | 平台剥离前缀，将 HTTP 和 WebSocket 送到 coderaft 的命名 Web 端口，保留浏览器 Host，使用平台会话。 |
| DSH | `/plugins/dsh/` | 平台转发至命名 Web 端口并保留 Host。DSH 通过 `--trusted-host` 接纳平台入口，通过 `/entry` 引导应用会话。Web App Manifest 走精确路由。 |
| CloudCLI | `/plugins/cloudcli/web/` | 当前上游生成 `/assets`、`/api`、`/ws`、`/shell` 等根路径。桥接层改写入口 HTML、注入浏览器脚本，并转发 HTTP 和 WebSocket。 |
| Paseo | `/plugins/paseo/web/` | 桥接层处理同源子路径和 Expo 路由、Metro 动态资源表，以及容器内 loopback 守护进程的 WebSocket 地址。 |

这些差异取决于仓库接入的上游产物。Web VS Code 和 DSH 可以交给平台网关直转。CloudCLI 和 Paseo 要在同一个入口采用直转，需要让浏览器发出带插件前缀的 URL，并让应用内部路由识别前缀。 [Web VS Code 清单](../../plugins/web-vscode/plugin.json) · [DSH 清单](../../plugins/dsh/plugin.json) · [DSH Host 配置](../../plugins/dsh/lib/service.js) · [CloudCLI 代理](../../plugins/cloudcli/lib/web-proxy.js) · [Paseo 代理](../../plugins/paseo/lib/web-proxy.js)

## 浏览器可以拦截的层

| 层 | 处理范围 |
| --- | --- |
| 入口 HTML 响应 | 浏览器解析之前改写 `src`、`href` 等地址，覆盖首屏脚本、样式和预加载。 |
| 页面脚本 | 在应用启动前包装 `fetch`、XHR、`WebSocket`。动态脚本元素可单独拦截；Paseo 改写 Metro 资源表，使动态加载一开始就获得正确 URL。 |
| Service Worker | 可以拦截已受控制页面的 HTTP 子资源，需要安全上下文并受首次激活时序约束。WebSocket 仍需单独处理。普通内网 IP 的 HTTP 入口无法按常规方式启用该能力。 |
| 应用路由 | 匹配前剥离挂载前缀，生成导航链接时加回。首次打开或刷新可能只在内存中匹配路由，网络拦截看不到该操作。包装 `history.pushState` 只能影响后续导航。 |

浏览器可依据发起页面或 iframe 归属网络请求。目标仍需按规则判定，例如只映射已配置的 loopback 守护进程端口，同时保留用户选择的外部 WebSocket。全站级根路径兜底会遇到多个插件共用 `/api` 或 `/ws` 的歧义。 [Service Worker 请求事件](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/fetch_event) · [WebSocket 构造函数](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/WebSocket)

## 方案取舍

1. **优先直转。** 上游具备完整前缀配置时，沿用现有平台网关。
2. **先共享验收。** CloudCLI 和 Paseo 保留当前桥接脚本。用同一套扫描覆盖四个插件，先建立可对照的行为基线。
3. **按实证提取共享函数。** 两个插件反复维护相同行为时，再考虑在 `plugins/_runtime/lib` 中提取路径匹配、幂等添加前缀和响应头改写等小函数。各插件保留自己的挂载前缀、允许改写的路径、上游端口和 Origin 规则。逐个插件迁移和验证。
4. **按需考虑独立入口。** 独立域名或受控的专用端口能让应用在自己的 `/` 下运行，避开多数子路径问题。独立域名需要域名、TLS 和插件会话设计。专用端口也能隔离 Origin，但 Cookie 不按端口隔离，仍需设计独立会话和凭据过滤。Paseo 的浏览器连接地址仍需校验。

现阶段已有插件回归和 `UI-03` 浏览器验收。通用扫描器和共享浏览器脚本属于后续方案。
