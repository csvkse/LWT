using Microsoft.Data.Sqlite;

namespace LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

/// <summary>
/// 幂等的数据迁移：将 backup_sync_task.ExcludePatterns（旧版分号分隔模式）转换为 .gitignore 语法 ExcludeRules。
/// 通过 ExcludeRulesVersion 版本标记保证重复执行安全；旧值完整备份到 ExcludeRulesLegacy 以支持回滚。
/// </summary>
public static class BackupSyncExcludeMigration
{
    public const int CurrentRulesVersion = 1;

    public static int Migrate(SqliteConnection db)
    {
        var pending = new List<(string Id, string? Legacy)>();
        using (var select = db.CreateCommand())
        {
            select.CommandText = "SELECT Id, ExcludePatterns FROM backup_sync_task WHERE COALESCE(ExcludeRulesVersion, 0) < @Version";
            select.Parameters.AddWithValue("@Version", CurrentRulesVersion);
            using var reader = select.ExecuteReader();
            while (reader.Read())
            {
                pending.Add((reader.GetString(0), reader.IsDBNull(1) ? null : reader.GetString(1)));
            }
        }

        if (pending.Count == 0) return 0;

        using var tx = db.BeginTransaction();
        foreach (var (id, legacy) in pending)
        {
            var converted = LegacyExcludePatternConverter.ToGitignore(legacy);
            using var update = db.CreateCommand();
            update.Transaction = tx;
            update.CommandText = @"
UPDATE backup_sync_task SET
    ExcludeRules = @Rules,
    ExcludeRulesLegacy = COALESCE(ExcludeRulesLegacy, ExcludePatterns),
    ExcludeRulesVersion = @Version
WHERE Id = @Id COLLATE NOCASE";
            update.Parameters.AddWithValue("@Rules", converted.Length == 0 ? DBNull.Value : converted);
            update.Parameters.AddWithValue("@Version", CurrentRulesVersion);
            update.Parameters.AddWithValue("@Id", id);
            update.ExecuteNonQuery();
        }
        tx.Commit();
        return pending.Count;
    }

    /// <summary>回滚辅助：把旧版规则回填到 ExcludeRules 并重置版本标记（需人工确认后调用）。</summary>
    public static int RollbackToLegacy(SqliteConnection db)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = @"
UPDATE backup_sync_task SET
    ExcludeRules = ExcludeRulesLegacy,
    ExcludeRulesVersion = 0
WHERE ExcludeRulesLegacy IS NOT NULL AND ExcludeRulesVersion >= 1";
        return cmd.ExecuteNonQuery();
    }
}
