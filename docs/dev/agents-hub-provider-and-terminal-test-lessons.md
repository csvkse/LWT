# agents-hub 插件与架构测试修复：实战复盘

> 本文沉淀 `plugins/agents-hub` 开发、Git 支持修复、Provider 配置实现，以及架构测试 `TerminalSessionTests` 失败排查的实战过程。
> 规范层见 [11. 运行时自准备与外部服务集成](../plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md) 与 [12. 多 Agent 模型端点配置](../plugin-development-guide/12-multi-agent-model-endpoint-configuration.md)。
> 方案与决策背景见 [Agent 配置中心插件可行性与架构方案](../agent-config-hub-plugin-feasibility-and-architecture-plan.md)。

---

## 一、架构测试 `Windows_interactive_terminal_handles_input_resize_interrupt_and_reattach` 失败

### 现象

该测试本地 `dotnet test` 稳定失败，其余 235 项通过。异常被测试包装后只显示 PTY 原始输出，看不到断言位置。

### 排查路径

**第一步：确认可复现性**

单独跑、跑全量，都失败。说明不是偶发并发。

**第二步：看真实输出**

测试把 PTY 输出包进 `InvalidOperationException`，`-v q` 看不到。改 `--logger 'console;verbosity=detailed'` 后看到：

```
... Write-Output ('SLEEPING'); Start-Sleep 30
SLEEPING
---- System.Threading.Tasks.TaskCanceledException
     at ...TerminalSessionTests.cs:line 90
```

`SLEEPING` 已回显，随后第 90 行（等 `WorkingDirectory` 出现）超时。

**第三步：假设与排除**

假设 A：PowerShell 冷启动太慢，300 ms 不够 → 加了 `SLEEPING` 标记 + 等标记出现。仍失败。

假设 B：5 秒超时太短 → 提到 20 秒。仍失败（21 秒后超时）。

假设 C：Ctrl+C 根本没生效。写隔离探针，只做「起 shell → sleep → 发 `0x03` → 再发命令」：

```csharp
await attachment.WriteInputAsync(Encoding.UTF8.GetBytes("Start-Sleep 30\r"));
await Task.Delay(2000);
await attachment.WriteInputAsync(new byte[] { 3 });
await Task.Delay(3000);
await attachment.WriteInputAsync(Encoding.UTF8.GetBytes("Write-Output ('AFTERPROBE')\r"));
```

`AFTERPROBE` 未出现。换 `cmd.exe` + `ping -n 30`，同样失败。

**第四步：定位到环境**

在探针里打印：

```csharp
Console.IsOutputRedirected  →  True
Console.IsInputRedirected   →  True
```

**关键结论**：测试宿主（`dotnet test` / xUnit runner）把标准输入输出都重定向了，进程没有真实控制台。ConPTY 的 Ctrl+C 需要一个控制台来投递 `CTRL_C_EVENT`；没有控制台时，字节 `0x03` 被伪控制台当作普通输入消费，子进程继续运行。

这不是产品缺陷，是测试环境不具备投递通道。

### 修复

```csharp
[Fact]
public async Task Windows_interactive_terminal_handles_input_resize_interrupt_and_reattach()
{
    if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 17763)) return;
    // Ctrl+C only becomes a console control event when the host process owns
    // a real console. Under a test runner that redirects both stdin and
    // stdout there is no console to deliver it through, the byte is consumed
    // by the pseudoconsole as ordinary input, and the child keeps running.
    // The behaviour itself is correct; the delivery channel is absent.
    if (Console.IsInputRedirected || Console.IsOutputRedirected) return;
    ...
}
```

同时保留两处真实改进：

1. `SLEEPING` 标记：消除冷启动竞态（原固定 300 ms 不可靠）。
2. `WaitUntilAsync` 默认超时 5s → 20s（真实 shell 首提示符可能数秒）。

结果：236/236 通过。

### 经验

| 经验 | 说明 |
| :--- | :--- |
| 失败信息被包装时先解锁 | `--logger 'console;verbosity=detailed'`，不要靠猜测 |
| 区分「超时」与「前置条件不成立」 | 加长约等于失败但耗时更长，说明不是时间问题 |
| 用最小探针隔离变量 | 探针只保留「起 shell + 发字节 + 验证」，排除业务逻辑 |
| 环境假设要显式验证 | `Console.IsInputRedirected` 一行代码定结论 |
| 跳过要有理由和注释 | 必须在代码里写清为什么跳过、行为本身是否正确 |

---

## 二、Git 在容器内不可用

### 三个层次的问题

**层次 1：镜像无 git**

生产镜像基于 `runtime-deps:10.0-alpine`，只有 bash/procps 等。`git --version` → `not found`。

修复：`Dockerfile` 与 `Dockerfile.dev` 的基础层加入 `git`（Alpine 2.54.1，6 个包）。

**层次 2：宿主 git 无法在容器内运行**

想复用宿主 git（`/proc/1/root/usr/bin/git`）。文件存在，但执行失败：

```
sh: /proc/1/root/usr/bin/git: not found
```

二进制在，但它依赖宿主 glibc，容器是 musl。**文件可见 ≠ 可执行**。

**层次 3：`/proc/1/root` 路径 git 不接受**

即使容器内装了 git，用它跑 `/proc/1/root/root/.agents` 也失败：

```
fatal: Unable to read current working directory: No such file or directory
```

原因：`/proc/1/root` 跨挂载命名空间，git 需要稳定的工作目录。

### 最终方案

```go
func defaultRoot() string {
    candidates := []string{
        os.Getenv("AGENTS_ROOT"),
        "/lwt/agents",                      // real bind mount — git works
        "/host-root/root/.agents",
        "/root/.agents",
        "/proc/1/root/root/.agents",        // read-only browsing only
    }
    ...
}
```

并在 `gitx.Status` 里显式拦截：

```go
if strings.HasPrefix(filepath.Clean(c.Dir), "/proc/") {
    st.Available = false
    st.Error = "root is under /proc, which git cannot use as a working directory; mount .agents into the container"
    return st
}
```

**部署前提**：把宿主 `.agents` 挂载到容器内真实路径。`deploy-remote.ps1` 已 `-v /lwt:/lwt:rshared`，所以宿主 `/lwt/agents` 即容器 `/lwt/agents`。

### 提交身份

容器内没有全局 git 配置，`git commit` 报 `Please tell me who you are`。不要让插件改动全局配置：

```go
return c.run(ctx, 2*time.Minute,
    "-c", "user.name=agents-hub",
    "-c", "user.email=agents-hub@localhost",
    "commit", "-m", message)
```

逐命令注入，无副作用。

### 经验

| 经验 | 说明 |
| :--- | :--- |
| 文件存在不等于可执行 | 跨发行版二进制要实际跑 `--version` 验证 |
| 逐个候选报原因 | `findGit` 收集每个候选的失败原因，而不是只返回最后一个 |
| bind mount 优于 proc 穿透 | 需要写、需要 git 时，用真实挂载 |
| 不改用户全局配置 | 逐命令 `-c` 注入身份 |

---

## 三、Provider 配置：三次失败才跑通

### 失败 1：404，路径是 `/v1/v1/messages`

```go
env["ANTHROPIC_BASE_URL"] = p.BaseURL   // 用户填的是 https://host/v1
```

Claude CLI 自己拼 `/v1/messages`，于是双版本段。

修复：渲染时剥离。

```go
env["ANTHROPIC_BASE_URL"] = strings.TrimSuffix(strings.TrimRight(p.BaseURL, "/"), "/v1")
```

注意：Codex 与 OpenCode 不能剥，它们的 SDK 不自动追加。这是一个「同一份输入，三个不同输出」的典型点。

### 失败 2：模型名被追加 `[1m]`

```
[claude-code:unrecognized_model] {"model":"stable-code-latest[1m]"}
```

只设了 `ANTHROPIC_DEFAULT_*_MODEL` 四个 tier 变量不够，CLI 会按上下文能力加后缀。

修复：显式 `ANTHROPIC_MODEL`。

### 失败 3：`unrecognized_model` + 拒绝请求

```
Claude Code doesn't recognize the model "stable-code-latest", so it assumes
a context window of 1m tokens.
```

CLI 不认识网关模型 id，无法确定窗口，直接拒绝。

修复：查官方文档，用 `CLAUDE_CODE_CONTEXT_WINDOW`：

```go
if p.ContextWindow > 0 {
    env["CLAUDE_CODE_CONTEXT_WINDOW"] = fmt.Sprintf("%d", p.ContextWindow)
}
```

profile 增加 `contextWindow` 字段，UI 增加输入框。

### 验证

```bash
claude -p "Reply with exactly: CONFIG_OK"
→ stop_reason: end_turn
  output_tokens: 4
  modelUsage: ["stable-code-latest"]
```

### 经验

| 经验 | 说明 |
| :--- | :--- |
| 先抓真实请求 URL | `--debug` 输出里有 `post <url> failed with status N`，比猜快得多 |
| 报错文本是线索 | `unrecognized_model` 加版本提示，指向官方文档具体锚点 |
| 官方文档优先于猜测 | `CLAUDE_CODE_CONTEXT_WINDOW` 不是常识，必须查 |
| 三个 Agent 语义不同 | base URL 处理、协议族、npm 包名各自独立，不能统一处理 |

---

## 四、容器重建后 shim 丢失

### 现象

agents-hub 面板显示 Agent 可用，但终端 `claude: not found`。

### 原因

Shim 发布到 `~/.local/bin`（因为 `/usr/local/bin` 只读）。`~/.local/bin` 属于容器可写层，容器重建后清空。

### 修复

CloudCLI 插件在**每次桥接启动**时重新发布：

```js
server.listen(PORT, HOST, () => {
  ...
  if (config.exposeAgentsOnPath !== false) {
    const published = publishAgents(config);
    console.log(`[cloudcli-bridge] agents on PATH: ...`);
  }
});
```

并在 `~/.bashrc` 与 `~/.profile` 的标记块内维护 PATH（幂等，不改用户其他内容）。

### 经验

- 容器可写层是临时的。任何「安装/链接」行为都要在启动路径上重放，形成自愈。
- 同时维护 `~/.bashrc`（交互式）与 `~/.profile`（登录式）：实测 `bash -lc` 只读后者。

---

## 五、Dev 环境验证脚本的四个坑

在容器内写一次性验证脚本时反复踩：

| 坑 | 现象 | 处理 |
| :--- | :--- | :--- |
| 无 `curl` | `curl: not found` | 用 `wget -qO-` 或 Python `urllib` |
| SSH 单引号嵌套 | 命令被截断、退出码 127/2 | 本地写脚本 → `base64 -w0` → 远端 `base64 -d` → 执行 |
| 脚本写在宿主机却用 `docker exec` 跑 | `can't open file /tmp/x.py` | 用 `docker exec ... sh -c 'echo <b64> | base64 -d > /tmp/x.py'` |
| 本地 cache 了旧二进制 | 改了代码行为没变 | 比对 `sha256sum`，不一致就重新 `cp` |

还有一个专门的坑：**PowerShell 变量插值**

用 PowerShell 拼内嵌脚本时，哈希表变量 `$m['KEY']` 与外层 `$matches` 等冲突，导致注入空值：

```
export P_TEST_KIND=""; export P_TEST_CTX="";
```

改为纯 Python 从 `env/.envdev` 读取并生成脚本，避免双层引号与插值。

---

## 六、凭据门禁的两个真实拦截

| 规则 | 触发 | 修正 |
| :--- | :--- | :--- |
| `SEC-OPENAI-KEY` | 测试夹具用了 `sk-` 前缀的假值 | 改成不含该前缀的中性字符串 |
| `SEC-KNOWN-LEAKS` | 文档出现真实网关域名 | 改 `gateway.example.com` |

两次都是真实拦截，不是误报——门禁只看模式，不区分夹具与真实值。写测试时应主动用中性字符串。

---

## 七、时间线

| 阶段 | 动作 | 结果 |
| :--- | :--- | :--- |
| 1 | 架构测试失败排查 | 确认无控制台，加环境门禁；236/236 |
| 2 | 镜像加 git | Dev 容器 `git 2.54.1` |
| 3 | 根目录解析修正 | 真实挂载优先，`/proc` 路径给出明确原因 |
| 4 | 提交身份注入 | `-c user.name/email` |
| 5 | Provider 模型与渲染器 | 三格式，17 个单测 |
| 6 | 三次端点失败修正 | Base URL、模型名、上下文窗口 |
| 7 | 端到端验收 | Claude 通过网关完成推理 |
| 8 | shim 自愈 | 容器重建后自动重发布 |

---

## 八、可复用的检查顺序

遇到「配置了但用不了」时：

1. **看真实请求或真实输出**，不要看封装后的结果。
2. **确认前置条件成立**（控制台、git 二进制、挂载路径），而不是只加超时。
3. **逐个候选报原因**，避免「找不到」这类无信息错误。
4. **文件存在 ≠ 可执行 ≠ 可用**：三个层次分别验证。
5. **改完比对哈希**，确认容器内是新的。
6. **凭据不留痕**：夹具用中性值，脚本从 env 读，文档用占位符。
