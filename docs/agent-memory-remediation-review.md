# 多 Agent 内存根治方案独立架构与可实施性审核

- 审核日期：2026-12-22
- 审核对象：[`docs/agent-memory-remediation.md`](agent-memory-remediation.md)（下称“方案”）、[`docs/agent-memory-analysis.md`](agent-memory-analysis.md)（下称“前次分析”）
- 审核方式：只读核对仓库源码、清单、需求/契约文档；未修改原方案、代码、配置；未读取凭据、未操作服务、未提交部署。
- 证据口径：**代码事实**（本仓库指定路径行号可直接复现）；**推断/待验证**（需要现场进程树、上游版本、带凭据环境或真机验证，不能作为既成事实）。

---

## 0. 总体结论

方案对问题分层（默认放大 → 会话驻留 → 异常残留）和优先级原则（先消除按会话复制、再约束驻留、最后补进程树回收）**方向正确**，证据引用总体准确，且未引入不必要的重型库。但按当前方案直接实施，有 4 个会阻断落地的高风险缺口：

1. **“存量预设迁移 + 按 Agent 回退”在现有数据模型下不成立**：catalog 以 `Server` 为共享定义、绑定只有 `mcpId -> agentIds[]`，没有按 Agent 覆盖；改 `Presets()` 不会迁移已落盘的 `mcp_servers.json`；“一键添加”会按 ID 覆盖已有定义。
2. **共享 HTTP MCP 与 remote-browser Sidecar 空闲停止的生命周期不闭环**：Sidecar 停止会杀掉 Chrome；已启动的共享 Playwright MCP 进程持有的 CDP 连接随之中断，现有 CDP 代理的“唤醒/重试”只覆盖新请求，不覆盖 MCP 进程内已断开的浏览器连接。方案把它简化为“Sidecar 唤醒后客户端重新 initialize”，属于跨层假设。
3. **HTTP 认证/密钥与 CDP 契约未定义，且人工接管结论与代码不符**：token 的发行、存储、轮换、跨插件同步均无设计；`ControlLock.checkAgentWrite` 无调用者，“只阻断写操作”不成立；probe 重定向可能携带密钥头。
4. **进程退出归属的机制细节有陷阱**：Go `Pdeathsig` 是线程绑定的，不能作为主保障；`CommandContext` 默认只杀直接子进程；Paseo `detached` 改变监督语义；`jobs.js` 仅 SIGKILL，不能直接当作 SIGTERM 方案。

因此结论：**方案可作为方向性设计基线，但 P1/P2 不得按现文直接编码上线**；需先修订方案第 2.1、4.1、4.3、4.4、5、6 节，补齐迁移契约、生命周期状态机、认证所有权和逐 Agent 验收矩阵后再实施。

---

## 1. 需求完整性、边界与事实核对

### 1.1 已证实且可复用的结论

| 方案结论 | 代码证据 | 审核判断 |
|---|---|---|
| 浏览器预设为 stdio + `npx -y ...@latest` | `plugins/agents-hub/internal/mcp/mcp.go:228-249` | 事实；`--cdp-endpoint` 不影响每会话启动进程 |
| 绑定同步到多 Agent 配置文件及 CloudCLI/Paseo/Orca 镜像 | `mcp.go:166-225`、`:843-888`；`plugins/agents-hub/internal/hub/mcp.go:29-104` | 事实；此外还有 `ui-assistant` 插件目标（`hub/mcp.go:97-102,648-652`），方案清单漏列 |
| 一键添加会同时绑定两个浏览器预设到所有已安装 Agent | `plugins/agents-hub/ui/index.html:4687-4703`；`hub/mcp.go:460-528` | 事实；且按 ID `PUT` 覆盖已存定义，后端未校验 `confirm`（`hub/mcp.go:357-389`） |
| HTTP/SSE 探测与 HTTP 渲染能力已存在 | `probe.go:555-677`（Streamable HTTP）、`:686` 起 SSE；`mcp.go:1048-1085,1130-1149,1164-1243,1304-1331` | 事实；但“渲染支持”不等于各 Agent CLI 实际兼容，仍需逐客户端真机验证 |
| `probeStdio` 仅杀直接子进程、超时 2s | `probe.go:942`、`:992-1006` | 事实；`CommandContext` 默认也只杀直接进程，需额外组杀/WaitDelay |
| 探测接口无单飞/冷却/TTL | `hub/mcp.go:237-273`、`:277-355`（并发 4） | 事实；UI 仅在按钮触发（`ui/index.html:4596-4612,4851`），无仓库内定时器 |
| Paseo 默认透传 `idleRuntimeCleanup`/`resumeOnStartup`，删除 `daemon.mcpServer` | `plugins/paseo/lib/config.js:41-74,151-228,239-250` | 事实；上游 0.21.3 语义仍未验证 |
| Paseo 桥接 `spawn` 未 `detached`，`stop()` 仅杀直接子进程 | `plugins/paseo/lib/paseo.js:299-304,346-367` | 事实；Daemon 子会话是否另建进程组未验证 |
| remote-browser 单 Sidecar/单 Profile/全局锁、默认 30 分钟空闲停止 | `plugins/remote-browser/lib/config.js:55-76`；`docker.js:133-158,943-964`；`bridge.js:161` | 事实；`ControlLock` 是单全局实例 |
| Sidecar 容器有 `tini`、2048 MiB 限制、idle 停止 | `docker/entrypoint.sh:72-81,135-155`；`docker.js:142-155` | 事实 |
| `jobs.js` 有 POSIX 进程组强杀模式 | `plugins/_runtime/lib/jobs.js:131-185` | 事实；仅 `SIGKILL`，无优雅阶段；Windows 用 `taskkill /T /F` |
| cgroup 管理器无 `memory.swap.max` | `PluginCgroupManager.cs:29-65` | 事实；错误被吞掉（`:62-65`），失败不可观测 |
| 监控已有 meminfo/Top 进程 | `SystemStatusProvider.cs:216-238,399-448`；`HostOpsAdapter.MemoryCpu.cs:11-64,86-92` | 事实 |

### 1.2 方案中与代码不一致或遗漏的边界

| 编号 | 方案位置 | 与代码/契约差异 | 影响 |
|---|---|---|---|
| D1 | 2.1 分发面 | 遗漏 `ui-assistant` 插件目标（`hub/mcp.go:97-102,648-652`） | 若该目标被识别为已安装并绑定浏览器 MCP，回退/迁移必须覆盖插件同步路径（`BuildSnapshot`/`interop.SyncMCP`），否则状态不一致 |
| D2 | 4.4、5.2 | “人工 takeover 仍只阻断对应浏览器实例的写操作”不是现状：`ControlLock.checkAgentWrite` 仅定义无调用者（`control-lock.js:171-176`）；`cdp-proxy.js:296-306` 在 HUMAN 时拒绝所有 WS 升级（含只读），已建立 WS 的帧不做方法级检查（`:248-291`）；HTTP 仅拦截 `/json/new|close|activate`（`:20,42-44,224-227`） | 验收基线错误；按此写测试会误判 |
| D3 | 4.2 资源硬边界 | 方案称“保持默认 128 pids”，实际清单：agents-hub 60 pids/256 MiB（`plugin.json:149-158`）、remote-browser 200 pids/512 MiB（`plugin.json:156-166`）、Paseo 400 pids/1536 MiB（`plugin.json:161-170`）；128 只是 `PluginCgroupManager.cs:166-175` 的兜底默认值 | 限额评估和验收需按实际清单 |
| D4 | 2.1/4.1 | 方案只列 agents-hub 的 `mcp_secrets.json` 与 remote-browser 的 `bridgeToken`；两者无共享 token 机制；remote-browser 当前 secrets 仅 `bridgeToken`（`config.js:78,232-239`） | 共享 HTTP MCP 的认证凭证由谁生成、存哪、如何同步到 agents-hub/各 Agent 完全未定义 |
| D5 | 4.2 浏览器侧 | “Sidecar 空闲停止后，MCP 进程保留为轻量回环服务，下一请求经 CDP 代理唤醒 Sidecar”未定义 MCP 进程内 CDP 连接断开后的恢复（详见 H2） | 首轮工具调用失败/挂起风险 |
| D6 | 5.1/6 P3 | 方案提出 LWT 监控页展示插件级 PSS/SwapPss/PSI，但未列出 WebHost 契约/DTO/控制器/ApiKey 权限/前端与架构门禁工作项 | 实施量与质量门禁被低估 |
| D7 | 4.1/P1 | “预装到插件共享运行时目录”在仓库无对应共享 Node 包目录；remote-browser 的 Node 运行时是插件自管卷安装（`hooks/boot.sh:17-27`；`plugin.json:103-129`） | 版本固定包由谁安装、放哪、离线/多节点/各 Agent HOME 如何引用未定义 |
| D8 | 2.2/4.2 | 未核对 `ResidentExecutionStrategy.StopAsync` 先 `CleanupCgroup`（`:492`，该函数只删目录不杀进程，`PluginCgroupManager.cs:92-105`）再杀进程（`:501-539`/`proc.Kill(entireProcessTree:true)`） | 对 cgroup 故障域与残留的假设需实测 |

---

## 2. 重点核对一：存量预设迁移与按 Agent 回退

### 2.1 判定表（现状数据模型）

| 场景 | 当前行为（代码事实） | 方案承诺 | 判定 |
|---|---|---|---|
| 已有 `mcp_servers.json` 中保存了旧 stdio 预设 | `Presets()` 只是 `GET /mcp` 返回的静态辅助（`hub/mcp.go:169-194`），落盘服务器由 `SaveServer` 写入（`mcp.go:482-549`）；无 schema 版本/迁移代码 | “预设改为共享 HTTP 端点”后存量自动切换 | **不成立**：旧目录不会因改代码而迁移 |
| 修改预设后仅更新目录定义（同 ID） | `SaveServer` 按 ID 替换整个 `Server`（`mcp.go:524-534`），后续 `Sync` 对绑定该 ID 的所有 Agent 写同一新定义 | “任一客户端不支持则对该 Agent 保留 stdio” | **不成立**：同一 ID 无法对不同 Agent 渲染不同 transport |
| 既有 Agent 配置已含 `lwt-browser-playwright`（stdio） | `desiredForAgent` 按绑定取同一 `Server`（`mcp.go:899-914`）；`Sync` 仅在显式调用且目标已安装时重写（`:853-883`）；运行中会话何时重读配置不由本仓库控制 | 迁移后自动生效并可回退 | **部分成立**：需显式迁移+同步+重启会话；方案未定义触发与验证 |
| 用户手工改过预设（参数/版本） | UI 一键添加直接 `PUT /mcp/servers/{id}`（`ui/index.html:4694-4697`），覆盖同 ID；后端忽略 `confirm`（`hub/mcp.go:357-389`） | 收敛绑定且不破坏存量 | **风险成立**：迁移/一键操作会静默覆盖用户定制 |
| 回退需把某些 Agent 从 HTTP 切回 stdio | `bindings` 只有 `mcpId -> agentIds[]`；要按 Agent 分叉只能同时存在两个 `Server` 记录（如 `...-http` / `...-stdio`），并在绑定里切换 | “增加 HTTP 预设与按 Agent 回退” | **可实现但方案未设计**：需定义双 ID/覆盖字段、UI、迁移、台账（`mcp_managed.json`）和 `ui-assistant` 插件目标同步 |
| 一键添加范围 | 遍历全部 presets × 全部 `installedAgents`（`ui/index.html:4687-4703`） | 首期默认只推荐一个 | 仅改前端不够，已有 `bindings` 不会自动收敛；需迁移/提示/冲突检测 |
| 现有单测锁定旧预设 | `plugins/agents-hub/internal/mcp/mcp_test.go:433-458` 断言 2 个预设均为 `npx` + `@latest` | P1 修改预设 | 代码落地时需同步更新测试 |

### 2.2 最小建议

1. 在方案中二选一并写清契约：
   - **推荐**：把 transport 定义拆成两个可并存目录项（例如 `lwt-browser-playwright` 为 HTTP、`lwt-browser-playwright-stdio` 为固定版本 stdio），`bindings` 继续按 Agent 绑定；迁移时按 Agent 能力矩阵重绑，并处理旧 ID；
   - 或新增 per-agent override schema（如 `bindings` 升级为 `agentId -> serverId/override`），但改动 API/UI/渲染/台账更大。
2. 增加 `schemaVersion` + 幂等迁移：读取现有 `mcp_servers.json`、`mcp_secrets.json`、`mcp_managed.json`，仅迁移匹配“内置预设历史签名”且未定制的条目；保留用户定制并输出迁移报告；变更前备份目录文件（不导出密钥到文档）；支持 dry-run；迁移与全量 `POST /mcp/sync` 分离，逐 Agent 报告 `synced/skipped/error`。
3. 定义运行中会话生效方式（提示重启会话/插件），并在验收中检查真实 Agent 配置文件与工具调用，不仅检查 catalog。
4. UI 与接口对覆盖已有同 ID 定义增加显式确认/冲突提示，并补齐 `ui-assistant` 插件目标与 CloudCLI/Paseo/Orca ExtraPaths 的迁移范围。

**可观察验收**：构造含旧预设+绑定到 claude/codex/cmdc/agy+dsh 的目录夹具，执行迁移两次结果一致（幂等）；用户自定义预设不被覆盖；单个 Agent 回退后，其配置文件为本地固定版本 stdio，其他 Agent 仍为 HTTP；`mcp_managed.json` 与配置文件一致；失败注入（某 Agent 写失败）可重试且不留下双 ID 重复绑定。

---

## 3. 重点核对二：HTTP 认证、CDP 与空闲判定

### 3.1 HTTP 认证与 CDP 边界判定表

| 调用方/入口 | 现状与代码事实 | 方案要求 | 缺口/判定 |
|---|---|---|---|
| 本机 Agent CLI 使用 Streamable HTTP | agents-hub 可渲染 http/headers 到 8 类文件目标（`mcp.go:1048-1085,1130-1149,1164-1243,1304-1331`）；probe 会带 headers 并 `DELETE` 会话（`probe.go:555-677`）；probe 不自动加 `Origin` | “只绑回环 + 校验 Origin/Host + 短期 header secret” | 需允许无 `Origin` 的本地 CLI；具体校验矩阵/实现落点（Playwright MCP 本体还是 remote-browser 代理）未定义 |
| agents-hub 探测 | `newProbeHTTPClient` 仅校验重定向次数与 scheme（`probe.go:461-472`）；`validateProbeURL` 允许任意 http/https（`:450-458`）；自定义 headers 加在请求上（`:560-613`） | 复用在线探测 | **安全待补**：带密钥请求若遇跨域重定向，Go 默认可能保留自定义头（需验证）；建议认证探测禁用重定向或跨源剥离密钥头，并限制非回环测试场景 |
| 密钥供给/轮换 | agents-hub 缺省仅按 header 键名匹配 `key|token|secret|pass|auth|cookie` 决定是否存入 `mcp_secrets.json`（`mcp.go:96-100,321-353,428-480`）；remote-browser 只生成 `bridgeToken`（`config.js:232-239`），与 agents-hub 无互通 | “短期 header secret 或 Unix socket 代理” | **未定义**：需指定 token 发行者（建议 remote-browser）、存储（0600）、agents-hub 获取渠道（interop/手工配置）、轮换周期、失效后回退 stdio、启动时序与无权读取时的降级 |
| 密钥扩散面 | `syncTarget` 将含明文 header 的配置写入所有目标及 `ExtraPaths`（`mcp.go:918-937`；`hub/mcp.go:29-104` 包括 CloudCLI/Paseo/Orca 的 agy 镜像） | 只提“短期 header secret” | 密钥会复制到多个 Agent HOME；key 名称若未命中 `secretKeyRe` 会进入公共目录/预览（`RedactServer` `mcp.go:390-423`）；需规定 header 命名规范/校验并说明暴露边界 |
| CDP 访问控制 | `cdp-proxy.js:254` 剥离 `x-lwt-*`；`:129` HTTP 转发剥离 `x-lwt-*`；回环无认证（仅靠全局 ControlLock） | 共享 MCP 依赖 CDP 代理 | 同一网络命名空间内任意本地进程可访问 18093；共享 MCP 进程应作为受信本机组件，如需隔离需另加认证/代理策略（方案未讨论） |
| Origin/Host 校验 | MCP 规范建议本地 HTTP 服务校验 Origin；方案仅一句要求，未指定在 Playwright MCP 原生 HTTP、remote-browser 反向代理还是自建网关实现 | 防止浏览器/DNS rebinding | 需先确认锁定版本 Playwright MCP 是否自带 `--allowed-hosts/--allowed-origins` 等选项及语义（本审核未联网验证），否则 remote-browser 必须自带认证/Origin 校验反向代理并测试无 Origin、`http://127.0.0.1:<port>`、非法 Origin、Host 伪造 |

### 3.2 空闲判定与生命周期状态图（交叉验证）

现状代码事实：
- `docker.js:943-964`：`touchActivity` 重置 30 分钟定时器，超时 `stop()`；`start`/`recover`/`ensureRunning` 及代理 `onTouch` 会刷新（`docker.js:622,686,750,878,933`；`bridge.js:190,202`）。
- `cdp-proxy.js:220-222`：HTTP 请求进入即 `touch()`（即使随后失败）；`:264-270`：WebSocket 仅在**客户端→代理**有数据且距上次 ≥30s 时 `touch()`，服务端推送不刷新。
- `cdp-proxy.js:110-123`：仅当 `getUpstreamPort()` 返回 0（`bridge.js:194-197` 在 `sidecarState` 非 running 时返回 0）才调用 `ensureRunning`；`:189-204` 的重试仅针对已缓冲的 `GET/HEAD/OPTIONS/DELETE/PUT` 或 ≤256KiB 带 `content-length` 的请求；WS 仅在连接阶段失败可重试（`:277-285`）。

```
[IDLE/STOPPED: sidecarState=stopped]
   │ cdp-proxy HTTP/WS 新请求 -> getUpstreamPort()=0 -> ensureRunning()
   ▼
[STARTING: docker start sidecar + CDP ready]
   ▼
[RUNNING: bridge 持有 idleTimer(30m); WS/HTTP 活动经 onTouch 续期]
   │ idleTimer 超时（仅客户端->代理 WS 数据计数）
   ▼
[STOPPING: sidecar.stop() -> Chrome/WS 全部关闭] --(MCP 进程内 CDP 连接变 stale)--> [问题点]
```

关键问题（**待验证但由代码直接推出**）：
1. Playwright MCP 以 `--cdp-endpoint http://127.0.0.1:18093` 启动后会建立并持有 CDP WebSocket；Sidecar 停止时 Chrome 退出，该连接断开。
2. 方案 4.2 声称“MCP 进程保留为轻量回环服务，下一请求经 CDP 代理唤醒 Sidecar”。但下一请求若直接进入已运行的 MCP 服务进程，它不会重新连接 CDP；CDP 代理侧的 `ensureRunning` 只在有新 HTTP/WS 连接到达 18093 时触发，**无法在 MCP 内部复用/重连**。方案 4.4 又说“客户端按 MCP 规范在 404/断连后重新 initialize”，这只能重建 MCP 会话，不能重建 MCP 进程内的浏览器对象。
3. 反过来，若 Playwright MCP 持有长连 CDP WS 且周期性发命令，`cdp-proxy` 会不断 `touch()`，Sidecar 永远不会空闲停止，与减少驻留目标冲突；方案未定义“浏览器活动/工具活动/会话活跃”的 idle 口径。

最小建议：
- 明确状态机归属：推荐 **MCP 服务与 Sidecar 生命周期联动**（Sidecar 停止或重启时，由 remote-browser 停止/重建共享 MCP 进程，或 MCP 改为每次工具调用惰性连接/健康检查 CDP 并在断线后重建浏览器连接）；不要依赖客户端重新 initialize 修复服务端浏览器断线。
- 定义 idle 口径为“最近一次工具调用或人类交互”，而不是原始 CDP 帧；或将 MCP 长连接纳入显式会话计数，避免空闲失效和永不空闲两个极端。
- 验收必须包含：空闲停止→新工具调用→Sidecar 被唤醒且浏览器操作成功；Sidecar 异常重启/Chrome 崩溃→MCP 自动恢复；`stop` 后共享 MCP 进程数/僵尸数；配置可缩短 idle 超时（如 1 分钟）以便测试，不要只测 30 分钟。

### 3.3 人工接管与 CDP 隔离

- 方案 4.4/5.2 的“人工 takeover 仍只阻断写操作”与现状不符（见 D2）。当前实现：HUMAN 状态下所有新 WS 升级直接 423（`cdp-proxy.js:296-306`），HTTP 只拦截 `/json/new|close|activate`（`:20,42-44,224-227`），已建立的 WS 帧不检查（`:248-291`）；`checkAgentWrite` 无调用者。
- 因此“按 Agent 隔离/只阻断写”不能作为现状能力写入验收标准；要么先实现 CDP 方法级过滤（需解析多路复用 JSON-RPC 并按 method 过滤，涉及性能与安全边界），要么把验收/文档改为“HUMAN 时阻断新会话升级与 HTTP mutating 端点”，并明确已建立会话的行为。建议作为独立小设计，不与共享 HTTP MCP 同批上线。
- 多 Agent 并发隔离仍成立方案 4.4 的现状结论：单 Sidecar、单 Profile、单全局 ControlLock（`bridge.js:161`；`docker.js:133-158`），`--isolated`/`--shared-browser-context` 不是身份隔离证明（方案已注明，需实测）。默认共享模式应仅面向单任务/可信并发。

---

## 4. 重点核对三：进程退出归属与探测放大

### 4.1 现状与方案判定表

| 进程族 | 启动点与退出路径（代码事实） | 方案建议 | 审核判定与补充 |
|---|---|---|---|
| agents-hub `probeStdio` | `exec.Command`（`probe.go:942`）；ctx 取消时 rpc 返回（`:1032-1048`）；defer 关 stdin、最多等 2×2s、仅 `cmd.Process.Kill()`（`:992-1006`）；环境白名单裁剪（`:1095-1123`）；HTTP 请求的 `r.Context()` 传入（`hub/mcp.go:262,318`） | `CommandContext` + Linux `Setpgid` + 可选 `Pdeathsig`；SIGTERM→SIGKILL 进程组；owner 标记；回归测试 | 方向正确，但：① `CommandContext` 默认只杀直接进程，必须在 `cmd.Cancel` 中做组杀并设 `WaitDelay`；② **Go 的 `SysProcAttr.Pdeathsig` 绑定创建子进程的 OS 线程退出，而非进程退出，且 Go 线程可能被回收，不能当可靠父死信号**（需按实际 Go/内核版本验证，不应当成主保障）；③ 直接 leader 退出被 Wait 回收后 PGID 可能复用，组杀需核对 starttime/使用 pidfd 或先杀组再回收；④ owner 标记需显式注入 `buildProbeEnv` 白名单（`:1095-1123`），且可被孙进程修改，不是安全边界；⑤ 当前 probe 无单飞/冷却/TTL（`hub/mcp.go:237-355`）；`r.Context()` 在客户端断开时取消所有并发探测（`handleProbeAllMCP` `:312-324`），需明确行为与测试 |
| Paseo Daemon | `spawn(node,[entry,'daemon','run'])` 未 `detached`（`paseo.js:299-304`）；`stop()` kill 直接子进程，5s 后 SIGKILL（`:346-367`）；插件管理器停止时先 `CleanupCgroup`（`ResidentExecutionStrategy.cs:492`，不杀进程）再 `proc.Kill(entireProcessTree:true)`（`:501-539`） | POSIX `detached:true` + `stop()` 向进程组 SIGTERM→SIGKILL；Windows `taskkill /T /F`；复用 `jobs.js` 模式 | 部分成立：① Daemon 的 Agent 子会话可能被上游自行 `detached/setsid`，负 PID 组杀无法覆盖（方案已列待验证）；② 改 `detached` 会改变信号/进程组语义，bridge 崩溃后 Daemon 可能脱离监督者存活，需启动时孤儿核对与 `Pdeathsig`/子收割器或 supervisor 兜底；③ `jobs.js:175-185` 只有 SIGKILL，没有优雅阶段，不能直接照搬作为 SIGTERM 方案；④ 需明确 stopping 期间监督者/插件热更新是否会误杀 Paseo 会话（业务中断需维护窗/用户确认） |
| 共享 Playwright MCP | 当前不存在；方案拟由 remote-browser Node 运行时启动 | 由 remote-browser 负责启动/健康/停止；agents-hub 只登记 URL | 归属清晰，但进程在 remote-browser 插件 cgroup（512 MiB/200 pids，`plugin.json:156-166`）内与 bridge 同故障域，`memory.max` OOM 可能先杀 bridge/MCP；`ResidentExecutionStrategy` 先启动进程再 `ConfigureCgroup/AssignProcess`（`:427-447`），若启动阶段快速派生子进程，需确认全部在 cgroup 内；应在 P2 前做测量/保护，并按真实 manifest 限额讨论（D3） |
| 残留盘点/回收 | 现状无统一 PID 注册表；`ps`/`/proc` 仅监控采集（`SystemStatusProvider.cs:399-448`） | owner 标记 + PID/PGID/starttime 注册表 + 宽限期两阶段清理 | 合理；需补：注册表持久化（跨插件重启）、PID 复用和容器重启后的陈旧记录、标记继承导致“Paseo 下所有 Agent 都带 owner 标记”而无法区分会话、不可误杀终端/构建/其他插件；对未知进程仅报告符合安全红线。回收应优先走所属插件/session 状态，而非仅靠 `/proc` 推断 |

### 4.2 最小建议与可观察验收

- agents-hub 探针：实现 `cmd.Cancel`（SIGTERM 到 `-pgid` → 短 grace → SIGKILL 到 `-pgid`）、`WaitDelay`、stdout/stderr 读协程收尾、`cmd.Wait()` 回收；不建议以 `Pdeathsig` 作为主机制。为 probe 增加按 serverId 的单飞/冷却/缓存 TTL（明确 `force` 语义与 UI），将全量并发从 4 降到可配置（默认 1–2），审计只记 serverId/transport/status/toolCount/durationMs。
- 测试夹具：假 MCP 派生孙进程（含忽略 SIGTERM、持有 stdout/stderr、尝试 `setsid` 逃逸），覆盖正常退出、超时、ctx 取消、父进程先退出；断言直接子进程与同组孙进程 5s 内消失且无僵尸；对逃逸进程明确“不自动杀、仅告警”或引入 cgroup/subreaper 的独立设计。
- Paseo：先以只读现场数据验证 6 个 `agy acp`、`node`/`npm exec` 与 Daemon/子会话的 PPID/PGID/starttime/cgroup 关系，再决定是否需要桥接组级兜底；不要先改默认值。若实现组级停止，补 Windows 分支单测与 bridge 崩溃后的孤儿测试。
- 可观察验收：重复触发单服/批量探测各 2 轮后，探针进程组全部消失；审计频率与点击/重试可解释；Paseo 停止后无自身派生残留且重启会话数量符合配置；`/proc/<pid>/cgroup` 显示 MCP 进程在预期 cgroup，超限时故障域可解释。

---

## 5. 其他维度审核（性能、安全、可维护性、可实施性、过度设计）

### 5.1 性能与资源

- **已证实风险**：stdio 预设 `npx -y ...@latest` 每会话一层 npm exec + sh + node，且每次需解析版本（`mcp.go:230-248`）；`probeAll` 4 并发每次可拉起链（`hub/mcp.go:277-355`）；共享 HTTP 可把“每会话一进程”降为“每节点/Profile 一进程”，但浏览器仍由单 Sidecar 承担（2048 MiB）。
- **方案缺口**：共享 Playwright MCP 进程挂在 remote-browser 插件 cgroup（512 MiB）可能触发 OOM，且与 bridge 同 cgroup；Node 运行时/包缓存/多客户端会话内存未估算。建议在 P2 前做单进程内存与并发基线测量，必要时拆分 cgroup 或提高限额；不要先拍脑袋放大。
- **不引入重型监控库**正确；但 PSS/SwapPss/PSI 采集应定义权限缺失、内核不支持 PSI、`/proc/<pid>/smaps_rollup` 不可读时的降级（N/A 而不是 0），并避免频繁全量遍历 `/proc`；按插件 cgroup 聚合优先，采样周期与历史保留要与现有 SQLite 采样设计一致。
- 方案未对“固定版本预装”给出体积/交付成本（Node 包、离线镜像、多节点同步、hot-update 包大小），需在 P1 估算。

### 5.2 安全

- **凭据与密钥**：见 3.1。额外需注意：`mcp_secrets.json` 与 Agent 配置文件均为 0600，但同一容器内多数 Agent 以相同/高权限运行，可读取；共享 header secret 不是强隔离边界。应限制 `mcp_secrets.json` 权限、禁止日志/审计/预览输出密钥、UI 只显示 `hasSecret`；如轮换 token，需使旧配置失效并可观测（401/403 后回退或重新同步）。
- **本地 HTTP 监听**：必须绑定 `127.0.0.1`，不注册 ingress/extraPorts 对外暴露（remote-browser 插件 `plugin.json:20-23` 的 extraPorts 也不应加入 MCP 端口）；Origin/Host 校验需兼容无 Origin 的本机客户端；probe 的任意 URL + 重定向能力建议收紧。
- **清理安全**：禁止批量 `pkill node/agy`、禁止 `swapoff`、自宿主容器禁止自杀式重启（方案已有，应保留）；owner 标记可伪造/被继承，不能单独作为杀进程授权依据；清理规则必须“仅清理本插件注册且启动时间匹配的进程”，未知进程只告警。cgroup `memory.swap.max` 写入需确认 controller 委派和边界；错误不可静默吞掉（当前 `ConfigureCgroup` `catch` 返回 false，需在日志/状态中体现）。

### 5.3 可维护性与契约

- 方案涉及 agents-hub、remote-browser、Paseo、WebHost 监控、前端、多个 Agent CLI 配置格式；建议明确**单一所有者**：
  - MCP 目录/绑定/渲染/迁移：agents-hub；
  - 共享 MCP 进程/端口/健康/令牌：remote-browser；
  - 浏览器/Profile/CDP/空闲/接管：remote-browser（Sidecar）；
  - `idleRuntimeCleanup` 语义：Paseo 上游，桥接只负责透传与生命周期；
  - LWT 指标：如果做插件级展示，需在 WebHost 按垂直切片新增契约/DTO/控制器权限声明，并遵守架构门禁（`LinuxArch005/008/024` 等，README 第 5 节/`docs/dev/architecture-gates.md`）。
- `mcp_servers.json` 引入新字段/双 ID 必须考虑**插件热更新回滚**：旧版 agents-hub 读新配置应安全忽略或拒绝并保留；方案未提 schema 版本/向后兼容。UI `PUT /mcp/servers/{id}` 覆盖现有定义且忽略 `confirm`（`hub/mcp.go:357-389`），需要显式冲突/确认契约。
- 现有验证手册 `docs/testing/multi-agent-browser-mcp-verification-playbook.md:28` 同样声称 HUMAN 阻断 `Input.*`，与代码不符；若本次不修代码，应同步修正文档/SOP，避免契约漂移（本次审核仅记录，不改原文档）。

### 5.4 可实施性、过度设计与替代方案

- **合理、不过度**：复用 agents-hub 的 HTTP/SSE 探测与渲染、remote-browser 的 Sidecar/Docker 限额、`jobs.js` 的组杀模式、现有 meminfo/Top 监控，不引入新监控/进程管理依赖；优先固定版本本地入口消除 `npx` 是正确高收益项。
- **建议降复杂度**：
  1. 首期**不做多 Sidecar 调度**：方案 P3 的“按需独立 Sidecar”在现状下不是简单复用 `profileSubdir`：`docker.js` 只有一个容器名/卷/配置（`:133-158`），`bridge.js` 只有一个全局 `ControlLock`/CDP 代理（`:161,193-203`），要做多实例需要实例注册表、端口/卷/Profile 路由、每实例锁/空闲/限额/生命周期与 UI，属于独立项目；建议先单 Sidecar + 明确并发限制/拒绝，待需求证明后再立项。
  2. 共享 HTTP MCP 先限定“单节点、单/可信 Agent、只读或明确接受共享 Profile 风险”的灰度试点；对多 Agent 并发写、登录态隔离仍保持各 Agent 独立 stdio 或独立 Sidecar；不要在没有隔离实测前默认全员切换。
  3. 平台 MCP 网关暂不依赖 Paseo `/mcp`（方案已正确指出 `daemon.mcpServer` 被删除）；优先 agents-hub 登记 HTTP URL + remote-browser 托管。若认证/Origin 反向代理实现过重，可评估成熟反向代理/官方 SDK 组件，但需以锁定版本实测为前提（本审核未验证上游 HTTP 认证能力）。
  4. Playwright MCP 预装版本选择需锁定并校验产物（含完整性/离线安装），所有 Agent 的配置入口路径在宿主/容器/Paseo/CloudCLI 下可达；若 stdio 回退路径不可达，应保留 `npx` 但固定版本作为过渡，并明确网络依赖。

---

## 6. 阶段计划、质量门禁、测试、部署与回退审核

### 6.1 阶段计划判定

| 阶段 | 方案内容 | 审核结论 |
|---|---|---|
| P0 取证 | 只读分类进程/审计/cgroup | 合理且必要；需补“不读 environ/cmdline 敏感参数”、采样频次/时长、基线对照；P0 产出应包含《进程归属表》（PID 树、PGID、cgroup、starttime、角色）与审计计数，作为 H2/M1 的判定依据 |
| P1 低风险止血 | 固定版本/预装 + 收敛绑定 + 探测单飞/TTL + probe 组杀 + Paseo stop + 诊断字段 | **粒度过大**：同时触及默认行为、UI/数据迁移、Go/Node 进程管理。建议拆为 P1a 代码安全修复（probe/stop，带单测，不改默认预设）→ P1b 版本固定与预装（先选定路径/离线验证）→ P1c 绑定收敛与迁移（先 dry-run/备份，可逐 Agent 回退） |
| P2 共享化试点 | remote-browser 托管回环 HTTP + agents-hub HTTP 预设/回退 | 需前置 H1/H2/H3 设计，否则无法验收；且需先完成逐 Agent 兼容/隔离/认证/生命周期测试与小范围灰度，再考虑默认变更 |
| P3 隔离与限额 | 多 Sidecar 或上下文隔离、cgroup swap 限额、监控页 | 范围偏大且依赖未验证的 cgroup 权限/多实例架构；建议把“监控最小只读指标”与“多 Sidecar/Context 隔离”拆开，后者单独立项设计评审 |
| 回退 | 恢复本次目录/绑定/配置并重启对应插件，不重建自宿主容器、不批量 pkill | 原则正确；需补具体备份范围（变更前目录/绑定/台账；不在文档中导出密钥）、恢复命令、逐 Agent 校验、部分同步失败的重试；重启 Paseo/插件会中断 Agent 会话，需维护窗/用户确认与自宿主容器门禁（AGENTS.md 第 6.3 节） |

### 6.2 质量门禁与测试缺口

方案未给出任何可执行门禁命令和测试清单。建议至少补齐：

1. **agents-hub Go 单测**：migration（旧目录→新目录、幂等、用户定制保留、回退到 stdio、缺失 secret、partial sync error）、render 全格式（含 headers/http、`***` 不覆盖真实密钥）、probeStdio 进程组/取消/超时/孙进程、single-flight/cooldown/TTL、`PUT` 冲突/confirm 规则。
2. **remote-browser Node 测试**：共享 MCP 启停/健康/崩溃重启/端口冲突、Sidecar idle stop→wake→CDP 恢复、Origin/Host/header 认证（无 Origin、合法/非法 Origin、错误 token、Host 伪造）、ControlLock 行为（按最终契约）、多客户端并发（如承诺隔离）。
3. **Paseo 测试**：配置 schema 兼容（`mcpServer` 删除路径已有 `tests/frontend/paseo-plugin-contract.test.mjs:199,233`）、停止/崩溃/重启进程树与孤儿、Windows 分支、日志脱敏。
4. **前端/架构门禁**：改动 `plugins/agents-hub/ui/index.html` 或 `wwwroot` 时执行仓库既有门禁（`frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs` 等，见 AGENTS.md 第 9 节）；若新增 WebHost 指标接口需补 `LinuxArch005/008/024` 与 API Key 权限声明及 AOT DTO 检查。
5. **真机/在线验收**：按 `docs/testing/multi-agent-browser-mcp-verification-playbook.md` 的格式矩阵与 `scripts/accept-live.ps1` 声明式用例（可扩展 `PLG-*`/`UI-*`）逐 Agent 执行 initialize/tools/list/真实浏览器调用；覆盖 claude/codex/opencode/cmdc/gemini/agy/qwen/dsh（以及明确是否覆盖 `ui-assistant`）；分别记录配对/直连、人工接管、共享模式并发登录态、错误回退。
6. **可观察性验收**：PSS/SwapPss/PSI 采集在无权限/无 PSI 内核时返回明确不可用状态而非静默 0；探针残留/进程组消失、Sidecar 空闲停止、共享 MCP 重启计数、审计字段不含命令/环境/密钥；验收周期与样本量足以区分自然回落与泄漏（`docs/agent-memory-analysis.md` 第 4/7 节已有方法）。
7. **部署/回退验证**：单节点（如 Dev 或 ProdForDev）灰度，记录变更前后配置文件差异与 `mcp_managed.json`；分别验证仅恢复目录定义、仅恢复绑定、仅恢复单 Agent 配置三条回退路径；确认不触发自宿主容器重建，不批量 `pkill`，不在未确认时重启生产容器。

### 6.3 必须可观察的最终验收（建议纳入方案）

- 稳态：4 个测试会话共享模式下无 `npm exec`/`sh` 包装，浏览器 MCP 服务进程数 = 1；隔离模式下 Sidecar 数 ≤ 显式配置上限。
- 空闲/唤醒：空闲 TTL（测试用可配置短值 + 真实 30 分钟各一次）后 Sidecar 停止，下一次浏览器工具调用成功且只重建预期组件；无同角色重复 MCP 进程。
- 探针：2 轮单服/全量探测含超时/取消，5s 内无探针进程组残留；不产生 `PPID=1` 且带 owner 标记的探针残留；审计可解释。
- 迁移/回退：旧目录迁移前后各 Agent 配置可 diff 校验；单 Agent 回退不影响其他 Agent；故障注入后可重试收敛。
- 安全：非法 token/非回环 Host/非法 Origin 被拒绝，无 Origin 的本机客户端可用；密钥不出现在日志、审计、目录公共视图和预览；仅回环监听。
- 资源：同负载下 `MemAvailable` 稳定或改善，PSI/Swap 无持续恶化，插件 cgroup 未触发意外 OOM 且限额归属可核对。

---

## 7. 审核结论清单（按严重度）

| 严重度 | 编号 | 方案章节 | 核心问题 | 影响与结论 |
|---|---|---|---|---|
| 高 | H1 | 4.1、4.4、6 | 存量预设无 schema/迁移；共享 `Server` + `mcpId->agentIds[]` 不支持按 Agent 回退；UI 按 ID 覆盖且未校验 confirm；遗漏 `ui-assistant` | **阻断 P1/P2 默认切换**：先定双 ID 或覆盖模型 + 幂等迁移 + 逐 Agent 同步/回退设计 |
| 高 | H2 | 2.3、4.2、4.4、5.2 | Sidecar 空闲停止/重启后共享 Playwright MCP 的 CDP 连接不能靠现有代理唤醒/客户端 initialize 恢复；idle 口径未定义（仅客户端 WS 数据刷新） | **阻断共享化上线**：补 MCP↔Sidecar 生命周期状态机与空闲定义，增加停止/崩溃/唤醒真机测试 |
| 高 | H3 | 4.1 安全 | HTTP 认证 token 的发行/存储/轮换/跨插件同步未定义；token 会复制到多 Agent HOME；Origin/Host 校验无实现落点；probe 重定向带密钥风险；缺 header 命名约束 | **阻断共享化上线**：定所有权与配置契约、认证/校验实现位置、失败回退和密钥暴露红线，补安全测试 |
| 高 | H4 | 4.4、5.2 | “人工 takeover 只阻断写操作”与代码不符：`checkAgentWrite` 未被调用，HUMAN 拒绝全部新 WS，已建 WS 不拦截；多 Sidecar 隔离缺少每实例锁/路由设计 | **纠正验收基线**并决定是否实现方法级拦截；多实例隔离拆为独立设计 |
| 中 | M1 | 4.3 | Go `Pdeathsig` 线程绑定陷阱、`CommandContext` 仅默认杀直接进程、PGID 复用、`WaitDelay`/管道、owner 标记继承/伪造、Paseo detached 后的监督/孤儿与 `jobs.js` 无 SIGTERM 阶段；cgroup 清理不杀进程 | 按“主机制=组杀/监督+cgroup，Pdeathsig 非主保障”修订，补覆盖孙进程/逃逸/取消/父退出的测试 |
| 中 | M2 | 4.1、4.2、P3 | “插件共享运行时目录”不存在、包版本/离线/路径/多节点未定义；MCP 端口/配置/manifest 未定义；共享进程与 bridge 同 cgroup 的 OOM 风险；多 Sidecar 非简单复用 profileSubdir | 补安装与端口/IPC 契约、cgroup 归属与测量、多实例单独立项 |
| 中 | M3 | 5、6 | 缺可执行门禁/测试命令、备份/恢复文件清单、部分同步失败处理、回退验证；P1 粒度过大；监控指标缺权限/无 PSI 降级与 WebHost 架构门禁工作项 | 拆阶段并写清门禁、测试矩阵、备份回退与指标契约 |
| 低 | L1 | 2.1、4.2 | 遗漏 `ui-assistant` 插件目标和 CloudCLI/Paseo/Orca ExtraPaths 的同步影响；pids 数字引用 128 而非实际清单 | 补入清单/兼容矩阵；引用真实 manifest 值 |
| 低 | L2 | 2.3、4.4 | 验证手册同样错误描述 HUMAN 写拦截；现有测试 `mcp_test.go:433-458` 锁定旧预设，需同步更新 | 代码落地时同步改测试与 SOP，避免文档/测试漂移 |
| 低 | L3 | 5.1 | PSS/SwapPss/PSI 与 `/proc` 依赖的权限、内核支持、采样成本/保留期未定义；`memory.swap.max` 委派失败静默 | 增加不可用降级、权限预检、错误可观测和采样预算 |
| 低 | L4 | 7 未验证项 | 多项依赖现场/上游验证（Paseo idle 语义、6 个 agy acp 来源、18/8 差额、Playwright HTTP 多客户端/隔离、各 CLI HTTP 兼容） | 保留为门禁前置条件而非事实；未通过前不得宣称隔离/兼容已成立 |

**最终建议**：将 H1–H4 作为方案修订的准入门槛；在 P0 现场取证与 H1/H2/H3 设计完成后，再推进 P1/P2。方案中“先消除按会话复制，再约束驻留，最后补异常树回收”的优先级与复用边界可保留，但需把“共享化收益”与“隔离/生命周期/认证成本”分开评估：在单 Sidecar、单 Profile、全局锁现状未改变前，默认策略应先以**固定版本 + 绑定收敛 + 探测治理 + 进程树加固**降低系统压力；共享 HTTP MCP 仅作为灰度试点，且必须在逐 Agent 兼容、认证、空闲/崩溃恢复和回退均通过可观察验收后，才考虑设为默认。

### M3 补充验收条件

1. 先在开发节点用测试目录演练迁移、重复同步和中途失败。记录插件版本、目录版本、绑定及每个目标文件的摘要。受限备份保留原权限，报告仅记录脱敏结果。出现并发编辑时停止覆盖，逐项比对。
2. 纯插件变更按项目规范用 `scripts/deploy-remote.ps1 -HotUpdatePlugin <id>` 逐个热更。先验证服务端健康，再为一个测试 Agent 切换绑定，保留旧入口。涉及主系统监控的改动独立发布，先过远端构建门禁。未经明确授权不更新 ProdForDev。
3. 若出现跨会话访问、认证绕过、同步部分失败或客户端无法重连，立即停止扩展。安全事件先隔离新端点并撤销相关授权。按变更清单恢复目录、绑定和已写入的目标文件，再回退插件版本。用新会话核对旧工具可调用、未参与灰度的配置摘要不变、无残留新连接。仅回退插件二进制不能证明配置已恢复。
