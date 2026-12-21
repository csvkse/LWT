using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker;

public sealed partial class DockerEngineAdapter
{
    public const string SensitiveMask = "******";
    private static readonly string[] SensitiveKeywords = ["KEY", "SECRET", "TOKEN", "PASSWORD", "PASS"];
    private static readonly HashSet<string> AllowedRestartPolicies = new(StringComparer.OrdinalIgnoreCase)
    {
        "no", "on-failure", "always", "unless-stopped"
    };

    public static bool IsSensitiveEnvName(string name)
    {
        if (string.IsNullOrEmpty(name)) return false;
        foreach (var kw in SensitiveKeywords)
        {
            if (name.Contains(kw, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    /// <summary>
    /// 合并环境变量覆盖项：基线变量保留；敏感项传空或回传掩码时保留原密文值。
    /// </summary>
    public static IReadOnlyList<string> MergeEnvValues(IReadOnlyList<string> existingEnv, IReadOnlyList<DockerEnvVar>? requested)
    {
        var ordered = new List<string>();
        var map = new Dictionary<string, string>(StringComparer.Ordinal);

        foreach (var raw in existingEnv ?? [])
        {
            if (string.IsNullOrEmpty(raw)) continue;
            var eq = raw.IndexOf('=');
            var name = eq >= 0 ? raw[..eq] : raw;
            var value = eq >= 0 ? raw[(eq + 1)..] : "";
            if (name.Length == 0) continue;
            if (!map.ContainsKey(name)) ordered.Add(name);
            map[name] = value;
        }

        if (requested != null)
        {
            foreach (var item in requested)
            {
                var name = (item.Name ?? "").Trim();
                if (name.Length == 0) continue;
                var incoming = item.Value ?? "";
                var sensitive = item.IsSensitive || IsSensitiveEnvName(name);
                var unchangedMask = incoming.Length == 0 || string.Equals(incoming, SensitiveMask, StringComparison.Ordinal);

                if (sensitive && unchangedMask && map.TryGetValue(name, out var existing))
                {
                    // 保留原密文值，绝不回显或覆盖为掩码。
                    map[name] = existing;
                }
                else
                {
                    if (!map.ContainsKey(name)) ordered.Add(name);
                    map[name] = incoming;
                }
            }
        }

        return ordered.Select(n => $"{n}={map[n]}").ToList();
    }

    public async Task<DockerContainerConfigDetail?> InspectContainerConfigAsync(string containerId, CancellationToken cancellationToken = default)
    {
        var id = (containerId ?? "").Trim();
        if (id.Length == 0) return null;
        try
        {
            var raw = await GetInspectRawAsync(id, cancellationToken);
            if (raw == null) return null;
            return ParseConfigDetail(raw.Root, raw.Config, raw.HostConfig);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "InspectContainerConfigAsync failed for {ContainerId}", id);
            return null;
        }
    }

    public async Task<ServiceActionResult> UpdateContainerResourcesAsync(
        string containerId,
        DockerUpdateResourcesRequest request,
        CancellationToken cancellationToken = default)
    {
        var id = (containerId ?? request?.ContainerId ?? "").Trim();
        if (id.Length == 0) return FailAction("容器 ID 不能为空");
        if (request == null) return FailAction("请求体不能为空");

        if (request.MemoryBytes is < 0) return FailAction("内存限额不能为负数");
        if (request.MemorySwapBytes is < -1) return FailAction("MemorySwap 不能小于 -1");
        if (request.MemorySwapBytes.HasValue && request.MemoryBytes.HasValue &&
            request.MemorySwapBytes.Value != -1 && request.MemorySwapBytes.Value < request.MemoryBytes.Value)
        {
            return FailAction("MemorySwap 必须为 -1（不限）或不小于内存限额");
        }
        if (request.NanoCpus is < 0) return FailAction("CPU 限额不能为负数");
        if (request.CpuShares is < 0) return FailAction("CpuShares 不能为负数");
        if (request.CpuShares is > 0 and < 2) return FailAction("CpuShares 合法值为 0 或 2~262144");
        if (request.PidsLimit is < -1) return FailAction("PidsLimit 不能小于 -1");
        if (request.RestartPolicy != null && !AllowedRestartPolicies.Contains(request.RestartPolicy.Name ?? ""))
        {
            return FailAction("不支持的重启策略，仅支持 no / on-failure / always / unless-stopped");
        }

        var payload = new JsonObject();
        if (request.MemoryBytes.HasValue) payload["Memory"] = request.MemoryBytes.Value;
        if (request.MemorySwapBytes.HasValue) payload["MemorySwap"] = request.MemorySwapBytes.Value;
        if (request.NanoCpus.HasValue) payload["NanoCpus"] = request.NanoCpus.Value;
        if (request.CpuShares.HasValue) payload["CpuShares"] = request.CpuShares.Value;
        if (request.PidsLimit.HasValue) payload["PidsLimit"] = request.PidsLimit.Value;
        if (request.RestartPolicy != null)
        {
            payload["RestartPolicy"] = new JsonObject
            {
                ["Name"] = request.RestartPolicy.Name ?? "no",
                ["MaximumRetryCount"] = Math.Max(0, request.RestartPolicy.MaximumRetryCount)
            };
        }

        if (payload.Count == 0) return FailAction("未提供任何需要更新的参数");

        try
        {
            using var content = new StringContent(payload.ToJsonString(), System.Text.Encoding.UTF8, "application/json");
            using var res = await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(id)}/update", content, cancellationToken);
            var body = await res.Content.ReadAsStringAsync(cancellationToken);
            if (!res.IsSuccessStatusCode)
            {
                return FailAction($"更新容器资源失败 ({(int)res.StatusCode}): {ExtractDockerError(body)}");
            }
            return new ServiceActionResult { Success = true, Message = $"容器 [{id}] 资源限额已在线热更新（未重启）", Output = body };
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "UpdateContainerResourcesAsync failed for {ContainerId}", id);
            return FailAction("更新容器资源异常: " + ex.Message);
        }
    }

    #region 内部实现

    private sealed record InspectRaw(
        string RawId,
        JsonObject Root,
        JsonObject Config,
        JsonObject HostConfig,
        DockerContainerConfigDetail Detail);

    private async Task<InspectRaw?> GetInspectRawAsync(string id, CancellationToken cancellationToken)
    {
        using var res = await _longHttpClient.GetAsync($"/containers/{Uri.EscapeDataString(id)}/json", cancellationToken);
        if (!res.IsSuccessStatusCode) return null;
        var json = await res.Content.ReadAsStringAsync(cancellationToken);
        var root = JsonNode.Parse(json) as JsonObject;
        if (root == null) return null;
        var config = root["Config"] as JsonObject ?? new JsonObject();
        var hostConfig = root["HostConfig"] as JsonObject ?? new JsonObject();
        var detail = ParseConfigDetail(root, config, hostConfig);
        return new InspectRaw(detail.Id, root, config, hostConfig, detail);
    }

    private DockerContainerConfigDetail ParseConfigDetail(JsonObject root, JsonObject config, JsonObject hostConfig)
    {
        var id = root["Id"]?.GetValue<string>() ?? "";
        var name = (root["Name"]?.GetValue<string>() ?? "").TrimStart('/');
        var image = config["Image"]?.GetValue<string>() ?? "";
        var imageId = root["Image"]?.GetValue<string>() ?? "";

        int pid = 0;
        bool running = false, paused = false, restarting = false;
        if (root["State"] is JsonObject state)
        {
            pid = GetInt(state, "Pid");
            running = GetBool(state, "Running");
            paused = GetBool(state, "Paused");
            restarting = GetBool(state, "Restarting");
        }

        var env = new List<DockerEnvVar>();
        if (config["Env"] is JsonArray envArr)
        {
            foreach (var node in envArr)
            {
                var raw = node?.GetValue<string>() ?? "";
                if (raw.Length == 0) continue;
                var eq = raw.IndexOf('=');
                var envName = eq >= 0 ? raw[..eq] : raw;
                var envValue = eq >= 0 ? raw[(eq + 1)..] : "";
                var sensitive = IsSensitiveEnvName(envName);
                env.Add(new DockerEnvVar
                {
                    Name = envName,
                    Value = sensitive ? SensitiveMask : envValue,
                    IsSensitive = sensitive
                });
            }
        }

        var ports = new List<DockerPortBinding>();
        if (hostConfig["PortBindings"] is JsonObject pbObj)
        {
            foreach (var kv in pbObj)
            {
                var key = kv.Key;
                var slash = key.IndexOf('/');
                var portStr = slash >= 0 ? key[..slash] : key;
                var proto = slash >= 0 ? key[(slash + 1)..] : "tcp";
                _ = int.TryParse(portStr, out var cPort);
                if (kv.Value is JsonArray bindings)
                {
                    foreach (var b in bindings)
                    {
                        if (b is not JsonObject bo) continue;
                        ports.Add(new DockerPortBinding
                        {
                            ContainerPort = cPort,
                            Protocol = proto,
                            HostIp = bo["HostIp"]?.GetValue<string>() ?? "",
                            HostPort = bo["HostPort"]?.GetValue<string>() ?? ""
                        });
                    }
                }
            }
        }

        var binds = new List<string>();
        if (hostConfig["Binds"] is JsonArray bindsArr)
        {
            foreach (var b in bindsArr)
            {
                var s = b?.GetValue<string>();
                if (!string.IsNullOrEmpty(s)) binds.Add(s);
            }
        }

        var devices = new List<DockerDeviceMapping>();
        if (hostConfig["Devices"] is JsonArray devArr)
        {
            foreach (var d in devArr)
            {
                if (d is not JsonObject dobj) continue;
                var hostPath = dobj["PathOnHost"]?.GetValue<string>() ?? "";
                if (hostPath.Length == 0) continue;
                devices.Add(new DockerDeviceMapping
                {
                    PathOnHost = hostPath,
                    PathInContainer = dobj["PathInContainer"]?.GetValue<string>() ?? "",
                    CgroupPermissions = dobj["CgroupPermissions"]?.GetValue<string>() ?? "rwm"
                });
            }
        }

        var restartPolicy = new DockerRestartPolicyConfig();
        if (hostConfig["RestartPolicy"] is JsonObject rpObj)
        {
            restartPolicy = new DockerRestartPolicyConfig
            {
                Name = rpObj["Name"]?.GetValue<string>() ?? "no",
                MaximumRetryCount = GetInt(rpObj, "MaximumRetryCount")
            };
        }

        long? pidsLimit = null;
        if (hostConfig["PidsLimit"] is JsonValue pidsVal && pidsVal.TryGetValue<long>(out var pl))
        {
            pidsLimit = pl;
        }

        var cmd = new List<string>();
        if (config["Cmd"] is JsonArray cmdArr)
        {
            foreach (var c in cmdArr)
            {
                var s = c?.GetValue<string>();
                if (s != null) cmd.Add(s);
            }
        }
        var entry = new List<string>();
        if (config["Entrypoint"] is JsonArray epArr)
        {
            foreach (var c in epArr)
            {
                var s = c?.GetValue<string>();
                if (s != null) entry.Add(s);
            }
        }
        else if (config["Entrypoint"] is JsonValue epVal && epVal.TryGetValue<string>(out var epStr) && epStr.Length > 0)
        {
            entry.Add(epStr);
        }

        string? mergedDir = null, upperDir = null;
        if (root["GraphDriver"] is JsonObject gd && gd["Data"] is JsonObject gdData)
        {
            mergedDir = gdData["MergedDir"]?.GetValue<string>();
            upperDir = gdData["UpperDir"]?.GetValue<string>();
        }

        return new DockerContainerConfigDetail
        {
            Id = id,
            Name = name,
            Image = image,
            ImageId = imageId,
            Pid = pid,
            Running = running,
            Paused = paused,
            Restarting = restarting,
            WorkingDir = config["WorkingDir"]?.GetValue<string>(),
            User = config["User"]?.GetValue<string>(),
            Command = cmd,
            Entrypoint = entry,
            Env = env,
            PortBindings = ports,
            Binds = binds,
            NetworkMode = hostConfig["NetworkMode"]?.GetValue<string>() ?? "",
            RestartPolicy = restartPolicy,
            MemoryBytes = GetLong(hostConfig, "Memory"),
            MemorySwapBytes = GetLong(hostConfig, "MemorySwap"),
            NanoCpus = GetLong(hostConfig, "NanoCpus"),
            CpuShares = GetLong(hostConfig, "CpuShares"),
            PidsLimit = pidsLimit,
            Privileged = GetBool(hostConfig, "Privileged"),
            Devices = devices,
            IsSelfContainer = IsSelfContainerId(id),
            MergedDir = mergedDir,
            UpperDir = upperDir
        };
    }

    private bool TryBuildRecreatePayload(InspectRaw raw, DockerRecreateContainerRequest request, out string payloadJson, out string error)
    {
        payloadJson = "";
        error = "";

        var imageRef = (string.IsNullOrWhiteSpace(request.Image) ? raw.Detail.Image : request.Image!).Trim();
        if (imageRef.Length == 0) { error = "镜像名称不能为空"; return false; }
        if (imageRef.Contains(' ') || imageRef.Any(char.IsControl)) { error = "镜像名称不合法"; return false; }

        if (request.RestartPolicy != null && !AllowedRestartPolicies.Contains(request.RestartPolicy.Name ?? ""))
        {
            error = "不支持的重启策略，仅支持 no / on-failure / always / unless-stopped";
            return false;
        }
        if (request.PortBindings != null)
        {
            foreach (var p in request.PortBindings)
            {
                if (p.ContainerPort <= 0 || p.ContainerPort > 65535)
                {
                    error = $"容器端口不合法: {p.ContainerPort}";
                    return false;
                }
                var proto = (p.Protocol ?? "tcp").Trim().ToLowerInvariant();
                if (proto is not ("tcp" or "udp" or "sctp"))
                {
                    error = $"不支持的端口协议: {p.Protocol}";
                    return false;
                }
                if (!string.IsNullOrWhiteSpace(p.HostPort) && !p.HostPort.Contains('-') &&
                    (!int.TryParse(p.HostPort, out var hp) || hp <= 0 || hp > 65535))
                {
                    error = $"宿主端口不合法: {p.HostPort}";
                    return false;
                }
            }
        }
        if (request.Devices != null && request.Devices.Any(d => string.IsNullOrWhiteSpace(d.PathOnHost)))
        {
            error = "设备映射 PathOnHost 不能为空";
            return false;
        }

        var config = (JsonObject)raw.Config.DeepClone();
        var host = (JsonObject)raw.HostConfig.DeepClone();

        config["Image"] = imageRef;

        // 若原 Hostname 为旧容器短 ID，重建后清空以使用新容器默认主机名。
        if (config["Hostname"] is JsonValue hostnameVal && hostnameVal.TryGetValue<string>(out var hostname) &&
            raw.Detail.Id.Length >= 12 &&
            string.Equals(hostname, raw.Detail.Id[..12], StringComparison.OrdinalIgnoreCase))
        {
            config.Remove("Hostname");
        }

        if (request.Env != null)
        {
            var existingRaw = new List<string>();
            if (raw.Config["Env"] is JsonArray envArr)
            {
                foreach (var n in envArr)
                {
                    var s = n?.GetValue<string>();
                    if (!string.IsNullOrEmpty(s)) existingRaw.Add(s);
                }
            }
            var merged = MergeEnvValues(existingRaw, request.Env);
            var envArray = new JsonArray();
            foreach (var e in merged) envArray.Add((JsonNode?)JsonValue.Create(e));
            config["Env"] = envArray;
        }

        if (request.PortBindings != null)
        {
            var pb = new JsonObject();
            foreach (var p in request.PortBindings)
            {
                var proto = (p.Protocol ?? "tcp").Trim().ToLowerInvariant();
                var key = $"{p.ContainerPort}/{proto}";
                var arr = pb[key] as JsonArray ?? new JsonArray();
                arr.Add((JsonNode)new JsonObject
                {
                    ["HostIp"] = p.HostIp ?? "",
                    ["HostPort"] = p.HostPort ?? ""
                });
                pb[key] = arr;
            }
            host["PortBindings"] = pb;
        }

        if (request.Binds != null)
        {
            var binds = new JsonArray();
            foreach (var b in request.Binds)
            {
                var s = (b ?? "").Trim();
                if (s.Length > 0 && !s.Contains('\r') && !s.Contains('\n')) binds.Add((JsonNode?)JsonValue.Create(s));
            }
            host["Binds"] = binds;
        }

        if (!string.IsNullOrWhiteSpace(request.NetworkMode))
        {
            host["NetworkMode"] = request.NetworkMode.Trim();
        }

        if (request.RestartPolicy != null)
        {
            host["RestartPolicy"] = new JsonObject
            {
                ["Name"] = request.RestartPolicy.Name ?? "no",
                ["MaximumRetryCount"] = Math.Max(0, request.RestartPolicy.MaximumRetryCount)
            };
        }

        if (request.Privileged.HasValue)
        {
            host["Privileged"] = request.Privileged.Value;
        }

        if (request.Devices != null)
        {
            var devices = new JsonArray();
            foreach (var d in request.Devices)
            {
                var hostPath = d.PathOnHost.Trim();
                if (hostPath.Length == 0) continue;
                devices.Add((JsonNode)new JsonObject
                {
                    ["PathOnHost"] = hostPath,
                    ["PathInContainer"] = string.IsNullOrWhiteSpace(d.PathInContainer) ? hostPath : d.PathInContainer.Trim(),
                    ["CgroupPermissions"] = string.IsNullOrWhiteSpace(d.CgroupPermissions) ? "rwm" : d.CgroupPermissions.Trim()
                });
            }
            host["Devices"] = devices;
        }

        var payload = new JsonObject();
        foreach (var kv in config)
        {
            payload[kv.Key] = kv.Value?.DeepClone();
        }
        payload["Image"] = imageRef;
        payload["HostConfig"] = host;

        payloadJson = payload.ToJsonString();
        return true;
    }


    private static string GetString(JsonObject obj, string key)
    {
        return obj[key] is JsonValue v && v.TryGetValue<string>(out var s) ? s : "";
    }

    private static bool GetBool(JsonObject obj, string key)
    {
        return obj[key] is JsonValue v && v.TryGetValue<bool>(out var b) && b;
    }

    private static int GetInt(JsonObject obj, string key)
    {
        if (obj[key] is not JsonValue v) return 0;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<long>(out var l)) return (int)l;
        return 0;
    }

    private static long GetLong(JsonObject obj, string key)
    {
        if (obj[key] is not JsonValue v) return 0;
        if (v.TryGetValue<long>(out var l)) return l;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<double>(out var d)) return (long)d;
        return 0;
    }

    private bool IsSelfContainerId(string containerId)
    {
        var normalized = (containerId ?? "").Trim().ToLowerInvariant();
        if (normalized.Length == 0) return false;
        IReadOnlyCollection<string> tokens;
        try
        {
            tokens = _selfIdsProvider() ?? [];
        }
        catch
        {
            tokens = [];
        }
        foreach (var raw in tokens)
        {
            var token = (raw ?? "").Trim().ToLowerInvariant();
            if (token.Length == 0) continue;
            if (string.Equals(token, normalized, StringComparison.Ordinal)) return true;
            if (token.Length >= 12 && normalized.Length >= 12 && token.All(Uri.IsHexDigit))
            {
                if (normalized.StartsWith(token, StringComparison.Ordinal) ||
                    token.StartsWith(normalized, StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static IReadOnlyCollection<string> ReadSelfContainerIds()
    {
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void AddHostToken(string? value)
        {
            var v = (value ?? "").Trim();
            if (v.Length == 0) return;
            if (v.Length >= 12 && v.All(Uri.IsHexDigit))
            {
                ids.Add(v);
            }
        }

        AddHostToken(Environment.MachineName);
        AddHostToken(Environment.GetEnvironmentVariable("HOSTNAME"));
        try
        {
            if (File.Exists("/etc/hostname"))
            {
                AddHostToken(File.ReadAllText("/etc/hostname").Trim());
            }
        }
        catch { }

        try
        {
            if (File.Exists("/proc/self/cgroup"))
            {
                var cgroup = File.ReadAllText("/proc/self/cgroup");
                foreach (Match m in Regex.Matches(cgroup, @"(?:docker|containers|libpod)[/-]([0-9a-fA-F]{12,64})"))
                {
                    ids.Add(m.Groups[1].Value);
                }
            }
        }
        catch { }

        try
        {
            if (File.Exists("/proc/self/mountinfo"))
            {
                var mountInfo = File.ReadAllText("/proc/self/mountinfo");
                foreach (Match m in Regex.Matches(mountInfo, @"/containers/([0-9a-fA-F]{64})/"))
                {
                    ids.Add(m.Groups[1].Value);
                }
            }
        }
        catch { }

        return ids.ToList();
    }

    #endregion
}
