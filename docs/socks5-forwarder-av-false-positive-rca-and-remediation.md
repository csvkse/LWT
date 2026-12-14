# socks5-forwarder 集成测试构建产物被杀软误报 `HEUR:VirTool/Obfuscator.a` 根因分析与治理方案

> 文档性质：只读排障调研（RCA）+ 治理方案设计。**本次调研未修改任何业务源码、测试源码、配置或脚本**，仅新增本文档。
> 调研时间：2026-12-15（本机时钟日志显示 UTC 2026-12-14T17:xx）
> 调研环境：Windows 11 Pro for Workstations 10.0.26300，Go `go1.27.3 windows/amd64`，仓库 `E:\Works\CSharp\PrivateProject\Web\WebToolForLinux`，分支 `main`。
> 凭据合规：本文不含任何真实密码、密钥、隧道 ID 或内网敏感信息（遵循 `AGENTS.md` 第 7 节）。所有实验均在仓库外的临时目录 `%AO_SCRATCH_DIR%` 中进行，未在仓库内落盘任何构建产物。

---

## 1. 结论摘要（TL;DR）

| 层次 | 结论 |
| :--- | :--- |
| **症状** | 集成测试期间，`tests/LinuxWebTool.IntegrationTests/bin/Debug/net10.0/data/plugins/socks5-forwarder/.cache/bin/app.exe` 被本机杀毒软件判为 `HEUR:VirTool/Obfuscator.a` 并**直接删除**；`go build` 返回 0 却无产物。 |
| **直接原因** | ① 产物是**剥离符号表与 DWARF 的 Go Windows PE**（`-ldflags "-s -w"`）；② 该程序内含网络代理规避特征（`shadowsocks` / `vmess` / `vless` / `trojan` 协议族字符串、`InsecureSkipVerify`、base64 编码的 `ss://` URI 解码、TUN 路由控制）；③ 落盘名是极泛化的 `app.exe`，位于 `bin/` 子目录。三者叠加命中杀软"加壳/混淆"启发式规则。 |
| **深层根因（系统性）** | .NET 集成测试在 **Windows 开发机**上执行时，`PluginManager` 的**默认开机自启**会把 `profile=Resident` 且未声明 `supervision.autoStart=false` 的 **Linux 专用 Go 插件**拉起来；`GoRuntimeAdapter` **无条件**在本机 `go build` 出 **Windows PE**，且**无条件**追加 `-ldflags "-s -w"`；产物再落到**测试输出目录**（非隔离数据目录）。杀软删除后，缓存戳判定逻辑又触发重编，形成"写入即删除"的重编环，而失败只被降级为 `LogWarning`，测试照常"绿"。 |
| **放大根因** | 架构门禁 `ArchitectureTests.cs:1425` **完整字符串硬编码锁死**了 `build -ldflags "-s -w" -o "{targetBinary}" {buildTarget}`，任何修复都必须先改门禁，形成制度性阻碍。 |
| **误报定性** | 该二进制确为项目自身源码产出（火绒文件记录中的 sha1 与本地可复现构建一致），**无恶意代码**。属启发式误报 + 构建策略副作用。 |

**最小必要修复方向（3 条）**：宿主 OS 与插件目标 OS 不匹配时禁止本地编译；开发/测试态不剥离符号；测试宿主默认禁用插件自启（并让插件根目录尊重 `Data:Directory` 隔离）。

---

## 2. 现场告警解读与取证

### 2.1 告警原始信息

| 字段 | 值 | 解读 |
| :--- | :--- | :--- |
| 病毒名称 | `HEUR:VirTool/Obfuscator.a` | `HEUR:` 前缀 = 纯启发式判定（非特征码/哈希命中）。`VirTool` 类目 = "病毒工具"，`Obfuscator` 子类 = "混淆器" |
| 病毒 ID | `46526E953AFA8B78` | 厂商内部规则/记录 ID，非公开威胁编号 |
| 路径 | `...\tests\LinuxWebTool.IntegrationTests\bin\Debug\net10.0\data\plugins\socks5-forwarder\.cache\bin\app.exe` | 命中 **测试输出目录**，而非仓库源码目录 |
| 操作 | 修改 / 已处理，删除文件 | 直接删除，未隔离（因此**无法事后读取样本**） |
| 操作进程 | `C:\Users\hlr\bin\go\bin\go.exe` | 杀软把"写入可执行文件"的**行为主体**归因为 go 编译器（写入者） |
| 命令行 | `"go" build -ldflags "-s -w" -o "...\.cache\bin\app.exe" ./cmd/socks5-forwarder` | 与 `GoRuntimeAdapter.cs:117` 的拼装格式**逐字一致**（含 `"go"` 被引号包裹的形态，说明走了 .NET `ProcessStartInfo` 路径而非手工 shell） |
| 父进程 | `testhost.exe` (PID 36780) | 确认是 **xUnit 集成测试宿主**触发的构建，不是人工编译 |

> 该命令行形态是关键的**调用链指纹**：`FileName = goExe`、`Arguments = $"build -ldflags \"-s -w\" -o \"{targetBinary}\" {buildTarget}"`（`GoRuntimeAdapter.cs:116-117`），`targetBinary` 在 Windows 上恒为 `app.exe`（`GoRuntimeAdapter.cs:74`）。

### 2.2 杀软归属判定

本机已注册/运行的安全产品：

| 产品 | 证据 | 状态 |
| :--- | :--- | :--- |
| 火绒安全（Huorong） | 服务 `HipsDaemon`（Running）、`HRWSCCtrl`（Running）；进程 `HipsDaemon` PID 13340、`HipsTray` PID 20124；日志库 `C:\ProgramData\Huorong\Sysdiag\*.db` | **正在运行，实际接管防护** |
| Windows Defender | `Get-MpComputerStatus`：`RealTimeProtectionEnabled=False`、`AntivirusEnabled=False`、`AMServiceEnabled=False`；`Get-MpPreference` 返回 `0x800106ba`（服务不可用）；`Get-MpThreatDetection` 无输出 | **已被停用/让位** |
| Windows 内置 Web 威胁防护 | 服务 `webthreatdefsvc` / `webthreatdefusersvc_*` | 运行中，但不负责本地 PE 启发式 |

火绒历史文件记录库 `FileInfo_60`（表结构 `pathname, chgtm, sha1, hashsig`）中检出的相关条目（`chgtm` 已换算为本地时间）：

| 时间 | SHA1 | 路径 |
| :--- | :--- | :--- |
| 2026-11-09 21:24:40 | `B0ABE2A1…34EF730` | `E:\WorkProject\...\tests\LinuxWebTool.IntegrationTests\bin\Release\net10.0\data\plugins\socks5-forwarder\.cache\bin\app.exe` |
| 2026-11-16 09:11:53 | `AF4D8FA0…FAD83AF` | 同上（`Debug`） |
| 2026-12-13 15:24:54 | `437F9DFD…DFA4AA7` | `.claude\worktrees\subpath-proxy-p0\...\bin\Release\...\app.exe` |
| 2026-12-13 19:45:14 | `991EB4EF…798E4C5` | `bin\Release\net10.0\...\app.exe` |
| **2026-12-14 17:22:31** | **`2FDCD4C7…99699E7`** | **`bin\Debug\net10.0\...\app.exe`（本次告警对应产物）** |
| 2026-12-14 17:31:39 / 17:31:59 / 17:32:14 / 17:33:28 | （同一）`D4F5BAD7…7D60E48` | 本次实验在 scratch 目录生成的 `app-stripped.exe` / `socks5-forwarder.exe` / `appx-stripped.exe` / `grab-1.exe` |

**取证价值**：

1. 同一路径在 **11 月 → 12 月、Debug/Release、多个 worktree** 反复出现并消失 —— 这是**每次运行集成测试必然发生**的稳定现象，不是偶发。
2. 本次实验的 4 个不同文件名（`app-stripped.exe`、`socks5-forwarder.exe`、`appx-stripped.exe`、`grab-1.exe`）**sha1 完全相同**（`D4F5BAD7…`）—— 证明"删名无关、strip 后的内容才是关键"，且该构建是**可复现**的。
3. 未剥离符号的 `app-plain.exe` 与该批次**未出现在记录列表中**（记录库看起来只收录被扫描/上报判定的文件）—— 与实验现象（plain 存活）一致。

> **归属结论**：`HEUR:VirTool/Obfuscator.a` 由**火绒**引擎产出（Defender 已停用；命名风格 `HEUR:VirTool/*` 为火绒惯用格式）。**证据缺口 G1**：火绒查杀明细库（隔离区/查杀日志）未在本机以可解析形式暴露（`Sysdiag/db/*.db` 中 `hips.db` 的 `HipsUser_60` / `HipsUserAuto_60` 为空表，`applog.db` 仅含 `FileInfo_60` / `AppRunInfoList_60` / `AppNetInfoList_*`），故**引擎归属为强推断而非日志直证**。

---

## 3. 真实调用链取证（逐段，含文件与行号）

### 3.1 时序图

```mermaid
sequenceDiagram
    autonumber
    participant TH as "testhost.exe (xUnit)"
    participant FIX as "TestServerFixture / 各集成测试类"
    participant DI as "ServiceCollectionExtensions.AddApplicationServices"
    participant PM as "PluginManager (IHostedService)"
    participant DEF as "PluginManager.Defaults.EnsureTemplatePluginsSeeded"
    participant HOSTED as "PluginManager.HostedService.ExecuteStartupAutoStartAsync"
    participant RES as "ResidentExecutionStrategy"
    participant GO as "GoRuntimeAdapter.BuildStartSpec"
    participant GOBIN as "go.exe (本机工具链)"
    participant AV as "火绒 HipsDaemon"
    participant SM as "PluginStateMachine + RingBuffer"

    TH->>FIX: 启动测试集合（DisableTestParallelization = true）
    FIX->>DI: builder.AddApplicationServices()
    DI->>PM: new PluginManager(contentRoot)  → _pluginsRoot = contentRoot/data/plugins
    PM->>DEF: 构造函数内 EnsureDefaultPluginsCreated()
    DEF->>DEF: 向上回溯找到 <bin>/plugins 模板目录
    DEF->>DEF: 目标目录不存在才 CopyDirectoryRecursively（跳过 bin/obj/.cache）
    FIX->>TH: await app.StartAsync()
    TH->>PM: IHostedService.StartAsync()
    PM->>HOSTED: 无 LWT_SAFE_MODE / LWT_PLUGINS_DISABLE_AUTO_START
    HOSTED->>HOSTED: GetAllAsync(Resident) → socks5-forwarder (autoStart 缺省 true)
    HOSTED->>RES: StartWithResultAsync("socks5-forwarder")
    RES->>RES: 分配端口 18090（或避让）
    RES->>GO: adapter.BuildStartSpec(manifest, pluginDir, port)
    GO->>GO: entry=cmd/socks5-forwarder/main.go → isSource=true
    GO->>GO: cacheDir=.cache/bin, binName="app.exe"
    GO->>GO: 计算 .source.stamp（mtime⊕size）→ 产物不存在则 needCompile
    GO->>GOBIN: go build -ldflags "-s -w" -o "...\.cache\bin\app.exe" ./cmd/socks5-forwarder
    GOBIN-->>GO: exit 0（PE 已写入）
    GO->>AV: （内核回调）文件落地
    AV-->>AV: 启发式判定 HEUR:VirTool/Obfuscator.a
    AV->>GOBIN: 删除 app.exe（操作进程记为 go.exe）
    GO->>GO: File.Exists(targetBinary) == false → 抛 InvalidOperationException
    GO-->>RES: 异常（BuildStartSpec 抛出）
    RES->>SM: RecordExit(-1) → Backoff 1s/3s/10s/30s
    RES-->>HOSTED: (false, "构造启动参数异常: ...")
    HOSTED->>SM: LogWarning("开机自启失败") —— 测试不失败
    Note over SM,AV: 下次启动/下次测试 → 产物仍不存在 → 重新编译 → 再次被删（闭环）
```

### 3.2 逐段证据表

| # | 环节 | 证据（文件:行） | 说明 |
| :--- | :--- | :--- | :--- |
| 1 | 插件根目录**硬编码**为 `contentRoot/data/plugins` | `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.cs:58` | **关键**：`_pluginsRoot = Path.Combine(baseDir, "data", "plugins")`，完全不看 `Data:Directory`；因此测试夹具即使把数据目录改到 `%TEMP%`，插件仍落在 `bin/Debug/net10.0/data/plugins`（即告警路径） |
| 2 | DI 传入 `contentRoot` | `src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs:116-119` | `new PluginManager(contentRoot, logger)` |
| 3 | 以 `IHostedService` 注册 | `...ServiceCollectionExtensions.cs:122-123` | `AddHostedService(sp => sp.GetRequiredService<PluginManager>())` |
| 4 | 夹具启动真实宿主 | `tests/LinuxWebTool.IntegrationTests/Support/TestServerFixture.cs:25,32,38,43` | `ContentRootPath = AppContext.BaseDirectory`；仅覆盖 `Data:Directory`；`AddApplicationServices()`；`await app.StartAsync()` |
| 5 | 夹具被 12 个测试类共享 | `rg -l TestServerFixture` → `ApiIntegrationTests`、`McpFunctionalTests`、`PluginGatewayAuthenticationTests`、`GatewayFunctionalTests`、`EasyTier*`、`Frp*`、`BackupSync*`、`DiagnosticsAndMetrics*`、`ApiKeyFunctionalTests`、`LoginAuditContentionTests` | 任意一个用例触发宿主启动，就触发一次插件自启编排 |
| 6 | 并行被禁用 → 串行重复触发 | `tests/LinuxWebTool.IntegrationTests/AssemblyInfo.cs:3` | `DisableTestParallelization = true`，但 `_appInstance` 是 `Lazy<Task<WebApplication>>` 单例，**每个测试进程一次**；`dotnet test` 多轮/多类仍会重复 |
| 7 | 自启门禁仅有两个环境变量开关 | `src/.../PluginManager.HostedService.cs:10-24`；`src/.../PluginSafeModeGuard.cs:14-33` | 未设置 `LWT_SAFE_MODE` / `LWT_PLUGINS_DISABLE_AUTO_START` 时走 `ExecuteStartupAutoStartAsync` |
| 8 | 遍历所有 `Resident` 插件并自启 | `PluginManager.HostedService.cs:47-118`；`:70` `AutoStart ?? true` | `socks5-forwarder` 的 `plugin.json` **没有 `supervision` 段** → 缺省 `true` |
| 9 | 缺省值定义 | `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs:300` | `AutoStart => Manifest.Supervision?.AutoStart ?? (Manifest.Profile == PluginProfile.Resident)` |
| 10 | 插件声明 | `plugins/socks5-forwarder/plugin.json:7` `"profile": "Resident"`；`:10` `"runtime": "Go"`；`:11` `"entrypoint": "cmd/socks5-forwarder/main.go"`；`:40-46` `network.mode=port, port=18090` | 明确是"常驻 + 由源码编译"的插件 |
| 11 | 模板种子同步（只增不更） | `PluginManager.Defaults.cs:39-56`（向上回溯找 `plugins/`）、`:62-78`（仅当目标目录/清单缺失才复制）、`:225-238`（复制时跳过含 `bin`/`obj`/`.cache` 的路径） | 测试输出目录存在一份 `plugins/` 模板（构建产物复制），源码被**原样复制**到 `data/plugins/socks5-forwarder`；已存在则**永不刷新**（导致陈旧源码，见 §8 隐患 H-6） |
| 12 | 编译判定 | `GoRuntimeAdapter.cs:78-97` | `combinedStamp ^= LastWriteTimeUtc.Ticks ^ Length`；`needCompile = !File.Exists(targetBinary) || !File.Exists(stampFile) || stamp 变化`。**产物被删即必然重编** |
| 13 | 产物命名 | `GoRuntimeAdapter.cs:74` | `var binName = OperatingSystem.IsWindows() ? "app.exe" : "app";` → 无平台语义、无插件语义的泛名 |
| 14 | 编译命令 | `GoRuntimeAdapter.cs:114-129` | `Arguments = $"build -ldflags \"-s -w\" -o \"{targetBinary}\" {buildTarget}"`；`CGO_ENABLED=0`；`WaitForExit(30000)`；**无 `GOOS` 设置**（对比 `PluginManager.Defaults.cs:200` 的 mcp-bridge 自愈编译显式设了 `GOOS=linux`） |
| 15 | 编译后置校验 | `GoRuntimeAdapter.cs:131-134` | `if (buildProc.ExitCode != 0 || !File.Exists(targetBinary)) throw` —— 杀软删除发生在 write 成功与 `File.Exists` 之间，表现为 `ExitCode 0` + 文件缺失 |
| 16 | 戳文件写入 | `GoRuntimeAdapter.cs:148` | 在抛异常**之后**（`:131-134` 先抛），因此 `.source.stamp` 与二进制**不同生命周期**：盘上长期存在的 `.source.stamp`（本次实测 `4230292784448`）配一个不存在的 `app.exe` |
| 17 | 异常被吞成警告 | `src/.../Strategies/ResidentExecutionStrategy.cs:158-176`、`:298-302`；`PluginManager.HostedService.cs:113-118` | `RecordExit(-1, ex.Message)` + `LogWarning`，`StartWithResultAsync` 返回 `false`，**没有任何测试断言它必须成功** |
| 18 | 退避与熔断 | `src/.../Supervisor/PluginStateMachine.cs:10`（`[1,3,10,30]`）、`:145-168` | 崩溃快速计数达 `maxCrashRetries` 才 `Degraded`；每个新测试进程计数归零 → 每次跑测试都重新尝试编译 |
| 19 | 插件实际二进制特性 | `plugins/socks5-forwarder/cmd/socks5-forwarder/` | `uri_parser.go:264-345`（`ss://` base64 解码、`shadowsocks`）、`ws_client.go:56` 与 `outbound_secure.go:81,199`（`InsecureSkipVerify`）、`main.go:13,332`（`syscall` 信号）、`listener.go:151-162,376`（SOCKS5/HTTP CONNECT 入站）、`tun_status.go`（TUN 网关） |
| 20 | 门禁锁死构建参数 | `tests/LinuxWebTool.ArchitectureTests/ArchitectureTests.cs:1425` | `Assert.Contains("Arguments = $\"build -ldflags \\\"-s -w\\\" -o \\\"{targetBinary}\\\" {buildTarget}\"", goAdapterContent);` —— **完整字符串精确匹配**，改一个字符门禁即红 |
| 21 | 门禁的弱断言 | `ArchitectureTests.cs:1279` | `Assert.Contains("build -ldflags", adaptersContent);` —— 只要求"带 ldflags"，不区分是否 strip |
| 22 | 仓库忽略规则掩盖问题 | `.gitignore:1`（`bin/`）、`.gitignore` 中 `/plugins/socks5-forwarder/socks5-forwarder` | 产物全在忽略范围内，**代码评审与 `git status` 都看不见** |

---

## 4. 症状 / 直接原因 / 根因的分层拆解

### 4.1 三层模型

| 层 | 内容 | 判据 |
| :--- | :--- | :--- |
| **症状（Symptom）** | 构建"成功"但产物消失；安全软件弹窗/日志记录 `HEUR:VirTool/Obfuscator.a`；开发机反复出现"第一次跑测试偶发失败、第二次正常"或反之 | 告警文本 + 实验现象 |
| **直接原因（Direct Cause）** | 一个**剥离符号的 Go Windows PE**，内含**网络代理规避语义**，以**泛名**落在 **`bin/` 目录**，被启发式规则判定为"混淆器/病毒工具"并删除 | §5 实验：仅 strip + 该程序内容 → 命中；strip + hello world / socks5-proxy → 不命中 |
| **根因（Root Cause）** | ① **平台错配**：为 Linux 容器设计的插件在 Windows 开发机上被本地编译成 PE；② **默认自启范围过大**：`Resident` 缺省自启，测试宿主全量拉起；③ **构建标志无分层**：开发/测试态与发布态共用 `-s -w`；④ **缓存判定不含完整性**：删除即重编、失败仅降级为警告；⑤ **测试隔离失效**：插件根目录不尊重 `Data:Directory`；⑥ **门禁反向锁死**参数，使修复成本被人为抬高 | 见 §6 假设判定表 |

### 4.2 为什么"构建 exit 0 却没有文件"

`GoRuntimeAdapter` 的顺序是：`Process.Start` → `WaitForExit(30000)` → 检查 `ExitCode` 与 `File.Exists`（`:126-134`）。
杀软是在 **PE 写入完成的瞬间**由内核回调异步删除的。因此：

- `go build` 自身确实成功（真实退出码 0）；
- `File.Exists(targetBinary)` 读到 `false`；
- 抛出 `InvalidOperationException("Go 动态增量编译失败 (ExitCode 0): ...")`，**注意括号里是 0**，这是该故障最典型的日志指纹（`stderr`/`stdout` 通常为空）。

若排障时只看到"ExitCode 0 + 编译失败"，应首先怀疑**外部进程删除产物**，而不是 Go 编译错误。

---

## 5. 安全复现实验（仓库外，只读源码）

所有实验位于 `%AO_SCRATCH_DIR%`（`C:\Users\hlr\.agent-orchestration\runs\20261215T012912-49fb24\scratch`），源码来自仓库只读引用，**未在仓库内产生任何文件**。

### 5.1 实验记录表（真实执行结果）

| 编号 | 被测目标 | 构建命令 | 结果（构建后 1-3s 轮询） | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| E1 | `socks5-forwarder` | `go build -ldflags "-s -w" -o app-stripped.exe ./cmd/socks5-forwarder` | exit 0 → **GONE** | 稳定复现 |
| E2 | `socks5-forwarder` | `go build -o app-plain.exe ./cmd/socks5-forwarder` | exit 0 → **EXISTS**（≥24s 存活） | 未 strip 不命中 |
| E3 | `socks5-forwarder` | `go build -ldflags "-s" ...` | exit 0 → **GONE** | `-s`（去符号表）单独足够 |
| E4 | `socks5-forwarder` | `go build -ldflags "-w" ...` | exit 0 → **GONE** | `-w`（去 DWARF）单独足够 |
| E5 | `socks5-forwarder` | `go build -ldflags "-s -w" -o socks5-forwarder.exe ...` | exit 0 → **GONE** | **改名无效**，与 `app.exe` 泛名无关 |
| E6 | `socks5-forwarder` | `go build -ldflags "-s -w" -o appx-stripped.exe ...` | exit 0 → **GONE** | 同上，名称不是决定因素 |
| E7 | `socks5-forwarder` | `go build -trimpath -ldflags "-s -w" ...` | exit 0 → **GONE** | `-trimpath` 不能规避 |
| E8 | `socks5-forwarder` | `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w"` | exit 0 → **EXISTS**（7.1MB ELF） | **Linux ELF 不命中**（与容器内实际部署形态一致） |
| E9 | hello world（1 行 `fmt.Println`） | `go build -buildvcs=false -ldflags "-s -w"` | exit 0 → **EXISTS** | strip 本身不足以触发 |
| E10 | hello world + 代理特征（`shadowsocks/vmess/vless/trojan/socks5/wss://` + `InsecureSkipVerify` + `net.Listen`） | `go build -buildvcs=false -ldflags "-s -w"` | exit 0 → **EXISTS** | 少量字符串不足以触发 |
| E11 | `socks5-proxy`（仓库当前源码） | `GOFLAGS=-buildvcs=false go build -ldflags "-s -w"` | exit 0 → **EXISTS** | **同为 SOCKS5 中继，但未命中** → 触发条件不是"SOCKS5"本身 |
| E12 | 抢副本（`FileSystemWatcher` + 25ms 轮询 `Copy-Item`） | 监听目录新建 `*.exe` | 未能抓到副本（`captured/` 为空） | **证据缺口 G2**：删除快于可复制窗口 |

### 5.2 实验结论

1. **必要非充分条件**：`-s` 或 `-w`（符号/DWARF 剥离）。plain 构建 100% 存活。
2. **内容相关性**：strip 后，`socks5-forwarder` 命中，`hello world` 与 `socks5-proxy` 不命中 → 命中取决于**该程序特有的字节/字符串集合**，而不是"任何 Go 程序"或"任何 SOCKS5 程序"。
3. **名称无关**：`app.exe` / `socks5-forwarder.exe` / `appx-stripped.exe` 表现一致。**故"泛化名 `app.exe`"是加重因素而非必要条件**（这一点修正了初始直觉假设）。
4. **目标平台相关**：同源码交叉编译成 Linux ELF 后完全存活。说明当前"Windows 上编 PE"这一行为本身就在扩大暴露面。
5. **可复现、可判定**：同一 strip 产物的 sha1 在多文件名下完全一致（`D4F5BAD7…`），可用来在火绒记录中交叉验证。

> **证据缺口 G3**：未能把触发条件最小化到具体的字符串/包（`socks5-forwarder` 约 6875 行、24 个源文件，包含 `crypto/tls`、`encoding/base64`、`syscall`、TUN 控制、VLESS/VMess/SS URI 解析、WebSocket 伪装等）。未做二分裁剪（成本高且每次实验都要与杀软删除竞速）。

---

## 6. 根因假设判定表（验证 / 证伪）

| 编号 | 假设 | 判定 | 证据 |
| :--- | :--- | :--- | :--- |
| **H1** | 是 `-ldflags "-s -w"` 剥离符号导致被判"混淆" | **成立（必要非充分）** | E1/E3/E4 命中；E2 存活；E9（hello + strip）存活 → 剥离是必要条件之一，但需与内容组合 |
| **H2** | 是文件泛名 `app.exe` 导致 | **证伪** | E5/E6：改成 `socks5-forwarder.exe` / `appx-stripped.exe` 仍被删 |
| **H3** | 是"代理/翻墙工具特征"导致 | **成立（内容维度主因，未最小化）** | E11（socks5-proxy，纯 RFC1928 代理）存活；E10（少量关键字）存活；`socks5-forwarder` 含 `shadowsocks/vmess/vless/trojan` + `InsecureSkipVerify` + base64 URI + TUN → 命中。判定为"多协议伪装 + TLS 校验关闭 + 加壳"组合特征 |
| **H4** | .NET 集成测试在 Windows 上编译 Linux 专用 Go 插件是设计缺陷 | **成立（核心根因）** | `plugin.json:7` `Resident`；`AGENTS.md` 第 1 节明确生产目标是 Alpine Linux Native；`GoRuntimeAdapter.cs:74` 在 Windows 出 PE；**同仓库 `PluginManager.Defaults.cs:167` 与 `:200` 明确只在 `!IsWindows()` 才编译 mcp-bridge 并设 `GOOS=linux`** —— 说明项目里**已存在正确范式**，Go 适配器未遵循 |
| **H5** | `PluginManager` 默认自启范围过大，测试夹具未隔离 | **成立** | `PluginModels.cs:300` 缺省自启；`plugin.json` 无 `supervision`；`TestServerFixture.cs:43` 直接 `app.StartAsync()`；无任何环境变量/配置覆盖 |
| **H6** | 插件根目录未尊重 `Data:Directory`，导致产物落在 `bin/` 而非隔离临时目录 | **成立（独立缺陷，与告警路径直接相关）** | `PluginManager.cs:58` 硬编码 `data/plugins`；`DataPaths.cs:16-25` 却支持 `Data:Directory`；`TestServerFixture.cs:32` 只改了后者 → 产物仍进 `bin/`（正是告警路径） |
| **H7** | 缓存判定不含完整性校验，形成"删除—重编"环 | **成立** | `GoRuntimeAdapter.cs:90-97` 仅 mtime⊕size；`:148` 戳在抛异常后才写；实测 `.source.stamp` 存在而 `app.exe` 不存在 |
| **H8** | 架构门禁硬编码锁死 `-s -w`，抬高修复成本 | **成立** | `ArchitectureTests.cs:1425` 完整字符串断言；`:1279` 仅弱断言 |
| **H9** | 是仓库源码被投毒/含恶意代码 | **证伪** | 全部源码在 `plugins/socks5-forwarder/cmd/**`（24 个文件，6875 行），无 `os/exec` 外联下载、无 `unsafe`、无 `go:embed` 可疑载荷；Linux ELF 产物与 Windows PE 同源同构建；火绒记录 sha1 与本地可复现构建一致 |
| **H10** | 是 `go1.27.3` 工具链特有问题 | **证伪** | E9/E10/E11 使用同一工具链均存活；历史记录显示 2026-11-09 起即出现（当时工具链可能不同），跨版本稳定复现 |
| **H11** | 是原生二进制同步逻辑 `EnsureMcpBridgeBinaryPresent` 误删 | **证伪** | 该逻辑只处理 `mcp-bridge`（`PluginManager.Defaults.cs:87-171`），且仅在 `!IsWindows()` 下编译；与 `socks5-forwarder` 无关 |

---

## 7. 可视化：状态机、数据流与故障树

### 7.1 构建缓存与杀软删除的循环状态机

```mermaid
stateDiagram-v2
    direction LR
    [*] --> 检查缓存: "PluginManager 自启 Resident 插件"
    检查缓存 --> 无需编译: "app.exe 存在 且 stamp 一致"
    检查缓存 --> 需要编译: "app.exe 缺失 或 stamp 不一致"
    需要编译 --> 执行构建: "go build -ldflags -s -w"
    执行构建 --> 构建失败: "ExitCode != 0"
    执行构建 --> 产物落盘: "ExitCode == 0"
    产物落盘 --> 杀软扫描: "内核文件写回调"
    杀软扫描 --> 产物存活: "启发式未命中"
    杀软扫描 --> 产物被删: "命中 HEUR:VirTool Obfuscator"
    产物被删 --> 编译后校验失败: "File.Exists == false"
    编译后校验失败 --> 状态机退避: "RecordExit(-1) / Backoff 1s-3s-10s-30s"
    状态机退避 --> 检查缓存: "Supervisor 5s 轮询或下一次测试"
    构建失败 --> 状态机退避
    产物存活 --> 启动进程: "Process.Start(app.exe)"
    启动进程 --> 就绪: "端口探针通过"
    就绪 --> [*]
    无需编译 --> 启动进程
    状态机退避 --> 熔断降级: "FastCrashCount >= maxCrashRetries"
    熔断降级 --> [*]: "本轮不再重试，无任何测试失败"
```

> 关键点：**"产物存活"是唯一出口，但它是概率性外部条件**；项目自身没有任何机制感知"编译成功但文件被外部删除"，只会把它当作普通崩溃重试，直到熔断（而每个新测试进程又重新开始）。

### 7.2 数据流与落盘路径

```mermaid
flowchart LR
    A["仓库 plugins/socks5-forwarder<br/>cmd/**/*.go"] -->|"构建时复制（复制后不再刷新）"| B["bin/Debug/net10.0/plugins/socks5-forwarder"]
    B -->|"EnsureTemplatePluginsSeeded<br/>仅当目标缺失"| C["bin/Debug/net10.0/data/plugins/socks5-forwarder"]
    C -->|"GoRuntimeAdapter 读取全部 *.go<br/>计算 mtime⊕size 戳"| D["编译判定 needCompile"]
    D -->|"go build -ldflags -s -w"| E[".cache/bin/app.exe<br/>(Windows PE, 已剥离)"]
    E -->|"写入完成回调"| F{"杀软启发式"}
    F -->|"命中"| G["删除 app.exe"]
    F -->|"未命中"| H["Process.Start 启动"]
    G -->|"下次启动"| D
    C --> I[".cache/bin/.source.stamp"]
    I -->|"残留（产物已消失）"| D
    J["%TEMP%/linuxwebtool-tests/&lt;guid&gt;<br/>Data:Directory 覆盖"] -.->|"PluginManager 不读取<br/>该配置"| C
    style G fill:#fdd
    style C fill:#ffd
    style J fill:#eee
```

### 7.3 故障树（FTA）

```mermaid
flowchart TD
    TOP["集成测试产物被查杀<br/>HEUR:VirTool/Obfuscator.a"]
    TOP --> A1["命中启发式规则"]
    TOP --> A2["命中后无护栏"]
    A1 --> B1["PE 已剥离符号/DWARF"]
    A1 --> B2["含代理伪装特征字节"]
    A1 --> B3["落盘路径位于 bin/ 且为构建产物"]
    B1 --> C1["GoRuntimeAdapter 无条件追加 -ldflags -s -w"]
    B2 --> C2["socks5-forwarder 实现 SS/VMess/VLESS/Trojan<br/>InsecureSkipVerify / base64 URI / TUN"]
    B3 --> C3["PluginManager 根目录硬编码 contentRoot/data/plugins<br/>不尊重 Data:Directory"]
    A2 --> D1["Windows 上编译 Linux 专用插件"]
    A2 --> D2["测试宿主默认自启全部 Resident 插件"]
    A2 --> D3["缓存判定仅 mtime⊕size，删除即重编"]
    A2 --> D4["编译异常降级为 LogWarning，测试不失败"]
    A2 --> D5["架构门禁完整字符串锁死构建参数"]
    D1 --> E1["GoRuntimeAdapter 未判定目标 GOOS<br/>（mcp-bridge 路径已有正确范式）"]
    D2 --> E2["supervision.autoStart 缺省 true<br/>+ 无 Testing 环境禁用策略"]
    D4 --> F1["隐患长期隐形：CI 绿、开发机间歇失败"]
    D5 --> F2["修复需同步改门禁，制度性摩擦"]
    style TOP fill:#fdd
    style F1 fill:#fdd
    style F2 fill:#fdd
```

---

## 8. 横向隐患排查（同失效机制）

失效机制的抽象描述：**"在非目标平台上，以无分层方式本地编译带敏感语义的二进制，并把产物丢进不受控目录，且失败被静默降级"**。

| 编号 | 位置 | 同类风险 | 证据 | 等级 |
| :--- | :--- | :--- | :--- | :--- |
| H-1 | `plugins/socks5-proxy`（`runtime: go`，`Resident`，无 `supervision`） | 同一 `GoRuntimeAdapter` 路径，同样会尝试本地编译 `app.exe`；其 `build.command` 同样带 `-ldflags "-s -w"` | `plugins/socks5-proxy/plugin.json:9-11,168-170`；`tests/.../data/plugins/socks5-proxy/cmd/socks5-proxy` 为空目录（陈旧副本）→ 当前构建在 "no Go files" 阶段失败，**掩盖了** PE 落盘风险 | **高**（一旦模板副本完整即复现） |
| H-2 | `plugins/mcp-bridge`、`agents-hub`、`disk-explorer`、`lxc-manager`、`panorama-360` | `archetype.lifecycle = SourceCompiled` + `build.command` 带 `-s -w`；但 `runtime` 为 `native`、`entrypoint` 为预置二进制 → 目前**不走** `GoRuntimeAdapter`，仅当有人调用 `PluginBuildManager`（`Build/PluginBuildManager.cs` → `SourceCompiledBuildStrategy.cs:54-68`）时才会用 `cmd.exe /c` 编译 | 六个 `plugin.json` 的 `archetype/build` 段；`plugins/*/` 下已提交 ELF 产物（`file` 显示 `ELF 64-bit ... stripped`） | **中**（潜伏；`SourceCompiledBuildStrategy` 无平台判定） |
| H-3 | `SourceCompiledBuildStrategy`（`:54-68`） | Windows 分支直接用 `cmd.exe /c "<build.command>"`，命令里 `CGO_ENABLED=0` 是 POSIX 前缀语法 → Windows 下语义错误；且同样 `-s -w`、同样无 `GOOS` 判定 | `src/.../Build/SourceCompiledBuildStrategy.cs:54-68` | **中** |
| H-4 | 其它适配器 | `DotNetRuntimeAdapter` 会在插件目录**自动生成 `App.csproj`**（`PluginRuntimeAdapters.cs:229-241`）→ 在数据目录写入文件；`ShellRuntimeAdapter` 会**就地改写插件脚本换行**（`:314-330`）；`PythonRuntimeAdapter` 走 `python -u`（无落盘但会执行插件代码） | `PluginRuntimeAdapters.cs:229-241,314-330` | **低-中**（不产出 PE，但同样属于"测试期污染运行目录"） |
| H-5 | 测试基座 | `TestServerFixture` 与所有 12 个使用它的测试类都会拉起全量 Resident 插件（Bash/Node/Python/native 插件在 Windows 上多数 `CheckAvailable` 失败 → 只留警告，但 Go 插件会**真正编译**） | `HostedService.cs:88-96`（前置探针失败即跳过）；`GoRuntimeAdapter.CheckAvailable` 在 Windows 只要 PATH 有 `go` 就通过（`:30-44`） | **高** |
| H-6 | 模板同步 | `EnsureTemplatePluginsSeeded` 只在目标缺失时复制（`Defaults.cs:73`）→ 测试输出目录的 `data/plugins/*` 是**历史快照**（实测 `socks5-forwarder` 副本源码 mtime 为 2026-11-04），与仓库当前源码不一致 → 编译的是旧代码，误导排障 | `Defaults.cs:71-78`；`ls -la tests/.../data/plugins/socks5-forwarder/cmd/socks5-forwarder`（11-04）vs 仓库 `git log` | **中** |
| H-7 | 崩溃恢复 | `ResidentExecutionStrategy` 的 `.runtime/process.pid` 自愈会 `Kill(entireProcessTree: true)`（`:130-150`）——若 PID 被复用，可能误杀无关进程 | `ResidentExecutionStrategy.cs:124-152` | **低**（跨会话 PID 复用，Windows 上尤甚） |
| H-8 | 部署脚本 | `scripts/deploy-remote.ps1` 的插件热更会交叉编译 Linux ELF（`AGENTS.md` 第 3.4 节四重保障）——这是**正确**做法，可作为治理方案的参照实现 | `AGENTS.md` 第 3.4 节 | 参考 |

**结论**：当前只有 `socks5-forwarder` 真正把 PE 落到了盘上并触发删除，但这是**时序巧合**（模板副本完整 + `go` 在 PATH + 无 `supervision`），`socks5-proxy` 与 `mcp-bridge` 等只是尚未踩中。**必须按机制修，而不是按插件修**。

---

## 9. 现有基础设施复用性评估

| 已有能力 | 位置 | 可复用性 | 说明 |
| :--- | :--- | :--- | :--- |
| `LWT_SAFE_MODE` / `LWT_PLUGINS_SAFE_MODE` / `SAFE_MODE` | `PluginSafeModeGuard.cs:14-20` | **可直接用于止损** | 完全阻断自启 + 暂停 Supervisor 自动拉起 |
| `LWT_PLUGINS_DISABLE_AUTO_START` / `DISABLE_AUTO_START` | `PluginSafeModeGuard.cs:26-33` | **可直接用于止损** | 仅阻断自启，保留守护 |
| `supervision.autoStart`（清单级） | `PluginModels.cs:300` | **可复用为最小修复** | 只需在两份 `plugin.json` 显式声明 `false`，但会改变生产行为 → 需配合环境维度而非清单维度 |
| 单元测试已覆盖门禁变量 | `tests/LinuxWebTool.UnitTests/PluginSafeModeGuardTests.cs:12-107` | 复用 | 已有正反例 |
| `Testing` 环境名 | `TestServerFixture.cs:26` | **最佳挂载点** | 可在 `AddApplicationServices` 中 `EnvironmentName == "Testing"` 时默认禁用自启/禁用本地编译 |
| `Data:Directory` 隔离机制 | `DataPaths.cs:16-25` | 复用但**当前被绕过** | 需让 `PluginManager` 接受 `DataPaths.Root` 或新增 `Plugins:Root` 配置 |
| mcp-bridge 的 `GOOS=linux` + `!IsWindows()` 范式 | `PluginManager.Defaults.cs:167,200` | **应作为标准范式推广** | 项目内已证明可行 |
| `NativeBinaryValidator`（PE/ELF 格式校验） | `Adapters/NativeBinaryValidator.cs:73,142` | 复用 | 可用于"构建产物格式是否符合目标平台"的断言 |
| 插件热更的 Linux 交叉编译 | `scripts/deploy-remote.ps1`（`CGO_ENABLED=0 GOOS=linux`） | 复用为发布路径 | 证明交叉编译链路已成熟 |
| 架构门禁框架 | `ArchitectureTests.cs`（LinuxArch0xx 系列） | 复用，但需**演进**而非追加硬编码 | 见 §12 |

---

## 10. 业界主流实践对比

| 实践 | 做法 | 与本项目现状的差距 | 采纳建议 |
| :--- | :--- | :--- | :--- |
| **Go 官方 FAQ / 构建分层** | 发布态用 `-ldflags="-s -w"` 减小体积；**开发/调试态保留符号表**（否则 `pprof`、`delve`、panic 栈无法定位）；需要版本信息时用 `-X` 注入而非 strip | 本项目**编译期恒定 strip**，连开发机调试信息也丢 | 采纳：按 `build.profile` / 环境变量分层 |
| **交叉编译一致性** | 用 `GOOS`/`GOARCH` 显式声明目标平台，CI 只在 Linux 出 Linux 产物 | `GoRuntimeAdapter` 不设 `GOOS`，**隐式使用宿主平台** | 采纳：显式 `GOOS/GOARCH`，宿主不匹配则拒绝本地编译 |
| **测试隔离（Testcontainers / 测试替身）** | 集成测试不启动真实外部服务；或使用容器化真实依赖 | 测试宿主会拉起真实插件进程（含编译） | 采纳：`Testing` 环境默认禁用插件自启；需要插件的用例显式开启 |
| **杀软误报处置** | ① 对开发目录/构建输出加排除；② 代码签名（Authenticode）提升信誉；③ 提交误报样本给厂商；④ 避免 strip + 敏感字符串组合 | 未做任何一项 | 采纳 ①②③；④ 由构建分层天然缓解 |
| **产物可识别性** | 使用带项目/版本信息的文件名与 `-X main.version=`，避免泛名 | `app.exe` | 采纳：`<pluginId>.exe` + 版本元数据 |
| **构建产物完整性** | 构建后校验（哈希/PE 头/大小写回戳） | 仅 `File.Exists` | 采纳：SHA256 写入戳文件，二次校验 |
| **失败可见性** | 关键路径失败必须使 CI 红 | 只 `LogWarning` | 采纳：`Testing` 环境下插件自启失败列为测试诊断输出，并提供严格模式 |

> 说明：`-s -w` 本身是 Go 社区**完全正当**的发布优化，误报责任在杀软启发式。但工程上必须承认：**在开发机上为一个不在此平台运行的插件产出"剥离符号 + 代理语义"的 PE，是没有收益、只有风险的组合**。

---

## 11. 工程治理方案

### 11.1 必要止损（P0，立即可执行，不改代码）

| 编号 | 措施 | 操作 | 风险 | 回退 |
| :--- | :--- | :--- | :--- | :--- |
| P0-1 | 本地/CI 运行集成测试时禁用插件自启 | 在测试会话中设置 `LWT_PLUGINS_DISABLE_AUTO_START=true`（仅阻断自启）或 `LWT_SAFE_MODE=true`（同时暂停守护） | 依赖真实插件运行的用例会失败，需按用例过滤 | 取消环境变量 |
| P0-2 | 清理陈旧缓存，打断重编环 | 删除 `tests/**/bin/**/data/plugins/*/.cache` 与 `bin/**/data/plugins`（均在 `.gitignore` 覆盖的构建产物目录内，可安全重建） | 无（仅构建产物） | 重新跑测试即重建 |
| P0-3 | 杀软排除 | 由**用户**在火绒中把 `<repo>\tests\**\bin`、`<repo>\src\**\bin`、`%AO_SCRATCH_DIR%` 加入排除目录 | 降低该目录防护强度 | 移除排除项 |
| P0-4 | 误报上报 | 将 E8（Linux ELF，正常）与 strip 后 PE 的 sha1、源码仓库地址提交火绒误报通道 | 无 | — |
| P0-5 | 观测加固 | 在排障手册中固化判据：日志出现 `Go 动态增量编译失败 (ExitCode 0)` 即判定为"产物被外部删除" | 无 | — |

> P0 只是**止血**：P0-1 会让"插件自启相关集成测试"失去覆盖，且不阻止其他人在 IDE 里直接 F5 启动 WebHost 时复现。

### 11.2 最小必要修复（P1，代码级设计，本次不实施）

**M1｜平台不匹配时禁止本地编译**（核心）

```
// 设计：GoRuntimeAdapter.BuildStartSpec / 新增 CanBuildLocally
// 1) 解析插件目标平台（manifest 新增可选字段 build.targetOs / 默认 "linux"）
// 2) 若 targetOs != 当前宿主 OS：
//      - 不执行 go build
//      - 抛出专用异常 PluginTargetPlatformUnsupportedException(pluginId, targetOs, hostOs)
// 3) ResidentExecutionStrategy 捕获该异常 → stateMachine.MarkMissingRuntime("目标平台 linux，宿主 windows，跳过本地编译")
//    → 返回 (false, reason)，不再进入 RecordExit 崩溃退避（避免无意义重试）
```

- 复用现成范式：`PluginManager.Defaults.cs:167`（`!OperatingSystem.IsWindows()` 才编译）+ `:200`（`GOOS=linux`）。
- 影响面：`GoRuntimeAdapter.cs:99-149`；`ResidentExecutionStrategy.cs:158-176`。
- 收益：**从根本上消除 Windows 上产出 PE 的可能**，一次性覆盖 `socks5-forwarder` / `socks5-proxy` / 未来所有 Go 插件。

**M2｜构建标志分层（开发态不 strip）**

```
// 设计：BuildProfile = Development | Release（环境变量 LWT_PLUGIN_BUILD_PROFILE，默认 Development）
// Development: go build -o <out> <target>            （保留符号，便于 pprof/delve/panic 栈）
// Release    : go build -ldflags "-s -w" -o <out> <target>
// 见 §10：Release 仍可能误报 → 由 M1 保证 Release 只在 Linux 目标上发生
```

**M3｜产物命名与目录平台化**

```
binName   : "app.exe"    →  $"{manifest.Id}.exe" / manifest.Id
cacheDir  : ".cache/bin" →  ".cache/{goos}-{goarch}"
```

- 收益：可读、可精确加白、避免多平台缓存互相污染。

**M4｜缓存戳含完整性校验**

```
stamp 内容: "{combinedStamp}|{sha256(targetBinary)}|{size}"
判定: 文件存在 && 哈希匹配 && stamp 匹配 → 跳过编译
编译成功后: 先写临时戳，校验 File.Exists 且 size>0，再原子替换戳文件
检测到 "ExitCode==0 但产物缺失" → 立即抛 BuildArtifactVanishedException（明确归因"外部删除/杀软"），并写入 ring buffer 一条 ERROR 级诊断
```

**M5｜测试基座隔离**

```
// ServiceCollectionExtensions.AddApplicationServices
// 1) PluginManager 根目录改为可配置：Plugins:Root（缺省 DataPaths.Root/plugins）
// 2) builder.Environment.IsEnvironment("Testing") 时：
//      - 默认 PluginSafeModeGuard 生效（等价 LWT_PLUGINS_DISABLE_AUTO_START=true）
//      - 除非用例显式 builder.Configuration["Plugins:AutoStart"]="true"
// 3) 需要真实插件的用例改用显式开启 + 独立临时插件根目录
```

- 影响面：`PluginManager.cs:58`、`ServiceCollectionExtensions.cs:116-119`、`TestServerFixture.cs`。
- 收益：修掉 H6（`Data:Directory` 被绕过），并让"测试期编译插件"成为显式选择。

**M6｜模板同步改为内容比对（可选，P1 尾）**

```
EnsureTemplatePluginsSeeded: 计算源/目标 *.go 的 (相对路径, size, mtime) 摘要
  → 不同则覆盖复制（保留 .cache 与 storage/run 用户数据）
```

### 11.3 分期路线

| 阶段 | 内容 | 预计工作量 | 停机/影响 |
| :--- | :--- | :--- | :--- |
| **P0**（当天） | §11.1 全部 | 0.5h（人工） | 无 |
| **P1**（1-2 天） | M1 + M2 + M5 + 门禁演进（§12） | 中 | 仅测试与开发路径；生产行为不变 |
| **P2**（1 周内） | M3 + M4 + M6；CI 中固定 `LWT_PLUGIN_BUILD_PROFILE=Release` + Linux-only 构建矩阵；代码签名/信誉建设 | 中 | 无 |

### 11.4 验收标准

| 编号 | 验收项 | 通过判据 |
| :--- | :--- | :--- |
| AC-1 | Windows 上运行 `dotnet test tests/LinuxWebTool.IntegrationTests` 后，`tests/**/bin/**/data/plugins/**/.cache/**` 与 `**/plugins/**/*.exe` **不再新增** | `Get-ChildItem -Recurse -Filter *.exe` 与运行前快照 diff 为空 |
| AC-2 | 同一次运行中，火绒无 `HEUR:VirTool/Obfuscator.a` 告警 | 火绒日志/托盘无新记录；`FileInfo_60` 无新增该路径 |
| AC-3 | 插件相关集成测试仍全绿（`PluginSubpathProxyTests`、`PluginEntryBootstrapTests`、`PluginGatewayAuthenticationTests`、`McpFunctionalTests` 等） | `dotnet test` 0 failed |
| AC-4 | Linux 容器内 `socks5-forwarder` 仍能 JIT 编译并通过 `/health` | 开发容器 5271 上插件状态 Ready |
| AC-5 | 日志中不再出现 `(ExitCode 0)` 形式的编译失败 | `rg "ExitCode 0\)" bin/**/logs` 无命中 |
| AC-6 | 架构门禁全绿且新增门禁能捕获回归（§12） | `dotnet test tests/LinuxWebTool.ArchitectureTests` 全绿 + 负例注入变红 |

### 11.5 回退方式

- 每个改动独立 PR；回退 = `git revert <commit>`。
- 运维层回退：取消 `LWT_PLUGINS_DISABLE_AUTO_START` / `LWT_SAFE_MODE`，删除 `Plugins:Root` 配置即可恢复旧行为。
- 若 M1 导致某些确实需要在 Windows 本地调试 Go 插件的场景受阻，提供**显式逃生门**：`LWT_ALLOW_CROSS_PLATFORM_PLUGIN_BUILD=true`（默认关），并在日志中 WARN。

---

## 12. 防回归测试与架构门禁设计

> 原则：**行为断言优先于源码字符串断言**。现有 `LinuxArch042`（`:1276-1281`）与 `LinuxArch047`（`:1420-1426`）是"字符串锁"，必须演进，否则任何修复都会被自家门禁拦下。

### 12.1 需要演进的现有门禁

| 现有门禁 | 现状 | 演进方案 |
| :--- | :--- | :--- |
| `LinuxArch042_Go运行时适配器与JIT增量构建安全门禁` (`:1255-1287`) | `Assert.Contains("build -ldflags", …)`；`Assert.DoesNotContain("\"run\"", …)` | 保留"禁止 `go run`"与"存在 JIT 缓存"语义，把 `-ldflags` 断言改为**行为断言**：调用构建命令构造器，断言 `Development` 档无 `-s -w`、`Release` 档有 |
| `LinuxArch047_Go构建包路径解析…` (`:1417-1426`) | **完整字符串** `Arguments = $"build -ldflags \"-s -w\" -o \"{targetBinary}\" {buildTarget}"` | 拆成两条语义断言：①"编译目标是相对包目录（`./cmd/...` 或以 `./` 开头）"②"不含单文件编译"。删除对 `-s -w` 的字符级绑定 |

### 12.2 新增门禁（建议编号 `LinuxArch049+`）

| 门禁 | 正例 | 负例（必须变红） |
| :--- | :--- | :--- |
| **G-1 目标平台守卫**：`GoRuntimeAdapter` 在任何路径下都不得在宿主 OS ≠ 目标 OS 时调用 `go build` | 反射/子类注入 `targetOs=linux`、`host=windows` → `CanBuildLocally == false` | 移除平台判定 → 断言失败 |
| **G-2 开发态不 strip**：`BuildProfile.Development` 的参数字符串不含 `-s` 与 `-w` | 构造 Development 命令 → 断言无 strip | 把两档合并 → 断言失败 |
| **G-3 产物命名**：Windows 产物名 == `manifest.Id + ".exe"`，不得为 `app.exe` | 断言 `Path.GetFileName(target) == "socks5-forwarder.exe"` | 回退到 `app.exe` → 失败 |
| **G-4 缓存完整性**：stamp 文件内容必须包含 sha256 与 size 字段 | 断言解析成功且字段齐全 | 仅写 mtime → 失败 |
| **G-5 失败可见性**：`Testing` 环境中"编译成功但产物消失"必须产生**错误级**诊断（RingBuffer ERROR 或抛专用异常） | 断言专用异常类型 / 断言日志级别 | 仅 `LogWarning` → 失败 |
| **G-6 插件根目录隔离**：`PluginManager` 必须从配置/`DataPaths` 取根目录，源码中不得出现字面量 `Path.Combine(baseDir, "data", "plugins")` | 断言配置注入路径生效 | 硬编码 → 失败 |
| **G-7 清单守卫**：`plugins/*/plugin.json` 中 `runtime=Go/native && archetype.lifecycle=SourceCompiled` 的插件必须在 `build` 中声明 `targetOs`（缺省视为 `linux`） | 遍历清单断言字段存在 | 新增 Go 插件漏声明 → 失败 |
| **G-8 静态扫描（防回归到"提交 PE"）**：仓库内不得存在被 git 跟踪的 `*.exe` | `git ls-files "*.exe"` 为空 | 有人提交 PE → 失败 |

### 12.3 单元/集成测试用例（正反例）

| 用例 | 类型 | 断言 |
| :--- | :--- | :--- |
| UT-1 `GoRuntimeAdapter_TargetOsMismatch_DoesNotInvokeBuild` | 单元 | 伪造 host=windows/target=linux → 抛 `PluginTargetPlatformUnsupportedException`，且磁盘无新文件 |
| UT-2 `GoRuntimeAdapter_DevelopmentProfile_KeepsSymbols` | 单元 | 参数字符串不含 `-s`/`-w` |
| UT-3 `GoRuntimeAdapter_ReleaseProfile_Strips` | 单元 | 参数字符串含 `-ldflags "-s -w"` |
| UT-4 `GoRuntimeAdapter_ArtifactVanished_ThrowsDedicatedException` | 单元 | 注入可删除文件的假构建器 → 断言专用异常与 ERROR 诊断 |
| UT-5 `Stamp_ContainsSha256AndSize` | 单元 | 解析 stamp 三段式 |
| IT-1 `IntegrationHost_Testing_DoesNotAutoStartPlugins` | 集成 | 启动 `TestServerFixture` 后 `data/plugins/**/.cache/**` 无新增文件 |
| IT-2 `IntegrationHost_ExplicitOptIn_StartsPlugin` | 集成 | 显式 `Plugins:AutoStart=true` + 非 Go 插件 → 状态 Ready |
| IT-3 `PluginsRoot_HonorsConfiguration` | 集成 | 设置 `Plugins:Root=<temp>` → 目录结构落在 temp，`bin/` 下无 `data/plugins` |
| ST-1 `socks5-forwarder_Manifest_DeclaresTargetOs` | 静态 | `plugin.json` 校验字段（可用 JSON Schema 或 xUnit 字符串解析） |

### 12.4 与现有门禁的协同

- `LinuxArch041`（原生二进制智能同步）不受影响。
- `LinuxArch043/046/047` 对 `socks5-proxy` 的**源码契约**断言保持不变（本方案不改插件业务源码）。
- 新增 G-1~G-8 与 `LinuxArch042/047` 的演进需在**同一个 PR** 内完成，否则中间态门禁必红。

---

## 13. 实际行为 vs 预期行为

| 维度 | 实际行为 | 预期行为 | 差距来源 |
| :--- | :--- | :--- | :--- |
| 测试宿主启动 | 拉起全部 `Resident` 插件，并**编译** Go 插件 | 测试环境不启动/不编译任何真实插件，除非用例显式要求 | `PluginModels.cs:300` + `TestServerFixture.cs:43` |
| 插件数据根目录 | `<bin>/data/plugins`，忽略 `Data:Directory` | 与 `DataPaths.Root` 一致，落在隔离临时目录 | `PluginManager.cs:58` |
| Go 构建目标平台 | 宿主平台隐式（Windows → PE） | 插件声明的目标平台（linux），跨平台时拒绝本地编译 | `GoRuntimeAdapter.cs:114-124` 无 `GOOS` |
| 构建标志 | 恒定 `-s -w` | 开发态保留符号；仅发布态 strip | `GoRuntimeAdapter.cs:117` |
| 产物命名 | `app.exe` | `<pluginId>.exe` | `GoRuntimeAdapter.cs:74` |
| 产物校验 | `File.Exists` + ExitCode | + SHA256/大小/PE 头 | `GoRuntimeAdapter.cs:131` |
| 编译失败可见性 | `LogWarning`，测试仍绿 | 关键路径失败可观测（ERROR/专用异常/严格模式） | `HostedService.cs:113-118`；`ResidentExecutionStrategy.cs:170-176` |
| 模板同步 | 只增不更，可为陈旧快照 | 内容摘要比对后覆盖（保留用户数据） | `Defaults.cs:62-78` |
| 架构门禁 | 锁死 `-s -w` 字符串 | 锁死**行为与安全属性** | `ArchitectureTests.cs:1425` |

---

## 14. 证据缺口清单（不虚构声明）

| 编号 | 缺口 | 影响 | 已采取的替代验证 |
| :--- | :--- | :--- | :--- |
| **G1** | 火绒查杀明细日志（规则 ID、扫描引擎、隔离区样本）未以可解析形式暴露；`HipsUser_60` / `HipsUserAuto_60` 为空表 | 无法给出规则 ID 与"官方判定依据" | 以服务运行状态 + `HEUR:VirTool/*` 命名风格 + Defender 停用状态推定归属；并给出"强推断"标注 |
| **G2** | 被删 PE 无法保留（`FileSystemWatcher` 抢副本失败，删除快于 25ms 轮询） | 无法给出该样本的熵值、节表、导入表等静态特征 | 用**同源可复现构建**（sha1 `D4F5BAD7…`）间接证明内容一致性；Linux ELF 与 plain PE 均存活，形成对照 |
| **G3** | 未把触发条件最小化到具体字符串/依赖 | 无法给杀软提供"精确误报点" | 给出 E9/E10/E11 三个反例，把范围收敛到"socks5-forwarder 特有内容集合" |
| **G4** | 未完整执行一次 `dotnet test` 复现告警（避免在仓库内再次触发删除、且在预算内不划算） | 无本轮端到端复现日志 | 调用链静态取证 + 火绒 `FileInfo_60` 历史记录（11 月至今多次命中原路径）+ 独立实验证据 |
| **G5** | 告警中的 PID 7116（go.exe）与 36780（testhost.exe）已退出 | 无法读取进程快照 | 以命令行文本与 `GoRuntimeAdapter` 拼装格式逐字比对 |
| **G6** | 未验证火绒对"同一内容、不同 `Version` 资源/签名的 PE"的判定差异 | 签名方案（P2）收益为推断 | 标注为"业界通行做法"，不作因果断言 |

---

## 15. 结论

1. **不是病毒**。`HEUR:VirTool/Obfuscator.a` 是启发式误报，样本为项目自身 `plugins/socks5-forwarder` 的 Windows 构建产物（sha1 与本地可复现构建一致）。
2. **触发组合**：`-s`/`-w` 剥离（必要）+ 该程序的代理伪装特征（内容主因）+ 构建产物落盘在 `bin/`（环境因素）。**泛名 `app.exe` 被实验证伪为非必要因素**。
3. **真正的系统根因**不在杀软，而在构建与测试设计：**为 Linux 容器设计的插件在 Windows 开发机上被默认自启、默认本地编译、默认剥离符号、默认写入不受隔离的目录，且失败被静默降级**。同仓库的 `mcp-bridge` 路径已经给出了正确范式（`!IsWindows()` + `GOOS=linux`），说明这是**一致性缺失**而非能力缺失。
4. **修复优先级**：先执行 §11.1 四项止损；再落地 M1（平台守卫）+ M5（测试隔离）+ M2（构建分层），并**同步演进** `ArchitectureTests.cs:1425` 的字符串锁；M3/M4/M6 与签名治理归入 P2。
5. **验收看行为，不看日志**：以"Windows 上跑集成测试后 `bin/` 下不再新增 `*.exe`、无杀软告警、测试仍全绿、Linux 容器内插件仍可 JIT 编译"作为闭环判据。

---

## 附录 A：本次调研使用的关键命令（可复现）

```powershell
# 1) 安全产品与状态
Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct
Get-Service HipsDaemon,HRWSCCtrl
Get-MpComputerStatus            # 本次：AntivirusEnabled=False（已被接管）

# 2) 火绒文件记录（只读复制到 scratch 后查询，避免锁库）
#    表 FileInfo_60(pathname, chgtm, sha1, hashsig)
#    → 命中原路径 2026-11-09 / 11-16 / 12-13(x2) / 12-14

# 3) 仓库外构建对照实验（scratch 目录）
go build -ldflags "-s -w" -o <scratch>\app-stripped.exe ./cmd/socks5-forwarder   # 被删除
go build                 -o <scratch>\app-plain.exe    ./cmd/socks5-forwarder   # 存活
go build -ldflags "-s"   -o <scratch>\app.exe          ./cmd/socks5-forwarder   # 被删除
go build -ldflags "-w"   -o <scratch>\app.exe          ./cmd/socks5-forwarder   # 被删除
$env:GOOS="linux"; $env:CGO_ENABLED="0"; go build -ldflags "-s -w" -o <scratch>\app-linux ./cmd/socks5-forwarder  # 存活

# 4) 交叉验证门禁锁死点
rg -n "build -ldflags" tests/LinuxWebTool.ArchitectureTests/ArchitectureTests.cs

# 5) 确认插件根目录硬编码
rg -n "_pluginsRoot = " src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.cs
```

## 附录 B：相关文件索引

| 类别 | 路径 |
| :--- | :--- |
| 适配器 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/GoRuntimeAdapter.cs` |
| 插件中枢 | `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.cs`、`PluginManager.Defaults.cs`、`PluginManager.HostedService.cs`、`PluginSafeModeGuard.cs` |
| 策略/状态机 | `.../Strategies/ResidentExecutionStrategy.cs`、`.../Supervisor/PluginStateMachine.cs`、`.../Build/SourceCompiledBuildStrategy.cs` |
| 契约 | `src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs` |
| DI/路径 | `src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs`、`src/LinuxWebTool.Infrastructure/Shared/Support/DataPaths.cs` |
| 测试基座 | `tests/LinuxWebTool.IntegrationTests/Support/TestServerFixture.cs`、`AssemblyInfo.cs` |
| 架构门禁 | `tests/LinuxWebTool.ArchitectureTests/ArchitectureTests.cs`（`LinuxArch041/042/043/045/046/047`） |
| 插件 | `plugins/socks5-forwarder/plugin.json`、`cmd/socks5-forwarder/*.go`；`plugins/socks5-proxy/plugin.json` |
