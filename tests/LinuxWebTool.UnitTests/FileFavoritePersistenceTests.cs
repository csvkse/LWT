using System.Text.Json;
using LinuxWebTool.WebHost.Features.Files.Routes;
using LinuxWebTool.WebHost.Features.Files.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class FileFavoritePersistenceTests
{
    private sealed class DummyHostEnvironment(string contentRoot) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "LinuxWebTool.UnitTests";
        public string ContentRootPath { get; set; } = contentRoot;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class TempStore : IDisposable
    {
        public TempStore()
        {
            Root = Path.Combine(Path.GetTempPath(), "lwt_fav_test_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Root);
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { ["Data:Directory"] = Root })
                .Build();
            Paths = new DataPaths(config, new DummyHostEnvironment(Root));
            Store = new FileFavoriteStore(Paths, NullLogger<FileFavoriteStore>.Instance);
        }

        public string Root { get; }
        public DataPaths Paths { get; }
        public FileFavoriteStore Store { get; }

        public void Dispose()
        {
            try
            {
                if (Directory.Exists(Root)) Directory.Delete(Root, true);
            }
            catch
            {
                // 测试清理失败不影响断言。
            }
        }
    }

    [Fact]
    public void Sanitize_NormalizesPathsDeduplicatesAndCapsAtFifty()
    {
        var items = new List<FileFavoriteItem?>
        {
            new() { Path = "  /var///log/ ", Alias = "  日志  " },
            new() { Path = "/var/log", Alias = "重复" },
            new() { Path = "\\etc\\nginx\\", Alias = "" },
            new() { Path = "/", Alias = "" },
            new() { Path = "C:\\", Alias = "" },
            new() { Path = "", Alias = "空" },
            null,
        };
        for (var i = 0; i < 60; i++)
        {
            items.Add(new FileFavoriteItem { Path = $"/dir/{i}", Alias = $"d{i}" });
        }

        var cleaned = FileFavoriteStore.Sanitize(items);
        Assert.Equal(FileFavoriteStore.MaxFavorites, cleaned.Count);
        Assert.Equal("/var/log", cleaned[0].Path);
        Assert.Equal("日志", cleaned[0].Alias);
        Assert.Equal("/etc/nginx", cleaned[1].Path);
        Assert.Equal("nginx", cleaned[1].Alias);
        Assert.Equal("/", cleaned[2].Path);
        Assert.Equal("/", cleaned[2].Alias);
        Assert.Equal("C:/", cleaned[3].Path);
        Assert.Equal("C:/", cleaned[3].Alias);
        Assert.Equal("/dir/45", cleaned[49].Path);
    }

    [Fact]
    public void NormalizePath_MatchesFrontendSemantics()
    {
        Assert.Equal("/var/log", FileFavoriteStore.NormalizePath("/var/log/"));
        Assert.Equal("/var/log", FileFavoriteStore.NormalizePath("  /var///log// "));
        Assert.Equal("/etc/nginx", FileFavoriteStore.NormalizePath("\\etc\\nginx\\"));
        Assert.Equal("/", FileFavoriteStore.NormalizePath("/"));
        Assert.Equal("C:/Users/admin", FileFavoriteStore.NormalizePath("C:\\Users\\admin\\"));
        Assert.Equal("C:/", FileFavoriteStore.NormalizePath("C:/"));
        Assert.Equal("", FileFavoriteStore.NormalizePath(""));
        Assert.Equal("", FileFavoriteStore.NormalizePath(null));
    }

    [Fact]
    public async Task SaveAsync_PersistsCamelCaseJsonAtomicallyAndSurvivesReload()
    {
        using var env = new TempStore();
        var saved = await env.Store.SaveAsync(
        [
            new FileFavoriteItem { Path = "/data/", Alias = " 数据 " },
            new FileFavoriteItem { Path = "/logs", Alias = "" },
        ]);

        Assert.Equal(2, saved.Count);
        Assert.Equal("/data", saved[0].Path);
        Assert.Equal("数据", saved[0].Alias);
        Assert.Equal("logs", saved[1].Alias);
        Assert.Equal(env.Paths.PathFor("file-favorites.json"), env.Store.FilePath);
        Assert.True(File.Exists(env.Store.FilePath));
        Assert.Empty(Directory.GetFiles(env.Root, "*.tmp"));

        var raw = await File.ReadAllTextAsync(env.Store.FilePath);
        using (var doc = JsonDocument.Parse(raw))
        {
            Assert.Equal(1, doc.RootElement.GetProperty("version").GetInt32());
            var first = doc.RootElement.GetProperty("favorites")[0];
            Assert.Equal("/data", first.GetProperty("path").GetString());
            Assert.Equal("数据", first.GetProperty("alias").GetString());
        }

        var reloaded = new FileFavoriteStore(env.Paths, NullLogger<FileFavoriteStore>.Instance);
        var loaded = await reloaded.GetAllAsync();
        Assert.Equal(2, loaded.Count);
        Assert.Equal("/data", loaded[0].Path);
        Assert.Equal("logs", loaded[1].Alias);
    }

    [Fact]
    public async Task GetAllAsync_CorruptFileFallsBackToEmpty()
    {
        using var env = new TempStore();
        await File.WriteAllTextAsync(env.Store.FilePath, "{broken json");
        var loaded = await env.Store.GetAllAsync();
        Assert.Empty(loaded);
    }

    [Fact]
    public async Task SaveAsync_ConcurrentWritesRemainSerializedAndValid()
    {
        using var env = new TempStore();
        var tasks = Enumerable.Range(0, 24).Select(i =>
            env.Store.SaveAsync([new FileFavoriteItem { Path = $"/concurrent/{i}", Alias = $"c{i}" }]));
        await Task.WhenAll(tasks);

        var loaded = await env.Store.GetAllAsync();
        Assert.Single(loaded);
        Assert.StartsWith("/concurrent/", loaded[0].Path);
        Assert.Empty(Directory.GetFiles(env.Root, "*.tmp"));
    }

    [Fact]
    public async Task Controller_GetAndSaveFavorites_RoundTripAndValidate()
    {
        using var env = new TempStore();
        var controller = new FilesController(null!, env.Store) { HttpContext = new DefaultHttpContext() };

        var bad = await controller.SaveFavorites(new SaveFileFavoritesRequest { Favorites = null });
        Assert.Equal(400, Assert.IsAssignableFrom<IStatusCodeHttpResult>(bad).StatusCode);

        var savedResult = await controller.SaveFavorites(new SaveFileFavoritesRequest
        {
            Favorites = [new FileFavoriteItem { Path = "/srv/app/", Alias = "应用" }],
        });
        var saved = Assert.IsAssignableFrom<IValueHttpResult>(savedResult).Value as FileFavoritesResponse;
        Assert.NotNull(saved);
        Assert.Single(saved!.Favorites);
        Assert.Equal("/srv/app", saved.Favorites[0].Path);
        Assert.Equal(FileFavoriteStore.MaxFavorites, saved.MaxFavorites);

        var loadedResult = await controller.GetFavorites();
        var loaded = Assert.IsAssignableFrom<IValueHttpResult>(loadedResult).Value as FileFavoritesResponse;
        Assert.NotNull(loaded);
        Assert.Equal("/srv/app", loaded!.Favorites[0].Path);
        Assert.Equal("应用", loaded.Favorites[0].Alias);
    }

    [Fact]
    public async Task SaveAsync_PreservesAndSanitizesOptionalGroup_BackwardCompatible()
    {
        using var env = new TempStore();
        // 旧版 JSON（无 group 字段）仍可正常反序列化为空分组
        await File.WriteAllTextAsync(env.Store.FilePath, "{\"version\":1,\"favorites\":[{\"path\":\"/legacy\",\"alias\":\"legacy\"}]}");
        var legacy = await env.Store.GetAllAsync();
        Assert.Single(legacy);
        Assert.Equal(string.Empty, legacy[0].Group);

        var longGroup = new string('G', FileFavoriteStore.MaxGroupLength + 20);
        var saved = await env.Store.SaveAsync([
            new FileFavoriteItem { Path = "/works/a", Alias = "A", Group = "  项目   代码  " },
            new FileFavoriteItem { Path = "/works/b", Alias = "B", Group = longGroup },
            new FileFavoriteItem { Path = "/works/c", Alias = "C", Group = "   " },
        ]);

        Assert.Equal("项目 代码", saved[0].Group);
        Assert.Equal(FileFavoriteStore.MaxGroupLength, saved[1].Group.Length);
        Assert.Equal(string.Empty, saved[2].Group);

        var reloaded = await env.Store.GetAllAsync();
        Assert.Equal("项目 代码", reloaded[0].Group);
        Assert.Equal(FileFavoriteStore.MaxGroupLength, reloaded[1].Group.Length);
        Assert.Equal(string.Empty, reloaded[2].Group);
    }
}
