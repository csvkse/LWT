# CloudCLI 维护功能超时/阻塞问题调研与异步化设计

> 日期：2026-12-22
> 范围：仅设计调研与文档，不修改代码；不涉及 `plugins/remote-browser/**`、`env/`、远程命令或部署。
> 基线：工作区提交 `01484ec`。
> 在线调研说明：本次尝试调用 `mmx search query` 检索业界方案时被环境权限拦截，未能完成在线核实；下文第三方库/业界实践结论基于仓库源码与公开已知事实，已明确标注「未在线核实」。

## 0. 实施落地记录（2026-12-22）

设计中的 P0 已在 `plugins/cloudcli` 源码中落地并通过离线门禁，具体取舍如下：

- **已实现**：
  - 所有维护写操作（`reset-config`、`uninstall-runtime`、`reinstall-runtime`、`full-uninstall`、人工 `backup`、`/maintenance/run`）在确认/互斥/依赖/快速路径校验与加锁通过后立即返回 `202 { accepted:true, operation, jobId }`，后台执行并更新 job；失败记录 `lastOperation.state=failed`、脱敏错误并释放锁/写门禁。
  - 维护任务状态持久化到卷外 `backupRoot/.maintenance-jobs.json`（`0600` 原子写），重启时 `running/queued` 自动标记 `interrupted`；新增 `GET /maintenance/jobs` 与 `GET /maintenance/jobs/:jobId`；支持 `requestId`/`Idempotency-Key` 幂等复用。
  - 备份改为 `fs.promises` 异步实现（未引入 `worker_threads`）：先写 `.partial-*` 目录、逐项异步复制/校验并 `rename` 原子发布，失败清理半成品；保留软链不跟随、权限位、尺寸校验、manifest/RESTORE、嵌套挂载保护等全部安全语义。事件循环非阻塞由测试验证。
  - `diskStats` 改为异步扫描 + 内存 TTL 缓存（默认 30s，显式失效后等待刷新、TTL 过期后台刷新返回 stale）；`describe()` 为异步，`detectSharedDependencies`/`detectInstallSources` 增加短 TTL 缓存；支持 `GET /maintenance?refresh=1`。
  - UI 统一支持 `accepted/jobId` 轮询 `/maintenance/jobs/:id`，显示阶段/进度；网关 502/503/504/超时/网络错误进入「查询服务端状态」恢复轮询，不再直接判定失败；手动备份同一策略；`startInstallPoll` 遇瞬态错误不再永久停止；维护 POST 携带 `requestId` 与 15s 超时。
  - 测试覆盖：26 项 Node 测试（含异步受理、错误确认/依赖确认/并发同步拒绝、后台失败脱敏与锁释放、备份不阻塞事件循环、磁盘统计缓存/失效、桥接 202+jobs 查询、UI 静态契约），前端架构门禁、UI/Agent 契约与设计令牌门禁全部通过。
- **尚未实施（后续可选）**：
  - 未引入 `worker_threads`：当前 Node `fs.promises` 异步实现已满足事件循环非阻塞与单维护串行锁约束，代码与安全审计面更小；若未来单文件超大或需要并发限流再评估。
  - 平台 C# 控制面 `transport` 透传 / 默认长超时（R1 纵深防御）未改，本修复不依赖它；`installer.js` 的 `spawnSync` npm 修复与 `/agents/repair` 异步化（R5）未改。
  - UI 使用 `setInterval` 串行 await 轮询（单请求在途），未实现指数退避/`visibilitychange` 立即补刷；当前失败时保持 1.5s 重试并显示网关重试提示。
  - 尚未重新部署到 pfd71/生产；真机复验需在部署后执行（见 §7.3）。

## 1. 问题复现与根因证据

### 1.1 真机现象

依据 `artifacts/cloudcli-pfd71-live/report.md`（2026-12-22 pfd71 真机验收）：

- `reset-config`：自动备份约 2.9 GB / 53242 文件，耗时约 114 秒；平台控制面约 100 秒返回 502，UI 显示 `操作失败：插件后端服务访问失败: 'cloudcli'`，但服务端继续执行并成功完成（report.md:38-40, 54）。
- `uninstall-runtime`：总耗时约 150 秒，同样 UI 502 但服务端成功（report.md:41, 54）。
- `reinstall-runtime`：同步请求在完成约 1.4 GB 备份后才返回 `accepted/jobId`；后台 `npm install` 约 7 分钟，期间轮询 `/maintenance` 与 `/install` 间歇性 502 / 8 秒超时，最终成功（report.md:42, 55）。
- 最终数据保留、备份权限 `0600`/`0700`、工作台均正常（report.md:44-50）。

### 1.2 根因证据（已由源码确认/修正）

| # | 根因 | 源码证据 | 结论 |
| :--- | :--- | :--- | :--- |
| R1 | 控制面 ingress 未传 `transport`，YARP 活动超时约 100 秒 | `PluginIngressMiddleware.cs:293-380` 构造 `PluginProxyPolicy`（362-367）只传 5 个参数，未传第 7 参数 `Transport`；`PluginSubpathProxyTransformer.cs:20-27` 定义 `Transport = null`；`PluginSubpathForwarder.cs:39` 默认 `ForwarderRequestConfig` 仅关闭响应缓冲，`:42-64` 仅当 `transport != null` 才设置 `ActivityTimeout`，`:88-90` 实际使用该配置 | **确认**。控制面无法配置传输超时（`IngressControlPlaneConfig` 仅含 enabled/prefix/strip/auth，`PluginIngressModels.cs:38-51`），长同步请求约 100 秒被平台返回 502。另注意 `ForwardHttpViaYarpAsync`（`PluginIngressMiddleware.cs:256-286`）同样漏传 `route.Transport`（265-270）；CloudCLI 工作台路由是 `subpath_proxy`，走的是 `PluginGatewayRouteResolver` 另一条路径（146-191），但该遗漏是通用隐患 |
| R2 | 备份同步递归复制阻塞桥接事件循环 | `maintenance.js:428-511` `backupVolume` 全同步；`:452` 调 `copyTreeSafe`（`:340-382` 使用 `readdirSync/lstatSync/copyFileSync/symlinkSync/statSync`）；`:454` 再同步 `walkStats(dataDir)`；`:459-462` 为 manifest 对每个顶层项再次 `walkStats`；`:481-487` 同步写 manifest/RESTORE | **确认**。2.9 GB / 5.3 万文件复制与二次遍历期间 Node 事件循环完全阻塞，HTTP 请求排队/超时 |
| R2b | `GET /maintenance` 每次全量扫描磁盘 | `maintenance.js:1068-1107` `describe()` 每次调用 `diskStats(volumeDir)`（`:1094`）；`diskStats`（`:544-609`）对每个顶层项 `walkStats`（`:558`），递归遍历约 5 万文件（`:312-338` 全同步）；同时 `describe()` 每次调用 `detectSharedDependencies`（`:1070`，`:798-846` 扫描其他插件源码）和 `detectInstallSources`（`:1073`，`:688-764`） | **确认并补充**。UI 维护轮询每 2 秒调用一次 `/maintenance`（`ui/index.html:1018-1036`），每次触发同步全量扫描；备份期间叠加阻塞，直接放大 502/超时 |
| R3 | UI 只对 `reinstall-runtime` 支持异步轮询，其余同步等待；异常不恢复 | `ui/index.html:1106-1135` `submitMaintOperation` 对 POST 结果统一处理，仅 `res.jobId` 时 `startInstallPoll()`，`reset/uninstall/full-uninstall` 同步等待（当前后端也同步执行）；`1137-1156` `backupNow` 同样同步等待；`1129-1134` 仅 `err.status === 409` 才启动 `startMaintenancePoll()`，502/超时直接显示失败且不进入确认轮询；`api()`（`:459-480`）无超时控制；`startInstallPoll`（`:686-703`）任何一次请求异常就永久清掉定时器（`:698-701`） | **确认**。网关 502 被当作用户可见失败，且安装轮询遇到一次抖动即停止 |
| R4 | 写操作未统一「快速 accepted + 后台 job」 | `maintenance.js:1109-1121`（backup）、`:1123-1153`（uninstall）、`:1155-1214`（reset）、`:1216-1290`（reinstall 仅把 `startInstallJob` 后置，但之前 `stopSupervisor` + `backupVolume` 仍同步，`:1228`）、`:1292-1356`（full-uninstall）；`bridge.js:277-309` `maintenanceRoute` 同步 `await handler` 后才响应；`:363-368` 路由表仅 `reinstall-runtime` 与 `/maintenance/run` 传 `accepted=true` | **确认**。需要统一为校验/加锁通过后立即返回 `202 accepted + jobId` |
| R5 | 其他潜在阻塞点 | `installer.js:228-246` `verifyAndRepairAgents` 的回调用 `spawnSync` 执行 npm 修复，`timeout: 30min`；`bridge.js:468-497` `/agents/repair` 同样 `spawnSync`（`:473-484`），虽走 `guardWrite` 但可阻塞桥接数分钟；`bridge.js:125-164` `describeAgents` 的 `probeVersion` 为 `spawnSync`（`agents.js:318-323`），已有 60s 缓存，但 `invalidateAgentCache` 后首次请求仍同步探测；`statusPayload`（`bridge.js:82-113`）含 `runtime.dirSize` 与 `runtime.listVersions`（`runtime.js:128-136`）可能同步遍历 | **部分确认**。`verifyAndRepairAgents` 仅在安装任务检测到截断 Agent 时触发，本身已在后台 job 内；但后台 job 与桥接同进程，`spawnSync` 仍会冻结事件循环并造成轮询 502。建议列为第二阶段：把 npm 修复改为 `await run(...)` 异步调用（`plugins/_runtime/lib/jobs.js:131-165` 已有异步 spawn），`/agents/repair` 也纳入后台作业或限时异步化 |

### 1.3 现有基础设施盘点

| 设施 | 位置 | 可复用点 |
| :--- | :--- | :--- |
| 异步子进程作业注册表 | `plugins/_runtime/lib/jobs.js:43-116` | JSON 文件 + 内存 Map 持久化；`create/update/log/get/latest`；启动时把遗留 `running/queued` 标记为 `interrupted`（43-52）；原子写 `0600`；末尾日志裁剪 |
| 异步子进程工具 | `plugins/_runtime/lib/jobs.js:131-165`, `175-185` | `spawn` 不阻塞事件循环、日志流式回调、超时后杀进程树（POSIX 进程组 / Windows taskkill） |
| CloudCLI 安装作业 | `plugins/cloudcli/lib/installer.js:43-81`, `188-266`；`bridge.js:166-201`, `347-353`, `370-373`, `527-533` | 已有 `JobRegistry`、`jobs.active`、`GET /install` 与 `GET /install/:id`、后台安装/自动启动模式 |
| 维护互斥与锁 | `maintenance.js:119-157` 写门禁、`:947-1015` 卷外锁目录 `owner.json`、`:1068-1107` `busy/allowed/lastOperation` | 进程内写门禁 + 跨进程锁目录；PID/token 过期检测；只允许卷外备份目录 |
| UI 轮询 | `ui/index.html:686-703` `startInstallPoll`、`:1008-1036` `startMaintenancePoll`、`:1181-1183` 初始化恢复轮询 | 已有轮询骨架；需统一容错、退避、任务查询与恢复 |
| 控制面反代 | `PluginIngressMiddleware.cs:293-380`；`PluginSubpathForwarder.cs:39-64`；`PluginIngressModels.cs:128-138` | `IngressTransportConfig` 已支持 `bufferPolicy` 与 `activityTimeoutSeconds`（10~3600 秒）；控制面可扩展透传/默认长超时 |
| Node 标准库 | Node 22（插件托管运行时） | `node:fs` 的 `fs.promises` / `fs.cp`、`node:worker_threads`、`node:crypto`（现有 requestId/token）、`node:http`；零第三方依赖 |

## 2. 第三方库与业界主流方案调研

> 在线检索受环境限制未完成；以下为基于仓库现状与公开已知信息的对比（未在线核实具体最新版本号/性能基准）。

### 2.1 作业编排与互斥

| 方案 | 优点 | 缺点 / 风险 | 与本项目适配 |
| :--- | :--- | :--- | :--- |
| **复用 `_runtime/lib/jobs.js` + 现有目录锁（推荐）** | 零新依赖、离线可用、已有持久化/重启 `interrupted`/日志裁剪/0600；已有 `writeGate` + 卷外锁处理跨进程与写互斥 | 仅单机单进程作业，无分布式队列/重试调度；需要补充 job 查询接口、进度阶段与幂等键 | **高**：CloudCLI 桥接是单常驻进程，作业由单插件独占锁串行执行，完全匹配 |
| BullMQ | 成熟 Redis 队列，重试、延迟、优先级、并发控制成熟 | 需要 Redis 服务与新容器/资源；新增 npm 依赖，离线 Alpine 镜像需预装；对单机单并发维护任务过度设计；引入外部依赖与故障域 | **低**：违背「默认不新增依赖」与插件自包含 |
| p-queue / 内存队列 | API 简单、并发控制方便 | 纯内存不持久化，重启丢任务且无法标记 interrupted；不解决跨进程锁/状态查询；仍需自建持久化 | **低**：可作实现细节，但现有 `jobs.js` 已覆盖 |
| Agenda / Bull / DB 队列 | 基于 Mongo/SQLite 持久化调度 | 额外依赖/数据库与迁移；与 CloudCLI 维护串行锁模型不匹配 | **低** |

**结论**：不引入 BullMQ/p-queue 等；复用 `jobs.js` 的 `createJobRegistry` 新建维护作业注册表（建议落在卷外 `backupRoot` 下的状态文件，见 4.2），并复用现有维护锁与写门禁。

### 2.2 状态通知：轮询 vs SSE / WebSocket

| 方案 | 优点 | 缺点 / 风险 | 适配 |
| :--- | :--- | :--- | :--- |
| **短轮询 GET（推荐，带退避与容错）** | 与现有平台控制面认证/JSON 代理完全兼容；无需长连接与升级；代理 100 秒活动超时天然无影响；断线重连简单；现有 UI 已轮询 | 状态有 1~2 秒延迟，请求次数略多 | **高**：维护操作低频、状态量小 |
| SSE | 服务端推送实时进度 | 控制面需流式/不缓冲与更长活动超时配置；需处理 `Last-Event-ID`、重连、反向代理缓冲；现有 YARP 活动超时需调优；实现与测试面更大 | **中低**：可作为未来进度细粒度优化 |
| WebSocket | 全双工 | 控制面当前无 WebSocket 升级契约；认证、心跳、重连、代理兼容复杂；单插件多连接管理成本高 | **低** |

**结论**：保持轮询作为唯一必需通道，改为 `setTimeout` 串行轮询 + 错误退避 + 终态停止；SSE/WS 不纳入本次改造。

### 2.3 异步备份与目录统计

| 方案 | 优点 | 缺点 / 风险 | 适配 |
| :--- | :--- | :--- | :--- |
| **`worker_threads` + `fs.promises` 自定义安全复制（推荐）** | Node 标准库零依赖、离线；worker 内执行目录遍历/复制/校验不阻塞桥接事件循环；可完整保留现有安全语义（不跟随软链、跳过特殊文件、权限保留、大小校验、失败清理、manifest/RESTORE） | 需新增 worker 脚本、消息协议与异常/重启清理；worker 仍占用同一进程 CPU/IO 资源（可限制并发与节流） | **高** |
| `fs.promises.cp` 直接主线程调用 | 标准库、代码最少、异步文件拷贝 | 递归控制粒度有限：难以在单次遍历中精确统计 bytes/files/symlinks、跳过特殊文件、逐文件尺寸校验和细粒度进度；仍建议放 worker 避免大量回调挤占主线程 | **中**：可作为 worker 内部实现基础或自定义遍历替代 |
| `child_process` 调用 `cp -a` / `tar` | 依赖少、系统工具快 | 系统镜像工具差异（BusyBox/Alpine 选项差异）；软链/挂载/特殊文件/权限/校验/失败清理难以精确控制；需解析 stdout 统计；不符合现有逐项安全校验模型 | **低中** |
| `fs-extra.copy` / `copyfiles` / `archiver` | 使用简单、归档方便 | 新增第三方依赖，增加离线打包/供应链/版本维护成本；安全边界（不跟随软链、排除嵌套挂载、权限、校验）仍需自行实现；归档格式改变恢复流程 | **低**：收益不足以抵消依赖与审计成本 |

**结论**：不新增第三方复制/归档库；采用 `worker_threads` 后台执行备份，worker 内基于 `node:fs`（`fs.promises` 或与现有同步算法等价的安全遍历）实现，主线程只维护 job 状态与进度。

## 3. 推荐方案总览

1. **统一异步维护 API**：所有维护写操作（`reset-config`、`uninstall-runtime`、`reinstall-runtime`、`full-uninstall`、人工 `backup`、`/maintenance/run`）在完成同步校验（确认短语、依赖确认、忙碌/写门禁/安装任务检查、参数与路径基础校验）并成功获取维护锁后，**立即返回 `202 Accepted` + `jobId`**；耗时工作全部在后台 job 执行。
2. **复用现有设施**：使用 `plugins/_runtime/lib/jobs.js` 的 `createJobRegistry` 建立维护作业表（持久化到卷外状态文件），复用现有锁目录与写门禁；不新增第三方依赖。
3. **后台备份与磁盘统计去阻塞**：备份在 `worker_threads` 中执行并上报阶段/进度，失败中止并清理半成品；`diskStats` 改为后台 worker 计算 + 内存 TTL 缓存（stale-while-revalidate），`describe()` 永不阻塞扫描 5 万文件；共享依赖/安装来源探测也做短 TTL 缓存。
4. **UI 与网关容错**：UI 统一支持 `202 + jobId` 与任务查询，轮询支持退避、断线继续、终态停止、结果未知时的任务对账（幂等 `requestId`）；后端/网关保留长超时配置作为纵深防御（控制面补齐 `transport` 透传），但不依赖其承载长同步请求。
5. **保留全部安全边界**：卷内路径约束、软链只解除不跟随、`0600`/`0700`、`manifest.json`/`RESTORE.md`、备份校验失败中止、嵌套挂载点保护、备份位于卷外、不返回 secrets/明文配置内容。

## 4. API 与状态机设计

### 4.1 统一接口契约

保留现有路径与确认短语不变；**所有 `POST /maintenance/*` 写操作统一语义**：

| 接口 | 成功响应 | 说明 |
| :--- | :--- | :--- |
| `POST /maintenance/backup` | `202 { ok:true, accepted:true, operation:"backup", jobId, state:"queued", acceptedAt }` | 无需确认短语，仍受忙碌/写门禁约束 |
| `POST /maintenance/reset-config` | 同上（`operation:"reset-config"`） | 确认短语仍同步校验 |
| `POST /maintenance/uninstall-runtime` | 同上（`operation:"uninstall-runtime"`） | 确认短语仍同步校验 |
| `POST /maintenance/full-uninstall` | 同上（`operation:"full-uninstall"`） | 缺少 `acknowledgeDependents` 时仍同步 `409 DEPENDENTS_NOT_ACKNOWLEDGED` |
| `POST /maintenance/reinstall-runtime` | 同上（`operation:"reinstall-runtime"`），兼容保留 `jobId` | 兼容原有 `accepted:true` 形态 |
| `POST /maintenance/run` | 同上 | `body.operation` 解析后统一走同一路径；未知操作同步 404 |
| `GET /maintenance/jobs/:jobId` | `200` 作业详情；未知 `404 { ok:false, code:"JOB_NOT_FOUND" }` | 新增，UI/脚本轮询主入口 |
| `GET /maintenance/jobs?limit=N` | `200 { ok:true, items:[...] }` | 可选，返回最近任务摘要 |
| `GET /maintenance` | 兼容原有字段 + `activeJob`、`lastOperation` 扩展 | 保持现有 UI/验收脚本字段可用 |

**同步错误保持原状（400/404/409/503）**：
- `400 CONFIRMATION_REQUIRED`：确认短语不匹配；不创建 job、不占锁。
- `409 MAINTENANCE_BUSY` / `WRITE_BUSY` / `INSTALL_IN_PROGRESS`：已有维护任务、桥接写操作或安装任务运行中；不创建 job。
- `409 DEPENDENTS_NOT_ACKNOWLEDGED`：`full-uninstall` 存在共享依赖且未确认。
- `409 NO_NODE_RUNTIME`：`reinstall-runtime` 无可用 Node。
- `409 MOUNT_POINT_PROTECTED` / `PATH_OUTSIDE_VOLUME` 等：可在加锁前的快速校验阶段同步返回；若需遍历/扫描才能确认（如 `full-uninstall` 嵌套挂载检查当前在 `maintenance.js:1310-1318` 同步检查，开销很小可保留在受理前；若后续变重可放到 job 起点并在 `failed` 中返回，但为避免已受理后才拒绝，建议保持在受理前同步完成）。
- `503 INSTALLER_UNAVAILABLE`：安装管线不可用。
- 忙碌响应扩展 `details` / `busy` 携带 `jobId` 便于 UI 直接接管轮询。

**幂等与重复提交**：
- 请求体或请求头支持 `requestId`（UI 用 `crypto.randomUUID()` 生成，建议请求头 `Idempotency-Key` 或 body `requestId`）。
- 后端在最近任务索引中保存 `operation + requestId`（上限如最近 20 条/24 小时内存 + job 持久化字段）；同 key 重复 POST 返回同一 `jobId` 的 `202`，不重复执行；不同 key 且忙碌返回 `409` 并带当前 `jobId`。
- 这样即使客户端在收到 502/超时前请求已送达，重试也不会重复备份/删除。

### 4.2 作业存储与锁所有权

- **作业表**：使用 `resolveLib('jobs').createJobRegistry({ jobsPath, maxLogLines })`，建议 `jobsPath = path.join(backupRoot, '.maintenance-jobs.json')`（位于数据卷外，`full-uninstall` 不会清空运行记录；目录 0700、文件 0600、原子写）。若 backupRoot 不可用则按现有 `acquireLock` 语义返回 `500 LOCK_FAILED`。
- **为何不复用安装 `runtime/jobs.json`**：`full-uninstall` 会清空数据卷内 `runtime/`；维护任务记录需在数据卷清空后仍可查询。安装作业仍使用原 `JobRegistry`（`plugins/cloudcli/lib/installer.js:28`），维护任务通过 `installJobId` 关联。
- **锁与写门禁所有权交接**：
  - 入口 `maintenanceRoute` 在读取请求体前同步占写门禁（保留 `bridge.js:277-309` 的防并发读体逻辑）；校验通过后由维护管理器同步 `startOperation` 获取卷外锁并创建 job。
  - 成功受理后，将写门禁释放权与卷外锁释放权移交给后台任务 `finally`；请求处理函数不能提前释放。非受理路径（校验失败）立即释放。
  - 后台任务结束（成功/失败/异常）统一：更新 job 终态 → 写 `lastOperation` → `notifyChanged()` → 释放卷外锁（`safeRemoveInside(backupRoot, lockDir)`）→ 释放写门禁 → 清空 `active/background`。
  - 重启恢复：`createJobRegistry` 启动时把 `queued/running` 自动标记 `interrupted`（`jobs.js:43-52`）；锁目录沿用现有 `acquireLock` 的 PID/token/超时过期判定（`maintenance.js:947-1015`），新进程下次操作会自动清理僵死锁；`interrupted` 任务需提示用户查看数据/备份（备份失败或未完成时不会执行后续破坏性步骤）。
- **任务裁剪**：只保留最近 N 条（如 50 条）已完成任务，运行中不裁剪；日志沿用 `maxLogLines` 限制，禁止写入任何 secrets/配置内容/文件内容。

### 4.3 状态机与响应字段

```
queued ──> running ──> succeeded
                 └───> failed
queued/running ──(bridge restart)──> interrupted
```

每个 job 记录（持久化）建议字段：

```json
{
  "id": "maint-<time>-<rand>",
  "kind": "maintenance",
  "operation": "reset-config",
  "requestId": "<uuid>",
  "state": "queued",
  "phase": "queued",
  "percent": 0,
  "message": "accepted",
  "startedAt": "2026-12-22T00:00:00.000Z",
  "acceptedAt": "2026-12-22T00:00:00.000Z",
  "updatedAt": "2026-12-22T00:00:00.000Z",
  "finishedAt": null,
  "error": null,
  "errorCode": null,
  "backupId": null,
  "installJobId": null,
  "result": null,
  "log": []
}
```

- `phase` 建议枚举：`queued` / `stopping` / `backing-up` / `verifying-backup` / `mutating` / `installing` / `finalizing` / `succeeded` / `failed` / `interrupted`。
- 进度：`percent` 按阶段粗粒度（停止 5、备份 10-70、校验 70-80、变更 80-95、完成 100）；备份阶段可附带 `progress: { bytesDone, filesDone }`，不要求精确总量（预扫描总量可省）。进度回调节流（如 ≥250ms 或每 64MB 更新一次），避免频繁写 JSON 阻塞事件循环。
- `result` 仅在终态写入，字段与现有同步响应兼容（但绝不包含 secrets 值）：
  - backup：`backup` 摘要（`id/path/dataPath/manifestPath/operation/createdAt/totalBytes/fileCount/dirCount/symlinkCount/containsSecrets/restoreSteps`）。
  - reset-config：`stopped/wasRunning/backup/configPath/resetToDefaults/secretsPreserved/preserved/configKeys/message/requiresRestart`；**不要返回完整 `config` 值**（若保留脱敏视图，必须经过 `publicView` 且确认不含明文密钥；建议 job 仅返回 `configKeys` 与脱敏后的非敏感字段，完整公开视图由旧 `POST` 的同步兼容无需要，改为 UI 调 `GET /config` 获取脱敏视图）。
  - uninstall-runtime：`stopped/wasRunning/backup/removed/preserved/message`。
  - reinstall-runtime：`backup/installJobId/status/message`；`GET /install` 与 `GET /install/:id` 继续提供安装进度，维护 job 在 `installing` 阶段同步 `installJobId` 并镜像安装终态。
  - full-uninstall：`stopped/wasRunning/backup/removed/volumeDir/volumePreserved/bridgePreserved/pluginCodePreserved/sharedDependencies/externalPathsPreserved/nextSteps/message`。
- `lastOperation`：从注册表最新终态/进行中任务派生，至少包含 `{ operation, state, jobId, startedAt, finishedAt, backupId, installJobId, errorCode, error }`；错误信息做白名单/脱敏（不拼接文件内容，不包含 `secrets.json`/`config.json` 内容）。现有 `describe()` 的 `lastOperation` 字段名保持兼容。
- 兼容字段：
  - `busy`：现有 `{ operation, startedAt, kind, source }`，新增 `jobId`（如有）；活动任务存在即为 busy。
  - `reinstallInBackground`：保留，等价于存在运行中的 `operation === 'reinstall-runtime'` 后台任务（或安装任务）。
  - `allowed`：仍为 `!busy && !background`。
  - `GET /install` / `GET /install/:id` 响应结构不变；`/maintenance/run` 与各专用路径返回统一 `202`。
- **错误信息与敏感数据边界**：job 的 `message/error/log/result`、`lastOperation`、`GET /maintenance` 只允许出现操作名、阶段、统计计数、备份 ID/路径（备份路径本身非明文凭据）、脱敏状态；禁止包含 `secrets.json`/`config.json` 内容、API Key、token、环境变量值。日志由维护管理器自身产生，不接入外部原始 stderr/stdout；若未来接入，需统一脱敏过滤。

### 4.4 各操作后台流程

- **backup**：加锁 → `backing-up`（worker 复制）→ `verifying-backup`（校验）→ 写 manifest/RESTORE（worker）→ 返回结果；不停止 CloudCLI（保持现有语义）。
- **uninstall-runtime**：加锁 → 检查安装任务 → `stopping`（`await supervisor.stop()`）→ `backing-up/verifying` → 校验成功后 `mutating`（`removeRuntimeArtifacts`，仍只删卷内、软链解除不跟随、保留 `runtime/node`）→ `finalizing`。
- **reset-config**：加锁 → 检查安装任务 → `stopping` → 备份并校验 → 校验成功后 `mutating`（删除 `config.json`、`saveConfig({})`、校验 `secrets.json` SHA/快照不变、确认新 `config.json` 为普通文件 0600）→ `finalizing`。**备份失败绝不进入变更阶段**。
- **full-uninstall**：同步校验依赖确认 → 加锁 → 检查安装任务 & 嵌套挂载点（受理前或任务起点前，建议受理前保持 409 语义）→ `stopping` → 备份并校验 → 校验成功后逐项 `safeRemoveInside` → `finalizing`；即使数据卷被清空，job 记录在卷外仍可查。
- **reinstall-runtime**：同步校验确认/Node/安装任务 → 加锁 → 后台 `stopping` → 备份并校验 → 校验成功后调用 `startInstallJob()`（不改安装管线）→ `installing` 阶段关联 `installJobId` 并 await 安装 promise → 完成后 `notifyChanged()`、触发安装后自启动逻辑（由现有 `startInstall` 完成）→ `finalizing`。原 `background` 语义由 job 状态取代，`reinstallInBackground` 兼容派生。
- **manual backup 与 `/maintenance/run`**：分别映射到上述流程；`runOperation` 仍作为同步分发但返回受理结果。

## 5. 异步备份与 `diskStats` 缓存设计

### 5.1 异步备份 worker

1. **受理前校验（主线程、轻量、同步）**：
   - `assertBackupRootOutsideVolume(volumeDir, backupRoot)`；`lstat(volumeDir)` 必须是普通目录（非软链）。
   - 仍在加锁与确认校验之后执行；确保锁提前占用，防止并发变更。
2. **worker 输入**：仅传 `{ volumeDir, backupRoot, operation, startedAt, sessionDir? }` 等路径/元数据，不传 secrets/配置对象；worker 内再次校验 `volumeDir`/`backupRoot` 关系（防御性）。
3. **worker 内流程**（与现有 `backupVolume` 语义等价，逐步迁移）：
   - 在 `backupRoot` 创建临时目录（建议 `.partial-<safeTimestamp>-<rand>`，权限 0700），下建 `data/` 0700；对 `backupRoot` 确保 0700。
   - 遍历复制：只处理普通文件、目录、软链；软链只 `readlink` 并在目标重建同名软链，**绝不跟随目标**；保留目录/文件权限位（至少保留可执行位与 0600/0700 约束）；特殊文件跳过并记入 `skipped`。
   - 复制后逐项验证：遍历目标统计 `bytes/files/dirs/symlinks` 与源复制记录比较，任何不一致/单文件大小不一致立即抛错。
   - 生成 `manifest.json`（含 `containsSecrets:true`、统计、`skipped`、`restoreSteps`）与 `RESTORE.md`，均 `0600`；manifest 中的 `id` 用最终备份 ID（可在 rename 前写入临时名或最后原子改名后回填；推荐最终目录名确定后写入）。
   - 全部成功后原子 `rename` 临时目录为正式 `cloudcli-<safeTimestamp>-<rand>`（同文件系统内原子）；失败时在 `finally` 中只清理该临时目录（使用 `safeRemoveInside(backupRoot, dir)`）。
   - 进度消息：`{ type:'progress', phase, bytesDone, filesDone, dirsDone, symlinksDone }`，节流发送。
4. **主线程接收**：更新 job（`phase/percent/progress/message`），不读写文件内容；worker 成功消息返回与现 `backupVolume` 兼容的结果对象；`error` 消息映射为 `MaintenanceError(500, 'BACKUP_FAILED')` 或保留具体 `MaintenanceError` 状态码（如 `VOLUME_NOT_FOUND 404`、`BACKUP_INSIDE_VOLUME 400`）。
5. **失败与中止**：任何复制/校验/manifest 写入错误 → worker 清理临时目录 → 主线程 job `failed` 并写入 `error/errorCode`，流程不进入任何删除/重置阶段（保持 `maintenance.test.cjs:90-104` 的「backup failed aborts」约束）。
6. **桥接退出/重启**：worker 随进程退出，临时目录可能残留；下次启动或下次取得锁时清理 `backupRoot` 下超过一定时间的 `.partial-*`（不触碰正式 `cloudcli-*` 目录）；job 注册表自动标记 `interrupted`。
7. **主线程降级路径**：若极旧 Node 无 `worker_threads`（当前要求 Node 22，预期不需要），回退到 `fs.promises` 异步实现；禁止回退到当前的同步 `copyTreeSafe`。所有功能测试在 Node 22 环境验证。

### 5.2 `diskStats` 缓存与 `describe()` 优化

- **缓存对象**：`{ at, value, refreshing, error }`，按 `volumeDir` 维度保存在维护管理器内存中（不落盘，避免陈旧/权限问题）。
- **TTL**：默认 30 秒（可由配置/环境变量覆盖，测试可注入短 TTL）。
- **访问策略（stale-while-revalidate）**：
  - `GET /maintenance` 的 `describe()` 不同步扫描：命中未过期缓存直接返回；过期或不存在时返回上一次缓存（标记 `disk.stale: true`、`computedAt`）并异步触发单飞刷新；无任何缓存时立即返回 `disk: { path, exists: ..., computing: true, stale: true, totalBytes: null, totalFiles: null, categories: [] }`，由后续轮询补齐（UI 需兼容 `computing/stale` 展示）。
  - 刷新在 `worker_threads` 或至少 `fs.promises` 后台执行（避免 5 万文件遍历阻塞主线程）；单飞（`refreshing` 防重入），刷新完成回写缓存并通知下一次轮询读取。
- **失效时机**：
  - 任何维护/安装写操作开始与完成时失效（特别是 uninstall-runtime/reset-config/full-uninstall/reinstall 完成后）。
  - `/config` 变更、CloudCLI 启动/停止不必然改变卷文件大小，但为一致性可在 `invalidateChanged()` 时失效。
  - 提供手工刷新参数（如 `GET /maintenance?refresh=1`）强制失效并触发后台刷新，用于「刷新」按钮（不阻塞响应）。
  - 备份操作不改变源卷，但完成后可保持原缓存或标记 stale；新备份写在卷外，不影响 `diskStats(volumeDir)`。
- **其他 `describe()` 重活缓存**：
  - `detectSharedDependencies`（每次扫描其他插件源码，`maintenance.js:798-846`）：缓存 TTL 60 秒或更长，插件变更/重启失效；扫描本身只读、不执行插件代码。
  - `detectInstallSources`（`maintenance.js:688-764`，含 `agents.verify` 与全局入口探测）：随 `diskStats` 或独立短 TTL（如 30 秒）缓存，安装/修复/启动后失效；不要在每次轮询中重复 `spawnSync` 探测版本（`probeVersion` 已有独立缓存，确保 `describe()` 不意外触发同步探测）。
  - `listBackups`（`maintenance.js:513-542`）：仅读少量 manifest，可保留每次读取或加 2~5 秒缓存；不读取备份内敏感文件内容。
- **安全边界不弱化**：
  - 缓存只用于展示统计，不参与任何删除/校验决策；所有路径校验（`assertPathWithinRoot`、`assertBackupRootOutsideVolume`）、软链不跟随、挂载点检查（`mountPointsInside`）、权限设置都会在执行时重新计算，不能从 `diskStats` 缓存推断。
  - `diskStats` 统计本身不跟随软链（`walkStats` 遇软链只计数，`maintenance.js:312-338`）；worker 版必须保持相同规则，不读取文件内容、不输出敏感路径之外的信息（只输出配置的路径与顶层名称/大小/计数）。
  - 备份与恢复产物：`manifest.json` / `RESTORE.md` 为 `0600`，备份目录与 `data/` 为 `0700`；复制保留文件权限（至少确保敏感文件不被放宽），不删除源卷外任何路径；`full-uninstall` 仍受嵌套挂载点保护并保留卷外备份。

## 6. UI 轮询与网关 502/超时容错设计

### 6.1 UI 提交与轮询

1. **统一提交处理**（`ui/index.html:1106-1135` `submitMaintOperation`、`:1137-1156` `backupNow`）：
   - 提交时生成 `requestId`（`crypto.randomUUID()`，旧浏览器回退 `Date.now()+random`）随 POST 发送；按钮保持防重复提交。
   - 收到 `202 / ok+accepted+jobId`：关闭弹窗、显示「已提交，后台执行中」、记录 `activeJobId`、启动统一维护轮询；不要等待备份/删除完成。
   - 收到同步 `400/409`：按原样显示错误；`409` 时刷新 `/maintenance`/任务列表并接管当前 `jobId` 轮询。
   - **网络错误/502/504/超时（以及 fetch 被 abort）**：不要显示「操作失败」定论。进入「状态确认中」：用同一 `requestId` 查询/轮询 `/maintenance`、`/maintenance/jobs` 或按 operation 匹配活动/最近任务；找到任务则继续轮询；短时间内确认未创建任务才提示可重试（重试沿用 `requestId` 保证幂等）。避免用户因误判失败重复点击。
2. **统一轮询器**：
   - 用 `setTimeout` 递归调度，避免 `setInterval` 在慢网络下请求堆积；同一时刻只有一个请求在途（in-flight 标志）。
   - 轮询 `/maintenance/jobs/:id`（维护任务）+ `/install/:id` 或 `/install`（安装任务，若有关联 `installJobId`）；低频补刷 `/maintenance` 摘要（如每 2~3 次 tick 一次）。
   - **错误退避**：成功周期 1.5~2 秒；遇到 502/504/网络错误/AbortError 不停止、不丢弃 `jobId`，退避到 3s→5s→10s（上限约 15s），恢复后回到正常周期；仅当任务进入终态（`succeeded/failed/interrupted`）或超过很长的兜底时间才停止轮询（停止前刷新一次状态）。修复 `startInstallPoll`（`ui/index.html:686-703`）当前「一次异常即 clearInterval」的问题；合并或协调两个轮询器避免重复请求。
   - `api()`（`ui/index.html:459-480`）增加可选 `AbortController` 超时（例如轮询请求 8~10 秒、普通请求 15 秒）；超时归类为可重试的网络错误而非业务失败；对非幂等 POST 不自动重发，只做任务对账。
   - 页面 `visibilitychange` 恢复可见时立即补一次轮询；初始化（`ui/index.html:1177-1184`）除 `/install` 外也恢复活动维护任务轮询（`/maintenance` 返回 `busy.jobId` 或 `lastOperation` 未终态时）。
3. **渲染与文案**：
   - `renderMaintenance`（`ui/index.html:845-993`）展示 `busy` 的 `jobId`、阶段、进度；后台任务运行期间禁用操作按钮（现有 `opsDisabled` 逻辑保留并扩展判断 `activeJob`）。
   - `renderMaintResult`（`ui/index.html:995-1006`）从硬编码仅 `reinstall-runtime` 显示 jobId，改为对任意 `jobId` 显示任务 ID/状态/阶段；终态 `succeeded` 后展示 `result.message`、`backup`、`nextSteps`、`removed/preserved`；`failed` 展示脱敏后的 `error` 与 `backupId`（如有）；`interrupted` 提示桥接重启导致中断，请检查数据/备份状态。
   - 明确区分「平台网关 502/超时」与「桥接业务错误」文案：502/504 显示「平台网关暂时不可用，正在重试确认任务状态」，不再直接显示 `操作失败：插件后端服务访问失败: 'cloudcli'`。
   - 轮询 `/maintenance` 返回磁盘 `computing/stale` 时展示「统计计算中/数据可能稍旧」，不显示为 0 或报错。

### 6.2 平台控制面/网关纵深防御

- **主修复是接口异步化**：所有长操作在 1 秒内返回 `202`，从根上避免触发任何约 100 秒活动超时。
- **控制面 transport 补齐**：
  - `PluginIngressMiddleware.cs:362-367` 构造 `PluginProxyPolicy` 时传入 `Transport`；建议扩展 `IngressControlPlaneConfig`（`PluginIngressModels.cs:38-51`）增加可选 `Transport`（或 `ActivityTimeoutSeconds`/`BufferPolicy`），由插件 manifest 配置；若保持契约最小改动，也可为控制面提供明确的默认长超时（例如与 unbuffered 对齐 600 秒，并在 `plugin.json` 的 `ingress.controlPlane` 可选声明）。无论默认值如何，都应透传 `PluginSubpathForwarder.ResolveRequestConfig` 的钳制规则（10~3600 秒）。
  - 同时顺手修复 `ForwardHttpViaYarpAsync`（`PluginIngressMiddleware.cs:265-270`）遗漏 `route.Transport`，避免其他插件/http_reverse_proxy/sse 路由配置超时无效。
  - CloudCLI `plugin.json:24-32` 的控制面可声明较宽裕的活动超时（例如 600 秒）仅作兜底；健康检查/轮询接口仍应秒级返回。
- **轮询接口保持轻量**：`GET /maintenance` / `GET /maintenance/jobs/:id` / `GET /install` 必须无同步重扫描、响应时间稳定在毫秒级，且 YARP 不缓冲（`AllowResponseBuffering=false` 已默认，`PluginSubpathForwarder.cs:39`）。
- **不要用同步长超时替代异步**：即使延长网关超时，仍会阻塞桥接事件循环、占连接与用户误判，异步作业是唯一正确方向。

## 7. 测试计划

### 7.1 单元/集成测试（Node `node --test`）

1. **维护管理器异步状态机**（扩展 `plugins/cloudcli/tests/maintenance.test.cjs`）：
   - 各写操作 `start*`/`runOperation` 在模拟慢备份/慢磁盘扫描下于短时间内返回 `{ accepted:true, jobId }`；通过 `waitForJob`/`getJob` 等到终态并验证结果与数据变更。
   - `reset-config`：备份失败时 job `failed`、配置与 secrets 不变；成功时 secrets 快照不变、config 重置、备份 manifest/RESTORE 0600、目录 0700。
   - `uninstall-runtime`/`reset-config`/`full-uninstall`：运行中再次提交返回 409 且带 `jobId`；其他桥接写操作被门禁拒绝；完成后锁与写门禁均释放。
   - 确认短语错误 400 不创建 job；缺少 dependents ack 409 不创建 job；无 Node 重装 409；未知操作 404。
   - 同一 `requestId` 重复提交返回同一 `jobId` 且只执行一次；不同请求忙碌时 409。
   - `lastOperation`/job 响应/日志序列化后不包含测试 secrets 值（用占位符测试密钥，如 `sk-test-placeholder-...`）；`reset-config` 不返回明文配置密钥。
   - 模拟重启：持久化 `running/queued` job 在注册表加载后变 `interrupted`，僵死锁可被新操作清理；重复释放安全。
2. **备份安全语义回归**：
   - 卷外软链只重建链接、不复制目标内容；权限位保留；特殊文件跳过；大小/数量校验不一致时 abort 并清理临时目录；备份失败不进入删除阶段。
   - 嵌套挂载点保护（mock `/proc/self/mountinfo`）仍生效；`full-uninstall` 仅删卷内、保留卷外备份与外部工作区。
   - worker 版本与旧同步版本在相同测试卷上产出等价的 manifest/RESTORE/统计（一致性回归）。
3. **事件循环非阻塞与缓存**：
   - 大文件/大量小文件备份进行中，并行请求 `/health` 在阈值内响应（如 <500ms）。
   - 连续调用 `describe()` 在 TTL 内不重复扫描（通过注入计数/mock 扫描器断言）；过期后返回 stale 并后台单飞刷新；写操作完成后缓存失效；`?refresh=1` 触发失效。
   - 共享依赖/安装来源探测缓存 TTL 生效且失效时机正确。
4. **桥接 HTTP 契约**（更新 `plugins/cloudcli/tests/maintenance-bridge.test.cjs`）：
   - 所有维护 POST 返回 202 + jobId（原测试中 `reset-config` 返回 200 需改为 202 后轮询 job）；`GET /maintenance/jobs/:id` 正常/404；`/maintenance/run` 统一。
   - 请求体慢读期间仍阻塞其他写路由（保留现有并发测试）；后台任务运行期间写路由 409。
   - 兼容字段 `busy/allowed/lastOperation/reinstallInBackground` 存在且语义正确；`/install` 契约不变。
5. **安装管线异步修复（R5）**：将 `verifyAndRepairAgents` 的 npm 回调改为异步 `run`（`jobs.js:131-165`）并补测试，确认修复阶段不阻塞 `/health`；`/agents/repair` 若仍同步则评估改为后台 job 或明确超时；`probeVersion` 缓存命中不触发 `spawnSync`。
6. **UI 回归**（扩展 `plugins/cloudcli/tests/maintenance-ui.test.cjs`，必要时增加 jsdom/静态断言）：
   - 提交四个操作与备份均消费 `accepted/jobId` 并启动轮询；502/超时/网络异常不显示最终失败、不丢失 `jobId`，继续/恢复轮询；`requestId` 随 POST 发送。
   - 轮询遇一次 502 不停止并退避；终态停止并刷新结果；安装轮询不再因单次异常永久停止；`lastOperation`/job 状态渲染包含阶段与失败原因且使用 `textContent`（避免 innerHTML）。
   - 静态门禁：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`（若涉及主前端则跑，本插件独立 UI 也需保持测试覆盖）。

### 7.2 C# 网关测试

- `PluginSubpathForwarderConfigTests` 补充控制面 `Transport` 解析用例；确认 `TryForwardControlPlaneAsync` 传入的 policy 带 `Transport`，且 `ForwardHttpViaYarpAsync` 透传 `route.Transport`。
- 集成测试：控制面慢上游（模拟 120 秒后才返回）配合配置超时可保持连接；但 CloudCLI 维护接口异步化后，正常路径在毫秒级返回 202（可用 Playwright/HTTP 集成验证不触发 502）。

### 7.3 真机验收（修复实现后，另行执行；本次不执行远程）

- pfd71 上分别触发 reset-config / uninstall-runtime / backup：POST 秒级 202、UI 显示后台进度、期间 `/health`、`/maintenance` 轮询稳定无 502/超时；完成后结果与现有验收一致（数据保留、备份 0600/0700、manifest/RESTORE、无锁）。
- reinstall-runtime：POST 秒级返回 jobId（不再同步等待 1.4GB 备份）；后台备份+安装全程轮询可恢复、不因瞬态 502 停止；安装后自动启动与工作台正常。
- 浏览器验收 `pageerror=0`、`console.error=0`；不执行 full-uninstall 破坏性操作（或仅在独立隔离实例验证）。
- 全程凭据仅从环境文件读取并脱敏，不写入文档/日志/测试夹具（使用 §7 占位符）。

## 8. 风险与回滚

### 8.1 主要风险与缓解

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| 同步 API 改为 202 异步，外部脚本/旧 UI 仍按同步 200 解析 | 调用方误判或拿不到即时结果 | UI 与测试同步更新；`/install` 不变；兼容保留 `operation/jobId/accepted`；文档与验收用例更新；提供 `GET /maintenance/jobs/:id` 获取最终结果；`/maintenance` 保留 `lastOperation` 终态 |
| 锁/写门禁所有权移交出现竞态，后台任务未释放导致永久 busy | 后续操作全部 409 | 设计单一所有者 token：受理时同步占锁并创建 job，后台 `finally` 统一释放；保留僵死锁 PID/token/超时清理；补并发单测覆盖请求异常/校验失败/worker 崩溃/重启 |
| 桥接重启导致后台任务中断 | 备份半成品/操作中断 | 注册表自动 `interrupted`；备份先写临时目录再原子 rename，失败清理；破坏性变更只在备份校验成功后执行，部分中断不会在未校验下继续；提示用户检查数据/备份 |
| worker 资源占用影响 CloudCLI/桥接 | CPU/IO 竞争、内存上升 | 备份单并发（由锁保证只有一个维护任务）；限制复制并发（如 4~8 个文件异步操作，流式大文件复制），进度更新节流；备份校验复用同一次遍历数据降低 IO |
| 缓存展示陈旧（`diskStats`/依赖扫描） | 用户看到旧占用或旧依赖列表 | 30 秒 TTL + 操作后失效 + `?refresh=1` + 响应标记 `stale/computedAt/computing`；缓存绝不参与删除与安全校验 |
| 备份异步失败后错误信息泄露路径/敏感内容 | 安全风险 | 错误白名单/脱敏；job/log/result 不写 secrets/config 值；测试断言无敏感字符串；备份文件权限 0600/0700、目录 0700 |
| 幂等 `requestId` 冲突或过期 | 重复执行或误复用 job | `requestId` 由 UUID 生成；索引仅匹配同 operation 且保留窗口有限；过旧/不匹配则走普通忙碌判断；job 持久化 requestId 便于重启后对账 |
| 新增 worker/异步代码引入备份语义回退 | 备份不完整或跟随软链 | 保留现有安全测试并新增 worker 等价性、软链、权限、校验失败、嵌套挂载用例；worker 与主线程均做路径校验；灰度/本地测试后再部署 |
| 控制面 transport 默认值调整影响其他插件 | 其他长请求超时策略变化 | 优先通过可选 manifest 配置并仅在显式配置时生效；或仅对控制面提供明确文档化默认值；保留 10~3600 秒钳制；补全量单测 |
| 未在线核实第三方方案 | 选型依据不够新 | 已确认仓库内已有 `jobs.js`/worker/fs 标准库满足需求，默认不新增依赖；若未来需要分布式队列再单独评估 |

### 8.2 回滚方案

- 设计阶段仅产出文档；实施后回滚无需数据迁移（作业状态在卷外，可直接保留或删除）：
  - 维护作业状态文件位于卷外 `backupRoot/.maintenance-jobs.json`，可直接保留或删除；不影响备份目录、数据卷与 `manifest.json` 格式。
  - 锁目录沿用现有 `backupRoot/.maintenance.lock`，新代码崩溃遗留的锁由现有过期/PID 逻辑自愈；回滚后无需手工清数据。
  - 备份格式、路径、权限与 `RESTORE.md` 兼容现有手工恢复流程，回滚前后可互读。
  - 若需快速关闭新行为：可临时通过环境变量/构建开关回退到旧同步路由实现（仅用于紧急回滚，需保留旧代码路径一个发布周期），随后通过 Git 恢复相关文件；禁止回退到无护栏的备份/删除逻辑。
- 回滚验收：旧版本 `GET /maintenance` 的 `busy/allowed/lastOperation` 仍可解析；旧 UI 若与同步端点匹配需一并回滚前端静态文件（保持前端与桥接契约一致）。

## 9. 结论与实施优先级

1. **P0（必须）**：统一异步维护 API（`202 + jobId`、job 查询、幂等 `requestId`、锁/门禁所有权移交、兼容字段与不泄露 secrets）+ UI 统一轮询与 502/超时容错（含修复 `startInstallPoll` 单次异常停止）。
2. **P0（必须）**：备份异步化（保留全部安全边界与校验失败中止），避免阻塞事件循环。实施落地采用 `fs.promises` 异步实现（见 §0），如需进一步隔离再评估 `worker_threads`。
3. **P0（必须）**：`diskStats` 后台计算 + TTL 缓存（30s、写后失效、stale-while-revalidate、`?refresh=1`），同时缓存共享依赖/安装来源探测，保证 `GET /maintenance` 毫秒级返回。
4. **P1（建议）**：控制面 ingress 补齐 `transport` 透传（并修复 `ForwardHttpViaYarpAsync` 漏传），为长操作提供纵深超时兜底；`plugin.json` 可声明合理控制面超时。
5. **P1（建议）**：将 `installer.js` 的 `spawnSync` npm 修复改为异步 `run`，评估 `/agents/repair` 异步化，消除剩余事件循环阻塞。
6. **P2**：视需要再评估 SSE 进度推送或更细粒度进度；当前不引入 BullMQ/第三方复制库。

## 10. 后续项调研与实施记录（2026-12-22，追加）

> 本节记录 §0「尚未实施（后续可选）」中的三个后续项：C# transport 纵深防御核查与修复、`/agents/repair` 异步化、SSE vs 指数退避轮询决策与实现。仅修改 `plugins/cloudcli/ui/index.html`、`plugins/cloudcli/tests/maintenance-ui.test.cjs` 与本文档；未改动 `plugins/remote-browser/**` 或 `env/`，未部署。

### 10.1 C# 控制面 transport 纵深防御核查与修复

- **核查结论（源码已修复并确认）**：
  - `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs` 新增 `ControlPlaneTransport = { BufferPolicy = "unbuffered", ActivityTimeoutSeconds = 600 }`，控制面 `PluginProxyPolicy` 构造已传入 `Transport: ControlPlaneTransport`（`NewPluginProxyPolicy` 调用处），经 `PluginSubpathForwarder.ResolveRequestConfig` 统一钳制（10~3600 秒）。
  - `ForwardHttpViaYarpAsync` 构造 `PluginProxyPolicy` 时已补传 `Transport: route.Transport`，修复此前漏传导致其他插件 `http_reverse_proxy`/SSE 路由超时配置无效的问题。
  - ingress 路由解析对 `winningRoute.Transport` 使用空安全回退 `(winningRoute.Transport?.Mode ?? "http_reverse_proxy")`，避免清单未声明 transport 时 NRE。
- **边界**：主修复仍是维护接口异步化（POST 快速返回 `202 + jobId`）；transport 长超时仅作纵深兜底，不改变「轮询接口保持毫秒级响应、不缓冲」的约束。控制面 `Transport` 仍为插件平台内建默认策略，未扩展 `IngressControlPlaneConfig` 契约字段（如需按插件覆盖可后续追加）。

### 10.2 `/agents/repair` 异步化核查

- **已落地**：
  - `plugins/cloudcli/lib/agents.js` 新增 `repairAsync(root, invokeNpm, log)`（与同步 `repair` 等价目标：仅重装损坏的内置平台包并复检），已导出。
  - `plugins/cloudcli/lib/bridge.js` 的 `POST /agents/repair` 改为 `await agents.repairAsync(versionRoot, (args) => runNpm(config, args, versionRoot, log), log)`，不再调用 `spawnSync` 阻塞桥接事件循环；仍受 `guardWrite('agents-repair')` 写门禁保护，响应形态保持 `200 { ok, message, repaired, stillBroken, path, agents }` 不变，UI `agentAction('/agents/repair')` 兼容无需改动。
  - `plugins/cloudcli/lib/installer.js` 的 `verifyAndRepairAgents` 复用同一异步修复路径，安装作业后台不再同步冻结事件循环。
- **注意**：`/agents/repair` 仍为同步 HTTP 200 请求（内部异步执行），单次 npm 修复可能持续数十秒到分钟级；控制面 transport 已提供 600 秒纵深兜底，若后续需更细粒度进度可再纳入 job 注册表（本次未改 API 形态以避免破坏 UI 与验收契约）。`describeAgents` 的 `probeVersion` 仍有 60 秒缓存与 `spawnSync` 首次探测，属低频只读，未纳入本次改动。

### 10.3 SSE vs 指数退避轮询决策与实现

| 方案 | 成本 | 兼容性（现有控制面代理/认证体系） | 收益 / 风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **轮询 + 指数退避（选用）** | 低：一个前端 helper，零依赖、零构建；后端无新增端点 | 完全兼容现有 `Authorization: Bearer` 控制面代理、`fetch` 20s 超时与 JSON 响应；无需处理 `Last-Event-ID`、反代缓冲与长连接 | 维护/安装状态低频变化，1.5~12s 延迟可接受；遇 502/503/504/超时/网络错误不再打满请求，且不丢任务 | **采用** |
| SSE | 中高：新增流式端点、事件心跳/重放、代理 `unbuffered` 与长活动超时调优、UI `EventSource`/重连/鉴权头替换（原生 EventSource 不支持自定义 Authorization header） | 需控制面支持流式转发与长连接；现有鉴权依赖 header token，接入需改用 query token 或 fetch stream，安全面扩大；多实例/重启重放复杂 | 实时进度体验更好；但当前维护任务串行、状态仅阶段/百分比，收益有限 | 暂不采用；记录为未来可选优化 |
| 第三方库 `p-retry` / `backoff` 等 | 需引入 npm 依赖并打包/内联到零构建原生 ESM 页面；插件镜像离线维护与审计成本上升 | 原生 `<script type="module">` 无打包器，无法直接 `import` npm 包；需手抄或自托管 | 功能通常超出需求（重试策略、事件、Promise 包装），而本场景只需指数退避+抖动+上限 | **不引入**：直接实现轻量 `pollBackoffDelay()` helper |

- **实现要点（`plugins/cloudcli/ui/index.html`）**：
  - 常量：`POLL_BASE_MS = 1500`、`POLL_MAX_MS = 12000`（10~15s 区间内）、`POLL_MAX_ATTEMPT = 6`、`POLL_JITTER_RATIO = 0.2`。
  - `pollBackoffDelay(attempt, opts)`：第 n 次连续失败延迟为 `min(cap, base * 2^(n-1))` 并叠加 ±20% 抖动，结果钳制在 `[base, cap]`；支持注入 `random/base/cap/jitter` 便于确定性测试。
  - `startInstallPoll` 与 `startMaintenancePoll` 由 `setInterval` 改为 `setTimeout` 递归调度，状态对象含 `timer/inFlight/stopped/attempt`；入口 `if (state.stopped || state.inFlight) return` 保证严格单请求在途，避免慢请求叠加。
  - 任意成功响应（状态推进/任务仍 running）或拿到 job 结果时 `attempt = 0` 立即恢复 base；遇 502/503/504/408/超时/网络错误（及安装轮询任意异常）`attempt` 递增并调用 `pollBackoffDelay` 退避，保留既有「继续轮询」注释与网关恢复提示（`maintenancePollErrors >= 2` 文案不变），任务终态才 `stop()` 并清理定时器。
  - 手动操作/任务切换重置：手动安装 `startInstallPoll({ reset: true })`；维护提交/备份/409 接管/网关恢复通过 `startMaintenancePoll({ jobId })` 或 `{ reset: true }` 调用 `resetBackoff()`（重置 attempt 并立即按 base 调度）；`finishMaintenancePoll` 清理 `setTimeout` 句柄。
  - UI 文案、按钮禁用、`gatewayRecovery.polls >= 4` 对账逻辑、`accepted/jobId` 处理与 `/agents/repair` 调用均保持兼容。
- **测试（`plugins/cloudcli/tests/maintenance-ui.test.cjs`）**：新增 helper 行为测试（指数增长、封顶 12000、抖动上下界与 base 下限）及轮询契约测试（`setTimeout` 单在途、退避/上限/成功重置、手动 reset、无 `clearInterval`）。

### 10.4 遗留项（待执行）

- **pfd71 真机复验（未执行）**：需在获准部署后验证：reset-config / uninstall-runtime / backup 秒级 202 与后台进度、reinstall-runtime 全程轮询在瞬态 502 下按退避恢复且不中断、`/agents/repair` 执行期间 `/health` 与轮询不被阻塞、浏览器 `pageerror=0` / `console.error=0`；当前仅完成离线单测与静态门禁。
- 未扩展 `IngressControlPlaneConfig` 每插件 timeout 覆盖；未实现 SSE 推送、`visibilitychange` 立即补刷与安装/维护轮询合并（后续可选）。
