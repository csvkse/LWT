# MobileTool Android 侧 FFmpeg 集成调研、实测记录与架构结论

> 记录日期：2026-12-28
> 测试设备：Samsung Galaxy Tab S8 / S8 节点（`10.126.1.22:18121`，`arm64-v8a`，Android 16 / API 36 沙箱）
> 测试素材：`4K-[3XpFysu_wok].mkv`（1080×1920 VP9+Opus）、`【Zenless Zone Zero MMD】Evelyn - SHAKE IT ...webm`（3840×2160 4K VP9+Opus，446 MB）、`4K120fps MV`（HEVC+AAC，691 MB）

---

## 1. 背景与目标

在排查 MobileTool（Android `MediaCodec + EGL` GPU 零拷贝转码节点）对边缘片源（大体积 4K WebM、非 AAC 音轨等）的兼容性时，依次评估并真机实测了 **3 种 Android 侧内嵌 FFmpeg 方案**，以验证能否在脱离 Termux 的前提下，由单个 APK 通吃全部格式且保持实时硬件性能。

---

## 2. 各版本 FFmpeg 实测对比

| 编号 | 版本 / 来源 | 接入方式 | 体积增量 | S8 真机实测结果 | 根因与结论 |
|---|---|---|---|---|---|
| **1** | **静态 `linux-arm64` FFmpeg 7.0.2**（`johnvansickle` / `eugeneware/ffmpeg-static`，Debian glibc 2.28 编译） | `NativeLibs/arm64-v8a/libffmpeg_cli.so` + `Process.Start` | `+49 MB` | `adb shell` 下可正常运行；**Android App 沙箱内立即崩溃（退出码 `159`）** | `159 = 128 + 31 (SIGSYS)`。glibc 静态二进制调用了 Android App seccomp 沙箱禁止的 Linux syscall，**不可用于 Android App 进程内拉起** |
| **2** | **`io.github.minorlai:ffmpeg-kit-16kb:6.1.2`**（Maven Central，Android Bionic，16KB 页对齐） | `<AndroidLibrary Bind="false" />` + `JNIEnv` 进程内调用（需补 `smart-exception-common/java 0.2.1` 17 KB） | `+15 MB` | 进程内正常执行，**零 seccomp 报错**；但报 `Unknown encoder 'h264_mediacodec'` 且无 `libx264`（`-preset`/`-crf` 报错） | LGPL 精简版，**既未开启 `--enable-mediacodec`，也不含 GPL `libx264`**，无法用于 H.264 转码 |
| **3** | **`dev.ffmpegkit-maintained:ffmpeg-kit-full-gpl:8.1.9`**（Maven Central，Android Bionic，16KB 页对齐，FFmpeg 8.1 GPL） | `<AndroidLibrary Bind="false" />` + `JNIEnv` 进程内调用 | `+36 MB` | 446 MB 4K WebM **4.72s 首片就绪并直连出画**（`1920×1080` + AAC）；但 Chromium MSE 实播仅 **`~0.25x` 实时速度**（46.8s 推进 9.6s，持续缓冲） | 通用预编译包**未开启 `--enable-mediacodec --enable-jni`**，全程走 CPU 软解 4K VP9 + `libx264` 软编 1080p，移动端 CPU 算力不足实时，**软解兜底无实用意义** |
| **对照** | **原版 `com.arthenica:ffmpeg-kit-*`** | Maven Central | — | 下载返回 `404` | 官方已归档并从 Maven Central 下架全部制品 |
| **对照** | **S8 Termux FFmpeg 9.1**（外部独立节点 `18120`） | 独立进程服务（LWT 多节点池） | `0 MB`（不占 APK） | 支持 `h264_mediacodec` 硬编 + 全格式解码 | Termux 发行版编译时开启了 Android `--enable-mediacodec`，可作为 LWT 节点池的外部补充节点 |

---

## 3. 同期验证的其他关键发现

1. **非 AAC 音轨（Opus/MP3/FLAC）根治**：
   - 在 `MobileTool.Host.Android` 新增原生 [MediaCodecAudioTranscoder.cs](file:///data/lwt/works/csharp/Android/MobileTool/src/MobileTool.Host.Android/Transcode/MediaCodecAudioTranscoder.cs)（`MediaCodec` 解码 → PCM → `MediaCodec` 编码 `AAC-LC`），使 `1080×1920` VP9 + Opus（`4K-[3XpFysu_wok].mkv`）无需 FFmpeg 即可全程走 S8 GPU 零拷贝直连。
2. **双容器（fMP4 / MPEG-TS）原生支持**：
   - 新增纯 C# 零依赖 [MpegTsHlsMuxerAdapter.cs](file:///data/lwt/works/csharp/Android/MobileTool/src/Plugins/MobileTool.Plugin.RemoteTranscode/MpegTsHlsMuxerAdapter.cs)，无需 FFmpeg 即可在 GPU 零拷贝链路直接产出 188B 标准 `.ts` 分片（`ffprobe` 验证 `h264 1920×1080` + `aac`）。
3. **`LocalRangeProxyServer` 教训**：
   - 将单次 HTTP 响应截断为 2 MiB 虽然能加速 WebM 头部探测，但会导致 `MediaExtractor` 在大 MKV 顺序读取时卡住并触发超时回退；已改为默认关闭，仅通过 `debug.use_range_proxy: true` 按需启用。
4. **免打包动态调试参数**：
   - 在 `POST /v1/hls/sessions` 新增 `debug` 对象（支持动态覆写 `decoder_name` / `encoder_name` / `operating_rate` / `priority` / `startup_segments` / `fps` / `bitrate_bps` / `use_range_proxy`），避免后续调优反复经历 2 分钟 APK 构建与安装。

---

## 4. 最终架构决策

1. **MobileTool APK 保持纯净 `MediaCodec + EGL` 零拷贝**：已移除全部软编/软解 FFmpeg 包（提交 `MobileTool` `4fc3d3b`），不引入 36–49 MB 的无硬编 FFmpeg 体积负担。
2. **后续若确需 APK 内嵌 FFmpeg 的唯一前提**：必须使用 Android NDK（Bionic）自行交叉编译**同时开启 `--enable-mediacodec --enable-jni`** 的定制 `arm64-v8a` 版本，否则软解/软编在手机端没有实用价值。
3. **当前生产推荐分工**：
   - **主力**：MobileTool（`18121`，GPU 零拷贝 + 双容器 fMP4/TS + Opus→AAC）。
   - **边缘格式兜底**：超出手机硬件解码规格的片源（如 4K VP9、AC3/DTS、AV1），由 LWT 调度池自动切至桌面端/本机 FFmpeg 或 S8 Termux FFmpeg（`18120`）。
