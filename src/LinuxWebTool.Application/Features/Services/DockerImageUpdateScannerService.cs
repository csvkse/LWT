using System.Globalization;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Application.Features.Services;

/// <summary>
/// Docker 镜像更新扫描服务：
/// - 每日按配置时间（默认 03:30）自动扫描；
/// - 支持手动全量 / 单容器扫描，SemaphoreSlim 防并发重入；
/// - 扫描结果与定时配置持久化到数据卷 JSON（docker-image-updates.json）。
/// </summary>
public sealed class DockerImageUpdateScannerService : BackgroundService, IDockerImageUpdateScannerService
{
    private const string DefaultDailyTime = "03:30";
    private readonly IDockerEngineAdapter _dockerAdapter;
    private readonly ILogger<DockerImageUpdateScannerService> _logger;
    private readonly string _stateFilePath;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _scanGate = new(1, 1);
    private readonly object _stateGate = new();

    private bool _loaded;
    private DockerImageScanSchedule _schedule = new();
    private List<DockerImageUpdateItem> _items = [];
    private DateTimeOffset? _lastCheckedAt;
    private string? _lastError;

    public DockerImageUpdateScannerService(
        IDockerEngineAdapter dockerAdapter,
        ILogger<DockerImageUpdateScannerService> logger,
        string stateFilePath,
        TimeProvider? timeProvider = null)
    {
        _dockerAdapter = dockerAdapter;
        _logger = logger;
        _stateFilePath = stateFilePath;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public DockerImageUpdateReport GetReport()
    {
        lock (_stateGate)
        {
            EnsureLoadedLocked();
            var nowLocal = _timeProvider.GetLocalNow();
            return BuildReportLocked(nowLocal, _scanGate.CurrentCount == 0);
        }
    }

    public async Task<DockerImageUpdateReport> ScanNowAsync(string? containerId = null, CancellationToken cancellationToken = default)
    {
        if (!await _scanGate.WaitAsync(0, cancellationToken))
        {
            lock (_stateGate)
            {
                EnsureLoadedLocked();
                return BuildReportLocked(_timeProvider.GetLocalNow(), scanning: true) with
                {
                    Error = "已有镜像更新扫描任务正在执行，请稍后再试"
                };
            }
        }

        try
        {
            var filter = (containerId ?? "").Trim();
            IReadOnlyList<DockerImageUpdateItem> fresh;
            try
            {
                fresh = await _dockerAdapter.CheckImageUpdatesAsync(filter.Length == 0 ? null : filter, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Docker image update scan failed");
                lock (_stateGate)
                {
                    EnsureLoadedLocked();
                    _lastError = "镜像更新扫描失败: " + ex.Message;
                    SaveLocked();
                    return BuildReportLocked(_timeProvider.GetLocalNow(), scanning: true);
                }
            }

            lock (_stateGate)
            {
                EnsureLoadedLocked();
                _lastCheckedAt = _timeProvider.GetUtcNow();
                _lastError = null;
                if (filter.Length == 0)
                {
                    _items = fresh.ToList();
                }
                else if (fresh.Count == 0)
                {
                    _lastError = $"未找到容器 [{filter}] 或未获取到镜像信息";
                }
                else
                {
                    _items.RemoveAll(i => IdMatches(i.ContainerId, filter));
                    _items.AddRange(fresh);
                }
                SaveLocked();
            }

            return GetReport();
        }
        finally
        {
            _scanGate.Release();
        }
    }

    public Task<DockerImageScanSchedule> UpdateScheduleAsync(
        DockerImageScanSchedule schedule,
        CancellationToken cancellationToken = default)
    {
        if (schedule == null) throw new ArgumentException("定时配置不能为空", nameof(schedule));
        if (!TryNormalizeDailyTime(schedule.DailyTime, out var normalizedTime))
        {
            throw new ArgumentException("DailyTime 必须为 HH:mm 格式（00:00 ~ 23:59）", nameof(schedule));
        }

        var normalized = new DockerImageScanSchedule
        {
            Enabled = schedule.Enabled,
            DailyTime = normalizedTime
        };

        lock (_stateGate)
        {
            EnsureLoadedLocked();
            _schedule = normalized;
            SaveLocked();
        }
        return Task.FromResult(normalized);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            DockerImageScanSchedule schedule;
            lock (_stateGate)
            {
                EnsureLoadedLocked();
                schedule = _schedule;
            }

            if (!schedule.Enabled)
            {
                if (!await SafeDelayAsync(TimeSpan.FromSeconds(30), stoppingToken)) break;
                continue;
            }

            var now = _timeProvider.GetLocalNow();
            var next = ComputeNextScheduledAt(now, schedule.DailyTime);
            var wait = next - now;
            if (wait < TimeSpan.Zero) wait = TimeSpan.Zero;
            if (wait > TimeSpan.FromSeconds(30)) wait = TimeSpan.FromSeconds(30);

            if (!await SafeDelayAsync(wait, stoppingToken)) break;

            var current = _timeProvider.GetLocalNow();
            if (current < next) continue;

            try
            {
                var report = await ScanNowAsync(null, stoppingToken);
                _logger.LogInformation("Scheduled docker image update scan completed: total={Total}, updates={Updates}",
                    report.TotalCount, report.UpdateAvailableCount);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Scheduled docker image update scan failed");
            }
        }
    }

    private async Task<bool> SafeDelayAsync(TimeSpan delay, CancellationToken stoppingToken)
    {
        try
        {
            if (delay <= TimeSpan.Zero) delay = TimeSpan.FromMilliseconds(200);
            await Task.Delay(delay, _timeProvider, stoppingToken);
            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
    }

    private DockerImageUpdateReport BuildReportLocked(DateTimeOffset nowLocal, bool scanning)
    {
        var next = _schedule.Enabled ? ComputeNextScheduledAt(nowLocal, _schedule.DailyTime) : (DateTimeOffset?)null;
        return new DockerImageUpdateReport
        {
            LastCheckedAt = _lastCheckedAt,
            NextScheduledAt = next,
            Scanning = scanning,
            Schedule = _schedule,
            Items = _items.ToList(),
            TotalCount = _items.Count,
            UpdateAvailableCount = _items.Count(i => i.Status == DockerImageUpdateStatus.UpdateAvailable),
            Error = _lastError
        };
    }

    private void EnsureLoadedLocked()
    {
        if (_loaded) return;
        _loaded = true;
        try
        {
            if (!File.Exists(_stateFilePath)) return;
            var json = File.ReadAllText(_stateFilePath);
            var state = JsonSerializer.Deserialize(json, DockerImageUpdateJsonContext.Default.DockerImageUpdatePersistedState);
            if (state == null) return;
            _lastCheckedAt = state.LastCheckedAt;
            _lastError = state.Error;
            _items = state.Items ?? [];
            _schedule = NormalizeSchedule(state.Schedule);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to load docker image update state from {Path}", _stateFilePath);
        }
    }

    private void SaveLocked()
    {
        try
        {
            var dir = Path.GetDirectoryName(_stateFilePath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var state = new DockerImageUpdatePersistedState
            {
                LastCheckedAt = _lastCheckedAt,
                Schedule = _schedule,
                Items = _items,
                Error = _lastError
            };
            var json = JsonSerializer.Serialize(state, DockerImageUpdateJsonContext.Default.DockerImageUpdatePersistedState);
            var temp = _stateFilePath + ".tmp";
            File.WriteAllText(temp, json);
            File.Move(temp, _stateFilePath, overwrite: true);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to persist docker image update state to {Path}", _stateFilePath);
        }
    }

    private static DockerImageScanSchedule NormalizeSchedule(DockerImageScanSchedule? schedule)
    {
        if (schedule == null) return new DockerImageScanSchedule();
        return new DockerImageScanSchedule
        {
            Enabled = schedule.Enabled,
            DailyTime = TryNormalizeDailyTime(schedule.DailyTime, out var normalized) ? normalized : DefaultDailyTime
        };
    }

    /// <summary>
    /// 校验并规范化 HH:mm（24 小时制）每日执行时间。
    /// </summary>
    public static bool TryNormalizeDailyTime(string? dailyTime, out string normalized)
    {
        normalized = DefaultDailyTime;
        var raw = (dailyTime ?? "").Trim();
        if (raw.Length == 0) return false;
        if (!TimeOnly.TryParseExact(raw, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed))
        {
            return false;
        }
        normalized = parsed.ToString("HH:mm", CultureInfo.InvariantCulture);
        return true;
    }

    public static DateTimeOffset ComputeNextScheduledAt(DateTimeOffset localNow, string? dailyTime)
    {
        if (!TryNormalizeDailyTime(dailyTime, out var normalized))
        {
            normalized = DefaultDailyTime;
        }
        var t = TimeOnly.ParseExact(normalized, "HH:mm", CultureInfo.InvariantCulture);
        var candidate = new DateTimeOffset(localNow.Year, localNow.Month, localNow.Day, t.Hour, t.Minute, 0, localNow.Offset);
        if (candidate <= localNow) candidate = candidate.AddDays(1);
        return candidate;
    }

    private static bool IdMatches(string? fullId, string filter)
    {
        var id = (fullId ?? "").Trim();
        if (id.Length == 0) return false;
        if (string.Equals(id, filter, StringComparison.OrdinalIgnoreCase)) return true;
        if (filter.Length >= 6 && id.StartsWith(filter, StringComparison.OrdinalIgnoreCase)) return true;
        return filter.Length >= 12 && filter.StartsWith(id, StringComparison.OrdinalIgnoreCase);
    }
}
