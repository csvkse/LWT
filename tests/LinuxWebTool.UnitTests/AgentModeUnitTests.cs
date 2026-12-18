using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class AgentModeUnitTests
{
    [Fact]
    public void AgentMode_Options_ParsesModeTokenDiscoveryCidrsAndPlugins()
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Deployment:Mode"] = "Agent",
            ["Agent:Token"] = " configured-token ",
            ["Discovery:Enabled"] = "false",
            ["Discovery:Port"] = "6100",
            ["Agent:AllowedCidrs"] = "127.0.0.1, 10.0.0.0/8",
            ["Agent:EnablePlugins"] = "1",
        }).Build();

        var options = AgentNodeOptions.FromConfiguration(configuration);

        Assert.True(options.IsAgentMode);
        Assert.Equal("agent", options.ModeName);
        Assert.Equal("configured-token", options.ConfiguredToken);
        Assert.False(options.DiscoveryEnabled);
        Assert.Equal(6100, options.DiscoveryPort);
        Assert.Equal(new[] { "127.0.0.1", "10.0.0.0/8" }, options.AllowedCidrs);
        Assert.True(options.EnablePlugins);
    }

    [Fact]
    public void AgentMode_Options_DefaultsToFullWithDiscoveryEnabled()
    {
        var configuration = new ConfigurationBuilder().Build();
        var options = AgentNodeOptions.FromConfiguration(configuration);

        Assert.Equal(DeploymentMode.Full, options.Mode);
        Assert.False(options.IsAgentMode);
        Assert.True(options.DiscoveryEnabled);
        Assert.Equal(AgentNodeOptions.DefaultDiscoveryPort, options.DiscoveryPort);
        Assert.Empty(options.AllowedCidrs);
        Assert.False(options.EnablePlugins);
    }

    [Fact]
    public void AgentMode_CidrMatcher_MatchesIpAndCidrAndNormalizesMappedAddresses()
    {
        var entries = new[] { "10.0.0.0/8", "192.168.1.10", "2001:db8::/32" };

        Assert.True(CidrMatcher.IsAllowed(entries, IPAddress.Parse("10.12.34.56")));
        Assert.True(CidrMatcher.IsAllowed(entries, IPAddress.Parse("192.168.1.10")));
        Assert.False(CidrMatcher.IsAllowed(entries, IPAddress.Parse("192.168.1.11")));
        Assert.True(CidrMatcher.IsAllowed(entries, IPAddress.Parse("2001:db8::1")));
        Assert.False(CidrMatcher.IsAllowed(entries, IPAddress.Parse("2001:db9::1")));
        Assert.True(CidrMatcher.IsAllowed(new[] { "10.0.0.0/8" }, IPAddress.Parse("::ffff:10.1.2.3")));
        Assert.False(CidrMatcher.IsAllowed(entries, null));
        Assert.True(CidrMatcher.IsAllowed(Array.Empty<string>(), IPAddress.Parse("203.0.113.9")));
    }

    [Fact]
    public void AgentMode_Identity_AgentGeneratesTokenHashOnlyAndLogsPlaintextOnce()
    {
        var tempRoot = CreateTempRoot();
        try
        {
            var options = new AgentNodeOptions
            {
                Mode = DeploymentMode.Agent,
                DiscoveryEnabled = false,
            };
            var logger = new CapturingLogger<AgentNodeIdentity>();

            var identity = new AgentNodeIdentity(options, CreateDataPaths(tempRoot), logger);

            Assert.True(identity.AgentInvokeEnabled);
            Assert.True(File.Exists(Path.Combine(tempRoot, "node-id.txt")));
            Assert.True(File.Exists(Path.Combine(tempRoot, "agent-token.sha256")));

            var storedHash = File.ReadAllText(Path.Combine(tempRoot, "agent-token.sha256")).Trim();
            Assert.Equal(64, storedHash.Length);

            var logged = string.Join("\n", logger.Messages);
            var match = Regex.Match(logged, "[0-9a-f]{64}");
            Assert.True(match.Success, "首次启动应把自动生成的令牌明文打印到启动日志");
            var plaintextToken = match.Value;
            Assert.NotEqual(storedHash, plaintextToken);
            Assert.True(identity.ValidateToken(plaintextToken));
            Assert.False(identity.ValidateToken("wrong-token"));
            Assert.Equal(16, identity.NodeId.Length);
        }
        finally
        {
            TryDelete(tempRoot);
        }
    }

    [Fact]
    public void AgentMode_Identity_ConfiguredTokenAndExistingFileAreValidated()
    {
        var tempRoot = CreateTempRoot();
        try
        {
            var configured = new AgentNodeIdentity(
                new AgentNodeOptions { Mode = DeploymentMode.Agent, ConfiguredToken = "agent-secret-token", DiscoveryEnabled = false },
                CreateDataPaths(tempRoot),
                new CapturingLogger<AgentNodeIdentity>());

            Assert.True(configured.AgentInvokeEnabled);
            Assert.True(configured.ValidateToken("agent-secret-token"));
            Assert.False(configured.ValidateToken("agent-secret-token-wrong"));
            Assert.False(configured.ValidateToken(null));

            var fullOptions = new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false };
            var disabled = new AgentNodeIdentity(fullOptions, CreateDataPaths(tempRoot), new CapturingLogger<AgentNodeIdentity>());
            Assert.False(disabled.AgentInvokeEnabled);

            var tokenFile = Path.Combine(tempRoot, "agent-token.sha256");
            var existingHash = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes("preexisting-token")));
            File.WriteAllText(tokenFile, existingHash);
            var enabledByFile = new AgentNodeIdentity(fullOptions, CreateDataPaths(tempRoot), new CapturingLogger<AgentNodeIdentity>());
            Assert.True(enabledByFile.AgentInvokeEnabled);
            Assert.True(enabledByFile.ValidateToken("preexisting-token"));
        }
        finally
        {
            TryDelete(tempRoot);
        }
    }

    [Fact]
    public void AgentMode_LanDiscovery_RepliesOnlyToValidProbeWithNonSensitiveFingerprint()
    {
        var tempRoot = CreateTempRoot();
        try
        {
            var options = new AgentNodeOptions
            {
                Mode = DeploymentMode.Agent,
                DiscoveryEnabled = true,
                DiscoveryPort = 5279,
                ConfiguredToken = "agent-secret-token",
            };
            var identity = new AgentNodeIdentity(options, CreateDataPaths(tempRoot), new CapturingLogger<AgentNodeIdentity>());
            var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Urls"] = "http://0.0.0.0:6123",
            }).Build();
            var service = new LanDiscoveryResponderService(
                options,
                identity,
                configuration,
                new CapturingLogger<LanDiscoveryResponderService>(),
                server: null);

            var probe = Encoding.UTF8.GetBytes("{\"magic\":\"LWT_DISCOVER_V1\",\"nonce\":\"n-123\"}");
            var reply = service.TryCreateReply(probe);
            Assert.NotNull(reply);

            using var doc = JsonDocument.Parse(reply!);
            var root = doc.RootElement;
            Assert.Equal("n-123", root.GetProperty("nonce").GetString());
            Assert.Equal(identity.NodeId, root.GetProperty("nodeId").GetString());
            Assert.Equal(identity.Hostname, root.GetProperty("hostname").GetString());
            Assert.Equal(6123, root.GetProperty("httpPort").GetInt32());
            Assert.Equal("agent", root.GetProperty("mode").GetString());
            Assert.Equal(identity.Version, root.GetProperty("version").GetString());
            Assert.Equal(identity.OsArch, root.GetProperty("osArch").GetString());
            Assert.Equal(7, root.EnumerateObject().Count());

            Assert.Null(service.TryCreateReply(Encoding.UTF8.GetBytes("{\"magic\":\"WRONG\",\"nonce\":\"n\"}")));
            Assert.Null(service.TryCreateReply(Encoding.UTF8.GetBytes("not-json")));
            Assert.Null(service.TryCreateReply(Array.Empty<byte>()));
        }
        finally
        {
            TryDelete(tempRoot);
        }
    }

    [Fact]
    public void AgentMode_Identity_FullModeRotateAndRevokeTokenUpdatesStateImmediately()
    {
        var tempRoot = CreateTempRoot();
        try
        {
            var options = new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false };
            var logger = new CapturingLogger<AgentNodeIdentity>();
            var identity = new AgentNodeIdentity(options, CreateDataPaths(tempRoot), logger);

            Assert.False(identity.AgentInvokeEnabled);
            Assert.Equal(AgentNodeIdentity.TokenSourceNone, identity.TokenSource);
            Assert.False(identity.IsTokenLockedByEnv);

            var first = identity.RotateToken();
            Assert.True(first.Succeeded);
            Assert.NotNull(first.Token);
            Assert.Equal(64, first.Token!.Length);
            Assert.Equal(AgentNodeIdentity.TokenSourceFile, identity.TokenSource);
            Assert.True(identity.AgentInvokeEnabled);
            Assert.True(identity.ValidateToken(first.Token));
            Assert.False(identity.ValidateToken("wrong-token"));

            var tokenFile = Path.Combine(tempRoot, "agent-token.sha256");
            Assert.True(File.Exists(tokenFile));
            var storedHash = File.ReadAllText(tokenFile).Trim();
            var expectedHash = Convert.ToHexStringLower(
                System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(first.Token)));
            Assert.Equal(expectedHash, storedHash);
            Assert.NotEqual(first.Token, storedHash);
            Assert.DoesNotContain(first.Token, string.Join("\n", logger.Messages));
            Assert.DoesNotContain(first.Token, File.ReadAllText(tokenFile));

            var second = identity.RotateToken();
            Assert.True(second.Succeeded);
            Assert.NotNull(second.Token);
            Assert.NotEqual(first.Token, second.Token);
            Assert.True(identity.ValidateToken(second.Token!));
            Assert.False(identity.ValidateToken(first.Token));

            var revoked = identity.RevokeToken();
            Assert.True(revoked.Succeeded);
            Assert.False(identity.AgentInvokeEnabled);
            Assert.Equal(AgentNodeIdentity.TokenSourceNone, identity.TokenSource);
            Assert.False(identity.ValidateToken(second.Token));
            Assert.False(File.Exists(tokenFile));

            // 撤销后重启 full 模式应保持无令牌状态，不自动生成。
            var restarted = new AgentNodeIdentity(options, CreateDataPaths(tempRoot), new CapturingLogger<AgentNodeIdentity>());
            Assert.False(restarted.AgentInvokeEnabled);
            Assert.Equal(AgentNodeIdentity.TokenSourceNone, restarted.TokenSource);
        }
        finally
        {
            TryDelete(tempRoot);
        }
    }

    [Fact]
    public void AgentMode_Identity_EnvLockedTokenCannotRotateOrRevoke()
    {
        var tempRoot = CreateTempRoot();
        try
        {
            var options = new AgentNodeOptions
            {
                Mode = DeploymentMode.Full,
                DiscoveryEnabled = false,
                ConfiguredToken = "env-locked-secret",
            };
            var identity = new AgentNodeIdentity(options, CreateDataPaths(tempRoot), new CapturingLogger<AgentNodeIdentity>());

            Assert.True(identity.IsTokenLockedByEnv);
            Assert.Equal(AgentNodeIdentity.TokenSourceEnv, identity.TokenSource);
            Assert.True(identity.AgentInvokeEnabled);
            Assert.True(identity.ValidateToken("env-locked-secret"));

            var rotate = identity.RotateToken();
            Assert.False(rotate.Succeeded);
            Assert.Null(rotate.Token);
            Assert.False(string.IsNullOrWhiteSpace(rotate.Error));
            Assert.True(identity.ValidateToken("env-locked-secret"));

            var revoke = identity.RevokeToken();
            Assert.False(revoke.Succeeded);
            Assert.False(string.IsNullOrWhiteSpace(revoke.Error));
            Assert.True(identity.AgentInvokeEnabled);
            Assert.True(identity.ValidateToken("env-locked-secret"));
            Assert.Equal(AgentNodeIdentity.TokenSourceEnv, identity.TokenSource);
            Assert.False(File.Exists(Path.Combine(tempRoot, "agent-token.sha256")));
        }
        finally
        {
            TryDelete(tempRoot);
        }
    }

    private static DataPaths CreateDataPaths(string root)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Data:Directory"] = root,
        }).Build();
        return new DataPaths(configuration, new TestHostEnvironment { ContentRootPath = root });
    }

    private static string CreateTempRoot()
    {
        var root = Path.Combine(Path.GetTempPath(), "lwt-agent-unit", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        return root;
    }

    private static void TryDelete(string root)
    {
        try { Directory.Delete(root, recursive: true); } catch { }
    }

    private sealed class TestHostEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "LinuxWebTool.UnitTests";
        public string ContentRootPath { get; set; } = string.Empty;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public List<string> Messages { get; } = new();

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            Messages.Add(formatter(state, exception));
        }
    }
}
