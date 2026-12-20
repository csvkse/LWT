using LinuxWebTool.WebHost.Features.Nodes;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using LinuxWebTool.WebHost.MinimalApi;
using LinuxWebTool.WebHost.Features.RemoteHost.Endpoints;
using Microsoft.Extensions.FileProviders;
using System.Diagnostics;
using System.Reflection;

namespace LinuxWebTool.WebHost.Composition;

public static class PipelineExtensions
{
    /// <summary>中间件管线：反代头 → 追踪/度量 → 异常 → 路由/限流 → 静态前端 → 认证 → APIKey → CSRF → 授权 → API / 终端 / MCP / 网关 → SPA 回退。</summary>
    public static WebApplication UseApplicationPipeline(this WebApplication app)
    {
        app.UseForwardedHeaders();
        app.UseMiddleware<TraceContextMiddleware>();
        app.UseMiddleware<ExceptionHandlingMiddleware>();
        // 代理节点门禁：位于健康检查、静态文件与全部业务路由之前；显式路由放在门禁之后，
        // 确保 /_agent/invoke 重写目标路径后再执行端点匹配。
        app.UseMiddleware<AgentModeGateMiddleware>();
        app.UseRouting();
        app.UseRateLimiter();

        // 活动 HTTP 请求计数（排除健康检查、指标与自身更新查询接口，供 L3 空闲窗口判定）
        app.UseMiddleware<LinuxWebTool.WebHost.Shared.Middleware.ActiveRequestCounterMiddleware>();

        app.MapGet("/health", async (DbConnectionFactory factory) =>
        {
            var database = false;
            try
            {
                using var connection = factory.CreateConnection();
                await connection.OpenAsync();
                database = connection.State == System.Data.ConnectionState.Open;
            }
            catch
            {
                // 健康检查必须返回可消费的 503，而不是抛出未处理异常。
            }

            var response = new HealthResponse(
                database ? "healthy" : "unhealthy",
                Assembly.GetEntryAssembly()?.GetName().Version?.ToString() ?? "unknown",
                Environment.Version.ToString(),
                OperatingSystem.IsLinux() ? "Linux" : Environment.OSVersion.Platform.ToString(),
                System.Runtime.InteropServices.RuntimeInformation.OSArchitecture.ToString(),
                (long)Environment.TickCount64 / 1000,
                database);
            return database
                ? Results.Ok(response)
                : Results.Json(response, Composition.AppJsonSerializerContext.Default.HealthResponse, statusCode: StatusCodes.Status503ServiceUnavailable);
        }).AllowAnonymous();

        app.MapGet("/api/Metrics", (IAppMetricsService metricsService) =>
        {
            var snapshot = metricsService.GetSnapshot();
            return Results.Json(snapshot, Composition.AppJsonSerializerContext.Default.AppMetricsSnapshot);
        }).AllowAnonymous();

        // 根路径跳转到前端入口。始终注册，代理模式由最前端 AgentModeGateMiddleware 实时返回 404，
        // 保证 full ↔ agent 运行时热切换毫秒级生效且无需重启。
        app.Use(async (context, next) =>
        {
            if (context.Request.Path == "/")
            {
                context.Response.Redirect("/app/");
                return;
            }
            await next();
        });

        app.UseResponseCompression();
        {
            var webRoot = Path.Combine(app.Environment.ContentRootPath, "wwwroot");
            IFileProvider baseProvider = Directory.Exists(webRoot)
                ? new PhysicalFileProvider(webRoot)
                : new EmbeddedFileProvider(typeof(PipelineExtensions).Assembly, "LinuxWebTool.WebHost.wwwroot");
            // L1 前端热更：优先读取 runtime/wwwroot-live，热更切换后实时跟随新目录，缺失时回落镜像内 wwwroot
            var fileProvider = new DynamicWebRootFileProvider(ResolveWwwrootLiveDirectories(app), baseProvider);

            // DefaultFiles、StaticFiles 和 SPA fallback 必须共享同一个 provider。
            app.Environment.WebRootFileProvider = fileProvider;
            app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = fileProvider });
            app.UseStaticFiles(new StaticFileOptions
            {
                FileProvider = fileProvider,
                // 第三方与设计系统静态资源稳定：缓存 7 天；业务文件保持 no-cache 以兼容前端秒级热更
                OnPrepareResponse = context =>
                {
                    var path = context.Context.Request.Path;
                    if (path.StartsWithSegments("/app"))
                    {
                        var cacheControl =
                            path.StartsWithSegments("/app/vendor") || path.StartsWithSegments("/app/design-system")
                                ? "public, max-age=604800"
                                : "no-cache";
                        context.Context.Response.Headers.CacheControl = cacheControl;
                    }
                },
            });
        }

        app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = TimeSpan.FromSeconds(30) });
        app.UseAuthentication();
        app.UseMiddleware<ApiKeyMiddleware>();
        app.UseMiddleware<ResourceTicketMiddleware>();
        app.UseMiddleware<CsrfOriginGuardMiddleware>();
        app.UseAuthorization();
        app.UseMiddleware<JwtRenewalMiddleware>();
        app.UseAntiforgery();
        app.UseMiddleware<LinuxWebTool.WebHost.Features.Plugins.Ingress.PluginIngressMiddleware>();
        app.MapAutoControllers();
        app.MapManagedNodeProxyEndpoints();
        app.MapManagedNodeScanEndpoints();
        LinuxWebTool.WebHost.Features.Plugins.Routes.PluginHostBrokerEndpoints.MapPluginHostBrokerEndpoints(app);
        app.MapTerminalEndpoints();
        app.MapRemoteTerminalEndpoints();
        app.MapMcpEndpoints();
        app.MapReverseProxy();

        // 统一插件平台 (Plugins) HTTP 网关反向代理转发 (/plugins/{pluginId}/*)
        app.Map("/plugins/{pluginId}/{**catch-all}", async (
            string pluginId,
            HttpContext context,
            LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginManager pluginManager,
            LinuxWebTool.WebHost.Features.Plugins.Auth.PluginAuthGatewayEvaluator authEvaluator,
            IHttpClientFactory httpClientFactory) =>
        {
            var ct = context.RequestAborted;
            var plugin = await pluginManager.GetByIdAsync(pluginId, ct);
            if (plugin == null)
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"未找到插件: '{pluginId}'"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            // 1. 策略模式评估微服务鉴权决断
            var authDecision = await authEvaluator.EvaluateAsync(context, plugin.Manifest);
            if (!authDecision.IsAllowed)
            {
                context.Response.StatusCode = authDecision.StatusCode;
                context.Response.ContentType = "application/json; charset=utf-8";
                if (!string.IsNullOrEmpty(authDecision.ChallengeHeader))
                {
                    context.Response.Headers.WWWAuthenticate = authDecision.ChallengeHeader;
                }
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse(authDecision.FailureReason ?? "微服务访问拒绝：未授权"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            // 2. 状态机模式联动微服务生命周期
            if (plugin.State == LinuxWebTool.Contracts.Features.Plugins.Contracts.PluginState.Disabled)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"插件 '{pluginId}' 已被管理员显式禁用"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            if (plugin.State == LinuxWebTool.Contracts.Features.Plugins.Contracts.PluginState.Starting)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.ContentType = "application/json; charset=utf-8";
                context.Response.Headers.RetryAfter = "3";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"插件 '{pluginId}' 正在启动初始化中，请稍候重试"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            if (plugin.State == LinuxWebTool.Contracts.Features.Plugins.Contracts.PluginState.Backoff)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"插件 '{pluginId}' 异常崩溃触发熔断保护 (Backoff)，暂停服务"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            if (!plugin.AllocatedPort.HasValue || plugin.AllocatedPort.Value <= 0)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"插件 '{pluginId}' 未处于运行状态或未声明 HTTP 端口"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            var client = httpClientFactory.CreateClient();
            var port = plugin.AllocatedPort.Value;
            var subPath = context.Request.RouteValues["catch-all"]?.ToString() ?? "";
            var queryString = context.Request.QueryString.Value ?? "";
            var targetUri = $"http://127.0.0.1:{port}/{subPath}{queryString}";

            using var reqMsg = new HttpRequestMessage(new HttpMethod(context.Request.Method), targetUri);

            CopyInboundPluginProxyHeaders(context.Request, reqMsg);

            reqMsg.Headers.TryAddWithoutValidation("X-Forwarded-For", context.Connection.RemoteIpAddress?.ToString() ?? "127.0.0.1");
            reqMsg.Headers.TryAddWithoutValidation("X-Forwarded-Host", context.Request.Host.Value);
            reqMsg.Headers.TryAddWithoutValidation("X-Forwarded-Prefix", $"/plugins/{pluginId}");
            reqMsg.Headers.TryAddWithoutValidation("X-LWT-Plugin-Id", pluginId);
            reqMsg.Headers.TryAddWithoutValidation("X-LWT-Auth-User", authDecision.IdentityName ?? "anonymous");
            reqMsg.Headers.TryAddWithoutValidation("X-LWT-Auth-Type", authDecision.AuthType ?? "Anonymous");

            // 匿名或公开路径严禁注入平台内部密钥
            var resolvedSecret = PluginOutboundHeaderPolicy.ResolveInternalSecretForGateway(
                authDecision.AuthType,
                plugin.InternalSecret);
            PluginOutboundHeaderPolicy.TryInjectInternalSecret(reqMsg, resolvedSecret);

            if (HttpMethods.IsPost(context.Request.Method) ||
                HttpMethods.IsPut(context.Request.Method) ||
                HttpMethods.IsPatch(context.Request.Method))
            {
                reqMsg.Content = new StreamContent(context.Request.Body);
                if (context.Request.ContentType != null)
                {
                    reqMsg.Content.Headers.TryAddWithoutValidation("Content-Type", context.Request.ContentType);
                }
            }

            try
            {
                using var respMsg = await client.SendAsync(reqMsg, HttpCompletionOption.ResponseHeadersRead, context.RequestAborted);
                context.Response.StatusCode = (int)respMsg.StatusCode;
                foreach (var h in respMsg.Headers)
                {
                    if (IsHopByHopHeader(h.Key)) continue;
                    context.Response.Headers[h.Key] = h.Value.ToArray();
                }
                foreach (var h in respMsg.Content.Headers)
                {
                    if (IsHopByHopHeader(h.Key)) continue;
                    context.Response.Headers[h.Key] = h.Value.ToArray();
                }
                await respMsg.Content.CopyToAsync(context.Response.Body, context.RequestAborted);
            }
            catch (Exception ex)
            {
                context.Response.StatusCode = StatusCodes.Status502BadGateway;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"插件后端服务访问失败: {ex.Message}"),
                    AppJsonSerializerContext.Default.MessageResponse);
            }
        });

        // 未匹配的 API 必须返回 JSON 404，不能被 SPA fallback 返回 index.html（否则前端会把 HTML 当业务数据）。
        // 以 /api/{*path} 作为较具体的 fallback endpoint：正常 Controller 路由优先，未知 API 才落到这里。
        app.MapFallback("/api/{*path}", async context =>
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(new MessageResponse("API endpoint not found"), AppJsonSerializerContext.Default.MessageResponse);
        });

        // 静默处理浏览器自动发起的 /favicon.ico 请求，避免无必要的控制台 404 错误
        app.MapGet("/favicon.ico", () => Results.NoContent());
        app.MapFallbackToFile("app/index.html");
        return app;
    }

    private static string[] ResolveWwwrootLiveDirectories(WebApplication app)
    {
        var candidates = new List<string>();
        var configuredRuntime = Environment.GetEnvironmentVariable("LWT_RUNTIME_DIR");
        if (!string.IsNullOrWhiteSpace(configuredRuntime))
        {
            candidates.Add(Path.Combine(configuredRuntime, "wwwroot-live"));
        }
        var dataPaths = app.Services.GetService<LinuxWebTool.Infrastructure.Shared.Support.DataPaths>();
        if (dataPaths is not null)
        {
            candidates.Add(Path.Combine(dataPaths.Root, "runtime", "wwwroot-live"));
        }
        candidates.Add(Path.Combine(app.Environment.ContentRootPath, "data", "runtime", "wwwroot-live"));
        candidates.Add("/app/data/runtime/wwwroot-live");
        return candidates.Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
    }

    /// <summary>
    /// 复制旧式插件转发路径的入站请求头：跳过 Host，并无条件剔除全部 <c>X-LWT-*</c> 内部头，
    /// 防止浏览器伪造 <c>X-LWT-Caller-Plugin</c> / <c>X-LWT-Internal-Secret</c>；
    /// 与 <see cref="LinuxWebTool.WebHost.Features.Plugins.Gateway.PluginSubpathProxyTransformer"/> 保持一致。
    /// </summary>
    public static void CopyInboundPluginProxyHeaders(HttpRequest request, HttpRequestMessage reqMsg)
    {
        PluginOutboundHeaderPolicy.CopySafeInboundHeaders(request, reqMsg);
    }

    private static bool IsHopByHopHeader(string header) =>
        header.Equals("Connection", StringComparison.OrdinalIgnoreCase) ||
        header.Equals("Keep-Alive", StringComparison.OrdinalIgnoreCase) ||
        header.Equals("Proxy-Authenticate", StringComparison.OrdinalIgnoreCase) ||
        header.Equals("Proxy-Authorization", StringComparison.OrdinalIgnoreCase) ||
        header.Equals("TE", StringComparison.OrdinalIgnoreCase) ||
        header.Equals("Trailer", StringComparison.OrdinalIgnoreCase) ||
        header.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase) ||
        header.Equals("Upgrade", StringComparison.OrdinalIgnoreCase);
}

/// <summary>
/// 动态前端文件提供者：每次解析时优先命中 runtime/wwwroot-live（跟随软链切换或目录替换），
/// 不存在时回落到原始 wwwroot 物理目录或内嵌资源。
/// </summary>
internal sealed class DynamicWebRootFileProvider : IFileProvider
{
    private readonly string[] _liveDirectories;
    private readonly IFileProvider _fallback;
    private readonly object _sync = new();
    private PhysicalFileProvider? _liveProvider;
    private string? _liveKey;

    public DynamicWebRootFileProvider(IEnumerable<string> liveDirectories, IFileProvider fallback)
    {
        _liveDirectories = liveDirectories.ToArray();
        _fallback = fallback;
    }

    public IFileInfo GetFileInfo(string subpath) => Resolve().GetFileInfo(subpath);

    public IDirectoryContents GetDirectoryContents(string subpath) => Resolve().GetDirectoryContents(subpath);

    public Microsoft.Extensions.Primitives.IChangeToken Watch(string filter) => Resolve().Watch(filter);

    private IFileProvider Resolve()
    {
        var liveDirectory = TryResolveLiveDirectory();
        if (liveDirectory is null)
        {
            return _fallback;
        }

        lock (_sync)
        {
            if (!string.Equals(_liveKey, liveDirectory, StringComparison.Ordinal))
            {
                _liveProvider?.Dispose();
                _liveProvider = new PhysicalFileProvider(liveDirectory);
                _liveKey = liveDirectory;
            }
            return _liveProvider!;
        }
    }

    private string? TryResolveLiveDirectory()
    {
        foreach (var candidate in _liveDirectories)
        {
            try
            {
                if (!Directory.Exists(candidate))
                {
                    continue;
                }
                var info = new DirectoryInfo(candidate);
                if (info.LinkTarget is not null)
                {
                    var finalTarget = Directory.ResolveLinkTarget(candidate, returnFinalTarget: true);
                    if (finalTarget is not null && Directory.Exists(finalTarget.FullName))
                    {
                        return finalTarget.FullName;
                    }
                }
                return info.FullName;
            }
            catch
            {
                // 软链损坏或权限受限时继续尝试下一候选路径
            }
        }
        return null;
    }
}
