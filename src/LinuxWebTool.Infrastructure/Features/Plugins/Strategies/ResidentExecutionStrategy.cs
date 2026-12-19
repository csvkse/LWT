using System.Collections.Concurrent;
using System.Diagnostics;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Adapters;
using LinuxWebTool.Infrastructure.Features.Plugins.Supervisor;

namespace LinuxWebTool.Infrastructure.Features.Plugins.Strategies;

/// <summary>
/// 常驻微服务与后台守护进程执行策略。
/// 负责长时进程监管、动态端口分配、日志环形缓冲与 CrashLoopBackoff 熔断保护。
/// </summary>
public sealed class ResidentExecutionStrategy : IExecutionProfileStrategy
{
    public PluginProfile Profile => PluginProfile.Resident;

    private readonly ConcurrentDictionary<string, Process> _processes = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, string> _internalSecrets = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, DateTime> _startedAtUtc = new(StringComparer.OrdinalIgnoreCase);
    private LinuxWebTool.Contracts.Features.Security.Contracts.ISecretScrubber? _secretScrubber;

    public void SetSecretScrubber(LinuxWebTool.Contracts.Features.Security.Contracts.ISecretScrubber? scrubber)
        => _secretScrubber = scrubber;

    public int? GetProcessId(string pluginId)
    {
        return _processes.TryGetValue(pluginId, out var proc) && !proc.HasExited ? proc.Id : null;
    }

    public DateTime? GetStartedAtUtc(string pluginId)
    {
        return _startedAtUtc.TryGetValue(pluginId, out var startedAt) ? startedAt : null;
    }

    public IReadOnlyDictionary<string, int> GetRunningProcessIds()
    {
        var result = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var (pluginId, proc) in _processes)
        {
            try
            {
                if (!proc.HasExited)
                {
                    result[pluginId] = proc.Id;
                }
            }
            catch
            {
                // 进程句柄已失效，忽略
            }
        }
        return result;
    }

    /// <summary>
    /// 接管宿主升级期间保活的常驻插件进程，恢复 PID / 端口 / 内部密钥并恢复运行态监控。
    /// </summary>
    public bool TryAdopt(
        string pluginId,
        int pid,
        int? allocatedPort,
        string? internalSecret,
        DateTime startedAtUtc,
        string pluginDir,
        PluginStateMachine stateMachine,
        PluginPortManager portManager,
        PluginProcessRingBuffer ringBuffer,
        out string? error,
        IReadOnlyDictionary<string, int>? allocatedExtraPorts = null)
    {
        error = null;
        if (string.IsNullOrWhiteSpace(pluginId) || pid <= 0)
        {
            error = "非法插件保活条目";
            return false;
        }

        if (_processes.TryGetValue(pluginId, out var existing))
        {
            if (!existing.HasExited && existing.Id == pid)
            {
                if (!string.IsNullOrWhiteSpace(internalSecret))
                {
                    _internalSecrets[pluginId] = internalSecret;
                }
                if (allocatedPort.HasValue)
                {
                    portManager.AdoptPort(pluginId, allocatedPort.Value);
                }
                if (allocatedExtraPorts is { Count: > 0 })
                {
                    portManager.AdoptExtraPorts(pluginId, allocatedExtraPorts);
                }
                _startedAtUtc[pluginId] = startedAtUtc;
                return true;
            }

            if (!existing.HasExited)
            {
                error = $"插件已有存活进程 PID={existing.Id}，拒绝重复接管 PID={pid}";
                return false;
            }
        }

        Process proc;
        try
        {
            proc = Process.GetProcessById(pid);
            if (proc.HasExited)
            {
                error = $"进程 PID={pid} 已退出";
                proc.Dispose();
                return false;
            }
            proc.EnableRaisingEvents = true;
        }
        catch (Exception ex)
        {
            error = $"无法附加进程 PID={pid}: {ex.Message}";
            return false;
        }

        var runId = DateTime.UtcNow.Ticks;
        var pidFile = Path.Combine(pluginDir, ".runtime", "process.pid");

        proc.Exited += (_, _) =>
        {
            var exitCode = 0;
            try { exitCode = proc.ExitCode; } catch { }
            if (_processes.TryGetValue(pluginId, out var current) && ReferenceEquals(current, proc))
            {
                _processes.TryRemove(pluginId, out _);
                _internalSecrets.TryRemove(pluginId, out _);
                _startedAtUtc.TryRemove(pluginId, out _);
            }
            try { if (File.Exists(pidFile)) File.Delete(pidFile); } catch { }
            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [SYSTEM] 接管进程已退出，退出码: {exitCode}");
            PluginCgroupManager.CleanupCgroup(pluginId);
            stateMachine.RecordExit(exitCode, runId);
        };

        _processes[pluginId] = proc;
        if (!string.IsNullOrWhiteSpace(internalSecret))
        {
            _internalSecrets[pluginId] = internalSecret;
        }
        _startedAtUtc[pluginId] = startedAtUtc;
        if (allocatedPort.HasValue)
        {
            portManager.AdoptPort(pluginId, allocatedPort.Value);
        }
        if (allocatedExtraPorts is { Count: > 0 })
        {
            portManager.AdoptExtraPorts(pluginId, allocatedExtraPorts);
        }

        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(pidFile)!);
            File.WriteAllText(pidFile, pid.ToString());
        }
        catch { }

        stateMachine.NotifyStarting(runId);
        stateMachine.NotifyRunning(runId, readiness: "Ready");
        ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [SYSTEM] 已接管升级保活进程 (PID: {pid}, 端口: {allocatedPort?.ToString() ?? "无"})");
        return true;
    }

    public string? GetInternalSecret(string pluginId)
    {
        return _internalSecrets.TryGetValue(pluginId, out var secret) ? secret : null;
    }

    /// <summary>获取当前存活常驻插件的内部密钥快照（用于恒定时间解析插件调用方身份）。</summary>
    public IReadOnlyDictionary<string, string> GetInternalSecretsSnapshot()
    {
        return new Dictionary<string, string>(_internalSecrets, StringComparer.OrdinalIgnoreCase);
    }

    public ValueTask<(bool Success, string? ErrorMessage)> StartAsync(
        PluginManifest manifest,
        string pluginDir,
        PluginStateMachine stateMachine,
        PluginPortManager portManager,
        PluginProcessRingBuffer ringBuffer,
        IReadOnlyDictionary<PluginRuntime, IRuntimeAdapter> adapters,
        CancellationToken ct)
    {
        if (_processes.TryGetValue(manifest.Id, out var existingProc) && !existingProc.HasExited)
        {
            return ValueTask.FromResult((true, (string?)null));
        }

        if (!adapters.TryGetValue(manifest.Runtime, out var adapter))
        {
            var err = $"未找到对应运行时适配器: {manifest.Runtime}";
            stateMachine.MarkMissingRuntime(err);
            return ValueTask.FromResult((false, (string?)err));
        }

        if (!adapter.CheckAvailable(out var missingReason, out _))
        {
            stateMachine.MarkMissingRuntime(missingReason ?? "缺少必要运行时环境");
            return ValueTask.FromResult((false, missingReason));
        }

        var rawDeps = manifest.GetUnifiedDependencies();
        foreach (var dep in rawDeps)
        {
            if (dep.Required)
            {
                var cmd = !string.IsNullOrWhiteSpace(dep.Probe?.Command) ? dep.Probe.Command : dep.Id;
                if (!PluginManager.CheckBinaryAvailable(cmd, dep.Probe?.Args))
                {
                    var depErr = $"缺少必要二进制依赖: {dep.Name}";
                    stateMachine.MarkMissingDependencies(depErr);
                    return ValueTask.FromResult((false, (string?)depErr));
                }
            }
        }

        int? allocatedPort = null;
        PluginPortManager.PortAllocationResult? portResult = null;
        if (manifest.Network != null && manifest.Network.Mode is "path" or "port")
        {
            try
            {
                portResult = portManager.AllocatePortWithDetails(manifest.Id, manifest.Network.Port, manifest.Network.PortConflictPolicy);
                allocatedPort = portResult.Port;
                if (portResult.WasAvoided && !string.IsNullOrEmpty(portResult.ConflictReason))
                {
                    ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [WARN] {portResult.ConflictReason}");
                }
            }
            catch (Exception ex)
            {
                return ValueTask.FromResult((false, (string?)$"分配端口失败: {ex.Message}"));
            }
        }

        // 具名内部端口：插件声明的第二/第三监听（如桥接拉起的子进程数据面）。
        // 与主端口共用端口池分配，因此不会撞车；任一声明失败则整组回滚，避免半启动。
        IReadOnlyDictionary<string, int> extraPorts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        if (manifest.Network?.ExtraPorts is { Count: > 0 } declaredPorts)
        {
            try
            {
                var allocated = portManager.AllocateExtraPorts(
                    manifest.Id,
                    declaredPorts.Select(p => (p.Name, p.Port)),
                    manifest.Network.PortConflictPolicy);
                extraPorts = allocated.ToDictionary(kv => kv.Key, kv => kv.Value.Port, StringComparer.OrdinalIgnoreCase);
                foreach (var (name, result) in allocated)
                {
                    if (result.WasAvoided && !string.IsNullOrEmpty(result.ConflictReason))
                    {
                        ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [WARN] 内部端口 '{name}': {result.ConflictReason}");
                    }
                }
            }
            catch (Exception ex)
            {
                if (allocatedPort.HasValue)
                {
                    portManager.ReleasePort(manifest.Id);
                }

                return ValueTask.FromResult((false, (string?)$"分配内部端口失败: {ex.Message}"));
            }
        }

        // 启动前探测并清理历史遗留孤儿进程
        var runtimeDir = Path.Combine(pluginDir, ".runtime");
        var pidFile = Path.Combine(runtimeDir, "process.pid");
        if (File.Exists(pidFile))
        {
            try
            {
                var pidText = File.ReadAllText(pidFile).Trim();
                if (int.TryParse(pidText, out var oldPid))
                {
                    try
                    {
                        var oldProc = Process.GetProcessById(oldPid);
                        if (!oldProc.HasExited)
                        {
                            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [SYSTEM] 探测到历史遗留孤儿进程 (PID: {oldPid})，执行自愈清理...");
                            oldProc.Kill(entireProcessTree: true);
                            oldProc.WaitForExit(1000);
                        }
                    }
                    catch (ArgumentException) { }
                }
            }
            catch { }
            try { File.Delete(pidFile); } catch { }
        }

        var runId = DateTime.UtcNow.Ticks;
        stateMachine.NotifyStarting(runId);

        var secret = Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
        _internalSecrets[manifest.Id] = secret;

        PluginStartSpec spec;
        try
        {
            spec = adapter.BuildStartSpec(manifest, pluginDir, allocatedPort);
        }
        catch (FileNotFoundException ex)
        {
            _internalSecrets.TryRemove(manifest.Id, out _);
            if (allocatedPort.HasValue) portManager.ReleasePort(manifest.Id);
            portManager.ReleaseExtraPorts(manifest.Id);
            var err = $"原生程序文件不存在: {ex.Message}";
            stateMachine.MarkMissingRuntime(err);
            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [ERROR] {err}");
            return ValueTask.FromResult((false, (string?)err));
        }
        catch (PluginTargetPlatformUnsupportedException ex)
        {
            // 目标平台与宿主不匹配：不编译、不重试，直接标记缺失运行时（不进入崩溃退避）。
            _internalSecrets.TryRemove(manifest.Id, out _);
            if (allocatedPort.HasValue) portManager.ReleasePort(manifest.Id);
            portManager.ReleaseExtraPorts(manifest.Id);
            stateMachine.MarkMissingRuntime(ex.Message);
            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [WARN] {ex.Message}");
            return ValueTask.FromResult((false, (string?)ex.Message));
        }
        catch (BuildArtifactVanishedException ex)
        {
            _internalSecrets.TryRemove(manifest.Id, out _);
            if (allocatedPort.HasValue) portManager.ReleasePort(manifest.Id);
            portManager.ReleaseExtraPorts(manifest.Id);
            var err = $"编译产物消失（可能被杀软或外部进程删除）: {ex.Message}";
            stateMachine.MarkMissingRuntime(err);
            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [ERROR] {err}");
            return ValueTask.FromResult((false, (string?)err));
        }
        catch (Exception ex)
        {
            _internalSecrets.TryRemove(manifest.Id, out _);
            if (allocatedPort.HasValue) portManager.ReleasePort(manifest.Id);
            portManager.ReleaseExtraPorts(manifest.Id);
            stateMachine.RecordExit(-1, runId, ex.Message);
            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [ERROR] 构造启动参数异常: {ex.Message}");
            return ValueTask.FromResult((false, (string?)$"构造启动参数异常: {ex.Message}"));
        }

        // 具名内部端口：适配器按清单声明的顺序构建标准环境变量，平台分配的实际端口
        // 再覆盖进去。写成覆盖而非传参，既保持适配器签名稳定，也保证平台是唯一事实源
        // （插件即使自己在 environment 里写了同名变量，也会被实际分配值取代）。
        if (extraPorts.Count > 0)
        {
            var merged = new Dictionary<string, string>(spec.EnvironmentVariables, StringComparer.OrdinalIgnoreCase);
            foreach (var (key, value) in PluginStandardEnvBuilder.BuildExtraPortEnv(manifest, extraPorts))
            {
                merged[key] = value;
            }

            spec = spec with { EnvironmentVariables = merged };
        }

        var psi = new ProcessStartInfo
        {
            FileName = spec.FileName,
            WorkingDirectory = spec.WorkingDirectory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        };

        if (spec.ArgumentList != null && spec.ArgumentList.Count > 0)
        {
            foreach (var arg in spec.ArgumentList)
            {
                psi.ArgumentList.Add(arg);
            }
        }
        else if (!string.IsNullOrEmpty(spec.Arguments))
        {
            psi.Arguments = spec.Arguments;
        }

        var explicitKeys = manifest.Environment?.Keys.ToHashSet(StringComparer.OrdinalIgnoreCase);
        PluginEnvironmentSanitizer.ApplySafeEnvironment(psi, spec.EnvironmentVariables, explicitKeys);
        psi.Environment["LWT_INTERNAL_SECRET"] = secret;

        try
        {
            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };

            proc.OutputDataReceived += (_, e) =>
            {
                if (!string.IsNullOrEmpty(e.Data))
                {
                    var safe = _secretScrubber is null ? e.Data : _secretScrubber.Scrub(e.Data);
                    ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [STDOUT] {safe}");
                }
            };
            proc.ErrorDataReceived += (_, e) =>
            {
                if (!string.IsNullOrEmpty(e.Data))
                {
                    var safe = _secretScrubber is null ? e.Data : _secretScrubber.Scrub(e.Data);
                    ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [STDERR] {safe}");
                }
            };

            proc.Exited += (_, _) =>
            {
                var exitCode = proc.ExitCode;
                if (_processes.TryGetValue(manifest.Id, out var current) && ReferenceEquals(current, proc))
                {
                    _processes.TryRemove(manifest.Id, out _);
                    _internalSecrets.TryRemove(manifest.Id, out _);
                    _startedAtUtc.TryRemove(manifest.Id, out _);
                }
                try { if (File.Exists(pidFile)) File.Delete(pidFile); } catch { }
                ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [SYSTEM] 进程已退出，退出码: {exitCode}");
                PluginCgroupManager.CleanupCgroup(manifest.Id);
                stateMachine.RecordExit(exitCode, runId);
            };

            if (!proc.Start())
            {
                _internalSecrets.TryRemove(manifest.Id, out _);
                stateMachine.RecordExit(-1, runId, "无法启动底层系统进程");
                return ValueTask.FromResult((false, (string?)"启动进程失败"));
            }

            try
            {
                Directory.CreateDirectory(runtimeDir);
                File.WriteAllText(pidFile, proc.Id.ToString());
            }
            catch { }

            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();

            _processes[manifest.Id] = proc;
            _startedAtUtc[manifest.Id] = DateTime.UtcNow;
            PluginCgroupManager.ConfigureCgroup(manifest.Id, manifest);
            PluginCgroupManager.AssignProcess(manifest.Id, proc.Id);

            var portSuffix = portResult?.WasAvoided == true
                ? $"{allocatedPort} [自动避让原端口 {manifest.Network?.Port}]"
                : (allocatedPort?.ToString() ?? "无");
            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [SYSTEM] 插件微服务启动成功 (PID: {proc.Id}, 端口: {portSuffix})");

            if (allocatedPort.HasValue)
            {
                // 异步启动主动探针，完成就绪探测后再推进为 Ready
                _ = Task.Run(async () =>
                {
                    try
                    {
                        await PluginReadinessProber.ProbeAsync(proc, manifest, allocatedPort.Value, stateMachine, ringBuffer, runId, CancellationToken.None).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [ERROR] 就绪探测任务异常: {ex.Message}");
                    }
                });
            }
            else
            {
                stateMachine.NotifyRunning(runId, readiness: "Ready");
            }

            return ValueTask.FromResult((true, (string?)null));
        }
        catch (Exception ex)
        {
            stateMachine.RecordExit(-1, runId, ex.Message);
            ringBuffer.Append($"[{DateTime.Now:HH:mm:ss}] [ERROR] 启动进程异常: {ex.Message}");
            return ValueTask.FromResult((false, (string?)$"启动异常: {ex.Message}"));
        }
    }

    public async ValueTask<bool> StopAsync(
        PluginManifest manifest,
        string pluginDir,
        PluginStateMachine stateMachine,
        PluginPortManager portManager,
        CancellationToken ct)
    {
        stateMachine.NotifyDraining();
        PluginCgroupManager.CleanupCgroup(manifest.Id);
        portManager.ReleasePort(manifest.Id);
        portManager.ReleaseExtraPorts(manifest.Id);
        _internalSecrets.TryRemove(manifest.Id, out _);
        _startedAtUtc.TryRemove(manifest.Id, out _);

        var pidFile = Path.Combine(pluginDir, ".runtime", "process.pid");
        try { if (File.Exists(pidFile)) File.Delete(pidFile); } catch { }

        if (_processes.TryRemove(manifest.Id, out var proc))
        {
            try
            {
                if (!proc.HasExited)
                {
                    // 1. 尝试优雅平滑停机排空 (Graceful Draining)
                    try
                    {
                        if (OperatingSystem.IsLinux())
                        {
                            using var killProc = Process.Start("kill", $"-15 {proc.Id}");
                            killProc?.WaitForExit(500);
                        }
                        else
                        {
                            proc.CloseMainWindow();
                        }

                        using var drainCts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                        await proc.WaitForExitAsync(drainCts.Token).ConfigureAwait(false);
                    }
                    catch
                    {
                        // 优雅排空超时或不支持，强制 Kill
                    }

                    if (!proc.HasExited)
                    {
                        proc.Kill(entireProcessTree: true);
                    }
                }
                proc.Dispose();
            }
            catch
            {
                // 忽略进程杀灭异常
            }
        }

        stateMachine.NotifyStopped();
        return true;
    }

    public async ValueTask<PluginActionResult> ExecuteActionAsync(
        PluginManifest manifest,
        string pluginDir,
        PluginActionRequest request,
        IReadOnlyDictionary<PluginRuntime, IRuntimeAdapter> adapters,
        CancellationToken ct)
    {
        // 1. 优先探测是否匹配 hooks 目录下的脚本
        var isWindows = OperatingSystem.IsWindows();
        var scriptCandidates = isWindows
            ? new[]
            {
                Path.Combine(pluginDir, "hooks", $"{request.Action}.ps1"),
                Path.Combine(pluginDir, "hooks", $"{request.Action}.sh"),
                Path.Combine(pluginDir, "hooks", $"{request.Action}.py"),
                Path.Combine(pluginDir, "hooks", $"{request.Action}.js"),
                Path.Combine(pluginDir, $"{request.Action}.ps1"),
                Path.Combine(pluginDir, $"{request.Action}.sh"),
                Path.Combine(pluginDir, $"{request.Action}.py"),
                Path.Combine(pluginDir, $"{request.Action}.js")
            }
            : new[]
            {
                Path.Combine(pluginDir, "hooks", $"{request.Action}.sh"),
                Path.Combine(pluginDir, "hooks", $"{request.Action}.py"),
                Path.Combine(pluginDir, "hooks", $"{request.Action}.js"),
                Path.Combine(pluginDir, "hooks", $"{request.Action}.ps1"),
                Path.Combine(pluginDir, $"{request.Action}.sh"),
                Path.Combine(pluginDir, $"{request.Action}.py"),
                Path.Combine(pluginDir, $"{request.Action}.js"),
                Path.Combine(pluginDir, $"{request.Action}.ps1")
            };

        var scriptFile = scriptCandidates.FirstOrDefault(File.Exists);
        if (scriptFile != null)
        {
            var ext = Path.GetExtension(scriptFile).ToLowerInvariant();
            var runtime = ext switch
            {
                ".py" => PluginRuntime.Python,
                ".js" => PluginRuntime.Node,
                ".ps1" => PluginRuntime.PowerShell,
                _ => PluginRuntime.Bash
            };

            if (adapters.TryGetValue(runtime, out var adapter))
            {
                var env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                if (!string.IsNullOrEmpty(request.Param))
                {
                    env["LWT_PARAM"] = request.Param;
                }

                var actionManifest = manifest with
                {
                    Entrypoint = Path.GetRelativePath(pluginDir, scriptFile),
                    Runtime = runtime
                };

                var spec = adapter.BuildStartSpec(actionManifest, pluginDir, null, env);
                var psi = new ProcessStartInfo
                {
                    FileName = spec.FileName,
                    WorkingDirectory = spec.WorkingDirectory,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };

                if (spec.ArgumentList != null && spec.ArgumentList.Count > 0)
                {
                    foreach (var arg in spec.ArgumentList) psi.ArgumentList.Add(arg);
                }
                else if (!string.IsNullOrEmpty(spec.Arguments))
                {
                    psi.Arguments = spec.Arguments;
                }

                foreach (var (k, v) in spec.EnvironmentVariables) psi.EnvironmentVariables[k] = v;

                try
                {
                    using var p = Process.Start(psi);
                    if (p != null)
                    {
                        var stdoutTask = p.StandardOutput.ReadToEndAsync(ct);
                        var stderrTask = p.StandardError.ReadToEndAsync(ct);
                        await p.WaitForExitAsync(ct);
                        var stdout = await stdoutTask;
                        var stderr = await stderrTask;

                        if (p.ExitCode == 0)
                        {
                            System.Text.Json.JsonElement? dataElement = null;
                            var trimmed = stdout?.Trim();
                            if (!string.IsNullOrWhiteSpace(trimmed) && (trimmed.StartsWith('{') || trimmed.StartsWith('[')))
                            {
                                try
                                {
                                    using var doc = System.Text.Json.JsonDocument.Parse(trimmed);
                                    dataElement = doc.RootElement.Clone();
                                }
                                catch
                                {
                                    // 非合法 JSON，保持 null
                                }
                            }

                            var msg = string.IsNullOrWhiteSpace(stdout) ? "执行成功" : stdout.Trim();
                            if (dataElement.HasValue && dataElement.Value.ValueKind == System.Text.Json.JsonValueKind.Object)
                            {
                                if (dataElement.Value.TryGetProperty("message", out var msgProp) && msgProp.ValueKind == System.Text.Json.JsonValueKind.String)
                                {
                                    msg = msgProp.GetString() ?? msg;
                                }
                            }

                            return new PluginActionResult { Status = "succeeded", ExitCode = 0, Data = dataElement, Message = msg };
                        }
                        return new PluginActionResult { Status = "failed", ExitCode = p.ExitCode, Message = stderr.Trim(), Error = stderr.Trim() };
                    }
                }
                catch (Exception ex)
                {
                    return new PluginActionResult { Status = "failed", Message = $"运行动作异常: {ex.Message}", Error = ex.ToString() };
                }
            }
        }

        return new PluginActionResult
        {
            Status = "succeeded",
            Message = $"常驻微服务 '{manifest.Name}' 已接收动作: {request.Action}"
        };
    }
}
