using System.Globalization;
using System.Text;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using Microsoft.Extensions.Logging;
using Renci.SshNet;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;

/// <summary>
/// 基于 SSH Exec 命令行通道的 POSIX 兼容远程文件系统实现（SFTP 降级备用引擎）
/// 不硬编码 /bin/sh：优先探测 PATH 中的 sh（兼容 Termux $PREFIX/bin 与 /system/bin/sh），
/// 列目录优先 GNU find -printf，不支持时回退 POSIX ls -la，并显式透出权限/工具错误。
/// </summary>
public sealed class SshExecRemoteFileSystem : IRemoteFileSystem
{
    public static readonly IReadOnlyList<string> ShellCandidates = ["sh", "/system/bin/sh", "/bin/sh", "bash"];

    private readonly SshClient _client;
    private readonly bool _ownsClient;
    private readonly ILogger? _logger;
    private string? _workingDirectory;
    private string? _resolvedShell;
    private bool _shellProbed;
    private bool _disposed;

    public SshExecRemoteFileSystem(SshClient client, bool ownsClient = false, ILogger? logger = null)
    {
        _client = client;
        _ownsClient = ownsClient;
        _logger = logger;
    }

    public RemoteFileSystemDiagnostics Diagnostics =>
        new("exec", false, null, Array.Empty<string>());

    public string WorkingDirectory
    {
        get
        {
            if (_workingDirectory != null) return _workingDirectory;
            try
            {
                var res = ExecuteRawCommand("pwd 2>/dev/null || printf '%s' \"$HOME\"");
                _workingDirectory = string.IsNullOrWhiteSpace(res) ? "/" : res.Trim();
            }
            catch
            {
                _workingDirectory = "/";
            }
            return _workingDirectory;
        }
    }

    public static string BuildShellProbeCommand() =>
        "for c in " + string.Join(' ', ShellCandidates) + "; do " +
        "if command -v \"$c\" >/dev/null 2>&1; then command -v \"$c\"; exit 0; fi; done; exit 1";

    public static string? ParseShellProbeOutput(string? output)
    {
        if (string.IsNullOrWhiteSpace(output)) return null;
        foreach (var raw in output.Replace("\r", string.Empty).Split('\n'))
        {
            var line = AnsiOutputSanitizer.Sanitize(raw).Trim();
            if (line.Length == 0) continue;
            if (line.StartsWith("ERR:", StringComparison.OrdinalIgnoreCase)) return null;
            return line;
        }
        return null;
    }

    private string? ResolveShell()
    {
        if (_shellProbed) return _resolvedShell;
        _shellProbed = true;
        try
        {
            using var cmd = _client.CreateCommand(BuildShellProbeCommand());
            cmd.CommandTimeout = TimeSpan.FromSeconds(5);
            var output = cmd.Execute();
            if (cmd.ExitStatus == 0)
            {
                _resolvedShell = ParseShellProbeOutput(output);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogDebug(ex, "SSH Exec shell 探测失败，将直接交由远端登录 Shell 执行脚本");
            _resolvedShell = null;
        }
        return _resolvedShell;
    }

    private SshCommand CreateScriptCommand(string script)
    {
        var shell = ResolveShell();
        var command = string.IsNullOrEmpty(shell)
            ? script
            : $"{EscapeBashArg(shell)} -c '{EscapeSingleQuoteScript(script)}'";
        return _client.CreateCommand(command);
    }

    private sealed record CommandResult(string Output, string Error, int ExitCode)
    {
        public string Combined => Output + "\n" + Error;
    }

    private CommandResult RunScript(string script, TimeSpan timeout)
    {
        using var cmd = CreateScriptCommand(script);
        cmd.CommandTimeout = timeout;
        var output = cmd.Execute() ?? string.Empty;
        var error = cmd.Error ?? string.Empty;
        return new CommandResult(
            AnsiOutputSanitizer.Sanitize(output),
            AnsiOutputSanitizer.Sanitize(error),
            cmd.ExitStatus ?? -1);
    }

    private static bool IsPermissionText(string text) =>
        text.Contains("Permission denied", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("Operation not permitted", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("Access denied", StringComparison.OrdinalIgnoreCase);

    private static string SummarizeError(CommandResult result)
    {
        var text = string.IsNullOrWhiteSpace(result.Error) ? result.Output : result.Error;
        text = text.Replace("ERR:NOT_FOUND", string.Empty)
                   .Replace("ERR:NOT_DIR", string.Empty)
                   .Replace("ERR:PERMISSION_DENIED", string.Empty)
                   .Replace("ERR:LIST_FAILED", string.Empty)
                   .Replace("ERR:OP_FAILED", string.Empty)
                   .Replace("ERR:READ_FAILED", string.Empty)
                   .Replace("ERR:WRITE_FAILED", string.Empty)
                   .Replace("ERR:TOOL_MISSING", string.Empty)
                   .Replace("ERR:LS_MISSING", string.Empty)
                   .Trim();
        if (text.Length > 300) text = text[..300];
        return text.Length > 0 ? text : $"退出码 {result.ExitCode}";
    }

    private static void ThrowIfFailed(CommandResult result, string operation, string? path = null)
    {
        var combined = result.Combined;
        if (combined.Contains("ERR:NOT_FOUND", StringComparison.Ordinal))
            throw new DirectoryNotFoundException($"远程路径不存在: {path ?? "(unknown)"}");
        if (combined.Contains("ERR:NOT_DIR", StringComparison.Ordinal))
            throw new IOException($"远程路径不是目录: {path ?? "(unknown)"}");
        if (combined.Contains("ERR:PERMISSION_DENIED", StringComparison.Ordinal))
            throw new RemoteFilePermissionDeniedException($"权限不足，无法{operation}: {path ?? "(unknown)"}");
        if (result.ExitCode != 0)
        {
            if (IsPermissionText(combined))
                throw new RemoteFilePermissionDeniedException($"权限不足，无法{operation}: {path ?? "(unknown)"}");
            if (combined.Contains("ERR:TOOL_MISSING", StringComparison.Ordinal) ||
                combined.Contains("ERR:LS_MISSING", StringComparison.Ordinal))
                throw new InvalidOperationException($"远端缺少必要命令，无法{operation}: {SummarizeError(result)}");
            throw new InvalidOperationException($"{operation}失败: {SummarizeError(result)}");
        }
    }

    public async Task<IReadOnlyList<RemoteFileEntry>> ListDirectoryAsync(string path, CancellationToken cancellationToken = default)
    {
        var targetPath = string.IsNullOrWhiteSpace(path) ? "/" : path.Trim();

        return await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();

            var safePath = EscapeBashArg(targetPath);
            var script = @"P=" + safePath + @"
[ -z ""$P"" ] && P=""/""
if [ ! -e ""$P"" ]; then
  echo ""ERR:NOT_FOUND""
  exit 1
fi
if [ ! -d ""$P"" ]; then
  echo ""ERR:NOT_DIR""
  exit 2
fi
if command -v find >/dev/null 2>&1; then
  OUT=$(LC_ALL=C find ""$P"" -maxdepth 1 -mindepth 1 -printf ""%y|%s|%T@|%m|%f\n"" 2>/dev/null)
  RC=$?
  if [ $RC -eq 0 ]; then
    if [ -n ""$OUT"" ]; then printf '%s\n' ""$OUT""; fi
    exit 0
  fi
fi
if command -v ls >/dev/null 2>&1; then
  OUT=$(LC_ALL=C ls -la ""$P"" 2>&1)
  RC=$?
  if [ $RC -ne 0 ]; then
    case ""$OUT"" in
      *ermission\ denied*|*Permission\ denied*|*not\ permitted*|*Access\ denied*) echo ""ERR:PERMISSION_DENIED""; exit 3;;
    esac
    echo ""ERR:LIST_FAILED""
    exit 4
  fi
  printf '@@LS@@\n%s\n' ""$OUT""
  exit 0
fi
echo ""ERR:LS_MISSING""
exit 5
";

            var result = RunScript(script, TimeSpan.FromSeconds(15));
            ThrowIfFailed(result, "列目录", targetPath);
            if (result.Combined.Contains("ERR:NOT_FOUND", StringComparison.Ordinal))
                throw new DirectoryNotFoundException($"远程目录不存在: {targetPath}");
            if (result.Combined.Contains("ERR:PERMISSION_DENIED", StringComparison.Ordinal))
                throw new RemoteFilePermissionDeniedException($"权限不足，无法列目录: {targetPath}");

            var output = result.Output;
            var lsMarker = output.IndexOf("@@LS@@", StringComparison.Ordinal);
            if (lsMarker >= 0)
            {
                var listing = output[(lsMarker + "@@LS@@".Length)..].TrimStart('\r', '\n');
                return (IReadOnlyList<RemoteFileEntry>)ParseLsOutput(listing, targetPath);
            }

            return (IReadOnlyList<RemoteFileEntry>)ParseDirectoryOutput(output, targetPath);
        }, cancellationToken);
    }

    public static List<RemoteFileEntry> ParseDirectoryOutput(string output, string basePath)
    {
        var cleanOutput = AnsiOutputSanitizer.Sanitize(output);
        var entries = new List<RemoteFileEntry>();
        var lines = cleanOutput.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries);

        foreach (var line in lines)
        {
            var trimmed = line.Trim();
            if (string.IsNullOrWhiteSpace(trimmed)) continue;
            if (trimmed.StartsWith("ERR:", StringComparison.OrdinalIgnoreCase)) continue;
            if (trimmed.StartsWith("@@LS@@", StringComparison.Ordinal)) continue;

            var parts = trimmed.Split('|');
            if (parts.Length < 5) continue;

            var typeIndicator = parts[0].Trim();
            var sizeStr = parts[1].Trim();
            var timeStr = parts[2].Trim();
            var permStr = parts[3].Trim();
            var name = string.Join('|', parts.Skip(4)).Trim();

            if (name is "." or ".." or "") continue;

            // 如果 name 是全路径，提取 basename
            if (name.Contains('/'))
            {
                name = name.Split('/', StringSplitOptions.RemoveEmptyEntries).LastOrDefault() ?? name;
            }

            var isDir = typeIndicator.Equals("d", StringComparison.OrdinalIgnoreCase) ||
                        typeIndicator.Contains("directory", StringComparison.OrdinalIgnoreCase);

            long.TryParse(sizeStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var size);

            DateTimeOffset? lastModified = null;
            if (double.TryParse(timeStr, NumberStyles.Float, CultureInfo.InvariantCulture, out var epochSec))
            {
                try
                {
                    lastModified = DateTimeOffset.FromUnixTimeSeconds((long)epochSec);
                }
                catch { }
            }

            var formattedPerms = FormatPermissions(typeIndicator, permStr);
            var fullPath = basePath.EndsWith('/') ? $"{basePath}{name}" : $"{basePath}/{name}";

            entries.Add(new RemoteFileEntry(
                Name: name,
                Path: fullPath,
                Size: size,
                IsDirectory: isDir,
                LastModified: lastModified,
                Permissions: formattedPerms
            ));
        }

        // 统一排序：目录优先，名称字母序
        return entries
            .OrderByDescending(e => e.IsDirectory)
            .ThenBy(e => e.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    /// <summary>解析 POSIX/GNU/BusyBox/Toybox/BSD 通用 ls -la 输出。</summary>
    public static List<RemoteFileEntry> ParseLsOutput(string output, string basePath)
    {
        var cleanOutput = AnsiOutputSanitizer.Sanitize(output);
        var entries = new List<RemoteFileEntry>();
        foreach (var raw in cleanOutput.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries))
        {
            var trimmed = raw.Trim();
            if (trimmed.Length == 0) continue;
            if (trimmed.StartsWith("total ", StringComparison.OrdinalIgnoreCase)) continue;
            if (trimmed.StartsWith("@@LS@@", StringComparison.Ordinal)) continue;
            if (trimmed.StartsWith("ERR:", StringComparison.OrdinalIgnoreCase)) continue;

            var tokens = trimmed.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length < 8) continue;

            var perms = tokens[0];
            if (perms.Length < 10) continue;
            var typeChar = perms[0];
            if (typeChar is not ('d' or '-' or 'l' or 'b' or 'c' or 'p' or 's')) continue;

            // GNU 默认日期为 3 列 (Dec 23 12:00)；ISO 日期为 2 列 (2026-12-23 12:00)
            var isIsoDate = tokens[5].Length == 10 && tokens[5].Count(ch => ch == '-') == 2;
            var nameStart = isIsoDate ? 7 : 8;
            if (tokens.Length <= nameStart) continue;

            var name = string.Join(' ', tokens.Skip(nameStart)).Trim();
            if (name is "." or ".." || name.Length == 0) continue;

            var arrow = name.IndexOf(" -> ", StringComparison.Ordinal);
            if (arrow > 0) name = name[..arrow];

            long.TryParse(tokens[4], NumberStyles.Integer, CultureInfo.InvariantCulture, out var size);
            var lastModified = TryParseLsTime(tokens, isIsoDate);
            var isDir = typeChar == 'd';
            var fullPath = basePath.EndsWith('/') ? $"{basePath}{name}" : $"{basePath}/{name}";

            entries.Add(new RemoteFileEntry(
                Name: name,
                Path: fullPath,
                Size: size,
                IsDirectory: isDir,
                LastModified: lastModified,
                Permissions: perms[..10]));
        }

        return entries
            .OrderByDescending(e => e.IsDirectory)
            .ThenBy(e => e.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    private static DateTimeOffset? TryParseLsTime(string[] tokens, bool isIsoDate)
    {
        if (tokens.Length < 8) return null;
        var text = isIsoDate ? $"{tokens[5]} {tokens[6]}" : $"{tokens[5]} {tokens[6]} {tokens[7]}";
        if (DateTime.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out var dt))
        {
            try { return new DateTimeOffset(DateTime.SpecifyKind(dt, DateTimeKind.Local)); }
            catch { }
        }
        return null;
    }

    public static string FormatPermissions(string typeIndicator, string octalOrPerm)
    {
        var isDir = typeIndicator.Equals("d", StringComparison.OrdinalIgnoreCase) ||
                    typeIndicator.Contains("directory", StringComparison.OrdinalIgnoreCase);
        var isSymlink = typeIndicator.Equals("l", StringComparison.OrdinalIgnoreCase) ||
                        typeIndicator.Contains("link", StringComparison.OrdinalIgnoreCase);
        var prefix = isDir ? 'd' : (isSymlink ? 'l' : '-');

        if (octalOrPerm.Length >= 3 && int.TryParse(octalOrPerm[^3..], out var octalVal))
        {
            var u = (octalVal / 100) % 10;
            var g = (octalVal / 10) % 10;
            var o = octalVal % 10;

            static string ModeToRwx(int m) =>
                $"{( (m & 4) != 0 ? 'r' : '-' )}{( (m & 2) != 0 ? 'w' : '-' )}{( (m & 1) != 0 ? 'x' : '-' )}";

            return $"{prefix}{ModeToRwx(u)}{ModeToRwx(g)}{ModeToRwx(o)}";
        }

        return isDir ? "drwxr-xr-x" : (isSymlink ? "lrwxrwxrwx" : "-rw-r--r--");
    }

    public async Task<string> ReadTextAsync(string path, CancellationToken cancellationToken = default)
    {
        return await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safePath = EscapeBashArg(path);
            var script = @"P=" + safePath + @"
if command -v base64 >/dev/null 2>&1; then
  printf 'B64:'
  base64 -w 0 ""$P"" 2>/dev/null || base64 ""$P"" || { echo ""ERR:READ_FAILED""; exit 4; }
else
  printf 'RAW:'
  cat ""$P"" 2>/dev/null || { echo ""ERR:READ_FAILED""; exit 4; }
fi
";
            var result = RunScript(script, TimeSpan.FromSeconds(15));
            ThrowIfFailed(result, "读取文件", path);
            var resultText = result.Output;

            if (resultText.StartsWith("B64:", StringComparison.Ordinal))
            {
                var b64Data = resultText[4..].Trim();
                b64Data = b64Data.Replace("\r", string.Empty).Replace("\n", string.Empty);
                var bytes = Convert.FromBase64String(b64Data);
                return Encoding.UTF8.GetString(bytes);
            }

            if (resultText.StartsWith("RAW:", StringComparison.Ordinal))
            {
                return resultText[4..];
            }

            return AnsiOutputSanitizer.Sanitize(resultText);
        }, cancellationToken);
    }

    public async Task WriteTextAsync(string path, string content, CancellationToken cancellationToken = default)
    {
        await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safePath = EscapeBashArg(path);
            var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(content));
            var safeB64 = EscapeBashArg(b64);

            var script = @"P=" + safePath + @"
B=" + safeB64 + @"
if ! command -v base64 >/dev/null 2>&1; then
  echo ""ERR:TOOL_MISSING""
  exit 5
fi
printf '%s' ""$B"" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > ""$P"" || { echo ""ERR:WRITE_FAILED""; exit 4; }
";
            var result = RunScript(script, TimeSpan.FromSeconds(15));
            ThrowIfFailed(result, "写入文件", path);
        }, cancellationToken);
    }

    public async Task<Stream> OpenReadStreamAsync(string path, CancellationToken cancellationToken = default)
    {
        return await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safePath = EscapeBashArg(path);
            var script = @"P=" + safePath + @"
if [ -d ""$P"" ]; then
  if ! command -v tar >/dev/null 2>&1 || ! command -v base64 >/dev/null 2>&1; then
    echo ""ERR:TOOL_MISSING""
    exit 5
  fi
  D=$(dirname ""$P"")
  B=$(basename ""$P"")
  tar -czf - -C ""$D"" ""$B"" 2>/dev/null | base64 || { echo ""ERR:READ_FAILED""; exit 4; }
else
  if ! command -v base64 >/dev/null 2>&1; then
    echo ""ERR:TOOL_MISSING""
    exit 5
  fi
  base64 -w 0 ""$P"" 2>/dev/null || base64 ""$P"" || { echo ""ERR:READ_FAILED""; exit 4; }
fi
";
            var result = RunScript(script, TimeSpan.FromSeconds(60));
            ThrowIfFailed(result, "读取远程文件", path);

            var clean = AnsiOutputSanitizer.Sanitize(result.Output)
                .Replace("\r", string.Empty)
                .Replace("\n", string.Empty)
                .Trim();

            if (string.IsNullOrEmpty(clean))
            {
                throw new InvalidOperationException($"读取远程文件失败: 输出为空 ({path})");
            }

            var bytes = Convert.FromBase64String(clean);
            return (Stream)new MemoryStream(bytes);
        }, cancellationToken);
    }

    public async Task WriteFileStreamAsync(string path, Stream content, CancellationToken cancellationToken = default)
    {
        using var ms = new MemoryStream();
        await content.CopyToAsync(ms, cancellationToken);
        var b64 = Convert.ToBase64String(ms.ToArray());

        await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safePath = EscapeBashArg(path);
            var safeB64 = EscapeBashArg(b64);
            var script = @"P=" + safePath + @"
B=" + safeB64 + @"
if ! command -v base64 >/dev/null 2>&1; then
  echo ""ERR:TOOL_MISSING""
  exit 5
fi
printf '%s' ""$B"" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > ""$P"" || { echo ""ERR:WRITE_FAILED""; exit 4; }
";
            var result = RunScript(script, TimeSpan.FromSeconds(60));
            ThrowIfFailed(result, "写入远程文件", path);
        }, cancellationToken);
    }

    public async Task CreateDirectoryAsync(string path, CancellationToken cancellationToken = default)
    {
        await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safePath = EscapeBashArg(path);
            var script = @"P=" + safePath + @"
mkdir -p ""$P"" || { echo ""ERR:OP_FAILED""; exit 4; }
";
            var result = RunScript(script, TimeSpan.FromSeconds(10));
            ThrowIfFailed(result, "创建目录", path);
        }, cancellationToken);
    }

    public async Task DeleteAsync(string path, bool recursive, CancellationToken cancellationToken = default)
    {
        await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safePath = EscapeBashArg(path);
            var flag = recursive ? "-rf" : "-f";
            var script = @"P=" + safePath + @"
rm " + flag + @" ""$P"" || { echo ""ERR:OP_FAILED""; exit 4; }
";
            var result = RunScript(script, TimeSpan.FromSeconds(15));
            ThrowIfFailed(result, "删除", path);
        }, cancellationToken);
    }

    public async Task RenameAsync(string sourcePath, string destinationPath, CancellationToken cancellationToken = default)
    {
        await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safeSource = EscapeBashArg(sourcePath);
            var safeDest = EscapeBashArg(destinationPath);
            var script = @"S=" + safeSource + @"
D=" + safeDest + @"
mv ""$S"" ""$D"" || { echo ""ERR:OP_FAILED""; exit 4; }
";
            var result = RunScript(script, TimeSpan.FromSeconds(10));
            ThrowIfFailed(result, "重命名", $"{sourcePath} -> {destinationPath}");
        }, cancellationToken);
    }

    public async Task CopyAsync(string sourcePath, string destinationPath, CancellationToken cancellationToken = default)
    {
        await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safeSource = EscapeBashArg(sourcePath);
            var safeDest = EscapeBashArg(destinationPath);
            var script = @"S=" + safeSource + @"
D=" + safeDest + @"
cp -r ""$S"" ""$D"" || { echo ""ERR:OP_FAILED""; exit 4; }
";
            var result = RunScript(script, TimeSpan.FromSeconds(30));
            ThrowIfFailed(result, "复制", $"{sourcePath} -> {destinationPath}");
        }, cancellationToken);
    }

    public async Task ChangePermissionsAsync(string path, string mode, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(mode) || mode.Length is < 3 or > 4 || mode.Any(c => c is < '0' or > '7'))
        {
            throw new ArgumentException("权限模式必须为 3-4 位八进制数字", nameof(mode));
        }

        await Task.Run(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var safePath = EscapeBashArg(path);
            var safeMode = EscapeBashArg(mode);
            var script = @"P=" + safePath + @"
M=" + safeMode + @"
chmod ""$M"" ""$P"" || { echo ""ERR:OP_FAILED""; exit 4; }
";
            var result = RunScript(script, TimeSpan.FromSeconds(10));
            ThrowIfFailed(result, "修改权限", path);
        }, cancellationToken);
    }

    private string ExecuteRawCommand(string command)
    {
        using var cmd = _client.CreateCommand(command);
        cmd.CommandTimeout = TimeSpan.FromSeconds(5);
        return cmd.Execute();
    }

    private static string EscapeBashArg(string arg)
    {
        return "'" + arg.Replace("'", "'\\''") + "'";
    }

    private static string EscapeSingleQuoteScript(string script)
    {
        return script.Replace("'", "'\\''");
    }

    public ValueTask DisposeAsync()
    {
        if (_disposed) return ValueTask.CompletedTask;
        _disposed = true;
        if (_ownsClient)
        {
            try
            {
                if (_client.IsConnected) _client.Disconnect();
                _client.Dispose();
            }
            catch { }
        }
        return ValueTask.CompletedTask;
    }
}
