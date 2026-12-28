# 远程转码前 20 秒递增动态切片（单进程 Segment + 双阶段无缝拼接）架构与工程实施方案

> **文档定位**：在 LinuxWebTool（LWT）远程转码直连播放（2-Hop Direct Playback）与多维配置矩阵基础上，设计**按时间递增的动态切片架构**：前 20 秒采用极速递增切片（`1s → 1s → 2s → 2s → 3s → 3s → 4s → 4s`），20 秒后自动切换为高效长片（`4s` / `6s`），**同时支持方案 A（单进程 `segment` muxer 递增）与方案 B（双阶段无缝拼接，兼容 `fMP4`）**，极限压缩 4K/高帧率片源的起播耗时（TTFF）并降低长播阶段的 HTTP 请求数。
> **核心方法论**：采用**策略模式（Strategy）**、**适配器模式（Adapter）**与**有限状态机（FSM）**，结合软件工程全流程与 Mermaid 设计图表。

---

## 1. 背景、痛点与收益分析

### 1.1 固定切片的固有矛盾
在 4K 120fps（39.2 Mbps HEVC）等重负载片源的 `pfd70 ↔ S8` 真机实测中：
- **固定 `1s` 切片**：首片仅需解码 120 帧（**~2.4s 极速出画**），但 1 小时的视频会产生 **3,600 次** HTTP 分片请求与 3,600 个强制 IDR 关键帧，带来高请求开销与码率效率下降。
- **固定 `4s` 切片**：HTTP 请求数减少 75%，但首片需解码 480 帧（**~6.9s+ 起播**），点开等待体感过长。

### 1.2 递增动态切片（Progressive Ramp-Up）的核心收益
将起播窗口（`0~20s`）与稳态播放窗口（`20s~EOF`）解耦：
- **前 20 秒（Ramp-Up Window）**：以 `1s` 起步，逐步递增至 `2s → 3s → 4s`，首片保持 **`~2.4s` 极限出画**，在用户无感知的情况下迅速建立 15~20s 安全缓冲。
- **20 秒后（Steady-State Window）**：自动切换为 `4s`（或无损直通 `4s/6s`）长片，长播阶段 HTTP 分片请求数减少 **75%**，同时降低关键帧码率占比与手机节点（S8）温控压力。

---

## 2. 本地基础设施与业界主流方案调研

### 2.1 本地基础设施适配性评估

| 基础设施 | 现有能力 | 方案 A（单进程 `segment`）适配性 | 方案 B（双阶段拼接）适配性 |
| :--- | :--- | :--- | :--- |
| **FFmpeg 9.1 (S8 / Linux)** | 内置 `segment` muxer（`-f segment -segment_times`）与 `hls` muxer（`-f hls -hls_segment_type fmp4`） | **原生支持**（MPEG-TS），零额外依赖；`-segment_list_type m3u8` 直接输出标准 HLS 清单 | **原生支持**（MPEG-TS & fMP4），阶段 1 加 `-t 20`，阶段 2 加 `-ss <start+20>` |
| **前端 `vendor/hls.min.js` & iOS Safari** | 完整支持 RFC 8216 变长 `#EXTINF` 与 `#EXT-X-DISCONTINUITY` | **100% 兼容**，无不连续标记，零音频切点抖动 | **100% 兼容**，`hls.js` 与 Safari 原生处理 `#EXT-X-DISCONTINUITY` + 新 `#EXT-X-MAP` |
| **Worker (`worker.py`)** | 零第三方依赖 Python 标准库 + `_rewrite_m3u8_with_ticket` + `_update_throttle` | 需扩展 `SEGMENT_RE` 与 `-segment_times` 序列生成器 | 需扩展双子进程生命周期管理、虚拟合并清单 `PlaylistMerger` 与统一清理 |

### 2.2 业界主流方案对比

| 业界方案 | 实现机理 | 优势与局限 | 本方案借鉴 |
| :--- | :--- | :--- | :--- |
| **Twitch / YouTube Low-Latency Ramp** | 首片极短（1s~2s）快速出画，缓冲建立后切换长 GOP/长分片 | 兼顾 TTFF 与 CDN/长播效率 | **核心思想**：定义 `0~20s` Ramp-Up 递增曲线 `[1, 1, 2, 2, 3, 3, 4, 4]` |
| **FFmpeg `segment` Muxer** | `-segment_times` 精确指定切点时间列表，单进程输出标准 `.m3u8` | 零进程切换、无 Discontinuity；但原生仅限 MPEG-TS | **采纳为方案 A (`ramp_segment`)**，作为 `MPEG-TS` 默认优选 |
| **Jellyfin / 自定义双段 HLS 拼接** | 短起播段 + 长稳态段通过 `#EXT-X-DISCONTINUITY` 拼接为单一虚拟 `index.m3u8` | 完美支持 `fMP4 (.m4s)` 与 `HEVC/H.264`；需严谨管理双进程生命周期与 Seek 清理 | **采纳为方案 B (`ramp_two_stage`)**，作为 `fMP4` 默认优选 |

---

## 3. 架构设计：策略 + 适配器模式与有限状态机

### 3.1 设计模式类图（Strategy + Adapter + Playlist Merger）

```mermaid
classDiagram
    class DynamicSegmentationOrchestrator {
        -ISegmentationStrategy strategy
        -IPlaylistMergerAdapter playlistAdapter
        +SelectStrategy(container, mode, userStrategy) ISegmentationStrategy
        +StartSession(sess, encPlan) void
        +ReadMergedPlaylist(sess) bytes
        +Terminate(sess) void
    }

    class ISegmentationStrategy {
        <<interface>>
        +Name string
        +SupportsContainer(container) bool
        +BuildCommands(sess, videoEnc, audioEnc) CommandPlan
        +StartPipeline(sess, watchFn) void
    }

    class SingleProcessRampSegmentStrategy {
        +BuildRampTimes(durationSec, rampSec=20, steadySec=4) string
        +BuildCommands(...) CommandPlan
    }

    class TwoStageStitchRampStrategy {
        +Stage1DurationSec = 20
        +Stage1SegmentSec = 1
        +Stage2SegmentSec = 4
        +StartPipeline(sess, watchFn) void
    }

    class FixedHlsSegmentStrategy {
        +BuildCommands(...) CommandPlan
    }

    class IPlaylistMergerAdapter {
        <<interface>>
        +GetPlaylistBytes(sess) bytes
    }
    class PassthroughPlaylistAdapter
    class TwoStageDiscontinuityPlaylistMerger {
        +Merge(stage1M3u8, stage2M3u8, stage2Prefix) bytes
    }

    DynamicSegmentationOrchestrator --> ISegmentationStrategy
    DynamicSegmentationOrchestrator --> IPlaylistMergerAdapter
    ISegmentationStrategy <|.. SingleProcessRampSegmentStrategy
    ISegmentationStrategy <|.. TwoStageStitchRampStrategy
    ISegmentationStrategy <|.. FixedHlsSegmentStrategy
    IPlaylistMergerAdapter <|.. PassthroughPlaylistAdapter
    IPlaylistMergerAdapter <|.. TwoStageDiscontinuityPlaylistMerger
```

### 3.2 策略路由矩阵（`segmentStrategy` 枚举）

| 用户配置 (`segmentStrategy`) | `container = mpegts` 实际执行策略 | `container = fmp4` 实际执行策略 |
| :--- | :--- | :--- |
| **`auto`（默认智能递增）** | 无损直通 → `4s` 固定；转码 → **方案 A (`ramp_segment`)** | 无损直通 → `4s` 固定；转码 → **方案 B (`ramp_two_stage`)** |
| **`ramp_segment`** | **方案 A（单进程递增 `1,1,2,2,3,3,4,4` + `4s`）** | 自动降级为 **方案 B (`ramp_two_stage`)**（因 `segment` muxer 仅限 TS） |
| **`ramp_two_stage`** | **方案 B（`0~20s` 1s + `20s后` 4s 双阶段拼接）** | **方案 B（`0~20s` 1s + `20s后` 4s 双阶段拼接）** |
| **`fast_start` / `balanced` / `long_chunk`** | 固定 `1s` / `2s` / `4s` | 固定 `1s` / `2s` / `4s` |

### 3.3 双阶段拼接有限状态机（FSM — 杜绝孤儿进程与清单撕裂）

```mermaid
stateDiagram-v2
    [*] --> Stage1Starting : 创建会话 (start=S, stage1: -ss S -t 20, seg=1s)
    Stage1Starting --> Stage1Ready : stage1/seg_00000 就绪 (~2.4s 首片出画)
    Stage1Starting --> Failed : stage1 失败/超时

    Stage1Ready --> Stage2Spawning : 异步拉起 stage2 (-ss S+20, seg=4s)
    Stage2Spawning --> DualActive : stage2 就绪 (PlaylistMerger 动态拼接)
    Stage2Spawning --> Stage1OnlyDegraded : stage2 启动失败 (仅保留前20s或回退固定切片)

    DualActive --> Stage2OnlyStreaming : stage1 正常结束 (20s 已全部落盘，仅剩 stage2 续转)
    Stage2OnlyStreaming --> Completed : stage2 到达 EOF (写入 #EXT-X-ENDLIST)

    Stage1Ready --> Terminated : Seek (replace) / 关闭 / 空闲 TTL
    DualActive --> Terminated : Seek (replace) / 关闭 / 空闲 TTL
    Stage2OnlyStreaming --> Terminated : Seek (replace) / 关闭 / 空闲 TTL
    Terminated --> [*] : 原子 killpg(stage1) + killpg(stage2)
```

### 3.4 方案 A 与方案 B 端到端时序图

```mermaid
sequenceDiagram
    autonumber
    participant Client as 浏览器 (hls.js)
    participant Worker as 远端 Worker (S8)
    participant S1 as Stage1 FFmpeg (0~20s, 1s)
    participant S2 as Stage2 FFmpeg (20s~EOF, 4s)

    alt 方案 A: ramp_segment (MPEG-TS 单进程递增)
        Worker->>S1: ffmpeg -g 30 -f segment -segment_times 1,2,4,6,9,12,16,20,24,...
        S1-->>Worker: seg_00000.ts (1s, ~2.4s就绪) -> seg_00001.ts (1s) -> seg_00002.ts (2s) -> ... -> 4s长片
        Client->>Worker: GET playlist.m3u8?pt=... (单清单，无 Discontinuity)
    else 方案 B: ramp_two_stage (fMP4 / TS 双阶段拼接)
        Worker->>S1: 启动 Stage1 (-ss start -t 20, -hls_time 1, dir=s1/)
        S1-->>Worker: s1/seg_00000.m4s 就绪 (~2.4s 极速出画)
        Worker->>S2: 后台异步启动 Stage2 (-ss start+20, -hls_time 4, dir=s2/)
        Client->>Worker: GET playlist.m3u8?pt=...
        Worker->>Worker: TwoStageDiscontinuityPlaylistMerger 合并 s1/index.m3u8 + #EXT-X-DISCONTINUITY + s2/index.m3u8
        Worker-->>Client: 返回统一无缝 m3u8 (自动注入 ?pt= 票据)
    end
```

---

## 4. 关键工程细节与安全边界

1. **方案 A（`ramp_segment`）切点序列生成**：
   - 前 20 秒递增时间点：`[1, 2, 4, 6, 9, 12, 16, 20]`（对应分片时长 `1, 1, 2, 2, 3, 3, 4, 4` 秒）。
   - 20 秒后按 `4s` 递增直至 `min(duration, 14400)`（上限 4 小时，避免命令行参数超长；若 `duration` 未知则默认生成至 `7200s`）。
   - 配合 `-g 30 -keyint_min 30 -sc_threshold 0`（1 秒关键帧对齐），确保每个切点都有精准 IDR 帧。
2. **方案 B（`ramp_two_stage`）虚拟清单合并规范**：
   - 目录隔离：`s1/` 存放阶段 1 分片（URL 映射 `segments/s1_init.mp4`、`segments/s1_seg_00000.m4s`），`s2/` 存放阶段 2 分片（URL 映射 `segments/s2_init.mp4`、`segments/s2_seg_00000.m4s`）。
   - `EXT-X-TARGETDURATION` 取 `max(s1_target, s2_target)`（即 `4`），严格符合 RFC 8216。
   - 仅当 `s1` 结束（含 `#EXT-X-ENDLIST`）且 `s2` 已生成至少 1 个分片时，在合并清单中剥离 `s1` 的 `#EXT-X-ENDLIST`、插入 `#EXT-X-DISCONTINUITY` 与 `s2` 的 `#EXT-X-MAP` 及分片行；仅当 `s2` 结束时才追加最终 `#EXT-X-ENDLIST`。
   - **进程组双清理**：`_terminate_session` 必须同时 `killpg(sess.proc)` 与 `killpg(sess.stage2_proc)`，彻底杜绝 Seek/关闭时残留 Stage2 孤儿进程。
3. **短片自动豁免**：当视频剩余时长 `<= 24s` 时，方案 B 自动退化为单阶段 `1s` 切片，避免无意义拉起 Stage2。

---

## 5. 软件工程全流程实施与验收门禁

| 阶段 | 交付物 | 涉及文件 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **Phase 1: Worker 双策略实现** | `SingleProcessRampSegmentStrategy`（方案 A）+ `TwoStageStitchRampStrategy` & `PlaylistMerger`（方案 B）+ 双进程安全回收 | `plugins/remote-transcode/worker.py`<br>`plugins/remote-transcode/tests/test_worker.py` | 单测覆盖递增切点生成、双阶段清单合并、`#EXT-X-DISCONTINUITY` 与 `?pt=` 注入、双进程清理 |
| **Phase 2: 后端与前端策略透传** | `HlsTranscodeTuning` 与设置页新增 `ramp_segment` / `ramp_two_stage` 选项，`auto` 按封装自动路由 | `RemotePlaybackRoutingStrategy.cs`<br>`mediaTranscodePrefs.js`<br>`SettingsMediaTab.js` | 前端门禁 `frontend-gate.cjs` 全绿 |
| **Phase 3: 真机链路追踪 A/B 验收** | 在 `pfd70 ↔ S8` 上用 4K 120fps MKV 对照 `fixed 2s` vs `方案 A (ramp_segment)` vs `方案 B (ramp_two_stage fMP4)` | `scripts/accept-ramp-segmentation-ab.py` | 方案 A 与方案 B 均实现 **~2.4s 首片出画**，20s 后自动切为 **4s 长片**，零孤儿进程 |
