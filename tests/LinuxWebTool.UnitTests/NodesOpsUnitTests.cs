using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class NodesOpsUnitTests
{
    [Fact]
    public void NodesOps_Identity_ModeHotSwitchPersistsAndReloads()
    {
        var root = CreateTempRoot();
        try
        {
            var options = new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false };
            var identity = new AgentNodeIdentity(options, CreateDataPaths(root), NullLogger<AgentNodeIdentity>.Instance);

            Assert.False(identity.IsAgentMode);
            Assert.Equal("full", identity.Mode);
            Assert.False(identity.IsModeLockedByEnv);

            Assert.True(identity.SetMode(DeploymentMode.Agent));
            Assert.True(identity.IsAgentMode);
            Assert.Equal("agent", identity.Mode);
            Assert.Equal(DeploymentMode.Agent, options.Mode);
            Assert.Equal("agent", File.ReadAllText(Path.Combine(root, "deploy-mode.txt")).Trim());

            var reloadedOptions = new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false };
            var reloaded = new AgentNodeIdentity(reloadedOptions, CreateDataPaths(root), NullLogger<AgentNodeIdentity>.Instance);
            Assert.True(reloaded.IsAgentMode);
            Assert.Equal("agent", reloaded.CreateSelfAgentConfig().Mode);
            Assert.False(reloaded.CreateSelfAgentConfig().IsModeLockedByEnv);

            Assert.True(reloaded.SetMode(DeploymentMode.Full));
            Assert.False(reloaded.IsAgentMode);
            Assert.Equal("full", File.ReadAllText(Path.Combine(root, "deploy-mode.txt")).Trim());
        }
        finally
        {
            TryDelete(root);
        }
    }

    [Fact]
    public void NodesOps_Identity_TwoPhaseRotationKeepsOldValidUntilCommitThenInvalidates()
    {
        var root = CreateTempRoot();
        try
        {
            var options = new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false };
            var identity = new AgentNodeIdentity(options, CreateDataPaths(root), NullLogger<AgentNodeIdentity>.Instance);

            var first = identity.RotateToken();
            Assert.True(first.Succeeded);
            var oldToken = first.Token!;

            var begin = identity.BeginTokenRotation();
            Assert.True(begin.Succeeded);
            Assert.NotNull(begin.Token);
            Assert.NotNull(begin.ExpiresAtUtc);
            Assert.Equal(64, begin.Token!.Length);
            var newToken = begin.Token;

            Assert.True(identity.ValidateToken(oldToken));
            Assert.True(identity.ValidateToken(newToken));

            // 错误令牌提交失败且不破坏待定令牌与旧令牌。
            var wrongCommit = identity.CommitTokenRotation("not-the-pending-token");
            Assert.False(wrongCommit.Succeeded);
            Assert.True(identity.ValidateToken(oldToken));
            Assert.True(identity.ValidateToken(newToken));

            var commit = identity.CommitTokenRotation(newToken);
            Assert.True(commit.Succeeded);
            Assert.False(identity.ValidateToken(oldToken));
            Assert.True(identity.ValidateToken(newToken));

            var expectedHash = Convert.ToHexStringLower(
                System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(newToken)));
            Assert.Equal(expectedHash, File.ReadAllText(Path.Combine(root, "agent-token.sha256")).Trim());

            // 已提交后不能重复提交。
            var duplicate = identity.CommitTokenRotation(newToken);
            Assert.False(duplicate.Succeeded);
        }
        finally
        {
            TryDelete(root);
        }
    }

    [Fact]
    public void NodesOps_Identity_PendingRotationExpiresAfterGracePeriod()
    {
        var root = CreateTempRoot();
        try
        {
            var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
            var options = new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false };
            var identity = new AgentNodeIdentity(options, CreateDataPaths(root), NullLogger<AgentNodeIdentity>.Instance, time);
            var old = identity.RotateToken();
            var begin = identity.BeginTokenRotation();
            Assert.True(begin.Succeeded);
            Assert.True(identity.ValidateToken(begin.Token));

            time.Advance(TimeSpan.FromSeconds(61));

            Assert.False(identity.ValidateToken(begin.Token));
            var commit = identity.CommitTokenRotation(begin.Token);
            Assert.False(commit.Succeeded);
            Assert.True(identity.ValidateToken(old.Token));
        }
        finally
        {
            TryDelete(root);
        }
    }

    [Fact]
    public void NodesOps_Identity_MaintenancePausedPersistsAndReloads()
    {
        var root = CreateTempRoot();
        try
        {
            var options = new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false };
            var identity = new AgentNodeIdentity(options, CreateDataPaths(root), NullLogger<AgentNodeIdentity>.Instance);
            Assert.False(identity.MaintenancePaused);
            Assert.False(identity.CreatePingResponse().MaintenancePaused);
            Assert.False(identity.CreateSelfAgentConfig().MaintenancePaused);

            var paused = identity.SetMaintenancePaused(true);
            Assert.True(paused.Succeeded);
            Assert.True(identity.MaintenancePaused);
            Assert.True(identity.CreatePingResponse().MaintenancePaused);
            Assert.True(identity.CreateSelfAgentConfig().MaintenancePaused);
            Assert.Equal("true", File.ReadAllText(Path.Combine(root, "node-maintenance.txt")).Trim());

            var reloaded = new AgentNodeIdentity(options, CreateDataPaths(root), NullLogger<AgentNodeIdentity>.Instance);
            Assert.True(reloaded.MaintenancePaused);

            var resumed = reloaded.SetMaintenancePaused(false);
            Assert.True(resumed.Succeeded);
            Assert.False(reloaded.MaintenancePaused);
            Assert.Equal("false", File.ReadAllText(Path.Combine(root, "node-maintenance.txt")).Trim());
        }
        finally
        {
            TryDelete(root);
        }
    }

    [Fact]
    public void NodesOps_ConfirmToken_IsOneTimeBoundAndExpires()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var service = new NodeOpsConfirmService(time, TimeSpan.FromMinutes(3));

        var prepared = service.Prepare("node-1", "rotate-token", "L2", "summary", new[] { "warn" }, null);
        Assert.Equal("L2", prepared.RiskLevel);
        Assert.Single(prepared.Warnings);

        var wrongNode = service.ValidateAndConsume(prepared.ConfirmToken, "node-2", "rotate-token", "L2");
        Assert.False(wrongNode.Success);
        // 一次性令牌：任意提交尝试后即失效，禁止重放。
        var replay = service.ValidateAndConsume(prepared.ConfirmToken, "node-1", "rotate-token", "L2");
        Assert.False(replay.Success);

        var second = service.Prepare("node-1", "restart", "L2", "summary", Array.Empty<string>(), null);
        var wrongAction = service.ValidateAndConsume(second.ConfirmToken, "node-1", "rotate-token", "L2");
        Assert.False(wrongAction.Success);

        var third = service.Prepare("node-1", "rollback", "L3", "summary", Array.Empty<string>(), "节点 A");
        Assert.Equal("L3", third.RiskLevel);
        Assert.Equal("节点 A", third.RequireTypedTarget);
        var ok = service.ValidateAndConsume(third.ConfirmToken, "node-1", "rollback", "L3");
        Assert.True(ok.Success);

        var expiring = service.Prepare("node-1", "restart", "L2", "summary", Array.Empty<string>(), null);
        time.Advance(TimeSpan.FromMinutes(3) + TimeSpan.FromSeconds(1));
        var expired = service.ValidateAndConsume(expiring.ConfirmToken, "node-1", "restart", "L2");
        Assert.False(expired.Success);
        Assert.Contains("过期", expired.Error);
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
        var root = Path.Combine(Path.GetTempPath(), "lwt-nodes-ops-unit", Guid.NewGuid().ToString("N"));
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

    private sealed class FakeTimeProvider(DateTimeOffset start) : TimeProvider
    {
        private DateTimeOffset _now = start;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan delta) => _now += delta;
    }
}
