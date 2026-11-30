# LinuxWebTool 正式部署流程 (http://10.126.1.60:5270) 架构设计与状态机演进方案

> 本文档针对生产环境服务器（`http://10.126.1.60:5270`）的正式发布管线展开系统性头脑风暴、可行性调研、设计模式重构（适配器、策略模式、有限状态机 FSM）与工业级高可用方案对比，并给出全套落地执行规范。

---

## 一、 背景与核心诉求

在 LinuxWebTool（LWT）的日常研发与交付中，原有的部署管线存在明显割裂：
- **开发管线（Dev Mode）**：依托 `5271` 端口与 `Dockerfile.dev`，支持本地工作区解耦 Git 极速直推（~40 秒）；
- **生产发布管线（Official Mode）**：此前仅支持依赖云端 GitHub Actions 耗时 8~15 分钟编译 Native AOT 镜像并推送至 `ghcr.io/csvkse/lwt:latest`，再由远程服务器从公网拉取镜像。

### 核心痛点与缺陷剖析：
1. **关键 Bug 修复无法即时交付生产**：
   当修复了系统级缺陷（如宿主共享网络栈下的 EasyTier 进程冲突与 RPC 端口劫持）后，若无法即刻部署到生产容器（`http://10.126.1.60:5270`），生产系统将持续暴露在故障中。
2. **公网镜像拉取不稳定**：
   内网私有云、NAS（Unraid / 飞牛）直连 `ghcr.io` 常受网络抖动、TLS 重置与限速影响，拉取数十兆乃至上百兆镜像耗时不可控。
3. **销毁式部署导致停机与灾难风险**：
   原脚本执行 `docker rm -f linuxwebtool; docker run ...`，先暴力删除正在运行的生产容器再尝试拉起新容器。若新镜像存在启动依赖缺失、数据库迁移崩溃或配置冲突，生产容器将直接瘫痪，**且无任何自动回滚机制**。
4. **缺乏前置质量门禁守卫（Pre-flight Gates）**：
   发布前未强制串联本地安全凭据扫描（Security Gate）、架构门禁测试（Architecture Tests）与端到端健康检查，存在误将破坏性代码推向生产的隐患。

---

## 二、 架构头脑风暴与可行性分析 (Brainstorming)

### 1. 维度对比与可行性评估

| 评估维度 | 现状与瓶颈 | 演进优化方案 | 预期收益 |
| :--- | :--- | :--- | :--- |
| **构建性能** | 云端 GitHub Actions Native AOT 编译需 8~15 分钟 | 支持 **双轨发布策略**：<br>① `CloudGhcr`：正式 Release Tag 沿用云端多架构 Native AOT；<br>② `DirectProduction`：本地工作区直推并在远端宿主机利用 BuildKit 缓存秒级构建发布产物。 | 生产交付耗时由 **15 分钟缩短至 45 秒**，提速 95% 以上。 |
| **高可用性** | 先删容器后启动，停机时间长且失败即失联 | **原子热切换与前置镜像构建**：旧容器在构建/拉取阶段持续服务，仅在秒级切换时瞬时重启（<1.5s 停机）。 | 消除长时间服务中断。 |
| **容灾保障** | 无快照、无回滚，容器失败只能人工排查 | **状态机自愈回滚机制 (FSM Auto-Rollback)**：部署前自动快照 `linuxwebtool:previous` 与配置，探活失败 3 秒内自动拉起上一版本。 | 零人工介入保障业务连续性。 |
| **网络约束** | 宿主网络 `--net=host` 独占 5270 端口，无法同时运行两个同端口容器 | 严格约束“镜像预备 -> 停旧起新 -> 探活确认/回滚”的微瞬态切换，避免端口碰撞。 | 满足特权网卡与 TUN 驱动要求下的最稳妥方案。 |

---

## 三、 设计模式抽象与重构

为了提升代码可维护性、消除脚本中硬编码的脆弱链路，全面引入 **策略模式（Strategy Pattern）**、**有限状态机（FSM）** 与 **适配器模式（Adapter Pattern）**。

### 1. 策略模式（Deployment Strategy Pattern）

根据触发场景，动态仲裁发布策略：

```mermaid
classDiagram
    class IProductionDeployStrategy {
        <<interface>>
        +PrepareImage(context)
        +ValidateImage(context)
        +GetStrategyName()
    }
    class CloudGhcrReleaseStrategy {
        +PrepareImage() Pull from ghcr.io
        +ValidateImage() Inspect SHA256
    }
    class DirectProductionReleaseStrategy {
        +PrepareImage() Stream source & BuildKit on host
        +ValidateImage() Verify entrypoint ELF
    }
    class FrontendPatchReleaseStrategy {
        +PrepareImage() Tar wwwroot & atomic overlay
        +ValidateImage() Hash comparison
    }

    IProductionDeployStrategy <|-- CloudGhcrReleaseStrategy
    IProductionDeployStrategy <|-- DirectProductionReleaseStrategy
    IProductionDeployStrategy <|-- FrontendPatchReleaseStrategy
```

- **`CloudGhcrReleaseStrategy`**：适用于官方正式发版、Release Tag 打标、多架构跨平台镜像发布；
- **`DirectProductionReleaseStrategy`**：适用于生产环境现场紧急缺陷修复、敏捷功能上线，由本地经门禁验证后直推宿主机快速构建；
- **`FrontendPatchReleaseStrategy`**：适用于单纯 UI 视图热更，无缝直推容器 `/app/wwwroot`，零容器重启。

---

### 2. 有限状态机模型（Deployment Finite State Machine - FSM）

定义标准、无死角、具备全链路自愈能力的部署状态转移方程：

```mermaid
stateDiagram-v2
    [*] --> Idle

    state "1. 预检门禁 (PreflightCheck)" as S1
    state "2. 状态快照 (SnapshotPreviousState)" as S2
    state "3. 镜像准备 (PrepareReleaseImage)" as S3
    state "4. 容器原子切换 (ContainerCutover)" as S4
    state "5. 健康探活 (HealthProbeAndSmoke)" as S5
    state "6. 终态确认 (FinalizeAndPrune)" as S6
    state "7. 自动回滚 (AutoRollback)" as S7
    state "8. 灾备验证 (VerifyRollback)" as S8

    Idle --> S1: 启动部署指令
    S1 --> S2: 门禁与宿主连通性通过
    S1 --> [*]: 门禁拦截 / 凭据风险中止

    S2 --> S3: 旧容器标记为 linuxwebtool:previous, 数据快照完成
    S3 --> S4: 策略镜像构建/拉取成功
    S3 --> [*]: 构建/拉取失败 (旧服务未受任何影响)

    S4 --> S5: 停止旧容器并拉起新容器 (<1.5s)
    
    S5 --> S6: GET /health 探活成功 (200 OK)
    S5 --> S7: 超时 45s 未就绪 / 进程异常退出 (Crash)

    S6 --> [*]: 生产正式就绪, 清理临时层

    S7 --> S8: 重新启动 linuxwebtool:previous
    S8 --> [*]: 旧服务平滑自愈, 报警并退出
```

#### 状态机转移安全守卫 (Guards)：
- **`S1 -> S2 (Preflight Guard)`**：强制校验本地 Git 凭据（`security-gate.cjs`）与宿主 SSH 连通性，任何一项未过立即硬中断；
- **`S3 -> S4 (Preparation Guard)`**：新镜像未生成或校验失败前，**严禁停止当前运行中的旧容器**；
- **`S5 -> S7 (Liveness Failure Guard)`**：若探活循环检测到容器退出（`exited`）或 HTTP 探活持续非 200，立刻转移至回滚状态；
- **`S7 -> S8 (Rollback Safety Guard)`**：利用备份镜像无缝恢复，保障可用性 SLA。

---

### 3. 适配器模式（Host & Container Engine Adapter）

抽象宿主机交互逻辑，解耦传输层与容器管理：
- **`RemoteSshTransportAdapter`**：提供 ANSI/OSC 133 转义序列清洗、自动重试与安全执行；
- **`DockerHostEngineAdapter`**：封装容器运行参数（`--privileged`, `--pid=host`, `--net=host`, 卷挂载路径）、健康检查、镜像打标与安全回滚命令。

---

## 四、 业界主流工业级部署方案对比

| 对比维度 | 方案 A: 37signals Kamal (原 Mrsk) | 方案 B: Capistrano / Ansible | 方案 C: K8s / Nomad Rolling | 方案 D: LWT 宿主网络状态机原子快照方案（本方案） |
| :--- | :--- | :--- | :--- | :--- |
| **适用架构** | 多主机 Docker 容器 + 动态代理 (kamal-proxy) | 经典单机/多机裸机目录符号链接轮转 | 容器编排集群与虚拟网络 | **单机宿主特权特种系统 (`--net=host` + PTY + TUN)** |
| **网络模式** | 桥接网络，端口可动态分配给新旧容器 | 端口冲突需自行管理 | Overlay 虚拟网络，Pod IP 轮转 | **共享宿主网络命名空间，5270 端口强独占** |
| **停机时间** | ~0 秒（依赖代理切换） | 毫秒级（切换 symlink） | 0 秒（滚动发布） | **约 1 ~ 1.5 秒（镜像前置构建，瞬时重启容器）** |
| **回滚能力** | `kamal rollback` 重新指向旧容器 | 回切 `current -> releases/old` | ReplicaSet 自动版本倒退 | **FSM 自动监听退出码与 HTTP 探活，失败即刻恢复 `previous` 标签** |
| **依赖开销** | 需额外常驻 proxy 容器与 Ruby 运行时 | 需 Python / SSH / Ruby | 庞大的集群控制平面 | **纯轻量级 PowerShell 原生驱动，零额外常驻开销** |

---

## 五、 实施落地规范与执行步骤

### 1. 环境统一声明 (`env/.envdev`)
将生产宿主 IP 与访问地址统一配置为 `10.126.1.60:5270`，凭据严格隔离，**严禁提交至 Git**：
```bash
DEPLOY_HOST=10.126.1.60
DEPLOY_PORT=22
DEPLOY_USER=root
WEB_BASE_URL=http://10.126.1.60:5270/
WEB_PORT=5270
DOCKER_CONTAINER_NAME=linuxwebtool
DOCKER_IMAGE=ghcr.io/csvkse/lwt:latest
```

### 2. 部署执行指令表

AI Agent 及研发人员可通过统一脚本执行全生命周期部署与维护：

```powershell
# 1. 生产环境连通性与状态巡检 (Check-Only)
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -CheckOnly

# 2. 生产环境极速直推发布 (Direct 策略：本地代码直推并在远端秒级构建生产镜像，无需等待 CI)
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Source Direct

# 3. 生产环境官方拉取发布 (Ghcr 策略：从 ghcr.io 拉取正式 AOT 镜像并执行状态机滚动替换)
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Source Ghcr

# 4. 生产环境静态资源秒级热修复 (FrontendOnly：无需重启容器，更新 /app/wwwroot)
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -FrontendOnly

# 5. 生产环境灾备手动回滚 (若遇突发状况，一键秒级恢复上一稳定镜像)
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Rollback
```

---

## 六、 架构防回归门禁与验证

1. **凭据安全门禁**：执行 `node .githooks/security-gate.cjs --full` 确保 100% 无凭据泄露。
2. **自动化测试套件**：执行 `./scripts/verify-fast.ps1`，验证 881 项测试全绿。
3. **真实发布验收**：将最新代码（含 EasyTier 端口防劫持与生命周期治理）发布至 `http://10.126.1.60:5270`，验证健康探活（HTTP 200 OK）与功能运行正常。
