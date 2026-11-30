# 插件中心显示样式优化、个性化组织与快速调用方案可行性调研

> **文档定位**：针对 LinuxWebTool (LWT) 插件中心（`#/plugins`）当前卡片信息密度低、缺乏自定义分组/收藏/视觉辨识度以及缺少全局快捷调用入口等痛点，结合本系统 **Native AOT 后端 + 零构建原生 ESM 前端 + 严格架构门禁** 约束，进行可行性论证、业界对标、现有基础设施盘点与设计模式重构方案设计。

---

## 1. 现状诊断与核心痛点

结合当前 [`PluginsView.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/views/PluginsView.js) 与 [`PluginCard.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginCard.js) 的实际实现：

1. **单卡高度过大，首屏可视工具数受限**：
   - 当前统一采用 `grid-cols-1 md:grid-cols-2 lg:grid-cols-3` 三列大卡片布局。
   - 每张卡片包含：头部图标/名称/版本/ID/状态徽章/自启与运行时标签 + 2 行描述 + `PluginCardMetaBadges` + 2×2 元数据网格（类型/分类/端口/PID）+ 全宽 Webview 按钮 + 全宽 HTTP 网关按钮 + 自定义动作按钮组 + 底部启停/调用/日志/KV/代码/卸载工具栏。
   - 单卡高度约 `350px ~ 420px`，在 1080p/1440p 桌面视口下**首屏仅能完整看到 3~6 个插件**。当插件数量达到 23+ 时，用户必须频繁滚动才能定位与操作目标工具。
2. **组织维度单一，缺少用户视角的“工作区”**：
   - 目前仅支持按 `Profile`（常驻/FaaS/脚本）、`Category`（`manifest.category`）等开发期静态维度过滤，用户无法按“日常高频”、“网络排障”、“AI 网关”等个人运维场景进行**自定义分组与收藏置顶**。
3. **视觉同质化，快速扫视辨识度不足**：
   - 所有常驻微服务统一使用琥珀色闪电图标（`bg-amber-500/10 text-amber-300`），其余统一使用青色插座图标（`bg-cyan-500/10 text-cyan-300`）。当列表密集或切换为紧凑视图时，缺乏可自定义的**强调色条/色标**来建立视觉锚点。
4. **工具调用路径较长**：
   - 即使知道目标插件（如 `disk-explorer` 或 `mcp-bridge`），用户仍需：导航至 `#/plugins` → 搜索/滚动定位卡片 → 点击 Webview / 透明互调 / 执行动作，缺少类似 IDE 的 **全局命令面板（`Ctrl+K` / `Cmd+K`）** 或 **常用工具快速启动栏**。

---

## 2. 需求拆解与可行性/缺陷头脑风暴

### 2.1 功能 1：支持更多显示方式（多视图密度切换）

| 视图模式 | 布局结构 | 单屏可视数量（1080p） | 适用场景 | 潜在逻辑/性能缺陷与对策 |
| :--- | :--- | :--- | :--- | :--- |
| **标准卡片 (`card`)** | 3 列详细卡片（现状保留） | 3 ~ 6 个 | 首次浏览、查看完整元数据与多动作 | 信息冗余；保持为默认兼容视图 |
| **紧凑瓷砖 (`compact`)** | 4~5 列自适应网格（`grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5`），仅保留图标/色条、名称、状态点、1~2 个主 CTA（Webview/启动/运行）及 `⋯` 更多菜单 | **12 ~ 20 个** | 日常高频点击、大屏全局总览 | **缺陷**：`customActions` 多时易撑破卡片高度。<br>**对策**：主按钮仅暴露 1 个（优先 Webview 或默认执行），其余折叠进轻量弹出菜单 |
| **高密度列表 (`list` / `table`)** | 单行横向表格/条带（状态灯 + 名称/ID + 运行时/端口 + 自定义分组标签 + 快捷操作按钮组） | **12 ~ 18 行** | 运维批量巡检、端口/PID 对账、启停管理 | **缺陷**：窄屏/移动端表格横向溢出。<br>**对策**：移动端自动降级为紧凑卡片或隐藏次要列（ID/描述） |

- **可行性评估**：**高**。纯前端组件多态渲染即可实现，配合后端偏好持久化，零性能负担。

### 2.2 功能 2：支持自定义分组与收藏

- **核心模型设计**：
  - **收藏（Favorites / Pinned）**：布尔标记 + 置顶排序权重。收藏项在“全部”视图顶部独立渲染为「⭐ 常用收藏」折叠区（或通过顶部快捷 Tab 一键筛选）。
  - **自定义分组（Custom Groups）**：用户可创建/重命名/删除分组（如“网络穿透”、“容器与存储”、“AI 工具链”），支持**分组颜色**与**排序权重（`sortOrder`）**。
- **潜在逻辑缺陷深度剖析**：
  1. **缺陷 A：插件热更新 / 导入覆盖导致分组与收藏丢失**
     - *原因*：若将 `group` 或 `favorite` 写入插件目录下的 `plugin.json`，在执行插件包升级、Git 拉取或 `Import/Zip` 时会被覆盖。
     - *对策*：**契约与偏好彻底分离**。`plugin.json` 保持只读包契约；用户自定义分组、收藏、颜色、别名全部存入宿主 SQLite（如 `plugin_user_pref` 与 `plugin_group` 表），以 `plugin_id` 弱引用关联。插件卸载时保留或按需清理孤儿记录。
  2. **缺陷 B：一对多 vs 多对多分组的复杂度**
     - *分析*：一个插件可能同时属于“网络”和“常用排障”。若做成严格多对多（M:N），在「按分组展示」视图中同一插件会在两个分组重复出现，导致 DOM `key` 冲突（Vue `v-for` 需用 `groupId + ':' + pluginId`）及状态操作时的视觉困惑。
     - *对策*：推荐 **“1 个主自定义分组（0..1） + 独立收藏标记（Pinned） + 多标签（可选）”** 的务实折中模型。既满足置顶收藏与单归属看板分栏不重复，又避免复杂的 M:N 关系维护。
  3. **缺陷 C：过滤条件与分组视图的交互冲突**
     - *分析*：当用户开启“按分组折叠展示”同时输入搜索关键词时，空分组不应占据页面空间。
     - *对策*：先经过 `CompositePluginFilter` 过滤，再按 `GroupViewAdapter` 聚合，自动隐藏匹配数为 0 的分组。

### 2.3 功能 3：支持自定义工具颜色、图标与别名

- **可行性评估**：**高**，但必须施加**安全与视觉对比度约束**。
- **潜在逻辑与体验缺陷**：
  1. **缺陷 A：自由拾色器（`<input type="color">`）破坏暗黑赛博主题与 WCAG 可读性**
     - *原因*：用户若选了深蓝、纯黑或高饱和荧光色作为背景/文字，在 LWT 暗黑背景（`#0b1220` / `#0d1526`）下会导致文字不可读，甚至破坏整体 UI 一致性。
     - *对策*：**限定预设语义色板（8~10 种经过暗黑背景对比度校验的 Token）**，如 `cyan`（赛博青）、`emerald`（翡翠绿）、`amber`（琥珀橙）、`violet`（星云紫）、`rose`（玫瑰红）、`sky`（天蓝）、`fuchsia`（品红）、`slate`（中性灰）。
     - *渲染方式*：色板仅作用于**卡片左侧 3px 强调边框（Accent Stripe）+ 图标容器微弱底色/边框 + 分组徽章**，不覆盖状态徽章（运行中=绿、崩溃=红、降级=琥珀），**严禁颜色语义与系统健康状态混淆**。
  2. **缺陷 B：XSS / CSS 注入风险**
     - *对策*：后端持久化时白名单校验 `colorToken`（仅允许预设枚举键），前端通过静态映射表转为 Tailwind 类名，禁止拼接任意内联 `style` 或用户输入 CSS。

### 2.4 功能 4：优化工具调用的其他方案（快速面板 / Command Palette）

针对高频工具调用，单纯优化 `#/plugins` 页面仍有局限（用户可能在 `#/terminal`、`#/files` 或 `#/system` 页面工作）。建议引入两级联动方案：

1. **全局命令面板（Global Command Palette，`Ctrl+K` / `Cmd+K`）—— 首选核心方案**
   - **定位**：挂载在 [`AppLayout.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/AppLayout.js) 顶层，在系统**任意页面**按下 `Ctrl+K`（macOS `Cmd+K`）或点击顶部导航栏搜索按钮即可呼出。
   - **能力**：
     - 模糊检索所有插件（名称、ID、自定义别名、描述、自定义分组）、插件内置 `customActions`、常用系统路由（Web 终端、文件管理、系统监控等）。
     - **Frecency 排序（频率 + 最近使用）**：空输入时优先展示「⭐ 收藏」与「🕒 最近调用」的工具，实现 `Ctrl+K → Enter` 毫秒级直达。
     - **键盘全闭环**：`↑`/`↓` 选择，`Enter` 直接执行默认动作/打开 Webview，`Tab` 或 `→` 展开该插件的二级动作菜单（启动/停止/重启/日志/透明互调），`Esc` 瞬时关闭。
2. **常用工具快速启动抽屉 / 顶栏固定位（Quick-Launch Dock）**
   - 将用户标记为 **「固定到快速栏 (`pinToDock`)」** 的 3~6 个核心插件（如 `disk-explorer`、`mcp-bridge`、`lxc-manager`）呈现在顶部导航栏右侧快捷下拉或悬浮侧边微条中，单次点击即可直接唤起其 `PluginWebviewModal` 或 `PluginActionModal`，无需离开当前工作页面。

---

## 3. 业界主流方案对比与开源库调研

### 3.1 业界主流产品对比

| 参考产品 | 视图与密度设计 | 分组与个性化 | 快速调用机制 | 对 LWT 的借鉴价值 |
| :--- | :--- | :--- | :--- | :--- |
| **Portainer** | 高密度 **Table List** 为主，单行集成状态、端口映射与启停/日志/Console 快捷按钮 | 依赖 Stack / Tag 过滤，偏重工程化 | 顶部环境切换与列表内联图标 | **高**：`list` 视图应直接借鉴其单行信息密度与内联操作列设计 |
| **CasaOS / Homarr** | 轻量**瓷砖网格**，支持拖拽排序与分类折叠 | 支持自定义文件夹/分组、自定义图标与颜色主题 | 首页即启动器，点击瓷砖直达应用 | **高**：`compact` 瓷砖视图与自定义分组/色板模型高度契合 |
| **1Panel** | 卡片/列表切换，已安装应用支持置顶与状态快筛 | 按应用分类分组，支持常用标记 | 侧边栏快捷入口 | **中**：验证了运维面板中“标准卡片 + 紧凑列表”双模切换的必要性 |
| **VS Code / Raycast / Linear** | 极简暗黑高对比度列表，快捷键提示右对齐 | 扩展分类 + 启用状态分组 | **`Cmd+K` 命令面板** + Frecency 算法 + 二级 Action 面板 | **极高**：LWT 的全局工具调用体验应直接对标 Raycast/Linear 的 `Ctrl+K` 契约 |

### 3.2 开源库调研与选型评估（结合 LWT 零构建 + 内网 `vendor/` 约束）

LWT 前端采用 **纯原生 ESM（`importmap`）+ 零构建工具 + 全量 `vendor/` 本地自托管**（参见 [`index.html`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/index.html)），所有第三方库必须无构建依赖且体积可控：

| 能力领域 | 候选开源库 | 体积与 ESM 兼容性 | 自研原生替代方案对比 | 选型建议 |
| :--- | :--- | :--- | :--- | :--- |
| **模糊检索** | **Fuse.js** (`fuse.mjs`) | ~6.5 KB (gzip)，纯 ESM 零依赖 | 自研轻量多维评分器（支持前缀精确加权、空格分词、拼音首字母/缩写子序列匹配，约 80 行纯 JS） | **可选复用 `Fuse.js` 或自研**。若需容错拼写（typo-tolerant），可引入单文件 `fuse.esm.min.js` 至 `vendor/`；若仅需精确+缩写+Frecency 排序，自研 80 行零依赖评分器更可控 |
| **命令面板** | **ninja-keys** | ~30+ KB（依赖 `lit` Web Component，默认依赖 Material Icons 字体） | 基于系统已有 Vue 3 + Tailwind CSS + `style.css` 暗黑主题编写 `<CommandPalette>` 组件（约 220 行） | **强烈建议自研**。`ninja-keys` 引入 `lit` 且字体图标在内网环境易缺失，自研 Vue 组件可 100% 复用 `FE-THEME-FORM-CONTROL-DARK` 样式与内部组件事件（直接打开 `PluginWebviewModal` 等） |
| **拖拽排序** | **SortableJS** (`sortable.esm.js`) | ~10 KB (gzip)，零依赖 ESM | 原生 HTML5 Drag & Drop API + 键盘/按钮微调（上移/下移/移至分组） | **按需引入或原生 DnD**。Phase 1-2 先用原生 HTML5 DnD + 快捷分组选择器，无障碍且零包体积增量；若后续需要跨分组丝滑动画再引入 `SortableJS` |
| **长列表性能** | `@tanstack/vue-virtual` | 需打包或复杂 ESM 适配 | 复用系统已有 [`PaginationBar.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/PaginationBar.js) + CSS `content-visibility: auto` | **复用现有组件**。个人/团队服务器插件规模通常在 10~150 个之间，CSS `content-visibility: auto` + 现有 `PaginationBar.js` 即可达到 60fps，无需虚拟滚动库 |

---

## 4. 当前系统基础设施复用与门禁约束盘点

在动手设计前，必须对齐系统现有的可复用资产与硬性门禁（[`frontend-gate.cjs`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs)）：

### 4.1 可直接复用的现有基础设施
1. **前端策略与状态机骨架**：
   - [`pluginFilterStrategies.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginFilterStrategies.js)：已实现 `CompositePluginFilter` 管道，可直接扩展 `FavoriteFilterStrategy`、`CustomGroupFilterStrategy` 与排序管道。
   - [`pluginStateMachine.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginStateMachine.js)：已统一封装 `PluginStateMachine`（启停重启守卫、运行时元数据、状态徽章），新视图（紧凑卡、列表行、命令面板）**直接复用**，无需重复判断状态。
   - [`pluginUrlResolver.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginUrlResolver.js)：所有新视图与命令面板的网关/Webview 跳转均复用 `PluginUrlResolver`。
   - [`PaginationBar.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/PaginationBar.js)：列表视图超过阈值时直接复用分页器。
2. **后端持久化与 AOT 基础设施**：
   - [`DbSetup.cs`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.Infrastructure/Shared/Persistence/DbSetup.cs) & [`GroupStore.cs`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.Infrastructure/Shared/Persistence/GroupStore.cs)：系统已内置 SQLite + `[DapperAot]` 编译期 SQL 映射，且 `command_group` 表已通过 `GroupBizType` 枚举支持多业务分组。
   - [`PluginJsonContext.cs`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginJsonContext.cs)：Native AOT 下所有新增 DTO 均需注册进 JsonSerializerContext，路径清晰。

### 4.2 必须遵守的架构门禁红线
1. **`FE-STORAGE`（关键约束）**：`localStorage` / `sessionStorage` **仅允许出现在 `api/client.js` 与 `store/auth.js`**。因此视图模式、收藏、自定义分组、颜色偏好**禁止在组件内直接读写 `localStorage`**，必须统一持久化至后端 SQLite（同时具备跨设备/跨浏览器同步优势）。
2. **`FE-FILE-SIZE-LIMIT`**：非 View 文件限制 **≤ 400 行**，View 文件 ≤ 2000 行。新增的视图渲染器、分组管理器、命令面板必须拆分为独立小组件。
3. **`FE-CONTAINER-HEIGHT-LIMIT`**：列表容器必须具有逻辑高度约束（`max-h-*`、`flex-1 min-h-0 + overflow-y-auto` 或分页适配器）。
4. **`FE-API-OWNERSHIP` & `FE-NO-FETCH`**：所有新 API 路径必须集中在 [`config.js`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/config.js)，请求通过 `http()` 发出。
5. **`FE-THEME-FORM-CONTROL-DARK`**：新增的分组输入框、颜色选择器、命令面板搜索框必须显式配置暗黑样式类。

---

## 5. 设计模式深度优化架构

为了避免 `PluginsView.js` 沦为臃肿的“上帝组件”（当前已 705 行），建议全面采用 **策略模式 + 适配器模式 + 状态机 + 装饰器** 进行解耦：

```mermaid
flowchart LR
    Raw["PluginInstanceDto[]<br/>(后端运行时事实)"] --> Decorate["PluginPreferenceDecorator<br/>(叠加 SQLite 收藏/分组/色板/别名)"]
    Prefs["PluginUserPrefs<br/>(SQLite 持久化)"] --> Decorate
    Decorate --> Filter["CompositePluginFilter<br/>(策略模式: 原有6维 + 收藏 + 分组)"]
    Filter --> Sort["PluginSortPipeline<br/>(策略模式: 收藏置顶 / Frecency / 名称)"]
    Sort --> GroupAdapt["PluginGroupAdapter<br/>(适配器: 平铺模式 vs 分组折叠聚合)"]
    GroupAdapt --> ViewStrat{"ViewModeStrategy<br/>(视图策略分发)"}
    ViewStrat -->|card| CardComp["PluginCard.js"]
    ViewStrat -->|compact| CompactComp["PluginCompactCard.js"]
    ViewStrat -->|list| ListComp["PluginListRow.js"]
```

### 5.1 策略模式 (Strategy Pattern)
1. **视图渲染策略（`VIEW_MODE_STRATEGIES`）**：
   - 定义统一配置表：每种视图模式（`card`、`compact`、`list`）声明对应的容器网格类名（`containerClass`）、子组件（`component`）以及默认密度参数。`PluginsView.js` 只需通过 `<component :is="activeViewStrategy.component" ... />` 动态挂载，彻底消除模板中 `v-if / v-else-if` 的三份重复事件绑定代码。
2. **排序与 Frecency 评分策略（`SortStrategy`）**：
   - `DefaultSortStrategy`：收藏置顶 → 运行中优先 → 名称排序。
   - `FrecencySortStrategy`：基于后端/内存记录的 `lastUsedAt`（时间衰减）与 `useCount` 计算得分：
     $$\text{Score} = \text{isFavorite} \times 1000 + \frac{\text{useCount}}{1 + \Delta t_{\text{hours}} \times 0.1}$$
   - `NameSortStrategy` / `StateSortStrategy`：按字母或健康状态聚类。
3. **扩展过滤策略**：
   - 在 `pluginFilterStrategies.js` 中无缝追加 `FavoriteFilterStrategy` 与 `CustomGroupFilterStrategy`，与现有 6 大正交维度（Profile、Lifecycle、Protocol、Category、State、Keyword）完全兼容。

### 5.2 适配器模式 (Adapter Pattern)
1. **视觉主题适配器（`PluginVisualAdapter`）**：
   - 将“插件静态 `manifest.icon` + 用户自定义 `colorToken / customIcon / alias` + `PluginStateMachine` 状态”统一适配为标准化的视觉描述符：
     `{ displayName, icon, accentBorderClass, iconBgClass, badgeClass, groupBadge }`。
   - 无论上层是标准卡片、紧凑瓷砖还是命令面板条目，均消费同一适配结果，杜绝样式散落硬编码。
2. **命令面板多源适配器（`CommandPaletteSourceAdapter`）**：
   - 将异构的系统能力统一适配为标准的 `CommandItem` 契约 `{ id, section, title, subtitle, keywords, icon, colorClass, execute(), subActions[] }`：
     - **插件适配器**：将每个插件适配为可搜索项，默认动作按优先级自动绑定（`hasWebview ? openWebview : (isServiceLike ? toggleStart : executeDefault)`），`subActions` 映射启停/日志/KV/调用。
     - **路由导航适配器**：复用 `AppLayout.js` 的 `NAV_GROUPS`，支持 `Ctrl+K` 跨页面秒级跳转（如输入 `ter` → 跳转 Web 终端）。
     - **快捷指令适配器**：可选接入常用 `Commands` 列表。

### 5.3 有限状态机 (Finite State Machine)
- **命令面板交互状态机（`PaletteFSM`）**：
  - 状态：`CLOSED` ⇄ `ROOT_SEARCH` ⇄ `PLUGIN_SUB_ACTIONS`（二级动作子菜单）。
  - 转移规则：`Ctrl+K` 在 `CLOSED` 与 `ROOT_SEARCH` 间切换；在选中插件后按 `Tab` / `→` 进入 `PLUGIN_SUB_ACTIONS`；按 `Backspace`（输入为空时）或 `Esc` 回退上一级或关闭。
- 与现有 `PluginStateMachine` 协同：命令面板内展示的“启动/停止/重启”二级动作严格受 `PluginStateMachine.canStart/canStop/canRestart` 守卫，保证状态一致性。

---

## 6. 具体落地方案设计

### 6.1 数据模型与 SQLite 存储设计（后端）

在 [`DbSetup.cs`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.Infrastructure/Shared/Persistence/DbSetup.cs) 中新增两张轻量表（或扩展 `GroupBizType` 复用 `command_group` 并新增偏好表）：

1. **`plugin_group`（自定义分组表）**：
   - `id` (TEXT PK), `name` (TEXT UNIQUE), `color_token` (TEXT, 默认 `'cyan'`), `icon` (TEXT, 默认 `'📁'`), `sort_order` (INTEGER), `is_collapsed` (INTEGER, 默认 0), `created_at` (TEXT)
2. **`plugin_user_pref`（插件个性化偏好表）**：
   - `plugin_id` (TEXT PK), `group_id` (TEXT NULL), `is_favorite` (INTEGER, 默认 0), `pin_to_dock` (INTEGER, 默认 0), `color_token` (TEXT NULL), `custom_icon` (TEXT NULL), `alias` (TEXT NULL), `sort_order` (INTEGER, 默认 0), `use_count` (INTEGER, 默认 0), `last_used_at` (TEXT NULL)
3. **`workspace_ui_pref`（全局/页面 UI 偏好键值表）**：
   - `pref_key` (TEXT PK, 如 `'plugins.viewMode'`, `'plugins.sortMode'`), `pref_value` (TEXT), `updated_at` (TEXT)

**REST API 契约扩展（`PluginsController` + `config.js`）**：
- `GET /api/Plugins/Preferences`：一次性返回所有分组、插件个性化映射及 UI 视图偏好（体积 < 5KB，可与 `GET /api/Plugins` 并行加载，不耦合插件进程探活延迟）。
- `PUT /api/Plugins/Preferences/Ui`：更新视图模式（`card`/`compact`/`list`）、排序模式等。
- `PUT /api/Plugins/{id}/Preference`：更新单个插件的收藏、分组、预设色板、自定义别名或 Dock 固定状态。
- `POST /api/Plugins/{id}/TrackUsage`：轻量异步埋点（Fire-and-Forget），递增 `use_count` 与 `last_used_at` 驱动 Frecency 排序。
- `POST/PUT/DELETE /api/Plugins/Groups`：自定义分组 CRUD。

### 6.2 性能与边界保障
1. **渲染性能优化**：
   - 插件列表容器启用 CSS `content-visibility: auto; contain-intrinsic-size: 280px;` 降低屏外卡片重排开销。
   - 视图切换（`card` ↔ `compact` ↔ `list`）纯前端响应式切换，**不重新请求后端插件探活接口**。
   - `PluginVisualAdapter` 计算结果使用 `computed` 缓存，仅在插件列表或偏好字典变化时重算。
2. **命令面板性能预算**：
   - 仅在面板打开时绑定键盘上下键监听与计算匹配结果；对 20~200 个插件执行纯内存子串/分词评分耗时 `< 1ms`，无需 Web Worker。

---

## 7. 分阶段实施路线图 (Phased Rollout)

| 阶段 | 核心交付内容 | 预期收益 | 风险等级 |
| :--- | :--- | :--- | :--- |
| **Phase 1：多视图与收藏置顶** | 1. 后端新增 `plugin_user_pref` & `workspace_ui_pref` 表与偏好 API<br>2. 前端引入 `ViewModeStrategy`，新增 **紧凑瓷砖 (`compact`)** 与 **高密度列表 (`list`)** 视图<br>3. 支持 ⭐ 收藏置顶与一键“仅看收藏” | 单屏可视工具数提升 **3~4 倍**，彻底解决大屏翻找痛点；合规通过 `FE-STORAGE` | 低 |
| **Phase 2：自定义分组与视觉色板** | 1. 后端新增 `plugin_group` CRUD<br>2. 前端新增分组管理弹窗、分组折叠视图与快捷归组菜单<br>3. 上线 `PluginVisualAdapter` 与 8 色暗黑安全语义色板、别名自定义 | 建立用户专属运维工作区与强视觉锚点，且不污染 `plugin.json` | 低-中 |
| **Phase 3：全局快速调用体系** | 1. 在 `AppLayout.js` 挂载全局 `<CommandPalette>`（`Ctrl+K` / `Cmd+K`）与 `CommandPaletteSourceAdapter`<br>2. 接入 Frecency 排序与 `TrackUsage` 埋点<br>3. 顶栏增加固定工具 Quick-Launch 下拉位 | 实现跨页面 **2 次按键内直达任意工具或动作**，工具调用效率质变 | 中 |
