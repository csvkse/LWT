using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

namespace LinuxWebTool.WebHost.Shared.Middleware;

/// <summary>
/// 活动 HTTP 请求计数中间件：为 L3 空闲窗口判定提供实时请求数，
/// 排除健康检查、指标采集以及自更新状态查询接口本身。
/// </summary>
public sealed class ActiveRequestCounterMiddleware(RequestDelegate next, IActiveRequestTracker tracker)
{
    private static readonly string[] ExcludedPaths =
    [
        "/health",
        "/api/Metrics",
        "/api/SelfUpdate/status",
        "/api/SelfUpdate/workloads",
    ];

    public async Task InvokeAsync(HttpContext context)
    {
        if (IsExcluded(context.Request.Path))
        {
            await next(context);
            return;
        }

        using var _ = tracker.Track();
        await next(context);
    }

    private static bool IsExcluded(PathString path)
    {
        var value = (path.Value ?? string.Empty).TrimEnd('/');
        foreach (var excluded in ExcludedPaths)
        {
            if (string.Equals(value, excluded, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }
}
