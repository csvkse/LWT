# 远程编译审计记录与固化快速编译测试任务可行性与架构方案

> 文档类型：可行性调研与架构方案（仅方案设计，不涉及业务代码修改）
> 调研基线：`main` 分支 `b6e867b`（工作区干净）
> 适用范围：`scripts/build-remote-first.mjs`、`plugins/remote-build`、REMOTE-BUILD-FIRST 门禁链路及 `scripts/accept-remote-build-e2e.mjs` 验收链路

---

## 0. 结论摘要（Executive Summary）

| 结论项 | 判断 | 依据摘要 |
| :--- | :--- | :--- |
| 远程编译审计记录可行性 | **高，可增量落地** | `remote-build` 插件已持久化 `BuildJob`（含分阶段耗时、退出码、产物 SHA256、环境指纹、工具链探测），并已有 NDJSON 事件日志、日志脱敏与 ANSI 清洗；缺口主要在“本地入口层审计记录”“构建期资源采样”“统一审计 Schema 与保留策略”。 |
| 固化快速编译测试任务可行性 | **高，可复用现有 E2E/Probe 机制** | `ProbeHost` 已实时探测 `git/go/dotnet/node/npm/python3/cargo/gcc/cmake/docker` 版本、CPU/内存/磁盘与 Docker daemon 状态；`accept-remote-build-e2e.mjs` 已提供“临时 Host/Project + direct_tar + 清理”的完整模式，可裁剪为轻量快速编译任务。 |
| 推荐总体路线 | **双轨互补，P0 最小闭环** | ① 插件侧原生“作业级审计”（`audits/<jobId>.json` + 可选 `resources.ndjson`）；② 本地入口/验收侧“运行级审计”（`artifacts/remote-build-audits/<runId>/audit.json`，已被 `.gitignore` 忽略）；③ 快速编译测试任务作为独立脚本 + 专用隔离项目，不污染业务项目 `src/`、`cache/` 与仓库工作区。 |
| 是否需要引入 SQLite WAL / gopsutil / OpenTelemetry | **P0/P1 均不需要；P2 视规模再评估** | 每作业独立目录 + 单写者 JSON/NDJSON 已足以满足并发安全；资源指标优先由远端 POSIX 脚本读取 `/proc`、`/sys/fs/cgroup` 与 `df`；OTel/Prometheus 仅在需要跨节点长期指标平台时引入。 |

---

## 1. 现有基础设施盘点与复用评估

> 以下均为对仓库真实文件的阅读结论，引用格式为 `路径:行号`。

### 1.1 本地入口层：`scripts/build-remote-first.mjs`

**已具备能力（可直接复用）**

1. **多节点配置与优先级排序**：读取 `scripts/remote-build-nodes.json`，按 `priority` 升序、支持 `--priority` / `LWT_REMOTE_BUILD_PRIORITY` 覆写（`scripts/build-remote-first.mjs:67-86`, `:461-475`）。当前启用节点为 `pfd71`（priority=10），`pfd77`/`pfd70`/`dev70` 默认 `enabled: false`（`scripts/remote-build-nodes.json:5-54`）。
2. **标签过滤与实时能力强校验**：`filterNodesByRequiredTags`、`verifyProbeMatchesTags` 可校验 `linux/amd64/arm64/glibc/musl/docker/android` 等标签，防止陈旧配置误派发（`scripts/build-remote-first.mjs:41-65`）。
3. **健康探测与自动拉起**：`probeNode` 先查 `/plugins/remote-build/health`，503 时区分“宿主不可达 / 插件未运行 / 插件不可用”，显式 `--auto-start` 时经 `/api/Auth/Login` + `/api/Plugins/remote-build/Start` 拉起（`scripts/build-remote-first.mjs:386-457`）。
4. **Fail-Closed 门禁**：所有节点不可用时返回退出码 `3` 并阻断静默本地回退，需 `--allow-local --local-reason` 才允许回退 `verify-fast.mjs`（`scripts/build-remote-first.mjs:28-31`, `:88-120`, `:512-516`）。
5. **被调用格式**：最终通过 `spawnSync` 调用 `plugins/remote-build/lwt-rb build ...`（`scripts/build-remote-first.mjs:524-533`）。

**缺失（审计与快速测试需要补齐）**

- 无任何持久化审计文件：无论 `--check-only` 还是正式构建，仅输出 stdout 文本（`--check-only` 输出 JSON，见 `scripts/build-remote-first.mjs:503-509`），未落盘 `runId/nodeId/timestamp` 关联记录。
- 无本地侧总耗时分段统计（节点探测耗时、lwt-rb 启动耗时、等待耗时、进程退出码未结构化保存）。
- 无构建后产物校验（SHA256 依赖插件返回，不在入口层复核）。
- 无审计开关、失败降级与保留策略。
- 快速编译测试无专用子命令（如 `--smoke`），需新脚本承载。

### 1.2 节点清单：`scripts/remote-build-nodes.json`

已有字段：`id`、`label`、`priority`、`enabled`、`agentEnvFile`、`hostId`、`projectId`、`mode`、`tags`、`notes`（`scripts/remote-build-nodes.json:6-53`）。

**可复用**：作为快速测试任务的节点矩阵来源；`hostId` 用于 `POST /api/hosts/{id}/probe` 与 `lwt-rb probe`；`agentEnvFile` 仅作路径引用，脚本只读取其中的 `LWT_URL`/`LWT_API_KEY` 字段，不落盘、不打印（参见 `scripts/build-remote-first.mjs:397-399`）。

**缺口**：无常驻“快速编译测试项目 ID”字段。若直接复用 `projectId`（如 `webtool-for-linux`），快速测试会覆盖该项目的远端 `src/`（`direct_tar` 原子替换语义见 `plugins/remote-build/README.md:10`），因此需新增独立快速测试项目/临时项目策略（见第 4 节）。

### 1.3 插件数据模型：`plugins/remote-build/internal/model/types.go`

**可直接复用的审计字段（`BuildJob`，`:214-272`）**

| 维度 | 已有字段 | 说明 |
| :--- | :--- | :--- |
| 关联标识 | `ID`、`ProjectID`、`HostID`、`Backend`、`TriggeredBy`、`IdempotencyKey` | `:215-237`, `:264` |
| 版本/源码指纹 | `GitCommit`、`GitBranch`、`GitDirty`、`SourceDigest`、`SourceTreeHash`、`SourceFiles`、`SourceBytes` | `:238-244` |
| 分段耗时 | `SyncElapsedMs`、`BuildElapsedMs`、`TestElapsedMs`、`TotalElapsedMs`、`DurationByPhase map[string]int64` | `:246-250` |
| 准确性 | `State`、`ExitCode *int`、`ErrorClass`、`ErrorSummary`、`RootCauseLines`、`WarningCount`、`ErrorCount` | `:221-232`, `:251-252` |
| 环境指纹 | `ToolchainInfo`、`HostID/Backend` | `:253` |
| 产物校验 | `Artifacts []ArtifactEntry`，其中 `ArtifactEntry` 含 `Size`、`SHA256` | `:171-179`, `:255` |
| 时间 | `CreatedAt`、`StartedAt`、`FinishedAt` | `:269-271` |
| 后续执行审计 | `ExecHistory []ArtifactExecRecord`（含命令、退出码、耗时、输出尾部） | `:237`, `:291-303` |

**已有探测模型（`HostProbeResult`，`:418-447`）**

- 系统与架构：`OS`、`OsID`、`Arch`、`Libc`、`AndroidSDK`
- 静态资源：`CPUCores`、`MemTotalMB`、`MemAvailMB`
- 磁盘：`DiskTotalMB`、`DiskFreeMB`、`DiskUsedPct`
- Docker：`DockerDaemonOK`、`DockerRootless`、`DockerBuildx`、`DockerBuildKitGC`、`DockerDiskSummary`
- 工具链：`Tools map[string]string`
- 指纹与耗时：`HostFingerprint`、`ElapsedMs`

**缺失资源指标**：无构建期 CPU 使用率峰值、内存峰值（RSS/PSS/cgroup peak）、磁盘 IO（读写字节/IOPS）、load average、磁盘使用前后差值；探测只提供“预检时刻快照”。

**已有基线统计（`BaselineStats`，`:465-477`）**：按项目记录最近 10 次成功耗时、中位数、连续失败次数，用于回归告警。可作为审计分析的聚合层，但字段粒度较粗。

### 1.4 持久化与并发模型：`plugins/remote-build/internal/store/store.go`

**已有机制**

- 目录布局：`stateDir`、`stateDir/jobs`、`stateDir/logs`、`stateDir/artifacts`，权限 `0700`（`store.go:34-45`）。
- 作业记录：每作业一个 `<sanitize(jobId)>.json`，`SaveJob` 持 `sync.RWMutex` 写内存 map 后调用 `saveJSON` 原子写（`tmp + rename`，权限 `0600`）（`store.go:307-312`, `:432-442`）。
- 事件日志：每作业一个 `logs/<jobId>.ndjson`，`AppendEvent` 持互斥锁以 `O_CREATE|O_APPEND|O_WRONLY` 追加整行 JSON（`store.go:314-329`）；读取时 `bufio.Scanner` 单行上限 1 MiB（`store.go:331-357`）。
- 主密钥：`.master.key` 0600，用于 Host 凭据 AES-256-GCM 加密（`store.go:47-49`, `:88-149`）。

**结论**：现有 `store` 已天然支持“每作业单文件 + 原子写”，审计记录完全可以按同一模式扩展，无需引入 SQLite；但需注意 `AppendEvent` 每次 `emit` 都同时写事件文件和 `SaveJob` 全量 JSON（`runner.go:124-134`），高频采样写入会放大磁盘 IO，因此资源采样应走独立、低频、可选的 `resources.ndjson`，而不是复用事件流。

### 1.5 执行链路与阶段计时：`plugins/remote-build/internal/runner/runner.go`

**已有可复用观测点**

- 作业执行前串行化：项目锁 `getProjectLock(host.ID + ":" + proj.ID)` 保证同主机同项目不并发；主机并发信号量 `getHostSem(host.ID, host.MaxConcurrentBuilds)`（`runner.go:763-773`）。
- 分阶段计时：`Preflight`（`:795-798`）、`Syncing`（`:1013-1015`）、`PreparingEnv`（`:1025-1035`）、`Building`/`Testing` 等写入 `DurationByPhase`（`:1069-1188` 轮询中更新；`wrapper/script.go:214-238` 定义 PreBuild/Testing 阶段）。
- 退出码与构建耗时：轮询读取远端 `exit.code`，记录 `ExitCode`、`BuildElapsedMs`（`runner.go:1162-1174`）；成功/失败汇总 `TotalElapsedMs`（`:1252-1258`, `:1327`）。
- 产物清单与 SHA256：远端 `CollectingArtifacts` 生成 `out/manifest.txt`，字段为 `name\trelPath\tsize\tsha256`（`wrapper/script.go:240-277`）；插件解析为 `ArtifactEntry`（`runner.go:1199-1216`）；当策略为 `isolated_dir` 下载时还会本地重算 SHA256 校验（`:1219-1244`）。
- 脱敏与清洗：`Manager.emit` 对所有日志事件调用 `Scrubber.Scrub`（`runner.go:124-134`）；`anomaly.SanitizeANSI` 清洗 OSC/CSI/C0（`anomaly/anomaly.go:14-42`）；`Scrubber` 支持注册密钥字面量 + Bearer/API Key/URL 凭据/PEM/环境变量模式脱敏（`anomaly.go:44-105`）；敏感环境变量在插件启动时自动注册（`runner.go:58-60` 注释及上下文）。
- 超时与取消：总超时/静默超时触发 `CancelScriptWithJobID` 并归类为 `exit 124`（`runner.go:1176-1186`）；取消会终止远端进程组并按 `lwt.rb.job` 标签清理内层 Docker 容器（`wrapper/script.go:402-458`）。
- 服务重启恢复：`reconcileInFlightJobs` 重载持久化日志并标记中断作业（`runner.go:1553-1597`）。

**缺失**

- `TestElapsedMs` 字段存在，但当前 wrapper 将 Testing 阶段嵌入同一 `build.log`，未见独立写入 `DurationByPhase[Testing]` 的逻辑（`wrapper/script.go:227-238` 只更新 phase，`runner.go:1122-1131` 仅更新阶段与进度，`BuildElapsedMs` 从 `buildStart` 到退出统一计算），需在审计中从时间戳/日志标记推算或后续补齐。
- 无资源采样器；无远端日志大小上限/轮转（`build.log` 持续追加，`PollScript` 仅每轮最多读取 128 KiB，见 `wrapper/script.go:460-483`）。
- 无独立审计落盘与 `runId` 概念（`jobId` 可充当远端关联键）。
- `AppendEvent`/`emit` 的 `SaveJob` 每次全量写 JSON，无节流。

### 1.6 远端 Wrapper 与目录隔离：`plugins/remote-build/internal/wrapper/script.go`

**已具备隔离布局**

- 远端目录：工作区 `<remoteBaseDir>/<projectId>/`；源码 `ws/src`、持久缓存 `ws/cache`、作业目录 `ws/jobs/<jobId>/{out,logs,status.json,exit.code,pgid,run.sh}`（`wrapper/script.go:185-193`, `:279-293`, `runner.go:382`, `:397-398`）。
- 环境变量导出：`LWT_JOB_ID`、`LWT_JOB_DIR`、`LWT_SRC_DIR`、`LWT_CACHE_DIR`、`LWT_OUT_DIR`、`LWT_ARTIFACT_DIR`、`LWT_DOCKER_IMAGE_ID_FILE`、`LWT_DOCKER_LABEL_ARGS`（`wrapper/script.go:323-331`；`README.md:13`）。
- 缓存预设隔离到 `ws/cache/<toolchain>`：`dotnet`、`go`、`node`、`python`、`rust`、`docker_buildkit`（`wrapper/script.go:33-73`）。
- 进程组与容器回收：`setsid` 启动、`pgid` 文件、`docker ps --filter label=lwt.rb.job=<id>` 清理（`wrapper/script.go:334-356`, `:378-389`）。
- GC：按 `keepLastN`/`maxAgeDays` 清理旧作业目录，保护 pinned 作业，清理 stale staging，并可选 `docker builder prune`（`wrapper/script.go:776-890`；`runner.go:275-334`）。
- 远端预检脚本已采集：OS/ARCH/OS_ID/LIBC/ANDROID_SDK/CPU/MEM/磁盘/工具版本/Docker daemon/buildx/GC 配置（`wrapper/script.go:85-180`）；`ProbeHost` 解析为 `HostProbeResult`（`runner.go:188-273`）。
- 工具链探测清单（真实读取）：`tar`、`gzip`、`zstd`、`rsync`、`git`、`go`、`dotnet`、`node`、`npm`、`python3`、`cargo`、`gcc`、`cmake`、`docker`、`setsid`（`wrapper/script.go:142-156`）。

**注意**：`src/` 按项目共享，`cache/` 也按项目共享；作业目录按 `jobId` 独立。快速测试若复用业务 `projectId` 会替换 `src/` 并可能与业务编译共用 `cache/`，故必须使用独立项目 ID 或独立 `remoteBaseDir`。

### 1.7 远端构建 E2E 验收脚本：`scripts/accept-remote-build-e2e.mjs`

**可直接借鉴的快速测试骨架**

- 零第三方依赖（仅 Node 内建模块），复用 `parseEnvFile`（`:21-26`）。
- 支持 `--dry-run` 离线校验参数与文件（`:90-93`）。
- 为临时测试创建随机后缀的 `remoteBase`、临时 Host（`maxConcurrentBuilds: 1`、`keepLastN: 2`、`maxAgeDays: 7`）与多个临时 Project（`direct_tar`/`git_patch`/`git_remote`）（`:88-89`, `:110-114`, `:188-210`）。
- 使用 `finally` 统一清理：删除临时 Projects/Hosts、SSH 删除 `remoteBase`、清理本地临时目录与 0600 临时私钥（`:278-289`）。
- 覆盖最小权限 API Key 正负例、MCP 13 工具、probe、非法模式、direct_tar 原子替换、pin/unpin、失败分类、GC 与 Docker 取消回收（`:140-276`）。

**局限（不能直接充当快速测试）**

- 依赖 `--env`（含 SSH 私钥）做远端裸仓库初始化与直接 SSH 清理（`:78-85`, `:178-181`, `:274-286`），而日常快速测试希望仅用 Agent API Key（`lwt-rb`）或免 SSH 操作，降低凭据暴露面。
- 会创建大量临时对象与运行多轮构建，耗时长，不适合作为“一键多节点快速回归”。
- 会执行 `rm -rf ${remoteBase}` 等写操作，且有 Docker 取消测试；不符合只读/轻量巡检定位。

### 1.8 其他相关基础设施

- **硬阻断 Hook**：`.claude/settings.json:2-13` 绑定 `node scripts/check-remote-build-guard.cjs --claude-hook`；`scripts/check-remote-build-guard.cjs:21-27` 拦截本地 `dotnet build/publish/pack/msbuild`、`go build/install`、`docker build/buildx build/compose build`，放行 `node .../build-remote-first.mjs`、`lwt-rb`、`ssh` 等在 `SAFE_SEGMENT_RE` 中的片段；`CI=true`/`GITHUB_ACTIONS=true`/`LWT_REMOTE_BUILD_WORKER=1` 或显式授权+原因放行（`:68-96`）。
- **verify-fast 门禁**：`scripts/verify-fast.mjs:58-63` 在真正执行本地 `dotnet build` 前也调用同一 `checkRemoteBuildGuard`；前端策略回归测试 `tests/frontend/remote-build-policy.test.mjs` 已覆盖 RBF-01~RBF-07 等规则。
- **插件清单**：`plugins/remote-build/plugin.json:1-182` 声明 `profile: Resident`、`runtime: native`、`CGO_ENABLED=0 go build`、监听 `127.0.0.1:{port}`（默认 18110）、`maxMemoryMb: 256`、`storage.enableKv=false`。审计存储应继续走插件 `stateDir` 文件系统，而非 KV。
- **Go 依赖**：`plugins/remote-build/go.mod:1-11` 为 Go `1.24.0`，仅直接依赖 `github.com/coder/websocket v1.8.13`、`github.com/moby/patternmatcher v0.6.0`、`golang.org/x/crypto v0.38.0`，间接依赖 `golang.org/x/sys v0.33.0`。无 SQLite、无 gopsutil、无 Prometheus/OTel。
- **仓库其他插件依赖线索**：`plugins/mcp-bridge/go.mod` 已出现 `github.com/prometheus/client_golang v1.23.2` 与 `go.opentelemetry.io/otel v1.43.0` 等间接依赖，说明仓库已有使用先例，但不属于 remote-build 当前依赖，不应默认引入。
- **声明式验收**：`scripts/acceptance-cases.json:1421-1529` 已有 `RB-01`~`RB-04`（健康/能力、控制台 API、plan 与鉴权负例、MCP 工具发现），可作为快速测试纳入验收清单的挂接点。
- **产物目录约定**：`.gitignore:21` 忽略 `artifacts/`，本地审计记录落盘到 `artifacts/...` 不需要改动 `.gitignore`。

### 1.9 复用/缺失总表

| 能力 | 现状 | 复用建议 | 缺失 |
| :--- | :--- | :--- | :--- |
| 事件日志（NDJSON） | 已有按 jobId 的 `logs/<jobId>.ndjson` | 保留为原始执行日志 | 无审计级压缩/截断/归档策略 |
| 作业持久化（JSON） | 已有 `jobs/<jobId>.json` 原子写 | 作为作业主记录 | 缺独立不可变审计快照 |
| 分阶段耗时 | 已有 `DurationByPhase`、`Sync/Build/TotalElapsedMs` | 直接映射审计字段 | Testing 独立计时不足；入口层耗时缺失 |
| 退出码/错误分类 | 已有 `ExitCode`、`ErrorClass`、`RootCauseLines` | 直接复用 | 无“产物存在性/校验结果”布尔汇总 |
| 产物 SHA256 | 已有 manifest + 可选下载重算 | 复用 | 默认 `remote_only` 不在本地复核；缺审计显式 `verified` 标志 |
| 环境指纹 | 已有 `HostFingerprint` + `ToolchainInfo` + Probe | 复用并扩为结构化 JSON | 无 OS 版本、内核、Docker/工具链完整快照落盘 |
| 日志脱敏 | 已有 `Scrubber` + `SanitizeANSI` | 审计日志统一过同一 scrubber | 无审计字段级脱敏规范/测试 |
| 资源占用 | 仅 Probe 时刻 CPU/内存/磁盘快照 | 预检快照入审计 | 无构建期 CPU/内存峰值、load、磁盘 IO 采样 |
| 主机并发控制 | 已有主机信号量 + 项目锁 | 快速测试需避开业务项目锁冲突 | 无“审计/快速测试专用并发预算”或优先级 |
| 日志截断 | `PollScript` 每轮限 128 KiB；本地全量事件文件无上限 | 审计只存摘要 + 引用 | 无 build.log 体积上限、轮转、归档 |
| 审计导出 | 无 | 文件系统 JSON/JSONL | P2 可选 Prometheus/OTel |
| 快速测试 | 仅 E2E 脚本与 `probe` | 复用 Probe + 临时 Project 模式 | 无轻量只读/编译验证固化成套任务 |

---

## 2. 并发与交叉影响分析（核心红线）

### 2.1 多节点并行与同节点并发的审计写入安全

**观察到的事实**

- 远端构建按主机信号量限流：`getHostSem(host.ID, host.MaxConcurrentBuilds)`；同主机同项目由 `getProjectLock(host.ID + ":" + proj.ID)` 严格串行（`runner.go:763-773`）。
- `Store` 内部用 `sync.RWMutex` 保护内存 map、`saveJSON` 原子 rename、事件文件 `O_APPEND`（`store.go:307-329`, `:432-442`）。
- 远端作业目录 `jobs/<jobId>/` 天然按作业隔离（`runner.go:397-398`）。

**方案对比**

| 方案 | 并发安全性 | 优点 | 风险 | 适用阶段 |
| :--- | :--- | :--- | :--- | :--- |
| **独立 per-run 目录（推荐）** | 最高：每个 `jobId`/`runId` 单写者，无跨进程竞争 | 易清理、易归档、易关联日志；失败互不影响；与远端 `jobs/<jobId>` 1:1 对应 | 需要聚合读取器扫描目录（量小可接受） | **P0**（插件 `stateDir/audits/<jobId>.json` + 本地 `artifacts/remote-build-audits/<runId>/`） |
| **JSONL append（单文件单写者）** | 高：仅同一作业/同一进程追加，单写者无锁 | 简单、崩溃容忍好（保留已写行）；适合资源采样流 | 多进程/多节点同时写同一文件需文件锁或每节点分文件；单行损坏影响解析（可跳过） | **P0/P1**（`resources.ndjson`、`events.ndjson`，每个 run 独立文件） |
| **共享单 JSONL append** | 中低：跨进程 `O_APPEND` 在小行下通常原子，但无法保证跨文件系统/大行原子性，且损坏后难恢复 | 单文件聚合方便 | 锁竞争、整行交错风险、清理困难 | **不推荐** |
| **SQLite WAL** | 高：事务 + WAL + 多读单写；适合复杂查询/索引 | 聚合查询强、原子性好 | 引入纯 Go SQLite 依赖（需保持 `CGO_ENABLED=0`）、增加状态迁移与备份治理、与现有 JSON 存储双写一致性 | **P2 可选**（仅当审计量/查询需求显著增长） |

**推荐写入协议（P0/P1）**

1. 每作业审计主记录不可变：作业终态时一次性原子写入 `audits/<jobId>.json`（`tmp + rename`，`0600`），内容包含完整摘要。
2. 资源采样与阶段事件使用独立追加文件 `audits/<jobId>.resources.ndjson`，仅由该作业的远端 wrapper（或插件轮询协程）单写者追加；每行自包含 `ts`、`seq`，解析时坏行跳过。
3. 本地入口层每次执行生成 `runId = <UTC时间戳>-<pid>-<随机>`, 写入本地独立目录 `artifacts/remote-build-audits/<runId>/audit.json` 与 `entry.ndjson`，绝不共享单个文件。
4. 任何聚合索引（如按节点/时间查询）都由读取端扫描生成或后续用 SQLite WAL 重建，不在热路径加锁。

### 2.2 快速测试与正式编译的资源争用与隔离

**观察到的事实**

- 主机并发上限来自 `HostConfig.MaxConcurrentBuilds`（`types.go:114`）；`executeJobWithPatch` 在开始阶段占用主机信号量（`runner.go:767-773`）。
- `src/`、`cache/` 按 `projectId` 复用（`runner.go:382`；`wrapper/script.go:185-193`）。
- `direct_tar` 会原子替换 `src/`，本地删除文件远端不残留（`README.md:10`；E2E 验证 `accept-remote-build-e2e.mjs:220-230`）。
- `GC` 会清理 `jobs/` 旧目录，保护 pinned 作业（`runner.go:292-305`；`wrapper/script.go:842-889`）。

**风险**

1. **源码互相覆盖**：快速测试若使用业务 `projectId`，`direct_tar` 会替换业务远端 `src/`，正在排队的业务构建会编译错误源码。
2. **缓存污染/锁争用**：若快速测试使用业务项目的 `cache/` 且运行 `dotnet`/`go build`，可能改变依赖缓存时间戳或与业务构建并发写同一缓存目录（当前仅同项目串行，若同项目则被项目锁串行，不会并发，但会长期阻塞业务构建）。
3. **主机资源争用**：不同项目可并发（受 `MaxConcurrentBuilds` 限制）。快速测试若做多语言编译会占用 CPU/内存/磁盘 IO，可能触发业务构建超时或 OOM。
4. **Docker/BuildKit 缓存与容器**：快速测试若运行 `docker build`，会写 BuildKit 缓存并可能被业务 GC 误清；若使用 `docker run` 忘记 `$LWT_DOCKER_LABEL_ARGS`，取消时会残留容器（`README.md:14`）。
5. **临时目录污染**：当前 wrapper 未显式隔离 `TMPDIR`；若工具默认写 `/tmp`，多任务并发可能互相覆盖或占满根分区（`plugins/remote-build/internal/anomaly/anomaly.go:126` 会识别 `no space left on device`）。
6. **仓库工作区污染（本地侧）**：快速测试若在仓库内生成 fixture、临时文件或 `obj/bin/node_modules`，会破坏工作区洁净度与打包排除规则。

**隔离设计要求（红线）**

- **项目隔离**：快速测试使用独立项目 ID（建议 `lwt-smoke-<nodeId>`，或每次运行创建临时项目并在 `finally` 删除，如 E2E 的 `qa-e2e-*` 模式 `accept-remote-build-e2e.mjs:110-114`、`:278-285`）。若长期固化项目，必须明确 `src/` 仅包含生成的最小 fixture，绝不映射业务仓库。
- **缓存隔离**：快速测试项目 `cachePreset` 固定为 `none`，且编译命令显式把临时目录/工具缓存指向 `$LWT_JOB_DIR/tmp`（例如 `TMPDIR=$LWT_JOB_DIR/tmp`、`DOTNET_CLI_HOME=$LWT_JOB_DIR/tmp/dotnet`、`GOCACHE=$LWT_JOB_DIR/tmp/go-build`、`GOMODCACHE` 不下载依赖），避免污染业务 `cache/` 与 `/tmp`；不运行 `docker build`（P0/P1），仅做 `docker version`/`docker info` 级探测。
- **并发预算**：
  - P0：快速测试默认串行执行（逐节点、节点内一次只跑一个 smoke），并在发起前检查该节点是否有运行中业务作业（可通过 `GET /api/builds?limit=...` 判断，若有则等待或提示 `--force`），避免抢占。
  - P1：为 smoke 项目单独配置低并发 Host 或新增“只读/低优先级任务”标记；不允许绕过 `MaxConcurrentBuilds`。更彻底方案是为快速测试配置独立 `remoteBaseDir`（如 `/var/lib/lwt-rb-smoke`）与独立 Host 记录，资源完全隔离。
- **工作目录隔离**：快速测试只写 `$LWT_JOB_DIR`（含 `tmp/`、`out/`）与独立项目目录；禁止写仓库目录与业务 `LWT_SRC_DIR` 之外的路径；测试产物仅写 `$LWT_OUT_DIR` 并以 `remote_only` 留在远端，不下载本地（与默认策略一致，`README.md:12`）。
- **清理保证**：`finally` 中取消未完成作业、删除临时项目/Host、`gc` 预览或清理；若使用固定 smoke 项目，保留 `keepLastN` 策略并依赖 GC，脚本不执行 `rm -rf` 业务目录。

### 2.3 与 REMOTE-BUILD-FIRST 门禁、E2E 与插件运行态的兼容性

**观察到的事实与兼容性结论**

1. **硬阻断 Hook**：`check-remote-build-guard.cjs` 仅检查命令文本是否包含本地 `dotnet build/publish/pack/msbuild`、`go build/install`、`docker build/...`（`:21-25`）。快速测试脚本若要编译，必须在**远端**执行；本地脚本本身只允许调用 `node scripts/...`、`lwt-rb`、HTTP API、SSH（在 `SAFE_SEGMENT_RE` 放行范围，`:27`）。因此快速测试脚本命名与调用方式应避免在本地 shell 中出现直接构建命令；远端构建命令仅作为字符串通过 API 下发，不会触发本地 Hook。**风险点**：若脚本用 `spawnSync('bash', ['-c', 'dotnet build ...'])` 或在文档示例中直接执行本地构建，会被 Hook 拦截；脚本实现必须坚持只在远端执行。
2. **`verify-fast.mjs`**：其中本地 `dotnet build` 前也执行同一 guard（`verify-fast.mjs:58-63`）。快速测试不应被 `verify-fast.mjs` 默认步骤阻塞，也不应修改该门禁；新增检查应以“远端 smoke 脚本 + 现有测试”的形式接入，不改变本地构建门禁语义。
3. **`accept-remote-build-e2e.mjs`**：现有 E2E 会创建临时 Host/Project 并 `ssh rm -rf` 清理 `remoteBase`（`:178-181`, `:286`）。快速测试固化后应与其正交互补：E2E 仍负责全链路功能验收（源码模式、鉴权、安全负例、Docker 取消等），快速 smoke 负责“工具链与编译能力快检 + 节点回归”；二者不共享临时项目命名空间（分别使用 `qa-e2e-*` 与 `lwt-smoke-*`），避免并发验收互相清理。
4. **插件热更新/常驻运行态**：
   - `remote-build` 为 Resident 插件（`plugin.json:9`），构建 wrapper 使用 `setsid` 脱离插件进程树，插件热更新不会中断在途构建（`wrapper/script.go:182-183` 注释，`:378-383`）。
   - 审计写入若在插件进程内完成，需兼容插件重启：P0 以作业终态落盘为主；正在运行作业的资源流可由远端 wrapper 持续写 `$LWT_JOB_DIR/audit/resources.ndjson`，插件重启后仍可从远端拉取/保留。插件侧 `reconcileInFlightJobs` 会把中断作业标记失败（`runner.go:1553-1597`），审计需如实记录 `plugin_restarted` 原因而不是伪造成功。
   - 热更新期间 `remote-build` 插件短时不可用，快速测试应复用 `build-remote-first.mjs` 的 503 分类逻辑（`build-remote-first.mjs:147-215`）或 `lwt-rb` 重试，不得将其误判为节点编译能力失败（建议审计中区分 `infra_unavailable` 与 `smoke_failed`）。
5. **不影响业务与生产**：快速测试只调用只读探测 + 独立项目轻量构建；不触碰 `/api/Plugins`、不自动启停插件（除非显式 `--auto-start`）、不修改 `scripts/remote-build-nodes.json`（可由 `--nodes`/`--priority` 临时覆盖）。
6. **安全边界**：快速测试沿用最小权限 Agent Key（仅 `allowWorkers=true`、`allowedPaths=/plugins/remote-build`，见 `README.md:18-21`）；禁止读取/打印 `env/` 文件内容，仅在内存中解析 `LWT_URL`/`LWT_API_KEY`；日志统一经 scrubber 脱敏。

### 2.4 审计采集自身开销边界与失败降级

**开销来源与边界**

- 本地入口层：仅增加少量文件写入（JSON < 数十 KB）与一次节点探测复用，开销可忽略（目标 < 100 ms/次）。
- 插件侧：作业终态写一个审计 JSON（< 64 KB），可复用已有 manifest/日志数据，零额外 SSH 往返。
- 资源采样（P1）：若由远端 wrapper 后台采样，建议默认间隔 1–2 s，仅读取 `/proc/stat`、`/proc/meminfo`、`/proc/loadavg`、`/proc/<pid>/io`、cgroup 文件与 `df`（`df` 可降低到 5 s 或仅始末各一次），单次采样 < 20 ms，写入 `<jobDir>/audit/resources.ndjson`；采样进程使用低优先级且随主进程组退出（`kill`/`trap` 清理）。采样数据超过上限（如 5 MB）自动停止或滚动，避免占满作业目录。
- 日志归档（P1）：对 `build.log` 仅做“尾部 N KB + 全文 SHA256 + 行数”，原文保留在 `$LWT_JOB_DIR/logs/build.log`，由 GC 按 `keepLastN/maxAgeDays` 回收；本地审计只存摘要与插件 `jobId` 引用，避免复制大日志。若需归档全文，应限制体积（例如 10 MB）并压缩后放独立归档目录。

**失败降级红线**

1. **审计不得影响编译结论**：审计写入（本地或插件侧）必须 `best-effort`，任何 IO/序列化/权限异常只记录 `auditWarnings[]`，不得改变 `lwt-rb`/插件返回的 `State`/`ExitCode`，不得让成功的构建返回非零。
2. **隔离失败域**：审计写入放在构建结果确定之后或独立 goroutine/进程，使用短超时（如 2 s）；不放在 `executeJobWithPatch` 的关键路径上同步阻塞；远端资源采样器启动失败时构建照常继续。
3. **降级记录**：审计文件缺失时，本地脚本应在 stderr 输出 `[Audit][WARN] 审计写入失败: ...`，同时在内存摘要中标记 `"auditStatus":"degraded"`，退出码仍遵循构建/测试本身。
4. **默认开关**：建议审计默认开启（开销小），但提供 `--no-audit` / `LWT_REMOTE_AUDIT=0` 一键关闭；资源采样等较重能力默认可在 P1 通过 `--audit-resources` 或插件配置开关控制。
5. **脱敏失败即截断**：若日志清洗/脱敏流程异常，审计中只写 `redactionStatus: "failed"` 与“日志已省略”占位，严禁原样落盘可能含密钥的内容。

---

## 3. 第三方库评估与业界主流方案对比

### 3.1 现有依赖与候选库评估

| 候选 | 现状/版本线索 | 能解决什么 | 引入成本与风险 | 建议 |
| :--- | :--- | :--- | :--- | :--- |
| 现有 Go 依赖（`coder/websocket v1.8.13`、`moby/patternmatcher v0.6.0`、`x/crypto v0.38.0`、`x/sys v0.33.0`） | `plugins/remote-build/go.mod:1-11` | WebSocket、忽略规则、SSH、系统调用基础 | 已存在，无新增成本 | 继续使用；`x/sys` 可读 cgroup/procfs 相关数据（如需） |
| 标准库 `encoding/json` + `os` 原子写 | 已用于 store | 审计 JSON/NDJSON 持久化 | 零依赖，满足 P0 | **P0 采用** |
| **gopsutil/v4** | 当前未引入 | 本地进程/主机 CPU、内存、磁盘、负载指标 | 新增 Go 依赖；且它读取的是**插件所在主机**，无法直接采集远端构建主机指标；需要远端常驻 agent 或传输指标 | **不推荐用于远端采样**；仅当未来插件本机指标面板需要时评估 |
| **cgroups v2 直接读取** | 无需依赖，读 `/sys/fs/cgroup`（`cpu.stat`、`memory.current`、`memory.peak`、`io.stat`、`pids.current` 等） | 容器/受限环境资源精确指标 | 远端可能为宿主机（非 cgroup）或 cgroup v1；字段可用性因内核/发行版而异，需回退 `/proc` | **P1 远端采样首选**（脚本读取，缺失则回退） |
| **SQLite WAL**（如 `modernc.org/sqlite`，纯 Go） | remote-build 未引入；插件要求 `CGO_ENABLED=0`（`plugin.json:106`） | 审计记录索引、复杂查询、事务 | 新增依赖与迁移/备份/损坏恢复成本；当前 JSON 文件已满足 P0/P1 | **P2 视查询规模评估**，不作为 P0/P1 前置 |
| **OpenTelemetry / Prometheus** | `mcp-bridge/go.mod` 有间接依赖（Prometheus client v1.23.2、OTel v1.43.0），但 remote-build 没有 | 指标导出、标准观测生态 | 依赖体积与初始化复杂度上升；增加暴露面与运维配置；LWT 已有 notify-center/SSE/JSON 消费方式 | **P2 可选**：提供 `/metrics` 或导出器，默认关闭 |
| Node 侧第三方库 | 现有脚本零第三方依赖（`accept-remote-build-e2e.mjs:3`, `:21-26`） | 审计与 smoke 脚本可完全用内建 `fs/child_process/fetch/crypto` 实现 | 无 | **不引入**，保持跨平台零安装 |

### 3.2 业界主流方案对比与借鉴点

| 方案 | 核心机制 | 值得借鉴 | 对 LWT 属于过度设计/不适用部分 |
| :--- | :--- | :--- | :--- |
| **GitHub Actions Runner / Buildx** | Runner 作业日志与步骤时间线；Buildx 输出构建元数据（`--metadata-file`）、缓存导入导出、`--progress` 进度事件 | ① 每 run 唯一 ID 关联全链路；② 步骤级起止时间；③ 显式产物元数据与校验和；④ 结构化日志与摘要分离 | 完整 Runner 调度、托管队列、OIDC、GitHub 平台耦合无需引入 |
| **BuildKit / Buildx metadata & trace**（`--metadata-file`、OTel trace、`--progress=rawjson`） | 构建图 DAG 级 trace、缓存命中、层/步骤耗时、导出 OTel | ① 分阶段/步骤耗时与“缓存命中 vs 重算”区分；② 构建事件流可机器消费；③ 明确标识工具链与平台信息 | 完整分布式构建图与 trace 后端对 LWT 的小型远程构建过重；P0 不需要逐层 DAG trace |
| **Bazel BES（Build Event Service）** | 标准化 protobuf 构建事件流：command line、progress、test result、build metrics、artifact | ① 事件流模型（start/progress/test/complete）与最终 summary 分离；② 机器可读的 test/artifact 结果；③ failure 分类结构化 | 引入 BES 协议、protobuf 与 gRPC 服务端对 LWT 过度；可用 NDJSON 近似子集 |
| **Dagger** | 容器化 pipeline 引擎，内置缓存、追踪与可重复执行；每次运行有 trace | ① 可重复、声明式任务定义；② 运行产物与日志归档；③ 缓存隔离 | 引入 Dagger 引擎/容器依赖重，改变现有 `remote-build` 单向 SSH 执行模型；不适用 |
| **Woodpecker CI** | 轻量 CI：pipeline/step 状态机、日志流、数据库存储、agent 执行器 | ① 轻量 step 状态机与日志截断策略；② pipeline 级审计字段（commit、trigger、agent、耗时）；③ 简单的数据库/文件持久化 | 完整 CI 平台（Webhook、多租户、调度队列、数据库 schema 迁移）超出 LWT 需求；只借鉴其字段设计与轻量原则 |

**结论**：LWT 应采用“**Bazel BES/Woodpecker 式结构化事件 + Buildx/GitHub Actions 式步骤时间与元数据**”的最小交集：JSON/NDJSON 文件、每 run 独立目录、明确的步骤与结果字段，不引入重型引擎与远端协议。

---

## 4. 推荐架构与分阶段落地计划

### 4.1 总体架构（两轨一任务）

```
┌──────────────────────────── 本地侧（Agent/开发者/CI） ────────────────────────────┐
│ scripts/build-remote-first.mjs  ──(可选审计包装)──> scripts/remote-build-audit.mjs │
│        │  runId, nodeId, commit, 探测耗时, 调用耗时, 退出码, 产物校验            │
│        ▼                                                                          │
│ artifacts/remote-build-audits/<runId>/audit.json + entry.ndjson (gitignored)      │
│ scripts/run-remote-build-smoke.mjs  ──HTTP/CLI──> 各节点 remote-build 插件         │
└───────────────────────────────────────────────────────────────────────────────────┘
                                      │ HTTPS + 最小权限 Agent API Key
                                      ▼
┌──────────────────────────── 远端/插件侧（remote-build） ──────────────────────────┐
│ 每作业独立目录 <remoteBaseDir>/<project>/jobs/<jobId>/                            │
│   ├─ logs/build.log（现有）                                                        │
│   ├─ out/manifest.txt（现有，name/tab/size/tab/sha256）                            │
│   ├─ audit/summary.json（P0：退出码、阶段耗时、环境指纹、产物、测试结果）          │
│   └─ audit/resources.ndjson（P1：采样 CPU/内存/IO/load/磁盘）                      │
│ 插件 stateDir/audits/<jobId>.json（P0：终态审计主记录，原子写）                    │
└───────────────────────────────────────────────────────────────────────────────────┘
```

**职责划分**

- **本地入口层**：记录“构建请求上下文”和“端到端调度结果”，包括 `runId`、节点选择过程、探测耗时、命令参数摘要、本地 commit/dirty/sourceDigest、总耗时、入口退出码、审计降级状态。
- **插件/远端层**：记录“构建执行事实”，直接复用 `BuildJob`、manifest、日志与 probe；补充分段耗时、产物存在性/SHA256 校验结果、工具链/环境指纹、可选资源采样。
- **快速编译测试任务**：独立脚本触发各节点“最小编译矩阵”，产出统一 JSON 报告，可作为日常回归与节点验收入口。

### 4.2 审计记录 Schema 草案

#### 4.2.1 本地运行级审计：`artifacts/remote-build-audits/<runId>/audit.json`

```json
{
  "schemaVersion": 1,
  "runId": "20261222T063402Z-12345-ab12cd",
  "kind": "build | smoke",
  "startedAt": "2026-12-22T06:34:02.123Z",
  "finishedAt": "2026-12-22T06:36:41.456Z",
  "totalElapsedMs": 159333,
  "result": {
    "status": "success | failed | timedOut | cancelled | blocked | degraded",
    "exitCode": 0,
    "errorClass": "none | preflight_error | compile_error | test_failure | timeout | infra_unavailable | smoke_failed",
    "errorSummary": "可选摘要（已脱敏、已截断）"
  },
  "entry": {
    "script": "scripts/build-remote-first.mjs",
    "version": "b6e867b",
    "args": ["--mode", "git_patch", "--wait", "300"],
    "redactionStatus": "ok"
  },
  "git": {
    "commit": "b6e867b...",
    "branch": "main",
    "dirty": false
  },
  "node": {
    "id": "pfd71",
    "priority": 10,
    "hostId": "lwt-pfd71-host",
    "projectId": "webtool-for-linux",
    "mode": "git_patch",
    "baseUrl": "https://example.invalid",
    "probe": {
      "reachable": true,
      "os": "Linux",
      "osId": "debian",
      "arch": "x86_64",
      "libc": "glibc",
      "cpuCores": 8,
      "memTotalMB": 16384,
      "diskFreeMBBefore": 120000,
      "diskFreeMBAfter": 119000,
      "hostFingerprint": "SHA256:...",
      "tools": { "git": "git version 2.x", "go": "go version go1.x", "dotnet": "10.x" },
      "elapsedMs": 850
    }
  },
  "phases": [
    { "name": "probe", "startedAt": "...", "durationMs": 850, "status": "ok" },
    { "name": "remote-build", "startedAt": "...", "durationMs": 158000, "status": "ok" }
  ],
  "job": {
    "jobId": "job-...",
    "state": "Succeeded",
    "exitCode": 0,
    "totalElapsedMs": 157000,
    "durationByPhase": { "Preflight": 800, "Syncing": 1200, "Building": 150000, "Cleaning": 300 },
    "sourceDigest": "sha256:...",
    "toolchainInfo": "...",
    "logRef": "plugin-state://remote-build/logs/job-....ndjson"
  },
  "artifacts": [
    {
      "name": "app",
      "relPath": "out/app",
      "size": 1234567,
      "sha256": "hex...",
      "exists": true,
      "verified": true,
      "verifyMode": "manifest | local_rehash | remote_stat"
    }
  ],
  "resources": {
    "available": false,
    "note": "P1 启用构建期采样；P0 仅记录 probe 快照"
  },
  "logs": {
    "summary": "可选已脱敏尾部摘要（≤ 4 KiB）",
    "truncated": true,
    "originalBytes": 12345678,
    "originalSha256": "hex..."
  },
  "audit": {
    "status": "complete | degraded",
    "warnings": [],
    "writeAttempts": 1
  }
}
```

> 说明：`job`、`artifacts`、`resources` 由插件/远端返回映射；若入口层拿不到完整数据（例如 `--wait` 超时提前返回），仍应落盘已有字段并将 `audit.status` 置为 `degraded`，不得丢失失败信息。

#### 4.2.2 插件侧作业审计：`<stateDir>/audits/<jobId>.json`

与本地 Schema 对齐，但以插件为权威来源，建议字段：

```json
{
  "schemaVersion": 1,
  "jobId": "job-...",
  "projectId": "webtool-for-linux",
  "hostId": "lwt-pfd71-host",
  "state": "Succeeded",
  "exitCode": 0,
  "errorClass": "",
  "startedAt": "...",
  "finishedAt": "...",
  "durationMs": { "total": 157000, "byPhase": { "Preflight": 800, "Syncing": 1200, "Building": 150000 } },
  "source": {
    "gitCommit": "...",
    "gitBranch": "main",
    "gitDirty": false,
    "sourceDigest": "sha256:...",
    "sourceFiles": 123,
    "sourceBytes": 456789
  },
  "environment": {
    "os": "Linux",
    "osId": "debian",
    "kernel": "Linux 6.x",
    "arch": "x86_64",
    "libc": "glibc",
    "cpuCores": 8,
    "memTotalMB": 16384,
    "diskTotalMB": 200000,
    "diskFreeMBBefore": 120000,
    "diskFreeMBAfter": 119000,
    "hostFingerprint": "SHA256:...",
    "tools": { "git": "...", "go": "...", "dotnet": "...", "node": "...", "gcc": "...", "docker": "..." },
    "docker": { "daemonOk": true, "rootless": false, "buildx": "...", "buildkitGc": true }
  },
  "artifacts": [
    { "name": "app", "size": 1234567, "sha256": "hex...", "exists": true, "verified": true }
  ],
  "tests": {
    "configured": true,
    "exitCode": 0,
    "elapsedMs": 1200,
    "passed": true
  },
  "resources": {
    "available": true,
    "sampleIntervalMs": 1000,
    "cpu": { "cores": 8, "peakUtilizationPct": 73.5, "load1Peak": 5.2 },
    "memory": { "peakUsedMB": 2048, "peakAvailableMB": 8192 },
    "disk": { "usedPctPeak": 62, "readBytes": 123456, "writeBytes": 654321 },
    "cgroup": { "version": "v2", "memoryPeakBytes": 2147483648 }
  },
  "logs": {
    "buildLogBytes": 12345678,
    "buildLogSha256": "hex...",
    "tailLines": 20,
    "redacted": true,
    "truncated": true
  },
  "audit": { "status": "complete", "warnings": [] }
}
```

#### 4.2.3 采样流：`audit/resources.ndjson`（P1）

每行一条，追加写入，坏行可跳过：

```json
{"seq":1,"ts":"2026-12-22T06:34:05.000Z","cpuPct":42.1,"memUsedMB":1024,"memAvailMB":14000,"load1":1.2,"diskFreeMB":119000,"ioReadBytes":123,"ioWriteBytes":456}
```

### 4.3 快速编译测试任务规格草案

#### 4.3.1 目标与定位

- **目标**：一键快速验证一个或多个构建节点的 remote-build 可达性、基础环境、工具链版本与最小编译能力，输出统一 JSON 报告，支持日常回归与发版前多节点验收。
- **非目标（P0）**：不验证完整业务仓库构建（由正常 `build-remote-first.mjs` + E2E 覆盖）；不拉取外部依赖（无网络假设）；不构建 Docker 镜像（仅探测 daemon/buildx）；不修改业务项目、不写仓库目录。
- **入口建议**：新增 `scripts/run-remote-build-smoke.mjs`（名称可调整），支持：
  - `--nodes pfd71,pfd77` 或 `--all-enabled`（默认从 `scripts/remote-build-nodes.json` 读取启用节点，或 `--all` 包含 disabled 节点但标注 skipped）
  - `--toolchains dotnet,go,node,gcc,docker`
  - `--mode quick | full`（`quick`：仅版本探测 + 1 个默认语言编译；`full`：全部声明工具链最小编译）
  - `--json` 输出报告路径、`--out artifacts/remote-build-smoke/<runId>/report.json`
  - `--dry-run`（仅校验参数与节点配置，不发请求、不写远端，类似 E2E `--dry-run`）
  - `--no-write` / `--probe-only`（只做只读 Probe，不触发编译）
  - `--timeout-per-node 90`

#### 4.3.2 语言/工具链矩阵与最小编译用例

远端环境已有探测基础（版本探测直接复用 `POST /api/hosts/{id}/probe`，字段来自 `wrapper/script.go:142-180`）。编译用例在远端独立 smoke 项目作业中执行，工作目录 `$LWT_JOB_DIR/tmp`（避免污染业务 `src/cache`）：

| 工具链 | 探测来源 | 最小编译验证命令（远端，失败不影响其他项） | 预期结果 | 超时预算 |
| :--- | :--- | :--- | :--- | :--- |
| `git` | `probe.tools.git` | `git --version`（必要能力；无编译） | 存在且退出码 0 | 5 s |
| `go` | `probe.tools.go` | 在 job tmp 写 `main.go`（`package main; func main(){println("ok")}`），执行 `GOCACHE=$LWT_JOB_DIR/tmp/go-build GO111MODULE=off go build -o $LWT_JOB_DIR/tmp/hello .` | 二进制存在、退出码 0 | 30 s |
| `dotnet` | `probe.tools.dotnet` | 使用 `dotnet new console --no-restore` 离线模板受限时改为手写最小 `.csproj` + `Program.cs`，执行 `DOTNET_CLI_HOME=$LWT_JOB_DIR/tmp/dotnet DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 dotnet build --no-restore`；若 SDK 不支持离线还原，则仅执行 `dotnet --info` 并标记 `probe_only` | 产物存在或显式 `degraded` | 45 s |
| `node` | `probe.tools.node` | 写 `smoke.js`，执行 `node --check smoke.js` 与 `node smoke.js`（输出 ok） | 退出码 0 | 10 s |
| `gcc` | `probe.tools.gcc` | 写 `main.c`，`gcc -o $LWT_JOB_DIR/tmp/hello main.c && $LWT_JOB_DIR/tmp/hello` | 退出码 0 | 20 s |
| `python3` | `probe.tools.python3` | `python3 -c "print('ok')"`（可选） | 退出码 0 | 10 s |
| `docker` | `probe.tools.docker` + `probe.dockerDaemonOk` | `docker version --format '{{.Server.Version}}'`（不 build、不 run） | 存在且 daemon 可用 | 10 s |
| `tar/gzip/zstd/rsync` | 对应 `TOOL_*` | `--version` 探测结果检查 | 存在即可 | 5 s |

> 说明：P0 的完整编译验证建议覆盖 `go`、`node`、`gcc`、`dotnet` 四项（均为仓库实际使用或 AGENTS.md 明确提及的关键工具链）；若某项节点未安装，报告记 `skipped`（原因 `tool_missing`）而非 `failed`，除非 `--require` 显式要求。`dotnet` 离线构建受 NuGet 离线模板/缓存影响，若无法离线执行应标记 `probe_only` 并给出日志尾部，避免误报节点不可用。

#### 4.3.3 执行方式（复用现有通道）

**推荐 P0 方式：通过 `remote-build` 插件 + `lwt-rb`/HTTP API 执行（零插件改动）**

1. 读取节点配置（不打印 env 内容），用 Agent API Key 调用 `/plugins/remote-build/health` 与 `POST /api/hosts/<hostId>/probe` 完成只读探测（与 `build-remote-first.mjs:386-457` 同路径）。
2. 检查该节点是否已有运行中作业（`GET /api/projects` / `GET /api/builds`），默认若存在则跳过编译项并标注 `busy`，或等待/显式 `--force`。
3. 使用**固定且独立**的存活测试项目（如 `lwt-smoke-<nodeId>`，首次由脚本创建/校验 `sourceMode: direct_tar`、`cachePreset: none`、`artifactPolicy: remote_only`、`timeoutSec: 120`、`silenceTimeoutSec: 60`），或每轮创建临时项目 `qa-smoke-<stamp>` 并在 `finally` 删除（更干净但与 E2E 一样需要清理；注意删除项目不会删除远端工作区目录，需依赖 GC 或后续 P1 插件支持清理）。
4. 本地生成最小 fixture 临时目录（仅含 `smoke.sh`、`main.go`、`smoke.js`、`main.c` 等，位于 `os.tmpdir()`，不写仓库），通过 `direct_tar` 上传到独立 smoke 项目执行；远端命令将各项结果写入 `$LWT_OUT_DIR/smoke-report.json`，并输出清晰 `[SMOKE]` 标记日志。
5. 通过 `--wait` 等待结束，读取 `digest` / 状态与 `$LWT_OUT_DIR/smoke-report.json`（可用 `lwt-rb exec <jobId> --cmd 'cat "$LWT_OUT_DIR/smoke-report.json"'`），生成最终报告并清理本地临时目录。
6. 全程审计落盘到 `artifacts/remote-build-smoke/<runId>/`（本地），可选联动插件审计。

**备选（P1 更佳）：插件新增只读/轻量 `smoke` 能力或 `probe` 扩展**

- 扩展 `PreflightScript` 输出内核版本、loadavg、cgroup 信息；
- 新增受控 API `POST /api/hosts/{id}/smoke`（仅允许白名单最小编译命令，独立工作目录，不进入项目 `src/`），由插件直接返回结构化结果，避免创建临时项目与 `direct_tar` 上传。此方案需要改动插件代码，故列为 P1/P2，而非 P0。

#### 4.3.4 超时预算与清理保证

- 单节点总预算：P0 默认 120 s（探测 15 s + 构建命令 60 s + 轮询/清理余量）；`--timeout-per-node` 可调；单项工具链超时见上表；插件项目 `TimeoutSec` 至少为单节点预算 + 30 s，防止远端进程悬挂。
- 每个远端编译命令必须包裹 `timeout`（若远端有 `timeout` 命令）或依赖插件总超时 + 取消清理；失败项不中断其他项（`set +e` 收集各子项退出码，最后统一退出）。
- 清理保证（多重）：
  1. `finally` 中取消未完成作业（`POST /api/builds/{id}/cancel`）、删除临时项目（若采用临时项目）；
  2. 本地 `fs.rmSync(tmpDir, { recursive: true, force: true })`；
  3. 远端不写业务目录，只在 `$LWT_JOB_DIR/tmp` 与 `$LWT_OUT_DIR` 写；作业目录由现有 GC 按 `keepLastN/maxAgeDays` 回收（`wrapper/script.go:842-889`）；
  4. 若使用 Docker（P1 可选），必须带 `$LWT_DOCKER_LABEL_ARGS`，依赖现有取消清理（`wrapper/script.go:334-356`）；P0 不执行 `docker build/run`；
  5. 脚本异常退出时也尽量清理本地临时目录，并保留报告/日志用于排障。

#### 4.3.5 快速测试 JSON 报告结构草案

`artifacts/remote-build-smoke/<runId>/report.json`：

```json
{
  "schemaVersion": 1,
  "runId": "20261222T063402Z-12345-ab12cd",
  "startedAt": "2026-12-22T06:34:02.123Z",
  "finishedAt": "2026-12-22T06:36:12.456Z",
  "policy": { "mode": "quick", "requireTools": ["go", "node", "gcc", "dotnet"] },
  "summary": {
    "nodesTotal": 4,
    "nodesPassed": 1,
    "nodesFailed": 0,
    "nodesSkipped": 3,
    "overall": "pass | fail | partial"
  },
  "nodes": [
    {
      "nodeId": "pfd71",
      "priority": 10,
      "hostId": "lwt-pfd71-host",
      "status": "passed | failed | skipped | blocked | busy",
      "startedAt": "...",
      "elapsedMs": 43210,
      "errorClass": "none | host_unreachable | plugin_not_running | tool_missing | compile_failed | timeout",
      "probe": {
        "reachable": true,
        "os": "Linux",
        "osId": "debian",
        "arch": "x86_64",
        "libc": "glibc",
        "cpuCores": 8,
        "memTotalMB": 16384,
        "diskFreeMB": 120000,
        "dockerDaemonOk": true,
        "tools": { "go": "go version go1.x", "dotnet": "10.x", "node": "v22.x", "gcc": "gcc ..." }
      },
      "checks": [
        { "name": "git", "status": "passed", "elapsedMs": 3, "detail": "git version ..." },
        { "name": "go-build", "status": "passed", "elapsedMs": 1234, "artifactSha256": "...", "detail": "ok" },
        { "name": "node-check", "status": "passed", "elapsedMs": 45, "detail": "ok" },
        { "name": "dotnet-build", "status": "skipped", "elapsedMs": 0, "detail": "offline restore unavailable; probe_only" },
        { "name": "docker-daemon", "status": "passed", "elapsedMs": 30, "detail": "server version ..." }
      ],
      "job": { "jobId": "job-...", "state": "Succeeded", "exitCode": 0, "totalElapsedMs": 38000 },
      "auditRef": "artifacts/remote-build-smoke/20261222T063402Z-12345-ab12cd/node-pfd71.audit.json"
    }
  ]
}
```

**退出码语义**：`0` 全部通过（允许 `skipped` 仅当未被 `--require` 强制）；`1` 至少一个节点/必选检查失败；`2` 参数/配置错误；`3` 所有节点不可用（可复用 `build-remote-first.mjs` 的 `EXIT_ASK_USER_LOCAL=3` 语义，或为 smoke 定义独立常量并在文档说明）。

### 4.4 分阶段落地计划

#### P0 — 最小可行方案（MVP，预计 1–2 天，零新依赖）

**范围**

1. **本地审计模块**（Node ESM，零依赖，建议 `scripts/remote-build-audit.mjs` 或在现有脚本内抽函数）：
   - 生成 `runId`，写 `artifacts/remote-build-audits/<runId>/audit.json`；
   - 记录入口参数摘要、节点探测结果（复用 `probeNode` 返回的 probe JSON）、各阶段耗时、`lwt-rb` 退出码、总耗时、git commit/dirty；
   - 失败降级：所有写入 try/catch，审计失败只告警不影响退出码；支持 `--no-audit` / `LWT_REMOTE_AUDIT=0`；
   - 日志只保留脱敏后的摘要/尾部，禁止落盘 API Key/环境变量。
2. **`build-remote-first.mjs` 可选接入审计**：
   - 在 `main()` 关键节点记录时间戳（参数解析后、探测前后、lwt-rb 调用前后）；
   - 保持现有 stdout 输出与退出码完全不变；`--check-only` 可选输出 `auditPath` 字段（仅新增字段，不破坏现有解析）。
3. **插件侧作业审计主记录（P0 轻量版）**：
   - 在 `finalizeSuccess` / `finalizeFailure` 之后（或 `emit done` 时）将 `BuildJob` + manifest 产物 + 环境摘要写入 `stateDir/audits/<jobId>.json`，使用与 `store.saveJSON` 相同的 `tmp + rename` 0600 原子写；
   - 增加 `GET /api/builds/{id}/audit` 只读接口（可选，P0 可用 `lwt-rb status --full` 已有字段；若加 API 需保持最小权限范围，属于 `/plugins/remote-build` 内）；
   - 不改动 `BuildJob` 主存储语义与失败逻辑；审计写入失败仅记录日志。
   - 注意：若本阶段要求“零业务代码修改”，可将插件审计列为 P0.5/P1，仅先落地本地入口审计 + 靠现有 `BuildJob`/`manifest` 生成报告。
4. **固化快速编译测试脚本**（建议 `scripts/run-remote-build-smoke.mjs`）：
   - 读取 `scripts/remote-build-nodes.json`（支持 `--nodes` / `--all` / `--dry-run` / `--probe-only`）；
   - 复用 Agent env 解析（`parseEnvFile`，不打印敏感值）；
   - 只读 Health + Probe 检查；按 4.3.3 通过独立 smoke 项目（`direct_tar` + `cachePreset: none` + `remote_only`）执行最小编译矩阵；
   - 输出 `artifacts/remote-build-smoke/<runId>/report.json`，`finally` 清理本地临时目录与临时项目（如采用）；
   - 本地不执行任何构建命令，避免触发 `check-remote-build-guard.cjs`。
5. **文档与验收挂接**：
   - 在 `scripts/acceptance-cases.json` 增加只读 smoke 用例（可选 `RB-05`，通过 `http-probe` 验证 `--dry-run` 或报告结构；不引入真实写操作到默认快检）；
   - `tests/frontend/remote-build-policy.test.mjs` 可补充审计降级、节点排序/筛选的纯逻辑单测（若拆出纯函数）。

**P0 验收标准**

- 单节点一次 `build-remote-first.mjs` 运行后，`artifacts/remote-build-audits/<runId>/audit.json` 存在、字段齐全、无任何密钥/密码/Token 字符串；
- 人为使审计目录不可写时，构建退出码与未开启审计时一致，且 stderr 出现降级告警；
- 快速测试脚本 `--dry-run` 不发请求、不写文件（除显式 `--out`）；`--probe-only` 仅调用只读 API；完整运行产出 `report.json` 且每个节点结果可区分 `passed/failed/skipped/blocked/busy`；
- 快速测试结束后仓库 `git status` 干净（无 fixture/缓存残留），本地临时目录已删除，业务项目 `src/cache` 未被触碰；
- 不触发 `check-remote-build-guard.cjs` 拦截（脚本本身与文档示例均合规）。

#### P1 — 资源采样与体验增强（预计 2–4 天）

1. **远端资源采样**：在 wrapper 中增加可选后台采样（由环境变量/插件配置开启，默认间隔 1–2 s），读取 `/proc/stat`、`/proc/meminfo`、`/proc/loadavg`、`/proc/<pgid>/io`、`/sys/fs/cgroup`（v2 优先，v1/proc 回退）与磁盘 `df`，追加写 `$LWT_JOB_DIR/audit/resources.ndjson`；采样文件名与字段遵循 4.2.3；进程组退出时采样器自动结束。插件在作业终态汇总峰值写入 `audits/<jobId>.json.resources`。
2. **日志治理**：明确 `build.log` 体积上限或归档策略（例如超过 10 MB 时截断/滚动到 `build.log.1` 并保留尾部），`PollScript` 按偏移读取逻辑保持兼容；审计记录 `buildLogBytes/sha256/truncated`。
3. **Testing 独立计时**：在 wrapper 的 `testStep` 写入阶段开始/结束时间戳到 `$LWT_JOB_DIR/status.json` 或独立文件，插件解析为 `DurationByPhase[Testing]` / `TestElapsedMs`，并记录测试退出码与通过状态。
4. **入口层产物校验**：在 `isolated_dir` 或显式 `--verify-artifacts` 模式下，对本地下载产物重算 SHA256 并与 manifest 比对，结果写入审计 `artifacts[].verified`；`remote_only` 模式至少校验 manifest 行完整性与 `exists`。
5. **快速测试增强**：
   - 支持指定节点矩阵与多节点并发（但受节点 `MaxConcurrentBuilds` 与 smoke 并发预算约束）；
   - 增加 `--require` 工具链/检查项，缺失记失败；
   - 可选将快速测试结果写入插件的基线/审计体系，或新增 `GET /api/smoke/latest`（视需求）。
6. **告警联动**：复用 `notify-center`（`plugin.json` 已白名单化，`README.md:48`），对连续 smoke 失败或审计降级按需告警，需支持静默开关。

**P1 验收标准**

- 资源采样开启时，单次构建审计包含 `cpu.peakUtilizationPct`、`memory.peakUsedMB`、`disk.readBytes/writeBytes`、`load1Peak` 等；采样关闭或远端不支持 cgroup/proc 时字段缺失并有 `note`，构建不受影响；
- 采样文件大小有上限（如 5 MB）且作业结束无残留采样进程；
- Testing 阶段耗时与实际测试命令耗时不偏差（与日志时间戳对齐，误差在轮询粒度内）；
- 快速测试在业务构建运行期间默认不抢占（`busy`/等待），强制模式下仍遵守主机并发上限。

#### P2 — 平台化与可观测演进（按需）

1. **查询与聚合**：若审计记录量与跨节点查询需求增长，评估引入纯 Go SQLite（WAL）或独立读模型；在此之前保持文件为唯一真相源，SQLite 仅作可重建索引。
2. **指标导出**：评估是否提供 Prometheus `/metrics`（构建次数、耗时直方图、失败分类、资源峰值）或 OTel trace/metrics 导出；建议默认关闭并受权限保护，避免额外暴露面。
3. **标准事件协议**：将 `audit.json` 事件模型与 NDJSON 对齐到精简 BES-like 事件（command/test/artifact/build metrics），便于未来接入外部 CI/可观测平台。
4. **插件原生 smoke API**：新增受控 `POST /api/hosts/{id}/smoke` 与只读 `probe` 扩展（内核、loadavg、cgroup），消除临时项目与 `direct_tar` 上传开销，使多节点快速测试达到 5–10 秒级。
5. **基线对比**：结合现有 `BaselineStats`（`types.go:465-477`）与审计历史，生成节点性能基线与回归趋势报告。

---

## 5. 风险清单、回滚/开关策略与可观测验收标准

### 5.1 风险清单

| 风险 | 可能性 | 影响 | 缓解措施 |
| :--- | :---: | :---: | :--- |
| 审计文件包含凭据/敏感信息 | 中 | 高 | 复用 `anomaly.Scrubber` 逻辑；入口层只落盘白名单字段；日志摘要脱敏；测试用例扫描常见密钥模式（`sk-`、`Bearer`、`PRIVATE KEY` 等）；文档/示例只用占位符 |
| 审计写入失败影响构建结果或退出码 | 中 | 高 | 全部 best-effort + try/catch + 超时；`auditStatus=degraded`；单测覆盖“目录不可写/磁盘满”场景 |
| 审计写入放大磁盘 IO / 占满磁盘 | 低–中 | 中 | P0 仅终态小 JSON；P1 采样限频与大小上限；纳入现有 GC/保留策略；监控 `diskFreeMB` 下降 |
| 快速测试覆盖业务项目 `src/` 或缓存 | 中 | 高 | 独立 smoke 项目 ID 或临时项目 + `direct_tar` 原子隔离；`cachePreset: none`；工具临时目录强制指向 `$LWT_JOB_DIR/tmp`；P0 不执行 Docker 构建 |
| 快速测试与业务构建争用 CPU/内存/并发 | 中 | 中 | 默认串行 + `busy` 检测；遵守 `MaxConcurrentBuilds`；P1 优先独立 Host/remoteBaseDir 与低并发预算 |
| 快速测试残留进程/容器/临时文件 | 低–中 | 中 | 复用进程组取消与 Docker label 回收；`finally` 清理；依赖 GC；P0 不运行 Docker 容器 |
| 本地脚本触发 REMOTE-BUILD-FIRST Hook | 低 | 中 | 脚本只调用远端 API/CLI 与只读命令；文档示例不使用本地构建命令；保留现有 `verify-fast` 单测 |
| 插件热更新/重启导致审计或 smoke 中断 | 中 | 低–中 | 复用 `setsid` 远端执行与 `reconcileInFlightJobs`；smoke 区分 `infra_unavailable`；审计降级但不误判节点编译能力 |
| 远端 cgroup/procfs 字段差异导致采样失败 | 中 | 低 | 逐字段探测与回退；采样失败仅记录 `note` 不失败构建；按节点记录环境指纹 |
| 审计目录/日志无限增长 | 中 | 中 | 与现有 `keepLastN`/`maxAgeDays` 对齐；本地 `artifacts/` 由使用者/CI 保留策略清理；提供清理命令（只删审计目录，不碰业务） |
| 临时 smoke 项目删除后远端工作区残留 | 中 | 低 | P0 固定 smoke 项目并纳入 GC；或文档说明依赖 host GC；P1 插件支持项目工作区清理 |
| 引入新依赖破坏 `CGO_ENABLED=0` 构建 | 低 | 高 | P0/P1 零新依赖；若 P2 引入纯 Go 库（如 SQLite）需在 `plugin.json` 构建命令下验证静态构建与体积 |

### 5.2 开关与回滚策略

1. **配置开关**：
   - 本地审计：`--no-audit` 或 `LWT_REMOTE_AUDIT=0` 关闭；`LWT_REMOTE_AUDIT_DIR` 可覆写输出根目录（默认 `artifacts/remote-build-audits`）。
   - 资源采样（P1）：插件配置/环境变量开关（默认关或按需开）；采样间隔与上限可配；远端采样脚本由开关决定是否注入 wrapper。
   - 快速测试：`--probe-only`（无写操作）、`--dry-run`（零请求）、`--no-write`（若支持则只读 probe）；失败时不会自动重试写操作。
2. **兼容回滚**：
   - 所有审计字段采用 `schemaVersion` 与可选字段设计；新增字段不删除旧字段，读取方按可用字段降级；
   - 审计功能独立于构建主流程，关闭开关或删除审计模块不影响 `build-remote-first.mjs`/`lwt-rb`/插件原有行为；
   - 插件侧若审计实现出现异常，可通过开关跳过审计写入（保留现有 `jobs/<id>.json` + `logs/<id>.ndjson` 即恢复原状）；
   - 快速测试为新增脚本，不修改现有 `accept-remote-build-e2e.mjs` 与 Hook；如发现问题可直接停止使用该脚本，无业务侵入。
3. **文件级回滚**：本方案建议的落地改动均为新增文件/可选脚本 + 少量非侵入挂接；上线前保持 Git 小步提交，可按 P0/P1/P2 阶段独立回滚。

### 5.3 可观测验收标准（总体）

| 维度 | 验收项 | 通过标准 |
| :--- | :--- | :--- |
| 审计完整性 | 每次构建/smoke 运行后有审计记录 | `audit.json` 存在且 `schemaVersion/runId/nodeId/timestamps/result` 必填字段齐全；失败运行也有记录 |
| 耗时准确性 | 分段与总耗时 | `DurationByPhase` 各项之和 ≤ `totalElapsedMs` 且与日志时间戳一致（允许轮询误差）；入口层 `probe + remote-build` 与总耗时一致 |
| 资源占用（P1） | CPU/内存/磁盘/负载 | 开启采样时字段非空且在合理范围；关闭或环境不支持时显式 `note` 且不报错 |
| 准确性 | 退出码/产物/测试 | 退出码与插件 `BuildJob.ExitCode` 一致；`artifacts[].exists/verified` 正确；manifest SHA256 可复算；失败分类与现有 `anomaly.Classify` 对齐 |
| 环境指纹 | OS/架构/libc/工具链/主机指纹 | 每个节点审计包含完整 probe 快照与 `hostFingerprint`；smoke 报告可直接比对节点工具链版本 |
| 日志治理 | 脱敏/截断/关联 | 审计日志摘要不含凭据；`logs.truncated=true` 时保留原日志字节数/SHA256/引用；`runId/jobId/nodeId/commit` 可关联到插件日志与 manifest |
| 并发安全 | 多节点/同节点并发 | 不同作业审计文件互不覆盖；资源采样单写者、坏行可跳过；快速测试不进入业务项目目录，业务构建结果不受影响 |
| 失败降级 | 审计失败不误判 | 注入审计目录只读/写入异常时构建结果与退出码不变，`audit.status=degraded`，告警可见 |
| 门禁兼容 | Hook/E2E/verify-fast | 不触发本地构建拦截；现有 `remote-build-policy.test.mjs`、`accept-remote-build-e2e.mjs`、`verify-fast.mjs` 全部保持通过 |
| 快速测试可用性 | 一键多节点与回归 | `--dry-run`/`--probe-only` 可用；`--nodes pfd71,...` 返回统一 `report.json`；节点故障、插件不可用、工具缺失、编译失败、忙状态能被清晰区分；清理后仓库干净、无残留临时目录 |

---

## 6. 证据索引（真实读取文件）

- `scripts/build-remote-first.mjs`（优先级排序、Fail-Closed、probeNode、lwt-rb 调用）
- `scripts/remote-build-nodes.json`（节点与标签、默认启用状态）
- `scripts/accept-remote-build-e2e.mjs`（E2E 临时资源、direct_tar/git_patch、清理）
- `scripts/check-remote-build-guard.cjs`、`.claude/settings.json`、`scripts/verify-fast.mjs`、`tests/frontend/remote-build-policy.test.mjs`（门禁与测试）
- `plugins/remote-build/README.md`、`plugins/remote-build/SKILL.md`、`plugins/remote-build/plugin.json`（能力边界、清单、构建方式）
- `plugins/remote-build/go.mod`（现有 Go 依赖与版本）
- `plugins/remote-build/internal/model/types.go`（`BuildJob`、`HostProbeResult`、`ArtifactEntry`、`BaselineStats`）
- `plugins/remote-build/internal/store/store.go`（持久化、原子写、NDJSON、并发锁）
- `plugins/remote-build/internal/runner/runner.go`（阶段计时、emit 脱敏、ProbeHost、GC、超时/取消、finalize）
- `plugins/remote-build/internal/wrapper/script.go`（远端目录布局、预检工具链、wrapper、PollScript、CancelScript、GcScript）
- `plugins/remote-build/internal/anomaly/anomaly.go`（ANSI 清洗、Scrubber、错误分类）
- `plugins/remote-build/internal/server/server.go`、`cmd/lwt-rb/main.go`（API 路由、CLI 能力）
- `scripts/acceptance-cases.json`（RB-01~RB-04 验收用例）
- `.gitignore`（`artifacts/` 已忽略）

---

## 7. 尚未验证事项（需在落地阶段实测确认）

1. `dev70`（musl/Alpine）与 `pfd71` 等节点上 `dotnet` 离线最小工程构建是否需要 NuGet 网络/缓存；若不支持，需在快速测试中自动降级为 `probe_only`（本方案已设计降级）。
2. 各节点是否允许读取 `/sys/fs/cgroup`（cgroup v2 字段可用性）以及 `memory.peak`、`io.stat` 是否存在；远端 wrapper 需按节点实测回退。
3. `remote-build` 插件所在容器/宿主机对远端目标节点的权限边界与网络命名空间差异（尤其 `host_broker`/`managed_node` 后端下 `remoteBaseDir` 的实际位置与 GC 行为）。
4. 现有远端 `build.log` 在长时间构建中的实际体积分布，用于确定 P1 日志截断阈值与归档格式。
5. 快速测试采用“固定 smoke 项目”还是“每轮临时项目”取决于远端工作区清理能力与节点 GC 策略，需与节点实际 `keepLastN/maxAgeDays` 配置核对后定稿。
