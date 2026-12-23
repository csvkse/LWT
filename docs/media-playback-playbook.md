# 媒体播放故障排查与热更新工程指导经验书

> 面向后续开发与运维 Agent。本文沉淀本轮媒体转码、诊断、热更新、浏览器验收与 12 项共性根因门禁（`6a97f748..675276ef`，基线 `2a10af5`，含取消自动切换流畅播放与小高度诊断面板防溢出增量）中的可复用方法。
> 面向使用者的功能说明、格式策略与验收记录见 [`media-format-routing.md`](./media-format-routing.md)，两份文档不重复。
> 凭据、票据、节点域名为敏感信息，本文示例统一使用占位符。

---

## 1. 分析与处理流程

### 1.1 标准决策流（首片超时 / 播放异常）

```
首片超时 或 页面播放异常
        ↓
[0] 确认现象边界：原画直连是否正常？仅 HLS 失败还是全部失败？本机兜底是否触发？
        ↓
[1] 前端层（第一个可疑点，先查浏览器）
    · DevTools Console/Network：0 error？是否存在 /app/vendor/hls.min.js 404？
    · 播放诊断面板：route / formatRoute / node / fallbackReason / cooldownSeconds / attempts
    · 检查 canPlayType / MSE 走的是 hls.js 还是 native，是否存在旧 session/旧分片请求
        ↓
[2] WebHost 层（C#，排查凭据、会话状态机与回退触发）
    · 会话创建/轮询/首片/跳转耗时日志；是否出现 ready_timeout / poll_timeout / worker_failed
    · 是否已回退本机（远端转本机）或返回 stale 快照
    · AOT：JsonSerializer 是否携带源生成上下文；Minimal API 是否非法 [FromBody] JsonNode
        ↓
[3] Worker 层（remote-transcode / S8 Python）
    · /v1/capabilities（hardware / decoderDetails / filterSupport）
    · 会话创建返回的 decoder/encoder，progress、attempts、fallbackReason、cooldownSeconds
    · stderr 分类是否只有告警（MediaCodec 告警 ≠ 已降级）；首片是否发布、关键帧是否独立可解
        ↓
[4] 远端热更新（改完代码后按变更范围选最小通道）
    · 前端资源 → 全量 wwwroot 同步 / FrontendOnly
    · Worker 代码 → remote-transcode 插件热更新（原子 inode 替换 + 重启）
    · C# 主程序 → pfd70 HotBundle（`node scripts/hot-update-bundle.mjs --target pfd70`，0 容器重建）
        ↓
[5] 浏览器真机验收（部署后必须经过已部署 WebHost + 浏览器）
    · 首片耗时、跳转耗时、60s 连续播放掉帧率、0 console error、0 404
    · 远端在线 / 远端不可用 / 本机兜底 三条路径分别验证
```

### 1.2 三层诊断判定矩阵

| 观测信号 | 所属层 | 判定 | 下一步 |
|---|---|---|---|
| `hls.min.js` 404 或 Console error | 前端/静态资源 | 热更拷贝不完整或 base 路径失配 | 用 `check-wwwroot-sync.mjs` 核对；不得局部同步 |
| `canPlayType==='maybe'` 走 native | 前端能力探测 | MSE/hls.js 被绕过，Chromium 无法播放 | 见 §2.2，native 仅接受 `probably` |
| `startPosition` 未设 0 / 从尾部起播 | 前端 + Worker | 播放头落到直播边缘，首片即旧片 | 显式 `startPosition: 0` + `liveSyncDurationCount >= 3`；Worker 按 start 切片 |
| 重建/切轨后旧分片 404、计时残留 | 前端生命周期 | 未 teardown 旧加载器 / 未清跳转计时 / epoch 未判 | 先 `destroyHlsAttachment()` 并清 session 再 `startHlsSession()` |
| `ready_timeout` / 持续 preparing 无首片 | Worker 编码路径 | 硬解路径无输出但进程存活，未主动换路径 | 看 progress 无进展时间；检查冷却与回退 |
| `fallbackReason` 非空且 `route=remote` | Worker 内部降级 | 首选路径失败，已换编码器/解码器 | 查 `attempts` 与 `cooldownSeconds`，勿单凭 MediaCodec 告警判断 |
| `route=local` + `fallbackReason` 为 host reason | WebHost 回退 | 创建/轮询/首片总预算耗尽或 HDR 滤镜缺失 | 查主机剩余预算、回调地址、Worker 负载 |
| `stale=true` | WebHost 诊断 | 当前查询失败，展示创建时快照 | 恢复连接后再判断实时速度 |
| 无 `fallbackReason` 但进度停滞 | Worker/输入 | 输入读取或网络阻塞（如 WebM 跳转读取告警） | 核对跳转宽限与输入错误分类（输入/网络错误不记冷却） |
| AOT 启动崩溃或静默失败 | WebHost/插件契约 | 反射 JSON 或缺上下文 / manifest 占位符拼写错误 | 用静态门禁 `RT-NO-REFLECTION-JSON`、`RT-PLUGIN-MANIFEST-PLACEHOLDER` 拦截 |
| 原画刚出问题就自动起 HLS 会话、硬件被无谓占用 | 前端触发策略 | `unsupported`/`mediaFailed` 或 `watch` 自动调用 `enterHlsMode()`，或历史配置 `autoFallbackOnStall=true` 复活 | 见 §2.5；门禁 `RT-HLS-MANUAL-ONLY` |
| 矮屏/嵌入式播放器诊断浮层撑出画面、按钮被遮挡 | 前端 CSS 布局 | 诊断面板未用纵向 Flex + 相对父容器 `max-height`，文本区缺 `min-height: 0` | 见 §2.6；门禁 `RT-VP-DIAG-HEIGHT-GUARD` |

### 1.3 验证节奏

1. 每修改一个层次，先跑对应静态/单测门禁（见 §3），再部署。
2. 远端热更新后**必须**经过部署后的 WebHost 与真实浏览器，不能以 Worker 临时目录实测代替浏览器首帧。
3. 跳转前后各至少三次、冷热分开；记录实际节点、首片可下载与独立解码、浏览器首帧与 60s 连续播放掉帧。

---

## 2. 经验技巧

### 2.1 硬件转码探测、失败路径冷却与封装衔接

- **探测**：能力来自 Worker `/v1/capabilities` 的 `decoderDetails`、`filterSupport`、`hardware`，硬解候选必须运行时验证；hardware 上报只表示命令选择，不等于芯片已出帧。
- **无进展回收**：以"无进展时间 + 主机剩余预算"决定终止与重试，而非固定延长 26 秒。首片无进展约 6s、跳转首帧前约 18s，仍有备选时每轮分别最多 10s/21s；剩余不足 4s 停止尝试、清理残片并通知主机回退。首轮直接读取会话解码器（避免旧实现先构造命令后填字段导致快照失真）。
- **失败路径冷却**：按 源编码+尺寸+帧率+预设+解码编码 组合跳过失败路径 120s（每 Worker 最多 128 项，重启重置）；已识别的输入/网络错误**不**计入冷却。
- **MediaCodec + HLS 关键帧衔接**：`h264_mediacodec` 输出 MPEG-TS 时可能编码推进但清单不发布（编码器输出与 HLS 关键帧判定衔接问题）。解法：仅 HLS 的 mediacodec 输出经匿名管道送第二个 FFmpeg 重新封装（stream copy，不二次编码）；暂停控制生产进程，取消清理两个进程组。
- **HDR**：PQ/HLG 组合 `zscale + Hable tonemap` 转 BT.709；缺滤镜时 Worker 拒绝该路径（`hdr_filters_missing`）交本机。Main10 SDR 转 8-bit `yuv420p`。
- **超时换算**：FFmpeg 网络读写超时需换算为微秒；命令输出要持续消费 `-progress` stdout 并独立排空 stderr，只保留脱敏错误分类，严禁记录带票据 URL。

### 2.2 HLS/MSE 播放控制（Chromium）

- **`canPlayType('maybe')` 陷阱**：Chromium 对 HLS MIME 可能返回 `'maybe'`，若直接据此走 native 会绕过 MSE/hls.js，导致无法播放。规则：仅 `probably` 视为确定原生支持；`maybe` 必须结合 `MediaSource.isTypeSupported`/`Hls.isSupported` 判断，不支持时显式抛 "MSE 不可用" 错误，不得构造 Hls 实例。
- **起播参数**：hls.js 显式 `startPosition: 0`、`liveSyncDurationCount >= 3`、`liveMaxLatencyDurationCount: Infinity`、`lowLatencyMode: false`；配套 Worker 声明 `-hls_playlist_type event`，并在 `start > 0` 时于输入前 `-ss` 切片，使清单 0s 对应请求起点，避免落到直播尾部或非关键帧。
- **会话重建前 teardown**：`enterHlsMode()` 中若存在 `prevSession`，先 `destroyHlsAttachment()` 并清空 `hlsSessionId`，再 `startHlsSession()`；用递增 `hlsEpoch` 丢弃过期响应（epoch 失配时 `stopHlsSession` 并 return，挂载前再校验一次）。
- **跳转计时防残留**：`markSeekStart()` 先置 `hlsSeekMs = null` 再记时间；`exitHlsMode()` 复位 `hlsSeekStartedAt` 与 `hlsSeekMs` 并销毁附件；`onPaneProgressUp()` 中先 `markSeekStart()` 再 `enterHlsMode()`。
- **切轨**：`setAudioIndex()` 按当前进度（`effectiveDisplayTime`）重建 HLS 会话；字幕独立于视频，跨片按时间偏移重算，跳转后移除过期字幕。
- **仅手动触发**：`enterHlsMode()` 只能由用户点击「流畅播放 (HLS)」/切轨/卡顿横幅按钮/显式重载调用；移除 `unsupported`/`mediaFailed` 的自动调用与 `autoHlsTried`，`autoFallbackOnStall` 在默认值与 `normalizeMediaTranscodePrefs()` 中恒归一化为 `false`（保留字段兼容历史本地持久化）。

### 2.3 热更新产物路径核验

- **全量拷贝红线**：HotBundle 始终全量递归拷贝 `src/LinuxWebTool.WebHost/wwwroot`（含 `vendor/`、组件、`design-system`），禁止 tar 局部文件——否则旧 CSS/JS 被带进产物造成静默回退。
- **运行时路径分叉**：launcher 激活后文件位于槽位路径 `/app/data/runtime/current/wwwroot`，而非镜像内 `bin/wwwroot`（或旧 `/app/wwwroot`）。更新后同时核对：
  1. 容器内真实运行路径（`runtime/current` 下的 `wwwroot` 与 `bin`）SHA256；
  2. 外部 HTTP `app/index.html`、`app/config.js`、`vendor/hls.min.js` 等与本地一致（`node scripts/check-wwwroot-sync.mjs --url http://<node>:5272`）；
  3. 目标容器 `launcherActive=true`，否则 HotBundle 会拒绝执行。
- **插件热更新**：容器卷内 `cp → chmod +x → mv -f` 原子替换，避免 `Text file busy`，再经插件平台 `POST /api/Plugins/<id>/Restart` 重拉。

### 2.4 浏览器真机验收核心观测指标

| 指标 | 采集方式 | 达标/判定 |
|---|---|---|
| 首片耗时 | 浏览器发起播放 → `playing`/首帧；诊断面板首片时间按当前 FFmpeg 路径计，不含全部排队和网络耗时 | 参考目标首屏 < 6s；同时看 Worker `readyMs`/`firstFrameMs`（后者可能晚于 ready，非浏览器首帧） |
| 跳转耗时 | 进度条操作 → `seeked`/播放事件（`hlsSeekMs`） | 记录冷热、远端/本机分别统计；S8 实测约 16.6s，仍高于首片目标时需说明 |
| 60s 连续播放掉帧率 | 浏览器 `getVideoPlaybackQuality()`（dropped/total）或 rAF 统计，连续 60s | 无持续卡顿；同时确认分片按 4s 节奏正常推进（S8 供片 15/15，末次 1.26x） |
| Console error | `pageerror` 与 console 监听 | **0 error** |
| 网络失败 | HLS 清单/分片请求 + 静态资源 | **0 个 404**（尤其 `vendor/hls.min.js` 与旧 session 分片） |

- 验收需覆盖三路径：远端在线、远端不可用（触发本机兜底）、本机直放；同时验证切轨前后时间位置、字幕同步、关闭诊断后停止轮询、剪贴板脱敏、移动端滚动。
- 诊断面板轮询：打开约每 2.5s 查询一次，关闭即停；复制按钮含扩展诊断并脱敏。

### 2.5 小高度容器内浮层诊断面板约束

- **症状**：矮屏或嵌入式播放器（如 480px 高容器）打开诊断面板后文字溢出浮层、盖住控制条或页面出现双滚动条。
- **共性根因**：`max-height` 仅用 `vh` 不感知播放器自身高度；面板非 Flex 容器或子文本区未设 `min-height: 0`，Flex 子项默认 `min-height: auto` 拒绝收缩；无矮屏媒体查询。
- **通用解法**：`.lwt-vp-diag-panel` 用 `display: flex; flex-direction: column; overflow: hidden` + `max-height: min(60vh, calc(100% - ...))`（相对父容器约束）；`.lwt-vp-diag-text` 用 `flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y`；补 `@media (max-height: 520px)` 收紧间距与上限。
- **对比与复用**：与 Video.js / Plyr / Jellyfin Web 浮层控制面板的「容器内绝对定位 + 纵向 Flex + 文本区独立滚动 + 矮屏媒体查询」一致，复用现有 CSS 变量与 design-system 令牌，不引入 UI 库。

---

## 3. 通用脚本与命令模板

优先复用现有基础设施，不造冗余工具。

### 3.1 现有脚本清单

| 脚本 | 职责 |
|---|---|
| `scripts/verify-media-playback.mjs` | 媒体播放总验证入口：依次运行 `check-remote-transcode-gates.mjs`、前端 `video-hls/media-diagnostics` 测试、`plugins/remote-transcode/tests`（`LWT_MEDIA_STRICT=1`） |
| `scripts/check-remote-transcode-gates.mjs` | 12 项共性根因静态门禁（零依赖，含 `RT-HLS-MANUAL-ONLY`、`RT-VP-DIAG-HEIGHT-GUARD`），可独立跑 |
| `scripts/hot-update-bundle.mjs` | Dev/ProdForDev 免重建热更（`--target pfd70`，全量拷贝 wwwroot，`detachPlugins: true` 保活） |
| `scripts/check-wwwroot-sync.mjs` | wwwroot 全量 SHA256 一致性校验（本地目录或 `--url`） |
| `scripts/deploy-remote.ps1` / `scripts/accept-live.ps1` | 部署、插件热更新与声明式在线验收（用例见 `scripts/acceptance-cases.json`） |
| `.githooks/security-gate.cjs` | 提交凭据熵检测 |

### 3.2 可复用命令模板

```bash
# 1) 本地静态门禁 + 单元测试 + Worker 集成测试（需要 Node/Python3/FFmpeg/FFprobe）
node scripts/check-remote-transcode-gates.mjs
node --experimental-vm-modules --test tests/frontend/video-hls.test.mjs tests/frontend/media-diagnostics.test.mjs
python3 -B -m unittest discover -v -s plugins/remote-transcode/tests
# 或一次性：
LWT_MEDIA_STRICT=1 node scripts/verify-media-playback.mjs

# 2) pfd70 热更新（主程序 + 常驻插件保活，0 容器重建；空闲窗用 --policy WhenIdle）
node scripts/hot-update-bundle.mjs --target pfd70
node scripts/hot-update-bundle.mjs --target pfd71 --policy WhenIdle

# 3) 插件单独热更新（remote-transcode 变更，5–8s，0 容器停机）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin remote-transcode

# 4) 静态资源一致性核验（防局部同步漂移）
node scripts/check-wwwroot-sync.mjs --url http://<NODE>:5272

# 5) 诊断/Worker 真机探针（占位符，勿带票据）
curl -s http://127.0.0.1:<WORKER_PORT>/v1/capabilities
curl -s http://127.0.0.1:<WORKER_PORT>/v1/hls/session/<SESSION_ID>/status
# 容器内运行路径核对
docker exec <CONTAINER> ls -l /app/data/runtime/current/wwwroot /app/data/runtime/current/bin/wwwroot 2>/dev/null
```

> 在不允许本地构建的门禁下，勿直接 `dotnet build`；远端热更优先走 `hot-update-bundle.mjs`。禁止从容器内重启自身容器（自宿主防自杀门禁）。

---

## 4. 典型问题与解法（按共性根因归类）

### ① 远程硬件转码首片阻塞 / 静默降级与诊断失真

- **症状**：远端 HLS 长期 preparing、首片超时后转本机；快照里 decoder/encoder 看似用了硬解但实际无帧；stderr 只有 MediaCodec 告警却被误判为已回退。
- **共性根因**：固定窗口下进程存活即不换路径；命令构造先于解码器字段赋值导致真实命令与快照不一致；stderr 丢弃无法分类；主机与 Worker 观察窗口重叠/互不知情；编码器输出与 HLS 关键帧判定衔接异常。
- **通用解法**：持续采集 FFmpeg progress 与分类 stderr；按无进展时间+剩余预算终止并清理残片、以解码×编码组合去重重试；120s 失败路径冷却（输入/网络错误除外）；仅 `h264_mediacodec` 输出经管道二次封装；诊断字段贯通 Worker→WebHost→前端，明确 `fallbackReason`/`attempts`/`cooldownSeconds`/`paused`，区分"仅告警"与"已降级"。
- **门禁**：`RT-HW-FALLBACK-AND-SSRF`、`RT-MEDIA-DIAGNOSTIC-CONTRACT`、`RT-PLUGIN-CONFIG-CONTRACT`；测试 `tests/frontend/media-diagnostics.test.mjs`、`plugins/remote-transcode/tests/test_worker.py`、`test_media_matrix.py`。
- **基础设施复用与业界对比**：复用现有票据、FFmpeg、会话轮询与本机兜底；参考 [Jellyfin Dynamic HLS](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/DynamicHlsController.cs) 分离分片请求与转码任务生命周期，但首片阻塞在 Worker 侧，替换媒体服务器无法解决。硬件编码探测/选择方式可与 Jellyfin/Plex 的硬件转码（FFmpeg `MediaCodec/VAAPI/NVENC`、QSV）对齐，本次不引入新依赖。

### ② 浏览器能力探测误判 `canPlayType('maybe')` 绕过 MSE

- **症状**：Chromium 下 HLS 会话已就绪但播放器黑屏/报错，未走 hls.js MSE。
- **共性根因**：`canPlayType` 返回 `'maybe'` 被当作确定支持，跳过 `Hls.isSupported()`。
- **通用解法**：仅 `'probably'` 视为原生支持；`maybe` 同时要求 MSE/`Hls.isSupported`；`attachHlsSource` 先判原生优先，再校验 `Hls.isSupported()` 为 false 抛 "MSE 不可用"。
- **门禁**：`RT-HLS-BROWSER-CAPABILITY`；测试 `HLS-01`、`HLS-03`。
- **基础设施/第三方对比**：继续使用自托管 `hls.min.js`（MSE），不依赖 CDN；与 hls.js 官方 `Hls.isSupported()` 约定及 Safari 原生 HLS 分层一致。

### ③ HLS 直播/点播参数失配导致尾部起播

- **症状**：起播即为接近尾部/非起点分片、首帧非关键帧、跳转后片头不可独立解码。
- **共性根因**：hls.js 默认按 live 参数对齐到边缘；清单为 event 但客户端未设起点；Worker 未按请求 `start` 切片。
- **通用解法**：`startPosition: 0` + `liveSyncDurationCount >= 3` + `liveMaxLatencyDurationCount: Infinity` + `lowLatencyMode: false`；Worker `-hls_playlist_type event`，`start > 0` 时输入前 `-ss`；抽样校验各片首包关键帧并独立解码。
- **门禁**：`RT-HLS-START-POSITION`；测试 `HLS-03`。
- **对比**：与 Jellyfin/Plex 的 HLS 时间线以请求起点为 0s、Direct Stream 不重编码的语义一致；未引入完整媒体服务器。

### ④ 会话重建/切轨前未 teardown 导致旧分片 404 与计时残留

- **症状**：跳转、切音轨或重建后 Network 出现旧 session 分片 404；诊断跳转耗时异常偏大或跨会话沿用。
- **共性根因**：先建新会话再销毁旧加载器；旧异步响应回写；`hlsSeekMs`/`hlsSeekStartedAt` 未清空。
- **通用解法**：`if (prevSession)` 内先 `destroyHlsAttachment()` + 清 `hlsSessionId` 再 `startHlsSession()`；`hlsEpoch` 丢弃过期响应并停止过期会话；`markSeekStart()`/`exitHlsMode()` 清理计时；跳转与切轨路径顺序固定。
- **门禁**：`RT-HLS-SESSION-LIFECYCLE`；测试 `HLS-04`。
- **对比**：与业界播放器（hls.js 实例单次复用/重建须 `destroy()`、Jellyfin web 切流前销毁旧实例）一致；不引新依赖。

### ⑤ 热更新静态资源路径分叉

- **症状**：热更后页面仍是旧样式/脚本，或 `vendor/hls.min.js` 404；容器内看到两份 wwwroot 不一致。
- **共性根因**：局部同步导致产物缺文件；launcher 运行时实际服务 `/app/data/runtime/current/wwwroot`，而镜像路径为 `bin/wwwroot`；`<base href="/app/">` 与相对路径不一致。
- **通用解法**：HotBundle 全量递归拷贝 wwwroot（含 vendor）；`<base href="/app/">` + `./vendor/hls.min.js` 同源自托管、禁 CDN；上线后 `check-wwwroot-sync.mjs` 同时核对运行槽位与 HTTP SHA256。
- **门禁**：`RT-HLS-STATIC-ASSET-PATH`；测试 `HLS-02`（vendor 完整性、config/路由、HotBundle 全量拷贝）。
- **对比**：沿用 LWT 自托管前端（零构建打包）与 launcher 槽位切换；与常见原子发布+内容校验（SHA256 清单）思路一致。

### ⑥ AOT 反射序列化 / Minimal API 绑定与插件清单契约

- **症状**：Native AOT 启动崩溃自动回滚，或 JSON 字段静默丢失；插件配置读不到或暴露明文 token；manifest 占位符解析失败。
- **共性根因**：Minimal API 委托参数用 `[FromBody] JsonObject/JsonNode/JsonElement`；无上下文 `JsonSerializer.Serialize` 反射路径；`plugin.json` 占位符拼写错误（如 `{STERAGE}`）；诊断/配置字段前后端契约断裂。
- **通用解法**：路由体用 `HttpContext.Request.Body` 流式解析；仅使用源生成上下文/`JsonTypeInfo`；manifest 占位符白名单（`{STORAGE}`/`{id}`/`{port}`/`{stateDir}`/`{DATA_DIR}`/`{PLUGIN_DIR}`/`{RUN_DIR}`）；`GetRemoteConfigPublic()` 只回传 `hasToken` 不回传 token；Worker 读 `LWT_DATA_DIR`/`LWT_STORAGE_DIR` 的 `config.json`；失败原因码与诊断字段三层统一。
- **门禁**：`RT-AOT-MINIMAL-BODY`、`RT-NO-REFLECTION-JSON`、`RT-PLUGIN-MANIFEST-PLACEHOLDER`、`RT-PLUGIN-CONFIG-CONTRACT`、`RT-MEDIA-DIAGNOSTIC-CONTRACT`；测试 `HLS-02`。
- **基础设施/第三方对比**：使用 .NET 10 源生成 JSON（System.Text.Json）而非 Newtonsoft 反射以适配 AOT；配置脱敏遵循现有插件平台声明式 config 契约，未引入新库。业界 Jellyfin/Plex 使用内置转码与自适应码率，LWT 选择轻量 Worker + 本机兜底以保持授权/票据隔离与 Termux 兼容。

### ⑦ 自动切换流畅播放导致硬件无谓消耗与静态门禁误报

- **症状**：原画偶发加载慢或解码失败即自动拉起 HLS/转码会话，移动端/远程节点持续占满硬件；改代码后 `frontend-gate.cjs` 的 `FE-STORAGE` 门禁报错，实际只是注释里出现了 `localStorage` 字样。
- **共性根因**：播放器错误态与 `watch` 自动调用 `enterHlsMode(0)`；旧偏好字段 `autoFallbackOnStall` 被历史配置读回 `true`；静态门禁对注释中的存储 API 关键字不做剥离。
- **通用解法**：删除自动触发路径与 `autoHlsTried`，`enterHlsMode()` 仅保留用户手势入口；`DEFAULT_MEDIA_TRANSCODE_PREFS.autoFallbackOnStall=false` 且 `normalizeMediaTranscodePrefs()` 无条件归一化为 `false`（不读 `src.autoFallbackOnStall`），`SettingsMediaTab` 同步为 `false`；注释中避免直接书写 `localStorage` 字样。
- **门禁**：`RT-HLS-MANUAL-ONLY`；测试 `tests/frontend/video-hls.test.mjs`。
- **对比与复用**：与 Video.js / Plyr 手动清晰度切换、Jellyfin Web 由用户显式选择转码档位一致（不做自动降档兜底）；复用现有 `videoHlsClient` 手动入口与偏好存储，不引入自适应码率依赖。

### ⑧ 小高度屏幕/嵌入式播放器诊断弹窗溢出

- **症状**：矮屏或嵌入容器内打开诊断浮层，长文本撑出面板或与底部控件重叠。
- **共性根因**：`max-height` 只看 `vh` 不看父容器；Flex 子项缺 `min-height: 0` 无法收缩；缺矮屏适配。
- **通用解法**：面板纵向 Flex + `overflow: hidden` + `max-height: min(60vh, calc(100% - ...))`，文本区 `flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain`，并加 `@media (max-height: 520px)` 紧凑规则。
- **门禁**：`RT-VP-DIAG-HEIGHT-GUARD`；测试 `tests/frontend/media-diagnostics.test.mjs`。
- **对比与复用**：与主流播放器浮层/诊断面板的容器内约束 + Flex `min-height: 0` 方案一致，复用 design-system 令牌。

### 附：HLS 前端测试对应表（`tests/frontend/video-hls.test.mjs`）

| 测试 | 覆盖 |
|---|---|
| `HLS-01` | 原生 HLS 探测、本地缓冲命中、清单 URL 解析 |
| `HLS-02` | 前后端路由/API/AOT 序列化/文件行数/vendor 完整性契约 |
| `HLS-03` | `maybe` 时优先 MSE、`startPosition`/`live*` 参数、MSE 不可用抛错 |
| `HLS-04` | 重建前停止旧会话请求并保留 `replace` 参数 |
