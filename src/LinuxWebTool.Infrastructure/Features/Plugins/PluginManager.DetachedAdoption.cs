using System.Diagnostics;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Support;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

public sealed partial class PluginManager
{
    private void TryDeleteDetachedPluginsFile()
    {
        try
        {
            var path = DetachedPluginsPath;
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch { }
    }

    internal static List<DetachedPluginEntry> ParseDetachedEntries(string raw)
    {
        var result = new List<DetachedPluginEntry>();
        using var doc = JsonDocument.Parse(raw);
        JsonElement array;
        if (doc.RootElement.ValueKind == JsonValueKind.Array)
        {
            array = doc.RootElement;
        }
        else if (doc.RootElement.ValueKind == JsonValueKind.Object
                 && doc.RootElement.TryGetProperty("plugins", out var nested)
                 && nested.ValueKind == JsonValueKind.Array)
        {
            array = nested;
        }
        else
        {
            return result;
        }

        foreach (var item in array.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }
            var pluginId = item.TryGetProperty("pluginId", out var idEl) && idEl.ValueKind == JsonValueKind.String
                ? idEl.GetString() ?? ""
                : "";
            var pid = item.TryGetProperty("pid", out var pidEl) && pidEl.ValueKind == JsonValueKind.Number && pidEl.TryGetInt32(out var pidValue)
                ? pidValue
                : 0;
            int? allocatedPort = item.TryGetProperty("allocatedPort", out var portEl) && portEl.ValueKind == JsonValueKind.Number && portEl.TryGetInt32(out var portValue)
                ? portValue
                : null;
            string? internalSecret = item.TryGetProperty("internalSecret", out var secretEl) && secretEl.ValueKind == JsonValueKind.String
                ? secretEl.GetString()
                : null;
            var startedAt = DateTime.UtcNow;
            if (item.TryGetProperty("startedAtUtc", out var startedEl) && startedEl.ValueKind == JsonValueKind.String
                && DateTime.TryParse(startedEl.GetString(), null, System.Globalization.DateTimeStyles.RoundtripKind, out var parsed))
            {
                startedAt = parsed.ToUniversalTime();
            }
            Dictionary<string, int>? extraPorts = null;
            if (item.TryGetProperty("allocatedExtraPorts", out var extraEl) && extraEl.ValueKind == JsonValueKind.Object)
            {
                foreach (var prop in extraEl.EnumerateObject())
                {
                    if (!string.IsNullOrWhiteSpace(prop.Name)
                        && prop.Value.ValueKind == JsonValueKind.Number
                        && prop.Value.TryGetInt32(out var ep)
                        && ep is >= 1024 and <= 65535)
                    {
                        extraPorts ??= new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
                        extraPorts[prop.Name] = ep;
                    }
                }
            }
            result.Add(new DetachedPluginEntry(pluginId, pid, allocatedPort, internalSecret, startedAt, extraPorts));
        }
        return result;
    }

    private static async Task<IReadOnlyDictionary<string, int>?> ResolveFallbackExtraPortsAsync(PluginManifest manifest, CancellationToken ct)
    {
        if (manifest.Network?.ExtraPorts is not { Count: > 0 } declared)
        {
            return null;
        }
        Dictionary<string, int>? resolved = null;
        foreach (var extra in declared)
        {
            if (string.IsNullOrWhiteSpace(extra.Name) || extra.Port is not (>= 1024 and <= 65535))
            {
                continue;
            }
            if (await IsPortReachableAsync(extra.Port.Value, ct))
            {
                resolved ??= new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
                resolved[extra.Name] = extra.Port.Value;
            }
        }
        return resolved;
    }

    private static bool IsDetachedProcessAlive(int pid, string pluginDir, string pluginId)
    {
        if (pid <= 0)
        {
            return false;
        }

        if (OperatingSystem.IsLinux())
        {
            var procDir = $"/proc/{pid}";
            if (!Directory.Exists(procDir))
            {
                return false;
            }
            try
            {
                var statPath = Path.Combine(procDir, "stat");
                if (File.Exists(statPath))
                {
                    var stat = File.ReadAllText(statPath);
                    var closeIdx = stat.LastIndexOf(')');
                    if (closeIdx >= 0 && closeIdx + 2 < stat.Length && stat[closeIdx + 2] == 'Z')
                    {
                        return false;
                    }
                }
                var cmdlineRaw = File.ReadAllBytes(Path.Combine(procDir, "cmdline"));
                if (cmdlineRaw.Length == 0)
                {
                    return false;
                }
                var cmdline = Encoding.UTF8.GetString(cmdlineRaw).Replace('\0', ' ');
                if (!cmdline.Contains(pluginDir, StringComparison.OrdinalIgnoreCase)
                    && !cmdline.Contains(pluginId, StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        try
        {
            using var proc = Process.GetProcessById(pid);
            return !proc.HasExited;
        }
        catch
        {
            return false;
        }
    }

    private static async Task<bool> IsPortReachableAsync(int port, CancellationToken ct)
    {
        try
        {
            using var client = new TcpClient();
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(500);
            await client.ConnectAsync("127.0.0.1", port, timeoutCts.Token).ConfigureAwait(false);
            return client.Connected;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return false;
        }
    }

    private async Task ExecuteStartupAutoStartAsync(CancellationToken ct)
    {
        try
        {
            _logger?.LogInformation("开始执行常驻微服务开机健康探针与自启编排...");
            var archivedIds = await GetArchivedPluginIdsSafeAsync();
            var plugins = await GetAllAsync(PluginProfile.Resident, ct);
            foreach (var p in plugins)
            {
                // 0. 归档守卫：已归档插件绝不自动启动（统一状态机仲裁）
                var governance = PluginLifecycleStateMachine.ResolveGovernanceState(archivedIds.Contains(p.Manifest.Id));
                var bootDecision = PluginLifecycleStateMachine.Evaluate(governance, PluginLifecycleAction.AutoStartBoot);
                if (!bootDecision.Allowed)
                {
                    _logger?.LogInformation("插件 '{Id}' 已归档，跳过开机自启", p.Manifest.Id);
                    continue;
                }

                // 0. 升级接管守卫：已接管存活进程的插件跳过重复拉起
                if (_adoptedPluginIds.Contains(p.Manifest.Id))
                {
                    continue;
                }

                // 1. 禁用守卫：若存在 .disabled 标记，绝对跳过自启
                if (p.State == PluginState.Disabled || !p.IsEnabled)
                {
                    continue;
                }

                // 1.1 人工停止守卫：若存在 .manual_stop 标记，表示上次为用户手动停止，跳过开机自启
                var pluginDir = Path.Combine(_pluginsRoot, p.Manifest.Id);
                if (File.Exists(Path.Combine(pluginDir, ".manual_stop")))
                {
                    _logger?.LogInformation("插件 '{Id}' 记录了用户最后手动停止意图 (.manual_stop)，跳过开机自启", p.Manifest.Id);
                    continue;
                }

                // 2. 自启配置策略：列表读取时已合并「用户偏好 > 清单默认值」，
                // 这里直接消费最终生效值，保证开机自启行为与 UI 展示严格一致。
                var shouldAutoStart = PluginLifecycleStateMachine.ResolveEffectiveAutoStart(governance, p.AutoStart);
                if (!shouldAutoStart)
                {
                    continue;
                }

                // 3. 依赖前置探针：检查解释器运行时
                if (!_adapters.TryGetValue(p.Manifest.Runtime, out var adapter))
                {
                    var reason = $"未找到对应运行时适配器: {p.Manifest.Runtime}";
                    _logger?.LogWarning("插件 '{Id}' 开机自启前置检查未通过，跳过拉起: {Reason}", p.Manifest.Id, reason);
                    var sm = GetOrCreateStateMachine(p.Manifest);
                    sm.MarkMissingRuntime(reason);
                    continue;
                }
                if (!adapter.CheckAvailable(out var missingRuntimeReason, out _))
                {
                    var reason = missingRuntimeReason ?? "缺少必要运行时环境";
                    _logger?.LogWarning("插件 '{Id}' 开机自启前置检查未通过，跳过拉起: {Reason}", p.Manifest.Id, reason);
                    var sm = GetOrCreateStateMachine(p.Manifest);
                    sm.MarkMissingRuntime(reason);
                    continue;
                }

                // 4. 依赖前置探针：检查必需的二进制工具
                var missingBinary = p.Dependencies.FirstOrDefault(d => d.Required && !d.IsInstalled);
                if (missingBinary != null)
                {
                    var binMsg = $"缺少必要二进制依赖: {missingBinary.Name}";
                    _logger?.LogWarning("插件 '{Id}' 开机自启前置检查未通过，跳过拉起: {Reason}", p.Manifest.Id, binMsg);
                    var sm = GetOrCreateStateMachine(p.Manifest);
                    sm.MarkMissingDependencies(binMsg);
                    continue;
                }

                // 5. 正式拉起
                _logger?.LogInformation("开机健康探针通过，自动拉起常驻微服务: {Id}", p.Manifest.Id);
                var (success, errorMsg) = await StartWithResultAsync(p.Manifest.Id, ct);
                if (!success)
                {
                    _logger?.LogWarning("插件 '{Id}' 开机自启失败: {Error}", p.Manifest.Id, errorMsg);
                }
            }
            NotifyPluginStateOrManifestChanged();
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            _logger?.LogInformation("插件开机自启流程已随宿主停机取消");
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "执行插件开机自启流程异常");
        }
    }

    private async Task RunSupervisorLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(5000, ct);

                // 在纯净安全模式下，挂起后台自动拉起，避免崩溃雪崩
                if (PluginSafeModeGuard.IsSafeModeEnabled())
                {
                    continue;
                }

                var archivedIds = await GetArchivedPluginIdsSafeAsync();
                var plugins = await GetAllAsync(PluginProfile.Resident, ct);
                foreach (var p in plugins)
                {
                    var governance = PluginLifecycleStateMachine.ResolveGovernanceState(archivedIds.Contains(p.Manifest.Id));
                    var restartDecision = PluginLifecycleStateMachine.Evaluate(governance, PluginLifecycleAction.WatchdogRestart);
                    if (!restartDecision.Allowed)
                    {
                        continue;
                    }

                    if (p.Manifest.Supervision?.AutoRestart == true && p.State is PluginState.Backoff or PluginState.Crashed)
                    {
                        _logger?.LogInformation("守护进程自动拉起异常常驻插件: {Id}", p.Manifest.Id);
                        await StartAsync(p.Manifest.Id, ct);
                    }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "插件中枢守护监控轮询异常");
            }
        }
    }

    public string? GetInternalSecret(string id) => _residentStrategy.GetInternalSecret(id);
}
