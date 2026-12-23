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
