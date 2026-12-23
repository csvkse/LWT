using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;
using System.Text.Json.Serialization;
namespace LinuxWebTool.Contracts.Features.Terminal.Contracts;

/// <summary>PTY 会话启动参数。</summary>
public sealed record PtyStartOptions(
    string? Executable = null,
    IReadOnlyList<string>? Arguments = null,
    string? WorkingDirectory = null,
    int Columns = 80,
    int Rows = 24,
    IReadOnlyDictionary<string, string>? EnvironmentVariables = null,
    string Target = "container",
    int? TargetPid = null);

/// <summary>PTY 会话抽象。</summary>
public interface IPtySession : IAsyncDisposable
{
    string SessionId { get; }
    int ProcessId { get; }
    bool IsNativePty => false;
    bool HasExited { get; }
    int? ExitCode => null;
    bool? IsShellIdle => null;
    Stream StandardInput { get; }
    Stream StandardOutput { get; }
    Task ResizeAsync(int columns, int rows, CancellationToken cancellationToken = default);
    Task TerminateAsync(CancellationToken cancellationToken = default);
}

/// <summary>PTY 引擎抽象。</summary>
public interface IPtyEngine
{
    bool IsSupported { get; }
    Task<IPtySession> StartSessionAsync(PtyStartOptions options, CancellationToken cancellationToken = default);
}

/// <summary>PTY 会话管理器抽象。</summary>
public interface IPtySessionManager
{
    Task<IPtySession> CreateSessionAsync(PtyStartOptions options, CancellationToken cancellationToken = default);
    IPtySession? GetSession(string sessionId);
    Task<bool> CloseSessionAsync(string sessionId, CancellationToken cancellationToken = default);
    IReadOnlyList<TerminalSessionInfo> ListSessions();
    TerminalSessionInfo? GetSessionInfo(string sessionId);
    IPtyAttachment? Attach(string sessionId, long afterSequence = 0, bool takeover = false, bool readOnly = false);
    Task WriteInputAsync(string sessionId, ReadOnlyMemory<byte> input, CancellationToken cancellationToken = default);
    Task<bool> TryChangeDirectoryAsync(string sessionId, string workingDirectory, CancellationToken cancellationToken = default);
    bool UpdateSession(string sessionId, TerminalSessionUpdateRequest request);
    string? IssueAttachmentTicket(string sessionId);
    bool ConsumeAttachmentTicket(string sessionId, string ticket);
}

public sealed record TerminalSessionInfo(
    [property: JsonPropertyName("sessionId")] string SessionId,
    [property: JsonPropertyName("processId")] int ProcessId,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("state")] string State,
    [property: JsonPropertyName("initialWorkingDirectory")] string? InitialWorkingDirectory,
    [property: JsonPropertyName("workingDirectory")] string? WorkingDirectory,
    [property: JsonPropertyName("createdAt")] DateTimeOffset CreatedAt,
    [property: JsonPropertyName("lastInputAt")] DateTimeOffset? LastInputAt,
    [property: JsonPropertyName("detachedAt")] DateTimeOffset? DetachedAt,
    [property: JsonPropertyName("hasUserInput")] bool HasUserInput,
    [property: JsonPropertyName("keepAlive")] bool KeepAlive,
    [property: JsonPropertyName("exitCode")] int? ExitCode,
    [property: JsonPropertyName("bufferTruncated")] bool BufferTruncated,
    [property: JsonPropertyName("lastSequence")] long LastSequence,
    [property: JsonPropertyName("nativePty")] bool NativePty = false,
    [property: JsonPropertyName("target")] string Target = "container");
public sealed record TerminalSessionUpdateRequest(
    [property: JsonPropertyName("name")] string? Name = null,
    [property: JsonPropertyName("keepAlive")] bool? KeepAlive = null);
public sealed record TerminalAttachmentTicket([property: JsonPropertyName("ticket")] string Ticket);
public sealed record TerminalOutputFrame(
    [property: JsonPropertyName("sequence")] long Sequence,
    [property: JsonPropertyName("data")] string Data,
    [property: JsonPropertyName("truncated")] bool Truncated = false);
public interface IPtyAttachment : IAsyncDisposable
{
    IAsyncEnumerable<TerminalOutputFrame> ReadAllAsync(CancellationToken cancellationToken = default);
    Task WriteInputAsync(ReadOnlyMemory<byte> input, CancellationToken cancellationToken = default);
    Task ResizeAsync(int columns, int rows, CancellationToken cancellationToken = default);
    bool IsReadOnly => false;
    bool WasReplaced => false;
    bool IsCurrentWriter => true;
}

/// <summary>终端会话创建请求。</summary>
public sealed record TerminalSessionCreateRequest(
    [property: JsonPropertyName("executable")] string? Executable = null,
    [property: JsonPropertyName("workingDirectory")] string? WorkingDirectory = null,
    [property: JsonPropertyName("columns")] int Columns = 80,
    [property: JsonPropertyName("rows")] int Rows = 24,
    [property: JsonPropertyName("target")] string Target = "container");

/// <summary>终端会话创建响应。</summary>
public sealed record TerminalSessionCreateResponse(
    [property: JsonPropertyName("sessionId")] string SessionId,
    [property: JsonPropertyName("processId")] int ProcessId,
    [property: JsonPropertyName("workingDirectory")] string? WorkingDirectory);

/// <summary>受控切换终端会话工作目录请求。</summary>
public sealed record TerminalChangeDirectoryRequest(
    [property: JsonPropertyName("workingDirectory")] string? WorkingDirectory = null,
    [property: JsonPropertyName("target")] string? Target = null);

/// <summary>受控切换终端会话工作目录响应。</summary>
public sealed record TerminalChangeDirectoryResponse(
    [property: JsonPropertyName("workingDirectory")] string WorkingDirectory,
    [property: JsonPropertyName("target")] string Target,
    [property: JsonPropertyName("status")] string Status = "accepted");

/// <summary>带机器可读 code 的终端错误响应。</summary>
public sealed record TerminalCodedError(
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("message")] string? Message = null);

/// <summary>v=2 WS 控制帧：ping/pong 延迟探测响应。</summary>
public sealed record TerminalPongFrame(
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("ts")] long? Ts = null);

/// <summary>会话目标只读进程报表。</summary>
public sealed record TerminalProcessReport(
    [property: JsonPropertyName("target")] string Target,
    [property: JsonPropertyName("sampledAt")] DateTime SampledAt,
    [property: JsonPropertyName("processes")] IReadOnlyList<ProcessStatus> Processes);

/// <summary>会话目标只读网络连接项。</summary>
public sealed record TerminalNetworkConnection(
    [property: JsonPropertyName("protocol")] string Protocol,
    [property: JsonPropertyName("localAddress")] string LocalAddress,
    [property: JsonPropertyName("localPort")] int LocalPort,
    [property: JsonPropertyName("remoteAddress")] string RemoteAddress,
    [property: JsonPropertyName("remotePort")] int RemotePort,
    [property: JsonPropertyName("state")] string State,
    [property: JsonPropertyName("pid")] int Pid = 0,
    [property: JsonPropertyName("processName")] string ProcessName = "");

/// <summary>会话目标只读网络连接报表。</summary>
public sealed record TerminalNetworkReport(
    [property: JsonPropertyName("target")] string Target,
    [property: JsonPropertyName("sampledAt")] DateTime SampledAt,
    [property: JsonPropertyName("connections")] IReadOnlyList<TerminalNetworkConnection> Connections);
