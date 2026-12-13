# 生产部署流水线：镜像源与远程脚本传递的实战复盘

> 本文沉淀把 `plugins/cloudcli` 与 `plugins/agents-hub` 部署到生产 `linuxwebtool`（5270）时**只有真实流水线才暴露**的两个阻塞。
> 两者都不在业务代码里：一个在 Dockerfile 的软件源，一个在 PowerShell 与 `ssh.exe` 的参数边界。
> 规范层背景见 [11. 运行时自准备与外部服务集成](../plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md)。

---

## 一、起始判断与真实环境的偏差

部署前对「一条命令应该几十秒完成」的预期，与实际相差两个数量级。

| 预期 | 实测 | 后果 |
| :--- | :--- | :--- |
| `-Mode Official -Source Direct` 约 45 秒完成 | 第一次运行 29 分钟无任何 `apk` 进展 | 判定为「卡死」，误判为代码问题 |
| Alpine 源换国内镜像就能加速 | USTC 源从部署宿主 `HTTP 403`，限速约 15KB/s | 换源是必要条件，但不是充分条件 |
| 构建产物就绪后 cutover 是脚本内部细节 | cutover 前的 mount 准备脚本直接 `exit 2` | 镜像已构建成功，却无容器切换 |

**教训**：「部署慢」和「部署失败」是两个不同故障。必须先确认构建阶段是否在推进（`/proc/<pid>/io` 的 `rchar` 增量），再判断是否失败。

---

## 二、`apk add` 的限速：与镜像源无关的那一半

### 现象

构建停在 `RUN sed -i ... && apk update && apk add --no-cache ...`，日志长时间只显示前几个包：

```
#12 282.1 ( 2/20) Installing binutils (2.45.1-r1)
#12 468.2 (11/20) Installing gcc (15.2.0-r5)
```

### 排查路径

**第一步：确认是否真卡住**

不要看日志（被缓冲），看进程 IO：

```bash
pid=$(pgrep -f "apk add --no-cache build-base" | head -1)
a=$(grep rchar /proc/$pid/io | awk '{print $2}'); sleep 15
b=$(grep rchar /proc/$pid/io | awk '{print $2}')
echo "rate=$(( (b-a)/15 ))B/s"
```

有增量 = 在下载；增量为 0 = 真卡住。

**第二步：区分「源慢」和「客户端慢」**

同 URL 用 `curl` 与用 `apk` 分别测：

```bash
# curl: 同一台宿主、同一个包
curl -so /dev/null -w '%{speed_download}B/s\n' \
  https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.24/community/x86_64/go-1.26.12-r0.apk
# → 28215163B/s（28MB/s）

# apk: 构建内实际速率（由上一步 /proc/io 计算）
# → 61312B/s（60KB/s）
```

差距 400 倍。结论：**apk-tools 3.0.9 对大包的下载本身有单流限制**，与镜像源带宽无关。

**第三步：比较镜像源，选余量最大的**

| 镜像源 | curl 速率（go 包 55MB） |
| :--- | :--- |
| `dl-cdn.alpinelinux.org` | 24 KB/s |
| `mirrors.ustc.edu.cn` | 403（且 15 KB/s） |
| `mirrors.aliyun.com` | 7.3 MB/s |
| `mirrors.tuna.tsinghua.edu.cn` | 28 MB/s |
| `mirror.nju.edu.cn` | 26 MB/s |

换源把 apk 的实际速率从 15KB/s 拉到 60–360KB/s（apk 自身瓶颈仍存在，但基数变了）。

### 修复

`Dockerfile.dev` 两个阶段都改源，并在注释里写明「apk 自身限速」这一事实，避免后来者误以为换源能解决一切：

```dockerfile
# 中科大源在部分网络下返回 403；apk 自身对大包限速约 60KB/s，清华源实测下载余量最大。
RUN sed -i 's#dl-cdn.alpinelinux.org#mirrors.tuna.tsinghua.edu.cn#g' /etc/apk/repositories && \
    apk update && apk add --no-cache ...
```

> 注意 `sed` 分隔符：原写法用 `/`，替换串里含 `/` 时必须换分隔符（`s#…#…#g`），否则静默改错。

---

## 三、`dotnet` 基础镜像：无法加速的硬约束

`mcr.microsoft.com/dotnet/sdk:10.0-alpine` 有一层 197MB 的 blob，实测限速约 110KB/s，耗时 30 分钟。

尝试过并**失败**的手段：

| 手段 | 结果 |
| :--- | :--- |
| 国内 Docker 镜像加速器（daocloud / 1panel / rat.dev） | 全部 401/403，不代理 MCR |
| 并行 range 请求（4 路各 115KB/s） | 合计 460KB/s，有效但需要手工注入 docker 层缓存，风险高于收益 |
| 分开 `docker pull` 与 build 并行 | 争同一层，两者都变慢 |

**结论**：MCR 基础镜像拉取是环境硬约束。首次构建必须等；后续构建命中层缓存后只需 40–50 秒。

---

## 四、远程脚本传递：`ssh.exe` 的引号层

### 现象

镜像构建成功，cutover 第一步就失败：

```
Usage: sh start [container ...]
SSH command failed with exit code 2: sh -s -- prepare /lwt /var/docker /var/lib/incus <<'LWT_CONTAINER_STARTUP'
```

`start-existing-containers.sh` 的调度分支是：

```sh
case "${1:-}" in
    prepare) shift; prepare_mounts "$@" ;;
    start) ... ;;
    *) echo "Usage: $0 start [container ...]" >&2; exit 2 ;;
esac
```

打印 `Usage` 说明 `${1:-}` 是空的 —— 参数在传输中丢了。

### 逐步排除

**排除 1：脚本本身有问题？**

远端直接管道传入，参数正常：

```bash
$ cat start-existing-containers.sh | ssh host 'sh -s -- prepare /lwt'
arg1=[prepare] arg2=[/lwt] argc=3
```

**排除 2：PowerShell 字符串插值破坏？**

```powershell
$x = "case `"${1:-}`" in"     # → case "" in     ← 被插值成空
```

确实会破坏。但检查实际组装结果：

```powershell
$cmd = "sh -s -- $arguments <<'LWT_CONTAINER_STARTUP'`n$startupScript`nLWT..."
$cmd -split "`n" | Where-Object { $_ -match 'case ' }
# → case "${1:-}" in        ← 居然完好
```

因为 `$startupScript` 是**变量插值的结果**，插值进去的内容不会再被二次解析。所以字符串组装是安全的。

**排除 3：那就是 `ssh.exe` 的参数传递。**

Windows 的 `ssh.exe` 把自己的命令参数交给 C 运行时重新解析。含引号、`$`、heredoc 的多行字符串在这一层被改写。用一个最小的挂死/变形测试即可确认。

### 修复

不再让脚本经过命令字符串，改为**传文件**：

```powershell
function Invoke-RemoteScriptText([string]$scriptText, [string[]]$arguments = @()) {
    $normalized = $scriptText.Replace("`r`n", "`n")
    $tempLocal  = [System.IO.Path]::GetTempFileName()
    $remotePath = "/tmp/lwt-script-$([System.IO.Path]::GetFileNameWithoutExtension($tempLocal)).sh"
    try {
        [System.IO.File]::WriteAllText($tempLocal, $normalized, [System.Text.UTF8Encoding]::new($false))
        & scp @scpArgs                       # 传文件，绕开引号层
        $argLine = if ($arguments.Count -gt 0) { " $($arguments -join ' ')" } else { "" }
        return (Invoke-RemoteSsh "sh $remotePath$argLine")   # 单行命令，无嵌套
    } finally {
        Remove-Item $tempLocal -Force -ErrorAction SilentlyContinue
        try { Invoke-RemoteSsh "rm -f $remotePath" | Out-Null } catch { }
    }
}
```

同一路径还有三处脚本需要迁移：Incus 主机预置（`@'...'@`）、插件热重载（`@"..."@`）、Git 拉取同步（`@"..."@`）。

> 双引号 here-string 里的 PowerShell 插值是**预期的**（要注入 `$containerName`、`$devPort`）。插值发生在本地，插值后的文本原样传到远端 —— 行为正确，不要误改成单引号。

### 另一种方案及其失败原因

先尝试过「通过 stdin 传脚本」（`ssh host "sh -s -- args"` + 重定向 stdin）。Git Bash 下可行，但在 .NET `ProcessStartInfo` 路径下连 `echo HELLO` 都挂起 —— 顺序 `ReadToEnd(stdout)` 再 `ReadToEnd(stderr)` 会在管道缓冲区满时互锁。改为文件传递后不再有此问题。

### 后续修正：scp 也会被远端 Shell 的 OSC 133 打断

文件传递后来仍然失败过一次，报错是：

```
scp: Received message too long 459092275
scp: Ensure the remote shell produces no output for non-interactive sessions.
```

远端 root 的 `~/.bashrc` 装了 OSC 133 Shell Integration：

```bash
__osc133_preexec() { printf "\033]133;C\007"; }
trap '__osc133_preexec' DEBUG
PROMPT_COMMAND="__osc133_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
```

`trap ... DEBUG` 在每个命令前触发，非交互会话也不例外，于是 scp 的第一行协议响应被 `\e]133;C\a` 污染，客户端按协议长度字段解析后直接中止。`-o LogLevel=ERROR` 与 `Clean-SshOutput` 都救不了：污染发生在 scp 自己的协议层，早于任何输出清洗。

修法回到 stdin，但用 `Start-Process` 的**文件重定向**而非管道：

```powershell
$proc = Start-Process -FilePath "ssh" -ArgumentList $streamArgs `
    -RedirectStandardInput $tempLocal `
    -RedirectStandardOutput $tempOut `
    -RedirectStandardError  $tempErr `
    -NoNewWindow -Wait -PassThru
```

关键差别在 `-RedirectStandardOutput/-Error` 指向**临时文件**而不是 `ProcessStartInfo` 的管道流。`-Wait` 由子进程退出驱动，不再有「先读完 stdout 再读 stderr」的顺序依赖，因此不会互锁。这条路径与 `Direct` / `GitArchive` 同步早就用的 `Start-Process ... -RedirectStandardInput $bundle` 完全一致。

命令行本身退化为固定文本 `sh -s -- <args>`，参数仍以位置参数传给脚本，脚本内容不进命令行。

> 结论：**不要用 scp 传远程脚本**。同一台机器的 `~/.bashrc` 可能随时被 Shell 集成工具改写，而 scp 对任何一行杂散输出零容忍。ssh + stdin 文件重定向对这类污染免疫。

---

## 五、可复用的检查顺序

**部署卡住时**：

1. 看进程 IO 增量（`/proc/<pid>/io` 的 `rchar`），区分「慢」与「死」。
2. 同 URL 用 curl 与用实际工具分别测速，定位是网络还是客户端。
3. 换源后重新测实际工具速率，不要只看 curl 结果。

**远程脚本变形时**：

1. 先在远端直接执行同一脚本，确认脚本本身正确。
2. 检查本地组装的命令字符串，确认插值没有破坏内容。
3. 换用一个最小命令（`echo HELLO`）走同一条传递路径，确认传递层是否可靠。
4. 修法优先选「消除参数」而不是「转义参数」：传文件 > 传字符串。
5. 若传文件用的是 scp，先确认远端 `~/.bashrc`/`~/.profile` 没有输出任何内容（`trap ... DEBUG`、`PROMPT_COMMAND`、`echo` 都算）。有则改用 ssh + stdin 文件重定向。

**跨平台命令传递**：

- 任何含引号、`$`、换行、heredoc 的内容，都不要塞进 `ssh.exe` 的命令参数。
- 用 stdin 文件重定向 + `sh -s --`，或 base64 编码后解码执行。**不要用 scp**：它把远端 Shell 的任何一行输出都当成协议数据。

---

## 六、本次修复清单

| 编号 | 修复 | 验证 |
| :--- | :--- | :--- |
| 1 | `Dockerfile.dev` 两阶段改清华源 | `apk` 速率从 15KB/s 提升到 60–360KB/s |
| 2 | 新增 `Invoke-RemoteScriptText` / `Invoke-RemoteScript` | 远端 `prepare` 928ms、`start` 1955ms，均 exit 0 |
| 3 | mount 准备、Incus 预置、插件重载、Git 同步四处迁移 | 部署流水线走通 |
| 4 | 生产 cutover | `linuxwebtool:official` healthy，两插件注册成功 |
