# AI 故事工坊 · AI 助手滚动、Markdown 渲染与提示词管理架构优化方案

> **文档状态**：方案设计（Architecture & Engineering Plan）
> **适用插件**：`plugins/story-studio`（AI 故事工坊）
> **关联问题**：① 回复流式生成期间无法滚动（尤其移动端）；② Markdown 格式（如 `>` 引用块、列表、代码块等）未解析；③ AI 助手缺少提示词/预设的管理与快捷加载能力。
> **设计方法论**：有限状态机（FSM）+ 策略模式（Strategy）+ 适配器模式（Adapter），覆盖软件工程全流程（需求分析 → 基础设施调研 → 架构设计 → 接口与数据契约 → 实施路线 → 验收门禁）。

---

## 1. 背景与问题诊断（Requirements & Root Cause Analysis）

结合生产/开发真机（含移动端 `10.126.1.70:5272`）实测截图与源码审查，三大痛点的根因如下：

| 编号 | 现象 | 代码级根因 | 影响范围 |
| :--- | :--- | :--- | :--- |
| **P1** | **回复期间无法滚动 / 强行弹回底部** | 1. [`assistant.js`](../plugins/story-studio/ui/assistant.js) 在 `flushLiveRender` 中每帧无条件执行 `liveThread.scrollTop = liveThread.scrollHeight`，用户上滑/触摸立即被抢回底部；<br>2. 同插件 [`app.js`](../plugins/story-studio/ui/app.js) 第 68 行已有 `attachSmartScroll`，但未抽离复用；<br>3. [`styles.css`](../plugins/story-studio/ui/styles.css) 中 `.asst-thread` 在移动端缺少 `overscroll-behavior: contain`、`touch-action: pan-y` 与“回到底部”悬浮锚点。 | 桌面端滚轮上滑被拉回；移动端触摸滚动几乎完全失效。 |
| **P2** | **Markdown 格式未解析（如 `>` 引用块裸露）** | [`assistant.js`](../plugins/story-studio/ui/assistant.js) 内联的 `renderSafeMarkdown` 仅用 5 行正则处理 `##`/`###`/`**`/`\``/`\n`，完全不支持 `>` 引用块、有序/无序列表、围栏代码块 ` ``` `、斜体 `*...*`、分割线 `---`、表格及流式半闭合语法。 | 小说试写、引用段、大纲列表、对比表格均以原始符号裸露，阅读体验差。 |
| **P3** | **AI 助手缺少提示词管理与加载** | 插件后端已有 `/api/presets`（内置 SillyTavern 预设）与 `/api/presets/custom`（用户自定义预设 CRUD）及 [`presets-panel.js`](../plugins/story-studio/ui/presets-panel.js)，但 **AI 助手会话未接入**：<br>1. `AssistantContextRef` 无 `preset_id` / `prompt_ids` 字段；<br>2. `AssistantTurnStream` 未将预设的 `system_prompt` 与采样参数注入 LLM；<br>3. 助手界面无预设切换器、快捷指令加载（如文风/改写模板）及就地管理入口。 | 用户每次切换文风/审稿/拆章指令只能手动重复输入。 |

---

## 2. 本地基础设施与业界方案调研（Infrastructure & Benchmark Survey）

### 2.1 本地基础设施盘点

| 维度 | 现有资产 | 复用/适配结论 |
| :--- | :--- | :--- |
| **滚动控制** | `plugins/story-studio/ui/app.js` 内已有 `attachSmartScroll(container)`（支持 `touchstart/touchend/wheel/scroll` 基础判断）。 | **升级复用**：抽离为独立模块 `ui/smart-scroll.js`，升级为显式 **ScrollFSM 状态机**（增加 `PROGRAMMATIC_SCROLL` 防重入锁、移动端惯性滚动保护、`ResizeObserver` 高度变化感知、以及“回到底部”浮标回调）。 |
| **Markdown 渲染** | 主系统 `src/LinuxWebTool.WebHost/wwwroot/app/utils/markdown.js` 有一套零依赖安全渲染器；`wwwroot/app/vendor/` 下**无** `marked` / `DOMPurify`；且 `story-studio` 通过 `embed.go` 独立内嵌 `ui/`，不可跨路径硬依赖主系统。 | **策略 + 适配器模式**：抽象 `MarkdownRenderer` 接口，默认内置零依赖、XSS 安全、支持流式半闭合修复的 `StreamingMarkdownStrategy`；同时预留 `MarkedDOMPurifyAdapter` 适配层，后续若引入本地 vendor 库可零侵入切换。 |
| **提示词/预设体系** | 后端已有 `GET /api/presets`、`GET/POST/PUT/DELETE /api/presets/custom`；内置 6 套 `presets/sillytavern-*.json`；前端已有 `ui/presets-panel.js`。 | **统一适配器复用**：不另起炉灶，将现有 Preset 模型扩展支持 `assistant` 模式与可选 `tags`/`variables`，通过 `PromptSourceAdapter` 统一适配内置预设、自定义预设与 SillyTavern 导入格式。 |

### 2.2 业界主流方案对比

| 领域 | 业界主流实践（ChatGPT / Claude / Cherry Studio / SillyTavern） | 本项目选型决策 |
| :--- | :--- | :--- |
| **流式自动滚动** | **Smart Auto-Scroll（吸底 + 用户接管 + 回底浮标）**：仅在用户处于底部阈值内（≤ 24px）时跟随；一旦检测到用户向上滚轮/触摸拖拽，立即切换为 `USER_DETACHED` 状态，显示 `↓ 回到最新` 按钮；仅当用户主动滑回底部或点击按钮时恢复 `FOLLOWING`。 | 采用显式 **4 态 FSM**，彻底消除程序滚动触发 `scroll` 事件引起的竞态误判。 |
| **流式 Markdown** | **Block-level 增量解析 + 未闭合语法自动补全**（如 Vercel Streamdown / Cherry Studio）：流式过程中对未闭合的代码块 ` ``` ` 或加粗 `**` 做安全兜底，同时按 `requestAnimationFrame` 节流，严格 HTML 转义防 XSS。 | 采用 **零依赖 AST/块级状态机渲染器 + Strategy 接口**，兼顾 `embed.go` 体积（< 10KB）与 100% 离线可用。 |
| **提示词管理** | **分层作用域 + 快捷加载**：System Preset（会话级持久化，如文风/审稿角色） + Quick Prompt Snippet（单次输入级 `/` 触发或芯片一键插入），支持分类、收藏、导入导出。 | 复用 `/api/presets`，在助手顶栏提供 **会话级预设选择器 + 管理抽屉**，在输入框提供 **快捷模板芯片 / `/` 触发**。 |

---

## 3. 总体架构设计（System Architecture）

```mermaid
flowchart TB
    subgraph UI["story-studio 前端 (ui/)"]
        Asst["assistant.js<br/>AI 助手主视图"]
        ScrollFSM["smart-scroll.js<br/>SmartScrollFSM 状态机"]
        MdEngine["markdown-renderer.js<br/>MarkdownContext + Strategy/Adapter"]
        PromptMgr["prompt-picker.js<br/>PromptRegistry + Adapter"]
    end

    subgraph Strategies["策略与适配器层"]
        S1["BuiltinStreamingMarkdownStrategy<br/>(默认零依赖安全 GFM)"]
        S2["ExternalMarkedAdapter<br/>(可选第三方库适配器)"]
        P1["PresetApiAdapter<br/>(/api/presets & /custom)"]
        P2["SillyTavernJsonAdapter<br/>(导入/导出兼容)"]
    end

    subgraph Backend["story-studio 后端 (Go)"]
        Srv["server/assistant.go<br/>SSE: status / delta / done"]
        Svc["service/assistant.go<br/>AssistantTurnStream + Preset 注入"]
        Store["store/assistant.go & presets<br/>持久化会话与预设"]
    end

    Asst --> ScrollFSM
    Asst --> MdEngine
    Asst --> PromptMgr
    MdEngine --> S1
    MdEngine -.可选.-> S2
    PromptMgr --> P1
    PromptMgr --> P2
    Asst <-->|SSE + REST| Srv
    Srv --> Svc
    Svc --> Store
```

---

## 4. 模块详细设计

### 4.1 痛点 1：流式智能滚动状态机（`SmartScrollFSM`）

#### 状态机设计（Mermaid `stateDiagram-v2`）

```mermaid
stateDiagram-v2
    [*] --> FOLLOWING: 初始化 / 发送新消息

    FOLLOWING --> PROGRAMMATIC_SCROLL: follow() 触发写入 scrollTop
    PROGRAMMATIC_SCROLL --> FOLLOWING: rAF 下一帧释放锁

    FOLLOWING --> USER_TOUCHING: touchstart / pointerdown
    USER_TOUCHING --> USER_DETACHED: touchend 且距底 > 24px
    USER_TOUCHING --> FOLLOWING: touchend 且距底 <= 24px

    FOLLOWING --> USER_DETACHED: wheel(deltaY < 0) 或 向上滚动 > 4px
    USER_DETACHED --> FOLLOWING: 用户滚回底部(距底 <= 24px) 或 点击"回到底部"
    USER_DETACHED --> USER_DETACHED: 新 delta 到达(仅更新浮标提示，不强拉)
```

#### 关键工程细节
1. **程序滚动防重入锁**：写入 `container.scrollTop = container.scrollHeight` 前进入 `PROGRAMMATIC_SCROLL`，忽略该帧内的 `scroll` 回调，避免浏览器惯性/亚像素误差误判为用户滚动。
2. **移动端 CSS 配合（`styles.css`）**：
   - `.asst-thread` 增加 `overscroll-behavior: contain; -webkit-overflow-scrolling: touch; touch-action: pan-y; position: relative;`。
   - 移动端（`@media (max-width: 768px)`）确保 `.asst-shell` 使用 `height: 100dvh`（或父容器 `100%`）+ `min-height: 0`，避免整个页面滚动与内部 `.asst-thread` 滚动冲突。
3. **回到底部浮标**：当状态为 `USER_DETACHED` 时，在 `.asst-thread` 右下角浮现轻量按钮 `↓ 回到底部`（流式期间显示 `↓ 有新内容`），点击后调用 `fsm.resumeFollow()` 平滑滚回并恢复 `FOLLOWING`。

---

### 4.2 痛点 2：Markdown 渲染引擎（Strategy + Adapter 模式）

#### 类图设计（Mermaid `classDiagram`）

```mermaid
classDiagram
    class MarkdownRendererContext {
        -strategy: IMarkdownStrategy
        +setStrategy(strategy: IMarkdownStrategy)
        +render(raw: string, opts: RenderOptions): string
        +renderStreaming(raw: string): string
    }

    class IMarkdownStrategy {
        <<interface>>
        +name: string
        +render(raw: string, opts: RenderOptions): string
    }

    class BuiltinStreamingMarkdownStrategy {
        +name = "builtin-safe-gfm"
        +render(raw: string, opts: RenderOptions): string
        -preprocessStreamingUnclosed(raw: string): string
        -parseBlocks(lines: string[]): string
        -parseInline(text: string): string
    }

    class ExternalMarkedAdapter {
        -marked: any
        -purifier: any
        +name = "marked-dompurify"
        +render(raw: string, opts: RenderOptions): string
    }

    MarkdownRendererContext --> IMarkdownStrategy
    IMarkdownStrategy <|.. BuiltinStreamingMarkdownStrategy
    IMarkdownStrategy <|.. ExternalMarkedAdapter
```

#### `BuiltinStreamingMarkdownStrategy` 覆盖规范
1. **安全红线**：所有输入在块级/行内解析前或文本节点输出时强制 `escapeHtml`；链接仅放行 `http://`、`https://`、`mailto:`，彻底杜绝 XSS。
2. **块级语法（逐行状态机解析，非脆弱全局正则）**：
   - 围栏代码块 ` ```lang ... ``` `（流式未闭合时自动补全闭合渲染，带语言标签与复制按钮）；
   - 引用块 `> ...`（支持连续多行与嵌套空引用行 `>`，直接解决截图中的 `>` 裸露问题）；
   - 标题 `#` ~ `####`；
   - 无序列表 `- ` / `* ` / `+ ` 与有序列表 `1. `；
   - 水平分割线 `---` / `***`；
   - 简单 GFM 表格（`| col | col |`）；
   - 普通段落（合并单换行或保留软换行）。
3. **行内语法**：
   - 行内代码 `` `code` ``（先占位保护，避免内部 `*`/`_` 被误解析）；
   - 加粗 `**text**`、斜体 `*text*`、删除线 `~~text~~`、安全链接 `[text](url)`。
4. **配套样式（`styles.css`）**：
   - 为 `.asst-msg-body blockquote`、`pre/code`、`ul/ol`、`table`、`hr` 添加与深色/浅色主题一致的紧凑排版样式。

---

### 4.3 痛点 3：提示词管理与加载体系（Adapter + Registry 模式）

#### 交互时序图（Mermaid `sequenceDiagram`）

```mermaid
sequenceDiagram
    actor User as 创作者
    participant UI as assistant.js + PromptPicker
    participant API as story-studio HTTP API
    participant Svc as service/assistant.go
    participant LLM as Upstream LLM

    User->>UI: 打开助手 / 切换提示词预设
    UI->>API: GET /api/presets & GET /api/presets/custom
    API-->>UI: 返回内置 + 自定义预设列表
    User->>UI: 选择预设(如"细腻文风") 或 点击"管理预设"
    Note over UI: 绑定到 active.context.preset_id
    User->>UI: 发送消息(或输入 /prompt 插入模板)
    UI->>API: POST /api/assistant/sessions/{id}/messages (含 context.preset_id)
    API->>Svc: AssistantTurnStream(sess, msg, ref, cb)
    Svc->>Svc: 解析 preset_id -> 合并 SystemPrompt + Temperature/TopP
    Svc->>LLM: StreamChat(合并后的 system + 采样参数)
    LLM-->>Svc: Token Stream
    Svc-->>UI: SSE (status / delta / done)
```

#### 数据与接口契约扩展（向后兼容）
1. **`store.AssistantContextRef`**（[`internal/store/assistant.go`](../plugins/story-studio/internal/store/assistant.go)）：
   ```go
   type AssistantContextRef struct {
       NovelID      string   `json:"novel_id,omitempty"`
       ChapterID    string   `json:"chapter_id,omitempty"`
       CharacterIDs []string `json:"character_ids,omitempty"`
       WorldIDs     []string `json:"world_ids,omitempty"`
       RPSessionIDs []string `json:"rp_session_ids,omitempty"`
       PresetID     string   `json:"preset_id,omitempty"` // 新增：会话级提示词预设 ID
   }
   ```
2. **预设模式扩展**：
   - `presets-panel.js` 与后端预设支持 `mode: "assistant"`（同时兼容 `novel` / `rp` / `general`，助手下拉框默认展示 `assistant`、`novel`、`general` 及用户全部自定义预设）。
3. **后端注入策略（`service/assistant.go`）**：
   - 若 `ref.PresetID != ""`，从内置/自定义预设中查找对应 `Preset`：
     - 将 `preset.SystemPrompt` 作为【作者选定的创作风格/提示词预设】追加到助手 `system` 指令中（**不覆盖**核心 JSON 协议与工具调用规则，确保协议稳定性）；
     - 将 `preset.Temperature` / `TopP` 等采样参数应用到 `llmOpts`。
4. **前端交互入口（`assistant.js` + `prompt-picker.js`）**：
   - **上下文折叠栏内**：新增 `🎨 提示词预设` 下拉选择器 + `⚙ 管理预设` 按钮（弹窗直接复用/挂载 `createPresetsPanel`，支持就地新建、编辑、删除并实时刷新下拉框）。
   - **输入框上方快捷芯片 / `/` 触发**：支持一键加载常用创作指令模板（如“文风润色”“扩写细节”“剧情体检”“大纲拆章”），点击直接填入或追加到输入框。

---

## 5. 软件工程实施路线与风险控制

### 5.1 分阶段交付计划

| 阶段 | 交付内容 | 涉及文件 | 风险与回滚 |
| :--- | :--- | :--- | :--- |
| **Phase 1：滚动状态机与移动端布局** | 抽离并升级 `ui/smart-scroll.js`；`assistant.js` 接入 `SmartScrollFSM` 与“回到底部”浮标；修复 `styles.css` 移动端滚动容器。 | `ui/smart-scroll.js`<br>`ui/assistant.js`<br>`ui/styles.css` | 纯前端改动，热更插件秒级生效，无数据迁移风险。 |
| **Phase 2：Markdown 策略渲染引擎** | 新增 `ui/markdown-renderer.js`（`MarkdownRendererContext` + `BuiltinStreamingMarkdownStrategy` + `ExternalMarkedAdapter` 预留）；替换 `renderSafeMarkdown`；补充排版 CSS。 | `ui/markdown-renderer.js`<br>`ui/assistant.js`<br>`ui/styles.css` | 严格 HTML 转义 + 单测覆盖 XSS 用例，避免注入风险。 |
| **Phase 3：提示词管理与加载闭环** | 扩展 `AssistantContextRef.PresetID`；后端 `AssistantTurnStream` 注入预设 Prompt 与采样参数；前端接入预设选择器、就地管理弹窗与快捷指令芯片。 | `internal/store/assistant.go`<br>`internal/service/assistant.go`<br>`ui/prompt-picker.js`<br>`ui/presets-panel.js`<br>`ui/assistant.js` | `preset_id` 为可选字段，旧会话 100% 向后兼容；系统核心 JSON 协议段置于预设之后/受保护区，防止用户自定义提示词破坏工具调用。 |

### 5.2 验收测试矩阵（Verification Gates）

| 用例 ID | 维度 | 验收标准 |
| :--- | :--- | :--- |
| **SCR-01** | 桌面/移动端滚动 | 流式输出长文期间，用户向上滚动/触摸上滑，页面**立即停止自动吸底**，不回弹，右下角出现 `↓ 回到底部` 浮标。 |
| **SCR-02** | 恢复跟随 | 点击 `↓ 回到底部` 或手动滑回距底 ≤ 24px 后，自动恢复跟随最新流式内容。 |
| **MD-01** | GFM 完整渲染 | `> 引用块`、多级标题、有序/无序列表、` ``` ` 代码块、加粗/斜体、表格均正确渲染，无原始 `>` 等符号裸露。 |
| **MD-02** | 流式半闭合与 XSS | 流式输出未闭合 ` ``` ` / `**` 不破坏 DOM；输入 `<img src=x onerror=alert(1)>` 与 `[x](javascript:alert(1))` 被安全转义。 |
| **PRM-01** | 提示词加载与持久化 | 在 AI 助手切换预设并发送消息，后端实际注入该预设的 `system_prompt` 与 `temperature`；刷新页面后会话仍记住 `preset_id`。 |
| **PRM-02** | 就地管理闭环 | 在助手页点击“管理预设”新建/编辑/删除自定义预设后，关闭弹窗下拉列表立即同步更新。 |
