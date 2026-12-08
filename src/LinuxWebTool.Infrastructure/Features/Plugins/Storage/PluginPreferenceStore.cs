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

    public async Task<PluginPreferencesBundleDto> GetBundleAsync()
    {
        using var db = factory.CreateConnection();
        var groupRows = await db.QueryAsync<GroupRow>(
            "SELECT Id, Name, ColorToken, Icon, SortOrder, IsCollapsed, CreatedAt FROM plugin_group ORDER BY SortOrder ASC, CreatedAt ASC");
        var prefRows = await db.QueryAsync<PluginPrefRow>(
            "SELECT PluginId, GroupId, IsFavorite, PinToDock, ColorToken, CustomIcon, Alias, SortOrder, UseCount, LastUsedAt FROM plugin_user_pref");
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
            "SELECT PluginId, GroupId, IsFavorite, PinToDock, ColorToken, CustomIcon, Alias, SortOrder, UseCount, LastUsedAt FROM plugin_user_pref WHERE PluginId = @PluginId COLLATE NOCASE",
            new { PluginId = pluginId });

        var groupId = req.ClearGroup ? null : (req.GroupId ?? existing?.GroupId);
        var isFavorite = req.IsFavorite ?? (existing?.IsFavorite != 0);
        var pinToDock = req.PinToDock ?? (existing?.PinToDock != 0);
        var colorToken = req.ClearColor
            ? null
            : (req.ColorToken != null ? PluginVisualTokens.NormalizeColor(req.ColorToken) : existing?.ColorToken);
        var customIcon = req.CustomIcon != null ? (string.IsNullOrWhiteSpace(req.CustomIcon) ? null : req.CustomIcon.Trim()) : existing?.CustomIcon;
        var alias = req.Alias != null ? (string.IsNullOrWhiteSpace(req.Alias) ? null : req.Alias.Trim()) : existing?.Alias;
        var sortOrder = req.SortOrder ?? (existing?.SortOrder ?? 0);

        await db.ExecuteAsync(
            @"INSERT INTO plugin_user_pref (PluginId, GroupId, IsFavorite, PinToDock, ColorToken, CustomIcon, Alias, SortOrder, UseCount, LastUsedAt)
              VALUES (@PluginId, @GroupId, @IsFavorite, @PinToDock, @ColorToken, @CustomIcon, @Alias, @SortOrder, @UseCount, @LastUsedAt)
              ON CONFLICT(PluginId) DO UPDATE SET
                GroupId = excluded.GroupId,
                IsFavorite = excluded.IsFavorite,
                PinToDock = excluded.PinToDock,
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
                ColorToken = colorToken,
                CustomIcon = customIcon,
                Alias = alias,
                SortOrder = sortOrder,
                UseCount = existing?.UseCount ?? 0,
                LastUsedAt = existing?.LastUsedAt
            });

        return new PluginUserPrefDto
        {
            PluginId = pluginId,
            GroupId = groupId,
            IsFavorite = isFavorite,
            PinToDock = pinToDock,
            ColorToken = colorToken,
            CustomIcon = customIcon,
            Alias = alias,
            SortOrder = sortOrder,
            UseCount = existing?.UseCount ?? 0,
            LastUsedAt = existing?.LastUsedAt
        };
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
}
