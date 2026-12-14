namespace LinuxWebTool.Contracts.Features.Plugins.Contracts;

/// <summary>
/// 插件内部具名额外端口声明。
/// <para>
/// 典型场景：插件的真实数据面是它拉起的<strong>子进程</strong>，监听在插件主端口之外的
/// 另一个端口。把该端口写成具名声明后，端口由平台端口池分配并可随冲突避让，
/// 插件通过环境变量读取实际值，Ingress 的 <c>destination</c> 用 <c>{port:名称}</c> 引用，
/// 从而避免在任何地方硬编码端口号。
/// </para>
/// <para>
/// <c>name</c> 既是环境变量名后缀来源，也是 <c>{port:name}</c> 的引用键，必须稳定。
/// </para>
/// </summary>
public sealed record PluginExtraPortConfig
{
    /// <summary>端口名称，仅允许字母、数字、下划线与连字符（用作环境变量片段）。</summary>
    public required string Name { get; init; }

    /// <summary>期望端口；被占用时按插件 <c>portConflictPolicy</c> 避让或报错。null 表示由端口池顺序分配。</summary>
    public int? Port { get; init; }

    /// <summary>注入实际端口的完整环境变量名；缺省为 <c>PORT_&lt;NAME 大写&gt;</c>。</summary>
    public string? Env { get; init; }
}
