using Dapper;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

namespace LinuxWebTool.Infrastructure.Shared.Persistence;

/// <summary>主控端纳管远程节点持久化仓储（DapperAOT）</summary>
[DapperAot]
public partial class ManagedNodeStore(DbConnectionFactory factory)
{
    public async Task<IEnumerable<ManagedNodeEntity>> GetAllAsync()
    {
        using var db = factory.CreateConnection();
        return await db.QueryAsync<ManagedNodeEntity>(
            "SELECT * FROM ManagedNodes ORDER BY CreatedAt ASC");
    }

    public async Task<ManagedNodeEntity?> GetByIdAsync(string id)
    {
        using var db = factory.CreateConnection();
        return await db.QueryFirstOrDefaultAsync<ManagedNodeEntity>(
            "SELECT * FROM ManagedNodes WHERE Id = @Id COLLATE NOCASE", new { Id = id });
    }

    public async Task<ManagedNodeEntity?> GetByNodeIdAsync(string nodeId)
    {
        using var db = factory.CreateConnection();
        return await db.QueryFirstOrDefaultAsync<ManagedNodeEntity>(
            "SELECT * FROM ManagedNodes WHERE NodeId = @NodeId COLLATE NOCASE", new { NodeId = nodeId });
    }

    public async Task<ManagedNodeEntity?> GetByEndpointAsync(string endpoint)
    {
        using var db = factory.CreateConnection();
        return await db.QueryFirstOrDefaultAsync<ManagedNodeEntity>(
            "SELECT * FROM ManagedNodes WHERE Endpoint = @Endpoint COLLATE NOCASE", new { Endpoint = endpoint });
    }

    public async Task InsertAsync(ManagedNodeEntity entity)
    {
        using var db = factory.CreateConnection();
        const string sql = @"
            INSERT INTO ManagedNodes (
                Id, NodeId, Name, Endpoint, Mode,
                EncryptedToken, TokenNonce, TokenTag, Tags, Remark,
                LastStatus, LastVersion, LastOsArch, LastLatencyMs, LastSeenAt,
                CreatedAt, UpdatedAt
            ) VALUES (
                @Id, @NodeId, @Name, @Endpoint, @Mode,
                @EncryptedToken, @TokenNonce, @TokenTag, @Tags, @Remark,
                @LastStatus, @LastVersion, @LastOsArch, @LastLatencyMs, @LastSeenAt,
                @CreatedAt, @UpdatedAt
            )";
        await db.ExecuteAsync(sql, entity);
    }

    public async Task UpdateAsync(ManagedNodeEntity entity)
    {
        using var db = factory.CreateConnection();
        const string sql = @"
            UPDATE ManagedNodes
            SET NodeId = @NodeId,
                Name = @Name,
                Endpoint = @Endpoint,
                Mode = @Mode,
                EncryptedToken = @EncryptedToken,
                TokenNonce = @TokenNonce,
                TokenTag = @TokenTag,
                Tags = @Tags,
                Remark = @Remark,
                UpdatedAt = @UpdatedAt
            WHERE Id = @Id COLLATE NOCASE";
        await db.ExecuteAsync(sql, entity);
    }

    public async Task UpdateProbeResultAsync(ManagedNodeEntity entity)
    {
        using var db = factory.CreateConnection();
        const string sql = @"
            UPDATE ManagedNodes
            SET NodeId = @NodeId,
                LastStatus = @LastStatus,
                LastVersion = @LastVersion,
                LastOsArch = @LastOsArch,
                LastLatencyMs = @LastLatencyMs,
                LastSeenAt = @LastSeenAt
            WHERE Id = @Id COLLATE NOCASE";
        await db.ExecuteAsync(sql, new
        {
            entity.Id,
            entity.NodeId,
            entity.LastStatus,
            entity.LastVersion,
            entity.LastOsArch,
            entity.LastLatencyMs,
            entity.LastSeenAt,
        });
    }

    public async Task DeleteAsync(string id)
    {
        using var db = factory.CreateConnection();
        await db.ExecuteAsync("DELETE FROM ManagedNodes WHERE Id = @Id COLLATE NOCASE", new { Id = id });
    }
}
