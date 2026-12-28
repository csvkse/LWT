# AI 故事工坊「统一 AI 助手页」交互与 UI 第一性原理优化方案

> **文档状态**：UI/UX 精细化重构方案（待实施）
> **诊断依据**：基于 `pfd70` 390×844 手机真机截图（ChangeSet 变更卡片实拍）。
> **核心原则**：视觉零畸变（控件尺寸守恒）、自然语言优先（隐藏技术字段名）、按生命周期折叠降噪（已应用自动收起）。

---

## 1. 第一性原理诊断：截图暴露的 4 大 UI/交互缺陷

| 编号 | 真机截图现象 | 违背的设计原则 | 根因分析 |
| :---: | :--- | :--- | :--- |
| **A1** | 变更卡片顶部的复选框占满左侧 60% 宽度，把 `第1章《第1章》· title` 挤折行，把 `已应用` 绿徽章压成竖排 3 行（`已/应/用`） | 控件固有尺寸与防挤压原则 | 全局 CSS `input { width: 100% }` 污染了 `input[type="checkbox"]`，且 `.asst-badge-done` 缺少 `white-space: nowrap; flex-shrink: 0` |
| **A2** | 卡片标题直接暴露 `· title`、`· summary` 等英文数据库字段名 | 领域语言一致性（贴近用户心智） | 缺少 `FieldLabelMapper` 字段本地化映射 |
| **A3** | 已经应用完毕的变更卡片仍完整展开百字红绿原文，占满半屏挤压对话流 | 信息生命周期降噪原则 | 未区分 `Pending`（待审阅需展开）与 `Applied`（已完成应折叠为单行）两种视觉密度 |
| **A4** | 卡片应用后缺少快捷跳转至目标章节查看的闭环入口 | 操作闭环与上下文连贯性 | 缺少「前往该章」轻入口 |

---

## 2. 业界标杆对比与设计模式架构

### 2.1 业界标杆借鉴（Cursor / Claude Code / GitHub Copilot）
- **已完成工具/变更卡片自动折叠**：Cursor Composer 与 Claude Code 在 Diff 应用成功后，均将整块 Diff 自动收起为单行绿色摘要条（点击可随时展开回看），把 80%+ 视口留给后续对话。
- **语义化标签**：面向创作者展示“第 1 章 · 摘要”而非 `ch_xxx.summary`。

### 2.2 变更卡片状态机（ChangeCardFSM）

```mermaid
stateDiagram-v2
    [*] --> PendingExpanded : 助手产出变更提案（默认展开审阅 Diff）
    PendingExpanded --> Applying : 勾选并点击「应用选中修改」
    Applying --> AppliedCollapsed : 落盘成功 -> 自动折叠为紧凑单行 ✅
    AppliedCollapsed --> AppliedExpanded : 点击展开回看原值/新值 Diff
    AppliedExpanded --> AppliedCollapsed : 再次点击收起
```

### 2.3 策略模式：`FieldLabelMapper` 与 `CardDensityPolicy`
- **`FieldLabelMapper`**：将 `title -> 标题`、`premise -> 简介`、`style_guide -> 文风`、`bible -> 设定素材`、`outline_md -> 总纲`、`beat_sheet -> 细纲`、`summary -> 摘要`、`content_md -> 正文`、`name -> 姓名`、`description -> 简介`、`personality -> 性格`、`scenario -> 场景`、`global_rules -> 世界规则`。
- **`CardDensityPolicy`**：
  - `applied === false`：渲染标准勾选框（固定 `16×16px`）+ 中文标题 + 影响提示 + 原值/新值 Diff；
  - `applied === true`：渲染原生 `<details class="asst-change-done">`，默认收起为单行 `✅ 已应用 · 第1章 摘要`，不占对话空间。

---

## 3. 实施清单与门禁（`UI-ASST-01 ~ UI-ASST-04`）

仅需修改 2 个前端文件（`ui/styles.css` + `ui/assistant.js`），零后端改动：
1. **`ui/styles.css`**：
   - `.asst-change-head input[type="checkbox"] { width: 16px; height: 16px; flex: 0 0 16px; margin: 0; }`
   - `.asst-badge-done { white-space: nowrap; flex-shrink: 0; }`
   - `.asst-change-head strong { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`
2. **`ui/assistant.js`**：
   - 新增 `FIELD_LABELS` 映射表消除英文列名；
   - `chg.applied === true` 时渲染为默认折叠的 `<details>` 单行摘要条。

| 编号 | 验收项（390×844 手机视口） | 通过标准 |
| :---: | :--- | :--- |
| `UI-ASST-01` | 复选框尺寸守恒 | `checkbox.width <= 20px`（绝不被 `100%` 撑爆） |
| `UI-ASST-02` | 「已应用」徽章单行不压扁 | 徽章高度 `<= 26px`（绝不折成 3 行竖排） |
| `UI-ASST-03` | 中文字段标签 | 卡片标题显示「标题 / 摘要 / 细纲 / 正文」，无裸露英文列名 |
| `UI-ASST-04` | 已应用卡片自动折叠 | 应用后默认收起为单行摘要，点击可展开回看 Diff |
