# AI 故事工坊（`story-studio`）角色扮演与小说创作深度优化方案

> **文档状态**：只读调研与优化方案（未修改业务源码、配置或运行环境）
> **调研日期**：2026-12-27
> **适用范围**：`plugins/story-studio`（已部署于 `pfd70` / `pfd71`）
> **关联基线**：[story-studio-roleplay-and-novel-plugin-feasibility-and-architecture-plan.md](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/story-studio-roleplay-and-novel-plugin-feasibility-and-architecture-plan.md)

---

## 1. 结论先行与决策摘要

### 1.1 优化可行性结论
**高度可行，投入产出比极高**。`story-studio` 当前已完成基础闭环并通过 `pfd70`/`pfd71` 真机全流程验收，但在**真实创作体验**上存在 4 类明显短板：**输出字数偏短且缺乏描写密度控制**、**交互依赖原生 `prompt()` 弹窗（移动端体验差且无法二次编辑设定）**、**小说创作缺少“总纲→章节一键拆解 / 字数统计 / 改写撤销”**、**RP 缺少“回档删除 / 自动后台摘要”**。

上述问题均可在现有 Go 单二进制 + 原生 ESM 架构内以**增量演进**方式根治，无需引入第三方前端框架或外部数据库。

### 1.2 推荐优化路线（分期交付）
- **P0（立竿见影：解决“字数少 + 手机端难用”）**：
  1. 输出上限与篇幅引擎：默认 `MaxOutputTokens` 提升至 `4096`（可配至 `8192`）；RP 增加 3 档回复长度预设；小说增加目标字数（`1000 / 2000 / 3000+` 字）与“禁止大纲式概括”的强描写 Prompt 模板。
  2. 原生内置模态表单（Modal）：彻底替换所有 `window.prompt()`，支持多行文本编辑、**已有角色卡/世界观/Lorebook 完整二次编辑**。
- **P1（创作效率与长记忆闭环）**：
  1. 小说工坊：实时字数统计（本章/全书）、**从总纲一键拆解多章目录与细纲**、划词改写**撤销还原（Undo）**、章节生成后可选自动提取摘要。
  2. 角色扮演：消息卡片新增 **“🗑 回档至此（删除本条及之后）”**；达到 `summary_trigger_turns` 阈值时自动异步更新滚动摘要。
- **P2（进阶质感与生态）**：
  - 常用文风/人称预设库（网文爽文、古风仙侠、悬疑推理、轻小说等）、角色头像展示、对话分支（Branching）。

### 1.3 成立条件
1. 上游模型（如 `pfd70` 上的 `gemini-3.1-pro-preview`）支持 `max_tokens >= 4096` 且 SSE 流式输出在 60~120s 内不被网关截断。
2. 所有数据模型扩展均采用**向后兼容的可选 JSON 字段**（`omitempty`），确保已有 `{stateDir}` 中的角色卡、RP 会话与小说作品零迁移无损读取。

---

## 2. 现状核查（事实、推断与待验证项）

| 类别 | 编号 | 内容 | 来源 / 文件位置 | 验证方法 |
| :--- | :--- | :--- | :--- | :--- |
| **事实** | F1 | 默认 `MaxOutputTokens` 为 `2048`（约合中文 1000~1400 字），不足以支撑单章 2500~3500 字网文或长篇细腻 RP。 | `plugins/story-studio/internal/model/model.go#L27-L34` | 已只读核实 `DefaultSettings()` |
| **事实** | F2 | `AssembleRoleplay` 与 `AssembleNovelChapter` 的 System Prompt 未包含目标字数、描写密度与“禁止概括式跳剧情”约束。 | `plugins/story-studio/internal/context/pipeline.go#L67-L236` | 已只读核实 `pipeline.go` |
| **事实** | F3 | 前端新建角色、新建世界观、编辑消息、设置导演注释、新建小说/章节均使用 `window.prompt()`，移动端无法换行且无法二次编辑已有角色卡。 | `plugins/story-studio/ui/app.js` | 已只读核实 `app.js` |
| **事实** | F4 | `Settings.SummaryTrigger` 默认 `12` 轮，但 `SendRPMessage` 中未实现自动触发 `SummarizeRPSession`，仅支持前端手动点击触发。 | `plugins/story-studio/internal/service/service.go#L180-L220` | 已只读核实 `service.go` |
| **事实** | F5 | RP 会话仅支持 `PATCH /turns/{turnId}`（编辑/切换候选），缺少删除/回档到指定轮次的接口。 | `plugins/story-studio/internal/server/server.go#L65-L75` | 已只读核实 `server.go` |
| **事实** | F6 | 小说工坊缺少实时字数统计、改写撤销（Undo）以及“从总纲自动拆解章节列表”的接口。 | `plugins/story-studio/ui/app.js`、`internal/server/server.go` | 已只读核实 |
| **推断** | I1 | 将 `MaxOutputTokens` 提升至 `4096` 并在 Prompt 中显式要求“场景/心理/对话展开 + 目标字数区间”后，单章正文可稳定达到 1800~3000 字，RP 细腻模式可达 500~800 字。 | 基于 `gemini-3.1-pro-preview` 实测响应速度（~1.5s/150字）推断 | P0 上线后在 `pfd70` 实测 3 档 RP 与 2000 字小说章节生成 |
| **待验证** | V1 | 当单章生成 3000 字（耗时约 25~45s）时，`pfd70` 上 `ai-gateway` 与 LWT `subpath_proxy` 是否全程稳定不中断。 | `pfd70` 运行环境 | P0 上线后运行长章节 SSE 压测验证 |

---

## 3. 核心优化方案设计

### 3.1 字数与描写密度控制引擎（解决“字数偏少 / 流水账”）

```mermaid
flowchart LR
    UI["前端档位选择<br/>RP: 简短/适中/长文<br/>Novel: 1000/2000/3000+字"] --> API["POST .../messages 或 .../generate"]
    API --> Builder["Prompt Strategy (pipeline.go)"]
    Builder -->|"注入篇幅约束 + 描写规则 + 动态 max_tokens"| LLM["ai-gateway SSE"]
    LLM -->|"流式输出"| UI
```

#### 篇幅与描写约束判定表

| 模式 | 档位 (`length_preset`) | 目标字数 | 动态 `max_tokens` 下限 | 注入的核心 Prompt 规则 |
| :--- | :--- | :--- | :--- | :--- |
| **RP** | `short`（简短快节奏） | 80~180 字 | 1024 | 精炼对话与关键动作，节奏明快，适合高频互动。 |
| **RP** | `medium`（适中沉浸，默认） | 250~450 字 | 2048 | 兼顾对话、神态动作与心理活动，自然推进剧情。 |
| **RP** | `long`（细腻长文） | 600~1000 字 | 4096 | 充分铺陈环境氛围、微表情、动作细节与内心独白，禁止一笔带过。 |
| **Novel** | `1000` / `2000`（默认） / `3000` | 对应字数区间 | `2048` / `4096` / `6144` | 严格按细纲展开**具体场景、感官描写与人物对话**；**严禁大纲式概括或快进跳过冲突**。 |

### 3.2 内置模态表单组件（彻底取代 `window.prompt()`）
- 在 `ui/` 中新增轻量原生模态弹窗组件（零外部库，`<div class="modal-backdrop">`，支持 ESC 关闭、移动端全宽适配与多行 `<textarea>`）。
- 覆盖全部表单场景：
  1. **角色卡新建 / 二次编辑**：名称、所属世界观、简介、性格、场景、开场白、对话示例、系统提示词。
  2. **世界观新建 / 二次编辑** 与 **Lorebook 词条新建 / 编辑**。
  3. **RP 消息编辑**、**导演注释编辑**、**多角色群聊创建**（复选框勾选多个角色，替代逗号输编号）。

### 3.3 小说工坊效率闭环（总纲拆章 + 实时字数 + 撤销 + 自动摘要）
1. **总纲一键拆解章节（`POST /api/novels/{id}/outline/split`）**：
   - 调用 LLM 将 `outline_md` 解析为结构化 JSON 数组 `[{"chapter_no":1,"title":"...","beat_sheet":"..."}]`，服务端校验后批量写入 `chapters/`，免去手动逐章创建。
2. **实时字数统计**：
   - 前端统计中文字符与有效词数，在编辑器顶部实时展示 `本章: N 字 · 全书: M 字`。
3. **划词改写撤销栈（Undo）**：
   - 每次执行“改写选中”前，前端将原文压入内存 Undo 栈，提供“↩ 撤销上次改写”按钮，避免误覆盖满意段落。
4. **自动摘要开关**：
   - 小说工坊提供“生成后自动提取摘要”勾选框（默认开启），章节生成 `done` 后自动触发 `POST /summarize` 回写 `summary`。

### 3.4 角色扮演回档与自动后台摘要
1. **回档删除（`DELETE /api/rp/sessions/{id}/turns/{turnId}`）**：
   - 删除 `turnId` 及其之后的所有轮次（保留 `turnId` 之前的历史），支持玩家在剧情走偏时秒级回档重来。
2. **自动滚动摘要**：
   - 在 `SendRPMessage` 成功落盘后，若 `len(turns) - session.SummaryUptoTurn >= cfg.SummaryTrigger`，由服务端启动独立 `goroutine`（带 `30s` 超时）异步调用 `SummarizeRPSession`，不阻塞当前对话响应。

---

## 4. 接口与数据契约变更（100% 向后兼容）

| 变更点 | 契约详情 | 兼容性 |
| :--- | :--- | :--- |
| `model.Settings` | `MaxOutputTokens` 默认值由 `2048` 调整为 `4096`；新增 `DefaultRPLength string`（默认 `"medium"`）、`DefaultNovelWords int`（默认 `2000`） | 旧 `settings.json` 缺省字段自动回落默认值 |
| `POST /api/rp/sessions/{id}/messages` | 请求体新增可选字段 `length_preset: "short"\|"medium"\|"long"` | 完全兼容旧请求 |
| `DELETE /api/rp/sessions/{id}/turns/{turnId}` | 新增接口：删除 `turnId` 及之后的所有轮次，返回更新后的 `RPSessionDetail` | 纯新增 |
| `POST /api/novels/{id}/chapters/{chId}/generate` | 请求体新增可选字段 `target_words: 1000\|2000\|3000` | 完全兼容旧请求 |
| `POST /api/novels/{id}/outline/split` | 新增接口：从总纲自动拆解并批量创建章节（标题 + 细纲），返回 `[]NovelChapter` | 纯新增 |

---

## 5. 分期实施步骤

1. **阶段 1（P0 — 字数控制 + 模态表单 + 角色卡编辑）**：
   - 升级 `internal/model`、`internal/context/pipeline.go`、`internal/service`、`internal/server` 支持 `length_preset`、`target_words` 与默认 `4096` 输出上限。
   - 在 `ui/styles.css` 与 `ui/app.js` 实现内置 Modal 表单，替换所有 `prompt()`，补齐角色卡/世界观/Lorebook 二次编辑与多角色复选框。
2. **阶段 2（P1 — 总纲拆章 + 字数统计 + 改写撤销 + RP 回档与自动摘要）**：
   - 新增 `DELETE /api/rp/sessions/{id}/turns/{turnId}` 与后台异步摘要触发。
   - 新增 `POST /api/novels/{id}/outline/split`；前端补齐字数统计、改写 Undo 按钮、自动摘要开关。
3. **阶段 3（验证与双节点发布）**：
   - 扩充 Go 单测与 `scripts/accept-story-studio-novel.mjs`（验证 2000 字长章生成与总纲拆章）。
   - 零停机热更新至 `pfd70` 与 `pfd71` 并跑全套自动化验收。

---

## 6. 可测验收标准

| 编号 | 验收项 | 输入 / 操作 | 预期结果 | 失败判据 |
| :--- | :--- | :--- | :--- | :--- |
| **OPT-01** | RP 篇幅控制 | 同一角色分别用 `short` 与 `long` 档位发送消息 | `long` 档位输出字数显著大于 `short`（如 `long >= 400` 字）且无截断 | 两档字数无明显差异或出现半截断句 |
| **OPT-02** | 小说长章字数 | 选择 `target_words: 2000` 生成第 1 章正文 | 实测输出达到 `1200~2500` 字区间，包含具体场景与对话描写 | 输出 `< 500` 字或呈提纲式流水账 |
| **OPT-03** | 无 `prompt()` 模态编辑 | 在手机端打开设定库编辑已有角色卡与 Lorebook | 全部通过内置 Modal 多行表单完成保存，刷新后修改持久化 | 仍弹出浏览器原生 `prompt()` 或保存失败 |
| **OPT-04** | 总纲一键拆章 | 生成总纲后点击“拆解章节” | 自动批量创建至少 3 个带细纲的章节并持久化 | JSON 解析失败报错或未写入章节 |
| **OPT-05** | RP 回档与改写撤销 | RP 删除第 2 条消息；小说划词改写后点“撤销” | RP 历史精准回退至第 1 条；小说正文完整恢复改写前内容 | 误删前面消息或撤销失效 |

---

## 7. 回退方式

1. **触发条件**：优化版本出现 SSE 断流、Modal 表单在移动端遮挡无法关闭、或总纲拆章 JSON 解析频繁失败。
2. **回退操作**：由于所有新增 JSON 字段均向后兼容且未修改主平台，只需 `git checkout` 至优化前提交（SHA256 `12f7ebd3...`），执行 `node scripts/hot-update-plugin.mjs --plugin story-studio --target pfd70 --build`（及 `pfd71`）即可 5 秒内无损回退。
3. **恢复验证**：运行 `node scripts/accept-story-studio.mjs --target pfd70` 确认 `6/6 PASS`。
