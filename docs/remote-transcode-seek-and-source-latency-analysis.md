# 远程转码断点续播首片延迟与远端源签发耗时根因分析及优化方案

> 日期：2026-12-24
> 范围：只读源码调研（未修改业务代码）
> 基线实测：`<PFD71_HOST>` 节点 WebHost + `<WORKER_HOST>:18120` 远端 Worker（`h264_mediacodec`），4K 60FPS VP9 WebM（约 190MB），断点续播 `start > 0`

## 0. 实测基线回顾

```text
HLS request 73acf43c22895d7b route=remote result=created prepareMs=1 probeMs=951 scheduleWaitMs=16631 createMs=308 readyMs=16615 totalMs=17599 budgetMs=65000
HLS trace 73acf43c22895d7b controllerMs=11 checkMs=0 detectMs=1 sourceMs=1402 polls=51 pollWaitMs=16061 firstPollMs=112 workerCreateMs=240 workerProbeMs=236 workerCapsMs=0 workerSpawnMs=5 workerFirstPlaylistMs=14873 workerFirstSegmentMs=14873 workerFirstSegmentBytes=746924
```

关键事实：

- `scheduleWaitMs=16631` 中约 14.9s 来自 Worker 首片生成（`workerFirstSegmentMs=14873`），其余为 `sourceMs=1402`、POST 创建、轮询等待与 RTT；
- `workerCreateMs=240`、`workerProbeMs=236`、`workerSpawnMs=5`、`workerCapsMs=0` 均很快，说明 Worker 进程启动与能力探测不是瓶颈；
- `probeMs=951` 与本机 ffprobe 读取同一文件相关，提示源文件位于较慢的挂载/网络文件系统，但 `checkMs=0` 说明 stat 已有缓存；
- 本分析聚焦量化两个目标：`workerFirstSegmentMs=14873` 与 `sourceMs=1402`。

---

## 1. 拆解 `workerFirstSegmentMs=14873ms`（断点续播/Seek 首片耗时）

### 1.1 端到端链路时序

```text
WebHost                           Worker (remote-transcode)                     FFmpeg 进程
   |  CreateRemoteSourceAsync        |                                             |
   |  -- sourceUri = SourceBase/api/Files/Download?path=...&target=container     |
   |     &ticket=... (无 inline/Range 指示)                                      |
   |                                  |                                             |
   |  POST /v1/hls/sessions {start>0, segment_seconds=2}                         |
   |--------------------------------->| create_hls()                               |
   |                                  |  - validate_url (DNS/SSRF)                 |
   |                                  |  - _probe_source_info (ffprobe, timeout 4s)
   |                                  |  - _start_hls -> thread _watch_hls         |
   |<---------------------------------| 201 preparing (240ms)                      |
   |                                  | _watch_hls: startup_grace=18s,             |
   |                                  |   deadline=min(24, 25)=24s                 |
   |                                  | _hls_cmd: -c:v h264_mediacodec -ss X -i URL|
   |                                  |------------------------------------------>|
   |                                  |     HTTP GET /api/Files/Download (ticket)  |
   |                                  |<------------------------------------------|
   |                                  |   WebHost Results.File: 200 无 Range       |
   |                                  |     (无 Accept-Ranges / 206)                |
   |                                  |------------------------------------------>|
   |                                  |   ffmpeg 无法 HTTP seek，顺序读并丢弃至 X  |
   |                                  |   编码 -> pipe:1 mpegts -> 第二个 ffmpeg    |
   |                                  |   封装 HLS (2s segment) -> seg_00000.ts    |
   |  GET /v1/hls/sessions/{id} x51   | _playlist_probe 检测 m3u8 + 非空 seg       |
   |  poll 250ms, pollWaitMs=16061    | 首片就绪 14873ms                            |
   |<---------------------------------| state=ready                                |
```

### 1.2 Worker ffmpeg 命令构造核查（`plugins/remote-transcode/worker.py`）

逐项核查结果：

| 检查项 | 实际实现 | 位置 | 判定 |
| :--- | :--- | :--- | :--- |
| `-ss` 位置 | `if sess.start > 0: cmd += ["-ss", "%.3f"]`，之后才 `cmd += ["-i", sess.source_url]` | `worker.py:840-842` | **已是输入端 fast seek（`-i` 前）**，本身不是根因 |
| 硬件解码放置 | `-c:v h264_mediacodec` 等解码器参数在 `-ss` 之前（`worker.py:837-839`） | `worker.py:837-839` | 正确，属于输入选项 |
| HTTP/流参数 | `-fflags +genpts -avoid_negative_ts make_zero -rw_timeout 30000000` | `worker.py:830` | 无假死保护问题，但**未启用 `-seekable`/Range 相关策略**，也依赖服务端 Range |
| `-probesize` / `-analyzeduration` | 主输入（解码编码端）**未设置**，使用 ffmpeg 默认（约 5MB/5s）；仅在 `h264_mediacodec` 第二封装进程的 `pipe:0` 输入设置 `-analyzeduration 200000 -probesize 256k` | `worker.py:974-979` | 主输入默认探测偏大，但 4K WebM 下主要影响几百 ms 级，非 14.8s 主因 |
| 双进程管道 | 仅 `h264_mediacodec` 走双进程：编码器输出 `-f mpegts pipe:1`，第二 ffmpeg `-i pipe:0 -c copy` 封装 HLS | `worker.py:974-987` | 符合设计，`workerSpawnMs=5` 表明启动开销可忽略 |
| 硬编/软编回退 | `_start_hls` 生成 `[(dec,enc),(dec,libx264),("",enc),("",libx264)]` 列表，120s 路径冷却；`_watch_hls` 逐对尝试 | `worker.py:891-906`，`worker.py:959-1055` | 回退逻辑存在；但**全局 deadline 24s**，首轮慢时后续尝试预算极小（`deadline-now < 4` 直接 `insufficient_budget`） |
| `startup_grace` / `attempt_limit` | `start>0` 时 `startup_grace=18s`、`attempt_limit=21s`；未收到首帧前超过 grace 判定 `no_progress` | `worker.py:954-957`，`worker.py:1019-1024` | 14.873s 刚好落入 18s grace 内，属于“惊险通过”，慢 3s 即触发回退/失败 |
| WebM/MKV Cues 定位 | Worker 无任何 Cues 预处理或 `-seek_timestamp`/`-ss` 后置优化；完全依赖 ffmpeg matroska demuxer 通过输入协议 seek | `worker.py:825-889` | 在协议不可 seek 时退化为**从头线性读取丢弃**，是 14.8s 的直接触发因素 |
| 分片参数 | `-f hls -hls_playlist_type event -hls_time 2 -hls_flags independent_segments+temp_file`，`-force_key_frames expr:gte(t,n_forced*2)`，GOP=2s→`-g 60`（30fps） | `worker.py:868-887` | 首片需完整 2s 且为 `temp_file` 原子落盘，2s 输出时长对首片是必要成本 |
| 首片判定 | `_playlist_probe`：m3u8 含 `.ts` 且存在非空 `seg_*.ts` | `worker.py:932-951`，`worker.py:998-1016` | 判定合理，不引入额外进程 |

### 1.3 WebHost 远端源端点 HTTP Range 支持核查（关键根因）

远端 Worker 拉取的源 URL 由 `VideoHlsStreamService.CreateRemoteSourceAsync` 生成：

```csharp
// src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs:524
var sourceUrl = $"{cfg.SourceBase}/api/Files/Download?path={Uri.EscapeDataString(physicalPath)}&target=container&ticket={Uri.EscapeDataString(issued.Ticket)}";
```

注意：该 URL **没有携带 `inline=true`**，路由为：

```csharp
// src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs:115-119
[HttpGet("Download")]
public async Task<IResult> Download([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] bool inline = false)
{
    ...
    return await adapter.DownloadAsync(path, HttpContext, inline, HttpContext.RequestAborted);
}
```

当 `inline=false` 时，走 `ContainerFileSystemAdapter.Transfer.cs:225-247`：

```csharp
// src/LinuxWebTool.WebHost/Features/Files/Adapters/ContainerFileSystemAdapter.Transfer.cs:244-247
if (System.IO.File.Exists(normalized))
{
    return Results.File(normalized, "application/octet-stream", fileDownloadName: Name(normalized));
}
```

该重载 **没有传 `enableRangeProcessing: true`**，默认值为 `false`（对比同文件 `inline=true` 分支第 306 行明确传了 `enableRangeProcessing: true`）。后果：

1. 响应不输出 `Accept-Ranges: bytes`，对 `Range: bytes=...` 请求返回 **200 全量响应而非 206 Partial Content**；
2. ffmpeg/ffprobe 的 HTTP 协议层检测到源不可 seek（`seekable=0`）；
3. `_hls_cmd` 中虽然 `-ss` 位于 `-i` 前，但输入协议不可 seek 时 demuxer 无法做字节级快跳，只能 **从文件起始顺序读取并丢弃直到目标时间点**；
4. 对于 190MB 的 WebM，ffmpeg WebM (Matroska) 的 `Cues` 索引通常位于文件尾部或需要 Range 读取定位；不可 seek 时要么整文件顺序扫描到目标时间，要么在 demux 层重复读取，耗时被放大到十几秒；
5. `-analyzeduration` 默认值在不可 seek 的输入上也会增加首次探测读取量，进一步叠加耗时。

其他核查项：

| 检查项 | 实际实现 | 位置 | 判定 |
| :--- | :--- | :--- | :--- |
| 鉴权开销 | 中间件 `ResourceTicketMiddleware` 对每次 GET 校验 `tkt_*`；票据为 `windowed: true`，`ValidateAndConsume` 不消费票据，允许 Range/多次请求 | `Shared/Middleware/ResourceTicketMiddleware.cs:17-76`，`ResourceTicketService.cs:84-146` | 不是阻塞源；设计上本应支持多次分片请求，但端点未开 Range |
| 响应压缩 | `UseResponseCompression` 仅注册默认 MIME（含 json/js/css/svg 等），`application/octet-stream` 不在压缩列表；compress 不作用于媒体文件 | `Composition/ServiceCollectionExtensions.cs:552-568`，`Composition/PipelineExtensions.cs:73` | 无压缩开销 |
| 缓冲/发送 | `Results.File` 走 `sendfile`/流式发送，未发现全量内存缓冲 | `ContainerFileSystemAdapter.Transfer.cs:246`，`:306` | 无整文件内存拷贝问题；问题在缺少 Range |
| 完整下载路径的 etag/lastModified | 非 inline 分支未设置 `lastModified`/`entityTag`/`enableRangeProcessing`；inline 分支均已设置 | `ContainerFileSystemAdapter.Transfer.cs:302-306` 对比 `:246` | 同一端点存在能力分叉，属于实现遗漏 |
| 源探测 ffprobe | Worker `_probe_source_info` 用 4s 超时访问同一源 URL，且不传 Range 头 | `worker.py:662-708` | `workerProbeMs=236` 说明服务端头部响应快、ffprobe 仅读少量头部即可获得轨道信息，不依赖 Range；但正式拉流 seek 依赖 Range |

### 1.4 症状 / 直接原因 / 根因判定表

| 层次 | 内容 | 证据 |
| :--- | :--- | :--- |
| 症状 | 断点续播首片 `workerFirstSegmentMs=14873ms`（起播附近接近 18s `startup_grace`，总耗时 `totalMs=17599`），远高于 `start=0` 基线约 6s | 基线日志；对比 `docs/remote-transcode-startup-latency-optimization.md` 第 6 节 |
| 直接原因 | Worker 中 ffmpeg 输入端 `-ss X` 在 HTTP 源上**未能字节级跳转**，退化为从文件头顺序读取/丢弃 190MB WebM 至目标时间，叠加 4K60 VP9 解码 + MediaCodec 编码 + 双 ffmpeg 封装 + 首个 2s 分片输出 | `worker.py:840-842`；WebHost `Results.File` 无 Range（`ContainerFileSystemAdapter.Transfer.cs:246`）；`workerProbeMs=236`、`workerSpawnMs=5` 排除启动/探测开销 |
| 根因 | ① WebHost `/api/Files/Download` 非 `inline` 分支未启用 `enableRangeProcessing`，且 `CreateRemoteSourceAsync` 构造的远端源 URL 未走已支持 Range 的 `inline=true` 分支；② Worker 对源协议是否可 seek 无检测/降级策略，固定依赖 `-ss` 前置 fast seek；③ 为覆盖 seek 慢，`startup_grace` 从 6s 放宽到 18s，掩盖了退化行为而未暴露告警 | ① `VideoHlsStreamService.cs:524` + `ContainerFileSystemAdapter.Transfer.cs:225-247`；② `worker.py:825-842`，`worker.py:954-957`；③ `worker.py:956` |
| 次要放大因素 | 主输入未设置 `-probesize`/`-analyzeduration`，默认探测值在不可 seek 源上增加前向读取；`h264_mediacodec` 双进程 + `temp_file` 首片需完整 2s 输出；全局 24s deadline 使回退路径几乎无预算 | `worker.py:828-842`，`worker.py:954`，`worker.py:968-991` |
| 概率/置信度 | 上述根因判定为**高置信度**：代码事实明确；建议通过抓取 Worker 侧 ffmpeg 请求日志（是否出现 Range 头 / 是否收到 200 而非 206）及给源端点加 Range 后 A/B 复测最终闭环确认 | 待上线观测字段确认命中 206 |

### 1.5 不同封装在 `start>0` 下的横向差异

| 封装 | 无 Range 时 seek 行为（ffmpeg） | 有 Range 后 | `start>0` 风险点 |
| :--- | :--- | :--- | :--- |
| **MP4 / MOV** | `moov` 在头部（faststart）时可借助已读索引有限 seek；`moov` 在尾部时在不可 seek 源上需扫描/失败；无 Range 时 seek 可能先读前部再顺序丢弃 | 通过 Range 直接读 `moov` 与目标 `moof`/关键帧，首片通常 <1~2s | `moov` 在尾部且源无 Range 时可能超时；需确保 Range + 206 |
| **MKV** | 依赖 `SeekHead`/`Cues`；Cues 常在尾部或需跳转，无 Range 时退化顺序读/丢弃 | Range 定位 Cues 与 Cluster，快跳有效 | `-ss` 前置 fast seek 依赖 demuxer 索引；无 Cues 文件仍会退化，需要 Worker 检测可 seek 能力或给出回退策略 |
| **WebM（本次案例）** | VP9 4K60 + Cues 位于尾部，无 Range 时基本按顺序读取到目标时间；190MB → 14.8s 与带宽/解码耗时相吻合 | Range 读取 Cues 与目标 Cluster 后再解码目标前关键帧，首片预期大幅回落 | 目标 Cluster 前关键帧距离、VP9 解码初始化、硬编冷启动；本次 `probeMs=951` 提示源盘 I/O 偏慢，Range 后仍需关注单次分片读取带宽 |
| 共同点 | 解封装 seek 能力由 `protocol seekable` 决定；`-ss` 在 `-i` 前只在可 seek 输入上才是 fast seek，否则等价于套壳顺序读 | 服务端返回 206 + `Accept-Ranges` 后 fast seek 生效 | 保留 `startup_grace`/deadline 保护，但建议在 trace 中显式标记 `inputSeekable`/首帧耗时以便定位 |

### 1.6 Worker 侧其他可观测缺口

- `ApplyWorkerTimings` 仅回填 `createMs/ffmpegSpawnMs/firstPlaylistMs/firstSegmentMs/firstSegmentBytes`，**未回填 `firstFrameMs`、`sourceProbeMs` 之外的 `attempts[].reason/errorClass`**；本次 trace 无法直接看出是否有 `no_progress`、`ffmpeg_exit`、错误类别或回退尝试（`workerFirstSegmentMs` 为最终成功时间点，掩盖了中间重试成本）。
- `_watch_hls` 中 `stats["start"]=now` 在启动前设置，`firstFrameMs` 记录首个 `-progress` 帧；但 `stats["last"]` 初始为 `now`，若进程启动后长时间无输出，靠 `startup_grace=18s` 才判 `no_progress`，缺少更细的阶段标记（如 HTTP 首字节时间、首帧解码时间）。
- `_probe_source_info` 与正式拉流各自独立请求源 URL，分别带来一次 RTT/元数据读取，且没有复用探测得到的格式信息做 seek 预判。

---

## 2. 拆解 `sourceMs=1402ms`（`CreateRemoteSourceAsync` 耗时）

### 2.1 调用链逐行追踪

入口：`VideoHlsStreamService.TryStartRemoteSessionAsync`（`VideoHlsStreamService.cs:1410-1412`）

```csharp
var sourceStartedMs = trace.ElapsedMs;
var source = await CreateRemoteSourceAsync(physicalPath, RemoteTicketTtlSeconds, ct);
trace.SourceMs = Math.Max(0, trace.ElapsedMs - sourceStartedMs);
```

`CreateRemoteSourceAsync`（`VideoHlsStreamService.cs:490-527`）实际执行步骤：

| 步骤 | 代码 | 实际开销特征 |
| :--- | :--- | :--- |
| 1 | `GetRemoteConfigSnapshotInternal()` → `lock (_remoteCfgLock)` 拷贝字符串 | 纳秒级；仅配置保存时短暂写锁，例如 `SaveRemoteConfigAsync` 写盘在锁外（`VideoHlsStreamService.cs:292-320`），热点无竞争 |
| 2 | `File.Exists(physicalPath)` | **唯一潜在慢 I/O**：若物理路径位于 SMB/NFS/FUSE 挂载，stat 可能因网络往返/缓存失效达数百 ms~1s+；但同请求更早的 `StartOrReuseSessionAsync` 中 `checkMs=0` 已执行过一次 `File.Exists`（`VideoHlsStreamService.cs:545`），且随后 `ProbeAsync` 的 `probeMs=951` 表明文件系统/探测确有接近 1s 的慢读。若检查与探测间隔内元数据缓存未命中或被 fffprobe 读 React 改变，可能再次支付 |
| 3 | `_adminCredential.Account` → `Volatile.Read` | 纳秒级，无文件 I/O（`AdminCredentialService.cs:38`；加载仅在构造函数 `Initialize`（`AdminCredentialService.cs:147-193`）） |
| 4 | 构造 `CallerIdentity`（`AdminSession` + `FrozenSet<string>.Empty`） | 微秒级；`IsPrivilegedAdmin` 为布尔属性（`AuthSecurityModels.cs:101`），首次静态初始化理论上有一次性成本，但量级远非 1.4s |
| 5 | `_ticketService.Issue(...)` → `RandomNumberGenerator.GetBytes(24)` + `Convert.ToHexString` + `ConcurrentDictionary` 写入 | 微秒~毫秒级；仅当 `_tickets.Count >= 2048` 时触发 `PruneExpired()` 遍历（`ResourceTicketService.cs:63-67`），正常情况下票据数远小于上限，不是 1.4s 主因 |
| 6 | `Uri.EscapeDataString(physicalPath)` 与字符串拼接 | 微秒级 |
| 7 | `await Task.CompletedTask` | 无真实异步点；但 `await` 会经由状态机/调度器继续执行，若线程池正被并发请求占满可能产生排队延迟（本次日志中同请求 `detectMs=1`、`controllerMs=11` 说明线程池当时基本空闲，概率低） |

**结论（基于代码事实）**：`CreateRemoteSourceAsync` 内部**没有锁竞争、没有密钥加载、没有网络调用、没有磁盘写入、没有密码学重运算**；除 `File.Exists(physicalPath)` 外均为纯内存微秒级操作。`sourceMs=1402ms` 不可能由票据签发逻辑本身产生，最大嫌疑是 `File.Exists` 在慢速/网络挂载文件系统上的元数据访问延迟，其次是进程首次调用相关静态初始化或线程池调度抖动；但由于目前没有子阶段埋点，**不能从现有日志唯一确定**，需增加分段计时确认。

同一请求的旁证：

- `checkMs=0`（第一次 `File.Exists` 快，说明当时 dentry 缓存命中）；
- `probeMs=951`（本机 ffprobe 读取该文件超过 900ms，显著高于典型本地磁盘；说明该文件所在存储 I/O 延迟高）；
- `workerProbeMs=236`（Worker 通过 HTTP 访问同一文件反而仅 236ms，说明网络回调路径正常，进一步倾向于 pfd71 侧本地挂载路径的访问抖动）。

### 2.2 需要补充的细粒度追踪（用于实证 1402ms）

建议在 `CreateRemoteSourceAsync` 内增加匿名阶段计时（仅数值，不输出路径/票据）：

1. `sourceConfigMs`：`GetRemoteConfigSnapshotInternal`；
2. `sourceExistsMs`：`File.Exists(physicalPath)`（或改用 `FileInfo` 一次性 stat 后续复用）；
3. `sourceTicketMs`：`AdminCredentialService.Account` + `ResourceTicketService.Issue`；
4. `sourceUrlMs`：URL 拼装与返回。

同时在 `TryStartRemoteSessionAsync` 记录 `sourceMs` 与 `probeMs` 的时间关系，区分“首次冷路径”与“二次请求热路径”。

### 2.3 零风险/低风险优化方案

| 方案 | 风险 | 说明 | 预期收益 |
| :--- | :--- | :--- | :--- |
| **A. 源描述短时缓存（按 `physicalPath` + 配置版本）** | 低（需处理安全戳轮换/配置变更） | 当前同一文件连续 seek 每次新建票据并拼 URL。可缓存 `RemoteTranscodeSource`（或缓存已签发 ticket）较短 TTL（如 30~60s，且仅在 `ExpiresAtUtc - now > 60s` 时复用），并在 `SaveRemoteConfigAsync`、`RotateSecurityStamp` / `ValidateSecurityStamp` 失败时清空。票据本身为 windowed，天然可复用；注意安全戳轮换后旧票据会被中间件拒绝，缓存需校验 `adminCred.Account.SecurityStamp` 快照一致 | 命中缓存时 `sourceMs` → <1ms；减少 `RandomNumberGenerator`、字典写入与 `File.Exists` 次数 |
| **B. 预热静态初始化** | 极低 | 在 `VideoHlsStreamService` 构造或应用启动时后台执行一次 `_ticketService.Issue`（签发一个不使用的短票据）与 `_adminCredential.Account` 读取，消除首调静态初始化成本 | 首请求消除一次性初始化抖动（若 1402ms 部分来自首调初始化） |
| **C. `File.Exists` 结果以本次请求已确认的存在性为准** | 低 | `StartOrReuseSessionAsync` 第 545 行已检查 `File.Exists`，`CreateRemoteSourceAsync` 再次 `File.Exists` 重复 stat；可增加 `skipExistsCheck` 参数或复用调用方已取得的 `FileInfo`（注意若文件在请求间隙被删除，Worker 侧最终仍会失败，风险可接受；或保留检查但并行化） | 消除重复 stat；若命中慢挂载可省数百 ms |
| **D. 将 `CreateRemoteSourceAsync` 与其它准备阶段并行** | 中 | 当前 `StartOrReuseSessionAsync` 顺序执行 `DetectAsync` → `ProbeAsync` → `TryStartRemoteSessionAsync`（内含 source 签发）。若 `sourceMs` 主要是 `File.Exists`，可与 `ProbeAsync` 并行发起；但票据 URL 依赖文件存在性检查与配置，并行需处理 null 与错误语义 | 与 `probeMs` 重叠，最多省约 1s（在慢文件系统上） |
| **E. 组合 `FileInfo` 与票据签发** | 极低 | `FileInfo` 一次 stat 同时得到存在性/长度/最后修改时间（`sourceKey` 计算已使用 `new FileInfo(physicalPath)`，见 `VideoHlsStreamService.cs:561-562`），可复用避免额外系统调用 | 减少一次元数据访问 |

不建议：把票据签发移到 WebHost 启动时长期缓存（安全戳轮换/权限边界风险高）；改变 TTL 上限（600s 已满足单次播放）。缓存方案必须保留“配置变更立即失效”和“安全戳轮换失效”两条不变量。

---

## 3. 分期优化方案、预期收益、风险与回归

### 3.1 分期计划

#### 第一期（P0，根因修复，改动极小、收益最大）

1. **启用远端源 HTTP Range 支持**（二选一或同时做）：
   - 方案 A（最小改动）：`CreateRemoteSourceAsync` 拼接源 URL 时追加 `&inline=true`，直接复用 `ContainerFileSystemAdapter.Transfer.cs:277-309` 已具备 `enableRangeProcessing: true`、`lastModified`、`entityTag` 的 inline 分支（该分支同样走 `CheckFileAccessAsync` 与受保护路径校验，权限语义一致）。注意确认 inline 分支返回 `video/webm` 等 MIME，符合 ffmpeg 预期且仍受票据中间件保护。
   - 方案 B（彻底修复能力分叉）：在 `ContainerFileSystemAdapter.DownloadAsync` 非 inline 分支（`:246`）也传入 `enableRangeProcessing: true`、`lastModified`、`entityTag`，与 inline 分支对齐；并评估 `Content-Disposition: attachment` 对 ffmpeg 无影响（不影响拉流）。
   - 二者同时做最稳妥：即使其它调用方（外部播放器、离线任务）需要非 inline 下载，也能获得 Range/条件请求能力。
2. **Worker 侧显式声明/校验输入可 seek**：在 `_watch_hls` 或新建会话前对源 URL 发起轻量 `Range: bytes=0-0` HEAD/GET 探测（单次、复用连接），将 `inputSeekable` 写入 `timings`/`attempts`；若服务端未返回 206/`Accept-Ranges`，记录告警并仍尽量走现有逻辑（或在 `-ss` 不可靠时选择降级策略）。该探测应可复用 `_probe_source_info` 的请求或合并为一次带 Range 的 ffprobe。
3. **主输入 probe 参数调优（可选小项）**：对 `sess.start > 0` 的 HTTP 输入增加 `-probesize` 与 `-analyzeduration` 上限（例如 2M/1s 起步灰度，观察是否出现 `non-existing PPS`、首帧缺失），避免默认 5MB/5s 探测在慢源上额外拉取。
4. **回填缺失 trace 字段**：`ApplyWorkerTimings` 补 `firstFrameMs`；WebHost 日志增加远端 `attempts` 摘要（匿名枚举 `reason/errorClass`）或 Worker `timings` 扩展 `inputSeekable/seekMs/firstByteMs`，用于验证 Range 命中。

**预期收益**：`workerFirstSegmentMs` 从 14873ms 降至大致 **2.5~5s** 区间（2s 首片输出时长 + 解码/硬编启动 + 目标关键帧前读），整体 `totalMs` 从 17.6s 降至约 **5~9s**（同时 `sourceMs` 修复后进一步下降）。预期收益主要来自消除 190MB 顺序读取/丢弃；实际值受源盘 I/O（见 `probeMs=951`）与 VP9 4K 解码速率影响。

**风险与权衡**：
- `inline=true` 分支会返回 `private, max-age=3600` 缓存头与 inline MIME；需确认不破坏既有权限与安全头；票据为 windowed 可重复请求，但若未来改为 single-use 票据需注意 Range 多次请求会失败；
- 启用 Range 后响应为 206 分片，需确认 WebHost 的 `Results.File` 在 AOT 下行为正常及反向代理/鉴权中间件不吞掉 `Range` 头；
- 调小 `probesize/analyzeduration` 可能引起个别封装（无索引 MKV/损坏文件）首帧识别失败，需保留现有回退/冷却与灰度开关；
- Worker 增加 Range 探测引入一次额外 RTT（约几十 ms），可与现有 ffprobe 合并避免净增。

#### 第二期（P1，稳健性提升）

1. `sourceMs` 子阶段埋点 + 短时源票据缓存 / 复用 `FileInfo` / 首次静态初始化预热（第 2.3 节方案 A~E）；缓存失效绑定配置版本与安全戳。
2. Worker 首片节奏优化：评估 `-hls_init_time`（首片更短，如 1s）或首片关键帧强制提前，同时保证 `EXT-X-TARGETDURATION` 与 `independent_segments` 兼容；评估 `-analyzeduration 2M` 等参数灰度。
3. 优化 `startup_grace`/deadline 策略：在已确认可 seek 后可将 `start>0` 的 `startup_grace` 从 18s 收回（如 8~10s）以更早暴露退化；为回退计划保留独立预算，避免首轮慢导致所有回退被判 `insufficient_budget`。
4. Worker 首片事件通知（可选）：用长轮询/事件替代 250ms 状态轮询，`pollWaitMs=16061` 中平均轮询间隔/首轮 RTT 可压缩约 100~250ms，优先级低于 P0。

#### 第三期（P2，结构性可选）

- 为慢速网络挂载源增加读取预取/本地缓存策略评估（需注意磁盘配额与只读挂载约束）。
- 对 WebM/MKV 增加 Cues/SeekHead 预检（通过 ffprobe/二进制头部）并记录索引位置；对无 Cues 文件提前选择更保守的实验/提示。
- 评估 fMP4 分片或更小首片对前端 MSE 启动的收益（与远程 seek 耗时有叠加）。

### 3.2 防回归验证用例

| 编号 | 验证项 | 方法 | 通过标准 |
| :--- | :--- | :--- | :--- |
| T1 | 远端源 `inline=true` 支持 Range | 用 windowed 票据请求 `/api/Files/Download?path=...&target=container&inline=true` 带 `Range: bytes=0-99` | 返回 206、`Content-Range` 正确、`Accept-Ranges: bytes`；重复请求仍可用；`HEAD` 正常 |
| T2 | 非 inline 下载 Range 兼容 | 同上不带 `inline`（若实施方案 B） | 返回 206；非法 Range 返回 416；无 Range 返回 200 全量 |
| T3 | 票据与权限回归 | 无票据/过期票据/错误安全戳/错路径 Range 请求 | 分别返回 401/403；不得因 Range 绕过 `ResourceTicketMiddleware` 或 `CheckFileAccessAsync`；安全戳轮换后缓存源立即失效 |
| T4 | Worker ffmpeg 命令与 seek | 单元/集成测试：构造 `start=27.3` 的会话命令，拦截/打印参数 | `-ss` 位于 `-i` 前；`-c:v h264_mediacodec` 输入顺序正确；HTTP 源请求带 Range（可用本地 fake HTTP server 断言收到 Range 并记录请求字节数） |
| T5 | 首片耗时 A/B | `<PFD71_HOST>` + `<WORKER_HOST>` 对同一 190MB 4K60 VP9 WebM，`start=27`，冷/热各 10 次 | `workerFirstSegmentMs` p50 ≤ 5s、p95 ≤ 9s；`totalMs` p50 ≤ 7s；相对基线 14.9s 显著下降；无 `no_progress`/重复 attempt |
| T6 | 多封装横向回归 | MP4（faststart 与非 faststart）、MKV、WebM 各 `start>0` 用例 | 均成功首片；MP4/MKV 不劣化；`start=0` 路径耗时无回退 |
| T7 | trace 字段与脱敏 | 检查 `HlsPhaseTimings`/日志/响应头/诊断接口 | 新字段均为匿名数值/枚举；不出现真实路径、票据、Token 或私网地址 |
| T8 | 异常回退 | 模拟源端不返回 Range 或中途断连 | Worker 仍能按现有回退逻辑结束会话并报错，不挂死；WebHost 正常回退本机/返回超时；无孤儿进程 |
| T9 | 前端/门禁 | `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node .githooks/security-gate.cjs --staged` | 全部通过 |

### 3.3 回退策略

- **P0 开关化**：为 `CreateRemoteSourceAsync` 是否追加 `inline=true`、非 inline 分支是否启用 Range 保留配置/环境变量开关（默认开启后灰度）；出现权限、代理兼容或播放器异常时一键切回旧 URL，不需回滚部署。
- **Worker 探测与参数开关**：`inputSeekable` 探测与 `probesize/analyzeduration` 调整通过 Worker 配置/环境变量控制，出现兼容问题可禁用探测、恢复默认参数；`attempts` 与 `startup_grace` 保持现有回退与 120s 冷却保护。
- **源票据缓存回退**：缓存为纯内存、短 TTL、可按配置项关闭；关闭后行为与当前完全一致（每次新建票据）。安全戳/配置变更清空逻辑即使异常也不会放行旧票据，因为最终仍由 `ResourceTicketMiddleware` 校验安全戳与过期时间。
- **发布回退**：C# 侧改动通过现有 HotBundle/ReleaseBundle 槽位回滚（约 2s）；Worker 侧 `worker.py` 支持热更新与旧版本回切（`plugin.json` 版本管理），所有改动保持协议兼容（仅新增匿名 timing 字段）。

---

## 4. 结论摘要

1. **`workerFirstSegmentMs=14873ms` 的最大根因是远端源端点没有启用 HTTP Range**：`CreateRemoteSourceAsync` 生成的 `/api/Files/Download?...&target=container&ticket=...` 走非 `inline` 分支，`ContainerFileSystemAdapter.Transfer.cs:246` 的 `Results.File` 未设置 `enableRangeProcessing: true`，导致 ffmpeg 虽已把 `-ss` 放在 `-i` 前（`worker.py:840-842`），仍无法在 HTTP 上字节级 seek，只能对 190MB WebM 顺序读取/丢弃到 `start=27s` 附近，叠加 2s 分片输出、VP9 4K 解码与 `h264_mediacodec` 双进程封装，最终约 14.9s。`workerSpawnMs=5`、`workerProbeMs=236` 排除了进程启动与源探测开销。
2. **`sourceMs=1402ms` 不来自票据签发逻辑本身**：`CreateRemoteSourceAsync` 内除 `File.Exists(physicalPath)` 外均为纯内存微秒级操作，无锁竞争、无文件写入、无网络/密码学重运算；最可能来源是慢速/网络挂载文件系统上的文件存在性检查或首次调用初始化抖动。需增加 `sourceConfigMs/sourceExistsMs/sourceTicketMs` 埋点实证，并可用短时票据缓存 + 复用 `FileInfo` + 启动预热低风险压缩。
3. **最快落地的优化**是在 `CreateRemoteSourceAsync` 源 URL 追加 `inline=true`（复用已支持 Range 的分支）并补齐非 inline 分支的 `enableRangeProcessing: true`，同时在 Worker 透出 `inputSeekable/firstFrameMs` 验证命中；预期首片从 ~14.9s 降至约 2.5~5s，整体起播从 ~17.6s 降至约 5~9s。


---

## 7. 修复实施与真机复测对比（2026-12-24）

### 7.1 已实施修复
1. `VideoHlsStreamService.cs`：远端源 URL 追加 `&inline=true`（命中支持 `enableRangeProcessing: true` 的流式分支），并通过内部 `CreateRemoteSourceCore` 跳过已校验路径的重复 `File.Exists` 与无意义 `async` 调度。
2. `ContainerFileSystemAdapter.Transfer.cs`：非 inline 下载分支同步补齐 `enableRangeProcessing: true`。

### 7.2 `pfd71` 热更新后 4K 60FPS WebM 断点续播（`start=30`）对比

| 指标 | 修复前（断点续播） | 修复后（`start=30`，`vp9_mediacodec → h264_mediacodec`） | 变化 |
| :--- | :--- | :--- | :--- |
| `prepareMs` / `detectMs` | `1365ms`（初版） / `1ms` | **`0ms`** | **-100%** |
| `sourceMs` | `1402ms` | **`1ms`** | **-99.9%** |
| `workerFirstSegmentMs` | `14873ms` | **`5687ms`** | **-9.2s (-61.8%)** |
| `totalMs` | `17599ms` | **`8018ms`**（含 Worker 重启后首次 `workerCapsMs=1761ms`，热态约 **~6.2s**） | **-9.6s (-54.4%)** |
