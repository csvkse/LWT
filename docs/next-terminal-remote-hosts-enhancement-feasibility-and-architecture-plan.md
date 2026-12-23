# Next Terminal 远程主机功能借鉴与 LWT 远程主机增强可行性及架构设计文档

> 状态：调研与架构论证（仅设计，不修改任何业务源码）
> 调研基线：`/tmp/next-terminal`（next-terminal 公开仓库前端快照，commit `2403cc3`）与当前项目 WebToolForLinux (LWT) 工作区（2026-12-23）
> 范围：LWT【远程主机 / Remote Hosts】资产管理、远程 SSH 终端、远程 SFTP 文件管理、远程硬件状态监控、批量运维与交互
> 约束：示例地址、密钥、密码全部使用占位符；未读取 `env/` 下任何凭据；引用的本地代码均标注文件路径与行号
> 证据标签：`[已核实]` 表示直接读代码/文档确认；`[推断]` 表示基于现状的合理推断；`[待验证]` 表示需实现后实测

---

## 1. 核心结论（Executive Summary）

1. **不能复用 next-terminal 的源码，只能借鉴交互模式、数据建模与状态机**：`/tmp/next-terminal/README.md:12` 明确声明 v2.0.0 起后端闭源，仓库实际是 React 19 + Vite + AntD 6 + xterm 6 的前端 SPA（`package.json`），与 LWT「Vue 3 原生 ESM 零构建 + .NET 10 Native AOT」不兼容；许可证 Apache-2.0 仅允许在保留声明前提下借鉴/衍生，直接搬运会破坏零构建、`frontend-gate.cjs` 与 AOT 约束。
2. **LWT 远程主机功能已有完整最小闭环，但存在 5 个高价值缺口**：
   - 资产模型过于扁平：仅 `Tags` 字符串、`SortOrder`，无分组、无启停、无持久连通状态；列表 DTO 已预留 `isOnline/latencyMs`（`RemoteHostModels.cs:52-53`），但 `ToDto` 未填充（`RemoteHostsController.cs:640-643`）。
   - SSH 终端协议能力不足：WebSocket 为原始文本帧、无 resize/ping/结构化帧；`SshRemoteTerminalSession.ResizeAsync` 为空实现（`SshRemoteTerminalSession.cs:26-30`）；`RemoteTerminalSessionManager` 无上限、无超时清理（`RemoteTerminalSessionManager.cs:10-53`）。
   - 远程终端未接入刚刚落地的公共增强：`terminalSearch.js`、`TerminalSearchBar.js`、`terminalLatency.js`、`TerminalHostTools.js` 目前只被 `TerminalView.js` 使用（`TerminalView.js:18-21`），SSH 终端复用度为 0。
   - 无远程主机硬件监控：现有 `HardwareMetric` 采集仅针对 LWT 本机（`ServiceCollectionExtensions.cs:295-306`），远程主机只能看 `lastConnectedAt` 与手动测速。
   - SFTP 交互与并发治理薄弱：单文件上传、无进度/取消/队列、无隐藏文件过滤、无权限修改；SFTP/Exec 双轨自愈已实现（`ResilientRemoteFileSystem.cs:14-110`），可在此基础上增量增强。
3. **`RemoteHostsView.js` 已 1900 行，逼近 `FE-FILE-SIZE-LIMIT` 的 2000 行红线（`frontend-gate.cjs:969-977`），任何增强都必须先完成「视图拆分 + composable/组件化」Phase 0，禁止继续堆砌。** 同时 `useRemoteTerminalSession.js` 已 360 行，非视图模块上限 400 行，剩余空间仅 40 行，必须拆分传输层才能接入 ping/resize/重连等能力。
4. **next-terminal 的监控并非远程主机监控**：其 `monitoring-api.ts:52-56,143-155` 监控的是 Next Terminal 服务自身所在主机（service/host/resources/sessions/storage/database），代码中未发现按资产采集 CPU/温度/GPU/SMART 的实现（检索 `gpu|temperature|sensor|smartctl|nvidia|hwmon` 仅命中无关 UI 组件）。因此「远程主机硬件状态监控」是 LWT 的新增能力，应复用 next-terminal 的**告警数据建模**（warning/critical/recover 阈值、acknowledge、resolved，`monitoring-api.ts:112-136`）与 LWT 已落地的 `HardwareMetric`/`hardwareHealth.js`，而不是移植其监控页面。
5. **推荐方案**：零新增运行时依赖、对既有协议与数据向后兼容的「增量适配」路线：
   - 前端先拆分 `RemoteHostsView.js` 为薄编排视图 + ≤400 行组件/composable；再挂载分组/状态、终端搜索/延迟/重连/快捷指令、SFTP 队列/隐藏文件/拖拽上传、远程硬件监控面板。
   - 后端按「能力接口隔离 + 缓存装饰器 + 并发/单飞治理」扩展：资产分组与状态探测、远程终端 v2 帧协议 + resize + ping/pong、无 Agent 只读远程指标采集（固定脚本、超时、缓存、限流、可降级）、SFTP 增量动作；所有新 DTO 登记 `AppJsonSerializerContext`。
   - 严格隔离本机终端（`liblinuxwebtool_pty.so`）与本机监控（`SystemStatusProvider`）：只复用纯函数与展示模型，不共享可变缓存/定时器/连接。
6. **必须优先治理的交叉风险**：文件行数门禁、SSH 连接池与会话泄露（删除/更新主机未清理活动终端与池连接）、WS 并发写与协议兼容、AOT 序列化登记、`FE-STORAGE` / `FE-WS-REMOTE-AUTH` / `FE-API-METHOD` 门禁、KeepAlive 失活清理、API Key `AllowedHostIds` 作用域在当前 RemoteHosts HTTP 控制器中未统一校验（仅 MCP 提供者校验，`RemoteHostMcpToolProvider.cs:86-89`）、主机指纹已存储但未在连接时校验（`SshHostAdapter.cs:46-72` 未传指纹，`SshHostKeyProbe` 仅独立探测）。

---

## 2. 目标、非目标与约束

### 2.1 目标

- **资产管理与交互**：分组 / 标签数组化检索 / 启停 / 排序 / 连通状态徽标 / 批量测速 / 快速连接，借鉴 next-terminal 的资产页信息架构。
- **远程 SSH 终端交互**：复用 `terminalSearch.js`、`TerminalSearchBar.js`、`terminalLatency.js`、`TerminalKeyBar.js`、`useTerminalKeyInput.js`；修复窗口 resize 下发；增加断线重连倒计时、快捷指令片段、可选的远程主机工具面板。
- **远程 SFTP / 文件交互**：在现有 REST SFTP 能力上补齐隐藏文件过滤、拖拽/多文件上传队列与进度/取消/重试、目录联动、权限查看与可选 chmod、文件多选操作。
- **远程硬件状态监控**：无 Agent、纯 SSH 只读采集 CPU/内存/负载/磁盘/网络，可选温度/GPU/进程；缓存与限流；复用 `HardwareMetric` 形状与 `hardwareHealth.js` 阈值告警模型；提供主机卡片徽标与监控面板/抽屉。
- **批量操作**：受控的批量连通性测试与批量命令执行（确认、并发上限、逐主机结果、审计）。
- **交叉影响可控**：明确与本机终端、本机监控、KeepAlive、门禁、SSH 池、凭据、AOT、节点配置同步的隔离与规避方案。

### 2.2 非目标

- 不引入 next-terminal 后端（闭源），不引入 React/Vite/AntD/Tailwind/Monaco/Recharts/dnd-kit 等 npm 运行时依赖。
- 不实现 RDP/VNC/Guacamole、数据库代理、网站托管、HTTP 代理、网关链、OIDC/SSO、用户体系、录屏回放、水印、许可授权等 next-terminal 周边模块。
- 不修改 `liblinuxwebtool_pty.so` 与 `TerminalView.js` 既有 WS v=2 语义；不改动本机 `SystemStatusProvider` 的采集通道与采样周期。
- 不默认实施 zmodem 传输、终端多标签/分屏大重构、Monaco 编辑器、SSE/WS 监控推送（列为 P2 或否决项）。
- 不在远程主机上安装常驻 Agent；不执行任意用户自定义采集脚本。

### 2.3 约束（已核实）

| 约束 | 证据 |
| :--- | :--- |
| 前端 Vue 3 原生 ESM + CSS Variables，零构建 | `wwwroot/app/index.html`；`AGENTS.md §1` |
| `frontend-gate.cjs`：views ≤ 2000 行、非 views ≤ 400 行、views 互引禁止、组件不可 import views | `frontend-gate.cjs:969-977,544-553` |
| `FE-STORAGE`：Web Storage 仅允许 `api/client.js`、`store/auth.js`、`store/theme.js` | `frontend-gate.cjs:522-524` |
| `FE-WS-REMOTE-AUTH`：WS 必须经 `buildActiveNodeWsUrl`，禁止 URL 拼接明文 token | `frontend-gate.cjs:1497-1511`；`config.js:265` |
| 后端 .NET 10 Native AOT，JSON 走源生成上下文 | `AppJsonSerializerContext.cs:401-446` |
| 远程主机存储：SQLite `remote_host` 表，Dapper.AOT | `DbSetup.cs:350-369`；`RemoteHostStore.cs:7-8` |
| `remote_host` 参与多节点配置同步，加密列排除 | `NodeConfigSyncSchema.cs:122` |
| SSH 实现：SSH.NET 2026.0.0 | `Directory.Packages.props:29`；`LinuxWebTool.Infrastructure.csproj:18` |
| 本地与远程终端共享 vendored xterm 5.5.0 | `useRemoteTerminalSession.js:2`；`TerminalView.js` |
| 凭据隔离：AES-GCM 加密存储，文档/日志不得输出明文 | `RemoteHostEntity.cs:13-15`；`HostCredentialProtector`；`AGENTS.md §7` |
| 已落地硬件/终端纯模块 | `utils/terminalSearch.js`、`components/TerminalSearchBar.js`、`utils/terminalLatency.js`、`components/TerminalHostTools.js`、`utils/hardwareHealth.js` |

---

## 3. 现状核实

### 3.1 next-terminal 快照事实（`/tmp/next-terminal`）

| 项 | 事实 | 证据 |
| :--- | :--- | :--- |
| 仓库性质 | 前端 SPA，后端闭源 | `README.md:12`；`package.json` |
| 技术栈 | React 19、Vite 8、TS 7、AntD 6、Tailwind 4、xterm 6 + addon-fit/search、Monaco、dnd-kit、TanStack Query | `package.json` |
| 资产模型 | `Asset{enabled, logo, name, alias, protocol, ip, port, accountType, username, credentialId, privateKey, passphrase, description, status, statusText, connectionMode, tags[], attrs, groupId, sort, groupFullName, lastAccessTime}`；`CheckingResult{active,error,usedTime}` | `src/api/asset-api.ts:11-48` |
| 资产能力 | 分组树 `getGroups/tree`、标签 `getTags`、批量更新 `batchUpdate`、拖拽排序 `sort`、批量连通性检查 `checking`、导入/导出、启停 `updateEnabled`、解密查看 | `asset-api.ts:94-160`；`AssetPage.tsx:169-178,231-245,628-662,720-767` |
| 资产连接选项 | `restrictedShell / enableAliveCheck / enableDetectOS / sftpDirectoryFollow / connectTimeout / backspaceMode` | `AssetBatchEditDrawer.tsx:20-54,121-136` |
| 终端运行时 | `TerminalRuntime` 封装 xterm/FitAddon/ResizeObserver/WS/1s ping/dispose | `src/pages/access/terminal/terminal-runtime.ts:38-161` |
| 终端协议 | 单字符前缀消息：`0 Error,1 Data,2 Resize,3 Join,4 Exit,5 DirChanged,6 BinaryData,7 AuthPrompt,8 AuthReply,9 Ping` | `src/pages/access/Terminal.ts:1-10` |
| 终端能力 | SearchAddon 搜索、Ctrl+F、上/下一个、计数；Ping 延迟色阶；断线关闭码 4001/4002/4003；移动端 visualViewport 高度锁定；快捷指令 `SnippetSheet`；文件系统侧栏；zmodem；主机进程/网络工具 | `AccessTerminal.tsx:39,274,489-495,566-664,672-758`；`SnippetSheet.tsx:58-118`；`AccessHostTools.tsx:17-40,178-461`；`terminal-disconnect.ts:5-25` |
| 多会话 | 标签页可拖拽排序、右键菜单（关闭左/右/其它/全部、重连、复制会话） | `AccessTabContainer.tsx:98-107,124-150`；`use-tab-operations.ts` |
| 批量终端 | 多主机网格视图 + 顶部统一输入广播，`\r` 回显，SnippetSheet 填入 | `AccessTerminalBulk.tsx:14-90`；`AccessTerminalBulkItem.tsx:141-152` |
| 文件管理 | 隐藏文件开关、多选、新建目录/文件、重命名、chmod、删除确认、图片预览、拖拽上传、目录上传、上传任务抽屉、Monaco 多标签编辑器 | `FileSystemPage.tsx:206,210-218,508-517,534-631,655-690`；`FileEditor.tsx`；`use-file-editor.ts` |
| 上传队列 | 队列、最大并发、状态机（queued/initializing/uploading/success/error/cancelled/interrupted）、速度/进度、取消、重试、清理 | `upload-manager.ts:59-64,123-255,351-360,412-423,495-503`；`filesystem-api.ts:13-31,70-92` |
| 主机工具 | 进程排序（CPU/内存）、搜索、详情（父进程/启动时长/命令）、TERM/KILL 信号；网络连接按协议/状态/搜索过滤 | `terminal-tools-api.ts:3-66`；`AccessHostTools.tsx:215-461` |
| 监控/告警 | 监控对象是 Next Terminal 自身服务与宿主：service/host(cpu/memory/storage)/resources/sessions/storage/database；告警状态含 warning/critical/recover 阈值、acknowledged/resolved、全局 critical 状态 | `monitoring-api.ts:3-172`；`SystemMonitorPage.tsx:99-110,224-332`；`GaugeMetricPanel.tsx` |
| 远程资产硬件监控 | **未发现**按资产采集 CPU/温度/GPU/SMART 的 API 或页面 | 对 `src` 检索 `gpu/temperature/sensor/smartctl/nvidia/hwmon` 无业务命中 |
| 会话/审计 | 会话列表、强制断开、录像/回放、命令记录、水印、分享 | `session-api.ts:5-116`；`TerminalPlayback.tsx`；`SessionWatermark.tsx` |

### 3.2 LWT 远程主机后端现状（已核实）

| 能力 | 现状 | 证据 |
| :--- | :--- | :--- |
| 数据模型 | `RemoteHostEntity`：Id/Name/Host/Port/Protocol/AuthType/Username/加密凭据三列/HostKeyFingerprint/Tags(单字符串)/Remark/SortOrder/CreatedAt/UpdatedAt/LastConnectedAt；无 GroupId、Enabled、状态、监控开关 | `RemoteHostEntity.cs:4-23`；`DbSetup.cs:350-369` |
| 仓储 | Dapper.AOT；`GetAll` 按 SortOrder/CreatedAt 排序；`TouchConnectedAsync` | `RemoteHostStore.cs:7-75` |
| 列表接口 | 返回全部 `RemoteHostItemResponse`；`ToDto` 未填充 `isOnline/latencyMs` | `RemoteHostsController.cs:33-38,640-643`；`RemoteHostModels.cs:36-53` |
| CRUD | Create/Update/Delete + 操作日志；Delete 不清理终端会话与文件池；Update 不关闭活动终端 | `RemoteHostsController.cs:47-152` |
| 连通测试 | 支持临时参数 `Test` 与按 ID 的 `TestById`，10s 超时，成功 `TouchConnectedAsync` | `RemoteHostsController.cs:154-284` |
| 指纹探测 | `ProbeKey` 走纯 C# SSH-2 握手（回退 `ssh-keyscan`），但连接时未校验已存指纹 | `RemoteHostsController.cs:286-301`；`SshHostKeyProbe.cs:13-48`；`SshHostAdapter.cs:46-72` |
| 协议适配 | `IRemoteHostAdapter` 抽象 Connect/Test/OpenTerminal/OpenFileSystem/ExecuteCommand；工厂仅支持 ssh | `IRemoteHostAdapter.cs:4-14`；`RemoteHostClientFactory.cs:20-76` |
| 终端会话 | `SshHostAdapter.OpenTerminalAsync` 创建 `ShellStream`；`ResizeAsync` 空实现；`RemoteTerminalSessionManager` 仅内存字典，无上限/TTL | `SshHostAdapter.cs:104-118`；`SshRemoteTerminalSession.cs:26-30`；`RemoteTerminalSessionManager.cs:10-53` |
| 终端 WebSocket | 仅检查已认证 Cookie/Bearer；原始文本双向泵送；无 JSON 帧、无 ping/pong、无 resize、无写锁；WS 关闭即销毁会话 | `RemoteTerminalEndpoints.cs:26-98` |
| 单次命令 | `Exec` 受 API Key 安全策略（RemoteCommand）约束，超时 1–300s，ANSI 清洗 | `RemoteHostsController.cs:336-363`；`SshHostAdapter.cs:144-166` |
| SFTP 文件 | List/Content/Action(mkdir/delete/rename/copy/move)/Upload/Download；20–60s 超时；失败 `Invalidate`；单文件上传 | `RemoteHostsController.cs:365-638` |
| 文件连接池 | 60s 空闲 TTL、30s 清理、配置指纹变更失效 | `RemoteFileSystemSessionPool.cs:23-117` |
| SFTP 自愈 | 首选 SFTP；1s 探测失败/超时或操作异常时降级 SSH Exec 文件引擎 10 分钟 | `ResilientRemoteFileSystem.cs:14-110` |
| SSH Exec 文件引擎 | find/stat/base64/tar 固定脚本实现列目录/读写/复制/删除/移动；支持隐藏文件 | `SshExecRemoteFileSystem.cs:46-371` |
| MCP | 已暴露 6 个工具：列主机/测连/执行命令/列目录/读文件/写文件；按 `AllowedHostIds` 投影 | `RemoteHostMcpToolProvider.cs:31-73,80-115` |
| 安全策略 | `CheckPolicyAsync` 仅对 API Key 生效，使用 `SecurityTargetDomain.RemoteCommand/RemoteFile`；HTTP 列表/单个读取未按 `AllowedHostIds` 过滤 | `RemoteHostsController.cs:646-651`；对照 `RemoteHostMcpToolProvider.cs:86-89` |
| AOT | 远程主机请求/响应 DTO 已注册 | `AppJsonSerializerContext.cs:401-446` |

### 3.3 LWT 远程主机前端现状（已核实）

| 项 | 现状 | 证据 |
| :--- | :--- | :--- |
| 视图规模 | `RemoteHostsView.js` **1900 行**（上限 2000）；模板从 1018 行开始；单文件承载列表、编辑、终端、执行、文件、编辑器全部逻辑 | `wc -l`；`RemoteHostsView.js:1018,1232,1438,1512,1595,1770` |
| 资产展示 | 卡片网格；搜索名称/IP/标签/备注/用户名；协议下拉过滤；标签按 CSV split；状态点仅本地临时 `latenciesMap` | `RemoteHostsView.js:1110-1240`（模板卡片区）、`184-195` |
| 资产操作 | 终端 / 指令 / 文件 / 测试连接 / 编辑 / 删除；无分组、无批量选择、无拖拽排序（仅有 SortOrder 数字表单） | `RemoteHostsView.js:1178-1228`、`30-45` |
| SSH 终端 | `useRemoteTerminalSession.js` **360 行**；xterm + FitAddon；WS 原始文本；`QUICK_COMMANDS` 硬编码 6 条；重连按钮重建；移动端软键栏/剪贴板/文本视图复用；KeepAlive suspend/resume 已有 | `useRemoteTerminalSession.js:16-23,105-124,156-287,289-333` |
| 终端缺口 | 无终端内搜索；无延迟探针；无 resize 下发（`safeFit` 只改本地 xterm）；无断线重连倒计时；无主机工具抽屉；无用户快捷指令 | `useRemoteTerminalSession.js:105-124,210-214,222-239` |
| 文件管理 | 面包屑、路径跳转、列表、编辑（文本域）、新建目录、重命名、删除、单文件上传、下载、复制、移动；无隐藏文件开关、无多选、无进度/取消/重试、无拖拽、无 chmod | `RemoteHostsView.js:489-854,1595-1820` |
| 执行 | 6 个预设 + 自定义命令 + 超时 + 输出 | `RemoteHostsView.js:21-28,440-480,1512-1594` |
| 生命周期 | `/remote-hosts` 路由 `keepAlive: true`；组件已有 `onActivated/onDeactivated/onBeforeUnmount` 并调用 suspend/resume/dispose | `router/index.js:9`；`RemoteHostsView.js:1,50+`；`useRemoteTerminalSession.js:316-333` |
| API 配置 | `API.remoteHosts.*` 已集中；WS 经 `buildActiveNodeWsUrl` | `config.js:251-266` |

### 3.4 已落地、可直接复用的终端/硬件模块（已核实）

| 模块 | 行数 | 导出能力 | 证据 |
| :--- | :--- | :--- | :--- |
| `utils/terminalSearch.js` | 88 | `findTerminalMatches` / `stepMatchIndex` / `revealTerminalMatch` / `clearTerminalSearchSelection` / `searchTerminalBuffer` | `terminalSearch.js:33-88` |
| `components/TerminalSearchBar.js` | 102 | 搜索条组件（输入、大小写、上/下、关闭、计数） | `TerminalSearchBar.js:8-56` |
| `utils/terminalLatency.js` | 135 | `createLatencyProbe`、`latencyLevel`、`latencyBadgeClass`、`formatLatencyMs`；5s 间隔/5s 超时/页面可见才发送 | `terminalLatency.js:8-135` |
| `components/TerminalHostTools.js` | 164 | 进程/网络只读抽屉，调用会话工具 API | `TerminalHostTools.js:11-75` |
| `utils/hardwareHealth.js` | 203 | `evaluateHardwareHealth`（阈值+迟滞+连续次数）、`acknowledgeHardwareAlerts`、`groupHardwareMetrics`、`DEFAULT_HARDWARE_THRESHOLDS` | `hardwareHealth.js:14-203` |
| `utils/terminalSessionsPoller.js` | 138 | 可见性感知轮询调度与 3s 会话缓存 | `terminalSessionsPoller.js:4-132` |
| 本机终端协议 | — | `/api/terminal/ws/{id}?v=2` JSON 帧 `input/resize/ping` → `TerminalOutputFrame/TerminalPongFrame`，`SemaphoreSlim` 串行写；关闭码 4401/4404/4409/4410/4411 | `TerminalEndpoints.cs:80,100-190`；`PtyContracts.cs:75,120` |
| 本机监控指标 | — | `SystemStatusResult.HardwareMetrics` + `HardwareMetric{Id,Kind,Name,Value,Total,Used,Unit,Status,Source,Detail}`；硬件采集 Provider 缓存+预热 | `SystemStatusModels.cs:104-126`；`ServiceCollectionExtensions.cs:295-306` |

### 3.5 现状问题清单（已核实）

| 编号 | 问题 | 证据 | 影响 |
| :--- | :--- | :--- | :--- |
| G1 | 远程 WS 无写串行化，输出任务与关闭帧可能并发 `SendAsync` | `RemoteTerminalEndpoints.cs:47-69,80` | 高并发/关闭时可能抛 `InvalidOperationException` |
| G2 | resize 不下发 SSH 伪终端 | `SshRemoteTerminalSession.cs:26-30`；`useRemoteTerminalSession.js:119-121` | 远端全屏程序（vim/top）显示错位 |
| G3 | 会话管理器无上限/TTL，删除/更新主机不清理 | `RemoteTerminalSessionManager.cs:10-53`；`RemoteHostsController.cs:85-152` | SSH 连接泄露、远端进程残留 |
| G4 | 主机指纹仅存储不校验 | `RemoteHostEntity.cs:16`；`SshHostAdapter.cs:46-72` | 中间人风险；next-terminal 安全模型未落地 |
| G5 | HTTP 控制器未统一校验 API Key `AllowedHostIds` | `RemoteHostsController.cs:33-38,646-651` vs `RemoteHostMcpToolProvider.cs:86-89` | 受限 API Key 可能越权访问主机元数据 |
| G6 | `isOnline/latencyMs` DTO 字段永不填充 | `RemoteHostModels.cs:52-53`；`RemoteHostsController.cs:640-643` | 状态展示只能依赖前端临时态 |
| G7 | `RemoteHostsView.js` 1900 行、`useRemoteTerminalSession.js` 360 行 | `wc -l`；`frontend-gate.cjs:969-977` | 继续加功能会触发门禁红线 |
| G8 | 上传单文件、无进度/取消/队列、无大小限制 | `RemoteHostsController.cs:561-600`；`RemoteHostsView.js:738-758`；`client.js:270-318` | 大文件阻塞、用户无反馈、内存/超时风险 |
| G9 | SFTP 列表与 Exec 列表对隐藏文件行为不一致 | `SshRemoteFileSystem.cs:28-35`（含点文件）；`SshExecRemoteFileSystem.cs:67-70`（find 含点文件） | 实际都返回点文件，前端无过滤；无显式约定 |
| G10 | 远程指标/主机工具完全缺失 | 无相关端点/服务 | 无法观察远端健康 |

---

## 4. next-terminal 可借鉴功能全景盘点与可行性分级

> 分级原则：P0 = 高收益、低耦合、可独立验证；P1 = 进阶增强、需新端点或较多交互；P2 = 可选/暂缓；❌ = 明确否决（技术栈冲突/超出 LWT 定位/风险过高）。复杂度与风险为相对评级（低/中/高）。

### 4.1 远程主机资产管理与交互

| 功能 | next-terminal 证据 | LWT 现状 | 借鉴方案 | 分级 | 复杂度 | 风险 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 分组树与筛选 | `asset-api.ts:129-139`；`AssetPage.tsx:750-767` | 无分组 | `remote_host.GroupId` + 轻量分组表/或单层分组；左侧树或顶部筛选；移动端折叠抽屉 | **P0** | 中 | 低（新增列，兼容旧数据） |
| 标签过滤（数组化） | `AssetPage.tsx:127-132,720-743` | `Tags` 单字符串 | 保持 CSV 存储兼容，前端解析为数组并提供标签多选/清除；DTO 可加可选 `tagsList` | **P0** | 低 | 低 |
| 状态徽标（testing/active/inactive） | `AssetPage.tsx:231-245`；`checking` API `asset-api.ts:107-109` | 仅前端临时测试结果 | 后端 `RemoteHostProbeService`（TCP 轻探 + 可选完整测速）+ 缓存；DTO 填充已有 `isOnline/latencyMs`；增加 `status`/`statusText`/`lastCheckedAt`（可选） | **P0** | 中 | 中（探测风暴/误判） |
| 批量测速 | `AssetPage.tsx:648-653` | 无 | 复用探测服务，并发上限 + 逐主机结果 | **P1** | 低 | 低 |
| 启停（enabled） | `asset-api.ts:94-96`；`AssetPage.tsx:339-351` | 无 | 新增 `Enabled` 列；禁用主机隐藏/禁止连接，保留资产 | **P1** | 低 | 低 |
| 批量编辑（attrs/连接） | `asset-api.ts:63-91`；`AssetBatchEditDrawer.tsx` | 无 | 仅批量设置分组/标签/启用/监控开关（不照搬受限 Shell/网关链） | **P2** | 中 | 低 |
| 拖拽排序 | `AssetPage.tsx:169-178`；`asset-api.ts:156-158` | SortOrder 手工输入 | 批量 `POST /api/RemoteHosts/Sort` 或逐个更新；拖拽组件手写原生 DnD | **P1** | 中 | 低 |
| 导入/导出 CSV | `AssetPage.tsx:44-57,433` | 无 | P2 可选：导出不含凭据的清单；导入校验后创建，凭据需重新填写 | **P2** | 中 | 中（凭据误导出） |
| 资产详情徽标/OS/Logo | `asset-api.ts:13-19`；`logo` | 协议徽标已有 | 不引入 Logo 图片依赖；可显示 OS/协议徽标（需探测 `/etc/os-release`，P2） | **P2** | 低 | 低 |
| 连接模式/网关链/代理 | `asset-api.ts:29-33,78-81` | 无 | 与 LWT 现有网络模型不符，暂不需要 | **❌** | — | — |

### 4.2 远程 SSH 终端交互增强

| 功能 | next-terminal 证据 | LWT 现状 | 借鉴方案 | 分级 | 复杂度 | 风险 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 终端内搜索 | `AccessTerminal.tsx:39,274,566-664` | 远程终端无；本机已有 `terminalSearch.js` + `TerminalSearchBar.js` | 直接复用纯前端模块扫描 `term.buffer.active`，Ctrl+F 打开，不发送任何 WS 字节 | **P0** | 低 | 低 |
| Ping 延迟 | `AccessTerminal.tsx:489-495,752-758`；`terminal-runtime.ts:100-112` | 远程终端无；本机已有 `terminalLatency.js` + WS ping/pong | 远程 WS 增加 v2 帧协议 `ping/pong`；Vue 侧复用 `createLatencyProbe` | **P0** | 中 | 中（协议兼容/并发写） |
| 窗口 resize | `TerminalRuntime` 发送 Resize 帧 | `ResizeAsync` 空实现 | 实现 `ShellStream.ChangeWindowSize`（[待验证] SSH.NET 2026 API）并在 v2 帧 `resize` 调用；保留 `safeFit` 尺寸夹取 | **P0** | 低 | 低 |
| 断线重连提示 | `terminal-disconnect.ts:5-25`；`AccessTerminal.tsx:340-343` | 仅有断开文案与手动重连 | 统一关闭码表（含 LWT 4410/4411）+ 倒计时/自动重连开关；保持 `suspendTerminal` 生命周期 | **P0** | 低 | 低（KeepAlive 竞态） |
| 快捷指令片段 | `SnippetSheet.tsx`；`snippet-api.ts` | 硬编码 `QUICK_COMMANDS` 6 条 | 先支持前端内置片段分组 + 自定义片段（内存/经现有设置存储封装持久化）；服务端片段库为 P1 | **P0**（内置）/ **P1**（库） | 低–中 | 低 |
| 移动端适配 | `AccessTerminal.tsx:672-750` | 已有软键栏、visualViewport 变量 | 不重做；搜索条浮层、延迟徽标移动端隐藏/收进工具栏 | **P0** | 低 | 中（门禁与高度竞争） |
| 主机进程/网络工具 | `AccessHostTools.tsx`；`terminal-tools-api.ts` | 仅本机 `TerminalHostTools` | 远程只读优先：固定只读命令采集 `/proc` 与连接；TERM/KILL 需策略+审计，P1 后半 | **P1** | 中 | 中（安全/性能） |
| 文件系统侧栏与终端联动 | `AccessTerminal.tsx:104-116,876`；`sftpDirectoryFollow` | 文件为独立弹窗 | P1 可做「终端内打开文件抽屉」；目录跟随终端需 OSC 133，P2/不承诺 | **P1/P2** | 中–高 | 中 |
| 多标签/分屏/复制会话 | `AccessTabContainer.tsx:98-107` | 单弹窗单会话 | 需较大重构且与移动端/KeepAlive 冲突，暂缓 | **P2** | 高 | 中 |
| zmodem 文件传输 | `lrzsz/zmodemController.ts`；`lib/zmodem2` | 已有 SFTP | 依赖 xterm 6/额外协议状态机，收益低于 SFTP | **P2/❌** | 高 | 高 |
| 终端主题/字体设置 | `use-terminal-theme.ts` | 已有 `terminalTheme.js`/主题系统 | 复用现有主题；不引入 next-terminal 主题体系 | **❌（不另建）** | — | — |

### 4.3 远程 SFTP / 文件传输与交互

| 功能 | next-terminal 证据 | LWT 现状 | 借鉴方案 | 分级 | 复杂度 | 风险 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 隐藏文件开关 | `FileSystemPage.tsx:206`；`filesystem-api.ts:43-45` | 后端均返回点文件，前端无过滤 | 纯前端过滤 `.` 开头条目 + 记忆开关（内存/授权 store） | **P0** | 低 | 低 |
| 拖拽上传/多文件 | `FileSystemPage.tsx:576-631,556-573` | 单文件 input | 拖拽区 + 多文件队列；上传任务模型（状态/进度/取消/重试/速度） | **P0**（拖拽多文件）/ **P1**（队列治理） | 中 | 中（超时/内存/断点） |
| 上传进度/取消 | `upload-manager.ts:123-255,412-423` | 仅有 loading 遮罩 | 优先在 `api/client.js` 增加 XHR 进度上传封装（保持 FE-NO-FETCH 与 API 所有权），或后端任务表（不改 fetch 架构）；并发 ≤2–3、单文件大小上限、可取消 | **P1** | 中 | 中 |
| 目录上传 | `FileSystemPage.tsx:534-553` | 无 | 基于 `webkitdirectory` 逐个建目录上传；P1 | **P1** | 中 | 中 |
| 权限显示/chmod | `FileSystemPage.tsx:308-330,671-690` | permissions 已返回，无修改 | 新增 `chmod` 动作（SFTP `ChangePermissions` / Exec `chmod`），需策略 RemoteFile Write + 审计 | **P1** | 低–中 | 中（误操作） |
| 多选批量删除/移动 | `FileSystemPage.tsx:508-517,634-654` | 单条操作 | 前端多选 + 循环/服务端批量（逐条结果）；删除二次确认 | **P1** | 中 | 中 |
| 新建空文件 | `FileSystemPage.tsx:662-666`；`touch` | 无 | 复用 `WriteTextAsync(path, "")` 或新增 `touch` 动作；P2 | **P2** | 低 | 低 |
| 图片预览/编辑 | `FileSystemPage.tsx:116-134,303-306` | 无 | 复用 `Download` 鉴权获取 Blob 预览；MIME/大小限制，禁止外链 | **P2** | 低 | 低（XSS/大图） |
| 多标签代码编辑器 | `FileEditor.tsx`；`use-file-editor.ts` | 单文件 `<textarea>` | 不引入 Monaco（破坏零构建）；P2 可做轻量行号/多标签纯文本编辑器 | **P2/❌ Monaco** | 中 | 中 |
| 上传任务持久化/断点续传 | `upload-manager.ts`、`filesystem-api.ts:70-92` | 无 | 需服务端任务表与分片协议，复杂且收益有限；暂缓 | **P2/❌** | 高 | 高 |
| 文件会话与终端共享 | `AccessPage` 内嵌 FileSystem | 主机级连接池 | 保持主机级池（60s TTL），不改为会话级；仅优化锁定/并发 | **❌（不改模型）** | — | — |

### 4.4 快捷指令 / 批量执行

| 功能 | next-terminal 证据 | LWT 现状 | 借鉴方案 | 分级 | 复杂度 | 风险 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 快捷指令面板 | `SnippetSheet.tsx:58-118` | 6 条硬编码快捷命令 | 前端「常用命令 + 自定义片段」，搜索/分组/一键填入或直接发送；保留现有 6 条 | **P0** | 低 | 低 |
| 片段库 CRUD | `snippet-api.ts`；`SnippetPage.tsx` | 无 | 如需跨用户共享再建表/端点（权限 read/execute）；默认仅个人/本地或跳过 | **P2** | 中 | 中（权限/审计） |
| 批量命令执行（广播） | `AccessTerminalBulk.tsx:24-31`；`BulkItem.tsx:141-152` | 仅单主机 `Exec` | 不照搬「实时广播写多个交互终端」；改为受控「批量非交互执行」：勾选主机 → 确认（显示命令、主机数、超时）→ 限并发（2–4）→ 逐主机结果 → 操作日志/策略检查；默认危险命令二次确认 | **P1** | 中 | 高（误操作/风暴） |
| 批量 PowerShell/多主机终端网格 | `AccessPage.tsx:164` | 无 | 实时广播风险高、需多 WS 管理；暂缓 | **P2** | 高 | 高 |
| 批量测速 | 见 4.1 | 无 | 复用探测服务 | **P1** | 低 | 低 |

### 4.5 远程主机硬件状态监控（next-terminal 无同类能力，借鉴其告警建模）

| 功能 | 借鉴来源 | LWT 现状 | 方案 | 分级 | 复杂度 | 风险 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 主机资源快照（CPU/内存/负载/磁盘/网卡/运行时长/OS） | next-terminal 本机 `HostMonitor` 字段建模（`monitoring-api.ts:19-56`）；LWT `SystemStatusModels` | 无 | 后端 `RemoteHostMetricsService` 通过 SSH Exec 执行**固定只读脚本**一次采集，解析为统一结构；TTL 缓存（默认 15s）+ 单飞 + 并发上限；按主机开关 | **P0** | 中 | 中（SSH 负载/兼容性） |
| 温度/风扇/GPU/磁盘 SMART | next-terminal `GaugeMetricPanel` 仅展示本机；LWT 已有 `IHardwareMetricProvider` 模式 | 无 | 优先读取 `/sys/class/thermal`、`/sys/class/hwmon`；可选 `nvidia-smi`、`smartctl`（不存在则静默缺失）；统一输出 `HardwareMetric` 形状；按需开启 | **P1** | 中–高 | 中（权限/命令可用性） |
| 阈值告警 + 迟滞 + 确认 | `monitoring-api.ts:105-136`（warning/critical/recover、acknowledged/resolved）；LWT `hardwareHealth.js` | 本机前端已有 | 复用 `hardwareHealth.js` 纯函数；远程指标映射为统一 Kind（cpu/memory/disk/temperature/gpu）；状态仅前端计算/内存确认，不做持久化告警表（Phase 1） | **P0**（展示/基础告警）/ **P1**（持久化/确认） | 低–中 | 低 |
| 主机卡片内联健康摘要 | `AssetPage` 状态 + `GaugeMetricPanel` | 无 | 卡片显示在线状态 + CPU/内存/磁盘迷你条或徽标；点击打开监控抽屉 | **P0** | 低 | 低 |
| 全局 critical 弹窗/通知 | `use-global-monitor-status.tsx`（现有文档已引） | 无 | P2：复用现有 modal/toast 体系低频汇总，避免污染全局；需多主机阈值与抑制策略 | **P2** | 中 | 中（打扰） |
| 历史趋势存储 | `monitoring-api` 无远端历史 | 本机有历史采样 | 远端历史需新表/采样任务，成本高；P2 仅前端环形缓存 sparkline（内存） | **P2** | 中 | 中 |
| 推送（SSE/WS） | 无（next-terminal 5s 轮询） | 本机为 HTTP 轮询/采样 | 保持按需轮询 + 后端缓存；不新增推送通道 | **❌（本期）** | — | — |
| 主机进程 Top / 网络连接 | `AccessHostTools` API/UI | 无 | 与终端工具合并，P1：固定 `ps`/`/proc` 只读采集，限制条数与超时 | **P1** | 中 | 中 |

### 4.6 其他 next-terminal 功能（明确否决或暂缓）

| 模块 | 证据 | 处置 | 理由 |
| :--- | :--- | :--- | :--- |
| RDP/VNC/Guacamole | `GuacamolePage.tsx`、`guacamole-runtime.ts` | ❌ | 技术栈/依赖重，LWT 远程主机当前聚焦 SSH |
| 数据库代理/工单 | `pages/dbproxy/*` | ❌ | 超出 Remote Hosts 范围 |
| 网站/HTTP 代理/证书 | `pages/assets/Website*`、`gateway/*` | ❌ | LWT 已有对应模块，独立演进 |
| 会话录像/回放/水印/分享 | `TerminalPlayback.tsx`、`session-api.ts` | ❌（长期独立评估） | 涉及审计存储/转码，不在本次目标 |
| AI 助手/全局 AI | `pages/ai/*` | ❌ | 现有 LWT 助手体系，不耦合 |
| 身份/部门/OIDC/Passkey | `pages/identity/*`、`pages/account/*` | ❌ | LWT 已有安全体系 |
| 通知渠道/邮件/SMS | `pages/sysconf/*` | ❌ | LWT notify-center 已有体系 |
| 许可/品牌/水印/主题市场 | `pages/sysconf/LicenseSetting.tsx` 等 | ❌ | 与 LWT 定位不符 |
| 资产网关链/多跳代理 | `gateway-chain.ts` | ❌ | LWT 网络模型不同 |
| 多租户授权策略/命令过滤规则 | `authorised/*` | P2 参考 | LWT 已有 `ISecurityPolicyEngine`，可扩展规则而非移植 UI |

### 4.7 分级汇总清单

| 分级 | 功能项（可独立交付） |
| :--- | :--- |
| **P0** | ① `RemoteHostsView` 拆分与模块化基础；② 分组 + 标签数组过滤 + 状态徽标（TCP 探测缓存）；③ SSH 终端搜索 / 延迟 / resize / 重连倒计时 / 内置快捷片段；④ 远程终端 WS v2 帧协议 + 写串行化 + 会话上限/TTL；⑤ 隐藏文件过滤 + 拖拽多文件上传（基础）；⑥ 远程主机资源快照采集（CPU/内存/负载/磁盘/网卡）+ 卡片摘要 + 监控抽屉 + 复用 `hardwareHealth.js`；⑦ 修复删除/更新主机时连接与终端清理、API Key 主机作用域统一校验；⑧ 主机指纹校验开关（兼容旧数据）。 |
| **P1** | ① 批量测速；② 启停主机；③ 拖拽排序；④ 上传进度/取消/重试/并发队列；⑤ 目录上传；⑥ 权限查看与 chmod；⑦ 文件多选批量操作；⑧ 远程终端主机工具（进程/网络，只读优先）；⑨ 受控批量非交互执行；⑩ 远程温度/风扇/GPU/进程指标；⑪ 片段库（可选）；⑫ 告警确认持久化（仅当需要）。 |
| **P2** | ① 多标签/分屏会话；② zmodem；③ Monaco 或高级编辑器；④ 资产 CSV 导入导出；⑤ 全局 critical 通知；⑥ 远端历史趋势；⑦ 图片预览/新建空文件；⑧ 文件会话与终端联动/目录跟随；⑨ 批量实时广播终端；⑩ 远程进程信号（TERM/KILL）；⑪ SSH 网关/代理链。 |
| **❌ 否决** | React/AntD/Monaco/Recharts 运行时引入；next-terminal 后端；RDP/VNC/Guacamole；数据库代理；网站/网关模块；录像回放/水印；多租户身份体系；SSE/WS 推送（本期）；上传分片断点续传；修改 PTY 原生库。 |

---

## 5. 方案选型与设计模式

### 5.1 代码复用 vs 模式借鉴

| 候选资产 | 直接复用源码 | 借鉴模式 | 结论 |
| :--- | :--- | :--- | :--- |
| next-terminal 前端组件 | ❌ | ✅ 交互/信息架构/状态机 | 技术栈不兼容，禁止搬运 |
| next-terminal `TerminalRuntime` | ❌ | ✅ 运行时职责划分 | LWT 继续以 composable 封装，不新增类层级 |
| next-terminal 资产/文件/上传模型 | ❌ | ✅ 字段语义与任务状态机 | 用原生 ESM 重构轻量版 |
| next-terminal 告警状态模型 | ❌ | ✅ 阈值/确认/恢复语义 | 复用 LWT `hardwareHealth.js` |
| next-terminal `Terminal.ts` 协议 | ❌ | ⚠️ 仅语义参考 | LWT 本机已用 JSON v=2，远程终端对齐 LWT 而非前者 |
| LWT `terminalSearch/SearchBar/Latency/HostTools` | ✅ | — | 远程终端直接复用纯逻辑与组件 |
| LWT `hardwareHealth.js` + `HardwareMetric` | ✅ | — | 远程监控复用形状与判定 |
| LWT `RemoteFileSystemSessionPool` / `ResilientRemoteFileSystem` | ✅ | — | 保留并加治理 |
| LWT `SshHostKeyProbe` | ✅（扩展） | — | 可复用握手逻辑做指纹校验（需确认 SSH.NET HostKeyReceived 事件） |

### 5.2 方案对比

| 领域 | 方案 A | 方案 B（推荐） | 结论 |
| :--- | :--- | :--- | :--- |
| 资产模型 | 直接套用 next-terminal 大而全资产（connectionMode/gateway/attrs） | 只增 `GroupId`/`Enabled`/`MonitorEnabled` + 标签数组化 + 状态快照 | 选 B：KISS，避免无意义字段 |
| SSH 终端协议 | 改为单字符前缀协议 | 新增 `?v=2` JSON 帧，默认保持原始文本兼容 | 选 B：零破坏，双端渐进 |
| 远程监控 | 远程主机安装 node_exporter/Agent | 无 Agent 固定只读 SSH 脚本 + 缓存 + 降级 | 选 B：零依赖、可控安全 |
| 文件上传 | 服务端任务表 + 分片续传 | 前端队列 + `api/client.js` 进度上传 + 服务端单请求超时/大小限制 | 选 B：复杂度可控；分片留 P2/否决 |
| 批量执行 | 实时广播多个交互终端 | 受控批量非交互执行（确认+限并发+逐机结果） | 选 B：安全边界清晰 |
| 视图组织 | 继续在 `RemoteHostsView.js` 追加 | 拆分组件/composable + 薄视图 | 必须选 B：门禁红线 |

### 5.3 变化点与设计模式（按需、不过度设计）

| 变化点 | 模式 | 落点 | 理由 |
| :--- | :--- | :--- | :--- |
| 远程主机协议/能力扩展（SSH/未来 WinRM） | **适配器 + 工厂（现有）** | `IRemoteHostAdapter`、`RemoteHostClientFactory` | 已存在，新增能力用独立接口隔离，避免胖接口 |
| 远程指标来源/OS 差异（Linux 脚本/未来 Windows） | **策略 + 适配器 + 空对象降级** | `IRemoteHostMetricsCollector`（Linux / Null） | 新增来源不改上层服务 |
| 采集缓存/失败负缓存/单飞 | **装饰器** | `CachedRemoteMetricsCollector` | 与现有 `CachedHardwareMetricProvider` 一致，可单测 |
| 主机连通状态 | **有限状态机（纯函数）** | `utils/remoteHostStatus.js` / 后端枚举 | 避免布尔组合爆炸，可测 |
| 终端连接/重连 | **状态机（composable 内）** | `useRemoteTerminalTransport.js` | 与本地 `TerminalView` 关闭码模型统一 |
| 告警阈值判定 | **纯函数 + 观察者（可选通知）** | 复用 `hardwareHealth.js` | 无副作用、易测、避免后端重复规则 |
| 批量执行结果流 | **简单队列 + 并发信号量**（不引 Command/Mediator） | 后端 `RemoteBatchExecutor` | KISS，逐主机结果回调即可 |
| 会话/连接生命周期 | **注册表 + 清理观察者** | `RemoteHostSessionRegistry` | 解决 G3/G8 泄露，删除/更新时统一失效 |
| 前端事件通信（批量/终端） | 组件内 props/emit + composable 回调 | 不引入全局事件总线 | 降低耦合，避免 KeepAlive 幽灵订阅 |

---

## 6. 目标架构设计

### 6.1 C4 组件图

```mermaid
flowchart LR
  subgraph Browser["浏览器（Vue 3 原生 ESM，零构建）"]
    RHV["RemoteHostsView.js<br/>薄编排视图"]
    TOOL["RemoteHostToolbar / GroupTree"]
    CARD["RemoteHostCard.js<br/>状态徽标/指标摘要"]
    EDIT["RemoteHostEditorModal.js"]
    TERM["RemoteHostTerminalModal.js"]
    FILES["RemoteHostFilesPanel.js"]
    EXEC["RemoteHostExecModal.js"]
    MON["RemoteHostMonitorPanel.js"]
    CTRL["composables/useRemoteHosts.js"]
    RTERM["composables/useRemoteTerminalSession.js<br/>+ useRemoteTerminalTransport.js"]
    RFILE["composables/useRemoteFileSession.js"]
    RMON["composables/useRemoteHostMonitor.js"]
    SHARED["utils/terminalSearch.js<br/>terminalLatency.js<br/>hardwareHealth.js<br/>remoteHostStatus.js<br/>remoteMetrics.js"]
    KB["TerminalKeyBar.js / useTerminalKeyInput.js"]
  end

  subgraph WebHost[".NET 10 WebHost (Native AOT)"]
    RHC["RemoteHostsController<br/>CRUD/分组/测速/命令/文件"]
    RTE["RemoteTerminalEndpoints<br/>WS v2 帧"]
    RHM["RemoteHostsMetricsController<br/>或同控制器子端点"]
    RSS["RemoteHostStatusService<br/>探活缓存/单飞"]
    RTS["RemoteTerminalSessionManager<br/>上限/TTL/注册表"]
    RFS["RemoteFileSystemSessionPool<br/>60s TTL"]
    RMS["RemoteHostMetricsService<br/>固定只读脚本/Cache Decorator"]
    ADPT["IRemoteHostAdapter<br/>SshHostAdapter (SSH.NET)"]
    FACT["RemoteHostClientFactory"]
    STORE["RemoteHostStore / RemoteHostGroupStore<br/>Dapper.AOT SQLite"]
    POL["ISecurityPolicyEngine<br/>+ AllowedHostIds"]
  end

  subgraph Remote["远程主机（无 Agent）"]
    SSH["sshd / SFTP / shell"]
    PROC["/proc /sys /df /nvidia-smi(可选)"]
  end

  RHV --> TOOL & CARD & EDIT & TERM & FILES & EXEC & MON
  RHV --> CTRL
  CARD --> SHARED
  TERM --> RTERM
  TERM --> KB
  TERM --> SHARED
  FILES --> RFILE
  MON --> RMON
  MON --> SHARED
  RTERM --> SHARED
  CTRL -->|"HTTP"| RHC
  RTERM -->|"HTTP + WS v2"| RTE
  RFILE -->|"HTTP"| RHC
  RMON -->|"HTTP"| RHM
  RHC --> STORE & FACT & RSS & RFS & POL
  RHC --> RTS
  RHM --> RMS
  RMS --> FACT
  RSS --> FACT
  RTE --> RTS
  RTS --> ADPT
  RMS --> ADPT
  ADPT --> SSH
  RMS --> PROC
```

### 6.2 前端拆分方案（Phase 0 强制前置）

目标：`RemoteHostsView.js` 从 1900 行降至 **≤ 500 行**（编排 + 宿主列表骨架），所有新能力落在 ≤400 行的组件/composable/utils 中；不 violation `FE-IMPORT-BOUNDARY`（views 不互引、components 不引 views）。

| 新文件（建议路径，均为新增） | 职责 | 预计行数 | 从现有代码迁移 |
| :--- | :--- | :--- | :--- |
| `views/RemoteHostsView.js` | 路由页容器：状态编排、弹窗开关、列表/空态/移动工具栏、生命周期 | ≤450 | 保留模板骨架与导出 |
| `composables/useRemoteHosts.js` | 列表加载、搜索/协议/分组/标签过滤、CRUD、测速、批量选择 | ≤300 | 抽取 184-426 行逻辑 |
| `components/remote-hosts/RemoteHostCard.js` | 卡片展示 + 操作区 + 状态/指标摘要 | ≤280 | 迁移模板 1110-1231 |
| `components/remote-hosts/RemoteHostEditorModal.js` | 新增/编辑表单 + 指纹探测 + 表单测连 + 密码显隐 | ≤360 | 迁移模板 1232-1437 |
| `components/remote-hosts/RemoteHostTerminalModal.js` | 终端弹窗 UI：顶栏、搜索条、延迟徽标、快捷命令、软键栏、文本视图、重连提示 | ≤360 | 迁移模板 1438-1511 |
| `components/remote-hosts/RemoteHostExecModal.js` | 单次命令执行、预设、结果 | ≤220 | 迁移模板 1512-1594 |
| `components/remote-hosts/RemoteHostFilesPanel.js` | 文件弹窗/抽屉：路径、列表、多选、隐藏文件、上传队列、编辑器入口 | ≤380 | 迁移模板 1595-1810 |
| `components/remote-hosts/RemoteHostFileEditorModal.js` | 单文件编辑（含 Ctrl+S、未保存提示） | ≤220 | 迁移模板 1770+ |
| `components/remote-hosts/RemoteHostMonitorPanel.js` | 远程指标卡片/告警条/刷新/确认 | ≤350 | 新增 |
| `components/remote-hosts/RemoteHostGroupTree.js` | 分组/标签筛选（桌面侧栏 + 移动抽屉） | ≤220 | 新增 |
| `composables/useRemoteTerminalSession.js` | 会话生命周期、xterm、剪贴板、KeepAlive suspend/resume（保持现有导出契约） | ≤300 | 保留并瘦身 |
| `composables/useRemoteTerminalTransport.js` | WS v2 帧编解码、ping/pong、resize 节流、重连状态机与倒计时、写队列 | ≤260 | 新增（解决 360/400 行空间不足） |
| `composables/useRemoteFileSession.js` | 文件列表/导航/操作/上传队列/错误处理 | ≤360 | 抽取 489-854 逻辑 |
| `composables/useRemoteHostMonitor.js` | 监控轮询（可见性/路由激活）、阈值评估、告警确认 | ≤260 | 新增；复用 `hardwareHealth.js` |
| `utils/remoteHostFilters.js` | 标签 CSV ⇄ 数组、分组/状态/协议过滤、搜索匹配 | ≤120 | 抽取 184-195 |
| `utils/remoteHostStatus.js` | 主机状态 → 徽标/文案/颜色纯函数 | ≤90 | 新增 |
| `utils/remoteMetrics.js` | 远程指标归一化/分组/迷你摘要（CPU/内存/磁盘） | ≤180 | 新增 |
| `utils/remoteTerminalProtocol.js` | v2 帧序列化/解析/校验、关闭码文案表 | ≤160 | 新增，可独立单测 |

拆分验收：每个文件行数达标；`frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs` 通过；现有远程主机交互回归通过（不改变默认行为）。

> 说明：`useRemoteTerminalSession.js` 当前 360 行，任何增量都可能触碰 400 行上限，因此**必须**在 Phase 0 先把传输/协议层拆到 `useRemoteTerminalTransport.js`，否则 P0 的 ping/resize/重连无法安全加入。

### 6.3 后端模块设计

#### 6.3.1 资产模型扩展（向后兼容）

- 数据库（`DbSetup.cs` 增量 + `EnsureColumnExists`，参考 `DbSetup.cs:585+`）：
  - `remote_host.GroupId TEXT`（可空，默认 NULL = 未分组）
  - `remote_host.Enabled INTEGER NOT NULL DEFAULT 1`
  - `remote_host.MonitorEnabled INTEGER NOT NULL DEFAULT 1`
  - 可选 `remote_host.MonitorIntervalSeconds INTEGER`（为空用全局默认）
  - 可选 `remote_host.AttrsJson TEXT`（仅存白名单开关，如 `{ "hostKeyCheck": true }`；不存凭据）
- 新表 `remote_host_group(Id TEXT PRIMARY KEY, Name TEXT NOT NULL, SortOrder INTEGER, CreatedAt TEXT, UpdatedAt TEXT)`；首期单层，`ParentId` 可留空/后续再加（YAGNI）。
- `RemoteHostEntity` / `RemoteHostStore` 同步字段；`RemoteHostItemResponse` 保持现有字段并把 `tags` 继续作为 CSV（兼容 MCP/插件），新增可选 `tagList`、`groupId`、`enabled`、`monitorEnabled`、`status`、`statusText`、`lastCheckedAt`（全部有默认值；`isOnline/latencyMs` 正式填充）。
- 权限：`RemoteHostsController.List/Get/Test/...` 统一对 API Key 应用 `ApiKeyPermissionMatrix.CanAccessRemoteHost(...)`（与 `RemoteHostMcpToolProvider.cs:86-89` 对齐），修复 G5。

#### 6.3.2 主机状态探测服务（`RemoteHostStatusService`）

```csharp
public enum RemoteHostReachability { Unknown, Checking, Online, Offline, AuthFailed }

public sealed record RemoteHostProbeResult(
    string HostId,
    RemoteHostReachability Status,
    int? LatencyMs,
    string? StatusText,
    DateTimeOffset CheckedAt);

public interface IRemoteHostProbe
{
    Task<RemoteHostProbeResult> ProbeAsync(RemoteHostEntity entity, CancellationToken ct);
}
```

- **实现策略**：
  - `TcpReachabilityProbe`（默认，轻量）：TCP connect 目标 host:port，3s 超时，测 RTT → `Online/Offline`。不验证凭据、不触发 SSH 认证锁定风险。
  - `SshAuthProbe`（按需/手动「测试连接」）：复用 `SshHostAdapter.TestConnectionAsync`（`SshHostAdapter.cs:86-102`），返回 `Online/AuthFailed/Offline` + 延迟。
- **状态派生**：`Online + 手动认证失败` → `AuthFailed`（显式区分「不可达」与「凭据错误」）。
- **治理**：
  - 内存缓存（不落库），TTL 默认 30–60s；手动刷新可越过缓存。
  - 单飞（`ConcurrentDictionary<string, Lazy<Task<...>>>`）避免并发重复探测。
  - 后台批量探测：仅对 `Enabled && MonitorEnabled` 的主机，最大并发 4–8，随机抖动，拒绝在请求线程全量串行。
  - 关闭/删除/更新主机时取消对应探测并失效缓存。
- **配置**：`RemoteHosts:AliveProbeEnabled=true`、`AliveProbeIntervalSeconds=60`、`AliveProbeTimeoutSeconds=3`、`AliveProbeMaxConcurrency=6`。

#### 6.3.3 远程终端 v2 帧协议与连接治理

**兼容策略**：保留无 `v` 参数时的原始文本双向泵送（`RemoteTerminalEndpoints.cs:47-96`）以兼容旧客户端/测试；前端新代码固定携带 `?v=2`。

帧模型（扁平 record，避免多态 JSON 的 AOT 复杂度；登记 `AppJsonSerializerContext`）：

```csharp
// 客户端 → 服务端
public sealed record RemoteTerminalInputFrame(string Type, string? Data);          // {"type":"input","data":"..."}
public sealed record RemoteTerminalResizeFrame(int Cols, int Rows);                 // {"type":"resize","cols":120,"rows":40}
public sealed record RemoteTerminalPingFrame(string Type, long? Ts);                // {"type":"ping","ts":1735000000000}
// 服务端 → 客户端
public sealed record RemoteTerminalOutputFrame(string Type, string Data, bool Truncated = false); // {"type":"output","data":"..."}
public sealed record RemoteTerminalPongFrame(string Type, long? Ts);
public sealed record RemoteTerminalExitFrame(string Type, string? Reason);
```

- **序列化约定**：控制帧统一 `{"type":...}`；输出为 UTF-8 文本（SSH ShellStream 已是文本流），若未来需要二进制再扩展 `base64` 字段（P2）。
- **写串行化**：所有 `SendAsync`（输出泵、pong、Close）经 `SemaphoreSlim(1,1)`（参考 `TerminalEndpoints.cs:80`），修复 G1。
- **resize**：`SshRemoteTerminalSession.ResizeAsync` 调用 SSH.NET `ShellStream.ChangeWindowSize(cols, rows)`（**待验证** 2026.0.0 API 签名；若不可用则通过 `SshClient.CreateCommand("stty cols ... rows ...")` 风险高，不作为首选）。前端仅在尺寸变化且夹取后发送（20–500 × 8–200，与现有 `TERMINAL_SIZE` 一致）。
- **ping/pong**：仅 v2 帧；前端复用 `createLatencyProbe`（5s 间隔、5s 超时、页面隐藏停止），展示沿用 `latencyLevel/latencyBadgeClass`。
- **会话治理**：
  - `RemoteTerminalSessionManager` 增加：每主机/全局最大会话数（建议 8/32）、空闲超时（如 30min 或不可见 10min）、注册 `HostId` 索引、`CloseByHostAsync(hostId)`。
  - `RemoteHostsController.Update/Delete`、`SshHostAdapter` 配置变更时调用 `CloseByHostAsync` 与 `sessionPool.Invalidate(id)`（修复 G3）。
  - WS 断开时 `finally` 保持当前关闭逻辑（`RemoteTerminalEndpoints.cs:96`）。
- **关闭码/重连**：服务端正常关闭使用 1000；鉴权失败保持 HTTP 401；会话不存在 404。前端维护关闭码 → 中文提示映射，并对非 1000 场景提供重连倒计时（可手动立即重连/关闭自动重连）。重连前先 `cleanupTerminal()` 并重新 `POST Session`，避免复用已关闭会话。

#### 6.3.4 远程主机指标采集（无 Agent）

**采集原则**：只读、固定脚本、无用户输入拼接、单次 SSH Exec 批量完成、严格超时与输出上限、失败静默降级、可被全局/主机开关关闭。

- **接口（接口隔离，不污染 `IRemoteHostAdapter`）**：

```csharp
public interface IRemoteHostMetricsCollector
{
    string Platform { get; } // "linux" | "unsupported"
    Task<IReadOnlyList<HardwareMetric>> CollectAsync(RemoteHostEntity host, RemoteHostAdapterHandle handle, CancellationToken ct);
}

public sealed record RemoteHostMetricsSnapshot(
    string HostId,
    DateTimeOffset SampledAt,
    long DurationMs,
    bool Partial,
    IReadOnlyList<string> Warnings,
    IReadOnlyList<HardwareMetric> Metrics);
```

- **复用现有连接**：通过 `RemoteHostClientFactory` 创建临时 adapter/`SshClient` 执行一次固定命令；**不**为每次采集新建长连接池条目；使用 `SemaphoreSlim` 限制单主机并发采集为 1。为降低握手成本，可在 `RemoteFileSystemSessionPool` 之外增加轻量 `RemoteExecSessionPool`（P1，或先在指标服务内复用已有 SFTP 池关联的 `SshClient`，需评估并发安全；**待验证** SSH.NET `SshClient` 多命令并发语义）。
- **Linux 固定脚本（只读，输出分段标记，全部存在性判断）**：
  - CPU：读取 `/proc/stat` 两次? 单次采样无法算利用率；采用「本次即时采样 + 服务端保存上一次计数器」计算间隔使用率；首次返回 `unknown/0` 或使用 `top` 不可取（避免重负载）。更简单：读取 `/proc/loadavg`、`/proc/uptime`、`/proc/cpuinfo` + `/proc/stat` 差值（按主机缓存上一次采样，最小间隔 ≥ 5s）。
  - 内存：`/proc/meminfo`（MemTotal/MemAvailable/MemFree/SwapTotal/SwapFree）。
  - 磁盘：`df -Pk`（过滤伪文件系统 `tmpfs/devtmpfs/overlay`? 保留根与真实挂载，白名单过滤）。
  - 网络：`/proc/net/dev`（速率需二次采样，与 CPU 同法；首采总量）。
  - 负载/运行时长：`/proc/loadavg`、`/proc/uptime`。
  - 系统：`/etc/os-release`（HostName/OsName）。
  - 硬件（P1，条件执行）：`/sys/class/thermal/thermal_zone*/type,temp`、`/sys/class/hwmon/hwmon*/name,temp*_input,fan*_input`、可选 `nvidia-smi --query-gpu=...`（`command -v` 存在才执行，2s 超时）、`df` 容量健康。
  - 输出标注：每段以 `@@SECTION@@` 行分隔；服务端解析器纯函数化（便于单测），对单段缺失/格式异常只产生 warning，不影响整体。
- **缓存装饰器**：`CachedRemoteMetricsCollector`，TTL 默认 15s、负缓存 30s、单飞；GET 只读缓存或触发受控采集（建议：GET 若缓存过期则触发一次带 4s 超时的采集，超时返回缓存旧值 + `stale: true`，不阻塞请求线程）。
- **并发与防风暴**：全局 `SemaphoreSlim(4)`；每主机单飞；监控面板轮询默认 15s 且仅路由激活 + 页面可见 + 面板打开时；主机卡片摘要仅在列表加载/手动刷新/低频（60s）可触发，避免 N 台主机同时 SSH。
- **非 Linux/异常**：返回空指标 + `unsupported`/warnings；不报 500；不记录凭据。
- **安全**：脚本为固定常量；主机地址/端口来自已解密实体但仅用于连接参数；输出大小上限（如 256KB）防止远端恶意/异常输出；不执行远端任意命令。
- **策略**：新增配置 `RemoteHosts:MetricsEnabled=true`；API Key 调用指标端点时要求 `RemoteHostsAccess` 且主机在 `AllowedHostIds`（可复用 `SecurityTargetDomain.RemoteCommand` 的只读虚拟动作或新增只读域，**待产品确认**；推荐先按 `RemoteHostsAccess` + host scope，避免影响现有策略模板枚举/AOT）。
- **AOT**：`RemoteHostMetricsSnapshot`、分组 DTO、终端 v2 帧全部登记 `AppJsonSerializerContext`。

#### 6.3.5 SFTP / 文件增强

- **后端增量**：
  - 新增 `chmod` 动作到 `RemoteFileActionRequest`（`RemoteFileContracts.cs:31-35` 已有 Action 字段，新增 `mode` 可选）：`SshRemoteFileSystem` 使用 `SftpClient.ChangePermissions(path, short mode)`（**待验证** API）；`SshExecRemoteFileSystem` 使用 `chmod` 固定转义参数；`CheckPolicyAsync(RemoteFile, "Write", path)` + 操作日志。
  - 上传增加大小上限配置（如 100MB，可配）与超时；`UploadFile` 已流式读取，保持不整文件入内存（`RemoteHostsController.cs:561-600`）。
  - 批量删除/移动（可选 P1）：新增 `POST /api/RemoteHosts/{id}/Files/BatchAction`，单请求多次操作、限数量（如 50）、逐项结果；或前端循环调用既有 Action（KISS，先前端循环 + 并发 1–2，服务端 P2）。
  - 隐藏文件：无需后端改动（两套文件系统均返回点文件）；前端按 `name.startsWith('.')` 过滤。
- **前端增量**：
  - `useRemoteFileSession` 维护 `showHidden`、路径历史、加载中互斥（避免快速点击目录竞态：请求序号/Abort）。
  - 上传队列：状态 `queued/uploading/success/error/cancelled`，并发 2，`api/client.js` 新增 `httpUpload` 可选 `onProgress` 与 `signal`（**注意**：当前 `httpUpload` 用 `fetch` 无进度事件，**待验证**是否改为 XHR 或接受无进度；最小方案先提供文件级 loading 与多文件顺序队列，进度条 P1 再通过 `XMLHttpRequest` 实现，且所有 URL 继续来自 `config.js`，保持 FE-NO-FETCH/FE-API-OWNERSHIP）。
  - 拖拽上传：监听 `dragenter/over/dragleave/drop`，展示遮罩提示；仅桌面端启用，移动端保留按钮选择。
  - 文件预览/编辑：保持纯文本 `<textarea>` 编辑器（零依赖），增加 Ctrl+S、未保存关闭确认、行号（可选纯 CSS/简单渲染）。

#### 6.3.6 批量执行与快捷指令

- **快捷指令**：前端内置片段分组（系统/磁盘/网络/Docker/日志）与用户自定义片段；点击可「填入命令框」或「直接发送到终端」。用户片段持久化需经 `api/client.js` 的 `readUiStorage/writeUiStorage` 封装（遵守 FE-STORAGE，禁止业务文件直用 localStorage/sessionStorage）。服务端共享片段库 P2（需权限模型）。
- **批量非交互执行（P1）**：
  - 前端：主机卡片勾选（桌面多选 / 移动端「选择模式」）→ 批量操作条 → 确认弹窗（列出主机数、命令、超时、只读提示；危险命令关键词二次确认）→ 逐主机结果列表（可展开 stdout/stderr）。
  - 后端：`POST /api/RemoteHosts/BatchExec`（`hostIds[]`, `command`, `timeoutSeconds`）；校验主机数上限（如 20）、命令长度、逐主机 `CheckPolicyAsync(RemoteCommand,"Execute")`、全局并发 3、每主机 30s 超时、操作日志；返回 `[{hostId, success, exitCode, output, errorOutput, durationMs, error}]`。失败不中断其他主机。禁止实时向交互终端广播写（避免不可控）。
  - AOT 新 DTO 登记；输出截断上限（如每主机 64KB）。

### 6.4 远程硬件监控与告警复用设计

- **数据形状复用**：`HardwareMetric`（`SystemStatusModels.cs:104-124`）字段为通用指标：建议远程采集映射：
  - `Kind=cpu`：`Value=UsagePercent`，`Total=CoreCount`（用 `Detail` 或新增字段？避免改契约：用 `Detail="cores=8;load1=..."` 或扩展可选字段——更清晰是新增 `Extra` 字典但 AOT 字典序列化可用；建议新增可选 `Detail` 字符串即可）。
  - `Kind=memory`：`Value=UsagePercent`, `Used=UsedBytes`, `Total=TotalBytes`, `Unit="%"`。
  - `Kind=disk`：每个挂载点一个 Metric，`Id=disk:/`，`Value=UsagePercent`, `Used/Total` 字节，`Detail=fs`。
  - `Kind=network`：每网卡一个 Metric，`Value=RecvBytesPerSec`, `Used=SentBytesPerSec`（语义略别扭；建议远程专用 `RemoteHostMetric` 或在 `HardwareMetric` 增加 `Kind=network_rx/tx` 两个指标；最终选 `Kind=network` + `Detail` JSON 字符串不优雅）。**建议**：复用形状但明确 `Kind` 枚举：`cpu`、`memory`、`disk`、`load`、`temperature`、`fan`、`gpu`、`network`、`uptime`，并在 `RemoteMetrics` 前端映射器里解析 `Detail`（如 `{"rxBps":...,"txBps":...}`，纯字符串展示）。避免修改本机已有 DTO 语义。
  - `Status`：后端返回 `unknown`（原始采集）或简单 `ok`；最终告警状态由前端 `evaluateHardwareHealth` 统一判定，避免后端/前端双套阈值。若未来需要后端告警（P2），仅在后端复用相同阈值常量并明确单一事实源。
- **阈值与告警**：复用 `utils/hardwareHealth.js`：
  - 默认阈值（CPU 使用率 warn 85/crit 95，内存 warn 85/crit 95，磁盘 warn 85/crit 95，温度 warn 75/crit 85，GPU 温度 warn 80/crit 90），允许按主机覆盖（P2）。
  - 状态机：`Ok → Warning`（连续 ≥2 次，迟滞 5）→ `Critical`（≥1 次）→ `Acknowledged`（用户内存确认）→ `Ok`（回落）。`[已核实]` `hardwareHealth.js:45-178` 已实现温度/百分比/迟滞/连续次数评估，直接调用，不为远程另写一套。
- **轮询与生命周期**：
  - 仅当 `RemoteHostMonitorPanel` 打开或主机卡片告警摘要启用、路由处于激活、页面 `document.visibilityState === 'visible'` 时，每 15s 拉取；`onDeactivated` / `onBeforeUnmount` / `visibilitychange hidden` 停止定时器。
  - 多主机摘要采用单端点批量查询 `GET /api/RemoteHosts/Metrics?ids=a,b,c`（服务端复用缓存，受并发上限约束），避免 N 个请求；返回逐主机快照（含 `stale/errors`）。
- **安全**：指标不包含用户名/环境变量/完整命令行/文件内容；`Detail` 仅放采集元数据；日志不记录凭据与完整 SSH 输出（只记时长/错误类型）；响应大小上限。

### 6.5 远程终端交互增强落点

| 能力 | 落点 | 复用 | 说明 |
| :--- | :--- | :--- | :--- |
| 搜索 | `RemoteHostTerminalModal` + `utils/terminalSearch.js` + `TerminalSearchBar.js` | 100% 复用 | Ctrl+F，Enter/Shift+Enter，Esc 关闭清选区；不发送 WS |
| 延迟 | `useRemoteTerminalTransport.js` + `utils/terminalLatency.js` | 100% 复用 | WS v2 ping/pong；桌面顶栏徽标，移动端隐藏 |
| 重连 | `useRemoteTerminalTransport.js` | 关闭码文案参考 `terminal-disconnect.ts` | 非 1000 显示倒计时与「立即重连」；KeepAlive 失活不自动重连 |
| resize | 前端 `safeFit` 后发 `resize` 帧 + 后端 `ResizeAsync` | 既有夹取逻辑 | 节流（如 120ms）避免抖动 |
| 快捷指令 | `RemoteHostTerminalModal` 顶栏/抽屉 | 既有 `QUICK_COMMANDS` + 新内置片段 | 不改变 `TerminalKeyBar` 布局 |
| 移动端 | 保持 `TerminalKeyBar`、`useTerminalKeyInput`、`visualViewport` CSS 变量 | 既有 | 搜索条浮层覆盖，不占高度；不新增底部栏 |
| 主机工具（P1） | 后端新只读端点 + 复用/扩展现有 `TerminalHostTools` | 复用展示组件 | 先只读进程/网络；信号操作 P2 且需策略+审计 |

---

## 7. 关键时序图

### 7.1 远程指标采集（缓存 + 单飞 + 并发上限）

```mermaid
sequenceDiagram
  participant UI as RemoteHostMonitorPanel (15s)
  participant API as RemoteHostsMetricsController
  participant SVC as RemoteHostMetricsService
  participant CACHE as CachedRemoteMetricsCollector
  participant AD as SshHostAdapter / Collector
  participant H as Remote Host
  UI->>API: GET /api/RemoteHosts/{id}/Metrics
  API->>API: 鉴权 + AllowedHostIds + MonitorEnabled
  API->>SVC: GetSnapshotAsync(hostId)
  SVC->>CACHE: GetOrCollect(hostId, ttl=15s)
  alt 缓存命中
    CACHE-->>SVC: snapshot (fresh)
  else 缓存过期
    CACHE->>CACHE: 单飞锁(hostId)
    CACHE->>AD: 获取全局并发许可(<=4) + Exec 固定脚本(timeout 4s)
    AD->>H: SSH Exec (read-only)
    H-->>AD: @@SECTION@@ 输出
    AD-->>CACHE: 解析指标 + warnings
    CACHE-->>SVC: snapshot
    CACHE->>CACHE: 写入缓存; 失败负缓存 30s
  end
  SVC-->>API: snapshot
  API-->>UI: 200 JSON (AOT 源生成)
```

### 7.2 远程终端 v2：resize / ping / 重连

```mermaid
sequenceDiagram
  participant U as 用户
  participant M as RemoteHostTerminalModal
  participant TR as useRemoteTerminalTransport
  participant API as RemoteHostsController
  participant WS as RemoteTerminalEndpoints
  participant SSH as SshRemoteTerminalSession
  U->>M: 点击主机「终端」
  M->>API: POST /api/RemoteHosts/{id}/Terminal/Session {columns,rows}
  API->>SSH: OpenTerminalAsync
  API-->>M: {sessionId}
  M->>TR: connect(ws?v=2)
  TR->>WS: WS connect (Cookie auth)
  WS->>SSH: attach pumps
  loop 尺寸变化
    M->>TR: fit(cols,rows) (夹取+节流)
    TR->>WS: {"type":"resize","cols":C,"rows":R}
    WS->>SSH: ResizeAsync(C,R) -> ChangeWindowSize
  end
  loop 每 5s 且页面可见
    TR->>WS: {"type":"ping","ts":T0}
    WS-->>TR: {"type":"pong","ts":T0}
    TR->>M: latency = now - T0
  end
  WS-->>TR: {"type":"output","data":"..."}
  TR->>M: term.write(data)
  alt 异常断开 (code != 1000)
    WS-->>TR: Close(code,reason)
    TR->>M: 显示关闭码说明 + 重连倒计时
    U->>M: 立即重连/等待自动重连
    M->>API: POST 新 Session（不复用旧 sessionId）
  end
```

### 7.3 SFTP 拖拽/多文件上传队列

```mermaid
sequenceDiagram
  participant U as 用户
  participant FP as RemoteHostFilesPanel
  participant Q as useRemoteFileSession(队列)
  participant CL as api/client.js httpUpload
  participant API as RemoteHostsController
  participant FS as ResilientRemoteFileSystem
  U->>FP: 拖拽多个文件到目录 /path
  FP->>Q: enqueue([{file, dir:'/path'}])
  Q->>Q: 并发<=2; 状态 queued -> uploading
  Q->>CL: POST /api/RemoteHosts/{id}/Files/Upload?path=/path (multipart)
  CL->>API: stream upload (size/timeout limit)
  API->>FS: WriteFileStreamAsync
  FS-->>API: ok / error
  API-->>Q: {ok, message}
  Q->>FP: 更新逐文件状态/进度/错误
  U->>FP: 取消/重试单个任务
  FP->>Q: cancel/retry (AbortController / 重新入队)
```

### 7.4 受控批量非交互执行（P1）

```mermaid
sequenceDiagram
  participant U as 用户
  participant V as RemoteHostsView
  participant API as RemoteHostsController
  participant POL as SecurityPolicyEngine
  participant AD as SshHostAdapter
  participant H as 多台远程主机
  U->>V: 勾选 N 台主机 + 输入命令 + 确认
  V->>API: POST /api/RemoteHosts/BatchExec {hostIds,command,timeout}
  API->>API: 限制 N<=20; 记录操作日志
  loop 每个 hostId (全局并发<=3)
    API->>POL: CheckPolicy(RemoteCommand, Execute, hostId, command)
    alt 拒绝
      API->>API: 记录 denied 结果
    else 允许
      API->>AD: ExecuteCommandAsync(command, timeout)
      AD->>H: SSH Exec
      H-->>AD: stdout/stderr/exit
      AD-->>API: 截断并记录结果
    end
  end
  API-->>V: 逐主机结果数组
  V->>U: 结果面板（成功/失败/耗时/输出）
```

---

## 8. 状态机与判定表

### 8.1 主机连通状态机

```mermaid
stateDiagram-v2
  [*] --> Unknown
  Unknown --> Checking: 手动测速/后台探测
  Checking --> Online: TCP 可达(<=3s)
  Checking --> Offline: 超时/拒绝/不可解析
  Checking --> AuthFailed: TCP 可达但认证失败(完整测速)
  Online --> Checking: 再次探测
  Online --> Offline: 探测失败(连续>=2次或手动明确失败)
  Offline --> Checking: 再次探测
  AuthFailed --> Checking: 修改凭据后测速
```

判定表（后端/前端均以纯函数实现）：

| 条件 | 状态 | latencyMs | 展示 |
| :--- | :--- | :--- | :--- |
| 从未探测 / 已禁用 / 探测服务关闭 | Unknown | null | 灰色圆点 `未检测` |
| 探测进行中 | Checking | null | 旋转图标 `检测中` |
| TCP connect 成功，≤3s | Online | RTT | 绿色圆点 + 延迟徽标 |
| TCP connect 成功但完整认证失败 | AuthFailed | null | 黄色/红色 `认证失败` + tooltip |
| TCP connect 超时/拒绝（单次失败？默认需连续 2 次或手动确认） | Offline | null | 红色 `离线` |
| 主机 `Enabled=false` | Disabled | null | 不自动探测，禁止连接 |

> 说明：单次兜底为了避免误报，后台探测连续 2 次失败才从 Online → Offline；手动点击「测试连接」的失败立即反映（但仅前端提示，不强制覆盖后台状态，除非同时刷新状态）。

### 8.2 告警健康状态机（复用 `hardwareHealth.js`）

```mermaid
stateDiagram-v2
  [*] --> Unknown
  Unknown --> Ok: 有可用指标且低于阈值
  Ok --> Warning: value >= warn 且连续>=2次
  Warning --> Critical: value >= crit
  Warning --> Ok: value < warn - hysteresis
  Critical --> Warning: value < crit - hysteresis
  Critical --> Acknowledged: 用户确认(内存态)
  Acknowledged --> Ok: 指标回落
  Acknowledged --> Critical: 再次超临界(新事件)
```

| 输入 | 输出 | 行为 |
| :--- | :--- | :--- |
| 指标缺失 / 采集失败 / 主机离线 | Unknown 或保留上次值(stale) | 显示「不可用/数据过期」，不告警 |
| `value < warn - hyst` | Ok | 清除告警；重置连续计数 |
| `warn <= value < crit` 连续 < 2 次 | 保持上一状态 | 避免抖动 |
| `warn <= value < crit` 连续 ≥ 2 次 | Warning | 黄色徽标 |
| `value >= crit` | Critical | 红色徽标 + 面板告警条 |
| 已确认且仍 Critical | Acknowledged | 不重复提示，保留红色 |
| 任一数值为 NaN/负值/格式异常 | 忽略该项 | 不误报，记 warning |

### 8.3 远程终端连接状态机

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Creating: 打开终端
  Creating --> Connecting: 获取 sessionId
  Creating --> Error: 创建失败
  Connecting --> Connected: WS open
  Connecting --> Error: WS error/close(4000+)
  Connected --> Disconnected: WS close 1000
  Connected --> Reconnecting: WS close != 1000
  Reconnecting --> Creating: 倒计时结束/点击重连
  Reconnecting --> Disconnected: 用户取消自动重连
  Error --> Creating: 手动重连
  Connected --> Suspended: KeepAlive deactivated
  Suspended --> Creating: KeepAlive activated 且弹窗仍开
  Disconnected --> Idle: 关闭弹窗
  Error --> Idle: 关闭弹窗
```

| 事件 | 动作 |
| :--- | :--- |
| `onDeactivated` / 卸载 | 关闭 WS、销毁 xterm、调用 DELETE session（现有 `cleanupTerminal`/`suspendTerminal`），停止 ping 探针与重连定时器 |
| 页面隐藏 | 暂停延迟探针（`terminalLatency.js` 已有可见性判断/调用方停止） |
| WS 非 1000 关闭 | 显示关闭码文案 + 重连倒计时；`resumeTerminal` 不自动恢复已失活会话 |
| 重连成功 | 新 `sessionId`，重新 `fit` 并发送 resize 帧 |

---

## 9. 接口契约与数据模型

### 9.1 数据库增量（向后兼容，`EnsureColumnExists`）

| 表 | 新增列/表 | 类型/默认 | 说明 |
| :--- | :--- | :--- | :--- |
| `remote_host` | `GroupId` | TEXT NULL | 所属分组；NULL=未分组 |
| `remote_host` | `Enabled` | INTEGER NOT NULL DEFAULT 1 | 禁用后不自动探测/禁止连接（可选） |
| `remote_host` | `MonitorEnabled` | INTEGER NOT NULL DEFAULT 1 | 是否参与远程指标采集/摘要 |
| `remote_host_group`（新表） | `Id, Name, SortOrder, CreatedAt, UpdatedAt` | — | 单层分组；`EnsureTable` 自动创建 |
| 索引 | `idx_remote_host_group` | `(GroupId, SortOrder)` | 列表过滤 |

> `remote_host` 参与节点配置同步（`NodeConfigSyncSchema.cs:122`），新增普通列会被同步；需确认同步 Schema 是否显式列字段（若显式，需追加列名；**待验证**实现后在节点同步用例中覆盖）。凭据列仍只走加密列排除规则。

### 9.2 HTTP 接口清单

| 方法与路径 | 变更 | 说明 | 兼容性 |
| :--- | :--- | :--- | :--- |
| `GET /api/RemoteHosts` | 扩展响应字段 | 新增 `groupId/enabled/monitorEnabled/tagList/status/statusText/lastCheckedAt`；填充既有 `isOnline/latencyMs` | 向后兼容（新增字段，可选） |
| `POST/PUT/DELETE /api/RemoteHosts/{id}` | 扩展请求/行为 | 接受 `groupId/enabled/monitorEnabled`；Delete/Update 清理会话与池 | 兼容（旧请求字段缺省=不改/默认值） |
| `POST /api/RemoteHosts/{id}/Test` | 不变/扩展 | 返回可区分 `status`（auth/offline）；保持 `success/latencyMs/errorMessage` | 向后兼容 |
| `POST /api/RemoteHosts/TestBatch`（或 `/Probe`） | 新增 | 批量轻量 TCP 探测 / 逐主机结果，限 50 台 | 新端点 |
| `GET /api/RemoteHosts/Groups` / `POST/PUT/DELETE .../Groups` | 新增 | 分组 CRUD | 新端点 |
| `POST /api/RemoteHosts/Sort` | 新增 | 批量更新排序（id + sortOrder），限 100 | 新端点 |
| `POST /api/RemoteHosts/BatchExec` | 新增（P1） | 受控批量非交互执行 | 新端点 |
| `GET /api/RemoteHosts/{id}/Metrics` | 新增 | 单主机指标快照（缓存/降级） | 新端点 |
| `GET /api/RemoteHosts/Metrics?ids=` | 新增 | 多主机摘要（缓存；限 20 台） | 新端点 |
| `POST /api/RemoteHosts/{id}/Files/Action` | 扩展 `action=chmod` | 新增 `mode` 字段（P1） | 兼容 |
| 既有 Files Upload/Download/Content | 增大小/超时限制 | 返回明确 413/504 信封 | 兼容 |
| `WS /api/remote-hosts/{id}/terminal/ws/{sessionId}?v=2` | 新增 v2 帧 | 默认无 `v` 保持原始文本 | 向后兼容 |
| `POST /api/RemoteHosts/{id}/Terminal/Session` | 会话上限/TTL | 超限返回 429/409 明确消息 | 新增错误码 |

> 所有新增路径必须同步登记到 `wwwroot/app/config.js`（FE-API-OWNERSHIP）及后端路由映射（`EndpointsMapper.g.cs` 若为生成产物则执行生成流程，禁止手改或遗漏，确保 `FE-API-METHOD` 门禁通过）。

### 9.3 远程指标响应示例（占位值）

```json
{
  "hostId": "host-id-placeholder",
  "sampledAt": "2026-12-23T08:00:00Z",
  "durationMs": 320,
  "stale": false,
  "partial": false,
  "warnings": [],
  "metrics": [
    { "id": "cpu", "kind": "cpu", "name": "CPU", "value": 23.5, "unit": "%", "status": "unknown", "source": "ssh-proc" },
    { "id": "memory", "kind": "memory", "name": "Memory", "value": 61.2, "total": 16777216, "used": 10265728, "unit": "%", "status": "unknown", "source": "ssh-proc" },
    { "id": "disk:/", "kind": "disk", "name": "/", "value": 72.0, "total": 107374182400, "used": 77309411328, "unit": "%", "status": "unknown", "source": "ssh-df" },
    { "id": "load", "kind": "load", "name": "load", "value": 0.42, "unit": "", "status": "unknown", "source": "ssh-proc", "detail": "0.42 0.38 0.31" }
  ]
}
```

### 9.4 终端 v2 帧（示例）

```json
// 客户端
{"type":"input","data":"ls -la\r"}
{"type":"resize","cols":120,"rows":40}
{"type":"ping","ts":1766476800000}
// 服务端
{"type":"output","data":"total 0\r\n"}
{"type":"pong","ts":1766476800000}
{"type":"exit","reason":"session_closed"}
```

### 9.5 配置项（appsettings / 环境变量，均可关闭）

| 配置 | 默认 | 作用 |
| :--- | :--- | :--- |
| `RemoteHosts:AliveProbeEnabled` | true | 状态探测总开关 |
| `RemoteHosts:AliveProbeIntervalSeconds` | 60 | 后台探测周期 |
| `RemoteHosts:AliveProbeTimeoutSeconds` | 3 | TCP/探测超时 |
| `RemoteHosts:AliveProbeMaxConcurrency` | 6 | 探测并发上限 |
| `RemoteHosts:MetricsEnabled` | true | 远程指标总开关 |
| `RemoteHosts:MetricsCacheSeconds` | 15 | 指标缓存 TTL |
| `RemoteHosts:MetricsTimeoutSeconds` | 4 | SSH 采集命令超时 |
| `RemoteHosts:MetricsMaxConcurrency` | 4 | 全局采集并发上限 |
| `RemoteHosts:MetricsOutputMaxBytes` | 262144 | 输出保护上限 |
| `RemoteHosts:MaxTerminalSessionsPerHost` | 8 | 终端会话上限 |
| `RemoteHosts:TerminalIdleMinutes` | 30 | 终端会话空闲清理 |
| `RemoteHosts:UploadMaxBytes` | 104857600 | 单文件上传上限 |
| `RemoteHosts:EnableTerminalV2` | true | 远程终端 v2 帧开关（回退用） |
| `RemoteHosts:RequireHostKeyFingerprint` | false | 指纹严格校验（兼容旧主机默认关闭） |

---

## 10. 交叉影响与规避策略（重点）

| 影响面 | 风险/证据 | 规避策略 |
| :--- | :--- | :--- |
| **前端门禁 `FE-FILE-SIZE-LIMIT`** | `RemoteHostsView.js` 1900 行（上限 2000）；`useRemoteTerminalSession.js` 360 行（非视图上限 400）；`frontend-gate.cjs:969-977` | Phase 0 先拆分（见 6.2）；新组件/composable/utils 全部 ≤400 行；视图只做编排；CI 必跑 gate |
| **`FE-IMPORT-BOUNDARY`** | views 禁止互引、components 禁止引 views（`frontend-gate.cjs:544-553`） | 组件通过 props/emit 与 composable 通信；`components/remote-hosts/*` 只引 `components/*`、`composables/*`、`utils/*` |
| **`FE-STORAGE`** | 新偏好（隐藏文件、分组折叠、告警确认、自定义片段）若直用 storage 会失败（`frontend-gate.cjs:522-524`） | 全部经 `api/client.js` 的 `readUiStorage/writeUiStorage` 或内存态；告警确认默认仅内存；不新增白名单 |
| **`FE-WS-REMOTE-AUTH`** | 远程 WS 必须走 `API.remoteHosts.ws` → `buildActiveNodeWsUrl`，禁止 `?token=`（`config.js:265`；`frontend-gate.cjs:1497-1511`） | 新终端 v2 继续复用现有 URL 构造与 Cookie 鉴权；不在 URL 拼接凭据/票据；重连仍经 API 建会话 |
| **`FE-API-OWNERSHIP` / `FE-API-METHOD`** | API 路径只允许在 `config.js`；HTTP 动词需与后端路由映射一致 | 所有新端点先登记 `config.js` 与后端路由（生成映射）；前端统一 `http()`/`httpUpload()` 信封处理 |
| **本机终端 `TerminalView.js` / `TerminalEndpoints.cs` / PTY .so** | 共享 xterm/搜索/延迟模块与本机 WS v2 语义（关闭码、takeover、只读镜像） | 不改 `liblinuxwebtool_pty.so`；不修改本机 `TerminalEndpoints` 行为；远程终端独立实现 v2 帧（复用纯 utils，不共享 WS/定时器实例）；搜索/延迟 API 保持兼容，新增可选参数默认关闭 |
| **本机监控 `SystemStatusView.js` / `SystemStatusProvider.cs`** | 复用 `HardwareMetric` 形状与 `hardwareHealth.js`；若共享缓存/定时器会互相影响 | 远程采集使用独立服务、独立缓存与并发信号量；不改 `SystemStatusProvider`/`SystemStatusSampleService`；`hardwareHealth.js` 保持纯函数，不引入全局状态；阈值常量可由远程映射层传入自定义覆盖 |
| **远程监控性能/SSH 风暴** | 多主机轮询会触发大量 SSH 握手；本机 `SystemStatusProvider` 外部命令已较重（见既有文档） | 15s TTL + 单飞 + 全局并发 ≤4 + 前台可见才轮询 + 主机数上限/分页；GET 超时返回 `stale` 缓存；禁止在列表加载时同步全量采集；指标采集与 SFTP 池分离治理 |
| **SSH 连接池与资源泄露** | `RemoteFileSystemSessionPool` 60s TTL（`RemoteFileSystemSessionPool.cs:26`）；终端会话无上限（G3）；Delete/Update 未清理（`RemoteHostsController.cs:85-152`） | 新增 `CloseByHostAsync` 与 `Invalidate` 调用；终端会话上限/TTL/空闲清理；指标采集用短连接且受并发限制；所有异步任务 CancellationToken + 超时；`DisposeAsync` 兜底；新增单测断言删除后池/会话被清理 |
| **WS 并发写** | 输出泵与关闭/pong 可能并发 `SendAsync`（G1） | 与 `TerminalEndpoints.cs:80` 一致引入 `SemaphoreSlim(1,1)` 串行化所有写；关闭路径使用同一锁；回归关闭码时序 |
| **协议兼容** | 旧客户端可能仍连接原始文本 WS | 无 `v` 参数保持原行为；前端显式 `?v=2`；服务端对未知帧类型忽略并继续；关闭码与错误语义保持 401/404 |
| **KeepAlive 路由** | `/remote-hosts` `keepAlive: true`（`router/index.js:9`）；失活后定时器/WS 泄漏 | 终端沿用 suspend/resume；新增监控轮询、探测刷新、上传队列在 `onDeactivated` 停止/暂停；`onBeforeUnmount` 清理全部定时器、AbortController、WS；重连定时器在失活时清除 |
| **工作台托盘/全局模态** | 新增全局告警弹窗可能与托盘/终端弹窗叠加 | 默认仅面板内告警条，不做全局弹窗（P2 再评估）；不新增 `window.*` 监听（FE-TEMPLATE-WINDOW / FE-IFRAME-MSG-SOURCE）；模态遵守 ARIA/遮罩门禁 |
| **AOT 裁剪与序列化** | 新 DTO/枚举/帧未登记会在 Native AOT 下运行时失败；避免反射/动态 JSON | 所有新 record 登记 `AppJsonSerializerContext`（参考 401-446）；使用源生成 `JsonSerializerContext.Default.*`；不使用 `JsonSerializer.Serialize(object)`；单测覆盖序列化 round-trip |
| **SSH.NET AOT/版本** | SSH.NET 2026.0.0；`ChangeWindowSize`/指纹事件/`ChangePermissions` API 需确认；AOT 下反射风险 | 实现前以编译+发布二进制冒烟验证；优先使用公开稳定 API；不引入反射调用（当前 `SshRemoteTerminalSession.cs:28` 注释提到反射，属于反模式，实施时改为公开 API 或显式失败降级） |
| **凭据安全与脱敏** | 新指标/探活/批量功能可能接触解密凭据；文档/日志不得输出 | 凭据仅在 `RemoteHostClientFactory` 内部解密并直接传给 SSH 客户端；日志只记 hostId/耗时/错误类型；响应 DTO 永不包含 credential/passphrase；测试使用占位 mock；文档/示例用 `<ADMIN_PASSWORD>`、`example.com` |
| **API Key 权限边界** | HTTP 控制器未统一校验 `AllowedHostIds`（G5）；新端点若遗漏会扩大越权 | 抽象统一 helper（`CanAccessHost(apiKey, hostId)`），List/Get/Test/Metrics/Files/Exec/BatchExec 全部调用；策略域沿用 `RemoteCommand/RemoteFile`，指标只读使用 `RemoteHostsAccess`+host scope；新增安全单测 |
| **主机指纹校验** | 已存指纹未用于连接（G4）；直接启用严格校验会破坏既有主机 | 默认 `RequireHostKeyFingerprint=false`（TOFU + 指纹不匹配仅记录/警告）；提供每主机/全局严格模式；接入前验证 SSH.NET `HostKeyReceived` 事件可用性；测试用 mock 指纹 |
| **节点配置同步** | `remote_host` 参与 `NodeConfigSyncSchema`（`NodeConfigSyncSchema.cs:122`） | 新增列需同步 Schema 定义与测试；加密列不被同步；分组表若纳入同步需显式声明；避免把瞬态状态（online/latency/指标）落库 |
| **MCP 工具** | 已有 remote_* 工具与权限投影（`RemoteHostMcpToolProvider.cs`） | 本次不破坏既有工具契约；如需暴露远程指标，新增独立工具并走同一 `AllowedHostIds` 投影；不返回凭据 |
| **文件下载鉴权回归** | `RemoteHostDownloadAuthTests` 覆盖资源票据/双密钥 JWT | 不改变下载 URL 与票据机制；上传/下载限流不改变鉴权头处理；回归该测试类 |
| **测试与既有行为** | `RemoteHostConnectionTestUnitTests` 依赖现有 store/protector 行为；远程主机前端可能有 Puppeteer/契约测试 | 保持 `HostCredentialProtector` 与现有请求字段语义；新增可选字段默认值不改变旧行为；新增测试独立文件 |
| **移动端 UI 门禁** | `FE-CONTAINER-HEIGHT-LIMIT`、`FE-TOOLBAR-OVERFLOW-SAFETY`、`FE-THEME-FORM-CONTROL-DARK`、`FE-FIXED-OVERLAY-MARGIN`、`FE-ARIA-DIALOG` | 新面板/抽屉复用 `.panel`、`EmptyState`、`AppIcon`、语义令牌；列表有高度限制与滚动；工具栏单行折叠；所有模态具备 role/aria-modal/aria-label；避免 `overflow-x-auto` 放 CTA |
| **本地/远程视觉与 token** | `token-lint.cjs` 禁止裸 hex/极小字号/默认调色板 | 新组件只用语义令牌类；不引入新 CSS 文件全局类；如改 design-system CSS 需同步 `index.html` `?v=` 版本（本次不计划改） |

---

## 11. 性能、安全与资源治理

### 11.1 性能

- 远程指标：单次固定脚本一次往返；TTL 15s；单飞；全局并发 4；单命令超时 4s；输出上限 256KB；GET 超时返回 stale；列表不触发全量采集。
- 状态探测：TCP 轻探 3s 超时、周期 60s、并发 6、TTL 60s；仅启用/监控中的主机。
- 终端：resize 节流 120ms；ping 5s 且页面隐藏停止；搜索仅用户触发，只读 buffer；重连使用退避（如 2s/4s/8s，最大 30s，可手动立即重连）。
- SFTP：上传并发 2；单文件大小上限（默认 100MB）；列表请求序号防竞态；路径切换可中止旧请求（若 client 支持 AbortSignal）。
- 前端：所有轮询遵守路由激活 + 页面可见双条件；避免 KeepAlive 后台轮询累积。

### 11.2 安全

- 认证：全部新 HTTP 端点 `[Authorize]`；WS 沿用全局认证管线与 Cookie/票据（参考 `RemoteTerminalEndpoints.cs:26-31`），不改用 URL token。
- 授权：统一 `AllowedHostIds` + `ISecurityPolicyEngine`；批量执行逐主机校验；UI 隐藏不等于授权（后端必须校验）。
- 注入：远程执行固定脚本常量；文件路径操作沿用现有转义（`SshExecRemoteFileSystem.cs:365-374`）；严禁把主机地址/用户名/文件路径拼入 shell 未转义；chmod 模式白名单校验 `^[0-7]{3,4}$`。
- 输出/展示：Vue 模板转义；不使用 `innerHTML`；指标 `Detail` 不包含敏感信息；SSH 输出截断并做 ANSI 清洗（`AnsiOutputSanitizer.cs`）。
- 资源：所有 `Process`/命令超时；`CancellationToken` 贯穿；`SemaphoreSlim` 释放；会话/池上限；防止大输出/大上传导致内存放大。
- 凭据：仅内存使用；日志脱敏；测试用占位符；不读取 `env/`。

### 11.3 可观测性

- 结构化日志：主机 ID、操作类型、耗时、成功/失败原因分类（不打印命令敏感参数/输出全文）。
- 指标（可选）：探测成功率、指标采集耗时、缓存命中率、终端活动会话数（用于排查 SSH 风暴）。
- 操作日志：新增 chmod、批量执行、批量测速（可选）、会话强制关闭；沿用 `IOperationLogger`。

---

## 12. 分期实施路线

### Phase 0：重构基础与门禁加固（约 1–2 天，行为不变）

1. 拆分 `RemoteHostsView.js` 为 6.2 所列组件/composable/utils；保持现有交互、弹窗、KeepAlive、移动端布局不变。
2. 拆分 `useRemoteTerminalSession.js` 传输层，仍保持导出签名（视图零感知）。
3. 补齐回归：现有远程主机测试、`frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs`、`system-status.test.mjs`、`terminal-search.test.mjs`、`hardware-health.test.mjs`。
4. 后端预置：统一 `AllowedHostIds` 校验 helper（修复 G5）；`Update/Delete` 清理会话/文件池（修复 G3 前半）。

验收：所有文件行数合规；现有功能无回归；无新增依赖。

### Phase 1：P0 能力交付（约 4–6 天）

1. **资产**：新增列/分组表 + `GroupId/Tags 数组过滤/状态徽标`；`RemoteHostStatusService`（TCP 探测 + 缓存 + 单飞 + 并发上限）+ DTO 填充 `isOnline/latencyMs/status`；批量轻量测速（可选同日完成）。
2. **远程终端**：WS `?v=2` JSON 帧 + 写串行化 + `resize`（SSH.NET `ChangeWindowSize` 实测）+ `ping/pong`；前端搜索（复用 `terminalSearch.js`/`TerminalSearchBar.js`）、延迟徽标（复用 `terminalLatency.js`）、重连倒计时、内置快捷片段；会话上限/TTL/`CloseByHostAsync`。
3. **SFTP**：隐藏文件过滤、拖拽多文件上传基础、上传大小上限与超时、编辑器 Ctrl+S/未保存确认；拆出 `RemoteHostFilesPanel`。
4. **远程监控**：`RemoteHostMetricsService` + 固定只读脚本（CPU/内存/负载/磁盘/网络/运行时长）+ 缓存装饰器 + 并发控制；`RemoteHostMonitorPanel` + 卡片摘要；复用 `hardwareHealth.js` 计算告警并支持内存确认；配置开关。
5. **安全**：主机指纹校验可选开关（默认关闭兼容）+ 测试；AOT DTO 登记；运行门禁与单元测试。

验收：见 13 节 ACC 项。

### Phase 2：P1/P2 进阶（按需分批）

1. P1：启停/拖拽排序；上传队列进度/取消/重试（`api/client.js` XHR 封装）/目录上传；chmod 与多选批量操作；远程主机进程/网络只读工具；温度/风扇/GPU/进程指标；受控批量非交互执行；片段库（可选）；告警确认持久化（可选）。
2. P2：多标签/分屏会话评估；zmodem 评估；轻量多标签编辑器；CSV 导入导出；全局通知；远端历史趋势（前端 sparkline）；图片预览；SSH 指纹严格模式默认化评估。

每个 Phase 独立可回退，不跨 Phase 强依赖数据库不可逆变更。

---

## 13. 可测验收标准

| 编号 | 验收项 | 标准 | 验证方式 |
| :--- | :--- | :--- | :--- |
| ACC-0 | 拆分与门禁 | 所有新增/修改前端文件行数：view ≤2000、其它 ≤400；`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs` 全部通过 | 命令执行 |
| ACC-1 | 资产分组/标签/状态 | 分组 CRUD 后列表按分组过滤；标签多选/清除正确；状态徽标与 `isOnline/latencyMs` 一致；禁用主机不自动探测 | 接口 + 前端单测/手工 |
| ACC-2 | 探测治理 | 10 台主机后台探测并发不超过配置上限；重复刷新命中缓存/单飞；失败返回明确状态且不 500；主机删除后不再探测 | 后端单测（mock 时钟/并发计数） |
| ACC-3 | 远程终端 v2 兼容 | 无 `v` 参数 WS 仍为原始文本（旧客户端回归）；`?v=2` 支持 input/resize/ping/pong；输出并发 ping 无异常；关闭码 1000/异常提示正确 | 集成测试 + 手工 |
| ACC-4 | 终端增强 | Ctrl+F 搜索可高亮/跳转且不向 WS 发送字节；延迟 5s 内显示且页面隐藏停止；resize 后远端 `stty size`/`vim` 尺寸一致；重连创建新 session | 前端单测 + 手工 |
| ACC-5 | 会话治理 | 超过每主机/全局上限拒绝并返回明确错误；空闲超时自动清理；更新/删除主机关闭活动终端与文件池连接 | 后端单测 |
| ACC-6 | SFTP | 隐藏文件开关生效；多文件拖拽上传成功且逐文件状态正确；超限文件返回明确错误；上传失败不阻塞其他文件；路径切换无旧响应覆盖 | 前端单测 + 集成 |
| ACC-7 | 远程指标 | 无指标能力/SSH 失败返回空/降级且响应 < 请求超时；有 Linux 目标返回正确 CPU/内存/磁盘/负载；缓存命中不重复 SSH；多主机批量请求受限流；AOT 发布二进制序列化正常 | 后端单测 + 真机/二进制冒烟 |
| ACC-8 | 告警判定 | 复用 `hardwareHealth.js` 判定表全部分支通过（缺失/连续/迟滞/确认/回落）；远程指标映射到告警状态一致；不误报离线主机 | 前端单测 |
| ACC-9 | 交叉影响 | `TerminalView` 搜索/延迟/关闭码回归；`SystemStatusView` 硬件告警回归；`RemoteHostDownloadAuthTests` 与 `RemoteHostConnectionTestUnitTests` 通过；KeepAlive 失活后无定时器/WS 泄漏 | 现有测试套件 + 手工检查 |
| ACC-10 | 安全 | 超管与受限 API Key（`AllowedHostIds` 不含目标）访问列表/详情/指标/文件/批量执行均被拒绝/投影；日志与响应无凭据；chmod/批量命令产生操作日志 | 后端安全单测 |
| ACC-11 | 移动端 | 375px 宽度下 RemoteHosts 工具栏单行可折叠；搜索条/监控面板不挤压终端与软键栏；无横向溢出；模态 ARIA 合规 | 前端 gate + 手工/截图 |
| ACC-12 | 回退开关 | 关闭 `RemoteHosts:MetricsEnabled` 后指标端点返回空/禁用且不影响主机 CRUD；关闭 `EnableTerminalV2` 前端回退旧文本协议仍可用 | 配置开关验证 |

---

## 14. 回退方式

- **前端**：按模块拆分后，新功能均以独立组件/composable/utils 挂载；通过代码回退（恢复上一提交）或功能开关常量隐藏入口即可，不改协议与数据。Phase 0 拆分本身应作为纯重构提交，便于单独回退。
- **后端配置开关**：
  - `RemoteHosts:AliveProbeEnabled=false` 停止后台探测（已缓存状态忽略）。
  - `RemoteHosts:MetricsEnabled=false` 指标端点返回 `{metrics:[], disabled:true}`，不建立 SSH 连接；采集器不注册或装饰器 Enabled=false。
  - `RemoteHosts:EnableTerminalV2=false`：前端不发送 `?v=2`，退回原始文本；服务端无 `v` 分支保持原逻辑。
  - `RemoteHosts:RequireHostKeyFingerprint=false` 可随时关闭严格校验。
- **数据**：所有数据库变更均为**可空/带默认值的新增列与新表**；回退旧版本时保留列/表不影响旧查询（`SELECT *` 映射忽略多余列，`Dapper.AOT` 需确认对未知列行为——**待验证**；若不安全，可回退时保留或使用显式列 SQL）。分组数据可保留无害；不新增不可逆迁移。
- **协议**：v2 帧仅在新客户端携带 `?v=2` 时启用；回退前端后旧原始协议完全恢复。新增 HTTP 端点为纯增量，旧前端无调用。
- **连接清理**：回退后 `RemoteTerminalSessionManager` 与池按原逻辑运行；新增的清理调用为幂等操作，无副作用。

---

## 15. 风险与待验证项

| 编号 | 待验证/风险 | 影响 | 缓解/验证计划 |
| :--- | :--- | :--- | :--- |
| V1 | SSH.NET 2026.0.0 是否公开 `ShellStream.ChangeWindowSize(cols, rows)` 与 `HostKeyReceived`、`SftpClient.ChangePermissions` | 影响 resize/指纹校验/chmod 实现方式 | 编写最小 C# 编译探针 + 发布二进制验证；不可用则降级隐藏对应 UI（不引入反射） |
| V2 | Native AOT 下 SSH.NET + 新 DTO 的序列化/裁剪兼容性 | 运行时缺元数据/裁剪异常 | 所有 DTO 登记源生成上下文；执行 AOT publish 冒烟；单测 round-trip |
| V3 | 目标主机无 `find`/`df`/`/proc`/`nvidia-smi`/BusyBox 差异、无权限读取 `/sys` | 指标部分缺失/脚本异常 | 脚本按段 `|| true` 容错；解析器分段降级；`partial/warnings` 返回；现场验证 Alpine/Debian/OpenWrt 样本 |
| V4 | `Dapper.AOT` 对新增列/旧版本 `SELECT *` 的回退兼容 | 回退或滚动升级异常 | 验证旧二进制读取新 schema；必要时改显式列或保持向后兼容查询 |
| V5 | 后台探测/采集的 SSH 负载与目标机连接限制 | 目标机 sshd MaxStartups 拒绝、告警 | 并发/周期/TTL 严格限制；优先 TCP 轻探；指标仅按需/启用主机；参数可配 |
| V6 | `EndpointsMapper.g.cs` 生成流程与 `FE-API-METHOD` 门禁同步 | 新端点被门禁阻止或运行 404 | 实施前确认生成脚本；新端点统一登记并跑门禁 |
| V7 | `httpUpload` 进度实现方式（XHR vs fetch）与 `FE-NO-FETCH`/`FE-API-OWNERSHIP` | 上传进度不可用或触发门禁 | 仅在 `api/client.js` 内实现进度封装，URL 仍来自 config；先做队列无进度 MVP，P1 再评估 XHR |
| V8 | 多节点配置同步对新增列/新表的同步范围 | 节点间配置不一致 | 更新 `NodeConfigSyncSchema` 并补测试；瞬态状态不落库 |
| V9 | `RemoteHostsController` 增加 `AllowedHostIds` 校验对既有 UI/插件的影响 | 既有受限 API Key 行为变化 | 默认所有管理员会话 `CurrentApiKey == null` 不受影响；仅在 API Key 场景生效；补充回归测试 |
| V10 | `hardwareHealth.js` 默认阈值面向本机 GPU/CPU，直接用于远程需映射 | 阈值语义偏差 | 在远程指标映射层提供阈值覆盖参数；不修改本机默认值；单测覆盖映射 |
| V11 | 远程终端 v2 输出文本编码/二进制流（tmux 等） | 非 UTF-8 输出乱码 | 当前 SSH ShellStream 按文本读取；如需要二进制，P2 增加 base64 帧类型并显式协商；先做兼容性测试 |
| V12 | KeepAlive 下多个弹窗/定时器与移动端键盘变量 | 后台轮询/高度竞争 | 统一在 `onDeactivated` 停定时器；手工 + 单测验证；搜索条浮层化 |
| V13 | 既有远程主机测试与前端契约测试未覆盖所有路径 | 改动回归风险 | Phase 0 先补行为测试（重构保护），再实施功能；保留 `RemoteHostDownloadAuthTests` 等 |
| V14 | 主机指纹校验启用后旧主机无法连接 | 用户升级中断 | 默认关闭 + 每主机可选 + 首次连接提示；不自动阻断旧主机 |

---

## 16. 决策依据摘要

1. **技术路线**：next-terminal 前端栈（React/AntD/Vite/Monaco/xterm 6）与 LWT 零构建原生 ESM + vendored xterm 5.5.0 冲突，且后端闭源；因此只借鉴数据模型、交互模式、状态机与告警建模，不引入任何新运行时依赖。
2. **最小侵入**：资产模型只补必要字段（分组/启用/监控开关），协议新增 `?v=2` 分支保持旧行为，监控采用无 Agent 固定只读脚本 + 缓存降级，SFTP 在现有自愈双轨上增量增强。
3. **先治理后增强**：`RemoteHostsView.js` 1900 行与 `useRemoteTerminalSession.js` 360 行已贴近门禁红线，Phase 0 拆分是硬前置；同时修复会话/连接泄露、WS 并发写、API Key 主机作用域、指纹未校验四个现存缺陷。
4. **复用已落地资产**：`terminalSearch.js`、`TerminalSearchBar.js`、`terminalLatency.js`、`hardwareHealth.js`、`HardwareMetric`、`TerminalKeyBar.js`、`useTerminalKeyInput.js` 与连接池自愈机制直接复用，避免重复实现与行为漂移。
5. **可控演进**：每个能力均可通过配置开关或前端入口关闭；数据库仅做可空/默认值增量；新增测试与门禁作为每阶段交付门槛，满足高内聚、低耦合、KISS/YAGNI。
