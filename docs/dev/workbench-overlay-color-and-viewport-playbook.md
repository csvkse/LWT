# 工作台浮层动态配色与移动端视口避让经验书

> 沉淀自 2026-12-28 迭代：全局快捷托盘秒级跟随工作台主色（`globalTrayColor.js` / `workbenchColor.js` / `GlobalTrayPopover.js` / `WorkbenchEnhancePopover.js`）、
> 移动端工作台悬浮坞软键盘避让（`FloatingActionDock.js` / `components.css` / `visualViewport.js`）、
> 移动端触摸拖拽与贴边吸附（`useMobileDockDrag.js` / `FloatingActionDock.js`）、以及移动端强缓存旧 CSS 的排障全过程。
> 本文按共性根因组织，不按时间线；配套门禁见 `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 的
> `FE-TRAY-COLOR-FOLLOW-CONTRACT` 与 `FE-DOCK-VIEWPORT-INSET-CONTRACT`。

---

## 1. 分析与处理流程

### 1.1 共性根因模型（先归类，再动手）

本轮症状只有 4 个根因类，全部属于「**同一事实被多处独立实现**」（第 4 类为「同一手势被多处独立消费」）：

| 根因类 | 表现 | 判据（一眼归类） |
| --- | --- | --- |
| **单一事实源缺失** | 托盘偏蓝、增强弹窗配色割裂、切主题按钮残留旧色 | 同一份「该用什么颜色 / 该距底多少」在 ≥2 个文件里各写一遍 |
| **契约过窄（白名单）** | `ao-vis` 这类 `activePane:'console'` 插件被整体回退默认主题 | 出现按「已知好值」枚举的白名单，而非按「已知坏值」枚举黑名单 |
| **测量口径错配** | 键盘弹出后悬浮坞反而比收起态更远 | 同一物理量（视口高度/差值）有两种以上取法，且混用 |
| **手势语义未仲裁** | 移动端拖拽吃掉单击/长按、拖到 iframe 上断流、松手误触 | 同一 `pointerdown` 同时被「点击」「长按」「拖拽」三套判定各自消费，没有唯一仲裁点 |

处理顺序固定为三步，**不要按症状逐个打补丁**：

1. **定位事实源**：`grep` 出该事实的所有消费点（本轮：`resolveTrayColor` 只有 2 个组件调用、`computeKeyboardInset` 只有 1 个组件调用，本身就是可疑信号）。
2. **收敛到唯一入口**：颜色收敛到 `resolveTrayColor`，视口收敛到 `computeKeyboardInset + documentElement.clientHeight`，手势收敛到 `useMobileDockDrag` 的 `8px` 唯一仲裁点（`< 8px` 归点击/双击/长按，`>= 8px` 归拖拽）。
3. **立契约门禁**：把「必须收敛」写成静态可验证断言，防止下一次再分叉。

### 1.2 配色链条排查流程（偏色）

1. 先确认**采样到的颜色**而不是渲染结果：打印 `entry.sampledColor`（`{surface, accent}`）。若 accent 正确、面板仍偏蓝，问题在混色权重而非采样。
2. 打开 `workbenchColor.js` 的 `extractDominantColor`：旧实现只对根节点变量加权重、对 DOM 节点按「面积 + 频次」打分。Paseo 这类**大面积灰白前景**节点权重天然碾压一个 `#20744A` 小按钮 —— 这是打分函数的结构性缺陷，不是权重调参问题。
3. 结论：**「有彩显式声明」必须先于「面积统计」**。显式强调色收集改成两段：① 固定名（`--accent`/`--brand`/`--vscode-focusBorder`…）；② 遍历 `rootStyle` 做前缀正则 `--[a-z0-9-]+-(accent|brand)`，覆盖 `--ao-accent` 这类应用自定义命名。命中即返回（要求饱和度 ≥0.15 且 max 通道 ≥48，滤掉近灰）。
4. 再看 `globalTrayColor.js` 的 `buildVars(theme, source, weight)`：`weight` 旧值同明暗下仅 0.24，意味着 76% 仍是站内默认蓝调底，**托盘必然偏蓝**。同明暗路径改为 0.95（底色主导），异明暗保留 0.08（防跨明暗对比度崩坏）。
5. 底色主导之后新的风险是「分层消失」，于是在 `surfacePalette()` 里逐级抬升：`panel = mix(surface, 黑/白, 0.025)`、`row = mix(panel, white, 浅色 0.55 / 深色 0.045)`，卡片与图标底色仍可分。
6. 护栏最后兜底：`readable()` 逐步向目标色靠拢直到满足对比度（文本 4.5:1、控件 3:1），失败则降 `weight` 重试（`attempt < 4`，`weight /= 2`）。

### 1.3 视图类型误拦截排查流程

`globalTrayColor.js` 旧判据 `entry.activePane === 'workbench'` 是**白名单思维**：只要将来多一个同源前端插件的 pane id（`ao-vis` → `console`、未来的 `board`/`canvas`），就会被静默回退到默认主题，且表现是「颜色不对」而不是「报错」，极难定位。
改为**黑名单**：只排除 `activePane === 'terminal'`（终端输出自带 ANSI 配色，跟随会失真）。判据从「枚举谁可以」改成「枚举谁不可以」，是这类 bug 的通解。

### 1.4 过渡闪烁根因

全局 `.btn` 有 `transition: background-color/color`。动态配色用 `:style` 换整组 CSS 变量时，按钮旧颜色会在过渡期间保留 → 视觉上「残留旧色」。
约束：**动态配色容器内禁止按钮颜色过渡**。`components.css` 已有 `[data-global-tray] .btn { transition-property: border-color; }`（只留边框过渡），增强弹窗补 `.workbench-enhance-panel .btn-primary/.btn-secondary { transition: none; }`。

### 1.5 移动端软键盘避让排查流程

1. 先量清楚**当前是哪种视口模型**：
   - Android Chrome/Edge 支持 `interactive-widget=resizes-content` → 布局视口随键盘缩短，`innerHeight` 与 `visualViewport.height` 同步变化；
   - iOS Safari 不支持 → 布局视口不变，只有 `visualViewport.height` 缩小。
2. 旧实现 `computeKeyboardInset(vv, innerHeight, 0)` 有两个错：
   - `threshold = 0`：Edge/Chrome 底部工具栏显隐会产生 **20~56px** 的视口差值，阈值 0 会把它当键盘高度；
   - `innerHeight` 作布局高度：`innerHeight` 本身就随工具栏变化，差值再和 `108px` 基准叠加 → **键盘弹出后比收起态更远**。
3. 修正：`threshold` 用默认值 **120**（真实键盘 ≥120px，工具栏 <56px，阈值天然分离）；布局高度用 `document.documentElement.clientHeight` 兜底（`resizes-content` 下它才是与 `visualViewport` 同口径的量）。
4. 限幅：`clearance = min(108, max(0, floor(height) - 96))`，横屏/极短屏时不顶出屏幕上沿。

### 1.6 静态缓存排障流程（本次最反直觉的一步）

现象：内联 `bottom` 清空后，本应由新 CSS 控制，结果悬浮坞**立刻回退到 12px 压住执行按钮**。
1. 不要先怀疑新 CSS 选择器写错 —— 先确认**客户端拿到的是哪一版 `components.css`**（移动端浏览器对无 hash 的静态 CSS 有强缓存，`@media (max-height: 700px)` 里的 `12px` 规则来自旧文件）。
2. 判据：源码里新规则存在且优先级更高，但真机表现等于**旧文件**的规则 → 即缓存，不是逻辑错。
3. 结论（工程取舍）：**任何依赖「新 CSS 覆盖旧 CSS」的修复，在移动端都不可靠**。凡属「必须精确生效」的定位量（这里是小屏避让底距），改为 **JS 内联写入**，让内联样式天然高于任何缓存中的 CSS 规则；CSS 只保留与 JS 一致的基准值（`108px`）作首帧兜底。

### 1.7 移动端触摸拖拽与贴边吸附排查流程

现象族：拖不动 / 拖到一半卡死 / 松手后按钮跳回原处或误触执行 / 拖完按钮搜索栏遮挡或被推出视口。

1. **先分清「是手势仲裁问题还是事件传递问题」**：
   - 一按下去就被 `pointermove` 接管，单击/长按全废 → **仲裁阈值缺失**（应位移 `>= 8px` 才判拖拽）；
   - 拖动几像素后 `pointermove` 彻底断流 → **iframe/子元素吞事件**（工作台 `iframe` 会吃指针事件），必须 `setPointerCapture` + 全局捕获阶段监听；
   - 边拖页面边滚 → 缺 `touch-action: none`。
2. **仲裁的次序约束**：`< 8px` 期间不得取消任何总线（单击/双击/长按 450ms 定时器/Speed-Dial 菜单）；一旦 `>= 8px` 立刻**取消长按定时器并关闭 Speed-Dial 菜单**——拖拽与「长按展开」是互斥语义，不能等松手才判定。
3. **松手后的两件事**：`click` 在 120ms 内被捕获阶段拦截（`suppressClick` + `onClickCapture`），否则拖到别处会同时触发按钮动作；随后按**中线判定**贴左/贴右并写回 `dockEdge`，收起箭头方向同步取同一值 —— 位置与箭头是**一件事**，不允许第二个变量推导。
4. **纵向 `bottom` 是唯一持久态**：`lwt.floatingDock.mobilePos.v1` 只存 `{ bottom }`，横向永远由贴边推导。恢复时按 `Math.min(saved, floor(visualViewport.height) - 96)` 夹紧，键盘弹出或屏幕变矮时不会把按钮顶出屏幕。
5. **结构约束先行**：`FloatingActionDock.js` 有 400 行体积预算（`WT-08`），拖拽逻辑一旦胜出不如抽成 `useMobileDockDrag.js`；桌面端碰撞协调器（`getFloatingCoordinator`）**移动端不注册**（`DOCK-07`），否则 `translate3d` 叠加 `fixed` 会把按钮推出可视区。

---

## 2. 经验技巧

1. **白名单改黑名单**：任何「按 pane/type 放行」的判据，优先写成「只排除已知不适用项」。白名单的失败模式是静默降级，黑名单的失败模式是肉眼可见。
2. **显式声明 > 统计推断**：主色提取先看 `--*-accent` / `--*-brand` 这类显式令牌，再退回面积/频次打分；打分只做兜底。
3. **前缀正则要泛化**：`--[a-z0-9-]+-(accent|brand)` 比硬编码清单能覆盖后续任意应用的命名（`--ao-accent`、`--vv-brand`…）。
4. **同明暗才可高权重**：混合权重必须在「同明暗」前提下拉满（0.95），跨明暗必须压低（0.08），否则文字对比度直接崩。
5. **护栏用「可回退的迭代」**：`for (attempt<4; weight/=2)` 比「一次性返回最接近色」更稳，且保证最差情况退回站点默认主题而不是不可读配色。
6. **过渡与变量切换互斥**：凡是 `:style` 切换整组 CSS 变量的浮层，容器内必须点名关掉 `background-color`/`color` 的 transition。
7. **视口量只有一个口径**：`resizes-content` 环境下 `documentElement.clientHeight` 与 `visualViewport.height` 同口径；`window.innerHeight` 永远不要与之混用。
8. **阈值是分离器不是滤噪器**：`120` 不是拍脑袋，是把「工具栏 20~56px」与「键盘 ≥120px」两簇分布分开的最小间隔。改阈值前先量两簇的实测区间。
9. **首帧兜底放 CSS，精确值放 JS**：CSS 静态缓存无法保证版本一致，所以「必须精确」的定位量交给内联；CSS 只负责 JS 尚未执行的首帧不破相，且数值必须与 JS 常量对齐（108px）。
10. **门禁要卡「契约」不卡「实现」**：门禁断言「必须复用 `resolveTrayColor`」「不得以 threshold=0 调用」，而不是断言某个具体像素值或某行代码，否则下次重构就要跟着改门禁。
11. **阈值数字要有物理含义**：`8px` 拖拽阈值不是拍脑袋——它同时大于移动端手指抖动（2~5px）且小于一次有意拖动（≥20px）；配套的 120ms click 屏蔽对应「松手后浏览器派发 click 的间隙」，两者共同构成「拖拽不吃点击」的完整闭环。改数字前先量两段分布。
12. **`pointerdown` 只登记、不判定**：把 `getBoundingClientRect`（`startLeft` / 以 `visualViewport.height` 反算的 `startBottom`）在按下时一次性快照，move 期间只做增量 → 避免拖动过程读布局造成抖动，也让「可视高度变小后夹紧」有明确基线。
13. **捕获阶段监听 + 卸载必清**：拖拽监听一律 `window.addEventListener(..., true)`（绕过 iframe 与停止冒泡的子层），并在 `onUnmounted` 里 `cleanupListeners()` + `clearClickTimer()`；否则组件销毁后的监听会把下一次触摸拖到幽灵元素上。
14. **模块体积预算也是架构约束**：`FloatingActionDock.js` ≤400 行（`WT-08`）。当「新增一种端侧的交互」逼近预算时，默认动作是**抽 composable 并把宿主保留为编排层**，而不是压缩注释或提高预算。

---

## 3. 通用脚本

以下命令均在仓库根执行（PowerShell/Git Bash 皆可）。

```bash
# 1. 全仓定位「同一事实的多个实现」——本轮用它发现 resolveTrayColor / computeKeyboardInset 的消费点
grep -rn "resolveTrayColor\|readTrayTheme" src/LinuxWebTool.WebHost/wwwroot/app/
grep -rn "computeKeyboardInset\|visualViewport" src/LinuxWebTool.WebHost/wwwroot/app/

# 2. 定位「白名单式」判据（潜在误拦截）
grep -rn "activePane\s*===" src/LinuxWebTool.WebHost/wwwroot/app/

# 3. 定位阈值 0 的危险调用（工具栏差值重复叠加）
grep -rn "computeKeyboardInset([^)]*,\s*0[,)]" src/LinuxWebTool.WebHost/wwwroot/app/

# 4. 列出动态配色容器内的按钮过渡声明（防闪烁）
grep -n "data-global-tray\] .btn\|workbench-enhance-panel .btn" -A3 \
  src/LinuxWebTool.WebHost/wwwroot/app/design-system/components.css

# 5. 运行前端架构门禁（含本次新增两条契约 + 移动端拖拽子契约）
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs

# 6. 运行令牌关系 Lint
node scripts/token-lint.cjs

# 7. 运行相关前端单测（必须带 --experimental-vm-modules，测试用 vm.SourceTextModule 装载 ESM）
node --experimental-vm-modules --test \
  tests/frontend/floating-dock.test.mjs \
  tests/frontend/global-tray-color.test.mjs \
  tests/frontend/workbench-color-follow.test.mjs

# 8. 排查「新 CSS 不生效」——对比线上文件与本地内容摘要，先排除缓存
#    线上 URL 形如 /app/design-system/components.css（无 hash，移动端会强缓存）
curl -s https://<host>/app/design-system/components.css | wc -c
wc -c src/LinuxWebTool.WebHost/wwwroot/app/design-system/components.css

# 9. 移动端拖拽契约自查：阈值 / pointer capture / touch-action / 监听清理
grep -n "DRAG_THRESHOLD\|setPointerCapture\|touchAction\|onUnmounted\|mobilePos" \
  src/LinuxWebTool.WebHost/wwwroot/app/composables/useMobileDockDrag.js

# 10. 确认移动端不注册桌面碰撞协调器（dragEnabled 必须以 !isMobile 门控）
grep -n "useMobileDockDrag(\|dragEnabled\|dragTargetRef\|getFloatingCoordinator" \
  src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js

# 11. 宿主体积预算（WT-08：≤400 行）
wc -l src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js
```

---

## 4. 典型问题与解法

### 4.1 托盘面板偏蓝，工作台主色是 `#20744A`

- **误导方向**：以为是 `mixRgb` 通道顺序或暗色主题混合 bug。
- **真因**：`extractDominantColor` 只按 DOM 面积/频次打分，大面积灰白前景淹没显式强调色；且同明暗下 `weight` 仅 0.24。
- **解法**：显式有彩强调色优先 + `--[a-z0-9-]+-(accent|brand)` 前缀扫描；同明暗 `weight = 0.95`，`surfacePalette()` 逐级抬升分层；对比度护栏 4.5:1 / 3:1 兜底。
- **门禁**：`FE-TRAY-COLOR-FOLLOW-CONTRACT` 校验前缀扫描正则、`saturation(` 与 `contrastRatio(` 未被移除。

### 4.2 `ao-vis`（`activePane: 'console'`）托盘完全不跟随，静默回退默认主题

- **真因**：`globalTrayColor.js` 用 `entry.activePane === 'workbench'` 做白名单。
- **解法**：改为只排除 `activePane === 'terminal'`。
- **门禁**：断言源码中**不存在** `activePane === 'workbench'`，且**存在** `activePane === 'terminal'`。这类「反向断言」是防复发关键。

### 4.3 增强弹窗（`WorkbenchEnhancePopover`）与托盘配色割裂

- **真因**：弹窗自己读 `entry.sampledColor` 拼变量，未走 `resolveTrayColor`。
- **解法**：统一 `resolveTrayColor(readTrayTheme(...))`，并把结果挂到 `:style="[desktopStyle, enhanceColor.vars]"` + `:data-tray-color-mode`。
- **门禁**：断言弹层源码同时含 `resolveTrayColor(`、`readTrayTheme(`，且**不含**直接消费 `sampledColor.` 的写法。

### 4.4 切主题瞬间按钮残留旧色

- **真因**：全局 `.btn` 的 `transition: background-color/color` 在整组变量切换时把旧色拖了半帧。
- **解法**：容器内关掉颜色过渡；托盘用 `transition-property: border-color`（保留唯一无副作用的边框过渡），增强弹窗直接 `transition: none`。
- **门禁**：校验两条 CSS 声明存在（正则允许 `none` 或 `border-color` 两种写法，不锁死实现）。

### 4.5 键盘弹出后悬浮坞比收起态更远（Android Edge/Chrome）

- **真因**：`computeKeyboardInset(vv, innerHeight, 0)` —— 阈值 0 把 20~56px 工具栏差值当键盘，`innerHeight` 又随工具栏变化，差值叠加到 108px 上。
- **解法**：默认阈值 `120`；`layoutHeight = document.documentElement.clientHeight || innerHeight || 0`；`clearance = min(108, height - 96)`。
- **验收锚点**：`floating-dock.test.mjs` 断言工具栏差值 40px（≤120）时底距仍为 `108px`，iOS 真键盘 inset 时叠加。
- **门禁**：断言**不存在** `computeKeyboardInset(..., 0, ...)`，且**存在** `computeKeyboardInset(vv, layoutHeight)` 与 `document.documentElement.clientHeight`。

### 4.6 清空内联 `bottom` 后悬浮坞立刻回到 12px 压住执行按钮

- **真因**：移动端浏览器强缓存旧 `components.css`，其中 `@media (max-height: 700px) and (max-width: 767px)` 的 `bottom: var(--space-3)`（12px）先命中。
- **解法**：移动端工作台下**始终**由 JS 内联写入 `bottom = inset + clearance`（内联优先级 > 任何缓存 CSS），并把 CSS 基准同步对齐 `108px` 供首帧兜底。
- **门禁**：断言 `bottom: keyboardBottom.value + 'px'`、`isMobile.value && overWorkbenchRef.value`、`Math.min(108,` 三处契约，并校验 CSS 中 `.floating-dock[data-over-workbench="true"]` 的 `108px` 与 JS 常量一致。
- **通用教训**：真机「代码明明改了却没生效」时，先做「源码 vs 线上」内容比对确认缓存，再决定是加 hash 还是改由内联接管。

### 4.7 移动端悬浮坞拖不动 / 拖到 iframe 上卡死 / 松手误触

- **真因**：工作台 `iframe` 吃掉 `pointermove`（未 `setPointerCapture`、监听未用捕获阶段）；且缺 `touch-action: none` 时浏览器把手势判给页面滚动。
- **解法**：位移 `>= 8px` 才进入拖拽并立即 `setPointerCapture` + `touchAction: 'none'`；`dragging-change` 事件通知父层（可联动屏蔽 iframe 指针事件），松手 `releasePointerCapture`。
- **误触次因**：松手瞬间浏览器仍派发 `click` → 用 `suppressClick` + 120ms 定时器 + 捕获阶段 `onClickCapture` 拦截。
- **门禁**：断言 `useMobileDockDrag.js` 含 `DRAG_THRESHOLD >= 6`、`setPointerCapture`、`touchAction: 'none'`、`suppressClick`/`onClickCapture`、`onUnmounted` 清理。

### 4.8 移动端按钮贴边后「箭头方向与位置不一致」/ 键盘弹出把按钮顶出屏幕

- **真因**：贴边方向与收起箭头**两份状态**；或持久化的 `bottom` 不随可视高度夹紧（`innerHeight` 在工具链变化时滞后）。
- **解法**：中线判定 `edge = (lastLeft + width/2) < w/2 ? 'left' : 'right'`，一次写回 `dockEdge` 与箭头；只持久化 `{ bottom }`，恢复/渲染时统一 `Math.min(max(12, saved), floor(visualViewport.height) - 96)`。
- **门禁**：断言 `lwt.floatingDock.mobilePos.v1` + `writeUiStorage` 存在，且贴边为 `? 'left' : 'right'` 的中线推导。

### 4.9 桌面拖拽把移动端按钮推出视口（`DOCK-07`）

- **真因**：移动端也注册了桌面碰撞协调器（`getFloatingCoordinator`），`translate3d` 位移与 `fixed + left/right/bottom` 叠加，两套坐标系相加 → 按钮越界。
- **解法**：`dragEnabled = computed(() => !isMobile.value && ...)`，`dragTargetRef` 只在 `dragEnabled` 时为真；移动端走自己的 `left/bottom` 快照模型。
- **门禁**：断言宿主以 `!isMobile.value` 门控 `dragEnabled`，且 `dragTargetRef` 依赖 `dragEnabled`。

---

## 5. 现有基础设施 vs 业界方案的评估与取舍

| 能力 | 现状（本项目） | 主流方案 | 取舍结论 |
| --- | --- | --- | --- |
| 主色提取 | `workbenchColor.js` 自研：显式令牌前缀扫描 → 面积/频次打分兜底 | Material Color Utilities (`@material/material-color-utilities`) 的 Image/Score 取色；Culori 做色彩空间转换 | **继续自研**。Material 的 Score 面向「图片量化」而非「跨源 CSS 变量」，且其 HCT 体系要求引入 ~40KB 依赖；本项目的输入是 CSS 自定义属性，`getComputedStyle` 直接可读，自研路径更短。但**借鉴**其「按色度（chroma）给权重」的思想——这就是我们 `explicitAccentNames` 优先判据的来源。 |
| 明暗/混色 | `workbenchColorMath.js`：sRGB 线性混色 + WCAG 相对亮度 | Culori 的 OKLCH / CSS `color-mix(in oklch, ...)` | **暂不迁移**。OKLCH 混色在中间调更均匀，但① 需要 Culori（~15KB）或放弃 Safari 15 兼容的 `color-mix`；② 现有 `readable()` 护栏已在 sRGB 下达成 4.5:1/3:1，迁移收益主要是「观感更顺滑」而非正确性。**保留 sRGB 数学 + 护栏**；未来若引入设计令牌升级，再以 `color-mix()` 作为过渡期方案（无需 JS 重算、支持纯静态预览）。 |
| 对比度护栏 | 自研 `ensureContrast` / `readable` 迭代降权 | WCAG 2.x 库（`polished`、`color-contrast-checker`） | **继续自研**。判据就是两条公式（相对亮度 + 比值），依赖库引入的抽象成本大于收益；且我们需要的是「迭代降权直到达标」而非「返回布尔」。 |
| 视口/软键盘 | `visualViewport.js`：`visualViewport` 事件 + `--kb-inset` 变量；`index.html` 声明 `interactive-widget=resizes-content` | **VirtualKeyboard API**（`navigator.virtualKeyboard.overlaysContent` + `env(keyboard-inset-height)`） | **现有方案为主，VirtualKeyboard API 只做未来增量**。VirtualKeyboard API 仍是 Chromium-only（Safari/Firefox 未支持），而 `interactive-widget=resizes-content` + `visualViewport` 是目前唯一跨三端的组合。当 `env(keyboard-inset-height)` 覆盖率足够时可替换 `--kb-inset` 的测量路径，但**契约不变**（单一视口量、单一阈值），所以门禁无需改动。 |
| 移动端触摸拖拽 | `useMobileDockDrag.js` 自研：`pointerdown` 快照 + 8px 阈值仲裁 + `setPointerCapture` + 松手中线贴边（无惯性、无回弹动画） | iOS AssistiveTouch / Android 悬浮按钮的 spring 吸附与惯性衰减；`@use-gesture/vanilla` 的手势状态机（drag 阈值、rubberband、velocity）；`interact.js` / `Hammer.js` 全套手势库 | **继续自研**。三档需求的真实交集只有「阈值仲裁 / pointer capture / 贴边吸附 / 底距持久化」四条，`@use-gesture` 提供的是通用物理模型，为它们引入 ~12KB 依赖且要与之对齐 `touch-action`/iframe 语义；AssistiveTouch 的 spring 惯性需要 `requestAnimationFrame` 逐帧回写 `bottom`，反而把「可持久化的单一状态」变成动画中间态。**借鉴**其「中线吸附即一次写回终态」与「拖动期间提升层级、禁止页面滚动」的思路，但引入惯性——按钮越稳定越可预期。 |
| 门禁 | `frontend-gate.cjs`（零依赖静态门禁 + 子测回归）、`token-lint.cjs`（令牌关系 Lint） | ESLint 自定义规则 / `dependency-cruiser` / `ast-grep` | **继续零依赖正则门禁**。本项目的门禁大多是「跨文件契约」（组件必须调用某函数、CSS 必须存在某声明），这类断言用 `fs.readFileSync + 正则` 几行即可，而 ESLint 插件要引入整套工具链与配置漂移风险。代价是正则会漏掉语义等价写法，因此**门禁正则应写宽（允许 `none` 或 `border-color`）**，宁可漏检也不要用假阳性阻塞交付。 |

---

## 6. 门禁清单（本次新增）

| 规则 ID | 断言 | 防的根因 |
| --- | --- | --- |
| `FE-TRAY-COLOR-FOLLOW-CONTRACT` | 两个弹层都必须复用 `resolveTrayColor` + `readTrayTheme`，且不得直接消费 `sampledColor.` | 单一事实源缺失（浮层割裂） |
| 同上 | `globalTrayColor.js` 不得含 `activePane === 'workbench'`，必须含 `activePane === 'terminal'`，必须导出 `resolveTrayColor` | 白名单误拦截 |
| 同上 | `workbenchColor.js` 必须有 `--[a-z0-9-]+-(accent\|brand)` 前缀扫描、`saturation(`、`contrastRatio(` | 采样器只按面积打分 |
| 同上 | `components.css` 必须限制 `[data-global-tray] .btn` 颜色过渡，且 `.workbench-enhance-panel` 按钮 `transition: none` | 过渡闪烁 |
| `FE-DOCK-VIEWPORT-INSET-CONTRACT` | 禁止 `computeKeyboardInset(..., 0, ...)`；必须 `computeKeyboardInset(vv, layoutHeight)`；必须 `document.documentElement.clientHeight` 兜底 | 工具栏差值重复叠加 |
| 同上 | 必须 `bottom: keyboardBottom.value + 'px'`、`isMobile.value && overWorkbenchRef.value`、`Math.min(108,` | 旧 CSS 缓存导致底距回退 |
| 同上 | `components.css` 的 `.floating-dock[data-over-workbench="true"]` 必须含 `108px` | CSS/JS 基线漂移 |
| 同上（移动端拖拽子契约） | 必须存在 `app/composables/useMobileDockDrag.js`，且 `FloatingActionDock.js` 必须 import 并调用 `useMobileDockDrag(` | 单文件超过 `WT-08` 400 行预算、或移动端出现第二套内联拖拽 |
| 同上 | `FloatingActionDock.js` 的 `dragEnabled` 必须以 `!isMobile.value` 门控，`dragTargetRef` 只在 `dragEnabled` 时返回根元素 | `DOCK-07`：移动端注册桌面碰撞协调器导致按钮被推出视口 |
| 同上 | `useMobileDockDrag.js` 必须 `DRAG_THRESHOLD >= 6` | 手势仲裁缺失，拖拽吃掉单击/双击/长按（450ms） |
| 同上 | 必须 `setPointerCapture(` 与 `touchAction: 'none'` | 工作台 iframe 吞 `pointermove`、拖拽中页面误滚动 |
| 同上 | 必须 `suppressClick` + `onClickCapture` | 松手后 120ms 内 click 误触按钮动作 |
| 同上 | 必须 `onUnmounted(() => { ... cleanupListeners(` | window 级监听泄漏，组件销毁后幽灵拖拽 |
| 同上 | 必须 `? 'left' : 'right'`（中线贴边）与 `lwt.floatingDock.mobilePos.v1` + `writeUiStorage(` | 贴边方向与收起箭头分裂；纵向底距不持久/不随可视高度夹紧 |
