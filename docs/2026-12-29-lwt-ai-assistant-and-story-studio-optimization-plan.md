# LWT「通用 AI 助手」与「AI 故事工坊」根治级架构优化与 10 轮自动化验收方案

- **日期**：2026-12-29
- **状态**：待评审
- **目标仓库**：`/data/lwt/works/csharp/web/WebToolForLinux`
- **覆盖插件**：
  1. `plugins/ui-assistant`（通用 AI 助手，Go 原生常驻插件）
  2. `plugins/story-studio`（AI 故事工坊，Go 原生常驻插件）
- **参考基线**：MobileTool AI 助手 v3 → v11 实战演进（Prefix Cache 从 19% 提升至 **87%–93%**、有效计费成本降 **>80%**、Spill-to-Handle 降账面 Token **58%–71%**、10 轮压测 10/10 全通 + 压缩率 87.6%）

---

## 1. 现状深度调研与根因剖析

### 1.1 `plugins/ui-assistant`（通用 AI 助手）存在的问题与优化空间

| 维度 | 源码定位 | 根因问题 | 优化空间 |
|---|---|---|---|
| **Prefix Cache 击穿（头号成本黑洞）** | `internal/compact/compact.go:311` (`MicroCompact`) + `internal/agent/agent.go` | ① `MicroCompact` 在多步循环中原地折叠旧工具结果，直接篡改历史 `messages[i]`，导致从该位置起整段前缀 100% Cache Miss；② 页面上下文工具与 MCP 工具随页面动态增删/重排顶层 `tools` 数组，从第 0 个 Token 击穿缓存 | 废弃原地回改，改用 **Spill-to-Handle + Append-Only**；顶层 `tools` 固定 0 变化 + `invoke_discovered_tool` 元工具路由，Prefix Cache 可从 ~45% 提升至 **85%–93%** |
| **大列表工具输出膨胀** | `internal/agent/context.go` + `internal/mcpclient/` | LWT 后端 API / MCP 返回大列表（容器列表、日志、文件树）时，全量塞入上下文导致单轮 Token 暴涨，或硬截断丢失尾部数据 | 引入会话级内存暂存 `SpillStore`（>4 KiB 暂存前 8 条预览 + `refId`）+ 内置 0ms `tool_output_read(refId, offset, limit, query)` |
| **只读工具重复调用与串行排队** | `internal/agent/agent.go` + `internal/policy/` | 连续多轮查询重复请求相同的只读 LWT API / MCP 工具，且缺少按风险分级的读写并发调度 | 引入 `R0` 45s TTL 只读缓存（`R1+` 写操作自动失效对应域缓存）+ 读写分层并发（`R0` 并发=4，`R1+` 串行+HITL 审批） |
| **链路追踪与可观测性缺口** | `internal/audit/audit.go` + `internal/provider/provider.go` | 仅有操作审计日志，缺少贯穿单轮的 `TraceId/SpanId`（LLM 推理 / 工具 / 压缩父子 Span）、`cached_tokens` 命中率与自动瓶颈归因 | 接入标准 `TraceCollector` + 20 轮环形缓冲（`/api/traces`），前端默认折叠的时间线内展示 `LLM / Tool / R0缓存% / Prefix%` |

### 1.2 `plugins/story-studio`（AI 故事工坊）存在的问题与优化空间

| 维度 | 源码定位 | 根因问题 | 优化空间 |
|---|---|---|---|
| **动态 Lorebook/设定污染前缀（成本极高）** | `internal/context/` + `internal/service/novel.go` | RP 群聊与小说创作每轮按关键词触发不同 Lorebook 条目，若直接插在 `system` 或历史消息前部，每轮触发词变化都会使整段长对话缓存失效 | 严格拆分 **「静态设定前缀（世界观 + 主角色卡 + 写作规范，永不变）」+「动态尾注（本轮触发 Lorebook + 导演注释，附在最新 `user` 消息尾部）」**，长篇 RP/小说 Prefix Cache 稳定 **85%–92%** |
| **工坊助手缺少 Token 预算与自动压缩闭环** | `internal/service/assistant_stream.go` + `internal/store/assistant.go` | 小说正文有章节 `AutoSummary`，但工坊助手对话与 RP 长聊缺少实时 Token 占用显示、75% 阈值自动滚动摘要（保留人物关系/伏笔/设定变更）与手动压缩入口 | 接入统一的 `ContextBudgetPolicy`（纯 Append + 75% 阈值 Epoch 压缩 + 手动 `/api/assistant/compact`）与顶部固定宽度上下文胶囊 |
| **工具调用与流式渲染抖动** | `internal/service/tools.go` + `internal/service/assistant_stream.go` | 工具调用缺少显式状态机与大章节正文暂存句柄；流式过滤 JSON 与工具进度切换时，卡片高度与滚动条易抖动 | 引入显式 `RunStateMachine` + `SpillStore`（读长章节按段分页）；前端单节点 `<summary>` 锁死高度原地更新阶段文案 + `rAF` 节流 + 上翻阅读位置守卫 |
| **缺少双端自动化压测与压缩验收** | 仓库 `scripts/` / `tests/` | 缺少覆盖「10 轮真实工具调用 + 触发压缩 + 压缩后记忆回忆」的端到端自动化脚本 | 为 `ui-assistant` 与 `story-studio` 各自提供独立可复用的 Node/Go 自动化验收脚本，落盘 `report.json`（含通过率、耗时、Token、Prefix%、压缩率） |

---

## 2. 本地基础设施复用与业界主流方案对比

### 2.1 本地基础设施复用评估
- **零外部重型依赖（Go 标准库优先）**：两个插件均为纯 Go 原生常驻服务（无 CGO、单二进制交付），复用 Go 标准库 `encoding/json`、`sync`、`context`、`net/http` 即可实现 `SpillStore`、`ReadOnlyToolCache`、`TraceRingBuffer` 与 `RunStateMachine`，保持二进制增量 < 100 KB。
- **复用现有鉴权与代理链路**：自动化脚本复用 LWT 现有平台会话 Cookie / Token 与同源子路径（`/plugins/ui-assistant/...`、`/plugins/story-studio/...`），不绕过权限、不裸暴露上游密钥。
- **复用 `ai-gateway`**：两个插件均可通过 `ai-gateway` 统一接入 OpenAI / Anthropic / Gemini，在网关或 `provider` 层透传 `usage.prompt_tokens_details.cached_tokens` 即可零改造成本观测 Prefix Cache。

### 2.2 业界主流方案对比
| 能力域 | 业界标杆 | 适配 LWT 的选型结论 |
|---|---|---|
| **Prefix Cache 90%+** | Claude Code / Codex（静态 `tools` + Append-Only + Epoch 压缩） | ✅ **采用**：`ui-assistant` 用固定 `tools` + `invoke_discovered_tool`；`story-studio` 用静态设定前置 + 动态 Lorebook 尾注 |
| **大输出暂存** | MCP Resource Handle / Claude Code `output_file` | ✅ **采用内存环形 `SpillStore`**（容量 24、TTL 5min、>4 KiB 暂存）+ 0ms `tool_output_read` |
| **链路追踪** | OpenTelemetry GenAI Semantic Conventions | ✅ **采用轻量 Go `TraceCollector`**（W3C TraceId/SpanId + OTel 字段命名），不强绑重型 OTel Collector 侧车 |

---

## 3. 总体架构设计（状态机 + 适配器策略模式）

### 3.1 双插件共享内核架构图（Go 抽象模式一致）

```mermaid
flowchart TB
    subgraph SharedDesign["共享架构模式 (各自 internal/ 轻量落地，零跨插件耦合)"]
        FSM["RunStateMachine (Idle/Compacting/Planning/ToolRunning/AwaitingApproval/Finalizing/Completed)"]
        PIPE["ToolExecutionPipeline (校验 -> R0缓存 -> 读写并发锁 -> 执行 -> OutputAdapter -> SpillStore -> Trace)"]
        SPILL["SpillStore (>4KiB暂存前8条 + 0ms tool_output_read)"]
        CTX["EpochContextPolicy (Append-Only + 75%阈值滚动摘要压缩)"]
        TRACE["TraceCollector + RingBuffer(20) + BottleneckAnalyzer"]
    end

    subgraph UIA["plugins/ui-assistant"]
        U_TOOLS["固定静态 Core Tools + invoke_discovered_tool (MCP/API)"]
        U_UI["顶部上下文胶囊 + 单行稳定摘要 + 时间线 Tab"]
    end

    subgraph ST["plugins/story-studio"]
        S_CTX["静态前缀(世界观/角色卡) + 动态尾注(Lorebook/导演注释)"]
        S_UI["单节点流式进度 + rAF节流正文 + 上翻滚动守卫"]
    end

    UIA --> SharedDesign
    ST --> SharedDesign
```

### 3.2 统一运行态状态机（两插件共用转移图）

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Compacting: 上下文占用 >= 75% (或手动触发)
    Idle --> Planning: 占用 < 75%
    Compacting --> Planning: 摘要落盘/失败降级
    Planning --> ToolRunning: 返回 tool_calls (R0并发4 / R1+串行)
    Planning --> Finalizing: 达 MaxSteps 或无新工具早停
    Planning --> Completed: 输出最终正文
    ToolRunning --> AwaitingApproval: 命中高危策略 (ui-assistant HITL)
    ToolRunning --> Planning: 结果经 Adapter + SpillStore 追加回传
    AwaitingApproval --> ToolRunning: 批准
    AwaitingApproval --> Completed: 拒绝
    Finalizing --> Completed: 禁止工具做收尾总结
    Completed --> Idle: 单帧原子提交 + 写入 TraceRingBuffer
```

---

## 4. 防抖动与交叉影响防护矩阵

| 关注点 | 潜在风险 | 防护设计 |
|---|---|---|
| **前端 UI 抖动** | 实时工具阶段、流式文本、Token 胶囊、压缩提示导致页面跳动 | ① 顶部上下文胶囊用 `tabular-nums` + 固定 `min-width`；② 思考/压缩/工具阶段复用**同一个单行 `<summary>` 节点**原地换文案；③ 展开工具/时间线默认折叠且紧跟摘要正下方；④ 流式正文 `requestAnimationFrame` 节流，上翻阅读历史时锁死 `scrollTop` 不强拉回底部 |
| **`ui-assistant` HITL 与权限安全** | `invoke_discovered_tool` 绕过原有风险分级或人工确认 | 元工具路由解包后**强制走同一套 `policy.Evaluate` 与 `hitl.Manager` 审批门**，绝不降低安全等级；`readOnly` 场景仍严格拦截写操作 |
| **`story-studio` 设定一致性与 RP 沉浸感** | 压缩摘要丢失关键人物关系、伏笔或世界观设定 | 静态前缀（世界观 + 主角色卡）永不参与压缩；压缩 Prompt 强制保留「当前场景、人物关系、已发生关键事件与未决伏笔」；Lorebook 尾注不影响正文流式展示 |
| **向后兼容旧会话数据** | 旧版 `history` / `assistant` JSON 文件加载失败 | 所有新增字段（`compactedSummary`、`trace`、`contextUsage`、`spilled`）均为可选 `omitempty`，旧数据无痛兼容 |

---

## 5. 各自 10 轮功能调用 + 压缩自动化验收脚本设计

**结论：完全可行，且强烈建议作为两插件的常驻回归门禁。** 脚本统一放在 `scripts/verify/`（纯 Node 22 ESM，零重型依赖，支持 CLI/CI 运行并落盘 `artifacts/`）：

### 5.1 `scripts/verify/verify-ui-assistant-10rounds.mjs`
- **认证**：读取环境变量或 `env/` 登录 LWT 会话，创建全新临时测试会话（结束自动清理）。
- **10 轮功能调用矩阵（全只读/安全可控，覆盖多域与追问）**：
  - R01–R02：查询 LWT 宿主机/系统状态 + 连续追问细节（验证 R0 缓存与 Prefix Cache）；
  - R03–R04：查询已安装插件列表 + 筛选特定插件状态（验证大列表 `SpillStore` 与 `tool_output_read`）；
  - R05–R06：查询服务/容器列表 + 追问单条详情（验证跨轮 `tools` 静态稳定）；
  - R07：查询最近通知/告警或日志（验证 `SpillStore` 文本分片）；
  - R08：查询一个明确不存在的能力（验证静态边界早停，不空耗 Token）；
  - R09：调用已配置 MCP 只读工具（或 `tool_search` + `invoke_discovered_tool` 路由验证）；
  - R10：综合汇总前 9 轮状态（验证多轮上下文连贯性）。
- **第 11 步（压缩验收）**：记录压缩前 `contextUsage` → 调用 `/api/compact`（手动触发）→ 断言压缩后 Token 显著下降（≥ 50%）→ 发起回忆提问验证关键实体保留。
- **验收门禁**：10/10 通过、0 超时、后半段 Prefix Cache ≥ 75%、压缩率 ≥ 50%、回忆命中关键事实。

### 5.2 `scripts/verify/verify-story-studio-10rounds.mjs`
- **准备**：通过 API 创建独立临时测试项目（1 个测试世界观 + 2 张测试角色卡 + 2 条 Lorebook 词条 + 1 部测试小说，验收结束自动移入回收站/清理）。
- **10 轮功能调用矩阵（覆盖工坊助手工具 + RP + 小说创作）**：
  - R01–R02：查询当前世界观与角色设定 + 追问角色关系（验证静态设定前置 + R0 缓存）；
  - R03–R04：生成/修改小说总纲与第 1 章章纲（验证写操作工具 + 缓存失效）；
  - R05–R06：触发不同关键词的 Lorebook 场景对话（验证动态尾注不击穿静态前缀）；
  - R07–R08：读取长章节正文并执行局部划词改写（验证长文本 `SpillStore` 与流式防抖）；
  - R09：查询全书设定清单（验证大列表暂存句柄）；
  - R10：总结当前剧情进度与人物伏笔（验证长上下文连贯性）。
- **第 11 步（压缩验收）**：触发工坊助手/RP 上下文压缩 → 断言 Token 占用大幅下降 → 提问「主角姓名、核心冲突与第 1 章关键伏笔」验证记忆零丢失。

---

## 6. 软件工程分阶段实施路线

1. **阶段 1（`ui-assistant` 内核升级）**：落地 `RunStateMachine`、`SpillStore` + `tool_output_read`、固定静态 `tools` + `invoke_discovered_tool`、废弃 `MicroCompact` 原地回改、`TraceCollector` 环形缓冲与前端上下文胶囊/时间线；
2. **阶段 2（`story-studio` 内核升级）**：拆分静态设定前缀与动态 Lorebook 尾注、接入 `RunStateMachine` + `SpillStore` + 75% 自动/手动压缩与防抖动流式进度；
3. **阶段 3（双插件 10 轮 + 压缩自动化验收）**：落地 `verify-ui-assistant-10rounds.mjs` 与 `verify-story-studio-10rounds.mjs`，实跑验收并建立基线门禁。
