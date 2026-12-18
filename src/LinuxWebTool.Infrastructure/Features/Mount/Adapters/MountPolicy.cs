namespace LinuxWebTool.Infrastructure.Features.Mount.Adapters;

/// <summary>挂载自动策略：拆分启动自动挂载与运行期故障自动恢复，并兼容旧 AutoMount 字段。</summary>
public static class MountPolicy
{
    /// <summary>读取或接收配置时解析策略：新字段为 NULL 时回退旧 AutoMount。</summary>
    public static (bool AutoMountOnStartup, bool AutoRecover) Resolve(bool? autoMountOnStartup, bool? autoRecover, bool legacyAutoMount) =>
        (autoMountOnStartup ?? legacyAutoMount, autoRecover ?? legacyAutoMount);

    /// <summary>写入时同步旧 AutoMount 字段，保持旧客户端兼容。</summary>
    public static bool LegacyAutoMount(bool autoMountOnStartup, bool autoRecover) => autoMountOnStartup || autoRecover;

    /// <summary>未挂载时是否允许自动拉起：只受启动自动挂载开关与用户暂停意图控制，不受 AutoRecover 影响。</summary>
    public static bool CanAutoMountFromNotMounted(bool enabled, bool autoMountOnStartup, bool paused) =>
        enabled && autoMountOnStartup && !paused;

    /// <summary>已挂载会话连续探测失败时是否允许懒卸载重挂自愈。</summary>
    public static bool CanRecoverMounted(bool enabled, bool autoRecover, bool paused) =>
        enabled && autoRecover && !paused;

    public static bool CanAutoMountFromNotMounted(MountDescriptor descriptor, bool paused) =>
        CanAutoMountFromNotMounted(descriptor.Enabled, descriptor.AutoMountOnStartup, paused || descriptor.UserPaused);

    public static bool CanRecoverMounted(MountDescriptor descriptor, bool paused) =>
        CanRecoverMounted(descriptor.Enabled, descriptor.AutoRecover, paused || descriptor.UserPaused);
}
