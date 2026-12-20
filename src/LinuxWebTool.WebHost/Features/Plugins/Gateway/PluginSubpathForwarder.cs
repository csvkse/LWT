using System.Net;
using System.Net.Http;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Yarp.ReverseProxy.Forwarder;

namespace LinuxWebTool.WebHost.Features.Plugins.Gateway;

/// <summary>
/// 子路径反代转发结果。区分「已转发」与「转发失败」，避免把上游真实的 502 误判为连接失败。
/// </summary>
/// <param name="Forwarded">是否已完成转发；true 时上游响应（含状态码与响应头）已原样写出。</param>
/// <param name="StatusCode">转发完成时为上游状态码；转发失败时为平台合成的 <c>502</c>。</param>
public readonly record struct PluginForwardResult(bool Forwarded, int StatusCode);

/// <summary>
/// 插件子路径反向代理转发器：把已通过鉴权与仲裁的请求经 YARP <see cref="IHttpForwarder"/> 转发到插件上游。
/// 只负责单次转发与失败归一，不参与路由解析、鉴权与响应体改写（改写由 <see cref="PluginSubpathProxyTransformer"/> 承担）。
/// </summary>
public sealed class PluginSubpathForwarder(
    IHttpForwarder forwarder,
    ILogger<PluginSubpathForwarder> logger)
{
    /// <summary>
    /// 全局共享的出站 HTTP 客户端。静态单例可复用 socket 池；禁用代理、自动重定向、解压与 Cookie，
    /// 确保上游语义与浏览器行为一致，避免凭据被重定向带出。
    /// </summary>
    private static readonly HttpMessageInvoker Client = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
        EnableMultipleHttp2Connections = true,
        ActivityHeadersPropagator = null
    });

    /// <summary>默认请求配置：关闭响应缓冲以保留 SSE 与流式响应的实时性。</summary>
    private static readonly ForwarderRequestConfig DefaultRequestConfig = new() { AllowResponseBuffering = false };

    /// <summary>依据路由 <c>transport</c> 契约解析缓冲策略与空闲活动超时（unbuffered 默认 600s，显式配置钳制在 10~3600s）。</summary>
    public static ForwarderRequestConfig ResolveRequestConfig(LinuxWebTool.Contracts.Features.Plugins.Contracts.IngressTransportConfig? transport)
    {
        if (transport is null)
        {
            return DefaultRequestConfig;
        }

        var isUnbuffered = string.Equals(transport.BufferPolicy, "unbuffered", StringComparison.OrdinalIgnoreCase);
        var timeoutSeconds = transport.ActivityTimeoutSeconds;
        if (timeoutSeconds <= 0)
        {
            return isUnbuffered
                ? new ForwarderRequestConfig { AllowResponseBuffering = false, ActivityTimeout = TimeSpan.FromSeconds(600) }
                : DefaultRequestConfig;
        }

        var clamped = Math.Clamp(timeoutSeconds, 10, 3600);
        return new ForwarderRequestConfig
        {
            AllowResponseBuffering = false,
            ActivityTimeout = TimeSpan.FromSeconds(clamped)
        };
    }

    /// <summary>
    /// 转发当前请求到策略声明的上游。
    /// </summary>
    /// <param name="context">当前请求上下文。</param>
    /// <param name="policy">由 <see cref="PluginGatewayRouteResolver"/> 解析出的不可变转发策略。</param>
    /// <param name="internalSecret">插件内部密钥；null 或空时不注入内部头。</param>
    /// <param name="ct">取消令牌。</param>
    /// <param name="onUnauthorized">
    /// 上游对挂载根返回 401 时的入口引导回调；返回 true 表示已写出重定向，上游响应不再复制。
    /// </param>
    /// <returns>
    /// 转发成功时为 <see cref="PluginForwardResult.Forwarded"/> 为 true 的结果，状态码取上游响应；
    /// 转发失败时为 false 且状态码为 <see cref="StatusCodes.Status502BadGateway"/>。
    /// </returns>
    public async Task<PluginForwardResult> ForwardAsync(
        HttpContext context,
        PluginProxyPolicy policy,
        string? internalSecret,
        CancellationToken ct,
        Func<HttpContext, Task<bool>>? onUnauthorized = null)
    {
        var transformer = new PluginSubpathProxyTransformer(policy, internalSecret, onUnauthorized);
        var requestConfig = ResolveRequestConfig(policy.Transport);

        var error = await forwarder.SendAsync(context, policy.Destination, Client, requestConfig, transformer, ct);
        if (error == ForwarderError.None)
        {
            return new PluginForwardResult(true, context.Response.StatusCode);
        }

        logger.LogWarning("[PluginSubpathProxy] '{PluginId}' 转发失败: {Error}", policy.PluginId, error);
        return new PluginForwardResult(false, StatusCodes.Status502BadGateway);
    }
}
