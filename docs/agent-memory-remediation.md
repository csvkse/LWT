# 多 Agent 内存根治方案与基础设施复用选型

日期：2026-12-22
范围：延续 [`docs/agent-memory-analysis.md`](agent-memory-analysis.md)，只做方案设计与复用边界说明；不修改运行配置/业务代码、不读取凭据、不提交、不部署、不停止进程。
结论口径：**已证实** = 仓库源码或已获取官方规范可直接证明；**推断/待验证** = 需要现场 PPID/审计/版本实测确认，不能当作既成事实。

---

## 1. 结论摘要

[前次复采](agent-memory-analysis.md) 发现 10 条完整 Playwright 链，其中 5 条来自 Paseo 下的 agy acp。已确认会话复制，尚无证据认定泄漏或孤儿堆积。以下按三个方向排查。

1. **默认放大**：浏览器 MCP 预设默认是 `stdio + npx -y @playwright/mcp@latest`，加载该 stdio 绑定的会话通常各自拉起一套 `npm exec → sh → node`；agents-hub 把同一绑定同步到 8 类 Agent 配置及 Paseo/Orca/CloudCLI 镜像，UI 的“添加内置浏览器 MCP”还会把两个浏览器预设绑定到全部已安装 Agent。
2. **会话驻留**：Paseo、remote-browser、各 Agent CLI 都有会话/浏览器常驻；Paseo 现有配置仅透传 `idleRuntimeCleanup` / `resumeOnStartup` 开关，实际回收行为在外部 Paseo 0.21.3 内，仓库不能单独证明；remote-browser 是**单 Sidecar、单 Chrome Profile、单全局控制锁**，默认 30 分钟空闲停止、2 GiB 内存上限。
3. **异常残留**：agents-hub 的 `probeStdio` 只杀直接子进程、没有进程组/PDEATHSIG，`npx` 包装层退出或探测超时后内层 Node 可能成为孤儿；Paseo 桥接 `stop()` 同样只杀直接子进程。

根治优先级：**先消除按会话复制 + 包装层放大，再约束驻留，最后补异常树回收与可观测性**。基础设施优先复用：agents-hub 已有 MCP HTTP/SSE 探测与配置渲染、remote-browser 已有 CDP 代理/空闲停止/容器内存限制、`plugins/_runtime/lib/jobs.js` 已有 POSIX 进程组强杀模式、LWT 已有 `PluginCgroupManager` 与 `/proc/meminfo`/Top 进程监控。

---

## 2. 证据与影响面（按责任边界）

### 2.1 agents-hub：MCP 目录、分发、探测

| 项 | 证据 | 结论 |
|---|---|---|
| 预设为 stdio + npx | `plugins/agents-hub/internal/mcp/mcp.go:230-248`：`lwt-browser-playwright` 与 `lwt-browser-devtools` 均为 `Transport: stdio`，命令 `npx`，参数含 `@playwright/mcp@latest` / `chrome-devtools-mcp@latest` | **已证实**：每会话独立拉起，且经过 npm 包装层；`--cdp-endpoint` 只连已有 Chrome，不减少进程数 |
| 分发面 | `plugins/agents-hub/internal/mcp/mcp.go:166-226`：8 个文件目标及 agy 的 Paseo/Orca 镜像；`mcp.go:841-887`：Sync 写入所有已安装且绑定目标；`hub/mcp.go:600-659`：文件目标与插件目标同步 | **已证实**：绑定关系会被复制到多个 Agent 读取路径；每个会话按各自配置启动，不是全机共享一份 |
| 一键添加放大 | `plugins/agents-hub/ui/index.html:4687-4702`：遍历全部 presets，并对全部已安装 Agent 调用 `mcpSetBinding(..., true)` | **已证实**：操作一次即可把两个浏览器 MCP 同时绑定给全部 Agent |
| HTTP 能力已存在 | `plugins/agents-hub/internal/mcp/mcp.go:90-92,128-145` 支持 `stdio/http/sse`；`probe.go:477-492,555-677` 支持 Streamable HTTP + 旧 SSE 回退，且会 `DELETE` 会话；`mcp.go:1048-1085,1130-1148,1164-1242` 为各 Agent 渲染 HTTP/URL | **已证实**：无需新建 MCP 协议栈；可直接把浏览器 MCP 改为回环 HTTP 服务并复用现有目录/探测/同步链路 |
| 探测放大 | `hub/mcp.go:237-273` 单服务器探测；`:277-355` 全量探测并发上限 4，每个都走 `ProbeServer`；`probe.go:928-1006` stdio 探测启动子进程 | **已证实**：每次探测可能启动一套 `npx` 链；无单飞/冷却/TTL 的源码证据（是否有外部定时触发需现场审计） |
| 探针残留风险 | `probe.go:942` 使用 `exec.Command` 而非 `CommandContext`；`:992-1006` 先关 stdin，最多等 `stdioProbeCloseWait`（2s 常量），超时只 `cmd.Process.Kill()`；未设置 `Setpgid` 或进程组杀 | **已证实代码行为**；**推断**：当 `npx` 先退出或超时，内层 `sh/node` 可能成为 PPID=1 的孤儿，需 PPID 与审计日志验证 |
| 插件资源上限 | `plugins/agents-hub/plugin.json:149-158`：256 MiB / 60 pids | **已证实**；若把共享 MCP 子进程挂在 agents-hub 下，256 MiB 可能不足，需先测量 |

**责任边界**：agents-hub 应负责 MCP 目录、绑定策略、配置同步、探测生命周期与 HTTP 预设；**不应**替第三方 Agent CLI 管理所有会话进程，也不能靠改 agents-hub 保证外部 CLI 内部回收。
**影响面**：改预设/绑定/同步只影响 agents-hub 目录和后续同步写出的配置；已在运行的 Agent 会话是否重启读取配置由各 Agent 自身决定，需灰度验证。

### 2.2 Paseo：Daemon、会话与 MCP 注入

| 项 | 证据 | 结论 |
|---|---|---|
| 默认开关 | `plugins/paseo/lib/config.js:41-74`：`enableMcp: true`、`idleRuntimeCleanup: true`、`resumeOnStartup: true`、`enableBrowserTools: true`、`paseoVersion: '0.21.3'` | **已证实**仓库默认值；不代表上游实际回收效果 |
| 配置透传 | `config.js:156-189` 把 `idleRuntimeCleanup` / `resumeOnStartup` / `catalogRefreshTimeoutMs` 写入 `$PASEO_HOME/config.json` 的 `agents`；`daemon.mcp.enabled/injectIntoAgents` 与 `browserTools.enabled` 也由桥接写入 | **已证实**注入路径；上游 0.21.3 的 idle 判定、保留时长、是否回收 ACP/CLI/MCP 子进程 **待验证** |
| MCP Server 开关未落地 | `config.js:58`、`bridge.js:78-84`、`plugin.json:205` 暴露 `enableMcpServer`；但 `config.js:156-189` 未生成 `daemon.mcpServer`，且 `config.js:244-247` 主动删除该字段（注释称 0.21.x 严格 Zod schema 拒绝） | **已证实代码事实**：不要依赖当前 Paseo `/mcp` 端点作为共享 HTTP MCP 网关，除非先解决版本兼容并验证 |
| Daemon 启动/停止 | `plugins/paseo/lib/paseo.js:299-305` `spawn(node, [entry,'daemon','run'])`，未设 `detached`；`:346-367` 仅 `child.kill(SIGTERM/SIGKILL)` 直接子进程 | **已证实**：桥接层没有进程组回收；Paseo 内部管理其子会话，若 Daemon 异常退出可能留下子孙进程（**待 PPID 验证**） |
| 资源上限 | `plugins/paseo/plugin.json:161-170`：1536 MiB / 400 pids | **已证实**；现场观察到 6 个 `agy acp` 合计约 1.83 GiB，需核对这些进程是否在 Paseo 插件 cgroup 内、上限是否真实生效 |

**责任边界**：Paseo 上游负责会话运行时与 `idleRuntimeCleanup` 语义；本仓库负责默认值、桥接生命周期、进程组兜底、状态诊断与资源上限。
**影响面**：调整 Paseo 默认配置会重启 Paseo Daemon 并中断/恢复 Agent 会话，必须在维护窗或用户确认后逐节点变更；不得在自宿主容器内执行会切断自身的容器重启。

### 2.3 remote-browser：浏览器 Sidecar、CDP 与隔离

| 项 | 证据 | 结论 |
|---|---|---|
| 单 Sidecar/单 Profile | `plugins/remote-browser/lib/config.js:55-76` 默认 `memoryLimitMb: 2048`、`shmSizeMb: 2048`、`idleTimeoutMinutes: 30`、`sessionPersistence: 'persistent'`、`autoStartBrowser: false`；`docker.js:133-158` 只创建一个 Sidecar 容器并挂载单 Profile 卷 | **已证实**：默认一个浏览器实例/一个 Profile；多 Agent 共享同一 Chrome |
| 空闲回收 | `docker.js:943-963` 在活动触碰后重置 30 分钟定时器，超时调用 `stop()`；`:966-975` dispose 清理定时器 | **已证实**；如果 Agent 保持 CDP/WebSocket 活跃或频繁请求，会持续刷新；停止后下次 CDP 请求可由代理唤醒（`cdp-proxy.js:110-123,189-203`） |
| CDP 隔离不足 | `cdp-proxy.js:220-246,293-330` 是透传代理；`control-lock.js:120-176` 只有全局 `IDLE/AGENT/HUMAN` 状态，owner 是单个字符串；没有按 Agent 分配 BrowserContext/Target 的逻辑 | **已证实**：当前只有“人机抢占”隔离，不是“Agent 间”标签页/Cookie/登录态隔离；并发 Agent 可能互相覆盖页面与状态 |
| 进程树与 Profile 清理 | `docker/entrypoint.sh:28-41` 支持 `ephemeral` 或 `profileSubdir`；`:72-81` trap 清理 PID/Singleton 锁；`docker/Dockerfile:49` 使用 `tini` 作为 PID 1 | **已证实**：Sidecar 容器边界和 tini 可复用；整容器停止会回收整棵进程树，比进程内清理更可靠 |
| 插件资源上限 | `plugins/remote-browser/plugin.json:156-166`：桥接插件 512 MiB / 200 pids；Sidecar 另有 Docker `Memory` 2048 MiB | **已证实**；若把共享 Playwright MCP 进程挂在桥接插件下，512 MiB 上限需评估/调整 |

**责任边界**：remote-browser 负责浏览器生命周期、CDP 代理、Profile 与空闲停止；可扩展为浏览器 MCP 共享端点的宿主，但不负责 Agent CLI 进程管理。
**影响面**：改空闲时间、内存上限、Profile 持久化或 Sidecar 数量会影响所有使用内置浏览器的 Agent 与人工接管功能。

### 2.4 运行时、监控与宿主底座

| 能力 | 证据 | 可复用点 |
|---|---|---|
| 进程组强杀范例 | `plugins/_runtime/lib/jobs.js:131-185`：POSIX `spawn({detached:true})` + `process.kill(-child.pid, 'SIGKILL')`；Windows `taskkill /T /F` | 可直接在 Paseo/Node 侧复用同一模式；Go 侧需等价实现 |
| cgroup v2 限额 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Supervisor/PluginCgroupManager.cs:16-17,29-65` 写 `cpu.max` / `memory.max` / `pids.max`；`ResidentExecutionStrategy.cs:446-447` 在进程启动后注入 PID | 可复用为插件级硬隔离；注意**未写 `memory.swap.max`**，且需确认子进程是否继承到目标 cgroup |
| 聚合内存/Swap | `SystemStatusProvider.cs:216-238` 从 `/proc/meminfo` 读 MemTotal/MemAvailable/Swap；`:399-448` 用 `ps` 取 Top CPU/RSS 进程 | 已有基础数据面；缺 PSS/SwapPss、PSI、进程树/角色、cgroup 归属 |
| 宿主 Swap 管理信息 | `HostOpsAdapter.MemoryCpu.cs:11-64` 读取 meminfo、`/proc/swaps`、swappiness；`:88-92` 有禁用 Swap 前的 MemAvailable 防护 | 可复用只读采样与安全门禁；不应把自动 `swapoff` 当治理手段 |
| 现有自愈/防自杀边界 | `AGENTS.md` 第 6.3 节自宿主容器防自杀门禁 | 任何清理/重启方案必须先判断是否自宿主容器；禁止批量 `pkill node/agy` |

---

## 3. 业界主流做法与可借鉴库/上游

> 检索说明：沿用前次结论 `mmx` 不可用；本次仅补充获取到 MCP 官方传输规范，并复用前次已核对的 Playwright MCP README 结论。未能抓取的页面只给官方链接与“待验证”标注，不臆测选项。

| 方向 | 上游链接 | 主流做法与兼容性 | 成本/取舍 |
|---|---|---|---|
| **MCP 传输** | [MCP Transports 规范（2025-06-18）](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)、[官方 TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | Streamable HTTP 服务器是独立进程，可服务多个客户端；可选 `Mcp-Session-Id` 会话、`DELETE` 终止、POST/GET+SSE；本地服务应绑定 `127.0.0.1` 并校验 `Origin` | 兼容性：agents-hub 已实现 HTTP/SSE 探测与 HTTP 配置渲染，改造成本低；需要逐客户端验证会话/重连/工具调用。若必须为仅支持 stdio 的客户端做共享，优先评估官方 SDK 的 Streamable HTTP 适配并单测会话生命周期；取舍：从“每会话一进程”变成“每节点/Profile 一进程”，但共享上下文需隔离策略 |
| **Playwright MCP** | [microsoft/playwright-mcp README](https://github.com/microsoft/playwright-mcp#standalone-mcp-server) | 前次已核对官方 README 的 Standalone MCP server 支持 HTTP `--port`；当前仓库预设走 stdio + `--cdp-endpoint http://127.0.0.1:18093`；README 另有 `--isolated`、`--user-data-dir`、`--storage-state` 等隔离/状态选项（具体支持组合需按锁定版本实测） | 成本：固定版本预装 + 回环 HTTP 进程；避免每次 `npx -y @latest` 的解析/包装进程。取舍：`--cdp-endpoint` 共享浏览器时未必自动按会话隔离，必须验证多客户端并发、标签页、登录态；失败保留 stdio 回退 |
| **Chrome DevTools MCP** | [ChromeDevTools/chrome-devtools-mcp README](https://github.com/ChromeDevTools/chrome-devtools-mcp) | 仓库预设同样为 stdio + `npx`；本次未验证其当前版本的 HTTP 传输能力 | 成本：若保持 stdio，仅能做固定版本/绑定收敛与进程组清理；若需共享 HTTP，需另加 stdio↔HTTP 网关并测试兼容性。建议不作为首期共享化对象 |
| **Paseo** | [Paseo 配置 schema（仓库引用）](https://paseo.sh/schemas/paseo.config.v1.json) | 本仓库 0.21.3 桥接已透传 `idleRuntimeCleanup` / `resumeOnStartup`；主流做法是 Agent 会话空闲回收 + 启动恢复可配置 | 成本：只改配置/加诊断较低；但上游语义、`mcpServer` schema 兼容需实测。取舍：`resumeOnStartup` 保留恢复体验会增加驻留，内存紧张节点可改为按需恢复或限制恢复会话数 |
| **进程树回收** | [Node child_process（detached / kill）](https://nodejs.org/api/child_process.html#optionsdetached)、[Go os/exec](https://pkg.go.dev/os/exec)、[Go syscall.SysProcAttr](https://pkg.go.dev/syscall#SysProcAttr) | POSIX 子进程组（`detached`/`Setpgid`）+ `kill(-pgid)` 是跨层清理标准做法；Go 可加 `Pdeathsig`；仓库 `jobs.js` 已有范例 | 成本低、无新依赖；取舍：需处理 PID 复用（用 `/proc/<pid>/stat` 启动时间校验）、Windows 分支、不能误杀非本插件进程 |
| **资源限额/隔离** | [Linux cgroup v2 文档](https://docs.kernel.org/admin-guide/cgroup-v2.html)、[tini](https://github.com/krallin/tini) | cgroup v2 用 `memory.max`/`memory.swap.max`/`pids.max` 做故障域；容器 PID 1 用 tini 回收僵尸；remote-browser 已用 tini + Docker `Memory` | 成本：复用 `PluginCgroupManager` 成本低；取舍：需 cgroup 挂载权限与子树 controller 委派，非特权环境需平滑降级；不要用全局 `swapoff` 或批量 pkill |

---

## 4. 根治设计

### 4.1 消除“默认放大”

**目标**：稳态下浏览器 MCP 不再按 Agent 会话数线性复制；不再每会话解析/启动 `npx` 包装链；默认不同时绑定两个浏览器 MCP。

1. **预设改为共享 HTTP 端点（优先复用 agents-hub HTTP 能力）**
   - 由 **remote-browser**（浏览器与 CDP 生命周期所有者）托管一个**仅回环**的 Playwright MCP HTTP 服务，绑定 `127.0.0.1:<内部端口>`，不进入平台 ingress；由 remote-browser 的 Node 运行时启动，固定 `@playwright/mcp` 版本。
   - agents-hub 的 `lwt-browser-playwright` 预设改为 `transport=http` + `url=http://127.0.0.1:<port>/...`；利用已有 `probeStreamableHTTP` 与各 Agent HTTP 渲染分支，不需要新目录模型。
   - **兼容性门禁**：对 Claude / Codex / OpenCode / cmdc / Gemini / agy / Qwen / dsh 逐项探测与真机工具调用；任一客户端不支持则对该 Agent 保留“固定版本 stdio”绑定，不强制切换。
   - **安全**：只绑回环；按 MCP 规范校验 `Origin`/`Host`；若浏览器服务需跨进程，使用仅本机可读的短期 header secret 或 Unix socket 代理，不把端口暴露到 0.0.0.0。

2. **消除 `npx` 包装层**
   - 将选定版本的 Playwright MCP（以及必要时 DevTools MCP）预装到插件共享运行时目录；渲染直接入口脚本/固定 bin，而不是 `npx -y ...@latest`。
   - 首期不猜入口路径：在目标镜像内按锁定版本确认实际 bin 后写入 preset，并做离线/只读启动验证。
   - 保留 stdio 回退时也使用固定版本本地入口，避免 `npm exec → sh → node` 三层链和在线解析。

3. **默认绑定收敛**
   - UI“一键添加内置浏览器 MCP”改为只添加并绑定**一个**推荐浏览器预设（默认 Playwright），不再把 Playwright 与 DevTools 同时绑给全部 Agent；提供“按 Agent 选择”而非全选。
   - agents-hub 目录默认不自动创建浏览器绑定；已有绑定需在治理时提示重复/冲突（同一 Agent 同时绑定两个浏览器工具）。
   - 探测策略：单服务器单飞、短冷却（如 30s）、缓存 TTL（如 5 分钟）；stdio 探测并发从 4 降到 1–2；HTTP 探测不启动子进程，可优先；`/mcp/probe` 仅探测绑定/选中服务器，避免对未使用目录做全量探测。审计只记录动作/耗时/结果，不打印命令环境。

4. **责任与影响**
   - remote-browser 负责共享 HTTP MCP 进程的启动、健康、停止和日志脱敏；agents-hub 只负责登记 URL、绑定、探测和同步；两者避免双主。
   - 需要评估 remote-browser 插件 cgroup 512 MiB 是否足够容纳桥接 + MCP 进程；如需提高，按测量结果调整 manifest 限额，不能先拍脑袋放大。
   - 影响面：使用内置浏览器的 Agent 会从“各自 stdio”切换为共享端点；需灰度按 Agent/节点开启，并保留每 Agent 回退开关。

### 4.2 约束“会话驻留”

1. **浏览器侧**
   - 复用 remote-browser 现有 `idleTimeoutMinutes=30`、Sidecar `Memory=2048MiB`、可配置 `ephemeral/profileSubdir`；将共享 HTTP MCP 进程与 Sidecar 生命周期解耦但保持联动：Sidecar 空闲停止后，MCP 进程保留为轻量回环服务（或随 Sidecar 停止并由 agents-hub 健康检查报告不可用），下一请求经 CDP 代理唤醒 Sidecar。
   - 默认 `shared` 单浏览器适合单人/低并发；高并发或需要登录态隔离时，按“Profile 类”创建独立 Sidecar，而不是每个 Agent 都常驻。每个 Sidecar 单独 `memoryLimitMb` 与空闲停止；默认上限建议先设为“允许并发隔离 1–2 个”，超过则排队/拒绝并提示，避免无界复制。
   - 保留 `persistent` 作为默认登录态模式；临时自动化明确用 `ephemeral` 或 `profileSubdir`，避免把临时状态写回共享 Profile。

2. **Paseo/Agent 侧**
   - 保留并显式记录 `idleRuntimeCleanup=true`；将 `resumeOnStartup` 作为可配置项：内存紧张节点（如 8 GiB 宿主）建议改为 `false` 或在上游支持时限制恢复会话数，避免 Daemon 重启后一次性恢复全部 `agy acp`/CLI/MCP。改变前先确认业务需要恢复哪些会话。
   - 在 Paseo 桥接 `/status` 或新增只读诊断端点中，输出脱敏的 Daemon PID、子进程数量/角色、最近活动时间（不输出 cmdline/env）；用于判断驻留是否来自 Paseo 恢复或某个活跃会话。
   - 不在仓库内实现“静默杀掉所有 idle Agent”；清理必须基于上游会话状态或明确 owner 标记，先优雅关闭最外层会话。

3. **资源硬边界**
   - 复核各插件进程实际 `/proc/<pid>/cgroup` 归属；在现有 `PluginCgroupManager` 上评估补充 `memory.swap.max`（需确认 cgroup v2 controller 可用），并保持默认 128 pids 等保护。
   - 对 Sidecar 继续使用 Docker `Memory`；不要把全局 Swap 当作扩容手段；不使用批量 `pkill`。

### 4.3 根治“异常残留”

1. **agents-hub `probeStdio`**
   - 改用 `exec.CommandContext`；Linux 下设置 `SysProcAttr{Setpgid: true}`（并按需 `Pdeathsig`）。
   - 结束路径：先关 stdin，发送 SIGTERM 给进程组，短 grace（如 1–2s）后 `kill(-pgid, SIGKILL)`，再等待；确保 stdout/stderr 读取 goroutine 退出与 `Wait` 完成，避免僵尸。
   - 统一设置无敏感信息的 owner 标记/环境（如 `LWT_MCP_OWNER=agents-hub:probe`），只用于内部归属判断；日志不得输出完整 env/cmdline。
   - 增加回归测试：探针启动会派生孙进程的假 MCP，分别覆盖正常退出、超时、取消、父进程先退出；断言进程组内全部消失。

2. **Paseo 桥接**
   - `paseo.js` 的 Daemon 启动在 POSIX 使用 `detached: true`（或等价进程组），`stop()` 先优雅 SIGTERM 到组，超时后组级 SIGKILL；Windows 走 `taskkill /T /F`。复用 `jobs.js` 的 `killTree` 模式，不直接复制假设。
   - 注意：Daemon 的 Agent 子会话可能由上游另行脱离进程组；需先验证 `idleRuntimeCleanup` 与进程组关系，再决定桥接兜底层级。

3. **残留盘点与安全回收**
   - 仓库/运行插件只维护自己拉起的 PID 注册表（PID、PGID、进程启动时间、角色、serverId、创建时间）；启动时核对 `/proc/<pid>/stat` 的 starttime 防 PID 复用。
   - 只对满足“owner 标记匹配 + 启动时间匹配 + 无存活会话/父进程 + 超过宽限期”的进程做两阶段清理；对未知 `node`/`agy` 仅报告，不自动杀。
   - 监控页面/接口按 cgroup 或插件展示进程树与 PSS/SwapPss，而不是仅按名称；`PPID=1` 只作线索，不单独判孤儿。

### 4.4 CDP 隔离策略与失败回退

**现状结论（已证实）**：remote-browser 是一个 Sidecar、一个 Chrome Profile、一个全局 `ControlLock`；CDP 代理只做透传与人工接管拦截，不做 Agent 间 Cookie/标签页隔离。Playwright MCP 使用 `--cdp-endpoint` 连接该端点时，多个 Agent 会落到共享浏览器/默认上下文（具体 Playwright 版本是否复用默认 context 需实测）。

上游 README 说明 `--shared-browser-context` 会让 HTTP 客户端共用上下文，`--isolated` 将配置保存在内存。接入已有 CDP 时，两者均不能作为身份隔离证明。不同身份必须先通过同一站点双账号串读测试，失败时拒绝共享，回退 stdio 也要分离 CDP 目标。

**分层设计**：

| 模式 | 复用/实现 | 隔离级别 | 适用 | 取舍 |
|---|---|---|---|---|
| 默认共享 | 1 个 remote-browser Sidecar + 1 个共享 Playwright MCP HTTP 进程 + 全局控制锁 | 浏览器/Profile 共享，仅人机抢占 | 单人、单任务、低并发 | 最省内存；多 Agent 并发会互相影响页面/登录态 |
| 按需隔离 | 为并发 Agent/Profile 类创建独立 Sidecar（复用 `profileSubdir`/`ephemeral`、独立容器名/端口/内存限额） | 进程+Profile 隔离 | 多 Agent 并发写操作、不同身份登录 | 每个 Sidecar 约数百 MB～GB；需限制并发上限并空闲回收 |
| 上下文隔离（后续评估） | 在共享 Chrome 中用 CDP `Target.createBrowserContext` 并由专用网关路由每个 MCP 会话到独立 context | Cookie/存储隔离，Chrome 进程共享 | 希望省 Chrome 进程且需并发隔离 | 需要自研/改造 CDP 路由与 Playwright MCP 适配，复杂度高；当前仓库无此能力，不建议首期自行实现 |

**失败回退**：
- agents-hub 在切换 HTTP 预设前做 initialize + tools/list 探测与一次真实浏览器调用；失败则对该 Agent 回退固定版本 stdio，保持原绑定，记录审计。
- remote-browser 保留 CDP 代理现有恢复路径（`ECONNREFUSED/ECONNRESET` 唤醒/重试）与健康检查；共享 MCP 进程异常由 remote-browser 重启，客户端按 MCP 规范在 404/断连后重新 initialize；若某客户端不兼容，则只回退该客户端配置。
- 回退操作只恢复本次变更的目录/绑定/插件配置并重启对应插件；不重建自宿主容器、不批量杀进程；变更前保留配置副本与审计记录。

---

## 5. 监控与量化复测

### 5.1 复用现有监控，补最小指标

现有 `SystemStatusProvider` 已采样整机 MemTotal/MemAvailable/Swap 与 Top RSS 进程（`SystemStatusProvider.cs:216-238,399-448`）；`HostOpsAdapter` 已有宿主 Swap 信息。建议仅补以下只读指标，不引入重型监控库：

- 进程树：按 PID/PPID/角色（probe / MCP server / Agent / Daemon / Sidecar）统计数量与 PGID；角色来自 owner 标记/启动器注册表，不输出 cmdline/env。
- 内存归属：`/proc/<pid>/smaps_rollup` 的 PSS、SwapPss，按插件 cgroup 聚合。
- 压力：`/proc/pressure/memory` 的 some/full avg10/avg60/avg300；`/proc/<pid>/cgroup` 用于核对上限归属。
- 生命周期：MCP 实例启动/退出/超时强杀计数、探针耗时、残留清理次数；写入 agents-hub / Paseo 审计或 LWT 状态，不包含凭据。

### 5.2 复测矩阵与通过标准

基线用同负载对照，不用单次快照定性泄漏：

| 场景 | 操作 | 通过标准（建议） |
|---|---|---|
| 稳态放大 | 4 个测试 Agent 会话同时使用浏览器工具，记录 MCP 进程数 | 共享模式下：无 `npm exec/sh`；浏览器 MCP Node 服务 = 1；不随会话数增加。隔离模式下：Sidecar 数 ≤ 配置并发上限（默认 1–2），且按需创建 |
| 空闲回落 | 关闭全部测试会话，等待各空闲 TTL（至少覆盖 remote-browser 30 分钟；Paseo 按其实际配置） | 非共享 worker 回到 0；Sidecar 停止；共享轻量 MCP 进程数稳定，不出现同角色重复；连续 3 次 10–15 分钟采样 PSS/SwapPss 不单调上升 |
| 探针残留 | 连续触发单服/批量探测各 2 轮（含超时/取消用例） | 探针进程组在结束/超时后 5s 内消失；无带 owner 标记的 PPID=1 残留；`mcp-probe*` 审计频次可解释 |
| 宿主压力 | 同负载下比较整改前后 `MemAvailable`、`SwapUsed`、PSI `full avg60`、`vmstat` `si/so` | `MemAvailable` 相对基线稳定或改善；PSI/Swap 无持续恶化；LWT `/health`、插件核心功能与浏览器工具正常 |
| 隔离正确性 | 两个 Agent 并发操作不同站点/登录态 | 共享模式明确不接受隔离保证；隔离模式互不覆盖 Cookie/标签页；人工 takeover 仍只阻断对应浏览器实例的写操作 |

采样命令沿用前次报告第 7 节的只读脱敏命令，并补充：

```bash
# 仅输出归属与聚合，不打印 cmdline/environ
ps -eo pid,ppid,pgid,rss,etimes,comm --forest
for f in /proc/[0-9]*/cgroup; do printf '%s ' "$f"; cat "$f"; done 2>/dev/null
for f in /proc/[0-9]*/smaps_rollup; do
  awk '/^(Pss|SwapPss):/{printf "%s %s %s ",FILENAME,$1,$2} END{print ""}' "$f" 2>/dev/null
done
cat /proc/pressure/memory 2>/dev/null || true
```

---

## 6. 分阶段落地与回退

1. **P0 取证（只读）**：按 PID/PPID/PGID/启动时间/cgroup 分类 18 node、8 npm exec、6 `agy acp`、Paseo 进程树；核对 agents-hub 审计中 `mcp-probe*` 频率；确认各插件 cgroup 是否生效。产出现场基线与影响范围，不先改配置。
2. **P1 低风险止血**：固定 Playwright MCP 版本并预装本地入口；收敛绑定（每 Agent 只保留一个浏览器 MCP，默认不自动全选）；探测单飞/冷却/TTL；`probeStdio` 进程组与 `CommandContext` 强化并补测试；Paseo `stop()` 进程组兜底；增加脱敏诊断字段。
3. **P2 共享化试点**：remote-browser 托管回环 HTTP Playwright MCP；agents-hub 增加 HTTP 预设与按 Agent 回退；先在单节点/单 Agent 验证 initialize/tools/list/真实浏览/人工接管/空闲唤醒；记录 PSS/PSI/进程数。
4. **P3 隔离与限额**：按并发需求启用按需独立 Sidecar 或后续上下文隔离；复核并补充 `memory.swap.max` 等 cgroup 限额；监控页面展示插件级 PSS/SwapPss/PSI 与异常残留告警。
5. **回退**：每个阶段均可只恢复本次目录/绑定/配置并重启对应插件；保留 stdio 预设和旧配置副本；不通过重建自宿主容器或批量 `pkill` 回退。

---

## 7. 未验证项与边界

- 现场 18 个 node 与 8 个 `npm exec` 的差额是否全部来自 `probeStdio` 残留：**未验证**，需 PPID/启动时间/审计日志。
- 6 个 `agy acp` 是否来自 Paseo/Orca/CloudCLI/终端：**未验证**，需进程树与角色标记。
- Playwright MCP 拟锁定版本在 `--cdp-endpoint` 下的 HTTP 多客户端并发、会话隔离、`--isolated` 与 CDP 组合行为：**未实测**。
- 各 Agent CLI 对 Streamable HTTP 的兼容性与 404/断连重连行为：**需逐客户端验证**。
- Paseo 0.21.3 的 `idleRuntimeCleanup`/`resumeOnStartup` 具体回收与恢复语义、以及为何 `enableMcpServer` 被删除：**上游行为待验证**。
- 各插件 cgroup 限额是否真实覆盖其子孙进程、是否具备 `memory.swap.max` 权限：**需现场 `/proc/<pid>/cgroup` 与 cgroup 文件核对**。
- 本方案不改变 `remote-browser` 当前“单浏览器共享”语义；在未启用隔离模式前，不应向用户承诺多 Agent 登录态/标签页互不干扰。
