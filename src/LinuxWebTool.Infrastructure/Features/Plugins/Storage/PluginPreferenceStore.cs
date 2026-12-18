using Dapper;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence;

namespace LinuxWebTool.Infrastructure.Features.Plugins.Storage;

/// <summary>
/// 插件中心个性化偏好仓储（自定义分组、收藏、预设色板、UI 视图偏好与 Frecency 统计）。
/// 与只读包契约 plugin.json 彻底解耦，确保插件热更新/导入不丢失用户定制。
/// </summary>
[DapperAot]
public partial class PluginPreferenceStore(DbConnectionFactory factory)
{
    internal sealed class GroupRow
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public string ColorToken { get; set; } = "cyan";
        public string Icon { get; set; } = "📁";
        public int SortOrder { get; set; }
        public int IsCollapsed { get; set; }
        public string CreatedAt { get; set; } = "";
    }

    internal sealed class PluginPrefRow
    {
        public string PluginId { get; set; } = "";
        public string? GroupId { get; set; }
        public int IsFavorite { get; set; }
        public int PinToDock { get; set; }
        public int IsArchived { get; set; }
        public string? ColorToken { get; set; }
        public string? CustomIcon { get; set; }
        public string? Alias { get; set; }
        public int SortOrder { get; set; }
        public int UseCount { get; set; }
        public string? LastUsedAt { get; set; }
    }

    internal sealed class UiPrefRow
    {
        public string PrefKey { get; set; } = "";
        public string PrefValue { get; set; } = "";
    }

    internal sealed class AutoStartPrefRow
    {
        public string PluginId { get; set; } = "";
        public int? AutoStart { get; set; }
    }

    internal sealed class ArchivedPrefRow
    {
        public string PluginId { get; set; } = "";
        public int IsArchived { get; set; }
    }

    public async Task<PluginPreferencesBundleDto> GetBundleAsync()
    {
        using var db = factory.CreateConnection();
        var groupRows = await db.QueryAsync<GroupRow>(
            "SELECT Id, Name, ColorToken, Icon, SortOrder, IsCollapsed, CreatedAt FROM plugin_group ORDER BY SortOrder ASC, CreatedAt ASC");
        var prefRows = await db.QueryAsync<PluginPrefRow>(
            "SELECT PluginId, GroupId, IsFavorite, PinToDock, IsArchived, ColorToken, CustomIcon, Alias, SortOrder, UseCount, LastUsedAt FROM plugin_user_pref");
        var uiRows = await db.QueryAsync<UiPrefRow>(
            "SELECT PrefKey, PrefValue FROM workspace_ui_pref WHERE PrefKey LIKE 'plugins.%'");

        var groups = groupRows.Select(r => new PluginGroupDto
        {
            Id = r.Id,
            Name = r.Name,
            ColorToken = PluginVisualTokens.NormalizeColor(r.ColorToken),
            Icon = string.IsNullOrWhiteSpace(r.Icon) ? "📁" : r.Icon,
            SortOrder = r.SortOrder,
            IsCollapsed = r.IsCollapsed != 0,
            CreatedAt = r.CreatedAt
        }).ToList();

        var prefs = prefRows.Select(r => new PluginUserPrefDto
        {
            PluginId = r.PluginId,
            GroupId = r.GroupId,
            IsFavorite = r.IsFavorite != 0,
            PinToDock = r.PinToDock != 0,
            IsArchived = r.IsArchived != 0,
            ColorToken = string.IsNullOrWhiteSpace(r.ColorToken) ? null : PluginVisualTokens.NormalizeColor(r.ColorToken),
            CustomIcon = r.CustomIcon,
            Alias = r.Alias,
            SortOrder = r.SortOrder,
            UseCount = r.UseCount,
            LastUsedAt = r.LastUsedAt
        }).ToList();

        var ui = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in uiRows)
        {
            ui[row.PrefKey] = row.PrefValue;
        }

        return new PluginPreferencesBundleDto
        {
            Groups = groups,
            PluginPrefs = prefs,
            UiPrefs = ui
        };
    }

    public async Task<PluginGroupDto> CreateGroupAsync(PluginGroupUpsertRequest req)
    {
        using var db = factory.CreateConnection();
        var id = "grp_" + Guid.NewGuid().ToString("N")[..12];
        var now = DateTimeOffset.UtcNow.ToString("O");
        var name = (req.Name ?? "").Trim();
        var color = PluginVisualTokens.NormalizeColor(req.ColorToken);
        var icon = string.IsNullOrWhiteSpace(req.Icon) ? "📁" : req.Icon.Trim();

        await db.ExecuteAsync(
            @"INSERT INTO plugin_group (Id, Name, ColorToken, Icon, SortOrder, IsCollapsed, CreatedAt)
              VALUES (@Id, @Name, @ColorToken, @Icon, @SortOrder, @IsCollapsed, @CreatedAt)",
            new
            {
                Id = id,
                Name = name,
                ColorToken = color,
                Icon = icon,
                SortOrder = req.SortOrder,
                IsCollapsed = req.IsCollapsed ? 1 : 0,
                CreatedAt = now
            });

        return new PluginGroupDto
        {
            Id = id,
            Name = name,
            ColorToken = color,
            Icon = icon,
            SortOrder = req.SortOrder,
            IsCollapsed = req.IsCollapsed,
            CreatedAt = now
        };
    }

    public async Task<PluginGroupDto?> UpdateGroupAsync(string groupId, PluginGroupUpsertRequest req)
    {
        using var db = factory.CreateConnection();
        var existing = await db.QueryFirstOrDefaultAsync<GroupRow>(
            "SELECT Id, Name, ColorToken, Icon, SortOrder, IsCollapsed, CreatedAt FROM plugin_group WHERE Id = @Id COLLATE NOCASE",
            new { Id = groupId });
        if (existing == null) return null;

        var name = string.IsNullOrWhiteSpace(req.Name) ? existing.Name : req.Name.Trim();
        var color = req.ColorToken != null ? PluginVisualTokens.NormalizeColor(req.ColorToken) : existing.ColorToken;
        var icon = req.Icon != null ? (string.IsNullOrWhiteSpace(req.Icon) ? "📁" : req.Icon.Trim()) : existing.Icon;

        await db.ExecuteAsync(
            @"UPDATE plugin_group
              SET Name = @Name, ColorToken = @ColorToken, Icon = @Icon, SortOrder = @SortOrder, IsCollapsed = @IsCollapsed
              WHERE Id = @Id COLLATE NOCASE",
            new
            {
                Id = existing.Id,
                Name = name,
                ColorToken = color,
                Icon = icon,
                SortOrder = req.SortOrder,
                IsCollapsed = req.IsCollapsed ? 1 : 0
            });

        return new PluginGroupDto
        {
            Id = existing.Id,
            Name = name,
            ColorToken = color,
            Icon = icon,
            SortOrder = req.SortOrder,
            IsCollapsed = req.IsCollapsed,
            CreatedAt = existing.CreatedAt
        };
    }

    public async Task<bool> DeleteGroupAsync(string groupId)
    {
        using var db = factory.CreateConnection();
        await db.ExecuteAsync("UPDATE plugin_user_pref SET GroupId = NULL WHERE GroupId = @GroupId COLLATE NOCASE", new { GroupId = groupId });
        var affected = await db.ExecuteAsync("DELETE FROM plugin_group WHERE Id = @Id COLLATE NOCASE", new { Id = groupId });
        return affected > 0;
    }

    public async Task<PluginUserPrefDto> UpsertPluginPrefAsync(string pluginId, PluginUserPrefUpdateRequest req)
    {
        using var db = factory.CreateConnection();
        var existing = await db.QueryFirstOrDefaultAsync<PluginPrefRow>(
            "SELECT PluginId, GroupId, IsFavorite, PinToDock, IsArchived, ColorToken, CustomIcon, Alias, SortOrder, UseCount, LastUsedAt FROM plugin_user_pref WHERE PluginId = @PluginId COLLATE NOCASE",
            new { PluginId = pluginId });

        var groupId = req.ClearGroup ? null : (req.GroupId ?? existing?.GroupId);
        var isFavorite = req.IsFavorite ?? (existing?.IsFavorite != 0);
        var pinToDock = req.PinToDock ?? (existing?.PinToDock != 0);
        var isArchived = req.IsArchived ?? (existing is not null && existing.IsArchived != 0);
        var colorToken = req.ClearColor
            ? null
            : (req.ColorToken != null ? PluginVisualTokens.NormalizeColor(req.ColorToken) : existing?.ColorToken);
        var customIcon = req.CustomIcon != null ? (string.IsNullOrWhiteSpace(req.CustomIcon) ? null : req.CustomIcon.Trim()) : existing?.CustomIcon;
        var alias = req.Alias != null ? (string.IsNullOrWhiteSpace(req.Alias) ? null : req.Alias.Trim()) : existing?.Alias;
        var sortOrder = req.SortOrder ?? (existing?.SortOrder ?? 0);

        // 写路径统一收口点：未来接入通用实时事件总线（如插件偏好/归档变更广播）时，
        // 应在此处及本仓储其它写方法旁集中发布，避免控制器层散落通知逻辑。
        await db.ExecuteAsync(
            @"INSERT INTO plugin_user_pref (PluginId, GroupId, IsFavorite, PinToDock, IsArchived, ColorToken, CustomIcon, Alias, SortOrder, UseCount, LastUsedAt)
              VALUES (@PluginId, @GroupId, @IsFavorite, @PinToDock, @IsArchived, @ColorToken, @CustomIcon, @Alias, @SortOrder, @UseCount, @LastUsedAt)
              ON CONFLICT(PluginId) DO UPDATE SET
                GroupId = excluded.GroupId,
                IsFavorite = excluded.IsFavorite,
                PinToDock = excluded.PinToDock,
                IsArchived = excluded.IsArchived,
                ColorToken = excluded.ColorToken,
                CustomIcon = excluded.CustomIcon,
                Alias = excluded.Alias,
                SortOrder = excluded.SortOrder",
            new
            {
                PluginId = pluginId,
                GroupId = groupId,
                IsFavorite = isFavorite ? 1 : 0,
                PinToDock = pinToDock ? 1 : 0,
                IsArchived = isArchived ? 1 : 0,
                ColorToken = colorToken,
                CustomIcon = customIcon,
                Alias = alias,
                SortOrder = sortOrder,
                UseCount = existing?.UseCount ?? 0,
                LastUsedAt = existing?.LastUsedAt
            });

        // 硬约束：已归档插件不得保留自启持久化值；取消归档时不自动恢复自启。
        if (isArchived)
        {
            await db.ExecuteAsync(
                "UPDATE plugin_user_pref SET AutoStart = 0 WHERE PluginId = @PluginId COLLATE NOCASE",
                new { PluginId = pluginId });
        }

        return new PluginUserPrefDto
        {
            PluginId = pluginId,
            GroupId = groupId,
            IsFavorite = isFavorite,
            PinToDock = pinToDock,
            IsArchived = isArchived,
            ColorToken = colorToken,
            CustomIcon = customIcon,
            Alias = alias,
            SortOrder = sortOrder,
            UseCount = existing?.UseCount ?? 0,
            LastUsedAt = existing?.LastUsedAt
        };
    }

    /// <summary>
    /// 彻底清除单插件的用户偏好行（含归档状态）。插件卸载后重装不应继承旧归档态。
    /// </summary>
    public async Task DeletePluginPrefAsync(string pluginId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = factory.CreateConnection();
        await db.ExecuteAsync(
            "DELETE FROM plugin_user_pref WHERE PluginId = @PluginId COLLATE NOCASE",
            new { PluginId = pluginId });
    }

    public async Task TrackUsageAsync(string pluginId)
    {
        using var db = factory.CreateConnection();
        var now = DateTimeOffset.UtcNow.ToString("O");
        await db.ExecuteAsync(
            @"INSERT INTO plugin_user_pref (PluginId, UseCount, LastUsedAt)
              VALUES (@PluginId, 1, @Now)
              ON CONFLICT(PluginId) DO UPDATE SET
                UseCount = plugin_user_pref.UseCount + 1,
                LastUsedAt = excluded.LastUsedAt",
            new { PluginId = pluginId, Now = now });
    }

    public async Task SetAutoStartOverrideAsync(string pluginId, bool autoStart)
    {
        using var db = factory.CreateConnection();
        await db.ExecuteAsync(
            @"INSERT INTO plugin_user_pref (PluginId, AutoStart)
              VALUES (@PluginId, @AutoStart)
              ON CONFLICT(PluginId) DO UPDATE SET
                AutoStart = excluded.AutoStart",
            new
            {
                PluginId = pluginId,
                AutoStart = autoStart ? 1 : 0
            });
    }

    public async Task<bool?> GetAutoStartOverrideAsync(string pluginId)
    {
        using var db = factory.CreateConnection();
        var row = await db.QueryFirstOrDefaultAsync<AutoStartPrefRow>(
            "SELECT PluginId, AutoStart FROM plugin_user_pref WHERE PluginId = @PluginId COLLATE NOCASE",
            new { PluginId = pluginId });
        return row?.AutoStart is int value ? value != 0 : null;
    }

    public async Task<IReadOnlyDictionary<string, bool>> GetAutoStartOverridesAsync()
    {
        using var db = factory.CreateConnection();
        var rows = await db.QueryAsync<AutoStartPrefRow>(
            "SELECT PluginId, AutoStart FROM plugin_user_pref WHERE AutoStart IS NOT NULL");

        var overrides = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in rows)
        {
            if (!string.IsNullOrWhiteSpace(row.PluginId) && row.AutoStart is int value)
            {
                overrides[row.PluginId] = value != 0;
            }
        }

        return overrides;
    }

    public async Task<bool> IsPluginArchivedAsync(string pluginId)
    {
        using var db = factory.CreateConnection();
        var row = await db.QueryFirstOrDefaultAsync<ArchivedPrefRow>(
            "SELECT PluginId, IsArchived FROM plugin_user_pref WHERE PluginId = @PluginId COLLATE NOCASE",
            new { PluginId = pluginId });
        return row is not null && row.IsArchived != 0;
    }

    public async Task<HashSet<string>> GetArchivedPluginIdsAsync()
    {
        using var db = factory.CreateConnection();
        var rows = await db.QueryAsync<ArchivedPrefRow>(
            "SELECT PluginId, IsArchived FROM plugin_user_pref WHERE IsArchived != 0");

        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in rows)
        {
            if (!string.IsNullOrWhiteSpace(row.PluginId))
            {
                ids.Add(row.PluginId);
            }
        }

        return ids;
    }

    public async Task SetUiPrefAsync(string key, string value)
    {
        using var db = factory.CreateConnection();
        var now = DateTimeOffset.UtcNow.ToString("O");
        await db.ExecuteAsync(
            @"INSERT INTO workspace_ui_pref (PrefKey, PrefValue, UpdatedAt)
              VALUES (@Key, @Value, @Now)
              ON CONFLICT(PrefKey) DO UPDATE SET
                PrefValue = excluded.PrefValue,
                UpdatedAt = excluded.UpdatedAt",
            new { Key = key, Value = value, Now = now });
    }

    private const string WorkbenchPrefKeyPrefix = "plugins.workbench.";

    public async Task<string?> GetUiPrefAsync(string key)
    {
        using var db = factory.CreateConnection();
        var row = await db.QueryFirstOrDefaultAsync<UiPrefRow>(
            "SELECT PrefKey, PrefValue FROM workspace_ui_pref WHERE PrefKey = @Key COLLATE NOCASE",
            new { Key = key });
        return row?.PrefValue;
    }

    public Task<string?> GetWorkbenchPrefAsync(string pluginId)
        => GetUiPrefAsync(WorkbenchPrefKeyPrefix + pluginId);

    public Task SetWorkbenchPrefAsync(string pluginId, string configJson)
        => SetUiPrefAsync(WorkbenchPrefKeyPrefix + pluginId, configJson ?? "");
}
