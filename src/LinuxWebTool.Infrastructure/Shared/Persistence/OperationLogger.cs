using System.Threading.Channels;

namespace LinuxWebTool.Infrastructure.Shared.Persistence;

/// <summary>操作日志写入接口（控制器 / 服务层在关键动作后调用）。</summary>
public interface IOperationLogger
{
    Task LogAsync(string action, string targetType, string targetName, string? detail = null, bool success = true, string? clientIp = null);
}

/// <summary>
/// 操作日志默认实现：通过有界内存队列异步批量落盘至 SQLite operation_log 表，
/// 避免审计表写入锁竞争阻塞登录等关键请求链路。
/// </summary>
public sealed class OperationLogger : IOperationLogger, IDisposable
{
    private const int QueueCapacity = 2048;

    private readonly OperationLogStore _store;
    private readonly ILogger<OperationLogger> _logger;
    private readonly Channel<OperationLog> _channel;
    private readonly Task _drainTask;
    private long _droppedCount;

    public OperationLogger(OperationLogStore store, ILogger<OperationLogger> logger)
    {
        _store = store;
        _logger = logger;
        _channel = Channel.CreateBounded<OperationLog>(new BoundedChannelOptions(QueueCapacity)
        {
            SingleReader = true,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.DropOldest,
        });
        // 使用独立后台线程，避免 SQLite 同步 busy_timeout 等待占用 ThreadPool 线程导致登录等关键路径饥饿
        _drainTask = Task.Factory.StartNew(
            () => DrainAsync().GetAwaiter().GetResult(),
            CancellationToken.None,
            TaskCreationOptions.LongRunning,
            TaskScheduler.Default);
    }

    public Task LogAsync(string action, string targetType, string targetName, string? detail = null, bool success = true, string? clientIp = null)
    {
        var entry = new OperationLog
        {
            Action = action,
            TargetType = targetType,
            TargetName = targetName,
            Detail = detail,
            ClientIp = clientIp,
            Success = success,
        };

        if (!_channel.Writer.TryWrite(entry))
        {
            var dropped = Interlocked.Increment(ref _droppedCount);
            if (dropped == 1 || dropped % 100 == 0)
            {
                _logger.LogWarning("操作日志队列已关闭或无法入队（累计丢弃 {Dropped} 条）：{Action} {TargetType} {TargetName}",
                    dropped, action, targetType, targetName);
            }
        }

        return Task.CompletedTask;
    }

    private async Task DrainAsync()
    {
        try
        {
            await foreach (var entry in _channel.Reader.ReadAllAsync())
            {
                try
                {
                    await _store.InsertAsync(entry);
                }
                catch (Exception ex)
                {
                    // 审计日志写失败不应阻断业务，但必须留下程序日志。
                    _logger.LogError(ex, "操作日志写入失败：{Action} {TargetType} {TargetName}",
                        entry.Action, entry.TargetType, entry.TargetName);
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "操作日志后台写入循环异常退出");
        }
    }

    public void Dispose()
    {
        _channel.Writer.TryComplete();
        try
        {
            _drainTask.Wait(TimeSpan.FromMilliseconds(500));
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "操作日志后台队列关闭等待异常");
        }
    }
}
