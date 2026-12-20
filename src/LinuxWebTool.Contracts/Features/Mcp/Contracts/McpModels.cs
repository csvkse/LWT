using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace LinuxWebTool.Contracts.Features.Mcp.Contracts;

/// <summary>
/// JSON-RPC 2.0 兼容的请求/响应标识符（AOT 零反射）：
/// 按规范接受 String、Number 与 Null，并严格原样回显类型（如数字 1 回显为 1，字符串 "1" 回显为 "1"）。
/// </summary>
[JsonConverter(typeof(JsonRpcIdJsonConverter))]
public readonly record struct JsonRpcId
{
    public string? StringValue { get; }
    public string? RawNumber { get; }
    public bool IsNull => StringValue is null && RawNumber is null;

    private JsonRpcId(string? stringValue, string? rawNumber)
    {
        StringValue = stringValue;
        RawNumber = rawNumber;
    }

    public static JsonRpcId Null => default;
    public static JsonRpcId FromString(string? value) => value is null ? default : new(value, null);
    public static JsonRpcId FromNumber(string rawNumber) => new(null, rawNumber);

    public static implicit operator JsonRpcId(string? value) => FromString(value);
    public static implicit operator JsonRpcId(long value) => new(null, value.ToString(CultureInfo.InvariantCulture));

    public override string ToString() => StringValue ?? RawNumber ?? string.Empty;
}

public sealed class JsonRpcIdJsonConverter : JsonConverter<JsonRpcId>
{
    public override JsonRpcId Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        return reader.TokenType switch
        {
            JsonTokenType.Null => JsonRpcId.Null,
            JsonTokenType.String => JsonRpcId.FromString(reader.GetString()),
            JsonTokenType.Number => JsonRpcId.FromNumber(
                Encoding.UTF8.GetString(reader.HasValueSequence ? reader.ValueSequence.ToArray() : reader.ValueSpan)),
            _ => throw new JsonException($"JSON-RPC id 仅支持 string、number 或 null，实际类型为 {reader.TokenType}")
        };
    }

    public override void Write(Utf8JsonWriter writer, JsonRpcId value, JsonSerializerOptions options)
    {
        if (value.StringValue is not null)
        {
            writer.WriteStringValue(value.StringValue);
        }
        else if (value.RawNumber is not null)
        {
            writer.WriteRawValue(value.RawNumber, skipInputValidation: true);
        }
        else
        {
            writer.WriteNullValue();
        }
    }
}

/// <summary>MCP JSON-RPC 2.0 请求模型</summary>
public sealed record McpRpcRequest(
    string JsonRpc,
    JsonRpcId? Id,
    string Method,
    JsonElement? Params);

/// <summary>MCP JSON-RPC 2.0 响应模型</summary>
public sealed record McpRpcResponse(
    string JsonRpc,
    JsonRpcId? Id,
    JsonElement? Result,
    McpRpcError? Error);

/// <summary>MCP JSON-RPC 2.0 错误模型</summary>
public sealed record McpRpcError(
    int Code,
    string Message,
    object? Data = null);

/// <summary>MCP 工具定义模型</summary>
public sealed record McpToolDefinition(
    string Name,
    string Description,
    System.Text.Json.JsonElement InputSchema);

/// <summary>MCP 工具列表响应模型</summary>
public sealed record McpToolsListResult(
    List<McpToolDefinition> Tools);

/// <summary>MCP 工具返回内容项</summary>
public sealed record McpToolContent(
    string Type, // "text"
    string Text);

/// <summary>MCP 调用工具结果封装</summary>
public sealed record McpCallToolResult(
    List<McpToolContent> Content,
    bool IsError = false);

/// <summary>MCP 工具目录叶子项（二级细粒度功能）</summary>
public sealed record McpToolCatalogItem(
    string Name,
    string Description,
    string RiskLevel, // "Read", "Execute", "Dangerous"
    string ModuleName);

/// <summary>MCP 领域分类目录项（一级领域模块）</summary>
public sealed record McpCategoryCatalog(
    string Key,
    string Name,
    string Description,
    List<McpToolCatalogItem> Tools,
    string ModuleCode = "",
    bool SupportsApi = true,
    bool SupportsMcp = true);
