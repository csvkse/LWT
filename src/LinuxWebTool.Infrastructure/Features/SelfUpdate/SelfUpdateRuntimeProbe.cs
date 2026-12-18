using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

/// <summary>探测当前容器/主机的 CPU 架构与 libc 形态（供资产匹配与清单校验）。</summary>
public static partial class SelfUpdateRuntimeProbe
{
    public static string DetectRuntimeMode() =>
        RuntimeFeature.IsDynamicCodeSupported ? "jit" : "aot";

    /// <summary>内核包操作系统标识：linux / windows。</summary>
    public static string DetectBundleOs()
    {
        if (OperatingSystem.IsWindows())
        {
            return "windows";
        }
        if (OperatingSystem.IsLinux())
        {
            return "linux";
        }
        return RuntimeInformation.OSDescription.ToLowerInvariant();
    }

    /// <summary>内核包架构标识：x64 / arm64 / x86 / arm。</summary>
    public static string DetectBundleArch() => RuntimeInformation.OSArchitecture switch
    {
        Architecture.X64 => "x64",
        Architecture.Arm64 => "arm64",
        Architecture.X86 => "x86",
        Architecture.Arm => "arm",
        _ => RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant(),
    };

    /// <summary>内核包 libc 标识：Linux 检测 /etc/alpine-release 判断 musl/glibc；Windows 为 win32。</summary>
    public static string DetectBundleLibc()
    {
        if (OperatingSystem.IsWindows())
        {
            return "win32";
        }
        if (OperatingSystem.IsLinux())
        {
            try
            {
                return File.Exists("/etc/alpine-release") ? "musl" : "glibc";
            }
            catch
            {
                return "glibc";
            }
        }
        return DetectLibc();
    }

    /// <summary>内核包发布形态：运行目录存在 LinuxWebTool.WebHost.dll 判定 jit，否则 aot。</summary>
    public static string DetectPublishMode()
    {
        try
        {
            return File.Exists(Path.Combine(AppContext.BaseDirectory, "LinuxWebTool.WebHost.dll")) ? "jit" : "aot";
        }
        catch
        {
            return RuntimeFeature.IsDynamicCodeSupported ? "jit" : "aot";
        }
    }

    public static string NormalizeOs(string? os)
    {
        var value = (os ?? "").Trim().ToLowerInvariant();
        return value switch
        {
            "win" or "win32" or "windows" => "windows",
            "linux" => "linux",
            _ => value,
        };
    }

    public static string NormalizePublishMode(string? mode)
    {
        var value = (mode ?? "").Trim().ToLowerInvariant();
        return value switch
        {
            "jit" or "dynamic" => "jit",
            "aot" or "native" => "aot",
            _ => value,
        };
    }

    public static string DetectArch()
    {
        return RuntimeInformation.OSArchitecture switch
        {
            Architecture.X64 => "amd64",
            Architecture.Arm64 => "arm64",
            Architecture.X86 => "386",
            Architecture.Arm => "arm",
            _ => RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant(),
        };
    }

    /// <summary>Linux 下通过 /lib/ld-musl-* 动态链接器判断 musl；其他情况回退 glibc 标识。</summary>
    public static string DetectLibc()
    {
        if (!OperatingSystem.IsLinux())
        {
            return "glibc";
        }

        foreach (var dir in new[] { "/lib", "/lib64", "/usr/lib", "/usr/lib64" })
        {
            try
            {
                if (!Directory.Exists(dir))
                {
                    continue;
                }
                if (Directory.EnumerateFiles(dir, "ld-musl-*").Any())
                {
                    return "musl";
                }
            }
            catch
            {
                // 受限目录忽略，继续其他候选路径
            }
        }

        return "glibc";
    }

    public static string NormalizeArch(string? arch)
    {
        var value = (arch ?? "").Trim().ToLowerInvariant();
        return value switch
        {
            "x64" or "x86_64" or "amd64" => "amd64",
            "arm64" or "aarch64" => "arm64",
            "x86" or "386" or "i386" or "i686" => "386",
            _ => value,
        };
    }

    public static string NormalizeLibc(string? libc)
    {
        var value = (libc ?? "").Trim().ToLowerInvariant();
        return value switch
        {
            "musl" => "musl",
            "glibc" or "gnu" or "libc" => "glibc",
            _ => value,
        };
    }

    public static string AssetArch(string arch) => arch switch
    {
        "amd64" => "x64",
        "386" => "x86",
        _ => arch,
    };

    public static bool IsValidRepo(string? repo)
    {
        return !string.IsNullOrWhiteSpace(repo) && RepoPattern().IsMatch(repo.Trim());
    }

    public static bool IsValidSha256(string? value)
    {
        return !string.IsNullOrWhiteSpace(value) && Sha256Pattern().IsMatch(value.Trim());
    }

    public static string NormalizeVersion(string? version)
    {
        var value = (version ?? "").Trim();
        return value.StartsWith('v') || value.StartsWith('V') ? value[1..] : value;
    }

    /// <summary>比较两个点分版本/构建号；缺失或不可解析时退化为序数比较。</summary>
    public static int CompareVersions(string? left, string? right)
    {
        var a = ExtractNumericParts(left);
        var b = ExtractNumericParts(right);
        if (a.Count == 0 || b.Count == 0)
        {
            return string.Compare(left ?? "", right ?? "", StringComparison.OrdinalIgnoreCase);
        }
        var length = Math.Max(a.Count, b.Count);
        for (var i = 0; i < length; i++)
        {
            var av = i < a.Count ? a[i] : 0;
            var bv = i < b.Count ? b[i] : 0;
            if (av != bv)
            {
                return av.CompareTo(bv);
            }
        }
        return string.Compare(left ?? "", right ?? "", StringComparison.OrdinalIgnoreCase);
    }

    private static List<int> ExtractNumericParts(string? value)
    {
        var result = new List<int>();
        if (string.IsNullOrWhiteSpace(value))
        {
            return result;
        }
        foreach (var part in value.Trim().TrimStart('v', 'V').Split('.', '-', '+'))
        {
            var digits = new string(part.TakeWhile(char.IsDigit).ToArray());
            if (digits.Length == 0 || !int.TryParse(digits, out var number))
            {
                break;
            }
            result.Add(number);
        }
        return result;
    }

    [GeneratedRegex(@"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")]
    private static partial Regex RepoPattern();

    [GeneratedRegex(@"^[0-9a-fA-F]{64}$")]
    private static partial Regex Sha256Pattern();
}
