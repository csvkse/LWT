namespace LinuxWebTool.Contracts.Features.Services.Contracts;

#region 主机与内核
public sealed record HostOpsInfo
{
    public string Hostname { get; init; } = "";
    public string StaticHostname { get; init; } = "";
    public string OperatingSystem { get; init; } = "";
    public string KernelVersion { get; init; } = "";
    public string Architecture { get; init; } = "";
    public string Timezone { get; init; } = "";
    public DateTimeOffset? SystemTime { get; init; }
    public bool NtpEnabled { get; init; }
    public bool NtpSynchronized { get; init; }
    public bool HasHostnamectl { get; init; }
    public bool HasTimedatectl { get; init; }
    public bool IsSupported { get; init; }
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record HostnameUpdateRequest
{
    public required string Hostname { get; init; }
}

public sealed record TimezoneUpdateRequest
{
    public required string Timezone { get; init; }
}

public sealed record SysctlEntry
{
    public required string Key { get; init; }
    public string Value { get; init; } = "";
    public string Description { get; init; } = "";
    public bool Editable { get; init; } = true;
}

public sealed record SysctlConfig
{
    public IReadOnlyList<SysctlEntry> Entries { get; init; } = [];
    public IReadOnlyList<string> AllowedKeys { get; init; } = [];
    public bool IsSupported { get; init; }

    /// <summary>
    /// 只读原因：容器作用域下内核参数仅宿主机可修改，非空即表示禁止写入。
    /// </summary>
    public string ReadOnlyReason { get; init; } = "";

    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record SysctlUpdateRequest
{
    public Dictionary<string, string>? Values { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}
#endregion

#region 进程管理
public sealed record ProcessOpenFile
{
    public int Fd { get; init; }
    public string Target { get; init; } = "";
    public string Type { get; init; } = "";
}

public sealed record ProcessDetail
{
    public int Pid { get; init; }
    public int ParentPid { get; init; }
    public string Name { get; init; } = "";
    public string State { get; init; } = "";
    public string CommandLine { get; init; } = "";
    public string Cwd { get; init; } = "";
    public string Exe { get; init; } = "";
    public string User { get; init; } = "";
    public long RssBytes { get; init; }
    public long VmSizeBytes { get; init; }
    public IReadOnlyList<ProcessOpenFile> OpenFiles { get; init; } = [];
    public bool Protected { get; init; }
    public string ProtectionReason { get; init; } = "";
    public bool IsKernelThread { get; init; }
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record ProcessSignalRequest
{
    public string Signal { get; init; } = "SIGTERM";
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

public sealed record ProcessReniceRequest
{
    public int Nice { get; init; }
}
#endregion

#region 内存与 CPU
public sealed record SwapDeviceInfo
{
    public string Filename { get; init; } = "";
    public string Type { get; init; } = "";
    public long SizeBytes { get; init; }
    public long UsedBytes { get; init; }
    public int Priority { get; init; }
}

public sealed record MemoryStateInfo
{
    public long MemTotalBytes { get; init; }
    public long MemAvailableBytes { get; init; }
    public long MemFreeBytes { get; init; }
    public long SwapTotalBytes { get; init; }
    public long SwapFreeBytes { get; init; }
    public long SwapUsedBytes { get; init; }
    public long SwapCachedBytes { get; init; }
    public int Swappiness { get; init; }
    public IReadOnlyList<SwapDeviceInfo> Swaps { get; init; } = [];
    public IReadOnlyList<string> Swapfiles { get; init; } = [];
    public bool IsSupported { get; init; }
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record SwappinessUpdateRequest
{
    public int Swappiness { get; init; }
}

public sealed record DropCachesRequest
{
    public int Level { get; init; } = 1;
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

public sealed record SwapfileRequest
{
    /// <summary>create / resize / enable / disable。</summary>
    public string Action { get; init; } = "create";
    public string Path { get; init; } = "/swapfile";
    public long SizeMb { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

public sealed record CpuPolicyState
{
    public string Cpu { get; init; } = "";
    public string Governor { get; init; } = "";
    public long? MinFreqKhz { get; init; }
    public long? MaxFreqKhz { get; init; }
    public long? CurFreqKhz { get; init; }
}

public sealed record CpuGovernorInfo
{
    public bool Supported { get; init; }
    public string Governor { get; init; } = "";
    public IReadOnlyList<string> AvailableGovernors { get; init; } = [];
    public IReadOnlyList<CpuPolicyState> Policies { get; init; } = [];
    public string Message { get; init; } = "";
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record CpuGovernorUpdateRequest
{
    public required string Governor { get; init; }
}
#endregion

#region 全局代理
public sealed record ProxyConfigResponse
{
    public bool Enabled { get; init; }
    public string HttpProxy { get; init; } = "";
    public string HttpsProxy { get; init; } = "";
    public string NoProxy { get; init; } = "";
    public string Username { get; init; } = "";
    public bool HasPassword { get; init; }
    public string PasswordMask { get; init; } = "";
    public bool SystemEnabled { get; init; }
    public bool DockerEnabled { get; init; }
    public bool AptEnabled { get; init; }
    public bool IsSupported { get; init; }
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record ProxyConfigUpdateRequest
{
    public bool Enabled { get; init; } = true;
    public string HttpProxy { get; init; } = "";
    public string HttpsProxy { get; init; } = "";
    public string NoProxy { get; init; } = "";
    public string? Username { get; init; }
    public string? Password { get; init; }
    public bool ApplySystem { get; init; } = true;
    public bool ApplyDocker { get; init; } = true;
    public bool ApplyApt { get; init; }
    public bool ReloadDocker { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

public sealed record ProxyTestRequest
{
    public string? Url { get; init; }
}

public sealed record ProxyTestResult
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public int LatencyMs { get; init; }
    public int? StatusCode { get; init; }
}
#endregion
