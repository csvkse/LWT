using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Application.Features.Security.Policies;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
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
public sealed class RemoteHostFilesController(
    RemoteHostStore store,
    RemoteHostClientFactory factory,
    RemoteFileSystemSessionPool sessionPool,
    IOperationLogger operationLogger,
    ILogger<RemoteHostFilesController> logger,
    ISecurityPolicyEngine policyEngine,
    IConfiguration configuration) : MinimalApi.ControllerBase
{
    private ApiKeyEntity? CurrentApiKey => HttpContext?.Items["CurrentApiKey"] as ApiKeyEntity;

    private IResult? GuardHostAccess(string hostId)
    {
        if (CurrentApiKey is not { } apiKey) return null;
        return ApiKeyPermissionMatrix.CanAccessRemoteHost(apiKey.AllowRemoteHosts, apiKey.AllowedHostIds, hostId)
            ? null
            : StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("无权访问该远程主机"));
    }

    private IResult DisabledHostResult() => StatusCode(StatusCodes.Status409Conflict, new MessageResponse("远程主机已停用，禁止连接"));

    [HttpGet("{id}/Files")]
    public async Task<IResult> ListFiles(string id, [FromQuery] string? path = null)
    {
        if (GuardHostAccess(id) is { } denied) return denied;
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程主机不存在"));
        if (!entity.Enabled) return DisabledHostResult();

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
        cts.CancelAfter(TimeSpan.FromSeconds(20));

        IRemoteFileSystem? fs = null;
        try
        {
            fs = await sessionPool.GetOrCreateAsync(entity, factory, cts.Token);

            var targetPath = string.IsNullOrWhiteSpace(path) || path == "~"
                ? SafeWorkingDirectory(fs)
                : path.Trim();

            if (await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, "Read", targetPath, "安全策略拦截此远程目录访问") is { } policyDenied)
                return policyDenied;

            var entries = await fs.ListDirectoryAsync(targetPath, cts.Token);
            await store.TouchConnectedAsync(id);

            var diag = fs.Diagnostics;
            return Ok(new RemoteFileListResponse(
                CurrentPath: targetPath,
                Entries: entries,
                Engine: diag.Engine,
                Degraded: diag.Degraded,
                DegradedReason: diag.DegradedReason,
                Warnings: diag.Warnings,
                WorkingDirectory: SafeWorkingDirectory(fs)
            ));
        }
        catch (RemoteFilePermissionDeniedException ex)
        {
            // 权限不足不是协议故障：保持会话缓存与 SFTP 引擎，不触发降级
            logger.LogWarning("读取远程文件列表权限不足: {HostId}, Path={Path}, Detail={Detail}", id, path, ex.Message);
            return PermissionDeniedResult(ex, fs);
        }
        catch (DirectoryNotFoundException ex)
        {
            logger.LogWarning("读取远程文件列表路径不存在: {HostId}, Path={Path}", id, path);
            return NotFound(new RemoteFileErrorResponse(
                $"远程目录不存在: {path}", "PATH_NOT_FOUND", ex.Message, Retryable: false, WorkingDirectory: SafeWorkingDirectory(fs)));
        }
        catch (OperationCanceledException) when (!HttpContext.RequestAborted.IsCancellationRequested)
        {
            sessionPool.Invalidate(id);
            logger.LogWarning("读取远程文件列表超时: {HostId}, Path={Path}", id, path);
            return StatusCode(504, new MessageResponse("读取远程目录超时，远端 SFTP 响应过慢或连接已断开"));
        }
        catch (Exception ex)
        {
            sessionPool.Invalidate(id);
            logger.LogError(ex, "读取远程文件列表失败: {HostId}, Path={Path}", id, path);
            return StatusCode(500, new MessageResponse($"读取远程目录失败: {ex.Message}"));
        }
    }

    [HttpGet("{id}/Files/Content")]
    public async Task<IResult> GetFileContent(string id, [FromQuery] string path)
    {
        if (GuardHostAccess(id) is { } denied) return denied;
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程主机不存在"));
        if (!entity.Enabled) return DisabledHostResult();

        if (string.IsNullOrWhiteSpace(path)) return BadRequest(new MessageResponse("文件路径不能为空"));

        if (await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, "Read", path.Trim(), "安全策略拦截此远程文件读取") is { } policyDenied)
            return policyDenied;

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
        cts.CancelAfter(TimeSpan.FromSeconds(30));

        try
        {
            var fs = await sessionPool.GetOrCreateAsync(entity, factory, cts.Token);
            var content = await fs.ReadTextAsync(path.Trim(), cts.Token);

            return Ok(new RemoteFileContentResponse(
                Path: path.Trim(),
                Content: content,
                Size: content.Length
            ));
        }
        catch (RemoteFilePermissionDeniedException ex)
        {
            logger.LogWarning("远程文件操作权限不足: {HostId}, Detail={Detail}", id, ex.Message);
            return PermissionDeniedResult(ex);
        }
        catch (OperationCanceledException) when (!HttpContext.RequestAborted.IsCancellationRequested)
        {
            sessionPool.Invalidate(id);
            logger.LogWarning("读取远程文件内容超时: {HostId}, Path={Path}", id, path);
            return StatusCode(504, new MessageResponse("读取远程文件超时，远端响应过慢"));
        }
        catch (Exception ex)
        {
            sessionPool.Invalidate(id);
            logger.LogError(ex, "读取远程文件内容失败: {HostId}, Path={Path}", id, path);
            return StatusCode(500, new MessageResponse($"读取远程文件失败: {ex.Message}"));
        }
    }

    [HttpPut("{id}/Files/Content")]
    public async Task<IResult> SaveFileContent(string id, [FromBody] SaveRemoteFileContentRequest request)
    {
        if (GuardHostAccess(id) is { } denied) return denied;
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程主机不存在"));
        if (!entity.Enabled) return DisabledHostResult();

        if (string.IsNullOrWhiteSpace(request.Path)) return BadRequest(new MessageResponse("文件路径不能为空"));

        if (await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, "Write", request.Path.Trim(), "安全策略拦截此远程文件修改") is { } policyDenied)
            return policyDenied;

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
        cts.CancelAfter(TimeSpan.FromSeconds(30));

        try
        {
            var fs = await sessionPool.GetOrCreateAsync(entity, factory, cts.Token);
            await fs.WriteTextAsync(request.Path.Trim(), request.Content ?? string.Empty, cts.Token);
            await operationLogger.LogAsync("编辑远程文件", "远程运维", entity.Name, request.Path, clientIp: HttpContext.GetClientIp());

            return Ok(new MessageResponse("保存成功"));
        }
        catch (RemoteFilePermissionDeniedException ex)
        {
            logger.LogWarning("远程文件操作权限不足: {HostId}, Detail={Detail}", id, ex.Message);
            return PermissionDeniedResult(ex);
        }
        catch (OperationCanceledException) when (!HttpContext.RequestAborted.IsCancellationRequested)
        {
            sessionPool.Invalidate(id);
            logger.LogWarning("保存远程文件内容超时: {HostId}, Path={Path}", id, request.Path);
            return StatusCode(504, new MessageResponse("保存远程文件超时，远端响应过慢"));
        }
        catch (Exception ex)
        {
            sessionPool.Invalidate(id);
            logger.LogError(ex, "保存远程文件内容失败: {HostId}, Path={Path}", id, request.Path);
            return StatusCode(500, new MessageResponse($"保存远程文件失败: {ex.Message}"));
        }
    }

    [HttpPost("{id}/Files/Action")]
    public async Task<IResult> FileAction(string id, [FromBody] RemoteFileActionRequest request)
    {
        if (GuardHostAccess(id) is { } denied) return denied;
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程主机不存在"));
        if (!entity.Enabled) return DisabledHostResult();

        if (string.IsNullOrWhiteSpace(request.Path)) return BadRequest(new MessageResponse("路径不能为空"));

        if (await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, request.Action ?? "Action", request.Path.Trim(), "安全策略拦截此远程文件操作") is { } policyDenied)
            return policyDenied;

        if (!string.IsNullOrWhiteSpace(request.Destination) &&
            await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, request.Action ?? "Action", request.Destination.Trim(), "安全策略拦截此远程目标文件操作") is { } destDenied)
            return destDenied;

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
        cts.CancelAfter(TimeSpan.FromSeconds(30));

        try
        {
            var fs = await sessionPool.GetOrCreateAsync(entity, factory, cts.Token);

            switch (request.Action?.ToLowerInvariant())
            {
                case "mkdir":
                    await fs.CreateDirectoryAsync(request.Path.Trim(), cts.Token);
                    await operationLogger.LogAsync("新建远程目录", "远程运维", entity.Name, request.Path, clientIp: HttpContext.GetClientIp());
                    return Ok(new MessageResponse("创建目录成功"));

                case "delete":
                    await fs.DeleteAsync(request.Path.Trim(), request.Recursive, cts.Token);
                    await operationLogger.LogAsync("删除远程文件", "远程运维", entity.Name, request.Path, clientIp: HttpContext.GetClientIp());
                    return Ok(new MessageResponse("删除成功"));

                case "rename":
                    if (string.IsNullOrWhiteSpace(request.Destination))
                    {
                        return BadRequest(new MessageResponse("目标路径不能为空"));
                    }
                    await fs.RenameAsync(request.Path.Trim(), request.Destination.Trim(), cts.Token);
                    await operationLogger.LogAsync("重命名远程文件", "远程运维", entity.Name, $"{request.Path} -> {request.Destination}", clientIp: HttpContext.GetClientIp());
                    return Ok(new MessageResponse("重命名成功"));

                case "copy":
                    if (string.IsNullOrWhiteSpace(request.Destination))
                    {
                        return BadRequest(new MessageResponse("目标路径不能为空"));
                    }
                    await fs.CopyAsync(request.Path.Trim(), request.Destination.Trim(), cts.Token);
                    await operationLogger.LogAsync("复制远程文件", "远程运维", entity.Name, $"{request.Path} -> {request.Destination}", clientIp: HttpContext.GetClientIp());
                    return Ok(new MessageResponse("复制成功"));

                case "move":
                    if (string.IsNullOrWhiteSpace(request.Destination))
                    {
                        return BadRequest(new MessageResponse("目标路径不能为空"));
                    }
                    await fs.RenameAsync(request.Path.Trim(), request.Destination.Trim(), cts.Token);
                    await operationLogger.LogAsync("移动远程文件", "远程运维", entity.Name, $"{request.Path} -> {request.Destination}", clientIp: HttpContext.GetClientIp());
                    return Ok(new MessageResponse("移动成功"));

                case "chmod":
                    var mode = (request.Mode ?? string.Empty).Trim();
                    if (mode.Length is < 3 or > 4 || mode.Any(ch => ch is < '0' or > '7'))
                    {
                        return BadRequest(new MessageResponse("权限模式必须为 3-4 位八进制数字，如 644 或 0755"));
                    }
                    if (await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, "Write", request.Path.Trim(), "安全策略拦截此远程权限修改") is { } chmodDenied)
                        return chmodDenied;
                    await fs.ChangePermissionsAsync(request.Path.Trim(), mode, cts.Token);
                    await operationLogger.LogAsync("修改远程文件权限", "远程运维", entity.Name, $"{request.Path} -> {mode}", clientIp: HttpContext.GetClientIp());
                    return Ok(new MessageResponse("权限修改成功"));

                default:
                    return BadRequest(new MessageResponse($"未知的文件动作: {request.Action}"));
            }
        }
        catch (RemoteFilePermissionDeniedException ex)
        {
            logger.LogWarning("远程文件操作权限不足: {HostId}, Detail={Detail}", id, ex.Message);
            return PermissionDeniedResult(ex);
        }
        catch (OperationCanceledException) when (!HttpContext.RequestAborted.IsCancellationRequested)
        {
            sessionPool.Invalidate(id);
            logger.LogWarning("远程文件操作超时: {HostId}, Action={Action}, Path={Path}", id, request.Action, request.Path);
            return StatusCode(504, new MessageResponse("远程文件操作超时，远端响应过慢"));
        }
        catch (Exception ex)
        {
            sessionPool.Invalidate(id);
            logger.LogError(ex, "远程文件操作失败: {HostId}, Action={Action}, Path={Path}", id, request.Action, request.Path);
            return StatusCode(500, new MessageResponse($"文件操作失败: {ex.Message}"));
        }
    }

    [HttpPost("{id}/Files/Upload")]
    public async Task<IResult> UploadFile(string id, [FromQuery] string path, IFormFile? file)
    {
        if (GuardHostAccess(id) is { } denied) return denied;
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程主机不存在"));
        if (!entity.Enabled) return DisabledHostResult();

        if (file is null || file.Length == 0) return BadRequest(new MessageResponse("未选择上传文件"));
        var maxUploadBytes = Math.Clamp(ReadPositiveInt(configuration, "RemoteHosts:UploadMaxBytes", 104857600), 1024, int.MaxValue);
        if (file.Length > maxUploadBytes)
        {
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new MessageResponse($"上传文件超过大小上限 ({maxUploadBytes / (1024 * 1024)} MB)"));
        }
        var fileName = Path.GetFileName(file.FileName);
        if (string.IsNullOrWhiteSpace(fileName)) return BadRequest(new MessageResponse("文件名无效"));

        var targetDir = string.IsNullOrWhiteSpace(path) ? "/" : path.Trim();
        var targetPath = targetDir.EndsWith('/') ? $"{targetDir}{fileName}" : $"{targetDir}/{fileName}";

        if (await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, "Upload", targetPath, "安全策略拦截此远程文件上传") is { } policyDenied)
            return policyDenied;

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
        cts.CancelAfter(TimeSpan.FromSeconds(Math.Clamp(ReadPositiveInt(configuration, "RemoteHosts:UploadTimeoutSeconds", 120), 10, 600)));

        try
        {
            var fs = await sessionPool.GetOrCreateAsync(entity, factory, cts.Token);
            await using var stream = file.OpenReadStream();
            await fs.WriteFileStreamAsync(targetPath, stream, cts.Token);
            await operationLogger.LogAsync("上传远程文件", "远程运维", entity.Name, targetPath, clientIp: HttpContext.GetClientIp());
            return Ok(new MessageResponse("上传成功"));
        }
        catch (RemoteFilePermissionDeniedException ex)
        {
            logger.LogWarning("远程文件操作权限不足: {HostId}, Detail={Detail}", id, ex.Message);
            return PermissionDeniedResult(ex);
        }
        catch (OperationCanceledException) when (!HttpContext.RequestAborted.IsCancellationRequested)
        {
            sessionPool.Invalidate(id);
            logger.LogWarning("上传远程文件超时: {HostId}, Path={Path}", id, targetPath);
            return StatusCode(504, new MessageResponse("上传远程文件超时，远端响应过慢"));
        }
        catch (Exception ex)
        {
            sessionPool.Invalidate(id);
            logger.LogError(ex, "上传远程文件失败: {HostId}, Path={Path}", id, targetPath);
            return StatusCode(500, new MessageResponse($"上传文件失败: {ex.Message}"));
        }
    }

    [HttpGet("{id}/Files/Download")]
    public async Task<IResult> DownloadFile(string id, [FromQuery] string path)
    {
        if (GuardHostAccess(id) is { } denied) return denied;
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程主机不存在"));
        if (!entity.Enabled) return DisabledHostResult();

        if (string.IsNullOrWhiteSpace(path)) return BadRequest(new MessageResponse("文件路径不能为空"));
        var cleanPath = path.Trim();
        var fileName = Path.GetFileName(cleanPath.TrimEnd('/'));
        if (string.IsNullOrWhiteSpace(fileName)) fileName = "remote_download";

        if (await CheckPolicyAsync(id, SecurityTargetDomain.RemoteFile, "Read", cleanPath, "安全策略拦截此远程文件下载") is { } policyDenied)
            return policyDenied;

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
        cts.CancelAfter(TimeSpan.FromSeconds(60));

        try
        {
            var fs = await sessionPool.GetOrCreateAsync(entity, factory, cts.Token);
            var stream = await fs.OpenReadStreamAsync(cleanPath, cts.Token);
            await operationLogger.LogAsync("下载远程文件", "远程运维", entity.Name, cleanPath, clientIp: HttpContext.GetClientIp());
            return Results.File(stream, "application/octet-stream", fileName);
        }
        catch (RemoteFilePermissionDeniedException ex)
        {
            logger.LogWarning("远程文件操作权限不足: {HostId}, Detail={Detail}", id, ex.Message);
            return PermissionDeniedResult(ex);
        }
        catch (OperationCanceledException) when (!HttpContext.RequestAborted.IsCancellationRequested)
        {
            sessionPool.Invalidate(id);
            logger.LogWarning("下载远程文件超时: {HostId}, Path={Path}", id, cleanPath);
            return StatusCode(504, new MessageResponse("下载远程文件超时，远端响应过慢"));
        }
        catch (Exception ex)
        {
            sessionPool.Invalidate(id);
            logger.LogError(ex, "下载远程文件失败: {HostId}, Path={Path}", id, cleanPath);
            return StatusCode(500, new MessageResponse($"下载文件失败: {ex.Message}"));
        }
    }


    private IResult PermissionDeniedResult(RemoteFilePermissionDeniedException ex, IRemoteFileSystem? fs = null) =>
        Results.Json(new RemoteFileErrorResponse(
            "权限不足，无法访问该远程路径，请返回主目录或选择可访问的目录",
            "PATH_PERMISSION_DENIED",
            ex.Message,
            Retryable: false,
            WorkingDirectory: SafeWorkingDirectory(fs)), statusCode: StatusCodes.Status403Forbidden);

    private static string SafeWorkingDirectory(IRemoteFileSystem? fs)
    {
        try
        {
            var wd = fs?.WorkingDirectory;
            return string.IsNullOrWhiteSpace(wd) ? "/" : wd;
        }
        catch
        {
            return "/";
        }
    }

    private async ValueTask<IResult?> CheckPolicyAsync(string hostId, SecurityTargetDomain domain, string verb, string payload, string defaultDenied)
    {
        if (CurrentApiKey is not { } apiKey) return null;
        var decision = await policyEngine.EvaluateAsync(new SecurityEvaluationContext(
            apiKey.Id, apiKey.Name, domain, verb, hostId, payload, HttpContext.GetClientIp()));
        return decision.IsAllowed ? null : StatusCode(StatusCodes.Status403Forbidden, new MessageResponse(decision.DeniedReason ?? defaultDenied));
    }

    private static int ReadPositiveInt(IConfiguration configuration, string key, int fallback) =>
        int.TryParse(configuration[key], out var value) && value > 0 ? value : fallback;
}
