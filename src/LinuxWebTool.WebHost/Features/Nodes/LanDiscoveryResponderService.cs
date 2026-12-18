using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 局域网轻量 UDP 指纹发现响应服务：仅响应约定 magic 探测包，回复非敏感节点指纹。
/// 端口绑定失败时记录 Warning 并优雅降级退出，绝不影响主程序。
/// </summary>
public sealed class LanDiscoveryResponderService : BackgroundService
{
    public const string ProbeMagic = "LWT_DISCOVER_V1";
    private const int MaxDatagramBytes = 2048;

    private readonly AgentNodeOptions _options;
    private readonly AgentNodeIdentity _identity;
    private readonly IConfiguration _configuration;
    private readonly IServer? _server;
    private readonly ILogger<LanDiscoveryResponderService> _logger;

    public LanDiscoveryResponderService(
        AgentNodeOptions options,
        AgentNodeIdentity identity,
        IConfiguration configuration,
        ILogger<LanDiscoveryResponderService> logger,
        IServer? server = null)
    {
        _options = options;
        _identity = identity;
        _configuration = configuration;
        _logger = logger;
        _server = server;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!_options.DiscoveryEnabled)
        {
            return;
        }

        UdpClient? client = null;
        try
        {
            client = new UdpClient(AddressFamily.InterNetwork);
            client.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
            client.Client.Bind(new IPEndPoint(IPAddress.Any, _options.DiscoveryPort));
            _logger.LogInformation("局域网发现响应服务已启动，监听 UDP 端口 {Port}", _options.DiscoveryPort);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "局域网发现响应服务启动失败，UDP 端口 {Port} 不可用，已降级关闭", _options.DiscoveryPort);
            client?.Dispose();
            return;
        }

        using (client)
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    var received = await client.ReceiveAsync(stoppingToken).ConfigureAwait(false);
                    var reply = TryCreateReply(received.Buffer);
                    if (reply is not null)
                    {
                        await client.SendAsync(reply, reply.Length, received.RemoteEndPoint).ConfigureAwait(false);
                    }
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
                catch (ObjectDisposedException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    if (stoppingToken.IsCancellationRequested)
                    {
                        break;
                    }
                    _logger.LogDebug(ex, "处理局域网发现报文失败，已忽略");
                }
            }
        }
    }

    /// <summary>解析探测包并生成响应字节；非约定 magic 或畸形报文返回 null。</summary>
    public byte[]? TryCreateReply(byte[] datagram)
    {
        if (datagram.Length == 0 || datagram.Length > MaxDatagramBytes)
        {
            return null;
        }

        LanDiscoveryProbe? probe;
        try
        {
            probe = JsonSerializer.Deserialize(datagram, AppJsonSerializerContext.Default.LanDiscoveryProbe);
        }
        catch (JsonException)
        {
            return null;
        }

        if (probe is null || !string.Equals(probe.Magic, ProbeMagic, StringComparison.Ordinal))
        {
            return null;
        }

        var reply = _identity.CreateDiscoveryReply(probe.Nonce, ResolveHttpPort());
        return JsonSerializer.SerializeToUtf8Bytes(reply, AppJsonSerializerContext.Default.LanDiscoveryReply);
    }

    private int ResolveHttpPort()
    {
        try
        {
            var addresses = _server?.Features.Get<IServerAddressesFeature>()?.Addresses;
            if (addresses is not null)
            {
                foreach (var address in addresses)
                {
                    if (Uri.TryCreate(address, UriKind.Absolute, out var uri) && uri.Port > 0)
                    {
                        return uri.Port;
                    }
                    var parsed = ParsePortFromUrl(address);
                    if (parsed > 0)
                    {
                        return parsed;
                    }
                }
            }
        }
        catch
        {
            // 服务器地址特性不可用时回落到配置。
        }

        var urls = _configuration["Urls"] ?? Environment.GetEnvironmentVariable("ASPNETCORE_URLS");
        if (!string.IsNullOrWhiteSpace(urls))
        {
            foreach (var raw in urls.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                var port = ParsePortFromUrl(raw);
                if (port > 0)
                {
                    return port;
                }
            }
        }

        return 5270;
    }

    private static int ParsePortFromUrl(string url)
    {
        var index = url.LastIndexOf(':');
        if (index < 0)
        {
            return 0;
        }
        var portText = url[(index + 1)..].Trim().TrimEnd('/');
        return int.TryParse(portText, out var port) && port is > 0 and <= 65535 ? port : 0;
    }
}
