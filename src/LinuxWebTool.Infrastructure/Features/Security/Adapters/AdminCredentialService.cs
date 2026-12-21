using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.Infrastructure.Shared.Support;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Security.Adapters;

/// <summary>不可变管理员账户快照（配合 Volatile 读写消除并发改密竞态）。</summary>
public sealed record AdminAccount(
    string UserName,
    string PasswordHash,
    string SecurityStamp)
{
    public static readonly AdminAccount Empty = new("admin", string.Empty, string.Empty);
}

/// <summary>
/// 单管理员账户服务，旧版 SHA256 在首次成功认证时升级到 PBKDF2-SHA256。
/// - 不可变快照 + Interlocked 原子切换，杜绝读写竞态；
/// - admin.json 原子落盘且收敛 POSIX 0600 权限。
/// </summary>
public sealed class AdminCredentialService
{
    private readonly string _filePath;
    private readonly ILogger<AdminCredentialService> _logger;
    private AdminAccount _account = AdminAccount.Empty;
    private readonly Lock _writeLock = new();

    public AdminCredentialService(IConfiguration configuration, DataPaths dataPaths, ILogger<AdminCredentialService> logger)
    {
        _logger = logger;
        _filePath = dataPaths.PathFor("admin.json");
        Initialize(configuration);
    }

    public AdminAccount Account => Volatile.Read(ref _account);

    public bool Validate(string userName, string password)
    {
        var snap = Account;
        if (!string.Equals(userName, snap.UserName, StringComparison.Ordinal)) return false;
        if (!IsLegacyHash(snap.PasswordHash)) return PasswordHasher.Verify(password, snap.PasswordHash);

        var candidate = SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("LinuxWebTool::v1::" + password));
        if (!CryptographicOperations.FixedTimeEquals(candidate, Convert.FromHexString(snap.PasswordHash)))
            return false;

        lock (_writeLock)
        {
            if (!ReferenceEquals(Account, snap))
                return Validate(userName, password);

            var upgraded = snap with { PasswordHash = PasswordHasher.Hash(password) };
            Persist(upgraded, generatedPassword: null);
            Volatile.Write(ref _account, upgraded);
            return true;
        }
    }

    private static bool IsLegacyHash(string? hash) =>
        hash is { Length: 64 } && hash.All(char.IsAsciiHexDigit);

    public bool ValidateSecurityStamp(string? stamp)
    {
        var snap = Account;
        if (string.IsNullOrEmpty(snap.SecurityStamp) || string.IsNullOrEmpty(stamp))
        {
            return false;
        }

        var left = System.Text.Encoding.UTF8.GetBytes(snap.SecurityStamp);
        var right = System.Text.Encoding.UTF8.GetBytes(stamp);
        return left.Length == right.Length && CryptographicOperations.FixedTimeEquals(left, right);
    }

    public void RestoreSecurityStamp(string stamp)
    {
        lock (_writeLock) RestoreSecurityStampCore(stamp);
    }

    private void RestoreSecurityStampCore(string stamp)
    {
        if (string.IsNullOrWhiteSpace(stamp))
        {
            return;
        }

        var snap = Account;
        var updated = snap with { SecurityStamp = stamp.Trim() };
        Interlocked.Exchange(ref _account, updated);
        Persist(updated, generatedPassword: null);
    }

    /// <summary>轮换安全戳记，立即使全部已签发管理员会话与资源票据失效。</summary>
    public string RotateSecurityStamp()
    {
        lock (_writeLock) return RotateSecurityStampCore();
    }

    private string RotateSecurityStampCore()
    {
        var snap = Account;
        var newStamp = Guid.NewGuid().ToString("N");
        var updated = snap with { SecurityStamp = newStamp };
        Interlocked.Exchange(ref _account, updated);
        Persist(updated, generatedPassword: null);
        _logger.LogInformation("管理员安全戳记已轮换，所有既有会话已吊销");
        return newStamp;
    }

    /// <summary>修改管理员用户名与/或密码，自动轮换 SecurityStamp 并清除初始明文密码字段。</summary>
    public void UpdateCredential(string? newUserName, string? newPassword)
    {
        lock (_writeLock) UpdateCredentialCore(newUserName, newPassword);
    }

    private void UpdateCredentialCore(string? newUserName, string? newPassword)
    {
        var snap = Account;
        var userName = snap.UserName;
        var hash = snap.PasswordHash;
        var changed = false;

        if (!string.IsNullOrWhiteSpace(newUserName) && !string.Equals(userName, newUserName.Trim(), StringComparison.Ordinal))
        {
            userName = newUserName.Trim();
            changed = true;
        }
        if (!string.IsNullOrWhiteSpace(newPassword))
        {
            hash = PasswordHasher.Hash(newPassword);
            changed = true;
        }

        var stamp = (changed || string.IsNullOrEmpty(snap.SecurityStamp))
            ? Guid.NewGuid().ToString("N")
            : snap.SecurityStamp;

        var updated = new AdminAccount(userName, hash, stamp);
        Interlocked.Exchange(ref _account, updated);
        Persist(updated, generatedPassword: null);
        _logger.LogInformation("管理员凭据已修改：用户名 {UserName}，安全戳记已轮换", updated.UserName);
    }

    private void Initialize(IConfiguration configuration)
    {
        var configuredUserName = configuration["Admin:UserName"];
        var configuredPassword = configuration["Admin:Password"];
        if (!string.IsNullOrEmpty(configuredPassword))
        {
            var userName = string.IsNullOrWhiteSpace(configuredUserName) ? "admin" : configuredUserName.Trim();
            string hash;
            string stamp;
            if (TryLoadFromFile(out var loaded) &&
                string.Equals(loaded.UserName, userName, StringComparison.Ordinal) &&
                PasswordHasher.Verify(configuredPassword, loaded.PasswordHash) &&
                !string.IsNullOrEmpty(loaded.SecurityStamp))
            {
                hash = loaded.PasswordHash;
                stamp = loaded.SecurityStamp;
            }
            else
            {
                hash = PasswordHasher.Hash(configuredPassword);
                stamp = Guid.NewGuid().ToString("N");
            }

            var acc = new AdminAccount(userName, hash, stamp);
            Interlocked.Exchange(ref _account, acc);
            Persist(acc, generatedPassword: null);
            _logger.LogInformation("管理员账户来自显式配置（Admin__UserName / Admin__Password）：用户名 {UserName}", userName);
            return;
        }

        if (TryLoadFromFile(out var existing))
        {
            Interlocked.Exchange(ref _account, existing);
            SecureFileWriter.EnsureOwnerOnlyPermissions(_filePath);
            return;
        }

        var generatedPassword = GenerateRandomPassword();
        var fresh = new AdminAccount(
            string.IsNullOrWhiteSpace(configuredUserName) ? "admin" : configuredUserName.Trim(),
            PasswordHasher.Hash(generatedPassword),
            Guid.NewGuid().ToString("N"));
        Interlocked.Exchange(ref _account, fresh);
        Persist(fresh, generatedPassword);
        _logger.LogWarning("首次启动已生成管理员账户：用户名 {UserName}（初始密码已以 0600 权限写入 {File}，请尽快登录修改）",
            fresh.UserName, _filePath);
    }

    private void Persist(AdminAccount account, string? generatedPassword)
    {
        var persisted = new JsonObject
        {
            ["userName"] = account.UserName,
            ["passwordHash"] = account.PasswordHash,
            ["securityStamp"] = account.SecurityStamp,
        };
        if (generatedPassword is not null)
        {
            persisted["generatedPassword"] = generatedPassword;
        }

        SecureFileWriter.WriteTextAtomic(
            _filePath,
            persisted.ToJsonString(new JsonSerializerOptions { WriteIndented = true }),
            ownerOnly: true);
    }

    private bool TryLoadFromFile(out AdminAccount account)
    {
        account = AdminAccount.Empty;
        try
        {
            if (!File.Exists(_filePath))
            {
                return false;
            }

            var node = JsonNode.Parse(File.ReadAllText(_filePath));
            if (node is not JsonObject obj) return false;

            var userName = obj["userName"]?.GetValue<string>();
            var hash = obj["passwordHash"]?.GetValue<string>();

            if (string.IsNullOrEmpty(userName) || !(PasswordHasher.IsValidPhcHash(hash) || IsLegacyHash(hash)))
            {
                _logger.LogWarning("{File} 中管理员用户名或密码哈希无效", _filePath);
                return false;
            }

            var stamp = obj["securityStamp"]?.GetValue<string>();
            var needsPersist = false;
            if (string.IsNullOrWhiteSpace(stamp))
            {
                stamp = Guid.NewGuid().ToString("N");
                needsPersist = true;
            }

            account = new AdminAccount(userName, hash!, stamp);
            if (needsPersist)
            {
                Persist(account, obj["generatedPassword"]?.GetValue<string>());
            }

            _logger.LogInformation("管理员账户已从 {File} 加载（用户名 {UserName}）", _filePath, userName);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "读取管理员配置文件失败");
            return false;
        }
    }

    private static string GenerateRandomPassword()
    {
        const string chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        var bytes = RandomNumberGenerator.GetBytes(16);
        return new string(bytes.Select(b => chars[b % chars.Length]).ToArray());
    }
}
