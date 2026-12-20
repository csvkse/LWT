namespace LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

/// <summary>定时任务：按 Cron 表达式调度执行已保存的指令或工作流。</summary>
public class ScheduleTask
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public string Name { get; set; } = string.Empty;

    public Guid CommandId { get; set; }

    public string CronExpression { get; set; } = string.Empty;

    public bool Enabled { get; set; } = true;

    public Guid? GroupId { get; set; }

    public bool IsPinned { get; set; }

    public int SortOrder { get; set; }

    public int? TimeoutSeconds { get; set; }

    /// <summary>脚本位置参数原始串（引号感知拆分为 $1 $2...；定时执行使用固定参数）。</summary>
    public string? Arguments { get; set; }

    /// <summary>执行主机模式：0=Local, 1=SingleRemote, 2=MultiRemote。</summary>
    public int TargetHostMode { get; set; }

    /// <summary>本地执行目标模式："container" (默认当前容器) 或 "host" (特权模式穿透宿主)。</summary>
    public string ExecutionTarget { get; set; } = "container";

    /// <summary>目标主机 Id（单主机模式）。</summary>
    public string? TargetHostId { get; set; }

    /// <summary>目标主机 Id 列表（JSON 数组，多主机模式）。</summary>
    public string? TargetHostIds { get; set; }

    /// <summary>失败处理策略：0=FailFast(遇错即停), 1=Continue(容错继续)。</summary>
    public int FailurePolicy { get; set; }

    /// <summary>调度目标业务类型：0=Command(指令), 1=Workflow(工作流), 2=PluginInvoke(插件直调), 3=McpTool(MCP工具)。</summary>
    public int TargetBizType { get; set; }

    /// <summary>关联工作流 Id（当 TargetBizType=1 时有效）。</summary>
    public string? WorkflowId { get; set; }

    /// <summary>插件直调或 MCP 工具配置 JSON（TargetBizType=2/3 时有效，避免表结构随协议膨胀）。</summary>
    public string? PluginConfigJson { get; set; }

    /// <summary>瞬时故障最大重试次数（0~3，基于 Polly.Core 指数退避）。</summary>
    public int MaxRetries { get; set; }

    /// <summary>任务执行失败时是否自动调用 notify-center 发送告警。</summary>
    public bool NotifyOnFailure { get; set; }

    /// <summary>错失触发策略：0=DoNothing(跳过), 1=FireAndProceed(重启后补跑一次)。</summary>
    public int MisfirePolicy { get; set; }

    public DateTime? LastRunTime { get; set; }

    public DateTime? NextRunTime { get; set; }

    public DateTime CreateTime { get; set; } = DateTime.Now;

    public DateTime UpdateTime { get; set; } = DateTime.Now;
}

/// <summary>定时任务直调插件配置（TargetBizType=2）。</summary>
public sealed record SchedulePluginInvokeConfig(
    string PluginId,
    string? Method = "GET",
    string? Path = "",
    string? Payload = null,
    string? ContentType = "application/json",
    bool AutoStart = true);

/// <summary>定时任务直调 MCP 工具配置（TargetBizType=3）。</summary>
public sealed record ScheduleMcpToolConfig(
    string ToolName,
    string? ArgumentsJson = null);
