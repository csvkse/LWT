namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>GET /_agent/ping 的极简非敏感指纹。</summary>
public sealed record AgentPingResponse(
    string NodeId,
    string Hostname,
    string Version,
    string OsArch,
    string Mode,
    string Protocol,
    bool AgentInvokeEnabled,
    bool MaintenancePaused = false);

/// <summary>局域网 UDP 指纹探测请求：{"magic":"LWT_DISCOVER_V1","nonce":"..."}。</summary>
public sealed record LanDiscoveryProbe(string? Magic, string? Nonce);

/// <summary>局域网 UDP 指纹探测响应（仅非敏感节点指纹）。</summary>
public sealed record LanDiscoveryReply(
    string? Nonce,
    string NodeId,
    string Hostname,
    int HttpPort,
    string Mode,
    string Version,
    string OsArch);
