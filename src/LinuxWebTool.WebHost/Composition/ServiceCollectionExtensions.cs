using LinuxWebTool.WebHost.Features.Files.Services;
using LinuxWebTool.Infrastructure.Features.Scheduling.Adapters;
using LinuxWebTool.Infrastructure.Features.Workflows.Adapters;
using LinuxWebTool.WebHost.Features.Nodes;
using LinuxWebTool.WebHost.MinimalApi;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Status;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Metrics;
using LinuxWebTool.WebHost.Features.Mcp.Engine;
using LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;
using Yarp.ReverseProxy.Configuration;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;
using Microsoft.AspNetCore.OpenApi;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.OpenApi;
using System.Collections.Frozen;
using System.IO.Compression;
using System.Net;
using System.Threading.RateLimiting;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.RateLimiting;

namespace LinuxWebTool.WebHost.Composition;

public static class ServiceCollectionExtensions
{
    /// <summary>功能装配：数据库、仓储、Shell、日志、认证、调度、MVC 与 OpenAPI。</summary>
    public static WebApplicationBuilder AddApplicationServices(this WebApplicationBuilder builder)
    {
        var configuration = builder.Configuration;
        var contentRoot = builder.Environment.ContentRootPath;

        // 持久化数据根目录（SQLite / admin.json / jwt 密钥 / logs 聚合于此，Data:Directory 可改）
        var dataPaths = new DataPaths(configuration, builder.Environment);
        builder.Services.AddSingleton(dataPaths);

        // 代理节点部署模式 / 节点身份 / 局域网轻量指纹发现
        var agentNodeOptions = AgentNodeOptions.FromConfiguration(configuration);
        builder.Services.AddSingleton(agentNodeOptions);
        builder.Services.AddSingleton<AgentNodeIdentity>();
        if (agentNodeOptions.DiscoveryEnabled)
        {
            builder.Services.AddHostedService<LanDiscoveryResponderService>();
        }

        // 文件日志（程序日志 + 调试日志），相对目录锚定到数据目录
        builder.Logging.AddFileLogging(configuration, dataPaths);
        builder.Services.AddHostedService<RunDiagnosticsService>();

        // SQLite（原 CodeFirst 建表，现 DDL建表）：未显式配置连接串时落在数据目录
        var rawConnectionString = configuration.GetConnectionString("SQLite");
        var connectionString = string.IsNullOrWhiteSpace(rawConnectionString)
            ? $"Data Source={dataPaths.PathFor("linuxweb.db")}"
            : DbSetup.ResolveConnectionString(rawConnectionString, contentRoot);
        var dbFactory = DbSetup.CreateFactory(connectionString);
        DbSetup.Initialize(dbFactory);
        builder.Services.AddSingleton(dbFactory);

        // 仓储与操作日志
        builder.Services.AddSingleton<CommandStore>();
        builder.Services.AddSingleton<GroupStore>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore>();
        builder.Services.AddSingleton<ScheduleStore>();
        builder.Services.AddSingleton<WorkflowStore>();
        builder.Services.AddSingleton<ExecutionStore>();
        builder.Services.AddSingleton<OperationLogStore>();
        builder.Services.AddSingleton<BackupSyncStore>();
        builder.Services.AddSingleton<BackupSyncRecordStore>();
        builder.Services.AddSingleton<RemoteHostStore>();
        builder.Services.AddSingleton<HostCredentialProtector>();
        builder.Services.AddSingleton<ManagedNodeStore>();
        builder.Services.AddSingleton<ManagedNodeProbeService>();
        builder.Services.AddSingleton<ILanDiscoveryTransport, LanDiscoveryTransport>();
        builder.Services.AddSingleton<LanNodeScanner>();
        builder.Services.AddSingleton<ManagedNodeProxyForwarder>();
        builder.Services.AddSingleton<NodeOpsConfirmService>();
        builder.Services.AddSingleton<NodeOpsService>();
        builder.Services.AddSingleton<NodeConfigSyncArchive>();
        builder.Services.AddSingleton<NodeConfigSyncEngine>();
        builder.Services.AddSingleton<NodeConfigSyncService>();
        builder.Services.AddSingleton<RemoteHostClientFactory>();
        builder.Services.AddSingleton<RemoteHostGroupStore>();
        builder.Services.AddSingleton<RemoteTerminalSessionManager>();
        builder.Services.AddSingleton<RemoteFileSystemSessionPool>();
        builder.Services.AddSingleton(new RemoteHostProbeOptions
        {
            AliveProbeEnabled = !string.Equals(configuration["RemoteHosts:AliveProbeEnabled"], "false", StringComparison.OrdinalIgnoreCase),
            AliveProbeIntervalSeconds = ReadPositiveInt(configuration, "RemoteHosts:AliveProbeIntervalSeconds", 60),
            AliveProbeTimeoutSeconds = ReadPositiveInt(configuration, "RemoteHosts:AliveProbeTimeoutSeconds", 3),
            AliveProbeMaxConcurrency = ReadPositiveInt(configuration, "RemoteHosts:AliveProbeMaxConcurrency", 6),
            StatusCacheSeconds = ReadPositiveInt(configuration, "RemoteHosts:StatusCacheSeconds", 60),
        });
        builder.Services.AddSingleton<RemoteHostStatusService>();
        builder.Services.AddHostedService<RemoteHostProbeBackgroundService>();
        builder.Services.AddSingleton(new RemoteHostMetricsOptions
        {
            MetricsEnabled = !string.Equals(configuration["RemoteHosts:MetricsEnabled"], "false", StringComparison.OrdinalIgnoreCase),
            MetricsCacheSeconds = ReadPositiveInt(configuration, "RemoteHosts:MetricsCacheSeconds", 15),
            MetricsTimeoutSeconds = ReadPositiveInt(configuration, "RemoteHosts:MetricsTimeoutSeconds", 8),
            MetricsConnectTimeoutSeconds = ReadPositiveInt(configuration, "RemoteHosts:MetricsConnectTimeoutSeconds", 10),
            MetricsMaxConcurrency = ReadPositiveInt(configuration, "RemoteHosts:MetricsMaxConcurrency", 4),
            MetricsOutputMaxBytes = ReadPositiveInt(configuration, "RemoteHosts:MetricsOutputMaxBytes", 262144),
            NegativeCacheSeconds = ReadPositiveInt(configuration, "RemoteHosts:NegativeCacheSeconds", 10),
        });
        builder.Services.AddSingleton<RemoteHostMetricsService>();
        builder.Services.AddSingleton<IOperationLogger, OperationLogger>();
        var retentionOptions = new LogRetentionOptions
        {
            FileLogDays = ReadPositiveInt(configuration, "Retention:FileLogDays", 30),
            ExecutionHistoryDays = ReadPositiveInt(configuration, "Retention:ExecutionHistoryDays", 90),
            OperationLogDays = ReadPositiveInt(configuration, "Retention:OperationLogDays", 180),
            CleanupIntervalHours = ReadPositiveInt(configuration, "Retention:CleanupIntervalHours", 24),
        };
        builder.Services.AddSingleton(retentionOptions);
        builder.Services.AddHostedService<LogRetentionService>();

        // SMB / WebDAV / SFTP / S3 挂载管理
        builder.Services.AddSingleton<MountOperationCoordinator>();
        builder.Services.AddSingleton<SmbMountStore>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.FileFavoriteStore>();
        builder.Services.AddSingleton<SmbMountService>();
        builder.Services.AddSingleton<ISmbMountOperations>(sp => sp.GetRequiredService<SmbMountService>());
        builder.Services.AddSingleton<SmbMountRuntimeProbe>();
        builder.Services.AddSingleton<WebDavMountStore>();
        builder.Services.AddSingleton<WebDavMountService>();
        builder.Services.AddSingleton<WebDavMountProbe>();
        builder.Services.AddSingleton<RcloneMountStore>();
        builder.Services.AddSingleton<RcloneMountService>();
        builder.Services.AddSingleton<SshHostKeyProbe>();
        builder.Services.AddSingleton<MountBackendCatalog>();
        builder.Services.AddSingleton<MountStateMachineService>();
        builder.Services.AddSingleton<IMountOptionAdapter, SmbMountOptionAdapter>();
        builder.Services.AddSingleton<IMountOptionAdapter, WebDavMountOptionAdapter>();
        builder.Services.AddSingleton<IMountOptionAdapter, SftpMountOptionAdapter>();
        builder.Services.AddSingleton<IMountOptionAdapter, S3MountOptionAdapter>();
        builder.Services.AddSingleton<SmbDirectoryReader>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<MountStateMachineService>());

        // 文件管理器多目标源适配器与工厂
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Adapters.ContainerFileSystemAdapter>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Adapters.HostPiercingFileSystemAdapter>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Adapters.DockerContainerFileSystemAdapter>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Factories.FileSystemAdapterFactory>();

        // 文件搜索按需索引（独立 SQLite B-tree，单写者协调器）
        var fileSearchOptions = configuration.GetSection(FileSearchOptions.SectionName).Get<FileSearchOptions>() ?? new FileSearchOptions();
        builder.Services.AddSingleton(fileSearchOptions);
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.FileIndexCoordinator>();

        // FFmpeg 转码：预设 / 队列执行 / 监听自动转码
        TranscodePresetSeeder.Seed(dbFactory); // 内置预设播种（表为空时）
        builder.Services.AddSingleton<TranscodePresetStore>();
        builder.Services.AddSingleton<TranscodeJobStore>();
        builder.Services.AddSingleton<WatchRuleStore>();
        var transcodeOptions = configuration.GetSection(TranscodeOptions.SectionName).Get<TranscodeOptions>() ?? new TranscodeOptions();
        builder.Services.AddSingleton(transcodeOptions);
        builder.Services.AddSingleton<FfmpegLocator>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.VideoHlsStreamService>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.Chm.IChmEngineAdapter, LinuxWebTool.WebHost.Features.Files.Services.Chm.LibChmNativeAdapter>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.Chm.IChmEncodingStrategy, LinuxWebTool.WebHost.Features.Files.Services.Chm.ChmEncodingStrategy>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.Chm.IChmTocParser, LinuxWebTool.WebHost.Features.Files.Services.Chm.ChmHhcParser>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.Chm.IChmHtmlSanitizer, LinuxWebTool.WebHost.Features.Files.Services.Chm.ChmHtmlSanitizer>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Files.Services.Chm.ChmPreviewService>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.Transcode.Adapters.IRemoteTranscodeSourceProvider>(
            sp => sp.GetRequiredService<LinuxWebTool.WebHost.Features.Files.Services.VideoHlsStreamService>());
        builder.Services.AddSingleton<TranscodeQueueService>(); // WatchFolderService 依赖具体类型，须注册（同时作为 HostedService 启动）
        builder.Services.AddHostedService(sp => sp.GetRequiredService<TranscodeQueueService>());
        builder.Services.AddHostedService<WatchFolderService>();

        // Shell 执行器
        var shellOptions = configuration.GetSection(ShellOptions.SectionName).Get<ShellOptions>() ?? new ShellOptions();
        builder.Services.AddSingleton(shellOptions);
        builder.Services.AddSingleton<IShellExecutor, ShellExecutor>();

        // 系统与服务管理中枢 (Services Hub)
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.ISystemdUnitCategorizer, LinuxWebTool.Infrastructure.Features.Services.Adapters.Systemd.SystemdUnitCategorizer>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IServiceEnvironmentDetector, LinuxWebTool.Infrastructure.Features.Services.Detectors.ServiceEnvironmentDetector>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.ISystemdServiceAdapter, LinuxWebTool.Infrastructure.Features.Services.Adapters.Systemd.SystemdServiceAdapter>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IDockerEngineAdapter>(sp =>
            new LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker.DockerEngineAdapter(
                sp.GetRequiredService<IShellExecutor>(),
                sp.GetRequiredService<LinuxWebTool.Contracts.Features.Services.Contracts.IServiceEnvironmentDetector>(),
                sp.GetRequiredService<ILogger<LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker.DockerEngineAdapter>>()));
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IHighRiskConfirmService, LinuxWebTool.Application.Features.Services.HighRiskConfirmService>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.ISystemServiceConfigAdapter, LinuxWebTool.Infrastructure.Features.Services.Adapters.Config.SystemServiceConfigAdapter>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IHostOpsAdapter>(sp =>
            new LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.HostOpsAdapter(
                sp.GetRequiredService<IShellExecutor>(),
                sp.GetRequiredService<ILogger<LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.HostOpsAdapter>>(),
                dataPaths.Root));
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IDiskOpsAdapter>(sp =>
            new LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.DiskOpsAdapter(
                sp.GetRequiredService<IShellExecutor>(),
                sp.GetRequiredService<ILogger<LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.DiskOpsAdapter>>()));
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IPackageOpsAdapter>(sp =>
            new LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.PackageOpsAdapter(
                sp.GetRequiredService<IShellExecutor>(),
                sp.GetRequiredService<ILogger<LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.PackageOpsAdapter>>()));
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.INetworkOpsAdapter>(sp =>
            new LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.NetworkOpsAdapter(
                sp.GetRequiredService<IShellExecutor>(),
                sp.GetRequiredService<LinuxWebTool.Application.Features.Services.NetworkSafeModeService>(),
                sp.GetRequiredService<ILogger<LinuxWebTool.Infrastructure.Features.Services.Adapters.Host.NetworkOpsAdapter>>()));
        builder.Services.AddSingleton<LinuxWebTool.Application.Features.Services.NetworkSafeModeService>(
            _ => new LinuxWebTool.Application.Features.Services.NetworkSafeModeService(TimeProvider.System));
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.INetworkSafeModeService>(sp =>
            sp.GetRequiredService<LinuxWebTool.Application.Features.Services.NetworkSafeModeService>());
        builder.Services.AddSingleton<LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService>(sp =>
            new LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService(
                sp.GetRequiredService<LinuxWebTool.Contracts.Features.Services.Contracts.IDockerEngineAdapter>(),
                sp.GetRequiredService<ILogger<LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService>>(),
                dataPaths.PathFor("docker-image-updates.json")));
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IDockerImageUpdateScannerService>(sp =>
            sp.GetRequiredService<LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService>());
        builder.Services.AddHostedService(sp =>
            sp.GetRequiredService<LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService>());
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Services.Contracts.IServicesHubOrchestrator, LinuxWebTool.Application.Features.Services.ServicesHubOrchestrator>();

        // 插件根目录：Plugins:Root 显式配置优先，否则锚定到数据目录下的 plugins（避免 contentRoot 硬编码绕过 Data:Directory）
        var pluginsRoot = ResolvePluginsRoot(configuration, dataPaths);

        // 统一日志与 MCP 输出密钥脱敏器（借鉴 GitHub Actions ::add-mask::）
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Security.Contracts.ISecretScrubber, LinuxWebTool.Infrastructure.Features.Security.SecretScrubber>();

        // 统一插件平台中枢 (Plugin Platform: Resident Services & OneShot Extensions)
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.Plugins.PluginManager>(sp =>
        {
            // Testing 宿主默认不自启插件（等价 LWT_PLUGINS_DISABLE_AUTO_START=true），除非显式 Plugins:AutoStart=true
            var agentOptions = sp.GetRequiredService<AgentNodeOptions>();
            var suppressAutoStart =
                (builder.Environment.IsEnvironment("Testing") &&
                 !string.Equals(configuration["Plugins:AutoStart"], "true", StringComparison.OrdinalIgnoreCase)) ||
                (agentOptions.IsAgentMode && !agentOptions.EnablePlugins);

            return new LinuxWebTool.Infrastructure.Features.Plugins.PluginManager(
                contentRoot,
                pluginsRoot,
                sp.GetRequiredService<ILogger<LinuxWebTool.Infrastructure.Features.Plugins.PluginManager>>(),
                suppressAutoStart,
                sp.GetRequiredService<LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore>(),
                sp.GetRequiredService<HostCredentialProtector>(),
                sp.GetRequiredService<LinuxWebTool.Contracts.Features.Security.Contracts.ISecretScrubber>(),
                sp.GetService<IHostApplicationLifetime>());
        });
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginManager>(sp =>
            sp.GetRequiredService<LinuxWebTool.Infrastructure.Features.Plugins.PluginManager>());
        builder.Services.AddHostedService(sp =>
            sp.GetRequiredService<LinuxWebTool.Infrastructure.Features.Plugins.PluginManager>());
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.Plugins.Supervisor.PluginEventBus>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<LinuxWebTool.Infrastructure.Features.Plugins.Supervisor.PluginEventBus>());
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Plugins.Auth.PluginAuthGatewayEvaluator>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Plugins.Ingress.IIngressRoutingTable, LinuxWebTool.WebHost.Features.Plugins.Ingress.ReactiveIngressRoutingTable>();
        builder.Services.AddHostedService<LinuxWebTool.WebHost.Features.Plugins.Ingress.IngressRoutingSyncService>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Plugins.Ingress.IDuplexStreamForwarder, LinuxWebTool.WebHost.Features.Plugins.Ingress.DuplexStreamForwarder>();

        // 原生工具服务化与插件异步操作支持 (Native Tool Services & Plugins)
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.INativeProgramResolver, LinuxWebTool.Infrastructure.Features.Plugins.Adapters.NativeProgramResolver>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.ICommandBindingResolver, LinuxWebTool.Application.Features.Plugins.CommandBindingResolver>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.INativeProcessRunner, LinuxWebTool.Infrastructure.Features.Plugins.Adapters.NativeProcessRunner>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.INativeCommandExecutor, LinuxWebTool.Application.Features.Plugins.NativeCommandExecutor>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginOperationStore, LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginOperationStore>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginArtifactStore>(sp =>
            new LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginArtifactStore(dataPaths.PathFor("operations")));
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.IResidentControlClient, LinuxWebTool.Infrastructure.Features.Plugins.Adapters.ResidentControlClient>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginOperationCoordinator>(sp =>
        {
            var store = sp.GetRequiredService<LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginOperationStore>();
            var artifactStore = sp.GetRequiredService<LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginArtifactStore>();
            var executor = sp.GetRequiredService<LinuxWebTool.Contracts.Features.Plugins.Contracts.INativeCommandExecutor>();
            var pluginMgr = sp.GetRequiredService<LinuxWebTool.Contracts.Features.Plugins.Contracts.IPluginManager>();

            return new LinuxWebTool.Application.Features.Plugins.PluginOperationCoordinator(
                store,
                artifactStore,
                executor,
                pluginIdentity =>
                {
                    var pluginDir = Path.Combine(pluginsRoot, pluginIdentity);
                    return Directory.Exists(pluginDir) ? pluginDir : null;
                },
                (pluginIdentity, actionName) =>
                {
                    try
                    {
                        var plugin = pluginMgr.GetByIdAsync(pluginIdentity).GetAwaiter().GetResult();
                        return plugin?.Manifest.CustomActions.FirstOrDefault(a => a.Action == actionName);
                    }
                    catch
                    {
                        return null;
                    }
                });
        });

        // 统一执行引擎与工作流活动
        builder.Services.AddHttpClient();
        builder.Services.AddSingleton<HostCircuitBreaker>();
        builder.Services.AddSingleton<LocalCommandExecutionStrategy>();
        builder.Services.AddSingleton<RemoteSshCommandExecutionStrategy>();
        builder.Services.AddSingleton<ExecutionStrategyResolver>();
        builder.Services.AddSingleton<IWorkflowActivity, ShellCommandActivity>();
        builder.Services.AddSingleton<IWorkflowActivity, HttpWebhookActivity>();
        builder.Services.AddSingleton<IWorkflowActivity, ExtensionActionActivity>();
        builder.Services.AddSingleton<IWorkflowActivity, WorkerServiceActivity>();
        builder.Services.AddSingleton<IWorkflowActivity, NotifyCenterActivity>();
        builder.Services.AddSingleton<IWorkflowActivity, McpToolActivity>();
        builder.Services.AddSingleton<ActivityRegistry>();
        builder.Services.AddSingleton<IUnifiedExecutionEngine, UnifiedExecutionEngine>();

        // 终端 PTY 引擎与会话管理
        builder.Services.AddSingleton<IPtyEngine, LinuxWebTool.Infrastructure.Features.Terminal.Platform.CrossPlatformPtyEngine>();
        builder.Services.AddSingleton<IPtySessionManager, LinuxWebTool.Infrastructure.Features.Terminal.Platform.PtySessionManager>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.Terminal.Platform.TerminalDependencyService>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.Terminal.Platform.TerminalSessionInspector>();

        // 系统状态采集与历史采样
        var systemStatusOptions = configuration.GetSection(SystemStatusOptions.SectionName).Get<SystemStatusOptions>() ?? new SystemStatusOptions();
        builder.Services.AddSingleton(systemStatusOptions);
        builder.Services.AddSingleton<AppMetricsService>();
        builder.Services.AddSingleton<IAppMetricsService>(sp => sp.GetRequiredService<AppMetricsService>());
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.IHardwareMetricProvider, LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.NvidiaSmiProvider>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.IHardwareMetricProvider, LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.HwmonProvider>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.IHardwareMetricProvider, LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.ThermalZoneProvider>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.CachedHardwareMetricProvider>(sp =>
        {
            var cached = new LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.CachedHardwareMetricProvider(
                sp.GetServices<LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.IHardwareMetricProvider>(),
                TimeSpan.FromSeconds(Math.Clamp(systemStatusOptions.HardwareMetricsCacheSeconds, 2, 300)));
            cached.Enabled = systemStatusOptions.HardwareMetricsEnabled;
            return cached;
        });
        builder.Services.AddHostedService<LinuxWebTool.Infrastructure.Features.SystemInfo.Platform.HardwareMetricWarmupService>();
        builder.Services.AddSingleton<ISystemStatusProvider, SystemStatusProvider>();
        builder.Services.AddSingleton<DiskStatusCache>();
        builder.Services.AddSingleton<IDiskStatusCache>(sp => sp.GetRequiredService<DiskStatusCache>());
        builder.Services.AddSingleton<SystemStatusStore>();
        builder.Services.AddSingleton<SystemStatusDiskStore>();
        builder.Services.AddSingleton<SystemStatusNetStore>();
        builder.Services.AddSingleton<SystemStatusProcessStore>();
        builder.Services.AddHostedService<DiskStatusCacheService>();
        builder.Services.AddHostedService<SystemStatusSampleService>();

        // 本地无损热更新与容器内免换镜像升级
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.SelfUpdate.Contracts.IActiveRequestTracker, LinuxWebTool.Infrastructure.Features.SelfUpdate.ActiveRequestTracker>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.SelfUpdate.Contracts.IActiveWorkloadService, LinuxWebTool.Infrastructure.Features.SelfUpdate.ActiveWorkloadService>();
        builder.Services.AddSingleton<LinuxWebTool.Infrastructure.Features.SelfUpdate.IGitHubReleaseUpdateClient, LinuxWebTool.Infrastructure.Features.SelfUpdate.GitHubReleaseUpdateClient>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.SelfUpdate.Contracts.ISelfUpdateService, LinuxWebTool.Infrastructure.Features.SelfUpdate.SelfUpdateService>();
        builder.Services.AddHostedService<LinuxWebTool.Infrastructure.Features.SelfUpdate.SelfUpdateActivationWorker>();

        // 认证：单管理员 + JWT（凭据在启动阶段即初始化，见 StartupInitializerService）
        var jwtIssuer = new JwtIssuer(configuration, dataPaths);
        builder.Services.AddSingleton(jwtIssuer);
        builder.Services.AddSingleton<AdminCredentialService>();
        builder.Services.AddSingleton<TokenRevocationService>();
        builder.Services.AddSingleton<ResourceTicketService>();
        builder.Services.AddHostedService<StartupInitializerService>();

        // 受信任反向代理头解析：默认仅信任回环地址，防止公网直连伪造 X-Forwarded-For / X-Forwarded-Proto
        builder.Services.Configure<ForwardedHeadersOptions>(options =>
        {
            options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
            options.ForwardLimit = 2;
            var trustedCidrs = configuration["ReverseProxy:TrustedCidrs"];
            if (!string.IsNullOrWhiteSpace(trustedCidrs))
            {
                foreach (var entry in trustedCidrs.Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    if (System.Net.IPNetwork.TryParse(entry, out var net))
                    {
                        options.KnownIPNetworks.Add(net);
                    }
                    else if (IPAddress.TryParse(entry, out var ip))
                    {
                        options.KnownProxies.Add(ip);
                    }
                }
            }
        });

        // 内置限流策略：保护登录与改密端点免受高频并发爆破
        builder.Services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.OnRejected = async (ctx, ct) =>
            {
                ctx.HttpContext.Response.ContentType = "application/json; charset=utf-8";
                await ctx.HttpContext.Response.WriteAsJsonAsync(
                    new MessageResponse("请求过于频繁，请稍后再试"),
                    AppJsonSerializerContext.Default.MessageResponse,
                    contentType: null,
                    cancellationToken: ct);
            };
            options.AddPolicy("auth-strict", httpContext =>
            {
                var ip = httpContext.GetClientIp();
                return RateLimitPartition.GetFixedWindowLimiter(
                    partitionKey: string.IsNullOrWhiteSpace(ip) ? "unknown" : ip,
                    factory: _ => new FixedWindowRateLimiterOptions
                    {
                        PermitLimit = 60,
                        Window = TimeSpan.FromMinutes(5),
                        QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
                        QueueLimit = 0,
                        AutoReplenishment = true,
                    });
            });
        });

        builder.Services
            .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
            .AddJwtBearer(options =>
            {
                options.MapInboundClaims = false;
                options.TokenValidationParameters = jwtIssuer.BuildValidationParameters();
                options.Events = new JwtBearerEvents
                {
                    OnMessageReceived = context =>
                    {
                        // 1. AgentMaster 身份已由前置 AgentModeGateMiddleware 建立，跳过 JWT 解析
                        if (context.HttpContext.Items.ContainsKey(AgentModeGateMiddleware.InvokedItemKey))
                        {
                            context.NoResult();
                            return Task.CompletedTask;
                        }

                        var authHeader = context.Request.Headers.Authorization.ToString().Trim();
                        var hasBearer = authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase);

                        // 2. Bearer lwt_live_... 为 API Key，跳过 JWT 验签避免无谓异常与日志开销
                        if (hasBearer && authHeader["Bearer ".Length..].TrimStart().StartsWith("lwt_", StringComparison.OrdinalIgnoreCase))
                        {
                            context.NoResult();
                            return Task.CompletedTask;
                        }

                        // 3. /plugins/* 路径下 Authorization 可能是上游第三方应用自身令牌（如 CloudCLI / OpenWebUI），
                        // 优先采用平台 HttpOnly Cookie lwt_token；未提供时再回退读取 Authorization。
                        var cookieToken = context.Request.Cookies["lwt_token"];
                        if (context.Request.Path.StartsWithSegments("/plugins") && !string.IsNullOrWhiteSpace(cookieToken))
                        {
                            context.Token = cookieToken.Trim();
                            context.HttpContext.Items["LwtAuthFromCookie"] = true;
                            return Task.CompletedTask;
                        }

                        // 4. 全站（含 /api/*、WebSocket 终端、HLS 切片）无 Bearer 头时统一回退读取 HttpOnly Cookie，
                        // 彻底废除 URL Query (?token= / ?access_token= / ?lwt_token=) 长效 JWT 传参。
                        if (!hasBearer && !string.IsNullOrWhiteSpace(cookieToken))
                        {
                            context.Token = cookieToken.Trim();
                            context.HttpContext.Items["LwtAuthFromCookie"] = true;
                        }

                        return Task.CompletedTask;
                    },
                    OnTokenValidated = context =>
                    {
                        var adminCred = context.HttpContext.RequestServices.GetRequiredService<AdminCredentialService>();
                        var revocation = context.HttpContext.RequestServices.GetRequiredService<TokenRevocationService>();
                        var userName = context.Principal?.FindFirst("sub")?.Value;
                        var stamp = context.Principal?.FindFirst(JwtClaimNames.Stamp)?.Value;
                        var jti = context.Principal?.FindFirst(JwtClaimNames.Jti)?.Value;

                        if (string.IsNullOrEmpty(userName) ||
                            !string.Equals(userName, adminCred.Account.UserName, StringComparison.Ordinal) ||
                            !adminCred.ValidateSecurityStamp(stamp) ||
                            revocation.IsRevoked(jti))
                        {
                            context.Fail("Token 凭据已失效、已退出或已变更");
                            return Task.CompletedTask;
                        }

                        var fromCookie = context.HttpContext.Items.TryGetValue("LwtAuthFromCookie", out var fc) && fc is true;
                        context.HttpContext.Features.Set(new CallerIdentity(
                            CallerKind.AdminSession,
                            userName,
                            userName,
                            stamp,
                            jti,
                            null,
                            fromCookie,
                            ApiScopes.KnownSet,
                            ResourceBoundary.Unrestricted));
                        return Task.CompletedTask;
                    }
                };
            });
        builder.Services.AddAuthorization();
        builder.Services.AddAntiforgery();

        // APIKey 认证与权限矩阵 & 安全策略引擎
        builder.Services.AddSingleton<ApiKeyStore>();
        builder.Services.AddSingleton<ApiKeyService>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Security.Contracts.ISecurityPolicyTemplateStore, LinuxWebTool.Infrastructure.Features.Security.Policies.SecurityPolicyTemplateStore>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Security.Contracts.ISecurityPolicyEngine, LinuxWebTool.Infrastructure.Features.Security.Policies.SecurityPolicyEngine>();

        // FRP 内网穿透反向隧道（HTTP-over-WebSocket，统一由 FrpTunnelManager 调度管理）
        builder.Services.AddSingleton<FrpTunnelConfigStore>();
        builder.Services.AddSingleton<FrpTunnelLineStore>();
        builder.Services.AddSingleton<FrpTunnelManager>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<FrpTunnelManager>());

        // MCP (Model Context Protocol) 核心分发引擎与领域策略提供者
        builder.Services.AddSingleton<IMcpToolProvider, CommandMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, WorkflowMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, TerminalMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, ScheduleMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, FileMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, TranscodeMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, GatewayMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, RemoteHostMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, ServicesMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, PluginsMcpToolProvider>();
        builder.Services.AddSingleton<IMcpToolProvider, DynamicPluginMcpToolProvider>();
        builder.Services.AddSingleton<McpServerEngine>();
        builder.Services.AddSingleton<LinuxWebTool.Contracts.Features.Mcp.Contracts.IMcpToolDispatcher, McpServerEngineDispatcher>();

        // EasyTier 虚拟组网管理器与内核宿主
        builder.Services.AddSingleton<EasyTierNodeStore>();
        builder.Services.AddSingleton<EasyTierHostSupervisor>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<EasyTierHostSupervisor>());
        builder.Services.AddSingleton<EasyTierNodeManager>();
        builder.Services.AddSingleton<IEasyTierManager>(sp => sp.GetRequiredService<EasyTierNodeManager>());
        builder.Services.AddHostedService(sp => sp.GetRequiredService<EasyTierNodeManager>());

        // 家庭智能网关（YARP L7 反向代理、即席网站代理、L4 TCP/UDP 转发）
        builder.Services.AddSingleton<GatewayStore>();
        builder.Services.AddSingleton<WebsiteAllowList>();
        builder.Services.AddSingleton<WebsiteProxyTransformProvider>();
        builder.Services.AddSingleton<DatabaseProxyConfigProvider>();
        builder.Services.AddSingleton<IProxyConfigProvider>(sp => sp.GetRequiredService<DatabaseProxyConfigProvider>());
        builder.Services.AddHttpForwarder();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Plugins.Gateway.PluginSubpathForwarder>();
        builder.Services.AddSingleton<LinuxWebTool.WebHost.Features.Plugins.Gateway.PluginEntryBootstrapper>();
        builder.Services.AddReverseProxy().AddTransforms<WebsiteProxyTransformProvider>();
        builder.Services.AddSingleton<TcpProxyEngine>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<TcpProxyEngine>());
        builder.Services.AddSingleton<UdpProxyEngine>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<UdpProxyEngine>());

        // Quartz 定时调度
        builder.Services.AddScheduling();
        builder.Services.AddBackupSync();

        // MVC + OpenAPI（AOT 兼容，替代 Swashbuckle）
        builder.Services.AddAutoControllers();
        
        builder.Services.ConfigureHttpJsonOptions(options =>
        {
            options.SerializerOptions.TypeInfoResolverChain.Insert(0, AppJsonSerializerContext.Default);
        });
        builder.Services.AddHttpContextAccessor();

        builder.Services.AddResponseCompression(options =>
        {
            options.EnableForHttps = true;
            options.Providers.Add<BrotliCompressionProvider>();
            options.Providers.Add<GzipCompressionProvider>();
            options.MimeTypes = ResponseCompressionDefaults.MimeTypes
                .Concat(new[]
                {
                    "application/javascript",
                    "text/javascript",
                    "text/css",
                    "application/json",
                    "image/svg+xml",
                })
                .Where(type => !string.Equals(type, "text/event-stream", StringComparison.OrdinalIgnoreCase))
                .Distinct(StringComparer.OrdinalIgnoreCase);
        });
        builder.Services.Configure<BrotliCompressionProviderOptions>(options =>
            options.Level = CompressionLevel.Fastest);
        builder.Services.Configure<GzipCompressionProviderOptions>(options =>
            options.Level = CompressionLevel.Fastest);

        return builder;
    }

    private static int ReadPositiveInt(IConfiguration configuration, string key, int fallback) =>
        int.TryParse(configuration[key], out var value) && value > 0 ? value : fallback;

    /// <summary>
    /// 解析插件根目录：<c>Plugins:Root</c>（绝对或相对数据目录）优先，其次 <c>{DataPaths.Root}/plugins</c>。
    /// 相对路径锚定到数据根目录，确保 <c>Data:Directory</c> 不会被绕过。
    /// </summary>
    internal static string ResolvePluginsRoot(IConfiguration configuration, DataPaths dataPaths)
    {
        var configured = configuration["Plugins:Root"];
        if (!string.IsNullOrWhiteSpace(configured))
        {
            return dataPaths.Resolve(configured);
        }
        return Path.Combine(dataPaths.Root, "plugins");
    }
}

/// <summary>为 OpenAPI 文档注入 JWT Bearer 安全方案。</summary>
internal sealed class BearerSecuritySchemeTransformer : IOpenApiDocumentTransformer
{
    public Task TransformAsync(OpenApiDocument document, OpenApiDocumentTransformerContext context, CancellationToken cancellationToken)
    {
        document.Components ??= new OpenApiComponents();
        document.Components.SecuritySchemes ??= new Dictionary<string, IOpenApiSecurityScheme>();
        document.Components.SecuritySchemes["Bearer"] = new OpenApiSecurityScheme
        {
            Type = SecuritySchemeType.Http,
            Scheme = "bearer",
            BearerFormat = "JWT",
            Description = "粘贴 /api/Auth/Login 返回的 Token",
        };
        return Task.CompletedTask;
    }
}
