using System.Globalization;
using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Metrics;

public sealed record RemoteHostMetricsParseResult(
    IReadOnlyList<HardwareMetric> Metrics,
    IReadOnlyList<string> Warnings,
    bool Partial,
    string? ErrorCode = null);

/// <summary>纯函数解析器：将固定脚本输出解析为统一的 HardwareMetric 列表。</summary>
public static class RemoteHostMetricsParser
{
    private static readonly HashSet<string> PseudoFileSystems = new(StringComparer.OrdinalIgnoreCase)
    {
        "tmpfs", "devtmpfs", "squashfs", "overlay", "proc", "sysfs", "cgroup", "cgroup2",
        "devpts", "mqueue", "debugfs", "tracefs", "securityfs", "pstore", "efivarfs",
        "fusectl", "configfs", "hugetlbfs", "bpf", "autofs", "nsfs", "ramfs"
    };

    public static RemoteHostMetricsParseResult Parse(string? output)
    {
        var metrics = new List<HardwareMetric>();
        var warnings = new List<string>();
        if (string.IsNullOrWhiteSpace(output))
        {
            return new RemoteHostMetricsParseResult(metrics, ["empty_output"], true, "collect_failed");
        }

        // 先提取脚本显式输出的分段警告标记 @@WARN:<section>:<reason>@@
        foreach (var raw in output.Replace("\r", string.Empty).Split('\n'))
        {
            var line = raw.Trim();
            if (!line.StartsWith("@@WARN:", StringComparison.Ordinal)) continue;
            var payload = line.EndsWith("@@", StringComparison.Ordinal) ? line[7..^2] : line[7..];
            var parts = payload.Split(':', 2, StringSplitOptions.TrimEntries);
            if (parts.Length == 2 && parts[0].Length > 0 && parts[1].Length > 0)
            {
                warnings.Add($"{parts[0]}_{parts[1]}");
            }
            else if (payload.Length > 0)
            {
                warnings.Add(payload);
            }
        }

        var sections = SplitSections(output);
        var partial = false;

        ParseCpu(sections, metrics, warnings, ref partial);
        ParseMemory(sections, metrics, warnings, ref partial);
        ParseLoadAndUptime(sections, metrics, warnings, ref partial);
        ParseDisk(sections, metrics, warnings, ref partial);
        ParseNetwork(sections, metrics, warnings, ref partial);
        ParseTemperatures(sections, metrics, warnings, ref partial);
        ParseGpu(sections, metrics, warnings, ref partial);

        warnings = warnings.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (warnings.Count > 0) partial = true;
        return new RemoteHostMetricsParseResult(metrics, warnings, partial);
    }

    private static Dictionary<string, List<string>> SplitSections(string output)
    {
        var map = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        var current = "";
        foreach (var raw in output.Replace("\r", string.Empty).Split('\n'))
        {
            var line = raw.Trim();
            if (line.StartsWith("@@SECTION:", StringComparison.Ordinal) && line.EndsWith("@@", StringComparison.Ordinal))
            {
                current = line[10..^2];
                if (!map.ContainsKey(current)) map[current] = [];
                continue;
            }
            if (line.StartsWith("@@WARN:", StringComparison.Ordinal))
            {
                continue;
            }
            if (current.Length > 0) map[current].Add(raw);
        }
        return map;
    }

    private static IEnumerable<string> Lines(Dictionary<string, List<string>> sections, string name)
        => sections.TryGetValue(name, out var list) ? list : Enumerable.Empty<string>();

    private static void ParseCpu(Dictionary<string, List<string>> sections, List<HardwareMetric> metrics, List<string> warnings, ref bool partial)
    {
        var lines = Lines(sections, "cpu").ToList();
        long total1 = 0, idle1 = 0, total2 = 0, idle2 = 0;
        var cores = 1;
        foreach (var raw in lines)
        {
            var line = raw.Trim();
            if (line.StartsWith("first ", StringComparison.Ordinal) && TryPair(line[6..], out total1, out idle1)) continue;
            if (line.StartsWith("second ", StringComparison.Ordinal) && TryPair(line[7..], out total2, out idle2)) continue;
            if (line.StartsWith("cores:", StringComparison.Ordinal) && int.TryParse(line[6..].Trim(), out var c)) cores = Math.Max(1, c);
        }
        var deltaTotal = total2 - total1;
        var deltaIdle = idle2 - idle1;
        if (deltaTotal > 0 && deltaIdle >= 0)
        {
            var usage = Math.Clamp((1.0 - (double)deltaIdle / deltaTotal) * 100.0, 0, 100);
            metrics.Add(new HardwareMetric
            {
                Id = "cpu", Kind = "cpu", Name = "CPU", Value = Math.Round(usage, 1),
                Total = cores, Unit = "%", Status = "ok", Source = "ssh-proc",
                Detail = Invariant($"cores={cores}")
            });
        }
        else
        {
            warnings.Add("cpu_unavailable");
        }
    }

    private static bool TryPair(string text, out long total, out long idle)
    {
        total = 0; idle = 0;
        var parts = text.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        return parts.Length >= 2 && long.TryParse(parts[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out total)
            && long.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out idle);
    }

    private static void ParseMemory(Dictionary<string, List<string>> sections, List<HardwareMetric> metrics, List<string> warnings, ref bool partial)
    {
        double totalKb = 0, availableKb = 0, freeKb = 0, buffersKb = 0, cachedKb = 0;
        foreach (var raw in Lines(sections, "meminfo"))
        {
            var parts = raw.Split(':', 2, StringSplitOptions.TrimEntries);
            if (parts.Length != 2) continue;
            var valueText = parts[1].Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault();
            if (!double.TryParse(valueText, NumberStyles.Float, CultureInfo.InvariantCulture, out var kb)) continue;
            if (parts[0].Equals("MemTotal", StringComparison.OrdinalIgnoreCase)) totalKb = kb;
            else if (parts[0].Equals("MemAvailable", StringComparison.OrdinalIgnoreCase)) availableKb = kb;
            else if (parts[0].Equals("MemFree", StringComparison.OrdinalIgnoreCase)) freeKb = kb;
            else if (parts[0].Equals("Buffers", StringComparison.OrdinalIgnoreCase)) buffersKb = kb;
            else if (parts[0].Equals("Cached", StringComparison.OrdinalIgnoreCase)) cachedKb = kb;
        }
        if (totalKb <= 0)
        {
            warnings.Add("memory_unavailable");
            return;
        }
        // Android/旧内核可能缺少 MemAvailable，回落 MemFree+Buffers+Cached
        if (availableKb <= 0) availableKb = freeKb + buffersKb + cachedKb;
        if (availableKb <= 0) availableKb = 0;
        var total = totalKb * 1024;
        var used = Math.Max(0, total - availableKb * 1024);
        var percent = total > 0 ? Math.Round(used / total * 100, 1) : 0;
        metrics.Add(new HardwareMetric
        {
            Id = "memory", Kind = "memory", Name = "内存", Value = percent,
            Total = total, Used = used, Unit = "%", Status = "ok", Source = "ssh-proc"
        });
    }

    private static void ParseLoadAndUptime(Dictionary<string, List<string>> sections, List<HardwareMetric> metrics, List<string> warnings, ref bool partial)
    {
        var loadLine = Lines(sections, "loadavg").Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0);
        if (loadLine != null)
        {
            var parts = loadLine.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length >= 3 && double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out var load1))
            {
                metrics.Add(new HardwareMetric
                {
                    Id = "load", Kind = "load", Name = "系统负载", Value = load1, Unit = "",
                    Status = "ok", Source = "ssh-proc", Detail = string.Join(' ', parts.Take(3))
                });
            }
        }
        else warnings.Add("load_unavailable");

        var uptimeLine = Lines(sections, "uptime").Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0);
        if (uptimeLine != null && double.TryParse(uptimeLine.Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault(), NumberStyles.Float, CultureInfo.InvariantCulture, out var secs))
        {
            var osLines = Lines(sections, "os").Select(l => l.Trim()).Where(l => l.Length > 0).ToList();
            var detail = osLines.Count > 0 ? osLines[0] : "";
            var osName = osLines.Count > 1 ? osLines[1] : "";
            metrics.Add(new HardwareMetric
            {
                Id = "uptime", Kind = "uptime", Name = "运行时长", Value = Math.Max(0, secs), Unit = "s",
                Status = "ok", Source = "ssh-proc", Detail = string.IsNullOrEmpty(osName) ? detail : $"{detail}|{osName}"
            });
        }
    }

    private static void ParseDisk(Dictionary<string, List<string>> sections, List<HardwareMetric> metrics, List<string> warnings, ref bool partial)
    {
        var any = false;
        foreach (var raw in Lines(sections, "disk"))
        {
            var line = raw.Trim();
            if (line.Length == 0 || line.StartsWith("Filesystem", StringComparison.OrdinalIgnoreCase)) continue;
            var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 6) continue;
            var fs = parts[0];
            if (PseudoFileSystems.Contains(fs)) continue;
            if (!double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out var totalKb)) continue;
            if (!double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out var usedKb)) continue;
            var mount = parts.Length > 6 ? string.Join(' ', parts.Skip(5)) : parts[5];
            var percent = totalKb > 0 ? Math.Round(usedKb / totalKb * 100, 1) : 0;
            metrics.Add(new HardwareMetric
            {
                Id = $"disk:{mount}", Kind = "disk", Name = mount, Value = percent,
                Total = totalKb * 1024, Used = usedKb * 1024, Unit = "%", Status = "ok",
                Source = "ssh-df", Detail = fs
            });
            any = true;
        }
        if (!any) warnings.Add("disk_unavailable");
    }

    private static void ParseNetwork(Dictionary<string, List<string>> sections, List<HardwareMetric> metrics, List<string> warnings, ref bool partial)
    {
        var any = false;
        foreach (var raw in Lines(sections, "net"))
        {
            var line = raw.Trim();
            var colon = line.IndexOf(':');
            if (colon < 0) continue;
            var iface = line[..colon].Trim();
            if (iface.Length == 0 || iface == "lo" || iface == "Inter-|" || iface.StartsWith("face", StringComparison.OrdinalIgnoreCase)) continue;
            var parts = line[(colon + 1)..].Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 10) continue;
            if (!double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out var rx)) continue;
            if (!double.TryParse(parts[8], NumberStyles.Float, CultureInfo.InvariantCulture, out var tx)) continue;
            metrics.Add(new HardwareMetric
            {
                Id = $"net:{iface}", Kind = "network", Name = iface, Value = rx, Used = tx,
                Unit = "B", Status = "ok", Source = "ssh-proc",
                Detail = Invariant($"rxBytes={rx:0};txBytes={tx:0}")
            });
            any = true;
        }
        if (!any) warnings.Add("network_unavailable");
    }

    private static void ParseTemperatures(Dictionary<string, List<string>> sections, List<HardwareMetric> metrics, List<string> warnings, ref bool partial)
    {
        foreach (var raw in Lines(sections, "temp"))
        {
            var parts = raw.Trim().Split('|');
            if (parts.Length < 2) continue;
            if (!double.TryParse(parts[1].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var milli)) continue;
            var value = Math.Round(milli / 1000.0, 1);
            if (value is < -50 or > 200) continue;
            var type = string.IsNullOrWhiteSpace(parts[0]) ? "thermal" : parts[0].Trim();
            metrics.Add(new HardwareMetric
            {
                Id = $"thermal:{type}", Kind = "temperature", Name = type, Value = value,
                Unit = "°C", Status = "ok", Source = "thermal"
            });
        }
        foreach (var raw in Lines(sections, "hwmon"))
        {
            var parts = raw.Trim().Split('|');
            if (parts.Length < 4) continue;
            var kindTag = parts[0].Trim().ToLowerInvariant();
            var chip = parts[1].Trim();
            var label = parts[2].Trim();
            if (!double.TryParse(parts[3].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var rawVal)) continue;
            if (kindTag == "temp")
            {
                var value = Math.Round(rawVal / 1000.0, 1);
                if (value is < -50 or > 200) continue;
                metrics.Add(new HardwareMetric
                {
                    Id = $"hwmon:{chip}:{label}", Kind = "temperature", Name = $"{chip} {label}", Value = value,
                    Unit = "°C", Status = "ok", Source = "hwmon"
                });
            }
            else if (kindTag == "fan")
            {
                metrics.Add(new HardwareMetric
                {
                    Id = $"hwmon:{chip}:{label}", Kind = "fan", Name = $"{chip} {label}", Value = rawVal,
                    Unit = "RPM", Status = "ok", Source = "hwmon"
                });
            }
        }
    }

    private static void ParseGpu(Dictionary<string, List<string>> sections, List<HardwareMetric> metrics, List<string> warnings, ref bool partial)
    {
        foreach (var raw in Lines(sections, "gpu"))
        {
            var line = raw.Trim();
            if (line.Length == 0) continue;
            var parts = line.Split(',', StringSplitOptions.TrimEntries);
            if (parts.Length < 6) continue;
            if (!double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out var util)) continue;
            double.TryParse(parts[3], NumberStyles.Float, CultureInfo.InvariantCulture, out var memUsed);
            double.TryParse(parts[4], NumberStyles.Float, CultureInfo.InvariantCulture, out var memTotal);
            double.TryParse(parts[5], NumberStyles.Float, CultureInfo.InvariantCulture, out var temp);
            metrics.Add(new HardwareMetric
            {
                Id = $"gpu{parts[0]}", Kind = "gpu", Name = parts[1], Value = util,
                Used = memUsed, Total = memTotal, Unit = "%", Status = "ok", Source = "nvidia-smi",
                Detail = Invariant($"temperature={temp:0}")
            });
        }
    }

    private static string Invariant(FormattableString value) => FormattableString.Invariant(value);
}
