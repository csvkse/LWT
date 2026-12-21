using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Contracts.Shared.Support;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace LinuxWebTool.WebHost.Features.Plugins.Routes;

public partial class PluginsController
{
    [HttpGet("Preferences")]
    public async Task<IResult> GetPreferences([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore)
    {
        var bundle = await prefStore.GetBundleAsync();
        return Ok(bundle);
    }

    [HttpPut("Preferences/Ui")]
    public async Task<IResult> SetUiPreference([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, [FromBody] WorkspaceUiPrefUpdateRequest request)
    {
        var key = request.Key?.Trim() ?? "";
        if (string.IsNullOrWhiteSpace(key)
            || (!key.StartsWith("plugins.", StringComparison.OrdinalIgnoreCase)
                && !key.StartsWith("ui.", StringComparison.OrdinalIgnoreCase)))
        {
            return BadRequest(new MessageResponse("非法的 UI 偏好键"));
        }
        if (key.Length > 128 || (request.Value?.Length ?? 0) > 16384)
        {
            return BadRequest(new MessageResponse("UI 偏好参数过长"));
        }

        await prefStore.SetUiPrefAsync(key, request.Value ?? "");
        return Ok(new MessageResponse("已保存界面偏好"));
    }

    [HttpPut("{id}/Preference")]
    public async Task<IResult> UpdatePluginPreference([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string id, [FromBody] PluginUserPrefUpdateRequest request)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        var updated = await prefStore.UpsertPluginPrefAsync(id, request);
        if (request.IsArchived == true)
        {
            // 归档联动：统一状态机仲裁后关闭内存态自启并立即停止运行中实例（未运行安全幂等）。
            var cancelToken = HttpContext?.RequestAborted ?? CancellationToken.None;
            var lifecycle = await ((LinuxWebTool.Infrastructure.Features.Plugins.PluginManager)pluginManager).EvaluateLifecycleActionAsync(
                id,
                LinuxWebTool.Infrastructure.Features.Plugins.PluginLifecycleAction.Archive,
                cancelToken);
            if (!lifecycle.Allowed)
            {
                return StatusCode(StatusCodes.Status409Conflict, new MessageResponse(lifecycle.Message ?? "插件当前状态不允许归档"));
            }
            await pluginManager.SetAutoStartAsync(id, false, cancelToken);
            await pluginManager.StopAsync(id, isManual: true, cancelToken);
        }

        return Ok(updated);
    }

    [HttpGet("{id}/WorkbenchPreference")]
    public async Task<IResult> GetWorkbenchPreference(
        [FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore,
        string id)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        var configJson = await prefStore.GetWorkbenchPrefAsync(id);
        return Ok(new WorkbenchPreferenceDto { PluginId = id, ConfigJson = configJson ?? "" });
    }

    [HttpPut("{id}/WorkbenchPreference")]
    public async Task<IResult> SaveWorkbenchPreference(
        [FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore,
        string id,
        [FromBody] WorkbenchPreferenceUpdateRequest request)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        var raw = (request?.ConfigJson ?? "").Trim();
        if (raw.Length > 65536)
        {
            return BadRequest(new MessageResponse("工作台偏好数据过大"));
        }
        if (raw.Length > 0)
        {
            try
            {
                using var _ = JsonDocument.Parse(raw);
            }
            catch (JsonException)
            {
                return BadRequest(new MessageResponse("工作台偏好数据不是有效 JSON"));
            }
        }

        await prefStore.SetWorkbenchPrefAsync(id, raw);
        return Ok(new WorkbenchPreferenceDto { PluginId = id, ConfigJson = raw });
    }

    [HttpPost("{id}/TrackUsage")]
    public async Task<IResult> TrackUsage([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string id)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return BadRequest(new MessageResponse("非法插件 ID"));
        }

        await prefStore.TrackUsageAsync(id);
        return Ok(new MessageResponse("ok"));
    }

    [HttpPost("Groups")]
    public async Task<IResult> CreateGroup([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, [FromBody] PluginGroupUpsertRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Name))
        {
            return BadRequest(new MessageResponse("分组名称不能为空"));
        }

        var created = await prefStore.CreateGroupAsync(request);
        return Ok(created);
    }

    [HttpPut("Groups/{groupId}")]
    public async Task<IResult> UpdateGroup([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string groupId, [FromBody] PluginGroupUpsertRequest request)
    {
        if (string.IsNullOrWhiteSpace(groupId))
        {
            return BadRequest(new MessageResponse("分组 ID 不能为空"));
        }

        var updated = await prefStore.UpdateGroupAsync(groupId, request);
        return updated != null ? Ok(updated) : NotFound(new MessageResponse("未找到指定分组"));
    }

    [HttpDelete("Groups/{groupId}")]
    public async Task<IResult> DeleteGroup([FromServices] LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore prefStore, string groupId)
    {
        if (string.IsNullOrWhiteSpace(groupId))
        {
            return BadRequest(new MessageResponse("分组 ID 不能为空"));
        }

        var deleted = await prefStore.DeleteGroupAsync(groupId);
        return deleted ? Ok(new MessageResponse("分组已删除")) : NotFound(new MessageResponse("未找到指定分组"));
    }
}
