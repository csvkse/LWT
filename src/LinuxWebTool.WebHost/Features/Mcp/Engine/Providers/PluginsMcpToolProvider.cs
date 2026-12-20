using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;

/// <summary>
/// 统一插件平台 (Plugin Platform) MCP 工具提供者
/// </summary>
public sealed partial class PluginsMcpToolProvider(
    IPluginManager pluginManager,
    IHttpClientFactory httpClientFactory,
    IOperationLogger operationLogger,
    ISecretScrubber? secretScrubber = null) : IMcpToolProvider
{
    private string Scrub(string? text) => secretScrubber is null ? (text ?? string.Empty) : secretScrubber.Scrub(text);
    public string ModuleName => "plugins";

    public bool IsPermitted(ApiKeyEntity? callerKey) => callerKey == null || callerKey.AllowPlugins;

    public IReadOnlyList<McpToolDefinition> GetTools(ApiKeyEntity? callerKey)
    {
        return
        [
            new McpToolDefinition("plugins_list", "列出所有插件（常驻微服务与轻量脚本扩展）的状态、端口、指标与启用状态", EmptyObjectSchema),
            new McpToolDefinition("plugin_control", "启动、停止或重启指定的常驻插件微服务", PluginControlSchema),
            new McpToolDefinition("plugin_invoke", "向指定的 HTTP 插件微服务发起内部调用并返回响应结果", PluginInvokeSchema),
            new McpToolDefinition("plugin_action", "执行指定插件的自定义动作钩子（支持参数传递）", PluginActionSchema),
            new McpToolDefinition("plugin_get_logs", "获取指定插件进程最新的标准输出与异常错误日志", PluginGetLogsSchema),
            new McpToolDefinition("plugin_set_enabled", "启用或禁用指定插件（禁用时终止进程、关闭网关并暂停自愈）", PluginSetEnabledSchema),
            new McpToolDefinition("plugin_get_code", "查询插件的代码文件内容与文件目录列表", PluginGetCodeSchema),
            new McpToolDefinition("plugin_edit_code", "在线编辑插件代码/配置文件（自动备份快照）", PluginEditCodeSchema),
            new McpToolDefinition("plugin_debug_run", "瞬态沙箱调试执行插件动作，捕获实时标准输出、标准错误与耗时", PluginDebugRunSchema),
            new McpToolDefinition("notify_send", "通过 notify-center 插件发送统一通知（写入收件箱并扇出到 PushPlus/HTTP/MQTT 等渠道）", NotifySendSchema),
            new McpToolDefinition("notify_inbox_list", "拉取 notify-center 收件箱通知列表（支持游标分页与未读过滤）", NotifyInboxListSchema),
            new McpToolDefinition("notify_inbox_ack", "将 notify-center 收件箱中的通知标记为已读/未读/归档", NotifyInboxAckSchema),
            new McpToolDefinition("notify_channel_test", "测试 notify-center 中指定通知渠道的连通性", NotifyChannelTestSchema),
            new McpToolDefinition("notify_e2ee_devices", "查询 notify-center 已登记的端对端加密设备 P-256 公钥目录（不含私钥，供加密通知推送使用）", NotifyE2eeDevicesSchema),
            new McpToolDefinition("remote_build_list_projects", "列出 remote-build 插件中配置的远程构建项目预设", EmptyObjectSchema),
            new McpToolDefinition("remote_build_list_hosts", "列出 remote-build 插件中配置的远端构建主机（脱敏）", EmptyObjectSchema),
            new McpToolDefinition("remote_build_probe_host", "探测指定远端构建主机的连通性、OS/架构、磁盘余量与 Docker/SDK 就绪状态", RemoteBuildHostSchema),
            new McpToolDefinition("remote_build_gc", "清理（或 dry_run 预览）远端构建主机的过期历史任务与 BuildKit 缓存，自动跳过 pinned 任务", RemoteBuildGcSchema),
            new McpToolDefinition("remote_build_plan", "对指定远程构建项目执行 Dry-Run 源码同步预览、.dockerignore 对齐检查与敏感文件拦截检查", RemoteBuildProjectSchema),
            new McpToolDefinition("remote_build_start", "启动指定项目的远程构建任务（支持 idempotency_key 幂等与 wait_seconds 长轮询等待返回精简 digest）", RemoteBuildStartSchema),
            new McpToolDefinition("remote_build_status", "查询远程构建任务状态（默认返回 token 精简的 digest 含 nextActionHint；compact=false 返回完整记录）", RemoteBuildStatusSchema),
            new McpToolDefinition("remote_build_logs", "按游标获取远程构建任务增量日志事件（支持 after_seq / limit / errors_only）", RemoteBuildLogsSchema),
            new McpToolDefinition("remote_build_cancel", "取消正在进行的远程构建任务并优雅终止远端整个进程组", RemoteBuildJobSchema),
            new McpToolDefinition("remote_build_pin", "锁定或解锁指定构建任务产物（pinned=true 时免于远端 GC 清理）", RemoteBuildPinSchema),
            new McpToolDefinition("remote_build_exec_artifact", "在已成功 (Succeeded) 构建任务的产物上下文中执行一次透传命令（高危命令需 confirm_token，带审计与幂等）", RemoteBuildExecArtifactSchema),
            new McpToolDefinition("remote_build_debug_start", "在已成功构建任务上启动仅监听远端 127.0.0.1 的长驻远程调试会话（返回 wsPath 与 lwt-rb debug-forward 命令）", RemoteBuildDebugStartSchema),
            new McpToolDefinition("remote_build_debug_stop", "停止远程调试会话并回收远端调试进程组", RemoteBuildDebugStopSchema)
        ];
    }

    public async ValueTask<McpToolExecutionResult?> TryExecuteAsync(
        string toolName,
        JsonElement? arguments,
        McpRequestContext context)
    {
        var args = arguments ?? default;

        switch (toolName)
        {
            case "plugins_list":
                return await HandlePluginsListAsync();

            case "plugin_control":
                return await HandlePluginControlAsync(args, context);

            case "plugin_invoke":
                return await HandlePluginInvokeAsync(args, context);

            case "plugin_action":
                return await HandlePluginActionAsync(args, context);

            case "plugin_get_logs":
                return await HandlePluginGetLogsAsync(args);

            case "plugin_set_enabled":
                return await HandlePluginSetEnabledAsync(args, context);

            case "plugin_get_code":
                return await HandlePluginGetCodeAsync(args);

            case "plugin_edit_code":
                return await HandlePluginEditCodeAsync(args, context);

            case "plugin_debug_run":
                return await HandlePluginDebugRunAsync(args);

            case "notify_send":
                return await HandleNotifySendAsync(args, context);

            case "notify_inbox_list":
                return await HandleNotifyInboxListAsync(args);

            case "notify_inbox_ack":
                return await HandleNotifyInboxAckAsync(args, context);

            case "notify_channel_test":
                return await HandleNotifyChannelTestAsync(args);

            case "notify_e2ee_devices":
                return await HandleNotifyE2eeDevicesAsync(args);

            case "remote_build_list_projects":
                return await HandleRemoteBuildListProjectsAsync();

            case "remote_build_list_hosts":
                return await HandleRemoteBuildListHostsAsync();

            case "remote_build_probe_host":
                return await HandleRemoteBuildProbeHostAsync(args);

            case "remote_build_gc":
                return await HandleRemoteBuildGcAsync(args);

            case "remote_build_plan":
                return await HandleRemoteBuildPlanAsync(args);

            case "remote_build_start":
                return await HandleRemoteBuildStartAsync(args);

            case "remote_build_status":
                return await HandleRemoteBuildStatusAsync(args);

            case "remote_build_logs":
                return await HandleRemoteBuildLogsAsync(args);

            case "remote_build_cancel":
                return await HandleRemoteBuildCancelAsync(args);

            case "remote_build_pin":
                return await HandleRemoteBuildPinAsync(args);

            case "remote_build_exec_artifact":
                return await HandleRemoteBuildExecArtifactAsync(args);

            case "remote_build_debug_start":
                return await HandleRemoteBuildDebugStartAsync(args);

            case "remote_build_debug_stop":
                return await HandleRemoteBuildDebugStopAsync(args);

            default:
                return null;
        }
    }

    private async Task<McpToolExecutionResult> HandlePluginsListAsync()
    {
        var list = await pluginManager.GetAllAsync();
        var sb = new StringBuilder();
        sb.AppendLine($"=== 插件列表 ({list.Count} 个) ===");
        foreach (var p in list)
        {
            var flag = p.Manifest.IsEnabled ? "已启用" : "已禁用";
            var portStr = p.AllocatedPort.HasValue ? $", 端口: {p.AllocatedPort.Value}" : "";
            sb.AppendLine($"- [{p.Manifest.Id}] {p.Manifest.Name} (v{p.Manifest.Version}) - 规格: {p.Manifest.Profile}, 状态: {p.State}{portStr} ({flag})");
            if (!string.IsNullOrEmpty(p.StatusMessage)) sb.AppendLine($"  提示: {p.StatusMessage}");
        }
        return McpToolExecutionResult.Success(sb.ToString().TrimEnd());
    }

    private async Task<McpToolExecutionResult> HandlePluginControlAsync(JsonElement args, McpRequestContext context)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");
        if (!args.TryGetProperty("action", out var aProp) || string.IsNullOrWhiteSpace(aProp.GetString()))
            return McpToolExecutionResult.Error("缺少 action 参数");

        var pluginId = pProp.GetString()!.Trim();
        var action = aProp.GetString()!.Trim().ToLowerInvariant();

        bool success;
        string? errorMsg = null;
        switch (action)
        {
            case "start":
                (success, errorMsg) = await pluginManager.StartWithResultAsync(pluginId);
                break;
            case "stop":
                success = await pluginManager.StopAsync(pluginId);
                break;
            case "restart":
                success = await pluginManager.RestartAsync(pluginId);
                break;
            default:
                return McpToolExecutionResult.Error($"未知控制动作: {action} (仅支持 start, stop, restart)");
        }

        await operationLogger.LogAsync(
            "MCP 插件控制", "插件中心", pluginId,
            $"动作: {action}, 成功: {success}",
            success: success, clientIp: context.ClientIp);

        return success
            ? McpToolExecutionResult.Success($"插件 '{pluginId}' 执行 {action} 成功")
            : McpToolExecutionResult.Error($"插件 '{pluginId}' 执行 {action} 失败: {errorMsg ?? "请检查日志"}");
    }

    private async Task<McpToolExecutionResult> HandlePluginInvokeAsync(JsonElement args, McpRequestContext context)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");

        var pluginId = pProp.GetString()!.Trim();
        var plugin = await pluginManager.GetByIdAsync(pluginId);
        if (plugin == null) return McpToolExecutionResult.Error($"未找到插件: {pluginId}");
        if (plugin.State != PluginState.Running || !plugin.AllocatedPort.HasValue)
            return McpToolExecutionResult.Error($"插件 '{pluginId}' 当前未处于运行状态或未分配端口 (当前状态: {plugin.State})");

        var subPath = args.TryGetProperty("path", out var pathProp) ? pathProp.GetString()?.TrimStart('/') ?? "" : "";
        var method = args.TryGetProperty("method", out var mProp) ? mProp.GetString()?.ToUpperInvariant() ?? "GET" : "GET";
        var body = args.TryGetProperty("body", out var bProp) ? bProp.GetString() : null;

        var client = httpClientFactory.CreateClient();
        var uri = $"http://127.0.0.1:{plugin.AllocatedPort.Value}/{subPath}";
        using var req = new HttpRequestMessage(new HttpMethod(method), uri);

        if (!string.IsNullOrWhiteSpace(body) && (method is "POST" or "PUT" or "PATCH"))
        {
            req.Content = new StringContent(body, Encoding.UTF8, "application/json");
        }

        try
        {
            var resp = await client.SendAsync(req);
            var content = Scrub(await resp.Content.ReadAsStringAsync());
            return McpToolExecutionResult.Success($"[HTTP {(int)resp.StatusCode} {resp.StatusCode}]\n{content}");
        }
        catch (Exception ex)
        {
            return McpToolExecutionResult.Error($"调用插件端点失败: {Scrub(ex.Message)}");
        }
    }

    private async Task<McpToolExecutionResult> HandlePluginActionAsync(JsonElement args, McpRequestContext context)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");
        if (!args.TryGetProperty("action", out var aProp) || string.IsNullOrWhiteSpace(aProp.GetString()))
            return McpToolExecutionResult.Error("缺少 action 参数");

        var pluginId = pProp.GetString()!.Trim();
        var action = aProp.GetString()!.Trim();
        var param = args.TryGetProperty("param", out var parProp) ? parProp.GetString() : null;

        var res = await pluginManager.ExecuteActionAsync(new PluginActionRequest
        {
            PluginId = pluginId,
            Action = action,
            Param = param
        });

        await operationLogger.LogAsync(
            "MCP 插件动作", "插件中心", pluginId,
            $"动作: {action}, 状态: {res.Status}",
            success: res.Status == "succeeded", clientIp: context.ClientIp);

        return res.Status == "succeeded"
            ? McpToolExecutionResult.Success(Scrub(res.Message ?? "执行成功"))
            : McpToolExecutionResult.Error(Scrub(res.Error ?? res.Message ?? "执行失败"));
    }

    private async Task<McpToolExecutionResult> HandlePluginGetLogsAsync(JsonElement args)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");

        var pluginId = pProp.GetString()!.Trim();
        var limit = args.TryGetProperty("limit", out var lProp) && lProp.TryGetInt32(out var parsed) ? parsed : 200;

        var lines = await pluginManager.GetLogsAsync(pluginId, limit);
        if (lines.Count == 0) return McpToolExecutionResult.Success($"插件 [{pluginId}] 暂无日志输出。");

        var sb = new StringBuilder();
        sb.AppendLine($"=== 插件 [{pluginId}] 最近 {lines.Count} 行日志 ===");
        foreach (var l in lines) sb.AppendLine(Scrub(l));
        return McpToolExecutionResult.Success(sb.ToString().TrimEnd());
    }

    private async Task<McpToolExecutionResult> HandlePluginSetEnabledAsync(JsonElement args, McpRequestContext context)
    {
        if (!args.TryGetProperty("plugin_id", out var pProp) || string.IsNullOrWhiteSpace(pProp.GetString()))
            return McpToolExecutionResult.Error("缺少 plugin_id 参数");
        if (!args.TryGetProperty("enabled", out var enProp))
            return McpToolExecutionResult.Error("缺少 enabled 参数");

        var pluginId = pProp.GetString()!.Trim();
        var enabled = enProp.GetBoolean();

        var success = await pluginManager.SetEnabledAsync(pluginId, enabled);
        await operationLogger.LogAsync(
            "MCP 插件启用状态控制", "插件中心", pluginId,
            $"Enabled: {enabled}, 成功: {success}",
            success: success, clientIp: context.ClientIp);

        return success
            ? McpToolExecutionResult.Success($"插件 '{pluginId}' 已成功{(enabled ? "启用" : "禁用")}")
            : McpToolExecutionResult.Error($"设置插件 '{pluginId}' 状态失败");
    }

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
