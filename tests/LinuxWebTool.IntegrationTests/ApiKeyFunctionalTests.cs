using System.Net;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.IntegrationTests.Support;
using LinuxWebTool.WebHost.Composition;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

public sealed class ApiKeyFunctionalTests
{
    [Fact]
    public async Task ApiKey_Admin_Crud_Lifecycle_Works()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        // 1. 创建 API Key（统一 Scopes 数组模型）
        var createPayload = new CreateApiKeyRequest(
            Name: "Integration Test Key",
            Scopes: [ApiScopes.ApiAccess, ApiScopes.McpInvoke, ApiScopes.TerminalExec, ApiScopes.FilesAccess, ApiScopes.GatewayManage],
            AllowedTools: ["*"]);

        var createJson = JsonSerializer.Serialize(createPayload, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var createResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(createJson));
        Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);

        var createdBody = await createResp.Content.ReadAsStringAsync();
        using var createDoc = JsonDocument.Parse(createdBody);
        var keyId = createDoc.RootElement.GetProperty("id").GetString()!;
        var rawKey = createDoc.RootElement.GetProperty("rawKey").GetString()!;
        var keyPrefix = createDoc.RootElement.GetProperty("keyPrefix").GetString()!;

        Assert.False(string.IsNullOrWhiteSpace(keyId));
        Assert.StartsWith("lwt_live_", rawKey);
        Assert.StartsWith("lwt_live_", keyPrefix);

        // 2. 列表查询（返回列表脱敏，仅含 keyPrefix，不含 rawKey）
        var listResp = await adminClient.GetAsync("/api/ApiKeys");
        Assert.Equal(HttpStatusCode.OK, listResp.StatusCode);
        var listBody = await listResp.Content.ReadAsStringAsync();
        Assert.Contains(keyPrefix, listBody);
        Assert.DoesNotContain(rawKey, listBody);

        // 3. 更新 API Key（修改名称并禁用）
        var updatePayload = new UpdateApiKeyRequest(
            Name: "Integration Test Key (Disabled)",
            IsEnabled: false,
            Scopes: [ApiScopes.ApiAccess],
            ExpiresAt: null);

        var updateJson = JsonSerializer.Serialize(updatePayload, AppJsonSerializerContext.Default.UpdateApiKeyRequest);
        var updateResp = await adminClient.PutAsync($"/api/ApiKeys/{keyId}", TestServerFixture.Json(updateJson));
        Assert.Equal(HttpStatusCode.OK, updateResp.StatusCode);

        // 4. 删除 API Key
        var deleteResp = await adminClient.DeleteAsync($"/api/ApiKeys/{keyId}");
        Assert.Equal(HttpStatusCode.OK, deleteResp.StatusCode);

        // 5. 再次查询确认已删除
        var afterDeleteResp = await adminClient.GetAsync("/api/ApiKeys");
        Assert.DoesNotContain(keyId, await afterDeleteResp.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task ApiKey_Authentication_Accepts_Headers_And_Rejects_Query_Params()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        var createPayload = new CreateApiKeyRequest(
            Name: "Header Auth Test Key",
            Scopes: [ApiScopes.ApiAccess, ApiScopes.FilesAccess]);

        var createJson = JsonSerializer.Serialize(createPayload, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var createResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(createJson));
        using var createDoc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
        var rawKey = createDoc.RootElement.GetProperty("rawKey").GetString()!;

        var tempDir = Path.Combine(Path.GetTempPath(), $"lwt_auth_test_{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);

        try
        {
            var testPath = Uri.EscapeDataString(tempDir);

            // 1. 通过 X-Api-Key 标头访问 -> 200
            var xKeyClient = await TestServerFixture.CreateApiKeyClientAsync(rawKey, useAuthorizationBearer: false);
            var resp1 = await xKeyClient.GetAsync($"/api/Files?path={testPath}");
            Assert.Equal(HttpStatusCode.OK, resp1.StatusCode);

            // 2. 通过 Authorization: Bearer lwt_... 标头访问 -> 200
            var bearerClient = await TestServerFixture.CreateApiKeyClientAsync(rawKey, useAuthorizationBearer: true);
            var resp2 = await bearerClient.GetAsync($"/api/Files?path={testPath}");
            Assert.Equal(HttpStatusCode.OK, resp2.StatusCode);

            // 3. 通过 query 参数 ?apiKey= 访问 -> 严禁 URL 泄露凭据，必须 401
            var anonClient = await TestServerFixture.CreateAnonymousClientAsync();
            var resp3 = await anonClient.GetAsync($"/api/Files?path={testPath}&apiKey={rawKey}");
            Assert.Equal(HttpStatusCode.Unauthorized, resp3.StatusCode);

            // 4. 通过 fallback query 参数 ?key= 访问 -> 必须 401
            var resp4 = await anonClient.GetAsync($"/api/Files?path={testPath}&key={rawKey}");
            Assert.Equal(HttpStatusCode.Unauthorized, resp4.StatusCode);

            // 5. 错误 API Key 必须被拒绝 401
            var badKeyClient = await TestServerFixture.CreateApiKeyClientAsync("lwt_live_nonexistent_key_99999");
            var resp5 = await badKeyClient.GetAsync($"/api/Files?path={testPath}");
            Assert.Equal(HttpStatusCode.Unauthorized, resp5.StatusCode);
            using var errDoc = JsonDocument.Parse(await resp5.Content.ReadAsStringAsync());
            Assert.Contains("无效", errDoc.RootElement.GetProperty("message").GetString()!);
        }
        finally
        {
            try { Directory.Delete(tempDir, true); } catch { }
        }
    }

    [Fact]
    public async Task ApiKey_Channel_Control_AllowApi_Enforced()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        var createPayload = new CreateApiKeyRequest(
            Name: "Mcp-Only Key",
            Scopes: [ApiScopes.McpInvoke, ApiScopes.TerminalExec, ApiScopes.FilesAccess],
            AllowedTools: ["*"]);

        var createJson = JsonSerializer.Serialize(createPayload, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var createResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(createJson));
        using var createDoc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
        var rawKey = createDoc.RootElement.GetProperty("rawKey").GetString()!;

        var client = await TestServerFixture.CreateApiKeyClientAsync(rawKey);

        var resp = await client.GetAsync("/api/Commands");
        Assert.Equal(HttpStatusCode.Forbidden, resp.StatusCode);
        using var bodyDoc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
        Assert.Contains("该 API Key 未被授予访问 REST API 通道权限", bodyDoc.RootElement.GetProperty("message").GetString()!);
    }

    [Fact]
    public async Task ApiKey_Module_Level_Permissions_Enforced()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        // 场景 A: 仅授权 Files，拒绝 Terminal / Gateway / Schedules / Audit
        var fileOnlyReq = new CreateApiKeyRequest(
            Name: "Files Only Key",
            Scopes: [ApiScopes.ApiAccess, ApiScopes.FilesAccess]);

        var fileOnlyJson = JsonSerializer.Serialize(fileOnlyReq, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var fileOnlyResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(fileOnlyJson));
        using var fileDoc = JsonDocument.Parse(await fileOnlyResp.Content.ReadAsStringAsync());
        var fileKey = fileDoc.RootElement.GetProperty("rawKey").GetString()!;

        var fileClient = await TestServerFixture.CreateApiKeyClientAsync(fileKey);

        var tempDir = Path.Combine(Path.GetTempPath(), $"lwt_mod_test_{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var filesResp = await fileClient.GetAsync($"/api/Files?path={Uri.EscapeDataString(tempDir)}");
            Assert.Equal(HttpStatusCode.OK, filesResp.StatusCode);
        }
        finally
        {
            try { Directory.Delete(tempDir, true); } catch { }
        }

        Assert.Equal(HttpStatusCode.Forbidden, (await fileClient.GetAsync("/api/Terminal/Support")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fileClient.GetAsync("/api/Gateway/Routes")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fileClient.GetAsync("/api/Schedules")).StatusCode);
        // 未授予 audit:read 时，禁止读取审计历史与日志
        Assert.Equal(HttpStatusCode.Forbidden, (await fileClient.GetAsync("/api/History")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fileClient.GetAsync("/api/Logs/Operations")).StatusCode);

        // 场景 B: 仅授权 Terminal，拒绝 Files
        var termOnlyReq = new CreateApiKeyRequest(
            Name: "Terminal Only Key",
            Scopes: [ApiScopes.ApiAccess, ApiScopes.TerminalExec]);

        var termOnlyJson = JsonSerializer.Serialize(termOnlyReq, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var termOnlyResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(termOnlyJson));
        using var termDoc = JsonDocument.Parse(await termOnlyResp.Content.ReadAsStringAsync());
        var termKey = termDoc.RootElement.GetProperty("rawKey").GetString()!;

        var termClient = await TestServerFixture.CreateApiKeyClientAsync(termKey);

        Assert.Equal(HttpStatusCode.OK, (await termClient.GetAsync("/api/Terminal/Support")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await termClient.GetAsync("/api/Files?path=%2F")).StatusCode);
    }

    [Fact]
    public async Task ApiKey_Blocked_From_Administrative_Routes_And_Plugin_Private_Storage()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        var allReq = new CreateApiKeyRequest(
            Name: "Full Scoped Key",
            Scopes: ApiScopes.All,
            AllowedTools: ["*"]);

        var allJson = JsonSerializer.Serialize(allReq, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var allResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(allJson));
        using var allDoc = JsonDocument.Parse(await allResp.Content.ReadAsStringAsync());
        var fullKey = allDoc.RootElement.GetProperty("rawKey").GetString()!;

        var fullKeyClient = await TestServerFixture.CreateApiKeyClientAsync(fullKey);

        // 1. 管理接口严禁 API Key 访问
        Assert.Equal(HttpStatusCode.Forbidden, (await fullKeyClient.GetAsync("/api/ApiKeys")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fullKeyClient.GetAsync("/api/FrpTunnel/Lines")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fullKeyClient.PostAsync("/api/Auth/ChangeCredential", TestServerFixture.Json("{}"))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fullKeyClient.GetAsync("/api/EasyTier/Networks")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fullKeyClient.DeleteAsync("/api/History")).StatusCode);

        // 2. 插件私有 KV 存储禁止普通 API Key 访问（必须返回 401）
        Assert.Equal(HttpStatusCode.Unauthorized, (await fullKeyClient.GetAsync("/api/Plugins/remote-build/Storage/Kv")).StatusCode);

        // 3. 拥有 audit:read 的 API Key 允许只读查询审计历史
        Assert.Equal(HttpStatusCode.OK, (await fullKeyClient.GetAsync("/api/History")).StatusCode);
    }

    [Fact]
    public async Task ApiKey_Disabled_Immediately_Fails_Validation()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        var req = new CreateApiKeyRequest(
            Name: "Key to Disable",
            Scopes: ApiScopes.All,
            AllowedTools: ["*"]);

        var json = JsonSerializer.Serialize(req, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var resp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(json));
        using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
        var keyId = doc.RootElement.GetProperty("id").GetString()!;
        var rawKey = doc.RootElement.GetProperty("rawKey").GetString()!;

        var keyClient = await TestServerFixture.CreateApiKeyClientAsync(rawKey);
        Assert.Equal(HttpStatusCode.OK, (await keyClient.GetAsync("/api/Terminal/Support")).StatusCode);

        var updatePayload = new UpdateApiKeyRequest(
            Name: "Key to Disable",
            IsEnabled: false,
            Scopes: ApiScopes.All,
            ExpiresAt: null);

        var updateJson = JsonSerializer.Serialize(updatePayload, AppJsonSerializerContext.Default.UpdateApiKeyRequest);
        var updateResp = await adminClient.PutAsync($"/api/ApiKeys/{keyId}", TestServerFixture.Json(updateJson));
        Assert.Equal(HttpStatusCode.OK, updateResp.StatusCode);

        Assert.Equal(HttpStatusCode.Unauthorized, (await keyClient.GetAsync("/api/Terminal/Support")).StatusCode);
    }

    [Fact]
    public async Task ApiKey_Extension_Suffix_On_Protected_Route_Does_Not_Bypass_Auth()
    {
        var anonymousClient = await TestServerFixture.CreateAnonymousClientAsync();

        var mcpResp = await anonymousClient.GetAsync("/mcp/v1/tools.js");
        Assert.Equal(HttpStatusCode.Unauthorized, mcpResp.StatusCode);

        var invalidKeyClient = await TestServerFixture.CreateApiKeyClientAsync("lwt_live_invalid_key_123");
        var apiResp = await invalidKeyClient.GetAsync("/api/Terminal/Support.js");
        Assert.Equal(HttpStatusCode.Unauthorized, apiResp.StatusCode);
    }

    [Fact]
    public async Task ApiKey_BatchExecute_Enforces_AllowedCommandIds()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();
        var allowedCmdId = Guid.NewGuid();
        var forbiddenCmdId = Guid.NewGuid();

        var req = new CreateApiKeyRequest(
            Name: "Restricted Command Key",
            Scopes: [ApiScopes.ApiAccess, ApiScopes.TerminalExec],
            AllowedCommandIds: $"[\"{allowedCmdId}\"]");

        var createResp = await adminClient.PostAsync(
            "/api/ApiKeys",
            TestServerFixture.Json(JsonSerializer.Serialize(req, AppJsonSerializerContext.Default.CreateApiKeyRequest)));
        using var doc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
        var rawKey = doc.RootElement.GetProperty("rawKey").GetString()!;

        var keyClient = await TestServerFixture.CreateApiKeyClientAsync(rawKey);

        // 1. 尝试通过 BatchExecute 传入未授权 CommandId -> 必须 403
        var batchForbidden = new
        {
            commands = new[]
            {
                new { commandId = forbiddenCmdId, commandText = "echo pwned", scriptType = 0, timeoutSeconds = 10 }
            }
        };
        var resp1 = await keyClient.PostAsync("/api/Commands/BatchExecute", TestServerFixture.Json(JsonSerializer.Serialize(batchForbidden)));
        Assert.Equal(HttpStatusCode.Forbidden, resp1.StatusCode);

        // 2. 尝试通过 BatchExecute 传入无 CommandId 的任意命令 -> 受限白名单 Key 必须 403
        var batchAdhoc = new
        {
            commands = new[]
            {
                new { commandId = (Guid?)null, commandText = "echo adhoc", scriptType = 0, timeoutSeconds = 10 }
            }
        };
        var resp2 = await keyClient.PostAsync("/api/Commands/BatchExecute", TestServerFixture.Json(JsonSerializer.Serialize(batchAdhoc)));
        Assert.Equal(HttpStatusCode.Forbidden, resp2.StatusCode);
    }

    [Fact]
    public async Task ApiKey_PathScope_Restricts_Files_And_Terminal_Access()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        var scopeDir = Path.Combine(Path.GetTempPath(), $"lwt_scope_{Guid.NewGuid():N}").Replace('\\', '/');
        var outsideDir = Path.Combine(Path.GetTempPath(), $"lwt_outside_{Guid.NewGuid():N}").Replace('\\', '/');
        Directory.CreateDirectory(scopeDir);
        Directory.CreateDirectory(outsideDir);

        File.WriteAllText(Path.Combine(outsideDir, "secret.txt"), "forbidden content");

        try
        {
            var createReq = new CreateApiKeyRequest(
                Name: "Scoped Path Key",
                Scopes: [ApiScopes.ApiAccess, ApiScopes.McpInvoke, ApiScopes.TerminalExec, ApiScopes.FilesAccess],
                AllowedPaths: scopeDir,
                AllowedTools: ["*"]);

            var createJson = JsonSerializer.Serialize(createReq, AppJsonSerializerContext.Default.CreateApiKeyRequest);
            var createResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(createJson));
            Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);

            using var doc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
            var rawKey = doc.RootElement.GetProperty("rawKey").GetString()!;
            var scopedClient = await TestServerFixture.CreateApiKeyClientAsync(rawKey);

            Assert.Equal(HttpStatusCode.OK, (await scopedClient.GetAsync($"/api/Files?path={Uri.EscapeDataString(scopeDir)}")).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await scopedClient.GetAsync($"/api/Files?path={Uri.EscapeDataString(outsideDir)}")).StatusCode);

            var writeOkReq = new { Path = $"{scopeDir}/test.txt", Content = "authorized test file content" };
            Assert.Equal(HttpStatusCode.OK, (await scopedClient.PostAsync("/api/Files/Content", TestServerFixture.Json(JsonSerializer.Serialize(writeOkReq)))).StatusCode);

            var writeForbiddenReq = new { Path = $"{outsideDir}/hack.txt", Content = "malicious attempt" };
            Assert.Equal(HttpStatusCode.Forbidden, (await scopedClient.PostAsync("/api/Files/Content", TestServerFixture.Json(JsonSerializer.Serialize(writeForbiddenReq)))).StatusCode);

            Assert.Equal(HttpStatusCode.Forbidden, (await scopedClient.GetAsync($"/api/Files/Content?path={Uri.EscapeDataString(outsideDir + "/secret.txt")}")).StatusCode);

            var termOutsideReq = new LinuxWebTool.Contracts.Features.Terminal.Contracts.TerminalSessionCreateRequest(WorkingDirectory: outsideDir);
            var termOutsideJson = JsonSerializer.Serialize(termOutsideReq, AppJsonSerializerContext.Default.TerminalSessionCreateRequest);
            Assert.Equal(HttpStatusCode.Forbidden, (await scopedClient.PostAsync("/api/Terminal/Sessions", TestServerFixture.Json(termOutsideJson))).StatusCode);

            var termInsideReq = new LinuxWebTool.Contracts.Features.Terminal.Contracts.TerminalSessionCreateRequest(WorkingDirectory: scopeDir);
            var termInsideJson = JsonSerializer.Serialize(termInsideReq, AppJsonSerializerContext.Default.TerminalSessionCreateRequest);
            Assert.Equal(HttpStatusCode.OK, (await scopedClient.PostAsync("/api/Terminal/Sessions", TestServerFixture.Json(termInsideJson))).StatusCode);
        }
        finally
        {
            try { Directory.Delete(scopeDir, true); } catch { }
            try { Directory.Delete(outsideDir, true); } catch { }
        }
    }

    [Fact]
    public async Task ApiKey_Admin_Clone_Duplicates_Permissions_And_Scoping()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();

        var sourcePayload = new CreateApiKeyRequest(
            Name: "Master Agent Key",
            Scopes: [ApiScopes.ApiAccess, ApiScopes.McpInvoke, ApiScopes.TerminalExec, ApiScopes.SchedulesManage, ApiScopes.FilesAccess, ApiScopes.RemoteHostsAccess],
            AllowedHostIds: "[\"host-1\",\"host-2\"]",
            AllowedTools: ["*"]);

        var sourceJson = JsonSerializer.Serialize(sourcePayload, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var sourceResp = await adminClient.PostAsync("/api/ApiKeys", TestServerFixture.Json(sourceJson));
        Assert.Equal(HttpStatusCode.OK, sourceResp.StatusCode);

        using var sourceDoc = JsonDocument.Parse(await sourceResp.Content.ReadAsStringAsync());
        var sourceId = sourceDoc.RootElement.GetProperty("id").GetString()!;
        var sourcePrefix = sourceDoc.RootElement.GetProperty("keyPrefix").GetString()!;

        var cloneResp = await adminClient.PostAsync($"/api/ApiKeys/{sourceId}/Clone", null);
        Assert.Equal(HttpStatusCode.OK, cloneResp.StatusCode);

        using var cloneDoc = JsonDocument.Parse(await cloneResp.Content.ReadAsStringAsync());
        var cloneId = cloneDoc.RootElement.GetProperty("id").GetString()!;
        var cloneName = cloneDoc.RootElement.GetProperty("name").GetString()!;
        var cloneRawKey = cloneDoc.RootElement.GetProperty("rawKey").GetString()!;
        var clonePrefix = cloneDoc.RootElement.GetProperty("keyPrefix").GetString()!;
        var clonedScopes = cloneDoc.RootElement.GetProperty("scopes").EnumerateArray().Select(e => e.GetString()!).ToList();

        Assert.NotEqual(sourceId, cloneId);
        Assert.NotEqual(sourcePrefix, clonePrefix);
        Assert.Equal("Master Agent Key - 副本", cloneName);
        Assert.StartsWith("lwt_live_", cloneRawKey);
        Assert.Contains(ApiScopes.ApiAccess, clonedScopes);
        Assert.Contains(ApiScopes.McpInvoke, clonedScopes);
        Assert.Contains(ApiScopes.TerminalExec, clonedScopes);
        Assert.Contains(ApiScopes.RemoteHostsAccess, clonedScopes);
        Assert.Equal("[\"host-1\",\"host-2\"]", cloneDoc.RootElement.GetProperty("allowedHostIds").GetString());

        var customClonePayload = new CloneApiKeyRequest("Cloned Custom Worker");
        var customCloneJson = JsonSerializer.Serialize(customClonePayload, AppJsonSerializerContext.Default.CloneApiKeyRequest);
        var customResp = await adminClient.PostAsync($"/api/ApiKeys/{sourceId}/Clone", TestServerFixture.Json(customCloneJson));
        Assert.Equal(HttpStatusCode.OK, customResp.StatusCode);

        using var customDoc = JsonDocument.Parse(await customResp.Content.ReadAsStringAsync());
        Assert.Equal("Cloned Custom Worker", customDoc.RootElement.GetProperty("name").GetString());
        var customScopes = customDoc.RootElement.GetProperty("scopes").EnumerateArray().Select(e => e.GetString()!).ToList();
        Assert.Contains(ApiScopes.RemoteHostsAccess, customScopes);

        await adminClient.DeleteAsync($"/api/ApiKeys/{sourceId}");
        await adminClient.DeleteAsync($"/api/ApiKeys/{cloneId}");
        await adminClient.DeleteAsync($"/api/ApiKeys/{customDoc.RootElement.GetProperty("id").GetString()}");
    }
}
