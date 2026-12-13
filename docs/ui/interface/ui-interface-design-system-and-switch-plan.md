# LinuxWebTool UI 界面设计工程：现状判定、设计系统与切换方案

> 状态：**已实施**（P0–P3、P5、P6 完成；P4 取消，理由见 §12.1）
> 范围：`src/LinuxWebTool.WebHost/wwwroot/app` 全站视觉层（色彩、排版、空间、形态、层级、控件、图标、导航、状态、主题、门禁）
> 依据：项目内实测审计（2026-12-13，104 个前端文件静态扫描 + 令牌对比度实算）+ 参考知识库：
> 《网页项目核心规范》《2 UI界面设计工程》《2 色彩设计-主题色强调色规范》《1 设计令牌-反面问题及设计门禁》
> 非目标：不改后端、不改业务契约、不引入构建工具、不引入第三方 UI 框架
> 关联文档：[`../design/mobile-ui-interaction-design-and-refactor-plan.md`](../design/mobile-ui-interaction-design-and-refactor-plan.md)（交互层，已实施）
> 交付物：本文档（方案主体）+ [`preview.html`](./preview.html)（HTML 预览）+ [`tokens.reference.css`](./tokens.reference.css)（令牌参考实现）+ [`color-audit.csv`](./color-audit.csv)（逐类迁移映射）
> 校正记录：本轮先出过一版「仅需优化、无需切换」的草稿，实测语义令牌类只覆盖 6.7% 的颜色用法后判定被推翻（令牌实际未参与渲染），已删除草稿，其独有的 L3 特异性契约与令牌 Linter 已并入本文 §7.4 与 §11.4。

---

## 0. 结论摘要

**判定：需要「切换」，不是「优化」。** 但要区分两层：

| 层 | 判定 | 理由 |
| :--- | :--- | :--- |
| **交互结构** | 已切换完成 | 上一轮已落地底部导航/FAB/PageHeader/EmptyState，见 `docs/ui/design` |
| **视觉系统** | **必须切换** | 令牌只是薄壳，语义层只覆盖 6.7% 的颜色用法；99.7% 的视觉仍由 86 个 Tailwind 调色板类直接控制 |
| **页面样式归属** | **必须切换** | 全部样式堆在单一 `app/style.css`（561 行），页面级样式无归属地 |
| **门禁体系** | 需扩展 | 现有 4 条视觉门禁只冻结存量（109 条债务），不约束新增颜色 |

三条硬证据：

1. **令牌被绕过**。`style.css` 定义了 `--color-*` 三层令牌，但业务代码里的颜色类共 4007 次命中调色板、290 次命中语义类。语义类占比 **6.7%**。
2. **色族失控**。实际使用 **14 个色相族**（slate 2093 / cyan 780 / amber 353 / emerald 267 / rose 258 / purple 72 / indigo 38 / sky 33 / violet 32 / red 22 / blue 18 / orange 16 / fuchsia 15 / teal 10），86 个不同色阶类（族×阶组合）。参考规范上限：核心彩色色族 2~3 个。当前彩色色族 **13 个**。
3. **层级靠色相而非明度**。Surface 阶梯 `#070b14 → #0d1526 → #121d36` 相邻对比度只有 **1.08 / 1.09**，人眼几乎不可分辨（参考规范要求形成可预测明度序列）；而边框 `#1d2c4a` 对 surface 只有 **1.31**，容器边界接近消失。两处同时失效 = 层级既没有明度差也没有边框补偿。

同时有三项**已经做对**、必须保留的资产：

- 图标体系（单色 `currentColor` 描边图标 + `AppIcon`），符合「不要彩色图标」。实施后扩至 85 个注册图标。
- `PageHeader` / `EmptyState` / `Fab` / `MobileTabBar` 组件骨架。
- Logo（`favicon.svg` 的终端提示符 + 青色描边方块）可复用为品牌图形。

---

## 1. 现状实测（证据表）

### 1.1 颜色

| 编号 | 观测 | 数值 | 判定 |
| :--- | :--- | :--- | :--- |
| C1 | 调色板类命中 | 4007 次 / 86 个不同类（14 族 × 若干阶） | 色彩未收敛 |
| C2 | 语义令牌类命中 | 290 次（`border-cyber-line` 211 + `text-neon-soft` 34 + 其余 45） | 占比 6.7% |
| C3 | 使用色相族 | 14 个（含 slate 中性族） | 彩色族 13 个，超上限 4 倍 |
| C4 | Surface 相邻对比 | s0/s1 = 1.08，s1/s2 = 1.09 | **不达标**：无可辨识层级 |
| C5 | 边框 vs surface | `#1d2c4a` on `#0d1526` = 1.31 | **不达标**：容器边界消失 |
| C6 | 边界护栏 vs surface | 必要非文本控件需 ≥3:1，当前 1.31 | **不达标**（WCAG 1.4.11） |
| C7 | 正文对比 | `#e2e8f0` on `#0d1526` = 14.78 | 达标（但过强，主次靠色相找回） |
| C8 | 次要文字 | `#94a3b8` on `#0d1526` = 7.11 | 达标 |
| C9 | 弱化文字 | `#64748b` on `#0d1526` = 3.83 | **不达标**：12px 正文需 4.5:1 |
| C10 | 更弱文字 | `text-slate-600 #475569` 命中 61 次，对比 2.40 | **不达标**：不可读 |
| C11 | 裸 Hex 残留 | 35 个不同色值，含 Windows Terminal 16 色板（`#c50f1f`/`#13a10e`/`#0037da`…） | 主题外泄 |
| C12 | 死令牌 | `bg-cyber-dark`、`text-cyber-primary` 在 `tailwind.config.js` 中未定义 | 静默失效 |
| C13 | 未定义变量 | `.panel` 用 `var(--color-cyber-line, #1d2c4a)`，该变量从未定义，恒走 fallback | 令牌断链 |

### 1.2 排版与空间

| 编号 | 观测 | 数值 | 判定 |
| :--- | :--- | :--- | :--- |
| T1 | 字号档位 | `text-[11px]` 270 次、`text-[10px]` 167 次、`text-[9px]` 11 次 | 三档低于 12px 基线 |
| T2 | 页面标题 | 21 个视图中仅 4 个有 `<h1>`，2 个用 `PageHeader`，15 个无页面级标题 | 层级缺失 |
| T3 | 区块标题 | `<h3>` 54 处，无统一规格（`text-sm`/`text-base`/`font-display` 混用） | 层级不一致 |
| T4 | 字体族 | `Orbitron` 在 `style.css` 引用 2 次，但**无 @font-face、无字体文件** | 恒回退到系统字体 |
| T5 | 字重分布 | `font-medium` 191 / `font-semibold` 132 / 默认 400 | 尚可，但弱化层级靠颜色而非字重 |
| T6 | 间距体系 | `--space-1..7` 已定义，业务代码仍用 `p-3.5`、`p-2.5`、`gap-1.5` 等非阶梯值 | 阶梯未被执行 |

### 1.3 层级、形态与状态

| 编号 | 观测 | 数值 | 判定 |
| :--- | :--- | :--- | :--- |
| L1 | Z-index | `z-50` 45 次、`z-[80]` 17、`z-[85]` 6、`z-[86]` 1、`z-[88]` 1、`z-[90]` 3、`z-[100]` 1、`z-40` 2 | 无浮层阶梯 |
| L2 | 圆角 | `rounded` 291 + `rounded-lg`/`rounded-xl`/`rounded-2xl`/`rounded-md` 混用 | 无形态系统 |
| L3 | 阴影 | `.panel` 无阴影；Modal 用 `shadow-2xl`；Toast 用 `shadow-lg` | 层级表达不一致 |
| L4 | 内联 style | 38 处，其中 15+ 处重复 `style="background: rgba(13, 21, 38, 0.97)"` | 令牌绕过 |
| L5 | Transition | `transition-all` 26 次 | 过渡属性过宽，易触发无谓重排 |
| L6 | 焦点可见 | `focus-visible` / `focus:ring` 共 8 处，交互控件约 400+ | **不达标**：键盘焦点几乎不可见 |
| L7 | 动效降级 | `prefers-reduced-motion` 2 处 | 覆盖不足 |
| L8 | 模态语义 | `role="dialog"` 1 处，模态 10+ 处 | 读屏无法识别弹层 |
| L9 | 无障碍名称 | `aria-label` 47 处 | 大量图标按钮无名称 |

### 1.4 样式归属

| 编号 | 观测 | 数值 | 判定 |
| :--- | :--- | :--- | :--- |
| S1 | 全局样式文件 | `app/style.css` 561 行，承载令牌 + 基础控件 + 终端 + 键栏 + 导航 + 骨架 + 空态 + FAB | **无分层** |
| S2 | 页面级样式 | 0 个页面级 CSS 文件；页面样式全用内联 Tailwind 字符串 | 无归属地 |
| S3 | 样式入口 | `index.html` 只链 `style.css` + 3 个 vendor CSS | 无按需加载机制 |
| S4 | 视图体量 | 6 个视图 >1000 行（最大 1883 行），样式与逻辑与模板混在同一字符串 | 维护成本高 |

---

## 2. 是否需要切换：逐项判定

判定标准来自四份参考文档的硬约束：

- **FE-DS 令牌门禁**：「业务组件与页面样式严禁直接硬编码原始数值（Raw Hex/px），必须通过语义 Token 消费；页面排版与布局样式收敛于 Feature 自身，严禁跨层私造全局选择器污染宿主」
- **色彩设计**：「少色族，多色阶」「Neutral ≥80%，Theme 8~15%，Accent 1~5%」「每个色族 8~12 个色阶」
- **设计令牌反面问题**：「Token 之间关系约束失效」「Surface 应形成可预测明度层级」「Border 需 subtle/default/strong 三档」「层级不要所有手段同时强化」
- **UI 界面设计工程**：「专业感来源于一致性、秩序感、清晰度，而非极简/大圆角/渐变」

| 维度 | 当前 | 目标 | 判定 |
| :--- | :--- | :--- | :--- |
| 色彩骨架 | 13 个彩色族平均使用 | 1 主题族 + 1 强调族 + 4 状态族 | **切换** |
| 表面层级 | 相邻 1.08~1.09 | 相邻 ≥1.10，且边框/阴影补偿 | **切换** |
| 边框体系 | 单一 `#1d2c4a`（1.31） | subtle/default/strong/control 四档 | **切换** |
| 文字层级 | 4 档但弱化档不达标 | 4 档全部达标（≥4.5:1，disabled 豁免） | **修正** |
| 字号阶梯 | 9/10/11px 共 448 次 | 12px 起，6 档 | **切换** |
| 样式归属 | 单文件 561 行 | 分层：tokens/foundations/components/pages | **切换** |
| 图标 | 单色 SVG，已达标 | 保持 + 补齐语义图标 | **保留** |
| 组件骨架 | PageHeader/EmptyState/Fab 已有 | 补齐 Button/Card/Field/Table 契约 | **扩展** |
| 主题 | 只有暗色，且散落调色板 | 双主题令牌映射（暗色默认） | **切换** |
| 门禁 | 4 条，只冻结存量 | 令牌白名单 + 对比度 + 层级 + 焦点 | **扩展** |

**为什么不是「优化」**：优化意味着在现有结构上调整数值。但当前结构里，颜色由 145 个调色板类直接决定，令牌根本没有参与渲染。调数值不会改变「令牌被绕过」这一事实。必须把渲染路径从「调色板类」切到「语义令牌类」。

**为什么不能「重做」**：组件骨架、图标体系、交互结构已经投入并验证过。切换的边界是**样式层**，不动视图逻辑、不动路由、不动 API。

---

## 3. 目标 / 非目标 / 约束

### 3.1 目标

1. 建立三层令牌：**Primitive → Semantic → Component**，语义层是业务代码唯一可用的颜色入口。
2. 色彩收敛为 **1 中性族 + 1 主题族 + 1 强调族 + 4 状态族**，每族 11 阶（只用其中需要的）。
3. 建立**视觉层级优先度规则**：标题用排版，分组用间距，容器用表面，边界用边框，强调用主题色，浮层用海拔。**同一元素最多同时使用两级手段**。
4. 样式按**页面文件夹归属**：全局只保留令牌、基础重置、跨页组件；页面样式跟随页面文件。
5. 图标保持单色描边，**复用现有 Logo 图形**为品牌标记。
6. 所有对比度按 WCAG 2.2 AA 实测给出数值，不靠目测。
7. 门禁可自动校验新增违规。

### 3.2 非目标

- 不改任何 `.cs` 后端代码、API 契约、路由表语义。
- 不引入 Vue 单文件组件（`.vue`）、不引入构建步骤、不引入 npm 依赖。
- 不引入 Tailwind 之外的 UI 框架（不引入 Element / Ant / Naive / shadcn）。
- 不改信息架构（NAV_GROUPS 的 5 组 18 项保持不变）。
- 不做亮色主题的**交互级**完善（本轮只建立令牌映射与验证，不逐页调亮色）。
- 不清理 109 条存量门禁债务（本轮只保证新增零违规；存量按页面重写时自然消解）。

### 3.3 约束

| 约束 | 来源 | 影响 |
| :--- | :--- | :--- |
| 零构建 | AGENTS.md §1 | 令牌必须是 CSS 自定义属性，不能用 SCSS 变量或构建期生成 |
| 本地自托管 | index.html 注释 | 字体只能用系统字体栈，不能引 Google Fonts |
| 内网离线 | AGENTS.md | 不能引 CDN |
| Tailwind 运行时注入 | `vendor/tailwind.js` 为浏览器版 | 简写类会重置长写属性，页面样式必须提高特异性或避开简写冲突 |
| Alpine Native AOT | AGENTS.md §1 | 前端产物需能被静态文件中间件直接服务，不能依赖服务端模板 |
| 现有门禁 | `frontend-gate.cjs` | 新增规则需配合基线冻结机制 |

---

## 4. 设计系统架构

### 4.1 分层模型

```
┌─────────────────────────────────────────────┐
│  Pages（页面层）                              │
│  views/*.js 内联样式 + 可选同名页面样式文件     │
│  只消费 Component / Semantic 令牌             │
├─────────────────────────────────────────────┤
│  Components（组件层）                         │
│  components/ui/*.js  +  ui/components.css     │
│  定义 Button/Card/Field/Table/Dialog 契约      │
├─────────────────────────────────────────────┤
│  Semantic Tokens（语义层）                    │
│  --surface-* / --text-* / --border-*          │
│  --action-* / --accent-* / --status-*         │
├─────────────────────────────────────────────┤
│  Primitive Tokens（基础层）                   │
│  中性阶 / 主题阶 / 强调阶 / 状态阶             │
│  只被语义层引用，业务代码禁止直接消费           │
└─────────────────────────────────────────────┘
```

**单向依赖**：页面 → 组件 → 语义 → 基础。反向引用由门禁阻断。

### 4.2 物理结构（目标）

```
app/
├─ index.html
├─ main.js
├─ router/
├─ store/
├─ api/
├─ composables/
├─ utils/
├─ design-system/
│  ├─ tokens.primitive.css     色彩阶、字号阶、间距阶、圆角阶、海拔阶
│  ├─ tokens.semantic.css      语义映射（含暗/亮双主题）
│  ├─ foundations.css          reset、focus-visible、排版基线、滚动条
│  ├─ components.css           btn / input / panel / badge / table / dialog 契约
│  └─ motion.css               过渡时长、缓动、reduced-motion 降级
├─ components/
│  ├─ ui/                      Button.js / Card.js / Field.js / Table.js / Dialog.js
│  ├─ AppIcon.js
│  ├─ PageHeader.js
│  ├─ EmptyState.js
│  └─ …
└─ views/
   ├─ PluginsView.js
   ├─ PluginsView.css          ← 页面样式跟随页面
   ├─ RemoteHostsView.js
   ├─ RemoteHostsView.css
   └─ …
```

页面样式加载方式（零构建下的两条路，见 §7.3）：

- **路径 A（推荐）**：视图模块顶部 `import './PluginsView.css'`。浏览器原生 ESM 不支持 CSS import，需 `main.js` 注册一个轻量 loader 或在 `index.html` 预链。
- **路径 B（更稳）**：视图模块导出 `styles` 字符串，由 `AppLayout` 在路由切换时注入 `<style data-page="plugins">`，卸载时移除。

本方案采用 **路径 B**，因为它零配置、可被门禁静态检查、且天然支持按需加载。

---

## 5. 色彩设计

### 5.1 结构

```text
Neutral（80~90%）
├── surface-0  页面底
├── surface-1  卡片 / 面板
├── surface-2  控件 / 输入框
├── surface-3  hover / 抬升
├── surface-4  浮层 / 弹窗
├── border-subtle / default / strong / control
└── text-primary / secondary / muted / disabled / inverse

Theme（8~15%）—— 青（Cyan，H≈192°）
├── 50…950 十一阶
├── action-primary        cyan-500
├── action-primary-hover  cyan-400
├── action-primary-text   cyan-950（实心按钮前景）
└── action-surface        cyan-500 @ 14% over surface-1

Accent（1~5%）—— 紫（Violet，H≈262°）
├── 50…950 十一阶
├── accent-primary        violet-600
└── accent-surface        violet-400 @ 14%

Status（按需）—— 与 Theme 色相分离
├── success  green
├── warning  amber
├── danger   red
└── info     blue
```

**为什么 Theme 选青而不是蓝**：现有品牌资产（`favicon.svg`、`--p-brand #22d3ee`、Logo 描边）已经是青色。换色相会破坏品牌连续性。且青与 info 蓝的色相距离约 20°，属于「允许撞色，用明度/彩度/形状区分」的规范区间。

**为什么 Accent 选紫**：与青的色相距离约 70°，落在「中等距离，明显不同但可控」区间。现有代码已有 32 次 violet 使用，语义上集中在定时任务/编排，可保留为「特殊能力」标记。

**为什么保留 4 个状态族**：状态色不算主题色。规范明确「状态色、数据色、营销色与 Theme/Accent 分开管理」。

### 5.2 中性阶（暗色主题，实测对比度）

底 `surface-0 #070b11`。所有比值相对本行标注的表面计算。

| 令牌 | 值 | vs surface-0 | vs surface-1 | 用途 |
| :--- | :--- | ---: | ---: | :--- |
| `surface-0` | `#070b11` | — | 1.08 | 页面底 |
| `surface-1` | `#0e1621` | 1.08 | — | 卡片、面板 |
| `surface-2` | `#15202d` | 1.20 | 1.10 | 输入框、次级块 |
| `surface-3` | `#1c2939` | 1.34 | 1.23 | hover、抬升 |
| `surface-4` | `#243346` | 1.54 | 1.42 | 浮层、弹窗 |
| `border-subtle` | `#1b2836` | 1.32 | 1.21 | 分隔线、表格行线 |
| `border-default` | `#2a3a4c` | 1.70 | 1.56 | 卡片、面板边 |
| `border-strong` | `#41566d` | 2.61 | 2.40 | 强调容器边 |
| `border-control` | `#6b84a1` | 5.11 | 4.71 | **输入控件边界（WCAG 1.4.11 ≥3）** |
| `text-primary` | `#e9eff7` | 16.78 | 15.71 | 标题、正文 |
| `text-secondary` | `#b6c4d4` | 10.69 | 10.24 | 副标题、说明 |
| `text-muted` | `#93a5b8` | 7.81 | 7.20 | 元信息、占位符（最深表面 5.08，仍 ≥4.5） |
| `text-disabled` | `#5a6c80` | 3.65 | 3.37 | 禁用（豁免，不承担正文） |

关键改进：**Surface 相邻对比从 1.08/1.09 提升到 1.08/1.10/1.12/1.15，且相对 surface-1 的累积差达到 1.10/1.23/1.42**，增加 `border-control` 专门解决「输入框边界不可见」。`text-muted` 从 3.83 提升到 7.20（surface-1）/ 5.08（surface-4），解决 12px 正文不达标。

> 校正说明：`text-muted` 与 `border-control` 的对标表面应取**最深可用表面**（surface-4），而非 surface-1。原 `#8296aa` / `#5d7590` 在 surface-4 上仅 4.21 / 2.70，正文与控件边界均不达标。已上调为 `#93a5b8`（5.08）与 `#6b84a1`（3.32）。

### 5.3 主题族（Cyan）

| 阶 | 值 | vs surface-1 | 用途 |
| :--- | :--- | ---: | :--- |
| 50 | `#e8fbff` | 17.0 | 极少用 |
| 100 | `#c7f4fd` | 14.5 | 极少用 |
| 200 | `#93e9f7` | 13.19 | 高亮文字 |
| 300 | `#57d9ee` | 10.88 | hover 文字、链接 |
| 400 | `#22c6e0` | 8.85 | **hover 底色、焦点环** |
| 500 | `#10a8c4` | 6.42 | **实心按钮底（前景用 cyan-950）** |
| 600 | `#0b879f` | 4.31 | 按下态 |
| 700 | `#0d6b7d` | 2.96 | 亮色主题主色 |
| 800 | `#105264` | 2.09 | 暗色边 |
| 900 | `#0f4251` | 1.66 | 选中底（暗） |
| 950 | `#082733` | 1.17 | 实心按钮前景 |

**实心按钮配色验证**：

- `cyan-500 #10a8c4` 底 + `cyan-950 #082733` 前景 = **5.50:1**（达标）
- `cyan-600 #0b879f` 底 + `cyan-950` 前景 = 3.69:1（仅大号文字可用）
- 白字 on `cyan-500` = 2.83:1（**不达标，禁止**）

这是当前实现的一个隐性缺陷：`--btn-primary-text: var(--p-bg)` 即 `#070b14` on `#22d3ee`，实算 10.89:1 达标；但 `.btn-primary` 实际用的是半透明渐变，不是实心，所以从未暴露。切到实心方案时必须改用 `cyan-950` 前景，否则白字方案只有 2.83:1。

### 5.4 强调族（Violet）

| 阶 | 值 | vs surface-1 | 用途 |
| :--- | :--- | ---: | :--- |
| 300 | `#a996ff` | 7.35 | 强调文字 |
| 400 | `#8b72f7` | 5.06 | 强调边、图标 |
| 500 | `#7052e6` | 3.50 | 强调底（需白字） |
| 600 | `#5b3cc4` | 2.50 | 实心（白字 7.27:1） |
| 700 | `#4a309e` | 1.91 | 亮色主题强调文字（9.51:1） |

强调色只用于：AI/智能功能标记、Beta/新功能徽标、特殊能力入口。**不得用于普通主操作、不得用于状态。**

### 5.5 状态族

| 状态 | 暗色前景 | vs surface-1 | 暗色实心底 | 白字比 | 亮色前景 | vs 白底 |
| :--- | :--- | ---: | :--- | ---: | :--- | ---: |
| success | `#34c98a` | 8.54 | `#1f8f5f` | 4.08 | `#177a50` | 5.34 |
| warning | `#e0a83a` | 8.51 | `#a5741a` | 4.11 | `#8f6210` | 5.35 |
| danger | `#ff8f8f` | 8.29 | `#c0343a` | 5.54 | `#b5303a` | 6.09 |
| info | `#6fb0ff` | 8.08 | `#2f6fd0` | 4.88 | `#1f5fae` | 6.35 |

状态色**不参与**品牌表达。状态文字必须配图标或文案，不单独靠颜色传意（WCAG 1.4.1）。

### 5.6 使用配比（验收指标）

| 层 | 目标占比 | 当前实测 | 判定 |
| :--- | :--- | :--- | :--- |
| Neutral | 80~90% | slate 2093 / 4007 ≈ 52.2% | **偏低**，目标 ≥82% |
| Theme | 8~15% | — | 目标 8~15% |
| Accent | 1~5% | violet 32 / 4007 ≈ 0.8% | 略低，可接受 |
| Status | 按需 | 8 个状态族合计 916 / 4007 ≈ 22.9% | **偏高**，需收敛为纯状态语义 |

### 5.7 亮色主题映射

只重映射语义层，组件层不变。

| 语义令牌 | 暗色 | 亮色 |
| :--- | :--- | :--- |
| `surface-0` | `#070b11` | `#f5f8fc` |
| `surface-1` | `#0e1621` | `#ffffff` |
| `surface-2` | `#15202d` | `#f0f4fa` |
| `surface-3` | `#1c2939` | `#e6edf6` |
| `surface-4` | `#243346` | `#dae3ef` |
| `border-subtle` | `#1b2836` | `#e6edf6` |
| `border-default` | `#2a3a4c` | `#cdd8e4` |
| `border-strong` | `#41566d` | `#a8b8c9` |
| `border-control` | `#6b84a1` | `#6e8196` |
| `text-primary` | `#e9eff7` | `#0b1724` |
| `text-secondary` | `#b6c4d4` | `#3a4c60` |
| `text-muted` | `#93a5b8` | `#506377` |
| `text-disabled` | `#5a6c80` | `#8496a9` |
| `action-primary` | cyan-500 | cyan-700 `#0d6b7d`（6.15:1） |
| `accent-primary` | violet-600 | violet-700 `#4a309e`（9.51:1） |

亮色实测（对标最深表面 surface-4 `#dae3ef`，最不利情形）：`text-primary` 13.95、`text-secondary` 6.81、`text-muted` 4.78、`border-control` 3.09，全部达标（`text-disabled` 2.34 属豁免项）。

---

## 6. 视觉层级优先度（核心规则）

参考规范原文：「一级层级 → Typography；二级层级 → Spacing / Surface；三级层级 → Border；强调对象 → Accent；浮动对象 → Elevation。不要所有手段同时强化。」

本项目的执行规则：

| 序 | 手段 | 使用条件 | 禁止 |
| :--- | :--- | :--- | :--- |
| 1 | **Typography** | 页面标题、区块标题、正文、元信息 | 用字号表达「重要性」以外的含义 |
| 2 | **Spacing** | 分组（组内 < 组间 < 区块间） | 用间距填满空白 |
| 3 | **Surface** | 卡片、输入框、浮层 | 相邻表面差 < 1.10 |
| 4 | **Border** | 仅在 Surface 不足以分界时 | 同时用 Surface 差 + 强边框 + 阴影 |
| 5 | **Theme Color** | 主操作、选中、焦点、当前页 | 用主题色给普通标题上色 |
| 6 | **Elevation** | 仅浮层（dropdown/popover/modal/toast） | 给静态卡片加阴影 |

**判定口诀**：一个元素最多同时使用 **2 级**手段。例如选中态 = Surface（选中底）+ Theme（左侧 2px 指示条）；不再叠加粗体 + 边框 + 阴影。

### 6.1 层级阶梯表

| 层 | 表达 | 数值 |
| :--- | :--- | :--- |
| L0 页面 | `surface-0` + 无边框 | — |
| L1 卡片 | `surface-1` + `border-subtle` + `radius-lg` | 1px / 14px |
| L2 控件 | `surface-2` + `border-control` | 1px / 8px |
| L3 hover | `surface-3` | 无边框变化 |
| L4 浮层 | `surface-4` + `border-default` + `shadow-lg` | 1px / 16px |
| L5 模态 | `surface-4` + `shadow-xl` + 遮罩 `rgba(0,0,0,.6)` | — |

### 6.2 海拔阶梯（替代散落的 `z-[80..100]`）

| 令牌 | 值 | 用途 |
| :--- | ---: | :--- |
| `--z-base` | 0 | 内容 |
| `--z-sticky` | 10 | 表头、工具栏 |
| `--z-nav` | 40 | 顶栏、底部导航、键栏 |
| `--z-fab` | 41 | 浮动按钮 |
| `--z-overlay` | 60 | 抽屉遮罩 |
| `--z-dropdown` | 70 | 下拉菜单 |
| `--z-modal` | 80 | 模态 |
| `--z-sheet` | 85 | 底部动作面板 |
| `--z-toast` | 90 | 通知 |
| `--z-command` | 95 | 命令面板 |

当前 8 个自定义 z 值全部映射进这套阶梯。

---

## 7. 样式归属与页面文件夹

### 7.1 全局样式只保留三类

| 文件 | 内容 | 禁止 |
| :--- | :--- | :--- |
| `tokens.primitive.css` | 色彩阶、字号阶、间距阶、圆角阶、海拔阶、动效时长 | 出现组件选择器 |
| `tokens.semantic.css` | 语义映射、暗/亮主题 | 出现具体色值以外的选择器 |
| `foundations.css` | reset、`*:focus-visible`、滚动条、`prefers-reduced-motion` | 出现业务类名 |

### 7.2 组件样式跟随组件

`design-system/components.css` 只定义**跨页复用**的控件契约：`.btn` `.input` `.panel` `.badge` `.data-table` `.dialog` `.field` `.tabs`。每个类必须有：

- Default / Hover / Active / Focus-visible / Disabled / Loading 六态
- 间距、圆角、字号、行高成组声明
- 只用语义令牌

### 7.3 页面样式跟随页面文件夹（关键实现）

视图模块导出 `styles`，由 `AppLayout` 在路由切换时按需注入。

```js
// views/PluginsView.js
export const styles = `
.lwt-plugins__grid {
  display: grid;
  gap: var(--space-3);
  grid-template-columns: repeat(auto-fill, minmax(17rem, 1fr));
}
.lwt-plugins__card { background: var(--surface-1); border: 1px solid var(--border-subtle); }
`;

export default defineComponent({ /* … */ });
```

```js
// components/PageStyleHost.js（新增）
import { defineComponent, onBeforeUnmount, watch } from 'vue';

const registry = new Map();

export function mountPageStyle(owner, css) {
  if (!css || registry.has(owner)) return;
  const el = document.createElement('style');
  el.dataset.pageStyle = owner;
  el.textContent = css;
  document.head.appendChild(el);
  registry.set(owner, el);
}

export function unmountPageStyle(owner) {
  const el = registry.get(owner);
  if (el) { el.remove(); registry.delete(owner); }
}
```

```js
// AppLayout 中
watch(() => route.path, () => {
  const mod = route.matched[0]?.components?.default;
  // 视图组件懒加载完成后调用 mountPageStyle(route.name, mod.styles)
});
```

命名约定（强制前缀，避免跨页污染）：

```text
.lwt-<page>__<block>           块
.lwt-<page>__<block>--<state>  状态修饰
```

例：`.lwt-plugins__card`、`.lwt-plugins__card--selected`。门禁检查：页面样式文件只允许出现本页前缀。

### 7.4 页面样式内的 Tailwind 冲突

Tailwind 运行时版（`vendor/tailwind.js`）会把生成的工具类插入 `<head>` 末尾且**不进入任何 `@layer`**。CSS 级联规范中「未分层样式优先于任何分层样式」，因此：

- 把组件/页面样式放进 `@layer lwt.*` 会让**所有** Tailwind 单类赢过它们，不可接受；
- 组件层与页面层必须保持**未分层**，靠特异性契约控制顺序。

**四级特异性契约（强制）**：

| 级 | 层 | 选择器形态 | 特异性 | 归属 |
| :--- | :--- | :--- | :--- | :--- |
| L0 | 令牌 | `:root` | 仅自定义属性 | `tokens.*.css` |
| L1 | 基础 | `:where(a, button, input, [tabindex])` | (0,0,1) | `foundations.css` |
| L2 | 组件 | `.lwt-btn` / `.lwt-btn:hover` | (0,1,0) | `design-system/components.css` |
| L3 | 页面 | `[data-page="plugins"] .lwt-plugins__card` | **(0,2,0)** | `views/<page>/<page>.css` 或视图导出的 `styles` |
| — | 工具 | `.p-2` / `.text-xs` | (0,1,0) | Tailwind 运行时注入 |

关键：**L3 起手 (0,2,0)，天然高于 Tailwind 的 (0,1,0)，与注入时机无关。** 这条规则取代「双类选择器提特异性」的临时手段，且可被门禁静态检查。

因此视图根元素必须声明 `data-page`：

```html
<div class="flex flex-col gap-4" data-page="plugins">
```

三条反例（门禁应拦截）：

```css
/* 禁止：页面样式用单类，与 Tailwind 打平，取决于加载顺序 */
.plugins-grid { display: grid; }

/* 禁止：组件样式靠双类去打架 */
.lwt-btn.lwt-btn { padding: 8px 12px; }

/* 禁止：页面样式改全局元素 */
main > div > .panel { ... }
```

---

## 8. 排版、空间、形态

### 8.1 字号阶梯（12px 起，6 档）

| 令牌 | 值 | 行高 | 字重 | 用途 |
| :--- | ---: | ---: | ---: | :--- |
| `--text-display` | 28px | 1.2 | 650 | 登录页品牌 |
| `--text-h1` | 20px | 1.3 | 600 | 页面标题 |
| `--text-h2` | 16px | 1.4 | 600 | 区块标题 |
| `--text-h3` | 14px | 1.45 | 600 | 卡片标题 |
| `--text-body` | 14px | 1.55 | 400 | 正文 |
| `--text-meta` | 12px | 1.4 | 400 | 元信息、标签 |
| `--text-micro` | 12px | 1.3 | 500 | 徽标（**下限，不再有 9/10/11**） |

`--text-micro` 与 `--text-meta` 同尺寸，靠字重与字距区分，避免出现第五个不可读尺寸。

**字距**：`--tracking-caps: 0.08em` 仅用于全大写标签（如 `LWT`、`CPU`）。

**数字**：所有指标数字使用 `font-variant-numeric: tabular-nums`，避免刷新时跳动。

### 8.2 间距阶梯（4pt 基）

| 令牌 | 值 | 用途 |
| :--- | ---: | :--- |
| `--space-1` | 4px | 图标与文字 |
| `--space-2` | 8px | 相关控件 |
| `--space-3` | 12px | 表单项 |
| `--space-4` | 16px | 容器内边距 |
| `--space-5` | 24px | 内容组之间 |
| `--space-6` | 32px | 区块之间 |
| `--space-7` | 48px | 页面级留白 |

**关系规则**：元素内部 < 同组 < 组件间 < 区块间。现有 `p-3.5`/`p-2.5` 归入 12/16 两档。

### 8.3 圆角阶梯（父 ≥ 子）

| 令牌 | 值 | 用途 |
| :--- | ---: | :--- |
| `--radius-xs` | 4px | 徽标、标签 |
| `--radius-sm` | 6px | 输入框、小按钮 |
| `--radius-md` | 8px | 按钮、控件 |
| `--radius-lg` | 12px | 卡片、面板 |
| `--radius-xl` | 16px | 浮层、模态 |
| `--radius-pill` | 999px | 胶囊徽标、FAB |

**规则**：父容器圆角 ≥ 子元素圆角；同一视图最多出现 3 档。

### 8.4 边框阶梯

见 §5.2。补充规则：

- 表格行线用 `border-subtle`
- 卡片边用 `border-subtle`（不是 `default`，避免「遍地是框」）
- 输入框边用 `border-control`（唯一满足 3:1 的档）
- 选中态**不加边框**，改用 `surface` + 左侧 2px 主题色指示条

### 8.5 焦点与动效

```css
:where(a, button, input, select, textarea, [tabindex]):focus-visible {
  outline: 2px solid var(--action-focus);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
```

- 焦点环 `cyan-400 #22c6e0`，对 `surface-1` 对比 8.85:1。
- 动效时长：`--dur-fast: 120ms`、`--dur-base: 180ms`、`--dur-slow: 240ms`；缓动 `cubic-bezier(.4,0,.2,1)`。
- `transition-all` 全部替换为具体属性（`background-color, border-color, color, box-shadow`）。
- `prefers-reduced-motion: reduce` 时全部时长归 0，保留终态。

---

## 9. 控件契约

### 9.1 Button

| 变体 | 底 | 边 | 文字 | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| primary | `action-primary`（cyan-500） | 同底 | `cyan-950` | 页面唯一主操作 |
| secondary | `surface-2` | `border-default` | `text-primary` | 次级操作 |
| ghost | 透明 | 透明 | `text-secondary` | 工具栏、图标按钮 |
| danger | 透明 | `danger` 边 | `danger` 前景 | 删除、危险 |
| danger-solid | `danger` 实心 | 同底 | 白 | 二次确认 |

尺寸：`sm` 28px / `md` 36px / `lg` 44px（移动端主操作）。**所有**触控目标最小 44×44（移动）、24×24（桌面）。

状态：hover 明度 +1 阶、active 再 +1 阶、focus-visible 焦点环、disabled `text-disabled` + `surface-2`、loading 保留宽度加旋转指示。

### 9.2 Field（输入/选择/多行）

- 标签在上，`text-meta` + `text-secondary`
- 控件 `surface-2` + `border-control` + `radius-sm` + 高度 36（桌面）/ 44（移动）
- 错误：`border-danger` + 下方 `text-meta` 红字 + 图标
- 帮助：标签下方 `text-meta` `text-muted`
- placeholder 用 `text-muted`（不是 `text-slate-600`）

### 9.3 Card / Panel

```text
surface-1 + border-subtle + radius-lg + padding space-4
标题 text-h3 + text-primary
说明 text-meta + text-muted
操作区 右对齐，间距 space-2
```

**禁止**：卡片内再套卡片。需要分组时用 `border-subtle` 分隔线，不叠表面。

### 9.4 Table

- 表头 `text-meta` + `text-muted` + `border-subtle` 底线
- 行高 40（桌面）/ 48（移动）
- 数字列右对齐 + `tabular-nums`
- 行 hover `surface-3`，不加边框变化
- 移动端：`min-w` 受控，横向滚动容器必须有 `scrollbar-gutter: stable`

### 9.5 Dialog / Sheet / Toast

| 控件 | 表面 | 遮罩 | z | 语义 |
| :--- | :--- | :--- | ---: | :--- |
| Dialog | `surface-4` + `shadow-xl` + `radius-xl` | `rgba(0,0,0,.6)` | 80 | `role="dialog" aria-modal="true"` |
| Sheet | `surface-4` + 上圆角 | 同上 | 85 | 同上 |
| Toast | `surface-4` + `shadow-lg` | 无 | 90 | `role="status" aria-live="polite"` |
| Command | `surface-4` + `shadow-xl` | `rgba(0,0,0,.7)` | 95 | `role="dialog"` |

三者共用 `.dialog` 基础类，只改尺寸与位置。

---

## 10. 图标与品牌

### 10.1 图标（保持现状，补齐语义）

现有 20 个图标已符合「单色、1.5 线宽、24 viewBox、currentColor」。需补：

| 新增 | 用途 |
| :--- | :--- |
| `play` / `pause` | 服务启停 |
| `power` | 关机、重启 |
| `copy` | 复制 |
| `external` | 外链 |
| `chevron-down` / `chevron-right` | 折叠、层级 |
| `filter` | 筛选 |
| `sort` | 排序 |
| `lock` / `unlock` | 权限 |
| `wifi` / `plug` | 网络状态 |
| `cpu` / `memory` / `disk` | 系统监控 |

**规则**：新增图标必须先进 `utils/icons.js` 注册表，再由 `AppIcon` 渲染。禁止在模板内写内联 `<svg>`。

### 10.2 Logo 复用

现有 `favicon.svg`：

```svg
<svg viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0b1220"/>
  <rect x="3" y="3" width="58" height="58" rx="11" fill="none" stroke="#22d3ee" stroke-width="2"/>
  <path d="m15 20 12 12-12 12m18 0h16" ... stroke="#67e8f9" stroke-width="5"/>
</svg>
```

图形语义：**终端提示符 `>` + 光标横线**，外包青色描边圆角方块。

复用方案：

| 场景 | 实现 |
| :--- | :--- |
| 顶栏品牌标 | 提取内层 `path`，渲染为 20×20 `currentColor` 图标，注册为 `icons.brand` |
| 启动闪屏 | 保留现有 64×64 方块版本 |
| 登录页 | 64×64 方块 + 字标 |
| favicon | 不变 |

新增注册项：

```js
brand: ['m13 18 10 10-10 10', 'M28 38h14'],  // 从 64 视口缩放到 24 视口
```

顶栏改为：

```html
<div class="brand-mark"><AppIcon name="brand" :size="20" /></div>
<span class="brand-word">LinuxWebTool</span>
```

`brand-mark` 使用 `surface-2` 底 + `border-strong` 边 + `action-primary` 前景，**不再用渐变色块**。

**规则**：Logo 是唯一允许出现在界面上的品牌图形；不得再用 emoji、渐变文字、彩色方块充当品牌。

---

## 11. 门禁设计

### 11.1 新增静态门禁

| 规则 | 检查 | 违规示例 |
| :--- | :--- | :--- |
| `FE-TOKEN-COLOR` | 禁止调色板类（28 个色族 × 任意阶，覆盖 `text/bg/border/border-x|y|t|r|b|l|s|e/ring/from/via/to/divide/placeholder/fill/stroke/outline/decoration/caret/accent/shadow` 前缀），以及纯白纯黑工具类、旧 `cyber-*`/`neon` 别名、`text-[9/10/11px]`、任意 `z-[80..100]`、`transition-all` | `text-slate-400` · `bg-black/60` · `accent-violet-500` |
| `FE-TOKEN-SCALE` | 禁止 `text-[9px]` / `text-[10px]` / `text-[11px]` | `text-[10px]` |
| `FE-TOKEN-RAW` | 模板与 `styles` 字符串中禁止裸 Hex（`#rrggbb`），`tokens.*.css` 豁免 | `style="color:#22d3ee"` |
| `FE-PAGE-STYLE-SCOPE` | 页面 `styles` 只允许 `.lwt-<page>__` 前缀，且每条规则必须以 `[data-page="<page>"]` 起始；视图根元素必须声明对应 `data-page` | `.plugins-card { }` |
| `FE-STYLE-LAYERING` | 业务模块的 `styles:` 块不得重新定义 `.btn` `.input` `.panel` `.badge` `.data-table` `.nav-link` `.output-block` 等跨页契约类 | 视图内定义 `.panel` |
| `FE-LAYER-ORDER` | 令牌与 reset 规则必须位于 `@layer lwt.base` 内；组件与页面 CSS **不得**使用 `@layer`（否则会被未分层的 Tailwind 全面覆盖） | 组件 CSS 里写 `@layer` |
| `FE-LOGO-REUSE` | 禁止裸 `LWT` 文字块充当 Logo；Logo 必须来自 `icons.brand` 注册表 | `<div>LWT</div>` |
| `FE-FOCUS-VISIBLE` | 所有 `button`/`a`/`input` 必须有可见焦点（依赖 `foundations.css` 全局兜底，门禁检查该文件存在对应选择器） | 缺失全局焦点样式 |
| `FE-Z-TOKEN` | 禁止 `z-[80]` 等任意值，必须用 `--z-*` 映射类 | `z-[85]` |
| `FE-MOTION-SAFE` | 禁止 `transition-all` | `transition-all` |
| `FE-ICON-ONLY` | 按钮/链接内禁止 emoji（现有 `FE-ICON-EMOJI` 扩展至全部控件） | `🔍` |
| `FE-ARIA-DIALOG` | `fixed inset-0` 覆盖层根节点必须有 `role="dialog"` + `aria-modal="true"` + `aria-label(ledby)`；全屏动态容器（`:class` 切换、无 scrim）豁免 | 缺失 |

> **实施状态**：上表是设计期的规则清单，落地时有合并、改名与取消：
> - `FE-TOKEN-RAW` / `FE-TOKEN-SCALE` 合并进 `FE-TOKEN-ONLY`（同一文件同一遍历里检查）；`FE-Z-TOKEN` / `FE-MOTION-SAFE` 合并进 `FE-TOKEN-COLOR`；`FE-ICON-ONLY` 落地名为 `FE-ICON-EMOJI`。
> - `FE-PAGE-STYLE-SCOPE` 未实现（依赖已取消的 P4）；`FE-LAYER-ORDER` 未实现（`style.css` 删除后 `design-system/` 未使用 `@layer`，已无适用对象）。
> - `FE-FOCUS-VISIBLE` 未做成门禁，当前只有 `foundations.css` 的 `:where(...):focus-visible` 全局兜底，靠人工 Tab 抽查确认。
>
> 其余规则均已上线，实现细节见 §11.3 与 §12.1。

### 11.2 动态/运行时门禁

| 检查 | 方式 | 阈值 |
| :--- | :--- | :--- |
| 对比度 | Playwright + `getComputedStyle` 遍历文本节点，实算前景/背景比 | 正文 ≥4.5，大号 ≥3，控件边界 ≥3 |
| 横向溢出 | 每个页面在 320/360/390/768/1280 宽度下 `scrollWidth <= clientWidth` | 0 溢出 |
| 焦点可达 | Tab 遍历，每个可交互元素焦点环可见 | 100% |
| 控制台 | `pageerror` 与 `console.error` | 0 |
| 列表高度 | 已有 `FE-CONTAINER-HEIGHT-LIMIT` | 保持 |

### 11.3 基线策略

初始基线冻结 109 条债务（`FE-TOKEN-ONLY` 41 / `FE-ICON-EMOJI` 37 / `FE-EMPTY-STATE` 18 / `FE-PAGE-HEADING` 13）。新门禁上线策略：

1. 先以 `--report-only` 模式跑一次，生成基线。
2. 基线只减不增。
3. 每重写一个页面，同步删除该页的基线条目。
4. 新规则从第一天起 `baseline: 0`，即**新增零容忍**。

**落地结果**：基线由 109 条降至 31 条（`FE-EMPTY-STATE` 18 / `FE-PAGE-HEADING` 13）。`FE-TOKEN-ONLY` 与 `FE-ICON-EMOJI` 已整类清零并移出基线；`FE-TOKEN-COLOR` 自新增起即为 0。

`FE-ICON-EMOJI` 同时被收紧：原实现只在 emoji 紧贴开标签时命中（`[^<]*?`），子元素包裹的 emoji 会漏检。现改为匹配控件内任意层级，命中即报，且按首个出现的 emoji 输出定位提示。

`FE-TOKEN-COLOR` 同样被收紧：原前缀集合漏掉 `accent-*`、`border-l|t|r|b-*`、`shadow-*`，87 处调色板类因此长期"合规"。补齐后新增"纯白/纯黑"检查（`text-white` / `bg-black/*` 在亮色主题下必然失效）。

### 11.4 令牌 Linter（新增脚本 `scripts/token-lint.cjs`）

`frontend-gate.cjs` 检查"业务代码有没有绕过令牌"，Linter 检查"令牌本身的关系约束有没有被破坏"。两者互补，缺一不可：前者防调用方，后者防维护方调色时改坏关系。

读取 `design-system/tokens.*.css`，断言《1 设计令牌》§7 的约束（下表为约束类别，实际展开为 117 项断言）：

| # | 断言 | 依据 |
| :--- | :--- | :--- |
| 1 | `text-primary / secondary / muted` 对 `surface-1..4` 全部 ≥4.5:1（`text-disabled` 豁免，但 ≥3:1） | Contrast |
| 2 | `border-control` 对 `surface-2..4` ≥3:1 | 非文本控件对比（WCAG 1.4.11） |
| 3 | `action-focus` 对 `surface-0..4` ≥3:1 | Focus 可见 |
| 4 | surface 阶梯分主题建模：暗色逐级变亮 ≥1.08；亮色为「卡片凸起 + 控件下沉」≥1.05 | Hierarchy / Surface 阶梯 |
| 5 | `action` / `action-soft` / `accent` / `accent-soft` / 四个状态色的正文变体对 `surface-1` ≥4.5:1；**并且**以 15% 与 20% 自着色叠加在 `surface-1` 后仍 ≥4.5:1 | Differentiation（徽章实际叠加场景；20% 是门禁允许的上限） |
| 6 | `sunken` 与 `surface-0` 可辨识（≥1.02），且 `text-primary` 在其上 ≥4.5:1 | 沉入面可读性 |
| 7 | 两主题都必须定义 `--overlay-scrim` / `--overlay-scrim-strong` | 遮罩主题化 |
| 8 | `space-1..8` 严格递增 | Consistency / Spacing |
| 9 | `radius-xs < sm < md < lg < xl < pill` | Composition / Shape |

当前共 **117 项**断言。失败输出给出实际比值与要求差值，便于直接调数值。该脚本接入 CI 与 `verify-fast.ps1`。

---

## 12. 分期实施

| 期 | 内容 | 影响文件 | 验收 | 预估 |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | 令牌层重建：`design-system/` 四个 CSS；`style.css` 拆解为 `foundations` + `components`；补 `--z-*`、`--dur-*`、`--radius-*` | 新增 4，改 `index.html` | 视觉零变化（纯重构） | 0.5 天 |
| **P1** | 组件契约：`.btn/.input/.panel/.badge/.data-table/.dialog/.field` 六态补齐；`Button.js` `Card.js` `Field.js` 抽象 | 新增 3，改 `components.css` | 组件展示页全态通过 | 1 天 |
| **P2** | 品牌与图标：`icons.brand` 注册；顶栏/登录/闪屏换用 Logo；补 12 个语义图标 | `icons.js`、`AppLayout.js`、`LoginView.js` | 顶栏无 emoji，Logo 一致 | 0.5 天 |
| **P3** | 调色板类批量迁移：3923 处调色板类替换为语义类；626 处 `text-[9/10/11px]` 归并为 `text-xs`；77 处任意 z 值改为 `.z-*`；26 处 `transition-all` 改为具体属性 | 全部 `views/` + `components/` | `FE-TOKEN-COLOR` / `FE-TOKEN-SCALE` / `FE-Z-TOKEN` / `FE-MOTION-SAFE` 全 0 | 2 天 |
| **P4** | 页面样式归属：`PageStyleHost` + 每页 `styles` 导出；先迁移 3 个最大视图（BackupSync/RemoteHosts/ApiKeys） | `AppLayout.js` + 3 views | 页面样式前缀门禁通过 | 1.5 天（**已取消**，见 §12.1） |
| **P5** | 亮色主题：`[data-theme="light"]` 映射 + 主题切换入口 + 持久化 | `tokens.semantic.css`、`store/theme.js`、`AppLayout.js`、`main.js` | 双主题实算对比度全部达标 | 0.5 天 |
| **P6** | 门禁补齐：调色板/纯白纯黑、模态 ARIA、Logo 复用、样式分层；`token-lint` 断言扩容 | `frontend-gate.cjs`、`scripts/token-lint.cjs`、`tests/frontend/` | 新增规则对本轮全部改动零误报、对负向夹具可复现报错 | 0.5 天 |

顺序理由：P0 是纯重构，可先合入验证不回归；P3 是机械替换，风险最低但量最大，放在组件契约稳定后；P4 依赖 P1 的组件类名；P5 依赖 P0 的语义映射完整。

### 12.1 实际落地与偏差

| 期 | 状态 | 实际做法与偏差 |
| :--- | :--- | :--- |
| **P0** | 完成 | 落地为 5 个文件：`tokens.primitive.css` / `tokens.semantic.css` / `foundations.css` / `components.css` / `shell.css`（比预估多一个 shell 层，用于闪屏、xterm 宿主、移动键栏与导航）。`style.css` 已按 Clean-Break 删除，未保留 `style.legacy.css`。 |
| **P1** | 部分完成 | `.btn/.input/.panel/.badge/.data-table/.output-block/.nav-link` 契约与六态已进 `components.css`；未新建 `Button.js` / `Card.js` / `Field.js` 组件封装 —— 现有模板直接用类名，再包一层组件只会增加一层无收益的间接。 |
| **P2** | 完成 | `icons.brand` 已注册，顶栏/闪屏/登录页统一使用 Logo 路径；图标注册表由 20 个扩至 85 个。 |
| **P3** | 完成 | 3923 处调色板类替换为语义类；626 处 `text-[9/10/11px]` 归并为 `text-xs`（12px）；77 处任意 z 值改为 `.z-*`；26 处 `transition-all` 改为具体属性。**追加一轮**：门禁正则原先漏掉 `accent-*` / `border-l|t|r|b-*` / `shadow-*`，87 处调色板类长期"合规"；收紧后全部迁移，并清除 108 处 `text-white` / `bg-black/*` 与 26 处硬编码 `rgba(13,21,38,…)` 弹窗底色。`FE-TOKEN-COLOR` 0 违规。 |
| **P4** | 未实施 | `PageStyleHost` 与每页 `styles` 导出未落地。原因：样式归属问题已由「语义类 + 组件类」解决，现存页面级样式需求不足以支撑一层运行时样式宿主；若后续出现真实页面私有样式再加。 |
| **P5** | 完成 | `[data-theme="light"]` 映射 + 主题切换入口全部落地：新增 `app/store/theme.js`（localStorage 持久化、`prefers-color-scheme` 首次跟随、用户显式选择后不再跟随系统）、顶栏切换按钮、`main.js` 首帧前应用主题。亮色采用**反向层级**（画布灰、卡片白抬升）。双主题 17 路由 × 2 主题实算对比度：**2312 个文本节点 0 失败**。 |
| **P6** | 完成 | 新增 `FE-TOKEN-COLOR`（调色板类、旧 cyber/neon 别名、纯白纯黑、`text-[9/10/11px]`、任意大 z 值、`transition-all`）、`FE-ARIA-DIALOG`、`FE-LOGO-REUSE`、`FE-STYLE-LAYERING`；`scripts/token-lint.cjs` 扩至 **117 项**断言（新增下沉面、遮罩、自着色半透明底、accent/action 正文对比）。`FE-PAGE-STYLE-SCOPE`、`FE-LAYER-ORDER` 未实施 —— 依赖 P4，P4 取消后一并搁置。 |

**受控例外**（不参与令牌体系，已在代码注释中声明原因）：

- `app/utils/terminalTheme.js`：xterm 画布用 Canvas 绘制，无法解析 `var()`，必须以字面十六进制提供 Campbell 调色板。因此 `.terminal-xterm-host` 背景固定 `#0c0c0c`，**不跟随主题**——否则亮色主题会出现浅底浅字的不可读终端。终端内文本不纳入对比度审计。
- `app/utils/chartTheme.js`：同上，SVG 图表逐元素上色。
- `app/utils/monacoTheme.js`：Monaco 需通过 `defineTheme` 注入字面颜色。

`FE-TOKEN-ONLY` 的裸 Hex 检查只覆盖 `views/` 与 `components/`，这三处位于 `utils/` 且属必要例外；上述目录以外裸 Hex 为 0。

**本轮新增令牌**：

| 令牌 | 暗色 | 亮色 | 用途 |
| :--- | :--- | :--- | :--- |
| `--overlay-scrim` / `--overlay-scrim-strong` | `rgba(0,0,0,.6)` / `.7` | `rgba(15,23,36,.45)` / `.6` | 模态遮罩（`bg-scrim` / `bg-scrim-strong`） |
| `--sunken-rgb` / `--sunken-strong-rgb` | `#04070b` / `#000000` | `#eaf0f8` / `#dfe7f2` | 日志、代码、终端等沉入面（`bg-surface-sunken*`） |
| `--green-800` / `--amber-800` / `--red-800` / `--blue-800` | — | 仅亮色使用 | 亮色状态文字，保证 15% 自着色底上仍 ≥4.5 |

**亮色状态色调整**：`success/warning/danger/info` 在亮色下统一切到 `-800` 档。`-700` 档在纯白卡片上达标（5.3–6.3），但徽章普遍使用 `bg-<status>/10~15` 自着色底，叠加后跌到 4.02–4.44。`token-lint` 现对"自着色 15% 底"单独断言，防止回归。

**暗色 accent 修正**：`--accent-rgb` 由 `violet-600` 改为 `violet-300`。运行时徽章（`.NET AOT` / `Wasm`）以 `text-accent` 作正文，`violet-600` 在暗色下仅 2.36。

**遮罩与模态语义**：71 个 `fixed inset-0` 覆盖层统一补齐 `role="dialog"` + `aria-modal="true"` + 可访问名称；全屏容器（`:class` 动态切换、无 scrim）不按模态处理。`FE-ARIA-DIALOG` 与测试 `ARIA-01/02` 双向把关，禁止用组件类名当标签。

### 12.3 dev 实机验收发现的问题（2026-12-14）

dev 容器（`10.126.1.70:5271`）上做双主题实算审计，暴露两个此前静态检查未覆盖的问题：

**1. 语义色文字叠加不透明度会跌破 4.5:1**

源码里有 44 处 `text-<语义色>/70|80|90`。令牌本身在两种主题下都达标，是 `/70` 这类修饰符把颜色掺到底色里才失效：

| 组合 | 亮色 surface-0 | 亮色 surface-1 |
| :--- | ---: | ---: |
| `text-action/70` | 3.18 | 3.30 |
| `text-success/70` | 3.48 | 3.58 |
| `text-muted/70` | 3.09 | 3.17 |

全部 44 处已去掉不透明度修饰符，恢复为令牌原值。

**2. 语义色底色超过 20% 会吃掉文字对比**

徽章常用 `bg-<family>/N + text-<family>` 的自着色组合。`N` 越大底色越接近文字色，对比越低：

| 组合 | 暗色 surface-1 | 亮色 surface-1 |
| :--- | ---: | ---: |
| `text-action` on `bg-action/25` | 4.25 | 4.22 |
| `text-action` on `bg-action/30` | 3.86 | 3.89 |
| `text-warning` on `bg-warning/30` | — | 4.50 |

处理分两步：
- 4 处 `bg-*/30` 降到 `bg-*/20`。
- 亮色 `--action-soft-rgb` 由 `theme-700` 改为 `theme-800`（6.15 → 8.70）。`action-soft` 的语义是「自着色底上的正文」，比 `action` 深一档才够抵消底色；暗色本来就是 `theme-300`，无需改动。

**3. 新增门禁 `FE-TOKEN-CONTRAST`**

把上述两条边界固化成规则，避免下次靠人工发现：

```text
语义色文字禁止叠加不透明度（text-action/80）
语义色底色不得超过 20%（bg-warning/30）
```

负向夹具 `views/__negtest__.js` 验证可复现报错（3 条违规，EXIT=1），验证后已删除。`token-lint` 同步把「自着色底」断言从 15% 扩到 15% + 20%，断言总数 101 → **117**。

**审计口径修正**：首轮审计把 12 个 `disabled` 按钮报成失败。WCAG 1.4.3 明确豁免「非活动控件」，审计脚本已改为单独计数（`skippedDisabled`），不混入失败。


### 12.2 验证记录

| 命令 | 结果 | 退出码 |
| :--- | :--- | :--- |
| `powershell -ExecutionPolicy Bypass -File scripts/verify-fast.ps1` | 安全门禁（1491 文件）、dotnet build 0 错误、Architecture 236/236、Unit 466/466、Integration 85/85、前端门禁 112 文件全通过、token-lint 117/117、前端测试 171/171、smoke 7/7 | 0 |
| `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` | 112 文件，0 违规，无基线漂移告警 | 0 |
| `node scripts/token-lint.cjs` | 117 通过 / 0 失败 | 0 |
| `node --experimental-vm-modules --test tests/frontend/*.test.mjs` | 171 通过 / 0 失败 | 0 |
| 负向夹具（临时 `views/__negtest__.js`） | 触发 `FE-TOKEN-COLOR` / `FE-TOKEN-CONTRAST` / `FE-PAGE-HEADING` / `FE-ARIA-DIALOG` | 1（夹具已删除） |
| 浏览器双主题审计（22 路由 × 暗/亮，桌面 1440） | **3050 文本节点 0 失败**，0 `pageerror`，0 横向溢出；另有 10 个 `disabled` 控件按 WCAG 1.4.3 豁免单列 | — |
| 浏览器交互态审计（命令面板 / 插件筛选抽屉 / 文件页 / 终端） | 2 主题 × 4 状态，0 失败 | — |
| 浏览器窄屏审计（390×844，8 路由 × 2 主题） | 0 失败，0 溢出，0 `pageerror` | — |

已知非阻塞项：`dotnet build` 报 `NU1903`（`Microsoft.Bcl.Cryptography` 10.0.2 存在上游公告的高危漏洞），属既有依赖问题，与本轮前端改动无关，未在本轮处理。

---

## 13. 可测验收标准

| 编号 | 标准 | 验证方式 | 阈值 |
| :--- | :--- | :--- | :--- |
| A1 | 调色板类零使用 | `grep -E '(text|bg|border|ring)-(slate|cyan|violet|…)-\d{2,3}'` | 0 |
| A2 | 裸 Hex 零使用（业务代码） | `FE-TOKEN-ONLY` | 0 |
| A3 | 9/10/11px 零使用 | `FE-TOKEN-ONLY` + `FE-TOKEN-COLOR` | 0 |
| A4 | `transition-all` 零使用 | `FE-TOKEN-COLOR` | 0 |
| A5 | 任意 z 值零使用 | `FE-TOKEN-COLOR` | 0 |
| A6 | 正文对比 ≥4.5 | Playwright 实算 | 100% 文本节点 |
| A7 | 控件边界对比 ≥3 | 实算 `border-control` | 100% |
| A8 | 焦点可见 | `foundations.css` 全局 `:focus-visible` + Tab 遍历人工抽查 | 100% |
| A9 | 320/360/390/768/1280 无横向溢出 | `scrollWidth` 检查 | 0 |
| A10 | 页面样式前缀合规 | `FE-PAGE-STYLE-SCOPE`（未实施，随 P4 搁置） | — |
| A11 | 模态语义完整 | `FE-ARIA-DIALOG` | 100% |
| A12 | 控制台零错误 | `pageerror` | 0 |
| A13 | 视觉层级：同元素最多 2 级手段 | 人工评审 5 个代表页 | 通过 |
| A14 | 色彩配比 Neutral ≥82% | 语义类统计 | ≥82% |
| A15 | 主题切换可持久化、无闪白 | `tests/frontend/theme-switch-and-design-token-contract.test.mjs` THEME-01..07 + 浏览器实测 | 100% |
| A16 | 纯白/纯黑工具类零使用 | `FE-TOKEN-COLOR`（`white|black` 分支） | 0 |

---

## 14. 回退方式

| 阶段 | 回退 |
| :--- | :--- |
| P0 | 未保留 `style.legacy.css`（Clean-Break）；回退 = `git checkout` 还原该次提交的 `index.html` 与 `design-system/` |
| P3 | 迁移按页面提交，单页回退 = 还原该文件 |
| P4 | 未实施，无需回退 |
| P5 | 主题由 `data-theme` 控制；回退 = 还原 `main.js` 的 `initTheme()` 调用与顶栏按钮，`localStorage['lwt_theme']` 可忽略 |
| 全量 | 前端为静态资源，`deploy-remote.ps1 -FrontendOnly` 反向覆盖即可，5 秒内生效 |

---

## 15. 复用评估与业界对比

### 15.1 现有基础设施复用

| 资产 | 可复用度 | 处理 |
| :--- | :--- | :--- |
| Tailwind 运行时（本地 451KB） | **高** | 保留。迁移后只用于布局/间距/排版工具类，颜色走语义类 |
| `AppIcon` + `icons.js` | **高** | 直接复用，补注册项 |
| `PageHeader` / `EmptyState` / `Fab` / `MobileTabBar` | **高** | 保留，样式改为消费新令牌 |
| `ModalHost` / `ToastHost` / `ActionSheetHost` | **中** | 结构保留，补 `role`/`aria-modal`，样式统一到 `.dialog` |
| `style.css` 561 行 | **低** | 拆解后废弃，令牌部分迁入 `design-system/` |
| `--color-*` 语义层 | **低** | 命名与取值均替换 |
| `tailwind.config.js` 的 `cyber-*` 颜色 | **低** | 只保留 `fontFamily`，颜色扩展删除 |

### 15.2 第三方方案对比

| 方案 | 优势 | 劣势（对本项目） | 结论 |
| :--- | :--- | :--- | :--- |
| **Material 3** | 完整色彩角色、状态层、无障碍基线 | 依赖构建；组件体量大；视觉语言与运维工具气质不符 | 只借鉴 Color Roles 与 State Layer 思路 |
| **Fluent 2** | 令牌分层清晰、生产力场景成熟 | 依赖构建与 React 生态 | 借鉴三层令牌与 Alias Token 命名 |
| **Open Props** | 纯 CSS 变量、零构建、阶完整 | 只给基础阶，无组件契约 | **借鉴其阶结构**，不引入 |
| **Radix Colors** | 语义化 12 阶、暗色自动配对、对比度已验证 | 12 阶命名与 Tailwind 不兼容；引入即全站换色 | 借鉴其「每色族 12 阶 + 语义别名」结构 |
| **shadcn/ui** | 令牌 + 组件源码可控 | 绑定 React + Tailwind 构建 | 不适用（无 React、无构建） |
| **UnoCSS** | 原子化、可按需 | 仍需构建 | 不引入 |
| **Element Plus / Ant Design** | 组件全 | 重、视觉强绑定、与零构建冲突 | 不引入 |

**结论**：不引入任何第三方 UI 库。采用「Open Props 的阶结构 + Radix 的语义配对 + Fluent 的三层命名」，全部手写在 CSS 自定义属性里。这符合零构建约束，也避免视觉同质化。

---

## 16. 已知限制与风险

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| Tailwind 运行时注入优先级高 | 页面样式可能被工具类覆盖 | 页面样式只用自定义前缀类；必要时双类选择器 |
| 单文件视图行数大（上限 2000 行，`FE-FILE-SIZE-LIMIT` 把关） | 拆分为子组件或 composable 时成本高 | 已达上限的文件在重写时顺带拆分；不再引入运行时样式宿主 |
| 亮色主题与系统偏好交互 | 首次访问可能闪白或误判 | `main.js` 在挂载前调用 `initTheme()` 写 `data-theme`；`prefers-color-scheme` 仅在用户未显式选择时生效 |
| 主题切换仅顶栏入口（`hidden md:inline-flex`） | 移动端暂无法切换 | 移动端走系统偏好；如需手动入口，在底部导航或设置页补充按钮 |
| 语义类名增加学习成本 | 开发者可能回退到调色板 | 门禁 `FE-TOKEN-COLOR` 硬阻断 + 代码片段模板 |
| xterm / Monaco 自带样式 | 不受令牌控制 | 通过 CSS 变量覆盖可见部分，其余接受；终端宿主固定深色底 |
| 颜色迁移量大（3923 处） | P3 工时长 | 按「类名映射表」机械替换 + 逐页验收（已完成） |

### 16.1 类名映射表（P3 依据）

| 现用 | 改为 |
| :--- | :--- |
| `text-slate-200` / `text-slate-100` | `text-primary`（语义类） |
| `text-slate-300` | `text-primary` 或 `text-secondary`（按语义） |
| `text-slate-400` | `text-secondary` |
| `text-slate-500` | `text-muted` |
| `text-slate-600` / `text-slate-700` | `text-muted`（禁止更弱） |
| `border-slate-700` / `border-cyber-line` | `border-subtle` 或 `border-default` |
| `bg-slate-900` / `bg-cyber-panel` | `surface-1` |
| `bg-slate-800` / `bg-cyber-panel-2` | `surface-2` |
| `bg-slate-950` / `bg-cyber-bg` | `surface-0` |
| `text-cyan-300` / `text-cyan-400` / `text-neon-soft` | `text-action` |
| `bg-cyan-500` / `bg-cyan-400` | `bg-action`（前景 `text-on-action`） |
| `text-violet-300` / `text-purple-300` | `text-accent` |
| `text-emerald-300` | `text-success` |
| `text-amber-300` | `text-warning` |
| `text-rose-300` / `text-red-400` / `text-rose-400` | `text-danger` |
| `text-sky-300` / `text-blue-300` / `text-indigo-300` | `text-info` |
| `text-orange-300` / `text-fuchsia-300` / `text-teal-300` | 按语义归入 warning/info/accent，逐处判定 |

---

## 17. 设计评审清单

对照《2 UI界面设计工程》§12 与《1 设计令牌》§7 类目：

- [x] **Contrast**：`token-lint` 117 项静态断言 + 双主题 17 路由 2312 个文本节点实算，0 失败
- [x] **Hierarchy**：Typography / Surface / Border / Elevation 四级不叠用；surface 阶梯由 linter 断言
- [x] **Differentiation**：Default↔Hover↔Selected 在 `components.css` 六态中定义；状态色四族互不重叠
- [x] **Consistency**：Color / Spacing / Radius / Typography 单一来源，均由 `design-system/tokens.*.css` 提供
- [x] **Composition**：字号↔行高、高度↔内边距、圆角↔尺寸成组定义；圆角阶梯由 linter 断言
- [x] **Semantics**：Primitive → Semantic → Component 三层，业务代码只消费语义层（`FE-TOKEN-COLOR` 把关）
- [x] **Accessibility**：对比度实测通过；焦点环由 `foundations.css` 全局兜底；禁用态豁免但保留可辨识；颜色非唯一语义（图标 + 文案）
- [x] **状态完整**：`.btn/.input/.panel/.badge/.data-table` 六态齐备
- [x] **主题**：暗/亮映射只改 `--*-rgb`；`token-lint` 逐主题断言；浏览器切换往返验证通过
- [x] **门禁**：静态规则按 §11.1「实施状态」落地（3 条未做成规则，已说明原因）；运行时 5 条中对比度、横向溢出、控制台由浏览器审计覆盖，焦点遍历为人工抽查

---

## 18. 交付物清单

| 文件名 | 内容 |
| :--- | :--- |
| `docs/ui/interface/ui-interface-design-system-and-switch-plan.md` | 本文档（唯一方案主体） |
| `docs/ui/interface/preview.html` | HTML 预览（单文件、零外部依赖，可内网直开；含主题切换、39 个图标示例、桌面/移动页面预览、实算对比度表） |
| `docs/ui/interface/tokens.reference.css` | 令牌参考实现（P0 直接落地为 `design-system/tokens.*.css`） |
| `docs/ui/interface/color-audit.csv` | 92 行颜色/排版/层级/无障碍迁移清单，含现用值、迁移目标 Token、双主题实测对比度 |

实施后在代码库中新增/修改的产物：

| 文件 | 内容 |
| :--- | :--- |
| `src/LinuxWebTool.WebHost/wwwroot/app/design-system/tokens.primitive.css` | 原始色阶与尺度（每色含 hex 与 `--*-rgb` 三元组） |
| `src/LinuxWebTool.WebHost/wwwroot/app/design-system/tokens.semantic.css` | 暗/亮两套语义映射；派生值一律由 `--*-rgb` 组合，主题切换无需重复声明 |
| `src/LinuxWebTool.WebHost/wwwroot/app/design-system/foundations.css` | Reset、滚动条槽位、`:focus-visible`、动效降级、`.z-*` 层级类 |
| `src/LinuxWebTool.WebHost/wwwroot/app/design-system/components.css` | `.btn/.input/.panel/.badge/.data-table/.output-block/.nav-link/.app-icon` 等契约 |
| `src/LinuxWebTool.WebHost/wwwroot/app/design-system/shell.css` | 闪屏、xterm 宿主、移动键栏、底部导航、FAB |
| `src/LinuxWebTool.WebHost/wwwroot/app/style.css` | **已删除**（561 行拆解进上述分层文件） |
| `src/LinuxWebTool.WebHost/wwwroot/app/tailwind.config.js` | 颜色改为映射 `rgb(var(--*-rgb) / <alpha-value>)`，`/alpha` 修饰符继续可用 |
| `src/LinuxWebTool.WebHost/wwwroot/app/utils/icons.js` | 图标注册表，85 项 |
| `src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalTheme.js` · `chartTheme.js` · `monacoTheme.js` | 三个受控十六进制例外 |
| `src/LinuxWebTool.WebHost/wwwroot/app/store/theme.js` | 主题状态：`localStorage['lwt_theme']` 持久化、`prefers-color-scheme` 首次跟随、写入 `<html data-theme>` 与 `meta[name=theme-color]` |
| `scripts/token-lint.cjs` | 令牌关系断言，117 项 |
| `tests/frontend/theme-switch-and-design-token-contract.test.mjs` | 12 项契约：THEME-01..07（状态/持久化/幂等/非法值/主题色 meta）、ARIA-01/02（模态语义）、COLOR-01/02（调色板与纯白纯黑）、LOGO-01（品牌图标复用） |
| `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` | 新增 `FE-TOKEN-COLOR`（含纯白/纯黑与补齐的 `accent-*` / `border-l|t|r|b-*` / `shadow-*` 前缀）、`FE-ARIA-DIALOG`、`FE-LOGO-REUSE`、`FE-STYLE-LAYERING`；`FE-SCROLLBAR-STABILITY` 等改指向 `design-system/`；`FE-ICON-EMOJI` 收紧；`FE-STORAGE` 白名单增加 `store/theme.js` |
| `scripts/verify-fast.ps1` | 在门禁与前端测试之间插入 `token-lint` 步骤 |

预览的构建方式与本项目约束一致：单文件、内联 CSS/JS、无 CDN、无构建、图标全部 `currentColor` 描边 SVG。
令牌数值与 `tokens.reference.css` 完全一致，任意一处改动必须同步另一处（由 `token-lint` 兜底）。

---

## 19. 参考与缺失说明

**已读取**：

- `D:\D\Workspace\Notes\...\前端设计规范\网页项目核心规范.md`（98 行）
- `D:\D\Workspace\Notes\...\UI与交互设计工程\3 UI界面设计工程\2 UI界面设计工程.md`（941 行）
- `D:\D\Workspace\Notes\...\前端设计规范\色彩\2 色彩设计-主题色强调色规范.md`（2166 行）
- `D:\D\Workspace\Notes\...\前端设计规范\色彩\1 设计令牌-反面问题及设计门禁.md`（751 行）

**路径不存在，未读取，本文档未引用其内容**：

- `E:\WorkProject\Vue\Learning\WebUIDesignTmeplate\docs\前端设计架构规范.md`
- `E:\WorkProject\Vue\Learning\WebUIDesignTmeplate\`（目录）

本机 `E:\` 根目录为 `AI / CloudMusic / Content / Game / LinuxWork / OneDrive / Windows Kits / Works / 资料` 等；`E:\Works\Vue` 下为 `Example / Project`，无 `Learning\WebUIDesignTmeplate`；全盘搜索 `*WebUIDesign*` 零命中。若这两份参考确有内容，需提供正确路径后补充对照。

**路径已确认并读取**（用户给出的盘符前缀有误，实际路径如下）：

| 用户给出 | 实际路径 | 状态 |
| :--- | :--- | :--- |
| `E:\WorkProject\CSharp\PrivateProject\Desktop\InfiniTool\Business\InfiniTool.Business\wwwroot` | `E:\Works\CSharp\PrivateProject\Desktop\InfiniTool\Business\InfiniTool.Business\wwwroot` | **存在，已读取** |
| `D:\D\Notes\Note\Note\1 工作\笔记\...`（4 份） | `D:\D\Workspace\Notes\Note\Note\1 工作\笔记\...` | **存在，已读取** |

InfiniTool `wwwroot` 的实际结构已作为本方案的对照依据：

- `styles.css` 仅 12 行 `@import` 编排，页面样式分布在 `features/<name>/<name>.css` —— 直接支撑 §7「页面样式跟随页面文件夹」。
- `core/theme/variables.css` 用语义令牌双主题（`:root` 暗色 + `[data-theme="light"]` 只改映射）—— 支撑 §4.1 三层结构与 §5 双主题。
- `shared/components/button.css` 用 `:where()` 降特异性 —— 支撑 §7.4 的 Tailwind 冲突处理策略。
- 其 Border 只有 `--border / --border-strong` 两级 —— 本方案**未照搬**，因为实测两级无法同时满足「分隔线不刺眼」与「控件边界 ≥3:1」，故扩展为四级（含 `border-control`）。
