using System.Text;
using LinuxWebTool.WebHost.Features.Files.Services.Chm;
using Microsoft.AspNetCore.Http.HttpResults;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.Files;

public sealed class ChmPreviewServiceTests : IDisposable
{
    private readonly string _tempFile;

    public ChmPreviewServiceTests()
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        _tempFile = Path.Combine(Path.GetTempPath(), $"lwt-chm-test-{Guid.NewGuid():N}.chm");
        File.WriteAllText(_tempFile, "mock-chm");
    }

    public void Dispose()
    {
        if (File.Exists(_tempFile))
        {
            File.Delete(_tempFile);
        }
    }

    [Fact]
    public async Task GetMetaAndTopic_ParsesHhc_DecodesGb18030_AndSanitizesHtml()
    {
        var gb18030 = Encoding.GetEncoding("gb18030");
        var hhc = """
            <ul>
              <li><object type="text/sitemap"><param name="Name" value="第一章"><param name="Local" value="docs\intro.htm"></object>
                <ul>
                  <li><object type="text/sitemap"><param name="Name" value="小节"><param name="Local" value="docs/sub.htm"></object></li>
                </ul>
              </li>
            </ul>
            """;
        var introHtml = """
            <html><head><title>中文标题</title><meta charset="gbk"></head>
            <body>
              <script>alert(1)</script>
              <p onclick="evil()">正文内容</p>
              <img src="../img/pic.png">
              <a href="sub.htm#s1">跳转</a>
              <a href="javascript:alert(2)">危险链接</a>
            </body></html>
            """;

        var mockSession = new FakeChmSession(new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
        {
            ["/toc.hhc"] = gb18030.GetBytes(hhc),
            ["/docs/intro.htm"] = gb18030.GetBytes(introHtml),
            ["/docs/sub.htm"] = Encoding.UTF8.GetBytes("<html><body><h1 id=\"s1\">Sub</h1></body></html>"),
            ["/img/pic.png"] = [0x89, 0x50, 0x4E, 0x47],
        });

        using var service = new ChmPreviewService(
            new FakeChmEngineAdapter(mockSession),
            new ChmEncodingStrategy(),
            new ChmHhcParser(),
            new ChmHtmlSanitizer());

        var metaResult = await service.GetMetaAsync(_tempFile, CancellationToken.None);
        var metaOk = Assert.IsType<Ok<ChmMetaResponse>>(metaResult);
        Assert.NotNull(metaOk.Value);
        Assert.Single(metaOk.Value.toc);
        Assert.Equal("第一章", metaOk.Value.toc[0].title);
        Assert.Single(metaOk.Value.toc[0].children);
        Assert.Equal("docs/intro.htm", metaOk.Value.defaultTopic);

        var topicResult = await service.GetTopicAsync(_tempFile, "docs/intro.htm", CancellationToken.None);
        var topicOk = Assert.IsType<Ok<ChmTopicResponse>>(topicResult);
        Assert.NotNull(topicOk.Value);
        Assert.Equal("中文标题", topicOk.Value.title);
        Assert.Contains("正文内容", topicOk.Value.html);
        Assert.DoesNotContain("<script>", topicOk.Value.html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("onclick=", topicOk.Value.html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("javascript:", topicOk.Value.html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("data-chm-asset=\"img/pic.png\"", topicOk.Value.html);
        Assert.Contains("data-chm-topic=\"docs/sub.htm\"", topicOk.Value.html);
        Assert.Contains("data-chm-hash=\"s1\"", topicOk.Value.html);
        Assert.Equal("docs/sub.htm", topicOk.Value.nextTopic);
    }

    [Fact]
    public async Task GetTopic_RejectsPathTraversal()
    {
        var mockSession = new FakeChmSession(new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
        {
            ["/index.htm"] = Encoding.UTF8.GetBytes("<html><body>ok</body></html>"),
        });

        using var service = new ChmPreviewService(
            new FakeChmEngineAdapter(mockSession),
            new ChmEncodingStrategy(),
            new ChmHhcParser(),
            new ChmHtmlSanitizer());

        var result = await service.GetTopicAsync(_tempFile, "../../etc/passwd", CancellationToken.None);
        Assert.IsType<NotFound<LinuxWebTool.WebHost.Shared.Routes.MessageResponse>>(result);
    }

    private sealed class FakeChmEngineAdapter(IChmArchiveSession session) : IChmEngineAdapter
    {
        public IChmArchiveSession Open(string filePath) => session;
    }

    private sealed class FakeChmSession(Dictionary<string, byte[]> files) : IChmArchiveSession
    {
        public IReadOnlyList<ChmEntryInfo> EnumerateEntries()
            => files.Select(kv => new ChmEntryInfo(kv.Key, kv.Value.LongLength)).ToList();

        public bool TryReadEntry(string internalPath, int maxBytes, out byte[] data, out bool exceededLimit)
        {
            exceededLimit = false;
            var key = internalPath.StartsWith('/') ? internalPath : "/" + internalPath;
            if (!files.TryGetValue(key, out var bytes))
            {
                data = [];
                return false;
            }

            if (bytes.Length > maxBytes)
            {
                data = [];
                exceededLimit = true;
                return false;
            }

            data = bytes;
            return true;
        }

        public void Dispose() { }
    }
}
