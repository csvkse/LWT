using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>本机 IPv4 网卡地址与掩码。</summary>
public sealed record LanInterfaceAddress(string InterfaceName, IPAddress Address, IPAddress Mask);

/// <summary>局域网扫描地址计算与 CIDR 限制辅助（单网段严格限制 ≤ /22，即最多 1024 个地址）。</summary>
public static class LanNetworkHelper
{
    public const int MinPrefixLength = 22;
    public const int MaxAddressesPerCidr = 1024;
    public const int DefaultDiscoveryPort = 5279;

    public static IReadOnlyList<LanInterfaceAddress> GetLocalIPv4Interfaces()
    {
        var result = new List<LanInterfaceAddress>();
        try
        {
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up ||
                    nic.NetworkInterfaceType == NetworkInterfaceType.Loopback)
                {
                    continue;
                }

                foreach (var unicast in nic.GetIPProperties().UnicastAddresses)
                {
                    if (unicast.Address.AddressFamily != AddressFamily.InterNetwork)
                    {
                        continue;
                    }

                    var address = unicast.Address;
                    if (IPAddress.IsLoopback(address) || address.Equals(IPAddress.Any))
                    {
                        continue;
                    }

                    IPAddress? mask = unicast.PrefixLength is > 0 and <= 32
                        ? PrefixToMask(unicast.PrefixLength)
                        : unicast.IPv4Mask;
                    var effectiveMask = mask ?? PrefixToMask(24);
                    result.Add(new LanInterfaceAddress(nic.Name, address, effectiveMask));
                }
            }
        }
        catch
        {
            // 网卡枚举失败时退化为空列表，由调用方给出 bridgeNetworkHint 提示。
        }

        return result;
    }

    public static bool IsPrivateIPv4(IPAddress address)
    {
        var normalized = CidrMatcher.Normalize(address);
        if (normalized is null || normalized.AddressFamily != AddressFamily.InterNetwork)
        {
            return false;
        }

        var b = normalized.GetAddressBytes();
        return b[0] == 10
            || (b[0] == 172 && b[1] is >= 16 and <= 31)
            || (b[0] == 192 && b[1] == 168);
    }

    /// <summary>枚举本机非回环私网 IPv4 网卡所在子网；超过 /22 的网段收敛为包含本机地址的 /22。</summary>
    public static List<(IPAddress Network, int PrefixLength)> GetAutoScanCidrs()
    {
        var cidrs = new List<(IPAddress Network, int PrefixLength)>();
        foreach (var item in GetLocalIPv4Interfaces())
        {
            if (!IsPrivateIPv4(item.Address))
            {
                continue;
            }

            var prefix = MaskToPrefix(item.Mask);
            if (prefix < MinPrefixLength)
            {
                prefix = MinPrefixLength;
            }

            var network = ApplyMask(item.Address, PrefixToMask(prefix));
            if (!cidrs.Any(c => c.Network.Equals(network) && c.PrefixLength == prefix))
            {
                cidrs.Add((network, prefix));
            }
        }
        return cidrs;
    }

    public static bool TryParseCidr(string? text, int minPrefixLength, out IPAddress network, out int prefixLength)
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

        var normalized = CidrMatcher.Normalize(parsed);
        if (normalized is null || normalized.AddressFamily != AddressFamily.InterNetwork)
        {
            return false;
        }

        var prefix = 32;
        if (parts.Length == 2 && (!int.TryParse(parts[1], out prefix) || prefix < 0 || prefix > 32))
        {
            return false;
        }

        if (prefix < minPrefixLength)
        {
            return false;
        }

        network = ApplyMask(normalized, PrefixToMask(prefix));
        prefixLength = prefix;
        return true;
    }

    /// <summary>展开 CIDR 内全部 IPv4 地址；超过 <paramref name="maxAddresses"/> 时抛出 ArgumentException。</summary>
    public static List<IPAddress> ExpandCidr(IPAddress network, int prefixLength, int maxAddresses = MaxAddressesPerCidr)
    {
        if (prefixLength is < 0 or > 32)
        {
            throw new ArgumentOutOfRangeException(nameof(prefixLength));
        }

        var count = 1L << (32 - prefixLength);
        if (count > maxAddresses)
        {
            throw new ArgumentException($"CIDR /{prefixLength} 超出单网段最大 {maxAddresses} 个地址限制", nameof(prefixLength));
        }

        var mask = PrefixToMask(prefixLength);
        var start = ToUInt32(ApplyMask(network, mask));
        var list = new List<IPAddress>((int)count);
        for (var i = 0L; i < count; i++)
        {
            list.Add(FromUInt32(start + (uint)i));
        }
        return list;
    }

    public static IReadOnlyList<IPAddress> ComputeBroadcastAddresses()
    {
        var addresses = new List<IPAddress> { IPAddress.Broadcast };
        foreach (var item in GetLocalIPv4Interfaces())
        {
            var broadcast = ComputeBroadcast(item.Address, item.Mask);
            if (!addresses.Contains(broadcast))
            {
                addresses.Add(broadcast);
            }
        }
        return addresses;
    }

    public static IPAddress ComputeBroadcast(IPAddress address, IPAddress mask)
    {
        var addr = ToUInt32(address);
        var m = ToUInt32(mask);
        return FromUInt32(addr | ~m);
    }

    public static bool IsDockerBridgeOnly(IEnumerable<LanInterfaceAddress> interfaces)
    {
        var list = interfaces as IReadOnlyCollection<LanInterfaceAddress> ?? interfaces.ToList();
        return list.Count == 0 || list.All(IsDockerBridge);
    }

    public static bool IsDockerBridge(LanInterfaceAddress item)
    {
        var name = item.InterfaceName ?? string.Empty;
        if (name.StartsWith("docker", StringComparison.OrdinalIgnoreCase) ||
            name.StartsWith("br-", StringComparison.OrdinalIgnoreCase) ||
            name.StartsWith("veth", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("virbr", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        var bytes = CidrMatcher.Normalize(item.Address)?.GetAddressBytes();
        return bytes is { Length: 4 } && bytes[0] == 172 && bytes[1] == 17;
    }

    public static IPAddress PrefixToMask(int prefixLength)
    {
        var value = prefixLength <= 0 ? 0u : uint.MaxValue << (32 - prefixLength);
        return FromUInt32(value);
    }

    public static int MaskToPrefix(IPAddress mask)
    {
        var value = ToUInt32(mask);
        var prefix = 0;
        while (prefix < 32 && (value & 0x80000000u) != 0)
        {
            prefix++;
            value <<= 1;
        }
        return prefix;
    }

    public static IPAddress ApplyMask(IPAddress address, IPAddress mask) =>
        FromUInt32(ToUInt32(address) & ToUInt32(mask));

    public static uint ToUInt32(IPAddress address)
    {
        var bytes = CidrMatcher.Normalize(address)?.GetAddressBytes() ?? new byte[4];
        if (bytes.Length != 4)
        {
            return 0;
        }
        return ((uint)bytes[0] << 24) | ((uint)bytes[1] << 16) | ((uint)bytes[2] << 8) | bytes[3];
    }

    public static IPAddress FromUInt32(uint value) =>
        new(new[]
        {
            (byte)(value >> 24),
            (byte)(value >> 16),
            (byte)(value >> 8),
            (byte)value,
        });
}
