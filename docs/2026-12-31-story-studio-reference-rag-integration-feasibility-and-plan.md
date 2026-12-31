# `story-studio` × `reference-rag` 跨插件联动可行性调研与架构方案

> **设计更新**　小说存储、当前章排除和 Phase 3 以[原生 Markdown 工作区与 RR 目录索引方案](2026-12-31-story-studio-folder-sync.md)为准。下文逐篇 POST 和导出接口仅记录早期调研，已取消。

> **文档状态**：可行性调研与架构设计定稿（待 Phase 0 真机契约核验后进入 MVP 实施）
> **日期**：2026-12-31
> **适用范围**：`plugins/story-studio`（AI 故事工坊，Go 常驻插件）与 `plugins/reference-rag`（ReferenceRAG 知识库检索，Node 24 + .NET 内嵌桥接常驻插件）
> **架构约束**：零宿主 C# 核心代码侵入；遵循 LWT Plugin Schema v3 `PluginBroker` 透明互调与 `subpath_proxy` 双轨分工；遵循未发布功能零兼容包袱原则（不引入历史字段多轨探测与冗余垫片）；严格区分**源码已证实事实（Observed）**与**待真机核实项（Unverified）**。

---

## 1. 执行摘要与可行性结论

### 1.1 总体可行性结论

**结论：高度可行（推荐立即立项，按「契约核验 → MVP 检索注入 → 助手工具化 → 反向入库闭环」三阶段推进）。**

| 评估维度 | 结论 | 核心依据（源码实证） |
| :--- | :--- | :--- |
| **业务价值契合度** | **极高** | 精准补齐 `story-studio` 在长篇小说“吃设定”、Lorebook 关键词硬匹配漏召回、外部 Obsidian 考据/文风范本无法引用、跨 50+ 章伏笔遗忘四大核心瓶颈。 |
| **平台通信可行性** | **已具备底座，零宿主侵入** | LWT 宿主已内置 `POST ${LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke`（`PluginBroker.cs`）与同源 `subpath_proxy`；仅需在 `plugins/reference-rag/plugin.json` 增加 `security.allowedCallers: ["story-studio"]`。 |
| **架构切入点清晰度** | **低侵入、高内聚** | `story-studio` 已具备 `DynamicTailPayload`（`internal/context/prefix_cache_opt.go:40-44`）保持 Prefix Cache 命中率，以及 MCP 兼容的 `ToolProvider`（`internal/service/tools.go:30-33`），无需重构主生成链路。 |
| **资源与稳定性边界** | **可控（需硬护栏）** | `story-studio` 内存上限 `128Mi`、`reference-rag` 内存上限 `512Mi`（`DOTNET_GCHeapHardLimit=384MiB`）；通过并发限流（≤2）、128KiB 响应截断、分级超时（2.5s/6s）与 3 次失败 30s 熔断可完全隔离抖动与 OOM 风险。 |
| **前置阻塞项（1 项）** | **需 Phase 0 真机探测** | `reference-rag/lib/bridge.js:284-291` 映射的 `/rag/search -> /api/search` 仅在仓库内通过 Mock 测试（Unverified）；需在 `pfd70`/`pfd71` 真机确认上游 ReferenceRAG WebHost 实际向量/混合检索路由并统一收口于 `bridge.js` 适配层。 |

### 1.2 核心创作体验收益

1. **终结长篇小说与长对话 RP 的“吃设定”与伏笔遗忘**：突破纯子串关键词匹配与 400 字 `RollingSummary` 的信息瓶颈，通过语义检索召回几十章前的伏笔、未提及精确名称的设定条目与隐含人物关系。
2. **打通外部 Obsidian 知识库与专业考据资料**：作者在撰写历史、科幻、悬疑、仙侠题材时，可直接挂载本地 Obsidian 笔记、考据文档、文风范本集，在总纲规划、正文生成与划词改写时自动按预算注入参考片段。
3. **构建“创作—沉淀—校验”的双向知识闭环**：已定稿章节、世界观设定与角色状态变更可结构化推送至 ReferenceRAG 独立作品知识库，配合 RR 的语义/BM25 检索与 0-Token 实体普查（`census`），实现跨章节一致性检查与伏笔溯源。
4. **赋予 AI 创作助手跨库研究与显式 `@引用` 能力**：将知识库检索注册为 `rag_search` 只读工具，让助手在审稿、拆章、设定核对时主动查证外部资料，同时支持作者通过 `@kb:` / `@note:` 显式指定参考来源。

### 1.3 推荐落地路线与投入产出比（ROI）

| 阶段 | 目标与交付范围 | 预估工作量 | 投入产出比（ROI） |
| :--- | :--- | :--- | :--- |
| **Phase 0（前置核验）** | 在 `pfd70`/`pfd71` 真机探测 RR 真实检索 API 契约，对齐 `reference-rag/lib/bridge.js` 适配器并补齐 `allowedCallers` | 0.5 人天 | **极高**（消除契约漂移返工） |
| **Phase 1（MVP：只读语义检索注入）** | Go 侧 `internal/rag` 客户端（含熔断/限流/预算）+ 设置页连通性探测 + 作品/会话知识库绑定 + RP/小说生成 Lorebook++ 动态尾注入 + 来源引用徽章 | 2.5 ~ 3 人天 | **最高**（覆盖 80% 高频创作痛点） |
| **Phase 2（增强：AI 助手工具化与显式引用）** | 注册 `rag_search` 至 `StoryToolProvider` 与 `/mcp` + 助手上下文芯片挂载知识库 + `@` 引用解析 + `usage` 分桶统计 | 1.5 ~ 2 人天 | **高**（显著提升长篇审稿与资料考据体验） |
| **Phase 3（闭环：故事资产反向入库与一致性辅助）** | 小说章节/世界书/角色卡手动及增量推送至 RR 专属作品库（幂等 `SourceKey` 防重）+ 基于 `census` 与检索的伏笔/设定一致性检查 | 2 ~ 2.5 人天 | **中高**（形成长期复利记忆库，按需启用） |

---

## 2. 现状分析与痛点诊断（附源码证据）

### 2.1 `story-studio` 现有上下文与记忆机制剖析（Observed）

通过逐行核查 `plugins/story-studio` 后端与前端源码，其现有上下文治理体系可归纳为四层，并存在明确的工程边界：

| 机制模块 | 源码位置 | 现有实现机制 | 核心局限与创作痛点 |
| :--- | :--- | :--- | :--- |
| **Lorebook 世界书匹配** | `internal/context/pipeline.go:32-69, 134-150, 319-325` | `MatchLorebook` 将 `recentText` 转小写后执行 `strings.Contains(lowerText, strings.ToLower(k))` 精确子串匹配；RP 仅扫描**最近 3 轮**（`len(turns)-3`），预算为 `budget/5`；小说正文仅扫描当前章标题/细纲/正文，固定预算 `2048` tokens。 | 1. **纯关键词硬匹配**：同义词、代称、隐喻、英文/中文别名或隐含背景完全无法触发（如设定键为“玄铁重剑”，正文写“那柄乌沉无锋的巨刃”即漏召回）。<br>2. **无跨章语义关联**：RP 仅看最近 3 轮，小说仅看单章，早期伏笔无法按语义自动浮现。 |
| **RP 滚动摘要与历史裁剪** | `internal/service/service.go:636-713`、`internal/context/pipeline.go:196-240` | 超过 `SummaryTrigger`（默认 12 轮）后后台异步压缩至 `RollingSummary`（**限制 ≤400 字**），同时推进 `SummaryUptoTurn`；活跃轮次采用 Append-Only 保留以保护 Prefix Cache，并将触发的世界书通过 `AppendDynamicTail`（`prefix_cache_opt.go:62-84`）拼在末尾 user 消息后。 | 1. **信息有损压缩**：长对话达 50~100 轮时，400 字摘要必然丢失大量道具、承诺、NPC 细节与分支伏笔。<br>2. **归档轮次不可检索**：`turns[:SummaryUptoTurn]` 一旦归档便从上下文彻底消失，无按需召回通道。 |
| **小说工坊全书上下文** | `internal/service/novel.go:391-432, 469-480`、`internal/context/pipeline.go:303-358` | 生成正文仅注入前序章节的 200 字 `Summary`；`converse`（问答/编辑）将整书序列化为 JSON，超过 **120,000 字节**即清空非当前章正文退化为仅摘要，仍超限则直接报错 `invalid: 上下文过长`。 | 1. **长篇容量硬天花板**：50 章以上长篇即使仅靠摘要与总纲也会逼近 120KB 与 `ContextWindow` 上限。<br>2. **无外部资料接入**：`NovelProject`（`model.go:296-315`）仅有纯文本 `Bible` 与 `StyleGuide`，无法挂载大部头参考书、历史考据、Obsidian 设定库或文风范本库。 |
| **AI 创作助手与工具集** | `internal/service/assistant.go:34-131, 189-302`、`internal/service/tools.go:195-376`、`internal/store/assistant.go:64-72` | `BuildAssistantContext` 挂载当前小说/章节/角色/世界/RP 片段；提供 4 个只读工具：`workspace_manifest`、`read_chapter`（带 `ChapterSpillStore` 分片）、`grep_novel`（正则/字面匹配）、`style_metrics`；支持非破坏性 `CompactAnchorID` 压缩。 | 1. **`grep_novel` 仅为正则字面检索**：无法回答“前面哪一章提到过主角对雨天的心理阴影”这类语义问题。<br>2. **上下文芯片封闭**：`AssistantContextRef` 仅支持站内实体，无法挂载外部知识库（KB）。 |

### 2.2 `reference-rag` 现有能力与边界核查（Observed & Unverified）

1. **Scheme A 双层架构与防抖状态机（Observed）**：
   - `plugins/reference-rag/lib/bridge.js:183-320` 提供纯内存 `<5ms` 的 `GET /health` 探针，彻底避免索引高负载引发宿主 flapping。
   - `plugins/reference-rag/lib/fsm.js:18-90` 实现 11 态生命周期状态机（`STOPPED` → `PROBING` → `STARTING_GRACE` → `HEALTHY` ↔ `DEGRADED` → `RECOVERING` → `COOLING_DOWN` → `FAILED`），并内置连续失败阈值（默认 3 次）与全抖动指数退避。
   - `plugins/reference-rag/lib/adapters/embedded-remote.js:51-72` 对内嵌 .NET 进程施加硬护栏：`DOTNET_GCHeapHardLimit`（默认 `384MiB`）、`REFERENCERAG_INDEXER_CONCURRENCY=2`、`REFERENCERAG_INDEXER_DEBOUNCE_MS=1500`、`REFERENCERAG_INDEXER_RPM_LIMIT=60`、`REFERENCERAG_ENABLE_BM25_FALLBACK=true`。
2. **多知识库、文档写入与实体普查能力（Observed）**：
   - 经 `scripts/verify/reference-rag-e2e-live.mjs` 与 `plugins/resource-hub/ui/integrations.js:35-115` 真机验证的接口包括：
     - `GET /api/knowledge-bases`：多知识库列表（区分常规知识库与 `IsBookshelf` 书架）。
     - `POST /api/knowledge-bases/{kbId}/documents`：支持 `{ Title, Content, SourceKey }` 写入与增量索引（天然适合 `story-studio` 反向入库）。
     - `GET /api/BM25Index/search?query=...&topK=5`：BM25 关键词全文检索（远端 Embedding 故障时的保底引擎）。
     - `GET /api/knowledge-bases/{shelfId}/documents/{bookId}/census?topN=5&preset=character&granularity=chapter`：0-Token 角色与活跃章节普查（返回 `TopEntities`、`MentionCount`、`PeakRange`）。
3. **跨插件检索契约漂移与 `obsidian-vault` 卷缺陷（Observed / Unverified）**：
   - **契约漂移风险（Unverified）**：`plugins/reference-rag/lib/bridge.js:284-291` 将 `/rag/search` 映射到 `/api/search`、`/rag/chat` 映射到 `/api/ai/query`、`/rag/sources` 映射到 `/api/sources`，但仓库内仅在 `tests/bridge.test.mjs:38-98` 对 Mock Server 做过验证，尚未在真机确认上游 ReferenceRAG WebHost 是否实际暴露这三个路径及向量/混合检索入参。
   - **共享卷环境变量缺陷（Observed）**：宿主 `PluginStandardEnvBuilder.cs:130-140` 为 `obsidian-vault` 注入的是带连字符的 `LWT_VOLUME_OBSIDIAN-VAULT`，而 `reference-rag/lib/config.js:73` 读取 `LWT_VOLUME_OBSIDIAN_VAULT` 且 POSIX Bash 会忽略含 `-` 的变量名。**因此本方案明确不依赖共享卷路径自动发现，反向入库统一走 HTTP API（`POST /api/knowledge-bases/{kbId}/documents`）。**

---

## 3. 核心联动场景设计（如何优化故事创作体验）

本节围绕“不破坏沉浸感、不拖慢首字延迟（TTFT）、不污染 Prefix Cache、不引入无效噪音”四大体验原则，设计四个递进式联动场景。

### 3.1 场景 A：语义化 Lorebook++ 与长程记忆召回

- **适用入口**：RP 对话生成（`AssembleRoleplay`）、小说正文生成/续写（`AssembleNovelChapter`）。
- **痛点解决**：解决 Lorebook 关键词硬匹配漏触发、RP 超过 12 轮归档后细节遗忘、长篇小说跨数十章伏笔断层。
- **工作流设计**：
  1. **本地优先**：先执行现有 `MatchLorebook` 关键词硬匹配（耗时 `<1ms`，保证确定性设定 100% 命中）。
  2. **查询构造（Query Builder 策略）**：
     - **RP 模式**：提取「当前用户输入 + 上一轮角色回复末尾 150 字 + 当前场景/发言角色名」，去除系统标记（如 `[场景推进]`）构造检索 query（上限 300 字符），避免把整段长历史直接送去 Embedding 导致语义稀释。
     - **小说模式**：提取「当前章标题 + 本章细纲 `BeatSheet` + 续写模式下正文末尾 300 字」构造 query。
  3. **跨插件语义召回**：向 `reference-rag` 发起单次有界检索（`topK=4`，`scoreThreshold=0.55`，RP 超时预算 `<=2.5s`，小说超时预算 `<=4.0s`）。
  4. **去重与动态尾注入**：与本地已触发的 Lorebook 条目做标题/文本重叠去重后，写入 `DynamicTailPayload` 新增字段 `RetrievedMemories []RetrievedChunk`，经 `AppendDynamicTail` 注入到最后一条 `user` 消息尾部（`[相关记忆与参考资料]` 区块），**完全不改动 `system` 消息与历史对话前缀，保持 85%~92% LLM Prefix Cache 命中率**。

### 3.2 场景 B：外部参考资料库联动（Obsidian 笔记 / 考据 / 文风范本）

- **适用入口**：小说总纲生成（`outline`）、拆章规划（`split`）、正文生成/续写（`generate`/`continue`）、划词改写（`rewrite`）。
- **痛点解决**：作者无需反复复制粘贴大段历史考据、专业术语表、医学/法律设定或大师文风范本到 `StyleGuide`/`Bible` 中，避免挤占宝贵的常驻 System Prompt 预算。
- **分类绑定与按需注入策略**：
  - 允许在作品级（`NovelProject`）或会话级（`RPSession`）绑定 1~3 个 ReferenceRAG 知识库，并为每个绑定标注用途角色（`role`）：
    - `lore`（世界观/设定集/考据资料）：在 `outline`、`split`、`generate`、`continue` 时自动召回。
    - `style`（文风范本/修辞语料库）：重点在 `generate`、`continue`、`rewrite` 时召回（提示词前缀标注“仅参考叙事节奏、感官描写与句式风格，严禁照搬原文情节与人名”）。
    - `story_memory`（本作品反向入库的章节记忆库）：在 `continue`、`outline` 及一致性检查时召回，自动排除当前正在撰写的章节本身（防止自召回）。
- **划词改写增强（`rewrite`）**：在 `internal/service/novel.go:416-429` 中，当用户选中片段并输入改写指令（如“按唐代长安坊市考据润色这段集市描写”）时，以「改写指令 + 选中片段」作为 query 检索绑定的 `lore`/`style` 知识库（`topK=3`，总预算 `<=800` tokens），将命中片段注入 `AssembleNovelRewrite`。

### 3.3 场景 C：故事资产反向入库与增量索引（双向记忆闭环）

- **适用入口**：小说工作台顶部/设定页“同步至知识库”按钮（Phase 3 手动触发优先，可选开启“章节定稿后自动增量同步”）。
- **痛点解决**：使 `story-studio` 创作出的长篇正文、世界书、角色设定沉淀为可语义检索的结构化知识库，实现跨 100+ 章的伏笔追溯与设定一致性核对。
- **命名空间隔离与幂等增量策略**：
  - **独立知识库约定**：推荐按作品建立或绑定专属知识库（如 `StoryStudio - 《作品名》`），避免污染用户的通用 Obsidian 技术笔记库。
  - **确定性 `SourceKey` 幂等覆盖**：调用 `POST /api/knowledge-bases/{kbId}/documents` 时携带结构化 `SourceKey`，确保重复同步更新而非产生重复文档：
    - 章节正文：`story-studio:novel:{novelId}:chapter:{chapterId}`（内容前附标准化 YAML/Header：`作品 / 第N章 / 标题 / 摘要 / 修订号`）
    - 世界书条目：`story-studio:world:{worldId}:lore:{entryId}`
    - 角色卡：`story-studio:char:{charId}`
    - RP 归档片段：`story-studio:rp:{sessionId}:archive:{uptoTurn}`
  - **增量变更追踪（无冗余全量重推）**：在 `NovelProject` / `NovelChapter` 记录 `LastIndexedRevision`（或独立同步状态索引文件 `rag_sync_state.json`），仅推送 `Revision > LastIndexedRevision` 的脏实体；前端批量推送时采用**串行队列 + 300ms 间隔**，严防触发 RR 侧 `indexerRpmLimit=60` 限流或 512Mi 内存尖峰。
  - **一致性检查增强**：结合 RR 已验证的 0-Token 实体普查接口（`GET /api/knowledge-bases/{kbId}/documents/{docId}/census`）与语义检索，AI 助手可快速列出角色在全书各章的出场分布与关键状态描述，辅助排查“人设前后矛盾”“已死亡角色复活”等问题。

### 3.4 场景 D：AI 创作助手工具化调用与 `@引用`

- **适用入口**：统一 AI 创作助手（`internal/service/assistant.go`、`ui/assistant.js`）与内置 `/mcp` 端点。
- **双模式联动**：
  1. **Agent 自主工具调用（Pull 模式）**：在 `StoryToolProvider`（`internal/service/tools.go`）新增只读工具 `rag_search`：
     - `InputSchema`：`{ query (required), kb_ids (optional string[]), top_k (optional int, default 4, max 6), mode (optional "hybrid"|"bm25") }`。
     - 当 `reference-rag` 不可用或未配置绑定库时，`ListTools()` 动态隐藏 `rag_search`（或在调用时返回明确可恢复提示），不浪费 System Prompt Token。
     - 执行时受现有 `AgentMaxToolSteps`（默认 6）与 `AgentToolBudgetChars`（默认 2400 字符）统一约束，并在流式状态回调 `formatToolStatus` 中推送“正在检索知识库「xxx」…”，同时写入 `DefaultStoryTraces` 供 `/api/traces` 观测。
  2. **用户显式 `@引用` 与上下文芯片（Push 模式）**：
     - 扩展 `store.AssistantContextRef`（`internal/store/assistant.go:64-72`）新增 `KnowledgeBaseIDs []string`。
     - 在助手输入框支持轻量 `@kb:关键词` 语法（如 `@kb:宋代官制 请帮我核对第12章的称谓是否准确`），后端正则提取显式指令后优先执行一次定向 `rag_search` 并作为本轮引用切片附着到用户消息尾部，不污染历史轮次。
     - 扩展 `AssistantUsageBreakdown` 新增 `RAG int` 分桶，让作者在 Token 仪表盘中清晰看到知识库召回占比。

---

## 4. 架构与跨插件通信方案（吸收 LWT 插件专家审计结论）

### 4.1 总体架构与双轨通信分工

完全采纳上游 LWT 插件专家（`lwt-plugin-audit`）的评估结论：**严禁效仿 `local-tts` 硬编码 `127.0.0.1:18126` 直连**（因两插件均声明 `portConflictPolicy: "avoid"`，端口避让即断连且绕过 ACL）。采用**后端走宿主透明互调网关 + 前端管理走同源 `subpath_proxy`**的双轨分工，实现**零宿主 C# 代码修改**：

```mermaid
flowchart LR
    subgraph Browser["浏览器前端 (story-studio/ui)"]
        UI_Set["设置页 / 知识库绑定 / 同步面板"]
        UI_Chat["RP / 小说 / 助手工作台"]
    end

    subgraph Host["LWT Host (零侵入)"]
        Ingress["subpath_proxy Ingress (platform_session)"]
        Broker["PluginBroker: POST /api/Plugins/Invoke (ACL + PortManager)"]
    end

    subgraph SS["plugins/story-studio (Go, 128Mi)"]
        Srv["HTTP/SSE Server & Assistant"]
        Ctx["storyctx Pipeline & DynamicTail"]
        Tools["StoryToolProvider (rag_search)"]
        RagCli["internal/rag Client (CB + Semaphore + Cache)"]
    end

    subgraph RR["plugins/reference-rag (Node Bridge + .NET, 512Mi)"]
        Bridge["lib/bridge.js (FSM + X-API-Key 注入)"]
        WebHost["ReferenceRAG.WebHost (Vector + BM25 + Census)"]
    end

    UI_Set -->|"模式 B: 同源管理/大文档导入"| Ingress
    Ingress -->|"/plugins/reference-rag/*"| Bridge
    UI_Chat -->|"REST / SSE"| Srv
    Srv --> Ctx
    Srv --> Tools
    Ctx --> RagCli
    Tools --> RagCli
    RagCli -->|"模式 A: X-LWT-Internal-Secret"| Broker
    Broker -->|"动态端口 + X-LWT-Caller-Plugin"| Bridge
    Bridge -->|"Server-side X-API-Key"| WebHost
```

**双轨分工边界**：
- **模式 A（Go 后端 → `POST ${LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke`）**：负责所有**只读、低延迟、小体积**的在线检索链路（健康探活、知识库列表查询、RP/小说自动召回、助手 `rag_search` 工具调用）。响应体严格控制在 `<32 KiB`（远低于 `PluginBroker` `256 KiB` 上限）。
- **模式 B（前端浏览器 → 同源 `/plugins/reference-rag/...`）**：复用 `plugins/resource-hub/ui/integrations.js` 成熟范式，负责设置页快速探测与**大体积故事资产反向入库**（`POST /plugins/reference-rag/api/knowledge-bases/{kbId}/documents`），天然规避 `PluginBroker` 256 KiB 载荷限制与 30s 超时边界。

### 4.2 插件发现、鉴权透传与零密钥泄露

1. **服务发现**：`story-studio` 启动时从宿主自动注入的环境变量 `LWT_HOST_INTERNAL_URL` 与 `LWT_INTERNAL_SECRET` 初始化 `internal/rag.Client`（参考已验证 Go 标杆 `plugins/remote-build/internal/notify/client.go:29-37, 88-127`）。若环境变量缺失（如本地单测或独立运行），客户端自动置为 `unconfigured` 静默禁用态。
2. **ACL 放行（唯一必需的配置变更）**：在 `plugins/reference-rag/plugin.json` 顶层新增：
   ```json
   "security": {
     "allowedCallers": ["story-studio"]
   }
   ```
   宿主 `PluginInteropAuth.cs` 通过 SHA-256 恒定时间验签校验调用方身份，阻止未授权插件访问知识库。
3. **零密钥泄露**：`story-studio` 永远不保存、不读取、不传递 ReferenceRAG 的 `X-API-Key` 或 Embedding Key；所有上游鉴权均由 `reference-rag/lib/bridge.js` 的 `createAuthStrategy(config.authStrategy)`（默认 `platform-to-apikey`）在服务端注入，并剥离 `x-lwt-internal-secret` 与 `cookie`。

### 4.3 统一接口契约与适配器收口（解决 Mock vs 真机漂移）

为避免 `story-studio` 耦合上游 ReferenceRAG WebHost 的内部路由变化，**所有协议适配统一收敛在 `plugins/reference-rag/lib/bridge.js`**，对 `story-studio` 暴露稳定、强类型的 `/rag/*` 契约：

#### (1) 健康探活：`GET /health`（经 `Invoke`）
- **响应（Observed，`<5ms` 纯内存）**：
  ```json
  { "ok": true, "service": "reference-rag", "version": "1.0.0", "state": "HEALTHY", "ready": true, "uptimeSeconds": 1240 }
  ```

#### (2) 知识库列表：`GET /rag/sources`（经 `Invoke`）
- **Bridge 适配要求（Phase 0 核验后对齐）**：统一代理上游 `GET /api/knowledge-bases`（过滤已禁用项，标注 `isBookshelf`），返回标准化结构：
  ```json
  {
    "ok": true,
    "sources": [
      { "id": "kb_obsidian_hist", "name": "历史考据笔记", "type": "knowledge_base", "docCount": 142, "enabled": true }
    ]
  }
  ```

#### (3) 语义/混合检索：`POST /rag/search`（经 `Invoke`）
- **请求 Schema**：
  ```json
  {
    "query": "玄铁重剑的锻造禁忌与前任持有者",
    "kbIds": ["kb_obsidian_hist", "kb_novel_001"],
    "topK": 5,
    "mode": "hybrid",
    "scoreThreshold": 0.50,
    "maxChunkChars": 600,
    "excludeSourceKeys": ["story-studio:novel:n1:chapter:ch12"]
  }
  ```
- **响应 Schema（稳定契约，体积严格 `<32 KiB`）**：
  ```json
  {
    "ok": true,
    "engine": "hybrid",
    "degraded": false,
    "tookMs": 185,
    "hits": [
      {
        "id": "chunk_8821",
        "kbId": "kb_obsidian_hist",
        "kbName": "历史考据笔记",
        "title": "兵器谱·重剑篇.md",
        "sourceKey": "obsidian:weapons/heavy-sword.md",
        "section": "三、寒铁淬火禁忌",
        "content": "……（已在 Bridge 侧按 maxChunkChars 截断）",
        "score": 0.842
      }
    ]
  }
  ```
- **Bridge 侧自动降级**：若 Phase 0 真机探查发现上游向量接口路径非 `/api/search`，在 `bridge.js` 中改写映射至真实路由；当 RR 处于 `DEGRADED` 状态或向量检索返回 5xx/超时且 `enableBm25Fallback=true` 时，自动回退至已真机验证的 `GET /api/BM25Index/search`，并标记 `"engine": "bm25", "degraded": true`。

### 4.4 Token 预算治理、去重重排与 Prefix Cache 协同

为防止 RAG 注入导致上下文膨胀、破坏 LLM Prefix Cache 或挤掉近期对话，制定以下硬性预算与排序策略：

| 创作场景 | 上下文总预算来源 | RAG 专属预算上限 | `topK` 与单片段上限 | 注入位置（Prefix Cache 保护） |
| :--- | :--- | :--- | :--- | :--- |
| **RP 对话** | `ContextWindow - MaxOutput - 1024` | `min(budget * 0.12, 1800)` tokens（与本地 Lorebook 共享 `budget/5` 上限，本地优先） | `topK ≤ 4`，单片段 `≤ 450` 字 | `DynamicTailPayload`（拼在最后一条 `user` 消息尾，**绝不改 `system` 与历史消息**） |
| **小说正文生成/续写** | `ContextWindow - MaxOutput - 2048` | `≤ 2000` tokens（`lore` 最多 1200，`style` 最多 800） | `topK ≤ 5`，单片段 `≤ 500` 字 | `AssembleNovelChapter` 的 `user` 消息参考区块（保留 `system` 稳定） |
| **小说总纲/拆章** | 同上 | `≤ 2400` tokens | `topK ≤ 6`，单片段 `≤ 500` 字 | `user` 消息参考区块 |
| **划词改写** | 单次短请求 | `≤ 800` tokens | `topK ≤ 3`，单片段 `≤ 350` 字 | `AssembleNovelRewrite` 的 `user` 消息 |
| **AI 助手 `rag_search`** | 受 `AgentToolBudgetChars`（默认 2400 字符）控制 | 复用工具输出预算 | `topK ≤ 5`，单片段 `≤ 500` 字 | 拼入本轮 `toolTrace`（`assistant.go:240-272`） |

**去重与轻量重排算法（Go 本地零依赖实现，耗时 `<2ms`）**：
1. **来源排除**：过滤 `excludeSourceKeys`（如当前正在编辑的章节）。
2. **与本地 Lorebook 去重**：计算候选片段与已命中 Lorebook 条目的归一化标题匹配及 4-gram Jaccard 相似度；相似度 `>= 0.65` 时直接丢弃，避免同一设定重复占用双倍 Token。
3. **跨库加权与 MMR 多样性截断**：按 `effectiveScore = rawScore * roleWeight`（`story_memory=1.05, lore=1.0, style=0.95`）降序排列，同一文档（`sourceKey`）最多保留 2 个片段，按 `storyctx.EstimateTokens` 贪心装入预算槽。

### 4.5 状态机、并发治理与熔断降级设计

结合两插件的 Cgroups v2 严苛内存配额（`story-studio: 128Mi`、`reference-rag: 512Mi`），在 `story-studio/internal/rag/client.go` 中实现**客户端韧性状态机**：

```mermaid
stateDiagram-v2
    [*] --> CLOSED: 启动初始化(读取宿主环境变量)
    CLOSED --> NEGATIVE_CACHED: 收到 404(未安装) 或 403(缺ACL)
    NEGATIVE_CACHED --> CLOSED: 60s TTL 到期 / 用户点击手动检测
    CLOSED --> OPEN: 连续 3 次超时或 5xx/503
    OPEN --> HALF_OPEN: 30s 冷却期满
    HALF_OPEN --> CLOSED: 单次探测/检索成功
    HALF_OPEN --> OPEN: 试探失败(重置 30s 冷却)
```

**五大防抖与零阻塞铁律**：
1. **严格分级超时与零重试**：`Invoke` 调用设 `MaxRetries = 0`；探活超时 `1.5s`，RP 自动召回超时 `2.5s`，小说生成/改写超时 `4.0s`，助手工具调用超时 `6.0s`。超时立即取消并跳过注入，**绝不阻塞 LLM SSE 流启动**。
2. **并发信号量限流（保护 RR 512Mi 内存）**：`internal/rag.Client` 内置容量为 `2` 的带缓冲 channel 信号量（`sem := make(chan struct{}, 2)`）与 `singleflight` 合并相同 query 请求；若信号量等待超过 `300ms` 直接放弃本次自动召回，防止多标签页并发把 RR 打进 OOM-Kill 或 GC 抖动。
3. **响应体硬截断与有界缓存（保护 story-studio 128Mi 内存）**：所有 HTTP 响应强制使用 `io.LimitReader(resp.Body, 128*1024)`；检索结果 LRU 缓存上限 **64 条、TTL 30s**，仅缓存截断后的短片段，严禁缓存全文。
4. **DEGRADED 态兼容**：RR 处于 `DEGRADED`（远端 Embedding 故障但 BM25 可用）时允许继续查询，不触发熔断，仅在 SSE 元事件中标记 `degraded: true`。
5. **严禁越权拉起**：当 RR 处于 `STOPPED` 时，`story-studio` 只做静默降级与 UI 状态提示，**严禁**私自调用 `/start` 拉起 RR（避免用户未预期时占用 384MiB+ 容器内存）。

---

## 5. 交互与 UI/UX 体验设计（最小侵入式工作台集成）

遵循 `story-studio` 现有纯原生 ESM + CSS Variables 风格（`ui/index.html` 顶部 5 个 Tab：`扮演 / 小说 / 助手 / 设定 / 设置`），**不新增顶层导航 Tab**，全部入口自然嵌入现有工作流：

### 5.1 设置页（`ui/app.js` -> `renderSettings`）：联动配置与连通性探测
在现有「⚙️ 设置」页中，参照 TTS 设置卡片的布局风格，新增「📚 知识库联动（ReferenceRAG）」卡片：
- **全局总开关**：`启用 ReferenceRAG 知识库联动`（默认关闭，用户显式开启或一键检测通过后启用）。
- **连通性探测条**：展示实时状态徽标（`● 已就绪 (HEALTHY)` / `◐ 降级为关键词检索 (DEGRADED)` / `○ 未启动 (STOPPED)` / `⚠ 未授权 (缺 allowedCallers)` / `✕ 未安装`），附「重新检测」按钮（点击清除 60s 负缓存并刷新知识库列表）与「打开 ReferenceRAG 控制台」快捷外链（`/plugins/reference-rag/`）。
- **高级参数折叠区**（默认折叠，提供安全默认值）：RP 自动召回开关、小说自动召回开关、单次召回上限 `topK`（默认 4）、相关性阈值（默认 `0.55`）、RP 召回超时预算（默认 `2500ms`）。

### 5.2 作品与会话级知识库绑定（最小侵入）
- **小说工作台（`ui/workbench.js`）**：在作品设置/设定抽屉中增加「关联知识库」多选芯片列表（复用 `GET /api/rag/sources`），每条绑定可一键切换用途标签（`考据/设定` / `文风范本` / `作品记忆`）。
- **RP 会话（`ui/app.js`）**：在会话右侧工具抽屉增加「外挂知识库」多选芯片与本会话临时开关（方便快节奏闲聊时一键关闭，零额外延迟）。
- **AI 助手（`ui/assistant.js`）**：在顶部现有 Context Chips Bar（`novelSel` / 角色 / 世界芯片旁）增加「📚 知识库」多选芯片，并在输入框占位符提示支持 `@kb:关键词` 显式检索。

### 5.3 生成时的检索来源可视化与引用徽章（透明可控）
- **SSE 轻量元事件**：在 RP（`handleSendRPMessage`）、小说预览（`previewNovel`）与助手（`handleAssistantMessage`）的 SSE 流中，在首个 `delta` 之前推送可选 `rag_meta` 事件：
  ```json
  { "status": "hit", "engine": "hybrid", "took_ms": 142, "hits": [{ "kb_name": "历史考据笔记", "title": "兵器谱.md", "score": 0.84, "snippet": "..." }] }
  ```
  （若超时或熔断，推送 `{ "status": "skipped", "reason": "timeout" }`，不弹错误窗打断创作）。
- **消息底部折叠引用徽章**：当某轮生成实际注入了知识库片段时，在回复气泡或正文预览栏底部渲染一行紧凑的 `<details class="rag-cite-badge">`（如 `📚 参考了 3 条知识库片段（142ms · 混合检索）`），展开后可查看命中标题、所属知识库、相关性分值与摘录预览，增强可信度与排障透明度。

### 5.4 交互防抖与边界体验
- **防抖**：设置页连通性探测按钮自带 1.5s 防重复点击锁；反向入库按钮采用进度条 + 可中断 `AbortController` 串行提交，页面刷新或切换作品时安全中止队列并保留已完成章节的同步水位。
- **降级无感化**：当全局开关开启但 RR 处于关闭状态时，顶部或卡片仅以灰态小圆点提示，**绝不在每次发消息时弹 Toast 报错**。

---

## 6. 分阶段实施计划（MVP → 增强 → 闭环）与验收门禁

### 6.1 分阶段实施路线与改动文件清单

#### Phase 0：真机契约核验与 ACL 打通（0.5 人天）
- **核心任务**：
  1. 在 `pfd70`/`pfd71` 真机探测 ReferenceRAG WebHost 实际开放的检索接口（核实 `POST /api/search`、`GET /api/sources`、`POST /api/ai/query` 是否存在，以及向量/混合检索入参出参结构）。
  2. 在 `plugins/reference-rag/plugin.json` 添加 `"security": { "allowedCallers": ["story-studio"] }`。
  3. 在 `plugins/reference-rag/lib/bridge.js` 对齐 `/rag/sources` 与 `/rag/search` 到上游真实路由，补充 `maxChunkChars` 截断与 `DEGRADED`/BM25 自动回退，并更新 `plugins/reference-rag/tests/bridge.test.mjs`。

#### Phase 1（MVP）：只读语义检索注入与工作台绑定（2.5 ~ 3 人天）
- **改动文件清单**：
  - `plugins/story-studio/internal/rag/client.go`（**新增**）：宿主 `Invoke` 客户端、128KiB 限流、并发信号量（≤2）、`singleflight`、64 条 30s LRU 缓存、状态机熔断器（3 次失败 30s 冷却 + 60s 负缓存）。
  - `plugins/story-studio/internal/rag/client_test.go`（**新增**）：熔断、降级、超时、403/404/503 负缓存、去重与预算截断单测。
  - `plugins/story-studio/internal/model/model.go`：`Settings` 新增 `RAGConfig` 嵌套结构体；`NovelProject` 与 `RPSession` 新增 `RAGBindings []RAGBinding`。
  - `plugins/story-studio/internal/context/prefix_cache_opt.go` & `pipeline.go`：`DynamicTailPayload` 新增 `RetrievedMemories`，`AssembleRoleplay` / `AssembleNovelChapter` / `AssembleNovelOutline` / `AssembleNovelRewrite` 接收可选检索切片并执行去重与预算装填。
  - `plugins/story-studio/internal/service/service.go` & `novel.go`：`Service` 挂载 `RAG *rag.Client`，在 RP 生成与小说 `Preview` 中调用查询构造与检索，并将 `RAGMeta` 通过回调透出。
  - `plugins/story-studio/internal/server/server.go` & `novel.go`：新增 `GET /api/rag/status`、`GET /api/rag/sources`、`POST /api/rag/search`（测试/预览用），SSE 增加 `rag_meta` 事件。
  - `plugins/story-studio/ui/app.js`、`ui/workbench.js`、`ui/styles.css`：设置页联动卡片、作品/RP 知识库绑定芯片、折叠引用徽章。

#### Phase 2（增强）：AI 助手工具化与 `@引用`（1.5 ~ 2 人天）
- **改动文件清单**：
  - `plugins/story-studio/internal/service/tools.go`：`StoryToolProvider` 注入 `RAG *rag.Client`，新增 `rag_search` 只读工具定义与执行分支（写入 `DefaultStoryTraces`）。
  - `plugins/story-studio/internal/store/assistant.go`：`AssistantContextRef` 新增 `KnowledgeBaseIDs`，`AssistantUsageBreakdown` 新增 `RAG`。
  - `plugins/story-studio/internal/service/assistant.go` & `assistant_context.go` & `assistant_stream.go`：动态注入 `rag_search` 工具说明、支持 `@kb:` 显式引用切片、更新 `formatToolStatus` 与 `EstimateSessionUsage`。
  - `plugins/story-studio/ui/assistant.js`：顶部上下文栏新增知识库芯片、Usage 仪表盘展示 RAG 分桶、输入框支持 `@kb:` 提示。
  - `plugins/story-studio/plugin.json`（可选）：补全 `interface.mcp` 声明，使内置 `/mcp` 正式接入平台动态 MCP 生态。

#### Phase 3：原生 Markdown 工作区与目录索引

按[原生 Markdown 工作区与 RR 目录索引方案](2026-12-31-story-studio-folder-sync.md)实施。保留跨章设定一致性检查，使用已完成索引且通过作品范围校验的内容。

### 6.2 风险识别与回滚策略

| 风险项 | 严重度 | 预防与治理措施 | 回滚策略 |
| :--- | :---: | :--- | :--- |
| **Phase 0 发现 RR 上游无 `/api/search` 路由** | 高 | Phase 0 先行真机探测；在 `reference-rag/lib/bridge.js` 统一适配真实路由，必要时 MVP 先以已验证的 `/api/BM25Index/search` 上线，待 RR 补齐混合检索后无缝切换。 | 仅调整 `bridge.js` 映射表，无需改动 `story-studio`。 |
| **并发检索导致 RR 512Mi OOM 或 GC 卡顿** | 中高 | `story-studio` 侧并发信号量 `≤2` + `singleflight` + `MaxRetries=0` + 3 次失败 30s 熔断；反向入库串行 300ms 间隔。 | 设置页一键关闭总开关即可瞬时切断所有流量。 |
| **RAG 噪音稀释人设或破坏 Prefix Cache** | 中 | 严格 `scoreThreshold >= 0.50`、与本地 Lorebook 去重、预算硬上限、全部注入 `DynamicTailPayload` 尾部不触碰 System Prompt 与历史消息。 | 单会话/单作品一键解绑知识库；单测门禁锁死 Prefix Cache 字节不变性。 |
| **插件热更异常** | 低 | 严格遵循 `AGENTS.md` 插件热更规范（`-HotUpdatePlugin story-studio` / `reference-rag`），零容器停机。 | 通过 `git checkout` 还原插件目录并重新执行插件热更（<8s 恢复）。 |

### 6.3 可机检的验收门禁清单

#### 1. 静态与单元测试门禁（本地必过）
- `reference-rag` 桥接单测：`node --test plugins/reference-rag/tests/bridge.test.mjs`（验证 `/rag/search`、`/rag/sources`、鉴权头剥离与 `X-API-Key` 注入、`DEGRADED` 回退 BM25、超过 `maxChunkChars` 截断）。
- `story-studio` Go 单测：`cd plugins/story-studio && go test ./internal/rag/... ./internal/context/... ./internal/service/... ./internal/server/...`，覆盖：
  - **Prefix Cache 不变性测试**（扩展 `assistant_prefix_cache_gate_test.go`）：验证注入 `RetrievedMemories` 后 `msgs[0]`（System）与历史消息字节哈希 100% 稳定。
  - **故障韧性矩阵测试**：模拟 `403`、`404`、`503`、超时 `>2.5s`、`>128KiB` 畸形响应、并发 10 路请求，断言零 panic、熔断触发与零阻塞回退本地 Lorebook。
- 前端与契约门禁：`node scripts/verify-ui-and-agent-contracts.mjs` 与 `node scripts/token-lint.cjs` 全部通过。

#### 2. 跨插件接口与集成验收（ProdForDev 节点）
- **插件热更**：分别执行 `story-studio` 与 `reference-rag` 插件热更（零容器重启）。
- **ACL 验证**：通过 `story-studio` 后端 `GET /api/rag/status` 验证 `Invoke` 通道返回 `200` 且 `ready: true`；验证未授权调用方仍被宿主 `403` 拦截。
- **降级演练**：在 `reference-rag` 控制台点击「停止」使 RR 进入 `STOPPED`，随后在 `story-studio` 发起 RP 对话与小说正文生成，断言 SSE 首字延迟无明显劣化且完整生成，日志记录 `rag_skipped`，无未捕获错误。

#### 3. 真机浏览器端到端验收（Playwright / Chrome DevTools MCP）
- 打开 `story-studio` 设置页 → 开启联动并点击「检测」→ 确认状态显示已就绪且加载出真实知识库列表，无 Console Error / `pageerror`。
- 为测试小说绑定 1 个含专属虚构考据词条的知识库 → 触发正文生成与助手 `rag_search` 问答 → 验证 SSE 返回 `rag_meta`、界面渲染折叠引用徽章且生成正文准确引用知识库中的考据细节。
- （Phase 3）验证分章原稿保存、Folder 增量对账、撤回清理和当前章排除。

---

## 7. 待核实项汇总（Unverified Items）

1. **ReferenceRAG WebHost 真机检索路由核实（Phase 0 阻塞项）**：需在运行中的 `pfd70`/`pfd71` 节点实测上游 ReferenceRAG 是否已实现 `POST /api/search`、`GET /api/sources`、`POST /api/ai/query` 及其向量/混合检索入参（`kbIds`/`topK`/`scoreThreshold`/`mode`）与返回字段；若与当前 `bridge.js:284-291` 映射存在差异，须在 Phase 0 优先修正 `bridge.js`。
2. **目录索引**。核实运行节点的只读目录、连接器对账令牌和检索结果中的相对路径。
