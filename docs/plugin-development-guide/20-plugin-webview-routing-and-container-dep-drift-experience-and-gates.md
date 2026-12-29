# 20. 插件 Webview 路由错配与容器底座依赖漂移排障经验书与门禁

> **沉淀来源**：`pfd70`（`10.126.1.70:5272`）空间清理类插件（`system-cleaner` / `docker-storage-guard`）排障与全仓根治实践。
> **核心价值**：将「界面 404 静默失效」与「热更容器底座漂移导致 `state=8`」抽象为两类可复用的共性根因，并落地为全仓静态门禁（`PLUGIN-WEBVIEW-RELATIVE-API-GATE`、`PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE`），杜绝同类缺陷在任意插件复发。

---

## 1. 分析与处理流程（标准四步排障法）

排查“插件异常/无法使用”时，**严禁只看单一指标（如进程存活或 `/health` 200）就下结论**，必须按「控制面状态 → 依赖探测 → 网关与前端入口路径 → 运行时底座一致性」四层逐级收敛：

```mermaid
flowchart TD
    A["1. 控制面全量巡检<br/>GET /api/Plugins"] --> B{"state 是否异常?<br/>(如 state=8 MissingDependency)"}
    B -->|是| C["2. 核对 dependencies 探针与容器内二进制<br/>对照 Dockerfile* 判定是否底座漂移"]
    B -->|否| D["3. 模拟浏览器真实入口<br/>核对 PluginUrlResolver 解析出的 URL"]
    C --> C1["运行容器即时补齐 + 核对 Dockerfile 根治"]
    D --> E{"ui.entry 是否为静态路径<br/>且 UI 使用相对 ./api/ ?"}
    E -->|是| F["4. 改 ui.entry='web' + UI 路径兜底<br/>热更并实测关键写/扫描接口"]
    E -->|否| G["检查 Cookie 鉴权 / Ingress 转发日志 / 上游响应"]
```

1. **控制面状态枚举**：先通过 `GET /api/Plugins` 过滤所有异常状态（`state !== 0 && state !== 2`），优先区分「插件未启动 / 缺失依赖（`state=8`）」与「进程运行中但业务不可用（`state=2`）」。
2. **依赖与底座核对**：若命中 `state=8`，对比 `plugin.json` 的 `dependencies` 探针命令与容器内 `which <cmd>`，再核对 `Dockerfile.prodfordev` / `Dockerfile.dev`：
   - 若 Dockerfile 已有但运行容器缺失 → **HotBundle 长期热更导致的底座镜像漂移**；
   - 若 Dockerfile 也缺失 → **底座镜像漏装，需补 Dockerfile 并同步运行容器**。
3. **浏览器真实入口还原**：`curl 127.0.0.1:<port>/health` 返回 200 不代表用户能用。必须按 `PluginUrlResolver.getWebviewUrl(plugin)` 的实际规则，核对 iframe 到底加载了 `/api/Plugins/<id>/assets/index.html` 还是 `/plugins/<id>/`。
4. **端到端接口与门禁闭环**：修复后热更目标插件并实测核心接口（含 `POST` 与 `SSE`），最后将共性根因沉淀到全仓静态门禁，顺带扫出全仓潜伏同款缺陷（本次门禁即额外捕获 `remote-build` 同款 `ui.entry` 错配）。

---

## 2. 经验技巧与业界主流方案对比

### 2.1 现有基础设施复用评估
- **优先复用 `frontend-gate.cjs`**：LWT 已在 `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 内置了 `PLUGIN-INGRESS-PURPOSE-GATE` 与 `pluginsRoot` 全仓清单扫描循环，直接复用该基础设施接入新门禁，零新增依赖、秒级执行、自动纳入 `verify-fast.mjs` 与 CI 回归。
- **不引入重型外部校验器**：对于 50+ 轻量插件的清单与 UI 静态约束，Node.js 原生 FS + 正则/AST 校验即可在 <200ms 内完成，无需引入额外的外部 CLI 或容器构建步骤。

### 2.2 业界主流方案对比与取舍

| 治理维度 | 业界主流方案 | LWT 选型与取舍理由 |
| :--- | :--- | :--- |
| **反代子路径与相对 API 路由** | ① **HTML `<base href>` 注入**（Traefik / Nginx sub_filter）；<br>② **强制网关入口统一**（Backstage / Grafana 插件均由反代前缀统一托管 UI 与 API）；<br>③ **显式前缀常量**（`BASE_URL` 编译期注入） | LWT 前端零构建（无 Webpack/Vite），采用 **② 强制网关入口统一（`ui.entry: "web"`）+ 前端 `API_BASE` 兜底 + 静态门禁拦截**。避免 HTML 响应体重写带来的流式/性能损耗，同时从清单契约源头消除歧义。 |
| **容器依赖与底座一致性** | ① **不可变镜像重建**（K8s/OCI 每次变更重建镜像）；<br>② **声明式依赖清单 + 镜像静态审计**（Distroless / SBOM / Trivy 校验）；<br>③ **运行期自举下载**（如分册 11 `lwt-plugin-runtime`） | LWT 为实现 10s 级开发热更采用 HotBundle（不重建镜像），因此必须配合 **② 清单-Dockerfile 静态一致性门禁**；对极重或平台特定工具再按分册 11 走运行期自举，对 `docker`/`iproute2`/`caddy` 等系统级 CLI 则强制由底座镜像提供。 |

### 2.3 实战避坑技巧
- **同源 Cookie 复测**：测试 `/plugins/<id>/api/*` 时，用登录返回的 `Set-Cookie`（不带 `Authorization` 头）模拟浏览器 iframe 真实鉴权链路，能第一时间暴露鉴权或路径重写问题。
- **热更与底座解耦认知**：HotBundle 热更只替换 `/app` 下的 WebHost 与插件代码，**不会更新操作系统层二进制包**；升级底座 Dockerfile 后，老容器需按需补装或重建底座。

---

## 3. 通用脚本（只读巡检模板）

以下命令可直接用于任意 LWT 节点（修改 `ENV_FILE` 即可）一键排查「异常插件状态 + 依赖缺失 + 网关连通性」，严格只读且不打印凭据：

```bash
# 一键巡检目标节点异常插件与指定插件网关连通性
ENV_FILE="env/.env.prodfordev.70" PLUGIN_ID="system-cleaner" node -e '
const fs = require("fs");
const env = {};
for (const line of fs.readFileSync(process.env.ENV_FILE, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].replace(/^["'\'']|["'\'']$/g, "");
}
const base = `http://${env.REMOTE_HOST || "127.0.0.1"}:${env.PRODFORDEV_PORT || env.WEB_PORT || "5272"}`;
const pwd = env.WEB_ADMIN_PASSWORD || env.ADMIN_PASSWORD;
(async () => {
  const login = await fetch(`${base}/api/Auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: pwd })
  });
  const { token } = await login.json();
  const cookie = (login.headers.getSetCookie?.() || [login.headers.get("set-cookie")].filter(Boolean))
    .map(c => c.split(";")[0]).join("; ");
  const list = await (await fetch(`${base}/api/Plugins`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const items = Array.isArray(list) ? list : (list.data || list.items || []);
  const abnormal = items.filter(p => p.state !== 0 && p.state !== 2)
    .map(p => ({ id: p.id, state: p.state, msg: p.statusMessage, missingDeps: p.isMissingDependencies }));
  console.log("ABNORMAL_PLUGINS:", JSON.stringify(abnormal, null, 2));
  const id = process.env.PLUGIN_ID;
  if (id) {
    const r = await fetch(`${base}/plugins/${id}/health`, { headers: { Cookie: cookie } });
    console.log(`GATEWAY /plugins/${id}/health ->`, r.status);
  }
})();
'
```

---

## 4. 典型问题、共性根因与门禁解法

| 共性根因 | 典型症状 | 根治解法 | 已落地全仓门禁 |
| :--- | :--- | :--- | :--- |
| **根因 A：Webview 静态入口与相对 API 路径错配** | 插件进程正常、`/plugins/<id>/` 直访正常，但控制台内打开页面数据空白，按钮报错 `HTTP 404`（请求落到 `/api/Plugins/<id>/assets/api/...`）。本次命中：`system-cleaner`、`remote-build`。 | 1. 声明了根 `/` `purpose: "web"` 反代的插件，`ui.entry` 统一设为 `"web"`；<br>2. 前端 `API_BASE` 对 `/api/Plugins/<id>/assets/` 做路径兜底。 | `PLUGIN-WEBVIEW-RELATIVE-API-GATE`（[frontend-gate.cjs](../../src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs)） |
| **根因 B：容器必需依赖与底座镜像漂移/遗漏** | 插件长期处于 `state=8`（`MissingDependency`），提示缺少 `docker` 等二进制，但宿主机对应 socket/服务实际可用。本次命中：`docker-storage-guard`。 | 1. 底座 `Dockerfile.prodfordev` 显式安装所有非 demo 插件声明的 `scope: container, required: true` 依赖；<br>2. 老容器热更期间按需补装或择机重建底座。 | `PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE`（[frontend-gate.cjs](../../src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs)） |
