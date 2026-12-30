# pfd70「服务器探针中心 (`server-probe`)」前端 HTTP 404 Not Found 根因分析与架构治理方案

> **调研模式**：只读根因调研（未修改任何业务源码、配置、缓存或运行环境，全程脱敏）
> **目标环境**：`pfd70` (`http://192.0.2.70:5272`，容器内 WebHost 监听 `0.0.0.0:5270`，`server-probe` 监听 `127.0.0.1:18131`)
> **调研时间**：2026-12-30 08:27 CST
> **报告范围**：全链路定位（前端 → 宿主路由解析 → WebHost 反代/静态资产控制面 → Go 后端）+ 同类插件横向盘点 + 门禁失效元根因 + 标本兼治方案

---

## 1. 核心结论与置信依据

### 1.1 一句话结论
本次 `pfd70` 访问「服务器探针中心」报错「节点数据拉取失败（HTTP 404 Not Found），请检查服务状态后重试。」，**并非 `server-probe` 后端故障，也非 `PluginIngressMiddleware` 子路径反代失效**；其**直接根因**是 `plugins/server-probe/plugin.json` 将 `ui.entry` 声明为静态文件路径 `"ui/index.html"`（而非 `"web"`），导致宿主 `PluginUrlResolver.getWebviewUrl()` 将嵌入式 iframe 指向静态资产端点 `/api/Plugins/server-probe/Assets/index.html`，而新版 `plugins/server-probe/ui/app.js` 发起的裸相对请求（`fetch('api/nodes')`、`new EventSource('api/events/sse')` 等）被浏览器解析为 `/api/Plugins/server-probe/Assets/api/nodes`，命中 `PluginsController.GetAsset` 的磁盘静态文件查找并返回 **HTTP 404 Not Found**（`{"message":"未找到请求的静态插件资产文件"}`）。

同时，调研额外暴露出**两项系统级深层隐患**：
1. **同类缺陷横向波及 5 个插件**：全仓扫描与实机探测证实，除 `server-probe` 外，**`service-manager`、`k8s-manager`、`acp-http`、`container-ssh`** 均存在完全相同的 `ui.entry="ui/index.html"` + 裸相对 `api/...` 404 故障。
2. **既有防回归门禁静默失效（元根因）**：`src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs:1586` 与 `:1657` 存在路径层级多跳一层（`../../../../plugins` 指向仓库父目录外不存在的路径），导致 `PLUGIN-WEBVIEW-RELATIVE-API-GATE`、`PLUGIN-INGRESS-PURPOSE-GATE`、`PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE` 三道门禁在 `fs.existsSync(pluginsRoot) === false` 时**全部静默跳过（No-Op）**，未能拦截上述 5 个插件合入。
3. **子路径反代无尾斜杠潜在陷阱（次生隐患）**：当用户直接访问 `/plugins/server-probe`（无尾斜杠 `/`）时，`PluginSubpathProxyTransformer.StripPrefix` 直接剥离为 `/` 并转发上游返回 `200 OK` 而未做 `308` 规范化重定向，会导致相对静态资源与 API 解析到 `/plugins/...` 报 404。

### 1.2 置信度与证据分级
- **主根因置信度**：**极高（100% 实证闭环）** — 源码调用链（Observed）与 `127.0.0.1:5270` / `127.0.0.1:18131` 实机 HTTP 探测（Probed）完全吻合。
- **元根因置信度**：**极高（100% 实证）** — 实机运行 `node` 验证 `path.resolve(__dirname, '../../../../plugins')` 返回 `exists: false` 且 `frontend-gate.cjs` 退出码 `0`。
- **次生隐患置信度**：**高（源码实证 + 协议推演）** — 已在 `PluginSubpathProxyTransformer.cs:163-182` 与 `PluginIngressMiddleware.cs` 确认无尾斜杠重定向逻辑；未携带凭据实测带会话访问 `/plugins/server-probe`（受脱敏/只读约束，不读取凭据）。

---

## 2. 基线与版本一致性核对

| 核对维度 | 观测值（Observed / Probed） | 一致性判定 |
| :--- | :--- | :--- |
| **工作区 Git Commit** | `c777e0c9` (`fix(remote-build,frontend-gate,verify): switch remote-build UI entry to web and add plugin routing/dep gates`) | 已核实（存在未提交的 `server-probe` 新版 UI 改动：`M plugins/server-probe/ui/index.html`、`?? plugins/server-probe/ui/app.js`、`?? plugins/server-probe/ui/styles.css`、`?? tests/frontend/server-probe-ui-gate.test.mjs`） |
| **部署 UI 与工作区对比** | `index.html` SHA-256 均为 `0657ff18b4ef15a0309743f7edb7b1f77b82144a3051989a6991bd9846ebe801` (12,725 B)；`app.js` SHA-256 均为 `beda10bdedd15497fffb57a04fcc3dcf46cd8bc17e3109a17e7617fc45d7a5ae` (37,980 B) | **完全一致**（已热更到位，排除「前端产物未同步」） |
| **部署 `plugin.json` 对比** | `diff -u plugins/server-probe/plugin.json /app/data/plugins/server-probe/plugin.json` 无输出 | **完全一致**（`ui.entry` 均为 `"ui/index.html"`） |
| **运行中 `server-probe` 进程** | `pid=2646493`，启动命令 `/app/data/plugins/server-probe/server-probe serve --listen 127.0.0.1:18131 --state-dir /app/data/plugins_data/volumes/server-probe/state`；监听 `127.0.0.1:18131` | **健康运行**（后端二进制时间 `2026-12-29 19:55`） |
| **运行中 WebHost 进程** | `pid=2138548` (`/usr/share/dotnet/dotnet LinuxWebTool.WebHost.dll`，构建时间 `2026-12-22 03:51`)，监听 `0.0.0.0:5270`（宿主机映射 `192.0.2.70:5272`） | **运行中**（已核实 `/api/Plugins/*/Assets/*` 与 `/plugins/server-probe/*` 路由均生效） |
| **宿主机浏览器登录态实测** | 未读取/使用管理员凭据（遵守脱敏与零凭据约束） | **未核实**（仅做无凭据探测；通过 `401` 与 `AllowAnonymous` 端点已完成完整链路闭环） |

---

## 3. 全链路调用追踪与实机取证

### 3.1 完整请求链路时序图（实际故障路径 vs 预期健康路径）

```mermaid
sequenceDiagram
    autonumber
    participant Browser as 浏览器 (LWT 控制台 / WorkbenchView)
    participant Resolver as 宿主前端 PluginUrlResolver.js
    participant Assets as WebHost PluginsController.GetAsset<br/>(/api/Plugins/{id}/Assets/*)
    participant Ingress as WebHost PluginIngressMiddleware<br/>(/plugins/{id}/*)
    participant GoSrv as server-probe Go 进程<br/>(127.0.0.1:18131)

    Note over Browser,Resolver: 【当前故障链路】ui.entry = "ui/index.html"
    Browser->>Resolver: getWebviewUrl(plugin)
    Resolver-->>Browser: /api/Plugins/server-probe/Assets/index.html
    Browser->>Assets: GET /api/Plugins/server-probe/Assets/index.html
    Assets-->>Browser: 200 OK (12,725 B, 新版 HTML)
    Browser->>Assets: GET /api/Plugins/server-probe/Assets/styles.css & app.js
    Assets-->>Browser: 200 OK (20,883 B / 37,980 B)
    Note over Browser: document.baseURI = .../api/Plugins/server-probe/Assets/index.html<br/>app.js 执行 fetch('api/nodes') 与 EventSource('api/events/sse')
    Browser->>Assets: GET /api/Plugins/server-probe/Assets/api/nodes
    Assets-->>Browser: 404 Not Found {"message":"未找到请求的静态插件资产文件"}
    Browser->>Assets: GET /api/Plugins/server-probe/Assets/api/events/sse
    Assets-->>Browser: 404 Not Found (重试 3 次后降级 15s 轮询继续 404)

    Note over Browser,GoSrv: 【预期健康链路】ui.entry = "web" 或前端 API_BASE 归一化到 /plugins/server-probe/
    Browser->>Ingress: GET /plugins/server-probe/api/nodes (携带同源 HttpOnly Cookie)
    Ingress->>Ingress: 匹配 standard 轨 /plugins/server-probe + platform_session 鉴权 + StripPrefix
    Ingress->>GoSrv: GET http://127.0.0.1:18131/api/nodes
    GoSrv-->>Ingress: 200 OK (3 节点 JSON 数组)
    Ingress-->>Browser: 200 OK (正常渲染节点卡片)
```

### 3.2 逐层源码事实（Observed）

1. **插件清单层 — [`plugins/server-probe/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/server-probe/plugin.json#L31-L82)**：
   - 第 31–62 行声明了 `ingress.enabled: true`、`scope: "standard"`、根路径 `match.path: "/"`、`purpose: "web"`、`transport.mode: "subpath_proxy"`、`target.stripPrefix: true`。
   - 第 78–82 行同时声明 `"ui": { "entry": "ui/index.html", ... }`，而非 `"entry": "web"`。
2. **宿主前端入口决策层 — [`src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginUrlResolver.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginUrlResolver.js#L74-L86)**：
   - `WorkbenchView.js:51-52` 与 `PluginWebviewModal.js:44` 在打开插件控制台 iframe 时，只要 `hasWebview(plugin)` 为真，优先调用 `PluginUrlResolver.getWebviewUrl(plugin)`。
   - `getWebviewUrl()` 第 78–81 行：当 `rawEntry && rawEntry !== 'web'` 时，剥离 `ui/` 前缀后直接返回 `API.plugins.asset(plugin.id, cleanEntry)`（[`config.js:365`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/config.js#L365)），即 **`/api/Plugins/server-probe/Assets/index.html`**。
   - 仅当 `rawEntry === 'web'` 时（第 82–83 行），才会走 `this.getGatewayUrl(plugin)` 返回 **`/plugins/server-probe/`**（[`config.js:378`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/config.js#L378)）。
3. **插件前端请求构造层 — [`plugins/server-probe/ui/app.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/server-probe/ui/app.js)**：
   全文件共 **6 处** 依赖当前文档路径的相对/拼接 URL，在 `/api/Plugins/server-probe/Assets/index.html` 下全部偏移：
   - `app.js:912`：`fetch('api/nodes', ...)` → 解析为 `/api/Plugins/server-probe/Assets/api/nodes`（触发本次 404 错误横幅，第 926 行输出「节点数据拉取失败（HTTP 404 Not Found），请检查服务状态后重试。」）。
   - `app.js:1014`：`new EventSource('api/events/sse')` → 解析为 `/api/Plugins/server-probe/Assets/api/events/sse`（404，连续 3 次失败后降级每 15s 轮询 `api/nodes` 继续 404）。
   - `app.js:878`：`fetch('api/nodes/${encodeURIComponent(hostId)}/history')` → 404。
   - `app.js:949`：`fetch('api/nodes/${encodeURIComponent(hostId)}/install-agent', { method: 'POST' })` → 404。
   - `app.js:227-233`：`buildIngestUrl()` 基于 `window.location.pathname` 仅替换 `/index.html` 为 `/`，会拼出错误的 `http://<host>/api/Plugins/server-probe/Assets/api/agent/ingest`。
   - `app.js:292,541,543,738,749`：跨插件回退链接 `../service-manager/?hostId=...` 与 `../k8s-manager/?hostId=...` 在静态资产路径下会解析为 `/api/Plugins/server-probe/service-manager/`（404；仅在 `isEmbedded` 点击时由 `LWT_NAVIGATE` `postMessage` 拦截掩盖，右键新标签打开即失效）。
   - *注*：旧版 `index.html` 原本也是 `fetch('api/nodes')`，只是旧版用了静默 `.catch(() => {})` 吞掉了 404 错误，页面表现为“一直加载中/空白”；新版重构引入显式 `errorBanner` 后将该长期潜伏的 404 直观暴露。
4. **WebHost 静态资产端点层 — [`src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs#L258-L271)**：
   - `[HttpGet("{id}/Assets/{**filePath}")]`（`AllowAnonymous`）仅做磁盘静态文件映射（`ResolvePluginAssetPath` → `File.Exists`），不具备反向代理转发能力；任何不存在的相对路径（如 `api/nodes`）固定返回 `HTTP 404 Not Found` + `{"message":"未找到请求的静态插件资产文件"}`。
5. **WebHost 子路径反代层 — [`PluginIngressMiddleware.cs`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs#L159-L195) / [`PluginGatewayRouteResolver.cs`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginGatewayRouteResolver.cs#L181-L191) / [`PluginSubpathProxyTransformer.cs`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathProxyTransformer.cs#L163-L182)**：
   - 标准轨 `MountPrefix` 固定为 `/plugins/server-probe`，`StripPrefix("/plugins/server-probe/api/nodes", "/plugins/server-probe")` 正确剥离为 `/api/nodes` 并转发至 `http://127.0.0.1:18131/api/nodes`。
   - **次生缺陷**：`StripPrefix("/plugins/server-probe", "/plugins/server-probe")` 直接返回 `"/"` 转发上游，中间件全链路**未对无尾斜杠的 `/plugins/{id}` 做 `308` 重定向至 `/plugins/{id}/`**。若用户手工输入无尾斜杠 URL，Go `http.FileServer` 直接返回 `200 OK` + `index.html`，导致浏览器以 `/plugins/` 为基址请求 `/plugins/styles.css`、`/plugins/app.js`、`/plugins/api/nodes` 全部 404。
6. **插件 Go 后端层 — [`plugins/server-probe/cmd/server-probe/main.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/server-probe/cmd/server-probe/main.go#L379-L428)**：
   - 完整注册了 `/health`、`/api/nodes`、`/api/nodes/`（`history` 与 `install-agent`）、`/api/remote-hosts`、`/api/agent/ingest`、`/api/events/sse` 以及根路径 `/` 静态文件服务（`http.FileServer(http.Dir(uiDir))`），路由完全正确。

### 3.3 实机 HTTP 探测证据（Probed）

以下命令均在 `pfd70` 容器内只读执行（无凭据、零副作用）：

| 探测目标（URL） | 实测状态码 | 响应摘要 / 实测结论 |
| :--- | :---: | :--- |
| `GET http://127.0.0.1:18131/health` | **200 OK** | `{"plugin":"server-probe","status":"ok"}` — Go 后端存活正常 |
| `GET http://127.0.0.1:18131/api/nodes` | **200 OK** | 返回 845 B JSON 数组（含 `local`、`R7FN`、`S8` 3 个节点）— 业务接口完全正常 |
| `GET http://127.0.0.1:18131/` | **200 OK** | 12,725 B，与工作区新版 `index.html` 一致 |
| `GET http://127.0.0.1:5270/api/Plugins/server-probe/Assets/index.html` | **200 OK** | 12,725 B，`Cache-Control: no-store` — 控制台 iframe 实际加载的入口 |
| `GET http://127.0.0.1:5270/api/Plugins/server-probe/Assets/styles.css` | **200 OK** | 20,883 B — 新版样式加载成功 |
| `GET http://127.0.0.1:5270/api/Plugins/server-probe/Assets/app.js` | **200 OK** | 37,980 B — 新版脚本加载成功并执行 `loadNodes()` |
| `GET http://127.0.0.1:5270/api/Plugins/server-probe/Assets/api/nodes` | **404 Not Found** | `{"message":"未找到请求的静态插件资产文件"}` — **直接复现用户报错** |
| `GET http://127.0.0.1:5270/api/Plugins/server-probe/Assets/api/events/sse` | **404 Not Found** | `{"message":"未找到请求的静态插件资产文件"}` — **直接复现 SSE 失败降级** |
| `GET http://127.0.0.1:5270/plugins/server-probe/api/nodes` (无 Cookie) | **401 Unauthorized** | `{"message":"微服务 Ingress 访问拒绝: 需要平台管理员登录会话"}` — 证明 `PluginIngressMiddleware` 正常接管该路径并执行鉴权 |

---

## 4. 候选原因判定表

| 候选原因 | 预测表现 | 验证方法 | 实际证据 | 结论 |
| :--- | :--- | :--- | :--- | :---: |
| **H1：静态资产入口 (`/api/Plugins/{id}/Assets/index.html`) 与前端裸相对 API (`api/nodes`) 错配** | `index.html`/`styles.css`/`app.js` 均 200，新版 UI 完整渲染，但 `api/nodes` 与 `api/events/sse` 在 `Assets` 端点返回 404 | 查 `plugin.json` + `PluginUrlResolver.js` + 实测 `127.0.0.1:5270/api/Plugins/server-probe/Assets/*` | `index.html`/`app.js`/`styles.css` 均 200；`Assets/api/nodes` 返回 404 `未找到请求的静态插件资产文件` | **支持（主根因）** |
| **H2：直接访问 `/plugins/server-probe` 缺少尾斜杠 `/` 导致相对路径错位** | 浏览器以 `/plugins/` 为基址，导致 `/plugins/app.js` 与 `/plugins/api/nodes` 同时 404，**新版 JS 无法加载，不会渲染错误横幅** | 查 `PluginSubpathProxyTransformer.StripPrefix` 与 `PluginIngressMiddleware` 是否有 308 重定向 | 源码证实无 308 重定向；但与用户“看到新版 UI 错误横幅”症状不符 | **排除为本次主因；确认为潜在次生缺陷** |
| **H3：`PluginIngressMiddleware` / `PluginGatewayRouteResolver` 路由未生效或前缀剥离错误** | 访问 `/plugins/server-probe/api/nodes` 返回 404 或 502 | 查 `PluginGatewayRouteResolver.cs` + 实测 `127.0.0.1:5270/plugins/server-probe/api/nodes` | 无 Cookie 返回 401（已命中 Ingress 路由与 `platform_session` 鉴权）；`StripPrefix` 逻辑正确 | **排除** |
| **H4：`server-probe` Go 后端未注册 `/api/nodes` 或旧二进制未更新** | 直连 `127.0.0.1:18131/api/nodes` 返回 404 | 查 `main.go:383` + 实测 `127.0.0.1:18131/api/nodes` | 实测 `200 OK` 返回 3 个节点 JSON | **排除** |
| **H5：容器内 UI 文件未热更或缓存污染** | 容器内 `/app/data/plugins/server-probe/ui/` 与工作区 SHA-256 不一致 | `sha256sum` 比对 | `index.html` 与 `app.js` 哈希完全一致，且 `Assets` 响应带 `Cache-Control: no-store` | **排除** |

---

## 5. 横向风险盘点与元根因剖析

### 5.1 全仓同类插件横向盘点（Observed + Probed）

对 `plugins/*/plugin.json` 与 `plugins/*/ui/` 进行全量交叉扫描，结果分为三类：

| 风险级别 | 插件 ID | `ui.entry` | 路由模式 | UI 相对路径写法 | 实机探测 / 状态 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **已确认故障 (P0)** | `server-probe` | `ui/index.html` | `subpath_proxy` (`web`) | `fetch('api/nodes')`, `EventSource('api/events/sse')` 等 6 处 | **Probed 404** (`Assets/api/nodes`) |
| **已确认故障 (P1)** | `service-manager` | `ui/index.html` | `subpath_proxy` (`web`) | `fetch('api/services')`, `fetch('api/services/probe-now')`, `EventSource('api/events/sse')` | **Probed 404** (`Assets/api/services`) |
| **已确认故障 (P1)** | `k8s-manager` | `ui/index.html` | `subpath_proxy` (`web`) | `fetch('api/clusters')`, `fetch('api/remote-hosts')`, `fetch('api/discover')`, `EventSource('api/events/sse')` | **Probed 404** (`Assets/api/clusters`) |
| **已确认故障 (P1)** | `acp-http` | `ui/index.html` | `subpath_proxy` (`web`) | `api('api/v1/status')`, `api('api/v1/config')`, `api('api/v1/audit')` 等 | **Probed 404** (`Assets/api/v1/status`) |
| **已确认故障 (P1)** | `container-ssh` | `ui/index.html` | `subpath_proxy` (`web`) | `api('api/v1/status')`, `api('api/v1/keys')`, `api('api/v1/config')` 等 | **Probed 404** (`Assets/api/v1/status`) |
| **健康范例 A** | `system-cleaner`, `remote-build` | `"web"` | `subpath_proxy` (`web`) | 由网关 `/plugins/{id}/` 统一托管 UI 与 API | 安全（`getWebviewUrl` 走网关） |
| **健康范例 B** | `obsidian-vault`, `net-doctor`, `notify-center`, `ai-gateway`, `ui-assistant`, `dsh`, `paseo`, `cloudcli`, `tool-manager` | `ui/index.html` | `subpath_proxy` (`web`) | 显式实现 `resolvePluginBase()` / `API_BASE`，识别 `/api/Plugins/<id>/Assets` 并归一化到 `/plugins/<id>/` | 安全（双入口均可用） |

### 5.2 元根因：为什么已有门禁 `PLUGIN-WEBVIEW-RELATIVE-API-GATE` 没拦住？

在 `c777e0c9` 中，团队已参考 [`docs/plugin-development-guide/20-plugin-webview-routing-and-container-dep-drift-experience-and-gates.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/plugin-development-guide/20-plugin-webview-routing-and-container-dep-drift-experience-and-gates.md) 在 [`src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs#L1586-L1658) 落地了 `PLUGIN-WEBVIEW-RELATIVE-API-GATE`，但存在 **3 处缺陷** 导致其完全失守：

1. **路径层级多跳一层导致门禁 100% 静默跳过（致命）**：
   - `frontend-gate.cjs` 位于 `src/LinuxWebTool.WebHost/wwwroot/`（距仓库根仅 **3 层**）。
   - 第 1586 行 `path.resolve(__dirname, '../../../../plugins')` 与第 1657 行 `path.resolve(__dirname, '../../../../Dockerfile.prodfordev')` 均多写了一个 `../`，实测解析到 `/data/lwt/works/csharp/web/plugins`（**`exists: false`**），`if (fs.existsSync(pluginsRoot))` 静默跳过，导致 `PLUGIN-INGRESS-PURPOSE-GATE`、`PLUGIN-WEBVIEW-RELATIVE-API-GATE`、`PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE` 全部形同虚设。
2. **检测正则漏检与误报并存**：
   - 第 1639 行仅浅层扫描 `fs.readdirSync(uiDir)`，未递归子目录（如 `ui/js/`、`ui/src/`）；第 1643 行仅匹配 `fetch`/`api`，未匹配独立 `new EventSource('api/...')`。
   - 第 1642 行 `hasAssetsFallback = /\/api\/Plugins\/[^/]+\/assets\//i.test(txt)` 要求 `assets` 后紧跟字面量 `/`，无法识别 `obsidian-vault/ui/runtime.js:8` 与 `net-doctor/ui/app.js:10` 中更严谨的正则写法 `/^\/api\/Plugins\/[^/]+\/Assets(?:\/|$)/i`（修好路径后会对其产生误报）。
3. **专项门禁缺位**：
   - 新增的 [`tests/frontend/server-probe-ui-gate.test.mjs`](file:///data/lwt/works/csharp/web/WebToolForLinux/tests/frontend/server-probe-ui-gate.test.mjs) 聚焦于 CSS Token、a11y、DOM 安全与主题同步，未校验 `app.js` 的 API 基址解析契约与 `plugin.json` 的 `ui.entry` 一致性。

---

## 6. 业界方案对比与 LWT 架构选型

| 治理方案 | 业界代表实践 | 适用条件 | 成本与风险 | LWT 适配结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 1：反代层 HTML `<base href>` 注入** | Nginx `sub_filter` / Traefik response rewrite | 无法修改上游前端源码的第三方闭源 Web 应用 | 高：需缓冲改写 HTML 响应体，破坏零拷贝/流式特性，且无法解决 `/api/Plugins/{id}/Assets/` 静态端点加载场景 | **不推荐** |
| **方案 2：强制网关入口统一（`ui.entry: "web"`）** | Backstage / Grafana 插件由网关前缀统一托管 UI 与 API | 自研/托管 HTTP 插件（进程已自带 `/` 静态 UI 服务） | 低：仅改清单 1 行，零性能损耗；但要求插件启动后才能打开 UI，且需配合无尾斜杠 `308` 规范化 | **推荐作为主架构标准**（与分册 20 保持一致） |
| **方案 3：前端 `resolvePluginBase()` 统一基址解析** | 同源微前端 / 零构建 ESM 控制台（已有 `obsidian-vault/ui/runtime.js`、`net-doctor/ui/app.js`） | 需同时兼容静态资产预览、`/plugins/{id}`（含无尾斜杠）与直连 `127.0.0.1:<port>` 的插件 | 极低：纯前端 15 行无依赖函数，不依赖构建工具，双入口免疫 404 | **推荐与方案 2 叠加形成纵深防御** |
| **方案 4：网关层 `purpose: "web"` 根路径无尾斜杠 `308` 重定向** | Caddy `redir` / Envoy / Nginx 自动补尾斜杠 | 浏览器直接访问 `/plugins/{id}`（无 `/`） | 低：仅对 `GET/HEAD` + `purpose="web"` + 精确等于 `MountPrefix` 生效，不影响 API POST/Webhook | **推荐作为平台底座兜底（P2）** |

**推荐总体策略**：复用 LWT 现有基础设施（`PluginUrlResolver` + `obsidian-vault/ui/runtime.js` 范式 + `frontend-gate.cjs`），采用 **「清单统一入口 (`ui.entry: "web"`) + 前端 `resolvePluginBase()` 纵深兜底 + 网关无尾斜杠 `308` 规范化 + 修复并加固全仓静态门禁」** 四层标本兼治方案。

---

## 7. 标本兼治根治方案（分期实施）

> 声明：本节仅提供可执行的设计与验收规范，本次只读调研不执行任何源码修改、热更或回滚操作。

### 7.1 立即止损与最小必要修复（P0：恢复 `server-probe`）

1. **清单入口统一（治本）**：
   - 将 [`plugins/server-probe/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/server-probe/plugin.json#L79) 的 `"ui.entry"` 从 `"ui/index.html"` 改为 `"web"`。
   - 效果：`PluginUrlResolver.getWebviewUrl(plugin)` 自动返回 `/plugins/server-probe/`，iframe 内 UI、静态资源与 API 全部同源走 `PluginIngressMiddleware` 子路径反代。
2. **前端基址归一化（纵深防御）**：
   - 在 [`plugins/server-probe/ui/app.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/server-probe/ui/app.js) 顶部新增 `resolvePluginBase()`（与 [`plugins/obsidian-vault/ui/runtime.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/obsidian-vault/ui/runtime.js#L7-L19) 口径一致）：
     ```js
     function resolvePluginBase(pathname = window.location.pathname) {
       const assetsMatch = String(pathname || '').match(/^\/api\/Plugins\/([^/]+)\/Assets(?:\/|$)/i);
       if (assetsMatch) return `/plugins/${encodeURIComponent(decodeURIComponent(assetsMatch[1]))}/`;
       const gwMatch = String(pathname || '').match(/^\/plugins\/([^/]+)(?:\/|$)/i);
       if (gwMatch) return `/plugins/${encodeURIComponent(decodeURIComponent(gwMatch[1]))}/`;
       let base = String(pathname || '/');
       if (/\/index\.html$/i.test(base)) base = base.replace(/\/index\.html$/i, '/');
       if (!base.endsWith('/')) base = base.slice(0, base.lastIndexOf('/') + 1) || '/';
       return base;
     }
     const PLUGIN_BASE = resolvePluginBase();
     const apiUrl = (rel) => `${PLUGIN_BASE}${String(rel || '').replace(/^\/+/, '')}`;
     ```
   - 统一替换 `app.js` 全部 6 处路径构造：
     - `fetch(apiUrl('api/nodes'), ...)` (`app.js:912`)
     - `new EventSource(apiUrl('api/events/sse'))` (`app.js:1014`)
     - `fetch(apiUrl(\`api/nodes/${encodeURIComponent(hostId)}/history\`), ...)` (`app.js:878`)
     - `fetch(apiUrl(\`api/nodes/${encodeURIComponent(hostId)}/install-agent\`), ...)` (`app.js:949`)
     - `buildIngestUrl()` (`app.js:227-233`)：`return new URL(apiUrl('api/agent/ingest'), window.location.origin).href;`
     - 跨插件回退链接 (`app.js:292,541,543,738,749`)：由 `../${pluginId}/?...` 改为 `/plugins/${encodeURIComponent(pluginId)}/?hostId=${encodeURIComponent(remoteId)}`（保留嵌入态 `postMessage LWT_NAVIGATE`）。
3. **部署方式（遵循 AGENTS.md 插件更新铁律）**：
   - 仅执行插件在线热更新（0 容器停机，~5–8 秒），严禁重建容器；因涉及 `plugin.json` 元数据变更，热更后同步确认 `/api/Plugins/server-probe` 返回的 `manifest.ui.entry === "web"`。

### 7.2 横向根治与门禁修复（P1：消除全仓同类 404 与门禁失守）

1. **修复其余 4 个已确认故障插件**：
   - `plugins/service-manager/plugin.json` + `ui/index.html`：`ui.entry` 改为 `"web"` + 引入 `resolvePluginBase()` 包装 `api/services*` 与 `api/events/sse`。
   - `plugins/k8s-manager/plugin.json` + `ui/index.html`：`ui.entry` 改为 `"web"` + 引入 `resolvePluginBase()` 包装 `api/clusters*`、`api/remote-hosts`、`api/discover`、`api/events/sse`。
   - `plugins/acp-http/plugin.json` + `ui/index.html`：`ui.entry` 改为 `"web"` + 在 `api()` 辅助函数中拼接 `resolvePluginBase()`。
   - `plugins/container-ssh/plugin.json` + `ui/index.html`：`ui.entry` 改为 `"web"` + 在 `api()` 辅助函数中拼接 `resolvePluginBase()`。
2. **修复 `frontend-gate.cjs` 静默跳过缺陷（元根因根治）**：
   - [`src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs:1586`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs#L1586) 与 `:1657`：将 `../../../../plugins` 与 `../../../../Dockerfile.prodfordev` 修正为 `../../../plugins` 与 `../../../Dockerfile.prodfordev`。
   - **Fail-Closed 断言**：去掉 `if (fs.existsSync(pluginsRoot))` 的静默吞错；当 `pluginsRoot` 不存在或扫描插件数为 0 时，直接向门禁报告错误并退出非零，杜绝门禁再次静默空转。
   - **增强 `PLUGIN-WEBVIEW-RELATIVE-API-GATE` 覆盖面**：
     - 递归扫描 `ui/` 下所有 `.js/.mjs/.html`；
     - 补充检测 `new EventSource('api/...')` / `new EventSource('./api/...')`；
     - 修正 `hasAssetsFallback` 正则，兼容 `/\/api\/Plugins\/[^/]+\/assets(?:\/|\(\?:\/|$)/i` 或显式 `/plugins/<id>/` 归一化判断，避免误报 `net-doctor` / `obsidian-vault`。

### 7.3 平台底座加固与前后端契约固化（P2）

1. **子路径反代无尾斜杠规范化**：
   - 在 `PluginIngressMiddleware.cs` 的 `subpath_proxy` 分支转发前，若满足以下**全部条件**：
     - `HttpMethods.IsGet(method) || HttpMethods.IsHead(method)`
     - `string.Equals(winningRoute.Purpose, "web", StringComparison.OrdinalIgnoreCase)`
     - `string.Equals(requestPath, subpathPolicy.MountPrefix, StringComparison.OrdinalIgnoreCase)`（即精确无尾斜杠，如 `/plugins/server-probe`）
     - 非 WebSocket 升级请求
   - 则直接返回 **`308 Permanent Redirect`**（或 `301`），`Location: {MountPrefix}/{QueryString}`。既保护浏览器直接输入无尾斜杠 URL 时的相对资源解析，又不破坏任何 API `POST`/Webhook/长连接客户端。
2. **前后端统一契约约定（写入插件开发规范）**：
   - **规则 C1（单入口优先）**：凡声明 `ingress` 根路径 `/` + `purpose: "web"` + `subpath_proxy` 且由插件进程托管 `ui/` 的插件，`plugin.json` 中 `ui.entry` **必须**为 `"web"`。
   - **规则 C2（前端路径无关性）**：插件前端禁止裸写未归一化的 `fetch('api/...')` / `EventSource('api/...')` / `../other-plugin/`；必须经由统一 `resolvePluginBase()` 解析，确保在 `/plugins/<id>/`、`/plugins/<id>`、`/api/Plugins/<id>/Assets/index.html` 与 `http://127.0.0.1:<port>/` 四种入口下行为一致。
   - **规则 C3（门禁自证）**：任何全仓扫描类门禁必须断言 `scannedCount > 0`，禁止 `if (existsSync)` 静默跳过。

---

## 8. 验收指标、回退预案与自动化回归门禁设计

### 8.1 分期验收指标

| 阶段 | 验收动作 | 量化通过标准 |
| :--- | :--- | :--- |
| **P0 (`server-probe`)** | 1. 浏览器打开 `pfd70` 控制台 → 插件中心 → 「服务器探针中心」<br>2. 同源 Cookie 实测 `/plugins/server-probe/api/nodes` 与 `api/events/sse`<br>3. 检查 DevTools Network & Console | - iframe URL 为 `/plugins/server-probe/`<br>- `api/nodes` 返回 `200 OK` 且渲染 3+ 节点卡片<br>- `api/events/sse` 状态徽章显示「实时已连接」<br>- 点击节点详情趋势图与「接入 Agent」生成的 `--endpoint` 为 `.../plugins/server-probe/api/agent/ingest`<br>- Console 零 `404`、零 `pageerror` |
| **P1 (横向 4 插件 + 门禁)** | 1. 运行 `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`<br>2. 逐个打开 `service-manager`、`k8s-manager`、`acp-http`、`container-ssh` | - `frontend-gate.cjs` 输出扫描插件总数 `> 20` 且退出码 `0`<br>- 4 个插件控制台数据加载均 `200 OK`，无 `Assets/api/...` 404 请求 |
| **P2 (网关 308)** | `curl -i` 带同源 Cookie 访问 `/plugins/server-probe`（无尾斜杠） | 返回 `308` 且 `Location: /plugins/server-probe/`（带 query 时原样保留 query） |

### 8.2 回退触发条件与操作

- **触发条件**：
  1. `ui.entry` 改为 `"web"` 后，插件未启动时控制台出现不可接受的白屏/无引导错误页；
  2. `308` 尾斜杠重定向导致某现有插件客户端（如自定义 CLI/Agent 探针）出现非预期重定向失败；
  3. 修复 `frontend-gate.cjs` 路径后暴露出历史遗留阻断项且短期无法全量清理。
- **回退操作**：
  - **P0/P1 回退**：仅回滚目标插件 `plugin.json`（保留前端 `resolvePluginBase()` 改动——即使 `ui.entry` 回退为 `"ui/index.html"`，`resolvePluginBase()` 仍能保证全部 API 指向 `/plugins/{id}/` 不报 404），执行插件热更（~5s）。
  - **P2 回退**：移除 `PluginIngressMiddleware` 中的 308 分支，通过 `HotBundle`（或 `-SelfUpdateRollback` ~2s）回退 WebHost。
- **恢复验证**：复测 `GET /plugins/server-probe/api/nodes` 返回 `200 OK`、控制台无 `404` 且 `verify-fast.mjs` 通过。

### 8.3 防回归自动化测试与门禁设计

| 测试用例 ID | 所属位置 | 输入（正例 / 负例） | 预期结果 | 失败判据 |
| :--- | :--- | :--- | :--- | :--- |
| **GATE-ROOT-01** | `frontend-gate.cjs` | 执行全仓插件扫描 | 断言 `fs.existsSync(pluginsRoot) === true` 且 `scannedPlugins > 0` | 目录不存在或扫描数为 `0` 即报 FAIL（禁止静默通过） |
| **GATE-REL-01（负例）** | `frontend-gate.cjs` 单元测试 | 构造 `ui.entry="ui/index.html"` + `subpath_proxy` (`purpose="web"`) + `ui/app.js` 含 `fetch('api/nodes')` 或 `new EventSource('api/events/sse')` 且无 `resolvePluginBase` | 命中 `PLUGIN-WEBVIEW-RELATIVE-API-GATE` 报错 | 未拦截或报错信息缺失插件名 |
| **GATE-REL-02（正例）** | `frontend-gate.cjs` 单元测试 | ① `ui.entry="web"`；② `ui.entry="ui/index.html"` 但 `ui/runtime.js` 含 `/^\/api\/Plugins\/([^/]+)\/Assets(?:\/|$)/i` 归一化 | 门禁放行（0 error） | 对 `net-doctor` / `obsidian-vault` 等合规插件产生误报 |
| **SP-URL-01（单测）** | `tests/frontend/server-probe-ui-gate.test.mjs` | 对 `resolvePluginBase(pathname)` 分别输入：<br>1) `/api/Plugins/server-probe/Assets/index.html`<br>2) `/plugins/server-probe`<br>3) `/plugins/server-probe/`<br>4) `/index.html` | 分别返回：<br>1) `/plugins/server-probe/`<br>2) `/plugins/server-probe/`<br>3) `/plugins/server-probe/`<br>4) `/` | 任一输入返回值不匹配或缺少尾斜杠 |
| **SP-URL-02（静态门禁）** | `tests/frontend/server-probe-ui-gate.test.mjs` | 扫描 `plugins/server-probe/ui/app.js` 与 `plugin.json` | 禁止裸 `fetch('api/...')` / `EventSource('api/...')` / `../service-manager/`；且 `plugin.json` 的 `ui.entry === "web"` | 命中任一裸相对 API 或 `ui.entry !== "web"` |
| **GW-SLASH-01（C# 单测）** | WebHost `PluginIngressMiddleware` 测试 | 模拟已鉴权 `GET /plugins/server-probe?hostId=1`（`purpose="web"`）与 `POST /plugins/server-probe` | `GET` 返回 `308` + `Location: /plugins/server-probe/?hostId=1`；`POST` 不重定向直接转发 | `GET` 返回 `200` 未重定向，或 `POST` 被误重定向 |
