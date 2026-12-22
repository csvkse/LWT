# LWT 远程实时转码插件可行性调研与架构方案

> 调研日期：2026-12-22
> 范围：仅基于仓库只读代码分析、目标节点只读探测（安卓节点 `:5270` `/health` 返回 `200`）与公开技术资料整理；**未修改代码、未提交、未部署、未读取或输出任何 `env/` 凭据、未进行实机压测**。
> 脱敏约定：目标节点统一写作 `http://<ANDROID_NODE>:5270`，本地 LWT 写作 `http://<LWT_HOST>:<PORT>`；所有密钥/密码/Token 均为占位符。
> 证据缺口（先行说明）：
> 1. 已对照《远程视频转码服务技术指南》（2026-12-09），按需分片与候选库取舍见第 5 节。
> 2. `health=200` 仅证明目标节点 HTTP 控制面可达（本次只读探测），**不能证明其具备 FFmpeg、硬件编码器、可执行权限或足够算力**；
> 3. 目标安卓节点的具体宿主形态（MAUI/APK、Termux、Linux 容器或其它）在仓库内无直接定义，本报告按“原生 APK 内嵌”“Termux/root 外部 CLI”“仅作控制面/边缘节点”三类分别给出边界；
> 4. 本文所有性能数字均为候选目标或业界经验范围，必须在目标安卓节点实测确认。

---

## 1. 结论摘要（Executive Summary）

### 1.1 总体判断

**可行，但应定位为“远程 FFmpeg 执行后端 + LWT 网关/适配层”，不是把本地 `VideoHlsStreamService` / `TranscodeQueueService` 简单改成远程 URL。**

1. **能力目标可实现**：把远端 FFmpeg 封装为受控服务后，本地文件管理器的“按需 HLS 流畅播放（含任意时间点 seek）”和“离线队列转码”均可在参数语义上等价复用现有预设与模式（无损 remux / 音频重编 / 软硬编转码 / 批量任务 / 监听规则）。
2. **最大工程难点不是转码命令，而是三件事**：
   - **文件数据面**：本地文件管理器管理的文件位于本地 LWT 的 `container`/挂载卷，安卓节点默认看不到这些路径。必须通过“认证的 HTTP Range 拉流输入 + HLS/产物回传”或“先上传后转码”解决，不能假设远端能读到同一路径。
   - **安卓运行边界**：非 root Android App 受 SELinux `untrusted_app` 禁止执行应用数据目录可执行文件、W^X、Scoped Storage、后台冻结/Doze/LMK 等限制。**外部下载的 ffmpeg ELF 不能在普通 APK 沙箱里 `Process.Start`**；需随 APK 打包 `arm64-v8a` 原生库经 JNI 调用，或目标节点本身是 Termux/root/Linux 环境（需实机确认），否则只能退化为控制面转发到 Linux 主机。
   - **硬件编码不等于本地等价**：Android 硬件编码走 `MediaCodec`（FFmpeg 需 `--enable-mediacodec --enable-jni`，且常依赖 surface 输入、码率控制与 CRF/预设语义不完全等价、机型差异大、并发实例与温控受限）；当前仓库 `FfmpegLocator` 只探测 `nvenc/vaapi/qsv`，**并不识别 Android MediaCodec**。
3. **现有设施可复用度高**：文件下载接口已支持 HTTP Range（`ContainerFileSystemAdapter.Transfer.cs:306`）；资源票据中间件、API Key 鉴权、插件 v3 清单（Resident/native、path 网络、ingress `subpath_proxy`、cgroup 资源限额）、节点 `/_agent/*` 与 managed-node 代理、transcode 预设/参数构造/队列状态机均可作为基础。
4. **推荐路线**：
   - **P0（只读验证 / PoC）**：在目标安卓节点确认实际运行形态与 FFmpeg 能力；以“HTTP Range 拉取本地源文件 → 远端 HLS/MP4 → 回传/代理”跑通单文件，不进入主链路；
   - **P1（插件化接入）**：新增独立常驻插件 `remote-transcode`（默认关闭开关），提供能力协商、会话/任务 API、来源签名与流式回传；前端仅在开关开启时露出“远程流畅播放/远程转码”入口；
   - **P2（可选核心抽象）**：若使用面稳定，再抽象 `IHlsBackend` / `ITranscodeBackend`，把本地/远端作为两个实现，避免在主控制器内堆分支；
   - **不推荐**把 Android 节点作为唯一 FFmpeg 后端，也不推荐直接开放“完整命令模式”到远端。
5. **回退策略明确**：功能开关默认关闭；远端不可达/超时/能力不匹配/播放中断时自动回落本地 FFmpeg 或返回可读错误并引导外部播放；插件禁用/卸载不影响核心 HLS/转码代码与数据库；远端任务取消/过期清理与本地进程隔离。

### 1.2 目标能力对照

| 能力 | 现有本地实现 | 远端等价要求 | 可行性判断 |
| :--- | :--- | :--- | :--- |
| 本地文件按需 HLS 流畅播放（任意 seek） | `VideoHlsStreamService`：h264≤1080p+AAC 走 remux，非 AAC 走 remux-audio，其余 libx264 转码；`-ss` 输入端快跳并重建会话 | 远端按同一模式启动 FFmpeg；本地签发的源 URL 支持 Range；seek 时取消旧远端会话并新建；分片经本地代理或票据访问 | **可行**（需数据面与生命周期设计；启动延迟受网络与远端编码速度影响） |
| 离线视频转码（单文件/批量/监听） | `TranscodeQueueService` + 预设 + `FfmpegArgsBuilder` + `FfmpegLocator` 硬编探测与失败回退 | 远端执行等价预设参数；进度/日志回传；产物原子回传本地；取消/重试；硬件失败自动回退软件 | **可行**（需产物回传与大文件流式处理；远端应禁用任意完整命令） |
| 硬件加速等价 | 本地探测 nvenc/vaapi/qsv 真实编码探针 | 安卓侧探测 MediaCodec/FFmpeg 编码器并真实试编；不可用回退 libx264/libx265 | **条件可行**，不能承诺与 x86 本地等价 |
| 任意 seek 秒开 | 本地输入 seek + 2s 切片 + 最多 2 并发会话 | 远端同样输入 seek；需网络往返、首段生成、跨会话替换清理 | **可行但体验受限**，需实测首段延迟与丢弃旧会话耗时 |

---

## 2. 仓库真实链路盘点（只读证据）

### 2.1 文件管理与 HLS 流畅播放链路

| 组件 | 位置与现状 | 对远程方案的含义 |
| :--- | :--- | :--- |
| HLS 会话与切片路由 | `src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs:278-317`：`GET Hls/Session`、`GET Hls/Stream`、`DELETE Hls/Session` | 可保持前端契约不变，由服务端内部选择本地/远端后端；`replace`、`start`、`profile`、`allowRemux`、`allowTranscode` 参数可直接映射 |
| 目标限制 | `FilesController.cs:221-250` `PrepareContainerFileAsync` 明确**仅支持 `container` 目标**，`host`/`docker:*` 返回 400；并做 `PathScopeGuard`/安全策略校验与保护路径拦截 | 远程 HLS 首期只能覆盖 `container` 目标；若未来支持 host/docker，需要先改造目标解析与物理路径/流式读取抽象，不能直接传路径给远端 |
| HLS 服务实现 | `src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs`：<br>· 模式判定 `ResolveMode`（`:271-280`）：仅 `h264` 且宽高 ≤1920 且音频为空/AAC 才 `remux`，其余 `remux-audio`/`transcode`；<br>· 转码固定 `libx264`，`ultrafast`，smooth 720p/30fps、hd 1080p，2s 切片，`independent_segments+temp_file`（`:360-440`）；<br>· seek 使用 `-noaccurate_seek -ss <start>` 输入端快跳（`:333-340`）；<br>· 并发上限 `MaxConcurrentSessions=2`，空闲 90s 杀进程、20 分钟硬超时、缓存 1.5GB，目录 `/tmp/lwt-hls-cache`（`:37-61`）；<br>· 首段等待 25s（`:447-465`）；**HLS 路径没有硬件编码分支** | 远端实现必须复刻模式判定、超时/并发/缓存上限与旧进程终止；否则容易在手机端泄露 ffmpeg 进程、耗尽电量/存储；当前 HLS 只吃本地 `FfmpegLocator` 与本地文件路径，需要新增远程执行抽象 |
| 源文件 Range 能力 | `src/LinuxWebTool.WebHost/Features/Files/Adapters/ContainerFileSystemAdapter.Transfer.cs:270-310`：inline 下载使用 `Results.File(..., enableRangeProcessing: true)`，带权限校验与 ETag/Last-Modified | **这是远程拉流的关键复用点**：远端 FFmpeg 可用 `-i http://<LWT_HOST>/api/Files/Download?...` 通过 HTTP Range 按需读取本地大文件，避免整文件上传；需补短时票据与内网/隧道认证设计 |
| 票据与鉴权 | `src/LinuxWebTool.WebHost/Shared/Middleware/ResourceTicketMiddleware.cs` 消费 `tkt_*` 资源票据并绑定 path/scope；`ApiKeyMiddleware` 提供模块级 API Key 权限（如 `AllowTranscode`） | 远程节点拉源与回传切片需要**独立、短时、最小权限**的服务间凭据，不能复用管理员密码；票据应绑定文件路径、操作、过期时间并一次性/可撤销 |
| 前端 HLS 客户端 | `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js:1-360`：原生 HLS 或动态加载 `vendor/hls.min.js`；拖动时先判断本地缓冲，不命中则带 `replace` 重建会话；`VideoPlayerPane.js` 集成进度条与失败提示；测试 `tests/frontend/video-hls.test.mjs` 锁定路由、模式和并发常量为 2 等契约 | 远端模式若保持 `HlsSessionResponse` 字段与 `/api/Files/Hls/Stream` 同源 URL 契约，前端几乎零改动即可工作；但需新增“执行位置/节点”状态展示与延迟/失败提示 |
| 缩略图 | `FilePreviewExtraService.cs` 也调用本地 ffmpeg 生成缩略图 | 远程转码首期不应顺带远程化缩略图（高频小任务，网络往返不划算），保持本地或降级原图 |

### 2.2 离线转码链路

| 组件 | 位置与现状 | 对远程方案的含义 |
| :--- | :--- | :--- |
| 控制器 API | `src/LinuxWebTool.WebHost/Features/Transcode/Routes/TranscodeController.cs`：`Submit`（文件/文件夹批量，上限 `MaxBatchSubmit=500`）、`Jobs` 查询/取消/重试/清理、`Presets` CRUD/导入导出、`WatchRules` CRUD、`DetectFfmpeg` | 可作为远程转码控制面的 API 语义模板；远程任务需独立队列命名空间与节点选择，避免与本地任务 ID 冲突 |
| 队列与执行 | `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/TranscodeQueueService.cs`：`Media:MaxConcurrent` 默认 1（上限 4）；`ffmpeg -progress pipe:1` 解析进度；硬件首选失败且有软件兜底时自动重跑一次；完整命令模式不注入进度/不规划输出/不回退；源文件必须本地存在 | 远端执行将“本地存在”替换为“远端临时可用（拉流/缓存）”；进度与日志解析逻辑可复用；必须保留硬件失败回退软件语义；**完整命令模式不应开放到远端** |
| 预设与参数构造 | `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/FfmpegArgsBuilder.cs`：统一 `-hide_banner -y [hw全局] -i <input> [参数段] -progress pipe:1 -nostats <output>`；硬件编码器家族转换与软件回退；`BuildRaw` 完整命令剥离可执行名 | 预设模型（容器、CRF、编码器、音频码率、ExtraArgs）可以作为跨端契约；但 `ExtraArgs`/`IsFullCommand` 在远端是高风险面，应做参数白名单或禁止 |
| 硬件探测 | `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/FfmpegLocator.cs`：检查 `ffmpeg -version`、`ffprobe`、`-encoders`、`-hwaccels`、`/dev/dri` 与 `nvidia-smi`，并对 `nvenc/vaapi/qsv` 做真实编码探针；结果缓存 60s | 远端必须新增 Android 专属探测（`mediacodec` 编码器、API 级别、真实 1~2s 试编、并发/分辨率限制）；当前代码不认识 `h264_mediacodec/hevc_mediacodec` |
| 监听自动转码 | `WatchFolderService.cs`：轮询/`FileSystemWatcher` 双模式，首轮基线，大小稳定后入队 | 远程节点监听无意义（文件在本地源端）；监听规则应留在本地，由本地规则发现文件后提交远程任务（或回退本地），不要直接在 Android 上监听本地目录 |
| MCP 工具 | `TranscodeMcpToolProvider.cs`：`transcode_get_capabilities/list_presets/list_jobs/submit_job/cancel_job`，按 `AllowTranscode` 授权 | 可为 MCP 增加可选参数（目标节点/执行后端），但默认行为不变，避免破坏现有调用方 |
| 容器内置 FFmpeg | `Dockerfile:33-58`（Alpine `apk add ffmpeg libva libva-utils`，按 VENDOR 安装 VA 驱动）、`Dockerfile.dev:24`、`Dockerfile.prodfordev:31`（Ubuntu `ffmpeg libva-dev vainfo`） | 这是 x86_64/arm64 Linux 侧构建，**不能直接拷到 Android App**；Alpine 包默认不含 Android JNI/MediaCodec 运行环境；Android 端需独立 NDK 构建与许可证审计 |

### 2.3 节点、插件与远程调用底座

| 能力 | 仓库证据 | 可复用点 |
| :--- | :--- | :--- |
| 插件清单与网络 | `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs`（v3 manifest：`Profile=Resident`、`Runtime`、`Network.Mode=none/path/port`、`AuthMode`、`Ingress`、`Storage`、`Security.HostCapabilities`）；示例 `plugins/mcp-bridge/plugin.json` | 新建 `remote-transcode` 插件可用 `path` 模式 + `pathPrefix` 提供 `/plugins/remote-transcode/api/...`；`subpath_proxy`（`PluginGatewayRouteResolver.cs`、`PluginSubpathProxyTransformer.cs`）可代理远程插件 UI/接口 |
| 插件资源隔离 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Supervisor/PluginCgroupManager.cs`：CPU `cpu.max`、内存 `memory.max`、`pids.max` | 可将远端会话控制插件/本地代理与核心 WebHost 的资源故障域隔离；但转码实际消耗在安卓节点，安卓侧仍需自身并发与内存配额 |
| 纳管节点与代理 | `Features/Nodes/`：`ManagedNodeProbeService.cs` 使用 `/_agent/ping` 与 `/_agent/invoke/health` 验证纳管节点；`ManagedNodeProxyEndpoints.cs`；`Plugins` 中存在 `managed_node`/`host_broker` 传输模式（见 `docs/remote-build-container-ssh-backend-feasibility-and-architecture-plan.md` 对 `remote-build` 传输的梳理） | 节点配对/Token/探活思想可复用，但现有 `/_agent/invoke` 是 LWT 节点控制代理语义，不宜直接作为高带宽视频数据面；视频分片/源流建议走专用受控端点与 stream，而非通用 invoke |
| Android 平台约束 | `docs/dotnet11-android-plugin-compatibility-and-architecture-plan.md`：SELinux `untrusted_app` 禁止 `app_data_file:execute`；W^X 禁止 `PROT_WRITE|PROT_EXEC`；无 Docker/bash/python3；后台被冻结/LMK；远端卸载建议 `RemoteOffloadHostAdapter` | 直接支撑“Android 节点上不能随意下载并执行 Go/Native CLI 插件”的判断；重型 FFmpeg 应以 APK 内嵌原生库或远端 Linux 宿主承接，并需要显式远端卸载架构，而非假设现有 Linux 插件原样运行 |
| 远程构建传输经验 | `docs/remote-build-container-ssh-backend-feasibility-and-architecture-plan.md`：SSH 凭据加密存储、`setsid` 后台任务、目录隔离、超时/并发/GC、主机指纹钉扎 | 可复用的工程原则：凭据不入库/文档、任务脱离会话但可查、独立临时目录与 GC、并发串行锁、失败可观测；视频数据面比构建产物更大，优先 HTTP 流式而非 tar 上传 |

---

## 3. 目标形态与数据面设计

### 3.1 推荐架构：控制面与数据面分离

```text
浏览器 / 文件管理器 / MCP
          │  （保持现有 /api/Files/Hls/* 与 /api/Transcode/* 或插件前缀）
          ▼
本地 LWT WebHost
 ┌─────────────────────────────────────────────────────────────┐
│ 现有 VideoHlsStreamService / TranscodeQueueService（本地实现）│
│        │  可选后端路由（开关默认关闭）                         │
│        ▼                                                     │
│ remote-transcode 适配层（插件或核心 Provider）                │
│  · 节点注册/能力缓存/健康熔断 · 预设→远端不可变请求           │
│  · 签发短时源读取票据（Range）· 会话/任务映射 · 日志/进度聚合  │
│  · 产物回传落盘（临时文件+原子替换）· 审计脱敏                 │
└───────────────┬─────────────────────────────────────────────┘
                │ HTTPS/内网（配对 Token，mTLS 可选）
                ▼
目标 Android 节点 :5270（或独立远程转码代理端口）
 · /health（已给定返回 200）       · /v1/capabilities（FFmpeg/编码器/并发/存储/API）
 · /v1/hls/session|segments        · /v1/jobs（提交/查询/取消/日志/产物流）
 · 沙箱工作目录、进程组、并发锁、资源/超时/缓存上限、任务回收
 · 原生 APK：JNI 调用随包 FFmpeg libs；Termux/root：受控 FFmpeg CLI
```

### 3.2 源文件如何到达远端（关键取舍）

| 方案 | 流程 | 优点 | 缺点/风险 | 适用 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 远端 HTTP Range 拉流（推荐 P1）** | 本地为单文件签发短时只读 URL；远端 FFmpeg `-i <signed-range-url>`；seek 时 `-ss` 在输入端快跳，只拉所需字节范围 | 无需整文件上传；支持 MB 级小文件到数十 GB 大文件；复用现有 `enableRangeProcessing: true`；首帧等待取决于网络与关键帧 | 需要本地与节点网络互通、签名 URL 防泄漏、Range 支持与 MP4 `moov` 位于尾部时的尾部请求；远端需限制出网目标白名单防 SSRF；文件变动需按 size/mtime 固定版本 | 实时 HLS、单文件离线转码 |
| **B. 先上传/边传边转（临时落盘）** | 本地把源文件流式上传到远端沙箱，再本地路径输入 FFmpeg | 远端实现最简单；断点/重试可控；避免 ffmpeg 网络输入兼容问题 | 需远端临时存储≥源文件体积；首段延迟高；上传与转码串行或需预热；离线大文件夹占空间大 | 网络输入协议兼容差、需要多次 seek 复用同一源、离线批处理 |
| **C. 共享存储路径** | 两端挂载 SMB/NFS/对象存储 | 无重复传输 | 安卓 Scoped Storage/挂载能力受限；权限与路径映射复杂；故障域大 | 仅当目标节点明确是 Linux/Termux 且已挂载同一共享目录 |
| **D. 推送任务到 Linux 宿主** | Android 节点只做控制面，实际 FFmpeg 在 Linux 宿主 | 能力最强、硬编最稳 | 并未用到安卓算力，变成另一台 Linux 节点方案 | Android 无法运行 FFmpeg 时的降级 |

**建议**：实时 HLS 优先 A（远端 FFmpeg 读本地签名 Range URL），离线任务按文件大小/节点网络自适应 A 或 B；两者都不允许客户端传入任意远端路径、任意 URL 或任意完整命令。

### 3.3 任意 Seek 的端到端设计

1. 前端沿用现有 `videoHlsClient.js`：拖动未命中缓冲时携带 `replace=<旧会话>` 调 `Hls/Session`。
2. 本地适配层先 `DELETE`/取消旧远端会话（等待进程组退出或强制 kill，带超时），再创建新会话，传 `start`、`profile`、`allowRemux`、`allowTranscode`。
3. 远端执行输入 seek：与现有实现一致使用 `-noaccurate_seek -ss <start>`；建议同时验证长 GOP/HEVC/带 B 帧文件在目标机的实测落点误差，必要时对关键帧稀疏文件回退 `-accurate_seek` 或接受 ±2s 误差。
4. 远端生成 2s HLS 切片到独立会话目录，**首段可播放即返回**（建议首段目标 ≤3~5s，网络差时可放宽并显示“远端准备中”）；播放列表中的分片由本地代理转发或改写到同源 `/api/Files/Hls/Stream`，保持鉴权与票据一致。
5. 会话上限、空闲回收、硬超时需在**两端同时执行**：前端/本地删除时远端立即释放；本地崩溃后远端按空闲 TTL 自回收并清理目录，避免成为“僵尸 ffmpeg”耗尽手机电量。

### 3.4 离线转码与产物回传

- 本地复用现有 `TranscodeJobStore` 记录任务语义，增加后端字段（本地/远程节点）与远端任务 ID 映射；**首期也可完全放在插件自有 SQLite/JSON 状态中**，避免改动核心库表。
- 远端只接受“预设快照 + 受控参数”，禁止透传 `IsFullCommand=True`、禁止任意 `ExtraArgs` 中的文件路径/网络协议（需参数解析与白名单校验，例如仅允许白名单滤镜/编码设置）。
- 进度/错误：远端用 `-progress pipe:1` 或等价 JSON 事件回传，本地复用节流落库策略；远端日志截尾回传并脱敏，不落真实凭据/URL Token。
- 产物落地：远端输出先写临时文件，完成后由本地流式下载（或远端分块上传）到本地临时文件，校验大小/可选 SHA-256，再按现有 `OutputPathPlanner` 的替换/并存语义原子替换；失败清理临时文件，绝不完全覆盖源文件。
- 替换模式：源文件在远端拉流输入时不可被原地截断；应等远端完成并回传成功后，再本地原子替换，避免“正在读源时被覆盖”。

---

## 4. 安卓部署形态与硬件编码边界

### 4.1 三种节点形态判定（上线前必查）

| 形态 | 判定特征（需在目标节点验证） | FFmpeg 可用方式 | 主要限制 |
| :--- | :--- | :--- | :--- |
| **A. 原生 Android App（MAUI/原生 APK，含 LWT Mobile/控制端）** | 进程属普通 `untrusted_app`，无 root；`/health` 由 App 内 HTTP 服务提供；无法在 `filesDir` 执行 ELF | 将 FFmpeg 裁剪为 `arm64-v8a` 共享库随 APK `jniLibs` 打包，JNI 调用 `libav*`/封装层；或使用仍维护的 FFmpeg-Kit 分支（需许可证与维护审计）；编码可接 MediaCodec | SELinux 禁 `app_data_file:execute`；W^X；Scoped Storage；后台/Doze/LMK；APK 体积与许可证；不能直接复用 Linux `ffmpeg` CLI 代码路径 |
| **B. Termux / root / proot / Linux chroot 节点** | 有可执行 `ffmpeg`，可跑在用户可控目录/系统目录；`ffmpeg -version` 成功 | 安装 arm64/aarch64 版 ffmpeg CLI，按现有 `-i/-progress/-ss` 参数模式执行 | 仍受电池优化/后台限制（Termux 亦可能被 OEM 杀后台）；存储与 SELinux 策略因设备/安装方式而异；需确认包来源、版本与编解码器列表 |
| **C. 仅 HTTP 控制面/边缘节点** | `:5270` 健康但无本地 FFmpeg 能力/无权执行 | 仅作为任务编排或反向代理，实际转码转发到 Linux 宿主 | 不提供安卓算力；需明确回退到 Linux 节点 |

**结论**：在未确认形态前，不应把“`/health` 200”当作“Android 可直接运行 FFmpeg CLI”。建议 PoC 第一步只读探测：节点版本、操作系统/ABI、可用编码器、是否可执行受控测试任务（不要读取任何凭据文件；探测接口需通过用户提供的合法会话或由用户在节点侧执行后回传脱敏结果）。

### 4.2 Android 硬件编码（MediaCodec）现实限制

1. **FFmpeg 接入条件**：需以 Android NDK 构建，启用 `--enable-mediacodec --enable-jni`（并通常启用 `--enable-gpl` 才含 libx264/libx265；若走纯 MediaCodec 可评估 LGPL 构建，但滤镜/封装与许可证需逐项审计）。编码器名称如 `h264_mediacodec`、`hevc_mediacodec` 因 FFmpeg 版本而异，必须以节点上 `ffmpeg -hide_banner -encoders` 实测为准。
2. **能力与语义差异**：
   - 硬件编码通常面向实时码率控制（VBR/CBR/CQ 因厂商而异），**CRF / `-preset` / `-profile:v` / `-level` 不保证与 libx264 等价**；现有 `FfmpegArgsBuilder` 的软件预设直迁可能失败或画质波动，需要“硬件参数映射表”。
   - 部分 FFmpeg MediaCodec 编码器要求 `surface` 输入或特定像素格式，命令行/非 Surface 管线在部分机型直接报错；需真机矩阵验证。
   - 并发编码实例、最大分辨率/帧率、10bit/HDR、B 帧、GOP 控制受 SoC 与厂商实现限制；4K60 HEVC/AV1 在手机上常不可用或严重降频。
   - 发热降频与电池消耗显著；长时间离线转码可能触发热节流导致速度骤降、系统杀后台或用户放弃。
3. **软件编码兜底**：`libx264` 在 arm64 手机上可用但速度取决于核心数与散热，1080p 可能低于实时或仅勉强实时，4K/HEVC/VP9/AV1 基本不适合作为实时流畅播放；离线队列可接受慢速但需明确预计耗时与电量提示。建议默认“仅 remux + 硬件编码（若真实探针通过）”，软件转码作为显式开关。
4. **当前 LWT 探测缺口**：`FfmpegLocator.BuildHardwareDetectionAsync` 仅遍历 `nvenc/vaapi/qsv`，不包含 `mediacodec`/`v4l2m2m`；`VideoHlsStreamService` 完全不使用硬件编码。远程适配层必须独立实现 Android 能力探测与真实 1~2 秒试编（分辨率/编码器/像素格式/音频），并通过 `/v1/capabilities` 上报，不能沿用 `FfmpegLocator` 的结论。
5. **后台与存储**：离线长任务需 Android 前台服务 + 常驻通知 + 合理唤醒策略；需处理 Doze、进程被杀后的任务恢复（标记 interrupted、可重试、清理临时文件）；输出目录需在应用私有卷或经 SAF 授权的目录，并预留≥输入/输出与切片缓存空间；网络切换/断连需可取消与断点重试策略。

### 4.3 网络与体验边界

- 本地到安卓节点若经公网/FRP/EasyTier，需实测带宽、RTT、丢包与 NAT 稳定性；4K 高码率 remux 直接受链路限制，HLS 切片代理会增加本地 LWT 出口带宽压力。
- 首段准备时间 = 网络握手 + 源 Range 读取 + 关键帧定位 + 首段编码/封装；手机硬编启动可能比本地服务器慢；建议能力上报中带“节点测速/首段延迟估计”，前端超时与重试有明确上限。
- 安全：源 URL 票据应短时（例如数分钟）、绑定文件与操作、仅允许内网/指定节点访问；远端出网目标白名单仅允许本地 LWT 源端；节点侧接口使用独立配对 Token/双向认证，权限最小化，日志脱敏（禁止打印 URL 中票据、管理员密码、API Key）。

---

## 5. 第三方库与主流方案对比（附来源）

### 先验证指南中的三种按需点播实现

| 候选 | 证据与取舍 |
| --- | --- |
| [go-transcode](https://github.com/m1k1o/go-transcode) | 优先做对照实验。上游 README 明确支持静态文件跳转，同时将 VOD 标为基础支持。若要求本地目录挂载或预先复制整片，会削弱远程播放价值。 |
| [go-vod](https://github.com/pulsejet/go-vod) | 指南标注原仓库归档。优先考察 [Memories 内的后续代码](https://github.com/pulsejet/memories/tree/master/go-vod)，评估剥离 Nextcloud 文件访问和鉴权的成本。 |
| [hls-vod-too](https://github.com/kmxz/hls-vod-too) | 指南列为 TypeScript 按需分片备选。可参考时间轴到分片的映射，引入前需核对 Node、FFmpeg 版本与子进程清理。 |

对照实验用同一部长视频、相同输出码率和网络，分别跑现有 LWT 和 go-transcode。冷启动后跳至 80%，再跳回 10%，暂停后续播。记录首帧与跳转耗时、源站 206 请求、累计读取字节、残留进程及缓存。若需从头顺序转码、无法限制来源或无法及时取消，保留 LWT 会话管理，仅远程执行编码。首版直接播放、重封装优先留在本地，避免源流与输出双向传输。

指南的完整 VOD 时间轴允许播放器直接请求未生成的分片。现有按起点重建会话可以先满足跳转需求。若后续采用完整时间轴，需统一关键帧、分片时长与时间戳，同一源版本、音轨、预设、分片号的并发请求合并，缓存按用户权限隔离并设容量和过期上限。

### 编码与播放组件

> 来源为公开官方文档/仓库链接（本次离线环境未联网逐页复核，落地前请以目标版本文档为准）。

| 方案 | 许可证/形态 | 能提供什么 | 对 LWT 远程转码的适配代价与结论 |
| :--- | :--- | :--- | :--- |
| **FFmpeg（CLI 或 libav*）** | LGPL 2.1+ / GPL 2+（取决于编译选项；`libx264`/`libx265` 为 GPL）<br>来源：[ffmpeg.org/legal.html](https://ffmpeg.org/legal.html)、[ffmpeg.org](https://ffmpeg.org/)、[HWAccelIntro](https://trac.ffmpeg.org/wiki/HWAccelIntro) | 事实标准：容器/编解码/滤镜/HLS/进度/硬件加速；现有 LWT 参数与预设均以 FFmpeg 为中心 | **推荐核心**。Linux 侧可直接复用现有参数；Android 侧需独立 NDK 构建/随包 `.so` 或受控 CLI 环境；需自研权限、会话、配额与许可证合规；禁止把任意命令暴露给远端 |
| **Jellyfin 服务端转码模式** | GPLv2<br>来源：[jellyfin.org/docs](https://jellyfin.org/docs/)、[github.com/jellyfin/jellyfin](https://github.com/jellyfin/jellyfin) | 成熟的“媒体库→按需 HLS→会话/进度/seek→FFmpeg 参数生成”架构参考（LWT 的 HLS 注释也参考了同类设计） | 架构参考价值高，但为完整媒体服务器，不适合直接嵌入；可借鉴其会话生命周期、分片与客户端能力协商思想 |
| **HandBrakeCLI** | GPLv2<br>来源：[handbrake.fr](https://handbrake.fr/)、[github.com/HandBrake/HandBrake](https://github.com/HandBrake/HandBrake) | 离线批量转码预设丰富 | 不擅长实时 HLS 会话/任意 seek 与多租户控制；Android 同样受可执行边界限制；**不建议**作为实时播放后端，离线可作对照工具 |
| **GStreamer** | LGPL<br>来源：[gstreamer.freedesktop.org](https://gstreamer.freedesktop.org/)、[gstreamer.freedesktop.org/documentation/android](https://gstreamer.freedesktop.org/documentation/android/index.html) | 管道式媒体处理、硬件元素、Android 集成方案 | 灵活但 Android 端构建/插件复杂度与调试成本高，LWT 现有能力全围绕 FFmpeg 参数/预设；**暂不选用** |
| **Android MediaCodec / MediaMuxer / MediaExtractor** | Android 平台 API<br>来源：[developer.android.com MediaCodec](https://developer.android.com/reference/android/media/MediaCodec)、[Media3](https://developer.android.com/media/media3) | 设备原生硬件编解码、封装复用；Media3/ExoPlayer 用于客户端播放 | MediaCodec 适合作为 Android 硬件编码后端（可经 FFmpeg mediacodec 或 JNI 调用），但本身不提供完整转码预设/HLS/滤镜生态；[Media3 Transformer](https://developer.android.com/media/media3/transformer) 可用于安卓离线导出，仍需另建远程调度与动态 HLS 服务 |
| **FFmpegKit（原项目）及社区分支** | 原项目已停止维护并有分支；许可证随构建选项<br>来源：[github.com/arthenica/ffmpeg-kit](https://github.com/arthenica/ffmpeg-kit) | 提供 Android/iOS 封装 FFmpeg 的便捷产物 | 原项目归档/预构建清理，社区 fork 需逐一审计维护状态、漏洞与许可证；适合作为原生 APK 内嵌 FFmpeg 的实现参考，但不能无审计直接引入 |
| **hls.js** | Apache-2.0<br>来源：[github.com/video-dev/hls.js](https://github.com/video-dev/hls.js) | 浏览器 MSE 播放 HLS（非 Safari 原生 HLS） | LWT 已在 `wwwroot/app/vendor/hls.min.js` 自托管并在 `videoHlsClient.js` 按需加载；远程 HLS 输出保持标准 MPEG-TS HLS 即可复用，无需新增播放器依赖 |
| **Plex / Emby** | 闭源商业 | 完整媒体服务与转码 | 无法作为可嵌入开源组件；仅作产品能力对照，不选用 |
| **自研轻量转码代理 + FFmpeg（本方案）** | 仓库自有代码 + FFmpeg | 精确贴合 LWT 文件管理、权限、预设、现有 UI；可灰度与回退 | **推荐**：控制面薄、数据面清晰、默认关闭开关；避免引入完整媒体服务器或重型框架 |

---

## 6. 与现有系统的交叉影响、隔离与回退

### 6.1 交叉影响清单

| 影响面 | 风险 | 隔离/缓解设计 |
| :--- | :--- | :--- |
| **本地 FFmpeg 并发与 CPU/内存** | 本地 HLS（最多 2 会话）、离线队列（默认 1）、缩略图与远端代理转发同时运行，可能打满本地 CPU/网络/磁盘 | 引入全局/分后端并发预算；远程代理转发只做轻量 IO；本地任务队列与远程任务队列解耦但共享总并发配置；提供“仅本地优先”开关；监控本地负载过高时暂停新远端会话 |
| **安卓节点资源** | 手机 CPU/GPU/电池/温度/存储被转码打满，系统杀后台，影响节点上其它 LWT 功能 | 节点侧最大并发默认 1（最多 2）；单任务时长/输出体积/缓存目录上限；低电量/高温/移动网络策略；前台服务与通知；任务取消即杀进程组；空闲 TTL 与启动孤儿清理 |
| **主机 API/数据库** | 新增任务/会话表写入增加 SQLite 锁争用 | 首期插件自有存储或复用现有节流回写；远程任务进度更新限频；不把大日志写主库；审计脱敏 |
| **权限与安全** | 远端可拉任意 URL/读任意路径（SSRF/LFI）、票据泄露、越权转码 | 服务间最小权限 Token；源 URL 短时+路径绑定；远端路径沙箱且不接受客户端路径；出网白名单；禁用完整命令/危险滤镜/协议；`AllowTranscode` 权限与操作审计；禁止日志输出凭据 |
| **前端契约** | 返回结构变化或超时导致播放器报错/控制台异常 | 保持 `HlsSessionResponse` 与同源播放列表 URL；远程状态通过可选字段/提示展示；失败回退本地或清晰错误；回归 `tests/frontend/video-hls.test.mjs`、`video-player.test.mjs` 等门禁 |
| **现有本地功能回归** | 修改 `VideoHlsStreamService`/`TranscodeQueueService` 引入行为变化 | P1 优先插件侧代理，不改核心；若进入 P2 抽象接口，保持默认实现与现有常量（`MaxConcurrentSessions=2`、模式判定、超时常量）不变并补单测 |
| **升级/热更** | 远程节点版本协议不兼容、旧任务无法恢复 | 能力接口带协议版本；本地对不兼容节点标记不可用并回退；任务标记 interrupted 可重试；节点升级期间熔断 |
| **凭据与部署** | 新配置泄露到 Git/日志 | 节点连接信息/Token 仅放运行卷状态或既有加密凭据机制，不写仓库与文档；沿用 `.githooks/security-gate.cjs` 与脱敏规范 |

### 6.2 功能开关与回退路径

1. **默认关闭**：`Media:RemoteTranscode:Enabled=false`（或插件配置开关）；关闭时所有现有路由走本地实现，UI 不显示远程入口。
2. **后端选择顺序**：用户显式选择“远程节点”才尝试远程；否则本地。若开启“失败自动回退本地”，远端健康检查失败/首段超时/任务提交失败时回落本地并在任务/会话记录中注明回退原因。
3. **运行时熔断**：节点 `/health` 失败、能力不匹配、连续 N 次超时/5xx 或安卓侧报告过热/低电时，自动熔断节点一段时间，期间直接走本地并提示。
4. **插件级回退**：禁用/卸载 `remote-transcode` 插件即恢复纯本地；不修改核心数据库 schema、不改变现有 API 默认语义。
5. **会话与任务清理**：本地删除/切换会话时尽力取消远端（超时忽略但记录）；远端自身 TTL/硬超时兜底；启动时扫描自身沙箱清理无主临时目录与进程组。
6. **实现回退**：若 P1 插件方案受网关/流式代理限制，可回退为“仅离线转码远程、实时播放保持本地”，仍能满足部分算力卸载需求。

---

## 7. 验收方案（声明式矩阵，待实施后执行）

> 所有验收在不泄露凭据前提下进行；节点地址用占位符；日志脱敏；不在生产环境直接切换核心链路。

### 7.1 前置只读检查（P0，必须先完成）

| 编号 | 检查项 | 通过标准 |
| :--- | :--- | :--- |
| RT-00a | 目标节点健康与形态 | `GET http://<ANDROID_NODE>:5270/health` 返回 200（已给定基线，复测确认）；确认节点形态（原生 APK/Termux/Linux）与 ABI |
| RT-00b | FFmpeg 能力与版本 | 脱敏记录 `ffmpeg -version`、`-encoders`、`-hwaccels`、可用封装/滤镜；若为 APK 形态，确认随包 `.so` 与 JNI 可执行路径及 MediaCodec 编码器真实试编结果 |
| RT-00c | 网络与存储 | 本地↔节点 RTT/上下行带宽/稳定性；节点可用临时存储与输出存储；确认不依赖共享路径 |
| RT-00d | 许可证与安全边界 | 确认 FFmpeg 构建配置（LGPL/GPL）、媒体编码器许可证合规；节点接口鉴权方式与出网白名单方案 |

### 7.2 功能与体验验收（P1）

| 编号 | 场景 | 验收标准 |
| :--- | :--- | :--- |
| RT-01 | 能力协商 | 本地可读取节点能力（编码器/模式/并发/存储）；节点不可用或能力不符时明确返回原因并可回退本地 |
| RT-02 | 无损 HLS（h264≤1080p+AAC） | 远端 remux 模式启动成功，首段可播放；浏览器（桌面 Chrome/Edge、移动 Chrome；Safari 原生 HLS 分支）播放无 `pageerror`；关闭页面后远端进程在 TTL 内回收 |
| RT-03 | 转码 HLS（HEVC/MKV/高码率/非 AAC） | remux-audio/transcode 按配置生效；输出分辨率/码率/编码与所选档位一致；硬件不可用时按策略回退软编或明确拒绝 |
| RT-04 | 任意 seek | 随机 5 个时间点（含 0、中段、近末尾）拖动；每次重建后播放位置与目标误差在可接受范围（候选 ±2s）；连续 seek 10 次后节点仅存在当前会话进程（旧进程 ≤2s 退出）；无残留会话目录 |
| RT-05 | 会话回收与异常 | 空闲超时、硬超时、缓存上限触发清理；本地重启/节点重启后无僵尸任务；节点断网时前端有明确提示与本地回退/重试上限 |
| RT-06 | 离线转码等价 | 单文件与文件夹批量（含上限保护）、预设 CRF/编码/音频设置、替换/并存模式、进度与日志、取消/重试；产物回传后大小/校验和/可播放性正确；源文件未被提前破坏 |
| RT-07 | 硬件加速与回退 | 节点真实编码探针通过才标记硬编；硬编失败/参数不支持时自动回退软件或明确错误；任务记录实际使用的后端与回退原因 |
| RT-08 | 隔离与安全 | 未授权请求 401/403；跨路径/路径穿越拒绝；任意 URL/完整命令/危险滤镜被拒绝；票据过期与越权访问被拒绝；审计日志不含凭据与票据明文 |
| RT-09 | 并发与资源 | 本地转码/HLS 与远端任务并行时，本地 `/health`、页面与现有任务无异常；节点与本地 CPU/内存/磁盘未越界；并发上限生效 |
| RT-10 | 安卓生命周期 | 前台服务通知存在；切后台/息屏/Doze/网络切换下任务行为可预期（不静默丢失，恢复为可重试或继续）；取消任务能停止编码并清理 |
| RT-11 | 性能矩阵 | 记录 720p/1080p/4K、H264/HEVC/VP9/AV1、remux/软编/硬编的首段延迟、转码速度（x 实时）、CPU/GPU/温度/电量、seek 延迟、网络吞吐；据此确定默认档位与是否仅开放 remux |
| RT-12 | 回归门禁 | 远程开关关闭时现有前端门禁与 HLS/视频测试全部通过：`node --experimental-vm-modules --test tests/frontend/video-hls.test.mjs tests/frontend/video-player.test.mjs tests/frontend/settings-media-transcode.test.mjs` 等；浏览器无未捕获 Console Error；关键页面无容器高度违规 |

### 7.3 建议里程碑与放行条件

1. **P0 只读 PoC**：完成 RT-00 系列；输出脱敏实测数据后再决定是否进入开发。
2. **P1 插件 MVP**：默认关闭开关；仅支持单文件 on-demand HLS remux + 离线单文件转码；完成 RT-01~05、07~09、12。
3. **P1.5 批量与回传增强**：文件夹任务、监听规则联动、断点/重试、性能矩阵 RT-11 与安卓生命周期 RT-10；按实测决定是否开放硬编、是否开放 1080p 以上转码。
4. **P2 可选核心抽象**：若 P1 稳定，再抽象核心后端接口并清理重复逻辑；任何阶段均保留“插件禁用即纯本地”的回退能力。

---

## 8. 风险与待确认问题

1. **目标节点形态未知**：`health=200` 不能区分原生 APK、Termux 还是其它服务；若为普通 APK，需先确认能否随包提供 FFmpeg 原生库与 MediaCodec 编码，否则远程 FFmpeg 计划需改为“转发到 Linux 节点”。
2. **第三方兼容性待验证**。尚未验证候选服务能否直接读取带鉴权的 HTTP Range 源及处理票据续期。
3. **真实链路未实测**：本报告未调用目标节点认证接口、未读取任何凭据、未执行转码/seek/压测；所有延迟、吞吐、并发与硬件能力均为待实测项。
4. **协议与版本兼容**：需先定义节点能力/协议版本与最小兼容策略，避免安卓端与本地端升级错位。
5. **许可证合规**：需按目标节点实际 FFmpeg 构建与分发方式（APK 内置 `.so` 或系统包）审查 LGPL/GPL 义务与源码提供方式。
6. **安全边界**：远程转码天然引入“本地文件外流到另一设备”的数据面，需明确用户授权、路径范围、票据有效期与审计，默认关闭且不跨租户复用节点。

---

## 9. 参考来源

- 仓库代码（只读证据）：
  - `src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs`
  - `src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs`
  - `src/LinuxWebTool.WebHost/Features/Files/Adapters/ContainerFileSystemAdapter.Transfer.cs`
  - `src/LinuxWebTool.WebHost/Features/Files/Services/FilePreviewExtraService.cs`
  - `src/LinuxWebTool.WebHost/Features/Transcode/Routes/TranscodeController.cs`
  - `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/TranscodeQueueService.cs`
  - `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/FfmpegArgsBuilder.cs`
  - `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/FfmpegLocator.cs`
  - `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/WatchFolderService.cs`
  - `src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/TranscodeOptions.cs`
  - `src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/TranscodeMcpToolProvider.cs`
  - `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js`
  - `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js`
  - `src/LinuxWebTool.WebHost/wwwroot/app/components/settings/mediaTranscodePrefs.js`
  - `src/LinuxWebTool.WebHost/Shared/Middleware/ResourceTicketMiddleware.cs`
  - `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs`
  - `src/LinuxWebTool.Infrastructure/Features/Plugins/Supervisor/PluginCgroupManager.cs`
  - `src/LinuxWebTool.WebHost/Features/Nodes/ManagedNodeProbeService.cs`
  - `Dockerfile`、`Dockerfile.dev`、`Dockerfile.prodfordev`
  - `docs/dotnet11-android-plugin-compatibility-and-architecture-plan.md`
  - `docs/remote-build-container-ssh-backend-feasibility-and-architecture-plan.md`
  - `docs/dev/media-preview-video-player-selection.md`
  - `tests/frontend/video-hls.test.mjs`
- 公开资料（离线整理，实施前请复核）：
  - FFmpeg 官方与许可证：https://ffmpeg.org/ 、https://ffmpeg.org/legal.html 、https://trac.ffmpeg.org/wiki/HWAccelIntro
  - Android MediaCodec / Media3：https://developer.android.com/reference/android/media/MediaCodec 、https://developer.android.com/media/media3
  - Jellyfin：https://jellyfin.org/docs/ 、https://github.com/jellyfin/jellyfin
  - HandBrake：https://handbrake.fr/ 、https://github.com/HandBrake/HandBrake
  - GStreamer：https://gstreamer.freedesktop.org/ 、https://gstreamer.freedesktop.org/documentation/android/index.html
  - hls.js：https://github.com/video-dev/hls.js
  - FFmpegKit：https://github.com/arthenica/ffmpeg-kit
