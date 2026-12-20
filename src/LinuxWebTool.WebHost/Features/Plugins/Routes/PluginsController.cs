using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Contracts.Shared.Support;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace LinuxWebTool.WebHost.Features.Plugins.Routes;

/// <summary>
/// 统一插件中心平台 (Plugin Platform) REST 控制器。
/// </summary>
[ApiController]
[Route("api/[controller]")]
[Authorize]
public partial class PluginsController(IPluginManager pluginManager) : MinimalApi.ControllerBase
{
    [HttpGet("SystemMode")]
    [AllowAnonymous]
    public IResult GetSystemMode()
    {
        var status = PluginSafeModeGuard.GetSystemMode();
        if (status.IsSafeMode)
        {
            Response.Headers["X-LWT-Safe-Mode"] = "true";
        }
        return Ok(status);
    }

    [HttpGet]
    public async Task<IResult> GetAll(
        [FromQuery] string? profile,
        [FromQuery] string? search,
        CancellationToken ct)
    {
        if (HttpContext != null)
        {
            HttpContext.Response.Headers["X-LWT-Safe-Mode"] = PluginSafeModeGuard.IsSafeModeEnabled() ? "true" : "false";
        }
        PluginProfile? profileFilter = null;
        if (!string.IsNullOrWhiteSpace(profile))
        {
            if (profile.Equals("resident", StringComparison.OrdinalIgnoreCase)) profileFilter = PluginProfile.Resident;
            else if (profile.Equals("oneshot", StringComparison.OrdinalIgnoreCase)) profileFilter = PluginProfile.OneShot;
        }

        var list = await pluginManager.GetAllAsync(profileFilter, ct);
        if (!string.IsNullOrWhiteSpace(search))
        {
            var s = search.Trim();
            list = list.Where(p =>
                p.Manifest.Name.Contains(s, StringComparison.OrdinalIgnoreCase) ||
                p.Manifest.Id.Contains(s, StringComparison.OrdinalIgnoreCase) ||
                p.Manifest.Description.Contains(s, StringComparison.OrdinalIgnoreCase)).ToList();
        }

        return Ok(list);
    }

    [HttpGet("{id}")]
    public async Task<IResult> GetById(string id, CancellationToken ct)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return NotFound(new MessageResponse("非法插件 ID"));
        var item = await pluginManager.GetByIdAsync(id, ct);
        return item != null ? Ok(item) : NotFound(new MessageResponse($"未找到插件: {id}"));
    }

    [HttpPost("{id}/Start")]
    public async Task<IResult> Start(string id, CancellationToken ct)
    {
        var plugin = await pluginManager.GetByIdAsync(id, ct);
        if (plugin?.Profile == PluginProfile.OneShot)
        {
            var defaultAction = plugin.Manifest.CustomActions?.FirstOrDefault()?.Action ?? "";
            var actResult = await pluginManager.ExecuteActionAsync(new PluginActionRequest
            {
                PluginId = id,
                Action = defaultAction
            }, ct);

            return actResult.Success
                ? Ok(new MessageResponse(actResult.Message ?? "轻量脚本任务已执行完成"))
                : BadRequest(new MessageResponse(actResult.Message ?? "轻量脚本执行失败"));
        }

        var (success, errorMsg) = await pluginManager.StartWithResultAsync(id, ct);
        return success
            ? Ok(new MessageResponse("插件已启动"))
            : BadRequest(new MessageResponse(errorMsg ?? "启动失败"));
    }

    [HttpPost("{id}/Stop")]
    public async Task<IResult> Stop(string id, [FromQuery] bool? manual = null, CancellationToken ct = default)
    {
        var isManual = manual ?? true;
        var success = await pluginManager.StopAsync(id, isManual, ct);
        return Ok(new MessageResponse(success ? "插件已停止" : "停止失败"));
    }

    [HttpPost("{id}/Restart")]
    public async Task<IResult> Restart(string id, CancellationToken ct)
    {
        var success = await pluginManager.RestartAsync(id, ct);
        return success ? Ok(new MessageResponse("插件已重启")) : BadRequest(new MessageResponse("重启失败"));
    }

    [HttpGet("{id}/Port/Check")]
    public async Task<IResult> CheckPort(string id, [FromQuery] int port, CancellationToken ct)
    {
        var result = await pluginManager.CheckPortAsync(id, port, ct);
        return Ok(result);
    }

    [HttpPost("{id}/Port/Switch")]
    public async Task<IResult> SwitchPort(string id, [FromBody] PluginPortSwitchRequest request, CancellationToken ct)
    {
        var result = await pluginManager.SwitchPortAsync(id, request.NewPort, request.RestartIfRunning, ct);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpDelete("{id}")]
    public async Task<IResult> Delete(string id, CancellationToken ct)
    {
        var success = await pluginManager.DeleteAsync(id, ct);
        return Ok(new MessageResponse(success ? "插件已删除" : "删除失败"));
    }

    [HttpPost]
    public async Task<IResult> CreateOrUpdate([FromBody] PluginCreateOrUpdateRequest request, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(request.Manifest.Id) || string.IsNullOrWhiteSpace(request.Manifest.Name))
        {
            return BadRequest(new MessageResponse("插件 ID 和名称不能为空"));
        }
        var item = await pluginManager.CreateOrUpdateAsync(request, ct);
        return Ok(item);
    }

    [HttpGet("{id}/Config")]
    public async Task<IResult> GetConfig(string id, CancellationToken ct)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return BadRequest(new MessageResponse("非法插件 ID"));
        var document = await pluginManager.GetPluginConfigAsync(id, ct);
        return document is not null ? Ok(document) : NotFound(new MessageResponse($"未找到插件: {id}"));
    }

    [HttpPut("{id}/Config")]
    public async Task<IResult> SaveConfig(
        string id,
        [FromBody] PluginConfigUpdateRequest request,
        CancellationToken ct)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return BadRequest(new MessageResponse("非法插件 ID"));
        var result = await pluginManager.SavePluginConfigAsync(id, request, ct);
        return result.Ok ? Ok(result) : BadRequest(result);
    }

    /// <summary>列出平台级共享环境配置集（脱敏：只返回变量名，永不回显明文值）。</summary>
    [HttpGet("EnvProfiles")]
    public async Task<IResult> GetEnvProfiles(CancellationToken ct)
    {
        var profiles = await pluginManager.ListEnvProfilesAsync(ct);
        return Ok(profiles);
    }

    /// <summary>创建或覆盖共享环境配置集。</summary>
    [HttpPut("EnvProfiles/{name}")]
    public async Task<IResult> UpsertEnvProfile(
        string name,
        [FromBody] PluginEnvProfileUpsertRequest request,
        CancellationToken ct)
    {
        var (profile, error) = await pluginManager.UpsertEnvProfileAsync(name, request, ct);
        return error is null
            ? Ok(profile)
            : BadRequest(new MessageResponse(error));
    }

    /// <summary>删除共享环境配置集。</summary>
    [HttpDelete("EnvProfiles/{name}")]
    public async Task<IResult> DeleteEnvProfile(string name, CancellationToken ct)
    {
        var (success, error) = await pluginManager.DeleteEnvProfileAsync(name, ct);
        return success
            ? Ok(new MessageResponse("共享环境配置集已删除"))
            : NotFound(new MessageResponse(error ?? "共享环境配置集不存在"));
    }

    /// <summary>查询声明引用了指定共享环境配置集的插件及其授权/重启状态。</summary>
    [HttpGet("EnvProfiles/{name}/Consumers")]
    public async Task<IResult> GetEnvProfileConsumers(string name, CancellationToken ct)
    {
        var consumers = await pluginManager.GetEnvProfileConsumersAsync(name, ct);
        return Ok(consumers);
    }

    /// <summary>一键重启引用了指定共享环境配置集且正在运行的已授权插件。</summary>
    [HttpPost("EnvProfiles/{name}/RestartConsumers")]
    public async Task<IResult> RestartEnvProfileConsumers(string name, CancellationToken ct)
    {
        var result = await pluginManager.RestartEnvProfileConsumersAsync(name, ct);
        return Ok(result);
    }

    [HttpPost("{id}/SetEnabled")]    public async Task<IResult> SetEnabled(string id, [FromQuery] bool? enabled, CancellationToken ct)
    {
        var plugin = await pluginManager.GetByIdAsync(id, ct);
        var targetEnabled = enabled ?? !(plugin?.Manifest.IsEnabled ?? true);
        var success = await pluginManager.SetEnabledAsync(id, targetEnabled, ct);
        return Ok(new MessageResponse(success ? (targetEnabled ? "插件已启用" : "插件已禁用") : "更新状态失败"));
    }

    [HttpPost("{id}/SetAutoStart")]
    public async Task<IResult> SetAutoStart(string id, [FromQuery] bool? autoStart, CancellationToken ct)
    {
        var plugin = await pluginManager.GetByIdAsync(id, ct);
        if (plugin is null) return NotFound(new MessageResponse("插件不存在"));
        var targetAutoStart = autoStart ?? !(plugin.AutoStart);
        if (targetAutoStart)
        {
            var lifecycle = await ((LinuxWebTool.Infrastructure.Features.Plugins.PluginManager)pluginManager).EvaluateLifecycleActionAsync(
                id,
                LinuxWebTool.Infrastructure.Features.Plugins.PluginLifecycleAction.EnableAutoStart,
                ct);
            if (!lifecycle.Allowed)
            {
                return StatusCode(StatusCodes.Status409Conflict, new MessageResponse(lifecycle.Message ?? "插件已归档，无法开启自启，请先取消归档"));
            }
        }

        var success = await pluginManager.SetAutoStartAsync(id, targetAutoStart, ct);
        return success
            ? Ok(new MessageResponse(targetAutoStart ? "已设为开机自启" : "已设为手动启动"))
            : StatusCode(500, new MessageResponse("更新自启模式失败"));
    }

    [HttpGet("{id}/Logs")]
    public async Task<IResult> GetLogs(string id, [FromQuery] int limit = 200, CancellationToken ct = default)
    {
        var lines = await pluginManager.GetLogsAsync(id, limit, ct);
        return Ok(lines);
    }

    [HttpPost("Action")]
    public async Task<IResult> ExecuteAction([FromBody] PluginActionRequest request, CancellationToken ct)
    {
        var result = await pluginManager.ExecuteActionAsync(request, ct);
        return Ok(result);
    }

    [HttpGet("{id}/Assets")]
    [HttpGet("{id}/Assets/{**filePath}")]
    [AllowAnonymous]
    public async Task<IResult> GetAsset(string id, string? filePath = null, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return NotFound(new MessageResponse("非法插件 ID"));
        }

        var assetPath = pluginManager.ResolvePluginAssetPath(id, filePath);
        if (string.IsNullOrEmpty(assetPath) || !System.IO.File.Exists(assetPath))
        {
            return NotFound(new MessageResponse("未找到请求的静态插件资产文件"));
        }

        var ext = Path.GetExtension(assetPath)?.ToLowerInvariant() ?? string.Empty;
        var contentType = ext switch
        {
            ".html" or ".htm" => "text/html; charset=utf-8",
            ".js" or ".mjs" => "application/javascript; charset=utf-8",
            ".css" => "text/css; charset=utf-8",
            ".json" => "application/json; charset=utf-8",
            ".svg" => "image/svg+xml",
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".ico" => "image/x-icon",
            ".woff" => "font/woff",
            ".woff2" => "font/woff2",
            ".ttf" => "font/ttf",
            ".txt" or ".log" => "text/plain; charset=utf-8",
            _ => "application/octet-stream"
        };

        var bytes = await System.IO.File.ReadAllBytesAsync(assetPath, ct);
        // 避免插件热更新后浏览器仍渲染旧版 HTML/JS/CSS 控制台
        Response.Headers.CacheControl = ext is ".html" or ".htm" or ".js" or ".mjs" or ".css" or ".json"
            ? "no-store"
            : "no-cache";
        return Results.File(bytes, contentType, enableRangeProcessing: true);
    }

    [HttpGet("{id}/Code")]
    public async Task<IResult> GetCode(string id, [FromQuery] string? file, CancellationToken ct)
    {
        try
        {
            var code = await pluginManager.GetCodeAsync(id, file, ct);
            return Ok(code);
        }
        catch (DirectoryNotFoundException)
        {
            return NotFound(new MessageResponse($"未找到插件: {id}"));
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/Code")]
    public async Task<IResult> SaveCode(string id, [FromBody] PluginCodeSaveRequest request, CancellationToken ct)
    {
        try
        {
            var success = await pluginManager.SaveCodeAsync(id, request, ct);
            return Ok(new MessageResponse(success ? "代码已保存" : "保存失败"));
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/Files/Upload")]
    [Consumes("multipart/form-data")]
    public async Task<IResult> UploadFile(string id, [FromQuery] string? path, IFormFile file, CancellationToken ct)
    {
        if (file == null || file.Length == 0)
        {
            return BadRequest(new MessageResponse("请选择要上传的文件"));
        }

        var relativePath = string.IsNullOrWhiteSpace(path) ? file.FileName : path;
        try
        {
            await using var stream = file.OpenReadStream();
            var success = await pluginManager.UploadFileAsync(id, relativePath, stream, ct);
            return success ? Ok(new MessageResponse("文件上传成功")) : BadRequest(new MessageResponse("文件上传失败"));
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpGet("{id}/Files/Download")]
    public async Task<IResult> DownloadFile(string id, [FromQuery] string file, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(file))
        {
            return BadRequest(new MessageResponse("文件名不能为空"));
        }

        try
        {
            var (stream, fileName, contentType) = await pluginManager.DownloadFileAsync(id, file, ct);
            return Results.File(stream, contentType, fileDownloadName: fileName);
        }
        catch (FileNotFoundException)
        {
            return NotFound(new MessageResponse($"未找到文件: {file}"));
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpDelete("{id}/Files")]
    public async Task<IResult> DeleteFile(string id, [FromQuery] string file, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(file))
        {
            return BadRequest(new MessageResponse("文件名不能为空"));
        }

        try
        {
            var success = await pluginManager.DeleteFileAsync(id, file, ct);
            return success ? Ok(new MessageResponse("文件已删除")) : BadRequest(new MessageResponse("文件删除失败"));
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/Debug")]
    public async Task<IResult> DebugRun(string id, [FromBody] PluginDebugRunRequest request, CancellationToken ct)
    {
        var result = await pluginManager.DebugRunAsync(id, request, ct);
        return Ok(result);
    }

    [HttpPost("Import/Zip")]
    [Consumes("multipart/form-data")]
    public async Task<IResult> ImportZip(IFormFile file, CancellationToken ct)
    {
        if (file == null || file.Length == 0) return BadRequest(new MessageResponse("请选择有效的 Zip 文件上传。"));
        using var stream = file.OpenReadStream();
        try
        {
            var result = await pluginManager.ImportZipAsync(stream, ct);
            return Ok(result);
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpPost("Repo/Scan")]
    public async Task<IResult> ScanRepo([FromBody] PluginRepoScanRequest request, CancellationToken ct)
    {
        try
        {
            var result = await pluginManager.ScanRepoAsync(request.RepoUrl, ct);
            return Ok(result);
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpPost("Repo/Apply")]
    public async Task<IResult> ApplyRepoModules([FromBody] PluginRepoApplyRequest request, CancellationToken ct)
    {
        try
        {
            var result = await pluginManager.ApplyRepoModulesAsync(request, ct);
            return Ok(result);
        }
        catch (Exception ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

    [HttpGet("{id}/Source")]
    public async Task<IResult> GetSource(string id, CancellationToken ct)
    {
        var meta = await pluginManager.GetSourceMetadataAsync(id, ct);
        return meta != null ? Ok(meta) : NotFound(new MessageResponse("未找到来源元数据"));
    }

    [HttpGet("{id}/Storage/Sqlite")]
    public async Task<IResult> GetSqliteInfo(string id, CancellationToken ct)
    {
        var info = await pluginManager.GetSqliteInfoAsync(id, ct);
        return Ok(info);
    }

    private bool IsStorageAuthorized(string id)
    {
        // 仅管理员会话 / AgentMaster 或插件自身内部密钥可读写私有 KV 与事件总线，禁止 API Key 跨插件访问
        var caller = HttpContext?.Features.Get<CallerIdentity>();
        if (caller is { Kind: CallerKind.AdminSession or CallerKind.AgentMaster })
        {
            return true;
        }

        if (caller is null &&
            User.Identity?.IsAuthenticated == true &&
            User.FindFirst("TokenType")?.Value != "ApiKey")
        {
            return true;
        }

        var incomingSecret = Request.Headers["X-Lwt-Storage-Secret"].FirstOrDefault();
        var validSecret = pluginManager.GetInternalSecret(id);
        if (string.IsNullOrEmpty(incomingSecret) || string.IsNullOrEmpty(validSecret))
        {
            return false;
        }

        var incomingBytes = Encoding.UTF8.GetBytes(incomingSecret);
        var validBytes = Encoding.UTF8.GetBytes(validSecret);
        return incomingBytes.Length == validBytes.Length &&
               CryptographicOperations.FixedTimeEquals(incomingBytes, validBytes);
    }

    [HttpGet("{id}/Storage/Kv")]
    [AllowAnonymous]
    public async Task<IResult> GetKvList(string id, CancellationToken ct)
    {
        if (!IsStorageAuthorized(id)) return Unauthorized(new MessageResponse("未授权访问插件存储"));
        var list = await pluginManager.GetKvListAsync(id, ct);
        return Ok(list);
    }

    [HttpGet("{id}/Storage/Kv/{key}")]
    [AllowAnonymous]
    public async Task<IResult> GetKvItem(string id, string key, CancellationToken ct)
    {
        if (!IsStorageAuthorized(id)) return Unauthorized(new MessageResponse("未授权访问插件存储"));
        var item = await pluginManager.GetKvAsync(id, key, ct);
        return item != null ? Ok(item) : NotFound(new MessageResponse($"未找到 Key: {key}"));
    }

    [HttpPost("{id}/Storage/Kv")]
    [AllowAnonymous]
    public async Task<IResult> SetKv(string id, [FromBody] PluginKvItem item, CancellationToken ct)
    {
        if (!IsStorageAuthorized(id)) return Unauthorized(new MessageResponse("未授权访问插件存储"));
        var ok = await pluginManager.SetKvAsync(id, item, ct);
        return ok ? Ok(new MessageResponse("写入 KV 成功")) : BadRequest(new MessageResponse("写入 KV 失败"));
    }

    [HttpDelete("{id}/Storage/Kv/{key}")]
    [AllowAnonymous]
    public async Task<IResult> DeleteKv(string id, string key, CancellationToken ct)
    {
        if (!IsStorageAuthorized(id)) return Unauthorized(new MessageResponse("未授权访问插件存储"));
        var ok = await pluginManager.DeleteKvAsync(id, key, ct);
        return ok ? Ok(new MessageResponse("删除 KV 成功")) : BadRequest(new MessageResponse("删除 KV 失败"));
    }

    [HttpPost("{id}/Events/Publish")]
    [AllowAnonymous]
    public async Task<IResult> PublishEvent(
        string id,
        [FromBody] PluginEventPublishRequest request,
        [FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Supervisor.PluginEventBus eventBus,
        CancellationToken ct)
    {
        if (!IsStorageAuthorized(id)) return Unauthorized(new MessageResponse("未授权访问插件事件总线"));
        if (string.IsNullOrWhiteSpace(request.EventType)) return BadRequest(new MessageResponse("EventType 不能为空"));

        await eventBus.PublishAsync(id, request.EventType, request.Payload, ct);
        return Ok(new MessageResponse("事件发布成功"));
    }

    [HttpGet("{id}/Events/Poll")]
    [AllowAnonymous]
    public async Task<IResult> PollEvents(
        string id,
        [FromQuery] string? eventType,
        [FromQuery] int limit,
        [FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Supervisor.PluginEventBus eventBus,
        CancellationToken ct)
    {
        if (!IsStorageAuthorized(id)) return Unauthorized(new MessageResponse("未授权访问插件事件总线"));
        var events = await eventBus.PollEventsAsync(id, eventType, limit <= 0 ? 50 : limit, ct);
        return Ok(events);
    }

    [HttpGet("{id}/Revisions")]
    public async Task<IResult> ListRevisions(string id, CancellationToken ct)
    {
        var revisions = await pluginManager.ListRevisionsAsync(id, ct);
        return Ok(revisions);
    }

    [HttpPost("{id}/Revisions/Alias")]
    public async Task<IResult> SwitchRevisionAlias(
        string id,
        [FromBody] PluginRevisionAliasRequest request,
        CancellationToken ct)
    {
        var ok = await pluginManager.SwitchRevisionAliasAsync(id, request.Alias, request.RevisionName, ct);
        return ok ? Ok(new MessageResponse("别名切换成功")) : BadRequest(new MessageResponse("别名切换失败"));
    }

    [HttpGet("Discovery")]
    public async Task<IResult> DiscoverServices(CancellationToken ct)
    {
        var services = await pluginManager.DiscoverServicesAsync(ct);
        return Ok(services);
    }

    [HttpPost("Invoke")]
    [AllowAnonymous]
    public async Task<IResult> InvokeService(
        [FromBody] PluginInvokeRequest request,
        CancellationToken ct)
    {
        // 三轨鉴权：
        // 1. 管理员会话 / AgentMaster：允许调用任意已注册插件服务；
        // 2. API Key：校验 plugins:access 与目标插件路径白名单（AllowedPaths）；
        // 3. 插件互调：通过 X-LWT-Internal-Secret 解析调用方插件并经 AllowedCallers 校验。
        if (User?.Identity?.IsAuthenticated == true)
        {
            if (HttpContext?.Items["CurrentApiKey"] is ApiKeyEntity apiKey)
            {
                if (!apiKey.AllowPlugins)
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("该 API Key 未被授予访问插件服务的权限"));
                }

                var targetPath = $"/plugins/{request.PluginId?.Trim()}";
                if (!string.IsNullOrWhiteSpace(apiKey.AllowedPaths) &&
                    !ApiKeyPermissionMatrix.IsPathPermitted(apiKey.AllowedPaths, targetPath))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse($"该 API Key 无权调用目标插件 '{request.PluginId}'"));
                }
            }

            var platformResponse = await pluginManager.InvokeServiceAsync(request, ct);
            return Ok(platformResponse);
        }

        var presentedSecret = Request.Headers[PluginInteropAuth.InternalSecretHeaderName].FirstOrDefault();
        if (string.IsNullOrWhiteSpace(presentedSecret))
        {
            return Unauthorized(new MessageResponse("未授权调用：缺少有效身份凭据"));
        }

        var callerPluginId = pluginManager.ResolveCallerPluginId(presentedSecret);
        if (string.IsNullOrWhiteSpace(callerPluginId))
        {
            return Unauthorized(new MessageResponse("未授权调用：插件内部密钥无效"));
        }

        var response = await pluginManager.InvokeServiceForCallerAsync(request, callerPluginId, ct);
        if (!response.Success && response.StatusCode == StatusCodes.Status403Forbidden)
        {
            return Results.Json(response, AppJsonSerializerContext.Default.PluginInvokeResponse, statusCode: StatusCodes.Status403Forbidden);
        }

        return Ok(response);
    }

    [HttpPost("{id}/Build")]
    public async Task<IResult> BuildPlugin(string id, CancellationToken ct)
    {
        var result = await pluginManager.BuildPluginAsync(id, ct);
        return Ok(result);
    }

    [HttpGet("Preferences")]
    public async Task<IResult> GetPreferences([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore)
    {
        var bundle = await prefStore.GetBundleAsync();
        return Ok(bundle);
    }

    [HttpPut("Preferences/Ui")]
    public async Task<IResult> SetUiPreference([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, [FromBody] WorkspaceUiPrefUpdateRequest request)
    {
        var key = request.Key?.Trim() ?? "";
        if (string.IsNullOrWhiteSpace(key)
            || (!key.StartsWith("plugins.", StringComparison.OrdinalIgnoreCase)
                && !key.StartsWith("ui.", StringComparison.OrdinalIgnoreCase)))
        {
            return BadRequest(new MessageResponse("非法的 UI 偏好键"));
        }
        if (key.Length > 128 || (request.Value?.Length ?? 0) > 16384)
        {
            return BadRequest(new MessageResponse("UI 偏好参数过长"));
        }

        await prefStore.SetUiPrefAsync(key, request.Value ?? "");
        return Ok(new MessageResponse("已保存界面偏好"));
    }

    [HttpPut("{id}/Preference")]
    public async Task<IResult> UpdatePluginPreference([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string id, [FromBody] PluginUserPrefUpdateRequest request)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        var updated = await prefStore.UpsertPluginPrefAsync(id, request);
        if (request.IsArchived == true)
        {
            // 归档联动：统一状态机仲裁后关闭内存态自启并立即停止运行中实例（未运行安全幂等）。
            var cancelToken = HttpContext?.RequestAborted ?? CancellationToken.None;
            var lifecycle = await ((LinuxWebTool.Infrastructure.Features.Plugins.PluginManager)pluginManager).EvaluateLifecycleActionAsync(
                id,
                LinuxWebTool.Infrastructure.Features.Plugins.PluginLifecycleAction.Archive,
                cancelToken);
            if (!lifecycle.Allowed)
            {
                return StatusCode(StatusCodes.Status409Conflict, new MessageResponse(lifecycle.Message ?? "插件当前状态不允许归档"));
            }
            await pluginManager.SetAutoStartAsync(id, false, cancelToken);
            await pluginManager.StopAsync(id, isManual: true, cancelToken);
        }

        return Ok(updated);
    }

    [HttpGet("{id}/WorkbenchPreference")]
    public async Task<IResult> GetWorkbenchPreference(
        [FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore,
        string id)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        var configJson = await prefStore.GetWorkbenchPrefAsync(id);
        return Ok(new WorkbenchPreferenceDto { PluginId = id, ConfigJson = configJson ?? "" });
    }

    [HttpPut("{id}/WorkbenchPreference")]
    public async Task<IResult> SaveWorkbenchPreference(
        [FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore,
        string id,
        [FromBody] WorkbenchPreferenceUpdateRequest request)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        var raw = (request?.ConfigJson ?? "").Trim();
        if (raw.Length > 65536)
        {
            return BadRequest(new MessageResponse("工作台偏好数据过大"));
        }
        if (raw.Length > 0)
        {
            try
            {
                using var _ = JsonDocument.Parse(raw);
            }
            catch (JsonException)
            {
                return BadRequest(new MessageResponse("工作台偏好数据不是有效 JSON"));
            }
        }

        await prefStore.SetWorkbenchPrefAsync(id, raw);
        return Ok(new WorkbenchPreferenceDto { PluginId = id, ConfigJson = raw });
    }

    [HttpPost("{id}/TrackUsage")]
    public async Task<IResult> TrackUsage([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string id)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        await prefStore.TrackUsageAsync(id);
        return Ok(new MessageResponse("ok"));
    }

    [HttpPost("Groups")]
    public async Task<IResult> CreateGroup([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, [FromBody] PluginGroupUpsertRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Name))
        {
            return BadRequest(new MessageResponse("分组名称不能为空"));
        }

        var created = await prefStore.CreateGroupAsync(request);
        return Ok(created);
    }

    [HttpPut("Groups/{groupId}")]
    public async Task<IResult> UpdateGroup([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string groupId, [FromBody] PluginGroupUpsertRequest request)
    {
        if (string.IsNullOrWhiteSpace(groupId))
        {
            return BadRequest(new MessageResponse("分组 ID 不能为空"));
        }

        var updated = await prefStore.UpdateGroupAsync(groupId, request);
        return updated != null ? Ok(updated) : NotFound(new MessageResponse("未找到指定分组"));
    }

    [HttpDelete("Groups/{groupId}")]
    public async Task<IResult> DeleteGroup([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string groupId)
    {
        if (string.IsNullOrWhiteSpace(groupId))
        {
            return BadRequest(new MessageResponse("分组 ID 不能为空"));
        }

        var deleted = await prefStore.DeleteGroupAsync(groupId);
        return deleted ? Ok(new MessageResponse("分组已删除")) : NotFound(new MessageResponse("未找到指定分组"));
    }
}
