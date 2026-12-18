# ui-assistant HTTP + SSE 契约 (Phase 0 + Phase 1 + P1/P2 优化)

所有路径均相对于 Ingress 挂载前缀 `/plugins/ui-assistant`。插件自身仅监听 `127.0.0.1:18097`。
平台 Ingress 验证登录态后剥离客户端 `X-LWT-*` 头并注入 `X-LWT-Internal-Secret`。

## 鉴权

- 平台模式：请求必须携带与插件环境变量 `LWT_INTERNAL_SECRET` 一致的 `X-LWT-Internal-Secret`（SHA-256 + 恒定时间比较）。
- 本地控制令牌：插件启动时始终在状态目录生成 `control.token`（`0600`），可用 `Authorization: Bearer <controlToken>` 或 `X-Control-Token: <controlToken>`（`--control-token` / `UI_ASSISTANT_CONTROL_TOKEN` 可覆盖）。与 `LWT_INTERNAL_SECRET` 并存时两种凭据均被接受，便于容器内本地运维/验收；经 Ingress 的请求仍由平台注入内部密钥。
- `X-LWT-Auth-User` 只作展示/审计 actor，不用于权限判断。
- 除 `GET /health` 与静态 UI 外，`/api/*` 未认证一律 `401 {"error":{"code":"UNAUTHORIZED","message":"..."}}`。
- 会话接口需要 `clientId`（创建者标签页 ID）：请求体字段、查询参数 `?clientId=` 或请求头 `X-LWT-Client-Id`。
  与会话 `controllerClientId` 不一致返回 `409 SESSION_LOCKED`。

## REST 端点

| 方法 | 路径 | 请求体/参数 | 成功响应 |
| :--- | :--- | :--- | :--- |
| GET | `/health` | — | `200 {"ok":true,"version":"...","policyVersion":"..."}` |
| GET | `/api/status` | — | `200 {"ok":true,"version","policyVersion","hasModelKey","activeSessions","startedAt"}` |
| GET | `/api/config` | — | `200 ConfigView`（永远不含 API Key，只含 `hasKey`） |
| PUT | `/api/config` | `ConfigUpdate` 部分字段 | `200 ConfigView`，校验失败 `400 INVALID_CONFIG` |
| PUT | `/api/config/secret` | `{"apiKey":"至少8字符"}` | `204`（AES-256-GCM 存 `model-secret.enc`，权限 `0600`） |
| POST | `/api/sessions` | `{"clientId","mode"?,"title"?}` | `201 Session` |
| GET | `/api/sessions` | `?limit=1..100` | `200 SessionSummary[]`（最近会话摘要，按 updatedAt 倒序，持久化环形缓冲最多 20 条） |
| GET | `/api/sessions/{id}` | `clientId` | `200 Session` |
| DELETE | `/api/sessions/{id}` | `clientId` | `204`（取消在途回合、自动拒绝待审批、关闭 SSE；历史保留） |
| GET | `/api/sessions/{id}/history` | `clientId`（活动会话必填；已持久化会话可只凭平台鉴权） | `200 {sessionId,title?,mode?,state?,createdAt?,updatedAt?,lastSeq,messages[]}`，脱敏后的对话消息与工具记录回放 |
| POST | `/api/sessions/{id}/cancel-turn` | `{"clientId"}` | 中断当前在途模型生成/工具循环：`202 {"cancelled":true,"state":"IDLE"}`；无活跃轮次时幂等 `200 {"alreadyIdle":true}` |
| PUT | `/api/sessions/{id}/mode` | `{"clientId","mode":"read_only"|"read_write"|"auto_approve"}` | `200 Session`，审计 `mode_change` |
| POST | `/api/sessions/{id}/takeover` | `{"clientId"}` | `200 Session`（旧标签页 SSE 断开且后续请求 `SESSION_LOCKED`，记审计） |
| GET | `/api/sessions/{id}/events` | `clientId`（query/header） | SSE 流 `text/event-stream` |
| POST | `/api/sessions/{id}/messages` | `{"clientId","text","page"?:{"route","title"},"attachments"?:[...],"attachmentIds"?:["att_..."]}` | `202 {"accepted":true}`；忙时 `409 SESSION_BUSY`；请求体上限 8 MiB |
| POST | `/api/sessions/{id}/attachments` | JSON `{"clientId","name","mime","data"\|"dataUrl"}` 或 `multipart/form-data`（字段 `file`，可多文件 ≤4，`clientId` 表单/Query/Header） | `201 AttachmentMeta`（多文件时 `{"attachments":[AttachmentMeta...]}`）；上限 8 MiB/文件 |
| GET | `/api/sessions/{id}/attachments/{attId}` | `clientId`（活动会话必填；已持久化会话可只凭平台鉴权） | `200` 图片原始字节（`Content-Type` 为魔数嗅探后的白名单 MIME）或脱敏后的 `text/plain`；响应头含 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=3600`、`Content-Disposition`；不存在/过期/跨会话 `404 ATTACHMENT_NOT_FOUND` |
| DELETE | `/api/sessions/{id}/attachments/{attId}` | `clientId` | `204`（幂等删除） |
| POST | `/api/sessions/{id}/tool-results` | `{"clientId","callId","ok","data"?,"error"?:{"code","message"},"meta"?}` | `202 {"accepted":true}`；未知 callId `404 UNKNOWN_TOOL_CALL` |
| POST | `/api/sessions/{id}/approvals/{approvalId}` | `{"clientId","callId","argsHash","approved","strongConfirm"?,"reason"?}` | `200 {"approvalId","status","approved"}` |
| GET | `/api/audit` | `?limit=1..500&sessionId=` | `200 AuditEntry[]`（时间顺序，最新 limit 条，已脱敏） |

### ConfigView / ConfigUpdate

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://127.0.0.1:18096/v1",
  "model": "example-model",
  "temperature": 0.2,
  "allowR3": false,
  "allowLoopbackUpstream": true,
  "maxSteps": 12,
  "requestTimeoutSec": 60,
  "approvalTimeoutSec": 120,
  "defaultMode": "read_only",
  "hasKey": false
}
```

`baseUrl` 仅允许 `https://` 公网地址或（`allowLoopbackUpstream=true` 时）回环 `http/https`；拒绝非回环私网、链路本地与 metadata 地址，出站拨号与重定向逐跳复核。

### 多模态附件（P0 + P1 + P2）

- `POST /messages` 的 `attachments[]` 支持两种形态（总数 ≤ 4/条）：
  - 内联：`{"kind":"image","name","mime","dataUrl":"data:image/...;base64,..."}` 或 `{"kind":"text","name","mime","text":"..."}`；
  - 引用：`{"kind":"image","attachmentId":"att_..."}`、`{"kind":"text","attachmentId":"att_..."}` 或顶层 `attachmentIds:["att_..."]`。
  - `text` 与附件至少一项非空；纯文本仍受 `<= 8000 bytes` 限制。内联附件同样落盘校验并返回 `previewUrl`。
- 图片安全：仅允许魔数匹配 `image/png`、`image/jpeg`、`image/webp`、`image/gif`；声明的 MIME/扩展名必须与魔数一致；**拒绝 SVG、未知二进制、远程 `http(s)/file/相对 URL`**（仅接受 base64 data URL）。出站模型请求无图片时 `content` 仍为纯字符串（向后兼容）；含图片时输出 OpenAI 数组 `[{"type":"text","text":"..."},{"type":"image_url","image_url":{"url":"data:image/...;base64,..."}}]`。
- 文本附件：允许 `.txt/.log/.md/.json/.yaml/.yml/.toml/.ini/.conf/.sh/.ps1/.js/.ts/.cs/.go/.py/.css/.html/.csv/.xml`，以及零依赖 `.docx`（`archive/zip` + `encoding/xml` 提取 `word/document.xml`）与 `.pdf`（轻量文本抽取兜底/安全提示占位）。拒绝含 NUL 或疑似二进制内容；送入模型前强制 `policy.RedactString` + 私钥块（`-----BEGIN ... PRIVATE KEY-----`）/云密钥块脱敏，单文件截断至 32 KiB，并以 `[attached file #N] ... [/attached file #N]` 边界块拼入用户消息。
- 存储：`{stateDir}/attachments/{sessionId}/{attId}.bin|.json`（目录 `0700`、文件 `0600`），`attId` 为 `att_` + 24 hex 并严格白名单校验；TTL 默认 24h（后台清理器回收），`DELETE /api/sessions/{id}?purge=1` 与会话过期联动清理；每会话配额 50 MiB。
- 历史/transcript：仅持久化附件元数据 `AttachmentMeta{id,kind,name,mime,size,width?,height?,previewUrl,truncated?}`，绝不写入图片 base64。
- 上下文估算：每张图片固定预算 1000 tokens；压缩（`CompactHistory` / `MicroCompact`）时旧轮次图片清空并退化为 `[图片附件: filename]` 占位，最近保留回合图片不退化。
- 附件错误码：`ATTACHMENT_UNSUPPORTED`、`ATTACHMENT_TOO_LARGE(413)`、`ATTACHMENT_LIMIT(429)`、`ATTACHMENT_MAGIC_MISMATCH`、`ATTACHMENT_FORBIDDEN`、`ATTACHMENT_NOT_FOUND(404)`、`ATTACHMENT_INVALID_ID`；审计仅记录附件数量/类型/字节数/sha256 前 12 位。

### Session

```json
{
  "sessionId": "s_...",
  "state": "IDLE|PLANNING|AWAITING_APPROVAL|EXECUTING_TOOL|STREAMING|COMPLETED|ERROR|CANCELLED",
  "mode": "read_only|read_write|auto_approve",
  "controllerClientId": "tab-...",
  "title": "",
  "createdAt": "RFC3339",
  "expiresAt": "RFC3339"
}
```

### Approval 提交错误

- `409 APPROVAL_MISMATCH`：`callId` 或 `argsHash` 不一致（参数被篡改）。
- `409 APPROVAL_EXPIRED`：超时或已过期。
- `409 APPROVAL_CONSUMED`：单次审批已消费，禁止重放。
- `409 STRONG_CONFIRM_REQUIRED`：R3 审批缺少 `strongConfirm:true`。
- `404 APPROVAL_NOT_FOUND`。

## SSE 事件流

`GET /api/sessions/{id}/events?clientId=...` 返回 `text/event-stream`：

```
event: hello
data: {"type":"hello","sessionId":"s_...","ts":"...","session":{...}}

: heartbeat

event: assistant_delta
data: {"type":"assistant_delta","sessionId":"s_...","ts":"...","messageId":"m_...","delta":"..."}

```

- 心跳：每 20 秒发送一行注释 `: heartbeat\n\n`（防 YARP 100s 空闲超时）。
- 连接建立立即发送 `hello`（含 Session 快照）；重连后调用 `GET /api/sessions/{id}/history` 回放脱敏消息与工具记录。
- SSE 全部断开后进入宽限期（默认 60s，`DisconnectGrace` 可配置）：宽限期内重连不会中断会话；超时仍无订阅者才中断当前轮次（拒绝待审批、广播 `turn_cancelled`、状态回到 `IDLE`），**不会**进入 `CANCELLED` 终态。仅 `DELETE /api/sessions/{id}` 或接管旧连接关闭会话。

### 事件类型

| type | 载荷字段（除 `type`,`sessionId`,`ts`） | 说明 |
| :--- | :--- | :--- |
| `hello` | `session` | 连接确认 |
| `state` | `state`, `reason?` | 会话 FSM 状态变化 |
| `phase` | `phase`: `planning|thinking|streaming|executing_tool|awaiting_approval|idle` | 当前轮次阶段状态 |
| `thinking_delta` | `messageId`, `delta` | 模型思考/推理增量（来自 `reasoning_content`/`reasoning` 或内联 `<think>` 标签，已脱敏；不写入持久化历史） |
| `assistant_delta` | `messageId`, `delta` | 模型正文文本增量（纯文本渲染） |
| `turn_completed` | `messageId`, `finishReason`, `durationMs`, `usage:{promptTokens,completionTokens,totalTokens}` | 回合正常结束（含耗时与 Token 元数据） |
| `turn_end` | 同 `turn_completed` | `turn_completed` 的等价别名事件，便于下游统一消费 |
| `turn_cancelled` | `messageId`, `reason` | 轮次被 `cancel-turn` 或断线宽限超时中断；会话保持可用 |
| `tool_request` | `callId`, `name`, `title?`, `arguments`, `argsSummary?`, `risk`, `riskReason?`, `deadlineMs`, `approvalId?`, `autoApproved?` | 请求前端执行工具；`approvalId` 仅在已审批并消费后出现；`autoApproved:true` 仅在 `auto_approve` 会话模式自动放行时出现（无 `approvalId`，审计记为 `auto_approved`） |
| `tool_result` | `callId`, `ok`, `error?`, `truncated?`, `durationMs`, `summary?`, `preview?` | 运行时确认收到工具结果/策略拒绝结果，含执行耗时 |
| `approval_request` | `approvalId`, `callId`, `tool`, `title?`, `risk`, `argsSummary`, `argsHash`, `riskReason?`, `expiresInMs`, `impact`, `strongConfirm` | R2 单次确认 / R3 强确认 |
| `approval_resolved` | `approvalId`, `callId`, `status`, `reason?` | `approved|denied|expired|disconnected|consumed` |
| `cancel_tool` | `callId`, `reason` | 取消在途工具（超时/关闭/断开） |
| `error` | `code`, `message`, `callId?` | 标准错误码 |
| `cancelled` | `reason` | 会话被取消/关闭/接管 |

## 风险与审批矩阵

- 会话模式三档：`read_only`（默认）、`read_write`、`auto_approve`（会话级免手动确认，保留权限边界、R4 永禁与全量审计）。创建会话未指定 `mode` 时沿用 `defaultMode`（默认 `read_only`）。
- `R0` 只读：所有模式自动允许。
- `R1` 低风险 UI/草稿：`read_only` 拒绝 `POLICY_DENIED`；`read_write` / `auto_approve` 自动。
- `R2` 业务写：`read_only` 拒绝 `POLICY_DENIED`；`read_write` 单次审批（`argsHash` + `callId` 绑定，120s 默认超时，单次消费）；`auto_approve` 自动放行（`tool_request.autoApproved=true`，审计 `approvalResult=auto_approved`）。
- `R3` 高危：默认关闭；仅配置 `allowR3=true` 时：`read_write` 逐次强确认（`strongConfirm:true`），`auto_approve` 自动放行（`tool_request.autoApproved=true`）；`allowR3=false` 时任何模式均 `POLICY_DENIED`。
- `R4` 凭据/安全边界：任何模式（含 `auto_approve`）均 `FORBIDDEN_BY_POLICY`，不进入审批，不暴露给模型工具列表。
- `auto_approve` 不豁免：`maxSteps` 步数上限、工具速率与并发限制、参数 Schema 校验、危险命令检查、脱敏器与全量审计（`mode=auto_approve`，`approvalResult=auto_approved`）均强制生效。
- Prompt Injection：工具结果以 `{"untrusted":true,"ok":true,"data":<结果>}` tool 消息回填（`untrusted:true` 仅作防注入标记，`data` 为业务结果；超限时 `truncated:true` 并附 `hint` 与结构化 `data:{truncated,originalBytes,preview,hint}`）；风险等级由静态目录确定，模型输出不能改级或跳过审批。
- 出站模型 payload 强制脱敏（JWT/Bearer/Cookie/密码密钥字段）且不含任何用户凭据或模型 Key（Key 仅在 `Authorization` 请求头）。

## 工具目录（与前端 `registry.js` / `backend.js` 对齐）

- R0：`ui.get_route`, `ui.snapshot`（支持 `selector`/`keyword`/`offset`/`limit`/`maxNodes`）, `ui.wait_for`, `api.get`, `mcp.list_tools`
- R1：`ui.navigate`, `ui.click`, `ui.fill`, `ui.select`, `ui.scroll`
- R2：`api.create`, `api.update`, `plugin_control`（`stop` 自动升级为 R3）, `schedule_create`, `workflow_run`, `command_create`
- R3：`mcp.call_tool`（静态风险 R3，并按目标 MCP 工具名映射为 R0–R4；含 credential/delete/execute 等关键字即 R3/R4）
- R4（内部识别但不暴露）：`auth.change_credential`, `api_keys.create`, `security_policies.update`, `plugins.storage_write`, `plugins.code_write`, `frp_config_write`, `easytier_write`
- 前端未实现的幽灵工具（`ui.focus`, `ui.highlight`, `ui.open_workbench`, `ui.iframe_*`, `file_write`, `file_delete`, `terminal_execute_command`, `command_run`, `systemd_action`, `docker_action`, `plugin_edit_code`, `plugin_debug_run`）已从目录移除，调用返回 `UNKNOWN_TOOL`。

## 会话历史持久化（P2）

- 状态目录 `history.json`（`0600`）保存脱敏环形历史：最多最近 20 个会话、每会话最多 200 条记录；写入前强制 `policy.RedactString` 脱敏。
- 记录类型：`kind:"message"`（`role:user|assistant`、`content`、`messageId`）与 `kind:"tool"`（`callId`、`toolName`、`title`、`risk`、`argsSummary`、`ok`、`durationMs`、`preview`、`truncated`、`errorCode`、`errorMessage`）。
- 进程重启后 `GET /api/sessions/{id}/history` 仍可回放；`GET /api/sessions` 合并活动会话与持久化摘要。

## 内部集成端点（agents-hub 互调）

所有路径均为 `POST /api/internal/integration/*`，`Content-Type: application/json`，请求体上限 256 KiB。仅接受插件互调网关转发请求：

- 必须同时携带正确的 `X-LWT-Internal-Secret`（目标插件自身内部密钥）与可信头 `X-LWT-Caller-Plugin: agents-hub`。
- 仅持 `X-LWT-Internal-Secret`、`X-Control-Token`、`Authorization: Bearer <controlToken>` 或经 Ingress 的浏览器会话一律 `401 INTEROP_UNAUTHORIZED`。
- 这些管理端点不进入模型工具目录，不是 R0–R4 工具。响应、日志、审计永不回显模型 Key、MCP `env`/`headers` 值。

| 路径 | 请求体 | 成功响应摘要 |
| :--- | :--- | :--- |
| `/api/internal/integration/status` | `{}` | `{ok,plugin,version,model:{managedBy,provider,baseUrl,model,contextWindow,hasKey,revision},mcp:{managedBy,revision,serverCount,toolCount,servers:[{id,transport,status,toolCount,errorCode}]}}` |
| `/api/internal/integration/model/apply` | `{source:"agents-hub",profileId,provider,baseUrl,model,contextWindow,apiKey,clearKey}` | 同 `status.model` 并含 `applied:true`；首次接管前在 vault 备份原模型配置与 Key |
| `/api/internal/integration/model/restore` | `{source:"agents-hub"}` | `{ok,restored,model?}`（幂等；未托管时 `restored:false`） |
| `/api/internal/integration/mcp/sync` | `{source:"agents-hub",revision,servers:[{id,name,description,transport,command,args,url,env,headers}]}` | `{ok,revision,unchanged,saved,removed,servers:[{id,transport,status,toolCount,errorCode}],toolCount}` |
| `/api/internal/integration/mcp/refresh` | `{source:"agents-hub"}` | 强制重连并重新 `tools/list`，响应结构同 sync |
| `/api/internal/integration/mcp/clear` | `{source:"agents-hub"}` | `{ok,removed}`，断开并删除全部受管服务器与密钥 |

错误码：`INTEROP_UNAUTHORIZED(401)`、`INVALID_CONFIG`/`UNSUPPORTED_PROVIDER(400)`、`BACKUP_FAILED(409)`、`INVALID_MCP_SNAPSHOT(400)`、`STORE_FAILED(500)`；请求 `source` 必须为 `agents-hub`。

### 服务端 MCP 持久化与传输范围

- 非敏感服务器元数据保存于 `{stateDir}/mcp_servers.json`（`0600`），含 `source/revision` 与 `secretKeys` 键名引用；`env`/`headers` 值整体加密保存于 vault 条目 `mcp-secrets`（AES-256-GCM）。`mcp_servers.json` 不含任何密钥值。
- 同一 `revision` 且规范化服务器集合未变时，`mcp/sync` 返回 `unchanged:true`，不重连、不重新发现工具。`sync` 为 agents-hub 受管服务器的完整快照，消失的服务器及其密钥会被移除。
- Phase 1 服务端 MCP 客户端支持：
  - `stdio`：直接以 argv 执行 `command` + `args`（绝不经过 `sh -c`）；环境仅保留最小白名单（`PATH`/`HOME`/`LANG`/`TMPDIR` 等）并叠加服务器声明的 `env`；stdin/stdout 按换行分隔 JSON-RPC 2.0 帧；握手 `initialize` → `notifications/initialized` → `tools/list`/`tools/call`；单行/响应上限 8 MiB，stderr 限量读取；移除/刷新/关闭时终止并回收子进程。
  - `http`（Streamable HTTP）：`POST` JSON-RPC，带 `Accept: application/json, text/event-stream`，回传 `Mcp-Session-Id`，解析 JSON 与 SSE 响应；受 `netguard` SSRF 校验约束（公网 https 或允许回环时的 loopback http），附带服务器声明的 `headers`；单响应上限 8 MiB。
  - `sse`（legacy）：Phase 1 不支持。`mcp/sync` 会将此类服务器标记为 `status:"unsupported_transport"`、`errorCode:"UNSUPPORTED_TRANSPORT"` 并跳过，不影响其他服务器。
- 发现工具以 `mcp__<serverId>__<toolName>` 别名暴露（各段清洗为 `[A-Za-z0-9_.-]`；非法/冲突/过长或 R4 工具被跳过）。服务器状态回报在线状态与已发现工具数；单会话动态工具总数上限 30，本地服务端工具优先于浏览器上报的同名工具。
- 工具执行：本地服务端工具复用 `mcp.call_tool` 的风险重算、审批矩阵（R3 需 `allowR3=true` 与强确认）、超时/速率限制与脱敏审计；审批通过后由服务端客户端直接执行，不向浏览器发送 `tool_request`；结果以 `{"untrusted":true,"ok":true,"data":...}` 包装回填并按既有预算截断/脱敏。未命中本地注册表的 `mcp__*` 别名保持既有浏览器动态工具路径（`/api/mcp/discover` + `tool_request`）。`disabledToolGroups:["mcp"]` 同时禁用静态 MCP、本地服务端 MCP 与浏览器动态 MCP 工具。
