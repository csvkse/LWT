using System.Security.Cryptography;
using System.Text;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

/// <summary>
/// 插件透明互调网关的调用方身份解析与 ACL 判定。
/// 调用方身份只由宿主用内部密钥恒定时间比对得出，绝不信任调用方自报头。
/// </summary>
public static class PluginInteropAuth
{
    private const string XlwtHeaderPrefix = "X-LWT-";
    private const string InternalSecretHeader = "X-LWT-Internal-Secret";
    private const string CallerPluginHeader = "X-LWT-Caller-Plugin";
    private const string CallerAuthHeader = "X-LWT-Caller-Auth";
    private const string PluginIdHeader = "X-LWT-Plugin-Id";

    public static string InternalSecretHeaderName => InternalSecretHeader;
    public static string CallerPluginHeaderName => CallerPluginHeader;
    public static string CallerAuthHeaderName => CallerAuthHeader;
    public static string PluginIdHeaderName => PluginIdHeader;

    /// <summary>判断头名是否属于平台保留的 <c>X-LWT-*</c> 内部头。</summary>
    public static bool IsReservedHeader(string headerName) =>
        !string.IsNullOrEmpty(headerName) &&
        headerName.StartsWith(XlwtHeaderPrefix, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// 在运行中插件内部密钥表中恒定时间比对调用方密钥，返回对应插件 ID。
    /// 使用 SHA-256 摘要 + <see cref="CryptographicOperations.FixedTimeEquals"/>，避免长度与内容时序泄漏。
    /// </summary>
    public static string? ResolveCallerPluginId(
        string? presentedSecret,
        IEnumerable<KeyValuePair<string, string>> runningSecrets)
    {
        if (string.IsNullOrWhiteSpace(presentedSecret))
        {
            return null;
        }

        var presentedHash = SHA256.HashData(Encoding.UTF8.GetBytes(presentedSecret));
        string? matched = null;

        foreach (var (pluginId, candidateSecret) in runningSecrets)
        {
            if (string.IsNullOrEmpty(pluginId) || string.IsNullOrEmpty(candidateSecret))
            {
                continue;
            }

            var candidateHash = SHA256.HashData(Encoding.UTF8.GetBytes(candidateSecret));
            if (CryptographicOperations.FixedTimeEquals(presentedHash, candidateHash) && matched is null)
            {
                matched = pluginId;
            }
        }

        return matched;
    }

    /// <summary>
    /// ACL 判定：平台会话（<paramref name="callerPluginId"/> 为 null/空）保持放行；
    /// 插件调用方必须在目标清单 <c>security.allowedCallers</c> 中显式列出，否则默认拒绝。
    /// </summary>
    public static bool IsCallerAllowed(PluginManifest manifest, string? callerPluginId)
    {
        if (string.IsNullOrWhiteSpace(callerPluginId))
        {
            return true;
        }

        var allowed = manifest.Security?.AllowedCallers;
        if (allowed is null || allowed.Count == 0)
        {
            return false;
        }

        foreach (var candidate in allowed)
        {
            if (string.Equals(candidate, callerPluginId, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }
}
