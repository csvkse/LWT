# 虚拟机插件（lxc-manager）Docker 虚拟机后端适配可行性调研与架构方案

> **文档状态**：可行性调研与架构设计（只读核查 + 方案落盘，未修改业务源码）
> **目标插件**：[`plugins/lxc-manager`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/plugin.json)
> **依据来源**：LWT 插件架构专家评审报告、[`plugins/lxc-manager`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/README.md) 源码实核、宿主机运行环境只读探测
> **日期**：2027-01-02

---

## 执行摘要与可行性结论

### 1. 可行性结论：**高可行（推荐分阶段落地）**

在 `lxc-manager` 中引入 **Docker 虚拟机后端（以 Docker + KVM/QEMU 完整虚拟机容器为主路线，Docker Sandboxes microVM 为可选扩展）** 在技术架构、宿主机基础设施与 LWT 插件平台机制上均完全可行：

- **基础设施已就绪（实测事实）**：当前 LWT 运行容器内已实测存在 `/var/run/docker.sock`（`srw-rw----`，Docker Engine Server `27.4.0`）、`/dev/kvm`（`crw-rw---- 10, 232`）及 `/dev/net/tun`（`crw-rw-rw- 10, 200`）；`docker sandbox` / `sbx` 当前未安装（`docker: unknown command: docker sandbox`）。
- **代码底座契合（实测事实）**：`plugins/lxc-manager` 采用 Go 1.22 编写且 [`go.mod`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/go.mod) **零第三方外部依赖**，已具备 `ILxcEngineDriver` 驱动抽象、持久化任务状态机（`internal/jobs` + `internal/workflow`）与管理员鉴权中间件（`internal/server`）。可直接基于 Go 标准库 `net.DialContext("unix", ...)` 与 `net/http.Transport` 调用 Docker Engine REST API，继续保持 `CGO_ENABLED=0` 单静态 ELF 二进制的极简构建与零供应链风险。
- **核心前提与重构边界**：现有驱动接口与路由层直接耦合 `internal/incus` 包数据结构，且 `AdaptiveDriver` 仅支持 Incus 与 Mock 二选一并存在“活跃实例静默降级至 Mock”的语义缺陷。必须先完成 **`internal/engine` 引擎无关模型抽离** 与 **`BackendRouter` 多后端策略路由重构**（P0），再接入 `docker-vm` 驱动（P1）。

### 2. 推荐方案与成立条件

| 维度 | 决策结论 |
|---|---|
| **主推荐后端** | **`docker-vm`（Docker + KVM/QEMU 完整虚拟机容器，如 `dockur/linux`、`dockur/windows`）** |
| **可选扩展后端** | **`docker-sbx`（Docker Sandboxes microVM / `sbx`）**，仅在宿主安装对应 CLI 后启用，面向 AI Agent 隔离沙箱 |
| **并存原生后端** | **`incus`**（物理宿主系统容器/VM）与 **`mock`**（仅显式开启 `LXC_ALLOW_MOCK_FALLBACK=1` 时用于开发测试） |
| **成立条件** | ① 宿主或容器具备 Docker Engine API 访问权限（生产推荐经受限 Socket Proxy 接入，而非直接暴露全权 `docker.sock`）；② 宿主开启硬件虚拟化并可挂载 `/dev/kvm`；③ 严格执行 Label 所有权隔离红线，禁止操作无 LWT 所有权标记的宿主容器。 |
| **零历史包袱原则** | `lxc-manager` 仍处于开发态（[`README.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/README.md) 明确标注“开发中”），重构时直接将内部契约统一到 `internal/engine`，不堆叠多层历史字段兼容壳或双轨垫片。 |

### 3. 事实、推断与待验证项区分

- **已验证事实**：代码耦合点（见第 3 章精确行号）、`go.mod` 零依赖、宿主 Docker `27.4.0` + `/dev/kvm` + `/dev/net/tun` 存在、`sbx` 未安装、LWT 平台支持 `ingress.routes` + `transport.mode: "subpath_proxy"`（已从 [`plugins/tool-manager/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/tool-manager/plugin.json#L28-L69) 核实）。
- **架构推断**：`dockur/linux` 与 `dockur/windows` 通过环境变量声明资源并暴露 8006 端口 noVNC Web 界面；Docker Engine REST API `/v1.45` 支持容器创建/启停/Inspect/Exec/Stats/Events 与 Label 过滤。
- **待验证项（实施前必须实测）**：
  1. LWT 平台 `subpath_proxy` 对 **WebSocket Upgrade（noVNC / PTY）** 的透传及 `authMode: inherit` / `platform_session` 在握手阶段是否保留 `X-LWT-Internal-Secret` 与 `X-LWT-Auth-Type`。
  2. LWT 插件清单 `dependencies[].probe` 是否支持设备节点探测（如 `test -c /dev/kvm`），以及 `permissions` 是否已注册 `socket:docker` / `device:kvm` 校验规则。
  3. 目标宿主上 Docker 容器内挂载 `/dev/kvm` 的用户组权限（当前 GID 为 `104`）与 `dockur/linux` 实际拉取/冷启动耗时。

---

## 1. 背景与目标

### 1.1 现有 `lxc-manager` 插件定位与现状

[`plugins/lxc-manager`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/plugin.json) 是 LWT 平台内置的常驻（`Resident`）Go 原生微服务插件，当前定位为“Incus 系统容器管理插件”：

- **已有核心资产（已核实）**：
  - 安全任务状态机：[`internal/workflow/create.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/workflow/create.go) 与 [`internal/workflow/lifecycle.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/workflow/lifecycle.go) 实现了跨进程准入锁（`AcquireAdmission`）、幂等提交（`Submit`）、异步核对（`Reconcile`）与所有权校验（`Verify`）。
  - 宿主资源与配额证据提供者：[`internal/evidence/provider.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/evidence/provider.go) 采集 CPU/内存/存储池余量并扣除安全预留边界。
  - 完整 Web 控制面板：[`ui/index.html`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/ui/index.html) 与 [`ui/app.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/ui/app.js) 提供资源水位、模板库、实例卡片、创建抽屉、硬件限额调优、导入导出、端口映射与命令控制台。
- **当前核心痛点**：
  1. **部署门槛高**：强依赖宿主额外安装并初始化 Incus Daemon（v6.0+）、`incusbr0` 网桥、受限 TLS 证书或 Unix Socket 挂载，而绝大多数 LWT 用户宿主环境**天然已安装 Docker Engine 但未安装 Incus**。
  2. **仅覆盖系统容器，缺少完整 OS 虚拟机能力**：现有实现固定创建 `"type": "container"`（[`instances.go:68`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/incus/instances.go#L68)），无法满足运行 Windows、独立内核 Linux 发行版、桌面环境（noVNC）或强隔离实验环境的需求。
  3. **多后端扩展受阻**：驱动接口与 HTTP 层绑定 `internal/incus` 类型，且 `AdaptiveDriver` 仅能在 Incus 与 Mock 间做二元热切换。

### 1.2 引入 Docker 虚拟机后端的核心价值

1. **开箱即用，复用宿主现有 Docker 底座**：在已装有 Docker 与 `/dev/kvm` 的 Linux 宿主上，无需安装 Incus 或 libvirt/virt-manager 复杂套件，即可在 LWT 内一键拉起完整 KVM 虚拟机。
2. **补齐完整 OS 与图形桌面虚拟机场景**：支持 Linux（Ubuntu/Debian/Alpine/Arch 等）及 Windows（Win10/Win11/Server）完整内核虚拟机，并通过内置 noVNC 提供浏览器直连桌面。
3. **统一多引擎控制平面**：将 `lxc-manager` 升级为 **LWT 多引擎容器与虚拟机管理中枢**，在一套安全任务状态机、准入预检与 UI 体系下平滑纳管 Incus、Docker-VM 与可选的 Docker-Sandbox microVM。

### 1.3 目标与非目标

- **目标（In-Scope）**：
  - 将 `ILxcEngineDriver` 及工作流/服务端彻底解耦为引擎无关的 `internal/engine` 模型与 `BackendRouter` 策略路由。
  - 设计高安全、零外部依赖的 `docker-vm` 后端（支持生命周期、KVM 硬件透传、配额映射、Label 所有权强隔离、noVNC/PTY 控制台、模板库、卷导出导入与孤儿治理）。
  - 预留 `docker-sbx`（microVM）扩展接入点与统一能力协商契约。
- **非目标（Out-of-Scope）**：
  - 不接管或管理宿主上非本插件创建的普通 Docker 容器（防误操作红线）。
  - 不在插件内实现通用 Docker Compose 编排器或镜像构建器。
  - 不引入 libvirtd / Proxmox / OpenStack 等重型虚拟化控制面依赖。

---

## 2. 技术路线对比与选型结论

### 2.1 四大候选后端全景对比

| 对比维度 | **路线 A：Docker + KVM/QEMU 完整 VM 容器（主推荐）** | **路线 B：Docker Sandboxes microVM (`sbx`)（可选扩展）** | **路线 C：Incus 原生引擎（既有主力）** | **路线 D：Mock 沙箱（开发测试）** |
|---|---|---|---|---|
| **代表实现** | `dockur/linux`、`dockur/windows`、`qemux/qemu` | Docker Sandboxes (`sbx` / `docker sandbox`) | Incus 6.0+ REST API (`/1.0`) | 内存态 `MockDriver` |
| **核心原理** | 标准 Docker 容器内运行 QEMU/KVM 进程，将 `/dev/kvm` 透传进容器启动独立 Guest OS | 轻量级 microVM（独立 Linux 内核 + 容器内私有 Docker Engine，专供 Agent 沙箱） | Linux Namespaces + Cgroups v2（容器）或原生 QEMU（VM） | 进程内 Map 模拟状态与指令回显 |
| **隔离级别** | **强（硬件虚拟化独立内核）**，支持运行完整 Linux 与 Windows | **强（microVM 独立内核 + 独立 Dockerd）**，隔离宿主 Docker 状态 | 中~强（非特权系统容器共享内核；Incus VM 独立内核） | 无（仅仿真） |
| **前置依赖** | Docker Engine（实测 `27.4.0` 已就绪）+ `/dev/kvm`（实测已就绪）+ `/dev/net/tun`（实测已就绪） | 需安装 `sbx` CLI / Docker Desktop Sandbox 运行时（**实测当前环境未安装**） | 宿主安装 `incus` + 初始化存储池/网桥 + Socket/mTLS 授权 | 无 |
| **典型启动耗时** | 冷启动拉取 ISO/镜像数分钟；已缓存磁盘热启动 **15~45 秒** | **2~5 秒**（极速微虚拟机） | **< 2 秒**（系统容器） | < 10ms |
| **控制台能力** | **内置 noVNC（8006 端口）+ QEMU Monitor / SSH / Guest Exec** | CLI / PTY Shell 交互（无图形桌面） | WebSocket PTY 终端（`/1.0/instances/{name}/console`） | 模拟命令回显 |
| **配额控制** | 双层配额：容器 Cgroup 限制（`NanoCpus`/`Memory`/`PidsLimit`）+ Guest 参数（`CPU_CORES`/`RAM_SIZE`/`DISK_SIZE`） | microVM 资源限额（由 `sbx` 参数控制） | 原生 Cgroup + 存储池硬配额（ZFS/Btrfs/LVM） | 仅记录数值 |
| **热快照 / 在线调配** | 容器热快照受限（需停机卷备份或 QEMU QMP）；硬件改配需重启 VM 生效 | 不支持传统 VM 快照，偏向用完即弃沙箱 | 原生支持热快照与在线硬件限额调整 | 内存模拟 |
| **适配成本与维护风险** | **低~中**：纯 Docker REST API 即可全生命周期托管，镜像社区活跃（dockur 生态成熟）；风险在于大镜像磁盘占用与 noVNC 反代 | **中~高**：CLI 尚处快速演进期、非所有 Linux 发行版通用，且当前宿主未安装 | 已实现，维护成本低；但用户宿主普及率低于 Docker | 极低 |
| **适用场景** | **通用完整 Linux/Windows 虚拟机、图形桌面、跨内核测试、LWT 开箱即用 VM** | **AI Coding Agent 隔离执行沙箱、不可信代码运行** | **高密度轻量系统容器、原生存储池硬配额、生产级多实例** | 无后端开发、UI/契约单测 |

### 2.2 选型决策结论

1. **主推荐路线：`docker-vm`（Docker + KVM/QEMU 完整虚拟机容器）**
   - **依据**：当前宿主机已实测具备 Docker Engine `27.4.0`、`/dev/kvm` 与 `/dev/net/tun`，零额外宿主软件安装即可直接落地；同时支持 Linux 与 Windows 完整虚拟机和浏览器 noVNC 桌面，与 `incus` 的轻量系统容器形成完美互补。
2. **可选扩展路线：`docker-sbx`（Docker Sandboxes microVM）**
   - **依据**：由于当前宿主未安装 `sbx`，且其面向 AI Agent 临时沙箱而非通用持久 OS 虚拟机，定位为 **P2 可选插件驱动**——通过统一 `BackendRegistry` 接口按需注册，探测到 `sbx` 可用时自动在后端列表中开放，不阻塞主线交付。
3. **Mock 降级策略收紧**：
   - 取消现状中“真实后端探测失败即静默切换至 Mock”的危险行为，仅允许在开发测试阶段显式配置 `LXC_ALLOW_MOCK_FALLBACK=1` 时启用 `mock` 后端。

---

## 3. 总体架构与驱动抽象重构

### 3.1 现有 Incus 耦合点核查（源码实证）

基于源码核查与专家评审报告，当前耦合点精确分布如下：

| 文件位置 | 耦合事实 | 重构动作 |
|---|---|---|
| [`internal/driver/driver.go:11-36`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/driver/driver.go#L11-L36) | `ILxcEngineDriver` 17 个方法中直接暴露 `incus.Capability`、`incus.Discovery`、`incus.InstanceSpec`、`incus.ResourceSample`、`incus.InstanceInfo` | 全部迁移至 `internal/engine` 类型；扩展 `EngineCapabilities` 能力字段 |
| [`internal/driver/adaptive.go:14-109`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/driver/adaptive.go#L14-L109) | 仅维护 `incusDriver`/`mockDriver` 二元引用；`recheck()` 失联后静默降级至 Mock，导致已有 Incus 实例错指假实例 | 重构为 `BackendRouter` + `BackendRegistry`，支持多后端注册、显式锁定与按实例归属标签路由 |
| [`internal/server/server.go:25-39, 267, 303, 369, 387`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/server/server.go#L25-L39) | `Probe`/`Discover`/`SampleResources` 及 `CreateFlow`/`ManagementFlow` 均依赖 `incus.*`；`/api/preflight` 直接调用 `incus.Preflight` | 改为依赖 `engine.*` 与两层预检（通用 `engine.Preflight` + 驱动私有 `ValidateSpec`） |
| [`cmd/lxc-manager/main.go:50-137`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/cmd/lxc-manager/main.go#L50-L137) | 启动流程仅初始化 Incus 连接与 `AdaptiveDriver`，并硬编码拼接 `incus.OperationStatus` | 改为按配置/环境变量初始化所有候选后端并注册到 `BackendRouter` |
| [`internal/incus/instances.go:23-44`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/incus/instances.go#L23-L44) | `InstanceSpec` 强制正则 `^[a-f0-9]{12,64}$` 校验 `ImageFingerprint`、`StoragePool` 必填，与 Docker `repo:tag@digest` 及命名卷不兼容 | 在 `engine.Spec` 中抽象为 `ImageRef`、`Pool`、`Backend`、`Isolation` 与结构化 `Network` |
| [`internal/incus/verify.go:49-107`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/incus/verify.go#L49-L107) | 归属与安全校验硬编码检查 Incus 专有键（`user.lwt.job`、`security.privileged=false`、`volatile.base_image`） | 下沉至各驱动的 `VerifyCreated`，Docker 侧核对 `lwt.*` Label、镜像摘要与 `HostConfig` 硬件限制 |
| [`internal/workflow/create.go:20-28`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/workflow/create.go#L20-L28) & [`lifecycle.go:17-34`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/workflow/lifecycle.go#L17-L34) | `Creator` 与 `Lifecycle` 依赖 `incus.InstanceSpec` 与 `incus.OperationStatus` | 替换为 `engine.Spec` 与 `engine.TaskStatus`（含 `TaskRef{Backend, ID}`） |

### 3.2 多后端总体架构图

```mermaid
flowchart TD
    UI["LWT 前端面板<br/>ui/index.html + ui/app.js<br/>(后端选择器 / 能力自适应 / noVNC iframe / WS 终端)"]
    GW["LWT 宿主网关 (subpath_proxy)<br/>platform_session 鉴权 + X-LWT-Internal-Secret"]

    subgraph Plugin["lxc-manager Go 微服务 (127.0.0.1:PORT)"]
        SRV["HTTP & WS Server<br/>internal/server<br/>(/api/*, /ws/console, /vnc/{name}/*)"]
        WF["安全任务工作流<br/>internal/workflow (Creator / Lifecycle)<br/>+ internal/jobs (持久化 Admission 锁)"]
        EV["宿主资源与安全证据<br/>internal/evidence (CPU/Mem/Disk/KVM 探测)"]
        ENG["引擎无关抽象层<br/>internal/engine<br/>(Spec / Capability / Discovery / TaskRef / Preflight)"]
        RTR["多后端策略路由器<br/>internal/driver/BackendRouter<br/>(BackendRegistry + 优先级 + 标签定向路由)"]

        D_INC["IncusDriver<br/>(internal/incus)"]
        D_DVM["DockerVMDriver<br/>(internal/docker)"]
        D_SBX["DockerSbxDriver [可选 P2]<br/>(internal/sandbox)"]
        D_MCK["MockDriver [仅显式测试]<br/>(internal/driver)"]
    end

    subgraph Host["宿主机基础设施层"]
        H_INC["Incus Daemon<br/>/var/lib/incus/unix.socket 或 mTLS"]
        H_DOC["Docker Engine REST API<br/>/var/run/docker.sock (或 Socket Proxy)"]
        H_KVM["/dev/kvm + /dev/net/tun<br/>QEMU/KVM 硬件虚拟化"]
        H_SBX["Docker Sandboxes (sbx CLI)"]
    end

    UI --> GW --> SRV
    SRV --> WF
    SRV --> EV
    SRV --> RTR
    WF --> RTR
    RTR --> ENG
    RTR --> D_INC
    RTR --> D_DVM
    RTR --> D_SBX
    RTR --> D_MCK

    D_INC --> H_INC
    D_DVM --> H_DOC
    D_DVM -. "容器透传" .-> H_KVM
    D_SBX --> H_SBX
```

### 3.3 `internal/engine` 引擎无关模型设计

新建 `plugins/lxc-manager/internal/engine` 包，集中定义所有跨驱动共享的核心模型（遵循未发布项目零包袱原则，直接让 `driver`、`workflow`、`server`、`evidence` 依赖 `engine`）：

```go
package engine

type BackendID string

const (
    BackendIncus     BackendID = "incus"
    BackendDockerVM  BackendID = "docker-vm"
    BackendDockerSbx BackendID = "docker-sbx"
    BackendMock      BackendID = "mock"
)

type IsolationKind string

const (
    IsolationContainer IsolationKind = "container"
    IsolationVM        IsolationKind = "vm"
    IsolationMicroVM   IsolationKind = "microvm"
)

// Spec 为引擎无关的统一实例规格
type Spec struct {
    Backend     BackendID         `json:"backend,omitempty"`     // 目标后端，空则由 Router 填充当前 activeID
    Isolation   IsolationKind     `json:"isolation,omitempty"`   // container | vm | microvm
    Name        string            `json:"name"`                  // 实例名（1-63 位字母数字中划线）
    ImageRef    string            `json:"imageRef"`              // Incus 指纹 / Docker repo:tag@digest / 模板 ID
    OSFlavor    string            `json:"osFlavor,omitempty"`    // docker-vm 专用：ubuntu / debian / win11 / custom-iso
    ISOURL      string            `json:"isoUrl,omitempty"`      // docker-vm 可选自定义 ISO/磁盘镜像 URL
    CPU         int               `json:"cpu"`
    MemoryMiB   int               `json:"memoryMiB"`
    DiskGiB     int               `json:"diskGiB"`
    StoragePool string            `json:"storagePool,omitempty"` // Incus 存储池或 Docker 卷驱动/前缀
    Network     string            `json:"network,omitempty"`     // Incus 网桥/macvlan 或 Docker 网络名
    ExtraEnv    map[string]string `json:"extraEnv,omitempty"`    // 白名单受控扩展参数（如分辨率/语言）
}

// EngineCapabilities 驱动能力矩阵，驱动前端 UI 自适应渲染
type EngineCapabilities struct {
    SupportsVM                  bool `json:"supportsVm"`
    SupportsVNC                 bool `json:"supportsVnc"`
    SupportsWebSocketTerminal   bool `json:"supportsWebSocketTerminal"`
    SupportsExec                bool `json:"supportsExec"`
    SupportsHotSnapshot         bool `json:"supportsHotSnapshot"`
    SupportsHardwareHotTune     bool `json:"supportsHardwareHotTune"`
    SupportsStorageProjectQuota bool `json:"supportsStorageProjectQuota"`
    SupportsNativePortForward   bool `json:"supportsNativePortForward"`
    SupportsExportImport        bool `json:"supportsExportImport"`
}

// Capability 探测状态（新增 NeedsPermission 区分权限不足与离线）
type Status string

const (
    StatusReady           Status = "Ready"
    StatusRequiresSetup   Status = "RequiresSetup"
    StatusNeedsPermission Status = "NeedsPermission"
    StatusUnavailable     Status = "Unavailable"
)

type Capability struct {
    Backend    BackendID          `json:"backend"`
    Status     Status             `json:"status"`
    Version    string             `json:"version,omitempty"`
    Reason     string             `json:"reason,omitempty"`
    Features   EngineCapabilities `json:"features"`
    Extensions map[string]bool    `json:"extensions,omitempty"`
}
```

**两层预检设计（保留 Fail-Closed 安全原则）**：
1. **通用预检 `engine.Preflight(spec, discovery, evidence, cap)`**：校验实例名冲突、容量证据是否可信（`evidence.Verified`）、CPU/内存/磁盘安全余量，以及若 `spec.Isolation == IsolationVM` 则强制检查 `evidence.KVMAvailable`。
2. **驱动私有校验 `driver.ValidateSpec(ctx, spec)`**：
   - `IncusDriver`：校验 12~64 位十六进制指纹、`StoragePool` 存在性及硬配额证明、`Network`（`incusbr0` / `macvlan:` / `bridged:`）。
   - `DockerVMDriver`：校验镜像白名单/格式、`OSFlavor` 或 `ISOURL`（仅允许 `https://` 且禁止内网 SSRF 地址）、磁盘/内存下限（Linux VM ≥ 1024MiB/10GiB，Windows VM ≥ 4096MiB/32GiB）以及 `/dev/kvm` 可用性。

### 3.4 `BackendRouter` 多后端策略路由演进

将 [`internal/driver/adaptive.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/driver/adaptive.go) 重构为 `BackendRouter`（策略模式 + 注册表模式）：

- **注册结构**：
  ```go
  type BackendEntry struct {
      ID       engine.BackendID
      Driver   IVirtualizationDriver
      Priority int
      Enabled  bool
      LastCap  engine.Capability
  }
  ```
- **默认优先级与环境变量覆写**：
  - 默认顺序：`incus (10) > docker-vm (20) > docker-sbx (30)`；`mock (99)` 默认禁用，仅当 `LXC_ALLOW_MOCK_FALLBACK=1` 时注册。
  - 环境变量 `LXC_BACKEND=auto|incus|docker-vm|docker-sbx|mock`：若指定非 `auto` 的具体后端，则**锁定（Locked=true）**，探测失败直接返回 `503 Service Unavailable`，绝不静默切换。
  - 环境变量 `LXC_BACKEND_ORDER=docker-vm,incus`：允许管理员调整自动探测优先级。
- **读写分离路由规则**：
  - **读操作（`Probe`/`Discover`/`SampleResources`）**：默认作用于 `activeID`（或响应请求参数 `?backend=docker-vm`）；`Discover` 同时返回 `backend` 字段标识实例归属，若其它已注册后端存在受管实例，标记为 `readOnly: true`（跨后端可见但不误操作）。
  - **写操作（`CreateOwned`/`ChangeState`/`DeleteInstance`/`UpdateHardwareLimits`/`Exec`）**：
    - `CreateOwned`：优先按 `spec.Backend` 路由，未指定时路由至 `activeID`。
    - 存量实例操作（启停/删/Exec/导出）：先通过实例归属索引（`jobs.Store` + 各后端标签探测缓存）定位其真实的 `ownerBackend`，**定向路由至对应驱动**，彻底杜绝后端切换后把真实实例操作发往错误驱动或 Mock 的事故。
- **安全切换红线**：后台探针（每 10 秒）更新各后端健康状态；当且仅当未锁定（`!Locked`）且切换不会将真实实例降级至 `mock` 时，才允许自动切换 `activeID`，并在日志中记录状态迁移事件。

---

## 4. Docker 虚拟机后端详细设计 (`internal/docker`)

### 4.1 实例生命周期状态机

Docker 容器模型无 Incus 原生异步 `/1.0/operations/{id}` 对象，且 VM 容器（如 `dockur/linux`）存在“容器已 `running`，但内部 QEMU/Guest OS 仍在引导、noVNC 尚未就绪”的中间态。状态机设计如下：

```mermaid
stateDiagram-v2
    [*] --> Submitted: "POST /api/instances<br/>(Preflight通过 + Admission锁)"
    Submitted --> PullingImage: "本地无目标镜像<br/>POST /images/create"
    Submitted --> Creating: "本地镜像已就绪"
    PullingImage --> Creating: "镜像拉取完成"
    PullingImage --> NeedsReconciliation: "拉取超时/网络错误"

    Creating --> Starting: "POST /containers/create<br/>写入 lwt.* 所有权标签 + 挂载卷"
    Creating --> NeedsReconciliation: "创建失败/状态未知"

    Starting --> BootingVM: "POST /containers/{id}/start<br/>VerifyCreated 标签+配额核对通过"
    Starting --> NeedsReconciliation: "启动失败或归属校验失败"

    BootingVM --> Running: "容器运行中 & noVNC(8006) 探活通过"
    BootingVM --> NeedsReconciliation: "引导超时 / 容器异常退出 (OOM/KVM错误)"

    Running --> Stopping: "POST /api/lifecycle action=stop<br/>POST /containers/{id}/stop?t=30 (ACPI优雅关机)"
    Stopping --> Stopped: "Inspect.State.Running == false"
    Stopping --> NeedsReconciliation: "停止超时/异常"

    Stopped --> Starting: "POST /api/lifecycle action=start"
    Running --> Starting: "POST /api/lifecycle action=restart"

    Stopped --> Deleting: "DELETE /api/instances/{name}<br/>(校验 lwt.* 所有权标签)"
    Running --> Deleting: "DELETE ?force=true<br/>(仅限所有权校验通过)"
    Deleting --> Deleted: "容器 + 专属卷 + 端口映射级联清理"
    Deleted --> [*]

    NeedsReconciliation --> Stopped: "管理员人工核对/修复"
    NeedsReconciliation --> Deleting: "管理员确认清理异常残留"
```

**与现有 `workflow.Creator` / `workflow.Lifecycle` 对接**：
- `DockerVMDriver` 在内存中维护轻量的 `TaskTracker`（`taskID -> {ContainerName, Action, Status, Err}`），将同步/流式的 Docker API 操作封装为统一的 `TaskRef`（格式 `docker-vm:<uuid>`），使现有 `Creator.Reconcile` 与 `Lifecycle.Reconcile` 无需重写状态机骨架即可无缝观察 `Pending / Success / Failed`。
- 关机时使用 `POST /containers/{id}/stop?t=30`（触发 QEMU ACPI 优雅关机），避免直接 `SIGKILL` 导致虚拟机 qcow2/raw 磁盘文件系统损坏。

### 4.2 Docker Engine Unix Socket 接入（零外部依赖）

为了延续 [`plugins/lxc-manager/go.mod`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/go.mod) 零外部依赖与静态交叉编译优势，不引入庞大的 `github.com/docker/docker/client` SDK（会引入数十个间接依赖并显著膨胀二进制体积），而是仿照 [`internal/incus/connection.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/incus/connection.go) 编写精简的 `internal/docker/client.go`：

- **传输层**：
  - 默认连接 `DOCKER_HOST`（支持 `unix:///var/run/docker.sock` 或受限 TCP Socket Proxy `http://127.0.0.1:2375` / `https://...` mTLS）。
  - Unix Socket 模式使用 Go 标准库 `http.Transport{DialContext: func(ctx, _, _ string) (net.Conn, error) { return dialer.DialContext(ctx, "unix", sockPath) }}`，请求 URL 固定为 `http://docker/v1.45/...`。
  - 禁用 HTTP 代理与自动重定向，单次控制面请求超时 5 秒；镜像拉取、导入导出采用独立流式 `http.Client`（无全局短超时，仅靠 `ctx` 取消控制）。
- **最小 API 集合**：
  - 探活与版本：`GET /_ping`、`GET /version`、`GET /info`
  - 容器管理：`GET /containers/json?all=true&filters=...`、`POST /containers/create?name=lwt-vm-<name>`、`POST /containers/{id}/start`、`POST /containers/{id}/stop?t=30`、`POST /containers/{id}/restart?t=30`、`DELETE /containers/{id}?v=false&force=...`、`GET /containers/{id}/json`
  - 镜像与卷：`GET /images/json`、`POST /images/create`、`POST /volumes/create`、`DELETE /volumes/{name}`
  - 实时统计与命令：`GET /containers/{id}/stats?stream=false`、`POST /containers/{id}/exec`、`POST /exec/{id}/start`、`GET /events`

### 4.3 Label 所有权强隔离红线（防误删宿主其它容器）

> [!CAUTION]
> **绝对红线**：宿主 Docker Engine 上运行着 LWT 自身容器（`linuxwebtool` / `linuxwebtool-prodfordev`）及用户其它生产业务容器。`DockerVMDriver` **严禁**对任何不具备完整 LWT 所有权标签的容器、卷或网络执行读取详情以外的任何写/启停/删/Exec 操作。

1. **强制命名空间与标签规范**：
   - 容器名统一前缀：`lwt-vm-<spec.Name>`（对外展示去除前缀 `<spec.Name>`，防止与宿主普通容器重名）。
   - 专属持久化卷名：`lwt-vm-<spec.Name>-storage`。
   - 创建容器与卷时**强制写入以下 6 个不可缺省 Label**：
     ```json
     {
       "lwt.managed": "true",
       "lwt.plugin": "lxc-manager",
       "lwt.backend": "docker-vm",
       "lwt.instance": "<spec.Name>",
       "lwt.job": "<32-char-hex-job-id>",
       "lwt.schema": "v1"
     }
     ```
2. **三重防御门禁**：
   - **列表隔离**：`Discover()` 调用 `/containers/json` 时必须附带服务端过滤参数 `filters={"label":["lwt.managed=true","lwt.plugin=lxc-manager","lwt.backend=docker-vm"]}`，并在 Go 侧再次校验所有权标签。
   - **操作前强校验（`assertOwned(ctx, name)`）**：所有 `ChangeState`、`DeleteInstance`、`UpdateHardwareLimits`、`Exec`、`ExportInstance`、`AttachVNC` 执行前，必须先 `GET /containers/lwt-vm-<name>/json` 校验上述 6 个标签完全匹配且容器 ID 非当前进程自身容器（通过 `/proc/self/cgroup` 或 `HOSTNAME` 额外防自杀）。校验不通过一律返回 `ErrOwnershipMismatch`（HTTP 403/409）。
   - **卷清理隔离**：删除实例时仅删除带有相同 `lwt.managed=true` + `lwt.instance=<name>` 标签的专属命名卷，绝不传 `RemoveVolumes=true` 误删匿名/外部挂载卷。

### 4.4 CPU / 内存 / 磁盘配额与 KVM 参数映射

以主推荐镜像 `dockur/linux`（Linux VM）与 `dockur/windows`（Windows VM）为例，建立 `engine.Spec` 到 Docker `ContainerCreate` 请求体的确定性映射：

| `engine.Spec` 字段 | 容器环境变量（传递至内部 QEMU/KVM） | Docker `HostConfig` 硬隔离参数 | 说明 |
|---|---|---|---|
| `CPU` (核数) | `CPU_CORES=<CPU>` | `NanoCpus = int64(CPU) * 1e9` | 双层限额：Guest 看到精确核数，宿主 Cgroup 防止 QEMU 线程超用 |
| `MemoryMiB` | `RAM_SIZE=<MemoryMiB>M` | `Memory = int64(MemoryMiB+512) * 1024 * 1024`<br>`MemorySwap = Memory`（禁用 Swap 膨胀） | 容器硬限额比 Guest RAM 多预留 **512 MiB** 给 QEMU 进程开销，防止正常运行时触发宿主 OOM Killer |
| `DiskGiB` | `DISK_SIZE=<DiskGiB>G` | 挂载命名卷 `lwt-vm-<name>-storage:/storage` | 磁盘镜像落盘于独立命名卷，重启/重建容器不丢数据 |
| `OSFlavor` / `ISOURL` | `VERSION=<OSFlavor>` 或 `BOOT=<ISOURL>` | 镜像：`dockurr/linux:latest` 或 `dockurr/windows:latest` | 遵循镜像白名单，拒绝未授权自定义镜像 |
| `Isolation == vm` | `KVM=Y` | `Devices: [{PathOnHost:"/dev/kvm", ...}, {PathOnHost:"/dev/net/tun", ...}]`<br>`CapAdd: ["NET_ADMIN"]`<br>`PidsLimit: 1024` | **严禁 `Privileged: true`**；仅按最小权限白名单挂载 KVM/TUN 设备与 `NET_ADMIN` |

> **硬件改配（`UpdateHardwareLimits`）差异说明**：Docker 容器的 `NanoCpus` 与 `Memory` 可通过 `POST /containers/{id}/update` 热更新，但 QEMU 虚拟机的 `CPU_CORES`/`RAM_SIZE`/`DISK_SIZE` 依赖环境变量在启动时生效。因此 `DockerVMDriver` 将 `Capabilities.SupportsHardwareHotTune` 设为 `false`，改配时通过“停机 -> 保留命名卷重建容器 -> 重启”原子流程完成，并在 UI 明确提示“修改虚拟机规格需重启生效”。

### 4.5 网络与 Web 控制台（noVNC / PTY 经 `subpath_proxy` 接入）

1. **网络隔离模式**：
   - 默认创建并复用专属隔离桥接网络 `lwt-vm-net`（带标签 `lwt.managed=true`，独立子网），禁止容器使用 `--net=host`。
   - **noVNC 端口安全暴露**：容器内部 8006 端口（noVNC）仅映射至宿主回环地址 `127.0.0.1:<ephemeral-port>`（或当 `lxc-manager` 与 VM 容器同处共享网络时直接通过容器内网 IP:8006 反代），**绝不绑定 `0.0.0.0`** 暴露到局域网/公网。
   - **业务端口转发**：复用插件现有 `internal/network/portmap.go` 或 Docker 容器启动时受控声明的 `PortBindings`。
2. **noVNC 与 WebSocket 终端经 `subpath_proxy` 统一鉴权反代**：
   - 参考 [`plugins/tool-manager/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/tool-manager/plugin.json#L28-L69)，在 `lxc-manager/plugin.json` 中升级声明 `ingress.routes`（`transport.mode: "subpath_proxy"`、`security.auth: "platform_session"`），由 LWT 平台统一拦截外部请求并注入 `X-LWT-Internal-Secret` 与 `X-LWT-Auth-Type: AdminSession`。
   - `lxc-manager` 内部新增两条控制台路由（均强制管理员鉴权 + `assertOwned` 所有权校验 + Origin 校验）：
     - **`/vnc/{name}/*`**：基于 Go 标准库 `httputil.ReverseProxy` 反向代理至对应 VM 容器的 `127.0.0.1:<novnc-port>`（自动支持 HTTP 静态页与 WebSocket `websockify` Upgrade），前端通过 iframe 嵌入展示完整图形桌面。
     - **`/ws/console?instance={name}`**：统一 WebSocket 终端入口。Incus 侧桥接 `/1.0/instances/{name}/console`；Docker-VM 侧通过容器 `exec` 接入内部串口/QEMU Monitor 或 SSH 代理（若 Guest 未装 SSH 则引导用户使用 noVNC）。

### 4.6 镜像与模板体系

扩展 [`internal/templates/templates.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/templates/templates.go)，为 `ImageTemplate` 增加 `Backend`、`Isolation`、`ImageRef`、`OSFlavor` 字段，提供开箱即用的多后端模板库：

| 模板 ID | 适用后端 | 镜像 / Flavor | 推荐配置 | 典型用途 |
|---|---|---|---|---|
| `alpine-3-21` / `debian-12` / `ubuntu-24-04` | `incus` | Incus 指纹（既有） | 1~2C / 512~2048M / 5~15G | 轻量级系统容器 |
| `dvm-ubuntu-desktop` | `docker-vm` | `dockurr/linux` (`VERSION=ubuntu`) | 2C / 4096M / 32G | Ubuntu 完整桌面/内核虚拟机（含 noVNC） |
| `dvm-debian-12` | `docker-vm` | `dockurr/linux` (`VERSION=debian`) | 2C / 2048M / 20G | Debian 12 独立内核虚拟机 |
| `dvm-alpine-vm` | `docker-vm` | `dockurr/linux` (`VERSION=alpine`) | 1C / 1024M / 10G | 超轻量 KVM 独立内核实验机 |
| `dvm-win11` | `docker-vm` | `dockurr/windows` (`VERSION=11`) | 4C / 8192M / 64G | Windows 11 完整图形虚拟机（noVNC/RDP） |
| `dvm-custom-iso` | `docker-vm` | `dockurr/linux` (`BOOT=<HTTPS ISO>`) | 用户自定义 | 任意自定义 Linux ISO 安装 |

### 4.7 导入导出与孤儿容器/异常自愈

- **流式导入与导出（Export / Import）**：
  - **导出**：要求实例处于 `Stopped` 状态（防止运行中 qcow2 脏读损坏）；启动一个一次性短生命周期只读辅助容器（或直接在卷挂载点）将 `lwt-vm-<name>-storage` 与元数据文件 `lwt-vm-manifest.json`（含 `Spec`、校验和）打包为 `tar.gz` 流式输出至 HTTP 响应。
  - **导入**：解析上传的 `tar.gz`，校验 `lwt-vm-manifest.json` 合法性及路径穿越防护（拒绝 `..` 与绝对路径符号链接），创建新命名卷写入磁盘镜像，再按 `ImportRequest.NewName` 创建带有新所有权标签的 VM 容器。
- **孤儿容器与异常自愈（Orphan Reconciliation）**：
  - 在 `lxc-manager` 启动时及后台定时任务中，交叉比对 `jobs.Store` 已完成记录与 Docker Engine 中 `lwt.managed=true` 的容器/卷集合：
    - **场景 A（容器存在但 `jobs.Store` 无记录，如创建中途进程崩溃）**：标记状态为 `Orphaned`，在 UI“待核对任务”区高亮展示，提供【纳管】或【安全清理】显式按钮，**绝不自动静默删除数据**。
    - **场景 B（`jobs.Store` 有记录但容器被外部手工删除）**：在 `ManagedInstance` 中标记 `Verified: false, DriftReason: "container_missing"`，提示管理员确认清理残留记录与端口映射。
    - **场景 C（容器已删除但专属卷 `lwt-vm-<name>-storage` 残留）**：在底层拓扑面板列出孤儿卷及占用体积，供管理员按需一键回收。

---

## 5. 安全边界与宿主探测门禁

### 5.1 `plugin.json` 权限与依赖声明演进

对 [`plugins/lxc-manager/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/plugin.json) 的声明演进规划如下：

1. **`permissions` 增量声明**：保留 `network:listen`、`storage:readwrite`、`socket:incus`，新增 `socket:docker`、`device:kvm`（所有权限均需部署层显式授予，不得静默提权）。
2. **`dependencies` 多后端可选依赖（全部 `required: false`）**：
   - 保留 `incus-service`。
   - 新增 `docker-engine`（`scope: host`，探测 `docker version --format '{{.Server.Version}}'`）。
   - 新增 `kvm-device`（`scope: host`，探测 `/dev/kvm` 字符设备存在性与可访问性；若平台探针仅支持命令，则使用 `sh -c 'test -c /dev/kvm && test -r /dev/kvm'`）。
   - 新增 `docker-sandbox`（`scope: host`，`recommended: false`，探测 `sbx --version`）。
3. **`ingress` 升级**：引入 `subpath_proxy` 路由以支持 noVNC 静态资源与 WebSocket 升级（与 [`plugins/tool-manager/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/tool-manager/plugin.json#L28-L69) 保持一致），同时严格维持 `auth: "platform_session"` 与本地回环监听 `127.0.0.1:{port}`。

### 5.2 `/var/run/docker.sock` 安全接入与最小权限红线

直接将宿主 `/var/run/docker.sock` 挂载给容器在安全上等价于宿主 root 权限。本方案采取**分层防御策略**：

| 安全维度 | 强制门禁规则 |
|---|---|
| **Socket 接入分级** | **生产推荐**：通过受限 Docker Socket Proxy（如仅放行 `CONTAINERS`/`IMAGES`/`VOLUMES`/`NETWORKS`/`INFO`/`EXEC` 且禁用 `SWARM`/`SECRETS`/`SYSTEM`）暴露给 `DOCKER_HOST`；**开发/单机场景**：由管理员显式挂载 `/var/run/docker.sock` 并配置最小权限。 |
| **容器创建安全白名单** | `DockerVMDriver` 代码级硬编码禁止：`Privileged=true`、`PidMode="host"`、`NetworkMode="host"`、`IpcMode="host"`、任意宿主目录 `Bind` 挂载、除 `NET_ADMIN` 外的其它 `CapAdd`、除 `/dev/kvm` 与 `/dev/net/tun` 外的其它设备透传。 |
| **镜像与 URL 白名单** | 默认仅允许白名单镜像前缀（`dockurr/linux`、`dockurr/windows`、`qemux/qemu`，可通过管理员环境变量 `LXC_DOCKER_VM_ALLOWED_IMAGES` 扩展）；自定义 `ISOURL` 仅允许 `https://` 且必须通过 DNS 解析校验阻断 `127.0.0.0/8`、`10.0.0.0/8`、`169.254.0.0/16` 等内网 SSRF 地址。 |
| **鉴权与防直连** | 延续 [`internal/server/server.go:93-101`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/server/server.go#L93-L101) 强校验：每个 HTTP 与 WebSocket 请求必须同时通过 `X-LWT-Internal-Secret` 常量时间比对与 `X-LWT-Auth-Type == AdminSession`。 |

### 5.3 宿主探测门禁与只读/降级策略

启动与周期探测按以下判定表决定 `docker-vm` 后端状态，严禁模糊降级：

| Docker Socket 可达 | Docker API ≥ 1.43 | `/dev/kvm` 可读写 | 探测结果 (`engine.Status`) | 允许的操作 |
|---|---|---|---|---|
| 否（文件不存在/连接拒绝） | — | — | `Unavailable` | 不可选；提示未检测到 Docker Engine |
| 是（权限拒绝 `EACCES`） | — | — | `NeedsPermission` | 不可选；提示将插件运行用户加入 docker 组或配置 Socket Proxy |
| 是 | 否 | — | `RequiresSetup` | 不可选；提示升级宿主 Docker Engine |
| 是 | 是 | 否（无 KVM 或无权限） | `RequiresSetup`（只读降级） | **仅允许只读发现/查看/停止/删除已有实例，禁止创建与启动新 VM**（防止无 KVM 软模拟导致 CPU 100% 拖垮宿主） |
| 是 | 是 | 是 | `Ready` | 全功能可用 |

---

## 6. 前端 UI/UX 与 API 契约演进

### 6.1 API 契约演进清单

| 端点 | 方法 | 变更类型 | 请求 / 响应契约要点 |
|---|---|---|---|
| `/api/backends` | `GET` | **新增** | 返回所有已注册后端列表：`{ activeBackend, locked, backends: [{ id, name, status, version, reason, features, priority }] }` |
| `/api/backends/select` | `POST` | **新增** | 请求 `{ backend: "docker-vm" }`；若非环境变量锁定且目标状态为 `Ready`/`RequiresSetup`（只读），切换当前视图默认后端 |
| `/api/capabilities` | `GET` | **演进** | 返回当前活跃后端的 `engine.Capability`（含完整 `features: EngineCapabilities` 布尔矩阵） |
| `/api/templates` | `GET` | **演进** | 支持 `?backend=incus\|docker-vm\|docker-sbx` 过滤，返回带 `backend`、`isolation`、`imageRef`、`osFlavor` 的模板列表 |
| `/api/preflight` | `POST` | **演进** | 接收 `engine.Spec`，返回 `{ allowed, reasons, warnings, kvmAvailable }` |
| `/api/instances` | `POST` | **演进** | 接收 `{ key, spec: engine.Spec }`，按 `spec.backend` 路由 |
| `/api/discovery` | `GET` | **演进** | 实例对象新增 `backend`、`isolation`、`vncAvailable`、`readOnly` 字段 |
| `/ws/console` | `GET (WS)` | **新增** | 升级为交互式 PTY 终端 WebSocket（按实例所有权自动路由至 Incus 或 Docker） |
| `/vnc/{name}/*` | `GET / WS` | **新增** | 仅当实例属于 `docker-vm` 且 `Running` 时反代至内部 noVNC 服务 |

### 6.2 前端 UI/UX 自适应改造设计

基于现有 [`ui/index.html`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/ui/index.html) 与 [`ui/app.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/ui/app.js) 演进，不破坏现有样式体系与 `FE-CONTAINER-HEIGHT-LIMIT` 等前端门禁：

1. **顶部多后端选择器**：
   - 在 `header-subtitle` 区域将单一 `engine-badge` 升级为**后端切换胶囊组**（如 `Incus [离线]` | `Docker VM (KVM) [就绪]`），展示各后端实时探活状态与版本号。
   - 其它后端存在的实例在卡片右上角显示来源徽章（如 `来自 Incus · 只读`），避免用户困惑。
2. **能力自适应渲染矩阵**（由 `/api/capabilities` 的 `features` 驱动）：

   | UI 入口 / 按钮 | 依赖能力字段 | 不支持时的前端表现 |
   |---|---|---|
   | 「打开桌面 (noVNC)」按钮与抽屉 | `supportsVnc` | 隐藏（Incus 容器不显示；Docker VM 运行中显示） |
   | 「Web 终端」按钮 | `supportsWebSocketTerminal` 或 `supportsExec` | 不支持时禁用并显示 Tooltip 提示改用 noVNC |
   | 「在线调配硬件」按钮 | `supportsHardwareHotTune` | `false` 时展示“改配规格（需重启生效）”并弹出重启确认 |
   | 「热快照」按钮 | `supportsHotSnapshot` | 隐藏或灰显提示“当前后端仅支持停机归档导出” |
   | 「导出 / 导入」按钮 | `supportsExportImport` | 按能力显隐 |

3. **新建抽屉差异化动态表单**：
   - 选择后端或点击模板卡片时，表单自动切换可见字段组：
     - **Incus 模式**：显示镜像指纹选择、存储池、受管网桥/物理网卡直连（`macvlan:`/`bridged:`）。
     - **Docker-VM 模式**：隐藏 Incus 存储池与指纹字段；显示 **OS 发行版预设**（Ubuntu/Debian/Alpine/Win11/自定义 HTTPS ISO）、**磁盘大小（GiB）**、**虚拟网络**（默认 `lwt-vm-net`）以及 **KVM 硬件加速状态提示条**；自动校验最小内存/磁盘推荐值并实时反馈预检结果。

---

## 7. 分阶段实施路线图、验收门禁与回退预案

### 7.1 分阶段实施路线图（P0 / P1 / P2）

| 阶段 | 核心交付物 | 关键改动范围 | 预计工作量 |
|---|---|---|---|
| **P0：模型解耦与路由重构** | ① 新建 `internal/engine` 统一模型与两层预检；<br>② `AdaptiveDriver` 重构为 `BackendRouter` + `BackendRegistry`；<br>③ 禁用默认静默降级 Mock，落盘按实例标签定向写路由；<br>④ 保持现有 Incus 与 Mock 行为 100% 回归通过。 | `internal/engine/*`、`internal/driver/*`、`internal/workflow/*`、`internal/server/*`、`cmd/lxc-manager/main.go` | 2~3 天 |
| **P1：Docker-VM 核心后端与 UI 适配** | ① 新增 `internal/docker`（零依赖 Unix Socket REST 客户端 + `DockerVMDriver`）；<br>② 实现 6 标签所有权强隔离与容器白名单安全红线；<br>③ 实现 CPU/Mem/Disk/KVM 映射与状态机对接；<br>④ 配置 `subpath_proxy` 与 `/vnc/{name}/*` noVNC 反代；<br>⑤ 扩展模板库、新增 `/api/backends` 与前端能力自适应 UI。 | `internal/docker/*`、`internal/templates/*`、`internal/server/*`、`plugin.json`、`ui/*` | 4~5 天 |
| **P2：导入导出、孤儿自愈与可选 microVM** | ① 命名卷 `tar.gz` 流式导出/导入与路径穿越校验；<br>② 孤儿容器/残留卷巡检与 UI 显式清理/纳管；<br>③ WebSocket 统一终端 (`/ws/console`)；<br>④ 可选扩展 `internal/sandbox`（`docker-sbx` microVM 驱动，检测到 `sbx` 自动开放）。 | `internal/docker/archive.go`、`internal/docker/reconcile.go`、`internal/sandbox/*`、`ui/*` | 3~4 天 |

### 7.2 可测试验收门禁

#### 1. Go 单元测试门禁（P0/P1/P2 均须通过）
- **命令**：`cd plugins/lxc-manager && go test -race -v ./...`
- **必测用例与失败判据**：
  - **路由测试**：① `LXC_BACKEND=docker-vm` 锁定模式下探测失败必须返回 `503`，不得降级至 `mock`；② 存在 Incus 实例时切换到 Docker-VM 视图，针对该 Incus 实例的启停仍路由至 `IncusDriver`；③ 未设置 `LXC_ALLOW_MOCK_FALLBACK=1` 时后端全离线不得出现假实例。
  - **安全红线测试（基于 `httptest.NewServer` 模拟 Docker Engine）**：① 尝试对缺少 `lwt.managed=true` 或 `lwt.job` 不匹配的容器执行 `DeleteInstance` / `ChangeState` / `Exec` / `ExportInstance`，**必须返回 `ErrOwnershipMismatch` 且严禁发出 Docker DELETE/POST 请求**；② 校验 `CreateOwned` 生成的 JSON 请求体中 `HostConfig.Privileged` 必为 `false`、`NetworkMode != "host"`、`PidMode != "host"`、且 `Labels` 包含全部 6 个所有权标签；③ 校验 `ISOURL` 传入 `http://127.0.0.1/a.iso` 或 `file:///etc/passwd` 被 `ValidateSpec` 拒绝。
  - **KVM 降级测试**：当模拟环境无 `/dev/kvm` 时，`Probe()` 返回 `RequiresSetup`，`Preflight()` 拒绝创建，但 `Discover()` 与 `DeleteInstance()` 仍可正常执行。

#### 2. 平台与前端契约门禁
- **命令**：
  - `node scripts/verify-fast.mjs`
  - `node scripts/verify-ui-and-agent-contracts.mjs`
  - 新增 `tests/frontend/lxc-manager-multibackend.test.mjs`（覆盖后端切换、能力矩阵显隐、`subpath_proxy` 路径与 WebSocket Origin 拒绝分支）。
- **失败判据**：任一静态门禁、契约测试或浏览器控制台 `pageerror` 均视为不通过。

#### 3. 一次性主机真机验收清单（仅限隔离测试主机）
仿照 [`plugins/lxc-manager/README.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/README.md#L21-L35) 的安全测试规范，新增受保护的集成测试 `TestRealDockerVMLifecycle`：
- **输入条件**：设置 `LWT_DOCKER_TEST_ENABLE=1` 与 `LWT_DOCKER_TEST_CONFIRM_DISPOSABLE_HOST=I_UNDERSTAND_THIS_IS_A_DISPOSABLE_HOST`，运行 `go test ./internal/docker -run '^TestRealDockerVMLifecycle$' -v -count=1`。
- **预期结果**：
  1. 成功探测 Docker Engine 与 `/dev/kvm`，状态为 `Ready`。
  2. 创建一个带随机后缀名与 6 个 `lwt.*` 标签的 `dvm-alpine-vm` 实例（1C / 1024MiB / 10GiB）。
  3. 核对 `docker inspect`：`HostConfig.Privileged == false`、`NanoCpus == 1e9`、`Memory == 1536MiB`、`/dev/kvm` 已挂载。
  4. 探活 noVNC 8006 端点返回 `200 OK`；通过平台 `subpath_proxy` 访问 `/plugins/lxc-manager/vnc/<name>/` 在浏览器正常渲染画面且无 Console Error。
  5. 执行优雅关机（`stop`）-> 删除实例 -> 校验容器与专属卷 `lwt-vm-<name>-storage` 均已彻底清理，且宿主其它无关容器零受影响。
- **失败判据**：任一步骤超时、出现非预期特权标志、或清理后残留容器/卷即判定失败，并在日志打印实例名与 `lwt.job` 供人工核查。

### 7.3 风险矩阵与回退预案

| 风险项 | 影响 | 缓解措施 |
|---|---|---|
| 平台 `subpath_proxy` WebSocket Upgrade 鉴权头透传异常 | noVNC / WS 终端握手失败 | P1 动手前先用最小探针在 Dev/ProdForDev 验证 `subpath_proxy` WS 升级行为；若平台网关不支持，先在平台网关补齐 WS 升级透传再上线控制台 |
| 容器内 `/dev/kvm` 属组权限（当前 GID 104）不匹配 | QEMU 报 `Permission denied` 无法开启 KVM | 在 `DockerVMDriver` 启动前明确检查 `/dev/kvm` 读写权限并在 `Probe.Reason` 给出精确的 `group_add` 修复指引 |
| 大体积 VM 镜像（如 Windows 64GiB）撑爆宿主磁盘 | 影响宿主其它服务稳定性 | 强制 `evidence.HostEvidenceProvider` 扣除至少 10GiB 宿主安全余量；`Preflight` 对磁盘空间不足硬拒绝 |

**分阶段回退预案**：
- **触发条件**：上线后出现插件崩溃、Incus 既有功能回归、noVNC 内存/句柄泄漏或 Docker Socket 异常阻塞。
- **即时回退操作（零数据损失）**：
  1. **配置级秒级关闭**：设置环境变量 `LXC_BACKEND=incus` 并通过 `POST /api/Plugins/lxc-manager/Restart` 重启插件，即刻冻结 `docker-vm` 后端入口（已创建的 VM 容器及命名卷保持原样不受影响）。
  2. **二进制级热更回滚**：通过插件热更新通道（`scripts/deploy-remote.ps1 -HotUpdatePlugin lxc-manager`）回滚至上一稳定版本 `lxc-manager` 静态二进制与 `plugin.json`。
- **恢复验证**：执行 `GET /plugins/lxc-manager/api/capabilities` 返回 `200`，检查既有 Incus 容器列表正常展示、宿主所有 Docker 容器状态无异常，且 `scripts/accept-live.ps1 -Target ProdForDev -Mode AutoOnly -CaseFilter "PLG-*"` 全绿通过。
