namespace LinuxWebTool.Contracts.Features.Mount.Contracts;

/// <summary>SMB 挂载运行状态（实时探测结果，非持久化字段）。</summary>
public enum SmbMountStatus
{
    /// <summary>未挂载。</summary>
    NotMounted = 0,
    /// <summary>已挂载（cifs 文件系统）。</summary>
    Mounted = 1,
    /// <summary>异常：挂载点被其他文件系统占用。</summary>
    Abnormal = 2,
    /// <summary>当前运行环境不支持挂载管理（Windows 开发机）。</summary>
    Unsupported = 3,
}

/// <summary>保存 SMB 挂载配置请求。</summary>
public sealed record SaveSmbMountRequest
{
    public required string Name { get; init; }

    /// <summary>服务器共享地址，如 //192.168.1.10/media；反斜杠写法会自动归一化为 //host/share。</summary>
    public required string Server { get; init; }

    /// <summary>本地挂载点（Linux 绝对路径），如 /mnt/media。</summary>
    public required string LocalPath { get; init; }

    public string? Username { get; init; }

    /// <summary>密码；更新时留空（null）表示保留原密码。持久化于 SQLite 并落地 data/mount-creds 凭据文件（600 权限）。</summary>
    public string? Password { get; init; }

    public string? Domain { get; init; }

    /// <summary>附加挂载选项（逗号分隔），如 vers=3.0,iocharset=utf8；为空时仅补 iocharset=utf8。</summary>
    public string? Options { get; init; }

    /// <summary>应用启动时自动重挂（兼容旧客户端；新字段缺省时作为两个新开关的回退值）。</summary>
    public bool AutoMount { get; init; }

    /// <summary>启动时自动挂载（NULL 回退旧 AutoMount）。</summary>
    public bool? AutoMountOnStartup { get; init; }

    /// <summary>运行期故障自动恢复（NULL 回退旧 AutoMount）。</summary>
    public bool? AutoRecover { get; init; }

    public bool Enabled { get; init; } = true;

    public string? Description { get; init; }
}

public sealed record SaveWebDavMountRequest
{
    public required string Name { get; init; }
    public required string Url { get; init; }
    public required string LocalPath { get; init; }
    public string? Username { get; init; }
    public string? Password { get; init; }
    public bool AutoMount { get; init; }
    public bool? AutoMountOnStartup { get; init; }
    public bool? AutoRecover { get; init; }
    /// <summary>rclone 附加挂载选项原始字符串（空格分隔 CLI 标志）。</summary>
    public string? Options { get; init; }
    public bool Enabled { get; init; } = true;
    public string? Description { get; init; }
}

public sealed record SaveRcloneMountRequest
{
    public required string Name { get; init; }
    public required string Kind { get; init; }
    public required string LocalPath { get; init; }
    public string? RemotePath { get; init; }
    public string? Host { get; init; }
    public int Port { get; init; } = 22;
    public string? Username { get; init; }
    public string? Password { get; init; }
    public string? KeyFile { get; init; }

    /// <summary>网页直接录入的 SSH 私钥明文内容，保存后以 0600 权限落地，更新时为 null 表示保持不变。</summary>
    public string? PrivateKeyContent { get; init; }

    public string? HostKey { get; init; }
    public string? Endpoint { get; init; }
    public string? Bucket { get; init; }
    public string? Region { get; init; }
    public string? AccessKeyId { get; init; }
    public string? SecretAccessKey { get; init; }
    public bool AutoMount { get; init; }
    public bool? AutoMountOnStartup { get; init; }
    public bool? AutoRecover { get; init; }
    /// <summary>rclone 附加挂载选项原始字符串（空格分隔 CLI 标志）。</summary>
    public string? Options { get; init; }
    public bool Enabled { get; init; } = true;
    public string? Description { get; init; }
}

/// <summary>探测远端 SSH 主机公钥请求。</summary>
public sealed record ProbeSshHostKeyRequest(string Host, int Port = 22);

/// <summary>探测远端 SSH 主机公钥结果。</summary>
public sealed record SshHostKeyProbeResult(
    bool Success,
    string? KeyType,
    string? HostKey,
    string? FingerprintSha256,
    string? ErrorMessage);

/// <summary>测试挂载连通性结果。</summary>
public sealed record TestMountConnectionResult(bool Success, string? Message);

