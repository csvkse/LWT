using System.Text;
using System.Text.Json;
using LinuxWebTool.WebHost.Composition;

namespace LinuxWebTool.WebHost.Features.Files.Services;

public sealed record FileFavoriteItem
{
    public string Path { get; init; } = string.Empty;
    public string Alias { get; init; } = string.Empty;
    public string Group { get; init; } = string.Empty;
}

public sealed record FileFavoritesDocument
{
    public int Version { get; init; } = 1;
    public List<FileFavoriteItem> Favorites { get; init; } = [];
}

public sealed record FileFavoritesResponse
{
    public List<FileFavoriteItem> Favorites { get; init; } = [];
    public int MaxFavorites { get; init; } = FileFavoriteStore.MaxFavorites;
}

public sealed record SaveFileFavoritesRequest
{
    public List<FileFavoriteItem>? Favorites { get; init; }
}

/// <summary>
/// 文件管理器路径收藏夹持久化仓储：落盘到数据目录 file-favorites.json，
/// 串行锁 + 临时文件原子替换，路径规范化与数量上限与前端 fileFavorites.js 保持一致。
/// </summary>
public sealed class FileFavoriteStore
{
    public const int MaxFavorites = 50;
    public const int MaxAliasLength = 120;
    public const int MaxGroupLength = 40;
    public const int MaxPathLength = 4096;
    public const string FileName = "file-favorites.json";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
    private readonly string _filePath;
    private readonly ILogger<FileFavoriteStore> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public FileFavoriteStore(DataPaths dataPaths, ILogger<FileFavoriteStore> logger)
    {
        _logger = logger;
        _filePath = dataPaths.PathFor(FileName);
    }

    public string FilePath => _filePath;

    public async Task<List<FileFavoriteItem>> GetAllAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct);
        try
        {
            return LoadUnsafe();
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<List<FileFavoriteItem>> SaveAsync(IEnumerable<FileFavoriteItem?>? favorites, CancellationToken ct = default)
    {
        var sanitized = Sanitize(favorites);
        await _gate.WaitAsync(ct);
        try
        {
            await PersistUnsafeAsync(sanitized, ct);
            return sanitized;
        }
        finally
        {
            _gate.Release();
        }
    }

    public static List<FileFavoriteItem> Sanitize(IEnumerable<FileFavoriteItem?>? source)
    {
        var list = new List<FileFavoriteItem>();
        if (source is null) return list;

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in source)
        {
            if (item is null) continue;
            var path = NormalizePath(item.Path);
            if (path.Length == 0 || !seen.Add(path)) continue;
            list.Add(new FileFavoriteItem
            {
                Path = path,
                Alias = CleanAlias(item.Alias, path),
                Group = CleanGroup(item.Group),
            });
            if (list.Count >= MaxFavorites) break;
        }
        return list;
    }

    public static string NormalizePath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return string.Empty;
        var value = path.Trim().Replace('\\', '/');
        if (value.Length > MaxPathLength) return string.Empty;

        var builder = new StringBuilder(value.Length);
        var previousSlash = false;
        foreach (var ch in value)
        {
            if (ch == '/')
            {
                if (previousSlash) continue;
                previousSlash = true;
            }
            else
            {
                previousSlash = false;
            }
            builder.Append(ch);
        }

        value = builder.ToString();
        if (value.Length > 1 && !IsDriveRoot(value))
        {
            value = value.TrimEnd('/');
        }
        return value;
    }

    public static string DefaultAliasForPath(string path)
    {
        var normalized = NormalizePath(path);
        if (normalized.Length == 0 || normalized == "/") return "/";
        if (IsDriveRoot(normalized)) return normalized;
        var index = normalized.LastIndexOf('/');
        if (index < 0) return normalized;
        var tail = normalized[(index + 1)..];
        return tail.Length > 0 ? tail : normalized;
    }

    private static bool IsDriveRoot(string value) =>
        value.Length == 3
        && char.IsAsciiLetter(value[0])
        && value[1] == ':'
        && value[2] == '/';

    private static string CleanAlias(string? alias, string path)
    {
        var text = alias?.Trim() ?? string.Empty;
        if (text.Length > MaxAliasLength)
        {
            text = text[..MaxAliasLength].Trim();
        }
        return text.Length > 0 ? text : DefaultAliasForPath(path);
    }

    private static string CleanGroup(string? group)
    {
        if (string.IsNullOrWhiteSpace(group)) return string.Empty;
        var collapsed = string.Join(' ', group.Trim().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return collapsed.Length > MaxGroupLength ? collapsed[..MaxGroupLength].Trim() : collapsed;
    }

    private List<FileFavoriteItem> LoadUnsafe()
    {
        try
        {
            if (!File.Exists(_filePath)) return [];
            var json = File.ReadAllText(_filePath, Encoding.UTF8);
            if (string.IsNullOrWhiteSpace(json)) return [];
            var document = JsonSerializer.Deserialize(json, AppJsonSerializerContext.Default.FileFavoritesDocument);
            return Sanitize(document?.Favorites);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "读取路径收藏夹失败，已回退为空列表：{Path}", _filePath);
            return [];
        }
    }

    private async Task PersistUnsafeAsync(List<FileFavoriteItem> favorites, CancellationToken ct)
    {
        var directory = Path.GetDirectoryName(_filePath);
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
        }

        var document = new FileFavoritesDocument { Version = 1, Favorites = favorites };
        var json = JsonSerializer.Serialize(document, AppJsonSerializerContext.Default.FileFavoritesDocument);
        var tempPath = $"{_filePath}.{Guid.NewGuid():N}.tmp";
        try
        {
            await File.WriteAllTextAsync(tempPath, json, Utf8NoBom, ct);
            File.Move(tempPath, _filePath, overwrite: true);
        }
        catch
        {
            try
            {
                if (File.Exists(tempPath)) File.Delete(tempPath);
            }
            catch
            {
                // 清理临时文件失败不覆盖原始异常。
            }
            throw;
        }
    }
}
