# 前端 UI 通用助手多模态附件与图片预览：可行性调研与架构实施方案

> 范围：`plugins/ui-assistant`（Go 原生插件）、`plugins/ai-gateway`（协议网关）、`src/LinuxWebTool.WebHost/wwwroot/app/assistant`（宿主前端助手面板）及宿主既有预览基础设施。
> 方法：只读核实源码与现有契约；业界方案属于公开资料层面的工程对比（标注为「业界公开资料，未在本次在线核验」）。
> 约定：`已核实` 均给出本仓库路径与行号；`工程推断`、`待验证项` 单独标注。文中不含任何真实密钥或线上地址。

---

## 0. 结论摘要（决策速览）

| 问题 | 结论 |
| :--- | :--- |
| 是否需要做？ | **需要，但应聚焦“高价值最小集”**：图片粘贴/上传 + 客户端压缩 + 灯箱预览；纯文本/代码/日志/配置文件附件。不需要视频、音频、任意二进制、服务端 OCR/PDF 渲染管道。 |
| 现有基础设施可用度 | **中高**。宿主已有成熟图片预览交互范式（`MediaPreviewPane` 的缩放/旋转/平移/双指手势、`FilePreviewModal` 的分发逻辑）与 Markdown 渲染器；`api/client.js` 已有 `httpUpload`；`ui-assistant` 内部消息模型目前是“纯字符串”，无附件字段；`ai-gateway` 已实现图片 canonical 模型与跨协议转换（仅 base64 data URL，明确拒绝远程 URL）。 |
| 最大缺口（必须改代码） | 1）`provider.Message.Content` 为 `string`，无多模态 parts；2）`/api/sessions/{id}/messages` 请求体上限 1 MiB，且 body 只有 `text/page`；3）`StartTurn` 强制文本非空且 ≤8000B；4）历史/transcript 会把内容截断到 16 KiB 并脱敏，不能直接存 base64；5）上下文压缩与 token 估算不识别图片；6）前端 Composer 未处理图片粘贴/文件选择/拖拽，消息气泡只渲染文本。 |
| 推荐路线 | **零第三方依赖原生方案**。不引入 `viewerjs`/`photoswipe`/`uppy`/`pdfjs-dist`/`mammoth`；前端受“零构建、vendor 本地 ESM、`FE-*` 门禁”约束，新增依赖成本大于收益。灯箱与压缩用浏览器原生 API（`ClipboardEvent`、`DataTransfer`、`createImageBitmap`+`<canvas>`、`FileReader`、Vue `Teleport`）。 |
| 分期建议 | **P0** 客户端读取/压缩/内联 data URI + 轻量灯箱 + 文本类附件 + 服务端校验与脱敏 + 多模态 payload；**P1** 服务端附件存储（`attachmentId` 引用）、历史缩略图回放与磁盘 TTL、网关跨协议适配加固与契约测试；**P2** 站内文件“发送给助手”、快捷截屏、PDF/DOCX 按需解析。 |
| 风险红线 | SVG 严禁按 HTML/图片内联渲染；严禁接受/透传远程 `image_url`（SSRF）；文本附件送模型前服务端强制 `policy.RedactString`，并阻断私钥块等脱敏盲区；魔数校验 + 允许列表 MIME；数量/体积/TTL 上限；压缩历史时剔除旧图片 base64 仅留文本占位。 |

---

## 1. 必要性与场景价值评估（是否需要？）

### 1.1 LWT 运维/开发控制台的真实高价值场景

| 场景 | 附件形态 | 价值 | 结论 |
| :--- | :--- | :--- | :--- |
| 页面样式异常、布局错位、弹窗裁切 | 截图粘贴（PNG/JPEG 位图） | 助手直接“看”页面，比口头描述路由/DOM 快得多；LWT 已有 `ui.*` 工具与页面上下文，视觉输入补齐信息盲区 | **刚需（P0）** |
| 粘贴 Docker / systemd / 构建报错日志 | 文本附件（`.log`/`.txt`）或直接粘纯文本 | 日志常 >8000B，当前 `MaxUserTextBytes=8000` 只能截断/分包；文件附件可走允许列表 + 脱敏 + 截断 | **刚需（P0）** |
| 上传 `plugin.json`、`yaml`、`json`、`ini`、脚本片段让助手诊断 | 纯文本/代码/配置附件 | 避免手动复制破坏排版；但必须过脱敏与私钥/密钥黑名单 | **高价值（P0）** |
| 上传报错截图 + 对应日志文件组合提问 | 图片 + 文本混合 | 图片定位现象，文本提供堆栈；是最典型的排障组合 | **刚需（P0 同轮多附件）** |
| 站内文件直接“发送给助手” | 引用服务器文件路径 | 减少本地下载再上传；涉及权限边界与读取范围，工作量较大 | **P2** |
| 快捷截屏（当前页面/区域） | 截图 | 与手动截图粘贴重叠，可作为 P2 增益 | **P2** |
| 视频/音频/压缩包/任意二进制/HEIC | — | 模型价值低、体积/编解码复杂，浏览器兼容性差 | **过度设计（不做）** |
| 服务端 OCR / PDF 渲染管线 / 文档 RAG | — | 引入重型依赖或外部服务，破坏 Native/Go 插件轻量性 | **过度设计（P2 前不做）**；PDF 最多按需抽文本 |

### 1.2 判断

- **值得做**：图片粘贴/上传 + 预览 + 文本/代码/日志/配置附件，能直接提升排障效率，且大部分可在零第三方库前提下完成。
- **不值得做**：大视频、任意二进制、服务端 OCR、复杂文档解析管线。PDF/DOCX 解析放到 P2 以最低成本评估。

---

## 2. 只读核实现有链路缺口

### 2.1 `ui-assistant` 消息模型与入口

| 事实 | 证据 |
| :--- | :--- |
| 内部 `provider.Message` 只有 `Content string`，无图片/附件字段；`ChatRequest.Messages []Message` | `plugins/ui-assistant/internal/provider/provider.go:33-51` |
| 出站 `wireMessage.Content` 已是 `any`，但 `buildPayload` 只传 `m.Content` 字符串 | `plugins/ui-assistant/internal/provider/provider.go:150-156`、`:239` |
| 出站请求固定打 `POST {baseUrl}/chat/completions`（OpenAI 兼容 SSE） | `plugins/ui-assistant/internal/provider/provider.go:104-110`、`:318` |
| 用户文本上限 `MaxUserTextBytes = 8000`，`StartTurn` 校验非空且 ≤8000B，无附件参数 | `plugins/ui-assistant/internal/agent/agent.go:27`、`:198-205` |
| `runTurn` 把用户文本 `policy.RedactString` 后追加 `page_context`，构造纯文本 `provider.Message{Role:"user", Content: safeText}` | `plugins/ui-assistant/internal/agent/agent.go:569-587` |
| `buildRequest` 对历史每条消息再次 `policy.RedactString(m.Content)`，不处理附件 | `plugins/ui-assistant/internal/agent/agent.go:794-820` |
| HTTP 路由无附件上传/读取端点；`POST /api/sessions/{id}/messages` body 仅 `clientId/text/page` | `plugins/ui-assistant/internal/server/server.go:176-206`、`:707-732` |
| 请求体统一上限 `maxRequestBodyBytes = 1 << 20`（1 MiB），通过 `http.MaxBytesReader` 约束 | `plugins/ui-assistant/internal/server/server.go:41`、`:258-269` |
| 历史接口返回 `history.Record` 列表（文本记录），无附件元数据 | `plugins/ui-assistant/internal/server/server.go:854-915` |
| transcript 以 `provider.Message` 为单位持久化，`sanitizeTranscriptMessage` 将内容截断到 `16 KiB` 并脱敏 | `plugins/ui-assistant/internal/history/transcript.go:18-24`、`:214-232` |
| transcript 读取扫描器缓冲上限 8 MiB；每 session 最多 200 条、最多保留 20 个 session | `plugins/ui-assistant/internal/history/transcript.go:18-22`、`:93-99` |
| 脱敏基于正则：JWT、Bearer、Cookie、Authorization、key=value 密钥、`sk-` | `plugins/ui-assistant/internal/policy/policy.go:131-136`、`:164-178` |
| 上下文压缩仅识别 `Content` 文本与 tool_calls；微压缩只折叠 `role == "tool"` 的大结果；摘要生成只喂文本 | `plugins/ui-assistant/internal/compact/compact.go:114-138`、`:240-274`、`:334-374` |
| 已有 `calibrationRatio`、`lastPromptTokens` 字段可承接图片 token 校准 | `plugins/ui-assistant/internal/agent/agent.go:92-108` |

**结论（工程推断）**：当前全链路是“单字符串文本对话”。要做多模态，必须同时改：`provider.Message` 结构、`buildPayload`、`StartTurn`/`runTurn`、`buildRequest`、HTTP body 上限与契约、transcript/历史投影、`compact` 估算与裁剪、前端 Composer/消息气泡/transport。

### 2.2 `ai-gateway` 图片协议支持现状

| 事实 | 证据 |
| :--- | :--- |
| canonical 模型已有 `Image{MediaType, Data}` 与 `Message.Images []Image` | `plugins/ai-gateway/internal/protocol/canonical.go:50-53`、`:68-74` |
| `ParseDataURL` 只接受 `data:...;base64,`；远程 URL 明确返回 `unsupported_content` | `plugins/ai-gateway/internal/protocol/canonical.go:224-242` |
| OpenAI Chat 解析 `image_url`（对象或字符串）→ `ParseDataURL`；编码固定输出 base64 data URL 的 `image_url` | `plugins/ai-gateway/internal/protocol/openai.go:149-184`、`:228-244` |
| OpenAI Responses 解析 `input_image` → `ParseDataURL` | `plugins/ai-gateway/internal/protocol/openai_responses.go:208-246` |
| Anthropic 解析 `image.source.type=base64`；`type=url` 拒绝；`document` block 拒绝 | `plugins/ai-gateway/internal/protocol/anthropic.go:63-101`；编码输出 `media_type` base64 块 `:204` |
| Gemini 解析 `inlineData`；`fileData` 拒绝；编码输出 `inlineData` | `plugins/ai-gateway/internal/protocol/gemini.go:98-108`、`:209-214` |
| 已有跨协议图片单测（OpenAI Chat / Responses / Anthropic / Gemini 互转、远程 URL 拒绝） | `plugins/ai-gateway/internal/protocol/protocol_test.go:30-60`、`:159-183`、`:214-218`、`:239-240`、`:504-549`、`:824-828` |
| 网关默认 `MaxBodyBytes = 16 MiB`（允许 1 KiB–256 MiB），超限返回 413 `request_too_large` | `plugins/ai-gateway/internal/config/config.go:34`、`:53-54`；`plugins/ai-gateway/internal/proxy/proxy.go:213-220` |
| 同协议路径直接 `RewriteModel`（OpenAI Chat / Anthropic / Responses）或原样透传（Gemini），**不做内容校验**；跨协议才走 canonical 解码/编码 | `plugins/ai-gateway/internal/proxy/proxy.go:297-390` |
| 网关会一次性 `io.ReadAll` 读入请求体 | `plugins/ai-gateway/internal/proxy/proxy.go:214-216` |

**结论**：
- **跨协议图片适配已基本具备**：base64 图片经网关从 OpenAI Chat 转 Anthropic/Gemini 有代码与单测支撑（已核实）。
- **同协议透传存在旁路**：`RewriteModel` 仅改 model，若客户端传远程 `image_url`，网关不会拦截；不过 `ui-assistant` 自身应只生成 `data:` URI（推荐），并在 P1 评估是否给网关同协议路径加远程 URL 拒绝（工程推断，待验证是否需要）。
- **网关 16 MiB 上限**：对经过客户端压缩后的截图（目标 ≤1.5 MiB/张，4 张）有充足余量（工程推断）。
- **待验证项**：`ui-assistant` 的 `BaseURL` 是否指向 LWT `ai-gateway`（或直连上游）；若直连外部 OpenAI 兼容服务，多模态仅依赖 `ui-assistant` 自己发出的 `image_url` data URI。

### 2.3 宿主前端助手 UI 与预览基础设施

| 事实 | 证据 |
| :--- | :--- |
| Composer 仅处理 `text/plain` 粘贴；`MAX_TEXT_BYTES = 8000`；无 `<input type=file>`、无 drop、无附件状态；提交要求文本非空 | `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantComposer.js:6`、`:28`、`:72-83`、`:110-131` |
| 发送请求 body 仅 `{ clientId, text, page }` | `src/LinuxWebTool.WebHost/wwwroot/app/assistant/transport.js:129-133` |
| 用户消息仅 `{ id, role, text, messageId }`，排队项只有 `text` | `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelSession.js:246`、`:272-274` |
| 用户气泡只渲染 `msg.text`；编辑态为纯文本框 | `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantMessages.js:106-121` |
| 助手消息走本地零依赖 Markdown 渲染器；Markdown 图片语法被降级为外链链接，`data:` 链接被 `sanitizeUrl` 拦截 | `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantMarkdown.js:1-20`、`:29-34` |
| 宿主已有完整图片预览交互：缩放、旋转、平移、双指缩放、原图/缩略图切换、相邻图片切换 | `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/MediaPreviewPane.js:30-70` |
| 文件预览按后缀分发 image/pdf/video/audio、code/json/markdown/hex，并用 `API.files.download`/`API.files.thumbnail` 鉴权地址 | `src/LinuxWebTool.WebHost/wwwroot/app/components/FilePreviewModal.js:12-27`、`:101-120`；`MediaPreviewPane.js:43-46` |
| `FilesView` 选中图片/PDF 等文件后打开预览弹窗 | `src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js:455`、`:1037-1044` |
| `api/client.js` 提供 `httpUpload(url, { file })`（单文件 multipart）与 `httpDownload` | `src/LinuxWebTool.WebHost/wwwroot/app/api/client.js:163-199`、`:207+` |
| `vendor/` 仅有 Vue、Vue Router、Monaco、Tailwind、uPlot、xterm、devtools-api；**无** viewerjs/photoswipe/pdfjs/mammoth/uppy | `src/LinuxWebTool.WebHost/wwwroot/app/vendor/` 目录 |
| `frontend-gate.cjs` 关键约束：`fetch` 仅允许 `api/client.js`；禁止业务组件裸 `<a>` 下载；非 views 文件 ≤400 行、views ≤2000 行；`fixed inset-0` 需 `role="dialog"`/`aria-modal`/`aria-label`、允许类 `@click.self` 或锁定标记、禁止非零外边距且必须有 `z-overlay..z-command` 海拔类；颜色/字号走设计令牌 | `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs:6-55`、`:332-338`、`:700-730`、`:440-448`、`:775-785` |
| 存在两套助手界面入口：宿主 `wwwroot/app/assistant/` 与插件内 `plugins/ui-assistant/ui/index.html`（677 行）；验收用例覆盖宿主 `/app/assistant/*` 资产与插件 ingress `/plugins/ui-assistant/api/status` | `scripts/acceptance-cases.json:350-430`；`plugins/ui-assistant/ui/index.html` |
| 插件 ingress 为 subpath 代理、`platform_session` 鉴权、unbuffered 传输 | `plugins/ui-assistant/plugin.json:30-59` |

**结论（工程推断）**：
- 目标实现应落在宿主 `wwwroot/app/assistant/`（验收已覆盖、与宿主路由/暗色主题/门禁一致）；插件内 `ui/index.html` 是否为遗留控制台需在实施前用产品确认（**待验证项**）。
- 预览可复用交互设计，但不应直接依赖 `API.files.*`（附件不在文件管理路径下）；建议独立轻量 `AttachmentLightbox`（`Teleport` 到 body，复用 `MediaPreviewPane` 的手势/缩放思路但解耦数据源）。

### 2.4 宿主上传/请求体链路

- `httpUpload` 已存在，但只支持单文件且走 `fetch`（在 `client.js` 内，不触发 `FE-NO-FETCH`）。
- 宿主 ASP.NET 请求体大小限制未在本次核实（**待验证项**）：P0 若直接走 JSON 内联 base64，需确认 LWT 入口/反向代理/插件 ingress 的 body 上限是否 ≥ 目标值（建议 ≤8 MiB）。`ui-assistant` 当前硬上限 1 MiB（已核实）。

---

## 3. 基础设施复用与第三方库/业界方案对比

### 3.1 零依赖原生方案 vs 第三方库

| 能力 | 原生方案（浏览器 API） | 第三方库 | 推荐 |
| :--- | :--- | :--- | :--- |
| 图片粘贴 | `ClipboardEvent.clipboardData.items/files` 读取 `image/*`；保留现有 `text/plain` 逻辑 | 无必要 | **原生** |
| 拖拽/选择 | `DataTransfer`、`<input type="file" accept="image/png,image/jpeg,image/webp,.txt,..." multiple>` | `uppy` 太重、需构建/样式，违背零构建与 400 行门禁 | **原生** |
| 客户端压缩 | `createImageBitmap`（或 `Image`）+ `<canvas>` 等比缩放到长边 ≤2048（或 1568）→ `toBlob('image/webp', 0.85)` / `image/jpeg` 降级；透明图优先 WebP/PNG | `browser-image-compression` 增加 vendored 依赖与体积 | **原生** |
| 文本/日志读取 | `FileReader.readAsText` / `file.text()` + 后缀允许列表 + NUL/UTF-8 预检 + 大小上限 | 无必要 | **原生** |
| 图片灯箱 | Vue 组件 + `Teleport to="body"` + `fixed inset-0 z-overlay role="dialog"`，Esc/遮罩关闭、左右切换、缩放/平移、键盘可达 | `viewerjs`（UMD/需样式，交互偏相册）、`photoswipe`（ESM 但引入独立 CSS/体积） | **原生**（P0 轻量，若 P2 需要相册级手势再评估 photoswipe） |
| PDF 解析 | P2 再评估 | `pdfjs-dist`（大体积、worker、CSP 集成成本高） | **P2 评估，不默认引入** |
| DOCX 解析 | P2 再评估 | `mammoth`（浏览器/Node） | **P2 评估，不默认引入** |

**理由（已核实约束）**：项目明确零构建工具、vendor 本地 ESM、单文件行数与非标准依赖门禁严格（`frontend-gate.cjs`），且宿主所有现有能力（Markdown、预览、上传客户端）均为手写零依赖。新增库会带来 vendor 维护、许可证清单、样式令牌与门禁适配成本。

### 3.2 业界主流方案对比（公开资料层面的工程对比，未在线核验具体版本细节）

| 维度 | Open WebUI | LibreChat | LobeChat | ChatGPT / Claude Web | 本项目建议 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 附件传递 | 服务端存储文件，消息携带文件引用；图片转 base64/data URI 或可访问 URL 送模型 | 服务端上传，消息携带 `file_id` 引用；发送时组装 `image_url`（vision 模型） | 服务端上传到对象存储，消息携带附件元数据 | 服务端先上传拿文件 ID，消息引用；前端先压缩图片 | **P0 内联 data URI 起步；P1 服务端存储 + `attachmentId` 引用** |
| 图片传输格式 | base64/URL 混合，取决于模型 | 常见为 data URI | 常见为 URL 或 base64 | 客户端降采样后上传，服务端按模型要求转换 | **仅 data URI，禁止远程 URL** |
| 客户端处理 | 压缩/缩略图 | 图片缩放、格式处理 | 图片压缩、exif 处理 | 超限自动缩放 | **`createImageBitmap` + canvas 压缩，限制长边与字节** |
| 文档处理 | 文本抽取/RAG | 文本抽取、PDF 解析 | 文档解析/向量化 | 按需抽取/沙箱读取 | **P0 只允许纯文本类；P2 再评估 PDF** |
| Token 估算 | 文本 + 图片估算/按模型 | 按模型估算 + 图片 | 按模型估算 | 按 tiled 图片公式/官方口径 | **文本沿用现有估算；图片新增尺寸估算公式 + 运行时 `usage` 校准** |
| 历史回放 | 保留附件引用与缩略图 | 保留附件引用 | 保留附件引用 | 保留缩略图/引用，旧图片可在上下文压缩时降级 | **P0 仅当前会话内回放；P1 服务端存储后 transcript 仅存引用与缩略图** |
| 上下文压缩 | 裁旧消息/摘要，附件不重复膨胀 | 摘要 + 裁剪，旧图片移除/降级 | 摘要 + 裁剪 | 旧图片可能以占位符或降采样保留 | **裁剪旧轮次时剔除图片 base64，仅留文本占位** |

> 说明：上表为业界常见架构模式总结，用于方案取舍，不代表对特定版本源码的逐行核实。

### 3.3 Token 估算与降采样参考（工程估算，数值需以目标模型官方口径与真实 `usage` 校准）

- 现有文本估算：ASCII 每 4 字符约 1 token，非 ASCII 每字符约 1 token（`compact.go:112-127`）。
- 图片估算建议按“尺寸函数”粗估：
  - OpenAI 系常见高细节口径约 `85 + 170 × 512px tiles`（上限按模型缩放规则）；
  - Anthropic/Claude 系常见口径约 `width × height / 750`；
  - Gemini 系常见口径约每 tile 258 tokens。
- 以上数值为公开资料层面的近似，**实施时以配置常量表维护，并用网关/上游返回的 `promptTokens` 通过 `calibrationRatio`（`agent.go:103`）校准**。
- 降采样目标：长边 ≤2048px（兼顾清晰度与体积），单图压缩后目标 ≤1.0–1.5 MiB；对 4K 截图先缩边再转 WebP（质量 0.82–0.88），避免透明底变黑时改 PNG/JPEG 策略。

---

## 4. 安全、性能与契约设计

### 4.1 安全红线（必须落实）

1. **文件魔数（Magic Bytes）校验**
   - 服务端（P1 上传端点）与客户端预检均校验：PNG `89 50 4E 47 0D 0A 1A 0A`；JPEG `FF D8 FF`；WebP `RIFF....WEBP`；GIF `GIF87a/GIF89a`（若允许）。
   - 声明 MIME 必须与魔数嗅探一致；仅允许位图白名单 `image/png`、`image/jpeg`、`image/webp`（GIF 默认拒绝或仅静态展示，避免动画滥用）。
   - 文本类按扩展名 + 内容双校验：拒绝含 NUL 字节、非法 UTF-8 比例超标或疑似二进制。
2. **严禁 SVG 按 HTML/图片内联渲染防 XSS**
   - 图片附件白名单**不含** `image/svg+xml`；拒绝 HTML/XHTML/XML 作为图片。
   - 下载端点（P1）只对白名单位图返回 `Content-Type` 嗅探结果，并追加 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Content-Disposition: inline`（文件名 RFC 5987 编码）。任何附件均不得被当作 HTML/SVG 在宿主 DOM 直接 `innerHTML`。
   - 前端灯箱仅使用 `<img>` + 受控 `blob:`/`data:` URL（且 data URI 来自本地校验后生成），不复用 `v-html`。
3. **严禁远程 `image_url` 透传防 SSRF**
   - `ui-assistant` 发给模型的 `image_url.url` 只能是服务端校验过的 `data:image/...;base64,...`；显式拒绝 `http(s)://`、`file://`、相对 URL 等任何远程/非 data 形式。
   - `ai-gateway` 跨协议路径已拒绝远程 URL（`canonical.go:224-242`、`anthropic.go:77-78`、`gemini.go:106-108`，已核实）；同协议透传路径（`proxy.go:354-382`）未校验，P1 建议补一层“若请求体含非 data 的 image_url/fileData 则拒绝”的开关或说明文档，避免被当作 SSRF/URL 注入跳板。
4. **文本附件脱敏**
   - 服务端在写入历史、构造模型请求前，对文本附件正文强制 `policy.RedactString`（`policy.go:164-178`）并复用 `policy.TruncateString` 限长。
   - 针对当前正则盲区（已核实只覆盖 JWT/Bearer/Cookie/Authorization/`key=value`/`sk-`），新增硬阻断规则：检测 `-----BEGIN ... PRIVATE KEY-----` 私钥块、常见云密钥前缀、`.env` 文件名/内容中的敏感键；命中则拒绝或强制脱敏并在 UI 明示。
   - 文本附件一律作为“不可信数据”拼入用户消息（带 `[attached file: name, size, truncated]` 边界标记与提示词注入提醒），不提升为系统指令。
5. **数量/体积上限与配额**
   - 单轮图片 ≤4 张、单张原始 ≤10 MiB、压缩后 ≤1.5 MiB、长边 ≤2048px；单轮文本附件 ≤5 个、单文件原始 ≤256 KiB、送模型正文截断至 ≤32 KiB/文件、合计 ≤64 KiB。
   - P1 服务端：每会话附件配额（如 50 MiB）、单文件硬上限、磁盘 TTL（如 24h 定时清理）、删除会话联动清理；目录 `0700`、文件 `0600`；`attId` 使用高熵随机 ID 并做路径段白名单校验防路径穿越。
6. **错误与审计**
   - 拒绝时返回结构化错误码（`ATTACHMENT_UNSUPPORTED`、`ATTACHMENT_TOO_LARGE`、`ATTACHMENT_LIMIT`、`ATTACHMENT_MAGIC_MISMATCH`、`ATTACHMENT_FORBIDDEN`），不回报路径/内部栈；审计记录附件数量、类型、字节数、sha256 前 12 位，不记录正文或 base64。

### 4.2 架构图

```mermaid
flowchart LR
  subgraph Browser["浏览器 SPA (wwwroot/app/assistant)"]
    C["AssistantComposer\n粘贴/拖拽/选择"]
    P["AttachmentPipeline\n魔数预检/压缩/文本读取/脱敏预检"]
    S["AttachmentChips + Lightbox\nTeleport/灯箱预览"]
    T["transport.sendMessage\n+ attachments[]"]
  end

  subgraph Host["LWT WebHost / 插件 ingress"]
    I["platform_session 鉴权\nsubpath_proxy"]
  end

  subgraph Plugin["plugins/ui-assistant (Go)"]
    API["HTTP /api/sessions/{id}/messages\nPOST/GET attachments"]
    ST["AttachmentStore\nP0 内存/请求内联\nP1 磁盘+TTL+配额"]
    VAL["Validator\n魔数/大小/白名单/路径"]
    ENG["agent.Engine\nrunTurn/buildRequest"]
    POL["policy.RedactString\n+私钥/密钥阻断"]
    CMP["compact\n图片token估算/旧图占位"]
    HIS["history/transcript\n仅存文本投影+附件元数据"]
    PRV["provider.OpenAIClient\nwireMessage content parts"]
  end

  subgraph Gateway["plugins/ai-gateway"]
    GW["协议编解码\nparse data URL..."]
  end

  M["上游 LLM\n(OpenAI兼容/Anthropic/Gemini)"]

  C --> P --> S --> T --> I --> API
  API --> VAL --> ST
  API --> ENG
  ENG --> POL
  ENG --> CMP
  ENG --> HIS
  ENG --> PRV --> M
  I -.可选.-> GW --> M
```

### 4.3 时序图（上传/粘贴 → 预览 → 发送 → 多模态请求 → 历史回放）

```mermaid
sequenceDiagram
  participant U as 用户
  participant UI as AssistantComposer/Lightbox
  participant API as ui-assistant HTTP
  participant ENG as agent.Engine
  participant CMP as compact/history
  participant PROV as provider.OpenAI
  participant LLM as 上游模型

  U->>UI: 粘贴截图 / 选择文件 / 拖拽
  UI->>UI: 客户端校验魔数/大小，等比压缩(WebP/JPEG) 或读取文本(≤256KiB)
  alt P1 服务端存储模式
    UI->>API: POST /api/sessions/{id}/attachments (multipart)
    API->>API: 鉴权+魔数+大小+TXT脱敏+落盘(0600)
    API-->>UI: 201 {attachmentId, kind, mime, size, width, height, sha256, thumb?}
  else P0 内联模式
    UI->>UI: 生成 dataURL(压缩图) / 文本内容(≤32KiB)
  end
  UI->>UI: 显示附件 chip；点击图片打开灯箱(Teleport, role=dialog)
  U->>UI: 输入说明并发送
  UI->>API: POST /api/sessions/{id}/messages {text, page, attachments[]}
  API->>API: 校验 attachment 引用/内联，服务端复检魔数与限制
  API->>ENG: StartTurn(text, attachments)
  ENG->>ENG: 文本附件强制 RedactString；图片转 {mediaType, data}
  ENG->>CMP: 估算文本+图片token；旧轮次图片降级为占位
  ENG->>PROV: ChatRequest{Messages: [user: text + images]}
  PROV->>LLM: POST /chat/completions，user.content=[{type:text},{type:image_url,data URI}]
  LLM-->>ENG: SSE deltas + usage
  ENG->>CMP: 记录 usage 校准比例
  ENG->>CMP: 持久化文本投影 + 附件元数据(不存base64 -> P1存引用)
  ENG-->>UI: SSE assistant_delta
  UI->>UI: 用户消息展示缩略图(点击灯箱)；刷新后 P1 由 attachmentId 回放缩略图
```

### 4.4 数据模型与核心契约

#### 4.4.1 领域模型（P0 向后兼容）

```go
// provider.Message 扩展（新增字段可选，旧数据反序列化不受影响）
type ImagePart struct {
    MediaType string `json:"mediaType"` // image/png | image/jpeg | image/webp
    Data      string `json:"data"`      // 纯 base64（不带 data: 前缀）
    Name      string `json:"name,omitempty"`
    Width     int    `json:"width,omitempty"`
    Height    int    `json:"height,omitempty"`
    Size      int    `json:"size,omitempty"`      // 压缩后字节
    SHA256    string `json:"sha256,omitempty"`
    AttachmentID string `json:"attachmentId,omitempty"` // P1
}

type provider.Message struct {
    Role       string     `json:"role"`
    Content    string     `json:"content"`
    Images     []ImagePart `json:"images,omitempty"` // 新增：P0
    // 既有 ToolCalls/ToolCallID/Name 保持不变
}
```

- `buildPayload` 规则：
  - 仅当 `len(m.Images)==0` 时，`content` 仍输出字符串（与现有上游完全兼容）。
  - 有图片时，输出 OpenAI content 数组：`[{"type":"text","text":...}, {"type":"image_url","image_url":{"url":"data:<mime>;base64,<data>"}}]`。
  - 如 `m.Content==""` 且仅有图片，允许省略 text part（或放空文本）。图片仅允许出现在 `role=="user"`。
  - 出站前校验 `MediaType` 白名单与 `Data` 为合法 base64；若发现 `http(s):` 直接报错。
- 文本附件不进入 `Images`；在 `runTurn` 中拼入 `userMsg.Content` 的受控区块：
  ```
  [attached file #1] name="error.log" mime="text/plain" bytes=12345 truncated=false
  <redacted content>
  [/attached file #1]
  ```

#### 4.4.2 HTTP API 契约

**P0：`POST /api/sessions/{id}/messages` 扩展**

```json
{
  "clientId": "tab-...",
  "text": "帮我看下这个报错",
  "page": { "route": "#/plugins", "title": "LWT" },
  "attachments": [
    {
      "kind": "image",
      "name": "screenshot.webp",
      "mime": "image/webp",
      "size": 412345,
      "width": 1568,
      "height": 882,
      "sha256": "…",
      "dataUrl": "data:image/webp;base64,…"
    },
    {
      "kind": "text",
      "name": "error.log",
      "mime": "text/plain",
      "size": 18234,
      "text": "…(客户端读取文本；服务端重新脱敏与截断)…"
    }
  ]
}
```

- 响应：保持 `202 {"accepted":true}`；校验失败返回 `400/413` 与错误码。
- 兼容：字段缺省/空数组行为与现状一致；旧前端不受影响。
- `maxRequestBodyBytes`：P0 需从 1 MiB 调整，建议按“仅消息接口”放宽到 8 MiB（或单独 `MaxMessageBodyBytes`），其余接口保持 1 MiB；并配套限制单轮图片/文本上限。
- `StartTurn` 校验：`text` 与 `attachments` 至少一项非空；纯文本轮次仍执行 8000B 上限；带附件时 `text` 允许为空但 ≤8000B。

**P1：服务端附件存储**

1. `POST /api/sessions/{id}/attachments`
   - 请求：`multipart/form-data`，字段 `file`（单文件）或 P1.1 支持多文件；可带 `clientId`（表单字段或 Query）。
   - 校验：会话租约（同现有 `loadSession` 逻辑）、魔数/白名单、大小/数量/配额、文本脱敏预检、sha256 去重可选。
   - 响应 `201`：
     ```json
     {
       "id": "att_9f2c…",
       "kind": "image",
       "name": "screenshot.webp",
       "mime": "image/webp",
       "size": 412345,
       "width": 1568,
       "height": 882,
       "sha256": "…",
       "createdAt": "2026-12-17T00:00:00Z",
       "expiresAt": "2026-12-18T00:00:00Z",
       "thumbnailUrl": "/plugins/ui-assistant/api/sessions/{sid}/attachments/att_xxx?variant=thumb"
     }
     ```
   - 错误：`400`（不支持类型/魔数不符/超限）、`401`（未认证）、`409`（会话占用）、`413`（超大小）、`429`（配额）。
2. `GET /api/sessions/{id}/attachments/{attId}`
   - Query：`variant=thumb`（可选，P1 服务端生成或客户端缓存缩略图）；默认原体。
   - 响应：白名单 `Content-Type`；`Content-Length`、`Cache-Control: private, max-age=3600`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`；`Content-Disposition: inline; filename*=UTF-8''...`（仅位图）/`attachment`（其他）。
   - 鉴权：走插件现有 `platform_session` + 会话租约/actor 校验；`attId` 做正则白名单，禁止 `../`。
   - 失败：`404`（不存在或已过期）。
3. `DELETE /api/sessions/{id}/attachments/{attId}`（P1 可选）：幂等删除；会话删除时级联清理。

**P1：`POST /messages` 的附件字段支持引用形态**

```json
"attachments": [
  { "kind": "image", "attachmentId": "att_9f2c…" },
  { "kind": "text", "attachmentId": "att_7a1e…" }
]
```

- 服务端按 sessionId 反查附件，验证归属与未过期；P0 的内联 `dataUrl/text` 字段仍可保留或按配置关闭（安全收敛）。

#### 4.4.3 存储与历史回放策略

- **P0**：不落盘附件本体。`history.Record`/transcript 只持久化文本投影与附件摘要（`name/mime/size/sha256/width/height`），不存 base64（当前 transcript 会截断到 16 KiB 并脱敏，`transcript.go:23`、`:214-232`，直接存图必然损坏且膨胀）。因此刷新后历史回放中旧图片显示为占位卡片（不可再点开原图）。
- **P1**：附件本体落盘于 `{stateDir}/attachments/{sessionId}/{attId}`（目录 `0700`、文件 `0600`）；transcript/snapshot 存 `attachmentId` 与元数据；`GET /history` 返回附件元数据，前端据此拉取缩略图/原图；过期或已删除附件在 UI 显示“附件已过期”。
- **TTL 清理**：后台清理器（复用 `Engine.StartReaper` 周期思路，`server.go:165-166`）按 `expiresAt` 清理；会话删除/回滚/过期时清理整目录；配额按 session 统计。
- **导出**：Markdown/JSON 导出包含附件元数据说明与（P1）稳定引用/占位，不内联 base64（防止导出文件爆炸）。

#### 4.4.4 上下文压缩与 Token 治理

- 新增 `EstimateImageTokens(mime, w, h)`：按 section 3.3 口径粗估；`EstimateMessage` 将 `Images` 计入（`compact.go:129-138` 扩展）。
- `copyHistory` 需深拷贝 `Images`（`compact.go:225-235`）。
- **压缩时旧图降级**：`CompactHistory` / 微压缩对被摘要覆盖的旧轮次，将 `Images` 清空并在 `Content` 追加占位：
  `[image omitted: screenshot.webp 1568x882, attachId=…; earlier turn compacted]`；保留最近 `KeepRecentImageTurns`（默认 1–2）轮图片，避免 token 爆炸与上游 413。
- `BuildSummaryPrompt` / `BuildTrimSummary` 只处理文本（图片摘要不计入；占位说明足够）。
- 运行时以 `resp.Usage` 的 `promptTokens` 更新 `calibrationRatio`，并广播现有 context usage 事件（`agent.go:605-608` 附近已有逻辑）。
- 单轮前置保护：若估算图片 token + 现有历史超过阈值，先触发压缩/拒绝并对前端返回明确错误，而不是等上游 413。

#### 4.4.5 前端架构与门禁适配（含设计要点）

拆分模块（每个非 view 模块 ≤400 行，满足 `FE-FILE-SIZE-LIMIT`，`frontend-gate.cjs:775-785`）：

| 模块 | 职责 |
| :--- | :--- |
| `assistant/attachments/AttachmentTypes.js` | 白名单、错误码、上限常量、类型判断 |
| `assistant/attachments/AttachmentCompress.js` | 魔数预检、`createImageBitmap`+canvas 压缩、转 WebP/JPEG、尺寸读取、sha256（可选） |
| `assistant/attachments/AttachmentText.js` | 文本扩展名允许列表、`file.text()`、NUL/大小校验、客户端脱敏提示 |
| `assistant/attachments/AttachmentQueue.js` | Composer 附件状态、去重、配额、移除 |
| `assistant/AttachmentChips.js` | 输入区/消息区附件 chip 渲染（图片缩略图、文本图标、大小、移除） |
| `assistant/AttachmentLightbox.js` | `Teleport to="body"` 灯箱：`fixed inset-0 z-overlay`、`role="dialog"`、`aria-modal`、`aria-label`、遮罩 `@click.self` 或锁定标记、Esc/左右键、缩放/平移/切换；满足 `FE-ARIA-DIALOG`、`FE-MODAL-BACKDROP-DISMISS`、`FE-FIXED-OVERLAY-MARGIN`、`FE-TOKEN-*`、`FE-ICON-EMOJI` |
| `transport.js` 扩展 | `sendMessage(sessionId, text, page, attachments)`；`uploadAttachment`（P1，经 `api/client.js` 的 `httpUpload` 或扩展多文件/自定义字段） |
| `AssistantComposer.js` 扩展 | `@paste` 保留文本粘贴并识别图片文件；`@dragover/@drop`；隐藏 `<input type=file>`；`canSubmit` 改为“文本非空或有附件”；忙碌排队项携带附件快照（P0 队列只允许文本或按设计限制，需决策） |
| `AssistantMessages.js` 扩展 | 用户气泡展示附件 chip/缩略图；点击打开灯箱；编辑态显示既有附件（P0 可禁止编辑含附件消息或仅文本重发，需设计决策） |

门禁注意：
- 所有网络调用必须经 `api/client.js`/`transport.js`（`FE-NO-FETCH`，`frontend-gate.cjs:332-334`），不得在组件内 `fetch`。
- 灯箱不得用 `document.createElement('a')` 做下载（`FE-NO-RAW-DOWNLOAD`）；需要下载走 `httpDownload` 或由服务端 `Content-Disposition`。
- 图片/空状态/按钮图标走 `AppIcon`/设计令牌，暗色主题类名齐全（`FE-THEME-FORM-CONTROL-DARK` 等）。
- `Teleport` 到 body 可避免祖先 `overflow-hidden` 裁切（与 `FE-POPOVER-TELEPORT` 同类问题，`frontend-gate.cjs:32`）。

---

## 5. 分期实施路线、验收与回退

### 5.1 P0 MVP（目标：1 个迭代内可用）

**范围**
1. 前端：图片粘贴/选择/拖拽、客户端魔数预检 + 等比压缩（长边 ≤2048，WebP 优先，降级 JPEG/PNG）、缩略图 chip、灯箱预览（缩放/关闭/切换/键盘可达）。
2. 前端：文本/代码/日志/配置附件选择（扩展名+大小限制），展示与移除；Composer 支持“仅附件发送”。
3. 后端：`provider.Message` 增加 `Images`；`buildPayload` 输出 OpenAI content parts（data URI only）；`StartTurn` 接收并校验 `attachments[]`；`runTurn` 服务端复检 + 文本附件强制 `RedactString` + 边界标记 + 截断；`maxRequestBodyBytes` 针对消息接口放宽并配套上限；`compact` 增加图片 token 估算与旧图占位；transcript/history 只存文本投影与元数据。
4. 安全：拒绝 SVG/HTML/远程 URL/私钥块/超限；错误码与审计字段。
5. 测试：见 5.4。

**显式非目标**：服务端持久化附件、刷新后原图回放、PDF/DOCX、站内文件引用、多文件上传通道。

### 5.2 P1（服务端附件存储与历史回放 + 网关加固）

1. `POST/GET/DELETE /api/sessions/{id}/attachments` + 磁盘存储、TTL、配额、级联清理、缩略图。
2. transcript/history 存 `attachmentId` 元数据；前端历史回放展示缩略图/原图，过期态处理；`/messages` 支持引用形态。
3. 网关：为同协议透传路径增加非 data `image_url`/`fileData` 拒绝（可配置）；补充跨协议图片带文本、多图、超限 413、Anthropic/Gemini/OpenAI Responses 双向单测与契约验收。
4. 清理与观测：附件字节/数量指标、审计事件、磁盘占用日志。

### 5.3 P2（增益项，按反馈决定是否投入）

1. 站内文件直引：文件管理器中“发送给助手”（服务端按会话权限读取、大小/类型限制、脱敏、截断）。
2. 快捷截屏：复用现有前端截图能力（若无则用浏览器原生 `getDisplayMedia`，需用户授权，评估浏览器兼容性）。
3. PDF 按需文本抽取：评估服务端纯 Go 抽取或前端 `pdfjs-dist`（体积/Worker/CSP 成本对比后再定）；DOCX（`mammoth`）同样后置。

### 5.4 可测验收标准

**Go 单元测试（`plugins/ui-assistant`，`go test -count=1 ./...`）**
- `provider`：文本-only payload 与现状逐字节兼容；含图片输出 content 数组且 `image_url.url` 为 `data:image/webp;base64,...`；远程 `http(s)://` 被拒；非法 base64/MIME 被拒；`apiKey` 不出现在 payload（沿用现有断言）。
- `agent`：`StartTurn` 允许“无文本有附件”，拒绝空文本+空附件；文本附件被 `RedactString`（断言 Bearer/JWT/`password=...` 已替换）；私钥块被拒；超限/超数量返回对应错误码；`buildRequest` 不重复破坏 base64。
- `compact`：带图片消息 token 估算 > 纯文本；`CompactHistory` 后旧轮次 `Images` 清空且含占位文本，最近回合保留图片；摘要输入不含 base64。
- `server`：`POST /messages` 带 `attachments[]` 成功；超体返回 413/400；未认证 401；`maxRequestBodyBytes` 其余接口仍为 1 MiB。
- `history/transcript`：重启加载后 transcript 不含 base64 字段；附件元数据字段可反序列化。
- P1：上传端点魔数不符（PNG 头+声明 jpeg）拒绝；SVG 拒绝；路径穿越 `attId` 拒绝；TTL 清理；跨会话访问附件 404/403。

**前端行为测试（`tests/frontend/assistant-attachments.test.mjs`）**
- 粘贴图片文件生成压缩附件 chip；粘贴纯文本仍走原逻辑（`AssistantComposer.js:72-83` 不回归）。
- 拒绝 SVG/超限/不支持类型并给出可见错误反馈。
- 灯箱：打开、Esc/遮罩关闭、左右切换、`role="dialog"`/`aria-modal`/`aria-label`、无未捕获错误。
- 仅附件可发送；排队/忙碌态行为符合设计；消息气泡渲染缩略图并可点开。
- 运行门禁：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs` 全部通过（含 `FE-*` 约束）。

**在线/真机验收（`scripts/acceptance-cases.json` 追加 `ASST-*` / `UI-*`）**
- `ASST-*`（`http-probe`）：未认证访问附件端点 401（P1）；带合法 data URI 的 `/messages` 请求被接受；带远程 `image_url` 的请求被拒；超限/非法类型返回 400/413；清理 `qa-smoke-*` 测试附件。
- `UI-*`（`ui-guided`）：粘贴截图 → 灯箱预览 → 发送 → 助手返回引用截图内容的回答；上传 `error.log` 文本附件 → 助手基于日志回答；页面无未捕获 Console Error，列表/弹窗不突破视口，灯箱不出现边距/裁切问题；暗色主题与窄屏可用。

### 5.5 回退与降级方案

- **P0 开关**：配置项 `attachmentsEnabled`（默认可在灰度期关闭）。关闭后：前端隐藏附件入口并拒绝附件；后端对请求中的 `attachments` 字段返回 `ATTACHMENT_DISABLED`（或忽略并保持旧行为，二选一并写进验收）。回退只改配置，无需数据库迁移。
- **契约向后兼容**：新增 JSON 字段均为可选；旧版前端/旧 transcript 记录可正常读写；`buildPayload` 无图片时与现状一致，回退风险低。
- **P1 存储回退**：关闭 `attachmentStorageEnabled` 回退到 P0 内联模式；附件目录为独立子目录，可直接归档/删除；transcript 中旧附加元数据字段被旧版本解析忽略；网关同协议校验新增为可配置项，可单独关闭。
- **P2 功能**：各自独立开关，不以改动 P0/P1 主链路为前提。

---

## 6. 待验证项与实施前需确认的决策

1. **双 UI 归属**：宿主 `wwwroot/app/assistant/` 与插件 `plugins/ui-assistant/ui/index.html` 哪一个是生产主入口；若两者并存，P0 是否需要同步修改插件内 UI（本次核实两者都存在，验收用例覆盖宿主路径）。
2. **`ui-assistant` 上游 `BaseURL` 实际拓扑**：是直连 OpenAI 兼容服务还是经 LWT `ai-gateway`；决定是否需要网关同协议远程 URL 校验与跨协议回归范围。
3. **宿主 ingress 请求体上限**：插件 ingress 与 WebHost/YARP 对 JSON body 的限制是否允许 P0 消息接口放宽到 4–8 MiB（未在本次核实）；若存在外部硬上限，应把 P1 服务端上传端点提前到 P0。
4. **队列/编辑态附件语义**：忙碌排队消息是否携带附件（P0 建议排队仅支持文本或暂存当前附件并在入队时深拷贝）；含附件消息的“编辑并重发”是否保留附件。
5. **文本附件扩展名白名单**：建议 `txt/log/json/yaml/yml/xml/ini/conf/csv/md/js/ts/py/go/sh/cs/java/css/html?`（HTML 仅按纯文本处理亦需转义提示）；是否允许 `.env`（建议拒绝或强制脱敏+二次确认）。
6. **P0 内联体积取舍**：客户端压缩目标参数（长边 1568 或 2048、质量 0.82–0.88、WebP 兼容降级）需在真实截图样本上压测，确保单轮 4 图在 4–6 MiB 内。

---

## 7. 附：已核实证据索引（摘要）

- `plugins/ui-assistant/internal/provider/provider.go:33-51,138-156,233-295,304-378`
- `plugins/ui-assistant/internal/agent/agent.go:25-29,92-108,197-251,545-587,794-820`
- `plugins/ui-assistant/internal/server/server.go:41,176-206,255-269,707-732,854-915`
- `plugins/ui-assistant/internal/history/transcript.go:18-24,93-99,214-240,280-335`
- `plugins/ui-assistant/internal/compact/compact.go:23-34,112-167,225-274,326-374,451-553`
- `plugins/ui-assistant/internal/policy/policy.go:131-136,150-236`
- `plugins/ai-gateway/internal/protocol/canonical.go:50-74,224-246`
- `plugins/ai-gateway/internal/protocol/openai.go:149-184,228-244`
- `plugins/ai-gateway/internal/protocol/openai_responses.go:208-246`
- `plugins/ai-gateway/internal/protocol/anthropic.go:63-101,200-210`
- `plugins/ai-gateway/internal/protocol/gemini.go:98-108,209-214`
- `plugins/ai-gateway/internal/protocol/protocol_test.go:30-60,159-183,214-218,239-240,504-549,824-828`
- `plugins/ai-gateway/internal/config/config.go:13,34,53-54`
- `plugins/ai-gateway/internal/proxy/proxy.go:213-220,297-390`
- `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantComposer.js:6,28,72-83,110-135`
- `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantMessages.js:94-145`
- `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantMarkdown.js:1-34`
- `src/LinuxWebTool.WebHost/wwwroot/app/assistant/transport.js:129-133`
- `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelSession.js:220-290`
- `src/LinuxWebTool.WebHost/wwwroot/app/components/FilePreviewModal.js:12-27,101-120`
- `src/LinuxWebTool.WebHost/wwwroot/app/components/preview/MediaPreviewPane.js:30-70`
- `src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js:455,1037-1044`
- `src/LinuxWebTool.WebHost/wwwroot/app/api/client.js:163-199,207+`
- `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs:6-55,332-338,440-448,700-730,775-785`
- `plugins/ui-assistant/plugin.json:30-59`
- `scripts/acceptance-cases.json:350-430`
