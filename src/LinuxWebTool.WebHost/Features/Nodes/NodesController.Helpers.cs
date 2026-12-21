using LinuxWebTool.Infrastructure.Features.Logging.Adapters;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Shared.Extensions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

public sealed partial class NodesController
{
    private bool IsApiKeyPrincipal() =>
        string.Equals(User?.FindFirst("TokenType")?.Value, "ApiKey", StringComparison.OrdinalIgnoreCase);

    private IResult ApiKeyForbidden() =>
        StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("节点运维接口仅允许管理员 JWT 访问，禁止 API Key 调用"));

    private bool IsSelfNode(ManagedNodeEntity entity) =>
        !string.IsNullOrWhiteSpace(entity.NodeId) &&
        string.Equals(entity.NodeId.Trim(), identity.NodeId, StringComparison.OrdinalIgnoreCase);

    private static string NormalizeOpAction(string? action) =>
        (action ?? string.Empty).Trim().ToLowerInvariant().Replace('_', '-');

    private static string? ResolveNodeOpRiskLevel(string action, string? mode, bool restoreDatabase)
    {
        return action switch
        {
            "rotate-token" or "restart" or "maintenance-pause" or "maintenance-resume"
                or "push-kernel" or "pull-kernel" or "upgrade-release"
                or "config-sync-merge" or "config-sync-replace-scope"
                or "config-sync-rollback" or "config-sync-runtime" => "L2",
            "config-sync-replace-full" => "L3",
            "switch-mode" => mode == "agent" ? "L3" : "L2",
            "rollback" => restoreDatabase ? "L3" : "L2",
            "delete" => "L3",
            _ => null,
        };
    }

    private static List<string> BuildNodeOpWarnings(string action, string? mode, bool restoreDatabase)
    {
        var warnings = new List<string>();
        switch (action)
        {
            case "rotate-token":
                warnings.Add("旧令牌将在 Commit 阶段立即失效，请确认主控端保持在线。");
                break;
            case "switch-mode" when mode == "agent":
                warnings.Add("切换为 agent 模式后，控制台、业务 API 与静态前端将立即对本机入口返回 404，仅保留 /_agent/* 纳管入口与回环 /health。");
                break;
            case "maintenance-pause":
                warnings.Add("挂起期间除管理面路径外的所有业务 API 与插件入口将返回 503。");
                break;
            case "rollback" when restoreDatabase:
                warnings.Add("回滚包含数据库快照恢复，可能丢失升级后的数据库写入，属于 L3 高危操作。");
                break;
            case "delete":
                warnings.Add("删除纳管记录不可恢复，且禁止删除指向当前主控节点自身的记录。");
                break;
            case "push-kernel" or "pull-kernel":
                warnings.Add("内核包推拉可能触发槽位切换或重启，请避开业务高峰期。");
                break;
            case "config-sync-replace-scope":
                warnings.Add("部分替换模式将清空并重写所选领域，写入前会自动生成可回滚快照。");
                break;
            case "config-sync-replace-full":
                warnings.Add("全量替换属于 L3 高危操作，将删除目标端在同步域中的多余配置（仍永久保留 jwt-secret.key / master.key / ManagedNodes / 日志）；写入前会自动生成快照。");
                break;
            case "config-sync-runtime":
                warnings.Add("将流式传输大体积工作台运行时（cloudcli/paseo/dsh/home）与 /root Agent 目录，可能占用较高内网带宽。");
                break;
        }
        return warnings;
    }

    private static string BuildNodeOpSummary(ManagedNodeEntity entity, string action, string? mode, bool restoreDatabase)
    {
        return action switch
        {
            "switch-mode" => $"将节点「{entity.Name}」({entity.Endpoint}) 的部署模式切换为 {mode}",
            "rotate-token" => $"对节点「{entity.Name}」({entity.Endpoint}) 执行两阶段无损代理令牌轮换",
            "maintenance-pause" => $"挂起节点「{entity.Name}」({entity.Endpoint}) 的业务处理（保留管理面）",
            "maintenance-resume" => $"恢复节点「{entity.Name}」({entity.Endpoint}) 的业务处理",
            "restart" => $"平滑重启节点「{entity.Name}」({entity.Endpoint})",
            "push-kernel" => $"将本机内核包推送至节点「{entity.Name}」({entity.Endpoint})",
            "pull-kernel" => $"从节点「{entity.Name}」({entity.Endpoint}) 拉取内核包入本机暂存槽位",
            "upgrade-release" => $"触发节点「{entity.Name}」({entity.Endpoint}) 的 ReleaseBundle 升级",
            "rollback" => restoreDatabase
                ? $"回滚节点「{entity.Name}」({entity.Endpoint}) 至上一槽位并恢复数据库快照"
                : $"回滚节点「{entity.Name}」({entity.Endpoint}) 至上一槽位",
            "delete" => $"删除纳管节点「{entity.Name}」({entity.Endpoint})",
            _ => $"对节点「{entity.Name}」({entity.Endpoint}) 执行运维动作 {action}",
        };
    }

    private static async Task<IResult> ExecuteNodeOpAsync(
        ManagedNodeEntity entity,
        string actionLabel,
        string riskLevel,
        Func<Task<NodeOpsServiceResult>> executor)
    {
        _ = entity;
        _ = actionLabel;
        _ = riskLevel;
        var result = await executor();
        return Results.Json(
            result.Result,
            LinuxWebTool.WebHost.Composition.AppJsonSerializerContext.Default.NodeOpsActionResult,
            statusCode: result.StatusCode);
    }

    private void ApplyToken(ManagedNodeEntity entity, string? token)
    {
        if (string.IsNullOrWhiteSpace(token))
        {
            entity.EncryptedToken = string.Empty;
            entity.TokenNonce = string.Empty;
            entity.TokenTag = string.Empty;
            return;
        }

        var (cipher, nonce, tag) = protector.Encrypt(token.Trim());
        entity.EncryptedToken = cipher;
        entity.TokenNonce = nonce;
        entity.TokenTag = tag;
    }

    private static string? NormalizeMode(string? mode)
    {
        if (string.IsNullOrWhiteSpace(mode))
        {
            return "agent";
        }

        var normalized = mode.Trim().ToLowerInvariant();
        return normalized is "agent" or "full" ? normalized : null;
    }

    private static string? NormalizeOptional(string? value)
    {
        var trimmed = value?.Trim();
        return string.IsNullOrEmpty(trimmed) ? null : trimmed;
    }

    private static bool TryNormalizeEndpoint(string? raw, out string normalized)
    {
        normalized = string.Empty;
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }

        if (!Uri.TryCreate(raw.Trim(), UriKind.Absolute, out var uri))
        {
            return false;
        }

        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
        {
            return false;
        }

        if (!string.IsNullOrEmpty(uri.UserInfo) ||
            !string.IsNullOrEmpty(uri.Query) ||
            !string.IsNullOrEmpty(uri.Fragment))
        {
            return false;
        }

        normalized = uri.GetLeftPart(UriPartial.Path).TrimEnd('/');
        return !string.IsNullOrWhiteSpace(normalized);
    }

    private static ManagedNodeItemResponse ToDto(ManagedNodeEntity e) => new(
        e.Id,
        string.IsNullOrWhiteSpace(e.NodeId) ? null : e.NodeId,
        e.Name,
        e.Endpoint,
        e.Mode,
        !string.IsNullOrEmpty(e.EncryptedToken),
        e.Tags,
        e.Remark,
        e.LastStatus,
        e.LastVersion,
        e.LastOsArch,
        e.LastLatencyMs,
        e.LastSeenAt,
        e.CreatedAt,
        e.UpdatedAt);
}
