# 18. 三大基础设施插件（k8s-manager / server-probe / service-manager）防抖、受控代理与真机验收经验书

> **经验来源**：`plugins/_shared/lwtkit`（共享 Go 内核）+ `plugins/server-probe`（18131）+ `plugins/service-manager`（18133）+ `plugins/k8s-manager`（18130）全流程建设与真机验收。
> **适用范围**：任何“需要连接 LWT 远程主机 / 集群 / 外部服务”的 `manifestVersion: 3` 常驻原生 Go 插件。
> **强制门禁**：`scripts/verify-ui-and-agent-contracts.mjs` 的 `[15] 基础设施插件防抖、受控代理与交互完整性共性门禁`（`INFRA-GATE-01 ~ 05`）。

---

## 一、分析与处理流程

### 1.1 先判平台能力，再写插件代码

遇到“插件做不到/必须写桥接”时，第一判据是**平台是否缺能力**：本体系里 LWT 已经内置了 `/api/PluginHostBroker/*`（脱敏远程主机清单 + 受控执行 + 高危二次确认）、`notify-center` 统一通知中枢、`Supervision` 看门狗与 `hot-update` 双轨热更。三个插件的构造原则是：**只写差异（协议驱动、状态机参数、UI），不重写宿主已经提供的安全基础设施**。

盘点顺序固定为四步：

1. `src/LinuxWebTool.WebHost/Features/Plugins/Routes/` → 已有 `PluginHostBroker`、`Invoke`、`Discovery` 等宿主能力；
2. `plugins/notify-center/plugin.json` → `security.allowedCallers` 登记后即可复用多渠道推送与持久化收件箱；
3. `plugins/remote-build`（RemoteHost 联动范式）、`plugins/net-doctor`（零 CGO 探测与冷却去重范式）；
4. `plugins/_shared/lwtkit` → 共享内核（`fsm.go` / `broker.go` / `store.go` / `sse.go` / `notify.go`），新插件直接 `require lwt/shared/lwtkit` + `replace => ../../_shared/lwtkit`，禁止复制粘贴状态机代码。

### 1.2 三种设计模式的落位（状态机 / 适配器 / 策略）

| 模式 | 落位 | 职责 | 反面写法（禁） |
| :--- | :--- | :--- | :--- |
| **状态机 (FSM)** | `plugins/_shared/lwtkit/fsm.go` `TargetStateMachine` | 承载 N-of-M 确认、迟滞阈值、熔断退避、`ShouldSkipProbe` 调度闸门；全部状态变更经 `Evaluate(SampleResult)` 单入口产出 `StateTransition`（含 `Changed`/`ShouldAlert`） | 在 HTTP handler 或定时器里直接写 `if fail > 3 { status = "unhealthy" }`，导致漂移、漏防抖、无法单测 |
| **适配器 (Adapter)** | 各插件 `main.go` 的采集/探测函数（`lwtkit.LwtBrokerClient`、`gopsutil`、`SharedIndexInformer`、`net/http` 探活） | 把异构数据源归一化为 `SampleResult{Success, MetricVal, LatencyMs, ...}` 后喂给状态机 | 适配层直接决定告警文案并直连 `notify-center`，绕过 FSM 的确认态跃迁判断 |
| **策略 (Strategy)** | 每目标一个可配置探测策略（`type` + `interval` + 阈值 + `mode`），存储于 `{stateDir}/*.json` | 不同协议/不同业务 SLA 用同一调度器驱动，策略变更热更新无需改调度代码 | 把策略硬编码为全局常量，或给每种协议各写一套调度循环 |

调度器与状态机的关系固定为：`策略 → 适配器采集 → SampleResult → FSM.Evaluate → StateTransition(Changed && ShouldAlert) → notify-center(dedupKey)`，且调度前先问 `FSM.ShouldSkipProbe(now)`（`Maintenance` / `Orphaned` / `CircuitOpen` 冷却期直接跳过）。

### 1.3 本地设施复用评估矩阵

| 若要实现 | 先看本地设施 | 判定 | 结论 |
| :--- | :--- | :--- | :--- |
| 获取/操作远程主机 | `PluginHostBroker/RemoteHosts`、`RemoteHosts/{id}/exec` | 已具备 | 复用，只存 `lwtRemoteHostId` |
| 本机 CPU/内存/磁盘 | `SystemStatus` API | 已具备 | **只读联邦**，不写宿主 SQLite、不重复落盘 |
| 告警推送 | `notify-center` | 已具备 | 登记 `allowedCallers` + 带 `dedupKey` |
| 进程守护/防崩溃循环 | `supervision.flappingThresholdSec` | 已具备 | 插件只负责自身的业务防抖 |
| 状态机/持久化/SSE | `plugins/_shared/lwtkit` | 已具备 | 直接引用共享模块 |
| 远端 APIServer/内网库直连 | `remote-hosts:tunnel`（候选能力） | 缺口 | 优先走 `ExecRemote` 兜底；新增隧道能力须先补平台并征得确认，而不是在插件里放私钥 |

### 1.4 状态机配置基线（`DefaultFSMConfig`）

| 参数 | 默认 | 说明 |
| :--- | :---: | :--- |
| `FailThreshold` | 3 | N-of-M 连续失败确认 `Unhealthy` |
| `RecoverThreshold` | 2 | 连续成功确认回归 `Healthy` |
| `CircuitThreshold` | 10 | 连续失败进入 `CircuitOpen` |
| `DegradeHighMark` / `DegradeLowMark` | 85 / 75 | 迟滞上下水位，杜绝阈值边缘横跳 |
| `BaseBackoff` / `MaxBackoff` | 15s / 5m | 熔断冷却指数退避 + 随机抖动，防惊群 |
| `AlertCooldown` | 5m | 同 `dedupKey` 告警去重 |

---

## 二、经验技巧

### 2.1 业界主流方案对标与选型结论

| 领域 | 主流参考 | 借鉴点 | 本仓库选型（零 CGO 纯 Go） |
| :--- | :--- | :--- | :--- |
| 服务器探针 | Nezha / Komari / Beszel / `node_exporter` | Push Agent + Pull 兜底双模、指标环形缓冲 | `github.com/shirou/gopsutil/v4`（跨 Linux/Windows/macOS/FreeBSD）+ 标准库 HTTP/SSE |
| 服务探活 | Uptime Kuma / Gatus / Supervisord | 声明式探活（间隔/重试/断言）、状态机≥聚合窗口 | 标准库 `net/http` + `crypto/tls` + 协议驱动（HTTP/TCP/Redis/DB/systemd/docker） |
| K8s 管理 | Headlamp / Lens / K9s | Informer 本地缓存模型替代轮询 | `k8s.io/client-go` `SharedIndexInformer`（纯 Go，无 CGO） |
| 存储 | — | 单文件库、WAL | `modernc.org/sqlite`（纯 Go）或 `lwtkit.AtomicSaveJSON` 原子 JSON |

**零 CGO 纯 Go 的判定标准**：`CGO_ENABLED=0 go build -trimpath -ldflags="-s -w"` 可直接产出静态 ELF，才能在 Alpine 容器里稳定运行（`glibc`/`libsqlite3` 差异是跨机部署失败的第一大来源）。任何引入 C 依赖的库（如 `mattn/go-sqlite3`、需要 gcc 的驱动）一律替换为纯 Go 等价物。

### 2.2 防抖不能只做一层

四层各自解决不同问题，缺一层就会在真机验收暴露：

1. **传输层**：带抖动的指数退避 + 每主机并发/速率预算 + SingleFlight 合并面板刷新；
2. **判定层**：N-of-M 确认 + 迟滞双阈值 + 熔断（`fsm.go` 内实现，被单测覆盖）；
3. **告警层**：`AlertCooldown` 冷却窗 + `dedupKey` + 级联抑制（主机 `Offline` 时抑制其上的服务/集群衍生告警）；
4. **展示层**：SSE 按 500ms~1000ms 聚合成增量帧；标签页隐藏时降频。

### 2.3 首次添加目标必须“立即入状态机”，但 UI 不得谎报

新建目标时把状态置为 `Initializing` 并**立刻**投递一次采集（后台 Goroutine），UI 侧用中性文案“已添加，正在首次探活……”（如 `service-manager` 的 `toast('已添加服务，正在首次探活...')`）。因为 `FailThreshold=3`，首轮探测失败不会立刻变红，两轮之间的时间窗内如果 UI 直接显示 `Healthy`/`Unhealthy` 都会与真机矛盾——这是“首次添加探活延迟”类缺陷的根因，不是加大超时能解决的。

### 2.4 受控代理（Broker）三条铁律

- **只存引用不存凭据**：目标模型里只有 `lwtRemoteHostId`，绝不出现 `id_rsa` / `id_ed25519` / `.ssh/` / `BEGIN ... PRIVATE KEY` 等私钥路径或明文密码；
- **能力最小化**：只读主机清单声明 `remote-hosts:read`，需要执行才要 `remote-hosts:exec`，会改远端状态才要 `high-risk:confirm` 并在 `prepare/confirm` 双阶段走确认（参考 `service-manager`、`k8s-manager` 的 `PrepareConfirm`/`ConsumeConfirm`）；
- **宿主删除即失效**：每次调度前校验主机是否仍存在，不存在则置 `Orphaned` 并停止探测，避免僵尸引用持续刷错误日志。

### 2.5 UI 交互完整性清单

- 禁止 `alert()` / `confirm()` / `prompt()`：iframe 里阻塞弹窗会冻结宿主模态状态，必须用页面内 Toast（`#toast`）与非阻塞确认区；
- 所有按钮都要有可见反馈（成功/失败都 Toast，不要静默失败）；
- 布局一律 `* { box-sizing:border-box }` + 容器 `flex-wrap:wrap` + 卡片 `grid-template-columns:repeat(auto-fill,minmax(300px,1fr))`，长文本 `word-break`，`pre` 用 `overflow:auto`，防止 `subpath_proxy` 的窄 iframe 里横向溢出；
- “无可视化入口”类问题根因是插件只在后台跑服务而没有 `ui.entry` 页面：`manifestVersion:3` 插件必须自带 `ui/entry` + `ingress.routes(purpose=web, auth=platform_session, transport.mode=subpath_proxy)`，否则宿主面板里无处可点。

---

## 三、通用脚本与命令范式

### 3.1 共享内核构建与竞态自检

```bash
cd plugins/_shared/lwtkit && go test -race ./...
# 三个插件（均为静态 ELF）
cd plugins/server-probe    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o server-probe cmd/server-probe/main.go
cd plugins/service-manager && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o service-manager cmd/service-manager/main.go
cd plugins/k8s-manager     && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o k8s-manager cmd/k8s-manager/main.go
```

### 3.2 插件二进制热更（与 WebHost 热更分离）

```bash
# 双轨热更一：插件二进制/清单/UI（5~8s，零容器停机，优先）
pwsh -File scripts/deploy-remote.ps1 -HotUpdatePlugin server-probe
pwsh -File scripts/deploy-remote.ps1 -HotUpdatePlugin service-manager
pwsh -File scripts/deploy-remote.ps1 -HotUpdatePlugin k8s-manager
# 容器内/无 pwsh 环境（POSIX + Node，零外部依赖）
node scripts/hot-update-plugin.mjs --plugin server-probe
node scripts/hot-update-bundle.mjs            # HotBundle 打包/在线替换
```

> **关键区分**：WebHost（C# 宿主）自身的热更走 `HotUpdateBundle`；**插件二进制热更走 `HotUpdatePlugin`**。二者产物、替换路径与生效时机都不同，混用会出现“插件代码已换、宿主仍加载旧清单”或反之。宿主重启后按清单重新拉起进程，插件 `supervision.autoStart` 决定是否随宿主自启，`autoStart=false` 时必须手动触发一次启动。

### 3.3 热更后的 API 复核

```bash
# 1) 健康探针必须秒回（200ms 级，禁止同步做远端连接）
curl -fsS http://127.0.0.1:18090/plugins/server-probe/health
# 2) 插件列表/清单已指向新版本
curl -fsS http://127.0.0.1:18090/api/Plugins | jq '.[] | select(.id|test("probe|service-manager|k8s-manager"))'
# 3) 受控代理未泄露私钥字段
curl -fsS http://127.0.0.1:18090/api/PluginHostBroker/RemoteHosts | jq '.[0] | keys'
# 4) 显式启动/重启插件（autoStart=false 或热更后需要拉起时）
curl -fsS -X POST http://127.0.0.1:18090/api/Plugins/server-probe/start
```

### 3.4 Playwright(Chromium) 浏览器验收

```js
// 真机验收：登录宿主 → 打开插件页 → 断言无阻塞弹窗、Toast 出现、无横向溢出
const { chromium } = require('playwright');
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto('http://127.0.0.1:18090/plugins/k8s-manager/');
const overflowX = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
page.on('dialog', (d) => { throw new Error(`出现阻塞弹窗: ${d.message()}`); });
await page.click('#refreshBtn');
await page.waitForSelector('#toast', { state: 'visible', timeout: 5000 });
if (overflowX) throw new Error('subpath iframe 内出现横向溢出');
await b.close();
```

配套：`scripts/verify-layout-smoke.mjs` 覆盖 1024/1280/1440 三档，`printWidth` 由 `overflowX` 度量；`scripts/verify-ui-and-agent-contracts.mjs` 负责静态契约与共性根因门禁。

### 3.5 共性门禁（必须全绿）

```bash
node scripts/verify-ui-and-agent-contracts.mjs   # 含 [15] INFRA-GATE-01~05
```

---

## 四、典型问题与共性根因解法

### 4.1 共性根因一：WebHost 热更与插件二进制热更分离

- **现象**：改完插件代码热更后，UI 文案变了但接口行为没变（或反之）；重启容器才“偶尔”生效。
- **根因**：把宿主热更（`HotUpdateBundle` 替换 WebHost 产物）与插件热更（`HotUpdatePlugin` 替换插件 ELF/清单/UI 并重启插件进程）当成同一件事；插件 ELF 未替换时宿主 `liveness` 仍由旧进程应答，看起来“热更成功”。
- **解法**：插件代码严格只走 `HotUpdatePlugin`（或 `hot-update-plugin.mjs`）；热更后按 3.3 复核 `/health` 与 `/api/Plugins` 版本号；`autoStart=false` 的插件热更后必须显式 `start`。

### 4.2 共性根因二：本机节点初始化盲区

- **现象**：插件启动后面板为空，只有手动点“添加”，本机才出现；或本机节点重复采集写入宿主库导致指标口径不一致。
- **根因**：初始化逻辑只枚举了 `PluginHostBroker/RemoteHosts`，没有把“本机”作为隐式节点纳入；同时把本机指标准备工作掺进了宿主 `SystemStatus` 的写路径。
- **解法**：启动时先持久化 `stateDir` 快照 → 后台 Goroutine 拉远程主机清单 → 无条件保证存在一个“本机”节点（只读联邦 `/api/SystemStatus`，不写宿主库），并把“主机已删除 → `Orphaned`”的清理一并放在同一个同步流程里。

### 4.3 共性根因三：首次添加探活延迟与防抖状态机协同

- **现象**：刚添加目标，卡片在“健康/异常”之间闪，或长时间显示 `Initializing` 被当成卡死。
- **根因**：UI 只认识终态（`Healthy`/`Unhealthy`），而状态机故意在 `FailThreshold` 之前停留在 `Initializing`/`Suspect`；同时首轮采集被排到了下一个调度周期（等一个 `interval`），观感上就是“没反应”。
- **解法**：添加后入队**立即**采集一次并在 UI 用中性文案 + Toast 提示；状态徽章覆盖全部状态（`Initializing`/`Suspect`/`Degraded`/`Recovering`/`CircuitOpen`/`HalfOpen`/`Maintenance`/`Orphaned`），不要用 `Healthy` 兜底未知态；`CircuitOpen` 冷却期通过 `ShouldSkipProbe` 跳过，而不是把失败计数清零。

### 4.4 共性根因四：受控 Broker 最小权限与零私钥透传

- **现象**：插件在容器里被拒（capability not granted），或被安全审计判定私钥外泄风险。
- **根因**：能力声明与调用不匹配——只读清单却申请 `exec`，或需要二次确认的写操作只声明了 `remote-hosts:exec`；以及在插件里直连 SSH / 拼 `-i ~/.ssh/id_rsa`，绕过 `PluginHostBroker`。
- **解法**：统一 `lwtkit.NewLwtBrokerClientFromEnv()`，清单只声明真正用到的最小能力；写操作走 `PrepareConfirm` → `ConsumeConfirm` 并声明 `high-risk:confirm`；插件源码与产物目录禁止出现私钥路径/明文私钥（`INFRA-GATE-03` 静态扫描 + `git` 预提交熵门禁双保险）。

### 4.5 共性根因五：无可视化发现入口与 UI 交互完整性缺失

- **现象**：插件端口起得来、API 也通，但用户在宿主面板里找不到入口；或点了按钮页面卡死（阻塞弹窗）、窄屏横向溢出。
- **根因**：只声明了 `network.port` 没声明 `ingress.routes`（`purpose=web`、`auth=platform_session`、`transport.mode=subpath_proxy`），或用了 `alert()`/固定像素宽度。
- **解法**：`plugin.json` 三件套齐备（`ui.entry` + `ingress.routes` + `subpath_proxy`/`platform_session`）；前端零 `alert()/confirm()/prompt()`，统一 Toast + 非阻塞确认；CSS 以 `box-sizing:border-box` + `flex-wrap` + `auto-fill minmax` 为基线，并用 `verify-layout-smoke.mjs` / Playwright 在 1024/1280/1440 三档实测 `scrollWidth <= innerWidth`。

### 4.6 门禁与根因映射表

| 门禁 | 覆盖的共性根因 | 校验内容 |
| :--- | :--- | :--- |
| `INFRA-GATE-01` | 4.3 防抖状态机协同 | `plugins/_shared/lwtkit/fsm.go` 存在；N-of-M（`FailThreshold`/`RecoverThreshold`）、迟滞（`DegradeHighMark`/`DegradeLowMark`）、熔断退避（`CircuitOpen`/`HalfOpen`/`Backoff`）实现齐备；`go test -race ./...` 通过 |
| `INFRA-GATE-02` | 4.5 发现入口与端口冲突 | 三插件均 `manifestVersion: 3`、`subpath_proxy`、`platform_session`、端口互不冲突且全仓唯一、且登记在 `notify-center` `security.allowedCallers` |
| `INFRA-GATE-03` | 4.4 最小权限与零私钥 | 三插件均使用 `PluginHostBroker`（`NewLwtBrokerClientFromEnv`），声明 `remote-hosts:read`/`remote-hosts:exec`，执行写操作的插件额外声明 `high-risk:confirm`，且无硬编码私钥路径/明文私钥、无绕过 Broker 的直连 SSH |
| `INFRA-GATE-04` | 4.1/4.2 持久化与就绪、4.5 交互完整 | 三插件 `arguments` 含 `{stateDir}` 且有 `AtomicSaveJSON/LoadJSON` 持久化；`/health` handler 不阻塞（无远端调用）；`probes.liveness` 指向 `/health`；UI 无 `alert(`、有 `toast`、有 `box-sizing:border-box` + `flex-wrap` + `auto-fill/minmax` 安全布局 |
| `INFRA-GATE-05` | 经验固化 | 本经验书存在，包含四章节结构，并在 `docs/plugin-development-guide/README.md` 登记链接 |
