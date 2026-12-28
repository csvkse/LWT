# AI 故事工坊「工作区 + 通用文本工具 + 小说专用工具」架构设计方案

> **文档状态**：核心架构演进方案（待实施）
> **核心命题**：解决长篇小说创作中“全量塞 Prompt 烧 Token / 截断摘要导致盲视误判”的根本矛盾，引入 **Cursor / Claude Code 式工作区按需工具调用范式**。

---

## 1. 现状诊断：从长篇小说编写角度，当前工具还欠缺什么？

当前 `story-studio` 已具备基础生成（总纲/拆章/正文/续写/改写/摘要）、四态人物联动与统一 AI 助手，但在**中长篇（5 万~100 万字）真实写作场景**下，仍存在明显工具缺口：

| 写作阶段 | 已有能力 | 明显欠缺的工具 | 造成的真实痛点 |
| :--- | :--- | :--- | :--- |
| **检索与回看** | 仅靠预注入摘要或截断片段 | **全文正则/关键词检索 (`grep_novel`)**、**按章按行精准读取 (`read_chapter_range`)** | 像真机实测暴露的：全书视角只给残缺摘要，模型误判“第1章正文没存进来” |
| **精准局部精修** | 仅支持整字段覆写或前端手动选区改写 | **精准文本补丁 (`patch_chapter_text`)**、**跨章批量替换预览 (`batch_replace`)** | 改一句话却要模型重写整章 3000 字，既浪费 Token 又容易改坏其他段落 |
| **连贯性与伏笔** | 人工记忆 + 简单摘要 | **伏笔/线索台账 (`foreshadow_tracker`)**、**人物状态时间线 (`character_timeline`)**、**设定冲突巡检 (`continuity_check`)** | 写到第 50 章容易吃书（人物年龄、物品去向、已死配角复活） |
| **节奏与文风** | 通用文风文本 | **章节字数/对话占比/情绪曲线统计 (`analyze_pacing`)**、**去 AI 味/重复词检测 (`style_lint`)** | 缺乏量化指标辅助精修 |

---

## 2. 方案评估：工作区方式 + 通用文本工具 + 小说专用工具

**结论：高度可行，且是目前平衡“长篇准确性”与“Token 消耗”的最优解。**

### 2.1 业界主流方案对比
| 方案 | 代表产品 | 上下文机制 | Token 消耗 | 长篇（>10万字）表现 |
| :--- | :--- | :--- | :---: | :---: |
| **全量/滑动窗口注入** | 传统聊天框 / 早期 AI 写作 | 每次请求硬塞大纲+前文 | 极高（随篇幅线性爆炸） | 差（截断丢前情、注意力稀释） |
| **静态 RAG 向量检索** | 部分云端写作平台 | 语义分块 Top-K 召回 | 中 | 中（容易漏掉精确人名/道具/最新修改） |
| **工作区 + 工具按需调用（本方案）** | **Cursor / Claude Code 范式迁移至写作** | **常驻轻量目录索引 + 模型按需 `grep`/`read`/`patch`** | **极低（按需读取，省 70%~90%）** | **优（精准读取原文，绝不靠残缺摘要瞎猜）** |

### 2.2 本地基础设施复用评估
- **直接复用现有文件工作区**：`story-studio` 的小说数据本身就是纯文件系统（`state/novels/<id>/project.json` + `chapters/*.json`），天然就是“虚拟工作区”，无需额外引入向量数据库即可实现毫秒级 `grep` 与按行 `read`。
- **复用 `plugins/ui-assistant` 已验证架构**：直接借鉴 `plugins/ui-assistant/internal/agent/` 的 **Tool Calling 循环 + 执行预算（`budget.go` 防死循环）+ HITL 审阅确认（`hitl.go`）**，所有读工具自动执行，所有写工具统一生成可勾选 `ChangeSet` 卡片。

---

## 3. 核心架构与设计模式

### 3.1 统一 MCP 协议与双工作区适配器架构（根治可扩展性）

为确保后续零成本接入 **本地目录工作区（Local FS / Obsidian / Git）** 与 **外部 MCP 工具**，将内部工具层直接升级为 **标准 MCP / JSON-Schema 契约**，并引入 `WorkspaceBackend` 抽象：

```mermaid
flowchart TD
    M["统一 AI 助手 (ReAct 状态机)"] --> REG["Unified ToolRegistry<br/>(Budget 熔断 + PolicyGuard HITL 写保护)"]
    EXT_AGENT["外部 Agent (Claude/Codex/ui-assistant)"] -.->|标准 MCP| MCP_SRV["内置 MCP Server (/mcp)"]
    MCP_SRV --> REG

    REG --> P1["StoryToolProvider (内置工具)<br/>read / grep / patch / foreshadow / continuity"]
    REG --> P2["MCPClientProvider (外部 MCP 接入)<br/>复用 ui-assistant/internal/mcpclient 规范"]

    P1 --> WB["WorkspaceBackend 统一工作区适配器"]
    WB --> W1["StoreWorkspace (默认)<br/>state/novels/&lt;id&gt; JSON/JSONL"]
    WB --> W2["LocalDirWorkspace (扩展)<br/>本地 Markdown 目录 + Git/Obsidian 协同"]

    P2 --> M1["Obsidian / 知识库 MCP"]
    P2 --> M2["联网检索 / 资料考据 MCP"]
    P2 --> M3["本地文件系统 MCP (受白名单路径守卫)"]
```

- **`ToolProvider` 统一接口**：内置工具与外部 MCP 工具共享同一套 `ListTools() -> []ToolSchema` 与 `CallTool(ctx, name, args)` 契约，助手循环完全无感工具来源。
- **双向 MCP 互通**：`story-studio` 既能作为 **MCP Client** 挂载外部资料/搜索/文件系统 MCP，也能作为 **MCP Server** 把小说工作区工具暴露给外部编码/创作 Agent。
- **`WorkspaceBackend` 双后端**：`read_chapter`、`grep_novel`、`patch_text` 全部面向 `WorkspaceBackend` 编程。默认走 `StoreWorkspace`（零迁移成本）；后续启用 `LocalDirWorkspace` 后，可直接读写本地 Markdown 章节目录，与 Obsidian/Git 无缝联动。
- **统一写安全红线（`PolicyGuard`）**：所有工具强制声明 `read_only` 标志。只读工具在预算内自动执行；任何写工具（无论内置 `patch_text` 还是外部 MCP 写工具）**一律拦截转为 HITL `ChangeSet` 审阅卡片**，经作者勾选确认后才执行，并受路径白名单守卫防止越界访问。

### 3.2 ReAct 工具调用与写审阅状态机（State Diagram）

```mermaid
stateDiagram-v2
    [*] --> ManifestOnly : 加载轻量工作区索引 (~500 tokens)
    ManifestOnly --> ToolLoop : 用户提问或下达修改指令
    ToolLoop --> ExecReadTool : 模型调用只读工具 (grep / read / timeline)
    ExecReadTool --> ToolLoop : 返回精准原文片段（计入 Budget）
    ToolLoop --> BuildChangeSet : 模型调用写工具 (patch_text / update_meta)
    BuildChangeSet --> WaitingHITL : 生成多实体 Diff 卡片 + 短时 Token
    ToolLoop --> FinalAnswer : 纯问答直接结束
    WaitingHITL --> Committed : 作者勾选确认 -> 锁内校验 Revision 落盘
    WaitingHITL --> ManifestOnly : 作者放弃或继续追问
```

### 3.3 Token 消耗平衡策略（`TokenBudgetStrategy`）
1. **L0 常驻索引极简（~500 tokens）**：每次对话默认**只传**书名、总纲、人物名录与章节目录（章号/标题/字数/一句话摘要），绝不默认灌入数万字正文。
2. **L1 按需精准拉取**：模型需要核实细节时调用 `grep_novel` 定位行号，再用 `read_chapter(start_line, end_line)` 仅读取目标 30~80 行（单次返回硬限 ≤ 2,000 字）。
3. **L2 局部补丁替代整章重写**：修改正文优先调用 `patch_text(old_str, new_str)`，输出 Token 从 3,000 字骤降至 ~100 字，速度提升 10 倍且零误改其他段落。
4. **L3 预算硬熔断**：单轮最多执行 6 次只读工具调用、总上下文硬上限 24K tokens，超限自动收敛回答并提示作者缩小范围。

---

## 4. 软件工程实施路线与门禁矩阵

### 4.1 分阶段落地计划
| 阶段 | 核心交付 | 收益 |
| :--- | :--- | :--- |
| **Phase 1（立即可做）** | 通用文本只读工具（`read_chapter`、`grep_novel`）+ 轻量 `workspace_manifest` + 助手回复安全 Markdown 渲染 | 彻底根治“全书视角看不到正文”与裸露 `**` 符号 |
| **Phase 2** | 精准局部补丁工具（`patch_text` → 接入 `ChangeSet` Diff 卡片） | 精修速度提升 10 倍，Token 消耗降低 80% |
| **Phase 3** | 小说专用工具（`foreshadow_ledger` 伏笔台账、`continuity_check` 设定冲突巡检、`style_metrics` 节奏统计） | 支撑 10 万字以上长篇连贯性创作 |

### 4.2 核心验收门禁（`WS-TOOL-01 ~ WS-TOOL-05`）
| 编号 | 验收场景 | 预期结果 |
| :---: | :--- | :--- |
| `WS-TOOL-01` | 10 万字模拟小说，问“第 1 章主角拾到的物品是什么” | 首轮仅发 ~500 token 索引，模型自动调用 `grep_novel`/`read_chapter` 精准作答，不误判正文缺失 |
| `WS-TOOL-02` | 要求“仅把第 1 章第 2 段的雨夜改为雪夜” | 模型调用 `patch_text` 而非重写整章，非目标段落字节级保持不变 |
| `WS-TOOL-03` | 模型连续触发工具调用超过预算上限（6 次） | 预算熔断器早停并优雅返回已收集结论，不死循环 |
| `WS-TOOL-04` | 写工具（`patch_text` / `update_character`）被调用 | 必须进入 `ChangeSet` 待审阅状态，绝不绕过作者确认直接写盘 |
| `WS-TOOL-05` | 助手回复含 Markdown 加粗/列表/脚本标签 | 前端正确渲染加粗与列表，`<script>` 被安全转义零 XSS |
| `WS-TOOL-06` | 外部 MCP 写工具或本地工作区越界路径（`../`）调用 | 写工具强制进入 HITL 审阅，越界路径被 `PolicyGuard` 拒绝 |
