using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Metrics;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.WebHost.MinimalApi;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace LinuxWebTool.WebHost.Features.RemoteHost.Routes;

[ApiController]
[Authorize]
[Route("api/[controller]")]
public sealed class RemoteHostMetricsController(
    RemoteHostStore store,
    RemoteHostMetricsService metricsService) : MinimalApi.ControllerBase
{
    private ApiKeyEntity? CurrentApiKey => HttpContext?.Items["CurrentApiKey"] as ApiKeyEntity;

    private IResult? GuardHostAccess(string hostId)
    {
        if (CurrentApiKey is not { } apiKey) return null;
        return ApiKeyPermissionMatrix.CanAccessRemoteHost(apiKey.AllowRemoteHosts, apiKey.AllowedHostIds, hostId)
            ? null
            : StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("无权访问该远程主机"));
    }

    [HttpGet("{id}/Metrics")]
    public async Task<IResult> GetHostMetrics(string id)
    {
        if (GuardHostAccess(id) is { } denied) return denied;
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程主机不存在"));
        var snapshot = await metricsService.GetSnapshotAsync(entity, force: false, HttpContext.RequestAborted);
        return Ok(snapshot);
    }

    [HttpGet("Metrics")]
    public async Task<IResult> GetMetrics([FromQuery] string? ids)
    {
        var idList = (ids ?? string.Empty)
            .Split([',', ';', ' ', '\t', '\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (idList.Count == 0) return Ok(new List<RemoteHostMetricsSnapshot>());
        if (idList.Count > 20) return BadRequest(new MessageResponse("单次最多查询 20 台主机的指标摘要"));

        var snapshots = new List<RemoteHostMetricsSnapshot>();
        foreach (var id in idList)
        {
            if (GuardHostAccess(id) is not null) continue;
            var entity = await store.GetByIdAsync(id);
            if (entity is null) continue;
            snapshots.Add(await metricsService.GetSnapshotAsync(entity, force: false, HttpContext.RequestAborted));
        }
        return Ok(snapshots);
    }
}
