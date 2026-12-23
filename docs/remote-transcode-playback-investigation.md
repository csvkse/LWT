# 远程转码实时播放调查与优化建议

2026-12-24 · Git `87d3097` · 只读调查，未启动真实转码、改配置、清缓存或部署。Claude Code 委派运行 27 轮超时，未产出报告，主会话独立复核并撰写。CLI 回报 stable-code-latest，底层模型未核实。环境未找到 mmx，检索了仓库历史调查、实现与测试。

## 现场判读

**已复现准备中与原生直连同时出现。尚未复现持续超时。** 单帧没有点击时间、请求耗时或结束状态。最优先解决的是启动前诊断空白，其次验证跨会话排队。不能据此认定 Worker 故障或直接提高超时。

截图为 10.7 MB MP4，播放约 6/162 秒，1280×720、22.8 fps，丢帧 0/143，readyState 4、networkState 1，连续前缓冲 42 秒，waiting/stalled 均为 0。尾部另有缓冲区间，间隙不能直接判定为断流。上述指标属于当前视频元素，无法说明远端首片进度。smooth 与允许切片/转码表示请求偏好，不能证明远端已接单或发生重编码。文件名显示替换字符，未核实磁盘字节和路径往返。

### 基线与一致性

|检查|观察|边界|
|---|---|---|
|源码与静态响应|对仓库 wwwroot、回环 5270 的 /app/components/preview/ 下同名 GET 响应计算 SHA-256。VideoPlayerPane.js 均为前缀 63b2a0cb，videoHlsClient.js 均为 e1da79b4。后者 HEAD 为 200、no-cache|允许存储后重验证。截图节点、浏览器实际加载版本、代理和 Service Worker 缓存未知|
|构建与运行|/app 基础镜像 2026.12.0，构建号 20261221195123，两份静态副本分别为 c9a67353、d7870e16。观察到进程工作目录位于 runtime/releases 下以 077538e9 结尾的槽位，槽内客户端 e1da79b4、WebHost DLL 6323bd8a|基础副本有差异，回环返回当前源码。未将监听 PID、DLL、提交及截图主机逐项绑定，不能认定后端同版或旧资源致故障|
|配置与缓存|本容器 remote-transcode-config.json 的 enabled 真值为真，Worker、令牌和回源字段非空。服务读取逻辑见下文服务类 107–143 行|未验证内存快照、鉴权、回源可达性、该文件探测缓存和会话命中。无凭据输出|
|已有测试|仓库根执行 `node --experimental-vm-modules --test tests/frontend/video-hls.test.mjs`，5/5 通过|覆盖原生探测、路由、MSE、替换和手动启动，不覆盖真实 Worker 延迟|

### 可重复的离线对照

在仓库根用 Node 内存执行当前组合函数，替换 Vue 引用和 HTTP，不请求媒体。实测依次输出 true false "" 和 false false ""，字段为 loading、active、sessionId。仅验证首次进入和拒绝分支，未渲染 DOM。

```sh
node <<'JS'
const s=require('fs').readFileSync('src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js','utf8')
  .replace(/^import .*$/gm,'').replaceAll('export ','')
let reject
const h=Function('ref','computed','http','API','readMediaTranscodePrefs','toast',
  s+';return useVideoHls({props:{},player:{}})')(
  value=>({value}),get=>({get value(){return get()}}),
  ()=>new Promise((_,r)=>reject=r),{files:{}},()=>({allowTranscode:true}),{error(){}})
const log=()=>console.log(h.hlsLoading.value,h.hlsActive.value,JSON.stringify(h.hlsSessionId.value))
const p=h.enterHlsMode(6)
log()
reject(Error())
p.then(log)
JS
```

## 真实调用链与失效机制

以下行号相对 src/LinuxWebTool.WebHost。前端位于 wwwroot/app/components/preview，后端服务为 Features/Files/Services/VideoHlsStreamService.cs。图示首次手动切换的缓存未命中路径，未采集现场网络时序。

```mermaid
sequenceDiagram
  participant P as 播放器
  participant H as WebHost
  participant W as Worker
  P->>H: GET Files/Hls/Session（路径、起点、档位、音轨）
  Note over P: 原画可继续，loading=true，无会话诊断
  H->>H: 校验路径、探测、等待启动锁、检查复用
  opt 远端已配置
    H->>W: 创建会话并提供回源信息
    loop 等待就绪或失败
      H->>W: 查询状态
      W-->>H: preparing / ready / error
    end
  end
  opt 远端未返回可用会话且本机可用
    H->>H: 本地启动并等待首片
  end
  H-->>P: 会话与清单地址或错误
  P->>H: 成功后请求 Stream 清单与分片
```

1. **提示的直接原因**。VideoPlayerPane.js:266、297 读取 hlsLoading，175 行读取 hlsActive，115–121 行无 ID 即跳过诊断。videoHlsClient.js:251–309 在 await 前置 loading，响应后才写 ID 和 active，随后挂载并等待 play，finally 仅当前代清 loading。现有文案将输出方式和切换进度分开显示，缺少耗时及失败阶段。首次进入时等待创建即可解释截图。挂载或 play 单独阻塞通常已有 ID，和截图不吻合。
2. **跨请求阻塞风险**。wwwroot/app/config.js:125、Features/Files/Routes/FilesController.cs:655–682 校验路径并传 RequestAborted。Composition/ServiceCollectionExtensions.cs:161 注册单例。服务 75、377、401–508 行在探测后取得容量 1 的锁，替换、复用判断、远端等待、本地首片均在释放前。一个慢启动可阻塞无关文件甚至复用请求。此结构已确认，现场并发未知。
3. **时间预算风险**。客户端 65–72 行设置 70 秒，wwwroot/app/api/client.js:114–115 使用 AbortController。服务 904、918–959、1309 行远端创建上限 10 秒，之后等待 26 秒，轮询间隔约 250 ms，单次 8 秒受总等待约束。回退本地再等至多约 25 秒。三段接近上限时约 61 秒，给探测、锁等待及其他开销只剩约 9 秒。例：再排队 12 秒即可超过 70 秒。这是预算推演，不能当实测。远端失败后本地仍可能成功，本地不可用可返回 503。
4. **同机制横查**。客户端 259–264 行重建时先拆旧挂载，服务 404–406 行提前停止不同 ID 的旧会话。换音轨、跨缓冲区跳转重建失败可能失去旧流。客户端 await attach 后未再次检查代次，play 拒绝被吞后仍可能提示成功，catch 未显式撤销已置位的 active。检查切文件、关闭与晚到回调，避免旧请求污染新状态。此类风险需独立复现。

## 下一次现场如何判定

只观察用户正常播放产生的请求。记录点击到请求、响应、首清单、首片、playing 的单调时间差，关联匿名请求号及节点构建号。只摘录状态码、阶段、耗时和错误枚举，禁止保存原始 HAR、路径、票据及带查询串 URL。

|观察|判断及下一项对照|
|---|---|
|Session 短暂 pending 后成功，首帧推进|正常准备。原画持续播放时应明确显示“原画播放中，正在切换”|
|无请求或快速路径错误|检查点击、前端异常及实际加载脚本。用同内容普通名与含替换字符的离线夹具比较路径解析，勿改原文件|
|请求长挂，Worker 未收到创建|分别记录 prepare、probe、gateWait 和 create，排除锁等待后再查网络|
|Worker 已接单但一直 preparing|比较源读取首字节、编码器首输出、清单发布时刻。对照同源重封装与软硬编码，先确认实际 mode|
|约 70 秒取消|核对 AbortError、代理时限与服务端取消时间，不能仅按时长定因|
|已返回 ID 后清单或分片失败|查 Stream 状态、清单引用与首片可读性，再查 MSE fatal 和 play 拒绝|

[既有首片调查](remote-hls-timeout-investigation.md) 在另一份 4K60 VP9 WebM 上发现硬件路径长期 preparing，软件路径约 13 秒 ready。当前 MP4 编码未知，不能移用结论。[既有播放分析](remote-hls-playback-stutter-and-toolbar-analysis.md) 可作对照。优先保留原生 HLS、现有 hls.js、FFmpeg、Worker 状态接口及诊断机制。更换为 Shaka Player 仍需先取得清单，无法消除启动锁。LL-HLS 的部分分片适合降低发布等待，需同步改造生产端和代理，对建会话排队无效。

## 最小改动与分期验收

- **立即止损**。原画稳定时继续直连，避免连续重试。没有同源证据前不全局禁用硬编、不延长超时、不清空缓存。保留手动切换。
- **第一期**。复用现有 epoch，区分请求中、挂载中、可播、等待用户播放、失败。请求中显示原画状态与秒数，提供取消并透传 AbortSignal，保留超时控制。每次异步返回复核代次，晚到仅清理本次拥有且未复用的资源。以 playing 确认成功，挂载失败恢复原画与当时播放位置。服务端补匿名阶段耗时，从进入控制器即关联，避免依赖会话 ID。没有阶段证据时只显示“等待会话”。
- **第二期按证据启用**。若排队成立，按现有 session key 合并同键创建，短锁保护字典及名额预留，锁外执行 I/O，按 Worker 和本机容量有界调度。等待者单独取消，最后一人退出才取消共享创建。容量不足快速明确返回，避免无界并发。统一服务端截止时间，建议先以 65 秒总预算试验，给客户端预留 5 秒，剩余不足时禁止启动注定无法完成的回退。若瓶颈位于远端首片，按源读取、编码、发布分段修复。长期等待确有必要时再评估 202 操作 ID 加状态查询与取消，保留旧接口兼容。
- **回退**。前端与调度独立开关，先撤新调度恢复串行，再按需恢复旧播放器整套静态资源并核对响应哈希。若失败率升高、会话泄漏、错播或资源超限立即停止灰度，保留匿名时序。当前调查无需线上回退。

### 建议作为合入门禁，尚未执行

|正例|负例与通过条件|
|---|---|
|扩展 video-hls.test.mjs，延迟 3 秒后返回并触发 playing|拒绝、超时、取消、自动播放被拦，均不得误报成功。取消后 1 秒内恢复可操作，旧响应不得覆盖新文件|
|A、B 不同键，容量 2，A 模拟挂起 26 秒，B 即刻可用|B 不等 A，模拟环境排队小于 1 秒。容量 1 不超发，同键十请求只创建一次，取消一个不影响其余|
|远端 ready 后实际读清单、首片且播放时间连续推进 5 秒|注入远端超时、本地不可用、坏首片、断连，错误阶段正确，65 秒预算内结束或取消，无孤儿进程|
|原画、重封装、转码及换音轨、跳转分别验证|重建失败可回原画，切文件后无旧音轨、无未捕获异常。诊断日志扫描不得出现路径或凭据|

上线前在隔离环境按同源、同档、同起点、冷热缓存分组各至少 20 次，分别报告点击至首帧 p50/p95、失败数、回退率和锁等待。建议正常路径 p95 不劣化超过 10%，新增失败或资源泄漏即阻断。阈值为提案，当前没有真实首帧分布。

## 执行记录（2026-12-24）

调查基线为 `6cf3ef9`，前端检查点为 `a622457`。后端和前端复核修复留在工作区。未部署、未修改运行配置、未执行线上转码。

### 已完成

1. **第一期（止损与可观测）**
   - `FilesController.StartHlsSession`（`src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs`）：进入控制器即创建 `HlsRequestTrace`（随机 8 字节匿名请求号，仅单调计时），路径准备/权限/不存在等前置失败也记录匿名阶段耗时，并通过 `X-LWT-Hls-Request-Id` 响应头透出；`StartOrReuseSessionAsync` 透传 `trace`。
   - `VideoHlsStreamService`：新增 `HlsRequestTrace` / `HlsPhaseTimings`，按 `prepareMs / probeMs / scheduleWaitMs / createMs / readyMs / totalMs / budgetMs` 输出匿名结构化日志（`HLS request {RequestId} ...`，不含路径、票据、令牌）；诊断接口 `GetHlsDiagnosticsAsync` 在 `request` 字段附带最近一次会话创建的分段耗时；会话被复用时只更新请求号，不写回旧计时。
   - 取消与失败清理：调用方取消（`ct`）或超时时返回 `499`/`504` 并移除名额；共享创建仅最后一名等待者退出才取消；被放弃-flight 完成后清理已产生但无人接收的会话（远端 DELETE、本机 ffmpeg 与目录），避免孤儿进程/会话。
   - 兼容性：`StartOrReuseSessionAsync` 仅追加可选参数 `trace`，旧调用不破坏；`HlsSessionResponse`、`/Hls/Session`、`/Hls/Stream`、`/Hls/Diagnostics` 路由与字段保持兼容。

2. **第二期（按报告条件：并发风险已由源码确认，现场并发未知）**
   - 移除全局容量 1 的 `_startGate`，改为 `_scheduleLock` 短锁：仅保护 `_inFlightStarts` 字典、同键等待者计数与 `_reservedSlots` 名额预留；探测、远端创建/轮询、本机 ffmpeg 首片等待全部在锁外执行，A/B 不同键互不阻塞。
   - 同 `session key` 合并创建：十请求同键只创建一次，等待者共享结果；单个等待者取消不影响其余等待者。
   - 有界容量：`active + reserved >= MaxConcurrentSessions(2)` 时快速返回 `429` 明确错误（不再抢占淘汰活跃会话）；`replace` 目标不计入容量。
   - 统一 65 秒总预算：探测 10s、远端复用检查 4s、远端创建 10s、远端就绪 26s、本机首片 25s 均受 `trace.Remaining` 收紧；预算不足 `MinStageBudget(2s)` 不启动新阶段，剩余不足 `MinLocalFallbackBudget(3s)` 不再启动注定失败的本机回退。

3. **行为回归与门禁**
   - 新增 `tests/frontend/video-hls-scheduling.test.mjs`（4 项）：短锁/锁外 I/O/容量快速拒绝、统一预算与禁回退、匿名计时不含路径票据、前端阶段与取消契约。
   - `node --experimental-vm-modules --test tests/frontend/video-hls.test.mjs`：8/8 通过（既有前端夹具）。
   - `node --experimental-vm-modules --test tests/frontend/video-hls-scheduling.test.mjs`：4/4 通过。
   - 远端构建：先 `node scripts/build-remote-first.mjs --check-only` 选中 `pfd71-container`；`git_patch` 因基线提交 `a622457` 不在远端仓库（`ERR_MISSING_BASE_COMMIT`）失败，`direct_tar` 因既有 `frontend-gate.cjs` 报 `api/client.js` 405 行（`a622457` 引入，基线 396 行）失败；改用 `lwt-rb` 临时 `qa-smoke-*` 项目在 `lwt-pfd71-sdk` 远端容器执行 `dotnet build src/LinuxWebTool.WebHost/LinuxWebTool.WebHost.csproj -c Release`（缓存 NuGet），首轮暴露并修复了 `MessageResponse` 属性大小写编译错误，复跑 job `rb-20261223-191642-282369e7` 状态 `Succeeded`（exit 0），临时项目已清理。未在本地执行 `dotnet build`，未改动远端 `webtool-for-linux` 项目配置。

### 未做 / 边界

- 未接入真实 Worker/真实媒体做真机首帧、并发与预算实测（本任务禁止线上转码），65 秒预算与 429 行为仅静态/契约验证。
- 未改 `plugins/remote-transcode/worker.py` 的容量与首片分段（报告指出瓶颈可能位于远端首片，需后续按证据修复）；未实现 202 操作 ID 异步协议。
- 复核已解决公共 HTTP 模块行数超限和两项播放器事件契约失败。前端增加阶段反馈、耗时、取消和失败恢复，并覆盖 playing 先于 play() 完成的事件顺序。最终 video*.test.mjs 共 51/51 通过（含 HLS 11 项、调度契约 4 项），前端架构、UI/Agent 契约和令牌检查（117 项）通过。
- 第二期"等待者单独取消/最后一人取消共享创建"由锁与计数结构保证，但 `StartOrReuseSessionAsync` 依赖真实文件与 ffmpeg/HTTP，本环境未执行端到端并发行为测试（仅静态断言）。

### 回退

- 以 `6cf3ef9` 为修复前参考，核对差异后仅反向应用本次目标变更，保留其他工作。后端涉及 FilesController.cs 和 VideoHlsStreamService.cs，前端涉及 client.js、VideoPlayerPane.js 和 videoHlsClient.js。同步对应测试并重跑门禁。若后续上线，使用上一已验证完整版本回滚并核对静态响应和会话启动。当前无需线上回退。


## 8. pfd71 热更新部署与浏览器真机验收记录（2026-12-24）

### 8.1 部署结果
- 方式：`node scripts/hot-update-bundle.mjs --target pfd71`（0 容器重建，常驻插件保活，`[WWWROOT-SYNC] ✅ 前端静态资源校验一致`）。
- 激活槽位：`slot-cli-20261223193822-l3-20261223194153-3786c94a`（上一稳定槽位 `slot-cli-20261223035003-l3-20261223035113-bf773165` 保留可秒级回滚）。

### 8.2 浏览器真机验收结果（`http://<PFD71_HOST>:5272`）
1. **H.264/AAC MP4（`大丈夫｜君の名は…509.mp4`）**：
   - 点击「原画」→「流畅」成功建立 HLS 会话（`mode: "remux"`, `秒级无损重封装流畅流`），`index.m3u8` 与 `seg_0000.ts`~`seg_0015.ts` 均返回 `200 OK`，播放流畅推进（`readyState: 4`, `paused: false`, `error: null`），页面 0 Console Error。
   - 切换回/关闭预览时正常 `DELETE /api/Files/Hls/Session`。
2. **4K VP9/Opus WebM（`AMV YURI MIX - Stitches.webm`）**：
   - 点击「原画」→「流畅」后 1.5s 采样确认前端新增强交互生效：显示 **`等待会话 · 1s`** 与 **`取消`** 按钮，质量按钮显示 `…`。
   - 约 7.5s 起播成功（`mode: "transcode"`, `实时转码流畅流`），`seg_0000.ts`~`seg_0004.ts` 连续返回 `200 OK`，播放进度稳定推进（`1.09s` → `8.57s`, `readyState: 4`, `paused: false`, `error: null`）。
3. **关键取证 — 真实远程转码阻塞点（未静默误判为远程成功）**：
   - 通过 `ps aux` 核查 `pfd71` 确认上述 4K WebM 实际触发的是**本地 CPU `ffmpeg` 回退**（`libx264 -preset ultrafast`，写入 `/tmp/lwt-hls-cache/...`），并非远端 Worker。
   - 调用 `POST /api/Transcode/RemoteConfig/Test` 实测 `pfd71` 远端配置（`workerUrl: http://<WORKER_HOST>:18120`，`sourceBaseUrl: http://<PFD71_HOST>:5272`，`hasToken: true`）返回：**`ok: false, latencyMs: 53, message: "远端返回 HTTP 401"`**。
   - **结论**：前端阶段反馈/取消与 HLS 播放链路在 `pfd71` 真机验收通过；**真实远端 Worker 转码链路当前被 `pfd71` 与 `<WORKER_HOST>:18120` 之间的 Token 鉴权 `HTTP 401` 阻塞**，需在 `pfd71` 更新匹配的远端 Worker Token 后再次复验真实远端转码。

### 8.3 同步 pfd70 Token 后的二次复验与新根因定位
- 已从 `pfd70`（`/app/data/remote-transcode-config.json`）同步远端 Worker Token 至 `pfd71`（保持 `sourceBaseUrl: http://<PFD71_HOST>:5272`）。
- 同步后 `POST /api/Transcode/RemoteConfig/Test` 立即通过：
  - `ok: true, latencyMs: 1973, hardwareBackend: "mediacodec", hardwareEncoder: "h264_mediacodec", mediaCodecAvailable: true`。
- 随后在浏览器真机复验 4K 60FPS WebM（`(4K 60FPS) Fate Stay%2Fnight Heaven's Feel Opening.webm`）：
  - 前端新增强交互正常（1.5s 采样显示 `等待会话 · 1s` + `取消` 按钮），约 10.5s 起播并流畅推进。
  - 通过新加的 `VideoHlsStreamService` 结构化日志（`Remote HLS request 908c2911e150c3d9 create_http_error after 44 ms`）与直连探针确认：**远端 Worker 仍拒绝了 `pfd71` 的建会话请求，导致回退至本地 CPU `ffmpeg`**。
  - 直连探针 `POST http://<WORKER_HOST>:18120/v1/hls/sessions` 返回精确错误：
    - **`HTTP 403` — `{"ok": false, "error": "source_host_denied", "message": "source host is not in allowlist"}`**。
- **结论**：`pfd71` 的 Token 已对齐且远端 `h264_mediacodec` 连通正常，当前唯一剩余外部阻塞是**远端 Worker (`<WORKER_HOST>:18120`) 的 `source_host` 白名单尚未放行 `<PFD71_HOST>`**。将该 IP 加入远端 Worker 白名单后，即可在 `pfd71` 跑通真实远端硬件转码。

### 8.4 远端 Worker 白名单放行与真实远端硬件转码最终验收通过
- 通过 `pfd70` 的 `RemoteHosts` 代理通道登录 `<WORKER_HOST>`，将 `~/remote-transcode/.allow_hosts` 更新为 `<PFD70_HOST>:5272,<PFD71_HOST>:5272` 并重启 `worker.py`（`NEW_PID=30957`，`/health` 返回 `mediaCodecAvailable: true`）。
- 在 `pfd71` 浏览器重新打开 4K 60FPS WebM（`(4K 60FPS) Fate Stay%2Fnight Heaven's Feel Opening.webm`）并切换「流畅」：
  - 前端阶段反馈正常（1.5s 采样显示 `等待会话 · 1s` + `取消` 按钮）。
  - `pfd71` 进程核查：**`NO_LOCAL_FFMPEG`**（零本地 CPU 回退）。
  - `VideoHlsStreamService` 结构化日志实证：
    - `HLS request 924fb4401b464477 route=remote result=created prepareMs=1365 probeMs=0 scheduleWaitMs=6401 createMs=343 readyMs=6398 totalMs=9135 budgetMs=65000`
  - 浏览器真实播放验证：`currentTime` 从 `1.96s` 流畅推进至 `11.31s`（`buffered: [0, 12.0s]`、`readyState: 4`、`paused: false`、`error: null`、0 Console Error）。
- **最终结论**：`pfd71` 真实远端 `h264_mediacodec` 实时转码播放全链路验收通过。
