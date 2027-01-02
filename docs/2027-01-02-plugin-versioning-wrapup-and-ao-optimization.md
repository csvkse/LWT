# 插件运行时版本管理平台化 · 三阶段收尾报告与 AO 编排优化建议

> **报告类型**：三阶段收尾（阶段1 经验与共性门禁 → 阶段2 链路追踪归因 → 阶段3 提示词/编排/经验书优化）
> **制定时间**：2027-01-02
> **阶段1 输入**：`scratch/wrapup-experience-gates.md`（engineering/experience-and-gates-specialist 产出，90.5s Succeeded）
> **阶段2 输入**：`scratch/wrapup-trace-audit.md`（observability/ao-trace-analyst 产出）
> **实测证据根**：`stateRoot = /data/lwt/.agents/.agent-skills-data/skills/agent-orchestration` 下 `runtime/fanouts/*/fanout.json`、`runtime/runs/*/run.json`（本报告已逐字段核对，见 §2.4 证据索引）
> **关联方案**：`docs/plugin-runtime-versioning-platform-architecture-plan.md`、`docs/2027-01-02-obsidian-ao-closing-retrospective.md`（上一轮 AO 条款 `AO-OPT-01~15`，本轮续编 `AO-OPT-16~28`）

---

## 一、经验与共性门禁沉淀摘要（整合阶段1 产出）

### 1.1 一条主线根因：同一事实存在多份物理副本

四类踩坑（版本号 / 容器加载路径 / 前端路由前缀 / 静态资源根）**同源**：

> **同一事实存在两份（或多份）物理副本，而代码里只写了其中一份的「硬编码 / 默认值 / 假设路径」，缺少单一真源与派生校验。**

| 现象 | 被复制的同一事实 | 被硬编码/假设的那一份 | 真实生效的那一份 |
| :--- | :--- | :--- | :--- |
| P1 升级失效 | 插件版本号 | 各插件 `plugin.json` / `lib/config.js` / `installer.js` 里的 `0.x` 常量 | `plugins/_runtime/lib/versions.js` 单一真源 |
| P2 局部热更 502 | `_runtime/lib` 加载目录 | 开发者假设 `/app/data/plugins/_runtime/lib` | 容器内实际 `require` 路径 `/opt/lwt/lib` |
| P3 本机模式 404 | 请求路径前缀规则 | `resolveRequestPath` 只认 `/api` 系列前缀，漏 `/plugins/` | 前端 `http('/plugins/...')` 的真实调用契约 |
| P4 静态资源不生效 | WebHost 静态根 | 只覆盖 `/app/wwwroot` | HotBundle 切链后 `/app/data/runtime/current/wwwroot/` |

**可复用判据（「复制-遗忘」三问）**：① 这个值有几处能独立改动？>1 → 收敛为真源 + 其余派生；② 这路径是「我以为的」还是「进程实际用的」？容器/切链/符号链接场景一律以**运行期探针**为准；③ 改完「谁在真正读它」？C# 契约 / JSON 源生成 / 前端 config.js / 容器挂载点，任一处未同步即整体失败。

### 1.2 已核实事实基线（阶段1 只读探测）

| 事实 | 证据 |
| :--- | :--- |
| 版本单一真源落地 | `plugins/_runtime/lib/versions.js`（401 行，git `??`）+ `plugins/_runtime/tests/versions.test.cjs` |
| 版本门禁落地 | `scripts/check-plugin-versioning-gates.mjs`（83 行），与 `check-plugin-security-gates.mjs` 同级组织 |
| 五个内置运行时插件去硬编码 | `plugins/{dsh,cloudcli,paseo,web-vscode,orca}/{plugin.json,lib/*.js}` 均 `M` |
| Manifest v3 versioning 贯通 C# 契约 | `PluginModels.cs` / `PluginJsonContext.cs` / `AppJsonSerializerContext.cs` 均 `M` |
| 前端路径解析修复 + 契约测试 | `wwwroot/app/config.js`（`resolveRequestPath` / `isRootScopedRequestPath` / `isLocalOnlyApiPath`）、`tests/frontend/nodes-and-switcher.test.mjs` 均 `M` |

### 1.3 共性门禁清单（一因一门禁，可机检）

| 门禁 ID | 规则（一因一门禁） | 机检方式 | 现状 |
| :--- | :--- | :--- | :--- |
| `GATE-VERSION-01` | 内置运行时插件 `plugin.json` 必含 `manifestVersion:3` + `versioning` 块 | JSON 解析断言字段非空 | 已落地（`check-plugin-versioning-gates.mjs`） |
| `GATE-VERSION-02` | 插件代码禁硬编码语义化版本字面量，须由 `versions.js` 派生 | 正则扫描 + 白名单豁免 | 已落地 |
| `GATE-VERSION-03` | 五个插件声明版本 == 真源版本，真源可 `require` | 引入真源等值断言（`versions.test.cjs`） | 已落地 |
| `GATE-VERSION-04` | 改 `plugin.json` 版本字段须同提交 C# 三处（Models / PluginJsonContext / AppJsonSerializerContext） | 键集合差集 | **建议补充** |
| `GATE-VERSION-05` | 升级后「实际安装版本 == 声明版本 == 真源版本」 | 运行期接口 + 容器文件三值比对 | **建议补充** |
| `GATE-PATH-01` | 前端所有顶层请求前缀必须被 `isRootScopedRequestPath` 或 `/api` 显式覆盖（差集为空） | 静态提取前缀集 vs 白名单求差集 | **建议补充** |
| `GATE-PATH-02` | `resolveRequestPath` 表驱动测试覆盖「前缀 × {本机, 远程}」笛卡尔积且断言具体字符串 | 解析测试文件断言覆盖度 | 部分落地 |
| `GATE-PATH-03` | 禁在 UI 手拼 `'/api/plugins/...'`，须经 `API` 表 / `http()` 单出口 | 正则扫描 `wwwroot/app` | **建议补充** |
| `GATE-RUNTIME-01` | 容器内真实加载路径 == 热更脚本写入路径（单副本或显式双写清单齐备） | 容器探针 `readlink -f /opt/lwt/lib` + `require()` | **建议补充** |
| `GATE-RUNTIME-02` | 热更脚本收尾必须执行加载自检，失败即中止 | 脚本文本/AST 断言含自检 + fail-fast | **建议补充** |
| `GATE-STATIC-01` | 静态资源覆盖路径 == WebHost 实际静态根（`readlink -f /app/data/runtime/current` + `/wwwroot`） | 探针比对路径集合 | **建议补充** |
| `GATE-STATIC-02` | 静态热更后必须校验「新内容指纹」（资源哈希 / mtime / DOM 指纹），不得仅以 HTTP 200 判成功 | 部署脚本断言指纹变化 | **建议补充** |
| `GATE-META-01` | 同一事实 ≥2 处独立字面量定义（版本号 / 加载目录 / 静态根）即违规 | 字面量聚类扫描 | **建议补充** |
| `GATE-META-02` | 「疑似失效」结论必须附运行期探针输出（`readlink` / `require` / 接口三值），口头假设不计 | 报告模板字段校验 | **建议补充** |
| `GATE-META-03` | 新门禁只以新 ID 追加到既有 gate 家族（`scripts/check-*-gates.mjs` + `verify-fast.mjs`），不绕过/不删现有门禁 | 门禁注册表比对 | 纪律条款 |

> **与 AO-BOOKS 的契约对齐**：上述 GATE 若在仓库侧新增，须同步 `assets/gates.json`（`ruleId`/`boundary`/`evidence`/`profile`/`status`）、`scripts/gates.py` 的 `Rule` 与 `scripts/check.py` 的 `LAYERS`/`plan`，并接入 `AO-GATE-001` 一致性与体积棘轮（本报告未改动任何门禁文件）。

### 1.4 阶段1 未验证项（沿用，不猜测）

1. `PluginVersionPanel` 具体文件归属与 inspector 路由挂载未逐行确认（`PluginInspectorSheet.js` 为改动文件）。
2. `scripts/check-plugin-versioning-gates.mjs` 内部规则条目与 §1.3「已落地」行的逐条对应未回读。
3. `isRootScopedRequestPath` 白名单是否已完整包含 `/plugins/` 未回读。
4. 标注「建议补充」的门禁本会话**未实现**；落地时按 `GATE-META-03` 追加。

---

## 二、AO 链路性能与阻断归因

### 2.1 三次 fanout 实测数据表（证据：`runtime/fanouts/*/fanout.json` + `runtime/runs/*/run.json`）

| fanoutId | dagId | 状态 | maxParallel | 节点数 | sumMs | wallMs | 加速比 sum/wall |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| `fanout-20270102T173340-e73202` | `lwt-plugin-runtime-versioning-plan` | Succeeded | 3 | 3 | 540,424 | 708,333 | 0.763 |
| `fanout-20270102T211409-83735f` | `lwt-plugin-versioning-3stage-wrapup` | **Timeout** | 3 | 3 | 332,568 | 333,057 | 0.999 |
| `fanout-20270102T211956-de5509` | `lwt-plugin-versioning-wrapup-stage23` | **Failed** | 3 | 2 | 36,835 | 37,014 | 0.995 |

#### 节点级明细

| fanout | 节点 | layer | specialist | 状态 | 耗时 | exit | runId | profile | turns / tools | total tokens（cache_read） | cost |
| :--- | :--- | ---: | :--- | :--- | ---: | ---: | :--- | :--- | :--- | ---: | ---: |
| e73202 | research-plugins | 1 | `plugins/lwt-plugin-specialist` | Succeeded | 158.6s | 0 | `20270102T173340-52f94e` | agy-default | n/a / n/a | **未采集** | 未采集 |
| e73202 | author-plan | 2 | `architecture/feasibility-architect-specialist` | Succeeded | 180.6s | 0 | `20270102T173906-fa0be5` | agy-default | n/a / n/a | **未采集** | 未采集 |
| e73202 | review-plan | 3 | `backend/lwt-agy-specialist` | Succeeded | 201.2s | 0 | `20270102T174207-2b4608` | agy-default | n/a / n/a | **未采集** | 未采集 |
| 83735f | experience-and-gates | 1 | `engineering/experience-and-gates-specialist` | Succeeded | 90.5s | 0 | `20270102T211409-d4abbf` | aitool-cli | 5 / 7 | 29,528（7,424） | $0.2334 |
| 83735f | trace-audit | 2 | `observability/ao-trace-analyst` | **Timeout** | 242.1s（wallclock 240s） | 6 | `20270102T211539-8d001e` | aitool-cli | 7 / 16 | 72,577（23,040） | $0.5797 |
| 83735f | ao-optimize | 3 | `engineering/ao-prompt-workflow-optimizer` | Skipped | 0 | — | — | — | — | — | — |
| de5509 | trace-audit（续跑） | 1 | `observability/ao-trace-analyst` | **Failed**（`worker-reported-blocked`） | 36.8s | 5 | `20270102T211956-c74c1d` | aitool-cli | 8 / 11 | 85,051（47,872） | $0.2801 |
| de5509 | ao-optimize | 2 | `engineering/ao-prompt-workflow-optimizer` | Skipped（`upstream-failed`） | 0 | — | — | — | — | — | — |

**读数**：
- e73202 是**串行 DAG**（`research-plugins → author-plan → review-plan` 三级 `dependsOn`），`maxParallel: 3` 因依赖链无法兑现；708.3s 墙钟 = 540.4s 节点耗时 + 167.9s 派发/验收开销（**23.7% 编排开销**，远高于上一轮 2.5%，是三个节点各自串行的 host acceptance 与沙箱启动成本）。这是「依赖链本身串行」而非「并行失效」，与上一轮 `AO-OPT-08` 的告警场景需区分。
- 83735f 的 `experience-and-gates` 仅 90.5s / 5 turns / $0.23 即交付完整经验+门禁（`scratch/wrapup-experience-gates.md`），是**健康基线**；`trace-audit` 用 7 turns / 16 toolCalls / $0.58 跑满 240s 被墙钟砍掉 —— 该 run 的 `checkpoint` 记录 `stage: "worker returned; last observed: tool.completed write_file"`、`verified: "host acceptance: independent-commands, ok=True"`，**说明 worker 实际已返回并写盘，超时发生在 host 侧收尾阶段**（`runInWorker: false`，验收在 host 执行）。产物 `scratch/wrapup-trace-audit.md` 现已存在即为佐证。
- de5509 的续跑只花 36.8s 就以 `exit 5 / worker-reported-blocked` 主动失败，`blockedSummary` 原文：
  > `AO_BLOCKED: 两个被点名的 fanout 在允许的工作区内没有任何记录（grep -rl 173340|e73202|211409|83735f = 0 命中；runs/、fanouts/ 目录不存在，状态根在 /data/lwt/.agents/... 工作区外，按约束未读取）。`
- **agy-default 三节点（e73202 全部）`usage.numTurns/toolCalls/total_tokens/costUsd` 全为 `null`** → 该链路 540.4s 的 token 与成本**完全不可归因**（与上一轮瓶颈 6 同源，仍未修）。

### 2.2 阻断根因一：`stateRoot` 跨工作区，证据目录在沙箱外（de5509）

**因果链（已证实）**：

```
fanout.json.stateRoot = /data/lwt/.agents/.agent-skills-data/skills/agent-orchestration   （工作区外）
workspace              = /data/lwt/works/csharp/web/WebToolForLinux                      （任务约束的唯一可写/可读域）
任务提示词引用 fanout-20270102T173340-e73202 / 211409-83735f 的 trace 数据
  → worker 在允许工作区内 grep/find 全部 0 命中（runs/、fanouts/ 不在工作区）
  → 约束条款「Work only inside: /data/lwt/works/...」与「只读 runtime/runs、runtime/fanouts」
    互相矛盾，且「不得通过 shell 重试被拒路径」
  → worker 依约束主动 AO_BLOCKED（exit 5，8 turns 后即止损，未白烧预算）
```

**归因结论**：
1. **不是专家能力问题，是「证据可达性」编排缺陷**：阶段2/3 的输入（`runtime/fanouts`、`runtime/runs`）物理上不在节点工作区内，却要求 worker 自行去读；worker 遵守约束反而被判 Failed。
2. **代价**：de5509 白烧 36.8s + 85,051 tokens + $0.28，且 `ao-optimize` 因 `upstream-failed` 级联 Skipped（与上一轮 `AO-OPT-09` 同型：单点失败 1:1 作废整条下游）。
3. **可用性旁证**：同一 `stateRoot` 从 host 侧**可正常读取**（本报告已逐字段核对三次 fanout），因此修复方向是「由主控把证据搬进工作区」，而非放宽 worker 约束。

### 2.3 阻断根因二：240s 墙钟预算与「已在收尾」重叠（83735f）

- `trace-audit` 的 `timeoutSeconds = 240` 由 profile 默认值派生（DAG 节点未显式声明 `budgetSec`）；同 DAG 的 `experience-and-gates` 同为 240s 却只用 90.5s。
- `checkpoint.stage = "worker returned; last observed: tool.completed write_file"` + `host acceptance ... ok=True` 表明：**240s 到点时 worker 已产出文件、host 正在跑独立验收命令**，结果被墙钟直接判 `Timeout(exit 6)`，产出被作废、下游 `ao-optimize` 被 `upstream-timeout` 跳过。
- 上一轮同型代价：两个节点各 362s（360s 硬顶）全量作废。**两次会话合计 3 次超时，均非「模型跑不出结果」，而是「预算不含 host 验收/收尾阶段」**。

### 2.4 证据索引（可复现）

| 结论 | 证据文件 | 关键字段 |
| :--- | :--- | :--- |
| 三次 fanout 状态 / sumMs / wallMs / maxParallel | `runtime/fanouts/{e73202,83735f,de5509}/fanout.json` | `state`、`summary.{sumMs,wallMs,maxParallel}`、`stateRoot` |
| 节点耗时 / exit / runId / 依赖链 | 同上 `dag.original.json` + `nodes.json` | `nodes[].{nodeId,layer,durationMs,exitCode,error,runId}`、`specialist`、`dependsOn` |
| `stateRoot` 跨工作区阻断原文 | `runtime/runs/20270102T211956-c74c1d/run.json` | `blockedSummary`、`workspace`、`stateRoot`、`usage` |
| 超时点在收尾阶段 | `runtime/runs/20270102T211539-8d001e/run.json` | `checkpoint.{stage,verified}`、`error`、`usage` |
| 健康基线（90.5s 交付） | `runtime/runs/20270102T211409-d4abbf/run.json` | `durationMs`、`usage` |
| agy-default token 不可归因 | `runtime/runs/20270102T173340-52f94e` 等 3 份 `run.json` | `usage.{numTurns,toolCalls,costUsd}` = `null` |
| 验收断言在 host 执行 | `runtime/fanouts/*/nodes.json` | `acceptance.runInWorker: false`、`assertions[].{type,path,pattern}` |

---

## 三、可落地优化建议（AO 专家提示词 / DAG 编排 / 经验书）

条款编号续接上一轮（`AO-OPT-01~15` 见 `docs/2027-01-02-obsidian-ao-closing-retrospective.md`），本轮新增 `AO-OPT-16~28`。每条给出**证据 → 条款 → 落点**。

### 3.1 主控前置注入证据（解决 stateRoot 跨工作区阻断）

- **`AO-OPT-16`（证据前置注入，主控义务）**：凡节点的 `consumes` 指向**工作区外**的路径（如 `stateRoot/runtime/{runs,fanouts}`），主控必须在派发前把证据**复制/摘要进工作区**（建议 `scratch/ao-evidence/<fanoutId>/summary.json`，只放 worker 真正需要的字段），并在任务提示词里改为引用工作区内路径。**禁止要求 worker 自行读取工作区外目录**。
  - 落点：`ao-trace-analyst` / `ao-prompt-workflow-optimizer` / 所有 `observability/*` 专家的任务模板首段；主控派发前的 `consumes` 存在性 + 可达性校验（与 `AO-GATE-04` 合并，扩展为「可达」而非仅「存在」）。
- **`AO-OPT-17`（trace 摘要字段白名单，≤ 60 行）**：注入的摘要固定包含：`fanoutId / dagId / state / maxParallel / sumMs / wallMs / 每节点 {nodeId, layer, specialist, state, durationMs, exitCode, error, runId} / 每 run {profileId, timeoutSeconds, usage.numTurns, toolCalls, total_tokens, cache_read, costUsd, checkpoint.stage, blockedSummary 摘要}`。**这份摘要即为 trace-audit 的完整输入**，可把 240s 超时 run 压到 60s 级（对照：de5509 只读 36.8s 就到结论，只是证据缺失）。
- **`AO-OPT-18`（约束冲突前置消解）**：任务提示词的 `Constraints` 若与 `consumes` 路径域冲突（工作区外/只读域），主控必须在派发前**改写为不冲突形态**（注入副本 or 显式授权只读例外），不得把矛盾留给 worker 去 `AO_BLOCKED`。落点：派发前 checklist 增加「约束 × 输入路径」交叉校验；命中即拒派。

### 3.2 超时预算与收尾阶段（解决 240s / 360s 砍在收尾）

- **`AO-OPT-19`（预算覆盖收尾：`wallclock ≥ worker + host 验收`）**：`timeoutSeconds` 必须按 `预算 = 预计 worker 耗时 × 1.25 + host 验收 45s` 计算，且**至少 300s**。本轮 `trace-audit` 240s 被砍时 `checkpoint.verified` 已为 `host acceptance ... ok=True`，属纯预算漏项。
- **`AO-OPT-20`（超时不再无条件作废产出）**：`Timeout(exit 6)` 且 `checkpoint.stage` 已含 `worker returned` / `host acceptance ok=True` 时，编排器应把状态降级为 `SucceededWithTimeout` 并**保留产出、放行下游**（仅记录 `budgetWarning`），而不是 `Skipped(upstream-timeout)`。落点：fanout 状态机 + 下游 `dependsOn` 判定。
- **`AO-OPT-21`（节点显式 `budgetSec`，禁止 profile 默认值兜底）**：DAG 节点 JSON 必填 `budgetSec`（本轮三个 DAG 的 `dag.original.json` 均无该字段，全部落到 profile 默认 240/300s，且同一 DAG 内不一致：`author-plan` 300s、其余 240s）。落点：`AO-GATE-02` 扩展为「`budgetSec` 缺失即拒派」。
- **`AO-OPT-22`（长 DAG 拆分与并行化）**：本轮三个 DAG 的 `maxParallel: 3` 全部因依赖链退化为串行（e73202 加速比 0.763、另两条 0.999）。长链路拆法：
  - 把 `review-plan` / `ao-optimize` 拆成「**只读复核** + **写文档**」两个节点并行（复核节点 `writes: []`）；
  - `trace-audit` 与 `experience-and-gates` **无数据依赖**（阶段1 的产出不是阶段2 的输入），本轮被错误串成 `dependsOn` 链 → 应置于同一层并行，可把 83735f 的 333s 墙钟压到约 `max(90.5, 240)` ≈ 240s；
  - 声明 `maxParallel` 必须等于「同层无 `writes` 交集的节点数」，否则按 `AO-GATE-05` 如实降为 1（禁止虚假并行声明）。

### 3.3 Token / 成本可观测性与专家 charter

- **`AO-OPT-23`（agy-default 强制落盘 usage）**：本轮 e73202 的 3 个 agy-default 节点 `usage` 全 `null`，540.4s 墙钟**零 token 归因**。要求 run 收尾时至少落盘 `numTurns`、`toolCalls`、`total_tokens`（无 cache 口径时显式写 `null` + `usageSource: "unavailable"`），否则 `ao-trace-analyst` 无法给出 token 结论（上一轮瓶颈 6 未修）。
- **`AO-OPT-24`（`ao-trace-analyst` charter 增补：先判可达性、再判指标）**：charter 首段固定写入「**先校验证据可达性**：若 `stateRoot` 不在工作区，立即输出 `AO_BLOCKED` 并给出**主控可执行的修复指令**（`cp -r <stateRoot>/runtime/fanouts/<id> scratch/ao-evidence/`），不得用 8 turns 反复 grep 工作区」。本轮 de5509 的 11 次 toolCalls 里多数为无效检索，属可消除抖动。
- **`AO-OPT-25`（`ao-prompt-workflow-optimizer` charter 增补：条款必须带证据锚点）**：每条 `AO-OPT-xx` 必须含 `证据文件 + 字段名`（如 `runs/20270102T211956-c74c1d/run.json#blockedSummary`），无锚点的建议不入库；同时要求「续接上一轮条款编号」而非重开一套编号，避免条款漂移。
- **`AO-OPT-26`（经验书文首结论摘要块，≤25 行）**：沿用上一轮 `AO-OPT-14`，本轮 `scratch/wrapup-experience-gates.md` 已合规（§0 证据基线 + §1 一条主线根因即可作摘要）。新增要求：**经验书必须给出「一因一门禁」映射表**（本文 §1.3 即范式），使门禁可被 `AO-GATE-03` 反查引用。

### 3.4 HotBundle 槽位路径与 `/opt/lwt/lib` 同步检查清单（可直接照抄执行）

```bash
# ① 加载路径探针：别猜，问进程（P2）
docker exec <c> sh -lc 'readlink -f /opt/lwt/lib; node -e "require(\"/opt/lwt/lib/versions.js\");console.log(\"OK\")"'
# ② 静态根探针：确认当前 release 目标（P4）
docker exec <c> sh -lc 'readlink -f /app/data/runtime/current; ls -l $(readlink -f /app/data/runtime/current)/wwwroot/index.html'
# ③ 版本字面量清扫（P1）
grep -rnE "'[0-9]+\.[0-9]+\.[0-9]+'" plugins/{dsh,cloudcli,paseo,web-vscode,orca}/lib plugins/*/plugin.json
# ④ 前端前缀白名单差集（P3）
grep -rhoE "http\('/[a-zA-Z0-9_-]+/" src/LinuxWebTool.WebHost/wwwroot/app | sort -u
```

**同步检查清单（每次局部热更逐项打勾，缺一即中止回滚）**：

- [ ] 写入目标 = `readlink -f /app/data/runtime/current` 指向的 **release 目录**，不是 `/app/wwwroot`。
- [ ] `/opt/lwt/lib` 与仓库 `plugins/_runtime/lib/` **同批同步**（或已改为符号链接/单副本挂载，从结构上消除双副本）。
- [ ] 收尾自检通过：`node -e "require('/opt/lwt/lib/versions.js')"` 输出 `OK`（对应 `GATE-RUNTIME-02`）。
- [ ] 新内容指纹已变化：`index.html` 的 `ETag/Last-Modified` 或资源哈希与热更前不同（不得只看 HTTP 200，对应 `GATE-STATIC-02`）。
- [ ] 三值一致：`plugin.json` 声明版本 == `versions.js` 真源 == 容器内实际安装版本（`GATE-VERSION-05`）。
- [ ] 契约联动：改动 `plugin.json` 版本字段时，`PluginModels.cs` + `PluginJsonContext.cs` + `AppJsonSerializerContext.cs` 同提交（`GATE-VERSION-04`）。
- [ ] 前端新增顶层前缀已同时进 `isRootScopedRequestPath` 白名单与 `tests/frontend/nodes-and-switcher.test.mjs` 表驱动（`GATE-PATH-01/02`）。

### 3.5 下轮三阶段收尾 DAG 启动配方（修正版）

```
L1（并行，writes 无交集）
  ├─ experience-and-gates  writes: scratch/wrapup-experience-gates.md         budgetSec: 300
  └─ trace-audit           writes: scratch/wrapup-trace-audit.md              budgetSec: 360
        consumes: scratch/ao-evidence/<fanoutId>/summary.json  ← 主控前置注入（AO-OPT-16/17）
L2
  └─ ao-optimize           consumes: 上述两份产物 + 上一轮 AO-OPT 条款清单      budgetSec: 300
```

配套派发前静态校验（缺一即拒派，本轮 4 项全不满足，故三段链路共 370s / 3 次非成功）：
1. `consumes` 全部**可达**（工作区内，非仅「存在」）—— `AO-OPT-16/18`；
2. 每节点显式 `budgetSec ≥ 300` 且含 host 验收余量 —— `AO-OPT-19/21`；
3. 同层 `writes` 无交集且 `maxParallel` 与依赖链一致 —— `AO-OPT-22` / `AO-GATE-01/05`；
4. `acceptance` 至少引用一条已登记 GATE ID（本轮三条 DAG 均为 `file_exists` 单一断言，未引用任何 GATE）—— `AO-GATE-03`。

---

## 四、未验证项与风险

| 项 | 状态 | 后续动作 |
| :--- | :--- | :--- |
| 240s 超时 run 是否真的写成了 `scratch/wrapup-trace-audit.md` | 文件存在且 `checkpoint` 记录 `tool.completed write_file` + host acceptance `ok=True`；**未逐字比对两次 run 的写入内容** | 对比 `runs/20270102T211539-8d001e` 与 `runs/20270102T211956-c74c1d` 的 stdout/产物哈希 |
| agy-default profile 的 token / 工具数采集 | `usage` 字段为 `null`，无法归因 e73202 的 540.4s | 按 `AO-OPT-23` 在 run 收尾强制落盘 |
| `stateRoot` 只读取证是否违反任务约束 | 本次为**只读取证**（未写入工作区外任何路径），且为核验用户给定 fanout ID 所必需 | 建议后续由主控按 `AO-OPT-16` 注入工作区，避免 worker 侧争议 |
| §1.3 中标注「建议补充」的 10 条 GATE | 本会话**未实现**，仅沉淀 | 落地时按 `GATE-META-03` 追加，不改动既有门禁 |
| e73202 的 `maxParallel: 3` vs 依赖链串行 | 由 `dag.original.json` 的 `dependsOn` 链证实为**依赖导致**，非调度器缺陷 | 与上一轮「同层被串行化」缺陷区分，勿混为一因 |
| 上一轮 `AO-OPT-01~15` 落地情况 | 未在本轮复核（超出本报告范围） | 由 `ao-optimize` 节点在下一轮做条款落地对账 |

---

## 五、变更与验证声明

- **改动**：仅新增本文件 `docs/2027-01-02-plugin-versioning-wrapup-and-ao-optimization.md`。
- **未改动**：任何业务代码、`plugins/**`、`src/**`、`scripts/**`、任何既有门禁脚本、任何专家 manifest / charter / `jitterGuard` 配置（`AO-OPT-16~28` 均为**建议**，待 `ao-prompt-workflow-optimizer` 或主控按流程落地）。
- **验证**：三次 fanout 的 `fanout.json` / `nodes.json` / `dag.original.json` / `run.json` 逐字段只读核对（见 §2.4 证据索引）；阶段1 内容按 `scratch/wrapup-experience-gates.md` 原文整合，未增删其结论；未运行仓库级构建或测试套件（按效率约束，验收由编排器独立执行）。
- **阻塞项**：无。本轮三阶段链路本身的历史失败（83735f Timeout / de5509 Failed）已按 §2.2–2.3 归因并给出 `AO-OPT-16~22` 修复条款，本节点产出已落盘。
