using System.Collections.Frozen;
using System.Reflection;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.RemoteHost.Routes;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace LinuxWebTool.UnitTests;

/// <summary>
/// 远程主机文件下载与短寿命资源票据 / 双密钥 JWT 轮换防回归单元测试。
/// </summary>
public sealed class RemoteHostDownloadAuthTests : IDisposable
{
    private sealed class DummyHostEnvironment(string contentRoot) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "LinuxWebTool.UnitTests";
        public string ContentRootPath { get; set; } = contentRoot;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private readonly string _tempDir;
    private readonly JwtIssuer _jwtIssuer;

    public RemoteHostDownloadAuthTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "lwt_jwt_test_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);

        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Jwt:Issuer"] = "LinuxWebToolTest",
            ["Jwt:Audience"] = "LinuxWebToolTest",
            ["Data:Directory"] = _tempDir
        }).Build();

        var env = new DummyHostEnvironment(_tempDir);
        var dataPaths = new DataPaths(config, env);
        _jwtIssuer = new JwtIssuer(config, dataPaths);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempDir))
            {
                Directory.Delete(_tempDir, recursive: true);
            }
        }
        catch { }
    }

    [Fact]
    public async Task JwtIssuer_DualKeyRotation_ValidatesBothPreviousAndCurrentTokens()
    {
        var (tokenBeforeRotate, _) = _jwtIssuer.Issue("admin_user", "stamp_1");
        Assert.False(string.IsNullOrWhiteSpace(tokenBeforeRotate));

        // 轮换签名密钥后，旧 token 在窗口期内仍通过 kid 匹配 previous 密钥验签，新 token 使用 current 密钥
        _jwtIssuer.RotateSigningKey();
        var (tokenAfterRotate, _) = _jwtIssuer.Issue("admin_user", "stamp_1");

        var validationParams = _jwtIssuer.BuildValidationParameters();
        var resOld = await JwtIssuer.TokenHandler.ValidateTokenAsync(tokenBeforeRotate, validationParams);
        var resNew = await JwtIssuer.TokenHandler.ValidateTokenAsync(tokenAfterRotate, validationParams);

        Assert.True(resOld.IsValid);
        Assert.True(resNew.IsValid);
        Assert.Equal("admin_user", resOld.ClaimsIdentity?.FindFirst("sub")?.Value);
        Assert.NotNull(resNew.ClaimsIdentity?.FindFirst("jti")?.Value);
    }

    [Fact]
    public void ResourceTicketService_SingleUseAndWindowed_EnforcesExactScopeAndSecurityStamp()
    {
        var service = new ResourceTicketService();
        var caller = new CallerIdentity(
            CallerKind.AdminSession,
            "admin",
            "admin",
            "stamp-a",
            "jti-1",
            null,
            true,
            FrozenSet<string>.Empty,
            ResourceBoundary.Unrestricted);

        // 1. SingleUse 票据仅允许精确路径 + scopeKey 消费一次，重放拒绝
        var single = service.Issue(caller, "/api/RemoteHosts/h1/Files/Download", "/var/log/app.log", windowed: false, ttlSeconds: 60);
        Assert.StartsWith("tkt_", single.Ticket);

        Assert.Null(service.ValidateAndConsume(single.Ticket, "/api/RemoteHosts/h1/Files/Download", "/etc/passwd", s => s == "stamp-a"));
        Assert.Null(service.ValidateAndConsume(single.Ticket, "/api/Files/Download", "/var/log/app.log", s => s == "stamp-a"));
        Assert.NotNull(service.ValidateAndConsume(single.Ticket, "/api/RemoteHosts/h1/Files/Download", "/var/log/app.log", s => s == "stamp-a"));
        Assert.Null(service.ValidateAndConsume(single.Ticket, "/api/RemoteHosts/h1/Files/Download", "/var/log/app.log", s => s == "stamp-a"));

        // 2. Windowed 票据允许窗口内多次访问，但 SecurityStamp 变更后立即作废
        var windowed = service.Issue(caller, "/api/Files/Hls/Stream", "sess123", windowed: true, ttlSeconds: 300);
        Assert.NotNull(service.ValidateAndConsume(windowed.Ticket, "/api/Files/Hls/Stream", "sess123", s => s == "stamp-a"));
        Assert.NotNull(service.ValidateAndConsume(windowed.Ticket, "/api/Files/Hls/Stream", "sess123", s => s == "stamp-a"));
        Assert.Null(service.ValidateAndConsume(windowed.Ticket, "/api/Files/Hls/Stream", "sess123", s => s == "stamp-b"));
    }

    [Fact]
    public void RemoteHostsController_HasAuthorizeAndDownloadAttribute()
    {
        var controllerType = typeof(RemoteHostsController);

        var hasClassAuthorize = controllerType.GetCustomAttribute<AuthorizeAttribute>(inherit: true) is not null;
        Assert.True(hasClassAuthorize, "RemoteHostsController 类必须声明 [Authorize] 特性以阻止未认证匿名访问");

        var downloadMethod = controllerType.GetMethod(nameof(RemoteHostsController.DownloadFile));
        Assert.NotNull(downloadMethod);

        var httpGetAttr = downloadMethod.GetCustomAttribute<HttpGetAttribute>();
        Assert.NotNull(httpGetAttr);
        Assert.Equal("{id}/Files/Download", httpGetAttr.Template);
    }
}
