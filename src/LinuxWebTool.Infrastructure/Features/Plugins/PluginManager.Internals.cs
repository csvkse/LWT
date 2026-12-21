using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Support;
using LinuxWebTool.Infrastructure.Features.Plugins.Adapters;
using LinuxWebTool.Infrastructure.Features.Plugins.Strategies;
using LinuxWebTool.Infrastructure.Features.Plugins.Storage;
using LinuxWebTool.Infrastructure.Features.Plugins.Supervisor;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

public sealed partial class PluginManager
{
    public string? ResolvePluginAssetPath(string id, string? relativePath)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return null;

        var pluginDir = Path.Combine(_pluginsRoot, id);
        if (!Directory.Exists(pluginDir)) return null;

        var decoded = string.IsNullOrWhiteSpace(relativePath) ? "index.html" : System.Net.WebUtility.UrlDecode(relativePath.Trim()).TrimStart('/', '\\').Replace('\\', '/');
        if (decoded.Contains("..")) return null;

        var stripped = decoded.StartsWith("ui/", StringComparison.OrdinalIgnoreCase) ? decoded[3..] : decoded;

        var candidates = new[]
        {
            Path.Combine(pluginDir, "ui", stripped),
            Path.Combine(pluginDir, "assets", stripped),
            Path.Combine(pluginDir, decoded),
            Path.Combine(pluginDir, "ui", decoded)
        };

        foreach (var c in candidates)
        {
            if (File.Exists(c))
            {
                var full = Path.GetFullPath(c);
                var fullPluginDir = Path.GetFullPath(pluginDir);
                if (full.StartsWith(fullPluginDir, StringComparison.OrdinalIgnoreCase))
                {
                    return full;
                }
            }
        }

        return null;
    }

    private IExecutionProfileStrategy GetStrategy(PluginProfile profile) =>
        profile switch
        {
            PluginProfile.Resident => _residentStrategy,
            PluginProfile.Serverless => _serverlessStrategy,
            PluginProfile.Wasm => _wasmStrategy,
            _ => _oneShotStrategy
        };

    private PluginStateMachine GetOrCreateStateMachine(PluginManifest manifest)
    {
        return _stateMachines.GetOrAdd(manifest.Id, _ => new PluginStateMachine(manifest.Id, manifest.Supervision));
    }

    private PluginProcessRingBuffer GetOrCreateLogBuffer(string pluginId)
    {
        return _logBuffers.GetOrAdd(pluginId, _ => new PluginProcessRingBuffer(1000));
    }

    private async ValueTask<bool?> GetAutoStartOverrideSafeAsync(string id)
    {
        if (_preferenceStore is null) return null;

        try
        {
            return await _preferenceStore.GetAutoStartOverrideAsync(id);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "读取插件 '{Id}' 自启偏好失败，回退到清单默认值", id);
            return null;
        }
    }

    private async ValueTask<IReadOnlyDictionary<string, bool>> GetAutoStartOverridesSafeAsync()
    {
        if (_preferenceStore is null) return new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);

        try
        {
            return await _preferenceStore.GetAutoStartOverridesAsync();
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "读取插件自启偏好失败，回退到清单默认值");
            return new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
        }
    }

    private async ValueTask<bool> IsPluginArchivedSafeAsync(string id)
    {
        if (_preferenceStore is null) return false;

        try
        {
            return await _preferenceStore.IsPluginArchivedAsync(id);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "读取插件 '{Id}' 归档状态失败", id);
            return false;
        }
    }

    private async ValueTask<HashSet<string>> GetArchivedPluginIdsSafeAsync()
    {
        if (_preferenceStore is null) return new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        try
        {
            return await _preferenceStore.GetArchivedPluginIdsAsync();
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "读取插件归档列表失败");
            return new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        }
    }

    private static bool ResolveAutoStart(PluginManifest manifest, bool? userOverride, bool isArchived = false)
    {
        var state = PluginLifecycleStateMachine.ResolveGovernanceState(isArchived);
        var requested = userOverride ?? manifest.Supervision?.AutoStart ?? (manifest.Profile == PluginProfile.Resident);
        return PluginLifecycleStateMachine.ResolveEffectiveAutoStart(state, requested);
    }

    /// <summary>统一生命周期仲裁入口：读取归档治理态并委托状态机决策。</summary>
    public async ValueTask<PluginLifecycleDecision> EvaluateLifecycleActionAsync(string id, PluginLifecycleAction action, CancellationToken ct = default)
    {
        var isArchived = PluginSecurityGuard.IsValidPluginId(id) && await IsPluginArchivedSafeAsync(id);
        var state = PluginLifecycleStateMachine.ResolveGovernanceState(isArchived);
        return PluginLifecycleStateMachine.Evaluate(state, action);
    }

    private static PluginManifest ApplyAutoStartOverride(PluginManifest manifest, bool? userOverride, bool isArchived = false)
    {
        var effectiveAutoStart = ResolveAutoStart(manifest, userOverride, isArchived);
        var supervision = manifest.Supervision ?? new PluginSupervisionConfig();
        return manifest with { Supervision = supervision with { AutoStart = effectiveAutoStart } };
    }

    private PluginInstanceDto BuildInstanceDto(PluginManifest manifest, string dir, bool? autoStartOverride = null, bool isArchived = false)
    {
        manifest = ApplyAutoStartOverride(manifest, autoStartOverride, isArchived);
        var isDisabled = File.Exists(Path.Combine(dir, ".disabled"));
        var sm = GetOrCreateStateMachine(manifest);

        string? missingReason = null;
        if (_adapters.TryGetValue(manifest.Runtime, out var adapter))
        {
            adapter.CheckAvailable(out missingReason);
        }

        var rawDeps = manifest.GetUnifiedDependencies();
        var evaluatedDeps = new List<PluginDependencyConfig>(rawDeps.Count);
        string? missingDepMsg = null;
        foreach (var dep in rawDeps)
        {
            var scope = PluginDependencyScopeRules.Normalize(dep.Scope);
            var isLocalProbe = PluginDependencyScopeRules.ShouldProbeInCurrentProcess(scope);
            var cmd = !string.IsNullOrWhiteSpace(dep.Probe?.Command) ? dep.Probe.Command : dep.Id;
            var isInstalled = isLocalProbe && CheckBinaryAvailable(cmd, dep.Probe?.Args);
            var probeStatus = isLocalProbe ? (isInstalled ? "Installed" : "Missing") : scope == "host" ? "Unknown" : "Unsupported";
            evaluatedDeps.Add(dep with { IsInstalled = isInstalled, ProbeStatus = probeStatus });
            if (PluginDependencyScopeRules.BlocksPluginReadiness(scope, dep.Required, isInstalled) && missingDepMsg == null)
            {
                missingDepMsg = $"缺少必要二进制依赖: {dep.Name}";
            }
        }

        var state = isDisabled ? PluginState.Disabled : sm.State;
        if (!isDisabled)
        {
            if (missingReason != null)
            {
                state = PluginState.MissingRuntime;
            }
            else if (missingDepMsg != null && state is PluginState.Stopped or PluginState.MissingDependencies)
            {
                state = PluginState.MissingDependencies;
            }
        }

        var portAlloc = _portManager.GetAllocation(manifest.Id);
        int? allocatedPort = portAlloc?.Port ?? _portManager.GetPort(manifest.Id);
        var allocatedExtraPorts = _portManager.GetExtraAllocations(manifest.Id)
            .ToDictionary(kv => kv.Key, kv => kv.Value.Port, StringComparer.OrdinalIgnoreCase);
        int? pid = manifest.Profile switch
        {
            PluginProfile.Resident => _residentStrategy.GetProcessId(manifest.Id),
            PluginProfile.Serverless => _serverlessStrategy.GetProcessId(manifest.Id),
            _ => null
        };
        string? internalSecret = manifest.Profile switch
        {
            PluginProfile.Resident => _residentStrategy.GetInternalSecret(manifest.Id),
            PluginProfile.Serverless => _serverlessStrategy.GetProcessId(manifest.Id) != null ? _residentStrategy.GetInternalSecret(manifest.Id) : null,
            _ => null
        };

        string? accessUrl = null;
        if (manifest.Network?.Mode == "path")
        {
            accessUrl = manifest.Network.PathPrefix ?? $"/plugins/{manifest.Id}";
        }
        else if (manifest.Network?.Mode == "port" && allocatedPort.HasValue)
        {
            accessUrl = $"http://localhost:{allocatedPort.Value}";
        }

        return new PluginInstanceDto
        {
            Manifest = manifest with { IsEnabled = !isDisabled },
            State = state,
            AllocatedPort = allocatedPort,
            AllocatedExtraPorts = allocatedExtraPorts,
            IsPortAvoided = portAlloc?.WasAvoided ?? false,
            ConfiguredPort = manifest.Network?.Port,
            PortConflictReason = portAlloc?.ConflictReason,
            ProcessId = pid,
            AccessUrl = accessUrl,
            InternalSecret = internalSecret,
            StatusMessage = sm.LastError ?? (isDisabled ? "已显式禁用" : (missingReason ?? missingDepMsg)),
            CrashCount = sm.FastCrashCount,
            StartedAt = sm.StartedAt.HasValue ? new DateTimeOffset(sm.StartedAt.Value, TimeSpan.Zero) : null,
            IsMissingRuntime = missingReason != null,
            MissingRuntimeMessage = missingReason,
            IsMissingDependencies = missingDepMsg != null,
            MissingDependenciesMessage = missingDepMsg,
            EffectiveInstallGuide = missingReason != null && adapter != null ? adapter.ResolveInstallGuide(DetectCurrentDistroKey()) : null,
            Dependencies = evaluatedDeps
        };
    }

    public ValueTask<PluginPortCheckResult> CheckPortAsync(string id, int port, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return ValueTask.FromResult(new PluginPortCheckResult
            {
                Port = port,
                IsAvailable = false,
                Message = "非法插件 ID",
                RecommendedPort = _portManager.GetRecommendedPort()
            });
        }

        var (isAvail, occupiedBy) = _portManager.CheckPort(port, id);
        var recommended = isAvail ? port : _portManager.GetRecommendedPort(port);
        var msg = isAvail
            ? $"端口 {port} 当前空闲可用"
            : $"端口 {port} 当前不可用: {occupiedBy}";

        return ValueTask.FromResult(new PluginPortCheckResult
        {
            Port = port,
            IsAvailable = isAvail,
            OccupiedBy = occupiedBy,
            RecommendedPort = recommended,
            Message = msg
        });
    }

    public async ValueTask<PluginPortSwitchResult> SwitchPortAsync(string id, int newPort, bool restartIfRunning = true, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return new PluginPortSwitchResult { Success = false, Message = "非法插件 ID" };
        }

        if (newPort < 1024 || newPort > 65535)
        {
            return new PluginPortSwitchResult { Success = false, Message = "目标端口超出有效范围 (1024-65535)" };
        }

        var dir = Path.Combine(_pluginsRoot, id);
        var manifestPath = Path.Combine(dir, "plugin.json");
        if (!File.Exists(manifestPath))
        {
            return new PluginPortSwitchResult { Success = false, Message = $"未找到插件定义: {id}" };
        }

        var json = await File.ReadAllTextAsync(manifestPath, ct);
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest);
        if (manifest == null)
        {
            return new PluginPortSwitchResult { Success = false, Message = "解析插件配置清单失败" };
        }

        var (isAvail, occupiedBy) = _portManager.CheckPort(newPort, id);
        if (!isAvail)
        {
            return new PluginPortSwitchResult
            {
                Success = false,
                PreviousPort = manifest.Network?.Port ?? 0,
                NewPort = newPort,
                Message = $"目标端口 {newPort} 已被占用 ({occupiedBy})，请选择其他端口或推荐端口"
            };
        }

        var prevPort = manifest.Network?.Port ?? 0;
        var updatedNetwork = (manifest.Network ?? new PluginNetworkConfig { Mode = "port" }) with { Port = newPort };

        var updatedArgs = manifest.Arguments != null
            ? manifest.Arguments.Select(a =>
            {
                if (prevPort > 0 && a.Contains($":{prevPort}"))
                {
                    return a.Replace($":{prevPort}", $":{newPort}");
                }
                return a;
            }).ToList()
            : [];

        var updatedManifest = manifest with
        {
            Network = updatedNetwork,
            Arguments = updatedArgs
        };

        var newJson = JsonSerializer.Serialize(updatedManifest, PluginJsonContext.Default.PluginManifest);
        await File.WriteAllTextAsync(manifestPath, newJson, ct);

        var sm = GetOrCreateStateMachine(manifest);
        var wasRunning = sm.State == PluginState.Running;
        var wasRestarted = false;

        if (wasRunning && restartIfRunning)
        {
            await StopAsync(id, ct);
            await Task.Delay(300, ct);
            var (startOk, err) = await StartWithResultAsync(id, ct);
            wasRestarted = startOk;
            if (!startOk)
            {
                return new PluginPortSwitchResult
                {
                    Success = true,
                    PreviousPort = prevPort,
                    NewPort = newPort,
                    WasRestarted = false,
                    Message = $"端口已切换至 {newPort}，但自动重启失败: {err}"
                };
            }
        }

        if (!wasRestarted)
        {
            NotifyPluginStateOrManifestChanged();
        }

        return new PluginPortSwitchResult
        {
            Success = true,
            PreviousPort = prevPort,
            NewPort = newPort,
            WasRestarted = wasRestarted,
            Message = wasRestarted
                ? $"端口已成功切换至 {newPort}，微服务已热重载运行。"
                : $"端口已成功保存为 {newPort}。"
        };
    }

    public ValueTask<IReadOnlyList<string>> ListRevisionsAsync(string id, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return ValueTask.FromResult<IReadOnlyList<string>>([]);
        var dir = Path.Combine(_pluginsRoot, id);
        return ValueTask.FromResult(Supervisor.PluginRevisionManager.ListRevisions(dir));
    }

    public ValueTask<bool> SwitchRevisionAliasAsync(string id, string alias, string revisionName, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return ValueTask.FromResult(false);
        var dir = Path.Combine(_pluginsRoot, id);
        if (!Directory.Exists(dir)) return ValueTask.FromResult(false);
        Supervisor.PluginRevisionManager.SetAlias(dir, alias, revisionName);
        return ValueTask.FromResult(true);
    }
}
