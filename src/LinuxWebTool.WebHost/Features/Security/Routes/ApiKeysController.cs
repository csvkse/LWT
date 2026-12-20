using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.WebHost.Features.Mcp.Endpoints;

namespace LinuxWebTool.WebHost.Features.Security.Routes;

/// <summary>API Key 密钥管理控制器（统一 Scopes 模型，禁用/删除联动断开活跃 MCP SSE）。</summary>
[ApiController]
[Route("api/[controller]")]
[Authorize]
public class ApiKeysController(
    ApiKeyStore store,
    ApiKeyService service,
    ISecurityPolicyEngine policyEngine,
    IOperationLogger operationLogger) : MinimalApi.ControllerBase
{
    private static bool HasConflictingUnrestrictedPolicy(IReadOnlyList<string>? policyTemplateIds)
        => policyTemplateIds is { Count: > 1 } ids &&
           ids.Any(id => string.Equals(id, SecurityPolicyConstants.UnrestrictedTemplateId, StringComparison.OrdinalIgnoreCase));

    private static ApiKeyItemResponse ToItemResponse(ApiKeyEntity k) => new(
        k.Id,
        k.Name,
        k.KeyPrefix,
        k.IsEnabled,
        ApiKeyService.ParseScopes(k.Scopes),
        k.AllowedPaths,
        k.AllowedHostIds,
        k.CreatedAt,
        k.LastUsedAt,
        k.ExpiresAt,
        ApiKeyService.ParseToolsList(k.AllowedTools),
        k.AllowedCommandIds,
        ApiKeyService.ParsePolicyTemplateIds(k.PolicyTemplateIds));

    private static ApiKeyCreatedResponse ToCreatedResponse(ApiKeyEntity entity, string rawKey) => new(
        entity.Id,
        entity.Name,
        rawKey,
        entity.KeyPrefix,
        ApiKeyService.ParseScopes(entity.Scopes),
        entity.AllowedPaths,
        entity.AllowedHostIds,
        entity.CreatedAt,
        entity.ExpiresAt,
        ApiKeyService.ParseToolsList(entity.AllowedTools),
        entity.AllowedCommandIds,
        ApiKeyService.ParsePolicyTemplateIds(entity.PolicyTemplateIds));

    [HttpGet]
    public async Task<IResult> GetAll()
    {
        var list = await store.GetAllAsync();
        return Ok(list.Select(ToItemResponse).ToList());
    }

    [HttpPost]
    public async Task<IResult> Create([FromBody] CreateApiKeyRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Name))
        {
            return BadRequest(new MessageResponse("密钥名称不能为空"));
        }

        if (HasConflictingUnrestrictedPolicy(request.PolicyTemplateIds))
        {
            return BadRequest(new MessageResponse("全局不限制策略不能与其他限制性策略模板同时挂载"));
        }

        var (rawKey, entity) = await service.CreateAsync(request);
        await operationLogger.LogAsync("新建 API Key", "安全凭据", entity.Name, entity.KeyPrefix, clientIp: HttpContext.GetClientIp());
        return Ok(ToCreatedResponse(entity, rawKey));
    }

    [HttpPut("{id}")]
    public async Task<IResult> Update(string id, [FromBody] UpdateApiKeyRequest request)
    {
        if (HasConflictingUnrestrictedPolicy(request.PolicyTemplateIds))
        {
            return BadRequest(new MessageResponse("全局不限制策略不能与其他限制性策略模板同时挂载"));
        }

        var entity = await store.GetByIdAsync(id);
        if (entity is null)
        {
            return NotFound(new MessageResponse("API Key 不存在"));
        }

        entity.Name = string.IsNullOrWhiteSpace(request.Name) ? entity.Name : request.Name.Trim();
        entity.IsEnabled = request.IsEnabled;
        entity.Scopes = ApiKeyService.SerializeScopes(request.Scopes);
        entity.AllowedPaths = string.IsNullOrWhiteSpace(request.AllowedPaths) ? null : request.AllowedPaths.Trim();
        entity.AllowedHostIds = string.IsNullOrWhiteSpace(request.AllowedHostIds) ? null : request.AllowedHostIds.Trim();
        entity.AllowedTools = ApiKeyService.SerializeAllowedTools(request.AllowedTools);
        entity.AllowedCommandIds = string.IsNullOrWhiteSpace(request.AllowedCommandIds) ? null : request.AllowedCommandIds.Trim();
        entity.PolicyTemplateIds = ApiKeyService.SerializePolicyTemplateIds(request.PolicyTemplateIds);
        entity.ExpiresAt = request.ExpiresAt;

        await store.UpdateAsync(entity);
        service.InvalidateCache(entity.KeyHash, entity.Id);
        policyEngine.InvalidateCache(entity.Id);
        if (!entity.IsEnabled)
        {
            McpEndpoints.DisconnectByOwner(CallerKind.ApiKey, entity.Id);
        }

        await operationLogger.LogAsync("修改 API Key", "安全凭据", entity.Name, $"启用={entity.IsEnabled}", clientIp: HttpContext.GetClientIp());
        return Ok(new MessageResponse("更新成功"));
    }

    [HttpDelete("{id}")]
    public async Task<IResult> Delete(string id)
    {
        var entity = await store.GetByIdAsync(id);
        if (entity is null)
        {
            return NotFound(new MessageResponse("API Key 不存在"));
        }

        await store.DeleteAsync(id);
        service.InvalidateCache(entity.KeyHash, entity.Id);
        policyEngine.InvalidateCache(entity.Id);
        McpEndpoints.DisconnectByOwner(CallerKind.ApiKey, entity.Id);

        await operationLogger.LogAsync("删除 API Key", "安全凭据", entity.Name, entity.KeyPrefix, clientIp: HttpContext.GetClientIp());
        return Ok(new MessageResponse("删除成功"));
    }

    [HttpPost("{id}/Toggle")]
    public async Task<IResult> Toggle(string id)
    {
        var entity = await store.GetByIdAsync(id);
        if (entity is null)
        {
            return NotFound(new MessageResponse("API Key 不存在"));
        }

        entity.IsEnabled = !entity.IsEnabled;
        await store.UpdateAsync(entity);
        service.InvalidateCache(entity.KeyHash, entity.Id);
        policyEngine.InvalidateCache(entity.Id);
        if (!entity.IsEnabled)
        {
            McpEndpoints.DisconnectByOwner(CallerKind.ApiKey, entity.Id);
        }

        await operationLogger.LogAsync("切换 API Key 状态", "安全凭据", entity.Name, $"状态={entity.IsEnabled}", clientIp: HttpContext.GetClientIp());
        return Ok(new MessageResponse(entity.IsEnabled ? "已启用" : "已禁用"));
    }

    [HttpPost("{id}/Clone")]
    public async Task<IResult> Clone(string id, [FromBody] CloneApiKeyRequest? request = null)
    {
        var source = await store.GetByIdAsync(id);
        if (source is null)
        {
            return NotFound(new MessageResponse("原 API Key 不存在"));
        }

        var newName = !string.IsNullOrWhiteSpace(request?.Name)
            ? request.Name.Trim()
            : $"{source.Name} - 副本";

        var createReq = new CreateApiKeyRequest(
            newName,
            ApiKeyService.ParseScopes(source.Scopes),
            source.AllowedPaths,
            source.AllowedHostIds,
            request?.ExpiresAt ?? source.ExpiresAt,
            ApiKeyService.ParseToolsList(source.AllowedTools),
            source.AllowedCommandIds,
            ApiKeyService.ParsePolicyTemplateIds(source.PolicyTemplateIds));

        var (rawKey, entity) = await service.CreateAsync(createReq);
        await operationLogger.LogAsync("克隆 API Key", "安全凭据", entity.Name, $"克隆自={source.Name}, 前缀={entity.KeyPrefix}", clientIp: HttpContext.GetClientIp());
        return Ok(ToCreatedResponse(entity, rawKey));
    }

    [HttpGet("McpCatalog")]
    public IResult GetMcpCatalog([FromServices] Mcp.Engine.McpServerEngine mcpEngine)
    {
        return Ok(mcpEngine.GetCatalog());
    }
}
