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

/// <summary>主控端远程节点管理 API（仅管理员 JWT 可访问）。</summary>
[ApiController]
[Authorize]
[Route("api/[controller]")]
public sealed class NodesController(
    ManagedNodeStore store,
    HostCredentialProtector protector,
    ManagedNodeProbeService prober,
    LanNodeScanner scanner,
    AgentNodeIdentity identity,
    NodeOpsService nodeOps,
    NodeOpsConfirmService nodeOpsConfirm,
    IOperationLogger operationLogger,
    ILogger<NodesController> logger) : MinimalApi.ControllerBase
{
    [HttpGet]
    public async Task<IResult> List()
    {
        var entities = await store.GetAllAsync();
        return Ok(entities.Select(ToDto).ToList());
    }

    [HttpGet("self")]
    public IResult Self()
    {
        return Ok(identity.CreatePingResponse());
    }

    [HttpGet("self/agent-config")]
    public IResult GetSelfAgentConfig()
    {
        return Ok(identity.CreateSelfAgentConfig());
    }

    [HttpPost("self/token/rotate")]
    public async Task<IResult> RotateSelfToken()
    {
        var result = identity.RotateToken();
        if (!result.Succeeded || string.IsNullOrEmpty(result.Token))
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse(result.Error ?? "无法轮换本机代理令牌"));
        }

        await operationLogger.LogAsync(
            "轮换本机代理令牌",
            "节点管理",
            identity.Hostname,
            $"本机代理令牌已轮换（NodeId={identity.NodeId}），旧令牌立即失效",
            clientIp: HttpContext.GetClientIp());
        return Ok(new RotateAgentTokenResponse(result.Token, identity.AgentInvokeEnabled, identity.TokenSource));
    }

    [HttpPost("self/token/rotate-begin")]
    public async Task<IResult> BeginRotateSelfToken()
    {
        if (identity.IsTokenLockedByEnv)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse("代理节点令牌由环境变量锁定，无法在线轮换"));
        }

        var result = identity.BeginTokenRotation();
        if (!result.Succeeded || string.IsNullOrEmpty(result.Token) || result.ExpiresAtUtc is null)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse(result.Error ?? "无法开始两阶段令牌轮换"));
        }

        await operationLogger.LogAsync(
            "开始两阶段轮换本机代理令牌",
            "节点管理",
            identity.Hostname,
            $"本机代理令牌两阶段轮换已开始（NodeId={identity.NodeId}），旧令牌在宽限期内继续有效",
            clientIp: HttpContext.GetClientIp());
        var graceSeconds = (int)Math.Max(1, Math.Round(identity.TokenRotationGracePeriod.TotalSeconds));
        return Ok(new RotateTokenBeginResponse(result.Token, result.ExpiresAtUtc.Value, graceSeconds));
    }

    [HttpPost("self/token/rotate-commit")]
    public async Task<IResult> CommitRotateSelfToken([FromBody] RotateTokenCommitRequest request)
    {
        if (identity.IsTokenLockedByEnv)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse("代理节点令牌由环境变量锁定，无法在线轮换"));
        }

        var result = identity.CommitTokenRotation(request?.Token);
        if (!result.Succeeded)
        {
            return BadRequest(new MessageResponse(result.Error ?? "无法提交两阶段令牌轮换"));
        }

        await operationLogger.LogAsync(
            "提交两阶段轮换本机代理令牌",
            "节点管理",
            identity.Hostname,
            $"本机代理令牌两阶段轮换已提交（NodeId={identity.NodeId}），旧令牌立即失效",
            clientIp: HttpContext.GetClientIp());
        return Ok(identity.CreateSelfAgentConfig());
    }

    [HttpPost("self/mode")]
    public async Task<IResult> SetSelfMode([FromBody] SetDeployModeRequest request)
    {
        if (identity.IsModeLockedByEnv)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse("部署模式由环境变量 LWT_DEPLOY_MODE 锁定，无法在线切换"));
        }

        if (!AgentNodeOptions.TryParseMode(request?.Mode, out var mode))
        {
            return BadRequest(new MessageResponse("节点模式仅支持 agent 或 full"));
        }

        if (mode == DeploymentMode.Agent && !identity.AgentInvokeEnabled)
        {
            return BadRequest(new MessageResponse("切换到代理模式前必须先生成并启用代理令牌，避免控制台失联"));
        }

        if (!identity.SetMode(mode))
        {
            if (identity.IsModeLockedByEnv)
            {
                return StatusCode(StatusCodes.Status409Conflict, new MessageResponse("部署模式由环境变量 LWT_DEPLOY_MODE 锁定，无法在线切换"));
            }
            return StatusCode(StatusCodes.Status500InternalServerError, new MessageResponse("持久化部署模式失败"));
        }

        var modeName = mode == DeploymentMode.Agent ? "agent" : "full";
        await operationLogger.LogAsync(
            "切换本机部署模式",
            "节点管理",
            identity.Hostname,
            $"本机部署模式已运行时热切换为 {modeName}（NodeId={identity.NodeId}），无需重启",
            clientIp: HttpContext.GetClientIp());
        return Ok(identity.CreateSelfAgentConfig());
    }

    [HttpPost("self/maintenance")]
    public async Task<IResult> SetSelfMaintenance([FromBody] SetMaintenanceRequest request)
    {
        var result = identity.SetMaintenancePaused(request?.Paused == true);
        if (!result.Succeeded)
        {
            return StatusCode(StatusCodes.Status500InternalServerError, new MessageResponse(result.Error ?? "切换维护挂起状态失败"));
        }

        await operationLogger.LogAsync(
            result.Paused ? "挂起本机业务维护" : "恢复本机业务处理",
            "节点管理",
            identity.Hostname,
            $"本机维护挂起状态已切换为 {(result.Paused ? "paused" : "resumed")}（NodeId={identity.NodeId}）",
            clientIp: HttpContext.GetClientIp());
        return Ok(identity.CreateSelfAgentConfig());
    }

    [HttpDelete("self/token")]
    public async Task<IResult> RevokeSelfToken()
    {
        var result = identity.RevokeToken();
        if (!result.Succeeded)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MessageResponse(result.Error ?? "无法撤销本机代理令牌"));
        }

        await operationLogger.LogAsync(
            "撤销本机代理令牌",
            "节点管理",
            identity.Hostname,
            $"本机代理令牌已撤销（NodeId={identity.NodeId}），主控纳管入口立即关闭",
            clientIp: HttpContext.GetClientIp());
        return Ok(identity.CreateSelfAgentConfig());
    }

    [HttpGet("{id}")]
    public async Task<IResult> Get(string id)
    {
        var entity = await store.GetByIdAsync(id);
        return entity is null ? NotFound(new MessageResponse("远程节点不存在")) : Ok(ToDto(entity));
    }

    [HttpPost]
    public async Task<IResult> Create([FromBody] CreateManagedNodeRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Name))
        {
            return BadRequest(new MessageResponse("节点名称不能为空"));
        }

        if (!TryNormalizeEndpoint(request.Endpoint, out var endpoint))
        {
            return BadRequest(new MessageResponse("节点地址必须是合法的 HTTP/HTTPS URL"));
        }

        var mode = NormalizeMode(request.Mode);
        if (mode is null)
        {
            return BadRequest(new MessageResponse("节点模式仅支持 agent 或 full"));
        }

        var nodeId = request.NodeId?.Trim() ?? string.Empty;
        if (!string.IsNullOrEmpty(nodeId) && await store.GetByNodeIdAsync(nodeId) is not null)
        {
            return BadRequest(new MessageResponse("该 NodeId 已被其他节点纳管"));
        }

        if (await store.GetByEndpointAsync(endpoint) is not null)
        {
            return BadRequest(new MessageResponse("该节点地址已纳管"));
        }

        var now = DateTime.UtcNow;
        var entity = new ManagedNodeEntity
        {
            Id = Guid.NewGuid().ToString("N"),
            NodeId = nodeId,
            Name = request.Name.Trim(),
            Endpoint = endpoint,
            Mode = mode,
            Tags = NormalizeOptional(request.Tags),
            Remark = NormalizeOptional(request.Remark),
            CreatedAt = now,
            UpdatedAt = now,
        };

        ApplyToken(entity, request.AgentToken);
        await store.InsertAsync(entity);
        await operationLogger.LogAsync("新增远程节点", "节点管理", entity.Name, entity.Endpoint, clientIp: HttpContext.GetClientIp());
        return Ok(ToDto(entity));
    }

    [HttpPut("{id}")]
    public async Task<IResult> Update(string id, [FromBody] UpdateManagedNodeRequest request)
    {
        var entity = await store.GetByIdAsync(id);
        if (entity is null)
        {
            return NotFound(new MessageResponse("远程节点不存在"));
        }

        if (request.Name is not null)
        {
            if (string.IsNullOrWhiteSpace(request.Name))
            {
                return BadRequest(new MessageResponse("节点名称不能为空"));
            }
            entity.Name = request.Name.Trim();
        }

        if (request.Endpoint is not null)
        {
            if (!TryNormalizeEndpoint(request.Endpoint, out var endpoint))
            {
                return BadRequest(new MessageResponse("节点地址必须是合法的 HTTP/HTTPS URL"));
            }

            var duplicate = await store.GetByEndpointAsync(endpoint);
            if (duplicate is not null && !string.Equals(duplicate.Id, entity.Id, StringComparison.OrdinalIgnoreCase))
            {
                return BadRequest(new MessageResponse("该节点地址已纳管"));
            }
            entity.Endpoint = endpoint;
        }

        if (request.Mode is not null)
        {
            var mode = NormalizeMode(request.Mode);
            if (mode is null)
            {
                return BadRequest(new MessageResponse("节点模式仅支持 agent 或 full"));
            }
            entity.Mode = mode;
        }

        if (request.NodeId is not null)
        {
            var nodeId = request.NodeId.Trim();
            if (!string.IsNullOrEmpty(nodeId))
            {
                var duplicate = await store.GetByNodeIdAsync(nodeId);
                if (duplicate is not null && !string.Equals(duplicate.Id, entity.Id, StringComparison.OrdinalIgnoreCase))
                {
                    return BadRequest(new MessageResponse("该 NodeId 已被其他节点纳管"));
                }
            }
            entity.NodeId = nodeId;
        }

        if (request.Tags is not null)
        {
            entity.Tags = NormalizeOptional(request.Tags);
        }

        if (request.Remark is not null)
        {
            entity.Remark = NormalizeOptional(request.Remark);
        }

        if (!string.IsNullOrWhiteSpace(request.AgentToken))
        {
            ApplyToken(entity, request.AgentToken);
        }

        entity.UpdatedAt = DateTime.UtcNow;
        await store.UpdateAsync(entity);
        await operationLogger.LogAsync("更新远程节点", "节点管理", entity.Name, entity.Endpoint, clientIp: HttpContext.GetClientIp());
        return Ok(ToDto(entity));
    }

    [HttpDelete("{id}")]
    public async Task<IResult> Delete(string id)
    {
        var entity = await store.GetByIdAsync(id);
        if (entity is null)
        {
            return NotFound(new MessageResponse("远程节点不存在"));
        }

        if (IsSelfNode(entity))
        {
            return BadRequest(new MessageResponse("禁止删除指向当前主控节点自身的纳管记录，避免自毁失联"));
        }

        await store.DeleteAsync(id);
        await operationLogger.LogAsync("删除远程节点", "节点管理", entity.Name, entity.Endpoint, clientIp: HttpContext.GetClientIp());
        return Ok(new MessageResponse("删除成功"));
    }

    [HttpPost("{id}/ops/prepare")]
    public async Task<IResult> PrepareNodeOp(string id, [FromBody] NodeOpsPrepareRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var action = NormalizeOpAction(request?.Action);
        if (action == "maintenance")
        {
            action = request?.Paused == true ? "maintenance-pause" : "maintenance-resume";
        }

        var mode = request?.Mode?.Trim().ToLowerInvariant();
        if (action == "switch-mode" && mode is not ("agent" or "full"))
        {
            return BadRequest(new MessageResponse("切换模式预检必须提供有效的 mode（agent 或 full）"));
        }

        var restoreDatabase = request?.RestoreDatabase == true;
        var riskLevel = ResolveNodeOpRiskLevel(action, mode, restoreDatabase);
        if (riskLevel is null)
        {
            return BadRequest(new MessageResponse("不支持的节点运维动作"));
        }

        if (IsSelfNode(entity) && action is "delete" or "maintenance-pause")
        {
            return BadRequest(new MessageResponse("禁止对当前主控节点自身执行删除或维护挂起操作，避免自毁失联"));
        }

        var warnings = BuildNodeOpWarnings(action, mode, restoreDatabase);
        var summary = BuildNodeOpSummary(entity, action, mode, restoreDatabase);
        var requireTypedTarget = riskLevel == "L3" ? entity.Name : null;
        var response = nodeOpsConfirm.Prepare(entity.Id, action, riskLevel, summary, warnings, requireTypedTarget);
        await operationLogger.LogAsync("节点运维高危预检", "节点管理", entity.Name, $"动作={action}，风险等级={riskLevel}", clientIp: HttpContext.GetClientIp());
        return Results.Json(response, AppJsonSerializerContext.Default.NodeOpsPrepareResponse, statusCode: StatusCodes.Status200OK);
    }

    [HttpGet("{id}/ops/summary")]
    public async Task<IResult> GetNodeOpsSummary(string id)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        try
        {
            var summary = await nodeOps.GetSummaryAsync(entity, HttpContext.RequestAborted);
            return Results.Json(summary, AppJsonSerializerContext.Default.NodeOpsSummaryResponse, statusCode: StatusCodes.Status200OK);
        }
        catch (NodeOpsException ex)
        {
            return StatusCode(ex.StatusCode, new MessageResponse(ex.Message));
        }
    }

    [HttpPost("{id}/ops/rotate-token")]
    public async Task<IResult> RotateNodeToken(string id, [FromBody] NodeOpsRotateTokenRequest? request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var confirmToken = request?.ConfirmToken ?? HttpContext.Request.Query["confirmToken"].FirstOrDefault();
        var validation = nodeOpsConfirm.ValidateAndConsume(confirmToken, entity.Id, "rotate-token", "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, "令牌无损轮换", "L2", async () =>
        {
            try
            {
                var result = await nodeOps.RotateTokenAsync(entity, HttpContext.RequestAborted);
                await operationLogger.LogAsync("主控端无损轮换节点令牌", "节点管理", entity.Name,
                    $"两阶段无损轮换结果={(result.Success ? "成功" : "失败")}（NodeId={entity.Id}）",
                    result.Success, HttpContext.GetClientIp());
                return result;
            }
            catch (NodeOpsException ex)
            {
                await operationLogger.LogAsync("主控端无损轮换节点令牌", "节点管理", entity.Name, ex.Message, false, HttpContext.GetClientIp());
                return new NodeOpsServiceResult(false, ex.StatusCode, new NodeOpsActionResult(false, ex.Message));
            }
        });
    }

    [HttpPost("{id}/ops/switch-mode")]
    public async Task<IResult> SwitchNodeMode(string id, [FromBody] NodeOpsSwitchModeRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var mode = request?.Mode?.Trim().ToLowerInvariant();
        if (mode is not ("agent" or "full"))
        {
            return BadRequest(new MessageResponse("节点模式仅支持 agent 或 full"));
        }

        var riskLevel = mode == "agent" ? "L3" : "L2";
        var validation = nodeOpsConfirm.ValidateAndConsume(request?.ConfirmToken, entity.Id, "switch-mode", riskLevel);
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, "切换节点部署模式", riskLevel, async () =>
        {
            try
            {
                var result = await nodeOps.SwitchModeAsync(entity, mode, HttpContext.RequestAborted);
                await operationLogger.LogAsync("切换远端节点部署模式", "节点管理", entity.Name,
                    $"目标模式={mode}，结果={(result.Success ? "成功" : "失败")}", result.Success, HttpContext.GetClientIp());
                return result;
            }
            catch (NodeOpsException ex)
            {
                await operationLogger.LogAsync("切换远端节点部署模式", "节点管理", entity.Name, ex.Message, false, HttpContext.GetClientIp());
                return new NodeOpsServiceResult(false, ex.StatusCode, new NodeOpsActionResult(false, ex.Message));
            }
        });
    }

    [HttpPost("{id}/ops/maintenance")]
    public async Task<IResult> SetNodeMaintenance(string id, [FromBody] NodeOpsMaintenanceRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var paused = request?.Paused == true;
        var action = paused ? "maintenance-pause" : "maintenance-resume";
        if (paused && IsSelfNode(entity))
        {
            return BadRequest(new MessageResponse("禁止对当前主控节点自身执行维护挂起操作，避免自毁失联"));
        }

        var validation = nodeOpsConfirm.ValidateAndConsume(request?.ConfirmToken, entity.Id, action, "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, paused ? "挂起节点维护" : "恢复节点业务", "L2", async () =>
        {
            try
            {
                var result = await nodeOps.SetMaintenanceAsync(entity, paused, HttpContext.RequestAborted);
                await operationLogger.LogAsync(paused ? "挂起远端节点维护" : "恢复远端节点业务", "节点管理", entity.Name,
                    $"paused={paused}，结果={(result.Success ? "成功" : "失败")}", result.Success, HttpContext.GetClientIp());
                return result;
            }
            catch (NodeOpsException ex)
            {
                await operationLogger.LogAsync(paused ? "挂起远端节点维护" : "恢复远端节点业务", "节点管理", entity.Name, ex.Message, false, HttpContext.GetClientIp());
                return new NodeOpsServiceResult(false, ex.StatusCode, new NodeOpsActionResult(false, ex.Message));
            }
        });
    }

    [HttpPost("{id}/ops/restart")]
    public async Task<IResult> RestartNode(string id, [FromBody] NodeOpsRestartRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var validation = nodeOpsConfirm.ValidateAndConsume(request?.ConfirmToken, entity.Id, "restart", "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, "平滑重启节点", "L2", async () =>
        {
            try
            {
                var result = await nodeOps.RestartAsync(entity, request?.DetachPlugins == true, HttpContext.RequestAborted);
                await operationLogger.LogAsync("平滑重启远端节点", "节点管理", entity.Name,
                    $"detachPlugins={request?.DetachPlugins == true}，结果={(result.Success ? "成功" : "失败")}",
                    result.Success, HttpContext.GetClientIp());
                return result;
            }
            catch (NodeOpsException ex)
            {
                await operationLogger.LogAsync("平滑重启远端节点", "节点管理", entity.Name, ex.Message, false, HttpContext.GetClientIp());
                return new NodeOpsServiceResult(false, ex.StatusCode, new NodeOpsActionResult(false, ex.Message));
            }
        });
    }

    [HttpPost("{id}/ops/push-kernel")]
    public async Task<IResult> PushKernelToNode(string id, [FromBody] NodeOpsKernelRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var validation = nodeOpsConfirm.ValidateAndConsume(request?.ConfirmToken, entity.Id, "push-kernel", "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, "推送内核包", "L2", async () =>
        {
            var result = await nodeOps.PushKernelAsync(entity, request!, HttpContext.RequestAborted);
            await operationLogger.LogAsync("推送内核包至远端节点", "节点管理", entity.Name,
                $"结果={(result.Success ? "成功" : "失败")}，{result.Result.Message}", result.Success, HttpContext.GetClientIp());
            return result;
        });
    }

    [HttpPost("{id}/ops/pull-kernel")]
    public async Task<IResult> PullKernelFromNode(string id, [FromBody] NodeOpsKernelRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var validation = nodeOpsConfirm.ValidateAndConsume(request?.ConfirmToken, entity.Id, "pull-kernel", "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, "拉取内核包", "L2", async () =>
        {
            var result = await nodeOps.PullKernelAsync(entity, request!, HttpContext.RequestAborted);
            await operationLogger.LogAsync("从远端节点拉取内核包", "节点管理", entity.Name,
                $"结果={(result.Success ? "成功" : "失败")}，{result.Result.Message}", result.Success, HttpContext.GetClientIp());
            return result;
        });
    }

    [HttpPost("{id}/ops/upgrade-release")]
    public async Task<IResult> UpgradeNodeRelease(string id, [FromBody] NodeOpsUpgradeReleaseRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var validation = nodeOpsConfirm.ValidateAndConsume(request?.ConfirmToken, entity.Id, "upgrade-release", "L2");
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, "触发远端 ReleaseBundle 升级", "L2", async () =>
        {
            var result = await nodeOps.UpgradeReleaseAsync(entity, request!, HttpContext.RequestAborted);
            await operationLogger.LogAsync("触发远端节点 ReleaseBundle 升级", "节点管理", entity.Name,
                $"结果={(result.Success ? "成功" : "失败")}，{result.Result.Message}", result.Success, HttpContext.GetClientIp());
            return result;
        });
    }

    [HttpPost("{id}/ops/rollback")]
    public async Task<IResult> RollbackNode(string id, [FromBody] NodeOpsRollbackRequest request)
    {
        if (IsApiKeyPrincipal()) return ApiKeyForbidden();
        var entity = await store.GetByIdAsync(id);
        if (entity is null) return NotFound(new MessageResponse("远程节点不存在"));

        var riskLevel = request?.RestoreDatabase == true ? "L3" : "L2";
        var validation = nodeOpsConfirm.ValidateAndConsume(request?.ConfirmToken, entity.Id, "rollback", riskLevel);
        if (!validation.Success) return BadRequest(new MessageResponse(validation.Error));

        return await ExecuteNodeOpAsync(entity, "槽位回滚", riskLevel, async () =>
        {
            var result = await nodeOps.RollbackAsync(entity, request!, HttpContext.RequestAborted);
            await operationLogger.LogAsync("触发远端节点槽位回滚", "节点管理", entity.Name,
                $"restoreDatabase={request?.RestoreDatabase == true}，结果={(result.Success ? "成功" : "失败")}",
                result.Success, HttpContext.GetClientIp());
            return result;
        });
    }

    [HttpPost("{id}/probe")]
    public async Task<IResult> Probe(string id)
    {
        var entity = await store.GetByIdAsync(id);
        if (entity is null)
        {
            return NotFound(new MessageResponse("远程节点不存在"));
        }

        var result = await prober.ProbeAsync(entity, HttpContext.RequestAborted);
        return Ok(result);
    }

    [HttpPost("probe-all")]
    public async Task<IResult> ProbeAll()
    {
        var entities = (await store.GetAllAsync()).ToList();
        var results = new ManagedNodeProbeResult[entities.Count];
        var ct = HttpContext.RequestAborted;
        using var gate = new SemaphoreSlim(8, 8);
        var tasks = entities.Select(async (entity, index) =>
        {
            await gate.WaitAsync(ct);
            try
            {
                results[index] = await prober.ProbeAsync(entity, ct);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "探活节点 {NodeId} 异常", entity.Id);
                results[index] = ManagedNodeProbeService.ToResult(entity, ex.Message);
            }
            finally
            {
                gate.Release();
            }
        }).ToList();
        await Task.WhenAll(tasks);
        return Ok(results.ToList());
    }

    [HttpPost("scan")]
    public async Task<IResult> Scan([FromBody] ManagedNodeScanRequest request)
    {
        if (!LanNodeScanner.TryResolveExplicitCidrs(request.Cidrs, out _, out var error))
        {
            return BadRequest(new MessageResponse(error ?? "CIDR 参数无效"));
        }

        if (request.Ports is { Count: > 0 } &&
            request.Ports.Any(p => p is < 1 or > 65535))
        {
            return BadRequest(new MessageResponse("端口必须在 1~65535 范围内"));
        }

        try
        {
            var response = await scanner.ScanAsync(request, HttpContext.RequestAborted);
            return Ok(response);
        }
        catch (ArgumentException ex)
        {
            return BadRequest(new MessageResponse(ex.Message));
        }
    }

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
