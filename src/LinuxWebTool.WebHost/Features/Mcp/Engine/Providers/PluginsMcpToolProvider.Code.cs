using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;

public sealed partial class PluginsMcpToolProvider
{
    private async Task<McpToolExecutionResult> HandlePluginGetCodeAsync(JsonElement args)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");

        var pluginId = pProp.GetString()!.Trim();
        var file = args.TryGetProperty("file", out var fProp) ? fProp.GetString() : null;

        try
        {
            var codeDto = await pluginManager.GetCodeAsync(pluginId, file);
            var sb = new StringBuilder();
            sb.AppendLine($"=== 插件 [{pluginId}] 文件: {codeDto.FilePath} ===");
            sb.AppendLine($"可选文件: {string.Join(", ", codeDto.FileTree)}");
            if (codeDto.HasBackup) sb.AppendLine($"具备历史备忘录快照: {codeDto.BackupTimestamp}");
            sb.AppendLine("--- 文件内容 ---");
            sb.AppendLine(codeDto.Content);
            return McpToolExecutionResult.Success(sb.ToString().TrimEnd());
        }
        catch (Exception ex)
        {
            return McpToolExecutionResult.Error($"获取插件 [{pluginId}] 代码失败: {ex.Message}");
        }
    }

    private async Task<McpToolExecutionResult> HandlePluginEditCodeAsync(JsonElement args, McpRequestContext context)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");
        if (!args.TryGetProperty("content", out var cProp))
            return McpToolExecutionResult.Error("缺少 content 参数");

        var pluginId = pProp.GetString()!.Trim();
        var file = args.TryGetProperty("file", out var fProp) ? fProp.GetString() : null;
        var content = cProp.GetString() ?? "";

        try
        {
            var targetFile = file;
            if (string.IsNullOrWhiteSpace(targetFile))
            {
                var cur = await pluginManager.GetCodeAsync(pluginId);
                targetFile = cur.FilePath;
            }

            var success = await pluginManager.SaveCodeAsync(pluginId, new PluginCodeSaveRequest
            {
                FilePath = targetFile,
                Content = content,
                CreateBackup = true
            });

            await operationLogger.LogAsync(
                "MCP 在线代码编辑", "插件中心", pluginId,
                $"文件: {targetFile}, 成功: {success}",
                success: success, clientIp: context.ClientIp);

            return success
                ? McpToolExecutionResult.Success($"插件 [{pluginId}] 文件 {targetFile} 保存成功")
                : McpToolExecutionResult.Error($"插件 [{pluginId}] 文件保存失败");
        }
        catch (Exception ex)
        {
            return McpToolExecutionResult.Error($"编辑插件 [{pluginId}] 代码异常: {ex.Message}");
        }
    }

    private async Task<McpToolExecutionResult> HandlePluginDebugRunAsync(JsonElement args)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");

        var pluginId = pProp.GetString()!.Trim();
        var action = args.TryGetProperty("action", out var aProp) ? aProp.GetString() : null;
        var param = args.TryGetProperty("param", out var parProp) ? parProp.GetString() : null;

        var res = await pluginManager.DebugRunAsync(pluginId, new PluginDebugRunRequest
        {
            Action = action,
            Param = param
        });

        var sb = new StringBuilder();
        sb.AppendLine($"=== 插件 [{pluginId}] 调试运行结果 ===");
        sb.AppendLine($"成功: {res.Success}, 退出码: {res.ExitCode}, 耗时: {res.ElapsedMs:F2}ms");
        if (!string.IsNullOrEmpty(res.Output))
        {
            sb.AppendLine("--- 标准输出 ---");
            sb.AppendLine(res.Output);
        }
        if (!string.IsNullOrEmpty(res.Error))
        {
            sb.AppendLine("--- 标准错误 ---");
            sb.AppendLine(res.Error);
        }

        return McpToolExecutionResult.Success(sb.ToString().TrimEnd());
    }
}
