# 磁盘空间透视镜渐进式快照、扫描中跳转与查询

调研日期 2026-11-20。本文承接[扫描性能与短时缓存调研](disk-explorer-scan-performance-and-short-ttl-cache-feasibility.md)，聚焦首次扫描进行中如何提供可用目录数据。

## 结论

**可以。推荐一次遍历、一个扫描任务、一个快照 ID，在扫描期间逐批发布可查询的版本，结束后将同一快照封存为可缓存的结果。** 用户可以进入已发现的目录，查看已发布的直属条目、暂计占用和子树状态。扫描还没覆盖的位置可以进入等待态。支持优先调度的引擎，可以把该分支已有的待办提前，沿用同一个扫描任务和 I/O 预算。

快照记录扫描时间区间内对文件系统的观测。目录内容可能在扫描期间发生变化，因此封存结果也不等同于文件系统的时间点快照。流式发布改善首次可操作时间。保持与原扫描同等的精确度时，仍须访问相同范围的后代元数据，总扫描耗时与额外索引成本需要实测。

## 现状与改造边界

| 层 | 已有能力 | 支持扫描中操作所需的变化 |
| --- | --- | --- |
| Go 扫描器 | `IScanEngineStrategy.Scan` 通过 `onProgress` 更新计数，最后返回 `FolderNode`。FastWalk 深度边界下另走 `WalkDir`，`du` 读取行后集中建树，Gdu 当前用 `cmd.Output()` 等待整份输出。 | 新增目录发现、枚举和聚合的结构化结果。不能从计数或当前路径反推可查询树。 [扫描接口](../plugins/disk-explorer/internal/scanner/engine.go) · [FastWalk](../plugins/disk-explorer/internal/scanner/fastwalk.go#L190) · [du](../plugins/disk-explorer/internal/scanner/posixdu_adapter.go#L85) · [Gdu](../plugins/disk-explorer/internal/scanner/gdu_adapter.go#L70) |
| 任务与 API | `TaskManager` 在聚合后赋值 `Result`。`/tree` 读取该值。`/probe` 走独立扫描并尝试合入任务树。SSE 目前推送 `ScanProgress`，订阅队列满时会丢消息。 | 任务持有版本化的目录读模型。运行期 GET 读该模型，主动优先请求只调整已有队列。完成状态与最终版本原子发布，客户端断线后可重新读取最新版本。 [任务](../plugins/disk-explorer/internal/fsm/manager.go#L110) · [Probe](../plugins/disk-explorer/internal/fsm/manager.go#L236) · [订阅](../plugins/disk-explorer/internal/fsm/task.go#L96) · [接口](../plugins/disk-explorer/internal/server/server.go#L203) |
| Webview | 启动时隐藏结果区，完成后取 `/tree`，SSE 和 400 ms 状态轮询并行。 | 扫描开始后展示目录视图与进度，导航状态独立于扫描状态。新版本到达时只更新当前目录，保持面包屑、滚动和焦点。 [启动](../plugins/disk-explorer/ui/app.js#L212) · [轮询](../plugins/disk-explorer/ui/app.js#L315) · [取树](../plugins/disk-explorer/ui/app.js#L376) |
| 主系统代理 | Webview 调用同源插件路径。代理用 `ResponseHeadersRead` 转发，使用 `RequestAborted` 取消转发。 | 复用路由，开发环境验证首事件到达、长连接空闲和慢客户端行为。客户端断开只释放订阅或当前查询，让扫描按任务生命周期管理。 [插件代理](../src/LinuxWebTool.WebHost/Composition/PipelineExtensions.cs#L98) · [流式转发](../src/LinuxWebTool.WebHost/Composition/PipelineExtensions.cs#L217) |

## 扫描中支持哪些操作

| 用户操作 | 运行期行为 | 边界 |
| --- | --- | --- |
| 打开 `/`，再点 `/var` | 根枚举发现 `/var` 后立即可进入。显示已经发布的直属项，其他项随扫描到达。全局扫描继续，返回上级无需读盘。 | 尚未枚举的目录显示「等待扫描」，已枚举但大小未收敛显示「统计中」。只有确认直属列表为空且枚举成功，才显示空目录。 |
| 输入路径跳转到 `/var/lib/docker` | 已知节点直接定位。尚未发现的路径返回待确认，并以最近的已知祖先为导航锚点。支持优先队列时，可让该祖先先枚举，再逐段匹配。 | 父目录枚举完整后才可判断路径不存在。排除、不可访问、未被索引保留各有状态。跳转始终受任务根、目标命名空间和挂载策略约束。 |
| 搜目录名、看大项、展开微小项 | 查询当前版本已保留的条目。首版提供当前目录过滤、大小排序和分页。进一步支持按路径前缀在已索引目录范围中搜索。 | 明示「已扫描范围」与是否有未保留条目。全盘文件名搜索需要文件级索引，超出首版。未产出结果时显示「当前范围暂无匹配，扫描仍在进行」。 |
| 查看准确大小、占比和矩形图 | 未完成时展示「已统计占用」。直属枚举、所有纳入的子树及统计口径均确认后，目录才可显示完整统计。 | 运行期排行可能变化。根分母未定时不显示最终占比或按最终比例折叠微小项。首版用列表显示暂计大小，当前分支统计稳定后再绘制正式矩形图。 |

示例。根枚举后，用户打开 `/var`，看到 `/var/log` 已统计、`/var/lib` 正在扫描、`/var/cache` 等待扫描。打开 `/var/lib` 后，当前目录持续补齐，其他目录仍在后台处理。再次查询 `/var` 时使用同一 `snapshotId`。全局完成后保留用户所在目录，不把页面跳回根目录。

## 方案比较

| 方案 | 收益与代价 | 建议 |
| --- | --- | --- |
| 当前批处理加更好的进度 | 改造小，适合第三方工具。可展示上一份兼容快照，但用户只能浏览上一代数据。 | 老引擎兼容方式。 |
| 单次遍历、渐进发布目录页 | 可在运行中浏览和查询已发现的内容。需要发布版本、覆盖状态及内存限制。 | 首选。原生引擎先实现，`du` 可提供较晚出现的分支结果。 |
| 渐进发布加关注分支优先 | 缩短用户正在看的分支等待。需要有界队列、公平性和挂载边界处理。 | 测得首版仍有显著等待，再对支持的引擎启用。 |
| 根扫过程中另跑子目录探测 | 对现有 `/probe` 复用最多。大分支会重复读盘，可能争抢 I/O，两个结果时间和硬链接归属也可能不同。 | 独立扫描作为明确的新任务。普通跳转与查询共享原任务。 |
| 磁盘索引或文件系统快照 | 支持跨重启查询，特定文件系统的快照可提供时间点语义。需要额外存储、能力检测和运维。 | 只有逐次扫描的成本或一致性要求超过现有方案时再评估。 |

## 推荐架构

```mermaid
flowchart LR
    A[目标与扫描引擎策略] --> B[有界目录工作队列]
    B --> C[分批枚举和统计]
    C --> D[聚合器提交目录页]
    D --> E[版本化快照]
    E --> F[目录和查询 API]
    E --> G[SSE 发送变更通知]
    F --> H[Webview 导航与查询]
    G --> H
    H --> I[可选的目录优先请求]
    I --> B
```

### 策略、适配器与调度

- **适配器**延续 `IExecutionTargetStrategy` 的容器/宿主隔离，用 `IScanEngineStrategy` 保留批处理契约，增加可选的流式能力和统一发布入口。建议独立声明「可发送进度」「可产出目录结果」「可调整扫描优先级」三项能力，返回实际生效引擎。手动选择旧引擎时说明可用交互。
- **原生策略**先枚举根的直属项并创建目录摘要，按批读取目录。工作项携带扫描代次、父目录 ID 和路径身份，调度器维护唯一的在途登记。遇到宽目录时分批消化，队列满时由调度器负责暂停生产或保留有界续读状态，避免所有 worker 同时卡在提交子目录上。worker 仅执行枚举，父完成由聚合器依据「本目录已枚举、待处理子项为零、错误已汇总」推进。
- **优先策略**以已发现目录为单位调整尚未开始的工作，重复优先请求合并。先提升当前关注目录，再优先调度其新发现子项。按时间片或保留一部分普通队列配额处理全局任务。已发出的 I/O 继续完成，重复点击不会增加扫描次数。一个 worker 时可在可切分批次之间让出调度机会。
- **`du` 策略**可验证按已完成子树的输出行发布结果，首行可能很晚，且输出深度决定可保留哪些目录。校验命令退出码、解析完整性和错误后再封存。`du` 子进程不具备用户分支优先级。Gdu 当前 CLI 适配器只能作批量轨。上游库的运行期预览能力可以另做评估。
- **宿主落地**先在 Alpine 容器目标验证原生流式。宿主这条路径当前会落到外部命令。若需求重点是宿主 `/var` 或 `/var/lib/docker`，需要单独验证目标挂载命名空间中的 Go 扫描方案，例如由已有目标适配器启动同一二进制的扫描子命令，再以有界结构化流回传。验证实际根、挂载身份和发行版兼容后才能开放宿主优先调度。`du` 模式可先提供能力范围内的部分浏览。 [宿主执行](../plugins/disk-explorer/internal/target/host.go#L74) · [FastWalk 回退](../plugins/disk-explorer/internal/scanner/fastwalk.go#L42) · [GNU `du`](https://manpages.debian.org/trixie/coreutils/du.1.en.html)

### 可查询快照与两层状态机

`taskId` 管运行生命周期，`snapshotId` 标识一次扫描的数据，`revision` 标识对外已提交的版本。内部聚合器持有可变构建状态。每一批只更新脏目录的只读页和必要的上层摘要，版本发布后读者可稳定查询。避免每个事件复制全树，也避免持锁进行 JSON 编码或网络写入。请求固定一个版本视图，分页游标绑定 `snapshotId`、目录 ID、页版本、排序和筛选条件。页版本被淘汰时返回可重取的状态，从第一页重建，避免漏项或重复。

| 对象 | 状态与规则 |
| --- | --- |
| 任务 | `Queued → Scanning → Finalizing → Completed`。异常走 `Cancelled`、`Timeout` 或 `Failed`。锁内提交终态与最后可读版本，拒绝迟到的旧代数据。取消后可以短暂浏览此前发布的部分结果，标题标注终止原因。 |
| 目录 | 读取状态 `Discovered → Enumerating → Listed`，异常可标记 `Unreadable` 或 `Excluded`。另有统计状态 `Pending → Partial → Complete` 和保留状态「可查明细 / 仅摘要」。`Listed` 代表直属项枚举结束，统计状态还可能是 `Partial`。存在读失败、范围缺口或硬链接归属待结算时，保留相应标记。 |
| 快照 | 运行中发布不可变版本。完成后只对符合覆盖和统计要求的结果启用跨任务短 TTL。可读但不完整的终止结果仅挂到原任务。TTL 从完成时间计算，`startedAt`、`observedThrough` 和 `completedAt` 分别表示观测窗口与封存时间。 |

跨分支硬链接是提前确认大小的限制之一。任务应采用一致的身份和计数规则。若最终以确定顺序分配硬链接，迟发现的链接可能让枝干归属改变。使用「暂计」允许最终修订，聚合应将同批次的祖先、子项和排行一起发布。即使采用已分配字节，运行期数字也不应承诺一定单调或等于可释放空间。大小口径、排除边界以及独立扫描的处理沿用前一份调研。 [Linux 文件属性](https://man7.org/linux/man-pages/man2/stat.2.html) · [GNU `du` 的硬链接选项](https://manpages.debian.org/trixie/coreutils/du.1.en.html)

### HTTP 查询与 SSE 通知

保留 `POST /api/scans`、`/status`、`/tree`、`/progress` 和终止入口。新版客户端首版可增量接入以下契约。`GET` 只读快照，页面切换取消查询，用户点「优先扫描」才改变队列。

| 接口或事件 | 契约建议 |
| --- | --- |
| `GET /api/scans/{id}/directory` | 用 `nodeId` 或任务内路径定位。返回直属页、版本、统计状态、`observedBytes`、覆盖与游标。已知或待确认返回 `200` 和状态，只有在已枚举且保留了对应名称覆盖的父目录中确认不存在才用 `404`。快照生命周期结束可用 `410`。路径参数解析后仍受任务和权限约束。 |
| 目录页查询 | 当前页的过滤、排序和分页复用 `/directory`。现有 `/unranked` 可在目录统计稳定时改读同一页版本。对扫描范围之外的全局搜索延后实施。 |
| `POST /api/scans/{id}/focus` | 可选功能。对已授权且能识别的目录设置短时优先级，已扫描或在途时重复调用无附加遍历。运行期旧 `/probe` 不并发重扫同一范围。保留旧客户端契约的过渡期按能力开关选择路径。 |
| SSE `progress`、`revision`、`terminal` | 继续用一个连接推送进度、已提交版本号和目录变更提示。消息可合并，目录 API 是数据来源。事件 ID 可独立于快照版本。每次建立或重连时送当前已提交的版本和终态，客户端补拉当前目录。这样首版可省事件日志，也不依赖每批通知可靠送达。 |

客户端以 `taskId + snapshotId + navigationSequence` 验证响应，再按版本避免旧查询覆盖当前页。发现连接中断时合并一次轻量状态查询，恢复后停止轮询。慢订阅者只需要最新版本，扫描器不等待客户端。检验代理是否及时透传心跳和小事件，单连接写入超时应释放请求而不取消共享扫描。认证与目标授权沿用插件入口，服务端继续检查任务归属；目录数据、进度和 SSE 走相同授权边界。 [WHATWG SSE 规范](https://html.spec.whatwg.org/multipage/server-sent-events.html) · [Go `ResponseController`](https://pkg.go.dev/net/http#ResponseController)

## 业界方案与可用库

| 参考 | 已核对的能力与借鉴点 |
| --- | --- |
| Baobab | 后台线程将扫描结果送入队列，UI 周期消费，节点区分完成、读取错误及子项错误。可借鉴结果与进度分离、批量发布和错误传播。其桌面线程模型无法直接对照 Web 端的权限与断线行为。 [扫描器源码](https://github.com/GNOME/baobab/blob/main/src/baobab-scanner.vala) |
| QDirStat | 目录读取任务入队，目录和整树分别有完成信号，支持读写树缓存。可借鉴目录级完成、可重复浏览以及延后的最终处理。 [目录树源码](https://github.com/shundhammer/qdirstat/blob/master/src/DirTree.cpp) · [缓存说明](https://github.com/shundhammer/qdirstat#readme) |
| Gdu | Web 层有进度 SSE 和目录请求。源码中 `Session.Snapshot()` 可从支持的分析器获取运行中预览，但所查 Web 目录处理器按 `Session.Root()` 查找，初扫的 `Root()` 由结算阶段发布。直接接入 CLI 或 Web UI 不能据此承诺首次扫描中任意下钻。Go 公共 API `pkg/analyze`、`pkg/fs` 值得做样机，先核对版本。上游当前主分支文档要求 Go 1.26 或更新，本插件声明 `go 1.22`。 [会话源码](https://github.com/dundee/gdu/blob/main/internal/session/session.go) · [目录查询](https://github.com/dundee/gdu/blob/main/internal/webui/tree.go) · [开发要求](https://github.com/dundee/gdu/blob/main/CONTRIBUTING.md) |
| Ncdu | 有进度更新、树导航、局部重扫和结果导入导出。并行 JSON 与二进制导出有不同内存成本。适合作为快照复用和扫描基准。 [Ncdu 手册](https://dev.yorhel.nl/ncdu/man) |
| Duc | 预先索引累计空间，浏览阶段独立于扫描。适合确有跨会话查询需求时作持久化参考。 [Duc 官方站](https://duc.zevv.nl/) |
| Go 标准库 | `os.File.ReadDir(n)` 可批读，`context`、有界 channel、`sync`、`net/http` 可支撑首版。优先级需要动态调整时可用 `container/heap`。 [ReadDir](https://pkg.go.dev/os#File.ReadDir) · [heap](https://pkg.go.dev/container/heap) · [net/http](https://pkg.go.dev/net/http) |
| `charlievieth/fastwalk`、`x/sync/errgroup` | 前者可作并行遍历候选，核对其回调是否支持按目录批次聚合以及是否必须由库掌握队列，任务优先级仍需额外设计。后者能管理 worker 错误和取消，工作项去重及公平调度仍由插件实现。 [fastwalk](https://pkg.go.dev/github.com/charlievieth/fastwalk) · [errgroup](https://pkg.go.dev/golang.org/x/sync/errgroup) |
| bbolt | 若目录索引最终需要落盘，可评估它的事务读写。需先测单写者吞吐、读事务寿命、过期清理和硬盘占用。 [bbolt](https://pkg.go.dev/go.etcd.io/bbolt) |

仓库内可直接延续 `TaskManager`、`Task.Subscribe`、扫描策略、代理、Webview `EventSource`、排行/矩形图以及现有 Go 测试夹具。主系统的有界 `PluginEventBus` 可参考背压思路，`DiskStatusCacheService` 可参考挂载健康和超时处理。两者都在 .NET 主进程中，目录读模型和连接生命周期仍由 Go 插件拥有。插件 `go.mod` 当前无第三方依赖，`mcp-bridge` 的 `x/sync` 依赖在单独模块，首版可以用标准库完成。 [事件总线](../src/LinuxWebTool.Infrastructure/Features/Plugins/Supervisor/PluginEventBus.cs) · [磁盘状态采集](../src/LinuxWebTool.Infrastructure/Features/SystemInfo/Platform/DiskStatusCacheService.cs) · [插件模块](../plugins/disk-explorer/go.mod) · [MCP Bridge 模块](../plugins/mcp-bridge/go.mod)

## 性能边界与验收顺序

1. **先验证可浏览。** 用可暂停的测试扫描器产出根与 `/var`，故意阻塞另一分支，检查全局仍为 `Scanning` 时能浏览、返回、过滤和读最新版本。查明未发现、已确认空、不可读、跨挂载跳过、仅保留摘要和确认不存在等状态。证明跳转和 GET 未创建新扫描。首版可在每 200–500 ms 合并发布一次，首批目录页、完成与异常可立即通知。该窗口是起测值。
2. **验证长任务与一致性。** 测试断线、慢读、通知丢失、重连、取消与终态竞态，检查最新页可恢复且后台不被慢客户端卡住。对照最终树结果和一次独立参考扫描，覆盖硬链接、稀疏文件、扫描中变更和挂载异常。确保运行期的未完成结果无法进入完成缓存。覆盖保留与统计完成应分别断言。
3. **测量整个链路。** Dev Webview 从 `/` 跳到 `/var` 再到 `/var/lib`，记录 P50/P95 的首个可点击目录、首个有数据的目录页、焦点分支稳定时间和全量完成时间。对比批处理、新发布和加优先调度，保持相同扫描范围与大小口径。记录访问次数、峰值 RSS、分配量、队列深度、事件与查询字节、取消释放时间。已发布的轻量目录页可先以查询 P95 ≤ 300 ms 为候选。目录数据尚未发布时的等待单独计量。兼容层按容器与宿主分开验收。
4. **按预算扩张覆盖。** 优先保留目录摘要，限制文件明细、并发任务、在途目录、响应页、订阅者和旧版本。超大树降级为摘要并显式声明覆盖缺口，禁止悄悄显示全量搜索已完成。优先调度通过「一个受关注分支推进，普通分支持续进展，任务不重复读同一已调度分支」验收。最后接入完成快照短时缓存和显式刷新，待运行数据证明需求后再评估持久化。

调研阶段完成源码和上游资料核对，Windows 下插件现有测试通过。首版实现和验证见下方记录。

## 首版开发验收记录

2026-11-20 在开发宿主上的隔离 Ubuntu 24.04 容器运行当前 Linux 插件，由 Playwright 驱动 Edge 打开实际 Webview 页面。共享开发实例 `5271` 当时未运行，本次使用本地转发验证插件 HTTP 和 SSE。容器限制 0.75 CPU 和 256 MiB，根目录内另建 91,200 个空文件作为元数据负载。选择容器目标、FastWalk 自动策略、显示深度 3、单文件系统。以下为一次成功样本，浏览器耗时自执行分析点击前计起。

| 观测点 | 实测 |
| --- | ---: |
| 根目录首批下钻按钮出现，`/var` 可点击 | 171 ms |
| 进入 `/var` 后，`/var/lib` 可点击 | 386 ms |
| `/var/lib` 页面有目录数据 | 450 ms |
| 插件完成全量扫描 | 884 ms |
| 浏览器收到完成状态 | 1,283 ms |
| 立即重复分析，返回同一快照的缓存响应 | 30 ms |

下钻和 `dpkg` 名称过滤的目录响应均来自全局状态 `Scanning` 下的同一快照。完成后页面仍在 `/var/lib`。浏览器在此流程中只发起一次扫描 POST，未发 `/probe`，插件日志对该任务只记录一次 `scan started`。普通重复分析命中 30 秒缓存。随后单独点击「重新扫描」得到新快照与一次新扫描。820 像素宽度下查询控件未溢出，浏览器未报未捕获异常。Windows 上插件 Go 测试及 Webview JavaScript 语法检查通过。

首版覆盖容器 FastWalk 的分批目录发布，宿主、`du` 和当前 Gdu CLI 路径沿用批处理并在结束后提供目录数据。优先分支调度与共享 `5271` 代理链路需另行验收。计时仅用于本次夹具与环境，生产目录规模、挂载类型和真实系统负载会改变结果。

## `.70` 正式 Webview 实测

2026-11-20 使用 Edge 与 Playwright 登录 `10.126.1.70:5270`，在该实例的新版 Webview 中选择容器目标，从 `/` 发起一次 FastWalk 扫描。浏览器等待下钻按钮进入页面后立即触发 Webview 的点击处理，以测量页面最早何时可操作。采样经过正式平台的 HTTP 与 SSE 路由，使用现有容器目录。以下为一次样本，浏览器时间从点击「启动极速分析」起算，后端耗时由任务进度报告。

| 观测点 | 实测 |
| --- | ---: |
| 首个目录可点击，本次为 `/var` | 123 ms |
| `/var/lib` 可点击 | 133 ms |
| `/var/lib` 显示直属条目 | 141 ms |
| 后端全量扫描完成 | 177 ms |
| Webview 收到完成状态 | 184 ms |

`/`、`/var` 和 `/var/lib` 的目录查询均返回全局状态 `Scanning`，同属快照 `scan_b7127be3`。`/var/lib` 已返回 2 个直属条目，整树完成后页面仍停留在 `/var/lib`。浏览器只发出一次扫描 POST，未调用 `/probe`。插件日志包含同一任务的一条 `scan started`。页面没有未捕获的 JavaScript 异常。此次查询验证覆盖直属目录接口，按名称筛选的防抖请求没有计入扫描中样本。
