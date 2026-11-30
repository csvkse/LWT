# 磁盘空间透视镜扫描性能与短时缓存调研

调研日期 2026-11-20。范围包括 Webview 首次分析、重复分析和目录下钻，以及 Go 插件、目标命名空间与主系统的可复用能力。截图用于定位交互场景。它显示 `/var` 正在探测，约占树根统计值的 94%，但无法据此判断实际耗时、文件数量、设备类型或运行时选用的引擎。

## 结论与建议顺序

**短时缓存可行。优先让下钻复用同一次扫描已经算出的目录分布，再为跨任务、重复探测增加有上限的短时缓存和同键并发合并。** 这两项都能减少重复目录遍历。首次冷扫描仍需要读取后代文件的元数据，宜单独处理引擎选择、I/O 并发、挂载边界和进度反馈。

现有[下钻交互方案](disk-explorer-interaction-optimization-and-incremental-drilldown-feasibility-study.md)中讨论的行内探测、局部结果合并和微小项明细已进入源码。本次调研以当前实现为准。该方案给出的 15–80 ms 缺少目标机基准。显示深度为 1 时，精确统计一个子目录仍需要访问它的后代，不能用直接子项数或截图中的 GB 数推算扫描耗时。

## 当前链路与证据

| 环节 | 当前行为 | 对速度或结果的影响 |
| --- | --- | --- |
| 首次分析 | Webview 向 `/plugins/disk-explorer/api/scans` 发 POST，代理将请求送入 Go 插件。`StartScan` 为每次请求创建独立任务，180 秒扫描预算。前端订阅 SSE，同时每 400 ms 请求 `/status`。 | 等价请求会启动新扫描。`/status` 返回任务快照，完成时可携带整棵树，前端还会取 `/tree`。轮询重叠及重复传输需要测量。 [Webview](../plugins/disk-explorer/ui/app.js#L212) · [代理](../src/LinuxWebTool.WebHost/Composition/PipelineExtensions.cs#L98) · [任务](../plugins/disk-explorer/internal/fsm/manager.go#L66) · [状态与树接口](../plugins/disk-explorer/internal/server/server.go#L203) |
| 下钻 | `drillIntoPath` 遇到非空 `children` 直接导航。其他目录向 `/probe` 发同步 POST，传入 `depth: 1` 和当前复选框值。后端重新选引擎、执行探测，再剪枝并把结果合入任务树。 | 已知空目录会被当成未加载。重复探测无法直接命中服务端已有子树。切换选项可能让探测和父扫描使用不同的统计范围。同步探测仅使用请求上下文，插件没有独立的探测截止时间或任务级进度。 [Webview](../plugins/disk-explorer/ui/app.js#L623) · [探测接口](../plugins/disk-explorer/internal/server/server.go#L236) · [探测调度](../plugins/disk-explorer/internal/fsm/manager.go#L236) |
| `auto` 与外部命令 | 容器目标默认 FastWalk，宿主目标检查 Gdu，再回退 `du`。当前 Gdu 探测直接走 `du`。Gdu 可用性用插件进程的 `PATH` 检查，命令通过目标策略包装执行。 | 首扫和下钻可能采用不同引擎。当前 `engineUsed` 来自选中的策略，无法反映内部回退。目标命名空间中的工具、参数支持和实际退出结果都应记录。 [引擎选择](../plugins/disk-explorer/internal/fsm/manager.go#L155) · [Gdu 适配器](../plugins/disk-explorer/internal/scanner/gdu_adapter.go#L28) · [宿主策略](../plugins/disk-explorer/internal/target/host.go#L48) |
| FastWalk | 首扫的信号量只包住 `os.ReadDir`，遍历到显示深度后仍用 `WalkDir` 统计后代。探测为每个直接子目录启动 goroutine 并递归，没使用首扫信号量，也没使用请求的 `Depth`、`OneFileSystem`。首扫同样未执行设备边界检查。 | 并发宽度随树结构变化。深层顺序遍历和大量 `Info` 可能主导耗时。FastWalk 的 `-x` 勾选目前无法兑现。被忽略的遍历错误可能使部分结果表现为成功。 [首扫](../plugins/disk-explorer/internal/scanner/fastwalk.go#L102) · [探测](../plugins/disk-explorer/internal/scanner/fastwalk.go#L299) |
| GNU/BusyBox `du` | 当前命令使用 `--max-depth`、`--exclude`、`-k` 与可选的 `-x`。输出按换行和制表符解析，未启用 `-a`，未检查 `Wait` 与扫描器错误。 | 宿主扫描默认只返回目录占用，直属普通文件可计入总量但不单列。长参数需按目标工具探测支持情况。运行错误、提前退出及带换行或首尾空白的文件名会影响结果可靠性。 [首扫解析](../plugins/disk-explorer/internal/scanner/posixdu_adapter.go#L49) · [探测解析](../plugins/disk-explorer/internal/scanner/posixdu_adapter.go#L243) |
| 树与任务留存 | `PruneTree` 将小项放入可序列化的 `UnrankedItems`。`graftNode` 就地修改任务树，只沿 `Children` 查找，`Snapshot()` 返回结果指针。任务表未看到 TTL、容量淘汰或实际使用 `ListRecentTasks` 的 `limit`。 | 分页抽屉仍可能在首次载入时传输大量明细。聚合组中的目录可能无法写回服务端树。并行读取、修改或编码共享树存在竞态风险。直接换子节点大小会使父级总量、占比和顺序失配，零字节还会因条件判断保留旧值。 [树裁剪及合入](../plugins/disk-explorer/internal/fsm/manager.go#L177) · [任务快照](../plugins/disk-explorer/internal/fsm/task.go#L142) · [历史列表](../plugins/disk-explorer/internal/fsm/manager.go#L443) |

## 可选方案与取舍

| 方案 | 主要收益 | 代价与适用条件 |
| --- | --- | --- |
| A. 单次扫描保留目录快照 | 同一结果中的目录点击优先读快照。一份更深、覆盖完整的快照可以服务更浅的视图。冷扫时最多多保留目录摘要，避免为了每次下钻重复访问磁盘。 | 需要明确覆盖状态和节点预算。目录摘要与文件明细分别控制容量。优先实施，尤其适合根路径扫描后立即查看 `/var`。 |
| B. 短 TTL 加并发合并 | 重开 Webview、刷新页面、短时间内同路径重复分析和多个请求同时探测都能受益。刷新前可保留上一版结果。 | 需要管理配置、命名空间、授权范围、结果代次和过期。与 A 一起落地，初版可用标准库。 |
| C. 有界原生遍历或替换适配器 | 改善首次冷扫和确实未覆盖的分支。可按设备类型调整并发，返回可验证的部分状态。 | 需要 Linux 端实测。SSD 并发收益不能套到 HDD、挂载卷或 OverlayFS。先用 `du` 校准口径，再比较 Go 实现与指定版本 Gdu。 |
| D. 定期持久化目录索引 | 巨量目录、跨重启复用和趋势分析可近似即时查询。 | 需要磁盘预算、索引重建和一致性管理。只有基准显示缓存命中低且相同大目录有持续复查需求时，才评估这一方案。 |

## 推荐设计

### 统计与视图分离

继续使用 `IExecutionTargetStrategy` 隔离容器与宿主执行环境，并让 FastWalk、`du` 和 Gdu 通过 `IScanEngineStrategy` 输出统一结构。适配器管路径映射、参数及输出兼容，选择策略管目标能力、配置、预算与实际回退。记录请求引擎、实际引擎及回退原因。明确指定某个引擎时，能力不符应给可读反馈，避免用户以为仍在用原引擎。 [目标接口](../plugins/disk-explorer/internal/target/strategy.go) · [扫描接口](../plugins/disk-explorer/internal/scanner/engine.go)

一次扫描生成不可变快照。对每个目录记录 `unloaded`、`complete`、`partial` 或 `excluded`，并明确 `complete` 且零子项代表已确认空目录。快照索引用节点标识或规范化路径覆盖排行项和聚合项。首次扫描可在候选内存预算内多保留一级**目录摘要**，验证 `/ → /var → /var/lib` 是否减少重扫。用 `/tree` 返回当前所需的有界树，用现有 `/unranked` 分页读取明细。文件级明细按需、按页返回，超出预算时明确标记未覆盖。展示层的排序、剪枝、比例和单位由同一代快照生成。

先约定统计口径。磁盘占用建议默认用已分配空间，表观大小另行标识。FastWalk 当前用文件长度，`du -k` 按分配空间和 KiB 取整，Gdu 初扫参数含表观大小选项。Linux 实现若对齐 `du`，应验证 `st_blocks × 512`、目录自身占用、`(st_dev, st_ino)` 硬链接去重、稀疏文件和符号链接策略。硬链接归属以扫描根及遍历口径为边界，不能将另一独立根的结果直接当作父快照的同一分支。CoW 共享块、快照、已删除但仍打开的文件会使目录统计、卷容量和可回收量出现差异。 [GNU `du` 手册](https://manpages.debian.org/trixie/coreutils/du.1.en.html) · [Gdu 选项及占用说明](https://github.com/dundee/gdu#readme)

### 缓存与任务生命周期

```mermaid
flowchart LR
    A[校验目标与请求范围] --> B{任务快照覆盖子树？}
    B -- 是 --> C[返回子树]
    B -- 否 --> D{有可用的等价短时快照？}
    D -- 是 --> C
    D -- 否 --> E{等价扫描已在执行？}
    E -- 是 --> F[订阅现有任务]
    E -- 否 --> G[进入有界扫描队列]
    G --> H[发布完整快照]
    F --> H
    H --> C
```

1. **先读任务快照。** 探测从当前任务继承根路径、挂载范围、大小口径和引擎配置。校验权限、路径边界及节点归属后，覆盖完整则直接返回。初扫兼容现有 `POST /api/scans`，缓存命中可返回新的已完成任务句柄并复用只读结果。页面直接取结果，无需等待 SSE。新层级或选项改变时只在扫描范围和语义兼容、且数据完整的情况下复用。
2. **按语义查短时结果。** 初版键包含授权作用域、目标及命名空间/挂载代次、规范化扫描根和子路径、`oneFileSystem`、保留深度、大小口径、排除规则、引擎与统计版本。缓存原始不可变快照时，剪枝阈值作为视图参数。快照过期按完成时间计算，读取不续期。候选参数为 30 秒 TTL，另外按快照成本估算设 32 MiB 缓存软预算和 64 个键上限，并给终态任务单独设 TTL 与配额。超大结果可为当前任务保留轻量摘要，避免历史长期引用大树导致缓存淘汰后内存仍不释放。软预算需用 RSS 或堆采样校准。
3. **合并正在执行的工作。** 同一等价键只运行一个扫描。共享工作由扫描自身的截止时间与订阅者生命周期驱动，单个请求取消只停止它的等待，最后一个订阅者离开才考虑取消。缓存查找、注册任务和结果发布要在同一协调器下保持原子语义。初始限制可从每个目标一个重扫描、全局两个重扫描起测，同一磁盘上的不同目标仍需评估竞争。
4. **刷新与发布。** API 可在响应中增加 `snapshotId`、`scannedAt`、覆盖状态与 `source`（`snapshot`、`cache`、`live`）。显式刷新绕过已完成缓存，仍可加入真正刷新中的同键任务。首版过期后手动触发刷新，旧结果留在页面并标明时间。缺页扫描返回独立的新分支视图，锚定原快照代次，旧请求和旧快照不能覆盖新导航。若需要替换父树中的统计量，应生成新代次并更新所有祖先总量、排行和占比。取消、超时、失败和覆盖不完整的结果不可当作完整缓存发布。

### 状态机与客户端交互

扩展现有任务状态机即可。建议统一成 `Queued → Detecting → Scanning → Aggregating → Completed`，终态另有 `Cancelled`、`Timeout`、`Failed`。状态和结果通过同一锁内的提交动作发布，终态不接受迟到的进度。给前端节点独立的加载状态，记录所属任务、快照代次和当前导航序号，并在页面切换时取消或丢弃旧响应。树排行和矩形图共用下钻入口及状态，空目录正常打开，失败可重试，过滤或跳过的挂载点有明确提示。

已覆盖和短时命中可继续通过同步探测返回。未覆盖的重扫描可复用现有任务和 SSE，兼容窗口内保留旧响应，升级后的 Webview 能接收 `202` 及子任务标识。探测截止时间从 30 秒候选值起做基准，预算到期返回明确状态。状态轮询只在 SSE 无有效进度时启动，合并在途请求，页面离开或任务切换时一并清理。`/status` 优先返回轻量状态，客户端以任务终态或回查确认完成。`du` 仅输出已完成的目录条目时展示真实阶段和活动信息，避免把输出行数当作文件数或把占用当进度百分比。

### 冷扫描与挂载边界

- FastWalk 候选实现使用有界工作队列，按批读取目录，限制元数据 I/O、打开文件数与排队项。只在产出排行时排序，避免为所有后代建立节点。分别测 1、4、8、16 个 worker。`ctx` 贯穿队列和聚合，系统调用已陷入不可中断 I/O 时，取消仍可能滞后，必须继续约束后台工作数量。
- `oneFileSystem` 要在实际扫描目标命名空间内生效。设备号可用于跨设备边界，同设备 bind mount、网络挂载和伪文件系统需要独立挂载策略。根扫和下钻使用同样的策略，记录已跳过和读失败的范围。先从目标命名空间的挂载信息做排除，避免先对异常挂载点做阻塞式路径探测。将 UI 的「单一物理文件系统」改为与真实策略匹配的描述。 [Linux mountinfo](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html)
- `du` 按目标能力选择 GNU 或 BusyBox 参数，验证目录与文件输出范围、分隔符和路径原样保留。GNU 可用 NUL 分隔，若加 `-a` 同时评估响应体和解析成本。区分命令失败、超时、空目录和部分结果。Gdu 在目标环境校验 `--help`、版本和结构化输出契约。上游文档以 `-o` 导出，字段包含 `asize`、`dsize`、`items`，当前适配器使用 `-j` 并按 `size`、`item_count` 等字段读取，属于须用固定版本夹具验证的兼容风险。 [BusyBox 手册](https://busybox.net/downloads/BusyBox.html#du) · [GNU `du` 手册](https://manpages.debian.org/trixie/coreutils/du.1.en.html) · [Gdu 导出模式](https://github.com/dundee/gdu#export-mode)

## 业界方案与库

| 工具或库 | 已核对的设计 | 对本项目的用途 |
| --- | --- | --- |
| GNU `du` / BusyBox `du` | 递归聚合，深度限定输出，支持同文件系统。GNU 支持排除规则及 NUL 分隔，BusyBox 的参数集与构建相关。 | 作为兼容轨和占用口径基线。 [GNU `du`](https://manpages.debian.org/trixie/coreutils/du.1.en.html) · [BusyBox](https://busybox.net/downloads/BusyBox.html#du) |
| Ncdu | 扫描结果可交互浏览，可导入和导出，可重扫当前目录。官方文档说明并行 JSON 导出会先在内存建树，二进制导出采用不同路径。 | 借鉴快照浏览与局部刷新。作为基准对照，避免依据交互延迟推算首扫速度。 [Ncdu 手册](https://dev.yorhel.nl/ncdu/man) |
| Gdu | Go 并行扫描，官方提供顺序模式、JSON 导入导出、数据库读取和 Web UI。项目说明 SSD 和 HDD 上的并行收益不同。 | 现有 CLI 适配器优先做兼容验证。上游 Go `pkg/analyze`、`pkg/fs` 可作为原型候选，评估固定版本 Go 要求、传递依赖和取消能力后再决定接入。 [Gdu 仓库](https://github.com/dundee/gdu) · [代码结构](https://github.com/dundee/gdu/blob/master/CONTRIBUTING.md) |
| QDirStat / Duc | QDirStat 可复用已生成的扫描缓存。Duc 预先构建累计大小数据库，后续查询独立于索引扫描。 | 作为快照复用及持久化阶段的参考。用带时间的只读快照保持交互响应。 [QDirStat](https://github.com/shundhammer/qdirstat) · [Duc](https://duc.zevv.nl/) |
| Baobab / dua | Baobab 将目录及设备扫描结果图形化。dua 提供并行扫描及交互浏览。 | 参考扫描后浏览及进度反馈，dua 可作为 Linux 基准的额外对照。 [Baobab](https://github.com/GNOME/baobab) · [dua](https://github.com/Byron/dua-cli) |
| `charlievieth/fastwalk` | Go 目录遍历库，可控制 worker 和遍历深度。 | 可缩小遍历实现范围。项目仍需负责占用聚合、挂载边界、硬链接与取消。完整目录大小不能套用库的遍历深度截止。 [fastwalk API](https://pkg.go.dev/github.com/charlievieth/fastwalk) |
| `golang.org/x/sync/singleflight` | 抑制同键重复调用。 | 可用于同键合并。任务入队、引用计数、缓存与取消仍由协调器管理。首版已有任务管理器时优先在一个地方管理生命周期。 [singleflight API](https://pkg.go.dev/golang.org/x/sync/singleflight) |
| `jellydator/ttlcache` / Ristretto | 前者提供过期及容量相关能力，后者提供按成本约束的缓存与准入策略。 | 标准库方案满足小规模初版。后续需要库时优先验证固定 TTL、同步发布、按成本淘汰与 `go 1.22` 模块兼容性。 [ttlcache](https://github.com/jellydator/ttlcache) · [Ristretto](https://github.com/dgraph-io/ristretto) |
| fsnotify | Go 文件变更通知，目录监控涉及递归注册，文件系统支持受平台限制。 | 可作为将来受控目录的过期提示。根树不采用全量监控，深层变动也不能依赖根目录 mtime 可靠发现。 [fsnotify](https://github.com/fsnotify/fsnotify) |

## 本仓库可复用能力

| 设施 | 复用判断 |
| --- | --- |
| 插件扫描与执行接口、`TaskManager`、SSE、`/tree`、`/unranked` | 直接扩展。保持插件平台代理与 Webview 路由。插件自己的 `go.mod` 没有第三方依赖，仓库中 `mcp-bridge` 间接引用的 `x/sync` 属于另一 Go 模块。 [插件模块](../plugins/disk-explorer/go.mod) · [MCP Bridge 模块](../plugins/mcp-bridge/go.mod) · [接口](../plugins/disk-explorer/internal/server/server.go#L203) |
| `DiskStatusCacheService`、`LinuxMountInfoParser`、`MountStateMachineService` | 可借鉴目标挂载解析、30 秒容量快照、超时和异常挂载冷却。它们运行在主系统 .NET 进程，缓存的是卷容量与健康信息。目录树仍在 Go 插件内生成，只有需要展示卷信息时才考虑通过明确接口查询。 [磁盘状态采集](../src/LinuxWebTool.Infrastructure/Features/SystemInfo/Platform/DiskStatusCacheService.cs) · [挂载解析](../src/LinuxWebTool.Infrastructure/Features/Mount/Adapters/LinuxMountInfoParser.cs) · [挂载状态机](../src/LinuxWebTool.Infrastructure/Features/Mount/Adapters/MountStateMachineService.cs) |
| `DockerEngineAdapter.GetDiskUsageAsync` | 可复用现有 Docker 分类摘要辅助解释 `/var/lib/docker`，涵盖镜像、容器、卷、构建缓存和可回收量。它经 Docker `/system/df` 或 CLI 获取，不能代入普通路径树的累计值。 [仓库适配器](../src/LinuxWebTool.Infrastructure/Features/Services/Adapters/Docker/DockerEngineAdapter.DiskAndPrune.cs#L10) · [Docker 手册](https://docs.docker.com/reference/cli/docker/system/df/) |
| 镜像与部署 | 当前宿主策略使用 `nsenter`，镜像显式安装 `util-linux-misc`，未看到显式安装 Gdu 或 GNU coreutils。宿主实际版本和 Gdu 有无需要运行时验证。后续实现经开发实例使用插件热更即可验证。 [生产镜像](../Dockerfile#L29) · [开发镜像](../Dockerfile.dev#L20) · [插件热更](../scripts/deploy-remote.ps1#L350) |

## 实施与验收

1. **先取得基线并修正结果语义。** 在开发 Linux 目标记录实际引擎和版本、目标文件系统、队列、扫描、聚合、编码、传输、前端渲染耗时及取消原因。用请求标识串联时间，各类指标避免使用原始路径作为标签。先区分超时、不可达挂载、部分结果、空目录和完整结果。对照一次同边界的 `du`，验证 root 与 probe 口径一致。
2. **先交付快照导航与短 TTL。** 用可注入的扫描器和时钟验证命中、到期、驱逐、显式刷新、跨任务隔离、同键合并和取消。若快照已包含 `/var` 子树，下钻应产生零次真实扫描。20 个等价并发请求只执行一次实际扫描。两次扫描配置不同必须独立。缓存命中候选目标为 Webview 端到端 P95 ≤ 300 ms，同页面已覆盖目录点开 P95 ≤ 150 ms，指标随后按基准确认。
3. **再优化冷扫。** 使用同一份只读 Linux 夹具对照当前实现、GNU/BusyBox 适配、修正后的 FastWalk、固定版本 Gdu 和 Ncdu。分别测文件系统缓存冷、元数据已热但应用缓存空、应用快照命中三种场景。覆盖宽树、深树、空目录、不可读项、硬链接、稀疏文件、带换行或空白的路径、不同设备挂载及同设备 bind mount。在隔离环境测冷态，避免影响共享机器的文件系统缓存。报告 P50/P95、访问节点数、CPU、峰值 RSS、响应字节数、实际扫描数、首个可见结果与取消后的任务释放时间。只有语义对齐才对比耗时。
4. **开发 Webview 验收。** 验证 `/ → /var → /var/lib`、返回再次打开、重开页面、强制刷新、同时点两行、空目录、聚合项下钻、选项切换与任务取消。核对排行、矩形图、面包屑一致，并检查窄屏、请求数量、响应大小和控制台错误。后端并发测试覆盖共享快照读取与发布、SSE 重连和迟到响应。按实测决定是否需要持久化索引。

本次验证在 Windows 运行 `go test -count=1 ./...`，插件现有测试通过。竞态检测命令因本机 Go 未启用 cgo 而未运行成功。此次为源码和上游资料调研，Linux 宿主链路、服务器负载、Webview 实机延迟和并发竞态仍待验证。文档内所有 TTL、预算、并发配额和延迟数值均为候选参数或验收目标。
