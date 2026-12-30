using System.Runtime.InteropServices;
using System.Text;

namespace LinuxWebTool.WebHost.Features.Files.Services.Chm;

public interface IChmArchiveSession : IDisposable
{
    IReadOnlyList<ChmEntryInfo> EnumerateEntries();
    bool TryReadEntry(string internalPath, int maxBytes, out byte[] data, out bool exceededLimit);
}

public interface IChmEngineAdapter
{
    IChmArchiveSession Open(string filePath);
}

/// <summary>
/// 基于原生 libchm (chmlib) 的 AOT 兼容适配器（LibraryImport 源生成 P/Invoke，零反射）。
/// </summary>
public sealed partial class LibChmNativeAdapter : IChmEngineAdapter
{
    static LibChmNativeAdapter()
    {
        NativeLibrary.SetDllImportResolver(typeof(LibChmNativeAdapter).Assembly, static (libraryName, assembly, searchPath) =>
        {
            if (!string.Equals(libraryName, "chm", StringComparison.Ordinal))
            {
                return nint.Zero;
            }

            string[] candidates = OperatingSystem.IsLinux()
                ? ["libchm.so.1", "libchm.so.0", "libchm.so"]
                : OperatingSystem.IsMacOS()
                    ? ["libchm.dylib", "libchm.0.dylib"]
                    : ["libchm.dll", "chm.dll"];

            foreach (var name in candidates)
            {
                if (NativeLibrary.TryLoad(name, assembly, searchPath, out var handle))
                {
                    return handle;
                }
            }

            return nint.Zero;
        });
    }

    public IChmArchiveSession Open(string filePath)
    {
        nint handle;
        try
        {
            handle = NativeMethods.chm_open(filePath);
        }
        catch (DllNotFoundException ex)
        {
            throw new InvalidOperationException("系统未安装 libchm 运行时库，无法解析 CHM 文件", ex);
        }

        if (handle == nint.Zero)
        {
            throw new InvalidDataException("无法打开 CHM 文件或文件已损坏");
        }

        return new LibChmSession(handle);
    }

    private sealed class LibChmSession : IChmArchiveSession
    {
        private const int ChmEnumerateNormal = 1;
        private const int ChmEnumerateMeta = 2;
        private const int ChmEnumerateSpecial = 4;
        private const int ChmEnumerateFiles = 8;
        private const int ChmEnumeratorContinue = 1;
        private const int ChmResolveSuccess = 0;

        private readonly object _gate = new();
        private nint _handle;
        private bool _disposed;

        public LibChmSession(nint handle)
        {
            _handle = handle;
        }

        public IReadOnlyList<ChmEntryInfo> EnumerateEntries()
        {
            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                var list = new List<ChmEntryInfo>();
                var gcHandle = GCHandle.Alloc(list);
                try
                {
                    const int flags = ChmEnumerateNormal | ChmEnumerateMeta | ChmEnumerateSpecial | ChmEnumerateFiles;
                    unsafe
                    {
                        NativeMethods.chm_enumerate(_handle, flags, &OnEnumerateEntry, GCHandle.ToIntPtr(gcHandle));
                    }
                }
                finally
                {
                    gcHandle.Free();
                }

                return list;
            }
        }

        public bool TryReadEntry(string internalPath, int maxBytes, out byte[] data, out bool exceededLimit)
        {
            data = [];
            exceededLimit = false;

            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                var lookup = internalPath.StartsWith('/') ? internalPath : "/" + internalPath;

                var ui = new ChmUnitInfo();
                var resolved = NativeMethods.chm_resolve_object(_handle, lookup, ref ui);
                if (resolved != ChmResolveSuccess)
                {
                    return false;
                }

                if (ui.Length > (ulong)maxBytes)
                {
                    exceededLimit = true;
                    return false;
                }

                var length = (int)ui.Length;
                if (length == 0)
                {
                    data = [];
                    return true;
                }

                var buffer = new byte[length];
                var read = NativeMethods.chm_retrieve_object(_handle, ref ui, buffer, 0, length);
                if (read <= 0)
                {
                    return false;
                }

                if (read < length)
                {
                    Array.Resize(ref buffer, (int)read);
                }

                data = buffer;
                return true;
            }
        }

        public void Dispose()
        {
            lock (_gate)
            {
                if (_disposed) return;
                _disposed = true;
                if (_handle != nint.Zero)
                {
                    NativeMethods.chm_close(_handle);
                    _handle = nint.Zero;
                }
            }
        }

        [UnmanagedCallersOnly]
        private static unsafe int OnEnumerateEntry(nint h, ChmUnitInfo* ui, nint context)
        {
            if (ui is null || context == nint.Zero)
            {
                return ChmEnumeratorContinue;
            }

            var target = GCHandle.FromIntPtr(context).Target as List<ChmEntryInfo>;
            if (target is null)
            {
                return ChmEnumeratorContinue;
            }

            var path = Marshal.PtrToStringUTF8((nint)ui->Path) ?? string.Empty;
            if (path.Length > 0)
            {
                target.Add(new ChmEntryInfo(path, (long)ui->Length));
            }

            return ChmEnumeratorContinue;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private unsafe struct ChmUnitInfo
    {
        public ulong Start;
        public ulong Length;
        public int Space;
        public int Flags;
        public fixed byte Path[513]; // CHM_MAX_PATHLEN (512) + 1
    }

    private static partial class NativeMethods
    {
        [LibraryImport("chm", StringMarshalling = StringMarshalling.Utf8)]
        internal static partial nint chm_open(string filename);

        [LibraryImport("chm")]
        internal static partial void chm_close(nint h);

        [LibraryImport("chm")]
        internal static unsafe partial int chm_enumerate(
            nint h,
            int what,
            delegate* unmanaged<nint, ChmUnitInfo*, nint, int> e,
            nint context);

        [LibraryImport("chm", StringMarshalling = StringMarshalling.Utf8)]
        internal static partial int chm_resolve_object(nint h, string objPath, ref ChmUnitInfo ui);

        [LibraryImport("chm")]
        internal static partial long chm_retrieve_object(
            nint h,
            ref ChmUnitInfo ui,
            [Out] byte[] buf,
            ulong addr,
            long len);
    }
}
