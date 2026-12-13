# 移动端 Web 终端软键栏与软键盘适配：设计方案与实施契约

> 状态：已实施（P0）
> 范围：`TerminalView`（容器/宿主终端）与 `RemoteHostsView`（SSH 远程终端）的移动端输入能力
> 关联文档：[容器终端与文件管理可行性方案](./container-terminal-and-file-manager-feasibility-study-and-architecture-plan.md)
> 非目标：不修改后端、不引入第三方依赖、不重写 xterm 触摸选择

---

## 1. 结论

移动端无法输入方向键、Esc、Ctrl 等控制字符，导致 vim / tmux / `claude` 等全屏 TUI 无法操作（例如无法用方向键选择「信任此文件夹」）。

方案：在 `wwwroot/app` 内新增**纯函数键位解析模块** + **单一软键栏组件**，两个终端视图各自接线，复用既有 WebSocket 输入通道。

- 后端：**零改动**。`term.input()` / `ws.send({type:'input'})` 已能承载任意转义序列。
- 依赖：**零新增**。xterm 5.5.0 已内置于 `vendor/`。
- 前端新增文件：`utils/terminalKeys.js`、`utils/visualViewport.js`、`components/TerminalKeyBar.js`。

---

## 2. 现状事实（已核实）

| 事实 | 证据 |
| :--- | :--- |
| 终端视图只有 `^C`、清屏、重连、全屏与快捷命令，无方向键/Esc/Tab/Ctrl | `views/TerminalView.js:781-797` |
| SSH 远程终端同样无控制键，仅有快捷命令条 | `views/RemoteHostsView.js:1536-1600` |
| 输入链路可直接发送任意序列 | `TerminalView.js:212` `sendInput` → `TerminalEndpoints.cs:118-136` |
| 服务端帧上限 64KB，`resize` 已校验范围 | `TerminalEndpoints.cs:101`、`:120` |
| xterm 提供公开 `input(data)`、`paste(text)`、`modes` | `vendor/xterm.js`（bundle 内 `input(s,e=!0)`、`paste(R)`、`get modes()`） |
| 协议回复分类器只把 `ESC [ ... R/c/n/t` 与焦点事件视为非用户输入，方向键正常计为用户输入 | `TerminalInputClassifier.cs:5-19` |
| 视口缺 `viewport-fit=cover` / `interactive-widget` | `app/index.html:5` |
| 终端容器高度写死 650px，无 `dvh`、无安全区 | `TerminalView.js:860` |
| 生产地址为 `http://10.126.1.60:5270`，**非安全上下文** | `AGENTS.md` §2 |
| 非安全上下文中 `navigator.clipboard.readText()` 不可用，现有 Ctrl+V 在移动端静默失败 | `TerminalView.js:267-275`、`RemoteHostsView.js:511-524` |

### 2.1 关键正确性约束

vim / tmux / less 等程序会向终端发送 `DECCKM`（应用光标键模式）。此时方向键必须发送 `ESC O A..D`，普通模式下才是 `ESC [ A..D`。**序列必须在按键瞬间读取 `term.modes.applicationCursorKeysMode` 决定**，不能在建立连接时缓存，否则用户切换程序后方向键变成乱码。

### 2.2 门禁约束（`frontend-gate.cjs`）

- `FE-STORAGE`：views/components 禁止访问 `localStorage/sessionStorage`，持久化只能经 `api/client.js`。
- `FE-IMPORT-BOUNDARY`：views 禁止互相 import；components 禁止 import views；store/api 禁止 import views/components。
- `FE-TEMPLATE-REF`：事件绑定必须写成 `method()`。
- `FE-TEMPLATE-WINDOW`：模板禁止访问 `window.*`。
- `FE-THEME-FORM-CONTROL-DARK`：`textarea` 必须有 `.input` 或暗色背景类。
- `FE-FILE-SIZE-LIMIT`：views ≤ 2000 行，其余 ≤ 400 行。
- `FE-TOOLBAR-OVERFLOW-SAFETY`：核心 CTA 不得放在 `overflow-x-auto` 内。

> `RemoteHostsView.js` 当前 1983 行，距上限仅 17 行。接入必须复用既有 `sendQuickCmd`，不得新增发送函数。

---

## 3. 业界对标

| 产品 | 做法 | 对本项目的取舍 |
| :--- | :--- | :--- |
| **Termux**（Android 原生终端） | `extra-keys` 配置为「行 × 键」二维数组，默认两行：`ESC / - HOME UP END PGUP` 与 `TAB CTRL ALT LEFT DOWN RIGHT PGDN`；CTRL/ALT 作为修饰键 | **采用其两行布局与修饰键语义**，符号键改为 vim 常用字符 |
| **xterm.js 上游** | 不提供键栏插件；官方建议只做 `enterkeyhint` 与关闭联想输入（issue #2403 / #1101） | 键栏必须自建；采纳 `autocorrect/autocapitalize/spellcheck` 已由 xterm 默认关闭的事实 |
| **ttyd / Butterfly** | 无移动端键栏 | 无可复用代码 |
| **Apache Guacamole** | 有屏上键盘，但面向 VNC/RDP 的保留组合 | 交互参考，不引入 |
| **npm 生态** | 无维护中的 xterm 移动键栏包 | 不引入依赖 |

软键盘检测：无专用 API，权威做法为 `window.visualViewport` 的 `resize`/`scroll` + 高度差启发式（[MDN VisualViewport](https://developer.mozilla.org/en-US/docs/Web/API/VisualViewport)）。
`viewport` 的 `interactive-widget=resizes-content` 仅 Chrome/Firefox Android 支持，**iOS Safari 不支持**（caniuse），因此 iOS 必须走 visualViewport 路线，meta 仅作为 Android 的优化项。

---

## 4. 目标 / 非目标 / 约束

**目标**
1. 移动端可发送：方向键、Esc、Tab、Enter、Shift+Tab、Home/End、PgUp/PgDn、Del。
2. Ctrl / Alt / Shift 作为一次性修饰键，既能组合键栏按键，也能组合软键盘输入的单个字符（Ctrl+B 切 tmux、Ctrl+W 切 vim 分屏）。
3. 方向键/Home/End 按 DECCKM 实时切换序列。
4. 软键栏浮于软键盘之上（iOS/Android 双端）。
5. 粘贴提供不依赖 Clipboard API 的兜底通道。

**非目标**
- 不做手势板、按键震动、宏命令、按设备记忆布局（P1/P2）。
- 不改后端、不改 PTY 层、不改协议。
- 不替换 xterm 的触摸滚动与选择。

**约束**
- 零构建、零依赖、纯原生 ESM。
- 遵守 §2.2 全部门禁。
- 桌面端（`pointer: fine`）不显示软键栏，保持现有体验。

---

## 5. 方案对比

| 方案 | 内容 | 结论 |
| :--- | :--- | :--- |
| A. 两视图各写内联键栏 | 复制序列逻辑 | 长期维护成本翻倍，改 DECCKM 要改两处。否决 |
| **B. 纯函数模块 + 单一组件（采用）** | `utils/terminalKeys.js`（数据+纯函数）、`components/TerminalKeyBar.js`（展示）、两视图接线 | 序列正确性可单测，两处一致，撤销只需摘挂载点 |
| C. 插件级输入引擎（策略/适配器抽象） | 抽出可复用输入框架供插件 webview 使用 | 仅两个消费方，键位是纯数据，抽象属 YAGNI 且撞历史门禁。否决 |

---

## 6. 架构设计

### 6.1 组件图

```
TerminalView ──props(modifiers)──▶ TerminalKeyBar ──emit('key'|'toggle'|'consumed'|'paste')──▶ TerminalView
     │                                                                                            │
     └── onData ── applyModifiers() ──▶ sendInput(ws) ◀────────────────────────────────────────────┘
RemoteHostsView ── 同上 ──▶ sendQuickCmd(ws) / term.paste()
```

- `terminalKeys.js`：纯数据与纯函数，不 import xterm、不碰 DOM，可被 `node --test` 直接覆盖。
- `TerminalKeyBar.js`：无状态来源，修饰键状态由宿主视图持有并传入，组件只发事件。
- 视图：负责 `term.modes.applicationCursorKeysMode` 的实时读取与最终发送。

### 6.2 时序：按下方向键

```
用户点按 → KeyBar.press(key)
  → 读宿主 getApplicationCursorKeys() → term.modes.applicationCursorKeysMode
  → resolveKeySequence(key, {applicationCursorKeys, ctrl, alt, shift})
  → emit('key', '\x1bOA')
  → 视图 sendInput(ws, {type:'input', data:'\x1bOA'})
  → TerminalEndpoints 写 PTY
  → 若有修饰键激活 → emit('consumed') → 视图清零
```

### 6.3 键位表契约

```js
KEY_ROWS = [
  [ esc, tab, ctrl(修饰), alt(修饰), shift(修饰), left, up, down, right, enter ],
  [ home, end, pgup, pgdn, del, '/' , '-', '|', '~', '`' ]
]
```

键项结构：

| 字段 | 说明 |
| :--- | :--- |
| `id` | 稳定标识，供测试与持久化（P1） |
| `label` | 显示文本 |
| `kind` | `key` / `modifier` / `cursor` / `homeend` / `text` |
| `sequence` | `kind=key` 的固定序列 |
| `modifier` | `kind=modifier` 对应 `ctrl/alt/shift` |
| `cursor` / `target` | `up/down/left/right` 或 `home/end` |
| `text` | `kind=text` 的字符 |

### 6.4 序列判定表

| 按键 | 普通模式 | 应用光标键模式 (DECCKM) |
| :--- | :--- | :--- |
| ↑ ↓ → ← | `ESC [ A/B/C/D` | `ESC O A/B/C/D` |
| Home | `ESC [ H` | `ESC O H` |
| End | `ESC [ F` | `ESC O F` |
| PgUp / PgDn | `ESC [ 5~` / `ESC [ 6~` | 同左 |
| Del | `ESC [ 3~` | 同左 |
| Esc / Tab / Enter | `ESC` / `HT` / `CR` | 同左 |
| Shift+Tab | `ESC [ Z` | 同左 |
| Ctrl + 字母 | `字母码 & 0x1F`（`Ctrl+B` → `\x02`） | 同左 |
| Alt + 字符 | `ESC` 前缀 | 同左 |

### 6.5 修饰键状态机

```
idle ──tap(ctrl)──▶ ctrlArmed ──按键/软键盘输入──▶ idle（一次性，消费即清零）
                        └──再点 ctrl──▶ idle（取消）
```

P0 只实现一次性（one-shot）。P1 再引入双击锁定（lock）。

### 6.6 软键盘避让

```
visualViewport.resize/scroll
  → inset = max(0, documentElement.clientHeight - vv.height - vv.offsetTop)
  → keybar.style.setProperty('--kb-inset', inset + 'px')
  → CSS: .terminal-keybar { position: fixed; bottom: var(--kb-inset, 0px); }
```

- Android（`interactive-widget=resizes-content`）：布局视口收缩，`inset` 为 0，键栏由布局自然抬起。
- iOS：布局视口不变，`inset` 为键盘高度，键栏用 `bottom` 偏移抬到键盘上方。
- 终端区域增加底部内边距，避免内容被键栏覆盖。

### 6.7 粘贴兜底

非安全上下文无 `navigator.clipboard.readText()`。键栏提供「粘贴」按钮：展开一个 `.input` 文本域，用户用系统长按菜单粘贴，点「插入」后经 `term.paste(text)` 走 bracket paste（vim 安全）。安全上下文下沿用现有 Clipboard 路径，互不干扰。

---

## 7. 分期实施

| 阶段 | 内容 | 验收 |
| :--- | :--- | :--- |
| **P0（本次）** | 键位表与解析纯函数；两行软键栏；一次性修饰键；DECCKM 实时判定；visualViewport 避让；粘贴兜底；`viewport-fit=cover`；终端高度改 `dvh` 上限 | §8 全部 |
| P1 | 双击锁定修饰键；长按连发（方向键）；键位自定义并经 `client.js` 持久化；字号增减按钮 | 键位配置项可回读 |
| P2 | 手势滑动当方向键；iOS viewport 驱动的终端重排；联想输入抑制与 `enterkeyhint` 可选配置 | 双端 e2e |

---

## 8. 可测验收标准

**自动化**
1. `node --test tests/frontend/mobile-terminal-keybar.test.mjs` 通过，覆盖：DECCKM 两套序列、Shift+Tab、Ctrl 字母映射、Alt 前缀、非可映射字符原样返回、修饰键消费语义。
2. `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 零新增违规。
3. `node --test tests/frontend/view-template-compilation-and-cyber-theme.test.mjs` 通过（组件模板可编译）。

**手动矩阵（iPhone Safari / Android Chrome 各一遍）**
| 场景 | 期望 |
| :--- | :--- |
| `ls` 后点方向键 ←/→ | 光标左右移动，无乱码 |
| `vim` 中 ↑↓←→ | 光标按行/列移动 |
| `vim` 中 Esc 后 `:q!` | 正常退出 |
| `tmux` 中 Ctrl 后按 `b` | 前缀生效 |
| `claude` 信任提示 | 方向键选中、Enter 确认 |
| 键盘弹出时点方向键 | 键栏可见且可点，位于键盘上方 |
| 竖屏 375px 宽 | 键栏可横向滚动，无溢出截断 |
| 桌面浏览器 | 不显示键栏 |

---

## 9. 回退方式

- 从两个视图移除 `<TerminalKeyBar>` 挂载点与 `onData` 包装即回到当前行为；新增文件不被引用即无副作用。
- `index.html` 的 viewport 变更独立可回退。
- 不涉及数据迁移、不涉及后端，回退零风险。

---

## 11. 实施记录（P0 已完成）

| 文件 | 变更 |
| :--- | :--- |
| `app/utils/terminalKeys.js`（新增） | 键位表、`resolveKeySequence`、`applyModifiers`、`ctrlSequence`，纯函数 |
| `app/utils/visualViewport.js`（新增） | `computeKeyboardInset`、`observeKeyboardInset` |
| `app/composables/useTerminalKeyInput.js`（新增） | 修饰键状态机、DECCKM 实时读取、发送与粘贴、键盘避让订阅 |
| `app/composables/useRemoteTerminalSession.js`（新增） | SSH 终端会话生命周期从视图抽出（原 200 行的内联终端模块） |
| `app/components/TerminalKeyBar.js`（新增） | 两行键栏 + 粘贴弹层；`ResizeObserver` 上报实际高度 |
| `app/views/TerminalView.js` | 接入键栏与组合式函数；终端高度 `h-[650px]` → `h-[min(650px,65dvh)]` |
| `app/views/RemoteHostsView.js` | 接入键栏；终端模块改为调用组合式函数（2064 → 约 1810 行，回到 2000 上限内） |
| `app/index.html` | viewport 增加 `viewport-fit=cover` 与 `interactive-widget=resizes-content` |
| `app/style.css` | 新增 `.terminal-keybar` / `.terminal-key` / `.terminal-keybar-space` |
| `tests/frontend/mobile-terminal-keybar.test.mjs`（新增） | 14 个用例覆盖序列、修饰键、键盘高度计算 |

实现期修正的两处设计：
1. 键栏定位由 `sticky` 改为 `fixed`，由 `--kb-inset` 抬升。sticky 在 iOS 布局视口不收缩时无法避让键盘。
2. 键栏占用高度不做常量估算，改由组件 `ResizeObserver` 写入 `--kb-bar-height`，宿主 `.terminal-keybar-space` 消费，避免字号/换行变化后末行被遮。

验证结果：`frontend-gate.cjs` 通过（94 文件，零新增违规）；`tests/frontend/*.test.mjs` 139 项全通过；改动文件 ESLint 零告警（`RemoteHostsView.js` 的 3 个 `no-control-regex` 为改动前既有代码）。

### 11.1 Dev 实例验收（2026-12-13，`http://10.126.1.70:5271`）

部署方式 `deploy-remote.ps1 -Mode Dev -FrontendOnly`，单次约 4 秒，零容器停机。

浏览器实测（390×844 触摸上下文，Playwright + CDP 禁用缓存）：

| 项 | 结果 |
| :--- | :--- |
| 键栏渲染 | 21 个按键，`position: fixed`，z-index 40，`--kb-bar-height` 实测 130px |
| 序列正确性（`cat -v` 回显） | `Esc`→`^[`、`Tab`→`^I`、方向键→`^[[A/B/C/D`、`Home/End`→`^[[H`/`^[[F`、`PgUp/PgDn`→`^[[5~/^[[6~`、`Del`→`^[[3~` |
| DECCKM | 应用光标键模式下实测为 `^[OA/OB/OD/OC/OH/OF`；退出后回落 `^[[A`/`^[[F` |
| Shift+Tab | 实测 `^[[Z` |
| Ctrl 组合 | `Ctrl`+`/` → `^_`；`Ctrl` 后键入 `b` → `^B`；修饰键用后自动清零 |
| 修饰键互斥 | 先 Ctrl 再点 Alt，激活项切换为 alt，始终只保留一个 |
| vi 实机 | `vi` 中方向键移动生效；↓×2 后 `dd` 删除的是 gamma，`cat -A` 确认剩余 alpha/beta/delta |
| readline | 软键栏 ↑ 取回上一条历史命令 |
| 粘贴兜底 | 弹层 → textarea → 插入，`cat -v` 中出现 `PASTE_MARK_42`；取消按钮正常关闭 |
| 软键盘避让 | 模拟 visualViewport 高度 500：`--kb-inset` = 344px，键栏底边从 844 抬到 500；恢复后归 0 |
| 设备分支 | 打桩 fine pointer 后不渲染键栏；触摸上下文渲染 |
| 窄屏 | 320/360/390px 三档均无行内溢出、无文档横向滚动 |
| SSH 远程终端 | 弹窗内 21 键渲染；序列、`Ctrl+b`、粘贴均通过；关闭弹窗后 `--kb-inset` 归 0 |
| Console | 0 errors（唯一 warning 为既有 tailwind CDN 提示） |

验收中发现并修复的两个问题：
1. **键位标签过长**：`Shift/Home/PgUp` 等在 390px 上溢出。改为单字符符号（⇧ ⇤ ⇥ ⇞ ⇟ ⏎），完整名称入 `title`/`aria-label`，键宽改 `clamp(1.55rem, 8vw, 2.4rem)`。
2. **Tailwind 覆盖底部预留**：`p-2` 简写重置 `padding-bottom`，终端末行被键栏遮挡 42px。改用双类选择器 `.terminal-keybar-space.terminal-keybar-space` 提高特异性；主终端预留类也从页面根移到终端容器，滚动到底后实测间距 66px。

---

## 12. 风险与已知限制

| 风险 | 说明 | 缓解 |
| :--- | :--- | :--- |
| iOS 键盘弹出时布局视口不收缩 | 终端文本区可能仍被键盘遮挡，需用户滚动页面 | P0 保证键栏可用；P2 做视口驱动重排 |
| 不同输入法产生多字符 data | 修饰键只对单字符输入生效 | 多字符时原样透传，避免破坏 IME |
| 应用光标键模式判定依赖 xterm 内部 getter | 已核实 5.5.0 bundle 暴露 `modes` | 解析函数对缺失 getter 回退到普通模式 |
| `RemoteHostsView` 行数上限 2000 | 接入必须复用既有 `sendQuickCmd` | 接入后重跑门禁确认 |
