namespace LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

/// <summary>远程主机分组实体</summary>
public class RemoteHostGroupEntity
{
    public string Id { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public int SortOrder { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}
