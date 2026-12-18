using System.Globalization;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

public sealed partial class HostOpsAdapter
{
    private const int MaxOpenFiles = 64;

    /// <summary>
    /// 规范化信号名；仅允许 SIGTERM / SIGKILL / SIGHUP。
    /// </summary>
    public static string? NormalizeSignal(string? signal)
    {
        var raw = (signal ?? "").Trim().ToUpperInvariant();
        if (raw.StartsWith("SIG", StringComparison.Ordinal)) raw = raw[3..];
        return raw switch
        {
            "TERM" => "SIGTERM",
            "KILL" => "SIGKILL",
            "HUP" => "SIGHUP",
            _ => null
        };
    }

    public static bool IsAllowedSignal(string? signal) => NormalizeSignal(signal) != null;

    /// <summary>
    /// 进程防自杀黑名单：拦截 PID &lt;= 1、LWT 自身进程 PID 与内核线程。
    /// </summary>
    public static (bool Allowed, string Reason) CheckProcessSignalAllowed(int pid, int selfPid, bool isKernelThread = false)
    {
        if (pid <= 1)
        {
            return (false, "禁止向 PID <= 1 的进程发送信号");
        }
        if (pid == selfPid)
        {
            return (false, "禁止向 LWT 自身进程发送信号");
        }
        if (isKernelThread)
        {
            return (false, "禁止向内核线程发送信号");
        }
        return (true, "");
    }

    public async Task<ProcessDetail?> GetProcessDetailAsync(int pid, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (pid <= 0 || !OperatingSystem.IsLinux()) return null;

        var statusText = await TryReadHostTextAsync($"/proc/{pid}/status", cancellationToken, scope);
        if (statusText == null) return null;

        var status = ParseProcStatus(statusText);
        var cmdline = await ReadCmdlineAsync(pid, cancellationToken, scope);
        var cwd = ReadLinkTarget(ResolveHostPath($"/proc/{pid}/cwd", scope));
        var exe = ReadLinkTarget(ResolveHostPath($"/proc/{pid}/exe", scope));
        var ppid = ParseInt(status, "PPid");
        var isKernel = pid == 2 || (ppid <= 2 && string.IsNullOrEmpty(cmdline) && string.IsNullOrEmpty(exe));
        var guard = CheckProcessSignalAllowed(pid, Environment.ProcessId, isKernel);
        var uidText = GetStatusValue(status, "Uid");
        var userName = await ResolveUserNameAsync(uidText, cancellationToken, scope);
        var openFiles = await ReadOpenFilesAsync(pid, cancellationToken, scope);

        return new ProcessDetail
        {
            Pid = pid,
            ParentPid = ppid,
            Name = GetStatusValue(status, "Name"),
            State = GetStatusValue(status, "State"),
            CommandLine = cmdline,
            Cwd = cwd,
            Exe = exe,
            User = userName,
            RssBytes = ParseLong(status, "VmRSS") * 1024,
            VmSizeBytes = ParseLong(status, "VmSize") * 1024,
            OpenFiles = openFiles,
            Protected = !guard.Allowed,
            ProtectionReason = guard.Reason,
            IsKernelThread = isKernel,
            EffectiveScope = scope
        };
    }

    public async Task<ServiceActionResult> SignalProcessAsync(int pid, ProcessSignalRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var signal = NormalizeSignal(request?.Signal);
        if (signal == null)
        {
            return WithScope(Fail("不支持的信号，仅允许 SIGTERM / SIGKILL / SIGHUP"), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境发送进程信号"), scope);
        }

        var statusText = await TryReadHostTextAsync($"/proc/{pid}/status", cancellationToken, scope);
        var cmdline = await ReadCmdlineAsync(pid, cancellationToken, scope);
        var exe = ReadLinkTarget(ResolveHostPath($"/proc/{pid}/exe", scope));
        var ppid = statusText != null ? ParseInt(ParseProcStatus(statusText), "PPid") : 0;
        var isKernel = pid == 2 || (statusText != null && ppid <= 2 && string.IsNullOrEmpty(cmdline) && string.IsNullOrEmpty(exe));
        var guard = CheckProcessSignalAllowed(pid, Environment.ProcessId, isKernel);
        if (!guard.Allowed)
        {
            return WithScope(Fail(guard.Reason), scope);
        }

        var res = await ExecuteHostCommandAsync($"kill -s {signal} -- {pid}", 6, cancellationToken, scope);
        if (res.ExitCode != 0)
        {
            return WithScope(Fail($"向 PID {pid} 发送 {signal} 失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
        }
        return WithScope(Ok($"已向进程 {pid} 发送 {signal}"), scope);
    }

    public async Task<ServiceActionResult> ReniceProcessAsync(int pid, ProcessReniceRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var nice = request?.Nice ?? 0;
        if (nice < -20 || nice > 19)
        {
            return WithScope(Fail("nice 值必须在 -20 ~ 19 范围内"), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境调整进程优先级"), scope);
        }
        var guard = CheckProcessSignalAllowed(pid, Environment.ProcessId, isKernelThread: false);
        if (!guard.Allowed)
        {
            return WithScope(Fail(guard.Reason), scope);
        }

        var res = await ExecuteHostCommandAsync($"renice -n {nice} -p {pid}", 6, cancellationToken, scope);
        if (res.ExitCode != 0)
        {
            return WithScope(Fail($"调整 PID {pid} 优先级失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
        }
        return WithScope(Ok($"进程 {pid} 优先级已调整为 {nice}"), scope);
    }

    private static Dictionary<string, string> ParseProcStatus(string content)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var line in content.Split('\n'))
        {
            var colon = line.IndexOf(':');
            if (colon <= 0) continue;
            var key = line[..colon].Trim();
            var value = line[(colon + 1)..].Trim();
            if (key.Length > 0) map[key] = value;
        }
        return map;
    }

    private static string GetStatusValue(Dictionary<string, string> status, string key)
        => status.TryGetValue(key, out var value) ? value : "";

    private static int ParseInt(Dictionary<string, string> status, string key)
        => int.TryParse(GetStatusValue(status, key), out var v) ? v : 0;

    private static long ParseLong(Dictionary<string, string> status, string key)
        => long.TryParse(GetStatusValue(status, key), NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) ? v : 0;

    private static async Task<string> ReadCmdlineAsync(int pid, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        if (!OperatingSystem.IsLinux()) return "";
        try
        {
            var path = ResolveHostPath($"/proc/{pid}/cmdline", scope);
            if (!File.Exists(path)) return "";
            var bytes = await File.ReadAllBytesAsync(path, cancellationToken);
            if (bytes.Length == 0) return "";
            return System.Text.Encoding.UTF8.GetString(bytes).Replace('\0', ' ').Trim();
        }
        catch
        {
            return "";
        }
    }

    private static string ReadLinkTarget(string path)
    {
        try
        {
            var info = new FileInfo(path);
            var target = info.LinkTarget;
            return target ?? "";
        }
        catch
        {
            return "";
        }
    }

    private async Task<string> ResolveUserNameAsync(string uidLine, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var uid = (uidLine ?? "").Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
        if (uid.Length == 0) return "";
        var passwd = await TryReadHostTextAsync("/etc/passwd", cancellationToken, scope) ?? "";
        foreach (var line in passwd.Split('\n'))
        {
            var parts = line.Trim().Split(':');
            if (parts.Length >= 3 && parts[2] == uid) return parts[0];
        }
        return uid;
    }

    private async Task<IReadOnlyList<ProcessOpenFile>> ReadOpenFilesAsync(int pid, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var result = new List<ProcessOpenFile>();
        if (!OperatingSystem.IsLinux()) return result;
        try
        {
            var dir = ResolveHostPath($"/proc/{pid}/fd", scope);
            if (!Directory.Exists(dir)) return result;
            var entries = Directory.EnumerateFileSystemEntries(dir)
                .Select(p => (Path: p, Name: Path.GetFileName(p)))
                .Where(x => int.TryParse(x.Name, out _))
                .OrderBy(x => int.Parse(x.Name))
                .Take(MaxOpenFiles);
            foreach (var entry in entries)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var target = ReadLinkTarget(entry.Path);
                if (target.Length == 0) continue;
                var type = target.StartsWith("socket:[", StringComparison.Ordinal) ? "socket"
                    : target.StartsWith("pipe:[", StringComparison.Ordinal) ? "pipe"
                    : target.StartsWith("anon_inode:", StringComparison.Ordinal) ? "anon_inode"
                    : "file";
                result.Add(new ProcessOpenFile
                {
                    Fd = int.Parse(entry.Name),
                    Target = target,
                    Type = type
                });
            }
        }
        catch
        {
        }
        return result;
    }
}
