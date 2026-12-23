using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Text;
using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;
using LinuxWebTool.Contracts.Features.Terminal.Contracts;
namespace LinuxWebTool.Infrastructure.Features.Terminal.Platform;

/// <summary>
/// 会话级只读主机进程/网络探测：仅读取 procRoot 下 /proc，不执行用户命令、不做写操作。
/// 2s 超时 + 3s 缓存，仅返回进程名与连接元数据，不读取 env 或完整 cmdline。
/// </summary>
public sealed class TerminalSessionInspector
{
    private static readonly TimeSpan CacheTtl = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan CollectTimeout = TimeSpan.FromSeconds(2);
    private readonly ConcurrentDictionary<string, CacheEntry> _cache = new(StringComparer.Ordinal);
    private readonly object _sync = new();

    private sealed record CacheEntry(object Value, DateTime ExpiresAt);

    private static readonly Dictionary<string, string> TcpStates = new(StringComparer.OrdinalIgnoreCase)
    {
        ["01"] = "ESTABLISHED", ["02"] = "SYN_SENT", ["03"] = "SYN_RECV", ["04"] = "FIN_WAIT1",
        ["05"] = "FIN_WAIT2", ["06"] = "TIME_WAIT", ["07"] = "CLOSE", ["08"] = "CLOSE_WAIT",
        ["09"] = "LAST_ACK", ["0A"] = "LISTEN", ["0B"] = "CLOSING",
    };

    public async Task<TerminalProcessReport?> QueryProcessesAsync(
        string procRoot, string target, string? sort, string? query, int limit, CancellationToken ct)
    {
        if (!Directory.Exists(procRoot)) return null;
        var normalizedLimit = Math.Clamp(limit <= 0 ? 20 : limit, 1, 100);
        var raw = await GetOrCollectAsync("proc:" + procRoot, () => CollectProcesses(procRoot, ct), ct).ConfigureAwait(false)
            ?? [];
        if (raw.Count == 0) return new TerminalProcessReport(target, DateTime.Now, []);
        IEnumerable<ProcessStatus> filtered = raw;
        var kw = (query ?? "").Trim().ToLowerInvariant();
        if (kw.Length > 0)
            filtered = filtered.Where(p => p.Name.ToLowerInvariant().Contains(kw) || p.Pid.ToString(CultureInfo.InvariantCulture).Contains(kw));
        var ordered = string.Equals(sort, "mem", StringComparison.OrdinalIgnoreCase)
            ? filtered.OrderByDescending(p => p.MemBytes).ThenByDescending(p => p.CpuPercent)
            : filtered.OrderByDescending(p => p.CpuPercent).ThenByDescending(p => p.MemBytes);
        var items = ordered.Take(normalizedLimit).ToList();
        return new TerminalProcessReport(target, DateTime.Now, items);
    }

    public async Task<TerminalNetworkReport?> QueryNetworkAsync(
        string procRoot, string target, string? state, int limit, CancellationToken ct)
    {
        if (!Directory.Exists(procRoot)) return null;
        var normalizedLimit = Math.Clamp(limit <= 0 ? 50 : limit, 1, 200);
        var raw = await GetOrCollectAsync("net:" + procRoot, () => CollectConnections(procRoot, ct), ct).ConfigureAwait(false)
            ?? [];
        IEnumerable<TerminalNetworkConnection> filtered = raw;
        var stateFilter = (state ?? "").Trim();
        if (stateFilter.Length > 0)
        {
            var mapped = TcpStates.TryGetValue(stateFilter, out var byHex) ? byHex : stateFilter.ToUpperInvariant();
            filtered = filtered.Where(c => string.Equals(c.State, mapped, StringComparison.OrdinalIgnoreCase));
        }
        var items = filtered.Take(normalizedLimit).ToList();
        return new TerminalNetworkReport(target, DateTime.Now, items);
    }

    private async Task<T?> GetOrCollectAsync<T>(string key, Func<T> collect, CancellationToken ct) where T : class
    {
        lock (_sync)
        {
            if (_cache.TryGetValue(key, out var hit) && hit.ExpiresAt > DateTime.UtcNow && hit.Value is T cached)
                return cached;
        }
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(CollectTimeout);
        try
        {
            var result = await Task.Run(collect, timeoutCts.Token).ConfigureAwait(false);
            lock (_sync) { _cache[key] = new CacheEntry(result, DateTime.UtcNow + CacheTtl); }
            return result;
        }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    public static List<ProcessStatus> CollectProcesses(string procRoot, CancellationToken ct = default)
    {
        var results = new List<ProcessStatus>();
        double uptimeSeconds = 0;
        try
        {
            var uptimeText = File.ReadAllText(Path.Combine(procRoot, "uptime")).Trim().Split(' ')[0];
            double.TryParse(uptimeText, NumberStyles.Float, CultureInfo.InvariantCulture, out uptimeSeconds);
        }
        catch { /* 无 uptime 时退化为 0 */ }
        long memTotal = 0;
        try
        {
            var memInfo = File.ReadAllText(Path.Combine(procRoot, "meminfo"));
            foreach (var line in memInfo.Split('\n'))
            {
                if (!line.StartsWith("MemTotal:", StringComparison.Ordinal)) continue;
                var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length >= 2 && long.TryParse(parts[1], out var kb)) memTotal = kb * 1024;
                break;
            }
        }
        catch { }
        var pageSize = Environment.SystemPageSize;
        if (pageSize <= 0) pageSize = 4096;

        IEnumerable<string> dirs;
        try { dirs = Directory.EnumerateDirectories(procRoot).ToList(); }
        catch { return results; }
        foreach (var dir in dirs)
        {
            ct.ThrowIfCancellationRequested();
            var name = Path.GetFileName(dir);
            if (!int.TryParse(name, out var pid) || pid <= 0) continue;
            try
            {
                var stat = File.ReadAllText(Path.Combine(dir, "stat"));
                var closeParen = stat.LastIndexOf(')');
                var openParen = stat.IndexOf('(');
                if (closeParen <= openParen) continue;
                var comm = stat[(openParen + 1)..closeParen];
                var rest = stat[(closeParen + 1)..].Split(' ', StringSplitOptions.RemoveEmptyEntries);
                if (rest.Length < 22) continue;
                long utime = ParseLong(rest[11]);
                long stime = ParseLong(rest[12]);
                double startTicks = ParseDouble(rest[19]);
                long rssPages = ParseLong(rest[21]);
                double elapsed = uptimeSeconds - startTicks / 100.0;
                if (elapsed <= 0.01) elapsed = 1;
                var cpuPercent = Math.Clamp(100.0 * ((utime + stime) / 100.0) / elapsed, 0, 100 * Math.Max(1, Environment.ProcessorCount));
                var memBytes = rssPages * pageSize;
                var memPercent = memTotal > 0 ? Math.Clamp(100.0 * memBytes / memTotal, 0, 100) : 0;
                results.Add(new ProcessStatus
                {
                    Pid = pid,
                    Name = comm,
                    CpuPercent = Math.Round(cpuPercent, 1),
                    MemPercent = Math.Round(memPercent, 1),
                    MemBytes = memBytes,
                });
            }
            catch { /* 进程可能已退出 */ }
        }
        return results;
    }

    public static List<TerminalNetworkConnection> CollectConnections(string procRoot, CancellationToken ct = default)
    {
        var rawEntries = new List<(TerminalNetworkConnection Connection, string Inode)>();
        var netDir = Path.Combine(procRoot, "net");
        foreach (var (file, protocol, isV6) in new[] { ("tcp", "tcp", false), ("tcp6", "tcp6", true), ("udp", "udp", false), ("udp6", "udp6", true) })
        {
            ct.ThrowIfCancellationRequested();
            string[] lines;
            try { lines = File.ReadAllLines(Path.Combine(netDir, file)); }
            catch { continue; }
            foreach (var line in lines.Skip(1))
            {
                ct.ThrowIfCancellationRequested();
                var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length < 10) continue;
                if (!TryParseEndpoint(parts[1], isV6, out var localAddress, out var localPort)) continue;
                if (!TryParseEndpoint(parts[2], isV6, out var remoteAddress, out var remotePort)) continue;
                var stateHex = parts[3].ToUpperInvariant();
                var state = TcpStates.TryGetValue(stateHex, out var mapped) ? mapped : stateHex;
                rawEntries.Add((new TerminalNetworkConnection(
                    protocol, localAddress, localPort, remoteAddress, remotePort, state, 0, ""), parts[9]));
            }
        }
        if (rawEntries.Count == 0) return [];
        var inodes = new HashSet<string>(rawEntries.Select(e => e.Inode), StringComparer.Ordinal);
        var owners = MapSocketInodes(procRoot, inodes, ct);
        var results = new List<TerminalNetworkConnection>(rawEntries.Count);
        foreach (var (connection, inode) in rawEntries)
        {
            if (owners.TryGetValue(inode, out var owner))
                results.Add(connection with { Pid = owner.Pid, ProcessName = owner.Name });
            else
                results.Add(connection);
        }
        return results;
    }

    private static Dictionary<string, (int Pid, string Name)> MapSocketInodes(string procRoot, HashSet<string> inodes, CancellationToken ct)
    {
        var map = new Dictionary<string, (int Pid, string Name)>(StringComparer.Ordinal);
        IEnumerable<string> dirs;
        try { dirs = Directory.EnumerateDirectories(procRoot).ToList(); }
        catch { return map; }
        foreach (var dir in dirs)
        {
            ct.ThrowIfCancellationRequested();
            var pidText = Path.GetFileName(dir);
            if (!int.TryParse(pidText, out var pid) || pid <= 0) continue;
            string[] fds;
            try { fds = Directory.GetFiles(Path.Combine(dir, "fd")); }
            catch { continue; }
            string? comm = null;
            foreach (var fd in fds)
            {
                ct.ThrowIfCancellationRequested();
                string? target;
                try { target = new FileInfo(fd).LinkTarget; }
                catch { continue; }
                if (target is null || !target.StartsWith("socket:[", StringComparison.Ordinal) || !target.EndsWith("]", StringComparison.Ordinal)) continue;
                var inode = target[8..^1];
                if (!inodes.Contains(inode) || map.ContainsKey(inode)) continue;
                comm ??= ReadComm(dir);
                map[inode] = (pid, comm);
            }
        }
        return map;
    }

    private static string ReadComm(string procDir)
    {
        try
        {
            var stat = File.ReadAllText(Path.Combine(procDir, "stat"));
            var open = stat.IndexOf('(');
            var close = stat.LastIndexOf(')');
            return open >= 0 && close > open ? stat[(open + 1)..close] : "";
        }
        catch { return ""; }
    }

    private static bool TryParseEndpoint(string token, bool isV6, out string address, out int port)
    {
        address = "";
        port = 0;
        var colon = token.LastIndexOf(':');
        if (colon <= 0) return false;
        var hex = token[..colon];
        if (!int.TryParse(token[(colon + 1)..], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out port)) return false;
        try
        {
            if (!isV6)
            {
                if (hex.Length != 8) return false;
                var bytes = new byte[4];
                for (var i = 0; i < 4; i++)
                    bytes[i] = byte.Parse(hex.Substring((3 - i) * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
                address = new IPAddress(bytes).ToString();
                return true;
            }
            if (hex.Length != 32) return false;
            var v6 = new byte[16];
            for (var word = 0; word < 4; word++)
            {
                for (var b = 0; b < 4; b++)
                    v6[word * 4 + b] = byte.Parse(hex.Substring(word * 8 + (3 - b) * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            }
            address = new IPAddress(v6).ToString();
            return true;
        }
        catch { return false; }
    }

    private static long ParseLong(string value) => long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var r) ? r : 0;
    private static double ParseDouble(string value) => double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var r) ? r : 0;
}
