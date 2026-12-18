using System.Text;
using System.Threading.Channels;
using LinuxWebTool.Contracts.Features.Terminal.Contracts;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.Terminal;

public sealed class TerminalDirectorySwitchTests
{
    [Fact]
    public void Osc7_UpdatesDirectoryWithoutRequiringPromptMarker()
    {
        var parser = new TerminalDirectoryReportParser();
        Assert.Equal("/tmp/demo", parser.Feed("\x1b]7;file:///tmp/demo\x07"));
        Assert.False(parser.IsAtPrompt);
        Assert.Equal("/tmp/demo", parser.LastReportedDirectory);

        Assert.Null(parser.Feed("\x1b]7;file://remote-host/etc/passwd\x07"));
        Assert.Null(parser.Feed("\x1b]7;file:///tmp/bad\npath\x07"));

        Assert.Null(parser.Feed("\x1b]133;A\x07"));
        Assert.True(parser.IsAtPrompt);
    }

    [Fact]
    public void Osc7_StillReportsDirectoryWhenPromptNotIdle()
    {
        var parser = new TerminalDirectoryReportParser();
        Assert.Equal("/var/log", parser.Feed("\x1b]7;file:///var/log\x07"));
        Assert.False(parser.IsAtPrompt);
        Assert.Equal("/var/log", parser.LastReportedDirectory);
    }

    [Fact]
    public void DockerTarget_Normalization_StripsProcessIdSuffix()
    {
        Assert.Equal("docker:abc123", TerminalTargetNormalizer.Normalize("docker:abc123:4567"));
        Assert.Equal("docker:abc123", TerminalTargetNormalizer.Normalize("docker:abc123"));
        Assert.Equal("abc123", TerminalTargetNormalizer.NormalizeDockerId("docker:abc123:4567"));
        Assert.Equal(4567, TerminalTargetNormalizer.ExtractDockerProcessId("docker:abc123:4567"));
        Assert.Null(TerminalTargetNormalizer.ExtractDockerProcessId("docker:abc123"));
        Assert.Equal("host", TerminalTargetNormalizer.Normalize(" HOST "));
        Assert.Equal("container", TerminalTargetNormalizer.Normalize(null));
    }

    [Fact]
    public void ChangeDirectoryCommand_EscapesSingleQuotes()
    {
        Assert.Equal("cd -- '/tmp/a'\\''b c'\r", BackgroundPtySession.BuildChangeDirectoryCommand("/tmp/a'b c"));
        Assert.Equal("cd -- '/srv/plain'\r", BackgroundPtySession.BuildChangeDirectoryCommand("/srv/plain"));
    }

    [Fact]
    public async Task Snapshot_FallsBackToInitialDirectory_AndReportsWhenNotIdle()
    {
        await using var pty = new TestPty { Idle = null };
        await using var session = new BackgroundPtySession(pty, "/tmp/initial", 4096);
        session.Start();
        Assert.Equal("/tmp/initial", session.Snapshot().WorkingDirectory);
        Assert.Equal("/tmp/initial", session.Snapshot().InitialWorkingDirectory);

        pty.Emit("\x1b]7;file:///tmp/reported\x07");
        await WaitUntilAsync(() => session.Snapshot().WorkingDirectory == "/tmp/reported");
        Assert.Equal("/tmp/reported", session.Snapshot().WorkingDirectory);
    }

    [Fact]
    public async Task TryChangeDirectory_AcceptsWhenPromptIdle_AndRejectsWhenBusy()
    {
        await using var pty = new TestPty { Idle = true };
        await using var session = new BackgroundPtySession(pty, "/tmp/initial", 4096);
        session.Start();
        pty.Emit("\x1b]7;file:///tmp/initial\x07\x1b]133;A\x07");
        await WaitUntilAsync(() => session.Snapshot().WorkingDirectory == "/tmp/initial");

        Assert.True(await session.TryChangeDirectoryAsync("/tmp/target", CancellationToken.None));
        var written = Encoding.UTF8.GetString(pty.Input.ToArray());
        Assert.Equal("cd -- '/tmp/target'\r", written);
        Assert.False(session.Snapshot().HasUserInput);

        // 刚注入后提示符状态已重置，应立即视为忙碌。
        Assert.False(await session.TryChangeDirectoryAsync("/tmp/other", CancellationToken.None));
    }

    [Fact]
    public async Task TryChangeDirectory_RejectsWhenNotAtPromptOrNotIdleOrExited()
    {
        await using (var pty = new TestPty { Idle = true })
        await using (var session = new BackgroundPtySession(pty, "/tmp/initial", 4096))
        {
            session.Start();
            Assert.False(await session.TryChangeDirectoryAsync("/tmp/target", CancellationToken.None));

            pty.Emit("\x1b]7;file:///tmp/initial\x07\x1b]133;A\x07");
            await WaitUntilAsync(() => session.Snapshot().WorkingDirectory == "/tmp/initial");
            pty.Idle = false;
            Assert.False(await session.TryChangeDirectoryAsync("/tmp/target", CancellationToken.None));
        }

        await using (var pty = new TestPty { Idle = true })
        await using (var session = new BackgroundPtySession(pty, "/tmp/initial", 4096))
        {
            session.Start();
            pty.Emit("\x1b]7;file:///tmp/initial\x07\x1b]133;A\x07");
            await WaitUntilAsync(() => session.Snapshot().WorkingDirectory == "/tmp/initial");
            pty.HasExitedFlag = true;
            Assert.False(await session.TryChangeDirectoryAsync("/tmp/target", CancellationToken.None));
        }
    }

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!condition()) await Task.Delay(10, timeout.Token);
    }

    private sealed class TestPty : IPtySession
    {
        private readonly Channel<byte[]> output = Channel.CreateUnbounded<byte[]>();
        private OutputStream? outputStream;
        public bool? Idle { get; set; } = true;
        public bool HasExitedFlag { get; set; }
        public MemoryStream Input { get; } = new();
        public bool? IsShellIdle => Idle;
        public string SessionId { get; } = Guid.NewGuid().ToString("N");
        public int ProcessId => 1;
        public bool HasExited => HasExitedFlag;
        public Stream StandardInput => Input;
        public Stream StandardOutput => outputStream ??= new OutputStream(output.Reader);
        public void Emit(string text) => output.Writer.TryWrite(Encoding.UTF8.GetBytes(text));
        public Task ResizeAsync(int columns, int rows, CancellationToken cancellationToken = default) => Task.CompletedTask;
        public Task TerminateAsync(CancellationToken cancellationToken = default) { HasExitedFlag = true; output.Writer.TryComplete(); return Task.CompletedTask; }
        public ValueTask DisposeAsync() { Input.Dispose(); output.Writer.TryComplete(); return ValueTask.CompletedTask; }
    }

    private sealed class OutputStream(ChannelReader<byte[]> reader) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            try
            {
                if (!await reader.WaitToReadAsync(cancellationToken)) return 0;
                if (!reader.TryRead(out var bytes)) return 0;
                var count = Math.Min(buffer.Length, bytes.Length);
                bytes.AsMemory(0, count).CopyTo(buffer);
                return count;
            }
            catch (ChannelClosedException) { return 0; }
        }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
    }
}
