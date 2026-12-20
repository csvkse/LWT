using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.Infrastructure.Shared.Support;
using Microsoft.Extensions.Configuration;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace LinuxWebTool.Infrastructure.Features.Security.Adapters;

public sealed class JwtOptions
{
    public const string SectionName = "Jwt";

    public string SecretKey { get; set; } = string.Empty;
    public string Issuer { get; set; } = "LinuxWebTool";
    public string Audience { get; set; } = "LinuxWebTool";

    /// <summary>Token 默认有效时长（小时）。默认 24 小时。</summary>
    public int ExpireHours { get; set; } = 24;

    /// <summary>触发自动续期的剩余时间阈值（小时）。默认 12 小时。</summary>
    public int RefreshThresholdHours { get; set; } = 12;

    /// <summary>是否开启滑动窗口自动续期。默认 true。</summary>
    public bool EnableAutoRenewal { get; set; } = true;
}

/// <summary>
/// HS256 JWT 签发与验签器：
/// - 支持 kid + 双密钥平滑轮换（current 签发，current + previous 共同验签）；
/// - 每次签发注入唯一 jti（支持 SQLite 持久化单会话吊销）；
/// - 密钥文件原子写入并收敛 Linux 0600 权限。
/// </summary>
public sealed class JwtIssuer
{
    private readonly JwtOptions _options;
    private readonly string _secretFilePath;
    private readonly object _keyLock = new();
    private KeySlot _currentKey;
    private KeySlot? _previousKey;

    private sealed record KeySlot(string Kid, SymmetricSecurityKey Key, string Secret);

    public JwtIssuer(IConfiguration configuration, DataPaths dataPaths)
    {
        _options = configuration.GetSection(JwtOptions.SectionName).Get<JwtOptions>() ?? new JwtOptions();
        _secretFilePath = dataPaths.PathFor("jwt-secret.key");

        if (!string.IsNullOrWhiteSpace(_options.SecretKey) && _options.SecretKey.Length >= 32)
        {
            _currentKey = CreateSlot("cfg", _options.SecretKey);
        }
        else
        {
            (_currentKey, _previousKey) = LoadOrCreateKeyRing(_secretFilePath);
            _options.SecretKey = _currentKey.Secret;
        }
    }

    public JwtOptions Options => _options;

    public SymmetricSecurityKey SigningKey
    {
        get { lock (_keyLock) { return _currentKey.Key; } }
    }

    public string CurrentKid
    {
        get { lock (_keyLock) { return _currentKey.Kid; } }
    }

    public static readonly JsonWebTokenHandler TokenHandler = new();

    public (string Token, DateTime ExpiresAt) Issue(string userName, string? securityStamp = null, TimeSpan? lifetime = null)
    {
        var now = DateTime.UtcNow;
        var expiresAt = now.Add(lifetime ?? TimeSpan.FromHours(_options.ExpireHours));
        var jti = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();

        var claims = new Dictionary<string, object>
        {
            [JwtClaimNames.Subject] = userName,
            [JwtClaimNames.Jti] = jti,
        };
        if (!string.IsNullOrEmpty(securityStamp))
        {
            claims[JwtClaimNames.Stamp] = securityStamp;
        }

        SymmetricSecurityKey signingKey;
        lock (_keyLock)
        {
            signingKey = _currentKey.Key;
        }

        var descriptor = new SecurityTokenDescriptor
        {
            Issuer = _options.Issuer,
            Audience = _options.Audience,
            IssuedAt = now,
            NotBefore = now,
            Expires = expiresAt,
            SigningCredentials = new SigningCredentials(signingKey, SecurityAlgorithms.HmacSha256),
            Claims = claims,
        };
        var token = TokenHandler.CreateToken(descriptor);
        return (token, expiresAt);
    }

    /// <summary>轮换签发密钥：原 current 下沉为 previous，保证在线会话在平滑期内不掉线。</summary>
    public string RotateSigningKey()
    {
        lock (_keyLock)
        {
            var next = GenerateSlot();
            _previousKey = _currentKey;
            _currentKey = next;
            _options.SecretKey = next.Secret;
            PersistKeyRing(_secretFilePath, _currentKey, _previousKey);
            return next.Kid;
        }
    }

    /// <summary>判断已通过认证管线验签的 JWT 是否达到滑动窗口续期阈值。</summary>
    public bool ShouldRenew(string rawToken, out string userName, out string securityStamp)
    {
        userName = string.Empty;
        securityStamp = string.Empty;
        if (!_options.EnableAutoRenewal || string.IsNullOrWhiteSpace(rawToken))
        {
            return false;
        }

        try
        {
            if (!TokenHandler.CanReadToken(rawToken)) return false;

            var jwt = TokenHandler.ReadJsonWebToken(rawToken);
            userName = jwt.Subject ?? string.Empty;
            if (string.IsNullOrWhiteSpace(userName)) return false;

            if (jwt.TryGetClaim("stamp", out var stampClaim) && stampClaim is not null)
            {
                securityStamp = stampClaim.Value;
            }

            var remaining = jwt.ValidTo - DateTime.UtcNow;
            var threshold = TimeSpan.FromHours(Math.Max(1, _options.RefreshThresholdHours));
            return remaining > TimeSpan.Zero && remaining <= threshold;
        }
        catch
        {
            return false;
        }
    }

    public bool ShouldRenew(string rawToken, out string userName) => ShouldRenew(rawToken, out userName, out _);

    public TokenValidationParameters BuildValidationParameters() => new()
    {
        ValidateIssuer = true,
        ValidIssuer = _options.Issuer,
        ValidateAudience = true,
        ValidAudience = _options.Audience,
        ValidateIssuerSigningKey = true,
        IssuerSigningKeyResolver = (_, _, _, _) =>
        {
            lock (_keyLock)
            {
                return _previousKey is not null
                    ? new SecurityKey[] { _currentKey.Key, _previousKey.Key }
                    : new SecurityKey[] { _currentKey.Key };
            }
        },
        ValidateLifetime = true,
        ClockSkew = TimeSpan.FromMinutes(1),
        NameClaimType = "sub",
    };

    private static KeySlot CreateSlot(string kid, string secret)
    {
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(secret)) { KeyId = kid };
        return new KeySlot(kid, key, secret);
    }

    private static KeySlot GenerateSlot()
    {
        var kid = "k_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(6)).ToLowerInvariant();
        var secret = Convert.ToBase64String(RandomNumberGenerator.GetBytes(64));
        return CreateSlot(kid, secret);
    }

    private static (KeySlot Current, KeySlot? Previous) LoadOrCreateKeyRing(string secretFile)
    {
        if (File.Exists(secretFile))
        {
            var raw = File.ReadAllText(secretFile).Trim();
            if (raw.StartsWith('{'))
            {
                try
                {
                    if (JsonNode.Parse(raw) is JsonObject obj &&
                        obj["current"] is JsonObject curObj)
                    {
                        var curKid = curObj["kid"]?.GetValue<string>();
                        var curSecret = curObj["secret"]?.GetValue<string>();
                        if (!string.IsNullOrWhiteSpace(curKid) && !string.IsNullOrWhiteSpace(curSecret) && curSecret.Length >= 32)
                        {
                            var current = CreateSlot(curKid, curSecret);
                            KeySlot? previous = null;
                            if (obj["previous"] is JsonObject prevObj)
                            {
                                var prevKid = prevObj["kid"]?.GetValue<string>();
                                var prevSecret = prevObj["secret"]?.GetValue<string>();
                                if (!string.IsNullOrWhiteSpace(prevKid) && !string.IsNullOrWhiteSpace(prevSecret) && prevSecret.Length >= 32)
                                {
                                    previous = CreateSlot(prevKid, prevSecret);
                                }
                            }
                            SecureFileWriter.EnsureOwnerOnlyPermissions(secretFile);
                            return (current, previous);
                        }
                    }
                }
                catch { }
            }
        }

        var fresh = GenerateSlot();
        PersistKeyRing(secretFile, fresh, null);
        return (fresh, null);
    }

    private static void PersistKeyRing(string secretFile, KeySlot current, KeySlot? previous)
    {
        var root = new JsonObject
        {
            ["current"] = new JsonObject
            {
                ["kid"] = current.Kid,
                ["secret"] = current.Secret,
            },
        };
        if (previous is not null)
        {
            root["previous"] = new JsonObject
            {
                ["kid"] = previous.Kid,
                ["secret"] = previous.Secret,
            };
        }

        SecureFileWriter.WriteTextAtomic(
            secretFile,
            root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }),
            ownerOnly: true);
    }
}
