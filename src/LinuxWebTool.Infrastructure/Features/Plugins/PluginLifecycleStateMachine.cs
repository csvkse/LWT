namespace LinuxWebTool.Infrastructure.Features.Plugins;

/// <summary>插件治理态（独立于运行时状态，用于归档治理与动作仲裁）。</summary>
public enum PluginGovernanceState
{
    Active = 0,
    Archived = 1
}

/// <summary>插件生命周期动作（统一动作仲裁入口）。</summary>
public enum PluginLifecycleAction
{
    Start,
    Restart,
    ExecuteAction,
    DebugRun,
    EnableAutoStart,
    AutoStartBoot,
    WatchdogRestart,
    Archive,
    Unarchive
}

/// <summary>状态机仲裁决策结果（不可变）。</summary>
public readonly record struct PluginLifecycleDecision(bool Allowed, string? ReasonCode, string? Message);

/// <summary>插件治理态有限状态机：集中收口归档守卫与统一提示文案，Native AOT 零反射。</summary>
public static class PluginLifecycleStateMachine
{
    public const string ArchivedReasonCode = "PLUGIN_ARCHIVED";
    public const string ArchivedRunMessage = "插件已归档，无法运行，请先取消归档";
    public const string ArchivedAutoStartMessage = "插件已归档，无法开启自启，请先取消归档";

    private static readonly PluginLifecycleDecision Allowed = new(true, null, null);

    public static PluginGovernanceState ResolveGovernanceState(bool isArchived) =>
        isArchived ? PluginGovernanceState.Archived : PluginGovernanceState.Active;

    public static bool ResolveEffectiveAutoStart(PluginGovernanceState state, bool requestedAutoStart) =>
        state == PluginGovernanceState.Archived ? false : requestedAutoStart;

    public static PluginLifecycleDecision Evaluate(PluginGovernanceState state, PluginLifecycleAction action)
    {
        if (state != PluginGovernanceState.Archived)
        {
            return Allowed;
        }

        return action switch
        {
            PluginLifecycleAction.Unarchive => Allowed,
            PluginLifecycleAction.Archive => Allowed,
            PluginLifecycleAction.EnableAutoStart => new PluginLifecycleDecision(false, ArchivedReasonCode, ArchivedAutoStartMessage),
            PluginLifecycleAction.Start
                or PluginLifecycleAction.Restart
                or PluginLifecycleAction.ExecuteAction
                or PluginLifecycleAction.DebugRun
                or PluginLifecycleAction.AutoStartBoot
                or PluginLifecycleAction.WatchdogRestart => new PluginLifecycleDecision(false, ArchivedReasonCode, ArchivedRunMessage),
            _ => new PluginLifecycleDecision(false, ArchivedReasonCode, ArchivedRunMessage)
        };
    }
}
