# 远程实时转码与视频播放 — 全链路根治优化与扩展性总方案

> 文档日期：2026-12-23  
> 适用范围：LinuxWebTool（LWT）主程序、`plugins/remote-transcode` Worker 及前端视频播放器。  
> 设计原则：**优先复用现有基础设施与成熟开源库**，拒绝重型中间件侵入；按共性根因分阶段落地，每阶段均有可量化真机验收指标。

---

## 一、现状基线与核心瓶颈

### 1.1 已完成基线
- **架构闭环**：`pfd70` / `pfd71` / `prod60` 均已支持热生效远程转码配置（`0600` 持久化、脱敏、一键纳管部署 `AutoSetup`）。
- **已落地的 P0/P1 优化**：工具栏无法唤出根治、`JsonObject` 零反射修复（根治静默回退本地 CPU）、4s 分片、`-fflags +genpts`、峰值码率上限、AAC 音频直通、`SIGSTOP/SIGCONT` 温控节流、后端纯异步 m3u8 代理与 350ms 短缓存、请求取消透传、长视频按活跃续期。

### 1.2 真机实测暴露的剩余核心瓶颈
以只读挂载盘 `r755` 的 **4K 60fps VP9 + Opus WebM（425.8 MB，207.5s）** 为基准：
- **瓶颈 1（最大）**：远端 Android S8 采用 CPU 软解 4K 60fps VP9（4s = 240 帧），首片耗时超过 26s 触发超时回退本地。
- **瓶颈 2**：MPEG-TS + 增长型 `EVENT` 列表需前端 JS remux，且跨区 Seek 仍需杀旧进程冷启动。
- **瓶颈 3**：单节点配置 + Worker 全局单路 `_cancel_all_hls()`，多设备并发观看会互踢；移动节点尚无电量/温度自动摘除保护。
- **瓶颈 4**：10-bit/HDR 色调映射、多音轨/字幕独立提取（SRT/VTT/ASS）与跨设备播放进度同步尚未覆盖。

---

## 二、现有基础设施复用与业界方案对比

| 能力领域 | 现有可直接复用的资产 | 业界标杆与可借鉴库 | 选型决策 |
| :--- | :--- | :--- | :--- |
| **前端 HLS 播放** | 已内置 `hls.js` | `hls.js` 原生支持 fMP4 (CMAF)、VOD 预生成骨架、ABR | **继续复用 `hls.js`**，零新增播放器依赖 |
| **跨机安全取流** | `ResourceTicketService`（`windowed` 票据）+ `/api/Files/Download` | Jellyfin / Plex 需独立媒体库与鉴权 | **继续复用 `windowed` 票据**，零凭据泄露、原生兼容只读挂载 |
| **远端部署纳管** | `RemoteHostStore` + `RemoteHostClientFactory` | Ansible / 手动 SSH | **继续复用 `AutoSetup`**（GZip 压缩下发，兼容 SSH 单包上限） |
| **按需转码与节流** | `plugins/remote-transcode/worker.py` | **Jellyfin**（.NET `DynamicHlsController` + `TranscodingThrottler`）、**go-vod**（按需分片锁） | **借鉴 Jellyfin 与 go-vod 算法**，演进轻量 Worker 协议（`/v1`） |
| **ASS 特效字幕** | 无 | **`jassub`**（libass WASM，Jellyfin 同款） | **按需引入 `jassub`** 前端渲染，彻底避免服务端 CPU 烧录 |
| **重型媒体服务器** | — | 整体部署 Jellyfin / Plex / MediaMTX | **不引入**：与 LWT 文件权限、只读盘及轻量容器定位冲突 |

---

## 三、五大维度根治优化方案

### 3.1 全链路性能优化（存储 → 解码 → 切片 → 代理 → 播放）

1. **全链路硬件解码 + 4K 降帧（解决 4K VP9/HEVC >26s 超时）**
   - Worker 启动前通过 `ffprobe` 识别源视频编码（`vp9` / `hevc` / `h264` / `av1`）与像素格式；
   - **Android 节点**：按源编码自动启用 `-c:v vp9_mediacodec` / `hevc_mediacodec` / `h264_mediacodec` / `av1_mediacodec` 硬件解码；若首片失败则自动回退 CPU 软解。
   - **Linux GPU 节点**：按需启用 `-hwaccel vaapi -hwaccel_output_format vaapi` + `scale_vaapi`（或 `qsv` / `nvdec`）实现显存内零拷贝。
   - **4K 60fps 降帧**：`smooth` 档对 >30fps 的 4K 源在滤镜前端降帧至 30fps，并将首片冷启动分片缩短为 2s（或 4K 源动态首片超时 35s）。
2. **fMP4 (CMAF) 分片 + VOD 预生成骨架**
   - Worker 支持 `-hls_segment_type fmp4`（产出 `init.mp4` + `seg_xxxxx.m4s`），省去前端 JS TS→MP4 remux，并允许 Safari/Edge 原生硬解 HEVC。
   - 借鉴 Jellyfin `DynamicHlsController`：已知总时长时预生成完整 VOD `m3u8` 骨架，浏览器按真 VOD 展示精准进度条；请求未生成分片时由 Worker 按需 seek 生成并响应。
3. **LWT 代理层分片 LRU 缓存**
   - 在 `VideoHlsStreamService` 为远端已拉取分片增加本机磁盘/内存 LRU 缓存（如 512MB 上限），回退拖动与多端回看 0ms 命中。

### 3.2 视频、音频、字幕与封装格式适配

| 类别 | 适配规则 | 实现要点 |
| :--- | :--- | :--- |
| **视频 10-bit / HDR** | SDR 10-bit 强制 `-pix_fmt yuv420p`；HDR10/HLG 启用 `tonemap=hable` 转 BT.709 SDR；Dolby Vision Profile 5 引导外部播放器 | 防止 10-bit 硬编报错与 HDR 画面发灰 |
| **音频直通与混音** | AAC ≤2ch 保持 `-c:a copy`；Opus/AC3/DTS/TrueHD/FLAC 转 AAC 2.0（48kHz）；5.1/7.1 降维加轻量动态范围压缩 | 兼顾吞吐与电影对白清晰度；提供多音轨 `-map 0:a:<idx>` 切换 |
| **字幕零烧录优先** | SRT/VTT 后端秒级抽取 `.vtt` 由 `<track>` 渲染；ASS/SSA 由前端 `jassub` WASM 渲染；仅图形字幕（PGS/VobSub）按需提示烧录或外部播放器 | 避免字幕烧录强制打断硬件管线 |
| **老旧封装** | AVI/FLV/RMVB/M2TS 统一加 `-fflags +genpts -avoid_negative_ts make_zero`；MP4 离线转码统一 `-movflags +faststart` | 消除时间戳跳变与二次 Range 回拉 |

### 3.3 多设备播放端差异化适配

- **iOS / iPadOS (Safari)**：检测原生 HLS 路径，对 WebM/VP9/MKV/Opus 自动走远程 HLS（H.264/HEVC fMP4 + AAC），严格保证 `EXT-X-TARGETDURATION` 对齐。
- **Android 手机/平板**：默认 `smooth`（720p30）抗弱网抖动与省流；全屏单点唤醒工具栏 + 手势交互。
- **桌面端**：默认原画直连或 `hd`（1080p），支持键盘快捷键、画中画（PiP）与播放器内一键切档（原画 / 1080p / 720p 流畅）。
- **TV / 外部播放器**：优先复用 `windowed` 票据一键唤起 Infuse / Kodi / VLC / Nova，零转码直出原画。

### 3.4 多节点算力池与跨端协同（未来扩展性）

1. **多客户端并发防互踢**：将 Worker 全局 `_cancel_all_hls()` 升级为按 `clientId/sessionId` 隔离 + 节点最大并发数（如安卓 1~2 路、N100/GPU 节点 3~4 路），超限时由 LWT 自动调度至下一空闲节点或本地兜底。
2. **多转码节点池 & 能力路由**：将 `remote-transcode-config.json` 扩展为节点列表（支持优先级、能力标签、健康状态），实时播放优先抢占低延迟硬解节点，离线队列走独立 GPU/空闲节点。
3. **移动节点温控与电量保护**：Termux Worker 在 `/health` 上报 `batteryPct` 与 `temperatureC`（复用 `termux-battery-status`），电量 `<20%` 或温度 `>45°C` 自动标记 `draining`，LWT 平滑切走新任务。
4. **跨设备断点续播**：将播放进度轻量同步至 LWT 后端 SQLite（按文件指纹/路径），实现手机 ↔ 平板 ↔ 电脑无缝续播。

### 3.5 可观测性与质量门禁

- **播放器诊断面板增强**：透出命中节点名称、解码器→编码器链路（如 `vp9_mediacodec → h264_mediacodec`）、转码倍率（`speed`）及节流状态。
- **静态门禁扩展**（[`scripts/check-remote-transcode-gates.mjs`](../scripts/check-remote-transcode-gates.mjs)）：新增 `RT-NO-REFLECTION-JSON`，禁止在 `VideoHlsStreamService.cs` 与 `TranscodeQueueService.cs` 中使用无上下文反射版 `JsonSerializer.Serialize`，彻底杜绝静默回退。

---

## 四、分阶段实施路线图与验收标准

| 阶段 | 核心交付 | 量化验收标准 |
| :--- | :--- | :--- |
| **Phase 1（立竿见影）** | ① Worker 硬件解码（`vp9/hevc/h264_mediacodec` + 软解自动回退）+ 10-bit `yuv420p`；② 门禁新增 `RT-NO-REFLECTION-JSON`；③ 播放器内一键切清晰档 | 4K 60fps VP9 WebM（`r755` 样片）在 `pfd70 → S8` 命中远端硬解+硬编，**首片 < 6s、Seek 30s < 5s**、不回退本地 |
| **Phase 2（体验质变）** | ① fMP4 (CMAF) 切片 + VOD 预生成 m3u8 骨架；② 多音轨选择 + SRT/VTT 独立抽取；③ LWT 分片 LRU 缓存；④ 诊断面板透出解码器/编码器/倍率 | 拖动任意进度无全局杀进程重建；回看已播片段代理延迟 **< 20ms**；外挂/内封 SRT 零烧录渲染 |
| **Phase 3（多端与算力池）** | ① 多客户端会话隔离 + 多转码节点池能力路由；② 安卓电量/温度 `draining` 保护；③ SQLite 跨设备断点续播；④ `jassub` ASS 特效字幕与 HDR Tone-Mapping | 双设备并发播放互不踢出；低电量/高温自动摘除切换备用节点；跨设备续播误差 **< 2s** |
