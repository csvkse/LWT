# AI 故事工坊「统一通用 AI 助手页面」架构与工程设计方案

> **文档状态**：架构与详细设计方案（待实施）
> **适用范围**：`plugins/story-studio`（全小说创作、角色卡与本书人物、世界观与世界书、RP 剧情联动）
> **触发背景**：手机真机实测暴露弹窗挤压、单章盲视（看不到第 1/2 章前情）、跨模块割裂、对话不持久化与前端缓存滞后五大痛点。

---

## 1. 真机截图问题诊断（现状根因分析）

结合 `pfd70` 手机端真机截图与源码分析，当前「作品对话」弹窗存在 5 类结构性缺陷：

| 编号 | 观察到的现象 | 深层根因 | 影响 |
| :--- | :--- | :--- | :--- |
| **P1** | 对话框被压缩在窄小 `<dialog>` 中，仅能显示 6~7 行文字，长回复需反复滚动 | 交互载体选型错误：将高频长对话塞进模态弹窗，而非独立顶级页面 | 移动端阅读与编辑体验极差，无法承载多轮创作讨论 |
| **P2** | 助手提示“当前范围仅见第 3 章，chapters 数组里没有第 1、2 章，看不到前情” | 上下文装配策略过窄：单章模式仅传当前章，未自动附带前置章节摘要与关联人设 | 写新章时助手变成“盲人”，被迫反问作者前情 |
| **P3** | 无法在一次对话中同时优化“小说大纲/章节 + 角色卡设定 + 世界观/世界书” | 能力按 Tab 物理割裂：小说对话只能改 `NovelProject`/`NovelChapter`，无权读取或提案修改 `CharacterCard`/`WorldBible` | 作者需在「小说工坊」「设定库」「角色扮演」间反复切换手动搬运 |
| **P4** | 必须手动二选一「只读提问 / 提出修改」，且对话仅存内存、刷新即丢 | 缺少统一的“意图自适应 + 多实体 ChangeSet 卡片”与持久化会话存储 | 操作心智负担重，长对话灵感随时丢失 |
| **P5** | 热更新后手机端仍显示旧版下拉顺序（「本章与作品设定」排第一） | 静态 UI 响应未强制 `Cache-Control: no-cache` 且 ESM 入口无版本戳 | 热更新后移动端浏览器长期命中旧 JS 缓存 |

---

## 2. 业界主流方案对比与本地基础设施复用评估

### 2.1 业界主流方案对比
| 业界方案 | 核心交互形态 | 优势 | 本项目借鉴与取舍 |
| :--- | :--- | :--- | :--- |
| **Novelcrafter Workshop Chat** | 独立侧栏/全屏对话 + `@引用` 任意章节/Codex 实体 | 上下文可控、支持长对话持久化 | 借鉴其 **独立页面 + 显式上下文芯片（Context Chips）**，并升级为默认自动附带前情摘要 |
| **Cursor Composer / Copilot Edits** | 单一输入框自动区分问答与修改，输出 **多文件 ChangeSet Diff 卡片**（可逐项勾选 Apply/Reject） | 无需用户区分“提问 vs 修改”，跨实体原子变更直观可控 | **核心借鉴**：将“多文件”映射为“多创作实体（小说章节 / 人物 / 共享角色卡 / 世界观）” |
| **SillyTavern Extensions** | 侧边脚本注入与宏替换 | 灵活但配置复杂、移动端不友好 | 不采用复杂宏语法，改用结构化上下文选择器 + 自然语言指令 |

### 2.2 本地基础设施与第三方库复用评估
- **零前端构建复用**：继续使用纯原生 ESM（Vanilla JS + CSS Variables），在 `ui/index.html` 顶部导航栏新增第 5 个顶级页签 **`✨ AI 助手`**，复用现有 `styles.css` 暗黑主题与 `novel.js` 的 `comparison()` Diff 渲染函数。
- **复用后端事务与安全底座**：
  - 复用 `internal/store/commit.go` 的 `CommitReviewed`、`History` 与 `undo` 撤销链；
  - 复用 `internal/store/cast.go` 的 `Usage` 引用影响检查（修改共享角色卡时自动标注影响几部小说/几个 RP 会话）；
  - 复用 `internal/service/novel.go` 的 `complete()`（含已加固的 16384 token 思维链预算与 `extractJSONPayload` 容错提取）和 `ai-gateway` 统一模型端点。
- **持久化存储零依赖**：复用 `state/assistant/<session_id>.json`（与 `rp/` 同构的原子写入），不引入 SQLite 或外部状态库。

### 2.3 参考与复用 `plugins/ui-assistant`（通用 AI 助手插件）设计清单
仓库内已存在成熟的 `plugins/ui-assistant`（同样为 Go 1.24 + 原生 ESM 架构），本方案直接对齐并复用其 5 项已验证的工程设计：
1. **HITL 写操作审阅模式**（参考 `plugins/ui-assistant/internal/hitl/hitl.go`）：所有跨实体修改均生成待审阅提案卡片，经作者显式勾选确认后才落盘，杜绝静默写坏数据。
2. **上下文与执行预算治理**（参考 `plugins/ui-assistant/internal/agent/budget.go`、`context.go`）：对自动注入的前情摘要与挂载实体按预算动态裁剪，防止超窗与死循环。
3. **持久化会话与长对话压缩**（参考 `plugins/ui-assistant/internal/history/`、`compact/`、`session/`）：多会话独立落盘、轮次消息隔离，超长对话自动滚动摘要。
4. **原生全屏响应式对话 UI**（参考 `plugins/ui-assistant/ui/`）：独立全屏对话流布局、移动端友好排布、变更卡片折叠展开与流式渲染。
5. **契约门禁范式**（参考 `scripts/verify-ui-and-agent-contracts.mjs` 的 `ASST-GATE-01~04`）：将助手预算、轮次隔离、移动端不压扁等约束直接沉淀为 `UAA-GATE-*` 静态门禁。

---

## 3. 设计模式与系统架构

采用 **状态机 + 适配器 + 策略 + 命令（ChangeSet）** 四模式协同架构：

### 3.1 系统分层架构图（Flowchart）

```mermaid
flowchart TD
    UI["统一 AI 助手页 (ui/assistant.js)<br/>独立顶级 Tab · 上下文芯片 · ChangeSet 勾选卡片"] --> API["REST + SSE 网关<br/>/api/assistant/sessions & /messages & /apply"]
    API --> FSM["助手会话状态机 (AssistantFSM)"]
    FSM --> CTX["ContextBudgetStrategy<br/>自动装配：目标章 + 前情摘要 + 关联人设 + 显式 @引用"]
    FSM --> GUARD["WriteGuardStrategy<br/>权限校验 · 共享影响提示 · 并发 Revision 锁"]
    CTX --> ADP["DomainToolAdapter 统一适配器层"]
    GUARD --> ADP
    ADP --> N["NovelAdapter<br/>总纲/章节/本书人物"]
    ADP --> C["CharacterAdapter<br/>共享角色卡/归档/克隆"]
    ADP --> W["WorldAdapter<br/>世界观/世界书条目"]
    ADP --> R["RPAdapter<br/>只读读取 RP 试演片段"]
```

### 3.2 助手会话状态机（State Diagram）

```mermaid
stateDiagram-v2
    [*] --> Idle : 新建/打开助手会话
    Idle --> GatheringContext : 用户发送消息
    GatheringContext --> Streaming : ContextBudgetStrategy 装配完成
    Streaming --> Idle : 纯问答回复（无变更提案）
    Streaming --> ReviewingChangeSet : 产出多实体 ChangeSet + 短时 Token
    ReviewingChangeSet --> Applying : 用户勾选部分/全部变更并点击「应用选中项」
    ReviewingChangeSet --> Idle : 用户放弃变更或继续追问修正
    Applying --> Idle : 锁内校验 Revision 并提交（写入撤销历史）
    Applying --> Conflict : 底层实体已被修改 (HTTP 409)
    Conflict --> GatheringContext : 一键重新基于最新快照生成提案
```

### 3.3 多实体联合调优时序图（Sequence Diagram）

```mermaid
sequenceDiagram
    actor U as 作者
    participant UI as AI 助手页
    participant S as AssistantService
    participant CTX as ContextBudgetStrategy
    participant LLM as ai-gateway
    participant ST as Store (各实体适配器)

    U->>UI: 输入「结合第1-2章前情写第3章细纲，并把顾欣怡性格补充为外冷内热」
    UI->>S: POST /api/assistant/sessions/{id}/messages (SSE)
    S->>CTX: 自动读取《都市丽人》第1-2章摘要 + 第3章 + 顾欣怡角色卡
    CTX-->>S: 压缩后的结构化上下文 + 各实体当前 Revision
    S->>LLM: 流式推理（思考 + 回复 + 结构化 ChangeSet JSON）
    LLM-->>UI: 实时流式展示回复正文
    S-->>UI: 推送 ChangeSet 卡片（2项变更：Ch3 细纲 + 角色卡顾欣怡，附影响提示）
    U->>UI: 勾选 2 项并点击「应用选中修改」
    UI->>S: POST /api/assistant/sessions/{id}/apply (token, selected_ids)
    S->>ST: 校验各实体 Revision -> 分别原子提交并记录撤销点
    ST-->>UI: 返回提交结果与逐项撤销入口
```

---

## 4. 核心策略与交互细节设计

### 4.1 `ContextBudgetStrategy`：彻底解决“看不到前情”
无论用户当前聚焦哪一章，上下文装配器按以下优先级自动注入（受 Token 预算动态裁剪）：
1. **L0 必选上下文**：当前作品元信息（标题、简介、总纲、文风）+ 本书人物有效投影 + 世界观核心规则。
2. **L1 自动前情链（根治 P2）**：若聚焦第 $N$ 章，**自动注入第 $1 \sim N-1$ 章的摘要**（无摘要时自动截取正文首尾各 150 字作为临时前情），确保助手永远知道前情。
3. **L2 显式挂载上下文（`@` 芯片）**：用户可在输入框上方一键勾选挂载“指定角色卡 / 指定世界观 / 指定 RP 会话片段 / 指定章节全文”。

### 4.2 多实体 `ChangeSet` 变更卡片与安全红线
每条变更提案（`ChangeItem`）包含：`id`、`target_kind`（`novel_project` / `novel_chapter` / `novel_person` / `character_card` / `world_bible`）、`target_id`、`field`、`before`、`after`、`impact_warning`（如修改共享角色卡时自动标出“影响 2 部小说、1 个 RP 会话”）。
- **零静默写入**：所有修改必须经作者勾选并点击「应用选中修改」；
- **默认隔离优先**：若作者说“把林舟改成退役船长”，优先提案修改本书 `override` 覆盖字段而非直接改写共享角色卡，除非作者明确指定“更新共享角色卡”。

### 4.3 移动端 UI 与缓存治理（根治 P1 & P5）
1. **独立顶级页签**：顶部导航栏与「角色扮演」「小说工坊」「设定库」「模型设置」并列新增 **`✨ AI 助手`**，参考 `plugins/ui-assistant/ui/` 采用全屏响应式对话流布局，彻底告别窄小 `<dialog>`（不涉及宿主悬浮窗改动）。
2. **强制禁止旧 JS 缓存**：后端静态文件服务对 `.js`/`.css`/`.html` 统一返回 `Cache-Control: no-cache, must-revalidate`，确保每次热更新后手机浏览器刷新即生效。

---

## 5. 一次性推进实施计划与门禁矩阵

### 5.1 一次性端到端交付清单
本方案一次性闭环交付以下 4 项，不再拆碎成多轮半成品：
1. **缓存根治 + 前情自动注入**：静态资源统一返回 `Cache-Control: no-cache, must-revalidate`；上下文装配器自动注入前 $N-1$ 章摘要（无摘要时取首尾片段）。
2. **统一助手后端（参考 `ui-assistant` 架构）**：落地 `internal/store/assistant.go`（持久化多会话）、`internal/service/assistant.go`（`ContextBudgetStrategy` + `DomainToolAdapter` + 多实体 `ChangeSet` 生成与逐项应用）及 `internal/server/assistant.go`（`/api/assistant/sessions`、`/messages`、`/apply`）。
3. **独立顶级「✨ AI 助手」前端页**：新增 `ui/assistant.js` 并在 `ui/index.html` / `ui/app.js` 接入顶级 Tab，支持多会话切换、上下文挂载芯片（小说/章节/角色卡/世界观）、流式回复与多实体可勾选 `ChangeSet` Diff 卡片。
4. **测试、门禁与真机验收**：补齐 Go 单元测试（`assistant_test.go`）、在 `scripts/verify-ui-and-agent-contracts.mjs` 新增 `UAA-GATE-*` 门禁、远端构建（`pfd71`）并热更新至 `pfd70` 完成真机浏览器全流程验收。

### 5.2 门禁与验收用例（`UAA-01 ~ UAA-06`）
| 编号 | 验收场景 | 预期结果 |
| :--- | :--- | :--- |
| `UAA-01` | 在第 3 章（空章）打开 AI 助手直接问“承接前两章写第 3 章细纲” | 助手准确引用第 1、2 章前情，不再反问“看不到第 1、2 章” |
| `UAA-02` | 单次对话同时要求“改第 1 章标题 + 补充角色卡性格” | 返回含 2 条可独立勾选的 `ChangeSet` 卡片，共享卡项带影响范围提示 |
| `UAA-03` | 仅勾选第 1 项并应用 | 仅目标章节更新，未勾选的角色卡保持原样 |
| `UAA-04` | 预览后外部修改角色卡，再点击应用 | 返回 HTTP 409 并发冲突，不产生部分脏写 |
| `UAA-05` | 刷新页面后重新打开「✨ AI 助手」 | 历史会话与消息完整保留 |
| `UAA-06` | 390×844 手机窄屏打开「✨ AI 助手」+ 核对静态资源响应头 | `Cache-Control: no-cache` 生效，无横向溢出、零 `pageerror` |
