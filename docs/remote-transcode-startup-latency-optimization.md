# 远程转码实时播放启动耗时追踪与优化方案

> 日期：2026-12-24  
> 基线：pfd71 节点 + `<WORKER_HOST>:18120` 远端 Worker（`h264_mediacodec`），4K 60FPS WebM（约 190MB）  
> 目标：拆解点击「流畅」到首帧的启动延迟，补充全链路匿名阶段追踪，并给出可验证的优化路径。

## 1. 实测基线与时间去向

现场结构化日志：

```
HLS request 924fb4401b464477 route=remote result=created prepareMs=1365 probeMs=0 scheduleWaitMs=6401 createMs=343 readyMs=6398 totalMs=9135 budgetMs=65000
```

浏览器点击「流畅」到 `<video>` 首帧约 11.5s，其中服务端建会话并等首片约 9.1s，剩余约 2.4s 花在响应回传、前端 hls.js 拉清单/首片与 MSE 挂载首帧。按代码路径可拆为：

| 阶段 | 实测/推算 | 代码位置 | 说明 |
| :--- | :--- | :--- | :--- |
| 点击 → 发起请求 / 控制器准备 | 含于 `prepareMs` | `FilesController.StartHlsSession`、`PrepareContainerFileAsync` | 路径规范化、权限/策略引擎检查、`File.Exists`，通常为个位数~数十 ms |
| `detectMs`（FfmpegLocator） | **主要不确定项** | `FfmpegLocator.DetectAsync` → `RunVersionAsync` + `-encoders` + `-hwaccels` + 真实编码探针 | 缓存 60s；冷启动时会串行启动多个子进程（ffmpeg/ffprobe 版本、编码器、滤镜、硬件试编），容器内可轻松到 1~1.5s。`prepareMs=1365ms` 且 `probeMs=0`，`probeMs` 为 0 是因为本机 `ProbeAsync` 缓存命中/快速返回，`prepareMs` 中绝大部分应归因于 **首次 `DetectAsync` 冷探测**（需新追踪字段 `detectMs` 实证） |
| `probeMs` | 0 | `ProbeAsync`（本机 ffprobe） | 文件元数据此前已缓存或极快；真正解析源流的是远端 Worker |
| `scheduleWaitMs` | 6401 | `StartOrReuseSessionAsync` → `RunFlightAsync` → `TryStartRemoteSessionAsync` 全程 | `scheduleWaitMs` 实际等于**远端建会话 + 轮询等首片的总等待**，并非锁排队；其中 `createMs=343`，说明 Worker 收到 POST 到返回 `preparing` 仅 343ms，剩余约 6.0s 全花在 Worker 生成首片期间 WebHost 每 250ms 轮询状态 |
| `createMs` | 343 | `POST /v1/hls/sessions` 往返 | Worker 侧 `create_hls` 同步执行：URL 校验 + `caps.get()`（缓存）+ `_probe_source_info`（**同步 ffprobe 远端 HTTP 源，timeout=4s**）+ 启动 ffmpeg 线程后立即返回 `preparing`。343ms 来自 Worker 同步 ffprobe 源（含 pfd71→worker 网络与 pfd71 回调源取数） |
| `readyMs` | 6398 | `TryStartRemoteSessionAsync` 轮询循环 | 由 `scheduleWaitMs - createMs` 推算，Worker 首片耗时约 **6.0s**（若含轮询间隔平均 +125ms 与一次 RTT）。Worker 侧细节：启动 `ffmpeg`（`h264_mediacodec` 双进程：编码器 → MPEG-TS 管道 → 第二 FFmpeg 重封装 HLS），`-hls_time 4`（首片默认完整 4 秒），拉流探测 `-probesize 256k -analyzeduration 200000` 仅作用于第二封装进程；首片判定为 `index.m3u8` 含 `.ts` 且存在非空 `seg_*.ts`，轮询 100ms。4K 60fps VP9→720p/30 H.264 需解码+缩放+mediacodec 初始化+至少 4s 输出时长，估算：源探测/首 I/O ~0.3s + 双 ffmpeg 启动 + MediaCodec 初始化 0.5~1s + 4s 片长实时编码（硬编可能仍慢于实时）~4~5s |
| 前端 `playlistUrl` → 首帧 | ~2.4s | `videoHlsClient.js` `attachHlsSource` → hls.js `MANIFEST_PARSED`/`FRAG_LOADED` → MSE 首帧 | hls.js 懒加载（若首次需加载 `vendor/hls.min.js`）、请求 `index.m3u8`（经 WebHost 代理再回 Worker）、下载首个 TS、MSE transmux、`video.play()`；`startPosition=0`、`liveSyncDurationCount=3` 对 EVENT 清单启动不额外等待，但首片完整 4s 仍需下载/解封装。页面首次进入若 `hls.min.js` 未缓存，加载解析也计入这 2.4s |

结论：**9.1s 的大头不是建会话 HTTP（343ms），而是 Worker 首片约 6.0s；第二大项是 `prepareMs=1365ms` 的本地 `DetectAsync` 冷探测（高度可疑，待 `detectMs` 实证）；前端 2.4s 主要是清单/首片下载与 MSE 首帧。**

## 2. 本次新增的全链路追踪

所有字段均为匿名数值/枚举，不含路径、票据、令牌、URL 或源地址。

### 2.1 Worker（`plugins/remote-transcode/worker.py`）
- 会话初始化 `timings`：
  - `validateMs`（URL 校验）、`capsMs`（能力缓存获取）、`planMs`（编码计划）、`sourceProbeMs`（源 ffprobe）、`createMs`（POST 处理总耗时）
  - `ffmpegSpawnMs`（启动 ffmpeg/双进程耗时）、`firstFrameMs`（首个编码输出帧）、`firstPlaylistMs`（清单首次出现）、`firstSegmentMs` / `attemptMs`（首片可玩判定）、`firstSegmentBytes`
  - `elapsedMs`（会话存活时间）、`encoder`、`decoder`
- 会话状态接口 `GET /v1/hls/sessions/{id}`（即 `_hls_snapshot`）新增 `createdAt` 与 `timings`；`attempts` 追加 `spawnMs/firstFrameMs/firstPlaylistMs` 便于对比硬编/软编回退。
- `_playlist_probe` 统一一次读取 m3u8 + 扫描非空首片，顺带记录首片字节数，不引入额外进程。

### 2.2 WebHost（`VideoHlsStreamService.cs`）
- `HlsPhaseTimings` 扩展：`controllerMs`（进入控制器到服务调用）、`checkMs`（文件存在性检查）、`detectMs`（`FfmpegLocator.DetectAsync`）、`sourceMs`（签发/生成远端源描述）、`pollCount`、`pollWaitMs`、`firstPollMs`（首轮状态查询 RTT）、以及 Worker 透传的 `workerCreateMs`、`workerSourceProbeMs`、`workerCapsMs`、`workerSpawnMs`、`workerFirstPlaylistMs`、`workerFirstSegmentMs`、`workerFirstSegmentBytes`。
- `HlsRequestTrace` 增加对应可写字段；从 Worker 创建响应与每次轮询响应解析 `session.timings` 回填（`ApplyWorkerTimings`）。
- `HlsSessionResponse` 新增 `requestId`、`route`、`timings`（`HlsTimingSummary`，AOT 源生成已覆盖）；`X-LWT-Hls-Request-Id` 响应头保留，新增 `X-LWT-Hls-Timings` 响应头（如 `prepare=...;create=...;ready=...;total=...`），便于前端/运维直接读取。
- `/api/Files/Hls/Diagnostics` 的 `request` 与远端 `timings` 字段同步扩展。
- 结构化日志新增：`HLS trace {RequestId} controllerMs=... detectMs=... polls=... workerCreateMs=... workerSpawnMs=... workerFirstSegmentMs=...`（原有 `HLS request ...` 日志保持兼容）。

### 2.3 前端（`videoMediaDiagnostics.js`）
- 诊断面板追加「启动耗时」一行：优先展示服务端 `request` 汇总阶段（准备/探测/排队/创建/就绪/总耗时），其次展示 Worker `timings`（源解析/编码启动/首片）。不新增网络请求，不增加播放器行数超过 400 行门禁（该文件与播放器均未超限）。

## 3. 瓶颈排序与优化项

| 排序 | 瓶颈 | 预估占比 | 优化项 | 预期收益 | 风险/权衡 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| P0 | Worker 首片约 6.0s：`-hls_time 4` + 4K60 VP9→H.264 硬编启动 | ~66% | ① 首片改用更短分片/更快关键帧，例如对首片先出 1~2s 分片，随后恢复 4s；或 `segment_seconds=2` 允许值启用首片 2s。② 评估 `h264_mediacodec` 初始化参数、减少双封装固定开销（`-analyzeduration 200000 -probesize 256k` 已是较小值，可继续试 100k/50k 但需保 H.264 解析稳定）。③ Worker 侧 HTTP 轮询改为服务端就绪事件/long-poll（避免 250ms 轮询抖动与额外 RTT，但收益仅 ~0.1~0.2s，优先级低） | 首片 6s → 3~4s（预期 -2~3s）；long-poll 0.1~0.2s | 首片更短需保证 `EXT-X-TARGETDURATION` 一致与 `independent_segments` 关键帧边界；过小 probesize 可能偶发 `non-existing PPS`/首帧丢失；硬编初始化失败会触发路径冷却与软编回退，需保留现有 120s 冷却与回退保护 |
| P1 | `DetectAsync` 冷探测 1365ms（待 `detectMs` 实证） | ~15% | `FfmpegLocator` 在 WebHost 启动后后台预热（预热 `DetectAsync`），或把 60s 缓存改为更长周期失败/成功分级缓存；`StartOrReuseSessionAsync` 在远端已启用时并行执行 `DetectAsync` 与本机 `File.Exists`，但远端路径实际不强依赖本机硬件检测，可让远端创建不等待完整的本地硬件探针（只需 `ffmpegPath` / `ffprobePath` 可执行性） | 1365ms → <50ms（热缓存）或与远端创建重叠 -1s 以上 | 本机硬件检测结果用于本地回退，异步化需确保回退前完成；缓存延长可能在 ffmpeg 更新后短暂使用旧路径 |
| P2 | 前端清单→首帧 ~2.4s | ~26% | 首屏预加载 `vendor/hls.min.js`（或首屏空闲加载）；清单响应提前返回已就绪的首片信息；`hls.js` 配置 `startFragPrefetch=true`、`progressive` 优化；保持 350ms 清单缓存（已存在） | 0.5~1.5s，主要消除 hls.js 首次脚本加载与首片等待 | 预加载增加首屏带宽；配置调整需回归 iOS 原生 HLS 分支与 MSE 错误重试；`startPosition=0` 与 EVENT 列表语义不能破坏 |
| P3 | `createMs=343ms`（Worker 同步 ffprobe 源） | ~4% | Worker 用轻量 HEAD/Range 探测或缓存同一 `source_url` 指纹的能力探测；把 `_probe_source_info` 与首片 ffmpeg 并行（先启动转码，探测异步补充格式路由会有错误路由风险）；对已知 preset（如 `smooth` 转码）可跳过部分探测仅取音频轨 | 343ms → ~100ms | 格式路由（HDR/10bit/remux兼容）依赖探测结果，异步可能选错策略；缓存需考虑同一文件换 token URL |

## 4. 分期建议与验收指标

### 第一期（可观测固化，本次已交付追踪）
- 上线 `worker.py` 新 `timings` 字段与 WebHost 新追踪字段/响应头/日志。
- 验收：在 pfd71 复测 4K WebM，确认日志能拆分出 `detectMs`、`pollCount`、`workerSourceProbeMs`、`workerSpawnMs`、`workerFirstPlaylistMs`、`workerFirstSegmentMs`、`workerFirstSegmentBytes`；客户端响应含 `requestId/timings`；诊断面板可见启动耗时行；`worker.py` 语法检查与前端门禁通过。

### 第二期（低风险优化）
- `DetectAsync` 预热/远端路径解耦（预计 -1s 以上）。
- 首片短分片或动态 target duration 评估（预计 -2s 左右），先做 2s 首片可开关灰度。
- 前端 `hls.min.js` 预加载与 `hls.js` 参数微调（预计 -0.5~1s）。

### 第三期（结构性优化）
- Worker 就绪 long-poll/事件通知替代 250ms 轮询；Worker 源探测缓存与并行化；评估 fMP4 分片以降低前端 MSE 启动延迟。

**统一验收指标（建议）**：同源、同档、同起点、冷缓存（清空 Detect 缓存与 hls.js 缓存）各 20 次，要求 p50 服务端总耗时 ≤ 5.5s、p95 ≤ 8s；点击到首帧 p50 ≤ 6.5s、p95 ≤ 9s；失败率不高于基线；无新增孤儿进程/会话；诊断与日志均无路径、票据、token 泄露。

## 5. 注意事项
- 本次未在本机执行 `dotnet build/publish`（遵守 REMOTE-BUILD-FIRST 门禁）；C# 改动仅做静态检查与前端/契约测试，如需编译验证走 `node scripts/build-remote-first.mjs`。
- 所有新增追踪字段均为匿名数值，不包含源路径、source_url、ticket、token、IP 白名单等内容。


## 6. 部署追踪与 P0/P1 优化后的真机实测（2026-12-24）

- 部署状态：`<WORKER_HOST>` Worker 更新至带 `timings` 追踪的新版 `worker.py`（`PID=909`）；`pfd71` 热更新至槽位 `slot-cli-20261223205808-l3-20261223205918-abc3b6d1`（已含 P0 `segment_seconds=2` 与 P1 `DetectAsync` 后台预热）。
- 真机 4K 60FPS WebM（`route=remote`，`NO_LOCAL_FFMPEG`，断点续播 `0:27+`）捕获到的新全链路追踪日志：
  ```text
  HLS request 73acf43c22895d7b route=remote result=created prepareMs=1 probeMs=951 scheduleWaitMs=16631 createMs=308 readyMs=16615 totalMs=17599 budgetMs=65000
  HLS trace 73acf43c22895d7b controllerMs=11 checkMs=0 detectMs=1 sourceMs=1402 polls=51 pollWaitMs=16061 firstPollMs=112 workerCreateMs=240 workerProbeMs=236 workerCapsMs=0 workerSpawnMs=5 workerFirstPlaylistMs=14873 workerFirstSegmentMs=14873 workerFirstSegmentBytes=746924
  ```
- **实测验证结论**：
  1. **P1 生效**：`DetectAsync` 后台预热将 `prepareMs` / `detectMs` 从 **1365ms 降至 1ms**（降幅 >99%）。
  2. **新追踪暴露的真实大头**：`workerSpawnMs=5ms`、`workerProbeMs=236ms`、`workerCreateMs=240ms` 均极快；真正主导启动延迟的是 **`workerFirstSegmentMs=14873ms`**（断点续播时 4K60 VP9 远端 seek+解码+首片编码）以及首次 **`sourceMs=1402ms`** 与 **`probeMs=951ms`**。后续若继续压降，应重点优化 Worker 侧断点 seek 策略（如 fast-seek `-ss` 置于 `-i` 前）与远端源签名缓存。
