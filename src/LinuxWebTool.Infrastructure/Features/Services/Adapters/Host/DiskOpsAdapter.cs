using System.Globalization;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

/// <summary>
/// 磁盘块设备拓扑与 SMART 体检适配器（lsblk -j / smartctl -j / 安全挂载卸载）。
/// 全部宿主命令通过 ShellExecutor 的 host 目标（nsenter）穿透执行。
/// </summary>
public sealed partial class DiskOpsAdapter : IDiskOpsAdapter
{
    private readonly IShellExecutor _shellExecutor;
    private readonly ILogger<DiskOpsAdapter> _logger;

    public DiskOpsAdapter(IShellExecutor shellExecutor, ILogger<DiskOpsAdapter> logger)
    {
        _shellExecutor = shellExecutor;
        _logger = logger;
    }

    private Task<ShellResult> ExecuteHostCommandAsync(string commandText, int timeoutSeconds = 10, CancellationToken cancellationToken = default)
    {
        return _shellExecutor.ExecuteAsync(new ShellRequest
        {
            CommandText = commandText,
            Target = "host",
            TimeoutSeconds = timeoutSeconds
        }, cancellationToken);
    }

    private static string ShellQuote(string value) => "'" + value.Replace("'", "'\\''") + "'";

    private static ServiceActionResult Fail(string message) => new() { Success = false, Message = message };
    private static ServiceActionResult Ok(string message, string? output = null) => new() { Success = true, Message = message, Output = output };

    /// <summary>
    /// 设备短名校验：仅允许字母数字与 _ . -，禁止 /、..、空白与 shell 元字符。
    /// </summary>
    public static bool IsSafeDeviceName(string? device)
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

    public static bool TryNormalizeDevice(string? raw, out string device, out string error)
    {
        device = "";
        error = "";
        var value = (raw ?? "").Trim();
        if (value.StartsWith("/dev/", StringComparison.Ordinal)) value = value[5..];
        if (!IsSafeDeviceName(value))
        {
            error = "设备名不合法：仅允许安全短名（如 sda1 / nvme0n1p1），禁止路径与特殊字符";
            return false;
        }
        device = value;
        return true;
    }

    private static readonly string[] ProtectedMountPoints =
    [
        "/", "/boot", "/boot/efi", "/usr", "/var", "/var/lib/docker", "/data", "/data/lwt", "/app/data"
    ];

    /// <summary>
    /// 系统/根/Docker/LWT 数据卷挂载点保护：卸载这些挂载点一律拒绝。
    /// </summary>
    public static bool IsProtectedMountPoint(string? mountPoint)
    {
        var mp = (mountPoint ?? "").Trim();
        if (mp.Length == 0) return false;
        while (mp.Length > 1 && mp.EndsWith('/')) mp = mp[..^1];
        foreach (var p in ProtectedMountPoints)
        {
            if (string.Equals(mp, p, StringComparison.Ordinal)) return true;
        }
        return mp.StartsWith("/boot/", StringComparison.Ordinal) ||
               mp.StartsWith("/var/lib/docker/", StringComparison.Ordinal) ||
               mp.StartsWith("/data/lwt/", StringComparison.Ordinal);
    }

    public static bool IsValidMountPointPath(string? mountPoint)
    {
        var mp = (mountPoint ?? "").Trim();
        if (mp.Length == 0 || mp.Length > 256) return false;
        if (!mp.StartsWith('/') || mp == "/" || mp.Contains("..", StringComparison.Ordinal)) return false;
        foreach (var ch in mp)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch != '/' && ch != '.' && ch != '_' && ch != '-') return false;
        }
        return true;
    }

    /// <summary>
    /// 解析 lsblk -J 输出为块设备树，并标注系统盘/已挂载状态。
    /// </summary>
    public static IReadOnlyList<DiskBlockDevice> ParseLsblkTopology(string? json)
    {
        var raw = (json ?? "").Trim();
        if (raw.Length == 0) return [];
        using var doc = JsonDocument.Parse(raw);
        if (doc.RootElement.ValueKind != JsonValueKind.Object) return [];
        if (!doc.RootElement.TryGetProperty("blockdevices", out var devices) ||
            devices.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var result = new List<DiskBlockDevice>();
        foreach (var el in devices.EnumerateArray())
        {
            if (el.ValueKind != JsonValueKind.Object) continue;
            result.Add(BuildDevice(el, ""));
        }
        return result;
    }

    private static DiskBlockDevice BuildDevice(JsonElement element, string parentKName)
    {
        var children = new List<DiskBlockDevice>();
        var childHasSystem = false;
        if (element.TryGetProperty("children", out var ch) && ch.ValueKind == JsonValueKind.Array)
        {
            foreach (var c in ch.EnumerateArray())
            {
                if (c.ValueKind != JsonValueKind.Object) continue;
                var child = BuildDevice(c, GetString(element, "kname"));
                if (child.IsSystemDisk) childHasSystem = true;
                children.Add(child);
            }
        }

        var mountPoint = GetString(element, "mountpoint");
        var isSystemMount = IsProtectedMountPoint(mountPoint);
        var isSystemDisk = isSystemMount || childHasSystem;

        return new DiskBlockDevice
        {
            Name = GetString(element, "name"),
            KName = GetString(element, "kname"),
            Path = GetString(element, "path"),
            Type = GetString(element, "type"),
            SizeBytes = GetLong(element, "size"),
            FsType = GetString(element, "fstype"),
            Uuid = GetString(element, "uuid"),
            MountPoint = mountPoint,
            Model = GetString(element, "model"),
            Serial = GetString(element, "serial"),
            Rotational = GetBool(element, "rota"),
            Transport = GetString(element, "tran"),
            Removable = GetBool(element, "rm"),
            ParentKName = parentKName.Length > 0 ? parentKName : GetString(element, "pkname"),
            IsSystemDisk = isSystemDisk,
            IsMounted = mountPoint.Length > 0,
            Children = children
        };
    }

    private static string GetString(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var p)) return "";
        return p.ValueKind switch
        {
            JsonValueKind.String => (p.GetString() ?? "").Trim(),
            JsonValueKind.Number => p.GetRawText(),
            JsonValueKind.True => "true",
            JsonValueKind.False => "false",
            _ => ""
        };
    }

    private static long GetLong(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var p)) return 0;
        if (p.ValueKind == JsonValueKind.Number && p.TryGetInt64(out var n)) return n;
        if (p.ValueKind == JsonValueKind.String &&
            long.TryParse(p.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
        {
            return parsed;
        }
        return 0;
    }

    private static bool GetBool(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var p)) return false;
        return p.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.String => string.Equals(p.GetString(), "true", StringComparison.OrdinalIgnoreCase),
            JsonValueKind.Number => p.TryGetInt64(out var n) && n != 0,
            _ => false
        };
    }

    public async Task<DiskTopologyResponse> GetTopologyAsync(CancellationToken cancellationToken = default)
    {
        if (!OperatingSystem.IsLinux())
        {
            return new DiskTopologyResponse { IsSupported = false, Message = "仅支持 Linux 宿主环境读取磁盘拓扑" };
        }

        var cmd = "lsblk -J -b -o NAME,KNAME,PATH,TYPE,SIZE,FSTYPE,UUID,MOUNTPOINT,MODEL,SERIAL,ROTA,TRAN,RM,PKNAME";
        var res = await ExecuteHostCommandAsync(cmd, 8, cancellationToken);
        if (res.ExitCode != 0 || string.IsNullOrWhiteSpace(res.StandardOutput))
        {
            _logger.LogWarning("lsblk failed with code {Code}: {Err}", res.ExitCode, res.ErrorOutput);
            return new DiskTopologyResponse
            {
                IsSupported = false,
                Message = "读取块设备拓扑失败: " + (string.IsNullOrWhiteSpace(res.ErrorOutput) ? "lsblk 无输出" : res.ErrorOutput.Trim())
            };
        }
        try
        {
            var devices = ParseLsblkTopology(res.StandardOutput);
            return new DiskTopologyResponse { Devices = devices, IsSupported = true };
        }
        catch (JsonException ex)
        {
            _logger.LogWarning(ex, "Failed to parse lsblk JSON output");
            return new DiskTopologyResponse { IsSupported = false, Message = "解析 lsblk JSON 失败" };
        }
    }

    /// <summary>
    /// 解析 smartctl -j 输出；未安装或虚拟盘不支持时返回 Supported=false 与可读提示。
    /// </summary>
    public static DiskSmartInfo ParseSmartctlOutput(string device, string? stdout, string? stderr, int exitCode)
    {
        var info = new DiskSmartInfo
        {
            Device = device,
            ExitCode = exitCode,
            Supported = false
        };
        var raw = (stdout ?? "").Trim();
        if (raw.Length == 0)
        {
            var err = (stderr ?? "").Trim();
            var msg = exitCode == 127 || err.Contains("not found", StringComparison.OrdinalIgnoreCase)
                ? "宿主机未安装 smartctl，无法进行 SMART 健康体检"
                : "设备不支持 SMART 或无法读取 SMART 信息" + (err.Length > 0 ? "：" + err : "");
            return info with { Message = msg };
        }

        try
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return info with { Message = "SMART 输出格式无法识别" };
            }

            var model = GetString(root, "model_name");
            if (model.Length == 0) model = GetString(root, "scsi_model_name");
            if (model.Length == 0) model = GetString(root, "device_model");
            var serial = GetString(root, "serial_number");
            if (serial.Length == 0) serial = GetString(root, "scsi_serial_number");

            long? capacity = null;
            if (root.TryGetProperty("user_capacity", out var cap) && cap.ValueKind == JsonValueKind.Object)
            {
                var bytes = GetLong(cap, "bytes");
                if (bytes > 0) capacity = bytes;
            }

            double? temperature = null;
            if (root.TryGetProperty("temperature", out var temp) && temp.ValueKind == JsonValueKind.Object)
            {
                if (temp.TryGetProperty("current", out var cur))
                {
                    if (cur.ValueKind == JsonValueKind.Number && cur.TryGetDouble(out var t)) temperature = t;
                    else if (cur.ValueKind == JsonValueKind.String &&
                             double.TryParse(cur.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var ts))
                    {
                        temperature = ts;
                    }
                }
            }

            long? powerOnHours = null;
            if (root.TryGetProperty("power_on_time", out var pot) && pot.ValueKind == JsonValueKind.Object)
            {
                if (pot.TryGetProperty("hours", out var h) && h.ValueKind == JsonValueKind.Number &&
                    h.TryGetInt64(out var hours))
                {
                    powerOnHours = hours;
                }
            }

            var healthStatus = "";
            bool? passed = null;
            if (root.TryGetProperty("smart_status", out var ss) && ss.ValueKind == JsonValueKind.Object &&
                ss.TryGetProperty("passed", out var passedEl) &&
                (passedEl.ValueKind == JsonValueKind.True || passedEl.ValueKind == JsonValueKind.False))
            {
                passed = passedEl.GetBoolean();
                healthStatus = passed.Value ? "PASSED" : "FAILED";
            }

            var attributes = new List<DiskSmartAttribute>();
            if (root.TryGetProperty("ata_smart_attributes", out var ata) && ata.ValueKind == JsonValueKind.Object &&
                ata.TryGetProperty("table", out var table) && table.ValueKind == JsonValueKind.Array)
            {
                foreach (var attr in table.EnumerateArray())
                {
                    if (attr.ValueKind != JsonValueKind.Object) continue;
                    var rawString = "";
                    if (attr.TryGetProperty("raw", out var rawEl) && rawEl.ValueKind == JsonValueKind.Object)
                    {
                        rawString = GetString(rawEl, "string");
                        if (rawString.Length == 0) rawString = GetString(rawEl, "value");
                    }
                    attributes.Add(new DiskSmartAttribute
                    {
                        Id = (int)GetLong(attr, "id"),
                        Name = GetString(attr, "name"),
                        Value = (int)GetLong(attr, "value"),
                        Worst = (int)GetLong(attr, "worst"),
                        Threshold = (int)GetLong(attr, "thresh"),
                        Raw = rawString,
                        Failing = attr.TryGetProperty("when_failed", out var wf) &&
                                  wf.ValueKind == JsonValueKind.String &&
                                  !string.IsNullOrWhiteSpace(wf.GetString())
                    });
                }
            }

            if (passed is null && attributes.Count == 0)
            {
                var suggestion = GetString(root, "smart_support");
                var msg = suggestion.Length == 0 && root.TryGetProperty("smart_support", out var sup) &&
                          sup.ValueKind == JsonValueKind.Object &&
                          sup.TryGetProperty("available", out var avail) && avail.ValueKind == JsonValueKind.False
                    ? "该设备不支持 SMART 健康体检（常见于虚拟机虚拟磁盘）"
                    : "设备未返回 SMART 健康状态或属性信息（可能为虚拟机虚拟磁盘）";
                return info with
                {
                    Model = model,
                    Serial = serial,
                    CapacityBytes = capacity,
                    Attributes = attributes,
                    Message = msg
                };
            }

            return new DiskSmartInfo
            {
                Device = device,
                Supported = true,
                Healthy = passed ?? attributes.All(a => !a.Failing),
                HealthStatus = healthStatus.Length > 0
                    ? healthStatus
                    : (attributes.Any(a => a.Failing) ? "FAILED" : "PASSED"),
                Model = model,
                Serial = serial,
                CapacityBytes = capacity,
                TemperatureCelsius = temperature,
                PowerOnHours = powerOnHours,
                Attributes = attributes,
                ExitCode = exitCode,
                Message = ""
            };
        }
        catch (JsonException)
        {
            return info with { Message = "解析 smartctl JSON 输出失败" };
        }
    }

    public async Task<DiskSmartInfo> GetSmartAsync(string device, CancellationToken cancellationToken = default)
    {
        if (!TryNormalizeDevice(device, out var dev, out var error))
        {
            return new DiskSmartInfo { Device = device ?? "", Supported = false, Message = error };
        }
        if (!OperatingSystem.IsLinux())
        {
            return new DiskSmartInfo { Device = dev, Supported = false, Message = "仅支持 Linux 宿主环境执行 SMART 体检" };
        }

        var res = await ExecuteHostCommandAsync($"smartctl -j -H -A -i /dev/{dev}", 15, cancellationToken);
        // smartctl 退出码为位掩码：0/4/8 等均可能包含有效 JSON；127 表示命令不存在。
        if (res.ExitCode == 127 || !res.Started)
        {
            return new DiskSmartInfo
            {
                Device = dev,
                Supported = false,
                ExitCode = res.ExitCode ?? -1,
                Message = "宿主机未安装 smartctl，无法进行 SMART 健康体检"
            };
        }
        return ParseSmartctlOutput(dev, res.StandardOutput, res.ErrorOutput, res.ExitCode ?? -1);
    }

    public async Task<ServiceActionResult> MountToggleAsync(DiskMountToggleRequest request, CancellationToken cancellationToken = default)
    {
        if (request == null) return Fail("请求体不能为空");
        if (!TryNormalizeDevice(request.Device, out var device, out var deviceError))
        {
            return Fail(deviceError);
        }
        var action = (request.Action ?? "").Trim().ToLowerInvariant();
        if (action is not ("mount" or "unmount"))
        {
            return Fail("仅支持 mount / unmount 动作");
        }

        var mountPoint = (request.MountPoint ?? "").Trim();
        if (action == "mount")
        {
            if (!IsValidMountPointPath(mountPoint))
            {
                return Fail("挂载点必须为合法绝对路径且不能为根路径或包含 ..");
            }
            if (IsProtectedMountPoint(mountPoint))
            {
                return Fail($"挂载点 [{mountPoint}] 受系统保护，禁止覆盖挂载");
            }
        }
        else
        {
            if (mountPoint.Length > 0 && IsProtectedMountPoint(mountPoint))
            {
                return Fail($"挂载点 [{mountPoint}] 属于系统/根/Docker/LWT 数据卷保护范围，禁止卸载");
            }
            if (mountPoint.Length > 0 && !IsValidMountPointPath(mountPoint))
            {
                return Fail("挂载点路径不合法");
            }
        }

        if (!OperatingSystem.IsLinux())
        {
            return Fail("仅支持 Linux 宿主环境执行挂载/卸载");
        }

        if (action == "unmount" && mountPoint.Length == 0)
        {
            var topology = await GetTopologyAsync(cancellationToken);
            var node = FindNode(topology.Devices, device);
            if (node is null)
            {
                return Fail($"未找到设备 [{device}]");
            }
            if (!node.IsMounted)
            {
                return Fail($"设备 [{device}] 当前未挂载");
            }
            mountPoint = node.MountPoint;
            if (IsProtectedMountPoint(mountPoint))
            {
                return Fail($"挂载点 [{mountPoint}] 属于系统/根/Docker/LWT 数据卷保护范围，禁止卸载");
            }
        }

        if (action == "mount")
        {
            var topology = await GetTopologyAsync(cancellationToken);
            var node = FindNode(topology.Devices, device);
            if (node is null)
            {
                return Fail($"未找到设备 [{device}]");
            }
            if (node.Type is "disk")
            {
                return Fail("目标为整盘设备，禁止直接挂载（请选择具体分区）");
            }
            if (node.IsMounted)
            {
                return Fail($"设备 [{device}] 已挂载于 [{node.MountPoint}]");
            }
        }

        var command = action == "mount"
            ? $"mkdir -p {ShellQuote(mountPoint)} && mount /dev/{device} {ShellQuote(mountPoint)}"
            : $"umount {ShellQuote(mountPoint)}";
        var res = await ExecuteHostCommandAsync(command, 30, cancellationToken);
        if (res.ExitCode != 0)
        {
            var detail = string.IsNullOrWhiteSpace(res.ErrorOutput) ? res.StandardOutput.Trim() : res.ErrorOutput.Trim();
            return Fail((action == "mount" ? "挂载失败: " : "卸载失败: ") + detail);
        }
        return Ok(action == "mount"
            ? $"设备 /dev/{device} 已挂载至 {mountPoint}"
            : $"挂载点 {mountPoint} 已卸载");
    }

    private static DiskBlockDevice? FindNode(IReadOnlyList<DiskBlockDevice> devices, string device)
    {
        foreach (var d in devices)
        {
            if (string.Equals(d.KName, device, StringComparison.Ordinal) ||
                string.Equals(d.Name, device, StringComparison.Ordinal))
            {
                return d;
            }
            var child = FindNode(d.Children, device);
            if (child is not null) return child;
        }
        return null;
    }
}
