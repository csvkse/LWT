# LinuxWebTool 移动端 UI/交互设计体系与重构方案

> 状态：方案设计（未实施）
> 范围：`wwwroot/app` 全站（导航、页面骨架、终端、组件规范、设计令牌）
> 依据：项目内实测审计（2026-12-13，Dev 实例 390×844）+ 参考知识库《00-UI和交互设计工程》《02 信息架构与功能菜单设计》《03 布局视觉与设计系统》《04 桌面 Android 与跨端交互模式》《06 可用性测试与工程质量门禁》《07 完整案例与设计评审清单》《界面设计核心规范》。
> 非目标：不改后端、不改业务契约、不引入 UI 框架或构建工具。

---

## 0. 结论摘要

1. **左右按键已存在**，且行为正确（见 §2）。真正缺的是「精细移动的第二档粒度」——Ctrl+方向按词移动、以及长按连发。这两项属于 P1 增量，不是缺陷。
2. 当前 UI 在**桌面端成立、移动端是「缩小的桌面」**。不是缺美化，是缺**平台结构**：没有底部导航、没有 FAB、48dp 触控目标普遍不达标、页面标题层级混乱（`text-xl` 与 `text-sm text-slate-400` 并存）、11px 以下字号大量使用。
3. 结论是**需要切换移动端交互结构**，不是重做视觉。桌面端保持现有导航模型，移动端切换为「底部导航 + 页面级主操作 + 抽屉收纳」。
4. 已确认 1 个功能缺陷：执行历史分页渲染出 `1 / {"value": 1}`（Vue 模板对 reactive getter 未解包）。属实施阶段的 P0 修复项。
5. 设计落地采用**令牌先行、组件其次、页面最后**，全部在现有零构建 ESM 体系内完成，不新增依赖。

---

## 1. 现状实测（证据）

环境：Dev 实例 `http://10.126.1.70:5271`，视口 390×844，Playwright 触摸上下文。

| 编号 | 观测 | 数值/证据 | 判定 |
| :--- | :--- | :--- | :--- |
| E1 | 顶栏高度 | 57px，含 Logo + 5 个入口 + 快搜/收藏/菜单/设置/退出 | 移动端 8 个可点目标挤在 57px |
| E2 | 顶栏按钮尺寸 | 快搜 36×30、收藏 36×30、关闭 29×30、设置 30×30、退出 44×30 | 全部低于 44×44pt / 48×48dp |
| E3 | 底部导航 | 不存在（`nav.fixed.bottom-0` 无匹配） | 移动端缺主目的地入口 |
| E4 | 页面标题 | 6 个视图用 `text-xl`，8 个用 `text-sm text-slate-400`，4 个无标题 | 层级不一致，Hick 定律下定位成本高 |
| E5 | 极小字号 | `text-[9px]/[10px]/[11px]` 共 451 处（9px 11、10px 168、11px 272） | 移动端可读性不足 |
| E6 | Emoji 图标 | 顶栏/按钮中以 emoji 充当图标 115 处，模板内任意 emoji 417 处 | 跨平台渲染不一致，违反「图标是视觉单音节词」 |
| E7 | 主操作位置 | 远程主机页「添加远程主机」在内容流顶部，滚动后不可见 | 违反 Fitts 定律与主 CTA 常驻 |
| E8 | 空态 | 远程主机空态有独立卡片与「立即添加」，Dashboard 空态为纯文本 | 空态处理不统一 |
| E9 | 表格 | 执行历史表格 `min-w-[62rem]`，容器 `overflow-x-auto` | 移动端需横向滚动 2.6 屏 |
| E10 | 分页显示 | `1 / {"value": 1}` | **缺陷**：reactive getter 未在模板解包 |
| E11 | 移动端菜单 | 抽屉内展开 5 分组 + 24 子项，占满一屏 | 可接受，但与底部导航职责重叠 |
| E12 | 安全区 | `env(safe-area-inset-*)` 仅在终端键栏使用 | 其他固定元素未适配刘海/手势条 |
| E13 | 终端键栏 | 21 键、无溢出、DECCKM 正确、Ctrl 组合生效 | 已达标（见 §2） |
| E14 | 控制台 | 0 errors | 达标 |

---

## 2. 问题一：左右按键与文本精细移动

### 2.1 现状

`KEY_ROWS` 第一行已含 `← ↑ ↓ →`，`utils/terminalKeys.js:resolveKeySequence` 按 DECCKM 输出 `ESC [ D` / `ESC O D`。实测 `left` 输出 `\u001b[D`，在 bash readline 与 vi 中均生效（已在 vi 中验证：↓×2 后 `dd` 删除目标行正确）。

因此**左右键不缺**。

### 2.2 真正缺的三档精细移动

| 粒度 | 输入 | 当前状态 |
| :--- | :--- | :--- |
| 字符级 | `←` `→` | 已有 |
| 词级 | `Ctrl+←` / `Alt+←` | **不可用**：`resolveKeySequence` 对 cursor 键忽略 ctrl/alt，实测 `left+ctrl` 仍输出 `\u001b[D` |
| 连续移动 | 长按 | **不可用**：键栏只有 `click`，无长按连发 |

### 2.3 修复契约

词级移动的终端序列依赖终端类型：

| 组合 | xterm / readline | 说明 |
| :--- | :--- | :--- |
| `Ctrl+←` | `ESC [ 1 ; 5 D` | xterm 修改键编码（modifier 参数 = 1 + bits，Ctrl=4） |
| `Ctrl+→` | `ESC [ 1 ; 5 C` | 同上 |
| `Alt+←` | `ESC b`（readline） | Alt 作为 Meta 前缀 |
| `Alt+→` | `ESC f` | 同上 |

实现点：`resolveKeySequence` 在 `kind === 'cursor'` 分支先判断 `ctrl|alt`，命中则返回修改键序列或 `ESC b/f`；否则维持现状。

长按连发：`TerminalKeyBar` 增加 `pointerdown` 起一个 400ms 延迟 + 60ms 间隔的定时器，`pointerup/pointercancel/pointerleave` 清除；仅对 `cursor` 与 `del` 生效，避免误触 Ctrl/Alt 粘滞。

这两项列入 **P1**，不阻塞结构切换。

---

## 3. 问题二：移动端 UI/交互结构是否需要切换

### 3.1 判定

**需要。** 依据四条：

1. **平台结构缺失**（Nielsen「符合现实世界」、Jakob 定律）：移动端沿用桌面的「顶栏分组下拉」，而 Android 平台惯例是底部导航承载 3–5 个一级目的地。当前 24 个子项全靠一个抽屉，Hick 定律下决策成本高。
2. **触控目标系统性不达标**（WCAG 2.5.8 / Material 48dp）：顶栏 8 个目标全部 29–44px 高。这不是个别疏漏，是缺令牌层。
3. **视觉层级未统一**（CRAP 之 Repetition/Contrast）：同一「页面标题」有 4 种写法（`text-xl font-semibold`、`text-xl font-bold`、`text-sm text-slate-400`、无标题）。
4. **主操作不可常驻**（Fitts 定律、NN/g「高频重要功能直达」）：列表页的创建动作随滚动消失。

### 3.2 不做什么

- **不引入** Tailwind 之外的组件库、不引入构建链、不迁移到 Vue 之外框架。当前零构建 ESM + 本地 Tailwind 是有效资产，换掉代价远大于收益。
- **不重做** 暗色 cyber 视觉语言。色族克制（1 主题色 + 1 强调色）符合《界面设计核心规范》§1，保留。
- **不推翻** 终端键栏方案。它已实测达标。

---

## 4. 目标 / 非目标 / 约束

**目标**
1. 移动端建立平台级结构：底部导航 + 页面级主操作 + 抽屉收纳低频项。
2. 建立令牌层，消除散落的 `text-[10px]`、裸 Hex、emoji 图标。
3. 统一页面骨架与标题层级，所有列表页有统一空态/加载/错误三态。
4. 全部可点目标移动端 ≥ 44px，桌面端 ≥ 24px。
5. 保持桌面端现有交互不变（避免牺牲桌面效率）。

**非目标**
- 不做主题切换/亮色模式。
- 不做 i18n、不做多租户。
- 不改后端契约与路由路径（仅新增可选 query）。

**约束**
- 零构建、零新依赖、`wwwroot/app` 内纯 ESM。
- 现有门禁全通过：`FE-STORAGE`、`FE-IMPORT-BOUNDARY`、`FE-TEMPLATE-REF`、`FE-TEMPLATE-WINDOW`、`FE-FILE-SIZE-LIMIT`、`FE-CONTAINER-HEIGHT-LIMIT`、`FE-TOOLBAR-OVERFLOW-SAFETY`、`FE-THEME-FORM-CONTROL-DARK`。
- 单文件 ≤ 400 行（非 views），views ≤ 2000 行。

---

## 5. 设计依据（原则 → 决策映射）

| 原则/规律 | 本方案的具体落点 |
| :--- | :--- |
| Nielsen #1 系统状态可见 | 全局连接状态条；插件/会话状态徽章统一为同一套 Status Token |
| Nielsen #3 用户控制与自由 | 所有破坏性操作保留确认；新增可撤销的「清屏」「关闭标签」Undo |
| Nielsen #5 错误预防 | 危险操作（宿主穿透、清空历史）统一 `btn-danger` + 二次确认，不靠颜色单独表达 |
| Nielsen #6 识别优于记忆 | 底部导航常驻一级目的地；命令面板补移动端入口 |
| Nielsen #7 灵活性与效率 | 桌面保留快捷键与下拉；移动端用长按/FAB 承担同一语义 |
| Nielsen #8 美观与简约 | 移除 emoji 图标（顶栏/按钮 115 处优先），改为单色 SVG，`currentColor` 随文本 |
| Fitts 定律 | 底部导航目标高 56px；FAB 56×56；高频操作置于拇指区 |
| Hick-Hyman | 一级目的地从 24 项降到 5 项（底部）+ 分级抽屉 |
| Jakob 定律 | 移动端采用底部导航 + 顶部栏返回，符合 Android 惯例 |
| Gestalt 邻近/相似 | 页面分三区：标题区 / 操作区 / 内容区，间距用 `4/8/12/16/24` 阶梯 |
| 渐进式披露 | 高级参数（Agent 配置、转码高级项）默认折叠 |
| 认知负荷 | 每个列表页只保留 1 个主 CTA |
| CRAP 对齐 | 页面统一左对齐栅格，标题基线一致 |

---

## 6. 信息架构（IA）

### 6.1 功能清单与入口语义

当前 24 个路由按「用户任务」重编为 5 个一级目的地。分类依据是用户心智模型（我要做什么），不是后端 Controller 结构。

| 一级目的地 | 路由 | 子项 | 桌面入口 | 移动入口 |
| :--- | :--- | :--- | :--- | :--- |
| 概览 | `/` | — | 顶栏直达 | 底部导航 |
| 终端 | `/terminal` | 容器/宿主/SSH 标签 | 顶栏「运维控制」下拉 | 底部导航（高频） |
| 文件 | `/files` | 容器/宿主/挂载点 | 「存储与媒体」下拉 | 底部导航 |
| 运维 | `/remote-hosts` `/commands` `/workflows` `/schedules` `/services` `/plugins` `/system` `/history` `/logs` `/keys` | 10 项 | 「运维控制」「安全与审计」下拉 | 底部导航 → 二级列表页 |
| 网络 | `/gateway` `/frp` `/easytier` | 3 项 | 「网络与穿透」下拉 | 底部导航 → 二级列表页 |

> 存储与媒体（挂载、备份同步、转码）归入「文件」二级页，因为用户心智上它们都是「数据放在哪、怎么同步」。

### 6.2 底部导航选型

**5 个目的地**：概览 / 终端 / 文件 / 运维 / 网络。

选择理由：
- 终端与文件是移动端最高频的两个场景（应急排障、改配置），符合 Fitts 与高频直达。
- 「运维」「网络」作为集合入口，进入后是分组列表页，避免底部导航承载 10 项。

```text
┌─────────────────────────────┐
│  ← 运维                     │  顶部 App Bar（56）
│                             │
│  远程主机                    │  分组列表（L2）
│  多协议远端服务器管理         │
│  ─────────────────────      │
│  指令管理                    │
│  ─────────────────────      │
│  工作流编排                  │
│                             │
├─────────────────────────────┤
│  ⌂    ▣    ▤    ⚙    ⇄     │  底部导航（56 + 安全区）
│ 概览 终端 文件 运维 网络      │
└─────────────────────────────┘
```

### 6.3 命令入口优先级矩阵

| | 低频 | 高频 |
| :--- | :--- | :--- |
| **高重要** | 恢复/备份/回滚 → 运维二级页显式入口 | 终端连接、文件上传 → 页面主 CTA |
| **低重要** | 日志级别、密钥轮换 → 更多菜单 | 刷新、筛选 → 就近工具栏 |

危险操作（宿主穿透、清空历史、终止会话）即便高频也保持二次确认，但**不做**每步确认。

---

## 7. 设计令牌（Design Tokens）

现有实现混用裸 Hex 与 Tailwind 类。建立三层令牌，全部落在 `style.css` 的 CSS 变量 + `tailwind.config.js` 映射，业务组件只引用语义层。

### 7.1 基础层（Primitive）

沿用现有 cyber 色板，不改视觉语言。

```css
:root {
  /* 中性 70~90% */
  --p-bg:        #070b14;
  --p-surface:   #0d1526;
  --p-surface-2: #121d36;
  --p-line:      #1d2c4a;
  --p-text:      #e2e8f0;
  --p-text-dim:  #94a3b8;
  --p-text-mute: #64748b;

  /* 主题色 5~20% */
  --p-brand:     #22d3ee;
  --p-brand-soft:#67e8f9;

  /* 强调 1~5% */
  --p-accent:    #a78bfa;

  /* 语义状态 */
  --p-ok:        #10b981;
  --p-warn:      #f59e0b;
  --p-danger:    #f43f5e;
  --p-info:      #3b82f6;
}
```

### 7.2 语义层（Semantic）

```css
:root {
  --color-bg:            var(--p-bg);
  --color-surface:       var(--p-surface);
  --color-border:        var(--p-line);
  --color-text:          var(--p-text);
  --color-text-secondary:var(--p-text-dim);
  --color-action:        var(--p-brand);
  --color-action-soft:   var(--p-brand-soft);
  --color-status-ok:     var(--p-ok);
  --color-status-warn:   var(--p-warn);
  --color-status-danger: var(--p-danger);

  /* 间距阶梯 4/8/12/16/24/32/48 */
  --space-1: 4px;  --space-2: 8px;  --space-3: 12px;
  --space-4: 16px; --space-5: 24px; --space-6: 32px; --space-7: 48px;

  /* 字号阶梯（移动端基线） */
  --text-page:   20px;  /* 页面标题 */
  --text-section:16px;  /* 分组标题 */
  --text-body:   14px;  /* 正文/表单 */
  --text-meta:   12px;  /* 辅助信息，最小 12px */

  /* 圆角 */
  --radius-sm: 6px; --radius-md: 10px; --radius-lg: 14px; --radius-pill: 999px;

  /* 触控 */
  --hit-min: 44px;      /* 移动端最小可点区域 */
  --hit-min-desktop: 24px;
  --nav-height: 56px;
  --safe-b: env(safe-area-inset-bottom, 0px);
}
```

### 7.3 组件令牌（Component）

```css
:root {
  --btn-primary-bg:   var(--color-action);
  --btn-primary-text: var(--p-bg);
  --btn-danger-border: var(--color-status-danger);
  --card-bg:          var(--color-surface);
  --card-border:      var(--color-border);
  --nav-bg:           rgba(7, 11, 20, 0.92);
}
```

> 验收：新增代码**禁止**出现 `#xxxxxx`、`text-[10px]`、`text-[9px]`。用 Design Token Gate 拦截（§12）。

---

## 8. 移动端布局规范

### 8.1 页面骨架（统一三段式）

所有页面使用同一骨架，消除标题层级混乱（E4）。

```text
┌──────────────────────────────┐
│ App Bar 56px                 │  ← 返回（二级页）+ 标题 20px + 右操作（≤2 个）
├──────────────────────────────┤
│ 操作区（可选）                │  ← 搜索/筛选，粘性，滚动时收起
├──────────────────────────────┤
│                              │
│ 内容区                        │  ← 卡片列表 / 表格（横向滚动）
│                              │
│                              │
├──────────────────────────────┤
│ 底部导航 56px + safe-area     │
└──────────────────────────────┘
```

规则：
- 一级页 App Bar 只有标题 + 最多 1 个图标操作（更多菜单）。
- 二级页 App Bar 必须有返回。
- 主 CTA：列表页用 FAB（56×56，距底部导航 16px），表单页用底部常驻按钮。

### 8.2 页面标题规范

| 层级 | 令牌 | 用法 |
| :--- | :--- | :--- |
| 页面标题 | `--text-page` 20px / 600 | 每页唯一 |
| 分组标题 | `--text-section` 16px / 500 | 卡片区块 |
| 正文 | `--text-body` 14px | 列表主信息 |
| 辅助 | `--text-meta` 12px | 时间、来源、状态 |

**禁止** `text-[9px]` 与 `text-[10px]`（E5：451 处中 179 处为 9/10px，需优先清理）。

### 8.3 组件规范

| 组件 | 规格 | 状态必须覆盖 |
| :--- | :--- | :--- |
| Button | 高 36（xm）/ 44（md）；圆角 `--radius-sm` | default/hover/focus-visible/active/disabled/loading |
| Icon Button | 视觉 20px，命中区 ≥ 44×44 | 同上 + `aria-label` |
| List Item | 高 ≥ 56px，主标题 14 + 副标题 12 | default/pressed/selected/disabled |
| Card | `--card-bg` + 1px `--card-border`，间距 `--space-4` | — |
| Empty State | 图标 48 + 主文案 14 + 引导按钮 | 必须提供下一步动作 |
| Bottom Nav | 高 56 + `--safe-b`，最多 5 项 | active/inactive/badge |
| FAB | 56×56，距底 16 | default/pressed/disabled |

### 8.4 图标规范

替换 emoji 图标（E6：顶栏/按钮 115 处优先，其余随页面重构逐步清理）。约束：
- 单色描边 SVG，`stroke="currentColor"`，`viewBox="0 0 24 24"`，线宽 1.5。
- 24px 为基准，16px 与 32px 需单独验清晰度。
- 不写字母缩写，不用装饰性四角星。
- 落地为 `components/AppIcon.js` + `utils/icons.js`（纯路径数据，可单测）。

---

## 9. 交互设计模式选择

| 场景 | 模式 | 决策依据 |
| :--- | :--- | :--- |
| 一级目的地切换 | Bottom Navigation（移动）/ 顶栏下拉（桌面） | Jakob 定律 + 跨端一致语义 |
| 二级模块集合 | 分组列表页（L2） | Hick 定律：24 项降为 5 项后按需展开 |
| 列表主操作 | FAB | Fitts：拇指区、常驻 |
| 低频操作 | 更多菜单 ⋯ / Context Menu | 渐进式披露 |
| 批量删除 | 多选 + 底部操作条 | NN/g 批量操作模式 |
| 危险确认 | Dialog（必要时输入确认词） | Nielsen #5 |
| 长任务 | 顶部进度条 + 可取消 | Nielsen #1 |
| 空态 | Empty State + 主 CTA | 错误恢复 |
| 移动端详情 | 独立页（非弹窗） | Android 惯例，避免多层弹窗 |
| 终端辅助键 | 底部固定软键栏（已实现） | Fitts + 拇指区 |

---

## 10. TXT UI 预览

### 10.1 概览页（移动）

```text
┌─────────────────────────────────┐
│ LWT   概览                  ⋯    │
├─────────────────────────────────┤
│ ┌───────────┐ ┌───────────┐    │
│ │ 已存指令   │ │ 定时任务   │    │
│ │    12     │ │   3 / 5   │    │
│ └───────────┘ └───────────┘    │
│ ┌───────────┐ ┌───────────┐    │
│ │ 今日执行   │ │ 今日失败   │    │
│ │    8      │ │    0      │    │
│ └───────────┘ └───────────┘    │
│                                 │
│ 最近执行              全部历史 › │
│ ┌─────────────────────────────┐ │
│ │ ✓ 步骤 1            手动    │ │
│ │ 2026-11-08 11:34 · 6ms      │ │
│ └─────────────────────────────┘ │
│                                 │
│ 即将执行                        │
│   暂无启用中的定时任务           │
│                                 │
├─────────────────────────────────┤
│  ⌂      ▣      ▤      ⚙     ⇄   │
│ 概览   终端   文件   运维   网络  │
└─────────────────────────────────┘
```

### 10.2 运维二级列表页（移动）

```text
┌─────────────────────────────────┐
│ ←  运维                    搜索  │
├─────────────────────────────────┤
│ 远程主机                     10  │
│ 多协议远端服务器管理              │
├─────────────────────────────────┤
│ 指令管理                     12  │
│ Linux 常用脚本库与执行           │
├─────────────────────────────────┤
│ 工作流编排                    3  │
│ 串并行流水线                     │
├─────────────────────────────────┤
│ 定时任务                      5  │
│ Cron 周期调度                   │
├─────────────────────────────────┤
│ 服务运维                     24  │
│ Systemd / Docker                │
│                                 │
│                          ┌────┐ │
│                          │ ＋ │ │  ← FAB
│                          └────┘ │
├─────────────────────────────────┤
│  ⌂      ▣      ▤      ⚙     ⇄   │
└─────────────────────────────────┘
```

### 10.3 终端页（已实现，仅结构对齐）

```text
┌─────────────────────────────────┐
│ ←  终端  [容器1][宿穿]      ⋯    │
├─────────────────────────────────┤
│  abc8e1f6abe0:/app# ls -la      │
│  total 48                       │
│  drwxr-xr-x  root root  app     │
│  -rw-r--r--  root root  app.dll │
│                                 │
│                                 │
├─────────────────────────────────┤
│ Esc Tab Ctrl Alt ⇧ ← ↑ ↓ → ⏎   │
│ ⇤ ⇥ ⇞ ⇟ Del / - | ~ `           │
│ 粘贴                            │
└─────────────────────────────────┘
```

### 10.4 文件页（移动，修复 E1/E7）

```text
┌─────────────────────────────────┐
│ ←  文件              [容器][宿主] │
├─────────────────────────────────┤
│ ⌂ / app                         │
│ 🔍 搜索当前目录                  │
├─────────────────────────────────┤
│ 📁 bin                 12 项    │
│ 📁 dev                          │
│ 📁 etc                          │
│ 📄 appsettings.json   2.1 KB    │
│ 📄 LinuxWebTool.dll   8.4 MB    │
│                                 │
│                          ┌────┐ │
│                          │ ⬆  │ │  ← FAB：上传/新建菜单
│                          └────┘ │
├─────────────────────────────────┤
│  ⌂      ▣      ▤      ⚙     ⇄   │
└─────────────────────────────────┘
```

### 10.5 桌面端（保持不变，仅补令牌）

```text
┌──────────────────────────────────────────────────────────┐
│ LWT LinuxWebTool  概览 运维控制▾ 存储与媒体▾ 网络▾ 安全▾  │
│                                    🔍 ⌘K  📌  ●admin ⚙ 退出│
├──────────────────────────────────────────────────────────┤
│  已存指令 12   定时任务 3/5   今日执行 8   今日失败 0      │
│                                                          │
│  最近执行                                      全部历史 › │
│  ┌────────────────────────────────────────────────────┐  │
│  │ 时间               名称       来源    状态   耗时   │  │
│  │ 2026-11-08 11:34   步骤 1     手动    成功   6ms    │  │
│  └────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────┘
```

### 10.6 键栏补充：词级移动（P1）

```text
当前：
  Esc Tab Ctrl Alt ⇧ ← ↑ ↓ → ⏎

P1 新增（不增加行数，改为长按触发）：
  长按 ←  →  连续移动
  Ctrl + ← →  按词移动（ESC[1;5D）
  Alt  + ← →  按词移动（ESC b / ESC f）
```

---

## 11. 分期实施

| 阶段 | 内容 | 交付物 | 验收 |
| :--- | :--- | :--- | :--- |
| **P0 修复** | 历史分页 `1 / {"value": 1}`；键栏标签 `title` 已补；emoji 图标盘点清单 | 1 处模板修复 + 清单 | 分页显示 `1 / 1`；门禁通过 |
| **P1 令牌层** | `style.css` 语义令牌；`tailwind.config.js` 映射；`AppIcon.js` + `icons.js`；替换顶栏 emoji | 3 个文件 | Design Token Gate 通过；顶栏无误渲染差异 |
| **P2 移动结构** | `MobileTabBar.js`、`AppBar.js`、`Fab.js`；路由 meta 增加一级分组；`AppLayout` 分支渲染 | 4 个文件 + 布局改动 | 移动端 5 项底部导航；桌面无变化；触控 ≥44px |
| **P3 页面骨架** | 统一页面标题组件；列表空态组件；FAB 接入远程主机/文件/插件 | 2 个组件 + 3 页改动 | 标题层级一致；主 CTA 常驻 |
| **P4 键栏增强** | 词级移动（Ctrl/Alt+方向）；长按连发 | `terminalKeys.js` + `TerminalKeyBar.js` | 单测覆盖 8 个新序列；vi/bash 实测 |

P0 可立即做。P1–P3 有依赖顺序。P4 独立。

---

## 12. 可测验收标准

### 12.1 自动化门禁（新增，接入 `frontend-gate.cjs`）

| 门禁 ID | 规则 | 阻断条件 |
| :--- | :--- | :--- |
| `FE-TOKEN-ONLY` | views/components 禁止裸 Hex（`#rrggbb`）与 `text-[9px]/[10px]/[11px]` | 新增即失败，存量进 baseline |
| `FE-HIT-TARGET` | 移动端断点下 `button`/`[role=button]` 含 `min-h-11` 或 `--hit-min` | 顶部/页面主操作区强制 |
| `FE-PAGE-HEADING` | 每个 view 必须导出页面标题（`pageTitle` 或 `<h1>` 唯一） | 缺失即失败 |
| `FE-EMPTY-STATE` | 含 `v-for` 的列表必须有 `v-if="!items.length"` 空态 | 缺失即失败 |
| `FE-ICON-EMOJI` | 业务代码禁止 emoji 充当图标（白名单外） | 新增即失败 |

### 12.2 单元 / 组件测试

- `tests/frontend/terminal-word-motion.test.mjs`：8 个新序列（Ctrl/Alt × ←→，两种 DECCKM）。
- `tests/frontend/mobile-nav-contract.test.mjs`：底部导航最多 5 项、每项有 `aria-label`、active 语义正确。
- `tests/frontend/design-token-registry.test.mjs`：语义令牌齐全且无重复定义。

### 12.3 人工可用性矩阵

| 场景 | 期望 | 方法 |
| :--- | :--- | :--- |
| 新用户找「终端」 | ≤ 1 次点击 | 首次点击测试 |
| 新用户找「定时任务」 | ≤ 3 次点击 | Tree Testing |
| 列表页创建 | 滚动任意位置都能点到 | 视觉检查 |
| 触控目标 | 全部 ≥ 44×44 | Playwright 批量测量 |
| 字号 | 最小 12px | 静态扫描 |
| 安全区 | 底部导航不被手势条遮挡 | iOS 真机 |
| 终端词移动 | vi 中 Ctrl+← 跳词 | 真机 |

---

## 13. 回退方式

- 令牌层：CSS 变量只新增不改名，回退删除新增块即可。
- 移动结构：`AppLayout` 用 `isCompact` 分支渲染，桌面路径零改动；回退移除分支。
- 组件：新增文件不被引用即无副作用。
- 门禁：新规则写入 baseline 后可单独关闭。
- P0 分页修复：单行模板修改，可独立回滚。

---

## 14. 风险与已知限制

| 风险 | 说明 | 缓解 |
| :--- | :--- | :--- |
| 图标替换工作量 | 顶栏/按钮 115 处，模板内共 417 处，且部分在长模板中 | 分批：先顶栏与底部导航，再逐视图；保留 emoji 白名单直到清零 |
| 底部导航与抽屉职责重叠 | 过渡期两套入口并存 | 移动端进入运维/网络后隐藏抽屉；抽屉仅作二级页 |
| 令牌改造触碰存量样式 | 现有类名大量依赖 Tailwind 字面量 | 只新增语义层，不重命名现有类；灰度逐页迁移 |
| 48dp 与 44pt 差异 | Android 48dp、iOS 44pt、WCAG 24px 是三个标准 | 统一取 44px 作为最小命中区，Android 关键操作 48px |
| 真机未验证 | 当前仅 Playwright 触摸上下文 | 上线前 iPhone/Android 各过一遍 |
| 桌面端回归 | 分支渲染可能影响桌面 | 桌面路径保持原 DOM，仅加 `md:hidden`/`hidden md:flex` |

---

## 15. 与现有基础设施的复用评估

| 现有资产 | 复用方式 | 结论 |
| :--- | :--- | :--- |
| 本地 Tailwind + `tailwind.config.js` | 扩展语义色与 spacing，不改构建 | 复用 |
| `style.css` 的 `.panel/.btn/.input/.badge` | 作为组件令牌载体 | 复用 |
| `navGroups.js` | 增加 `primary` 字段标记一级目的地 | 扩展 |
| `CommandPalette.js` | 移动端增加入口 | 复用 |
| `ToastHost/ModalHost` | 保持 | 复用 |
| `terminalKeys.js` / `TerminalKeyBar.js` | P4 增量 | 扩展 |
| 第三方 UI 库 | 不引入 | — |

**不引入库的理由**：项目是零构建 ESM + 本地 Tailwind，引入 Material/Fluent 类库会带来构建链或大量未用 CSS。底部导航、FAB、AppBar 都是小体量组件（合计 < 300 行），自建成本低于整合成本，且能完全对齐现有 cyber 令牌。

> 业界参考（设计层面，非代码依赖）：Material 3 的 Navigation Bar 与 FAB 规格、Fluent 2 的 Command Bar 分组、Carbon 的 Data Table 移动降级策略。均只借鉴规格，不引入代码。

---

## 16. 设计评审清单（对照参考知识库 §07）

- [x] 明确用户、任务、对象、场景、非目标
- [x] 功能树与导航结构，分类依据用户任务
- [x] 核心命令可达，低频关键命令可发现
- [x] 主路径、返回、取消、错误恢复
- [x] 内容分组、视觉层级、间距阶梯
- [x] 令牌与组件采用，例外记录
- [x] 桌面与移动分别设计，非等比例缩放
- [x] 加载/空/错误/无权限状态
- [ ] 并发、乱序、取消的状态契约（待 P2 细化）
- [x] 无障碍、触控、缩放、长文本
- [ ] 双轨验收证据（待实施后补）
- [x] 未验证假设、取舍、风险、回退

---

## 17. 参考来源

- 项目内：`docs/mobile-terminal-keybar-and-soft-keyboard-architecture-plan.md`、`AGENTS.md`、`frontend-gate.cjs`
- 知识库：《00-UI和交互设计工程》《02 信息架构与功能菜单设计》《03 布局视觉与设计系统》《04 桌面 Android 与跨端交互模式》《06 可用性测试与工程质量门禁》《07 完整案例与设计评审清单》《界面设计核心规范》
- 标准：WCAG 2.2（2.5.8 Target Size）、Material 3 Navigation Bar、Apple HIG 触控目标、Nielsen 十大可用性原则

---

## 18. 实施记录（P0–P4 已全部落地）

实施日期：2026-12-13。基于本方案 §11 的分期，P0–P4 全部完成，并在 Dev 实例 `http://10.126.1.70:5271` 验收。

### 18.1 新增文件

| 文件 | 职责 |
| :--- | :--- |
| `utils/icons.js` | 单色描边图标路径注册表（纯数据，可单测） |
| `components/AppIcon.js` | 图标渲染，`currentColor` 自适应，装饰/语义两态 |
| `components/MobileTabBar.js` | 移动端底部导航（5 项，56px + 安全区） |
| `components/PageHeader.js` | 页面骨架：返回 + 标题 + 右侧操作 |
| `components/EmptyState.js` | 统一空态：图标 + 文案 + 引导动作 |
| `components/Fab.js` | 浮动主操作按钮（56×56，桌面端自动隐藏） |
| `components/ActionSheetHost.js` | 移动端底部动作面板 |
| `components/CredentialDialog.js` | 凭据修改弹窗（从 AppLayout 抽离，解行数上限） |
| `store/sheet.js` | 底部动作面板状态 |
| `views/CollectionView.js` | 分组集合页（`/ops`、`/network`、`/storage`、`/security`） |
| `tests/frontend/mobile-ui-navigation-and-icons.test.mjs` | 20 项：词级移动、图标注册表、导航结构 |

### 18.2 修改文件

| 文件 | 变更 |
| :--- | :--- |
| `style.css` | 三层设计令牌（基础/语义/组件）；图标、命中区、底部导航、页面骨架、空态、FAB 样式 |
| `utils/navGroups.js` | 新增 `PRIMARY_TABS`、`DESKTOP_GROUPS`、`collectionPath`、`isTabActive` 等；桌面端分组保持 5 入口 18 子模块不变 |
| `router/index.js` | 新增 4 个集合页路由 |
| `components/AppLayout.js` | 顶栏 emoji 换 `AppIcon`、命中区补 44px、移动端抽屉收纳账号操作、挂载底部导航与动作面板；行数 356 → 333 |
| `views/RemoteHostsView.js` | 标题换 `PageHeader`、空态换 `EmptyState`、移动端 `Fab` |
| `views/FilesView.js` | 标题换 `PageHeader`、移动端 `Fab` + 动作面板（新建文件夹/上传） |
| `components/plugins/PluginQuickDock.js` | `📌` 换 `star` 图标 |
| `utils/terminalKeys.js` | 词级移动：Ctrl+←→ 发 `ESC[1;5D/C`，Alt+←→ 发 `ESC b/f` |
| `components/TerminalKeyBar.js` | 长按连发（400ms 延迟 + 60ms 间隔，仅方向键与 Del） |
| `views/HistoryView.js` | **修复**：`totalPages` 由 `reactive({get value})` 改为 `computed`，消除 `1 / {"value": 1}` |
| `frontend-gate.cjs` | 新增 4 条门禁规则 + 基线冻结存量 |
| `frontend-gate-baseline.json` | 冻结存量：`FE-TOKEN-ONLY` 41、`FE-ICON-EMOJI` 37、`FE-EMPTY-STATE` 18、`FE-PAGE-HEADING` 13 |

### 18.3 新增门禁与存量基线

| 门禁 | 规则 | 存量（已冻结，只减不增） |
| :--- | :--- | :--- |
| `FE-TOKEN-ONLY` | 禁止裸 Hex 与 `text-[9px]/[10px]` | 41 条 |
| `FE-PAGE-HEADING` | 每个视图必须有 `<h1>` 或 `<PageHeader>` | 13 条 |
| `FE-EMPTY-STATE` | 有列表就必须有空态 | 18 条 |
| `FE-ICON-EMOJI` | 按钮内禁止 emoji 充当图标 | 37 条 |

> 存量已按「基线只减不增」写入 `frontend-gate-baseline.json`，存量清理随页面重构逐步推进，新增代码立即受约束。

### 18.4 验收实测（Dev 实例）

| 项 | 结果 |
| :--- | :--- |
| 底部导航 | 5 项（概览/终端/文件/运维/网络），高 56px，`bottom: 844`（贴底 + 安全区） |
| 触控目标 | 顶栏按钮由 29–44px 提升到 44×44 |
| 页面骨架 | 远程主机标题 20px，与其余页面统一 |
| 空态 | 远程主机空态为图标 + 文案 + 引导按钮 |
| FAB | 56×56，距底 72px；桌面端隐藏 |
| 集合页 | `/ops` 列出 8 个模块，底部导航「运维」高亮 |
| 底部占位 | `main` 的 `padding-bottom: 68px`，内容不被遮挡 |
| 词级移动 | `Ctrl+←`→`^[[1;5D`、`Ctrl+→`→`^[[1;5C`、`Alt+←`→`^[b`、`Alt+→`→`^[f` |
| 长按连发 | 900ms 长按 ↑ 产生 3 次 `^[[A` |
| 分页 | 执行历史显示 `1 / 1`，不再出现 `{"value": 1}` |
| 桌面回归 | 底部导航与 FAB 隐藏、顶栏 5 个下拉菜单与退出按钮正常、下拉可展开 |
| Console | 0 errors |

### 18.5 自动化验证

- `frontend-gate.cjs`：104 个文件，零新增违规
- `tests/frontend/*.test.mjs`：159 项全通过（原 139 + 新增 20）
- 改动文件 ESLint：零新增问题（`FilesView.js` 的 `catch {}` 与 `RemoteHostsView.js` 的 `no-control-regex` 为改动前存量）

### 18.6 验收中发现并修复的问题

1. **`v-if`/`v-else` 被 FAB 打断**：把 FAB 从两个分支之间移到模板末尾，恢复相邻性。
2. **底部占位被 Tailwind 覆盖**：`py-4` 简写重置 `padding-bottom`，改用双类选择器 `.mobile-tabbar-space.mobile-tabbar-space` 提高特异性。
3. **AppLayout 误删函数**：refactor 时误删 `handleLogout` 与 `isActive`，已恢复并清理未使用 import。

### 18.7 未完成 / 后续

- 存量 109 条违规（41 + 37 + 18 + 13）未清理，按「基线只减不增」随页面重构推进。
- 真机未验证：iOS Safari / Android Chrome 的底部导航安全区、软键盘联动需实机复核。
- 其余视图（Plugins、Commands、EasyTier 等）尚未接入 `PageHeader` / `EmptyState`，其门禁项仍在基线中。

---

## 19. 移动端设计令牌与控件等高规范

实施日期：2026-12-17。参考 `TerminalView` 移动端紧凑化实践（`sm:hidden` 单行操作区、`btn-xs` 紧凑视觉档、按需折叠工具抽屉），针对「工具栏内输入框与按钮高度不齐、按钮被 44px 热区撑得臃肿」问题，建立一套移动端专属令牌与控件契约。

### 19.1 断点与令牌位置

- 断点：`@media (max-width: 767px)`，与现有 `components.css` / `shell.css` / Tailwind `md:` 断点一致。
- 令牌文件：`app/design-system/tokens.primitive.css` 末尾的 `@media (max-width: 767px) { :root { ... } }` 块。

### 19.2 令牌表

| 令牌 | 值 | 用途 |
| :--- | :--- | :--- |
| `--mobile-control-h` | `36px` | 常规控件等高：工具栏/表单中的 `.input` `.select` `.btn`（含工具栏内的 `.btn-xs`） |
| `--mobile-control-h-sm` | `32px` | 紧凑控件档：卡片操作、筛选胶囊、独立 `btn-xs` |
| `--mobile-control-px` | `10px` | 控件水平内边距 |
| `--mobile-control-font` | `13px` | 控件字号（紧凑档保持 `--font-meta` 12px） |
| `--mobile-btn-gap` | `6px` | 按钮内图标与文字间距 |
| `--mobile-radius-control` | `var(--radius-md)`（8px） | 控件圆角（与桌面 `.btn` 及 `.input` 视觉统一） |
| `--mobile-toolbar-pad` | `6px 8px` | 移动端单行工具栏内边距 |
| `--mobile-toolbar-gap` | `6px` | 工具栏控件间距 |
| `--mobile-card-pad` | `12px` | 卡片内边距基线 |
| `--mobile-section-gap` | `12px` | 区块/分组间距 |
| `--mobile-hit-inflate` | `6px` | `.hit-target::after` 外扩热区 |

### 19.3 控件等高契约

- 同一工具栏行内：`.input` / `.select` / `.btn` / `.btn-xs` 均由 `.mobile-toolbar`（或 `.toolbar-row`）内的规则强制 `height: var(--mobile-control-h)`，严格等高、垂直居中；内边距、字号、圆角同步套用 `--mobile-*` 令牌。
- `.btn-xs` 全局移动端视觉高度为 `var(--mobile-control-h-sm)`（32px）；放入 `.mobile-toolbar` / `.toolbar-row` 时自动抬升到 36px 与输入框对齐。
- 触控热区不靠把视觉外观撑成 44px 方砖：`.btn.hit-target` 用 `::after { inset: -6px }` 将可点区域扩展至约 44px；列表行等非按钮仍可直接使用 `.hit-target` 的 44px 最小尺寸。

### 19.4 使用约定

1. 移动端单行工具栏统一使用 `class="... panel mobile-toolbar"`（或 `toolbar-row`），不再手写 `px-2 py-1.5 flex items-center gap-1.5`。
2. 禁止在 `.input` / `.select` 上叠加 `!py-1` / `!py-0.5` / `!h-7` 或 `py-*` 来"压高度"——会破坏与按钮的等高关系，应直接使用控件令牌。
3. 禁止在按钮上叠加 `!py-*`、`min-h-[44px]`、`min-h-[34px]` 等固定高度；需要紧凑档用 `btn-xs`，需要常驻工具栏用 `btn`。
4. 桌面端样式保持不变；仅在 `≤767px` 断点内由令牌接管。

### 19.5 验收口径

- 移动端视口（390×844）下，同一工具栏内 `.input` 与相邻 `.btn` 的计算高度差 = 0px，垂直中心线对齐。
- 工具栏按钮视觉高度 ≤ 36px，不再出现 44px 高方砖；点击热区仍满足 ≥44px（`hit-target`）。
- 表单内 `.input` / `.select` 与同排按钮等高；`textarea` 维持自动高度。
- `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 与 `node scripts/token-lint.cjs` 通过。
- 逐页迁移清单见 `scratch/mobile-token-adoption-list.md`（按节点统一收口各视图内私自写死的高度/内边距）。
