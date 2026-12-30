# Agent Orchestration (AO) 链路追踪量化审计与专家/技能优化方案

> **审计对象**：本次 CHM 预览器 RCA、经验书沉淀与 AO 自审计共 **6 次真实运行 + 1 次 Fanout DAG**（时间窗口：`2026-12-30 18:21–19:17 CST`）
> **数据来源**：`~/.agent-skills-data/skills/agent-orchestration/runtime/runs/` 与 `fanouts/fanout-20261230T182140-a85dcf` 实测 `run.json` / `result.json` / `stdout.log`
> **状态**：纯只读审计与优化方案，未修改业务源码或 AO 技能源码。

---

## 1. 实测链路追踪量化总表

| 节点 / 专家 | Run ID | Profile | 终态 | 开始时间 (UTC) | 耗时 (s) | 轮次 / 工具数 | Input / CacheRead (命中率) | Output (Reasoning 占比) | 费用 ($) |
| :--- | :--- | :--- | :--- | :--- | ---: | :---: | :---: | :---: | ---: |
| `backend-chm-rca` (`backend/agy-specialist`) | `20261230T182140-9c1c20` | `agy-default` | `Succeeded` | `10:21:40` | 263.7 | `null` / `null` | 93.1K / `null` | 34.0K (`null`) | `null` |
| `frontend-chm-ux-rca` (`frontend/agy-specialist`) | `20261230T182604-367963` | `agy-default` | `Succeeded` | `10:26:04` | 161.2 | `null` / `null` | 129.3K / `null` | 18.7K (`null`) | `null` |
| `qa-chm-e2e-plan` (`qa/browser-e2e-specialist`) | `20261230T182845-3eaf01` | `agy-default` | **`Timeout`** | `10:28:45` | 302.1 | `null` / `null` | 97.0K / `null` | 30.2K (`null`) | `null` |
| `experience-and-gates` (`engineering/experience-and-gates-specialist`) | `20261230T190210-dee4a5` | `aitool-cli` | `Succeeded` | `11:02:10` | 230.8 | **52 / 87** | 258.5K / 2,156.7K (**89.3%**) | 30.3K (11.7K / 38.5%) | **$3.13** |
| `ao-trace-analyst` (`observability/ao-trace-analyst`) | `20261230T191017-22e645` | `aitool-cli` | **`AO_BLOCKED`** | `11:10:17` | 48.7 | 10 / 22 | 19.0K / 57.3K (75.1%) | 4.6K (2.0K / 43.5%) | $0.24 |
| `ao-workflow-optimizer` (`engineering/ao-prompt-workflow-optimizer`) | `20261230T191201-f51dd9` | `aitool-cli` | **`Timeout`** | `11:12:01` | 302.1 | **44 / 51** | 155.6K / 1,043.8K (87.0%) | 47.7K (**37.3K / 78.2%**) | **$2.49** |

---

## 2. 五大核心瓶颈与根因归因

### 根因 1：Fanout `maxParallel=3` 静默退化为 100% 串行（加速比 = `1.00x`）
- **实测证据**：`fanout-20261230T182140-a85dcf` 声明 `maxParallel: 3` 且 3 个节点同属 Layer 1（无 `dependsOn`），但 `startedAt` 严格首尾相接：`10:21:40` (+264s) → `10:26:04` (+161s) → `10:28:45` (+302s)，总墙钟 `wallMs = 727.7s ≈ sumMs = 726.9s`。
- **根因**：3 个节点均声明 `allowWrites: true` 且 `isolation: "none"`（共享工作区），AO 写锁机制按**工作区级互斥**将其串行化，未能识别 3 个节点的 `outputs`（`docs/pfd70-chm-backend-rca.md`、`docs/pfd70-chm-frontend-ux-rca.md`、`docs/pfd70-chm-qa-acceptance-plan.md`）**路径完全不相交**。

### 根因 2：无 `softTurnTarget` 收敛约束 + Reasoning Token 占比高达 78%，导致超时白烧费
- **实测证据**：
  - `ao-workflow-optimizer` 在 300s 内跑了 44 轮 / 51 次工具调用，`reasoning_tokens = 37,306` 占总输出 78.2%，直至超时仍未写入目标文档，净浪费 **$2.49**。
  - `experience-and-gates` 虽成功交付，但跑了 **52 轮 / 87 次工具调用**（单份 153 行文档消耗 `$3.13` / 2.44M tokens），`effectiveMode.softTurnTarget` 为 `null`，缺乏“中段收敛并开始落盘”的节奏提示。

### 根因 3：`observability/ao-trace-analyst` 存在“工作区沙箱悖论”
- **实测证据**：`20261230T191017-22e645` 实测返回 `AO_BLOCKED`：该专家的职责是审计 `~/.agent-skills-data/skills/agent-orchestration/runtime/`，但当派单 `workingDirectory` 为业务仓库时，`aitool-cli` 沙箱直接以 `workspace_path_escape_denied` 拦截所有跨目录读取；同时专家自身 `allowWrites: false` 导致任何要求落盘报告的 `outputs` 验收必失败。

### 根因 4：跨 Profile 遥测口径割裂（`agy-default` 缺失核心观测指标）
- **实测证据**：`agy-default` 产出的 3 份 `result.json` 中 `turns`、`toolCalls`、`cacheRead`、`reasoning`、`costUsd` 全部为 `null`，而 `aitool-cli` 完整上报。这导致 `audit --diagnose` 无法对多 Profile 混排的 DAG 做统一的成本归因与缓存命中率对比。

### 根因 5：DAG 契约与 CLI 易用性摩擦
- **实测证据**：`fanout --task dag.json` 默认进入 `compare` 模式（需显式 `--mode dag`）；DAG 节点主键为 `id` 而单任务主键为 `taskId`；`agentctl.py status` 不支持 `--full`（与文档习惯不一致）。

---

## 3. 按 ROI 排序的定向优化清单（P0 / P1 / P2）

| 优先级 | 优化项 | 归属层 | 具体改动方案 | 预期收益 |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | **不相交 `outputs` 并行放行** | AO 技能 (`fanout` 调度器) | 当同层写节点的 `outputs` 全部为显式文件路径且两两不相交（`conflictReport.clean === true`）时，允许在 `isolation=none` 下按 `maxParallel` 真正并发，不再触发工作区级粗粒度串行锁。 | 3 专家调研墙钟时间从 **12.1 分钟降至 ~5 分钟（加速 2.4x）** |
| **P0** | **为文档/分析类专家注入 `softTurnTarget` 与早落盘约束** | 专家 `charter` + `modes.default.json` | 为 `experience-and-gates-specialist`、`ao-prompt-workflow-optimizer`、`qa/browser-e2e-specialist` 设置 `softTurnTarget: 18`（超过 60% 时间预算强制进入写作落盘阶段），并在 `promptPolicy` 中限制单次推理深度（`effort: low/medium`）。 | 轮次从 44–52 轮压降至 **15–20 轮**，单次成本降低 **55%–65%**，消除 300s 写前超时 |
| **P0** | **修复 `ao-trace-analyst` 跨工作区取证路径** | 专家配置 + `agentctl.py` 扩展 Hook | 在 `before_execute` 阶段为 `observability/ao-trace-analyst` 自动将目标 `runId`/`fanoutId` 的只读 JSON 摘要（`run.json`/`result.json`）软链或镜像至工作区 `.ao/trace-audit-input/`，避免触发 `workspace_path_escape_denied`；同时明确其纯只读契约（报告由 stdout 回收或由宿主写入 `artifacts/`）。 | 彻底消除 `ao-trace-analyst` 首轮 `AO_BLOCKED` 零产出浪费 |
| **P1** | **统一 `agy-default` 与 `aitool-cli` 遥测字段** | AO 适配器 (`cli-adapters`) | 在 `agy-default` 适配器回执解析层补齐 `numTurns`、`toolCalls`、`cacheReadTokens` 与估算 `costUsd`（或显式标注 `telemetryUnsupported`），消除 `null` 盲区。 | 全 Profile 成本/缓存/轮次可统一审计与 A/B 对照 |
| **P2** | **CLI 与 Schema 零摩擦收敛** | `agentctl.py` | `fanout --task <file>` 检测到文件含 `nodes` 时自动推断 `--mode dag`；兼容提示 `taskId`→`id`；为 `status` 增加 `--full` 输出 `finalText` 摘要。 | 减少派单前 2–3 次契约试错轮次 |
