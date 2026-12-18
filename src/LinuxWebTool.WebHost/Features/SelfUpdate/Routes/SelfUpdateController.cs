using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using SelfUpdateMessage = LinuxWebTool.Contracts.Features.SelfUpdate.Contracts.MessageResponse;

namespace LinuxWebTool.WebHost.Features.SelfUpdate.Routes;

/// <summary>
/// 本地无损热更新与容器内免换镜像升级 REST 控制器（仅管理员 JWT 可访问，显式拒绝 API Key）。
/// </summary>
[ApiController]
[Route("api/[controller]")]
[Authorize]
public sealed class SelfUpdateController(
    ISelfUpdateService selfUpdateService,
    IActiveWorkloadService workloadService) : MinimalApi.ControllerBase
{
    [HttpGet("status")]
    public async Task<IResult> GetStatus(CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await selfUpdateService.GetStatusAsync(cancellationToken));
    }

    [HttpGet("workloads")]
    public async Task<IResult> GetWorkloads(CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await workloadService.GetSnapshotAsync(cancellationToken));
    }

    [HttpPost("check-release")]
    public async Task<IResult> CheckRelease([FromBody] ReleaseCheckRequest request, CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await selfUpdateService.CheckReleaseAsync(request, cancellationToken));
    }

    [HttpPost("stage-release")]
    public async Task<IResult> StageRelease([FromBody] StageReleaseRequest request, CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await selfUpdateService.StageReleaseAsync(request, cancellationToken));
    }

    [HttpPost("stage-local")]
    public async Task<IResult> StageLocal([FromBody] StageLocalRequest request, CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await selfUpdateService.StageLocalAsync(request, cancellationToken));
    }

    [HttpPost("activate")]
    public async Task<IResult> Activate([FromBody] ActivateUpdateRequest request, CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await selfUpdateService.ActivateAsync(request, cancellationToken));
    }

    [HttpPost("cancel-pending")]
    public async Task<IResult> CancelPending([FromBody] CancelPendingRequest request, CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await selfUpdateService.CancelPendingAsync(request, cancellationToken));
    }

    [HttpPost("rollback")]
    public async Task<IResult> Rollback([FromBody] RollbackUpdateRequest request, CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        return Ok(await selfUpdateService.RollbackAsync(request, cancellationToken));
    }

    [HttpGet("slots")]
    public async Task<IResult> GetSlots(CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var slots = await selfUpdateService.GetSlotsAsync(cancellationToken);
        return Ok(slots.ToList());
    }

    [HttpGet("bundle/export")]
    public async Task<IResult> ExportBundle(CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var tempPath = Path.Combine(Path.GetTempPath(), "lwt-bundle-export-" + Guid.NewGuid().ToString("N") + ".tar.gz");
        try
        {
            BundleExportDescriptor descriptor;
            await using (var output = new FileStream(tempPath, FileMode.Create, FileAccess.Write, FileShare.Read, 81920, useAsync: true))
            {
                descriptor = await selfUpdateService.ExportBundleAsync(output, null, cancellationToken);
            }

            Response.ContentType = "application/gzip";
            Response.Headers["X-LWT-Bundle-Sha256"] = descriptor.Sha256;
            Response.Headers["X-LWT-Bundle-Version"] = descriptor.Manifest.Version;
            Response.Headers["X-LWT-Bundle-Os"] = descriptor.Manifest.Os;
            Response.Headers["X-LWT-Bundle-Arch"] = descriptor.Manifest.Arch;
            Response.Headers["X-LWT-Bundle-Libc"] = descriptor.Manifest.Libc;
            Response.Headers["X-LWT-Bundle-PublishMode"] = descriptor.Manifest.PublishMode;
            Response.ContentLength = descriptor.SizeBytes;
            await using (var input = System.IO.File.OpenRead(tempPath))
            {
                await input.CopyToAsync(Response.Body, cancellationToken);
            }
            return Results.Empty;
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            return Results.Json(
                new SelfUpdateMessage { Message = $"导出内核包失败：{ex.Message}" },
                AppJsonSerializerContext.Default.SelfUpdateMessageResponse,
                statusCode: StatusCodes.Status500InternalServerError);
        }
        finally
        {
            try
            {
                if (System.IO.File.Exists(tempPath)) System.IO.File.Delete(tempPath);
            }
            catch
            {
                // 临时导出文件清理失败不影响主流程
            }
        }
    }

    [HttpPost("bundle/upload-stage")]
    public async Task<IResult> UploadStage(CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();

        // 内核包体积可达 30~300MB，放开该端点的请求体上限（与 StageBundleUploadAsync 的 300MB 限制对齐）。
        var bodySizeFeature = HttpContext.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>();
        if (bodySizeFeature is { IsReadOnly: false })
        {
            bodySizeFeature.MaxRequestBodySize = 320L * 1024 * 1024;
        }

        var autoActivate = ParseBoolQuery("autoActivate");
        var detachPlugins = ParseBoolQuery("detachPlugins");
        var updatePolicy = Request.Query["updatePolicy"].FirstOrDefault();
        var expectedSha256 = Request.Headers["X-LWT-Bundle-Sha256"].FirstOrDefault();

        BundleUploadStageResult result;
        try
        {
            result = await selfUpdateService.StageBundleUploadAsync(
                Request.Body,
                expectedSha256,
                autoActivate,
                updatePolicy,
                detachPlugins,
                cancellationToken);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            result = new BundleUploadStageResult
            {
                StatusCode = StatusCodes.Status500InternalServerError,
                Success = false,
                Message = $"内核包上传入槽失败：{ex.Message}",
            };
        }

        return Results.Json(
            result,
            AppJsonSerializerContext.Default.BundleUploadStageResult,
            statusCode: result.StatusCode);
    }

    [HttpPost("restart")]
    public async Task<IResult> Restart([FromBody] RestartRequest? request, CancellationToken cancellationToken)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var response = await selfUpdateService.RestartAsync(request, cancellationToken);
        return Results.Json(
            response,
            AppJsonSerializerContext.Default.RestartResponse,
            statusCode: StatusCodes.Status202Accepted);
    }

    private bool ParseBoolQuery(string name)
    {
        var raw = Request.Query[name].FirstOrDefault();
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }
        return string.Equals(raw.Trim(), "true", StringComparison.OrdinalIgnoreCase)
            || string.Equals(raw.Trim(), "1", StringComparison.Ordinal);
    }

    private bool IsApiKeyPrincipal() =>
        string.Equals(User?.FindFirst("TokenType")?.Value, "ApiKey", StringComparison.Ordinal);

    private IResult ApiKeyForbidden() =>
        Results.Json(
            new SelfUpdateMessage { Message = "自更新接口仅允许管理员 JWT 访问，禁止 API Key 调用" },
            AppJsonSerializerContext.Default.SelfUpdateMessageResponse,
            statusCode: StatusCodes.Status403Forbidden);
}
