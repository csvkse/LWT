namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>文件操作异常：携带可映射为 HTTP 状态码的结构化错误信息。</summary>
public sealed class FileOperationException : Exception
{
    public int StatusCode { get; }
    public string? Code { get; }
    public List<string>? Conflicts { get; }

    public FileOperationException(string message, int statusCode = StatusCodes.Status400BadRequest, string? code = null, List<string>? conflicts = null)
        : base(message)
    {
        StatusCode = statusCode;
        Code = code;
        Conflicts = conflicts;
    }

    public static FileOperationException Conflict(string message, params string[] conflicts) =>
        new(message, StatusCodes.Status409Conflict, "target_exists", conflicts.ToList());

    public static FileOperationException NotFound(string message) =>
        new(message, StatusCodes.Status404NotFound, "not_found");

    public static FileOperationException Forbidden(string message, string? code = "forbidden") =>
        new(message, StatusCodes.Status403Forbidden, code);

    public static FileOperationException BadRequest(string message, string? code = "invalid_request") =>
        new(message, StatusCodes.Status400BadRequest, code);
}
