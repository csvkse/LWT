using Microsoft.Data.Sqlite;
using Xunit;

namespace LinuxWebTool.UnitTests;

/// <summary>
/// Q4/Q5/Q6 后端单元测试：
/// 1. AutoMountOnStartup / AutoRecover 拆分与旧 AutoMount 回退兼容；
/// 2. 状态机四组合策略边界（未挂载自动拉起 / 已挂载故障自愈 / 用户暂停）；
/// 3. 数据库新列持久化与旧行 NULL 回退；
/// 4. SMB / rclone 选项适配器无损 Parse/Apply/Serialize、未知选项保留、保留项拦截。
/// </summary>
public sealed class MountOptionAndPolicyTests
{
    private static MountDescriptor Descriptor(bool enabled, bool startup, bool recover, bool userPaused = false) =>
        new(new MountKey("smb", Guid.NewGuid()), "test", "/mnt/test", new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc),
            enabled, startup || recover, true, () => SmbMountStatus.NotMounted,
            _ => Task.FromResult(new MountOperationResult(true)),
            _ => Task.FromResult(new MountOperationResult(true)),
            _ => Task.FromResult(new MountOperationResult(true)),
            (_, _) => Task.FromResult(new MountOperationResult(true)),
            _ => Task.CompletedTask,
            startup, recover, userPaused);

    [Fact]
    public void Resolve_LegacyAutoMountUsedWhenNewFieldsMissing()
    {
        Assert.Equal((true, true), MountPolicy.Resolve(null, null, true));
        Assert.Equal((false, false), MountPolicy.Resolve(null, null, false));
        Assert.Equal((true, false), MountPolicy.Resolve(true, false, true));
        Assert.Equal((false, true), MountPolicy.Resolve(false, true, false));
        Assert.True(MountPolicy.LegacyAutoMount(true, false));
        Assert.True(MountPolicy.LegacyAutoMount(false, true));
        Assert.False(MountPolicy.LegacyAutoMount(false, false));
    }

    [Fact]
    public void Entity_EffectivePolicyFallsBackToLegacyAutoMount()
    {
        var legacy = new SmbMount { AutoMount = true };
        Assert.True(legacy.EffectiveAutoMountOnStartup);
        Assert.True(legacy.EffectiveAutoRecover);

        var split = new SmbMount { AutoMount = true, AutoMountOnStartup = true, AutoRecover = false };
        Assert.True(split.EffectiveAutoMountOnStartup);
        Assert.False(split.EffectiveAutoRecover);

        var webdav = new WebDavMount { AutoMount = false, AutoMountOnStartup = false, AutoRecover = true };
        Assert.False(webdav.EffectiveAutoMountOnStartup);
        Assert.True(webdav.EffectiveAutoRecover);

        var rclone = new RcloneMount { AutoMount = true, AutoMountOnStartup = null, AutoRecover = null };
        Assert.True(rclone.EffectiveAutoMountOnStartup);
        Assert.True(rclone.EffectiveAutoRecover);
    }

    [Fact]
    public void Policy_FourCombinations_NotMountedAndMountedBoundaries()
    {
        // startup=true, recover=true: 未挂载可拉起，已挂载故障可自愈
        Assert.True(MountPolicy.CanAutoMountFromNotMounted(Descriptor(true, true, true), paused: false));
        Assert.True(MountPolicy.CanRecoverMounted(Descriptor(true, true, true), paused: false));

        // startup=true, recover=false: 启动可挂载，运行期故障只告警不重挂
        Assert.True(MountPolicy.CanAutoMountFromNotMounted(Descriptor(true, true, false), paused: false));
        Assert.False(MountPolicy.CanRecoverMounted(Descriptor(true, true, false), paused: false));

        // startup=false, recover=true: 不会在未挂载时偷偷拉起，但已挂载会话故障可自愈
        Assert.False(MountPolicy.CanAutoMountFromNotMounted(Descriptor(true, false, true), paused: false));
        Assert.True(MountPolicy.CanRecoverMounted(Descriptor(true, false, true), paused: false));

        // startup=false, recover=false: 仅监测
        Assert.False(MountPolicy.CanAutoMountFromNotMounted(Descriptor(true, false, false), paused: false));
        Assert.False(MountPolicy.CanRecoverMounted(Descriptor(true, false, false), paused: false));

        // 用户手动卸载暂停意图同时禁止自动拉起与自动恢复
        Assert.False(MountPolicy.CanAutoMountFromNotMounted(Descriptor(true, true, true), paused: true));
        Assert.False(MountPolicy.CanRecoverMounted(Descriptor(true, true, true), paused: true));
        Assert.False(MountPolicy.CanAutoMountFromNotMounted(Descriptor(true, true, true, userPaused: true), paused: false));
        Assert.False(MountPolicy.CanRecoverMounted(Descriptor(true, true, true, userPaused: true), paused: false));

        // 禁用配置始终不自动操作
        Assert.False(MountPolicy.CanAutoMountFromNotMounted(Descriptor(false, true, true), paused: false));
        Assert.False(MountPolicy.CanRecoverMounted(Descriptor(false, true, true), paused: false));
    }

    [Fact]
    public async Task Stores_PersistNewPolicyFields_AndLegacyNullRowsFallBack()
    {
        var dbPath = Path.Combine(Path.GetTempPath(), "lwt_mount_policy_" + Guid.NewGuid().ToString("N") + ".db");
        try
        {
            var factory = DbSetup.CreateFactory($"Data Source={dbPath}");
            DbSetup.Initialize(factory);

            // 模拟旧版本写入的行：新列为 NULL，仅旧 AutoMount=1
            var legacyId = Guid.NewGuid();
            using (var connection = factory.CreateConnection())
            {
                await connection.OpenAsync();
                using var cmd = connection.CreateCommand();
                cmd.CommandText = """
                    INSERT INTO smb_mount (Id, Name, Server, LocalPath, AutoMount, Enabled, CreateTime, UpdateTime)
                    VALUES (@Id, 'legacy', '//nas/share', '/mnt/legacy', 1, 1, '2026-01-01', '2026-01-01')
                    """;
                cmd.Parameters.AddWithValue("@Id", legacyId.ToString());
                await cmd.ExecuteNonQueryAsync();
            }

            var store = new SmbMountStore(factory);
            var legacy = await store.GetByIdAsync(legacyId);
            Assert.NotNull(legacy);
            Assert.Null(legacy!.AutoMountOnStartup);
            Assert.Null(legacy.AutoRecover);
            Assert.False(legacy.UserPaused);
            Assert.True(legacy.EffectiveAutoMountOnStartup);
            Assert.True(legacy.EffectiveAutoRecover);

            var newRow = new SmbMount
            {
                Name = "split", Server = "//nas/share2", LocalPath = "/mnt/split",
                AutoMount = true, AutoMountOnStartup = true, AutoRecover = false, UserPaused = false,
            };
            await store.InsertAsync(newRow);
            var loaded = await store.GetByIdAsync(newRow.Id);
            Assert.True(loaded!.AutoMountOnStartup);
            Assert.False(loaded.AutoRecover);
            Assert.False(loaded.UserPaused);

            loaded.UserPaused = true;
            await store.UpdateAsync(loaded);
            var reloaded = await store.GetByIdAsync(newRow.Id);
            Assert.True(reloaded!.UserPaused);

            var webDavStore = new WebDavMountStore(factory);
            var webdav = new WebDavMount
            {
                Name = "dav", Url = "https://example.com/", LocalPath = "/mnt/dav", Options = "--vfs-cache-mode=full",
                AutoMount = false, AutoMountOnStartup = false, AutoRecover = true,
            };
            await webDavStore.InsertAsync(webdav);
            var loadedWebDav = await webDavStore.GetByIdAsync(webdav.Id);
            Assert.Equal("--vfs-cache-mode=full", loadedWebDav!.Options);
            Assert.False(loadedWebDav.EffectiveAutoMountOnStartup);
            Assert.True(loadedWebDav.EffectiveAutoRecover);

            var rcloneStore = new RcloneMountStore(factory);
            var rclone = new RcloneMount
            {
                Name = "sftp", Kind = "sftp", LocalPath = "/mnt/sftp", RemotePath = "/",
                Options = "--sftp-concurrency=16", AutoMount = true, AutoMountOnStartup = true, AutoRecover = false,
            };
            await rcloneStore.InsertAsync(rclone);
            var loadedRclone = await rcloneStore.GetByIdAsync(rclone.Id);
            Assert.Equal("--sftp-concurrency=16", loadedRclone!.Options);
            Assert.True(loadedRclone.EffectiveAutoMountOnStartup);
            Assert.False(loadedRclone.EffectiveAutoRecover);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            if (File.Exists(dbPath)) File.Delete(dbPath);
        }
    }

    [Fact]
    public void SmbAdapter_ParseApplySerialize_PreservesUnknownAndOrder()
    {
        IMountOptionAdapter adapter = new SmbMountOptionAdapter();
        var document = adapter.Parse("vers=3.0,custom_unknown=abc,ro,uid=1001");

        Assert.Equal(["vers", "custom_unknown", "ro", "uid"], document.Tokens.Select(t => t.Key));
        Assert.Equal("vers=3.0,custom_unknown=abc,ro,uid=1001", adapter.Serialize(document));

        // 就地更新已知项并保留未知项与原始顺序
        var updated = adapter.Apply(document, "vers", "3.1.1");
        Assert.True(updated.Success);
        var serialized = adapter.Serialize(updated.Document);
        Assert.Equal("vers=3.1.1,custom_unknown=abc,ro,uid=1001", serialized);

        // 追加新项
        var appended = adapter.Apply(updated.Document, "gid", "1001");
        Assert.Equal("vers=3.1.1,custom_unknown=abc,ro,uid=1001,gid=1001", adapter.Serialize(appended.Document));

        // checkbox 关闭即移除该项
        var removed = adapter.Apply(appended.Document, "ro", "false");
        Assert.DoesNotContain("ro", removed.Document.Tokens.Select(t => t.Key));
        Assert.Contains("custom_unknown=abc", adapter.Serialize(removed.Document));

        // 往返再次解析结果一致（无损）
        var reparsed = adapter.Parse(serialized);
        Assert.Equal(serialized, adapter.Serialize(reparsed));
    }

    [Fact]
    public void SmbAdapter_RejectsReservedAndInvalidValues()
    {
        IMountOptionAdapter adapter = new SmbMountOptionAdapter();
        Assert.False(adapter.Validate("vers=3.0,credentials=/etc/passwd").Success);
        Assert.False(adapter.Validate("password=secret").Success);
        Assert.False(adapter.Validate("uid=abc").Success);
        Assert.False(adapter.Validate("vers=9.9").Success);
        Assert.False(adapter.Validate("file_mode=999").Success);
        Assert.True(adapter.Validate("vers=3.0,uid=1001,ro,echo_interval=15").Success);
        Assert.True(adapter.Validate(null).Success);

        var parsed = adapter.Parse("vers=3.0");
        Assert.False(adapter.Apply(parsed, "credentials", "/etc/passwd").Success);
        Assert.False(adapter.Apply(parsed, "password", "secret").Success);
        Assert.False(adapter.Apply(parsed, "uid", "not-a-number").Success);
    }

    [Fact]
    public void SmbAdapter_BuildOptions_MatchesLegacyDefaultsAndPortReuse()
    {
        var adapter = new SmbMountOptionAdapter();
        var defaultOptions = adapter.BuildOptions("vers=3.0,uid=1001", "cred-file");
        Assert.Contains("iocharset=utf8", defaultOptions);
        Assert.Contains("vers=3.0", defaultOptions);
        Assert.Contains("uid=1001", defaultOptions);
        Assert.Contains("echo_interval=10", defaultOptions);
        Assert.Contains("credentials=cred-file", defaultOptions);
        Assert.DoesNotContain("file_mode=0555", defaultOptions);

        var roOptions = adapter.BuildOptions("ro,vers=3.0", null);
        Assert.Contains("file_mode=0555", roOptions);
        Assert.Contains("dir_mode=0555", roOptions);

        var preserved = adapter.BuildOptions("iocharset=gbk,echo_interval=30", null);
        Assert.DoesNotContain("iocharset=utf8", preserved);
        Assert.DoesNotContain("echo_interval=10", preserved);
        Assert.Contains("echo_interval=30", preserved);

        // 系统保留项即使混入原始字符串也不会被注入运行参数
        var sanitized = adapter.BuildOptions("vers=3.0,credentials=/etc/passwd,password=leak", "real-cred");
        Assert.DoesNotContain("password=leak", sanitized);
        Assert.DoesNotContain("credentials=/etc/passwd", sanitized);
        Assert.Contains("credentials=real-cred", sanitized);

        Assert.Equal(445, SmbMountOptionAdapter.ResolvePort(null));
        Assert.Equal(445, SmbMountOptionAdapter.ResolvePort("vers=3.0"));
        Assert.Equal(1445, SmbMountOptionAdapter.ResolvePort("port=1445,vers=3.0"));
        Assert.Equal(445, SmbMountOptionAdapter.ResolvePort("port=99999"));
    }

    [Fact]
    public void RcloneAdapters_ParseApplySerialize_PreserveUnknownAndOrder()
    {
        IMountOptionAdapter adapter = new SftpMountOptionAdapter();
        var document = adapter.Parse("--allow-other --custom-flag=abc --vfs-cache-mode=full --dir-cache-time 10m");

        Assert.Equal(["--allow-other", "--custom-flag", "--vfs-cache-mode", "--dir-cache-time"], document.Tokens.Select(t => t.Key));
        var original = adapter.Serialize(document);
        Assert.Equal("--allow-other --custom-flag=abc --vfs-cache-mode=full --dir-cache-time 10m", original);

        var updated = adapter.Apply(document, "--vfs-cache-mode", "writes");
        Assert.True(updated.Success);
        Assert.Equal("--allow-other --custom-flag=abc --vfs-cache-mode=writes --dir-cache-time 10m", adapter.Serialize(updated.Document));

        var appended = adapter.Apply(updated.Document, "sftp-concurrency", "16");
        Assert.True(appended.Success);
        Assert.Equal("--allow-other --custom-flag=abc --vfs-cache-mode=writes --dir-cache-time 10m --sftp-concurrency=16",
            adapter.Serialize(appended.Document));

        // checkbox false 移除
        var removed = adapter.Apply(appended.Document, "--allow-other", "false");
        Assert.DoesNotContain("--allow-other", adapter.Serialize(removed.Document));
        Assert.Contains("--custom-flag=abc", adapter.Serialize(removed.Document));

        // 往返无损
        var reparsed = adapter.Parse(adapter.Serialize(appended.Document));
        Assert.Equal(adapter.Serialize(appended.Document), adapter.Serialize(reparsed));
    }

    [Fact]
    public void RcloneAdapters_RejectReservedFlagsAndInvalidValues()
    {
        foreach (IMountOptionAdapter adapter in new IMountOptionAdapter[]
                 {
                     new WebDavMountOptionAdapter(), new SftpMountOptionAdapter(), new S3MountOptionAdapter(),
                 })
        {
            Assert.False(adapter.Validate("--config=/tmp/x").Success);
            Assert.False(adapter.Validate("--daemon").Success);
            Assert.False(adapter.Validate("--cache-dir /tmp/cache").Success);
            Assert.False(adapter.Validate("--vfs-cache-mode=bogus").Success);
            Assert.False(adapter.Validate("positional-value").Success);
            Assert.True(adapter.Validate("--vfs-cache-mode=full --dir-cache-time=5m").Success);
            Assert.True(adapter.Validate(null).Success);

            var parsed = adapter.Parse("--vfs-cache-mode=writes");
            Assert.False(adapter.Apply(parsed, "--config", "/tmp/x").Success);
            Assert.False(adapter.Apply(parsed, "--daemon", "true").Success);
            Assert.False(adapter.Apply(parsed, "--cache-dir", "/tmp/cache").Success);
            Assert.False(adapter.Apply(parsed, "--vfs-cache-mode", "bogus").Success);
        }
    }

    [Fact]
    public void RcloneAdapters_BuildRuntimeArgs_InjectsDefaultsAndHonorsOverrides()
    {
        IMountOptionAdapter webdav = new WebDavMountOptionAdapter();
        var defaults = webdav.BuildRuntimeArgs(null);
        Assert.Contains("--vfs-cache-mode=writes", defaults);
        Assert.Contains("--vfs-cache-max-size=1G", defaults);

        var custom = webdav.BuildRuntimeArgs("--vfs-cache-mode=full --custom-opt=1");
        Assert.Contains("--vfs-cache-mode=full", custom);
        Assert.Contains("--vfs-cache-max-size=1G", custom);
        Assert.Contains("--custom-opt=1", custom);
        Assert.DoesNotContain("--vfs-cache-mode=writes", custom);

        IMountOptionAdapter sftp = new SftpMountOptionAdapter();
        Assert.Contains("--sftp-concurrency=64", sftp.Schema.Fields.Select(f => $"{f.Key}={f.DefaultValue}"));

        IMountOptionAdapter s3 = new S3MountOptionAdapter();
        Assert.Equal("s3", s3.Backend);
        Assert.Contains("--s3-upload-concurrency=4", s3.Schema.Fields.Select(f => $"{f.Key}={f.DefaultValue}"));

        // 保留项不进入运行参数
        var sanitized = sftp.BuildRuntimeArgs("--config=/etc/passwd --custom=1");
        Assert.DoesNotContain("--config=/etc/passwd", sanitized);
        Assert.Contains("--custom=1", sanitized);
    }
}
