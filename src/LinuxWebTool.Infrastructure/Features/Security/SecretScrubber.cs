using LinuxWebTool.Contracts.Features.Security.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Security;

/// <summary>
/// 线程安全、无锁读取的有界密钥脱敏器。
/// - 最小长度 4（避免短数字/布尔值误伤正常日志）；
/// - 最多保留 512 个密钥，按长度降序生成不可变快照，防止部分前缀掩码残留。
/// </summary>
public sealed class SecretScrubber : ISecretScrubber
{
    private const int MaxRegisteredSecrets = 512;
    private const int MinSecretLength = 4;

    private readonly object _gate = new();
    private readonly List<string> _secrets = [];
    private volatile string[] _orderedSnapshot = [];

    public void RegisterSecret(string? secretValue)
    {
        if (string.IsNullOrEmpty(secretValue) || secretValue.Length < MinSecretLength)
        {
            return;
        }

        lock (_gate)
        {
            if (_secrets.Contains(secretValue))
            {
                return;
            }

            if (_secrets.Count >= MaxRegisteredSecrets)
            {
                _secrets.RemoveAt(0);
            }

            _secrets.Add(secretValue);
            _orderedSnapshot = _secrets
                .OrderByDescending(s => s.Length)
                .ToArray();
        }
    }

    public string Scrub(string? text)
    {
        if (string.IsNullOrEmpty(text))
        {
            return text ?? string.Empty;
        }

        var snapshot = _orderedSnapshot;
        if (snapshot.Length == 0)
        {
            return text;
        }

        var result = text;
        foreach (var secret in snapshot)
        {
            if (result.Contains(secret, StringComparison.Ordinal))
            {
                result = result.Replace(secret, "***", StringComparison.Ordinal);
            }
        }

        return result;
    }
}
