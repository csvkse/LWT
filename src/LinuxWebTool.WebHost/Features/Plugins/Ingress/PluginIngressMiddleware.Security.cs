using System.Net;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;

namespace LinuxWebTool.WebHost.Features.Plugins.Ingress;

/// <summary>
/// Ingress 安全守卫实现（纯静态无状态职责：CIDR 网段过滤 + 策略注册表鉴权）。
/// </summary>
public sealed partial class PluginIngressMiddleware
{
    private static (bool IsAllowed, string? Reason) EvaluateSecurity(
        HttpContext context,
        PluginInstanceDto plugin,
        IngressSecurityConfig security)
    {
        // 1. IP CIDR 范围校验
        if (!string.IsNullOrWhiteSpace(security.AllowedSubnets) && security.AllowedSubnets != "*")
        {
            var remoteIp = context.Connection.RemoteIpAddress;
            if (remoteIp == null)
            {
                return (false, "无法获取客户端来源 IP");
            }

            if (remoteIp.IsIPv4MappedToIPv6)
            {
                remoteIp = remoteIp.MapToIPv4();
            }

            if (!IsIpInSubnets(remoteIp, security.AllowedSubnets))
            {
                return (false, $"客户端 IP '{remoteIp}' 不在 Ingress 允许网段内");
            }
        }

        // 2. 鉴权模式裁决（委托至可插拔策略注册表）
        return IngressAuthStrategyRegistry.Default.Evaluate(context, plugin, security);
    }

    private static bool IsIpInSubnets(IPAddress remoteIp, string subnetsStr)
    {
        var subnets = subnetsStr.Split([',', ';'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (var subnet in subnets)
        {
            if (subnet == "*") return true;

            if (IPNetwork.TryParse(subnet, out var network))
            {
                if (network.Contains(remoteIp)) return true;
            }
            else if (IPAddress.TryParse(subnet, out var singleIp))
            {
                if (remoteIp.Equals(singleIp)) return true;
            }
        }
        return false;
    }
}
