using System.Net;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Application.Features.Services;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class HighRiskConfirmServiceTests
{
    private sealed class FakeTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    [Fact]
    public void Prepare_And_Validate_Succeeds_And_Replay_Is_Rejected()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new HighRiskConfirmService(time);

        var prep = svc.Prepare("u1", "docker.recreate", "app", "{\"a\":1}", HighRiskLevel.L2, "preview", null);
        Assert.False(string.IsNullOrWhiteSpace(prep.ConfirmToken));
        Assert.Equal(HighRiskLevel.L2, prep.RiskLevel);
        Assert.Equal(time.Now.AddSeconds(60), prep.ExpiresAt);

        var ok = svc.ValidateAndConsume(prep.ConfirmToken, "u1", "docker.recreate", "app", "{\"a\":1}", null);
        Assert.True(ok.Success);

        var replay = svc.ValidateAndConsume(prep.ConfirmToken, "u1", "docker.recreate", "app", "{\"a\":1}", null);
        Assert.False(replay.Success);
        Assert.Equal("REPLAY", replay.ErrorCode);
        Assert.Contains("重放", replay.ErrorMessage);
    }

    [Fact]
    public void ValidateAndConsume_Expired_Token_Is_Rejected()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new HighRiskConfirmService(time);
        var prep = svc.Prepare("u1", "docker.upgrade", "app", "{}", HighRiskLevel.L2, "p", null);

        time.Now = time.Now.AddSeconds(61);
        var res = svc.ValidateAndConsume(prep.ConfirmToken, "u1", "docker.upgrade", "app", "{}", null);
        Assert.False(res.Success);
        Assert.Equal("EXPIRED", res.ErrorCode);
        Assert.Contains("过期", res.ErrorMessage);
    }

    [Fact]
    public void ValidateAndConsume_Args_Tampering_Is_Rejected()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new HighRiskConfirmService(time);
        var prep = svc.Prepare("u1", "docker.recreate", "app", "{\"memory\":1024}", HighRiskLevel.L2, "p", null);

        var res = svc.ValidateAndConsume(prep.ConfirmToken, "u1", "docker.recreate", "app", "{\"memory\":2048}", null);
        Assert.False(res.Success);
        Assert.Equal("ARGS_MISMATCH", res.ErrorCode);
        Assert.Contains("argsHash", res.ErrorMessage);
    }

    [Fact]
    public void ValidateAndConsume_Canonical_Key_Order_Is_Equivalent()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new HighRiskConfirmService(time);
        var prep = svc.Prepare("u1", "docker.recreate", "app", "{\"b\":2,\"a\":1}", HighRiskLevel.L2, "p", null);

        var res = svc.ValidateAndConsume(prep.ConfirmToken, "u1", "docker.recreate", "app", "{ \"a\": 1, \"b\": 2 }", null);
        Assert.True(res.Success);
    }

    [Fact]
    public void ValidateAndConsume_L3_Requires_Exact_TypedTarget()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new HighRiskConfirmService(time);
        var prep = svc.Prepare("u1", "docker.remove", "app", "{}", HighRiskLevel.L3, "p", "app");

        var mismatch = svc.ValidateAndConsume(prep.ConfirmToken, "u1", "docker.remove", "app", "{}", "wrong");
        Assert.False(mismatch.Success);
        Assert.Equal("TYPED_TARGET_MISMATCH", mismatch.ErrorCode);

        // 失败校验也会消费令牌，防止暴力试探 typedTarget
        var retry = svc.ValidateAndConsume(prep.ConfirmToken, "u1", "docker.remove", "app", "{}", "app");
        Assert.False(retry.Success);

        var prep2 = svc.Prepare("u1", "docker.remove", "app", "{}", HighRiskLevel.L3, "p", "app");
        var ok = svc.ValidateAndConsume(prep2.ConfirmToken, "u1", "docker.remove", "app", "{}", "app");
        Assert.True(ok.Success);
    }

    [Fact]
    public void ValidateAndConsume_Rejects_User_And_Target_Mismatch()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new HighRiskConfirmService(time);
        var prep1 = svc.Prepare("u1", "docker.recreate", "app", "{}", HighRiskLevel.L2, "p", null);
        var wrongUser = svc.ValidateAndConsume(prep1.ConfirmToken, "u2", "docker.recreate", "app", "{}", null);
        Assert.False(wrongUser.Success);

        var prep2 = svc.Prepare("u1", "docker.recreate", "app", "{}", HighRiskLevel.L2, "p", null);
        var wrongTarget = svc.ValidateAndConsume(prep2.ConfirmToken, "u1", "docker.recreate", "other", "{}", null);
        Assert.False(wrongTarget.Success);
        Assert.Equal("TARGET_MISMATCH", wrongTarget.ErrorCode);
    }
}

public sealed class DockerEngineAdapterManageTests
{
    private sealed class StubHttpHandler : HttpMessageHandler
    {
        public List<(string Method, string PathAndQuery, string Body)> Requests { get; } = new();
        public Func<HttpRequestMessage, string?, HttpResponseMessage> Responder { get; set; } = (_, _) => new HttpResponseMessage(HttpStatusCode.NotFound);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content != null ? await request.Content.ReadAsStringAsync(cancellationToken) : null;
            Requests.Add((request.Method.Method, request.RequestUri?.PathAndQuery ?? "", body ?? ""));
            return Responder(request, body);
        }
    }

    private static HttpResponseMessage Json(string json, HttpStatusCode code = HttpStatusCode.OK)
        => new(code) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static DockerEngineAdapter CreateAdapter(StubHttpHandler handler, IReadOnlyCollection<string>? selfIds = null)
        => new(null!, null!, NullLogger<DockerEngineAdapter>.Instance, handler, () => selfIds ?? []);

    private static string InspectJson(string id = "aaaaaaaaaaaa", string name = "/app", string image = "nginx:latest", string imageId = "sha256:old", string[]? env = null, bool running = true)
    {
        var envArr = env ?? ["APP_MODE=prod", "DB_PASSWORD=super-secret", "API_TOKEN=token-value"];
        return JsonSerializer.Serialize(new
        {
            Id = id,
            Name = name,
            Image = imageId,
            State = new { Pid = 123, Running = running, Paused = false, Restarting = false },
            Config = new
            {
                Image = image,
                Hostname = id.Length >= 12 ? id[..12] : id,
                Env = envArr,
                WorkingDir = "/app"
            },
            HostConfig = new
            {
                Memory = 536870912L,
                MemorySwap = 1073741824L,
                NanoCpus = 1000000000L,
                CpuShares = 512,
                PidsLimit = 200L,
                RestartPolicy = new { Name = "unless-stopped", MaximumRetryCount = 0 },
                Binds = new[] { "/data:/data" },
                PortBindings = new Dictionary<string, object> { ["80/tcp"] = new[] { new { HostIp = "", HostPort = "8080" } } },
                NetworkMode = "bridge",
                Privileged = false,
                Devices = Array.Empty<object>()
            },
            GraphDriver = new { Data = new { MergedDir = "/var/lib/docker/overlay2/m/merged" } }
        });
    }

    [Fact]
    public async Task InspectContainerConfig_Masks_SensitiveEnv_And_DetectsSelf()
    {
        var handler = new StubHttpHandler
        {
            Responder = (_, _) => Json(InspectJson())
        };
        var adapter = CreateAdapter(handler, ["aaaaaaaaaaaa"]);

        var detail = await adapter.InspectContainerConfigAsync("aaaaaaaaaaaa");

        Assert.NotNull(detail);
        Assert.True(detail!.IsSelfContainer);
        Assert.Equal("app", detail.Name);
        Assert.Equal("nginx:latest", detail.Image);
        Assert.Equal(536870912L, detail.MemoryBytes);
        Assert.Equal(1000000000L, detail.NanoCpus);
        Assert.Equal("unless-stopped", detail.RestartPolicy.Name);
        Assert.Single(detail.PortBindings);
        Assert.Equal(80, detail.PortBindings[0].ContainerPort);
        Assert.Equal("8080", detail.PortBindings[0].HostPort);

        var pwd = detail.Env.First(e => e.Name == "DB_PASSWORD");
        Assert.True(pwd.IsSensitive);
        Assert.Equal(DockerEngineAdapter.SensitiveMask, pwd.Value);
        var token = detail.Env.First(e => e.Name == "API_TOKEN");
        Assert.True(token.IsSensitive);
        Assert.Equal(DockerEngineAdapter.SensitiveMask, token.Value);
        var mode = detail.Env.First(e => e.Name == "APP_MODE");
        Assert.False(mode.IsSensitive);
        Assert.Equal("prod", mode.Value);
    }

    [Fact]
    public async Task UpdateContainerResources_CallsUpdateApi_WithoutRestart()
    {
        var handler = new StubHttpHandler
        {
            Responder = (req, _) => req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath.EndsWith("/update")
                ? Json("{\"Warnings\":[]}")
                : new HttpResponseMessage(HttpStatusCode.NotFound)
        };
        var adapter = CreateAdapter(handler);

        var res = await adapter.UpdateContainerResourcesAsync("c1", new DockerUpdateResourcesRequest
        {
            MemoryBytes = 1073741824L,
            MemorySwapBytes = -1,
            NanoCpus = 1500000000L,
            PidsLimit = 128,
            RestartPolicy = new DockerRestartPolicyConfig { Name = "always" }
        });

        Assert.True(res.Success);
        var req = Assert.Single(handler.Requests);
        Assert.Equal("POST", req.Method);
        Assert.Equal("/containers/c1/update", req.PathAndQuery);
        Assert.DoesNotContain(handler.Requests, r => r.PathAndQuery.Contains("restart", StringComparison.OrdinalIgnoreCase));

        using var doc = JsonDocument.Parse(req.Body);
        Assert.Equal(1073741824L, doc.RootElement.GetProperty("Memory").GetInt64());
        Assert.Equal(-1L, doc.RootElement.GetProperty("MemorySwap").GetInt64());
        Assert.Equal(1500000000L, doc.RootElement.GetProperty("NanoCpus").GetInt64());
        Assert.Equal(128L, doc.RootElement.GetProperty("PidsLimit").GetInt64());
        Assert.Equal("always", doc.RootElement.GetProperty("RestartPolicy").GetProperty("Name").GetString());
    }

    [Fact]
    public async Task UpdateContainerResources_Rejects_Invalid_Values_Without_Http()
    {
        var handler = new StubHttpHandler();
        var adapter = CreateAdapter(handler);

        var res = await adapter.UpdateContainerResourcesAsync("c1", new DockerUpdateResourcesRequest { MemoryBytes = -5 });
        Assert.False(res.Success);
        Assert.Contains("内存", res.Message);
        Assert.Empty(handler.Requests);

        var empty = await adapter.UpdateContainerResourcesAsync("c1", new DockerUpdateResourcesRequest());
        Assert.False(empty.Success);
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task Recreate_And_Upgrade_Reject_SelfContainer()
    {
        var handler = new StubHttpHandler
        {
            Responder = (_, _) => Json(InspectJson(id: "selfcontainer01", name: "/linuxwebtool"))
        };
        var adapter = CreateAdapter(handler, ["selfcontainer01"]);

        var rec = await adapter.RecreateContainerAsync("selfcontainer01", new DockerRecreateContainerRequest());
        Assert.False(rec.Success);
        Assert.Contains("deploy-remote.ps1", rec.Message);
        Assert.Single(handler.Requests);
        Assert.Equal("GET", handler.Requests[0].Method);

        handler.Requests.Clear();
        var upg = await adapter.UpgradeContainerImageAsync("selfcontainer01", new DockerUpgradeContainerRequest());
        Assert.False(upg.Success);
        Assert.Contains("deploy-remote.ps1", upg.Message);
        Assert.Single(handler.Requests);
    }

    [Fact]
    public async Task Recreate_Preserves_SensitiveEnv_When_Empty_Or_Masked()
    {
        var oldId = "aaaaaaaaaaaa";
        var newId = "bbbbbbbbbbbb";
        var handler = new StubHttpHandler();
        handler.Responder = (req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            var method = req.Method.Method;
            if (method == "GET" && path == $"/containers/{oldId}/json") return Json(InspectJson(id: oldId));
            if (method == "POST" && path == $"/containers/{oldId}/stop") return new HttpResponseMessage(HttpStatusCode.NoContent);
            if (method == "POST" && path == $"/containers/{oldId}/rename") return new HttpResponseMessage(HttpStatusCode.NoContent);
            if (method == "POST" && path == "/containers/create") return Json("{\"Id\":\"" + newId + "\"}", HttpStatusCode.Created);
            if (method == "POST" && path == $"/containers/{newId}/start") return new HttpResponseMessage(HttpStatusCode.NoContent);
            if (method == "GET" && path == $"/containers/{newId}/json")
                return Json("{\"Id\":\"" + newId + "\",\"State\":{\"Running\":true}}");
            if (method == "DELETE" && path == $"/containers/{oldId}") return new HttpResponseMessage(HttpStatusCode.NoContent);
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };
        var adapter = CreateAdapter(handler);

        var result = await adapter.RecreateContainerAsync(oldId, new DockerRecreateContainerRequest
        {
            KeepBackup = false,
            Env =
            [
                new DockerEnvVar { Name = "DB_PASSWORD", Value = "", IsSensitive = true },
                new DockerEnvVar { Name = "API_TOKEN", Value = DockerEngineAdapter.SensitiveMask, IsSensitive = true },
                new DockerEnvVar { Name = "APP_MODE", Value = "dev" },
                new DockerEnvVar { Name = "NEW_FLAG", Value = "1" }
            ]
        });

        Assert.True(result.Success, result.Message);
        Assert.Equal(newId, result.NewContainerId);
        Assert.False(result.RolledBack);
        Assert.Null(result.BackupContainerName);

        var createReq = handler.Requests.Single(r => r.Method == "POST" && r.PathAndQuery.StartsWith("/containers/create"));
        Assert.Contains("name=app", createReq.PathAndQuery);
        using var doc = JsonDocument.Parse(createReq.Body);
        var env = doc.RootElement.GetProperty("Env").EnumerateArray().Select(e => e.GetString()).ToList();
        Assert.Contains("DB_PASSWORD=super-secret", env);
        Assert.Contains("API_TOKEN=token-value", env);
        Assert.Contains("APP_MODE=dev", env);
        Assert.Contains("NEW_FLAG=1", env);
        // 旧主机名与旧容器短 ID 一致时应清空
        Assert.False(doc.RootElement.TryGetProperty("Hostname", out _));
        // 保留原有资源限额与挂载
        Assert.Equal(536870912L, doc.RootElement.GetProperty("HostConfig").GetProperty("Memory").GetInt64());
        // KeepBackup=false 时清理备份
        Assert.Contains(handler.Requests, r => r.Method == "DELETE" && r.PathAndQuery.StartsWith($"/containers/{oldId}"));
    }

    [Fact]
    public async Task Recreate_Rolls_Back_OldContainer_When_Create_Fails()
    {
        var oldId = "aaaaaaaaaaaa";
        var handler = new StubHttpHandler();
        handler.Responder = (req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            var method = req.Method.Method;
            if (method == "GET" && path == $"/containers/{oldId}/json") return Json(InspectJson(id: oldId));
            if (method == "POST" && path == $"/containers/{oldId}/stop") return new HttpResponseMessage(HttpStatusCode.NoContent);
            if (method == "POST" && path == $"/containers/{oldId}/rename") return new HttpResponseMessage(HttpStatusCode.NoContent);
            if (method == "POST" && path == "/containers/create") return Json("{\"message\":\"invalid config\"}", HttpStatusCode.InternalServerError);
            if (method == "POST" && path == $"/containers/{oldId}/start") return new HttpResponseMessage(HttpStatusCode.NoContent);
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };
        var adapter = CreateAdapter(handler);

        var result = await adapter.RecreateContainerAsync(oldId, new DockerRecreateContainerRequest());

        Assert.False(result.Success);
        Assert.True(result.RolledBack);
        Assert.Contains("回滚", result.Message);
        var renameToBackup = handler.Requests.First(r => r.PathAndQuery.StartsWith($"/containers/{oldId}/rename"));
        var backupName = Uri.UnescapeDataString(renameToBackup.PathAndQuery.Split("name=")[1]);
        Assert.StartsWith("app-lwt-backup-", backupName);
        // 回滚：把备份容器改回原名并重新拉起
        var renames = handler.Requests.Where(r => r.PathAndQuery.StartsWith($"/containers/{oldId}/rename")).ToList();
        Assert.Equal(2, renames.Count);
        Assert.EndsWith("name=app", renames[1].PathAndQuery);
        Assert.Equal(1, handler.Requests.Count(r => r.Method == "POST" && r.PathAndQuery == $"/containers/{oldId}/start"));
    }

    [Fact]
    public async Task Upgrade_Returns_AlreadyLatest_When_ImageId_Unchanged()
    {
        var oldId = "aaaaaaaaaaaa";
        var handler = new StubHttpHandler();
        handler.Responder = (req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            var method = req.Method.Method;
            if (method == "GET" && path == $"/containers/{oldId}/json") return Json(InspectJson(id: oldId));
            if (method == "POST" && path == "/images/create") return Json("{\"status\":\"Pull complete\"}\n");
            if (method == "GET" && path.StartsWith("/images/")) return Json("{\"Id\":\"sha256:old\"}");
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };
        var adapter = CreateAdapter(handler);

        var result = await adapter.UpgradeContainerImageAsync(oldId, new DockerUpgradeContainerRequest());

        Assert.True(result.Success);
        Assert.False(result.Upgraded);
        Assert.Contains("已是最新", result.Message);
        Assert.DoesNotContain(handler.Requests, r => r.PathAndQuery.Contains("/stop", StringComparison.Ordinal));
    }

    [Fact]
    public void MergeEnvValues_Preserves_Sensitive_And_Applies_Overrides()
    {
        var merged = DockerEngineAdapter.MergeEnvValues(
            ["DB_PASSWORD=old-secret", "APP_MODE=prod", "EMPTY="],
            [
                new DockerEnvVar { Name = "DB_PASSWORD", Value = "", IsSensitive = true },
                new DockerEnvVar { Name = "APP_MODE", Value = "dev" },
                new DockerEnvVar { Name = "NEW_TOKEN", Value = "new-token", IsSensitive = true }
            ]);

        Assert.Contains("DB_PASSWORD=old-secret", merged);
        Assert.Contains("APP_MODE=dev", merged);
        Assert.Contains("EMPTY=", merged);
        Assert.Contains("NEW_TOKEN=new-token", merged);
    }
}
