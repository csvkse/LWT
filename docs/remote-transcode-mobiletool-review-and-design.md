# LWT 与 MobileTool 远程转码代码审查及演进设计

2026-12-28 · 第 1–7 节保留审查基线与目标，第 8 节记录实施和验收状态 · 范围为在线 HLS、Android GPU 节点、Python FFmpeg Worker 和浏览器。离线作业不迁移。

**决策建议**　先修复 Seek、首片就绪、能力协商和释放竞态，再做 Media3 封装对照，最后评估替换转码引擎。当前不能把 S8 的 4K120 归为已稳定支持，也不能把 HEVC 输入解码通过解释成 HEVC 输出通过。带声音的正常播放应优先选择已验证音频能力的路径。

## 1. 审查边界和证据

基于两个仓库当前工作树，含未提交代码。沿用 [Worker API](remote-transcode-api.md)、[直连方案](remote-transcode-direct-playback-architecture-plan.md)、[优化总方案](remote-transcode-optimization-master-plan.md) 和 [分片设计](remote-transcode-progressive-dynamic-segmentation-architecture-plan.md)。这些文档中的 Python 实现能力需逐项在 Android 核实。下文行号用于定位本次快照，以方法名为准。

| 缩写 | 源码位置 |
|---|---|
| L | [VideoHlsStreamService.cs](../src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs)，入口 [FilesController.cs](../src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs) |
| F | [videoHlsDirectRouter.js](../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsDirectRouter.js)、[videoHlsClient.js](../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js) |
| W | [Python Worker](../plugins/remote-transcode/worker.py)，重点看 create、_update_throttle、_first_segment_ready、_expire_sessions |
| M | 同级开发树 Android/MobileTool 仓库的 src/Plugins/MobileTool.Plugin.RemoteTranscode/，包含 HTTP、会话、票据和封装 |
| A | MobileTool 仓库的 src/MobileTool.Host.Android/Transcode/，包含 MediaCodecEglZeroCopyAdapter、EglSurfaceRenderer 和设备能力 |

上轮实测记录显示旧进程 Binder 线程出现 Stack overflow 和 SIGABRT，随后端口拒绝连接。切到原生 MediaExtractor URL 后，两轮首片可解码，采样倍率 1.02x、1.01x，Chromium 播放推进 10.02 秒。它支持继续保留原生读取路径，但缺少完整调用栈和受控对照，不能据此唯一归因于 EGL 或托管 HTTP。端口拒连、HTTP 503、业务拒绝是三个不同事件。此次审查未重新部署或跑真机。

### 1.1 现状时序

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant L as LWT
    participant M as Android 或 Python Worker
    B->>L: GET Hls/Session (start, profile, replace)
    L->>L: 探测、同请求合并、检查复用、分配预算
    L->>M: POST /v1/hls/sessions (source_url, start, segment_mode)
    M->>L: 源文件 Range 请求
    M-->>L: workerSessionId, state, playbackTicket
    loop preparing 且预算未耗尽
        L->>M: GET 会话状态
        M-->>L: 会话快照
    end
    alt 远端已就绪
        L-->>B: LWT sessionId、直连及代理地址
        B->>M: direct 请求列表、初始化段和媒体段
        opt 直连失败且允许代理
            B->>L: 同一会话改走代理
            L->>M: 代理读取
        end
    else 远端创建失败且允许本机处理
        L->>L: 本机 FFmpeg
        L-->>B: 本机播放地址和回退原因
    end
    B->>L: DELETE Hls/Session?session=...
    L->>M: DELETE 远端会话（当前尽力执行）
```

必须分开记录计算位置 remote/local 和媒体路径 direct/proxy/local。3-Hop 仍可使用 GPU。直连改代理无法修复损坏的 fMP4，也无法提高编码吞吐。

## 2. 按风险排序的审查发现

P0 阻断对应能力放量，P1 在扩大节点或长片使用前完成。代码事实与预测影响分别列出，风险项需用第 6 节验证。

| ID | 代码证据 | 影响和可执行修正 |
|---|---|---|
| P0-1 参数错位 | L 1729–1747 发 start、segment_mode、init_segment_seconds。W 778、813 读前两项。M RemoteTranscodeHttpServer 277–300 读 start_time、segment_strategy，缺省 0、balanced。TranscodeSessionManager 179 起将 balanced 固定为 2 秒 | 5 秒第二轮可能从头再播，分片实验也可能没有改变实际计划。先加同一请求的双 Worker 契约测试，按 §4 统一 |
| P0-2 能力静默丢失 | L 发送音轨、容器、硬件和转码许可。M 创建模型只读取子集，响应 357–369 固定 audioEncoder=none、hdrTonemap=false、formatRoute=fmp4。A 只选择视频轨 | 有声输入可能静音，禁止转码也可能被忽略。执行前验证硬约束，缺能力换节点、原画或明确失败。仅用户明确静音或无音轨可接受纯视频 |
| P0-3 初始化段与终态 | A 250–263 将同一 data 传作 SPS、PPS，未传 VPS，缺配置时传 null。M CmafFmp4HlsMuxerAdapter 300 仅当 VPS/SPS/PPS 齐全才写 hvcC。A 278–296 仅在写样本时改 ReadyStreaming，FinalizeStream 后只完成 TCS。M HTTP 346 依赖 State | HEVC 输出可能没有 hvcC。只在 EOS 才刷出首片的短片可一直报告 preparing。先关闭未验证输出，采集 OutputFormat 的 CSD 和配置事件，发布前校验初始化段，统一 EOS 和正常首片状态转换 |
| P0-4 生命周期竞态 | M TranscodeSessionManager 77–101 先查 Count、满载删最老、启动后登记。118–139 先移除再释放。A 109–119 最多等 3 秒，吞异常后释放同步对象。L 2034 删除仅等 2 秒且忽略响应 | 并发可超配、误踢活跃用户，阻塞读取时旧任务可能继续写入已删目录。用原子预留、释放确认和隔离回收。L 删除成功不能证明远端已释放 |
| P0-5 长片资源 | M 封装器 145–181 每片同时留在字典和磁盘，写盘异常静默。M 过期清理只见创建时触发。A 持有 thermalPolicy 但未调用 ShouldPause | 按 6 Mbit/s 连续一小时，单份载荷约 2.7 GB，尚未含副本。引入字节预算、独立清理时钟、磁盘配额和暂停水位，见 §5 |
| P1-1 多节点绑定 | L 1681 CreateWorkerRequest 每次使用可变的全局地址和令牌。诊断 1532 和播放信息 1635 取当前配置 | 会话中途改节点可能把轮询、代理、删除发错位置。创建时固定节点 ID、配置版本、公开基址、凭据引用，后续全程使用。撤销凭据时显式终止并重新协商 |
| P1-2 错误与计时 | L 1763 附近把 415 一律解释成缺 HDR 滤镜，其余非成功归为 create_http_error。M HTTP 369–383 返回空 attempts 和多个固定 0。F onFatalError 统一标为 direct_network_fallback | 无法区分过载、权限、格式或解码失败。记录阶段、HTTP 状态、稳定错误码和真实耗时，未知用 null。浏览器保留 hls.js type/details。仅传输类错误切代理一次 |
| P1-3 票据与保活 | M POST/GET 已返回同一 PlaybackTicket。L 1847 附近仍用轮询整包覆盖。L 166–167 源票默认 600 秒、空闲阈值 90 秒，诊断 1471 会 Touch。M PlaybackTicketService 默认 7200 秒 | 不同票据的有效期与会话寿命独立。旧节点省略票据、直连无诊断、晚发 Range、暂停恢复需分别测试。不可把打开诊断面板当成必需心跳 |
| P1-4 时间轴 | A 142 使用 PreviousSync，157 配 30fps，213–228 对每个非空输出调用 DrawFrame。EglSurfaceRenderer 87 直接 UpdateTexImage。A 268–276 用相邻 PTS 差限幅并以绝对 PTS 除运行时间 | 30fps 配置不保证抽帧。异步纹理可能重复或跳帧，修好 Seek 后倍率可能被起点抬高。做帧到达同步、预卷裁剪、相对计时和 VFR 回归 |
| P1-5 播放列表 | M 封装器 118–139 每次按历史最大片长重算 TARGETDURATION，声明 EVENT 和 INDEPENDENT-SEGMENTS | 若后片更长，目标时长可能变化。固定列表级上界并验证每片随机访问点，超界时拒绝发布并重建，不能靠改头或删 EVENT 旧条目修补 |

## 3. 复用与选型决策

| 候选 | 适配评估 | 决策及退出条件 |
|---|---|---|
| LWT 请求合并、HlsRequestTrace、已有 F 路由和 Worker API | 已覆盖取消、阶段预算、代理和本机回退 | 保留入口和 v1 线协议。先以特征测试固定行为，再从 L 提取纯决策和传输组件 |
| M RemoteTranscodeContracts 中的 IGpuTranscodeEngineAdapter、ITranscodePipelineHandle、ISegmentationStrategy、IThermalThrottlePolicy | 已有引擎、切片和温控边界，接线不全 | 用既有接口注入设备实现和测试替身。禁止 Stub 进入生产能力列表 |
| .NET 原生枚举、纯函数、Channel、TimeProvider | 单节点会话状态有限，支持虚拟时钟、顺序处理和 AOT | 优先采用。暂缓额外状态机库、工作流服务器和消息队列。仅当状态层级或持久化恢复成为硬需求再评估 |
| Polly.Core 8.7.0 | 仓库 Directory.Packages.props 和 Infrastructure 的 PluginResiliencePipeline 已有参考 | 复用节点级超时及断路机制，单独定义媒体策略。GET 受总预算约束，非幂等 POST 不盲重试，用户取消不计节点失败 |
| Android MediaExtractor + MediaCodec + EGL | 已在 S8 跑通 AVC 短片，控制首片和取消方便 | 保留为对照。原生 HTTP 的超时、重定向、Range、断网后的释放必须验证。保留源地址许可边界 |
| AndroidX Media3 Muxer | 本机 csproj 已引用 1.11.1，NuGet DLL 可见 FragmentedMp4Muxer、SetFragmentDurationMs。当前数据面仍为手写封装 | 首选独立 PoC。接收编码样本，按完整 MP4 box 边界发布 init 和 fragment。验证 .NET 绑定、首片在 close 前可读、音视频交错、内存和取消。若只能结束后读取则停止在线接入 |
| Media3 Transformer / Effect 1.11.1 | 已引用，适合缩放、音频处理、HDR 对照。默认 MP4 导出并不提供 HLS 会话、票据、列表和节流 | 第二阶段独立适配器。在相同硬件测首片、Seek、取消、双轨同步。仅在全项达标时切流，避免同时更换封装和引擎 |
| 现有 Python FFmpeg Worker / 本机 FFmpeg | 已有音轨、格式矩阵、进程节流和清理逻辑 | 作为参考实现及功能回退。硬件能力不足时先选满足约束的远端。根据实测负载决定能否本机软编，避免 0.179x 仍显示流畅播放 |

不直接将 WritableByteChannel 的一次写入等价于一个片段。处理半个 box、多 box 合并写、扩展长度、大小上限和关闭时最后一片；只有完整 moof 与对应 mdat 就绪才更新列表。先用同一组录制的自有测试样本离线对比两个封装器，避免真机同时启动两个编码器干扰结果。

## 4. 目标架构与协议

```mermaid
flowchart LR
    UI[播放器与诊断] --> API[原有 FilesController]
    API --> C[会话协调器]
    C --> P[能力与路由策略]
    C --> R[节点绑定与租约]
    C --> T{执行适配器}
    T --> L[本机 FFmpeg]
    T --> W[Python v1]
    T --> M[MobileTool v1]
    M --> S[会话状态机]
    S --> E[GPU 引擎适配器]
    E --> G[MediaCodec 或 Transformer]
    G --> X[封装适配器]
    X --> D[分片存储与 HLS 发布]
    UI -.直连.-> D
    API -.代理.-> D
```

### 4.1 模块边界和数据所有权

- **门面与适配器**　L 保留现有公共方法。新增 WorkerClient 负责序列化、超时和规范化错误。PythonV1Adapter 与 MobileToolV1Adapter 只处理字段及能力差异，共享 HTTP 实现。本机进程沿用 StartFfmpegProcess。M 继续管理设备资源，禁止 L 复制设备状态机。
- **策略**　RoutePolicy 先按允许操作、音轨、HDR、容器、客户端解码能力和节点健康做硬过滤，再按历史首帧、持续速度、占用及配置优先级排序。输出不可变 EffectivePlan 和排除原因。SegmentPolicy 独立决定分片与关键帧计划。DeliveryPolicy 在计算节点选定后决定直连或代理。
- **会话与租约**　区分内容复用键、LWT sessionId、workerSessionId、viewerLeaseId、generation、requestId。复用键纳入文件版本、权限范围、起点、音轨、最终参数和节点版本。共享会话按观看者计数，关闭只释放自己的租约。最后一人离开才停止工作。旧版客户端保留原语义并与新租约隔离。
- **事件驱动**　每会话只有一个状态写入者。纯函数 Reduce(snapshot, event) 返回新快照和待执行命令，I/O 完成后重新投递带 generation 的事件。命令在锁外执行。进度事件可合并，取消、失败和释放确认不可丢弃。状态、错误和进度通过同一不可变快照返回。

### 4.2 Worker 生命周期

```mermaid
stateDiagram-v2
    [*] --> Reserved: 原子取得槽位
    Reserved --> Preparing: 启动引擎
    Preparing --> Streaming: 初始化段与首片发布
    Preparing --> Completed: 短片在EOS时首次发布
    Streaming --> Throttled: 超过高水位
    Throttled --> Streaming: 低水位且温控允许
    Streaming --> Completed: EOS且尾片提交
    Preparing --> Failed: 超时或无有效媒体
    Streaming --> Failed: 编码或写入失败
    Throttled --> Failed: 设备故障
    Reserved --> Releasing: 取消
    Preparing --> Releasing: 取消
    Streaming --> Releasing: 停止或过期
    Throttled --> Releasing: 停止或过期
    Failed --> Releasing: 回收
    Completed --> Releasing: 最后租约结束
    Releasing --> Quarantined: 等待退出超时
    Quarantined --> Released: 收到退出确认并清理
    Releasing --> Released: 退出且清理完成
    Released --> [*]
```

| 事件与守卫 | 动作与不变量 |
|---|---|
| Create，同一幂等键且请求摘要相同 | 返回相同远端 ID。摘要冲突返回 409。单节点锁内预留，满载返回 429 和 Retry-After，禁止默认驱逐。replace 仅在同一所有者且无其他租约时允许 |
| 首片提交或 EOS | 同一发布函数校验 init、轨道、可读媒体、时间戳和清单，再写快照并完成等待。Completed 保持可读并释放编码资源，文件租约单独保留。空输出失败 |
| 取消、失败、超时同时出现 | 第一终止原因保留，取消唤醒暂停任务。旧代事件只清理旧代资源。重复 DELETE 返回一致结果。等待超时进入隔离，未退出前不删目录、不释放仍在用的同步对象或硬件配额 |
| 客户端超时但 POST 已到达 | 按请求键查询或回收孤儿，后台定时清理作为兜底。旧节点不支持幂等时禁止自动重发创建 |
| 节点失联 | L 标记不可达，限时探活和冷却。重新上线检查实例标识，丢弃旧进程的会话映射。只有确认新计划可行才重建 |

v1 对外仍使用 preparing、ready、failed。Streaming、Throttled、有完整媒体的 Completed 映射 ready。释放中不再提供新租约，已删除查询返回 404。增加可选 phase、revision、releasePending。旧 DELETE 可立即确认受理，新客户端按能力查询释放完成。浏览器单独维护 Idle → Attaching → Playing ↔ Buffering → Ended / Error，Seek 或切源增加 generation。只有视频时间推进且画面解码成功才能宣告实播通过。

### 4.3 协议兼容决策

| 字段 | 规范与迁移 |
|---|---|
| start | 秒，有限非负数，兼容 start_time。两者不等返回 400。报告 requestedStart、实际解码起点和首个展示 PTS，分别表示用户目标、关键帧预卷、可见内容 |
| segment_mode | fixed、ramp_segment、ramp_two_stage。兼容 segment_strategy 旧值，按计划转换，不能直接传 UI 名称。fixed 按 segment_seconds 执行。两阶段仅发往声明支持的节点 |
| container、video_codec、audio_index、allow_remux、allow_transcode、hardware_policy | 保留显式 false。能力不足返回 422 和缺少的能力。旧节点能力未知时保守选择，禁止默默丢音轨。返回 effectivePlan 供 UI 和测试比对 |
| playbackTicket | 同节点、会话、代次且未过期时，增量快照缺字段可继承。显式撤销、过期或换代必须清空。返回 expiresAt，新增续签由 L 鉴权，代理模式不签发 |
| 错误 | 区分 connect_refused、create_timeout、busy、unsupported_plan、source_denied、codec_failed、mux_failed、ready_timeout、release_timeout。保留 HTTP 状态和阶段。401/403 不重试，429/503 可预算内换节点。避免将异常原文或带票 URL 回传 |
| 版本 | 先让两种 Worker 和 L 接受可选字段，能力端点声明 contractVersion/features。能力未知时沿用 v1。新字段先影子比较，确认一致再启用强校验 |

示例为目标契约测试输入，省略来源和认证。Python 与 Android 必须得到等价的有效计划或明确拒绝。

```json
{
  "start": 37.5,
  "segment_mode": "fixed",
  "segment_seconds": 4,
  "video_codec": "h264",
  "container": "fmp4",
  "audio_index": 1,
  "allow_remux": false,
  "allow_transcode": true
}
```

## 5. 媒体、资源和可观测性

1. **时间轴**　Seek 先找前一同步帧，解码至目标前丢弃预卷展示帧。音视频共用时间原点，保留真实首帧偏差。用相邻展示时间计算前一帧时长，尾帧单独处理。用整数时间基累积余数。若无法正确给出 DTS 和合成时间偏移，禁用 B 帧输出。使用画面烧录时间码和音频脉冲验证内容。
2. **帧率和热管理**　按目标帧时间选择送往 EGL 的帧，未选帧直接释放。对选中帧等待带超时的帧可用信号，在 EGL 所属线程更新纹理，核对时间戳。输出 30fps 可减少渲染和编码工作，不能消除 HEVC 参考帧解码成本。按设备、编码组合、位深、输入帧率分桶，性能点仅作预筛。持续不足先换节点或降档，无法满足时提示原画或离线处理。
3. **背压**　建议初始高低水位 30/12 秒，依据已提交媒体终点减活跃观看者播放位置。直连客户端每 15 秒上报轻量租约心跳，暂停设有限保留期，后台挂起允许恢复。无位置反馈时限制预生成字节数。热保护优先，恢复带滞回。节流时继续处理取消和必要的编码器排空。
4. **存储**　建议每会话热缓存上限 32 MiB，init 固定保留，淘汰前确保磁盘已提交。EVENT 保留全部已公布分片到会话结束。存储不足暂停或终止并给出错误；滑窗必须使用独立清单语义。每 30 秒扫描过期会话，启动时只回收本进程拥有且确认无活跃写者的孤儿目录。
5. **观测**　记录 requestId、generation、节点别名、阶段、计划、原因和单调时钟耗时。区分源探测、排队、POST、等待首片、首个可见帧、停止确认。跨进程只比较持续时间，不直接相减不同机器时钟。用 30 秒窗口的已发布媒体时长增量除墙钟增量，另标记主动暂停。统计等待占比、连续缓冲余量、音画偏差、PSS、磁盘、温度及未释放槽位。禁止路径、票据、密钥和完整请求体进入指标或报告。
6. **安全**　沿用控制面鉴权、源地址许可和只读媒体票据。校验有效来源与重定向目的地，浏览器只允许预期 HTTP(S) 目标。限制请求体与并发，区分读取和管理操作。保留原有混合内容保护，跨域失败只在允许时降级代理。

## 6. 工程实施、测试与发布

### 6.1 当前测试基线

Node 22.24.0 逐文件运行以下测试。共 15 项，4 通过、11 失败。播放器套件 10 项失败，出现 unexpected import ./videoHlsDirectRouter.js。调度套件 1 项失败，HLS-SCHED-03 的正则仍预期 audioIndex, trace 结尾，控制器已追加 tuning。它们首先说明测试与实现不同步，不能直接推断有 11 个播放故障。

```bash
node --experimental-vm-modules tests/frontend/video-hls.test.mjs
node --experimental-vm-modules tests/frontend/video-hls-scheduling.test.mjs
```

[双轮脚本](../scripts/accept-mobiletool-gpu-e2e.py) 能验证 PID、远端路径、首片视频解码；尚不能证明 Seek 内容、音频、远端槽位释放或长时间稳定。[浏览器脚本](../scripts/accept-mobiletool-gpu-browser.mjs) 创建独立静音 video 并直接加载 HLS，绕过真实文件列表、播放器路由、切源和 UI 诊断。保留两者做分层定位，另加完整 UI 用例。测试使用独立节点或保留槽位，避免共享 sessionId 的清理影响真实观看者。

### 6.2 建议验收矩阵

以下均为提议门槛，先采基线后冻结。以可授权的合成素材作为 CI 输入，现场问题片只在本地真机回归。

| 编号 | 场景与方法 | 判定 |
|---|---|---|
| T01 | 两种 Worker 共用 JSON fixture，覆盖别名、冲突、禁转码、多音轨、分片和旧版响应 | 有效计划一致或显式拒绝。不得静默变更硬约束 |
| T02 | 0.5 秒短片、无 CSD、AVC/HEVC、VFR、最后一片；逐片拼 init 解码，检查 boxes 与列表快照 | 有效短片 ready + ENDLIST，坏片 failed。配置齐全、时间连续、目标时长恒定、声明独立的每片可独立解码 |
| T03 | 烧录时间码的长 GOP 样本跳到 5、37.5、120 秒并回跳。对比首帧及第二音轨标记 | 展示误差不超过 100 ms，音画偏差不超过 80 ms；不得只比较 URL、sessionId 或从零重置的 currentTime |
| T04 | 虚拟时钟与受控引擎模拟并发创建、取消后晚到、重复 DELETE、读取阻塞超过 3 秒、清理失败 | 预留不超上限，其他用户不被驱逐。隔离期间不重用资源。退出后目录、句柄、槽位回基线 |
| T05 | 直连、强制代理、直连断网、媒体损坏、换节点、票据轮换、长暂停。关闭诊断面板模拟超过 90/600/7200 秒 | 网络故障最多一次代理切换，编解码错误单独归类。无跨节点误删、过期票据复用或诊断依赖 |
| T06 | 真机连续 20 轮启动、Seek、切片源、关闭，记录 PID、退出原因、会话数和 PSS | 零非预期重启、零孤儿、零持续增长的资源占用。PID 相同只算其中一个条件 |
| T07 | 真实 LWT 页面点击文件、选择流畅档、播放、拖动、切音轨、暂停、恢复、关闭。Chromium 和手机浏览器分别留证 | 核对 UI、网络以及服务器同代次，首帧实际呈现、音轨可听、无 pageerror。覆盖窄屏、前后台切换及旧回调 |
| T08 | 1080p30、4K60 VP9、4K120 HEVC 分开做冷暖启动各 20 次，长片 30 分钟，含限速及温升 | 暂定局域网首帧 P95 ≤ 6 秒，非主动暂停卡顿占比 < 1%，非节流窗口速度 P10 ≥ 1.10x。未达标的组合降为实验能力 |

### 6.3 交付顺序与退出条件

| 阶段 | 负责模块及产物 | 合并或放量条件 |
|---|---|---|
| 0 需求与基线 | 播放器维护者修复测试模块映射，使用实际参数和事件断言替换脆弱正则。协议维护者建立共享 fixture 和错误字典 | 现有测试恢复，新增缺陷测试先能复现，报告记录设备、应用和配置版本 |
| 1 正确性 | M 兼容参数、首片状态、能力拒绝。L 分清错误与计划。F 展示实际路径和原因 | T01–03。带音频或 HEVC 输出未通过时禁止向该节点分派相应任务 |
| 2 生命周期 | M 引入单写状态机、配额和清理。L 增加节点绑定、幂等和观看租约 | T04–06。先在一个测试节点灰度，再单独验证 Python 兼容 |
| 3 媒体质量 | A 做同步、抽帧和温控，M 做封装适配器 A/B，补 AAC 直通或转码、音轨选择 | T02、T03、T07、T08。与现有路径同片同设备比较，未通过不默认启用 |
| 4 发布运维 | 归档契约、性能报告、状态迁移日志、操作手册与版本映射。仅对已验收组合开通 | 独立开关控制新调度、封装和引擎。节点崩溃、错误音轨、跨用户停止任一发生即停止放量 |

发布次序为兼容读取端、节点能力声明、调度策略、最后启用新计划。旧会话固定原版本直至排空。回滚先停止新分派，恢复已验证节点或原画，待会话结束后回退对应实现。不可把本机软编当成无条件兜底。发布后按节点和素材类别复盘首帧、回退及释放失败；每次线上事故补一个可重复的失败用例。

## 7. 外部依据

- [RFC 8216 §4.3.3、§6.2](https://www.rfc-editor.org/rfc/rfc8216.html#section-6.2.1) 和 [Apple HLS Authoring Specification](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) 用于检查清单更新、独立解码与媒体连续性。
- [FFmpeg HLS muxer](https://ffmpeg.org/ffmpeg-formats.html#hls-2) 提供关键帧切片、临时文件发布及 independent_segments 的可比实现。
- [Media3 FragmentedMp4Muxer.Builder](https://developer.android.com/reference/androidx/media3/muxer/FragmentedMp4Muxer.Builder) 与 [Transformer 格式支持](https://developer.android.com/media/media3/transformer/supported-formats) 用于评估输出通道、片长、默认容器及 HDR。在线 Android 文档与本机 .NET 绑定可能有差异，最终按锁定版本的编译与设备结果决策。
- [Android SurfaceTexture](https://developer.android.com/reference/android/graphics/SurfaceTexture) 和 [媒体编解码性能点](https://developer.android.com/media/optimize/performance/codec) 用于设计纹理同步和能力预筛。设备声明不能替代持续并发实测。

## 8. pfd70 与 S8 实施记录

### 8.1 运行路径与约束

| 层 | 已实施的变化 | 核查点 |
|---|---|---|
| 播放器 | 每代播放独立 viewerGeneration，直连进度心跳独立于诊断面板，网络类故障允许一次代理重试 | 新偏好默认 fMP4。若原先明确保存 MPEG-TS，请在转码偏好里改为 fMP4 后重新打开视频 |
| WebHost | 会话固定 WorkerBinding，调优参数参与键计算，轮询缺字段时保留同会话票据，显式 null 清除。代理改写 EXT-X-MAP 和媒体段，区分 MP4 与 m4s | 切节点后已有会话仍在原节点释放。看实际媒体请求确定直连或代理，不能只看返回的推荐路由 |
| MobileTool 插件 | 有效计划校验，区分不支持、忙、热保护。预留单槽，退出前隔离，定期清理。分片缓存 32 MiB，每会话磁盘限额 4 GiB | 释放后观察 activeSessions、PID 和内存。相同 PID 不能单独证明资源已回收 |
| Android | MediaCodec + EGL 按时间戳抽帧，Seek 从同步点预解码，等待纹理可用。Media3 Muxer 1.11.1 处理 AVC 与 AAC 直通，适配层补每轨 tfdt、重定位 tfhd 与 trun | 用 ffprobe 和 Chromium MSE 交叉检查。后者曾在 ffprobe 通过时暴露片段时间戳故障。未承诺非 AAC 转码、HDR 或 HEVC 输出 |

### 8.2 复验步骤

在 pfd70 工作区使用已配置的环境文件、节点配置和已配对的 ADB。确认 S8 空闲。默认素材为现场 4K120 HEVC MKV，测试按顺序独占一个槽位。浏览器使用已有 Playwright 和回环 CDP。省略 CDP_URL 时需本机有可启动的 Chromium。

```bash
python3 scripts/accept-mobiletool-gpu-e2e.py
LWT_ROUNDS=20 python3 -u scripts/accept-mobiletool-gpu-e2e.py
export NODE_PATH=/tmp/pw/node_modules CDP_URL=http://127.0.0.1:18093
LWT_PLAYER_UI=1 node scripts/accept-mobiletool-gpu-browser.mjs
LWT_PLAYER_UI=1 LWT_NARROW=1 node scripts/accept-mobiletool-gpu-browser.mjs
LWT_PROXY=1 node scripts/accept-mobiletool-gpu-browser.mjs
LWT_PLAY_SECONDS=125 node scripts/accept-mobiletool-gpu-browser.mjs
```

长播与代理模式直接驱动 hls.js。UI 模式从文件列表进入播放器并跳转。两者分别验证媒体链路与产品入口。长播统计首次播放后的 waiting 到 playing 时间，达到 1% 即失败。真实 UI、窄屏模拟和实体手机浏览器分开记录。源 PTS 只能验证提取位置，音频解码字节只能证明存在解码数据。

- **S8 4K120 HEVC 125 秒实播结论**：冷机首轮在 105.9s 前无卡顿，累计 `waitingMs = 3901 ms`（占比 `3.02%`）；连续热机后约 68s 触发骁龙 835 SoC 温控降频（Venus HEVC 硬解物理规格为 4K60），占比升至 `6.98%–7.87%`。按第 6.2 节 T08 约定，S8 上的 `4K120 HEVC` 归类为实验能力，不作为 `< 1%` 放量门槛。
- **共享协议回归**：Python Worker 完整 26 项用例（含 `plugins/remote-transcode/tests/hls-rejections.json` 共享拒绝用例）全部通过，Android `RemoteTranscodeHttpServer` 4 项拒绝规则（400/400/400/422）已对齐。

### 8.3 部署与回退

仅更新 pfd70 WebHost 和 S8 验证包。pfd71 仅承担构建。pfd70 当前槽位为 `slot-cli-20261228023411-l3-20261228023415-90707771`，上一个槽位为 `slot-cli-20261228022653-l3-20261228022751-a2b0dc44`，更新前基线为 `slot-cli-20261228012938-l3-20261228013057-26855917`。若出现崩溃、错误音轨或跨会话停止，停止新分派，排空后在自更新界面核对目标槽位再回滚，检查健康和静态资源。上一个槽位缺少代理初始化段修复。S8 原 APK 临时备份在执行环境的 `/tmp/mobiletool-backup.1Duf8Y.apk`，回退前核对设备与签名，覆盖安装后重新启动插件并检查健康、播放及释放。未做破坏性回退演练。

远端构建使用隔离源码快照，避免混入其他开发改动。仅在构建副本中固定 Go 历史审计测试文件的修改时间，消除日期导致的排序差异。完整 .NET 单测项目受 RemoteHostDownloadAuthTests.cs 引用缺失的 DownloadFile 阻断，排除该文件后定向运行代理测试。以上结果不能作为原工作树全量绿灯。
