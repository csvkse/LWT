using LinuxWebTool.WebHost;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

/// <summary>
/// ARCH-DI-VALIDATE：构建宿主容器时强制开启 ValidateOnBuild 与 ValidateScopes，
/// 在测试期秒级拦截 DI 循环依赖、缺失注册与 Scoped-in-Singleton 生命周期误用。
/// </summary>
public sealed class DiValidationTests
{
    [Fact]
    public async Task HostServiceProvider_ValidateOnBuild_And_ValidateScopes_Pass()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"lwt-di-validate-{Guid.NewGuid():N}");
        try
        {
            var builder = WebApplication.CreateBuilder(new WebApplicationOptions
            {
                ApplicationName = typeof(Program).Assembly.GetName().Name,
                ContentRootPath = AppContext.BaseDirectory,
                EnvironmentName = "Testing",
            });
            builder.WebHost.UseTestServer();
            builder.Host.UseDefaultServiceProvider((_, options) =>
            {
                options.ValidateOnBuild = true;
                options.ValidateScopes = true;
            });
            builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Data:Directory"] = tempDir,
                ["Plugins:Root"] = Path.Combine(tempDir, "plugins"),
                ["Admin:UserName"] = "admin",
                ["Admin:Password"] = "integration-test-password",
                ["Swagger:Enabled"] = "false",
                ["Discovery:Enabled"] = "false",
            });

            builder.AddApplicationServices();
            await using var app = builder.Build();
            Assert.NotNull(app.Services);
        }
        finally
        {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }
}
