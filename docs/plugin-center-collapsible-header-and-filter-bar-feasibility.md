# 插件中心顶部状态区与过滤栏折叠优化可行性调研

> **文档定位**：针对插件中心（`#/plugins`）上方 4 张 KPI 状态卡片与 3 层过滤控制台垂直占用过高（在窄屏/笔记本视口下占约 `320px ~ 440px`，挤压首屏插件列表空间）的痛点，调研「折叠简洁模式 / 展开详情模式」的可行性、逻辑与性能边界、设计模式重构方案，以及基于现有系统基础设施的零依赖落地路径。

---

## 1. 现状高度拆解与核心痛点

结合当前 [`PluginsView.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/views/PluginsView.js) 的模板结构与实际截图反馈：

| 区域 | 当前实现 | 桌面端高度 | 窄屏/折行后高度 | 核心问题 |
| :--- | :--- | :--- | :--- | :--- |
| **KPI 状态卡片区** | `grid-cols-2 md:grid-cols-4` 四张独立卡片（总数、常驻运行中、弹性微函数、运维指令） | ~84px | **~180px**（2×2 排列） | 与下方第 1 层工作负载 Tabs 的数字（`全部(23)`、`常驻(13)`、`微函数(4)`、`任务(6)`）**信息完全重复** |
| **第 1 层：Tabs + 全局操作** | 4 个工作负载 Tab + 4 个全局 CTA 按钮 | ~52px | ~100px | 窄屏折行占用双倍高度 |
| **第 2 层：搜索 + 4 维下拉** | 搜索框 + 生命周期/协议/状态/分类 4 个 `<select>` | ~52px | ~95px | 4 个高级维度（生命周期、协议等）日常使用频次低，却常驻占行 |
| **第 3 层：收藏/分组/排序/视图** | 仅看收藏 + 分组下拉 + 按分组展示 + 管理分组 + 排序 + 视图切换 | ~48px | ~85px | 控件多达 6 组，窄屏换行明显 |
| **合计顶部占用** | — | **~236px** | **~460px** | **几乎占满半个视口**，首屏留给插件卡片的空间不足 50% |

---

## 2. 目标形态：双模式渐进披露设计

借鉴业界 **Linear / GitHub / Vercel / Ant Design Pro `QueryFilter`** 的渐进披露（Progressive Disclosure）理念，将顶部控制区重构为两种可一键切换且持久化记忆的模式：

### 2.1 折叠简洁模式（`compact` —— 推荐日常默认）
将顶部总高度压缩至 **~56px ~ 96px**（**释放 75% ~ 80% 垂直空间**）：

```text
+-----------------------------------------------------------------------------------+
| [🧩 23 | 🟢 10/13 | ⚡ 4 | 🛠️ 6]   [🔍 搜索插件/别名...]   [⚙ 筛选(2)]  [▦ ⊞ ☰]  [▾ 展开] |
+-----------------------------------------------------------------------------------+
| 已选条件: [⭐ 仅看收藏 ✕] [状态: 运行中 ✕] [↺ 清空]   (仅当存在活跃筛选时动态出现)        |
+-----------------------------------------------------------------------------------+
```

1. **Mini KPI 状态胶囊条**：用单行高对比度微徽章替代 4 张大卡片（依然保留点击快筛能力：`总计 23`、`运行 10/13`、`函数 4`、`任务 6`），消除与 Tabs 的重复计数。
2. **核心单行工具栏**：仅常驻最高频的 4 类控件——搜索框、**「⚙ 高级筛选」弹出/展开开关（带活跃条件计数角标）**、视图模式切换（`▦ 卡片` / `⊞ 瓷砖` / `☰ 列表`）、**「▾ 展开详情」切换按钮**。
3. **活跃过滤胶囊条（Active Filter Chips）**：当用户在高级筛选中勾选了状态、协议、分组或收藏后收起面板，紧贴工具栏下方自动显示紧凑的已选条件胶囊（支持单个 `✕` 移除与一键清空），**彻底杜绝“静默过滤导致误以为插件消失”的认知陷阱**。

### 2.2 展开详情模式（`expanded`）
- 平滑展开完整 4 张大 KPI 卡片 + 工作负载 Tabs + 全部切面下拉框 + 分组管理与排序控制，服务于**全局态势巡检**与**多维复杂组合排查**。
- 新建/导入/透明互调等全局 CTA 在简洁模式下收纳至轻量 `+ 操作 ▾` 菜单或保留精简图标按钮，展开模式下完整外露（严格满足 `FE-TOOLBAR-OVERFLOW-SAFETY` 门禁）。

---

## 3. 头脑风暴：可行性、逻辑与性能缺陷剖析

| 风险维度 | 潜在缺陷描述 | 工程化对策 |
| :--- | :--- | :--- |
| **逻辑缺陷 1：静默过滤陷阱** | 用户在展开态设置了 `生命周期=解释执行` + `仅看收藏`，随后折叠为简洁模式；此时列表只显示少数插件，用户看不到下拉框，易误判为数据丢失。 | 引入 **`ActiveFilterChipsAdapter`**，只要存在任何非默认筛选条件，简洁模式下强制在工具栏下方渲染醒目的高亮胶囊条并显示角标计数。 |
| **逻辑缺陷 2：DOM 节点反复销毁导致状态丢失/重算** | 若用 `v-if` 切换简洁/展开模式，每次切换都会卸载重建 `<select>` 与子组件，且无过渡动画导致页面内容瞬间跳变（CLS 抖动）。 | 对可折叠区域采用 **CSS Grid `grid-template-rows: 0fr -> 1fr`** 过渡容器，保留轻量 DOM 与平滑高度动画，不触发高昂的组件重建。 |
| **性能与门禁 3：跨屏断点冲突** | 桌面宽屏（1440p）用户可能偏爱展开态，而笔记本/手机（`< 768px`）必须优先简洁态；若只存单一布尔值，多端同步体验割裂。 | 支持三态偏好：`auto`（宽屏展开/窄屏默认折叠，或初次自动适配） / `compact` / `expanded`，通过已有 `workspace_ui_pref` 表（`plugins.headerMode`）落盘，合规 `FE-STORAGE`。 |
| **门禁红线 4：`PluginsView.js` 行数逼近上限** | 当前 [`PluginsView.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/views/PluginsView.js) 已接近 900 行（虽 View 上限为 2000 行，但非 View 限制 ≤ 400 行，且内联过多模板不利维护）。 | **必须拆分为独立子组件**（如 `PluginHeaderBar.js` ≤ 350 行）与工具模块（`pluginHeaderStrategies.js` ≤ 150 行），保持 `PluginsView.js` 精简。 |

---

## 4. 设计模式深度优化方案

### 4.1 有限状态机（`HeaderPanelFSM`）
清晰约束顶部控制区的所有合法状态与转移，防止“高级筛选抽屉”和“简洁/展开模式”状态打架：

```mermaid
stateDiagram-v2
    [*] --> COLLAPSED_SIMPLE: 默认/窄屏
    COLLAPSED_SIMPLE --> COLLAPSED_FILTER_DRAWER: 点击「⚙ 筛选」
    COLLAPSED_FILTER_DRAWER --> COLLAPSED_SIMPLE: 再次点击 / Esc / 重置
    COLLAPSED_SIMPLE --> EXPANDED_DETAIL: 点击「▾ 展开详情」
    COLLAPSED_FILTER_DRAWER --> EXPANDED_DETAIL: 点击「▾ 展开详情」(自动合并抽屉)
    EXPANDED_DETAIL --> COLLAPSED_SIMPLE: 点击「▴ 收起简洁」
```

### 4.2 策略模式（`HeaderLayoutStrategy`）
- **`CompactHeaderStrategy`**：隐藏大 KPI 卡片，渲染 Mini KPI 胶囊条 + 单行核心工具栏 + `ActiveFilterChips`；高级维度（生命周期、协议、分类、排序、分组）按需在折叠抽屉中展开。
- **`ExpandedHeaderStrategy`**：渲染完整 4 张大 KPI 卡片 + 3 层全量控制台。
- **`AutoBreakpointResolver`**：结合 `window.matchMedia('(max-width: 768px)')` 与用户手动偏好，决定实际生效策略。

### 4.3 适配器模式（`ActiveFilterChipsAdapter`）
将 `PluginsView` 中分散的 8 个正交过滤状态（`profileTab`、`lifecycleFilter`、`protocolFilter`、`stateFilter`、`categoryFilter`、`onlyFavorites`、`customGroupFilter`、`searchKeyword`）统一适配为标准胶囊数组：
- 输入：当前过滤上下文对象 + `pluginPrefsStore.groups`
- 输出：`Array<{ key, label, valueText, clearAction }>` 与 `activeCount`
- 优势：无论未来新增多少过滤维度，顶部简洁栏与重置逻辑无需修改模板 `v-if`，只需在适配器中注册一条映射规则。

---

## 5. 业界主流方案对比与现有基础设施复用

### 5.1 业界主流方案对比

| 业界方案 | 核心交互特征 | 对 LWT 的借鉴点 |
| :--- | :--- | :--- |
| **Linear** | 极简单行工具栏 + `+ Filter` 弹出菜单 + 活跃条件胶囊条 | **高**：简洁模式下隐藏次要下拉框，仅以 `⚙ 筛选(N)` + Active Chips 呈现 |
| **GitHub Issues / PRs** | 搜索框整合过滤语法，辅助维度收拢为紧凑下拉触发器 | **中**：保持搜索框始终在首行可见，次要切面可折叠 |
| **Ant Design Pro (`QueryFilter`)** | 默认展示前 2~3 个高频项，点击「展开/收起」平滑动画切换 | **高**：采用 CSS Grid `0fr -> 1fr` 实现零 JS 计算的平滑自适应高度过渡 |
| **Vercel / Grafana** | 顶部紧凑 KPI Strip（单行指标带），点击可下钻过滤 | **高**：用单行 Mini KPI 胶囊条替代 2×2 大卡片，消除视觉冗余 |

### 5.2 开源库与现有系统基础设施盘点

1. **第三方库评估（零依赖优先）**：
   - CSS 高度自适应动画：**无需引入 `auto-animate` 或 JS 高度测量库**，现代主流浏览器（Chrome/Edge/Firefox/Safari）均已原生支持 CSS Grid `grid-template-rows: 0fr` → `1fr` 过渡方案，0 KB 增量且性能最优。
   - 折叠状态管理：系统中 [`ApiKeysView.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/views/ApiKeysView.js) 已采用轻量响应式折叠模式；结合本次抽象的 `HeaderPanelFSM`，无需外部状态机库。
2. **可直接复用的现有后端与前端资产**：
   - **后端零改动复用**：已上线的 `workspace_ui_pref` 表与 `PUT /api/Plugins/Preferences/Ui` 接口（仅校验 `plugins.*` 前缀）可直接存储 `plugins.headerMode`（`'compact' | 'expanded'`），**无需新增任何后端表或接口**！
   - **前端 Store 复用**：[`pluginPrefs.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/store/pluginPrefs.js) 的 `uiPrefs` 与 `setUiPreference()` 直接扩展 `headerMode` 字段即可，天然符合 `FE-STORAGE` 门禁。
   - **测试与门禁适配**：需注意 [`tests/frontend/plugin-filter-and-state-machine.test.mjs`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/tests/frontend/plugin-filter-and-state-machine.test.mjs) 中的 `TOOLBAR-RESPONSIVE-*` 门禁检查了 `PluginsView.js` 中搜索框 `flex-1` 与重置按钮契约，拆分 `PluginHeaderBar.js` 时需同步保持或更新对应测试断言。

---

## 6. 具体实施路径（纯前端增量改造，预计 5 秒热更上线）

1. **扩展 Store (`pluginPrefs.js`)**：在 `uiPrefs` 中增加 `headerMode: 'compact'`（默认简洁，或按已有配置回显），复用 `loadPluginPreferences` 读取 `plugins.headerMode`。
2. **新增 `utils/pluginHeaderAdapter.js`（≤ 150 行）**：实现 `ActiveFilterChipsAdapter` 与 `HeaderPanelFSM`。
3. **新增 `components/plugins/PluginHeaderBar.js`（≤ 360 行）**：封装 Mini KPI Strip、展开式 4 KPI 卡片、CSS Grid `0fr -> 1fr` 折叠过滤抽屉及 Active Filter Chips。
4. **更新 `style.css` & `PluginsView.js`**：在 [`style.css`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/style.css) 添加 `.lwt-collapse-grid`（`0fr -> 1fr`）通用工具类，`PluginsView.js` 替换为 `<PluginHeaderBar />`。
5. **门禁与部署**：运行 `frontend-gate.cjs` 与 `plugin-filter-and-state-machine.test.mjs` 验证，通过 `deploy-remote.ps1 -Mode Official -FrontendOnly` 5 秒热更上线。
