namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 配置表同步元数据声明（单一事实来源）：
/// 明确每个同步域包含的表、业务主键、展示名列、凭据列、AES-GCM 加密三元组与时间元数据列。
/// </summary>
public sealed record ConfigSyncTableSpec(
    string TableName,
    string Domain,
    string KeyColumn,
    string DisplayColumn,
    IReadOnlyList<string> SecretColumns,
    bool HasEncryptedRemoteHostCredential = false)
{
    /// <summary>Diff 比对时忽略的时间戳/运行态字段（避免因 LastRunTime/UpdateTime 不同误报冲突）。</summary>
    public static readonly HashSet<string> VolatileColumns = new(StringComparer.OrdinalIgnoreCase)
    {
        "LastRunTime",
        "NextRunTime",
        "LastUsedAt",
        "LastScanTime",
        "LastExecTime",
        "LastConnectedAt",
        "UseCount",
        "CreateTime",
        "UpdateTime",
        "CreatedAt",
        "UpdatedAt",
    };
}

/// <summary>配置同步域与永久排除守卫。</summary>
public static class NodeConfigSyncSchema
{
    /// <summary>P3 大体积工作台运行时插件卷（默认不进 JSON 轻量包，走流式 tar.gz）。</summary>
    public static readonly HashSet<string> HeavyRuntimePluginIds = new(StringComparer.OrdinalIgnoreCase)
    {
        "cloudcli",
        "paseo",
        "dsh",
        "home",
    };

    /// <summary>轻量包内跳过的子目录名称。</summary>
    public static readonly HashSet<string> IgnoredSubDirs = new(StringComparer.OrdinalIgnoreCase)
    {
        "run",
        "runtime",
        "node_modules",
        "cache",
        ".cache",
        "tmp",
        ".venv",
        "logs",
        "backups",
        ".npm",
        ".ssh",
        "__pycache__",
        "config-sync-snapshots",
    };

    /// <summary>永远禁止同步的文件名/前缀（节点身份、锁与日志）。</summary>
    public static readonly HashSet<string> PermanentExcludedFiles = new(StringComparer.OrdinalIgnoreCase)
    {
        "jwt-secret.key",
        "master.key",
        "run-state.txt",
        "linuxweb.db",
        "linuxweb.db-wal",
        "linuxweb.db-shm",
        "sshd.pid",
        "node-agent.json",
    };

    /// <summary>永久排除说明（供 UI 与审计展示）。</summary>
    public static readonly IReadOnlyList<string> PermanentExclusionDescriptions =
    [
        "jwt-secret.key（节点独立会话签名密钥）",
        "master.key（目标节点独立主密钥；凭据走信封重加密迁移）",
        "ManagedNodes（各节点各自纳管拓扑）",
        "logs/、run-state.txt、plugins_data/run/（运行态与日志）",
        "system_status_*、operation_log、execution_record（监控快照与审计）",
        "/app/data/plugins/（插件二进制程序目录）",
        "/root/.ssh、/root/.npm、/root/.cache（主机 SSH 凭据与缓存）",
    ];

    /// <summary>识别为秘密凭据的文件名。</summary>
    public static bool IsSecretFileName(string fileName)
    {
        var lower = fileName.ToLowerInvariant();
        return lower is "secrets.json" or "provider-secrets.json" or "admin.json" or "authorized_keys" or "credentials.env" or "auth.json"
            || lower.EndsWith(".env", StringComparison.Ordinal)
            || lower.EndsWith("_key", StringComparison.Ordinal)
            || lower.EndsWith(".key", StringComparison.Ordinal)
            || lower.EndsWith(".pem", StringComparison.Ordinal);
    }

    /// <summary>识别需按 Unix 0600 落盘的文件。</summary>
    public static bool IsUnixPrivateFile(string relativePath)
    {
        var name = Path.GetFileName(relativePath);
        return IsSecretFileName(name)
            || relativePath.StartsWith("mount-creds/", StringComparison.OrdinalIgnoreCase)
            || relativePath.Contains("/host_keys/", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>所有受管配置表清单（顺序即外键/依赖插入顺序）。</summary>
    public static readonly IReadOnlyList<ConfigSyncTableSpec> Tables =
    [
        // mounts
        new("smb_mount", ConfigSyncConstants.ScopeMounts, "Id", "Name", ["Password"]),
        new("webdav_mount", ConfigSyncConstants.ScopeMounts, "Id", "Name", ["Password"]),
        new("rclone_mount", ConfigSyncConstants.ScopeMounts, "Id", "Name", ["Password", "SecretAccessKey"]),

        // plugins-config
        new("plugin_group", ConfigSyncConstants.ScopePluginsConfig, "Id", "Name", []),
        new("plugin_user_pref", ConfigSyncConstants.ScopePluginsConfig, "PluginId", "PluginId", []),
        new("workspace_ui_pref", ConfigSyncConstants.ScopePluginsConfig, "PrefKey", "PrefKey", []),

        // ops
        new("security_policy_template", ConfigSyncConstants.ScopeOps, "Id", "Name", []),
        new("remote_host", ConfigSyncConstants.ScopeOps, "Id", "Name", ["EncryptedCredential", "CredentialNonce", "CredentialTag"], HasEncryptedRemoteHostCredential: true),
        new("remote_host_group", ConfigSyncConstants.ScopeOps, "Id", "Name", []),
        new("command_group", ConfigSyncConstants.ScopeOps, "Id", "Name", []),
        new("linux_command", ConfigSyncConstants.ScopeOps, "Id", "Name", []),
        new("transcode_preset", ConfigSyncConstants.ScopeOps, "Id", "Name", []),
        new("watch_rule", ConfigSyncConstants.ScopeOps, "Id", "Name", []),
        new("workflows", ConfigSyncConstants.ScopeOps, "Id", "Name", []),
        new("schedule_task", ConfigSyncConstants.ScopeOps, "Id", "Name", []),

        // network-identity (opt-in only, prevents IP/tunnel collisions by default)
        new("easytier_nodes", ConfigSyncConstants.ScopeNetworkIdentity, "Id", "Name", []),
        new("frp_tunnel_config", ConfigSyncConstants.ScopeNetworkIdentity, "Id", "Name", []),
        new("frp_tunnel_lines", ConfigSyncConstants.ScopeNetworkIdentity, "Id", "Name", []),
    ];

    public static readonly IReadOnlyList<string> DefaultRootAgentDirs =
    [
        ".claude",
        ".codex",
        ".gemini",
        ".commandcode",
        ".local/bin",
    ];

    public static readonly IReadOnlyList<ConfigSyncDomainCatalogItem> DomainCatalog =
    [
        new()
        {
            Id = ConfigSyncConstants.ScopeMounts,
            Label = "挂载与凭据",
            Description = "SMB / WebDAV / Rclone 挂载配置与 mount-creds 凭据文件",
            DefaultSelected = true,
            Tables = ["smb_mount", "webdav_mount", "rclone_mount"],
        },
        new()
        {
            Id = ConfigSyncConstants.ScopePluginsConfig,
            Label = "插件与工作台配置",
            Description = "插件分组、偏好、工作台 UI 偏好及轻量插件配置卷（支持按插件勾选）",
            DefaultSelected = true,
            Tables = ["plugin_group", "plugin_user_pref", "workspace_ui_pref"],
        },
        new()
        {
            Id = ConfigSyncConstants.ScopeAgents,
            Label = "Agent 配置",
            Description = "agents-hub / acp-http / container-ssh 等轻量 Agent 卷；可选流式同步大体积运行时",
            DefaultSelected = true,
            Tables = [],
        },
        new()
        {
            Id = ConfigSyncConstants.ScopeOps,
            Label = "运维与编排",
            Description = "远程主机（自动重加密凭据）、命令、定时任务、工作流、转码预设与安全策略模板",
            DefaultSelected = true,
            Tables = ["security_policy_template", "remote_host", "command_group", "linux_command", "transcode_preset", "watch_rule", "workflows", "schedule_task"],
        },
        new()
        {
            Id = ConfigSyncConstants.ScopeNetworkIdentity,
            Label = "网络隧道身份",
            Description = "EasyTier 与 FRP 隧道配置（默认不勾选，避免双节点 IP/隧道冲突）",
            DefaultSelected = false,
            Tables = ["easytier_nodes", "frp_tunnel_config", "frp_tunnel_lines"],
        },
        new()
        {
            Id = ConfigSyncConstants.ScopeAdmin,
            Label = "管理员账号",
            Description = "admin.json（默认不勾选；永不覆盖 jwt-secret.key）",
            DefaultSelected = false,
            Tables = [],
        },
    ];

    public static bool IsSafeRelativePath(string? relPath)
    {
        if (string.IsNullOrWhiteSpace(relPath)) return false;
        var norm = relPath.Replace('\\', '/').Trim();
        if (norm.StartsWith('/') || norm.Contains('\0') || norm.Contains(':')) return false;
        var parts = norm.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) return false;
        foreach (var p in parts)
        {
            if (p is "." or "..") return false;
        }
        return true;
    }

    public static bool IsPermanentlyExcludedRelativePath(string relPath)
    {
        var norm = relPath.Replace('\\', '/').TrimStart('/');
        var fileName = Path.GetFileName(norm);
        if (PermanentExcludedFiles.Contains(fileName)) return true;
        var lower = norm.ToLowerInvariant();
        return lower.StartsWith("logs/", StringComparison.Ordinal)
            || lower.StartsWith("plugins_data/run/", StringComparison.Ordinal)
            || lower.StartsWith("config-sync-snapshots/", StringComparison.Ordinal)
            || lower.EndsWith(".sock", StringComparison.Ordinal)
            || lower.EndsWith(".pid", StringComparison.Ordinal)
            || lower.EndsWith(".lock", StringComparison.Ordinal);
    }

    public static IReadOnlyList<string> NormalizeScopes(IReadOnlyList<string>? requested, bool includeNetworkIdentity = false, bool includeAdmin = false)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (requested is null || requested.Count == 0)
        {
            foreach (var s in ConfigSyncConstants.AllDefaultScopes) set.Add(s);
        }
        else
        {
            foreach (var raw in requested)
            {
                var s = raw?.Trim().ToLowerInvariant();
                if (!string.IsNullOrEmpty(s) && ConfigSyncConstants.AllKnownScopes.Contains(s))
                {
                    set.Add(s);
                }
            }
        }
        if (includeNetworkIdentity) set.Add(ConfigSyncConstants.ScopeNetworkIdentity);
        if (includeAdmin) set.Add(ConfigSyncConstants.ScopeAdmin);
        return ConfigSyncConstants.AllKnownScopes.Where(set.Contains).ToList();
    }

    public static string NormalizeMode(string? mode) => (mode ?? string.Empty).Trim().ToLowerInvariant() switch
    {
        ConfigSyncConstants.ModeReplaceScope => ConfigSyncConstants.ModeReplaceScope,
        ConfigSyncConstants.ModeReplaceFull => ConfigSyncConstants.ModeReplaceFull,
        _ => ConfigSyncConstants.ModeMerge,
    };

    public static string GetDomainLabel(string domain) =>
        DomainCatalog.FirstOrDefault(d => string.Equals(d.Id, domain, StringComparison.OrdinalIgnoreCase))?.Label ?? domain;

    public static ConfigSyncTableSpec? FindTable(string tableName) =>
        Tables.FirstOrDefault(t => string.Equals(t.TableName, tableName, StringComparison.OrdinalIgnoreCase));
}
