using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Support;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

public sealed partial class PluginManager
{
    public async ValueTask<IReadOnlyList<ServiceDescriptorDto>> DiscoverServicesAsync(CancellationToken ct = default)
    {
        var all = await GetAllAsync(null, ct);
        var manifests = all.Where(p => p.IsEnabled).Select(p => p.Manifest).ToList();
        return _broker.DiscoverServices(manifests, _stateMachines, _portManager);
    }

    public ValueTask<PluginInvokeResponse> InvokeServiceAsync(PluginInvokeRequest request, CancellationToken ct = default)
        => InvokeServiceCoreAsync(request, callerPluginId: null, ct);

    public ValueTask<PluginInvokeResponse> InvokeServiceForCallerAsync(
        PluginInvokeRequest request,
        string callerPluginId,
        CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(callerPluginId))
        {
            return ValueTask.FromResult(new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 401,
                Output = "非法插件调用方身份"
            });
        }

        return InvokeServiceCoreAsync(request, callerPluginId, ct);
    }

    public string? ResolveCallerPluginId(string? internalSecret)
        => PluginInteropAuth.ResolveCallerPluginId(internalSecret, _residentStrategy.GetInternalSecretsSnapshot());

    private async ValueTask<PluginInvokeResponse> InvokeServiceCoreAsync(
        PluginInvokeRequest request,
        string? callerPluginId,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(request.PluginId) || !PluginSecurityGuard.IsValidPluginId(request.PluginId))
        {
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 400,
                Output = $"非法插件 ID: {request.PluginId}"
            };
        }

        var instance = await GetByIdAsync(request.PluginId, ct);
        if (instance == null)
        {
            var all = await GetAllAsync(null, ct);
            instance = all.FirstOrDefault(p => p.Manifest.Interface?.Services?.ContainsKey(request.PluginId) == true);
        }

        if (instance == null)
        {
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 404,
                Output = $"未找到插件: {request.PluginId}"
            };
        }

        // ACL：目标清单 security.allowedCallers 必须显式允许插件调用方；平台会话保持原有放行。
        if (!PluginInteropAuth.IsCallerAllowed(instance.Manifest, callerPluginId))
        {
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 403,
                Output = $"插件 [{instance.Id}] 未授权调用方 [{callerPluginId}] 访问"
            };
        }

        var targetPluginId = instance.Id;
        var pluginDir = Path.Combine(_pluginsRoot, targetPluginId);
        _stateMachines.TryGetValue(targetPluginId, out var sm);
        var targetSecret = _residentStrategy.GetInternalSecret(targetPluginId) ?? instance.InternalSecret;

        return await _broker.InvokeServiceAsync(
            request,
            instance.Manifest,
            pluginDir,
            sm,
            _portManager,
            (req, token) => ExecuteActionAsync(req, token),
            targetSecret,
            callerPluginId,
            ct);
    }

    public async ValueTask<PluginBuildResult> BuildPluginAsync(string id, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return new PluginBuildResult
            {
                Success = false,
                ExitCode = 1,
                ErrorMessage = $"非法插件 ID: {id}"
            };
        }

        var instance = await GetByIdAsync(id, ct);
        if (instance == null)
        {
            return new PluginBuildResult
            {
                Success = false,
                ExitCode = 1,
                ErrorMessage = $"插件不存在或清单无效: {id}"
            };
        }

        var pluginDir = Path.Combine(_pluginsRoot, id);
        var result = await _buildManager.BuildAsync(pluginDir, instance.Manifest, ct);
        if (result.Success)
        {
            NotifyPluginStateOrManifestChanged();
        }

        return result;
    }
}
