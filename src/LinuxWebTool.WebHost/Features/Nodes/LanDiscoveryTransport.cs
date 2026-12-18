using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using LinuxWebTool.WebHost.Composition;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>UDP 发现响应数据报。</summary>
public sealed record LanDiscoveryDatagram(IPAddress RemoteAddress, LanDiscoveryReply Reply);

/// <summary>局域网 UDP 发现探测传输抽象（便于单元测试注入）。</summary>
public interface ILanDiscoveryTransport
{
    Task<IReadOnlyList<LanDiscoveryDatagram>> BroadcastProbeAsync(
        byte[] probe, int discoveryPort, int timeoutMs, CancellationToken ct);
}

/// <summary>默认 UDP 广播探测实现：向 255.255.255.255 与本机各网卡定向广播地址发送 LWT_DISCOVER_V1。</summary>
public sealed class LanDiscoveryTransport : ILanDiscoveryTransport
{
    public async Task<IReadOnlyList<LanDiscoveryDatagram>> BroadcastProbeAsync(
        byte[] probe, int discoveryPort, int timeoutMs, CancellationToken ct)
    {
        var results = new List<LanDiscoveryDatagram>();
        using var client = new UdpClient(AddressFamily.InterNetwork);
        client.EnableBroadcast = true;

        foreach (var broadcast in LanNetworkHelper.ComputeBroadcastAddresses())
        {
            try
            {
                await client.SendAsync(probe, probe.Length, new IPEndPoint(broadcast, discoveryPort))
                    .ConfigureAwait(false);
            }
            catch
            {
                // 某些网卡不允许广播，继续尝试其余地址。
            }
        }

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(Math.Max(50, timeoutMs));
        while (!timeout.IsCancellationRequested)
        {
            try
            {
                var received = await client.ReceiveAsync(timeout.Token).ConfigureAwait(false);
                LanDiscoveryReply? reply;
                try
                {
                    reply = JsonSerializer.Deserialize(
                        received.Buffer, AppJsonSerializerContext.Default.LanDiscoveryReply);
                }
                catch (JsonException)
                {
                    continue;
                }

                if (reply is null || string.IsNullOrWhiteSpace(reply.NodeId))
                {
                    continue;
                }

                var remote = CidrMatcher.Normalize(received.RemoteEndPoint.Address);
                if (remote is null)
                {
                    continue;
                }

                results.Add(new LanDiscoveryDatagram(remote, reply));
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch
            {
                if (ct.IsCancellationRequested)
                {
                    break;
                }
            }
        }

        return results;
    }
}
