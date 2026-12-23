using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;
namespace LinuxWebTool.Infrastructure.Features.SystemInfo.Platform;

/// <summary>动态硬件指标提供器策略接口：不可用时必须静默降级，不抛异常。</summary>
public interface IHardwareMetricProvider
{
    string Name { get; }
    bool IsAvailable();
    Task<IReadOnlyList<HardwareMetric>> CollectAsync(CancellationToken ct);
}

/// <summary>读取 /sys/class/hwmon 下的温度、风扇与功率传感器。</summary>
public sealed class HwmonProvider : IHardwareMetricProvider
{
    private readonly string _root;
    public HwmonProvider(string? root = null) => _root = root ?? "/sys/class/hwmon";
    public string Name => "hwmon";
    public bool IsAvailable() => OperatingSystem.IsLinux() && Directory.Exists(_root);

    public Task<IReadOnlyList<HardwareMetric>> CollectAsync(CancellationToken ct) =>
        Task.Run<IReadOnlyList<HardwareMetric>>(() => ParseDirectory(_root, ct), ct);

    public static IReadOnlyList<HardwareMetric> ParseDirectory(string root, CancellationToken ct = default)
    {
        var metrics = new List<HardwareMetric>();
        if (!Directory.Exists(root)) return metrics;
        try
        {
            foreach (var dir in Directory.EnumerateDirectories(root).OrderBy(d => d, StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();
                var dirName = Path.GetFileName(dir);
                var chip = ReadTrimmed(Path.Combine(dir, "name")) ?? dirName;
                var chipId = Regex.IsMatch(chip, "^[a-zA-Z0-9_.-]+$") ? chip : dirName;
                var sensors = new Dictionary<string, string>(StringComparer.Ordinal);
                foreach (var labelFile in Directory.EnumerateFiles(dir, "*_label"))
                {
                    var sensorName = Path.GetFileName(labelFile)[..^"_label".Length];
                    var label = ReadTrimmed(labelFile);
                    if (!string.IsNullOrEmpty(label)) sensors[sensorName] = label;
                }
                foreach (var file in Directory.EnumerateFiles(dir).OrderBy(f => f, StringComparer.Ordinal))
                {
                    ct.ThrowIfCancellationRequested();
                    var fileName = Path.GetFileName(file);
                    var match = Regex.Match(fileName, "^(temp|fan|power)(\\d+)_input$");
                    if (!match.Success) continue;
                    if (!double.TryParse(ReadTrimmed(file), NumberStyles.Float, CultureInfo.InvariantCulture, out var raw)) continue;
                    var kind = match.Groups[1].Value;
                    var index = match.Groups[2].Value;
                    var sensorKey = kind + index;
                    var name = sensors.TryGetValue(sensorKey, out var label) ? label : $"{chip} {sensorKey}";
                    double value = kind switch
                    {
                        "temp" => raw / 1000.0,
                        "fan" => raw,
                        "power" => raw / 1_000_000.0,
                        _ => raw,
                    };
                    var unit = kind switch { "temp" => "°C", "fan" => "RPM", "power" => "W", _ => "" };
                    var metricKind = kind == "temp" ? "temperature" : kind;
                    metrics.Add(new HardwareMetric
                    {
                        Id = $"hwmon:{chipId}:{sensorKey}",
                        Kind = metricKind,
                        Name = name,
                        Value = Math.Round(value, kind == "temp" ? 1 : 0),
                        Unit = unit,
                        Status = "ok",
                        Source = "hwmon",
                    });
                }
            }
        }
        catch (OperationCanceledException) { throw; }
        catch { /* 无权限或无 hwmon：静默降级 */ }
        return metrics;
    }

    private static string? ReadTrimmed(string path)
    {
        try { return File.Exists(path) ? File.ReadAllText(path).Trim() : null; }
        catch { return null; }
    }
}

/// <summary>读取 /sys/class/thermal 温度区域作为 hwmon 兜底。</summary>
public sealed class ThermalZoneProvider : IHardwareMetricProvider
{
    private readonly string _root;
    public ThermalZoneProvider(string? root = null) => _root = root ?? "/sys/class/thermal";
    public string Name => "thermal_zone";
    public bool IsAvailable() => OperatingSystem.IsLinux() && Directory.Exists(_root);

    public Task<IReadOnlyList<HardwareMetric>> CollectAsync(CancellationToken ct) =>
        Task.Run<IReadOnlyList<HardwareMetric>>(() => ParseDirectory(_root, ct), ct);

    public static IReadOnlyList<HardwareMetric> ParseDirectory(string root, CancellationToken ct = default)
    {
        var metrics = new List<HardwareMetric>();
        if (!Directory.Exists(root)) return metrics;
        try
        {
            foreach (var dir in Directory.EnumerateDirectories(root, "thermal_zone*").OrderBy(d => d, StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();
                var tempPath = Path.Combine(dir, "temp");
                if (!double.TryParse(Read(tempPath), NumberStyles.Float, CultureInfo.InvariantCulture, out var raw)) continue;
                var zone = Path.GetFileName(dir);
                var type = Read(Path.Combine(dir, "type")) is { Length: > 0 } t ? t : zone;
                var safeZone = zone.Replace("thermal_zone", "zone", StringComparison.Ordinal);
                metrics.Add(new HardwareMetric
                {
                    Id = $"thermal:{safeZone}",
                    Kind = "temperature",
                    Name = type,
                    Value = Math.Round(raw / 1000.0, 1),
                    Unit = "°C",
                    Status = "ok",
                    Source = "thermal",
                });
            }
        }
        catch (OperationCanceledException) { throw; }
        catch { }
        return metrics;
    }

    private static string? Read(string path)
    {
        try { return File.Exists(path) ? File.ReadAllText(path).Trim() : null; }
        catch { return null; }
    }
}

/// <summary>调用 nvidia-smi（固定 ArgumentList，无 shell，5s 超时；不可用静默降级）。</summary>
public sealed class NvidiaSmiProvider : IHardwareMetricProvider
{
    private readonly string _executable;
    private readonly int _timeoutMs;
    public NvidiaSmiProvider(string executable = "nvidia-smi", int timeoutMs = 5000)
    {
        _executable = executable;
        _timeoutMs = timeoutMs;
    }
    public string Name => "nvidia-smi";
    public bool IsAvailable() => OperatingSystem.IsLinux() && (File.Exists("/proc/driver/nvidia/version") || File.Exists("/dev/nvidia0"));

    public async Task<IReadOnlyList<HardwareMetric>> CollectAsync(CancellationToken ct)
    {
        if (!OperatingSystem.IsLinux()) return [];
        try
        {
            using var process = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = _executable,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                },
            };
            process.StartInfo.ArgumentList.Add("--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu");
            process.StartInfo.ArgumentList.Add("--format=csv,noheader,nounits");
            if (!process.Start()) return [];
            var stdoutTask = process.StandardOutput.ReadToEndAsync(ct);
            var stderrTask = process.StandardError.ReadToEndAsync(ct);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(_timeoutMs);
            try
            {
                await process.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                try { process.Kill(entireProcessTree: true); } catch { }
                return [];
            }
            var output = await stdoutTask.ConfigureAwait(false);
            _ = await stderrTask.ConfigureAwait(false);
            return process.ExitCode == 0 ? ParseCsvOutput(output) : [];
        }
        catch { return []; }
    }

    public static IReadOnlyList<HardwareMetric> ParseCsvOutput(string? output)
    {
        var metrics = new List<HardwareMetric>();
        if (string.IsNullOrWhiteSpace(output)) return metrics;
        foreach (var rawLine in output.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var line = rawLine.Trim();
            if (line.Length == 0) continue;
            var cols = line.Split(',').Select(c => c.Trim()).ToArray();
            if (cols.Length < 6) continue;
            var index = cols[0];
            if (!Regex.IsMatch(index, "^[0-9]+$")) continue;
            var name = cols[1];
            var util = ParseNullable(cols[2]);
            var memUsed = ParseNullable(cols[3]);
            var memTotal = ParseNullable(cols[4]);
            var temp = ParseNullable(cols[5]);
            metrics.Add(new HardwareMetric
            {
                Id = $"gpu{index}",
                Kind = "gpu",
                Name = name.Length > 0 ? name : $"GPU {index}",
                Value = util,
                Used = memUsed,
                Total = memTotal,
                Unit = "%",
                Status = "ok",
                Source = "nvidia-smi",
                Detail = temp is { } t ? $"温度 {t:0.#}°C" : null,
            });
            if (temp is { } temperature)
            {
                metrics.Add(new HardwareMetric
                {
                    Id = $"gpu{index}:temperature",
                    Kind = "temperature",
                    Name = $"{(name.Length > 0 ? name : $"GPU {index}")} 温度",
                    Value = temperature,
                    Unit = "°C",
                    Status = "ok",
                    Source = "nvidia-smi",
                });
            }
        }
        return metrics;
    }

    private static double? ParseNullable(string value)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Contains("N/A", StringComparison.OrdinalIgnoreCase)) return null;
        return double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
    }
}

/// <summary>缓存装饰器：TTL 10s、失败负缓存 30s、单飞合并，GET 只读缓存不阻塞请求线程。</summary>
public sealed class CachedHardwareMetricProvider : IHardwareMetricProvider, IDisposable
{
    private readonly IReadOnlyList<IHardwareMetricProvider> _providers;
    private readonly TimeSpan _ttl;
    private readonly TimeSpan _negativeTtl;
    private readonly Func<DateTime> _now;
    private readonly object _sync = new();
    private IReadOnlyList<HardwareMetric> _cache = [];
    private DateTime _expiresAt = DateTime.MinValue;
    private Task<IReadOnlyList<HardwareMetric>>? _inflight;

    public CachedHardwareMetricProvider(
        IEnumerable<IHardwareMetricProvider> providers,
        TimeSpan? ttl = null,
        TimeSpan? negativeTtl = null,
        Func<DateTime>? now = null)
    {
        _providers = providers.ToArray();
        _ttl = ttl ?? TimeSpan.FromSeconds(10);
        _negativeTtl = negativeTtl ?? TimeSpan.FromSeconds(30);
        _now = now ?? (() => DateTime.UtcNow);
    }

    public string Name => "cached";
    public bool IsAvailable() => true;
    public bool Enabled { get; set; } = true;

    /// <summary>GET 热路径：立即返回上次缓存，过期时后台触发刷新，不阻塞调用线程。</summary>
    public IReadOnlyList<HardwareMetric> GetCached()
    {
        if (!Enabled) return [];
        lock (_sync)
        {
            if (_now() < _expiresAt) return _cache;
            if (_inflight is null)
            {
                _inflight = Task.Run(() => RefreshCoreAsync(CancellationToken.None));
                _ = _inflight.ContinueWith(_ => { lock (_sync) { _inflight = null; } }, TaskScheduler.Default);
            }
            return _cache;
        }
    }

    public Task<IReadOnlyList<HardwareMetric>> CollectAsync(CancellationToken ct)
    {
        if (!Enabled) return Task.FromResult<IReadOnlyList<HardwareMetric>>([]);
        lock (_sync)
        {
            if (_now() < _expiresAt) return Task.FromResult(_cache);
        }
        return GetOrStartRefresh(ct);
    }

    private Task<IReadOnlyList<HardwareMetric>> GetOrStartRefresh(CancellationToken ct)
    {
        Task<IReadOnlyList<HardwareMetric>> task;
        lock (_sync)
        {
            if (_now() < _expiresAt) return Task.FromResult(_cache);
            if (_inflight is not null) return _inflight.WaitAsync(ct);
            task = RefreshCoreAsync(CancellationToken.None);
            _inflight = task;
        }
        _ = task.ContinueWith(_ => { lock (_sync) { _inflight = null; } }, TaskScheduler.Default);
        return task.WaitAsync(ct);
    }

    private async Task<IReadOnlyList<HardwareMetric>> RefreshCoreAsync(CancellationToken ct)
    {
        var collected = new List<HardwareMetric>();
        foreach (var provider in _providers)
        {
            try
            {
                if (!provider.IsAvailable()) continue;
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeout.CancelAfter(TimeSpan.FromSeconds(5));
                var items = await provider.CollectAsync(timeout.Token).ConfigureAwait(false);
                collected.AddRange(items);
            }
            catch { /* 单个来源失败不影响其余来源 */ }
        }
        lock (_sync)
        {
            _cache = collected;
            _expiresAt = _now() + (collected.Count > 0 ? _ttl : _negativeTtl);
        }
        return collected;
    }

    public void Dispose() { }
}
