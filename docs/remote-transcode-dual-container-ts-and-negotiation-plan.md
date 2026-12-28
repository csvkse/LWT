# 远程转码双容器（fMP4 / MPEG-TS）兼容与智能协商架构设计方案

> 状态：设计方案（待实施）
> 适用范围：`WebToolForLinux`（LWT 调度/代理/播放器）与 `MobileTool`（Android `MediaCodec + EGL` 零拷贝转码插件）
> 目标：同时落地 **方案 A（LWT 调度层容器自动协商）** 与 **方案 B（MobileTool 原生零拷贝 MPEG-TS 封装器）**，消除旧偏好/遗留客户端导致的无谓本机 CPU 回退，并为需要 `.ts` 封装的播放器提供真正的硬件零拷贝输出。

---

## 1. 背景与问题定义

当前 LWT 远程转码生态存在两种 Worker：
1. **桌面 Python FFmpeg Worker**：同时支持 `fmp4`（CMAF）与 `mpegts`（`.ts`）。
2. **Android MobileTool GPU 零拷贝节点（如 S8）**：当前仅通过 Media3 `FragmentedMp4Muxer` 输出 `fmp4`，并在 `RemoteTranscodeHttpServer` 中对非 `fmp4` 请求返回 `422 unsupported_plan`。

由此产生两个痛点：
- **存量偏好回退**：浏览器 `localStorage` 中保留 `container=mpegts` 时，请求被 S8 拒绝并静默回退到本机 CPU 转码。
- **真 TS 兼容缺失**：部分老旧移动端浏览器、外部播放器或特定 HLS v3 场景明确要求 `.ts` 分片，当前无法利用 Android GPU 节点。

---

## 2. 本地基础设施与第三方库适配性调研

### 2.1 本地依赖与运行时盘点

对 `MobileTool.Host.Android.csproj` 与 `MobileTool.Plugin.RemoteTranscode.csproj` 的本地依赖核查结果如下：

| 候选方案 / 现有库 | 本地状态 | 技术适配性评估 | 结论 |
|---|---|---|---|
| **AndroidX Media3 Muxer (`1.11.1`)** | 已引入 | 仅提供 `Mp4Muxer` 与 `FragmentedMp4Muxer`（CMAF fMP4），**官方未提供 MPEG-TS Muxer** | 继续用于 `fmp4` 路径，无法承担 `.ts` |
| **Android 原生 `MediaMuxer`** | 系统自带 | 仅支持 `MP4` / `WEBM` / `3GPP` / `OGG`，**不支持 MPEG-TS** | 不适用 |
| **LibVLC (`VideoLAN.LibVLC.Android 3.6.5`)** | 已引入 | 定位为播放/解封装引擎；若用 `sout` 封装 TS 需脱离 `MediaCodec + EGL` Surface 零拷贝链路，引入额外 JNI 与内存拷贝 | 不推荐 |
| **外部 FFmpeg 二进制（Android 侧）** | 未内置 | APK 体积暴涨（+30–60MB），且无法零拷贝对接 `MediaCodec` Surface，只能走进程管道或软编 | 不推荐 |
| **纯 C# `MpegTsHlsMuxerAdapter`** | 零外部依赖 | 直接位于 `MobileTool.Plugin.RemoteTranscode`（纯 .NET 库，无 Android 依赖），直连 `MediaCodec` 编码器输出（H.264 Annex-B + AAC），**保持 100% GPU 零拷贝**，且可在 Linux CI 下用 `dotnet test` + `ffprobe` 全自动验证 | **首选方案** |

### 2.2 业界主流方案参考

- **Jellyfin / Emby / Plex**：服务端根据客户端能力与转码器能力执行 **Profile Negotiation（能力协商）**——现代 MSE 浏览器优先协商 `fmp4`（CMAF），仅在客户端明确不支持 fMP4 或强制兼容模式时切换 `mpegts`。
- **RFC 8216（HLS）& ISO/IEC 13818-1（MPEG-TS）**：
  - `fmp4`（HLS v7）：需 `#EXT-X-MAP:URI="init.mp4"`，分片 `.m4s`，单轨/双轨均需精确 `tfdt`/`trun`。
  - `mpegts`（HLS v3）：无 `EXT-X-MAP`，每个 `.ts` 分片独立携带 PAT/PMT 与 IDR 关键帧，采用 188 字节固定包长与 90kHz 时基（PCR/PTS/DTS）。

---

## 3. 核心架构与设计模式

本方案采用 **状态机（FSM） + 适配器（Adapter） + 策略（Strategy） + 工厂（Factory）** 组合架构，确保 LWT 与 MobileTool 解耦且各自可独立演进。

### 3.1 总体协作与分层视图

```mermaid
flowchart LR
    subgraph Client["浏览器 / 播放器"]
        UI["VideoPlayerPane / mediaTranscodePrefs"]
    end

    subgraph LWT["WebToolForLinux (调度与代理层)"]
        NEG["IContainerNegotiationStrategy\n(策略模式: Strict / AutoNegotiate)"]
        RFSM["RoutingStateMachine\n(路由状态机)"]
        SVC["VideoHlsStreamService"]
    end

    subgraph Android["MobileTool.Plugin.RemoteTranscode"]
        HTTP["RemoteTranscodeHttpServer\n(能力声明: containers=[fmp4, mpegts])"]
        FAC["HlsMuxerAdapterFactory\n(工厂模式)"]
        PFSM["PipelineLifecycle\n(管线状态机)"]
        ADAPT_FMP4["CmafFmp4HlsMuxerAdapter\n(Media3 fMP4 适配器)"]
        ADAPT_TS["MpegTsHlsMuxerAdapter\n(纯 C# MPEG-TS 适配器)"]
        TSFSM["MpegTsSegmentFsm\n(TS 封装状态机)"]
    end

    UI -->|"requestedContainer"| NEG
    NEG --> RFSM
    RFSM --> SVC
    SVC -->|"POST /v1/hls/sessions"| HTTP
    HTTP --> FAC
    FAC -->|"fmp4"| ADAPT_FMP4
    FAC -->|"mpegts"| ADAPT_TS
    ADAPT_TS --> TSFSM
    PFSM -.->|"约束生命周期"| FAC
```

### 3.2 类图（Adapter + Strategy + Factory）

```mermaid
classDiagram
    class IContainerNegotiationStrategy {
        <<interface>>
        +string Name
        +ContainerNegotiationResult Negotiate(ContainerNegotiationContext ctx)
    }
    class StrictContainerStrategy {
        +Negotiate(ctx)
    }
    class PreferRemoteFmp4NegotiationStrategy {
        +Negotiate(ctx)
    }
    IContainerNegotiationStrategy <|.. StrictContainerStrategy
    IContainerNegotiationStrategy <|.. PreferRemoteFmp4NegotiationStrategy

    class IHlsMuxerAdapter {
        <<interface>>
        +string ContainerFormat
        +string SegmentExtension
        +int SegmentCount
        +bool HasInitSegment
        +WriteCodecConfig(...)
        +WriteVideoSample(...)
        +WriteAudioSample(...)
        +FinalizeStream()
        +BuildPlaylist()
    }
    class CmafFmp4HlsMuxerAdapter {
        +ContainerFormat = "fmp4"
        +SegmentExtension = ".m4s"
    }
    class MpegTsHlsMuxerAdapter {
        +ContainerFormat = "mpegts"
        +SegmentExtension = ".ts"
        -MpegTsPacketWriter _writer
        -MpegTsSegmentFsm _fsm
    }
    class HlsMuxerAdapterFactory {
        +Create(string container, string outputDir, ISegmentationStrategy seg) IHlsMuxerAdapter
    }

    IHlsMuxerAdapter <|.. CmafFmp4HlsMuxerAdapter
    IHlsMuxerAdapter <|.. MpegTsHlsMuxerAdapter
    HlsMuxerAdapterFactory ..> IHlsMuxerAdapter : creates
```

---

## 4. 方案 A 详细设计：LWT 调度层容器协商策略

### 4.1 协商策略（Strategy Pattern）

在 `src/LinuxWebTool.WebHost/Features/Files/Services/` 中抽象 `IContainerNegotiationStrategy`：

| 策略实现 | 触发条件 | 行为 |
|---|---|---|
| `StrictContainerStrategy` | 客户端声明 `strictContainer=true` 或明确不支持 fMP4（如老旧 iOS/外部 TS 播放器） | 严格按请求容器匹配远端节点 `capabilities.containers`，不支持则跳过该节点或回退 |
| `PreferRemoteFmp4NegotiationStrategy`（默认） | 现代浏览器（支持 MSE fMP4）请求 `mpegts` 或未传 `container`，且远端节点仅支持 `fmp4` | 自动将本次会话的远端计划协商为 `fmp4`，并在响应中返回 `effectiveContainer: "fmp4"` 与 `negotiationReason: "worker_fmp4_only"`，**不回退本机 CPU** |

### 4.2 路由与协商状态机（Routing FSM）

```mermaid
stateDiagram-v2
    [*] --> RequestParsed
    RequestParsed --> CheckWorkerCaps : 选择可用远端节点
    CheckWorkerCaps --> DirectMatch : 节点支持 requestedContainer
    CheckWorkerCaps --> NegotiatedFmp4 : 节点仅支持 fmp4 且策略允许协商
    CheckWorkerCaps --> LocalFallback : 节点不支持且策略禁止协商 / 节点不可用

    DirectMatch --> RemoteSessionCreating : 下发 requestedContainer
    NegotiatedFmp4 --> RemoteSessionCreating : 下发 effectiveContainer=fmp4
    RemoteSessionCreating --> RemoteDirect : 2-Hop 探活通过
    RemoteSessionCreating --> RemoteProxy : 2-Hop 不可达，走 3-Hop 代理
    RemoteSessionCreating --> LocalFallback : 远端 422/503/超时

    RemoteDirect --> [*]
    RemoteProxy --> [*]
    LocalFallback --> [*]
```

### 4.3 能力协商契约扩展

- MobileTool `/v1/capabilities` 新增 `"containers": ["fmp4", "mpegts"]`（方案 B 落地前为 `["fmp4"]`）。
- LWT `/api/Files/Hls/Session` 响应新增只读诊断字段：
  - `requestedContainer`: 客户端请求的容器
  - `effectiveContainer`: 实际生效的容器（`fmp4` 或 `mpegts`）
  - `negotiationReason`: `""` / `"worker_fmp4_only"` / `"default_fmp4"`

---

## 5. 方案 B 详细设计：MobileTool 纯 C# MPEG-TS 封装适配器

### 5.1 为什么零拷贝依然成立

Android `MediaCodec` H.264 编码器在 `Surface` 输入模式下，输出的编码比特流本身就是 **Annex-B 格式（带 `00 00 00 01` 起始码）**，这正是 MPEG-TS PES 载荷所需的原生格式！无需任何像素拷贝、无需再次转码，仅需在 CPU 侧对压缩后的小体积比特流（~5 Mbps，约 600 KB/s）做 188 字节包封装即可，CPU 占用 `< 1%`。

### 5.2 MPEG-TS 封装状态机（`MpegTsSegmentFsm`）

```mermaid
stateDiagram-v2
    [*] --> Uninitialized
    Uninitialized --> CodecReady : WriteCodecConfig(SPS/PPS + AudioSpecificConfig)
    CodecReady --> WritingSegment : 收到首个 IDR 关键帧 -> 写入 PAT/PMT + PCR
    WritingSegment --> WritingSegment : 追加 Video/Audio PES (每 188B 切包，维护 ContinuityCounter)
    WritingSegment --> SegmentSealed : 达到目标片长且遇到下一个 IDR 关键帧 -> 原子刷盘 seg_XXXXX.ts
    SegmentSealed --> WritingSegment : 开启新分片 (写入新 PAT/PMT + PCR)
    WritingSegment --> Finalized : FinalizeStream() -> 刷出尾片 + 写入 #EXT-X-ENDLIST
    SegmentSealed --> Finalized : FinalizeStream() -> 写入 #EXT-X-ENDLIST
    CodecReady --> Faulted : 异常 / 取消
    WritingSegment --> Faulted : 异常 / 取消
```

### 5.3 核心封装规范（ISO/IEC 13818-1）

1. **固定 PID 分配**：
   - `0x0000`：PAT（Program Association Table，每片开头写入，CRC-32/MPEG-2 校验）
   - `0x1000`：PMT（Program Map Table，声明 Video `0x1B` H.264、Audio `0x0F` AAC-ADTS，PCR PID = `0x0100`）
   - `0x0100`：Video ES（H.264 Annex-B）
   - `0x0101`：Audio ES（AAC-LC + 7 字节 ADTS 头）
2. **时基与同步**：
   - 90kHz 时基：`pts90k = (ptsUs * 90) / 1000`（33-bit 回绕安全）。
   - 每个关键帧（IDR）所在 TS 包的 Adaptation Field 携带 **PCR**（`base = pts90k`，`ext = 0`），并置 `random_access_indicator = 1`。
   - **SPS/PPS 注入**：每个 IDR 帧前强制注入缓存的 SPS/PPS NAL 单元与 AUD（`00 00 00 01 09 F0`），保证任意分片独立可解码（满足 RFC 8216 `#EXT-X-INDEPENDENT-SEGMENTS`）。
   - **AAC ADTS 封装**：从 `MediaFormat` 的 `csd-0`（2 字节 `AudioSpecificConfig`）解析 `profile`、`sampling_frequency_index`、`channel_configuration`，为每帧 raw AAC 拼装 7 字节 ADTS 头。
3. **HLS v3 清单与原子发布**：
   - 清单头：`#EXTM3U`、`#EXT-X-VERSION:3`、`#EXT-X-TARGETDURATION:<N>`、`#EXT-X-INDEPENDENT-SEGMENTS`（**无 `EXT-X-MAP`**）。
   - 分片文件通过 `seg_00000.ts.tmp` → `File.Move(..., overwrite: true)` 原子发布，复用现有 32 MiB 内存缓存与 4 GiB 磁盘配额。

### 5.4 请求校验与端到端时序

```mermaid
sequenceDiagram
    participant Browser as 浏览器 (hls.js)
    participant LWT as LWT WebHost
    participant S8 as MobileTool (S8)

    Browser->>LWT: GET /api/Files/Hls/Session?container=mpegts
    LWT->>LWT: NegotiationStrategy 检查 S8 capabilities.containers
    alt S8 已支持 mpegts (方案 B 生效)
        LWT->>S8: POST /v1/hls/sessions {container:"mpegts"}
        S8->>S8: HlsMuxerAdapterFactory -> MpegTsHlsMuxerAdapter
        S8-->>LWT: 200 {playlistUrl, container:"mpegts"}
        LWT-->>Browser: 200 {route:"remote", playbackRoute:"direct", effectiveContainer:"mpegts"}
        Browser->>S8: GET playlist.m3u8 / seg_00000.ts (?pt=ticket)
    else S8 仅支持 fmp4 (方案 A 兜底协商)
        LWT->>S8: POST /v1/hls/sessions {container:"fmp4"}
        S8-->>LWT: 200 {playlistUrl, container:"fmp4"}
        LWT-->>Browser: 200 {route:"remote", effectiveContainer:"fmp4", negotiationReason:"worker_fmp4_only"}
        Browser->>S8: GET playlist.m3u8 / init.mp4 / seg_00000.m4s
    end
```

---

## 6. 软件工程全流程交付计划

### 6.1 分阶段里程碑与退出条件

| 阶段 | 交付物 | 验证方式（退出条件） |
|---|---|---|
| **Phase 1：方案 A（LWT 容器协商）** | `IContainerNegotiationStrategy`、`PreferRemoteFmp4NegotiationStrategy`、`StrictContainerStrategy`；`VideoHlsStreamService` 接入能力协商与诊断字段；代理路由支持 `.ts` 与 `.m4s` 双扩展名 | 新增 .NET 单元测试覆盖 `mpegts` 自动协商 `fmp4`、严格模式拒绝、以及 `effectiveContainer` 返回；热更 `pfd70` 实测 `container=ts` 不再回退本机 |
| **Phase 2：方案 B 核心（纯 C# TS 封装器）** | `MpegTsPacketWriter`（PAT/PMT/CRC32/PES/PCR/ADTS）、`MpegTsSegmentFsm`、`MpegTsHlsMuxerAdapter`、`HlsMuxerAdapterFactory` | `MobileTool.Tests` 单元测试生成合成 H.264+AAC `.ts` 分片，用 `ffprobe` 验证音视频流完整、PTS 连续、每片独立可解 |
| **Phase 3：Android 管线接入** | `MediaCodecEglZeroCopyAdapter` 改为通过 `HlsMuxerAdapterFactory` 实例化 Muxer；`RemoteTranscodeHttpServer` 放开 `container="mpegts"` 并在 `/v1/capabilities` 声明 `["fmp4","mpegts"]` | 共享协议 fixture（`hls-rejections.json`）同步更新并通过；S8 真机打包安装验证 |
| **Phase 4：端到端验收与灰度** | `accept-mobiletool-gpu-e2e.py` 与 `accept-mobiletool-gpu-browser.mjs` 增加 `LWT_CONTAINER=mpegts` 回归；真机 1080p/4K 片源播放与 Seek 验收 | Chromium MSE 播放 `.ts` 无 `pageerror`、音画同步、Seek 准确、释放后 `activeSessions=0` |

### 6.2 风险与回滚策略

- **风险 1（TS 音画偏移 / 90kHz 精度）**：使用 `long` 运算 `(ptsUs * 90L) / 1000L` 并以首帧视频 PTS 为零点基准，避免 33-bit 溢出与音视频起播错位。
- **风险 2（部分机型编码器输出非 Annex-B 或缺失 SPS/PPS）**：在 `MpegTsHlsMuxerAdapter` 中缓存 `CodecConfig` 帧并校验起始码，若遇到异常流立即转入 `Faulted` 状态并由 LWT 优雅回退。
- **回滚**：方案 A 与方案 B 均受能力声明与策略开关控制；若 Android TS 封装出现缺陷，仅需将 `/v1/capabilities` 中的 `containers` 缩回 `["fmp4"]`，方案 A 会自动无缝接管协商，零停机回退。
