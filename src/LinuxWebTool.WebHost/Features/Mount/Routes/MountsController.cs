namespace LinuxWebTool.WebHost.Features.Mount.Routes;

/// <summary>挂载选项元数据：按协议返回声明式 schema，供前端渲染高级选项表单。</summary>
[ApiController]
[Route("api/[controller]")]
[Authorize]
public sealed class MountsController(IEnumerable<IMountOptionAdapter> adapters) : MinimalApi.ControllerBase
{
    private static readonly string[] BackendOrder = ["smb", "webdav", "sftp", "s3"];

    [HttpGet("OptionSchemas")]
    public IResult GetOptionSchemas()
    {
        var schemas = adapters
            .Select(a => a.Schema)
            .OrderBy(s => Array.IndexOf(BackendOrder, s.Backend) is var index && index >= 0 ? index : int.MaxValue)
            .ThenBy(s => s.Backend, StringComparer.Ordinal)
            .ToList();
        return Ok(schemas);
    }
}
