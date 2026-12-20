using LinuxWebTool.Contracts.Features.Security.Contracts;
using Microsoft.Data.Sqlite;

namespace LinuxWebTool.Infrastructure.Shared.Persistence;

public static partial class DbSetup
{
    private static void MigrateAndSeedSecurityPolicies(SqliteConnection db)
    {
        var now = DateTime.UtcNow.ToString("O");
        const string dockerRules = """[{"RuleId":"r_docker_allow","Name":"Docker 常用运维动词白名单","Domain":3,"Effect":1,"CommandPatterns":"docker ps, docker logs, docker stats, docker restart, docker top, docker compose ps, docker compose logs","PathPatterns":null,"DisallowSubshells":true,"DisallowCommandChaining":true,"BlockHighRiskFlags":true,"ReadOnlyOnly":false}]""";
        const string workspaceRules = """[{"RuleId":"r_workspace_allow","Name":"专属工作区目录限定","Domain":12,"Effect":1,"CommandPatterns":null,"PathPatterns":"/home;/data/projects","DisallowSubshells":false,"DisallowCommandChaining":false,"BlockHighRiskFlags":false,"ReadOnlyOnly":false}]""";
        const string readonlyRules = """[{"RuleId":"r_readonly_fs","Name":"文件系统强制只读","Domain":12,"Effect":1,"CommandPatterns":null,"PathPatterns":"*","DisallowSubshells":false,"DisallowCommandChaining":false,"BlockHighRiskFlags":false,"ReadOnlyOnly":true},{"RuleId":"r_readonly_cmd","Name":"只读状态探针指令","Domain":3,"Effect":1,"CommandPatterns":"uptime, df, free, uname, top -b -n 1, ps aux, systemctl status *","PathPatterns":null,"DisallowSubshells":true,"DisallowCommandChaining":true,"BlockHighRiskFlags":true,"ReadOnlyOnly":false}]""";

        UpsertBuiltinTemplate(db, SecurityPolicyConstants.UnrestrictedTemplateId, "🌐 全局不限制放行 (内置)", "显式放行所有本地与远程命令及文件操作（不启用 Tier 4 命令白名单、子 Shell、串联与只读拦截；仍受 Tier 1-3 权限矩阵约束）", "[]", now);
        UpsertBuiltinTemplate(db, "tpl_docker_ops", "🐳 Docker 容器运维白名单 (内置)", "仅允许常用的容器查看、监控与安全重启操作，拦截特权模式与根目录挂载", dockerRules, now);
        UpsertBuiltinTemplate(db, "tpl_workspace_only", "📁 专属工作区目录限制 (内置)", "严格限定文件访问与工作目录在 /home 与 /data/projects，阻断全盘穿透", workspaceRules, now);
        UpsertBuiltinTemplate(db, "tpl_readonly_safe", "🔒 生产环境只读防护 (内置)", "严格禁止文件写入、删除与覆盖，终端仅放行无副作用的探针巡检指令", readonlyRules, now);

        // 零历史兼容：若现有 api_key 表仍是旧版平铺布尔列结构（缺少 Scopes 列），重建为统一 Scopes 表结构；
        // 严禁再将 HTTP 路由白名单 AllowedPaths 误迁为文件策略并置 NULL（根治 AUTH-00）。
        EnsureApiKeyScopesSchema(db);
    }

    private static void EnsureApiKeyScopesSchema(SqliteConnection db)
    {
        var hasScopes = false;
        using (var pragma = db.CreateCommand())
        {
            pragma.CommandText = "PRAGMA table_info(api_key)";
            using var reader = pragma.ExecuteReader();
            while (reader.Read())
            {
                if (string.Equals(reader.GetString(1), "Scopes", StringComparison.OrdinalIgnoreCase))
                {
                    hasScopes = true;
                    break;
                }
            }
        }

        if (hasScopes)
        {
            return;
        }

        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            DROP TABLE IF EXISTS api_key;
            CREATE TABLE api_key (
              Id TEXT PRIMARY KEY COLLATE NOCASE,
              Name TEXT NOT NULL,
              KeyPrefix TEXT NOT NULL,
              KeyHash TEXT NOT NULL UNIQUE,
              IsEnabled INTEGER NOT NULL DEFAULT 1,
              Scopes TEXT NOT NULL DEFAULT '[]',
              AllowedPaths TEXT,
              AllowedHostIds TEXT,
              AllowedTools TEXT,
              AllowedCommandIds TEXT,
              PolicyTemplateIds TEXT,
              CreatedAt TEXT NOT NULL,
              LastUsedAt TEXT,
              ExpiresAt TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_api_key_hash ON api_key(KeyHash);
            """;
        cmd.ExecuteNonQuery();
    }

    private static void UpsertBuiltinTemplate(SqliteConnection db, string id, string name, string desc, string rulesJson, string now)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = @"
            INSERT INTO security_policy_template (Id, Name, Description, IsBuiltin, RulesJson, CreatedAt, UpdatedAt)
            VALUES (@Id, @Name, @Desc, 1, @RulesJson, @Now, @Now)
            ON CONFLICT(Id) DO UPDATE SET Name = @Name, Description = @Desc, RulesJson = @RulesJson, UpdatedAt = @Now";
        cmd.Parameters.AddWithValue("@Id", id);
        cmd.Parameters.AddWithValue("@Name", name);
        cmd.Parameters.AddWithValue("@Desc", desc);
        cmd.Parameters.AddWithValue("@RulesJson", rulesJson);
        cmd.Parameters.AddWithValue("@Now", now);
        cmd.ExecuteNonQuery();
    }
}
