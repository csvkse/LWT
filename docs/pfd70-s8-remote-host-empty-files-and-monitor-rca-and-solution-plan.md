# pfd70 中远程主机 S8 文件列表与硬件监控为空的根因调查与修复方案

> 调查日期：2026-12-23
> 对象：pfd70（`http://<PFD70_HOST>:5272`）中远程主机 `S8`（pfd70 数据库记录：`root@<S8_HOST>:8022`，PrivateKey，Enabled=1，MonitorEnabled=1，HostId=`607b…dd1f`）
> 约束：仅只读核查代码、pfd70 运行日志与数据库元数据；未读取、输出或复制任何 `env/`、私钥、密码、Token；未修改业务源码、脚本或任何既有文件。
> 证据脱敏：文档不记录真实地址、凭据或私钥；日志仅摘录与故障相关的错误类型、时间与调用栈。

---

## 1. 结论摘要（Executive Summary）

| 现象 | 直接根因 | 放大问题的工程质量缺陷 |
| :--- | :--- | :--- |
| **【文件】为空** | 前端首次打开固定请求 `/`；S8 是 **Android 16 / arm64 / Termux 非特权应用**（uid `10060`，SELinux `u:r:untrusted_app_27`），SFTP 对 `/` 执行 `ListDirectory` 返回 `Permission denied`。`ResilientRemoteFileSystem` 把所有 `SshException`（含权限拒绝）误判为“协议流污染/超时”，立即降级到 SSH Exec 并缓存降级 10 分钟；SSH Exec 引擎随后在 Termux 上因命令兼容性/权限错误**静默输出空列表**，后端返回 `200 + entries: []`，前端显示“当前目录为空”。 | 1) 错误分类错误：`SftpPermissionDeniedException` 被当成超时/协议污染；<br>2) SSH Exec 列表脚本硬编码 `/bin/sh`、依赖 GNU `find -printf`/`stat -c`、stderr 全部吞掉、只检查 stdout 中的 `ERR:NOT_FOUND`、不检查退出码；<br>3) 后端 `200` 空数组无法与“真空目录”区分；前端没有显示降级/权限问题。 |
| **【监控】为空** | pfd70 日志显示 S8 的每次指标采集都以 `SshOperationTimeoutException: Command 'sh -c ...' timed out. (CommandTimeout: 00:00:04)` 失败，没有任何一次成功采集。指标脚本是**单次 SSH Exec 内的单体脚本**：依赖 `awk`、`getconf/nproc`、`cat /proc/*`、全量 `df -Pk`、`/sys/class/thermal` 与 `/sys/class/hwmon` 通配遍历、`hostname`、`/etc/os-release`、`nvidia-smi`，在 Android/Termux 上 fork 次数多、部分 `/proc`、`/sys` 受 SELinux 限制、`df` 全挂载扫描可能很慢，超过 4 秒硬超时。异常被服务层捕获后转成 `metrics: []`、`warnings: ["collect_failed"]`，负缓存 30 秒，控制器仍返回 `200`；前端空数据分支只显示泛化文案，**不显示 warnings/真实失败原因**。 | 1) 连接超时与命令超时共用 4 秒且默认值偏短；<br>2) 脚本无分段超时/分段错误标记，所有错误 `2>/dev/null \|\| true`；<br>3) 成功/失败日志级别为 `Debug`，应用日志无告警；<br>4) 前端 `hasData=false` 分支隐藏 `warnings/partial`；<br>5) 若超时解决后仍会遇到 Android 下 `/proc/net/dev`、`/sys/class/thermal`、`/etc/os-release`、`nvidia-smi` 等不可用或缺失项，解析器只能给部分指标。 |

**一句话总结**：S8 不是“断网/认证失败/没有 SFTP”，而是 **Android/Termux 的路径权限 + 非 POSIX/GNU 兼容的降级脚本 + 4 秒单体采集超时 + 全链路吞错显示空态** 共同导致的“静默空白”。

已在 2026-12-22 的 pfd70 应用日志中核实：通过同一 SFTP 会话向 S8 的 Termux 路径 `/data/data/com.termux/files/usr/tmp/...` 上传与下载均返回 `200`，说明 **S8 的 SSH 认证、SFTP 子系统与文件传输能力本身是正常的**，问题集中在“默认访问 `/` 被拒后的降级与错误呈现”和“指标脚本在 Termux 上的兼容性与超时”。

---

## 2. 已核实事实与调用链证据

### 2.1 S8 的真实运行环境与数据库记录

| 项目 | 已核实内容 | 证据 |
| :--- | :--- | :--- |
| 主机记录 | `Name=S8`，`Protocol=ssh`，`AuthType=PrivateKey`，`Username=root`，`Port=8022`，`Enabled=1`，`MonitorEnabled=1` | pfd70 `/app/data/linuxweb.db` 的 `remote_host` 表（只读查询，未读取任何凭据列） |
| 真实系统 | **Termux 用户态（Android 16 / arm64）**；`uname` 为 `aarch64 Android`；`PREFIX=/data/data/com.termux/files/usr`；`TERMUX_VERSION=0.118.3`；`SHELL=/data/data/com.termux/files/usr/bin/bash`；uid `10060(u0_a60)`；SELinux `u:r:untrusted_app_27` | [`docs/android-transcode-probe.md`](android-transcode-probe.md) 第 2 节“真实运行环境”表 |
| 设备与工具 | `nproc=4`；`MemTotal=7,467,128 kB`；存在 `ffmpeg`/`ffprobe`/`curl`/`python3`/`termux-info`；**缺失** `wget`/`node`/`busybox`/`mediainfo`；`/dev/dri/*` 存在但 `Permission denied` | [`docs/android-transcode-probe.md`](android-transcode-probe.md) 第 2 节 |
| 已验证可用的远程执行 | 通过 `POST /api/RemoteHosts/<id>/Terminal/Exec` 执行命令成功，返回 `exitCode=0` | [`docs/android-transcode-probe.md`](android-transcode-probe.md) 第 1 节摘要 |
| 历史文件传输 | 2026-12-22 14:44–14:46 对 S8 的 `/data/data/com.termux/files/usr/tmp/lwt-vod-probe` 多次 SFTP `Upload/Download` 均 `200`；14:50 下载 `/data/data/com.termux/files/usr/tmp/lwt-vod-addon/seek_first.png` `200` | pfd70 `/app/data/logs/app-20261222.txt:37478-37600`、`37931-37935` |
| 连接测试 | 2026-12-23 12:13:37 `POST /api/RemoteHosts/<S8>/Test` 返回 `200`，耗时约 `207 ms`；随后终端会话创建 `200`（`278 ms`） | pfd70 `/app/data/logs/app-20261223.txt:81426-81436`、`81585-81590` |

> 结论：S8 的 TCP 连通、SSH 公钥认证、SFTP 子系统、Terminal 交互与 Exec 通道均可用；不能把空白归因于连接或认证。

### 2.2 【文件】为空的完整调用链（已核实）

#### 2.2.1 前端默认请求 `/`，从不自动使用远端家目录

1. 前端首次打开文件面板默认起始路径为 `/`：
   - [`useRemoteFileSession.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteFileSession.js#L99-L109)：`const start = initialPath || lastPathByHost.get(nextHost.id) || '/';`
   - `loadFiles(path)` 将其作为 `params: { path: target }` 发送（同文件 L63-L74）。
2. 后端只有 `path` 为空或 `~` 时才使用 `fs.WorkingDirectory`：
   - [`RemoteHostFilesController.cs`](../src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostFilesController.cs#L54-L63)：
     ```csharp
     var targetPath = string.IsNullOrWhiteSpace(path) || path == "~"
         ? fs.WorkingDirectory
         : path.Trim();
     ```
   - 因为前端显式传 `/`，`WorkingDirectory`（对 Termux 应是家目录或 SFTP 默认工作目录）**从未参与首次打开**。
3. 对 Android 非特权应用而言，`/` 受 SELinux 策略限制，无法列目录；而 Termux 用户可访问的目录是 `/data/data/com.termux/files/home`、`/data/data/com.termux/files/usr/...` 等。

#### 2.2.2 SFTP 对 `/` 的权限拒绝被误判并触发错误降级

pfd70 应用日志 2026-12-23 12:14:03–12:14:04：

- `GET /api/RemoteHosts/<S8>/Files?path=%2F` 开始处理；
- `SshRemoteFileSystem.ListDirectoryAsync` 调用 `_sftp.ListDirectory("/")`（[`SshRemoteFileSystem.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshRemoteFileSystem.cs#L21-L28)）抛出：
  ```
  Renci.SshNet.Common.SftpPermissionDeniedException: Permission denied
     at Renci.SshNet.Sftp.SftpSession.RequestOpenDir(String path)
     at ... SshRemoteFileSystem.ListDirectoryAsync(...) line 28
  ```
- 被 [`ResilientRemoteFileSystem.ExecuteWithFallbackAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs#L90-L110) 捕获：
  ```csharp
  catch (Exception ex) when (ex is SshOperationTimeoutException or SshException && _activeFs is not SshExecRemoteFileSystem)
  {
      _logger?.LogWarning(ex, "...SFTP 操作异常超时（检测到协议流污染），立即触发运行时降级...");
      DegradeSftp();
      _activeFs = new SshExecRemoteFileSystem(_sshClient, ownsClient: false, _logger);
      return await operation(_activeFs);
  }
  ```
  日志明确写出该 warning（`app-20261223.txt:81555-81568`），但**实际异常是 `SftpPermissionDeniedException`，不是超时，也不是协议流污染**。`SftpPermissionDeniedException` 继承自 `SshException`，被宽泛 `catch` 误纳入降级分支。
- 随后 `DegradeSftp()` 把该主机写入静态缓存 `DegradedSftpHosts`，**10 分钟内所有文件请求直接跳过 SFTP 使用 Exec 引擎**（[`ResilientRemoteFileSystem.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs#L16-L21), L79-L88），包括用户之后访问完全有权限的 Termux 路径。
- 12:14:04 请求最终返回 `200`（`app-20261223.txt:81569-81572`）；12:14:06 第二次 `GET .../Files?path=%2F` 直接用 Exec 引擎，`262 ms` 返回 `200`（`app-20261223.txt:81573-81578`）。

#### 2.2.3 SSH Exec 降级引擎在 Termux 上“静默返回空列表”的机制

[`SshExecRemoteFileSystem.ListDirectoryAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshExecRemoteFileSystem.cs#L46-L86) 的脚本：

```csharp
var safePath = EscapeBashArg(targetPath);
var script = $@"
P={safePath}
[ -z ""$P"" ] && P=""/""
if [ ! -e ""$P"" ]; then
  echo ""ERR:NOT_FOUND"" >&2
  exit 1
fi
if [ ! -d ""$P"" ]; then
  echo ""ERR:NOT_DIR"" >&2
  exit 2
fi
if command -v find >/dev/null 2>&1; then
  LC_ALL=C find ""$P"" -maxdepth 1 -mindepth 1 -printf ""%y|%s|%T@|%m|%f\n"" 2>/dev/null
else
  LC_ALL=C stat -c ""%F|%s|%Y|%a|%n"" ""$P""/* ""$P""/.[!.]* 2>/dev/null
fi
";
using var cmd = _client.CreateCommand($"/bin/sh -c '{EscapeSingleQuoteScript(script)}'");
var output = cmd.Execute();
if (cmd.ExitStatus != 0 && output.Contains("ERR:NOT_FOUND", ...)) throw ...
var entries = ParseDirectoryOutput(output, targetPath);
return entries;
```

在该路径上存在以下**已核实缺陷**，任意一个都会导致“空输出 → 空列表 → 200”：

1. **硬编码 `/bin/sh`**（L74；同类调用还出现在 L190、L222、L249、L280、L297、L314、L331、L348、L370）。Termux 的工具链在 `$PREFIX/bin` 下，Android 上标准的 `/system/bin/sh` 与 Termux `sh` 并非必然通过 `/bin/sh` 暴露；若 `/bin/sh` 不存在或环境不同，命令直接失败且被静默忽略。
2. **GNU 专属列目录格式**：若远端 `find` 存在但为 BusyBox/Toybox 等实现，不支持 `-maxdepth/-mindepth/-printf`，命令报错写入 stderr 后被 `2>/dev/null` 吞掉，stdout 为空；即使 `find` 不支持，脚本也不会转去 `stat` 分支（分支条件只看 `command -v find`，不探测功能）。
3. **`stat` 分支同样不兼容**：`stat -c "%F|%s|%Y|%a|%n"` 是 GNU coreutils 语法；BSD/macOS/BusyBox/Toybox 的字段支持与 `%F` 等格式不同；且 `"$P"/*` 与 `"$P"/.[!.]*` 在无匹配时传入字面量，错误同样被吞。
4. **权限错误被吞**：即使用户路径在 Termux 可访问，Android SELinux 对 `/` 或某些 `/sys`、`/proc` 的拒绝会输出到 stderr，`2>/dev/null` 隐藏，stdout 为空。
5. **`ERR:NOT_FOUND` 检查错误**：脚本把错误写到 stderr（`>&2`），C# 却只检查 `output`（`cmd.Execute()` 的 stdout 返回值）中是否包含 `ERR:NOT_FOUND`（L78），因此 `DirectoryNotFoundException` 永远不会因该错误触发；`cmd.Error` 与 `ExitStatus` 在成功路径上完全不检查。
6. **退出码被忽略**：只要未命中上面那个不可能命中的分支，任何 shell 错误（命令不存在、权限不足、参数非法）最终都返回空列表。
7. 另外发现 [`ChangePermissionsAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshExecRemoteFileSystem.cs#L358-L378) L370 的 `chmod "$1" "$2"` 参数顺序为 `path mode`（实际 `chmod` 需要 `mode path`），在 Exec 引擎下修改权限必然失败（与本次空白无直接关系，但说明兼容层需统一验收）。

> 关于 `/bin/sh` 是否在当前 S8 上真实存在、`find` 是否为 GNU 版本、`ls` 是否可用，本次未连接 S8 做二次探针，列为“待验证项”（见第 6 节）；但**权限拒绝 + 吞错 + 空列表返回 200** 已由日志与源码完整核实，即便 `/bin/sh` 存在，`find /` 的权限失败仍会被吞成空列表。

#### 2.2.4 前端为何显示“当前目录为空”而不是错误

- 后端在 Exec 返回空列表时构造 `200 RemoteFileListResponse { currentPath: "/", entries: [] }`（[`RemoteHostFilesController.cs`](../src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostFilesController.cs#L63-L70)）。
- 前端 [`useRemoteFileSession.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteFileSession.js#L76-L89) 只在 `res.ok === false` 或抛异常时设置 `error`；`res.ok && entries=[]` 被视为正常空目录。
- [`RemoteHostFilesPanel.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/remote-hosts/RemoteHostFilesPanel.js#L160-L163) 渲染“当前目录为空”；错误横幅（L143-L146）不会出现。
- `RemoteFileListResponse` 契约（[`RemoteFileContracts.cs`](../src/LinuxWebTool.Contracts/Features/RemoteHost/Contracts/RemoteFileContracts.cs)）当前只有 `CurrentPath/Entries`，**没有传输引擎、降级原因、警告或错误码字段**；`MessageResponse` 也只有纯文本 `message`。

### 2.3 【监控】为空的完整调用链（已核实）

#### 2.3.1 失败现象：4 秒命令超时，从未成功采集

pfd70 debug 日志（`/app/data/logs/debug-20261223.txt`）中 S8 的指标采集异常共 6 次（12:02:19、12:02:54、12:03:52、12:06:47、12:07:41、12:13:13，行号 `57954`、`58044`、`58179`、`58449`、`58584`、`59076`），每次均为：

```
[Renci.SshNet.Common.SshOperationTimeoutException: Command 'sh -c '
echo "@@SECTION:cpu@@"
...
echo "@@SECTION:end@@"'' timed out. (CommandTimeout: 00:00:04).
   at Renci.SshNet.SshCommand.Execute()
   at ... SshHostAdapter.ExecuteCommandAsync(...) line 197
   at ... RemoteHostMetricsService.CollectAndStoreAsync(...) line 101
```

应用日志（`app-20261223.txt`）没有 S8 指标失败的 WARN/ERROR（因为服务使用 `logger.LogDebug`，[`RemoteHostMetricsService.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsService.cs#L76) 与 L118），只有 debug 日志可见。这与同一主机 `Terminal/Exec`、`Test` 与 SFTP 传输都成功形成对比，说明**不是认证或通道问题，而是固定指标脚本在 S8 上 4 秒内没有跑完**。

#### 2.3.2 指标脚本的依赖与 Android/Termux 风险点

固定脚本常量见 [`RemoteHostMetricsScript.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsScript.cs#L6-L39)。脚本由 `sh -c '...'` 包裹，包含：

| 分段 | 命令/文件依赖 | 在 Android / Termux 上的风险 |
| :--- | :--- | :--- |
| `cpu` | `awk` 读取 `/proc/stat` 两次；`sleep 0.2`；`getconf _NPROCESSORS_ONLN \|\| nproc \|\| echo 1` | `awk` 需要外部进程；`getconf`/`nproc` 可能存在但 fork 开销；两次 `awk` + `sleep` 增加时延；Android 对 `/proc/stat` 的 SELinux 读取需实测 |
| `meminfo` | `cat /proc/meminfo` | Android 内核通常有 `MemAvailable`，但权限与字段子集需实测 |
| `loadavg` / `uptime` | `cat /proc/loadavg`、`cat /proc/uptime` | 低风险，受 `/proc` 策略影响 |
| `disk` | **全量** `df -Pk` | Termux/Android 挂载点包含 FUSE、`/storage/emulated`、`/data` 等，`df` 遍历/statfs 可能阻塞或很慢；`-P`/`-k` 在 toybox/BusyBox 支持度不同；解析要求每行至少 6 列且总块/已用为数字 |
| `net` | `cat /proc/net/dev` | Android 10+ 对非特权应用限制 `/proc/net` 非常常见，可能空/拒绝 |
| `temp` | 对 `/sys/class/thermal/thermal_zone*` 逐个 `[ -r ]`、`cat type`、`cat temp` | Samsung 设备 thermal zone 数量多，双重命令替换导致大量 fork；`/sys` 可能 SELinux 拒绝；仅按类型显示，缺失不致命但耗时 |
| `hwmon` | 对 `/sys/class/hwmon/hwmon*` 遍历并读取 `name`、`temp*_input`、`fan*_input`，内部 `basename`/`cat` 多次命令替换 | 同样存在大量 fork（每次循环多次 subshell），Android 上可能没有 hwmon 或权限拒绝 |
| `os` | `hostname`、`. /etc/os-release` | Termux 通常没有 `/etc/os-release`，回退 `Linux` 尚可；依赖 shell source |
| `gpu` | `command -v nvidia-smi` 后执行 | S8 无 NVIDIA，快速跳过，不是超时主因 |

**关键事实**：`RemoteHostMetricsScript` 本身没有语法错误（Terminal/Exec 中普通 `sh -c` 可执行），但它在**一次 SSH Exec 调用**里顺序执行约 30+ 个外部命令/命令替换。Android 非特权应用进程启动、SELinux 检查、`df` 全量挂载与多次 subshell 累加，极易超过 4 秒；`CommandTimeout` 恰好是 4 秒（[`appsettings.json`](../src/LinuxWebTool.WebHost/appsettings.json#L78) `MetricsTimeoutSeconds: 4`）。日志只证明“整体 4 秒未结束”，**没有细分到哪一个分段/命令耗尽时间**，具体热点需在 S8 上用分段只读探针验证（第 6 节）；`df -Pk`、thermal/hwmon 循环是首要嫌疑，其次是 Android 上外部进程启动延时。

> 另一个潜在放大因素：[`RemoteHostMetricsService.GetSnapshotAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsService.cs#L69-L86) 只等待 `MetricsTimeoutSeconds*1000 + 800ms`；而 [`SshHostAdapter.ExecuteCommandAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshHostAdapter.cs#L186-L209) 先以同样 4 秒作为 TCP/SSH 连接超时（L104-L107、L189），再以 4 秒作为 `CommandTimeout`（L195），且 `Task.Run(() => cmd.Execute(), cancellationToken)`（L197）并不会在 `cts` 取消时中止已经阻塞的 `SshCommand.Execute()`。因此慢链路下还可能出现“接口先返回 `collect_timeout`、后台命令稍后才超时”的假象。

#### 2.3.3 服务层把异常转成空指标，前端又隐藏诊断

1. [`RemoteHostMetricsService.CollectAndStoreAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsService.cs#L89-L139)：
   - L101 `ExecuteCommandAsync` 抛异常；
   - L115-L123 `catch` 将任意异常转为 `Warnings: ["collect_failed"]`、`Metrics: []`、`Partial: true`；
   - L125-L132 因 `Metrics.Count == 0` 使用负缓存 `NegativeCacheSeconds`（默认 30 秒）；
   - L143-L145 `Empty(...)` 同理。
2. [`RemoteHostMetricsController`](../src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostMetricsController.cs#L29-L57) 对单机和批量查询都直接 `Ok(snapshot)`，**永远 200**；`RemoteHostMetricsSnapshot` 契约（[`RemoteHostMetricsContracts.cs`](../src/LinuxWebTool.Contracts/Features/RemoteHost/Contracts/RemoteHostMetricsContracts.cs)）包含 `warnings/partial/stale/disabled`，但没有结构化错误码/原因文本。
3. 前端 [`useRemoteHostMonitor.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteHostMonitor.js#L66-L84) 仅在 HTTP 非 200/抛异常时写 `lastError`；对 200 + `metrics: []` 不设置错误，正常 `applySnapshot`。
4. [`RemoteHostMonitorPanel.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/remote-hosts/RemoteHostMonitorPanel.js#L50-L53)：
   - `snapshot.disabled` 才显示“未启用监控”；
   - `!summary.hasData` 直接显示“暂无远程指标数据，请确认主机在线且为 Linux 系统。”，**不显示 `warnings`、`partial` 或耗时**；
   - `warnings` 仅在 `v-else`（有数据）的底部（L110-L115）才渲染。因此 S8 用户只看到空态，看不到 `collect_failed` / 超时。
5. 解析器 [`RemoteHostMetricsParser.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsParser.cs#L21-L43) 在拿到输出时会按 section 给 `cpu_unavailable` 等 warnings，但本次在 `Parse` 之前就因超时失败，连 `empty_output` 都没有；即使未来超时消除，Android 上 `/proc/net/dev`、`/sys/class/thermal`、`/sys/class/hwmon`、`/etc/os-release` 缺失也会变成 partial + warnings，而当前空数据 UI 仍不展示这些 warnings。

---

## 3. 事实、合理推断与待验证项

### 3.1 已核实事实（代码 + 运行日志）

- [x] S8 运行在 Android 16 / Termux 非特权用户态，`PREFIX` 位于 Termux 私有目录，SELinux 为非特权应用域（`docs/android-transcode-probe.md` 第 2 节）。
- [x] S8 的 SSH 认证、SFTP 传输、Terminal/Exec 可用；2026-12-22 对 Termux `/data/data/com.termux/files/usr/tmp/...` 的 SFTP 上传/下载返回 200（`app-20261222.txt:37478-37600`、`37931-37935`）。
- [x] 2026-12-23 12:14 `GET Files?path=/` 在 SFTP `ListDirectory("/")` 收到 `SftpPermissionDeniedException: Permission denied`（`app-20261223.txt:81555-81568`）。
- [x] `ResilientRemoteFileSystem` 把所有 `SshException` 归为 SFTP 协议污染/超时，触发 10 分钟降级并重试 Exec（[`ResilientRemoteFileSystem.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs#L90-L110)）。
- [x] 降级后的 Exec 列表脚本硬编码 `/bin/sh`、使用 GNU `find -printf`/`stat -c`、stderr 重定向丢弃、只在 stdout 中查找写到 stderr 的 `ERR:NOT_FOUND`、不检查退出码；任何错误都会得到空列表（[`SshExecRemoteFileSystem.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshExecRemoteFileSystem.cs#L46-L86)）。
- [x] 前端默认起始路径是 `/`，且只在 `path` 为空/`~` 时后端使用 `WorkingDirectory`；前端只把 HTTP 非 200 当错误，200 空数组显示“当前目录为空”（`useRemoteFileSession.js` L63-L109；`RemoteHostFilesController.cs` L54-L70；`RemoteHostFilesPanel.js` L143-L163）。
- [x] S8 指标采集 6 次全部出现 `SshOperationTimeoutException ... CommandTimeout: 00:00:04`；异常在 `RemoteHostMetricsService` 被转为 `metrics: []` + `warnings: ["collect_failed"]`，debug 级别记录，接口 200，负缓存 30 秒（`debug-20261223.txt:57954...59076`；`RemoteHostMetricsService.cs` L69-L139；`RemoteHostMetricsController.cs` L29-L57）。
- [x] 指标脚本依赖 `sh -c`、`awk`、`getconf/nproc`、`/proc/*`、全量 `df -Pk`、`/sys/class/thermal`、`/sys/class/hwmon`、`hostname`、`/etc/os-release`、`nvidia-smi`，所有分段错误被 `2>/dev/null || true` 吞掉（`RemoteHostMetricsScript.cs` L6-L39）。
- [x] 前端监控空数据分支不展示 `warnings/partial`/真实失败原因（`RemoteHostMonitorPanel.js` L50-L53、L110-L115）。
- [x] 当前依赖 SSH.NET `2026.0.0`（`Directory.Packages.props:29`、`LinuxWebTool.Infrastructure.csproj:18`）。

### 3.2 合理推断（需第 6 节只读探针确认）

- [ ] S8 上 `/bin/sh` 可能不存在或不能作为 POSIX `sh` 使用（Termux 命令在 `$PREFIX/bin`，Android 提供 `/system/bin/sh`）；这是 Exec 引擎全链路（列目录、读写、tar、base64）的潜在致命点。
- [ ] 即使 `/bin/sh` 存在，Exec 的 `find "/" ... -printf` 也会因为 `/` 对 `untrusted_app` 的读写/目录遍历拒绝而返回空且被吞（与 SFTP `RequestOpenDir("/")` 权限拒绝同源）。
- [ ] S8 上 `find`/`stat`/`awk`/`df` 的具体实现（GNU coreutils/findutils 还是 toybox/BusyBox）与版本决定 `-printf`、`stat -c`、`df -Pk` 是否兼容；`docs/android-transcode-probe.md` 仅确认 `busybox` 缺失，未逐项列出上述工具。
- [ ] 指标 4 秒超时的具体热点很可能是 `df -Pk` 全量挂载扫描（含 Android FUSE/storage）和 thermal/hwmon 循环中的大量命令替换；Android 上外部进程启动较慢也会放大耗时。
- [ ] 即使缩短或拆分脚本，`/proc/net/dev`、`/sys/class/thermal/*`、`/sys/class/hwmon/*` 可能在 SELinux 下不可读，导致网络/温度指标部分缺失。
- [ ] `SshRemoteFileSystem.WorkingDirectory` 在 Termux 上很可能返回 `/data/data/com.termux/files/home`（或 SFTP 服务默认目录），但当前代码路径未使用；需通过 SFTP/Exec 只读探针确认。

### 3.3 明确未验证/不在本次范围

- 未连接 S8 执行任何新探针（遵守不读取 `env/` 凭据的要求）；未重新触发 pfd70 页面请求；未验证修复代码（本任务禁止修改业务源码）。
- 未验证 macOS/BSD、BusyBox、OpenWrt 实机，仅基于工具差异做兼容设计。
- 未验证 Android 上 `df`/`/proc/stat`/`/proc/net/dev` 的分段耗时与权限，列为 P0 前置探针。

---

## 4. 现有基础设施与第三方库复用性评估

### 4.1 现有资产可直接复用的部分

| 资产 | 位置 | 可复用性 | 建议 |
| :--- | :--- | :--- | :--- |
| SSH.NET 2026.0.0 传输层 | `Directory.Packages.props:29`；`SshHostAdapter.cs` | **高**。`SshClient.CreateCommand` 负责执行、`SftpClient` 负责结构化文件、`ShellStream` 负责 PTY；无需更换 SSH 库或引入 native libssh2（不利 AOT/Alpine 静态构建）。 | 保留；补充分层超时、取消与错误分类；不要把 SFTP 权限异常当成传输协议故障。 |
| `ResilientRemoteFileSystem` 双轨框架 | `ResilientRemoteFileSystem.cs` | **高（骨架）**，但错误分类与降级状态管理需修正。 | 保留 SFTP 优先、Exec 兜底；将降级原因、引擎、冷却时间结构化并透传；权限错误不降级；按主机/路径能力缓存。 |
| `SshRemoteFileSystem`（SFTP 引擎） | `SshRemoteFileSystem.cs` | **高**。对 Termux 可访问路径已实测上传/下载成功。 | 保留；增加 `WorkingDirectory`/`realpath` 能力探测、路径权限语义、列表字段容错；对 `/` 权限拒绝直接返回可读错误。 |
| `SshExecRemoteFileSystem` | `SshExecRemoteFileSystem.cs` | **中（思路可复用，实现需重写兼容层）**。当前命令假定 GNU + `/bin/sh`。 | 重写为“能力探测 + POSIX 最小公共子集”实现：shell 解析、`ls -la` 兜底、退出码/stderr 检查、错误上报；修复 `chmod` 参数顺序。 |
| `RemoteHostMetricsService` + `RemoteHostMetricsParser` | `Metrics/` | **高**。缓存、负缓存、单飞、并发限制、解析模型和 `HardwareMetric` 展示模型均可保留。 | 保留服务治理；将固定单体脚本改为“主机能力画像 + 分段兼容脚本”；暴露结构化诊断并修改日志级别与前端空态。 |
| `RemoteHostMetricsScript` | `Metrics/RemoteHostMetricsScript.cs` | **中**。思路（固定只读脚本、section 分隔）可复用，命令集需 Android/POSIX 化。 | 生成按能力选择的脚本；减少 fork；`df` 目标化；分段 warning 标记；避免 GNU 专属参数。 |
| 前端 `remoteMetrics.js` / `hardwareHealth.js` | `wwwroot/app/utils` | **高**。归一化、摘要、告警阈值可复用。 | 增加诊断展示（`diagnostics/warnings`）、区分 disabled/collect_failed/timeout/empty。 |
| 现有测试与门禁 | `tests/frontend/remote-hosts-enhancements.test.mjs`、`tests/LinuxWebTool.UnitTests/RemoteHost*` | **中**。可扩展纯函数与契约测试。 | 新增解析器/命令生成器/错误映射/UI 空态测试夹具。 |

### 4.2 业界主流方案对比（面向异构/无 Agent 远端）

| 方案 | 代表实现/思路 | 优点 | 缺点 | 对本项目适用性 |
| :--- | :--- | :--- | :--- | :--- |
| **SFTP 优先，权限感知的 Exec 降级** | WinSCP/FileZilla/MobaXterm、next-terminal 的 SFTP 文件管理 | 结构化、无 shell 解析、二进制安全；Termux 可访问路径已实测可用 | Android 根目录 `/` 本身不可列；需要明确路径/权限错误，不能静默回退 | **P0 必选（现有双轨直接演进）** |
| **POSIX 最小公共子集 Shell 探针** | Alpine/BusyBox、macOS/BSD、Termux 兼容脚本；`ls -la` 而非 GNU `find -printf`；`command -v` 探测 | 无需安装 Agent；覆盖 Linux/Android/Termux/BusyBox/BSD | `ls`/`stat`/`df` 输出解析需夹具覆盖；文件名特殊字符/时区差异 | **P0 必选（SshExec 与指标脚本统一采用）** |
| **SCP / tar 流式回退** | SCP、`tar | base64` | OpenSSH 9+ 默认弃用 SCP 协议；仍需 shell/base64/tar | 不能解决列表权限与指标问题；保留现有 tar/base64 仅作传输实现并能力探测 | **不作为主列表方案** |
| **静态单文件轻量探测 Agent** | 类似 node_exporter 的极简只读探针二进制（Go/C 静态 ELF/arm64） | 一次连接输出结构化指标；避免 shell 兼容与 fork 风暴；可设内部逐项超时 | 需要推送/安装二进制、处理架构/权限/升级/安全校验；与“无 Agent”产品约定冲突 | **P2 可选增强**：仅作为显式开关的“增强探针”，默认仍无 Agent |
| **监控 Agent（node_exporter 等）** | Prometheus node_exporter、Netdata、gopsutil 采集模型 | 指标完整、成熟、可观测性好 | 需要部署常驻进程与端口/安全面；S8 Android/Termux 部署成本高 | **不引入**；仅借鉴其“逐 collector 超时 + 分段缺失告警”设计 |
| **纯 `procfs`/shell builtin 采集** | 用 `read`/`printf` 内建读取 `/proc`，减少子进程 | 依赖最少、速度快、适合 Android 非特权 | 复杂解析（CPU 多核、磁盘容量）仍需 `awk`/`df` 可选 | **P0 推荐**：作为 Linux/Android 指标脚本主路径，`awk/df` 作为可选增强 |
| **Python/Node 远程助手** | 将现有 Python/Node 脚本推到远端执行 | 开发快 | S8 有 python3 但其他目标不一定有；启动成本高、依赖不可控 | **不采用**为通用方案 |

**决策**：不引入新的 SSH/文件传输/监控依赖；最大化复用 SSH.NET、现有双轨文件引擎、现有指标缓存/解析/前端模型。用“能力画像 + POSIX 公共子集 + 明确错误/降级契约”解决 S8，而不是为 Android 单点打补丁或引入常驻 Agent。

---

## 5. 推荐修复方案

### 5.1 目标架构（在现有模块内演进）

```
RemoteHostFilesController
  └─ RemoteFileSystemSessionPool
       └─ ResilientRemoteFileSystem
            ├─ 启动时/首次操作：HostCapabilityProbe（SDK 模式、WorkingDirectory、shell、工具能力）
            ├─ SFTP 引擎（优先；结构化）
            └─ Exec 引擎（仅协议/子系统不可用时降级；使用 POSIX 兼容命令）
                 └─ 统一错误模型（PermissionDenied / NotFound / NotSupported / Timeout / Transport）+ 诊断信息

RemoteHostMetricsService
  └─ 根据 HostCapabilityProbe / OS 画像选择脚本模板
       └─ 分段带标记采集（cpu/mem/load/uptime/disk/net/temp/os）
            ├─ 成功段输出数据
            ├─ 失败段输出 `@@WARN:<section>:<reason>@@`
            └─ 独立超时与总超时；连接超时/命令超时分离
  └─ Snapshot 携带 warnings/diagnostics（失败原因可读）
```

### 5.2 P0：文件列表修复（最小闭环）

#### A. 路径语义与首次打开路径

1. 前端 [`useRemoteFileSession.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteFileSession.js#L99-L109) 首次打开传 `path: null`（或 `~`），由后端解析为主机默认工作目录；保留用户手动输入 `/` 的能力。
2. 后端 [`RemoteHostFilesController.cs`](../src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostFilesController.cs#L54-L63)：
   - `path` 为空/`~` 时返回引擎 `WorkingDirectory`；
   - 响应中返回实际 `currentPath`（已有）；
   - 对 SFTP 权限拒绝不要用 `/` 回退，明确返回可读错误（例如 HTTP 403/422 + `errorCode: "PATH_PERMISSION_DENIED"` + 当前主机 `workingDirectory`），前端提供“返回主目录”按钮。
3. `SshRemoteFileSystem.WorkingDirectory` 确认使用 SFTP `realpath(".")`/默认目录；`SshExecRemoteFileSystem.WorkingDirectory` 已通过 `pwd` 获取，但在无 `/bin/sh` 场景也不应依赖 `/bin/sh`（`pwd` 由 SSH exec 直接执行即可）。

#### B. 修正 SFTP 降级判定（核心）

[`ResilientRemoteFileSystem.ExecuteWithFallbackAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs#L90-L110)：

- **仅以下情况降级**：`SftpOperationTimeoutException`、SFTP 子系统不可用/通道打开失败、明确的协议流污染、连接断开（必要时先重连）。
- **以下情况不得降级、直接抛出**：
  - `SftpPermissionDeniedException` → `RemoteFilePermissionDeniedException`；
  - `SftpPathNotFoundException` → `DirectoryNotFoundException`；
  - 目录/文件参数错误。
- 降级缓存记录 `Reason`、`DetectedAt`、`Until`、`Engine`，日志用实际原因（不得再写“超时/协议污染”误导）。
- 增加显式 `InvalidateDegradedState(hostId)`（主机编辑/手动重试/成功 SFTP 探针后可恢复），并在主机更新时清缓存。
- 降级后执行同一路径失败时，把 Exec 失败原因与原 SFTP 失败原因合并返回，而不是返回空列表。

#### C. 重写 SSH Exec 列表实现为 POSIX 兼容 + 显式失败

[`SshExecRemoteFileSystem`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshExecRemoteFileSystem.cs)：

1. **Shell 解析**：不硬编码 `/bin/sh`。优先 `sh -c`（SSH 登录 SHELL/PATH 已解析 Termux `/data/data/.../usr/bin`），或按能力探测候选 `sh`、`/system/bin/sh`、`/bin/sh`、`bash`；所有 Exec 方法（读/写/列表/删除/移动/复制/chmod/打包下载）统一使用同一解析器，避免部分功能可用部分不可用。
2. **能力探测（可缓存）**：一次性探测并缓存：
   - `shell` 路径/类型；
   - `find` 是否支持 `-maxdepth` 与 `-printf`（用临时/当前目录最小只读命令探测，失败不缓存永久）；
   - `stat` 是否支持 GNU `-c` 格式，否则使用 `ls -la`；
   - `base64` 是否支持 `-w 0`，`tar`/`gzip` 是否可用；
   - 是否 Android/Termux（`uname -s` 含 Android、`PREFIX` 含 `com.termux`、`SELinux` 等只读信息）。
3. **列表实现分级**：
   - 首选：SFTP 正常工作时根本不用 Exec；
   - Exec 首选：GNU `find -printf`（仅在探测通过时）；
   - Exec 通用兜底：`LC_ALL=C ls -la "$P"`（GNU/BusyBox/Toybox/BSD/macOS 均支持基础 `-l`/`-a`，解析权限首字符、大小、时间、名称）；对 `ls` 输出字段做已知格式适配（GNU 可能 7 列/带 `total` 行、BSD 可能 9 列、带 symlink `->`、带 ACL/`@` 标记）。
   - 不再用 `stat "$P"/*` 作为主兜底；无匹配通配符应正确处理。
4. **错误处理**：
   - 检查 `cmd.ExitStatus` 与 `cmd.Error`；`ERR:NOT_FOUND`/`ERR:NOT_DIR`/权限拒绝必须由统一错误输出解析（建议统一写 stdout 或用 exit code + 固定错误前缀）；
   - 脚本内禁止 `2>/dev/null` 吞掉所有 stderr；允许忽略无关噪声，但必须捕获固定错误标记并返回；
   - 空输出且退出码非 0 → 抛异常（权限不足/工具缺失/未知错误）；空输出且退出码 0 → 用户可读“目录为空或不可访问”需结合 `ls -ld` 探测；
   - 修复 `chmod` 参数顺序为 `chmod "$2" "$1"`（mode path）。
5. **特殊路径/文件名安全**：参数保持单引号转义，避免把路径拼进未转义脚本；对含换行/特殊字符的名称使用 NUL 分隔（若远端 `find -print0`/`ls` 能力支持）或按格式降级并在 UI 标注限制。

#### D. 文件响应契约与前端展示

- 扩展 [`RemoteFileListResponse`](../src/LinuxWebTool.Contracts/Features/RemoteHost/Contracts/RemoteFileContracts.cs)（向后兼容的 JSON 增量字段，并登记 `AppJsonSerializerContext`）：
  - `engine`: `"sftp" | "exec"`
  - `degraded`: `bool`
  - `degradedReason`: `string?`（仅非敏感诊断，如 `sftp_permission_denied` / `sftp_subsystem_missing`）
  - `warnings`: `string[]`
  - `workingDirectory`: `string?`（供前端“返回主目录”）
- 错误响应增加结构化 `errorCode`/`retryable`/`detail`（或扩展 `MessageResponse`，保持 `message` 兼容），例如 `PATH_PERMISSION_DENIED`、`SHELL_NOT_FOUND`、`EXEC_TOOL_UNSUPPORTED`、`SFTP_TIMEOUT`。
- 前端：
  - 初始默认使用服务端 `WorkingDirectory`（或 `~`）；
  - 错误横幅展示 `res.message` 与诊断；`degraded` 时在标题/提示中标识“已降级至命令模式”，但不阻断列表；
  - 只有真正空目录（引擎确认成功、警告为空或明确可忽略）才显示“当前目录为空”；权限/工具错误不得显示为空态；
  - 面板增加“主目录”快捷按钮。

### 5.3 P0：硬件监控修复（最小闭环）

#### A. 指标脚本改造：能力画像 + POSIX 化 + 分段错误标记

1. **分离连接超时与命令超时**：
   - [`SshHostAdapter.ExecuteCommandAsync`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshHostAdapter.cs#L186-L209) 参数拆分为 `connectTimeout` 与 `commandTimeout`（默认连接 10s、命令按调用方给定），并经 `ConnectionInfo.Timeout` 与 `cmd.CommandTimeout` 分别设置；
   - `RemoteHostMetricsService` 默认命令超时提高到 **8–10 秒**（配置可调，如 `RemoteHosts:MetricsTimeoutSeconds=8`），总等待时间 = 连接 + 命令 + 缓冲，避免慢启动主机被 4s 截断；
   - 修复 `Task.Run(() => cmd.Execute(), cts.Token)`：在超时/请求取消时显式 `cmd.CancelAsync()`/断开连接（按 SSH.NET 2026 能力）并在 `finally` 清理，避免后台悬挂。
2. **减少 fork 风暴与外部依赖**：
   - 在同一份脚本内尽量用 shell 内建 `read`/`printf` 读取 `/proc/stat`、`/proc/meminfo`、`/proc/loadavg`、`/proc/uptime`、`/proc/net/dev`，避免为每个文件启动 `cat`/`awk`；
   - `awk` 作为可选能力：一次 `awk` 同时读取多个 `/proc` 文件（如果探测可用），否则用 POSIX shell 循环解析；
   - CPU 核数：优先 `/sys/devices/system/cpu/online` 或 `/proc/cpuinfo` 的 `processor` 行统计，`getconf`/`nproc` 仅作可选；
   - `sleep 0.2` 可保留但确保总预算；提供第二次采样间隔配置；
   - **磁盘**：不要无条件全量 `df -Pk`。优先 `df -Pk "$HOME"` / 目标挂载点；如果必须全量，先 `command -v df`，并尝试通过 `timeout 2s df -Pk`（探测到 `timeout` 时使用，否则跳过或放到独立低优先级阶段）；Android 上可从 `/proc/mounts` 只筛选允许路径；
   - **温度/hwmon**：限制最大条目数（如 8 个 thermal zone、8 个 hwmon），避免 `for` 中为每个文件启动 `basename`/`cat` 多次 subshell；能一次 `cat` 读完的不要多次命令替换；不可读时输出段警告而非静默；
   - **OS**：`. /etc/os-release` 不存在时回退 `uname -sr`/`uname -m`；不要假定 `/etc/os-release` 存在；
   - 各分段禁止把关键失败全吞：成功时输出数据；失败时输出固定标记 `@@WARN:<section>:<reason>@@`（如 `permission_denied`、`tool_missing`、`timeout`、`unreadable`），仍保留 `|| true` 防止整体退出非零但可被解析。
3. **解析器改造**：
   - [`RemoteHostMetricsParser`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsParser.cs#L21-L43) 支持 `@@WARN` 分段并转为 warnings；
   - 兼容 Android/Termux 输出差异：CPU 两次采样差值、`MemAvailable` 缺失时回退 `MemFree+Buffers+Cached`（若存在）、`/proc/net/dev` 缺失时给出 `network_unavailable` 而非整体失败、`df` 行文件名含空格时从右向左解析或替换为 `-P` 标准格式；
   - 空输出且存在错误标记时返回结构化 `errorCode`/`detail`，而非仅 `empty_output`。
4. **能力画像缓存**：按主机缓存 `runtime=android-termux|linux-gnu|linux-busybox|bsd`、可用工具、`/proc`/`/sys` 可读性；TTL（如 10 分钟）与手动刷新；主机更新/重连失败时失效。首次探测用轻量只读脚本（`uname -s`、`$PREFIX`、`command -v`），避免每次采集重复探测。
5. **超时与降级**：若 S8 在单次脚本中仍超过预算，服务层可先做“分段两次调用”（如 core `/proc` 一次、device/disk 一次）或将慢段降级为可选；绝不让整个 snapshot 丢失 CPU/内存/负载这些轻量核心指标。

#### B. 监控契约、日志与前端展示

- 扩展 `RemoteHostMetricsSnapshot`（JSON 增量字段，登记 AOT 序列化）：
  - `errorCode`: `"collect_failed" | "collect_timeout" | "path_permission_denied" | "unsupported_os" | null`
  - `diagnostics`: `string[]`（脱敏、可读原因，如 `metrics_command_timeout:4s`、`df_unavailable`、`proc_net_denied`、`runtime=android-termux`）
  - `engine`: `"ssh-exec"`
  - 保留已有 `warnings/partial/stale/disabled` 兼容。
- 日志：采集异常从 `Debug` 提升为 `Warning`（含 HostId、耗时、错误类型、超时值，不含命令输出中的敏感信息）；成功但 partial 时记录 `Information`；模板/解析失败可观测。
- 负缓存：避免“一次超时立刻 30s 不可见”，可缩短到 5–10s 或允许前端手动刷新强制绕过（增加 `force=true` 查询参数，需权限与限流保护）。
- 前端：
  - [`useRemoteHostMonitor.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteHostMonitor.js#L66-L84) 将 200 响应中的 `errorCode/diagnostics/warnings` 汇总到 `lastError`/诊断状态（与网络错误区分）；
  - [`RemoteHostMonitorPanel.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/remote-hosts/RemoteHostMonitorPanel.js#L50-L53) 在 `!summary.hasData` 时也渲染 `warnings/diagnostics` 与“重试”按钮；文案区分“采集超时”“权限/工具不支持”“主机未启用监控”“确实无指标”；有数据时保留底部 warnings 展示；
  - 卡片摘要可显示简单状态（如“采集超时”）而非无提示空白。

### 5.4 P1/P2 演进（非本次必需，但建议纳入计划）

- **P1**：
  - 主机能力画像持久化/节点间缓存失效、S8 等 Android/Termux 内置模板；
  - 文件 Exec 引擎的隐藏文件、NUL 分隔、symlink/权限/时间格式完整夹具；
  - 远程指标趋势/上一次成功缓存（stale 展示）与更细粒度告警；
  - `Terminal/Exec` 与文件/监控共享 shell 解析结果，减少不一致。
- **P2（可选）**：
  - 对确有深度指标需求且允许安装/推送只读探针的主机，提供显式开关的静态单文件探针（arm64/x86_64 静态 ELF），复用 `HardwareMetric` 契约；默认禁用，不改变“无 Agent”默认路径；
  - 可参考 node_exporter 的“逐 collector 超时、逐 collector 启用/禁用”模型，但无需引入 Prometheus 或常驻服务。

---

## 6. 待验证项与最小只读探针（用于实施前/验收时执行）

以下探针只读、不修改远端，不读取凭据文件；通过既有 `POST /api/RemoteHosts/<S8>/Terminal/Exec` 或终端执行，输出脱敏后记录：

1. **环境与 shell**：
   - `id; echo "SHELL=$SHELL"; echo "PREFIX=$PREFIX"; echo "PATH=$PATH"; uname -sr;`
   - `command -v sh bash find stat awk df ls timeout base64 tar; ls -l /bin/sh /system/bin/sh 2>&1;`
2. **路径权限**：
   - `ls -ld / /data/data/com.termux/files/home /data/data/com.termux/files/usr/tmp 2>&1;`
   - 分步测试 `ls -la /`、`find / -maxdepth 1 -printf ...`、`ls -la /data/data/com.termux/files/home` 的退出码与 stderr。
3. **SFTP 工作目录/权限**：
   - 观察一次 `GET Files?path=`（空）返回的 `currentPath`；或通过 SFTP 客户端探测 `realpath(".")`、对 `/` 与家目录分别 list 的异常类型（确认 `WorkingDirectory` 是否为 Termux home）。
4. **指标分段耗时**（用于定位 4s 热点）：
   - 逐段计时：`time sh -c 'cat /proc/stat; cat /proc/meminfo; cat /proc/loadavg; cat /proc/uptime'`；
   - 单独测 `df -Pk`、`df -Pk "$HOME"`、thermal/hwmon 循环分别耗时与可读性；
   - 检查 `/proc/net/dev`、`/sys/class/thermal/thermal_zone*/`、`/sys/class/hwmon/`、`/etc/os-release` 是否可读/存在。
5. **工具能力**：
   - `find --version 2>&1 | head -1`、`stat --version 2>&1 | head -1`、`awk --version 2>&1 | head -1`、`df --version 2>&1 | head -1`；
   - 明确 `find -printf` 是否可用；`ls -la` 输出样本（含隐藏文件）用于解析夹具。

以上结果将分别写入实施验收记录；在未验证前，不得在文档中断言 S8 上某工具一定缺失或某一行一定阻塞。

---

## 7. 分期实施计划

| 阶段 | 内容 | 交付物 | 风险/依赖 |
| :--- | :--- | :--- | :--- |
| **P0-A（文件可读与错误可见）** | 初始路径改为主机工作目录/`~`；Resilient 错误分类修正；Exec 引擎 shell/工具能力探测与 POSIX `ls` 兜底；检查 exit/stderr；修复 `chmod` 参数顺序；文件响应/错误契约与前端错误/降级提示 | 后端文件引擎改造、契约字段、AOT 序列化登记、前端面板提示、单元测试 | 需确认 S8 家目录与 `/bin/sh` 情况；不得破坏 R7FN 等正常 SFTP 主机行为 |
| **P0-B（监控不再静默空白）** | 指标脚本 POSIX/Android 兼容化与分段 warning；减少 fork、`df` 目标化；连接/命令超时分离与可配置 8s；解析器支持 warnings/诊断；日志升 Warning；前端空态展示诊断/重试；AOT 契约登记 | 指标脚本/解析器/服务/控制器/前端改造与测试 | 需先完成第 6.4 分段耗时探针；注意 Android 权限导致的指标缺失要如实呈现 |
| **P1（体验与稳定性）** | 主机能力画像缓存与刷新；监控 stale/历史缓存；Exec 引擎 NUL/特殊文件名；批量指标诊断汇总；健康状态文案统一 | 能力画像服务、契约扩展、回归测试 | 需保持缓存一致性与并发限制 |
| **P2（可选增强）** | 显式开关的静态只读探针（arm64/x86_64）与设备模板；仅在无 Agent 脚本无法覆盖的深度指标场景使用 | 可选探针插件/服务、安全校验与回滚 | 不改变默认无 Agent 路径，需单独安全评审与分发机制 |

---

## 8. 可测验收标准

### 8.1 单元/契约测试（不依赖 S8）

1. **错误分类**：`SftpPermissionDeniedException` 不触发 `DegradedSftpHosts`，返回 `PATH_PERMISSION_DENIED`；仅超时/子系统缺失触发降级；降级冷却与任意路径语义测试。
2. **Exec 列目录解析**：夹具覆盖 GNU `find -printf`、GNU `ls -la`、BusyBox/Toybox `ls -la`、BSD/macOS `ls -la`、含空格/中文/隐藏文件/符号链接；验证文件名、权限、大小、时间、目录优先排序；`ExitStatus != 0`、stderr 错误、`NOT_FOUND`、权限拒绝不会被解析成空列表。
3. **Shell 解析**：模拟 PATH 无 `/bin/sh`、Termux `$PREFIX/bin/sh`、`/system/bin/sh` 等，验证选择的命令与失败信息。
4. **指标脚本生成与解析**：Android/Termux 缺失 `/etc/os-release`、`/proc/net/dev` 受限、`/sys` 受限、`df` 缺失/超时等夹具，验证 CPU/内存/负载/运行时长仍能返回，缺失段以 warnings/diagnostics 呈现，不返回无诊断空对象。
5. **前端**：`hasData=false` 且 `errorCode/diagnostics` 存在时渲染原因和重试按钮；纯空目录仍显示空态；降级提示与主目录按钮可用；`warnings` 在有无数据时都可见；`node --experimental-vm-modules --test tests/frontend/remote-hosts-enhancements.test.mjs`（及新增测试）通过。
6. **日志与安全**：采集失败为 `Warning` 且不含凭据/完整敏感命令输出；`security-gate` 与 AOT JSON 上下文测试通过。

### 8.2 S8 在线验收（真机，只读优先）

1. 打开 S8 文件面板：首次请求不再落到 `/` 空列表；自动定位到可访问的主目录（如 Termux `/data/data/com.termux/files/home`）并列出真实条目；若请求 `/`，明确显示权限/诊断错误，**绝不显示“当前目录为空”**。
2. 在 Termux 可写临时目录通过文件面板完成：列目录、新建目录、上传、下载、重命名/移动、删除、读取文本；Exec 降级模式下同样成功（可临时构造降级或单测验证）；`chmod` 在 SFTP/Exec 两种引擎下均成功。
3. 监控面板：返回至少 CPU、内存、负载、运行时长与可用磁盘（或明确的分段诊断）；页面显示采样时间、耗时与 warnings；不出现“无提示空白”；`collect_failed/collect_timeout` 在界面可见且可重试。
4. 回归：对正常 Linux 主机（如现有 R7FN）SFTP 文件与指标采集结果与此前一致、无新增错误日志；S8 Terminal/Exec 与 Test 仍正常；浏览器无未捕获 Console Error。
5. 性能/预算：S8 指标单次采集在配置超时内完成（目标 P95 < 3s，超时上限 8–10s）；文件列表在可访问目录 P95 < 1.5s；`/` 权限拒绝快速返回（< 2s）且不进入 10 分钟错误降级。

---

## 9. 回退方案

1. **功能开关（配置级回滚，无需回滚数据库）**：
   - `RemoteHosts:PortableFileEngine`（默认逐步开启；关闭时恢复旧 `SshExecRemoteFileSystem` 路径）；
   - `RemoteHosts:PortableMetricsScript`（关闭时恢复当前 `LinuxReadOnly` 脚本，但建议保留诊断/前端提示修复）；
   - `RemoteHosts:MetricsTimeoutSeconds` 调整为旧值即可立刻降低单次预算；
   - 前端诊断展示为纯增量，回滚前端静态资源即可恢复旧展示。
2. **会话与缓存**：
   - 回退/切换时清理 `DegradedSftpHosts` 静态降级缓存与 `RemoteHostMetricsService` 负缓存（重启 WebHost 或提供 `Invalidate` 调用），避免旧降级状态残留；
   - 无需数据库迁移；如新增快照字段仅为 JSON 增量，旧前端可忽略未知字段（需验证）。
3. **代码回退**：
   - 按提交粒度拆分 P0-A（文件）、P0-B（监控）两次提交，任一出现回归可单独 `git revert` 该提交；
   - 保留旧脚本常量作为测试/回退参照，不删除既有接口与旧行为开关，直到 P1 完成线上验证。
4. **降级保护**：新引擎异常时不让文件/监控请求抛出 500 循环；保留现有超时/并发/负缓存边界，并在新脚本失败后回退到“核心 proc 读取”（轻量）而不是整个空白。

---

## 10. 关键文件索引（供实施定位）

- 远程文件后端：
  - [`RemoteHostFilesController.cs`](../src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostFilesController.cs)
  - [`ResilientRemoteFileSystem.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs)
  - [`SshExecRemoteFileSystem.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshExecRemoteFileSystem.cs)
  - [`SshRemoteFileSystem.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshRemoteFileSystem.cs)
  - [`SshHostAdapter.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshHostAdapter.cs)
  - [`RemoteFileSystemSessionPool.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/RemoteFileSystemSessionPool.cs)
  - [`RemoteFileContracts.cs`](../src/LinuxWebTool.Contracts/Features/RemoteHost/Contracts/RemoteFileContracts.cs)
- 远程监控后端：
  - [`RemoteHostMetricsScript.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsScript.cs)
  - [`RemoteHostMetricsParser.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsParser.cs)
  - [`RemoteHostMetricsService.cs`](../src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsService.cs)
  - [`RemoteHostMetricsController.cs`](../src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostMetricsController.cs)
  - [`RemoteHostMetricsContracts.cs`](../src/LinuxWebTool.Contracts/Features/RemoteHost/Contracts/RemoteHostMetricsContracts.cs)
- 前端：
  - [`useRemoteFileSession.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteFileSession.js)
  - [`RemoteHostFilesPanel.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/remote-hosts/RemoteHostFilesPanel.js)
  - [`useRemoteHostMonitor.js`](../src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteHostMonitor.js)
  - [`RemoteHostMonitorPanel.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/remote-hosts/RemoteHostMonitorPanel.js)
  - [`remoteMetrics.js`](../src/LinuxWebTool.WebHost/wwwroot/app/utils/remoteMetrics.js)
- 运行证据与背景：
  - [`docs/android-transcode-probe.md`](android-transcode-probe.md)（S8/ThothDock Termux 实测环境）
  - pfd70 `/app/data/logs/app-20261222.txt`（SFTP 上传/下载成功）、`app-20261223.txt`（SFTP 权限拒绝 warning 与 Files 200）、`debug-20261223.txt`（指标 4 秒 CommandTimeout）
  - pfd70 `/app/data/linuxweb.db` 的 `remote_host` 表（仅元数据）
