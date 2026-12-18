using LinuxWebTool.Application.Features.Services;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Contracts.Features.Shell.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;
using LinuxWebTool.WebHost.Features.Services.Routes;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class ServicesTargetScopeTests
{
    private sealed class RecordingShellExecutor : IShellExecutor
    {
        public List<ShellRequest> Requests { get; } = [];

        public Func<ShellRequest, ShellResult>? Handler { get; set; }

        public Task<ShellResult> ExecuteAsync(ShellRequest request, CancellationToken cancellationToken = default)
        {
            Requests.Add(request);
            if (Handler != null) return Task.FromResult(Handler(request));
            return Task.FromResult(new ShellResult { Started = true, ExitCode = 0 });
        }
    }

    private static HostOpsAdapter CreateHostAdapter(IShellExecutor? shell = null)
        => new(shell ?? new RecordingShellExecutor(), NullLogger<HostOpsAdapter>.Instance);

    private static PackageOpsAdapter CreatePackageAdapter(IShellExecutor? shell = null)
        => new(shell ?? new RecordingShellExecutor(), NullLogger<PackageOpsAdapter>.Instance);

    [Fact]
    public void ScopeResolver_Parse_Defaults_To_Host_And_Normalizes_Case_And_Invalid_Values()
    {
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Parse(null));
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Parse(""));
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Parse("host"));
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Parse("bogus"));
        Assert.Equal(ServiceTargetScope.Container, ServiceTargetScopeResolver.Parse("container"));
        Assert.Equal(ServiceTargetScope.Container, ServiceTargetScopeResolver.Parse("  CONTAINER "));
        Assert.Equal(ServiceTargetScope.Container, ServiceTargetScopeResolver.Parse("Container"));
    }

    [Fact]
    public void ScopeResolver_Resolve_Prefers_Query_And_Forces_Host_Outside_Container()
    {
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Resolve(null, null, isContainerEnvironment: true));
        Assert.Equal(ServiceTargetScope.Container, ServiceTargetScopeResolver.Resolve("container", null, true));
        Assert.Equal(ServiceTargetScope.Container, ServiceTargetScopeResolver.Resolve(null, "container", true));
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Resolve("host", "container", true));
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Resolve("container", "container", false));
        Assert.Equal(ServiceTargetScope.Host, ServiceTargetScopeResolver.Resolve("invalid", "container", true));
    }

    [Fact]
    public void ScopeResolver_Labels_And_Preview_Prefix()
    {
        Assert.Equal("host", ServiceTargetScopeResolver.ToWireValue(ServiceTargetScope.Host));
        Assert.Equal("container", ServiceTargetScopeResolver.ToWireValue(ServiceTargetScope.Container));
        Assert.Equal("host", ServiceTargetScopeResolver.ToShellTarget(ServiceTargetScope.Host));
        Assert.Equal("container", ServiceTargetScopeResolver.ToShellTarget(ServiceTargetScope.Container));

        Assert.Equal("[宿主主机] 操作预览", ServiceTargetScopeResolver.ApplyPreviewPrefix("操作预览", ServiceTargetScope.Host));
        Assert.Equal("[当前容器] 操作预览", ServiceTargetScopeResolver.ApplyPreviewPrefix("操作预览", ServiceTargetScope.Container));
        Assert.Equal("[当前容器] 操作预览", ServiceTargetScopeResolver.ApplyPreviewPrefix("[宿主主机] 操作预览", ServiceTargetScope.Container));
    }

    [Fact]
    public void HighRiskConfirm_Binds_Scope_And_Rejects_Cross_Scope_Token()
    {
        var svc = new HighRiskConfirmService();
        var args = "{\"value\":\"1\"}";

        var containerPrep = svc.Prepare(
            "u1", "host.sysctl", "sysctl", args, HighRiskLevel.L2, "预览", null, ServiceTargetScope.Container);
        Assert.Equal(ServiceTargetScope.Container, containerPrep.Scope);
        Assert.StartsWith("[当前容器]", containerPrep.Preview);

        var crossScope = svc.ValidateAndConsume(
            containerPrep.ConfirmToken, "u1", "host.sysctl", "sysctl", args, null, ServiceTargetScope.Host);
        Assert.False(crossScope.Success);
        Assert.Equal("SCOPE_MISMATCH", crossScope.ErrorCode);

        // 一次性令牌已消费，禁止在正确作用域重放
        var replay = svc.ValidateAndConsume(
            containerPrep.ConfirmToken, "u1", "host.sysctl", "sysctl", args, null, ServiceTargetScope.Container);
        Assert.False(replay.Success);

        var containerOk = svc.Prepare(
            "u1", "host.sysctl", "sysctl", args, HighRiskLevel.L2, "预览", null, ServiceTargetScope.Container);
        Assert.True(svc.ValidateAndConsume(
            containerOk.ConfirmToken, "u1", "host.sysctl", "sysctl", args, null, ServiceTargetScope.Container).Success);

        var hostPrep = svc.Prepare(
            "u1", "host.sysctl", "sysctl", args, HighRiskLevel.L2, "预览", null, ServiceTargetScope.Host);
        Assert.Equal(ServiceTargetScope.Host, hostPrep.Scope);
        Assert.StartsWith("[宿主主机]", hostPrep.Preview);
    }

    [Fact]
    public void RiskProfile_Prefixes_Preview_With_Resolved_Scope()
    {
        var host = ServicesController.ResolveRiskProfile("host.sysctl", "sysctl");
        Assert.StartsWith("[宿主主机]", host.Preview);

        var container = ServicesController.ResolveRiskProfile("host.sysctl", "sysctl", null, ServiceTargetScope.Container);
        Assert.StartsWith("[当前容器]", container.Preview);
    }

    [Fact]
    public async Task HostOps_Container_Scope_Rejects_Sysctl_And_Returns_ReadOnlyReason()
    {
        var shell = new RecordingShellExecutor();
        var adapter = CreateHostAdapter(shell);

        var config = await adapter.GetSysctlAsync(ServiceTargetScope.Container);
        Assert.Equal(ServiceTargetScope.Container, config.EffectiveScope);
        Assert.Contains("内核参数仅宿主机可修改", config.ReadOnlyReason);

        var update = await adapter.UpdateSysctlAsync(new SysctlUpdateRequest
        {
            Values = new Dictionary<string, string> { ["net.ipv4.ip_forward"] = "1" }
        }, ServiceTargetScope.Container);
        Assert.False(update.Success);
        Assert.Equal(ServiceTargetScope.Container, update.EffectiveScope);
        Assert.Contains("仅宿主机", update.Message);
        Assert.Empty(shell.Requests);
    }

    [Fact]
    public async Task HostOps_Container_Scope_Rejects_Swapfile_And_Cpu_Governor_Writes()
    {
        var shell = new RecordingShellExecutor();
        var adapter = CreateHostAdapter(shell);

        var swap = await adapter.ManageSwapfileAsync(new SwapfileRequest
        {
            Action = "disable",
            Path = "/swapfile"
        }, ServiceTargetScope.Container);
        Assert.False(swap.Success);
        Assert.Contains("仅宿主机支持", swap.Message);

        var cpu = await adapter.UpdateCpuGovernorAsync(new CpuGovernorUpdateRequest
        {
            Governor = "performance"
        }, ServiceTargetScope.Container);
        Assert.False(cpu.Success);
        Assert.Contains("仅宿主机支持", cpu.Message);

        Assert.Empty(shell.Requests);
    }

    [Fact]
    public async Task HostOps_Container_Scope_Disables_Docker_Proxy_Writes()
    {
        var shell = new RecordingShellExecutor();
        var adapter = CreateHostAdapter(shell);

        var onlyDocker = await adapter.UpdateProxyConfigAsync(new ProxyConfigUpdateRequest
        {
            Enabled = true,
            HttpProxy = "http://127.0.0.1:7890",
            ApplySystem = false,
            ApplyApt = false,
            ApplyDocker = true,
            ReloadDocker = true
        }, ServiceTargetScope.Container);
        Assert.False(onlyDocker.Success);
        Assert.Contains("Docker", onlyDocker.Message);
        Assert.Contains("仅宿主机", onlyDocker.Message);
        Assert.Equal(ServiceTargetScope.Container, onlyDocker.EffectiveScope);

        var config = await adapter.GetProxyConfigAsync(ServiceTargetScope.Container);
        Assert.False(config.DockerEnabled);
        Assert.Equal(ServiceTargetScope.Container, config.EffectiveScope);
        Assert.Empty(shell.Requests);
    }

    [Fact]
    public async Task HostOps_Container_Read_Paths_Expose_EffectiveScope()
    {
        var adapter = CreateHostAdapter();

        var info = await adapter.GetHostInfoAsync(ServiceTargetScope.Container);
        Assert.Equal(ServiceTargetScope.Container, info.EffectiveScope);

        var memory = await adapter.GetMemoryStateAsync(ServiceTargetScope.Container);
        Assert.Equal(ServiceTargetScope.Container, memory.EffectiveScope);

        var cpu = await adapter.GetCpuGovernorAsync(ServiceTargetScope.Container);
        Assert.Equal(ServiceTargetScope.Container, cpu.EffectiveScope);
    }

    [Fact]
    public void PackageOps_Shell_Routing_Differs_By_Scope()
    {
        var hostReq = PackageOpsAdapter.BuildShellRequest("apt-get update", 30, ServiceTargetScope.Host);
        Assert.Equal("host", hostReq.Target);
        Assert.Equal("apt-get update", hostReq.CommandText);

        var containerReq = PackageOpsAdapter.BuildShellRequest("apt-get update", 30, ServiceTargetScope.Container);
        Assert.Equal("container", containerReq.Target);

        Assert.Equal("host", PackageOpsAdapter.ResolveShellTarget(ServiceTargetScope.Host));
        Assert.Equal("container", PackageOpsAdapter.ResolveShellTarget(ServiceTargetScope.Container));
    }

    [Fact]
    public async Task PackageOps_Container_Keeps_Protected_Blacklist_And_EffectiveScope()
    {
        var shell = new RecordingShellExecutor();
        var adapter = CreatePackageAdapter(shell);

        var remove = await adapter.ExecuteActionAsync(new PackageActionRequest
        {
            Action = "remove",
            PackageName = "libc6"
        }, ServiceTargetScope.Container);
        Assert.False(remove.Success);
        Assert.Contains("黑名单", remove.Message);
        Assert.Equal(ServiceTargetScope.Container, remove.EffectiveScope);
        Assert.Empty(shell.Requests);

        var status = await adapter.GetStatusAsync(ServiceTargetScope.Container);
        Assert.Equal(ServiceTargetScope.Container, status.EffectiveScope);
    }

    [Fact]
    public async Task PackageOps_Linux_Status_Commands_Use_Scope_Target()
    {
        if (!OperatingSystem.IsLinux()) return;
        var shell = new RecordingShellExecutor
        {
            Handler = req =>
            {
                var cmd = req.CommandText ?? "";
                if (cmd.Contains("apt-get", StringComparison.Ordinal))
                {
                    return new ShellResult { Started = true, ExitCode = 0, StandardOutput = "apt\n" };
                }
                if (cmd.Contains("dpkg-query", StringComparison.Ordinal))
                {
                    return new ShellResult { Started = true, ExitCode = 0, StandardOutput = "curl\t8.0-1\tcommand line tool\n" };
                }
                return new ShellResult { Started = true, ExitCode = 0, StandardOutput = "" };
            }
        };
        var adapter = CreatePackageAdapter(shell);

        var hostStatus = await adapter.GetStatusAsync(ServiceTargetScope.Host);
        Assert.True(hostStatus.Supported);
        Assert.NotEmpty(shell.Requests);
        Assert.All(shell.Requests, r => Assert.Equal("host", r.Target));

        shell.Requests.Clear();
        var containerStatus = await adapter.GetStatusAsync(ServiceTargetScope.Container);
        Assert.True(containerStatus.Supported);
        Assert.NotEmpty(shell.Requests);
        Assert.All(shell.Requests, r => Assert.Equal("container", r.Target));
    }
}
