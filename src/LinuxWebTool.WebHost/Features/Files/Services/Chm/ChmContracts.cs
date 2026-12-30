namespace LinuxWebTool.WebHost.Features.Files.Services.Chm;

public sealed record ChmTocNodeDto(
    string title,
    string? topic,
    List<ChmTocNodeDto> children);

public sealed record ChmMetaResponse(
    string title,
    string defaultTopic,
    string encoding,
    List<ChmTocNodeDto> toc,
    List<string> flatTopics);

public sealed record ChmTopicResponse(
    string topic,
    string title,
    string html,
    string? prevTopic,
    string? nextTopic);

public sealed record ChmEntryInfo(string Path, long Length);

public sealed record ChmSystemMetadata(
    string? Title,
    string? DefaultTopic,
    string? ContentsFile,
    int? Lcid);
