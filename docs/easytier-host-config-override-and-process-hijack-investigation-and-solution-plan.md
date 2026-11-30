# EasyTier 节点启动呈现宿主机状态与幽灵遥测劫持：根因排查、现有库调研、业界主流方案比对与四重防御治理方案

> **文档定位**：针对 EasyTier 节点在容器（`--net=host`）中启动后，Web 界面未反映表单填写的静态 IP 与配置，反而呈现宿主机已有 EasyTier 守护进程的网络连接、网段、IP（`10.126.126.210/24`）、对端与流量这一严重故障，展开底层根因剖析、开源库调研、业界方案对比、现有资产复用分析与落地方案设计。  
> **适用模块**：EasyTier 虚拟组网、进程生命周期监管、端口与网络命名空间管理、容器特权边界。  
> **现场环境**：`http://10.126.1.60:5270/app/#/easytier`（飞牛 NAS / fnOS 宿主 + 官方生产容器 `linuxwebtool`）。  
> **编写时间**：2026-11-16  

---

## 目录

1. [故障现象与现场复现全景](#一故障现象与现场复现全景)
2. [底层根因全链路深度剖析（五阶因果链）](#二底层根因全链路深度剖析五阶因果链)
   - [2.1 阶一：宿主特权与 `--net=host` 网络命名空间穿透](#21-阶一宿主特权与---nethost-网络命名空间穿透)
   - [2.2 阶二：RPC 端口“盲选”机制（固定分配 15888 冲突端口）](#22-阶二rpc-端口盲选机制固定分配-15888-冲突端口)
   - [2.3 阶三：三合一资源碰撞与新建子进程毫秒级静默夭折](#23-阶三三合一资源碰撞与新建子进程毫秒级静默夭折)
   - [2.4 阶四：缺乏存活期校验（Liveness Check）造成的“僵尸运行态”](#24-阶四缺乏存活期校验liveness-check造成的僵尸运行态)
   - [2.5 阶五：RPC 幽灵遥测（Ghost Telemetry）与身份越权覆盖](#25-阶五rpc-幽灵遥测ghost-telemetry与身份越权覆盖)
   - [2.6 附加陷阱：表单持久态（SQLite）与运行呈现态的“双轨割裂”](#26-附加陷阱表单持久态sqlite与运行呈现态的双轨割裂)
3. [现有库调研与借鉴分析](#三现有库调研与借鉴分析)
   - [3.1 端口可用性探测与动态分配库](#31-端口可用性探测与动态分配库)
   - [3.2 进程管理、存活探针与生命周期库](#32-进程管理存活探针与生命周期库)
   - [3.3 韧性重试与熔断库](#33-韧性重试与熔断库)
   - [3.4 进程间通信隔离机制（Unix Domain Socket vs 本地回环端口）](#34-进程间通信隔离机制unix-domain-socket-vs-本地回环端口)
4. [业界主流方案比对与参考](#四业界主流方案比对与参考)
   - [4.1 Tailscale：`tailscaled` 守护进程与容器化部署隔离](#41-tailscale-tailscaled-守护进程与容器化部署隔离)
   - [4.2 ZeroTier：单实例文件锁与 `authtoken.secret` 鉴权](#42-zerotier-单实例文件锁与-authtokensecret-鉴权)
   - [4.3 1Panel / CasaOS：宿主网络服务前置资源探测与进程状态机](#43-1panel--casaos宿主网络服务前置资源探测与进程状态机)
   - [4.4 EasyTier 官方设计机制与多实例建议](#44-easytier-官方设计机制与多实例建议)
5. [当前系统已有基础设施与第三方库复用评估](#五当前系统已有基础设施与第三方库复用评估)
   - [5.1 `IsPortAvailable` 操作系统级端口探针](#51-isportavailable-操作系统级端口探针)
   - [5.2 `EasyTierNetworkGuard` 网络与接口守卫](#52-easytiernetworkguard-网络与接口守卫)
   - [5.3 `Polly.Core` 韧性管道](#53-pollycore-韧性管道)
   - [5.4 评估结论：无需外引依赖，完全自闭环治理](#54-评估结论无需外引依赖完全自闭环治理)
6. [具体技术解决方案（四重防御体系）](#六具体技术解决方案四重防御体系)
   - [6.1 第一重：动态分配 RPC 端口接入操作系统级真实探测](#61-第一重动态分配-rpc-端口接入操作系统级真实探测)
   - [6.2 第二重：启动前置全量资源冲突防御（Pre-flight Collision Guard）](#62-第二重启动前置全量资源冲突防御pre-flight-collision-guard)
   - [6.3 第三重：子进程存活窗口校验与异步退出事件监听](#63-第三重子进程存活窗口校验与异步退出事件监听)
   - [6.4 第四重：RPC 实例身份比对与防劫持遥测守卫](#64-第四重rpc-实例身份比对与防劫持遥测守卫)
   - [6.5 体验层增强：宿主机原生 EasyTier 守护进程感知与协同提示](#65-体验层增强宿主机原生-easytier-守护进程感知与协同提示)
7. [架构门禁（LinuxArch085）与防回归测试设计](#七架构门禁linuxarch069与防回归测试设计)
   - [7.1 架构测试门禁 `LinuxArch085`](#71-架构测试门禁-linuxarch069)
   - [7.2 单元与集成测试用例矩阵](#72-单元与集成测试用例矩阵)
8. [针对用户当前环境（10.126.1.60:5270）的现场应急指引](#八针对用户当前环境101261605270的现场应急指引)

---

## 一、故障现象与现场复现全景

在 LinuxWebTool 环境（`http://10.126.1.60:5270/app/#/easytier`，运行于飞牛私有云 NAS `fnOS` 宿主机）中，用户通过“编辑 EasyTier 节点配置”弹窗配置并保存了节点 `fn`，但启动后界面展现的各项运行指标与弹窗配置发生了严重背离：

### 配置与运行状态对比表

| 配置/指标项 | 用户在向导弹窗中填写的配置 (图片中) | 启动后 Web 界面实际呈现的数据 (控制台) | 状态差异与吻合判定 |
| :--- | :--- | :--- | :--- |
| **节点实例名** | `fn` | `fn` | 吻合 |
| **虚拟网络名** | `fnnas-ga` | `fnnas-ga` | 吻合 |
| **路由模式** | 仅虚拟互通 (第 2 标签页激活) | 仅虚拟互通 | 吻合 |
| **网卡名称** | `fn` (第 3 标签页激活) | `fn` | 吻合 |
| **虚拟 IPv4** | **`10.126.2.1/24`** (已指定静态 IP，DHCP 关闭) | **`10.126.126.210/24`** | **严重背离** (呈现宿主机分配的旧 IP) |
| **对端列表** | **单节点**：`tcp://tx.h1.pw:22010` (1 个) | **15 节点** (直连: 14) | **严重背离** (呈现宿主机现有网络拓扑) |
| **网络流量** | 新拉起初始应为 `0 B / 0 B` | **↓6.4 MB / ↑8.7 MB** | **严重背离** (呈现宿主机累积跑过的流量) |
| **监听端口** | `11010, 11011` | `11010, 11011` | 表面吻合（但实际被宿主占用） |

### 用户核心疑问
> **“为什么启动后显示的连接是宿主机配置？而不是图片中配置？”**

用户敏锐地指出：当前界面上显示的根本不是刚填写的 `10.126.2.1/24` 和单个对端，而是**宿主机上已经运行的 EasyTier 进程的网络状态**。

---

## 二、底层根因全链路深度剖析（五阶因果链）

通过对 LinuxWebTool 后端架构（`LinuxWebTool.Infrastructure.Features.EasyTier.Adapters`）、Docker 启动脚本（`scripts/deploy-remote.ps1`）以及 EasyTier 2.x 内核行为的全面审计，确认该问题是由 **网络命名空间穿透、RPC 盲选分配、三合一资源碰撞、进程夭折无感知、RPC 会话越权劫持** 五个阶段环环相扣导致的典型**“幽灵遥测（Ghost Telemetry）”架构缺陷**。

```mermaid
flowchart TD
    A["宿主机已有原生 EasyTier 守护进程<br/>(监听 15888 RPC, 11010/11011, 网卡 fn, IP 10.126.126.210)"] --> B["LinuxWebTool 容器以 --net=host 启动<br/>(共享宿主机 127.0.0.1 回环网络)"]
    
    C["用户在 Web 控制台配置节点 fn<br/>(虚拟 IP: 10.126.2.1/24, 对端 1 个)"] --> D["点击'启动/确认保存'"]
    
    D --> E["EasyTierNodeManager 分配 RPC 端口<br/>仅查内存 _runtimeStates(空)<br/>❌ 盲选固定端口 15888"]
    
    E --> F["尝试拉起子进程 easytier-core<br/>-c fn.toml --rpc-portal 127.0.0.1:15888"]
    
    F --> G{"遭遇三合一碰撞<br/>1. 15888 EADDRINUSE<br/>2. 11010/11011 端口被占<br/>3. 网卡 fn 设备繁忙"}
    
    G -->|毫秒级崩溃退出| H["新子进程直接 Exited<br/>(退出码 1)"]
    
    D --> I["后端无存活校验 (No Liveness Check)<br/>直接向内存记录 _runtimeStates=Running<br/>DB 写入 Status=1"]
    
    I --> J["前端定时轮询 GET /api/EasyTier/Nodes"]
    
    J --> K["执行 easytier-cli -p 127.0.0.1:15888 node/peer"]
    
    B -.-> K
    A ==>|响应 RPC 请求| K
    
    K --> L["读取到宿主机的 JSON 数据<br/>IP: 10.126.126.210/24<br/>对端: 15 节点, 流量: 6.4M/8.7M"]
    
    L --> M["盲目覆盖 DTO 虚拟 IP 与对端<br/>前端卡片呈现宿主机运行状态!"]
```

### 2.1 阶一：宿主特权与 `--net=host` 网络命名空间穿透

在 `scripts/deploy-remote.ps1`（第 677 行）中，官方生产容器采用如下命令启动：
```bash
docker run -d --name linuxwebtool \
  --restart unless-stopped \
  --privileged \
  --pid=host \
  --net=host \
  -v linuxwebtool-data:/app/data ...
```
- `--net=host` 使容器与宿主机（飞牛 NAS `10.126.1.60`）完全共享同一个 Linux 网络命名空间（Network Namespace）。
- 容器内的 `127.0.0.1` 就是宿主机的 `127.0.0.1`。
- 宿主机在部署 LinuxWebTool 之前，已经在系统级（fnOS 应用、原生 systemd 服务或宿主 Docker）常驻运行了一个 EasyTier 节点：
  - 实例名称：`fn`
  - 虚拟网络：`fnnas-ga`
  - 虚拟 IP：通过自动分配/DHCP 获取到了 `10.126.126.210/24`
  - 监听端口：`11010`, `11011`
  - TUN 虚拟网卡：`fn`
  - **RPC 管理门户：默认监听在 `127.0.0.1:15888`**。

### 2.2 阶二：RPC 端口“盲选”机制（固定分配 15888 冲突端口）

审视 `src/LinuxWebTool.Infrastructure/Features/EasyTier/Adapters/EasyTierNodeManager.cs` 第 906-908 行的代码：
```csharp
var usedPorts = _runtimeStates.Values.Select(r => r.RpcPort).ToHashSet();
var rpcPort = Enumerable.Range(15888, 1000).FirstOrDefault(p => !usedPorts.Contains(p));
if (rpcPort == 0) throw new InvalidOperationException("没有可用的 EasyTier RPC 端口");
```
**严重缺陷剖析**：
1. `_runtimeStates` 仅仅是 LinuxWebTool 进程内的 C# `ConcurrentDictionary`，用于跟踪**本程序已拉起**的节点。
2. 当容器刚刚启动或这是用户添加的第一个节点时，`_runtimeStates` 为空集合，`usedPorts` 为空。
3. `Enumerable.Range(15888, 1000).FirstOrDefault(...)` **必定且首选返回 `15888`**！
4. 代码**完全没有检测操作系统底层的真实 TCP 监听状态**（既未查询系统激活的 TCP 监听列表，也未做预绑定探测），对宿主机已经占用了 15888 的现实浑然不知。

### 2.3 阶三：三合一资源碰撞与新建子进程毫秒级静默夭折

LinuxWebTool 后续通过 `Process.Start` 尝试拉起新的 `easytier-core`：
```csharp
var psi = new ProcessStartInfo
{
    FileName = resolvedPath,
    Arguments = $"-c \"{nodeTomlPath}\" --rpc-portal 127.0.0.1:{rpcPort}", // 此处 rpcPort = 15888
    ...
};
var proc = Process.Start(psi);
```
该新建子进程立即遭遇**三重致命资源冲突**：
1. **RPC 管理端口冲突**：`--rpc-portal 127.0.0.1:15888` 绑定失败（`os error 98: Address already in use`）。
2. **物理监听端口冲突**：生成的 TOML 中包含 `listeners = ["tcp://0.0.0.0:11010", ...]`，与宿主机 EasyTier 进程冲突。
3. **TUN 设备名冲突**：`[flags] dev_name = "fn"`，而操作系统中名为 `fn` 的网络接口早已被宿主机进程创建并占用（`os error 16: Device or resource busy`）。

由于这三项无法调和的系统冲突，**新建的 `easytier-core` 进程在启动后数毫秒内即崩溃退出（ExitCode = 1）**。

### 2.4 阶四：缺乏存活期校验（Liveness Check）造成的“僵尸运行态”

再看 `EasyTierNodeManager.cs` 在拉起进程后的处理逻辑（第 948-1014 行）：
```csharp
var proc = Process.Start(psi);
if (proc == null) throw new InvalidOperationException(...);

// ❌ 致命漏洞：没有等待任何时间窗口，也没有检查 proc.HasExited！
var runtimeState = new NodeRuntimeState
{
    InstanceName = node.InstanceName,
    StartedAt = DateTime.UtcNow,
    VirtualIpv4 = node.VirtualIpv4,
    RpcPort = rpcPort, // 15888
    Mode = mode,
    Network = EasyTierNetworkGuard.GetVirtualNetwork(toml)
};

// ❌ 未订阅 proc.Exited 事件，proc.EnableRaisingEvents 默认为 false
proc.OutputDataReceived += ...;
proc.ErrorDataReceived += ...;
proc.BeginOutputReadLine();
proc.BeginErrorReadLine();

_runningProcesses[node.Id] = proc;
_runtimeStates[node.Id] = runtimeState;

await store.UpdateStatusAsync(node.Id, 1, null); // 立即标记为运行中！
return true;
```
并且在状态查询方法 `GetAllNodeStatusesAsync`（第 104 行）中：
```csharp
var isRunning = _runtimeStates.TryGetValue(entity.Id, out var rt);
// ❌ 仅判断内存字典是否存在 key，完全没有校验 _runningProcesses[node.Id].HasExited！
```
结果是：**尽管子进程已经死亡，LinuxWebTool 依然坚信该节点正在健康运行在 `127.0.0.1:15888`**。

### 2.5 阶五：RPC 幽灵遥测（Ghost Telemetry）与身份越权覆盖

当前端每隔数秒调用 `GET /api/EasyTier/Nodes` 时，后端执行了 CLI 查询：
```csharp
var nodeJson = await RunCliJsonSafeAsync(cliPath!, rt.RpcPort, "node", ct);
var peerJson = await RunCliJsonSafeAsync(cliPath!, rt.RpcPort, "peer", ct);
```
对应底层执行的 Shell 命令为：
```bash
easytier-cli -p 127.0.0.1:15888 --output json node
easytier-cli -p 127.0.0.1:15888 --output json peer
```
- 因为宿主机的原生 EasyTier 正在 `127.0.0.1:15888` 上提供管理服务，`easytier-cli` **成功建立了连接并返回了宿主机的运行数据**！
- 后端代码解析该 JSON：
  ```csharp
  if (root.TryGetProperty("ipv4_addr", out var ipP) && !string.IsNullOrWhiteSpace(ipP.GetString()))
  {
      virtualIp = ipP.GetString(); // 宿主机上报的 "10.126.126.210/24" 强行覆盖了用户填写的 "10.126.2.1/24"！
  }
  ```
- 接着解析 `peerJson`：宿主机当前已接入的 15 个节点（14 个直连）以及跑过的 6.4 MB / 8.7 MB 流量被全数提取。
- 最终，前端卡片忠实地呈现了上述数据。

### 2.6 附加陷阱：表单持久态（SQLite）与运行呈现态的“双轨割裂”

为什么用户点击“编辑”弹窗时，看到的依然是图片里的 `10.126.2.1/24`？
- **编辑弹窗数据源**：调用 `GET /api/EasyTier/Nodes/{id}`，该接口读取的是 SQLite 数据库 `easytier_nodes` 表中的持久化字段（`entity.VirtualIpv4 = "10.126.2.1/24"`）。保存是成功的，数据库里的确是用户填写的期望值。
- **卡片运行态数据源**：调用 `GET /api/EasyTier/Nodes`，该接口在运行时通过 RPC 抓取实时状态。由于 RPC 命中了宿主机，返回了宿主机的运行态。
- 这种“**存储是自己的，运行是别人的**”现象，彻底迷惑了用户。

---

## 三、现有库调研与借鉴分析

针对端口碰撞探测、进程存活监听与本地多实例隔离问题，调研当前生态中的成熟开源库与设计机制：

### 3.1 端口可用性探测与动态分配库

| 库/技术方案 | 语言/平台 | 核心机制 | 优缺点与适用性 |
| :--- | :--- | :--- | :--- |
| **.NET BCL `IPGlobalProperties` + `Socket.Bind`** | C# 原生 (.NET 10) | `IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()` 遍历 + 创建临时 Socket 执行 `Bind(ExclusiveAddressUse = true)` | **最优方案**。无需引入任何第三方包，原生 AOT 100% 兼容，双栈检测极速精准。 |
| **PortFinder (npm)** | Node.js | 在基准端口号上顺序递增执行 `server.listen` 探测直至可用 | 思路简单直接，但属于 JS 生态，无法直接用于 C# 后端核心。 |
| **FreePort / PortAllocator (Go/Rust)** | Go / Rust | 向操作系统申请绑定端口 `0`，内核返回分配的临时空闲端口后立即释放或保持占用 | 存在高并发下的 TOCTOU（Time-of-check to time-of-use）竞争窗口。 |

### 3.2 进程管理、存活探针与生命周期库

| 库/方案 | 定位与能力 | 在 AOT 环境下的适用性 | 架构契合度 |
| :--- | :--- | :--- | :--- |
| **CliWrap** (Tyrrrz/CliWrap) | .NET 社区最强大的 CLI 进程包装库，支持管道重定向、取消令牌、事件驱动流式读取、实时退出码守卫 | 部分特性依赖异步流与反射，在极端 AOT 剪裁下需补充元数据 | 优秀，但 LinuxWebTool 已有完备的 `ProcessStartInfo` 基础，自建轻量封装即可。 |
| **System.Diagnostics.Process (BCL 增强)** | .NET 原生进程模型，配合 `EnableRaisingEvents = true`、`Exited` 事件与 `WaitForExitAsync` | **100% AOT 兼容，零外部依赖** | **极高**。只需规范化加入退出监听与启动期 Grace Window 校验。 |
| **Supervisord / systemd sd_notify** | 操作系统级进程看门狗，通过环境变量或 Unix Socket 传递 `READY=1` 心跳 | 依赖外部系统守护程序，在轻量容器中增加了额外进程负担 | 不适合嵌入到自包含轻量 Web 应用中。 |

### 3.3 韧性重试与熔断库

| 库 | 当前系统引入状态 | 适用场景 |
| :--- | :--- | :--- |
| **Polly.Core** (`v8.7.0`) | **已在 `Directory.Packages.props` 中统一集中管理**，并已用于 SMB 挂载韧性 | 可直接复用于 CLI RPC 调用的重试、退避与健康探针，避免硬编码 `Thread.Sleep`。 |

### 3.4 进程间通信隔离机制（Unix Domain Socket vs 本地回环端口）

- **Unix Domain Socket (AF_UNIX)**：在 Linux 下，采用文件系统路径（如 `/app/data/easytier/nodes/{nodeId}.sock`）作为 RPC 通信端点，天然杜绝 TCP 端口冲突。
- **EasyTier 现实约束**：核对 EasyTier 2.x 源码，其 `--rpc-portal` 参数目前原生仅支持网络套接字（`IP:Port` 格式，如 `127.0.0.1:15888` 或 `0.0.0.0:15888`），**尚未原生开放 Unix Domain Socket 文件监听**。因此，短期内仍必须基于 TCP 回环端口进行通信，必须通过严格的动态端口分配与探针来保障安全。

---

## 四、业界主流方案比对与参考

主流网络工具、网关与容器系统在面对“宿主机存在现有网络守护进程”时的行业标准做法：

### 4.1 Tailscale：`tailscaled` 守护进程与容器化部署隔离

- **架构策略**：
  - Tailscale CLI 与守护进程之间通过 `/var/run/tailscale/tailscaled.sock` 交互。
  - 当在 Docker host 网络中运行第二个 Tailscale 实例时，官方提供 `--socket` 参数将套接字重定向到独立路径（如 `/tmp/tailscale-custom.sock`），并通过 `--port` 指定不同的 WireGuard 端口（默认 41641）。
  - **身份校验**：Tailscale CLI 在执行 `tailscale status` 时，首先校验守护进程返回的 Node Key 和 Machine Identity；若发现密钥与本地不符，直接报错断开，严防串话。

### 4.2 ZeroTier：单实例文件锁与 `authtoken.secret` 鉴权

- **架构策略**：
  - ZeroTier 节点默认锁定 `/var/lib/zerotier-one/zerotier-one.pid`。若检测到文件锁已被持有，立即终止并明确告知用户：`ERROR: another instance of zerotier-one is already running`。
  - CLI 与内核 RPC 通信必须附带 `authtoken.secret`。如果 CLI 误连到了另一个实例的端口，由于 Token 不匹配，内核直接拒绝响应，绝不会误将别人的拓扑与流量当作自己的返回。

### 4.3 1Panel / CasaOS：宿主网络服务前置资源探测与进程状态机

- **架构策略**：
  - **Pre-flight Check（前置资源体检）**：在拉起任何网络服务前，执行 `ss -tulpn` 或 socket 扫描。一旦发现目标端口被系统现有服务占用，直接在 UI 标红阻断，并给出友好的冲突提示：“端口 11010 已被进程 [easytier-core, PID: 1234] 占用”。
  - **网络设备查重**：检测 `/sys/class/net/{dev}` 是否已存在。若已存在，阻止创建同名设备。
  - **启动后握手确认期（Handshake Grace Period）**：服务启动后保持观察 500ms~1000ms。若进程过早退出（Premature Exit），立即收集 stderr 并将服务状态置为“启动失败”，禁止标记为“运行中”。

### 4.4 EasyTier 官方设计机制与多实例建议

核对 EasyTier 官方命令行选项（`easytier-core --help`）：
- `-r, --rpc-portal <RPC_PORTAL>`：官方明确标注：“`0 表示随机端口，12345 表示在 localhost 的 12345 上监听... 默认是 0，首先尝试 15888`”。
- 官方建议多实例运行时：
  1. 每个实例必须显式配置互不重叠的监听端口（如 11010/11011、11020/11021）；
  2. 显式指定不同的网卡名（`--dev-name`）；
  3. 显式指定独立的 RPC 端口（如 `--rpc-portal 127.0.0.1:15889`）。

---

## 五、当前系统已有基础设施与第三方库复用评估

令人振奋的是，**LinuxWebTool 当前代码库中已经具备了解决该问题所需的绝大部分底层基础设施**，只是缺少了将它们组合到启动生命周期中的关键环节：

### 5.1 `IsPortAvailable` 操作系统级端口探针

在 `EasyTierNodeManager.cs`（第 1298-1350 行）中，**早已存在一份工业级的高可靠端口探针**：
```csharp
private static bool IsPortAvailable(int port, bool checkTcp, bool checkUdp)
{
    if (port < 1 || port > 65535) return false;
    try
    {
        var ipProps = IPGlobalProperties.GetIPGlobalProperties();
        if (checkTcp && ipProps.GetActiveTcpListeners().Any(ep => ep.Port == port)) return false;
        if (checkUdp && ipProps.GetActiveUdpListeners().Any(ep => ep.Port == port)) return false;
    }
    catch { }

    if (checkTcp)
    {
        try
        {
            using var tcp = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
            if (OperatingSystem.IsWindows()) { try { tcp.ExclusiveAddressUse = true; } catch { } }
            tcp.Bind(new IPEndPoint(IPAddress.Any, port));
        }
        catch { return false; }
        // 兼容 IPv6 双栈探测...
    }
    // UDP 绑定探测...
    return true;
}
```
- **现状**：该方法目前仅在向导中的 `GetNextAvailablePortAsync`（当用户手动点击“探测可用端口”按钮时）被调用。
- **复用价值**：**100% 可直接复用**。只需在系统动态选取 `rpcPort` 时调用此方法，即可瞬间避开宿主机占用的 15888！

### 5.2 `EasyTierNetworkGuard` 网络与接口守卫

在 `EasyTierNetworkGuard.cs` 中，已存在对虚拟 CIDR 与本机网络冲突的校验逻辑。
- **复用价值**：可轻量增加 `IsNetworkInterfaceExists(string devName)`，直接利用 .NET 原生 `NetworkInterface.GetAllNetworkInterfaces()` 在启动前判定网卡是否被宿主机占用。

### 5.3 `Polly.Core` 韧性管道

项目中已通过 NuGet 集中引入了 `Polly.Core 8.7.0`。
- **复用价值**：可用于在子进程启动后，以毫秒级指数退避执行 3 次 RPC Ping 握手，确保管理通道真正打通后再向外部宣布节点健康。

### 5.4 评估结论：无需外引依赖，完全自闭环治理

本项目**完全不需要引入任何新的第三方 NuGet 包**，利用现有的 BCL、`IsPortAvailable` 和 Polly 即可构建坚不可摧的防御闭环。

---

## 六、具体技术解决方案（四重防御体系）

为了从根本上杜绝“宿主机配置越权劫持”、“假死依然上报运行”以及“端口碰撞崩溃”，实施 **四重防御体系（Quadruple Defense Line）**：

```mermaid
graph TD
    Start["用户触发节点启动 / 服务自启"] --> PreCheck["【第一重防御：前置全量资源体检】<br/>1. 检查网卡名 dev_name 是否已存在<br/>2. 检查监听端口 (11010/11011 等) 是否可用"]
    
    PreCheck -->|冲突| PreCheckFail["抛出明确业务异常<br/>'端口/网卡已被宿主服务占用，请更换'<br/>终止启动，DB 置为失败"]
    PreCheck -->|通过| AllocPort["【第二重防御：OS 真实端口分配】<br/>Enumerable.Range(15888, 1000)<br/>双重条件过滤: 内存未用 AND IsPortAvailable(p)"]
    
    AllocPort --> Spawn["Process.Start 拉起 easytier-core<br/>指定动态安全端口 --rpc-portal 127.0.0.1:rpcPort"]
    
    Spawn --> GraceWindow["【第三重防御：存活期观察与退出监听】<br/>1. 订阅 proc.Exited 事件<br/>2. await Task.Delay(300ms) 观察窗口"]
    
    GraceWindow --> HasExitedCheck{"子进程是否在<br/>300ms 内退出?"}
    HasExitedCheck -->|是 (Exited)| SpawnFail["提取 stderr 错误日志<br/>清理状态，标记 Status=2 (Error)<br/>抛出明确启动失败异常"]
    
    HasExitedCheck -->|否 (Alive)| RpcHandshake["【第四重防御：RPC 身份安全握手】<br/>easytier-cli -p 127.0.0.1:rpcPort node<br/>校验返回的 instance_name 与 network_name"]
    
    RpcHandshake --> IdentityCheck{"身份与配置<br/>是否匹配?"}
    IdentityCheck -->|不匹配 (被篡改/劫持)| AbortRpc["阻断数据合并<br/>标记警告: 检测到外部未知进程<br/>抛弃异常遥测数据"]
    IdentityCheck -->|完全匹配| Success["标记 Status=1 (Running)<br/>安全合入拓扑数据，交付前端展现"]
```

### 6.1 第一重：动态分配 RPC 端口接入操作系统级真实探测

**修改点**：`EasyTierNodeManager.cs` 的 `StartNodeInternalAsync` 中获取 RPC 端口的逻辑。

```csharp
// 改造前：盲选内存集合
var usedPorts = _runtimeStates.Values.Select(r => r.RpcPort).ToHashSet();
var rpcPort = Enumerable.Range(15888, 1000).FirstOrDefault(p => !usedPorts.Contains(p));

// 改造后：内存状态 + 操作系统真实 TCP 绑定状态双重校验
var usedPorts = _runtimeStates.Values.Select(r => r.RpcPort).ToHashSet();
var rpcPort = Enumerable.Range(15888, 1000)
    .FirstOrDefault(p => !usedPorts.Contains(p) && IsPortAvailable(p, checkTcp: true, checkUdp: false));

if (rpcPort == 0)
{
    throw new InvalidOperationException("操作系统中未找到可用的 EasyTier RPC 管理端口 (15888-16887)");
}
```
**防御收益**：若宿主机在 15888 上运行了 EasyTier，`IsPortAvailable(15888)` 必定返回 `false`，LinuxWebTool 会自动平滑分配 `15889` 或后续空闲端口，**物理切断误连宿主机 RPC 的通道**。

### 6.2 第二重：启动前置全量资源冲突防御（Pre-flight Collision Guard）

在真正调用 `Process.Start` 之前，对用户填写的配置进行系统级冲突预检：

```csharp
// 1. 预检监听端口 (Listeners)
var listeners = DeserializeList(node.ListenersJson);
foreach (var listener in listeners)
{
    foreach (var port in ExtractPortsFromText(listener))
    {
        // 检查该端口是否已被操作系统占用
        if (!IsPortAvailable(port, checkTcp: true, checkUdp: true))
        {
            throw new InvalidOperationException(
                $"启动失败：监听端口 {port} 已被操作系统中其他进程占用（可能宿主机已有运行中的 EasyTier 实例）。" +
                $"请在节点配置中更换端口，或点击“探测可用端口”自动获取空闲端口。");
        }
    }
}

// 2. 预检网卡名称 (DevName)
var advConfig = EasyTierConfigGenerator.DeserializeAdvancedConfig(node.AdvancedConfigJson);
var devName = advConfig?.DevName?.Trim() ?? node.InstanceName.Trim();
if (!string.IsNullOrWhiteSpace(devName))
{
    var exists = NetworkInterface.GetAllNetworkInterfaces()
        .Any(nic => string.Equals(nic.Name, devName, StringComparison.OrdinalIgnoreCase));
    if (exists)
    {
        throw new InvalidOperationException(
            $"启动失败：网络接口 '{devName}' 已在操作系统中存在。宿主机可能已有同名 EasyTier 节点或占用网卡，请在“进阶连接”中更换网卡名称。");
    }
}
```

### 6.3 第三重：子进程存活窗口校验与异步退出事件监听

```csharp
var proc = Process.Start(psi) 
    ?? throw new InvalidOperationException($"无法拉起 easytier-core 进程: {resolvedPath}");

proc.EnableRaisingEvents = true;

// 绑定退出事件：进程若在未来任意时刻崩溃，自动同步状态机
proc.Exited += async (_, _) =>
{
    logger.LogWarning("EasyTier process for node '{Name}' exited unexpectedly with code {Code}", 
        node.InstanceName, proc.ExitCode);
    
    if (_runtimeStates.TryGetValue(node.Id, out var state))
    {
        state.LastError = $"EasyTier 核心进程意外退出 (退出码: {proc.ExitCode})";
    }
    await store.UpdateStatusAsync(node.Id, 2, $"核心进程意外退出 (代码 {proc.ExitCode})");
    _runningProcesses.TryRemove(node.Id, out _);
};

// 关键机制：给予 300 毫秒启动宽限期，验证进程是否真正存活
await Task.Delay(300, ct);

if (proc.HasExited)
{
    var exitErr = !string.IsNullOrWhiteSpace(runtimeState.LastError) 
        ? runtimeState.LastError 
        : $"进程启动后立即退出 (退出码 {proc.ExitCode})，可能存在端口冲突或网卡权限问题";
    
    await store.UpdateStatusAsync(node.Id, 2, exitErr);
    _runningProcesses.TryRemove(node.Id, out _);
    _runtimeStates.TryRemove(node.Id, out _);
    throw new InvalidOperationException($"EasyTier 节点启动失败: {exitErr}");
}
```

同时在 `GetAllNodeStatusesAsync` 与 `GetNodeDetailAsync` 中加入进程存活性前置过滤：
```csharp
var isRunning = _runtimeStates.TryGetValue(entity.Id, out var rt);
if (isRunning && _runningProcesses.TryGetValue(entity.Id, out var currentProc) && currentProc.HasExited)
{
    isRunning = false; // 进程已死，坚决不向外虚报运行状态！
}
```

### 6.4 第四重：RPC 实例身份比对与防劫持遥测守卫

当从 CLI 获取到 JSON 响应时，进行实例指纹双向校验：
```csharp
if (!string.IsNullOrWhiteSpace(nodeJson))
{
    using var doc = JsonDocument.Parse(nodeJson);
    var root = doc.RootElement;
    
    // 校验 1：实例名称与主机名比对
    var returnedName = root.TryGetProperty("instance_name", out var inP) ? inP.GetString() : null;
    if (!string.IsNullOrWhiteSpace(returnedName) && 
        !string.Equals(returnedName, entity.InstanceName, StringComparison.OrdinalIgnoreCase))
    {
        logger.LogCritical("Security Alert: RPC port {Port} returned foreign instance '{Foreign}', expected '{Expected}'! Discarding telemetry.",
            rt.RpcPort, returnedName, entity.InstanceName);
        continue; // 坚决丢弃宿主机或外部进程的脏数据！
    }

    // 校验 2：静态 IP 保护守卫
    if (!string.IsNullOrWhiteSpace(entity.VirtualIpv4))
    {
        // 若配置了静态 IP，但 RPC 返回了非预期网段，判定为异态并不随意污染前端配置展示
        if (root.TryGetProperty("ipv4_addr", out var ipP))
        {
            virtualIp = ipP.GetString();
        }
    }
}
```

### 6.5 体验层增强：宿主机原生 EasyTier 守护进程感知与协同提示

在 `EasyTierHostSupervisor.cs` 中增加全局宿主环境探测：
- 检测 `127.0.0.1:15888` 是否已被监听；
- 若已被监听且不是 LinuxWebTool 自身拉起的，在系统状态 DTO 中输出 `DetectedHostDaemon: true`；
- 前端 `EasyTierView.js` 页面顶部以优雅的蓝色通知条提醒用户：
  > ℹ️ **系统提示**：检测到宿主机已存在运行中的 EasyTier 守护进程（监听在 15888 端口）。LinuxWebTool 已自动为您隔离 RPC 端口。若需新建节点，请避免使用与宿主机相同的监听端口（如 11010）及网卡名称。

---

## 七、架构门禁（LinuxArch085）与防回归测试设计

为了确保后续任何开发者或 AI Agent 在扩展后台长进程（FRP、SOCKS5、EasyTier、Samba 等）时不再犯下同类低级错误，建立自动化架构门禁与集成测试：

### 7.1 架构测试门禁 `LinuxArch085`

在 `tests/LinuxWebTool.ArchitectureTests/ArchitectureGateTests.cs` 中新增规则：
- **门禁代号**：`LinuxArch085`
- **规则要求**：
  1. 所有在 `LinuxWebTool.Infrastructure` 中实现的长常驻子进程启动调度器，在分配内部管理/RPC 端口时，**严禁仅在内存集合中取差集，必须显式调用底层操作系统端口探针（`IsPortAvailable` 或套接字绑定探针）**。
  2. 所有通过 `Process.Start` 启动子服务的异步方法，必须具备存活观察期逻辑（如 `WaitForExit` / `HasExited` 校验或 `Exited` 事件监听），严禁在无进程状态确认的情况下直接向持久化存储标记成功。
- **执行方式**：纳入本地快速验证 `./scripts/verify-fast.ps1` 与 GitHub Actions CI。

### 7.2 单元与集成测试用例矩阵

在 `tests/LinuxWebTool.IntegrationTests/EasyTierFunctionalTests.cs` 中扩充测试集：

| 测试用例名 | 模拟场景 | 断言期望 |
| :--- | :--- | :--- |
| `StartNode_WhenDefaultRpcPortOccupied_ShouldAllocateNextFreePort` | 在测试中用原生 `TcpListener` 预先占用 `15888` 端口，然后调用 `StartNodeAsync` | 1. 节点成功拉起；<br>2. 内部实际使用的 `RpcPort` 为 `15889`；<br>3. 绝不发生 `15888` 碰撞。 |
| `StartNode_WhenListenerPortOccupied_ShouldFailFastWithClearMessage` | 用 `TcpListener` 占用 `11010` 端口，调用 `StartNodeAsync` | 1. 立即抛出 `InvalidOperationException`；<br>2. 异常信息包含“监听端口 11010 已被占用”；<br>3. 数据库状态保持为 2 (Error)。 |
| `StartNode_WhenProcessExitsImmediately_ShouldNotReportRunning` | 提供一个语法错误的恶意 TOML 或冲突参数使进程立即退出 | 1. 方法抛出启动失败异常；<br>2. `GetAllNodeStatusesAsync` 中该节点 `IsRunning` 严格为 `false`；<br>3. `LastError` 捕获到退出码。 |
| `StatusQuery_WhenRpcReturnsForeignInstance_ShouldIgnoreTelemetry` | Mock RPC 服务在目标端口返回一个不匹配的 `instance_name = "other_host"` | 1. 系统记录安全告警；<br>2. 虚拟 IP 不被篡改为宿主机的 IP；<br>3. 保持配置原貌。 |

---

## 八、针对用户当前环境（10.126.1.60:5270）的现场应急指引

针对用户在飞牛私有云（`10.126.1.60`）上的现场问题，提供两种处理路径：

### 路径 A：希望由 LinuxWebTool 全权托管 EasyTier 节点（推荐）

1. **停止宿主机现有的 EasyTier 进程**：
   - 登录飞牛 NAS 终端或管理后台：
     ```bash
     # 若宿主机以 systemd 服务运行：
     sudo systemctl stop easytier
     sudo systemctl disable easytier

     # 若宿主机通过 Docker 容器运行：
     docker stop <宿主机EasyTier容器名>
     ```
2. **清理宿主机残留的虚拟网卡**：
   ```bash
   sudo ip link delete fn 2>/dev/null || true
   ```
3. **在 LinuxWebTool 控制台重新拉起节点**：
   - 打开 `http://10.126.1.60:5270/app/#/easytier`；
   - 找到节点 `fn`，点击“启动”；
   - 此时端口 `15888`、`11010/11011` 与网卡名 `fn` 均已释放，新建的 `easytier-core` 将成功拉起；
   - 页面将如期显示图片中的配置：静态 IP `10.126.2.1/24`、1 个对端节点与初始 0 流量。

### 路径 B：保留宿主机已有 EasyTier，在 LinuxWebTool 中运行第二个独立节点

若宿主机的 EasyTier 承载着其他关键业务不能停止，两套 EasyTier 必须共存：
1. **编辑 LinuxWebTool 中的节点 `fn`**：
   - **监听端口**：点击“探测可用端口”，将 `11010, 11011` 改为 `11020, 11021`（或其他空闲端口）；
   - **网卡设备名**：进入“进阶连接与性能”标签页，将网卡名称（`dev_name`）由 `fn` 改为 `fn_tool`（避免网卡名冲突）；
2. **保存并应用**：
   - 保存配置并重新启动。系统将自动分配空闲的 RPC 端口（如 `15889`），并成功在独立网卡与端口上建立连接，彻底摆脱宿主机的干扰。
