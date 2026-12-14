using System.Net.Http;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Plugins.Gateway;

/// <summary>
/// 上游入口引导器（Entry Bootstrapper）。
/// 少数上游工作台只接受一次性引导令牌（随机生成、仅父进程从子进程 stdout 得知、
/// 不可配置也不可关闭），裸访问子路径必然 401。平台在此向插件声明的控制面端点
/// 索取「带令牌的入口 URL」，并以 303 把浏览器重定向过去，令牌随后由上游自己
/// 换成会话 Cookie 并跳回干净地址。
/// 只负责这一次引导重定向；不参与鉴权、状态机与路由仲裁。
/// </summary>
public sealed class PluginEntryBootstrapper(
    IHttpClientFactory httpClientFactory,
    ILogger<PluginEntryBootstrapper> logger)
{
    private const string InternalSecretHeader = "X-LWT-Internal-Secret";

    /// <summary>
    /// 向插件控制面索取入口 URL 并完成重定向。
    /// 任何失败（未实现端点、超时、格式非法）都不改变浏览器语义：调用方继续按原请求转发，
    /// 让上游自己的 401 透出，而不是把平台故障伪装成鉴权失败。
    /// </summary>
    /// <param name="context">当前请求。</param>
    /// <param name="policy">本次转发的策略快照。</param>
    /// <param name="upstreamPort">插件自身分配端口（控制面所在端口）。</param>
    /// <param name="internalSecret">平台注入的内部密钥，缺失时不注入。</param>
    /// <param name="ct">取消令牌。</param>
    /// <returns>已写出重定向返回 true；否则返回 false，调用方应继续转发。</returns>
    public async Task<bool> TryBootstrapAsync(
        HttpContext context,
        PluginProxyPolicy policy,
        int upstreamPort,
        string? internalSecret,
        CancellationToken ct)
    {
        if (policy.Entry is not { Enabled: true } entry || upstreamPort <= 0 || !IsMountRootRequest(context, policy.MountPrefix))
        {
            return false;
        }

        var bootstrapPath = string.IsNullOrWhiteSpace(entry.BootstrapPath) ? "/entry" : entry.BootstrapPath.Trim();
        if (!bootstrapPath.StartsWith('/'))
        {
            bootstrapPath = "/" + bootstrapPath;
        }

        var uri = $"http://127.0.0.1:{upstreamPort}{bootstrapPath}";
        var timeout = entry.TimeoutMs > 0 ? entry.TimeoutMs : 3000;

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromMilliseconds(timeout));

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, uri);
            if (!string.IsNullOrEmpty(internalSecret))
            {
                request.Headers.TryAddWithoutValidation(InternalSecretHeader, internalSecret);
            }

            var client = httpClientFactory.CreateClient(nameof(PluginEntryBootstrapper));
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseContentRead, timeoutCts.Token);
            if (!response.IsSuccessStatusCode)
            {
                logger.LogDebug("[PluginEntry] '{PluginId}' 入口查询返回 {Status}", policy.PluginId, (int)response.StatusCode);
                return false;
            }

            var body = await response.Content.ReadAsStringAsync(timeoutCts.Token);
            var entryUrl = ReadEntryUrl(body);
            if (string.IsNullOrWhiteSpace(entryUrl))
            {
                return false;
            }

            // 只接受挂载根下的路径：控制面给的是上游自身路径（如 "/?token=…"），
            // 拼到挂载前缀后即为浏览器可访问的平台地址。
            var mount = policy.MountPrefix.TrimEnd('/');
            var target = entryUrl.StartsWith('/') ? mount + entryUrl : $"{mount}/{entryUrl}";

            // 防环：目标与当前请求完全一致时不再重定向。上游若拒绝了刚刚签发的
            // 同一个令牌，重定向只会把浏览器钉在这条 URL 上无限跳转。
            var current = $"{context.Request.Path.Value}{context.Request.QueryString.Value}";
            if (string.Equals(target, current, StringComparison.Ordinal))
            {
                logger.LogDebug("[PluginEntry] '{PluginId}' 入口 URL 与当前请求相同，放弃引导", policy.PluginId);
                return false;
            }

            context.Response.StatusCode = StatusCodes.Status303SeeOther;
            context.Response.Headers.CacheControl = "no-store";
            context.Response.Headers.Location = target;
            return true;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            logger.LogDebug("[PluginEntry] '{PluginId}' 入口查询超时（{Timeout}ms）", policy.PluginId, timeout);
            return false;
        }
        catch (Exception ex)
        {
            logger.LogDebug(ex, "[PluginEntry] '{PluginId}' 入口查询失败", policy.PluginId);
            return false;
        }
    }

    /// <summary>
    /// 解析控制面响应中的 <c>url</c> 字段。只读取文档、不套用插件侧模型：
    /// 该响应是平台与插件之间的最小契约（<c>{ "url": "/?token=…" }</c>）。
    /// </summary>
    private static string? ReadEntryUrl(string body)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            return null;
        }

        try
        {
            using var document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind != JsonValueKind.Object
                || !document.RootElement.TryGetProperty("url", out var url)
                || url.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var value = url.GetString();
            return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>
    /// 只有挂载根（或根索引）的 GET 才值得引导：其他路径上游的 401 是真实的接口鉴权结果，
    /// 引导它们只会把正常错误改写成一次无意义跳转。
    /// 已携带 <c>token</c> 的请求同样不引导——那说明浏览器正处于上游的令牌交换流程，
    /// 若该令牌被拒，再次引导会形成无限重定向环。
    /// </summary>
    private static bool IsMountRootRequest(HttpContext context, string mountPrefix)
    {
        if (!HttpMethods.IsGet(context.Request.Method))
        {
            return false;
        }

        if (context.Request.Query.ContainsKey("token"))
        {
            return false;
        }

        var path = context.Request.Path.Value ?? "/";
        var mount = mountPrefix.TrimEnd('/');
        return string.Equals(path, mount, StringComparison.OrdinalIgnoreCase)
               || string.Equals(path, mount + "/", StringComparison.OrdinalIgnoreCase);
    }
}