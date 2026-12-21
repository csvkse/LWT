using System.Diagnostics;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Support;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

public sealed partial class PluginManager : IHostedService
{
    internal sealed record DetachedPluginEntry(
        string PluginId,
        int Pid,
        int? AllocatedPort,
        string? InternalSecret,
        DateTime StartedAtUtc,
        IReadOnlyDictionary<string, int>? AllocatedExtraPorts = null);

    private HashSet<string> _adoptedPluginIds = new(StringComparer.OrdinalIgnoreCase);

    #region IHostedService
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var adopted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (PluginSafeModeGuard.IsSafeModeEnabled())
        {
            TryDeleteDetachedPluginsFile();
        }
        else
        {
            adopted = await TryAdoptDetachedPluginsAsync(cancellationToken);
        }

        var runAutoStart = false;
        if (PluginSafeModeGuard.IsSafeModeEnabled())
        {
            _logger?.LogWarning("🛡️ [SAFE_MODE] 检测到环境变量已激活纯净安全模式 (LWT_SAFE_MODE=true)！已跳过所有插件的开机自启动与后台自动恢复。");
        }
        else if (PluginSafeModeGuard.IsAutoStartDisabled())
        {
            _logger?.LogInformation("🛡️ [NO_AUTO_START] 检测到环境变量禁用插件自启 (LWT_PLUGINS_DISABLE_AUTO_START=true)！跳过开机自启动。");
        }
        else if (_suppressAutoStart)
        {
            _logger?.LogInformation("🛡️ [TESTING] 测试宿主未显式开启 Plugins:AutoStart，已跳过插件开机自启动。");
        }
        else
        {
            _adoptedPluginIds = adopted;
            runAutoStart = true;
        }

        if (adopted.Count > 0)
        {
            NotifyPluginStateOrManifestChanged();
        }

        _supervisorCts = new CancellationTokenSource();
        var ct = _supervisorCts.Token;
        if (runAutoStart && _hostLifetime is not null)
        {
            // 不阻塞 Kestrel 绑定端口与首次 /health 探活：待宿主完成监听后异步拉起未接管的常驻插件，
            // 再按顺序进入守护循环，避免与启动期 JIT 编译争抢 CPU 导致 lwt-launcher 超时回滚。
            var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _applicationStartedReg = _hostLifetime.ApplicationStarted.Register(() => tcs.TrySetResult());
            _supervisorTask = Task.Run(async () =>
            {
                try
                {
                    using var _ = ct.Register(() => tcs.TrySetCanceled(ct));
                    await tcs.Task.ConfigureAwait(false);
                    await ExecuteStartupAutoStartAsync(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    return;
                }
                await RunSupervisorLoopAsync(ct).ConfigureAwait(false);
            }, ct);
        }
        else if (runAutoStart)
        {
            await ExecuteStartupAutoStartAsync(cancellationToken);
            _supervisorTask = RunSupervisorLoopAsync(ct);
        }
        else
        {
            _supervisorTask = RunSupervisorLoopAsync(ct);
        }
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        try { _applicationStartedReg.Dispose(); } catch { }
        if (_supervisorCts != null)
        {
            _supervisorCts.Cancel();
            if (_supervisorTask != null)
            {
                await Task.WhenAny(_supervisorTask, Task.Delay(2000, CancellationToken.None));
            }
            _supervisorCts.Dispose();
        }

        try
        {
            if (ShouldDetachPluginsOnShutdown())
            {
                await DetachResidentPluginsAsync(CancellationToken.None);
                return;
            }

            foreach (var (id, _) in _stateMachines)
            {
                try { await StopAsync(id, cancellationToken); } catch { }
            }
        }
        catch (OperationCanceledException)
        {
            _logger?.LogWarning("插件停机清理被取消，已跳过剩余步骤以保证宿主正常退出");
        }
    }

    private bool ShouldDetachPluginsOnShutdown() =>
        string.Equals(Environment.GetEnvironmentVariable("LWT_DETACH_PLUGINS_ON_UPGRADE"), "1", StringComparison.Ordinal)
        || File.Exists(DetachOnceMarkerPath);

    private string ResolveRuntimeDir()
    {
        var configured = Environment.GetEnvironmentVariable("LWT_RUNTIME_DIR");
        if (!string.IsNullOrWhiteSpace(configured))
        {
            return Path.GetFullPath(configured);
        }

        var parent = Path.GetDirectoryName(_pluginsRoot);
        if (!string.IsNullOrWhiteSpace(parent)
            && string.Equals(Path.GetFileName(_pluginsRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)), "plugins", StringComparison.OrdinalIgnoreCase))
        {
            return Path.Combine(parent, "runtime");
        }

        return Path.Combine(_pluginsRoot, ".runtime");
    }

    private string DetachedPluginsPath => Path.Combine(ResolveRuntimeDir(), "detached-plugins.json");

    private string DetachOnceMarkerPath => Path.Combine(ResolveRuntimeDir(), ".detach-plugins-once");

    private async Task DetachResidentPluginsAsync(CancellationToken ct)
    {
        var entries = new List<DetachedPluginEntry>();
        var preserved = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var runningIds = _residentStrategy.GetRunningProcessIds();
        foreach (var pluginId in runningIds.Keys)
        {
            var pid = _residentStrategy.GetProcessId(pluginId);
            if (!pid.HasValue)
            {
                continue;
            }

            _stateMachines.TryGetValue(pluginId, out var sm);
            var startedAt = _residentStrategy.GetStartedAtUtc(pluginId)
                ?? sm?.StartedAt
                ?? DateTime.UtcNow;
            var allocatedPort = _portManager.GetAllocation(pluginId)?.Port ?? _portManager.GetPort(pluginId);
            var extraPorts = _portManager.GetExtraAllocations(pluginId)
                .ToDictionary(kv => kv.Key, kv => kv.Value.Port, StringComparer.OrdinalIgnoreCase);
            entries.Add(new DetachedPluginEntry(
                pluginId,
                pid.Value,
                allocatedPort,
                _residentStrategy.GetInternalSecret(pluginId),
                startedAt,
                extraPorts.Count > 0 ? extraPorts : null));
            preserved.Add(pluginId);
        }

        foreach (var (id, _) in _stateMachines)
        {
            if (preserved.Contains(id))
            {
                continue;
            }
            if (_residentStrategy.GetProcessId(id) is { } pid && preserved.Add(id))
            {
                _stateMachines.TryGetValue(id, out var sm);
                var extraPorts = _portManager.GetExtraAllocations(id)
                    .ToDictionary(kv => kv.Key, kv => kv.Value.Port, StringComparer.OrdinalIgnoreCase);
                entries.Add(new DetachedPluginEntry(
                    id,
                    pid,
                    _portManager.GetAllocation(id)?.Port ?? _portManager.GetPort(id),
                    _residentStrategy.GetInternalSecret(id),
                    _residentStrategy.GetStartedAtUtc(id) ?? sm?.StartedAt ?? DateTime.UtcNow,
                    extraPorts.Count > 0 ? extraPorts : null));
            }
        }

        if (entries.Count > 0)
        {
            try
            {
                await WriteDetachedPluginsFileAsync(entries, ct);
                _logger?.LogInformation("升级保活：已写入 {Count} 个常驻插件分离记录，进程保持运行", entries.Count);
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "升级保活：写入 detached-plugins.json 失败，将回落停止插件");
                preserved.Clear();
            }
        }
        else
        {
            _logger?.LogInformation("升级保活：当前没有运行中的常驻插件需要保留");
        }

        try
        {
            if (File.Exists(DetachOnceMarkerPath))
            {
                File.Delete(DetachOnceMarkerPath);
            }
        }
        catch { }

        foreach (var (id, _) in _stateMachines)
        {
            if (preserved.Contains(id))
            {
                continue;
            }
            try { await StopAsync(id, ct); } catch { }
        }
    }

    private async Task WriteDetachedPluginsFileAsync(IReadOnlyList<DetachedPluginEntry> entries, CancellationToken ct)
    {
        var runtimeDir = ResolveRuntimeDir();
        Directory.CreateDirectory(runtimeDir);
        var path = DetachedPluginsPath;
        var payload = SerializeDetachedEntries(entries);
        var temp = $"{path}.tmp-{Guid.NewGuid():N}";
        // 停机阶段宿主 token 可能已取消；本地小文件原子写盘使用独立短超时，确保可靠落盘。
        using var writeCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var writeToken = writeCts.Token;
        try
        {
            await File.WriteAllBytesAsync(temp, payload, writeToken);
            if (OperatingSystem.IsLinux())
            {
                File.SetUnixFileMode(temp, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            File.Move(temp, path, overwrite: true);
        }
        catch
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { }
            throw;
        }
    }

    internal static byte[] SerializeDetachedEntries(IReadOnlyList<DetachedPluginEntry> entries)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true }))
        {
            writer.WriteStartArray();
            foreach (var entry in entries)
            {
                writer.WriteStartObject();
                writer.WriteString("pluginId", entry.PluginId);
                writer.WriteNumber("pid", entry.Pid);
                if (entry.AllocatedPort.HasValue)
                {
                    writer.WriteNumber("allocatedPort", entry.AllocatedPort.Value);
                }
                else
                {
                    writer.WriteNull("allocatedPort");
                }
                if (entry.InternalSecret is not null)
                {
                    writer.WriteString("internalSecret", entry.InternalSecret);
                }
                else
                {
                    writer.WriteNull("internalSecret");
                }
                writer.WriteString("startedAtUtc", entry.StartedAtUtc.ToString("O"));
                if (entry.AllocatedExtraPorts is { Count: > 0 })
                {
                    writer.WriteStartObject("allocatedExtraPorts");
                    foreach (var (name, port) in entry.AllocatedExtraPorts)
                    {
                        writer.WriteNumber(name, port);
                    }
                    writer.WriteEndObject();
                }
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
        }
        return stream.ToArray();
    }

    private async Task<HashSet<string>> TryAdoptDetachedPluginsAsync(CancellationToken ct)
    {
        var adopted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var path = DetachedPluginsPath;
        if (!File.Exists(path))
        {
            return adopted;
        }

        string raw;
        try
        {
            raw = await File.ReadAllTextAsync(path, ct);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "读取 detached-plugins.json 失败，跳过接管");
            return adopted;
        }

        // 若存在未完结的 switch-request.json（升级观察期内），保留 detached-plugins.json，
        // 交由 lwt-launcher 在健康检查通过后清理；一旦超时回滚，旧槽位仍可完整接管全部保活插件。
        var switchInFlight = File.Exists(Path.Combine(ResolveRuntimeDir(), "switch-request.json"));
        if (!switchInFlight)
        {
            try { File.Delete(path); } catch { }
        }
        else
        {
            _logger?.LogInformation("升级观察期内暂不删除 detached-plugins.json（待 lwt-launcher 健康通过后统一清理）");
        }

        if (string.IsNullOrWhiteSpace(raw))
        {
            return adopted;
        }

        List<DetachedPluginEntry> entries;
        try
        {
            entries = ParseDetachedEntries(raw);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "解析 detached-plugins.json 失败，回落标准自启");
            return adopted;
        }

        foreach (var entry in entries)
        {
            ct.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(entry.PluginId) || !PluginSecurityGuard.IsValidPluginId(entry.PluginId) || entry.Pid <= 0)
            {
                continue;
            }
            if (adopted.Contains(entry.PluginId))
            {
                continue;
            }

            var dir = Path.Combine(_pluginsRoot, entry.PluginId);
            var effectiveDir = Supervisor.PluginRevisionManager.ResolveEffectiveDirectory(dir);
            var manifestPath = Path.Combine(effectiveDir, "plugin.json");
            if (!File.Exists(manifestPath))
            {
                manifestPath = Path.Combine(dir, "plugin.json");
            }
            if (!File.Exists(manifestPath))
            {
                _logger?.LogWarning("升级接管：插件 '{Id}' 清单不存在，忽略保活条目", entry.PluginId);
                continue;
            }

            PluginManifest? manifest;
            try
            {
                var json = await File.ReadAllTextAsync(manifestPath, ct);
                manifest = JsonSerializer.Deserialize(json, Adapters.PluginJsonContext.Default.PluginManifest);
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "升级接管：读取插件 '{Id}' 清单失败", entry.PluginId);
                continue;
            }
            if (manifest is null || manifest.Profile != PluginProfile.Resident)
            {
                continue;
            }
            if (File.Exists(Path.Combine(dir, ".disabled")) || File.Exists(Path.Combine(dir, ".manual_stop")))
            {
                _logger?.LogInformation("升级接管：插件 '{Id}' 处于禁用或人工停止状态，忽略保活条目", entry.PluginId);
                continue;
            }

            if (!IsDetachedProcessAlive(entry.Pid, effectiveDir, entry.PluginId))
            {
                _logger?.LogInformation("升级接管：插件 '{Id}' 进程 PID={Pid} 已不存在，回落标准自启", entry.PluginId, entry.Pid);
                continue;
            }

            if (entry.AllocatedPort.HasValue && !await IsPortReachableAsync(entry.AllocatedPort.Value, ct))
            {
                _logger?.LogWarning("升级接管：插件 '{Id}' 端口 {Port} 不可用，回落标准自启", entry.PluginId, entry.AllocatedPort.Value);
                continue;
            }

            var extraPortsToAdopt = entry.AllocatedExtraPorts is { Count: > 0 }
                ? entry.AllocatedExtraPorts
                : await ResolveFallbackExtraPortsAsync(manifest, ct);
            var sm = GetOrCreateStateMachine(manifest);
            var ringBuffer = GetOrCreateLogBuffer(entry.PluginId);
            if (_residentStrategy.TryAdopt(
                    entry.PluginId,
                    entry.Pid,
                    entry.AllocatedPort,
                    entry.InternalSecret,
                    entry.StartedAtUtc,
                    effectiveDir,
                    sm,
                    _portManager,
                    ringBuffer,
                    out var error,
                    extraPortsToAdopt))
            {
                adopted.Add(entry.PluginId);
                var extraDesc = extraPortsToAdopt is { Count: > 0 }
                    ? string.Join(", ", extraPortsToAdopt.Select(kv => $"{kv.Key}:{kv.Value}"))
                    : "无";
                _logger?.LogInformation("升级接管：已接管常驻插件 '{Id}' (PID: {Pid}, 端口: {Port}, 具名端口: {Extra})", entry.PluginId, entry.Pid, entry.AllocatedPort?.ToString() ?? "无", extraDesc);
            }
            else
            {
                _logger?.LogWarning("升级接管：插件 '{Id}' 接管失败，回落标准自启: {Error}", entry.PluginId, error);
            }
        }

        return adopted;
    }

    #endregion
}
