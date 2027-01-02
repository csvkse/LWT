# 2027-01-02 Obsidian 多插件绑定三阶段收尾复盘与 AO 编排优化报告

> **报告类型**：三阶段收尾复盘（阶段1 经验书/门禁 → 阶段2 追踪归因 → 阶段3 编排与提示词优化）
> **制定时间**：2027-01-02
> **证据来源**：`.ao/scratch/ao-raw-metrics-20270102.json`（fanout/run 原始指标）、`docs/plugin-development-guide/23-obsidian-binding-and-api-mcp-experience-and-gates.md`（阶段1 经验书）
> **关联方案**：`docs/2027-01-02-obsidian-plugin-binding-and-api-mcp-plan.md`
> **证据缺口声明**：本报告要求的 `.ao/scratch/ao-trace-report-20270102.md` **在仓库中不存在**（`.ao/scratch/` 仅有 `ao-raw-metrics-20270102.json`、`research-plugin-binding.md`、`research-obsidian-api-mcp.md`）。该缺失正是 `obsidian-3stage-closing-experience-gates-ao` 中 `stage2-ao-trace-analysis` 以 `worker-reported-blocked`（exitCode 5）失败的直接原因。本报告的指标全部由 raw metrics JSON 逐条复算，未引用任何未落盘的内容（AO-OPT-09 即为此立项）。

---

## 一、端到端多阶段编排关键指标汇总

阶段链路：调研/设计 → P0 地基与权限内核 → P1 外部 API/MCP/绑定 → P2 UI 与共享挂件 → 热更真机验收 → 三阶段收尾（经验书/门禁 → 追踪归因 → 编排优化）。

### 1.1 DAG 级指标（数据源：`fanouts[]`）

| DAG / fanout | 状态 | 节点数 | 声明 maxParallel | 实测并发 | sumMs | wallMs | 有效并行度 | 非成功节点 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `obsidian-binding-and-api-mcp-design`（调研→合稿） | Succeeded | 3 | 2 | **1** | 482,260 | 483,094 | 0.998 | 0 |
| `obsidian-p0-foundation-and-auth` | **Timeout** | 2 | 2 | **1** | 611,057 | 614,138 | 0.995 | 1（`p0-obsidian-core-and-auth` 超时） |
| `obsidian-p1-api-mcp-and-binding`（首轮） | **Conflict** | 3 | 2 | **1** | 724,276 | 794,862 | 0.911 | 1 超时 + 1 冲突 + 1 跳过 |
| `obsidian-p1-vault-serial`（改串行重跑） | Succeeded | 3 | 1 | 1 | 744,181 | 747,422 | 0.996 | 0 |
| `obsidian-p2-ui-and-widget` | Succeeded | 2 | 1 | 1 | 386,369 | 386,968 | 0.998 | 0 |
| `obsidian-3stage-closing-experience-gates-ao` | **Failed** | 3 | 1 | 1 | 334,826 | 341,592 | 0.980 | 1 失败（stage2）+ 1 跳过（stage3） |
| **合计** | — | **16** | — | **1** | **3,282,969** | **3,368,076（56.1 min）** | **0.975** | **6 / 16 = 37.5%** |

> 注 `maxMs/sumMs` 列：`sumMs / wallMs ≈ 1.0` 表示节点实际**串行**执行。由 `runId` 起止时间戳可复算：`research-plugin-binding` 16:06:00 → `research-obsidian-api-mcp` 16:08:45；`p0-lwtkit-and-signal` 16:51:53 → `p0-obsidian-core-and-auth` 16:56:04；`p1-obsidian-api-mcp` 17:03:13 → `p1-source-plugins` 17:09:21。**配置 `maxParallel: 2`，实测并发恒为 1。**

### 1.2 节点级关键事件

| 节点 | DAG | 状态 | 耗时 | exit | 错误原文 | 归因 |
| :--- | :--- | :--- | ---: | ---: | :--- | :--- |
| `p0-obsidian-core-and-auth` | P0 | Timeout | 362,153 | 6 | `timed out (wallclock) after 360s` | 单节点承载 auth+binding+server 多模块，越 360s 硬顶被砍 |
| `p1-obsidian-api-mcp` | P1 | Timeout | 362,144 | 6 | `timed out (wallclock) after 360s` | 同上，ext_api + MCP handler 双模块未切片 |
| `p1-source-plugins` | P1 | Conflict | 362,132 | 0 | `write conflict with another node on the same path` | 无 worktree + 无路径所有权声明；`conflicts: 10`、`highConflicts: 8` |
| `p1-obsidian-binding` | P1 | Skipped | 0 | — | `upstream-timeout` | 上游超时，下游无落盘结论快照 |
| `stage2-ao-trace-analysis` | 收尾 | Failed | 79,577 | 5 | `worker-reported-blocked` | 输入文件 `ao-trace-report-20270102.md` 未由上游产出 |
| `stage3-ao-workflow-optimize` | 收尾 | Skipped | 0 | — | `upstream-failed` | 级联跳过 |

### 1.3 返工墙钟与成本占比

| 返工来源 | 墙钟 ms | 占总墙钟 |
| :--- | ---: | ---: |
| 两次 360s 超时被砍（`p0-core` 362,153 + `p1-api-mcp` 362,144） | 724,297 | 21.5% |
| 冲突节点产出未被采纳（`p1-source-plugins`） | 362,132 | 10.8% |
| P1 改串行整体重跑（`obsidian-p1-vault-serial`） | 747,422 | 22.2% |
| stage2 阻塞（trace 报告缺失） | 79,577 | 2.4% |
| **合计不可复用墙钟** | **1,913,428（31.9 min）** | **56.8%** |

**结论**：本轮 56.8% 的墙钟消耗在「超时被砍 + 写冲突 + 级联跳过」上，而 `maxParallel` 带来的实际并行收益仅 2.5%。**优化目标不是「开更多并行」，而是「把单节点做到不超时、把同层写入做成互斥且可合并」。**

### 1.4 Token 与验收成本（数据源：`runs[]`）

| runId | 状态 | 耗时 | input | output | thinking | cache_read | total |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `20270102T174300-5909b9` | **AcceptanceFailed** | 234,827 ms | 85,969 | 19,548 | 6,619 | 1,326,101 | 105,517 |

- 缓存命中率 ≈ `1,326,101 / (1,326,101 + 85,969) ≈ 93.9%`（上下文复用健康，但「读得多、验收未过」说明**验收前移不足**而非上下文不足）。
- 该 run 以 `AcceptanceFailed` 收尾，与 §三 的 `//go:embed` 漏嵌真机 404 属同一失败面：编译/单测全绿、真机才炸。

### 1.5 热更真机验收（无 fanout 记录项，标注来源）

| 指标 | 值 | 来源/状态 |
| :--- | :--- | :--- |
| 单插件热更耗时 | 5~8 秒，零容器停机 | 阶段1 经验书 §一.4（`deploy-remote.ps1 -HotUpdatePlugin`），**非本次 DAG 度量** |
| 真机 404 捕获耗时 | 「一秒捕获」（Playwright 网络面板） | 经验书 §3.1、§3.6，**未落盘计时证据，列为未验证项** |
| 外部 Token 越权/隔离端到端 | `scripts/accept-obsidian-binding-and-api-e2e.mjs` | 脚本存在；**本次报告未复跑，其结果以 orchestrator 独立运行为准** |

---

## 二、四类问题的具体流程与提示词改进条款

条款编号 `AO-OPT-xx`，可直接引用到领域专家 charter 或 DAG 切片定义中。每条给出：**证据 → 条款 → 落点**。

### 2.1 360s wallclock 超时（两次，占比 21.5% 墙钟）

- **证据**：`p0-obsidian-core-and-auth` 362,153ms、`p1-obsidian-api-mcp` 362,144ms，均为 `exitCode 6 / timed out (wallclock) after 360s`；二者分别承载「auth + binding + server 多模块」与「ext_api + MCP handler」双模块。
- **根因**：节点粒度按「阶段」而非按「可编译交付物」切分；专家一次性读源码→设计→实现→自测，全部完成才落盘，360s 到点即全部作废（无中间产物可续）。
- **条款**：
  - `AO-OPT-01`（切片粒度硬约束）：单节点预算 = **≤ 300s（360s 硬顶的 83%）**，估算公式 `预计耗时 ≈ 新增/修改文件数 × 70s + 90s 读上下文`；**预计 > 300s 或跨 > 2 个 internal 包即必须拆节点**。示范拆法：`p0-obsidian-core-and-auth` → `p0a-auth-kernel`（`internal/auth`）/ `p0b-binding-fsm`（`internal/binding`）/ `p0c-server-wiring`（`internal/server`）。
  - `AO-OPT-02`（节点内 time-box 落盘）：charter 写入「**每 ≤120s 必须产出一次可编译 checkpoint**（`go build ./...` 通过的最小实现 + 一句进度备注），先最小可编译再加强化」。禁止「全部写完再编译」。
  - `AO-OPT-03`（可续跑交接件）：节点提示词固定要求「收尾写 `.ao/handoff/<fanoutId>/<nodeId>.md`：已完成文件清单 / 已验证命令与结果 / 未完成项 / 下一步第一个动作」。超时或失败后由编排器据此**续跑而非重跑**；禁止依赖节点内存上下文传递给下游。
  - `AO-OPT-04`（超时预算显式化）：DAG 节点 JSON 必须显式声明 `budgetSec`，编排器以 `budgetSec × 0.8` 为软告警点、以 `360s` 为硬顶；`budgetSec` 由 `AO-OPT-01` 公式生成而非默认留空。

### 2.2 无 worktree 并行写冲突（10 conflicts / 8 high，引发 22.2% 墙钟整体重跑）

- **证据**：`obsidian-p1-api-mcp-and-binding` `state: Conflict`，`p1-source-plugins` `exitCode 0` 但 `error: write conflict with another node on the same path`；`conflicts: 10`、`highConflicts: 8`；同时 `maxParallel: 2` 而实测并发为 1 → **既没有真正的并行隔离（worktree），串行调度也没能保住写入互斥**。
- **根因**：节点未声明「写路径所有权」，编排器在派发前不做路径交集校验；同层节点共享同一工作目录，冲突只能在提交时被发现。
- **条款**：
  - `AO-OPT-05`（`writes:` 所有权声明 + 派发前静态校验）：每个节点 JSON 必须声明
    `"writes": ["plugins/obsidian-vault/internal/auth/**", "plugins/obsidian-vault/internal/binding/**"]`。
    编排器在派发前对**同层节点**做 glob 交集检查：**任意交集 → 拒绝同层并行**（转串行或拆层），交叠路径报错形如「`p1a` 与 `p1b` 均声明 `plugins/obsidian-vault/internal/server/**`」。
  - `AO-OPT-06`（一仓一同层一写者，并行靠 worktree）：默认策略 `parallelWritePolicy: "worktree"`；**同仓库同层 writer ≤ 1**；确实需要并行写入时，节点必须在独立 git worktree 中运行，由编排器在收尾做 rebase/合并，冲突上抛为 merge 任务而非节点 Conflict。
  - `AO-OPT-07`（冲突不得静默重跑）：节点状态 `Conflict` 时**保留其产出**，编排器生成「合并/续跑」任务（读 `.ao/handoff/...`），禁止整层推倒重跑。本次改串行后 `obsidian-p1-vault-serial` 747s 的成功证明「串行 = 可预期」，说明代价应花在切片而非重试。
  - `AO-OPT-08`（`maxParallel` 与实测并发对账）：编排器每轮结束输出 `声明 maxParallel` vs `实测并发` 字段；若 `sumMs / wallMs > 0.95` 且 `maxParallel > 1`，视为**并行策略失效告警**（本次 4 个 `maxParallel: 2` 的 DAG 全部命中）。

### 2.3 QA/验收专家未发现 `embed.go` 漏嵌，直到真机才暴露

- **证据**：经验书 §3.1——`plugins/signal-watch/ui/embed.go` 显式白名单缺 `obsidian-bind-widget.js`，源码树存在、`go build` 通过、单测全绿，**只有真机浏览器网络面板 404 才暴露**；对应 run `20270102T174300-5909b9` 以 `AcceptanceFailed` 收尾（234,827ms / 105,517 tokens）。
- **根因**：验收专家的判定标准停留在「编译通过 + 单测通过」，缺少「运行期资源可达性」这一类横切检查；且 `OBS-BIND-GATE-01` 已在阶段1 落地，却**未挂进任何 DAG 节点的 acceptance 命令**，门禁存在但无人执行。
- **条款**：
  - `AO-OPT-10`（验收判定从「编译通过」改为「三观测点」）：QA 专家 charter 里删除「编译通过即达成」，改为必须同时给出三项证据：① 浏览器网络面板零 `404`；② 挂件挂载后截图可辨识（DOM 存在 ≠ 视觉可用）；③ 反向用例被拒（只读 Token 写/删 403、跨 Vault 403、`.obsidian/` 403、吊销后 401）。
  - `AO-OPT-11`（静态资源嵌入强制交叉校验）：任何节点若新增 `ui/*.js`，其 acceptance 必须包含「`//go:embed` token 集合覆盖 `index.html` 引用的全部本地 `./*.js`」。首选 `//go:embed all:ui` 通配，白名单写法必配校验。落点：`OBS-BIND-GATE-01`（已在 `scripts/verify-ui-and-agent-contracts.mjs` `[18]` 组）。
  - `AO-OPT-12`（门禁前置，禁止「门禁存在但不执行」）：**经验书已登记的每条 GATE 必须出现在某个 DAG 节点的 acceptance 命令里**；本链路的 P0/P1/P2 收尾节点 acceptance 一律追加
    `node scripts/verify-ui-and-agent-contracts.mjs`（含 `[18]` 组 `OBS-BIND-GATE-01~08`）。编排器在 DAG 校验阶段检查「GATE ID → 至少一处 acceptance 引用」的覆盖闭合。
  - `AO-OPT-13`（QA 只读复核节点，职责分离）：真机验收切片固化为**独立只读节点** `live-acceptance`，权限 `writes: []`（除证据产物目录），acceptance 命令：
    `pwsh -File scripts/deploy-remote.ps1 -HotUpdatePlugin <id>` → Playwright 抓 404/控制台 → `node scripts/accept-obsidian-binding-and-api-e2e.mjs`。
    实现节点不得自证验收（避免「自己写自己判」）。

### 2.4 stage2 阻塞（`worker-reported-blocked` / exit 5）与级联跳过

- **证据**：`stage2-ao-trace-analysis` 79,577ms 后 `exitCode 5`；其上游 `stage1-experience-and-gates` 成功但**未产出** `.ao/scratch/ao-trace-report-20270102.md`；`stage3` 因而 `upstream-failed` 跳过。
- **根因**：阶段2 的输入是一份「约定路径的落盘文件」，却被假设由上游节点在运行期生成；跨节点依赖靠约定而非产物契约。
- **条款**：
  - `AO-OPT-09`（跨节点依赖必须落盘 + 前置物化节点）：任何节点间的数据流必须是**已落盘文件**，并在 DAG 里显式声明 `consumes: [...] / produces: [...]`。追踪报告的生成固化为确定性前置节点 `trace-report-materialize`（读 `.ao` 运行记录 → 写 `.ao/scratch/ao-trace-report-<date>.md`）；下游节点启动前由编排器校验 `consumes` 全部存在，缺失即**在派发前失败**（快速失败，不要浪费 80s）。
  - 级联跳过改进：上游失败时，`Skipped` 下游需保留「已确认结论快照」（读 handoff），便于人工或下一轮续跑，而不是零成本跳过零信息。

### 2.5 Token 抖动与轮次效率（辅助项）

- **证据**：`cache_read 1,326,101` vs `input 85,969`（命中 93.9%），`output 19,548` —— 上下文成本主要来自**重复读大文件**；单 run 235s 却以 `AcceptanceFailed` 结束。
- **条款**：
  - `AO-OPT-14`（预读预算）：节点提示词的 preloaded context 上限 **≤ 1,200 行**，超出部分以「行范围片段 + 关键结论摘要」替代整册读取；经验书每册文首固定给出 ≤ 25 行「给下游专家的结论摘要块」（第 23 册 §一 五步闭环即为范式）。
  - `AO-OPT-15`（无效轮次熔断）：同一节点连续 2 次 acceptance 失败且失败项集合不缩小（无新增通过项）→ 熔断为 `blocked` 并写 handoff，禁止第 3 次盲目重试。

---

## 三、黄金 DAG 切片模板与门禁清单（可直接复用于后续 LWT 大型插件改造）

### 3.1 七切片黄金模板

```
S0 research        ┃ 只读；并行上限 2，但 writes: []；产物：设计文档 + 真实源码约束清单
                   ▼
S1 shared-contract ┃ 先下沉 plugins/_shared/lwtkit 契约包；writes: lwtkit/**；acceptance: go build
                   ▼
S2 core-serial     ┃ 同仓库串行（writer ≤ 1），每节点 ≤ 300s；auth / FSM / server 各自独立切片
                   ▼
S3 ui-and-widget   ┃ 共享零依赖挂件 + index.html 一行 script；acceptance 含 embed 交叉校验
                   ▼
S4 live-acceptance ┃ 只读节点；热更 -HotUpdatePlugin → Playwright 三观测点 → e2e 越权矩阵
                   ▼
S5 experience-gates┃ 经验书四段式 + 仓级 GATE 落地 + README 登记（每条 GATE 必须被 acceptance 引用）
                   ▼
S6 retrospective   ┃ trace-report-materialize（必须落盘）→ 归因 → 编排优化条款
```

### 3.2 节点 JSON 模板（黄金切片）

```json
{
  "nodeId": "p1a-obsidian-ext-api",
  "layer": 1,
  "budgetSec": 240,
  "writes": ["plugins/obsidian-vault/internal/server/**", "plugins/obsidian-vault/internal/server/ext_api_test.go"],
  "consumes": ["plugins/_shared/lwtkit/**", ".ao/handoff/<fanoutId>/p0c-server-wiring.md"],
  "produces": [".ao/handoff/<fanoutId>/p1a-obsidian-ext-api.md"],
  "acceptance": [
    "go -C plugins/obsidian-vault build ./...",
    "go -C plugins/obsidian-vault test -count=1 ./internal/server/...",
    "node scripts/verify-ui-and-agent-contracts.mjs"
  ],
  "onTimeout": "resume-from-handoff",
  "onConflict": "merge-not-rerun"
}
```

**字段纪律**：`writes` 必填（同层 glob 交集即拒绝并行）；`budgetSec ≤ 300`（`AO-OPT-01`）；`consumes` 缺失则**派发前失败**（`AO-OPT-09`）；`acceptance` 必须引用至少一条已登记 GATE（`AO-OPT-12`）。

### 3.3 编排器侧硬门禁（新增 5 条 AO 编排门禁）

| 编排门禁 ID | 校验内容 | 对应条款 |
| :--- | :--- | :--- |
| `AO-GATE-01` | 同层节点 `writes` glob 无交集；同仓库同层 writer ≤ 1（或 `parallelWritePolicy: worktree`） | `AO-OPT-05/06` |
| `AO-GATE-02` | 每节点 `budgetSec` 显式且 ≤ 300；`sumSec` 估算与实际偏差 > 30% 计入编排告警 | `AO-OPT-01/04` |
| `AO-GATE-03` | 每条已登记 GATE ID 至少被一个节点的 `acceptance` 引用（覆盖闭合） | `AO-OPT-12` |
| `AO-GATE-04` | 所有 `consumes` 在派发前存在；跨节点数据流必经落盘文件 | `AO-OPT-09` |
| `AO-GATE-05` | 每轮收尾输出「声明 maxParallel vs 实测并发」「conflicts 计数」；`sumMs/wallMs > 0.95 && maxParallel > 1` 告警 | `AO-OPT-08` |

### 3.4 交付前门禁清单（人工 + 机检，摘自第 23 册并补齐编排项）

- [ ] `AO-GATE-01~05` 全部通过（编排器侧）；本轮 `conflicts = 0`、`timeout = 0`。
- [ ] 每节点均产出 `.ao/handoff/<fanoutId>/<nodeId>.md`，含已验证命令与结果。
- [ ] `node scripts/verify-ui-and-agent-contracts.mjs` 全绿，其中 `[18]` 组 `OBS-BIND-GATE-01~08` 覆盖：`go:embed` 覆盖校验 / auth 内核与脱敏 / binding FSM 与回环抑制 / `If-Match` 428-412 / MCP `tools/list` 动态裁剪 / 三源插件接入一致 / `lwtkit` 契约 / 第 23 册经验书登记。
- [ ] 真机三观测点：Playwright 零 404 / 挂件截图可辨识 / 越权反向用例全拒（只读写删 403、跨 Vault 403、`.obsidian/` 403、吊销后 401）。
- [ ] `node scripts/accept-obsidian-binding-and-api-e2e.mjs` 退出码 0。
- [ ] 热更走 `scripts/deploy-remote.ps1 -HotUpdatePlugin <id>`，未触发全量容器重启。
- [ ] 跨插件通信只经 `lwtkit.PluginInvokeClient`（`payload` 为字符串），DTO 只经 `obsidianbind`；源插件不读写 Vault 目录、不互相 import。
- [ ] 文档无真实凭据/公网 IP（RFC 5737 占位 + `sk-*test-secret*` 占位）。

### 3.5 下轮 LWT 大型插件改造的启动配方（照抄即可）

1. 用 §3.1 七切片建 DAG，**先写 §3.2 的节点 JSON skeleton（含 `writes`/`budgetSec`/`acceptance`）再派活**；
2. 跑 §3.3 的 5 条编排门禁做**派发前**静态校验（这一步能直接消掉本次 56.8% 的返工墙钟）；
3. 每个 S2/S3 节点 charter 首段固定注入 `AO-OPT-02/03`（120s checkpoint + handoff 落盘）与经验书 ≤25 行结论摘要；
4. S4 用只读节点做热更真机验收，判定以「三观测点」为准而非编译通过；
5. S5 把新根因抽象成 `OBS-XXX-GATE-0x` 并**同时**登记到经验书 + `verify-ui-and-agent-contracts.mjs` + 下一轮某节点的 `acceptance`（三处缺一即视为未完成）；
6. S6 先跑 `trace-report-materialize` 落盘追踪报告，再写复盘；复盘必须给出「指标表 + 条款编号 + 黄金模板」三件套。

---

## 四、未验证项与待补证据

| 项 | 状态 | 后续动作 |
| :--- | :--- | :--- |
| `.ao/scratch/ao-trace-report-20270102.md` | **缺失** | 按 `AO-OPT-09` 落 `trace-report-materialize` 节点补齐；本报告指标已由 `ao-raw-metrics-20270102.json` 复算替代 |
| 真机 404「一秒捕获」计时 | 经验书记述，无落盘计时 | 纳入 S4 节点 produced 证据（Playwright 网络日志时间戳） |
| `accept-obsidian-binding-and-api-e2e.mjs` 本次结果 | 未在本报告复跑 | 由 orchestrator 独立运行确认；门禁清单已列为必过项 |
| `maxParallel` 实测并发恒为 1 的编排器内部原因 | 现象已由 runId 时间戳证实，代码级原因未定位 | 作为 `AO-GATE-05` 的下一轮排查项（`worktree` 未启用 / 调度串行化二者之一） |
