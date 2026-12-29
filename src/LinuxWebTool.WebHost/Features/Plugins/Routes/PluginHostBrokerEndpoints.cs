using System.Diagnostics;
using System.IO.Compression;
using System.Formats.Tar;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace LinuxWebTool.WebHost.Features.Plugins.Routes;

public sealed record BrokerRemoteHostDto(
    string Id,
    string Name,
    string Host,
    int Port,
    string Protocol,
    string Username,
    string AuthType,
    string? HostKeyFingerprint,
    string? Tags);

public sealed record BrokerNodeDto(
    string Id,
    string NodeId,
    string Name,
    string Endpoint,
    string? Tags);

public sealed record BrokerExecRequest(string Command, int TimeoutSeconds = 180);

public sealed record BrokerExecResponse(int ExitCode, string StdOut, string StdErr, long ElapsedMs);

public sealed record BrokerConfirmPrepareRequest(string Action, string Target, string ArgsCanonicalJson, int RiskLevel = 2, string Preview = "");

public sealed record BrokerConfirmPrepareResponse(string ConfirmToken, DateTimeOffset ExpiresAt, string Preview);

public sealed record BrokerConfirmConsumeRequest(string ConfirmToken, string Action, string Target, string ArgsCanonicalJson);

/// <summary>
/// 受控插件宿主代理端点（/api/PluginHostBroker/*）：
/// - 仅允许显式授权的内部插件（当前白名单: remote-build）经 X-LWT-Internal-Secret 访问；
/// - 绝不向插件返回原始 SSH 私钥、密码或 AgentToken 明文；
/// - 所有上传解压与目标目录均执行严格路径规范化与系统关键目录黑名单校验。
/// </summary>
public static class PluginHostBrokerEndpoints
{
    private const string CapRemoteHostsRead = "remote-hosts:read";
    private const string CapRemoteHostsExec = "remote-hosts:exec";
    private const string CapRemoteHostsTunnel = "remote-hosts:tunnel";
    private const string CapManagedNodesExec = "managed-nodes:exec";
    private const string CapHighRiskConfirm = "high-risk:confirm";
    private const long MaxExtractedBytes = 1L * 1024 * 1024 * 1024; // 1 GiB decompression-bomb guard

    private static readonly HttpClient NodeHttpClient = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
        ConnectTimeout = TimeSpan.FromSeconds(5)
    })
    {
        Timeout = TimeSpan.FromMinutes(10)
    };

    public static IEndpointRouteBuilder MapPluginHostBrokerEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/api/PluginHostBroker");

        // 1. 宿主托管 RemoteHosts（脱敏清单 + 受控 exec / tar 上传 / 单文件下载）
        group.MapGet("/RemoteHosts", async (
            HttpContext ctx,
            IPluginManager pluginManager,
            RemoteHostStore store) =>
        {
            if (await AuthorizeAnyCapabilityAsync(ctx, pluginManager, CapRemoteHostsRead, CapRemoteHostsExec) is null)
                return UnauthorizedError(CapRemoteHostsRead);

            var list = await store.GetAllAsync();
            var dtos = list.Select(h => new BrokerRemoteHostDto(
                h.Id, h.Name, h.Host, h.Port, h.Protocol, h.Username, h.AuthType, h.HostKeyFingerprint, h.Tags)).ToList();
            return Results.Json(dtos, AppJsonSerializerContext.Default.ListBrokerRemoteHostDto);
        });

        group.MapPost("/RemoteHosts/{id}/exec", async (
            string id,
            HttpContext ctx,
            IPluginManager pluginManager,
            RemoteHostStore store,
            RemoteHostClientFactory factory,
            ISecurityPolicyEngine policyEngine,
            ISecretScrubber? scrubber) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapRemoteHostsExec) is not { } callerId)
                return UnauthorizedError(CapRemoteHostsExec);

            var req = await JsonSerializer.DeserializeAsync(ctx.Request.Body, AppJsonSerializerContext.Default.BrokerExecRequest, ctx.RequestAborted);
            if (req is null || string.IsNullOrWhiteSpace(req.Command))
                return Results.Json(new MessageResponse("command 不能为空"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var decision = await policyEngine.EvaluateAsync(new SecurityEvaluationContext(
                $"plugin:{callerId}", callerId, SecurityTargetDomain.RemoteCommand, "Execute", id, req.Command, ctx.Connection.RemoteIpAddress?.ToString() ?? string.Empty));
            if (!decision.IsAllowed)
                return Results.Json(new MessageResponse(decision.DeniedReason ?? "安全策略拦截此远程指令执行"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 403);

            var entity = await store.GetByIdAsync(id);
            if (entity is null)
                return Results.Json(new MessageResponse("远程主机不存在"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 404);

            try
            {
                var timeout = TimeSpan.FromSeconds(Math.Clamp(req.TimeoutSeconds, 1, 600));
                await using var adapter = factory.CreateAdapter(entity);
                var res = await adapter.ExecuteCommandAsync(req.Command, timeout, ctx.RequestAborted);
                var dto = new BrokerExecResponse(
                    res.ExitCode,
                    ScrubText(scrubber, res.Output),
                    ScrubText(scrubber, res.ErrorOutput),
                    res.DurationMs);
                return Results.Json(dto, AppJsonSerializerContext.Default.BrokerExecResponse);
            }
            catch (Exception ex)
            {
                return Results.Json(new MessageResponse($"远程命令执行失败: {ScrubText(scrubber, ex.Message)}"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 502);
            }
        });

        group.MapPost("/RemoteHosts/{id}/upload-tar", async (
            string id,
            HttpContext ctx,
            IPluginManager pluginManager,
            RemoteHostStore store,
            RemoteHostClientFactory factory,
            RemoteFileSystemSessionPool sessionPool,
            ISecurityPolicyEngine policyEngine,
            ISecretScrubber? scrubber) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapRemoteHostsExec) is not { } callerId)
                return UnauthorizedError(CapRemoteHostsExec);

            var destDir = ctx.Request.Query["destDir"].FirstOrDefault();
            if (!IsSafeDestDir(destDir))
                return Results.Json(new MessageResponse("destDir 非法或属于系统保护目录"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var decision = await policyEngine.EvaluateAsync(new SecurityEvaluationContext(
                $"plugin:{callerId}", callerId, SecurityTargetDomain.RemoteFile, "Write", id, destDir!, ctx.Connection.RemoteIpAddress?.ToString() ?? string.Empty));
            if (!decision.IsAllowed)
                return Results.Json(new MessageResponse(decision.DeniedReason ?? "安全策略拦截此远程目录写入"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 403);

            var entity = await store.GetByIdAsync(id);
            if (entity is null)
                return Results.Json(new MessageResponse("远程主机不存在"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 404);

            var tmpRemote = $"/tmp/lwt-rb-{Guid.NewGuid():N}.tar.gz";
            try
            {
                var fs = await sessionPool.GetOrCreateAsync(entity, factory, ctx.RequestAborted);
                await fs.WriteFileStreamAsync(tmpRemote, ctx.Request.Body, ctx.RequestAborted);

                await using var adapter = factory.CreateAdapter(entity);
                var qDest = ShellQuote(destDir!);
                var qTmp = ShellQuote(tmpRemote);
                var extractCmd = $"set -e; mkdir -p {qDest} && tar -xzf {qTmp} -C {qDest}; RC=$?; rm -f {qTmp}; exit $RC";
                var res = await adapter.ExecuteCommandAsync(extractCmd, TimeSpan.FromMinutes(5), ctx.RequestAborted);
                if (res.ExitCode != 0)
                {
                    return Results.Json(new MessageResponse($"远端解压失败 (exit={res.ExitCode}): {ScrubText(scrubber, res.ErrorOutput)}"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 500);
                }
                return Results.Json(new MessageResponse("upload-ok"), AppJsonSerializerContext.Default.MessageResponse);
            }
            catch (Exception ex)
            {
                sessionPool.Invalidate(id);
                return Results.Json(new MessageResponse($"远端上传失败: {ScrubText(scrubber, ex.Message)}"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 502);
            }
        });

        group.MapGet("/RemoteHosts/{id}/download-file", async (
            string id,
            HttpContext ctx,
            IPluginManager pluginManager,
            RemoteHostStore store,
            RemoteHostClientFactory factory,
            RemoteFileSystemSessionPool sessionPool,
            ISecurityPolicyEngine policyEngine,
            ISecretScrubber? scrubber) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapRemoteHostsExec) is not { } callerId)
                return UnauthorizedError(CapRemoteHostsExec);

            var remotePath = ctx.Request.Query["path"].FirstOrDefault();
            if (!IsSafeDestDir(remotePath))
                return Results.Json(new MessageResponse("path 非法"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var decision = await policyEngine.EvaluateAsync(new SecurityEvaluationContext(
                $"plugin:{callerId}", callerId, SecurityTargetDomain.RemoteFile, "Read", id, remotePath!, ctx.Connection.RemoteIpAddress?.ToString() ?? string.Empty));
            if (!decision.IsAllowed)
                return Results.Json(new MessageResponse(decision.DeniedReason ?? "安全策略拦截此远程文件读取"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 403);

            var entity = await store.GetByIdAsync(id);
            if (entity is null)
                return Results.Json(new MessageResponse("远程主机不存在"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 404);

            try
            {
                var fs = await sessionPool.GetOrCreateAsync(entity, factory, ctx.RequestAborted);
                await using var stream = await fs.OpenReadStreamAsync(remotePath!, ctx.RequestAborted);
                ctx.Response.StatusCode = StatusCodes.Status200OK;
                ctx.Response.ContentType = "application/octet-stream";
                await stream.CopyToAsync(ctx.Response.Body, ctx.RequestAborted);
                return Results.Empty;
            }
            catch (Exception ex)
            {
                sessionPool.Invalidate(id);
                return Results.Json(new MessageResponse($"远端文件读取失败: {ScrubText(scrubber, ex.Message)}"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 502);
            }
        });

        // 2. LWT 托管节点 ManagedNodes（脱敏清单 + 经 /_agent/invoke/ 受控代理）
        group.MapGet("/Nodes", async (
            HttpContext ctx,
            IPluginManager pluginManager,
            ManagedNodeStore store) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapManagedNodesExec) is null)
                return UnauthorizedError(CapManagedNodesExec);

            var list = await store.GetAllAsync();
            var dtos = list.Select(n => new BrokerNodeDto(n.Id, n.NodeId, n.Name, n.Endpoint, n.Tags)).ToList();
            return Results.Json(dtos, AppJsonSerializerContext.Default.ListBrokerNodeDto);
        });

        group.MapPost("/Nodes/{id}/exec", async (
            string id,
            HttpContext ctx,
            IPluginManager pluginManager,
            ManagedNodeStore store,
            HostCredentialProtector protector) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapManagedNodesExec) is null)
                return UnauthorizedError(CapManagedNodesExec);

            var req = await JsonSerializer.DeserializeAsync(ctx.Request.Body, AppJsonSerializerContext.Default.BrokerExecRequest, ctx.RequestAborted);
            if (req is null || string.IsNullOrWhiteSpace(req.Command))
                return Results.Json(new MessageResponse("command 不能为空"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var entity = await store.GetByIdAsync(id) ?? await store.GetByNodeIdAsync(id);
            if (entity is null)
                return Results.Json(new MessageResponse("托管节点不存在"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 404);

            var token = protector.Decrypt(entity.EncryptedToken, entity.TokenNonce, entity.TokenTag);
            if (string.IsNullOrWhiteSpace(token))
                return Results.Json(new MessageResponse("托管节点未配置有效 AgentToken"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var targetUrl = $"{entity.Endpoint.TrimEnd('/')}/_agent/invoke/api/PluginHostBroker/local/exec";
            using var msg = new HttpRequestMessage(HttpMethod.Post, targetUrl);
            msg.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
            msg.Content = new StringContent(
                JsonSerializer.Serialize(req, AppJsonSerializerContext.Default.BrokerExecRequest),
                Encoding.UTF8,
                "application/json");

            using var resp = await NodeHttpClient.SendAsync(msg, ctx.RequestAborted);
            var body = await resp.Content.ReadAsStringAsync(ctx.RequestAborted);
            return Results.Text(body, "application/json", Encoding.UTF8, (int)resp.StatusCode);
        });

        group.MapPost("/Nodes/{id}/upload-tar", async (
            string id,
            HttpContext ctx,
            IPluginManager pluginManager,
            ManagedNodeStore store,
            HostCredentialProtector protector) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapManagedNodesExec) is null)
                return UnauthorizedError(CapManagedNodesExec);

            var destDir = ctx.Request.Query["destDir"].FirstOrDefault();
            if (!IsSafeDestDir(destDir))
                return Results.Json(new MessageResponse("destDir 非法或属于系统保护目录"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var entity = await store.GetByIdAsync(id) ?? await store.GetByNodeIdAsync(id);
            if (entity is null)
                return Results.Json(new MessageResponse("托管节点不存在"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 404);

            var token = protector.Decrypt(entity.EncryptedToken, entity.TokenNonce, entity.TokenTag);
            if (string.IsNullOrWhiteSpace(token))
                return Results.Json(new MessageResponse("托管节点未配置有效 AgentToken"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var targetUrl = $"{entity.Endpoint.TrimEnd('/')}/_agent/invoke/api/PluginHostBroker/local/upload-tar?destDir={Uri.EscapeDataString(destDir!)}";
            using var msg = new HttpRequestMessage(HttpMethod.Post, targetUrl)
            {
                Content = new StreamContent(ctx.Request.Body)
            };
            msg.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
            msg.Content.Headers.TryAddWithoutValidation("Content-Type", "application/gzip");

            using var resp = await NodeHttpClient.SendAsync(msg, ctx.RequestAborted);
            var body = await resp.Content.ReadAsStringAsync(ctx.RequestAborted);
            return Results.Text(body, "application/json", Encoding.UTF8, (int)resp.StatusCode);
        });

        group.MapGet("/Nodes/{id}/download-file", async (
            string id,
            HttpContext ctx,
            IPluginManager pluginManager,
            ManagedNodeStore store,
            HostCredentialProtector protector) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapManagedNodesExec) is null)
                return UnauthorizedError(CapManagedNodesExec);

            var remotePath = ctx.Request.Query["path"].FirstOrDefault();
            if (!IsSafeDestDir(remotePath))
                return Results.Json(new MessageResponse("path 非法"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var entity = await store.GetByIdAsync(id) ?? await store.GetByNodeIdAsync(id);
            if (entity is null)
                return Results.Json(new MessageResponse("托管节点不存在"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 404);

            var token = protector.Decrypt(entity.EncryptedToken, entity.TokenNonce, entity.TokenTag);
            if (string.IsNullOrWhiteSpace(token))
                return Results.Json(new MessageResponse("托管节点未配置有效 AgentToken"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var targetUrl = $"{entity.Endpoint.TrimEnd('/')}/_agent/invoke/api/PluginHostBroker/local/download-file?path={Uri.EscapeDataString(remotePath!)}";
            using var msg = new HttpRequestMessage(HttpMethod.Get, targetUrl);
            msg.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);

            using var resp = await NodeHttpClient.SendAsync(msg, HttpCompletionOption.ResponseHeadersRead, ctx.RequestAborted);
            if (!resp.IsSuccessStatusCode)
            {
                var errBody = await resp.Content.ReadAsStringAsync(ctx.RequestAborted);
                return Results.Text(errBody, "application/json", Encoding.UTF8, (int)resp.StatusCode);
            }
            ctx.Response.StatusCode = StatusCodes.Status200OK;
            ctx.Response.ContentType = "application/octet-stream";
            await using var s = await resp.Content.ReadAsStreamAsync(ctx.RequestAborted);
            await s.CopyToAsync(ctx.Response.Body, ctx.RequestAborted);
            return Results.Empty;
        });

        // 3. 远端节点本地受控执行入口（仅限通过 /_agent/invoke/ 或管理员会话访问）
        group.MapPost("/local/exec", async (HttpContext ctx) =>
        {
            if (ctx.User?.Identity?.IsAuthenticated != true)
                return UnauthorizedError("local");

            var req = await JsonSerializer.DeserializeAsync(ctx.Request.Body, AppJsonSerializerContext.Default.BrokerExecRequest, ctx.RequestAborted);
            if (req is null || string.IsNullOrWhiteSpace(req.Command))
                return Results.Json(new MessageResponse("command 不能为空"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var sw = Stopwatch.StartNew();
            var shell = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh";
            var psi = new ProcessStartInfo
            {
                FileName = shell,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            if (OperatingSystem.IsWindows())
            {
                psi.ArgumentList.Add("/c");
                psi.ArgumentList.Add(req.Command);
            }
            else
            {
                psi.ArgumentList.Add("-s");
            }

            using var proc = Process.Start(psi);
            if (proc is null)
                return Results.Json(new MessageResponse("无法启动本地 Shell"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 500);

            if (!OperatingSystem.IsWindows())
            {
                await proc.StandardInput.WriteAsync(req.Command);
                proc.StandardInput.Close();
            }

            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted);
            cts.CancelAfter(TimeSpan.FromSeconds(Math.Clamp(req.TimeoutSeconds, 1, 600)));

            var stdoutTask = proc.StandardOutput.ReadToEndAsync(cts.Token);
            var stderrTask = proc.StandardError.ReadToEndAsync(cts.Token);
            try
            {
                await proc.WaitForExitAsync(cts.Token);
            }
            catch (OperationCanceledException)
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
                return Results.Json(new BrokerExecResponse(124, string.Empty, "命令执行超时", sw.ElapsedMilliseconds),
                    AppJsonSerializerContext.Default.BrokerExecResponse);
            }

            var dto = new BrokerExecResponse(proc.ExitCode, await stdoutTask, await stderrTask, sw.ElapsedMilliseconds);
            return Results.Json(dto, AppJsonSerializerContext.Default.BrokerExecResponse);
        });

        group.MapPost("/local/upload-tar", async (HttpContext ctx) =>
        {
            if (ctx.User?.Identity?.IsAuthenticated != true)
                return UnauthorizedError("local");

            var destDir = ctx.Request.Query["destDir"].FirstOrDefault();
            if (!IsSafeDestDir(destDir))
                return Results.Json(new MessageResponse("destDir 非法或属于系统保护目录"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var fullDest = Path.GetFullPath(destDir!);
            Directory.CreateDirectory(fullDest);
            var prefix = fullDest.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;

            long totalExtracted = 0;
            await using var gz = new GZipStream(ctx.Request.Body, CompressionMode.Decompress);
            await using var tar = new TarReader(gz);
            while (await tar.GetNextEntryAsync(copyData: false, ctx.RequestAborted) is { } entry)
            {
                var rel = entry.Name.Replace('\\', '/').TrimStart('/');
                if (string.IsNullOrEmpty(rel) || rel.Split('/').Any(seg => seg is ".." or "."))
                    return Results.Json(new MessageResponse($"检测到非法归档路径: {entry.Name}"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

                var target = Path.GetFullPath(Path.Combine(fullDest, rel));
                if (!target.StartsWith(prefix, StringComparison.Ordinal))
                    return Results.Json(new MessageResponse($"归档目标越界: {entry.Name}"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

                if (entry.EntryType == TarEntryType.Directory)
                {
                    Directory.CreateDirectory(target);
                }
                else if (entry.EntryType == TarEntryType.RegularFile)
                {
                    totalExtracted += entry.Length;
                    if (totalExtracted > MaxExtractedBytes)
                        return Results.Json(new MessageResponse("归档解压总大小超过 1 GiB 上限，已拦截"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 413);
                    Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                    await entry.ExtractToFileAsync(target, overwrite: true, ctx.RequestAborted);
                }
            }

            return Results.Json(new MessageResponse("upload-ok"), AppJsonSerializerContext.Default.MessageResponse);
        });

        group.MapGet("/local/download-file", async (HttpContext ctx) =>
        {
            if (ctx.User?.Identity?.IsAuthenticated != true)
                return UnauthorizedError("local");

            var remotePath = ctx.Request.Query["path"].FirstOrDefault();
            if (!IsSafeDestDir(remotePath))
                return Results.Json(new MessageResponse("path 非法"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var fullPath = Path.GetFullPath(remotePath!);
            if (!File.Exists(fullPath))
                return Results.Json(new MessageResponse("文件不存在"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 404);

            ctx.Response.StatusCode = StatusCodes.Status200OK;
            ctx.Response.ContentType = "application/octet-stream";
            await using var fs = File.OpenRead(fullPath);
            await fs.CopyToAsync(ctx.Response.Body, ctx.RequestAborted);
            return Results.Empty;
        });

        // 4. 复用宿主 HighRiskConfirmService（60s TTL、单次消费、argsHash 绑定）
        group.MapPost("/Confirm/prepare", async (
            HttpContext ctx,
            IPluginManager pluginManager,
            IHighRiskConfirmService confirmService) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapHighRiskConfirm) is not { } callerId)
                return UnauthorizedError(CapHighRiskConfirm);

            var req = await JsonSerializer.DeserializeAsync(ctx.Request.Body, AppJsonSerializerContext.Default.BrokerConfirmPrepareRequest, ctx.RequestAborted);
            if (req is null || string.IsNullOrWhiteSpace(req.Action) || string.IsNullOrWhiteSpace(req.Target))
                return Results.Json(new MessageResponse("action / target 不能为空"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var level = req.RiskLevel >= 3 ? HighRiskLevel.L3 : (req.RiskLevel == 2 ? HighRiskLevel.L2 : HighRiskLevel.L1);
            var prepared = confirmService.Prepare($"plugin:{callerId}", req.Action, req.Target, req.ArgsCanonicalJson ?? "{}", level, req.Preview ?? req.Action, null);
            var dto = new BrokerConfirmPrepareResponse(prepared.ConfirmToken, prepared.ExpiresAt, prepared.Preview);
            return Results.Json(dto, AppJsonSerializerContext.Default.BrokerConfirmPrepareResponse);
        });

        group.MapPost("/Confirm/consume", async (
            HttpContext ctx,
            IPluginManager pluginManager,
            IHighRiskConfirmService confirmService) =>
        {
            if (await AuthorizeCapabilityAsync(ctx, pluginManager, CapHighRiskConfirm) is not { } callerId)
                return UnauthorizedError(CapHighRiskConfirm);

            var req = await JsonSerializer.DeserializeAsync(ctx.Request.Body, AppJsonSerializerContext.Default.BrokerConfirmConsumeRequest, ctx.RequestAborted);
            if (req is null || string.IsNullOrWhiteSpace(req.ConfirmToken))
                return Results.Json(new MessageResponse("confirmToken 不能为空"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 400);

            var result = confirmService.ValidateAndConsume(req.ConfirmToken, $"plugin:{callerId}", req.Action, req.Target, req.ArgsCanonicalJson ?? "{}", null);
            if (!result.Success)
                return Results.Json(new MessageResponse(result.ErrorMessage ?? "确认令牌无效或已过期"), AppJsonSerializerContext.Default.MessageResponse, statusCode: 403);

            return Results.Json(new MessageResponse("confirmed"), AppJsonSerializerContext.Default.MessageResponse);
        });

        return app;
    }

    private static readonly HashSet<string> ForbiddenDestRoots = new(StringComparer.OrdinalIgnoreCase)
    {
        "/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib64",
        "/proc", "/root", "/run", "/sbin", "/sys", "/tmp", "/usr", "/var"
    };

    private static async Task<string?> AuthorizeCapabilityAsync(HttpContext ctx, IPluginManager pluginManager, string requiredCapability)
        => await AuthorizeAnyCapabilityAsync(ctx, pluginManager, requiredCapability);

    private static async Task<string?> AuthorizeAnyCapabilityAsync(HttpContext ctx, IPluginManager pluginManager, params string[] requiredCapabilities)
    {
        var presentedSecret = ctx.Request.Headers[PluginInteropAuth.InternalSecretHeaderName].FirstOrDefault();
        if (string.IsNullOrWhiteSpace(presentedSecret))
            return null;
        var resolved = pluginManager.ResolveCallerPluginId(presentedSecret);
        if (string.IsNullOrWhiteSpace(resolved))
            return null;
        var instance = await pluginManager.GetByIdAsync(resolved, ctx.RequestAborted);
        var caps = instance?.Manifest?.Security?.HostCapabilities;
        if (caps is null || !requiredCapabilities.Any(req => caps.Any(c => string.Equals(c, req, StringComparison.OrdinalIgnoreCase))))
            return null;
        return resolved;
    }

    private static IResult UnauthorizedError(string capability) =>
        Results.Json(new MessageResponse($"未授权：插件未声明或未获准使用宿主能力 '{capability}'"), AppJsonSerializerContext.Default.MessageResponse, statusCode: StatusCodes.Status403Forbidden);

    private static bool IsSafeDestDir(string? dir)
    {
        if (string.IsNullOrWhiteSpace(dir)) return false;
        var trimmed = dir.Trim();
        if (!trimmed.StartsWith('/') || trimmed.Contains('\0')) return false;
        if (trimmed.Split('/').Any(s => s == "..")) return false;
        var clean = trimmed.TrimEnd('/');
        if (clean.Length == 0) return false;
        return !ForbiddenDestRoots.Contains(clean);
    }

    private static string ScrubText(ISecretScrubber? scrubber, string? value) =>
        scrubber is null ? (value ?? string.Empty) : scrubber.Scrub(value);

    private static string ShellQuote(string value) => "'" + value.Replace("'", "'\\''") + "'";
}
