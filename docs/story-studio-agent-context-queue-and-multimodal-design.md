# AI 故事工坊「Agent 参数配置、上下文管理、多模态附件与排队发送」架构设计方案

> **文档状态**：系统架构设计方案（待实施）
> **适用范围**：`plugins/story-studio`（模型设置页 + 统一 AI 助手页 + LLM 客户端 + 持久化存储）
> **设计原则**：非破坏性压缩（绝不丢历史）、状态机驱动排队（防 ChangeSet 竞态）、按需引用附件（防 JSON 膨胀）、复用仓库已有基础设施与零重型外部依赖。

---

## 1. 需求拆解与现状盘点

| 需求域 | 当前现状（`plugins/story-studio`） | 目标能力 |
| :--- | :--- | :--- |
| **1. 模型与 Agent 配置** | `Settings` 仅有 `context_window`（默认 32768）、`max_output_tokens`、`summary_trigger_turns`；Agent 工具步数硬编码为 `6`，无压缩阈值/比例配置 | 扩展 `AgentConfig`：上下文限额、自动压缩触发阈值、压缩目标比例、保留最近轮数、最大工具步数、单次工具返回字数上限、附件上限、排队策略 |
| **2. 已使用上下文监控** | 无用量统计，`streamChunk` 未读取 `usage`，用户不知道距离上下文上限还有多远 | 顶部/输入栏实时显示 **已使用上下文进度条**（如 `14.2k / 128k · 11%`），按「系统与小说索引 / 历史对话 / 附件 / 预留输出」分段提示 |
| **3. 上下文压缩（Compact）** | 仅 RP 模式有简单 `summary_trigger_turns`，统一 AI 助手无手动/自动压缩 | 支持 **一键手动压缩**（`/compact` 或按钮）与 **阈值自动压缩**；采用非破坏性摘要锚点，保留完整聊天记录可回看 |
| **4. 上传图片与文件** | `llm.Message.Content` 仅为 `string`，前端无文件/图片上传入口 | 支持拖拽/粘贴/选择上传 **图片**（参考图/人设图/分镜图）与 **文本文件**（`.md`/`.txt`/`.json`/`.csv` 设定集与旧稿），独立落盘按 ID 引用 |
| **5. 排队发送（Queue）** | 发送期间按钮禁用，无法连续输入后续指令，也无法中途取消 | 生成期间允许继续输入并 **加入发送队列**，支持查看/编辑/取消/插队，并配套 **「停止生成」** 按钮 |

---

## 2. 深度审查：潜在冲突、欠缺与优化空间（核心风险矩阵）

在把「上下文压缩 + 附件上传 + 排队发送」叠加到「小说多实体 `ChangeSet` 审阅」体系时，存在 **5 个高发隐蔽冲突**，必须在架构层根治而非事后打补丁：

| 编号 | 冲突 / 欠缺场景 | 若不处理的后果 | 根治架构方案 |
| :---: | :--- | :--- | :--- |
| **C1** | **排队发送 vs HITL `ChangeSet` 审阅阻塞** | 第 1 条排队消息生成了待审阅的修改提案，若第 2 条自动继续执行，会基于“未落盘的旧稿”继续修改，导致 `revision` 409 冲突或语义错乱 | 队列引入 **`PausedForReview` 状态**：上一条产出未应用 `ChangeSet` 时自动暂停出队并提示作者确认/跳过；纯问答或只读分析则无缝自动串行 |
| **C2** | **自动压缩 vs 未应用 `ChangeSet` 与刚上传的附件** | 触发自动压缩时把含未应用提案的轮次或刚上传的设定文件摘要掉，导致审批失效或模型“失忆” | **钉选保护策略（Pinned Protection）**：永不压缩未应用 `ChangeSet` 所在轮次、当前会话活跃附件清单、以及最近 `keep_recent_turns` 轮原文 |
| **C3** | **多模态 Base64 图片 vs 会话 JSON 膨胀与纯文本模型报错** | 把 3MB 图片 Base64 直接存进 `state/assistant/*.json` 会让会话加载卡死；传给不支持 Vision 的模型直接 HTTP 400 | 附件独立存 `state/assistant/uploads/<id>`，会话仅存轻量元数据；前端 Canvas 自动缩放（最长边 ≤ 1280px）；不支持 Vision 时自动降级提示或仅传文件元信息 |
| **C4** | **排队发送缺少「停止生成」与「并发锁」** | 发错指令无法中止，或双标签页同时消费同一会话队列导致消息乱序 | 前端引入 `AbortController` + 后端 `ctx.Done()` 贯通 SSE 中断；前端队列绑定会话级锁，切会话不串台 |
| **C5** | **Token 估算失真（中英文 + 思维链 + 图片）** | 纯按字符数除以 4 估算中文误差高达 2~3 倍，导致过早或过晚触发压缩 | **双轨 Token 计量器**：优先采用上游 `stream_options: {"include_usage": true}` 返回的精确 `prompt_tokens`，缺失时用中英文混合启发式（中文 ≈ 1.5 char/token，英文 ≈ 4 char/token，图片按 512~1024 token/张） |

### 额外优化空间（高性价比增强）
1. **斜杠快捷指令**：输入框支持 `/compact`（立即压缩）、`/clear`（清空上下文保留历史）、`/budget`（查看各部分 Token 占比）。
2. **上下文透明诊断抽屉**：点击已使用上下文进度条，展开饼图/条目清单（如「系统提示 800」「小说索引 1.2k」「前情 3.5k」「对话历史 6.4k」「附件 2.1k」），方便作者精准卸载冗余挂载。
3. **文件自动转存为小说设定/章节**：上传 `.md`/`.txt` 后不仅可作为对话附件，还支持一键「导入为新章节」或「追加到设定素材」。

---

## 3. 业界主流方案对比与本地基础设施复用评估

### 3.1 业界主流方案对比

| 产品 / 方案 | 上下文管理与压缩 | 排队发送与中断 | 多模态与文件 | 本方案借鉴点 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code / Codex** | 顶部显示剩余上下文占比；`/compact` 手动压缩 + 约 80% 阈值自动压缩 | 支持输入排队（Queued），可随时 `Esc` 中断当前生成 | 图片 + 文件路径按需引用 | **非破坏性压缩锚点 + 进度条 + 排队遇审批自动暂停** |
| **Cursor Composer** | 分层 Context Pill，超限时优先裁剪旧工具输出 | 支持 Follow-up Queue（追加排队） | 拖拽图片/文件转上下文芯片 | **工具结果优先裁剪 + 附件芯片化展示** |
| **SillyTavern** | 高级滑块配置 Context Window / Reserve / Smart Context | 单轮阻塞，无队列 | 支持单图 Vision | **精细化滑块预设，但隐藏在「高级 Agent 配置」折叠区防界面臃肿** |

### 3.2 本地基础设施与第三方库复用评估
- **复用 `plugins/ui-assistant/internal/agent/budget.go` 范式**：借鉴其分桶预算裁剪（System / Workspace / History / ToolOutput）与硬熔断思想，无需引入外部 Go 依赖。
- **复用 `plugins/story-studio/internal/llm/client.go`**：仅扩展 `Message.Content` 为兼容 `string | []ContentPart` 的结构，并增加 `stream_options: {"include_usage": true}` 与 `usage` 解析，保持零第三方 SDK 依赖与原有 SSRF 防护。
- **复用浏览器原生 API**：前端图片压缩直接使用原生 `OffscreenCanvas` / `HTMLCanvasElement.toBlob('image/webp', 0.82)`，文件读取使用 `FileReader` / `FormData`，**零新增 npm 包**。
- **纯文本文件解析**：首期原生支持 `.txt` / `.md` / `.json` / `.csv`（UTF-8 直接读取，零依赖）；PDF/Word 等复杂二进制格式首期明确提示或后续按需对接宿主 `doc-parser` 能力，避免在 Go 插件中塞入重型 CGO 依赖。

---

## 4. 软件工程架构与设计模式

### 4.1 整体组件与适配器架构

```mermaid
flowchart LR
    subgraph UI["前端统一 AI 助手与模型设置"]
        SET["模型设置页\nAgentConfig 折叠面板"]
        METER["上下文用量条\n点击展开诊断"]
        UPLOAD["附件芯片栏\n图片Canvas压缩 / 文件上传"]
        QUEUE["排队发送管理器\nQueueController + Abort"]
    end

    subgraph Core["Go 插件核心引擎"]
        FSM["Queue & Turn FSM\n状态机"]
        EST["TokenEstimator\n精确Usage + 本地估算策略"]
        CMP["CompactionStrategy\n非破坏性摘要锚点"]
        ATT["AttachmentAdapter\nImageAdapter / TextFileAdapter"]
        LLM["llm.Client\nOpenAI Multimodal + Usage"]
    end

    subgraph Store["纯文件原子存储"]
        S_CFG["settings.json"]
        S_SESS["state/assistant/*.json"]
        S_UP["state/assistant/uploads/*"]
    end

    SET --> S_CFG
    UPLOAD --> ATT --> S_UP
    QUEUE --> FSM --> EST --> CMP --> LLM
    FSM --> S_SESS
    EST --> METER
```

### 4.2 排队发送与审阅协同状态机（`AssistantQueueFSM`）

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Streaming : 发送消息 / 出队下一条
    Streaming --> Streaming : 用户继续输入 -> Enqueue(进入队列)
    Streaming --> Aborted : 点击「停止生成」
    Aborted --> Idle : 保留已生成片段，队列暂停待用户确认
    Streaming --> PausedForReview : 响应含未应用 ChangeSet 且队列非空
    Streaming --> Idle : 响应无 ChangeSet 且队列为空
    Streaming --> Streaming : 响应无 ChangeSet 且队列非空 -> 自动出队
    PausedForReview --> Streaming : 作者点击「应用」或「跳过并继续队列」
    PausedForReview --> Idle : 作者清空队列
```

### 4.3 压缩与附件策略模式（`CompactionStrategy` & `AttachmentAdapter`）

1. **`CompactionStrategy` 接口**：
   - `SlidingSummaryStrategy`（默认）：当 `used_tokens / context_window >= compact_threshold`（默认 `0.78`）时触发；保留最近 `keep_recent_turns`（默认 `4`）轮 + 所有未应用 `ChangeSet` 轮次，将更早消息压缩为结构化摘要（保留：核心决策、已确认设定、待办伏笔），目标占用降至 `context_window * compact_target_ratio`（默认 `0.35`），并写入 `compact_anchor_msg_id`（原始消息不删除）。
   - `ToolResultPruneFirstStrategy`（前置降噪）：在触发 LLM 摘要前，先将 2 轮以前的冗长工具返回结果裁剪为单行存根（如 `[已读第1章 L1-L80]`），常常无需调用 LLM 即可释放 40%+ 上下文。
2. **`AttachmentAdapter` 接口**：
   - `ImageAttachmentAdapter`：校验 MIME（`image/png`, `image/jpeg`, `image/webp`）与体积上限，落盘 `uploads/<id>.webp`，组装 LLM 请求时转为 `{"type":"image_url","image_url":{"url":"data:image/webp;base64,..."}}`。
   - `TextFileAttachmentAdapter`：校验文本编码与字数，超长文件自动切分预览并支持 `read_attachment` 按行读取（与 `read_chapter` 同构，防一次性撑爆上下文）。

---

## 5. 数据模型与接口契约设计

### 5.1 扩展 `Settings`（向后兼容，缺省自动回填默认值）

```json
{
  "context_window": 128000,
  "max_output_tokens": 4096,
  "agent_compact_threshold": 0.78,
  "agent_compact_target_ratio": 0.35,
  "agent_keep_recent_turns": 4,
  "agent_max_tool_steps": 6,
  "agent_tool_budget_chars": 2400,
  "agent_max_upload_mb": 10,
  "agent_auto_compact": true,
  "agent_queue_pause_on_changeset": true
}
```

### 5.2 扩展 `AssistantSession` 与 `AssistantMessage`

```json
{
  "id": "asst_xxx",
  "compact_summary": "截至第6轮摘要：已确立星际灯塔设定，第1章已定稿...",
  "compact_anchor_id": "msg_006",
  "usage": {
    "prompt_tokens": 14200,
    "context_window": 128000,
    "ratio": 0.111,
    "source": "upstream",
    "breakdown": { "system": 900, "novel": 3200, "history": 8100, "attachments": 2000 }
  },
  "messages": [
    {
      "id": "msg_007",
      "role": "user",
      "content": "参考这张场景图重写第2章开头",
      "attachments": [
        { "id": "att_01", "kind": "image", "name": "lighthouse.webp", "mime": "image/webp", "bytes": 84210, "est_tokens": 768 }
      ]
    }
  ]
}
```

### 5.3 新增与增强 API 契约

| 方法与路径 | 说明 |
| :--- | :--- |
| `PUT /api/settings` | 兼容保存上述 `agent_*` 参数，服务端做合法范围钳位（如阈值 `0.50 ~ 0.95`，目标比例 `0.15 ~ 0.60` 且 `< 阈值`） |
| `GET /api/assistant/sessions/{id}/usage` | 返回当前会话精确/估算的 `usage` 与分桶占比 |
| `POST /api/assistant/sessions/{id}/compact` | 手动触发压缩（可选 `{ "instruction": "重点保留人物关系" }`），返回压缩前后 Token 对比与新 `compact_summary` |
| `POST /api/assistant/uploads` | `multipart/form-data` 上传图片或文本文件，返回 `AttachmentMeta`（独立落盘，删除会话时自动垃圾回收） |
| `GET /api/assistant/uploads/{attId}` | 读取已上传图片缩略图/原图用于前端气泡预览（路径严格防 `../` 越界） |
| `POST /api/assistant/sessions/{id}/messages` | 请求体新增 `attachment_ids: []string`；SSE 新增 `usage` 与 `compacted` 事件 |

---

## 6. 分阶段实施计划与验收门禁

### 实施路线（3 个增量阶段，每阶段独立可验收）

1. **Phase 1：Agent 高级配置 + 上下文用量条 + 手动/自动压缩**
   - 后端：`Settings` 扩展与钳位、`TokenEstimator`、`usage` 采集、`POST /compact` 与 `compact_anchor_id` 非破坏性摘要。
   - 前端：模型设置页新增「🤖 Agent 与上下文配置」折叠卡片；助手页顶部/输入栏新增 **上下文用量条 + 一键压缩按钮**。
2. **Phase 2：排队发送（Queue）与停止生成（Abort）**
   - 前端：`AssistantQueueFSM`、输入框生成中继续输入入队、队列芯片条（支持删除/编辑/立即继续）、**「⏹ 停止」**按钮与 `PausedForReview` 自动暂停逻辑。
3. **Phase 3：多模态图片与文件上传**
   - 后端：`POST /uploads`、`GET /uploads/{id}`、`llm.Message` 多模态 `ContentPart` 适配、文本文件分段读取、会话删除级联清理附件。
   - 前端：输入栏 `+ 附件` 按钮 + 拖拽/粘贴图片（Canvas 自动压缩）+ 气泡内缩略图/文件芯片展示。

### 自动化验收门禁（`AG-CFG-01 ~ AG-CFG-06`）

| 门禁编号 | 验收维度 | 通过标准 |
| :---: | :--- | :--- |
| `AG-CFG-01` | 参数钳位与持久化 | 设置非法阈值（如 `1.5` 或目标比例 `>=` 阈值）被服务端安全钳位/拒绝，合法值重启不丢 |
| `AG-CFG-02` | 上下文用量准确性 | 发送消息后返回 `usage.prompt_tokens > 0` 与 `breakdown`，前端进度条实时更新 |
| `AG-CFG-03` | 非破坏性压缩与钉选保护 | 触发 `/compact` 后 `prompt_tokens` 显著下降，原始消息列表条数不变，未应用 `ChangeSet` 不被压丢 |
| `AG-CFG-04` | 排队发送与遇审批暂停 | 生成期间入队 2 条消息；纯问答自动串行完成；遇 `ChangeSet` 自动进入 `PausedForReview` 不误发 |
| `AG-CFG-05` | 多模态与文件上传安全 | 图片经 Canvas 压缩上传并正确组装 `image_url`；路径遍历 `../` 返回 400；删会话同步清理附件文件 |
| `AG-CFG-06` | 390px 手机窄屏布局 | 新增用量条、压缩按钮、附件按钮与队列条在 390×844 视口零横向溢出、零 `pageerror` |
