using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;
namespace LinuxWebTool.Infrastructure.Features.Transcode.Adapters;

/// <summary>
/// 转码队列执行器（BackgroundService）：
/// - Channel 队列 + 并发闸门（Media:MaxConcurrent，默认 1，ffmpeg 极耗 CPU）；
/// - 进度：ffprobe 取时长 + ffmpeg -progress pipe:1 输出时间差值，节流回写（≥2 秒或 speed 变化）；
/// - 日志：stderr 全量写 data/logs/transcode/&lt;jobId&gt;.log，库内仅存尾部摘要；
/// - 取消：Kill 整棵进程树，替换模式的临时文件随之清理；
/// - 恢复：启动时 Running → Interrupted、Queued 重新入队；OutputCompleted 事件供监听服务排除自产文件。
/// </summary>
public sealed class TranscodeQueueService(
    TranscodeJobStore jobStore,
    TranscodePresetStore presetStore,
    FfmpegLocator locator,
    TranscodeOptions options,
    DataPaths dataPaths,
    ILogger<TranscodeQueueService> logger,
    IRemoteTranscodeSourceProvider? remoteSourceProvider = null) : BackgroundService
{
    private readonly Channel<Guid> _queue = Channel.CreateUnbounded<Guid>();
    private readonly SemaphoreSlim _gate = new(Math.Clamp(options.MaxConcurrent, 1, 4));
    private readonly object _runningLock = new();
    private readonly Dictionary<Guid, CancellationTokenSource> _running = new();

    /// <summary>当前正在执行的转码任务数（排除排队中任务）。</summary>
    public int RunningCount
    {
        get
        {
            lock (_runningLock)
            {
                return _running.Count;
            }
        }
    }

    /// <summary>任务完成后（含替换改名）的输出登记：(输出路径, 大小)。监听服务据此排除自产文件防循环。</summary>
    public event Action<string, long>? OutputCompleted;

    private string LogDirectory => dataPaths.Resolve(Path.Combine("logs", "transcode"));

    // ---------- 对外操作 ----------

    public void Enqueue(Guid jobId) => _queue.Writer.TryWrite(jobId);

    /// <summary>取消任务：排队中直接标记取消；运行中杀进程树（由工作循环负责落库）。返回是否发出取消。</summary>
    public async Task<bool> CancelAsync(Guid jobId)
    {
        CancellationTokenSource? cts;
        lock (_runningLock)
        {
            _running.TryGetValue(jobId, out cts);
        }
        if (cts is not null)
        {
            await Task.Run(() => cts.Cancel());
            return true;
        }

        var job = await jobStore.GetByIdAsync(jobId);
        if (job is null || job.Status != (int)TranscodeJobStatus.Queued)
        {
            return false;
        }
        job.Status = (int)TranscodeJobStatus.Cancelled;
        job.EndTime = DateTime.Now;
        await jobStore.UpdateAsync(job);
        return true;
    }

    /// <summary>路径是否正处于排队 / 运行任务中（监听排除自身输出与重复入队用）。</summary>
    public async Task<bool> IsPathActiveAsync(string path)
    {
        var (items, _) = await jobStore.QueryAsync(1, 100, TranscodeJobStatus.Running, null);
        var (queued, _) = await jobStore.QueryAsync(1, 100, TranscodeJobStatus.Queued, null);
        var full = items.Concat(queued);
        return full.Any(j =>
            string.Equals(j.SourcePath, path, StringComparison.OrdinalIgnoreCase)
            || string.Equals(j.OutputPath, path, StringComparison.OrdinalIgnoreCase));
    }

    // ---------- 队列主循环 ----------

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // 等数据库就绪，避免启动早期 IsAutoCloseConnection 连接未初始化时恢复查询失败
        try
        {
            await Task.Delay(2000, stoppingToken);
        }
        catch (OperationCanceledException)
        {
            return;
        }
        try
        {
            await RecoverAsync(stoppingToken);

            var workers = Enumerable.Range(0, _gate.CurrentCount)
                .Select(_ => WorkerLoopAsync(stoppingToken));
            await Task.WhenAll(workers);
        }
        catch (OperationCanceledException)
        {
            // 正常停机
        }
    }

    private async Task RecoverAsync(CancellationToken stoppingToken)
    {
        try
        {
            var interrupted = await jobStore.MarkRunningAsInterruptedAsync();
            if (interrupted > 0)
            {
                logger.LogWarning("启动恢复：{Count} 个中断的转码任务已标记", interrupted);
            }
            foreach (var jobId in await jobStore.GetQueuedIdsAsync())
            {
                if (stoppingToken.IsCancellationRequested)
                {
                    return;
                }
                Enqueue(jobId);
            }
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "转码队列启动恢复失败");
        }
    }

    private async Task WorkerLoopAsync(CancellationToken stoppingToken)
    {
        try
        {
            await foreach (var jobId in _queue.Reader.ReadAllAsync(stoppingToken))
            {
                await _gate.WaitAsync(stoppingToken);
                try
                {
                    await ExecuteJobAsync(jobId, stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    return; // 停机：ExecuteJobAsync 内部已标记中断
                }
                catch (Exception ex)
                {
                    logger.LogError(ex, "转码任务执行异常：{JobId}", jobId);
                }
                finally
                {
                    _gate.Release();
                }
            }
        }
        catch (OperationCanceledException)
        {
            // 停机
        }
    }

    // ---------- 单任务执行 ----------

    private async Task ExecuteJobAsync(Guid jobId, CancellationToken appStopping)
    {
        var job = await jobStore.GetByIdAsync(jobId);
        if (job is null || job.Status != (int)TranscodeJobStatus.Queued)
        {
            return; // 已被取消或删除
        }

        using var jobCts = CancellationTokenSource.CreateLinkedTokenSource(appStopping);
        lock (_runningLock)
        {
            _running[jobId] = jobCts;
        }
        try
        {
            await RunJobCoreAsync(job, jobCts.Token, appStopping);
        }
        catch (OperationCanceledException)
        {
            var interrupted = appStopping.IsCancellationRequested;
            await SetTerminalAsync(job, interrupted ? TranscodeJobStatus.Interrupted : TranscodeJobStatus.Cancelled,
                interrupted ? "应用停机，任务被中断（可重试）" : "已取消", null);
            logger.LogInformation("转码任务{Result}：{Source}", interrupted ? "中断" : "取消", job.SourcePath);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "转码任务异常：{Source}", job.SourcePath);
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, ex.Message, null);
        }
        finally
        {
            lock (_runningLock)
            {
                _running.Remove(jobId);
            }
        }
    }

    private async Task RunJobCoreAsync(TranscodeJob job, CancellationToken jobStopping, CancellationToken appStopping)
    {
        // ffmpeg 可用性
        var detection = await locator.DetectAsync();
        if (!detection.Available)
        {
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, detection.Message, null);
            return;
        }

        // 完整命令模式：customArgs 即整条 ffmpeg 命令（含 -i 与输出路径），
        // 系统不注入 -progress/输出规划/硬件上下文，也不做替换/并存/删除源。
        if (job.IsFullCommand)
        {
            await RunRawCommandAsync(detection, job, jobStopping);
            return;
        }

        // 源文件与预设校验
        if (!File.Exists(job.SourcePath))
        {
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, "源文件不存在（可能已被删除或替换）", null);
            return;
        }
        TranscodePreset? preset = null;
        if (job.PresetId is { } presetId)
        {
            preset = await presetStore.GetByIdAsync(presetId);
            if (preset is null)
            {
                await SetTerminalAsync(job, TranscodeJobStatus.Failed, "转码预设不存在（可能已被删除）", null);
                return;
            }
        }
        if (preset is null && string.IsNullOrWhiteSpace(job.CustomArgs))
        {
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, "未指定预设或自定义参数", null);
            return;
        }

        // 输出规划（输出路径在运行时定，避免排队期间目标被占用）
        var mode = (TranscodeOutputMode)job.OutputMode;
        var container = job.OutputContainer ?? preset?.Container ?? "mp4";
        var (finalPath, tempPath) = OutputPathPlanner.Plan(job.SourcePath, container, mode, job.OutputDir);

        var logPath = Path.Combine(LogDirectory, $"{job.Id:N}.log");
        Directory.CreateDirectory(LogDirectory);
        Directory.CreateDirectory(Path.GetDirectoryName(finalPath)!);

        job.Status = (int)TranscodeJobStatus.Running;
        job.StartTime = DateTime.Now;
        job.OutputPath = finalPath;
        job.LogFile = logPath;
        job.Progress = 0;
        job.ErrorOutput = null;
        try
        {
            job.SourceSizeBytes = new FileInfo(job.SourcePath).Length;
        }
        catch
        {
            // 网络盘取大小失败不阻断
        }
        await jobStore.UpdateAsync(job);

        // 远程转码优先（仅限 MP4 固定预设）；不可用 / 失败时自动回退本地 ffmpeg。
        if (await TryRunRemoteJobAsync(job, preset, finalPath, tempPath, mode, logPath, jobStopping))
        {
            return;
        }
        job.Status = (int)TranscodeJobStatus.Running;
        job.Progress = 0;
        job.SpeedText = null;
        job.UsedHardwareAccel = false;
        job.FallbackReason = null;
        job.FallbackFromCommand = null;
        job.CommandLine = null;

        // 时长探测（失败不阻断，仅无百分比）
        var totalSeconds = await ProbeDurationAsync(job.SourcePath, detection.FfprobePath);

        logger.LogInformation("转码开始：{Source} → {Output}（{Mode}，硬件加速={Hw}）", job.SourcePath, finalPath, mode == TranscodeOutputMode.Replace ? "替换" : "并存", job.UseHardwareAccel);

        var buildResult = FfmpegArgsBuilder.BuildWithHw(job.SourcePath, tempPath ?? finalPath, preset, job.CustomArgs,
            new FfmpegArgsBuilder.HwEncodeContext(job.UseHardwareAccel, detection.HwEncoders,
                job.HardwareBackend, detection.HwBackends, HwBackendDevices: detection.HwBackendDevices));
        var args = buildResult.Args;
        // 记录实际执行的完整命令（供任务队列回显）与实际是否用了硬件编码器
        job.CommandLine = string.Join(' ', (new[] { detection.FfmpegPath }).Concat(args));
        job.UsedHardwareAccel = buildResult.UsedHardwareAccel;
        job.FallbackReason = buildResult.FallbackReason;
        // 回退前本应执行的硬件命令（含可执行路径），用于展示"想用但没用到"的硬件方案
        job.FallbackFromCommand = buildResult.IntendedHwArgs is { Count: > 0 } intended
            ? string.Join(' ', (new[] { detection.FfmpegPath }).Concat(intended))
            : null;
        await jobStore.UpdateAsync(job);
        logger.LogInformation("转码命令：{Command}（{Mode}）", job.CommandLine, buildResult.UsedHardwareAccel ? "硬件加速" : "软件编码");

        // 执行命令列表：首选（可能硬件）+ 软件兜底。硬件启动失败且存在软件兜底时自动重跑一次。
        var tailBuffer = new StringBuilder();
        long outputSize = 0;
        var attempts = new List<string[]> { args.ToArray() };
        if (buildResult.UsedHardwareAccel && buildResult.FallbackArgs is { Count: > 0 })
        {
            attempts.Add(buildResult.FallbackArgs.ToArray());
        }

        var finalExitCode = 0;
        var lastTail = string.Empty;
        for (var attemptIdx = 0; attemptIdx < attempts.Count; attemptIdx++)
        {
            var attemptArgs = attempts[attemptIdx];
            var isHwAttempt = attemptIdx == 0;
            var (exitCode, tail) = await RunFfmpegAttemptAsync(detection.FfmpegPath, attemptArgs, job, totalSeconds, logPath, tailBuffer, jobStopping);
            finalExitCode = exitCode;
            lastTail = tail;
            if (exitCode == 0)
            {
                break;
            }
            if (isHwAttempt && attemptIdx == 0 && attempts.Count > 1)
            {
                // 硬件启动失败 → 自动回退软件编码重跑，并更新回显命令与实际结果
                job.UsedHardwareAccel = false;
                job.CommandLine = string.Join(' ', (new[] { detection.FfmpegPath }).Concat(attemptArgs));
                job.FallbackReason = $"硬件加速编码失败（exit {exitCode}），已自动回退软件编码";
                job.Progress = 0;
                job.SpeedText = null;
                await jobStore.UpdateAsync(job);
                logger.LogWarning("硬件编码启动失败（exit {Code}），自动回退软件编码重试：{Source}", exitCode, job.SourcePath);
            }
        }

        if (finalExitCode != 0)
        {
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, $"ffmpeg 退出码 {finalExitCode}：{lastTail}", lastTail);
            OutputPathPlanner.CleanupTemp(tempPath);
            logger.LogWarning("转码失败（exit {Code}）：{Source}", finalExitCode, job.SourcePath);
            return;
        }

        // 成功校验 + 替换落地（失败抛异常 → 外层记为失败并清理临时文件）
        try
        {
            OutputPathPlanner.FinalizeOutput(finalPath, tempPath, job.SourcePath, mode);
        }
        catch (Exception ex)
        {
            OutputPathPlanner.CleanupTemp(tempPath);
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, ex.Message, Tail(tailBuffer));
            return;
        }

        try
        {
            outputSize = new FileInfo(finalPath).Length;
        }
        catch
        {
            // 网络盘取大小失败不阻断
        }

        job.Status = (int)TranscodeJobStatus.Success;
        job.Progress = 100;
        job.SpeedText = null;
        job.OutputSizeBytes = outputSize;
        job.DurationMs = (long)(DateTime.Now - (job.StartTime ?? DateTime.Now)).TotalMilliseconds;
        job.EndTime = DateTime.Now;
        await jobStore.UpdateAsync(job);
        OutputCompleted?.Invoke(finalPath, outputSize);
        logger.LogInformation("转码成功：{Source} → {Output}（{DurationMs}ms）", job.SourcePath, finalPath, job.DurationMs);
    }

    // ---------- 远程转码（固定 MP4 预设） ----------

    private static readonly HttpClient RemoteHttp = new() { Timeout = Timeout.InfiniteTimeSpan };

    private static readonly Regex RemoteJobPresetRegex = new(@"^mp4-(h264(-hd)?|remux)$", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    /// <summary>
    /// 按预设名匹配 Worker 固定 MP4 预设：预设名须显式包含 mp4-h264 / mp4-h264-hd / mp4-remux；容器必须是 mp4，
    /// 禁止完整命令模式与自定义参数。返回 null 表示不走远程。
    /// </summary>
    private static string? ResolveRemotePreset(TranscodeJob job, TranscodePreset? preset)
    {
        if (preset is null || job.IsFullCommand || !string.IsNullOrWhiteSpace(job.CustomArgs))
        {
            return null;
        }
        if (!string.Equals(preset.Container?.Trim(), "mp4", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        var match = Regex.Match(preset.Name ?? string.Empty, @"mp4-(?:h264-hd|h264|remux)", RegexOptions.IgnoreCase);
        if (!match.Success || !RemoteJobPresetRegex.IsMatch(match.Value))
        {
            return null;
        }
        if (!string.IsNullOrWhiteSpace(preset.AudioCodec) && preset.AudioCodec is not ("copy" or "aac"))
        {
            return null;
        }
        return match.Value.ToLowerInvariant();
    }

    private static HttpRequestMessage CreateRemoteRequest(string baseUrl, string token, HttpMethod method, string path, string? json = null)
    {
        var req = new HttpRequestMessage(method, baseUrl.TrimEnd('/') + path);
        req.Headers.TryAddWithoutValidation("X-LWT-Internal-Secret", token);
        req.Headers.Accept.Add(new System.Net.Http.Headers.MediaTypeWithQualityHeaderValue("application/json"));
        if (json is not null)
        {
            req.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }
        return req;
    }

    private static async Task<JsonDocument?> SendRemoteAsync(HttpRequestMessage req, HttpCompletionOption option, CancellationToken ct, int timeoutSeconds)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        using var resp = await RemoteHttp.SendAsync(req, option, cts.Token);
        if (!resp.IsSuccessStatusCode)
        {
            return null;
        }
        var stream = await resp.Content.ReadAsStreamAsync(cts.Token);
        return await JsonDocument.ParseAsync(stream, cancellationToken: cts.Token);
    }

    private static bool TryGetRemoteJob(JsonDocument doc, out string state, out double progress, out string speed, out string encoder, out string fallback, out string error)
    {
        state = string.Empty;
        progress = 0;
        speed = string.Empty;
        encoder = string.Empty;
        fallback = string.Empty;
        error = string.Empty;
        if (!doc.RootElement.TryGetProperty("job", out var j) || j.ValueKind != JsonValueKind.Object)
        {
            state = string.Empty;
            return false;
        }
        state = j.TryGetProperty("state", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString() ?? string.Empty : string.Empty;
        progress = j.TryGetProperty("progress", out var p) && p.ValueKind == JsonValueKind.Number ? p.GetDouble() : 0;
        speed = j.TryGetProperty("speed", out var sp) && sp.ValueKind == JsonValueKind.String ? sp.GetString() ?? string.Empty : string.Empty;
        encoder = j.TryGetProperty("encoder", out var en) && en.ValueKind == JsonValueKind.String ? en.GetString() ?? string.Empty : string.Empty;
        fallback = j.TryGetProperty("fallbackReason", out var fb) && fb.ValueKind == JsonValueKind.String ? fb.GetString() ?? string.Empty : string.Empty;
        error = j.TryGetProperty("error", out var er) && er.ValueKind == JsonValueKind.String ? er.GetString() ?? string.Empty : string.Empty;
        return state.Length > 0;
    }

    private static void TryCancelRemoteJob(string baseUrl, string token, string remoteId)
    {
        try
        {
            using var req = CreateRemoteRequest(baseUrl, token, HttpMethod.Post, $"/v1/jobs/{remoteId}/cancel");
            req.Content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            using var _ = RemoteHttp.Send(req, HttpCompletionOption.ResponseContentRead, cts.Token);
        }
        catch
        {
            // Worker 超时 TTL 会自动回收
        }
    }

    private static void TryDeleteRemoteJob(string baseUrl, string token, string remoteId)
    {
        try
        {
            using var req = CreateRemoteRequest(baseUrl, token, HttpMethod.Delete, $"/v1/jobs/{remoteId}");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            using var _ = RemoteHttp.Send(req, HttpCompletionOption.ResponseContentRead, cts.Token);
        }
        catch
        {
            // Worker 超时 TTL 会自动回收
        }
    }

    /// <summary>
    /// 尝试通过远程 Worker 执行离线 MP4 转码。返回 true 表示任务已终态处理（成功 / 取消 / 失败已落库）；
    /// 返回 false 表示未走远程或远程失败，调用方回退本地 ffmpeg（临时文件已清理）。
    /// </summary>
    private async Task<bool> TryRunRemoteJobAsync(TranscodeJob job, TranscodePreset? preset, string finalPath, string? tempPath,
        TranscodeOutputMode mode, string logPath, CancellationToken jobStopping)
    {
        var remotePreset = ResolveRemotePreset(job, preset);
        if (remotePreset is null || remoteSourceProvider is null)
        {
            return false;
        }

        string? remoteId = null;
        string? workerBase = null;
        string? token = null;
        var log = new StringBuilder();
        try
        {
            var source = await remoteSourceProvider.CreateRemoteSourceAsync(job.SourcePath, 600, jobStopping);
            if (source is null)
            {
                return false;
            }
            workerBase = source.WorkerBaseUrl;
            token = source.AuthToken;

            var bodyObj = new System.Text.Json.Nodes.JsonObject
            {
                ["source_url"] = source.SourceUrl,
                ["preset"] = remotePreset,
                ["prefer_hw"] = job.UseHardwareAccel,
            };
            var body = bodyObj.ToJsonString();
            using var createReq = CreateRemoteRequest(workerBase, token, HttpMethod.Post, "/v1/jobs", body);
            using var createdDoc = await SendRemoteAsync(createReq, HttpCompletionOption.ResponseContentRead, jobStopping, 15);
            if (createdDoc is null || !createdDoc.RootElement.TryGetProperty("job", out var jobEl)
                || !jobEl.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.String)
            {
                logger.LogInformation("远程转码不可用，回退本地：{Source}", job.SourcePath);
                return false;
            }
            remoteId = idEl.GetString() ?? string.Empty;
            if (remoteId.Length == 0)
            {
                return false;
            }

            job.CommandLine = $"remote-transcode worker={workerBase} preset={remotePreset} job={remoteId}";
            await jobStore.UpdateAsync(job);

            var lastWrite = DateTime.MinValue;
            while (true)
            {
                await Task.Delay(1000, jobStopping);
                using var pollReq = CreateRemoteRequest(workerBase, token, HttpMethod.Get, $"/v1/jobs/{remoteId}");
                using var pollDoc = await SendRemoteAsync(pollReq, HttpCompletionOption.ResponseContentRead, jobStopping, 10);
                if (pollDoc is null || !TryGetRemoteJob(pollDoc, out var state, out var progress, out var speed, out var encoder, out var fallback, out var error))
                {
                    // 轮询异常：有限次数后回退本地
                    log.AppendLine("remote poll failed");
                    break;
                }
                if (encoder.Length > 0)
                {
                    job.UsedHardwareAccel = encoder.Contains("mediacodec", StringComparison.OrdinalIgnoreCase);
                }
                if (fallback.Length > 0)
                {
                    job.FallbackReason = fallback;
                }
                if (string.Equals(state, "completed", StringComparison.OrdinalIgnoreCase))
                {
                    return await DownloadRemoteOutputAsync(job, workerBase, token, remoteId, finalPath, tempPath, mode, logPath, log, jobStopping);
                }
                if (string.Equals(state, "failed", StringComparison.OrdinalIgnoreCase))
                {
                    log.AppendLine($"remote failed: {error}");
                    break;
                }
                if (string.Equals(state, "cancelled", StringComparison.OrdinalIgnoreCase))
                {
                    throw new OperationCanceledException(jobStopping);
                }
                if (string.Equals(state, "cancelling", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var now = DateTime.Now;
                if ((now - lastWrite).TotalSeconds >= 2)
                {
                    lastWrite = now;
                    job.Progress = Math.Clamp(progress * 100.0, 0, 99.5);
                    job.SpeedText = string.IsNullOrEmpty(speed) ? null : speed;
                    await jobStore.UpdateProgressAsync(job.Id, job.Progress, job.SpeedText);
                }
            }
        }
        catch (OperationCanceledException) when (jobStopping.IsCancellationRequested)
        {
            if (remoteId is not null && workerBase is not null && token is not null)
            {
                TryCancelRemoteJob(workerBase, token, remoteId);
            }
            throw;
        }
        catch (Exception ex)
        {
            log.AppendLine($"remote error: {ex.Message}");
        }

        // 远程失败 → 清理远端与临时文件，回退本地
        if (remoteId is not null && workerBase is not null && token is not null)
        {
            TryDeleteRemoteJob(workerBase, token, remoteId);
        }
        OutputPathPlanner.CleanupTemp(tempPath);
        try
        {
            if (File.Exists(logPath))
            {
                await File.AppendAllTextAsync(logPath, log.ToString(), jobStopping);
            }
        }
        catch { /* ignore */ }
        logger.LogWarning("远程转码失败，回退本地：{Source}", job.SourcePath);
        return false;
    }

    private async Task<bool> DownloadRemoteOutputAsync(TranscodeJob job, string workerBase, string token, string remoteId,
        string finalPath, string? tempPath, TranscodeOutputMode mode, string logPath, StringBuilder log, CancellationToken jobStopping)
    {
        var targetPath = tempPath ?? finalPath;
        try
        {
            using var dlReq = CreateRemoteRequest(workerBase, token, HttpMethod.Get, $"/v1/jobs/{remoteId}/download");
            dlReq.Headers.Accept.Clear();
            using var dlCts = CancellationTokenSource.CreateLinkedTokenSource(jobStopping);
            dlCts.CancelAfter(TimeSpan.FromMinutes(30));
            using var dlResp = await RemoteHttp.SendAsync(dlReq, HttpCompletionOption.ResponseHeadersRead, dlCts.Token);
            if (!dlResp.IsSuccessStatusCode)
            {
                log.AppendLine($"remote download HTTP {(int)dlResp.StatusCode}");
                throw new InvalidOperationException($"远程产物下载失败：HTTP {(int)dlResp.StatusCode}");
            }
            var expected = dlResp.Content.Headers.ContentLength;
            Directory.CreateDirectory(Path.GetDirectoryName(finalPath)!);
            await using (var fs = new FileStream(targetPath, FileMode.Create, FileAccess.Write, FileShare.None, 81920, useAsync: true))
            {
                await using var src = await dlResp.Content.ReadAsStreamAsync(dlCts.Token);
                await src.CopyToAsync(fs, dlCts.Token);
            }
            var size = new FileInfo(targetPath).Length;
            if (size <= 0 || (expected is > 0 && size != expected.Value))
            {
                OutputPathPlanner.CleanupTemp(targetPath);
                throw new InvalidOperationException($"远程产物校验失败：size={size}, expected={expected}");
            }
            job.Progress = 100;
            await jobStore.UpdateAsync(job);
        }
        catch (OperationCanceledException) when (jobStopping.IsCancellationRequested)
        {
            TryCancelRemoteJob(workerBase, token, remoteId);
            OutputPathPlanner.CleanupTemp(targetPath);
            throw;
        }
        catch (Exception ex)
        {
            if (!(ex is InvalidOperationException))
            {
                log.AppendLine($"remote download error: {ex.Message}");
            }
            OutputPathPlanner.CleanupTemp(targetPath);
            TryDeleteRemoteJob(workerBase, token, remoteId);
            logger.LogWarning("远程产物下载/校验失败，回退本地：{Source}", job.SourcePath);
            return false;
        }

        try
        {
            OutputPathPlanner.FinalizeOutput(finalPath, tempPath, job.SourcePath, mode);
        }
        catch (Exception ex)
        {
            OutputPathPlanner.CleanupTemp(tempPath);
            TryDeleteRemoteJob(workerBase, token, remoteId);
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, ex.Message, null);
            return true;
        }

        long outputSize = 0;
        try { outputSize = new FileInfo(finalPath).Length; } catch { }
        job.Status = (int)TranscodeJobStatus.Success;
        job.Progress = 100;
        job.SpeedText = null;
        job.OutputSizeBytes = outputSize;
        job.DurationMs = (long)(DateTime.Now - (job.StartTime ?? DateTime.Now)).TotalMilliseconds;
        job.EndTime = DateTime.Now;
        await jobStore.UpdateAsync(job);
        OutputCompleted?.Invoke(finalPath, outputSize);
        TryDeleteRemoteJob(workerBase, token, remoteId);
        logger.LogInformation("远程转码成功：{Source} → {Output}（{DurationMs}ms）", job.SourcePath, finalPath, job.DurationMs);
        return true;
    }

    /// <summary>
    /// 完整命令模式执行：直接运行 customArgs 整条 ffmpeg 命令。
    /// 不注入 -progress（进度不可用）、不做输出路径规划/替换/删除源；仅记录命令与退出码/日志。
    /// </summary>
    private async Task RunRawCommandAsync(FfmpegDetection detection, TranscodeJob job, CancellationToken jobStopping)
    {
        if (string.IsNullOrWhiteSpace(job.CustomArgs))
        {
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, "完整命令模式需填写 ffmpeg 命令", null);
            return;
        }

        if (!File.Exists(job.SourcePath))
        {
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, "源文件不存在（可能已被删除或替换）", null);
            return;
        }

        var logPath = Path.Combine(LogDirectory, $"{job.Id:N}.log");
        Directory.CreateDirectory(LogDirectory);

        job.Status = (int)TranscodeJobStatus.Running;
        job.StartTime = DateTime.Now;
        job.LogFile = logPath;
        job.Progress = 0;
        job.SpeedText = null;
        job.ErrorOutput = null;
        try
        {
            job.SourceSizeBytes = new FileInfo(job.SourcePath).Length;
        }
        catch
        {
            // 取大小失败不阻断
        }
        // 完整命令是用户自写的：从中识别是否用了硬件编码器，并提取输出路径供任务队列展示。
        var buildResult = FfmpegArgsBuilder.BuildRaw(job.CustomArgs);
        var args = buildResult.Args;
        job.CommandLine = string.Join(' ', (new[] { detection.FfmpegPath }).Concat(args));
        job.UsedHardwareAccel = buildResult.UsedHardwareAccel;
        job.OutputPath = FfmpegArgsBuilder.ExtractOutputPath(args);
        job.FallbackReason = null;
        job.FallbackFromCommand = null;
        await jobStore.UpdateAsync(job);
        logger.LogInformation("完整命令转码开始：{Command}", job.CommandLine);

        var tailBuffer = new StringBuilder();
        var (exitCode, tail) = await RunFfmpegAttemptAsync(detection.FfmpegPath, args.ToArray(), job, null, logPath, tailBuffer, jobStopping);

        if (exitCode != 0)
        {
            await SetTerminalAsync(job, TranscodeJobStatus.Failed, $"ffmpeg 退出码 {exitCode}：{tail}", tail);
            logger.LogWarning("完整命令转码失败（exit {Code}）：{Source}", exitCode, job.SourcePath);
            return;
        }

        // 完整命令模式：不更新进度百分比，仅记录成功状态。输出大小不强制（用户自写路径）
        job.Status = (int)TranscodeJobStatus.Success;
        job.Progress = 100;
        job.SpeedText = null;
        job.DurationMs = (long)(DateTime.Now - (job.StartTime ?? DateTime.Now)).TotalMilliseconds;
        job.EndTime = DateTime.Now;
        await jobStore.UpdateAsync(job);
        logger.LogInformation("完整命令转码成功：{Source}", job.SourcePath);
    }

    /// <summary>运行一次 ffmpeg（单条命令），消费进度与日志，返回 (exitCode, 日志尾部)。</summary>
    private async Task<(int ExitCode, string Tail)> RunFfmpegAttemptAsync(string ffmpegPath, string[] args, TranscodeJob job,
        double? totalSeconds, string logPath, StringBuilder tailBuffer, CancellationToken jobStopping)
    {
        tailBuffer.Clear();
        using (var process = new Process())
        {
            process.StartInfo = new ProcessStartInfo
            {
                FileName = ffmpegPath,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            };
            foreach (var arg in args)
            {
                process.StartInfo.ArgumentList.Add(arg);
            }

            await using var logStream = new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.Read);
            process.Start();

            var stdoutTask = ConsumeProgressAsync(process, job, totalSeconds, jobStopping);
            var stderrTask = ConsumeLogAsync(process, logStream, tailBuffer, jobStopping);

            try
            {
                await process.WaitForExitAsync(jobStopping);
            }
            catch (OperationCanceledException)
            {
                TryKillTree(process);
                try { await Task.WhenAll(stdoutTask, stderrTask); } catch { /* ignore */ }
                throw; // 由外层统一标记取消 / 中断并清理
            }
            await stdoutTask;
            await stderrTask;
            return (process.ExitCode, Tail(tailBuffer));
        }
    }

    // ---------- 进度 / 日志消费 ----------

    private async Task ConsumeProgressAsync(Process process, TranscodeJob job, double? totalSeconds, CancellationToken stopping)
    {
        double lastSeconds = 0;
        var lastWrite = DateTime.MinValue;
        string? lastSpeed = null;

        try
        {
            // 不用 EndOfStream（同步属性会阻塞），直接循环 ReadLineAsync 直到流关闭返回 null
            while (await process.StandardOutput.ReadLineAsync(stopping) is { } line)
            {
                if (line.StartsWith("out_time=", StringComparison.Ordinal) && TimeSpan.TryParse(line[9..], System.Globalization.CultureInfo.InvariantCulture, out var time))
                {
                    lastSeconds = Math.Max(0, time.TotalSeconds);
                }
                else if (line.StartsWith("out_time_ms=", StringComparison.Ordinal) && double.TryParse(line[12..], System.Globalization.CultureInfo.InvariantCulture, out var micros))
                {
                    // ffmpeg 的 out_time_ms 实为微秒（历史命名问题）
                    lastSeconds = Math.Max(0, micros / 1_000_000);
                }
                else if (line.StartsWith("speed=", StringComparison.Ordinal))
                {
                    lastSpeed = line[6..].Trim();
                }

                var now = DateTime.Now;
                if ((now - lastWrite).TotalSeconds < 2)
                {
                    continue;
                }
                lastWrite = now;
                job.SpeedText = lastSpeed;
                job.Progress = totalSeconds is > 0 ? Math.Clamp(100.0 * lastSeconds / totalSeconds.Value, 0, 99.5) : 0;
                await jobStore.UpdateProgressAsync(job.Id, job.Progress, job.SpeedText);
            }
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch
        {
            // 进度流异常不影响转码本体
        }
    }

    private static async Task ConsumeLogAsync(Process process, FileStream logStream, StringBuilder tail, CancellationToken stopping)
    {
        try
        {
            while (await process.StandardError.ReadLineAsync(stopping) is { } line)
            {
                var bytes = Encoding.UTF8.GetBytes(line + "\n");
                await logStream.WriteAsync(bytes, stopping);
                AppendTail(tail, line);
            }
        }
        catch (OperationCanceledException)
        {
            // 正常取消
        }
        catch
        {
            // 日志流异常不影响转码本体
        }
    }

    private static readonly object TailLock = new();

    private static void AppendTail(StringBuilder tail, string line)
    {
        lock (TailLock)
        {
            tail.AppendLine(line);
            if (tail.Length > 16 * 1024)
            {
                tail.Remove(0, tail.Length - 16 * 1024);
            }
        }
    }

    private static string Tail(StringBuilder tail)
    {
        lock (TailLock)
        {
            var text = tail.ToString().Trim();
            return text.Length > 1800 ? text[^1800..] : text;
        }
    }

    // ---------- 状态与工具 ----------

    private async Task SetTerminalAsync(TranscodeJob job, TranscodeJobStatus status, string? message, string? tail)
    {
        job.Status = (int)status;
        job.SpeedText = null;
        job.ErrorOutput = message ?? tail;
        job.DurationMs = job.StartTime is { } start ? (long)(DateTime.Now - start).TotalMilliseconds : null;
        job.EndTime = DateTime.Now;
        await jobStore.UpdateAsync(job);
    }

    private async Task<double?> ProbeDurationAsync(string path, string? ffprobePath)
    {
        if (string.IsNullOrEmpty(ffprobePath))
        {
            return null;
        }
        try
        {
            using var process = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = ffprobePath,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                },
            };
            process.StartInfo.ArgumentList.Add("-v");
            process.StartInfo.ArgumentList.Add("error");
            process.StartInfo.ArgumentList.Add("-show_entries");
            process.StartInfo.ArgumentList.Add("format=duration");
            process.StartInfo.ArgumentList.Add("-of");
            process.StartInfo.ArgumentList.Add("default=noprint_wrappers=1:nokey=1");
            process.StartInfo.ArgumentList.Add(path);

            process.Start();
            using var timeoutCts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            try
            {
                await process.WaitForExitAsync(timeoutCts.Token);
            }
            catch (OperationCanceledException)
            {
                TryKillTree(process);
                return null;
            }
            if (process.ExitCode != 0)
            {
                return null;
            }
            var text = (await process.StandardOutput.ReadToEndAsync()).Trim();
            return double.TryParse(text, System.Globalization.CultureInfo.InvariantCulture, out var seconds) && seconds > 0 ? seconds : null;
        }
        catch
        {
            return null;
        }
    }

    private static void TryKillTree(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // 进程可能恰好在杀掉前退出
        }
    }

}
