using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Files.Adapters;
using LinuxWebTool.WebHost.Features.Files.Factories;
using LinuxWebTool.WebHost.Features.Files.Routes;
using LinuxWebTool.WebHost.Features.Files.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

if (!OperatingSystem.IsLinux()) throw new PlatformNotSupportedException("Linux required");
var temp = Directory.CreateTempSubdirectory("file-search-");
try
{
    var root = temp.CreateSubdirectory("root").FullName;
    Directory.CreateDirectory(root + "/nested");
    File.WriteAllText(root + "/nested/Report_测试.txt", "");
    File.WriteAllText(root + "/.Report.txt", "");
    Directory.CreateSymbolicLink(root + "/loop", root);
    foreach (bool fts in new[] {false, true})
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
            { ["Data:Directory"] = Path.Combine(temp.FullName, "data" + fts) }).Build();
        var paths = new DataPaths(config, null!);
        if (!fts && args.Contains("--bench"))
        {
            using var db = new FileIndexStore(new FileSearchOptions(), paths);
            var state = new FileIndexStateRow("container","admin","/sample","/sample","container",0,"","ready",
                1,0,0,0,0,null,null,false,false);
            for (var i = 0; i < 1_000_000; i += 2000)
            {
                var batch = Enumerable.Range(i,2000).Select(n =>
                {
                    var name = $"{n * 2654435761L:x16}-report.pdf";
                    var dir = $"/sample/collection_{n/100:D6}";
                    return new CrawledEntry(name,dir,dir+"/"+name,false,1024,DateTime.UtcNow,false,".pdf",false);
                }).ToList();
                db.InsertBatch(state,batch,1);
                if (i+2000 is not (100_000 or 1_000_000)) continue;
                Console.WriteLine($"rows={i+2000} MiB={new FileInfo(db.DatabasePath).Length/1048576.0:F2}");
                foreach (var (mode,word) in new[] { ("prefix","00001a"),("exact",batch[0].Name),("contains","missing") })
                {
                    var spec = new FileIndexSearchSpec("container","admin","/sample",1,word,false,false,mode,false,50,0,false);
                    var warm = await db.QueryAsync(spec,default);
                    var sw = System.Diagnostics.Stopwatch.StartNew();
                    for (var trial = 0; trial < 5; trial++) await db.QueryAsync(spec,default);
                    Console.WriteLine($"{mode} rows={warm.Rows.Count} mean={sw.Elapsed.TotalMilliseconds/5:F2}ms");
                }
            }
            db.DeleteAll("container","admin","/sample");
        }
        var local = new ContainerFileSystemAdapter(paths, null!, null!, null!, null!, null!);
        using var coordinator = new FileIndexCoordinator(new FileSearchOptions { EnableFts5 = fts },
            paths, new FileSystemAdapterFactory(local, null!, null!), null!, NullLogger<FileIndexCoordinator>.Instance);
        var ctx = new DefaultHttpContext();
        async Task<FileSearchResponse> Search(string query)
        {
            ctx.Request.QueryString = new QueryString("?path=" + root + "&" + query);
            var result = await coordinator.SearchAsync(ctx, default);
            return (FileSearchResponse)((IValueHttpResult)result).Value!;
        }
        if ((await Search("q=Report")).Entries.Count != 1) throw new Exception("live");
        ctx.Items["CurrentApiKey"] = new LinuxWebTool.Infrastructure.Shared.Persistence.Entities.ApiKeyEntity
            { Id = "qa-smoke-search", AllowedPaths = root + "/nested" };
        var restricted = await coordinator.StatusAsync(ctx, "container", root, default);
        if (((IStatusCodeHttpResult)restricted).StatusCode != 403) throw new Exception("API key scope");
        ctx.Items.Remove("CurrentApiKey");
        foreach (var blocked in new[] { "/proc", root + "/loop", paths.Root })
        {
            var blockedResult = await coordinator.StatusAsync(ctx, "container", blocked, default);
            if (((IStatusCodeHttpResult)blockedResult).StatusCode != 403) throw new Exception("protected root");
        }
        var invalid = await coordinator.StatusAsync(ctx, "container", root + "/missing", default);
        if (((IStatusCodeHttpResult)invalid).StatusCode != 404) throw new Exception("missing root");
        var denied = await coordinator.EnsureAsync(ctx, new() { Path = "/" }, default);
        if (((IStatusCodeHttpResult)denied).StatusCode != 403) throw new Exception("root");
        await coordinator.EnsureAsync(ctx, new() { Path = root }, default);
        for (int i = 0; i < 100; i++)
        {
            var status = await coordinator.StatusAsync(ctx, "container", root, default);
            var info = ((FileIndexStatusResponse)((IValueHttpResult)status).Value!).Index;
            if (info.State == "ready") { Console.WriteLine($"ready {info.IndexedEntries} FTS={info.FtsEnabled}"); break; }
            if (info.State == "error" || i == 99) throw new Exception(info.Message ?? info.State);
            await Task.Delay(50);
        }
        foreach (var (query, count) in new[] {("q=report",1),("q=report&caseSensitive=true",0),
            ("q=Report&includeHidden=true",2),("q=Rep&match=prefix",1),("q=Report&match=exact",0),
            ("q=nested&mode=path",2),("q=测试",1),("q=loop",0),("q=_",1)})
        {
            var r = await Search(query);
            if (r.Source != "index" || r.Entries.Count != count) throw new Exception($"{query} {r.Source} {r.Entries.Count} {r.Index}");
        }
        var changed = root + "/nested/Added.txt";
        File.WriteAllText(changed, "");
        coordinator.NotifyWrites("container", changed);
        var updated = await Search("q=Added");
        if (updated.Entries.Count != 1) throw new Exception("write invalidation");
        for (var i = 0; updated.Source != "index" && i < 60; i++)
        {
            await Task.Delay(50);
            updated = await Search("q=Added");
        }
        if (updated.Source != "index" || updated.Entries.Count != 1) throw new Exception("refresh");
        if (!fts && (updated.Index.IndexedEntries != 4 || updated.Index.ScannedEntries > 2)) throw new Exception("incremental refresh");
        File.Delete(changed);
        await coordinator.DeleteAsync(ctx, "container", root, default);
        if ((await Search("q=Report")).Source != "live") throw new Exception("clear");
    }
}
finally { temp.Delete(true); }
Console.WriteLine("File search smoke passed");
