# 服务运维中枢（Services Hub）全栈系统管理与 Docker 增强可行性及架构方案

> **文档状态**：正式架构与可行性方案（未修改业务源码）  
> **目标路径**：`docs/services-hub-system-ops-and-docker-enhancement-feasibility-and-architecture-plan.md`  
> **适用范围**：LinuxWebTool（.NET 10 Native AOT 后端 + 零构建 Vanilla ESM 前端 + 特权容器宿主穿透体系）

---

## 1. 背景、目标、非目标与约束

### 1.1 现状事实（基于真实代码核实）
- **服务中枢架构已成型**：前端 [`ServicesView.js`](../src/LinuxWebTool.WebHost/wwwroot/app/views/ServicesView.js) 已通过 `MODULE_CATALOG` 分组承载 5 个子模块（`Docker`、`Systemd`、`OpenSSH`、`Samba`、`网络网卡与防火墙`）。
- **Docker 引擎零依赖直连**：[`DockerEngineAdapter.cs`](../src/LinuxWebTool.Infrastructure/Features/Services/Adapters/Docker/DockerEngineAdapter.cs) 已通过 `SocketsHttpHandler` + `UnixDomainSocketEndPoint` 直连 `/var/run/docker.sock`，天然兼容 .NET 10 Native AOT。
- **宿主穿透与能力探测已就绪**：[`ServiceEnvironmentDetector.cs`](../src/LinuxWebTool.Infrastructure/Features/Services/Detectors/ServiceEnvironmentDetector.cs) 与 [`SystemServiceConfigAdapter.cs`](../src/LinuxWebTool.Infrastructure/Features/Services/Adapters/Config/SystemServiceConfigAdapter.cs) 已具备宿主机 PID 1 命名空间穿透（`nsenter`）与发行版/协议栈画像探测能力。
- **监控与插件生态**：`SystemStatus` 已采集 CPU/内存/磁盘/网卡/进程；插件体系已有 `disk-explorer`、`docker-storage-guard`、`lxc-manager`、`tool-manager` 等常驻扩展先例。

### 1.2 核心目标
1. **最大化覆盖运维高频能力**：在服务运维中枢内扩展并增强 **Docker 深度治理**、**主机名与内核基础**、**进程管理**、**内存与 Swap 管理**、**CPU 调频管理**、**全局代理配置**、**网络与网卡管理**、**磁盘与分区管理**、**系统软件包管理**。
2. **高危操作强制双重确认 + 后端强校验**：所有中高危及破坏性操作不仅在前端弹窗二次确认，更由**后端签发短效一次性确认令牌（`confirmToken` + `argsHash` 绑定）**，高危操作须用户手动输入精确目标标识（容器名/设备路径/主机名/网卡名）并通过防自杀校验后方可执行。
3. **跨发行版自适应与零停机安全回滚**：通过能力探测自动适配 Debian/Ubuntu、Alpine、RHEL/CentOS、Unraid（无 systemd）等宿主环境；网络变更与 Docker 升级/重建内置自动回滚状态机。

### 1.3 非目标与红线约束
- **非目标**：不替代专业存储阵列编排（如 ZFS/Ceph 集群初始化）、不做内核实时热补丁（kpatch）、不引入重型数据库或反射密集型 NuGet 依赖（避免破坏 Native AOT 体积与启动速度）。
- **安全红线**：
  - 严禁允许终止 PID 1、自身 LWT 容器/进程、内核线程；
  - 严禁允许格式化/分区正在挂载的设备、根分区（`/`）、`/boot`、`/var/lib/docker` 或 LWT 数据卷所在物理盘；
  - 任何代理配置中的账号密码与敏感环境变量**严禁明文落盘日志或回显**。

### 1.4 事实、推断与待验证项
| 类别 | 说明 |
| :--- | :--- |
| **已核实事实** | `DockerEngineAdapter` 直连 `/var/run/docker.sock`；宿主机容器具备特权 `nsenter` 穿透能力；生产镜像为 Alpine Native AOT，`ProdForDev` 为 Ubuntu 24.04。 |
| **合理推断** | Docker Engine API v1.41+ 均支持 `/containers/{id}/update`、`/images/create`、`/containers/create`；现代 Linux 均带 `ip -j`、`lsblk -J`。 |
| **待验证项** | 目标宿主机是否安装 `smartmontools`（`smartctl -j`）、`parted`/`sgdisk`；虚拟机（PVE/KVM）是否暴露 `/sys/devices/system/cpu/cpu0/cpufreq`；Unraid 宿主机无 `hostnamectl`/`apt` 时的降级路径需在真机实测。 |

---

## 2. 业界主流方案对比与第三方库复用评估

### 2.1 业界主流开源方案对比

| 方案 | 核心架构 | 值得借鉴的设计 | LWT 不直接照搬的原因 |
| :--- | :--- | :--- | :--- |
| **Cockpit**（Red Hat） | 模块化 Web 面板 + D-Bus / `storaged` / `NetworkManager` | 能力探测驱动 UI 显隐；网络修改失联自动回滚；清晰的硬件/存储/服务分层 | 强绑定 systemd 与 D-Bus，无法覆盖 Unraid/Alpine 等容器化精简宿主 |
| **1Panel**（Go） | 现代轻量 Linux 运维台 | Docker 容器「编辑参数/一键升级」原子重建与回滚；Swap 文件一键配置；简洁的进程管理 | 重型自管栈（SQLite+内置代理栈），LWT 保持单二进制轻量化更优 |
| **Portainer / Dockge** | Docker 生命周期与 Compose 治理 | `POST /containers/{id}/update` 在线热调资源限额；Duplicate/Edit 差异对比重建 | 纯容器视角，缺少宿主机系统、硬件与网络治理 |
| **Webmin** | 全量 Linux 系统管理 | 覆盖面广（主机名/sysctl/磁盘/包管理） | 交互陈旧、缺乏高危护栏与自动回滚机制 |

### 2.2 基础设施与第三方库复用策略（AOT 优先）

| 能力层 | 推荐复用/实现方案 | 否决方案及理由 |
| :--- | :--- | :--- |
| **Docker 引擎增强** | 直接扩展现有 `DockerEngineAdapter`（Unix Socket HTTP + `System.Text.Json` SourceGen） | 否决 `Docker.DotNet`（重度依赖 `Newtonsoft.Json` 反射，Native AOT 裁剪风险高且增加体积） |
| **硬件/磁盘/网络只读采集** | 直接读取 `/proc`、`/sys` + 调用标准 JSON CLI（`lsblk -J -b`、`ip -j`、`smartctl -j`、`findmnt -J`） | 否决手写复杂正则解析人类可读表格（多发行版格式易碎） |
| **系统变更执行** | 复用宿主机 `nsenter` 适配器 + 策略模式分派发行版实现（`INetworkStackAdapter` / `IPackageManagerAdapter`） | 否决硬编码单一发行版命令（如写死 `apt` 或 `netplan`） |
| **重型可选模块（P3）** | 复杂分区/LVM 或深度包仓库同步可按需下沉为 Go 常驻插件（复用 `shirou/gopsutil`、`vishvananda/netlink`） | 避免将低频重型逻辑全部编入主程序 AOT ELF |

---

## 3. 整体架构设计与核心模式

### 3.1 C4 组件架构图

```mermaid
flowchart TB
  subgraph FE["前端：ServicesView (MODULE_CATALOG)"]
    Nav["分组导航：容器引擎 / 主机与资源 / 网络与代理 / 存储与软件"]
    SubViews["子模块视图（Docker / Host / Process / Memory / CPU / Network / Proxy / Disk / Packages）"]
    DangerModal["统一高危双重确认弹窗 (DangerConfirmModal)"]
  end

  subgraph API["WebHost：ServicesHubController & SSE 流"]
    Auth["Admin JWT / API Key 权限守卫"]
    ConfirmGate["HighRiskConfirmGuard (confirmToken + argsHash + TTL)"]
    Audit["统一运维审计日志 (AuditLog)"]
  end

  subgraph APP["Application：ServicesHubOrchestrator"]
    Cap["CapabilityProbe (能力探测矩阵)"]
    DockerOrch["DockerUpgrade & Recreate FSM"]
    NetGuard["NetworkSafeMode (60s 失联自动回滚)"]
    SysOrch["HostOps / Process / Swap / Cpu / Disk / Pkg"]
  end

  subgraph INFRA["Infrastructure：零依赖适配器层"]
    DockerSock["DockerEngineAdapter (/var/run/docker.sock)"]
    ProcSys["ProcFs / SysFs 直接读写 (/proc, /sys)"]
    Nsenter["HostNsenterRunner (PID 1 穿透)"]
    Adapters["策略适配器：Netplan/NM/Networkd · Apt/Dnf/Apk"]
  end

  Nav --> SubViews
  SubViews --> DangerModal
  SubViews --> Auth
  DangerModal --> ConfirmGate
  Auth --> ConfirmGate --> Audit
  ConfirmGate --> APP
  DockerOrch --> DockerSock
  SysOrch --> ProcSys
  SysOrch --> Nsenter --> Adapters
  NetGuard --> Nsenter
  Cap --> DockerSock
  Cap --> ProcSys
  Cap --> Nsenter
```

### 3.2 设计模式选型（克制且精准）
- **策略模式（Strategy）**：网络协议栈（`Netplan` / `NetworkManager` / `SystemdNetworkd`）、包管理器（`Apt` / `Dnf` / `Apk`）按探测结果动态路由。
- **有限状态机（FSM）**：Docker 镜像升级与动态重建（`Inspect → Pull → StageCreate → StopOld → StartNew → HealthVerify → Commit / AutoRollback`）；网络变更安全模式（`Snapshot → Apply → AwaitHeartbeat(60s) → Commit / AutoRevert`）。
- **责任链 / 装饰器（Guard + Audit）**：所有写接口统一经过「防自杀黑名单 → 风险等级判定 → `confirmToken` 校验 → 执行 → 审计落盘」。

---

## 4. 统一风险分级与双重确认机制（核心安全契约）

### 4.1 四级风险判定表

| 风险等级 | 典型操作 | 前端交互要求 | 后端强制校验 | 审计级别 |
| :---: | :--- | :--- | :--- | :---: |
| **L0（只读）** | 列表查询、`lsblk`/`smartctl`/容器 `inspect`/可升级包检查 | 直接执行 | 常规认证 | 普通 |
| **L1（低危可逆）** | 修改主机名、调整 `swappiness`、切换 CPU governor、容器热调 CPU/内存限额 | 标准单次确认或直接提交 + Toast | 参数白名单校验 | 记录 |
| **L2（中高危）** | 终止非关键进程、`drop_caches`、修改全局代理、重启 Docker Daemon、容器镜像升级/重建、安装/升级软件包 | **双重确认弹窗**：展示变更 Diff/影响面摘要 → 勾选「我已知晓影响」→ 点击确认 | **必须携带有效 `confirmToken`**（预检接口签发，绑定 `action` + `argsHash`，60s 过期，单次消费） | 高危告警 |
| **L3（极高危/破坏性）** | **强制 `SIGKILL` 关键服务**、**修改静态 IP/网关/关闭网卡**、**关闭/删除 Swap**、**磁盘分区/格式化/扩容**、**卸载系统软件包**、**删除容器含数据卷** | **强双重确认弹窗**：展示 Dry-Run 预览与受影响资源 → **手动输入精确目标标识**（如 `/dev/sdb1`、`eth0`、容器名）→ 3 秒冷静期按钮解锁 | **`confirmToken` + `typedTarget` 精确匹配 + 防自杀黑名单 + 自动快照/回滚钩子** | 极高危强制留痕 |

### 4.2 后端强制双重确认协议（两阶段 Prepare → Execute）

```mermaid
sequenceDiagram
  participant U as 用户 / 前端
  participant API as ServicesHub API
  participant Gate as ConfirmTokenStore (内存/60s TTL)
  participant Exec as 宿主执行器

  U->>API: POST /api/Services/ops/prepare { action, target, params }
  API->>API: 防自杀黑名单检查 + 参数合法性 + 生成 Dry-Run 影响预览
  API->>Gate: 签发一次性 confirmToken (绑定 userId + action + sha256(params))
  API-->>U: 200 { riskLevel: "L3", preview, requireTypedTarget: "/dev/sdb1", confirmToken, expiresAt }
  Note over U: 前端弹出 DangerConfirmModal<br/>用户核对 Dry-Run 预览并手动输入 "/dev/sdb1"
  U->>API: POST /api/Services/ops/execute { confirmToken, typedTarget, action, target, params }
  API->>Gate: 校验并原子消费 confirmToken（过期/重放/参数篡改/目标不匹配均 409/403 拒绝）
  API->>Exec: 执行变更（带快照与失败回滚）
  Exec-->>API: 执行结果 + 审计记录
  API-->>U: 200 { success, output, rollbackAvailable }
```

### 4.3 网络变更「60 秒失联自愈（Dead Man's Switch）」
修改宿主机网卡静态 IP、网关、关闭网卡或改动防火墙默认策略时：
1. 变更前自动快照当前网络配置并启动宿主机侧独立看门狗定时器（默认 `60s`，运行在独立进程/临时 systemd transient timer，不依赖 LWT 进程存活）。
2. 变更应用后前端进入倒计时确认栏：「新网络配置已生效，请在 60 秒内点击【确认保留】」。
3. 若用户在 60 秒内成功调用 `POST /api/Services/network/confirm-commit`，则撤销定时器并持久化配置；若因配错 IP 导致浏览器失联，60 秒到期后看门狗**自动回滚旧配置并恢复网络连通**。

---

## 5. 九大功能域详细设计与契约

### 5.1 模块分组规划（扩展 `ServicesView` `MODULE_CATALOG`）

| 导航分组 | 子模块 ID | 名称 | 核心能力 |
| :--- | :--- | :--- | :--- |
| **基础运行引擎** | `docker` | Docker 容器服务（**增强**） | 生命周期、日志、**硬件资源热调**、**动态参数编辑重建**、**镜像一键升级**、存储清理 |
| | `systemd` | Systemd 系统服务（已有） | 单元启停、自启管理、journalctl 日志 |
| | `process` | **进程管理（新增）** | 实时进程树/详情（Cmdline/CWD/FD）、`SIGTERM`/`SIGKILL`/`SIGHUP`、`renice` |
| **主机与硬件资源** | `host` | **主机与内核（新增）** | 主机名修改、时区/NTP、常用 `sysctl` 模板 |
| | `memory-cpu` | **内存 / Swap / CPU（新增）** | Swapfile 创建/扩缩/启停、`swappiness`、`drop_caches`、CPU 调频策略（governor/频率/Turbo） |
| | `disk` | **磁盘与分区（新增）** | `lsblk` 块设备拓扑、SMART 健康/温度体检、挂载/卸载、L3 强确认分区与格式化 |
| **网络与系统服务** | `network` | 网络网卡与防火墙（**增强**） | `ip -j` 网卡拓扑、静态 IP/DNS/网关（60s 防失联自愈）、UFW 规则 |
| | `proxy` | **全局代理配置（新增）** | 系统环境变量、Docker Daemon 代理、APT/CLI 代理分层下发与连通性测试 |
| | `ssh` / `samba` | OpenSSH / Samba（已有） | 维持现有能力 |
| | `packages` | **系统软件管理（新增）** | `apt`/`dnf`/`apk` 统一封装：已装列表、可升级检查、受控安装/更新/卸载（SSE 日志） |

### 5.2 Docker 引擎增强详细契约（复用 `/var/run/docker.sock`）
1. **硬件资源动态限制（L1，热生效不重启）**：
   - 端点：`POST /api/Services/docker/containers/{id}/resources`
   - 底层调用：`POST /containers/{id}/update`
   - 支持字段：`MemoryBytes`、`MemorySwapBytes`、`NanoCpus`（核数 × 1e9）、`CpuShares`、`PidsLimit`、`RestartPolicy`（`no`/`on-failure`/`always`/`unless-stopped`）。
2. **容器动态参数配置与安全重建（L2/L3，带自动回滚）**：
   - 端点：`GET /api/Services/docker/containers/{id}/inspect` → `POST /api/Services/docker/containers/{id}/recreate`
   - 支持修改：环境变量 `Env`（敏感项脱敏显示，留空保留原值）、端口映射 `PortBindings`、挂载卷 `Binds`、网络模式、重启策略、特权/设备映射（如 `/dev/dri`）。
   - **原子回滚流**：
     1. 拉取完整 `inspect` JSON 作为基线；
     2. 停止旧容器并重命名为 `<name>-lwt-backup-<ts>`；
     3. 用合并后的配置创建并启动同名新容器；
     4. 探测运行状态（含 Healthcheck，超时 30s）；成功则按用户选项清理或保留备份容器；**若启动失败自动删除坏容器并把备份容器改回原名重新拉起**。
   - **防自杀守卫**：若目标容器 ID 匹配当前 LWT 容器自身（通过 `/proc/self/cgroup` 或容器名判定），强制拒绝在线重建并提示使用 `deploy-remote.ps1` 外部管线。
3. **镜像一键升级（L2，SSE 实时进度）**：
   - 端点：`POST /api/Services/docker/containers/{id}/upgrade`（SSE 推送拉取层进度）
   - 逻辑：解析当前容器镜像 `repo:tag` → `POST /images/create` 拉取最新 digest → 比对旧 `ImageId`（一致则返回「已是最新」不重启）→ 有新版本则走上述安全重建 FSM（失败自动回滚旧镜像容器）。
4. **镜像更新定时与手动扫描（L0，只查 Digest 不拉取镜像层）**：
   - 端点：`GET /api/Services/docker/image-updates`（读取持久化缓存与定时配置）、`POST /api/Services/docker/image-updates/scan`（手动触发全量或单容器立即扫描，带并发防重入锁）、`PUT /api/Services/docker/image-updates/schedule`（开关每日定时扫描与每日执行时间，默认 `03:30`）。
   - 底层机制：复用 `/var/run/docker.sock` 的 `GET /distribution/{image}/json`（自动继承宿主机私仓凭据与 Docker 代理）对比本地 `RepoDigests`，返回 `UpdateAvailable` / `UpToDate` / `LocalOnly`（本地自建镜像自动跳过）/ `CheckFailed`（单条隔离不阻塞其余镜像）。
   - 前端闭环：在 `DockerSubmodule` 顶部显示「扫描更新」按钮、定时开关与「可升级 N」角标；有更新的容器行展示「有更新」徽章，点击直达「镜像升级」Tab 并走双重确认。

### 5.3 主机、进程、内存/Swap、CPU、全局代理、网络、磁盘与软件包核心接口一览

| 模块 | 关键 REST 端点 | 底层机制 | 风险等级 |
| :--- | :--- | :--- | :---: |
| **主机与内核** | `GET /api/Services/host/info`<br>`PUT /api/Services/host/hostname`<br>`PUT /api/Services/host/timezone`<br>`GET/PUT /api/Services/host/sysctl` | `hostnamectl` / `/etc/hostname` + `/etc/hosts`、`timedatectl`、白名单 `sysctl -w` + `/etc/sysctl.d/99-lwt.conf` | L1 / L2 |
| **进程管理** | `GET /api/Services/processes/{pid}/detail`<br>`POST /api/Services/processes/{pid}/signal`<br>`POST /api/Services/processes/{pid}/renice` | `/proc/<pid>/{cmdline,cwd,fd,status}`、`kill`、`renice`；黑名单拦截 PID 1 / 自身 / 内核线程 | L2 / L3 |
| **内存与 Swap** | `GET /api/Services/memory/state`<br>`POST /api/Services/memory/swapfile`（创建/扩容/启停）<br>`PUT /api/Services/memory/swappiness`<br>`POST /api/Services/memory/drop-caches` | `/proc/swaps`、`fallocate`+`chmod 600`+`mkswap`+`swapon`/`swapoff`+`/etc/fstab`、`/proc/sys/vm/*`；关闭 Swap 前强制校验 `MemAvailable > SwapUsed × 1.2` | L1 / L2 / L3 |
| **CPU 管理** | `GET /api/Services/cpu/governor`<br>`PUT /api/Services/cpu/governor` | 探测 `/sys/devices/system/cpu/cpu*/cpufreq/*`；虚拟机无节点时返回 `supported: false` 自动只读 | L1 |
| **全局代理** | `GET /api/Services/proxy/config`<br>`PUT /api/Services/proxy/config`<br>`POST /api/Services/proxy/test` | 分层写入：① `/etc/profile.d/lwt-proxy.sh` & `/etc/environment`；② `/etc/systemd/system/docker.service.d/http-proxy.conf`（可选重载 Docker）；③ `/etc/apt/apt.conf.d/99lwt-proxy` | L2 |
| **网络与网卡** | `GET /api/Services/network/interfaces`<br>`POST /api/Services/network/apply`（启动 60s 回滚）<br>`POST /api/Services/network/confirm-commit` | `ip -j addr/route/link` + 协议栈策略适配器（`netplan` / `nmcli` / `systemd-networkd`）+ 独立回滚定时器 | L3 |
| **磁盘与分区** | `GET /api/Services/disks/topology`（`lsblk -J -b`）<br>`GET /api/Services/disks/{dev}/smart`（`smartctl -j`）<br>`POST /api/Services/disks/mount-toggle`<br>`POST /api/Services/disks/partition` / `format` | 只读无风险；分区/格式化限定**未挂载 + 非系统盘/根盘/Docker盘** + L3 手动输入设备名（如 `/dev/sdb`）+ `wipefs`/`parted`/`mkfs` | L0 / L2 / L3 |
| **系统软件包** | `GET /api/Services/packages/list` & `upgradable`<br>`POST /api/Services/packages/action`（SSE 日志流） | 自动探测 `apt`/`dnf`/`apk` 适配器；卸载核心包（`systemd`/`openssh-server`/`docker*`/`libc*`）强制黑名单拒绝 | L2 / L3 |

---

## 6. 前端交互与安全体验规范

1. **统一 `<DangerConfirmModal>` 双重确认组件**（位于 `app/components/services/DangerConfirmModal.js`，≤ 250 行）：
   - 自动对接 `POST /api/Services/ops/prepare` 获取 `riskLevel`、`preview`（变更前后 Diff / 将执行的命令摘要）、`confirmToken`、`requireTypedTarget`。
   - **L2 模式**：展示影响面清单 + 勾选确认框。
   - **L3 模式**：展示红色警示横幅 + Dry-Run 预览 + **必须手动键入精确目标名称**（禁止粘贴或提示核对）+ 3 秒倒计时解锁确认按钮。
2. **能力自适应降级**：任何宿主机不支持的子能力（如虚拟机无 `cpufreq`、Unraid 无 `apt`/systemd、未装 `smartctl`）均在顶部显示清晰的能力状态徽章并自动置灰写按钮，而非报错崩溃。
3. **移动端与设计门禁合规**：
   - 所有新增子模块严格遵守 `frontend-gate.cjs`（非视图模块 ≤ 400 行、`FE-MOBILE-TOOLBAR-COLLAPSE`、`FE-MOBILE-NO-HSCROLL-TABLE`、`FE-TOKEN-COLOR` 与 `token-lint.cjs`）。
   - 宽表格在移动端自动切换为无横向滚动卡片列表。

---

## 7. 分期实施路线与可测验收标准

### 分期计划

| 阶段 | 交付范围 | 状态 / 工作量 | 核心价值 |
| :---: | :--- | :---: | :--- |
| **P0** | ① 统一高危双重确认底座（`ConfirmTokenStore` + `DangerConfirmModal` + 审计）<br>② **Docker 增强**（硬件限额热调、动态参数编辑重建、镜像一键升级 + 自动回滚） | **✅ 已落地并验收** | 解决最高频容器运维刚需，立好全站高危护栏底座 |
| **P1** | ① **Docker 镜像每日定时 + 手动更新扫描**（Digest 比对、持久化缓存、可升级徽章联动升级）<br>② **主机与内核**（主机名、时区、`sysctl`）<br>③ **进程管理**（详情、`SIGTERM`/`SIGKILL`/`renice`）<br>④ **内存/Swap 与 CPU 调频**（Swapfile、swappiness、`drop_caches`、cpufreq）<br>⑤ **全局代理配置**（系统/Docker/APT 分层下发与测试） | **✅ 已落地并验收** | 覆盖 80% 日常 Linux 宿主机调优、排障与镜像巡检需求 |
| **P2** | ① **磁盘拓扑与 SMART 健康体检**（`lsblk -J` + `smartctl -j` + 安全挂载联动）<br>② **网络网卡静态配置 + 60s 失联自动回滚（Dead Man's Switch）** | **✅ 已落地并验收** | 补齐硬件健康观测与安全网络配置 |
| **P3** | ① **磁盘分区/格式化/扩容**（严格白名单 + L3 强确认）<br>② **系统软件包管理**（`apt`/`dnf`/`apk` 适配器 + SSE 输出流） | **✅ 已落地并验收** | 完整闭环全栈系统与软件生命周期治理 |

### 可测验收标准
1. **双重确认安全门禁（自动化单测 + 负例测试）**：
   - L2/L3 写接口不带 `confirmToken`、重放已消费 Token、Token 过期（>60s）、或 `params` 与 `prepare` 阶段 `argsHash` 不一致时，一律返回 `403/409` 拒绝执行。
   - 防自杀负例：对 PID 1、自身 LWT 容器、根分区 `/` 发起删除/格式化/强杀请求，必须被后端拦截。
2. **Docker 原子重建与回滚验收**：
   - 热调某测试容器内存/CPU 限额，验证容器 PID 不变（未重启）且 `docker inspect` 限额已更新。
   - 故意传入错误启动命令触发重建失败，验证状态机在 30s 内自动恢复旧容器运行。
3. **网络失联自愈验收**：
   - 在测试容器/虚拟机模拟未调用 `confirm-commit`，验证 60s 后自动还原快照配置。
4. **前端与真机验收**：
   - `frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs`、`dotnet test` 全部通过；
   - 新增声明式真机探针写入 `scripts/acceptance-cases.json`，在 `ProdForDev`（`5272`）通过 `accept-live.ps1` 验收。

---

## 8. 回退方式
- 所有新增功能均按「子模块 + 独立 API 路由 + `MODULE_CATALOG` 声明」增量接入，不破坏现有 `Docker`/`Systemd`/`SSH`/`Samba`/`Network` 原有接口与行为。
- 任一阶段上线后若发现缺陷，可通过 `deploy-remote.ps1 -Mode Official -Rollback`（生产）或隐藏 `MODULE_CATALOG` 对应项秒级回退，数据卷与宿主机配置文件均保留自动快照（`.lwt.bak`）。
