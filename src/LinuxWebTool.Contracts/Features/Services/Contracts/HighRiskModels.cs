using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace LinuxWebTool.Contracts.Features.Services.Contracts;

/// <summary>
/// 运维高危操作四级风险分级。
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter<HighRiskLevel>))]
public enum HighRiskLevel
{
    L0 = 0,
    L1 = 1,
    L2 = 2,
    L3 = 3
}

/// <summary>
/// 高危操作预检请求（Prepare 阶段）。
/// </summary>
public sealed record HighRiskPrepareRequest
{
    public required string Action { get; init; }
    public required string Target { get; init; }
    public JsonElement? Params { get; init; }

    /// <summary>
    /// 目标作用域：Host（宿主机）或 Container（当前容器），纳入 argsHash 绑定。
    /// </summary>
    public ServiceTargetScope Scope { get; init; } = ServiceTargetScope.Host;
}

/// <summary>
/// 高危操作预检响应：携带一次性 confirmToken 与影响预览。
/// </summary>
public sealed record HighRiskPrepareResponse
{
    public HighRiskLevel RiskLevel { get; init; }
    public string Preview { get; init; } = "";
    public string? RequireTypedTarget { get; init; }
    public required string ConfirmToken { get; init; }
    public DateTimeOffset ExpiresAt { get; init; }

    /// <summary>
    /// 令牌绑定的目标作用域（Host / Container）。
    /// </summary>
    public ServiceTargetScope Scope { get; init; } = ServiceTargetScope.Host;
}

/// <summary>
/// 高危操作确认载荷（Execute 阶段必填）。
/// </summary>
public sealed record HighRiskConfirmPayload
{
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

/// <summary>
/// confirmToken 校验结果。
/// </summary>
public sealed record HighRiskValidationResult
{
    public bool Success { get; init; }
    public string ErrorCode { get; init; } = "";
    public string ErrorMessage { get; init; } = "";
}

/// <summary>
/// 高危双重确认令牌服务（线程安全内存实现，60 秒 TTL，单次消费）。
/// </summary>
public interface IHighRiskConfirmService
{
    HighRiskPrepareResponse Prepare(
        string userId,
        string action,
        string target,
        string argsCanonicalJson,
        HighRiskLevel riskLevel,
        string preview,
        string? requireTypedTarget,
        ServiceTargetScope scope = ServiceTargetScope.Host);

    HighRiskValidationResult ValidateAndConsume(
        string? confirmToken,
        string userId,
        string action,
        string target,
        string argsCanonicalJson,
        string? typedTarget,
        ServiceTargetScope scope = ServiceTargetScope.Host);
}

/// <summary>
/// JSON 参数规范化工具：递归排序对象属性，输出确定性字符串供 argsHash 使用。
/// </summary>
public static class HighRiskArgsCanonicalizer
{
    public static string Canonicalize(string? json)
    {
        var raw = (json ?? "").Trim();
        if (raw.Length == 0) return "{}";
        try
        {
            using var doc = JsonDocument.Parse(raw);
            return CanonicalizeElement(doc.RootElement);
        }
        catch (JsonException)
        {
            return raw;
        }
    }

    public static string Canonicalize(JsonElement? element)
    {
        if (element is null || element.Value.ValueKind == JsonValueKind.Undefined)
        {
            return "{}";
        }
        return CanonicalizeElement(element.Value);
    }

    private static string CanonicalizeElement(JsonElement element)
    {
        using var ms = new MemoryStream();
        using (var writer = new Utf8JsonWriter(ms))
        {
            WriteElement(writer, element);
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static void WriteElement(Utf8JsonWriter writer, JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
            {
                writer.WriteStartObject();
                var props = element.EnumerateObject()
                    .OrderBy(p => p.Name, StringComparer.Ordinal)
                    .ToList();
                foreach (var prop in props)
                {
                    writer.WritePropertyName(prop.Name);
                    WriteElement(writer, prop.Value);
                }
                writer.WriteEndObject();
                break;
            }
            case JsonValueKind.Array:
            {
                writer.WriteStartArray();
                foreach (var item in element.EnumerateArray())
                {
                    WriteElement(writer, item);
                }
                writer.WriteEndArray();
                break;
            }
            case JsonValueKind.String:
                writer.WriteStringValue(element.GetString());
                break;
            case JsonValueKind.Number:
                writer.WriteRawValue(element.GetRawText(), skipInputValidation: true);
                break;
            case JsonValueKind.True:
                writer.WriteBooleanValue(true);
                break;
            case JsonValueKind.False:
                writer.WriteBooleanValue(false);
                break;
            default:
                writer.WriteNullValue();
                break;
        }
    }
}
