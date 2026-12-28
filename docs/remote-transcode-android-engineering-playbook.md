# 远程转码（WebToolForLinux + MobileTool Android）工程指导经验书

> 适用范围：LWT（`WebToolForLinux`）在线 HLS 调度/代理/播放器 ↔ MobileTool Android（`MediaCodec + EGL` 零拷贝 GPU 节点，本轮实测设备 Samsung Galaxy Tab S8 / Android 16 API 36）。
> 配套材料：[审查与演进设计](./remote-transcode-mobiletool-review-and-design.md)、[双容器兼容与智能协商方案](./remote-transcode-dual-container-ts-and-negotiation-plan.md)、[Android FFmpeg 集成调研与结论](./mobiletool-android-ffmpeg-evaluation-and-lessons.md)。
> 写法约定：每条经验都必须能落到「门禁 / 脚本 / 契约文件」上；无法自动化或无法复现的实验结论一律降级为「实验能力」，不得写成放量承诺。

---

## 1. 分析与处理流程

### 1.1 分层定位链路（严格自外向内，禁止跳层猜因）

远程转码的故障现象几乎总是「浏览器不出画」，但报错点分散在 5 个层。定位顺序固定为自外向内，每层都有**唯一可判定的证据**，任何一层未取到证据就不得下结论。

| 层 | 关注点 | 判定证据 | 常见误判 |
| --- | --- | --- | --- |
| L1 协议/调度 | 会话路由、`route/playbackRoute/fallbackReason`、票证 `?pt=`、释放竞态 | `POST /api/Files/Hls/Session` 返回 `route=="remote"` 且 `playbackRoute=="direct"` 且 `fallbackReason==""` | 把「代理 3-Hop」或「静默回退本机 CPU」当成远端成功 |
| L2 容器协商 | 请求 `container` 归一化、远端 422 `unsupported_plan`、协商重试一次 | 请求体实际下发的 `container` 值；422 后协商结果 `EffectiveContainer` | 把 422 当「节点故障」直接切本机 CPU |
| L3 硬件编解码 / EGL | 解码器、编码器、`Surface` 输入模式、纹理时间戳 | 会话 `videoDecoder/videoEncoder`、进度 `Speed`、首片可解码 | 把「HEVC 输入解码通过」解读成「HEVC 输出通过」 |
| L4 封装器 | `init.mp4 + seg_*.m4s`（fMP4）或 `seg_*.ts`（188B TS）、PAT/PMT/CRC32、tfdt/trun | `ffprobe -count_frames` 对 `init + seg_00000` 可解出帧 | 只 `ffprobe` 播放列表而不解码首片 |
| L5 浏览器 MSE 验收 | `videoWidth/Height>0`、`readyState>=3`、`buffered>0`、`mediaError===null`、无 fatal hls.js | 真机/真浏览器实播推进秒数与 `waitingMs` 占比 | 用 ffprobe 通过替代 MSE 通过（片段时间戳故障曾在 ffprobe 通过时暴露） |

**流程总图**

```mermaid
flowchart TD
    A["现象：浏览器黑屏 / 卡顿 / 无声音"] --> B{"L1 调度：route=remote 且 playbackRoute=direct 且 fallbackReason 为空?"}
    B -- 否 --> B1["查票证 ?pt= / 代理 3-Hop / 释放竞态 / 节点池选择"]
    B1 --> B2["LWT 侧修复后可复现则回 L1"]
    B -- 是 --> C{"L2 协商：下发 container 是否已归一化?"}
    C -- 否 --> C1["查 HlsTranscodeTuning.Normalize 缺省 fmp4 / hevc 强制 fmp4"]
    C -- 是 --> D{"远端是否 422 unsupported_plan?"}
    D -- 是 --> D1["走 PreferRemoteFmp4NegotiationStrategy 重试一次"]
    D1 --> E
    D -- 否 --> E{"L3 硬件：首片是否可解码且 Speed >= 1.0?"}
    E -- 否 --> E1["查解码器/编码器选择、EGL 纹理时间戳、温控 Throttled、CodecException"]
    E -- 是 --> F{"L4 封装：init+首片 ffprobe -count_frames 有帧?"}
    F -- 否 --> F1["查 Annex-B/avcC、CSD(SPS/PPS/VPS)、PAT/PMT/CRC32、tfdt/trun"]
    F -- 是 --> G{"L5 MSE：videoWidth>0 / readyState>=3 / buffered>0 / 无 fatal?"}
    G -- 否 --> G1["查分片时间戳连续性、音画同步、Seek 语义、hls.js 配置"]
    G -- 是 --> H["验收通过：记录 Speed / waitingMs 占比 / 温度"]
```

### 1.2 会话状态机（Android 侧 `TranscodePipelineState`）

Android 侧状态机是本轮定位「首片不就绪」「释放竞态」的主骨架；LWT 只通过**能力查询 + 显式 phase/revision/releasePending** 观察它，不猜内部状态。

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Initializing: 创建会话（解析契约 / 选取轨道 / 分配输出目录）
    Initializing --> ConfiguringEgl: MediaCodec 解码器 + Encoder Surface 就绪
    ConfiguringEgl --> Running: EGL 渲染器开始产帧
    Running --> ReadyStreaming: 首片落盘且 CSD(AVC/AAC) 齐备
    Running --> Failed: CodecException / 无有效流
    ReadyStreaming --> Throttled: 领先窗口超过 throttleAheadSeconds
    Throttled --> ReadyStreaming: 消费者追上来
    ReadyStreaming --> Releasing: DELETE / 租约到期
    Running --> Releasing: 客户端中途关闭
    Throttled --> Releasing: 释放
    ReadyStreaming --> Completed: FinalizeStream（EOS 后尾片收尾）
    Completed --> Releasing: 租约回收
    Releasing --> [*]
    Failed --> [*]
```

要点：
- **首片只在「写样本 + CSD 齐备」后才进入 `ReadyStreaming`**；只在 EOS 刷首片的短片会一直报 preparing（见审查 P0-3）。
- **释放必须两段化**：`Releasing` 期间不再发新租约、已删除查询返回 404；新增 `phase / revision / releasePending`，旧 `DELETE` 可立即确认受理，新客户端按能力查询释放完成。
- 浏览器侧独立维护 `Idle → Attaching → Playing ↔ Buffering → Ended / Error`，Seek 或切源递增 `generation`，**只有视频时间真实推进且画面解码成功**才能宣告实播通过。

### 1.3 单次定位的硬规则

1. **先取证据再改代码**：本轮的每一次结论都对应一条命令输出（PID、`Speed`、`waitingMs`、`exit=159`、`Unknown encoder 'h264_mediacodec'`），没有输出就没有结论。
2. **区分三种「失败」**：端口拒连（进程已死/沙箱）、HTTP 503（服务在但排队/资源不足）、业务拒绝 400/403/422（契约不符）。三者成因与修复完全不同，禁止合并成「远端不可用」。
3. **不重打包能查的就不重打包**：所有 Android 侧调优参数走 `debug` 对象（见 §2.3）。
4. **一次只动一层**：改完 L2 不顺手改 L4；否则 MSE 复现失败时无法归因。

---

## 2. 经验技巧

### 2.1 复用现有基础设施优先于引入新库

本轮最具复用价值的判断是：**「能不能不引入新二进制就把格式缺口补上」**。顺序固定为：

1. **已有平台 API 是否够用**：Android `MediaCodec` 已能解 VP9/HEVC/AAC，缺的是「非 AAC 音轨 → AAC」与「TS 封装」，两者都能用平台 API + 纯托管代码补齐。
2. **已有第三方库是否够用**：`Media3 FragmentedMp4Muxer`（1.11.1）处理 AVC/AAC 直通与 fMP4 片段，已在用则继续用，只在适配层补 `tfdt` 补偏移、`tfhd` 重定位、`trun` 修正。
3. **才考虑新增二进制**：只有在「Android NDK 自行交叉编译，且同时开启 `--enable-mediacodec --enable-jni`」的前提下才允许把 FFmpeg 引入 APK。

判据必须写成**可测数字**，不接受「差不多能播」：

| 候选 | 关键实测数字 | 结论 |
| --- | --- | --- |
| 静态 `linux-arm64` FFmpeg 7.0.2（glibc，+49 MB） | App 沙箱内 `exit=159`（=128+31 SIGSYS） | **禁用**：glibc 静态二进制触发 Android App seccomp 禁用 syscall |
| `ffmpeg-kit-16kb:6.1.2`（+15 MB） | 进程内可跑但 `Unknown encoder 'h264_mediacodec'`，无 `libx264`（`-preset/-crf` 报错） | **不可用**：未开 `--enable-mediacodec`，也不含 GPL 编码器 |
| `ffmpeg-kit-full-gpl:8.1.9`（+36 MB） | 446 MB 4K WebM **4.72s 首片就绪并直连出画**，但 Chromium MSE 仅 **~0.25x**（46.8s 推进 9.6s，持续缓冲） | **弃用**：通用预编译包未开 `--enable-mediacodec --enable-jni`，4K VP9 软解 + `libx264` 软编在手机端 CPU 算力不足，兜底无实用意义 |
| 自建 `MediaCodecAudioTranscoder` + 纯 C# `MpegTsHlsMuxerAdapter` | 无需新增原生库，全程 GPU 零拷贝，`dotnet test` + `ffprobe` 可全自动验证 | **采纳** |
| S8 Termux FFmpeg 9.1（外部节点 `18120`） | 支持 `h264_mediacodec` 硬编 + 全格式解码，0 MB 不进 APK | **保留为外部兜底节点**，不并入 APK |

### 2.2 与业界主流方案的对照定位

| 方案 | 容器/封装能力 | 硬件路径 | 在本项目里的正确定位 |
| --- | --- | --- | --- |
| **Jellyfin** | 服务端转码，客户端只负责播放，靠服务端 profile 打洞 | 服务端 GPU | 只借它的**「能力声明驱动转码决策」思路**（`/v1/capabilities` → 规划），不搬其实现 |
| **Plex** | 同样服务端决策，客户端上报能力档位（profile level 决定码率上限） | 服务端 GPU | 只借它**「客户端上报 vs 服务端探测」的分层**：LWT 探测 worker 能力，浏览器声明 MSE 能力 |
| **Media3（`Transformer` + `FragmentedMp4Muxer`）** | 仅 fMP4，MSE 首选 | `MediaCodec` 硬解硬编 | **已是 fMP4 首选实现**；格式支持以锁定版本的本机 .NET 绑定 + 设备结果为准，不以在线文档为准 |
| **FFmpegKit** | 容器/编码器最全 | 除非自编译，否则**无硬编** | **APK 内不采用**（见 §2.1）；仅当自建 NDK 编译开启 mediacodec/jni 才可重新评估 |
| **Termux（FFmpeg 发行版）** | 全格式、全容器 | 发行版已开 `--enable-mediacodec` | **作为 LWT 节点池的外部补充节点**，不打包、不占 APK 体积 |

由此形成的**分层分工**（写进契约，不靠人记）：
- 手机 APK 只保证「**硬件可解 + 硬件可编 + fMP4/TS 双容器**」这一条 100% GPU 路径；
- 超出手机硬件规格的片源（4K VP9 超规格、AC3/DTS、AV1 等）由 LWT **调度池**自动切到桌面端/本机 FFmpeg 或 S8 Termux 节点；
- 任何「手机端软解/软编兜底」都不作为可放量能力。

### 2.3 免打包动态调试参数 `debug` 的使用范式

目的：把调优实验从「改代码 → 2 分钟构建 + 安装」压缩为「改 JSON 字段 → 重建会话」。

**契约**（`RemoteTranscodeContracts.cs`，唯一入口）：
```
POST /v1/hls/sessions
{ ..., "debug": { "decoder_name", "encoder_name", "operating_rate",
                  "priority", "startup_segments", "fps", "bitrate_bps",
                  "use_range_proxy" } }
```
- 宿主侧 `RemoteTranscodeHttpServer` 把 `debug` 对象解析为 `TranscodeDebugOptions` 并挂到 `TranscodeSessionRequest.Debug`；
- 适配器侧 `MediaCodecEglZeroCopyAdapter` 通过 `_req.Debug` 消费，例如 `dbg?.BitrateBps` 覆盖码率、`dbg?.TargetFps` 覆盖帧率、`dbg?.UseRangeProxy == true` 才启用 Range 代理；
- **默认安全**：所有字段都是可空/保守默认值，缺省行为与「无 debug」完全一致。

**使用范式（三条铁律）**
1. **只加可空参数，不改生产路径**：新参数必须允许「不传即旧行为」，否则就是把调试开关写成了业务开关。
2. **可控开关替代硬编码常量**：本轮把「单次 HTTP 响应截断 2 MiB」从默认行为改为**默认关闭、仅 `debug.use_range_proxy: true` 启用**（见 §4 根因 B）。
3. **调优结论必须沉淀成调用方脚本里的默认值或注释**：临时 JSON 只在会话里有效，不落盘就等于没做过。

### 2.4 其他可复用技巧

- **双容器验收用环境变量而非改脚本**：`LWT_CONTAINER=fmp4|mpegts` 贯穿 e2e 与浏览器脚本（见 §3），保证同一套断言可跑两种封装。
- **拒绝语义共享用例文件**：`plugins/remote-transcode/tests/hls-rejections.json` 同时描述 python 与 android 两侧期望，任何一侧改语义都要同步该文件。
- **能力探测必须容错多形态**：`/v1/capabilities` 的 `encoders` 存在 `Object`（`{hevc:[...]}`）与 `Array`（`["libx265"]`）两种历史实现，解析端必须同时兼容（这是 G1 门禁的核心）。

---

## 3. 通用脚本

### 3.1 脚本清单与标准用法

| 脚本 / 契约文件 | 职责 | 标准用法 |
| --- | --- | --- |
| `scripts/deploy-mobiletool-s8.sh` | 一条命令完成「单测 → 构建 arm64 APK → 安装 → 启动 remote.transcode(18121)」 | `ADB_SERIAL=10.126.1.22:5555 S8_HOST=10.126.1.22 S8_PORT=18121 bash scripts/deploy-mobiletool-s8.sh`；只重装不构建 `SKIP_BUILD=1`、只装不跑单测 `SKIP_TESTS=1`、`MOBILETOOL_DIR` 可指向 Android 仓库 |
| `scripts/accept-mobiletool-gpu-e2e.py` | 走 LWT `/api/Files/Hls/Session` 全链路（POST + GET 轮询），断言 `route=="remote"` / `playbackRoute=="direct"` / `fallbackReason==""`，直连 fetch `init.mp4 + seg_00000.m4s`，`ffprobe -count_frames` 验首片可真解码 | `LWT_CONTAINER=fmp4 LWT_ROUNDS=2 python3 scripts/accept-mobiletool-gpu-e2e.py [videoPath]`；可 `LWT_ADB_SERIAL=` 采集设备侧证据；`LWT_ROUNDS` 取值 `2..100` |
| `scripts/accept-mobiletool-gpu-browser.mjs` | 真 Chromium + hls.js + MSE 实播验收：加载跨域 2-Hop direct 流（CORS + HMAC `?pt=`），断言 `videoWidth>0 / videoHeight>0 / readyState>=3 / buffered>0 / mediaError===null` 且无 fatal hls.js | `node scripts/accept-mobiletool-gpu-browser.mjs [videoPath]`；`LWT_CONTAINER=mpegts` 验 TS；`LWT_PLAYER_UI=1` 走真实 FilesView+播放器；`LWT_NARROW=1` 窄屏；`LWT_PROXY=1` 强制代理播放列表；`LWT_PLAY_SECONDS=125` 长时实播 |
| `plugins/remote-transcode/tests/hls-rejections.json` | **两侧共享拒绝契约**：每条 `{request, python, android}` 期望状态码 | 由 `plugins/remote-transcode/tests/test_worker.py` 直接读取驱动参数化用例；Android 侧新增拒绝分支时必须同步此文件（`allow_transcode=false` 为 `python 403` vs `android 422` 的已知差异） |
| `scripts/verify-remote-transcode-gates.mjs` | **本轮新增的共性根因门禁**（G1/G2/G3，静态，零依赖） | `node scripts/verify-remote-transcode-gates.mjs`；`--android-repo <path>` 或 `LWT_ANDROID_REPO` 覆盖 Android 仓库位置；Android 仓库不可访问时 G3 显式 SKIP 而非失败 |
| `scripts/check-remote-transcode-gates.mjs` | 既有 12 类运行时/契约静态门禁（AOT、manifest 占位符等） | `node scripts/check-remote-transcode-gates.mjs` |

### 3.2 组合回归命令（按改动面选择最小集合）

```bash
# A. 只改 Android 转码/封装：单测 + S8 部署 + 双容器 e2e
bash scripts/deploy-mobiletool-s8.sh
LWT_CONTAINER=fmp4   LWT_ROUNDS=2 python3 scripts/accept-mobiletool-gpu-e2e.py
LWT_CONTAINER=mpegts LWT_ROUNDS=2 python3 scripts/accept-mobiletool-gpu-e2e.py

# B. 只改 LWT 调度/协商：静态门禁 + 双容器 e2e（无需重新部署 APK）
node scripts/verify-remote-transcode-gates.mjs
node scripts/check-remote-transcode-gates.mjs
LWT_CONTAINER=fmp4   python3 scripts/accept-mobiletool-gpu-e2e.py
LWT_CONTAINER=mpegts python3 scripts/accept-mobiletool-gpu-e2e.py

# C. 出版本前完整验收：门禁 + 双容器 + 浏览器 MSE + 长时实播 + 真实 UI
node scripts/verify-remote-transcode-gates.mjs
LWT_CONTAINER=fmp4   python3 scripts/accept-mobiletool-gpu-e2e.py
LWT_CONTAINER=mpegts python3 scripts/accept-mobiletool-gpu-e2e.py
LWT_CONTAINER=fmp4   node scripts/accept-mobiletool-gpu-browser.mjs
LWT_CONTAINER=mpegts node scripts/accept-mobiletool-gpu-browser.mjs
LWT_PLAY_SECONDS=125 LWT_CONTAINER=fmp4 node scripts/accept-mobiletool-gpu-browser.mjs
LWT_PLAYER_UI=1      node scripts/accept-mobiletool-gpu-browser.mjs
```

`hls-rejections.json` 的回归入口是 python 侧单测，独立跑法：
```bash
python3 -m pytest plugins/remote-transcode/tests/test_worker.py -k reject
```

**组合原则**：静态门禁（秒级、零依赖）先跑，能挡住绝大多数契约漂移；真机脚本只在门禁通过后跑，避免把「契约漂移」误判成「设备故障」。

---

## 4. 典型问题与解法（按共性根因合并）

> 以下按**共性根因**归类，不按时间顺序。每条给出「症状 → 根因 → 解法 → 固化门禁」。

### 根因 A：跨实现协议/契约漂移

同一份 JSON 契约被 python worker、Android worker、LWT 调度三处分别解析，历史实现各自演化，于是同一字段有三种读法。

| 漂移点 | 症状 | 根因 | 解法 |
| --- | --- | --- | --- |
| `encoders` **Array vs Object** | 能力探测把设备判成「无硬编」，直接回退本机 CPU | 一侧发 `["libx265"]`，另一侧按 `{hevc:[...]}` 读 | 解析端双形态兼容：`encs.ValueKind == JsonValueKind.Object` 与 `== JsonValueKind.Array` 各一条分支 |
| `container` **缺省 `mpegts` vs `fmp4`** | 无谓回退本机 CPU；或 TS 请求打给只支持 fMP4 的 Android 节点 | 两侧缺省值不同，且未做归一化 | `HlsTranscodeTuning.Container` 缺省 `"fmp4"`；`Normalize` 把 `空/缺省/mpegts 大小写/未知值` 全部归一化为 `fmp4`，`hevc` 输出**强制** `fmp4`，只有显式 `mpegts` 才保留 |
| `start` / `start_time` 冲突 | 静默错起点（Seek 不准或从 0 起播） | 一个请求同时带两个同义字段且取值不同，实现各自取其一 | 统一为「两者同时出现且不等 → **400** 拒绝」；`start` 优先、`start_time` 作为兼容别名（见 `hls-rejections.json` 首条） |
| 播放列表 `segments/` **路径前缀** | 浏览器请求 404 / 直连取片失败 | fMP4 与 TS 两套 muxer 生成的条目带或不带 `segments/` 前缀，播放列表改写规则各写一份 | worker 侧统一前缀补齐（不重复加 `segments/`），LWT 侧用正则 `^(?:segments/)?(init\.mp4\|seg_\d{4,6}\.(?:ts\|m4s))$` 同时接受两种写法 |
| `/v1/capabilities` 字段缺失导致 422 | 无谓回退本机 CPU | 旧偏好/遗留客户端请求 mpegts，Android 节点只出 fMP4 直接回 422 | LWT 识别 422 → `PreferRemoteFmp4NegotiationStrategy` 协商出 `EffectiveContainer` → 以 `negotiated.Negotiated` 判定**只重试一次**，成功则不回退本机 CPU；保留 `StrictContainerStrategy` 给显式严格场景 |

**固化门禁 G1（`scripts/verify-remote-transcode-gates.mjs`）**：校验 `VideoHlsStreamService.cs` 对 `/v1/capabilities` 的 `encoders` 同时兼容 Object 与 Array、`tuning.Container` 真正下发、422 分支调用协商并把 `EffectiveContainer` 写回请求体；校验 `RemotePlaybackRoutingStrategy.cs` 的缺省 `fmp4`、空值归一化、hevc 强制 `fmp4`、显式 `mpegts` 保留、双协商策略并存。

**固化门禁 G2**：校验 `hls-rejections.json` 结构（`request` + 整型 `python`/`android`，且覆盖 start 冲突、非法 `segment_seconds`、`allow_transcode=false` 与 `android=422` 差异）并被 `test_worker.py` 真实消费；校验两个验收脚本都支持 `LWT_CONTAINER` 双容器。

### 根因 B：Android 硬件/沙箱边界

边界不在代码里，在 SoC 物理规格、seccomp 沙箱和系统网络栈里；代码只能**绕开并声明**，不能靠调参突破。

| 边界 | 症状 | 根因 | 解法 |
| --- | --- | --- | --- |
| 高通骁龙 835 Venus HEVC 硬解物理规格为 **4K60** | S8 4K120 HEVC 冷机首轮 105.9s 前无卡顿（`waitingMs=3901ms`，占比 **3.02%**）；连续热机约 **68s** 触发 SoC 温控降频后占比升至 **6.98%–7.87%** | 超出硬解规格 + 热预算耗尽 | 把 S8 的 4K120 HEVC 归类为**实验能力**，不作为 `< 1%` 放量门槛；调度层按规格拒绝/降级，设备侧出现 `Throttled` 时不谎报通过 |
| 4K VP9 `CodecException` | 4K VP9 首片直接抛 `CodecException` | 手机硬件解码器不支持该规格组合 | 越界片源交给 LWT 调度池的桌面端/本机 FFmpeg 或 S8 Termux 节点（`18120`），**APK 内不做软解兜底** |
| glibc 静态 FFmpeg | `adb shell` 下可正常跑，App 沙箱内立刻崩溃 **exit=159** | `159 = 128 + 31 (SIGSYS)`：glibc 静态二进制调用 Android App seccomp 禁止的 syscall | 禁止在 App 进程内拉起 glibc 静态二进制；只允许 Bionic/NDK 编译产物 |
| 预编译 FFmpegKit 未开 `--enable-mediacodec` | 能出片但 Chromium MSE 只有 **~0.25x**（46.8s 推进 9.6s，持续缓冲）；`Unknown encoder 'h264_mediacodec'` | 通用预编译包未开 `--enable-mediacodec --enable-jni`，走 CPU 软解 4K VP9 + `libx264` 软编 | 弃用为兜底；若确需 APK 内嵌 FFmpeg，前提是**用 NDK 自编译并同时开启 `--enable-mediacodec --enable-jni`** |
| MediaHTTPConnection 14s WebM 探头 | WebM 头部探测耗时约 **14s**，首片就绪长尾 | 系统 HTTP 栈握手/跨域探测开销 | 对 WebM 走直连 URL（原生 `MediaExtractor` URL）路径并容忍更长首片预算，不重试放大 |
| 单次响应截断 **2 MiB Range** | 能加速 WebM 头部探测，但 `MediaExtractor` 顺序读大 MKV 时卡住并触发超时回退 | Range 代理的截断策略对大文件顺序读是负优化 | 改为**默认关闭**，仅 `debug.use_range_proxy: true` 按需启用（这正是 §2.3 动态调试参数的标准用例） |

**固化门禁 G3（Android 端红线，仅当 Android 仓库可访问时执行）**：`MobileTool.Host.Android.csproj` 不得引入 FFmpegKit AAR 或任何 ffmpeg 原生包，`NativeLibs/` 下不得投放 `ffmpeg|libavcodec|libavformat|libswscale` 类 `.so`；`MediaCodecEglZeroCopyAdapter.cs` 必须通过 `_req.Debug` 消费 `TranscodeDebugOptions` 字段（`UseRangeProxy/BitrateBps/DecoderName/EncoderName/TargetFps/StartupSegments` 至少一项）；`RemoteTranscodeContracts.cs` 必须定义 `TranscodeDebugOptions` 且 `TranscodeSessionRequest` 必须携带 `Debug`；`RemoteTranscodeHttpServer.cs` 必须解析请求体 `debug` 对象并接受 `mpegts`。

### 根因 C：媒体封装与音轨兼容

Android 平台**没有原生 TS Muxer**，也没有「任意音轨直通」能力；这两点合起来决定了「为什么必须自己写封装与音频转码」，而不是再找一个库。

| 问题 | 根因 | 解法 |
| --- | --- | --- |
| 非 AAC/Opus 音轨直通失败（1080×1920 VP9+Opus 等片源无声） | 输出容器要求 AAC（fMP4 与 TS 都需要 ADTS/`mp4a`），AAC 之外的音轨无法直通（Opus 亦不能直通） | 新增原生 `MediaCodecAudioTranscoder.cs`：`MediaCodec` 解码 → PCM → `MediaCodec` 编码 **AAC-LC**（`audio/mp4a-latm`、`AacObjectLC`、输出含 `csd-0`），与 GPU 零拷贝视频管线**并行**运行；输出原始 AAC 帧同时兼容 fMP4 与 MPEG-TS |
| Android 无原生 TS Muxer（请求 `mpegts` 旧客户端只能 422 或退回本机 CPU） | 平台只提供 `Media3 FragmentedMp4Muxer`（fMP4） | 新增**纯 C# `MpegTsHlsMuxerAdapter`**（位于纯 .NET 的 `MobileTool.Plugin.RemoteTranscode`，无 Android 依赖）：`MpegTsPacketWriter` 负责 **188 字节固定包长 + PAT/PMT/CRC32/PES/PCR/ADTS**、90kHz 时基，`MpegTsSegmentFsm` 管分片状态机；HLS v3 无 `EXT-X-MAP`，每个 `.ts` 独立携带 PAT/PMT 与 IDR 关键帧 |
| 为什么 TS 能保持 100% GPU 零拷贝 | `Surface` 输入模式下 `MediaCodec` H.264 编码器输出的**本来就是 Annex-B**（`00 00 00 01`），正是 TS PES 载荷所需原生格式 | 只在 CPU 侧对压缩后的比特流（~5 Mbps ≈ 600 KB/s）做 188B 包封装，**无像素拷贝、无二次转码**，CPU 占用 `< 1%`；并在封装器中缓存 `CodecConfig` 帧、校验起始码，异常流立即进入 `Faulted` 由 LWT 优雅回退 |
| 首片/尾片与 CSD 缺失 | HEVC 输出只在 VPS/SPS/PPS 齐全时才写 `hvcC`；只在 EOS 刷首片的短片一直 `preparing` | 只在「写样本 + CSD 齐备」后才置 `ReadyStreaming`；发布前校验初始段与终态；未验证的输出先关闭开关 |
| 片段时戳故障 | `ffprobe` 通过但 Chromium MSE 出问题 | 适配层补 `tfdt` 偏移、重定位 `tfhd`、修正 `trun`；**验收必须以 MSE 实播为准**，ffprobe 只作交叉检查 |

**LWT 自动协商策略协作关系（根因 A 与 C 的接缝）**：显式 `mpegts` 请求先给 Android 节点；节点支持 TS（方案 B）则直连零拷贝，节点不支持则回 422，LWT 用 `PreferRemoteFmp4NegotiationStrategy` 协商 `fmp4` 重试一次，只有在协商也失败时才回到 `LocalFallback`。这样「旧偏好请求」不再无条件击穿本机 CPU 回落。

`LocalFallback` 触发条件必须收敛为：远端 `422/503/超时`（且协商未成功）。

### 4.1 根因 → 门禁映射表

| 根因 | 门禁 | 覆盖位置 |
| --- | --- | --- |
| A 跨实现契约漂移 | **G1** `G1-RT-CAPABILITY-PARSE-CONTRACT` | `VideoHlsStreamService.cs`（encoders 双形态、container 下发、422 协商重试）、`RemotePlaybackRoutingStrategy.cs`（缺省 fmp4 / hevc 强制 fmp4 / 显式 mpegts 保留 / 双策略） |
| A + C 双容器与拒绝语义 | **G2** `G2-RT-DUAL-CONTAINER-CONTRACT` | `hls-rejections.json` 结构与被消费、`accept-mobiletool-gpu-e2e.py` / `accept-mobiletool-gpu-browser.mjs` 的 `LWT_CONTAINER`、`deploy-mobiletool-s8.sh` 存在性 |
| B + C Android 端红线与调试参数 | **G3** `G3-RT-ANDROID-RED-LINE` | `MobileTool.Host.Android.csproj`（禁 FFmpegKit/glibc 静态 FFmpeg）、`NativeLibs/`（禁 ffmpeg `.so`）、`MediaCodecEglZeroCopyAdapter.cs`（`_req.Debug` 消费）、`RemoteTranscodeContracts.cs`（`TranscodeDebugOptions`）、`RemoteTranscodeHttpServer.cs`（`debug` 解析 + `mpegts` 接受） |

> 所有门禁均为静态断言，秒级完成、零外部依赖；Android 仓库不可访问时 G3 输出 `⏭️` 跳过而不判定失败，保证在纯 LWT 环境里门禁仍可执行。
