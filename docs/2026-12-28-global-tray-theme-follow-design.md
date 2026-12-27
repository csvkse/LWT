# 全局快捷托盘的主题与工作台配色跟随

2026-12-28 · 设计提案 · 仅涉及 WebHost 前端

## 1. 用户看到的变化

建议默认由全局主题决定明暗，前台工作台提供底色倾向和强调色。回到普通页面立即恢复主题原色。首版不增加开关，沿用工作台已有的配色偏好。这样在浅色主站打开深色编辑器时，托盘仍是浅色，按钮和边框能传达当前上下文。

以截图中的 Paseo 为例，若实际采样为近黑底、绿色强调色，深色托盘应呈低饱和石墨底，标题图标与“打开”使用同一绿色系。AO 即使排在第一行也不参与取色。若页面只有灰黑底可采，按钮保留主题色。截图仅用于说明视觉目标，不能据此判断采样结果。

| 部位 | 视觉处理 | 保持不变 |
| --- | --- | --- |
| 遮罩、主面板 | 遮罩保留宿主透明度，面板使用不透明抬升表面，减少大面积蓝灰色块 | 点击外部关闭、圆角、阴影与安全区 |
| 工作区、快捷工具 | 行底与面板相邻一级，轻边界，悬停再加浅强调色，图标底弱化 | 长标题截断、状态文字和图标 |
| 操作 | “打开”用实心强调色，关闭用次级文字色，“全部关闭”沿用危险色 | 二次确认、运行和最小化语义 |
| 固定工具、全局快搜 | 桌面侧浮层与主面板同色，窄屏展开区和页脚用细线分隔，去掉突兀深色条 | 搜索入口、滚动和键盘行为 |

范围限于托盘弹层。悬浮球、搜索对话框、工具浮窗、插件内部样式与后端均不改。

## 2. 本地实现与限制

下列路径相对于 `src/LinuxWebTool.WebHost/wwwroot/app/`。

- `store/theme.js` 管理系统偏好及显式明暗选择，`design-system/tokens.semantic.css` 从 RGB 通道派生实体变量。托盘已有主题基础。不要新增持久化键。
- `components/WorkbenchTrayHost.js` 在 follow 模式监听 iframe，把采样交给条目，`slotStyle` 用 `buildWorkbenchPalette` 和 `paletteToCssVars` 在工作台槽位局部赋色。`store/workbenchTray.js` 已导出响应式 `activeEntry`。复用它，避免按列表顺序猜测前台应用。
- `components/GlobalTrayPopover.js` 通过 Teleport 挂到 body。主面板和 `GlobalTrayPinnedFlyout` 同属 `[data-global-tray]`，不在工作台槽位内。Vue 组件关系不能传递 DOM 祖先的 CSS 变量。这解释了工作台变色时托盘仍保留主站色的现象。
- `utils/workbenchColor.js` 的 follow 可根据采样自行选择明暗，仅有强调色时还会生成表面。直接展开整套变量可能反转主站明暗。`paletteToCssVars` 未成对输出 `--on-action`，而 `design-system/components.css` 的主按钮依赖它。只改 RGB 也可能留下祖先已计算的实体值。两类变量都需验证。
- 根目录未见 package.json，wwwroot 文件名检索未发现下表候选库。以下为静态适配评估，未安装依赖或实测体积。

## 3. 选型与设计依据

| 参考 | 可借鉴之处 | 决策 |
| --- | --- | --- |
| [Material 3 色彩角色](https://m3.material.io/styles/color/roles) 与 [Material Color Utilities](https://github.com/material-foundation/material-color-utilities) | 表面、主操作及其前景成对设计，HCT 可生成完整色阶 | 采用角色分层。全站需要种子色生成时再比较 HCT 与现有算法 |
| [Fluent 2 色彩](https://fluent2.microsoft.design/color) | 中性表面与品牌操作分离 | 用于约束染色范围，保留现有组件 |
| [Culori](https://culorijs.org/) | OKLCH 插值、色域转换 | 如 RGB 混色在高饱和样本上明显偏色，再以同一组截图做离线对比 |
| [XState](https://stately.ai/docs/machines) | 显式事件、守卫和状态图 | 当前只有同步派生，使用 Vue computed 与纯函数。以后引入异步重试或并行采样时再评估 |
| [CSS color-mix](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/color-mix) | 简化悬停色混合 | 可作渐进增强，关键色用本地 mixRgb 计算，便于对比度测试和旧 WebView 回退 |

首版新增运行时依赖为零。若后续引入库，先核查许可证、固定版本、本地 ESM 加载、CSP、增量传输体积及离线运行，再决定是否替换单个策略。

## 4. 数据流与状态机

```mermaid
flowchart LR
  T[主题语义变量] --> A[主题适配器]
  W[activeEntry] --> B[工作台适配器]
  A --> R[纯函数选择策略]
  B --> R
  O[globalTrayOpen] --> R
  R --> C[混色和对比度检查]
  C --> D[托盘根节点局部变量]
  D --> P[主面板和移动展开区]
  D --> F[桌面固定工具浮层]
```

新增 `utils/globalTrayColor.js`，导出纯函数 `resolveTrayColor({ open, theme, entry, forcedColors }) → { mode, sourceId, vars, reason }`。组件只负责提供快照和绑定结果。状态由当前输入推导，无独立可写 store，无定时器。下图的 Recheck 是瞬时选择点。

```mermaid
stateDiagram-v2
  [*] --> Closed
  Closed --> Recheck: 打开
  state Recheck <<choice>>
  Recheck --> Theme: 无来源或校验失败
  Recheck --> Preset: 有效固定预设
  Recheck --> Follow: 有效动态样本
  Theme --> Recheck: 上下文变化
  Preset --> Recheck: 上下文变化
  Follow --> Recheck: 上下文变化
  Theme --> Closed: 关闭
  Preset --> Closed: 关闭
  Follow --> Closed: 关闭
```

按表从上到下匹配。打开期间主题、系统强制颜色、前台条目、预设或样本变化均重新求值。

| 条件 | 状态与输出 |
| --- | --- |
| 未打开 | Closed，清空局部变量，跳过取色 |
| forced-colors 生效 | Theme，清空覆写，允许浏览器使用系统颜色 |
| 无前台、已最小化、非 active、非工作台 pane、neutral 或未知预设 | Theme，空变量 |
| 固定预设 | Preset，用 buildWorkbenchPalette(preset, null)，忽略旧样本 |
| follow 有有效表面或强调色 | Follow，只采用实际存在的通道，缺失项取宿主值 |
| 等待首样本、跨域不可读且无有效样本、校验失败 | Theme，等待已有响应式来源更新 |

**切换约束**：A 切到 B 时同一次渲染改用 B 或 Theme，不保留 A。迟到的 A 更新只能影响 A。对同一插件重载须核查采样生产端是否清空旧值并停止旧监听，若缺失，在原监听回调校验 frame 与加载代次。托盘不访问 iframe，不绕过跨域限制，也不记录页面内容。

## 5. 适配器、策略和设计变量

1. **主题适配器**在打开时读取 documentElement 的 computed style，取 surface、text、border、action、on-action 和状态色。监听已有主题响应源，若无响应式出口，仅在打开期间观察根 data-theme，关闭或卸载断开。监听 forced-colors 同样清理。禁止从已染色的面板反读，避免循环混色。
2. **工作台适配器**用 isColorPreset 校验，复用 workbenchColorMath.js 的 parseCssColor，兼容单一强调色与 { surface, accent }。只传递有限且在 0–255 范围的 RGB 三元组。不要把插件提供的字符串直接拼进 style。
3. **策略选择**按状态表执行。Theme 使用原 CSS。Preset 和 Follow 共用下列参数，区别仅在来源。首轮数值为设计起点，需经截图评审。

| 角色 | 建议初值，mixRgb 的比例为第二个颜色的权重 |
| --- | --- |
| 面板、行、图标底、页脚 | 工作台底色按面板、行、图标分层后占 95%，与宿主明暗相反时降至 8%，无表面时为 0 |
| 分隔线 | 由面板向前景方向混入 12% 或 17%，再按表面权重混入宿主边框 |
| 主操作 | 优先显式有彩强调色，深色模式下等比例提升较暗的 RGB 通道后再校正对比度，缺色时保持宿主操作组 |
| 悬停、按下 | 从新 action 向远离按钮文字亮度的黑或白分别混入 6%、12%，逐态校验 |
| 正文、说明、焦点 | 先用宿主文字和焦点色，不足时用 ensureContrast 校正 |

4. **对比度守卫**按 [WCAG 2.2](https://www.w3.org/TR/WCAG22/) 对最终合成底色计算 contrastRatio。普通文字及按钮文字至少 4.5∶1，关键图标、必要控件边界与焦点指示至少 3∶1。按钮从黑白中选三个状态最低对比度较高的一种。先回退整组按钮，再将表面染色权重逐次减半，最多三次。危险色和状态色不重映射。仍失败则清空覆写，若宿主基线也失败，单列阻断验收。
5. **输出适配器**在现有 data-global-tray 根绑定 Vue `:style="trayColor.vars"`，返回新对象以移除缺失键。优先用托盘专用变量控制表面，在 `design-system/components.css` 仅限定托盘内的面板、行和页脚，替换冲突的半透明背景工具类。对沿用工具类和按钮消费的角色同时输出实体与 RGB，例如 `--action`、`--action-rgb`、`--on-action`、`--on-action-rgb`，覆盖 hover、active、soft、focus。遮罩不消费局部表面色。禁止改 html、body 或共享 workspace-tray-panel 规则。首版切色不做动画，避免过渡帧失去对比度。

**设计交接**：在 Figma Variables 建立 Light / Dark 两个模式，使用 Panel、Row、Action、OnAction、Focus 等角色别名对应上表。组件变体覆盖默认、悬停、按下、焦点、确认和禁用。用 DevTools 的 Computed 面板核对实际变量与最终背景，在同一视口保留基线和候选截图。Figma 为可选评审工具，仓库 CSS 是实现依据。

## 6. 实施与验收

| 阶段 | 工作与通过条件 |
| --- | --- |
| 基线 | 固定同一工作区顺序，保存普通页、Paseo 和 AO 的明暗截图，记录面板、行、按钮和页脚实际 computed style |
| 测试先行 | 新建 tests/frontend/global-tray-color.test.mjs，先验证缺少解析器时失败，再覆盖状态表、非法输入、黑白极值、缺单通道、不可变输入和回退上限 |
| 开发 | 先完成纯函数和适配器，再接入 GlobalTrayPopover 与局部 CSS，检查浮层继承。无需修改全局主题持久化或新增采样器 |
| 集成 | 扩展 global-tray.test.mjs，真实触发打开、切换、最小化、恢复、关闭与重开。断言样式清除、焦点返回、滚动锁释放和 iframe 未重载 |
| 交付 | 评审截图和测试报告，经授权后仅做目标环境前端静态热更。记录原静态资源版本，异常时恢复同版 JS 和 CSS，刷新后复验 |

计划执行的仓库根目录命令：

```bash
node --experimental-vm-modules --test tests/frontend/global-tray-color.test.mjs tests/frontend/global-tray.test.mjs tests/frontend/workbench-color-follow.test.mjs tests/frontend/workbench-tray.test.mjs
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/token-lint.cjs
node scripts/verify-ui-and-agent-contracts.mjs
```

浏览器验收用 390×844、767 和 768 像素断点两侧、1440×900。明暗各跑一轮，使用悬浮球和 Alt+G 打开。

- 普通页与 neutral 对照宿主基线。深浅工作台交叉组合下检查主站明暗不翻转，切换主题无需重开。
- A 动态 → B 固定 → A 迟到采样 → B 最小化，期望依次为 A、B、B、宿主。模拟跨域无样本和同插件重载，确认没有残色。
- 展开 25 个固定工具，检查浮层同色、窄屏无横向溢出、末项可达、搜索可用。逐态检查对比度及键盘焦点，验证强制颜色模式。
- 连续开关 20 次，确认监听器数量回到基线，无新增 iframe 采样器、无 pageerror，托盘外其他弹层的颜色不变。

首版上线后若出现错色，先让解析器固定返回 Theme 以隔离动态策略。若布局或交互也回归，执行静态资源整版回退。本文只记录设计和待执行验证，不代表上述测试已通过。

## 7. 首版实现记录

- GlobalTrayHost 的 v-if 已负责 Closed 状态，GlobalTrayPopover 挂载期间观察 data-theme 和强制颜色设置。局部变量绑定在 Teleport 内的共同根节点，关闭时随组件销毁。
- 行背景统一选用不透明 surface-3，页脚沿用面板底色。主按钮按宿主明暗选择反向黑白文字，填充色同时对文字和各级表面采用 4.5∶1 的保守阈值。无法生成安全色组时整体退回宿主主题。按钮仅保留边框过渡，避免文字和填充跨明暗插值。
- 验证范围包括真实设计令牌的纯函数测试和隔离浏览器中的 Vue 托盘组件。模拟工作台数据及外部依赖，检查暗色跟随、亮色跟随、固定预设、最小化回退和关闭。未覆盖部署实例的真实插件采样、桌面侧浮层和手机真机布局。
