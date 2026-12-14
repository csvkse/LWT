using System.Globalization;
using System.Diagnostics;
using System.Runtime.InteropServices;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;

namespace LinuxWebTool.Infrastructure.Features.Plugins.Adapters;

/// <summary>
/// 插件标准环境变量与宿主元数据向下投影构建器 (Host Metadata Downward Projection Builder)
/// 遵循 Kubernetes Downward API 与 Linux systemd 标准，提供网络拓扑、存储卷隔离、硬件能力与安全凭据的五维向下投影。
/// </summary>
public static class PluginStandardEnvBuilder
{
    public static Dictionary<string, string> BuildStandardEnv(
        PluginManifest manifest,
        string pluginDir,
        int? port,
        IReadOnlyDictionary<string, string>? extraEnv)
        => BuildStandardEnv(manifest, pluginDir, port, extraEnv, extraPorts: null);

    /// <summary>
    /// 把平台分配好的具名内部端口投影为环境变量字典，供调用方并入 <c>extraEnv</c>。
    /// 键名：声明了 <c>env</c> 用声明值，否则为 <c>PORT_&lt;NAME 大写&gt;</c>；
    /// 同时提供带命名空间的稳定别名 <c>LWT_PLUGIN_PORT_&lt;NAME 大写&gt;</c>。
    /// </summary>
    /// <param name="manifest">插件清单，用于读取每个端口的自定义 <c>env</c> 名。</param>
    /// <param name="extraPorts">具名内部端口的实际端口值；null 或空时返回空字典。</param>
    public static Dictionary<string, string> BuildExtraPortEnv(
        PluginManifest manifest,
        IReadOnlyDictionary<string, int>? extraPorts)
    {
        var env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (extraPorts is not { Count: > 0 })
        {
            return env;
        }

        foreach (var (name, value) in extraPorts)
        {
            var upper = name.ToUpperInvariant();
            var declared = manifest.Network?.ExtraPorts?
                .FirstOrDefault(p => string.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase));
            var key = string.IsNullOrWhiteSpace(declared?.Env) ? $"PORT_{upper}" : declared!.Env!;
            var text = value.ToString(CultureInfo.InvariantCulture);
            env[key] = text;
            env[$"LWT_PLUGIN_PORT_{upper}"] = text;
        }

        return env;
    }

    /// <summary>
    /// 构建标准环境变量，并把平台分配好的具名内部端口注入环境。
    /// 键名：声明了 <c>env</c> 用声明值，否则为 <c>PORT_&lt;NAME 大写&gt;</c>。
    /// 同时注入 <c>LWT_PLUGIN_PORT_&lt;NAME 大写&gt;</c> 作为带命名空间的稳定别名。
    /// </summary>
    /// <param name="extraPorts">具名内部端口的实际分配；null 或空表示插件未声明。</param>
    public static Dictionary<string, string> BuildStandardEnv(
        PluginManifest manifest,
        string pluginDir,
        int? port,
        IReadOnlyDictionary<string, string>? extraEnv,
        IReadOnlyDictionary<string, int>? extraPorts)
    {
        // 跨语言通用持久化架构：物理隔离数据卷与代码目录 (Code vs Volume Separation)
        string volumeDir;
        string runDir;
        string pluginsParent = Path.GetDirectoryName(pluginDir) ?? "";
        if (Path.GetFileName(pluginsParent).Equals("plugins", StringComparison.OrdinalIgnoreCase))
        {
            var dataRoot = Path.GetDirectoryName(pluginsParent) ?? pluginsParent;
            volumeDir = Path.Combine(dataRoot, "plugins_data", "volumes", manifest.Id);
            runDir = Path.Combine(dataRoot, "plugins_data", "run", manifest.Id);
        }
        else
        {
            volumeDir = pluginDir;
            runDir = Path.Combine(pluginDir, "run");
        }

        var stateDir = Path.Combine(volumeDir, "state");
        // 数据卷父目录：同级插件的卷都住在这里，VolumeRefs 与 LWT_VOLUMES_ROOT 都以它为基。
        var volumesRoot = Path.GetDirectoryName(volumeDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
        if (string.IsNullOrEmpty(volumesRoot))
        {
            volumesRoot = "/app/data/plugins_data/volumes";
        }

        try
        {
            Directory.CreateDirectory(volumeDir);
            Directory.CreateDirectory(stateDir);
            Directory.CreateDirectory(runDir);
        }
        catch { }

        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            // 维度 2: 存储隔离与持久卷
            ["LWT_PLUGIN_ID"] = manifest.Id,
            ["LWT_CODE_DIR"] = pluginDir,
            ["LWT_VOLUME_DIR"] = volumeDir,
            ["LWT_STATE_DIR"] = stateDir,
            ["LWT_RUN_DIR"] = runDir,
            ["LWT_DATA_DIR"] = volumeDir, // 兼容历史别名
            ["LWT_SQLITE_PATH"] = Path.Combine(volumeDir, "data.db"),
            ["LWT_KV_PATH"] = Path.Combine(volumeDir, "kv.db"),
            ["LWT_VOLUMES_ROOT"] = volumesRoot,
            ["HOST"] = "127.0.0.1",
            ["BIND_IP"] = "127.0.0.1",
            ["BIND_ADDRESS"] = "127.0.0.1"
        };

        // 数据根族：宿主统一数据根下的共享目录约定（works / .agents）。
        var sharedDataRoot = Environment.GetEnvironmentVariable("LWT_DATA_ROOT");
        if (string.IsNullOrWhiteSpace(sharedDataRoot))
        {
            sharedDataRoot = "/data/lwt";
        }

        dict["LWT_DATA_ROOT"] = sharedDataRoot;
        dict["LWT_WORKSPACES_ROOT"] = WithDefault(
            Environment.GetEnvironmentVariable("LWT_WORKSPACES_ROOT"),
            Path.Combine(sharedDataRoot, "works"));
        dict["LWT_AGENTS_ROOT"] = WithDefault(
            Environment.GetEnvironmentVariable("LWT_AGENTS_ROOT"),
            Path.Combine(sharedDataRoot, ".agents"));

        // 同级插件卷引用：cloudcli -> LWT_VOLUME_CLOUDCLI。
        foreach (var refId in manifest.Storage?.VolumeRefs ?? [])
        {
            var sanitized = SanitizeVolumeRefId(refId);
            if (sanitized is null)
            {
                continue;
            }

            dict[$"LWT_VOLUME_{sanitized.ToUpperInvariant()}"] = Path.Combine(volumesRoot, sanitized);
        }

        if (manifest.Layout != null)
        {
            if (!string.IsNullOrWhiteSpace(manifest.Layout.SourceEntry))
                dict["LWT_SOURCE_ENTRY"] = manifest.Layout.SourceEntry;
            if (!string.IsNullOrWhiteSpace(manifest.Layout.TargetArtifact))
                dict["LWT_TARGET_ARTIFACT"] = manifest.Layout.TargetArtifact;
            dict["LWT_STORAGE_DIR"] = Path.Combine(pluginDir, manifest.Layout.StorageDir);
            dict["LWT_RUNTIME_DIR"] = Path.Combine(pluginDir, manifest.Layout.RuntimeDir);
        }

        // 维度 1: 宿主网络与反代拓扑元数据 (双端口模型)
        var hostInternalPort = Environment.GetEnvironmentVariable("LWT_HOST_INTERNAL_PORT");
        if (string.IsNullOrWhiteSpace(hostInternalPort))
        {
            var aspnetUrls = Environment.GetEnvironmentVariable("ASPNETCORE_URLS") ?? Environment.GetEnvironmentVariable("URLS") ?? "";
            hostInternalPort = aspnetUrls.Contains(":5270") ? "5270" : "5270";
        }

        var hostExternalPort = Environment.GetEnvironmentVariable("LWT_HOST_EXTERNAL_PORT");
        if (string.IsNullOrWhiteSpace(hostExternalPort))
        {
            hostExternalPort = hostInternalPort;
        }

        var hostPublicIp = Environment.GetEnvironmentVariable("LWT_HOST_PUBLIC_IP");
        if (string.IsNullOrWhiteSpace(hostPublicIp))
        {
            hostPublicIp = "127.0.0.1";
        }

        dict["LWT_HOST_INTERNAL_PORT"] = hostInternalPort;
        dict["LWT_HOST_PORT"] = hostInternalPort; // 兼容标准别名
        dict["LWT_HOST_EXTERNAL_PORT"] = hostExternalPort;
        dict["LWT_HOST_PUBLIC_IP"] = hostPublicIp;
        dict["LWT_HOST_INTERNAL_URL"] = $"http://127.0.0.1:{hostInternalPort}";
        dict["LWT_HOST_PUBLIC_URL"] = $"http://{hostPublicIp}:{hostExternalPort}";
        dict["LWT_HOST_BASE_URL"] = $"http://{hostPublicIp}:{hostExternalPort}"; // 兼容标准别名
        dict["LWT_PLUGIN_INGRESS_PREFIX"] = $"/plugins/{manifest.Id}";
        dict["LWT_INGRESS_PREFIX"] = $"/plugins/{manifest.Id}"; // 兼容标准别名

        // 可信 Host 列表：插件内嵌服务（Vite/Next/Go 等）常按 Host 校验，需知道宿主的三种入口形态。
        dict["LWT_TRUSTED_HOSTS"] = BuildTrustedHosts(hostPublicIp, hostExternalPort, hostInternalPort);

        // 维度 3: 硬件与操作系统特权能力
        dict["LWT_HOST_OS"] = OperatingSystem.IsLinux() ? "linux" : (OperatingSystem.IsWindows() ? "windows" : "macos");
        dict["LWT_HOST_DISTRO"] = PluginManager.DetectCurrentDistroKey();
        dict["LWT_RUNTIME_DISTRO"] = dict["LWT_HOST_DISTRO"]; // 兼容标准别名
        dict["LWT_HOST_ARCH"] = RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant();
        dict["LWT_HAS_TUN"] = File.Exists("/dev/net/tun") ? "true" : "false";

        // 维度 4: 平台身份与环境模式
        dict["LWT_VERSION"] = "1.0.0";
        dict["LWT_ENV_MODE"] = hostExternalPort == "5271" ? "dev" : "production";

        // 微服务分配端口
        if (port.HasValue)
        {
            var portKey = string.IsNullOrWhiteSpace(manifest.Network?.PortEnv) ? "PORT" : manifest.Network.PortEnv;
            dict[portKey] = port.Value.ToString();
            dict["LWT_PLUGIN_PORT"] = port.Value.ToString();
            dict["ASPNETCORE_URLS"] = $"http://127.0.0.1:{port.Value}";
        }

        // 具名内部端口（插件自报的第二/第三监听，如子进程数据面）。
        foreach (var (key, value) in BuildExtraPortEnv(manifest, extraPorts))
        {
            dict[key] = value;
        }

        if (manifest.Environment != null)
        {
            foreach (var (k, v) in manifest.Environment) dict[k] = v;
        }

        if (extraEnv != null)
        {
            foreach (var (k, v) in extraEnv) dict[k] = v;
        }

        // 让所有插件子进程都能找到平台发布的 agent shim（claude/codex 等）。
        PrependAgentShimPath(dict);

        return dict;
    }

    /// <summary>Linux 上把 <c>/root/.local/bin</c> 前插到 <c>PATH</c>；已有该段或非 Linux 时保持原样。</summary>
    private static void PrependAgentShimPath(Dictionary<string, string> env)
    {
        const string shimDir = "/root/.local/bin";
        if (!OperatingSystem.IsLinux())
        {
            return;
        }

        var path = env.TryGetValue("PATH", out var declared) && !string.IsNullOrWhiteSpace(declared)
            ? declared
            : Environment.GetEnvironmentVariable("PATH") ?? "";

        var parts = path.Split(':', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (parts.Any(p => string.Equals(p, shimDir, StringComparison.Ordinal)))
        {
            env["PATH"] = path;
            return;
        }

        env["PATH"] = path.Length == 0 ? shimDir : shimDir + ":" + path;
    }

    /// <summary>去重后拼装 <c>host:port</c> 形式的可信 Host 列表，空段直接跳过。</summary>
    private static string BuildTrustedHosts(string publicIp, string externalPort, string internalPort)
    {
        var hosts = new List<string>(4);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void Add(string host, string port)
        {
            if (string.IsNullOrWhiteSpace(host) || string.IsNullOrWhiteSpace(port))
            {
                return;
            }

            var entry = $"{host}:{port}";
            if (seen.Add(entry))
            {
                hosts.Add(entry);
            }
        }

        Add(publicIp, externalPort);
        Add(publicIp, internalPort);
        Add("127.0.0.1", externalPort);
        Add("localhost", externalPort);

        return string.Join(',', hosts);
    }

    /// <summary>清洗卷引用 ID：仅保留字母、数字、<c>-</c>、<c>_</c>；清洗后为空则返回 null。</summary>
    private static string? SanitizeVolumeRefId(string? refId)
    {
        if (string.IsNullOrWhiteSpace(refId))
        {
            return null;
        }

        var buffer = new System.Text.StringBuilder(refId.Length);
        foreach (var ch in refId)
        {
            if (char.IsLetterOrDigit(ch) || ch == '-' || ch == '_')
            {
                buffer.Append(ch);
            }
        }

        return buffer.Length == 0 ? null : buffer.ToString();
    }

    /// <summary>返回非空的环境值，否则返回默认值。</summary>
    private static string WithDefault(string? value, string fallback)
        => string.IsNullOrWhiteSpace(value) ? fallback : value;
}
