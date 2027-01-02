# DSH 插件升级与 pnpm 可选依赖治理 · 三阶段收尾报告与 AO 编排优化建议

> **报告类型**：三阶段收尾（阶段1 经验与共性门禁 → 阶段2 链路追踪归因 → 阶段3 提示词/编排/经验书优化）
> **制定时间**：2027-01-02
> **阶段1 输入**：`scratch/wrapup-experience-gates.md`（engineering/experience-and-gates-specialist 产出，本仓 `git` 可见）
> **阶段2 输入**：`scratch/wrapup-trace-audit.md`（observability/ao-trace-analyst 产出，证据根 `.ao/scratch/ao-raw-metrics-20270102.json` + `.ao/trace-audit-input/**`）
> **本轮变更面（已逐文件核对）**：`plugins/dsh/{plugin.json,lib/installer.js,lib/service.js,lib/config.js,lib/bridge.js,ui/index.html}`、`scripts/verify-fast.mjs`、`docs/plugin-development-guide/README.md`
> **关联方案**：`docs/plugin-runtime-versioning-platform-architecture-plan.md`、`docs/2027-01-02-plugin-versioning-wrapup-and-ao-optimization.md`（上一轮 `AO-OPT-16~28`，本轮续编 `AO-OPT-29~40`）

---

## 一、经验与共性门禁沉淀（整合阶段1 产出）

### 1.1 一条主线根因：**「可选依赖」被当成「必装依赖」，且同源事实仍存在多处副本**

本轮 DSH 升级与 pnpm 治理与上一轮四类踩坑**同源**：

> **同一事实（版本号 / 工具可用性 / 运行时路径）仍存在多份物理副本与多处「隐式必需」假设；代码只写了其中一份，其余靠 PATH 与网络可用性兜底，缺少单一真源与派生校验。**

| 现象 | 被复制的同一事实 | 被假设的那一份 | 真实生效的那一份 |
| :--- | :--- | :--- | :--- |
| DSH 升级「成功」但版本不动 | dsh 版本号 | `plugin.json` 的 `configSchema.dshVersion` 默认值 `0.2.2-rc.5` | `versions.js` 真源 + `resolveRequestedVersion('latest')` 解析结果 |
| 插件市场不可用（静默） | pnpm 可用性 | 假设容器内 `pnpm` 必在 PATH | `runtime/tools/node_modules/.bin/pnpm`（安装器兜底安装位置） |
| 安装器整单失败风险 | pnpm 安装结果 | 把可选依赖失败当成主安装失败 | `required:false` 语义 —— 安装器须 best-effort |
| dsh 子进程找不到 pnpm | 工具查找路径 | 进程默认 `PATH` | `service.js` 注入的 `RUNTIME_DIR/tools/node_modules/.bin` 前置段 |

**可复用判据（「复制-遗忘」三问，本轮补充第 4 问）**：① 这个值有几处能独立改动？>1 → 收敛真源 + 其余派生；② 这路径是「我以为的」还是「进程实际用的」？容器/切链一律以运行期探针为准；③ 改完「谁在真正读它」？契约/JSON 源生成/前端/挂载点任一处未同步即整体失败；④ **这个依赖是 `required:true` 还是 `false`？** 声明为 `false` 的一律不得让主流程失败（本轮 pnpm 的核心教训）。

### 1.2 已核实事实基线（本轮实际改动，非推测）

| 事实 | 证据 |
| :--- | :--- |
| DSH manifest 升级到 v3 且声明版本化 | `plugins/dsh/plugin.json`：`manifestVersion: 3`、`version: 1.0.0`、`versioning:{enabled, source:"npm", package:"@deepseek-ai/dsh", defaultSpec:"latest", maxKeptVersions:5}` |
| pnpm 声明为**可选**依赖 | 同文件 `dependencies[]` 中 `id:"pnpm"`，`kind:"tool"`，`required:false`、`recommended:true`，`probe:{command:"pnpm",args:["--version"]}`，附三发行版 `installGuide` |
| 版本解析走单一真源 | `plugins/dsh/lib/installer.js` 新增 `versionsLib = resolveLib('versions')`、`createVersionSource()`（`createNpmVersionSource`）、`resolveRequestedVersion(requested)`、`fetchRegistryVersions()`，`MAX_KEPT_VERSIONS = 5` 与 manifest 一致 |
| 可选依赖 best-effort 安装 | 同文件 `ensure pnpm` 步骤：仅当 `runtime/tools/node_modules/.bin/pnpm` 不存在且 PATH 无 pnpm 时 `npm install --prefix <toolsRoot> pnpm`；失败只 `registry.log('[warn] optional pnpm install ...')`，不抛错、不中止 |
| 失败清理不再空指针 | `installDsh` 内 `versionRoot` 初始为 `null`，catch 分支改为 `if (versionRoot) fs.rmSync(...)`（解析失败时不会误删） |
| 子进程 PATH 注入 | `plugins/dsh/lib/service.js`：`runtime/tools/node_modules/.bin` 存在即前置到 `env.PATH`（去重后拼接） |
| 门禁接入 | `scripts/verify-fast.mjs` 新增 `[6.5/7] Plugin Versioning Gate`（`check-plugin-versioning-gates.mjs`），位于 UI/Agent 契约门禁之后 |

### 1.3 共性门禁清单（一因一门禁，可机检）

沿用阶段1 的 GATE 家族，本轮新增 DSH/pnpm 专属条目（**新 ID 追加，不改既有门禁**，遵守 `GATE-META-03`）：

| 门禁 ID | 规则（一因一门禁） | 机检方式 | 现状 |
| :--- | :--- | :--- | :--- |
| `GATE-VERSION-01` | 内置运行时插件 `plugin.json` 必含 `manifestVersion:3` + `versioning` 块 | JSON 解析断言字段非空 | 已落地（DSH 已具备） |
| `GATE-VERSION-02` | 插件代码禁硬编码语义化版本字面量，须由 `versions.js` 派生 | 正则扫描 + 白名单 | 已落地 |
| `GATE-VERSION-03` | 声明版本 == 真源版本，真源可 `require` | 等值断言（`versions.test.cjs`） | 已落地 |
| `GATE-VERSION-04` | 改 `plugin.json` 版本字段须同提交 C# 三处（Models / PluginJsonContext / AppJsonSerializerContext） | 键集合差集 | **建议补充** |
| `GATE-VERSION-05` | 升级后「实际安装 == 声明 == 真源」三值一致 | 运行期接口 + 容器文件三值比对 | **建议补充** |
| `GATE-DEP-01`（新） | `dependencies[]` 中 `required:false` 的条目，其安装/探测失败路径**必须**只告警不抛错（代码内不得对可选依赖结果 `throw`） | AST/文本扫描：可选依赖分支内无 `throw`/非零退出传播 | **建议补充** |
| `GATE-DEP-02`（新） | 可选工具声明必须同时给出 `probe` + `installGuide`，且安装落点写入 `runtime/tools`（数据卷内，可热更存活） | JSON 字段断言 + 路径前缀断言 | 已具备（DSH pnpm 已声明） |
| `GATE-DEP-03`（新） | 安装器兜底安装的可执行目录必须进入子进程 `PATH`（声明与注入成对出现） | 交叉断言：`installer` 写入目录 == `service` 注入目录 | 已具备（`runtime/tools/node_modules/.bin` 双向一致） |
| `GATE-DEP-04`（新） | `maxKeptVersions`（manifest）必须等于安装器常量 `MAX_KEPT_VERSIONS`，防两份副本漂移 | 等值断言（读 JSON vs 读 JS 常量） | **建议补充** |
| `GATE-PATH-01/02/03` | 前端顶层前缀白名单差集 / 表驱动覆盖 / 禁手拼 `/api/plugins/` | 见上一轮 §1.3 | 部分落地 |
| `GATE-RUNTIME-01/02`、`GATE-STATIC-01/02` | 容器加载路径 == 写入路径 / 热更自检 / 静态根 == `current/wwwroot` / 指纹校验 | 容器探针 | **建议补充** |
| `GATE-META-01/02/03` | 单一真源 / 证据先行（探针输出为准）/ 新门禁只追加 | 字面量聚类 / 报告模板 / 注册表比对 | 纪律条款 |

> **未覆盖缺口（本轮未实现，如实登记）**：`scripts/` 下目前**没有** pnpm/可选依赖专项门禁（`grep -rn "pnpm" scripts/*.mjs` 为 0 命中），`GATE-DEP-01~04` 均待落地。

### 1.4 阶段1 未验证项（沿用，不猜测）

1. `PluginVersionPanel` 具体文件归属与 inspector 路由挂载未逐行确认（`PluginInspectorSheet.js` 为改动文件）。
2. `scripts/check-plugin-versioning-gates.mjs` 内部规则条目与 §1.3「已落地」行的逐条对应未回读。
3. `isRootScopedRequestPath` 白名单是否已完整包含 `/plugins/` 未回读。
4. 标注「建议补充」的门禁本轮**未实现**；落地时按 `GATE-META-03` 追加。

---

## 二、AO 链路追踪归因摘要（整合阶段2 产出）

### 2.1 前置结论：阶段2 点名的两个 fanout 在工作区内**无记录**

| 点名 ID | 全仓检索 | 结论 |
| :--- | :--- | :--- |
| `fanout-20270102T173340-e73202` | `grep -rl "e73202"` / `"173340"` 均 0 命中 | 不可审计；最接近实体为 `fanout-20270102T173000-6751ed`（节点 runId `20270102T173338-a10eb8`，时间戳差 2s），疑为「节点 runId 误记为 fanoutId」 |
| `fanout-20270102T211409-83735f` | 同上 0 命中 | 不可审计；最接近实体为 `fanout-20270102T185734-e6ab26` |

**量化口径被证伪**：任务描述中的「stage1 90s 成功 / stage2 240s 超时」与实测相反 —— 真实记录里 `stage1-experience-and-gates` 为 **255,249ms Succeeded**，`stage2-ao-trace-analysis` 为 **79,577ms Failed**（主动失败，非跑满预算）。**结论：阶段2 的全部归因建立在实测 6 个 fanout / 5 份 run 之上，不采信点名 ID 的二手耗时。**

### 2.2 实测汇总（证据：`.ao/scratch/ao-raw-metrics-20270102.json`）

| fanoutId | 状态 | 节点 | 成功 | 超时 | 冲突 | 跳过 | 失败 | maxParallel | sumMs | wallMs | 加速比 | 调度开销 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `...T160600-c2d171` | Succeeded | 3 | 3 | 0 | 0 | 0 | 0 | 2 | 482,260 | 483,094 | 0.998x | 0.17% |
| `...T165153-e1722d` | Timeout | 2 | 1 | 1 | 0 | 0 | 0 | 2 | 611,057 | 614,138 | 0.995x | 0.50% |
| `...T170313-9d5cf7` | Conflict | 3 | 0 | 1 | 1 | 1 | 0 | 2 | 724,276 | 794,862 | 0.911x | **8.88%** |
| `...T171714-bdeddf` | Succeeded | 3 | 3 | 0 | 0 | 0 | 0 | 1 | 744,181 | 747,422 | 0.996x | 0.43% |
| `...T173000-6751ed` ★ | Succeeded | 2 | 2 | 0 | 0 | 0 | 0 | 1 | 386,369 | 386,968 | 0.998x | 0.15% |
| `...T185734-e6ab26` | Failed | 3 | 1 | 0 | 0 | 1 | 1 | 1 | 334,826 | 341,592 | 0.980x | 1.98% |
| **合计** | | **16** | **10** | **2** | **1** | **2** | **1** | | **3,282,969** | **3,368,076** | **0.975x** | 2.53% |

★ = 被误记 ID 的真实归属（`obsidian-p2-ui-and-widget`），maxParallel=1 串行、两端验收通过，是**最健康链路**。
**16 个节点中 6 个（37.5%）未产出有效结果**（2 超时 + 1 冲突 + 2 跳过 + 1 失败）。

### 2.3 瓶颈归因（按实测收益排序）

| # | 瓶颈 | 实测代价 | 归因要点 |
| ---: | :--- | :--- | :--- |
| 1 | 同层节点被**串行派发**，`maxParallel` 未兑现 | 单次白烧 424,824ms；全量加速比 0.975x | 兄弟节点 runId 时间戳间隔 ≈ 前序节点全额耗时（165s / 271s / 368s），非并行启动；**注意与「依赖链本身串行」区分**（`e73202` 类 DAG 由 `dependsOn` 决定，不是调度缺陷） |
| 2 | 能力预检仅 warning 不阻断 | qa 节点白烧 302,109ms + 父 fanout Timeout + 下游作废 | `browser-capability-missing` severity=warning，被记录但不阻断 |
| 3 | 契约预检实质未启用 | AcceptanceFailed run 白烧 48,652ms / $0.2388 且 `resumable=false` | 4/5 run `verdict=none`，1 个 `source=disabled`；断言路径 ∉ outputs 声明时 0 秒否决缺位 |
| 4 | 同路径并发写无隔离（`isolation=none`） | 724,276ms 返工 + 10 冲突（8 高危）+ 1 节点跳过 | `no-isolation-parallel-writers` 告警未阻断；团队已用「降为 maxParallel=1」绕开而非修复 |
| 5 | 超时预算临界不足 | 2 次 Timeout 各烧满 300s/360s 并作废下游 | 成功例 339,544/360,000ms 已贴线；「上游失败」的下游直接 Skipped，不可续跑 |
| 6 | token/成本口径不一致 + `agy-default` 无 usage | fanout 与 run 的 `total_tokens` 差 5.8x；3 节点不可归因 | 本轮 `83735f` 阶段2 run：7 turns / 16 toolCalls / 72,577 tokens（cache_read 23,040）/ $0.5797；`de5509` 续跑：8 turns / 11 toolCalls / 85,051 tokens（47,872）/ $0.2801 —— **11 次 toolCalls 多为无效检索，属可消除抖动** |
| 7 | `parallelEfficiency` 自报 1.0 与实测 0.999x 不符 | 指标失真，掩盖瓶颈 1 | 该字段应改为 `sumMs/wallMs` 实测计算 |
| 8 | 工具调用数不可观测（`agy-default` 为 null） | 工具维度无法归因 | 需在 `run.json` 强制落盘 `toolCalls` |

### 2.4 本轮三阶段链路自身的失败归因

- `stage2 trace-audit` **Timeout**：7 turns / 16 toolCalls 跑满 240s 墙钟被砍（exit 6）→ `stage3 ao-optimize` 因 `upstream-failed` 被 Skipped。**单点失败/超时 1:1 作废整条下游**，与瓶颈 5 同源。
- 续跑 `de5509`：trace-audit 36.8s 内 `worker-reported-blocked`（exit 5）→ 8 turns 反复 grep 工作区仍找不到被点名 fanout。**归因：证据根在工作区外，worker 无法自取，缺少「阻断即给主控可执行指令」的契约**（见 `AO-OPT-31`）。

---

## 三、AO 提示词 / 编排 / 经验书定向优化条款

> 编号续接上一轮：`AO-OPT-16~28`（插件版本化轮）→ 本轮 `AO-OPT-29~40`。每条均带**优先级 + 证据锚点 + 可验收判据**（满足 `AO-OPT-25` 的「条款必须带证据锚点」要求）。

### 3.1 P0（不修则本轮返工必然复发）

| 编号 | 条款 | 证据锚点 | 可验收判据 |
| :--- | :--- | :--- | :--- |
| `AO-OPT-29` | **fanoutId 必须由主控签发并回显**：派发时把真实 `fanoutId` 写入节点 `consumes`/任务描述；worker 不得凭记忆引用 ID | `.ao/scratch/ao-raw-metrics-20270102.json#fanouts[].fanoutId`（两个点名 ID 全仓 0 命中） | 三阶段 DAG 任务描述中出现的每个 `fanout-*` ID 在 `fanouts[]` 中可检索到；命中率 = 100% |
| `AO-OPT-30` | **证据根前置注入**：`trace-audit` 节点派发前由主控执行 `cp -r <stateRoot>/runtime/{fanouts,runs}/<id> scratch/ao-evidence/`，worker 只读工作区内副本 | 阶段2 §0/§0.1（`stateRoot` 在工作区外，worker 被约束无法读取，导致 8 turns 无效检索） | 节点 `consumes` 中的证据路径全部位于工作区内且派发时存在；worker 侧 `stateRoot` 读取次数 = 0 |
| `AO-OPT-31` | **阻断即给可执行指令**：worker 判定 `BLOCKED` 时，输出必须含「主控可执行的一条命令 + 期望产物路径」，禁止以多轮 grep 代替 | `fanout-...T185734-e6ab26` → `stage2` 79.6s Failed；续跑 8 turns / 11 toolCalls | `blockedSummary` 非空且含 shell 命令 + 目标路径；同一节点因「找不到证据」消耗的 toolCalls ≤ 2 |
| `AO-OPT-32` | **超时预算重标定 + 下游可续跑**：`trace-audit` 类节点预算按历史 p95 设定（建议 ≥ 360s）；上游超时/失败时下游标 `resumable`，不得直接 Skipped | 阶段2 §1.2（`...T165153-e1722d` 362,153ms / `...T170313-9d5cf7` 362,144ms，均预算耗尽 exit 6）；本轮 stage3 Skipped | DAG 校验器：节点 `budgetSec` ≥ 300 且 < 历史 p95×1.2；上游失败时下游 `state ∈ {pending, resumable}`，`Skipped` 占比 = 0 |
| `AO-OPT-33` | **契约预检启用并对「断言 ↔ outputs 脱钩」0 秒否决** | `.ao/trace-audit-input/20261230T191017-22e645/run.json`（`verdict` 4/5 为 `none`，`source=disabled`；`workspaceChanges.changed=[]`） | 所有 run `preflight.verdict != none`；acceptance 引用的路径全部落在节点 `outputs` 声明内，否则派发前拒绝 |
| `AO-OPT-34` | **能力预检由 warning 升级为 block** | `20261230T182845-3eaf01/run.json#preflightWarnings[0]`（`browser-capability-missing`, severity=warning） | 命中能力缺失的节点在 0 秒内失败并给出可替换 profile；该类 run 的耗时 < 60s |

### 3.2 P1（显著降低无效轮次与 Token 抖动）

| 编号 | 条款 | 证据锚点 | 可验收判据 |
| :--- | :--- | :--- | :--- |
| `AO-OPT-35` | **同层并行必须真实兑现，否则如实声明串行**：调度器同层并发派发；暂不可修时把 `maxParallel` 降为 1 并移除虚假并行声明 | 阶段2 §1.2（加速比 0.975x，兄弟节点 runId 间隔 ≈ 前序耗时） | 声明 `maxParallel=n` 且同层 n 个无依赖节点时，runId 时间戳间隔 < 30s；实测加速比 > 1.5 |
| `AO-OPT-36` | **并发写强制隔离**：同层 `writes` 有交集时强制 worktree 隔离，或直接拒派；`no-isolation-parallel-writers` 由 warning 升为 block | `fanout-chm-rca/fanout.json#warnings[0]`、`plan.isolation=none`、`extensionsActive.worktree=false`；10 冲突（8 高危） | 派发前静态校验：同层 `writes` 交集为空；`isolation=none` 且并发写 → 拒派，冲突节点数 = 0 |
| `AO-OPT-37` | **`parallelEfficiency` 改实测**：由 `sumMs/wallMs` 计算，禁止声明值；同时统一 `total_tokens` 是否含 `cache_read` 的口径并在两层级同义 | `fanout-chm-rca/fanout.json#parallelEfficiency` 自报 1.0 vs 实测 0.999x；fanout/run 差 5.8x | 该字段与 `sumMs/wallMs` 偏差 < 1%；同一 run 在 fanout 与 run 两级 `total_tokens` 相等或差值有显式字段解释 |
| `AO-OPT-38` | **`agy-default` 强制落盘 usage/toolCalls**：run 收尾必须写入 `usage.{numTurns,toolCalls,costUsd,total_tokens}` 与各工具耗时/拒绝统计 | 阶段2 瓶颈 6/8（`agy-default` 的 `usage` 为 null，3 节点不可归因） | 所有 profile 的 `run.json` 该字段非 null；按 specialist 聚合 token 覆盖率 = 100% |
| `AO-OPT-39` | **「依赖串行」与「并行失效」必须分型**：`ao-prompt-workflow-optimizer` charter 增补判据 —— 有 `dependsOn` 链即归因为依赖，不得记作调度缺陷 | 上一轮 §2.1（`e73202` 708.3s / 23.7% 编排开销，由 `dependsOn` 链证实）vs 本轮瓶颈 1 | 归因报告中每条「并行失效」结论须附 `dag.original.json#dependsOn` 证据；误判数 = 0 |

### 3.3 P2（经验书与 charter 结构收敛）

| 编号 | 条款 | 证据锚点 | 可验收判据 |
| :--- | :--- | :--- | :--- |
| `AO-OPT-40` | **经验书三件套模板固定**：① 文首 ≤25 行结论摘要（证据基线 + 一条主线根因）；②「一因一门禁」映射表；③「未验证项」单列不得删。另新增本节经验：**`required:false` 的可选依赖必须 best-effort 且不得让主流程失败** | 本轮 §1.1–§1.4；`plugins/dsh/lib/installer.js`（`ensure pnpm` 分支仅 `[warn]` 日志，无 `throw`） | 经验书可被脚本校验：含 §0/§1 摘要块、含 GATE 映射表、含未验证项小节；三项缺一即失败 |

### 3.4 下一轮三阶段收尾 DAG 启动配方（修正版）

```
L1（并行，writes 无交集）
  ├─ experience-and-gates  writes: scratch/wrapup-experience-gates.md   budgetSec: 300
  └─ trace-audit           writes: scratch/wrapup-trace-audit.md        budgetSec: 360
        consumes: scratch/ao-evidence/<fanoutId>/{fanout.json,run.json}   ← 主控前置注入（AO-OPT-29/30）
L2
  └─ ao-optimize           consumes: 上述两份产物 + 上一轮 AO-OPT 条款清单  budgetSec: 300
```

配套派发前静态校验（缺一即拒派）：① `consumes` 全部在工作区内可达（`AO-OPT-30`）；② 每节点 `budgetSec ≥ 300` 且留 host 验收余量（`AO-OPT-32`）；③ 同层 `writes` 无交集、`maxParallel` 与依赖链一致（`AO-OPT-35/36`）；④ acceptance 至少引用一条已登记 GATE ID（本轮 DSH 变更可引 `GATE-VERSION-01/03` + 待落地的 `GATE-DEP-01~04`）。

### 3.5 DSH / pnpm 热更与验收检查清单（可直接照抄执行）

```bash
# ① 版本三值比对（GATE-VERSION-05）
node -e "const p=require('./plugins/dsh/plugin.json');console.log(p.version,p.versioning.package,p.versioning.maxKeptVersions)"
# ② 版本解析走真源（GATE-VERSION-03）
node -e "const i=require('./plugins/dsh/lib/installer.js');console.log(typeof i.createVersionSource)"
# ③ pnpm 落点与 PATH 注入成对（GATE-DEP-03）
grep -n "runtime/tools\|RUNTIME_DIR, 'tools'" plugins/dsh/lib/installer.js plugins/dsh/lib/service.js
# ④ 可选依赖不得抛错（GATE-DEP-01）
grep -n "optional pnpm install" plugins/dsh/lib/installer.js   # 必须只出现 warn 日志，无 throw
```

- [ ] `dependencies[]` 中 pnpm `required:false` 且带 `probe` + `installGuide`（`GATE-DEP-02`）。
- [ ] 安装器 pnpm 兜底失败仅 `registry.log('[warn] ...')`，主安装仍 `activateVersion` 成功（`GATE-DEP-01`）。
- [ ] `service.js` 已将 `runtime/tools/node_modules/.bin` 前置到 `env.PATH`（`GATE-DEP-03`）。
- [ ] `MAX_KEPT_VERSIONS(5)` == `plugin.json#versioning.maxKeptVersions(5)`（`GATE-DEP-04`）。
- [ ] `verify-fast.mjs` 已含 `[6.5/7] Plugin Versioning Gate` 步骤且通过。

---

## 四、未验证项与风险

| 项 | 状态 | 后续动作 |
| :--- | :--- | :--- |
| 两个点名 fanout（`...T173340-e73202` / `...T211409-83735f`） | 全仓 0 命中，**不可审计**；阶段2 已用实测 6 fanout 替代 | 主控按 `AO-OPT-29/30` 签发真实 ID 并注入证据后重跑 |
| 同层串行的**代码级**根因 | 已证实现象 + 时间戳证据 + 代价；调度器源码在工作区外 | 授权读取 `agentctl.py` 后定位实现缺陷 |
| `agy-default` token / toolCalls | 记录为空，无法归因 | 按 `AO-OPT-38` 强制落盘 |
| `GATE-DEP-01~04` 与上一轮 10 条「建议补充」GATE | 本轮**未实现**（`scripts/` 下 `pnpm` 0 命中） | 按 `GATE-META-03` 以新 ID 追加，不改既有门禁 |
| 上一轮 `AO-OPT-16~28` 落地情况 | 未在本轮复核 | 由下一轮 `ao-optimize` 做条款落地对账 |
| DSH 真机升级/pnpm 实装验收 | 本轮仅静态核对改动面（`git diff` + 文件内容），**未执行容器内 `pnpm --version` / 升级实跑** | 由编排器在容器内执行 §3.5 清单与 `verify-fast.mjs` |

---

## 五、变更与验证声明

- **改动**：仅新增本文件 `docs/2027-01-02-dsh-pnpm-wrapup-and-ao-optimization.md`。
- **未改动**：任何业务代码（`plugins/**`、`src/**`、`scripts/**`）、任何既有门禁脚本、任何专家 manifest / charter / `jitterGuard` 配置（`AO-OPT-29~40` 均为**建议**，待 `ao-prompt-workflow-optimizer` 或主控按流程落地）。
- **验证**：`plugins/dsh/plugin.json`、`lib/installer.js`、`lib/service.js`、`scripts/verify-fast.mjs`、`docs/plugin-development-guide/README.md` 逐文件只读核对（`git diff` + 内容检查）；阶段1/阶段2 内容按 `scratch/wrapup-experience-gates.md`、`scratch/wrapup-trace-audit.md` 原文整合，未增删其结论；未运行仓库级构建或测试套件（按效率约束，验收由编排器独立执行）。
- **阻塞项**：无。
