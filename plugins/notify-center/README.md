# notify-center（LWT 统一通知中心）

零外部依赖的 Go 1.24 常驻原生插件（默认端口 `18102`），提供持久化收件箱（Pull 游标分页 + SSE 实时流）、HTTP/Webhook（含 **PushPlus**、Bark、ntfy、Gotify、企业微信、钉钉、飞书、通用 Webhook 模板）、纯 Go MQTT v3.1.1 双向收发，以及宿主 MCP 工具接入。

## 快速接入

1. **互调白名单**：常用内置插件已在 `plugin.json` 的 `security.allowedCallers` 中放行；新增自定义插件时把其 ID 加入该数组。
2. **其他插件调用（推荐）**：`POST ${LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke`，请求头携带 `X-LWT-Internal-Secret: ${LWT_INTERNAL_SECRET}`，`body` 中 `pluginId="notify-center"`、`actionOrPath="/api/v1/notify"`、`payload` 为通知 JSON 字符串。
3. **工作流调用**：使用 `activityType: "notify"`（`NotifyCenterActivity`），参数支持 `title`、`body`、`severity`、`tags`、`channels`、`dedupeKey`。
4. **MCP 调用**：通过 LWT `/mcp` 调用 `notify_send`、`notify_inbox_list`、`notify_inbox_ack`、`notify_channel_test`。
5. **外部 HTTP / Pull 收件箱**：`/plugins/notify-center/api/v1/{notify,inbox,inbox/ack,stream}`。

完整可复制示例（Go / Node.js / curl / Workflow / MCP）见插件控制台右上角 **「接入说明」** 页面。

## 凭据与模板安全

- 渠道凭据统一存放于宿主「共享环境」（`SharedEnvProfiles v2`，配置集 `notify-default`，AES-256-GCM 加密，授权 `notify-center`），渠道中仅配置 `envSecretKeys` 引用环境变量名。
- 自定义 Webhook `bodyTemplate` 支持 `| json` 转义过滤器（如 `{{.Title | json}}`、`{{.Body | json}}`），避免引号或换行破坏 JSON。
