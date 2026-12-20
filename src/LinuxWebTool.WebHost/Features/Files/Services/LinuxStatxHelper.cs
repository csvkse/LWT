using System.Runtime.InteropServices;

namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>
/// Linux 原生 statx(2) / chmod(2) / lchown(2) 轻量封装（Native AOT 零外部库依赖）。
/// 使用显式 256 字节 ABI 布局，在 glibc / Alpine musl / x64 / arm64 上保持一致。
/// </summary>
internal static class LinuxStatxHelper
{
    private const string LibC = "libc";
    private const int AT_FDCWD = -100;
    private const int AT_SYMLINK_NOFOLLOW = 0x100;
    private const uint STATX_BASIC_STATS = 0x000007ff;
    private const uint STATX_BTIME = 0x00000800;

    internal readonly record struct StatxInfo(
        uint Mask,
        uint BlockSize,
        uint HardLinks,
        uint Uid,
        uint Gid,
        ushort Mode,
        ulong Inode,
        ulong Size,
        ulong Blocks,
        DateTime? AccessedUtc,
        DateTime? CreatedUtc,
        DateTime? ChangedUtc,
        DateTime? ModifiedUtc,
        uint DevMajor,
        uint DevMinor)
    {
        public bool HasBtime => (Mask & STATX_BTIME) != 0 && CreatedUtc.HasValue;
        public long DiskBytes => checked((long)Blocks * 512L);
    }

    [StructLayout(LayoutKind.Explicit, Size = 256)]
    private struct StatxNative
    {
        [FieldOffset(0)] public uint StxMask;
        [FieldOffset(4)] public uint StxBlksize;
        [FieldOffset(8)] public ulong StxAttributes;
        [FieldOffset(16)] public uint StxNlink;
        [FieldOffset(20)] public uint StxUid;
        [FieldOffset(24)] public uint StxGid;
        [FieldOffset(28)] public ushort StxMode;
        [FieldOffset(32)] public ulong StxIno;
        [FieldOffset(40)] public ulong StxSize;
        [FieldOffset(48)] public ulong StxBlocks;
        [FieldOffset(64)] public long AtimeSec;
        [FieldOffset(72)] public uint AtimeNsec;
        [FieldOffset(80)] public long BtimeSec;
        [FieldOffset(88)] public uint BtimeNsec;
        [FieldOffset(96)] public long CtimeSec;
        [FieldOffset(104)] public uint CtimeNsec;
        [FieldOffset(112)] public long MtimeSec;
        [FieldOffset(120)] public uint MtimeNsec;
        [FieldOffset(136)] public uint StxDevMajor;
        [FieldOffset(140)] public uint StxDevMinor;
    }

    [DllImport(LibC, EntryPoint = "statx", SetLastError = true)]
    private static extern int NativeStatx(int dirfd, [MarshalAs(UnmanagedType.LPUTF8Str)] string pathname, int flags, uint mask, out StatxNative buf);

    [DllImport(LibC, EntryPoint = "chmod", SetLastError = true)]
    private static extern int NativeChmod([MarshalAs(UnmanagedType.LPUTF8Str)] string pathname, uint mode);

    [DllImport(LibC, EntryPoint = "lchown", SetLastError = true)]
    private static extern int NativeLchown([MarshalAs(UnmanagedType.LPUTF8Str)] string pathname, uint owner, uint group);

    [StructLayout(LayoutKind.Explicit, Size = 128)]
    private struct StatvfsNative
    {
        [FieldOffset(0)] public ulong FBsize;
        [FieldOffset(8)] public ulong FFrsize;
        [FieldOffset(64)] public ulong FFsid;
        [FieldOffset(72)] public ulong FFlag;
        [FieldOffset(80)] public ulong FNamemax;
    }

    private const ulong ST_RDONLY = 1UL;

    [DllImport(LibC, EntryPoint = "statvfs", SetLastError = true)]
    private static extern int NativeStatvfs([MarshalAs(UnmanagedType.LPUTF8Str)] string pathname, out StatvfsNative buf);

    /// <summary>
    /// 通过 Linux statvfs(2) 查询路径（或最近已存在父目录）所在挂载点的内核 ST_RDONLY 标志。
    /// 仅在 64 位 Linux（glibc / musl LP64 布局一致）上启用，失败时返回 false 由调用方回退 mountinfo。
    /// </summary>
    public static bool TryIsReadOnlyMount(string path, out bool isReadOnly)
    {
        isReadOnly = false;
        if (!OperatingSystem.IsLinux() || !Environment.Is64BitProcess || string.IsNullOrWhiteSpace(path))
        {
            return false;
        }

        try
        {
            var probe = path;
            for (var depth = 0; depth < 32 && !string.IsNullOrEmpty(probe); depth++)
            {
                if (File.Exists(probe) || Directory.Exists(probe))
                {
                    if (NativeStatvfs(probe, out var buf) == 0)
                    {
                        isReadOnly = (buf.FFlag & ST_RDONLY) != 0;
                        return true;
                    }
                    return false;
                }

                var parent = Path.GetDirectoryName(probe.TrimEnd('/'));
                if (string.IsNullOrEmpty(parent) || string.Equals(parent, probe, StringComparison.Ordinal))
                {
                    break;
                }
                probe = parent;
            }
            return false;
        }
        catch
        {
            return false;
        }
    }

    public static bool TryStatNoFollow(string path, out StatxInfo info)
    {
        info = default;
        if (!OperatingSystem.IsLinux() || string.IsNullOrWhiteSpace(path)) return false;
        try
        {
            var rc = NativeStatx(AT_FDCWD, path, AT_SYMLINK_NOFOLLOW, STATX_BASIC_STATS | STATX_BTIME, out var buf);
            if (rc != 0) return false;
            info = new StatxInfo(
                buf.StxMask,
                buf.StxBlksize,
                buf.StxNlink,
                buf.StxUid,
                buf.StxGid,
                buf.StxMode,
                buf.StxIno,
                buf.StxSize,
                buf.StxBlocks,
                ToUtc(buf.AtimeSec, buf.AtimeNsec),
                (buf.StxMask & STATX_BTIME) != 0 ? ToUtc(buf.BtimeSec, buf.BtimeNsec) : null,
                ToUtc(buf.CtimeSec, buf.CtimeNsec),
                ToUtc(buf.MtimeSec, buf.MtimeNsec),
                buf.StxDevMajor,
                buf.StxDevMinor);
            return true;
        }
        catch (EntryPointNotFoundException) { return false; }
        catch (DllNotFoundException) { return false; }
        catch { return false; }
    }

    public static (bool Ok, int Errno) TryChmod(string path, uint mode)
    {
        if (!OperatingSystem.IsLinux()) return (false, -1);
        var rc = NativeChmod(path, mode & 0x0FFF);
        return rc == 0 ? (true, 0) : (false, Marshal.GetLastPInvokeError());
    }

    public static (bool Ok, int Errno) TryLchown(string path, uint? uid, uint? gid)
    {
        if (!OperatingSystem.IsLinux()) return (false, -1);
        var u = uid ?? uint.MaxValue; // (uid_t)-1 keeps unchanged
        var g = gid ?? uint.MaxValue; // (gid_t)-1 keeps unchanged
        var rc = NativeLchown(path, u, g);
        return rc == 0 ? (true, 0) : (false, Marshal.GetLastPInvokeError());
    }

    private static DateTime? ToUtc(long sec, uint nsec)
    {
        if (sec <= 0) return null;
        try
        {
            return DateTimeOffset.FromUnixTimeSeconds(sec).UtcDateTime.AddTicks(nsec / 100);
        }
        catch
        {
            return null;
        }
    }

    public static string FormatSymbolicMode(ushort stMode)
    {
        var typeChar = (stMode & 0xF000) switch
        {
            0x4000 => 'd',
            0xA000 => 'l',
            0x2000 => 'c',
            0x6000 => 'b',
            0x1000 => 'p',
            0xC000 => 's',
            _ => '-',
        };
        var chars = new char[10];
        chars[0] = typeChar;
        chars[1] = (stMode & 0x0100) != 0 ? 'r' : '-';
        chars[2] = (stMode & 0x0080) != 0 ? 'w' : '-';
        chars[3] = (stMode & 0x0800) != 0 ? ((stMode & 0x0040) != 0 ? 's' : 'S') : ((stMode & 0x0040) != 0 ? 'x' : '-');
        chars[4] = (stMode & 0x0020) != 0 ? 'r' : '-';
        chars[5] = (stMode & 0x0010) != 0 ? 'w' : '-';
        chars[6] = (stMode & 0x0400) != 0 ? ((stMode & 0x0008) != 0 ? 's' : 'S') : ((stMode & 0x0008) != 0 ? 'x' : '-');
        chars[7] = (stMode & 0x0004) != 0 ? 'r' : '-';
        chars[8] = (stMode & 0x0002) != 0 ? 'w' : '-';
        chars[9] = (stMode & 0x0200) != 0 ? ((stMode & 0x0001) != 0 ? 't' : 'T') : ((stMode & 0x0001) != 0 ? 'x' : '-');
        return new string(chars);
    }

    public static string FormatOctalMode(ushort stMode) => Convert.ToString(stMode & 0x0FFF, 8).PadLeft(4, '0');

    public static string ResolveEntryType(ushort stMode) => (stMode & 0xF000) switch
    {
        0x4000 => "directory",
        0xA000 => "symlink",
        0x2000 => "char_device",
        0x6000 => "block_device",
        0x1000 => "fifo",
        0xC000 => "socket",
        _ => "file",
    };

    public static bool TryParseOctalMode(string raw, out uint mode)
    {
        mode = 0;
        var s = (raw ?? string.Empty).Trim();
        if (s.Length is < 3 or > 4) return false;
        foreach (var ch in s)
        {
            if (ch < '0' || ch > '7') return false;
        }
        mode = Convert.ToUInt32(s, 8);
        return mode <= 0x0FFF;
    }

    public static (Dictionary<uint, string> UsersById, Dictionary<string, uint> UsersByName,
        Dictionary<uint, string> GroupsById, Dictionary<string, uint> GroupsByName) LoadIdMaps(string rootPrefix)
    {
        var usersById = new Dictionary<uint, string>();
        var usersByName = new Dictionary<string, uint>(StringComparer.Ordinal);
        var groupsById = new Dictionary<uint, string>();
        var groupsByName = new Dictionary<string, uint>(StringComparer.Ordinal);

        ReadColonMap(CombineRoot(rootPrefix, "/etc/passwd"), usersById, usersByName);
        ReadColonMap(CombineRoot(rootPrefix, "/etc/group"), groupsById, groupsByName);
        return (usersById, usersByName, groupsById, groupsByName);
    }

    private static string CombineRoot(string rootPrefix, string absPath)
        => string.IsNullOrEmpty(rootPrefix) ? absPath : $"{rootPrefix.TrimEnd('/')}{absPath}";

    private static void ReadColonMap(string path, Dictionary<uint, string> byId, Dictionary<string, uint> byName)
    {
        try
        {
            if (!File.Exists(path)) return;
            foreach (var line in File.ReadLines(path))
            {
                if (string.IsNullOrWhiteSpace(line) || line.StartsWith('#')) continue;
                var parts = line.Split(':');
                if (parts.Length < 3) continue;
                var name = parts[0].Trim();
                if (!uint.TryParse(parts[2].Trim(), out var id)) continue;
                if (!string.IsNullOrEmpty(name))
                {
                    byId.TryAdd(id, name);
                    byName.TryAdd(name, id);
                }
            }
        }
        catch { /* 忽略不可读或跨容器不存在的 passwd/group */ }
    }
}
