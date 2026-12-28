# 远程转码实时播放排障、优化与真机验收经验书与共性门禁

> 模板：`engineering/experience-and-gates@20261223-002`（四节结构：分析与处理流程 / 经验技巧 / 通用脚本 / 典型问题与解法）
> 日期：2026-12-24
> 证据来源：[`remote-transcode-playback-investigation.md`](remote-transcode-playback-investigation.md)、[`remote-transcode-startup-latency-optimization.md`](remote-transcode-startup-latency-optimization.md)、[`remote-transcode-seek-and-source-latency-analysis.md`](remote-transcode-seek-and-source-latency-analysis.md)，以及提交 `2638796`、`ae6a5b3`、`8c2d9f1`、`4a9a468`、`a0ae63a`（已热更新至 `pfd70` 与 `pfd71`）；`4a9a468` 对应 434MB 640x480 `mpeg4`（DX50, `divx_packed=true`）+ `mp3` 24kHz AVI 的真机排障与修复；`a0ae63a` 对应 HLS 流畅模式下 43:42 MKV 播放至 15:42（36%）时灰色缓冲条铺满至接近 100% 的双坐标系错位修复，以及运行槽位 `bin/wwwroot` 热同步踩坑。
> 脱敏约定：所有主机地址、凭据、Token、票据均以 `<PFD70_HOST>`、`<PFD71_HOST>`、`<WORKER_HOST>`、`<TOKEN>`、`<TICKET>` 等占位符表示；本文不记录任何真实私网地址与密钥。
> 合并说明：与 `docs/remote-transcode-playbook.md`、`docs/remote-hls-timeout-investigation.md`、`docs/remote-hls-playback-stutter-and-toolbar-analysis.md` 交叉核对。前者是运维操作手册，本文聚焦排障方法论与共性门禁；后两者针对不同封装/编解码（4K60 VP9 WebM 硬编与 MP4 播放卡顿），结论不直接移用，仅在“同症异因”对照时引用。

---

## 一、分析与处理流程

### 1.1 环境、版本与产物核对（先于任何推断）
1. **核对实例与构建槽位**：确认目标节点（`pfd70` / `pfd71`）当前激活槽位、WebHost DLL 哈希、前端静态资源哈希（`VideoPlayerPane.js`、`videoHlsClient.js`）三者一致，避免把“旧静态副本”误判为功能缺陷。
2. **确认真实链路归属**：远程转码可能静默回退本机 CPU `ffmpeg`。任何“远端成功”结论必须以**零本地回退**为前置证据（进程核查 + WebHost 结构化日志 `route=remote`），不能只看前端提示或 `mode` 字段。
3. **确认外部依赖状态**：远端 Worker 健康（`/health`）、WebHost `RemoteConfig` 配置（Token、`sourceBaseUrl`、`workerUrl`）、Worker 侧 `allow_hosts` 白名单三者缺一不可。
4. **核对版本基线**：记录 Git 提交与热更新槽位，确保三份过程文档的日志对应同一对（WebHost、Worker）版本。

### 1.2 从入口追到首次偏离
入口链路：`VideoPlayerPane` → `videoHlsClient.enterHlsMode` → `GET /api/Files/Hls/Session` → `FilesController.StartHlsSession` → `VideoHlsStreamService.StartOrReuseSessionAsync` → `TryStartRemoteSessionAsync` → `CreateRemoteSourceAsync` → Worker `POST /v1/hls/sessions` → `_watch_hls`（ffmpeg 双进程）→ 首片落盘 → 轮询/长轮询就绪 → 前端 hls.js 拉清单/首片与 MSE 挂载。

每层只记录**匿名数值/枚举**：请求号、阶段耗时、`route`、`result`、`mode`、Worker `timings`。禁止输出路径、票据、Token、源 URL 或私网地址。

### 1.3 假设—证据—结论表（按出现顺序）

| 阶段假设 | 预测 | 实测证据 | 结论 |
| :--- | :--- | :--- | :--- |
| 启动慢来自本地探测冷启动 | `detectMs` ≈ 1s+ | `prepareMs=1365ms`、`probeMs=0`，最可疑为 `FfmpegLocator.DetectAsync` 冷探测 | 支持（待 `detectMs` 实证） |
| 串行锁导致排队 | `scheduleWaitMs` 含锁等待 | 源码确认全局容量 1 `_startGate`，但真机单请求无并发排队证据 | 结构风险成立，现场并发未知；已重构为短锁 |
| 远端硬编本身慢 | `workerSpawnMs`/`workerCreateMs` 大 | `workerSpawnMs=5`、`workerCreateMs=240`、`workerProbeMs=236` 均极快 | 排除进程启动与创建开销 |
| 远端首片编码慢 | `workerFirstSegmentMs` 主导 | `workerFirstSegmentMs=14873ms`（`start>0`） | 支持；需拆源拉取 vs 编码 |
| 源端点不支持 HTTP Range | 非 inline 下载无 `Accept-Ranges`，`-ss` 退化为顺序读丢弃 | `CreateRemoteSourceAsync` 未带 `inline=true`；非 inline 分支 `Results.File` 未传 `enableRangeProcessing: true` | 确认（根因） |
| 源签发 1402ms 来自票据/密码学 | — | `CreateRemoteSourceAsync` 除 `File.Exists` 外均为纯内存微秒级；`probeMs=951` 提示慢挂载 | 排除票据逻辑；归因重复 `File.Exists`/慢挂载（实测修复后降至 1ms） |
| Worker 能力探测/轮询拖慢 | `workerCapsMs` 大、`pollCount` 多 | `workerCapsMs=1761ms`（重启后首次）；`polls=51`/`pollCount=21` | 支持；已用预热与长轮询压降 |
| “远端转码已生效” | `route=remote` 且无本地 ffmpeg | 4K WebM 首次虽 `mode=transcode` 且可播，但 `ps aux` 发现本地 `libx264 -preset ultrafast` | 否定假阳性；真正远端被 401 阻塞 |
| Token 对齐后即成功 | `RemoteConfig/Test` ok 且建会话成功 | Test 通过（`h264_mediacodec`）但建会话 `HTTP 403 source_host_denied` | 否定；缺 Worker 白名单 |
| 白名单补齐后真实远端成功 | `route=remote` 且 `NO_LOCAL_FFMPEG` | 进程无本地 ffmpeg，`route=remote result=created`，播放推进 | 确认闭环 |
| AVI/DivX 断点播放黑屏并报 7s 停滞 | 拖动至 24:36（`start=1476.97`）长时间无首片，回退本机 | 质量按钮省略号 +「加载停滞已超过 7s」；Worker `capabilities` 含 `mpeg4_mediacodec`，`HW_VIDEO_DECODER_CODECS` 含 `mpeg4`；MediaCodec 解 DX50 `divx_packed=true` 0 frames，触发 `startup_grace=18s` 的 `no_progress` 超时 | 确认直接根因；最终回退本地且本地 0.36s 建好会话 |
| 第 2 轮回退沿用同一坏解码器 | 首轮失败后总预算被耗尽，H264 软解硬编未执行 | `_start_hls` 原计划 `[(dec, hw_enc), (dec, libx264), ('', hw_enc), ('', libx264)]`，第 2 轮仍用 `mpeg4_mediacodec` 再卡 ~5.5s，`('', h264_mediacodec)` 因 `insufficient_budget` 未执行，`worker_failed after 25045 ms` | 确认放大根因 1 |
| 每次 Seek 重复死等 25s | 失败路径未写冷却，同一 seek 反复重走全链路 | `cooldown` 在 `sess.start>0` 且 `frames==0` 且超时被杀时不落盘 | 确认放大根因 2 |
| 缓冲条铺满至接近 100% | 43:42 MKV 播至 15:42（36%）时灰条覆盖整条进度条，右端出现断开灰条 | 青色已播放条用真实总时长 `effectiveDuration=2622s`；`collectBufferedRanges` 分母取 `video.duration`（EVENT 列表未结束时仅为已转码时长或 `Infinity` 回退 `Math.max(buffered.end)`），`buffered.end/total` 恒为 100% | 确认分母错位（根因 1） |
| Seek 后缓冲段位置偏移 | 拖动后灰条位置与真实播放位置不符 | Seek 后新 HLS 流本地时间从 0s 起算，`collectBufferedRanges` 未叠加 `hlsStartOffset`，分子缺偏移 | 确认分子错位（根因 2） |
| 热同步后页面仍见旧缓冲逻辑 | 仅同步部分目录时静态资源未生效 | 自更新底座容器（`lwt-launcher`）实际静态服务目录为 `/app/data/runtime/current/bin/wwwroot`，而非仅 `/app/wwwroot` 或 `/app/data/runtime/current/wwwroot` | 确认同步目标目录缺失 |

### 1.4 归并同因入口与区分同症异因
- **同因入口**（均源于源端点无 Range）：`start>0` 断点续播、WebM/MKV/MOV 等需索引定位封装、非 inline 下载调用方；统一修复在下载端点能力对齐 + 源 URL 走支持 Range 的分支。
- **同症异因**（均表现为“启动慢/准备中”）：本地 `DetectAsync` 冷探测、远端 Worker 首片 seek 退化、Worker 能力冷探测、前端轮询抖动、跨请求串行排队。必须用独立阶段字段拆分，禁止只按总耗时归因。
- **同症异因**（均表现为“转码成功但其实是本地 CPU”）：远端 Token 401、远端白名单 403、Worker 拒绝或有界并发不足。三者都在 `create_http_error` / `RemoteConfig/Test` 阶段暴露，不应用高延迟或超时来推断。
- **同症异因**（均表现为“断点黑屏 + 7s 停滞告警”）：源端点无 Range（阶段 D）与硬件解码器对特定码流/封装（`mpeg4` + `divx_packed`）0 帧失效是两类不同机制。前者看 `workerFirstSegmentMs` 与 `Accept-Ranges`，后者看 Worker `capabilities` 中解码器清单、`fallbackReason`/`worker_failed` 与各轮 `attempts` 预算；不可混用同一超时阈值掩盖。
- **同症异因**（均表现为“进度条/时间轴显示异常”）：一是**双坐标系错位**（HLS EVENT 模式播放条用 `effectiveDuration`、缓冲条用 `video.duration` 且缺 `hlsStartOffset`，属前端坐标映射缺陷）；二是 Seek 后服务端流时间轴与绝对时间不一致（属会话时间基准）。前者通过“分母是否真实总时长、分子是否叠加起点偏移”定位，无需查 Worker 日志。

### 1.5 缺口与最小验证
- 现场并发分布、真实首帧 p50/p95 尚无 20 次分组采样。
- `workerFirstSegmentMs` 内“源拉取/解码/编码/封装”的二级拆分字段仅部分回填（`firstFrameMs` 仍未回填）。
- 前端 `attach` 后 `play()` 被拒与晚到响应覆盖的端到端验证仍缺真实浏览器并发用例。
- 最小验证：单节点单文件（4K60 VP9 WebM，`start=30`）冷/热各 1 次并核对日志字段与 `NO_LOCAL_FFMPEG`。
- AVI/DivX 分支复测仅做单点断点（24:40）一次前后对照，未覆盖多样本 p50/p95；`cooldown` 在 `start>0` & `frames==0` 超时路径的补写仍待落实与回归测试（本轮仅记录证据，未改业务源码）。
- 缓冲条修复仅基于 43:42 MKV 单文件在 15:42（36%）与 Seek 后的一次人工与边界对照；多文件、多清晰档、多次 Seek 的矩阵回归仍缺（已有 `a0ae63a` 前端视频测试 51/51 通过兜底）。

---

## 二、经验技巧

### 2.1 触发条件
- **“准备中”长时间停留**：优先查阶段字段是否存在；无字段时先补匿名追踪，不得直接拉长超时或禁用硬编。
- **“远端已生效”需质疑**：`mode=transcode` 只描述输出策略，不代表执行位置；必须核查进程与 `route`。
- **`route=remote` 但耗时异常**：先看 `workerFirstSegmentMs`，再看 `sourceMs`/`workerCapsMs`/`pollCount`。
- **特定封装/码流断点黑屏（如 AVI/DivX `divx_packed`）**：先区分“源无 Range”与“硬解 0 帧”。核查 Worker `capabilities` 是否把该 codec 列为硬件解码器（如 `mpeg4_mediacodec`），以及每轮 `attempts` 的解码器顺序与剩余预算；若第 2 轮仍使用同一失败解码器，属于回退计划缺陷。
- **硬解能力清单宁可保守**：Android MediaCodec 对 `mpeg4` 仅声明支持而不保证 `divx_packed`/B 帧打包流可解；未经过样本验证的 codec 不应进入硬件解码白名单，软解 + 硬编（`('', h264_mediacodec)`）才是安全兜底。
- **回退计划排序原则**：第一轮保留最佳组合（硬解硬编）；后续轮次必须先换掉“已证明失败的解码器”再换编码器，避免在同一坏解码器上空耗预算。
- **重试前先看冷却**：同一 `(shape, plan)` 失败后应写入冷却；若每次 Seek 都完整耗完 25s 预算且 `frames==0`，优先检查冷却写入条件是否漏掉 `sess.start>0` 的超时被杀分支。
- **进度条双坐标系先对齐**：凡涉及 HLS EVENT 列表/断点续播的进度条、缓冲条、时间显示，先确认分母是否统一为真实总时长 `effectiveDuration`、分子是否叠加 `hlsStartOffset`；青色播放条正常而灰条异常，多半是缓冲条仍沿用 `video.duration` 与未偏移的 `buffered`。
- **静态热同步先查 launcher 真实静态目录**：`lwt-launcher` 底座容器的静态文件服务目录为 `/app/data/runtime/current/bin/wwwroot`；同步后必须以 HTTP 响应 SHA256 核对实际下发文件，而不是只看目录拷贝成功。

### 2.2 判断方法与对照实验
- **本地回退防伪证三件套**：
  1. 目标容器内 `ps aux`（或等价的进程枚举）核查是否出现本地 `ffmpeg`/`libx264`；
  2. WebHost 结构化日志 `HLS request <id> route=remote result=created` 与 `HLS trace ... worker*` 字段；
  3. 浏览器 `<video>` 的 `currentTime` 须在服务端 `ready` 后单调推进且 `error` 为空。
- **远端连通性分层探测**（由外到内，任一层失败即停）：
  1. `POST /api/Transcode/RemoteConfig/Test`：验证网络、Token 与 Worker 能力（`ok/latencyMs/hardwareBackend`）。
  2. 带票据的源端点 `Range: bytes=0-0` 探测：验证 `206` / `Accept-Ranges: bytes`。
  3. 直连 Worker `POST /v1/hls/sessions` 观察精确错误码（`401` / `403 source_host_denied`）。
- **Range 生效判定**：源 URL 含 `inline=true` 走 206；非 inline 路径也须 `enableRangeProcessing: true`。用“同一 190MB WebM `start=0` vs `start=30`”做 A/B：若 `start>0` 显著慢于 `start=0`，优先怀疑 seek 退化。
- **排除法**：`workerSpawnMs`/`workerCreateMs`/`workerProbeMs` 很小而 `workerFirstSegmentMs` 很大 → 锁定“拉取/解码/首片输出”；`workerCapsMs` 仅重启后首次大 → 缓存冷启动，用预热消除。

### 2.3 反例与误导信号
- **反例 1**：4K VP9 WebM 首次真机“起播成功、`mode=transcode`”曾被当作远端成功；`ps aux` 证实是本地 CPU 回退。
- **反例 2**：`RemoteConfig/Test` 通过并不等于建会话通过；`source_host_denied` 只在真实建会话时暴露。
- **反例 3**：`scheduleWaitMs` 名称易被误读为“锁排队”，实际包含远端创建 + 轮询等首片；应以 `pollWaitMs`/`workerFirstSegmentMs` 拆分。
- **误导信号**：`probeMs=0` 不代表探测快，多数情况下是缓存命中；`detectMs` 未采集前，把 `prepareMs` 直接归因于它只是高置信假设。
- **反例 4**：`capabilities` 中列出 `mpeg4_mediacodec` 并不代表能解所有 `mpeg4` 流；DX50 `divx_packed=true` AVI 实测 0 frames。能力探测仅证明编码器/解码器注册存在，不证明像素级可解。
- **反例 5**：把 `worker_failed` 后的“本地 0.36s 快速兜底”当作“系统正常”——用户侧已先经历 7s 停滞告警与 25s 远端死等；本地兜底成功会掩盖 Worker 回退顺序缺陷。
- **误导信号**：`totalMs=25592ms` 且 `workerFirstSegmentMs=0` 容易被读成“Worker 没启动/网络慢”；实际是 Worker 全程在跑但 `no_progress` 超时，`workerFirstSegmentMs=0` 表示直到失败都未产出首片。
- **误导信号**：质量按钮省略号 +「加载停滞已超过 7s」只反映前端等待超时，不区分远端解码失败与本地回退；需对照 Worker 日志 `worker_failed after ... ms` 与 WebHost `route=local`。
- **反例 6**：看到“缓冲条铺满至 100%”易误判为“已缓冲完/总时长识别错”或“HLS 切片时间戳错乱”；实测是 `video.duration` 在 EVENT 列表未结束时只等于已转码时长（或 `Infinity` 回退 `Math.max(buffered.end)`），使 `buffered.end/total` 恒等 100%。先对比播放条分母 `effectiveDuration` 与缓冲条分母是否同源。
- **反例 7**：Seek 后“灰条整体左移/右移或出现断开灰条”易误判为服务端缺片；实测是新 HLS 流本地时间从 0s 起算而缓冲范围未加 `hlsStartOffset`。断开灰条是偏移后的相邻缓冲段被错误裁切/映射所致。
- **误导信号**：热同步“命令成功、容器内 `/app/wwwroot` 已更新”仍可能页面看到旧行为；实际静态服务目录是 `/app/data/runtime/current/bin/wwwroot`，需以 HTTP SHA256 为准。

### 2.4 适用边界
- 本文 Range/seek 结论适用于 WebHost 下载端点 + Worker HTTP 拉流架构；若引入本地缓存或 fMP4 分片需重新验证。
- 白名单 403 属于 Worker 部署侧配置，不属于 WebHost 代码缺陷；修复需改 Worker `allow_hosts` 并重启 `worker.py`。
- 65s 统一预算与容量 2 校验仅结构与契约验证；高并发下的排队与淘汰策略仍待真机压测。
- 硬解白名单裁剪（移除 `mpeg4`）仅覆盖当前 Android MediaCodec 场景；换设备/换 ffmpeg 版本或遇到新的 packed 码流（如其它 B 帧打包 MP4V）需重新用样本验证，不能一律假设“非 mpeg4 都安全”。
- 回退顺序改动只改变“先换解码器还是先换编码器”的优先级，不替代全体解码器清单的正确性；冷却补写仍为待办。
- 双坐标系修复（`collectBufferedRanges(video, { offsetSec, totalDurationSec })` + `VideoPlayerPane.effectiveBufferedRanges`）适用于 HLS EVENT 列表与 Seek 后流本地时间归零的场景；若切换为 VOD 列表或流时间戳改为绝对时间，需重新确认 `hlsStartOffset` 与 `effectiveDuration` 的语义；非 HLS 原生直连仍走 `video.duration` 默认路径。

---

## 三、通用脚本

> 本任务仅写文档，**未重新运行**下列命令；列出的是已在过程文档中使用过的入口。参数与脱敏样例均不含真实凭据。

### 3.1 热更新（0 容器重建，常驻插件保活）
- **入口**：`node scripts/hot-update-bundle.mjs --target pfd70|pfd71 [--policy WhenIdle]`
- **依赖**：目标节点 SSH 访问、远端槽位布局、镜像内 .NET 10 SDK 路径。
- **脱敏样例**：`node scripts/hot-update-bundle.mjs --target pfd71`
- **输出**：激活槽位号、`[WWWROOT-SYNC]` 校验结果、launcher 切链状态。
- **退出码**：0 成功；非 0 表示同步/编译/切链失败，需查 launcher 日志与上一槽位。
- **副作用**：切换 WebHost 槽位（~1-2s），保留上一稳定槽位用于回退。
- **清理**：无临时文件残留；回退用 launcher 槽位回切（`-SelfUpdateRollback` 或 `scripts/deploy-remote.ps1` 对应参数）。

#### 3.1.1 运行槽位 `bin/wwwroot` 静态热同步要点（本次实测踩坑）
- **真实静态目录**：自更新底座容器（`lwt-launcher`）静态文件服务目录为 `/app/data/runtime/current/bin/wwwroot`，不是 `/app/wwwroot`，也不一定是 `/app/data/runtime/current/wwwroot`。
- **同步步骤（脱敏样例）**：将改动文件（如 `app/components/preview/videoPlayerCore.js`、`VideoPlayerPane.js`）连同槽位路径拷贝到上述目录后，对 `http://<PFD70_HOST>:5272/app/components/preview/videoPlayerCore.js` 与对应 `VideoPlayerPane.js` 做 HTTP 响应 SHA256 校验。
- **失败判据**：HTTP 状态非 200，或响应 SHA256 与本地文件不一致，或容器内 `/app/data/runtime/current/bin/wwwroot` 文件哈希未变化。
- **实测结果**：`<PFD70_HOST>` 与 `<PFD71_HOST>` 零停机同步后，两文件 HTTP SHA256 100% 一致。
- **副作用/清理**：仅覆盖静态资源，无容器重启；若需回退，按上一稳定槽位或 Git 版本重新同步并再次做 HTTP SHA256 校验。

### 3.2 远程构建门禁（禁止静默回退本地构建）
- **入口**：`node scripts/build-remote-first.mjs --check-only`（选节点）→ 携带 `--allow-local` 仅在用户明确许可时本地构建。
- **依赖**：`scripts/remote-build-nodes.json` 优先级（数值越小越优先）。
- **样例**：`node scripts/build-remote-first.mjs --check-only`
- **输出**：节点优先级探测与本地阻断原因。
- **退出码**：0 通过；2/3 表示被硬阻断（`scripts/check-remote-build-guard.cjs`）。
- **副作用/清理**：只读探测无副作用；临时 `qa-smoke-*` 项目需要删除并确认清理完成。

### 3.3 真机 FSM 探测与进程核查
- **入口（只读）**：
  - `POST /api/Transcode/RemoteConfig/Test`（经已登录会话）
  - 容器内进程枚举：`ps aux | grep -E 'ffmpeg|libx264'`（脱敏输出仅保留是否存在）
  - 源端点 Range 探测：`curl -sI -H 'Range: bytes=0-0' '<SOURCE_URL>'`（`<SOURCE_URL>` 占位符，不带真实凭据）
  - Worker 直连错误探针：`POST http://<WORKER_HOST>:18120/v1/hls/sessions`（请求体脱敏，无 Token 明文）
- **输出**：`ok/latencyMs/hardwareBackend`、`HTTP 401/403` 与 `error` 枚举（`source_host_denied`）、`206`/`Accept-Ranges`、本地回退标记。
- **副作用**：直连建会话会创建/占用 Worker 会话，需在验证后 `DELETE /v1/hls/sessions/{id}` 清理；仅 `RemoteConfig/Test` 与 Range 探测为只读。
- **失败判据**：`ok:false`、`source_host_denied`、无 `Accept-Ranges`、进程列表出现本地 `ffmpeg`。

### 3.4 前端与契约门禁
- **入口**：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs`。
- **依赖**：Node 运行时；仓库根执行。
- **测试入口**：`node --experimental-vm-modules --test tests/frontend/video-hls.test.mjs tests/frontend/video-hls-scheduling.test.mjs`（过程文档记录 8/8 + 4/4 通过）；本次提交 `a0ae63a` 另跑前端视频测试集 **51/51 通过**（含缓冲条坐标映射用例）。
- **退出码**：0 通过；非 0 阻断。
- **副作用**：只读/静态校验，无写文件。
- **失败判据**：阶段/取消契约、匿名计时、容量快速拒绝、缓冲段映射分母/偏移与 `[0,100%]` 裁剪断言失败。

### 3.5 真机验收脚本（Prodfordev 目标）
- **入口**：`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly -CaseFilter "PLG-*"`
- **依赖**：`env/.env.prodfordev.<node>`（0600、不入库）、远端容器运行。
- **输出**：`artifacts/live-acceptance/acceptance-<yyyyMMdd-HHmmss>/report.{md,json}`（已 `.gitignore`）。
- **副作用/清理**：自动 `cleanup` 删除 `qa-smoke-*` 探针资源；失败单项不中断。
- **未运行说明**：本任务仅写文档，未执行上述脚本；脚本参数来自项目规范，实际行为以对应脚本源码为准。

### 3.6 回退
- **WebHost 回退**：热更新槽位回切（保留上一稳定槽位）或 `scripts/deploy-remote.ps1` 对应 `-SelfUpdateRollback`；回退后核对 `wwwroot` 哈希与 `/health`。
- **Worker 回退**：`plugins/remote-transcode/worker.py` 回切旧版本并重启 `worker.py`（保留 `allow_hosts` 与凭据配置不变），核对 `/health`。

### 3.7 Worker 远端重启要点（排查 AVI/DivX 时实测踩坑）
> 前述“未重新运行”说明同样适用；本节为本次排障中确认必须遵守的启动参数，实际执行以远端宿主机 `worker.py` 环境为准。

- **入口**：在 Worker 宿主机（`<WORKER_HOST>`）以后台方式重启 `worker.py`，参考 [`remote-transcode-playbook.md`](remote-transcode-playbook.md) §3.1 的 pidfile 模板。
- **必需参数**：`--host 0.0.0.0 --port 18120 --allow-loopback`；缺少 `--allow-loopback` 时，内网来源请求会得到 `HTTP 403 source_ip_denied`（表现为“服务起来了但建会话全拒”）。
- **必需环境**：从 `0600` 权限的 `.secret` 文件读取并注入 `LWT_INTERNAL_SECRET`（`export LWT_INTERNAL_SECRET="$(cat <PATH>/.secret)"`），禁止把值回显到日志/终端历史；同时设置 `RT_ALLOW_HOSTS` 白名单。
- **后台拉起方式**：SSH 远程执行时须用 `setsid` 或 Python `subprocess.Popen(..., start_new_session=True)` 脱离会话，并在命令中重定向 stdin/stdout/stderr；否则 SSH 断开触发 SIGHUP 会杀死未落盘的 Worker 进程。
- **输出与退出码**：`curl -fsS -m 5 http://127.0.0.1:18120/health` 返回 0 且健康 JSON 表示就绪；非 0 需查 `worker.log`。
- **副作用/清理**：重启仅影响 Worker 宿主机的 `18120` 端口与临时会话；使用 pidfile kill 旧进程避免 `pkill -f` 误杀；重启后清理残留 `work` 目录会话。
- **校验**：重启后核对 `/v1/capabilities`（或 WebHost `RemoteConfig/Test`）中不再出现 `mpeg4_mediacodec`，且 `LWT_INTERNAL_SECRET` 与 WebHost `RemoteConfig` 一致（只核对 `hasToken`，不打印明文）。
- **配置回退**：Token/白名单变更需记录变更前后值（脱敏），异常时恢复旧值并复测 `RemoteConfig/Test`。

---

## 四、典型问题与解法（每类根因一次）

### 4.1 常见问题类型

| 类别 | 症状 | 证据 | 影响 | 统一修复点 | 回退 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| A. 诊断盲区 | 只显示“准备中”，无阶段/耗时/取消 | 前端仅 `hlsLoading` 布尔，无请求号与阶段 | 无法区分探测/排队/创建/首片；易误判 | `HlsRequestTrace` + `HlsPhaseTimings` + `X-LWT-Hls-Request-Id`/`X-LWT-Hls-Timings` + 前端阶段反馈与取消 | 前端静态资源回退；后端保持响应头兼容 |
| B. 并发排队 | 慢启动阻塞无关文件/同键请求 | 全局容量 1 `_startGate` 覆盖 I/O | 吞吐低、超时放大 | 短锁 `_scheduleLock` + 同键合并 + 有界容量（`MaxConcurrentSessions=2`，超限 429）+ 65s 统一预算 | 回退串行调度即可，接口兼容 |
| C. 本地探测冷启动 | `detectMs`/`prepareMs` 1s+ | 冷探测串行子进程 | 首请求慢 | `DetectAsync` 后台预热 → `detectMs` 1365ms→1ms | 关闭预热回归旧行为 |
| D. 远端源无 Range | `start>0` 首片 14.9s | 非 inline 分支无 `enableRangeProcessing`；源 URL 无 `inline=true` | 断点续播退化为顺序读丢弃 | 源 URL 补 `&inline=true`；非 inline 分支补 `enableRangeProcessing: true` → `workerFirstSegmentMs` 14873→5687ms | 配置开关切回旧 URL；回退 Worker 版本 |
| E. 冗余 stat/慢挂载 | `sourceMs=1402ms` | `CreateRemoteSourceAsync` 重复 `File.Exists` | 每次建会话额外 ~1.4s | `CreateRemoteSourceCore` 跳过已校验路径的重复 stat → `sourceMs` 1ms | 恢复显式检查（低风险） |
| F. Worker 能力冷探测 | `workerCapsMs=1761ms`（重启后首次） | `caps.get()` 首次访问 | 首次建会话额外 ~1.8s | `caps.get()` 启动后台预热 → `workerCapsMs` 1761→0ms | 关闭预热开关 |
| G. 轮询抖动 | `pollCount=21`/`polls=51`、`pollWaitMs` 大 | 250ms 轮询 | 尾延迟与额外 RTT | `wait_ready=1` 长轮询 → `pollCount` 21→1，尾差 10ms | 回退普通轮询（协议兼容） |
| H. 主输入探测过大 | 4K WebM 首片前探测拉取多 | 主输入未设 `-probesize`/`-analyzeduration` | 首片前额外读取 | 主输入 `-probesize 512k -analyzeduration 500000` | 恢复默认参数 |
| I. 前端首片等待 | 清单→首帧 ~2.4s | hls.js 首片未预取 | 起播延迟 | `startFragPrefetch: true` | 关闭该配置 |
| J. 远端 Token 不匹配 | 远端回退但 `mode=transcode` | `RemoteConfig/Test` `HTTP 401` | 真实远端不可用，被本地回退掩盖 | 同步 pfd70 Token 至 pfd71（脱敏核对 `hasToken`）→ Test 通过 | 记录旧值恢复（勿入日志） |
| K. Worker 白名单拒绝 | Test 通过但建会话失败 | `HTTP 403 source_host_denied` | 远端被拒，仍本地回退 | Worker `.allow_hosts` 加入 `<PFD71_HOST>:5272` 并重启 `worker.py` | 移除新增条目并重启 |
| L. 前端切换状态污染 | 切文件/换音轨后旧请求污染 | await 后未复核代次，play 拒绝被吞 | 错播/误报成功 | epoch 复核 + 以 `playing` 确认成功 + 取消透传 AbortSignal | 前端静态资源回退 |
| M. 硬解对特定码流 0 帧失效 | AVI/DivX 拖动至 24:36 黑屏 +「加载停滞已超过 7s」，质量按钮省略号 | 434MB 640x480 `mpeg4` DX50 `divx_packed=true` + `mp3` 24kHz；`capabilities` 含 `mpeg4_mediacodec`，`HW_VIDEO_DECODER_CODECS` 含 `mpeg4`；MediaCodec 0 frames，`startup_grace=18s` `no_progress` 超时 | 远端必然失败并回退本机，体验为 25s 死等 | `HW_VIDEO_DECODER_CODECS` 移除 `mpeg4`，走软解 + 硬编；`worker_failed after 25045 ms` → `route=remote`，`workerFirstSegmentMs=1421ms` | 恢复 `mpeg4` 白名单（仅限已验证设备样本） |
| N. 回退计划顺序错误 | 首轮失败后第 2 轮仍卡同一解码器，兜底组合未执行 | 原计划 `[(dec, hw_enc), (dec, libx264), ('', hw_enc), ('', libx264)]`；第 2 轮再卡 ~5.5s，`('', h264_mediacodec)` 报 `insufficient_budget` 未执行，24s 预算耗尽 | 有兜底路径却从未触达，放大总时延 | `_start_hls` 改为 `[ (dec, enc), ('', video_enc), (dec, 'libx264'), ('', 'libx264') ]` 风格：先换解码器再换编码器 | 回切旧 `plans` 顺序（不推荐，会重现预算耗尽） |
| O. 失败路径未写冷却 | 同一 Seek 每次重复死等 ~25s | `cooldown` 在 `sess.start>0` 且 `frames==0` 且超时被杀时未写入 | Seek 反复慢/失败，无法快速切换其它路径 | 失败分支统一写入 `(shape, plan)` 冷却（待实施；本轮仅记录根因） | 清空 `cooldown` 映射 |
| P. 缓冲条分母错位 | 43:42 MKV 播至 15:42（36%）灰条铺满至近 100%，右端断开 | `collectBufferedRanges` 用 `video.duration`（EVENT 未结束时仅已转码时长，或 `Infinity` 回退 `Math.max(buffered.end)`），与播放条 `effectiveDuration=2622s` 不同源 | 灰条恒占满整条进度条，误导用户以为已缓冲完/总时长错误 | `collectBufferedRanges(video, { offsetSec, totalDurationSec })` 优先使用传入真实总时长，结果裁剪至 `[0,100%]`；`VideoPlayerPane` 在 `hlsActive` 时以 `effectiveDuration` 覆盖默认 `bufferedRanges` | 前端静态资源回退至 `a0ae63a` 前版本；非 HLS 路径保持默认 `video.duration` |
| Q. 缓冲条分子缺偏移 | Seek 后灰条位置偏移或出现断开灰条 | 新 HLS 流本地时间从 0s 起算，`collectBufferedRanges` 未叠加 `hlsStartOffset` | 断点续播后缓冲进度位置错误 | 映射时按 `(start + offsetSec) / totalDurationSec` 计算，起点由 `VideoPlayerPane.effectiveBufferedRanges` 传入 `hls.hlsStartOffset` | 前端静态资源回退 |
| R. 静态热同步目录错位 | 同步命令成功但页面仍显示旧缓冲行为 | launcher 实际服务目录为 `/app/data/runtime/current/bin/wwwroot`，而非 `/app/wwwroot` | 修复“已上线”假象，阻碍验收 | 同步目标改为 `/app/data/runtime/current/bin/wwwroot` 并对两文件做 HTTP SHA256 校验（`<PFD70_HOST>`/`<PFD71_HOST>` 均一致） | 重新同步上一版本并复校 HTTP SHA256 |

### 4.2 端到端压降结果（4K60 VP9 WebM，断点续播 `start=30`，`route=remote`）
- 阶段 1（追踪 + P0/P1）：`segment_seconds=2` + `DetectAsync` 预热 → `detectMs` 1365ms→0ms；暴露 `workerFirstSegmentMs=14873ms`、`sourceMs=1402ms`。
- 阶段 2（Range + 去冗余 stat）：`workerFirstSegmentMs` 14873→5687ms（-9.2s），`sourceMs` 1402→1ms。
- 阶段 3（Worker 预热 + 长轮询 + 探测裁剪 + 前端预取）：`workerCapsMs` 1761→0ms，`pollCount` 21→1，`totalMs` 达 **6,262ms**。
- 总计：`17,599ms → 6,262ms`（-64.4%）。

### 4.2.1 AVI/DivX 修复前后真机对比（`<PFD70_HOST>`，24:40 断点，提交 `4a9a468`）
| 维度 | 修复前 | 修复后 |
| :--- | :--- | :--- |
| 路由 | `route=local`（远端 `worker_failed after 25045 ms`） | `route=remote`（软解 + `h264_mediacodec` 硬编） |
| `workerFirstSegmentMs` | 0（未产出首片） | 1421ms（首片 585KB） |
| `pollCount` | —（远端失败） | 1 |
| `totalMs` | 25592ms | 2517ms（-90.2%，提速约 10 倍） |
| 前端表现 | 黑屏 +「加载停滞已超过 7s」 | 正常起播 |

- 本地兜底耗时仅 0.36s 建好会话；本地兜底不能作为远端已修复的证据。

### 4.2.2 HLS 缓冲条双坐标系修复前后对比（43:42 MKV，流畅 HLS EVENT，提交 `a0ae63a`）
| 维度 | 修复前 | 修复后 |
| :--- | :--- | :--- |
| 播放至 15:42（36%） | 灰色缓冲条铺满至接近 100%（43:42），右端出现断开灰条 | 灰条终点与已播放进度比例一致，与青色播放条及总时长一致（定位到实际缓冲比例） |
| 分母 | `video.duration`（仅已转码时长或 `Infinity` → `Math.max(buffered.end)`） | 优先 `totalDurationSec = effectiveDuration`（2622s），无则回退 `video.duration` |
| 分子 | `buffered.start/end` 未加偏移 | `(start/end + offsetSec) / totalDurationSec`，Seek 后 `offsetSec = hlsStartOffset`，裁剪至 `[0,100%]` |
| 回归 | — | 51/51 前端视频测试通过、`frontend-gate.cjs` 通过、`<PFD70_HOST>`/`<PFD71_HOST>` HTTP SHA256 100% 一致 |

### 4.3 共性门禁（建议）与实施状态

| 编号 | 门禁 | 触发条件 | 失败判据 | 覆盖样本 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| G1 | 远程回退防伪证 | 任何“远端转码成功”验收 | 容器存在本地 `ffmpeg`，或日志非 `route=remote result=created` | 正常：`NO_LOCAL_FFMPEG`+`route=remote`；故障：本地 `libx264` | 已在真机人工执行；待接入脚本化门禁 |
| G2 | 远端连通性分层探测 | 远端配置变更/新节点接入 | `Test` 非 ok，或直连建会话 `401/403` | 正常：`ok:true`+`h264_mediacodec`；故障：`401`、`source_host_denied` | 已用只读/探针验证；`allow_hosts` 变更需授权 |
| G3 | Range 能力契约 | 下载端点/源 URL 改动 | `Range: bytes=0-0` 非 `206` 或无 `Accept-Ranges: bytes` | 正常：206；故障：200 全量；非法 Range 416 | 已验证（T1/T2 设计）；自动化待接入 |
| G4 | 阶段追踪与脱敏 | HLS 会话创建 | 缺匿名阶段字段，或日志含路径/票据/Token/私网地址 | 正常：仅数值/枚举；故障：出现明文路径 | 已接入（`HlsPhaseTimings`）；CI 扫描待接入 |
| G5 | 短锁/容量/预算契约 | 调度重构 | 不同键相互阻塞、超发并发、超预算仍启动回退 | 正常：A/B 互不阻塞、429、65s 截止；故障：串行锁/无界并发 | 已接入（`video-hls-scheduling.test.mjs` 4 项） |
| G6 | 前端阶段/取消/不误报成功 | 播放器切换逻辑 | 自动播放被拒/取消/超时仍提示成功或旧响应覆盖新状态 | 正常：阶段+耗时+取消；故障：误报成功 | 已接入（`video-hls.test.mjs`）；并发真机待补 |
| G7 | 首片耗时回归阈值（提案） | 发布前真机采样 | 同源/同档/同起点冷热各 20 次，p50>5.5s 或 p95>9s，或失败率/回退率上升 | 正常：p50≤5.5s；故障：回退本机 | 待实施（需 20 次分组采样） |
| G8 | 静态一致性 | 热更新后 | `wwwroot` 哈希不一致或存在旧静态副本 | 正常：`[WWWROOT-SYNC]` 一致；故障：哈希漂移 | 已由 `hot-update-bundle.mjs` 校验 |
| G9 | 前端/契约门禁 | 前端或契约改动 | `frontend-gate.cjs`/`verify-ui-and-agent-contracts.mjs`/`token-lint.cjs` 非 0 | 过程记录：117 项通过 | 已接入 |
| G10 | 硬解白名单防回归 | 修改 `HW_VIDEO_DECODER_CODECS` / Worker 能力清单 | `mpeg4` 再次出现在硬件解码 codec 列表，或 `capabilities` 存在 `mpeg4_mediacodec` | 正常：不含 `mpeg4`；故障：含 `mpeg4` | 待接入（建议在 `plugins/remote-transcode/tests` 或 `scripts/check-remote-transcode-gates.mjs` 增加静态断言） |
| G11 | 回退顺序与预算防回归 | 修改 `_start_hls` 的 `plans` 生成逻辑 | 第 2 轮中仍复用首轮失败解码器，或 `('', video_enc)` 排在 `(dec, 'libx264')` 之后 | 正常：首轮 `(dec, enc)`，其后先 `('', enc)`；故障：原 `[(dec, enc), (dec, libx264), ('', enc)]` | 待接入（建议以 `unittest.mock` 夹具assert `plans` order + attempts visible on budget exhaustion） |
| G12 | 断点硬解失效真机验收 | AVI/DivX 或新增硬解 codec 交付前 | 同一样本 `start>0` 出现 `route=local` 且 `worker_failed`，或前端 7s 停滞告警 | 正常：`route=remote`、`workerFirstSegmentMs<3s`、无本地 ffmpeg；故障：`worker_failed after ~25s` / 停滞告警 | 已验证（`<PFD70_HOST>` 24:40 修复前后各 1 次） |
| G13 | HLS 缓冲条双坐标系回归 | 改动 `collectBufferedRanges` / `VideoPlayerPane.effectiveBufferedRanges` 或 HLS 时长/偏移字段 | 正例：43:42 MKV 播至 15:42（36%）时灰条终点应约 36% 而非近 100%；Seek 后缓冲段起点应叠加 `hlsStartOffset` 且结果在 `[0,100%]`；负例：`video.duration=Infinity` 或仅已转码时长时不得回退到 `Math.max(buffered.end)` 作为总时长；`totalDurationSec<=0` 时应返回空数组 | 正常：51/51 前端视频测试通过；故障：灰条铺满/偏移/超界 | 已接入（`a0ae63a` 单元测试）；真机多文件矩阵待补 |
| G14 | `bin/wwwroot` 热同步 HTTP SHA256 | 静态热同步 / 热更新交付后 | 对目标节点 `http://<PFD70_HOST>:5272`（及 `pfd71`）对应 JS 静态资源做 HTTP 响应 SHA256，与本地文件不一致即失败 | 正常：两文件 SHA256 100% 一致；故障：哈希漂移或命中旧槽位文件 | 已验证（`pfd70`/`pfd71` 零停机热同步）；建议并入热更新脚本门禁 |

**误报/漏报说明**：
- G1 漏报风险：仅看前端 `mode=transcode` 会漏掉本地回退；必须同时检查进程与 `route`。
- G2 误报风险：`RemoteConfig/Test` 通过不代表白名单放行；建会话 403 仅在真实请求暴露。
- G3 漏报风险：只测 inline 路径会漏掉非 inline 能力分叉；须两条路径各测一次。
- G7 目前为提案阈值，无基线分布，不应作为硬阻断。
- G10 误报风险：若未来某设备/ffmpeg 版本确认可解 `mpeg4`，白名单恢复需同步更新样本测试，否则静态断言会持续阻断；漏报风险：只查常量列表会漏掉 `capabilities` 中由硬件探测动态注入的 codec，应同时检查运行时 `/v1/capabilities`。
- G11 漏报风险：仅断言“首轮失败后存在兜底”不足以发现预算耗尽，需验证在 `startup_grace=18s`、总预算 24s 条件下 `('', video_enc)` 能在第 2 轮真正启动（stub 计时器/attempts）。
- G12 误报风险：单点样本（24:40）不能代表所有 DivX 打包变体；多样本回归仍缺。
- G13 漏报风险：仅断言“传入 totalDurationSec 后输出正确”会漏掉 `VideoPlayerPane` 未在 `hlsActive` 时真正覆盖 `bufferedRanges` 的接线缺陷，需同时验证组件层传入 `hlsStartOffset`/`effectiveDuration`；误报风险：非 HLS 原生直连不应被强制走偏移逻辑。
- G14 漏报风险：只校验容器内某个目录哈希会漏掉 launcher 实际服务目录 `/app/data/runtime/current/bin/wwwroot` 未更新；必须通过 HTTP 响应校验。

### 4.4 验证入口与最小验证
- 单元/契约：`node --experimental-vm-modules --test tests/frontend/video-hls.test.mjs tests/frontend/video-hls-scheduling.test.mjs`；`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`；`node scripts/verify-ui-and-agent-contracts.mjs`；`node scripts/token-lint.cjs`。
- 真机最小验证：4K60 VP9 WebM（`start=30`）冷/热各一次，核查 `route=remote`、`NO_LOCAL_FFMPEG`、`workerFirstSegmentMs`、`sourceMs`、`workerCapsMs`、`pollCount`、`totalMs`。
- AVI/DivX 最小验证：435MB 级 `mpeg4`（DX50, `divx_packed=true`）+ `mp3` AVI，24:40 断点一次，核查 `route=remote`、`workerFirstSegmentMs<3s`、`pollCount=1`、无「加载停滞已超过 7s」。
- 缓冲条最小验证：43:42 MKV 流畅 HLS 模式播放至 15:42（36%）观察灰条终点比例；拖动后复核缓冲段叠加 `hlsStartOffset`；单元测试覆盖正例（36% 映射）、负例（`duration=Infinity`、`totalDurationSec<=0`）与边界裁剪。热同步后对目标节点两文件执行 HTTP SHA256 校验。
- 可执行门禁方案（待接入）：① 在 `plugins/remote-transcode/tests` 增加 `HW_VIDEO_DECODER_CODECS` 不含 `mpeg4` 断言与 `_start_hls` 的 `plans` 顺序/预算夹具测试；② 在 `scripts/check-remote-transcode-gates.mjs` 增加对 `capabilities` 输出不含 `mpeg4_mediacodec` 的运行时检查；③ CI 入口沿用 `python3 -B -m unittest discover -s plugins/remote-transcode/tests` 与 `node scripts/check-remote-transcode-gates.mjs`。
- 仅文档变更的验证：语法/标题四节结构检查、占位符扫描（无真实私网 IPv4/Token）、链接有效性核对。

### 4.5 核对与缺口
- 四节结构、脱敏占位符与三份过程文档数字已交叉核对；本文未修改任何代码、未入库 books、未执行 Git 写操作。
- 合并后复核：提交 `4a9a468` 的差异（`worker.py` 两行：移除 `mpeg4`、调换回退顺序）与真机数据（修复前 `route=local / worker_failed after 25045 ms / totalMs=25592ms`，修复后 `route=remote / workerFirstSegmentMs=1421ms / pollCount=1 / totalMs=2517ms`）已合并入四节；提交 `a0ae63a` 的缓冲条双坐标系错位、`bin/wwwroot` 热同步要点与 G13/G14 门禁已合并入四节；模板 `engineering/experience-and-gates@20261223-002`。未修改业务源码，仅更新本文档。
- 验证缺口：本轮未重新运行单元测试/真机采样（引用 `a0ae63a` 阶段实测：51/51 前端视频测试、`frontend-gate.cjs` 通过、双节点 HTTP SHA256 一致）；G1/G2/G3 仍为人工/探针验证，G10/G11 为待接入的静态/单元门禁提案；G12 仅单点样本已验证；缓冲条多文件/多清晰档/多次 Seek 矩阵回归待补；O 类（`start>0` 且 `frames==0` 超时后补写冷却）为已确认根因但未修复，需后续代码任务处理；`workerFirstSegmentMs` 二级拆分字段（`firstFrameMs` 等）与前端并发晚到回调的端到端验证仍待补充。

---

## 五、架构演进沉淀（直连 2-Hop · 多维配置 · 动态能力防抖 · 递增动态切片）

> 适用范围：远程转码直连播放（Control/Media Plane 分离）、多维正交调优矩阵、远端能力自探测与防抖动、递增动态切片与 `fMP4` 封装、以及 Android Termux (`MediaCodec`) 硬件边界治理。全部结论均经 `<PFD70_HOST>` ↔ `<S8_WORKER_HOST>` 链路追踪 A/B 真机实测验证，并已固化为可执行静态门禁（16/16 全绿）。

### 5.1 分析与处理流程（4 步闭环）

1. **先分层定位瓶颈（控制面 vs 媒体面 vs 硬件管线）**
   - **控制面**：检查 `probeMs` / `workerSourceProbeMs` / `workerCreateMs`。若 `workerSourceProbeMs > 0`，说明未命中 `source_probe_hint` 透传，发生了远端重复 `ffprobe`。
   - **媒体面**：检查 `playbackRoute`（`direct` vs `proxy`）与 `fallbackReason`。3-Hop 代理链路让 LWT 承担 3 倍媒体流量与 64MB 缓存拷贝；2-Hop 直连仅保留供源流量。
   - **硬件管线**：区分“编码器瞬时倍率（诊断面板 `speed`）”与“分片实际落盘速率（`playlist.m3u8` 增长节奏）”。例如 4K60 VP9 缩放到 1080p 时 CPU 缩放成为瓶颈，实测倍率跌破 `1.0x`。
2. **先做真机 A/B 对照，再定默认值**
   - 任何新参数（`fMP4`、`1+2+4`、`HEVC`、`original` 原画）必须跑同片源链路追踪 A/B，记录 `workerSourceProbeMs`、`workerFirstSegmentMs`、首片体积、`#EXTINF` 序列与实测倍率，禁止凭直觉设默认。
3. **区分“协议/软件缺陷”与“硬件驱动物理边界”**
   - 软件缺陷（如 `segment` 漏 `-segment_list_size 0`、`fMP4` 1 帧 `675B` 微首片、HTTP 剪贴板不可用）必须根治并加门禁；
   - 硬件驱动边界（如 S8 `hevc_mediacodec` 忽略 `-force_key_frames`、`h264_mediacodec` 单进程直出漏标 `AV_PKT_FLAG_KEY`、无头 Termux Vulkan 初始化阻塞）必须通过**探测自适配 + 安全回退**隔离。
4. **先收敛共性根因，再固化静态门禁**
   - 不写单点补丁，将同类故障归并为 4 类共性门禁（`RT-DIRECT-PLAYBACK-SECURITY`、`RT-HLS-SEGMENT-CONTRACT`、`RT-CAPS-AOT-ANTIFLICKER`、`RT-TUNING-WHITELIST-CONTRACT`），接入 `scripts/check-remote-transcode-gates.mjs`。

### 5.2 经验技巧（真机数据支撑）

| 场景 | 推荐做法 | 真机实测证据 | 适用边界 |
| :--- | :--- | :--- | :--- |
| **消除 LWT 中转带宽** | `auto` 路由优先 2-Hop 直连，Mixed Content / 不可达自动降级 `proxy` | LWT 代理流量 **-100%**，总媒体面带宽 **-58.0%**，拉取耗时 **-40.1%** | HTTPS 页面直连 HTTP 节点会被浏览器拦截，必须前置判定回退 |
| **消除远端重复 `ffprobe`** | WebHost 透传 `_probeCache` 的 `source_probe_hint` | `workerSourceProbeMs` 从 `75ms` 降至 **`0ms`**，建会话从 `503ms` 降至 **`1.6ms`** | 仅当 WebHost 已缓存完整音视频流元数据时透传 |
| **4K 硬编节点提速 70%** | 局域网/远端硬编就绪时，最大分辨率选 **`original`（不缩放）** | S8 4K60 VP9 WebM：`1080p`（CPU 缩放）`0.817x`（卡顿）→ `original`（零缩放）**`1.39x`**（流畅 + 满血 4K） | 仅适用于远端硬编且局域网宽带充足；公网弱网仍选 `720p`/`480p` |
| **极限起播 + 长播省流** | TS 用 **方案 A `1+2+4`（`ramp_segment`）**；fMP4 用 **方案 B `2+4`（`ramp_two_stage`）** | 4K120fps MKV：`1+2+4` 首片 **`2.77s`**（`395KB`），实测 `#EXTINF: [1.0, 2.0, 4.0]`；常规稳态默认 `balanced (2s)` | 极端 4K120fps（S8 硬解极限 `~0.55x`）仍受物理算力限制 |
| **消除起播后单次卡顿** | Worker **250ms 双片微等** + 前端 `hls.js` 首刷分片 `≤2` 时 **350ms 主动早刷** | 避免首刷仅 1 片时等到 `EXT-X-TARGETDURATION`（4s）才拉第 2 片导致的边缘卡顿 | 重负载片源超时 250ms 立即放行，不拖慢首帧 |
| **fMP4 替代 MPEG-TS** | 补齐 CMAF `movflags` + `genpts/make_zero` + `>=8KB` 首片门控 | 4K60 VP9 WebM 首片比 TS 快 **`1.08s`**（`2.11s` vs `3.20s`），封装体积省 **2.6%**，消灭 `675B` 1 帧微首片 | S8 `hevc_mediacodec` 实时 HLS 首片仍约 `4.5s`，实时播优先 H.264 |
| **设置页零抖动与降噪** | 后端 Singleflight + 60s TTL + 连续失败 `≥2` 滞回；前端 SWR 快照 + Desired/Effective 分离 + 渐进揭露 | 首次强制探测 `69ms`，命中缓存 **`10ms`**；节点瞬断不回弹用户偏好 | 关闭「允许实时转码」时强制将 `defaultPlaybackMode` 回退 `native` |

### 5.3 通用脚本（已固化至 `scripts/`）

| 脚本 | 用途 | 执行命令 |
| :--- | :--- | :--- |
| **16 项共性根因门禁** | 静态验证安全、切片、AOT、防抖、白名单与前端契约 | `node scripts/check-remote-transcode-gates.mjs` |
| **Proxy vs Direct A/B** | 3-Hop vs 2-Hop 带宽、延迟、CORS 预检与 HMAC 越权验收 | `python3 scripts/accept-remote-transcode-direct-ab.py` |
| **多维配置矩阵 A/B** | 探测透传、`1s+4s`、`fMP4` vs `TS`、`original/720p/480p` 对照 | `python3 scripts/accept-remote-transcode-matrix-ab.py` |
| **S8 H.264 vs HEVC A/B** | 真机端到端 `h264_mediacodec` vs `hevc_mediacodec` + `fMP4 (hvc1)` 对照 | `python3 scripts/accept-s8-hevc-ab.py` |
| **Python Worker 单测** | 验证 HMAC 票据、越权隔离、`m3u8` 注入、`1+2+4` 切点与 `fMP4` 门控 | `python3 -B -m unittest plugins/remote-transcode/tests/test_worker.py -k DirectPlaybackTicketTests` |

### 5.4 典型问题与解法（按 4 类共性根因合并）

| 共性根因类 | 典型故障现象 | 根因 | 根治解法 | 对应门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 直连安全与协议边界** | 浏览器直连 401/CORS 拦截；`init.mp4` 404；潜在密钥泄露 | 缺少无状态会话票据、`#EXT-X-MAP:URI` 未补 `segments/` 与 `?pt=`、HTTPS 混合内容未前置降级 | Worker 签发绑定 `sid` + `scope=hls_read` 的 HMAC-SHA256 `?pt=`（常量时间验签 + TTL 钳制），CORS 走 `allow_hosts` 白名单，前端 Mixed Content 自动回退 `proxyPlaylistUrl` | `RT-DIRECT-PLAYBACK-SECURITY` |
| **2. HLS 切片清单与封装契约** | 起播变快但播放明显卡顿；`fMP4` 首片仅 `675B`（0.03s）；双阶段争抢算力 | `ramp_segment` 漏 `-segment_list_size 0` 且带 `+live` 滚动丢片；`pipe` 转 `fMP4` 产生 1 帧微首片；Stage1/Stage2 并发抢唯一 MediaCodec | `ramp_segment` 强制 `-segment_list_size 0` 禁 `+live`；`fMP4` 加 CMAF `movflags` + `genpts/make_zero` + `_playlist_probe` `>=8KB` 门控；`ramp_two_stage` Stage1 `-t 2` 退出后 Stage2 串行接力；250ms 双片微等 | `RT-HLS-SEGMENT-CONTRACT` |
| **3. Native AOT 与并发探测防抖** | 能力探测接口 AOT 序列化报错；多标签打爆 Worker；节点瞬断致 UI 闪烁/配置回弹；HTTP 局域网复制诊断失败 | 反射式 `JsonArray.Add(string)`；无 Singleflight/滞回；直调 `navigator.clipboard.writeText`（非安全上下文被禁用） | 全部改用无反射 `JsonValue.Create`；后端 Singleflight + 60s TTL + 连续失败 `≥2` 滞回；前端 SWR 快照 + Desired/Effective 分离 + 渐进揭露；剪贴板统一复用 `copyToClipboard` | `RT-CAPS-AOT-ANTIFLICKER` |
| **4. 配置白名单与联动约束** | 非法参数注入 FFmpeg；关闭转码仍自动进 HLS；4K60 缩放反降速 | 缺少统一白名单归一化；开关联动缺失；未针对硬编节点推荐原分辨率 | `HlsTranscodeTuning.Normalize()` 统一 6 维白名单 + `throttleAheadSec` `[12,180]` 钳制；关闭转码强制 `defaultPlaybackMode='native'`；硬编就绪时动态推荐 `original` 跳过 CPU 缩放 | `RT-TUNING-WHITELIST-CONTRACT` |

### 5.5 基础设施 / 第三方库复用与业界主流方案对比

- **本地基础设施零新增重型依赖复用**：
  - 供源鉴权复用 `ResourceTicketService`（`windowed` 票据）；
  - 前端播放复用内置 `vendor/hls.min.js` 与 Safari 原生 `<video>`，剪贴板复用 `utils/format.js#copyToClipboard`；
  - Worker 坚持零第三方依赖 Python 标准库（`hmac`、`hashlib`、`urllib.parse`、`subprocess`），保证 Termux/Alpine 任意节点免 `pip install` 秒级热部署。
- **与业界主流方案对比与借鉴**：
  - **控制面/媒体面分离与 Signed URL**：借鉴 Jellyfin/Plex 播放协商与 Cloudflare Stream Signed URL，用短时效只读 HMAC `?pt=` 注入 `m3u8` 与 `#EXT-X-MAP`，同时兼容 MSE 与 iOS 原生 HLS。
  - **状态防抖与配置对账**：借鉴 SWR（Stale-While-Revalidate）、Go `singleflight` 与 Kubernetes `Desired vs Effective` 状态分离，在零引入前端状态库前提下根治 UI 闪烁与配置回弹。
  - **GPU 硬件缩放选型边界**：Linux GPU 节点（NVIDIA/Intel/AMD）可走 `scale_cuda` / `scale_vaapi` / `vpp_qsv` 显存零拷贝缩放；Android 非 Root Termux 无头环境受 SELinux 与无 EGL Surface 限制，**跳过缩放（`original` 原画硬编）**是实测最优解。

### 5.6 新增共性门禁实施状态（已全部接入 `scripts/check-remote-transcode-gates.mjs`）

| 编号 | 门禁 ID | 覆盖共性根因 | 实施与验证状态 |
| :--- | :--- | :--- | :--- |
| G15 | `RT-DIRECT-PLAYBACK-SECURITY` | HMAC 播放票据、越权隔离、零密钥泄露、CORS 白名单、`?pt=` 注入、Mixed Content 回退 | **已接入并全绿**（16/16） |
| G16 | `RT-HLS-SEGMENT-CONTRACT` | `-segment_list_size 0`、CMAF `movflags`、`genpts/make_zero`、`8KB` fMP4 门控、双阶段串行接力、250ms 微等、`fast_bilinear` | **已接入并全绿**（16/16） |
| G17 | `RT-CAPS-AOT-ANTIFLICKER` | Singleflight + 60s TTL + 滞回、无反射 AOT JSON、`source_probe_hint`、SWR + Desired/Effective、渐进揭露、`copyToClipboard`、350ms 早刷 | **已接入并全绿**（16/16） |
| G18 | `RT-TUNING-WHITELIST-CONTRACT` | `HlsTranscodeTuning.Normalize()` 6 维白名单、`throttle` 钳制、`auto/direct/proxy` 策略、关转码回退 `native`、前端 7 维透传 | **已接入并全绿**（16/16） |
