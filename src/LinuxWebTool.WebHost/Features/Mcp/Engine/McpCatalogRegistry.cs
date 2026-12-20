using LinuxWebTool.Contracts.Features.Mcp.Contracts;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine;

/// <summary>
/// MCP 二级树状目录注册中心（组合模式 Composite Pattern）
/// 统一管理一级领域分类与二级叶子工具元数据，支持前端交互勾选与权限矩阵判定
/// </summary>
public static class McpCatalogRegistry
{
    private static readonly List<McpCategoryCatalog> Categories = new()
    {
        new McpCategoryCatalog(
            "commands",
            "指令管理 (Commands)",
            "预定义 Linux 指令模版管理、即时执行与批量调度",
            new List<McpToolCatalogItem>
            {
                new("command_list", "查询系统中已配置的指令模版列表", "Read", "commands"),
                new("command_get", "根据 ID 查询指令模版详细内容与配置", "Read", "commands"),
                new("command_run", "执行指定的指令模版（支持覆盖目标主机与动态参数）", "Execute", "commands"),
                new("command_batch_run", "批量执行一组指令（支持串行/并行模式与熔断策略）", "Execute", "commands"),
                new("command_create", "创建新的 Linux 指令模版", "Dangerous", "commands"),
                new("command_delete", "删除指定的 Linux 指令模版", "Dangerous", "commands")
            },
            ModuleCode: "terminal",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "workflows",
            "工作流编排 (Workflows)",
            "多阶段与多活动流水线编排、长时执行与状态回溯",
            new List<McpToolCatalogItem>
            {
                new("workflow_list", "查询系统中已配置的工作流流水线列表", "Read", "workflows"),
                new("workflow_get", "查询指定工作流的完整阶段与步骤定义", "Read", "workflows"),
                new("workflow_run", "触发执行指定的工作流流水线（支持覆盖目标主机）", "Execute", "workflows"),
                new("workflow_get_batch", "根据批次号查询工作流执行详情、各步骤耗时与日志", "Read", "workflows"),
                new("workflow_toggle", "启用或暂停指定的工作流流水线", "Execute", "workflows")
            },
            ModuleCode: "schedules",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "schedules",
            "计划调度 (Schedules)",
            "Cron 表达式定时任务调度、启停与即时触发",
            new List<McpToolCatalogItem>
            {
                new("schedule_list", "查询系统中配置的定时调度任务列表", "Read", "schedules"),
                new("schedule_get", "获取指定定时任务的详细配置与绑定目标", "Read", "schedules"),
                new("schedule_trigger_now", "立即触发一次指定的定时任务执行", "Execute", "schedules"),
                new("schedule_toggle", "启用或暂停指定的定时任务", "Execute", "schedules"),
                new("schedule_create", "创建新的定时调度任务（支持绑定指令或工作流）", "Dangerous", "schedules"),
                new("schedule_delete", "删除指定的定时调度任务", "Dangerous", "schedules")
            },
            ModuleCode: "schedules",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "terminal",
            "终端与命令行 (Terminal)",
            "Linux 原生 Shell 命令行执行与交互式 PTY 会话",
            new List<McpToolCatalogItem>
            {
                new("terminal_execute_command", "执行 Linux Shell 命令行或 Bash 脚本，获取输出及耗时", "Dangerous", "terminal"),
                new("terminal_list_sessions", "列出当前活跃的交互式 PTY 虚拟终端会话", "Read", "terminal"),
                new("terminal_create_session", "创建新的 PTY 虚拟终端交互会话", "Execute", "terminal"),
                new("terminal_close_session", "强制终止指定的 PTY 虚拟终端会话", "Dangerous", "terminal")
            },
            ModuleCode: "terminal",
            SupportsApi: false,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "remote_hosts",
            "远程主机 (Remote Hosts)",
            "SSH/SFTP 远端节点管理、连接探活与远端操作",
            new List<McpToolCatalogItem>
            {
                new("remote_list_hosts", "查询已纳管的远程受控主机列表（自动根据 API Key 授权白名单进行范围投影）", "Read", "remote_hosts"),
                new("remote_test_connection", "对指定远程受控主机发起网络连通与认证探测，返回往返延迟(ms)", "Execute", "remote_hosts"),
                new("remote_execute_command", "在指定远程受控主机上执行非交互式 Shell 指令，获取 stdout/stderr、退出码与执行耗时", "Dangerous", "remote_hosts"),
                new("remote_list_directory", "浏览指定远程受控主机的 SFTP 目录，列出文件与子目录的名称、大小、权限与更新时间", "Read", "remote_hosts"),
                new("remote_read_file", "读取指定远程受控主机上的文本文件内容（单次读取上限 2MB）", "Read", "remote_hosts"),
                new("remote_write_file", "向指定远程受控主机写入或覆盖保存文本文件内容", "Dangerous", "remote_hosts")
            },
            ModuleCode: "remote_hosts",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "files",
            "文件系统 (Files)",
            "宿主机本地文件浏览、读取、写入与目录管理",
            new List<McpToolCatalogItem>
            {
                new("file_list_directory", "获取指定绝对路径下的文件与子目录列表", "Read", "files"),
                new("file_read_text", "读取指定文本文件的内容（保护区核心数据库文件拒绝读取）", "Read", "files"),
                new("file_write_text", "保存或覆写文本文件内容（保护区核心数据库文件拒绝写入）", "Dangerous", "files"),
                new("file_create_directory", "在指定路径创建多级目录", "Execute", "files"),
                new("file_delete", "删除文件或空目录（根目录受保护禁止删除）", "Dangerous", "files"),
                new("file_get_storage_status", "查询磁盘容量、使用率及 SMB/WebDAV/Rclone 存储挂载健康状态", "Read", "files")
            },
            ModuleCode: "files",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "transcode",
            "媒体转码 (Transcode)",
            "FFmpeg 视频转码队列、预设查询与任务管理",
            new List<McpToolCatalogItem>
            {
                new("transcode_get_capabilities", "探查系统 FFmpeg 版本及显卡硬件加速（VAAPI/NVENC/QSV）支持状态", "Read", "transcode"),
                new("transcode_list_presets", "查询已配置的音视频转码规格预设列表", "Read", "transcode"),
                new("transcode_list_jobs", "分页查询转码排队队列与历史任务执行状态", "Read", "transcode"),
                new("transcode_submit_job", "提交单个媒体文件转码任务至异步处理队列", "Execute", "transcode"),
                new("transcode_cancel_job", "取消正在排队或执行中的转码任务", "Dangerous", "transcode")
            },
            ModuleCode: "transcode",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "gateway",
            "反向代理网关 (Gateway)",
            "反向代理站点查询、启停与流量管控",
            new List<McpToolCatalogItem>
            {
                new("gateway_list_routes", "查询家庭网关中已配置的 L7 HTTP 反向代理路由与网站代理", "Read", "gateway")
            },
            ModuleCode: "gateway",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "services",
            "系统服务与运维 (Services)",
            "宿主 Systemd 单元与 Docker 容器全生命周期治理",
            new List<McpToolCatalogItem>
            {
                new("services_list", "查询宿主 Systemd 服务及 Docker 容器运行状态", "Read", "services"),
                new("systemd_action", "执行 Systemd 服务启停、重载与状态查询", "Execute", "services"),
                new("docker_action", "执行 Docker 容器生命周期启停、重启或暂停", "Execute", "services")
            },
            ModuleCode: "services",
            SupportsApi: true,
            SupportsMcp: true),

        new McpCategoryCatalog(
            "plugins",
            "插件中心与微服务 (Plugins)",
            "轻量脚本扩展与常驻微服务守护进程治理、端口转发与动作调用",
            new List<McpToolCatalogItem>
            {
                new("plugins_list", "列出所有插件（常驻微服务与轻量脚本扩展）的状态、端口、指标与启用状态", "Read", "plugins"),
                new("plugin_control", "启动、停止或重启指定的常驻插件微服务", "Execute", "plugins"),
                new("plugin_invoke", "向指定的 HTTP 插件微服务发起内部调用并返回响应结果", "Execute", "plugins"),
                new("plugin_action", "执行指定插件的自定义动作钩子（支持参数传递）", "Execute", "plugins"),
                new("plugin_get_logs", "获取指定插件进程最新的标准输出与异常错误日志", "Read", "plugins"),
                new("plugin_set_enabled", "启用或禁用指定插件（禁用时终止进程、关闭网关并暂停自愈）", "Execute", "plugins"),
                new("plugin_get_code", "查询插件的代码文件内容与文件目录列表", "Read", "plugins"),
                new("plugin_edit_code", "在线编辑插件代码/配置文件（自动备份快照）", "Dangerous", "plugins"),
                new("plugin_debug_run", "瞬态沙箱调试执行插件动作，捕获实时标准输出、标准错误与耗时", "Execute", "plugins"),
                new("notify_send", "通过 notify-center 插件发送统一通知（写入收件箱并扇出到 PushPlus/HTTP/MQTT 等渠道）", "Execute", "plugins"),
                new("notify_inbox_list", "拉取 notify-center 收件箱通知列表（支持游标分页与未读过滤）", "Read", "plugins"),
                new("notify_inbox_ack", "将 notify-center 收件箱中的通知标记为已读/未读/归档", "Execute", "plugins"),
                new("notify_channel_test", "测试 notify-center 中指定通知渠道的连通性", "Execute", "plugins"),
                new("notify_e2ee_devices", "查询 notify-center 已登记的端对端加密设备 P-256 公钥目录（不含私钥，供加密通知推送使用）", "Read", "plugins"),
                new("remote_build_list_projects", "列出 remote-build 插件中配置的远程构建项目预设", "Read", "plugins"),
                new("remote_build_list_hosts", "列出 remote-build 插件中配置的远端构建主机（脱敏）", "Read", "plugins"),
                new("remote_build_probe_host", "探测指定远端构建主机的连通性、OS/架构、磁盘余量与 Docker/SDK 就绪状态", "Execute", "plugins"),
                new("remote_build_gc", "清理（或 dry_run 预览）远端构建主机的过期历史任务与 BuildKit 缓存，自动跳过 pinned 任务", "Dangerous", "plugins"),
                new("remote_build_plan", "对指定远程构建项目执行 Dry-Run 源码同步预览、.dockerignore 对齐检查与敏感文件拦截检查", "Read", "plugins"),
                new("remote_build_start", "启动指定项目的远程构建任务（支持 idempotency_key 幂等与 wait_seconds 长轮询等待返回精简 digest）", "Execute", "plugins"),
                new("remote_build_status", "查询远程构建任务状态（默认返回 token 精简的 digest 含 nextActionHint；compact=false 返回完整记录）", "Read", "plugins"),
                new("remote_build_logs", "按游标获取远程构建任务增量日志事件（支持 after_seq / limit / errors_only）", "Read", "plugins"),
                new("remote_build_cancel", "取消正在进行的远程构建任务并优雅终止远端整个进程组", "Execute", "plugins"),
                new("remote_build_pin", "锁定或解锁指定构建任务产物（pinned=true 时免于远端 GC 清理）", "Execute", "plugins"),
                new("remote_build_exec_artifact", "在已成功 (Succeeded) 构建任务的产物上下文中执行一次透传命令（高危命令需 confirm_token，带审计与幂等）", "Dangerous", "plugins"),
                new("remote_build_debug_start", "在已成功构建任务上启动仅监听远端 127.0.0.1 的长驻远程调试会话（返回 wsPath 与 lwt-rb debug-forward 命令）", "Dangerous", "plugins"),
                new("remote_build_debug_stop", "停止远程调试会话并回收远端调试进程组", "Execute", "plugins")
            },
            ModuleCode: "plugins",
            SupportsApi: true,
            SupportsMcp: true)
    };

    public static List<McpCategoryCatalog> GetCatalog() => Categories;
}
