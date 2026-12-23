# Next Terminal 复用可行性与 LWT Web 终端 / 硬件监控增强架构方案

"> 状态：Phase 0 + Phase 1 已实施（Phase 2 可选项 SSE/全局提醒/磁盘 SMART 采集/会话信号/zmodem/SQLite 迁移按计划保持未实施）
> 实施日期：2026-12-23（仅增量增强，未引入第三方依赖，未修改 `liblinuxwebtool_pty.so`）
> 范围：`/tmp/next-terminal`（next-terminal 公开仓库快照，commit `2403cc3`，2026-12-19）与当前项目 WebToolForLinux (LWT)
> 约束：本文档仅作方案论证，不修改任何业务源码；示例凭据与地址一律使用占位符。

---

## 1. 核心结论 (Executive Summary)

1. **不能直接复用 next-terminal 的后端或前端源码**：
   - **已核实**：`/tmp/next-terminal/README.md:12` 明确声明 *"Starting with v2.0.0, the backend code for this project is no longer open source."*；仓库内无 Go 后端服务代码（仅 `src/react-i18next/locales/system-events/locales.go` 一个 locale 文件），仓库实际是前端 SPA（`src/main.tsx:36` React 19 + Vite 8 + AntD 6 + Tailwind 4，`package.json:34,35,48,57,76`）。
   - **已核实**：许可证为 Apache-2.0（`/tmp/next-terminal/LICENSE` 末尾 "Copyright 2025 dushixiang"）。Apache-2.0 允许借鉴/衍生，但须保留声明；而 LWT 前端为 Vue 3 原生 ESM 零构建（`wwwroot/app/index.html:31-32` 通过 importmap 引入 vendored xterm 5.5.0），引入 React/Vite/AntD 会直接破坏零构建约束与 `frontend-gate.cjs` 门禁。
2. **可借鉴的是「交互模式、协议字段语义、状态机与组件拆分思路」，不是代码**：
   - Web 终端侧：`TerminalRuntime` 单一职责封装（xterm + FitAddon + WebSocket + resize/ping/dispose，`/tmp/next-terminal/src/pages/access/terminal/terminal-runtime.ts:38-161`）、SearchAddon 搜索（`AccessTerminal.tsx:274,291-297`）、移动端 visualViewport 高度锁定（`AccessTerminal.tsx:672-750`）、Ping 延迟显示（`AccessTerminal.tsx:489-495,893-895`）、WebSocket 断线关闭码表（`terminal-disconnect.ts:5-25`）、会话内主机进程/网络工具（`AccessHostTools.tsx:17-40`、`api/terminal-tools-api.ts:1-66`）。
   - 硬件/系统监控侧：监控总览 + 阈值/告警状态 + 全局 critical 弹窗（`SystemMonitorPage.tsx:99-110`、`use-global-monitor-status.tsx:10-64`）、SVG 半环仪表盘 `GaugeMetricPanel`（`components/GaugeMetricPanel.tsx`）、CPU user/system 分段进度条 `CpuProgressBar`（`components/CpuProgressBar.tsx`）。
3. **LWT 已有底座非常完整，增强应以「增量适配」为主**：
   - 后端 PTY：`liblinuxwebtool_pty.so` + `CrossPlatformPtyEngine` + `PtySessionManager` + `BackgroundPtySession`（回放缓冲、序列号、takeover、readOnly 镜像、KeepAlive）已覆盖 next-terminal 的会话能力，且更贴合容器/宿主/SSH 多目标（`src/LinuxWebTool.Infrastructure/Features/Terminal/Platform/PtySessionManager.cs:7-118`、`BackgroundPtySession.cs:5-120`）。
   - 前端终端：xterm 5.5.0 已 vendored（`vendor/xterm.js`），`TerminalView.js`（1501 行）已有标签页、移动端软键栏、OSC52 剪贴板、会话轮询、KeepAlive 托盘、路由 keepAlive、失效会话自愈；`useRemoteTerminalSession.js` 已抽取 SSH 终端 composable。
   - 系统监控：`SystemStatusController` 提供即时 + 4 类历史接口（`SystemStatusController.cs:16-63`），`SystemStatusSampleService` 两级采样（`SystemStatusSampleService.cs:9-16`），`SystemStatusView.js` 已有 uPlot 曲线、进程 Master-Detail 采样浏览器、硬件设备折叠展示（`SystemStatusView.js:120-123,541-570`）。缺口主要在：**硬件/GPU 仅静态设备清单（无实时指标/温度/健康）**、**前端 10s 轮询无 SSE/WS 推送、无阈值告警状态机与全局提醒**、**终端内无会话级主机进程/网络工具、无终端内搜索、无延迟指示**。
4. **推荐方案**：**零新增依赖、零后端协议破坏的「借鉴式增强」**：
   - 终端：抽出可测纯模块（`TerminalSearchController` / `TerminalLatencyProbe` / `terminalLink` 等）+ 复用现有 `TerminalKeyBar`、`useTerminalKeyInput`、`terminalClipboard`；后端仅做**可选、向后兼容**的扩展（WS 帧新增 `type:"ping"/"pong"` 控制帧，或前端纯应用层 ping；只读诊断接口 `/api/terminal/Sessions/{id}/Processes` 与 `/Network` 复用 `SystemStatusProvider` 的 `/proc` 采集能力，不引入命令执行/审计侵入）。
   - 监控：后端新增硬件动态采集适配器（`IHardwareMetricProvider` 策略，按可用性探测 `nvidia-smi` / `/sys/class/hwmon` / `smartctl` / `df` 等，全部容错降级、缓存 TTL），扩展 `SystemStatusResult` 可选字段（向后兼容，AOT 序列化上下文登记）；前端在 `SystemStatusView` 增加「硬件健康/告警」区块与阈值判定纯函数，可选 SSE 通道复用既有采样服务（不新增后台轮询负载）。
5. **交叉影响结论**：与 `liblinuxwebtool_pty.so`、移动端软键栏、容器终端、工作台托盘、KeepAlive、`frontend-gate.cjs`、AOT 裁剪、监控采样通道均**可控、无硬冲突**，但存在 5 个必须规避的风险点：文件行数门禁（`FE-FILE-SIZE-LIMIT`：views ≤2000、非 views ≤400，`frontend-gate.cjs:969-977`；`RemoteHostsView.js` 已 1900 行）、xterm 版本差异（LWT 5.5.0 vs next-terminal 6.0.0，不能照搬 `allowProposedApi` 依赖的 API）、WS 协议兼容（LWT 已用 `v=2` JSON 帧 + 关闭码 4401/4404/4409/4410/4411）、AOT 反射序列化、以及系统监控采集开销（外部命令 `lspci/lsusb/lsmod/nethogs` 已较慢，硬件动态采集必须缓存+降级）。

---

## 2. 目标 / 非目标 / 约束

### 2.1 目标
- 评估并给出可落地的 Web 终端体验增强方案（搜索、延迟指示、会话级进程/网络工具、断线重连提示统一、移动端细节）。
- 评估并给出硬件状态监控与交互增强方案（GPU/传感器/磁盘健康、阈值告警、全局提醒、历史趋势）。
- 明确与现有 PTY、移动端、容器终端、工作台托盘、KeepAlive、前端门禁、AOT、插件体系的交叉影响与隔离策略。

### 2.2 非目标
- 不引入 next-terminal 后端（闭源且技术栈 Go/SSH/RDP/VNC 协议栈，与 LWT 定位不同）。
- 不引入 React/Vite/AntD/Tailwind 构建链、不引入 npm 运行时依赖、不替换 Vue 3 原生 ESM。
- 不做 RDP/VNC/Guacamole、不做终端会话录像/审计回放（LWT 已有操作日志体系，另行评估）、不做多用户协作共享（next-terminal Join/Exit 模式）——除非后续明确需求。
- 不修改 `liblinuxwebtool_pty.so` C 接口，不改变现有 WS 帧默认语义。

### 2.3 约束（已核实）
| 约束 | 证据 |
| :--- | :--- |
| 前端纯原生 ESM + Vue 3（vendored `vue.esm-browser.prod.js`）+ CSS Variables，零构建 | `wwwroot/app/index.html:21,31-32`；`AGENTS.md` §1 |
| xterm 版本 5.5.0 + `@xterm/addon-fit`，经 importmap 加载 | `vendor/xterm.js` 头部注释；`index.html:31-32` |
| 后端 .NET 10 Native AOT，JSON 走 `AppJsonSerializerContext` 源生成 | `AppJsonSerializerContext.cs:51-62,159` |
| 前端门禁 `frontend-gate.cjs`：views ≤2000 行、非 views ≤400 行、禁止 views 互引、禁止 localStorage 直用、WS 禁止明文 token | `frontend-gate.cjs:10-24,522-553,792-795,969-977,1497-1511` |
| 终端 KeepAlive 路由 | `router/index.js:12`（`meta: { keepAlive: true }`）；`TerminalView.js:1096-1112` |
| 移动端软键栏与软键盘适配已实现 | `docs/mobile-terminal-keybar-and-soft-keyboard-architecture-plan.md`；`TerminalKeyBar.js`、`useTerminalKeyInput.js` |
| 系统状态采样：整机 60s，磁盘/网络/进程基线 30min / 异常 10min | `SystemStatusOptions.cs`；`SystemStatusSampleService.cs:9-16` |
| 凭据红线：文档不得含真实密钥，不读 `env/` | `AGENTS.md` §7 |

---

## 3. 现状核实

### 3.1 next-terminal 仓库事实（已核实）
| 项 | 事实 | 证据 |
| :--- | :--- | :--- |
| 仓库性质 | 仅前端 SPA；v2.0.0 起后端闭源 | `README.md:12`；`src/main.tsx:36` |
| 技术栈 | React 19.3、Vite 8.4、TypeScript 7、AntD 6、Tailwind 4、xterm 6、Recharts 3、TanStack Query | `package.json:26-76` |
| 许可证 | Apache-2.0 | `LICENSE` |
| 终端运行时 | `TerminalRuntime` 封装 xterm/FitAddon/ResizeObserver/WS/1s ping/dispose | `terminal-runtime.ts:38-161` |
| 终端协议 | 单字符前缀消息类型 `0=Error,1=Data,2=Resize,3=Join,4=Exit,5=DirChanged,6=BinaryData,7=AuthPrompt,8=AuthReply,9=Ping` | `src/pages/access/Terminal.ts:1-10` |
| 终端能力 | 搜索（SearchAddon）、右键粘贴、选择自动复制、Ctrl+F 搜索、移动端 6 键快捷栏、visualViewport 高度、Ping 延迟、zmodem 文件传输、主机进程/网络面板 | `AccessTerminal.tsx:274,291-297,489-495,672-750,760-767,893-895`；`AccessHostTools.tsx`；`lrzsz/zmodemController.ts:158` |
| 监控页 | 5s 轮询 overview；全局 60s 轮询 critical 弹窗（sessionStorage 抑制重复）；Gauge 半环仪表盘；CPU 分段条 | `SystemMonitorPage.tsx:99-102`；`use-global-monitor-status.tsx:10-64`；`components/GaugeMetricPanel.tsx`；`components/CpuProgressBar.tsx` |
| 监控接口 | `/admin/monitoring/overview`、`/global-status`、`/alerts/acknowledge`（仅前端 API 定义，后端闭源） | `api/monitoring-api.ts:146-172` |

### 3.2 LWT 终端现状（已核实）
| 项 | 事实 | 证据 |
| :--- | :--- | :--- |
| PTY 原生库 | `liblinuxwebtool_pty.so` 由 C 实现，`LinuxNativePty` 动态加载 | `native/linuxwebtool_pty.c`；`LinuxNativePty.cs:11` |
| 会话管理 | 最大 16 会话、输出缓冲 1MB、空闲 120s 清理、退出保留 300s、一次性附着票据 | `PtySessionManager.cs:22-29,76-94` |
| 会话输出 | `BackgroundPtySession` 序列号 + 环形历史 + 截断标记 + 单写者 takeover + 只读镜像 | `BackgroundPtySession.cs:60-92,190-220` |
| 会话能力 | 保留(keepAlive)、重命名、切换目录(OSC133 空闲注入 `cd --`)、多目标 container/host/docker:<id> | `TerminalController.cs:143-341`；`BackgroundPtySession.cs:127-160` |
| WS 端点 | `/api/terminal/ws/{sessionId}`，`v=2` JSON 帧 `{type:'input'|'resize'}`，关闭码 4401/4404/4409/4410/4411，帧上限 64KB，resize 1..500×1..200 | `TerminalEndpoints.cs:28-180` |
| 前端终端 | xterm 5.5.0 + FitAddon；多标签；`term.onData` 发送 `{type:'input'}`；ResizeObserver 防抖 fit；重连 3 次；剪贴板 Ctrl+C/V 与 OSC52；会话轮询 | `TerminalView.js:426-476,500,629,724-734`；`terminalClipboard.js` |
| 移动端 | `TerminalKeyBar`（一次性修饰键、DECCKM 实时读取、长按连发、粘贴兜底）、visualViewport CSS 变量 | `TerminalKeyBar.js`；`useTerminalKeyInput.js` |
| SSH 远程终端 | `useRemoteTerminalSession.js` 复用同一套 keyInput/clipboard，`RemoteHostsView.js` 1900 行 | `useRemoteTerminalSession.js:1-60`；`wc -l` |
| 缺口 | 无终端内搜索；无 ping/延迟指示；无会话级进程/网络工具；无"查找高亮"；断线提示已有但无"重连倒计时" | `TerminalView.js` 检索无 `SearchAddon`/`ping` |

### 3.3 LWT 系统监控现状（已核实）
| 项 | 事实 | 证据 |
| :--- | :--- | :--- |
| 即时接口 | `GET /api/SystemStatus` 返回 Host/Cpu/Memory/Disks/Networks/Top 进程/Hardware/SampledAt | `SystemStatusController.cs:16-21`；`SystemStatusModels.cs:101-118` |
| 历史接口 | History / DiskHistory / NetHistory / ProcessHistory / ResourceHistory（hours 上限 720） | `SystemStatusController.cs:24-63` |
| 采集 | Linux `/proc` + `df -kP` + `ps` + `lspci/lsusb/lsmod` + 可选 `nethogs`；Windows 降级 | `SystemStatusProvider.cs:10,407,504-513,581-680` |
| 硬件模型 | `HardwareDevice { Type(gpu/pci/usb/kernel_module), Name, Description, IsGpu }` 仅静态清单 | `SystemStatusModels.cs:93-100`；`SystemStatusProvider.cs:581-680` |
| 后台采样 | `SystemStatusSampleService` 整机 60s，资源两级采样 | `SystemStatusSampleService.cs:9-16` |
| 前端 | `SystemStatusView.js` 677 行：uPlot 三图（usage/net/disk）、10s `setInterval` 轮询、`onActivated/onDeactivated` 启停、硬件默认折叠、进程 Master-Detail 采样浏览器 | `SystemStatusView.js:120-123,238-295,346-368,541-570` |
| 已有测试 | `tests/frontend/system-status.test.mjs`（STATUS-03 等）、`terminal-*.test.mjs` | `tests/frontend/` |
| 缺口 | 无 GPU 利用率/显存/温度、无 CPU 温度/风扇/磁盘 SMART、无告警阈值状态机与全局提醒、无 SSE/WS 推送（10s HTTP 轮询） | 检索 `SystemStatusView.js`/`SystemStatusProvider.cs` 无相关字段 |

---

## 4. 可行性分析与方案对比

### 4.1 代码复用 vs 模式借鉴

| 候选资产 | 直接复用 | 借鉴 | 结论 |
| :--- | :--- | :--- | :--- |
| next-terminal 前端组件（React/AntD） | ❌ | ✅ 交互/状态机 | 不可直接复用；参考 SearchAddon 使用、visualViewport 逻辑、Ping 展示、HostTools 面板信息架构 |
| next-terminal `Terminal.ts` 协议 | ❌ | ⚠️ 语义参考 | LWT 已有更完整 `v=2` JSON 协议 + 序列号回放 + 关闭码；不切换为单字符前缀协议 |
| next-terminal zmodem2 | ❌ | ⚠️ 后续可选 | LWT 文件管理已有上传下载与终端文件切换；zmodem 依赖较多（`lib/zmodem2/*`），非 MVP |
| next-terminal 监控 API 形状 | ❌ | ✅ 数据建模 | LWT 已有 `SystemStatusResult`；仅借鉴「健康项/告警状态/确认(acknowledge)」建模 |
| xterm.js SearchAddon | ✅（需 vendored 同版本） | — | 可在 `vendor/` 增加 `@xterm/addon-search@0.16` 对应 5.5.0 兼容版本（**待验证** npm 包版本匹配；或手写 buffer 搜索纯函数） |
| LWT 现有 `TerminalKeyBar`/`useTerminalKeyInput`/`terminalClipboard` | ✅ | — | 直接复用，不重写 |
| LWT `SystemStatusProvider` `/proc` 采集 | ✅ | — | 复用采集框架，新增硬件指标适配器 |
| LWT uPlot | ✅ | — | 复用现有图表，不引入 Recharts |

### 4.2 方案对比（终端增强）

| 方案 | 内容 | 收益 | 复杂度 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| A. 移植 next-terminal 终端页 | 新建 React 页/迁移组件 | 功能全 | 高，破坏零构建与门禁 | ❌ 否决 |
| **B. 原生 ESM 增量模块（推荐）** | 新增纯函数模块 + 轻量 composable，接入 `TerminalView.js` 与 `useRemoteTerminalSession.js`；后端仅可选兼容扩展 | 低风险、可单测、符合门禁 | 低-中 | ✅ 采用 |
| C. 抽通用 TerminalRuntime 类替换两处 | 统一封装 xterm/WS | 减少重复 | 中-高（`RemoteHostsView` 行数紧、`TerminalView` 深度耦合 tab/重连/OSC） | ⚠️ 仅抽取纯工具，不做大重构（YAGNI） |

### 4.3 方案对比（硬件监控增强）

| 方案 | 内容 | 收益 | 复杂度 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| A. 直接引入 Prometheus/node_exporter | 外部进程/插件采集 | 指标全 | 重、需新依赖、容器特权边界 | ❌ 否决（与 LWT 轻量内置定位不符） |
| **B. 内置可插拔 `IHardwareMetricProvider` 策略 + 缓存** | 按平台/工具可用性探测：`nvidia-smi`、`/sys/class/hwmon`、`/sys/class/thermal`、`smartctl`、`/sys/block` | 零新依赖、容错降级、AOT 友好 | 中 | ✅ 采用 |
| C. 仅前端展示已有静态硬件 | 无后端改动 | 最小 | 低 | 仅满足展示，不满足增强目标；作为 MVP 第一阶段 |
| D. 引入 SSE/WS 推送 | 替代 10s 轮询 | 实时性 | 中，需连接管理/鉴权/多标签 | ✅ 第二阶段可选（复用现有采样器广播） |

---

## 5. 目标架构设计

### 5.1 C4 容器/组件图

```mermaid
flowchart LR
  subgraph Browser["浏览器 (Vue3 原生 ESM, 零构建)"]
    TV["TerminalView.js\n(标签/重连/KeepAlive)"]
    RHS["RemoteHostsView.js\n+ useRemoteTerminalSession"]
    KB["TerminalKeyBar.js\nuseTerminalKeyInput.js"]
    TS["utils/terminalSearch.js\n(纯函数/可选 SearchAddon)"]
    TP["utils/terminalLatency.js\n(Ping 探针状态机)"]
    HT["components/TerminalHostTools.js\n(进程/网络只读面板)"]
    SSV["SystemStatusView.js\n(uPlot/硬件/告警)"]
    HW["utils/hardwareHealth.js\n(阈值/状态判定)"]
  end
  subgraph WebHost[".NET 10 WebHost (Native AOT)"]
    TE["TerminalEndpoints\nWS /api/terminal/ws/{id}"]
    TC["TerminalController\nSessions CRUD"]
    PSM["PtySessionManager\nBackgroundPtySession"]
    SSE["SystemStatusController"]
    SAMP["SystemStatusSampleService"]
    HSP["ISystemStatusProvider\n+ IHardwareMetricProvider 策略"]
  end
  TV --> TS & TP & HT & KB
  RHS --> TS & TP & KB
  TV -->|"WS v=2 JSON"| TE
  RHS -->|"SSH WS"| TE
  TE --> PSM
  TC --> PSM
  HT -->|"HTTP 只读"| TC
  SSV --> HW
  SSV -->|"GET /SystemStatus (10s) / SSE(可选)"| SSE
  SSE --> HSP
  SAMP --> HSP
```

### 5.2 终端增强时序图（Ping 延迟 + 搜索）

```mermaid
sequenceDiagram
  participant U as 用户
  participant TV as TerminalView
  participant WS as TerminalEndpoints
  participant PTY as BackgroundPtySession
  U->>TV: 打开终端
  TV->>WS: WS connect ?v=2&ticket=...&after=N
  WS->>PTY: Attach(after, takeover, readOnly)
  loop 每 5s (仅页面可见且已连接)
    TV->>WS: {"type":"ping","ts":T0}
    WS->>TV: {"type":"pong","ts":T0} (兼容: 旧服务端忽略未知type; 前端超时降级隐藏)
    TV->>TV: latency = now - T0; 显示色阶
  end
  U->>TV: Ctrl+F
  TV->>TV: 打开搜索条(仅前端 buffer 搜索)
  TV->>TV: 高亮/跳转 (不发送输入)
```

> 兼容策略：`TerminalEndpoints.cs:112-140` 当前对 `framed=true` 走 JSON 分支并只处理 `resize`/`input`，未知 `type` 走 `continue`（已核实代码 `if (type != "input") continue;`），因此新增 `ping/pong` 只需在服务端 `type=="ping"` 分支回写 `{"type":"pong","ts":...}`，对旧前端完全无影响；旧服务端对 ping 会静默丢弃，前端超时隐藏延迟即可。

### 5.3 硬件监控状态机（告警）

```mermaid
stateDiagram-v2
  [*] --> Ok
  Ok --> Warning: value >= warningThreshold (连续 N 次)
  Warning --> Critical: value >= criticalThreshold
  Warning --> Ok: value < warningThreshold - hysteresis
  Critical --> Warning: value < criticalThreshold - hysteresis
  Critical --> Acknowledged: 用户确认(本地/持久化可选)
  Acknowledged --> Ok: value 回落
  Acknowledged --> Critical: 再次超阈值(新事件)
```

判定表（采样点判定，纯函数 `hardwareHealth.js`）：

| 条件 | 状态 | 动作 |
| :--- | :--- | :--- |
| `metric == null` / `provider unavailable` | Unknown | 显示"不可用"，不告警 |
| `value < warn - hyst` | Ok | 清除告警 |
| `warn <= value < crit` 且连续 ≥2 次 | Warning | 黄色徽标 |
| `value >= crit` 且连续 ≥1 次 | Critical | 红色徽标 + 全局提醒（可确认） |
| 已确认且仍 critical | Acknowledged | 不再弹窗，保留红色 |
| 温度缺失但 GPU 利用率存在 | 部分可用 | 仅展示可用指标 |

### 5.4 组件职责与模式选择

| 变化点 | 模式 | 收益 | 复杂度 | 采用 |
| :--- | :--- | :--- | :--- | :--- |
| 硬件数据来源（nvidia-smi/hwmon/smartctl/未来） | **策略 + 适配器 + 工厂**（`IHardwareMetricProvider`，按可用性排序/组合） | 新增来源不改上层；容器无权限自动降级 | 中 | ✅ |
| 终端输入/快捷键 | 已有 `useTerminalKeyInput` 状态机 | 复用 | — | ✅ 不新增 |
| Ping 探针 | 轻量**状态机**（idle/pending/ok/timeout） | 超时/退避可测 | 低 | ✅ |
| 告警判定 | 纯函数 + 可选**观察者**（前端通知） | 可单测、无副作用 | 低 | ✅ |
| 采集器缓存/容错 | **装饰器**（CachedDecorator，TTL + 失败负缓存） | 避免每次 GET 触发外部命令 | 低 | ✅ |
| 终端搜索 | 纯函数或 SearchAddon 适配器（接口隔离） | 可替换实现 | 低 | ✅ |
| 责任链/组合 | 不需要（仅 1-2 层） | — | — | ❌ YAGNI |

---

## 6. 详细设计

### 6.1 Web 终端增强（P0/P1）

**T1. 终端内搜索（P0，纯前端）**
- 方案：优先在 `wwwroot/app/utils/terminalSearch.js` 实现基于 `term.buffer.active` 的纯函数搜索（逐行 `translateToString`、大小写不敏感、返回 `{row, col, length}` 列表 + `next/prev` 索引状态）；渲染用 xterm `term.select(col,row,len)` 或 CSS 覆盖层高亮。避免引入 `@xterm/addon-search` 的版本匹配风险（LWT xterm 5.5.0，next-terminal 为 6.0.0；**待验证** addon-search 0.16 是否兼容 5.5.0；不兼容则纯函数方案已足够 MVP）。
- 复用：`TerminalView.js` 现有 `Ctrl+F` 无绑定；搜索条组件放 `components/TerminalSearchBar.js`（≤400 行，遵守门禁）；不修改 `terminalKeys.js` 默认键表，避免影响软键栏测试。
- 隔离：搜索只读 buffer，不向 WS 发送任何数据；关闭搜索清除选中；与 `useTerminalKeyInput` 修饰键状态互不干扰（搜索输入框聚焦时 `term` 失焦，天然隔离）。
- 跨视图：`useRemoteTerminalSession.js` 可选接入同一模块（SSH 终端），先只在 `TerminalView` 启用，避免 `RemoteHostsView.js`（1900 行）超限。

**T2. 延迟指示（P1）**
- 前端 `utils/terminalLatency.js`：`createLatencyProbe({ send, timeoutMs=5000, intervalMs=5000 })`；仅当 `document.visibilityState === 'visible'` 且 WS OPEN 时发送 `{"type":"ping","ts":Date.now()}`；收到 `{"type":"pong","ts"}` 计算 RTT；超时或服务端不支持则隐藏（不显示假数据）。
- 后端 `TerminalEndpoints.cs`：在 JSON 控制分支增加 `if (type == "ping") { send pong }`（**需注意**：当前 sendTask 与 receive 循环共享 webSocket 写，需加 `SemaphoreSlim` 写锁，避免与输出帧并发 `SendAsync` 触发 `InvalidOperationException`；这是交叉影响重点）。或者更简：前端用应用层 `WebSocket` 无法测网络 RTT 而不经服务端，因此推荐后端加最小 ping/pong + 写串行化。
- 展示：`TerminalView` 顶栏徽标（绿 <100ms / 黄 <200ms / 红 ≥200ms），移动端不显示或收进工具栏（遵守 `FE-TOOLBAR-OVERFLOW-SAFETY`）。

**T3. 会话级主机进程/网络工具（P1，可选）**
- 借鉴 next-terminal `AccessHostTools` 的信息架构（搜索、排序、详情、信号），但 LWT 采用只读优先：
  - 后端：`TerminalController` 新增只读端点 `GET /api/terminal/Sessions/{id}/Processes?sort=cpu|mem&q=` 与 `/Network`，内部按会话 `Target`（container/host/docker:pid）复用 `SystemStatusProvider` 的 `/proc` 解析逻辑或新增 `ISessionInspector`；**不执行用户命令、不写操作日志**；返回结构与 `ProcessStatus` 复用，登记 `AppJsonSerializerContext`。
  - 信号发送（TERM/KILL）属高危写操作，**非目标**或需独立授权+审计，MVP 不做。
  - 前端：`components/TerminalHostTools.js`（≤400 行）抽屉展示，仅桌面端/可折叠；移动端复用 `showMobileTools` 区域但默认折叠，避免与 `TerminalKeyBar` 高度竞争。
- 交叉影响：与 `SystemStatusProvider` 的 `nethogs` 调用（8s 超时，`SystemStatusProvider.cs:513`）共享会导致卡顿；会话工具应**只读 `/proc/<pid>` 与 `/proc/net/tcp*`**，不调用 `nethogs`/`ps` 外部命令，并加 2s 超时与 3s 缓存。

**T4. 断线/重连体验统一（P1，纯前端）**
- 借鉴 `terminal-disconnect.ts` 关闭码语义表，扩展 `TerminalView.js` 已有 `WS_CLOSE_HINTS`（已覆盖 4401/4404/4409/4410/4411/1000/1001/1006/1011/1012/1013）增加重连倒计时提示；保持 `FE-TERMINAL-SESSION-HEAL` 契约（`frontend-gate.cjs:792-795` 检查 `API.terminal.sessions` 与 `runtime.sessionId = ''`），不破坏自愈逻辑。

**T5. 移动端（P1，仅小改）**
- 现状已优于 next-terminal（两行键栏、长按连发、粘贴兜底、visualViewport CSS 变量）。仅借鉴 next-terminal 的"横屏/软键盘弹起时终端高度锁定"（`AccessTerminal.tsx:672-750`）中的 `visualViewport.resize/scroll` 监听思路，核对 `utils/visualViewport.js` 是否已覆盖 `scroll` 事件（**待验证**），若缺则补；不改键位布局。

### 6.2 硬件状态监控与交互增强

**H1. 后端硬件指标采集（P0/P1）**
- 契约扩展（向后兼容，全部可选字段）：
```csharp
public sealed record HardwareMetric
{
    public string Id { get; init; } = "";          // 稳定标识: gpu0 / hwmon:coretemp / disk:sda
    public string Kind { get; init; } = "";        // gpu | temperature | fan | disk_smart | memory_module
    public string Name { get; init; } = "";
    public double? Value { get; init; }            // 利用率% / 温度°C / 转速RPM
    public double? Total { get; init; }            // 显存总量等
    public double? Used { get; init; }
    public string Unit { get; init; } = "";
    public string Status { get; init; } = "unknown"; // ok|warning|critical|unknown|unavailable
    public string Source { get; init; } = "";      // nvidia-smi | hwmon | smartctl | sysfs
    public string? Detail { get; init; }
}
// SystemStatusResult 新增:
public IReadOnlyList<HardwareMetric> HardwareMetrics { get; init; } = [];
```
- 策略接口：
```csharp
public interface IHardwareMetricProvider
{
    string Name { get; }
    bool IsAvailable();                       // 启动/缓存探测，不抛异常
    Task<IReadOnlyList<HardwareMetric>> CollectAsync(CancellationToken ct);
}
```
- 实现（按优先级组合，全部失败返回空）：
  1. `NvidiaSmiProvider`：`nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`（5s 超时；容器内可能无 GPU/无权限 → 不可用）。
  2. `HwmonProvider`：读取 `/sys/class/hwmon/hwmon*/name`、`temp*_input`（毫摄氏度→°C）、`fan*_input`、`power*_average`；无需外部命令，最快最稳。
  3. `ThermalZoneProvider`：`/sys/class/thermal/thermal_zone*/type,temp` 兜底。
  4. `SmartDiskProvider`（P2）：`smartctl -A -j /dev/sdX`（需权限；解析 `temperature`、`Reallocated_Sector_Ct` 等；不可用降级），或直接 `/sys/block/*/device/` 能力探测。
  5. `SysfsMemoryProvider`（可选）：`/sys/class/dimm` 或 `dmidecode`（需 root，P2）。
- 缓存装饰器：`CachedHardwareMetricProvider`（TTL 默认 10s，失败负缓存 30s，单飞锁避免并发重复执行外部命令）；整机 `GET /SystemStatus` 在 `SystemStatusProvider.Collect()` 中复用缓存结果（当前 `lock (_sync)` 串行，外部命令已在锁内，需确认不拉长整体响应；建议硬件指标**异步预热/后台采样**，GET 只读缓存）。
- AOT：所有新 record 注册到 `AppJsonSerializerContext.cs`；不使用反射/动态 JSON；`System.Text.Json` 源生成。
- 安全：不拼接用户输入到命令参数；设备名白名单校验（`^[a-z0-9]+$`）；外部命令固定参数、超时、无 shell（`ProcessStartInfo.ArgumentList`）。

**H2. 前端硬件展示与交互（P0/P1）**
- `SystemStatusView.js` 硬件区块升级：保留现有设备清单（`hardwareExpanded` 默认折叠，测试 `STATUS-03` 约束），新增：
  - GPU 卡片：利用率、显存、温度（缺失显示 `—`）。
  - 温度/风扇列表：按 Kind 分组，最高温度置顶，色阶 `usageColor`。
  - 磁盘健康：已有 `DISK_HEALTH_META` 扩展 SMART 状态（若 H1 提供）。
- 告警状态机纯函数 `utils/hardwareHealth.js`（`evaluateHardwareHealth(metrics, thresholds, prevState)`），阈值从后端配置下发或前端常量（默认 CPU/GPU 温度 warn 75/crit 85，磁盘 SMART 非 OK 即 warning）。告警条 + 可选 `Acknowledge`（前端 `sessionStorage`? 禁止直用，需经 `api/client.js` 封装或内存态；**门禁 FE-STORAGE**）。MVP 仅内存态确认，不做持久化。
- 历史趋势（P2）：`StatusSnapshotPoint` 已含 CPU/内存/磁盘/网络；GPU/温度历史需新表或复用 `SystemStatusSnapshot` 扩展列（SQLite 迁移）——评估成本高，MVP 仅即时值 + 前端环形缓存（最近 N 点）绘制迷你 sparkline（可用现有 uPlot 或内联 SVG，避免新增图表库）。
- 轮询优化：保持 10s 间隔；`onDeactivated` 停轮询已有（`SystemStatusView.js:359-370`）；新增 `visibilitychange` 暂停（当前仅路由级，**待验证**是否有全局 visibility 处理）。避免多标签重复采集：后端缓存已兜底。

**H3. 推送通道（P2 可选）**
- 复用 `SystemStatusSampleService` 每次采样后向 `Channel<SystemStatusSnapshot>` 广播；新增 `GET /api/SystemStatus/Stream`（SSE，`text/event-stream`）或 WS；鉴权沿用 `[Authorize]` Cookie/Bearer + 短效票据；单连接每 60s 推送一条，避免高频。**默认不实施**，先 HTTP 轮询满足需求（KISS）。若实施需评估反向代理缓冲（`X-Accel-Buffering: no`）与 AOT 长连接资源回收。

**H4. 全局 critical 提醒（P2）**
- 借鉴 `use-global-monitor-status.tsx`：在 `AppLayout` 或 `GlobalTrayHost` 增加轻量检查（仅在已有 `SystemStatus` 数据或低频 60s 拉取时），弹一次中文确认框；用内存 Set 抑制重复，不写 `localStorage`（遵守 `FE-STORAGE`）。需评估与现有 `toast`/`modal` 系统的冲突与移动端遮挡。

### 6.3 接口契约摘要

| 接口 | 方法 | 变更 | 兼容性 |
| :--- | :--- | :--- | :--- |
| `/api/terminal/ws/{sessionId}` | WS | 新增可选 JSON 控制帧 `{"type":"ping","ts"}` → `{"type":"pong","ts"}` | 向后兼容；旧客户端不发 ping |
| `/api/terminal/Sessions/{id}/Processes` | GET | 新增只读，`?sort=cpu\|mem&q=&limit=20` | 新端点 |
| `/api/terminal/Sessions/{id}/Network` | GET | 新增只读，`?state=&limit=50` | 新端点 |
| `/api/SystemStatus` | GET | `SystemStatusResult` 增加 `hardwareMetrics: []`（缺省空数组） | 向后兼容 |
| `/api/SystemStatus/Stream` | GET(SSE) | P2 可选 | 新端点 |
| `SystemStatus` 配置 | appsettings/env | `HardwareMetricsEnabled`、`HardwareMetricsCacheSeconds`、阈值 | 默认开启/降级 |

---

## 7. 交叉影响与规避策略（重点）

| 影响面 | 风险 | 证据 | 规避策略 |
| :--- | :--- | :--- | :--- |
| **PTY 原生库 `liblinuxwebtool_pty.so`** | 不修改 C 接口；若误改需重建 .so 与多平台产物 | `LinuxNativePty.cs:11`、`native/linuxwebtool_pty.c` | 方案不触碰 C 层；Ping/搜索/工具均为上层增量 |
| **WS 帧协议 & 并发写** | `TerminalEndpoints` 的 `sendTask` 与 receive 循环共用 `webSocket.SendAsync`；新增 pong 写入会并发冲突 | `TerminalEndpoints.cs:68-145` | 引入单一写通道/`SemaphoreSlim(1,1)` 串行化所有 `SendAsync`；或由 `sendTask` 独占写、通过 Channel 投递 pong。改动需回归关闭码 4410/4411 时序测试 |
| **帧上限与协议** | 64KB 上限、`v=2` 为默认；`v=1` 纯文本兼容 | `TerminalEndpoints.cs:101,57` | 新控制帧仅 `v=2` 生效；`v=1` 忽略；不改变 `input/resize` 语义 |
| **移动端软键栏 / 软键盘** | 新增顶栏延迟徽标/搜索条可能挤压 `.terminal-stage-mobile` 高度与 `--kb-bar-height` 计算 | `frontend-gate.cjs:1288-1293`；`docs/mobile-terminal-keybar...` | 移动端搜索条浮层覆盖而非占高；延迟徽标移动端隐藏；不修改 `TerminalKeyBar` 布局与 `terminalKeys.js` 键表 |
| **容器终端 (`docker:<id>`) / 宿主终端** | 会话进程/网络工具需按目标隔离（容器 PID namespace 与宿主不同） | `TerminalController.cs:143-216`；`BackgroundPtySession` 的 `target` | 端点按 session.Target 解析：`docker:` 走 `/proc/<containerPid>/root/proc` 或 `nsenter` 只读；不可用时返回 `409 container_unavailable`；前端隐藏面板 |
| **工作台最小化托盘 / GlobalTrayHost** | 新增全局告警弹窗可能与托盘弹层/快捷键冲突 | `GlobalTrayHost.js:95-145` | 全局提醒复用现有 modal 体系，仅一个实例；不在终端全屏时弹出 |
| **KeepAlive 路由** | `TerminalView` keepAlive + `onActivated/onDeactivated` 启停轮询；新增搜索/延迟定时器需随 deactivate 暂停 | `router/index.js:12`；`TerminalView.js:1096-1112` | 延迟探针在 `onDeactivated`/`visibilitychange hidden` 停止；搜索无定时器；`onBeforeUnmount` 清理 |
| **前端门禁 `frontend-gate.cjs`** | 新文件行数、views 互引、`FE-STORAGE`、模板 `window.*`、`FE-TERMINAL-SESSION-HEAL`、`FE-WS-REMOTE-AUTH` | `frontend-gate.cjs:792-795,969-977,1497-1511` | 新模块放 `utils/`、`components/`（≤400 行）；`TerminalView.js` 已 1501 行，新增逻辑抽 composable；`RemoteHostsView.js` 1900 行不再直接加代码；不直用 Web Storage；不拼明文 token |
| **AOT 裁剪/序列化** | 新 record 未注册 `JsonSerializable` 会在 AOT 下抛异常；反射被裁 | `AppJsonSerializerContext.cs` | 所有新 DTO 登记源生成上下文；新增测试断言序列化 |
| **系统监控采集性能** | `lspci/lsusb/lsmod/nethogs` 已较重（5-8s 超时）；新增 `nvidia-smi/smartctl` 在锁内会拖慢 GET | `SystemStatusProvider.cs:504-513,581-680` | 缓存装饰器 + 后台预热；GET 只读缓存；外部命令 2-5s 超时 + 负缓存；不在请求线程串行执行 |
| **系统监控轮询 / SSE/WS** | 10s 轮询已有；多标签放大请求 | `SystemStatusView.js:265-280` | 后端缓存兜底；SSE 仅单例广播；前端 `visibilitychange` 暂停；不新增高频定时器 |
| **插件体系** | 监控/终端增强不应侵入插件平台；若做成插件会增加宿主耦合 | `AGENTS.md` §5 | 作为主系统内置能力实现；未来可将 `IHardwareMetricProvider` 暴露给插件只读 |
| **测试与既有契约** | `tests/frontend/system-status.test.mjs` 断言 `hardwareExpanded = ref(false)`、uPlot 原地 setSize 等；`terminal-*.test.mjs` 断言轮询/剪贴板 | `system-status.test.mjs:84-90` | 保持现有符号与行为；新增测试单独文件；不删除现有折叠/轮询逻辑 |
| **安全/鉴权** | 新只读端点需 `[Authorize]` + API Key `AllowedPaths` 约束（若暴露路径）；命令注入风险 | `TerminalController.cs:225-239` | 端点固定参数、无 shell；不返回进程环境变量/命令行敏感参数（脱敏 `cmdline` 仅名称）；沿用 Cookie/Bearer 鉴权；输出 HTML 转义（Vue 默认） |

---

## 8. 性能、安全与资源治理

- **性能**：硬件采集缓存 TTL 10s，单飞；会话进程/网络接口 2s 超时 + 3s 缓存 + `limit` 上限（进程 20、连接 50）；前端延迟探针 5s 且页面隐藏时停；搜索仅在用户触发时扫描 buffer（上限 10000 行 scrollback 已由 xterm 默认/可配置）。
- **安全**：
  - 认证：所有新 HTTP 端点 `[Authorize]`；WS 沿用现有票据/Cookie 机制（`TerminalEndpoints.cs:34-45`）。
  - 鉴权：不新增写操作；只读工具按会话目标过滤，避免跨容器信息泄露；不返回 env、完整 cmdline、文件内容。
  - 注入：外部命令使用 `ProcessStartInfo.ArgumentList` 固定参数，禁止 shell 拼接；设备标识正则校验。
  - 前端：搜索高亮使用文本节点/`term.select`，不 `innerHTML` 拼接终端内容；延迟/告警文本由 Vue 模板转义。
  - 资源泄露：所有 `CancellationToken`、`Process` 超时 kill、`SemaphoreSlim` 释放；`onBeforeUnmount`/`onDeactivated` 清理探针定时器与搜索选中。
  - 凭据：文档与测试使用占位符，不读取 `env/`。

---

## 9. 分期实施路线

### Phase 0：MVP（约 1-2 天，零后端破坏）
1. 前端 `utils/terminalSearch.js` + `components/TerminalSearchBar.js`，接入 `TerminalView.js`（Ctrl+F、上/下跳转、Esc 关闭）；纯前端单测。
2. 前端 `utils/hardwareHealth.js` 阈值判定纯函数 + `SystemStatusView.js` 展示现有硬件设备的健康徽标（基于已有 `disks[].health` 与 `hardware` 类型，无新后端字段）。
3. 前端 `SystemStatusView` 增加 `visibilitychange` 暂停轮询（如未覆盖）。
4. 门禁：`frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`tests/frontend/system-status.test.mjs`、新增搜索/健康测试。

### Phase 1：增强（约 3-5 天）
1. 后端 `IHardwareMetricProvider` + `HwmonProvider` + `NvidiaSmiProvider` + 缓存装饰器；`SystemStatusResult.HardwareMetrics`；AOT 注册；单元测试（mock 文件系统/进程输出）。
2. 前端 GPU/温度卡片 + 告警条 + 内存态确认；uPlot 迷你趋势（可选）。
3. 后端 WS `ping/pong` + 写串行化；前端 `utils/terminalLatency.js` + 桌面顶栏延迟徽标。
4. 后端会话只读 `/Processes`、`/Network`（`/proc` 解析复用/抽取 `SystemStatusProvider` 纯解析函数）；前端 `TerminalHostTools.js` 抽屉（桌面优先）。
5. 回归：终端关闭码/接管/只读镜像/KeepAlive/移动端键栏/SSH 终端；监控采集耗时压测（无外部命令时 < 50ms）。

### Phase 2：可选（按需）
- SSE 推送、全局 critical 提醒、磁盘 SMART、会话进程信号（需授权+审计）、zmodem 传输、终端会话审计回放。

---

## 10. 可测验收标准

| 编号 | 验收项 | 标准 |
| :--- | :--- | :--- |
| ACC-T1 | 终端搜索 | Ctrl+F 打开搜索条；输入关键字高亮首个匹配并滚动；Enter/Shift+Enter 上下跳转；Esc 关闭并清除选中；不向 WS 发送任何字节（抓包/单测断言） |
| ACC-T2 | 延迟指示 | 后端支持时 5s 内显示 RTT 且颜色分档；后端不支持/断网时 5s 内隐藏，不显示错误值；页面隐藏后无 ping 发送 |
| ACC-T3 | WS 兼容 | 旧 `v=1` 纯文本连接行为不变；`v=2` 关闭码 4401/4404/4409/4410/4411 与 takeover 时序回归通过；并发输出+ping 无异常 |
| ACC-T4 | 会话工具 | 仅返回当前会话目标的进程/连接；超时返回空/降级；不返回 env/cmdline；不触发命令执行审计 |
| ACC-H1 | 硬件指标 | 无 GPU/无权限环境返回空数组且 GET 延迟不增加 > 100ms；有 hwmon 环境返回温度/风扇且单位正确；AOT 发布二进制下序列化正常 |
| ACC-H2 | 告警判定 | 纯函数判定表全部分支单测通过（含迟滞、连续次数、unknown）；界面徽标/颜色与状态一致 |
| ACC-H3 | 门禁与契约 | `node src/.../frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs` 全部通过；新增文件行数合规 |
| ACC-M1 | 移动端 | 375px 宽度下搜索条不挤压终端高度；软键栏位置与 `--kb-bar-height` 计算不变；无横向溢出 |
| ACC-R1 | 资源 | 10 分钟空闲终端无新增定时器泄漏（探针停止）；硬件采集无僵尸进程 |

---

## 11. 回退方式

- **前端模块级**：新功能均以独立 `utils/*`、`components/*` 挂载点接入；关闭入口或移除 import 即可回退，不改变既有协议与数据。
- **后端字段级**：`HardwareMetrics` 为可选字段，回退只需停止注册新 `IHardwareMetricProvider`（返回空集合），接口保持兼容；`TerminalEndpoints` ping 分支移除后旧前端无感。
- **配置开关**：`SystemStatus:HardwareMetricsEnabled=false`、`Terminal:EnableSessionTools=false`、`Terminal:EnableLatencyProbe=false`（或前端常量）可一键关闭。
- **数据库**：MVP/Phase1 不新增表；若 Phase2 增加历史列，采用可空列 + 迁移脚本，回退保留列不影响旧版本读取。

---

## 12. 待验证项（实施后更新）

1. ~~`@xterm/addon-search` 与 LWT vendored xterm 5.5.0 的兼容性~~：已按方案采用零依赖纯函数搜索（`utils/terminalSearch.js`），未引入 addon-search。
2. LWT 运行容器内 `nvidia-smi`、`/sys/class/hwmon`、`/sys/class/thermal` 的实际设备可见性与权限仍需现场核实；无设备/无权限时各 provider 静默降级返回空数组，`/api/SystemStatus` 延迟不受外部命令阻塞（后台预热 + 缓存）。
3. ~~并发写隐患~~：已在 `TerminalEndpoints` 引入 `SemaphoreSlim(1,1)` 串行化全部 WS 写操作（输出帧 / pong / Close）；关闭码 4401/4404/4409/4410/4411 与 takeover 时序逻辑保持不变，需在真机 Web 终端回归中确认。
4. ~~`utils/visualViewport.js` 是否监听 scroll~~：已核实 `observeKeyboardInset` 与 `attachKeyboardInset` 均同时监听 `resize` 与 `scroll`，本次无需修改。
5. ~~`SystemStatusView.js` 全局 `visibilitychange` 暂停轮询~~：已在本次实现（`handleVisibilityChange` + `bindVisibility/unbindVisibility`），页面隐藏停轮询、恢复可见立即刷新。
6. next-terminal 后端闭源，任何"协议/接口"参考仅来自前端调用与注释（`Terminal.ts` 注释中的旧 Go 结构），不能视为后端契约证据。
7. 生产反代对 SSE 的缓冲配置（仅 Phase2 需要；本期未实施 SSE）。

## 14. 本次实施清单（Phase 0 + Phase 1）

- **终端**：
  - `wwwroot/app/utils/terminalSearch.js`、`components/TerminalSearchBar.js`、`TerminalView.js`（Ctrl+F 搜索条、Enter/Shift+Enter 跳转、Esc 关闭清选中、浮层不挤压移动端高度）。
  - `wwwroot/app/utils/terminalLatency.js`、`TerminalEndpoints.cs`（v=2 ping/pong + `SemaphoreSlim` 写锁）、`TerminalView.js` 桌面延迟徽标与生命周期停止探针。
  - `TerminalController.cs` 只读 `GET /api/terminal/Sessions/{id}/Processes` 与 `/Network`（`TerminalSessionInspector`：只读 procRoot、2s 超时、3s 缓存、`Terminal:EnableSessionTools` 开关，`docker:` 目标解析容器 PID，不可用返回 409）、`components/TerminalHostTools.js` 桌面抽屉。
  - `TerminalView.js` 断线关闭码提示扩展与重连倒计时徽标/终端提示；保持 `FE-TERMINAL-SESSION-HEAL`。
  - `utils/visualViewport.js` 已核实覆盖 `visualViewport.scroll`，无需修改。
- **硬件监控**：
  - `SystemStatusModels.cs` 新增 `HardwareMetric` 与 `SystemStatusResult.HardwareMetrics`；`AppJsonSerializerContext.cs` 登记全部新 DTO。
  - 新增 `IHardwareMetricProvider`、`HwmonProvider`、`ThermalZoneProvider`、`NvidiaSmiProvider`、`CachedHardwareMetricProvider`（TTL 10s / 负缓存 30s / 单飞 / GET 只读缓存）、`HardwareMetricWarmupService`，接入 `SystemStatusProvider` 与 DI，支持 `SystemStatus:HardwareMetricsEnabled` / `HardwareMetricsCacheSeconds`。
  - `wwwroot/app/utils/hardwareHealth.js` 纯函数阈值/迟滞告警状态机与内存态确认；`SystemStatusView.js` 新增 GPU/温度/风扇/磁盘健康卡片、告警条、`visibilitychange` 轮询暂停恢复，保留 `hardwareExpanded = ref(false)`。
- **测试**：`tests/frontend/terminal-search.test.mjs`、`tests/frontend/hardware-health.test.mjs`、`tests/frontend/system-status.test.mjs`（依赖桩更新）；`tests/LinuxWebTool.UnitTests/Features/SystemStatus/HardwareMetricTests.cs`、`tests/LinuxWebTool.UnitTests/Features/Terminal/TerminalSessionInspectorTests.cs`。

---

## 13. 决策依据摘要

- **不引入 next-terminal 代码/构建链**：其仓库为闭源后端的 React/Vite/AntD 前端，许可证虽为 Apache-2.0，但技术栈与 LWT 零构建原生 ESM + .NET 10 AOT 约束冲突；照搬会破坏 importmap、门禁与 AOT 纯净度。
- **借鉴交互与数据建模**：搜索、延迟、断线提示、主机工具抽屉、告警状态机、仪表盘展示等模式可直接用原生 ESM 低成本实现，且与 LWT 现有 xterm/PTY/监控底座高度契合。
- **最简实现**：优先纯前端（搜索、阈值判定、延迟显示），后端仅做向后兼容的可选扩展（ping/pong、只读会话工具、可插拔硬件采集），遵循 KISS/YAGNI，不新增第三方运行时依赖、不改变既有 WS 语义与数据库结构。
