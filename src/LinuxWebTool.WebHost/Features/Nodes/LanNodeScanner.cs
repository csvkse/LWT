using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.EasyTier.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 局域网双轨自动扫描器：
/// 通道 1 UDP 广播/组播 Beacon（LWT_DISCOVER_V1，5279）；
/// 通道 2 CIDR 并发探测（SemaphoreSlim(64) 短超时 GET /_agent/ping），单网段严格限制 ≤ /22。
/// </summary>
public sealed class LanNodeScanner(
    AgentNodeIdentity identity,
    ManagedNodeStore store,
    ILanDiscoveryTransport transport,
    IEasyTierManager easyTier,
    ILogger<LanNodeScanner> logger)
{
    public const int DefaultHttpTimeoutMs = 600;
    public const int DefaultUdpTimeoutMs = 1200;
    public const int DefaultConcurrency = 64;
    public static readonly int[] DefaultPorts = [5270, 5271, 5272];

    private static readonly HttpClient Client = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
    })
    {
        Timeout = Timeout.InfiniteTimeSpan,
    };

    public static bool TryResolveExplicitCidrs(
        IEnumerable<string>? cidrs,
        out List<(IPAddress Network, int PrefixLength)> parsed,
        out string? error)
    {
        parsed = new List<(IPAddress, int)>();
        error = null;
        if (cidrs is null)
        {
            return true;
        }

        foreach (var raw in cidrs)
        {
            if (string.IsNullOrWhiteSpace(raw))
            {
                continue;
            }

            if (!LanNetworkHelper.TryParseCidr(raw, LanNetworkHelper.MinPrefixLength, out var network, out var prefix))
            {
                error = $"CIDR '{raw}' 无效或过大：单个 IPv4 网段最大允许 /22（≤1024 个地址）";
                return false;
            }

            if (parsed.All(p => !p.Network.Equals(network) || p.PrefixLength != prefix))
            {
                parsed.Add((network, prefix));
            }
        }

        return true;
    }

    public Task<ManagedNodeScanResponse> ScanAsync(ManagedNodeScanRequest? request, CancellationToken ct = default) =>
        ScanAsync(request, null, ct);

    public async Task<ManagedNodeScanResponse> ScanAsync(
        ManagedNodeScanRequest? request,
        Func<ManagedNodeScanStreamEvent, ValueTask>? onEvent,
        CancellationToken ct = default)
    {
        var stopwatch = Stopwatch.StartNew();
        var ports = NormalizePorts(request?.Ports);
        var httpTimeoutMs = Math.Clamp(request?.TimeoutMs ?? DefaultHttpTimeoutMs, 50, 10_000);
        var udpTimeoutMs = Math.Clamp(request?.TimeoutMs ?? DefaultUdpTimeoutMs, 50, 10_000);
        var includeUdp = request?.IncludeUdpBroadcast ?? true;
        var includeEasyTier = request?.IncludeEasyTier ?? false;

        var cidrSpecs = new List<(IPAddress Network, int PrefixLength)>();
        if (!TryResolveExplicitCidrs(request?.Cidrs, out var explicitSpecs, out var cidrError))
        {
            throw new ArgumentException(cidrError);
        }

        if (explicitSpecs.Count > 0)
        {
            cidrSpecs.AddRange(explicitSpecs);
        }
        else
        {
            cidrSpecs.AddRange(LanNetworkHelper.GetAutoScanCidrs());
        }

        var targets = new List<(IPAddress Address, int Port)>();
        var seenTargets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var spec in cidrSpecs)
        {
            foreach (var address in LanNetworkHelper.ExpandCidr(spec.Network, spec.PrefixLength))
            {
                foreach (var port in ports)
                {
                    AddTarget(targets, seenTargets, address, port);
                }
            }
        }

        if (includeEasyTier)
        {
            foreach (var address in await CollectEasyTierAddressesAsync(ct))
            {
                foreach (var port in ports)
                {
                    AddTarget(targets, seenTargets, address, port);
                }
            }
        }

        ct.ThrowIfCancellationRequested();

        var scannedCidrs = cidrSpecs
            .Select(s => $"{s.Network}/{s.PrefixLength}")
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var bridgeNetworkHint = LanNetworkHelper.IsDockerBridgeOnly(LanNetworkHelper.GetLocalIPv4Interfaces());
        var managed = (await store.GetAllAsync()).ToList();
        var totalSteps = targets.Count + (includeUdp ? 1 : 0);
        var completedSteps = 0;
        var discoveredCount = 0;
        var lastProgressAtMs = -1_000L;
        var lastProgressCompleted = -1;
        var progressEmitted = 0;

        var candidates = new List<ManagedNodeScanFound>();
        var emittedKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var emitGate = new SemaphoreSlim(1, 1);

        async ValueTask EmitAsync(ManagedNodeScanStreamEvent streamEvent)
        {
            if (onEvent is null)
            {
                return;
            }

            await emitGate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                await onEvent(streamEvent).ConfigureAwait(false);
            }
            finally
            {
                emitGate.Release();
            }
        }

        async ValueTask EmitDiscoveredAsync(ManagedNodeScanFound found)
        {
            var merged = MergeDiscovered(new[] { found }, identity.NodeId, managed).FirstOrDefault();
            if (merged is null)
            {
                return;
            }

            var key = $"{merged.NodeId}|{merged.Endpoint}";
            lock (emittedKeys)
            {
                if (!emittedKeys.Add(key))
                {
                    return;
                }
            }

            Interlocked.Increment(ref discoveredCount);
            await EmitAsync(new ManagedNodeScanDiscoveredEvent(new DiscoveredNodeDto(
                merged.NodeId,
                merged.Hostname,
                merged.Endpoint,
                merged.Mode,
                merged.Version,
                merged.OsArch,
                merged.Source,
                merged.IsSelf,
                merged.AlreadyManaged,
                merged.ManagedNodeId,
                merged.AgentInvokeEnabled))).ConfigureAwait(false);
        }

        async ValueTask ReportProgressAsync(bool force)
        {
            if (onEvent is null)
            {
                return;
            }

            var now = stopwatch.ElapsedMilliseconds;
            if (!force)
            {
                var last = Volatile.Read(ref lastProgressAtMs);
                if (now - last < 200)
                {
                    return;
                }
                if (Interlocked.CompareExchange(ref lastProgressAtMs, now, last) != last)
                {
                    return;
                }
            }

            var completed = Volatile.Read(ref completedSteps);
            var percent = totalSteps <= 0 ? 100 : (int)Math.Clamp(completed * 100L / totalSteps, 0, 100);
            Volatile.Write(ref progressEmitted, 1);
            Volatile.Write(ref lastProgressCompleted, completed);
            await EmitAsync(new ManagedNodeScanProgressEvent(
                completed,
                totalSteps,
                percent,
                Volatile.Read(ref discoveredCount),
                now)).ConfigureAwait(false);
        }

        await EmitAsync(new ManagedNodeScanStartedEvent(
            totalSteps,
            scannedCidrs,
            ports.ToList(),
            includeUdp,
            includeEasyTier,
            bridgeNetworkHint)).ConfigureAwait(false);

        var candidateTasks = new List<Task>();

        if (includeUdp)
        {
            await EmitAsync(new ManagedNodeScanStageEvent("udp", "正在通过 UDP 广播发现局域网节点…")).ConfigureAwait(false);
            candidateTasks.Add(Task.Run(async () =>
            {
                var udpFound = new List<ManagedNodeScanFound>();
                try
                {
                    var nonce = Guid.NewGuid().ToString("N");
                    var probe = JsonSerializer.SerializeToUtf8Bytes(
                        new LanDiscoveryProbe(LanDiscoveryResponderService.ProbeMagic, nonce),
                        AppJsonSerializerContext.Default.LanDiscoveryProbe);
                    var replies = await transport.BroadcastProbeAsync(
                        probe, AgentNodeOptions.DefaultDiscoveryPort, udpTimeoutMs, ct);
                    foreach (var datagram in replies)
                    {
                        var reply = datagram.Reply;
                        if (reply is null || string.IsNullOrWhiteSpace(reply.NodeId))
                        {
                            continue;
                        }

                        if (!string.IsNullOrEmpty(reply.Nonce) && !string.Equals(reply.Nonce, nonce, StringComparison.Ordinal))
                        {
                            continue;
                        }

                        var port = reply.HttpPort is > 0 and <= 65535 ? reply.HttpPort : 5270;
                        udpFound.Add(new ManagedNodeScanFound(
                            reply.NodeId,
                            reply.Hostname ?? string.Empty,
                            $"http://{datagram.RemoteAddress}:{port}",
                            reply.Mode ?? string.Empty,
                            reply.Version ?? string.Empty,
                            reply.OsArch ?? string.Empty,
                            "udp",
                            false,
                            false,
                            null,
                            false));
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
                {
                    logger.LogDebug(ex, "UDP 发现通道失败，已忽略");
                }

                ct.ThrowIfCancellationRequested();
                lock (candidates)
                {
                    candidates.AddRange(udpFound);
                }

                var completed = Interlocked.Increment(ref completedSteps);
                await ReportProgressAsync(completed >= totalSteps).ConfigureAwait(false);
                foreach (var found in udpFound)
                {
                    await EmitDiscoveredAsync(found).ConfigureAwait(false);
                }
            }, ct));
        }

        if (targets.Count > 0)
        {
            await EmitAsync(new ManagedNodeScanStageEvent("cidr", $"正在并发探测 {targets.Count} 个地址端点…")).ConfigureAwait(false);
            candidateTasks.Add(Task.Run(async () =>
            {
                using var gate = new SemaphoreSlim(DefaultConcurrency, DefaultConcurrency);
                var tasks = targets.Select(async target =>
                {
                    await gate.WaitAsync(ct);
                    try
                    {
                        ct.ThrowIfCancellationRequested();
                        var found = await ProbePingAsync(target.Address, target.Port, httpTimeoutMs, ct);
                        if (found is not null)
                        {
                            lock (candidates)
                            {
                                candidates.Add(found);
                            }
                        }

                        var completed = Interlocked.Increment(ref completedSteps);
                        await ReportProgressAsync(completed >= totalSteps).ConfigureAwait(false);
                        if (found is not null)
                        {
                            await EmitDiscoveredAsync(found).ConfigureAwait(false);
                        }
                    }
                    finally
                    {
                        gate.Release();
                    }
                }).ToList();
                await Task.WhenAll(tasks);
            }, ct));
        }

        await Task.WhenAll(candidateTasks);

        var merged = MergeDiscovered(candidates, identity.NodeId, managed);

        if (Volatile.Read(ref progressEmitted) == 0 ||
            Volatile.Read(ref lastProgressCompleted) < totalSteps)
        {
            await ReportProgressAsync(force: true).ConfigureAwait(false);
        }

        stopwatch.Stop();
        var response = new ManagedNodeScanResponse(
            merged,
            bridgeNetworkHint,
            scannedCidrs,
            targets.Count,
            stopwatch.ElapsedMilliseconds);

        await EmitAsync(new ManagedNodeScanStageEvent(
            "done",
            $"扫描完成，共发现 {merged.Count} 个节点（耗时 {stopwatch.ElapsedMilliseconds} ms）")).ConfigureAwait(false);
        await EmitAsync(new ManagedNodeScanCompletedEvent(response)).ConfigureAwait(false);

        return response;
    }

    /// <summary>按 nodeId + endpoint 去重合并，标记本机与已纳管状态。</summary>
    public static List<ManagedNodeScanFound> MergeDiscovered(
        IEnumerable<ManagedNodeScanFound> candidates,
        string selfNodeId,
        IEnumerable<ManagedNodeEntity> managedNodes)
    {
        var merged = new Dictionary<string, ManagedNodeScanFound>(StringComparer.OrdinalIgnoreCase);
        foreach (var candidate in candidates)
        {
            if (string.IsNullOrWhiteSpace(candidate.NodeId) || string.IsNullOrWhiteSpace(candidate.Endpoint))
            {
                continue;
            }

            var endpoint = candidate.Endpoint.TrimEnd('/');
            var key = $"{candidate.NodeId}|{endpoint}";
            if (!merged.TryGetValue(key, out var existing))
            {
                merged[key] = candidate with { Endpoint = endpoint };
                continue;
            }

            merged[key] = existing with
            {
                Hostname = string.IsNullOrWhiteSpace(existing.Hostname) ? candidate.Hostname : existing.Hostname,
                Mode = string.IsNullOrWhiteSpace(existing.Mode) ? candidate.Mode : existing.Mode,
                Version = string.IsNullOrWhiteSpace(existing.Version) ? candidate.Version : existing.Version,
                OsArch = string.IsNullOrWhiteSpace(existing.OsArch) ? candidate.OsArch : existing.OsArch,
                AgentInvokeEnabled = existing.AgentInvokeEnabled || candidate.AgentInvokeEnabled,
            };
        }

        var managedList = managedNodes as IReadOnlyCollection<ManagedNodeEntity> ?? managedNodes.ToList();
        var result = new List<ManagedNodeScanFound>(merged.Count);
        foreach (var found in merged.Values.OrderBy(f => f.Endpoint, StringComparer.OrdinalIgnoreCase)
                     .ThenBy(f => f.NodeId, StringComparer.OrdinalIgnoreCase))
        {
            var normalizedEndpoint = found.Endpoint.TrimEnd('/');
            var managed = managedList.FirstOrDefault(m =>
                (!string.IsNullOrWhiteSpace(m.NodeId) && string.Equals(m.NodeId, found.NodeId, StringComparison.OrdinalIgnoreCase)) ||
                string.Equals((m.Endpoint ?? string.Empty).TrimEnd('/'), normalizedEndpoint, StringComparison.OrdinalIgnoreCase));
            result.Add(found with
            {
                IsSelf = string.Equals(found.NodeId, selfNodeId, StringComparison.OrdinalIgnoreCase),
                AlreadyManaged = managed is not null,
                ManagedNodeId = managed?.Id,
            });
        }
        return result;
    }

    private static void AddTarget(List<(IPAddress Address, int Port)> targets, HashSet<string> seen, IPAddress address, int port)
    {
        var key = $"{address}:{port}";
        if (seen.Add(key))
        {
            targets.Add((address, port));
        }
    }

    private static List<int> NormalizePorts(IEnumerable<int>? ports)
    {
        var list = (ports ?? Array.Empty<int>())
            .Where(p => p is > 0 and <= 65535)
            .Distinct()
            .ToList();
        return list.Count > 0 ? list : DefaultPorts.ToList();
    }

    private async Task<List<IPAddress>> CollectEasyTierAddressesAsync(CancellationToken ct)
    {
        var addresses = new List<IPAddress>();
        try
        {
            var statuses = await easyTier.GetAllNodeStatusesAsync(ct);
            foreach (var status in statuses)
            {
                AddAddressIfValid(addresses, status.VirtualIpv4);
                try
                {
                    var detail = await easyTier.GetNodeDetailAsync(status.Id, ct);
                    if (detail?.Peers is null)
                    {
                        continue;
                    }
                    foreach (var peer in detail.Peers)
                    {
                        AddAddressIfValid(addresses, peer.VirtualIpv4);
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogDebug(ex, "读取 EasyTier 节点 {NodeId} 对端列表失败，已跳过", status.Id);
                }
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogDebug(ex, "读取 EasyTier 状态失败，已跳过对端虚拟网探测");
        }
        return addresses;
    }

    private static void AddAddressIfValid(List<IPAddress> addresses, string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw) || !IPAddress.TryParse(raw.Trim(), out var parsed))
        {
            return;
        }
        var normalized = CidrMatcher.Normalize(parsed);
        if (normalized is null || IPAddress.IsLoopback(normalized) || normalized.Equals(IPAddress.Any))
        {
            return;
        }
        if (!addresses.Contains(normalized))
        {
            addresses.Add(normalized);
        }
    }

    private static async Task<ManagedNodeScanFound?> ProbePingAsync(
        IPAddress address, int port, int timeoutMs, CancellationToken ct)
    {
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(timeoutMs);
            var endpoint = $"http://{address}:{port}";
            using var request = new HttpRequestMessage(HttpMethod.Get, $"{endpoint}/_agent/ping");
            using var response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (!response.IsSuccessStatusCode)
            {
                return null;
            }

            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            var ping = await JsonSerializer.DeserializeAsync(
                stream, AppJsonSerializerContext.Default.AgentPingResponse, timeout.Token);
            if (ping is null ||
                !string.Equals(ping.Protocol, AgentNodeIdentity.Protocol, StringComparison.Ordinal) ||
                string.IsNullOrWhiteSpace(ping.NodeId))
            {
                return null;
            }

            return new ManagedNodeScanFound(
                ping.NodeId,
                ping.Hostname ?? string.Empty,
                endpoint,
                ping.Mode ?? string.Empty,
                ping.Version ?? string.Empty,
                ping.OsArch ?? string.Empty,
                "cidr",
                false,
                false,
                null,
                ping.AgentInvokeEnabled);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            return null;
        }
    }
}
