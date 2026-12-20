using System.Text.RegularExpressions;
using Xunit;

namespace LinuxWebTool.ArchitectureTests;

/// <summary>
/// 统一认证与授权安全架构门禁（ARCH-AUTH-01 .. ARCH-AUTH-04）：
/// 防止后续迭代引入手写 JWT 验签、URL Query 凭据透传、绕过统一出站头策略注入内部密钥或非恒定时间密钥比对。
/// </summary>
public sealed class AuthArchitectureTests
{
    private static string RepoRoot
    {
        get
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "LinuxWebTool.slnx")))
            {
                dir = dir.Parent!;
            }
            Assert.NotNull(dir);
            return dir.FullName;
        }
    }

    private static IEnumerable<string> EnumerateSourceCsFiles()
    {
        var srcDir = Path.Combine(RepoRoot, "src");
        foreach (var file in Directory.EnumerateFiles(srcDir, "*.cs", SearchOption.AllDirectories))
        {
            var normalized = file.Replace('\\', '/');
            if (normalized.Contains("/bin/") || normalized.Contains("/obj/"))
            {
                continue;
            }
            yield return file;
        }
    }

    [Fact]
    public void ARCH_AUTH_01_NoHandRolledJwtValidationOutsideJwtIssuer()
    {
        var violations = new List<string>();
        foreach (var file in EnumerateSourceCsFiles())
        {
            var name = Path.GetFileName(file);
            if (string.Equals(name, "JwtIssuer.cs", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var content = File.ReadAllText(file);
            if (content.Contains("ValidateTokenAsync", StringComparison.Ordinal) ||
                content.Contains("ReadJsonWebToken", StringComparison.Ordinal))
            {
                violations.Add(Path.GetRelativePath(RepoRoot, file));
            }
        }

        Assert.True(
            violations.Count == 0,
            $"ARCH-AUTH-01 违规：以下文件在 JwtIssuer 之外直接调用 ValidateTokenAsync/ReadJsonWebToken，必须统一走全局认证管线：{string.Join(", ", violations)}");
    }

    [Fact]
    public void ARCH_AUTH_02_NoQueryParamCredentialsInSource()
    {
        var forbiddenPattern = new Regex(
            @"(?:Request\.Query\s*\[\s*""(?:apiKey|key|token|lwt_token)""\s*\]|Request\.Query\.TryGetValue\s*\(\s*""(?:apiKey|key|token|lwt_token)"")",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        var violations = new List<string>();
        foreach (var file in EnumerateSourceCsFiles())
        {
            var content = File.ReadAllText(file);
            if (forbiddenPattern.IsMatch(content))
            {
                violations.Add(Path.GetRelativePath(RepoRoot, file));
            }
        }

        Assert.True(
            violations.Count == 0,
            $"ARCH-AUTH-02 违规：严禁从 URL Query 读取 apiKey/key/token/lwt_token 凭据：{string.Join(", ", violations)}");
    }

    [Fact]
    public void ARCH_AUTH_03_CentralizedInternalSecretInjection()
    {
        var allowedFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "PluginOutboundHeaderPolicy.cs",
            "PluginEntryBootstrapper.cs",
            "PluginInteropAuth.cs",
        };

        var violations = new List<string>();
        foreach (var file in EnumerateSourceCsFiles())
        {
            var name = Path.GetFileName(file);
            if (allowedFiles.Contains(name))
            {
                continue;
            }

            var content = File.ReadAllText(file);
            if (content.Contains("\"X-LWT-Internal-Secret\"", StringComparison.Ordinal))
            {
                violations.Add(Path.GetRelativePath(RepoRoot, file));
            }
        }

        Assert.True(
            violations.Count == 0,
            $"ARCH-AUTH-03 违规：以下文件直接硬编码 \"X-LWT-Internal-Secret\"，必须通过 PluginOutboundHeaderPolicy 统一裁决注入：{string.Join(", ", violations)}");
    }

    [Fact]
    public void ARCH_AUTH_04_ZeroLegacyAuthFallbacksAndConstantTimeSecretComparison()
    {
        var passwordHasherPath = Path.Combine(
            RepoRoot, "src", "LinuxWebTool.Infrastructure", "Features", "Security", "Adapters", "PasswordHasher.cs");
        var passwordHasher = File.ReadAllText(passwordHasherPath);
        Assert.Contains("Pbkdf2", passwordHasher, StringComparison.Ordinal);
        Assert.Contains("FixedTimeEquals", passwordHasher, StringComparison.Ordinal);
        Assert.DoesNotContain("SHA256.HashData", passwordHasher, StringComparison.Ordinal);

        var websiteProxyPath = Path.Combine(
            RepoRoot, "src", "LinuxWebTool.WebHost", "Features", "Gateway", "Adapters", "WebsiteProxyTransformProvider.cs");
        var websiteProxy = File.ReadAllText(websiteProxyPath);
        Assert.Contains("FixedTimeEquals", websiteProxy, StringComparison.Ordinal);
        Assert.DoesNotContain("Cookies.TryGetValue(\"lwt_token\"", websiteProxy, StringComparison.Ordinal);

        var pluginsControllerPath = Path.Combine(
            RepoRoot, "src", "LinuxWebTool.WebHost", "Features", "Plugins", "Routes", "PluginsController.cs");
        var pluginsController = File.ReadAllText(pluginsControllerPath);
        Assert.Contains("FixedTimeEquals", pluginsController, StringComparison.Ordinal);
        Assert.DoesNotContain("string.Equals(incomingSecret", pluginsController, StringComparison.Ordinal);
        Assert.DoesNotContain(
            "HttpClient",
            File.ReadAllText(Path.Combine(RepoRoot, "src/LinuxWebTool.Infrastructure/Features/Workflows/Adapters/WorkflowServiceActivities.cs")),
            StringComparison.Ordinal);
    }

    [Fact]
    public void ARCH_SCHED_PLUGIN_01_WorkflowActivitiesMustUsePluginBroker()
    {
        var guardedFiles = new[]
        {
            "src/LinuxWebTool.Infrastructure/Features/Workflows/Adapters/WorkflowServiceActivities.cs",
            "src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.cs",
            "src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.Notify.cs",
            "src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.RemoteBuild.cs",
        };
        foreach (var rel in guardedFiles)
        {
            var text = File.ReadAllText(Path.Combine(RepoRoot, rel));
            Assert.DoesNotContain("new HttpClient", text, StringComparison.Ordinal);
            Assert.DoesNotContain("httpClientFactory.CreateClient", text, StringComparison.Ordinal);
            Assert.DoesNotContain("http://127.0.0.1:", text, StringComparison.Ordinal);
        }
    }

    [Fact]
    public void ARCH_AUTH_05_NoBareSecurityStampClaimLookup()
    {
        var violations = new List<string>();
        foreach (var file in EnumerateSourceCsFiles())
        {
            var content = File.ReadAllText(file);
            if (content.Contains("FindFirst(\"SecurityStamp\")", StringComparison.Ordinal) ||
                content.Contains("FindFirst(\"stamp\")", StringComparison.Ordinal))
            {
                violations.Add(Path.GetRelativePath(RepoRoot, file));
            }
        }

        Assert.True(
            violations.Count == 0,
            $"ARCH-AUTH-05 违规：请使用 JwtClaimNames.Stamp 常量替代裸字符串 FindFirst：{string.Join(", ", violations)}");
    }
}
