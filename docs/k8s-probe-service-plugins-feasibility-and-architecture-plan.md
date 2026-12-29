# LWT 三大基础设施插件可行性评估与架构设计方案

> **覆盖范围**：
> 1. `k8s-manager`：Kubernetes 集群管理插件（原生识别并复用 LWT 远程主机与受控节点）
> 2. `server-probe`：多平台服务器探针插件（原生识别并复用 LWT 远程主机，保留 Linux / Windows / macOS / FreeBSD / ARM 多平台扩展）
> 3. `service-manager`：全类型服务与接口管理插件（HTTP / gRPC / 数据库 / Linux Systemd / Docker 等多协议探测与受控生命周期管理）
>
> **文档状态**：Architecture & Feasibility Proposal (v1.0)
> **目标底座**：LinuxWebTool (LWT) `manifestVersion: 3` Resident Go 插件体系 + `PluginHostBroker` 受控代理 + `notify-center` 统一告警

---

## 1. 可行性总评与结论 (Executive Summary)

### 1.1 总体结论：**高度可行（强烈建议按“共用底座 + 分阶段独立插件”实施）**

经过对 LWT 本地代码库与插件平台的深度调研，三大插件**完全契合** LWT 现有的 `manifestVersion: 3` 常驻原生微服务架构（`profile: "Resident"` + `runtime: "native"` + Go 静态 ELF + `subpath_proxy` + `platform_session`），且 LWT 已经具备关键的**安全基础设施**（`/api/PluginHostBroker/*` 脱敏主机清单与受控执行、`ISecurityPolicyEngine` 策略引擎、`high-risk:confirm` 高危操作二次确认、`notify-center` 统一通知中枢）。

### 1.2 三大插件可行性与定位矩阵

| 插件 ID | 中文名 | 建议端口 | 核心语言/栈 | 复用 LWT 宿主能力 | 可行性 | 复杂度 | 推荐实施顺序 |
| :--- | :--- | :---: | :--- | :--- | :---: | :---: | :---: |
| `server-probe` | 服务器探针中心 | `18131` | Go 1.24 + `gopsutil/v4` + SQLite WAL + Vanilla ESM | `PluginHostBroker/RemoteHosts`、`SystemStatus` 只读联邦、`notify-center` | **极高** | 中 | **Phase 1（最先落地）** |
| `service-manager` | 全类型服务管理 | `18133` | Go 1.24 + 多协议驱动 + SQLite WAL + Vanilla ESM | `PluginHostBroker/RemoteHosts`、`high-risk:confirm`、`notify-center` | **极高** | 中 | **Phase 2** |
| `k8s-manager` | Kubernetes 管理 | `18130` | Go 1.24 + `k8s.io/client-go` + Vanilla ESM | `PluginHostBroker/RemoteHosts`、`high-risk:confirm`、`notify-center` | **高** | 中高 | **Phase 3** |

> **端口分配核验**：当前 `plugins/*/plugin.json` 已占用最高端口为 `18127`（`reference-rag`），分配 `18130` / `18131` / `18133`（预留 `18132` 给 `server-probe` 可选独立 gRPC/WS 接入端口）与现有所有插件零冲突。

---

## 2. 本地基础设施调研与业界主流方案对标

### 2.1 LWT 现有基础设施盘点（可直接复用）

通过审计 LWT 源码，以下核心资产可直接作为三大插件的底座，**无需重复造轮子**：

1. **受控宿主代理 (`src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginHostBrokerEndpoints.cs`)**：
   - `GET /api/PluginHostBroker/RemoteHosts`：返回脱敏后的远程主机清单（`Id`, `Name`, `Host`, `Port`, `Protocol`, `Username`, `AuthType`, `HostKeyFingerprint`, `Tags`），**绝不泄露 SSH 私钥或密码明文**。
   - `POST /api/PluginHostBroker/RemoteHosts/{id}/exec`：经 `ISecurityPolicyEngine` 策略评估与 `ISecretScrubber` 脱敏的受控远程命令执行。
   - `hostCapabilities` 声明机制：已在 `remote-build` 验证（`remote-hosts:exec`、`managed-nodes:exec`、`high-risk:confirm`）。
   - **待微扩能力（Phase 0）**：
     - 新增 `remote-hosts:read`（仅读取主机清单，无需 `exec` 权限）；
     - 新增 `remote-hosts:tunnel`（受控本地端口转发 / SSH 隧道代理，供 `k8s-manager` 透传远端 `127.0.0.1:6443` APIServer 及 `service-manager` 探测内网数据库，全程不暴露私钥）。
2. **统一通知中枢 (`plugins/notify-center`, 端口 `18102`)**：
   - 支持 Webhook、企业微信、钉钉、飞书、Bark、ntfy、MQTT 等多渠道，三大插件只需在 `notify-center` 的 `allowedCallers` 中登记，即可复用持久化收件箱与多渠道推送。
3. **插件热更新与看门狗体系**：
   - `supervision.flappingThresholdSec` / `maxCrashRetries` 提供进程级防抖；
   - `deploy-remote.ps1 -HotUpdatePlugin <id>` 支持 5~8 秒零容器停机热更新。
4. **成熟 Go 插件参考范式**：
   - `plugins/remote-build`（LWT RemoteHost + ManagedNode 联动、SSE 心跳）；
   - `plugins/net-doctor`（纯 Go 零 CGO 网络探测、冷却去重定时巡检）。

### 2.2 业界主流方案与第三方 Go 库适配性评估

| 领域 | 业界主流参考方案 | 推荐 Go 核心库 | 适配 LWT (Alpine / 静态 ELF / 低内存) 评估 |
| :--- | :--- | :--- | :--- |
| **K8s 管理** | **Headlamp**（轻量多集群）、**Lens**、**K9s**（Informer 本地缓存模型） | `k8s.io/client-go`、`k8s.io/apimachinery`、`k8s.io/metrics` | **极佳**：纯 Go 编译无 CGO 依赖；使用 `SharedIndexInformer` 替代轮询可将 APIServer 压力降低 95%+；单集群常驻内存 ~25-45MB。 |
| **服务器探针** | **Nezha (哪吒监控 v1)**、**Komari**、**Beszel**、**Prometheus `node_exporter`** | `github.com/shirou/gopsutil/v4`、`nhooyr.io/websocket`（或 `gorilla/websocket`）、`modernc.org/sqlite` | **极佳**：`gopsutil/v4` 原生支持 Linux / Windows / macOS / FreeBSD / OpenBSD，Agent 静态二进制仅 ~6-10MB，内存占用 <15MB；支持 Push（Agent 主动上报）+ Pull（无 Agent SSH 兜底）双模。 |
| **服务管理** | **Uptime Kuma**、**Gatus**（声明式探活）、**Supervisord**、**Consul Health** | 标准库 `net/http` + `crypto/tls`、`github.com/jackc/pgx/v5`、`github.com/go-sql-driver/mysql`、`github.com/redis/go-redis/v9`、`google.golang.org/grpc/health` | **极佳**：全部纯 Go 实现，可编译为单文件静态 ELF；支持协议级深度探活（如 SQL `SELECT 1`、Redis `PING`、HTTP JSONPath/状态码断言、TLS 证书剩余天数）。 |

---

## 3. 与现有功能的交叉影响分析与边界隔离矩阵

为避免新插件与 LWT 现有核心模块产生**数据竞争、连接风暴、权限越界或交互割裂**，制定如下强边界规范：

| LWT 现有模块 | 潜在交叉冲突点 | 隔离与协同策略（红线约束） |
| :--- | :--- | :--- |
| **`SystemStatus`** (`/api/SystemStatus/*`) | `server-probe` 若重复采集本机并写入宿主 SQLite，会导致 I/O 翻倍、指标口径不一致 | **只读联邦**：`server-probe` 对“本机节点”直接消费 `/api/SystemStatus` 或轻量进程内采样，**绝不写入宿主 SQLite**；独立维护插件私有 `{stateDir}/probe.db` (WAL 模式)。 |
| **`RemoteHostMetrics`** (`/api/RemoteHostMetrics/*`) | `server-probe` 的无 Agent SSH 采集与 LWT 原生远程主机页签同时 SSH 轮询同一主机，易触发目标机 `MaxStartups` 限流或 fail2ban 封禁 | **共享并发信号量 + 优先 Push**：对 LWT RemoteHost，优先引导一键下发轻量 Push Agent；若使用 Agentless SSH，单主机并发限制为 `1`，最小采集间隔 ≥ 15s，且与 `RemoteHostMetrics` 错峰。 |
| **`ServicesController`** (`/api/Services/*`) | `service-manager` 与原生 `Services` 都涉及 Linux Systemd / Docker 容器 | **分层解耦**：原生 `Services` 专注**单机底层运维**（sysctl、磁盘分区、包管理、容器重建）；`service-manager` 专注**跨主机、多协议服务目录、健康状态机与统一启停编排**。对本机 systemd/Docker 的写操作必须走 `high-risk:confirm` 二次确认。 |
| **`RemoteHosts` & `Nodes`** | 凭据安全风险；主机被删除/修改后插件内产生僵尸引用 | **Single Source of Truth（单一事实源）**：插件只保存 `lwtRemoteHostId` 引用，不拷贝 SSH 私钥/密码；每次调度前校验主机是否存在，主机删除后自动将关联目标置为 `Orphaned` 状态并停止探测。 |
| **`Plugins Supervision`** | 三插件若启动慢或因远端超时阻塞主线程，会触发宿主 `liveness` 探测失败导致反复重启 | **异步非阻塞启动**：HTTP `/health` 必须在 200ms 内就绪，远端集群连接/探测调度全部在后台 Goroutine 异步初始化，与插件生命周期解耦。 |
| **`notify-center`** | 三插件各自发告警易造成通道风暴 | **统一路由 + 插件侧先降噪**：三插件内部先完成防抖与级联抑制，仅在状态机发生**确认态跃迁**（如 `Healthy -> Unhealthy`）时向 `notify-center` 发送带 `dedupKey` 的事件。 |

---

## 4. 抖动与雪崩治理专项方案 (Anti-Jitter & Anti-Flapping)

抖动（Jitter / Flapping）是监控、探针、集群管理类系统最常见的顽疾，分为**网络/采集传输抖动**、**状态跃迁抖动（告警风暴）**、**前端渲染抖动**三层，本方案采用**全链路四层防抖体系**：

### 4.1 四层防抖机制总览

1. **采集与传输层防抖（防惊群、防雪崩）**
   - **Jittered Exponential Backoff（带随机抖动的指数退避）**：连接断开或探测失败时，重连间隔按 `min(maxDelay, base * 2^attempt) * uniform(0.75, 1.25)` 计算，彻底消除多主机/多集群同时重连的惊群效应（Thundering Herd）。
   - **SingleFlight 请求合并**：多用户同时打开 Web 面板刷新同一集群/主机状态时，后端通过 `golang.org/x/sync/singleflight` 合并为单次底层查询。
   - **Per-Host 并发与速率预算**：对每个 LWT RemoteHost 维护独立的令牌桶（Token Bucket）与最大并发槽位，防止单个慢主机拖垮全局调度池。
2. **状态判定层防抖（防瞬时毛刺误报）**
   - **N-of-M 滑动窗口确认**：单次探测失败不立即标红，进入 `Suspect`（疑似异常）态；连续 `K` 次（默认 `3/3` 或 `3/5`）失败才确认跃迁至 `Unhealthy`；恢复时需连续 `R` 次（默认 `2/2`）成功才跃迁回 `Healthy`。
   - **Hysteresis（迟滞阈值）**：针对 CPU/内存/磁盘/延迟等连续指标，采用双阈值迟滞（例如：CPU ≥ 85% 持续 60s 触发 `Degraded`，必须回落至 ≤ 75% 持续 60s 才恢复 `Healthy`），杜绝在 85% 边缘反复横跳。
   - **Circuit Breaker（熔断器）**：目标持续不可达超过阈值后进入 `Open` 熔断态，暂停高频探测，仅在冷却窗后放行单次 `Half-Open` 探针，保护宿主与远端资源。
3. **告警与事件层防抖（防告警风暴）**
   - **Cooldown 冷却窗 + 升级阶梯**：同一 `dedupKey` 在冷却期内（默认 5~15 分钟）不重复推送；若持续异常，按 `15m -> 1h -> 6h` 阶梯升级提醒。
   - **拓扑级联抑制（Root-Cause Suppression）**：当 `server-probe` 判定某主机 `Offline` 时，自动抑制该主机上挂载的 `service-manager` 业务服务与 `k8s-manager` Node/Pod 衍生告警，仅上报根因告警。
4. **前端展示层防抖（防页面卡顿与闪烁）**
   - **SSE 服务端批处理（Coalescing）**：高频指标/K8s Informer 事件在服务端按 `500ms~1000ms` 窗口聚合为增量 Diff 帧推送。
   - **Page Visibility 降频**：浏览器标签页切至后台时自动降频或暂停实时曲线渲染，切回前台时拉取一次增量快照。

### 4.2 统一健康与熔断状态机 (`stateDiagram-v2`)

```mermaid
stateDiagram-v2
    [*] --> Initializing : 注册目标 / 启动插件
    Initializing --> Healthy : 首次探测成功
    Initializing --> Suspect : 首次探测失败

    state "正常与防抖窗口" as NormalGroup {
        Healthy --> Suspect : 单次失败 (failCount=1)
        Suspect --> Healthy : 探测成功 (reset failCount)
        Suspect --> Degraded : 指标超迟滞上限 (如 CPU>=85% 持续60s)
        Degraded --> Healthy : 指标回落迟滞下限 (如 CPU<=75% 持续60s)
    }

    Suspect --> Unhealthy : 连续失败达到阈值 (N-of-M 确认)\n[触发 notify-center 告警]
    Degraded --> Unhealthy : 探活连续失败达到阈值\n[触发 notify-center 告警]

    state "异常与熔断保护" as FaultGroup {
        Unhealthy --> Recovering : 单次探测成功 (okCount=1)
        Unhealthy --> CircuitOpen : 连续失败超熔断阈值 (如 10次)\n[进入指数退避冷却]
        CircuitOpen --> HalfOpen : 冷却计时器到期 (带随机抖动)
        HalfOpen --> CircuitOpen : 试探失败 (退避时间加倍)
        HalfOpen --> Recovering : 试探成功
        Recovering --> Unhealthy : 恢复期再次失败
    }

    Recovering --> Healthy : 连续成功达到恢复阈值 (如 2次)\n[发送恢复通知]

    Healthy --> Maintenance : 手动开启维护窗 / 宿主标记升级
    Unhealthy --> Maintenance : 手动开启维护窗
    Maintenance --> Initializing : 退出维护窗

    Healthy --> Orphaned : 关联 LWT RemoteHost 已删除
    Unhealthy --> Orphaned : 关联 LWT RemoteHost 已删除
    Orphaned --> [*] : 管理员清理目标
```

---

## 5. 核心架构与设计模式（状态机 + 适配器 + 策略模式）

### 5.1 系统总体架构图 (C4 Container 视角)

```mermaid
flowchart TD
    subgraph User["用户 / AI Agent"]
        UI["LWT Web Console\n(Vanilla ESM + SSE)"]
        MCP["MCP / UI-Assistant"]
    end

    subgraph LWTCore["LWT WebHost 核心底座 (.NET 10)"]
        Ingress["Subpath Proxy Ingress\n(platform_session 鉴权)"]
        Broker["PluginHostBroker\n(/api/PluginHostBroker/*)"]
        Policy["ISecurityPolicyEngine\n& high-risk:confirm"]
        RHStore["RemoteHosts & Nodes\n(单一事实源)"]
        SysStatus["SystemStatus & Services"]
    end

    subgraph Plugins["三大基础设施插件 (Go 1.24 Resident)"]
        K8s["k8s-manager :18130\n(Informer + Tunnel + K8s FSM)"]
        Probe["server-probe :18131\n(Push Agent + Pull SSH + RRD)"]
        Svc["service-manager :18133\n(Multi-Protocol Probe + Lifecycle)"]
        Notify["notify-center :18102\n(统一告警路由)"]
    end

    subgraph Targets["被管基础设施"]
        K8sCluster["K8s / k3s 集群\n(APIServer 6443)"]
        MultiOS["多平台服务器\n(Linux/Win/macOS/FreeBSD Agent)"]
        LwtHosts["LWT 远程主机\n(SSH / ManagedNode)"]
        ExtSvc["业务服务与接口\n(HTTP/gRPC/PG/MySQL/Redis/Systemd)"]
    end

    UI --> Ingress
    MCP --> Ingress
    Ingress --> K8s & Probe & Svc
    K8s & Probe & Svc --> Broker
    Broker --> Policy
    Broker --> RHStore
    Probe -.->|只读联邦| SysStatus
    K8s & Probe & Svc -->|确认态告警| Notify

    K8s -->|client-go / SSH Tunnel| K8sCluster
    Probe -->|WebSocket/gRPC Push| MultiOS
    Probe -->|Agentless SSH Fallback| LwtHosts
    Svc -->|多协议策略探测| ExtSvc
    Svc -->|受控启停 via Broker| LwtHosts
```

### 5.2 适配器 + 策略 + 状态机核心类图 (`classDiagram`)

```mermaid
classDiagram
    class TargetStateMachine {
        +State currentState
        +int failCount
        +int okCount
        +time.Time nextRetryAt
        +Evaluate(SampleResult) StateTransition
        +ComputeBackoffWithJitter() Duration
    }

    class LwtBrokerClient {
        +ListRemoteHosts() []BrokerRemoteHost
        +ExecRemote(hostId, cmd, timeout) ExecResult
        +OpenTunnel(hostId, remoteAddr) LocalEndpoint
        +PrepareConfirm(action, target) ConfirmToken
    }

    class ProbeStrategy {
        <<interface>>
        +Protocol() string
        +Execute(ctx, TargetConfig) SampleResult
    }

    class HttpProbeStrategy {
        +Execute(ctx, TargetConfig) SampleResult
    }
    class DbProbeStrategy {
        +Execute(ctx, TargetConfig) SampleResult
    }
    class LinuxSystemdAdapter {
        +Execute(ctx, TargetConfig) SampleResult
        +Control(ctx, action) error
    }

    class PlatformCollectorAdapter {
        <<interface>>
        +OS() string
        +CollectMetrics(ctx) HostMetricSnapshot
    }
    class LinuxProcAdapter
    class WindowsWmiAdapter
    class DarwinSysctlAdapter
    class AgentlessSshAdapter

    class K8sTransportAdapter {
        <<interface>>
        +BuildRestConfig(ctx, ClusterSpec) rest.Config
    }
    class DirectKubeconfigAdapter
    class LwtHostTunnelAdapter

    TargetStateMachine --> ProbeStrategy : consumes SampleResult
    ProbeStrategy <|.. HttpProbeStrategy
    ProbeStrategy <|.. DbProbeStrategy
    ProbeStrategy <|.. LinuxSystemdAdapter
    LinuxSystemdAdapter --> LwtBrokerClient : remote exec

    PlatformCollectorAdapter <|.. LinuxProcAdapter
    PlatformCollectorAdapter <|.. WindowsWmiAdapter
    PlatformCollectorAdapter <|.. DarwinSysctlAdapter
    PlatformCollectorAdapter <|.. AgentlessSshAdapter
    AgentlessSshAdapter --> LwtBrokerClient : broker exec

    K8sTransportAdapter <|.. DirectKubeconfigAdapter
    K8sTransportAdapter <|.. LwtHostTunnelAdapter
    LwtHostTunnelAdapter --> LwtBrokerClient : discover kubeconfig & tunnel
```

### 5.3 核心交互时序图：LWT 远程主机识别 → 防抖探测 → 统一告警 (`sequenceDiagram`)

```mermaid
sequenceDiagram
    autonumber
    participant Scheduler as 插件调度器 (Go)
    participant Broker as LWT PluginHostBroker
    participant Adapter as 协议/传输适配器
    participant FSM as 防抖状态机 (N-of-M + 熔断)
    participant Notify as notify-center (:18102)
    participant UI as 前端 WebView (SSE)

    Scheduler->>Broker: GET /api/PluginHostBroker/RemoteHosts
    Broker-->>Scheduler: 返回脱敏主机清单 (无私钥明文)
    Scheduler->>Adapter: 按令牌桶与单机并发预算发起探测
    Adapter->>Broker: POST /RemoteHosts/{id}/exec 或 OpenTunnel
    Broker-->>Adapter: 返回探测结果 / 隧道响应
    Adapter-->>FSM: 提交 SampleResult (latency, status, metrics)
    FSM->>FSM: 滑动窗口计数 + 迟滞阈值判定

    alt 状态发生确认态跃迁 (Healthy -> Unhealthy)
        FSM->>Notify: POST /api/events (带 dedupKey & 冷却窗)
        FSM->>UI: SSE 推送状态变更帧 (500ms 批处理)
    else 瞬时抖动 (Suspect 未达阈值)
        FSM->>UI: 仅更新内部计数，不触发告警与红灯闪烁
    end
```

### 5.4 数据持久化模型 (`erDiagram`)

每个插件在各自的 `{stateDir}` 下使用独立的 SQLite WAL 数据库，互不干扰：

```mermaid
erDiagram
    MANAGED_TARGET ||--o{ HEALTH_STATE_LOG : records
    MANAGED_TARGET ||--o{ METRIC_ROLLUP : aggregates
    MANAGED_TARGET {
        string id PK
        string plugin_type "k8s|probe|service"
        string name
        string lwt_remote_host_id "nullable FK to LWT"
        string adapter_type "agent|ssh|http|pg|mysql|redis|systemd|k8s"
        string config_json "加密敏感字段"
        string fsm_state "Healthy|Suspect|Degraded|Unhealthy|CircuitOpen"
        datetime updated_at
    }
    HEALTH_STATE_LOG {
        int id PK
        string target_id FK
        string from_state
        string to_state
        string reason
        string dedup_key
        datetime created_at
    }
    METRIC_ROLLUP {
        string target_id FK
        string granularity "10s|1m|1h"
        datetime bucket_ts
        float cpu_or_latency_avg
        float cpu_or_latency_p95
        float mem_or_err_rate
    }
```

---

## 6. 三大插件详细设计方案

### 6.1 插件一：`k8s-manager`（Kubernetes 集群管理，端口 `18130`）

1. **识别与复用 LWT 远程主机**：
   - **一键发现模式**：调用 `PluginHostBroker/RemoteHosts` 列出所有远程主机，用户选中主机后，通过受控 `exec` 执行只读探针，自动探测常见路径（`~/.kube/config`、`/etc/rancher/k3s/k3s.yaml`、`/var/snap/microk8s/current/credentials/client.config`、`~/.kube/`）。
   - **零私钥透传**：若 kubeconfig 中 APIServer 为 `127.0.0.1:6443` 或内网地址，通过 `LwtHostTunnelAdapter` 建立本地加密隧道映射，不要求远端暴露 6443 公网端口。
   - **独立导入模式**：同时支持直接粘贴/上传 kubeconfig（加密落盘于 `{stateDir}/clusters.enc`）或挂载容器内 ServiceAccount。
2. **核心能力与防抖设计**：
   - **Informer 本地缓存**：对 `Nodes / Namespaces / Pods / Deployments / StatefulSets / Services / Ingresses / Events` 使用 `SharedIndexInformer`，前端查询 100% 命中本地内存缓存，响应 <10ms；Watch 断流时自动带 `ResourceVersion` 续传 + 指数退避重连。
   - **实时能力**：Pod Logs 流式查看（SSE + 15s 心跳）、Pod Exec 交互终端（WebSocket）、YAML 对比编辑（Diff 预览）。
   - **高危操作护栏**：`Delete Pod / Scale to 0 / Cordon & Drain Node / Apply YAML` 强制走 LWT `high-risk:confirm` 二次确认与审计日志。

### 6.2 插件二：`server-probe`（多平台服务器探针，端口 `18131`）

1. **双模采集架构（兼顾 LWT 远程主机与全平台扩展）**：
   - **模式 A（推荐）：轻量 Push Agent (`lwt-probe-agent`)**
     - 基于 `gopsutil/v4` 编译多平台静态单文件：`linux-amd64/arm64`、`windows-amd64`、`darwin-arm64/amd64`、`freebsd-amd64`。
     - 通过 WebSocket（复用 `18131` 端口 `/ws/agent`）主动心跳上报（默认 3s 采集、5s 批量上报），支持**断网本地环形缓冲（Ring Buffer）并在重连后补传**。
     - **LWT 远程主机一键部署**：在 UI 中勾选 LWT RemoteHost，调用 `PluginHostBroker/RemoteHosts/{id}/exec` 自动识别 OS/Arch 并安装为 systemd / launchd / Windows Service。
   - **模式 B（兜底）：Agentless Pull 适配器**
     - 对不便安装 Agent 的 LWT 远程主机，通过 `AgentlessSshAdapter` 复用 `PluginHostBroker` 按 15s~60s 间隔执行单条聚合采集脚本（一次 SSH 调用同时读取 `/proc/stat`、`/proc/meminfo`、`/proc/net/dev`、`df`），避免频繁建连。
2. **多级时序存储与防抖**：
   - 内存环形队列保留最近 10 分钟原始点（用于实时曲线）；
   - SQLite WAL 按 `1m`（保留 7 天）和 `1h`（保留 90 天）自动降采样 Rollup，防止磁盘膨胀。
   - 告警规则支持**迟滞阈值 + 持续时长**（如：内存 > 90% 持续 120s 触发，< 80% 恢复）。

### 6.3 插件三：`service-manager`（全类型服务与接口管理，端口 `18133`）

1. **统一服务模型（探测策略 × 控制适配器正交解耦）**：
   - **协议探测策略 (`ProbeStrategy`)**：
     - **Web/API**：HTTP/HTTPS（状态码、响应体正则/JSONPath、重定向、TLS 证书到期天数）、gRPC Health Checking Protocol、WebSocket 握手。
     - **数据库与中间件**：PostgreSQL (`pgx` Ping/只读查询)、MySQL (`SELECT 1`)、Redis (`PING` + 内存/连接数)、MongoDB (`ping`)、TCP/UDP 端口、DNS 解析。
     - **主机服务**：Linux `systemd` 单元状态、Docker 容器健康状态、进程存活检查（支持本机与 LWT RemoteHost）。
   - **生命周期控制适配器 (`LifecycleAdapter`)**：
     - 纯外部接口（如第三方 SaaS API）：仅只读探测（`ReadOnly`）。
     - Linux Systemd / Docker / LWT 插件：支持受控 `Start / Stop / Restart / Reload / Tail Logs`，所有写操作强制经过 `high-risk:confirm` 并记录操作者与前后状态快照。
2. **依赖拓扑与级联抑制**：
   - 支持声明服务依赖关系（例如：`Web API -> PostgreSQL -> Host-70`），当底层主机或数据库已进入 `Unhealthy` 时，自动将上层业务服务标记为 `DependencyDegraded` 并抑制重复告警。

---

## 7. 软件工程全流程与分阶段实施路线

### 7.1 全流程工程规范与工具链

| 阶段 | 核心交付物 | 使用工具与门禁 |
| :--- | :--- | :--- |
| **1. 需求与契约先行** | `plugin.json` (v3)、OpenAPI 3.1 契约、状态机转移表、JSON Schema | 遵循 LWT `docs/plugin-development-guide/01-architecture-and-manifest-spec.md` |
| **2. 架构与决策记录** | 本文档 + 各插件 ADR（架构决策记录）+ Mermaid 图谱 | Mermaid (`flowchart`/`stateDiagram-v2`/`classDiagram`/`sequenceDiagram`/`erDiagram`) |
| **3. 开发与防抖单测** | Go 表驱动单元测试 + **混沌抖动模拟测试**（注入 20% 丢包、5s 超时、边缘阈值震荡，验证 FSM 零误报） | `go test -race ./...` + `node scripts/verify-fast.mjs` |
| **4. 静态与前端门禁** | Vanilla ESM 视图、`subpath_proxy` 路径兼容、容器高度限制检查 | `frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs` |
| **5. 敏捷部署与验收** | 插件热更新 + 声明式真机快检（加入 `acceptance-cases.json`） | `deploy-remote.ps1 -HotUpdatePlugin <id>` + `accept-live.ps1` |

### 7.2 分阶段实施路线图 (Roadmap)

- **Phase 0（底座微扩，1-2 天）**：
  - 在 `PluginHostBrokerEndpoints.cs` 中新增 `remote-hosts:read` 与 `remote-hosts:tunnel` 能力；
  - 将 `k8s-manager`、`server-probe`、`service-manager` 加入 `notify-center` 的 `allowedCallers`；
  - 抽取公共 Go 模块 `plugins/_shared/lwtkit`（封装 `LwtBrokerClient`、`TargetStateMachine` 防抖状态机、`NotifyClient`、`SSEHub`），避免三插件重复造轮子。
- **Phase 1（`server-probe` MVP，3-5 天）**：
  - 完成 `server-probe` 服务端 + `lwt-probe-agent`（Linux/Windows/macOS 交叉编译）+ LWT RemoteHost 一键识别/部署 + 多级 Rollup 曲线与迟滞告警。
- **Phase 2（`service-manager` MVP，3-5 天）**：
  - 完成 HTTP/TCP/TLS/PG/MySQL/Redis/Systemd/Docker 策略适配器 + N-of-M 防抖状态机 + 受控启停（`high-risk:confirm`）+ 与 `server-probe` 联动的级联告警抑制。
- **Phase 3（`k8s-manager` MVP，5-7 天）**：
  - 完成 LWT RemoteHost kubeconfig 自动发现与隧道透传 + `client-go` SharedIndexInformer 缓存 + 核心工作负载/Pod Logs/Exec 管理 + 高危操作确认。
- **Phase 4（三插件联动闭环，2-3 天）**：
  - 在 LWT 面板打通跳转上下文：`server-probe` 主机卡片 → 查看该主机上运行的 `service-manager` 服务与 `k8s-manager` 节点，形成完整的可观测与运维闭环。
