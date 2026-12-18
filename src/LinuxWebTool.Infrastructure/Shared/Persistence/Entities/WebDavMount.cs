namespace LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

public sealed class WebDavMount
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public string Name { get; set; } = string.Empty;
    public string Url { get; set; } = string.Empty;
    public string LocalPath { get; set; } = string.Empty;
    public string? Username { get; set; }
    public string? Password { get; set; }
    public string? Options { get; set; }
    public bool AutoMount { get; set; }
    public bool? AutoMountOnStartup { get; set; }
    public bool? AutoRecover { get; set; }
    public bool UserPaused { get; set; }
    public bool EffectiveAutoMountOnStartup => AutoMountOnStartup ?? AutoMount;
    public bool EffectiveAutoRecover => AutoRecover ?? AutoMount;
    public bool Enabled { get; set; } = true;
    public string? Description { get; set; }
    public DateTime CreateTime { get; set; } = DateTime.Now;
    public DateTime UpdateTime { get; set; } = DateTime.Now;
}
