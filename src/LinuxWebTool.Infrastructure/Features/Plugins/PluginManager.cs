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

/// <summary>
/// 统一插件中枢管理器（负责常驻微服务与脚本扩展的一体化生命周期编排与调度）。
/// </summary>
public sealed partial class PluginManager : IPluginManager, IHostedService
{
    private readonly string _pluginsRoot;
    private readonly ILogger<PluginManager>? _logger;
    private readonly bool _suppressAutoStart;
    private readonly PluginPreferenceStore? _preferenceStore;
    private readonly LinuxWebTool.Infrastructure.Features.RemoteHost.Security.HostCredentialProtector? _credentialProtector;
    private readonly LinuxWebTool.Contracts.Features.Security.Contracts.ISecretScrubber? _secretScrubber;
    private readonly IHostApplicationLifetime? _hostLifetime;
    private CancellationTokenRegistration _applicationStartedReg;
    private readonly ConcurrentDictionary<PluginRuntime, IRuntimeAdapter> _adapters = new();
    private readonly ConcurrentDictionary<string, PluginStateMachine> _stateMachines = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, PluginProcessRingBuffer> _logBuffers = new(StringComparer.OrdinalIgnoreCase);
    private readonly PluginPortManager _portManager = new();
    private readonly ResidentExecutionStrategy _residentStrategy = new();
    private readonly OneShotExecutionStrategy _oneShotStrategy = new();
    private readonly ServerlessExecutionStrategy _serverlessStrategy = new();
    private readonly WasmMicroFunctionStrategy _wasmStrategy = new();
    private readonly LinuxWebTool.Infrastructure.Features.Plugins.Build.PluginBuildManager _buildManager = new();
    private readonly LinuxWebTool.Infrastructure.Features.Plugins.Broker.PluginBroker _broker = new();

    public event Action? OnPluginStateOrManifestChanged;

    private void NotifyPluginStateOrManifestChanged()
    {
        try
        {
            OnPluginStateOrManifestChanged?.Invoke();
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "通知插件状态或清单变更事件异常");
        }
    }

    private CancellationTokenSource? _supervisorCts;
    private Task? _supervisorTask;

    public PluginManager(IHostEnvironment hostEnv, ILogger<PluginManager>? logger = null)
        : this(hostEnv.ContentRootPath, null, logger)
    {
    }

    public PluginManager(ILogger<PluginManager>? logger, string baseDir)
        : this(baseDir, null, logger)
    {
    }

    public PluginManager(string baseDir, ILogger<PluginManager>? logger = null)
        : this(baseDir, null, logger)
    {
    }

    /// <summary>
    /// 插件根目录可显式注入（<c>Plugins:Root</c>）。未显式传入时回退到 <c>{baseDir}/data/plugins</c>。
    /// </summary>
    public PluginManager(
        string baseDir,
        string? pluginsRoot,
        ILogger<PluginManager>? logger = null,
        bool suppressAutoStart = false,
        PluginPreferenceStore? preferenceStore = null,
        LinuxWebTool.Infrastructure.Features.RemoteHost.Security.HostCredentialProtector? credentialProtector = null,
        LinuxWebTool.Contracts.Features.Security.Contracts.ISecretScrubber? secretScrubber = null,
        IHostApplicationLifetime? hostLifetime = null)
    {
        _pluginsRoot = string.IsNullOrWhiteSpace(pluginsRoot)
            ? Path.Combine(baseDir, "data", "plugins")
            : pluginsRoot;
        _logger = logger;
        _suppressAutoStart = suppressAutoStart;
        _preferenceStore = preferenceStore;
        _credentialProtector = credentialProtector;
        _secretScrubber = secretScrubber;
        _hostLifetime = hostLifetime;

        _residentStrategy.SetSecretScrubber(secretScrubber);
        _oneShotStrategy.SetSecretScrubber(secretScrubber);

        RegisterAdapter(new NodeRuntimeAdapter());
        RegisterAdapter(new PythonRuntimeAdapter());
        RegisterAdapter(new DotNetRuntimeAdapter());
        RegisterAdapter(new ShellRuntimeAdapter());
        RegisterAdapter(new PowerShellRuntimeAdapter());
        RegisterAdapter(new NativeRuntimeAdapter());
        RegisterAdapter(new GoRuntimeAdapter());
        RegisterAdapter(new WasmRuntimeAdapter());

        EnsureDirectoryExists();
        EnsureDefaultPluginsCreated();
    }

    /// <summary>实际生效的插件根目录（<c>Plugins:Root</c> 显式配置优先，其次数据根目录下的 plugins）。</summary>
    public string PluginsRoot => _pluginsRoot;

    private void RegisterAdapter(IRuntimeAdapter adapter)    {
        _adapters[adapter.RuntimeType] = adapter;
    }

    private void EnsureDirectoryExists()
    {
        if (!Directory.Exists(_pluginsRoot))
        {
            Directory.CreateDirectory(_pluginsRoot);
        }
    }

    public async ValueTask<IReadOnlyList<PluginInstanceDto>> GetAllAsync(PluginProfile? profileFilter = null, CancellationToken ct = default)
    {
        EnsureDirectoryExists();
        var dirs = Directory.GetDirectories(_pluginsRoot);
        var result = new List<PluginInstanceDto>(dirs.Length);
        var autoStartOverrides = await GetAutoStartOverridesSafeAsync();
        var archivedIds = await GetArchivedPluginIdsSafeAsync();

        foreach (var dir in dirs)
        {
            var manifestPath = Path.Combine(dir, "plugin.json");
            if (!File.Exists(manifestPath)) continue;

            try
            {
                var json = await File.ReadAllTextAsync(manifestPath, ct);
                var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest);
                if (manifest == null) continue;

                if (profileFilter.HasValue && manifest.Profile != profileFilter.Value)
                {
                    continue;
                }

                var isArchived = archivedIds.Contains(manifest.Id);
                bool? autoStartOverride = isArchived
                    ? false
                    : (autoStartOverrides.TryGetValue(manifest.Id, out var configuredAutoStart)
                        ? configuredAutoStart
                        : null);
                result.Add(BuildInstanceDto(manifest, dir, autoStartOverride, isArchived));
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "读取插件清单异常: {Dir}", dir);
            }
        }

        return result;
    }

    public async ValueTask<PluginInstanceDto?> GetByIdAsync(string id, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return null;

        var dir = Path.Combine(_pluginsRoot, id);
        var manifestPath = Path.Combine(dir, "plugin.json");
        if (!File.Exists(manifestPath)) return null;

        var json = await File.ReadAllTextAsync(manifestPath, ct);
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest);
        if (manifest == null) return null;

        var isArchived = await IsPluginArchivedSafeAsync(id);
        var autoStartOverride = isArchived ? false : await GetAutoStartOverrideSafeAsync(id);
        return BuildInstanceDto(manifest, dir, autoStartOverride, isArchived);
    }

    public async ValueTask<bool> StartAsync(string id, CancellationToken ct = default)
    {
        var (success, _) = await StartWithResultAsync(id, ct);
        return success;
    }

    public async ValueTask<(bool Success, string? ErrorMessage)> StartWithResultAsync(string id, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return (false, "非法插件 ID");
        var lifecycle = await EvaluateLifecycleActionAsync(id, PluginLifecycleAction.Start, ct);
        if (!lifecycle.Allowed) return (false, lifecycle.Message);

        var dir = Path.Combine(_pluginsRoot, id);
        var effectiveDir = Supervisor.PluginRevisionManager.ResolveEffectiveDirectory(dir);
        var manifestPath = Path.Combine(effectiveDir, "plugin.json");
        if (!File.Exists(manifestPath)) manifestPath = Path.Combine(dir, "plugin.json");
        if (!File.Exists(manifestPath)) return (false, "插件清单不存在");

        var json = await File.ReadAllTextAsync(manifestPath, ct);
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest);
        if (manifest == null) return (false, "解析插件清单失败");

        if (File.Exists(Path.Combine(dir, ".disabled")))
        {
            return (false, "插件已被显式禁用");
        }

        var sm = GetOrCreateStateMachine(manifest);
        var ringBuffer = GetOrCreateLogBuffer(id);
        var strategy = GetStrategy(manifest.Profile);

        // Phase 3 / v2：共享环境配置集受控注入（AES-256-GCM 解密 + allowedPlugins ACL）。
        // 优先级低于 manifest.Environment（显式声明）与平台保留键。
        manifest = await ApplySharedEnvToManifestAsync(manifest, recordRevision: true, ct).ConfigureAwait(false);

        // 清理人工停止标记
        var manualStopFlag = Path.Combine(dir, ".manual_stop");
        if (File.Exists(manualStopFlag))
        {
            try { File.Delete(manualStopFlag); } catch { }
        }

        var startResult = await strategy.StartAsync(manifest, effectiveDir, sm, _portManager, ringBuffer, _adapters, ct);
        if (startResult.Success)
        {
            NotifyPluginStateOrManifestChanged();
        }
        return startResult;
    }

    public ValueTask<bool> StopAsync(string id, CancellationToken ct = default) => StopAsync(id, isManual: false, ct);

    public async ValueTask<bool> StopAsync(string id, bool isManual, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return false;

        var dir = Path.Combine(_pluginsRoot, id);
        var effectiveDir = Supervisor.PluginRevisionManager.ResolveEffectiveDirectory(dir);
        var manifestPath = Path.Combine(effectiveDir, "plugin.json");
        if (!File.Exists(manifestPath)) manifestPath = Path.Combine(dir, "plugin.json");
        if (!File.Exists(manifestPath)) return false;

        var json = await File.ReadAllTextAsync(manifestPath, ct);
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest);
        if (manifest == null) return false;

        var sm = GetOrCreateStateMachine(manifest);
        var strategy = GetStrategy(manifest.Profile);

        var stopped = await strategy.StopAsync(manifest, effectiveDir, sm, _portManager, ct);
        if (stopped)
        {
            NotifyPluginStateOrManifestChanged();
            if (isManual)
            {
                try
                {
                    var manualStopPath = Path.Combine(dir, ".manual_stop");
                    await File.WriteAllTextAsync(manualStopPath, DateTimeOffset.UtcNow.ToString("O"), ct);
                    _logger?.LogInformation("插件 '{Id}' 已记录人工停止标记 (.manual_stop)", id);
                }
                catch (Exception ex)
                {
                    _logger?.LogWarning(ex, "为插件 '{Id}' 写入 .manual_stop 失败", id);
                }
            }
        }

        return stopped;
    }

    public async ValueTask<bool> RestartAsync(string id, CancellationToken ct = default)
    {
        var lifecycle = await EvaluateLifecycleActionAsync(id, PluginLifecycleAction.Restart, ct);
        if (!lifecycle.Allowed) return false;
        await StopAsync(id, ct);
        await Task.Delay(500, ct);
        return await StartAsync(id, ct);
    }

    public async ValueTask<bool> DeleteAsync(string id, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return false;

        await StopAsync(id, ct);

        var dir = Path.Combine(_pluginsRoot, id);
        if (Directory.Exists(dir))
        {
            Directory.Delete(dir, recursive: true);
        }

        _stateMachines.TryRemove(id, out _);
        _logBuffers.TryRemove(id, out _);
        _portManager.ReleaseAllPorts(id);

        // 卸载即清除用户偏好（含归档状态），避免重装后继承旧归档痕迹；容错不阻断删除主流程。
        if (_preferenceStore is not null)
        {
            try
            {
                await _preferenceStore.DeletePluginPrefAsync(id, ct);
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "清除已卸载插件 {PluginId} 的用户偏好失败", id);
            }
        }

        NotifyPluginStateOrManifestChanged();
        return true;
    }

    public async ValueTask<PluginInstanceDto> CreateOrUpdateAsync(PluginCreateOrUpdateRequest request, CancellationToken ct = default)
    {
        var manifest = request.Manifest;
        if (!PluginSecurityGuard.IsValidPluginId(manifest.Id))
        {
            throw new ArgumentException($"非法插件 ID: {manifest.Id}");
        }

        var dir = Path.Combine(_pluginsRoot, manifest.Id);
        Directory.CreateDirectory(dir);

        var manifestPath = Path.Combine(dir, "plugin.json");
        var oldManifest = File.Exists(manifestPath)
            ? JsonSerializer.Deserialize(await File.ReadAllTextAsync(manifestPath, ct), PluginJsonContext.Default.PluginManifest)
            : null;

        var finalManifest = manifest;
        if (finalManifest.Network == null && oldManifest?.Network != null)
        {
            finalManifest = finalManifest with { Network = oldManifest.Network };
        }

        var manifestJson = JsonSerializer.Serialize(finalManifest, PluginJsonContext.Default.PluginManifest);
        await File.WriteAllTextAsync(manifestPath, manifestJson, ct);

        if (!string.IsNullOrWhiteSpace(request.InitialCode) && !string.IsNullOrWhiteSpace(finalManifest.Entrypoint))
        {
            var entryPath = Path.Combine(dir, finalManifest.Entrypoint);
            var entryDir = Path.GetDirectoryName(entryPath);
            if (!string.IsNullOrEmpty(entryDir) && !Directory.Exists(entryDir))
            {
                Directory.CreateDirectory(entryDir);
            }
            await File.WriteAllTextAsync(entryPath, request.InitialCode, ct);
        }

        try
        {
            Supervisor.PluginRevisionManager.CreateRevision(dir, finalManifest.Version ?? "1.0.0", manifestJson);
        }
        catch { }

        NotifyPluginStateOrManifestChanged();
        var isArchived = await IsPluginArchivedSafeAsync(finalManifest.Id);
        var autoStartOverride = isArchived ? false : await GetAutoStartOverrideSafeAsync(finalManifest.Id);
        return BuildInstanceDto(finalManifest, dir, autoStartOverride, isArchived);
    }

    public async ValueTask<bool> SetEnabledAsync(string id, bool enabled, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return false;

        var dir = Path.Combine(_pluginsRoot, id);
        if (!Directory.Exists(dir)) return false;

        var flagPath = Path.Combine(dir, ".disabled");
        if (enabled)
        {
            if (File.Exists(flagPath)) File.Delete(flagPath);
        }
        else
        {
            await StopAsync(id, ct);
            await File.WriteAllTextAsync(flagPath, DateTime.UtcNow.ToString("O"), ct);
        }

        NotifyPluginStateOrManifestChanged();
        return true;
    }

    public async ValueTask<bool> SetAutoStartAsync(string id, bool autoStart, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return false;
        if (autoStart)
        {
            var lifecycle = await EvaluateLifecycleActionAsync(id, PluginLifecycleAction.EnableAutoStart, ct);
            if (!lifecycle.Allowed) return false;
        }

        var dir = Path.Combine(_pluginsRoot, id);
        var manifestPath = Path.Combine(dir, "plugin.json");
        if (!File.Exists(manifestPath)) return false;

        if (_preferenceStore is not null)
        {
            try
            {
                await _preferenceStore.SetAutoStartOverrideAsync(id, autoStart);
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "保存插件 '{Id}' 自启偏好失败", id);
                return false;
            }
        }
        else
        {
            // 兼容无数据库仓储的独立实例：仅在无法访问用户偏好存储时回退写入清单。
            var raw = await File.ReadAllTextAsync(manifestPath, ct);
            var root = System.Text.Json.Nodes.JsonNode.Parse(raw) as System.Text.Json.Nodes.JsonObject;
            if (root is null) return false;

            var supervision = root["supervision"] as System.Text.Json.Nodes.JsonObject;
            if (supervision is null)
            {
                supervision = new System.Text.Json.Nodes.JsonObject();
                root["supervision"] = supervision;
            }
            supervision["autoStart"] = autoStart;

            var updated = root.ToJsonString(new System.Text.Json.JsonSerializerOptions { WriteIndented = true });
            await File.WriteAllTextAsync(manifestPath, updated + "\n", ct);
        }

        if (autoStart)
        {
            var manualStop = Path.Combine(dir, ".manual_stop");
            if (File.Exists(manualStop)) File.Delete(manualStop);
        }

        NotifyPluginStateOrManifestChanged();
        return true;
    }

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
