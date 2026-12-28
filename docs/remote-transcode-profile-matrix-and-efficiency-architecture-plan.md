# 远程转码多维配置矩阵、原分辨率/码率控制与效率演进架构方案

> **文档定位**：在已完成「远程转码直连播放（2-Hop Direct Playback）」与「默认播放方案（`native` / `transcode`）」的基础上，系统性梳理当前转码播放体系的**剩余瓶颈、功能欠缺与潜在缺陷**，并设计面向**原分辨率支持、独立码率维度、混合切片加速、fMP4 封装、硬编/硬解策略与节点温控节流**的下一代架构方案。
> **核心方法论**：采用**有限状态机（FSM）** + **策略/适配器/建造者模式（Strategy + Adapter + Builder）**，结合软件工程全流程（现状缺陷审计 → 基础设施与业界调研 → 多维配置模型 → 架构与状态机设计 → 接口契约 → 分阶段交付与验收门禁）。

---

## 1. 现状审计：功能欠缺、已知问题与优化空间

结合 `plugins/remote-transcode/worker.py`、`VideoHlsStreamService.cs`、`videoHlsClient.js` 及 `pfd70 ↔ S8 (MediaCodec)` 真机实测数据，当前系统存在以下 **6 类核心欠缺与瓶颈**：

| 编号 | 维度 | 现状与问题 | 影响 | 优先级 |
| :--- | :--- | :--- | :--- | :---: |
| **G1** | **分辨率上限被写死** | `PRESETS` 仅提供 `smooth (720p)` 与 `hd (1080p)`；且 `_video_copy_compatible` 强制 `max(w,h) > 1920` 触发降采样转码，**缺乏「原分辨率（Original）」档位** | 4K/2K 片源无法在局域网/高算力节点保持原分辨率播放（即使 HEVC 4K 仅需转 H.264 4K） | **P0** |
| **G2** | **分辨率与码率强耦合** | 码率写死在预设里（`smooth=2500k`、`hd=5000k`），无法独立控制码率上限或质量模式（如 1080p 低码省流 vs 1080p 高码高画质） | 弱网（4G/公网）无法降码率保流畅；高动态/动漫/高帧率片源 5Mbps 易出现色块与拖影 | **P0** |
| **G3** | **起播存在冗余耗时** | ① WebHost 探测完 `ffprobe` 后，Worker 仍对源文件再跑一次 `ffprobe`（+100~300ms）；② 固定 `segment_seconds=2`，未能做到「首片 1s 极速出画 + 后续 4s 降频」 | 真机起播总耗时 ~894ms，仍有 30%~45% 压缩空间 | **P0** |
| **G4** | **封装格式单一（仅 MPEG-TS）** | 仅支持 `mpegts (.ts)`，存在 5%~8% 封装开销，且对现代浏览器 MSE 解码与未来 HEVC/AV1 fMP4 直通不友好 | 带宽浪费、高码率 4K 分片解析开销偏高 | **P1** |
| **G5** | **硬件编解码与温控不可配** | `preferHardware` 仅在插件配置层，前端无法按片源切换「硬解/软解」；S8 等移动端节点在 27x 极速转码时易发热触发降频，预缓冲节流窗口不可调 | 特殊片源硬解花屏无快捷兜底；移动节点长播发热掉帧 | **P1** |
| **G6** | **工程契约与多标签边界** | ① `videoHlsClient.js` 存在既有 `destroyAttachment` 与门禁 `RT-HLS-SESSION-LIFECYCLE` 期望命名不一致的漂移；② 单 Worker 默认 `max_hls_sessions=2`，多标签并发抢占缺乏明确提示 | 静态门禁存在存量红灯；多设备同时看片时体验突兀 | **P1** |

---

## 2. 本地基础设施与业界主流方案调研

### 2.1 本地基础设施适配性评估

| 基础设施 | 现状能力 | 扩展适配性 |
| :--- | :--- | :--- |
| **FFmpeg 9.1 (S8 Termux / Linux)** | 原生支持 `-hls_init_time` + `-hls_time` 混合切片、`-hls_segment_type fmp4`、`h264_mediacodec` / `libx264` / `vaapi` / `nvenc`、`scale='min(W,iw):min(H,ih)'` | **完全支持，零新增依赖** |
| **前端 `vendor/hls.min.js`** | 已内置 415KB 零构建版本，原生支持 MPEG-TS 与 **fMP4 (`init.mp4` + `.m4s`)**、支持自定义 `maxBufferLength` 与 `startPosition` | **完全支持，无需更换播放库** |
| **LWT 后端 (.NET 10 AOT)** | `VideoHlsStreamService` 已内置 `MediaProbeInfo` 内存缓存（`_probeCache`）与 `IPlaybackRoutingStrategy` | **可直接透传 `sourceProbe` 摘要给 Worker**，跳过远端重复探测 |
| **异构节点（S8 Android）** | 实测 `h264_mediacodec` 可达 27x 实时速率，但受电池/温控限制；`worker.py` 已有 `battery()` 探测与 `_update_throttle()` 节流骨架 | **可扩展为温控感知的动态预缓冲节流策略** |

### 2.2 业界主流方案对比与借鉴

| 业界方案 | 分辨率/码率解耦机制 | 切片与封装策略 | 对 LWT 的借鉴落地 |
| :--- | :--- | :--- | :--- |
| **Jellyfin / Emby** | 「清晰度上限（Auto/Original/1080p/720p/480p）」+「最大码率（MaxStreamingBitrate）」二维正交配置 | 支持 fMP4 HLS + 动态 remux/transcode 判定 + 按需硬件解码开关 | **核心借鉴**：采用 **Resolution Cap × Bitrate Tier** 二维正交配置，替代写死的单维预设 |
| **Plex** | 「Original / Convert Automatically / 固定码率档」+ 客户端带宽估算 | 混合分片时长 + 节流提前缓冲（Transcoder default throttle buffer = 60s） | **借鉴节流模型**：暴露 `throttleAheadSeconds`（30s / 60s / 120s）适配 S8 控温与弱网抗抖动 |
| **Immich / go-vod** | 零冗余探测（主控传元数据给转码器）+ 首片极速生成 | `hls_init_time 1` + `hls_time 4`，兼顾 TTFF 与请求数 | **直接采用**：透传 `sourceProbe` + 混合切片策略 |

---

## 3. 多维可配置参数模型（正交配置矩阵）

将原有的单维 `profile: smooth | hd` 演进为 **6 个正交可配置维度**（均受白名单强约束，严禁客户端传入任意 FFmpeg 参数，保持安全红线）：

| 维度 | 参数名 | 可选值（白名单） | 默认值 | 说明与生效规则 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 分辨率上限** | `resolutionCap` | `original`（原分辨率，不降采样）<br>`1080p`（≤1920）<br>`720p`（≤1280）<br>`480p`（≤854） | `1080p` | 始终遵循 `min(Cap, Source)`，**绝不放大（No Upscale）**；`original` 允许 4K/2K 原画转码 |
| **2. 码率/画质档** | `bitrateTier` | `auto`（按分辨率自适应）<br>`saver`（省流：0.8x 基线）<br>`balanced`（均衡：1.0x 基线）<br>`high`（高画质：1.6x 基线）<br>`extreme`（极限原画：2.5x 基线，上限 20Mbps） | `auto` | 与分辨率正交组合，例如：`original + high`（4K 高码）、`1080p + saver`（1080p 2.5Mbps 弱网） |
| **3. 切片策略** | `segmentStrategy` | `fast_start`（首片 1s + 后续 4s）<br>`balanced`（固定 2s）<br>`long_chunk`（固定 4s） | `fast_start` | 极速起播优先；长片省流减少请求 |
| **4. 封装格式** | `containerFormat` | `mpegts`（`.ts` 兼容优先）<br>`fmp4`（`init.mp4 + .m4s` 高效低开销） | `mpegts` | fMP4 节省 ~6% 封装开销，支持更高效率 MSE 解析 |
| **5. 硬件策略** | `hardwarePolicy` | `auto`（硬解+硬编优先，失败回退）<br>`hw_encode_only`（软解+硬编，防硬解花屏）<br>`software`（纯软解+软编兜底） | `auto` | 解决特殊片源（如非标 H.264/HEVC）硬解花屏痛点 |
| **6. 预缓冲节流** | `throttleAheadSec` | `30`（移动节点省电控温）<br>`60`（均衡）<br>`120`（弱网大缓冲） | `60` | 控制 Worker 提前转码领先播放点的秒数，超前即暂停 FFmpeg 进程 |

> **码率自动计算公式（防异常码率）**：
> `targetBitrate = clamp(baseBitrate(effectiveHeight) * tierMultiplier, 600k, min(sourceBitrate * 1.15, 20000k))`
> 当源视频码率本身很低（如 1080p 1.8Mbps）时，不会盲目按 5Mbps 膨胀编码，避免体积倒挂。

---

## 4. 架构设计：策略 + 适配器 + 建造者模式与状态机

### 4.1 设计模式类图（解耦决策、构建与执行）

```mermaid
classDiagram
    class TranscodePlanOrchestrator {
        -ICompatibilityPolicy compatPolicy
        -IBitrateResolutionPolicy bitratePolicy
        -IFfmpegPipelineBuilder pipelineBuilder
        -IWorkerNodeAdapter workerAdapter
        +BuildExecutionPlan(probe, prefs, caps) TranscodePlan
    }

    class ICompatibilityPolicy {
        <<interface>>
        +Evaluate(probe, prefs) CompatResult
    }
    class DirectRemuxPolicy {
        +Evaluate(...) CompatResult
    }
    class FormatAwareTranscodePolicy {
        +Evaluate(...) CompatResult
    }

    class IBitrateResolutionPolicy {
        <<interface>>
        +ComputeTarget(probe, resolutionCap, bitrateTier) VideoTarget
    }
    class NoUpscaleAdaptiveBitratePolicy {
        +ComputeTarget(...) VideoTarget
    }

    class IFfmpegPipelineBuilder {
        <<interface>>
        +WithInput(url, start, hwDecode) Builder
        +WithVideoFilters(scale, tonemap, pixFmt) Builder
        +WithEncoder(codec, bitrate, gop) Builder
        +WithHlsMuxer(container, initSec, segSec) Builder
        +Build() string[]
    }
    class MpegTsHlsBuilder
    class Fmp4HlsBuilder

    class IWorkerNodeAdapter {
        <<interface>>
        +CreateSessionAsync(plan, sourceProbeHint) RemoteSession
    }
    class PythonTermuxWorkerAdapter
    class LocalFfmpegAdapter

    TranscodePlanOrchestrator --> ICompatibilityPolicy
    TranscodePlanOrchestrator --> IBitrateResolutionPolicy
    TranscodePlanOrchestrator --> IFfmpegPipelineBuilder
    TranscodePlanOrchestrator --> IWorkerNodeAdapter

    ICompatibilityPolicy <|.. DirectRemuxPolicy
    ICompatibilityPolicy <|.. FormatAwareTranscodePolicy
    IBitrateResolutionPolicy <|.. NoUpscaleAdaptiveBitratePolicy
    IFfmpegPipelineBuilder <|.. MpegTsHlsBuilder
    IFfmpegPipelineBuilder <|.. Fmp4HlsBuilder
    IWorkerNodeAdapter <|.. PythonTermuxWorkerAdapter
    IWorkerNodeAdapter <|.. LocalFfmpegAdapter
```

### 4.2 转码与节流生命周期有限状态机（FSM）

```mermaid
stateDiagram-v2
    [*] --> Probing : 收到播放请求
    Probing --> RemuxFastPath : 8-bit SDR H.264 && 分辨率<=Cap && 格式匹配
    Probing --> TranscodePlanning : 需重编码 (HEVC/VP9/10-bit/HDR/超分辨率/超码率)

    RemuxFastPath --> GeneratingFirstSeg : -c:v copy (零转码)
    TranscodePlanning --> GeneratingFirstSeg : 硬件策略选择 (hw_both -> hw_enc -> libx264)

    GeneratingFirstSeg --> StreamingActive : 首片就绪 (init_time=1s)
    GeneratingFirstSeg --> EncoderFallback : 硬编首片失败/超时
    EncoderFallback --> GeneratingFirstSeg : 自动降级下一编码器并记入冷却表

    StreamingActive --> ThrottledPaused : 领先缓冲 >= throttleAheadSec 或 移动节点高温
    ThrottledPaused --> StreamingActive : 客户端拉取新分片 (缓冲 < throttleAheadSec/2)

    StreamingActive --> PrewarmingNext : 播放进度 >= 剩余15s (可选预热)
    StreamingActive --> RebuildingSeek : 跨缓冲 Seek (replace=oldSid)
    RebuildingSeek --> Probing : 原子替换旧会话
    StreamingActive --> Closed : 关闭播放器 / 空闲超时 (TTL)
    Closed --> [*]
```

### 4.3 零冗余探测与混合切片时序图

```mermaid
sequenceDiagram
    autonumber
    participant Client as 浏览器 (hls.js)
    participant LWT as LWT WebHost (C#)
    participant Worker as 远端 Worker (S8 / Linux)

    Client->>LWT: GET /api/Files/HlsSession?resolutionCap=original&bitrateTier=high&segmentStrategy=fast_start&container=fmp4
    LWT->>LWT: 命中 _probeCache (0ms 探测) + 策略计算 VideoTarget
    LWT->>Worker: POST /v1/hls/sessions { source_url, source_probe_hint, resolution_cap, bitrate_tier, init_segment_seconds:1, segment_seconds:4, container:"fmp4", issue_playback_ticket:true }
    Note over Worker: 命中 source_probe_hint，跳过远端 ffprobe (省 100~300ms)
    Worker->>Worker: 启动 FFmpeg (-hls_init_time 1 -hls_time 4 -hls_segment_type fmp4)
    Worker-->>LWT: 201 Created { id, playbackTicket, state: "ready" (1s 首片极速就绪) }
    LWT-->>Client: 200 OK { directPlaylistUrl, proxyPlaylistUrl, playbackRoute: "direct" }
    Client->>Worker: 直连拉取 playlist.m3u8?pt=... -> init.mp4 + seg_00000.m4s (1s) -> seg_00001.m4s (4s)
```

---

## 5. 软件工程全流程实施路线图

### 5.1 分阶段里程碑（Phased Delivery）

| 阶段 | 核心交付物 | 涉及模块 | 预期收益 |
| :--- | :--- | :--- | :--- |
| **Phase 1 (P0): 极速起播与原画/码率维度** | 1. 透传 `source_probe_hint` 跳过远端重复 `ffprobe`<br>2. Worker 支持 `hls_init_time 1 + hls_time 4` 混合切片<br>3. 新增 `resolutionCap`（含 `original` 原分辨率）与 `bitrateTier`（`auto`/`saver`/`balanced`/`high`/`extreme`）<br>4. 修复 `videoHlsClient.js` 中 `RT-HLS-SESSION-LIFECYCLE` 存量命名漂移 | `worker.py`<br>`VideoHlsStreamService.cs`<br>`mediaTranscodePrefs.js`<br>`SettingsMediaTab.js`<br>`videoHlsClient.js` | 起播耗时再降 **30%~45%**；4K/原分辨率与弱网省流全覆盖 |
| **Phase 2 (P1): fMP4 封装与硬件/温控策略** | 1. Worker 实现 `Fmp4HlsBuilder`（`init.mp4` + `seg_%05d.m4s` + `?pt=` 注入）<br>2. 暴露 `hardwarePolicy`（硬解+硬编 / 仅硬编 / 纯软编）与 `throttleAheadSec`（30s/60s/120s）<br>3. 诊断面板展示目标分辨率、目标码率、封装格式与节流窗口 | `worker.py`<br>`VideoHlsStreamService.cs`<br>`videoMediaDiagnostics.js`<br>`SettingsMediaTab.js` | 传输体积再省 **5%~8%**；彻底解决特殊片源硬解花屏与 S8 发热 |
| **Phase 3 (P2): 预热与多端体验增强** | 1. 播放列表下一集首片预热（Prewarm）<br>2. 多会话抢占友好提示与会话状态可视化 | `VideoPlayerPane.js`<br>`worker.py` | 连续剧/合集切集 **0 等待** |

### 5.2 安全边界与验收门禁

1. **防注入与参数白名单**：`resolutionCap`、`bitrateTier`、`segmentStrategy`、`containerFormat`、`hardwarePolicy`、`throttleAheadSec` 全部在 C# 与 Python 双端做严格枚举白名单校验，**绝不拼接客户端原始字符串进 FFmpeg 命令行**。
2. **向下兼容**：旧版客户端不传新字段时，自动映射回原有 `smooth`/`hd` 与 `mpegts` 行为；旧版 Worker 收到未知可选字段时静默忽略。
3. **自动化验收矩阵**：
   - **单元测试**：`test_worker.py` 覆盖 `original` 4K 不降采样、720p 不放大（No Upscale）、码率防倒挂钳位、`fmp4` `init.mp4` + `.m4s` 的 `?pt=` 注入与校验。
   - **静态门禁**：`frontend-gate.cjs` + `check-remote-transcode-gates.mjs`（12/12 全绿，顺带清零 `RT-HLS-SESSION-LIFECYCLE` 存量红灯）。
   - **真机 A/B 验收**：扩展 `scripts/accept-remote-transcode-direct-ab.py`，对比 `2s mpegts + 远端 ffprobe` vs `1s+4s fmp4 + 透传 probe` 的 TTFF 与吞吐量。
