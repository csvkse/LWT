# P0 subpath_proxy 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「子路径反向代理」做成平台级插件能力，使 dsh 这类使用相对路径前端的应用可经 `/plugins/{id}/` 单入口接入，具备 HTTP + WebSocket 同路、上游 Host 可控、`Set-Cookie Path` 改写三项能力。

**Architecture:** 不新增路由。保留现有 `/plugins/{pluginId}/{**catch-all}` 端点及其鉴权、状态机、503 语义，仅把其中的 `HttpClient` 转发替换为 YARP `IHttpForwarder` + 自定义 `HttpTransformer`。行为由 manifest 的 `ingress.routes[]` 驱动，缺省值使旧清单行为不变。

**Tech Stack:** .NET 10 / C# 14、ASP.NET Core Minimal API、YARP 2.3.0（`IHttpForwarder`、`HttpTransformer`）、xUnit、ASP.NET Core `TestServer`。

**Spec:** `docs/dsh-harness-plugin-and-ingress-capability-gap-diagnosis-and-architecture-plan.md`

## Global Constraints

- 目标框架：`net10.0`；`PublishAot=false`（JIT 管线）下 `IsAotCompatible` 为 `false`，但代码仍需避免动态反射。
- 不得改变既有语义：鉴权评估、`PluginState` 503 分支、`X-LWT-*` 头注入、CIDR 白名单、`HostReservedRoutes` 保留路径短路。
- 旧清单（无 `transport.mode` 或 `transport.mode = "http_reverse_proxy"`）必须与改造前行为一致。
- 不得把凭据写入 manifest、日志或 Git；文档与测试夹具只用占位符。
- 新增公开类型必须有 XML 文档注释（项目既有风格）。
- 单文件职责单一；本计划新增文件均小于 250 行。

## Review Focus

1. **WebSocket 升级在鉴权后必须仍能工作**：`UseWebSockets` 已在管道中，但现有 `HttpClient` 路径对 Upgrade 请求会失败。若转发层替换后 WS 仍不通，用户看到的是「页面能开、聊天不动」。由 Task 3 的 WS 测试钉住。
2. **`Set-Cookie` 改写不得破坏其余属性**：`Path=/` 改写成 `/plugins/{id}/` 时，`HttpOnly`、`SameSite`、`Max-Age`、`Expires`、cookie 名与签名值必须逐字节保留。由 Task 2 的断言钉住。
3. **上游 4xx/5xx 不得被吞成 200**：现有代码在异常时返回 502；替换后必须保持「上游状态码原样透传，连接失败才是 502」。由 Task 3 钉住。
4. **`upstreamHost: preserve` 时不得泄漏内部头**：`X-LWT-Internal-*`、`X-LWT-Plugin-Id` 等仍须剥离或受控注入。由 Task 2 钉住。
5. **旧插件的流式响应（SSE / 大文件）不被缓冲**：`AllowResponseBuffering=false` 且不设置 `Content-Length` 时须流式转发。由 Task 3 钉住。

---

## 文件结构

| 文件 | 责任 |
| :--- | :--- |
| `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginIngressModels.cs` | 修改：`IngressTargetConfig` 增 `UpstreamHost`，`IngressTransportConfig` 增 `subpath_proxy`，新增 `IngressRewriteConfig` 并挂到 `PluginIngressRoute` |
| `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathProxyTransformer.cs` | 新建：`HttpTransformer` 子类，负责剥前缀、Host 策略、Set-Cookie/Location 改写、内部头剥离 |
| `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs` | 新建：封装 `IHttpForwarder.SendAsync` 与 `HttpMessageInvoker` 生命周期 |
| `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginGatewayRouteResolver.cs` | 新建：从 `PluginManifest.Ingress` 中解析出「当前请求应使用的转发策略」；纯函数，可单测 |
| `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs` | 修改：新增 `subpath_proxy` transport 分支，把请求交给 `PluginSubpathForwarder` |
| `src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs` | 修改：`AddHttpForwarder()` 与两个新服务的注册 |
| `tests/LinuxWebTool.UnitTests/PluginSubpathProxyTransformerTests.cs` | 新建：Transformer 纯逻辑单测（剥前缀、Host、Set-Cookie、Location、内部头） |
| `tests/LinuxWebTool.UnitTests/PluginGatewayRouteResolverTests.cs` | 新建：策略解析与缺省值单测 |
| `tests/LinuxWebTool.IntegrationTests/PluginSubpathProxyTests.cs` | 新建：端到端（真上游：HTTP、WS、Set-Cookie、流式） |

**进程内假上游**（非生产代码）：放在集成测试项目 `tests/LinuxWebTool.IntegrationTests/Support/FakeSubpathUpstream.cs`，用 Kestrel 在随机端口起一个最小服务，提供 `/`（HTML）、`/api/echo`、`/api/sse`、`/ws`、`/login`（Set-Cookie）。

---

## Task 1: 扩展 manifest 契约（含缺省值）

**Files:**
- Modify: `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginIngressModels.cs:24-63`
- Modify: `src/LinuxWebTool.WebHost/Composition/AppJsonSerializerContext.cs:396-397`
- Modify: `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginJsonContext.cs:36-37`
- Test: `tests/LinuxWebTool.UnitTests/PluginGatewayRouteResolverTests.cs`

**Interfaces:**
- Produces:
  - `IngressTargetConfig.UpstreamHost` (`string`, 默认 `"loopback"`)
  - `IngressRewriteConfig`（`bool CookiePath`, `bool Location`, `bool BodyRootRelative`，全默认 `false`）
  - `PluginIngressRoute.Rewrite` (`IngressRewriteConfig`, 默认全关)

- [ ] **Step 1: 写失败测试**

```csharp
// tests/LinuxWebTool.UnitTests/PluginGatewayRouteResolverTests.cs
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Adapters;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class PluginIngressContractDefaultsTests
{
    [Fact]
    public void LegacyManifest_KeepsLoopbackHost_AndAllRewritesOff()
    {
        const string json = """
        { "manifestVersion": 3, "id": "legacy", "name": "Legacy",
          "ingress": { "enabled": true, "routes": [ {
            "name": "r", "match": { "path": "/" },
            "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
            "transport": { "mode": "http_reverse_proxy" } } ] } }
        """;
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest)!;
        var route = manifest.Ingress!.Routes[0];
        Assert.Equal("loopback", route.Target.UpstreamHost);
        Assert.False(route.Rewrite.CookiePath);
        Assert.False(route.Rewrite.Location);
        Assert.False(route.Rewrite.BodyRootRelative);
    }

    [Fact]
    public void SubpathProxyManifest_ParsesPreserveAndCookieRewrite()
    {
        const string json = """
        { "manifestVersion": 3, "id": "modern", "name": "Modern",
          "ingress": { "enabled": true, "routes": [ {
            "name": "r", "match": { "path": "/" },
            "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true, "upstreamHost": "preserve" },
            "transport": { "mode": "subpath_proxy" },
            "rewrite": { "cookiePath": true, "location": true } } ] } }
        """;
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest)!;
        var route = manifest.Ingress!.Routes[0];
        Assert.Equal("subpath_proxy", route.Transport.Mode);
        Assert.Equal("preserve", route.Target.UpstreamHost);
        Assert.True(route.Rewrite.CookiePath);
        Assert.True(route.Rewrite.Location);
        Assert.False(route.Rewrite.BodyRootRelative);
    }
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj -c Release --filter FullyQualifiedName~PluginIngressContractDefaults`
Expected: 编译失败，`UpstreamHost` / `Rewrite` 不存在。

- [ ] **Step 3: 扩展契约**

在 `PluginIngressModels.cs` 中：

```csharp
public sealed record IngressTargetConfig
{
    public string Type { get; init; } = "allocatedPort";
    public string Destination { get; init; } = "127.0.0.1:{port}";
    public bool StripPrefix { get; init; }
    /// <summary>上游看到的 Host：loopback = 127.0.0.1:{port}；preserve = 浏览器 Host 原样透传。</summary>
    public string UpstreamHost { get; init; } = "loopback"; // "loopback" | "preserve"
}

public sealed record IngressTransportConfig
{
    /// <summary>http_reverse_proxy | duplex_stream | sse | subpath_proxy</summary>
    public string Mode { get; init; } = "http_reverse_proxy";
    public string BufferPolicy { get; init; } = "default";
}

/// <summary>子路径反代的响应改写开关；缺省全关，保持旧行为。</summary>
public sealed record IngressRewriteConfig
{
    public bool CookiePath { get; init; }
    public bool Location { get; init; }
    public bool BodyRootRelative { get; init; }
}
```

并在 `PluginIngressRoute` 增：`public IngressRewriteConfig Rewrite { get; init; } = new();`

同步给 `AppJsonSerializerContext` 与 `PluginJsonContext` 加 `[JsonSerializable(typeof(IngressRewriteConfig))]`。

- [ ] **Step 4: 运行测试确认通过**

Run: `dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj -c Release --filter FullyQualifiedName~PluginIngressContractDefaults`
Expected: 2 passed。

- [ ] **Step 5: 提交**

```bash
git add src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginIngressModels.cs \
        src/LinuxWebTool.WebHost/Composition/AppJsonSerializerContext.cs \
        src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginJsonContext.cs \
        tests/LinuxWebTool.UnitTests/PluginGatewayRouteResolverTests.cs
git commit -m "feat(plugins): extend ingress contract with subpath proxy fields"
```

---

## Task 2: 纯函数 Transformer（剥前缀 / Host / Cookie / Location / 内部头）

**Files:**
- Create: `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathProxyTransformer.cs`
- Test: `tests/LinuxWebTool.UnitTests/PluginSubpathProxyTransformerTests.cs`

**Interfaces:**
- Consumes: Task 1 的 `IngressTargetConfig`、`IngressRewriteConfig`
- Produces:
  - `sealed record PluginProxyPolicy(string PluginId, string MountPrefix, string Destination, string UpstreamHost, IngressRewriteConfig Rewrite)`
  - `sealed class PluginSubpathProxyTransformer : HttpTransformer`
    - 构造：`PluginSubpathProxyTransformer(PluginProxyPolicy policy, string internalSecret)`
    - 静态：`static string RewriteCookiePath(string rawSetCookie, string pathPrefix)`（public static，供单测）
    - 静态：`static string? RewriteLocation(string? location, string pathPrefix)`
    - 静态：`static string StripPrefix(string requestPath, string mountPrefix)`

- [ ] **Step 1: 写失败测试**

```csharp
// tests/LinuxWebTool.UnitTests/PluginSubpathProxyTransformerTests.cs
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class PluginSubpathProxyTransformerTests
{
    [Theory]
    [InlineData("/plugins/dsh/api/x", "/plugins/dsh", "/api/x")]
    [InlineData("/plugins/dsh/", "/plugins/dsh", "/")]
    [InlineData("/plugins/dsh", "/plugins/dsh", "/")]
    [InlineData("/plugins/dsh/api/x", "/plugins/dsh/", "/api/x")]
    public void StripPrefix_RemovesMount(string path, string mount, string expected)
        => Assert.Equal(expected, PluginSubpathProxyTransformer.StripPrefix(path, mount));

    [Fact]
    public void StripPrefix_DoesNotStripSiblingPrefix()
        => Assert.Equal("/plugins/dsh2/api",
            PluginSubpathProxyTransformer.StripPrefix("/plugins/dsh2/api", "/plugins/dsh"));

    [Theory]
    [InlineData("dsh-auth-abc=v1.xyz; Path=/; HttpOnly; SameSite=Strict", "/plugins/dsh/",
        "dsh-auth-abc=v1.xyz; Path=/plugins/dsh/; HttpOnly; SameSite=Strict")]
    [InlineData("a=b; path=/; Max-Age=2592000; Expires=Tue, 12 Jan 2027 10:19:35 GMT",
        "/plugins/dsh/",
        "a=b; path=/plugins/dsh/; Max-Age=2592000; Expires=Tue, 12 Jan 2027 10:19:35 GMT")]
    [InlineData("a=b; Path=/already/nested", "/plugins/dsh/", "a=b; Path=/already/nested")]
    [InlineData("a=b; HttpOnly", "/plugins/dsh/", "a=b; HttpOnly")]
    public void RewriteCookiePath_OnlyRewritesRootPath(string raw, string prefix, string expected)
        => Assert.Equal(expected, PluginSubpathProxyTransformer.RewriteCookiePath(raw, prefix));

    [Theory]
    [InlineData("/app", "/plugins/dsh/", "/plugins/dsh/app")]
    [InlineData("http://127.0.0.1:18088/app", "/plugins/dsh/", "/plugins/dsh/app")]
    [InlineData("//evil.example.com/app", "/plugins/dsh/", null)]
    [InlineData(null, "/plugins/dsh/", null)]
    public void RewriteLocation_PrefixesOnlyLocal(string? loc, string prefix, string? expected)
        => Assert.Equal(expected, PluginSubpathProxyTransformer.RewriteLocation(loc, prefix));
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj -c Release --filter FullyQualifiedName~PluginSubpathProxyTransformerTests`
Expected: 编译失败，类型不存在。

- [ ] **Step 3: 实现**

`PluginSubpathProxyTransformer` 继承 `Yarp.ReverseProxy.Forwarder.HttpTransformer`，覆写两个方法：

```csharp
public sealed record PluginProxyPolicy(
    string PluginId, string MountPrefix, string Destination,
    string UpstreamHost, IngressRewriteConfig Rewrite);

public sealed class PluginSubpathProxyTransformer : HttpTransformer
{
    private readonly PluginProxyPolicy _policy;
    private readonly string _internalSecret;

    public override async ValueTask TransformRequestAsync(
        HttpContext httpContext, HttpRequestMessage proxyRequest,
        string destinationPrefix, CancellationToken cancellationToken)
    {
        await base.TransformRequestAsync(httpContext, proxyRequest, destinationPrefix, cancellationToken);

        // 1. 目标 URI：剥前缀后交给上游
        var path = StripPrefix(httpContext.Request.Path.Value ?? "/", _policy.MountPrefix);
        var query = httpContext.Request.QueryString.Value ?? "";
        proxyRequest.RequestUri = new Uri(_policy.Destination + path + query);

        // 2. 内部头不得外泄
        foreach (var name in httpContext.Request.Headers.Keys.ToArray())
        {
            if (name.StartsWith("X-LWT-", StringComparison.OrdinalIgnoreCase))
                proxyRequest.Headers.Remove(name);
        }
        if (!string.IsNullOrEmpty(_internalSecret))
            proxyRequest.Headers.TryAddWithoutValidation("X-LWT-Internal-Secret", _internalSecret);

        // 3. Host 策略
        if (!string.Equals(_policy.UpstreamHost, "preserve", StringComparison.OrdinalIgnoreCase))
        {
            proxyRequest.Headers.Remove("Host");
            proxyRequest.Headers.TryAddWithoutValidation("Host", new Uri(_policy.Destination).Authority);
        }
    }

    public override async ValueTask<bool> TransformResponseAsync(
        HttpContext httpContext, HttpResponseMessage? proxyResponse,
        CancellationToken cancellationToken)
    {
        var proxied = await base.TransformResponseAsync(httpContext, proxyResponse, cancellationToken);
        if (!proxied || proxyResponse is null) return proxied;

        if (_policy.Rewrite.CookiePath && httpContext.Response.Headers.TryGetValue("Set-Cookie", out var cookies))
        {
            var prefix = _policy.MountPrefix.TrimEnd('/') + "/";
            var rewritten = cookies
                .Where(v => v is not null)
                .Select(v => RewriteCookiePath(v!, prefix))
                .ToArray();
            httpContext.Response.Headers.SetCookie = rewritten;
        }

        if (_policy.Rewrite.Location)
        {
            var prefix = _policy.MountPrefix.TrimEnd('/') + "/";
            var loc = httpContext.Response.Headers.Location.ToString();
            var rewritten = RewriteLocation(loc, prefix);
            if (rewritten is null) httpContext.Response.Headers.Remove("Location");
            else if (rewritten != loc) httpContext.Response.Headers.Location = rewritten;
        }

        return true;
    }
}
```

> 注意：`TransformResponseAsync` 覆写里没有直接判定「是否已写出响应体」。若上游返回 `Set-Cookie` 但响应已开始写出，`base.TransformResponseAsync` 之后修改头会抛异常。实现时在覆写开头加 `if (httpContext.Response.HasStarted) return true;` 短路，并在 Task 5 的 `SetCookiePath` 与 `Sse_IsNotBuffered` 两个测试中同时验证「改写与会话不冲突」。

三个静态方法按测试断言实现：
- `StripPrefix`：仅当 `requestPath` 等于 `mount` 或以 `mount + "/"` 开头时剥离，结果补 `/`。
- `RewriteCookiePath`：正则 `(?i)(;\s*path=)/(?!/)` 仅替换值为单 `/` 的情形；已嵌套则不重复加前缀。
- `RewriteLocation`：`null`/空 → `null`；`//x` 开头 → `null`；以 `/` 开头且非 `//` → 前缀 + 原值；绝对 URI 且 authority 等于 `Destination` 的 authority → 前缀 + `PathAndQuery`；其余 → `null`。

- [ ] **Step 4: 运行测试确认通过**

Run: `dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj -c Release --filter FullyQualifiedName~PluginSubpathProxyTransformerTests`
Expected: 全部 passed。

- [ ] **Step 5: 提交**

```bash
git add src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathProxyTransformer.cs \
        tests/LinuxWebTool.UnitTests/PluginSubpathProxyTransformerTests.cs
git commit -m "feat(plugins): add subpath proxy transformer for cookie/host/path rewriting"
```

---

## Task 3: 策略解析器（manifest → 转发策略）

**Files:**
- Create: `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginGatewayRouteResolver.cs`
- Test: `tests/LinuxWebTool.UnitTests/PluginGatewayRouteResolverTests.cs`（追加到 Task 1 文件）

**Interfaces:**
- Consumes: Task 1 契约、Task 2 的 `PluginProxyPolicy`
- Produces:
  - `static class PluginGatewayRouteResolver`
    - `static bool TryResolve(PluginInstanceDto plugin, string requestPath, int allocatedPort, out PluginProxyPolicy policy, out string? rejectReason)`
  - `rejectReason` 取值：`"no_ingress"`、`"unknown_port"`、`"no_route_match"`。

- [ ] **Step 1: 写失败测试**（追加）

```csharp
[Fact]
public void Resolver_PicksSubpathRoute_AndBuildsPolicy()
{
    var manifest = ManifestWith(new IngressTargetConfig { StripPrefix = true, UpstreamHost = "preserve" },
                                new IngressTransportConfig { Mode = "subpath_proxy" },
                                new IngressRewriteConfig { CookiePath = true });
    var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088, State = PluginState.Running };

    var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/api/x", 18088,
        out var policy, out var reason);

    Assert.True(ok, reason);
    Assert.Equal("dsh", policy.PluginId);
    Assert.Equal("/plugins/dsh", policy.MountPrefix);
    Assert.Equal("http://127.0.0.1:18088", policy.Destination);
    Assert.Equal("preserve", policy.UpstreamHost);
    Assert.True(policy.Rewrite.CookiePath);
}

[Fact]
public void Resolver_RejectsWhenRouteUsesLegacyHttpMode()
{
    var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "http_reverse_proxy" }, new IngressRewriteConfig());
    var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088, State = PluginState.Running };
    Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/api/x", 18088, out _, out var reason));
    Assert.Equal("no_route_match", reason);
}

[Fact]
public void Resolver_RejectsWhenPortUnallocated()
{
    var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "subpath_proxy" }, new IngressRewriteConfig());
    var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = null, State = PluginState.Running };
    Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/", 0, out _, out var reason));
    Assert.Equal("unknown_port", reason);
}
```

测试辅助 `ManifestWith(...)` 构造一个 `PluginManifest`，其 `Ingress.Routes[0].Match.Path = "/"`、`PathType = "Prefix"`。

- [ ] **Step 2: 运行测试确认失败**

Run: `dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj -c Release --filter FullyQualifiedName~Resolver_`
Expected: 编译失败。

- [ ] **Step 3: 实现**

```csharp
public static class PluginGatewayRouteResolver
{
    public static bool TryResolve(PluginInstanceDto plugin, string requestPath,
        int allocatedPort, out PluginProxyPolicy policy, out string? rejectReason)
    {
        policy = default!;
        if (plugin.Manifest.Ingress is not { Enabled: true } ingress || ingress.Routes.Count == 0)
        { rejectReason = "no_ingress"; return false; }
        if (allocatedPort <= 0) { rejectReason = "unknown_port"; return false; }

        var mountPrefix = $"/plugins/{plugin.Id}";
        foreach (var route in ingress.Routes)
        {
            if (!string.Equals(route.Transport.Mode, "subpath_proxy", StringComparison.OrdinalIgnoreCase)) continue;
            if (!PathMatches(route.Match, requestPath)) continue;

            policy = new PluginProxyPolicy(
                plugin.Id, mountPrefix,
                route.Target.Destination.Replace("{port}", allocatedPort.ToString()),
                route.Target.UpstreamHost,
                route.Rewrite);
            rejectReason = null;
            return true;
        }
        rejectReason = "no_route_match";
        return false;
    }
}
```

`PathMatches`：`Exact` 比全等；`Prefix` 比 `requestPath == path` 或 `requestPath` 以 `path + "/"` 开头，`path == "/"` 视为全匹配。

- [ ] **Step 4: 运行测试确认通过**

Run: `dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj -c Release --filter FullyQualifiedName~Resolver_`
Expected: 3 passed。

- [ ] **Step 5: 提交**

```bash
git add src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginGatewayRouteResolver.cs \
        tests/LinuxWebTool.UnitTests/PluginGatewayRouteResolverTests.cs
git commit -m "feat(plugins): resolve subpath proxy policy from plugin manifest"
```

---

## Task 4: 转发器封装 + 接入 `PluginIngressMiddleware`

> **计划修订（2026-12-13，控制者裁决）**：原计划改 `PipelineExtensions.cs` 的 `/plugins/{id}/**` 端点。复核发现 `PluginIngressMiddleware` 在端点路由之前运行，并对任何声明了匹配 ingress 路由的 `/plugins/{id}/` 请求短路（`PluginIngressMiddleware.cs:46-74`）。因此对本次目标插件而言，改端点写的是死代码。本任务改为在中间件内新增 `subpath_proxy` 分支。

**Files:**
- Create: `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs`
- Modify: `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs`（新增分支，不改既有分支）
- Modify: `src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs`（注册 `AddHttpForwarder()` 与 `PluginSubpathForwarder`）
- Test: `tests/LinuxWebTool.IntegrationTests/PluginSubpathProxyTests.cs`（Task 5 使用）

**Interfaces:**
- Consumes: Task 2 的 `PluginProxyPolicy` / `PluginSubpathProxyTransformer`，Task 3 的 `PluginGatewayRouteResolver`
- Produces:
  - `sealed class PluginSubpathForwarder`
    - 构造：`PluginSubpathForwarder(IHttpForwarder forwarder, ILogger<PluginSubpathForwarder> logger)`
    - `Task<int> ForwardAsync(HttpContext context, PluginProxyPolicy policy, string? internalSecret, CancellationToken ct)`，返回上游状态码（连接失败为 `502`）

- [ ] **Step 1: 实现转发器**

```csharp
public sealed class PluginSubpathForwarder(IHttpForwarder forwarder, ILogger<PluginSubpathForwarder> logger)
{
    private static readonly HttpMessageInvoker Client = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
        EnableMultipleHttp2Connections = true,
        ActivityHeadersPropagator = null
    });

    public async Task<int> ForwardAsync(HttpContext context, PluginProxyPolicy policy,
        string? internalSecret, CancellationToken ct)
    {
        var transformer = new PluginSubpathProxyTransformer(policy, internalSecret);
        var requestConfig = new ForwarderRequestConfig { AllowResponseBuffering = false };
        var error = await forwarder.SendAsync(context, policy.Destination, Client,
            requestConfig, transformer, ct);
        if (error == ForwarderError.None) return context.Response.StatusCode;
        logger.LogWarning("[PluginSubpathProxy] '{PluginId}' 转发失败: {Error}", policy.PluginId, error);
        return StatusCodes.Status502BadGateway;
    }
}
```

> `HttpMessageInvoker` 必须是静态单例，避免每请求新建 socket 池。

- [ ] **Step 2: 接入中间件**

在 `PluginIngressMiddleware.InvokeAsync` 中，`var mode = winningRoute.Transport.Mode.ToLowerInvariant();`（当前约第 134 行）之后、既有的 `if (mode == "duplex_stream")` 之前，插入一个新分支。要求：

1. 通过 `context.RequestServices.GetRequiredService<PluginSubpathForwarder>()` 取得转发器（中间件是单例中间件，构造注入会与既有形状冲突；用 RequestServices 解析避免改动构造函数签名，从而不触碰既有调用点）。
2. 用 `PluginGatewayRouteResolver.TryResolve(winningPlugin, requestPath, port, out var policy, out _)` 解析策略；解析失败则继续走原有分支。
3. 调用 `ForwardAsync`，返回 502 且响应未开始写出时，写 JSON 错误体（复用 `AppJsonSerializerContext.Default.MessageResponse`）。
4. 该分支必须 `return`，不得落回既有 `http_reverse_proxy` 路径。

```csharp
if (mode == "subpath_proxy")
{
    if (PluginGatewayRouteResolver.TryResolve(winningPlugin, requestPath, port, out var subpathPolicy, out _))
    {
        var subpathForwarder = context.RequestServices.GetRequiredService<PluginSubpathForwarder>();
        var status = await subpathForwarder.ForwardAsync(context, subpathPolicy, winningPlugin.InternalSecret, ct);
        if (status == StatusCodes.Status502BadGateway && !context.Response.HasStarted)
        {
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"插件后端服务访问失败: '{winningPlugin.Id}'"),
                AppJsonSerializerContext.Default.MessageResponse);
        }
        return;
    }
}
```

> 注意：`PluginGatewayRouteResolver.TryResolve` 的签名是 `(PluginInstanceDto, string, int, out PluginProxyPolicy, out string?)`。这里传中间件已经解析好的 `port`，与 Task 3 的裁决一致。

- [ ] **Step 3: 注册服务**

`ServiceCollectionExtensions.cs` 在 `AddReverseProxy()` 之前追加：

```csharp
builder.Services.AddHttpForwarder();
builder.Services.AddSingleton<PluginSubpathForwarder>();
```

- [ ] **Step 4: 编译并跑既有测试**

Run: `dotnet build LinuxWebTool.slnx -c Release --nologo -v q`
Expected: 0 error。

Run: `dotnet test tests/LinuxWebTool.IntegrationTests/LinuxWebTool.IntegrationTests.csproj -c Release --no-build --filter Category!=External`
Expected: 既有集成测试全绿（证明旧路径未回归）。

- [ ] **Step 5: 提交**

```bash
git add src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs \
        src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs \
        src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs
git commit -m "feat(plugins): route subpath proxy through YARP http forwarder"
```

---

## Task 5: 端到端验收（HTTP / WS / Set-Cookie / 流式 / 状态码）

**Files:**
- Create: `tests/LinuxWebTool.IntegrationTests/Support/FakeSubpathUpstream.cs`
- Create: `tests/LinuxWebTool.IntegrationTests/PluginSubpathProxyTests.cs`

**Interfaces:**
- Consumes: Task 1–4 全部

- [ ] **Step 1: 写假上游**

`FakeSubpathUpstream` 用 `WebApplication.CreateBuilder` + `UseKestrel(0)` 起一个进程内服务，暴露：

| 路径 | 行为 |
| :--- | :--- |
| `GET /` | 200，`Content-Type: text/html`，body 含 `<base href="./">` |
| `GET /api/echo` | 200，JSON `{ "path": <收到路径>, "host": <收到 Host> }` |
| `GET /api/status/418` | 418 |
| `GET /api/sse` | `text/event-stream`，先写 `data: 1\n\n` 然后保持 3 秒 |
| `GET /login` | 303，`Location: /app`，`Set-Cookie: sid=v1.abc; Path=/; HttpOnly; SameSite=Strict` |
| `WS /ws` | 接受后回显收到的文本帧 |

暴露 `string BaseUrl`、`int Port`、`Task DisposeAsync()`。

- [ ] **Step 2: 写端到端测试**

```csharp
public class PluginSubpathProxyTests : IClassFixture<PluginSubpathProxyFixture>
{
    [Fact]
    public async Task Http_IsForwarded_WithStrippedPrefix()
    {
        var body = await _client.GetStringAsync("/plugins/probe/api/echo");
        using var doc = JsonDocument.Parse(body);
        Assert.Equal("/api/echo", doc.RootElement.GetProperty("path").GetString());
    }

    [Fact]
    public async Task UpstreamStatusCodes_PassThrough()
    {
        var res = await _client.GetAsync("/plugins/probe/api/status/418");
        Assert.Equal(System.Net.HttpStatusCode.ImATeapot, res.StatusCode);
    }

    [Fact]
    public async Task UnreachableUpstream_Returns502_NotUpstreamStatus()
    {
        // 端口指向一个已关闭的端口：连接失败必须是 502，而不是被当成 200 或被吞掉
        var res = await _deadClient.GetAsync("/plugins/dead/api/echo");
        Assert.Equal(System.Net.HttpStatusCode.BadGateway, res.StatusCode);
    }

    [Fact]
    public async Task SetCookiePath_IsRewritten_AndOtherAttributesPreserved()
    {
        var res = await _client.GetAsync("/plugins/probe/login");
        var raw = res.Headers.GetValues("Set-Cookie").Single();
        Assert.Contains("Path=/plugins/probe/", raw);
        Assert.Contains("HttpOnly", raw);
        Assert.Contains("SameSite=Strict", raw);
        Assert.Contains("sid=v1.abc", raw);
    }

    [Fact]
    public async Task Location_IsPrefixed()
    {
        var res = await _client.GetAsync("/plugins/probe/login");
        Assert.Equal("/plugins/probe/app", res.Headers.Location!.OriginalString);
    }

    [Fact]
    public async Task WebSocket_EchoesThroughProxy()
    {
        var ws = await _wsClient.ConnectAsync(new Uri(_baseWs + "/plugins/probe/ws"), CancellationToken.None);
        await ws.SendAsync(Encoding.UTF8.GetBytes("ping"), WebSocketMessageType.Text, true, CancellationToken.None);
        var buffer = new byte[16];
        var result = await ws.ReceiveAsync(buffer, CancellationToken.None);
        Assert.Equal("ping", Encoding.UTF8.GetString(buffer, 0, result.Count));
    }

    [Fact]
    public async Task Sse_IsNotBuffered()
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "/plugins/probe/api/sse");
        using var res = await _client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
        Assert.Equal("text/event-stream", res.Content.Headers.ContentType!.MediaType);
        var stream = await res.Content.ReadAsStreamAsync();
        var buffer = new byte[16];
        var read = await stream.ReadAsync(buffer);
        Assert.True(read > 0, "首块数据必须在响应结束前到达（未被缓冲）");
    }
}
```

夹具 `PluginSubpathProxyFixture`：启动 `FakeSubpathUpstream`，并另起一个「死上游」端口（`probe` 的端口占位后立即释放）用于 502 用例。在 `TestServerFixture` 的数据目录写入两个插件的 `plugin.json`：
- `probe`：`transport.mode = "subpath_proxy"`、`target.stripPrefix = true`、`rewrite.cookiePath/location = true`，指向假上游端口；
- `dead`：同上配置，指向已关闭端口。

并让测试用 `IPluginManager` 替身对这两个 id 报告 `State = Running` 与对应 `AllocatedPort`，避免依赖真实进程启动。

- [ ] **Step 3: 运行测试确认通过**

Run: `dotnet test tests/LinuxWebTool.IntegrationTests/LinuxWebTool.IntegrationTests.csproj -c Release --filter FullyQualifiedName~PluginSubpathProxyTests`
Expected: 7 passed。

- [ ] **Step 4: 提交**

```bash
git add tests/LinuxWebTool.IntegrationTests/Support/FakeSubpathUpstream.cs \
        tests/LinuxWebTool.IntegrationTests/PluginSubpathProxyTests.cs
git commit -m "test(plugins): end-to-end coverage for subpath proxy http/ws/cookie/stream"
```

---

## Task 6: 文档与门禁

**Files:**
- Modify: `docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md`
- Modify: `docs/dsh-harness-plugin-and-ingress-capability-gap-diagnosis-and-architecture-plan.md`（§0 状态行）

- [ ] **Step 1: 更新 ingress 分册**

在 03 分册新增一节「子路径反代（subpath_proxy）」，包含：适用条件、manifest 示例、`upstreamHost` 判定表、五条 public-deployments 契约对应关系、与 `http_reverse_proxy` 的差异。

- [ ] **Step 2: 更新方案文档状态**

把 §0 表的「彻底方案」行状态改为「已实施（P0）」，并在文末追加实施记录（日期、提交范围、验收结果）。

- [ ] **Step 3: 跑完整门禁**

Run: `powershell -ExecutionPolicy Bypass -File scripts/verify-fast.ps1`
Expected: 全部通过；若失败，按项目规则报告失败项与原因，不擅自放宽断言。

- [ ] **Step 4: 提交**

```bash
git add docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md \
        docs/dsh-harness-plugin-and-ingress-capability-gap-diagnosis-and-architecture-plan.md
git commit -m "docs(plugins): document subpath proxy transport"
```

---

## 自检结论

- **Spec 覆盖**：G1（Task 2 CookiePath）、G2（Task 1 + 2 UpstreamHost）、G3（Task 4 + 5 WS）、G4（明确不做，`BodyRootRelative` 仅占位且默认关闭）。
- **类型一致**：`PluginProxyPolicy` 在 Task 2 定义、Task 3 产出、Task 4 消费，字段名一致。
- **Review Focus 对应**：5 条分别由 Task 5 的 `WebSocket_EchoesThroughProxy`、`SetCookiePath_IsRewritten_AndOtherAttributesPreserved`、`UpstreamStatusCodes_PassThrough` + `UnreachableUpstream_Returns502_NotUpstreamStatus`、Task 2 内部头断言、`Sse_IsNotBuffered` 覆盖。
- **比例**：6 个任务，无转录式代码块。
