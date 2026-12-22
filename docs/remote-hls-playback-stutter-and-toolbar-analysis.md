# 远程 HLS 转码播放卡顿与视频工具栏无法唤出 — 根因调研与整改方案

> 范围：只读分析 `plugins/remote-transcode/worker.py`、`VideoHlsStreamService.cs`、`videoHlsClient.js`、`VideoPlayerPane.js`、`videoPlayerController.js`、`videoPlayerAutoHide.js`、`videoPlayerGestures.js`、`video-player.css` 等文件；本文档不包含任何代码改动，所有凭据/地址均为占位符。
>
> 结论摘要：
> - **问题二（工具栏无法唤出）是确定的前端状态机缺陷**：在"原格式不受支持 → 自动进入 HLS"的主路径上，`unsupported` 仍为 `true`，而手势层 `gestures.blocked()` 把它当作硬阻断，导致触摸端点击永远不触发 `onSingleTap → revealControls()`；同时根节点 `@pointermove` 在 `onActivity()` 中显式忽略 `pointerType === 'touch'`，底部 64px 区域又在 `onStagePointerDown` 直接 `return`，三条唤醒通道全部被堵死。
> - **问题一（播放卡顿）是 Worker → 代理 → 前端三层叠加问题**：最突出的是 Worker 的"无限增长 EVENT 播放列表 + 无节奏控制的尽快转码 + 2s 分片 + 每次切歌/seek 重建会话"与后端"每次请求同步新建上游请求、无缓存/无 Range/超时包住整段下发"以及前端"把无 `ENDLIST` 的流按 live 模式用默认 3 个分片延迟播放、错误无限重试"。

---

## 1. 问题一：远程 HLS 播放卡顿的多层根因

### 1.1 Worker 层（`plugins/remote-transcode/worker.py`）

| # | 现象/代码位置 | 机制 | 影响（估计） | 证据性质 |
| :--- | :--- | :--- | :--- | :--- |
| W1 | `_hls_cmd` L525-534：`-hls_list_size 0`，且未设置 `-hls_playlist_type`、未设置 `-hls_delete_threshold` | 列表永不裁剪，FFmpeg 输出的是无 `#EXT-X-ENDLIST` 的"增长型 EVENT/伪 live"列表。长视频播放期间 m3u8 随分片数线性膨胀（2h 视频约 3600 条记录，数百 KB） | 前端每次刷新都重新下载/解析全量列表；代理每次全量读入并逐行重写（见 B2）。播放越久，列表请求越重，与"播放一段时间后越来越卡"吻合 | 代码确认 |
| W2 | `_hls_cmd` L485-535：无 `-re`、无任何"领先分片数上限/节流"机制 | FFmpeg 以尽可能快的速度转码整个文件（CPU/GPU 满载、磁盘持续写入）；遇到弱硬件或软件 AAC 时编码速度可能低于 1x，播放头追着转码前沿跑 | 若编码速度 < 实时：播放到列表末端就周期性等待下一个分片（2s 一停）；若编码速度 > 实时：前沿迅速冲到片尾，播放端 live 追赶策略造成跳段/抖动，且磁盘与 CPU 被无谓占满 | 代码确认 + 机制推断 |
| W3 | `_hls_cmd` L520-524：音频始终 `-c:a aac -b:a 128k`（`smooth/hd` 预设），使用 FFmpeg 内置软 AAC 编码器；无 `-ac`/`-ar` 限制、无线程参数 | FFmpeg 原生 AAC 编码器在 ARM/低功耗节点上吞吐明显低于硬件视频编码，常成为整条管线的瓶颈；源音频本就是 AAC 时仍二次编码 | 在"视频硬编已就绪"的远程节点上，音频可能反而拖慢整体出片速度，导致实时性不足 | 代码确认/性能常识（需实测） |
| W4 | `_hls_cmd` L514-519：`-g/-keyint_min/-sc_threshold/-force_key_frames` 仅在 `if p.get("width")` 为真时添加；`copy`/`remux` 分支完全不加 | `remux` 只能在源关键帧处切分；若源 GOP 为 5~10s，`-hls_time 2` 不生效，首片等待长、分片时长忽长忽短，`independent_segments` 标记与真实关键帧边界不一致 | 首屏慢、每次播放边界/缓冲重排；对 remux 路径影响更大 | 代码确认 |
| W4b | 同上：`h264_mediacodec` 分支同样依赖 `-force_key_frames` | FFmpeg MediaCodec 编码器对 `force_key_frames` 支持有限（主要由编码器按 `-g` 自行插 IDR），若编码器实际 GOP 与 `fps*segment_seconds` 有偏差，HLS 切片只会在实际 IDR 处落盘，分片时长/时基漂移 | 分片时长与 `EXT-X-TARGETDURATION` 不一致，hls.js 估算 live 位置偏差，引发额外缓冲/跳跃 | 机制推断（需在目标 Android 节点用 `ffprobe` 验证分片时长分布） |
| W5 | `_hls_cmd` L510-511：`-b:v 2500k`（smooth）/`5000k`（hd），无 `-maxrate`/`-bufsize`；`libx264` 为 `-preset ultrafast -crf 26`（无 `-maxrate`） | 硬编 VBR 峰值不可控，WAN 链路瞬时抖动即触发缓冲；`ultrafast+crf26` 码率也偏高且无上限 | 远程跨网场景下带宽尖峰导致周期性 `waiting` | 代码确认 |
| W6 | `_hls_cmd` L496 前无 `-fflags +genpts` / `-avoid_negative_ts make_zero`（对比本机路径 `StartFfmpegProcess` 有 `-fflags +genpts`，`_job_cmd` 也有类似加固思路） | 远端源经 HTTP 拉取，时间戳缺失/非零起点时 TS 封装可能产生时间戳跳变；前端 MSE 遇到时间戳不连续会重新缓冲 | 偶发大段卡顿/循环缓冲；取决于源封装 | 代码确认（缺失项） |
| W7 | `create_hls` L469：每次新建会话先 `self._cancel_all_hls()`（全局单会话策略） | 与并发播放/多标签页天然冲突；前端只要触发一次 `enterHlsMode`（seek 重建、卡顿重载、切换流畅档）就会杀掉正在播放的 ffmpeg 与旧分片 | 每次 seek/重载都要重新等首片（`first_segment_timeout` 最长 25s），体验上表现为"一动进度条/一卡就长时间卡死" | 代码确认 |
| W8 | `_hls_cmd` L525-533：`-hls_time 2` + `-hls_segment_type mpegts` + `temp_file` | 2s TS 分片：每片带 PAT/PMT，开销与请求数翻倍；hls.js 默认 live 刷新周期 = targetduration = 2s，意味着每秒级频繁请求播放列表与重建连接；`temp_file` 只保证分片原子改名，不保证播放列表读取与 FFmpeg 重写之间一定原子 | 请求风暴、播放列表半写入/解析失败（偶发 `parsing error`），放大前两层问题 | 代码确认 + 推断 |
| W9 | `Handler` L1032-1236：`ThreadingHTTPServer` 本身是多线程（`daemon_threads = True`），但 `hls_file` L643-663 每次 `open(...).read()` 全量读入内存、无 Range、无 ETag/Last-Modified 协商；播放列表响应 `no-store`，分片 `max-age=30` 仅在 Worker 层 | 本身不是单线程阻塞（题设"单线程"不成立）；但整片读内存 + GIL 下大列表全量序列化，在并发请求下会抬高尾延迟 | 中等：并发/长列表下延迟抖动 | 代码确认（修正题设假设） |

补充：Worker 侧 `_watch_hls` 在首片超时后才回退 libx264（L566-612），而首片等待超时上限 25s；若 MediaCodec 实际是"能出片但很慢/不定时出片"，不会触发回退，用户长期停留在慢编码路径。

### 1.2 后端代理层（`VideoHlsStreamService.cs`）

| # | 代码位置 | 机制 | 影响 | 证据性质 |
| :--- | :--- | :--- | :--- | :--- |
| B1 | `ServeRemote` L510-533：播放列表请求使用同步 `_remoteHttp.Send`（`ResponseContentRead`）+ 8s 超时，每次把远端 m3u8 全量读成字符串再 `RewritePlaylist` | hls.js 在 live 模式按 targetduration（2s）轮询 m3u8，每个客户端每秒级占用一个线程池线程做同步等待；无缓存/去重/ETag；多个分片 + 列表请求叠加时线程池与上游连接压力上升 | 中高：列表请求排队 → 8s 超时返回 502 → 前端报错/重载，形成卡顿循环 | 代码确认 |
| B2 | `RewritePlaylist` L571-609：全量字符串分割 + 逐行重写，无 m3u8 增量/缓存；无 `Cache-Control` 下发 | 与 W1 叠加：列表越长，每次轮询的 CPU 与网络开销线性增长；后端也没把 Worker 层分片的 `max-age=30` 透传，浏览器无法缓存任何分片（刷新/重试重复拉取） | 中高（长视频/多客户端时放大） | 代码确认 |
| B3 | `ServeRemote` L535-551：分片走 `Results.Stream` 匿名委托，`HttpCompletionOption.ResponseHeadersRead` + 30s `CancellationTokenSource` 覆盖"上游读取 + 向浏览器写出"全过程；无 `Content-Length`/`Accept-Ranges`；`catch {}` 静默吞掉异常；未把客户端断开（`HttpContext.RequestAborted`）透传给上游请求 | 1) 客户端暂停/seek 时 hls.js 会 abort 当前分片请求，但后端对 Worker 的上游请求不会随之取消，Worker 仍继续下载/占用线程；2) 慢网或浏览器背压时 30s 到点直接截断连接，前端看到不完整分片/网络错误；3) 无 Content-Length 让浏览器只能等 chunked 结束 | 中高：移动网络下放大 stall 与“假分片损坏” | 代码确认 |
| B4 | `TryStartRemoteSessionAsync` L679-767 + `StartOrReuseSessionAsync` L382-405：`replaceSessionId` 先 `StopSession` 再按 `(sourceKey, profile, start, mode)` 哈希复用；不匹配就新建远端会话，而 Worker 新建会 `_cancel_all_hls()` | 任意一次 seek（超过本地已缓冲范围）、重载续播、切换清晰档都会停旧建新；`StartOrReuseSessionAsync` 在同请求里同步等待远端 `preparing→ready` 轮询（25s 上限），期间前端只有一个全局 `hlsLoading` 遮罩 | 高（交互卡顿主因之一）：每次定位/重载都可能触发 2~10s 以上的冷启动，且把旧播放直接掐断 | 代码确认 |
| B5 | 会话生命周期：后端 `IdleKillAfter = 90s` / `SessionHardTimeout = 20min`；Worker `hls_idle_ttl` 默认 60s（`--hls-idle-ttl` L1252） | 长视频播放到 20 分钟会被硬超时回收（`ReapExpiredSessions` L1108-1119 对 remote 同样生效）；暂停超过 90s/60s 会话被回收，继续播放需重建 ffmpeg | 对 >20 分钟的视频是确定性中断点；暂停后恢复冷启动 | 代码确认 |
| B6 | 源文件回拉：`CreateRemoteSourceAsync` L296-333 生成 `/api/Files/Download` 带 ticket 的 URL 交给 Worker 用 ffmpeg `-i` 拉流，`-rw_timeout` 30s | Worker 编码吞吐依赖 LWT 主机→转码节点的下载带宽与 `/api/Files/Download` 的读流实现；若该端点随机读/无 Range 或单连接限速，`-ss` 定位与转码输入吞吐都会被拖慢 | 需实测：高码率源跨节点回拉可能是隐藏瓶颈 | 推断（依赖 Download 端点实现，本轮未展开） |

### 1.3 前端 hls.js 层（`videoHlsClient.js`、`VideoPlayerPane.js`）

| # | 代码位置 | 机制 | 影响 | 证据性质 |
| :--- | :--- | :--- | :--- | :--- |
| F1 | `attachHlsSource` L131-137：`lowLatencyMode: false, enableWorker: true, backBufferLength: 30, maxBufferLength: 20, maxMaxBufferLength: 40` | 未显式设置 `liveSyncDurationCount`（默认 3）、`liveMaxLatencyDurationCount`（默认 Infinity）、`maxBufferSize`、`manifestLoadingTimeOut`/`fragLoadingTimeOut`。对无 `ENDLIST` 的 EVENT 流，hls.js 按 live 处理，默认从"live 边缘后退 3 个 targetduration（=6s）"起播；一旦编码速度低于实时或列表刷新抖动，播放头贴住边缘每 2s 就会空缓冲 | 高：远端转码"略慢于实时"时表现为规律性每 2s 卡一下 | 代码确认 + hls.js 默认行为 |
| F2 | 同上：`maxBufferLength: 20` 对 2.5Mbps 720p 仅约 20s，且无 `maxBufferSize` 上限；`startLevel`/`capLevelToPlayerSize` 未配置（当前单码率影响小） | 缓冲窗口小，网络一个 RTT 抖动或 m3u8 轮询延迟就耗尽；同时 20s 窗口对"每 seek 重建会话"的路径也意味着频繁跨出缓冲 | 中高 | 代码确认 |
| F3 | `attachHlsSource` L139-150：`ERROR` 回调里对任何 `NETWORK_ERROR` 直接 `hls.startLoad()`、任何 `MEDIA_ERROR` 直接 `recoverMediaError()`，没有次数/间隔上限，也不区分 `fragLoadError`/`manifestLoadError`/`bufferStalledError` | 上游（Worker/代理）短暂超时或分片被截断时会陷入“报错→立刻重试→再报错”的请求风暴，反而把本就紧张的 Worker/代理压垮；`onFatalError` 仅在非网络/媒体错误时回调 | 高（放大抖动为持续卡段） | 代码确认 |
| F4 | `VideoPlayerPane.js` L41-62 stall watchdog 与 `videoPlayerStallGuard.js`：`network-stall` 阈值 5s、`decode-stall` 4s；触发后弹出 `lwt-vp-stall-banner`，并提供"重载续播"按钮 → `reloadFromStall()` → `enterHlsMode(effectiveDisplayTime)` | 一旦卡顿 5s，用户点重载会**新建 HLS 会话并杀掉旧会话**（Worker `_cancel_all_hls` + 后端 `replaceSessionId`），冷启动再次等待首片；卡顿越严重越容易触发重建，形成恶性循环 | 高（体验闭环恶化） | 代码确认 |
| F5 | HLS 会话创建固定 `segment_seconds: 2`（`VideoHlsStreamService.cs` L703），尽管 Worker 支持 2/4/6（`worker.py` L459-461） | 2s 分片在该架构里同时放大请求频率、首片等待抖动与列表刷新频率；对"流畅优先、容忍 4~6s 起播"的场景，4s 更平衡（业界直播/点播转码常见 4~6s） | 中高（参数级收益明显） | 代码确认 |
| F6 | 前端 `enterHlsMode` 中 `video.play()` 失败被静默吞掉（L282 `try { await video.play(); } catch {}`），且自动播放被拦时无明确引导 | HLS 初始化后若浏览器策略拦截自动播放，画面停在首帧且无播放环（见问题二），用户误以为卡死 | 低中 | 代码确认 |

### 1.4 按影响排序的优化方案（问题一）

1. **P0 — 消除"重建会话即杀全局"与冷启动**（W7/B4/F4）
   - Worker 去掉 `_cancel_all_hls()` 全局互斥，改为按调用方/会话 ID 的引用计数与 LRU 回收（或至少只取消同源同客户端的旧会话）；后端 `replaceSessionId` 改为"先建后切、再停旧"。
   - 前端 seek/重载优先复用同源会话（Worker 仍保留已生成分片与同一 ffmpeg 输出目录），只有在目标时间落在未生成区间时才新建；并且新会话 ready 前保留旧会话继续播放（双缓冲切换）。
   - 将"卡顿自动重载"从新建会话降级为 `hls.startLoad()` / 等待下一分片，只有真正失败才重建。
2. **P0 — 重建播放列表与分片策略**（W1/W2/W8/F1/F3/F5）
   - `-hls_list_size` 设为有限窗口（如 10~20）+ `-hls_delete_threshold` + `-hls_flags delete_segments`（若需要回看则保留全量文件但只在 m3u8 暴露滚动窗口，并配合后端按 `#EXT-X-MEDIA-SEQUENCE` 提供 VOD 回看接口）；或明确使用 `-hls_playlist_type event` 并限制前缀滚动。
   - 为 EVENT/VOD 语义显式区分：转码开始即写入 `#EXT-X-PLAYLIST-TYPE:EVENT`；若能预知总时长，最终补 `#EXT-X-ENDLIST` 让 hls.js 切 VOD；无法预知时前端必须配置 `liveSyncDurationCount: 1`、`liveMaxLatencyDurationCount: 4`、`maxBufferLength: 30~60`、`maxBufferSize: 30MB`，并 `lowLatencyMode: true` 时只对 fMP4 开启。
   - 增加编码节流：按"已生成分片领先播放器不超过 N 个（如 4~6 个）"暂停 ffmpeg（Linux 可 `SIGSTOP/SIGCONT` 或使用 `-re` 作为保底，仅当编码速度明显快于 1x 时启用），避免 CPU 打满与磁盘/列表暴涨。
   - 将 `segment_seconds` 默认从 2s 调为 4s（首片可保留 2s 冷启动策略，稳定后 4s），并配合 `-hls_flags independent_segments+temp_file+program_date_time`（保持 `temp_file`）。
   - `hls.js` 错误处理加退避与计数（最多 N 次，指数退避，区分 network/media/fatal），避免请求风暴；加入 `manifestLoadingMaxRetry`/`fragLoadingMaxRetry` 与 `fragLoadingTimeOut`。
3. **P1 — 编码参数与时间戳加固**（W3/W4/W5/W6）
   - Worker `_hls_cmd` 增加 `-fflags +genpts -avoid_negative_ts make_zero`，与本地 ffmpeg 路径对齐。
   - `copy`（remux）路径明确不承诺 2s 分片：保持原关键帧边界并正确设置 targetduration，或直接提示"无损切片首屏/定位较慢"；不要对 copy 路径标 `independent_segments` 除非验证输入关键帧闭合。
   - `smooth/hd` 增加上限码率控制：`-maxrate 1.2×b:v -bufsize 2×b:v`；libx264 增加 `-profile:v main -level 3.1 -tune zerolatency`（或基线档）；MediaCodec 路径去掉多余的 `-pix_fmt yuv420p` 或改为明确的 `-pix_fmt nv12` + 验证 `force_key_frames` 是否生效（用 `ffprobe -show_frames` 核对 IDR 间隔）。
   - AAC：源音轨已是 AAC 时优先 `copy`（避免二次编码）；必须转码时限制 `-ac 2 -ar 44100`，并评估节点是否有更快的 AAC 实现（如 `libfdk_aac` 通常不可用；可考虑 `openssl` 无关项，重点是不做无谓转码）。
4. **P1 — 代理层去同步阻塞与缓存**（B1/B2/B3）
   - `ServeRemote` 列表改为 `SendAsync` 异步；对同一会话的 m3u8 加 200~500ms 内存缓存/去重（hls.js 多端同会话时尤其有效），并透传 `Cache-Control: no-cache`（列表）与 `public, max-age=30`（分片）；分片输出补 `Content-Length` 和 `Accept-Ranges`（或明确不支持）。
   - 将客户端 `HttpContext.RequestAborted` 链接到上游 `CancellationTokenSource`，浏览器 abort/seek 时立刻取消对 Worker 的拉取；把 30s 超时只作用于"连接建立/首字节"而非整段拷贝。
   - 移除 Worker 侧整片 `f.read()` 与 `ThreadingHTTPServer` 的 HTTP/1.1 keep-alive 配置核查，改为分块写出并显式 `Connection: close` 或正确 keep-alive 复用。
5. **P2 — 生命周期与可观测性**（B5/B6/W9）
   - 远端会话 20min 硬超时可改为按需续期（有活跃分片请求/列表请求即延长），或在前端 18min 时无感预建新会话。
   - 输出首片时间、`waiting` 次数、分片时长分布、m3u8 大小/轮询间隔的埋点（仅日志/诊断面板，不含敏感信息），用于验证上述参数。

---

## 2. 问题二：视频工具栏无法再唤出的精确代码路径

### 2.1 精确根因链（确定性）

触发主路径：源视频编码不受浏览器支持 / 播放失败 → `VideoPlayerPane.js` L100-106 自动调用 `enterHlsMode(0)`（或用户点"流畅播放 (HLS)"）→ HLS 播放成功。

1. **`unsupported` 从未因 HLS 成功而失效**
   - `videoPlayerController.js` L49：`unsupported = computed(() => Boolean(probe.value.known && probe.value.probed && !probe.value.supported && !forceAttempt.value))`。
   - `enterHlsMode`（`videoHlsClient.js` L237-294）只把 `player.mediaFailed` 置 `false`、`hlsActive` 置 `true`，没有清理 `unsupported`，也没有提供"HLS 已接管"的等价判断。
   - 模板 L143 用 `v-if="!unsupported || hlsActive"` 能正确渲染 `<video>`，但其它所有交互判断仍只看 `unsupported`。

2. **触摸端的三条唤醒通道全部被阻断**
   - 通道 A（根节点指针移动）：`VideoPlayerPane.js` L137 `@pointermove="onActivity($event)"` → `videoPlayerController.js` L318：`if (event?.pointerType !== 'touch') autoHide.revealControls();`。真机触摸的 `pointermove` 的 `pointerType` 是 `'touch'` → **不唤醒**。
   - 通道 B（点击舞台 → 手势 → 单击 → 显隐）：`videoPlayerController.js` L312-313 构造 `createVideoGestures({..., unsupported, mediaFailed, ...})`。`videoPlayerGestures.js` L59-61：
     ```js
     function blocked() {
       return isLocked() || Boolean(unsupported && unsupported.value) || Boolean(mediaFailed && mediaFailed.value);
     }
     ```
     `onStagePointerDown` L141 第一行 `if (blocked()) return;` → 在 HLS 自动接管场景下 `unsupported.value === true`，**手势状态机完全不启动**，`onStagePointerUp` 也不会触发 `handleTap`，`onSingleTap()`（`videoPlayerController.js` L304，负责 `autoHide.revealControls()`）永远不会被调用。
   - 通道 C（点击底部控制区）：即使 `unsupported` 为 false，`videoPlayerGestures.js` L148 `if (rect.bottom - startY <= BOTTOM_CONTROL_ZONE) return;`（64px 常量 L8）。工具栏隐藏时 `.is-controls-hidden .lwt-vp-controls { pointer-events: none; }`（`video-player.css` L213-217），点击落在底部 64px 的隐藏工具栏区域时事件目标仍是 stage，但被该 `return` 直接丢弃 → 无法通过"点工具栏应在的位置"唤醒。
   - 桌面端若 `pointerType === 'mouse'`，通道 A 一般能唤醒；但首帧刚唤醒时的点击会被 `onControlsClickCapture`（`videoPlayerController.js` L266，`isJustRevealed(280ms)`）吞掉一次，且 `onRootLeave`（L267）会在鼠标移出时立刻置 `controlsVisible=false`，用户会体感为"点了没反应/唤不出来"。真机（touch）则是 100% 唤不出。

3. **连带失效的控件（同一根因）**
   - `togglePlay()`（`videoPlayerController.js` L233）首行 `if (!video || locked.value || unsupported.value) return;` → HLS 模式下暂停/播放按钮无效。
   - 中央播放环 `VideoPlayerPane.js` L164 `v-if="!playing && !mediaFailed && !unsupported && !locked && !flashState.visible"` 未包含 `|| hlsActive` → HLS 因不支持格式启动且自动播放被拦时，没有大播放按钮可点。
   - 进度条/键盘快捷键：`onKeydown` 未检查 `unsupported`（正常），但进度拖拽在 `mediaFailed` 为真时也会被 gesture 层阻断（若 HLS 过程中触发过 `video.error`，`onPaneMediaError` 会重新置 `mediaFailed=true`，见 `videoHlsClient.js` L375-378）。

4. **次要叠加因素**
   - `VideoPlayerPane.js` L100-106 的 watch 在 `unsupported || mediaFailed` 为真时自动进 HLS，用户手动从"HLS 切回原画"后 `exitHlsMode` 只恢复 `video.src`，若原格式确实不支持再次失败，会自动再次进 HLS，期间 `unsupported` 始终为 true。
   - 卡顿（问题一）触发 `lwt-vp-stall-banner`（z-index 26）与 `buffering` 徽标，但 stall banner 仅位于顶部且有 `@pointerdown.stop`，不是主遮罩；主因仍是上述 `blocked()`。

### 2.2 最小修复方案（仅前端，约 3 处小改）

1. **引入统一的"视频不可交互"判定**（`videoPlayerController.js` / `videoPlayerGestures.js`）
   - 将 `unsupported` 的实际有效值改为感知 HLS：例如在 `VideoPlayerPane` 中传入 `unsupported: computed(() => player.unsupported.value && !hlsActive.value)`（或给 `useVideoPlayer` 传入 `isHlsActive` getter），确保 `gestures.blocked()`、`togglePlay()`、大播放环条件、`showStallBanner` 全部使用同一口径（`stallWatchdog` 已在 `VideoPlayerPane.js` L52 正确写成 `unsupported: player.unsupported.value && !hlsActive.value`，可直接对齐）。
   - 同步修正 `togglePlay()` 的守卫为 `locked || (unsupported && !hlsActive)`；大播放环 `v-if` 增加 `(!unsupported || hlsActive)`。
2. **触摸端允许唤醒**
   - `onActivity`：对 `pointerType === 'touch'` 且 `controlsVisible === false` 时也调用 `autoHide.revealControls()`（可加 `event.isPrimary` 与最小位移阈值，避免滑动误触）；或在 `onStagePointerDown` 不再因 `unsupported` 阻断"仅用于唤醒工具栏"的轻触路径。
   - `onStagePointerDown` 的 `BOTTOM_CONTROL_ZONE` 早退：当 `controlsVisible.value === false` 时不禁用轻触（即保留手势状态机，只是不执行亮度/音量/进度手势，只允许 `handleTap` 唤醒）；或直接调整为"隐藏态下底部区域点击 = revealControls"。
   - `onControlsClickCapture` 的 280ms 吞点击：将 `isJustRevealed` 判定限定为"刚由 pointermove 唤醒且本次事件是 mouse 点击"，或把窗口缩到 ~120ms 并只对触控抖动生效，避免唤醒后首次点击被吞。
3. **回归测试建议**
   - 为 `videoPlayerGestures` 增加单测：`unsupported=true, hlsActive=true` 时 `onStagePointerDown/Up` 应触发 `onSingleTap`；`controlsVisible=false` 时点击底部 64px 应触发唤醒。
   - 为 `VideoPlayerPane` 增加 HLS 模式下 `togglePlay` / 播放环可见性的组件级契约测试。

---

## 3. 现有基础设施与业界方案复用评估

### 3.1 可直接复用的现有能力

- **hls.js（已本地 vendor，按需懒加载）**：已具备 worker、MSE 恢复、`ErrorTypes` 分类能力；缺的是 live/event 参数、错误退避、缓冲上限与诊断事件。无需引入新库。
- **Worker 已支持 `segment_seconds` 2/4/6、`preset`（remux/remux-audio/smooth/hd）、硬件编码探测与 MediaCodec 回退**：可作为参数调优基础，无需重写编码管线。
- **后端已有会话复用（`ComputeSessionId`）、ticket 授权、并发上限（`MaxConcurrentSessions`）、TTL 回收**：可扩展为"先建后切 + 引用计数"，无需更换架构。
- **FFmpeg HLS muxer 自带能力**：`-hls_playlist_type event`、`-hls_list_size`、`-hls_delete_threshold`、`-hls_flags delete_segments/independent_segments/temp_file/program_date_time`、`-hls_segment_type fmp4`（配 `-hls_fmp4_init_filename`）均可用；`-maxrate/-bufsize`、`-tune zerolatency`、`-fflags +genpts` 都是标准参数。
- **前端已有 stall watchdog 与诊断面板**：可把 HLS 的 `waitingCount`、m3u8 大小/刷新耗时、分片时长接入诊断面板。

### 3.2 业界方案对比（Jellyfin / Plex / go-vod 动态 HLS）

| 维度 | 当前 LWT 实现 | 业界常见做法 | 可借鉴点 |
| :--- | :--- | :--- | :--- |
| 播放列表语义 | 无类型声明、`hls_list_size 0` 无限增长、无 `ENDLIST`（直到编码结束） | 动态转码通常声明 `EVENT` 类型；能预知时长/片尾时补 `ENDLIST` 让客户端走 VOD；Jellyfin/Plex 倾向用有限窗口或按播放头裁剪分片 | 明确 `EVENT` + 有限窗口/滚动删除；避免客户端把整个转码过程当 live 无限追边 |
| 编码节流 | 无节流，尽快转完整个文件 | Plex/Jellyfin 转码器普遍带 throttle/节流：当生成分片领先播放器过多时暂停编码进程（或等待消费信号），避免 CPU/磁盘打满与首片之后的长尾列表 | 以"领先分片数"为节流阀；弱节点收益最大 |
| 分片时长/封装 | 2s MPEG-TS | 常见 4~6s；新方案多用 fMP4（`EXT-X-MAP` + init 段），HLS.js 对 fMP4 更友好、可支持低延迟与更精确时间戳 | 4s 起步；评估 `hls_segment_type fmp4`（需同步改代理白名单 `seg_\d+\.ts` → 支持 `.m4s`/`init.mp4` 及 `EXT-X-MAP` 重写） |
| 代理/边缘 | 主服务逐请求同步透传、无缓存、无 abort 传播 | 转码器通常与边车/流媒体服务合设，分片直出或带缓存/范围请求；播放列表短缓存 + 分片长缓存（ETag/Last-Modified/Content-Length） | 主服务仅做鉴权+轻量改写，分片透传加缓存头与 Range 支持；禁止整段内存缓冲 |
| 会话模型 | 全局单会话（`_cancel_all_hls`） | 每客户端/每流独立会话，LRU 淘汰；seek 优先复用已有分片/会话，必要时"先建后切" | 去掉全局互斥，改为按会话引用计数与双缓冲切换 |
| 客户端配置 | 默认 live 参数、无限重试 | 显式设置 `liveSyncDurationCount`/`liveMaxLatencyDurationCount`/`maxBufferLength`/`maxBufferSize`，错误退避并上报诊断；对 VOD 使用 `startPosition` | hls.js 参数化并按 playlist 类型动态配置；错误计数 + 指数退避 |

### 3.3 硬件编码（MediaCodec/NVENC/VAAPI）参数评估

- **现状**：`_hls_cmd` 对 `h264_mediacodec/nvenc/qsv` 统一用 `-b:v` + `-pix_fmt yuv420p` + `-g/-keyint_min/-force_key_frames`，`-vf scale` 为软件缩放；VAAPI 走 `format=nv12,hwupload`。
- **建议**：
  - 为硬件编码统一补 `-maxrate`/`-bufsize`（如 `maxrate = 1.2 * b:v`，`bufsize = 2 * b:v`），避免 WAN 峰值抖动。
  - MediaCodec 路径需实测确认 `-force_key_frames` 是否生效与分片边界是否落在 IDR；若无效应依赖 `-g` 并在"每 GOP 边界切片"假设下验证 `EXT-X-TARGETDURATION` 一致性。
  - 评估硬件缩放（VAAPI/NVENC/MediaCodec 的 scale/format 滤镜）以减少 CPU；MediaCodec 场景至少去掉明显的重复像素格式转换。
  - 明确 profile/level（如 `-profile:v main -level 3.1` 保 720p30 兼容），避免部分浏览器解码器对高 level 软解回退。
  - 音频：源为 AAC 时尝试 `copy`；必须转码时限制声道/采样率并评估是否成为瓶颈。

---

## 4. 分阶段可落地整改清单与验收指标

### 阶段 0（先止血，1~2 天，低风险）

| 项 | 改动点 | 验收指标 |
| :--- | :--- | :--- |
| 0-1 修复工具栏无法唤出 | 前端统一 `unsupported && !hlsActive` 口径；`gestures.blocked()`、`togglePlay`、播放环条件同步；触摸端允许 `onActivity` 唤醒；隐藏态底部 64px 允许轻触唤醒；收敛 `isJustRevealed` 吞点击 | 真机（Android/iOS）从"格式不支持 → 自动 HLS"进入后：点任意位置/底部区域 1 次即可唤出工具栏；暂停/播放、进度拖拽、更多菜单 100% 可点；无 console error；组件单测覆盖 |
| 0-2 去掉全局杀会话 | Worker 移除 `_cancel_all_hls()` 改为按会话取消/引用计数；后端 `replaceSessionId` 先建后切（ready 后再停旧） | 同一时刻双标签/seek 重建不互相中断；seek 后旧会话不立即死亡；切新会话期间画面不中断 |
| 0-3 hls.js 配置与错误退避 | 设置 `liveSyncDurationCount: 1`、`liveMaxLatencyDurationCount: 4`、`maxBufferLength: 30~60`、`maxBufferSize`；错误重试计数+指数退避；fatal 提示并保留手动重载 | 弱网/编码略慢于实时场景：不再每 2s 规律性卡顿；网络错误不再产生请求风暴（单次错误最多 N 次重试） |

### 阶段 1（核心体验，3~5 天）

| 项 | 改动点 | 验收指标 |
| :--- | :--- | :--- |
| 1-1 播放列表与分片策略 | 显式 `-hls_playlist_type event`；滚动窗口 `-hls_list_size`（如 10~16）+ `delete_segments` 可选；`segment_seconds` 默认 4s（首片可 2s）；分片缓存头透传、列表短缓存；代理加 `RequestAborted` 传播与首字节超时 | 30 分钟视频播放期间 m3u8 < 16 条记录；列表请求 P95 < 100ms；分片 404/截断率 < 0.1%；切分片/列表请求量相比当前下降 ≥ 60% |
| 1-2 编码节流与参数加固 | 按领先分片数节流（Pause/Resume 或 `-re` 保底）；`-fflags +genpts -avoid_negative_ts make_zero`；`-maxrate/-bufsize`；libx264 `-tune zerolatency`；AAC copy/限参；验证 MediaCodec 分片时长 | 编码节点 CPU 不再长时间 100%；实测分片时长标准差 < 0.35s；网络抓包峰值码率 ≤ maxrate；首片时间不劣化（P95 ≤ 当前 + 0.5s） |
| 1-3 代理异步与缓存 | `ServeRemote` 列表 `SendAsync`；会话级 m3u8 短缓存；分片 `Content-Length`/缓存头；异常不静默吞（记录诊断） | 并发 4 客户端时列表超时 0 次；浏览器 abort 后上游请求 1s 内取消；分片首字节延迟 P95 < 150ms（同机房） |

### 阶段 2（长期演进，可选）

| 项 | 改动点 | 验收指标 |
| :--- | :--- | :--- |
| 2-1 fMP4 分片评估 | Worker 改 `-hls_segment_type fmp4`（`init.mp4` + `.m4s`）；后端 `SegmentFileRegex`/`RewritePlaylist` 支持 `EXT-X-MAP`；hls.js 开启低延迟能力 | iOS Safari + Android Chrome + 桌面 Chrome 全通；首屏与 seek 延迟降低 ≥ 20%；回退开关可一键回到 TS |
| 2-2 会话生命周期与诊断 | 活跃会话不达 20min 硬超时（按需续期）；前端诊断面板展示 m3u8 刷新耗时、分片时长、waiting 次数、重试次数 | 2h 视频完整播放无 20min 中断；卡顿可归因（编码慢/网络/列表/解码）；线上问题可复现 |
| 2-3 多码率/自适应（如需要） | 按 profile 生成 360p/720p/1080p 阶梯或主档+低档 | 弱网自动下载率下降且切档无黑屏；单流带宽利用率提升 |

### 最小验收脚本（手动/真机）

1. 选一个 1080p HEVC 或高码率 MP4（浏览器原画不支持）在手机浏览器打开预览：
   - 自动进入 HLS 后，单击画面任意处与底部区域各 1 次，工具栏必须立即出现并可操作暂停/进度/更多；
   - 连续播放 ≥ 10 分钟，记录 `video.onwaiting` 次数与每次卡顿时长（目标：无 ≥ 2s 的周期卡顿）；
   - 播放中拖动进度条 3 次，确认旧会话不被立即掐断、新位置 1~2 个分片内起播；
   - 暂停 2 分钟后继续，确认会话未被提前回收（或可快速恢复）。
2. 在 2h 素材上重复上述流程，确认 20min 处不中断、m3u8 大小不随时间线性增长。
3. 回归原有原画播放（支持格式文件），确认不进 HLS、工具栏行为不变。

---

## 5. 关键代码索引（便于整改定位）

- Worker：`plugins/remote-transcode/worker.py` — `create_hls` L439-480、`_hls_cmd` L482-535、`_start_hls` L537-551、`_watch_hls` L566-612、`hls_file` L643-663、`_cancel_all_hls` L680-685、`Handler` L1032-1236。
- 代理：`src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs` — 会话创建/复用 L335-471、`ServeSegment` L473-508、`ServeRemote` L510-552、`RewritePlaylist` L571-609、远端会话启动 L679-767、生命周期 L1100-1130。
- 前端 HLS：`src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js` — `attachHlsSource` L110-161、`useVideoHls` L163-388（`enterHlsMode` L237-294、seek 重建 L338-357）。
- 前端交互：`videoPlayerController.js` — `unsupported` L49、`createVideoGestures` L312-313、`onActivity` L318、`togglePlay` L232-236、`onSingleTap` L304、`onControlsClickCapture` L266、`onRootLeave` L267；`videoPlayerGestures.js` — `blocked` L59-61、`onStagePointerDown` L140-177（BOTTOM_CONTROL_ZONE L148）；`VideoPlayerPane.js` — 自动进 HLS L100-106、根节点事件 L137、舞台事件 L142-143、播放环 L164；`videoPlayerAutoHide.js` L38-74；`video-player.css` L59-61/L213-217。
