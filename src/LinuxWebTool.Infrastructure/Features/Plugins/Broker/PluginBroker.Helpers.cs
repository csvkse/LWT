using System.Diagnostics;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Supervisor;
using Polly;
using Polly.Retry;

namespace LinuxWebTool.Infrastructure.Features.Plugins.Broker;

public sealed partial class PluginBroker
{
    private async ValueTask<PluginInvokeResponse> InvokeUnixSocketAsync(
        PluginInvokeRequest request,
        PluginManifest manifest,
        string pluginDir,
        Stopwatch sw,
        CancellationToken ct)
    {
        var sockPath = manifest.Interface?.SocketPath;
        if (string.IsNullOrWhiteSpace(sockPath))
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 400,
                Output = "UnixSocket 协议插件未声明 interface.socketPath 路径",
                DurationMs = sw.ElapsedMilliseconds
            };
        }

        var fullRoot = Path.GetFullPath(pluginDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var fullSock = Path.GetFullPath(Path.Combine(pluginDir, sockPath));
        if (!fullSock.StartsWith(fullRoot, StringComparison.Ordinal))
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 403,
                Output = $"Unix 域套接字路径越界: {sockPath}",
                DurationMs = sw.ElapsedMilliseconds
            };
        }

        if (!File.Exists(fullSock))
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 503,
                Output = $"Unix 域套接字文件不存在: {sockPath}",
                DurationMs = sw.ElapsedMilliseconds
            };
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(_requestTimeout);

        try
        {
            using var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
            var endpoint = new UnixDomainSocketEndPoint(fullSock);
            await socket.ConnectAsync(endpoint, timeoutCts.Token);

            var payloadBytes = Encoding.UTF8.GetBytes(request.Payload ?? string.Empty);
            if (payloadBytes.Length > 0)
            {
                await socket.SendAsync(payloadBytes, SocketFlags.None, timeoutCts.Token);
            }
            socket.Shutdown(SocketShutdown.Send);

            using var buffer = new MemoryStream();
            var chunk = new byte[16 * 1024];
            while (true)
            {
                var received = await socket.ReceiveAsync(chunk, SocketFlags.None, timeoutCts.Token);
                if (received <= 0) break;
                if (buffer.Length + received > _maxResponseBytes)
                {
                    sw.Stop();
                    return new PluginInvokeResponse
                    {
                        Success = false,
                        StatusCode = 502,
                        Output = $"UnixSocket 插件 [{manifest.Id}] 响应体超过上限 ({_maxResponseBytes} 字节)",
                        DurationMs = sw.ElapsedMilliseconds
                    };
                }
                buffer.Write(chunk, 0, received);
            }

            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = true,
                StatusCode = 200,
                ContentType = "text/plain",
                Output = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length),
                DurationMs = sw.ElapsedMilliseconds
            };
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 504,
                Output = $"调用 UnixSocket 插件 [{manifest.Id}] 超时（上限 {_requestTimeout.TotalSeconds:0.###}s）",
                DurationMs = sw.ElapsedMilliseconds
            };
        }
        catch (SocketException ex)
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 502,
                Output = $"UnixSocket 插件 [{manifest.Id}] 连接失败: {ex.Message}",
                DurationMs = sw.ElapsedMilliseconds
            };
        }
    }

    private async ValueTask<PluginInvokeResponse> InvokeStdioJsonRpcAsync(
        PluginInvokeRequest request,
        PluginManifest manifest,
        string pluginDir,
        Stopwatch sw,
        CancellationToken ct)
    {
        var entrypoint = manifest.Entrypoint;
        if (string.IsNullOrWhiteSpace(entrypoint))
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 400,
                Output = "StdioJsonRpc 协议插件未声明 entrypoint",
                DurationMs = sw.ElapsedMilliseconds
            };
        }

        var fullRoot = Path.GetFullPath(pluginDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var fullEntry = Path.GetFullPath(Path.Combine(pluginDir, entrypoint));
        if (!fullEntry.StartsWith(fullRoot, StringComparison.Ordinal) || !File.Exists(fullEntry))
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 404,
                Output = $"StdioJsonRpc 入口程序不存在或路径越界: {entrypoint}",
                DurationMs = sw.ElapsedMilliseconds
            };
        }

        var payload = BuildStdioJsonRpcLine(request.Operation, request.Payload);
        var psi = new ProcessStartInfo
        {
            FileName = fullEntry,
            WorkingDirectory = pluginDir,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };

        using var proc = new Process { StartInfo = psi };
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(_requestTimeout);

        try
        {
            if (!proc.Start())
            {
                sw.Stop();
                return new PluginInvokeResponse
                {
                    Success = false,
                    StatusCode = 500,
                    Output = $"无法启动 StdioJsonRpc 插件 [{manifest.Id}]",
                    DurationMs = sw.ElapsedMilliseconds
                };
            }

            await proc.StandardInput.WriteLineAsync(payload.AsMemory(), timeoutCts.Token);
            await proc.StandardInput.FlushAsync(timeoutCts.Token);
            proc.StandardInput.Close();

            var sb = new StringBuilder();
            var buf = new char[4096];
            while (true)
            {
                var read = await proc.StandardOutput.ReadAsync(buf.AsMemory(), timeoutCts.Token);
                if (read <= 0) break;
                if (sb.Length + read > _maxResponseBytes)
                {
                    sw.Stop();
                    return new PluginInvokeResponse
                    {
                        Success = false,
                        StatusCode = 502,
                        Output = $"StdioJsonRpc 插件 [{manifest.Id}] 响应体超过上限 ({_maxResponseBytes} 字节)",
                        DurationMs = sw.ElapsedMilliseconds
                    };
                }
                sb.Append(buf, 0, read);
                if (sb.ToString().Contains('\n')) break;
            }

            var output = sb.ToString().Trim();
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = !string.IsNullOrEmpty(output),
                StatusCode = string.IsNullOrEmpty(output) ? 502 : 200,
                ContentType = "application/json",
                Output = string.IsNullOrEmpty(output) ? "StdioJsonRpc 插件未返回有效响应" : output,
                DurationMs = sw.ElapsedMilliseconds
            };
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            sw.Stop();
            return new PluginInvokeResponse
            {
                Success = false,
                StatusCode = 504,
                Output = $"调用 StdioJsonRpc 插件 [{manifest.Id}] 超时（上限 {_requestTimeout.TotalSeconds:0.###}s）",
                DurationMs = sw.ElapsedMilliseconds
            };
        }
        finally
        {
            try
            {
                if (!proc.HasExited)
                {
                    proc.Kill(entireProcessTree: true);
                }
            }
            catch { }
        }
    }

    private static string BuildStdioJsonRpcLine(string? operation, string? rawPayload)
    {
        var trimmed = rawPayload?.Trim();
        if (!string.IsNullOrEmpty(trimmed) && trimmed.StartsWith('{') && trimmed.Contains("\"jsonrpc\"", StringComparison.Ordinal))
        {
            return trimmed.Replace('\r', ' ').Replace('\n', ' ');
        }

        var method = string.IsNullOrWhiteSpace(operation) ? "tools/list" : operation.Trim();
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("jsonrpc", "2.0");
            w.WriteNumber("id", 1);
            w.WriteString("method", method);
            if (!string.IsNullOrEmpty(trimmed))
            {
                try
                {
                    using var doc = JsonDocument.Parse(trimmed);
                    w.WritePropertyName("params");
                    doc.RootElement.WriteTo(w);
                }
                catch
                {
                    w.WriteStartObject("params");
                    w.WriteString("raw", trimmed);
                    w.WriteEndObject();
                }
            }
            else
            {
                w.WriteStartObject("params");
                w.WriteEndObject();
            }
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static HttpMethod? ResolveHttpMethod(string? method, string? payload)
    {
        if (string.IsNullOrWhiteSpace(method))
        {
            return string.IsNullOrWhiteSpace(payload) ? HttpMethod.Get : HttpMethod.Post;
        }

        return method.Trim().ToUpperInvariant() switch
        {
            "GET" => HttpMethod.Get,
            "POST" => HttpMethod.Post,
            "PUT" => HttpMethod.Put,
            "PATCH" => HttpMethod.Patch,
            "DELETE" => HttpMethod.Delete,
            "HEAD" => HttpMethod.Head,
            _ => null
        };
    }

    private static string SanitizeCallerAuth(string? callerAuth)
    {
        if (string.IsNullOrWhiteSpace(callerAuth)) return "platform";
        var s = callerAuth.Trim().ToLowerInvariant();
        return s is "platform" or "scheduler" or "workflow" or "mcp" or "api" ? s : "platform";
    }
}
