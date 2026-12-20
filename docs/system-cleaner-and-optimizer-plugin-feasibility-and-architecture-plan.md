# 系统清理与优化插件（`system-cleaner`）可行性调研与架构方案

> **文档状态**：P0 + P1 + 宿主机只读辅助脚本已全部落地并完成单测与端到端验证
> **制定日期**：2026-12-20
> **目标仓库**：`WebToolForLinux`（.NET 10 Native AOT 宿主 + Go/Bash 原生插件生态）
> **插件路径**：[`plugins/system-cleaner/`](../plugins/system-cleaner/)
> **默认端口**：`18109`（`portConflictPolicy: "avoid"`）

---

## 0. 已确认决策与核心结论

**结论：高度可行。** 新建**完全解耦、零外部依赖的纯 Go 常驻原生插件 `system-cleaner`**（`CGO_ENABLED=0`），遵循 `net-doctor` 的 `plugin.json` v3 与工程范式，不修改 .NET 10 Native AOT 主程序，也不与 `docker-storage-guard` / `disk-explorer` 产生代码耦合。

### 已确认设计决策

| # | 决策项 | 确认结论 |
| :--- | :--- | :--- |
| 1 | 文档与插件位置 | **统一放入 `WebToolForLinux` 源码仓库**：本文档置于 `docs/`，插件置于 `plugins/system-cleaner/` |
| 2 | 与现有插件关系 | **完全解耦**：独立实现纯 Go Docker Unix Socket 只读审计与按需 Prune、能力自省与扫描，不依赖、不替代、不修改 `docker-storage-guard` 或 `disk-explorer` |
| 3 | 历史归档与大备份 | **不做内置自动迁移**：仅识别候选目录/大文件及当前可写挂载盘（如剩余空间充裕的 CIFS/NAS），**给出引导信息与参考命令，由用户自行选择目标并执行** |
| 4 | 冲突文件与旧备份 | **引导用户选择**：如 `*.sync-conflict-*`、历史备份、`bin`/`obj`/`.artifacts` 等一律划入「待用户决策」级别（`review` / `guide`），附带证据与风险说明，不静默升级为自动删除 |

---

## 1. 现场真实痛点取证（2026-12-20 实测）

当前运行环境根盘 `/dev/sda1`（124G）已用 **104G（89%）**，仅剩 **14G**（ext4 另预留约 6G），Inodes 仅用 18%。容器内可见本地目录约 **61G**，其余 **~43G** 位于宿主机不可见范围（如 `/var/lib/docker` 等）；另有 4 个 CIFS 网络挂载不占本地盘（其中可写 `TempFileBig` 可用 **2.3T**，`BackUp/Core` 可用 **107G**）。

典型常规问题分布如下：

| 问题域 | 本机实测典型占用 | 预计影响 | 处理策略（按决策） |
| :--- | :--- |---:| :--- |
| **多处分散 npm 缓存** | `paseo` 1.6G、`cloudcli` 1.4G、`/root` 1.4G、`lwt/home` 478M、`dsh` 344M+100M（共 6 处） | **~5.3G** | `safe`（纯下载缓存，可按需清理）+ 治理建议 |
| **Go 构建缓存** | `sf_data/_xdg/cache/go-build` 2.6G、`/root/.cache/go-build` 103M | **~2.7G** | `safe`（按需清理） |
| **NuGet 缓存** | `http-cache` 970M（纯下载缓存）；`packages` 5.7G、`sf_data/_xdg/data/NuGet` 676M | **~1.0G / ~6.4G** | `http-cache` 为 `safe`；已解压包为 `review` |
| **mise / 临时残留** | `sf_data/_mise/cache/downloads-cas` 423M、`/root/.codex/.tmp` 120M、`/tmp` 341M | **~0.8G+** | `safe`（超期 `/tmp` 为 `review`） |
| **崩溃转储（core dump）** | `LinuxWebTool.WebHost/core` **323M** | **~0.3G** | `review`（校验 ELF header，引导用户确认） |
| **冲突副本与扫描残留** | `kuma.sync-conflict-*.db` **434M**、`E_full.csv` **303M**、`lwt-acc-backup-*` **234M** | **~1.0G** | `review`（展示证据，引导用户自行选择保留/删除） |
| **研发构建产物（`kondo` 模式）** | `ReferenceRAG`、`WebToolForLinux`（含 AOT `.o` 433M）、`MobileTool/.artifacts`、`自选DNS`、`mediary-scout/node_modules` | **~5.0G+** | `review`（校验同级项目文件，引导用户按需清理） |
| **历史归档与大备份** | `/var/docker/save/OldSave` **6.8G**、`/data/lwt/workhadarchives` **2.7G** | **~9.5G** | **`guide`（不自动迁移，只识别并引导用户自选目标执行）** |
| **多版本 AI/CLI 运行时** | `cloudcli/.codex` 与 `/root/.codex` 并存 `0.178.0`/`0.179.0`（单个 ~295M） | **~0.3G+** | `review`（提示保留最新版，由用户决策） |
| **硬链接误判陷阱** | `/root/.local/lib/.../claude` 与 `bin/claude.exe` 同 inode（`2790922`） | **0** | 内置 `(Dev, Ino)` 硬链接去重，避免虚高估算 |
| **宿主机不可见差额** | `104G - 61G ≈ 43G` | 待宿主排查 | Docker Socket 直连审计 + 给出宿主机排查命令 |

---

## 2. 现有基础设施与第三方库复用评估

### 2.1 WebToolForLinux 现有资产评估（只借鉴模式，保持解耦）

| 现有组件 | 已有能力 | 本插件复用/解耦策略 | 已知现实约束 |
| :--- | :--- | :--- | :--- |
| `plugins/net-doctor` | `plugin.json` v3（`ingress`/`subpath_proxy`/`customActions`/`probes`/`resources`）；纯 Go Unix Socket Docker 客户端；`notify-center` 互调客户端；低频冷却去重 `monitor` | **复用架构范式与代码模式**（独立零依赖实现，不 cross-import） | 保持各自独立演进 |
| `plugins/disk-explorer` | FastWalk、FSM 长任务状态机与取消、SSE 进度流、跨挂载隔离 | 仅借鉴 FSM + `oneFileSystem` 设计；**不直接耦合调用** | `disk-explorer` 仅凭 `os.Stat("/proc/1/ns/mnt")` 判断宿主穿透，未校验是否共享宿主 PID 命名空间；**`system-cleaner` 内置修正检测** |
| `plugins/docker-storage-guard` | Bash OneShot，`status`/`optimize`/`prune_*` 动作语义 | **完全解耦**：不依赖其脚本，也不替换它 | 该插件强依赖容器内 `docker` CLI；实测本机无 CLI（但挂载了 `/run/docker.sock`） |
| `plugins/notify-center` | `/api/Plugins/Invoke` 互调告警、去重键与严重级别 | 仅通过可选环境变量（`LWT_HOST_INTERNAL_URL` + `LWT_INTERNAL_SECRET`）做松耦合通知 | 未配置时优雅降级，不影响本地运行 |
| 宿主 `DockerEngineAdapter.DiskAndPrune.cs` | Unix Socket + `System.Text.Json` SourceGen（`GetDiskUsageAsync` / `PruneAsync`） | 插件自身独立直连 `/run/docker.sock`，保证 CLI 独立可运行、不绑宿主私有接口 | — |
| 宿主 `SystemStatusDiskStore.cs` / `Quartz` | 磁盘历史快照与定时任务 | 插件使用自有 `storage/` JSON/JSONL 文件与轻量巡检协程，零数据库依赖 | — |
| `_runtime/build-native-plugins.sh` | 自动发现 `runtime: "native"` + `go.mod` + `cmd/<id>` 并静态编译 | **直接复用统一构建管线** | 零外部依赖 `go.mod` 会每次从源码洁净编译 |

### 2.2 第三方库选型（零/轻依赖优先）

| 能力层 | 推荐选型 | 依赖代价 | 理由 | 否决方案 |
| :--- | :--- | :--- | :--- | :--- |
| HTTP / SSE / 路由 | Go 标准库 `net/http`（Go 1.24 路由匹配） | **零依赖** | 与 `net-doctor` 一致，二进制小且编译快 | 否决 Gin/Echo/Fiber |
| Docker Engine API | `net/http` + `net.Dial("unix", ...)` | **零依赖** | `/version`、`/system/df`、`/*/prune` 均为简单 REST，且容器无 `docker` CLI 时仍可工作 | 否决 `github.com/moby/moby/client`（传递依赖重、体积膨胀） |
| 遍历与精确容量统计 | `os.ReadDir` + `syscall.Stat_t` + `syscall.Statfs_t` | **零依赖** | 原生支持 `(Dev, Ino)` 硬链接去重、实际块大小（`Blocks*512`）、跨挂载隔离 | 否决只用 `FileInfo.Size()` |
| 声明式规则引擎 | 内嵌 `embed` + `encoding/json` | **零依赖** | 易审计、易前端渲染与覆写 | 否决 XML/Lua/Python 脚本引擎 |
| 重复文件哈希（P2 可选） | `crypto/sha256`（标准库）或按需 `xxhash`/`blake3` | 零或极轻 | 先按 size + 头尾 4KB 采样，极少数候选才全量哈希 | P0 暂不引入 |

---

## 3. 业界主流方案对比

| 工具 / 方案 | 技术栈与定位 | 值得借鉴的设计 | 本插件差异化定位 |
| :--- | :--- | :--- | :--- |
| **BleachBit** | Python 桌面/CLI 清理器 | **CleanerML 声明式规则**（规则与引擎解耦、支持 delete/truncate） | 零重依赖 Go 常驻服务 + Web 控制台 + 研发/Docker/AI 工具视角 |
| **rmlint** | C 文件系统 lint | **Dry-Run 先生成可审计清单/脚本再执行**的安全哲学 | 将「清单预览 → 确认执行」原生产品化为 HTTP Plan-Then-Apply |
| **Czkawka / Krokiet** | Rust 去重/垃圾扫描 | 多阶段预筛选（大小 → 部分哈希 → 全哈希） | P2 按需引入，P0 聚焦高确定性常规问题 |
| **kondo / npkill** | Rust / Node 研发产物清理 | **项目根特征校验**（确认同级存在 `*.csproj`/`package.json`/`Cargo.toml` 才视为可重建产物） | 多生态统一规则 + 可视化引导用户勾选 |
| **gdu / dua-cli / ncdu** | Go / Rust / C 占用导航 | 并发扫描、**实际块占用 vs 表观大小** | 本插件不做通用 Treemap，聚焦问题识别与按需优化 |
| **duf** | Go 现代 `df` 替代 | 按本地/网络/虚拟挂载分组展示 | 融入能力自省与可写目标盘提示（仅引导，不自动迁移） |
| **tw93/Mole (`mo`)** | macOS/Windows 一体化清理 | 覆盖 **AI CLI/工具缓存与旧版本** | 适配 Linux 服务器与容器环境 |
| **systemd-tmpfiles** | OS 原生临时文件治理 | 按修改年龄（`minAgeDays`）判定超期 | 无 systemd 依赖（兼容 Alpine/Unraid/精简容器） |
| **Kubelet Image GC** | K8s 内置回收 | **高低水位线滞回**避免临界告警抖动 | 用于定时只读巡检告警（默认关闭，不无人值守删除） |

---

## 4. 核心架构设计（P0 已落地范围 + 演进）

```mermaid
flowchart TB
  subgraph UI["前端控制台 (Vanilla ESM)"]
    Dash["空间总览 / 水位线 / 宿主机差额提示"]
    List["发现清单 (按分类 & 风险筛选, 用户自主勾选)"]
    Guide["引导建议 (归档目标推荐 / 参考命令 / 治理提示)"]
    Plan["Dry-Run 计划确认 & 执行日志"]
  end

  subgraph Plugin["plugins/system-cleaner (纯 Go, 127.0.0.1:18109)"]
    Srv["HTTP API (ingress subpath_proxy)"]
    Caps["能力自省 (挂载拓扑 / PID ns 严格校验 / docker.sock / 可写盘)"]
    Rules["声明式规则引擎 (内嵌 rules.json)"]
    Scan["并发扫描与分析引擎 (inode 去重 / 块大小 / kondo 特征校验)"]
    Docker["独立纯 Go Docker Socket 客户端 (/system/df + 按需 Prune)"]
    PlanExec["Plan-Then-Apply 执行器 (planId + argsHash + TTL + 黑名单 + TOCTOU)"]
    Store["本地状态与审计日志 (storage/audit.jsonl + 历史快照)"]
    Mon["可选定时巡检器 (默认关闭, 高低水位线+冷却 -> notify-center)"]
  end

  UI --> Srv
  Srv --> Caps & Rules & Scan & Docker & PlanExec & Store & Mon
```

### 4.1 四级风险与交互语义

| 风险级别 | 含义 | 默认勾选 | 插件行为 |
| :--- | :--- | :---: | :--- |
| **`safe`** | 纯可重新下载缓存（npm `_cacache`、Go 构建缓存、NuGet `http-cache`、`mise` 下载缓存、`.codex/.tmp`） | 可快捷全选 | 经 Dry-Run 计划确认后执行删除 |
| **`review`** | 需用户判断的残留或可重建产物（`bin`/`obj`/`.artifacts`/`node_modules`、`core` 转储、`*.sync-conflict-*`、超期备份、旧版工具二进制、Docker 虚悬/停止容器） | **否** | 展示证据、mtime、风险说明，**由用户逐项勾选决策** |
| **`guide`** | 历史归档与大备份目录（如 `OldSave`、`workhadarchives`、大体积历史 CSV） | 不可直接删除 | **仅识别并引导**：展示当前可写挂载盘（如 `TempFileBig` 可用空间）与复制/移动参考命令，**由用户自行选择目标并执行** |
| **`info`** | 结构性治理建议（多处缓存分散、宿主机不可见差额、硬链接去重说明） | — | 只读提示与一键复制排查命令 |

### 4.2 核心安全护栏

1. **硬编码保护路径黑名单**：禁止操作 `/`、`/proc`、`/sys`、`/dev`、`/boot`、`/etc`、`/usr`、`/lib`、`/bin`、`/sbin`、`/var/lib/docker`（仅允许官方 API）、`/app/data/plugins` 及含 `/.git/` 的路径。
2. **跨挂载点隔离（`xdev`）**：基于 `syscall.Stat_t.Dev` 校验，扫描与删除绝不跨越进入 CIFS/NFS 网络盘。
3. **硬链接与实际块去重**：统计每项与全局计划时按 `(Dev, Ino)` 去重，使用 `Blocks * 512` 估算真实释放量；若某个文件存在多条硬链接且仅选中其一，会在计划中明确标注。
4. **Plan-Then-Apply + 防 TOCTOU**：
   - 生成计划时绑定 `planId`、`argsHash`、10 分钟 TTL 与精确目标列表；
   - 执行前重新执行 `os.Lstat` 校验目标非软链、路径规范化后仍在允许范围、非黑名单。
5. **不做静默后台删除**：定时巡检默认关闭；即便开启，也只做只读扫描并经 `notify-center` 推送高低水位线告警。

### 4.3 能力自省与宿主视角修正

修正 `disk-explorer` 仅看 `/proc/1/ns/mnt` 的盲区：
- 结合 `/.dockerenv`、`/proc/self/cgroup`、`/proc/1/cmdline` 与 `/proc/self/status`（`NSpid` 等）判定是否共享宿主 PID 命名空间；
- 当确认处于独立容器 PID 命名空间时，明确展示「**容器视角**：根盘已用 X，容器内可见约 Y，宿主机不可见差额约 Z」，并附带宿主机排查命令一键复制。

---

## 5. 目录结构与接口清单

```text
plugins/system-cleaner/
├── plugin.json                      # v3 清单（Resident / native / go / 18109 / ingress）
├── go.mod                           # 零外部依赖（go 1.24）
├── README.md
├── cmd/system-cleaner/main.go       # 子命令：serve | capabilities | scan | docker-audit
├── internal/
│   ├── model/types.go               # 统一领域模型（Capability / Finding / Plan / Audit / Rule）
│   ├── capabilities/detector.go     # 挂载拓扑、严格 PID ns 校验、docker.sock、可写参考盘
│   ├── dockerclient/client.go       # 独立纯 Go Unix Socket Docker Engine 客户端
│   ├── rules/defaults.go            # 内嵌声明式规则集（支持用户覆写 JSON）
│   ├── scanner/engine.go            # 多域扫描器 + 硬链接去重 + kondo 项目根特征校验
│   ├── planner/planner.go           # Dry-Run 计划生成器 + 保护路径/TOCTOU/安全执行器
│   ├── store/store.go               # 审计日志 (audit.jsonl)、历史扫描与规则覆写存储
│   ├── notify/client.go             # 可选 notify-center 互调通知客户端
│   ├── monitor/monitor.go           # 默认关闭的高低水位线定时只读巡检器
│   └── server/server.go             # HTTP REST API + 静态 UI 托管
└── ui/
    ├── index.html
    ├── style.css
    └── app.js                       # 零构建 Vanilla ESM 控制台
```

### 核心 API

- `GET /health`：健康检查
- `GET /api/capabilities`：环境能力、挂载分组（本地盘 vs 可写引导盘）、Docker 连通性与宿主视角说明
- `GET /api/rules` / `PUT /api/rules`：查看/启停规则与阈值（`minAgeDays` 等）
- `POST /api/scans` / `GET /api/scans/latest` / `GET /api/scans/{id}`：发起与查询扫描
- `GET /api/docker/audit`：纯 Go 直连 `/run/docker.sock` 的空间分类审计
- `POST /api/plans` / `POST /api/plans/{id}/apply`：生成 Dry-Run 计划与确认执行（`guide` 与 `info` 类条目拒绝进入删除计划）
- `POST /api/docker/prune`：按用户选择类型（`dangling_images` / `build_cache` / `stopped_containers`）执行 Docker Prune（带显式确认）
- `GET /api/history`：历史扫描与清理审计记录
- `GET / PUT /api/monitor`：定时只读巡检与水位线告警配置

---

## 6. 演进路线图与验收标准

| 阶段 | 内容 | 状态 |
| :--- | :--- | :--- |
| **P0（已完成）** | 独立插件骨架、能力自省（修正 PID ns 判定）、声明式规则引擎、硬链接去重扫描、Docker Socket 只读审计 + 按需安全 Prune、Dry-Run Plan-Then-Apply 执行器、`guide` 多目标盘切换 + 一键复制、审计日志、定时只读巡检（默认关）+ `notify-center` 适配、Web UI 与 CLI | ✅ 全包单测与本机实测通过 |
| **P1（已完成）** | 异步扫描 + SSE 实时进度流与取消按钮、规则编辑器增强（`customRoots` + 恢复默认）、两阶段 SHA-256 重复大文件检测（只读供用户自选）、`GET /api/scans/{id}`、`POST /api/alerts/test` | ✅ 已落地并验证 |
| **P2（按需部分落地）** | 宿主机只读辅助探针脚本 [`plugins/system-cleaner/scripts/host-inspect.sh`](../plugins/system-cleaner/scripts/host-inspect.sh) 已交付；平台级通用高危确认令牌契约留待多插件共性需求出现时再评估下沉宿主 | ✅ 脚本已交付 |
