using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using LinuxWebTool.Infrastructure.Shared.Support;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>运行时轮换本机代理令牌的结果（明文令牌仅随返回值返回一次，绝不落盘或写日志）。</summary>
public sealed record AgentTokenRotationResult(bool Succeeded, string? Token, string? Error);

/// <summary>两阶段轮换 Begin 结果：新令牌在宽限期内与旧令牌同时有效。</summary>
public sealed record AgentTokenRotationBeginResult(bool Succeeded, string? Token, DateTimeOffset? ExpiresAtUtc, string? Error);

/// <summary>运行时撤销本机代理令牌的结果。</summary>
public sealed record AgentTokenRevocationResult(bool Succeeded, string? Error);

/// <summary>运行时设置维护挂起状态的结果。</summary>
public sealed record AgentMaintenanceResult(bool Succeeded, bool Paused, string? Error);

/// <summary>
/// 节点身份：持久化 NodeId、部署模式与维护状态、解析/生成代理令牌哈希（仅持久化 SHA-256）、
/// 固定时间令牌校验与指纹输出。支持 full ↔ agent 运行时热切换、两阶段无损令牌轮换与维护挂起。
/// </summary>
public sealed class AgentNodeIdentity
{
    public const string Protocol = "lwt-agent-v1";
    public const string TokenSourceEnv = "env";
    public const string TokenSourceFile = "file";
    public const string TokenSourceNone = "none";
    public const int DefaultTokenRotationGraceSeconds = 60;

    private readonly ILogger<AgentNodeIdentity> _logger;
    private readonly string _tokenFilePath;
    private readonly string _deployModeFilePath;
    private readonly string _maintenanceFilePath;
    private readonly Lock _tokenGate = new();
    private readonly Lock _modeGate = new();
    private readonly Lock _maintenanceGate = new();
    private readonly AgentNodeOptions _options;
    private readonly TimeProvider _time;
    private readonly string _hostname;
    private readonly string _version;
    private readonly string _osArch;
    private readonly string _nodeId;
    private byte[]? _expectedTokenHash;
    private byte[]? _pendingTokenHash;
    private DateTimeOffset _pendingExpiresAtUtc;
    private int _currentMode;
    private int _maintenancePaused;

    public AgentNodeIdentity(
        AgentNodeOptions options,
        DataPaths dataPaths,
        ILogger<AgentNodeIdentity> logger,
        TimeProvider? timeProvider = null)
    {
        _logger = logger;
        _options = options;
        _time = timeProvider ?? TimeProvider.System;
        _tokenFilePath = dataPaths.PathFor("agent-token.sha256");
        _deployModeFilePath = dataPaths.PathFor("deploy-mode.txt");
        _maintenanceFilePath = dataPaths.PathFor("node-maintenance.txt");
        _hostname = ResolveHostname();
        _version = Assembly.GetEntryAssembly()?.GetName().Version?.ToString() ?? "unknown";
        _osArch = RuntimeInformation.OSArchitecture.ToString();
        _nodeId = LoadOrCreateNodeId(dataPaths, logger);

        var initialMode = ResolveInitialMode(options, _deployModeFilePath, logger);
        options.Mode = initialMode;
        Volatile.Write(ref _currentMode, (int)initialMode);
        Volatile.Write(ref _maintenancePaused, LoadMaintenancePaused(_maintenanceFilePath, logger) ? 1 : 0);
        _expectedTokenHash = ResolveTokenHash(options, _tokenFilePath, logger);

        logger.LogInformation(
            "节点身份初始化完成：NodeId={NodeId}，模式={Mode}，模式锁定={ModeLocked}，令牌来源={TokenSource}，局域网发现={Discovery}，主控纳管={InvokeEnabled}，维护挂起={Maintenance}",
            _nodeId, Mode, IsModeLockedByEnv ? "on" : "off", TokenSource, Options.DiscoveryEnabled ? "on" : "off",
            AgentInvokeEnabled ? "on" : "off", MaintenancePaused ? "on" : "off");
    }

    public AgentNodeOptions Options => _options;
    public string NodeId => _nodeId;
    public string Hostname => _hostname;
    public string Version => _version;
    public string OsArch => _osArch;
    public DeploymentMode CurrentMode => (DeploymentMode)Volatile.Read(ref _currentMode);
    public string Mode => CurrentMode == DeploymentMode.Agent ? "agent" : "full";
    public bool IsAgentMode => CurrentMode == DeploymentMode.Agent;
    public bool MaintenancePaused => Volatile.Read(ref _maintenancePaused) != 0;

    /// <summary>部署模式是否被环境变量锁定，锁定后禁止运行时热切换。</summary>
    public bool IsModeLockedByEnv => Options.IsModeLockedByEnv;

    /// <summary>两阶段令牌轮换宽限期（默认 60 秒）。</summary>
    public TimeSpan TokenRotationGracePeriod { get; set; } = TimeSpan.FromSeconds(DefaultTokenRotationGraceSeconds);

    /// <summary>令牌是否被显式配置（环境变量 / Agent:Token）锁定，锁定后禁止在线轮换或撤销。</summary>
    public bool IsTokenLockedByEnv => !string.IsNullOrWhiteSpace(Options.ConfiguredToken);

    /// <summary>当前令牌来源："env" / "file" / "none"。</summary>
    public string TokenSource
    {
        get
        {
            if (IsTokenLockedByEnv)
            {
                return TokenSourceEnv;
            }
            return Volatile.Read(ref _expectedTokenHash) is { Length: 32 } ? TokenSourceFile : TokenSourceNone;
        }
    }

    public bool AgentInvokeEnabled => Volatile.Read(ref _expectedTokenHash) is { Length: 32 };

    /// <summary>运行时热切换部署模式：持久化到 data/deploy-mode.txt 并实时更新内存状态。</summary>
    public bool SetMode(DeploymentMode mode)
    {
        if (IsModeLockedByEnv)
        {
            return false;
        }

        lock (_modeGate)
        {
            try
            {
                WriteAtomic(_deployModeFilePath, mode == DeploymentMode.Agent ? "agent" : "full");
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "持久化部署模式失败: {File}", _deployModeFilePath);
                return false;
            }

            Volatile.Write(ref _currentMode, (int)mode);
            Options.Mode = mode;
            _logger.LogInformation("本机部署模式已热切换为 {Mode}（运行时生效，无需重启）", mode == DeploymentMode.Agent ? "agent" : "full");
            return true;
        }
    }

    /// <summary>运行时设置维护挂起状态：持久化到 data/node-maintenance.txt 并实时更新内存状态。</summary>
    public AgentMaintenanceResult SetMaintenancePaused(bool paused)
    {
        lock (_maintenanceGate)
        {
            try
            {
                WriteAtomic(_maintenanceFilePath, paused ? "true" : "false");
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "持久化维护状态失败: {File}", _maintenanceFilePath);
                return new AgentMaintenanceResult(false, MaintenancePaused, "持久化维护状态失败");
            }

            Volatile.Write(ref _maintenancePaused, paused ? 1 : 0);
            _logger.LogInformation("本机维护挂起状态已切换为 {Paused}", paused ? "paused" : "resumed");
            return new AgentMaintenanceResult(true, paused, null);
        }
    }

    public bool ValidateToken(string? candidate)
    {
        if (string.IsNullOrWhiteSpace(candidate))
        {
            return false;
        }

        var actual = SHA256.HashData(Encoding.UTF8.GetBytes(candidate.Trim()));
        lock (_tokenGate)
        {
            if (_expectedTokenHash is { Length: 32 } expected && CryptographicOperations.FixedTimeEquals(actual, expected))
            {
                return true;
            }

            if (_pendingTokenHash is { Length: 32 } pending)
            {
                if (_pendingExpiresAtUtc > _time.GetUtcNow() && CryptographicOperations.FixedTimeEquals(actual, pending))
                {
                    return true;
                }

                if (_pendingExpiresAtUtc <= _time.GetUtcNow())
                {
                    _pendingTokenHash = null;
                    _pendingExpiresAtUtc = default;
                }
            }
        }

        return false;
    }

    /// <summary>
    /// 运行时轮换令牌：生成 32 字节（64 位 hex）随机令牌，仅将 SHA-256 哈希落盘并立即更新内存哈希。
    /// 明文令牌仅在返回值中提供一次，不写日志。
    /// </summary>
    public AgentTokenRotationResult RotateToken()
    {
        if (IsTokenLockedByEnv)
        {
            return new AgentTokenRotationResult(false, null, "代理节点令牌由环境变量锁定，无法在线轮换");
        }

        lock (_tokenGate)
        {
            var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(token));
            var hashHex = Convert.ToHexStringLower(hash);
            try
            {
                WriteAtomic(_tokenFilePath, hashHex);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "持久化代理节点令牌哈希失败: {File}", _tokenFilePath);
                return new AgentTokenRotationResult(false, null, "持久化代理节点令牌哈希失败");
            }

            Volatile.Write(ref _expectedTokenHash, hash);
            _pendingTokenHash = null;
            _pendingExpiresAtUtc = default;
            _logger.LogInformation("本机代理节点令牌已在运行时轮换，旧令牌立即失效");
            return new AgentTokenRotationResult(true, token, null);
        }
    }

    /// <summary>
    /// 两阶段无损轮换第一阶段：生成新令牌并写入待定哈希（60 秒宽限期），旧令牌继续有效，
    /// 避免主控端更新令牌期间断链失联。本阶段不改写持久化令牌文件。
    /// </summary>
    public AgentTokenRotationBeginResult BeginTokenRotation()
    {
        if (IsTokenLockedByEnv)
        {
            return new AgentTokenRotationBeginResult(false, null, null, "代理节点令牌由环境变量锁定，无法在线轮换");
        }

        lock (_tokenGate)
        {
            var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(token));
            var expiresAt = _time.GetUtcNow().Add(TokenRotationGracePeriod);
            _pendingTokenHash = hash;
            _pendingExpiresAtUtc = expiresAt;
            _logger.LogInformation("已开始两阶段令牌轮换：旧令牌在宽限期内继续有效，截止 {ExpiresAtUtc:O}", expiresAt);
            return new AgentTokenRotationBeginResult(true, token, expiresAt, null);
        }
    }

    /// <summary>
    /// 两阶段无损轮换第二阶段：校验新令牌与未过期的待定哈希一致后，原子落盘并提升为当前令牌，
    /// 清除待定哈希，旧令牌立刻作废。
    /// </summary>
    public AgentTokenRotationResult CommitTokenRotation(string? newToken)
    {
        if (IsTokenLockedByEnv)
        {
            return new AgentTokenRotationResult(false, null, "代理节点令牌由环境变量锁定，无法在线轮换");
        }

        if (string.IsNullOrWhiteSpace(newToken))
        {
            return new AgentTokenRotationResult(false, null, "新令牌不能为空");
        }

        lock (_tokenGate)
        {
            if (_pendingTokenHash is not { Length: 32 } pending)
            {
                return new AgentTokenRotationResult(false, null, "没有待提交的令牌轮换，请先执行 rotate-begin");
            }

            if (_pendingExpiresAtUtc <= _time.GetUtcNow())
            {
                _pendingTokenHash = null;
                _pendingExpiresAtUtc = default;
                return new AgentTokenRotationResult(false, null, "令牌轮换宽限期已过期，请重新执行 rotate-begin");
            }

            var candidateHash = SHA256.HashData(Encoding.UTF8.GetBytes(newToken.Trim()));
            if (!CryptographicOperations.FixedTimeEquals(candidateHash, pending))
            {
                return new AgentTokenRotationResult(false, null, "新令牌与待提交令牌不匹配");
            }

            try
            {
                WriteAtomic(_tokenFilePath, Convert.ToHexStringLower(candidateHash));
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "持久化代理节点令牌哈希失败: {File}", _tokenFilePath);
                return new AgentTokenRotationResult(false, null, "持久化代理节点令牌哈希失败");
            }

            Volatile.Write(ref _expectedTokenHash, pending);
            _pendingTokenHash = null;
            _pendingExpiresAtUtc = default;
            _logger.LogInformation("两阶段令牌轮换已提交：新令牌生效，旧令牌立即失效");
            return new AgentTokenRotationResult(true, null, null);
        }
    }

    /// <summary>运行时撤销令牌：删除持久化哈希文件并清空内存哈希，立即关闭主控纳管入口。</summary>
    public AgentTokenRevocationResult RevokeToken()
    {
        if (IsTokenLockedByEnv)
        {
            return new AgentTokenRevocationResult(false, "代理节点令牌由环境变量锁定，无法在线撤销");
        }

        lock (_tokenGate)
        {
            try
            {
                if (File.Exists(_tokenFilePath))
                {
                    File.Delete(_tokenFilePath);
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "删除代理节点令牌哈希文件失败: {File}", _tokenFilePath);
                return new AgentTokenRevocationResult(false, "删除代理节点令牌哈希文件失败");
            }

            Volatile.Write(ref _expectedTokenHash, null);
            _pendingTokenHash = null;
            _pendingExpiresAtUtc = default;
            _logger.LogInformation("本机代理节点令牌已在运行时撤销，主控纳管入口立即关闭");
            return new AgentTokenRevocationResult(true, null);
        }
    }

    public bool IsRemoteAllowed(IPAddress? remoteAddress) => CidrMatcher.IsAllowed(Options.AllowedCidrs, remoteAddress);

    public AgentPingResponse CreatePingResponse() =>
        new(NodeId, Hostname, Version, OsArch, Mode, Protocol, AgentInvokeEnabled, MaintenancePaused);

    public SelfAgentConfigDto CreateSelfAgentConfig() =>
        new(
            NodeId,
            Hostname,
            Version,
            OsArch,
            Mode,
            AgentInvokeEnabled,
            TokenSource,
            IsTokenLockedByEnv,
            Options.DiscoveryEnabled,
            Options.DiscoveryPort,
            Options.AllowedCidrs?.ToList() ?? new List<string>(),
            Options.EnablePlugins,
            IsModeLockedByEnv,
            MaintenancePaused);

    public LanDiscoveryReply CreateDiscoveryReply(string? nonce, int httpPort) =>
        new(nonce, NodeId, Hostname, httpPort, Mode, Version, OsArch);

    private static string ResolveHostname()
    {
        try
        {
            return Environment.MachineName;
        }
        catch
        {
            return "unknown";
        }
    }

    private static DeploymentMode ResolveInitialMode(AgentNodeOptions options, string deployModeFile, ILogger logger)
    {
        if (options.IsModeLockedByEnv)
        {
            return options.Mode;
        }

        try
        {
            if (!File.Exists(deployModeFile))
            {
                return options.Mode;
            }

            var persisted = File.ReadAllText(deployModeFile).Trim();
            if (AgentNodeOptions.TryParseMode(persisted, out var parsed))
            {
                logger.LogInformation("已从 {File} 加载持久化部署模式: {Mode}", deployModeFile, persisted);
                return parsed;
            }

            logger.LogWarning("持久化部署模式文件内容无效，已忽略: {File}", deployModeFile);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "读取持久化部署模式失败，已忽略: {File}", deployModeFile);
        }

        return options.Mode;
    }

    private static bool LoadMaintenancePaused(string path, ILogger logger)
    {
        try
        {
            if (!File.Exists(path))
            {
                return false;
            }

            var raw = File.ReadAllText(path).Trim().ToLowerInvariant();
            return raw is "true" or "1" or "yes" or "on" or "paused";
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "读取维护挂起状态失败，按未挂起处理: {File}", path);
            return false;
        }
    }

    private static void WriteAtomic(string path, string content)
    {
        var tempFile = path + ".tmp-" + Guid.NewGuid().ToString("N");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        try
        {
            File.WriteAllText(tempFile, content);
            File.Move(tempFile, path, overwrite: true);
        }
        catch
        {
            try { File.Delete(tempFile); } catch { }
            throw;
        }
    }

    private static string LoadOrCreateNodeId(DataPaths dataPaths, ILogger logger)
    {
        var path = dataPaths.PathFor("node-id.txt");
        try
        {
            if (File.Exists(path))
            {
                var existing = File.ReadAllText(path).Trim();
                if (IsValidNodeId(existing))
                {
                    return existing;
                }
            }
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "读取节点指纹失败，将重新生成: {File}", path);
        }

        var generated = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8));
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, generated);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "持久化节点指纹失败: {File}", path);
        }
        return generated;
    }

    private static bool IsValidNodeId(string value) =>
        value.Length is >= 8 and <= 64 && value.All(Uri.IsHexDigit);

    private static byte[]? ResolveTokenHash(AgentNodeOptions options, string tokenFile, ILogger logger)
    {
        if (!string.IsNullOrWhiteSpace(options.ConfiguredToken))
        {
            logger.LogInformation("代理节点令牌来自显式配置（{Env} / Agent:Token），主控纳管入口已启用", AgentNodeOptions.AgentTokenEnvVar);
            return SHA256.HashData(Encoding.UTF8.GetBytes(options.ConfiguredToken));
        }

        if (File.Exists(tokenFile))
        {
            try
            {
                var text = File.ReadAllText(tokenFile).Trim();
                if (text.Length == 64)
                {
                    var loaded = Convert.FromHexString(text);
                    logger.LogInformation("代理节点令牌哈希已从 {File} 加载，主控纳管入口已启用", tokenFile);
                    return loaded;
                }
                logger.LogWarning("代理节点令牌哈希文件格式无效，已忽略: {File}", tokenFile);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "读取代理节点令牌哈希失败: {File}", tokenFile);
            }
        }

        if (!options.IsAgentMode)
        {
            return null;
        }

        // Agent 模式首次启动：生成 32 字节（256-bit）高熵随机令牌，仅打印一次明文，仅持久化 SHA-256 哈希。
        var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(token));
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(tokenFile)!);
            File.WriteAllText(tokenFile, Convert.ToHexStringLower(hash));
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "持久化代理节点令牌哈希失败: {File}", tokenFile);
        }

        logger.LogWarning(
            "Agent 模式首次启动已自动生成代理节点令牌（明文仅本次打印，请立即保存）：{Token}。仅 SHA-256 哈希已写入 {File}",
            token, tokenFile);
        return hash;
    }
}
