using LinuxWebTool.WebHost.Features.Files.Services;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class HlsProxyPlaylistTests
{
    [Theory]
    [InlineData("segments/init.mp4")]
    [InlineData("init.mp4")]
    public void MapAndMediaUseSameSessionAndEscapedTicket(string init)
    {
        var input = $"#EXTM3U\n#EXT-X-MAP:URI=\"{init}\",BYTERANGE=\"100@0\"\nsegments/seg_00001.m4s\n";
        var output = VideoHlsStreamService.RewritePlaylist(input, "abc", "a+b");
        Assert.Contains("#EXT-X-MAP:URI=\"/api/Files/Hls/Stream?session=abc&file=init.mp4&ticket=a%2Bb\",BYTERANGE=\"100@0\"", output);
        Assert.Contains("/api/Files/Hls/Stream?session=abc&file=seg_00001.m4s&ticket=a%2Bb", output);
    }
}
