using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.EasyTier.Contracts;

namespace LinuxWebTool.Infrastructure.Features.EasyTier.Adapters;

public partial class EasyTierNodeManager
{
    public async Task<EasyTierAvailablePortDto> GetNextAvailablePortAsync(int? preferredStartPort = null, CancellationToken ct = default)
    {
        var allNodes = await store.GetAllNodesAsync();
        var reservedPorts = new HashSet<int>();

        foreach (var node in allNodes)
        {
            var listeners = DeserializeList(node.ListenersJson);
            foreach (var l in listeners)
            {
                foreach (var p in ExtractPortsFromText(l))
                {
                    reservedPorts.Add(p);
                }
            }
            if (!string.IsNullOrWhiteSpace(node.RawTomlOverride))
            {
                foreach (var p in ExtractPortsFromText(node.RawTomlOverride))
                {
                    reservedPorts.Add(p);
                }
            }
        }

        int candidate;
        if (preferredStartPort.HasValue && preferredStartPort.Value >= 1024 && preferredStartPort.Value <= 65530)
        {
            candidate = preferredStartPort.Value;
        }
        else if (reservedPorts.Count > 0)
        {
            candidate = reservedPorts.Max() + 1;
        }
        else
        {
            candidate = 11010;
        }

        var skippedPorts = new List<int>();
        var maxIterations = 200;

        while (candidate <= 65534 && maxIterations-- > 0)
        {
            var basePort = candidate;
            var wgPort = candidate + 1;

            // 1. 检查 basePort 是否已被现有节点预留
            if (reservedPorts.Contains(basePort))
            {
                skippedPorts.Add(basePort);
                candidate++;
                continue;
            }

            // 2. 检查 wgPort 是否已被现有节点预留
            if (reservedPorts.Contains(wgPort))
            {
                skippedPorts.Add(wgPort);
                candidate = wgPort + 1;
                continue;
            }

            // 3. 探测操作系统端口：basePort (TCP & UDP)
            if (!IsPortAvailable(basePort, checkTcp: true, checkUdp: true))
            {
                skippedPorts.Add(basePort);
                candidate++;
                continue;
            }

            // 4. 探测操作系统端口：wgPort (UDP)
            if (!IsPortAvailable(wgPort, checkTcp: false, checkUdp: true))
            {
                skippedPorts.Add(wgPort);
                candidate = wgPort + 1;
                continue;
            }

            // 端口对均可用且无任何冲突
            var suggested = new List<string>
            {
                $"tcp://0.0.0.0:{basePort}",
                $"udp://0.0.0.0:{basePort}",
                $"wg://0.0.0.0:{wgPort}",
                $"tcp://[::]:{basePort}",
                $"udp://[::]:{basePort}",
                $"wg://[::]:{wgPort}"
            };

            return new EasyTierAvailablePortDto(basePort, wgPort, skippedPorts, suggested);
        }

        // 兜底扫描：若指定范围内未找到，从 12000 开始寻找首对真实可用的系统端口
        for (var p = 12000; p <= 65530; p += 2)
        {
            if (!reservedPorts.Contains(p) && !reservedPorts.Contains(p + 1) &&
                IsPortAvailable(p, checkTcp: true, checkUdp: true) &&
                IsPortAvailable(p + 1, checkTcp: false, checkUdp: true))
            {
                return new EasyTierAvailablePortDto(p, p + 1, skippedPorts, [
                    $"tcp://0.0.0.0:{p}", $"udp://0.0.0.0:{p}", $"wg://0.0.0.0:{p + 1}",
                    $"tcp://[::]:{p}", $"udp://[::]:{p}", $"wg://[::]:{p + 1}"
                ]);
            }
        }

        return new EasyTierAvailablePortDto(11010, 11011, skippedPorts, [
            "tcp://0.0.0.0:11010", "udp://0.0.0.0:11010", "wg://0.0.0.0:11011",
            "tcp://[::]:11010", "udp://[::]:11010", "wg://[::]:11011"
        ]);
    }

    internal static bool IsPortAvailable(int port, bool checkTcp, bool checkUdp)
    {
        if (port < 1 || port > 65535) return false;

        try
        {
            var ipProps = IPGlobalProperties.GetIPGlobalProperties();
            if (checkTcp)
            {
                var tcpListeners = ipProps.GetActiveTcpListeners();
                if (tcpListeners.Any(ep => ep.Port == port)) return false;
            }

            if (checkUdp)
            {
                var udpListeners = ipProps.GetActiveUdpListeners();
                if (udpListeners.Any(ep => ep.Port == port)) return false;
            }
        }
        catch
        {
            // 环境受限时忽略，直接进行 Socket 绑定探测
        }

        if (checkTcp)
        {
            try
            {
                using var tcp = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
                if (OperatingSystem.IsWindows())
                {
                    try { tcp.ExclusiveAddressUse = true; } catch { }
                }
                tcp.Bind(new IPEndPoint(IPAddress.Any, port));
            }
            catch
            {
                return false;
            }

            if (Socket.OSSupportsIPv6)
            {
                try
                {
                    using var tcp6 = new Socket(AddressFamily.InterNetworkV6, SocketType.Stream, ProtocolType.Tcp);
                    if (OperatingSystem.IsWindows())
                    {
                        try { tcp6.ExclusiveAddressUse = true; } catch { }
                    }
                    tcp6.Bind(new IPEndPoint(IPAddress.IPv6Any, port));
                }
                catch
                {
                    return false;
                }
            }
        }

        if (checkUdp)
        {
            try
            {
                using var udp = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
                if (OperatingSystem.IsWindows())
                {
                    try { udp.ExclusiveAddressUse = true; } catch { }
                }
                udp.Bind(new IPEndPoint(IPAddress.Any, port));
            }
            catch
            {
                return false;
            }

            if (Socket.OSSupportsIPv6)
            {
                try
                {
                    using var udp6 = new Socket(AddressFamily.InterNetworkV6, SocketType.Dgram, ProtocolType.Udp);
                    if (OperatingSystem.IsWindows())
                    {
                        try { udp6.ExclusiveAddressUse = true; } catch { }
                    }
                    udp6.Bind(new IPEndPoint(IPAddress.IPv6Any, port));
                }
                catch
                {
                    return false;
                }
            }
        }

        return true;
    }

    private static List<int> ExtractPortsFromText(string text)
    {
        var ports = new List<int>();
        if (string.IsNullOrWhiteSpace(text)) return ports;

        foreach (Match m in Regex.Matches(text, @":(\d{2,5})\b"))
        {
            if (int.TryParse(m.Groups[1].Value, out var p) && p >= 1 && p <= 65535)
            {
                ports.Add(p);
            }
        }

        foreach (var line in text.Split('\n'))
        {
            var trimmed = line.Trim();
            if (int.TryParse(trimmed, out var p) && p >= 1 && p <= 65535)
            {
                ports.Add(p);
            }
        }

        if (text.Contains("wg://0.0.0.0") || text.Contains("wg://[::]")) ports.Add(11011);
        if (text.Contains("tcp://0.0.0.0") || text.Contains("udp://0.0.0.0")) ports.Add(11010);

        return ports;
    }
}
