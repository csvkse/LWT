using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.WebHost.Features.Services.Routes;

public partial class ServicesController
{
    /// <summary>
    /// 高危操作风险画像映射（供 ops/prepare 与单测使用）。
    /// </summary>
    public static (HighRiskLevel Risk, string? TypedTarget, string Preview) ResolveRiskProfile(
        string action,
        string target,
        JsonElement? requestParams = null,
        ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var profile = ResolveRiskProfileCore(action, target, requestParams);
        return (profile.Risk, profile.TypedTarget, ServiceTargetScopeResolver.ApplyPreviewPrefix(profile.Preview, scope));
    }

    private static (HighRiskLevel Risk, string? TypedTarget, string Preview) ResolveRiskProfileCore(
        string action,
        string target,
        JsonElement? requestParams = null)
    {
        var act = (action ?? "").Trim();
        var actionLower = act.ToLowerInvariant();
        var tgt = (target ?? "").Trim();

        if (actionLower == "host.sysctl")
        {
            return (HighRiskLevel.L2, null,
                $"高危操作预检：将按白名单写入内核参数并持久化至 /etc/sysctl.d/99-lwt.conf（目标 [{tgt}]）。");
        }

        if (actionLower is "process.signal" or "process.kill")
        {
            if (actionLower == "process.kill" || ParamsHasKillSignal(requestParams))
            {
                return (HighRiskLevel.L3, tgt,
                    $"极高危操作预检：将向进程 [{tgt}] 发送 SIGKILL（强制终止，进程状态不可恢复），执行前必须手动输入精确目标标识。");
            }
            return (HighRiskLevel.L2, null,
                $"高危操作预检：将向进程 [{tgt}] 发送信号（SIGTERM / SIGHUP），目标进程可能被终止或重载。");
        }

        if (actionLower == "memory.drop_caches")
        {
            return (HighRiskLevel.L2, null,
                $"高危操作预检：将执行 sync 并释放页缓存/dentries/inodes（drop_caches，目标 [{tgt}]），可能造成短时 IO 抖动。");
        }

        if (actionLower == "memory.swapfile")
        {
            return (HighRiskLevel.L3, tgt,
                $"极高危操作预检：将对 Swapfile [{tgt}] 执行创建/扩缩/启停操作；关闭前校验 MemAvailable > SwapUsed × 1.2 防止 OOM，执行前必须手动输入精确目标标识。");
        }

        if (actionLower == "proxy.update")
        {
            return (HighRiskLevel.L2, null,
                $"高危操作预检：将更新全局代理配置并按所选层级写入 /etc/profile.d/lwt-proxy.sh、Docker systemd drop-in 与 APT 配置（目标 [{tgt}]）。");
        }

        if (actionLower == "disk.mount_toggle")
        {
            return (HighRiskLevel.L2, null,
                $"高危操作预检：将对非系统分区 [{tgt}] 执行安全挂载/卸载，系统盘根分区、/boot、/var/lib/docker 与 LWT 数据卷强制拒绝操作。");
        }

        if (actionLower == "disk.partition")
        {
            return (HighRiskLevel.L3, tgt,
                $"极高危操作预检：将对设备 [{tgt}] 重建 GPT 分区表并创建新分区（parted/sgdisk）；服务端将实时复核该盘为非系统盘且本身及所有子分区均未挂载，执行前必须手动输入完整设备路径。");
        }

        if (actionLower == "disk.format")
        {
            return (HighRiskLevel.L3, tgt,
                $"极高危操作预检：将对分区 [{tgt}] 执行 mkfs 格式化（文件系统白名单 ext4/xfs/btrfs/exfat/ntfs），目标数据将不可恢复，执行前必须手动输入完整分区路径。");
        }

        var normalizedAction = actionLower.Replace('-', '_');
        if (normalizedAction is "packages.update_index" or "package.update_index")
        {
            return (HighRiskLevel.L1, null,
                $"低危操作预检：将刷新宿主机包管理器软件源索引（目标 [{tgt}]），不会变更已安装软件包。");
        }

        if (normalizedAction is "packages.install" or "package.install")
        {
            return (HighRiskLevel.L2, null,
                $"高危操作预检：将通过宿主机包管理器安装软件包 [{tgt}]，可能引入新依赖并变更系统软件状态。");
        }

        if (normalizedAction is "packages.upgrade" or "package.upgrade")
        {
            return (HighRiskLevel.L2, null,
                $"高危操作预检：将通过宿主机包管理器升级软件包 [{tgt}]，新版本可能改变服务行为。");
        }

        if (normalizedAction is "packages.remove" or "package.remove")
        {
            return (HighRiskLevel.L3, tgt,
                $"极高危操作预检：将卸载系统软件包 [{tgt}]（核心包 systemd/openssh/docker/libc 等强制黑名单拒绝），执行前必须手动输入精确包名。");
        }

        if (actionLower == "network.apply")
        {
            return (HighRiskLevel.L3, tgt,
                $"极高危操作预检：将修改网卡 [{tgt}] 的网络配置并启动 60 秒失联自愈看门狗（到期未确认自动回滚旧配置），执行前必须手动输入精确网卡名。");
        }

        var isL3 = actionLower.Contains("remove", StringComparison.Ordinal) ||
                   actionLower.Contains("delete", StringComparison.Ordinal) ||
                   actionLower.Contains("format", StringComparison.Ordinal) ||
                   actionLower.Contains("wipe", StringComparison.Ordinal) ||
                   actionLower.Contains("network.apply", StringComparison.Ordinal) ||
                   actionLower.Contains("kill", StringComparison.Ordinal);
        if (isL3)
        {
            return (HighRiskLevel.L3, target, $"极高危操作预检：动作 [{action}]，目标 [{target}]，执行前必须手动输入精确目标标识。");
        }

        if (actionLower is "docker.recreate" or "docker.upgrade" or "docker.rebuild")
        {
            var preview = actionLower == "docker.upgrade"
                ? $"将拉取目标容器 [{target}] 镜像最新版本并在有新版本时安全重建，失败自动回滚旧容器。"
                : $"将停止并重建容器 [{target}]，保留备份容器并在失败时自动回滚恢复旧容器。";
            return (HighRiskLevel.L2, null, preview);
        }

        return (HighRiskLevel.L2, null, $"高危操作预检：将执行动作 [{action}] 作用于目标 [{target}]。");
    }

    private static bool ParamsHasKillSignal(JsonElement? requestParams)
    {
        if (requestParams is null || requestParams.Value.ValueKind != JsonValueKind.Object) return false;
        if (!requestParams.Value.TryGetProperty("signal", out var signalEl) ||
            signalEl.ValueKind != JsonValueKind.String) return false;
        var raw = (signalEl.GetString() ?? "").Trim().ToUpperInvariant();
        if (raw.StartsWith("SIG", StringComparison.Ordinal)) raw = raw[3..];
        return raw is "KILL" or "9";
    }

    private static string BuildSysctlArgsJson(SysctlUpdateRequest r)
    {
        var o = new JsonObject();
        if (r.Values != null)
        {
            var values = new JsonObject();
            foreach (var kv in r.Values) values[kv.Key] = kv.Value;
            o["values"] = values;
        }
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildSignalArgsJson(ProcessSignalRequest r)
    {
        var o = new JsonObject { ["signal"] = (r.Signal ?? "").Trim() };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildDropCachesArgsJson(DropCachesRequest r)
    {
        var o = new JsonObject { ["level"] = r.Level };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildSwapfileArgsJson(SwapfileRequest r)
    {
        var o = new JsonObject
        {
            ["action"] = (r.Action ?? "").Trim().ToLowerInvariant(),
            ["path"] = string.IsNullOrWhiteSpace(r.Path) ? "/swapfile" : r.Path.Trim(),
            ["sizeMb"] = r.SizeMb
        };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildProxyArgsJson(ProxyConfigUpdateRequest r)
    {
        var o = new JsonObject
        {
            ["enabled"] = r.Enabled,
            ["httpProxy"] = r.HttpProxy ?? "",
            ["httpsProxy"] = r.HttpsProxy ?? "",
            ["noProxy"] = r.NoProxy ?? "",
            ["username"] = r.Username ?? "",
            ["password"] = r.Password ?? "",
            ["applySystem"] = r.ApplySystem,
            ["applyDocker"] = r.ApplyDocker,
            ["applyApt"] = r.ApplyApt,
            ["reloadDocker"] = r.ReloadDocker
        };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildDiskMountArgsJson(DiskMountToggleRequest r)
    {
        var o = new JsonObject
        {
            ["device"] = (r.Device ?? "").Trim(),
            ["action"] = (r.Action ?? "").Trim().ToLowerInvariant(),
            ["mountPoint"] = (r.MountPoint ?? "").Trim()
        };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildDiskPartitionArgsJson(DiskPartitionRequest r)
    {
        var o = new JsonObject
        {
            ["device"] = (r.Device ?? "").Trim(),
            ["partitionTable"] = (r.PartitionTable ?? "gpt").Trim().ToLowerInvariant(),
            ["sizeMb"] = r.SizeMb
        };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildDiskFormatArgsJson(DiskFormatRequest r)
    {
        var o = new JsonObject
        {
            ["device"] = (r.Device ?? "").Trim(),
            ["fileSystem"] = (r.FileSystem ?? "").Trim().ToLowerInvariant(),
            ["label"] = (r.Label ?? "").Trim()
        };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildPackageActionArgsJson(PackageActionRequest r)
    {
        var o = new JsonObject
        {
            ["action"] = LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.PackageOpsAdapter.NormalizeAction(r.Action) ?? "",
            ["packageName"] = (r.PackageName ?? "").Trim()
        };
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildNetworkApplyArgsJson(NetworkApplyRequest r)
    {
        var o = new JsonObject
        {
            ["interface"] = (r.Interface ?? "").Trim(),
            ["action"] = (r.Action ?? "").Trim().ToLowerInvariant(),
            ["ipv4Address"] = (r.Ipv4Address ?? "").Trim(),
            ["gateway"] = (r.Gateway ?? "").Trim()
        };
        var arr = new JsonArray();
        foreach (var dns in r.DnsServers ?? []) arr.Add((dns ?? "").Trim());
        o["dnsServers"] = arr;
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string NormalizeDeviceShortName(string? device)
    {
        var value = (device ?? "").Trim();
        if (value.StartsWith("/dev/", StringComparison.Ordinal)) value = value[5..];
        return value;
    }

    public static bool IsSafeDeviceShortName(string? device)
    {
        var value = device ?? "";
        if (value.Length == 0 || value.Length > 64) return false;
        if (value.Contains('/') || value.Contains("..", StringComparison.Ordinal)) return false;
        if (!char.IsAsciiLetterOrDigit(value[0]) && value[0] != '_') return false;
        foreach (var ch in value)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch != '_' && ch != '.' && ch != '-') return false;
        }
        return true;
    }

    private static string BuildRecreateArgsJson(DockerRecreateContainerRequest r)
    {
        var o = new JsonObject();
        if (r.Image != null) o["image"] = r.Image;
        if (r.Env != null)
        {
            var arr = new JsonArray();
            foreach (var e in r.Env)
            {
                arr.Add(new JsonObject
                {
                    ["name"] = e.Name,
                    ["value"] = e.Value,
                    ["isSensitive"] = e.IsSensitive
                });
            }
            o["env"] = arr;
        }
        if (r.PortBindings != null)
        {
            var arr = new JsonArray();
            foreach (var p in r.PortBindings)
            {
                arr.Add(new JsonObject
                {
                    ["containerPort"] = p.ContainerPort,
                    ["protocol"] = p.Protocol,
                    ["hostPort"] = p.HostPort,
                    ["hostIp"] = p.HostIp
                });
            }
            o["portBindings"] = arr;
        }
        if (r.Binds != null)
        {
            var arr = new JsonArray();
            foreach (var b in r.Binds) arr.Add(b);
            o["binds"] = arr;
        }
        if (r.NetworkMode != null) o["networkMode"] = r.NetworkMode;
        if (r.RestartPolicy != null)
        {
            o["restartPolicy"] = new JsonObject
            {
                ["name"] = r.RestartPolicy.Name,
                ["maximumRetryCount"] = r.RestartPolicy.MaximumRetryCount
            };
        }
        if (r.Privileged.HasValue) o["privileged"] = r.Privileged.Value;
        if (r.Devices != null)
        {
            var arr = new JsonArray();
            foreach (var d in r.Devices)
            {
                arr.Add(new JsonObject
                {
                    ["pathOnHost"] = d.PathOnHost,
                    ["pathInContainer"] = d.PathInContainer,
                    ["cgroupPermissions"] = d.CgroupPermissions
                });
            }
            o["devices"] = arr;
        }
        o["keepBackup"] = r.KeepBackup;
        o["stopTimeoutSeconds"] = r.StopTimeoutSeconds;
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private static string BuildUpgradeArgsJson(DockerUpgradeContainerRequest r)
    {
        var o = new JsonObject();
        if (r.Image != null) o["image"] = r.Image;
        o["keepBackup"] = r.KeepBackup;
        return HighRiskArgsCanonicalizer.Canonicalize(o.ToJsonString());
    }

    private IResult ConfirmFailure(HighRiskValidationResult validation)
    {
        var status = validation.ErrorCode is "EXPIRED" or "REPLAY" or "NOT_FOUND" ? 409 : 403;
        return StatusCode(status, new MessageResponse(validation.ErrorMessage));
    }

    private async Task<ServiceTargetScope> ResolveRequestScopeAsync(
        CancellationToken cancellationToken,
        ServiceTargetScope fallback = ServiceTargetScope.Host)
    {
        string? query = null;
        string? header = null;
        try
        {
            var request = HttpContext.Request;
            query = request.Query[ServiceTargetScopeResolver.QueryParameterName].FirstOrDefault();
            header = request.Headers[ServiceTargetScopeResolver.HeaderName].FirstOrDefault();
        }
        catch
        {
            // 直接调用控制器（无 HttpContext）时回退至默认作用域。
        }

        var raw = !string.IsNullOrWhiteSpace(query) ? query : header;
        var effectiveInput = string.IsNullOrWhiteSpace(raw) ? ServiceTargetScopeResolver.ToWireValue(fallback) : raw;
        var isContainer = false;
        try
        {
            var env = await orchestrator.GetEnvironmentAsync(cancellationToken);
            isContainer = env.IsDockerContainer;
        }
        catch
        {
        }
        return ServiceTargetScopeResolver.Resolve(effectiveInput, null, isContainer);
    }

    private string GetCurrentUserId()
    {
        var sub = User?.FindFirst("sub")?.Value
                  ?? User?.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value
                  ?? User?.Identity?.Name;
        return string.IsNullOrWhiteSpace(sub) ? "anonymous" : sub;
    }
}
