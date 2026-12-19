using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Shared.Routes;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 远程节点配置同步控制器（与 NodesController 共享 /api/Nodes 路由空间，保持单一职责）。
/// 包含：
/// - 节点自身受控端点（/api/Nodes/self/config-sync/*，经 /_agent/invoke/ 调用）
/// - 主控编排端点（/api/Nodes/{id}/config-sync/*，复用 NodeOpsConfirmService 确认令牌）
/// </summary>
[ApiController]
[Route("api/Nodes")]
[Authorize]
public sealed class NodeConfigSyncController(
    ManagedNodeStore store,
    NodeConfigSyncEngine engine,
    NodeConfigSyncArchive archive,
    NodeConfigSyncService syncService,
    NodeOpsConfirmService nodeOpsConfirm,
    AgentNodeIdentity identity,
    IOperationLogger operationLogger) : MinimalApi.ControllerBase
{
    #region 节点自身端点（供主控端经 /_agent/invoke/ 调用）

    [HttpGet("self/config-sync/catalog")]
    public IResult SelfCatalog()
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Results.Json(engine.GetCatalog(identity.NodeId), AppJsonSerializerContext.Default.ConfigSyncCatalogResponse);
    }

    [HttpPost("self/config-sync/export")]
    public IResult SelfExport([FromBody] ConfigSyncExportRequest? request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var bundle = engine.ExportBundle(identity.NodeId, request ?? new ConfigSyncExportRequest());
        return Results.Json(bundle, AppJsonSerializerContext.Default.ConfigSyncBundle);
    }

    [HttpPost("self/config-sync/preview")]
    public IResult SelfPreview([FromBody] ConfigSyncSelfPreviewRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var preview = engine.Preview(identity.NodeId, request.Bundle, request.Mode, request.ConflictDecisions);
        return Results.Json(preview, AppJsonSerializerContext.Default.ConfigSyncPreviewResponse);
    }

    [HttpPost("self/config-sync/apply")]
    public async Task<IResult> SelfApply([FromBody] ConfigSyncSelfApplyRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        try
        {
            var result = await engine.ApplyAsync(identity.NodeId, request, HttpContext.RequestAborted);
            await operationLogger.LogAsync("节点配置同步写入", "节点管理", identity.NodeId, result.Message, result.Success, HttpContext.GetClientIp());
            return Results.Json(result, AppJsonSerializerContext.Default.ConfigSyncApplyResponse);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpGet("self/config-sync/snapshots")]
    public IResult SelfSnapshots()
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var list = engine.ListSnapshots().ToList();
        return Results.Json(list, AppJsonSerializerContext.Default.ListConfigSyncSnapshotInfo);
    }

    [HttpPost("self/config-sync/rollback")]
    public async Task<IResult> SelfRollback([FromBody] ConfigSyncRollbackRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        try
        {
            var result = await engine.RollbackAsync(request.SnapshotId, request.RestartAffectedPlugins, HttpContext.RequestAborted);
            await operationLogger.LogAsync("节点配置同步回滚", "节点管理", identity.NodeId, result.Message, result.Success, HttpContext.GetClientIp());
            return Results.Json(result, AppJsonSerializerContext.Default.ConfigSyncRollbackResponse);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpGet("self/config-sync/runtime-archive")]
    public async Task SelfExportRuntimeArchive(
        [FromQuery] bool includeRuntime = true,
        [FromQuery] bool includeRootAgents = true,
        [FromQuery] string? pluginIds = null)
    {
        if (IsApiKeyPrincipal())
        {
            Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        var ids = string.IsNullOrWhiteSpace(pluginIds)
            ? null
            : pluginIds.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
        Response.ContentType = "application/gzip";
        Response.Headers["Content-Disposition"] = "attachment; filename=\"lwt-runtime-sync.tar.gz\"";
        await archive.ExportRuntimeArchiveAsync(Response.Body, includeRuntime, includeRootAgents, ids, HttpContext.RequestAborted);
    }

    [HttpPost("self/config-sync/runtime-archive")]
    [RequestSizeLimit(4L * 1024 * 1024 * 1024)] // 4 GiB cap for P3 streaming runtime sync
    public async Task<IResult> SelfImportRuntimeArchive()
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var result = await archive.ImportRuntimeArchiveAsync(Request.Body, HttpContext.RequestAborted);
        await operationLogger.LogAsync("节点运行时流式同步写入", "节点管理", identity.NodeId, result.Message, result.Success, HttpContext.GetClientIp());
        return Results.Json(result, AppJsonSerializerContext.Default.ConfigSyncRuntimeStreamResult);
    }

    #endregion

    #region 主控编排端点（前端控制台调用）

    [HttpGet("config-sync/local-catalog")]
    public IResult GetLocalCatalog()
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Results.Json(engine.GetCatalog(identity.NodeId), AppJsonSerializerContext.Default.ConfigSyncCatalogResponse);
    }

    [HttpGet("{id}/config-sync/remote-catalog")]
    public async Task<IResult> GetRemoteCatalog(string id)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));
        try
        {
            var cat = await syncService.GetRemoteCatalogAsync(entity, HttpContext.RequestAborted);
            return Results.Json(cat, AppJsonSerializerContext.Default.ConfigSyncCatalogResponse);
        }
        catch (NodeOpsException ex)
        {
            return StatusCode(ex.StatusCode, new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/config-sync/preview")]
    public async Task<IResult> PreviewSync(string id, [FromBody] NodeConfigSyncPreviewRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));
        try
        {
            var preview = await syncService.PreviewAsync(entity, request, HttpContext.RequestAborted);
            return Results.Json(preview, AppJsonSerializerContext.Default.ConfigSyncPreviewResponse);
        }
        catch (NodeOpsException ex)
        {
            return StatusCode(ex.StatusCode, new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/config-sync/apply")]
    public async Task<IResult> ApplySync(string id, [FromBody] NodeConfigSyncApplyRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var mode = NodeConfigSyncSchema.NormalizeMode(request.Mode);
        var confirmAction = $"config-sync-{mode}";
        var expectedRisk = mode == ConfigSyncConstants.ModeReplaceFull ? "L3" : "L2";
        var validation = nodeOpsConfirm.ValidateAndConsume(request.ConfirmToken, entity.Id, confirmAction, expectedRisk);
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        try
        {
            var result = await syncService.ApplyAsync(entity, request, HttpContext.RequestAborted);
            await operationLogger.LogAsync("远程节点配置同步", "节点管理", entity.Name,
                $"方向={request.Direction} 模式={mode} {result.Message}", result.Success, HttpContext.GetClientIp());
            return Results.Json(result, AppJsonSerializerContext.Default.ConfigSyncApplyResponse);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
        catch (NodeOpsException ex)
        {
            await operationLogger.LogAsync("远程节点配置同步", "节点管理", entity.Name, ex.Message, false, HttpContext.GetClientIp());
            return StatusCode(ex.StatusCode, new MessageResponse(ex.Message));
        }
    }

    [HttpGet("{id}/config-sync/snapshots")]
    public async Task<IResult> ListSnapshots(string id, [FromQuery] string? direction = null)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));
        try
        {
            var list = (await syncService.ListSnapshotsAsync(entity, direction, HttpContext.RequestAborted)).ToList();
            return Results.Json(list, AppJsonSerializerContext.Default.ListConfigSyncSnapshotInfo);
        }
        catch (NodeOpsException ex)
        {
            return StatusCode(ex.StatusCode, new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/config-sync/rollback")]
    public async Task<IResult> RollbackSync(string id, [FromBody] ConfigSyncRollbackRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var validation = nodeOpsConfirm.ValidateAndConsume(request.ConfirmToken, entity.Id, "config-sync-rollback", "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        try
        {
            var result = await syncService.RollbackAsync(entity, request, HttpContext.RequestAborted);
            await operationLogger.LogAsync("远程节点配置同步回滚", "节点管理", entity.Name, result.Message, result.Success, HttpContext.GetClientIp());
            return Results.Json(result, AppJsonSerializerContext.Default.ConfigSyncRollbackResponse);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
        catch (NodeOpsException ex)
        {
            return StatusCode(ex.StatusCode, new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/config-sync/runtime-stream")]
    public async Task<IResult> TransferRuntimeStream(string id, [FromBody] ConfigSyncRuntimeStreamRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var validation = nodeOpsConfirm.ValidateAndConsume(request.ConfirmToken, entity.Id, "config-sync-runtime", "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        try
        {
            var result = await syncService.TransferRuntimeStreamAsync(entity, request, HttpContext.RequestAborted);
            await operationLogger.LogAsync("远程节点运行时流式同步", "节点管理", entity.Name, result.Message, result.Success, HttpContext.GetClientIp());
            return Results.Json(result, AppJsonSerializerContext.Default.ConfigSyncRuntimeStreamResult);
        }
        catch (NodeOpsException ex)
        {
            return StatusCode(ex.StatusCode, new MessageResponse(ex.Message));
        }
    }

    #endregion

    private bool IsApiKeyPrincipal() =>
        string.Equals(User.FindFirst("auth_type")?.Value, "api_key", StringComparison.OrdinalIgnoreCase);

    private IResult ApiKeyForbidden() =>
        Results.Json(new MessageResponse("API Key 不允许执行节点配置同步操作，请使用管理员登录会话"),
            AppJsonSerializerContext.Default.MessageResponse, statusCode: StatusCodes.Status403Forbidden);

    private IResult BadRequest(MessageResponse resp) =>
        Results.Json(resp, AppJsonSerializerContext.Default.MessageResponse, statusCode: StatusCodes.Status400BadRequest);

    private IResult NotFound(MessageResponse resp) =>
        Results.Json(resp, AppJsonSerializerContext.Default.MessageResponse, statusCode: StatusCodes.Status404NotFound);
}
