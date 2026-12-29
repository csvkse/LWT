# ReferenceRAG 工作流中心与执行可靠性治理方案

> 当前进度、验证范围、剩余风险及发布记录见[任务进度与执行计划](reference-rag-progress-and-delivery.md)。下文保留原始规划及各阶段基线。

首发前简化版 · 2026-12-30 · 设计评审稿 · 面向 RR、LWT、测试与运维维护者

**建议先修执行语义，再开放统一管理，最后评估可视化编排。** 一条同步计划应能回答何时触发、是否重复、哪次运行接手、哪个索引作业完成、何时可检索。一次 AI 分析应能回答处理了哪些文档、跳过了什么、实际花费多少、哪些结果落库、失败后还能安全重做什么。将这两条旅程作为验收主线。

本文延续 [工作台入口、交互稳定性与兼容性设计](reference-rag-workbench-navigation-and-stability-plan.md) 和 [RR 插件原方案](reference-rag-web-plugin-feasibility-and-architecture-plan.md)。前者第 8 节记录上一轮工作区验收。本文仅提出后续设计，不代表已发布、已完成压力测试或已改变 pfd70。以下新增表、状态、路由、指标和时间阈值均为建议，实施时以基线测量与契约测试调整。

## 0. 首发决策与删减范围

按项目尚未正式发布、内部调用方可以协同更新的前提，工作流与调度允许一次破坏性切换。首发只维护一份 HTTP 契约、一套状态表、一种周期计算方式和一个工作流数据库。开发环境可能已有重要数据，切换前盘点，原文件只读保留。此决策仅覆盖工作流与调度，不改变其他 RR API 的全局序列化、知识库、索引、登录或 LWT 平台协议。

| 取消的长期负担 | 一次完成的替代动作 | 完成证据 |
|---|---|---|
| 原接口和新增版本并存、旧状态投影 | 原地替换控制器与调用方，更新 OpenAPI、示例和测试 | 仅一组端点；不再降级 PartialSuccess 等状态 |
| Run/run、Status/status、数组和包装对象多路解析 | 工作流与调度使用明确的 camelCase DTO，统一列表与详情 | 同一契约样例贯穿 Web、IPC、插件，错误形状可见且不自动重试 |
| 旧版调度算法、历史路由别名、处理器包装器 | 单一锚点算法，替换所有导航链接，五种处理器直接实现当前接口 | 运行时不按数据年代、客户端版本或入口选择行为 |
| 多代 schema 自动修补、双读双写和历史缓存回退 | 在独立目录建立干净基线；确需保留的计划由离线工具导入为暂停草稿 | 启动只接受空目录或当前 schema；不认识的格式拒绝写入 |
| 为双库协调引入的内部发件箱、接收投影与中继进程 | 计划和执行记录在同一数据库事务写入 | 崩溃测试只有全部提交或全部回滚两种内部结果 |

最后一项属于存储架构简化。单库前提为同一 RR 实例、同一本地持久化卷、同一写入所有者。若必须将计划服务独立部署或多节点并写，另做架构决策，不在本轮内置第二条执行链。

**保留的边界**。定义修订号用于结果复现，运行 version 和 leaseEpoch 用于并发安全，schema 标识用于防止误写，均不承担历史协议协商。Web、桌面 IPC、LWT 代理是仍在使用的环境。聊天抽屉与独立页面共享实现；过期响应拦截、授权、幂等、恢复和外部效果核对始终有效。首发冻结后再按实际发布承诺制定变更政策。

**预算控制**。P0 只交付受理、执行、核对、查询与基本操作。暂不建设通用迁移框架、双版本 SDK、双时钟、独立消息总线或 DAG 运行时。若发现不能同步升级的外部调用方，列出责任人、实际调用和切换窗口，单独评审，禁止默认引入永久兼容层。

## 1. 证据、边界与关键决策

### 1.1 本地调查

源码基线为同级 ReferenceRAG 仓库 `964845a` 加工作区未提交的工作台改动。下表 I 指 `Infrastructure/ReferenceRAG.Infrastructure/Features/`，B 指 `Business/ReferenceRAG.Business/`，H 指 `Host/ReferenceRAG.ApiHost/Controllers/`。LWT 路径相对当前仓库。按符号定位，行号针对本次基线。

| 入口 | 已核实的行为 | 直接影响 |
|---|---|---|
| I/Database/Extensions/StorageExtensions.cs、I/Workflows/DurableWorkflowEngine.cs | 单例托管服务，system/workflows.db，WAL、NORMAL、busy_timeout 1500 ms，规划步骤已有事务 | 复用存储和后台服务。进程内 SemaphoreSlim 无法协调其他进程或另一个库 |
| DurableWorkflowEngine.cs 250–401、460–509 | 先查最早 Queued，再按 ID 无条件改状态。暂停取消在步骤之间读取。执行返回失败仍可进入无条件 Completed。调度循环捕获异常后记录日志 | 末步取消可被覆盖，规划或汇总异常可能遗留 Running，失败计数和最终状态可能矛盾 |
| 同文件 284、364–399、445–475 | 启动将全部 Running 改回 Queued。按 content_hash 查任一成功输出。写步骤与写进度分开。预算不足直接 skipped | 热切换、缓存复用和崩溃后重放需分别设防。存在风险，未据此断言已有数据串库或重复计费 |
| B/Features/Workflows/ScopedAiAnalysisWorkflowHandler.cs 454–612 | 提取模式也产生估算值，汇总使用传入的 run.UsedTokens 加 reduceTokens，写笔记要求单库且 DocumentIds 恰为一个 | 运行对象可能早于最后一次进度更新。估算、实际和账单要分开。当前 ScopedAnalysisPanel 的 buildPayload 未送 documentIds |
| B/Features/Workflows/KbSyncWorkflowHandler.cs 78–96 | TriggerSyncJobAsync 返回 jobId 后即返回成功 | 只能证明下游已接收，不能以此认定已索引 |
| I/Schedules/DurableScheduleEngine.cs 279–300、532–706 | system/schedules.db，手动与定时共用派发。按计划 ID 标记 300 秒租约，再入工作流库，写 dispatched 后推进计划。只检查上一次运行的 Queued/Running | 两库之间有崩溃窗口。手动执行可能改变原周期；暂停实例和多条活跃运行可能未被计入 |
| I/Schedules/ConnectorScanPolicyManager.cs 158–299 | 四种模式 Manual、AutoWatch、Scheduled、Hybrid。监听器在冷却期直接 return，每次事件重建 Timer，超 60 秒后仍重置为 100 ms，回调直接发起未等待的 StartRunAsync | 连续写可推迟触发，冷却末次写可漏扫，Hybrid 可与调度重复，旧回调和失败不易核对 |
| H/WorkflowController.cs、SchedulesController.cs、RuleRegistryController.cs | 控制器标注 search:read，既有读取也有修改操作。工作流详情默认含步骤，列表仅按类型和 limit 查询 | 逐端点核查中间件、身份映射和库授权。仅凭特性不能认定越权，扩大管理功能前需负例验证 |
| B/wwwroot/app/components、services、router | 四个共享面板，范围分析仅取最近 20 条同类型记录，定时面板提供两种目标。已有订阅、取消和轻量状态存储 | 复用现有入口和协调器，补全跨类型查询、步骤、历史、模板及成果关联 |
| LWT [桥接](../plugins/reference-rag/lib/bridge.js)、[状态机](../plugins/reference-rag/lib/fsm.js) | 控制面存活与业务就绪分开，工作区已引入启动代次和串行探测 | 页面超时、任务失败和进程故障各自处理；不由 UI 触发重启 |

### 1.2 五类处理器的接入范围

以 B/Composition/BusinessComposition.cs 注册为准。为每类增加描述符，由后端提供参数模式、只读能力、权限、结果类型、成本类型、可取消点和重放策略。已有直接分析接口保持可用，只有明确提交才创建持久化实例。

| 类型 | 发起位置与必填校验 | 执行完成的证据 | 重试限制 |
|---|---|---|---|
| kb_sync | 知识库、连接器、扫描策略；校验连接器归库 | jobId 终态、索引版本，必要时执行可检索性探针 | 先找已有作业，不能因轮询超时再投一次 |
| ai_scoped_analysis | 聊天、阅读器、范围分析；冻结文档集合、范围、预算、模型 | 分块结果、汇总、实际消耗、选定的笔记记录 | 禁止自动重发结果未知的付费调用 |
| entity_census | 多维探索；校验文档、词表、粒度 | 统计数据、命中位置、预设版本 | 输入版本未变时重试纯计算 |
| domain_analysis | 文档画像；校验 profile 和最大切片数 | 画像、证据切片、规则快照 | 规则变化需新版本运行 |
| seeded_linkage | 关联分析；校验种子、来源和目标权限 | 关联证据、关联范围、可回跳定位 | 计算与保存规则拆开，后者单独授权 |

### 1.3 技术选择记录

本机 NuGet 缓存见 Microsoft.Data.Sqlite 10.0.12、Cronos 0.13.0、Microsoft.Extensions.Http.Polly 10.0.7、OpenTelemetry 1.15.3/1.16.0 和 OTLP 导出器 1.15.3。RR 中央包清单明确固定 Microsoft.Data.Sqlite 10.0.12。缓存存在仅说明本机可见，未证明远端可恢复或已被 RR 引用。未在本次 RR 项目清单中发现下表其他工作流框架的直接引用。

| 方案与官方资料 | 适配性和取舍 | 验证后再决定的条件 |
|---|---|---|
| [SQLite WAL](https://sqlite.org/wal.html)、[Microsoft.Data.Sqlite 事务](https://learn.microsoft.com/dotnet/standard/data/sqlite/transactions) | 合并调度与工作流元数据，采用单文件短事务、条件更新和事件表。WAL 下附加数据库不能提供跨文件整体原子性 | 在本地持久化卷做进程崩溃和磁盘满测试。共享网络目录只作数据源，不承载多机并写 WAL |
| [Stateless](https://github.com/dotnet-state-machine/stateless) | 首版用 C# 显式状态表、纯函数和数据库条件写。库可帮助画图及守卫，不能替代事务 | 当状态层级和并行区域增加时，用同一批事件回放比较结果及诊断成本 |
| [Cronos](https://github.com/HangfireIO/Cronos)、[Quartz.NET](https://www.quartz-scheduler.net/documentation/) | 现有 SimpleCronParser 仅五段、固定偏移、日期与星期同时满足、最多前看一年。优先原解析器加策略接口。Cronos 是候选解析器，Quartz 处理复杂日历 | 回放存量表达式未来 50 次，覆盖闰日、夏令时、星期日、错过触发。差异需用户预览确认，不同时启用两套时钟 |
| [Hangfire](https://docs.hangfire.io/)、[Temporal](https://docs.temporal.io/)、[Elsa](https://docs.elsaworkflows.io/) | 分别参考任务重试与管理台、持久化执行历史、活动与设计器。当前接入会新增作业所有者、存储或运行服务 | 仅在多节点执行、长时人工等待或业务编排成为刚需时，隔离试验同一用例；比较停机恢复、运维成本、授权与导出 |
| [Polly](https://www.pollydocs.org/)、[OpenTelemetry .NET](https://opentelemetry.io/docs/languages/dotnet/) | 先用 TimeProvider、CancellationToken、Channel、ActivitySource、Meter。外部读重试只允许一层；复用既有 TraceId | 引入前核对依赖树和版本组合；禁止把模型正文、提示词、API Key 写入遥测 |
| [Vue KeepAlive](https://vuejs.org/guide/built-ins/keep-alive.html)、[XState](https://stately.ai/docs/machines)、[Vue Flow](https://vueflow.dev/) | 本地 Vue 3.5.32、Router 4.6.4、Naive UI 2.44.1、SignalR 8.0.17，pinia 指向精简兼容层。首版表格、时间线和参数表单 | DAG 阶段试验 Vue Flow 的本地 ESM、单实例 Vue、CSS、键盘编辑、节点上限及移动端降级。保留 JSON 与表单入口 |

以上为本地源码、依赖清单及公开设计参考的适配分析，未安装候选框架。每项引库决策提交 ADR，附许可证、锁定版本、离线发布、.NET 10 目标 RID、实际使用的裁剪或 AOT 配置、镜像增量、冷启动和回退结果。不得把 LWT 宿主发布要求直接等同于 RR WebHost。

## 2. 目标架构与数据所有权

```mermaid
flowchart LR
    U[工作台与聊天抽屉] --> API[命令门面与查询模型]
    A[阅读器与外部客户端] --> API
    T[计划时钟] --> S[触发仲裁器]
    W[监听与补偿扫描] --> S
    API --> S
    S --> R[(workflows.db 计划与执行)]
    J --> D[外部效果核对]
    D --> R
    R --> E[执行器和预算策略]
    E --> H[五类处理器适配器]
    H --> J[索引作业]
    H --> M[模型与纯计算]
    H --> P[笔记及成果]
    M --> D
    P --> D
    R --> Q[版本化事件与投影]
    Q --> API
    Q --> N[通知与追踪]
```

| 组件建议位置 | 模式与责任 | 禁止越界 |
|---|---|---|
| I/Workflows/RunTransitions、RunRepository | 在 SqliteDurableWorkflowEngine 内引入状态机和仓储，TryApply(id, expectedVersion, event, epoch) 同事务落状态与事件 | 控制器、Handler、计时器不得直接改状态 |
| I/Schedules/TriggerArbiter | 触发策略、去重和原子入队 | 不在持有数据库写锁时调用另一库、网络或模型 |
| B/Features/Workflows/WorkflowCatalog、ExecutionAdapter | 适配现有 PlanStepsAsync、ExecuteStepAsync、FinalizeRunAsync，五种处理器一次修改到位 | 不从用户输入动态加载类型、脚本或任意 URL |
| BudgetPolicy、RetryPolicy、ConcurrencyPolicy | 策略模式，按能力选择预留、重试、互斥与并发 | 任务重试不能叠加 HTTP 与调度层重试 |
| H/WorkflowController 及新查询服务 | 统一身份、资源授权、命令校验、分页、统一 DTO | 列表默认不返回输入正文和步骤内容 |
| RR workbenchSession、workbenchRequests、workflowRuns | 共用服务端快照，页面保存自己的筛选、草稿、焦点 | 不从网络错误推断任务失败，不以关闭抽屉代替取消 |

**标识链**　定义 definitionId + revision → 本次触发 occurrenceId → 工作流 runId → 步骤 stepKey + attempt → 下游 jobId 或 providerRequestId → artifactId。traceId 用于追踪，不能充当幂等键。计划、定义、运行、尝试和产物独立归档，修改模板不能改变历史运行。

手动、监听、定时、重试和后续 MCP 入口统一通过仲裁器。暂停、取消和查询直接访问既有实例。成功提交后才返回 runId；响应丢失时按原幂等键查询命令记录，不发第二条新命令。

## 3. 正确性优先的状态机

### 3.1 运行状态

```mermaid
stateDiagram-v2
    [*] --> Queued: 校验和幂等接收
    Queued --> Running: 条件领取
    Queued --> Cancelled: 未执行时取消
    Running --> WaitingExternal: 作业已受理
    WaitingExternal --> Running: 收到可验证结果
    Running --> Pausing: 请求暂停
    Pausing --> Paused: 到达安全点
    Paused --> Queued: 恢复原计划
    Running --> Cancelling: 请求取消
    WaitingExternal --> Cancelling: 请求取消
    Pausing --> Cancelling: 取消优先
    Paused --> Cancelled: 无在途副作用
    Cancelling --> Cancelled: 副作用核对完成
    Running --> Reconciling: 租约丢失或结果未知
    WaitingExternal --> Reconciling: 回执超时
    Reconciling --> Queued: 证实可重放
    Reconciling --> WaitingExternal: 已受理尚未结束
    Reconciling --> Paused: 暂停意图且已到安全点
    Reconciling --> Cancelled: 取消意图且已核实效果
    Reconciling --> Finalizing: 结果齐备只需结算
    Reconciling --> NeedsReview: 无法确定
    NeedsReview --> Reconciling: 人工核对
    Running --> Finalizing: 步骤已结算
    Finalizing --> Reconciling: 汇总写入结果未知
    Finalizing --> Completed: 必需步骤和产物齐备
    Finalizing --> PartialSuccess: 有可用成果且允许部分成功
    Finalizing --> BudgetExceeded: 预算阻止继续
    Finalizing --> Failed: 无有效结果或必需成果失败
    Finalizing --> TimedOut: 确认终止且超过期限
```

图示主路径。实现以可枚举事件表为准，未列明转换默认拒绝。Draft、Published、Retired 只属于定义。运行终态不可改写，重试产生新 runId 并关联 parentRunId。以下补充规则必须进入同一测试矩阵。

| 事件 | 守卫及事务效果 | 前端提示 |
|---|---|---|
| Claim | 仅对到期 Queued 领取，version、leaseEpoch 各加一，记录 owner、leaseUntil、startedAt | 排队耗时和当前执行者类型 |
| Pause | Queued 可直接 Paused；Running 进入 Pausing；等待外部结果时记录 pauseRequested，回执落库后停在安全点 | 暂停中显示仍在执行的调用；暂停后不新发步骤 |
| Cancel | 先持久化意图，提交后通知 CancellationTokenSource。已发外部调用必须查回执。Finalizing 进入前再次检查取消；进入不可逆提交点后拒绝新取消并返回当前状态 | 已确认取消、结果待核对、已提交不可取消分别显示 |
| 租约到期 | Running、Pausing、Cancelling、Finalizing 进入 Reconciling，保留控制意图。检查效果记录和下游结果，先处理取消，再暂停，再决定续跑 | 只允许核对，禁止无限自动重放 |
| 步骤异常 | 包括规划、执行和汇总。终态未确认时记录失败阶段、类型、attempt、下次重试时间；不可恢复时结算为 Failed，副作用未知时转 Reconciling | 可见错误、受影响步骤和允许动作 |
| 完成 | 同事务核对版本、owner、epoch、计数、预算及必需产物。无步骤显式显示 NoWork 原因；按定义决定无变更成功或输入无效 | 独立展示成功、失败、跳过、缓存命中数，不以 100% 代替成功 |
| 重复命令 | 同一幂等键和同一请求返回原响应；同键不同请求或版本失配返回 409，拒绝非法转换 | 保留草稿、展示最新版本，不自动覆盖 |

**步骤状态**　Planned → Claimed → Executing → Succeeded / Cached / WaitingExternal / RetryWait / Failed / Skipped / Unknown。RetryWait 到期后新建 attempt，不覆盖上次错误。Skipped 必带原因。Cancelled 只在未产生新副作用或已核实结果后结算。进度按已结算步骤数除以冻结的计划数，另列成功覆盖率；汇总独立显示，避免最后一步完成时出现假成功。

**判定顺序**　结果未知优先核对。已接受的取消意图先于成功。确认超时和预算拒绝各有明确原因。核心步骤失败或无可用成果为 Failed。存在有效产物且定义允许部分结果时为 PartialSuccess。只有所有必需效果完成才可 Completed。首发前已有运行记录只供离线审计，不纳入新状态机。

### 3.2 数据库并发与崩溃窗口

示例只表达条件更新，落地时与事件写入共用一个短事务。变更行数非 1 必须停止执行，读回当前快照。使用数据库时间或同一受控时钟，跨进程回拨测试不可省略。

```sql
UPDATE workflow_runs
SET status = 'Running', version = version + 1,
    lease_epoch = lease_epoch + 1, lease_owner = $owner,
    lease_until_ms = $until, updated_at_utc = $now
WHERE run_id = $id AND version = $expected
  AND status = 'Queued' AND (next_attempt_ms IS NULL OR next_attempt_ms <= $now);
```

- 建议初值为执行租约 60 秒、每 15 秒续租。续租、写步骤、结算与最终写回验证当前 owner、epoch 和有效租约。续租丢失后停止派发，旧进程迟到回包只交给核对程序。外部等待持久化 jobId 后释放运行槽，按 nextCheckAt 另行领取。
- 领取和暂停竞态由版本决定。网络调用在事务外，回写时重新读取取消意图。在途返回的已发生费用仍需入账，但不能把 Cancelling 改回 Running。无论退出点如何，禁止启动时全量重置 Running。
- 现有计划步骤批量插入事务保留。步骤结果、消费流水、进度投影与运行事件同库同事务提交。汇总时重新读取记录并从流水求和，不沿用进入 ProcessRunAsync 时的 run 对象。
- SQLite 仍保持单写短事务，建立 status + next_attempt_ms + created_at_utc + run_id 组合索引。大字段分离，列表使用游标。监控锁等待、WAL 大小和检查点耗时，不能用无限增大 busy_timeout 掩盖锁争用。

## 4. 触发、调度与防抖

### 4.1 一次事务完成受理

现有 schedules.db 与 workflows.db 的拆分属于调查基线。目标为独立新数据目录下的 system/workflows.db。计划、连接器扫描策略、运行、步骤和账本共用一个工作单元。调用方传入同一个 SqliteConnection 和 SqliteTransaction，仓储禁止另开连接、嵌套锁或提前提交。仅改文件路径无法获得原子性。

```mermaid
sequenceDiagram
    participant T as 页面或时钟或监听器
    participant A as 触发仲裁器
    participant W as workflows.db
    participant E as 执行器
    participant J as 索引模型或笔记服务
    T->>A: 触发身份和请求摘要
    A->>W: 开启短写事务并检查唯一键
    alt 已存在同一命令
        W-->>A: 原结果或摘要冲突
    else 新请求
        A->>W: 校验计划和占位并写触发结果
        A->>W: 必要时创建运行并推进计划游标
        W-->>A: 提交命令回执和运行事件
    end
    A-->>T: 返回受理结果
    E->>W: 条件领取并登记效果意图
    E->>J: 事务外调用
    J-->>E: 返回可查询的作业或请求编号
    E->>W: 核对后结算或标记待核对
```

提交前崩溃由 SQLite 回滚；提交后丢失唤醒由执行器扫描 Queued 补偿。内存信号只用于减小等待。外部调用不在事务内，仍须核对结果。

1. **触发身份**。定时键取 scheduleId、计划修订号和标称 UTC 时刻。手动键取操作者范围和 clientRequestId。监听键取库、连接器和持久化变更代次。标称时刻不得使用实际唤醒时间。计划、手动和监听保留各自来源，资源互斥由第二层处理。
2. **同库事务**。用计划 revision、enabled、nextNominal 和资源占位守卫竞争。受理成功时一起写 occurrence、Queued 实例、命令回执、事件和计划下次时间。冲突跳过时只写跳过原因并按策略推进计划，不生成空实例。手动执行不推进日历，暂停计划需专门授权才能执行一次。
3. **唯一性**。occurrences 对来源与触发键建立唯一约束；同键同摘要返回原结果，不同摘要返回冲突。每个已接受的 occurrence 最多一个 runId。Replace 等待期间保存待处理意图，旧任务核对结束后再原子领取新占位，禁止两个实例同时写同一资源。

4. **业务互斥**。Forbid 原子检查全部活跃占位，冲突记录 SkippedOverlap；Replace 先请求取消，确认旧副作用终止后再放行；Allow 只允许排队并存，真实并行由资源槽决定。Paused 释放计算槽，默认保留互斥占位，防止恢复时撞车。等待外部作业同样保留占位。
5. **下游对账**。kb_sync 保存 connectorId、jobId 和目标索引版本。重启先查作业而非重发。复用作业查询或订阅，事件断档时定向补读。仅在所有必需连接器完成后显示同步完成。作业完成但尚未验证索引时显示「待验证」，不得伪造可检索时间。
6. **对账入口**。运行详情显示计划修订、标称与实际时间、尝试次数、runId、jobId、最近一次心跳和核对原因。后台扫描过期租约及未确认的外部效果。重复通知按事件 ID 去重，调度失败率和业务失败率分开统计。

### 4.2 四类抖动要分别处理

| 来源 | 根因与设计 | 试行参数及验收 |
|---|---|---|
| 文件监听 | 一个连接器一个合并器。回调只递增 dirtyVersion 并发出有界唤醒信号。单消费者拥有窗口和定时器。冷却期间保留 dirty，不直接丢掉变化 | 默认沿用策略 DebounceMs，最大等待 60 s，冷却按现有配置。10 万次连续写仍按窗口受理，末次修改必有后续覆盖 |
| 计划触发 | 将标称日历与错峰分离。固定周期按 anchor + n × interval 计算，计划稳定偏移只加在实际唤醒时刻。Cron 先生成下一标称时刻，再加错峰 | 沿用现有 0–29 s 确定性偏移，上限小于相邻触发间隔。模拟 30 天，偏移不累加。手动运行不改变下一计划 |
| 重试与服务 | 区分调度派发失败、步骤暂时失败、外部结果未知和桥接不可用。每类只有一个重试责任方 | 安全读初值最多两次重试，指数退避加全抖动，429 遵守 Retry-After。模型写、通知、笔记、执行触发不盲重试 |
| 页面与事件 | 消费者独立代次，共享相同授权范围的在途读。SignalR 增量失效、断线补读、低频兜底轮询只选一个主刷新源 | 筛选 250 ms、最大 1 s。运行状态 1.2 s 起，稳定后至 10 s。失败三次暂停。重复事件不重绘，隐藏页无新轮询 |

**文件合并算法**。每次变更更新 lastEvent 和 dirtyVersion，首条确定 firstPending。计算到期时刻如下，使用单调时间处理进程内间隔。

```text
due = max(cooldownUntil, min(lastEvent + debounce, firstPending + maxWait))
到期时若存在在途同步，只记 pending 并等待结果
否则冻结 coveredVersion，写入待派发意图，再清除本窗口
收到下游成功后推进 indexedVersion 至 coveredVersion
若 dirtyVersion 大于 indexedVersion，保留一个后续窗口
```

- 计时器不能因新事件越过既定最大期限。最大等待是可受理时间，不包含冷却、队列等待或下游执行时间。对后三者分别计量。长任务期间持续修改最多积累一个合并窗口。
- Hybrid 模式按库和连接器统一占位，定时与监听只在覆盖范围匹配时合并。全库同步先拆到连接器维度；同名不同库禁止合并。策略切换递增 watcherEpoch，旧 Timer 回调不再有权派发。
- FileSystemWatcher 事件不是可恢复日志。溢出、目录离线、断电或进程重启时标记 NeedsReconcile，使用现有增量扫描核对源清单。不能仅靠内存版本宣称无遗漏。队列饱和保留脏标和补扫意图，避免每次文件写都同步刷 SQLite。
- 固定间隔统一使用锚点算法，不增加 scheduleSemantics 开关。oneshot 保存原始 runAt，暂停恢复不能默认变成一分钟后。错过策略只提供 skip、fire_once，停机后限制补偿次数。
- 首发只接受明确的 utcOffsetMinutes，预览显示本地时间与 UTC。Cron 固定五段、日期和星期同时匹配。无合法下次时间返回校验错误。命名时区和夏令时策略推迟到有需求时独立设计。

### 4.3 资源隔离、预算和缓存

**优先级**。先保持现有串行执行。把等待外部结果移出执行槽，之后才试验并发。交互搜索和聊天保留独立资源配额，后台批处理按库轮转、等待老化、每次只领取有限步骤。同步按连接器单飞，模型按供应商、模型、库三层配额。前端并发上限 2 只约束当前工作台，不等同于后端全局限流。

**预算链**。全局周期 → 知识库周期 → 运行 → 阶段 → 尝试。DryRun 输出输入快照、单位数、估算区间、模型配置版本和不确定项，不能写笔记或触发模型。实际执行时在同一事务预留输入、输出上限和汇总保底，满足 settled + reserved + requested ≤ limit 才放行。Map 不得挤占 Reduce 预算。供应商不支持确定上限时提示估算模式，不能承诺硬上限。

例如运行限额 10,000，已结算 6,500，在途预留 1,000，汇总保底 1,500，则下一个 Map 最多可预留 1,000。申请 1,200 时拆小、拒绝或进入 BudgetExceeded，不能先调用再判断。回执按 effectId 去重结算，超时未知保留预留并核对。无模型提取的估算单独列，不算已付费 Token。汇总读取最新账本；保存输入输出 Token、模型、计价快照和币种，禁止用当前价格改写旧账。

**缓存边界**。纯计算键覆盖部署、授权域、知识库、内容版本、处理器与算法版本、规范化参数、规则/词典快照、模型及提示模板。复用前再次校验可见性。新库缓存冷启动，不读取原缓存。同步、笔记保存和外部写禁止由缓存代替。规则发布只失效依赖版本，运行中保持冻结；跨库结果导出再次校验所有来源。

## 5. 存储、接口和权限契约

### 5.1 首发基线模型

| 数据库 | 基线对象 | 关键约束 |
|---|---|---|
| workflows.db | schedules、occurrences、连接器扫描策略 | 计划字段包括 revision、anchor、utcOffsetMinutes、nextNominal；触发键唯一，分别记录受理与业务结论 |
| workflows.db | connector_dirty、resource_claims | 按库、连接器、策略代次管理来源进度，互斥占位只能由持有者释放；全局互斥与工作流接收统一走仲裁器 |
| workflows.db | workflow_definitions、definition_versions | 已发布 revision 不可变。模板存参数与引用，禁止存凭据；历史实例保留定义快照 |
| workflows.db | workflow_runs 包含 definitionRevision、source、occurrenceId、parentRunId、version、leaseEpoch、owner、deadline、principalRef、scopeManifest、traceId | occurrenceId 非空且唯一。多库另存 run_scopes，按授权过滤后再分页 |
| workflows.db | workflow_steps、step_attempts、effects | 唯一约束 runId + stepKey + attempt。效果键按逻辑操作稳定，安全重试不生成第二份笔记 |
| workflows.db | budget_ledger、artifacts、run_events、command_receipts | 预留与结算有独立唯一键，事件唯一 runId + sequence，成果按类型与版本追溯，命令键带主体和请求摘要 |

对于会写笔记或创建索引作业的步骤，效果表只记录意图和结果，无法单独保证远端只执行一次。能传稳定来源键时由目标库设唯一约束；无法查询且目标不支持幂等时进入 NeedsReview，展示已知证据和人工确认记录。历史输出和日志分别设保留期，活动任务、未决账单、核对记录禁止被清理。先提供影响预览和导出，清理不连带删除用户源文件或笔记。

### 5.2 唯一接口与调用方切换

路径相对 RR 的 API_URL，统一以 /workflows 为业务前缀，直接替换原定义，不注册旧动作别名。类型、预览、创建和命令分别只有一个入口。列表统一返回 `{items,nextCursor,asOf}`，详情统一返回 `{run,allowedActions}`，步骤单独分页。状态枚举按第 3 节原名传输，字段用 camelCase。业务字典原键不递归改名。对命令 DTO 严格校验，不依赖大小写宽松绑定或静默默认值。

| 当前调用处 | 同批修改内容 |
|---|---|
| H/WorkflowController、SchedulesController | 替换工作流及调度动作，独立的画像、普查、关联分析和扫描策略继续各自的当前职责。先生成 OpenAPI 快照再更新调用方 |
| B/wwwroot/app/components/ScopedAnalysisPanel、SchedulesPanel | 去掉数组兜底、双大小写字段和三种动作 URL。读写只通过共享服务，按 allowedActions 渲染 |
| B/wwwroot/app/services/workbenchSession、workbenchRequests | 只解析 run.status、run.runId 等契约字段。未知枚举提示版本不匹配，暂停自动轮询，禁止错误写入 |
| B/wwwroot/app/navigation/registry.js、路由、菜单、Dashboard、聊天抽屉 | 唯一计划地址 /workflows/schedules，更新所有链接。聊天内保留共享面板，移除工作台启用开关 |
| 桌面 IPC、LWT 挂载、脚本和 MCP | 核对真实调用清单、路径前缀、授权、文档和夹具；仅迁移调用者。禁止修改整个 RR 的 JSON 默认选项 |

| 建议接口 | 契约与用途 |
|---|---|
| GET /workflows/types | 返回当前授权下可用类型、参数 Schema、能力、成本和限制。不能由 UI 猜测可执行命令 |
| GET /workflows/runs | type、kbId、status、source、scheduleId、from、to、cursor、limit。返回 items、nextCursor、asOf，首屏固定排序快照，更新通过版本合并 |
| GET /workflows/runs/{id}、/steps、/events、/artifacts | 返回版本、可执行动作、步骤尝试、账本摘要和脱敏成果。事件按 afterSeq 续读，缺口时补快照 |
| POST /workflows/plans、/workflows/runs | 分离预览和执行。执行携带 planDigest、Idempotency-Key；输入或预算变化后重新确认。成功返回 202、runId、version |
| POST /workflows/runs/{id}/commands | action、expectedVersion、reason、选择的 stepKeys。retryFailed 创建关联新实例，成功步骤仅在输入一致时复用 |
| GET/POST /workflows/definitions、POST /workflows/definitions/{id}/publish | 草稿、复制、仅参数导入导出、发布与停用。依赖修订不可静默漂移 |
| POST /workflows/schedules/preview、GET /workflows/occurrences/{id} | 日历预览、冲突说明、派发核对和下游结果。计划 CRUD 统一走 /workflows/schedules，历史按计划筛选 occurrences，启停和立即执行统一走 /workflows/schedules/{id}/commands |
| GET /workflows/costs、GET /workflows/diagnostics | 按时间、库、类型聚合。避免在指标标签中写入高基数 runId 或文档 ID |

**契约与安全**。统一返回机器错误码、可重试标记、最新版本和 traceId。409 用于并发冲突，422 用于不合法计划，429 传 Retry-After。提交超时可用 GET /workflows/commands/{clientRequestId} 在当前授权域内核对，clientRequestId 与 Idempotency-Key 取同一值。旧页面缓存遇到契约不匹配时提示重新加载，禁止自动重放写命令。

建议分离 workflow.read、run、control、schedule.manage、rules.publish、artifact.export、audit.read。权限范围与知识库 ACL 同时满足才可执行。平台会话映射到 RR 时确认能否识别实际主体；若仅有共享上游 Key，不得标榜逐用户隔离。身份不能证明时禁用高风险批量操作。后台计划保存授权引用，每次执行重验；撤权后暂停计划并记录原因。ID 查询、缓存、事件、导出、重试均应用相同授权。拒绝时清理隐藏面板、订阅与旧结果。

MCP 先提供类型列表、运行状态和脱敏成果三类只读工具。写工具需复用相同命令门面、预算预览、幂等与确认机制；不得直接访问数据库或随模型输出执行任意工作流。

## 6. 用户如何管理工作流

### 6.1 信息架构与原型

遵循[首发导航方案](reference-rag-navigation-architecture-plan.md)。工作流中心下设运行管理、工作流模板、定时调度、扫描策略。概览、队列、历史与成本纳入运行管理，实例详情 /workflows/runs/:id 引用知识分析下的分析成果。计划只注册 /workflows/schedules，其他入口复用同一面板。待建页面验收后才注册。

```text
工作流中心    运行  定义  计划  成果  治理                [新建运行]
┌──────────────────────────────────────────────────────────────┐
│ 排队   运行   等待外部   待核对   部分成功   失败   今日预算   │
│ [知识库] [类型] [来源] [状态] [日期] [关键字]     [有更新 · 刷新] │
├──────────────────────────────────────────────────────────────┤
│ 实例        来源      已结算/总数    成功覆盖   耗时   可用动作 │
│ 项目同步    Hybrid      3/4         75%       …     查看作业 │
├──────────────────────────────────────────────────────────────┤
│ 详情   步骤与尝试   日志   参数快照   成果   费用   审计       │
│ 已派发 → 已领取 → 已创建索引作业 → 等待索引 → 验证可检索     │
└──────────────────────────────────────────────────────────────┘
```

上图为示例。运行列表固定行高和稳定键，进度与状态分列，等待外部时展示下游编号和最后核对时间。用户在阅读时新任务不顶掉首行，提供「有更新」按钮。展开步骤按需读取，禁止每次轮询下载完整输入和输出。

**操作旅程**

1. **新建与复用**。选知识库及文档 → 选类型或版本模板 → 参数校验 → DryRun → 核对范围、预计费用、保存位置 → 提交。未确定范围不得默选全库；从多库聊天进入需要再次确认。提交超时按原命令键查询，不创建新任务。
2. **查看与恢复**。点击实例显示阶段、步骤、尝试、缓存命中、错误、Trace 和成果。暂停中保留进度，已暂停可继续。失败后默认仅展示可重试步骤和下游依赖闭包，显示额外费用与不可重放项。批量操作先预览，逐条呈现接受、冲突和拒绝。
3. **调度管理**。选择计划，查看扫描策略、类型、版本、时区、接下来五次触发和冲突策略；编辑时先比较差异。调度历史提供从 occurrenceId 到 runId、jobId 的跳转。停止计划和取消当前任务是两个独立动作。
4. **成果闭环**。阅读器传不可变的库、文档 ID、内容版本和选区。仅单文档可启用既有保存笔记开关；多文档先保存独立报告。结果显示实际 annotationId、未保存原因和回跳位置。结果对比同时展示输入、模型、规则和算法版本差异。
5. **治理与诊断**。按负载、队列年龄、失败类别、模型和时间查看趋势。连续失败按计划聚合，冷却期只累加，恢复只发一次。通知接入 LWT notify-center 前需明确目标与授权，默认仅站内可见。

### 6.2 设计工具及交互状态

- 采用 Figma Auto Layout 输出 1440、1024、768、360 px 四种框架。建立 RunRow、StatusBadge、BudgetBar、StepTimeline、ResultDiff、CommandConfirm 六个组件集。用变量绑定浅色、深色、紧凑和常规密度。开发映射 Naive UI 现有主题，不维护另一套全局 CSS。
- 间距用 4、8、12、16、24 px，交互热区至少 32 px，触屏优先 44 px。文本对比度至少 4.5:1。进行中用图标和文字，失败与待核对不得只靠颜色。键盘可浏览步骤、触发确认和退回原焦点。进度播报仅在阶段变化时触发。
- 桌面为列表与右侧详情，容器小于 768 px 改为单列详情，回到 800 px 再展开，避免滚动条临界振荡。ResizeObserver 只读，rAF 只在模式变化时写。结果区独立滚动，min-height 为 0，禁止全页反复卸载。占位预留高度，超过 180 ms 才显示局部加载提示。
- 页面状态采用 Idle、Loading、Ready、Refreshing、Stale、Forbidden、Error。只允许同范围保留旧结果，切换账号、知识库或授权范围立即清除。取消请求不能代替 generation 检查，旧 finally 不能覆盖新 busy。
- 运行事件携带 runId、sequence、version、changedFields。忽略重复和旧版，序列断档先读快照。100 ms 内合并列表更新，终态立即显示。停用、隐藏、登出和 KeepAlive 淘汰释放订阅，最后订阅离开才取消共享请求。索引 SignalR 继续服务索引场景；工作流事件先独立协商能力，缺少推送时使用现有串行轮询。
- 交付物为原型、状态变体、Mermaid 图、OpenAPI 示例、参数 JSON Schema 和可复现交互脚本。未来 DAG 用节点类型白名单、端口类型、无环校验、最大扇出、最大深度、总预算、人工审批超时及可追溯版本。先提供表单式线性编排，再评估画布。首版不加载自定义执行脚本。

## 7. 交叉影响与可执行验收

| 编号 | 故障注入或用户动作 | 必须观察到的结果 |
|---|---|---|
| W01 状态竞争 | 暂停与领取并发，末步返回前取消，重复恢复已完成实例 | 一次合法转换胜出；其他返回冲突或原响应。终态无回写，晚到费用可对账 |
| W02 崩溃恢复 | 在事务提交前、提交后未回执、调用下游后未记账、汇总提交前分别中断隔离测试进程 | 提交前无半条运行或已推进的游标，提交后同键仅一个 runId。已发生的外部效果先核对，取消意图保留，费用只记一次 |
| W03 计划与监听 | 连续改文件、冷却期最后一次改名、Watcher 溢出、Hybrid 与立即执行相撞 | 最终内容版本被覆盖，单连接器最多一个活跃同步和一个合并窗口，其他库不受阻 |
| W04 调度语义 | 固定间隔跨月、闰日、非法五段表达式、错过执行、暂停恢复 oneshot、手动与定时同时到期 | 单一预览与实际触发一致，偏移不累积。非法输入明确拒绝，手动执行不改变周期 |
| W05 索引和检索 | 触发同步后让下游失败；重试后对隔离文档唯一标记做 BM25 和可用时的向量查询 | 作业失败不能显示同步成功，返回内容和版本匹配。无向量配置时单列未测 |
| W06 AI 与预算 | 并发预留、Map 部分失败、Reduce 超限、模型超时无回执、相同账单回调两次 | 不重复结算，未知成本冻结，失败与跳过有原因，报告和账本一致 |
| W07 阅读器和书架 | 单文档保存两次、多文档分析、原文变化后回跳，用户撤回笔记权限 | 单一逻辑笔记，范围不匹配时禁止保存，版本漂移有提示，阅读位置和书架筛选可恢复 |
| W08 聊天和规则 | 聊天流式输出期间切换工具并发布新规则，查询缓存命中及手动反馈 | 聊天不断流，运行快照不变，新任务使用新版本。只读浏览反馈不修改排序 |
| W09 访问隔离 | 同浏览器切换账号、撤权后返回隐藏页、跨库访问步骤、导出、MCP 与事件订阅 | 服务端逐资源拒绝，客户端无旧内容闪现，审计不含密钥、正文或提示词 |
| W10 UI 防抖 | 输入法组合输入、100 次晚到响应、2.5 s 慢查询、50 次开关、断线重连和窗口缩放 | 同运行轮询在途 ≤1，最后一个订阅释放后无新请求，旧数据覆盖和重复写均为 0 |
| W11 插件与传输 | 桥接正常但 RR 未启动、HTML 假健康、延迟就绪、启动中停止、子路径刷新、桌面 IPC | 业务未就绪只显示诊断，不重复拉起。UI-03 核对模块 MIME、真实握手、上游路径与 Origin、拒绝分支、首条服务端消息 |
| W12 基线与还原 | 分别使用空目录、当前库、未知 schema 和原双库副本启动；注入磁盘满、锁超时和迟到回执 | 空目录只建当前库，未知格式拒写且文件未改动。还原后按 occurrenceId → runId → jobId 对账，无漏派和重复外部写 |

**测试分层**。先写可失败的状态表、命令去重和预算算例，再用 FakeTimeProvider 或项目可用的可控时钟验证调度。真实 SQLite 单文件加两个独立连接验证 CAS 与崩溃窗口，不能只用内存仓储。HTTP 契约覆盖唯一 DTO、非法字段、重复命令与已删路径不可写；浏览器验证真实事件、窄屏和键盘。重启、断网、满盘只在隔离测试环境进行。隔离库使用唯一标识，结束后清理并回读。不得向未授权外部模型提交用户资料。

**测量方法**。锁定提交、CPU/内存配额、知识库版本和模型。分别记录空闲、同步、批分析与混合负载。每组冷、热各至少 30 次交互，另做一个完整调度周期和长时稳定性测试。采集队列最老年龄、阶段耗时、预算偏差、重试次数、锁等待、WAL、回收次数、事件积压、前端响应和布局轨迹。指标标签限制为类型、阶段、结果和来源，实例标识只放受控追踪。

**试行门槛**。跨库泄漏、重复外部写、终态回退、漏扫和无法解释的计费差异均为零容忍。与相同负载基线相比，检索与聊天首包 P95 增幅目标不超过 10%；CLS ≤0.1，另测点击后非预期位移 ≤2 px。连续两个观测窗口超限先降后台并发、停预取，仍超限则暂停扩面。模拟或小样本通过不能替代真实业务高峰结论。

## 8. 实施、切换与发布

### 8.1 交付顺序与退出条件

| 包 | 负责方与依赖 | 具体交付与完成标准 |
|---|---|---|
| A 基线与契约 | 产品、RR API、QA | 冻结五类样例、角色权限、唯一 OpenAPI 与消费者清单、三类负载与数据副本。为 W01、02、05、06 与笔记缺失先建立失败用例 |
| B 执行可靠性 P0 | RR 存储与引擎，依赖 A | 版本条件写、状态表、终态汇总、租约、异常收敛、账本与效果核对。W01、02、06、12 通过 |
| C 触发和同步 P0 | RR 调度与索引，依赖 B | 单库原子入队、监听合并、jobId 等待、稳定错峰、计划历史。W03、04、05 通过 |
| D 工作流中心 P0 | RR 前端和 API，A 后用模拟契约并行开发，上线依赖 B/C | 五类统一列表、筛选、步骤、暂停恢复取消、失败重试、权限和只读成果。W07–10 通过 |
| E 成果与治理 P1 | RR 前后端、LWT，依赖 D | 模板版本、计划编辑与预览、预算视图、单文档写回、跨页追踪、规则测试发布回滚、通知去重。W07–12 和演练通过 |
| F 扩展 P2 | 架构评审，依赖稳定运行基线 | DAG、审批、批量与 MCP 写入按需独立评估。仅在现有引擎能力不足且原型收益可测时引入第三方执行框架 |

工作流中心之外的健康评分、模型成本路由、跨书分析、代码图谱、历史反馈效果和完整规则编辑均按独立需求排期。复用本方案的结果引用、授权、审计和版本接口，不在 P0 改写检索算法或阅读器布局。

### 8.2 一次切换与成套回退

1. **盘点**。列明服务、桌面程序、前端、脚本和持久化目录，确认哪些环境为空、哪些有未完成或付费任务。工作流数据目录独立指定，禁止为切换工作流而新建空的 RR 全局数据根。涉及知识库、用户、笔记、模型、规则和配置的存储位置保持不变。
2. **离线准备**。全新环境直接建当前 schema。存量环境默认保留原文件，列出必须带走的计划和连接器策略。仅在确有需要时制作独立一次性工具，读取副本，先预览字段、归属、资源引用和未来五次触发，再按清单导入为禁用计划及 Manual 策略。记录源 ID 与新 ID 映射，检查 BoundScheduleId，重复导入不得创建第二份。缺失权限、未知参数、时区不确定的记录拒绝导入。工具不进入服务、镜像或启动流程。
3. **冻结与备份**。暂停原监听和触发，排空在途调用，未决费用、外部作业和不能补读的回执未核清时不切换。停止全部写入方，在同一冻结窗口备份原 schedules.db、workflows.db、相关配置、成果引用与程序版本。用 SQLite 备份接口或一致快照，验证完整性、记录数和实际还原。原历史、缓存、租约、进行中任务不得作为新运行自动导入。
4. **部署**。一套发布清单绑定后端、前端、桌面和调用脚本的提交与契约摘要。目标为独立的工作流子目录，例如 system/workflow-center/workflows.db。原数据卷存在但未明确指定新目录时阻止隐式建库。先验权限和只读查询，再用隔离计划演练 W01–W12。核验通过后按清单启用计划及监听。不同版本不能同时消费同一组连接器。
5. **恢复**。若尚无新外部效果，停止新进程，成套恢复原产物、配置和原库指针。若已有写入，先冻结派发并保全新库，核对索引、笔记、模型费用及下一次触发，确认重复执行风险和数据恢复点后才恢复原计划。优先前滚修复。不得让旧引擎打开新库，禁止通过恢复整个数据卷覆盖切换后的用户内容。
6. **收尾**。按 [在线验收规程](testing/live-acceptance-sop.md) 留证，覆盖一个完整计划周期和业务高峰。验收后从交付链移除一次性转换入口、过渡夹具和临时发布开关。历史备份按授权的保留策略管理，不能因项目尚未发布自行删除。

#### 首发合并检查

- 通过 OpenAPI 路由差异和真实请求验证只有一套控制器。原写路径不得产生副作用，不能把 SPA 回退的 HTML 200 当成 API 成功。
- 检查工作流和调度消费者没有按字段大小写、数组形状、旧枚举、旧路由或构建日期猜测协议。发布前刷新长驻标签验证，不允许用协议错误触发提交重试。
- 对所有五类处理器重放同一组领域事件，验证核心守卫唯一。断言调度、扫描策略与执行服务都使用同一数据库工厂，启动后不创建第二个计划库。
- 对比单库方案前后的锁等待、写放大、WAL 峰值和交互 P95。未达标先调整事务粒度、批处理和并发，不以隐藏的双库回退通过验收。

RR 构建执行同级仓库的远端优先规则，先探测节点再确认实际构建参数、打包内容与产物散列。两个仓库分别记录提交及未提交文件清单。未获明确授权不更新 ProdForDev 或生产，不运行破坏性迁移。本次是设计交付，未引入库、未构建、未写业务数据、未部署。

### 8.3 评审决策与首轮验收样例

首轮采用串行执行、单一固定 UTC 偏移规则、单文档笔记、显式发起付费调用。需要产品与运维在扩面前确定账单单位与时区、历史保留期、审批人、通知目标、允许导出的数据范围以及恢复点目标。未确认前不自动删历史、不外发、不启用自动付费补跑。

**建议首个纵向用例**。在隔离库设置 Hybrid 连接器，连续保存同一文档并触发一次计划。工作流中心应显示两种来源、一个活跃同步和可回查的索引作业。使进程在入队后回执前中断，恢复后核对只有一个逻辑实例。确认唯一标记可检索，再从阅读器提交单文档分析，模拟部分失败和重复回执。最终要求结果覆盖率正确、只产生一条目标笔记、账本不重复、聊天流不中断、切库不残留。该用例同时检验调度、工作流、索引、分析、成果和前端六层边界。
