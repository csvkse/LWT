using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace LinuxWebTool.Infrastructure.Features.Security.Adapters;

/// <summary>
/// 管理员密码慢哈希与恒定时间校验器（零历史兼容）：
/// 唯一合法存储格式为 PHC 字符串：$pbkdf2-sha256$i=600000$&lt;base64-salt-16B&gt;$&lt;base64-hash-32B&gt;。
/// 使用 .NET 10 原生 Rfc2898DeriveBytes.Pbkdf2，100% Alpine Native AOT 兼容。
/// </summary>
public static class PasswordHasher
{
    public const string Scheme = "pbkdf2-sha256";
    public const int DefaultIterations = 600_000;
    public const int MinPasswordLength = 12;
    private const int SaltBytes = 16;
    private const int HashBytes = 32;
    private const int MinAllowedIterations = 100_000;
    private const int MaxAllowedIterations = 5_000_000;

    public static string Hash(string password, int iterations = DefaultIterations)
    {
        ArgumentException.ThrowIfNullOrEmpty(password);
        if (iterations < MinAllowedIterations || iterations > MaxAllowedIterations)
        {
            throw new ArgumentOutOfRangeException(nameof(iterations), $"PBKDF2 迭代次数需位于 {MinAllowedIterations}..{MaxAllowedIterations}");
        }

        var salt = RandomNumberGenerator.GetBytes(SaltBytes);
        var derived = Rfc2898DeriveBytes.Pbkdf2(
            Encoding.UTF8.GetBytes(password),
            salt,
            iterations,
            HashAlgorithmName.SHA256,
            HashBytes);

        return $"${Scheme}$i={iterations}${Convert.ToBase64String(salt)}${Convert.ToBase64String(derived)}";
    }

    public static bool IsValidPhcHash(string? stored)
    {
        return TryParsePhc(stored, out _, out _, out _);
    }

    public static bool Verify(string password, string stored)
    {
        if (string.IsNullOrEmpty(password) || !TryParsePhc(stored, out var iterations, out var salt, out var expectedHash))
        {
            return false;
        }

        var actual = Rfc2898DeriveBytes.Pbkdf2(
            Encoding.UTF8.GetBytes(password),
            salt,
            iterations,
            HashAlgorithmName.SHA256,
            expectedHash.Length);

        return CryptographicOperations.FixedTimeEquals(actual, expectedHash);
    }

    private static bool TryParsePhc(string? stored, out int iterations, out byte[] salt, out byte[] hash)
    {
        iterations = 0;
        salt = [];
        hash = [];

        if (string.IsNullOrWhiteSpace(stored))
        {
            return false;
        }

        // 预期结构: "" | "pbkdf2-sha256" | "i=<iter>" | "<b64salt>" | "<b64hash>"
        var parts = stored.Trim().Split('$');
        if (parts.Length != 5 || parts[0].Length != 0 || !string.Equals(parts[1], Scheme, StringComparison.Ordinal))
        {
            return false;
        }

        if (!parts[2].StartsWith("i=", StringComparison.Ordinal) ||
            !int.TryParse(parts[2].AsSpan(2), NumberStyles.None, CultureInfo.InvariantCulture, out iterations) ||
            iterations < MinAllowedIterations || iterations > MaxAllowedIterations)
        {
            return false;
        }

        try
        {
            salt = Convert.FromBase64String(parts[3]);
            hash = Convert.FromBase64String(parts[4]);
        }
        catch (FormatException)
        {
            return false;
        }

        return salt.Length >= 16 && hash.Length == HashBytes;
    }
}
