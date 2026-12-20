using System.Collections.Frozen;
using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class ApiKeyPermissionMatrixTests
{
    private static FrozenSet<string> Scopes(params string[] items) =>
        items.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    [Theory]
    [InlineData(ApiScopes.ApiAccess, "api", true)]
    [InlineData(ApiScopes.ApiAccess, "API", true)]
    [InlineData(ApiScopes.ApiAccess, "mcp", false)]
    [InlineData(ApiScopes.McpInvoke, "mcp", true)]
    [InlineData(ApiScopes.McpInvoke, "unknown", false)]
    public void CanAccessChannel_EvaluatesAccurately(string grantedScope, string channel, bool expected)
    {
        var result = ApiKeyPermissionMatrix.CanAccessChannel(Scopes(grantedScope), channel);
        Assert.Equal(expected, result);
    }

    [Theory]
    [InlineData("terminal", ApiScopes.TerminalExec, true)]
    [InlineData("Terminal", ApiScopes.FilesAccess, false)]
    [InlineData("schedules", ApiScopes.SchedulesManage, true)]
    [InlineData("schedule", ApiScopes.SchedulesManage, true)]
    [InlineData("files", ApiScopes.FilesAccess, true)]
    [InlineData("file", ApiScopes.FilesAccess, true)]
    [InlineData("transcode", ApiScopes.TranscodeManage, true)]
    [InlineData("gateway", ApiScopes.GatewayManage, true)]
    [InlineData("services", ApiScopes.ServicesManage, true)]
    [InlineData("plugins", ApiScopes.PluginsAccess, true)]
    [InlineData("audit", ApiScopes.AuditRead, true)]
    [InlineData("unsupported_module", ApiScopes.ApiAccess, false)]
    public void CanExecuteModule_EvaluatesAccurately(string module, string grantedScope, bool expected)
    {
        var result = ApiKeyPermissionMatrix.CanExecuteModule(Scopes(grantedScope), module);
        Assert.Equal(expected, result);
    }

    [Theory]
    [InlineData(false, null, "host-1", false)]
    [InlineData(true, null, "host-1", true)]
    [InlineData(true, "*", "host-1", true)]
    [InlineData(true, "host-1,host-2", "host-1", true)]
    [InlineData(true, "host-1,host-2", "host-2", true)]
    [InlineData(true, "host-1,host-2", "HOST-2", true)]
    [InlineData(true, "host-1,host-2", "host-3", false)]
    [InlineData(true, "[\"host-1\", \"host-2\"]", "host-1", true)]
    [InlineData(true, "[\"host-1\", \"host-2\"]", "host-3", false)]
    public void CanAccessRemoteHost_EvaluatesCustomServerScopeAccurately(
        bool allowRemote, string? allowedHostIds, string targetHostId, bool expected)
    {
        var result = ApiKeyPermissionMatrix.CanAccessRemoteHost(allowRemote, allowedHostIds, targetHostId);
        Assert.Equal(expected, result);
    }

    [Theory]
    // Fail-Closed：null / 空串 / [] / 非法 JSON 一律拒绝；仅显式 ["*"] 才允许全量工具
    [InlineData(null, "command_run", false)]
    [InlineData("", "command_run", false)]
    [InlineData("   ", "command_run", false)]
    [InlineData("[]", "command_run", false)]
    [InlineData("command_run,workflow_run", "command_run", false)] // 非 JSON 字符串必须 Fail-Closed
    [InlineData("[\"*\"]", "command_run", true)]
    [InlineData("[\"command_run\", \"workflow_run\"]", "command_run", true)]
    [InlineData("[\"command_run\", \"workflow_run\"]", "WORKFLOW_RUN", true)]
    [InlineData("[\"command_run\", \"workflow_run\"]", "schedule_create", false)]
    public void IsToolAllowed_FailClosedJsonArray_EvaluatesAccurately(string? allowedTools, string toolName, bool expected)
    {
        var result = ApiKeyPermissionMatrix.IsToolAllowed(allowedTools, toolName);
        Assert.Equal(expected, result);
    }

    [Theory]
    [InlineData(ApiScopes.FilesAccess, "[\"command_run\"]", "command_run", "commands", false)]
    [InlineData(ApiScopes.TerminalExec, "[\"command_run\"]", "command_run", "commands", true)]
    [InlineData(ApiScopes.TerminalExec, "[\"command_list\"]", "command_delete", "commands", false)]
    [InlineData(ApiScopes.TerminalExec, "[\"*\"]", "command_delete", "commands", true)]
    [InlineData(ApiScopes.TerminalExec, "[]", "command_run", "commands", false)]
    [InlineData(ApiScopes.TerminalExec, null, "command_run", "commands", false)]
    public void IsToolPermitted_EvaluatesTwoLevelFailClosedSecurityMatrix(
        string grantedScope, string? allowedTools, string toolName, string moduleName, bool expected)
    {
        var result = ApiKeyPermissionMatrix.IsToolPermitted(
            Scopes(grantedScope), allowedTools, toolName, moduleName);
        Assert.Equal(expected, result);
    }

    [Fact]
    public void ParseAllowedToolsStrict_CorrectlyParsesJsonArrayAndRejectsLegacyStrings()
    {
        var (allowAllWildcard, _) = ApiKeyPermissionMatrix.ParseAllowedToolsStrict("[\"*\"]");
        Assert.True(allowAllWildcard);

        var (allowAllExplicit, set) = ApiKeyPermissionMatrix.ParseAllowedToolsStrict(
            "[\"remote_execute_command\", \"file_list_directory\", \"schedule_list\"]");
        Assert.False(allowAllExplicit);
        Assert.Contains("remote_execute_command", (IReadOnlySet<string>)set);
        Assert.Contains("file_list_directory", (IReadOnlySet<string>)set);
        Assert.Contains("schedule_list", (IReadOnlySet<string>)set);

        var (allowAllEmpty, emptySet) = ApiKeyPermissionMatrix.ParseAllowedToolsStrict("[]");
        Assert.False(allowAllEmpty);
        Assert.Empty(emptySet);

        var (allowAllLegacy, legacySet) = ApiKeyPermissionMatrix.ParseAllowedToolsStrict("command_run,file_read");
        Assert.False(allowAllLegacy);
        Assert.Empty(legacySet);
    }

    [Theory]
    [InlineData("/plugins/remote-build/*", "/plugins/remote-build/api/status", true)]
    [InlineData("/plugins/remote-build/*", "/plugins/remote-build/../net-doctor/api/ping", false)]
    [InlineData("/plugins/remote-build/*", "/plugins/remote-build/%2e%2e/net-doctor/api/ping", false)]
    [InlineData("/plugins/remote-build/*", "/plugins/remote-build/%252e%252e/net-doctor/api/ping", false)]
    [InlineData("/plugins/remote-build/*", "/plugins/remote-build2/api/status", false)]
    [InlineData("/plugins/remote-build/*", "/plugins/remote-build\\..\\other", false)]
    public void IsPathPermitted_BlocksTraversalAndPrefixBypass(string allowedPaths, string requestPath, bool expected)
    {
        Assert.Equal(expected, ApiKeyPermissionMatrix.IsPathPermitted(allowedPaths, requestPath));
    }

    [Theory]
    [InlineData(true, null, "cmd-1", true)]
    [InlineData(true, "", "cmd-1", true)]
    [InlineData(true, "*", "cmd-1", true)]
    [InlineData(false, "*", "cmd-1", false)]
    [InlineData(true, "[\"cmd-1\", \"cmd-2\"]", "cmd-1", true)]
    [InlineData(true, "[\"cmd-1\", \"cmd-2\"]", "cmd-2", true)]
    [InlineData(true, "[\"cmd-1\", \"cmd-2\"]", "cmd-3", false)]
    [InlineData(true, "cmd-1, cmd-2", "cmd-1", true)]
    [InlineData(true, "cmd-1, cmd-2", "cmd-3", false)]
    [InlineData(false, "[\"cmd-1\"]", "cmd-1", false)]
    public void CanAccessCommand_EvaluatesAccurately(bool allowTerminal, string? allowedCommandIds, string targetCommandId, bool expected)
    {
        var result = ApiKeyPermissionMatrix.CanAccessCommand(allowTerminal, allowedCommandIds, targetCommandId);
        Assert.Equal(expected, result);
    }
}
