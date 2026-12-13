# dsh Harness 内嵌插件诊断与插件 Ingress 能力缺口治理方案

> **文档标识**：`LWT-DIAG-INGRESS-2026-12-13`
> **状态**：已实施（P0 已交付），见 §13
> **日期**：2026-12-13
> **调研方式**：只读核实仓库真实代码与契约；在远程生产宿主 `10.126.1.60`（Unraid 7，容器 `linuxwebtool`）只读探测运行时与网络；在 Windows 开发机对 `@deepseek-ai/dsh@0.2.2-rc.5` 做真实安装、启动、鉴权栅栏矩阵实测。全程未写入生产数据、未改动业务源码。
> **关联文档**：[11 运行时自准备与外部服务集成](plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md)、[12 多 Agent 模型端点配置](plugin-development-guide/12-multi-agent-model-endpoint-configuration.md)、[CloudCLI 可行性与架构方案](cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md)、[CloudCLI 运行时实证复盘](dev/cloudcli-plugin-runtime-lessons.md)、[插件 Ingress 三册](plugin-development-guide/03-network-ingress-and-stealth-tunnel.md)

---

## 0. 结论摘要

| 问题 | 结论 |
| :--- | :--- |
| 能否做内嵌 dsh 插件 | ✅ 可行。与 cloudcli 同构（Resident + 桥接 + 托管运行时），但**桥接必须用 Go**，不能用 Node（先有鸡还是先有蛋） |
| 是否必须开第二个端口 | ❌ 不必。dsh 前端全部相对路径（已实测），**可以子路径反代**——这是它与 cloudcli 的根本差别 |
| 生产运行时从哪来 | ⚠️ 只能 `apk add nodejs npm`（实测 `24.22.3-r0`）。Node 24 musl 的唯一源 `unofficial-builds.nodejs.org` 在生产容器**不可达** |
| 平台侧真正的缺口 | 4 项：`Set-Cookie Path` 改写、`Host` 透传、HTTP+WS 单路由、响应体改写对插件不可用 |
| 彻底方案 | 新增一个**平台级「子路径反代」transport**，用 YARP `IHttpForwarder` + 自定义 `HttpTransformer` 实现，插件清单声明式开启（状态：已实施（P0），见 §13） |
| 本次是否动业务源码 | ✅ 是。P0 已实施并交付（见 §13），非仅调研 |

---

## 1. 事实核查基线

### 1.1 已实测事实（Fact）

#### A. dsh 包与运行时

| 项 | 实测结果 |
| :--- | :--- |
| 包 | `@deepseek-ai/dsh@0.2.2-rc.5`，`MIT`，`bin: dsh`，`engines.node >= 24.9.0` |
| 依赖规模 | 本地 `npm install --omit=dev`：**668 包 / 1.3 GB / 约 5 分钟**，其中 `@deepseek-ai/*` 占 1.1 GB |
| 表层 | `web`（浏览器 GUI）、`headless`（一次性任务，`--json` + `--session-id`）、`sdk` / `acp`（stdio JSON-RPC） |
| 启动（web） | `dsh web: http://127.0.0.1:<port>/?token=<43 字符>` |
| 停止 | `SIGTERM`/`SIGINT` 走有界优雅关闭 |
| 故障诊断 | 启动失败写 `$DSH_HOME/logs/startup-<ts>-<uuid>.log`，stdout 打印摘要 |
| 端口冲突 | 失败为 fail-loud（`listen EADDRINUSE`），不回退其他端口 |

#### B. 前端路径形态（决定性）

从 `@deepseek-ai/dsh-web-frontend@0.2.2-rc.5` 的 `dist/index.html` 与实测服务响应提取：

```html
<base href="./">
<script type="module" crossorigin src="./assets/index-Ciz7DZxv.js"></script>
<link rel="stylesheet" crossorigin href="./assets/index-CSAdOBx6.css">
```

浏览器侧 RPC 全部相对（实测反编译 `@deepseek-ai/dsh-client-connection`）：

```js
send(`${channel}/${endpoint}`.slice(1), …)                  // 例：api/<namespace>/<method>
new URL(path.slice(1), baseUrl ?? document.baseURI)          // WebSocket mux
```

**推论**：只要 `<base href>` 指向挂载前缀、且反代正确剥离前缀，前端在任意子路径下都能工作。这与 CloudCLI（根相对 `/api`、`/ws`、`/assets`）形成本质区别。

#### C. 信任栅栏矩阵（实测，Windows 开发机，端口 18091）

以 `--trusted-host 10.126.1.70:5271` 启动，`GET /?token=` 换 cookie 后测试 `/api/<x>`：

| Host | Origin | Sec-Fetch-Site | 结果 |
| :--- | :--- | :--- | :--- |
| `127.0.0.1:18091`（cookie 的 authority） | 同 authority | — | 404（通过鉴权，仅路由不存在） |
| `127.0.0.1:18091` | 缺失 | — | 404（通过） |
| `10.126.1.70:5271`（trusted） | 同 authority | — | **401**（Host 通过，cookie authority 不匹配） |
| `10.126.1.70:5271` | 缺失 | — | **401** |
| `127.0.0.1:18091` | `http://evil.example.com` | — | **403** |
| `127.0.0.1:18091` | — | `cross-site` | **403** |

cookie 内容（解码后）：`{"version":1,"authority":"127.0.0.1:18091","issuedAt":…,"expiresAt":…}`，属性 `Path=/; HttpOnly; SameSite=Strict`，无 `Secure`（HTTP 监听器）。

**三条硬约束**：

1. cookie 绑定签发时的 **authority**，Host 变化即失效（401）。
2. `Origin` 与 Host 不一致 → 403；`Sec-Fetch-Site: cross-site` → 403。
3. `--host 0.0.0.0` 被硬拒绝，必须绑具体 IP。

**推论**：反代必须让「浏览器 authority」与「cookie authority」**恒等**，即反代必须用**同一个外部 authority** 全程面向 dsh，且不能中途改写。最稳做法是桥接自己完成整条链路（把 `Host` 固定为上游 authority），而不是让 LWT 主站与 dsh 各自看到不同 Host。

#### D. 生产容器运行时（远程只读探测）

| 项 | 结果 |
| :--- | :--- |
| `docker exec linuxwebtool node -v` | 失败（无 node） |
| `ls /usr/bin/node /usr/local/bin/node` | 失败（均不存在） |
| `unofficial-builds.nodejs.org`（Node 24 musl 唯一源） | **不可达** |
| `registry.npmmirror.com` | 可达 |
| `apk policy nodejs` | `24.22.3-r0`，来自 `dl-cdn.alpinelinux.org/alpine/v3.24/main` |
| `apk add --simulate nodejs npm` | 可解析：`nodejs 24.22.3-r0` + `npm 11.12.1-r0`，连同依赖共 9 个包，**最终 601.7 MiB** |

#### E. 平台侧现有能力（读代码）

| 设施 | 事实 |
| :--- | :--- |
| `PluginIngressMiddleware` | 支持 `http_reverse_proxy` / `duplex_stream` / `sse`；`stripPrefix` 仅 `http_reverse_proxy` 生效（`PluginIngressMiddleware.cs:519`） |
| `duplex_stream` | 只做 WebSocket / raw Upgrade 对拷，**不做 stripPrefix**，也不转发普通 HTTP（`PluginIngressMiddleware.cs:135-184`） |
| `http_reverse_proxy` | `HttpClient` 转发；**不支持 WebSocket**；转发时跳过 `Host` 头（`PluginIngressMiddleware.cs:530-535`） |
| `/plugins/{id}/**` 网关 | 独立于 ingress 的 `app.Map`，同样用 `HttpClient`，同样无 WS、无 Set-Cookie 改写（`PipelineExtensions.cs:97-200`） |
| Gateway / YARP | 已有 `RewriteBody` + `RewriteCookie` + `RewriteLocation`（`WebsiteProxyTransformProvider.cs`），但绑定的是**网站代理白名单**模型，不适用于插件 |
| YARP 依赖 | `Yarp.ReverseProxy 2.3.0` 已在 `Directory.Packages.props`，且 `AddReverseProxy()` / `MapReverseProxy()` 已注册 |
| YARP 能力 | `IHttpForwarder.SendAsync` 原生处理 101 Upgrade（含 WebSocket）；`HttpTransformer` 可逐请求/逐响应改写头与路径 |
| 宿主保留路由 | `/api/`、`/app/`、`/assets/`、`/terminal` 短路（`HostReservedRoutes.cs:17-23`） |
| 视图 sandbox | `allow-scripts allow-forms allow-same-origin allow-downloads allow-modals`，**无 `allow-popups`** |
| 端口池 | `18000-18999`；Dev 仅发布 `18080-18090`、`10801-10815` |
| 已占用 | `18084` agents-hub，`18085` cloudcli 桥接，`18086` CloudCLI |

### 1.2 关键推断（Inference，代码/文档支持但未端到端跑通）

1. 用 Go 桥接 + YARP `IHttpForwarder` 可同时满足 dsh 的五条 public-deployments 契约（保留 Host、剥前缀、转发 Upgrade、改写 Set-Cookie Path、裸挂载重定向）。
2. dsh 的 `--trusted-host` 只需填**桥接对 dsh 呈现的 authority**（若桥接固定 Host 为 loopback，则不必填外部地址）。
3. `apk add` 的包缓存（`/var/cache/apk`）可复制进数据卷，实现容器重建后的离线重装。

### 1.3 待验证项（Unverified，必须在 Dev 阶段实测）

| 编号 | 待验证 | 影响 |
| :--- | :--- | :--- |
| U1 | 反代下完整 GUI 可用性（聊天、设置、终端、文件） | 决定方案是否成立 |
| U2 | WebSocket `/api/remote.mux` 经反代后的事件流稳定性 | 决定是否需要额外心跳/超时调优 |
| U3 | `apk` 包缓存进卷后在全新容器离线重装 | 决定生产冷启动时间 |
| U4 | `node-pty` musl 补丁在 dsh 下的必要性（base 的 `subprocess` 行是否在 web 表层加载 PTY） | 决定是否需 cloudcli 那套 pty 补丁 |
| U5 | `dsh` 与容器 `--privileged --pid=host --user root` 叠加后的权限面 | 决定沙箱策略默认值 |
| U6 | 1.3 GB 依赖在生产数据卷的剩余容量下是否可持续 | 决定是否需要裁剪或外置 |

---

## 2. 需求边界

### 2.1 目标（本次只做诊断与方案，不改代码）

1. 明确内嵌 dsh 插件的能力缺口清单与根因。
2. 给出一个**通用**的插件平台补强方案，使「dsh 这类应用」与「CloudCLI 这类应用」都能用同一条声明式路径接入。
3. 给出分期实施、验收标准、回退方式。

### 2.2 非目标

- 本次不实现插件、不改 `PluginIngressMiddleware`、不改 `plugin.json` Schema。
- 不做 dsh 依赖裁剪、不做多实例、不做宿主级（非容器）部署。

### 2.3 约束

| 约束 | 来源 |
| :--- | :--- |
| 插件动作 30 秒超时 | `PluginResiliencePipeline` |
| 就绪探针 15 秒 | `PluginReadinessProber` |
| 插件运行时代码在 `/app/data/plugins/<id>` | `PluginManager._pluginsRoot` |
| 端口必须落在已发布区间 | `deploy-remote.ps1:199` |
| 不得把凭据写入 `plugin.json` / 日志 / Git | 项目安全红线 |
| 宿主 sandbox 不授予 `allow-popups` | `PluginWebviewModal.js:150` |

---

## 3. 根因：插件平台缺的不是「dsh 支持」，而是四种传输语义

把 cloudcli 与 dsh 的痛点放在一起，缺口收敛为 **4 个正交能力**，任何一个缺失都会逼插件作者去写私有反代：

| # | 缺失能力 | CloudCLI 症状 | dsh 症状 | 现有替代 |
| :--- | :--- | :--- | :--- | :--- |
| **G1** | 响应头 `Set-Cookie` 的 `Path` 改写 | 未遇到（独立端口） | cookie `Path=/` 在子路径下会发给全站，且 authority 绑定导致复用失效 | 无 |
| **G2** | 上游 `Host` 可控（保留外部 authority 或固定为上游） | 无（不开子路径） | 信任栅栏直接依赖 Host | 无（`http_reverse_proxy` 丢弃 Host） |
| **G3** | 单路由同时承载 HTTP + WebSocket | `/ws` 与 `/api` 无法同路 | `/api/remote.mux` 与静态资源无法同路 | 需声明两条路由 + Header 消歧，仍不完整 |
| **G4** | 响应体改写（HTML/JS 中的根相对路径） | 根相对 `/api`、`/assets` | 不需要（已相对） | Gateway 有，但只对网站白名单生效 |

**结论**：G1+G2+G3 是「子路径反代」的最小完备集；G4 是「应用本身不支持相对路径」时的兜底。dsh 只需 G1–G3；CloudCLI 需要 G1–G4。

这也解释了为什么当初 CloudCLI 被迫选独立端口：不是设计保守，而是平台当时连 G1 都不具备。

---

## 4. 方案对比

### 4.1 插件侧三种接法

| 方案 | 做法 | 复用 | 复杂度 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **A. Go 桥接 + 自实现五条契约** | 插件内写反代 | 仅插件自身 | 中高（每个插件重复） | ⚠️ 能用，但每个插件都要重写一遍 |
| **B. Go 桥接 + 平台新 transport** | 平台实现子路径反代，插件声明开启 | YARP `IHttpForwarder` | 中 | ✅ 推荐 |
| **C. 独立端口 + iframe** | 沿用 CloudCLI 现状 | 无 | 低 | ⚠️ 保守兜底 |

### 4.2 平台侧实现路径对比

| 路径 | 做法 | 优点 | 缺点 |
| :--- | :--- | :--- | :--- |
| **B1. 扩展 `PluginIngressMiddleware`** | 在现有中间件里加 `subpath_proxy` 模式 | 复用现有鉴权/仲裁/CIDR | 中间件已 585 行，且与 `HttpClient` 绑定，加 WS 要重写转发层 |
| **B2. 新建独立 Endpoint 用 `IHttpForwarder`** | `app.Map("/plugins/{id}/{**rest}")` 走 YARP forwarder | 与现有网关解耦；YARP 原生 WS；`HttpTransformer` 天生适合改头 | 需复用现有鉴权评估器 |
| **B3. 扩展现有 `/plugins/{id}/**` 网关** | 就地替换 `HttpClient` 为 `IHttpForwarder` | 改动最小、路径不变 | 该网关当前是「透传全部插件」，语义变更需谨慎 |

**推荐 B2+B3 合并**：把现有 `/plugins/{id}/**` 的 `HttpClient` 转发替换为 `IHttpForwarder`，并在转发前套一个 `HttpTransformer`，其行为由 manifest 的 `ingress.routes[].target` 新增字段驱动。这样：
- 保留现有鉴权、状态机、503 语义；
- 一处升级同时获得 G1/G2/G3；
- 不需要新路由，不改变插件卡片的访问路径。

---

## 5. 推荐方案

### 5.1 组件图

```mermaid
graph TD
    subgraph Browser
        U["浏览器 /plugins/dsh/"]
        IF["插件页内嵌 iframe（可选）"]
    end

    subgraph LWT["LWT WebHost 5270/5271"]
        GW["/plugins/{id}/** 网关<br/>(IHttpForwarder + HttpTransformer)"]
        AUTH["PluginAuthGatewayEvaluator"]
        ING["PluginIngressMiddleware<br/>(不动)"]
        MGR["PluginManager + 端口池"]
    end

    subgraph Plugin["dsh 插件 (Resident, Go)"]
        BR["bridge (18087)"]
        SUP["dsh web 子进程 (127.0.0.1:18088)"]
        HEAD["dsh headless 子进程（按需）"]
        RT["数据卷: node24 + node_modules + DSH_HOME"]
    end

    U --> GW
    IF --> GW
    GW --> AUTH
    GW -->|"Host 固定 / 剥前缀 / 改写 Set-Cookie"| BR
    MGR --> BR
    BR --> SUP
    BR --> HEAD
    BR --> RT
```

### 5.2 时序：浏览器加载 dsh GUI

```mermaid
sequenceDiagram
    autonumber
    participant B as 浏览器
    participant G as LWT /plugins/dsh/**
    participant R as bridge (Go)
    participant D as dsh web

    B->>G: GET /plugins/dsh/?token=<启动令牌>
    G->>G: 鉴权 (platform_session)
    G->>R: GET /?token=…（Host 固定为 127.0.0.1:18088）
    R->>D: GET /?token=…（Host 同）
    D-->>R: 303 + Set-Cookie dsh-auth-…; Path=/
    R-->>G: 303（改写 Set-Cookie Path=/plugins/dsh/）
    G-->>B: 303 Location=/plugins/dsh/
    B->>G: GET /plugins/dsh/（带改写过 Path 的 cookie）
    G->>R: GET /
    R->>D: GET /（cookie authority 一致）
    D-->>B: index.html（<base href="./">）
    B->>G: POST /plugins/dsh/api/<ns>/<m>
    G->>R: POST /api/<ns>/<m>
    R->>D: 同
    B->>G: WS /plugins/dsh/api/remote.mux
    G->>R: Upgrade 透传
    R->>D: Upgrade 透传
```

### 5.3 状态机：dsh 运行时与进程

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Installing : POST /install
    Installing --> Installed : npm OK + verify OK
    Installing --> Failed : 超时/校验失败
    Failed --> Installing : 重试
    Installed --> Starting : autoStart / POST /start
    Starting --> Running : /health 200
    Starting --> Unhealthy : 60s 未就绪
    Running --> Stopped : POST /stop
    Running --> Restarting : 崩溃 (≤3 次)
    Restarting --> Running
    Restarting --> Backoff : 超过重试上限
    Backoff --> Starting : POST /start
    Running --> HeadlessBusy : POST /agent/run
    HeadlessBusy --> Running : 子进程退出
```

### 5.4 契约：manifest 扩展（Schema v3.1 增量，向后兼容）

在 `IngressTransportConfig` 增加一个 mode：

```json
"transport": {
  "mode": "subpath_proxy",
  "bufferPolicy": "default"
},
"target": {
  "type": "allocatedPort",
  "destination": "127.0.0.1:{port}",
  "stripPrefix": true,
  "upstreamHost": "preserve"      // "preserve" | "loopback"
},
"rewrite": {
  "cookiePath": true,              // G1
  "location": true,                // Location 头前缀化
  "bodyRootRelative": false        // G4，默认关闭
},
"fallback": {}                     // 不可省略：源生成序列化器会把缺失引用属性置 null
```

| 字段 | 默认 | 语义 |
| :--- | :--- | :--- |
| `transport.mode` | `http_reverse_proxy` | 新增 `subpath_proxy` |
| `target.upstreamHost` | `loopback` | `preserve` = 把浏览器 `Host` 原样传给上游（dsh 用）；`loopback` = 固定为 `127.0.0.1:{port}` |
| `rewrite.cookiePath` | `false` | 把 `Set-Cookie` 的 `Path=/` 改写为 `/plugins/{id}/` |
| `rewrite.location` | `false` | 把上游根相对 `Location` 前缀化 |
| `rewrite.bodyRootRelative` | `false` | HTML/CSS 根相对路径改写（复用 Gateway 现有正则） |

> **向后兼容**：`subpath_proxy` 是新枚举值，旧清单行为不变；`rewrite` 缺省全关。

### 5.5 判定表：`upstreamHost` 选择

| 上游应用 | 是否校验 Host | 是否校验 cookie authority | 推荐值 |
| :--- | :--- | :--- | :--- |
| dsh web | 是（trusted-host 栅栏） | 是（cookie 绑定 authority） | `preserve` + 桥接固定 Host |
| CloudCLI | 否 | 否 | `loopback` |
| 一般 SPA / API | 否 | 否 | `loopback` |

> 注意：`preserve` 时，上游必须把浏览器 authority 列入 `--trusted-host`，否则 403/401。

### 5.6 插件侧契约（dsh 插件）

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/health` | 公开探针 |
| GET | `/ctl/status` | 运行时、dsh 进程、安装任务、版本 |
| GET/PUT | `/ctl/config` | 非敏感配置；密钥只回 `hasValue` |
| POST | `/ctl/install` | 202 + jobId；后台 `apk` → `npm` → verify |
| GET | `/ctl/install/{id}` | 进度轮询 |
| POST | `/ctl/start` `/stop` `/restart` | dsh web 进程控制 |
| POST | `/ctl/agent/run` | 提交 headless 任务，NDJSON 流式回传 |
| GET | `/ctl/agent/session?id=` | 续跑/查询 |
| POST | `/ctl/agents/repair` | 重装损坏依赖 |
| ALL | `/*` | 反代到 dsh web |

密钥（`DSH_API_KEY` 等）存 `secrets.json`（0600），spawn 时注入，不回显。

### 5.7 运行时供给（生产实测驱动）

```text
PROCESS Install:
  1. apk fetch nodejs npm --cache-dir $VOLUME/apk      // 缓存进数据卷
  2. apk add --no-network --allow-untrusted \
       --cache-dir $VOLUME/apk nodejs npm              // 离线安装
  3. node -v  (断言 >= 24.9.0)
  4. cd $VOLUME/app && npm install @deepseek-ai/dsh@<ver> --omit=dev
  5. 若 Linux 且缺少 musl pty：覆盖 node-pty prebuild（同 CloudCLI 流程）
  6. node -e "require('node-pty'); …" 或 profile --help 校验
  7. 原子切换 current → versions/<ver>
```

要点：
- **不用**下载 Node tarball（生产不可达）。
- 首次约 40–60 秒（apk 约 600 MB + npm 5 分钟），**必须异步**。
- 容器重建后 `apk add` 从数据卷缓存离线恢复，不依赖网络。

---

## 6. 安全设计

| 面 | 措施 |
| :--- | :--- |
| 网络 | bridge 绑 `127.0.0.1`；dsh web 绑 `127.0.0.1`；**不新增对外端口** |
| 鉴权 | 插件 ingress `platform_session`；`/ctl/*` 需平台 JWT 或 bridge token |
| 凭据 | `secrets.json` 0600；`plugin.json` 与文档只出现占位符 |
| 信任栅栏 | `upstreamHost: preserve` + 桥接固定 Host；`--trusted-host` 只填桥接 authority |
| 权限面 | 容器是 `--privileged --pid=host --user root`；dsh 沙箱策略默认 `workspace-write`，**禁止默认 `danger-full-access`** |
| 供应链 | 固定 dsh 版本 + Node 版本；记录 sha256 |
| 许可证 | dsh 为 MIT；不打包再分发 |

---

## 7. 分期实施

| 阶段 | 内容 | 预估 | 交付物 | 可测验收 |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | 平台：`subpath_proxy` transport（G1/G2/G3） | 1.5 天 | `IHttpForwarder` 接入 + `HttpTransformer` + 单测 | 假上游：HTTP、WS、Set-Cookie 三条断言通过 |
| **P1** | dsh 插件骨架：manifest + Go bridge + `/health` `/ctl/status` | 1 天 | 插件可在中心启停、探针就绪 | 干净卷 60 秒内 `Running` |
| **P2** | 运行时安装：apk 缓存 + npm + 校验 + 版本目录 | 1.5 天 | `/ctl/install` 异步任务 | 断网仍可重装；失败可回滚 |
| **P3** | dsh web 守护 + GUI 反代验收 | 1 天 | 浏览器可用 | 聊天/设置/终端/WS 全通 |
| **P4** | headless 自动化接口 | 0.5 天 | `/ctl/agent/run` | 工作流 `http` 步骤拿到结果；`sessionId` 可续跑 |
| **P5** | 文档 + 插件 README + 归档 | 0.5 天 | 文档齐备 | security-gate 通过 |

**垂直切片原则**：P0 与 P1 可并行；P0 完成前 P1 用「独立端口 + iframe」自测，P0 完成后再切子路径，避免互相阻塞。

---

## 8. 验收标准

**平台（P0）**

1. `subpath_proxy` 路由下，普通 GET/POST 正确剥离前缀。
2. WebSocket 升级成功，双向帧不丢。
3. `Set-Cookie: Path=/` 被改写为 `Path=/plugins/{id}/`，其余属性保持不变。
4. `upstreamHost: preserve` 时上游看到浏览器 `Host`；`loopback` 时看到 `127.0.0.1:{port}`。
5. 旧清单（`http_reverse_proxy`）行为与改造前逐字节一致（回归测试）。
6. 鉴权、503、CIDR 白名单三条既有语义不变。

**插件（P1–P5）**

7. 干净卷 `Start` → 5 分钟内 `Running`，`/health` 200。
8. `/ctl/install` 返回 202；轮询出现 `apk → npm → verify → activate`，插件不退出。
9. 生产（无 node + 无 GitHub）条件下安装成功。
10. 删除 `runtime/versions` 后重启可重装；`config.json`/`secrets.json`/`DSH_HOME` 不受影响。
11. 浏览器经 `/plugins/dsh/` 完成完整会话，无未捕获 `pageerror`。
12. WebSocket 事件流 10 分钟不断线。
13. 凭据仅回 `hasValue`；`security-gate.cjs --full` 通过。

---

## 9. 回退

| 失败点 | 回退 | 影响 |
| :--- | :--- | :--- |
| P0 `subpath_proxy` 不稳定 | 插件改用 `http_reverse_proxy` + 独立端口 + iframe（当前 CloudCLI 形态） | 无数据丢失，仅多一个端口 |
| dsh 新版本不兼容 | 配置回退 `dshVersion` 重装 | 1–2 分钟重装 |
| apk 缓存不可用 | 在线 `apk add` | 需网络 |
| bridge 崩溃 | `supervision.autoRestart`；3 次熔断 | 插件停止 |
| 需整体下线 | 停用插件 + 删除数据卷 `plugins_data/volumes/dsh` | 完全清理 |

---

## 10. 风险登记

| 编号 | 风险 | 等级 | 缓解 |
| :--- | :--- | :---: | :--- |
| R1 | dsh 1.3 GB 依赖撑爆数据卷 | 高 | 安装前检查剩余空间；可选裁剪未用表层 |
| R2 | `apk add` 拉 600 MB 且需网络 | 中 | 缓存进卷；Dev 预置 |
| R3 | WebSocket 经反代后长连接抖动 | 中 | 心跳 + 超时调优；P0 验收覆盖 |
| R4 | `subpath_proxy` 改动影响既有插件 | 高 | 默认关闭新字段；旧路径回归测试 |
| R5 | dsh 在特权容器内的权限面 | 高 | 默认 `workspace-write`；文档警示 |
| R6 | 信任栅栏配置错误导致 401/403 | 中 | 判定表 + 明确错误码映射 |
| R7 | 上游升级后 `<base href>` 或 RPC 路径变化 | 中 | 版本固定 + 反代契约测试 |

---

## 11. 与现有基线的一致性

- **不修改业务源码**：本方案仅新增文档。
- **复用优先**：YARP `IHttpForwarder`、现有鉴权评估器、端口池、日志环、KV、Assets Webview 全部复用。
- **KISS/YAGNI**：只新增一个 transport mode + 三个 rewrite 开关，不引入新框架、不改 Schema 版本。
- **Clean-Break**：`subpath_proxy` 成熟后，CloudCLI 可迁到同一路径并删除独立端口分支；当前不强制。
- **凭据纪律**：文档示例全部使用占位符。

---

## 12. 决策建议

1. **先做 P0**。这是「彻底方案」的核心：把 G1/G2/G3 变成平台能力，之后所有嵌入式 Web UI 都能声明式接入。
2. **dsh 插件按 P1–P5 推进**，P0 未完成前用独立端口自测，不阻塞。
3. **CloudCLI 暂不迁移**，待 P0 稳定后再评估（其根相对路径还需要 G4）。

若只想要 dsh 而不想动平台：可只做「Go 桥接 + 方案 A 自实现」，代价是下一个类似应用还要再写一遍。这正是本方案要消除的重复。

---

## 13. 实施记录：`subpath_proxy` P0

> **日期**：2026-12-13
> **范围**：仅 §5.4 契约扩展、§5.5 `upstreamHost` 策略与 G1/G2/G3 平台能力；不含 dsh 插件本体（P1–P5）。
> **状态**：已实施（P0），全部验证通过。

### 13.1 提交范围

| 短 SHA | 提交说明 |
| :--- | :--- |
| `da62eff` | feat(plugins): extend ingress contract with subpath proxy fields |
| `670fcdb` | feat(plugins): resolve subpath proxy policy from plugin manifest |
| `6d5e660` | fix(plugins): restrict subpath destination to http(s) schemes |
| `7b3684c` | feat(plugins): add subpath proxy transformer for cookie/host/path rewriting |
| `8b0f902` | feat(plugins): route subpath proxy through YARP http forwarder |
| `6a3ff84` | fix(plugins): make subpath forwarder distinguish failure from upstream status |
| `51c2c4a` | test(plugins): end-to-end coverage for subpath proxy http/ws/cookie/stream |
| `2449327` | test(plugins): cover plugin root html through subpath proxy |
| `1b9da08` | test(plugins): make sse test prove non-buffering |
| `58a1ffb` | docs(plugins): document subpath proxy transport |

### 13.2 验收结果

`powershell -ExecutionPolicy Bypass -File scripts/verify-fast.ps1` 全部通过：

| 步骤 | 结果 |
| :--- | :--- |
| `[0/7]` Security Gate（`security-gate.cjs --full`） | 通过（扫描 1353 个文件，无凭据泄露风险） |
| `[1/7]` dotnet build | 成功 |
| `[2/7]` Architecture Tests | 236/236 通过 |
| `[3/7]` Unit Tests | 513/513 通过 |
| `[4/7]` Integration Tests（`Category!=External`） | 94/94 通过 |
| `[5/7]` Frontend Gate + Frontend Tests | 前端架构门禁通过；91/91 通过 |
| `[6/7]` Smoke Tests | 7/7 通过 |

`subpath_proxy` 专项用例覆盖：HTTP 剥前缀、插件根 HTML、上游状态码透传、无响应体的上游 502 不被改写、`Set-Cookie` 的 `Path` 改写且其余属性保留、`Location` 前缀化、WebSocket 回显、SSE 非缓冲、上游不可达返回 502（而非把上游状态误判为转发失败）。单元层覆盖 `PluginSubpathProxyTransformer`（剥前缀、Cookie/Location 改写、内部头剔除与可信密钥注入、响应已开始时不改写）与 `PluginGatewayRouteResolver`（策略映射、`upstreamHost` 默认、非 http(s) 方案降级、路径匹配边界）。

### 13.3 遗留项（P0 未做，后续跟进）

| 项 | 说明 |
| :--- | :--- |
| scope / alias 感知的解析器 | 当前策略解析器固定按 `/plugins/{id}` 解析，仅匹配 `subpath_proxy` 路由；`scope: "stealth"` 与 `match.aliases` / `match.headers` 不参与解析。 |
| `rewrite.bodyRootRelative`（G4） | 契约已预留字段，默认关闭且未实现；根相对路径应用仍需响应体改写或独立端口。 |
| `ActivityTimeout` | 沿用 YARP 默认 100s，完全空闲的 SSE 会被取消；需要更长空闲窗口的插件须自行发送心跳。 |
| 既有 `Fallback == null` 缺陷 | 已在本轮修复：`PluginIngressRoute.Fallback` 改为读取时兜底为空配置，两份内置清单也补显式 `"fallback": {}`。`Transport` / `Target` / `Security` / `Match` / `Metadata` 仍有同类潜在隐患，留待后续统一处理。 |
