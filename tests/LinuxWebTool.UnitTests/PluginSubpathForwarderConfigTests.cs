using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class PluginSubpathForwarderConfigTests
{
    [Fact]
    public void ResolveRequestConfig_DefaultAndNull_DisableBuffering()
    {
        var nullCfg = PluginSubpathForwarder.ResolveRequestConfig(null);
        Assert.False(nullCfg.AllowResponseBuffering);

        var defaultCfg = PluginSubpathForwarder.ResolveRequestConfig(new IngressTransportConfig { BufferPolicy = "default" });
        Assert.False(defaultCfg.AllowResponseBuffering);
    }

    [Fact]
    public void ResolveRequestConfig_Unbuffered_Sets600sActivityTimeout()
    {
        var cfg = PluginSubpathForwarder.ResolveRequestConfig(new IngressTransportConfig { BufferPolicy = "unbuffered" });
        Assert.False(cfg.AllowResponseBuffering);
        Assert.Equal(TimeSpan.FromSeconds(600), cfg.ActivityTimeout);
    }

    [Fact]
    public void ResolveRequestConfig_ExplicitTimeout_IsClamped()
    {
        var low = PluginSubpathForwarder.ResolveRequestConfig(new IngressTransportConfig { ActivityTimeoutSeconds = 2 });
        Assert.Equal(TimeSpan.FromSeconds(10), low.ActivityTimeout);

        var high = PluginSubpathForwarder.ResolveRequestConfig(new IngressTransportConfig { ActivityTimeoutSeconds = 9999 });
        Assert.Equal(TimeSpan.FromSeconds(3600), high.ActivityTimeout);

        var exact = PluginSubpathForwarder.ResolveRequestConfig(new IngressTransportConfig { BufferPolicy = "unbuffered", ActivityTimeoutSeconds = 1800 });
        Assert.Equal(TimeSpan.FromSeconds(1800), exact.ActivityTimeout);
    }
}
