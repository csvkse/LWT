# local-tts · 长期多后端本地语音合成插件

独立常驻 Go 插件（`Resident` + `Http` + `subpath_proxy` + `platform_session`），为 LWT 生态提供**默认本地、禁止隐式外发**的长期 TTS 能力，并通过宿主透明互调网关向受信任插件（`daily-english`，下一轮接入）提供稳定契约。

> 本文地址与密钥均为占位符（`https://api.example.com/v1`、`sk-proj-test-secret-key-1234567890`、`azure-test-key-123456`、`<ADMIN_PASSWORD>`），不包含真实凭据。

## 1. 调研与决策（第一阶段）

### 1.1 平台真实插件间鉴权调用链（已核实源码）

- 入口：`POST {LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke`，请求头携带调用方插件自己的 `X-LWT-Internal-Secret`（平台为每个运行中常驻插件独立生成，经 `ResidentExecutionStrategy` 注入进程环境，`PluginEnvironmentSanitizer` 不剥离该变量）。
- 宿主 `PluginsController.InvokeService`（`src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs`）在无用户会话时：`PluginInteropAuth.ResolveCallerPluginId` 用 SHA-256 摘要恒定时间比对各运行中插件密钥，解析出调用方插件 ID；随后 `PluginManager.InvokeServiceForCallerAsync` 校验目标清单 `security.allowedCallers`（`PluginInteropAuth.IsCallerAllowed`，空列表默认拒绝插件调用；平台会话/管理员不受限）。
- `PluginBroker.InvokeHttpOnceAsync` 向目标 `http://127.0.0.1:{port}/{actionOrPath}` 转发，剥离调用方全部 `X-LWT-*` 头后注入目标插件的 `X-LWT-Internal-Secret`，并在有插件调用方时注入 `X-LWT-Caller-Plugin` 与 `X-LWT-Caller-Auth: plugin`。
- 限制：默认请求超时 30s；响应体上限 `DefaultMaxResponseBytes = 256 KiB`（超限直接 502）。因此插件互调若要拿到音频，必须走小体积内联（本插件 `includeData` 内联上限 180 KiB 原始音频）或由调用方经子路径 Ingress 读取音频（受 `platform_session` 保护，插件后台无会话，故下一轮优先用 `includeData`）。
- 浏览器侧：`/plugins/local-tts/*` 由 `platform_session` 保护；`PluginSubpathProxyTransformer` 剥前缀、剥离客户端伪造的 `X-LWT-*` 并注入可信 `X-LWT-Internal-Secret`。
- 平台注入环境：`LWT_HOST_INTERNAL_URL`、`LWT_PLUGIN_PORT`/`PORT`、`LWT_STATE_DIR`、`LWT_VOLUME_DIR`、`LWT_INTERNAL_SECRET`（本插件仅读该变量，不写日志、不落盘）。

### 1.2 运行环境与库

- 目标为 Alpine Linux 静态 ELF（`CGO_ENABLED=0`），Go 1.24 标准库，无第三方依赖、无 cgo、无 Node/Python 运行时依赖。
- 插件自身不内置二进制或模型（遵守“不提交二进制或模型”）；Piper 为可选外部 CLI，由管理员按第 5 节安装。

### 1.3 后端对比（含待验证标注）

| 后端 | 协议/实现 | 许可证 | Alpine 兼容性 | 性能（参考量级） | 是否外发 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Piper** | 本地 CLI，stdin 文本 → WAV 文件（`--model/--config/--output_file/--length_scale/--speaker`） | Piper 引擎 MIT；各 voice 模型有各自许可证（如 `en_US-lessac-medium` 为 CC-BY 4.0，需随模型附带声明） | 官方提供 musl/静态 Linux 二进制（**具体 release 资产名与版本待验证**）；模型为纯 ONNX 数据，无 glibc 依赖 | CPU 实时或更快，中等模型数十 MB 内存、延迟约数百 ms 级（**具体数值待实测**） | 否（完全离线） | **默认后端**；最轻量、最可控 |
| **Kokoro（Kokoro-FastAPI / kokoro-onnx）** | 本机 OpenAI 兼容 `/audio/speech`（`model/input/voice/speed/response_format=wav`） | Kokoro 模型 Apache-2.0；Kokoro-FastAPI 为 MIT；`kokoro-onnx` 为 MIT（**以实际版本为准，待复核**） | Python/PyTorch 或 ONNX Runtime 在 Alpine 需额外构建 musl wheel（**未验证**）；适合作为可选侧车而非内置 | CPU 可运行但内存与首包延迟高于 Piper（**待实测**） | 否（仅回环） | 作为 `local-openai` 后端支持，由用户自行部署本机服务 |
| **在线 OpenAI 兼容** | HTTPS `POST {baseUrl}/audio/speech`，`Authorization: Bearer` | 各服务商条款 | 无本地依赖 | 依赖网络与配额 | 是（默认关闭） | 支持，需显式开启 + 保存 Key |
| **Azure Speech REST** | HTTPS SSML `POST /cognitiveservices/v1`，`Ocp-Apim-Subscription-Key`，`X-Microsoft-OutputFormat: riff-24khz-16bit-mono-pcm` | Microsoft 服务条款 | 无本地依赖 | 依赖网络与配额 | 是（默认关闭） | 支持，需显式开启 + 保存 Key |
| 其他候选（espeak-ng / Coqui XTTS / OpenAI 官方 TTS） | — | — | — | — | — | 本轮不实现；可经 `local-openai` 或后续新增适配器接入 |

**关键决策**

1. 默认后端固定为 `piper`，`onlineEnabled=false`；在线后端在关闭状态下无论请求如何指定都直接 `403 online_disabled`，且在服务层不会调用任何在线引擎。
2. 所有后端统一返回 **PCM WAV** 并做严格头校验（RIFF/WAVE、PCM format=1、采样率 8k–96k、位深 8/16/24/32、声道 1–2、非静音、非截断、时长 ≤ `maxDurationSec`、大小 ≤ 5 MiB），校验失败不入缓存。
3. 密钥只存 `{stateDir}/secrets.json`（`0600`，原子写），接口仅返回 `hasKey`/`maskedTail`；更换在线端点或 Azure 区域/端点会清空对应旧凭据，防止 Key 被发往新目标。
4. 出站 SSRF 防护在拨号时（`DialContext`）做 IP 过滤：在线端点仅 https + 公网单播（拒绝回环、私网、链路本地、CGNAT、文档/保留网段与 `localhost/.local/.internal/metadata.google.internal`），禁用代理环境变量与重定向；本机 OpenAI 兼容端点仅允许回环。
5. 限额：文本 `maxChars`（默认 1200，上限 4000）、单次 `timeoutSec`（默认 20，3–60）、`maxConcurrency`（默认 2，1–4，超限返回 429）、`cacheMaxMB`（默认 64，1–1024，LRU 淘汰、最多 512 条）、`maxDurationSec`（默认 60，5–300）、语速 0.5–2.0。
6. 缓存键 = `SHA-256(backend | 端点/模型标识 | voice | speed | 文本)`，因此更改端点/模型/音色/语速不会错误复用旧音频。

## 2. 安装与启用

1. 端口候选 `18123`（`portConflictPolicy: "avoid"`，平台分配实际端口并注入 `PORT`/`LWT_PLUGIN_PORT`）。
2. 在插件中心安装 `local-tts`（源码编译型）：目录包含 `plugin.json`、`cmd/`、`internal/`、`ui/`、`go.mod`、`embed.go`。平台按 `build.command` 编译：
   `CGO_ENABLED=0 go build -ldflags "-s -w" -o local-tts ./cmd/local-tts`。
3. 启动参数：`serve --listen 127.0.0.1:{port} --state-dir {stateDir}`。
4. 入口：LWT 控制台 → 插件中心 → 本地语音合成；挂载子路径 `/plugins/local-tts/`，受 `platform_session` 保护。
5. 健康检查：`GET /health`。匿名直连返回 `401`；携带 `X-LWT-Internal-Secret` 返回状态 JSON（含 `activeBackend`、`onlineEnabled`、`backends`、`cache` 等）。
6. `plugin.json` 的 `security.allowedCallers` 仅包含 `daily-english`；其他插件经宿主互调网关调用会被 `403`。

## 3. 供第二阶段 daily-english 调用的精确契约

调用方式：`POST {LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke`，请求头 `X-LWT-Internal-Secret: <daily-english 自身的 LWT_INTERNAL_SECRET>`，请求体：

```json
{
  "pluginId": "local-tts",
  "actionOrPath": "api/synthesize",
  "payload": "{\"text\":\"Hello world.\",\"voice\":\"en_US-lessac-medium\",\"speed\":1.0,\"format\":\"wav\",\"includeData\":true}",
  "contentType": "application/json"
}
```

宿主返回 `PluginInvokeResponse`：`success`、`statusCode`、`contentType`、`output`（目标插件响应体字符串）。`output` 解析后为 `SynthesisMeta`：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `audioId` | string(64 hex) | 缓存音频 ID，可用于 `GET /api/audio/{id}`（Range 支持） |
| `url` / `apiPath` | string | 浏览器侧子路径地址 `/plugins/local-tts/api/audio/{id}` / 相对路径 `audio/{id}` |
| `backend` / `voice` / `speed` / `format` | — | 实际生效参数（`format` 固定 `wav`） |
| `bytes` / `durationMs` / `chars` | number | 音频大小、合成耗时、字符数 |
| `cached` | bool | 是否命中缓存 |
| `sha256` | string | 音频 SHA-256 |
| `dataBase64` | string（可选） | 仅 `includeData=true` 且原始音频 ≤ 180 KiB 时返回（base64 后约 ≤ 240 KiB，低于宿主 256 KiB 响应上限） |
| `inlineNote` | string（可选） | 超过内联上限时的说明（此时请改用更短文本或读取 `audioId`） |

插件互调允许的操作（`X-LWT-Caller-Plugin` 存在时仅以下可用，其余返回 `403 forbidden_caller`）：

| 方法/路径 | 用途 | 成功响应 |
| :--- | :--- | :--- |
| `GET /health`、`GET /api/health`、`GET /api/status` | 就绪与后端状态 | `Status` |
| `GET /api/meta` | 后端、提供方、限额范围、试听样例 | JSON |
| `GET /api/voices?backend=`（query 仅作提示，响应含 `byBackend`） | 音色列表 | `VoicesResponse` |
| `POST /api/synthesize` | 合成 WAV（文本/音色/语速/后端/`includeData`） | `200 SynthesisMeta` |
| `POST /api/preview` | 短句试听（未给文本时按音色自动选英/中样例） | `200 SynthesisMeta` |
| `GET /api/audio/{id}`、`HEAD /api/audio/{id}` | 读取缓存音频，支持 `Range: bytes=start-end` → `206` | `audio/wav` |
| `GET /api/audio/{id}/chunk?offset=&length=` | 分块读取缓存音频（`length` 默认 64 KiB、上限 96 KiB，base64 后约 ≤128 KiB，低于宿主 256 KiB 响应上限），返回 `{audioId, offset, length, totalBytes, sha256, eof, dataBase64}` | `200 AudioChunk` |

错误码（JSON `{error, code}`）：

| HTTP | `code` | 含义 |
| :--- | :--- | :--- |
| 400 | `invalid_request` | 参数非法（空文本、控制字符、语速越界、非 wav 格式、非法音色名等） |
| 401 | `unauthorized` | 缺少/错误 `X-LWT-Internal-Secret` |
| 403 | `online_disabled` | 请求了在线后端但 `onlineEnabled=false` |
| 403 | `forbidden_caller` | 插件调用方访问了管理类接口或调用方标识非法 |
| 403 | `csrf` | 跨站写请求 |
| 404 | `not_found` | 音频不存在或已清理 / 接口不存在 |
| 413 | `too_long` | 文本超过 `maxChars` |
| 422 | `not_configured` | 后端未配置（Piper 可执行文件/模型缺失、未保存在线 Key 等） |
| 429 | `busy` | 合成并发达到 `maxConcurrency` |
| 502 | `invalid_audio` / `upstream` / `backend_error` | 上游返回非 WAV、上游错误或本地合成失败（错误摘要已脱敏，不含 Key） |
| 504 | `timeout` | 超过 `timeoutSec` |

**daily-english 已接入（第二阶段）**：长文本（如整篇短文）按句/词边界切分为 ≤500 字符的有序分段（不截短内容），逐段调用 `api/synthesize`；内联 `dataBase64` 足够时直接使用，缺失时循环调用 `GET /api/audio/{id}/chunk` 分块拉取并校验总长与 SHA-256，最后在 daily-english 状态目录合并为单个 WAV 并缓存（`media/YYYY-MM-DD-<key>.wav`，0600）。`online_disabled` / `not_configured` / `busy` / 超时等错误仅标记该段失败并回退浏览器本地朗读。宿主互调 30s 超时与 256 KiB 响应上限均被每段合成与分块读取规避。平台会话/管理员还可访问 `GET/PUT /api/settings`、`GET /api/credentials`、`PUT /api/credentials/{provider}`、`DELETE /api/cache`、`GET /api/logs`。

## 3.1 六后端与自动降级（阶段 1 后端）

| 后端 ID | 类型 | 默认 | 说明 |
| :--- | :--- | :--- | :--- |
| `piper` | 本地 CLI | 启用 | 默认后端，离线零外发 |
| `kokoro` | 原生本地 ONNX | 启用 | 通过插件私有 `python3 -I` 子进程运行 `kokoro-onnx`，每次合成结束即退出释放内存；路径严格限定在 Kokoro 模型目录内 |
| `local-openai` | 本机回环 | 启用 | 自部署 OpenAI 兼容服务（如 Kokoro-FastAPI） |
| `edge-tts` | 非官方在线 | **默认关闭** | `edge-tts` CLI 生成 MP3 → `ffmpeg` 转 24 kHz 单声道 PCM WAV；须同时 `onlineEnabled=true` 与 `edgeTTS.enabled=true` |
| `openai-compatible` | 在线（付费） | 默认关闭 | 需显式开启在线合成 + 保存 Key |
| `azure` | 在线（付费） | 默认关闭 | 需显式开启在线合成 + 保存 Key |

- 手动切换：`PUT /api/settings {"backend":"kokoro"}`；在线/付费后端在未启用时无论单次请求如何指定都返回 `403 online_disabled`。
- 自动降级：`fallbackEnabled`（默认 `true`）+ `fallbackOrder`（默认 `["piper","kokoro","local-openai"]`）。仅当主后端出现后端类失败（`BackendError`/`NotConfiguredError`/`TimeoutError`/`UpstreamError`/`InvalidAudioError`）时按顺序尝试；参数/策略错误不降级；`fallbackOrder` 中不允许未启用的在线后端；**在线/付费后端（在线 OpenAI 兼容、Azure）永远不会被隐式降级使用**；显式指定在线后端的单次请求失败也不降级；请求可传 `"noFallback": true` 关闭该次降级。降级成功时 `SynthesisMeta.fallbackFrom` 记录原后端。
- Edge TTS 参与回退须**显式授权**：除 `onlineEnabled=true` 与 `edgeTTS.enabled=true` 外，还须设置 `edgeTTS.allowFallback=true`（默认 `false`）；未授权时即使写入 `fallbackOrder` 也会被 `400` 拒绝，运行时也会跳过。控制台「自动降级优先级」支持上移/下移/移除/添加；在线/付费后端不提供添加入口。
- 浏览器本机试听兜底：控制台内提供基于浏览器 `SpeechSynthesis` 的**仅客户端**本机朗读（可选中/英文浏览器音色、语速，完全不经过服务端、不上传文本）；服务端不把它当作后端，`/api/status` 与 `/api/meta` 不包含该“后端”。浏览器不支持时明确隐藏/提示，不伪装服务端能力。
- `GET /api/status` 额外返回 `fallbackEnabled`、`fallbackOrder`，各后端含 `online`、`paid`、`running`、`memoryBytes`。

## 3.2 模型管理 API（Piper / Kokoro，仅平台管理员）

可信目录文件：`{stateDir}/catalogs/piper.json`、`{stateDir}/catalogs/kokoro.json`，格式：
```json
{"version":1,"engine":"piper","entries":[{"id":"en_US-lessac-medium","version":"1.0.0","source":"https://example.com/voices","license":"CC-BY 4.0","files":[{"name":"en_US-lessac-medium.onnx","url":"https://example.com/en_US-lessac-medium.onnx","sha256":"<64 hex>","size":123}]}]}
```
- 目录校验：条目 ID 合法且唯一、`version`/`source` 必填、文件名无路径分隔符与 `..`、扩展名限定（Piper `.onnx`/`.onnx.json`，Kokoro `.onnx`/`.bin`）、下载地址必须公网 https（不允许 userinfo/query/fragment）、`sha256` 64 位小写十六进制、单文件 ≤ 512 MiB、总存储 ≤ 2 GiB。
- **内置真实默认目录（开箱即用）**：当 `{stateDir}/catalogs/piper.json` / `kokoro.json` 不存在时，服务内置经官方源实测校验的默认条目（**管理员本地目录文件存在时始终优先并完整覆盖内置条目**）：
  - Piper `en_US-lessac-medium`（来源 `huggingface.co/rhasspy/piper-voices` `main` 提交 `6f75de4`）：`en_US-lessac-medium.onnx`（63,201,294 字节，SHA256 `5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f`，与 HF API LFS oid 一致）、`en_US-lessac-medium.onnx.json`（4,885 字节，SHA256 `efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0`）。
  - Kokoro `v1.0-int8`（来源 `github.com/thewh1teagle/kokoro-onnx` release `model-files-v1.0`）：`kokoro-v1.0.int8.onnx`（92,361,271 字节，SHA256 `6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb`；GitHub API `digest` 字段为空，哈希由本机下载官方文件实算）、`voices-v1.0.bin`（28,214,398 字节，SHA256 `bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d`）。
  - 以上四个文件均仅在私有临时目录下载并做大小与 SHA256 校验，未执行、未放入仓库；未联网核实的其它版本/哈希一律不编造。
- **下载重定向严格限定**：模型下载客户端默认拒绝全部重定向；**仅对上述内置可信源清单中的精确文件 URL** 允许严格 HTTPS 的官方 CDN 跳转（GitHub Release → `release-assets.githubusercontent.com/github-production-release-asset/...`；Hugging Face → `huggingface.co/api/resolve-cache/models/rhasspy/piper-voices/...`、`us.aws.cdn.hf.co/xet-bridge-us/...`、`cdn-lfs*.hf.co/rhasspy/piper-voices/...`），最多 3 跳，每跳仍经过拨号期 SSRF 公网 IP 过滤并禁用代理环境变量；管理员自定义目录来源或其它任何域名/路径/协议跳转仍被拒绝，不放开其它出站。
- **管理员生成工具**（仅在需要自定义条目时）：`local-tts catalog --state-dir <stateDir> --engine piper|kokoro --id <id> --version <ver> --source <url> --dir <本地目录> --files a.onnx,b.json [--license ...] [--url https://example.com/]`（仅计算大小与 SHA256，不改动原文件；生成后该引擎目录文件即完整覆盖内置默认条目）。
- 接口（均仅平台会话/管理员；受信任插件调用方返回 `403 forbidden_caller`；写请求受同源 CSRF 保护）：
  - `GET /api/models`：引擎、各模型 `installed/enabled/active/sizeBytes/memoryBytes/running/status`、总占用与上限、目录路径，以及 `download`（最近一次下载进度 `{engine,id,state,bytesDone,totalBytes,percent,error,updatedAt}`，无下载时为省略）。
  - `POST /api/models/{engine}/download` body `{"id":"..."}`：流式下载到临时文件并同步记录进度，校验大小与 SHA256 后原子重命名（0600）；**已存在同名但内容不同的文件拒绝覆盖**；失败清理临时文件；同一时间仅一个下载。控制台在下载期间轮询 `/api/models` 显示进度条与失败原因。
  - `POST /api/models/{engine}/{id}/activate`：校验全部文件 SHA256 后切换默认音色（Piper）或模型/音色文件（Kokoro）并标记启用。
  - `POST /api/models/{engine}/{id}/disable`：移出启用列表；若为当前激活模型则清除默认。
  - `DELETE /api/models/{engine}/{id}`：仅删除可信目录登记且位于插件私有模型目录内的文件；激活或已启用状态拒绝；非可信目录的手动模型（`status=unverified`）永不删除；不触碰其它文件与配置；若配置中的模型目录被改为非插件私有目录，所有模型读写/删除操作直接拒绝。
  - `POST /api/models/{engine}/release`：终止该引擎按需子进程并释放内存。
- 状态持久化：`{stateDir}/models_state.json`（0600）；子进程通过进程组跟踪，超时/取消时整组终止。

## 4. 控制台功能（完整中文响应式控制台）

- **配置与合成**：默认后端（六后端选择）与限额（文本/超时/并发/时长/缓存/语速）、Piper/Kokoro ONNX/本机 OpenAI 兼容/Edge TTS/在线 OpenAI 兼容/Azure 各后端参数、显式“允许在线合成”开关、Edge TTS 启用与“授权参与自动降级”开关、凭据保存（只显示尾号，留空清除）、文本合成（选音色、调语速、播放/停止、显示降级来源）、试听当前音色、浏览器本机朗读兜底、音频缓存统计与清空。
- **自动降级优先级**：`fallbackEnabled` 开关 + 有序列表（上移/下移/移除/添加）；在线/付费后端禁止加入；Edge TTS 仅在显式授权后出现并标注“在线·已授权”。
- **音色试听**：`#/voices` 与深链 `#/voices/{voiceId}`；按后端切换中/英文音色卡片，逐个试听并播放；服务端不可用时可直接使用同页的浏览器本机朗读（仅客户端）。
- **模型管理**：`#/models` 展示 Piper/Kokoro 可信目录模型（版本、许可、文件大小与 SHA256 摘要、状态、当前激活、运行中内存）；下载安装（进度条/百分比/失败原因）、校验并激活、停用、卸载（二次确认弹窗，仅可信目录文件）、释放运行内存；手动模型标注“不可卸载”。
- **状态与日志**：`#/status` 展示六后端就绪状态、在线/付费/本地标识、运行中进程与内存、自动降级顺序、缓存与限额、并发计数、脱敏日志。
- 响应式：窄屏单列、控件最小高度 42px、键盘可聚焦；无外部资源，CSP 为 `default-src 'self'`；`local-tts catalog` 生成工具与模型接口不会返回任意命令执行或任意路径删除能力。

## 5. 具体安装配置说明

### 5.1 Piper（默认本地路径，推荐）

1. 获取适用于 Alpine/musl 的 Piper 静态二进制并安装到系统 PATH 中（命令名固定为 `piper`，如 `/usr/local/bin/piper`；具体 release 资产名与校验值**待按实际版本核实**，本轮不安装系统依赖、不提交二进制）：
   ```sh
   # 示例：管理员自行将 piper 静态二进制放到 PATH 目录并 chmod +x
   # 模型可直接在控制台「模型管理」下载内置可信目录 en_US-lessac-medium，
   # 或手动将 <voice>.onnx 与 <voice>.onnx.json 放入 $STATE_DIR/models/（插件私有目录）
   ```
2. 控制台「配置与合成」：
   - Piper 命令名：**固定白名单**，仅允许 `piper`（从 PATH 查找）；禁止任意路径及白名单外命令（服务端与前端双重校验）。
   - 模型目录：仅允许插件私有目录 `{stateDir}/models`（默认值），修改为其它路径会被拒绝。
   - 默认音色：如 `en_US-lessac-medium`（对应 `en_US-lessac-medium.onnx` 与 `.onnx.json`），或经「模型管理」激活可信目录模型。
   - 说话人编号：单说话人模型保持 `-1`。
3. 保存后「状态与日志」中 `piper` 应显示“可用”。合成文本上限默认 1200 字符，输出 WAV 存入 `{stateDir}/cache`。

### 5.2 本机 OpenAI 兼容语音服务（如 Kokoro-FastAPI）

- 在容器内或同一回环网络自行启动服务（示例：`http://127.0.0.1:8880/v1`，`model=kokoro`，`voice=af_heart`）。
- 控制台填写 Base URL（仅允许回环地址）与默认音色，可选保存该服务的 Key。
- 本后端属于本地路径（不对外发送），但需用户自行承担该服务的安装与资源占用。

### 5.2.1 原生本地 Kokoro ONNX

1. 在容器/宿主准备 Python 环境并安装 `kokoro-onnx`（`pip install kokoro-onnx`，插件不自动安装依赖、不内置模型）。
2. 将 `kokoro-v1.0.onnx` 与 `voices-v1.0.bin` 放入 `{stateDir}/kokoro/models`（或由管理员生成可信目录后经 `/api/models/kokoro/download` 下载）。
3. 配置 `kokoro.python`（默认 `python3`，**固定白名单**：仅 `python3` / `python`，禁止任意路径及其它 PATH 命令）、`modelDir`（仅允许插件私有目录 `{stateDir}/kokoro/models`）、`modelFile`、`voicesFile`、`defaultVoice`（默认 `af_heart`）。
4. 每次合成启动私有 `python3 -I` 子进程（仅标准库内嵌脚本，不写 `.pyc`，不读用户 site），完成后退出，内存自动释放；状态页显示运行数与 RSS。

### 5.2.2 Edge TTS（非官方在线，默认关闭）

1. 需系统已安装 `edge-tts` CLI 与 `ffmpeg`（配置 `edgeTTS.binary` / `edgeTTS.ffmpeg`，**固定白名单**：仅允许 `edge-tts` / `ffmpeg`，禁止任意路径及其它命令）。
2. 同时设置 `onlineEnabled=true` 与 `edgeTTS.enabled=true` 后才可显式选用；**默认不会参与自动降级**。如确需让 Edge 参加回退，还须显式设置 `edgeTTS.allowFallback=true` 并加入 `fallbackOrder`（控制台“授权 Edge TTS 参与自动降级”开关，默认关闭）。未授权时不会被隐式使用。
3. 文本写入私有临时目录中的 `0600` 文件（`input.txt`），通过 `--file` 传给 `edge-tts`，**绝不出现在命令行参数中**（避免进程列表/日志泄露）；不经过 Shell 拼接。输出 MP3 到私有临时目录，由 `ffmpeg` 转为 24 kHz 单声道 16-bit PCM WAV 后校验；临时目录用后即删。

### 5.3 在线 OpenAI 兼容 / Azure Speech（默认关闭）

1. 勾选“允许在线合成（默认关闭）”，选择后端并保存。
2. 在线 OpenAI 兼容：Base URL 必须为 https 公网地址（禁止内网/回环/userinfo/查询参数/片段）；保存对应 API Key。
3. Azure Speech：填写区域（如 `eastasia`）或完整端点，默认音色如 `en-US-JennyNeural`；保存 Azure Key。
4. 更换地址/区域会清空对应旧凭据，需重新录入。
5. 成本控制：文本上限、时长上限、并发上限与缓存会共同限制重复计费调用。

## 6. 数据、安全与回退

- 状态目录 `{stateDir}`（0700）：`config.json`（0600，不含密钥）、`secrets.json`（0600）、`models/`、`cache/`（`index.json` + `<64hex>.wav`，0600）、`tmp/`。
- 入站：`/api/*` 与 `/health` 恒定时间校验 `X-LWT-Internal-Secret`；写请求校验同源（`Sec-Fetch-Site`/`Origin`）；静态资源无需密钥但不含数据。
- 出站：无隐式外发；在线后端默认关闭；SSRF 拨号期过滤 + 禁重定向 + 忽略代理环境变量；日志与错误摘要脱敏。
- 回退：保留上一版插件目录/二进制并重启插件进程；数据格式向后兼容。若需关闭全部外发，将后端切回 `piper`、取消“允许在线合成”并关闭 Edge TTS/取消其回退授权，同时清空自动降级列表中的在线项。调用端（daily-english / 浏览器）在服务端不可用时回退浏览器 `speechSynthesis`（仅客户端本机朗读，不伪装服务端后端）。卸载前先在控制台清空缓存；模型与二进制由管理员自行清理，插件不提交、不自动下载。
- 安全边界：设置接口拒绝任意命令路径与白名单外命令（固定白名单：`piper`；`python3`/`python`；`edge-tts`；`ffmpeg`）与任意模型目录（仅允许插件私有目录）；模型下载默认禁重定向，仅内置可信源精确 URL 允许官方 CDN 跳转（见 3.2）；模型删除仅限可信目录登记文件并拒绝符号链接/非普通文件/私有目录外路径；Edge TTS 文本经临时文件传递。
- 排障：
  - `422 not_configured`：检查 Piper 路径/模型目录是否有 `.onnx` 与 `.onnx.json`，或在线 Key/区域是否保存。
  - `403 online_disabled`：未开启“允许在线合成”。
  - `502 invalid_audio`：上游未返回 PCM WAV（确认 `response_format=wav` 或 Azure 输出格式）。
  - `429 busy`：并发已满，稍后重试或降低 `maxConcurrency` 风险。
  - 页面 `401`：会话失效或未经平台 Ingress；重新登录并从插件中心打开。

## 7. 已验证与待验证

- 已通过自动化测试：`go -C plugins/local-tts test ./...`（WAV 校验、SSRF/拨号拦截、LRU 缓存、Piper 假 CLI 参数与错误、Kokoro 假 Python 子进程/超时进程组清理、Edge TTS 假 CLI + ffmpeg 流程与默认关闭拒绝、OpenAI 兼容与 Azure 协议 mock、六后端默认禁止外发、降级优先级/策略/不隐式使用付费后端、模型管理生命周期（下载校验/拒绝覆盖/激活/停用/卸载/保护手动文件/目录校验/生成工具）、限额/并发/超时、凭据 0600 与端点变更清空、鉴权/CSRF/插件调用方限制、Range/HEAD/清缓存、分块音频读取与边界校验、端到端 mock）与 `node --test tests/frontend/local-tts.test.mjs`（子路径/Assets 挂载解析、深链路由、真实 DOM 事件、凭据不回显、缓存清理、清单契约）。
- 已核实（第二阶段）：`local-tts catalog` 生成流程（`service.GenerateCatalog`）已通过 Go 单元测试验证：会校验引擎/ID/version/source/扩展名/文件存在与普通文件、计算真实大小与 SHA256、合并写入 `{stateDir}/catalogs/{engine}.json`（0600），Kokoro 条目要求同时包含 `.onnx` 与 `.bin`；Piper/Kokoro 模型管理全生命周期（下载进度、SHA256 校验、激活、停用、卸载、释放内存）与前端控制台交互均有自动化测试覆盖。控制台、fallback 优先级、Edge 显式回退授权、浏览器本机朗读兜底与模型管理页面已适配并测试。
- 已核实（收尾轮，2026-12-25）：
  - 官方模型文件实测（仅私有临时目录下载 + 大小/SHA256 校验，未执行、未入仓）：Kokoro `kokoro-v1.0.int8.onnx` 92,361,271 字节 / `6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb`，`voices-v1.0.bin` 28,214,398 字节 / `bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d`（GitHub API `digest` 为空，以实算为准）；Piper `en_US-lessac-medium.onnx` 63,201,294 字节 / `5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f`（与 HF API LFS oid 一致），`.onnx.json` 4,885 字节 / `efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0`。
  - 内置默认可信目录（`builtin_catalogs.go`）与管理员目录优先覆盖、下载重定向严格官方 CDN 白名单 + 拨号 SSRF 保护、固定命令白名单（`piper`；`python3`/`python`；`edge-tts`；`ffmpeg`）均已实现并有单元/前端测试。
  - 真实下载链路尚未在插件进程内实测（本轮禁止本地构建/部署与系统安装，仅以 curl 校验官方文件与重定向形态；Go 测试覆盖重定向白名单与拨号拦截）。
- 待验证（受本轮“禁止系统安装、真实收费调用、本地构建与模型下载”约束）：真实 Piper 二进制/模型在 Alpine 容器中的实际安装命令、版本与性能；真实 `kokoro-onnx` Python 包与 Kokoro v1.0 模型在 Alpine 的可用性、内存与耗时；真实 `edge-tts` CLI（含 `--file` 参数版本兼容性）与 `ffmpeg` 的输出与延迟；其它未实测版本的官方 SHA256/大小（**未编造**，需管理员核实后通过目录生成工具写入）；Kokoro-FastAPI 在 Alpine 的部署可行性；真实在线 OpenAI 兼容/Azure 账户的计费与延迟；宿主真实 Ingress 与插件中心中的浏览器端到端验收。
