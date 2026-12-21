using System.Text;
using System.Threading.Channels;
namespace LinuxWebTool.Infrastructure.Features.Terminal.Platform;

internal sealed class BackgroundPtySession(IPtySession pty, string? cwd, int limit, string target = "container") : IAsyncDisposable
{
    private readonly object gate = new();
    private readonly SemaphoreSlim inputGate = new(1, 1);
    private readonly CancellationTokenSource stop = new();
    private readonly Queue<TerminalOutputFrame> history = new();
    private readonly TerminalDirectoryReportParser directoryParser = new();
    private string? reportedDirectory;
    private bool atPrompt;
    private bool cdInFlight;
    private readonly DateTimeOffset created = DateTimeOffset.UtcNow;
    private readonly int processId = pty.ProcessId;
    private int? exitCode;
    private Task pump = Task.CompletedTask;
    private Attachment? attachment;
    private readonly List<Attachment> readOnlyAttachments = [];
    private string name = (string.Equals(target, "host", StringComparison.OrdinalIgnoreCase) ? "[宿主] " : "") + "终端 " + pty.SessionId[..Math.Min(8, pty.SessionId.Length)];
    private int buffered;
    private long sequence;
    private bool truncated;
    private bool hasInput;
    private bool keep;
    private bool closing;
    private bool ended;
    private DateTimeOffset? lastInput;
    private DateTimeOffset? detached = DateTimeOffset.UtcNow;
    private DateTimeOffset? exited;
    public IPtySession Pty => pty;

    public void Start() => pump = PumpAsync();

    public TerminalSessionInfo Snapshot()
    {
        lock (gate)
        {
            var hasExited = closing || ended || pty.HasExited;
            if (!closing && pty.HasExited) exitCode = pty.ExitCode;
            return new(pty.SessionId, processId, name, hasExited ? "Exited" : attachment is null ? "RunningDetached" : "RunningAttached",
                cwd, reportedDirectory ?? cwd, created, lastInput, detached, hasInput, keep, exitCode, truncated, sequence, pty.IsNativePty, target);
        }
    }

    public bool Update(TerminalSessionUpdateRequest request)
    {
        lock (gate)
        {
            if (closing) return false;
            if (request.Name is not null) name = request.Name;
            if (request.KeepAlive.HasValue) keep = request.KeepAlive.Value;
            return true;
        }
    }

    public IPtyAttachment? Attach(long after) => Attach(after, takeover: false, readOnly: false);

    public IPtyAttachment? Attach(long after, bool takeover = false, bool readOnly = false)
    {
        lock (gate)
        {
            if (closing || ended || pty.HasExited) return null;
            if (readOnly)
            {
                var mirror = new Attachment(this, readOnly: true);
                readOnlyAttachments.Add(mirror);
                EnqueueReplay(mirror, after);
                return mirror;
            }
            if (attachment is not null)
            {
                if (!takeover) throw new InvalidOperationException("会话已连接，请先在原窗口断开");
                var replacedAttachment = attachment;
                attachment = null;
                replacedAttachment.MarkReplaced();
            }
            attachment = new Attachment(this, readOnly: false);
            detached = null;
            EnqueueReplay(attachment, after);
            return attachment;
        }
    }

    private void EnqueueReplay(Attachment target, long after)
    {
        if (history.TryPeek(out var oldest) && after < oldest.Sequence - 1)
            target.Channel.Writer.TryWrite(new TerminalOutputFrame(oldest.Sequence - 1, "", true));
        foreach (var frame in history)
            if (frame.Sequence > after) target.Channel.Writer.TryWrite(frame);
    }

    public async Task WriteInputAsync(ReadOnlyMemory<byte> input, CancellationToken token) =>
        await WriteInputAsync(input, null, token).ConfigureAwait(false);

    private async Task WriteInputAsync(ReadOnlyMemory<byte> input, Attachment? source, CancellationToken token)
    {
        if (input.IsEmpty) return;
        var userInput = !TerminalInputClassifier.IsProtocolReply(input.Span);
        await inputGate.WaitAsync(token).ConfigureAwait(false);
        try
        {
            lock (gate)
            {
                if (closing || ended) throw new InvalidOperationException("会话已结束");
                if (source is not null && (!ReferenceEquals(attachment, source) || source.IsReplaced || source.IsReadOnly || source.WasRevoked))
                    throw new IOException("终端连接已失效");
                if (userInput)
                {
                    atPrompt = false;
                    reportedDirectory = null;
                    directoryParser.ResetPrompt();
                }
            }
            await pty.StandardInput.WriteAsync(input, token).ConfigureAwait(false);
            await pty.StandardInput.FlushAsync(token).ConfigureAwait(false);
            if (userInput) lock (gate) { hasInput = true; lastInput = DateTimeOffset.UtcNow; }
        }
        finally { inputGate.Release(); }
    }

    /// <summary>转义 Bash 单引号字面量中的路径。</summary>
    internal static string EscapeSingleQuoted(string value) => value.Replace("'", "'\\''", StringComparison.Ordinal);

    /// <summary>构造受控 cd 注入命令（不包含用户输入状态标记）。</summary>
    internal static string BuildChangeDirectoryCommand(string workingDirectory) =>
        $"cd -- '{EscapeSingleQuoted(workingDirectory)}'\r";

    /// <summary>
    /// 仅在 shell 空闲且位于提示符时注入 cd 命令。专用内部路径不设置 HasUserInput、不更新用户输入时间。
    /// </summary>
    public async Task<bool> TryChangeDirectoryAsync(string workingDirectory, CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(workingDirectory)) return false;
        await inputGate.WaitAsync(token).ConfigureAwait(false);
        try
        {
            lock (gate)
            {
                if (closing || ended || pty.HasExited) return false;
                // container 与 host 默认使用 bash 并上报 OSC 133;A，严格要求处于提示符状态；
                // 仅 docker 目标可能运行精简 sh/ash（忽略 PROMPT_COMMAND，永不发送 133;A），
                // 在未收到用户输入且未有切目录在途、内核态判定空闲时允许安全切目录。
                var isDocker = target.StartsWith("docker:", StringComparison.OrdinalIgnoreCase);
                var safeAtPrompt = atPrompt || (isDocker && !hasInput && !cdInFlight && !directoryParser.HasReceivedPromptMarker);
                if (!safeAtPrompt || pty.IsShellIdle != true) return false;
                atPrompt = false;
                cdInFlight = true;
                reportedDirectory = null;
                directoryParser.ResetPrompt();
            }
            var payload = Encoding.UTF8.GetBytes(BuildChangeDirectoryCommand(workingDirectory));
            await pty.StandardInput.WriteAsync(payload, token).ConfigureAwait(false);
            await pty.StandardInput.FlushAsync(token).ConfigureAwait(false);
            return true;
        }
        finally { inputGate.Release(); }
    }

    private async Task PumpAsync()
    {
        var bytes = new byte[4096];
        var chars = new char[4096];
        var decoder = Encoding.UTF8.GetDecoder();
        try
        {
            while (!stop.IsCancellationRequested)
            {
                var read = await pty.StandardOutput.ReadAsync(bytes, stop.Token).ConfigureAwait(false);
                var count = decoder.GetChars(bytes, 0, read, chars, 0, read == 0);
                if (count > 0) Publish(new string(chars, 0, count));
                if (read == 0) break;
            }
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException or ObjectDisposedException) { }
        finally
        {
            lock (gate)
            {
                ended = true;
                exited = DateTimeOffset.UtcNow;
                attachment?.Channel.Writer.TryComplete();
                foreach (var mirror in readOnlyAttachments) mirror.Channel.Writer.TryComplete();
                readOnlyAttachments.Clear();
            }
        }
    }

    private void Publish(string text)
    {
        lock (gate)
        {
            var directory = directoryParser.Feed(text);
            atPrompt = directoryParser.IsAtPrompt;
            if (atPrompt) cdInFlight = false;
            if (directory is not null) reportedDirectory = directory;
            var frame = new TerminalOutputFrame(++sequence, text);
            history.Enqueue(frame);
            buffered += Encoding.UTF8.GetByteCount(text);
            while (history.Count > 256 || buffered > limit)
            {
                buffered -= Encoding.UTF8.GetByteCount(history.Dequeue().Data);
                truncated = true;
            }
            if (attachment is not null && !attachment.Channel.Writer.TryWrite(frame))
            {
                attachment.Revoke();
                attachment = null;
                detached = DateTimeOffset.UtcNow;
            }
            if (readOnlyAttachments.Count > 0)
            {
                for (var index = readOnlyAttachments.Count - 1; index >= 0; index--)
                {
                    var mirror = readOnlyAttachments[index];
                    if (mirror.Channel.Writer.TryWrite(frame)) continue;
                    mirror.Revoke();
                    readOnlyAttachments.RemoveAt(index);
                }
            }
        }
    }

    public bool TryMarkForCleanup(DateTimeOffset now, TimeSpan unused, TimeSpan retention)
    {
        lock (gate)
        {
            if (closing || inputGate.CurrentCount == 0) return false;
            if (ended && exited.HasValue && now - exited.Value >= retention
                || !ended && attachment is null && !hasInput && !keep && detached.HasValue
                && now - detached.Value >= unused && atPrompt && pty.IsShellIdle == true)
            {
                closing = true;
                return true;
            }
            return false;
        }
    }

    public async ValueTask DisposeAsync()
    {
        lock (gate)
        {
            closing = true;
            attachment?.Revoke();
            foreach (var mirror in readOnlyAttachments) mirror.Revoke();
            readOnlyAttachments.Clear();
        }
        try { await pty.TerminateAsync().ConfigureAwait(false); }
        finally
        {
            stop.Cancel();
            try { await pty.DisposeAsync().ConfigureAwait(false); }
            finally { await pump.ConfigureAwait(false); stop.Dispose(); }
        }
    }

    private sealed class Attachment(BackgroundPtySession owner, bool readOnly) : IPtyAttachment
    {
        private readonly CancellationTokenSource revoked = new();
        private volatile bool replaced;
        public Channel<TerminalOutputFrame> Channel { get; } = System.Threading.Channels.Channel.CreateBounded<TerminalOutputFrame>(512);
        public bool IsReadOnly => readOnly;
        public bool WasReplaced => replaced;
        public bool IsReplaced => replaced;
        public bool WasRevoked => revoked.IsCancellationRequested;
        public bool IsCurrentWriter
        {
            get
            {
                lock (owner.gate)
                    return !readOnly && !replaced && ReferenceEquals(owner.attachment, this) && !revoked.IsCancellationRequested;
            }
        }
        public async IAsyncEnumerable<TerminalOutputFrame> ReadAllAsync([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, revoked.Token);
            await foreach (var frame in Channel.Reader.ReadAllAsync(linked.Token).ConfigureAwait(false)) yield return frame;
        }
        public void Revoke() { Channel.Writer.TryComplete(); revoked.Cancel(); }
        public void MarkReplaced() { replaced = true; Revoke(); }
        public Task WriteInputAsync(ReadOnlyMemory<byte> input, CancellationToken cancellationToken = default)
        {
            lock (owner.gate)
            {
                if (readOnly || !ReferenceEquals(owner.attachment, this) || replaced || revoked.IsCancellationRequested)
                    throw new IOException("终端连接已失效");
                return owner.WriteInputAsync(input, this, cancellationToken);
            }
        }
        public Task ResizeAsync(int columns, int rows, CancellationToken cancellationToken = default)
        {
            lock (owner.gate)
            {
                if (readOnly || !ReferenceEquals(owner.attachment, this) || replaced || revoked.IsCancellationRequested)
                    throw new IOException("终端连接已失效");
                if (owner.closing || owner.ended) throw new InvalidOperationException("会话已结束");
                return owner.Pty.ResizeAsync(columns, rows, cancellationToken);
            }
        }
        public ValueTask DisposeAsync()
        {
            lock (owner.gate)
            {
                if (readOnly) owner.readOnlyAttachments.Remove(this);
                else if (ReferenceEquals(owner.attachment, this)) { owner.attachment = null; owner.detached = DateTimeOffset.UtcNow; }
                Revoke();
            }
            return ValueTask.CompletedTask;
        }
    }
}
