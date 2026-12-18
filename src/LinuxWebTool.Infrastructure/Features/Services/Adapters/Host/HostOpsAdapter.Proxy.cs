using System.Diagnostics;
using System.Net;
using System.Text;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

/// <summary>
/// 全局代理持久化状态（密码仅存储于数据卷内部状态文件，绝不回显到 API 响应或日志）。
/// </summary>
public sealed record ProxyConfigState
{
    public bool Enabled { get; init; }
    public string HttpProxy { get; init; } = "";
    public string HttpsProxy { get; init; } = "";
    public string NoProxy { get; init; } = "";
    public string Username { get; init; } = "";
    public string Password { get; init; } = "";
    public bool ApplySystem { get; init; } = true;
    public bool ApplyDocker { get; init; } = true;
    public bool ApplyApt { get; init; }
}

public sealed partial class HostOpsAdapter
{
    public const string ProxyPasswordMask = "******";
    private const string SystemProxyFile = "/etc/profile.d/lwt-proxy.sh";
    private const string DockerProxyFile = "/etc/systemd/system/docker.service.d/http-proxy.conf";
    private const string AptProxyFile = "/etc/apt/apt.conf.d/99lwt-proxy";
    private const string ContainerEnvironmentFile = "/etc/environment";

    private string GetProxyStatePath(ServiceTargetScope scope) => Path.Combine(
        _dataDirectory,
        scope == ServiceTargetScope.Container ? "proxy-config.container.conf" : "proxy-config.conf");

    /// <summary>
    /// 对代理 URL 中内嵌的 userinfo 凭据做脱敏（scheme://user:pass@host -> scheme://******@host）。
    /// </summary>
    public static string MaskProxyValue(string? value)
    {
        var raw = value ?? "";
        var schemeEnd = raw.IndexOf("://", StringComparison.Ordinal);
        if (schemeEnd < 0) return raw;
        var authorityStart = schemeEnd + 3;
        var at = raw.IndexOf('@', authorityStart);
        if (at < 0) return raw;
        var slash = raw.IndexOf('/', authorityStart);
        if (slash >= 0 && slash < at) return raw;
        return raw[..authorityStart] + ProxyPasswordMask + raw[at..];
    }

    /// <summary>
    /// 构造脱敏后的代理配置响应：绝不包含明文密码。
    /// </summary>
    public static ProxyConfigResponse BuildProxyConfigResponse(
        ProxyConfigState state,
        bool systemEnabled,
        bool dockerEnabled,
        bool aptEnabled,
        bool isSupported = true,
        ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var hasPassword = !string.IsNullOrEmpty(state.Password);
        return new ProxyConfigResponse
        {
            Enabled = state.Enabled,
            HttpProxy = MaskProxyValue(state.HttpProxy),
            HttpsProxy = MaskProxyValue(state.HttpsProxy),
            NoProxy = state.NoProxy,
            Username = state.Username,
            HasPassword = hasPassword,
            PasswordMask = hasPassword ? ProxyPasswordMask : "",
            SystemEnabled = systemEnabled,
            DockerEnabled = scope == ServiceTargetScope.Host && dockerEnabled,
            AptEnabled = aptEnabled,
            IsSupported = isSupported,
            EffectiveScope = scope
        };
    }

    public static bool TryValidateProxyUpdate(
        ProxyConfigUpdateRequest? request,
        out string httpProxy,
        out string httpsProxy,
        out string noProxy,
        out string error)
    {
        httpProxy = "";
        httpsProxy = "";
        noProxy = "";
        error = "";
        if (request == null)
        {
            error = "请求体不能为空";
            return false;
        }
        httpProxy = (request.HttpProxy ?? "").Trim();
        httpsProxy = (request.HttpsProxy ?? "").Trim();
        noProxy = (request.NoProxy ?? "").Trim();

        if (!IsSafeProxyString(httpProxy, out var httpError))
        {
            error = "HTTP 代理地址不合法: " + httpError;
            return false;
        }
        if (!IsSafeProxyString(httpsProxy, out var httpsError))
        {
            error = "HTTPS 代理地址不合法: " + httpsError;
            return false;
        }
        if (noProxy.Length > 1024 || noProxy.Contains('\'') || noProxy.Any(char.IsControl))
        {
            error = "NoProxy 列表包含非法字符";
            return false;
        }
        foreach (var ch in noProxy)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch != '.' && ch != ',' && ch != ':' && ch != '*' && ch != '_' && ch != '-' && ch != ' ')
            {
                error = $"NoProxy 列表包含非法字符 '{ch}'";
                return false;
            }
        }
        if (noProxy.Length > 0 && httpProxy.Length == 0 && httpsProxy.Length == 0)
        {
            error = "启用代理时至少需要配置 HTTP 或 HTTPS 代理地址";
            return false;
        }
        if (request.Enabled && httpProxy.Length == 0 && httpsProxy.Length == 0)
        {
            error = "启用代理时至少需要配置 HTTP 或 HTTPS 代理地址";
            return false;
        }
        return true;
    }

    private static bool IsSafeProxyString(string value, out string error)
    {
        error = "";
        if (value.Length == 0) return true;
        if (value.Length > 512 || value.Contains('\'') || value.Contains('\n') || value.Contains('\r') || value.Any(char.IsControl))
        {
            error = "包含非法字符或过长";
            return false;
        }
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || string.IsNullOrEmpty(uri.Host))
        {
            error = "必须为合法绝对 URL（如 http://127.0.0.1:7890）";
            return false;
        }
        var scheme = uri.Scheme.ToLowerInvariant();
        if (scheme is not ("http" or "https" or "socks5" or "socks5h"))
        {
            error = "仅支持 http / https / socks5 / socks5h 协议";
            return false;
        }
        return true;
    }

    public async Task<ProxyConfigResponse> GetProxyConfigAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var state = LoadProxyState(scope);
        var supported = OperatingSystem.IsLinux();
        var sys = supported && File.Exists(ResolveHostPath(SystemProxyFile, scope));
        var docker = supported && scope == ServiceTargetScope.Host && File.Exists(ResolveHostPath(DockerProxyFile, scope));
        var apt = supported && File.Exists(ResolveHostPath(AptProxyFile, scope));
        await Task.CompletedTask;
        return BuildProxyConfigResponse(state, sys, docker, apt, supported, scope);
    }

    public async Task<ServiceActionResult> UpdateProxyConfigAsync(ProxyConfigUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (!TryValidateProxyUpdate(request, out var httpProxy, out var httpsProxy, out var noProxy, out var error))
        {
            return WithScope(Fail(error), scope);
        }
        var allowDocker = scope == ServiceTargetScope.Host;
        if (!allowDocker && (request!.ApplyDocker || request.ReloadDocker) && !request.ApplySystem && !request.ApplyApt)
        {
            return WithScope(Fail("当前容器作用域不支持写入 Docker Daemon 代理配置（仅宿主机支持）"), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境写入全局代理配置"), scope);
        }

        var existing = LoadProxyState(scope);
        var incomingUser = request!.Username ?? existing.Username ?? "";
        incomingUser = incomingUser.Trim();
        var rawPassword = request.Password ?? "";
        string password;
        if (rawPassword.Length == 0 || rawPassword == ProxyPasswordMask)
        {
            password = string.Equals(incomingUser, existing.Username, StringComparison.Ordinal)
                ? existing.Password
                : "";
        }
        else
        {
            password = rawPassword;
        }

        var state = new ProxyConfigState
        {
            Enabled = request.Enabled,
            HttpProxy = httpProxy,
            HttpsProxy = httpsProxy,
            NoProxy = noProxy,
            Username = incomingUser,
            Password = password,
            ApplySystem = request.ApplySystem,
            ApplyDocker = request.ApplyDocker && allowDocker,
            ApplyApt = request.ApplyApt
        };

        var applied = new List<string>();
        var errors = new List<string>();
        var systemOk = false;

        if (request.ApplySystem)
        {
            var ok = request.Enabled
                ? await WriteSystemProxyAsync(state, cancellationToken, scope)
                : await DeleteHostFileAsync(SystemProxyFile, cancellationToken, scope);
            systemOk = ok;
            if (!ok) errors.Add("系统环境变量写入失败"); else applied.Add("系统环境变量");
        }
        if (!allowDocker && request.ApplySystem)
        {
            if (request.Enabled)
            {
                if (systemOk)
                {
                    await WriteContainerEnvironmentAsync(state, cancellationToken);
                }
            }
            else
            {
                var envOk = await WriteContainerEnvironmentAsync(state, cancellationToken);
                if (!envOk) errors.Add("容器环境变量清理失败"); else applied.Add("容器环境变量");
            }
        }
        if (request.ApplyDocker)
        {
            if (allowDocker)
            {
                var ok = request.Enabled
                    ? await WriteDockerProxyAsync(state, cancellationToken)
                    : await DeleteHostFileAsync(DockerProxyFile, cancellationToken, scope);
                if (!ok) errors.Add("Docker 代理配置写入失败"); else applied.Add("Docker Daemon");
            }
            else
            {
                applied.Add("已跳过 Docker Daemon（当前容器作用域禁用）");
            }
        }
        if (request.ApplyApt)
        {
            var ok = request.Enabled
                ? await WriteAptProxyAsync(state, cancellationToken, scope)
                : await DeleteHostFileAsync(AptProxyFile, cancellationToken, scope);
            if (!ok) errors.Add("APT 代理配置写入失败"); else applied.Add("APT");
        }

        SaveProxyState(state, scope);

        if (errors.Count > 0)
        {
            return WithScope(Fail("部分代理配置写入失败: " + string.Join("；", errors)), scope);
        }

        if (allowDocker && request.ApplyDocker && request.ReloadDocker)
        {
            var reload = await ExecuteHostCommandAsync("systemctl daemon-reload && systemctl restart docker", 60, cancellationToken, scope);
            if (reload.ExitCode != 0)
            {
                return WithScope(Fail("代理配置已写入，但重载 Docker 服务失败: " + FirstNonEmpty(reload.ErrorOutput, reload.StandardOutput)), scope);
            }
            applied.Add("Docker 重载");
        }

        if (applied.Count == 0)
        {
            return WithScope(Ok("未选择需要写入的代理层级"), scope);
        }
        return WithScope(Ok(request.Enabled
            ? $"全局代理已更新并写入: {string.Join("、", applied)}"
            : $"全局代理已关闭并清理: {string.Join("、", applied)}"), scope);
    }

    private async Task<bool> WriteContainerEnvironmentAsync(ProxyConfigState state, CancellationToken cancellationToken)
    {
        var existing = await TryReadHostTextAsync(ContainerEnvironmentFile, cancellationToken, ServiceTargetScope.Container);
        var content = BuildContainerEnvironmentContent(existing, state);
        return await TryWriteHostTextAsync(ContainerEnvironmentFile, content, cancellationToken, ServiceTargetScope.Container);
    }

    internal static string BuildContainerEnvironmentContent(string? existingContent, ProxyConfigState state)
    {
        var lines = new List<string>();
        if (!string.IsNullOrEmpty(existingContent))
        {
            foreach (var raw in existingContent.Split('\n'))
            {
                var line = raw.TrimEnd('\r');
                if (IsProxyEnvironmentLine(line)) continue;
                lines.Add(line);
            }
            while (lines.Count > 0 && lines[^1].Length == 0) lines.RemoveAt(lines.Count - 1);
        }
        if (state.Enabled)
        {
            var httpUrl = BuildProxyUrlWithCredentials(state.HttpProxy, state.Username, state.Password);
            var httpsUrl = BuildProxyUrlWithCredentials(
                string.IsNullOrWhiteSpace(state.HttpsProxy) ? state.HttpProxy : state.HttpsProxy,
                state.Username,
                state.Password);
            if (httpUrl.Length > 0)
            {
                lines.Add($"http_proxy={httpUrl}");
                lines.Add($"HTTP_PROXY={httpUrl}");
            }
            if (httpsUrl.Length > 0)
            {
                lines.Add($"https_proxy={httpsUrl}");
                lines.Add($"HTTPS_PROXY={httpsUrl}");
            }
            if (state.NoProxy.Length > 0)
            {
                lines.Add($"no_proxy={state.NoProxy}");
                lines.Add($"NO_PROXY={state.NoProxy}");
            }
        }
        return lines.Count == 0 ? "" : string.Join('\n', lines) + "\n";
    }

    private static bool IsProxyEnvironmentLine(string line)
    {
        var trimmed = line.Trim();
        if (trimmed.Length == 0 || trimmed.StartsWith('#')) return false;
        if (trimmed.StartsWith("export ", StringComparison.Ordinal)) trimmed = trimmed[7..].TrimStart();
        var eq = trimmed.IndexOf('=');
        if (eq <= 0) return false;
        var key = trimmed[..eq].Trim();
        return key.Equals("http_proxy", StringComparison.OrdinalIgnoreCase)
            || key.Equals("https_proxy", StringComparison.OrdinalIgnoreCase)
            || key.Equals("no_proxy", StringComparison.OrdinalIgnoreCase);
    }

    private async Task<bool> WriteSystemProxyAsync(ProxyConfigState state, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var httpUrl = BuildProxyUrlWithCredentials(state.HttpProxy, state.Username, state.Password);
        var httpsUrl = BuildProxyUrlWithCredentials(
            string.IsNullOrWhiteSpace(state.HttpsProxy) ? state.HttpProxy : state.HttpsProxy,
            state.Username,
            state.Password);
        var sb = new StringBuilder();
        sb.AppendLine("# Managed by LinuxWebTool");
        if (httpUrl.Length > 0)
        {
            sb.AppendLine($"export http_proxy='{httpUrl}'");
            sb.AppendLine($"export HTTP_PROXY='{httpUrl}'");
        }
        if (httpsUrl.Length > 0)
        {
            sb.AppendLine($"export https_proxy='{httpsUrl}'");
            sb.AppendLine($"export HTTPS_PROXY='{httpsUrl}'");
        }
        if (state.NoProxy.Length > 0)
        {
            sb.AppendLine($"export no_proxy='{state.NoProxy}'");
            sb.AppendLine($"export NO_PROXY='{state.NoProxy}'");
        }
        return await TryWriteHostTextAsync(SystemProxyFile, sb.ToString(), cancellationToken, scope);
    }

    private async Task<bool> WriteDockerProxyAsync(ProxyConfigState state, CancellationToken cancellationToken)
    {
        var httpUrl = BuildProxyUrlWithCredentials(state.HttpProxy, state.Username, state.Password);
        var httpsUrl = BuildProxyUrlWithCredentials(
            string.IsNullOrWhiteSpace(state.HttpsProxy) ? state.HttpProxy : state.HttpsProxy,
            state.Username,
            state.Password);
        var sb = new StringBuilder();
        sb.AppendLine("# Managed by LinuxWebTool");
        sb.AppendLine("[Service]");
        if (httpUrl.Length > 0) sb.AppendLine($"Environment=\"HTTP_PROXY={httpUrl}\"");
        if (httpsUrl.Length > 0)
        {
            sb.AppendLine($"Environment=\"HTTPS_PROXY={httpsUrl}\"");
            sb.AppendLine($"Environment=\"http_proxy={httpUrl}\"");
            sb.AppendLine($"Environment=\"https_proxy={httpsUrl}\"");
        }
        if (state.NoProxy.Length > 0) sb.AppendLine($"Environment=\"NO_PROXY={state.NoProxy}\"");
        return await TryWriteHostTextAsync(DockerProxyFile, sb.ToString(), cancellationToken, ServiceTargetScope.Host);
    }

    private async Task<bool> WriteAptProxyAsync(ProxyConfigState state, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var httpUrl = BuildProxyUrlWithCredentials(state.HttpProxy, state.Username, state.Password);
        var httpsUrl = BuildProxyUrlWithCredentials(
            string.IsNullOrWhiteSpace(state.HttpsProxy) ? state.HttpProxy : state.HttpsProxy,
            state.Username,
            state.Password);
        var sb = new StringBuilder();
        sb.AppendLine("// Managed by LinuxWebTool");
        if (httpUrl.Length > 0) sb.AppendLine($"Acquire::http::Proxy \"{httpUrl}\";");
        if (httpsUrl.Length > 0) sb.AppendLine($"Acquire::https::Proxy \"{httpsUrl}\";");
        return await TryWriteHostTextAsync(AptProxyFile, sb.ToString(), cancellationToken, scope);
    }

    private async Task<bool> DeleteHostFileAsync(string virtualPath, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        await Task.CompletedTask;
        if (!OperatingSystem.IsLinux()) return false;
        try
        {
            var path = ResolveHostPath(virtualPath, scope);
            if (File.Exists(path)) File.Delete(path);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to delete host file {VirtualPath}", virtualPath);
            return false;
        }
    }

    private static string BuildProxyUrlWithCredentials(string proxy, string username, string password)
    {
        var value = (proxy ?? "").Trim();
        if (value.Length == 0) return "";
        if (string.IsNullOrEmpty(username) && string.IsNullOrEmpty(password)) return value;
        var schemeEnd = value.IndexOf("://", StringComparison.Ordinal);
        if (schemeEnd < 0) return value;
        var authorityStart = schemeEnd + 3;
        var slash = value.IndexOf('/', authorityStart);
        var authorityEnd = slash < 0 ? value.Length : slash;
        var authority = value[authorityStart..authorityEnd];
        if (authority.Contains('@')) return value;
        var credentials = Uri.EscapeDataString(username) + ":" + Uri.EscapeDataString(password);
        return value[..authorityStart] + credentials + "@" + value[authorityStart..];
    }

    internal ProxyConfigState LoadProxyState(ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var path = GetProxyStatePath(scope);
        try
        {
            if (!File.Exists(path))
            {
                return scope == ServiceTargetScope.Container
                    ? LoadContainerProxyStateFromEnvironment(Environment.GetEnvironmentVariable)
                    : new ProxyConfigState();
            }
            var map = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var line in File.ReadAllLines(path))
            {
                var eq = line.IndexOf('=');
                if (eq <= 0) continue;
                map[line[..eq].Trim()] = line[(eq + 1)..];
            }
            return new ProxyConfigState
            {
                Enabled = ParseBool(map, "enabled"),
                HttpProxy = map.GetValueOrDefault("http_proxy") ?? "",
                HttpsProxy = map.GetValueOrDefault("https_proxy") ?? "",
                NoProxy = map.GetValueOrDefault("no_proxy") ?? "",
                Username = map.GetValueOrDefault("username") ?? "",
                Password = map.GetValueOrDefault("password") ?? "",
                ApplySystem = ParseBool(map, "apply_system", true),
                ApplyDocker = ParseBool(map, "apply_docker", true),
                ApplyApt = ParseBool(map, "apply_apt", false)
            };
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to load proxy config state");
            return new ProxyConfigState();
        }
    }

    internal static ProxyConfigState LoadContainerProxyStateFromEnvironment(Func<string, string?> getEnv)
    {
        static string Pick(Func<string, string?> get, params string[] names)
        {
            foreach (var name in names)
            {
                var value = (get(name) ?? "").Trim();
                if (value.Length > 0) return value;
            }
            return "";
        }

        var http = Pick(getEnv, "HTTP_PROXY", "http_proxy");
        var https = Pick(getEnv, "HTTPS_PROXY", "https_proxy");
        var noProxy = Pick(getEnv, "NO_PROXY", "no_proxy");
        return new ProxyConfigState
        {
            Enabled = http.Length > 0 || https.Length > 0,
            HttpProxy = MaskProxyValue(http),
            HttpsProxy = MaskProxyValue(https),
            NoProxy = noProxy,
            ApplySystem = true,
            ApplyDocker = false,
            ApplyApt = false
        };
    }

    private static bool ParseBool(Dictionary<string, string> map, string key, bool fallback = false)
    {
        if (!map.TryGetValue(key, out var raw)) return fallback;
        return string.Equals(raw.Trim(), "true", StringComparison.OrdinalIgnoreCase);
    }

    internal void SaveProxyState(ProxyConfigState state, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        try
        {
            Directory.CreateDirectory(_dataDirectory);
            var path = GetProxyStatePath(scope);
            var sb = new StringBuilder();
            sb.AppendLine($"enabled={state.Enabled.ToString().ToLowerInvariant()}");
            sb.AppendLine($"http_proxy={state.HttpProxy}");
            sb.AppendLine($"https_proxy={state.HttpsProxy}");
            sb.AppendLine($"no_proxy={state.NoProxy}");
            sb.AppendLine($"username={state.Username}");
            sb.AppendLine($"password={state.Password}");
            sb.AppendLine($"apply_system={state.ApplySystem.ToString().ToLowerInvariant()}");
            sb.AppendLine($"apply_docker={state.ApplyDocker.ToString().ToLowerInvariant()}");
            sb.AppendLine($"apply_apt={state.ApplyApt.ToString().ToLowerInvariant()}");
            File.WriteAllText(path, sb.ToString(), new UTF8Encoding(false));
            TrySetMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to persist proxy config state");
        }
    }

    public async Task<ProxyTestResult> TestProxyAsync(ProxyTestRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var state = LoadProxyState(scope);
        if (!state.Enabled)
        {
            return new ProxyTestResult { Success = false, Message = "全局代理未启用" };
        }
        var targetUrl = string.IsNullOrWhiteSpace(request?.Url) ? "https://www.google.com/generate_204" : request!.Url!.Trim();
        if (!Uri.TryCreate(targetUrl, UriKind.Absolute, out var targetUri) ||
            (targetUri.Scheme != Uri.UriSchemeHttp && targetUri.Scheme != Uri.UriSchemeHttps))
        {
            return new ProxyTestResult { Success = false, Message = "测试地址必须为合法的 http/https URL" };
        }

        var useHttpsProxy = string.Equals(targetUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);
        var proxyRaw = useHttpsProxy && !string.IsNullOrWhiteSpace(state.HttpsProxy)
            ? state.HttpsProxy
            : (!string.IsNullOrWhiteSpace(state.HttpProxy) ? state.HttpProxy : state.HttpsProxy);
        if (string.IsNullOrWhiteSpace(proxyRaw) ||
            !Uri.TryCreate(proxyRaw, UriKind.Absolute, out var proxyUri))
        {
            return new ProxyTestResult { Success = false, Message = "未配置可用的代理地址" };
        }

        var webProxy = new WebProxy(proxyUri);
        if (!string.IsNullOrEmpty(state.Username) || !string.IsNullOrEmpty(state.Password))
        {
            webProxy.Credentials = new NetworkCredential(state.Username, state.Password);
        }

        using var handler = new SocketsHttpHandler
        {
            Proxy = webProxy,
            UseProxy = true,
            ConnectTimeout = TimeSpan.FromSeconds(8)
        };
        using var client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(10) };
        var sw = Stopwatch.StartNew();
        try
        {
            using var response = await client.GetAsync(targetUri, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            sw.Stop();
            return new ProxyTestResult
            {
                Success = response.IsSuccessStatusCode,
                StatusCode = (int)response.StatusCode,
                LatencyMs = (int)sw.ElapsedMilliseconds,
                Message = response.IsSuccessStatusCode
                    ? $"代理连通性正常 (HTTP {(int)response.StatusCode})"
                    : $"代理已连接但目标返回 HTTP {(int)response.StatusCode}"
            };
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            sw.Stop();
            return new ProxyTestResult { Success = false, LatencyMs = (int)sw.ElapsedMilliseconds, Message = "代理连通性测试超时（10s）" };
        }
        catch (Exception ex)
        {
            sw.Stop();
            var message = ex.Message;
            if (!string.IsNullOrEmpty(state.Password))
            {
                message = message.Replace(state.Password, "***", StringComparison.Ordinal);
            }
            _logger.LogInformation("Proxy connectivity test failed: {LatencyMs}ms", sw.ElapsedMilliseconds);
            return new ProxyTestResult
            {
                Success = false,
                LatencyMs = (int)sw.ElapsedMilliseconds,
                Message = "代理连通性测试失败: " + message
            };
        }
    }
}
