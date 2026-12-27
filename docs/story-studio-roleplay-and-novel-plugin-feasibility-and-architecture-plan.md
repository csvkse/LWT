# AI 角色扮演与小说生成插件（`story-studio`）可行性调研与架构方案

> **文档状态**：可行性调研与架构设计（只读调研，未修改业务源码、配置或运行环境）
> **调研日期**：2026-12-27
> **参考样本**：`plugins/ui-assistant`（AI 助手插件）、`plugins/daily-english`（每日英语插件）、`plugins/ai-gateway`、`plugins/local-tts`
> **适用范围**：LinuxWebTool (LWT) 插件平台（Manifest V3）

---

## 1. 结论先行与决策摘要

### 1.1 可行性结论
**高度可行（推荐立项）**。基于 LWT 现有插件底座（Manifest V3 + Go Resident 单二进制 + `subpath_proxy` + `ai-gateway` 回环端点），完全可以在**不改动主平台底座**的前提下，以低资源开销（内存 `64Mi ~ 128Mi`）落地一款集**“设定管理（角色卡/世界书）+ AI 角色扮演（RP）+ 结构化小说生成”**于一体的本地隐私优先文本生成插件（暂定 ID：`story-studio`）。

### 1.2 推荐方案
采用 **方案 A：新建独立 Go Resident 插件 `plugins/story-studio`**（静态编译单二进制 + `embed.go` 内嵌纯原生 ESM 前端 + 本地原子文件存储 + OpenAI 兼容 SSE 流式客户端）：
- **架构底座**复用 `daily-english` 的轻量级内容型插件骨架（Go 单二进制、`CGO_ENABLED=0`、`store` 原子写盘、原生 ESM 模块化前端）。
- **流式与长记忆能力**借鉴 `ui-assistant` 的 `unbuffered` SSE 通道、`compact` 零依赖本地 Token 估算与摘要压缩、以及 `ai-gateway` 回环接入机制。
- **数据标准**对齐业界事实标准 **SillyTavern Character Card V2**（角色卡）与 **Lorebook（世界书）**，保证生态兼容性与数据可迁移性。

### 1.3 成立条件
1. 宿主环境已部署并运行 `plugins/ai-gateway`（默认 `http://127.0.0.1:18096/v1`），或用户自行配置支持 OpenAI `chat/completions`（含 `stream: true`）的 HTTPS 上游端点。
2. LWT 插件网关持续支持 `ingress.routes[].transport.bufferPolicy: "unbuffered"`（已在 `ui-assistant` 验证可用），确保 SSE 流式输出不被代理层缓冲卡顿。
3. 文本生成内容、设定集与历史记录全部落盘于插件独立 `{stateDir}`，不引入外部数据库服务（如 PostgreSQL/Redis）。

### 1.4 影响后续细节决策的待确认问题（需用户拍板）
- **Q1（数据存储格式）**：Phase 1 是否优先采用类似 `daily-english` 的**纯 JSON + JSONL 原子文件**（零 CGO、最简实现、易备份），还是引入纯 Go SQLite（`modernc.org/sqlite`）以支持复杂全文检索？*（本方案默认推荐纯 JSON/JSONL，遵循 KISS/YAGNI）*
- **Q2（跨插件联动范围）**：是否在 Phase 1 就接入 `local-tts` 语音朗读与 `obsidian-vault` 导出，还是放到 Phase 3 作为可选增强？*（本方案默认放到 Phase 3）*
- **Q3（端口规划）**：`daily-english` 使用 `18121`，`local-tts` 使用 `18123`，`story-studio` 建议分配 `18125`（`portConflictPolicy: "avoid"`）。

---

## 2. 现状核查与需求边界

### 2.1 目标与非目标
- **目标（In Scope）**：
  1. **统一设定引擎（Story Bible）**：支持创建、编辑、导入/导出角色卡（Character Card）、世界观设定、Lorebook（关键词触发词条）及玩家身份（Persona），且**角色扮演与小说生成共用同一套设定库**。
  2. **角色扮演模式（Roleplay）**：支持单角色/多角色对话、SSE 实时流式输出、同轮重生成（Swipe 多候选切换）、编辑/删除历史消息、插入导演/作者注释（Author's Note / OOC）、长对话自动摘要压缩。
  3. **小说工坊模式（Novel Studio）**：支持作品管理、结构化引导（灵感 → 设定集 → 总纲 → 分章细纲 → 章节正文生成）、一键续写、局部选中段落扩写/润色/改写、章节结束自动提取剧情摘要。
  4. **本地隐私与安全**：数据全量落盘 `{stateDir}`；API Key 隔离存储（`0600`）且错误日志脱敏；SSRF 防护（仅放行本机 `ai-gateway` 回环或外部 HTTPS）。
- **非目标（Out of Scope）**：
  - 不做内置本地 LLM 推理引擎（如集成 llama.cpp）；模型推理由 `ai-gateway` 或外部 OpenAI 兼容服务承担。
  - 不做多用户协同实时编辑（CRDT）或公网社区角色卡广场。
  - 不做文生图（Stable Diffusion / ComfyUI）深度集成（角色头像仅支持本地静态上传/URL 预览）。

### 2.2 事实、推断与待验证项清单

| 类别 | 编号 | 内容 | 来源 / 文件位置 | 验证方法 |
| :--- | :--- | :--- | :--- | :--- |
| **事实** | F1 | `daily-english` 与 `ui-assistant` 均为 Manifest V3、Go 语言 `Resident` 单二进制插件，通过 `embed.go` 内嵌 `ui/`，使用 `subpath_proxy` + `platform_session` 鉴权。 | `plugins/daily-english/plugin.json`、`plugins/ui-assistant/plugin.json` | 已只读核实两份 `plugin.json` 与目录结构 |
| **事实** | F2 | `ui-assistant` 在 `ingress.routes` 中配置了 `transport.bufferPolicy: "unbuffered"` 以支持 SSE 流式输出，并默认指向 `http://127.0.0.1:18096/v1`（本机 `ai-gateway`）。 | `plugins/ui-assistant/plugin.json#L31-L55`、`#L183-L195` | 已只读核实 `plugin.json` |
| **事实** | F3 | `daily-english` 的 LLM 客户端强制 HTTPS-only、拒绝重定向、在 Dial 阶段阻断私网/回环，但显式白名单放行 `LocalGatewayBaseURL = "http://127.0.0.1:18096/v1"`，并对错误文本做 Key 脱敏。 | `plugins/daily-english/internal/llm/client.go#L1-L105` | 已只读核实 `client.go` |
| **事实** | F4 | `daily-english` 采用纯文件存储（`store.Store` + `sync.Mutex` + 临时文件 `fsync` + `rename` 原子替换），密钥独立存于 `secrets.json`。 | `plugins/daily-english/internal/store/store.go#L1-L55` | 已只读核实 `store.go` |
| **事实** | F5 | `ui-assistant` 已实现零依赖本地 Token 估算、轮次感知上下文裁剪与 LLM 摘要降级机制（`compact` 包）。 | `plugins/ui-assistant/internal/compact/compact.go#L1-L60` | 已只读核实 `compact.go` |
| **事实** | F6 | `daily-english` 已通过窄接口 `TTSClient` 与 `local-tts`（端口 `18123`）对接，支持可用性探测与按块拉取音频。 | `plugins/daily-english/internal/service/tts.go#L22-L35`、`plugins/local-tts/plugin.json` | 已只读核实 `tts.go` 与 `plugin.json` |
| **推断** | I1 | `story-studio` 复用上述 Go + 原生 ESM 架构后，常驻内存可稳定在 `64Mi ~ 128Mi`，且支持 `deploy-remote.ps1 -HotUpdatePlugin story-studio` 5~8 秒热更。 | 基于 `daily-english`（限额 `128Mi`）与 `AGENTS.md` 插件热更规范推断 | Phase 1 构建后实测 `docker stats` 与热更耗时 |
| **待验证** | V1 | 生产/开发环境下 `ai-gateway` 对长输出（如单章小说 3000~5000 字，耗时 60~120s）的 SSE 流式超时上限与断流行为。 | `plugins/ai-gateway` 实际配置 | 实测对 `127.0.0.1:18096/v1/chat/completions` 发起 `stream: true` 长文本请求，验证 120s 内是否被网关提前断开 |
| **待验证** | V2 | `subpath_proxy` 在 `bufferPolicy: "unbuffered"` 下，反向代理多层（如 Caddy/Nginx + LWT）是否需要额外响应头（`X-Accel-Buffering: no`、`Cache-Control: no-cache`）。 | `plugins/ui-assistant/internal/server/server.go` | 实现 SSE 接口时显式设置上述 Header，并通过浏览器 DevTools Network 面板验证首包到达时间（TTFB）与逐字流式渲染 |

---

## 3. 业界主流方案调研与候选架构对比

### 3.1 业界主流方案横向对比

| 领域 | 代表方案 | 核心优势 | 局限 / 适配成本 | 本插件借鉴点 |
| :--- | :--- | :--- | :--- | :--- |
| **角色扮演 (RP)** | **SillyTavern**（开源事实标准） | 生态最成熟；Character Card V2/V3 规范、Lorebook（关键词/正则触发）、Swipe 重生成、Author's Note、Preset 采样预设 | Node.js 重前端，UI 极度复杂（数百个设置项），与 LWT 鉴权/风格割裂，内存占用高 | 完整借鉴 **Card V2 字段**、**Lorebook 触发机制**、**Swipe 候选切换** 与 **Author's Note** |
| **角色扮演 (RP)** | **RisuAI** | 现代化 UI、轻量向量记忆、脚本触发器 | 重度绑定自身生态，二开维护成本高 | 借鉴简洁的会话布局与角色状态栏设计 |
| **小说生成** | **Sudowrite** | **Story Bible（故事圣经）**：脑洞 → 人物 → 大纲 → 章节节拍（Beats） → 正文；选中文本扩写/改写/描写增强 | 闭源 SaaS，按字数付费，隐私数据在云端 | 借鉴 **分层大纲驱动正文** 与 **局部选中改写/扩写** 交互 |
| **小说生成** | **NovelAI** | `Memory + Author's Note + Lorebook` 三层上下文注入，长篇续写文风极稳 | 闭源 SaaS，侧重自有微调模型 | 借鉴三层上下文注入与自动前情提要回写 |

### 3.2 项目内候选架构方案对比

| 维度 | 方案 A（推荐）：独立 Go Resident 插件 `story-studio` | 方案 B：在 `ui-assistant` 内扩展 RP/小说模式 | 方案 C：Docker 侧车封装 SillyTavern |
| :--- | :--- | :--- | :--- |
| **职责内聚度** | **高**：创作领域模型（角色卡/世界书/小说大纲）与系统运维 Agent 完全解耦 | **低**：`ui-assistant` 聚焦 LWT UI 操作、MCP 工具与 HITL 风险审批，混入创作功能会导致代码膨胀 | **中**：仅覆盖 RP，对结构化小说工坊支持弱 |
| **资源占用** | **极低**（Go 单二进制，内存 `~30-128Mi`，无外部运行时） | 低（共享进程，但增大 `ui-assistant` 故障爆炸半径） | **高**（Node.js 进程 + 独立依赖，内存 `300Mi+`） |
| **LWT 集成度** | **原生融合**：`platform_session` 鉴权、`ai-gateway` 零配置直连、5s 插件热更、UI 风格一致 | 原生融合 | 需处理鉴权桥接、子路径重写、上游升级兼容问题 |
| **开发与维护成本** | **可控**：直接复用 `daily-english` 与 `ui-assistant` 的成熟 Go 模式 | 初期略快，但后期回归测试与耦合维护成本高 | 初期包装快，但定制小说工作流与修复上游破坏性更新成本极高 |
| **综合结论** | **首选推荐** | 不推荐（违反高内聚低耦合） | 不推荐（无法满足小说生成核心诉求且维护重） |

---

## 4. 架构设计、领域建模与设计模式权衡

### 4.1 系统组件与数据流图

```mermaid
flowchart LR
    User["浏览器 (原生 ESM UI)"] -->|"HTTPS / platform_session"| Ingress["LWT Ingress (subpath_proxy, unbuffered)"]
    Ingress -->|"HTTP + SSE"| API["story-studio HTTP Server (Go)"]

    subgraph Core["story-studio 核心服务 (127.0.0.1:18125)"]
        API --> RP["Roleplay Service (RP 会话/Swipe)"]
        API --> Novel["Novel Service (大纲/章节/局部改写)"]
        API --> Bible["StoryBible Service (角色卡/世界书)"]
        RP --> Ctx["Context Pipeline (分层组装/Lorebook/摘要压缩)"]
        Novel --> Ctx
        Bible --> Ctx
        Ctx --> LLM["LLM Client Adapter (OpenAI SSE + SSRF Guard)"]
        RP --> Store["Atomic File Store ({stateDir})"]
        Novel --> Store
        Bible --> Store
    end

    LLM -->|"回环白名单 / HTTPS-only"| GW["ai-gateway (127.0.0.1:18096/v1) 或外部端点"]
    API -.->|"Phase 3 可选互操作"| TTS["local-tts (127.0.0.1:18123)"]
```

### 4.2 核心领域数据模型（ER 图）

```mermaid
erDiagram
    WORLD_BIBLE ||--o{ CHARACTER_CARD : contains
    WORLD_BIBLE ||--o{ LOREBOOK_ENTRY : contains
    CHARACTER_CARD ||--o{ RP_SESSION : stars_in
    RP_SESSION ||--o{ RP_TURN : has
    RP_TURN ||--o{ RP_CANDIDATE : swipe_variants
    WORLD_BIBLE ||--o{ NOVEL_PROJECT : grounds
    NOVEL_PROJECT ||--o{ NOVEL_CHAPTER : contains

    WORLD_BIBLE {
        string id PK
        string name
        string genre
        string global_rules
        datetime updated_at
    }
    CHARACTER_CARD {
        string id PK
        string world_id FK
        string name
        string description
        string personality
        string scenario
        string first_mes
        string mes_example
        string system_prompt
    }
    LOREBOOK_ENTRY {
        string id PK
        string world_id FK
        string[] keys
        string content
        int priority
        bool enabled
    }
    RP_SESSION {
        string id PK
        string character_id FK
        string persona_name
        string author_note
        string rolling_summary
        int summary_upto_turn
    }
    RP_TURN {
        string id PK
        string session_id FK
        string role
        int active_candidate_idx
        datetime created_at
    }
    RP_CANDIDATE {
        int idx
        string content
        string model
        int token_estimate
    }
    NOVEL_PROJECT {
        string id PK
        string world_id FK
        string title
        string premise
        string outline_md
        string style_guide
    }
    NOVEL_CHAPTER {
        string id PK
        string project_id FK
        int chapter_no
        string title
        string beat_sheet
        string content_md
        string summary
        string status
    }
```

### 4.3 流式生成与上下文组装时序图

```mermaid
sequenceDiagram
    participant UI as 前端 UI
    participant Srv as HTTP/SSE Server
    participant Ctx as Context Pipeline
    participant LLM as LLM Client (ai-gateway)
    participant Store as Atomic File Store

    UI->>Srv: POST /api/rp/sessions/{id}/messages (stream)
    Srv->>Store: 追加用户消息 Turn (原子落盘)
    Srv->>Ctx: Assemble(session, worldBible, recentTurns, budget)
    Note over Ctx: 1. 注入 System + 角色卡 + Persona<br/>2. 扫描最近 N 轮文本触发 Lorebook 词条<br/>3. 若超出 Token 预算 -> 注入 RollingSummary 并裁剪旧轮次<br/>4. 尾部追加 Author's Note
    Ctx-->>Srv: []Message (已控预算)
    Srv->>LLM: POST /chat/completions (stream: true)
    loop 逐片流式推送
        LLM-->>Srv: SSE delta chunk
        Srv-->>UI: event: delta {text}
    end
    LLM-->>Srv: finish_reason: stop
    Srv->>Store: 落盘 Assistant Candidate (支持 Swipe)
    Srv-->>UI: event: done {turnId, candidateIdx, usage}
    opt 达到摘要触发阈值
        Srv->>LLM: 异步/按需更新 RollingSummary
    end
```

### 4.4 设计模式评估（遵循 KISS / YAGNI）

| 变化点 | 推荐模式 | 相对最简 if/else 的收益与复杂度权衡 |
| :--- | :--- | :--- |
| **上下文组装管线**（RP 对话 vs 小说大纲 vs 小说正文 vs 局部改写） | **Strategy（策略模式）** + **轻量 Pipeline** | 收益：四种生成场景共用同一套 Token 预算裁剪与 Lorebook 匹配器，仅替换 Prompt 模板策略，避免重复代码；复杂度极低（仅 1 个 `PromptBuilder` 接口 + 4 个小函数）。 |
| **模型与外部服务对接**（`ai-gateway` / 自定义 HTTPS / Phase 3 `local-tts`） | **Adapter（适配器模式）** | 收益：隔离 SSRF 校验、重试、脱敏与协议解析，单元测试可直接注入 Fake Client（复用 `daily-english` 的 `TTSClient` 经验）。 |
| **Lorebook 触发与预算裁剪** | **Chain of Responsibility（轻量有序阶段）** | 收益：按优先级（System > 常驻人设 > Author's Note > 最近对话 > Lorebook > 滚动摘要）确定性扣减预算，杜绝 Token 溢出导致上游 400 报错。 |
| **不引入的模式** | 不引入复杂事件总线、ORM、DAG 工作流引擎或插件内子插件系统 | 遵循 YAGNI：单进程 Go 服务直接方法调用最清晰，避免过度抽象。 |

### 4.5 模型核对发现的潜在缺陷与修正
1. **缺陷 1（SSE 断连导致半截内容丢失）**：若用户在流式生成到一半时刷新页面或网络闪断，未落盘的生成文本会丢失。
   - **修正**：服务端在 `ctx.Done()` 时，若已累计非空文本，仍以 `status: "interrupted"` 落盘为一条 Candidate，用户刷新后可见并可点击“继续生成”或“重生成”。
2. **缺陷 2（Lorebook 关键词误触发/爆炸）**：若世界书词条过多，可能一次性命中 20 条挤占对话窗口。
   - **修正**：给 Lorebook 分配独立 Token 预算上限（如总预算的 `20%`），按 `priority` 降序截断注入，并仅扫描最近 3 轮对话/最近 1500 字正文。

---

## 5. 核心接口与数据契约

### 5.1 `plugin.json` 关键配置契约
- `id`: `"story-studio"`，`category`: `"AI"`，`profile`: `"Resident"`，`runtime`: `"native"`，`language`: `"go"`
- `network.port`: `18125`，`portConflictPolicy`: `"avoid"`
- `ingress.routes[0].transport`: `{"mode": "subpath_proxy", "bufferPolicy": "unbuffered"}`，`security.auth`: `"platform_session"`
- `resources.limits`: `{"cpu": "500m", "memory": "128Mi", "pids": 30}`
- `build.command`: `CGO_ENABLED=0 go build -ldflags "-s -w" -o story-studio ./cmd/story-studio`

### 5.2 核心 REST + SSE 接口契约

| 模块 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **健康与配置** | `GET /health`、`GET/PUT /api/settings`、`PUT /api/credential` | 健康检查、模型端点/默认采样参数配置、API Key 写入（仅写入不回显明文） |
| **设定库** | `GET/POST /api/worlds`、`GET/PUT/DELETE /api/worlds/{id}` | 世界观 CRUD |
| **角色卡** | `GET/POST /api/characters`、`POST /api/characters/import-v2`、`GET /api/characters/{id}/export-v2` | 角色卡 CRUD 与 SillyTavern Card V2 JSON 导入导出 |
| **世界书** | `GET/POST /api/worlds/{id}/lorebook`、`PUT/DELETE /api/lorebook/{entryId}` | Lorebook 词条管理 |
| **角色扮演** | `GET/POST /api/rp/sessions`、`GET /api/rp/sessions/{id}` | RP 会话列表与详情 |
| **RP 流式交互** | `POST /api/rp/sessions/{id}/messages`（SSE）、`POST /api/rp/sessions/{id}/turns/{turnId}/regenerate`（SSE）、`PATCH /api/rp/sessions/{id}/turns/{turnId}` | 发送消息流式回复、Swipe 重生成、编辑/切换候选回复、手动触发摘要压缩 |
| **小说工坊** | `GET/POST /api/novels`、`POST /api/novels/{id}/outline/generate`（SSE）、`GET/POST /api/novels/{id}/chapters` | 作品管理、总纲流式生成、章节管理 |
| **小说生成与改写** | `POST /api/novels/{id}/chapters/{chId}/generate`（SSE）、`POST /api/novels/{id}/chapters/{chId}/rewrite`（SSE） | 按章纲生成正文/一键续写、选中片段扩写/润色/改写 |

### 5.3 `{stateDir}` 目录布局（原子文件存储）
```text
{stateDir}/
├── settings.json           # 模型端点、默认采样 Preset、上下文预算配置
├── secrets.json            # 0600 权限，仅存自定义端点的 API Key（走 ai-gateway 时可为空）
├── worlds/{worldId}.json   # 世界观 + Lorebook 词条
├── characters/{charId}.json# 角色卡（兼容 Card V2）
├── rp/{sessionId}.json     # RP 会话元数据 + 滚动摘要
├── rp/{sessionId}.turns.jsonl # 逐行追加的 Turn/Candidate 记录（避免大文件全量重写）
└── novels/{novelId}/
    ├── project.json        # 作品元数据、总纲、文风指南
    └── chapters/{chId}.json# 单章细纲、正文、本章摘要
```

---

## 6. 边界/异常路径、性能与安全分析

### 6.1 正常、边界与异常路径判定表

| 场景 | 输入 / 触发条件 | 系统行为 |
| :--- | :--- | :--- |
| **正常流式生成** | 合法设定 + 有效模型端点 | 设置 `Content-Type: text/event-stream`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`，逐片推送 `delta`，结束落盘并推送 `done`。 |
| **上下文超限边界** | 对话超长或单章前文超 `ContextWindow * 0.75` | `Context Pipeline` 自动按优先级裁剪旧轮次并注入 `rolling_summary`；若仍超限则截断低优先级 Lorebook，确保不触发上游 400 Context Length Exceeded。 |
| **上游模型拒绝/限流/超时** | 上游返回 `429`/`5xx`、空响应或超时 | 推送 `event: error {code, message, retryable}`，不破坏已有历史；错误文本经 `redactKey` 脱敏后返回。 |
| **用户主动中断 / 断网** | 前端点“停止生成”或连接断开 | 取消上游 `context.Context`，若已有部分输出则标记 `interrupted` 落盘，防止内容丢失。 |
| **非法导入 / 畸形 JSON** | 导入超大（>2MB）或缺失必填字段的 Card V2 JSON | 服务端 `io.LimitReader` 限流并校验 Schema，返回 `400 Bad Request` 及明确字段错误。 |

### 6.2 安全与性能红线
1. **SSRF 防护**：完全复用 `daily-english/internal/llm/client.go` 的拨号级校验——仅放行 `http://127.0.0.1:18096/v1`（本机 `ai-gateway`）或外部标准 `https://` 域名，拒绝重定向、拒绝其他私网/链路本地地址。
2. **凭据与日志安全**：`secrets.json` 权限强制 `0600`；任何日志、HTTP 响应、SSE 错误事件严禁包含明文 API Key。
3. **并发与数据一致性**：所有文件写入通过 `temp file + fsync + rename` 原子替换；每个 Session / Novel 使用细粒度读写锁保护，避免多标签页并发写入损坏 JSON。
4. **前端安全**：Markdown 渲染（正文与对话）必须对 HTML 做严格转义（禁止 `v-html`/未消毒 `innerHTML` 注入 XSS），遵循 LWT 前端门禁规范。

---

## 7. 分期实施步骤

### Phase 1：MVP 核心闭环（设定引擎 + 角色扮演）
1. 搭建 `plugins/story-studio` Go 骨架、`plugin.json`、`embed.go` 及原子文件存储 `internal/store`。
2. 实现 `internal/llm`（OpenAI 兼容 SSE 流式客户端 + `ai-gateway` 回环白名单 + SSRF 防护 + 脱敏）。
3. 实现 `internal/context`（Prompt 分层组装、本地 Token 估算、Lorebook 关键词触发、基础滚动摘要）。
4. 实现设定库 API（世界观、角色卡、Lorebook）与 RP 会话 API（SSE 发送、Swipe 重生成、编辑/删除）。
5. 实现原生 ESM 前端界面（三栏布局：会话/设定导航、流式对话主区、角色卡/世界书/参数抽屉）。
6. 编写 Go 单元测试与 API 契约测试，通过 `deploy-remote.ps1 -HotUpdatePlugin story-studio` 部署至 Dev/ProdForDev 验收。

### Phase 2：小说工坊（大纲 → 章节 → 局部改写）
1. 扩展 `internal/domain/novel` 与存储层，支持作品、总纲、分章细纲与正文持久化。
2. 新增小说 Prompt 策略：总纲生成、章纲拆解、按章纲流式生成正文、一键续写、选中片段改写/扩写/润色。
3. 实现章节完成后的自动摘要提取（回写至前情提要，供下一章生成使用）。
4. 前端新增“小说工坊”视图（目录树 + Markdown 编辑器 + 选中划词改写浮层 + 右侧设定集参照面板）。

### Phase 3：生态兼容与跨插件增强
1. 支持 SillyTavern Character Card V2 JSON/PNG（tEXt chunk）导入导出。
2. 复用 `daily-english/internal/service/tts.go` 的窄接口模式，可选联动 `local-tts` 实现角色对话/小说章节朗读。
3. 支持多角色群聊（Group Chat）与小说一键导出为 Markdown / 同步至 `obsidian-vault`。

---

## 8. 可测验收标准

| 编号 | 验收项 | 输入 / 操作 | 预期结果 | 失败判据 |
| :--- | :--- | :--- | :--- | :--- |
| **AC-01** | 插件编译与热更 | 执行 `CGO_ENABLED=0 go build` 及 `HotUpdatePlugin` | 生成静态 ELF 二进制，容器内 `/health` 返回 `200 OK`，常驻内存 `< 128Mi` | 编译报错、进程崩溃、健康探针超时或内存超限 |
| **AC-02** | SSRF 与凭据安全 | 配置 `http://169.254.169.254/v1` 或私网 HTTP 端点；触发上游 401 错误 | 非白名单内网端点被 `400` 拒绝；错误日志与响应中不包含明文 API Key | 发出外网/内网探测请求，或响应/日志泄露 Key |
| **AC-03** | 设定与 Lorebook 触发 | 创建角色卡与关键词为 `星辰剑` 的 Lorebook 词条；对话中发送含 `星辰剑` 的消息 | 服务端组装的 Prompt 包含该词条内容；未提及该词时不注入 | 关键词未触发注入，或无关键词时误注入浪费 Token |
| **AC-04** | RP 流式与 Swipe | 发送 RP 消息并等待流式完成，随后点击“重生成” | 浏览器逐字流式渲染无卡顿；重生成后可在候选 1/2 间无损切换，刷新页面数据不丢失 | 响应被代理缓冲成整块返回、刷新后丢消息或候选覆盖 |
| **AC-05** | 小说生成与局部改写 | 创建作品 → 生成总纲 → 生成第 1 章正文 → 选中 1 段执行“扩写” | 各阶段均流式输出并原子落盘；局部改写仅替换选中范围，不破坏上下文 | 正文截断丢失、改写覆盖整章或 JSON 文件损坏 |
| **AC-06** | 前端质量门禁 | 在内置浏览器打开插件页面操作 RP 与小说视图 | 0 未捕获 `pageerror` / Console Error，无 XSS 执行风险，布局不溢出视口 | 出现控制台报错、白屏或 HTML 脚本被执行 |

---

## 9. 回退方式

由于 `story-studio` 为完全独立的 `Resident` 插件，不修改主平台代码与数据库，回退成本极低且对生产零影响：

1. **触发条件**：
   - 插件启动崩溃触发 flapping 保护、内存持续超过 `128Mi` 限额、或出现严重功能/安全缺陷（如 SSRF 绕过、数据损坏）。
2. **回退操作**：
   - **紧急止血**：在 LWT 插件中心停用 `story-studio`（或调用 `POST /api/Plugins/story-studio/Stop`），立即释放端口 `18125` 与进程资源。
   - **版本回退**：若为增量更新引入回归，通过 Git 检出上一稳定提交并执行 `HotUpdatePlugin story-studio` 原子替换二进制。
   - **彻底移除**：停用并卸载插件，删除 `plugins/story-studio` 目录（用户创作数据 `{stateDir}` 默认保留备份，确认无需保留后再清理）。
3. **恢复验证**：
   - 检查 `GET /health`（主平台）及 `ai-gateway`、`ui-assistant`、`daily-english` 运行状态均正常；
   - 确认端口 `18125` 已释放且无残留僵尸进程。
