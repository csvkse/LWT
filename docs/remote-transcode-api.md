# 远程转码插件 Worker API 契约（C# 接入规范）

> 适用版本：`plugins/remote-transcode` 协议版本 `protocolVersion = 1`
> 实现：`plugins/remote-transcode/worker.py`（仅 Python 3 标准库 + FFmpeg/FFprobe）
> 脱敏约定：示例统一使用 `http://<LWT_HOST>:5272`、`http://127.0.0.1:18120`、`<SECRET>`、`<TICKET>` 等占位符。

## 1. 接入概览

- Worker 监听：`--host 127.0.0.1 --port 18120`（容器内默认 `PORT=18120`）。
- 直连地址（插件进程/同容器）：`http://127.0.0.1:{port}`。
- 经 LWT 插件网关：`/plugins/remote-transcode` + 下方路径（Worker 会自动剥离该前缀，例如 `GET /plugins/remote-transcode/v1/capabilities` 等价于 `GET /v1/capabilities`）。网关层使用平台会话鉴权（`plugin.json` 中 `authMode=inherit`、`requireInternalSecret=true`），同时 Worker 自身仍强制校验服务间共享密钥。
- 除 `GET /health` 外，所有 `/v1/*` 必须携带共享密钥，三者任选其一（常量时间比较）：
  - `X-LWT-Internal-Secret: <SECRET>`
  - `Authorization: Bearer <SECRET>`
  - `X-RT-Token: <SECRET>`
- 请求体：`Content-Type: application/json`，上限 64 KiB（超限 `413 body_too_large`）；请求体必须为 JSON 对象。
- 响应：`application/json; charset=utf-8`（HLS 播放列表/分片与 MP4 下载为原始字节），带 `X-Content-Type-Options: nosniff`；JSON 响应带 `Cache-Control: no-store`。错误统一为：

```json
{ "ok": false, "error": "<machine_code>", "message": "<human_readable>" }
```

未授权响应（`401`）为 `{"ok": false, "error": "unauthorized"}`，并带 `WWW-Authenticate: Bearer`。

### 1.1 源地址安全模型（C# 端必须配合）

- `source_url` 仅允许 `http`/`https`，禁止 URL 内嵌账号密码（`user:pass@`）、禁止 `#fragment`、禁止控制字符；仅允许命中 Worker 启动参数 `--allow-host` / `RT_ALLOW_HOSTS`（逗号分隔，支持 `host` 或 `host:port`）的主机。
- Worker 会解析域名并拒绝私有/回环/链路本地/保留/组播地址，除非启动时显式开启 `--allow-loopback`（`RT_ALLOW_LOOPBACK=1`）。**注意：默认部署中，源主机为局域网私网地址（如 `10.x`）时也需要显式开启 `allowLoopback`，否则返回 `403 source_ip_denied`。** 相关插件配置项：`allowHosts`、`allowLoopback`。
- C# 侧应签发绑定单文件路径的短时资源票据 URL。根据 2026-12-22 安卓节点实测（`docs/android-transcode-probe.md` 第 9 节），默认一次性票据无法满足 FFmpeg 多请求读取，**必须使用 `mode=windowed` 票据或受控临时源**，或通过 Worker 启动参数 `--source-header`（`RT_SOURCE_HEADER`）注入 `Authorization` 头（该头不会写入日志；同一 Worker 仅能配一个头，多租户/多用户场景优先用 windowed 票据放在 URL query 中）。
- Worker 不记录请求 URL、查询串或票据；C# 侧日志同样必须脱敏。
- 仅接受固定预设，客户端不能传入任意 FFmpeg 参数、滤镜、协议或文件路径。

### 1.2 调用时序（C#）

1. 插件启用开关（`configSchema.enabled`，默认 `false`）打开后，再探测 `GET /health` 与 `GET /v1/capabilities`。
2. **实时 HLS**：`POST /v1/hls/sessions` 创建会话 → 轮询 `GET /v1/hls/sessions/{id}` 至 `state=ready` → 通过本地 LWT 同源路由代理播放列表与分片（或把 `playlistUrl` 转发给客户端）→ seek 时带 `replace=<旧会话ID>` 创建新会话（不必先单独 DELETE；旧会话不存在也不会报错）→ 关闭播放时 `DELETE /v1/hls/sessions/{id}`。
3. **离线 MP4**：`POST /v1/jobs` 提交 → 轮询 `GET /v1/jobs/{id}` 获取进度 → `POST /v1/jobs/{id}/cancel` 取消 → 完成后 `GET /v1/jobs/{id}/download` 流式下载到本地临时文件 → 校验后原子替换目标文件。
4. 任意失败（401/403/404/5xx、超时、首段 `failed`）均按本地回退或可读错误处理；不要重试到无限循环。

---

## 2. 端点与字段

### 2.1 健康检查（无需鉴权）

`GET /health` → `200`

```json
{
  "ok": true,
  "service": "remote-transcode",
  "protocolVersion": 1,
  "ffmpegAvailable": true,
  "mediaCodecAvailable": false
}
```

- `ffmpegAvailable` 为 `false` 时控制面仍可用，但无法转码；`mediaCodecAvailable` 仅在真实试编 `h264_mediacodec` 成功后为 `true`。

### 2.2 能力协商

- `GET /v1/capabilities` → `200 { "ok": true, ...Capabilities }`
- `POST /v1/capabilities/refresh`（可空体 `{}`）→ 强制重新探测并返回同上结构；探测结果缓存 300 秒。

`Capabilities` 字段：

```json
{
  "protocolVersion": 1,
  "ffmpeg": { "available": true, "version": "ffmpeg version ...", "path": "ffmpeg" },
  "ffprobe": { "available": true },
  "encoders": {
    "h264": ["libx264", "h264_mediacodec"],
    "hevc": [],
    "audio": ["aac"]
  },
  "hwaccels": [],
  "mediaCodec": {
    "requested": true,
    "available": false,
    "encoders": { "h264": "" },
    "fallback": "libx264",
    "reason": "trial encode failed"
  },
  "presets": ["hd", "mp4-h264", "mp4-h264-hd", "mp4-remux", "remux", "remux-audio", "smooth"],
  "hlsPresets": ["remux", "remux-audio", "smooth", "hd"],
  "mp4Presets": ["mp4-h264", "mp4-h264-hd", "mp4-remux"],
  "audioEncoder": "aac"
}
```

固定预设（`preset` 只接受下列值）：

| 预设 | 模式 | 视频 | 音频 | 说明 |
| --- | --- | --- | --- | --- |
| `remux` | HLS | `copy` | `copy` | h264≤1080p + AAC 直封 |
| `remux-audio` | HLS | `copy` | `aac` 128k | 视频直封，音频重编 |
| `smooth` | HLS | h264 720p/30fps 2500k | `aac` 128k | 软编 `libx264` 或硬编 `h264_mediacodec` |
| `hd` | HLS | h264 1080p/30fps 5000k | `aac` 160k | 同上（1080p） |
| `mp4-h264` | MP4 | h264 720p/30fps 2500k | `aac` 128k | faststart MP4 |
| `mp4-h264-hd` | MP4 | h264 1080p/30fps 5000k | `aac` 160k | faststart MP4 |
| `mp4-remux` | MP4 | `copy` | `copy` | 不改编码，faststart MP4 |

默认 `max_jobs=1`（并发 MP4 任务上限，适用于 `queued`/`running` 状态）。

### 2.3 HLS 会话

#### 创建会话

- `POST /v1/hls/sessions`（兼容别名 `POST /v1/hls/session`）→ `201`
- 请求体（`source_url` 必填，其余可选）：

```json
{
  "source_url": "http://<LWT_HOST>:5272/api/Files/Download?path=...&ticket=<TICKET>",
  "preset": "remux",
  "start": 0,
  "segment_seconds": 2,
  "allow_remux": true,
  "allow_transcode": true,
  "prefer_hw": true,
  "replace": null
}
```

| 字段 | 类型 | 默认 | 约束 / 语义 |
| --- | --- | --- | --- |
| `source_url` | string | 必填 | 见 1.1 安全模型 |
| `preset` | string | `"remux"` | 必须是 HLS 预设；MP4 预设返回 `400 invalid_preset` |
| `start` | number | `0` | 秒，`0 <= start <= 86400`；>0 时 FFmpeg 输入端 `-noaccurate_seek -ss <start>` 重建会话 |
| `segment_seconds` | integer | `2` | 仅允许 `2`、`4`、`6` |
| `allow_remux` | boolean | `true` | 为 `false` 且预设视频为 `copy` 时返回 `403 remux_disabled` |
| `allow_transcode` | boolean | `true` | 为 `false` 且需要重编码时返回 `403 transcode_disabled` |
| `prefer_hw` | boolean | `true` | 为 `true` 且 MediaCodec 可用时选用 `h264_mediacodec`，否则 `libx264` |
| `replace` | string/null | `null` | 旧会话 ID；若存在则先删除（不存在时忽略），随后同样执行单路抢占 |

**单路播放优先规则**：创建任意新 HLS 会话时，Worker 会取消并清理所有既有 HLS 会话（终止 FFmpeg 进程组并删除会话目录），保证同一 Worker 同时只有一个活动会话。C# 端无需并发保留多会话；seek 直接创建新会话即可。

成功响应示例：

```json
{
  "ok": true,
  "session": {
    "id": "3f9c2a1b7d4e5061",
    "state": "preparing",
    "preset": "remux",
    "start": 0,
    "segmentSeconds": 2,
    "encoder": "copy",
    "fallbackReason": "",
    "playlistUrl": "/v1/hls/sessions/3f9c2a1b7d4e5061/playlist.m3u8",
    "error": "",
    "expiresInSeconds": 60
  }
}
```

#### HlsSession 字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 16 位十六进制会话 ID |
| `state` | string | `preparing` \| `ready` \| `failed` |
| `preset` | string | 实际请求预设 |
| `start` | number | 请求的起始秒 |
| `segmentSeconds` | integer | 分片时长 |
| `encoder` | string | `copy` \| `libx264` \| `h264_mediacodec`（回退后更新为 `libx264`） |
| `fallbackReason` | string | 例如 `mediacodec_failed_fallback_x264`，正常为空串 |
| `playlistUrl` | string | 相对 Worker 根路径的播放列表路径；经插件网关访问时加 `/plugins/remote-transcode` 前缀 |
| `error` | string | 失败原因，例如 `ffmpeg_exit_1`、`no_segments`、`spawn_failed: ...`；成功为空串 |
| `expiresInSeconds` | integer | 当前空闲回收 TTL（每次访问刷新时间戳） |

#### 查询 / 删除 / 媒体文件

| 方法与路径 | 成功响应 | 说明 |
| --- | --- | --- |
| `GET /v1/hls/sessions` | `200 {"ok":true,"sessions":[HlsSession...]}` | 当前活动会话列表（单路下最多 1 条） |
| `GET /v1/hls/sessions/{id}` | `200 {"ok":true,"session":HlsSession}` | 刷新会话 `last_access`；不存在 `404 session_not_found` |
| `DELETE /v1/hls/sessions/{id}` | `200 {"ok":true,"id":"..."}` | 终止进程组并删除会话目录；不存在 `404` |
| `GET /v1/hls/sessions/{id}/playlist.m3u8` | `200`，`Content-Type: application/vnd.apple.mpegurl` | 未生成 `404 playlist_not_ready`；会话不存在 `404 session_not_found` |
| `GET /v1/hls/sessions/{id}/segments/seg_{NNNNN}.ts` | `200`，`Content-Type: video/mp2t` | 分片名必须匹配 `^seg_\d{5}\.ts$`，否则 `400 invalid_segment`；不存在 `404 segment_not_found` |

播放列表示例（分片 URI 为相对于播放列表路径的 `segments/...`，经直连或插件前缀访问都可正确解析）：

```m3u8
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:2.000000,
segments/seg_00000.ts
#EXTINF:2.000000,
segments/seg_00001.ts
#EXT-X-ENDLIST
```

> 注意：播放期间 `index.m3u8` 会持续增长，建议 C# 端从 `playlistUrl`（即 `/v1/hls/sessions/{id}/playlist.m3u8`）按相对路径解析分片。若 C# 代理改写播放列表，需保留 `segments/seg_*.ts` 或改写为本地同源 `/api/Files/Hls/Stream?...`。

状态示例（MediaCodec 失败自动回退）：

```json
{
  "ok": true,
  "session": {
    "id": "a1b2c3d4e5f60718",
    "state": "ready",
    "preset": "smooth",
    "start": 2.5,
    "segmentSeconds": 2,
    "encoder": "libx264",
    "fallbackReason": "mediacodec_failed_fallback_x264",
    "playlistUrl": "/v1/hls/sessions/a1b2c3d4e5f60718/playlist.m3u8",
    "error": "",
    "expiresInSeconds": 60
  }
}
```

失败示例：

```json
{
  "ok": true,
  "session": {
    "id": "a1b2c3d4e5f60718",
    "state": "failed",
    "preset": "remux",
    "start": 0,
    "segmentSeconds": 2,
    "encoder": "copy",
    "fallbackReason": "",
    "playlistUrl": "/v1/hls/sessions/a1b2c3d4e5f60718/playlist.m3u8",
    "error": "ffmpeg_exit_1",
    "expiresInSeconds": 60
  }
}
```

### 2.4 MP4 异步任务

#### 提交任务

- `POST /v1/jobs` → `202`

```json
{
  "source_url": "http://<LWT_HOST>:5272/api/Files/Download?path=...&ticket=<TICKET>",
  "preset": "mp4-h264",
  "prefer_hw": true
}
```

| 字段 | 类型 | 默认 | 约束 |
| --- | --- | --- | --- |
| `source_url` | string | 必填 | 见 1.1 |
| `preset` | string | `"mp4-h264"` | 必须是 MP4 预设，否则 `400 invalid_preset` |
| `prefer_hw` | boolean | `true` | 允许时优先 `h264_mediacodec`，失败自动回退 `libx264` 重跑一次 |

- 活跃任务（`queued`/`running`）数量达到 `max_jobs`（默认 1）时返回 `429 queue_full`。
- 提交后任务在后台线程立即运行：`queued` 仅出现在创建响应或极短窗口，实际运行态为 `running`。`cancelling` 仅会出现在取消请求返回的瞬时快照中，最终落到 `cancelled`。

成功响应示例：

```json
{
  "ok": true,
  "job": {
    "id": "0b7e6d5c4a392817",
    "state": "queued",
    "preset": "mp4-h264",
    "encoder": "",
    "fallbackReason": "",
    "progress": 0.0,
    "outTimeMs": 0,
    "durationMs": 0,
    "speed": "",
    "processedBytes": 0,
    "elapsedSeconds": 0.0,
    "error": "",
    "createdAt": 1766400000.123,
    "downloadUrl": null
  }
}
```

#### Job 字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 16 位十六进制任务 ID |
| `state` | string | `queued` \| `running` \| `cancelling` \| `cancelled` \| `completed` \| `failed` |
| `preset` | string | MP4 预设 |
| `encoder` | string | `copy` \| `libx264` \| `h264_mediacodec`；回退后为 `libx264` |
| `fallbackReason` | string | 如 `mediacodec_failed_fallback_x264`；正常为空串 |
| `progress` | number | `0.0`–`1.0`；`durationMs>0` 时按 `outTimeMs/durationMs` 计算，完成置 `1.0` |
| `outTimeMs` | integer | FFmpeg `-progress` 输出的已处理时间（毫秒） |
| `durationMs` | integer | 源时长（ffprobe 失败时为 `0`） |
| `speed` | string | 如 `"2.35x"`，FFmpeg 未输出时为空串 |
| `processedBytes` | integer | 当前输出临时文件字节数（节流刷新）；完成后为最终大小 |
| `elapsedSeconds` | number | 从开始到完成/当前的时间（秒） |
| `error` | string | 如 `ffmpeg_exit_1`、`spawn_failed`、`internal_error: ...` |
| `createdAt` | number | Unix 秒（浮点） |
| `downloadUrl` | string/null | 仅 `state=completed` 时为 `/v1/jobs/{id}/download`，否则 `null` |

运行中示例：

```json
{
  "ok": true,
  "job": {
    "id": "0b7e6d5c4a392817",
    "state": "running",
    "preset": "mp4-h264",
    "encoder": "libx264",
    "fallbackReason": "h264_mediacodec not compiled in",
    "progress": 0.4321,
    "outTimeMs": 2610,
    "durationMs": 6000,
    "speed": "1.85x",
    "processedBytes": 184320,
    "elapsedSeconds": 2.415,
    "error": "",
    "createdAt": 1766400000.123,
    "downloadUrl": null
  }
}
```

完成示例：

```json
{
  "ok": true,
  "job": {
    "id": "0b7e6d5c4a392817",
    "state": "completed",
    "preset": "mp4-h264",
    "encoder": "libx264",
    "fallbackReason": "h264_mediacodec not compiled in",
    "progress": 1.0,
    "outTimeMs": 6000,
    "durationMs": 6000,
    "speed": "2.32x",
    "processedBytes": 512000,
    "elapsedSeconds": 3.102,
    "error": "",
    "createdAt": 1766400000.123,
    "downloadUrl": "/v1/jobs/0b7e6d5c4a392817/download"
  }
}
```

失败 / 取消示例：

```json
{
  "ok": true,
  "job": {
    "id": "0b7e6d5c4a392817",
    "state": "failed",
    "preset": "mp4-h264",
    "encoder": "libx264",
    "fallbackReason": "",
    "progress": 0.12,
    "outTimeMs": 720,
    "durationMs": 6000,
    "speed": "1.10x",
    "processedBytes": 40960,
    "elapsedSeconds": 1.204,
    "error": "ffmpeg_exit_1",
    "createdAt": 1766400000.123,
    "downloadUrl": null
  }
}
```

```json
{
  "ok": true,
  "job": {
    "id": "0b7e6d5c4a392817",
    "state": "cancelled",
    "preset": "mp4-h264",
    "encoder": "libx264",
    "fallbackReason": "",
    "progress": 0.31,
    "outTimeMs": 1860,
    "durationMs": 6000,
    "speed": "1.50x",
    "processedBytes": 96000,
    "elapsedSeconds": 1.902,
    "error": "",
    "createdAt": 1766400000.123,
    "downloadUrl": null
  }
}
```

> 取消后任务目录会被清理；`GET /v1/jobs/{id}` 在任务记录 TTL（默认 `job_ttl=1800s`）内仍返回 `cancelled` 快照，`download` 返回 `409 job_not_ready`。

#### 任务操作与产物下载

| 方法与路径 | 成功响应 | 说明 |
| --- | --- | --- |
| `GET /v1/jobs` | `200 {"ok":true,"jobs":[Job...]}` | 列出当前保留的任务 |
| `GET /v1/jobs/{id}` | `200 {"ok":true,"job":Job}` | 查询单个任务；不存在 `404 job_not_found` |
| `POST /v1/jobs/{id}/cancel` | `200 {"ok":true,"job":Job}` | 将 `queued`/`running` 置为 `cancelling` 并终止 FFmpeg 进程组；非活动任务原样返回快照 |
| `DELETE /v1/jobs/{id}` | `200 {"ok":true,"id":"..."}` | 活动任务先取消，再删除任务记录与目录 |
| `GET`/`HEAD /v1/jobs/{id}/download` | `200` 或 `206`，`Content-Type: video/mp4` | 仅 `state=completed` 且有输出文件时可用，否则 `409 job_not_ready`；支持 `Range` |

下载响应头：

- `Accept-Ranges: bytes`
- `Content-Disposition: attachment; filename="{id}.mp4"`
- 全量：`200`，`Content-Length: <size>`
- 单段 Range（`Range: bytes=0-99`）：`206`，`Content-Range: bytes 0-99/<size>`，`Content-Length: 100`
- 后缀 Range（`Range: bytes=-64`）：`206`，返回末尾 64 字节
- 越界/非法 Range：`416`，`Content-Range: bytes */<size>`，`Content-Length: 0`（服务端忽略多段 Range，只取第一个区间）

### 2.5 错误码速查

| HTTP | `error` | 触发场景 |
| --- | --- | --- |
| 400 | `invalid_json` / `invalid_content_length` | JSON 非法或非对象 / `Content-Length` 非法 |
| 400 | `invalid_source_url` / `invalid_start` / `invalid_preset` / `invalid_segment_seconds` | 参数校验失败 |
| 400 | `invalid_session_id` / `invalid_job_id` / `invalid_segment` | ID 或分片名不合法 |
| 401 | `unauthorized` | 缺少或错误的共享密钥（带 `WWW-Authenticate: Bearer`） |
| 403 | `source_scheme_denied` / `source_credentials_denied` / `source_host_denied` / `source_host_unresolvable` / `source_ip_denied` | 源地址安全校验失败 |
| 403 | `transcode_disabled` / `remux_disabled` | 请求显式禁止转码/直封但预设需要 |
| 404 | `not_found` / `session_not_found` / `playlist_not_ready` / `segment_not_found` / `job_not_found` | 资源不存在或未就绪 |
| 409 | `job_not_ready` | 下载未完成任务 |
| 413 | `body_too_large` | 请求体超过 64 KiB |
| 429 | `queue_full` | 活跃 MP4 任务达到 `max_jobs` |
| 500 | `internal_error` | 未预期异常（不泄露内部细节） |

---

## 3. C# 接入映射建议

### 3.1 与现有本地播放/队列对接

| 现有 LWT 语义 | Worker API 映射 |
| --- | --- |
| `FilesController` HLS `path` + `target=container` | 仅 `container` 目标可远程化；C# 为文件签发 `mode=windowed` 短时下载票据 URL 作为 `source_url` |
| `profile` / `mode`（remux / remux-audio / transcode） | 映射到 `preset`：`remux`、`remux-audio`、`smooth`（720p）或 `hd`（1080p）；`allowRemux`→`allow_remux`，`allowTranscode`→`allow_transcode` |
| `start` | 原样传 `start`（秒）；拖动 seek 时同时传 `replace=<当前远端会话ID>` |
| `HlsSessionResponse.playlistUrl` | 保持本地同源 `/api/Files/Hls/Stream?...`，由 C# 代理到 Worker `playlistUrl`；分片按播放列表相对 URI 代理到 `/v1/hls/sessions/{id}/segments/{name}` |
| 关闭/切换会话 | `DELETE /v1/hls/sessions/{id}`；即便漏删，Worker 也会在单路抢占或空闲 TTL（默认 60s）后自动回收 |
| `TranscodeQueueService` 提交任务 | `POST /v1/jobs`，保存远端 `job.id` 映射到本地任务记录；`preset` 仅允许 7 个固定预设，禁止转发 `IsFullCommand`/任意 `ExtraArgs` |
| 进度/状态轮询 | 建议 1–2 秒轮询 `GET /v1/jobs/{id}`，把 `progress`、`outTimeMs`、`durationMs`、`speed`、`encoder`、`fallbackReason` 写入本地任务状态；`failed` 时保留 `error` 供提示 |
| 取消/重试 | `POST /v1/jobs/{id}/cancel` 后轮询至 `cancelled`，再释放本地队列槽位；重试即重新 `POST /v1/jobs` |
| 产物落盘 | 完成后流式下载 `/v1/jobs/{id}/download` 到本地同目录临时文件，校验文件大小/可播放性后再原子 `Move`/替换目标文件；随后 `DELETE /v1/jobs/{id}` 释放远端空间 |
| 失败回退 | Worker 不可达、`401/403/404/5xx`、首段超时/`failed` 时关闭回退策略下切回本地 `VideoHlsStreamService`/`TranscodeQueueService` 并记录原因 |

### 3.2 C# 客户端要点

- **鉴权头**：从插件内部密钥配置读取共享密钥，放到 `X-LWT-Internal-Secret` 或 `Authorization: Bearer`；不要放进 URL/查询串/日志。
- **HttpClient**：下载大文件使用 `HttpCompletionOption.ResponseHeadersRead` + 流式拷贝；播放列表/分片代理禁止整文件缓冲，设置合理超时。Worker 默认 `hls_idle_ttl=60`、`job_ttl=1800`、`max_jobs=1`，可在插件配置中按目标设备调整。
- **状态轮询**：HLS 首段等待建议客户端预算 ≥ 25 秒（Worker `first_segment_timeout` 默认 25s），收到 `failed` 立即回退本地，不要无限等待。
- **Range 下载回传**：若需断点续传，可对 download 接口发 `Range: bytes=<offset>-`，校验返回的 `Content-Range` 与 `206` 后按偏移追加写入本地临时文件。
- **资源清理**：本地播放停止、任务取消/完成回传后调用对应 `DELETE`；本地崩溃后依赖 Worker 空闲 TTL 与进程重启清理（Worker 启动/运行期 janitor 会清理过期会话/任务目录并终止残留进程组）。
- **协议兼容**：`/health` 或 `/v1/capabilities` 的 `protocolVersion` 不等于 `1` 时标记节点不兼容并回退本地。

### 3.3 部署与运行注意

- 插件清单 `plugins/remote-transcode/plugin.json` 中 `arguments` 需传入 Worker 工作目录（容器存储目录占位符，如 `{stateDir}`；当前清单中的 `{STERAGE}` 为笔误，接入前应修正），并确保启动参数携带 `--secret`/`LWT_INTERNAL_SECRET` 与至少一个 `--allow-host`（或对应环境变量）。
- Worker 仅用 Python 标准库；FFmpeg/FFprobe 缺失时 `/health` 仍返回 200，但 `ffmpegAvailable=false`，需要 C# 侧先检查能力再提交。
- 生产 Android/Termux 节点建议按 `docs/android-transcode-probe.md` 第 9 节的实测结论配置：使用 `mode=windowed` 票据以支持 FFmpeg 多次 Range 请求；ffmpeg 需要 `-enable-mediacodec -enable-jni` 才可能具备 `h264_mediacodec`，且必须通过真实试编探针后才标记 `mediaCodec.available=true`，失败时自动回退 `libx264`。
