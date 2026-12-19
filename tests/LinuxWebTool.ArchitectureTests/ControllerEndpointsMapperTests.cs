using System.Text.RegularExpressions;
using Xunit;

namespace LinuxWebTool.ArchitectureTests;

/// <summary>
/// 防止新增 *Controller.cs 忘记在 AOT MinimalApi EndpointsMapper.g.cs 注册或误继承 MVC ControllerBase，
/// 导致编译通过但运行时全部路由静默返回 404。
/// </summary>
public sealed class ControllerEndpointsMapperTests
{
    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Directory.Packages.props")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("Repository root not found.");
    }

    [Fact]
    public void EveryWebHostController_MustInheritMinimalApiBaseAndBeMappedInEndpointsMapper()
    {
        var repoRoot = FindRepoRoot();
        var webHostDir = Path.Combine(repoRoot, "src", "LinuxWebTool.WebHost");
        var mapper = File.ReadAllText(Path.Combine(webHostDir, "MinimalApi", "EndpointsMapper.g.cs"));
        var violations = new List<string>();

        foreach (var file in Directory.EnumerateFiles(webHostDir, "*Controller.cs", SearchOption.AllDirectories))
        {
            var content = File.ReadAllText(file);
            var classMatch = Regex.Match(content, @"\bpublic\s+sealed\s+class\s+(\w+Controller)\b");
            if (!classMatch.Success) continue;

            var className = classMatch.Groups[1].Value;
            if (!mapper.Contains($"services.AddScoped<{className}>()", StringComparison.Ordinal))
                violations.Add($"{className}: 缺少 services.AddScoped<{className}>()");

            var headerSlice = content[classMatch.Index..Math.Min(content.Length, classMatch.Index + 800)];
            if (!headerSlice.Contains(": MinimalApi.ControllerBase", StringComparison.Ordinal) &&
                !Regex.IsMatch(headerSlice, @":\s*ControllerBase\b") &&
                !Regex.IsMatch(content, @"using\s+LinuxWebTool\.WebHost\.MinimalApi;"))
            {
                violations.Add($"{className}: 未继承 MinimalApi.ControllerBase");
            }
            if (headerSlice.Contains("Microsoft.AspNetCore.Mvc.ControllerBase", StringComparison.Ordinal))
                violations.Add($"{className}: 禁止继承 Microsoft.AspNetCore.Mvc.ControllerBase（HttpContext 只读）");

            var actions = Regex.Matches(content, @"\[Http(?:Get|Post|Put|Delete|Patch)[^\]]*\]\s*(?:\[[^\]]+\]\s*)*public\s+(?:async\s+)?[^\s\(]+\s+(\w+)\s*\(");
            foreach (Match action in actions)
            {
                var methodName = action.Groups[1].Value;
                if (!mapper.Contains($"ctrl.{methodName}(", StringComparison.Ordinal))
                    violations.Add($"{className}.{methodName}: 未在 EndpointsMapper.g.cs 中映射路由");
            }
        }

        Assert.True(violations.Count == 0,
            "检测到控制器与 EndpointsMapper.g.cs 不一致：\n" + string.Join("\n", violations));
    }
}
