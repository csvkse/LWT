# 媒体播放诊断与格式适配

> 面向开发与运维 Agent 的故障排查、热更新与共性根因门禁方法论，见 [`media-playback-playbook.md`](./media-playback-playbook.md)。本文保留面向使用者的功能说明与验收记录。

## 怎么查回退

打开文件预览的「更多 → 播放诊断」。原画直连不启动 Worker。进入 HLS 后，面板打开期间每次查询完成约 2.5 秒后再取一次状态，关闭时停止。复制按钮包含扩展诊断。节点名称来自会话创建时的 Worker 主机地址或本机环境名称。

|现象|含义|下一步|
|---|---|---|
|远程、回退为否|按选定路径工作，视频 copy 表示重封装|查看音频是否单独转码|
|远端内部降级|仍在 Worker 上执行，首选路径不可用或刚经历过失败|检查尝试历史、进度、同规格路径冷却时间|
|远端转本机|远端创建、轮询或首片失败，已启动本机 FFmpeg|按原因查 Worker、回调地址、输入格式和负载|
|本机、回退为否|未尝试远端|检查远程配置与浏览器播放偏好|
|上次快照|当前查询失败，显示创建会话时的数据|恢复连接后再判断实时速度|

首片时间按当前 FFmpeg 路径计，未包含全部排队和网络耗时。跳转耗时来自播放器进度条操作到播放事件的时间。倍率来自 FFmpeg；缓冲量来自浏览器。初始连接失败时可能没有 Worker 尝试记录。旧 Worker 缺少的新字段无法补测。

## 选轨和格式策略

在「更多」中选择音轨或字幕。音轨切换需要打开流畅模式相关开关，按当前播放时间重建会话。字幕独立于视频，FFmpeg 将文本转成 WebVTT，浏览器以原生 track 显示。跨片重建后按时间偏移重算字幕。ASS/SSA 的复杂排版和字体特效可能丢失。PGS 等图形字幕需外部播放器。

|输入或节点能力|决策|
|---|---|
|常规 H.264 8-bit 与 AAC|在现有尺寸限制内优先重封装|
|选中 AC3、Opus 等音轨|音频转 AAC，视频兼容时可保留|
|VP9、HEVC、AV1、非兼容像素格式|按可用编码器、输入编码和对应解码器选路，输出 H.264 兼容流|
|Main10 SDR|转为 8-bit yuv420p|
|PQ / HLG|组合 zscale 和 Hable tonemap 转 BT.709，缺少滤镜时 Worker 拒绝该路径并交由本机处理。本机也需要对应滤镜|
|Android、Intel、NVIDIA|复用 Worker 硬编试编和 FFmpeg 解码器清单。硬解候选需要运行时验证，失败可换解码或编码路径|

设备能力取自 Worker 的 /v1/capabilities，包含 decoderDetails、filterSupport、hardware。仅在配置的 Worker 与本机之间选择，不跨多个 Worker 调度。HDR 信号以源流元数据为准，未实现 Dolby Vision 专用处理。未引入新的播放依赖。

## 复用和取舍

- 对照 [Jellyfin 编解码支持](https://jellyfin.org/docs/general/clients/codec-support/) 和 [Plex Direct Play 与 Direct Stream](https://support.plex.tv/articles/200250387-streaming-media-direct-play-and-direct-stream/)，保留原画、重封装、仅音频转码、完整转码的分级策略。继续使用 LWT 授权、临时票据及本机兜底。
- [FFmpeg 滤镜](https://ffmpeg.org/ffmpeg-filters.html#tonemap) 在现有进程内处理色调映射。[hls.js](https://github.com/video-dev/hls.js) 和浏览器原生 HLS 继续负责播放。原生 WebVTT 无需额外加载 [JASSUB](https://github.com/ThaUnknown/jassub) 的 WASM 和字体，特效字幕保真需求可另行评估。

## 验收

执行 `node scripts/verify-media-playback.mjs`。需要 Node、Python 3、回环网络、FFmpeg 和 FFprobe，严格模式下缺少目标编码器或 HDR 滤镜会失败。临时样片覆盖 WebM VP9/Opus、AV1/FLAC、双音轨 MKV 与 SRT、Main10、PQ 和 HLG。用 ffprobe 检查首片编码和色彩标记，并用 FFmpeg 解码首片。样片验证软件路径，不能替代各硬件实测、画质评估或浏览器验收。

上线后分别验证远端在线、远端不可用和本机播放；检查切换音轨前后时间位置、字幕跨片同步、关闭诊断后停止请求、剪贴板脱敏以及手机上滚动面板。修改仅在 WebHost、前端和 Worker 更新后全部生效。

## 本轮独立验收

六组真实合成样片及原 Worker 测试共 21 项、播放器测试 5 项、静态规则 5 项全部通过。S8 在临时目录加载新 Worker，读取原 4K60 VP9 WebM，起播 6.76 秒、跳到 30 秒用时 16.65 秒，均为 VP9 MediaCodec → H.264 MediaCodec，音频 AAC。两次均无降级尝试，冷却 0 秒，取样时未节流。各抽三片，首包均为关键帧且可独立解码。进度中的错误分类仍记录了 MediaCodec 或输入告警，单独出现告警不能推断已经回退。计时终点为 Worker 就绪，未测浏览器首帧。
