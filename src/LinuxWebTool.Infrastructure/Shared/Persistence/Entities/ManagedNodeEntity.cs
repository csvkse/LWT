namespace LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

/// <summary>主控端纳管的远程节点持久化实体</summary>
public class ManagedNodeEntity
{
    public string Id { get; set; } = string.Empty;
    public string NodeId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string Endpoint { get; set; } = string.Empty;
    public string Mode { get; set; } = "agent";
    public string? EncryptedToken { get; set; }
    public string? TokenNonce { get; set; }
    public string? TokenTag { get; set; }
    public string? Tags { get; set; }
    public string? Remark { get; set; }
    public string? LastStatus { get; set; }
    public string? LastVersion { get; set; }
    public string? LastOsArch { get; set; }
    public int? LastLatencyMs { get; set; }
    public DateTime? LastSeenAt { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}
