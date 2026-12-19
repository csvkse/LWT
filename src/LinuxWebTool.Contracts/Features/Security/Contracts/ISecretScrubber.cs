namespace LinuxWebTool.Contracts.Features.Security.Contracts;

/// <summary>
/// 日志与工具输出自动脱敏器契约（借鉴 GitHub Actions ::add-mask::）。
/// 将运行期解析出的密钥明文登记至内存快照，在写入日志、动作结果或回传给 LLM 前统一替换为 "***"。
/// </summary>
public interface ISecretScrubber
{
    void RegisterSecret(string? secretValue);
    string Scrub(string? text);
}
