# 远程转码直连播放（Remote Direct Playback）架构与工程实施方案

> **文档定位**：针对 LinuxWebTool（LWT）现有文件远程转码播放功能与 `plugins/remote-transcode` 插件，评估并设计「本地供源 → 远端转码 → 客户端直连远端播放地址（免一层 LWT 中转拉取）」的扩展方案。
> **核心方法论**：基于**有限状态机（FSM）**与**适配器 + 策略模式（Adapter + Strategy Pattern）**，结合软件工程全流程（需求与可行性、基础设施与业界调研、领域与架构设计、接口契约、安全与网络穿透、测试与验收门禁、灰度与回滚），提供可直接落地的工程蓝图。
> **适用范围**：`src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs`、`src/LinuxWebTool.WebHost/Features/Transcode/`、`plugins/remote-transcode/worker.py` 及前端 `wwwroot/app/components/preview/videoHlsClient.js`、`RemoteTranscodeConfigCard.js`。

---

## 1. 背景、痛点与方案可行性评估

### 1.1 现状数据流瓶颈（3-Hop 中转链路）

当前 LWT 远程转码播放采用**「LWT 中心代理中转（Proxy Relay）」**架构：
1. **Hop 1（供源）**：LWT 通过 `ResourceTicketService` 签发 `mode=windowed` 短时票据，远端 `worker.py` 调用 FFmpeg 通过 HTTP Range `206` 从 LWT 拉取原始视频文件。
2. **Hop 2（回拉）**：远端 `worker.py` 生成 HLS `index.m3u8` 与 `seg_XXXXX.ts` 后，LWT 的 `VideoHlsStreamService` 再次通过 HTTP 将播放列表和每个分片拉回 LWT 内存缓存（`MaxRemoteSegmentCacheBytes = 64 MB`）并重写分片 URL。
3. **Hop 3（下发）**：浏览器客户端（`hls.js` / Safari 原生 HLS）向 LWT 请求重写后的播放列表和分片。

**核心痛点**：
- **双倍带宽与 I/O 消耗**：LWT 节点既承担源文件上行出站，又承担转码后分片的下行入站与再次出站，在 NAS/软路由/低带宽 VPS 场景下极易打满 NIC 或产生高尾延迟。
- **额外内存与延迟开销**：LWT 需维护 64MB 分片缓存、执行 m3u8 正则重写与流转发，增加首帧启动（TTFF）与 Seek 抖动。

### 1.2 扩展方案评估：远端直连播放（Direct Playback）

**核心思想**：**控制面（Control Plane）与媒体面（Media Plane）分离**。
- **控制面**：仍由 LWT 统一鉴权、签发供源票据、创建/替换/销毁远端转码会话。
- **媒体面**：远端 `worker.py` 在创建 HLS 会话时，额外签发一个**会话级、只读、短时效的播放票据（Playback Ticket）**，返回可直接供浏览器访问的 `directPlaylistUrl`；浏览器跳过 LWT，直接从远端转码节点拉取 `.m3u8` 与 `.ts`/`.m4s` 分片。

| 评估维度 | 现有 Proxy Relay 模式 | 新增 Direct Playback 模式 | 综合结论 |
| :--- | :--- | :--- | :--- |
| **LWT 带宽消耗** | 源文件出站 + 转码流进站 + 转码流出站（3x 流量） | 仅源文件出站（1x 流量），节省 **~66% 媒体面流量** | **收益显著**，尤其适合高码率/多路并发 |
| **首帧与 Seek 延迟** | 经 LWT 二次转发与缓存 | 浏览器直连转码节点，减少 1 跳 RTT 与拷贝 | **TTFF 与 Seek 抖动明显降低** |
| **网络可达性要求** | 仅需 LWT 能连 Worker | 需**浏览器能直连 Worker**（LAN / EasyTier / 公网域名） | **存在边界条件**，必须支持探测与自动回退 |
| **浏览器安全约束** | 同源请求，无 CORS/Mixed Content 问题 | 跨域需 **CORS**；HTTPS 页面访问 HTTP Worker 会触发 **Mixed Content 拦截** | 需前置策略判定 + 运行时自动降级为 Proxy |
| **鉴权安全性** | 依赖 LWT 会话 Cookie/JWT，不暴露 Worker Secret | 绝不可向浏览器暴露 `LWT_INTERNAL_SECRET`，必须使用**会话级只读 HMAC Playback Ticket** | 安全可控，权限最小化 |

> **可行性结论**：**高度可行，推荐作为可选/自适应加速通道（`auto` / `direct` / `proxy` 三模式）平滑扩展**，保留现有 `proxy` 作为零感知兜底回退，确保 100% 向后兼容。

---

## 2. 本地基础设施与第三方库适配性调研

### 2.1 LWT 现有基础设施复用清单

| 基础设施组件 | 现有位置 | 复用方式 | 扩展点 |
| :--- | :--- | :--- | :--- |
| **窗口化资源票据** | `ResourceTicketService.cs` + `ResourceTicketMiddleware.cs` | 直接复用 `mode=windowed`（TTL 600s）供远端 FFmpeg HTTP Range `206` 拉取源文件 | 无需改动；后续可扩展支持 EasyTier 内网直连 `sourceBaseUrl` |
| **HLS 流控服务** | `VideoHlsStreamService.cs` | 复用现有远程配置热加载、会话生命周期与本地回退机制 | 抽象 `IMediaDeliveryStrategy` 与 `IRemoteTranscodeAdapter`，解耦「会话创建」与「播放路由」 |
| **远端转码插件** | `plugins/remote-transcode/worker.py` | 零第三方依赖（Python 3 标准库 + FFmpeg），兼容 Termux ARM64 / Linux Docker | 新增 HMAC Playback Ticket 签发校验、CORS 响应头与 `OPTIONS` 预检、分片 `Cache-Control` 优化 |
| **前端 HLS 播放器** | `wwwroot/app/components/preview/videoHlsClient.js` + `vendor/hls.min.js` | 复用 Safari 原生 HLS 与桌面端 `hls.min.js` 懒加载 | 在 `hls.js` 中配置 `xhrSetup` / 故障监听，支持直连失败时无缝热切至 Proxy URL |
| **远程纳管与组网** | `RemoteHostStore` + EasyTier / FRP / Caddy | 复用 `AutoSetup` 一键部署；利用 EasyTier 虚拟内网或 Caddy HTTPS 反代解决直连可达性与 Mixed Content | 在 `RemoteConfig` 中新增 `publicBaseUrl`（浏览器可达地址）与 `playbackMode` |

### 2.2 第三方库与业界主流方案对比

| 业界方案 | 核心机制 | 对 LWT 的借鉴价值 | 适配性结论 |
| :--- | :--- | :--- | :--- |
| **Jellyfin / Plex 动态 HLS + Direct/Relay** | 客户端先向主控请求 PlaybackInfo，服务端根据网络/解码能力返回直连流地址或中转地址 | **控制面/媒体面分离** + **客户端能力协商（PlaybackInfo）** | **核心借鉴**：在 `GET /api/Files/HlsSession` 响应中同时返回 `directPlaylistUrl`、`proxyPlaylistUrl` 与 `routingDecision` |
| **UnicornTranscoder / rffmpeg** | 将转码计算卸载到独立 Worker 节点，通过 HTTP/NFS 共享源并由 Worker 直接吐流 | Worker 无状态化、会话隔离、独立健康检查 | **部分借鉴**：LWT 已有轻量 `worker.py`，无需引入重型 Go/Node 集群框架 |
| **Cloudflare Stream / AWS CloudFront Signed URL** | 媒体直连采用短时效 HMAC 签名 URL（绑定 `sessionId` + `exp`），边缘节点无状态验签，零 DB 查询 | **HMAC-SHA256 Playback Token** + `CORS` + `immutable` 分片缓存 | **直接采用**：Python 标准库 `hmac` + `hashlib` 即可零依赖实现，兼容 Native AOT 与 Termux |
| **前端播放库 (`hls.js` vs `video.js` vs `dash.js`)** | LWT 已内置 `vendor/hls.min.js`（415 KB，零构建按需加载） | `hls.js` 原生支持跨域 CORS、细粒度 `ErrorTypes.NETWORK_ERROR` 捕获与低延迟分片加载 | **直接复用 `vendor/hls.min.js`**，不引入额外前端重型依赖 |

---

## 3. 总体架构与设计模式（状态机 + 适配器策略模式）

### 3.1 系统分层与数据流拓扑（控制面与媒体面分离）

```mermaid
flowchart LR
    subgraph Client["浏览器客户端 (Vue ESM + hls.js / Safari)"]
        UI["VideoPlayerPane"]
        Router["PlaybackRouteFSM<br/>(直连探测/自动回退状态机)"]
    end

    subgraph LWT["LWT 主节点 (C# .NET 10 Native AOT)"]
        API["Files/Transcode API<br/>(控制面统一入口)"]
        Ticket["ResourceTicketService<br/>(windowed 供源票据)"]
        Strategy["Delivery & Routing Strategy<br/>(策略选择器)"]
        Adapter["IRemoteTranscodeAdapter<br/>(远端节点适配器)"]
        Proxy["ProxyRelayFallback<br/>(兼容中转兜底)"]
    end

    subgraph Worker["远端转码节点 (plugins/remote-transcode / 异构节点)"]
        WAPI["HTTP Server + CORS + HMAC验签"]
        FF["FFmpeg (MediaCodec/VAAPI/NVENC/libx264)"]
        HLS["HLS 分片存储 (.m3u8 / .ts / .m4s)"]
    end

    UI --> Router
    Router -->|"1. 控制面: 创建会话"| API
    API --> Ticket
    API --> Strategy
    Strategy --> Adapter
    Adapter -->|"2. POST /v1/hls/sessions<br/>(携带 source_url + playback_mode)"| WAPI
    WAPI -->|"3. HTTP Range 206 拉取源文件"| Ticket
    WAPI --> FF --> HLS
    WAPI -->|"4. 返回 sessionId + directPlaylistUrl<br/>(含 HMAC Playback Ticket)"| Adapter
    Adapter -->|"5. 返回 PlaybackDescriptor<br/>(directUrl + proxyUrl)"| Router
    Router ==>|"6a. [优先] 媒体面直连 (CORS + Ticket)<br/>省去 LWT 中转"| WAPI
    Router -.->|"6b. [降级] 失败自动回退 Proxy"| Proxy
    Proxy -.->|"中转拉取"| WAPI
```

### 3.2 核心设计模式：适配器 + 策略模式（类图）

为了使系统不仅支持当前的 `plugins/remote-transcode`（`worker.py`），还能平滑扩展其他供源方式（HTTP Pull / 共享挂载 / 预推缓存）与异构转码后端（Jellyfin / 自定义 FFmpeg Worker / 本地 FFmpeg），采用 **Strategy（策略模式） + Adapter（适配器模式）** 解耦三个变化维度：

```mermaid
classDiagram
    class TranscodePlaybackOrchestrator {
        -ISourceDeliveryStrategy sourceStrategy
        -IRemoteTranscodeAdapter workerAdapter
        -IPlaybackRoutingStrategy routingStrategy
        +StartSessionAsync(req) PlaybackDescriptor
        +SeekSessionAsync(req) PlaybackDescriptor
        +CloseSessionAsync(sid) void
    }

    class ISourceDeliveryStrategy {
        <<interface>>
        +CanHandle(ctx) bool
        +BuildSourceDescriptorAsync(ctx) SourceDescriptor
    }
    class SignedHttpRangeSourceStrategy {
        +BuildSourceDescriptorAsync(ctx) SourceDescriptor
    }
    class SharedMountSourceStrategy {
        +BuildSourceDescriptorAsync(ctx) SourceDescriptor
    }

    class IRemoteTranscodeAdapter {
        <<interface>>
        +ProbeCapabilitiesAsync() WorkerCapabilities
        +CreateHlsSessionAsync(source, opts) RemoteSessionResult
        +DeleteHlsSessionAsync(sid) void
        +BuildDirectPlaylistUrl(sid, ticket) string
    }
    class LwtPythonWorkerAdapter {
        +CreateHlsSessionAsync(source, opts) RemoteSessionResult
    }
    class LocalFfmpegAdapter {
        +CreateHlsSessionAsync(source, opts) RemoteSessionResult
    }

    class IPlaybackRoutingStrategy {
        <<interface>>
        +Decide(clientCtx, workerCaps, cfg) RoutingPlan
    }
    class AutoDirectWithFallbackStrategy {
        +Decide(...) RoutingPlan
    }
    class ForceDirectStrategy {
        +Decide(...) RoutingPlan
    }
    class ForceProxyStrategy {
        +Decide(...) RoutingPlan
    }

    TranscodePlaybackOrchestrator --> ISourceDeliveryStrategy
    TranscodePlaybackOrchestrator --> IRemoteTranscodeAdapter
    TranscodePlaybackOrchestrator --> IPlaybackRoutingStrategy

    ISourceDeliveryStrategy <|.. SignedHttpRangeSourceStrategy
    ISourceDeliveryStrategy <|.. SharedMountSourceStrategy
    IRemoteTranscodeAdapter <|.. LwtPythonWorkerAdapter
    IRemoteTranscodeAdapter <|.. LocalFfmpegAdapter
    IPlaybackRoutingStrategy <|.. AutoDirectWithFallbackStrategy
    IPlaybackRoutingStrategy <|.. ForceDirectStrategy
    IPlaybackRoutingStrategy <|.. ForceProxyStrategy
```

**模式职责边界**：
1. **`ISourceDeliveryStrategy`（供源策略）**：决定如何把本地文件交给远端转码节点。默认实现 `SignedHttpRangeSourceStrategy`（复用 `ResourceTicketService` 签发 `windowed` 票据）；未来可扩展 `SharedMountSourceStrategy`（同机/NFS/SMB 零拷贝路径映射）。
2. **`IRemoteTranscodeAdapter`（转码引擎适配器）**：屏蔽不同转码后端的协议差异。`LwtPythonWorkerAdapter` 对接 `plugins/remote-transcode/worker.py`；`LocalFfmpegAdapter` 作为本地兜底。
3. **`IPlaybackRoutingStrategy`（播放路由策略）**：结合客户端协议（HTTP vs HTTPS Mixed Content 检测）、配置的 `playbackMode`（`auto` / `direct` / `proxy`）以及 Worker 是否配置了 `publicBaseUrl` 与 `directPlayback` 能力，决策首选播放地址与回退链路。

### 3.3 有限状态机（FSM）：会话与播放路由降级状态机

前后端协同维护清晰的有限状态机，彻底杜绝无限重试与状态漂移：

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> CreatingSession : 请求播放 / Seek
    CreatingSession --> DirectProbing : 返回 directPlaylistUrl 且模式为 auto/direct
    CreatingSession --> ProxyPlaying : 模式为 proxy 或 MixedContent 不兼容
    CreatingSession --> LocalFallback : 远端创建失败/超时

    DirectProbing --> DirectPlaying : 首段 m3u8 + ts 200 OK (CORS 通过)
    DirectProbing --> ProxyPlaying : CORS 拒绝 / 不可达 / 首段超时 (<= 4s) [auto模式]
    DirectProbing --> Failed : 不可达 [force_direct模式]

    DirectPlaying --> Seeking : 用户拖动进度条 (replace=oldSid)
    DirectPlaying --> ProxyPlaying : 连续网络错误 >= 2 次 [auto降级]
    DirectPlaying --> Closed : 关闭播放器 (DELETE session)

    ProxyPlaying --> Seeking : 用户拖动进度条 (replace=oldSid)
    ProxyPlaying --> LocalFallback : 远端会话崩溃且允许本地兜底
    ProxyPlaying --> Closed : 关闭播放器

    Seeking --> CreatingSession : 创建新会话并原子替换旧会话
    LocalFallback --> Closed : 关闭播放器
    Failed --> [*]
    Closed --> [*]
```

### 3.4 端到端时序图（直连成功 + 自动降级）

```mermaid
sequenceDiagram
    autonumber
    participant Browser as 浏览器 (hls.js)
    participant LWT as LWT 后端 (C#)
    participant Worker as 远端 Worker (worker.py)

    Browser->>LWT: GET /api/Files/HlsSession?path=...&playbackMode=auto
    LWT->>LWT: 策略评估 (HTTPS/HTTP 协议兼容 + publicBaseUrl 检查)
    LWT->>LWT: 签发 windowed Source Ticket (TTL=600s)
    LWT->>Worker: POST /v1/hls/sessions (source_url, issue_playback_ticket=true)
    Worker->>LWT: GET /api/Files/Download?ticket=... (HTTP Range 206)
    LWT-->>Worker: 206 Partial Content (原始媒体流)
    Worker->>Worker: FFmpeg 转码生成首段 + 签发 HMAC Playback Ticket
    Worker-->>LWT: 201 Created { id, playlistUrl, playbackTicket, ticketExpiresAt }
    LWT-->>Browser: 200 OK { sessionId, route: "direct", directPlaylistUrl, proxyPlaylistUrl }

    alt 远端直连探测成功 (主路径)
        Browser->>Worker: GET /v1/hls/sessions/{id}/playlist.m3u8?pt=<HMAC> (Origin: LWT)
        Worker-->>Browser: 200 OK + Access-Control-Allow-Origin + m3u8 (含 ?pt=<HMAC> 分片相对路径)
        Browser->>Worker: GET /v1/hls/sessions/{id}/segments/seg_00000.ts?pt=<HMAC>
        Worker-->>Browser: 200 OK (直连媒体流，零 LWT 中转)
    else 直连失败 (CORS / 防火墙 / 超时 <= 4s)
        Browser->>Browser: FSM 触发降级 DirectProbing -> ProxyPlaying
        Browser->>LWT: GET proxyPlaylistUrl (同源兜底)
        LWT->>Worker: 代理拉取并转发
        LWT-->>Browser: 200 OK (无感降级播放)
    end
```

---

## 4. 详细接口契约与安全设计

### 4.1 Worker 协议扩展（`protocolVersion: 1` 向后兼容）

1. **能力声明（`GET /v1/capabilities`）**：
   新增字段：
   ```json
   {
     "directPlayback": {
       "supported": true,
       "corsEnabled": true,
       "ticketScheme": "hmac-sha256-v1"
     }
   }
   ```
2. **会话创建（`POST /v1/hls/sessions`）**：
   - 请求新增可选字段：`"issue_playback_ticket": true`、`"playback_ticket_ttl": 1800`（默认 1800 秒，上限 7200 秒）。
   - 响应新增字段：
     ```json
     {
       "ok": true,
       "id": "hls_a1b2c3",
       "playlistUrl": "/v1/hls/sessions/hls_a1b2c3/playlist.m3u8",
       "playbackTicket": "<base64url(payload)>.<base64url(hmac_sha256)>",
       "playbackTicketExpiresAt": 1798435200
     }
     ```
3. **无状态 HMAC Playback Ticket 规范**：
   - **载荷**：`sid=<session_id>&exp=<unix_ts>&scope=hls_read`
   - **签名**：`HMAC-SHA256(key=LWT_INTERNAL_SECRET, msg=payload)`（常量时间比较 `hmac.compare_digest`）。
   - **最小权限原则**：携带 `?pt=<ticket>` 的请求**仅允许**访问 `GET /v1/hls/sessions/{sid}/playlist.m3u8` 与 `GET /v1/hls/sessions/{sid}/segments/{file}`，且强制校验路径中的 `{sid}` 与票据内 `sid` 完全一致；**严禁**用于创建/删除会话、提交 MP4 任务或查询能力。
   - **m3u8 分片自动带票**：当客户端通过 `?pt=<ticket>` 请求 `playlist.m3u8` 时，Worker 在返回 m3u8 文本时将分片行 `segments/seg_00000.ts` 自动附加 `?pt=<ticket>`（或由前端 `hls.js` 的 `xhrSetup` 统一注入），**优先推荐 Worker 端重写 m3u8 附加 `?pt=`**，以同时完美兼容 iOS Safari 原生 `<video>` 标签（原生 HLS 无法自定义请求头）。

### 4.2 CORS 与 Mixed Content 安全边界

- **CORS 白名单（Worker 侧）**：
  - 新增配置项 `corsAllowOrigins`（默认自动继承 `allowHosts` 推导出的 `http(s)://<host>`，支持显式配置）。
  - 对 `OPTIONS` 预检与 `GET` 播放响应返回：
    - `Access-Control-Allow-Origin: <matched_origin>`
    - `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`
    - `Access-Control-Allow-Headers: Range`
    - `Access-Control-Expose-Headers: Content-Length, Content-Range`
    - `Vary: Origin`
  - 分片响应（`.ts`/`.m4s`）附加 `Cache-Control: private, max-age=3600, immutable`；`playlist.m3u8` 保持 `Cache-Control: no-store`。
- **Mixed Content 防护（策略层前置拦截）**：
  - 若浏览器当前页面为 `https://`，而 Worker 的 `publicBaseUrl` 为 `http://`（非 `localhost`/`127.0.0.1`），现代浏览器会直接阻断混合内容请求。
  - `AutoDirectWithFallbackStrategy` 在服务端/前端前置检测该组合，直接决策走 `proxy` 模式并在诊断面板提示「HTTPS 页面下需为远端 Worker 配置 HTTPS 域名（如 Caddy 反代）方可启用直连」，避免无意义的 4 秒探测超时。

### 4.3 LWT 后端配置与 API 扩展

- **`RemoteTranscodeConfig`（持久化至 `<DataDir>/remote-transcode-config.json`）新增字段**：
  - `publicBaseUrl`（string，可选）：浏览器可达的远端 Worker 基地址（例如 `http://192.0.2.77:18120` 或 `https://transcode.example.com`）；留空时默认复用 `workerUrl`。
  - `playbackMode`（enum）：`auto`（默认，优先直连失败自动回退代理）| `direct`（强制直连）| `proxy`（强制 LWT 中转）。
- **`GET /api/Files/HlsSession` 响应扩展**（保持原有 `playlistUrl` 字段向后兼容）：
  ```json
  {
    "sessionId": "...",
    "playlistUrl": "/api/Files/Hls/.../index.m3u8",
    "directPlaylistUrl": "http://192.0.2.77:18120/v1/hls/sessions/.../playlist.m3u8?pt=...",
    "proxyPlaylistUrl": "/api/Files/Hls/.../index.m3u8",
    "playbackRoute": "direct",
    "fallbackReason": ""
  }
  ```

---

## 5. 软件工程全流程实施计划

### 5.1 分阶段里程碑（Phased Delivery）

| 阶段 | 目标与交付物 | 涉及模块 | 风险与兜底 |
| :--- | :--- | :--- | :--- |
| **Phase 1: Worker 协议与安全底座** | `worker.py` 实现 HMAC Playback Ticket 签发/验签、m3u8 `?pt=` 注入、CORS 白名单与 `OPTIONS` 预检；补齐 `tests/test_worker.py` 单测 | `plugins/remote-transcode/worker.py`<br>`plugins/remote-transcode/plugin.json` | 协议完全向后兼容，旧客户端不传 `issue_playback_ticket` 行为零变化 |
| **Phase 2: LWT 后端策略与适配器重构** | 抽离 `ISourceDeliveryStrategy` / `IRemoteTranscodeAdapter` / `IPlaybackRoutingStrategy`；扩展 `RemoteConfig`（`publicBaseUrl`、`playbackMode`）与 `HlsSession` 响应 | `VideoHlsStreamService.cs`<br>`TranscodeController.cs`<br>`EndpointsMapper.g.cs` | 严格遵循 Native AOT 无反射规范（`JsonNode.ParseAsync`） |
| **Phase 3: 前端 FSM 与配置 UI** | `videoHlsClient.js` 实现直连探测与自动回退状态机（4s 探测阈值）；`RemoteTranscodeConfigCard.js` 新增直连地址与播放模式配置；播放器诊断浮层展示当前链路（`Direct` / `Proxy`） | `videoHlsClient.js`<br>`RemoteTranscodeConfigCard.js`<br>`videoMediaDiagnostics.js` | 遵循 `frontend-gate.cjs` 与 `config.js` 行数红线 |
| **Phase 4: 门禁固化与跨机真机验收** | 扩展 `scripts/check-remote-transcode-gates.mjs` 静态门禁；在 Dev/ProdForDev + 异构节点完成全链路验收 | `scripts/check-remote-transcode-gates.mjs`<br>`scripts/acceptance-cases.json` | 支持一键切换 `playbackMode=proxy` 秒级回滚 |

### 5.2 测试与验收矩阵（Verification & Gates）

1. **单元测试（Python + C#）**：
   - Ticket 验签：合法放行、过期拒绝（401）、篡改拒绝（401）、跨 Session ID 越权拒绝（403）、尝试调用控制面 API 拒绝（403）。
   - CORS 预检：命中白名单 Origin 返回精确头；非白名单 Origin 不返回 `Access-Control-Allow-Origin`。
   - 路由策略：验证 `auto`/`direct`/`proxy` 与 HTTPS→HTTP Mixed Content 自动降级逻辑。
2. **静态门禁**：
   - `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`
   - `node scripts/check-remote-transcode-gates.mjs`
   - `python3 -B -m unittest discover -s plugins/remote-transcode/tests`
3. **真机与浏览器验收（Chrome DevTools / Playwright）**：
   - **直连命中验证**：打开 DevTools Network，确认 `.m3u8` 与 `.ts` 请求直接发往 `publicBaseUrl`，LWT 节点无 `/api/Files/Hls/...` 分片流量。
   - **故障自动降级验证**：在 `auto` 模式下故意将 `publicBaseUrl` 设为不可达端口，确认播放器在 ≤4s 内无感回退至 `proxyPlaylistUrl` 并正常出画，无未捕获 `pageerror`。
   - **Seek 与关闭清理验证**：拖动进度条触发 `replace=oldSid`，确认旧会话被回收、新直连会话秒级出画。

### 5.3 可观测性与灰度回滚

- **可观测性**：在 `videoMediaDiagnostics.js`（播放器诊断面板）中展示：`传输路径（远端直连 / LWT 代理 / 本地转码）`、`首段耗时（TTFF）`、`降级原因（如有）`；LWT 服务端日志严格脱敏（禁止打印 `?pt=` 与 `?ticket=` 明文）。
- **灰度与秒级回滚**：
  - 默认配置 `playbackMode = "proxy"`（或新配置默认 `auto`），用户可在设置页一键切换，无需重启容器。
  - 若升级后出现异常，通过 `hot-update-bundle.mjs` 或 `-SelfUpdateRollback` 2 秒内回滚。
