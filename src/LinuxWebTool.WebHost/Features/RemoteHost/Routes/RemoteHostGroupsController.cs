using System.Diagnostics;
using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Status;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.MinimalApi;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace LinuxWebTool.WebHost.Features.RemoteHost.Routes;

[ApiController]
[Authorize]
[Route("api/[controller]")]
public sealed class RemoteHostGroupsController(
    RemoteHostStore store,
    RemoteHostGroupStore groupStore,
    RemoteHostClientFactory factory,
    RemoteHostStatusService statusService,
    IOperationLogger operationLogger,
    ILogger<RemoteHostGroupsController> logger,
    IConfiguration configuration) : MinimalApi.ControllerBase
{
    private ApiKeyEntity? CurrentApiKey => HttpContext?.Items["CurrentApiKey"] as ApiKeyEntity;

    private IResult? RequireRemoteHostsScope()
    {
        if (CurrentApiKey is { } apiKey && !apiKey.AllowRemoteHosts)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("API Key 无权访问远程主机"));
        }
        return null;
    }

    private static RemoteHostGroupItemResponse ToDto(RemoteHostGroupEntity e)
        => new(e.Id, e.Name, e.SortOrder, e.CreatedAt, e.UpdatedAt);

    [HttpGet("Groups")]
    public async Task<IResult> ListGroups()
    {
        if (RequireRemoteHostsScope() is { } denied) return denied;
        var groups = await groupStore.GetAllAsync();
        return Ok(groups.Select(ToDto).ToList());
    }

    [HttpPost("Groups")]
    public async Task<IResult> CreateGroup([FromBody] SaveRemoteHostGroupRequest request)
    {
        if (RequireRemoteHostsScope() is { } denied) return denied;
        var name = request.Name?.Trim();
        if (string.IsNullOrWhiteSpace(name) || name.Length > 64)
        {
            return BadRequest(new MessageResponse("分组名称不能为空且长度不超过 64"));
        }
        if ((await groupStore.GetAllAsync()).Any(g => string.Equals(g.Name, name, StringComparison.OrdinalIgnoreCase)))
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse("分组名称已存在"));
        }
        var entity = new RemoteHostGroupEntity
        {
            Id = Guid.NewGuid().ToString("N"),
            Name = name,
            SortOrder = request.SortOrder,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };
        await groupStore.InsertAsync(entity);
        await operationLogger.LogAsync("创建远程主机分组", "远程运维", entity.Name, entity.Id, clientIp: HttpContext.GetClientIp());
        return Ok(ToDto(entity));
    }

    [HttpPut("Groups/{id}")]
    public async Task<IResult> UpdateGroup(string id, [FromBody] SaveRemoteHostGroupRequest request)
    {
        if (RequireRemoteHostsScope() is { } denied) return denied;
        var entity = await groupStore.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("分组不存在"));
        var name = request.Name?.Trim();
        if (string.IsNullOrWhiteSpace(name) || name.Length > 64)
        {
            return BadRequest(new MessageResponse("分组名称不能为空且长度不超过 64"));
        }
        entity.Name = name;
        entity.SortOrder = request.SortOrder;
        entity.UpdatedAt = DateTime.UtcNow;
        await groupStore.UpdateAsync(entity);
        return Ok(ToDto(entity));
    }

    [HttpDelete("Groups/{id}")]
    public async Task<IResult> DeleteGroup(string id)
    {
        if (RequireRemoteHostsScope() is { } denied) return denied;
        var entity = await groupStore.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("分组不存在"));
        await groupStore.DeleteAsync(id);
        var hosts = await store.GetAllAsync();
        foreach (var host in hosts.Where(h => string.Equals(h.GroupId, id, StringComparison.OrdinalIgnoreCase)))
        {
            host.GroupId = null;
            host.UpdatedAt = DateTime.UtcNow;
            await store.UpdateAsync(host);
        }
        await operationLogger.LogAsync("删除远程主机分组", "远程运维", entity.Name, entity.Id, clientIp: HttpContext.GetClientIp());
        return Ok(new MessageResponse("分组已删除"));
    }

    [HttpPost("Sort")]
    public async Task<IResult> Sort([FromBody] SortRemoteHostsRequest request)
    {
        if (RequireRemoteHostsScope() is { } denied) return denied;
        var items = request.Items ?? [];
        if (items.Count == 0) return BadRequest(new MessageResponse("排序列表不能为空"));
        if (items.Count > 100) return BadRequest(new MessageResponse("单次最多更新 100 台主机排序"));
        if (CurrentApiKey is { } apiKey && items.Any(i => !ApiKeyPermissionMatrix.CanAccessRemoteHost(apiKey.AllowRemoteHosts, apiKey.AllowedHostIds, i.Id)))
        {
            return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("无权操作部分远程主机"));
        }
        await store.UpdateSortOrdersAsync(items.Select(i => (i.Id, i.SortOrder)).ToList());
        return Ok(new MessageResponse("排序已更新"));
    }

    [HttpPost("TestBatch")]
    public async Task<IResult> TestBatch([FromBody] TestRemoteHostBatchRequest request)
    {
        if (RequireRemoteHostsScope() is { } denied) return denied;
        var requestedIds = (request.HostIds ?? [])
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        List<RemoteHostEntity> hosts;
        if (requestedIds.Count == 0)
        {
            hosts = (await store.GetAllAsync()).Where(h => h.Enabled).ToList();
            if (CurrentApiKey is { } key)
            {
                hosts = hosts.Where(h => ApiKeyPermissionMatrix.CanAccessRemoteHost(key.AllowRemoteHosts, key.AllowedHostIds, h.Id)).ToList();
            }
        }
        else
        {
            if (requestedIds.Count > 50) return BadRequest(new MessageResponse("单次最多探测 50 台主机"));
            if (CurrentApiKey is { } apiKey && requestedIds.Any(id => !ApiKeyPermissionMatrix.CanAccessRemoteHost(apiKey.AllowRemoteHosts, apiKey.AllowedHostIds, id)))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("无权探测部分远程主机"));
            }
            hosts = [];
            foreach (var id in requestedIds)
            {
                var entity = await store.GetByIdAsync(id);
                if (entity is not null) hosts.Add(entity);
            }
        }

        var concurrency = new SemaphoreSlim(Math.Clamp(ReadPositiveInt(configuration, "RemoteHosts:AliveProbeMaxConcurrency", 6), 1, 16));
        var results = await Task.WhenAll(hosts.Select(async host =>
        {
            await concurrency.WaitAsync(HttpContext.RequestAborted);
            try
            {
                if (!request.Auth)
                {
                    var snapshot = await statusService.ProbeAsync(host, force: true, HttpContext.RequestAborted);
                    return new RemoteHostProbeItem(host.Id, snapshot.Status.ToWireString(), snapshot.Status == RemoteHostReachability.Online, snapshot.LatencyMs, snapshot.StatusText, snapshot.CheckedAt);
                }

                var sw = Stopwatch.StartNew();
                try
                {
                    await using var adapter = factory.CreateAdapter(host);
                    using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
                    cts.CancelAfter(TimeSpan.FromSeconds(10));
                    var ok = await adapter.TestConnectionAsync(cts.Token);
                    sw.Stop();
                    statusService.SetAuthProbeResult(host.Id, ok, ok ? (int)sw.ElapsedMilliseconds : null, ok ? null : "连接或身份认证失败");
                    if (ok) await store.TouchConnectedAsync(host.Id);
                    return new RemoteHostProbeItem(host.Id, ok ? "online" : "authFailed", ok, ok ? (int)sw.ElapsedMilliseconds : null,
                        ok ? "认证成功" : "连接或身份认证失败", DateTimeOffset.UtcNow);
                }
                catch (Exception ex)
                {
                    sw.Stop();
                    logger.LogDebug(ex, "批量认证探测失败: {HostId}", host.Id);
                    return new RemoteHostProbeItem(host.Id, "offline", false, null, "连接失败", DateTimeOffset.UtcNow);
                }
            }
            finally
            {
                concurrency.Release();
            }
        }));

        return Ok(new TestRemoteHostBatchResponse(results.ToList()));
    }

    private static int ReadPositiveInt(IConfiguration configuration, string key, int fallback) =>
        int.TryParse(configuration[key], out var value) && value > 0 ? value : fallback;
}
