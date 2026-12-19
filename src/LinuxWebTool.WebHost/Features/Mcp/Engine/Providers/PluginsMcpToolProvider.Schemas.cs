using System.Text.Json;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;

public sealed partial class PluginsMcpToolProvider
{
    private static JsonElement Schema(string json) => JsonDocument.Parse(json).RootElement.Clone();

    private static readonly JsonElement EmptyObjectSchema = Schema("""{ "type": "object" }""");

    private static readonly JsonElement PluginControlSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "插件唯一 ID" },
            "action": { "type": "string", "description": "控制动作：start (启动) | stop (停止) | restart (重启)", "enum": ["start", "stop", "restart"] }
        },
        "required": ["plugin_id", "action"]
    }
    """);

    private static readonly JsonElement PluginInvokeSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "微服务插件 ID" },
            "path": { "type": "string", "description": "请求路径 (如 /api/status 或 webhook)" },
            "method": { "type": "string", "description": "HTTP 请求方法 (GET, POST, PUT, DELETE)", "enum": ["GET", "POST", "PUT", "DELETE"] },
            "body": { "type": "string", "description": "请求体 JSON 字符串（仅适用于 POST/PUT 等）" }
        },
        "required": ["plugin_id"]
    }
    """);

    private static readonly JsonElement PluginActionSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "插件 ID" },
            "action": { "type": "string", "description": "自定义动作名称" },
            "param": { "type": "string", "description": "动作参数值（可选）" }
        },
        "required": ["plugin_id", "action"]
    }
    """);

    private static readonly JsonElement PluginGetLogsSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "插件唯一 ID" },
            "limit": { "type": "integer", "description": "返回最新日志行数（默认 200，最大 1000）" }
        },
        "required": ["plugin_id"]
    }
    """);

    private static readonly JsonElement PluginSetEnabledSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "插件唯一 ID" },
            "enabled": { "type": "boolean", "description": "true 为启用，false 为禁用" }
        },
        "required": ["plugin_id", "enabled"]
    }
    """);

    private static readonly JsonElement PluginGetCodeSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "插件唯一 ID" },
            "file": { "type": "string", "description": "相对文件路径（可选，为空则默认入口代码文件）" }
        },
        "required": ["plugin_id"]
    }
    """);

    private static readonly JsonElement PluginEditCodeSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "插件唯一 ID" },
            "file": { "type": "string", "description": "相对文件路径（如 worker.py 或 plugin.json）" },
            "content": { "type": "string", "description": "修改后的完整文件内容" }
        },
        "required": ["plugin_id", "content"]
    }
    """);

    private static readonly JsonElement PluginDebugRunSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "plugin_id": { "type": "string", "description": "插件唯一 ID" },
            "action": { "type": "string", "description": "调试动作名称" },
            "param": { "type": "string", "description": "参数值" }
        },
        "required": ["plugin_id"]
    }
    """);

    private static readonly JsonElement NotifySendSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "title": { "type": "string", "description": "通知标题" },
            "summary": { "type": "string", "description": "可选摘要（密文场景服务端自动清洗为安全占位符）" },
            "body": { "type": "string", "description": "通知正文（支持 RFC 7516 JWE 或 MTE2E 密文）" },
            "severity": { "type": "string", "description": "等级：info | warn | error | critical", "enum": ["info", "warn", "error", "critical"] },
            "tags": { "type": "array", "items": { "type": "string" }, "description": "路由标签（可选）" },
            "channels": { "type": "array", "items": { "type": "string" }, "description": "指定渠道 ID（可选）" },
            "dedupe_key": { "type": "string", "description": "幂等防重键（可选）" },
            "origin_device_id": { "type": "string", "description": "发送端设备 ID（用于 WS/SSE 防自发自收，可选）" },
            "metadata": { "type": "object", "description": "扩展元数据对象（可包含 e2ee 显式标识，原样透传）" },
            "encrypt": { "type": "boolean", "description": "请求级端对端加密开关（可选：true=强制加密，false=请求跳过渠道默认加密；不传则继承渠道配置）" },
            "e2ee_scheme": { "type": "string", "description": "端对端加密方案（默认 jwe-ecdh-p256 公钥零知识加密）", "enum": ["jwe-ecdh-p256", "jwe-pbes2", "jwe-a256kw"] },
            "e2ee_scope": { "type": "string", "description": "加密范围：body（仅正文）| both（标题+正文，默认 both）", "enum": ["body", "both"] },
            "e2ee_recipients": { "type": "array", "items": { "type": "string" }, "description": "目标 P-256 设备 kid 列表（留空包裹全部活跃公钥）" },
            "wait": { "type": "boolean", "description": "是否同步等待渠道投递结果" }
        },
        "required": ["body"]
    }
    """);

    private static readonly JsonElement NotifyInboxListSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "limit": { "type": "integer", "description": "返回条数（1~200，默认 20）" },
            "unread_only": { "type": "boolean", "description": "仅返回未读消息" },
            "cursor": { "type": "string", "description": "分页游标（可选）" },
            "severity": { "type": "string", "description": "按等级过滤（可选）" }
        }
    }
    """);

    private static readonly JsonElement NotifyInboxAckSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "ids": { "type": "array", "items": { "type": "string" }, "description": "通知 ID 列表" },
            "action": { "type": "string", "description": "read | unread | archive | unarchive", "enum": ["read", "unread", "archive", "unarchive"] }
        },
        "required": ["ids"]
    }
    """);

    private static readonly JsonElement NotifyChannelTestSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "channel_id": { "type": "string", "description": "要测试的渠道 ID" }
        },
        "required": ["channel_id"]
    }
    """);

    private static readonly JsonElement NotifyE2eeDevicesSchema = Schema("""
    {
        "type": "object",
        "properties": {
            "include_revoked": { "type": "boolean", "description": "是否包含已撤销的设备公钥（默认 false）" }
        }
    }
    """);
}
