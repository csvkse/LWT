# `pfd70` `server-probe` 插件专家委员会联合调研与优化方案

> **编制角色**：插件优化专家组（前端架构 + 后端采集 + 浏览器 E2E 测试专家）联合汇总
> **目标插件**：`plugins/server-probe`（`pfd70` 实例 `http://127.0.0.1:18131` / 反代 `http://127.0.0.1:5270/plugins/server-probe/`）
> **文档范围**：E2E 漏检根因复盘、前端/后端/测试三方完整问题清单（含源码行号证据与 P0/P1/P2 分级）、测试与门禁升级方案、分阶段联合优化实施计划。
> **安全与边界声明**：本文档全程零明文凭据；所有实测数据来自 `pfd70` 本机无凭据只读探针与真实 Chromium 浏览器 DOM 几何采样，未修改任何业务源码。

---

## 1. 摘要与核心结论

尽管现有 `tests/smoke/pfd70-server-probe-e2e.mjs` 在 `pfd70` 上实现了 6/6 全项 PASS（耗时 `11.55s`），但在真实线上巡检与三方源码审查中暴露出两类高严重度漏检问题：

1. **视觉与布局几何漏检（前端 + 测试）**：滚动容器 `.nodes-scroll-container` 与外层 `.app-shell` 存在视口高度约束冲突（`390x844` 实测外层高度 `991.8px`、`scrollContainer.bottom = 981.8px > 844px`，形成双重纵向滚动），且滚动容器缺乏顶部安全缓冲（`padding-top` / `scroll-padding-top`），在首卡聚焦环（`outline-offset: 2px`）、视口压缩或宿主 iframe 滚动偏移下极易发生**首张卡片顶部被裁切（bbox 越出滚动容器顶部）**；而现有 E2E 仅校验横向 `scrollWidth <= clientWidth`，对纵向 bbox 裁切完全盲区。
2. **核心指标采集缺失与字段失真漏检（后端 + 测试）**：实测 `GET /api/nodes` 显示 3 个线上节点 **`cpuPercent` 全部恒为 `0`**，`local` 与 `S8` 节点 **`diskPercent` 恒为 `0`**，`S8` 节点出现 **`load1: 62, memPercent: 100, diskPercent: 0, arch: "amd64"`** 的解析错位，且所有远端节点 `platform` 均被硬编码为 `"linux"`、`arch` 混用 `amd64` 与 `x86_64`；而现有 E2E 的 `validateNodesPayload` 仅校验 5 个非空字符串字段，对数值全零与平台失真零校验。

---

## 2. E2E 漏检根因深度剖析

### 2.1 为什么 6 项全 PASS 却漏掉「首张卡片顶部被裁切（bbox 越出滚动容器顶部）」？

| 漏检环节 | 源码定位（观测证据） | 漏检机制分析 |
| :--- | :--- | :--- |
| **1. 响应式审计仅测横向溢出，纵向几何零检测** | `tests/smoke/lib/plugin-e2e-runner.mjs#L194-L246` | `auditViewportLayout` 仅计算 `docEl.scrollWidth <= docEl.clientWidth`（`#L197-L199, L242`），未采集 `.nodes-scroll-container` 与 `.node-card` 的 `getBoundingClientRect()`，无任何 `cardRect.top >= containerRect.top` 顶部裁切或 `containerRect.bottom <= window.innerHeight` 双重滚动断言。 |
| **2. 响应式通过条件过于宽松** | `tests/smoke/lib/plugin-e2e-runner.mjs#L417-L425` | `checks.responsiveLayout.passed` 仅判定 `desktopLayout.noHorizontalOverflow && mobileLayout.noHorizontalOverflow`，连已采集的 `smallTouchTargets` / `smallFontInputs` 也未参与阻断，更无纵向裁切门禁。 |
| **3. 嵌入态仅查 Toast 与 FAB 重叠，未查卡片边界** | `tests/smoke/lib/plugin-e2e-runner.mjs#L492-L561` | `runEmbeddedScenario` 仅检测 `#toast` 与右下角 `64×64` FAB 热区是否相交（`#L494-L515`）以及横向溢出（`#L552-L558`），未校验 iframe 内滚动容器首卡/末卡是否被裁切，也未测桌面分栏详情态（`data-mode="detail"`）下的容器边界。 |
| **4. 交互断言依赖 `count()` 与 `isVisible()`** | `tests/smoke/pfd70-server-probe-e2e.mjs#L56-L62` | 仅校验 `locator('.node-card').count() >= 1`；Playwright 的 `count()` 与 `isVisible()` 只要元素非 `display:none/visibility:hidden` 且宽高非零即判真，**不会检测父级 `overflow-y: auto` 造成的顶部/底部视觉裁切**。 |

> **观测 vs 推断区分**：
> - **已实测观测**：在 `pfd70` 真实 Chromium 采样中，`mobile-390x844` 下 `scrollContainer.top=391, bottom=981.8`（超出视口 `844px` 达 `137.8px`）、`appShellHeight=991.8px`，`desktop-detail-1280x800` 下 `detailBody.scrollHeight(572) > clientHeight(560)`；初始 `scrollTop=0` 静态首屏时首卡 `top === container.top`（零余量，差值为 `0.0px`）。
> - **条件触发推断**：因首卡与滚动容器顶边余量为 `0px` 且无 `padding-top`/`scroll-padding-top`，当触发 `:focus-visible`（`outline: 2px; outline-offset: 2px`）、宿主 iframe 注入顶栏/缩放或发生容器滚动偏移时，首卡顶部即刻越出滚动容器顶部被 `overflow-y: auto` 裁切。

### 2.2 为什么 6 项全 PASS 却漏掉「CPU/磁盘采集恒为 0.0% 与平台字段失真」？

| 漏检环节 | 源码定位（观测证据） | 漏检机制分析 |
| :--- | :--- | :--- |
| **1. `/api/nodes` 仅做浅层字符串非空校验** | `tests/smoke/pfd70-server-probe-e2e.mjs#L21-L42` | `validateNodesPayload` 仅遍历 `['hostId', 'name', 'platform', 'mode', 'state']` 5 个字符串字段（`#L28-L37`），**完全未检查 `cpuPercent`、`memPercent`、`diskPercent`、`load1`、`arch`、`updatedAt`**。实测线上 `local`（`cpu=0, disk=0`）、`R7FN`（`cpu=0, arch=x86_64`）、`S8`（`cpu=0, disk=0, mem=100, load1=62, arch=amd64`）全部静默放行。 |
| **2. 未覆盖 `/api/nodes/:id/history` 数据质量** | `tests/smoke/pfd70-server-probe-e2e.mjs#L168-L171` | `apiChecks` 仅配置 `health` 与 `api/nodes`，未将历史接口纳入断言；实测 `local` 历史点 `v3`（磁盘）恒为 `0` 且数据结构完全缺少 CPU 序列。 |
| **3. 详情页仅检查 JSON 语法前缀** | `tests/smoke/pfd70-server-probe-e2e.mjs#L140-L157` | 仅断言 `rawJsonText.startsWith('{')`，未解析 JSON 核对指标非零/新鲜度，也未核对卡片 DOM 渲染百分比是否退化为全 `0.0%`。 |
| **4. 缺乏跨节点活性与异常值门禁** | `tests/smoke/pfd70-server-probe-e2e.mjs#L21-L42` | 未检测「全部在线节点 `cpuPercent === 0`」的全零退化，未校验 `arch` 规范化枚举，也未识别 SSH 命令错位引发的极端失真组合。 |

---

## 3. 三方专家完整问题清单（P0 / P1 / P2）

### 3.1 后端专家问题清单（`plugins/server-probe/cmd/`）

| 编号 | 级别 | 问题摘要 | 源码行号证据 | 线上实测 / 影响说明 |
| :--- | :---: | :--- | :--- | :--- |
| **BE-01** | **P0** | **`local` 本机节点未采集 CPU 与磁盘，恒为 `0.0%`** | `plugins/server-probe/cmd/server-probe/main.go#L127-L169`（构造 `HostMetrics` 见 `#L152-L162`，历史写入见 `#L164`） | 仅读 `/proc/loadavg` 与 `/proc/meminfo`，未采集 `/proc/stat` CPU 时间片差分，未调用 `syscall.Statfs("/")` 采集磁盘；实测 `local` 返回 `cpuPercent: 0, diskPercent: 0`。 |
| **BE-02** | **P0** | **`agentless-ssh` 远端节点未采集 CPU，且分号串联命令导致非标准主机指标错位失真** | `plugins/server-probe/cmd/server-probe/main.go#L186-L227` | SSH 命令仅查 `loadavg / free / df / uname -m`，无 CPU 采集（`CPUPercent` 恒为 `0`）；使用 `;` 串联导致前序报错被 `uname -m` 退出码 `0` 掩盖，输出行错位；实测 `S8` 返回 `load1: 62, memPercent: 100, diskPercent: 0, state: Degraded`。 |
| **BE-03** | **P0** | **平台 `platform` 硬编码 `"linux"`，架构 `arch` 口径割裂且失败静默回退 `"amd64"`** | `plugins/server-probe/cmd/server-probe/main.go#L108-L109, #L196, #L214` | `syncLwtRemoteHosts` 硬编码 `Platform: "linux"` 且 `pollAgentlessNodes` 从不更新 `n.Platform`；行解析不足时静默回退 `arch := "amd64"`；`uname -m`（`x86_64`）与 `runtime.GOARCH`（`amd64`）未归一化（实测 `R7FN=x86_64`、`local=amd64`）。 |
| **BE-04** | **P0** | **`lwt-probe-agent` 推送端同样未采集 CPU/磁盘，且非 Linux 平台全零上报** | `plugins/server-probe/cmd/lwt-probe-agent/main.go#L29-L56, #L79-L91` | `collectLinuxProc` 仅采 `load1` 与 `memPct`，`AgentPayload` 未填 `CPUPercent`/`DiskPercent`；非 Linux 平台直接上报 `0.0`，与 `plugin.json#L6` 跨平台声明不符。 |
| **BE-05** | **P1** | **FSM 状态机评估与历史环形缓冲缺少 CPU/磁盘完整维度** | `plugins/server-probe/cmd/server-probe/main.go#L152, #L164, #L212, #L229, #L313-L323` | `pollLocalNode` 与 `pollAgentlessNodes` 仅用 `memPct` 驱动 FSM，忽略 CPU 与磁盘高水位；`MetricPoint` 仅存 `Value1=load1, Value2=memPct, Value3=diskPct`，无 CPU 历史序列。 |
| **BE-06** | **P1** | **Push Agent 更新已有节点时 `Name`/`Platform`/`Arch` 被旧值覆盖** | `plugins/server-probe/cmd/server-probe/main.go#L249-L254, #L299-L321` | `handleIngest` 仅更新 `node.Latest`，但 `snapshotNodes` 用 `ProbeNode` 结构体字段覆盖 `m.Name`/`m.Platform`/`m.Arch`，导致后续变更无法生效。 |
| **BE-07** | **P2** | **启动首轮未立即探测远端节点 & `free`/`df` 口径脆弱** | `plugins/server-probe/cmd/server-probe/main.go#L186, #L343-L356` | 启动后需等首个 `15s` ticker 才执行 `pollAgentlessNodes`；`free` 用 `$3/$2` 与 `MemAvailable` 口径不一致，`df /` 遇到长设备名折行时 `NR==2` 无法取到 `$5`。 |

### 3.2 前端专家问题清单（`plugins/server-probe/ui/`）

| 编号 | 级别 | 问题摘要 | 源码行号证据 | 线上实测 / 影响说明 |
| :--- | :---: | :--- | :--- | :--- |
| **FE-01** | **P0** | **滚动容器零顶部缓冲 + 视口高度冲突（双滚动条 & 首卡顶部裁切风险）** | `plugins/server-probe/ui/styles.css#L108-L120, #L275-L291, #L425-L431` | `.nodes-scroll-container` 硬编码 `max-height: min(70vh, 640px)` 且无 `padding-top`/`scroll-padding-top`，首卡距容器顶边 `0.0px`（聚焦环 `outline-offset: 2px` 易被裁切）；`.app-shell` 为 `min-height: 100vh`，实测 `mobile-390x844` 外层高 `991.8px`、容器底边 `981.8px > 844px`，形成外层+内层双重纵向滚动条。 |
| **FE-02** | **P1** | **`[hidden]` 隐藏规则未加 `!important` 且依赖文件末尾顺序，存在特异性穿帮风险** | `plugins/server-probe/ui/styles.css#L294, #L414, #L549, #L835, #L990, #L1127-L1134` | 虽在文件末尾补充了 `[hidden] { display: none; }` 修复了初版穿帮，但未使用 `!important`；任何带类/嵌套选择器（如 `.is-embedded .toast`）若声明 `display`，仍会击穿 `hidden` 属性。 |
| **FE-03** | **P1** | **SVG 历史趋势图 Load1 与百分比混用 Y 轴刻度且缺失 CPU 曲线** | `plugins/server-probe/ui/index.html#L169-L176`, `plugins/server-probe/ui/app.js#L803-L841` | Y 轴固定标 `0%/50%/100%`，`Load1` 按 `maxLoad` 归一化但未显示 `maxLoad` 上限值，用户无法读出真实负载；卡片展示 CPU/内存/磁盘，趋势图却缺失 CPU 曲线。 |
| **FE-04** | **P1** | **未区分「真实 0.0%」与「未采集 / 不可用（N/A）」** | `plugins/server-probe/ui/app.js#L220-L224, #L457-L473, #L583-L588` | `clampPercent` 将缺失/未采集值静默归零渲染为 `0.0%` 进度条，掩盖后端采集故障并误导运维判断。 |
| **FE-05** | **P2** | **桌面分栏详情态右侧 `.detail-body` 高度硬编码与左侧列表不联动** | `plugins/server-probe/ui/styles.css#L676-L685, #L1014-L1020` | `1280x800` 详情态实测 `detailBody.scrollHeight(572) > clientHeight(560)`，且 `align-items: start` 导致左右栏滚动高度割裂。 |
| **FE-06** | **P2** | **`lastMessage` 英文白名单硬编码 & 平台/架构展示未格式化** | `plugins/server-probe/ui/app.js#L571-L581` | 硬编码过滤 `'local proc ok'` / `'agent push'`，且直接透传未归一化的 `linux/x86_64` 与 `linux/amd64`。 |

### 3.3 测试专家问题清单（`tests/smoke/`）

| 编号 | 级别 | 问题摘要 | 源码行号证据 | 影响说明 |
| :--- | :---: | :--- | :--- | :--- |
| **QA-01** | **P0** | **通用 E2E 引擎缺失滚动容器 BoundingBox 顶部/底部裁切与双滚动条检测** | `tests/smoke/lib/plugin-e2e-runner.mjs#L194-L246, #L417-L425, #L552-L558` | 仅校验横向溢出，无法捕获首卡顶部越出滚动容器、末卡无法滚动完整露出或内外双滚动条缺陷。 |
| **QA-02** | **P0** | **业务 E2E 缺失后端指标非零、新鲜度与平台/架构合理性门禁** | `tests/smoke/pfd70-server-probe-e2e.mjs#L21-L42, #L140-L157` | `validateNodesPayload` 仅查 5 个字符串非空，放行全零 `cpuPercent`/`diskPercent` 与错位解析数据。 |
| **QA-03** | **P1** | **缺失 `[hidden]` 元素不可见性断言与 `/api/nodes/:id/history` 质量校验** | `tests/smoke/lib/plugin-e2e-runner.mjs#L194-L246`, `tests/smoke/pfd70-server-probe-e2e.mjs#L168-L171` | 无法自动拦截 `[hidden]` 样式穿帮回归，也未校验历史趋势接口数据完整性。 |
| **QA-04** | **P2** | **移动端 `<40px` 触控目标与 `<16px` 输入字号仅采集未纳入阻断条件** | `tests/smoke/lib/plugin-e2e-runner.mjs#L204-L238, #L417-L425` | 存在移动端可用性回归但不触发失败的隐患。 |

---

## 4. 测试与门禁升级方案

### 4.1 通用引擎升级（`tests/smoke/lib/plugin-e2e-runner.mjs`）

1. **新增 `auditScrollContainerClipping(page, containerConfig)` 几何断言模块**：
   - 在桌面列表态（`1280x800`）、桌面详情分栏态、移动端独立态（`390x844`）与 iframe 嵌入态（桌面 + 移动）统一运行。
   - **顶部裁切红线（P0 阻断）**：初始 `scrollTop === 0` 时，校验容器内首张卡片满足：
     - `firstCardRect.top >= containerRect.top - 1`（严禁卡片顶部越出滚动容器顶部）
     - `firstCardRect.top >= 0`（严禁越出浏览器视口顶部）
   - **底部裁切与滚到底部完整性（P1 阻断）**：
     - 首屏至少完整可见第一张卡片：`firstCardRect.bottom <= Math.min(containerRect.bottom, window.innerHeight) + 1`（当单卡高度小于容器可用高度时）。
     - 若 `scrollHeight > clientHeight`，程序化滚至底部（`scrollTop = scrollHeight - clientHeight`），校验末张卡片满足 `lastCardRect.bottom <= containerRect.bottom + 1`，随后恢复 `scrollTop = 0`。
   - **防双重纵向滚动条检查（P1 阻断）**：在嵌入态或固定单屏模式下，校验 `containerRect.bottom <= window.innerHeight + 2`，防止外层文档与内层滚动容器叠加产生双滚动条。
   - **聚焦轮廓不裁切检查（P2）**：对首张卡片首个可聚焦按钮调用 `.focus()`，验证 `container.scrollTop === 0` 且聚焦元素 bbox 未越出容器顶边。
2. **新增 `auditHiddenElements(page)` 防穿帮断言（P1 阻断）**：
   - 遍历 `document.querySelectorAll('[hidden]')`，断言每个元素均满足 `getComputedStyle(el).display === 'none'` 且 `getBoundingClientRect().height === 0`。
3. **收紧 `checks.responsiveLayout.passed` 与 `checks.embeddedAndRealtime.passed`**：
   - 将 `clippingAudit.passed`、`hiddenAudit.passed`、`smallTouchTargets.length === 0`、`smallFontInputs.length === 0` 纳入阻断判定。

### 4.2 业务数据质量门禁升级（`tests/smoke/pfd70-server-probe-e2e.mjs`）

1. **升级 `validateNodesPayload(data)`（后端采集合理性 & 非零门禁）**：
   - **规范字段与枚举校验**：
     - 必需字段扩展为：`hostId`, `name`, `platform`, `arch`, `mode`, `state`, `updatedAt`。
     - `platform` 须属于合法枚举 `['linux', 'darwin', 'windows', 'freebsd']`（禁止未知字符串或未探测硬编码误报）。
     - `arch` 须属于归一化标准集 `['amd64', 'arm64', '386', 'arm', 'riscv64']`（禁止 `x86_64` 与 `amd64` 混用）。
   - **本机 `local` 节点硬性非零与范围断言（P0 阻断）**：
     - `Number.isFinite(cpuPercent) && cpuPercent >= 0 && cpuPercent <= 100`
     - `Number.isFinite(memPercent) && memPercent > 0 && memPercent <= 100`
     - `Number.isFinite(diskPercent) && diskPercent > 0 && diskPercent <= 100`（根分区使用率不可能为 `0%`）
     - `Number.isFinite(load1) && load1 >= 0`
     - 新鲜度门禁：`Date.now() - Date.parse(updatedAt) < 60_000`
   - **跨节点全零退化与错位拦截（P0 阻断）**：
     - 统计所有在线节点（`state !== 'Unhealthy' && state !== 'CircuitOpen' && state !== 'Orphaned'`）：**严禁所有在线节点的 `cpuPercent` 全部严格等于 `0`**（配合 2 次采样或后端启动预热采集，确保至少存在有效非零 CPU 采样；若确实不支持的平台须显式返回 `null` 或 `cpuSupported: false` 标志，严禁静默填 `0`）。
     - 对 `agentless-ssh` 在线节点，若 `diskPercent === 0 && memPercent >= 99.9 && load1 > 50`，判定为 SSH 指标解析错位风险并直接失败报告。
2. **新增 `/api/nodes/local/history` 接口校验**：
   - 断言返回非空数组，最近点 `v2`（内存）`> 0`、`v3`（磁盘）`> 0`，时间戳单调非降。
3. **新增前端渲染值与 API 一致性核对**：
   - 在 `runServerProbeCoreInteractions` 中读取 `local` 卡片 DOM 渲染的 CPU/内存/磁盘文本，断言与 `/api/nodes` 数值一致且内存、磁盘不为 `0.0%`。

---

## 5. 分阶段联合优化实施计划

### Phase 1：P0 止血与数据/布局正确性修复（最高优先级）

| 负责方 | 改动目标文件 | 具体实施内容 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **后端** | `plugins/server-probe/cmd/server-probe/main.go`<br>`plugins/server-probe/cmd/lwt-probe-agent/main.go` | 1. **本机 CPU & 磁盘采集**：新增 `/proc/stat` 双次/跨周期时间片差分计算真实 `CPUPercent`（启动时做 `200ms` 预热采样避免首帧 `0`），使用 `syscall.Statfs("/")` 计算真实 `DiskPercent`。<br>2. **SSH 探测脚本加固**：改为带显式 `KEY=VALUE` 标记的健壮脚本（`LOAD=`、`CPU=`、`MEM=`、`DISK=`、`OS=`、`ARCH=`），用 `MemAvailable`（回退 `free`）与 `df -P /`（POSIX 防折行），逐项校验避免错位。<br>3. **平台与架构归一化**：按 `uname -s` 映射 `linux/darwin/freebsd`（或识别 Windows），按 `uname -m` 统一 `x86_64 -> amd64`、`aarch64 -> arm64`，探测失败保留 `"unknown"` 而非伪造 `"amd64"`。<br>4. **Push Agent 补齐**：在 `lwt-probe-agent` 同步补齐 CPU 与磁盘采集；非 Linux 平台标记不支持或使用跨平台采集。 | `GET /api/nodes` 中 `local` 与正常 Linux 节点 `cpuPercent`/`memPercent`/`diskPercent` 均为真实非零合理值；`R7FN`/`S8` 不再出现行错位与 `x86_64`/`amd64` 混用；Go 单元测试全绿。 |
| **前端** | `plugins/server-probe/ui/styles.css` | 1. **消除首卡裁切与双滚动条**：为 `.nodes-scroll-container` 增加 `padding: 4px 2px 6px` 与 `scroll-padding-top: 6px`（完整容纳首卡边框与 `2px` 聚焦环）；重构高度约束（桌面端采用 `height: 100dvh; overflow: hidden` + `flex: 1; min-height: 0` 自适应剩余高度，移动端 `<=768px` 取消内层 `max-height` 改为单一页面滚动流，彻底消除双重纵向滚动条）。<br>2. **加固 `[hidden]`**：统一 `[hidden] { display: none !important; }`。 | `1280x800`、`1280x600`、`390x844`、`390x667` 及 iframe 嵌入态下首卡 `top >= container.top`、聚焦环无裁切、移动端零双重滚动条、`hiddenButVisible === 0`。 |
| **测试** | `tests/smoke/lib/plugin-e2e-runner.mjs`<br>`tests/smoke/pfd70-server-probe-e2e.mjs` | 落地第 4 节全部 P0 门禁：BoundingBox 顶部/底部裁切检测、防双滚动条检测、`[hidden]` 不可见检测、`/api/nodes` 指标非零与平台/架构归一化断言。 | 修复前执行升级脚本可**稳定复现并拦截**上述两类问题；修复后 6+ 维真机 E2E 全部 PASS。 |

### Phase 2：P1 可观测性完善与体验打磨

| 负责方 | 改动目标文件 | 具体实施内容 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **后端** | `plugins/server-probe/cmd/server-probe/main.go` | 1. FSM 状态机综合评估 `max(CPUPercent, MemPercent, DiskPercent)`。<br>2. `handleIngest` 同步更新已有节点的 `Name`/`Platform`/`Arch`。<br>3. 启动后立即异步触发一次 `pollAgentlessNodes`，消除 15s 冷启动空窗。<br>4. 扩展历史点字段（或新增 `Value4` / 结构化点）支持 CPU 历史曲线。 | 节点高 CPU/高磁盘可正确触发 FSM 状态迁移；历史接口包含完整 4 维指标。 |
| **前端** | `plugins/server-probe/ui/app.js`<br>`plugins/server-probe/ui/index.html`<br>`plugins/server-probe/ui/styles.css` | 1. 区分未采集（`null`/`undefined` 显示 `N/A` 灰色占位）与真实 `0.0%`。<br>2. SVG 历史趋势图补充 CPU 曲线，并在右侧/顶部明确标注 `Load1` 归一化上限（如 `Load1 max: 2.40`），消除混轴歧义。<br>3. 桌面详情分栏态下左右两栏高度与视口联动。 | 卡片与详情页指标语义一致；SVG 趋势图刻度清晰无歧义；未采集指标不再误报 `0.0%`。 |
| **测试** | `tests/smoke/pfd70-server-probe-e2e.mjs` | 接入 `/api/nodes/local/history` 4 维数据校验、前端 DOM 指标与 API 数值一致性校验、移动端触控/字号阻断门禁。 | 历史曲线接口与前端展示全链路回归通过。 |

### Phase 3：P2 工程化与持续回归固化

1. **后端单元测试**：新增 `plugins/server-probe/cmd/server-probe/collector_test.go`，针对 `/proc/stat` 差分、SSH `KEY=VALUE` 解析（含折行 `df`、部分命令失败、非 Linux 节点）编写表驱动单测。
2. **热更即验收工作流**：在 `pfd70` 执行 `server-probe` 插件热更新（零容器停机）后，固定执行 `node tests/smoke/pfd70-server-probe-e2e.mjs` 作为必过回归门禁，并将脱敏截图与 JSON 报告留档。

---

## 6. 回滚与风险控制

- **后端回滚**：`server-probe` 为独立 Go 静态 ELF 微服务，保留上一版二进制备份，异常时原子替换并调用 `POST /api/Plugins/server-probe/Restart` 即可秒级回滚（零宿主容器停机）。
- **前端回滚**：`plugins/server-probe/ui/` 为纯静态资源，支持按提交回滚或热替换，无需重建镜像。
- **测试门禁演进**：先合入测试升级脚本验证“红灯可复现”，再合入 Phase 1 前后端修复实现“绿灯闭环”，严禁跳过真机 Chromium 运行仅凭静态审查结单。
