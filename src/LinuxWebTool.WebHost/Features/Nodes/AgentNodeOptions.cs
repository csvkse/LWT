using System.Net;
using Microsoft.Extensions.Configuration;

namespace LinuxWebTool.WebHost.Features.Nodes;

public enum DeploymentMode
{
    Full = 0,
    Agent = 1,
}

/// <summary>
/// 代理节点部署模式配置：部署模式、主控令牌、局域网发现与主控白名单。
/// 支持 LWT_* 环境变量与标准配置键（Deployment:Mode / Agent:* / Discovery:*）。
/// </summary>
public sealed class AgentNodeOptions
{
    public const string DeployModeEnvVar = "LWT_DEPLOY_MODE";
    public const string AgentTokenEnvVar = "LWT_AGENT_TOKEN";
    public const string DiscoveryEnabledEnvVar = "LWT_DISCOVERY_ENABLED";
    public const string DiscoveryPortEnvVar = "LWT_DISCOVERY_PORT";
    public const string AllowedCidrsEnvVar = "LWT_AGENT_ALLOWED_CIDRS";
    public const string EnablePluginsEnvVar = "LWT_AGENT_ENABLE_PLUGINS";
    public const int DefaultDiscoveryPort = 5279;

    public DeploymentMode Mode { get; set; } = DeploymentMode.Full;
    public string? ConfiguredToken { get; init; }
    public bool DiscoveryEnabled { get; init; } = true;
    public int DiscoveryPort { get; init; } = DefaultDiscoveryPort;
    public IReadOnlyList<string> AllowedCidrs { get; init; } = Array.Empty<string>();
    public bool EnablePlugins { get; init; }

    public bool IsAgentMode => Mode == DeploymentMode.Agent;
    public string ModeName => IsAgentMode ? "agent" : "full";

    /// <summary>部署模式是否被 LWT_DEPLOY_MODE 环境变量显式锁定（锁定后禁止运行时热切换）。</summary>
    public bool IsModeLockedByEnv => !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(DeployModeEnvVar));

    public static AgentNodeOptions FromConfiguration(IConfiguration configuration)
    {
        var modeText = ReadSetting(configuration, DeployModeEnvVar, "Deployment:Mode");
        var mode = string.Equals(modeText?.Trim(), "agent", StringComparison.OrdinalIgnoreCase)
            ? DeploymentMode.Agent
            : DeploymentMode.Full;

        var configuredToken = ReadSetting(configuration, AgentTokenEnvVar, "Agent:Token");
        if (string.IsNullOrWhiteSpace(configuredToken))
        {
            configuredToken = null;
        }
        else
        {
            configuredToken = configuredToken.Trim();
        }

        var discoveryEnabled = ParseBool(ReadSetting(configuration, DiscoveryEnabledEnvVar, "Discovery:Enabled"), defaultValue: true);

        var portRaw = ReadSetting(configuration, DiscoveryPortEnvVar, "Discovery:Port");
        var discoveryPort = int.TryParse(portRaw, out var parsedPort) && parsedPort is > 0 and <= 65535
            ? parsedPort
            : DefaultDiscoveryPort;

        var cidrsRaw = ReadSetting(configuration, AllowedCidrsEnvVar, "Agent:AllowedCidrs");
        if (string.IsNullOrWhiteSpace(cidrsRaw))
        {
            var children = configuration.GetSection("Agent:AllowedCidrs").GetChildren().Select(c => c.Value);
            cidrsRaw = string.Join(",", children.Where(v => !string.IsNullOrWhiteSpace(v)));
        }
        var cidrs = string.IsNullOrWhiteSpace(cidrsRaw)
            ? Array.Empty<string>()
            : cidrsRaw.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

        var enablePlugins = ParseBool(ReadSetting(configuration, EnablePluginsEnvVar, "Agent:EnablePlugins"), defaultValue: false);

        return new AgentNodeOptions
        {
            Mode = mode,
            ConfiguredToken = configuredToken,
            DiscoveryEnabled = discoveryEnabled,
            DiscoveryPort = discoveryPort,
            AllowedCidrs = cidrs,
            EnablePlugins = enablePlugins,
        };
    }

    internal static bool TryParseMode(string? raw, out DeploymentMode mode)
    {
        mode = DeploymentMode.Full;
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }

        var normalized = raw.Trim();
        if (string.Equals(normalized, "agent", StringComparison.OrdinalIgnoreCase))
        {
            mode = DeploymentMode.Agent;
            return true;
        }
        if (string.Equals(normalized, "full", StringComparison.OrdinalIgnoreCase))
        {
            mode = DeploymentMode.Full;
            return true;
        }
        return false;
    }

    internal static bool ParseBool(string? raw, bool defaultValue)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return defaultValue;
        }

        return raw.Trim().ToLowerInvariant() switch
        {
            "true" or "1" or "yes" or "on" => true,
            "false" or "0" or "no" or "off" => false,
            _ => defaultValue,
        };
    }

    private static string? ReadSetting(IConfiguration configuration, string envName, string configurationKey)
    {
        var envValue = Environment.GetEnvironmentVariable(envName);
        if (!string.IsNullOrWhiteSpace(envValue))
        {
            return envValue;
        }
        return configuration[configurationKey];
    }
}

/// <summary>IP / CIDR 白名单匹配（空列表表示不限制）。</summary>
public static class CidrMatcher
{
    public static bool IsAllowed(IEnumerable<string> cidrs, IPAddress? address)
    {
        var entries = cidrs as IReadOnlyCollection<string> ?? cidrs.ToArray();
        if (entries.Count == 0)
        {
            return true;
        }

        var normalized = Normalize(address);
        if (normalized is null)
        {
            return false;
        }

        foreach (var entry in entries)
        {
            if (TryParse(entry, out var network, out var prefixLength) && Contains(network, prefixLength, normalized))
            {
                return true;
            }
        }
        return false;
    }

    public static IPAddress? Normalize(IPAddress? address)
    {
        if (address is null)
        {
            return null;
        }
        return address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
    }

    public static bool TryParse(string? text, out IPAddress network, out int prefixLength)
    {
        network = IPAddress.None;
        prefixLength = 0;
        if (string.IsNullOrWhiteSpace(text))
        {
            return false;
        }

        var parts = text.Trim().Split('/', StringSplitOptions.TrimEntries);
        if (parts.Length > 2 || !IPAddress.TryParse(parts[0], out var parsed))
        {
            return false;
        }

        var normalized = Normalize(parsed);
        if (normalized is null)
        {
            return false;
        }

        var maxPrefix = normalized.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork ? 32 : 128;
        var prefix = maxPrefix;
        if (parts.Length == 2 && (!int.TryParse(parts[1], out prefix) || prefix < 0 || prefix > maxPrefix))
        {
            return false;
        }

        network = normalized;
        prefixLength = prefix;
        return true;
    }

    private static bool Contains(IPAddress network, int prefixLength, IPAddress address)
    {
        if (network.AddressFamily != address.AddressFamily)
        {
            return false;
        }

        var networkBytes = network.GetAddressBytes();
        var addressBytes = address.GetAddressBytes();
        var fullBytes = prefixLength / 8;
        for (var i = 0; i < fullBytes; i++)
        {
            if (networkBytes[i] != addressBytes[i])
            {
                return false;
            }
        }

        var remainingBits = prefixLength % 8;
        if (remainingBits > 0)
        {
            var mask = (byte)(0xFF << (8 - remainingBits));
            if ((networkBytes[fullBytes] & mask) != (addressBytes[fullBytes] & mask))
            {
                return false;
            }
        }
        return true;
    }
}
