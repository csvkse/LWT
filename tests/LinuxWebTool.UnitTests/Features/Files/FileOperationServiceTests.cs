using System.Formats.Tar;
using System.IO.Compression;
using System.Text;
using LinuxWebTool.WebHost.Features.Files.Services;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.Files;

public sealed class FileOperationServiceTests : IDisposable
{
    private readonly string _root;

    public FileOperationServiceTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "lwt-fileops-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true);
        }
        catch
        {
            // 测试清理失败不影响断言结果
        }
    }

    private static Func<string, string> Identity => p => p;

    private string P(params string[] segments)
    {
        var path = _root;
        foreach (var segment in segments) path = Path.Combine(path, segment);
        return path;
    }

    private static void WriteText(string path, string content)
    {
        var parent = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        File.WriteAllText(path, content, Encoding.UTF8);
    }

    // ---------- Copy ----------

    [Fact]
    public async Task CopyAsync_CopiesSingleFile_IntoDestinationDirectory()
    {
        var sourceDir = P("src");
        var destDir = P("dest");
        Directory.CreateDirectory(sourceDir);
        Directory.CreateDirectory(destDir);
        var source = Path.Combine(sourceDir, "a.txt");
        WriteText(source, "hello");

        var response = await FileOperationService.CopyAsync([source], destDir, "error", Identity);

        Assert.True(response.Ok);
        Assert.Single(response.Results);
        Assert.Equal("copied", response.Results[0].Status);
        Assert.Equal("hello", File.ReadAllText(Path.Combine(destDir, "a.txt")));
        Assert.True(File.Exists(source));
    }

    [Fact]
    public async Task CopyAsync_CopiesDirectoryRecursively_WithNestedContent()
    {
        var source = P("srcdir");
        WriteText(Path.Combine(source, "root.txt"), "root");
        WriteText(Path.Combine(source, "nested", "child.txt"), "child");
        WriteText(Path.Combine(source, "nested", "deep", "leaf.txt"), "leaf");
        var destDir = P("dest");
        Directory.CreateDirectory(destDir);

        var response = await FileOperationService.CopyAsync([source], destDir, "error", Identity);

        Assert.True(response.Ok);
        var copied = Path.Combine(destDir, "srcdir");
        Assert.Equal("root", File.ReadAllText(Path.Combine(copied, "root.txt")));
        Assert.Equal("child", File.ReadAllText(Path.Combine(copied, "nested", "child.txt")));
        Assert.Equal("leaf", File.ReadAllText(Path.Combine(copied, "nested", "deep", "leaf.txt")));
        Assert.True(File.Exists(Path.Combine(source, "nested", "deep", "leaf.txt")));
    }

    [Fact]
    public async Task CopyAsync_OverwritePolicy_OverwritesNestedFilesInExistingDirectory()
    {
        var source = P("srcdir");
        WriteText(Path.Combine(source, "same.txt"), "new-value");
        var destDir = P("dest");
        WriteText(Path.Combine(destDir, "srcdir", "same.txt"), "old-value");

        var response = await FileOperationService.CopyAsync([source], destDir, "overwrite", Identity);

        Assert.True(response.Ok);
        Assert.Equal("new-value", File.ReadAllText(Path.Combine(destDir, "srcdir", "same.txt")));
    }

    // ---------- Move ----------

    [Fact]
    public async Task MoveAsync_MovesFileAndDirectory_AcrossDirectories()
    {
        var sourceDir = P("src");
        var destDir = P("dest");
        Directory.CreateDirectory(sourceDir);
        Directory.CreateDirectory(destDir);
        var file = Path.Combine(sourceDir, "move.txt");
        WriteText(file, "moving");
        var subDir = Path.Combine(sourceDir, "folder");
        WriteText(Path.Combine(subDir, "inner.txt"), "inner");

        var fileResponse = await FileOperationService.MoveAsync([file], destDir, "error", Identity);
        var dirResponse = await FileOperationService.MoveAsync([subDir], destDir, "error", Identity);

        Assert.True(fileResponse.Ok);
        Assert.True(dirResponse.Ok);
        Assert.False(File.Exists(file));
        Assert.False(Directory.Exists(subDir));
        Assert.Equal("moving", File.ReadAllText(Path.Combine(destDir, "move.txt")));
        Assert.Equal("inner", File.ReadAllText(Path.Combine(destDir, "folder", "inner.txt")));
    }

    [Fact]
    public async Task MoveAsync_ConflictPolicyError_ReportsConflict()
    {
        var sourceDir = P("src");
        var destDir = P("dest");
        Directory.CreateDirectory(sourceDir);
        Directory.CreateDirectory(destDir);
        var source = Path.Combine(sourceDir, "dup.txt");
        WriteText(source, "src");
        WriteText(Path.Combine(destDir, "dup.txt"), "dest");

        var ex = await Assert.ThrowsAsync<FileOperationException>(
            () => FileOperationService.MoveAsync([source], destDir, "error", Identity));

        Assert.Equal("target_exists", ex.Code);
        Assert.True(File.Exists(source));
        Assert.Equal("dest", File.ReadAllText(Path.Combine(destDir, "dup.txt")));
    }

    // ---------- Link ----------

    [Fact]
    public void CreateLink_Symbolic_CreatesSymlink()
    {
        var target = P("target.txt");
        WriteText(target, "linked");
        var link = P("symbolic-link.txt");

        var created = FileOperationService.CreateLink(target, link, "symbolic", target);

        Assert.Equal(link, created);
        Assert.True(new FileInfo(link).LinkTarget is not null);
        Assert.Equal("linked", File.ReadAllText(link));
    }

    [Fact]
    public void CreateLink_Hard_CreatesHardLinkToRegularFile()
    {
        var target = P("target.txt");
        WriteText(target, "hard-content");
        var link = P("hard-link.txt");

        var created = FileOperationService.CreateLink(target, link, "hard", null);

        Assert.Equal(link, created);
        Assert.True(File.Exists(link));
        Assert.Null(new FileInfo(link).LinkTarget);
        Assert.Equal("hard-content", File.ReadAllText(link));
    }

    [Fact]
    public void CreateLink_Hard_RejectsDirectory()
    {
        var dir = P("adir");
        Directory.CreateDirectory(dir);
        var link = P("dir-hard-link");

        var ex = Assert.Throws<FileOperationException>(
            () => FileOperationService.CreateLink(dir, link, "hard", null));

        Assert.Equal("invalid_request", ex.Code);
        Assert.False(Directory.Exists(link));
    }

    // ---------- Extract ----------

    private static string CreateZip(string zipPath, params (string Name, string Content)[] entries)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(zipPath)!);
        using var fs = new FileStream(zipPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        using var archive = new ZipArchive(fs, ZipArchiveMode.Create);
        foreach (var (name, content) in entries)
        {
            var entry = archive.CreateEntry(name);
            using var writer = new StreamWriter(entry.Open(), Encoding.UTF8);
            writer.Write(content);
        }
        return zipPath;
    }

    [Fact]
    public async Task ExtractArchiveAsync_DefaultDestination_ExtractsIntoArchiveDirectory()
    {
        var archive = CreateZip(P("arc", "bundle.zip"), ("hello.txt", "hi"));
        Directory.CreateDirectory(Path.GetDirectoryName(archive)!);

        var response = await FileOperationService.ExtractArchiveAsync(archive, null, false, "error", null, Identity);

        Assert.True(response.Ok);
        Assert.Equal("hi", File.ReadAllText(P("arc", "hello.txt")));
    }

    [Fact]
    public async Task ExtractArchiveAsync_CreateSubfolder_ExtractsIntoMatchingSubdirectory()
    {
        var archive = CreateZip(P("arc", "pkg.zip"), ("a.txt", "alpha"));

        var response = await FileOperationService.ExtractArchiveAsync(archive, null, true, "error", null, Identity);

        Assert.True(response.Ok);
        Assert.Equal("alpha", File.ReadAllText(P("arc", "pkg", "a.txt")));
        Assert.False(File.Exists(P("arc", "a.txt")));
    }

    [Fact]
    public async Task ExtractArchiveAsync_ExplicitDestination_ExtractsIntoRequestedDirectory()
    {
        var zip = CreateZip(P("arc", "explicit.zip"), ("nested/out.txt", "beta"));
        var dest = P("target-out");

        var response = await FileOperationService.ExtractArchiveAsync(zip, dest, false, "error", null, Identity);

        Assert.True(response.Ok);
        Assert.Equal("beta", File.ReadAllText(Path.Combine(dest, "nested", "out.txt")));
    }

    [Fact]
    public async Task ExtractArchiveAsync_RejectsZipSlipPathTraversal()
    {
        var archive = CreateZip(P("arc", "evil.zip"), ("good.txt", "ok"), ("../escaped.txt", "bad"));
        var outside = P("escaped.txt");

        var ex = await Assert.ThrowsAsync<FileOperationException>(
            () => FileOperationService.ExtractArchiveAsync(archive, P("arc", "out"), false, "error", null, Identity));

        Assert.Equal("path_traversal", ex.Code);
        Assert.False(File.Exists(outside));
    }

    // ---------- Compress ----------

    [Fact]
    public async Task CompressAsync_DirectoryToZip_ProducesRecursiveArchive()
    {
        var source = P("compress-src");
        WriteText(Path.Combine(source, "one.txt"), "one");
        WriteText(Path.Combine(source, "nested", "two.txt"), "two");
        var zipPath = P("compress-src.zip");

        var produced = await FileOperationService.CompressAsync([source], zipPath, "zip", null, false);

        Assert.Equal(zipPath, produced);
        Assert.True(File.Exists(zipPath));
        using (var archive = ZipFile.OpenRead(zipPath))
        {
            Assert.Contains(archive.Entries, e => e.FullName == "compress-src/one.txt");
            Assert.Contains(archive.Entries, e => e.FullName == "compress-src/nested/two.txt");
        }
    }

    [Fact]
    public async Task CompressAsync_SingleFileToZip_ProducesZipWithFileEntry()
    {
        var source = P("single.txt");
        WriteText(source, "single-content");
        var zipPath = P("single.zip");

        await FileOperationService.CompressAsync([source], zipPath, "zip", null, false);

        using var archive = ZipFile.OpenRead(zipPath);
        var entry = Assert.Single(archive.Entries);
        Assert.Equal("single.txt", entry.FullName);
        using var reader = new StreamReader(entry.Open(), Encoding.UTF8);
        Assert.Equal("single-content", reader.ReadToEnd());
    }

    [Theory]
    [InlineData("zip")]
    [InlineData("tar.gz")]
    public async Task CompressAsync_MultipleSelections_ProducesArchiveThatExtractsBack(string format)
    {
        var first = P("multi-a.txt");
        var second = P("multi-b.txt");
        WriteText(first, "aaa");
        WriteText(second, "bbb");
        var archivePath = P($"multi.{format}");

        await FileOperationService.CompressAsync([first, second], archivePath, format, null, false);
        Assert.True(File.Exists(archivePath));
        if (format == "tar.gz")
        {
            await using var fs = new FileStream(archivePath, FileMode.Open, FileAccess.Read);
            var magic = new byte[2];
            await fs.ReadExactlyAsync(magic);
            Assert.Equal(0x1f, magic[0]);
            Assert.Equal(0x8b, magic[1]);
        }

        var outDir = P("multi-out-" + format.Replace('.', '-'));
        var response = await FileOperationService.ExtractArchiveAsync(archivePath, outDir, false, "error", null, Identity);

        Assert.True(response.Ok);
        Assert.Equal("aaa", File.ReadAllText(Path.Combine(outDir, "multi-a.txt")));
        Assert.Equal("bbb", File.ReadAllText(Path.Combine(outDir, "multi-b.txt")));
    }

    [Fact]
    public async Task CompressAsync_RejectsOutputInsideSourceDirectory()
    {
        var source = P("self-containing");
        WriteText(Path.Combine(source, "data.txt"), "data");
        var inside = Path.Combine(source, "archive.zip");

        var ex = await Assert.ThrowsAsync<FileOperationException>(
            () => FileOperationService.CompressAsync([source], inside, "zip", null, false));

        Assert.Equal("invalid_request", ex.Code);
        Assert.False(File.Exists(inside));
    }

    [Fact]
    public async Task CompressAsync_TarFormat_RoundTrips()
    {
        var source = P("tar-src");
        WriteText(Path.Combine(source, "x.txt"), "tar-content");
        var tarPath = P("tar-src.tar");

        await FileOperationService.CompressAsync([source], tarPath, "tar", null, false);
        var outDir = P("tar-out");
        await FileOperationService.ExtractArchiveAsync(tarPath, outDir, false, "error", null, Identity);

        Assert.Equal("tar-content", File.ReadAllText(Path.Combine(outDir, "tar-src", "x.txt")));
    }

    // ---------- Read-only source & EROFS ----------

    [Fact]
    public async Task CopyAsync_WithEnsureWritable_AddsOwnerWriteBitOnReadOnlyFiles()
    {
        if (!OperatingSystem.IsLinux()) return;

        var sourceDir = P("ro-src");
        var destDir = P("rw-dest");
        Directory.CreateDirectory(sourceDir);
        Directory.CreateDirectory(destDir);

        var roExec = Path.Combine(sourceDir, "run.sh");
        var roDoc = Path.Combine(sourceDir, "notes.txt");
        WriteText(roExec, "#!/bin/sh\necho hi\n");
        WriteText(roDoc, "hello");
        File.SetUnixFileMode(roExec, UnixFileMode.UserRead | UnixFileMode.UserExecute | UnixFileMode.GroupRead | UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
        File.SetUnixFileMode(roDoc, UnixFileMode.UserRead | UnixFileMode.GroupRead | UnixFileMode.OtherRead);

        var response = await FileOperationService.CopyAsync([roExec, roDoc], destDir, "error", Identity, ensureWritable: true);
        Assert.True(response.Ok);

        var copiedExecMode = File.GetUnixFileMode(Path.Combine(destDir, "run.sh"));
        var copiedDocMode = File.GetUnixFileMode(Path.Combine(destDir, "notes.txt"));
        Assert.True((copiedExecMode & UnixFileMode.UserWrite) != 0);
        Assert.True((copiedExecMode & UnixFileMode.UserExecute) != 0);
        Assert.True((copiedDocMode & UnixFileMode.UserWrite) != 0);
        Assert.Equal(UnixFileMode.None, copiedDocMode & UnixFileMode.GroupWrite);
        Assert.Equal(UnixFileMode.None, copiedDocMode & UnixFileMode.OtherWrite);

        // ensureWritable: false 保持源只读权限位不变
        var destPreserve = P("rw-preserve");
        Directory.CreateDirectory(destPreserve);
        await FileOperationService.CopyAsync([roDoc], destPreserve, "error", Identity, ensureWritable: false);
        Assert.Equal(UnixFileMode.None, File.GetUnixFileMode(Path.Combine(destPreserve, "notes.txt")) & UnixFileMode.UserWrite);
    }

    [Fact]
    public async Task CopyAsync_OverwriteExistingReadOnlyFile_WithEnsureWritable_Succeeds()
    {
        if (!OperatingSystem.IsLinux()) return;

        var sourceDir = P("ro-ow-src");
        var destDir = P("ro-ow-dest");
        Directory.CreateDirectory(sourceDir);
        Directory.CreateDirectory(destDir);
        var src = Path.Combine(sourceDir, "file.txt");
        var dst = Path.Combine(destDir, "file.txt");
        WriteText(src, "updated");
        WriteText(dst, "old");
        File.SetUnixFileMode(src, UnixFileMode.UserRead | UnixFileMode.GroupRead | UnixFileMode.OtherRead);
        File.SetUnixFileMode(dst, UnixFileMode.UserRead | UnixFileMode.GroupRead | UnixFileMode.OtherRead);

        var response = await FileOperationService.CopyAsync([src], destDir, "overwrite", Identity, ensureWritable: true);

        Assert.True(response.Ok);
        Assert.Equal("updated", File.ReadAllText(dst));
        Assert.True((File.GetUnixFileMode(dst) & UnixFileMode.UserWrite) != 0);
    }

    [Fact]
    public void IsReadOnlyFileSystemException_RecognizesErofsHResultAndMessage()
    {
        var byHResult = new IOException("write failed") { HResult = 30 };
        var byMessage = new IOException("Read-only file system : '/mnt/ro/test'");
        var other = new IOException("disk full") { HResult = 28 };

        Assert.True(FileOperationService.IsReadOnlyFileSystemException(byHResult));
        Assert.True(FileOperationService.IsReadOnlyFileSystemException(byMessage));
        Assert.False(FileOperationService.IsReadOnlyFileSystemException(other));
    }

    [Fact]
    public void MapException_MapsErofsTo403()
    {
        var result = FileOperationService.MapException(new IOException("Read-only file system"));
        var status = Assert.IsAssignableFrom<Microsoft.AspNetCore.Http.IStatusCodeHttpResult>(result);
        Assert.Equal(Microsoft.AspNetCore.Http.StatusCodes.Status403Forbidden, status.StatusCode);
    }
}
