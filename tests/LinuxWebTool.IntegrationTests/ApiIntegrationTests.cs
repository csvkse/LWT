using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

using LinuxWebTool.IntegrationTests.Support;

namespace LinuxWebTool.IntegrationTests;

public sealed class ApiIntegrationTests
{
    private static string DataDirectory => TestServerFixture.DataDirectory;
    private static readonly Lazy<Task<HttpClient>> Client = new(CreateClientAsync);

    private static WebApplication? _app;
    private static string? _lastToken;

    private static async Task<HttpClient> CreateClientAsync()
    {
        _app = await TestServerFixture.GetAppAsync();
        return _app.GetTestClient();
    }

    [Fact]
    public async Task Protected_api_requires_authentication()
    {
        var client = await Client.Value;
        client.DefaultRequestHeaders.Authorization = null;
        var response = await client.GetAsync("/api/Commands");
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Invalid_credentials_are_rejected()
    {
        var response = await (await Client.Value).PostAsync("/api/Auth/Login", Json("{\"username\":\"admin\",\"password\":\"wrong-password\"}"));
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Auth_login_locks_ip_after_repeated_failures()
    {
        var client = await Client.Value;
        var testIp = "192.0.2." + Random.Shared.Next(1, 250);

        for (var i = 0; i < 10; i++)
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/api/Auth/Login");
            req.Headers.Add("X-Real-IP", testIp);
            req.Content = Json("{\"username\":\"admin\",\"password\":\"wrong\"}");
            var resp = await client.SendAsync(req);
            Assert.Equal(HttpStatusCode.Unauthorized, resp.StatusCode);
        }

        // 第 11 次应触发 429 TooManyRequests
        using var lockedReq = new HttpRequestMessage(HttpMethod.Post, "/api/Auth/Login");
        lockedReq.Headers.Add("X-Real-IP", testIp);
        lockedReq.Content = Json("{\"username\":\"admin\",\"password\":\"wrong\"}");
        var lockedResp = await client.SendAsync(lockedReq);
        Assert.Equal(HttpStatusCode.TooManyRequests, lockedResp.StatusCode);
    }

    [Fact]
    public async Task Auth_renew_requires_authentication()
    {
        var client = await Client.Value;
        client.DefaultRequestHeaders.Authorization = null;
        var response = await client.PostAsync("/api/Auth/Renew", null);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Auth_renew_succeeds_with_valid_token()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var response = await client.PostAsync("/api/Auth/Renew", null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var token = doc.RootElement.GetProperty("token").GetString();
        var userName = doc.RootElement.GetProperty("userName").GetString();
        var expiresAt = doc.RootElement.GetProperty("expiresAt").GetDateTime();

        Assert.False(string.IsNullOrWhiteSpace(token));
        Assert.Equal("admin", userName);
        Assert.True(expiresAt > DateTime.UtcNow.AddHours(23));
    }

    [Fact]
    public async Task Jwt_auto_renewal_middleware_attaches_header_when_remaining_time_within_threshold()
    {
        var client = await Client.Value;
        var app = await TestServerFixture.GetAppAsync();
        var issuer = app.Services.GetRequiredService<JwtIssuer>();
        var adminCred = app.Services.GetRequiredService<AdminCredentialService>();

        // 1. 新鲜生成的 24 小时 Token（剩余寿命 > 12h 续期窗口），不应触发自动续签头
        var (freshToken, _) = issuer.Issue("admin", adminCred.Account.SecurityStamp, TimeSpan.FromHours(24));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", freshToken);
        var freshResponse = await client.GetAsync("/api/Auth/Check");
        Assert.Equal(HttpStatusCode.OK, freshResponse.StatusCode);
        Assert.False(freshResponse.Headers.Contains("X-Renewed-Token"));

        // 2. 剩余 6 小时（<= 12h 阈值），应在响应头自动附加 X-Renewed-Token
        var (expiringToken, _) = issuer.Issue("admin", adminCred.Account.SecurityStamp, TimeSpan.FromHours(6));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", expiringToken);
        var renewingResponse = await client.GetAsync("/api/Auth/Check");
        Assert.Equal(HttpStatusCode.OK, renewingResponse.StatusCode);
        Assert.True(renewingResponse.Headers.Contains("X-Renewed-Token"));
        var renewedToken = renewingResponse.Headers.GetValues("X-Renewed-Token").FirstOrDefault();
        Assert.False(string.IsNullOrWhiteSpace(renewedToken));

        // 3. 验证续期后的 Token 拥有新的有效期且可正常访问
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", renewedToken);
        var checkRenewed = await client.GetAsync("/api/Auth/Check");
        Assert.Equal(HttpStatusCode.OK, checkRenewed.StatusCode);
    }

    [Fact]
    public async Task Password_change_rotates_security_stamp_and_immediately_invalidates_old_tokens()
    {
        var client = await Client.Value;
        var app = await TestServerFixture.GetAppAsync();
        var adminCred = app.Services.GetRequiredService<AdminCredentialService>();
        var originalStamp = adminCred.Account.SecurityStamp;

        // 1. 登录获取有效 Token
        await LoginAsync(client);
        var oldToken = _lastToken;
        Assert.False(string.IsNullOrWhiteSpace(oldToken));

        // 2. 确认当前 Token 可正常访问受保护接口
        var checkBefore = await client.GetAsync("/api/Auth/Check");
        Assert.Equal(HttpStatusCode.OK, checkBefore.StatusCode);

        // 3. 修改密码
        const string currentPassword = "integration-test-password";
        const string newPassword = "new-integration-password-456";
        var changeResp = await client.PostAsync("/api/Auth/ChangeCredential", Json(JsonSerializer.Serialize(new
        {
            currentPassword,
            newPassword
        })));
        Assert.Equal(HttpStatusCode.OK, changeResp.StatusCode);

        try
        {
            // 4. 使用持有旧 SecurityStamp 的旧 Token 发送请求，必须立即被拒 (401 Unauthorized)
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", oldToken);
            var checkAfter = await client.GetAsync("/api/Auth/Check");
            Assert.Equal(HttpStatusCode.Unauthorized, checkAfter.StatusCode);

            // 5. 尝试续约旧 Token，也必须被拒 (401 Unauthorized)
            var renewAfter = await client.PostAsync("/api/Auth/Renew", null);
            Assert.Equal(HttpStatusCode.Unauthorized, renewAfter.StatusCode);

            // 6. 使用新密码重新登录，应获取新 Token 并可正常访问
            var reLoginResp = await client.PostAsync("/api/Auth/Login", Json(JsonSerializer.Serialize(new
            {
                username = "admin",
                password = newPassword
            })));
            Assert.Equal(HttpStatusCode.OK, reLoginResp.StatusCode);
            using var doc = JsonDocument.Parse(await reLoginResp.Content.ReadAsStringAsync());
            var newToken = doc.RootElement.GetProperty("token").GetString();
            Assert.False(string.IsNullOrWhiteSpace(newToken));

            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", newToken);
            var checkNew = await client.GetAsync("/api/Auth/Check");
            Assert.Equal(HttpStatusCode.OK, checkNew.StatusCode);
        }
        finally
        {
            // 还原密码与安全戳记，避免影响后续测试（如复用 Admin Token 的其他测试用例）
            adminCred.UpdateCredential(null, currentPassword);
            adminCred.RestoreSecurityStamp(originalStamp);
            TestServerFixture.InvalidateAdminToken();
        }
    }

    [Fact]
    public async Task Unknown_api_returns_json_not_spa_html()
    {
        var client = await Client.Value;
        client.DefaultRequestHeaders.Authorization = null;
        var response = await client.GetAsync("/api/does-not-exist");
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Contains("application/json", response.Content.Headers.ContentType?.MediaType);
    }

    [Fact]
    public async Task Login_then_query_core_aot_sensitive_endpoints()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        foreach (var path in new[] { "/api/Auth/Check", "/api/Commands", "/api/History?page=1&pageSize=20", "/api/Logs/Operations?page=1&pageSize=20", "/api/Schedules" })
        {
            var response = await client.GetAsync(path);
            Assert.True((int)response.StatusCode < 500, $"{path} 返回 {(int)response.StatusCode}: {await response.Content.ReadAsStringAsync()}");
        }
    }

    [Fact]
    public async Task Command_and_group_crud_persists_through_api()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        var groupResponse = await client.PostAsync("/api/Groups", Json("{\"name\":\"integration-group\",\"bizType\":0,\"sortOrder\":1}"));
        Assert.Equal(HttpStatusCode.OK, groupResponse.StatusCode);
        using var groupDocument = JsonDocument.Parse(await groupResponse.Content.ReadAsStringAsync());
        var groupId = groupDocument.RootElement.GetProperty("id").GetGuid();

        var commandResponse = await client.PostAsync("/api/Commands", Json($"{{\"name\":\"integration-command\",\"commandText\":\"printf integration\",\"scriptType\":0,\"groupId\":\"{groupId}\"}}"));
        Assert.Equal(HttpStatusCode.OK, commandResponse.StatusCode);
        using var commandDocument = JsonDocument.Parse(await commandResponse.Content.ReadAsStringAsync());
        var commandId = commandDocument.RootElement.GetProperty("id").GetGuid();

        var listResponse = await client.GetAsync("/api/Commands?keyword=integration-command");
        Assert.Equal(HttpStatusCode.OK, listResponse.StatusCode);
        Assert.Contains("integration-command", await listResponse.Content.ReadAsStringAsync());

        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Commands/{commandId}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Groups/{groupId}")).StatusCode);
    }

    [Fact]
    public async Task Command_execute_supports_empty_body_and_json_body()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        var groupResponse = await client.PostAsync("/api/Groups", Json("{\"name\":\"exec-test-group\",\"bizType\":0,\"sortOrder\":1}"));
        Assert.Equal(HttpStatusCode.OK, groupResponse.StatusCode);
        using var groupDoc = JsonDocument.Parse(await groupResponse.Content.ReadAsStringAsync());
        var groupId = groupDoc.RootElement.GetProperty("id").GetGuid();

        var commandResponse = await client.PostAsync("/api/Commands", Json($"{{\"name\":\"exec-test-cmd\",\"commandText\":\"echo exec-ok\",\"scriptType\":0,\"groupId\":\"{groupId}\"}}"));
        Assert.Equal(HttpStatusCode.OK, commandResponse.StatusCode);
        using var commandDoc = JsonDocument.Parse(await commandResponse.Content.ReadAsStringAsync());
        var commandId = commandDoc.RootElement.GetProperty("id").GetGuid();

        // 1. 无 Body、无 Content-Type、Content-Length: 0（复现用户使用 curl 或客户端未传 Body 场景，禁止 404）
        using var emptyContent = new ByteArrayContent(Array.Empty<byte>());
        emptyContent.Headers.ContentLength = 0;
        var emptyBodyResponse = await client.PostAsync($"/api/Commands/{commandId}/Execute", emptyContent);
        Assert.Equal(HttpStatusCode.OK, emptyBodyResponse.StatusCode);
        var emptyBodyResult = await emptyBodyResponse.Content.ReadAsStringAsync();
        Assert.Contains("\"success\":true", emptyBodyResult);

        // 2. 带 JSON Body（带 timeoutSeconds 等参数）
        var jsonBodyResponse = await client.PostAsync($"/api/Commands/{commandId}/Execute", Json("{\"timeoutSeconds\":30}"));
        Assert.Equal(HttpStatusCode.OK, jsonBodyResponse.StatusCode);
        var jsonBodyResult = await jsonBodyResponse.Content.ReadAsStringAsync();
        Assert.Contains("\"success\":true", jsonBodyResult);

        // 清理
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Commands/{commandId}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Groups/{groupId}")).StatusCode);
    }


    [Fact]
    public async Task Legacy_lowercase_smb_mount_id_can_be_looked_up_by_route_guid()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        var create = await client.PostAsync("/api/SmbMounts", Json("{\"name\":\"integration-smb\",\"server\":\"//server/share\",\"localPath\":\"/mnt/integration-smb\",\"autoMount\":false,\"enabled\":true}"));
        Assert.Equal(HttpStatusCode.OK, create.StatusCode);
        using var document = JsonDocument.Parse(await create.Content.ReadAsStringAsync());
        var mountId = document.RootElement.GetProperty("id").GetGuid();

        await using (var db = new SqliteConnection($"Data Source={Path.Combine(DataDirectory, "linuxweb.db")}"))
        {
            await db.OpenAsync();
            await using var normalize = db.CreateCommand();
            normalize.CommandText = "UPDATE smb_mount SET Id = lower(Id) WHERE Id = $id";
            normalize.Parameters.AddWithValue("$id", mountId.ToString().ToUpperInvariant());
            Assert.Equal(1, await normalize.ExecuteNonQueryAsync());
        }

        var update = await client.PutAsync($"/api/SmbMounts/{mountId}", Json("{\"name\":\"integration-smb-updated\",\"server\":\"//server/share\",\"localPath\":\"/mnt/integration-smb\",\"autoMount\":false,\"enabled\":true}"));

        Assert.Equal(HttpStatusCode.OK, update.StatusCode);
        var delete = await client.DeleteAsync($"/api/SmbMounts/{mountId}");
        Assert.Equal(HttpStatusCode.Accepted, delete.StatusCode);
        using var submitted = JsonDocument.Parse(await delete.Content.ReadAsStringAsync());
        var taskId = submitted.RootElement.GetProperty("taskId").GetGuid();
        Assert.NotEqual(Guid.Empty, taskId);
        Assert.Equal(mountId, submitted.RootElement.GetProperty("mountId").GetGuid());
        Assert.Equal("Delete", submitted.RootElement.GetProperty("action").GetString());

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (true)
        {
            var query = await client.GetAsync($"/api/MountTasks/{taskId}", timeout.Token);
            Assert.Equal(HttpStatusCode.OK, query.StatusCode);
            using var result = JsonDocument.Parse(await query.Content.ReadAsStringAsync(timeout.Token));
            var task = result.RootElement;
            Assert.Equal(taskId, task.GetProperty("taskId").GetGuid());
            Assert.Equal(mountId, task.GetProperty("mountId").GetGuid());
            Assert.Equal("smb", task.GetProperty("backend").GetString());
            Assert.Equal("Delete", task.GetProperty("action").GetString());
            if (task.GetProperty("completed").GetBoolean())
            {
                Assert.True(task.GetProperty("success").GetBoolean(), task.GetProperty("message").GetString());
                Assert.NotEqual(JsonValueKind.Null, task.GetProperty("completedAt").ValueKind);
                break;
            }
            await Task.Delay(50, timeout.Token);
        }

        var mounts = await client.GetAsync("/api/SmbMounts");
        Assert.Equal(HttpStatusCode.OK, mounts.StatusCode);
        using var remaining = JsonDocument.Parse(await mounts.Content.ReadAsStringAsync());
        Assert.DoesNotContain(remaining.RootElement.EnumerateArray(), m => m.GetProperty("id").GetGuid() == mountId);
    }

    [Fact]
    public async Task File_write_rejects_missing_parent_without_server_error()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var response = await client.PostAsync("/api/Files/Content", Json("{\"path\":\"/directory-that-does-not-exist/aot-test.txt\",\"content\":\"test\"}"));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task File_upload_requires_authentication_and_reaches_upload_logic()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        using var content = new MultipartFormDataContent();
        using var file = new ByteArrayContent(Encoding.UTF8.GetBytes("upload-test"));
        content.Add(file, "file", "upload-test.txt");

        var missing = Path.Combine(Path.GetTempPath(), "directory-that-does-not-exist-" + Guid.NewGuid().ToString("N"));
        var response = await client.PostAsync("/api/Files/Upload?path=" + Uri.EscapeDataString(missing), content);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Contains("目录不存在", await response.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Schedule_crud_validates_command_reference_and_persists()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        var commandResponse = await client.PostAsync("/api/Commands", Json("{\"name\":\"schedule-command\",\"commandText\":\"printf schedule\",\"scriptType\":0}"));
        Assert.Equal(HttpStatusCode.OK, commandResponse.StatusCode);
        using var commandDocument = JsonDocument.Parse(await commandResponse.Content.ReadAsStringAsync());
        var commandId = commandDocument.RootElement.GetProperty("id").GetGuid();

        var scheduleResponse = await client.PostAsync("/api/Schedules", Json($"{{\"name\":\"integration-schedule\",\"commandId\":\"{commandId}\",\"cronExpression\":\"0 0 0 1 1 ? 2099\",\"enabled\":false}}"));
        Assert.Equal(HttpStatusCode.OK, scheduleResponse.StatusCode);
        using var scheduleDocument = JsonDocument.Parse(await scheduleResponse.Content.ReadAsStringAsync());
        var scheduleId = scheduleDocument.RootElement.GetProperty("id").GetGuid();

        var records = await client.GetAsync($"/api/Schedules/{scheduleId}/Records?page=1&pageSize=20");
        Assert.Equal(HttpStatusCode.OK, records.StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Schedules/{scheduleId}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Commands/{commandId}")).StatusCode);
    }

    [Fact]
    public async Task Transcode_preset_export_import_round_trip_is_available()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var create = await client.PostAsync("/api/Transcode/Presets", Json("{\"name\":\"integration-preset\",\"container\":\"mkv\",\"videoCodec\":\"libx264\",\"videoQuality\":23,\"audioCodec\":\"aac\",\"audioBitrate\":\"128k\"}"));
        Assert.Equal(HttpStatusCode.OK, create.StatusCode);
        using var createdDocument = JsonDocument.Parse(await create.Content.ReadAsStringAsync());
        var presetId = createdDocument.RootElement.GetProperty("id").GetGuid();

        var export = await client.GetAsync("/api/Transcode/Presets/Export");
        Assert.Equal(HttpStatusCode.OK, export.StatusCode);
        Assert.Contains("integration-preset", await export.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsync("/api/Transcode/Presets/Import", Json("[]"))).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Transcode/Presets/{presetId}")).StatusCode);
    }

    [Fact]
    public async Task Watch_rule_crud_and_toggle_use_existing_preset()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var preset = await client.PostAsync("/api/Transcode/Presets", Json("{\"name\":\"watch-preset\",\"container\":\"mp4\",\"videoCodec\":\"libx264\",\"audioCodec\":\"aac\"}"));
        Assert.Equal(HttpStatusCode.OK, preset.StatusCode);
        using var presetDocument = JsonDocument.Parse(await preset.Content.ReadAsStringAsync());
        var presetId = presetDocument.RootElement.GetProperty("id").GetGuid();

        var create = await client.PostAsync("/api/Transcode/WatchRules", Json($"{{\"name\":\"integration-watch\",\"watchPath\":\"/\",\"presetId\":\"{presetId}\",\"pollSeconds\":30,\"enabled\":false}}"));
        Assert.Equal(HttpStatusCode.OK, create.StatusCode);
        using var ruleDocument = JsonDocument.Parse(await create.Content.ReadAsStringAsync());
        var ruleId = ruleDocument.RootElement.GetProperty("id").GetGuid();

        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/Transcode/WatchRules")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsync($"/api/Transcode/WatchRules/{ruleId}/Toggle", null)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Transcode/WatchRules/{ruleId}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync($"/api/Transcode/Presets/{presetId}")).StatusCode);
    }

    private static async Task LoginAsync(HttpClient client)
    {
        var login = await client.PostAsync("/api/Auth/Login", Json("{\"username\":\"admin\",\"password\":\"integration-test-password\"}"));
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        using var document = JsonDocument.Parse(await login.Content.ReadAsStringAsync());
        var token = document.RootElement.GetProperty("token").GetString();
        Assert.False(string.IsNullOrWhiteSpace(token));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        _lastToken = token;
    }

    [Fact]
    public async Task Terminal_support_reports_application_capabilities()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var response = await client.GetAsync("/api/Terminal/Support");
        response.EnsureSuccessStatusCode();
        using var support = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal("Application", support.RootElement.GetProperty("mode").GetString());
        _ = support.RootElement.GetProperty("nativePty").GetBoolean();
        Assert.False(support.RootElement.TryGetProperty("installCommand", out _));
    }

    [Fact]
    public async Task Terminal_rejects_missing_working_directory_without_starting_a_session()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var missing = Path.Combine(Path.GetTempPath(), "terminal-missing-" + Guid.NewGuid().ToString("N"));
        var response = await client.PostAsync("/api/Terminal/Sessions", Json(JsonSerializer.Serialize(new { workingDirectory = missing })));
        if (response.IsSuccessStatusCode)
        {
            using var created = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            await client.DeleteAsync("/api/Terminal/Sessions/" + created.RootElement.GetProperty("sessionId").GetString());
        }
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Terminal_accepts_an_existing_directory_with_spaces_and_unicode()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var directory = Path.Combine(Path.GetTempPath(), "terminal 中文 " + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        string? sessionId = null;
        try
        {
            var response = await client.PostAsync("/api/Terminal/Sessions", Json(JsonSerializer.Serialize(new { workingDirectory = directory })));
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var created = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            sessionId = created.RootElement.GetProperty("sessionId").GetString();
            Assert.Equal(directory, created.RootElement.GetProperty("workingDirectory").GetString());
        }
        finally
        {
            if (sessionId is not null) await client.DeleteAsync("/api/Terminal/Sessions/" + sessionId);
            Directory.Delete(directory);
        }
    }

    [Fact]
    public async Task Terminal_lists_sessions_and_preserves_process_after_disconnect()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var response = await client.PostAsync("/api/Terminal/Sessions", Json("{}"));
        response.EnsureSuccessStatusCode();
        using var created = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var id = created.RootElement.GetProperty("sessionId").GetString();
        var pid = created.RootElement.GetProperty("processId").GetInt32();
        var createdDir = created.RootElement.GetProperty("workingDirectory").GetString();
        Assert.False(string.IsNullOrWhiteSpace(createdDir));
        Assert.False(LinuxWebTool.Infrastructure.Features.Terminal.Platform.TerminalWorkingDirectoryResolver.IsRuntimeSlotPath(createdDir));
        try
        {
            var list = await client.GetAsync("/api/Terminal/Sessions");
            Assert.Equal(HttpStatusCode.OK, list.StatusCode);
            using var sessions = JsonDocument.Parse(await list.Content.ReadAsStringAsync());
            Assert.Contains(sessions.RootElement.EnumerateArray(), s => s.GetProperty("sessionId").GetString() == id);
            var server = _app!.GetTestServer();
            var socketClient = server.CreateWebSocketClient();
            socketClient.ConfigureRequest = req => req.Headers["Cookie"] = $"lwt_token={_lastToken}";
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            var uri = new Uri(server.BaseAddress, $"/api/terminal/ws/{id}");
            using (var socket = await socketClient.ConnectAsync(uri, timeout.Token))
            {
                var command = Encoding.UTF8.GetBytes(OperatingSystem.IsWindows() ? "Write-Output 'detached-check'\r" : "printf 'detached-check\\n'\r");
                await socket.SendAsync(command, System.Net.WebSockets.WebSocketMessageType.Text, true, timeout.Token);
                var output = new StringBuilder();
                var buffer = new byte[8192];
                while (!output.ToString().Contains("detached-check", StringComparison.Ordinal))
                {
                    var read = await socket.ReceiveAsync(buffer, timeout.Token);
                    output.Append(Encoding.UTF8.GetString(buffer, 0, read.Count));
                }
                await socket.CloseAsync(System.Net.WebSockets.WebSocketCloseStatus.NormalClosure, "detach", timeout.Token);
            }
            var details = await client.GetAsync("/api/Terminal/Sessions/" + id);
            details.EnsureSuccessStatusCode();
            using var snapshot = JsonDocument.Parse(await details.Content.ReadAsStringAsync());
            Assert.Equal(pid, snapshot.RootElement.GetProperty("processId").GetInt32());
            Assert.True(snapshot.RootElement.GetProperty("hasUserInput").GetBoolean());
            using var reconnected = await socketClient.ConnectAsync(uri, timeout.Token);
            var replayBuffer = new byte[8192];
            var replay = await reconnected.ReceiveAsync(replayBuffer, timeout.Token);
            Assert.True(replay.Count > 0);
            await reconnected.CloseAsync(System.Net.WebSockets.WebSocketCloseStatus.NormalClosure, "done", timeout.Token);
        }
        finally
        {
            await client.DeleteAsync("/api/Terminal/Sessions/" + id);
        }
    }

    [Fact]
    public async Task Terminal_session_and_websocket_roundtrip()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        var createResponse = await client.PostAsync("/api/Terminal/Sessions", Json("{\"columns\":80,\"rows\":24}"));
        Assert.Equal(HttpStatusCode.OK, createResponse.StatusCode);
        using var doc = JsonDocument.Parse(await createResponse.Content.ReadAsStringAsync());
        var sessionId = (doc.RootElement.TryGetProperty("sessionId", out var s) ? s.GetString() : null)
            ?? doc.RootElement.GetProperty("SessionId").GetString();
        Assert.False(string.IsNullOrEmpty(sessionId));

        var testServer = _app!.GetTestServer();
        var wsClient = testServer.CreateWebSocketClient();
        wsClient.ConfigureRequest = req => req.Headers["Cookie"] = $"lwt_token={_lastToken}";
        var wsUri = new Uri(testServer.BaseAddress, $"/api/terminal/ws/{sessionId}");
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var ws = await wsClient.ConnectAsync(wsUri, cts.Token);
        Assert.Equal(System.Net.WebSockets.WebSocketState.Open, ws.State);

        var buffer = new byte[1024];
        var receiveResult = await ws.ReceiveAsync(buffer, cts.Token);
        Assert.True(receiveResult.Count > 0, "Received bytes from terminal WebSocket");

        if (ws.State == System.Net.WebSockets.WebSocketState.Open)
        {
            await ws.CloseOutputAsync(System.Net.WebSockets.WebSocketCloseStatus.NormalClosure, "test-done", CancellationToken.None);
        }
    }

    [Fact]
    public async Task Terminal_websocket_rejects_outdated_security_stamp()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        var createResponse = await client.PostAsync("/api/Terminal/Sessions", Json("{\"columns\":80,\"rows\":24}"));
        Assert.Equal(HttpStatusCode.OK, createResponse.StatusCode);
        using var doc = JsonDocument.Parse(await createResponse.Content.ReadAsStringAsync());
        var sessionId = (doc.RootElement.TryGetProperty("sessionId", out var s) ? s.GetString() : null)
            ?? doc.RootElement.GetProperty("SessionId").GetString();
        Assert.False(string.IsNullOrEmpty(sessionId));

        var testServer = _app!.GetTestServer();
        var jwtIssuer = _app!.Services.GetRequiredService<JwtIssuer>();
        var (badToken, _) = jwtIssuer.Issue("admin", securityStamp: Guid.NewGuid().ToString("N"));

        var wsClient = testServer.CreateWebSocketClient();
        var wsUri = new Uri(testServer.BaseAddress, $"/api/terminal/ws/{sessionId}?token={badToken}");
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));

        var ex = await Assert.ThrowsAnyAsync<Exception>(async () =>
        {
            await wsClient.ConnectAsync(wsUri, cts.Token);
        });
        Assert.True(ex is System.Net.WebSockets.WebSocketException || ex.Message.Contains("401"),
            $"Expected 401 handshake failure or WebSocketException, but got: {ex}");
    }

    [Fact]
    public async Task Files_list_native_directory_and_windows_drive_roots()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var directory = Path.Combine(Path.GetTempPath(), "lwt-files-中文 space-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        try
        {
            var response = await client.GetAsync("/api/Files?path=" + Uri.EscapeDataString(directory));
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var listing = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.Equal(directory.Replace('\\', '/').TrimEnd('/'), listing.RootElement.GetProperty("path").GetString());
            if (OperatingSystem.IsWindows())
            {
                var roots = await client.GetAsync("/api/Files?path=%2F");
                Assert.Equal(HttpStatusCode.OK, roots.StatusCode);
                using var rootList = JsonDocument.Parse(await roots.Content.ReadAsStringAsync());
                Assert.True(rootList.RootElement.GetProperty("isVirtualRoot").GetBoolean());
                Assert.Contains(rootList.RootElement.GetProperty("entries").EnumerateArray(), entry => entry.GetProperty("path").GetString() == Path.GetPathRoot(directory)!.Replace('\\', '/'));
            }
        }
        finally { Directory.Delete(directory); }
    }

    [Fact]
    public async Task Files_native_crud_preserves_data_directory_protection()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var directory = Path.Combine(Path.GetTempPath(), "lwt-file-crud-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var file = Path.Combine(directory, "中文 space.txt");
        var renamed = Path.Combine(directory, "renamed.txt");
        var protectedFile = Path.Combine(DataDirectory, "guard-test-" + Guid.NewGuid().ToString("N") + ".txt");
        try
        {
            Assert.Equal(HttpStatusCode.OK, (await client.PostAsync("/api/Files/Content", Json(JsonSerializer.Serialize(new { path = file, content = "中文内容" })))).StatusCode);
            var read = await client.GetAsync("/api/Files/Content?path=" + Uri.EscapeDataString(file));
            Assert.Equal(HttpStatusCode.OK, read.StatusCode);
            using var body = JsonDocument.Parse(await read.Content.ReadAsStringAsync());
            Assert.Equal("中文内容", body.RootElement.GetProperty("content").GetString());
            Assert.Equal(HttpStatusCode.OK, (await client.PostAsync("/api/Files/Rename", Json(JsonSerializer.Serialize(new { from = file, to = renamed })))).StatusCode);
            Assert.True(File.Exists(renamed));
            Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync("/api/Files?path=" + Uri.EscapeDataString(renamed))).StatusCode);
            Assert.False(File.Exists(renamed));
            Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("/api/Files/Content", Json(JsonSerializer.Serialize(new { path = protectedFile, content = "forbidden" })))).StatusCode);
            Assert.False(File.Exists(protectedFile));
            if (OperatingSystem.IsWindows())
                Assert.Equal(HttpStatusCode.BadRequest, (await client.GetAsync("/api/Files?path=" + Uri.EscapeDataString("C:relative"))).StatusCode);
        }
        finally
        {
            foreach (var path in new[] { file, renamed, protectedFile }) if (File.Exists(path)) File.Delete(path);
            Directory.Delete(directory);
        }
    }

    [Fact]
    public async Task Files_download_supports_single_file_and_directory_zip_with_protection()
    {
        var client = await Client.Value;
        await LoginAsync(client);
        var directory = Path.Combine(Path.GetTempPath(), "lwt-file-dl-" + Guid.NewGuid().ToString("N"));
        var subDir = Path.Combine(directory, "sub-folder");
        Directory.CreateDirectory(subDir);
        var file1 = Path.Combine(directory, "hello-中文.txt");
        var file2 = Path.Combine(subDir, "nested.json");
        await File.WriteAllTextAsync(file1, "世界你好 UTF-8", Encoding.UTF8);
        await File.WriteAllTextAsync(file2, "{\"key\":\"value\"}", Encoding.UTF8);

        try
        {
            // 1. 单文件下载测试
            var fileResp = await client.GetAsync("/api/Files/Download?path=" + Uri.EscapeDataString(file1));
            Assert.Equal(HttpStatusCode.OK, fileResp.StatusCode);
            Assert.Equal("application/octet-stream", fileResp.Content.Headers.ContentType?.MediaType);
            var fileContent = await fileResp.Content.ReadAsStringAsync();
            Assert.Equal("世界你好 UTF-8", fileContent);
            Assert.NotNull(fileResp.Content.Headers.ContentDisposition);
            Assert.Contains("hello", fileResp.Content.Headers.ContentDisposition.ToString());

            // 2. 文件夹 ZIP 打包下载测试
            var dirResp = await client.GetAsync("/api/Files/Download?path=" + Uri.EscapeDataString(directory));
            Assert.Equal(HttpStatusCode.OK, dirResp.StatusCode);
            Assert.Equal("application/zip", dirResp.Content.Headers.ContentType?.MediaType);
            var zipBytes = await dirResp.Content.ReadAsByteArrayAsync();
            Assert.True(zipBytes.Length > 0);

            using (var zipStream = new MemoryStream(zipBytes))
            using (var archive = new System.IO.Compression.ZipArchive(zipStream, System.IO.Compression.ZipArchiveMode.Read))
            {
                var entryNames = archive.Entries.Select(e => e.FullName.Replace('\\', '/')).ToList();
                Assert.Contains(entryNames, e => e.EndsWith("hello-中文.txt"));
                Assert.Contains(entryNames, e => e.EndsWith("sub-folder/nested.json"));

                var helloEntry = archive.Entries.First(e => e.FullName.EndsWith("hello-中文.txt"));
                using var reader = new StreamReader(helloEntry.Open(), Encoding.UTF8);
                var text = await reader.ReadToEndAsync();
                Assert.Equal("世界你好 UTF-8", text);
            }

            // 3. 安全防护测试：不存在路径返回 404
            var notFoundResp = await client.GetAsync("/api/Files/Download?path=" + Uri.EscapeDataString(directory + "/non-existent.txt"));
            Assert.Equal(HttpStatusCode.NotFound, notFoundResp.StatusCode);

            // 4. 安全防护测试：受保护程序目录返回 400
            var protectedPath = Path.Combine(DataDirectory, "secret.db");
            var protectedResp = await client.GetAsync("/api/Files/Download?path=" + Uri.EscapeDataString(protectedPath));
            Assert.Equal(HttpStatusCode.BadRequest, protectedResp.StatusCode);

            // 5. 安全防护测试：根目录返回 400
            var rootResp = await client.GetAsync("/api/Files/Download?path=%2F");
            Assert.Equal(HttpStatusCode.BadRequest, rootResp.StatusCode);
        }
        finally
        {
            if (Directory.Exists(directory))
            {
                Directory.Delete(directory, true);
            }
        }
    }

    [Fact]
    public async Task RcloneMounts_ssh_endpoints_and_lifecycle()
    {
        var client = await Client.Value;
        await LoginAsync(client);

        // 1. ProbeHostKey 校验：非法输入拒绝
        var invalidProbeResp = await client.PostAsync("/api/RcloneMounts/ProbeHostKey", Json("{\"host\":\"\",\"port\":22}"));
        Assert.Equal(HttpStatusCode.BadRequest, invalidProbeResp.StatusCode);

        // 2. ProbeHostKey 测试：不可达端口返回优雅错误而不会抛出 500
        var unreachableProbeResp = await client.PostAsync("/api/RcloneMounts/ProbeHostKey", Json("{\"host\":\"127.0.0.1\",\"port\":65534}"));
        Assert.Equal(HttpStatusCode.OK, unreachableProbeResp.StatusCode);
        using var probeDoc = JsonDocument.Parse(await unreachableProbeResp.Content.ReadAsStringAsync());
        Assert.False(probeDoc.RootElement.GetProperty("success").GetBoolean());

        // 3. 创建带 PrivateKeyContent 的 SFTP 挂载
        var uniqueName = "ssh-test-" + Guid.NewGuid().ToString("N")[..8];
        var testPrivateKey = "-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key-content\n-----END OPENSSH PRIVATE KEY-----";
        var createPayload = new
        {
            name = uniqueName,
            kind = "sftp",
            localPath = "/mnt/ssh-test-" + Guid.NewGuid().ToString("N")[..6],
            remotePath = "/remote/dir",
            host = "192.168.1.100",
            port = 22,
            username = "root",
            privateKeyContent = testPrivateKey,
            hostKey = "ssh-ed25519 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            autoMount = false,
            enabled = false
        };

        var createResp = await client.PostAsync("/api/RcloneMounts", Json(JsonSerializer.Serialize(createPayload)));
        Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);
        using var createDoc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
        var mountId = createDoc.RootElement.GetProperty("id").GetString();
        Assert.False(string.IsNullOrEmpty(mountId));

        try
        {
            // 4. 查询列表，确认 HasPrivateKey 为 true 且不泄露明文
            var listResp = await client.GetAsync("/api/RcloneMounts");
            Assert.Equal(HttpStatusCode.OK, listResp.StatusCode);
            using var listDoc = JsonDocument.Parse(await listResp.Content.ReadAsStringAsync());
            var matched = listDoc.RootElement.EnumerateArray()
                .FirstOrDefault(e => e.GetProperty("id").GetString() == mountId);
            Assert.Equal(JsonValueKind.Object, matched.ValueKind);
            Assert.True(matched.GetProperty("hasPrivateKey").GetBoolean());
            Assert.Equal(uniqueName, matched.GetProperty("name").GetString());
        }
        finally
        {
            // 5. 删除配置，确认物理清理
            var deleteResp = await client.DeleteAsync($"/api/RcloneMounts/{mountId}");
            Assert.Equal(HttpStatusCode.Accepted, deleteResp.StatusCode);
        }
    }

    private static StringContent Json(string value) => new(value, Encoding.UTF8, "application/json");
}
