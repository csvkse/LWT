# 远程转码下一代深度优化架构方案（GPU 零拷贝缩放、多节点算力调度、自适应缓冲与热点缓存）

> **文档定位**：在已完成「2-Hop 远端直连播放」「6 维正交配置矩阵」「动态能力探测与防抖动」「`1+2+4` / `2+4` 递增切片」「CMAF `fMP4` 生产级封装」的基础上，系统性挖掘剩余 **5 大深水区优化空间**，彻底突破 4K60/4K120 重负载片源的算力与起播瓶颈。
> **核心方法论**：采用**策略模式（Strategy）**、**适配器模式（Adapter）**、**责任链/调度器模式（Scheduler）**与**有限状态机（FSM）**，结合软件工程全流程、本地基础设施调研与业界主流方案。

---

## 1. 现状天花板与剩余 5 大深水区瓶颈

基于 `pfd70 ↔ S8` 在 4K 120fps HEVC 与 4K 60fps VP9 片源上的真机实测，现有架构的剩余瓶颈已收敛至以下 **5 个方向**：

| 编号 | 优化方向 | 当前瓶颈 | 预期收益 | 优先级 |
| :--- | :--- | :--- | :--- | :---: |
| **O1** | **GPU 硬件缩放管线（Vulkan / `libplacebo`）** | S8 已具备 `vulkan` / `opencl` / `libplacebo` 能力，但 4K→1080p 缩放仍走 CPU `fast_bilinear`，存在「MediaCodec → CPU 内存拷贝 → 缩放 → MediaCodec」带宽瓶颈 | 4K60 VP9 转码倍率从 `1.4x` 提升至 **`2.0x+`**，大幅降低 S8 CPU 占用与发热 | **P0** |
| **O2** | **消除 `h264_mediacodec` 双进程 `pipe` 开销** | 目前 `h264_mediacodec` 固定走 `编码进程 -> pipe:1 -> mux 进程` 双进程拷贝，增加 IPC 延迟与首片抖动 | 首片耗时再降 **150~300ms**，减少 50% 进程数与内存拷贝 | **P0** |
| **O3** | **自适应起播缓冲门控（Adaptive Cushion）** | 4K60 VP9 前 4 秒产出速率卡在 `1.0x` 临界点，1 片即播易在 2s/4s 交界卡顿 | 按实测 `speed` 动态决定起播缓冲水位，**根治 1.0x 临界片源起播卡顿** | **P1** |
| **O4** | **多节点算力池调度（Worker Pool）** | 目前仅支持单一 `workerUrl`；当 S8 发热（`draining=true`）或遇到 4K120fps 重负载时无法自动分流至 `R7FN` / 其他算力节点 | 多路并发扩容 + 温控自动迁移 + 4K120fps 路由至高算力节点 | **P1** |
| **O5** | **热点分片 LRU 缓存 + 下一集预热（Prewarm）** | 关闭播放器即删除分片，重复观看 AMV/MV 每次重新转码；切下一集冷启动 | 热点视频二次打开 **<100ms 瞬开**；播放列表切集 **0 等待** | **P2** |

---

## 2. 本地基础设施与业界主流方案调研

### 2.1 本地基础设施复用能力

| 本地资产 | 实测可用能力 | 对应优化支撑 |
| :--- | :--- | :--- |
| **S8 FFmpeg 9.1 (`10.126.1.22`)** | `/v1/capabilities` 已实测支持 `hwaccels: ["opencl", "mediacodec", "vulkan"]` 与 `filterSupport.libplacebo: true` | **直接支撑 O1（GPU 缩放/色调映射）**，无需重编 FFmpeg |
| **多纳管主机（`RemoteHostStore`）** | 已有 `S8 (10.126.1.22)`、`R7FN (10.126.1.77)`、`pfd70 (10.126.1.70)`，且 `AutoSetup` 已打通一键部署 | **直接支撑 O4（多节点 Worker Pool）**，零额外运维底座 |
| **Worker 电池/温控探针** | `worker.py` 已内置 `battery()` 返回 `percentage`、`temperature`、`draining` | **直接作为 O4 调度器的健康权重与自动摘流信号** |
| **LWT 持久化卷与 `VideoPlaylistCore`** | 已有播放列表队列与 `sourceKey` 稳定指纹 | **直接支撑 O5（LRU 缓存键 + 下一集预热触发器）** |

### 2.2 业界主流方案借鉴

| 业界方案 | 核心实践 | 本方案借鉴落地 |
| :--- | :--- | :--- |
| **Jellyfin Tone-Mapping & GPU Scale** | 优先 `libplacebo` / `scale_vulkan` / `scale_vaapi` 在 GPU 显存内完成缩放与 HDR 色调映射，失败自动回退 CPU | 抽象 `IScaleFilterAdapter`，启动时 1s 试编探测 `libplacebo` / `vulkan` 可用性，失败自动回退 `fast_bilinear` |
| **Netflix / YouTube ABR & Startup Cushion** | 依据实时吞吐率动态调整起播缓冲阈值（Buffer-Based Rate Control），吞吐不足时自动建议/切换低分辨率 | `IStartupCushionPolicy` 按 `speed` 分档决策起播缓冲与降档建议 |
| **Livepeer / UnicornTranscoder Worker Pool** | 主控维护多转码节点注册表，按节点算力标签、负载、温控状态路由会话 | `IWorkerPoolScheduler` 支持主/备多节点配置与 `draining` 自动切流 |

---

## 3. 架构设计：策略 + 适配器 + 调度器与有限状态机

### 3.1 设计模式类图

```mermaid
classDiagram
    class NextGenTranscodeOrchestrator {
        -IWorkerPoolScheduler poolScheduler
        -ISegmentCacheAdapter cacheAdapter
        -IStartupCushionPolicy cushionPolicy
        +StartOrReuseAsync(req) PlaybackDescriptor
        +PrewarmNextAsync(nextReq) void
    }

    class IWorkerPoolScheduler {
        <<interface>>
        +SelectNode(probe, tuning, nodes) WorkerNode
    }
    class ComplexityAndThermalScheduler {
        +SelectNode(...) WorkerNode
    }

    class IScaleFilterAdapter {
        <<interface>>
        +BuildScaleFilter(w, h, caps) string
    }
    class VulkanLibplaceboScaleAdapter
    class CpuFastBilinearScaleAdapter

    class IStartupCushionPolicy {
        <<interface>>
        +EvaluateCushion(speed, is4K) CushionPlan
    }
    class SpeedAwareCushionPolicy

    class ISegmentCacheAdapter {
        <<interface>>
        +TryGetCachedPlaylist(cacheKey) CachedSession
        +PromoteToLru(session, maxBytes) void
    }
    class DiskLruSegmentCacheAdapter

    NextGenTranscodeOrchestrator --> IWorkerPoolScheduler
    NextGenTranscodeOrchestrator --> ISegmentCacheAdapter
    NextGenTranscodeOrchestrator --> IStartupCushionPolicy
    IWorkerPoolScheduler <|.. ComplexityAndThermalScheduler
    IScaleFilterAdapter <|.. VulkanLibplaceboScaleAdapter
    IScaleFilterAdapter <|.. CpuFastBilinearScaleAdapter
    IStartupCushionPolicy <|.. SpeedAwareCushionPolicy
    ISegmentCacheAdapter <|.. DiskLruSegmentCacheAdapter
```

### 3.2 多节点调度与自适应缓冲有限状态机（FSM）

```mermaid
stateDiagram-v2
    [*] --> CacheLookup : 收到播放请求 (sourceKey + tuningHash)
    CacheLookup --> CacheHitPlay : 命中 LRU 热点缓存 (<100ms 瞬开)
    CacheLookup --> NodeSelecting : 缓存未命中

    NodeSelecting --> RemoteTranscoding : 调度器选中健康节点 (非 draining + 算力匹配)
    NodeSelecting --> LocalFallback : 全部远端节点离线/过热

    RemoteTranscoding --> CushionEvaluating : 首片就绪，读取实测 speed
    CushionEvaluating --> PlayingSmooth : speed >= 1.8x (立即播放)
    CushionEvaluating --> CushionBuffering : 1.0x <= speed < 1.8x (微等 2 片安全垫)
    CushionEvaluating --> SuggestDowngrade : speed < 1.0x (提示降档 720p 或延长缓冲)

    CushionBuffering --> PlayingSmooth : 缓冲 >= 4s，启动播放
    SuggestDowngrade --> PlayingSmooth : 用户继续或自动降档后播放

    PlayingSmooth --> PrewarmingNext : 剩余时长 <= 15s (后台预热下一集首片)
    PlayingSmooth --> CachePromoting : 播放结束/关闭 (热点片源晋升 LRU 缓存)
    CacheHitPlay --> [*]
    CachePromoting --> [*]
    LocalFallback --> [*]
```

### 3.3 多节点调度 + 热点缓存 + 下一集预热时序图

```mermaid
sequenceDiagram
    autonumber
    participant Client as 浏览器 (VideoPlayerPane)
    participant LWT as LWT 调度中枢 (C#)
    participant Cache as LRU 分片缓存
    participant W1 as 节点 1 (S8 MediaCodec)
    participant W2 as 节点 2 (R7FN / 备用节点)

    Client->>LWT: GET /api/Files/Hls/Session (4K60 VP9)
    LWT->>Cache: 查询 cacheKey = hash(file + mtime + tuning)
    alt 命中热点缓存
        Cache-->>LWT: 返回已落盘 m3u8 + 分片
        LWT-->>Client: 200 OK (<100ms 瞬开，零转码)
    else 未命中缓存
        LWT->>LWT: Scheduler 评估节点状态 (W1 draining? 负载? 4K 算力?)
        alt W1 过热/满载 (draining=true)
            LWT->>W2: 路由至备用节点 W2 转码
            W2-->>Client: 2-Hop 直连播放
        else W1 健康
            LWT->>W1: 路由至 S8 (尝试 GPU libplacebo 缩放 + 单进程直出)
            W1-->>Client: 2-Hop 直连播放
        end
    end

    Note over Client,LWT: 当前视频播放至最后 15 秒
    Client->>LWT: POST /api/Files/Hls/Prewarm (nextFilePath)
    LWT->>W1: 低优先级预热下一集前 2 片 (切集 0 等待)
```

---

## 4. 软件工程全流程实施路线与验收门禁

| 阶段 | 核心交付物 | 涉及模块 | 量化验收目标 |
| :--- | :--- | :--- | :--- |
| **Phase 1 (P0): 单进程直出与 GPU 缩放试探** | 1. Worker 启动时 1s 试编探测 `libplacebo` / `vulkan` GPU 缩放与 `h264_mediacodec` 单进程直出能力（失败自动回退 `fast_bilinear` + `pipe`） | `plugins/remote-transcode/worker.py`<br>`tests/test_worker.py` | 4K60 VP9 转码倍率从 `1.41x` 提升至 `≥ 1.8x`，首片再降 `150~300ms` |
| **Phase 2 (P1): 自适应起播缓冲与多节点池** | 1. 前端 `videoHlsClient.js` 接入 `SpeedAwareCushionPolicy`（低倍率片源自动垫 2 片缓冲 + 降档建议）<br>2. `RemoteConfig` 支持多节点数组（`nodes[]`）与 `draining` 自动切流 | `VideoHlsStreamService.cs`<br>`RemoteTranscodeConfigCard.js`<br>`videoHlsClient.js` | 4K60 VP9 零起播卡顿；模拟 S8 `draining=true` 自动无缝切流至备用节点 |
| **Phase 3 (P2): LRU 热点缓存与下一集预热** | 1. Worker/WebHost 支持按 `cacheKey` 保留热点分片（可配上限如 2GB LRU 淘汰）<br>2. 播放列表剩余 15s 自动预热下一集首片 | `VideoHlsStreamService.cs`<br>`VideoPlayerPane.js` | 二次打开同一 AMV `< 100ms` 出画；合集切集首片 `< 200ms` |
