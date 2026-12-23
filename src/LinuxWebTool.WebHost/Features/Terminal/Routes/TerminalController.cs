using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;
using LinuxWebTool.Contracts.Features.Terminal.Contracts;
using LinuxWebTool.Infrastructure.Features.Terminal.Platform;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
namespace LinuxWebTool.WebHost.Features.Terminal.Routes;

/// <summary>终端会话管理控制器。</summary>
[ApiController]
[Route("api/[controller]")]
[Authorize]
public class TerminalController(
    IPtySessionManager pty,
    TerminalDependencyService dependencies,
    IDockerEngineAdapter? dockerAdapter = null,
    IConfiguration? configuration = null,
    ILogger<TerminalController>? logger = null,
    TerminalSessionInspector? sessionInspector = null) : MinimalApi.ControllerBase
{
    [HttpGet("Support")]
    public IResult Support() => Results.Json(dependencies.Detect(), AppJsonSerializerContext.Default.TerminalCapabilities);

    [HttpGet("Sessions")]
    public IResult ListSessions() => Results.Json(pty.ListSessions().ToArray(), AppJsonSerializerContext.Default.TerminalSessionInfoArray);

    [HttpGet("Sessions/{sessionId}")]
    public IResult SessionDetails(string sessionId) => pty.GetSessionInfo(sessionId) is { } session
        ? Results.Json(session, AppJsonSerializerContext.Default.TerminalSessionInfo)
        : NotFound(new MessageResponse("会话不存在或服务已重启"));

    [HttpPatch("Sessions/{sessionId}")]
    public IResult UpdateSession(string sessionId, [FromBody] TerminalSessionUpdateRequest request)
    {
        if (request.Name is not null && (string.IsNullOrWhiteSpace(request.Name) || request.Name.Length > 80 || request.Name.Any(char.IsControl)))
            return BadRequest(new MessageResponse("名称必须为 1 至 80 个可显示字符"));
        return pty.UpdateSession(sessionId, request) ? Results.NoContent() : NotFound(new MessageResponse("会话不存在"));
    }

    [HttpPost("Sessions/{sessionId}/Attachment")]
    public IResult AttachmentTicket(string sessionId) => pty.IssueAttachmentTicket(sessionId) is { } ticket
        ? Results.Json(new TerminalAttachmentTicket(ticket), AppJsonSerializerContext.Default.TerminalAttachmentTicket)
        : NotFound(new MessageResponse("会话不存在或附着请求过多"));

    private static IResult? ValidateHostDirectory(string normalized)
    {
        var physical = normalized;
        if (OperatingSystem.IsLinux())
        {
            try { physical = HostPathResolver.ResolvePhysicalPath(normalized); }
            catch (ArgumentException) { return Results.BadRequest(new MessageResponse("工作目录必须是有效的绝对路径")); }
            if (!Directory.Exists(HostPathResolver.HostProcRoot)) physical = normalized;
        }
        if (!Directory.Exists(physical))
            return Results.BadRequest(new MessageResponse("工作目录不存在或不是目录"));
        try
        {
            using var entries = Directory.EnumerateFileSystemEntries(physical).GetEnumerator();
            entries.MoveNext();
        }
        catch (UnauthorizedAccessException)
        {
            return Results.Json(new MessageResponse("无权限访问工作目录"), statusCode: StatusCodes.Status403Forbidden);
        }
        catch (Exception ex) when (ex is IOException or ArgumentException or NotSupportedException)
        {
            return Results.BadRequest(new MessageResponse("无法访问工作目录"));
        }
        return null;
    }

    private static IResult? ValidateDockerDirectory(int containerPid, string normalized)
    {
        if (!OperatingSystem.IsLinux()) return null;
        var procRoot = containerPid > 0 ? $"/proc/{containerPid}/root" : "";
        if (procRoot.Length == 0 || !Directory.Exists(procRoot))
            return Results.Json(new TerminalCodedError("container_unavailable", "容器运行进程不可用"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
        var physical = normalized == "/" ? procRoot : $"{procRoot}{normalized}";
        if (!Directory.Exists(physical))
            return Results.BadRequest(new MessageResponse("工作目录不存在或不是目录"));
        try
        {
            using var entries = Directory.EnumerateFileSystemEntries(physical).GetEnumerator();
            entries.MoveNext();
        }
        catch (UnauthorizedAccessException)
        {
            return Results.Json(new MessageResponse("无权限访问工作目录"), statusCode: StatusCodes.Status403Forbidden);
        }
        catch (Exception ex) when (ex is IOException or ArgumentException or NotSupportedException)
        {
            return Results.BadRequest(new MessageResponse("无法访问工作目录"));
        }
        return null;
    }

    private static bool TryPrepareContainerDirectory(string? requested, out string normalized, out IResult? error)
    {
        normalized = "";
        error = null;
        var candidate = requested?.Trim() ?? "";
        if (candidate.Length == 0 || candidate.Length > 4096 || candidate.Any(char.IsControl) || !Path.IsPathFullyQualified(candidate))
        {
            error = Results.BadRequest(new MessageResponse("工作目录必须是有效的绝对路径"));
            return false;
        }
        try
        {
            normalized = Path.GetFullPath(candidate);
            if (!Directory.Exists(normalized))
            {
                error = Results.BadRequest(new MessageResponse("工作目录不存在或不是目录"));
                return false;
            }
            using var entries = Directory.EnumerateFileSystemEntries(normalized).GetEnumerator();
            entries.MoveNext();
            return true;
        }
        catch (UnauthorizedAccessException)
        {
            error = Results.Json(new MessageResponse("无权限访问工作目录"), statusCode: StatusCodes.Status403Forbidden);
            return false;
        }
        catch (Exception ex) when (ex is IOException or ArgumentException or NotSupportedException)
        {
            error = Results.BadRequest(new MessageResponse("无法访问工作目录"));
            return false;
        }
    }

    private static bool TryNormalizePosixDirectory(string requested, out string normalized, out IResult? error)
    {
        normalized = "";
        error = null;
        try
        {
            normalized = HostPathResolver.NormalizePosixPath(requested);
            return true;
        }
        catch (ArgumentException)
        {
            error = Results.BadRequest(new MessageResponse("工作目录必须是有效的绝对路径"));
            return false;
        }
    }

    [HttpPost("Sessions")]
    public async Task<IResult> CreateSession([FromBody] TerminalSessionCreateRequest request)
    {
        var rawTarget = request.Target?.Trim() ?? "container";
        var normalizedTarget = TerminalTargetNormalizer.Normalize(rawTarget);
        var isHost = string.Equals(normalizedTarget, "host", StringComparison.OrdinalIgnoreCase);
        var isDocker = normalizedTarget.StartsWith("docker:", StringComparison.OrdinalIgnoreCase);

        var resolvedTarget = normalizedTarget;
        int? targetPid = TerminalTargetNormalizer.ExtractDockerProcessId(rawTarget);
        string cwd;

        if (isDocker && dockerAdapter != null)
        {
            var rawId = TerminalTargetNormalizer.NormalizeDockerId(rawTarget);
            var inspect = await dockerAdapter.InspectContainerAsync(rawId, HttpContext.RequestAborted);
            if (inspect == null)
            {
                return NotFound(new MessageResponse($"容器 [{rawId}] 不存在"));
            }
            if (!inspect.Running || inspect.Pid <= 0)
            {
                return BadRequest(new MessageResponse($"容器 [{inspect.Name}] 未处于运行状态，无法打开交互终端"));
            }
            resolvedTarget = $"docker:{inspect.Id}";
            targetPid = inspect.Pid;
            if (request.WorkingDirectory is not null)
            {
                if (!TryNormalizePosixDirectory(request.WorkingDirectory, out var normalizedDockerDir, out var dirError))
                    return dirError!;
                var validation = ValidateDockerDirectory(inspect.Pid, normalizedDockerDir);
                if (validation != null) return validation;
                cwd = normalizedDockerDir;
            }
            else
            {
                cwd = "/";
                if (!string.IsNullOrWhiteSpace(inspect.WorkingDir)
                    && TryNormalizePosixDirectory(inspect.WorkingDir, out var defaultDockerDir, out _)
                    && ValidateDockerDirectory(inspect.Pid, defaultDockerDir) == null)
                {
                    cwd = defaultDockerDir;
                }
            }
        }
        else if (isDocker)
        {
            if (request.WorkingDirectory is not null)
            {
                if (!TryNormalizePosixDirectory(request.WorkingDirectory, out var normalizedDockerDir, out var dirError))
                    return dirError!;
                cwd = normalizedDockerDir;
            }
            else
            {
                cwd = "/";
            }
        }
        else if (isHost)
        {
            cwd = "/root";
            if (request.WorkingDirectory is not null)
            {
                if (!TryNormalizePosixDirectory(request.WorkingDirectory, out var normalizedHostDir, out var dirError))
                    return dirError!;
                var validation = ValidateHostDirectory(normalizedHostDir);
                if (validation != null) return validation;
                cwd = normalizedHostDir;
            }
        }
        else if (request.WorkingDirectory is not null)
        {
            if (!TryPrepareContainerDirectory(request.WorkingDirectory, out var containerDir, out var containerError))
                return containerError!;
            cwd = containerDir;
        }
        else
        {
            cwd = TerminalWorkingDirectoryResolver.ResolveContainerDefault(configuration, logger);
        }

        var apiKey = HttpContext.Items["CurrentApiKey"] as ApiKeyEntity;
        if (!string.IsNullOrWhiteSpace(apiKey?.AllowedPaths) && !isDocker)
        {
            if (request.WorkingDirectory is null)
            {
                var roots = PathScopeGuard.GetAllowedRoots(apiKey.AllowedPaths);
                if (roots.Count > 0)
                {
                    cwd = roots[0];
                }
            }
            else
            {
                if (!PathScopeGuard.IsAllowed(cwd, apiKey.AllowedPaths, out var failureReason))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse(failureReason ?? "工作目录超出 API Key 授权范围"));
                }
            }
        }

        var options = new PtyStartOptions(
            Executable: request.Executable,
            WorkingDirectory: cwd,
            Columns: request.Columns > 0 ? request.Columns : 80,
            Rows: request.Rows > 0 ? request.Rows : 24,
            Target: resolvedTarget,
            TargetPid: targetPid);

        try
        {
            var session = await pty.CreateSessionAsync(options, HttpContext.RequestAborted).ConfigureAwait(false);
            return Results.Json(new TerminalSessionCreateResponse(session.SessionId, session.ProcessId, cwd), AppJsonSerializerContext.Default.TerminalSessionCreateResponse);
        }
        catch (InvalidOperationException ex)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse(ex.Message));
        }
    }

    [HttpPost("Sessions/{sessionId}/ChangeDirectory")]
    public async Task<IResult> ChangeDirectory(string sessionId, [FromBody] TerminalChangeDirectoryRequest request)
    {
        var info = pty.GetSessionInfo(sessionId);
        if (info is null) return NotFound(new MessageResponse("会话不存在或服务已重启"));
        if (string.Equals(info.State, "Exited", StringComparison.OrdinalIgnoreCase))
            return Results.Json(new TerminalCodedError("session_exited", "会话已结束"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);

        var sessionTarget = TerminalTargetNormalizer.Normalize(info.Target);
        var requestedTarget = string.IsNullOrWhiteSpace(request.Target) ? sessionTarget : TerminalTargetNormalizer.Normalize(request.Target);
        if (!TerminalTargetNormalizer.AreEqual(sessionTarget, requestedTarget))
            return Results.Json(new TerminalCodedError("target_mismatch", "目标环境与会话不匹配"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);

        var requested = request.WorkingDirectory;
        if (string.IsNullOrWhiteSpace(requested) || requested.Length > 4096 || requested.Any(char.IsControl))
            return BadRequest(new MessageResponse("工作目录必须是有效的绝对路径"));

        var isHost = string.Equals(sessionTarget, "host", StringComparison.OrdinalIgnoreCase);
        var isDocker = sessionTarget.StartsWith("docker:", StringComparison.OrdinalIgnoreCase);
        string normalized;

        if (isDocker)
        {
            if (!TryNormalizePosixDirectory(requested, out normalized, out var dirError))
                return dirError!;
            var containerId = sessionTarget["docker:".Length..];
            if (dockerAdapter != null)
            {
                var inspect = await dockerAdapter.InspectContainerAsync(containerId, HttpContext.RequestAborted);
                if (inspect is null) return NotFound(new MessageResponse($"容器 [{containerId}] 不存在"));
                if (!inspect.Running || inspect.Pid <= 0)
                    return Results.Json(new TerminalCodedError("container_unavailable", "容器未处于运行状态"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
                var validation = ValidateDockerDirectory(inspect.Pid, normalized);
                if (validation != null) return validation;
            }
        }
        else if (isHost)
        {
            if (!TryNormalizePosixDirectory(requested, out normalized, out var dirError))
                return dirError!;
            var validation = ValidateHostDirectory(normalized);
            if (validation != null) return validation;
        }
        else
        {
            if (!TryPrepareContainerDirectory(requested, out normalized, out var dirError))
                return dirError!;
        }

        var apiKey = HttpContext.Items["CurrentApiKey"] as ApiKeyEntity;
        if (!string.IsNullOrWhiteSpace(apiKey?.AllowedPaths) && !isDocker)
        {
            if (!PathScopeGuard.IsAllowed(normalized, apiKey.AllowedPaths, out var failureReason))
                return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse(failureReason ?? "工作目录超出 API Key 授权范围"));
        }

        var accepted = await pty.TryChangeDirectoryAsync(sessionId, normalized, HttpContext.RequestAborted).ConfigureAwait(false);
        if (!accepted)
        {
            var latest = pty.GetSessionInfo(sessionId);
            if (latest is null) return NotFound(new MessageResponse("会话不存在或服务已重启"));
            if (string.Equals(latest.State, "Exited", StringComparison.OrdinalIgnoreCase))
                return Results.Json(new TerminalCodedError("session_exited", "会话已结束"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
            return Results.Json(new TerminalCodedError("session_busy", "会话当前忙碌，无法安全切换目录"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
        }

        return Results.Json(new TerminalChangeDirectoryResponse(normalized, sessionTarget, "accepted"), AppJsonSerializerContext.Default.TerminalChangeDirectoryResponse);
    }


    private bool SessionToolsEnabled =>
        !string.Equals(configuration?["Terminal:EnableSessionTools"], "false", StringComparison.OrdinalIgnoreCase);

    private async Task<(string? ProcRoot, IResult? Error)> ResolveSessionProcRootAsync(TerminalSessionInfo info, CancellationToken ct)
    {
        if (!OperatingSystem.IsLinux())
            return (null, Results.Json(new TerminalCodedError("session_tools_unavailable", "当前平台不支持会话诊断工具"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict));
        var target = TerminalTargetNormalizer.Normalize(info.Target);
        if (target.StartsWith("docker:", StringComparison.OrdinalIgnoreCase))
        {
            var containerId = TerminalTargetNormalizer.NormalizeDockerId(target);
            if (dockerAdapter is null)
                return (null, Results.Json(new TerminalCodedError("container_unavailable", "容器运行进程不可用"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict));
            var inspect = await dockerAdapter.InspectContainerAsync(containerId, ct).ConfigureAwait(false);
            if (inspect is null || !inspect.Running || inspect.Pid <= 0)
                return (null, Results.Json(new TerminalCodedError("container_unavailable", "容器未处于运行状态"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict));
            var root = $"/proc/{inspect.Pid}/root/proc";
            if (!Directory.Exists(root))
                return (null, Results.Json(new TerminalCodedError("container_unavailable", "容器进程空间不可用"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict));
            return (root, null);
        }
        if (string.Equals(target, "host", StringComparison.OrdinalIgnoreCase))
        {
            var hostRoot = HostPathResolver.HostProcRoot + "/proc";
            if (!Directory.Exists(hostRoot))
                return (null, Results.Json(new TerminalCodedError("host_unavailable", "宿主进程空间不可用"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict));
            return (hostRoot, null);
        }
        return Directory.Exists("/proc") ? ("/proc", null) : (null, Results.Json(new TerminalCodedError("session_tools_unavailable", "进程空间不可用"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict));
    }

    [HttpGet("Sessions/{sessionId}/Processes")]
    public async Task<IResult> SessionProcesses(string sessionId, [FromQuery] string? sort = null, [FromQuery] string? q = null, [FromQuery] int limit = 20)
    {
        if (!SessionToolsEnabled)
            return Results.Json(new TerminalCodedError("session_tools_disabled", "会话诊断工具已关闭"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status403Forbidden);
        var info = pty.GetSessionInfo(sessionId);
        if (info is null) return NotFound(new MessageResponse("会话不存在或服务已重启"));
        if (string.Equals(info.State, "Exited", StringComparison.OrdinalIgnoreCase))
            return Results.Json(new TerminalCodedError("session_exited", "会话已结束"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
        var (procRoot, error) = await ResolveSessionProcRootAsync(info, HttpContext.RequestAborted).ConfigureAwait(false);
        if (error is not null) return error;
        var inspector = sessionInspector ?? new TerminalSessionInspector();
        var report = await inspector.QueryProcessesAsync(procRoot!, TerminalTargetNormalizer.Normalize(info.Target), sort, q, limit, HttpContext.RequestAborted).ConfigureAwait(false);
        if (report is null)
            return Results.Json(new TerminalCodedError("session_tools_unavailable", "目标进程空间暂不可用"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
        return Results.Json(report, AppJsonSerializerContext.Default.TerminalProcessReport);
    }

    [HttpGet("Sessions/{sessionId}/Network")]
    public async Task<IResult> SessionNetwork(string sessionId, [FromQuery] string? state = null, [FromQuery] int limit = 50)
    {
        if (!SessionToolsEnabled)
            return Results.Json(new TerminalCodedError("session_tools_disabled", "会话诊断工具已关闭"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status403Forbidden);
        var info = pty.GetSessionInfo(sessionId);
        if (info is null) return NotFound(new MessageResponse("会话不存在或服务已重启"));
        if (string.Equals(info.State, "Exited", StringComparison.OrdinalIgnoreCase))
            return Results.Json(new TerminalCodedError("session_exited", "会话已结束"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
        var (procRoot, error) = await ResolveSessionProcRootAsync(info, HttpContext.RequestAborted).ConfigureAwait(false);
        if (error is not null) return error;
        var inspector = sessionInspector ?? new TerminalSessionInspector();
        var report = await inspector.QueryNetworkAsync(procRoot!, TerminalTargetNormalizer.Normalize(info.Target), state, limit, HttpContext.RequestAborted).ConfigureAwait(false);
        if (report is null)
            return Results.Json(new TerminalCodedError("session_tools_unavailable", "目标进程空间暂不可用"), AppJsonSerializerContext.Default.TerminalCodedError, statusCode: StatusCodes.Status409Conflict);
        return Results.Json(report, AppJsonSerializerContext.Default.TerminalNetworkReport);
    }

    [HttpDelete("Sessions/{sessionId}")]
    public async Task<IResult> CloseSession(string sessionId)
    {
        var closed = await pty.CloseSessionAsync(sessionId, HttpContext.RequestAborted).ConfigureAwait(false);
        return closed ? Results.NoContent() : NotFound(new MessageResponse("会话不存在"));
    }
}
