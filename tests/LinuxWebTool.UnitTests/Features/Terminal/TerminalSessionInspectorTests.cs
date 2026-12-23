using LinuxWebTool.Infrastructure.Features.Terminal.Platform;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.Terminal;

public sealed class TerminalSessionInspectorTests
{
    [Fact]
    public void CollectProcesses_ParsesProcStatWithoutEnvOrCmdline()
    {
        var root = CreateProcRoot();
        try
        {
            File.WriteAllText(Path.Combine(root, "uptime"), "10000.00 1.00\n");
            File.WriteAllText(Path.Combine(root, "meminfo"), "MemTotal:       1000000 kB\n");
            var pidDir = Path.Combine(root, "1234");
            Directory.CreateDirectory(pidDir);
            // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice threads itrealvalue starttime vsize rss
            var rest = string.Join(' ', new[]
            {
                "S", "1", "1", "1", "0", "1", "4194304", "0", "0", "0", "0",
                "100", "50", "0", "0", "20", "0", "1", "0", "0", "10000", "256",
            });
            File.WriteAllText(Path.Combine(pidDir, "stat"), $"1234 (nginx worker) {rest}\n");

            var processes = TerminalSessionInspector.CollectProcesses(root);
            var proc = Assert.Single(processes);
            Assert.Equal(1234, proc.Pid);
            Assert.Equal("nginx worker", proc.Name);
            Assert.True(proc.MemBytes > 0);
            Assert.True(proc.CpuPercent >= 0);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void CollectConnections_ParsesIpv4TcpAndDecodesEndpoint()
    {
        var root = CreateProcRoot();
        try
        {
            var net = Path.Combine(root, "net");
            Directory.CreateDirectory(net);
            File.WriteAllText(Path.Combine(net, "tcp"),
                "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
                "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0 0\n");
            var connections = TerminalSessionInspector.CollectConnections(root);
            var conn = Assert.Single(connections);
            Assert.Equal("tcp", conn.Protocol);
            Assert.Equal("127.0.0.1", conn.LocalAddress);
            Assert.Equal(8080, conn.LocalPort);
            Assert.Equal("0.0.0.0", conn.RemoteAddress);
            Assert.Equal(0, conn.RemotePort);
            Assert.Equal("LISTEN", conn.State);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static string CreateProcRoot()
    {
        var dir = Path.Combine(Path.GetTempPath(), "lwt-proc-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }
}
