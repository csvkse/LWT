using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

/// <summary>
/// 磁盘分区与格式化（L3 极高危）：服务端强制白名单 + 实时 lsblk 复核防误删。
/// </summary>
public sealed partial class DiskOpsAdapter
{
    private static readonly Regex DiskPathRegex = new(
        @"^/dev/(sd[a-z]+|vd[a-z]+|nvme\d+n\d+)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex PartitionPathRegex = new(
        @"^/dev/(sd[a-z]+\d+|vd[a-z]+\d+|nvme\d+n\d+p\d+)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex VolumeLabelRegex = new(
        @"^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    public static readonly IReadOnlyList<string> AllowedFileSystems = ["ext4", "xfs", "btrfs", "exfat", "ntfs"];

    public static bool IsValidDiskPath(string? path)
        => DiskPathRegex.IsMatch((path ?? "").Trim());

    public static bool IsValidPartitionPath(string? path)
        => PartitionPathRegex.IsMatch((path ?? "").Trim());

    public static bool IsAllowedFileSystem(string? fileSystem)
    {
        var fs = (fileSystem ?? "").Trim().ToLowerInvariant();
        foreach (var allowed in AllowedFileSystems)
        {
            if (string.Equals(fs, allowed, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    public static bool IsValidVolumeLabel(string? label)
    {
        var value = (label ?? "").Trim();
        if (value.Length == 0) return true;
        return VolumeLabelRegex.IsMatch(value);
    }

    private static DiskBlockDevice? FindByFullPath(IReadOnlyList<DiskBlockDevice> devices, string fullPath)
    {
        var target = (fullPath ?? "").Trim();
        var shortName = target.StartsWith("/dev/", StringComparison.Ordinal) ? target[5..] : target;
        foreach (var d in devices)
        {
            if (string.Equals(d.Path, target, StringComparison.Ordinal) ||
                string.Equals(d.KName, shortName, StringComparison.Ordinal))
            {
                return d;
            }
            var child = FindByFullPath(d.Children, target);
            if (child is not null) return child;
        }
        return null;
    }

    private static DiskBlockDevice? FindParentDisk(IReadOnlyList<DiskBlockDevice> devices, DiskBlockDevice node)
    {
        foreach (var d in devices)
        {
            foreach (var c in d.Children)
            {
                if (ReferenceEquals(c, node) || string.Equals(c.KName, node.KName, StringComparison.Ordinal))
                {
                    return d;
                }
            }
        }
        return null;
    }

    private static bool HasAnyMountedOrProtected(DiskBlockDevice node)
    {
        if (node.IsMounted || !string.IsNullOrWhiteSpace(node.MountPoint)) return true;
        if (IsProtectedMountPoint(node.MountPoint)) return true;
        foreach (var child in node.Children)
        {
            if (child.IsMounted || !string.IsNullOrWhiteSpace(child.MountPoint) ||
                IsProtectedMountPoint(child.MountPoint))
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>
    /// 整盘分区安全护栏：目标必须是真实存在的非系统盘，本身及所有子分区均未挂载，
    /// 且不涉及根盘 / boot / Docker 数据盘 / LWT 数据盘。
    /// </summary>
    public static bool TryValidateDiskPartitionTarget(
        IReadOnlyList<DiskBlockDevice> devices,
        string device,
        out string error)
    {
        error = "";
        var path = (device ?? "").Trim();
        if (!IsValidDiskPath(path))
        {
            error = "设备路径不合法：仅允许 /dev/sdX、/dev/vdX 或 /dev/nvmeXnY 形式";
            return false;
        }

        var node = FindByFullPath(devices, path);
        if (node is null)
        {
            error = $"未在块设备拓扑中找到设备 [{path}]";
            return false;
        }
        if (!string.Equals(node.Type, "disk", StringComparison.Ordinal))
        {
            error = $"目标 [{path}] 不是整盘设备，禁止执行分区操作";
            return false;
        }
        if (node.IsSystemDisk)
        {
            error = $"设备 [{path}] 属于系统盘/根盘/受保护数据盘，禁止分区";
            return false;
        }
        if (HasAnyMountedOrProtected(node))
        {
            error = $"设备 [{path}] 或其子分区当前已挂载，禁止执行分区操作（请先卸载）";
            return false;
        }
        foreach (var child in node.Children)
        {
            if (child.IsSystemDisk)
            {
                error = $"设备 [{path}] 存在受保护子分区，禁止执行分区操作";
                return false;
            }
        }
        return true;
    }

    /// <summary>
    /// 分区格式化安全护栏：目标必须是真实存在的非系统分区且未挂载，其父盘不能是系统盘。
    /// </summary>
    public static bool TryValidateDiskFormatTarget(
        IReadOnlyList<DiskBlockDevice> devices,
        string device,
        out string error)
    {
        error = "";
        var path = (device ?? "").Trim();
        if (!IsValidPartitionPath(path))
        {
            error = "分区路径不合法：仅允许 /dev/sdXN、/dev/vdXN 或 /dev/nvmeXnYpN 形式";
            return false;
        }

        var node = FindByFullPath(devices, path);
        if (node is null)
        {
            error = $"未在块设备拓扑中找到分区 [{path}]";
            return false;
        }
        if (!string.Equals(node.Type, "part", StringComparison.Ordinal))
        {
            error = $"目标 [{path}] 不是分区设备，禁止执行格式化操作";
            return false;
        }
        if (node.IsSystemDisk || IsProtectedMountPoint(node.MountPoint))
        {
            error = $"分区 [{path}] 属于系统/根/boot/Docker/LWT 数据盘，禁止格式化";
            return false;
        }
        if (node.IsMounted || !string.IsNullOrWhiteSpace(node.MountPoint))
        {
            error = $"分区 [{path}] 当前已挂载，禁止格式化（请先卸载）";
            return false;
        }
        var parent = FindParentDisk(devices, node);
        if (parent is not null && (parent.IsSystemDisk || IsProtectedMountPoint(parent.MountPoint)))
        {
            error = $"分区 [{path}] 所在磁盘属于系统/受保护磁盘，禁止格式化";
            return false;
        }
        return true;
    }

    public static string BuildPartitionCommand(string tool, string device, int? sizeMb)
    {
        if (string.Equals(tool, "sgdisk", StringComparison.Ordinal))
        {
            return BuildSgdiskCommand(device, sizeMb);
        }
        return BuildPartedCommand(device, sizeMb);
    }

    public static string BuildFormatCommand(string fileSystem, string device, string? label)
    {
        var fs = (fileSystem ?? "").Trim().ToLowerInvariant();
        var lbl = (label ?? "").Trim();
        var labelArg = lbl.Length > 0 ? $" -L {ShellQuote(lbl)}" : "";
        return fs switch
        {
            "ext4" => $"mkfs.ext4 -F{labelArg} {device}",
            "xfs" => $"mkfs.xfs -f{labelArg} {device}",
            "btrfs" => $"mkfs.btrfs -f{labelArg} {device}",
            "exfat" => lbl.Length > 0 ? $"mkfs.exfat -n {ShellQuote(lbl)} {device}" : $"mkfs.exfat {device}",
            "ntfs" => $"mkfs.ntfs -Q -F{labelArg} {device}",
            _ => ""
        };
    }

    public async Task<ServiceActionResult> PartitionAsync(DiskPartitionRequest request, CancellationToken cancellationToken = default)
    {
        if (request == null) return Fail("请求体不能为空");
        var device = (request.Device ?? "").Trim();
        if (!IsValidDiskPath(device))
        {
            return Fail("设备路径不合法：仅允许 /dev/sdX、/dev/vdX 或 /dev/nvmeXnY 形式");
        }
        var table = (request.PartitionTable ?? "gpt").Trim().ToLowerInvariant();
        if (!string.Equals(table, "gpt", StringComparison.Ordinal))
        {
            return Fail("仅支持创建 GPT 分区表");
        }
        if (request.SizeMb is <= 0)
        {
            return Fail("分区大小 SizeMb 必须为正整数");
        }
        if (!OperatingSystem.IsLinux())
        {
            return Fail("仅支持 Linux 宿主环境执行磁盘分区");
        }

        var topology = await GetTopologyAsync(cancellationToken);
        if (!topology.IsSupported)
        {
            return Fail("无法读取块设备拓扑，禁止执行分区操作" + (topology.Message.Length > 0 ? "：" + topology.Message : ""));
        }
        if (!TryValidateDiskPartitionTarget(topology.Devices, device, out var validationError))
        {
            return Fail(validationError);
        }

        var detect = await ExecuteHostCommandAsync("command -v parted || command -v sgdisk", 5, cancellationToken);
        var detected = (detect.StandardOutput ?? "").Trim();
        if ((detect.ExitCode ?? 1) != 0 || detected.Length == 0)
        {
            return Fail("宿主机缺失 parted / sgdisk 分区工具，无法执行磁盘分区");
        }
        var tool = detected.Contains("parted", StringComparison.Ordinal) ? "parted" : "sgdisk";
        var command = tool == "parted"
            ? BuildPartedCommand(device, request.SizeMb)
            : BuildSgdiskCommand(device, request.SizeMb);
        var res = await ExecuteHostCommandAsync(command, 120, cancellationToken);
        if (!res.Started || res.ExitCode == 127)
        {
            return Fail($"宿主机缺失 {tool} 分区工具，无法执行磁盘分区");
        }
        if (res.ExitCode != 0)
        {
            var detail = string.IsNullOrWhiteSpace(res.ErrorOutput) ? res.StandardOutput.Trim() : res.ErrorOutput.Trim();
            return Fail($"磁盘分区失败: {detail}");
        }
        return Ok($"已为设备 {device} 创建 GPT 分区表并新建分区" + (request.SizeMb is > 0 ? $"（{request.SizeMb.Value} MiB）" : "（占用剩余空间）"), res.StandardOutput);
    }

    private static string BuildPartedCommand(string device, int? sizeMb)
    {
        var end = sizeMb is > 0 ? $"{sizeMb.Value + 1}MiB" : "100%";
        return $"parted -s {device} mklabel gpt mkpart primary 1MiB {end}";
    }

    private static string BuildSgdiskCommand(string device, int? sizeMb)
    {
        var end = sizeMb is > 0 ? $"+{sizeMb.Value}M" : "0";
        return $"sgdisk -o {device} && sgdisk -n 1:0:{end} -t 1:8300 {device}";
    }

    public async Task<ServiceActionResult> FormatAsync(DiskFormatRequest request, CancellationToken cancellationToken = default)
    {
        if (request == null) return Fail("请求体不能为空");
        var device = (request.Device ?? "").Trim();
        var fs = (request.FileSystem ?? "").Trim().ToLowerInvariant();
        if (!IsValidPartitionPath(device))
        {
            return Fail("分区路径不合法：仅允许 /dev/sdXN、/dev/vdXN 或 /dev/nvmeXnYpN 形式");
        }
        if (!IsAllowedFileSystem(fs))
        {
            return Fail("文件系统不在白名单内：仅支持 ext4 / xfs / btrfs / exfat / ntfs");
        }
        if (!IsValidVolumeLabel(request.Label))
        {
            return Fail("卷标不合法：仅允许字母数字与 _ . -，长度不超过 32 字符");
        }
        if (!OperatingSystem.IsLinux())
        {
            return Fail("仅支持 Linux 宿主环境执行分区格式化");
        }

        var topology = await GetTopologyAsync(cancellationToken);
        if (!topology.IsSupported)
        {
            return Fail("无法读取块设备拓扑，禁止执行格式化操作" + (topology.Message.Length > 0 ? "：" + topology.Message : ""));
        }
        if (!TryValidateDiskFormatTarget(topology.Devices, device, out var validationError))
        {
            return Fail(validationError);
        }

        var labelArg = string.IsNullOrWhiteSpace(request.Label) ? "" : $" -L {ShellQuote(request.Label.Trim())}";
        var command = fs switch
        {
            "ext4" => $"mkfs.ext4 -F{labelArg} {device}",
            "xfs" => $"mkfs.xfs -f{labelArg} {device}",
            "btrfs" => $"mkfs.btrfs -f{labelArg} {device}",
            "exfat" => string.IsNullOrWhiteSpace(request.Label)
                ? $"mkfs.exfat {device}"
                : $"mkfs.exfat -n {ShellQuote(request.Label.Trim())} {device}",
            "ntfs" => $"mkfs.ntfs -Q -F{labelArg} {device}",
            _ => ""
        };
        var res = await ExecuteHostCommandAsync(command, 300, cancellationToken);
        if (!res.Started || res.ExitCode == 127)
        {
            return Fail($"宿主机缺失 mkfs.{fs} 工具，无法执行格式化");
        }
        if (res.ExitCode != 0)
        {
            var detail = string.IsNullOrWhiteSpace(res.ErrorOutput) ? res.StandardOutput.Trim() : res.ErrorOutput.Trim();
            return Fail($"格式化失败: {detail}");
        }
        return Ok($"已将分区 {device} 格式化为 {fs}" + (string.IsNullOrWhiteSpace(request.Label) ? "" : $"（卷标 {request.Label.Trim()}）"), res.StandardOutput);
    }
}
