# AI 故事工坊（story-studio）根治架构熵增与历史代码收敛方案

> **文档状态**：减法与收敛优化方案（待执行）
> **核心目标**：消除双轨并存（新旧两套对话 + 新旧两套生成接口）、压缩单文件膨胀、将所有写路径收敛到单一真源（Single Source of Truth），并通过静态门禁防反弹。

---

## 1. 现状量化诊断（真实代码债务盘点）

当前 `plugins/story-studio` 核心源码（`ui/*.js` + `internal/server/*.go` + `internal/service/*.go`）共 **8,345 行**，存在明显的“双轨叠加”与“大文件聚集”问题：

| 文件 / 模块 | 当前行数 | 核心债务与双轨冗余 |
| :--- | :---: | :--- |
| `ui/app.js` | **1,732** | 混杂 RP 聊天、设定库、模型设置、全局状态与弹窗工具，职责过重 |
| `internal/service/service.go` | **1,003** | 保留了 5 个第一代无审阅直写小说生成方法，与 `novel.go` 的 `Preview/Apply` 完全重复 |
| `internal/server/server.go` | **936** | 保留了 5 条旧直写生成路由（前端已 **0 引用**，仅旧脚本 `scripts/accept-story-studio-novel.mjs` 引用 1 处） |
| `internal/service/novel.go` | **597** | 包含旧版 `converse()` 单页对话逻辑，与 `assistant.go` 的统一多实体助手功能重叠 |
| `ui/workbench.js` | **434** | 内嵌 `<dialog>` 作品对话（内存 `threads` Map）+ 重复的「立即保存 / 保存章节」双按钮 |

---

## 2. 根治级收敛原则（Single Source of Truth）

```mermaid
flowchart LR
    subgraph Before["现状：双轨并存（高维护成本）"]
        A1["小说页弹窗对话 (内存 threads)"] --> B1["service.converse()"]
        A2["顶级 AI 助手页 (持久化)"] --> B2["service.AssistantTurn()"]
        A3["5条旧直写路由 (绕过审阅)"] --> B3["service.go 旧生成方法"]
        A4["Preview / Apply 审阅流"] --> B4["novel.go 新生成策略"]
    end
    subgraph After["收敛后：单一真源（零重复）"]
        C1["顶级 ✨ AI 助手页<br/>(小说页按钮仅做快捷跳转)"] --> D1["统一 AssistantService<br/>(持久化 + 前情 + 多实体 ChangeSet)"]
        C2["小说工作台<br/>(专注写作/大纲/拆章/改写)"] --> D2["统一 Preview -> Apply -> Undo<br/>(唯一写入口 + 并发保护)"]
    end
    Before -.->|根治收敛| After
```

### 2.1 四大收敛动作（预计净删减 500~700 行冗余代码）

| 优先级 | 收敛项 | 具体拆除与替代动作 | 预期收益 |
| :---: | :--- | :--- | :--- |
| **P0** | **拆除小说页内嵌对话弹窗** | 移除 `workbench.js` 中的 `chat`/`ask` 弹窗状态与内存 `threads`；顶部「作品对话」按钮改为**一键跳转至 `✨ AI 助手` 页签并自动挂载当前 `novel_id` + `chapter_id`** | 彻底消除两套对话体验割裂，减少 ~120 行前端状态代码 |
| **P0** | **下线 5 条旧直写生成路由** | 移除 `server.go` 中 `outline/generate`、`outline/split`、`chapters/{chId}/generate`、`rewrite`、`summarize` 及 `service.go` 对应旧实现；归档或迁移旧脚本 `scripts/accept-story-studio-novel.mjs`（已被 22 项 `accept-story-studio-live.mjs` 完全替代） | 消除无审阅直写旁路，减少 ~350 行后端重复代码 |
| **P1** | **合并重复保存按钮** | `workbench.js` 已有 800ms 自动保存，合并顶部「立即保存」与底部「保存章节」为单一状态徽章（点击即立即保存） | 减少界面噪音与重复事件绑定 |
| **P2** | **拆分 `ui/app.js` 巨型文件** | 后续按页签拆出 `ui/rp.js`、`ui/bible.js`、`ui/settings.js`，`app.js` 仅保留轻量的路由与全局状态（<250 行） | 提升可读性与单模块维护性 |

---

## 3. 防反弹门禁与安全执行步骤

1. **前置检查**：全仓 grep 确认无活跃测试或脚本依赖被删路由（已确认前端 0 引用，仅 `scripts/accept-story-studio-novel.mjs` 有 1 处旧引用，可直接下线或指向 `accept-story-studio-live.mjs`）。
2. **新增防反弹静态门禁**（在 `scripts/verify-ui-and-agent-contracts.mjs`）：
   - 禁止 `server.go` 重新引入无审阅直写生成路由；
   - 校验小说工作台「作品对话」按钮指向统一 `assistant` 页签而非重建内存 `threads` 弹窗。
3. **验证闭环**：执行 `go test -count=1 ./...` → `pfd71` 远端构建 → `pfd70` 零停机热更新 → 运行 `node scripts/accept-story-studio-live.mjs --target pfd70`（22 项全绿）。
