# 通知中心「消息类型/标签统计过滤」与「手动发送通知（可视化 + 高级原始推送）」可行性调研与架构方案

> **状态**：可行性调研与架构设计（**未修改任何业务源码**）
> **日期**：2026-12-23
> **目标项目**：`/data/lwt/works/csharp/web/WebToolForLinux`（LinuxWebTool / LWT）
> **核心对象**：常驻原生 Go 插件 `plugins/notify-center`
> **关联文档**：[插件共享环境变量与 notify-center 设计](./plugin-shared-env-and-notify-center-feasibility-and-architecture-plan.md) · [插件开发指南](./plugin-development-guide/README.md) · [参考：DNSPodForNETCore 渠道匹配与两级标签设计](/data/lwt/works/csharp/web/自选DNS/DNSPodForNETCore/docs/notifications/2026-12-20-notification-channel-matching-and-two-level-tags-design.md) · [参考：DNSPodForNETCore 高级搜索与动态标签方案](/data/lwt/works/csharp/web/自选DNS/DNSPodForNETCore/docs/notifications/2026-11-16-notification-center-advanced-filter-and-detail-enhancement.md)

---

## 0. 执行摘要（TL;DR）

| 议题 | 可行性 | 推荐方案 | 关键依据 |
| :--- | :--- | :--- | :--- |
| **1. 消息类型（Type）+ 等级（Severity）+ 两级标签（Tag）统计与过滤** | **高（部分基础设施已存在，需补齐类型、两级标签与聚合统计）** | 正交三维度：**等级 `severity`**（沿用现有强枚举 `info/warn/error/critical`）+ **单值 `type`**（受控枚举 + 点分命名空间，缺省归入 `general`/“默认”）+ **两级标签 `tags []string`**（借鉴 DNSPodForNETCore 采用 `group/label` 双轨兼容格式，无 `/` 存量标签自动归入 `default`/“默认”）；新增 `GET /api/v1/inbox/stats` 返回 `byType`/`bySeverity`/`tagGroups` 两级树与扁平 `topTags`；过滤支持 `type`、`severity`、`tagGroup`、`tags`（ALL/ANY）并向后兼容旧 `tag` | `model.Notification` 已含 `Tags`/`Severity`；`store.ListInboxFiltered` 已有 `tag`/`severity` 过滤；但**没有 `type` 字段、无两级标签分组、无聚合统计、UI 筛选器未暴露标签/等级** |
| **2. 手动发送通知（可视化表单 + Raw Payload 调试）** | **高（现有“发送测试”页是雏形，需升级为调试台）** | 新增/升级插件控制台「发送测试」为**双模式调试台**：① 可视化表单（标题/摘要/正文/等级/类型/标签/渠道/指定设备/幂等键/延迟发送/encrypt 等）② 原始 JSON 推送（直接编辑 `NotifyRequest` JSON，含 JSON Schema 校验、预检 dry-run、响应/投递结果查看、最近请求历史）；**统一走同一 `POST /api/v1/notify`（或 WS `notify`）**，不另开绕过安全管线的旁路 | 已有 `POST /api/v1/notify`（`server.go:88,300`）、WS 双向 `notify`（`ws.go`）、UI `viewSend`（`ui/index.html:339-394`）、`sendNotify()`（`ui/index.html:1626`）；但仅覆盖部分字段，无 JSON 编辑器、无 dry-run、无多设备对比调试、无历史回放 |
| **风险等级** | **中低** | 字段向后兼容（`omitempty` 扩展），无需外部依赖，无 Native AOT 变更（Go 插件自包含，宿主仅透传） | 见 §4 交叉影响与 §5 风险矩阵 |

---

## 1. 现状核实（只读事实）

### 1.1 已核实事实（附文件/行号）

| 编号 | 事实 | 证据 |
| :--- | :--- | :--- |
| **F1** | 通知数据结构 `model.Notification` 已有 `Tags []string`、`Severity`、`Source`、`Metadata`、`DedupeKey`、`OriginDeviceID`，**但没有 `Type` 字段** | `plugins/notify-center/internal/model/types.go:111-129`（`Tags` 在 120 行） |
| **F2** | 入站请求 `NotifyRequest` 已有 `Title/Summary/Body/Severity/Tags/Channels/DedupeKey/Source/OriginDeviceID/Metadata/SaveToInbox/E2ee`，**同样无 `Type`** | `plugins/notify-center/internal/model/types.go:247-261` |
| **F3** | 收件箱列表查询 `GET /api/v1/inbox` 已支持 `cursor/limit/unreadOnly/includeArchived/archivedOnly/severity/tag/q/since`；`store.ListInboxFiltered` 做**内存线性扫描**，`tag` 为大小写不敏感单标签匹配（`containsStringFold`） | `plugins/notify-center/internal/server/server.go:344-390`；`plugins/notify-center/internal/store/store.go:175-269`（`tag` 过滤 217 行）；`store.go:659` |
| **F4** | 存储为**单文件 JSON 全量快照**（`notify-center-state.json`，`MaxInboxItems=2000`、`MaxDeliveries=4000`），`TryAddNotification` 在**单次写锁**内完成去重+入库+写盘；每次写盘 `MarshalIndent` 全量 JSON + `fsync` + `rename` | `plugins/notify-center/internal/store/store.go:18-23,90-112,630-650` |
| **F5** | 去重逻辑存在**两处**：调度器 `NotifyWithOrigin` 先 `FindRecentByDedupe`（读锁）再 `TryAddNotification`（写锁内再查一次），`DedupeWindow=5min`；`saveToInbox=false` 时完全跳过去重入库分支（仍可发渠道） | `dispatcher.go:280-285,357-375`；`store.go:88-112` |
| **F6** | 渠道路由 `resolveTargets(explicitIDs, tags, severity)`：显式 `channels` 时**忽略标签匹配**；否则 `len(tags)>0` 按 `sharesTag(ch.Tags, req.Tags)`（交集任一匹配）；仍受 `Enabled`、`CanOutbound`、`MinSeverity` 约束；命中限流时置 `retrying` + `rate_limited` | `dispatcher.go:593-630,759-770`；`dispatcher.go:24-64`（默认 30 次/分/渠道） |
| **F7** | 现有“发送测试”UI（`viewSend`）只是**可视化表单雏形**：字段仅标题/严重等级/标签/渠道/正文/加密选项/优先 WS，无 `summary`、无 `dedupeKey`、无 `saveToInbox`、无原始 JSON 编辑、无 dry-run、无请求历史 | `plugins/notify-center/ui/index.html:339-394,1626-1695` |
| **F8** | UI 收件箱页面仅提供「状态筛选（未读/已归档/全部）+关键词搜索」，**前端未暴露 `severity`、`tag`、`since` 过滤**；渲染 `renderInboxList` 每页最多 30 条（`loadInbox` limit=30），Markdown/无表格分页 | `ui/index.html:86-102,784-830,814-827` |
| **F9** | 实时推送：SSE `GET /api/v1/stream`（`Last-Event-ID`/`lastEventId` 回放最多 100 条，25s 心跳）；WS `GET /api/v1/ws` 双向 JSON（`ping/notify/ack/register`，同源校验 `isSameOriginWS`，消息上限 128KB），支持 `excludeSelf` 防自发自收 | `server.go:491-566`；`ws.go:195-224,265-432` |
| **F10** | 入站消息（MQTT/Webhook/SSE/WS/HTTP-Poll）解析 JSON 时已支持 `tags`、`severity`、`dedupeKey`、`metadata`、`sourceCreatedAt`，但**同样无类型**，且对 `tags` 不做归一化/数量限制 | `server.go:133-222` |
| **F11** | 渠道模型 `ChannelConfig` 已有 `Tags`、`MinSeverity`、`Settings`、`EnvSecretKeys`、`InlineSecrets`（响应恒清空）、`RateLimitPerMin`、`MaxAttempts`；渠道凭据隔离与 SSRF 校验（`ValidateOutboundURL`）已落地 | `model/types.go:168-200`；`server.go:659-778`；`security/ssrf.go:38-40` |
| **F12** | 宿主 MCP 工具 `notify_send` / `notify_inbox_list` / `notify_inbox_ack` 通过 `CallNotifyCenterAsync` 调用插件 REST；`notify_send` 支持 `tags`/`channels`/`severity`/`dedupe_key`/`metadata`/`encrypt`/`e2ee_*`/`wait`，**`notify_inbox_list` 仅支持 `severity`，不支持 `tag` 过滤** | `src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.Notify.cs:22-190`；`PluginsMcpToolProvider.Schemas.cs:104-148` |
| **F13** | 工作流活动 `NotifyCenterActivity` 透传 `title/body/severity/tags/channels/dedupeKey/e2ee*`；外部插件（remote-build/net-doctor/system-cleaner/agents-hub）均调用 `/api/v1/notify` 并已传 `tags` | `WorkflowServiceActivities.cs:282-334`；`plugins/remote-build/internal/notify/client.go:54-90` 等 |
| **F14** | 插件控制台经平台 `subpath_proxy`（`plugin.json` 路由 `/`，`platform_session` 鉴权），独立端口 `127.0.0.1:18102`；`allowedCallers` 白名单控制插件互调 | `plugins/notify-center/plugin.json:27-70` |
| **F15** | 当前工作区存在**未提交改动**（只读观察）：`TryAddNotification` 并发去重、ETag/`If-None-Match`、`since`、`inbox/{id}/read|archive`、SSE `Last-Event-ID` 回放、入站去重改用 `TryAddNotification` 等 | `git diff plugins/notify-center/...`（本次调研未改动任何源码） |

### 1.2 合理推断（Inferences）

- **I1**：现有 `tags` 语义**双重使用**：既用于**渠道路由**（`dispatcher.resolveTargets`，`dispatcher.go:607`），又用于**收件箱过滤**（`store.ListInboxFiltered`，`store.go:217`）。若把用户理解的“消息标签”直接写入 `tags`，会**意外改变渠道路由行为**（新增标签可能让消息被送到原本不打算发的渠道，或反之）。这是需求 1 与需求 2 最大的交叉点，必须在设计上区分「路由标签」与「分类标签」或明确采用“显式 channels 优先”的规则。
- **I2**：由于存储是 2000 条上限的 JSON 快照，**聚合统计**（按类型/标签计数）在内存中一次遍历即可实现（O(N)，N≤2000，微秒级），无需引入 SQLite/倒排索引；但写入路径全量序列化 2000 条 JSON 在条目大时存在延迟，**统计接口不应触发写盘**。
- **I3**：`NotifyRequest` 与 `Notification` 均为 `omitempty` 风格 JSON，新增 `type` 字段天然向后兼容旧历史数据（读为 `""`）；旧客户端不传 `type` 时可由服务端按 `source`/`severity` 推断或默认 `notification`。
- **I4**：Raw Payload 调试若直接透传 `NotifyRequest`，会**暴露并可篡改** `source`、`originDeviceId`、`e2ee` 等敏感字段；虽经 `handleNotify` 的 header 优先覆盖（`X-LWT-Caller-Plugin`、`X-Client-Device-Id`），但控制台调试台需明确标注“仅调试用途、默认固定 source=manual-ui、不落盘明文密钥”，且 `e2ee.key` 不得写入浏览器本地存储/历史。
- **I5**：多设备调试需要“同一消息向多个设备/渠道分别投递并对比结果”，现有 `channels` 只按渠道 ID 扇出，**没有按 E2EE 设备定向/逐设备结果视图**；但现有 `deliveries` 列表（`GET /api/v1/deliveries?notificationId=`）已能提供每渠道投递状态，可作为基础复用。

### 1.3 待验证项（Unknowns）

| 编号 | 待验证项 | 影响 | 建议验证方式 |
| :--- | :--- | :--- | :--- |
| **U1** | “类型（Type）”期望是**单值受控枚举**（如 `system/alert/task/security/info/test`）还是**多值**（等价于标签）？ | 数据模型与过滤契约 | 向需求方确认；本文档推荐**单值 `type` + 多值 `tags`**，并允许用户自定义 type（字符串+校验规则） |
| **U2** | 是否需要在**渠道侧**按 `type` 过滤（如某渠道只收 `type=alert`）？ | 是否扩展 `ChannelConfig` 匹配逻辑 | 当前 `ChannelConfig` 仅有 `tags`/`minSeverity`；建议 MVP 不扩，增强期可选 `acceptTypes` |
| **U3** | 统计维度与时间窗口：仅“当前收件箱快照”统计，还是需要按天/周历史趋势？ | 是否需持久化计数或滚动窗口 | 快照上限 2000 条；建议 MVP 做**当前快照 + 可选 `since` 窗口**，历史趋势 YAGNI 不做 |
| **U4** | 手动发送是否需要“立即/定时/延迟”与“仅测试渠道不写收件箱（dry-run / saveToInbox=false）”？ | 调试台复杂度 | 建议支持 `saveToInbox=false`（字段已存在，`types.go:254`）与“仅预检 dry-run”（新增只解析不发送） |
| **U5** | 多设备调试中“设备”指 E2EE 设备（`/api/v1/e2ee/devices`）还是 WS/SSE 连接（`deviceId`）？ | 调试界面模型 | 现有两者都有：`e2ee/devices` 与 `deviceId` 查询头；建议调试台同时展示“渠道投递结果 + 在线 WS/SSE 连接（若可枚举）” |
| **U6** | 生产节点是否存在超过 2000 条历史消息需要一次性回填 `type`？ | 迁移脚本 | 迁移可惰性（读时推断），无需写盘回填 |

---

## 2. 需求 1 设计：消息类型（Type）、等级（Severity）与两级标签（Tag）统计、过滤

### 2.1 三维正交概念界定与两级标签规范（借鉴 DNSPodForNETCore）

为避免“类型、等级、标签”语义混用，参照兄弟项目 `DNSPodForNETCore` 的通知中心设计，明确三个**正交维度**：

- **Severity（严重等级，已有）**：强枚举 `info` / `warn` / `error` / `critical`，描述消息**有多紧急**（决定视觉高亮与渠道 `MinSeverity` 门槛）。
- **Type（消息类型，新增）**：**单值、低基数、受控语义**，描述消息**是什么业务类别**（内置 `system` / `alert` / `task` / `security` / `test` / `general`，支持点分扩展如 `security.login`、`build.failed`），未指定时归入默认类型 `general`（展示名：`默认 / 通用`），用于**一级分类与统计**。
- **Tag（两级标签，增强复用）**：**多值、两级分类管理**，描述消息**归属哪个业务域/对象**。采用 `group/label` 双轨兼容格式（单斜杠 `/` 分隔，严格限制最多两级，禁止 `a/b/c`、`/label`、`group/`）：
  - **带分类标签**：如 `ops/deploy`、`build/remote`、`device/nas-70` → 一级分类 `Group` = `ops` / `build` / `device`，二级标签 `Label` = `deploy` / `remote` / `nas-70`。
  - **存量/未分类标签（双轨兼容）**：无 `/` 的扁平标签（如 `prod`、`remote-build`、`alert`）**保持原值存储**，解析与统计时自动归入保留分类 `default`（中文展示名：`默认`）；显式 `default/xxx` 同样归入 `default` 组。
  - **无标签消息（`Tags` 为空）**：在统计中单独计入 `untaggedCount`，视图侧可归入 `默认 → 未打标`（按需筛选），不伪造落盘标签。
- **路由标签（现有 `tags`） vs 分类标签**：本方案**不新建第二套字段**（KISS），而是明确：`tags` 仍可参与路由（且 `sharesTag` 可轻量支持渠道配置 `ops/*` 整组通配与 `default/*` 默认组匹配），但**只要请求显式传了 `channels`，路由就不看 tags**（现状 `dispatcher.go:604-608` 已如此）。为避免“加了标签导致消息被错误路由”的意外，增加可选请求字段 `routeByTags *bool`（默认 `true` 保持兼容，设为 `false` 时仅作为分类标签，不参与路由）。判定表：

| 显式 `channels` 非空？ | `routeByTags` | 请求 `tags` | 渠道 `tags` | 目标渠道集合 |
| :---: | :---: | :--- | :--- | :--- |
| 是 | 任意 | 任意 | 任意 | 仅显式 `channels`（仍过 enabled/minSeverity/CanOutbound） |
| 否 | `false` | 任意 | 任意 | 所有 enabled 且 outbound 且 minSeverity 达标渠道（tags 仅分类） |
| 否 | `true`/缺省 | 空 | 任意 | 所有 enabled/outbound/minSeverity 达标渠道（兼容现状） |
| 否 | `true`/缺省 | 非空 | 有交集（含 `group/*` 通配） | `sharesTag` 命中的渠道 |
| 否 | `true`/缺省 | 非空 | 无交集 | 无目标，`skippedReasons` 记录原因 |

**两级标签解析与归一化对照表（`model.ParseTag` / `NormalizeTags`）**：

| 原始输入 | 归一化存储值 | 解析一级分类 `Group` | 展示分类名 | 二级标签名 `Label` |
| :--- | :--- | :--- | :--- | :--- |
| `"remote-build"`（存量无 `/`） | `"remote-build"`（保持原样） | `"default"` | `默认` | `"remote-build"` |
| `"default/alert"` | `"default/alert"` | `"default"` | `默认` | `"alert"` |
| `"ops/deploy"` | `"ops/deploy"` | `"ops"` | `ops` | `"deploy"` |
| `"/deploy"`、`"ops/"`、`"a/b/c"` | 忽略并写入响应 `warnings`（调试台前端即时报错） | — | — | — |
| `[]`（未传标签） | `[]` | 统计归入 `untaggedCount` | `默认 / 未打标` | — |

### 2.2 数据模型变更（向后兼容）

```go
// 新增常量（internal/model/types.go）
const (
    NotificationTypeSystem   = "system"
    NotificationTypeAlert    = "alert"
    NotificationTypeTask     = "task"
    NotificationTypeSecurity = "security"
    NotificationTypeTest     = "test"
    NotificationTypeGeneral  = "general" // 缺省（默认 / 通用）

    DefaultTagGroup = "default"
)

// Notification 增量字段
Type string `json:"type,omitempty"` // 单值；空 = 历史数据（读时按 severity/source 推断，不写回）
// NotifyRequest 增量字段
Type        string `json:"type,omitempty"`
RouteByTags *bool  `json:"routeByTags,omitempty"` // nil 视为 true
```

**规范化规则（统一在 `dispatcher.NotifyWithOrigin` 入口执行一次，入站 `handleIncomingMessage` 复用同一函数）**：
- `type`：`strings.ToLower(strings.TrimSpace())`；空 → `general`（或按 `severity`/`source` 推断）；限制 `[a-z0-9_.:-]{1,32}`；非法/超长 → `general` 并记录 `warnings`（不拒绝请求，避免破坏兼容）。
- `tags`：trim、去空、去重（大小写不敏感，保留首次展示大小写）；支持单斜杠两级格式 `group/label`（`Group <= 24`、`Label <= 32`、总长 `<= 64`，单段字符集 `[A-Za-z0-9_.:-]`）；最多 16 个；非法格式（含多个 `/` 或首尾 `/`）或超限项丢弃并落在响应 `warnings`。

**推断规则（仅历史/缺省读路径，不落盘覆盖）**：
```
type = "general"
if sev in {error, critical} => "alert"
else if strings.HasPrefix(source,"mcp") || strings.HasPrefix(source,"workflow") => "task"
else if strings.HasPrefix(source,"test") || title contains "测试" => "test"
```
> 说明：任何展示/统计都通过 `model.EffectiveType(n)` 与 `model.ParseTag(tag)` 计算，保证旧数据与新数据视图完全一致。

### 2.3 统计（Facets）API 设计

新增只读接口（不触发写盘、不改变 `inboxVersion`）：

```
GET /api/v1/inbox/stats?since=<RFC3339>&status=all|unread|archived
```

响应（OpenAPI/JSON Schema 示意，同时提供扁平 `topTags` 与两级树 `tagGroups`）：

```json
{
  "ok": true,
  "defaultGroupKey": "default",
  "total": 128,
  "unread": 12,
  "archived": 3,
  "untaggedCount": 14,
  "byType": [
    { "type": "alert", "displayName": "告警", "count": 40 },
    { "type": "general", "displayName": "默认 / 通用", "count": 88 }
  ],
  "bySeverity": [
    { "severity": "critical", "count": 2 },
    { "severity": "error", "count": 10 },
    { "severity": "warn", "count": 16 },
    { "severity": "info", "count": 100 }
  ],
  "topTags": [
    { "tag": "remote-build", "group": "default", "label": "remote-build", "count": 17 },
    { "tag": "ops/deploy", "group": "ops", "label": "deploy", "count": 9 }
  ],
  "tagGroups": [
    {
      "key": "default",
      "displayName": "默认",
      "count": 17,
      "children": [
        { "tag": "remote-build", "label": "remote-build", "count": 17 }
      ]
    },
    {
      "key": "ops",
      "displayName": "ops",
      "count": 9,
      "children": [
        { "tag": "ops/deploy", "label": "deploy", "count": 9 }
      ]
    }
  ],
  "computedAtUtc": "2026-12-23T11:20:00Z"
}
```

- **过滤一致性**：`stats` 与 `GET /api/v1/inbox` 共用同一过滤谓词（抽出 `store.InboxFilter` 结构体，避免两份逻辑漂移——现有 `ListInboxFiltered` 已有 8 个位置参数，扩展前必须重构为结构体，见 §3.2）。
- **扩展过滤参数**（`GET /api/v1/inbox`）：
  - `type=alert`（支持逗号多值 `type=alert,system`）
  - `tagGroup=ops`（一级分类精确过滤：`tagGroup=default` 匹配无 `/` 存量标签或 `default/*`；`tagGroup=ops` 匹配 `ops/*`；内存逐项精确比对，天然杜绝子串误命中）
  - `tags=ops/deploy,prod&tagMode=any|all`（`any` 默认；`tag` 旧参数等价 `tags` 单值，且 `tag=default/alert` 与 `tag=alert` 互相兼容）
  - `excludeTags=test`（可选，支持 `group/*` 整组排除）
- **排序/分页**：沿用现有 `cursor`（`nanos|id`）与 `limit<=200`，任何筛选条件变更时前端必须**重置 `cursor` 回归第一页**。

### 2.4 前端（插件控制台）展示与交互

> 插件控制台是**插件内嵌 `ui/index.html`**（`plugin.json:71-77` 的 `ui.entry`，经 `subpath_proxy` 暴露，不是宿主 `wwwroot` 主系统视图），因此**不受宿主 `frontend-gate.cjs` / `token-lint` 的 ESM 门禁直接约束**，但仍应遵循可访问性、无 Console Error、无彩色 emoji 污染、移动端可用等原则。

1. **复合过滤工具栏与两级标签筛选栏**（`ui/index.html:86-102` 附近）：
   - **第一行（基础筛选 + 统计条）**：状态切换（未读/已归档/全部）+ 类型下拉（`byType`）+ 严重等级下拉（`bySeverity`）+ 关键词搜索（**300ms 防抖** + 一键清除 `✕`）+ “重置全部筛选”按钮。
   - **第二行（一级标签分类 Pills）**：展示 `全部` / `默认` / `ops` / `build` 等一级分类（带数量角标，来自 `stats.tagGroups`）。
   - **第三行（二级子标签 Pills，按需展开）**：点击某一级分类后展开其下二级子标签，支持单选/多选（`any/all` 切换）。
2. **消息卡片与详情**：展示 `type` 徽章、`severity` 徽章与 `tags` 胶囊（支持点击卡片上的 `#tag` 快速反向过滤）。
3. **性能与刷新**：`loadStats()` 仅在筛选变更/手动刷新/收到新消息时调用，避免与 15s 健康轮询叠加；SSE 帧自动带上 `type` 字段。

---

## 3. 需求 2 设计：手动发送通知（可视化表单 + 高级原始推送）

### 3.1 模式划分与边界

| 模式 | 面向用户 | 输入 | 校验 | 行为 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 可视化表单** | 日常调试 | 标题/摘要/正文/等级/类型/标签/渠道/设备/幂等键/是否写收件箱/加密 | 前端即时 + 后端统一 | 组装 `NotifyRequest` 走统一发送管线 |
| **B. 原始 JSON（Raw Payload）** | 高级调试/回归 | 完整 `NotifyRequest` JSON（含 `metadata`、`e2ee`） | JSON 解析 + JSON Schema/结构校验 + 禁止字段提示 | 透传 `POST /api/v1/notify`；默认 `source=manual-ui` |
| **C. 预检（Dry-run，可选）** | 两者共用 | 同 A/B | 同 A/B | 新增 `POST /api/v1/notify/dry-run`（或 `?dryRun=true`），**只做解析、归一化、目标渠道解析 (`resolveTargets`)、预计投递数，不落库、不广播、不投递** |

**关键约束**：
- **统一管线**：Raw Payload 不做独立适配器，直接反序列化为 `model.NotifyRequest`，复用 `handleNotify` → `Dispatcher.NotifyWithOrigin`（路由、去重、限流、E2EE、SSRF、渠道适配全部一致），避免“调试走旁路、线上不一致”。
- **安全边界**：
  - `X-LWT-Caller-Plugin`/`source` 由控制台请求头覆盖（已在 `server.go:318-323` 实现），Raw Payload 中的 `source` 只在无头时生效；调试台固定发送 `source=manual-ui` 或在 UI 中显式允许覆盖（标注“审计来源”）。
  - `e2ee.key`/`inlineSecrets` **不得**写入浏览器 `localStorage`、请求历史、URL；历史仅记录脱敏后的请求体（`masker.Scrub` 或 `secret` 字段打码）。
  - `metadata` 可包含任意 JSON：限制总大小（现有 body 64KB、整体 256KB `maxRequestBodyBytes` `server.go:26`）、限制嵌套深度/键数，防止前端 `JSON.stringify` 卡顿与后端存储膨胀。
  - Raw Payload 不应允许直接调用内部测试端点或写渠道配置；调试台只暴露 `/api/v1/notify` 与 `dry-run`。
- **多设备调试增强**：
  - 渠道多选（现有 `channels` CSV/数组）→ 升级为多选列表（来自 `GET /api/v1/channels`，显示 `name/type/tags/enabled/minSeverity`）。
  - 目标设备：① E2EE 设备多选（`/api/v1/e2ee/devices`，用于公钥加密 recipients）；② WS/SSE `deviceId` 说明（当前服务端**不枚举**在线连接列表，只有 hub `Subscriber`；MVP 不暴露连接列表，仅展示“本页 deviceId”并说明 `excludeSelf`；若需要枚举，可后续在 `SSEHub` 增加只读 `GET /api/v1/streams`，标注为增强项）。
  - 发送后展示：`NotificationID`、`Deduplicated`、`QueuedDeliveries`、`SkippedReasons`、`Deliveries[]`（逐渠道状态/错误/HTTP 状态），并可一键跳转 `GET /api/v1/deliveries?notificationId=` 与收件箱详情。
  - **幂等调试**：同一请求可重复发送并观察 `deduplicated`（用于验证去重），并提供“清除/切换新 dedupeKey”快捷按钮；注意去重窗口 5 分钟（`store.go:20`）。
  - **请求历史**（仅当前浏览器会话 `sessionStorage`，默认保留最近 10 条、脱敏、限制大小 ≤100KB）：便于对比多设备/多渠道调试参数；提供“复用至表单”能力。
- **可视化表单与 Raw Payload 联动**：表单修改可生成 JSON（“查看等效 JSON”只读），Raw JSON 可通过“导入到表单”解析（无法识别的字段保留在 JSON 模式提示），避免两套状态分裂。

### 3.2 需要同时改造的内部结构（低耦合）

1. **`store.InboxFilter` 结构体化**：现在 `ListInboxFiltered(cursor, limit, unreadOnly, includeArchived, archivedOnly, severity, tag, keyword, since...)`（`store.go:175`）位置参数过多，新增 type/tags 会继续膨胀；建议定义 `InboxFilter{Cursor,Limit,UnreadOnly,IncludeArchived,ArchivedOnly,Severity,Type,Tags,TagMode,Keyword,Since}`，同时保留旧方法委托，最小化破坏面。
2. **统计复用**：`Store.InboxStats(filter)` 在一次读锁内遍历，输出 `byType/bySeverity/topTags`；不调用 `saveStateLocked`。
3. **类型推断函数**：`model.EffectiveType(n)` + `model.NormalizeType/NormalizeTags` 纯函数，方便单测。
4. **Dry-run**：在 `Dispatcher` 增加 `PreviewTargets(req)`（只调用 `resolveTargets` 与归一化，不写 store、不入队），`server.handleNotify` 识别 `?dryRun=true` 或新增端点；注意 dry-run 不能产生去重副作用（不能写入 `FindRecentByDedupe` 缓存，因为该缓存来自 store 实际数据，天然无副作用）。
5. **MCP/工作流透传**：`notify_send` schema 增加 `type`、`route_by_tags`；`notify_inbox_list` schema/handler 增加 `tag`、`type`（当前 handler 仅拼 `severity`，`PluginsMcpToolProvider.Notify.cs:126-139`）；`NotifyCenterActivity` 增加 `type` 参数透传（可选，兼容旧流程）。宿主侧仅为**常量/JSON 字段透传**，无需新反射、无 AOT 影响（`JsonSerializerContext` 不涉及动态类型；仅字符串拼接 JSON）。

---

## 4. 交叉影响专项分析（重点）

| # | 交叉影响面 | 现状证据 | 影响分析 | 隔离/规避方案 |
| :--- | :--- | :--- | :--- | :--- |
| **X1** | **Type/Tag 新功能 ↔ 渠道路由标签** | `dispatcher.resolveTargets` 用 `ch.Tags` 与请求 `tags` 匹配（`dispatcher.go:607,759`） | 用户新增分类标签会导致消息被路由到额外渠道；Raw Payload 调试时标签变化会改变投递目标，造成“调试即打扰” | 明确语义 + `routeByTags=false` 选项；调试台在表单/Raw 模式显示“预计命中渠道”（dry-run），并在无显式 `channels` 时强提示标签会影响路由；UI 将“路由标签”与“分类标签”分栏或默认把可视化表单的标签设为仅分类（发送 `routeByTags=false`），保持旧 API 调用默认 true 兼容 |
| **X2** | **标签 ↔ 统计性能/存储** | 2000 条内存快照 + 每次写全量 `MarshalIndent` + `fsync`（`store.go:18,630`） | tags 数量/长度若不加限制，写盘体积与 `ListInboxFiltered`/`stats` 遍历成本上升；Malformed 标签也会污染 facets | 限制标签长度/数量/字符集（§2.2），保持大小写不敏感去重；统计接口只读不落盘；topTags 截断 top 50；不引入新存储文件 |
| **X3** | **Type 字段 ↔ 历史数据/旧客户端** | `Notification` 无 type；`NotifyRequest` 无 type（F1/F2）；历史 `notify-center-state.json` 无字段 | 旧 JSON 反序列化安全（`omitempty` 零值），但 UI 统计若直接读 `n.Type` 会出现大量 `""` | 读路径统一 `EffectiveType()` 推断；不写回历史；旧客户端不传 type → 归一化为推断值/general，不影响既有推送 |
| **X4** | **去重 ↔ 手动发送/Raw 调试** | `FindRecentByDedupe` + `TryAddNotification` 双层去重，5 分钟窗口；`saveToInbox=false` 跳过去重入库但 `NotifyWithOrigin` 入口仍先查重（`dispatcher.go:280`） | 调试台反复发送相同 `dedupeKey` 会被静默去重（返回既有 ID、不扇出渠道）；而 `saveToInbox=false` 仍会因同 dedupeKey 被拦，易造成“测试无效果”困惑 | UI 默认不自动填 `dedupeKey`（避免误去重），并显式显示 `Deduplicated=true` 提示；文档写明去重窗口；可选给调试台提供“一键生成随机 dedupeKey”；不建议为调试关闭去重（保持线上行为一致）；若确需绕过，使用不同 dedupeKey 而不是新旁路 |
| **X5** | **并发写入 ↔ 统计/列表** | `Store.mu` 单 `RWMutex` 保护所有读写；每次通知写盘全量 JSON 在写锁内（`store.go:90-112`） | 高频手动调试（连点发送）会串行化写盘并使读请求（inbox/stats/SSE 广播）短暂阻塞；若未来引入后台统计缓存可能数据竞争 | 沿用单锁，统计在读锁内完成；UI 发送按钮防抖/禁用直到返回；不加缓存；如后续出现性能问题再考虑“延迟合并写盘”，MVP 不做（YAGNI） |
| **X6** | **实时推送 ↔ Raw Payload/多设备** | SSE `Last-Event-ID` 回放 + WS `excludeSelf`（`server.go:491-566`；`ws.go:350-380`） | Raw Payload 可伪造 `originDeviceId`；虽然 WS 强制用真实 `connID`/`sub.DeviceID()`，但 HTTP 路径 `X-Client-Device-Id` 头由调试台可设，可能让本端以为“是自己发的”被 `excludeSelf` 抑制回显，或相反在其它设备误显 | 控制台固定带真实本页 `CLIENT_DEVICE_ID`；文档说明 `excludeSelf` 仅用于防自发回显；Raw 调试用于多设备验证时允许显式填 `originDeviceId` 并在 UI 提示；服务端已有 `source` 绑定，无需改信任模型 |
| **X7** | **E2EE ↔ 原始推送** | `NotifyRequest.E2ee` 含明文临时 `Key`（`types.go:238-243`）；入口加密/渠道复用 `e2eeKey`；`Masker.Register` 防日志泄露（`dispatcher.go:293-296`） | Raw JSON 中粘贴明文 `key` 可能被浏览器 autofill/历史/扩展记录；错误信息若回显 key 有泄露风险（已有 masker 脱敏） | 调试台 Raw JSON 中 `e2ee.key` 输入使用密码框 + 不持久化；历史记录剔除/key 替换为 `***`；提示“对称方案优先复用渠道密钥，避免输入明文”；聚焦非对称 `jwe-ecdh-p256`（公钥，可安全展示） |
| **X8** | **渠道限流/投递失败 ↔ 多设备调试** | 默认 30 次/分钟/渠道，超限 `rate_limited` 置 retrying 10s；队列 256/4 workers，满则 `queue_full`（`dispatcher.go:24-26,400-420`） | 批量调试（多设备/多渠道循环）会触发限流，`wait=true` 下同步执行耗时累加；用户可能误判为失败 | 调试台展示每个渠道 `status`/`lastErrorMasked`/`nextRetryAtUtc`；提示限流与队列状态（`/health` 有 `queuePending/queueRetrying/queueFull` 相关计数，`server.go:277-298`）；避免自动重试风暴；建议调试台默认 `wait=true` 但限制单次最多选择 N 个渠道（软提示） |
| **X9** | **SQLite/存储迁移 ↔ 无** | 通知中心存储是 JSON 文件而非 SQLite（`store.go:18-23`）；SQLite 仅在 LWT 宿主其他模块 | 无需 SQL 迁移；新增字段纯 JSON 兼容 | 仅需确认 `load()` 对未知字段宽容（`json.Unmarshal` 默认忽略未知字段，未来降级回滚旧版本时旧二进制读取新文件**忽略 `type` 字段**，兼容；但旧二进制写回会丢失新字段——回滚需知晓） |
| **X10** | **权限与安全策略 ↔ 手动发送** | 插件控制台走 `platform_session` 鉴权（`plugin.json:38-52`）；插件互调走 `allowedCallers` + `PluginInteropAuth`；MCP 需 API Key `AllowPlugins`（`ui/index.html:480`）；SSRF 校验（`security/ssrf.go`） | Raw Payload 调试台本质是“管理员手动触发任意通知”，需确保**不能**被未授权插件/外部直接调用调试端点；也不能通过 Raw 绕过渠道 SSRF 或凭据（它只发通知，不改渠道配置，风险可控）；但 `source=manual-ui` 需可审计 | 调试端点仅挂控制台同源路由（+平台会话）；不暴露给 `allowedCallers` 插件互调（或仅限 admin MCP）；Raw 仅接受 `NotifyRequest` 字段，忽略/拒绝未知配置类字段；保留 `operationLogger`/服务端审计日志记录 source=manual-ui；禁止在响应中回显凭据（沿用 `ChannelConfig.Redacted` 与 `masker.Scrub`） |
| **X11** | **MCP 调用链 ↔ 新字段** | `PluginsMcpToolProvider.Notify.cs` 手工拼 JSON（`StringBuilder`/`Utf8JsonWriter`）；Schema 静态 JSON（`Schemas.cs:104`） | 若不同步 MCP Schema，AI 无法使用新 type/tag 过滤；但旧 schema 仍兼容（缺省字段） | 增量扩展 schema 与 handler；宿主侧纯字符串，无 AOT 风险；单测覆盖新增字段透传；不动现有必填 `body` 契约 |
| **X12** | **自动测试/回归门禁 ↔ UI 改动** | `scripts/acceptance-cases.json` 含通知中心用例；`tests/frontend/*` 宿主门禁不覆盖插件内嵌 `ui/index.html` | 现有自动化可能只测 REST 契约；UI 调试台若引入内联脚本需确保无 `pageerror`、无 XSS（渲染用户输入必须 `esc()`，现状 `esc` 已用于标题/正文/tags） | 新 UI 严格复用 `esc()`；Raw JSON 预览只读转义；新增 Playwright/浏览器验收用例（见 §7）；敏感字符/大 payload 边界测试 |
| **X13** | **Native AOT 兼容性 ↔ 无新增宿主重依赖** | 宿主 .NET 10 AOT；插件为独立 Go 静态 ELF | 本次改动主体在 Go 插件与插件内嵌 UI；宿主仅改 MCP schema/handler 与工作流参数（字符串契约），不引入反射/动态序列化 | 宿主变更仅限 `PluginsMcpToolProvider.Notify.cs` / `Schemas.cs` / `WorkflowServiceActivities.cs` 的显式字段；不新增 NuGet 包；Go 插件零外部依赖（`go.mod` 仅标准库，除现有） |

### 4.1 两需求之间的交叉（需求 1 ↔ 需求 2）

- 调试台**必须**能设置 `type` 与 `tags`（否则无法验证类型/标签统计与过滤），并且发送后应**立即刷新**收件箱与 `stats`（触发 `loadInbox()` + `loadStats()`）。
- 调试台可将“发送结果”与“统计变化”并排展示（如 `alert` 计数 +1）。
- 调试台“仅分类标签”默认关闭路由匹配（`routeByTags=false`），避免调试消息误触真实渠道；这是两需求交叉最重要的默认安全策略。
- 调试台生成的 Raw JSON 示例应包含 `type`/`tags` 字段并带注释性说明（JSON 本身不支持注释，使用侧边说明面板/预设模板）。

---

## 5. 架构方案与方案对比

### 5.1 候选方案对比

| 维度 | 方案 A：**增量扩展 JSON 模型 + 统一 REST 调试台**（推荐） | 方案 B：引入 SQLite/独立通知库 + 查询索引 | 方案 C：独立“通知测试”脚本/CLI 而不改插件 |
| :--- | :--- | :--- | :--- |
| 改动面 | 小：`types.go`/`store.go`/`dispatcher.go`/`server.go`/`ui/index.html` + 宿主 MCP 透传 | 大：需替换持久化层、迁移 2000 条 JSON、增加 SQL 查询与迁移工具 | 中：需维护新工具，且与真实渠道/SSRF/E2EE 行为漂移 |
| 与现有兼容 | 高（`omitempty`，旧客户端/旧数据兼容） | 中（迁移风险、回滚复杂度高） | 中（容易出现“测试脚本能发、插件不能发”的假象） |
| 性能 | 足够（≤2000 条内存遍历，统计 O(N)） | 更优（大数据量/长期历史） | N/A |
| 安全一致性 | 高（复用 `handleNotify`/Dispatcher 全部校验） | 高但需重写查询路径 | 低（绕过 `platform_session` 或复制安全逻辑） |
| 复杂度/维护 | 低（KISS/YAGNI） | 高 | 中 |
| 结论 | **✅ 推荐（MVP + 增强）** | ❌ 当前数据量未到瓶颈，YAGNI；仅在未来需要长期历史/多节点共享时重评 | ❌ 拒绝作为主方案；可保留为运维辅助 |

### 5.2 架构组件图（C4 Container / 组件视角）

```mermaid
flowchart LR
  subgraph Browser["浏览器（LWT 管理员）"]
    UI["notify-center 控制台<br/>ui/index.html<br/>可视化表单 + Raw JSON 调试台<br/>收件箱筛选/统计"]
  end
  subgraph Host["LWT 宿主 .NET 10 AOT"]
    Proxy["Platform subpath_proxy<br/>platform_session 鉴权"]
    MCP["PluginsMcpToolProvider<br/>notify_send / notify_inbox_list / notify_inbox_ack"]
    WF["NotifyCenterActivity<br/>工作流 notify 步骤"]
  end
  subgraph Plugin["notify-center（Go 常驻插件 127.0.0.1:18102）"]
    API["REST API<br/>POST /api/v1/notify (+dryRun)<br/>GET /api/v1/inbox (+type/tags)<br/>GET /api/v1/inbox/stats"]
    WS["WS /api/v1/ws + SSE /api/v1/stream"]
    Disp["Dispatcher<br/>归一化(type/tags)<br/>去重/路由/限流/E2EE/队列"]
    Store["Store（RWMutex）<br/>notify-center-state.json<br/>InboxFilter / InboxStats"]
    Ch["Channels<br/>HTTP/Webhook/PushPlus/Bark/ntfy/Gotify/IM/MQTT/SSE/WS"]
  end
  UI -->|"同源 HTTP / WS"| Proxy --> API
  API --> Disp --> Store
  Disp --> Ch
  API --> WS
  MCP -->|"Plugin InvokeServiceAsync"| Proxy
  WF -->|"Plugin Invoke"| Proxy
  UI -.->|"经 proxy 调 MCP 无关"| API
```

### 5.3 发送时序图（手动调试 → 统一管线 → 事件流/统计）

```mermaid
sequenceDiagram
  participant U as 控制台 UI
  participant API as REST Server
  participant D as Dispatcher
  participant S as Store
  participant C as Channels
  participant H as SSE/WS Hub
  U->>API: POST /api/v1/notify?dryRun=true (Raw JSON or 表单组装)
  API->>D: PreviewTargets(req)（仅归一化+resolveTargets）
  D-->>API: 预计目标/跳过原因（不写库、不广播）
  API-->>U: 预检结果
  U->>API: POST /api/v1/notify?wait=true
  API->>D: NotifyWithOrigin(req, source=manual-ui, originDeviceId)
  D->>D: NormalizeType/NormalizeTags
  D->>S: FindRecentByDedupe / TryAddNotification（单锁去重+写盘）
  S-->>D: stored / deduplicated
  D->>H: BroadcastNotificationExcept(stored, connID, deviceId)
  D->>S: resolveTargets(req.Channels, req.Tags, severity, routeByTags)
  D->>C: 投递/入队（受限流与重试约束）
  D-->>API: NotifyResponse（deliveries/skippedReasons）
  API-->>U: 响应（展示逐渠道结果）
  Note over U: 发送后 loadInbox() + loadStats() 刷新筛选与统计
```

### 5.4 类型/过滤判定状态机（数据读取路径）

```mermaid
stateDiagram-v2
  [*] --> Loaded: Store.load() 解析 JSON
  Loaded --> Effective: Notification.Type 为空?
  Effective --> General: 推断规则 → general/alert/task/test
  Effective --> Typed: 已有 type 原样保留
  General --> Filter: GET /inbox 过滤 (type/tags/severity/status/q/since/cursor)
  Typed --> Filter
  Filter --> Listed: 返回条目 + nextCursor
  General --> Stats: GET /inbox/stats 聚合
  Typed --> Stats
  Stats --> [*]: byType/bySeverity/topTags（只读，不写盘）
```

### 5.5 设计模式评估（按变化点，不为了模式而模式）

| 变化点 | 是否值得引入模式 | 评估 |
| :--- | :--- | :--- |
| 过滤条件不断增加 | **结构体 `InboxFilter` + 组合谓词函数**（轻量组合/策略） | 值得：消除 8+ 位置参数；纯函数易测；不需要完整 Strategy 接口 |
| Raw Payload vs 表单 | **统一适配到 DTO**（表单 → `NotifyRequest`，Raw → 反序列化 `NotifyRequest`） | 值得：简单映射，无需复杂工厂 |
| dry-run 与正式发送 | **同一 Preview/Notify 分离函数**（模板方法思路，但直接两函数即可） | 不值得抽象基类；KISS |
| 类型归一化 | **纯函数 + 查表** | 不值得状态机 |
| 统计 | **单次遍历聚合器**（观察者过度设计） | 不值得引入观察者/缓存观察者；Store 写锁内可维护增量计数，但 2000 条遍历足够，YAGNI（若未来性能退化可做写时增量 `byType`，标注为增强） |
| 渠道投递 | 现有 `ChannelAdapter` 适配器/策略已存在，不新增 | 复用现状 |

---

## 6. 契约与接口变更汇总

### 6.1 REST API（notify-center，兼容扩展）

| 接口 | 变更 | 兼容性 |
| :--- | :--- | :--- |
| `POST /api/v1/notify` | 请求可选 `type`、`routeByTags`；`?dryRun=true` 仅预检；响应 `NotifyResponse` 可选 `warnings` | 完全向后兼容（未知字段忽略/缺省） |
| `GET /api/v1/inbox` | 新增 `type`、`tagGroup`、`tags`、`tagMode`、`excludeTags`；现有 `tag/severity/q/since` 保留 | 向后兼容 |
| `GET /api/v1/inbox/stats` | **新增**（只读聚合） | 新增端点 |
| `GET /api/v1/channels` / `e2ee/devices` | 调试台复用，不改契约 | — |
| `GET /api/v1/deliveries?notificationId=` | 调试结果页复用，不改契约 | — |

### 6.2 存储 Schema 变更

- 文件：`notify-center-state.json` 中 `notifications[].type`（可选字符串）。
- 无需版本字段/迁移脚本；旧文件可读；旧二进制回滚读取新文件会忽略 `type`（但写回时将丢失新字段——回滚须知）。
- `channels.json`、`e2ee-devices.json` 不变。

### 6.3 宿主契约（MCP / Workflow）

- `PluginsMcpToolProvider.Schemas.cs`：`notify_send` 增加 `type`、`route_by_tags`；`notify_inbox_list` 增加 `tag`、`type`。
- `PluginsMcpToolProvider.Notify.cs`：拼接对应 JSON/query（纯字符串，无 AOT 反射）。
- `NotifyCenterActivity`：可选读取 `type`（缺省不传，行为不变）。

### 6.4 JSON Schema（Raw Payload 调试台使用，与 `NotifyRequest` 一致）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "NotifyRequest",
  "type": "object",
  "properties": {
    "title": { "type": "string", "maxLength": 512 },
    "summary": { "type": "string", "maxLength": 2048 },
    "body": { "type": "string", "maxLength": 65536 },
    "severity": { "enum": ["info", "warn", "error", "critical"] },
    "type": { "type": "string", "pattern": "^[a-z0-9_.:-]{1,32}$" },
    "tags": { "type": "array", "maxItems": 16, "items": { "type": "string", "maxLength": 64, "pattern": "^[A-Za-z0-9_.:-]{1,32}(/[A-Za-z0-9_.:-]{1,32})?$" } },
    "channels": { "type": "array", "items": { "type": "string" } },
    "dedupeKey": { "type": "string", "maxLength": 128 },
    "source": { "type": "string" },
    "originDeviceId": { "type": "string" },
    "metadata": { "type": "object" },
    "saveToInbox": { "type": "boolean" },
    "routeByTags": { "type": "boolean" },
    "e2ee": {
      "type": "object",
      "properties": {
        "enabled": { "type": "boolean" },
        "scheme": { "enum": ["jwe-ecdh-p256", "jwe-pbes2", "jwe-a256kw"] },
        "scope": { "enum": ["body", "both"] },
        "recipients": { "type": "array", "items": { "type": "string" } },
        "key": { "type": "string", "description": "仅本次内存，不落盘/不记录历史" }
      }
    }
  },
  "anyOf": [
    { "required": ["title"] },
    { "required": ["body"] }
  ]
}
```

---

## 7. 分期实施计划（MVP → 增强）

### Phase 1（MVP，约 1~2 天，可零停机热更）
1. **模型与归一化**：`types.go` 增 `Type`、`RouteByTags`、常量与 `NormalizeType/NormalizeTags`、`EffectiveType`；`dispatcher.go` 入口调用（入站 `server.go handleIncomingMessage` 同步归一化）。
2. **过滤与统计**：`store.go` 抽出 `InboxFilter` 结构体 + `InboxStats`；`server.go` 新增 `type/tags/tagMode` 解析与 `GET /api/v1/inbox/stats`。
3. **Dry-run**：`dispatcher.PreviewTargets` + `handleNotify` 支持 `?dryRun=true`（或独立端点）。
4. **UI 收件箱**：类型/标签/等级筛选 + 统计条 + 详情 `type` 徽章；发送后自动刷新 stats。
5. **UI 发送测试升级**：可视化表单补齐 `summary`、`type`、`routeByTags`（默认仅分类）、`saveToInbox`、`dedupeKey`、渠道多选；新增 Raw JSON 模式（编辑、Schema 提示、预检、发送、结果与 delivery 展示）；`sessionStorage` 脱敏历史。
6. **宿主透传**：MCP schema/handler 增字段（可放同一发布批次；热更插件后宿主需随版本更新）。
7. **测试**：Go 单测（归一化/过滤/统计/dry-run 不落库/去重交互/旧数据 EffectiveType）；UI 手动/Selenium 验收。

### Phase 2（增强，按需）
1. **渠道结构化匹配规则（借鉴 DNSPodForNETCore `NotificationChannelFilterRules`）**：在 `ChannelConfig` 增加可选 `filterRules`（`mode: all|match_rules`、`matchMode: all|any`、`severities`、`types`、`tags` 含 `group/*` 通配、`excludeTags` 黑名单、空规则 fail-closed），并在 UI 提供可视化规则配置与实时摘要预览。
2. 在线连接可枚举（`GET /api/v1/streams` 只读，仅管理员）用于多设备在线状态展示；WS `register` 多设备调试面板。
3. 请求历史/对比（近期发送记录，含逐渠道结果差异），可导出脱敏 JSON。
4. 统计 `since` 窗口与按时间分桶（若确有需要）。
5. 可选：增量计数缓存优化（若 2000 条遍历成为瓶颈，再在写锁内维护 `byType`/`tagCounts`，避免过度设计）。

### 回退方式
- **代码回退**：Go 插件为常驻原生二进制，可回滚到上一版本二进制并重启插件（`POST /api/Plugins/notify-center/Restart` 或热更流程），**0 容器重建**；宿主改动可通过既有部署回滚（`-Rollback` / HotBundle 槽位回退）。
- **数据回退**：新字段 `type` 对旧代码无影响（忽略）；若回滚后旧二进制写入会丢弃 `type`（数据降级容忍，仅统计失去类型，消息正文/标签/投递不受影响）；无需数据库回滚脚本。
- **UI 回退**：插件内嵌静态资源随插件版本打包，回滚二进制即回滚 UI。

---

## 8. 可测验收标准

### 8.1 后端 Go 单测（`plugins/notify-center/internal/...`）
- `NormalizeType`：空/非法/大小写/超长 → 预期值；`NormalizeTags`：去重（不区分大小写）、trim、超 16 截断、非法字符过滤。
- `EffectiveType`：历史空 type + `severity=critical` → `alert`；`source=mcp` → `task`；普通 → `general`。
- `ListInboxFiltered`：`type` 多值、`tags` any/all、`excludeTags`、与 `severity/q/since/cursor` 组合、`tag` 旧参数兼容。
- `InboxStats`：计数与列表一致；只读（不调用 `saveStateLocked`，`state.json` mtime 不变）。
- 去重/并发：并发 `TryAddNotification` 同 `dedupeKey` 仅一条（现有测试扩展）；`saveToInbox=false` 不写库且 `dryRun` 完全不写库不广播。
- `routeByTags=false`：无 `channels` 时命中全部可用渠道且不受 tags 限制；`true` 时与旧 `sharesTag` 行为一致。
- 入站 JSON 含 `type/tags` 正确入库并归一化。
- E2EE：Raw 请求含 `e2ee.key` 不出现在响应/日志/状态文件。

### 8.2 宿主回归
- `PluginsMcpToolProvider` 单测：`notify_send` 含 `type`/`routeByTags` 透传；`notify_inbox_list` 含 `tag`/`type` query；无该字段时请求体与旧版一致。
- `dotnet test` 相关 MCP/工作流测试通过；Native AOT 发布不受影响（无新反射/动态序列化）。
- 既有门禁：`node scripts/verify-ui-and-agent-contracts.mjs`、`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`（宿主侧未改主前端，应保持通过）。

### 8.3 前端/真机验收用例（声明式，可追加到 `scripts/acceptance-cases.json`）
| 用例 | 步骤 | 通过标准 |
| :--- | :--- | :--- |
| `UI-NOTIFY-FILTER-01` | 打开通知中心收件箱，选择 `type=alert` 与标签 `prod` | 列表仅显示匹配项；无 `pageerror`；统计条数字与列表/接口一致 |
| `UI-NOTIFY-STATS-01` | 发送一条 `type=test`、tags=`[qa,deviceA]` 通知后刷新 | `byType.test` 与 `topTags.qa/deviceA` 计数 +1；`unread` 同步 |
| `UI-NOTIFY-MANUAL-01` | 可视化表单：选 2 个渠道，`routeByTags=false`，填 type/tags，发送 | 返回 `notificationId`、每渠道 `deliveries` 状态可见；收件箱出现新消息且 type/tags 正确 |
| `UI-NOTIFY-RAW-01` | Raw JSON 模式：编辑含 `metadata`/`e2ee`/`channels` 的完整 JSON，先 dry-run 再发送 | dry-run 显示预计目标且不产生新消息；发送后结果与 dry-run 一致 |
| `UI-NOTIFY-RAW-02`（负例） | 提交非法 JSON / 缺失 title+body / 超 64KB body | 前端与后端均给出明确错误；不崩溃、无 Console Error；不产生消息 |
| `UI-NOTIFY-DEDUPE-01` | 同一 `dedupeKey` 连续发送两次 | 第二次响应 `deduplicated=true`；UI 明确提示；不重复扇出渠道 |
| `UI-NOTIFY-ROUTE-01` | 不指定 `channels`、传 `tags` 且 `routeByTags` 分别 false/true | false 时投递全部可用渠道；true 时仅标签匹配渠道；与判定表一致 |
| `SYS-NOTIFY-COMPAT-01` | 用旧格式请求（无 `type`/`routeByTags`）调用 `/api/v1/notify` | 200/202 正常、入库、按旧规则路由；`EffectiveType` 展示合理 |

### 8.4 性能与安全验证
- 2000 条（含 16 标签）下 `GET /inbox/stats` 响应 < 50ms（容器内实测；内存遍历预期微秒级，含 HTTP/代理开销）。
- 发送 20 条连续调试触发限流后返回 `rate_limited`/`retrying` 且 UI 显示原因。
- 确认响应、状态文件、SSE/WS 帧、浏览器历史中均**无明文凭据/临时 key**。

---

## 9. 业界对比与复用评估

| 方案/产品 | Type/Tag 实践 | 手动调试/原始推送 | 可借鉴点 | 不采纳原因 |
| :--- | :--- | :--- | :--- | :--- |
| **ntfy** | 无原生 `type`，用 **Tags（动态）** + Priority；标签在客户端展示与过滤 | 支持 curl/Web UI 发布；有模板/调度 | 标签作为轻量分类；现有 `Tags` 已与 ntfy header 对接（`http_adapters.go:212-214`） | 不引入其服务端依赖 |
| **Gotify** | 无标签/类型原生字段，靠 `extras` 自定义 | Web UI 可手动发消息；应用 Token | `extras` ≈ 现有 `Metadata`；保留 `Metadata` 透传即可 | 其优先级模型与 LWT severity 已映射（`http_adapters.go:236`） |
| **Apprise** | 侧重多目标 URL 聚合，无统一类型/标签模型 | CLI 手动测试各 URL | “多目标一次性扇出并逐目标返回结果”的调试心智 | LWT 已有 `channels` 扇出与 `deliveries` 结果，无需引入 |
| **Bark** | 支持 `group`/`icon`/`sound`/`level`（类似 type/元数据） | 手动 GET/POST 调试 | `group` 可映射为 `type` 或标签 | 不引入外链依赖 |
| **Shoutrrr** | URL scheme 多服务适配，Go 实现 | CLI 调试 | 逐服务适配器思路（现有 `ChannelAdapter` 已有） | 引入新 Go 依赖与二进制增重，违背零依赖/轻量化 |
| **DNSPodForNETCore（内部参考）** | `Severity` + `EventKey`（点分命名空间）+ **两级标签 `group/label`**（无 `/` 归入 `default`/“默认”）；渠道侧 `NotificationChannelFilterRules`（维度内 OR / 维度间 AND / fail-closed） | 站内收件箱动态标签云、300ms 防抖搜索、滑出详情抽屉 | **直接借鉴**：两级标签 `group/label` 兼容模型、`tagGroups` 分组聚合、渠道规则的 fail-closed 与维度组合语义 | LWT `notify-center` 为 Go 单文件 JSON 插件，无需照搬 SqlSugar/数据库表结构 |
| **Webhook.site / Hookdeck 类调试器** | 请求捕获、重放、历史对比 | **Raw JSON 编辑 + 预设模板 + 历史记录 + 响应对比** | 调试台 Raw 模式、预检、历史/对比 | 不引入外部服务；仅在插件自带 UI 实现 |

**复用结论**：完全复用现有 Go 标准库 JSON、`Store` 内存模型、`Dispatcher` 路由/去重/限流/E2EE、`ChannelAdapter` 与插件控制台；**不引入** Apprise/Shoutrrr/SQLite/新前端框架。唯一新增基础设施是 `InboxFilter`/`InboxStats` 只读逻辑与 UI Raw 编辑器（原生 `<textarea>` + 前端 `JSON.parse` 即时校验即可，无需引入代码编辑器库，KISS）。

---

## 10. 风险矩阵与决策记录

| 风险 | 概率 | 影响 | 缓解 |
| :--- | :---: | :---: | :--- |
| 标签误改路由导致调试消息打扰生产渠道 | 中 | 高 | `routeByTags` 默认策略：旧 API 缺省 true 兼容；调试台可视化模式默认 false 并显示 dry-run 预计目标 |
| 调试台 Raw JSON 泄露 `e2ee.key` | 中 | 高 | 不落 localStorage/历史；历史脱敏；密码框输入；提示使用公钥方案 |
| 大量标签/超长 tag 撑大状态文件 | 低 | 中 | 归一化截断（16×48）；单次请求大小上限（现有 64KB body/256KB body total） |
| 回滚旧版本后 type 字段丢失 | 低 | 低 | 文档说明；旧数据仍可按 `EffectiveType` 推断；不阻塞消息功能 |
| UI 内嵌脚本引入 XSS | 低 | 高 | 所有用户输入经现有 `esc()`；Raw 预览只读转义；不 `innerHTML` 拼接未转义 JSON |
| Go/宿主版本不同步（MCP schema 缺字段） | 低 | 低 | 新字段在宿主侧为可选；插件先兼容旧请求；验收覆盖缺省字段 |

**决策记录（ADR 简表）**：
- ADR-1：复用 `tags` 字段，不引入第二套 classificationTags；新增单值 `type`。
- ADR-2：存储继续 JSON 快照，不引入 SQLite；统计只读遍历。
- ADR-3：Raw Payload 直接复用 `NotifyRequest` 与现有 notify 管线，不建旁路。
- ADR-4：调试台预期目标通过 dry-run 呈现，标签对路由的影响可控可预览。
- ADR-5：不新增第三方编辑器/推送库/前端构建链。

---

## 11. 交付物与未决确认项

- **本次唯一交付物**：本调研与方案文档（无任何业务源码修改）。
- **实施前需确认**：§1.3 的 U1（type 是否单值/枚举范围）、U4（是否要纯 dry-run 与不写收件箱）、U5（“多设备”口径）。若需求方无额外偏好，按本文推荐默认实施。
