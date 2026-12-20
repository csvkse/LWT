using System.Text;

namespace LinuxWebTool.Infrastructure.Shared.Support;

/// <summary>安全敏感文件原子持久化工具：同目录临时文件落盘 + Linux POSIX 0600 权限收敛 + 原子替换。</summary>
public static class SecureFileWriter
{
    public static void WriteTextAtomic(string targetPath, string content, bool ownerOnly = true)
    {
        var bytes = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false).GetBytes(content);
        WriteBytesAtomic(targetPath, bytes, ownerOnly);
    }

    public static void WriteBytesAtomic(string targetPath, byte[] content, bool ownerOnly = true)
    {
        var dir = Path.GetDirectoryName(targetPath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var tmpPath = $"{targetPath}.tmp.{Environment.ProcessId}.{Guid.NewGuid():N}";
        try
        {
            using (var fs = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                fs.Write(content, 0, content.Length);
                fs.Flush(flushToDisk: true);
            }

            if (ownerOnly && !OperatingSystem.IsWindows())
            {
                File.SetUnixFileMode(tmpPath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }

            File.Move(tmpPath, targetPath, overwrite: true);

            if (ownerOnly && !OperatingSystem.IsWindows())
            {
                File.SetUnixFileMode(targetPath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
        }
        finally
        {
            if (File.Exists(tmpPath))
            {
                try { File.Delete(tmpPath); } catch { }
            }
        }
    }

    public static void EnsureOwnerOnlyPermissions(string path)
    {
        if (OperatingSystem.IsWindows() || !File.Exists(path))
        {
            return;
        }

        try
        {
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
        catch
        {
            // 部分挂载卷（如 Windows/SMB 共享）不支持 chmod，忽略非致命错误
        }
    }
}
