# 03. 网络 Ingress、隐匿隧道与防探测规范

> **目标**：规范微服务的网络通信模式、宿主保留路由短路守卫、双轨命名空间（`standard` vs `stealth`）、双平面端口映射（控制面 vs 数据面）、RCU 无锁亚毫秒 Ingress 网关、HTTP/TLS 伪装隧道与防主动探测机制，打造高并发、高穿透力与防扫描安全网关。

---

## 1. 插件网络接入三种形态 (Schema v3.1)

LWT 平台提供三种正交的网络接入模式，以适应从纯本地 IPC 到外部穿透的差异化需求：

```mermaid
graph TD
    Client["外部客户端 / 浏览器"]

    subgraph "宿主 WebHost 网关 (端口 5270 / 5271 / 443)"
        R1["保留路由守卫 (HostReservedRoutes)"]
        Ingress["RCU 亚毫秒 Ingress 网关 (PluginIngressMiddleware)"]
    end

    subgraph "微服务双平面网络"
        PortSvc["形态 1: 本地端口模式 (:18080)<br/>TCP/UDP 直连或反向代理"]
        PathSvc["形态 2: Ingress 路径反代 (/plugins/{id}/)<br/>单 Web 端口全双工桥接"]
        UdsSvc["形态 3: UDS 零端口模式 (/run/lwt/sock)<br/>内核级零端口暴露"]
    end

    Client -->|访问 /api/*, /app/*| R1
    R1 -->|系统保留| HostApp["宿主核心系统 (PTY/终端/控制面)"]
    Client -->|访问 /plugins/* 或 /telemetry/*| Ingress
    Ingress -->|RCU 高速路由| PathSvc
    Ingress -->|伪装隧道| PortSvc
    Ingress -->|内核套接字| UdsSvc
```

### 1.1 形态 1：本地端口监听 (`mode: "port"`)
- **配置**：`"network": { "mode": "port", "port": 18080 }`
- **特点**：微服务绑定容器本地回环或任意接口端口。宿主提供自动端口碰撞检测，支持动态自愈端口迁移。
- **适用**：需要独立 TCP/UDP 客户端直连的协议（如 SOCKS5、DNS、MQTT）。

### 1.2 形态 2：Ingress 路径反代 (`mode: "path"`)
- **配置**：
  ```json
  "network": {
    "mode": "path",
    "port": 18000,
    "supportHttp": true,
    "ingress": {
      "path": "/plugins/my-service/",
      "scope": "standard",
      "stripPrefix": true
    }
  }
  ```
- **特点**：无需向宿主对外暴露多余的端口，所有流量全部借道宿主统一 HTTP(S) 端口（5270/5271/443），由 `PluginIngressMiddleware` 自动全双工透明反代。
- **适用**：HTTP REST API、单页 Web 仪表盘、GraphQL 服务。

### 1.3 形态 3：UDS 零端口模式 (`mode: "unix_socket"`)
- **配置**：
  ```json
  "network": {
    "mode": "unix_socket",
    "socketPath": "/app/data/plugins/{id}/run.sock"
  }
  ```
- **特点**：彻底消除网络端口分配冲突与端口扫描风险，基于 Linux 内核级 IPC 进行零端口数据交换，性能较 TCP Loopback 提升 15%~30%。
- **适用**：极高安全性要求、高并发内部 RPC 调用。

---

## 2. 双平面端口架构与动态自愈 (`Dual-Plane Port Model`)

在生产高密度容器中，微服务可能面临端口占用的风险。LWT 引入了**控制平面与数据平面分离的双平面端口架构**：

```mermaid
flowchart LR
    subgraph ControlPlane["控制平面 (Control Plane)"]
        CP1["端口: 18090 (默认)"]
        CP2["职责: 健康检查、指标上报、配置热重载"]
    end

    subgraph DataPlane["数据平面 (Data Plane)"]
        DP1["端口: 10801 ~ 10899 (动态自愈)"]
        DP2["环境变量注入: LWT_HOST_PORT"]
        DP3["职责: SOCKS5 代理、高吞吐数据流、REST 服务"]
    end
```

### 2.1 端口自愈检测机制
1. **静态首选**：微服务在 `plugin.json` 中声明首选端口（如 `18080`）。
2. **冲突检测**：`PluginManager` 在启动微服务前，探测本地 TCP/UDP 端口占用状态（`Socket.Bind` 探测）。
3. **动态自愈迁移**：若首选端口被系统或第三方进程占用，平台自动在安全自治段（如 `10801-10899`）分配空闲端口，并通过环境变量 `LWT_HOST_PORT` 注入给子进程。
4. **服务自适应**：子进程在启动时优先读取 `os.Getenv("LWT_HOST_PORT")`，若存在则绑定该分配端口，彻底消除端口冲突导致进程无法拉起的隐患。

---

## 3. RCU 亚毫秒内存路由表与 Ingress 转发

为了支撑每秒数万次的 Ingress 请求且零锁竞争，宿主 `PluginIngressMiddleware` 采用了 **RCU (Read-Copy-Update)** 内存无锁路由表模型：

```csharp
// 内存原子只读快照，查询操作为零锁（Sub-1ms）
private static volatile ImmutableDictionary<string, IngressRouteEntry> _routes 
    = ImmutableDictionary<string, IngressRouteEntry>.Empty;

public static void RegisterRoute(string pathPrefix, IngressRouteEntry entry)
{
    // 写时复制 (Copy-On-Write)
    ImmutableInterlocked.Update(ref _routes, current => current.SetItem(pathPrefix, entry));
}
```

- **读路径（99.99%）**：直接并发无锁读取不可变哈希表，路由查找耗时低于 `0.02ms`。
- **写路径（插件上下线）**：原子 CAS 更新快照，平滑无感，不造成任何正在进行的 HTTP 请求停顿或重试。

---

## 4. 子路径反代传输 (`transport.mode: "subpath_proxy"`)

浏览器把插件当作宿主同源下的 `/plugins/{id}/...` 访问，而上游 Web 应用只认识自己的根路径 `/`。`subpath_proxy` 把这段路径差值收敛为**一次声明式配置**：剥前缀、`Host` 策略与响应头改写全部由平台在转发链路内完成，插件作者不再需要自建 nginx、私有 bridge 反代或申请第二个对外端口。

### 4.1 适用条件：上游必须是相对路径应用

判定标准只有一条：**上游页面与脚本中不存在写死的站点根相对 URL**。

| 上游路径形态 | 典型写法 | 能否直接使用 `subpath_proxy` |
| :--- | :--- | :--- |
| 相对基址 | `<base href="./">` | ✅ 可直接使用 |
| 相对请求 | `fetch("api/x")`、`new URL("ws", document.baseURI)` | ✅ 可直接使用 |
| 写死站点根 | `fetch("/api/x")`、`src="/assets/app.js"` | ❌ 不可用：需响应体根相对路径改写，当前未实现（`BodyRootRelative` 仅占位） |

反例：若上游把 `/api`、`/assets` 硬编码进 HTML/JS，浏览器会把请求打到宿主根路径，平台既无法剥前缀也无法改写响应体，此类应用只能退回「独立端口 + iframe」形态，不能靠本 transport 补救。

### 4.2 manifest 声明

```json
"ingress": {
  "enabled": true,
  "scope": "standard",
  "routes": [{
    "name": "app",
    "match": { "path": "/", "pathType": "Prefix" },
    "target": {
      "type": "allocatedPort",
      "destination": "127.0.0.1:{port}",
      "stripPrefix": true,
      "upstreamHost": "preserve"
    },
    "transport": { "mode": "subpath_proxy", "bufferPolicy": "default" },
    "rewrite": { "cookiePath": true, "location": true },
    "security": { "auth": "platform_session" },
    "fallback": {}
  }]
}
```

- `transport.mode: "subpath_proxy"` 是该传输的唯一入口标识；未声明此 mode 的旧清单行为完全不变。
- `rewrite` 缺省全关：`cookiePath` 控制 `Set-Cookie` 的 `Path` 改写，`location` 控制 3xx 跳转前缀化。
- 子路径反代**始终**按中间件仲裁出的生效路径剥离前缀，`target.stripPrefix` 对该 transport 不产生额外效果。生效路径由 `scope` 决定：`standard` 是 `/plugins/{id}/...`，`stealth` 是插件声明的全局路径；`match.aliases` 也是独立的生效路径。
- `target.type` 决定端口来源，见 §4.3。
- **不要省略 `fallback` 块**：源生成反序列化器会把缺失的引用类型属性写成 `null`，模型虽已在读取时兜底为空配置，但显式写 `"fallback": {}` 是最安全的模板。

### 4.2b 入口引导（`entry`）：上游用一次性令牌保护首页时

有些上游工作台（实测 `dsh`）只接受带**一次性引导令牌**的首页请求：令牌每进程随机生成、不可配置、不可关闭，且只出现在子进程 stdout 的一行里。平台透明转发时浏览器永远拿不到令牌，裸访问 `/plugins/{id}/` 会永久 401。

平台为此提供可选契约：

```jsonc
"entry": {
  "enabled": true,           // 缺省 false，老清单行为不变
  "bootstrapPath": "/entry", // 相对插件分配端口（即控制面）
  "timeoutMs": 3000
}
```

工作方式：

1. 平台转发到挂载根，上游返回 **401**；
2. 平台向插件控制面 `GET http://127.0.0.1:<分配端口><bootstrapPath>`，带 `X-LWT-Internal-Secret`；
3. 插件返回 `{ "ok": true, "url": "/?token=…" }`；
4. 平台以 **303** 重定向到 `<挂载前缀>/?token=…`；
5. 上游自己用令牌换会话 Cookie，再 303 回 `./`（平台保留裸相对地址，浏览器按已挂载目录解析）。

约束（平台已实现，插件无需关心）：

| 约束 | 原因 |
| :--- | :--- |
| 只引导挂载根、只 GET | 其他路径的 401 是真实接口鉴权结果 |
| 请求已带 `token` 时不再引导 | 防无限重定向环 |
| 目标与当前请求相同则不重定向 | 第二道防环 |
| 控制面未实现 / 超时 / 格式非法 → 放行原始 401 | 平台故障不得伪装成鉴权失败 |

> **`bootstrapPath` 必须留在鉴权内**（不要加入 `publicPaths`）：它返回的令牌就是该上游的唯一凭据。

### 4.3 `target.type` 端口来源与 `upstreamHost` 判定表

反代目标端口有三种来源，由 `target.type` 与 `destination` 语法选择：

| 端口来源 | `destination` 写法 | 端口从哪来 | 适用场景 |
| :--- | :--- | :--- | :--- |
| 平台分配（默认） | `127.0.0.1:{port}` | 平台分配给本插件的端口 | 插件本身就是被反代的服务 |
| 写死固定端口 | `127.0.0.1:18082`（`type: customPort`） | 插件自己声明的固定端口 | 数据面端口固定且无需平台避让 |
| **具名内部端口** | `127.0.0.1:{port:dshweb}` | 清单 `network.extraPorts` 声明 + 平台端口池分配 | **推荐**：插件拉起的子进程监听另一个端口，且不希望写死端口号 |

`customPort` 的两个行为要点：

1. **不依赖平台分配的端口**。因此插件即使未分配端口（例如桥接尚未进入 Running），路由依然可用；此时中间件的端口守卫不会拦截该路由。
2. **`{port}` 仍可展开**。写成 `127.0.0.1:{port}` 时展开为分配端口；写成固定端口时原样使用。若两者都拿不到可用端口，解析器返回 `unknown_port` 并显式 502，绝不静默打回插件自身端口。

#### 具名内部端口（`network.extraPorts`，推荐）

当插件的真实数据面是它拉起的**子进程**（而不是插件进程本身），用具名端口表达，避免写死数字：

```jsonc
"network": {
  "mode": "port",
  "port": 18081,
  "portEnv": "PORT",
  "portConflictPolicy": "avoid",
  "extraPorts": [
    { "name": "dshweb", "port": 18082 }   // port 只是期望值，被占用时按 avoid 避让
  ]
},
"ingress": {
  "routes": [{
    "name": "dsh-web",
    "match": { "path": "/", "pathType": "Prefix" },
    "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port:dshweb}", "stripPrefix": true, "upstreamHost": "preserve" },
    "transport": { "mode": "subpath_proxy" },
    "rewrite": { "cookiePath": true, "location": true }
  }]
}
```

平台行为：

1. 与主端口**共用同一个端口池**分配，因此不会与任何插件（含自己）撞车；`avoid` 时自动避让，`strict` 时直接失败。
2. **全有或全无**：任一声明端口分配失败，本次已分配的整组端口立即释放，插件不会半启动。
3. 实际端口注入环境变量：默认 `PORT_<NAME 大写>`，可用 `env` 字段改名；另提供稳定别名 `LWT_PLUGIN_PORT_<NAME 大写>`。插件应读取该环境变量监听，而不是相信清单里的期望值。
4. Ingress 的 `{port:名称}` 在转发时展开为**平台实际分配值**；名称大小写不敏感。
5. 未分配同名端口时保持占位符原样，解析器显式 `unknown_port` 502——绝不静默回落到插件主端口（那会把数据面流量打到控制面）。

> **判断准则**：端口**可能被避让或需要可配置** → 用具名端口；端口**天然固定且不参与避让** → 用 `customPort`。两者都优于在插件代码里硬编码端口监听。

> 典型用例：`plugins/dsh` 的桥接监听 `18081`（控制面），dsh web 子进程监听 `18082`（数据面）。清单声明 `customPort` + `127.0.0.1:18082`，浏览器访问 `/plugins/dsh/` 直接落到 dsh web，不需要插件自己写反向代理。

`upstreamHost` 判定：

| 上游应用特征 | 判定依据 | 推荐值 |
| :--- | :--- | :--- |
| 校验 `Host` 是否在白名单（trusted-host 栅栏） | 非白名单 `Host` 直接 403 | `preserve` |
| 把会话 cookie 绑定到请求 authority | cookie 内记录签发时的 `Host:Port`，Host 变化即 401 | `preserve` |
| 一般 SPA / REST API / 静态站点 | 不读取 `Host` | `loopback`（默认） |

- `loopback`（默认）：平台把 `Host` 覆盖为上游目标 authority（如 `127.0.0.1:18088`），上游看到的是稳定的回环地址。
- `preserve`：浏览器原始 `Host` 原样透传给上游。**只要上游校验 `Host`，或把 cookie 绑定到请求 authority，就必须使用 `preserve`**，否则表现为 401/403 或登录态无法复用。启用 `preserve` 时，上游的 trusted-host 白名单必须包含浏览器实际访问的 authority。

### 4.4 五条反向代理契约的落实位置

| # | 契约 | 平台行为 |
| :--- | :--- | :--- |
| 1 | 保留浏览器 `Host` | `upstreamHost: "preserve"` 时原样透传；`loopback` 时覆盖为目标 authority |
| 2 | 剥离挂载前缀 | `/plugins/{id}/api/x` → `/api/x`；仅当前缀恰为 `/plugins/{id}` 或以 `/plugins/{id}/` 起始时剥离，避免误伤 `/plugins/{id}2` 等同级前缀 |
| 3 | 转发 WebSocket Upgrade | 经 YARP `IHttpForwarder` 原生处理 101，与普通 HTTP 共用同一条路由 |
| 4 | 改写 `Set-Cookie` 的 `Path` | 仅把恰好为 `Path=/` 的属性改写为 `Path=/plugins/{id}/`；已嵌套路径与 `HttpOnly`、`SameSite`、`Expires` 等属性逐字节保留 |
| 5 | 前缀化 `Location` | 根相对跳转 `/app` → `/plugins/{id}/app`；同 authority 的绝对 URI 前缀化其 PathAndQuery；协议相对、跨 authority 或无法判定的相对跳转直接移除该头 |

上述契约由平台在 Ingress 转发桥内统一完成（[`PluginSubpathProxyTransformer.cs`](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathProxyTransformer.cs) 负责剥前缀、Host 策略与响应头改写，[`PluginSubpathForwarder.cs`](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs) 负责 YARP 转发与失败归一），插件侧**不需要**再套一层 nginx、自写 bridge 反代或额外声明 `duplex_stream` 路由。转发前，客户端伪造的全部 `X-LWT-*` 头会被无条件剔除，再由平台注入可信 `X-LWT-Internal-Secret`，插件可据此区分平台流量与外部伪造流量。

### 4.5 已知边界（明确不支持）

- **解析器与中间件同口径**：策略解析器复用中间件的 `ResolveEffectivePaths` 与仲裁胜出的 `MatchedPath`，因此 `scope: "stealth"` 的全局路径、`match.aliases` 的别名路径都会正确解析为剥前缀基准；两条规则不再各自推断。
- **`match.headers` 不参与解析**：子路径反代只按生效路径匹配（`Prefix` / `Exact`），请求头条件由中间件在仲裁阶段使用，解析器不再重复判断。
- **策略解析失败显式 502，绝不静默回退**：胜出路由已是 `subpath_proxy`，但插件未声明 Ingress、端口未分配或无匹配路由时，平台返回 502 与 JSON 错误体，**不会**落回普通反代——否则会静默丢失剥前缀与改写语义。
- **非 http(s) 目标降级**：`target.destination` 的 scheme 仅接受 `http://` / `https://`；`ftp://`、`ws://`、`file://` 等一律降级为 `http://127.0.0.1:{port}`，未写 scheme 时补全为 `http://`。
- **`rewrite.bodyRootRelative` 为保留字段**：当前无实现，写死根相对路径的上游不能靠它补救。
- **默认 100 秒空闲超时**：YARP 的 `ActivityTimeout` 默认为 100s，完全空闲（无任何字节）的 SSE 长连接会被取消；需要更长空闲窗口的插件必须自行发送心跳注释帧。
- **响应已开始写出时跳过改写**：响应不缓冲（`AllowResponseBuffering = false`），SSE 与流式响应逐块透传；一旦头部已提交，`Set-Cookie` / `Location` 不再改写。
- **裸相对 `Location` 原样保留**：形如 `.`、`./`、`next`、`../x` 的裸相对跳转由浏览器以当前（已挂载）目录为基址解析，本身就是正确的；删除它会让页面停在原处（dsh 的启动令牌交换返回 `Location: ./`）。绝对 URI 若 authority 与目标不符则移除该头。

### 4.6 与 `http_reverse_proxy` 的差异

| 维度 | `http_reverse_proxy` | `subpath_proxy` |
| :--- | :--- | :--- |
| 前缀剥离 | 无剥离保证（`stripPrefix` 仅在部分分支生效） | 总是剥离中间件仲裁出的生效路径（standard / stealth / alias） |
| WebSocket | 不支持 Upgrade 升级 | 原生转发 101，HTTP 与 WS 共用同一路由 |
| 响应改写 | 不改写任何响应头或响应体 | 可按声明改写 `Set-Cookie` 的 `Path` 与 `Location` |

---

## 5. 宿主系统保留路由绝对短路守卫 (`HostReservedRoutes`)

宿主系统的控制面与管理视图（如终端 WebTTY、REST API、登录与静态页面）具有最高系统优先级。微服务**绝对禁止声明或侵占宿主保留路径**。

### 5.1 核心保留路由清单
在 [`src/LinuxWebTool.WebHost/Features/Plugins/Ingress/HostReservedRoutes.cs`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Plugins/Ingress/HostReservedRoutes.cs) 中严格定义了系统保留前缀：

```csharp
public static class HostReservedRoutes
{
    private static readonly string[] ReservedExactRoutes = {
        "/", "/health", "/terminal", "/login", "/favicon.ico", "/robots.txt"
    };

    private static readonly string[] ReservedPrefixes = {
        "/api/", "/app/", "/assets/", "/terminal/", "/swagger/", "/hangfire/"
    };

    public static bool IsHostReserved(string path) { ... }
}
```

### 5.2 绝对短路拦截机制
在 `PluginIngressMiddleware` 处理任何插件请求之前，首先调用 `HostReservedRoutes.IsHostReserved(path)`。一旦判定为保留路由，**中间件立即短路退出（`await _next(context); return;`）**，将控制权归还宿主 ASP.NET Core 核心路由管线，确保平台核心稳定性 100% 免疫插件干扰。

---

## 6. 双轨命名空间隔离 (Dual-Track Namespacing)

为同时兼顾“统一插件管理规范”与“反探测隐匿伪装”的双重诉求，LWT 提出并落地了**双轨制命名空间**：

| 命名空间类型 | 声明配置 (`scope`) | 挂载路径规范 | 核心设计目的与适用场景 |
| :--- | :--- | :--- | :--- |
| **标准命名空间 (Standard)** | `"scope": "standard"` (默认) | `/plugins/{plugin-id}/*` | 绝大多数业务插件、Web 仪表盘、开放 API。统一前缀，杜绝插件间路径碰撞。 |
| **隐匿命名空间 (Stealth)** | `"scope": "stealth"` | 自定义混淆别名（如 `/telemetry/metrics`） | 安全代理、抗扫描伪装隧道、高安全穿透中继。消除 `/plugins/` 特征前缀。 |

### 6.1 优先级消歧评分仲裁算法 (Precedence Score Algorithm)
当多个插件的 Ingress 路由发生交叠时，宿主采用优先级消歧评分算法仲裁：

```csharp
private static int CalculatePrecedenceScore(string routePattern, string scope)
{
    int score = 0;
    // 1. 隐匿命名空间具备更高防御特异性
    if (scope == "stealth") score += 500;
    
    // 2. 路由结构精确度评分
    if (!routePattern.Contains('*')) score += 1000;          // 精确匹配
    else score += 100 + routePattern.Length;                 // 最长前缀匹配

    return score;
}
```

---

## 7. HTTP/TLS 伪装隧道与防主动探测规范 (Anti-Active Probing)

### 7.1 传统 SOCKS5 的致命缺陷
裸露在外的 SOCKS5 端口极易遭受威胁情报扫描器与 GFW 的**主动探测（Active Probing）**：
- 扫描器向目标端口发送随机握手字节包；
- 传统的 SOCKS5 服务会立即回传 `0x05 0xFF`（不支持认证）或直接断开连接；
- 扫描器据此 100% 确认该端口为代理服务，数分钟内实施封锁。

### 7.2 平台级 HTTP/TLS 伪装全双工架构
在 `socks5-proxy` 与宿主 Ingress 之间，采用 **HTTP/TLS + WebSocket 伪装全双工封装**：

```mermaid
sequenceDiagram
    autonumber
    participant Scanner as 外部探测扫描器 / 爬虫
    participant Client as 合法客户端 (Clash/Surge)
    participant Host as 宿主 Ingress (:5271/443)
    participant SocksSvc as SOCKS5 伪装引擎 (:18080)

    Note over Scanner,Host: 场景 A：非法主动探测与未授权请求
    Scanner->>Host: GET /telemetry/metrics (HTTP/1.1 无凭据)
    Host->>SocksSvc: Ingress 透传
    SocksSvc->>SocksSvc: 校验 Sec-WebSocket-Protocol 与 Token: 失败！
    SocksSvc-->>Scanner: 200 OK (伪装成真实系统遥测指标 HTML)
    Note over Scanner: 探测器判定为普通 Web 页面，消除代理特征！

    Note over Client,SocksSvc: 场景 B：合法双协议握手穿透
    Client->>Host: WSS /telemetry/metrics + Sec-WebSocket-Protocol: lwt-token.<TOKEN>
    Host->>SocksSvc: WebSocket 升级协商
    SocksSvc->>SocksSvc: 校验 Token: 成功通过！
    SocksSvc-->>Client: 101 Switching Protocols
    Note over Client,SocksSvc: 建立全双工透明字节管道，承载 RFC 1928 SOCKS5 / HTTP CONNECT
```

### 7.3 核心实现规范要点
1. **子协议鉴权**：客户端通过 `Sec-WebSocket-Protocol: lwt-token.<TOKEN>` 或 HTTP 自定义 Header 传递身份凭据，杜绝在 URL Query 中明文暴露。
2. **主动探测免疫（Active Probing Immunity）**：对于非法请求，必须返回合法的 200 OK 静态页面或指标 JSON，**严禁返回 403 Forbidden、400 Bad Request 或粗暴断开 TCP 连接**。

---

## 8. 主流客户端导出配置范式 (RFC 5737 脱敏示例)

插件 Webview 应提供一键生成主流客户端配置片段的能力，以下为严格脱敏示例模版（遵循 AGENTS.md 凭据规范）：

### 8.1 Clash Meta (Mihomo) 配置片段
```yaml
proxies:
  - name: "LWT-Camouflage-Node"
    type: socks5
    server: "192.0.2.1"          # 统一使用 RFC 5737 示例地址或占位符
    port: 5271
    tls: false
    skip-cert-verify: true
    network: ws
    ws-opts:
      path: "/telemetry/metrics" # 混淆别名
      headers:
        Host: "192.0.2.1"
        Sec-WebSocket-Protocol: "lwt-token.lwt_live_test_token_abcdef123456"
```

### 8.2 v2rayN / Xray 客户端配置 (VLESS / SOCKS over WS)
```json
{
  "protocol": "socks",
  "settings": {
    "servers": [{ "address": "192.0.2.1", "port": 5271 }]
  },
  "streamSettings": {
    "network": "ws",
    "wsSettings": {
      "path": "/telemetry/metrics",
      "headers": {
        "Sec-WebSocket-Protocol": "lwt-token.lwt_live_test_token_abcdef123456"
      }
    }
  }
}
```

### 8.3 wstunnel 命令行中继转发
```bash
wstunnel client --ws-header "Sec-WebSocket-Protocol: lwt-token.lwt_live_test_token_abcdef123456" \
  --to socks5://127.0.0.1:1080 ws://192.0.2.1:5271/telemetry/metrics
```
