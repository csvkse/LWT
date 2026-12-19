using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace LinuxWebTool.Infrastructure.Features.Plugins.Supervisor;

/// <summary>
/// 插件内部端口动态分配、双栈冲突探测与自动避让管理器。
/// </summary>
public sealed class PluginPortManager
{
    public const int MinPort = 18000;
    public const int MaxPort = 18999;

    public sealed record PortAllocationResult
    {
        public required int Port { get; init; }
        public bool WasAvoided { get; init; }
        public int? RequestedPort { get; init; }
        public string? ConflictReason { get; init; }
    }

    private readonly ConcurrentDictionary<string, PortAllocationResult> _allocations = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, ConcurrentDictionary<string, PortAllocationResult>> _extraAllocations = new(StringComparer.OrdinalIgnoreCase);
    private readonly object _lock = new();

    /// <summary>
    /// 合成端口分配记录键：插件主端口用裸 id，具名内部端口用 <c>id#name</c>。
    /// 共用一张分配表意味着具名端口与主端口、以及不同插件的具名端口之间自动互斥。
    /// </summary>
    private static string ExtraKey(string pluginId, string name) => $"{pluginId}#{name}";

    /// <summary>
    /// 为插件声明的一组具名内部端口分配实际端口。
    /// 全有或全无：任何一个分配失败都会释放本次已分配的端口并抛出，避免半启动状态。
    /// </summary>
    /// <param name="pluginId">插件标识。</param>
    /// <param name="ports">声明的具名端口（名称 + 期望端口）。</param>
    /// <param name="conflictPolicy">冲突策略：<c>avoid</c> 自动避让，<c>strict</c> 直接报错。</param>
    /// <returns>名称到分配结果的映射（名称大小写不敏感）。</returns>
    public IReadOnlyDictionary<string, PortAllocationResult> AllocateExtraPorts(
        string pluginId,
        IEnumerable<(string Name, int? PreferredPort)> ports,
        string? conflictPolicy = "avoid")
    {
        var allocated = new Dictionary<string, PortAllocationResult>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, preferred) in ports)
        {
            if (string.IsNullOrWhiteSpace(name))
            {
                throw new InvalidOperationException("内部端口名称不能为空");
            }

            try
            {
                allocated[name] = AllocatePortWithDetails(ExtraKey(pluginId, name), preferred, conflictPolicy);
            }
            catch
            {
                foreach (var done in allocated.Keys)
                {
                    ReleaseExtraPort(pluginId, done);
                }

                throw;
            }
        }

        var bag = _extraAllocations.GetOrAdd(pluginId, _ => new ConcurrentDictionary<string, PortAllocationResult>(StringComparer.OrdinalIgnoreCase));
        foreach (var (name, result) in allocated)
        {
            bag[name] = result;
        }

        return allocated;
    }

    /// <summary>释放某个具名内部端口（同时清空端口池中的占用记录）。</summary>
    public void ReleaseExtraPort(string pluginId, string name)
    {
        if (_extraAllocations.TryGetValue(pluginId, out var bag))
        {
            bag.TryRemove(name, out _);
            if (bag.IsEmpty)
            {
                _extraAllocations.TryRemove(pluginId, out _);
            }
        }

        ReleasePort(ExtraKey(pluginId, name));
    }

    /// <summary>释放某插件声明的全部具名内部端口。</summary>
    public void ReleaseExtraPorts(string pluginId)
    {
        if (!_extraAllocations.TryRemove(pluginId, out var bag))
        {
            return;
        }

        foreach (var name in bag.Keys)
        {
            ReleasePort(ExtraKey(pluginId, name));
        }
    }

    /// <summary>读取某个具名内部端口的当前分配。</summary>
    public PortAllocationResult? GetExtraAllocation(string pluginId, string name)
        => _extraAllocations.TryGetValue(pluginId, out var bag) && bag.TryGetValue(name, out var result)
            ? result
            : null;

    /// <summary>读取某插件全部具名内部端口分配。</summary>
    public IReadOnlyDictionary<string, PortAllocationResult> GetExtraAllocations(string pluginId)
        => _extraAllocations.TryGetValue(pluginId, out var bag)
            ? new Dictionary<string, PortAllocationResult>(bag, StringComparer.OrdinalIgnoreCase)
            : new Dictionary<string, PortAllocationResult>(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// 兼容旧调用入口：直接获取端口数字。
    /// </summary>
    public int AllocatePort(string pluginId, int? preferredPort = null)
    {
        return AllocatePortWithDetails(pluginId, preferredPort, "avoid").Port;
    }

    /// <summary>
    /// 完整分配入口：支持策略控制（avoid 避让 / strict 报错）并返回避让元数据。
    /// </summary>
    public PortAllocationResult AllocatePortWithDetails(string pluginId, int? preferredPort = null, string? conflictPolicy = "avoid")
    {
        lock (_lock)
        {
            // 1. 若当前插件已有记录且仍然可用，优先复用
            if (_allocations.TryGetValue(pluginId, out var existing))
            {
                var (isAvail, _) = CheckPort(existing.Port, pluginId);
                if (isAvail && (!preferredPort.HasValue || preferredPort.Value == existing.Port))
                {
                    return existing;
                }
            }

            // 2. 检查 preferredPort
            if (preferredPort.HasValue && preferredPort.Value >= 1024 && preferredPort.Value <= 65535)
            {
                var (isTargetAvail, occupiedBy) = CheckPort(preferredPort.Value, pluginId);
                if (isTargetAvail)
                {
                    var res = new PortAllocationResult
                    {
                        Port = preferredPort.Value,
                        WasAvoided = false,
                        RequestedPort = preferredPort.Value
                    };
                    _allocations[pluginId] = res;
                    return res;
                }

                // 若已被占用且策略为严格模式 (strict)，抛出异常阻止启动
                if (string.Equals(conflictPolicy, "strict", StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException($"目标端口 {preferredPort.Value} 已被占用 ({occupiedBy})，且插件配置为严格冲突策略 (strict)，拒绝启动。");
                }

                // 避让模式 (avoid)：在动态池中自动搜索下一个可用端口
                for (var port = MinPort; port <= MaxPort; port++)
                {
                    if (port == preferredPort.Value) continue;
                    var (avail, _) = CheckPort(port, pluginId);
                    if (avail)
                    {
                        var res = new PortAllocationResult
                        {
                            Port = port,
                            WasAvoided = true,
                            RequestedPort = preferredPort.Value,
                            ConflictReason = $"目标端口 {preferredPort.Value} 已被占用 ({occupiedBy})，已自动避让至可用端口 {port}。"
                        };
                        _allocations[pluginId] = res;
                        return res;
                    }
                }

                throw new InvalidOperationException($"目标端口 {preferredPort.Value} 已被占用 ({occupiedBy})，且插件端口池 ({MinPort}-{MaxPort}) 已耗尽，无法自动避让。");
            }

            // 3. 未指定 preferredPort 时，从池中顺序分配
            for (var port = MinPort; port <= MaxPort; port++)
            {
                var (avail, _) = CheckPort(port, pluginId);
                if (avail)
                {
                    var res = new PortAllocationResult
                    {
                        Port = port,
                        WasAvoided = false,
                        RequestedPort = null
                    };
                    _allocations[pluginId] = res;
                    return res;
                }
            }

            throw new InvalidOperationException($"插件内部端口池 ({MinPort}-{MaxPort}) 已耗尽，无法分配新端口。");
        }
    }

    public void ReleasePort(string pluginId)
    {
        _allocations.TryRemove(pluginId, out _);
    }

    /// <summary>接管升级保活插件时恢复既有端口分配记录（不再做端口冲突探测）。</summary>
    public void AdoptPort(string pluginId, int port, bool wasAvoided = false, int? requestedPort = null)
    {
        if (string.IsNullOrWhiteSpace(pluginId) || port < 1024 || port > 65535)
        {
            return;
        }

        _allocations[pluginId] = new PortAllocationResult
        {
            Port = port,
            WasAvoided = wasAvoided,
            RequestedPort = requestedPort
        };
    }

    /// <summary>接管升级保活插件时恢复既有具名内部端口分配记录（不再做端口冲突探测）。</summary>
    public void AdoptExtraPorts(string pluginId, IReadOnlyDictionary<string, int>? extraPorts)
    {
        if (string.IsNullOrWhiteSpace(pluginId) || extraPorts is not { Count: > 0 })
        {
            return;
        }

        var bag = _extraAllocations.GetOrAdd(
            pluginId,
            _ => new ConcurrentDictionary<string, PortAllocationResult>(StringComparer.OrdinalIgnoreCase));
        foreach (var (name, port) in extraPorts)
        {
            if (string.IsNullOrWhiteSpace(name) || port < 1024 || port > 65535)
            {
                continue;
            }

            AdoptPort(ExtraKey(pluginId, name), port);
            bag[name] = new PortAllocationResult { Port = port, RequestedPort = port };
        }
    }

    /// <summary>
    /// 释放插件占用的全部端口：主端口与所有具名内部端口。
    /// 停止/崩溃清理统一调用它，避免具名端口在插件重启后仍被视为占用。
    /// </summary>
    public void ReleaseAllPorts(string pluginId)
    {
        if (_extraAllocations.TryRemove(pluginId, out var bag))
        {
            foreach (var name in bag.Keys)
            {
                ReleasePort(ExtraKey(pluginId, name));
            }
        }

        ReleasePort(pluginId);
    }

    public int? GetPort(string pluginId)
    {
        return _allocations.TryGetValue(pluginId, out var alloc) ? alloc.Port : null;
    }

    public PortAllocationResult? GetAllocation(string pluginId)
    {
        return _allocations.TryGetValue(pluginId, out var alloc) ? alloc : null;
    }

    /// <summary>
    /// 全面双栈（IPv4 与 IPv6）及操作系统已监听端点检测。
    /// </summary>
    public (bool IsAvailable, string? OccupiedBy) CheckPort(int port, string? currentPluginId = null)
    {
        if (port < 1024 || port > 65535)
        {
            return (false, "端口超出有效范围 (1024-65535)");
        }

        // 1. 检查内部插件分配表
        foreach (var (pid, alloc) in _allocations)
        {
            if (alloc.Port == port && !string.Equals(pid, currentPluginId, StringComparison.OrdinalIgnoreCase))
            {
                return (false, $"已被平台插件 [{pid}] 占用");
            }
        }

        // 2. 操作系统网络状态表检测 (System Table Check - TCP 与 UDP 双栈)
        try
        {
            var activeListeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
            if (activeListeners.Any(ep => ep.Port == port))
            {
                return (false, "已被操作系统或其他系统进程监听 (TCP)");
            }
            var activeUdp = IPGlobalProperties.GetIPGlobalProperties().GetActiveUdpListeners();
            if (activeUdp.Any(ep => ep.Port == port))
            {
                return (false, "已被操作系统或其他系统进程监听 (UDP)");
            }
        }
        catch
        {
            // 在受限容器环境下读取系统表可能抛出异常，降级到 Socket 试探
        }

        // 3. IPv4 独占试探绑定
        try
        {
            using var socketV4 = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
            socketV4.ExclusiveAddressUse = true;
            socketV4.Bind(new IPEndPoint(IPAddress.Any, port));
        }
        catch (SocketException ex)
        {
            return (false, $"IPv4 套接字绑定冲突 ({ex.SocketErrorCode})");
        }
        catch (Exception ex)
        {
            return (false, $"IPv4 探测异常: {ex.Message}");
        }

        // 4. IPv6 独占试探绑定
        if (Socket.OSSupportsIPv6)
        {
            try
            {
                using var socketV6 = new Socket(AddressFamily.InterNetworkV6, SocketType.Stream, ProtocolType.Tcp);
                socketV6.DualMode = true;
                socketV6.ExclusiveAddressUse = true;
                socketV6.Bind(new IPEndPoint(IPAddress.IPv6Any, port));
            }
            catch (SocketException ex)
            {
                return (false, $"IPv6 套接字绑定冲突 ({ex.SocketErrorCode})");
            }
            catch (Exception ex)
            {
                return (false, $"IPv6 探测异常: {ex.Message}");
            }
        }

        return (true, null);
    }

    /// <summary>
    /// 获取建议的下一个可用端口。
    /// </summary>
    public int GetRecommendedPort(int? preferredPort = null)
    {
        var start = preferredPort.HasValue && preferredPort.Value >= MinPort && preferredPort.Value <= MaxPort
            ? preferredPort.Value + 1
            : MinPort;

        for (var port = start; port <= MaxPort; port++)
        {
            if (CheckPort(port).IsAvailable) return port;
        }

        for (var port = MinPort; port < start; port++)
        {
            if (CheckPort(port).IsAvailable) return port;
        }

        return MinPort;
    }
}
