using Dapper;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

namespace LinuxWebTool.Infrastructure.Shared.Persistence;

/// <summary>远程主机分组持久化仓储（单层分组）</summary>
[DapperAot]
public partial class RemoteHostGroupStore(DbConnectionFactory factory)
{
    public async Task<IEnumerable<RemoteHostGroupEntity>> GetAllAsync()
    {
        using var db = factory.CreateConnection();
        return await db.QueryAsync<RemoteHostGroupEntity>(
            "SELECT * FROM remote_host_group ORDER BY SortOrder ASC, CreatedAt ASC");
    }

    public async Task<RemoteHostGroupEntity?> GetByIdAsync(string id)
    {
        using var db = factory.CreateConnection();
        return await db.QueryFirstOrDefaultAsync<RemoteHostGroupEntity>(
            "SELECT * FROM remote_host_group WHERE Id = @Id COLLATE NOCASE", new { Id = id });
    }

    public async Task InsertAsync(RemoteHostGroupEntity entity)
    {
        using var db = factory.CreateConnection();
        await db.ExecuteAsync(
            "INSERT INTO remote_host_group (Id, Name, SortOrder, CreatedAt, UpdatedAt) VALUES (@Id, @Name, @SortOrder, @CreatedAt, @UpdatedAt)",
            entity);
    }

    public async Task UpdateAsync(RemoteHostGroupEntity entity)
    {
        using var db = factory.CreateConnection();
        await db.ExecuteAsync(
            "UPDATE remote_host_group SET Name = @Name, SortOrder = @SortOrder, UpdatedAt = @UpdatedAt WHERE Id = @Id COLLATE NOCASE",
            entity);
    }

    public async Task DeleteAsync(string id)
    {
        using var db = factory.CreateConnection();
        await db.ExecuteAsync("DELETE FROM remote_host_group WHERE Id = @Id COLLATE NOCASE", new { Id = id });
    }
}
