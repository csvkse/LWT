# 内置 `web-vscode` / `dsh` / `cloudcli` 插件视角下的插件平台能力评估与架构优化方案

> **文档性质**：只读调研与可行性/架构设计方案（不修改业务源码）  
> **调研对象**：内置插件 `plugins/web-vscode`、`plugins/dsh`、`plugins/cloudcli`、共享桥接库 `plugins/_runtime`，以及插件平台后端（`LinuxWebTool.Contracts` / `Application` / `Infrastructure` / `WebHost`）与前端插件中心（`wwwroot/app`）  
> **核心结论**：**有必要且可行**。三款插件共同代表了一类高频增长的**托管式第三方 Web 工作台插件（Managed Sidecar Web-App）**。当前平台已具备相当扎实的底层积木（YARP 子路径反代、`extraPorts` 端口池、Entry Bootstrap、异步操作协调器、`_runtime` 共享库），但存在**能力未闭环、鉴权逻辑分裂、控制面/数据面路由冲突、声明式配置空转、轮询阻塞事件循环**等可量化缺陷。建议遵循 **KISS / YAGNI** 原则，分 4 期（Phase 0–3）进行轻量级平台原语收口，而非重造容器编排平台。

---

## 1. 调研边界、目标与非目标

### 1.1 目标（Goals）
1. 从**插件平台（Plugin Platform）**视角，核实 `web-vscode`、`dsh`、`cloudcli` 三款内置插件在**接入成本、配置管理、网络暴露、鉴权安全、扩展性与运行性能**上的真实短板。
2. 识别“平台已实现但未闭环消费”的存量能力，优先复用现有基础设施（YARP、`PluginPortManager`、`PluginAuthGatewayEvaluator`、`PluginOperationCoordinator`、`plugins/_runtime`）。
3. 给出低耦合、可分期落地、可自动验收、可灰度回退的平台优化方案与必要契约。

### 1.2 非目标（Non-Goals，遵循 YAGNI）
- **不**将 LWT 插件平台改造成通用多容器编排器（不做 K8s Pod / Docker-in-Docker 调度）。
- **不**强迫所有插件改写为 Node.js 或桥接模式；保持 `Resident` / `OneShot` / `Serverless` / `Wasm` 四种执行原型正交独立。
- **不**在网关层引入重型 HTML/JS AST 解析器去强行改写第三方 SPA 静态资源（高复杂度且极易破坏打包产物）；优先依赖 `subpath_proxy` 的 Header/Cookie/Location 改写与上游自身子路径/独立端口能力。
- **不**在本阶段修改任何业务源码。

### 1.3 约束（Constraints）
- 后端目标为 **.NET 10 Native AOT**（Alpine Linux ELF），禁止引入依赖动态反射/运行时代码生成的三方库；所有契约需兼容 `System.Text.Json` 源生成。
- 前端为**纯原生 ESM（Vanilla JS + Vue 3 CDN/ESM，零构建打包）**，新增 UI 能力必须零构建直出。
- 严格遵守凭据隔离与脱敏红线：密钥禁止落入 `plugin.json`、前端回显、URL 查询参数或 Git 仓库。

---

## 2. 现状核实：事实、推断与待验证项

### 2.1 已核实的代码事实（Verified Facts）

#### A. 三款内置插件的共性与分化
| 维度 | `web-vscode` (`coderaft`) | `dsh` (DeepSeek Harness) | `cloudcli` |
| :--- | :--- | :--- | :--- |
| **运行形态** | `Resident` + `Bash` (`hooks/boot.sh`) → Node Bridge → 子进程 | `Resident` + `Bash` (`hooks/boot.sh`) → Node Bridge → 子进程 | `Resident` + `Bash` (`hooks/boot.sh`) → Node Bridge → 子进程 |
| **Bridge 端口** | `18083` (`allocatedPort`) | `18081` (`allocatedPort`) | `18085` (`allocatedPort`) |
| **工作台数据面端口** | `18087`（硬编码在 `config.js`，**裸绑 `0.0.0.0`**） | `18082`（硬编码在 `plugin.json` `customPort` 与 `config.js`） | `18086`（硬编码在 `config.js`，**裸绑 `0.0.0.0`**） |
| **Ingress 传输模式** | `http_reverse_proxy`（仅反代 Bridge） | `subpath_proxy` + `entry.bootstrapPath: "/entry"` | `http_reverse_proxy`（仅反代 Bridge） |
| **共享库 `_runtime` 接入度** | 仅用 `boot.sh` / `config.js` / `runtime.js`；**手写 `http.createServer` 与 `authorized()`** | 全面接入 `server.js` / `supervisor.js` / `config.js` / `jobs.js` | 仅用 `boot.sh` / `config.js` / `runtime.js`；**手写 `http.createServer` 与 `authorized()`** |
| **配置与密钥接口契约** | `GET /config` → `{ ok, config }`；`bridgeTokenHeader = x-lwt-web-vscode-token` | `GET /config` → `{ config, secrets: { k: bool } }`；`x-lwt-dsh-token` | `GET /config` → `{ config, secrets: { ...config, kSet: bool } }`；`x-cloudcli-bridge-token` |
| **手写控制台 UI 体量** | `ui/index.html`（461 行） | `ui/index.html`（486 行） | `ui/index.html`（615 行） |
| **特殊跨插件行为** | `lib/claude-env.js:42` 硬编码跨目录读取 `../cloudcli/home/.claude/settings.json` | 生成 YAML profile patch 覆盖默认模型路由 | 将 `claude`/`codex` shim 写入 `/usr/local/sbin` 暴露给宿主终端 |

#### B. 平台层已核实的 7 个结构/逻辑/安全/性能缺陷

1. **[P0 安全] `PluginIngressMiddleware` 存在鉴权绕过缺陷，且与 Bridge `looksLikeJwt` 形成双层穿透**
   - **事实**：`PipelineExtensions.cs:84-89` 依次注册 `UseAuthentication()` → `UseAuthorization()` → `UseMiddleware<PluginIngressMiddleware>()`。在 `PluginIngressMiddleware.cs:489-505` 中，`platform_session` 与 `inherit` 分支判定为：
     ```csharp
     context.User?.Identity?.IsAuthenticated == true ||
     context.Request.Cookies.ContainsKey("lwt_token") ||
     context.Request.Headers.ContainsKey("Authorization")
     ```
     当客户端发送伪造或过期的 `Cookie: lwt_token=x` 或 `Authorization: Bearer aaaaa.bbbbb.ccccc` 时，`IsAuthenticated` 为 `false`，但后两个 `ContainsKey` 条件仍为 `true` 并直接放行。
   - **叠加风险**：下游 `plugins/_runtime/lib/server.js:74-76`（及 `web-vscode/lib/bridge.js:97`、`cloudcli/lib/bridge.js:98`）的 `looksLikeJwt()` 仅检查 `split('.').length === 3 && length > 40`，不校验签名。相比之下，`PluginAuthGatewayEvaluator.cs:32` 已明确采用 `IsAuthenticated` 且注释“原始字符串不能证明身份”，两套网关鉴权存在明显安全分裂。

2. **[P0 逻辑] 控制面与数据面无命名空间隔离，导致 `dsh` 控制按钮路由失配（502）**
   - **事实**：`plugins/dsh/plugin.json:24-138` 将 `Prefix /` 指向工作台端口 `127.0.0.1:18082`，仅将 `Exact /status` 与 `Exact /config` 指向 `allocatedPort`（Bridge）。但 `plugins/dsh/ui/index.html:271,429,437-441,495` 向 `/plugins/dsh/install`、`/start`、`/stop`、`/restart`、`/agent/run` 发起请求。这些路径均落入 `Prefix /` 被转发到未安装或未启动的 `127.0.0.1:18082`，直接返回 `502 Bad Gateway`。
   - **根因**：平台缺乏**控制面保留前缀**约定，导致同一插件同时存在控制面（Bridge）和数据面（工作台）时，开发者必须手动枚举每一条控制面 `Exact` 路由，极易遗漏或与上游自身路由（如上游也有 `/status`）冲突。

3. **[P1 能力断层] `extraPorts` 已在后端实现，但全生态零消费；端口硬编码导致改配即 502**
   - **事实**：后端已完成 `PluginExtraPortConfig`（`PluginExtraPortModels.cs`）、`PluginPortManager.AllocateExtraPorts`（`PluginPortManager.cs:42`）、`PluginStandardEnvBuilder.BuildExtraPortEnv`（`PluginStandardEnvBuilder.cs:29`）和 `{port:name}` 解析（`PluginGatewayRouteResolver.cs:246`）。但三款插件全部未使用：
     - `dsh` 在 `plugin.json` 写死 `127.0.0.1:18082`，若用户在控制台修改 `dshPort`，Ingress 仍指向 `18082` 造成 502；
     - `web-vscode`（`18087`）与 `cloudcli`（`18086`）直接绑定 `0.0.0.0` 暴露宿主机端口，脱离平台端口冲突检测与鉴权保护；
     - 前端 `PluginWebviewModal.js:71-80` 向下注入 `LWT_PLUGIN_ENV` 时未携带 `allocatedExtraPorts`。

4. **[P1 契约空转] `ConfigForm` / `ConfigSchema` 为死字段，导致每个插件重复造配置/密钥轮子**
   - **事实**：`PluginManifest` 定义了 `ConfigForm`（`PluginModels.cs:190`）与 `ConfigSchema`（`PluginModels.cs:203`），但全仓后端、前端零处引用。平台现有 KV 存储（`PluginManager.Storage.cs:90`）为无 Schema 明文 SQLite 表，无密钥隔离与掩码回显。因此三款插件被迫各自实现 `config.json` + `secrets.json` + 460~615 行手写配置表单 UI。

5. **[P1 性能] `GET /status` 高频轮询在 Node.js 主线程同步扫盘与同步派生子进程**
   - **事实**：三款插件的控制台页面每 5 秒轮询 `GET /status`（如 `dsh/ui/index.html:514`），每次请求均同步执行：
     - `runtime.dirSize(...)`（`plugins/_runtime/lib/runtime.js:155-173`）：同步递归 `fs.readdirSync` + `fs.statSync` 遍历整个 `node_modules`（数千至上万文件）；
     - `runtime.resolveNode()`（`runtime.js:63-75`）：同步 `spawnSync('sh', ['-c', 'command -v node'])` + `spawnSync(bin, ['--version'])`；
     - `cloudcli` 的 `describeAgents()`（`cloudcli/lib/bridge.js:139-164`）还对每个 agent 执行 `spawnSync` 探活版本。
     在单线程 Node.js 事件循环中，这会周期性阻塞同进程的健康探针（`liveness` 3s 超时）与并发 API 请求。

6. **[P1 路由/前端缺陷] `PluginUrlResolver` 漏判 `subpath_proxy`，`http_reverse_proxy` 与 YARP 双轨分裂**
   - **事实**：
     - `wwwroot/app/utils/pluginUrlResolver.js:44-48` 仅将 `transport.mode === 'http_reverse_proxy'` 视为独立 HTTP 网关，漏掉了 `subpath_proxy`，导致 `dsh` 类插件无法在卡片上展示正确的独立工作台入口。
     - `PluginIngressMiddleware.cs:565-633` 的 `ForwardHttpRequestAsync`（用于 `http_reverse_proxy`）手写 `HttpClient`，不支持 WebSocket 升级、不注入 `X-LWT-Internal-Secret`；且 `ResolveDestination`（552 行）对 `http://127.0.0.1:18082` 按 `:` 切分时会错误解析出 `host = "http"`。而同中间件内的 `subpath_proxy` 已采用 YARP `IHttpForwarder`（原生支持 WebSocket 升级、SSE 零缓冲、`X-LWT-*` 清洗与连接池复用）。
     - `IngressRewriteConfig.BodyRootRelative`（`PluginIngressModels.cs:108`）已写入契约，但在 `PluginSubpathProxyTransformer.cs` 中未实现。

7. **[P2 扩展性与耦合] 新增同类插件门槛高，且跨插件凭据传递缺乏受控机制**
   - **事实**：`PluginCreateModal.js` 仅提供单文件脚本模板；`PluginOperationCoordinator.cs` 仅面向一次性 `INativeCommandExecutor` 命令，无法直接承接常驻插件的在线安装任务；`web-vscode/lib/claude-env.js:42` 通过硬编码相对路径 `../cloudcli/home/.claude/settings.json` 读取另一插件的私密凭据目录。

### 2.2 推断（Inferences）
- **推断 1**：`web-vscode` 注释称“ingress 不转发 WebSocket 升级”（`web-vscode/lib/bridge.js:16`）应为 `subpath_proxy`（YARP）落地前的历史认知；YARP `IHttpForwarder` 本身具备转发 HTTP/1.1 WebSocket Upgrade 的能力，但 `coderaft` 前端是否硬编码了根绝对路径 `/` 资源（需要 `basePath` 参数或 `BodyRootRelative`）属于待实测项。
- **推断 2**：`cloudcli` 注释称“依赖 18080–18090 暴露端口”（`cloudcli/lib/config.js:32`），若 `cloudcli` 支持相对路径或子路径挂载，同样可迁入 `subpath_proxy` 收敛 `0.0.0.0` 攻击面；若其前端强依赖站点根 `/` 且无 `--base-path` 参数，则仍需保留独立端口（但端口应由 `extraPorts` 分配并受平台提示/引导）。

### 2.3 待验证项（Open Items to Verify before Implementation）
1. `coderaft`（`web-vscode`）与 `cloudcli` 在当前版本下是否支持 `--base-path` 或通过 YARP `subpath_proxy`（含 WebSocket Upgrade）正常加载全部静态资源与终端 WS。
2. 生产/开发环境中，除插件中心 UI 外，是否有外部自动化脚本（如工作流、MCP）依赖 `web-vscode` / `cloudcli` 原有的 `x-lwt-web-vscode-token` / `x-cloudcli-bridge-token` 头或根路径 `/status`。
3. `PluginIngressMiddleware` 中是否存在第三方非浏览器客户端仅带 `Authorization` 但不走平台 JWT 签发体系的 `platform_session` 路由（若存在应改标为 `secret_token`）。

---

## 3. 架构建模与缺陷可视化

### 3.1 C4 组件对比图：现状（As-Is）vs 目标态（To-Be）

```mermaid
flowchart LR
  subgraph AsIs["现状 As-Is（端口碎片化 / 双鉴权分裂 / 控制面数据面混杂）"]
    direction TB
    B1["Browser"] -->|"/plugins/dsh/* (假放行风险)"| IM1["PluginIngressMiddleware"]
    B1 -->|"裸直连 0.0.0.0:18087 / 18086"| SC1["coderaft / cloudcli Sidecar"]
    IM1 -->|"http_reverse_proxy (手写 HttpClient)"| BR1["Bridge (18083/18085)"]
    IM1 -->|"subpath_proxy (YARP, 硬编码 18082)"| DSH1["dsh Sidecar (18082)"]
    BR1 -.->|"跨卷硬编码读 ../cloudcli"| VOL1["其他插件卷"]
    BR1 -->|"同步 dirSize + spawnSync 阻塞"| LOOP1["Node EventLoop"]
  end

  subgraph ToBe["目标态 To-Be（统一 YARP 网关 / 控制面隔离 / 声明式配置 / extraPorts）"]
    direction TB
    B2["Browser"] -->|"/plugins/{id}/* (严格 JWT/ApiKey)"| IM2["PluginIngressMiddleware + 统一 Auth"]
    IM2 -->|"/_control/* → allocatedPort + InternalSecret"| BR2["Bridge (标准化 _runtime v2)"]
    IM2 -->|"/* → YARP subpath_proxy ({port:web}) + WS/SSE"| SC2["Sidecar (仅监听 127.0.0.1:{port:web})"]
    CFG["平台 Config/Secrets 服务 (ConfigSchema)"] <-->|"GET/PUT Config + 0600 Secrets"| BR2
    ENV["共享 Env Profile (只读授权注入)"] -->|"PluginStandardEnvBuilder"| BR2
  end
```

### 3.2 核心交互时序图：控制面隔离与数据面 YARP 子路径反代

```mermaid
sequenceDiagram
  autonumber
  actor User as 管理员浏览器
  participant Auth as UseAuthentication (JWT验签)
  participant Ing as PluginIngressMiddleware
  participant Yarp as PluginSubpathForwarder (YARP)
  participant Bridge as Plugin Bridge (127.0.0.1:{port})
  participant Sidecar as WebApp Sidecar (127.0.0.1:{port:web})

  Note over User,Sidecar: 场景 A：控制台执行安装/启停（走 /_control 保留前缀，永不与工作台路由冲突）
  User->>Auth: POST /plugins/dsh/_control/install (Cookie: lwt_token)
  Auth->>Ing: User.Identity.IsAuthenticated = true
  Ing->>Ing: 命中 /_control/* → 目标 allocatedPort，剥离 /_control
  Ing->>Yarp: ForwardAsync(stripPrefix=/plugins/dsh/_control, inject X-LWT-Internal-Secret)
  Yarp->>Bridge: POST /install (Header: X-LWT-Internal-Secret)
  Bridge->>Bridge: 验签 InternalSecret → 启动异步任务
  Bridge-->>User: 202 Accepted { jobId }

  Note over User,Sidecar: 场景 B：打开工作台（数据面 + Entry Bootstrap + WebSocket）
  User->>Auth: GET /plugins/dsh/ (Cookie: lwt_token)
  Auth->>Ing: Authenticated = true
  Ing->>Yarp: 命中 Prefix / → 目标 127.0.0.1:{port:web} (extraPorts)
  Yarp->>Sidecar: GET / (Preserve Host)
  Sidecar-->>Yarp: 401 Unauthorized (需一次性 launch token)
  Yarp->>Bridge: GET /entry (Header: X-LWT-Internal-Secret)
  Bridge-->>Yarp: 200 { url: "/?token=***" }
  Yarp-->>User: 303 See Other -> /plugins/dsh/?token=***
  User->>Yarp: GET /plugins/dsh/?token=*** & WS Upgrade
  Yarp->>Sidecar: 透传 HTTP + WebSocket 全双工帧
  Sidecar-->>User: Set-Cookie (Path 改写为 /plugins/dsh/) + 工作台就绪
```

### 3.3 托管式 Sidecar 插件状态机（State Machine）

```mermaid
stateDiagram-v2
  [*] --> Stopped
  Stopped --> BridgeStarting: 平台 Start (分配主端口 + extraPorts)
  BridgeStarting --> BridgeUnhealthy: Liveness /health 超时
  BridgeUnhealthy --> Stopped: Stop / 耗尽重试
  BridgeStarting --> Uninstalled: Bridge 就绪，检测到运行树缺失
  BridgeStarting --> SidecarStopped: Bridge 就绪，运行树已安装
  Uninstalled --> Installing: POST /_control/install
  Installing --> SidecarStopped: 安装成功 (触发缓存失效)
  Installing --> Uninstalled: 安装失败 / 中断
  SidecarStopped --> SidecarStarting: POST /_control/start (或 autoStart)
  SidecarStarting --> Ready: Sidecar 健康探针通过
  SidecarStarting --> Degraded: 启动超时 / 崩溃退避
  Ready --> Degraded: 运行时崩溃 (自动重启中)
  Degraded --> Ready: 自动恢复
  Ready --> SidecarStopped: POST /_control/stop
  Ready --> Stopped: 平台 Stop (级联 SIGTERM Sidecar)
```

### 3.4 Ingress 鉴权与路由分流判定表（Decision Table）

| 规则编号 | 请求路径 | `Security.Auth` | `User.IsAuthenticated` | 合法 `ApiKey` / `SecretToken` | 路由目标 | 裁决结果 |
| :---: | :--- | :--- | :---: | :---: | :--- | :--- |
| R1 | `/api/*` 或 `/app/*` | 任意 | — | — | `HostReservedRoutes` | 短路交宿主控制面/SPA |
| R2 | `/plugins/{id}/_control/*` | 强制 `platform_session` | `true` | — | `allocatedPort`（剥 `/_control`） | 注入 `X-LWT-Internal-Secret` 经 YARP 转发 |
| R3 | `/plugins/{id}/_control/*` | 强制 `platform_session` | `false` | 任意 | — | **401 拒绝**（禁止伪造 Cookie/Header 绕过） |
| R4 | `/plugins/{id}/*` | `platform_session` / `inherit` | `true` | — | 匹配路由（`{port}` 或 `{port:name}`） | 经 YARP 转发（含 WS/SSE） |
| R5 | `/plugins/{id}/*` | `platform_session` / `inherit` | `false` | `false` | — | **401 / Fallback**（移除 `ContainsKey` 漏洞） |
| R6 | `/plugins/{id}/*` | `secret_token` | 任意 | `true` | 匹配路由 | 放行转发 |
| R7 | `/plugins/{id}/*` | `none` | 任意 | 任意 | 匹配路由（如 `manifest.webmanifest`） | 放行转发（不注入内部敏感头） |

---

## 4. 可行性头脑风暴、设计模式选型与业界对比

### 4.1 业界主流方案借鉴对比

| 参考体系 | 解决的核心问题 | 可借鉴的轻量精华 | 应避免的过度设计（YAGNI） |
| :--- | :--- | :--- | :--- |
| **CasaOS / 1Panel / Umbrel App Manifest** | 声明式定义自托管 Web 应用的端口、配置表单与默认入口 | 用 JSON Schema 声明配置项与敏感字段，平台自动渲染配置表单 | 不照搬完整 Docker Compose 编排层 |
| **Kubernetes Gateway API + Downward API** | 路由与后端端口解耦、环境变量/Secret 向下投影 | 已有 `extraPorts` + `{port:name}` 机制；引入轻量 `envRefs` 只读引用共享配置 | 不做集群级 CRD/Controller 同步 |
| **YARP (Microsoft Reverse Proxy)** | 高性能 .NET AOT 兼容反向代理（HTTP/WS/SSE） | 平台已引入 `Yarp.ReverseProxy`，可直接统一 `http_reverse_proxy` 与 `subpath_proxy` | 无需额外引入 Nginx/Caddy 作为内置必选依赖 |
| **Backstage / Grafana Plugin SDK** | 控制面与插件 UI 协议标准化 | 统一 `/_control/*` 协议与前端通用表单组件，降低新插件 70% 样板代码 | 不引入重型微前端框架（保持纯 ESM 零构建） |

### 4.2 变化点与设计模式选型（收益 vs 复杂度评估）

| 变化点 | 候选设计模式 | 推荐选型 | 收益 | 复杂度与风险 |
| :--- | :--- | :--- | :--- | :--- |
| **Ingress 鉴权规则分裂** | Strategy（策略模式） | **复用并统一 `PluginAuthGatewayEvaluator`** | 消除 `PluginIngressMiddleware` 安全漏洞与双套鉴权代码 | 低；需回归 `secret_token` 与 `none` 路由单测 |
| **HTTP 代理双实现** | Adapter（适配器收口） | **统一收口到 YARP `PluginSubpathForwarder`** | `http_reverse_proxy` 自动获得 WS 升级、连接池复用与内部密钥注入 | 中低；需验证 `StripPrefix=false` 与旧 `sse` 路由兼容 |
| **控制面与数据面路由冲突** | Convention / Chain of Responsibility | **平台内置 `/_control/*` 保留子前缀**（可配置开关） | 彻底消灭手动枚举 `/status`/`/config`/`/install` 的 502 故障 | 极低；完全向后兼容既有路由 |
| **插件配置与密钥表单** | Schema-Driven UI + Strategy | **盘活 `ConfigSchema` + `x-secret` 注解 + 通用 `PluginConfigDrawer.js`** | 简单插件零手写配置 UI，复杂插件复用统一校验与 0600 存储 | 中；先支持常见 5 种字段类型（string/number/boolean/select/secret） |
| **Bridge 运行时状态采样** | Decorator / Cache-Aside（TTL + SWR） | **在 `_runtime/lib/runtime.js` 为 `dirSize` / `resolveNode` 加 60s TTL 异步缓存** | 彻底消除 5s 轮询对 Node 事件循环的阻塞 | 极低；安装/卸载动作主动清缓存即可保证一致性 |
| **新增同类插件成本** | Factory / Template Method | **`PluginCreateModal` 新增 `Managed Web-App` 脚手架模板 + `_runtime` v2 统一工厂** | 新增类似插件开发量从 ~1500 行降至 ~150 行 | 低；复用现有 `CreateOrUpdate` 多文件写入接口 |
| **跨插件凭据共享** | Mediator（受控共享 Env Profile） | **平台级只读 `SharedEnvProfiles` + `manifest.envRefs`** | 消除 `web-vscode` 跨目录偷窥 `../cloudcli` 的硬编码耦合 | 中；需在 Phase 3 按需落地，避免过早复杂化 |

> **显式否决的高复杂度方案**：
> - **否决“由宿主 C# 直接接管 Sidecar 子进程（取消 Node Bridge）”**：不同第三方应用（coderaft / dsh / cloudcli）在 npm 安装、YAML patch 生成、stdout launch-token 捕获、headless agent 封装上存在强领域逻辑；如果全部塞进 C# 宿主会严重污染平台通用性。保留轻量 Bridge（通过 `_runtime` 标准化）+ 平台提供正交基础设施，才符合高内聚、低耦合。
> - **否决“通用 HTML/JS 响应体全量重写（`BodyRootRelative`）”**：现代 Vite/Webpack 产物的动态 `import()`、Worker URL、WebSocket 拼接极易被正则重写破坏。建议在契约中明确标注 `BodyRootRelative` 为 `deprecated / unsupported`（或仅限显式 HTML `<base>` 注入），避免契约欺骗。

---

## 5. 推荐方案与核心契约设计

### 5.1 契约 1：`PluginManifest` 增量声明规范（兼容 Schema v3.1）

```json
{
  "manifestVersion": 3,
  "id": "example-workbench",
  "network": {
    "mode": "port",
    "port": 18081,
    "portEnv": "PORT",
    "portConflictPolicy": "avoid",
    "extraPorts": [
      { "name": "web", "port": 18082, "env": "WORKBENCH_PORT" }
    ]
  },
  "ingress": {
    "enabled": true,
    "scope": "standard",
    "controlPlane": {
      "enabled": true,
      "prefix": "/_control",
      "stripControlPrefix": true,
      "auth": "platform_session"
    },
    "routes": [
      {
        "name": "workbench-web",
        "match": { "path": "/", "pathType": "Prefix" },
        "target": {
          "type": "namedPort",
          "destination": "127.0.0.1:{port:web}",
          "stripPrefix": true,
          "upstreamHost": "preserve"
        },
        "transport": { "mode": "subpath_proxy", "bufferPolicy": "default" },
        "rewrite": { "cookiePath": true, "location": true },
        "security": { "auth": "platform_session" },
        "entry": { "enabled": true, "bootstrapPath": "/entry", "timeoutMs": 3000 }
      }
    ]
  },
  "configSchema": {
    "type": "object",
    "properties": {
      "appVersion": { "type": "string", "title": "应用版本", "default": "1.0.0" },
      "npmRegistry": { "type": "string", "title": "NPM 镜像源", "default": "https://registry.npmmirror.com" },
      "providerApiKey": { "type": "string", "title": "API Key", "x-secret": true, "x-restart-required": true },
      "autoStartApp": { "type": "boolean", "title": "随桥接自动启动", "default": true }
    }
  },
  "envRefs": ["ai-gateway-default"]
}
```

### 5.2 契约 2：标准化 Bridge 控制面 REST API（`/_runtime` v2）
所有托管式 Web-App 插件统一挂载在 `/plugins/{id}/_control/*`（平台剥离 `/_control` 后注入 `X-LWT-Internal-Secret` 转发至 Bridge）：

| 方法与路径 | 用途 | 响应契约（统一收口） |
| :--- | :--- | :--- |
| `GET /health` | 平台 Liveness/Readiness 探针（仅公开此路径） | `200 { ok: true, service, version, uptimeSeconds }` |
| `GET /status` | 聚合状态（缓存化，严禁阻塞事件循环） | `200 { ok: true, bridge, runtime, app, install, config }` |
| `GET /config` | 读取脱敏配置与密钥存在标志 | `200 { ok: true, config: {...}, secrets: { fieldName: boolean } }` |
| `PUT /config` | 原子更新配置与密钥（0600 落盘） | `200 { ok: true, restartTriggered: boolean, config, secrets }` |
| `POST /install` | 异步触发安装/升级任务 | `202 { ok: true, jobId }`（运行中返回 `409`） |
| `GET /install` / `GET /install/{id}` | 查询最新或指定安装任务状态 | `200 { ok: true, job: { id, state: "queued|running|succeeded|failed|interrupted", percent, step, log } }` |
| `POST /start` \| `/stop` \| `/restart` | Sidecar 进程生命周期控制 | `200 { ok: true, app }` |
| `GET /logs?lines=80` | 读取 Sidecar 环形日志尾 | `200 { ok: true, lines: string[] }` |
| `GET /entry`（可选） | 供平台 `PluginEntryBootstrapper` 索取一次性引导 URL | `200 { ok: true, url: "/?token=***" }`（仅接受 `X-LWT-Internal-Secret`） |

### 5.3 契约 3：平台统一配置端点（盘活 `ConfigSchema`）
- `GET /api/Plugins/{id}/Config`：读取声明了 `configSchema` 的插件配置（自动脱敏 `x-secret` 字段为 `***` / `isSet: true`）。
- `PUT /api/Plugins/{id}/Config`：按 `configSchema` 做类型与必填校验，分离写入 `$LWT_VOLUME_DIR/config.json` 与 `$LWT_VOLUME_DIR/secrets.json`（mode `0600`）；若包含 `x-restart-required` 变更，返回 `{ restartRecommended: true }` 或按参数触发平滑重启。

---

## 6. 分期实施路线图（Phased Rollout）

### Phase 0：高危安全与即时缺陷止血（低风险，优先落地）
1. **修复 `PluginIngressMiddleware.EvaluateSecurity` 鉴权漏洞**：移除 `Cookies.ContainsKey("lwt_token")` 与 `Headers.ContainsKey("Authorization")` 的无验签放行，统一信任 `UseAuthentication()` 产出的 `IsAuthenticated` 或 `ApiKeyService`。
2. **加固 `_runtime/lib/server.js` 鉴权**：废弃不安全的 `looksLikeJwt()`，优先强制校验 `X-LWT-Internal-Secret`（平台注入）或 `x-lwt-bridge-token`。
3. **修复 `dsh` 控制面路由缺失与 `PluginUrlResolver.js` 漏判 `subpath_proxy`**：
   - 在 `PluginIngressMiddleware` 与 `PluginGatewayRouteResolver` 中支持 `ingress.controlPlane`（默认前缀 `/_control`）；
   - 修复 `PluginUrlResolver.hasIndependentHttpGateway` 识别 `subpath_proxy`；
   - 修复 `PluginIngressMiddleware.ResolveDestination` 对带 `http://` 前缀的 URI 解析 Bug。
4. **清理未实现契约歧义**：明确 `IngressRewriteConfig.BodyRootRelative` 的状态（实现极简场景或标记废弃并移除误导文档）。

### Phase 1：统一代理底座、端口闭环与性能治理（高收益，中等改动）
1. **统一代理转发器**：将 `http_reverse_proxy` 收敛至 YARP `PluginSubpathForwarder`，确保所有 HTTP 插件原生获得 WebSocket 升级、SSE 零缓冲与 `X-LWT-Internal-Secret` 注入；优化 `ReactiveIngressRoutingTable` 预编译策略快照与路由索引，消除热路径 LINQ 分配。
2. **三款插件全面接入 `extraPorts` 与 `_runtime` v2**：
   - `dsh` 将 `18082` 改为 `extraPorts: [{ name: "web", port: 18082, env: "DSH_PORT" }]` + `{port:web}`，消除改端口即 502；
   - `web-vscode` 与 `cloudcli` 迁移至 `_runtime/lib/server.js` 与 `supervisor.js`，统一 `/_control/*` 与 `GET /config` 响应结构；验证通过 YARP `subpath_proxy`（含 WS）收敛 `0.0.0.0` 端口的可行性（对确实无法走子路径的上游，至少由 `extraPorts` 分配端口并在 `PluginWebviewModal` 下发 `allocatedExtraPorts`）。
3. **消除 `GET /status` 阻塞**：在 `_runtime/lib/runtime.js` 引入 `dirSize` 与 `resolveNode` 的 60s TTL 异步缓存（安装/卸载时主动失效），`cloudcli` 的 `agents.probeVersion` 同样改为异步缓存。

### Phase 2：声明式配置中心与脚手架提效（扩展性跃升）
1. **后端实现 `ConfigSchema` 校验与 `GET/PUT /api/Plugins/{id}/Config`**，统一管理 `config.json` 与 `secrets.json`（0600）。
2. **前端新增 `PluginConfigDrawer.js`**（纯 ESM 零构建，支持 string / number / boolean / select / secret 五类控件与保存后重启提示）。
3. **`PluginCreateModal.js` 新增“托管式 Web 工作台（Managed Web-App）”脚手架模板**，自动生成 `plugin.json`、`hooks/boot.sh`、`lib/bridge.js` 与最小控制面板。

### Phase 3：跨插件能力协同（按需演进）
1. **平台级 `SharedEnvProfiles`（只读环境配置集）**：管理 AI Gateway 等跨插件共享凭据（如 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`），插件通过 `manifest.envRefs` 声明依赖，由管理员在 UI 显式授权后经 `PluginStandardEnvBuilder` 注入。
2. 移除 `web-vscode/lib/claude-env.js` 对 `../cloudcli` 卷目录的硬编码跨卷读取。

---

## 7. 可测验收标准（Acceptance Criteria）

| 阶段 | 验收项 | 可自动化验证方式 |
| :---: | :--- | :--- |
| **Phase 0** | 伪造 Cookie/Authorization 无法穿透 Ingress | xUnit 集成测试：向 `/plugins/dsh/_control/status` 与 `/plugins/dsh/` 发送 `Cookie: lwt_token=fake.jwt.payload` 与 `Authorization: Bearer aaaaaaaaaaaaaaa.bbbbbbbbbbbbbbb.ccccccccccccccc`，断言返回 `401 Unauthorized`。 |
| **Phase 0** | `dsh` 全部控制动作（install/start/stop/restart）不再 502 | 集成测试 + 内置浏览器验收：未安装/停止状态下调用 `POST /plugins/dsh/_control/install` 与 `/start`，返回 `202` / `200` 而非 `502`；卡片正确显示“访问网页”入口。 |
| **Phase 1** | 端口避让下工作台仍可访问 | 预先占用 `18082` 启动 `dsh`，验证 `PluginPortManager` 自动分配避让端口（如 `18088`）、`DSH_PORT` 环境变量与 `{port:web}` 一致，且 `/plugins/dsh/` 返回 `200`。 |
| **Phase 1** | `GET /status` 延迟大幅下降且不阻塞 `/health` | 压测/单测：在含 5,000+ 文件的模拟 `node_modules` 下连续请求 20 次 `GET /status`，P95 延迟 `< 15ms`（缓存命中），并发 `/health` 延迟 `< 5ms`。 |
| **Phase 1** | `web-vscode` / `cloudcli` / `dsh` 控制面契约一致 | Node 契约测试套：三款插件通过同一套 `bridge-contract.test.cjs` 校验（`/health`、`/status`、`/config`、`/install`、鉴权拒绝）。 |
| **Phase 2** | 声明式 `ConfigSchema` 零代码生成配置抽屉 | 浏览器 E2E：加载仅含 `configSchema`（无自定义 `ui/index.html`）的示例插件，打开配置抽屉修改普通项与 `x-secret` 项，验证 `secrets.json` 权限为 `0600` 且 API/DOM 永不回显明文。 |
| **全阶段** | 安全门禁与 AOT 构建零回归 | `scripts/verify-fast.ps1` 与 `node .githooks/security-gate.cjs --full` 全绿；Native AOT 发布无反射裁剪告警。 |

---

## 8. 风险识别与回退方式（Rollback Plan）

| 风险点 | 影响 | 缓解与回退方式 |
| :--- | :--- | :--- |
| 收紧 `PluginIngressMiddleware` 鉴权后，部分旧脚本（仅带自定义 header 未走平台 JWT）被 401 拦截 | 自动化调用失败 | 上线前在日志中以 Warning 审计命中 `ContainsKey` 但 `IsAuthenticated=false` 的请求；提供紧急环境变量开关 `LWT_INGRESS_LEGACY_AUTH_FALLBACK=false`（默认关，极端情况可临时开启并限期下线）。 |
| `http_reverse_proxy` 统一迁入 YARP 后，个别旧插件依赖非标 Header 或特殊重试行为 | 局部插件反代异常 | 在 `PluginIngressMiddleware` 保留按配置回退到旧 `ForwardHttpRequestAsync` 的 feature flag（`LWT_INGRESS_UNIFIED_YARP=true`），异常时单变量切换回退；生产部署通过 `scripts/deploy-remote.ps1 -Mode Official -Rollback` 2~3 秒回滚镜像。 |
| `web-vscode` / `cloudcli` 迁入 `subpath_proxy` 后前端静态资源路径不兼容 | 工作台白屏或 WS 断连 | 分插件灰度验证：先切 `extraPorts` 消除硬编码，再单独验证 `subpath_proxy`；若上游自身不支持子路径，保持独立端口访问但由 `extraPorts` 托管并清晰标注安全提示。 |
| `dsh` / `web-vscode` / `cloudcli` 升级 `_runtime` v2 后历史 `config.json` 兼容 | 已有配置丢失 | `_runtime/lib/config.js` 保持向下兼容读取旧字段；生产发布前脚本自动快照数据卷，插件热更新可秒级回滚旧文件。 |
