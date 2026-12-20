# Obsidian 笔记库插件工作台升级：后端偏好持久化、多标签布局、可调节分割线与树形大纲方案

> **文档状态**：调研评审中 (RFC / Feasibility & Architecture Plan)
> **制定日期**：2026-12-20
> **目标插件**：[`plugins/obsidian-vault/`](../plugins/obsidian-vault/)
> **前置方案**：[`obsidian-vault-manager-plugin-feasibility-and-architecture-plan.md`](./obsidian-vault-manager-plugin-feasibility-and-architecture-plan.md)
> **参考基准**：用户提供的当前插件左栏截图与 Obsidian 桌面端工作台截图

---

## 1. 结论摘要

**全部需求完全可行，且强烈推荐采用「扩展现有 `store.Store` 原子 JSON 持久化 + 原生 Pointer Events 分割线 + 轻量多标签状态机 + `ui/` 模块化拆分」方案。**

无需引入重型前端布局框架（`Golden Layout` / `FlexLayout-React` / `Dockview`），亦无需侵入宿主 C# 代码或数据库。全部功能与现有 Go 1.24 `CGO_ENABLED=0` + 零构建纯原生 ESM 架构 100% 契合，预计分 3 期平滑落地（且向后兼容现有 `vaults.json` 与 `index-*.gob.gz`）。

---

## 2. 现状诊断（基于截图对比与源码核查）

| 维度 | 当前 `obsidian-vault` 现状（截图 1） | Obsidian 桌面端参照（截图 2） | 关键体验痛点 |
| :--- | :--- | :--- | :--- |
| **左栏组织** | 上下硬堆叠 5 层：`搜索` → `最近` → `书签` → `标签` → `目录树` | 极窄 **Ribbon** + **左栏 Icon Tab 切换**（文件 / 搜索 / 书签 / 标签） | 真实文件树被压缩至底部不足 1/3 高度，滚动混乱 |
| **右栏组织** | 右侧垂直堆叠 `大纲` / `反向链接` / `正向链接`，平铺不可折叠 | **右栏 Icon Tab 切换**（大纲 / 反链 / 出链 / 属性），大纲为带引导线的**树形可折叠结构** | 长笔记大纲（39+ 标题）无层级折叠与筛选，找章节费力 |
| **内容区** | 仅支持**单文档**打开，切笔记即销毁前一篇状态 | 顶部**多标签栏**（带关闭 `×`、`+`、分屏切换、独立滚动与历史）+ 页内 `查找…` | 多篇参考资料来回对比时频繁重载，丢失滚动与草稿 |
| **分割线调节** | CSS 写死左栏 `270px`、右栏 `240px` | 左右侧栏与分屏均可**自由拖拽调节**并记住宽度 | 不同屏幕尺寸下要么挤爆正文要么裁切长文件名 |
| **视觉细节** | 出现刺眼的**白色默认滚动条**，无底部状态栏 | 极简暗色细滚动条 + 底部状态栏（反链数/属性数/词数/模式） | 暗黑赛博主题割裂，关键笔记指标无常驻入口 |
| **偏好持久化** | 仅 `localStorage` 存最近打开，后端仅 `settings.json`（3 字段） | `.obsidian/workspace.json` 持久化布局、折叠与标签 | 换浏览器/清缓存/跨设备后所有布局偏好丢失 |
| **代码规模** | [`ui/app.js`](../plugins/obsidian-vault/ui/app.js) **1,417 行**、[`styles.css`](../plugins/obsidian-vault/ui/styles.css) 802 行 | 模块化工作台引擎 | 继续在单文件 `app.js` 堆逻辑将快速失控，需同步拆分 |

---

## 3. 现有基础设施复用评估

| 现有设施 | 真实路径 | 复用结论 | 复用方式 |
| :--- | :--- | :--- | :--- |
| **原子 JSON 持久化** | [`plugins/obsidian-vault/internal/store/store.go`](../plugins/obsidian-vault/internal/store/store.go) | **直接复用** | 已具备 `sync.RWMutex` + `security.WriteFileAtomic` + `LWT_VOLUME_DIR/state/` 隔离目录，直接新增 `preferences.json`，热更新不丢失且支持只读 Vault 正常存偏好。 |
| **LWT 偏好同步模式** | [`workbenchPrefsModel.js`](../src/LinuxWebTool.WebHost/wwwroot/app/utils/workbenchPrefsModel.js) · `workbenchRemotePrefs.js` | **借鉴模式** | 沿用其 **「默认值 + 白名单归一化 + 防抖远端同步 + localStorage 乐观缓存」** 策略，以及 **6px/8px 暗色细滚动条规范**。 |
| **CM6 页内查找** | [`cm6-entry.js`](../plugins/obsidian-vault/tools/cm6-entry.js)（已内置 `@codemirror/search`） | **直接复用** | 已打包进 `cm6-obsidian.bundle.js`（零新增体积），可直接暴露 `openSearchPanel` / 匹配导航给页内查找条。 |
| **宿主 `PluginKv` / SQLite** | 宿主 C# 平台 | **不推荐复用** | 偏好数据体积仅数 KB，写入插件自身 `LWT_VOLUME_DIR/state/preferences.json` 更简单、独立可移植（`Import/Zip` 零耦合）。 |
| **大纲精确行号与色彩** | [`markdown.go`](../plugins/obsidian-vault/internal/parser/markdown.go)（已产出 `level`/`id`/`line`）+ `styles.css`（`--h1`~`--h6`） | **直接复用** | 无需改后端解析器，前端直接用单调栈把平铺 `headings` 转为可折叠树，无缝继承 H1–H6 色彩层级。 |

---

## 4. 第三方库与业界主流方案对比

### 4.1 布局与多标签工作台引擎对比

| 方案 | 包体 / 依赖 | 框架耦合 | 可拖拽分栏 / 多标签 / 持久化 | 适用性结论 |
| :--- | :--- | :--- | :--- | :--- |
| **`Dockview` (`dockview-core`)** | ~数百 KB，零依赖 TS | 框架无关（需预打包） | 强（IDE 级停靠、分屏、浮动窗、JSON 序列化） | **备选（Phase 3）**：若未来强需求「任意拖拽停靠浮动窗」再评估。 |
| **`FlexLayout-React`** | 中偏重 | **强耦合 React** | 强（JSON Model 驱动） | **不适用**：与 LWT 零构建纯原生 ESM 冲突。 |
| **`Golden Layout`** | 较重 | 无关 | 一般（DOM 侵入重、维护放缓、移动端弱） | **不推荐**：业界新项目已普遍转向 Dockview 或自研轻量方案。 |
| **Obsidian 原生 `Leaf & Split`（自研思路）** | 内置 | 专属 | 递归 split/tabs 树 + `workspace.json` | **设计标杆**：最契合笔记阅读/写作的左/中/右三栏 + 标签页体验。 |
| **原生 Pointer Events 分割线 + 轻量 Tab 状态机（推荐）** | **0 新增依赖**（约 250 行 ESM） | 纯原生 ESM | 三栏拖拽 + 侧栏/内容多标签 + 拖排 + JSON 持久化 + 移动端自适应 | **Phase 1–2 首选**：零构建负担、暗黑赛博样式完全可控、可预留 `panes[]` 支持双分屏。 |

### 4.2 暗色细滚动条与交互细节

直接对齐 LWT [`workbenchPrefsModel.js`](../src/LinuxWebTool.WebHost/wwwroot/app/utils/workbenchPrefsModel.js) 的 `lwt-minimal`（6px）规范，同时声明标准属性（Firefox）与 WebKit 伪元素（Chrome/Edge）：

```css
* { scrollbar-width: thin; scrollbar-color: rgba(148, 163, 184, 0.28) transparent; }
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 999px; }
::-webkit-scrollbar-thumb:hover { background: rgba(56, 189, 248, 0.45); }
::-webkit-scrollbar-track { background: transparent; }
```

---

## 5. 五大核心功能详细设计

### 5.0 后端用户偏好持久化系统（`preferences.json`）

- **存储位置**：`LWT_VOLUME_DIR/state/preferences.json`（与 `vaults.json`、`settings.json`、`index-*.gob.gz` 同级，热更新/重导入不丢失；**即使挂载的是只读 CIFS Vault 也可正常保存偏好**）。
- **设计参考**：借鉴 Obsidian 将设备布局（`workspace.json`）与库配置（`app.json`）分离的原则，按 `global` 与 `vaults[vaultId]` 分域存储，带 `schemaVersion`、`revision` 乐观递增版本与 `updatedAt`。

```json
{
  "schemaVersion": 1,
  "revision": 42,
  "updatedAt": "2026-12-20T06:50:00Z",
  "layout": {
    "leftWidth": 280,
    "rightWidth": 260,
    "leftCollapsed": false,
    "rightCollapsed": false,
    "leftTab": "files",
    "rightTab": "outline",
    "hideBoundFolderNotes": true,
    "hideDotDirs": true,
    "treeSort": "name-asc"
  },
  "editor": {
    "defaultMode": "live",
    "fontSize": 15,
    "lineWidth": 820,
    "spellcheck": false
  },
  "outline": {
    "autoFollowScroll": true,
    "showGuideLines": true,
    "collapsedByNote": {
      "<vaultId>::TNote/知识库/index.md": ["h2:实体:0", "h2:概念:0"]
    }
  },
  "vaults": {
    "<vaultId>": {
      "activeTabId": "tab-1",
      "tabs": [
        { "id": "tab-1", "type": "note", "path": "TNote/知识库/index.md", "mode": "reading", "pinned": true, "scrollTop": 420 }
      ],
      "recent": [{ "path": "Note/2 生活/日常/【每日工作签到】.md", "title": "【每日工作签到】" }],
      "expandedFolders": ["TNote", "TNote/知识库"]
    }
  }
}
```

- **REST API 契约**：
  - `GET /api/v1/preferences` — 获取完整归一化偏好（附 `revision`）。
  - `PUT /api/v1/preferences` — 支持**局部深合并 Patch**（避免前端不同组件相互覆盖字段），返回归一化后的最新偏好与新 `revision`。
  - `POST /api/v1/preferences/reset` — 一键恢复默认布局（保留已注册 Vault 列表）。
- **并发、容错与安全边界**：
  - **双向写入策略**：前端变更先写入 `localStorage`（秒级乐观更新）→ **防抖 400ms** 批量合并 PATCH 到后端；启动时优先读取后端偏好并合并本地未上报更新。
  - **服务端强校验 & Clamp**：拒绝 `> 128 KiB` 请求体；`leftWidth` clamp `[180, 520]`、`rightWidth` clamp `[180, 460]`、`fontSize` clamp `[12, 24]`、`collapsedByNote` 按 LRU 仅保留最近 **`200` 篇**、`tabs` 软上限 **`30` 个**、`recent` 上限 **`20` 条**。
  - **损坏自愈**：JSON 解析失败或版本不匹配时平滑回退默认值并备份 `.bak`，绝不阻塞插件启动。

---

### 5.1 大纲树形折叠展开并持久化

- **数据结构构建（纯函数 `buildOutlineTree(headings)`）**：
  - 输入为现有后端返回的平铺 `[{ level, text, id, line }]`。
  - 使用**单调栈**按 `level` 生成真实父子嵌套树，正确处理跳级标题（如 `H1 → H3` 自动挂载为 `H1` 的直接子节点）。
  - **稳定折叠 Key**：`${h.level}:${h.id || slug(h.text)}:${occurrenceIndex}`（同名标题出现两次也不会互相误折叠！）。
- **交互设计（对齐截图 2）**：
  - 顶部微型工具条：**过滤输入框**、**全部折叠 / 全部展开**、**自动跟随滚动**开关。
  - 树节点渲染：含子节点的标题左侧显示 `▾` / `▸` 折叠箭头，点击箭头切换折叠态并**防抖持久化**至 `outline.collapsedByNote[vaultId + '::' + notePath]`；点击标题文本跳转到对应章节并闪烁高亮。
  - 嵌套缩进 + 极细**竖向引导线**（`border-left: 1px solid rgba(148,163,184,0.18)`），继承现有 `--h1`~`--h6` 色彩层级与活跃高亮 pill。
  - **智能展开**：点击「跟随滚动」时，若当前活跃标题位于已折叠父级内，临时指示父级带活跃圆点标记（不擅自破坏用户手动折叠偏好）。

---

### 5.2 目录 / 内容 / 大纲分割线拖拽调节并持久化

- **交互组件（`ui/splitters.js`）**：
  - 左右侧栏边缘各放置 `6px` 透明热区（视觉 `1px` 分隔线，hover / drag 时高亮 `2px` `#38bdf8`），光标 `col-resize`。
  - 使用 `pointerdown` + `setPointerCapture` + `pointermove` + `pointerup`（兼容鼠标、触控板与触摸屏）。
  - **零抖动高性能**：拖动过程中**只修改 CSS 变量** `--left-w` / `--right-w`（不触发全树 JS 重渲染），`pointerup` 时才触发一次防抖 `savePreferences()`。
  - **快捷交互**：双击分割线复位默认宽度（左 `280px` / 右 `260px`）；支持键盘聚焦后 `ArrowLeft` / `ArrowRight` 微调 `10px`。
  - **响应式 Clamp（防挤爆）**：监听 `ResizeObserver`，当视口变窄时按 `max(minCenter = 320px)` 动态计算**有效展示宽度**，但**不覆写用户已保存的桌面偏好宽度**；`< 768px` 移动端自动切换为侧栏抽屉模式。

---

### 5.3 左栏、右栏、内容区三大区域多标签设计

```text
┌────┬───────────────────┬────────────────────────────────────────────┬───────────────────┐
│Rib │ [文件][搜][书][标]│ [签1 ×][签2 ×][*当前笔记 ×][+]     [◫][分]│ [大纲][反][正][属]│
│bon │───────────────────│────────────────────────────────────────────│───────────────────│
│    │                   │ ← → Note / 3 学习 / AI / 0.1 AI经验整理    │ 🔍 ⇕ ◎           │
│ ⌖  │  当前单一聚焦面板  │ ┌─────────────── 查找… ↑ ↓ × ────────────┐ │ ▾ 开发核心原则    │
│ ☍  │ （占据 90%+ 高度） │ │                                        │ │   ├─ 常用概念     │
│ ☑  │                   │ │          CM6 Live / Reading            │ │   └─ ▸ 提示词     │
│ 🗑  │                   │ │                                        │ │                   │
│ ⚙  │                   │ └────────────────────────────────────────┘ │                   │
│    │                   │ 1 条反链 · 2 个属性 · 67,755 词 · Live · 只读│                   │
└────┴───────────────────┴────────────────────────────────────────────┴───────────────────┘
```

1. **左栏 Icon Tab Bar（彻底解决截图 1 堆叠拥挤）**：
   - 5 个标签：**`文件`**（目录树，占满全高）、**`搜索`**（全文+标签组合搜索与高亮片段）、**`书签`**（`.obsidian/bookmarks.json`）、**`标签`**（全库 1,904 个标签支持检索过滤！）、**`最近`**（最近打开历史）。
   - 支持**再次点击当前激活图标折叠整个左栏**（与 VS Code / Obsidian 一致），激活标签与折叠态持久化到 `layout.leftTab` / `layout.leftCollapsed`。
2. **右栏 Icon Tab Bar**：
   - 4 个标签：**`大纲`**（树形可折叠，全高舒适浏览）、**`反向链接`**（含引用计数与上下文）、**`正向链接`**（区分已解析/断链，可一键新建）、**`笔记属性`**（结构化展示 YAML Frontmatter 键值对，`aliases`/`tags`/自定义字段一览无余）。
   - 激活标签与折叠态持久化到 `layout.rightTab` / `layout.rightCollapsed`。
3. **内容区多标签页（Center Tab Bar）**：
   - **数据结构**：`tabs[]` 每项保存 `{ id, type: 'note'|'folder'|'canvas', path, title, mode, pinned, scrollTop, dirty, draft, history[], historyIdx }`。
   - **核心交互**：
     - 普通单击文件树/双链 → **复用当前非固定（unpinned）标签**（或可选设置「总是在新标签打开」）；**`Ctrl/Cmd+点击` 或中键点击** → 在新标签打开；
     - 标签左侧 `📌` 固定（不可误关，仅显示紧凑标题）；
     - 标题前圆点 `•` 表示未保存脏标记，**切换标签绝不丢失未保存草稿**；
     - 关闭按钮 `×` / 中键关闭（若有未保存修改弹窗确认）；
     - **拖拽排序**标签（原生 HTML5 Drag / Pointer Events）；
     - 右键菜单：`关闭` / `关闭其他` / `关闭右侧` / `固定/取消固定` / `复制相对路径` / `复制 [[双链]]`；
     - `+` 按钮弹出快跳切换器（`Ctrl+O`）或新建笔记；
     - 溢出滚动 + 右侧 `⌄` 下拉清单快速切到任意已开标签。
   - **内存与性能控制**：
     - 仅活跃标签挂载 live CM6 `EditorView`（或 LRU 保持最近 `5` 个），切离时保存 `scrollTop`、`selection` 与 `draft`，切回时毫秒级还原滚动与光标，打开 30 个标签依然内存稳定。
   - **双分屏预留（Phase 2）**：数据结构支持扩展 `split: { enabled, ratio, leftActiveId, rightActiveId }`，方便后续对照阅读两篇笔记。

---

### 5.4 参考 Obsidian 界面的补充功能与交互清单

| 优先级 | 功能 | 具体交互与复用来源 |
| :---: | :--- | :--- |
| **P0** | **极窄左侧 Ribbon 工具条** | 固定 `40px` 宽：快速切换器 `Ctrl+O`、关系图谱、全局任务、回收站、新建笔记（可写库）、设置。解放顶栏空间。 |
| **P0** | **底部状态栏（Status Bar）** | 参照截图 2 右下角：常驻显示 `X 条反链 · X 个属性 · X 字/词 · 行:列 · 视图模式 · 只读徽章 · 索引状态`。点击反链直切右栏「反链」tab，点击属性直切「属性」tab。 |
| **P0** | **暗色极简细滚动条** | 全局替换浏览器刺眼白色滚动条（对齐 LWT `lwt-minimal` 6px 规范）。 |
| **P1** | **页内查找栏（`Ctrl+F`）** | 参照截图 2 顶部 `查找… ↑ ↓ ×`：编辑模式复用 CM6 `@codemirror/search`；阅读模式实现纯 JS 文本节点高亮与匹配计数导航。 |
| **P1** | **标签页独立历史栈** | 每个标签拥有自己的 `←`/`→` 导航历史（比当前全局历史更符合多标签直觉）。 |
| **P1** | **目录树增强工具条** | 全部折叠/展开、排序切换（名称 A–Z / 修改时间 / 升序降序）、定位当前打开文件（Reveal Active File）、`隐FN` / `隐.` 收进筛选按钮。 |
| **P1** | **右键上下文菜单** | 树节点与标签页通用菜单（新标签打开、复制路径、复制 `[[双链]]`、重命名、移入 `.trash/`）。 |
| **P2** | **悬浮双链预览（Page Preview）** | 悬停 `[[双链]]` 延迟 `350ms` 浮出迷你只读卡片（摘要 + 标题 + 前 12 行渲染）。 |
| **P2** | **左右双分屏对照阅读** | 同一视口左右各持一个标签组，中间加一条可拖拽分割线，`splitRatio` 持久化。 |
| **P2** | **快捷键体系对齐** | `Ctrl+W` 关闭标签、`Ctrl+Tab` 切下个标签、`Ctrl+Shift+T` 恢复刚关标签、`Ctrl+\` 切换专注模式、`Ctrl+O` 快跳、`Ctrl+F` 页内查找。 |

---

## 6. 前端模块化拆分计划（消除 `app.js` 膨胀）

当前 [`ui/app.js`](../plugins/obsidian-vault/ui/app.js) 已 1,417 行，实施上述升级时同步按职责拆分为零构建原生 ESM 模块：

```text
plugins/obsidian-vault/ui/
├── app.js              # 轻量入口协调器（装配状态、初始化、全局快捷键）
├── prefs.js            # 后端 preferences.json 同步 + localStorage 乐观缓存 + 防抖合并 + 归一化
├── splitters.js        # 原生 Pointer Events 三栏分割线 + ResizeObserver 自适应 Clamp
├── tabs.js             # 内容区多标签状态机（开/关/固定/拖排/脏草稿/独立历史/持久化）
├── sidebars.js         # 左栏 5 Tab + 右栏 4 Tab + Ribbon 联动 + 折叠记忆
├── outline.js          # buildOutlineTree 单调栈 + 树形折叠 + 过滤 + Scroll Spy + 跳转闪烁
├── findbar.js          # 页内查找（CM6 search / 阅读模式高亮导航）
├── statusbar.js        # 底部状态栏指标渲染与快捷联动
├── contextMenu.js      # 通用暗黑右键上下文菜单（支持视口边界防溢出）
├── graph.js / canvas.js / media.js / rich.js   # 保留既有已验收独立模块
└── vendor/             # cm6-obsidian.bundle.js / d3-force.bundle.js / mermaid / katex
```

---

## 7. 分期实施路线图与验收标准

| 阶段 | 交付范围 | 核心验收标准 |
| :--- | :--- | :--- |
| **Phase A（底座与布局框架）** | 1. 后端 `preferences.json`（`GET/PUT/POST reset` + 白名单 clamp + Go 单测）；<br/>2. `ui/prefs.js` + `ui/splitters.js` + 暗色 6px 滚动条；<br/>3. 左栏 5 Tab（含 Ribbon）+ 右栏 4 Tab（含属性面板）+ 底部状态栏。 | 刷新页面/重启插件后，左/右栏宽度、折叠状态、激活 Tab 全部精确恢复；文件树高度占比 ≥ 80%；无白色原生滚动条；只读 CIFS 库正常保存偏好。 |
| **Phase B（树形大纲 + 内容区多标签）** | 1. `ui/outline.js`（单调栈树形大纲 + 引导线 + 折叠/全部折叠 + 过滤 + 持久化）；<br/>2. `ui/tabs.js`（内容区多标签开/关/固定/拖排/草稿保留/独立历史/刷新恢复）。 | 39+ 标题长笔记可逐级折叠且刷新不丢失；同时打开 5+ 篇笔记切来切去不丢编辑草稿与滚动位置；关闭未保存标签有二次确认。 |
| **Phase C（交互精修）** | 1. 页内查找条（`Ctrl+F`）；<br/>2. 通用右键菜单与目录树排序/定位当前文件；<br/>3. 可选：左右双分屏对照阅读 + `[[双链]]` 悬停预览。 | `Ctrl+F` 命中高亮与上下跳转准确；所有新交互在 `pfd71` 真机 6,914 篇库上 **0 Console Error / 0 布局溢出**。 |

---

## 8. 风险、回退与待确认决策

- **风险 1：窄屏下记住的桌面宽侧栏挤爆视口** → 通过「持久化原始偏好 + 运行时按 `minCenter=320px` Clamp 展示」双轨解决。
- **风险 2：`collapsedByNote` 随时间膨胀** → 后端强制 LRU 裁剪保留最近 `200` 篇，且请求体上限 `128 KiB`。
- **风险 3：只读标签与可写草稿混淆** → 只读 Vault 打开的所有标签恒为 `readOnly: true`，不产生脏标记。
- **回退方式**：`preferences.json` 为新增独立文件，完全不修改 `vaults.json`、`settings.json` 与用户笔记；如出现异常，调用 `POST /api/v1/preferences/reset` 或删除该文件即可瞬间复原默认布局。

### 开工前待确认 2 项

1. **普通点击文件树/双链的标签行为**：默认 **「复用当前未固定标签（防开太多）」**（`Ctrl+点击`/中键开新标签），还是默认 **「每次都在新标签打开（类似截图 2）」**？
2. **实施范围**：是否按 **Phase A → Phase B → Phase C** 一气呵成推进至 `pfd71` 真机验收（含双分屏吗，还是先做到单屏多标签 + 页内查找 + 右键菜单）？
