# 远程构建插件（`remote-build`）可行性调研、缺口分析与架构方案

> **文档状态**：P0 + P1 + P2 + Docker 增强 + Agent-First & 人类可观察性审计修复已全部落地并验证  
> **核心定位**：**Agent 优先使用（MCP + 幂等 + 精简 digest + 长轮询 + 产物透传），同时保留完整人类实时观察与干预能力**  
> **制定日期**：2026-12-20  
> **目标仓库**：`WebToolForLinux`（.NET 10 Native AOT 宿主 + Go/Bash 原生插件生态）  
> **插件路径**：[`plugins/remote-build/`](../plugins/remote-build/)  
> **默认端口**：`18110`（`portConflictPolicy: "avoid"`）  
> **已确认默认产物策略**：`remote_only`（产物仅保留在远程构建机，不回写本地源码树）  
> **关联文档**：[插件开发全景规范](plugin-development-guide/README.md) · [插件开发经验与平台能力缺口](plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md) · [快速部署磁盘暴涨根因调研与治理](fast-deploy-disk-surge-investigation-and-solution-plan.md) · [system-cleaner 调研与架构方案](system-cleaner-and-optimizer-plugin-feasibility-and-architecture-plan.md)

---

## 0. 核心结论与决策摘要

**结论：高度可行（推荐以纯 Go 常驻原生插件落地，零/极轻依赖，P0 不侵入宿主 C# 代码）。**

本项目自身其实已经在 [`scripts/deploy-remote.ps1`](../scripts/deploy-remote.ps1)（`Direct` 工作区流式打包 + 远程增量构建）与 [`scripts/hot-update-bundle.mjs`](../scripts/hot-update-bundle.mjs) 中验证了「源码远程构建、本地保持干净」的核心闭环。将其抽象为一个面向多项目、多语言、多远端主机的统一 LWT 插件 **`remote-build`**，不仅完全可行，而且能最大化复用平台现有的通知中心、加密配置集、SSE 子路径反代、安全脱敏与插件自举构建体系。

| 评估维度 | 结论 | 关键依据 |
| :--- | :--- | :--- |
| **技术可行性** | **高** | 宿主已具备 `subpath_proxy` 无缓冲透传、`notify-center` 互调、`SharedEnvProfiles v2` 加密凭据、Go 原生插件自动编译管线 |
| **推荐实现形态** | **Go 常驻原生插件**（`CGO_ENABLED=0`） | 与 `notify-center`、`net-doctor`、`system-cleaner`、`container-ssh`、`tool-manager` 保持一致；跨平台静态 ELF、低内存、启动快 |
| **最小侵入边界** | **P0 零 C# 宿主改造** | 唯一必需联动配置是在实现期将 `"remote-build"` 加入 `plugins/notify-center/plugin.json` 的 `security.allowedCallers`；其余平台增强均列为可选后续项，动手前需用户确认 |
| **核心风险与缺口** | **中（可通过设计闭环）** | 最大盲区集中在：**同步删除语义与陈旧文件残留、产物回传反污染本地源码、静默构建触发 YARP 100s 空闲断流、远端孤儿进程取消、无界缓存撑爆远端磁盘、SSH 主机与凭据隔离**（详见第 3 节） |

---

## 1. 需求背景与问题边界

### 1.1 用户原始诉求

1. **避免本地开发污染**：本地执行构建会产生中间产物（`bin/`、`obj/`、`*.o`、`target/`、`dist/`、`__pycache__/`）与庞大依赖目录（`node_modules/`、`.venv/`、NuGet/Go 缓存），污染源码树并占用本地磁盘。
2. **远程设备执行构建**：通过插件将源码发送至远程设备完成依赖还原、编译、测试或打包。
3. **实时观察进度与状态**：构建期间能够实时查看阶段状态、耗时与日志流。
4. **异常自动报告**：构建失败、超时、磁盘不足、环境异常等情况自动触发结构化告警报告。

### 1.2 边界澄清（明确「做什么」与「不做什么」）

| 属于本插件范围 | 不属于本插件范围（避免过度设计） |
| :--- | :--- |
| 面向单机/多台 Linux 远端构建主机的源码同步、构建编排与隔离 | 不替代企业级 Kubernetes 开发闭环（Tilt / DevSpace） |
| 支持脏工作区（WIP 未提交修改）的即时远程验证与构建 | 不替代基于 Git Push 的完整团队 CI/CD 平台（GitHub Actions / Gitea Actions） |
| 分阶段状态机、实时日志流（断线续看）、结构化异常分类与通知 | 不内置重型分布式编译器集群（Bazel RBE / distcc） |
| 可选产物拉取至**独立隔离目录**（默认不回写本地源码树） | 不在插件内自建消息推送通道（统一复用 `notify-center`） |

---

## 2. 现有基础设施复用评估（含源码级核查）

本节基于对当前仓库源码与容器运行环境的真实核查，严格区分「可直接复用」「仅可借鉴模式」「存在平台缺口/硬约束」。

### 2.1 LWT 现有资产复用矩阵

| 现有资产 / 源码位置 | 已有能力 | 复用策略 | 已核实的现实约束 / 缺口 |
| :--- | :--- | :--- | :--- |
| **`plugins/notify-center`**（端口 `18102`） | 统一多渠道告警（Webhook / PushPlus / Bark / ntfy / Gotify / 企微 / 钉钉 / 飞书 / MQTT / 收件箱 SSE / MCP 工具），支持 `dedupeKey`、`severity`、`tags` | **直接复用**（参照 [`plugins/net-doctor/internal/notify/client.go`](../plugins/net-doctor/internal/notify/client.go) 调用 `POST ${LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke`） | 当前 [`plugins/notify-center/plugin.json`](../plugins/notify-center/plugin.json) 的 `security.allowedCallers` 含 18 个插件，**尚不含 `remote-build`**，落地时需加入 |
| **`SharedEnvProfiles v2`**（[`PluginManager.EnvProfiles.cs`](../src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.EnvProfiles.cs)） | AES-256-GCM 加密落盘（0600）、`allowedPlugins` 最小权限授权、自动登记 `SecretScrubber`、`SecretDenyList` 隔离 AI 对话插件 | **直接复用**（托管私库 Token、Registry 凭据、构建代理变量及可选 SSH 密钥） | 配置集默认 `allowedPlugins=[]`，需显式授权 `remote-build`；环境变量长度上限 `8192`（超大私钥若超限应走受保护文件存储） |
| **子路径反代与 SSE 透传**（[`PluginSubpathForwarder.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs)） | 已全局写死 `AllowResponseBuffering = false`，SSE 可实时逐块透传；自动隔离与注入 `X-LWT-*` 内部头 | **直接复用** | **核实缺口**：<br>1. [`PluginIngressModels.cs`](../src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginIngressModels.cs) 中 `IngressTransportConfig.BufferPolicy`（`unbuffered`）字段尚未在 `WebHost/Features/Plugins/` 中消费；<br>2. YARP `ForwarderRequestConfig.ActivityTimeout` 未显式覆盖（沿用默认 **100 秒**），**静默构建超过 100 秒会导致 SSE 断流** |
| **宿主 `RemoteHosts`**（[`RemoteHostsController.cs`](../src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostsController.cs)、[`SshHostAdapter.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshHostAdapter.cs)） | 基于 `SSH.NET 2026.0.0` 管理远程主机、AES-GCM 凭据加密、指纹探测、SFTP/SSH 降级文件系统、远程终端会话 | **P0 独立配置；P1/P2 建议平台代理复用** | **核实缺口**：[`PluginsController.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs) 对插件仅开放 `POST /api/Plugins/Invoke`（插件互调），**插件无法直接读取 `/api/RemoteHosts` 或解密主机凭据**；且出于安全考虑，不应直接向插件下发宿主私钥明文，若要复用应由宿主提供「受控 SSH 会话/执行代理」 |
| **宿主 `Nodes` 多节点框架**（[`NodeOpsService.cs`](../src/LinuxWebTool.WebHost/Features/Nodes/NodeOpsService.cs)、[`NodesController.cs`](../src/LinuxWebTool.WebHost/Features/Nodes/NodesController.cs)） | 基于 `/_agent/invoke/` 管理同生态 LWT 节点（如开发节点间互联） | **P2 可选第二执行后端** | 仅适用于运行了 LWT Agent 的节点；无法覆盖普通裸机/VM 构建机 |
| **`BackupSync` 排除与嗅探引擎**（[`GitignoreRuleSet.cs`](../src/LinuxWebTool.Infrastructure/Features/BackupSync/Exclusions/Gitignore/GitignoreRuleSet.cs)、[`ExcludeDetectionPipeline.cs`](../src/LinuxWebTool.Infrastructure/Features/BackupSync/Exclusions/ExcludeDetectionPipeline.cs)） | 完整 `.gitignore` 语义（last-match-wins、父目录排除后子级 `!` 不复活、路径穿越校验）及 `.NET`/`Node`/`Python`/`VCS` 嗅探预设 | **算法与预设复用**（Go 侧同步核心规则与共享测试向量） | 宿主为 C# 程序集，Go 插件无法直接 import |
| **终端净化与密钥脱敏**（[`AnsiOutputSanitizer.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/AnsiOutputSanitizer.cs)、[`SecretScrubber.cs`](../src/LinuxWebTool.Infrastructure/Features/Security/SecretScrubber.cs)） | OSC/CSI/`]133;` 语义序列清洗；有界（512 条）、按长度降序的密钥脱敏 | **直接移植逻辑模式**（Go ~100 行零依赖实现） | 必须应用于 SSE 摘要、落盘日志及发送给 `notify-center` 的报告正文 |
| **宿主 `Workflows`**（[`WorkflowDagValidator.cs`](../src/LinuxWebTool.Infrastructure/Features/Workflows/WorkflowDagValidator.cs)、[`WorkflowServiceActivities.cs`](../src/LinuxWebTool.Infrastructure/Features/Workflows/Adapters/WorkflowServiceActivities.cs)） | `extension`/`worker`/`notify` 活动编排、Tarjan SCC 判环 | **P1 对接**：导出 `interface.services` 与 `customActions` 供工作流触发 | 需注意平台自定义动作 **30s 超时**，工作流触发应返回 `jobId` 并异步轮询 |
| **原生构建与插件范式**（`_runtime/build-native-plugins.sh`、`plugins/disk-explorer`、`plugins/system-cleaner`、`plugins/net-doctor`） | Go 静态 ELF 自动编译、FSM 长任务状态机、Dry-Run Plan-Then-Apply、低频冷却去重巡检 | **直接复用工程范式** | 注意运行目录与代码目录分离（`/app/data/plugins/<id>` vs `/app/plugins/<id>`） |
| **宿主部署实战经验**（[`fast-deploy-disk-surge-investigation-and-solution-plan.md`](fast-deploy-disk-surge-investigation-and-solution-plan.md)） | 记录了无界 Docker BuildKit 缓存与虚悬镜像导致根盘 6 小时内 **45% → 64%** 单调暴涨的真实故障 | **直接转化为硬设计约束** | 远端构建机必须内置磁盘预检、缓存上限/TTL GC 与产物保留策略 |

### 2.2 运行环境工具链核查（关键约束）

通过核查 [`Dockerfile`](../Dockerfile)（Alpine 官方镜像）、[`Dockerfile.prodfordev`](../Dockerfile.prodfordev)（Ubuntu 24.04）及当前工作容器实测：

| 工具 | Alpine 官方镜像 (`Dockerfile`) | Ubuntu 开发站镜像 (`Dockerfile.prodfordev`) | 当前容器 `which` 实测 | 对传输方案的影响 |
| :--- | :---: | :---: | :---: | :--- |
| `tar` / `gzip` | ✅ | ✅ | ✅ `/usr/bin/tar`, `/usr/bin/gzip` | **可作为零依赖通用基线** |
| `ssh` (`openssh-client`) | ✅ | ✅ | ✅ `/usr/bin/ssh` | 可直接可用，支持 `~/.ssh/config` 与 `ProxyJump` |
| `git` | ✅ | ✅ | ✅ `/usr/bin/git` | 可利用 `git ls-files` 获取精确忽略清单 |
| `go` / `node` | ❌（运行时精简镜像） | ✅ | ✅ Go / Node | 再次证明插件必须预编译静态 ELF，且**远端能力必须按需探测** |
| `xz` (`xz-utils`) | ❌ | ✅ | — | 不可强制依赖 |
| `rsync` / `zstd` | ❌ | ❌ | ❌ 缺失 | **严禁作为硬依赖**，仅可作为检测到双端安装后的可选加速通道 |
| `docker` CLI | ❌ | ❌ | ❌ 缺失 | 如需对接远端 BuildKit/Docker，应走 SSH 远端命令或 Docker Socket，不可假设本机存在 CLI |

### 2.3 平台强加的运行时硬约束

参照 [插件开发经验与平台能力缺口 §3.3](plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)：
- 插件自定义动作（`customActions`）平台超时：**30 秒**；
- 启动就绪探针（`probes`）超时：**15 秒**（失败标记 `Degraded` 且不自动重启）；
- 数据/状态持久化红线（Golden Rule #17）：必须写入 `LWT_STATE_DIR`（`storage/`），禁止写入 `LWT_CODE_DIR`。

**推论**：所有同步、预检、远程构建、清理动作均**必须异步化**（提交即返回 `jobId`，通过轮询或 SSE 获取状态与日志）。

---

## 3. 功能与逻辑欠缺深度分析（8 大盲区）

原始设想（「插件远程构建源码 + 实时进度状态 + 异常自动报告」）方向正确，但从工程落地视角看，存在以下 **8 类关键功能或逻辑欠缺**，若不在设计阶段闭环，上线后极易出现隐性污染、断流丢日志或告警风暴：

### 3.1 源码同步语义与双向污染盲区
- **问题 1：仅靠 `.gitignore` 既可能「漏排」也可能「误排」**
  - *漏排风险*：未被 `.gitignore` 覆盖的本地私钥、`.env`、IDE 临时文件、`env/.envprod`、`env/.envdev` 可能被误传至远端构建机，造成凭据泄露。
  - *误排风险*：构建版本号脚本常依赖 `.git`（如 `git rev-parse --short HEAD`），若粗暴剔除 `.git` 会导致构建失败或版本信息变 `unknown`；离线环境亦可能需要携带 vendored 依赖。
- **问题 2：叠加解压会产生「幽灵陈旧文件」**
  - 若每次只执行 `tar -xzf - -C <src>`，本地已删除或重命名的源码文件仍留在远端，可能继续被 `dotnet build` / `go build` / `tsc` 编译进产物，引发「本地正常、远端诡异报错或旧代码复活」。
  - *对策*：P0 默认对每次构建的 `src/` 目录执行洁净切换（临时解包目录 + 原子替换，或基于文件清单差集删除）；P1 支持基于内容哈希的增量镜像同步，且严格避免误删独立放置的 `cache/` 目录。
- **问题 3：跨平台换行符、权限位与软链安全**
  - Windows ↔ Linux 传输易混入 `\r\n` 导致远端 Shell 脚本报 `^M`；可执行位 `+x` 丢失；恶意或意外的绝对/越界软链（`../`、`/etc/passwd`）及 tar-slip 路径穿越必须在解包前拦截。
- **问题 4：同步期间本地文件并发修改（脏快照）**
  - 开发者边改代码边点构建，可能导致前半段文件是旧版、后半段是新版，产生难以复现的编译错误。需记录同步前后文件元数据快照或提示「检测到同步期间文件变化」。

### 3.2 「保持本地源码干净」与「产物回传」的逻辑悖论
- 原始设想未定义构建产物去向。如果构建完成后默认把产物拉回本地源码目录（如 `bin/`、`obj/`、`dist/`），就**违背了不污染本地源码的初衷**！
- *对策*：必须提供显式的产物策略枚举：
  - `remote_only`（默认推荐）：产物仅保留在远端 `out/<jobId>/`，支持在 UI 中下载或直接推送至远端/Registry；
  - `isolated_dir`：仅拉取清单声明的最终产物（附带 `SHA-256` 校验），写入**源码树之外的隔离目录**（如用户配置的 `artifactsRoot/<project>/<jobId>/`）；
  - `verify_only`：仅验证编译与单测，不落盘回传大体积产物。

### 3.3 远端环境隔离、依赖缓存与磁盘自愈缺口
- **问题 1：构建工作区必须「四区物理隔离」**
  - `src/`（临时同步源码，可随时清空重建）
  - `cache/`（跨构建复用的持久依赖缓存：`GOMODCACHE`/`GOCACHE`、`NUGET_PACKAGES`、`npm`/`pnpm` store、`CARGO_HOME`、BuildKit cache）
  - `out/<jobId>/`（不可变构建产物与校验清单）
  - `logs/<jobId>/`（原始流 + 结构化 NDJSON 事件日志）
- **问题 2：并发冲突**
  - 同一项目连续点两次构建，若共用同一远端目录会相互覆盖文件、争抢锁文件（如 `.nuget`、`Cargo.lock`）。必须支持按 `(hostId, projectId)` 串行排队或按 `jobId` 隔离 `src/` 目录并使用文件锁保护共享 `cache/`。
- **问题 3：远端工具链漂移与架构不匹配**
  - 未预检 SDK 版本（`.NET 10` vs `8`、`Go 1.24` vs `1.21`、glibc vs musl、`amd64` vs `arm64`）就先上传几百 MB 源码，失败反馈极慢。需前置轻量 `Preflight` 探针。
- **问题 4：远端磁盘爆满（吸取 LWT 自身教训）**
  - 必须执行构建前磁盘余量检查（`df -Pk`，默认低于阈值拒绝或告警）、按 `keepLastN / maxAgeDays / maxCacheBytes` 自动清理历史 `out/`、`logs/` 与过期 `src/`，并提供一键缓存 GC 接口。

### 3.4 实时进度与状态观测的语义与断线盲区
- **百分比进度陷阱**：通用命令（`go build`、`dotnet publish`、`make`）不输出统一百分比，硬凑假进度条会误导用户。
  - *对策*：采用「**确定性阶段状态机 + 可选工具链解析器**」双层模型：阶段层保证 100% 真实（同步字节/文件数、当前阶段耗时、历史平均对比）；日志解析层针对 `dotnet`/`go`/`docker buildkit`/`cargo`/`npm` 提取步骤数（如 `[5/12]`）与 warning/error 实时计数。
- **断线、刷新与静默超时**
  - 浏览器刷新或网络抖动若依赖纯内存管道会丢失历史日志；
  - 前文已核实 YARP 反代默认 `ActivityTimeout = 100s`，静默编译超过 100 秒必断 SSE。
  - *对策*：日志实时追加落盘 + 内存环形缓冲；SSE 支持 `Last-Event-ID` 断点补发；后端每 **15 秒** 发送 `: keepalive\n\n` 心跳；高频输出做 100–200ms 批量合包防浏览器卡死。
- **插件自身重启/热更导致任务失联**
  - 若 SSH 会话直接附着于插件进程，执行 `-HotUpdatePlugin remote-build` 会直接杀死正在运行的构建。
  - *对策*：**分离执行（Detached Mode）**——通过 `setsid nohup` 在远端拉起受控包装脚本，写入 `pid`/`pgid`、`status.json`、`build.log` 与 `exit.code`；插件重启后可重新附着并继续读取进度与结果。

### 3.5 取消操作与远端孤儿进程缺口
- 普通 `ssh` 断开或仅 `kill` 父 `sh` 进程，远端的 `dotnet` / `gcc` / `cargo` / `node` 子进程往往继续在后台满载消耗 CPU/内存。
- *对策*：远端包装脚本必须启用独立进程组（`setsid`），取消时先发送 `SIGTERM` 给整个进程组（`kill -TERM -$PGID`），宽限 5–10 秒后兜底 `SIGKILL`，并确认退出状态落盘。

### 3.6 异常自动报告的分类、降噪与脱敏缺口
- **仅看退出码 `!= 0` 远远不够**，需要细粒度的异常分类与差异化策略：
  | 异常类别 | 识别特征 | 是否告警 | 严重级别建议 |
  | :--- | :--- | :---: | :--- |
  | `cancelled_by_user` | 用户主动取消 | **否**（防误报） | `info`（仅审计日志） |
  | `preflight_error` | SSH 认证失败 / 缺 SDK / 磁盘预检不足 | 是 | `error` |
  | `sync_error` | 打包/传输中断 / 疑似超大上下文 / 越界阻断 | 是 | `error` |
  | `disk_full` | 输出含 `No space left on device` / `ENOSPC` | 是 | `critical` |
  | `oom_killed` | 退出码 `137` 或远端 cgroup/OOM 特征 | 是 | `critical` |
  | `compile_error` / `test_failure` | 非零退出且匹配编译器/测试失败特征 | 是 | `error` |
  | `timeout` / `hung_no_output` | 超过总预算或静默看门狗阈值 | 是 | `warning` / `error` |
  | `regression_warning` | 耗时超历史基线 2x 或警告数骤增 | 可选（默认关） | `warning` |
  | `build_recovered` | 连续失败后首次恢复成功 | 是（状态跃迁） | `info` |
- **防告警风暴**：使用 `dedupeKey = sha256(projectId + hostId + anomalyClass + normalizedSignature)` + 冷却窗口（如 15 分钟）调用 `notify-center`。
- **提取根因而非末尾噪音**：编译级联错误往往在**第一个 `error:`** 处最具诊断价值；报告应同时附带「首个关键错误上下文」+「末尾 20 行摘要」，而非只截最后 50 行。
- **报告脱敏**：发送前必须先经 ANSI/OSC 净化（防乱码），再经密钥脱敏器（剥离注入的 `env` 密钥、Bearer Token、`sk-*`、URL 内嵌密码、私钥头）。

### 3.7 安全性与凭据边界缺口
- **严禁盲目 `StrictHostKeyChecking=no`**：须支持主机指纹固定（`known_hosts` / 首次信任 TOFU + 变更强告警防 MITM）。
- **命令注入与任意提权防护**：项目配置中构建命令由管理员显式定义；传输层与路径参数严禁未经转义拼接进远端 Shell（路径经单引号严格转义或通过环境变量/Base64 传入远端包装脚本）。
- **非 root 专用构建用户**：文档与UI 引导用户为构建机配置低权限 `builder` 账号与限定 `remoteBaseDir`（如 `/var/lib/lwt-build`），禁止对根目录或系统目录执行清理操作。
- **本地敏感文件上传阻断**：内置默认拒绝规则（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`id_ed25519*`、`env/.envprod`、`env/.envdev` 等），首次同步强制提供 Dry-Run 预览（文件数、体积、最大 10 个文件、命中的敏感拦截项）。

### 3.8 可复现性与历史审计缺口
- 若无不可变运行快照，失败后很难排查「当时到底编了哪份代码、用了什么参数和 SDK」。
- 每次构建需持久化记录：`jobId`、项目/主机快照、Git HEAD + dirty 标记、同步树摘要（SHA-256）、远端工具链版本、各阶段耗时明细、退出码、产物 SHA-256 列表。

---

## 4. 业界主流方案对比与借鉴

| 方案 | 核心定位与同步模式 | 排除机制 | 实时进度/日志 | 异常告警 | 对本插件的优劣与借鉴点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Docker Buildx（Remote SSH Driver）** | 通过 SSH 连接远端 `buildkitd`，每次构建打包 context 传输并执行 Dockerfile | `.dockerignore` | BuildKit 实时输出（`--progress=plain`） | 无内置（需外接） | **优**：零额外控制面、缓存与 Secret/SSH 转发成熟；**劣**：强绑 Dockerfile，不适合直接运行裸编译/测试脚本。**借鉴**：context 打包、cache mount、secret/ssh 隔离 |
| **Mutagen** | 异步高频双向/单向文件同步引擎（支持 SSH / Docker / K8s） | 原生支持 `.gitignore` + 自定义忽略 | 同步状态流 | 无内置 | **优**：增量同步快、跨平台稳；**劣**：只同步文件，不管构建、产物与告警。**借鉴**：`.gitignore` 优先 + 仅传增量变更的演进路径 |
| **Tilt / DevSpace** | 面向 K8s 的本地-集群开发内循环编排 | `.dockerignore` / `.gitignore`（DevSpace 原生支持 `excludePaths`/`excludeFile`） | Web UI + 聚合日志流 | UI 状态提示 | **优**：内循环体验极佳；**劣**：强耦合 Kubernetes，对普通 Linux SSH 主机过重。**借鉴**：声明式项目配置文件与统一 UI 面板 |
| **Dagger** | 以真实语言 SDK（Go/Py/TS）编排 BuildKit LLB 管线 | 代码定义 + `.dockerignore` | TUI / Dagger Cloud 追踪 | 可在代码内接 Webhook | **优**：可组合性强、本地/远端引擎一致；**劣**：学习成本与抽象排障门槛较高。**借鉴**：P2 可将 Dagger/BuildKit 作为可选执行器 |
| **Earthly** | Dockerfile + Makefile 混合语法（Earthfile），底层基于 BuildKit | `.earthlyignore` | 分 target 实时流输出 | 依赖外部 CI | **优**：**以产物（artifact）为中心**提取文件而非只出镜像；**劣**：需维护新 DSL。**借鉴**：显式声明产物清单并按 `out/` 隔离提取 |
| **Bazel Remote Execution (RBE)** | 细粒度编译动作级 gRPC 分布式缓存与远程执行 | BUILD 显式声明输入 | 动作级进度 | 依赖平台集成 | **优**：超大型多语言 Monorepo 极限性能；**劣**：接入成本（BUILD 文件 + Buildbarn/BuildGrid 集群）极高。**借鉴**：不引入，仅保留其「输入摘要 + 缓存键」思想 |
| **GitHub Actions / Gitea / Woodpecker Runners** | Git Push 驱动的远程流水线执行器 | 仅拉取已提交 Git 树 | 分步折叠日志流 | 邮件/Webhook/状态徽章 | **优**：可复现性与审计极强；**劣**：无法方便快速地验证**未提交的 WIP 脏工作区**。**借鉴**：分阶段状态机、Secret 掩码、取消传播、历史审计 |
| **LWT 现有 `deploy-remote.ps1`** | 仓库专属的 PowerShell 远程打包部署脚本 | 硬编码排除规则 | 控制台实时输出 | 终端报错退出 | **优**：已验证 `Direct` 模式高效可行；**劣**：绑定单一仓库、无 Web UI、无多项目/并发管理、无自动告警。**定位**：`remote-build` 插件即将其通用化、服务化、可视化 |

**选型结论**：业界没有现成轻量工具同时满足「**支持未提交脏工作区 + 零 K8s 依赖 + 任意语言 SSH 远端构建 + 不污染本地源码 + LWT 原生 Web 控制台 + 复用 `notify-center` 自动告警**」。因此**自研薄编排插件 `remote-build` 并按需复用开源库/标准能力**是性价比最高的路线。

---

## 5. 第三方库与技术栈选型（Go 插件，`CGO_ENABLED=0`）

| 能力层 | 推荐方案 | 备选方案对比 | 选型理由 |
| :--- | :--- | :--- | :--- |
| **HTTP / 路由 / SSE** | Go 标准库 `net/http`（Go 1.24） | 否决 Gin / Echo / Fiber | 与 `net-doctor` / `system-cleaner` 一致，零依赖、体积小、原生支持 SSE `http.Flusher` |
| **SSH 传输与远程执行** | **P0**：标准库 `archive/tar` + `compress/gzip` + 系统 `ssh`（`openssh-client`）<br>**P1 升级评估**：引入 `golang.org/x/crypto/ssh`（+ 按需 `github.com/pkg/sftp`） | 纯系统 `ssh` 无法非交互式传密码（需 `sshpass`）；`x/crypto/ssh` 可原生支持**私钥 / Passphrase / 密码**、连接池与精确通道控制 | P0 零依赖快速跑通密钥认证并复用 `~/.ssh/config` 与 `ProxyJump`；P1 引入 `x/crypto/ssh` 补齐密码认证、指纹校验与并发池化 |
| **`.gitignore` 与文件过滤** | **策略 A（Git 仓库首选）**：调用 `git ls-files -co --exclude-standard -z`（再叠加 `.lwtbuildignore` 与敏感文件硬拦截）<br>**策略 B（非 Git 回退）**：轻量纯 Go 匹配器（对齐宿主 `GitignoreRuleSet.cs` 规则与共享测试用例） | 避免 `github.com/sabhiram/go-gitignore`（维护停滞/已归档，嵌套目录边缘行为与原生 Git 不一致）；若未来需全规范纯 Go 解析再评估 `github.com/go-git/go-git/v5/plumbing/format/gitignore`（传递依赖较重） | 策略 A 具备 **100% 原生 Git 语义精度**且零依赖；策略 B 覆盖非 Git 目录并保持 `go.mod` 极简 |
| **状态持久化** | `storage/` 原子 JSON（主机/项目/策略/任务索引）+ NDJSON/JSONL（日志与审计事件） | 如后续复杂检索需求激增，再按需评估纯 Go `modernc.org/sqlite`（零 CGO，但二进制增重约 6MB+） | 与 `system-cleaner` / `net-doctor` 保持一致，零 CGO、故障易排查 |
| **终端交互/彩色进度（可选）** | P0 使用普通管道 + `TERM=dumb`（`BUILDKIT_PROGRESS=plain`）；P2 按需引入 `github.com/creack/pty` | — | 普通构建日志无需 PTY；仅当某工具非 PTY 下完全不输出进度时再开启 |
| **自动监听触发（可选）** | P2 按需引入 `github.com/fsnotify/fsnotify` | 轮询扫描 CPU 开销大 | P0/P1 聚焦手动 / API / 工作流触发，稳定后再加防抖监听 |
| **告警与脱敏** | 复用 `notify-center` HTTP 互调；本地实现 ANSI/OSC 净化器与有界密钥脱敏器 | — | 零新增外部依赖，完整复用 LWT 现有多渠道通知生态 |

---

## 6. 推荐总体架构设计

### 6.1 模块拓扑图

```mermaid
flowchart TB
    subgraph UI["前端控制台 (Vanilla ESM, plugins/remote-build/ui)"]
        Dash["构建总览 / 活跃任务 / 远端主机水位"]
        Proj["项目配置 / 产物策略 / 忽略预览 (Dry-Run)"]
        Live["实时构建详情 (阶段条 / SSE 日志流 / 取消 / 重跑)"]
        Hist["历史快照 / 异常分类报告 / 产物下载"]
    end

    subgraph Host["WebToolForLinux 宿主平台"]
        Ingress["PluginIngressMiddleware (subpath_proxy, AllowResponseBuffering=false)"]
        Env["SharedEnvProfiles v2 (AES-256-GCM 凭据注入)"]
        Invoke["POST /api/Plugins/Invoke (X-LWT-Internal-Secret)"]
        Notify["plugins/notify-center (多渠道告警 + dedupeKey)"]
        WF["Workflows / MCP (P1/P2 可选触发)"]
    end

    subgraph Plugin["plugins/remote-build (纯 Go, 127.0.0.1:18110)"]
        API["REST API + SSE Broker (15s keepalive + Last-Event-ID)"]
        Plan["Dry-Run 打包规划器 (git ls-files / ignore / 敏感拦截 / tar-slip 校验)"]
        FSM["构建状态机与任务调度器 (按 host+project 锁 / 并发预算)"]
        Trans["传输层抽象 (tar|gzip|ssh; P1: x/crypto/ssh, 可选 rsync/zstd)"]
        Cls["日志净化、密钥脱敏与异常分类器 (OOM / ENOSPC / 编译错误 / 超时 / 基线回退)"]
        Store["storage/ (hosts.json, projects.json, jobs/*.json, logs/*.ndjson)"]
        GC["远端预检与保留清理器 (df 预检 / TTL / KeepLastN)"]
    end

    subgraph Remote["远程 Linux 构建主机 (推荐非 root builder 用户)"]
        Wrapper["分离执行包装脚本 (setsid / pgid / status.json / exit.code)"]
        WS["remoteBaseDir/<project>/"]
        Src["src/ (临时源码区, 可随时洁净替换)"]
        Cache["cache/ (跨构建共享依赖缓存)"]
        Out["out/<jobId>/ (不可变产物 + SHA-256 清单)"]
        RLog["logs/<jobId>/ (build.log + events.ndjson)"]
        WS --- Src & Cache & Out & RLog
    end

    UI --> Ingress --> API
    Env --> Plugin
    WF --> Invoke --> API
    API --> Plan & FSM & Store & GC
    FSM --> Trans --> Wrapper --> WS
    Wrapper -.->|"实时增量日志/状态拉取"| Cls
    Cls --> API & Store
    Cls -.->|"异常/恢复告警"| Invoke --> Notify
```

### 6.2 构建任务阶段状态机

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Preflight: 获取调度槽位与锁
    Preflight --> Syncing: SSH/指纹/SDK/磁盘预检通过
    Preflight --> Failed: 预检失败 (preflight_error)

    Syncing --> PreparingEnv: tar/gzip 流传输完成 & 摘要校验通过
    Syncing --> Failed: 传输/越界/敏感拦截失败

    PreparingEnv --> Building: 远端洁净切换 src/ & 挂载 cache/
    PreparingEnv --> Failed: 解包/权限/锁冲突失败

    Building --> Testing: 编译退出码 0 (若配置了测试步骤)
    Building --> CollectingArtifacts: 编译退出码 0 (无测试步骤)
    Testing --> CollectingArtifacts: 测试通过
    Building --> Failed: 编译失败 / OOM(137) / ENOSPC
    Testing --> Failed: 测试失败

    CollectingArtifacts --> Cleaning: 产物清单 SHA-256 生成 (按策略可选拉回隔离目录)
    CollectingArtifacts --> Failed: 产物缺失或校验失败

    Cleaning --> Succeeded: 临时文件回收 & 保留策略执行

    Queued --> Cancelled: 用户取消
    Preflight --> Cancelled: 用户取消
    Syncing --> Cancelled: 用户取消
    PreparingEnv --> Cancelled: 用户取消
    Building --> Cancelled: 终止进程组 (TERM -> KILL)
    Testing --> Cancelled: 终止进程组 (TERM -> KILL)

    Building --> TimedOut: 总超时或静默看门狗触发
    Testing --> TimedOut: 总超时或静默看门狗触发
    Syncing --> TimedOut: 传输超时

    Succeeded --> [*]
    Failed --> [*]
    Cancelled --> [*]
    TimedOut --> [*]
```

### 6.3 端到端时序（含断线续看与分离执行）

```mermaid
sequenceDiagram
    participant U as 用户 / 工作流
    participant P as remote-build 插件
    participant R as 远程构建主机
    participant N as notify-center

    U->>P: POST /api/builds/plan (Dry-Run 预览)
    P-->>U: 文件数 / 总字节 / 敏感拦截项 / 预计缓存目录
    U->>P: POST /api/builds (异步启动)
    P-->>U: 202 { jobId, state: "Queued" }
    U->>P: GET /api/builds/{jobId}/stream (SSE, Last-Event-ID)

    P->>R: Preflight (指纹、SDK 版本、df 磁盘余量)
    P->>R: 流式同步源码至 staging/<jobId> -> 原子切换 src/
    P->>R: setsid 启动包装脚本 (写入 pgid, build.log, status.json)
    loop 实时消费 + 15s 心跳
        R-->>P: 增量日志与状态字节偏移
        P-->>U: SSE event (seq, phase, line) / : keepalive
    end
    Note over U,P: 浏览器刷新或插件热更重启后<br/>凭 jobId + Last-Event-ID 重新附着
    alt 构建失败 / OOM / ENOSPC / 超时
        P->>P: 净化 ANSI + 密钥脱敏 + 异常分类与去重签名
        P->>N: POST /api/Plugins/Invoke (dedupeKey, severity, 摘要与根因行)
    else 构建成功
        P->>R: 收集 out/<jobId> 校验清单 (按策略拉取至隔离目录)
        P->>R: 执行 TTL / KeepLastN 回收
        opt 上一次为失败状态
            P->>N: 发送恢复通知 (build_recovered)
        end
    end
```

### 6.4 拟定核心 REST / SSE 接口

| 方法与路径 | 用途 | 关键语义 |
| :--- | :--- | :--- |
| `GET /health` | 宿主就绪/存活探针 | 立即返回 200（< 50ms，不做远端 SSH 探测） |
| `GET /api/capabilities` | 本机能力自省 | 报告可用 `git` / `ssh` / `tar` / `gzip` / `rsync` / `zstd` 及 `notify-center` 连通状态 |
| `GET/POST/PUT/DELETE /api/hosts` | 远端构建主机配置 | 包含 host、port、user、authType、指纹、`remoteBaseDir`、磁盘最低余量阈值 |
| `POST /api/hosts/{id}/probe` | 主机预检 | 异步返回探测结果（OS/架构、CPU/内存、磁盘余量、已装 SDK 清单） |
| `POST /api/hosts/{id}/gc` | 远端缓存/历史清理 | 支持 `dryRun=true` 预览预计释放空间 |
| `GET/POST/PUT/DELETE /api/projects` | 构建项目预设 | `localSourceDir`、`hostId`、ignore 策略、构建/测试命令、缓存环境变量、产物策略（`remote_only` / `isolated_dir` / `verify_only`）、告警开关 |
| `POST /api/builds/plan` | **Dry-Run 同步预览** | 计算待同步文件数、体积、最大 10 个文件、敏感拦截命中项与远端预期路径 |
| `POST /api/builds` | 启动异步构建 | 返回 `202 Accepted` + `jobId`（受项目并发锁与主机槽位限制） |
| `GET /api/builds` / `GET /api/builds/{id}` | 任务列表与详情快照 | 含阶段耗时明细、异常分类、产物 SHA-256、Git HEAD/dirty 摘要 |
| `GET /api/builds/{id}/stream` | **实时 SSE 日志与状态流** | 支持 `Last-Event-ID` 断点续看；每 15s 输出 `: keepalive\n\n` 心跳 |
| `POST /api/builds/{id}/cancel` | 取消构建 | 发送进程组 `TERM → KILL` 并等待状态收敛 |
| `GET /api/builds/{id}/artifacts` | 查看/下载构建产物 | 路径规范化与 `SHA-256` 校验，严禁路径穿越 |
| `POST /api/builds/{id}/rerun` | 按历史参数重跑 | 可选使用当前最新源码 |

### 6.5 建议目录结构（对齐 `system-cleaner` / `net-doctor`）

```text
plugins/remote-build/
├── plugin.json                      # Schema v3 (Resident / native / go / 18110 / portConflictPolicy: avoid)
├── go.mod                           # P0 零外部依赖（go 1.24）
├── README.md
├── cmd/remote-build/main.go         # serve | capabilities | plan | probe
├── internal/
│   ├── model/                       # Host / Project / BuildJob / Phase / Anomaly / Plan
│   ├── store/                       # storage/ 原子 JSON + NDJSON 日志与环形缓冲
│   ├── ignore/                      # git ls-files 封装 + 回退 ignore 规则 + 敏感文件硬拦截
│   ├── packer/                      # tar|gzip 流式打包 + 摘要 + tar-slip 校验 + 脏快照检测
│   ├── transport/                   # Transport 接口 (P0: ssh CLI; P1: x/crypto/ssh, 可选 rsync/zstd)
│   ├── runner/                      # 远端包装脚本模板 (setsid/pgid/status/exit) + FSM + 锁与队列
│   ├── parser/                      # 可选工具链进度解析器 (dotnet / go / buildkit / npm / cargo)
│   ├── anomaly/                     # ANSI 净化 + 密钥脱敏 + 异常分类 + 根因提取 + 去重签名
│   ├── notify/                      # notify-center 互调客户端 (参考 net-doctor)
│   ├── gc/                          # 远端 df 预检 + TTL / KeepLastN 清理策略
│   └── server/                      # REST API + SSE Broker (keepalive + Last-Event-ID) + 静态 UI
└── ui/                              # 纯原生 ESM 暗黑控制台（遵循 FE-CONTAINER-HEIGHT-LIMIT）
```

---

## 7. 平台联动建议（明确区分「插件内做」与「需确认后补平台」）

遵循 [插件开发经验 §0 判定原则](plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)：

| # | 变更项 | 归属 | 优先级 | 是否需用户确认后再动宿主 |
| :--- | :--- | :--- | :---: | :---: |
| 1 | 在 `plugins/notify-center/plugin.json` 的 `security.allowedCallers` 中增加 `"remote-build"` | 插件配置 | **P0（必需）** | 仅改 `notify-center` 清单白名单，不改 C# |
| 2 | SSE 防断流：插件内每 15s 输出 `: keepalive\n\n` 心跳 | 插件内 | **P0（必需）** | 否 |
| 3 | 在 `PluginSubpathForwarder.cs` 中接线 `IngressTransportConfig.BufferPolicy` 与可配置 `ActivityTimeout`（如 `unbuffered` 模式放大超时） | **平台能力** | 中（P1 可选） | **是**（涉及跨插件反代基础设施） |
| 4 | 由宿主提供「受控 SSH 执行代理」API（让插件复用 `RemoteHosts` 加密主机列表而**不接触私钥明文**） | **平台能力** | 中（P1/P2 可选） | **是**（涉及安全边界与宿主控制器） |
| 5 | `ManagedNode` 执行后端（通过 `/_agent/invoke/` 将构建任务下发给同生态 LWT 节点） | 平台 + 插件 | 低（P2 可选） | **是** |

---

## 8. 分阶段落地路线图

| 阶段 | 核心交付范围 | 依赖代价 | 目标收益 |
| :--- | :--- | :--- | :--- |
| **P0（MVP）** | `plugin.json` v3（端口 `18110`）+ 主机/项目配置 + 远端预检 + Dry-Run 预览（`git ls-files` + 敏感文件硬拦截）+ `tar\|gzip\|ssh` 同步 + `src/cache/out/logs` 四区隔离 + 分离执行包装脚本（`setsid/pgid` + 取消）+ 阶段状态机 + SSE 实时流（15s 心跳 + `Last-Event-ID`）+ 异常分类/脱敏 + `notify-center` 告警 + 磁盘预检与保留清理 | **零新增 Go 依赖**，**零 C# 宿主改造** | 立即可用于真实项目远程构建，彻底解决本地污染、假进度、断流丢日志与静默失败 |
| **P1（生产加固）** | 评估引入 `golang.org/x/crypto/ssh`（补齐密码认证、连接池与严格指纹校验）；可选 `rsync`/`zstd` 增量镜像加速通道；语言级缓存预设（`.NET` / `Go` / `Node` / `Python` / `Rust` / `Docker BuildKit`）；`isolated_dir` 产物回传与 `SHA-256` 校验；耗时/警告基线回归检测与恢复通知；导出 `interface.services` 供 LWT Workflows 编排 | 轻依赖（仅 `x/crypto/ssh`） | 达到高频日常迭代的稳定性、速度与可观测性标准 |
| **P2（智能与生态）** | 经确认后对接宿主受控 `RemoteHosts` 与 `ManagedNode` 双后端；可选 `BuildKit` 远程驱动模板；可选 `fsnotify` 监听防抖触发；暴露 MCP 工具（`remote_build_start` / `remote_build_status` / `remote_build_logs`）；失败日志经脱敏后可选调用 `agents-hub` / `ui-assistant` 生成 AI 根因诊断建议 | 按需 | 形成「本地编辑 → 远端洁净构建 → AI 辅助排障 → 通知闭环」完整开发体验 |

---

## 9. 验收标准与质量红线

实施完成后，必须至少通过以下真机/端到端验收项（**仅单测通过不足以证明可用**）：

1. **本地零污染验证**：执行完一次远程 `.NET` 或 `Go` 构建后，`git status --short` 确认本地源码树**未新增**任何中间产物（`bin/`、`obj/`、`*.o`、`dist/`）或依赖目录。
2. **幽灵文件清理验证**：在本地删除一个参与编译的源码文件后重跑构建，确认远端 `src/` 中该文件被彻底清除且构建行为与本地一致。
3. **敏感文件拦截验证**：在测试目录放入 `.env.test`、`dummy.pem`，Dry-Run 预览必须明确拦截且远端 `src/` 中不存在该文件。
4. **路径穿越防御验证**：构造含 `../` 的同步条目或产物下载请求，必须被服务端拒绝。
5. **静默构建 SSE 保活验证**：执行一个静默 `sleep 120` 的构建步骤，验证浏览器 SSE 流不因 YARP 默认 100s `ActivityTimeout` 断开。
6. **断线续看与热更恢复验证**：构建中途刷新浏览器（以及模拟插件进程重启），均能通过 `jobId` + `Last-Event-ID` 恢复完整日志与最终状态，不杀死远端在途构建。
7. **取消无孤儿进程验证**：在多子进程编译任务中点击取消，检查远端 `ps` 确认整个进程组已彻底退出、CPU 回落。
8. **异常分类与告警验证**：分别模拟 `preflight_error`、`ENOSPC`/`disk_full`、`compile_error`、`timeout` 与 `cancelled_by_user`：确认前四类准确分类、去重脱敏后抵达 `notify-center` 收件箱；用户取消**不发失败告警**；随后一次成功构建能正确触发恢复状态。
9. **产物策略验证**：`remote_only` 不向本地写入任何文件；`isolated_dir` 仅将产物写入源码树外目录且 `SHA-256` 一致。
10. **仓库门禁**：提交前通过 `node .githooks/security-gate.cjs --full`、`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-fast.mjs` 及内置浏览器实测（无未捕获 `pageerror`，符合 `FE-CONTAINER-HEIGHT-LIMIT`）。

---

## 10. 二次审核发现与 Agent-First + 人类可观察性升级记录（2026-12-20）

基于「**主要给 Agent 使用、并保留人类观察性**」的产品定位与二次深度复审，已补充落地以下全部根治项：

### 10.1 已落地修复清单

| # | 审核发现的问题 | 根治实现 |
| :--- | :--- | :--- |
| 1 | **`.dockerignore` 误用 `.gitignore` 语义**（白名单写法 `*\n!go.mod\n!cmd/**` 会误排全部源码） | 引入 Docker 官方轻量库 **`github.com/moby/patternmatcher v0.6.0`**（Apache-2.0），新增 [dockerignore.go](../plugins/remote-build/internal/ignore/dockerignore.go) |
| 2 | **Agent 轮询浪费 Token 且缺少幂等与确定性引导** | 新增 `GET /api/builds/{id}/digest`（含 `nextActionHint`）、`GET /api/builds/{id}/wait?timeoutSec=`、`POST /api/builds` 支持 `idempotencyKey` + `waitSeconds`、`GET /api/builds/{id}/events?errorsOnly=true` |
| 3 | **缺少依赖产物的透传执行与 GC 误删保护** | 新增 `POST /api/builds/{id}/pin`（`GcScriptWithDocker` 自动 `SKIP_PINNED`）、`POST /api/builds/{id}/exec`（注入 `LWT_ARTIFACT_DIR` / `LWT_IMAGE_ID_FILE` / `LWT_MANIFEST_PATH`，支持幂等与审计历史） |
| 4 | **`managed_node` 下载产物受 4 MiB Base64 截断** | 宿主代理新增流式 `GET /api/PluginHostBroker/Nodes/{id}/download-file` 与 `local/download-file` |
| 5 | **宿主代理白名单硬编码 + `host_broker` 重复建连** | `PluginSecuritySpec` 新增 **`hostCapabilities`** 清单声明驱动（默认拒绝）；`host_broker` 复用宿主 **`RemoteFileSystemSessionPool`**；`ssh_cli` 启用 `ControlMaster` 复用 |
| 6 | **插件热更重附着丢失重启前根因日志** | `reconcileInFlightJobs` 启动时从 `logs/<id>.ndjson` 回填已落盘日志，确保异常分类器不丢失重启前的首个错误 |
| 7 | **前端日志渲染 `O(N²)` 与人类观察线索不足** | `ui/app.js` 改为 150ms 批处理增量追加文本节点；展示 `triggeredBy` 徽章（`mcp`/`watch`/`manual`/`rerun`）、Pin 按钮、`nextActionHint` 与产物透传执行记录 |

### 10.2 新增完整 MCP Agent 工具集（共 11 个）

`remote_build_list_projects` · `remote_build_list_hosts` · `remote_build_probe_host` · `remote_build_gc` · `remote_build_plan` · `remote_build_start`（`idempotency_key` + `wait_seconds`） · `remote_build_status`（默认 `compact=true` 返回精简 digest） · `remote_build_logs`（`after_seq` + `limit` + `errors_only`） · `remote_build_cancel` · `remote_build_pin` · `remote_build_exec_artifact`

### 10.3 实际引入的第三方 Go 依赖与许可

| 依赖 | 版本 | 许可 | 用途 |
| :--- | :--- | :--- | :--- |
| `golang.org/x/crypto` | `v0.38.0` | BSD-3-Clause | 原生 SSH 密码/私钥/Passphrase 认证、SHA-256 指纹固定与连接池（后续可直接复用 `client.Dial` 做 SSH `-L` 调试隧道） |
| `github.com/moby/patternmatcher` | `v0.6.0` | Apache-2.0 | Docker 官方 `.dockerignore` 原生规则匹配（含白名单 `!` 复活语义） |

### 10.4 远程部署与调试业界对标补充

- **非 K8s 远程部署**：借鉴 **Kamal**（以不可变产物/镜像为中心，经 SSH 拉取、探活与回滚，解耦构建锁）；后续可把 `HighRiskConfirmService`（60s TTL、单次消费、`argsHash` 绑定）接入高危生产部署动作。
- **远程交互式调试**：借鉴 **VS Code Remote-SSH / JetBrains Gateway**（远端跑 `dlv`/`vsdbg`/`node --inspect`，经 SSH `-L` 转发到本地 IDE）；后续直接联动 LWT 既有的 **`RemoteTerminalEndpoints` / `container-ssh` / `web-vscode` / `Gateway`**，不在 `remote-build` 内重复造调试前端。

