using System.Text.Json.Serialization;

namespace LinuxWebTool.Contracts.Features.Services.Contracts;

/// <summary>
/// 服务运维操作的目标作用域：宿主机（特权容器通过 nsenter 穿透）或当前容器自身。
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter<ServiceTargetScope>))]
public enum ServiceTargetScope
{
    Host = 0,
    Container = 1
}

/// <summary>
/// ServiceTargetScope 统一解析与展示辅助：兼容 query ?scope= 与请求头 X-LWT-Service-Scope，
/// 非容器环境自动归一为 Host，避免误操作宿主机命名空间。
/// </summary>
public static class ServiceTargetScopeResolver
{
    public const string QueryParameterName = "scope";
    public const string HeaderName = "X-LWT-Service-Scope";
    public const string HostLabel = "宿主主机";
    public const string ContainerLabel = "当前容器";

    /// <summary>
    /// 解析作用域字符串（大小写不敏感）；非法值或空值回退为 Host。
    /// </summary>
    public static ServiceTargetScope Parse(string? raw)
    {
        var value = (raw ?? "").Trim();
        return value.Equals("container", StringComparison.OrdinalIgnoreCase)
            ? ServiceTargetScope.Container
            : ServiceTargetScope.Host;
    }

    /// <summary>
    /// 解析请求作用域：query 优先于 header，非法值回退 Host；非容器环境强制归一为 Host。
    /// </summary>
    public static ServiceTargetScope Resolve(string? queryValue, string? headerValue, bool isContainerEnvironment)
    {
        if (!isContainerEnvironment) return ServiceTargetScope.Host;
        var raw = !string.IsNullOrWhiteSpace(queryValue) ? queryValue : headerValue;
        return Parse(raw);
    }

    public static string ToWireValue(ServiceTargetScope scope)
        => scope == ServiceTargetScope.Container ? "container" : "host";

    public static string ToShellTarget(ServiceTargetScope scope)
        => scope == ServiceTargetScope.Container ? "container" : "host";

    public static string Label(ServiceTargetScope scope)
        => scope == ServiceTargetScope.Container ? ContainerLabel : HostLabel;

    public static string PreviewPrefix(ServiceTargetScope scope) => $"[{Label(scope)}]";

    /// <summary>
    /// 为高危操作预览文案添加醒目的作用域前缀，避免跨作用域误确认。
    /// </summary>
    public static string ApplyPreviewPrefix(string? preview, ServiceTargetScope scope)
    {
        var body = preview ?? "";
        const string hostPrefix = "[宿主主机]";
        const string containerPrefix = "[当前容器]";
        if (body.StartsWith(hostPrefix, StringComparison.Ordinal))
        {
            body = body[hostPrefix.Length..].TrimStart();
        }
        else if (body.StartsWith(containerPrefix, StringComparison.Ordinal))
        {
            body = body[containerPrefix.Length..].TrimStart();
        }
        return $"{PreviewPrefix(scope)} {body}";
    }
}

/// <summary>
/// 服务管理中枢宿主环境探测画像。
/// </summary>
public sealed record ServiceEnvironmentInfo
{
    public required string OperatingSystem { get; init; }
    public required string Platform { get; init; }
    public required bool Is64Bit { get; init; }
    public required string Hostname { get; init; }
    public required string KernelVersion { get; init; }

    /// <summary>
    /// 是否在 Docker 容器内部运行。
    /// </summary>
    public bool IsDockerContainer { get; init; }

    /// <summary>
    /// 若在容器内运行，是否具备宿主特权（--privileged）与宿主 PID 命名空间（--pid=host）。
    /// </summary>
    public bool IsPrivilegedContainer { get; init; }

    /// <summary>
    /// Host Linux distribution detected through a verified host namespace path.
    /// Null means the host distribution could not be established safely.
    /// </summary>
    public string? HostDistroKey { get; init; }

    /// <summary>
    /// 是否可使用 systemctl（本地原生或特权 nsenter 穿透）。
    /// </summary>
    public bool HasSystemd { get; init; }

    /// <summary>
    /// systemd 是否是通过特权容器 nsenter 穿透至宿主。
    /// </summary>
    public bool SystemdPierced { get; init; }

    /// <summary>
    /// Docker Daemon Socket 是否可用（本地或挂载的 /var/run/docker.sock）。
    /// </summary>
    public bool HasDockerSocket { get; init; }

    /// <summary>
    /// Docker Daemon 版本或探测描述。
    /// </summary>
    public string? DockerVersion { get; init; }

    /// <summary>
    /// 是否安装并检测到 OpenSSH 服务 (sshd)。
    /// </summary>
    public bool HasSshd { get; init; }

    /// <summary>
    /// 是否安装并检测到 Samba 服务 (smbd)。
    /// </summary>
    public bool HasSamba { get; init; }

    /// <summary>
    /// 网络协议栈管理类型（如 NetworkManager / Netplan / SystemdResolved / WinNet）。
    /// </summary>
    public string? NetworkStack { get; init; }

    /// <summary>
    /// 防火墙工具类型（ufw / firewalld / iptables / none）。
    /// </summary>
    public string? FirewallType { get; init; }

    /// <summary>
    /// 宿主机已安装的可用脚本运行时列表（bash, powershell, pwsh, python3, node 等）。
    /// </summary>
    public IReadOnlyList<string> InstalledRunners { get; init; } = [];

    /// <summary>
    /// 当前请求实际生效的运维作用域（非容器环境始终为 Host）。
    /// </summary>
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

/// <summary>
/// 服务操作动作类型。
/// </summary>
public enum ServiceActionType
{
    Start = 1,
    Stop = 2,
    Restart = 3,
    Reload = 4,
    Enable = 5,
    Disable = 6
}

/// <summary>
/// 统一服务动作请求。
/// </summary>
public sealed record ServiceActionRequest
{
    public required string ServiceId { get; init; }
    public required ServiceActionType Action { get; init; }
}

/// <summary>
/// 统一服务操作返回结果。
/// </summary>
public sealed record ServiceActionResult
{
    public bool Success { get; init; }
    public string? Message { get; init; }
    public string? Output { get; init; }

    /// <summary>
    /// 本次操作实际生效的目标作用域（Host / Container）。
    /// </summary>
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record SystemdUnitFileResponse
{
    public required string Unit { get; init; }
    public required string Content { get; init; }
}

public sealed record DockerContainerLogsResponse
{
    public required string ContainerId { get; init; }
    public required string Logs { get; init; }
}

public sealed record ExtensionLogsResponse
{
    public required string ExtensionId { get; init; }
    public required string Logs { get; init; }
}
