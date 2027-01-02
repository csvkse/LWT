// 端点常量与本地存储键 —— API 路径字符串仅允许出现在本文件（前端架构门禁 rule FE-API-OWNERSHIP）
export const API_BASE = `${typeof window !== 'undefined' ? window.location.origin : ''}/api`;
export const LS_KEYS = {
  user: 'lwt_user',
  activeNode: 'lwt_active_node',
};
// 当前操作节点路由态（由 store/activeNode.js 同步），供请求层与 WebSocket URL 透明改写复用。
let activeNodeRoute = null;
export const setActiveNodeRoute = (node) => {
  const id = node && typeof node === 'object' ? String(node.id || '').trim() : '';
  activeNodeRoute = id ? {
    id, name: String(node.name || node.nodeId || id), endpoint: String(node.endpoint || ''),
    mode: String(node.mode || 'agent'), version: String(node.version || node.lastVersion || ''),
  } : null;
};
export const getActiveNodeRoute = () => activeNodeRoute;
export const isLocalOnlyApiPath = (originalPath) => /^\/api\/(?:Auth|Nodes)(?:\/|$)/i.test(String(originalPath || ''));
// 业务路径解析：本机模式返回 null 保留 API_BASE 拼接；远程模式重写 /api/... 与小写 /plugins/... 反代前缀；/Plugins 控制面须拼 /api。
export const resolveRequestPath = (url, node) => {
  const raw = String(url || '');
  const rootScoped = (p) => /^\/api(?:\/|$)/i.test(p) || /^\/plugins\//.test(p);
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(raw)) return raw;
  const qi = raw.indexOf('?');
  const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
  const query = qi >= 0 ? raw.slice(qi) : '';
  if (!node || !node.id) return rootScoped(pathname) ? pathname + query : null;
  let original = pathname;
  if (!rootScoped(original)) original = '/api' + (original.startsWith('/') ? original : '/' + original);
  if (isLocalOnlyApiPath(original)) return original + query;
  return `/api/Nodes/${encodeURIComponent(node.id)}/proxy${original}${query}`;
};
export const buildActiveNodeWsUrl = (fullPath) => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const resolved = resolveRequestPath(fullPath, activeNodeRoute);
  const target = resolved === null ? fullPath : resolved;
  return protocol + '//' + window.location.host + target;
};
export const API = {
  auth: {
    login: '/Auth/Login',
    logout: '/Auth/Logout',
    check: '/Auth/Check',
    renew: '/Auth/Renew',
    ticket: '/Auth/Ticket',
    changeCredential: '/Auth/ChangeCredential',
  },
  commands: {
    list: '/Commands',
    item: (id) => `/Commands/${id}`,
    execute: (id) => `/Commands/${id}/Execute`,
    quick: '/Commands/QuickExecute',
    batchExecute: '/Commands/BatchExecute',
    history: (id) => `/Commands/${id}/History`,
  },
  groups: {
    list: '/Groups',
    item: (id) => `/Groups/${id}`,
  },
  schedules: {
    list: '/Schedules',
    mcpTools: '/Schedules/McpTools',
    item: (id) => `/Schedules/${id}`,
    toggle: (id) => `/Schedules/${id}/Toggle`,
    runNow: (id) => `/Schedules/${id}/RunNow`,
    records: (id) => `/Schedules/${id}/Records`,
  },
  history: {
    list: '/History',
    clear: '/History',
  },
  logs: {
    operations: '/Logs/Operations',
    files: '/Logs/Files',
    file: (name) => `/Logs/Files/${encodeURIComponent(name)}`,
  },
  overview: '/Overview',
  systemStatus: {
    current: '/SystemStatus',
    history: '/SystemStatus/History',
    resourceHistory: '/SystemStatus/ResourceHistory',
  },
  selfUpdate: {
    status: '/SelfUpdate/status',
    workloads: '/SelfUpdate/workloads',
    checkRelease: '/SelfUpdate/check-release',
    stageRelease: '/SelfUpdate/stage-release',
    stageLocal: '/SelfUpdate/stage-local',
    activate: '/SelfUpdate/activate',
    cancelPending: '/SelfUpdate/cancel-pending',
    rollback: '/SelfUpdate/rollback',
    slots: '/SelfUpdate/slots',
  },
  smbMounts: {
    list: '/SmbMounts',
    support: '/SmbMounts/Support',
    item: (id) => `/SmbMounts/${id}`,
    mount: (id) => `/SmbMounts/${id}/Mount`,
    unmount: (id) => `/SmbMounts/${id}/Unmount`,
  },
  webDavMounts: {
    list: '/WebDavMounts',
    support: '/WebDavMounts/Support',
    item: (id) => `/WebDavMounts/${id}`,
    mount: (id) => `/WebDavMounts/${id}/Mount`,
    unmount: (id) => `/WebDavMounts/${id}/Unmount`,
  },
  rcloneMounts: {
    list: '/RcloneMounts',
    support: '/RcloneMounts/Support',
    item: (id) => `/RcloneMounts/${id}`,
    mount: (id) => `/RcloneMounts/${id}/Mount`,
    unmount: (id) => `/RcloneMounts/${id}/Unmount`,
    probeHostKey: '/RcloneMounts/ProbeHostKey',
    testConnection: '/RcloneMounts/TestConnection',
  },
  mountTasks: { item: (id) => `/MountTasks/${id}` },
  mounts: {
    optionSchemas: '/Mounts/OptionSchemas',
  },
  files: {
    list: '/Files',
    content: '/Files/Content',
    download: '/Files/Download',
    thumbnail: '/Files/Thumbnail',
    hlsSession: '/Files/Hls/Session', hlsStream: '/Files/Hls/Stream', hlsDiagnostics: '/Files/Hls/Diagnostics',
    mediaTracks: '/Files/MediaTracks', mediaSubtitle: '/Files/MediaSubtitle',
    archive: '/Files/Archive', archiveEntry: '/Files/ArchiveEntry',
    copy: '/Files/Copy', move: '/Files/Move', link: '/Files/Link', extract: '/Files/Extract', compress: '/Files/Compress',
    properties: '/Files/Properties', calcSize: '/Files/Properties/CalcSize', checksum: '/Files/Properties/Checksum', permissions: '/Files/Properties/Permissions',
    epubMeta: '/Files/EpubMeta', epubChapter: '/Files/EpubChapter', epubAsset: '/Files/EpubAsset', chmMeta: '/Files/ChmMeta', chmTopic: '/Files/ChmTopic', chmAsset: '/Files/ChmAsset',
    mkdir: '/Files/Mkdir',
    rename: '/Files/Rename',
    remove: () => '/Files',
    upload: () => '/Files/Upload',
    favorites: '/Files/Favorites',
    search: '/Files/Search',
    indexStatus: '/Files/Index/Status', indexEnsure: '/Files/Index/Ensure', indexClear: '/Files/Index',
  },
  terminal: {
    support: '/Terminal/Support',
    sessions: '/Terminal/Sessions',
    session: (id) => '/Terminal/Sessions/' + encodeURIComponent(id),
    attachment: (id) => '/Terminal/Sessions/' + encodeURIComponent(id) + '/Attachment',
    changeDirectory: (id) => '/Terminal/Sessions/' + encodeURIComponent(id) + '/ChangeDirectory',
    sessionProcesses: (id) => '/Terminal/Sessions/' + encodeURIComponent(id) + '/Processes', sessionNetwork: (id) => '/Terminal/Sessions/' + encodeURIComponent(id) + '/Network',
    ws: (id, ticket, after = 0) => buildActiveNodeWsUrl(`/api/terminal/ws/${encodeURIComponent(id)}?v=2&ticket=${encodeURIComponent(ticket)}&after=${encodeURIComponent(after)}`),
  },
  transcode: {
    jobs: '/Transcode/Jobs',
    jobCancel: (id) => `/Transcode/Jobs/${id}/Cancel`,
    jobRetry: (id) => `/Transcode/Jobs/Retry/${id}`,
    jobClearFinished: '/Transcode/Jobs/ClearFinished',
    submit: '/Transcode/Submit',
    presets: '/Transcode/Presets',
    presetItem: (id) => `/Transcode/Presets/${id}`,
    presetExport: '/Transcode/Presets/Export',
    presetImport: '/Transcode/Presets/Import',
    watchRules: '/Transcode/WatchRules',
    watchRuleItem: (id) => `/Transcode/WatchRules/${id}`,
    watchRuleToggle: (id) => `/Transcode/WatchRules/${id}/Toggle`,
    detectFfmpeg: '/Transcode/DetectFfmpeg', remoteConfig: '/Transcode/RemoteConfig', remoteConfigTest: '/Transcode/RemoteConfig/Test', remoteConfigAutoSetup: '/Transcode/RemoteConfig/AutoSetup',
  },
  nodes: {
    list: '/Nodes', self: '/Nodes/self', selfAgentConfig: '/Nodes/self/agent-config', selfMode: '/Nodes/self/mode', selfMaintenance: '/Nodes/self/maintenance', selfToken: '/Nodes/self/token', selfTokenRotate: '/Nodes/self/token/rotate', scan: '/Nodes/scan', scanStream: '/api/Nodes/scan/stream', probeAll: '/Nodes/probe-all',
    item: (id) => `/Nodes/${encodeURIComponent(id)}`, probe: (id) => `/Nodes/${encodeURIComponent(id)}/probe`,
    opsSummary: (id) => `/Nodes/${encodeURIComponent(id)}/ops/summary`, opsPrepare: (id) => `/Nodes/${encodeURIComponent(id)}/ops/prepare`,
    opsRotateToken: (id) => `/Nodes/${encodeURIComponent(id)}/ops/rotate-token`, opsSwitchMode: (id) => `/Nodes/${encodeURIComponent(id)}/ops/switch-mode`,
    opsMaintenance: (id) => `/Nodes/${encodeURIComponent(id)}/ops/maintenance`, opsRestart: (id) => `/Nodes/${encodeURIComponent(id)}/ops/restart`,
    opsPushKernel: (id) => `/Nodes/${encodeURIComponent(id)}/ops/push-kernel`, opsPullKernel: (id) => `/Nodes/${encodeURIComponent(id)}/ops/pull-kernel`,
    opsUpgradeRelease: (id) => `/Nodes/${encodeURIComponent(id)}/ops/upgrade-release`, opsRollback: (id) => `/Nodes/${encodeURIComponent(id)}/ops/rollback`,
    configSyncLocalCatalog: '/Nodes/config-sync/local-catalog', configSyncRemoteCatalog: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/remote-catalog`, configSyncPreview: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/preview`, configSyncApply: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/apply`,
    configSyncSnapshots: (id, d) => `/Nodes/${encodeURIComponent(id)}/config-sync/snapshots${d ? `?direction=${encodeURIComponent(d)}` : ''}`, configSyncRollback: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/rollback`, configSyncRuntimeStream: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/runtime-stream`,
  },
  apiKeys: {
    list: '/ApiKeys',
    create: '/ApiKeys',
    update: (id) => `/ApiKeys/${id}`,
    delete: (id) => `/ApiKeys/${id}`,
    toggle: (id) => `/ApiKeys/${id}/Toggle`,
    clone: (id) => `/ApiKeys/${id}/Clone`,
    mcpCatalog: '/ApiKeys/McpCatalog',
  },
  securityPolicies: {
    templates: '/SecurityPolicies/Templates',
    templateItem: (id) => `/SecurityPolicies/Templates/${id}`,
    simulate: '/SecurityPolicies/Simulate',
    capabilities: '/SecurityPolicies/Capabilities',
  },
  frp: {
    lines: '/FrpTunnel/Lines',
    lineItem: (id) => `/FrpTunnel/Lines/${id}`,
    lineStart: (id) => `/FrpTunnel/Lines/${id}/Start`,
    lineStop: (id) => `/FrpTunnel/Lines/${id}/Stop`,
    lineLogs: (id) => `/FrpTunnel/Lines/${id}/Logs`,
    config: '/FrpTunnel/Config',
    status: '/FrpTunnel/Status',
    start: '/FrpTunnel/Start',
    stop: '/FrpTunnel/Stop',
    logs: '/FrpTunnel/Logs',
  },
  gateway: {
    routes: '/Gateway/Routes',
    routeItem: (id) => `/Gateway/Routes/${id}`,
    clusters: '/Gateway/Clusters',
    clusterItem: (id) => `/Gateway/Clusters/${id}`,
    websites: '/Gateway/Websites',
    websiteItem: (id) => `/Gateway/Websites/${id}`,
    tcpRoutes: '/Gateway/TcpRoutes',
    tcpRouteItem: (id) => `/Gateway/TcpRoutes/${id}`,
    testTarget: '/Gateway/TcpRoutes/TestTarget',
  },
  easytier: {
    nodes: '/EasyTier/Nodes',
    nodeItem: (id) => `/EasyTier/Nodes/${id}`,
    patchConfig: (id) => `/EasyTier/Nodes/${id}/Config`,
    nodeStart: (id) => `/EasyTier/Nodes/${id}/Start`,
    nodeStop: (id) => `/EasyTier/Nodes/${id}/Stop`,
    availablePort: '/EasyTier/AvailablePort',
    engineStatus: '/EasyTier/Engine/Status',
    engineUpgrade: '/EasyTier/Engine/Upgrade',
    githubRelease: '/EasyTier/Engine/Releases',
    installGitHub: '/EasyTier/Engine/InstallGitHub',
  },
  backupSync: {
    tasks: '/BackupSync/Tasks', importTaskExcludes: (id) => `/BackupSync/Tasks/${id}/Excludes/Import`, exportTaskExcludes: (id) => `/BackupSync/Tasks/${id}/Excludes/Export`,
    taskItem: (id) => `/BackupSync/Tasks/${id}`,
    taskRun: (id) => `/BackupSync/Tasks/${id}/Run`,
    taskResume: (id) => `/BackupSync/Tasks/${id}/Resume`,
    taskCancel: (id) => `/BackupSync/Tasks/${id}/Cancel`,
    snapshots: (id) => `/BackupSync/Tasks/${id}/Snapshots`,
    snapshotFiles: (id, snapshotId) => `/BackupSync/Tasks/${id}/Snapshots/${snapshotId}/Files`,
    snapshotRestore: (id, snapshotId) => `/BackupSync/Tasks/${id}/Snapshots/${snapshotId}/Restore`,
    snapshotPin: (id, snapshotId) => `/BackupSync/Tasks/${id}/Snapshots/${snapshotId}/Pin`,
    batchDeletePreview: '/BackupSync/Snapshots/BatchDeletePreview',
    batchDelete: '/BackupSync/Snapshots/BatchDelete',
    prunePreview: (id) => `/BackupSync/Tasks/${id}/PrunePreview`,
    pruneExecute: (id) => `/BackupSync/Tasks/${id}/PruneExecute`,
    cronPreview: '/BackupSync/CronPreview',
    taskProgress: (id) => `/BackupSync/Tasks/${id}/Progress`,
    records: '/BackupSync/Records',
    probeExcludes: '/BackupSync/ProbeExcludes', previewExcludeImport: '/BackupSync/Excludes/PreviewImport', testExcludeRule: '/BackupSync/Excludes/Test', exportExcludes: '/BackupSync/Excludes/Export',
    clearRecords: '/BackupSync/Records/Clear',
  },
  workflows: {
    list: '/Workflows',
    item: (id) => `/Workflows/${id}`,
    toggle: (id) => `/Workflows/${id}/Toggle`,
    run: (id) => `/Workflows/${id}/Run`,
    history: (id) => `/Workflows/${id}/History`,
  },
  remoteHosts: {
    list: '/RemoteHosts',
    item: (id) => `/RemoteHosts/${id}`,
    test: '/RemoteHosts/Test',
    testHost: (id) => `/RemoteHosts/${id}/Test`,
    testBatch: '/RemoteHosts/TestBatch', groups: '/RemoteHosts/Groups', group: (id) => `/RemoteHosts/Groups/${id}`,
    sort: '/RemoteHosts/Sort', metrics: (id) => `/RemoteHosts/${id}/Metrics`, metricsBatch: '/RemoteHosts/Metrics',
    probeKey: '/RemoteHosts/ProbeKey', terminalSession: (id) => `/RemoteHosts/${id}/Terminal/Session`,
    closeTerminalSession: (id, sessionId) => `/RemoteHosts/${id}/Terminal/Session/${sessionId}`,
    terminalExec: (id) => `/RemoteHosts/${id}/Terminal/Exec`,
    files: (id) => `/RemoteHosts/${id}/Files`,
    fileContent: (id) => `/RemoteHosts/${id}/Files/Content`,
    fileAction: (id) => `/RemoteHosts/${id}/Files/Action`,
    fileUpload: (id, path) => `/RemoteHosts/${id}/Files/Upload?path=${encodeURIComponent(path || '/')}`,
    fileDownload: (id, path) => `/RemoteHosts/${id}/Files/Download?path=${encodeURIComponent(path)}`,
    ws: (id, sessionId) => buildActiveNodeWsUrl(`/api/remote-hosts/${encodeURIComponent(id)}/terminal/ws/${encodeURIComponent(sessionId)}`), wsV2: (id, sessionId) => buildActiveNodeWsUrl(`/api/remote-hosts/${encodeURIComponent(id)}/terminal/ws/${encodeURIComponent(sessionId)}`) + '?v=2',
  },
  services: {
    environment: '/Services/Environment',
    systemdUnits: (keyword, state, type, category, scope) => {
      const params = new URLSearchParams();
      if (keyword) params.set('keyword', keyword);
      if (state && state !== 'all') params.set('state', state);
      if (type && type !== 'all') params.set('type', type);
      if (category && category !== 'all') params.set('category', category);
      if (scope && scope !== 'all') params.set('scope', scope);
      const qs = params.toString();
      return `/Services/Systemd/Units${qs ? '?' + qs : ''}`;
    },
    systemdAction: '/Services/Systemd/Action',
    systemdJournal: (unit, lines = 100) => `/Services/Systemd/Journal?unit=${encodeURIComponent(unit || '')}&lines=${lines || 100}`,
    systemdUnitFile: (unit) => `/Services/Systemd/UnitFile?unit=${encodeURIComponent(unit || '')}`,
    dockerContainers: (all = true) => `/Services/Docker/Containers?all=${Boolean(all)}`,
    dockerContainerInspect: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Inspect`,
    dockerContainerExec: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Exec`,
    dockerAction: '/Services/Docker/Action',
    dockerLogs: (containerId, tail = 200) => `/Services/Docker/Logs?containerId=${encodeURIComponent(containerId || '')}&tail=${tail || 200}`,
    dockerImages: '/Services/Docker/Images',
    dockerDiskUsage: '/Services/Docker/DiskUsage',
    dockerPrune: '/Services/Docker/Prune',
    opsPrepare: '/Services/ops/prepare',
    dockerInspect: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Inspect`,
    dockerResources: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Resources`,
    dockerRecreate: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Recreate`,
    dockerUpgrade: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Upgrade`,
    dockerImageUpdates: '/Services/docker/image-updates',
    dockerImageUpdateScan: '/Services/docker/image-updates/scan',
    dockerImageUpdateSchedule: '/Services/docker/image-updates/schedule',
    hostInfo: '/Services/host/info',
    hostHostname: '/Services/host/hostname',
    hostTimezone: '/Services/host/timezone',
    hostSysctl: '/Services/host/sysctl',
    processDetail: (pid) => `/Services/processes/${encodeURIComponent(pid)}/detail`,
    processSignal: (pid) => `/Services/processes/${encodeURIComponent(pid)}/signal`,
    processRenice: (pid) => `/Services/processes/${encodeURIComponent(pid)}/renice`,
    memoryState: '/Services/memory/state',
    memorySwappiness: '/Services/memory/swappiness',
    memoryDropCaches: '/Services/memory/drop-caches',
    memorySwapfile: '/Services/memory/swapfile',
    cpuGovernor: '/Services/cpu/governor',
    proxyConfig: '/Services/proxy/config',
    proxyTest: '/Services/proxy/test',
    sshConfig: '/Services/Config/Ssh',
    sambaConfig: '/Services/Config/Samba',
    sambaShares: '/Services/Config/Samba/Shares',
    sambaSessions: '/Services/Config/Samba/Sessions',
    sambaUsers: '/Services/Config/Samba/Users',
    sambaUserPassword: '/Services/Config/Samba/Users/Password',
    sambaInstall: '/Services/Config/Samba/Install',
    networkConfig: '/Services/Config/Network',
    dnsConfig: '/Services/Config/Dns',
    firewallConfig: '/Services/Config/Firewall',
    firewallRule: '/Services/Config/Firewall/Rule',
    disksTopology: '/Services/disks/topology',
    diskSmart: (dev) => `/Services/disks/${encodeURIComponent(dev || '')}/smart`,
    diskMountToggle: '/Services/disks/mount-toggle',
    diskPartition: '/Services/disks/partition',
    diskFormat: '/Services/disks/format',
    packagesStatus: '/Services/packages/status',
    packagesList: ({ query, filter, limit, offset } = {}) => {
      const params = new URLSearchParams();
      if (query) params.set('query', query);
      if (filter && filter !== 'all') params.set('filter', filter);
      if (limit != null) params.set('limit', String(limit));
      if (offset != null) params.set('offset', String(offset));
      const qs = params.toString();
      return `/Services/packages/list${qs ? '?' + qs : ''}`;
    },
    packagesAction: '/Services/packages/action',
    networkInterfaces: '/Services/network/interfaces',
    networkApply: '/Services/network/apply',
    networkPending: '/Services/network/pending',
    networkConfirmCommit: '/Services/network/confirm-commit',
    networkRevertNow: '/Services/network/revert-now',
  },
  plugins: {
    list: (profile, keyword) => {
      const params = new URLSearchParams();
      if (profile && profile !== 'all') params.set('profile', profile);
      if (keyword) params.set('search', keyword);
      const qs = params.toString();
      return `/Plugins${qs ? '?' + qs : ''}`;
    },
    item: (id) => `/Plugins/${encodeURIComponent(id)}`,
    config: (id) => `/Plugins/${encodeURIComponent(id)}/Config`,
    start: (id) => `/Plugins/${encodeURIComponent(id)}/Start`,
    stop: (id, manual = true) => `/Plugins/${encodeURIComponent(id)}/Stop?manual=${Boolean(manual)}`,
    restart: (id) => `/Plugins/${encodeURIComponent(id)}/Restart`,
    delete: (id) => `/Plugins/${encodeURIComponent(id)}`,
    createOrUpdate: '/Plugins',
    setEnabled: (id, enabled) => `/Plugins/${encodeURIComponent(id)}/SetEnabled${typeof enabled === 'boolean' ? `?enabled=${enabled}` : ''}`,
    setAutoStart: (id, autoStart) => `/Plugins/${encodeURIComponent(id)}/SetAutoStart${typeof autoStart === 'boolean' ? `?autoStart=${autoStart}` : ''}`,
    logs: (id, limit = 200) => `/Plugins/${encodeURIComponent(id)}/Logs${limit ? `?limit=${limit}` : ''}`,
    action: '/Plugins/Action',
    asset: (id, file) => (file ? `/api/Plugins/${encodeURIComponent(id)}/Assets/${file.split('/').map(encodeURIComponent).join('/')}` : `/api/Plugins/${encodeURIComponent(id)}/Assets`),
    code: (id, file) => (file ? `/Plugins/${encodeURIComponent(id)}/Code?file=${encodeURIComponent(file)}` : `/Plugins/${encodeURIComponent(id)}/Code`),
    fileUpload: (id, path) => `/Plugins/${encodeURIComponent(id)}/Files/Upload${path ? `?path=${encodeURIComponent(path)}` : ''}`,
    fileDownload: (id, file) => `/Plugins/${encodeURIComponent(id)}/Files/Download?file=${encodeURIComponent(file)}`,
    fileDelete: (id, file) => `/Plugins/${encodeURIComponent(id)}/Files?file=${encodeURIComponent(file)}`,
    debug: (id) => `/Plugins/${encodeURIComponent(id)}/Debug`,
    importZip: '/Plugins/Import/Zip',
    repoScan: '/Plugins/Repo/Scan',
    repoApply: '/Plugins/Repo/Apply',
    source: (id) => `/Plugins/${encodeURIComponent(id)}/Source`,
    sqlite: (id) => `/Plugins/${encodeURIComponent(id)}/Storage/Sqlite`,
    kv: (id) => `/Plugins/${encodeURIComponent(id)}/Storage/Kv`,
    kvItem: (id, key) => `/Plugins/${encodeURIComponent(id)}/Storage/Kv/${encodeURIComponent(key)}`,
    checkPort: (id, port) => `/Plugins/${encodeURIComponent(id)}/Port/Check?port=${encodeURIComponent(port)}`,
    switchPort: (id) => `/Plugins/${encodeURIComponent(id)}/Port/Switch`, envProfiles: '/Plugins/EnvProfiles', envProfile: (n) => `/Plugins/EnvProfiles/${encodeURIComponent(n)}`, envProfileConsumers: (n) => `/Plugins/EnvProfiles/${encodeURIComponent(n)}/Consumers`, envProfileRestartConsumers: (n) => `/Plugins/EnvProfiles/${encodeURIComponent(n)}/RestartConsumers`,
    gatewayUrl: (id) => `/plugins/${encodeURIComponent(id)}/`,
    systemMode: '/Plugins/SystemMode',
    build: (id) => `/Plugins/${encodeURIComponent(id)}/Build`,
    discovery: '/Plugins/Discovery',
    invoke: '/Plugins/Invoke',
    preferences: '/Plugins/Preferences',
    uiPreference: '/Plugins/Preferences/Ui',
    pluginPreference: (id) => `/Plugins/${encodeURIComponent(id)}/Preference`,
    workbenchPreference: (id) => `/Plugins/${encodeURIComponent(id)}/WorkbenchPreference`,
    trackUsage: (id) => `/Plugins/${encodeURIComponent(id)}/TrackUsage`,
    groups: '/Plugins/Groups',
    groupItem: (groupId) => `/Plugins/Groups/${encodeURIComponent(groupId)}`,
  },
  pluginOperations: {
    submit: '/PluginOperations/Submit',
    item: (id) => `/PluginOperations/${encodeURIComponent(id)}`,
    cancel: (id) => `/PluginOperations/${encodeURIComponent(id)}/Cancel`,
    artifactDownload: (id, artifactId) => `/PluginOperations/${encodeURIComponent(id)}/Artifacts/${encodeURIComponent(artifactId)}`,
  },
};
