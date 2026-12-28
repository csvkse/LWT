# 17. AI 故事工坊跨模式联动、隔离架构与全流程真机验收经验书

> **适用范围**：需要同时维护“共享资源库 + 多工作区独立演化 + 跨模式双向取材 + 全实体 CRUD 生命周期”的 AI 创作类插件（如 `story-studio` 的小说工坊、角色扮演、角色卡库、世界观/世界书与预设管理）。
> **核心原则**：默认隔离优先、读时投影与写时原子、零意外数据丢失（软删除 + 统一撤销链）、共性根因入静态门禁、真机验收数据零污染。

---

## 1. 分析与处理流程

在多模式 AI 创作插件中，最容易失控的不是生成质量，而是**状态串味**（A 作品改设定污染 B 作品与 RP 会话）、**时间线剧透**（角色提前知晓未来章节）和**高危删除绕过审阅链**（删章/删书不可撤销、被引用实体“删不掉也藏不住”）。标准工程处理流程分为四个阶段：

```mermaid
flowchart LR
    A["1. 边界与模式建模<br/>Local / Pinned / Linked / Override"] --> B["2. 统一状态机与原子存储<br/>Preview -> Token -> Apply + 双文件原子发布"]
    B --> C["3. 全实体生命周期与回收站<br/>Active / Archived / Trashed / Purged"]
    C --> D["4. 远端优先构建与真机验收<br/>pfd71 构建 -> pfd70 热更 -> 22 项真机验收 + 404 清理"]
```

> **能力边界说明**：本册同时覆盖 story-studio 的「工具与 Agent 运行时」（1.8~1.9：`WorkspaceBackend` + MCP、上下文压缩、多模态附件、排队发送）与「第一性原理 UI 收敛」（1.10：正文直达 / 低频收口 / 生命周期折叠 / 控件尺寸守恒）。两条线共享同一根因族（状态竞态、全局 CSS 污染、上下文盲视），因此统一在本册归档与门禁化。

### 1.1 人物与世界观四态模型（隔离与联动并存）
| 模式 | 存储语义 | 共享卡更新影响 | 删除保护 | 典型场景 |
| :--- | :--- | :--- | :--- | :--- |
| **独立创建 (`local`)** | 仅存本书 `cast[]`，无 `source_id` | 完全不影响 | 无 | 作品原创人物 |
| **固定快照 (`pinned`)** | 复制白名单字段 + `source_revision` | 不影响（可手动同步新版） | 无 | 复用 RP 角色进行小说创作（**推荐默认**） |
| **动态联动 (`linked`)** | 实时读取共享卡，进入 `refs` 并发校验 | 实时生效 | 拦截删除（HTTP 409） | 多部作品共享统一官方人设 |
| **继承覆盖 (`override`)** | `mode: "linked"` + `overrides{}` | 未覆盖字段实时继承，冲突字段触发三方比对 | 拦截删除（HTTP 409） | 同一角色在不同作品中年龄/职业分化 |

### 1.2 跨模式双向取材闭环
1. **小说 → RP 剧情试演**（`POST /api/rp/sessions/preview` → `apply`）：
   - 按指定章节截点（`upto_chapter_id`）过滤，**严格丢弃 `chapter_no > upto_no` 的未来章节**；
   - 仅投影公开设定（`name`/`description`/`personality`），生成固定快照 RP 会话（`pinned: true`）；
   - 记录 `source_novel_id` / `source_chapter_id` / `source_chapter_no`，章节重排或删除时 `GET /api/rp/sessions/{id}/cast` 自动标为 `needs_review: true`。
2. **RP → 小说改编**（`kind: "import_excerpt"`）：
   - 仅提取选中回合的 `ActiveContent()`（当前激活候选），**默认排除未选候选、`rolling_summary`、`author_note` 与 `creator_notes`**；
   - 通过 `idempotency_key` 记录在 `project.imported_keys` 实现幂等防重；提交仅写目标小说及其历史，绝不回写 RP 会话或共享卡。

### 1.3 全实体生命周期状态机（`Active -> Archived -> Trashed -> Purged`）
所有核心实体（小说、章节、角色卡、世界观、RP 会话、RP 候选、预设）统一遵守同一生命周期，**只有 `Trashed` 才允许 `Purged`**，被引用实体优先流转到 `Archived` 而非硬删：

```mermaid
stateDiagram-v2
    [*] --> Active : Create / Import / Clone
    Active --> Active : Update / Reorder / Clone
    Active --> Archived : Archive（被引用时推荐，HTTP 200）
    Archived --> Active : Unarchive
    Active --> Trashed : SoftDelete（移入 state/.trash）
    Archived --> Trashed : SoftDelete（无活动引用）
    Trashed --> Active : Restore（一键还原，冲突返 409）
    Trashed --> Purged : Purge（永久清空，不可撤销）
    Purged --> [*]
```

落地要点：
- **归档替代硬删**：`POST /api/characters/{id}/archive`（`archived: true/false`）与 `POST /api/characters/{id}/clone`（名称追加「（副本）」并重置 `revision`），让被多部小说动态跟随的角色卡既能从默认列表隐藏、又不破坏既有引用；归档/取消归档都会递增 `revision`。
- **引用保护优先于删除**：`usageLocked` 命中即返回 `409`，引导用户先归档或解除关联，绝不提供“静默强删”。

### 1.4 章节删除/重排统一走 `preview -> token -> apply -> undo` 历史链
- 新增 `kind: "delete_chapter"`（支持单章 `chapter` 或批量 `chapter_ids[]`，可选 `renumber: true` 自动顺延章号）与 `kind: "reorder_chapters"`（传入包含全部章节的有序 `chapter_ids[]`）。
- 两类提案均复用 `CommitReviewed` 的 `Proposal.Remove` / `Proposal.Chapters`，**零成本继承 `History` 与一键「撤销上次保存」（`kind: "undo"`）**，前端不再调用裸 `DELETE /api/novels/{id}/chapters/{chId}`。
- **衍生 RP 级联提醒**：`CascadePolicy`（`affectedRPSessions`）在预览阶段扫描 `SourceNovelID == novelID` 且 `SourceChapterID ∈ 受影响章节` 的 RP 会话，在 `answer` 文案中显式列出「《会话标题》(截至第N章)」并提示将进入复核状态，提交后 `GET /api/rp/sessions/{id}/cast` 返回 `needs_review: true`。

### 1.5 `state/.trash` 同挂载点原子 `os.Rename` 软删除回收站
- `DELETE /api/novels/{id}` 默认改为软删除（`POST /api/novels/{id}/trash` 同语义），仅 `?purge=true` 才物理删除；回收站统一为 `GET /api/trash`、`POST /api/trash/{id}/restore`、`DELETE /api/trash/{id}`。
- `TrashNovel` 在 Store 写锁内：先 `MkdirAll(state/.trash/<trashID>)` 并写入 `trash.json`（记录 `kind`/`original_id`/`title`/`deleted_at`），再 `os.Rename(小说目录, .trash/<id>/payload)`；RP 会话则分别 rename `session.json` 与 `turns.jsonl`（双文件原子搬移，避免半成品）。
- `RestoreTrash` 反向 `os.Stat` 校验目标 ID 是否已存在，冲突返回 `ErrConflict`（HTTP 409），随后反向 rename 并 `RemoveAll` 清空回收站目录；`PurgeTrash` 为唯一的不可逆路径。
- 因为 `state/` 与 `state/.trash/` 处于同一挂载点，整目录 rename 为毫秒级元数据操作，无需任何数据库或压缩归档。

### 1.6 自定义预设命名空间隔离（`preset_user_*` vs 内置只读）
- 内置预设来自 `embed.FS`（`presets/*.json`，`builtin: true`），用户自定义预设落盘到 `state/presets/*.json`，主键强制前缀 `preset_user_`（`SaveUserPreset` / `DeleteUserPreset` 双向校验）。
- 任何对非 `preset_user_` 前缀 ID 的写/删操作一律返回 `ErrConflict`（HTTP 409），从根本上杜绝覆盖内置模板；`GET /api/presets` 返回内置 + 自定义合集，`GET /api/presets/custom` 仅返回自定义。

### 1.7 构建、发布与真机验收闭环
1. **远端优先构建**：使用 `scripts/build-remote-first.mjs --check-only` 选定远端节点（如 `pfd71-container`）执行 `go test ./...` 与静态 ELF 编译，禁止静默回退本地构建。
2. **零容器停机热更**：通过 `scripts/hot-update-plugin.mjs` 对目标节点（`pfd70`）执行原子 Inode 替换（防 `ETXTBSY`）+ REST API 平滑重启，核对 `/proc/<pid>/exe` SHA256 与构建产物一致。
3. **21 项全流程真机验收**：运行 `scripts/accept-story-studio-live.mjs`，使用带时间戳的临时数据跑通真实模型与 Playwright 桌面/手机窄屏检查，结束时逆序 `DELETE` 并逐一校验 HTTP 404，确认零污染。

### 1.8 统一 AI 助手与工作区 + MCP 双轨工具架构

统一 AI 助手不再把小说数据塞进 prompt，而是「**Agent 按需调工具取数**」；同时让同一套工具既被内置 Agent 调用、又对外暴露标准 MCP，避免维护两份取数逻辑：

```mermaid
flowchart LR
    AG["内置 ReAct Agent<br/>受 AgentMaxToolSteps 熔断"] --> TP["ToolProvider 契约<br/>ListTools / CallTool"]
    EXT["外部 MCP 客户端<br/>POST /mcp (JSON-RPC 2.0)"] --> MCPH["handleMCP<br/>initialize / tools/list / tools/call"]
    MCPH --> TP
    TP --> WB["WorkspaceBackend 抽象<br/>Manifest / ReadChapter / GrepNovel / StyleMetrics"]
    WB --> SW["StoreWorkspace<br/>原子 JSON 存储实现"]
    WB -. "未来可扩展" .-> LD["LocalDirWorkspace<br/>纯目录工作区"]
    TP --> CS["ChangeSet 提案<br/>old_text + value 局部补丁"]
```

落地要点：
- **`WorkspaceBackend` 抽象 + `ToolProvider` 统一契约**（`internal/service/tools.go`）：`WorkspaceBackend` 只声明 4 个能力（`Manifest` / `ReadChapter` / `GrepNovel` / `StyleMetrics`），`StoreWorkspace` 用 story-studio 的原子 JSON 存储实现。取数只回传**目录 + 摘要**，正文由 `read_chapter` 按行区间（`start_line`/`end_line`）分页读取，`grep_novel` 定位命中片段（`max_hits` 上限），`style_metrics` 输出字数/段落/对白占比等可量化指标——彻底取代「全书正文一把塞进上下文」。
- **标准 JSON-RPC 2.0 `/mcp` 端点**（`internal/server/mcp.go`）：`POST /mcp` 支持 `initialize`（`protocolVersion: 2024-11-05`）、`tools/list`、`tools/call`；解析失败 `-32700`、参数非法 `-32602`、方法未知 `-32601`；工具自身错误以 `result.isError: true` 返回（而非 HTTP 500），符合 MCP 客户端的错误语义。
- **路径越界拦截（PolicyGuard）**：`CallTool` 在分派前扫描**所有**字符串参数，命中 `..` 立即返回 `forbidden: 检测到非法路径越界参数`，与 `validateID` 一起构成参数白名单，杜绝通过 `novel_id`/`chapter` 读取工作区外文件。
- **ReAct 预算熔断**：工具步数由 `Settings.AgentMaxToolSteps` 控制（默认 6、服务端钳位 1~12），单次工具返回字数受 `AgentToolBudgetChars`（默认 2400）截断；超出即停止工具循环并要求模型用已有证据作答，避免无限自问自答烧 Token。
- **局部补丁接入 `ChangeSet`**：Agent 的每次写操作不直接落盘，而是产出 `old_text + value` 的局部补丁提案，交由作者在卡片上勾选「应用」，写盘仍走 `preview -> token -> apply -> undo` 历史链（见 1.4）。这样 AI 生成与人工审阅是**同一份提案模型**，可撤销、可折叠、可回看。

### 1.9 Agent 参数与上下文管理闭环（非破坏性压缩 + 多模态 + 排队发送）

这一组能力全部围绕同一条原则：**上下文是稀缺预算，必须可观测、可回收、不可丢失**。

| 能力 | 落点 | 关键设计 |
| :--- | :--- | :--- |
| **参数钳位** | `model.go` → `NormalizeAgentSettings()` | 服务端钳位并回填缺省值：`context_window >= 4096`、`AgentCompactThreshold ∈ [0.50, 0.95]`、`AgentCompactTargetRatio ∈ [0.15, 0.60]` 且强制 `<= threshold - 0.10`（防「目标比例高于触发阈值」导致压缩后仍超标）、`AgentKeepRecentTurns ∈ [2, 12]`、`AgentMaxToolSteps ∈ [1, 12]`、`AgentToolBudgetChars ∈ [800, 8000]`、`AgentMaxUploadMB <= 25` |
| **双语分桶估算** | `service/assistant_context.go` → `EstimateSessionUsage` | 中文按 ~1.5 char/token、英文按 ~4 char/token 分桶估算（纯字符除以 4 会让中文低估 2~3 倍），并按「系统提示 / 小说索引 / 历史对话 / 附件 / 预留输出」分桶返回前端，供用量条与诊断抽屉展示 |
| **非破坏性压缩** | `CompactAssistantSession` + `CompactAnchorID` | 压缩**只写锚点不删消息**：把锚点前的轮次压成结构化摘要（核心决策 / 已确认设定 / 待办伏笔）作为系统摘要消息，`sess.CompactAnchorID` 指向该锚点，原始消息全部保留可回看/可回溯 |
| **Pinned Protection** | `activeMessagesAfterAnchor` + `hasPendingChange` | 计算活跃消息时：锚点之后的消息全保留，**锚点之前若存在未应用 `ChangeSet`（`hasPendingChange`）所在轮次一律钉选保留**。杜绝「自动压缩把待审阅提案摘要掉 → 审批失效或模型基于摘要重改」 |
| **多模态附件独立落盘** | `store/assistant.go` → `SaveAssistantUpload` / `DeleteAssistantSession` | 附件二进制写 `state/assistant/uploads/<id>.bin`（`WriteFile(.tmp)` + `os.Rename` 原子发布），元数据旁路 `<id>.json`；会话 JSON 只存轻量元数据（ID/名称/MIME/大小），彻底避免 Base64 撑爆 `state/assistant/*.json`；删除会话时级联清理该会话引用到的全部 `uploads/<id>.bin|json`。前端 Canvas 缩放最长边 ≤ 1280px 后再上传，且上传走 `FormData`（禁设 `Content-Type: application/json`，否则会覆盖 multipart boundary） |
| **排队发送状态机** | 前端 `pausedForReview` + `AbortController` | 生成期间允许继续输入并入队；若上一条响应产出**未应用 `ChangeSet`** 且队列非空，立即进入 `PausedForReview`（横幅提示「队列已暂停等待审阅变更（剩余 N 条）」+「继续发送」/「清空队列」），防止基于旧稿连环误改引发 `revision` 409 或语义错乱；「停止生成」用 `AbortController.abort()` 掐断 SSE 并保留已生成片段。该暂停策略由 `agent_queue_pause_on_changeset` 开关控制（默认开启） |

### 1.10 第一性原理 UI/UX 收敛（正文直达 + 低频收口 + 控件尺寸守恒）

真机 390×844 截图暴露的问题不是“样式不好看”，而是**视觉层级与控件固有尺寸被破坏**。收敛策略如下：

```mermaid
stateDiagram-v2
    [*] --> PendingExpanded : 助手产出变更提案（默认展开审阅 Diff）
    PendingExpanded --> Applying : 勾选并点击「应用选中修改」
    Applying --> AppliedCollapsed : 落盘成功 -> 自动折叠为单行 ✅
    AppliedCollapsed --> AppliedExpanded : 点击展开回看原值/新值 Diff
    AppliedExpanded --> AppliedCollapsed : 再次点击收起
```

1. **正文直达（三段式分段器）**：作品页顶部只留「📖 正文 / ⚙️ 作品设定 / ✨ 统一 AI 助手」三段式 `.seg-tab` 分段器，把「人物与世界观」「设定素材」「预设」等低频面板收进「作品设定」段，**首屏永远是正文**。
2. **低频收口**：章节列表、删除/重排等管理动作收进「目录」抽屉（`<dialog class="book-dialog">`）；「回收站」「导出」「历史版本」等低频动作收进 `⋯` 更多菜单；两个入口都带「关闭」。这样既保住“按钮可见性可被真机断言”，又不让按钮墙挤掉正文。
3. **ChangeSet 卡片生命周期折叠（`CardDensityPolicy`）**：`applied === false` 渲染固定 `16×16px` 勾选框 + 中文标签 + 影响提示 + 原值/新值 Diff；`applied === true` 渲染原生 `<details class="asst-change-done">`，默认单行 `✅ 已应用 · 第1章 摘要`，点击可展开回看 Diff——**已完成信息降噪，待审阅信息保密度**。
4. **控件尺寸守恒**：`.asst-change-head input[type="checkbox"] { width: 16px; height: 16px; flex: 0 0 16px; margin: 0; padding: 0; }` 显式锁定复选框；`.asst-badge-done { white-space: nowrap; flex-shrink: 0; }` 保证徽章单行；标题 `.asst-change-head strong { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }` 允许省略而不折行。
5. **字段本地化（`FieldLabelMapper`）**：`FIELD_LABELS` 把 `title/premise/style_guide/bible/outline_md/beat_sheet/summary/content_md/name/description/personality/scenario/global_rules` 映射为中文，卡片标题不再裸露英文列名。
6. **上下文用量条**：`.asst-usage-bar` 常驻助手页顶部，展示 `14.2k / 128k · 11%` 与分桶占比，超阈值时给出压缩建议；窄屏下 `flex-wrap` 不横向溢出（真机以 `scrollWidth <= clientWidth + 2` 断言）。

---

## 2. 经验技巧与业界方案对比

### 2.1 业界主流方案对比与取舍
| 方案 / 产品 | 核心机制 | 优势 | 局限 / 本项目取舍 |
| :--- | :--- | :--- | :--- |
| **SillyTavern (Card V2 / Lorebook)** | 单卡 JSON/PNG 嵌入 + 关键词触发世界书 | 角色扮演生态最广、字段标准清晰 | 无多作品隔离与时间线截点概念；本项目兼容 V2 导入导出，但在小说侧强制白名单投影，剥离 `first_mes`/`system_prompt`/`creator_notes`，同时补齐单候选删除（Swipe）防删空 |
| **Novelcrafter (Codex)** | 全局实体库 + 别名/分类 + 按场景注入；实体支持 **Archive 归档**替代删除 | 适合长篇多线写作、引用关系清晰，归档避免删掉被引用资料 | 偏向单一小说工作区，缺乏 RP 试演双向取材与三态回收站；本项目借鉴其 Archive 思路解决“角色卡删不掉也藏不住”，并补齐 `override` 字段覆盖与三方合并 |
| **Scrivener** | **Trash 回收站 + Snapshot 快照**：删章节先进回收站，清空前可还原；树形大纲自动重编号 | 长篇正文防误删能力最强、重排自动重编号 | 桌面单机、无服务端并发约定；本项目借鉴其 Trash + Snapshot，用 `CommitReviewed` 的 `History`/`undo` 直接充当 Snapshot，用 `state/.trash` 充当 Trash |
| **Obsidian** | 纯文件存储 + `.trash` 目录 + 原子写入，零数据库 | 与本地纯文件架构天然契合、可追溯 | 无实体引用/并发版本概念；本项目直接复用其 `.trash` 纯文件原子移动模型，并叠加 `revision` 乐观锁与 409 冲突 |
| **Sudowrite (Story Bible)** | 扁平文本设定 + 局部改写 | 上手门槛低 | 缺少结构化版本控制与并发锁；本项目保留 `bible` 文本入口，同时用 `revision` + 预览令牌状态机守住并发一致性 |

### 2.2 本地基础设施与第三方库复用评估
- **零外部依赖原子写入**：优先使用 Go 标准库 `os.WriteFile(.tmp)` + `os.Rename` 实现 RP 会话元数据与 JSONL 回合的双文件原子发布，以及 `state/.trash` 的整目录原子搬移；避免引入 SQLite 迁移负担或外部事务库。
- **直接复用 `CommitReviewed` / `History` 撤销引擎**：`store/commit.go` 已具备基于 `revision` 的 `CommitReviewed`、`History` 与 `RestorePlan`。把「删除章节」「重排章节」收口为 `Proposal.Remove` / `Proposal.Chapters`，即**零成本继承历史版本与一键撤销**，无需另建 Snapshot 子系统。
- **复用现有构建与验收底座**：直接复用 `scripts/hot-update-bundle.mjs` 的 `parseEnvFile`/`resolveTargetBaseUrl`、`scripts/hot-update-plugin.mjs` 的热更管线、以及仓库已有的 `scripts/verify-ui-and-agent-contracts.mjs` 门禁框架与离线 `mermaid.min.js` / Playwright，不重复造轮子。
- **前端交互复用**：沿用 `ui/workbench.js` 的 `<dialog class="book-dialog">` 审阅弹窗与 `run(kind, label, ...)` 状态机，不引入第三方前端框架或拖拽重型库（章节排序使用原生「上移/下移」按钮）。
- **并发与幂等设计技巧**：
  - 所有写操作统一走 `preview -> token -> apply`，`Sources`（依赖的共享卡/世界观版本号）由服务端随令牌保存，绝不信任客户端上传的依赖版本；
  - 跨模式创建/导入均绑定 `idempotency_key`，在 Store 锁内查重，确保网络重试或重复点击不产生重复会话或重复段落。

---

## 3. 通用脚本

| 脚本 | 用途 | 标准执行命令 |
| :--- | :--- | :--- |
| [`scripts/accept-story-studio-live.mjs`](../../scripts/accept-story-studio-live.mjs) | AI 故事工坊 **21 项**全流程自动化真机验收（`ISO-01~07` + `CRUD-01~06` + 浏览器「删除本章」「回收站」控件与零 `pageerror` + 404 清理） | `node scripts/accept-story-studio-live.mjs --target pfd70`（支持 `--skip-browser` / `--target pfd71`） |
| [`scripts/hot-update-plugin.mjs`](../../scripts/hot-update-plugin.mjs) | 插件零容器停机在线热更新（原子替换二进制 + UI + API 重启 + SHA256 校验） | `node scripts/hot-update-plugin.mjs --plugin story-studio --target pfd70` |
| [`scripts/build-remote-first.mjs`](../../scripts/build-remote-first.mjs) | 远端优先构建节点探测与门禁 | `node scripts/build-remote-first.mjs --check-only` |
| [`scripts/verify-ui-and-agent-contracts.mjs`](../../scripts/verify-ui-and-agent-contracts.mjs) | 仓库级 UI / Agent / 插件静态契约门禁（含 `STORY-GATE-01~07`） | `node scripts/verify-ui-and-agent-contracts.mjs` |

### 3.1 21 项真机验收矩阵（`accept-story-studio-live.mjs`）
| 分组 | 覆盖项 |
| :--- | :--- |
| **健康检查 / 基础流程（ISO-01）** | 插件健康探活与模型列表；新书创建默认零共享关联；总纲生成与审阅采用；自动拆章；章节草稿保存与过期 `revision` 返回 409；段落改写 + 撤销还原；历史版本查询与 Markdown 导出 |
| **CRUD 闭环（CRUD-01~06）** | `CRUD-01/02`：章节重排 →「删除本章」（`renumber: true` 顺延）→ 一键 `undo` 完整还原；`CRUD-03`：`POST /clone` 复制作品 → `POST /novels/{id}/trash` 软删除（原 GET 404）→ `GET /trash` 可见 → `POST /trash/{id}/restore` 还原可用；`CRUD-04`：角色卡 `archive: true/false` 与 `/clone`（名称含「副本」）；`CRUD-05`：RP 仅剩 1 条候选时 `DELETE .../candidates/0` 返回 409；`CRUD-06`：自定义预设创建/改名/删除 + 内置预设 `DELETE` 返回 409 |
| **人物联动（ISO-02/03/05/06）** | 固定快照字段隔离（排除 RP 密语）；继承覆盖 + 删除保护 409 + 共享卡变更后旧令牌 409 + 三方冲突检测与解决；作品对话读取覆盖后设定且无密语泄漏；转为独立人物不影响共享卡；世界观固定快照 |
| **双向取材（ISO-04/07）** | 小说→RP 未来章节防剧透截点、幂等创建、章节重排后 `needs_review: true`；RP→小说 `import_excerpt` 写入 `bible` 且重复幂等键跳过 |
| **浏览器验收** | Playwright 桌面（1280×850）+ 手机窄屏（390×844）：点击进入临时作品后断言「删除本章」「回收站」按钮均可见、`.book-cast` 容器就绪、正文区无横向溢出、`pageErrors` 必须为空数组 |
| **清理校验** | `finally` 内逆序 `DELETE` 所有 `track()` 资源（小说/角色/世界观/RP 会话），逐个 `GET` 校验 HTTP 404；仅对 HTTP 500 `upstream returned empty response` 退避重试 1 次 |

---

## 4. 典型问题与解法（按共性根因归类）

为避免单点补丁与流水账，将全链路真实踩坑合并为五类共性根因，并全部沉淀为自动化门禁（`STORY-GATE-01~07`）：

### 根因 A：契约漂移与 Revision 演进
- **典型表现**：
  - `PUT /api/novels/{id}/draft` 接收 `NovelDetail`（复数 `chapters: [...]`），调用方误传单数 `chapter` 时静默忽略，导致后续改写报 409；
  - `GET /api/novels/{id}/history` 返回纯数组而非包装对象；
  - 旧版整对象 `PUT` 或未确认存量 `character_ids` 可能绕过绑定保护或静默覆盖隔离字段；
  - **撤销还原后章节 ID / Revision 变化**：`kind: "undo"` 会按历史快照重建章节，原 `ch1` 的对象缓存已失效，直接被后续 `reorder_chapters`/`delete_chapter` 或 `PUT /chapters/{id}` 引用即命中 409（或 404）；
  - **角色归档/取消归档递增 Revision**：`SetCharacterArchived` 走 `SaveCharacter`，`revision` 自增，之前拿到的共享卡快照与预览令牌立即过期，旧令牌提交返 409；
  - 任何后续写操作若基于**旧缓存对象**（stale `revision` / stale 章节列表）而非最新快照，必然触发 `ErrConflict`。
- **根治解法**：
  - 统一以服务端 DTO 为唯一真源，`SaveNovel` 更新已有项目时走 `Commit` 校验 `sameCast`；存量旧书显式标记 `legacy_pending`，提供 `confirm_legacy` 入口，历史恢复时校验共享来源可见性；
  - **每次写前重新 `GET` 取最新 `revision` 与最新 `chapters`**（验收脚本用 `applyNovel()` 封装，永不跨步骤复用旧对象；撤销后按 `id !== ch1.id` 重新定位另一章再重排）;
  - 归档/取消归档/克隆后同样重新拉取实体再继续后续变更，并把“共享卡变更→旧令牌 409”纳入真机断言；
  - 纳入静态门禁 `STORY-GATE-01`、`STORY-GATE-05` 与真机 `ISO-05/06`、`CRUD-01/02`。

### 根因 B：跨作用域数据泄漏、非原子发布与并发竞态
- **典型表现**：
  - 新建小说默认关联前 N 张角色卡与世界观，造成隐式串味；
  - 小说引用角色卡时未剥离 `first_mes`/`author_note`/`creator_notes`，或小说→RP 试演未截断未来章节导致剧透；
  - 字段级继承覆盖（`override`）模式若未计入 `usageLocked`，共享卡可被误删；
  - RP 会话与回合分文件写入，中途失败会留下半成品；章节重排后衍生 RP 会话未感知时间线漂移。
- **根治解法**：
  - 强制白名单投影（`novelSources`）+ 未来章节截断（`ch.ChapterNo > uptoNo` 跳过）+ `CreateRPSessionAtomic` 双临时文件原子 rename；
  - `usageLocked` 同时扫描 `p.CharacterIDs` 与 `p.Cast` 中 `EffectiveMode() == "linked"` 的 `SourceID`；
  - `GET /api/rp/sessions/{id}/cast` 自动比对 `SourceChapterNo`，重排即标记 `needs_review: true`；
  - `state/.trash` 软删除同样在 Store 写锁内先写 `trash.json` 再原子 `os.Rename`，失败回滚 `RemoveAll` 避免残留半成品；
  - 纳入静态门禁 `STORY-GATE-02`、`STORY-GATE-03`、`STORY-GATE-04` 与 Go 隔离单测（`bridge_test.go`）。

### 根因 C：高危删除缺乏安全网（单点补丁反模式）
- **典型表现**：
  - **硬删章节绕过撤销链**：前端直接 `DELETE /api/novels/{id}/chapters/{chId}`，Chapter No 出现空洞、无法撤销、连带丢弃细纲且不提醒衍生 RP 会话；
  - **被引用角色卡“删不掉也藏不住”**：受 409 删除保护后既不能删也无处隐藏，作者被迫手动解除全部引用；
  - **RP 单候选删空导致崩溃**：删除唯一候选后 `active_candidate_idx` 越界，UI 渲染空正文甚至 500；
  - **内置预设被误改**：把用户预设与 `embed.FS` 内置预设写进同一目录，自定义 ID 与内置 ID 撞车即静默覆盖系统模板。
- **根治解法**：
  - 删章/重排统一走 `preview -> token -> apply`（`delete_chapter` / `reorder_chapters` + `Proposal.Remove`），后端 `handleDeleteChapter` 内部一并走 `Commit` 记录历史，杜绝绕过 409 与不可撤销（前端入口命名「删除本章」+「移入回收站」）；
  - 被引用实体改用 **归档替代硬删**（`SetCharacterArchived` + `CloneCharacter` 提供「副本」），列表默认折叠归档项但不破坏跟随引用；
  - `DeleteRPCandidate` 在写锁内强制至少保留 1 条候选，删空请求返回 `ErrConflict` 409，并自动修正 `active_candidate_idx`；
  - 自定义预设强制 `preset_user_` 前缀命名空间，内置 `builtin: true` 的写/删一律 409；
  - 纳入静态门禁 `STORY-GATE-06`、`STORY-GATE-07` 与真机 `CRUD-01~06`。

### 根因 D：真机/UI 验收对非确定性环境脆弱
- **典型表现**：
  - 页面多区域复用同名按钮（「复制为固定快照」）或 `<details>` 在有章节时默认折叠，导致 Playwright 严格选择器超时；
  - 「删除本章」标题在多个章节段落重复出现，`getByText` 精确选择失效；
  - 真实上游 LLM 偶发返回 `upstream returned empty response` 或测试指令过宽触发输出上限，造成验收脚本误报。
- **根治解法**：
  - 验收脚本显式先展开折叠容器（`<details>`）并限定作用域选择器，用 `getByRole('button', { name: '删除本章', exact: true }).waitFor(...)` 与 `getByRole('button', { name: '回收站', exact: true })` 断言控件**可见性**而非仅存在；
  - 对测试用预览指令明确字数约束，仅对 HTTP 500 `upstream returned empty response` 做 1 次短退避重试，同时保持 `finally` 逆序清理与 404 强校验；
  - 浏览器验收追加 `page.on('pageerror')` 收集并 `deepEqual(pageErrors, [])` 强断言零未捕获异常。
