using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Plugins.Adapters;

/// <summary>Go 构建标志分层：开发态保留符号（pprof/delve/panic 栈可读），发布态才 strip。</summary>
public enum GoBuildProfile
{
    Development = 0,
    Release = 1
}

/// <summary>
/// 目标平台与宿主平台不匹配，且未开启 <c>LWT_ALLOW_CROSS_PLATFORM_PLUGIN_BUILD=true</c>。
/// 抛出后严禁调用 <c>go build</c>，避免在宿主上产出异构二进制。
/// </summary>
public sealed class PluginTargetPlatformUnsupportedException : Exception
{
    public string PluginId { get; }
    public string TargetOs { get; }
    public string HostOs { get; }

    public PluginTargetPlatformUnsupportedException(string pluginId, string targetOs, string hostOs)
        : base($"插件 '{pluginId}' 的目标平台为 {targetOs}，当前宿主为 {hostOs}；已跳过本地编译。若确需跨平台构建，请设置 LWT_ALLOW_CROSS_PLATFORM_PLUGIN_BUILD=true。")
    {
        PluginId = pluginId;
        TargetOs = targetOs;
        HostOs = hostOs;
    }
}

/// <summary>
/// 编译器 returned ExitCode 0，但目标产物在磁盘上不存在（或长度为 0）。
/// 最常见归因：杀毒软件/外部进程隔离删除了刚编译出的二进制。
/// </summary>
public sealed class BuildArtifactVanishedException : Exception
{
    public string TargetBinary { get; }

    public BuildArtifactVanishedException(string targetBinary, string? buildOutput = null)
        : base($"Go 编译报告成功，但产物 '{targetBinary}' 不存在或为空。可能被外部进程（杀毒软件/清理工具）删除。" +
               (string.IsNullOrWhiteSpace(buildOutput) ? string.Empty : $" 构建输出: {buildOutput.Trim()}"))
    {
        TargetBinary = targetBinary;
    }
}

/// <summary>
/// Go 语言动态运行引擎适配器：
/// - 支持定位系统 PATH 与标准安装路径中的 go 编译器；
/// - 提供两阶段 JIT 增量构建缓存（JIT Incremental Build Cache）；
/// - 杜绝 `go run` 带来的父子孤儿进程与端口泄漏隐患，直接调度产物二进制；
/// - 自动解析动态回环端口与路径宏变量。
/// </summary>
public sealed class GoRuntimeAdapter : IRuntimeAdapter
{
    public PluginRuntime RuntimeType => PluginRuntime.Go;
    public string PrimaryExecutable => FindGoExecutable() ?? "go";
    public IReadOnlyList<string> CandidateExecutables => ["go", "/usr/local/go/bin/go", "/usr/lib/go/bin/go", "/usr/bin/go"];

    private const string StampSeparator = "|";

    public static string? FindGoExecutable()
    {
        if (PythonRuntimeAdapter.TestCommand("go", "version")) return "go";
        var candidates = new[] { "/usr/local/go/bin/go", "/usr/lib/go/bin/go", "/usr/bin/go" };
        foreach (var c in candidates)
        {
            if (File.Exists(c) && PythonRuntimeAdapter.TestCommand(c, "version")) return c;
        }
        return null;
    }

    public bool CheckAvailable(out string? missingReason) => CheckAvailable(out missingReason, out _);

    public bool CheckAvailable(out string? missingReason, out IReadOnlyList<string> missingRunners)
    {
        var exe = FindGoExecutable();
        if (exe != null)
        {
            missingReason = null;
            missingRunners = [];
            return true;
        }
        missingReason = "系统中未检测到 Go 编译器环境，请先安装 Go SDK (如: apk add go 或 apt install -y golang-go)。";
        missingRunners = ["go"];
        return false;
    }

    public string ResolveInstallGuide(string distroKey) => distroKey switch
    {
        "windows" => "winget install GoLang.Go",
        "alpine" => "apk update && apk add --no-cache go",
        "debian" => "apt update && apk install -y golang-go",
        "ubuntu" => "apt update && apk install -y golang-go",
        "rhel" => "dnf install -y golang",
        _ => "apt update && apt install -y golang-go || apk add --no-cache go"
    };

    /// <summary>解析插件声明的目标 OS（GOOS 小写），缺省为 <c>linux</c>。</summary>
    public static string ResolveTargetOs(PluginManifest manifest)
    {
        var declared = manifest.Build?.TargetOs;
        return string.IsNullOrWhiteSpace(declared) ? "linux" : declared.Trim().ToLowerInvariant();
    }

    /// <summary>当前宿主 OS 的 GOOS 名称。</summary>
    public static string ResolveHostOs() =>
        OperatingSystem.IsWindows() ? "windows" :
        OperatingSystem.IsMacOS() ? "darwin" :
        OperatingSystem.IsLinux() ? "linux" : "linux";

    /// <summary>当前宿主架构的 GOARCH 名称。</summary>
    public static string ResolveHostArch() => System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture switch
    {
        System.Runtime.InteropServices.Architecture.X86 => "386",
        System.Runtime.InteropServices.Architecture.Arm => "arm",
        System.Runtime.InteropServices.Architecture.Arm64 => "arm64",
        _ => "amd64"
    };

    /// <summary>
    /// 是否允许在本机编译目标平台的产物。跨平台构建必须由
    /// <c>LWT_ALLOW_CROSS_PLATFORM_PLUGIN_BUILD=true</c> 显式放行（默认关）。
    /// </summary>
    public static bool CanBuildLocally(string targetOs, string hostOs, bool allowCrossPlatformBuild = false)
    {
        if (string.Equals(NormalizeOs(targetOs), NormalizeOs(hostOs), StringComparison.OrdinalIgnoreCase)) return true;
        return allowCrossPlatformBuild || IsCrossPlatformBuildAllowedByEnvironment();
    }

    /// <summary>
    /// 目标平台守卫（可单测行为）：宿主 OS 与插件声明的目标 OS 不匹配且未开逃生门时，
    /// 抛 <see cref="PluginTargetPlatformUnsupportedException"/>；该方法不产生任何磁盘副作用。
    /// </summary>
    public static void EnsureLocalBuildSupported(PluginManifest manifest)
    {
        var targetOs = ResolveTargetOs(manifest);
        var hostOs = ResolveHostOs();
        if (!CanBuildLocally(targetOs, hostOs))
        {
            throw new PluginTargetPlatformUnsupportedException(manifest.Id, targetOs, hostOs);
        }
    }

    private static string NormalizeOs(string? os) => (os ?? string.Empty).Trim().ToLowerInvariant();

    /// <summary>环境变量逃生门：默认关闭。</summary>
    public static bool IsCrossPlatformBuildAllowedByEnvironment() =>
        string.Equals(Environment.GetEnvironmentVariable("LWT_ALLOW_CROSS_PLATFORM_PLUGIN_BUILD"), "true", StringComparison.OrdinalIgnoreCase);

    /// <summary>读取构建档位（<c>LWT_PLUGIN_BUILD_PROFILE</c>，缺省 Development）。</summary>
    public static GoBuildProfile ResolveBuildProfile()
    {
        var raw = Environment.GetEnvironmentVariable("LWT_PLUGIN_BUILD_PROFILE");
        return string.Equals(raw?.Trim(), "Release", StringComparison.OrdinalIgnoreCase)
            ? GoBuildProfile.Release
            : GoBuildProfile.Development;
    }

    /// <summary>构造 go build 参数：开发态不 strip，发布态才加 <c>-ldflags "-s -w"</c>。</summary>
    public static string BuildGoBuildArguments(string targetBinary, string buildTarget, GoBuildProfile profile) =>
        profile == GoBuildProfile.Release
            ? $"build -ldflags \"-s -w\" -o \"{targetBinary}\" {buildTarget}"
            : $"build -o \"{targetBinary}\" {buildTarget}";

    /// <summary>把插件 ID 归一化为安全文件名（兜底 <c>plugin</c>）。</summary>
    public static string SafePluginFileStem(PluginManifest manifest)
    {
        var raw = manifest.Id ?? string.Empty;
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw)
        {
            sb.Append(char.IsLetterOrDigit(ch) || ch is '-' or '_' or '.' ? ch : '_');
        }
        var stem = sb.ToString().Trim('.', '_');
        return string.IsNullOrWhiteSpace(stem) ? "plugin" : stem;
    }

    /// <summary>产物文件名：<c>{pluginId}.exe</c> / <c>{pluginId}</c>，避免泛名 <c>app</c> 被误判。</summary>
    public static string ResolveBinaryFileName(PluginManifest manifest, bool isWindows) =>
        isWindows ? $"{SafePluginFileStem(manifest)}.exe" : SafePluginFileStem(manifest);

    /// <summary>平台化缓存目录名：<c>{goos}-{goarch}</c>，避免多平台缓存互相污染。</summary>
    public static string ResolveCacheDirectoryName(string goos, string goarch) =>
        $"{NormalizeOs(goos)}-{NormalizeOs(goarch)}";

    /// <summary>生成三段式缓存戳：<c>{combinedStamp}|{sha256Hex}|{fileLength}</c>。</summary>
    public static string FormatStamp(long combinedStamp, string sha256Hex, long fileLength) =>
        $"{combinedStamp}{StampSeparator}{sha256Hex}{StampSeparator}{fileLength}";

    /// <summary>解析三段式缓存戳；旧版单段戳（仅 combinedStamp）解析失败，视为未命中。</summary>
    public static bool TryParseStamp(string? content, out long combinedStamp, out string sha256Hex, out long fileLength)
    {
        combinedStamp = 0;
        sha256Hex = string.Empty;
        fileLength = 0;
        if (string.IsNullOrWhiteSpace(content)) return false;

        var parts = content.Trim().Split(StampSeparator);
        if (parts.Length != 3) return false;
        if (!long.TryParse(parts[0], out combinedStamp)) return false;
        if (string.IsNullOrWhiteSpace(parts[1]) || parts[1].Length != 64) return false;
        if (!long.TryParse(parts[2], out fileLength)) return false;

        sha256Hex = parts[1].ToLowerInvariant();
        return true;
    }

    /// <summary>计算文件 SHA256（十六进制小写）。</summary>
    public static string ComputeFileSha256(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
    }

    public PluginStartSpec BuildStartSpec(PluginManifest manifest, string pluginDir, int? port, IReadOnlyDictionary<string, string>? extraEnv = null)
    {
        var env = NodeRuntimeAdapter.BuildStandardEnv(manifest, pluginDir, port, extraEnv);
        var goExe = FindGoExecutable();
        if (goExe == null)
        {
            throw new FileNotFoundException("系统中未检测到 Go 编译器环境，无法执行动态编译与启动。");
        }

        var entry = Path.Combine(pluginDir, manifest.Entrypoint);
        var isSource = entry.EndsWith(".go", StringComparison.OrdinalIgnoreCase) || Directory.Exists(entry);

        string exeToRun;
        if (isSource)
        {
            // M1: 目标平台与宿主不匹配时，绝不调用 go build。
            EnsureLocalBuildSupported(manifest);
            var targetOs = ResolveTargetOs(manifest);

            var goarch = ResolveHostArch();
            var cacheDir = Path.Combine(pluginDir, ".cache", ResolveCacheDirectoryName(targetOs, goarch));
            Directory.CreateDirectory(cacheDir);

            var binName = ResolveBinaryFileName(manifest, string.Equals(targetOs, "windows", StringComparison.OrdinalIgnoreCase));
            var targetBinary = Path.Combine(cacheDir, binName);
            var stampFile = Path.Combine(cacheDir, ".source.stamp");

            var sourceFiles = Directory.GetFiles(pluginDir, "*.go", SearchOption.AllDirectories)
                .Where(f => !f.Contains(".cache", StringComparison.OrdinalIgnoreCase) && !f.Contains("vendor", StringComparison.OrdinalIgnoreCase))
                .OrderBy(f => f)
                .ToList();

            long combinedStamp = 0;
            foreach (var sf in sourceFiles)
            {
                var fi = new FileInfo(sf);
                combinedStamp ^= fi.LastWriteTimeUtc.Ticks ^ fi.Length;
            }

            // M4: 命中缓存要求文件存在、stamp 三段齐全且长度与 SHA256 都匹配。
            var needCompile = !TryIsCacheValid(stampFile, targetBinary, combinedStamp);

            if (needCompile)
            {
                string buildTarget;
                if (Directory.Exists(entry))
                {
                    var relDir = Path.GetRelativePath(pluginDir, entry).Replace('\\', '/').TrimStart('/');
                    buildTarget = string.IsNullOrEmpty(relDir) || relDir == "." ? "./." : $"./{relDir}";
                }
                else
                {
                    var relEntry = Path.GetRelativePath(pluginDir, entry);
                    var targetDir = Path.GetDirectoryName(relEntry)?.Replace('\\', '/').TrimStart('/');
                    buildTarget = string.IsNullOrEmpty(targetDir) || targetDir == "." ? "./." : $"./{targetDir}";
                }

                var psi = new ProcessStartInfo
                {
                    FileName = goExe,
                    Arguments = BuildGoBuildArguments(targetBinary, buildTarget, ResolveBuildProfile()),
                    WorkingDirectory = pluginDir,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["CGO_ENABLED"] = "0";
                psi.EnvironmentVariables["GOOS"] = targetOs;
                psi.EnvironmentVariables["GOARCH"] = goarch;

                using var buildProc = Process.Start(psi) ?? throw new InvalidOperationException("启动 Go 增量构建进程失败。");
                var stdout = buildProc.StandardOutput.ReadToEnd();
                var stderr = buildProc.StandardError.ReadToEnd();
                buildProc.WaitForExit(30000);

                var buildOutput = $"{stderr} {stdout}".Trim();

                // M4: 构建结果校验抽为独立方法，便于行为级单元测试（杀软删除产物场景）。
                VerifyBuildArtifact(targetBinary, buildProc.ExitCode, buildOutput);

                if (!OperatingSystem.IsWindows())
                {
                    try
                    {
                        File.SetUnixFileMode(targetBinary,
                            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
                            UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
                            UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
                    }
                    catch { }
                }

                // 先写临时戳再原子替换，避免半写戳被误判为命中。
                var sha = ComputeFileSha256(targetBinary);
                var length = new FileInfo(targetBinary).Length;
                var tempStamp = stampFile + ".tmp";
                File.WriteAllText(tempStamp, FormatStamp(combinedStamp, sha, length));
                File.Move(tempStamp, stampFile, overwrite: true);
            }

            exeToRun = targetBinary;
        }
        else
        {
            exeToRun = File.Exists(entry) ? Path.GetFullPath(entry) : entry;
        }

        var portStr = port?.ToString() ?? "0";
        var isPortMode = manifest.Network?.Mode == "port";
        var listenHost = isPortMode ? "0.0.0.0" : "127.0.0.1";
        var listenAddr = $"{listenHost}:{portStr}";
        var volumeDir = env.TryGetValue("LWT_VOLUME_DIR", out var vDir) ? vDir : pluginDir;
        var stateDir = env.TryGetValue("LWT_STATE_DIR", out var sDir) ? sDir : Path.Combine(volumeDir, "state");
        var runDir = env.TryGetValue("LWT_RUN_DIR", out var rDir) ? rDir : string.Empty;
        var resolvedArgs = new List<string>();
        for (int i = 0; i < manifest.Arguments.Count; i++)
        {
            var arg = manifest.Arguments[i];
            if (!isPortMode)
            {
                arg = arg.Replace("0.0.0.0", "127.0.0.1", StringComparison.OrdinalIgnoreCase);
            }
            resolvedArgs.Add(arg
                .Replace("{port}", portStr, StringComparison.OrdinalIgnoreCase)
                .Replace("{listenAddr}", listenAddr, StringComparison.OrdinalIgnoreCase)
                .Replace("{listen}", listenAddr, StringComparison.OrdinalIgnoreCase)
                .Replace("{pluginDir}", pluginDir, StringComparison.OrdinalIgnoreCase)
                .Replace("{volumeDir}", volumeDir, StringComparison.OrdinalIgnoreCase)
                .Replace("{stateDir}", stateDir, StringComparison.OrdinalIgnoreCase)
                .Replace("{runDir}", runDir, StringComparison.OrdinalIgnoreCase)
                .Replace("{runId}", Guid.NewGuid().ToString("N")[..8], StringComparison.OrdinalIgnoreCase));
        }

        var args = resolvedArgs.Count > 0 ? string.Join(" ", resolvedArgs) : "";

        return new PluginStartSpec
        {
            FileName = exeToRun,
            Arguments = args,
            ArgumentList = resolvedArgs,
            WorkingDirectory = pluginDir,
            EnvironmentVariables = env
        };
    }

    /// <summary>
    /// 构建结果校验（M4/G-5）：ExitCode 0 但产物缺失或为空，归因为外部删除
    /// （杀毒软件/清理器），抛 <see cref="BuildArtifactVanishedException"/>；
    /// 非 0 退出码抛编译失败异常，禁止静默降级为 Warning。
    /// </summary>
    internal static void VerifyBuildArtifact(string targetBinary, int exitCode, string? buildOutput)
    {
        if (exitCode == 0 && (!File.Exists(targetBinary) || new FileInfo(targetBinary).Length == 0))
        {
            throw new BuildArtifactVanishedException(targetBinary, buildOutput);
        }

        if (exitCode != 0)
        {
            throw new InvalidOperationException($"Go 动态增量编译失败 (ExitCode {exitCode}): {buildOutput}");
        }
    }

    private static bool TryIsCacheValid(string stampFile, string targetBinary, long combinedStamp)
    {
        try
        {
            if (!File.Exists(targetBinary) || !File.Exists(stampFile)) return false;
            var length = new FileInfo(targetBinary).Length;
            if (length <= 0) return false;
            if (!TryParseStamp(File.ReadAllText(stampFile), out var recordedStamp, out var recordedSha, out var recordedLength)) return false;
            if (recordedStamp != combinedStamp || recordedLength != length) return false;
            return string.Equals(ComputeFileSha256(targetBinary), recordedSha, StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }
}
