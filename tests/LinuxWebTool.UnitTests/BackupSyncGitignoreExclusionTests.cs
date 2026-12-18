using System.Text;
using LinuxWebTool.Contracts.Features.BackupSync.Contracts;
using LinuxWebTool.Infrastructure.Features.BackupSync.Adapters;
using LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions;
using LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;
using LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.GoodSync;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using Microsoft.Data.Sqlite;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class BackupSyncGitignoreExclusionTests : IDisposable
{
    private readonly string _tempRoot;

    public BackupSyncGitignoreExclusionTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), "lwt_gitignore_test_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot)) Directory.Delete(_tempRoot, recursive: true);
        }
        catch { }
    }

    private static bool IsExcluded(string rules, string path, bool isDir = false)
        => GitignoreRuleSet.Parse(rules, caseSensitive: true).Match(path, isDir).IsExcluded;

    [Theory]
    // 基础与任意层级名称匹配
    [InlineData("*.log", "app.log", false, true)]
    [InlineData("*.log", "a/b/c/app.log", false, true)]
    [InlineData("node_modules/", "src/node_modules", true, true)]
    [InlineData("node_modules/", "src/node_modules/pkg/index.js", false, true)]
    [InlineData("node_modules/", "node_modules", false, false)]
    // 锚定与目录限定
    [InlineData("/build", "build", true, true)]
    [InlineData("/build", "src/build", true, false)]
    [InlineData("build", "src/build", true, true)]
    [InlineData("logs/*.log", "logs/error.log", false, true)]
    [InlineData("logs/*.log", "sub/logs/error.log", false, false)]
    [InlineData("cache/", "cache", true, true)]
    [InlineData("cache/", "cache", false, false)]
    [InlineData("a/**", "a", true, false)]
    [InlineData("a/**", "a/x", false, true)]
    [InlineData("a/**", "a/x/y", false, true)]
    [InlineData("**/temp", "temp", true, true)]
    [InlineData("**/temp", "x/y/temp", true, true)]
    [InlineData("a/**/b", "a/b", false, true)]
    [InlineData("a/**/b", "a/x/y/b", false, true)]
    [InlineData("a/**/b", "a/x/c", false, false)]
    // 否定、最后匹配优先、父目录排除不可重新纳入
    [InlineData("*.log\n!important.log", "important.log", false, false)]
    [InlineData("!important.log\n*.log", "important.log", false, true)]
    [InlineData("dist/*\n!dist/keep.txt", "dist/keep.txt", false, false)]
    [InlineData("dist/\n!dist/keep.txt", "dist/keep.txt", false, true)]
    [InlineData("a*\n!ab", "ab", false, false)]
    // 转义、字符类、空白
    [InlineData("\\#notes.txt", "#notes.txt", false, true)]
    [InlineData("\\!important", "!important", false, true)]
    [InlineData("file[0-9].txt", "file5.txt", false, true)]
    [InlineData("file[!0-9].txt", "file5.txt", false, false)]
    [InlineData("file[!0-9].txt", "filea.txt", false, true)]
    [InlineData("foo   ", "foo", false, true)]
    [InlineData("foo\\ ", "foo ", false, true)]
    [InlineData("?", "a", false, true)]
    [InlineData("?", "ab", false, false)]
    public void GitignoreMatcher_语义表(string rules, string path, bool isDir, bool expected)
    {
        Assert.Equal(expected, IsExcluded(rules, path, isDir));
    }

    [Fact]
    public void GitignoreMatcher_CRLF与BOM与Unicode与注释()
    {
        var text = "﻿# 注释\r\nnode_modules/\r\n*.日志\r\n\r\n  \r\n";
        var set = GitignoreRuleSet.Parse(text, caseSensitive: true);
        Assert.True(set.Match("src/node_modules/x.js", false).IsExcluded);
        Assert.True(set.Match("目录/错误.日志", false).IsExcluded);
        Assert.False(set.Match("readme.md", false).IsExcluded);
        Assert.Equal(2, set.RuleCount);
    }

    [Fact]
    public void GitignoreMatcher_大小写敏感选项()
    {
        var sensitive = GitignoreRuleSet.Parse("*.LOG", caseSensitive: true);
        Assert.False(sensitive.Match("app.log", false).IsExcluded);
        var insensitive = GitignoreRuleSet.Parse("*.LOG", caseSensitive: false);
        Assert.True(insensitive.Match("app.log", false).IsExcluded);
    }

    [Fact]
    public void GitignoreMatcher_拒绝路径穿越()
    {
        var set = GitignoreRuleSet.Parse("*", caseSensitive: true);
        Assert.False(set.Match("../secret", false).IsExcluded);
        Assert.False(set.Match("a/../secret", false).IsExcluded);
    }

    [Fact]
    public void GitignoreMatcher_匹配结果含规则与行号()
    {
        var set = GitignoreRuleSet.Parse("# c\n*.tmp\n!keep.tmp\n", caseSensitive: true);
        var result = set.Match("dir/keep.tmp", false);
        Assert.False(result.IsExcluded);
        Assert.Equal("!keep.tmp", result.MatchedRule);
        Assert.Equal(3, result.SourceLine);
        var blocked = set.Match("dir/a.tmp", false);
        Assert.True(blocked.IsExcluded);
        Assert.Equal("*.tmp", blocked.MatchedRule);
        Assert.Equal(2, blocked.SourceLine);
    }

    [Fact]
    public void TreeGitignore_按子目录作用域与用户规则优先()
    {
        CreateFile("root.log", "x");
        CreateFile("keep.log", "x");
        CreateFile("sub/root.log", "x");
        CreateFile("sub/keep.tmp", "x");
        CreateFile("sub/drop.tmp", "x");
        CreateFile("sub/ignored/a.txt", "x");
        CreateFile("sub/src/ok.cs", "x");
        CreateFile(".gitignore", "*.log\n*.tmp\n");
        CreateFile("sub/.gitignore", "!keep.tmp\nignored/\n");
        CreateFile("sub/src/.gitignore", "*.cs\n");
        CreateFile("sub/src/keep.cs", "x");

        var sourceDir = new DirectoryInfo(_tempRoot);
        var userRules = "!keep.log\n!sub/src/keep.cs\n";

        var offFiles = ExcludeRuleEngine.EnumerateFilesWithPruning(sourceDir, _tempRoot, userRules, includeTreeGitignores: false)
            .Select(Rel).OrderBy(x => x).ToList();
        Assert.Contains("root.log", offFiles);
        Assert.Contains("sub/ignored/a.txt", offFiles);
        Assert.Contains("sub/drop.tmp", offFiles);
        Assert.Contains("sub/src/keep.cs", offFiles);

        var onFiles = ExcludeRuleEngine.EnumerateFilesWithPruning(sourceDir, _tempRoot, userRules, includeTreeGitignores: true)
            .Select(Rel).OrderBy(x => x).ToList();
        Assert.Contains("keep.log", onFiles);       // 用户规则最终裁决
        Assert.Contains("sub/keep.tmp", onFiles);   // 子目录否定覆盖根规则
        Assert.Contains("sub/src/keep.cs", onFiles); // 用户规则覆盖深层 .gitignore
        Assert.DoesNotContain("sub/src/ok.cs", onFiles); // sub/src/.gitignore 排除 *.cs，用户规则未否定 ok.cs
        Assert.DoesNotContain("root.log", onFiles);
        Assert.DoesNotContain("sub/root.log", onFiles);
        Assert.DoesNotContain("sub/drop.tmp", onFiles);
        Assert.DoesNotContain("sub/ignored/a.txt", onFiles);

        string Rel(FileInfo f) => Path.GetRelativePath(_tempRoot, f.FullName).Replace('\\', '/');
    }

    [Fact]
    public void LegacyConverter_转换旧模式并保持基本语义()
    {
        var converted = LegacyExcludePatternConverter.ToGitignore("node_modules; *.log; /bin/Debug/; #keep; !x; obj\\Release");
        var lines = converted.Split('\n');
        Assert.Equal(["node_modules", "*.log", "bin/Debug", "\\#keep", "\\!x", "obj/Release"], lines);

        var set = GitignoreRuleSet.Parse(converted);
        Assert.True(set.Match("src/node_modules/a.js", false).IsExcluded);
        Assert.True(set.Match("logs/app.log", false).IsExcluded);
        Assert.True(set.Match("bin/Debug/app.dll", false).IsExcluded);
        Assert.True(set.Match("obj/Release/a.dll", false).IsExcluded);
        Assert.False(set.Match("src/bin/Debug/app.dll", false).IsExcluded);
    }

    [Fact]
    public void Migration_旧规则幂等迁移并保留备份与回滚()
    {
        var dbPath = Path.Combine(_tempRoot, "migration.db");
        var factory = DbSetup.CreateFactory($"Data Source={dbPath}");
        DbSetup.Initialize(factory);

        var taskId = Guid.NewGuid().ToString();
        using (var db = factory.CreateConnection())
        {
            db.Open();
            using var insert = db.CreateCommand();
            insert.CommandText = @"
INSERT INTO backup_sync_task (Id, Name, Mode, SourcePath, TargetPath, Enabled, CronExpression, ExcludePatterns, ExcludeRulesVersion, CreateTime, UpdateTime)
VALUES (@Id, 'legacy', 2, '/src', '/dst', 1, '0 0 2 * * ?', 'node_modules; *.log', 0, '2026-01-01', '2026-01-01')";
            insert.Parameters.AddWithValue("@Id", taskId);
            insert.ExecuteNonQuery();
        }

        using (var db = factory.CreateConnection())
        {
            db.Open();
            Assert.Equal(1, BackupSyncExcludeMigration.Migrate(db));
            Assert.Equal(0, BackupSyncExcludeMigration.Migrate(db));

            using var cmd = db.CreateCommand();
            cmd.CommandText = "SELECT ExcludeRules, ExcludeRulesLegacy, ExcludeRulesVersion FROM backup_sync_task WHERE Id = @Id";
            cmd.Parameters.AddWithValue("@Id", taskId);
            using var reader = cmd.ExecuteReader();
            Assert.True(reader.Read());
            Assert.Equal("node_modules\n*.log", reader.GetString(0));
            Assert.Equal("node_modules; *.log", reader.GetString(1));
            Assert.Equal(1, reader.GetInt32(2));
        }

        using (var db = factory.CreateConnection())
        {
            db.Open();
            Assert.Equal(1, BackupSyncExcludeMigration.RollbackToLegacy(db));
            using var cmd = db.CreateCommand();
            cmd.CommandText = "SELECT ExcludeRules, ExcludeRulesVersion FROM backup_sync_task WHERE Id = @Id";
            cmd.Parameters.AddWithValue("@Id", taskId);
            using var reader = cmd.ExecuteReader();
            Assert.True(reader.Read());
            Assert.Equal("node_modules; *.log", reader.GetString(0));
            Assert.Equal(0, reader.GetInt32(1));
        }
    }

    [Fact]
    public void TixImport_解析样例文件并映射与警告()
    {
        var fixture = Path.Combine(AppContext.BaseDirectory, "Fixtures", "sample-goodsync.tix");
        var content = File.ReadAllText(fixture, Encoding.UTF8);
        var parsed = TixRuleCodec.Parse(content);
        Assert.Equal(2, parsed.Jobs.Count);
        Assert.Equal("项目公开同步示例", parsed.Jobs[0].Name);
        Assert.Equal("第二个任务", parsed.Jobs[1].Name);

        var job = parsed.Jobs[0];
        var rules = job.GitignoreRules.Split('\n');
        Assert.Contains("*.log", rules);
        Assert.Contains("*.nupkg", rules);
        Assert.Contains(".git", rules);
        Assert.Contains(".vs", rules);
        Assert.Contains("node_modules", rules);
        Assert.Contains("/C#/*/bin", rules);
        Assert.Contains("/C#/build", rules);
        Assert.Contains("/C#/【个人项目】/Web/log", rules);
        Assert.Contains("dist", rules);
        Assert.Contains(job.Warnings, w => w.Contains("size 100000"));

        var svc = new ExcludeRuleService();
        var preview = svc.Preview(content, "auto", "项目公开同步示例");
        Assert.True(preview.Success);
        Assert.Equal("tix", preview.SourceFormat);
        Assert.Equal(2, preview.Jobs.Count);
        Assert.Contains(preview.Warnings, w => w.Contains("size 100000"));

        var second = svc.Preview(content, "auto", "第二个任务");
        Assert.True(second.Success);
        Assert.Contains("!keep.txt", second.NormalizedRules);
        Assert.Contains("*.tmp", second.NormalizedRules);
        Assert.Contains(second.Warnings, w => w.Contains("包含列表"));

        var missing = svc.Preview(content, "tix", "不存在");
        Assert.False(missing.Success);
    }

    [Fact]
    public void TixExport_尽力导出并报告损失()
    {
        var rules = "node_modules/\n*.log\n/dist\n!dist/keep.txt\nbuild/**";
        var result = TixRuleCodec.Export(rules, "导出任务");
        Assert.Contains("name node_modules", result.Content);
        Assert.Contains("name *.log", result.Content);
        Assert.Contains("path /dist", result.Content);
        Assert.Contains("path /build/*", result.Content);
        Assert.Contains(result.Warnings, w => w.Contains("**"));
        Assert.Contains(result.Warnings, w => w.Contains("否定规则"));

        // 导出内容可再次被导入解析
        var parsed = TixRuleCodec.Parse(result.Content);
        Assert.Single(parsed.Jobs);
        Assert.Equal("导出任务", parsed.Jobs[0].Name);
        Assert.Contains("!/dist/keep.txt", parsed.Jobs[0].GitignoreRules);
    }

    [Fact]
    public void JsonImportExport_往返()
    {
        var svc = new ExcludeRuleService();
        var exported = svc.Export("node_modules/\n*.log", "json", null);
        Assert.True(exported.Success);
        Assert.Equal("application/json", JsonFormatProbe(exported.Content));
        var preview = svc.Preview(exported.Content, "auto", null);
        Assert.True(preview.Success);
        Assert.Equal("json", preview.SourceFormat);
        Assert.Equal("node_modules/\n*.log", preview.NormalizedRules);

        var arrayPreview = svc.Preview("[\"*.tmp\", \"bin/\"]", "json", null);
        Assert.True(arrayPreview.Success);
        Assert.Equal("*.tmp\nbin/", arrayPreview.NormalizedRules);
    }

    [Fact]
    public void Service_限制大小行数并测试路径()
    {
        var svc = new ExcludeRuleService();
        var tooLarge = new string('a', ExcludeRuleEngine.MaxRulesTextBytes + 10);
        Assert.False(svc.Preview(tooLarge, "gitignore", null).Success);
        var tooManyLines = string.Join('\n', Enumerable.Repeat("a", ExcludeRuleEngine.MaxRulesLines + 1));
        Assert.False(svc.Preview(tooManyLines, "gitignore", null).Success);

        var blocked = svc.TestPath(new TestExcludeRuleRequest { Rules = "*.log\n/dist", Path = "dist/app.exe" });
        Assert.True(blocked.Success);
        Assert.True(blocked.IsExcluded);
        Assert.Equal("/dist", blocked.MatchedRule);
        Assert.Equal("user", blocked.Source);

        var traversal = svc.TestPath(new TestExcludeRuleRequest { Rules = "*", Path = "../etc/passwd" });
        Assert.False(traversal.Success);

        var absolute = svc.TestPath(new TestExcludeRuleRequest { Rules = "*", Path = "/etc/passwd" });
        Assert.False(absolute.Success);

        var notExcluded = svc.TestPath(new TestExcludeRuleRequest { Rules = "*.log", Path = "src/main.cs" });
        Assert.True(notExcluded.Success);
        Assert.False(notExcluded.IsExcluded);
    }

    [Fact]
    public void Service_测试路径可读取目录内gitignore()
    {
        CreateFile(".gitignore", "*.tmp\n");
        CreateFile("sub/.gitignore", "!keep.tmp\n");
        CreateFile("sub/other.tmp", "x");
        var svc = new ExcludeRuleService();
        var tree = svc.TestPath(new TestExcludeRuleRequest
        {
            Rules = string.Empty,
            Path = "sub/keep.tmp",
            SourcePath = _tempRoot,
            IncludeTreeGitignores = true
        });
        Assert.True(tree.Success);
        Assert.False(tree.IsExcluded);
        var hit = svc.TestPath(new TestExcludeRuleRequest
        {
            Rules = string.Empty,
            Path = "sub/other.tmp",
            SourcePath = _tempRoot,
            IncludeTreeGitignores = true
        });
        Assert.True(hit.Success);
        Assert.True(hit.IsExcluded);
        Assert.Equal("tree", hit.Source);
    }

    private static string JsonFormatProbe(string json)
    {
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        return doc.RootElement.GetProperty("format").GetString() == "lwt-exclude-rules" ? "application/json" : "other";
    }

    private void CreateFile(string relative, string content)
    {
        var full = Path.Combine(_tempRoot, relative.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, content);
    }
}
