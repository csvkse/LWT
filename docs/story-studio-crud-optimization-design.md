# AI 故事工坊（story-studio）全实体 CRUD 缺口诊断与工程优化方案

> **文档状态**：架构与详细设计方案（待实施）
> **适用范围**：`plugins/story-studio`（小说工坊、角色扮演、角色卡库、世界观与世界书、预设管理）
> **设计原则**：零意外数据丢失（软删除 + 统一撤销链）、统一状态机与策略解耦、优先复用现有本地基础设施（Go stdlib + JSON/JSONL + 现有 `Commit/History` 引擎）、门禁先行。

---

## 1. 现状盘点：小说章节及全站 CRUD 缺口矩阵

通过对 `plugins/story-studio/internal/server/server.go`、`ui/workbench.js`、`ui/app.js`、`ui/cast.js` 的逐项核对，确认**小说章节确实缺少前端删除功能**（后端有 `DELETE /api/novels/{id}/chapters/{chId}`，但前端未暴露入口且未纳入 `preview -> apply -> undo` 审阅撤销链），同时全站其余实体也存在多处 CRUD 不对称与安全缺口：

| 实体 | Create | Read / 检索 | Update | Delete（后端 / 前端） | 核心痛点与风险 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **小说作品 (`NovelProject`)** | ✅ | ⚠️ 缺搜索/标签/归档筛选 | ✅ | ✅ 后端 / ❌ **前端缺失** | 无法在界面删除测试或废弃作品；直接物理删除无回收站保护 |
| **小说章节 (`NovelChapter`)** | ✅ | ✅ 目录搜索 | ✅ | ✅ 后端 / ❌ **前端缺失** | **前端无法删章**；缺章号重排/批量删章；直接 `DELETE` 绕过审阅链且未提醒衍生 RP 会话 |
| **小说人物 (`NovelPerson`)** | ✅ | ✅ | ✅ | ✅（移出本书） | 已有四态管理与预览撤销，缺批量导入/导出 |
| **角色卡 (`CharacterCard`)** | ✅ | ⚠️ 缺标签/全文检索 | ✅ | ✅（受 409 引用保护） | 被引用时无法删除，**缺少「归档 Archive」与「复制 Clone」**，导致作者陷入“删不掉也藏不住”的僵局 |
| **世界观 / 世界书 (`WorldBible` / `Lorebook`)** | ✅ | ⚠️ 缺关键词检索 | ✅ | ✅ 世界观 / ⚠️ 条目操作弱 | 缺世界书条目独立启停、复制、批量导入与排序 |
| **RP 会话 (`RPSession`)** | ✅ | ⚠️ 缺搜索/置顶/归档 | ⚠️ 缺快捷重命名 | ✅（原生 `confirm` 硬删） | 硬删不可撤销；缺按来源小说分组与归档 |
| **RP 回合与候选 (`RPTurn` / `RPCandidate`)** | ✅ | ✅ | ✅（编辑/重生成） | ⚠️ **仅支持截断式硬删** | 删除某回合会连带清空其后所有回合且不可撤销；**无法删除单个废稿候选（Swipe）** |
| **模型预设 (`Preset`)** | ❌ | ✅ 仅内置只读 | ❌ | ❌ | 仅有 `GET /api/presets`，**完全缺失用户自定义预设的 CRUD** |

---

## 2. 业界主流方案对比与本地基础设施复用评估

### 2.1 业界主流产品对比与借鉴
| 产品 / 方案 | CRUD 与删除保护机制 | 章节/条目组织 | 本项目取舍 |
| :--- | :--- | :--- | :--- |
| **Scrivener** | **Trash 回收站 + Snapshot 快照**：删除章节/文档先进回收站，清空前随时还原 | 树形大纲拖拽重排 + 自动重编号 | 借鉴 **软删除（Trash）+ 30 天/手动清空** 机制，避免误删长篇正文 |
| **Novelcrafter** | 章节/场景支持软删除、归档、拖拽排序；Codex 实体支持 **Archive（归档）** 替代删除 | 章节重排自动同步关联索引 | 借鉴 **Archive 归档态**解决“角色卡被多部小说引用无法物理删除”的矛盾 |
| **SillyTavern** | 支持删除单条消息、删除单个 Swipe 候选、导出/备份聊天 JSONL | 线性聊天 + 分支 | 补齐 **单候选删除** 与 **单回合/截断双模式删除**，并接入撤销缓冲 |
| **Obsidian** | 基于本地文件系统的 `.trash` 目录 + 原子写入 | 零数据库、纯文件可追溯 | **高度契合本插件纯文件存储架构**，无需引入 SQLite 即可实现可恢复回收站 |

### 2.2 本地基础设施与第三方库复用评估
- **存储与撤销底座复用**：`plugins/story-studio/internal/store/commit.go` 已具备基于 `revision` 的 `CommitReviewed`、`History` 与 `RestorePlan`。**无需引入外部数据库或 ORM**，只需将「删除章节」「重排章节」统一收口到 `CommitReviewed`（通过 `Proposal.Remove`），即可**零成本继承历史版本与一键撤销（`undo`）**！
- **回收站零依赖实现**：复用 Go 标准库 `os.Rename` 将删除的小说目录、RP 会话、归档角色卡移入 `state/.trash/<kind>/<id>_<ts>/`（同挂载点原子移动，毫秒级完成），附带 `trash.json` 元数据记录删除时间与原路径。
- **前端交互复用**：复用现有 `ui/workbench.js` 的 `<dialog class="book-dialog">` 审阅弹窗与 `run(kind, label, ...)` 状态机，不引入任何第三方前端框架或拖拽重型库（章节排序使用原生按钮「上移/下移」+ 可选 HTML5 Drag & Drop）。
- **验证与门禁底座复用**：复用 `scripts/verify-ui-and-agent-contracts.mjs`、`scripts/accept-story-studio-live.mjs` 与离线 `mermaid.min.js`。

---

## 3. 设计模式与架构设计

为避免每个实体各自写一套硬编码的 `if/else` 增删改逻辑，采用 **四模式协同架构**：

1. **状态机模式（Entity Lifecycle FSM）**：统一管理所有核心实体的生命周期状态（`Active` → `Archived` → `Trashed` → `Purged`），确保只有 `Trashed` 状态允许永久清除，被引用实体优先流转至 `Archived` 而非硬删。
2. **策略模式（DeletePolicy / ReorderPolicy / CascadePolicy）**：
   - `DeletePolicy`：`SoftTrashPolicy`（小说/章节/RP 会话，可恢复）、`GuardedArchivePolicy`（共享角色卡/世界观，存在活动引用时拒绝物理删除并引导归档）、`CandidatePrunePolicy`（RP 候选删除，至少保留 1 条候选）。
   - `CascadePolicy`：删章或重排章号时，自动检查是否存在关联的衍生 RP 会话（`SourceNovelID`），在预览阶段显式列出受影响会话列表，并在提交后自动触发 `needs_review` 标记。
3. **适配器模式（EntityCRUDAdapter）**：统一抽象 `Novel`、`Chapter`、`Character`、`World`、`RPSession`、`Preset` 六类资源的 `List/Get/Create/Update/Archive/Trash/Restore/Purge` 接口，屏蔽底层目录结构差异（目录型 vs 单 JSON vs JSONL 双文件）。
4. **命令模式（UndoableCommand）**：将「删除章节」「批量删章」「重排章节」「删除 RP 候选」封装为可序列化命令，接入现有 `preview -> token -> apply` 审阅状态机，确保高危删除操作均经过“影响范围预览 → 确认执行 → 支持撤销”。

### 3.1 实体生命周期状态机（State Diagram）

```mermaid
stateDiagram-v2
    [*] --> Active : Create / Import
    Active --> Active : Update / Reorder / Clone
    Active --> Archived : Archive (被引用时推荐)
    Archived --> Active : Unarchive
    Active --> Trashed : SoftDelete (移入 .trash / Commit Remove)
    Archived --> Trashed : SoftDelete (无活动引用)
    Trashed --> Active : Restore (一键还原)
    Trashed --> Purged : Purge (永久清空 / 超期清理)
    Purged --> [*]
```

### 3.2 章节删除与级联影响预览时序图（Sequence Diagram）

```mermaid
sequenceDiagram
    actor U as 作者
    participant UI as 小说工作台 (workbench.js)
    participant S as 联动与命令服务 (service)
    participant P as CascadePolicy
    participant ST as Store (CommitReviewed)

    U->>UI: 点击「删除章节」或「重排章号」
    UI->>S: POST /api/novels/{id}/preview (kind=delete_chapter / reorder_chapters)
    S->>P: 检查衍生 RP 会话与章节引用影响
    P-->>S: 受影响 RP 列表 + 新章号序列
    S-->>UI: 返回预览摘要、变更差异与短时 token
    U->>UI: 确认执行
    UI->>S: POST /api/novels/{id}/apply (token)
    S->>ST: 锁内校验 revision 并提交新版本（写入 history）
    ST-->>UI: 返回最新 NovelDetail（支持一键「撤销上次保存」）
```

### 3.3 实体关系与回收站模型（ER Diagram）

```mermaid
erDiagram
    NOVEL_PROJECT ||--o{ NOVEL_CHAPTER : contains
    NOVEL_PROJECT ||--o{ NOVEL_PERSON : binds
    CHARACTER_CARD ||--o{ NOVEL_PERSON : "linked / pinned / override"
    WORLD_BIBLE ||--o{ LOREBOOK_ENTRY : contains
    NOVEL_PROJECT ||--o{ RP_SESSION : "derives (source_novel_id)"
    RP_SESSION ||--o{ RP_TURN : contains
    RP_TURN ||--o{ RP_CANDIDATE : swipes
    TRASH_ITEM {
        string id PK
        string kind "novel | rp | character | world | preset"
        string original_id
        string title
        datetime deleted_at
        datetime expires_at
    }
```

---

## 4. 接口契约与数据一致性设计

### 4.1 新增与增强 REST API 契约

| 路由 | 语义与约束 | 解决的缺口 |
| :--- | :--- | :--- |
| `POST /api/novels/{id}/preview` | 新增 `kind: "delete_chapter"`（支持单章或 `chapter_ids[]` 批量删除，可选 `renumber: true` 自动顺延章号）与 `kind: "reorder_chapters"`（传入有序 `chapter_ids[]`） | 章节删除与重排统一进入审阅与 `undo` 历史链 |
| `POST /api/novels/{id}/clone` | 复制整部小说（含大纲、人物绑定快照与章节，生成新 ID） | 补齐作品复制 |
| `DELETE /api/novels/{id}` | 默认改为**软删除移入 `.trash`**（带 `?purge=true` 才物理删除）；前端补充入口与二次确认 | 补齐前端删书 + 防误删 |
| `POST /api/characters/{id}/archive` & `POST /api/characters/{id}/clone` | 归档（`archived: true`，列表默认折叠隐藏但不破坏已有跟随引用）与一键复制 | 解决被引用角色卡“删不掉也藏不住” |
| `DELETE /api/rp/sessions/{id}/turns/{turnId}/candidates/{idx}` | 删除单个废稿候选（仅 1 条候选时返回 HTTP 409 禁止删空） | 补齐 RP 候选精细管理 |
| `GET /api/trash`、`POST /api/trash/{id}/restore`、`DELETE /api/trash/{id}` | 统一回收站列表、一键还原与永久清空 | 全站误删兜底 |
| `POST /api/presets`、`PUT /api/presets/{id}`、`DELETE /api/presets/{id}` | 用户自定义预设 CRUD（内置只读预设 `builtin: true` 禁止修改/删除，返回 403/409） | 补齐预设 CRUD |

### 4.2 数据一致性与并发防线
1. **章节删除绝不绕过 `revision`**：前端禁止直接调用裸 `DELETE /api/novels/{id}/chapters/{chId}`，统一走 `preview -> apply`；同时改造后端 `handleDeleteChapter` 内部也走 `Commit` 记录历史，确保旧 API 调用同样可回滚。
2. **原子移动防半成品**：软删除小说目录或 RP 双文件（`.json` + `.turns.jsonl`）在 Store 写锁内执行，先写入 `trash.json` 再原子 `os.Rename`，还原时反向校验目标 ID 不冲突。
3. **预设命名空间隔离**：内置预设来自 `embed.FS`（`presets/*.json`），用户自定义预设存于 `state/presets/*.json`，ID 前缀强制为 `preset_user_*`，避免覆盖内置模板。

---

## 5. 软件工程全流程实施计划与门禁矩阵

### 5.1 分阶段交付路线
| 阶段 | 交付内容 | 退出条件 |
| :--- | :--- | :--- |
| **Phase 1：章节与作品删除闭环（P0）** | 后端 `delete_chapter`/`reorder_chapters` 命令 + `workbench.js` 删除章节/重排/删书 UI + 级联 RP 提醒 | 删章后可一键 `undo` 还原；删除被 RP 引用的章节触发 `needs_review` |
| **Phase 2：统一回收站与角色归档（P1）** | `store/trash.go` 软删除/还原/清空 + 角色卡/世界观 `archive`/`clone` + 前端回收站抽屉 | 误删小说/RP 可 100% 还原；归档角色卡不破坏现有跟随作品 |
| **Phase 3：RP 精细化与自定义预设（P2）** | RP 单候选删除、会话重命名 + 自定义预设 CRUD + 世界书条目启停与搜索 | 预设 CRUD 持久化且内置预设不可篡改 |
| **Phase 4：门禁与真机验收加固（P0 同步）** | 扩展 `verify-ui-and-agent-contracts.mjs` 与 `accept-story-studio-live.mjs` 覆盖 CRUD 闭环 | 全部 Go 单测、静态门禁与 `pfd70` 真机验收 100% 通过 |

### 5.2 自动化验收与门禁用例（CRUD-GATE）
| 编号 | 验收场景 | 预期结果 |
| :--- | :--- | :--- |
| `CRUD-01` | 前端删除小说某章节 → 点击「撤销上次保存」 | 预览弹窗展示章节标题及受影响 RP 提醒；采用后章节消失；撤销后正文与细纲 100% 还原 |
| `CRUD-02` | 重排章节顺序（第 2 章移至第 1 章） | 章号原子更新；关联该章的 RP 会话 `GET /cast` 返回 `needs_review: true` |
| `CRUD-03` | 软删除小说/RP 会话 → 从回收站还原 | 列表不可见，`.trash` 存在记录；还原后数据与哈希与删除前完全一致 |
| `CRUD-04` | 归档已被小说动态跟随的角色卡 | 归档成功（HTTP 200），角色库默认列表隐藏，但已关联小说仍可正常读取该角色 |
| `CRUD-05` | 删除 RP 某回合的 1 条废稿候选；尝试删除最后 1 条候选 | 前者成功且 `active_candidate_idx` 自动修正；后者返回 HTTP 409 |
| `CRUD-06` | 新建/编辑/删除自定义预设；尝试删除内置预设 | 自定义预设持久化生效；删除内置预设被拦截（HTTP 403/409） |
