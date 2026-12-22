# S8 远程 HLS 首片超时调查

基线 `2a10af5`。结论适用于指定 r755 的 4K60 VP9 + Opus WebM、smooth 档、起点 0。**复现了硬件路径长期没有可发布首片，且 Worker 在进程存活时不会主动换路径。** 以前将原因归于 VP9 软解算力不足的解释缺乏依据。

## 真机对照

复用 pfd70 的 Auth/Ticket、windowed 下载、S8 的 v1 会话接口。绕开 WebHost 自动回退，串行创建会话，从发起 POST 开始以单调时钟计时，约每秒 GET 状态，结束 DELETE 本次会话。每组一次，未改服务配置。

|指定分片|会话上报解码 / 编码|创建返回|观察结果|
|---|---|---:|---|
|4 秒|vp9_mediacodec / h264_mediacodec|0.36 秒|26.32、41.96 秒均 preparing|
|2 秒|vp9_mediacodec / h264_mediacodec|0.39 秒|26.21、41.96 秒均 preparing|
|4 秒，prefer_hw=false|默认解码 / libx264|0.39 秒|12.94 秒首次看到 ready，清单 EXTINF 为 4.000000|

硬件两组未见 fallbackReason。上报值表示命令选择，无法证明芯片已输出帧。软件组最后运行，可能受文件缓存影响。它证明同一源可经该通道出片，不能排除网络抖动。12.94 秒是首次观察到清单就绪的时间，未测浏览器首帧、持续倍率和跳转。历史 31.9 秒与跳转 37.4 秒包含本地回退，不能当作解码时间。

## 为什么保护触发

1. [WebHost](../src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs#L772) 创建请求限 10 秒。成功解析后另开 26 秒窗口，每轮先检查状态，再等 250ms 并请求状态，单次请求限 8 秒。最后一次请求可能越界，返回时已过期的 ready 也可能被漏判。失败、非成功响应、解析异常及超时都可能返回 null 并走本机。历史请求缺少分支日志，本次单独验证了持续 preparing 足以触发保护。
2. [Worker](../plugins/remote-transcode/worker.py#L692) 要求清单包含 .ts 且目录有非空五位编号 TS。默认 25 秒观察窗口结束后，降级要求进程已退出。未出片但仍运行时进入 wait，主机随即可能删除会话。两个窗口重叠，不能相加。即使提前退出，当前编码器已是 h264_mediacodec 时，第 758 行附近的编码器不等条件还会跳过软解配硬编的重试。
3. [编码命令](../plugins/remote-transcode/worker.py#L629) 使用普通 scale 和输出 -r，仍有帧转换成本。两次启动均丢弃 stderr，无法区分硬解无帧、缩放或硬编阻塞、关键帧迟到。既有[安卓短测](android-transcode-probe.md#L193)出现过单段。按 [FFmpeg HLS 文档](https://ffmpeg.org/ffmpeg-formats.html#hls-2)，目标时长到达后通常还要等下一关键帧。缩短目标时长没有解决本例，尚不能认定 GOP 是唯一原因。

## 最小定位与修复顺序

- 先复用 [FFmpeg progress](https://ffmpeg.org/ffmpeg.html#toc-Generic-options) 持续消费 stdout，独立排空 stderr，仅保留脱敏错误分类。记录首个输入字节、解码输出、编码输出、首关键帧、TS 关闭、清单发布和主机观察 ready 的相对时间。解码帧用单独短测 showinfo，关键帧用 ffprobe 检查临时输出。严禁记录带票据的 URL。主机分别记录 create_timeout、poll_error、worker_failed、ready_timeout 和取消。
- 固定同一票据范围、滤镜和 GOP，在隔离临时目录对比默认解码与 vp9_mediacodec，各搭配 libx264 和 h264_mediacodec。现有 prefer_hw 同时改变两端，混合组须单独构造 FFmpeg 命令。先解码到 null，再加 scale、编码、HLS。仅硬解组无帧则查解码输出格式，仅硬编组失败则查编码器输入与关键帧，只有双硬件失败则查并发资源和帧交接。若编码推进但清单不发布，核对关键帧时间与文件命名。
- 让 Worker 按无进展时间与主机剩余预算决定终止和重试，以解码器和编码器组合去重。回收旧进程后隔离旧分片，预算不足时直接通知主机回退。对连续失败的节点与源规格组合短期跳过，避免每次 seek 重付等待成本。勿直接延长 26 秒。软件组起播仍慢，不宜全局禁用硬件。
- 复用现有 Worker 测试模拟进程存活无输出、提前退出、临界 ready 和取消。真机在 0、30 秒各重复至少三次，冷热分开，记录实际节点、首片可下载与解码、浏览器首帧及连续播放 60 秒卡顿。沿用总方案首屏小于 6 秒的目标，本轮未达标。

## 复用选择

优先保留现有票据、FFmpeg、会话轮询与本机兜底。可参考 [Jellyfin 动态 HLS](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/DynamicHlsController.cs) 分离分片请求和转码任务生命周期。[hls.js](https://github.com/video-dev/hls.js) 适合采集清单与分片加载后的播放指标，本次绕开浏览器仍能复现，替换播放器或引入完整媒体服务器都无法直接定位首片前的阻塞。以上为参考入口，未做第三方部署或版本性能对测。
