using System.Text.Json.Serialization;
using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;

namespace LinuxWebTool.Contracts.Features.RemoteHost.Contracts;

/// <summary>远程主机指标快照（缓存/降级返回，不含凭据与敏感输出）</summary>
public sealed record RemoteHostMetricsSnapshot(
    [property: JsonPropertyName("hostId")] string HostId,
    [property: JsonPropertyName("sampledAt")] DateTimeOffset SampledAt,
    [property: JsonPropertyName("durationMs")] long DurationMs,
    [property: JsonPropertyName("stale")] bool Stale,
    [property: JsonPropertyName("partial")] bool Partial,
    [property: JsonPropertyName("disabled")] bool Disabled,
    [property: JsonPropertyName("warnings")] IReadOnlyList<string> Warnings,
    [property: JsonPropertyName("metrics")] IReadOnlyList<HardwareMetric> Metrics,
    [property: JsonPropertyName("errorCode")] string? ErrorCode = null,
    [property: JsonPropertyName("diagnostics")] IReadOnlyList<string>? Diagnostics = null,
    [property: JsonPropertyName("engine")] string? Engine = "ssh-exec");
