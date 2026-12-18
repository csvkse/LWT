using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.Sockets;
using System.Text;
using LinuxWebTool.Contracts.Features.Mount.Contracts;
namespace LinuxWebTool.Infrastructure.Features.Mount.Adapters;

/// <summary>SFTP / S3 共用的 rclone FUSE 执行器；每个配置独占凭据文件和写缓存。</summary>
public sealed class RcloneMountService(DataPaths dataPaths, ILogger<RcloneMountService> logger)
{
    private const string ConfigFolder = "rclone-config";
    private const string CacheFolder = "rclone-cache";
    private const string SshKeyFolder = "ssh-keys";
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _mountLocks = new(StringComparer.Ordinal);

    public static bool IsSupported => WebDavMountService.IsSupported;

    public SmbMountStatus GetStatus(RcloneMount mount)
    {
        if (!OperatingSystem.IsLinux()) return SmbMountStatus.Unsupported;
        try
        {
            var entry = ReadMount(mount.LocalPath);
            if (entry is null) return SmbMountStatus.NotMounted;
            return entry.FileSystem == "fuse.rclone" && entry.Source.Contains(mount.Id.ToString("N"), StringComparison.OrdinalIgnoreCase)
                ? SmbMountStatus.Mounted : SmbMountStatus.Abnormal;
        }
        catch { return SmbMountStatus.Abnormal; }
    }

    private static MountMetadata? ReadMount(string localPath)
    {
        var path = MountOperationCoordinator.NormalizePath(localPath);
        return LinuxMountInfoParser.Parse(File.ReadAllText("/proc/self/mountinfo"), includeVirtual: true)
            .LastOrDefault(m => MountOperationCoordinator.NormalizePath(m.MountPoint) == path);
    }

    public async Task<(bool Success, string Message)> MountAsync(RcloneMount mount, CancellationToken cancellationToken = default)
    {
        if (!IsSupported) return (false, "需要 Linux、rclone 和 /dev/fuse；请检查容器设备与权限");
        var semaphore = _mountLocks.GetOrAdd(MountOperationCoordinator.NormalizePath(mount.LocalPath), _ => new SemaphoreSlim(1, 1));
        await semaphore.WaitAsync(cancellationToken);
        try { return await MountLockedAsync(mount, cancellationToken); }
        finally { semaphore.Release(); }
    }

    private async Task<(bool Success, string Message)> MountLockedAsync(RcloneMount mount, CancellationToken cancellationToken)
    {
        var status = GetStatus(mount);
        if (status == SmbMountStatus.Mounted) return (true, "已挂载");
        if (status == SmbMountStatus.Abnormal) return (false, "挂载点已被其他文件系统占用");
        try
        {
            var created = await SmbMountRuntimeProbe.RunFsProbeAsync(["mkdir", "-p", "--", mount.LocalPath],
                TimeSpan.FromSeconds(5), "创建挂载目录超时", cancellationToken);
            if (!created.Success) return (false, created.Error ?? "无法创建挂载目录");
            var config = await EnsureConfigAsync(mount, cancellationToken);
            var cache = Path.Combine(dataPaths.Resolve(CacheFolder), mount.Id.ToString("N"));
            Directory.CreateDirectory(cache);
            var args = new List<string>
            {
                "--config", config, "mount", Remote(mount), mount.LocalPath,
                "--daemon", "--daemon-wait", "30s", "--cache-dir", cache,
            };
            args.AddRange(OptionAdapter(mount.Kind).BuildRuntimeArgs(mount.Options));
            var result = await RunAsync(args, null, TimeSpan.FromSeconds(40), cancellationToken, guardedPath: mount.LocalPath);
            if (result.ExitCode != 0) return (false, $"rclone 挂载失败（exit {result.ExitCode}）：{Redact(result.Stderr, mount)}");
            if (GetStatus(mount) != SmbMountStatus.Mounted)
                return (false, "rclone 返回成功，但未找到匹配的 FUSE 挂载记录");
            SystemStatusProvider.ManagedMountPoints[MountOperationCoordinator.NormalizePath(mount.LocalPath)] = 0;
            logger.LogInformation("{Kind} 挂载成功：{Name} → {Path}", mount.Kind, mount.Name, mount.LocalPath);
            return (true, "挂载成功");
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (Exception ex) { return (false, $"挂载失败：{Redact(ex.Message, mount)}"); }
    }

    public async Task<(bool Success, string Message)> UnmountAsync(RcloneMount mount, CancellationToken cancellationToken = default)
    {
        if (GetStatus(mount) == SmbMountStatus.NotMounted) return (true, "挂载点当前未挂载");
        var semaphore = _mountLocks.GetOrAdd(MountOperationCoordinator.NormalizePath(mount.LocalPath), _ => new SemaphoreSlim(1, 1));
        await semaphore.WaitAsync(cancellationToken);
        try
        {
            var status = GetStatus(mount);
            if (status == SmbMountStatus.NotMounted) return (true, "挂载点当前未挂载");
            if (status != SmbMountStatus.Mounted) return (false, "挂载点并非当前配置，拒绝卸载");
            var before = ReadMount(mount.LocalPath);
            if (before is null) return (true, "挂载点当前未挂载");
            for (var attempt = 1; ; attempt++)
            {
                var result = await RunProcessAsync("umount", ["--", mount.LocalPath], null, TimeSpan.FromSeconds(40), cancellationToken, guardedPath: mount.LocalPath);
                if (result.ExitCode != 0) return (false, $"卸载失败（exit {result.ExitCode}）：{Redact(result.Stderr, mount)}");
                var after = ReadMount(mount.LocalPath);
                if (after is null) return (true, "已卸载；待上传缓存保留");
                if (!LinuxMountInfoParser.IsLowerMountLayer(before.MountId, after.MountId))
                    return (false, "卸载后挂载身份变化，停止操作并等待检查");
                if (attempt >= LinuxMountInfoParser.MaxUnmountLayerAttempts)
                    return (false, $"叠挂层数超过 {LinuxMountInfoParser.MaxUnmountLayerAttempts}，仍有挂载记录残留");
                before = after;
            }
        }
        finally { semaphore.Release(); }
    }

    public async Task<(bool Success, bool CredentialsRejected, string? Error)> ProbeRemoteAsync(
        RcloneMount mount, CancellationToken cancellationToken = default)
    {
        if (!IsSupported) return (false, false, "Linux FUSE 挂载能力不可用");
        try
        {
            var config = await EnsureConfigAsync(mount, cancellationToken);
            var result = await RunAsync(["--config", config, "lsf", Remote(mount), "--max-depth", "1"],
                null, TimeSpan.FromSeconds(10), cancellationToken, captureStdout: false,
                guardedPath: mount.LocalPath, stopAfterFirstEntry: true);
            if (result.ExitCode == 0) return (true, false, null);
            var error = Redact(result.Stderr, mount);
            var rejected = error.Contains("permission denied", StringComparison.OrdinalIgnoreCase)
                || error.Contains("access denied", StringComparison.OrdinalIgnoreCase)
                || error.Contains("invalidaccesskeyid", StringComparison.OrdinalIgnoreCase)
                || error.Contains("signaturedoesnotmatch", StringComparison.OrdinalIgnoreCase)
                || error.Contains("key mismatch", StringComparison.OrdinalIgnoreCase);
            return (false, rejected, $"远端目录读取失败（exit {result.ExitCode}）：{error}");
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (Exception ex) { return (false, false, $"远端探测失败：{Redact(ex.Message, mount)}"); }
    }

    public Task<(bool Success, string? Error)> ProbeLocalAsync(RcloneMount mount, CancellationToken cancellationToken = default) =>
        SmbMountRuntimeProbe.RunFsProbeAsync(["ls", "-A", "--", mount.LocalPath], TimeSpan.FromSeconds(5),
            "本地目录探测超时", cancellationToken);

    public string GetPrivateKeyPath(Guid id) => PrivateKeyPath(id);

    public async Task SavePrivateKeyAsync(Guid id, string privateKeyContent, CancellationToken cancellationToken = default)
    {
        var dir = dataPaths.Resolve(SshKeyFolder);
        Directory.CreateDirectory(dir);
        var path = PrivateKeyPath(id);
        await WritePrivateFileAsync(path, privateKeyContent.Trim() + "\n", cancellationToken);
    }

    public void DeleteConfig(Guid id)
    {
        var path = ConfigPath(id);
        if (File.Exists(path)) File.Delete(path);
        var knownHosts = KnownHostsPath(id);
        if (File.Exists(knownHosts)) File.Delete(knownHosts);
        var keyPath = PrivateKeyPath(id);
        if (File.Exists(keyPath)) File.Delete(keyPath);
    }

    public async Task<(bool Success, string Message)> TestTemporaryConnectionAsync(
        SaveRcloneMountRequest request, CancellationToken cancellationToken = default)
    {
        if (request.Kind == "sftp")
        {
            if (string.IsNullOrWhiteSpace(request.Host) || string.IsNullOrWhiteSpace(request.Username))
                return (false, "缺少 SFTP 主机或用户名");
        }

        if (!IsSupported)
        {
            if (request.Kind == "sftp")
            {
                try
                {
                    using var client = new TcpClient();
                    using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                    cts.CancelAfter(TimeSpan.FromSeconds(4));
                    await client.ConnectAsync(request.Host!.Trim(), request.Port, cts.Token);
                    return (true, "目标 SSH 端口可正常连通（当前环境未启用 FUSE，挂载需在 Linux 容器中运行）");
                }
                catch (Exception ex)
                {
                    return (false, $"SSH 端口连接失败：{ex.Message}");
                }
            }
            return (true, "配置格式验证通过（当前环境未启用 FUSE，挂载需在 Linux 容器中运行）");
        }

        var tempId = Guid.NewGuid();
        string? tempKeyFile = null;
        try
        {
            if (!string.IsNullOrWhiteSpace(request.PrivateKeyContent))
            {
                await SavePrivateKeyAsync(tempId, request.PrivateKeyContent, cancellationToken);
                tempKeyFile = PrivateKeyPath(tempId);
            }
            else if (!string.IsNullOrWhiteSpace(request.KeyFile))
            {
                tempKeyFile = request.KeyFile.Trim();
            }

            var tempMount = new RcloneMount
            {
                Id = tempId,
                Name = "probe_" + tempId.ToString("N"),
                Kind = request.Kind,
                LocalPath = "/tmp",
                RemotePath = request.RemotePath ?? string.Empty,
                Host = request.Host,
                Port = request.Port,
                Username = request.Username,
                Password = request.Password,
                KeyFile = tempKeyFile,
                HostKey = request.HostKey,
                Endpoint = request.Endpoint,
                Bucket = request.Bucket,
                Region = request.Region,
                AccessKeyId = request.AccessKeyId,
                SecretAccessKey = request.SecretAccessKey,
            };

            var config = await EnsureConfigAsync(tempMount, cancellationToken);
            var result = await RunAsync(["--config", config, "lsf", Remote(tempMount), "--max-depth", "1"],
                null, TimeSpan.FromSeconds(10), cancellationToken, captureStdout: false, stopAfterFirstEntry: true);

            if (result.ExitCode == 0)
            {
                return (true, "连接成功，远端路径验证通过");
            }

            var error = Redact(result.Stderr, tempMount);
            return (false, $"连接验证失败（exit {result.ExitCode}）：{error}");
        }
        catch (Exception ex)
        {
            return (false, $"连接探测异常：{ex.Message}");
        }
        finally
        {
            DeleteConfig(tempId);
        }
    }

    private string PrivateKeyPath(Guid id) => Path.Combine(dataPaths.Resolve(SshKeyFolder), id.ToString("N") + ".key");

    private async Task<string> EnsureConfigAsync(RcloneMount mount, CancellationToken cancellationToken)
    {
        var directory = dataPaths.Resolve(ConfigFolder);
        Directory.CreateDirectory(directory);
        var config = new StringBuilder().Append('[').Append(RemoteName(mount)).Append("]\n");
        if (mount.Kind == "sftp")
        {
            var password = await ObscureAsync(mount.Password, cancellationToken);
            var knownHostsPath = KnownHostsPath(mount.Id);
            var hostField = mount.Port == 22 ? mount.Host : $"[{mount.Host}]:{mount.Port}";
            await WritePrivateFileAsync(knownHostsPath, $"{hostField} {mount.HostKey}\n", cancellationToken);
            config.Append("type = sftp\n")
                .Append("host = ").Append(mount.Host).Append('\n')
                .Append("port = ").Append(mount.Port).Append('\n')
                .Append("user = ").Append(mount.Username).Append('\n');
            if (!string.IsNullOrEmpty(password))
                config.Append("pass = ").Append(password).Append('\n');
            config.Append("known_hosts_file = ").Append(knownHostsPath).Append('\n');
            if (!string.IsNullOrEmpty(mount.KeyFile)) config.Append("key_file = ").Append(mount.KeyFile).Append('\n');
        }
        else if (mount.Kind == "s3")
        {
            config.Append("type = s3\n")
                .Append("provider = ").Append(string.IsNullOrEmpty(mount.Endpoint) ? "AWS" : "Other").Append('\n')
                .Append("env_auth = false\n")
                .Append("access_key_id = ").Append(mount.AccessKeyId).Append('\n')
                .Append("secret_access_key = ").Append(mount.SecretAccessKey).Append('\n')
                .Append("region = ").Append(mount.Region).Append('\n');
            if (!string.IsNullOrEmpty(mount.Endpoint)) config.Append("endpoint = ").Append(mount.Endpoint).Append('\n');
        }
        else throw new ArgumentException("不支持的 rclone 后端");
        var path = ConfigPath(mount.Id);
        await WritePrivateFileAsync(path, config.ToString(), cancellationToken);
        return path;
    }

    private static async Task WritePrivateFileAsync(string path, string contents, CancellationToken cancellationToken)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
            if (OperatingSystem.IsLinux()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            await using (var stream = new FileStream(temp, options))
                await stream.WriteAsync(Encoding.UTF8.GetBytes(contents), cancellationToken);
            File.Move(temp, path, overwrite: true);
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    private static async Task<string> ObscureAsync(string? value, CancellationToken cancellationToken)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        var result = await RunAsync(["obscure", "-"], value + "\n", TimeSpan.FromSeconds(10), cancellationToken);
        if (result.ExitCode != 0) throw new IOException("rclone 密码转换失败");
        return result.Stdout.Trim();
    }

    private string ConfigPath(Guid id) => Path.Combine(dataPaths.Resolve(ConfigFolder), id.ToString("N") + ".conf");
    private string KnownHostsPath(Guid id) => Path.Combine(dataPaths.Resolve(ConfigFolder), id.ToString("N") + ".known_hosts");
    private static IMountOptionAdapter OptionAdapter(string kind) =>
        string.Equals(kind, "s3", StringComparison.OrdinalIgnoreCase) ? new S3MountOptionAdapter() : new SftpMountOptionAdapter();

    private static string RemoteName(RcloneMount mount) => "rclone_" + mount.Id.ToString("N");
    private static string Remote(RcloneMount mount) => RemoteName(mount) + ":" +
        (mount.Kind == "s3" ? mount.Bucket + (string.IsNullOrEmpty(mount.RemotePath) ? "" : "/" + mount.RemotePath.Trim('/'))
            : mount.RemotePath);

    private static string Redact(string value, RcloneMount mount)
    {
        foreach (var secret in new[] { mount.Password, mount.SecretAccessKey, mount.AccessKeyId })
            if (!string.IsNullOrEmpty(secret)) value = value.Replace(secret, "***", StringComparison.Ordinal);
        return value.Length > 400 ? value[..400] : value;
    }

    private static Task<(int ExitCode, string Stdout, string Stderr)> RunAsync(
        IReadOnlyList<string> args, string? stdin, TimeSpan timeout, CancellationToken cancellationToken,
        bool captureStdout = true, string? guardedPath = null, bool stopAfterFirstEntry = false) =>
        RunProcessAsync("rclone", args, stdin, timeout, cancellationToken, captureStdout, guardedPath, stopAfterFirstEntry);

    private static async Task<(int ExitCode, string Stdout, string Stderr)> RunProcessAsync(
        string fileName, IReadOnlyList<string> args, string? stdin, TimeSpan timeout, CancellationToken cancellationToken,
        bool captureStdout = true, string? guardedPath = null, bool stopAfterFirstEntry = false)
    {
        using var process = new Process { StartInfo = new ProcessStartInfo
        {
            FileName = fileName, UseShellExecute = false, RedirectStandardInput = stdin is not null,
            RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true,
        } };
        foreach (var arg in args) process.StartInfo.ArgumentList.Add(arg);
        process.Start();
        if (stdin is not null) { await process.StandardInput.WriteAsync(stdin); process.StandardInput.Close(); }
        var observedEntry = false;
        var stdout = stopAfterFirstEntry ? ReadFirstEntryAsync(process, () => observedEntry = true, cancellationToken)
            : captureStdout ? process.StandardOutput.ReadToEndAsync(cancellationToken)
            : DrainAsync(process.StandardOutput, cancellationToken);
        var stderr = process.StandardError.ReadToEndAsync(cancellationToken);
        try { await process.WaitForExitAsync(cancellationToken).WaitAsync(timeout, cancellationToken); }
        catch (TimeoutException)
        {
            try { process.Kill(entireProcessTree: true); } catch { }
            if (guardedPath is not null) MountProbeProcessGuard.RecordIfAlive(guardedPath, process);
            return (-1, string.Empty, "命令执行超时");
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); } catch { }
            if (guardedPath is not null) MountProbeProcessGuard.RecordIfAlive(guardedPath, process);
            throw;
        }
        var output = await stdout;
        var error = await stderr;
        return (observedEntry ? 0 : process.ExitCode, output, error);
    }

    private static async Task<string> ReadFirstEntryAsync(Process process, Action onEntry, CancellationToken cancellationToken)
    {
        // One visible entry proves directory listing access; an empty directory must exit successfully.
        var entry = await process.StandardOutput.ReadLineAsync(cancellationToken);
        if (entry is not null)
        {
            onEntry();
            try { process.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
        }
        return string.Empty;
    }

    private static async Task<string> DrainAsync(StreamReader reader, CancellationToken cancellationToken)
    {
        await reader.BaseStream.CopyToAsync(Stream.Null, cancellationToken);
        return string.Empty;
    }
}
