# .NET 11 + 移动端开发环境（Android）LWT 插件体系兼容性调研与架构方案

> **文档状态**：技术调研与架构可行性方案 (RFC)  
> **制定日期**：2026-12-02  
> **环境核实基线**：本地已安装 `.NET SDK 11.0.100-rc.1.26425.128` 与 `10.0.302`；LWT 当前插件契约 [`PluginModels.cs`](../src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs) 与执行策略 [`Strategies/`](../src/LinuxWebTool.Infrastructure/Features/Plugins/Strategies/)

---

## 1. 结论摘要

在 **.NET 11 + Android（.NET MAUI / CoreCLR 默认运行时 + 可选 NativeAOT）** 环境下，**LinuxWebTool (LWT) 不能原封不动直接运行现有的“多进程外部 CLI/ELF 子进程”插件**，但通过架构解耦与进程内沙箱化，可以完整支持 **4 类核心插件形态** 在 Android 端安全运行，同时通过“远端代理策略”无缝协同 Linux 宿主上的全部重型系统插件。

### 核心可行性全景结论

| LWT 插件类型 (`Profile` / `Runtime`) | Android 本地运行可行性 | 根因与技术路径 |
| :--- | :---: | :--- |
| **前端富交互 / Webview 插件**（如 `panorama-360` 纯前端部分） | ✅ **完全支持** | 复用 .NET 11 `HybridWebView`（AOT-safe 源生成 JS↔C# 互调 + Origin 过滤），离线加载纯原生 ESM 资产 |
| **WebAssembly 微函数 (`Profile: Wasm`)** | ✅ **支持（需替换 Runner）** | 禁用 `ProcessStartInfo("wasmtime")`；改用 **纯托管 C# Wasm 解释器（如 WACS）** 或 **`HybridWebView` V8 Wasm 引擎**，规避 Android W^X |
| **轻量 JS 无状态函数 (`Serverless / Node`)** | ✅ **支持（需替换 Runner）** | 不可拉起 `node` 子进程；改用 **纯托管 C# JS 引擎（Jint）** 进程内执行，支持指令数/内存/超时配额 |
| **托管 .NET 插件 (`Runtime: DotNet`)** | ⚠️ **条件支持** | **.NET 11 CoreCLR（Android 默认）** 可用 `AssemblyLoadContext` 动态加载纯托管 DLL；**NativeAOT** 下仅支持编译期静态链接 |
| **Go / Native ELF 常驻微服务 (`Resident`)** | ❌ **不支持动态下发执行**<br>（⚠️ 仅支持随包 `jniLibs/*.so` 或远端代理） | Android SELinux `untrusted_app` 禁止对应用可写目录（`app_data_file`）执行 `execve`；需打包进 `lib/*.so` 通过 `[LibraryImport]` 调用，或转为**远端 Linux 宿主代理** |
| **系统运维指令 (`OneShot` / `Bash` / `PowerShell` / `Python`)** | ❌ **不支持本地运行** | Android 无 Docker/LXC/`nsenter`/`bash`/`pwsh`/`python3` 及 root 特权，必须通过远端代理执行 |

---

## 2. 真实代码现状与 .NET 11 Android 底座核实

### 2.1 LWT 现有插件执行底座核实
通过只读核查仓库源码，当前插件平台存在以下架构绑定：
1. **契约层已高度解耦**：[`PluginModels.cs`](../src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs#L3-L37) 定义了正交的 `PluginProfile`（`Resident`, `OneShot`, `Serverless`, `Wasm`）、`PluginLifecycle`、`InterfaceProtocol` 与 `PluginRuntime`。`LinuxWebTool.Contracts` 与 `AppJsonSerializerContext`（源生成 JSON）**无任何 Linux OS 强依赖**，可直接被 Android 工程引用。
2. **执行层强依赖操作系统子进程**：
   - [`WasmMicroFunctionStrategy.cs`](../src/LinuxWebTool.Infrastructure/Features/Plugins/Strategies/WasmMicroFunctionStrategy.cs#L71-L80) 当前通过 `ProcessStartInfo` 拉起外部 `wasmtime` 或 `node` 进程执行 `.wasm`；
   - `ResidentExecutionStrategy`、`OneShotExecutionStrategy`、`ServerlessExecutionStrategy` 均依赖 `ProcessStartInfo` + POSIX/Linux 进程模型、Cgroup 配额与端口分配。
3. **已有可复用第三方包**：[`LinuxWebTool.Infrastructure.csproj`](../src/LinuxWebTool.Infrastructure/LinuxWebTool.Infrastructure.csproj#L8-L18) 已引入 `Microsoft.Data.Sqlite`、`Polly.Core`、`SSH.NET`、`Dapper.AOT` 等 AOT 友好库（`SSH.NET` 与 `Polly.Core` 可直接复用于 Android 端远程连接 Linux 宿主）。

### 2.2 .NET 11 移动端关键特性与 Android 系统硬约束
1. **.NET 11 MAUI 运行时统一为 CoreCLR（Android）**：.NET 11 将 Android MAUI 默认运行时从 Mono 迁移至与服务端一致的 **CoreCLR**，并支持 Opt-in **NativeAOT** 发布；同时移除 Android x86（32 位）支持、聚焦 ARM64/ARM32。
2. **.NET 11 `HybridWebView` AOT-Safe 增强**：新增 `SetInvokeJavaScriptTarget<T>(target, JsonSerializerContext)` 源生成互调，彻底摆脱反射依赖；Android 端新增 `postWebMessage` 来源过滤，阻断嵌套 `iframe` 的非法消息注入。
3. **Android OS 两条不可逾越的红线**：
   - **SELinux `untrusted_app` `execve` 阻断**：Android 策略明确 `neverallow { all_untrusted_apps } app_data_file:file { execute }`，任何从网络下载并写入应用沙箱目录的 Go ELF、Node 或 Wasmtime 二进制均**无法**通过 `Process.Start` 启动（内核返回 `EPERM`）。
   - **W^X（Write XOR Execute）内存保护**：禁止第三方应用动态分配同时具备可写与可执行权限的内存页（`PROT_WRITE | PROT_EXEC`）。因此依赖 **Cranelift JIT** 的 `Wasmtime-dotnet` 在未开启纯解释器模式时会在 Android 上初始化失败或触发 AVC 拒绝。

---

## 3. 头脑风暴：可行性、逻辑边界与性能瓶颈

### 3.1 逻辑与运行时缺陷分析

| 维度 | 现行桌面/Linux 方案在 Android 上的欠缺 | 改进与防御措施 |
| :--- | :--- | :--- |
| **进程模型缺失** | 现有 `IExecutionProfileStrategy` 假设每个插件对应一个 OS `PID` 与本地 `127.0.0.1:{port}` | 引入**进程内虚拟沙箱（In-Process Sandbox）**与**远端卸载（Remote Offload）**模型，取消对本地 TCP 端口的强假设 |
| **前后台与内存回收** | Linux 容器常驻进程 7×24 运行；Android 切后台（`OnStop`）后进程可能被系统冻结或 `LowMemoryKiller` 强杀 | 在 `PluginStateMachine` 中增加 `Suspended` / `Evicted` 状态，切后台自动保存插件状态并释放 WebGL/Wasm 线性内存 |
| **动态更新能力退化** | 若将 Go 代码编译为 `jniLibs/arm64-v8a/*.so`，每次改插件都需重新打包签名 APK，丧失热更新优势 | 将热更新单元收敛为 **`.wasm` 字节码 + 纯 JS 脚本 + `ui/` 静态包**（纯数据文件不触发 `app_data_file:execute` 限制，可随时热下载更新！） |
| **并发与 ANR 风险** | 若在 MAUI UI 主线程同步执行 Wasm/JS 或大图解码，超过 5 秒将触发 Android ANR | 所有插件调度与计算强制运行于 `Task.Run` 后台线程池 + `CancellationToken` 超时熔断 |

---

## 4. 设计模式优化方案（含“删除实验”）

为消除当前策略层对 `ProcessStartInfo` 的隐式耦合，建议在现有 `IExecutionProfileStrategy` 之上引入三层轻量模式：

```mermaid
flowchart TB
    PM["PluginManager (应用服务层)"] --> Router["ExecutionTargetRouter<br/>(平台能力与路由策略)"]
    Router -->|"Linux 宿主"| LinuxHost["LinuxProcessHostAdapter<br/>(现有 ProcessStartInfo / Cgroup)"]
    Router -->|"Android 本地沙箱"| AndroidHost["AndroidSandboxHostAdapter"]
    Router -->|"Android 远端代理"| RemoteHost["RemoteOffloadHostAdapter<br/>(HTTPS / SSH.NET / Polly)"]

    subgraph AndroidSandbox["Android 进程内策略族"]
        S1["HybridWebViewUiStrategy<br/>(ui/ 原生 ESM + Wasm V8)"]
        S2["ManagedWasmStrategy<br/>(WACS 纯 C# Wasm 解释器)"]
        S3["ManagedJsStrategy<br/>(Jint 纯 C# JS 沙箱)"]
        S4["AlcManagedPluginStrategy<br/>(CoreCLR AssemblyLoadContext)"]
    end

    AndroidHost --> S1 & S2 & S3 & S4
```

### 4.1 移动端扩展生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> Stopped
    Stopped --> Starting : 用户启动 / 按需拉起
    Starting --> Running : 沙箱初始化 & 资产校验完成
    Running --> Suspended : Android OnStop / 切后台 (释放纹理与缓存)
    Suspended --> Running : Android OnResume (恢复上下文)
    Running --> Evicted : OnTrimMemory 内存告警主动驱逐
    Evicted --> Starting : 再次访问自动重建
    Running --> Stopped : 主动停止 / 释放 CancellationToken
```

### 4.2 设计模式“删除实验”防过度设计

| 候选模式 | 职责 | 删除实验结果 | 结论 |
| :--- | :--- | :--- | :---: |
| **平台宿主适配器 (`IPluginHostAdapter`)** | 隔离 Linux `ProcessStartInfo` 与 Android 进程内/远端执行差异 | 若删除，现有 `Strategies/` 中充斥 `#if ANDROID` 条件编译，无法单元测试 | ✅ **保留** |
| **运行时沙箱策略 (`WACS` / `Jint` / `HybridWebView`)** | 统一 `.wasm`、`.js`、`ui/` 的 `ExecuteActionAsync` 契约 | 若删除，每新增一种沙箱引擎都要修改 `PluginManager` 主干 | ✅ **保留** |
| **Android 独立 Binder 多进程服务** | 为每个插件启动独立 Android `Service(:process)` | **删除实验通过**：增加复杂 AIDL 序列化与保活开销；纯托管沙箱（WACS/Jint）+ `CancellationToken` 已提供足够内存/超时隔离 | ❌ **删除（不采用）** |

---

## 5. 现有库调研、业界主流方案对比与 ADR 取舍

### 5.1 第三方开源库评估（均适配 .NET 11 Android）

| 能力域 | 候选库 A（推荐） | 候选库 B | 对比与 Android W^X 兼容性 |
| :--- | :--- | :--- | :--- |
| **Wasm 沙箱执行** | **WACS**（纯 C# 实现的 WebAssembly 解释器，MIT，支持 WASI Preview 1） | `Wasmtime-dotnet`（Rust `libwasmtime.so` + Cranelift JIT） | **WACS** 零原生依赖、不分配 `PROT_EXEC` 内存、100% 兼容 CoreCLR 与 NativeAOT；`Wasmtime-dotnet` 受阻于 Android W^X 与体积膨胀（+15MB） |
| **JS 微函数执行** | **Jint**（纯 C# ES6+ 解释器，支持 `TimeoutInterval`、`MemoryLimit`、`MaxStatements`） | `ClearScript` / V8 | **Jint** 纯托管、支持强资源配额防死循环、AOT 友好；`ClearScript` 需打包庞大原生 V8 `.so` |
| **Web UI 与 3D 渲染** | **.NET 11 `HybridWebView`** | Blazor Hybrid | `HybridWebView` 直接复用 LWT 现有纯原生 ESM（如 `panorama-360` `ui/`），零重写成本，且 .NET 11 已实现源生成 AOT-safe |
| **远端宿主协同** | **`SSH.NET` + `HttpClient` + `Polly.Core`** | gRPC 自建通道 | **仓库已内置** `SSH.NET` 与 `Polly.Core`，零新增依赖即可把 `docker`/`lxc`/`disk-explorer` 等操作透明卸载至远端 Linux 宿主 |

### 5.2 架构决策记录 (ADR)

- **ADR-M1：Android 端定位为“轻量本地沙箱 + 远端 Linux 控制面双模客户端”**  
  - *决策*：UI 类、Wasm 类（WACS/WebView）与 JS 类（Jint）在 Android 本地沙箱执行；Go/Docker/PTY/系统运维类插件通过 `RemoteOffloadHostAdapter` 代理至远端 LWT 实例（或内置轻量本地代理网关）。  
  - *收益*：既保留移动端的离线工具能力，又不违背 Android SELinux 安全模型，同时 100% 复用既有 Linux 插件生态。
- **ADR-M2：采用 `HybridWebView`（.NET 11 源生成模式）承载插件前端资产**  
  - *决策*：将插件 `ui/` 目录资产映射至 `HybridWebView`，通过 `JsonSerializerContext` 暴露 `Storage`、`FilePicker`、`Share` 等宿主桥接能力。  
  - *收益*：像 `panorama-360` 这类插件只需提供一个轻量 C# `InProcessPanoramaBackend`（~150 行），即可在 Android 手机上**完全离线**实现图库 CRUD + WebGL2 360° 拖拽查看。

---

## 6. 分期落地路线、契约增量与可测验收矩阵

### 6.1 分期实施路线

| 阶段 | 交付内容 | 复用现有资产 | 回退点 |
| :--- | :--- | :--- | :--- |
| **Phase 1：共享契约与纯前端插件离线化** | 抽取 `LinuxWebTool.Contracts` 至 MAUI .NET 11 Android 工程；通过 `HybridWebView` + `SetInvokeJavaScriptTarget` 运行 `panorama-360` 前端 + 托管文件存储适配器 | `PluginModels.cs`、`AppJsonSerializerContext`、`plugins/panorama-360/ui/` | Android 独立工程分支，零影响现有 WebHost |
| **Phase 2：进程内 Wasm / JS 微函数沙箱** | 接入 **WACS**（替换 `WasmMicroFunctionStrategy` 中的外部 `wasmtime` CLI）与 **Jint**（承载轻量 `Serverless` JS 函数），补齐 `Suspended`/`Evicted` 状态机 | `IExecutionProfileStrategy`、`PluginStateMachine`、`demo-nativeaot-wasm` | 回退至纯 Phase 1 静态/托管插件 |
| **Phase 3：远端 Linux 宿主透明卸载** | 实现 `RemoteOffloadHostAdapter`，将 `Resident` / `OneShot` 插件卡片代理转发至已配对的远端 LWT 主机 | `SSH.NET`、`Polly.Core`、现有 REST API | 切换开关禁用远端节点即可退回纯本地模式 |

### 6.2 可测验收矩阵

| 用例编号 | 验证场景 | 预期可测结果 |
| :--- | :--- | :--- |
| **AND-01** | Android APK（.NET 11 CoreCLR + Opt-in NativeAOT）启动并打开 `panorama-360` `HybridWebView` | 无 `PlatformNotSupportedException` / SELinux AVC 报错；`AppJsonSerializerContext` 源生成桥接调用延迟 `< 2ms`，WebGL2 拖拽与双指捏合正常 |
| **AND-02** | 在 Android 端通过 WACS 加载 `demo-nativeaot-wasm` `.wasm` 模块并传入 JSON 参数 | 冷启动 `< 10ms`，不触发 W^X 崩溃，正确返回 JSON 执行结果；超时死循环 Wasm 在 `CancellationToken` 到期时被强制终止 |
| **AND-03** | 在 Android 端使用 Jint 执行 `Serverless` JS 插件（含死循环恶意脚本测试） | 触发 `MaxStatements` / `TimeoutInterval` 限额抛出受控异常，App 不发生 ANR 或 OOM 闪退 |
| **AND-04** | App 切后台 (`OnStop`) 后再切回 (`OnResume`) | `PluginStateMachine` 正确流转 `Running -> Suspended -> Running`，WebGL 上下文与图库状态无丢失 |

---

## 7. Android 端动态热更新能力边界与 Wasm 运行时编译说明

### 7.1 免重装 APK 的动态热更新支持全景
Android 是否允许插件“免重装 APK、直接热下发覆盖生效”，核心取决于产物是否触发 SELinux `app_data_file:execute` 与 W^X 限制：

| 插件类型 | 热更新产物 | 是否支持免重装热更新 | Android 执行底座与前提 |
| :--- | :--- | :---: | :--- |
| **Webview / 富交互前端** | `ui/`（HTML / CSS / ESM / WebGL2） | ✅ **支持** | .NET 11 `HybridWebView` 本地加载 |
| **WebAssembly 微函数** | `.wasm` / `.wat`（可由 C# / Rust / TinyGo / C++ / Zig 编译） | ✅ **支持** | **WACS** 解释器或 `HybridWebView` V8 |
| **JS / TS 轻量脚本** | `.js` 纯文本脚本 | ✅ **支持** | **Jint**（C# 进程内沙箱）或 V8 |
| **声明式配置 / 编排** | `plugin.json` / 规则 / 指令模板 | ✅ **支持** | 宿主原生引擎解释或转发远端执行 |
| **托管 C# DLL** | `.dll` 纯托管程序集 | ⚠️ **条件支持** | 仅限 **.NET 11 默认 CoreCLR**（`AssemblyLoadContext`）且适用于**企业内网/侧载**（NativeAOT 发布模式不支持；公开应用商店通常禁止远程下发可执行代码） |
| **原生 `.so` / Go ELF** | `lib*.so` / ELF 二进制 | ❌ **不支持热更** | `execve` 被 SELinux 拦截；`.so` 只能随 APK `jniLibs/` 只读固化 |
| **外部解释器重型插件** | `Python` / `Node` CLI / `Bash` / `PowerShell` | ❌ **本地不支持** | 交由远端 Linux 宿主执行并在 Linux 侧热更新 |

### 7.2 Wasm “运行时编译（JIT）”的真实限制与替代路径
- **App 进程内原生 JIT 失效**：`Wasmtime` Cranelift 等原生 JIT 引擎需动态分配并切换 `PROT_EXEC` 内存页，在 Android `untrusted_app` 沙箱下会因 W^X 策略被内核拒绝。
- **两条合法替代路径**：
  1. **纯托管字节码解释器（WACS）**：不生成机器码、不申请 `PROT_EXEC`，100% 兼容 CoreCLR 与 NativeAOT，适合耗时 `< 50ms` 的无状态微函数；
  2. **借道 `HybridWebView`（Chromium V8）**：Android 系统 WebView 拥有独立渲染沙箱与 V8 Liftoff/TurboFan 能力，通过 `WebAssembly.instantiate()` 可在**保留 `.wasm` 热更新能力的同时依然享受硬件级 JIT 加速**。

---

## 8. 各插件类型的文件与网络 I/O 能力矩阵

在 Android 上，所有文件与网络能力均受 **Scoped Storage（分区存储）** 与 **Manifest/明文流量策略** 约束，必须由 .NET 11 宿主 App 持有权限并受控桥接给插件：

| 插件类型 | 文件操作能力 | 网络操作能力 | 安全边界与宿主配置前提 |
| :--- | :--- | :--- | :--- |
| **托管 C# DLL (`CoreCLR ALC`)** | ✅ 直接支持（`System.IO`） | ✅ 直接支持（`HttpClient` / `Sockets` / TCP / UDP） | 私有卷 `LWT_VOLUME_DIR` 自由读写；外部目录走系统 `FilePicker`；支持局域网端口监听 |
| **原生 `.so` (`jniLibs` + P/Invoke)** | ✅ 直接支持（POSIX I/O / `fd`） | ✅ 完整支持（原生 Socket / `VpnService` TUN） | 能力最强（可承载 EasyTier / 音视频转码），但需随 APK 打包发布 |
| **Webview 前端 (`HybridWebView`)** | ⚠️ 受控支持（`<input type="file">` 或 C# 源生成桥接） | ✅ 支持（`fetch` / `WebSocket`） | 浏览器沙箱无法任意扫盘；通过 `SetInvokeJavaScriptTarget` 桥接 C# 后可读写 `LWT_VOLUME_DIR`；局域网 HTTP 需放行明文流量或经 C# 代理免 CORS |
| **WebAssembly (`WACS` / V8)** | ⚠️ 目录隔离支持（WASI `Preopen`） | ⚠️ 桥接支持（宿主注入 `http_fetch`） | 仅挂载 `LWT_VOLUME_DIR` 防止路径穿越；网络通过宿主注入受控代理实现域名白名单与超时保护 |
| **JS 脚本 (`Jint`)** | ⚠️ 桥接支持（宿主注入 `lwt.fs`） | ⚠️ 桥接支持（宿主注入 `lwt.fetch`） | 默认零 I/O，宿主可精确限制可访问目录、目标域名与并发配额 |
| **远端 Linux 宿主代理** | ✅ 远端完整权限 | ✅ 远端完整权限 | 复用仓库内置 `SSH.NET` + `Polly.Core` 操作远端 Linux 主机文件与网络 |

> **Android 宿主 Manifest 必备前提**：需在 `AndroidManifest.xml` 声明 `INTERNET`；连接内网明文 `http://` 宿主（如 `http://192.0.2.10:5270`）需配置 `network_security_config.xml` 放行局域网明文流量；读取手机相册/外部文件需通过 MAUI `FilePicker` / Android SAF 授权。

---

## 9. 业界对比参考：快应用（Quick App）原理与 LWT 移动端映射

国内手机厂商联盟推出的**快应用（Quick App）**之所以能做到“免安装、动态热更新”，其本质与本方案完全同源：
1. **底座系统预装**：快应用引擎 APK 由手机厂商预装在系统分区，持有原生渲染与硬件接口权限；
2. **热下发纯前端描述包（`.rpk`）**：`.rpk` 内**不包含任何 `.dex`/`.so`/ELF 可执行码**，仅有 JS 逻辑、类 Vue 模板与静态资源，因此无需走 `PackageInstaller`，也不触发 SELinux `execve` 拦截；
3. **双线程 + 原生控件映射**：JS 引擎在逻辑线程运算后，通过 C++/JNI Bridge 将虚拟 DOM 映射为 Android 原生控件（而非全屏 WebView），并经由统一 JSBridge 暴露系统能力。

**架构映射结论**：在 LWT Android 端，**.NET 11 MAUI 宿主 APK** 即扮演“自研跨平台引擎底座”，而 **`ui/` 原生 ESM + `.wasm`（WACS/V8）+ `.js`（Jint）+ 声明式清单** 即扮演“免重装热下发插件包”；借助 `HybridWebView` 对 WebGL2 的原生支持，像 `panorama-360` 这类图形密集型插件无需重构为原生控件即可在移动端获得接近原生的 360° 交互体验。

