using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class PasswordHasherTests
{
    [Fact]
    public void Hash_GeneratesSaltedPhcPbkdf2Sha256String()
    {
        var hash1 = PasswordHasher.Hash("StrongPassword!2026");
        var hash2 = PasswordHasher.Hash("StrongPassword!2026");

        Assert.StartsWith("$pbkdf2-sha256$i=600000$", hash1);
        Assert.StartsWith("$pbkdf2-sha256$i=600000$", hash2);
        // 每次哈希必须使用独立随机盐，绝不能相同
        Assert.NotEqual(hash1, hash2);
    }

    [Fact]
    public void Verify_ValidPassword_ReturnsTrue()
    {
        var password = "super-safe-password-2026";
        var hash = PasswordHasher.Hash(password);

        Assert.True(PasswordHasher.Verify(password, hash));
    }

    [Fact]
    public void Verify_WrongPassword_ReturnsFalse()
    {
        var hash = PasswordHasher.Hash("correct-password-2026");

        Assert.False(PasswordHasher.Verify("wrong-password-2026", hash));
        Assert.False(PasswordHasher.Verify(string.Empty, hash));
        Assert.False(PasswordHasher.Verify("correct-password-2026", string.Empty));
    }

    [Fact]
    public void Verify_RejectsLegacyUnsaltedSha256AndPlaintext_ZeroLegacyCompat()
    {
        const string plainText = "admin123456789";
        // 旧式明文直比必须拒绝
        Assert.False(PasswordHasher.Verify(plainText, plainText));

        // 旧式无盐 64 位 SHA-256 必须拒绝
        var legacySha256 = Convert.ToHexString(
            System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(plainText)))
            .ToLowerInvariant();
        Assert.False(PasswordHasher.Verify(plainText, legacySha256));
    }
}
