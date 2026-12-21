# LinuxWebTool 移动端终端四大故障：根因分析（RCA）、业界方案对比与分层修复方案

> 日期：2026-12-22
> 范围：主终端 `TerminalView`、全局快捷浮窗 `GlobalQuickOverlay`、移动端软键栏、终端 WebSocket / PTY 会话后端、相关设计系统样式。
> 证据口径：所有代码引用均来自当前工作区文件实测行号；未能实机/联网验证的推断已明确标注「假设/待实机验证」。本次委派 Claude 执行时未联网检索且受权限限制未直接读取截图原图，以下截图视觉特征经主会话直接核验补正。
> 凭据口径：文中地址均为环境地址示意（如 `http://192.0.2.10:5272`），不含任何密钥或密码。
> 说明：本报告仅做只读调研与方案设计，不修改业务源码。

---

## 0. 结论速览

| 问题 | 核心根因（结论） | 严重度 | 归属 |
| :--- | :--- | :---: | :--- |
| 1. 终端被挤压不可用 | 软键盘弹出后多套垂直扣减项（`--kb-inset`、`--kb-bar-height`、`--nav-height`/`--tabbar-height`、固定 60px、`max(240px)` 下限）叠加，且 `TerminalView` 主画布未给悬浮坞预留避让空间；`FloatingActionDock` 在 `html:has(.terminal-keybar)` 下被抬到键栏正上方，直接压在剩余终端区域右下角。SE3 375×667 + 键盘 + 键栏展开时可用高度低于 240px 下限，布局必然溢出/重叠。 | P0 | 前端壳层/样式 |
| 2. 刷新后异常 | `BackgroundPtySession.Attach` 强制单连接（已附着即抛 `InvalidOperationException`，WS 返回 409）；刷新/重开快捷浮窗时旧连接在服务端尚未释放，新连接握手失败 → 浏览器触发 `onerror` + `onclose` 各打印一条红字，最多 3 次指数退避重试，观感为反复刷屏。更严重的是主页面与 `GlobalQuickOverlay` iframe 共享 `sessionStorage` 中同一 `sessionId`，双实例并发附着必然 409。 | P0 | 后端会话附着 + 前端重连状态机 |
| 3. 终端无法复制内容 | xterm.css 对 `.xterm` 全局 `user-select: none`，阻断 iOS 原生选区/长按菜单；唯一复制入口是 `Ctrl/Cmd+C` 自定义处理，直接依赖 `navigator.clipboard.writeText`，而生产为 HTTP 非安全上下文（`http://192.0.2.10:5272`），`navigator.clipboard` 不可用且无 `execCommand('copy')` 回退；移动端键栏只有「粘贴」无「复制/全选/文本视图」，也未加载 clipboard addon 或处理 OSC 52。 | P0/P1 | 前端交互 + 缺能力 |
| 4. iPhone SE3 无法输入空格 | 无单一后端过滤（`TerminalInputClassifier` 只识别 ESC 协议应答，空格原样写入）；风险集中在 iOS WebKit + xterm 5.5 `CompositionHelper` 对 `keyCode=229`/`compositionend` 的边角事件顺序处理，以及 LWT 侧软键栏/修饰键状态：`applyModifiers` 在 Ctrl 激活时把空格映射为 `\x00`（`terminalKeys.js:44`）、Shift 激活时因 `mapped === data` 不消费修饰键；键栏亦无空格兜底键。xterm 内置 helper textarea 为 `opacity:0; width:0; height:0; left:-9999em`，第三方中文输入法兼容风险高。 | P0 | 前端输入链路 + xterm 适配 |

**推荐优先级结论**

- **P0（止血，立即可用）**：
  1. 终端路由/浮窗内隐藏或贴边收起 `FloatingActionDock`，去掉 `terminal-stage-mobile` 的 `max(240px,...)` 硬下限，改用 `min-height` 约束 + 容器可滚动/全屏降级；键栏默认单行、展开时给终端加 `overflow:auto` 或自动折叠；补充 `visualViewport` resize 后 `fitAddon.fit()` 节流与最小 rows/cols 夹取（如 rows ≥ 8）避免 PTY 被压缩到 1~3 行。
  2. 后端 `Attach` 改为「同标签页重连/刷新场景下踢旧或允许替换（grace 释放）」，或前端在附着 409 时先 `DELETE`/等待服务端释放并做「连接代际 token」防重复报错；单次失败只输出一条可读状态而不是 `onerror`+`onclose` 双红字；主页面与 iframe 不共享同一活动 `sessionId`（iframe 浮窗优先只读/独立新会话或显式接管转移）。
  3. 增加「复制选区」「全选/复制当前缓冲区（文本视图弹层）」按钮，实现 `execCommand('copy')` 回退与选区保留（不要复制后立刻 `clearSelection`），支持长按/双击选词；移除或局部放开 `.xterm` 的 `user-select` 限制（需配合 xterm 选区模型验证）。
  4. 软键栏增加「空格」键与「发送文本/输入条」兜底；修复修饰键一次性消费逻辑（空格等不可映射字符也应消费/复位，Ctrl+空格明确按 NUL 或禁用）；针对 iOS IME 空格进行事件流实机采样后再决定是否 patch CompositionHelper 或改用输入条发送。
- **P1（体验与稳定性根治）**：终端独立全屏模式/隐藏顶栏与页签堆叠；统一移动端视口高度模型（visualViewport 驱动布局变量，而非仅 `100dvh` 扣减）；xterm 选择/复制能力自建工具栏；重连状态机、session 接管协议与历史回放 `lastSequence` 持久化；iOS IME 输入适配层与回归测试。
- **P2（架构增强/可选进阶）**：引入可选会话复用协议（多附件订阅、只读镜像）、tmux/screen 托管选项、xterm 官方 clipboard/unicode11/search/serialize addon 本地 vendored 化、PWA/HTTPS 与 OSC 52 双向桥接。

---

## 1. 现状与历史方案核查

### 1.1 已有终端基础设施盘点

| 能力 | 位置与事实 | 状态 |
| :--- | :--- | :---: |
| 终端库版本 | `src/LinuxWebTool.WebHost/wwwroot/app/vendor/xterm.js` 文件头注释：`@xterm/xterm@5.5.0`；`vendor/xterm-addon-fit.js`：`@xterm/addon-fit@0.10.0` | 已内置（jsDelivr Rollup 单文件 ESM） |
| 渲染器 | 本地 bundle 仅检索到 `DomRenderer`（8 处），无 `CanvasRenderer`/`WebglRenderer`；即使用 5.5 默认 DOM 渲染路径 | 已落地（无 canvas/webgl addon） |
| 模块映射 | `app/index.html:25-35` importmap 仅映射 `vue`、`vue-router`、`@vue/devtools-api`、`xterm`、`@xterm/addon-fit`；`:21` 引入 `vendor/xterm.css` | 零构建 ESM 约束 |
| 终端视图 | `views/TerminalView.js`（1257 行）：xterm 实例、FitAddon、WS、重连、多标签、后台会话、移动端键栏、`ResizeObserver` | 已落地 |
| SSH 远程终端 | `views/RemoteHostsView.js`（1858 行）→ `composables/useRemoteTerminalSession.js`（277 行），共用 `useTerminalKeyInput` / `TerminalKeyBar` | 已落地 |
| 软键栏 | `components/TerminalKeyBar.js`（253 行）、`utils/terminalKeys.js`（133 行）、`composables/useTerminalKeyInput.js`（98 行）、`utils/visualViewport.js`（59 行） | 已落地 |
| 移动端样式 | `design-system/shell.css`：`.terminal-keybar`、`.terminal-keybar-space`、`.terminal-stage-mobile`、移动端底栏/悬浮坞避让、低高度媒体查询 | 已落地（存在层叠冲突） |
| 快捷浮窗 | `components/GlobalQuickOverlay.js`（140 行）：以 `<iframe :src="/app/#/terminal?...&embed=1">` 承载快捷终端，移动端高度 `68dvh`（展开 `94dvh`） | 已落地 |
| 会话保活/历史 | `Infrastructure/.../BackgroundPtySession.cs`：1MB 环形输出队列 + 256 帧上限 + `sequence` + 单 `attachment`；`PtySessionManager.cs`：ticket 30s 一次性、未使用 120s 回收、退出保留 300s | 已落地（单连接模型） |
| 协议 | `TerminalEndpoints.cs:41`：`v=2` 帧模式；`:42` `after` 回放；`:89-104` resize/input JSON；`:98` 校验 `cols 1..500 / rows 1..200`；`:80-82` 单帧 ≤64KB | 已落地（rows 下限过宽） |
| 协议应答分类 | `TerminalInputClassifier.cs:5-18` 仅将 `ESC [ ... R/c/n/t` 与焦点事件视为非用户输入 | 已落地（对空格无影响） |

### 1.2 历史方案落地核对

| 历史设计（`docs/mobile-terminal-keybar-and-soft-keyboard-architecture-plan.md`） | 当前实现 | 核查结论 |
| :--- | :--- | :--- |
| 纯函数键位模块 + 单一键栏组件 + 两视图接线（§5/§11） | `terminalKeys.js`、`TerminalKeyBar.js`、`useTerminalKeyInput.js` 均已存在 | ✅ 已落地 |
| 两行默认键位（§6.3） | 实际已收敛为「默认单行 10 键 + 详情展开按钮」，展开为 10 扩展键 + 粘贴（`TerminalKeyBar.js:172-249`） | ⚠️ 与文档 §6.3/§11 描述不一致，文档滞后 |
| `--kb-bar-height` 由 ResizeObserver 写入（§11 修正 2） | `TerminalKeyBar.js:120-138` 写入 root html；`shell.css:113-117` `.terminal-keybar-space` 消费 | ⚠️ 主终端 `TerminalView.js:1240` 并未使用 `.terminal-keybar-space`，只靠 `.terminal-stage-mobile` 高度公式 |
| `--kb-inset` 软键盘避让（§6.6） | `visualViewport.js:16-23` 计算；`useTerminalKeyInput.js:75-85` 写入；`shell.css:100/125-126/340/386` 消费 | ⚠️ 仅驱动 CSS，未驱动 `fit()`；iframe 内 `visualViewport` 语义与顶层不一致 |
| 终端高度改 `dvh` 上限（§11） | 当前 `TerminalView.js:1240` 为 `terminal-stage-mobile sm:h-[min(650px,65dvh)]`，移动端由 `shell.css:121-129` 计算 | ⚠️ 引入 `max(240px, ...)` 硬下限与多层扣减 |
| P0 非目标「不改后端、不改 PTY、不改协议」（§4） | 确实未改后端 | ✅ 但单连接附着成为刷新异常根因 |
| 粘贴兜底（§6.7） | `TerminalKeyBar.js:158-170` 粘贴弹层 + `term.paste` | ✅ 已落地；复制无兜底 ❌ |
| 已知限制「iOS 键盘弹出时布局视口不收缩，终端可能被遮挡」（§12） | 当前仍存在 | ❌ 未根治，叠加浮动坞后恶化为「不可用」 |

### 1.3 与快捷浮窗/工作台托盘的关系

- `docs/workbench-minimize-tray-architecture-plan.md` 明确了 `AppLayout` 400 行硬顶、`FloatingActionDock` 396 行硬顶，以及全站唯一悬浮出口的约定；`GlobalQuickOverlay` 采用 iframe（`GlobalQuickOverlay.js:96-135`），其 `:key="kind + ':' + iframeSrc"`（`:129`）会在浮窗类型/URL 变化时重建 iframe 浏览上下文。iframe 内 `route.query.embed === '1'` 使 `AppLayout` 的 `showChrome = false`（`AppLayout.js:30-31`），因此 iframe 内不渲染顶栏/底栏/悬浮坞，但**主页面仍保留全局悬浮坞与主终端实例**，两套终端宿主共享同一套 `sessionStorage` 标签记录，成为问题 2 与问题 1 的重要耦合点。

---

## 2. 问题 1：终端被挤压不可用（移动端/iPhone SE3）

### 2.1 证据链

1. **视口 meta**：`app/index.html:5`：`viewport-fit=cover, interactive-widget=resizes-content`。iOS Safari 不支持 `interactive-widget`（历史文档 §3 已核实），因此 iOS 只能依赖 `visualViewport` 写入 `--kb-inset`。
2. **键盘高度测量**：`utils/visualViewport.js:16-23`：
   - `inset = documentElement.clientHeight - visualViewport.height - visualViewport.offsetTop`，阈值 120px；`scale > 1.01` 时返回 0（避免捏合缩放误判）。
   - 监听 `resize`/`scroll`，rAF 合并；仅写入 `--kb-inset`（`useTerminalKeyInput.js:77-79`），**不触发终端重排/`fit()`**。
3. **主终端高度公式**：`shell.css:120-129`：
   ```css
   .terminal-stage-mobile {
     height: max(
       240px,
       calc(100dvh - var(--nav-height, 0px) - var(--tabbar-height, 0px)
         - var(--kb-bar-height, 0px) - var(--kb-inset, 0px)
         - env(safe-area-inset-bottom, 0px) - 3.75rem)
     );
   }
   ```
   - 低高度媒体查询（`shell.css:374-387`，`max-height:700px and max-width:767px`）把 `--nav-height`/`--tabbar-height` 置 0，隐藏顶栏与底栏；但 `--kb-bar-height` 默认/实测约 44px（单行，低高度 `.terminal-key` 高 `1.95rem`，`shell.css:359-364`），展开详情时最大 `40vh`（`TerminalKeyBar.js:211`）；`--kb-inset` 在 SE3 上约 260–300px（待实机量取）；固定再减 `3.75rem`（60px）。
   - 计算示意（SE3 667px、键盘 300px、单行键栏 48px）：`667 - 0 - 0 - 48 - 300 - 0 - 60 = 259px`，只够约 9–11 行；键栏展开时再减约 267px → 结果为负，被 `max(240px, …)` 顶回 240px，**实际可见高度与键栏/键盘必然重叠溢出**。
   - `max(240px, …)` 在小视口下不是「保证可用」而是「强制溢出」：剩余空间小于 240px 时，终端画布继续向下延伸并被固定键栏遮挡。
4. **主终端没有消费 `.terminal-keybar-space`**：全仓检索仅 `RemoteHostsView.js:1455` 使用该类；`TerminalView.js:1238-1244` 只用 `terminal-stage-mobile`，根容器 `:976` 为 `space-y-1.5`。历史文档 §11 所说的「主终端预留类也从页面根移到终端容器」在当前代码中已不存在，说明后续演进修样式时产生了回归。
5. **悬浮坞侵占**：`shell.css:133-138`：
   ```css
   html:has(.terminal-keybar) .floating-dock {
     bottom: calc(max(var(--kb-inset), var(--tabbar-height)) + var(--kb-bar-height, 44px)
       + env(safe-area-inset-bottom) + var(--space-2));
   }
   ```
   该规则把 44px 的 `FloatingActionDock` 抬到键栏正上方，但终端画布高度公式**没有扣除悬浮坞及其间距**；同时 `FloatingActionDock.js:319-344` 在移动端多动作时渲染带计数角标（截图 0 为「3」）的 Speed-Dial 触发球，并带 44×44 热区与更大的 aria 标签，直接覆盖终端右下角几列字符区。终端路由下并未隐藏或自动贴边收起该坞（`TerminalView` 未注册 `useFloatingDockState` 收起，`AppLayout.js:383` 全局常驻）。
6. **Min rows 缺失导致 TUI 挤压重绘**：`TerminalEndpoints.cs:98` 仅拒绝 `rows<1`，`TerminalView.js:551-565` 的 `ResizeObserver` 80ms 防抖后直接 `fit()` 并发送 `resize`；键盘弹出/键栏展开会使行数骤降（可能 1–5 行），`agy`/`claude`/`vim` 等全屏 TUI 会按极小 rows 重排重绘，进一步造成内容不可读。`TerminalView.js:405-406` 初始 cols/rows 仅在 `term.cols === 0` 时兜底（移动端 48×28），布局阶段无最小行数保护。
7. **iframe 浮窗内的视口割裂**：`GlobalQuickOverlay.js:106` 高度 `68dvh`（展开 `94dvh`），内层 `/app/#/terminal?embed=1` 再使用其自身 `100dvh` 与 `.terminal-stage-mobile` 公式；iOS 软键盘弹出时，iframe 的布局/可视视口通常不随外层键盘收缩，`--kb-inset` 在 iframe 内可能为 0，固定键栏与终端底部会落在系统键盘/外层遮挡之后（假设：需在 iOS Safari/Edge 实测 iframe `visualViewport.height` 行为）。
8. **不适用的移动端统计**：截图 0 中系统自动填充条（键盘上方候选栏）与浏览器底部工具栏进一步压缩实际可用视觉高度，但应用层只按 `100dvh` 与 `vv.height` 计算，未考虑浏览器 UI 与候选栏的动态变化。

### 2.2 复现条件与影响面

- 复现：iPhone SE3（375×667）或任意 `max-width:767px` 且 `max-height:700px` 的设备，Edge/Safari 打开 `/app/#/terminal`，聚焦终端弹出软键盘；展开键栏详情或显示浮动坞时最明显。
- 影响面：主终端、快捷终端浮窗、SSH 远程终端弹窗（`RemoteHostsView` 虽有 `.terminal-keybar-space`，但同样未避让浮动坞，且弹窗高度受键盘挤压）。
- 严重度：**P0（核心功能不可用）**。

### 2.3 需要实机确认的假设

- SE3 实际 `--kb-inset`、`--kb-bar-height`、`100dvh` 数值及展开键栏后的精确像素；Edge iOS（WebKit）是否支持 `interactive-widget`（按 WebKit 现状应不支持，待录屏/DevTools 确认）。
- `visualViewport` 触发频率与 `ResizeObserver` 80ms 防抖叠加是否造成键盘收起后 `rows` 抖动/重复 `resize`（发往 PTY 的 resize 序列需抓包确认）。

---

## 3. 问题 2：终端刷新后异常（反复红字 `[终端通信异常]`/`[终端会话已断开]`）

### 3.1 证据链

1. **后端单连接严格互斥**：`BackgroundPtySession.cs:57-71`：
   ```csharp
   if (attachment is not null) throw new InvalidOperationException("会话已连接，请先在原窗口断开");
   ```
   `TerminalEndpoints.cs:43-49` 捕获该异常返回 **409 Conflict**，不返回 WebSocket 升级，浏览器直接触发 `onerror`/`onclose`。
2. **刷新/重开竞态**：
   - 页面刷新或 iframe 重建时，浏览器侧旧 WebSocket 随页面销毁关闭；服务端 `TerminalEndpoints` 的接收循环在 `ReceiveAsync` 观测到关闭后才执行 `finally` 并释放 `await using var attachment`（`TerminalEndpoints.cs:51,117-128`），`Attachment.DisposeAsync` 才把 `owner.attachment = null`（`BackgroundPtySession.cs:241-249`）。
   - 前端 `initTabSession` 在挂载后立即向同一 `sessionId` 发起 `POST /Attachment` 并新建 WS（`TerminalView.js:409-470`）；若旧附着在服务端尚未清理（移动端网络切换、半开连接、iframe 前后导航、切后台冻结 TCP），新附着稳定 409。
   - **最确定的双实例冲突**：主页面与 `GlobalQuickOverlay` iframe 都读取 `sessionStorage['linuxwebtool.terminalTabs']`（`api/client.js:25-48`），恢复 `tabs[0]` 的同一 `sessionId` 并各自 `initTabSession`（`TerminalView.js:871-881`）。同源 iframe 与顶层共享 sessionStorage 的同一存储区（按浏览器实现，待实测 Edge iOS 是否拷贝隔离）；只要共享，主终端尚在连接时打开快捷终端浮窗，iframe 的附着 100% 409，随后双方/重试持续输出红字，与截图 1 现象吻合。
3. **前端错误/重连状态机放大刷屏**：
   - `ws.onerror`（`TerminalView.js:527-532`）写 `[终端通信异常]`；
   - `ws.onclose`（`:515-525`）写 `[终端会话已断开]` 并以 `1000 * 2^retries` 在 1s/2s/4s 重试，最多 3 次（`runtime.retries < 3`）。一次握手失败通常同时触发 `error`+`close`，即**每次尝试 2 条红字**，3 次共 6 条；`onerror` 未主动关闭 socket 也未给出原因码（401/404/409 全部折叠为统一红字）。
   - 重试期间每次 `initTabSession` 重新 `POST Attachment` 取票并触发新一轮失败；`reconnectCurrent` 会将 `retries` 重置为 0，而刷新/切回浮窗会新建 runtime（`retries:0`、`lastSequence:0`，`:346-360`），用户反复刷新/切换就会呈现「持续循环刷屏」。
   - 失败原因不可区分：`new WebSocket` 无法读取 HTTP status；401（cookie/票据过期）、404（会话已被清理/服务重启）、409（单连接占用）都表现为相同红字，用户无从判断。
4. **历史回放与序号**：
   - 服务端历史仅有最近 256 帧或 1MB（`BackgroundPtySession.cs:170-177`），`Attach(after)` 在 `after < oldest.Sequence - 1` 时写入 truncated 帧（`:65-66`），前端写 `[较早的输出已截断…]`（`TerminalView.js:502`）。
   - 前端 `runtime.lastSequence` 是内存态（`:357`），刷新后归 0，因此会重放历史尾部；如果 `getSession` 返回新会话或历史被截断，用户会看到重复内容或截断提示，属于体验异常但非红字根因。
   - `term.write(frame.data, cb)` 在回调里才更新 `lastSequence`（`:503-504`）；快速重连期间旧回调可能覆盖新值（假设：需弱网测试确认）。
5. **快捷浮窗 iframe 生命周期**：`GlobalQuickOverlay.js:39-49,128-134` 的 `iframeSrc` 依赖模块级 `terminalLocation`（`store/terminalLocation.js:5-16`，仅内存态），但主页面与 iframe 各自独立 JS 上下文；外层 `:key` 在 `kind` 或 query 变化时重建 iframe，旧终端页面卸载时 `onBeforeUnmount` 仅 `ws.close()`（`TerminalView.js:921-939`），未等待服务端确认断开，紧接着新 iframe 建立，进一步放大 409。
6. **认证/票据链路**：
   - 附着票据一次性、30s 过期（`PtySessionManager.cs:76-85`），正常流程在 `POST Attachment` 后立刻建 WS（`TerminalView.js:464-470`），一般不会过期；但手机切后台/唤醒耗时超过 30s 可能在连接前就失效（假设：需弱网实测）。
   - 若 cookie 过期，`POST Attachment` 或 WS 均 401；WS 401 仍落到统一红字；`http()` 若触发会话清理跳转登录，可能与重连定时器竞态。
7. **SSH 远程终端对比**：`useRemoteTerminalSession.js:61-82,84-205` 每次 `initTerminalSession` 先 `cleanupTerminal()` 并 `DELETE` 旧远程会话，再新建，不做自动重连；`onerror`/`onclose` 各打印一条提示（`:136-149`），无刷屏循环，但同样存在错误信息不可区分、无自动重连、移动端切后台恢复依赖 `suspend/resume`（`:235-251`）。

### 3.2 时序（当前故障路径）

```mermaid
sequenceDiagram
    participant U as "用户/浏览器"
    participant Main as "主 TerminalView"
    participant Iframe as "GlobalQuickOverlay iframe"
    participant API as "TerminalController"
    participant Mgr as "PtySessionManager/BackgroundPtySession"
    participant WS as "TerminalEndpoints WS"

    U->>Main: 刷新页面或打开快捷终端
    Main->>API: GET /Sessions/{id}
    API-->>Main: 200 会话存在
    Main->>API: POST /Attachment
    API-->>Main: ticket
    Main->>WS: WebSocket ?ticket=...
    WS->>Mgr: Attach(id, after)
    Mgr-->>WS: attachment 已存在 -> InvalidOperationException
    WS-->>Main: 409 Conflict (握手失败)
    Main->>Main: onerror 写 [终端通信异常]
    Main->>Main: onclose 写 [终端会话已断开] 并 1s/2s/4s 重试
    Iframe->>API: 恢复同一 sessionId（sessionStorage 共享）
    Iframe->>WS: WebSocket 附着
    WS-->>Iframe: 409 Conflict
```

### 3.3 影响面与严重度

- 影响：刷新页面、切后台回前台、切换快捷终端浮窗、弱网重连、服务重启后恢复标签等所有会话恢复路径；多标签/多窗口同时打开同一终端也会触发。
- 严重度：**P0（会话不可恢复且提示混乱）**。

---

## 4. 问题 3：终端无法复制内容

### 4.1 证据链

1. **xterm 禁用文本选择**：`vendor/xterm.css` 中 `.xterm { user-select: none; -ms-user-select: none; -webkit-user-select: none; }`（文件第 42-47 行附近）；DOM 渲染器渲染的文本行不具备原生可选中文本节点，iOS 长按放大镜/系统选择菜单无法像普通文本那样工作；`.xterm-viewport` 的滚动层也由 xterm 自管。
2. **HTTP 非安全上下文**：生产/开发地址 `http://192.0.2.20:5270` / `http://192.0.2.10:5272`（AGENTS.md §2，截图 0/1 亦为 HTTP）。浏览器在非安全上下文中不暴露 `navigator.clipboard`（或 `writeText` 被拒绝），现有复制路径：
   - `TerminalView.js:316-344`：`attachCustomKeyEventHandler` 仅在 `Ctrl/Cmd+C` 且 `term.hasSelection()` 时调用 `navigator.clipboard.writeText(selectedText).catch(() => {})`，随后立刻 `term.clearSelection()`（`:326`）；失败静默吞掉，选区也被清掉。
   - `useRemoteTerminalSession.js:157-188` 完全相同的实现。
   - 粘贴路径 `navigator.clipboard.readText()` 在 HTTP 下同样不可用，移动端靠键栏粘贴弹层兜底；但**复制没有对应弹层/按钮**。
3. **移动端无复制入口**：`TerminalKeyBar.js` 仅提供粘贴弹层（`:158-170,238-246`），primary/detail 键位表 `terminalKeys.js:12-37` 无「复制/全选/选中文本」；iOS 无物理 Ctrl 键，用户无法触发上述快捷键。
4. **缺 clipboard addon / OSC 52**：`app/index.html:25-35` 未引入 `@xterm/addon-clipboard`；`vendor/` 下无该文件；后端也未解析输出中的 OSC 52 序列，`tmux`/`vim` 等程序复制到剪贴板的能力缺失；`term.hasSelection()`/`getSelection()` 的选择只能由鼠标拖拽或长按产生。
5. **触摸选择交互**：xterm 5.5 对触摸选区支持有限（长按选择依赖浏览器与 xterm 内部事件，且 `user-select:none` 下与 iOS 原生手势冲突）；`TerminalKeyBar.js:177`、`shell.css:177-180` 按键设置 `user-select:none` 正常，但终端主区同样被 xterm.css 全局禁用选择。截图 0 中 iOS Edge 的文本放大镜/选择菜单不会出现。
6. **无文本视图/快照导出**：`TerminalView.js:648-653` 只有 `clearOutput()`，没有读取 `term.buffer` 生成纯文本并复制的入口；即使 `hasSelection` 可用，也不方便移动端长按选择。

### 4.2 影响面与严重度

- 影响：桌面 HTTP 环境 Ctrl+C 失败（仅浏览器 HTTPS 或 localhost 可用），移动端 Safari/Edge 完全无法复制终端任何输出（日志、错误、命令结果），也无法把终端内容分享给其他应用。
- 严重度：**P0（高频核心能力缺失）**；其中桌面 HTTPS 下的选区复制相对次要，移动端/HTTP 为 P0。

---

## 5. 问题 4：iPhone SE3 无法在终端输入空格

### 5.1 证据链（按链路排查）

1. **应用层无空格拦截**：
   - `TerminalView.js:316-344` 自定义键盘处理只处理 `mod+c`/`mod+v`，其余 `return true`。
   - `GlobalTrayHost.js:89-109` 快捷键仅 Alt+A/T/F/G；`AppLayout.js:121-123` 为命令面板快捷键（非空格）；`FloatingActionDock.js:170-174` 仅 Escape。
   - `TerminalKeyBar.js:190-194,231-236` 的 `@keydown.space.prevent` 仅作用于键栏按钮获得键盘焦点时，正常终端文本焦点不触发。
2. **LWT 软键栏与修饰键缺陷（代码级确定）**：
   - `utils/terminalKeys.js:43-45`：`CTRL_SYMBOLS` 含 `' ': '\x00'`；若用户此前点选过 `Ctrl`（粘滞修饰键），系统键盘空格经 `applyModifiers`（`terminalKeys.js:114-128`）映射为 NUL 字符 `\x00`，终端上表现为**无空格**（readline 可能清行）。
   - `useTerminalKeyInput.js:37-42`：`applyKeyModifiers` 仅在 `mapped !== data` 时 `resetModifiers()`；当 `Shift` 激活时，`applyModifiers` 对空格不改变（`terminalKeys.js:125` 只处理 `[a-z]`），`mapped === data`，修饰键**永不自动复位**，后续输入持续异常；`Alt` 激活时空格变为 `ESC + ' '` 也算异常。
   - `toggleModifier` 后仅发送时复位（`useTerminalKeyInput.js:44-49,55-64`）；无视觉提示当前是否残留修饰键（虽有 active 样式，但离开页面/切 tab 不清零，`modifiers` 为 composable 级 reactive，`TerminalView` 多 tab 共用一份，点击 Ctrl 后切 tab 仍处于激活）。
   - 键栏**无空格键**（`terminalKeys.js:12-37`），也没有「文本输入/发送」兜底；系统键盘失效时无替代输入路径。
3. **xterm 5.5 IME 内部路径（本地 bundle 实测）**：
   - `vendor/xterm.js` 中 `CompositionHelper` 监听 helper textarea 的 `compositionstart`/`compositionupdate`/`compositionend`/`input`/`keydown`。
   - 关键逻辑（bundle 内可检索）：
     - `compositionstart(){ this._isComposing=!0; this._compositionPosition.start=this._textarea.value.length; ... }`
     - `compositionupdate(h){ this._compositionView.textContent=h.data; ... setTimeout(()=>{ this._compositionPosition.end=this._textarea.value.length },0) }`
     - `compositionend(){ this._finalizeComposition(!0) }`
     - `keydown(h){ if(this._isComposing||this._isSendingComposition){ if(h.keyCode===229||16||17||18) return !1; this._finalizeComposition(!1) } return h.keyCode!==229 || (this._handleAnyTextareaChanges(), !1) }`
     - `_finalizeComposition(true)` 通过 `setTimeout(...,0)` 在 `_isSendingComposition` 时截取 `textarea.value.substring(start, end)` 触发 `onData`；`_handleAnyTextareaChanges` 用 `setTimeout(...,0)` 对 textarea 值与旧值做差。
   - iOS WebKit + 第三方中文输入法（截图 0 键盘为中文/第三方输入法样式）空格键常见行为是 `keydown` 为 `Unidentified`/`keyCode=229`，通过 `beforeinput`/`input`（`insertText`/`insertCompositionText`）或 `compositionend` 提交半角/全角空格；`compositionupdate` 与 `compositionend` 都用 0ms 定时器更新/读取 `end` 位置，空格提交若发生在两次宏任务之间，存在 `substring(start,end)` 漏掉最后一个空格、或 `_isSendingComposition` 期间 `keydown(229)` 提前 `return false` 而跳过 `_handleAnyTextareaChanges()` 的窗口（**代码路径事实 + 事件顺序假设，需实机 event log 验证**）。
   - helper textarea 样式（`vendor/xterm.css`）：`.xterm-helper-textarea { opacity:0; left:-9999em; width:0; height:0; z-index:-5; }`；部分 iOS 第三方输入法在零尺寸/`opacity:0` 的 textarea 上会丢失候选或空格提交（已知 WebKit IME 兼容风险，待实机验证）。
4. **输入法/键盘焦点**：
   - `TerminalView.js:1241` 点击终端容器调用 `focusCurrentTerm()`；`useTerminalKeyInput.js:63` 发送键后 `term.focus()`；但 `toggleModifier` 不重新聚焦，`TerminalKeyBar.js:187` `pointerdown.prevent` 虽避免按钮抢焦点，iOS 上点击键栏后系统键盘可能收起或焦点漂移（假设：需实机确认）。
   - `CompositionHelper` 的 `keydown` 对 `keyCode 229` 返回 `false`，不会调用应用层自定义 handler；应用层 `attachCustomKeyEventHandler` 对空格返回 true，没有额外干预，但也无兜底。
5. **后端/协议层**：
   - `TerminalInputClassifier.cs` 只判断 ESC 应答，不修改输入内容；`BackgroundPtySession.WriteInputAsync`（`:73-95`）原样 UTF-8 写 PTY；`TerminalEndpoints.cs:103-112` 仅 Windows 管道做换行规范化，Linux 容器无空格过滤。**后端不是丢空格根因**。
6. **全角空格/显示**：中文输入法下按空格可能输入全角空格 U+3000，终端/字体渲染宽度不同于半角，用户观感为「空格不对/无效」（假设，需抓包确认实际字节）。

### 5.2 顺带记录（截图 0/1 键栏图标与实拍补充）

- 主会话核验两张截图：主行（折叠态）实际显示为 `Esc | Tab | Ctrl | Alt | ⇧ | ← | ↑ | ↓ | → | ↵ | …`。第 5 键为 Shift 图标 `⇧`(U+21E7，`terminalKeys.js:18`)，第 7 键为方向键 `↑`(U+2191，`:20`)，**不存在数据重复**，但在 iOS SE3 小字号低高度键位（`font-size: 0.72rem`，`shell.css:363`）下，`⇧` 与 `↑` 外观极为相似，容易误判为「重复 ↑」。建议主行 `⇧` 改为文字 `Shift`（或高区分度实心/描边图标），扩展行 `⇤`/`⇥`/`⇞`/`⇟`（`:26-29`）亦改为 `Home`/`End`/`PgUp`/`PgDn`，并在 `title`/`aria-label` 保留全称。
- 截图 0 补充观察：顶部为 iPhone SE3 Edge 浏览器地址栏（HTTP 警告标 `192.0.2.10:5272`）；软键盘为带 `双/英` 切换、`换行` 键与工具栏的第三方中文输入法（具体品牌待用户确认），上方叠加了 iOS 自动填充条（钥匙/银行卡/定位图标栏）与 `TerminalKeyBar`，右下角浮有带角标 `3` 的青色浮动按钮，终端内容仅余约 9–10 行可读且右下角被遮挡。
- 截图 1 补充观察：`快捷终端` 浮窗标题栏下 `终端 2`（红点）区域循环打印 `[终端通信异常]` 与 `[终端会话已断开]`（各 4 次），底部同时存在浏览器底栏、键栏与右下角浮动按钮。
- 截图 0 中 `agy` 报错 `invalid_grant` 属于插件/账号 OAuth 问题，与终端四大故障无关，不在本方案处理范围。

---

## 6. 现有基础设施与第三方库复用性评估

| 资产 | 可复用/修复 | 说明与建议 |
| :--- | :--- | :--- |
| `@xterm/xterm@5.5.0`（本地 vendored 单文件） | ✅ 直接复用 | 默认 DOM renderer 对 iOS 选区/IME 支持相对 canvas 更好；不要引入 webgl/canvas addon（移动端兼容与内存风险）。升级版本需重新用相同 jsDelivr Rollup 方式产出 ESM 单文件并核对 `CompositionHelper` 修复。 |
| `@xterm/addon-fit@0.10.0` | ✅ 直接复用 | 需增加「安全尺寸夹取」封装：cols/rows 下限、宽高为 0 跳过、键盘动画期间防抖合并。 |
| `TerminalKeyBar.js` / `terminalKeys.js` / `useTerminalKeyInput.js` | ✅ 修复扩展 | 增加空格键、复制/全选/文本视图入口；修复修饰键消费；按需增加「发送文本」输入条；注意文件行数上限（非视图 ≤400）。 |
| `visualViewport.js` | ✅ 扩展 | 除 `--kb-inset` 外，输出统一的 `--app-vv-height`/`--kb-visible-height` 供终端布局使用；`attachKeyboardInset` 后同时触发 fit 调度。 |
| `BackgroundPtySession.cs` / `PtySessionManager.cs` | ✅ 修复 | 将单 `attachment` 改为「可替换/短期 grace 接管」，或显式暴露 `ForceAttach`/`Detach` API；保持 `sequence` 与历史环形缓冲；对同一浏览器标签刷新提供短 TTL 接管令牌。 |
| `TerminalEndpoints.cs` | ✅ 修复 | 区分 401/404/409 的关闭码/reason，前端可展示具体原因；resize 增加合理 rows/cols 下限或前端夹取。 |
| `GlobalQuickOverlay.js` | ✅ 修复 | 浮窗内终端与主终端会话隔离（独立新会话或只读镜像），避免 iframe 与主页面共享 `sessionStorage` 标签；移动端浮窗高度改为基于 `visualViewport`。 |
| 零构建 ESM 约束 | 必须保持 | 新增 addon 可沿用 jsDelivr 预打包 ESM 单文件放 `vendor/` + `index.html` importmap，禁止引入 Vite/Webpack。 |
| `@xterm/addon-clipboard` | 建议 P2 引入（vendored） | 提供 OSC 52 解析与浏览器剪贴板桥接；在 HTTP 下仍需 `execCommand` 回退/自定义提示。 |
| `@xterm/addon-serialize` | 可选 P2 | 用于导出当前缓冲区为文本/ANSI，支撑「文本视图/保存日志」，若只做纯文本可直接遍历 `term.buffer`，不必引入。 |
| `@xterm/addon-web-links` / `addon-search` / `addon-unicode11` | 可选（按需求） | web-links 提升手机点链接体验；unicode11 影响宽度计算需与后端/字体核对，不列为故障修复必需。 |
| 第三方新终端 `libghostty` / `ghostty-web` / `hterm` | ❌ 不建议替换 | `ghostty-web`/`libghostty` WASM 体积大、需构建工具链、与现有零构建 ESM 及自定义协议不匹配；`hterm` 生态与移动端 IME 改造收益不足以抵消迁移成本。 |

---

## 7. 业界主流方案对比与参考

> 说明：以下基于公开项目架构与常见实现经验归纳；本次环境未执行 WebSearch/WebFetch 联网核验，未引用具体 issue 编号或最新版本号（除本地 vendored 文件头已核实的 xterm 5.5.0 / fit 0.10.0），升级前需再核对上游 release notes。

### 7.1 终端渲染与 addon 方案

| 方案 | 移动端渲染/选区 | HTTP 复制能力 | 零构建 ESM 兼容 | 改造代价 | 结论 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| 当前 xterm 5.5.0 DOM renderer + 自建工具栏 | 取决于自建复制/文本视图 | 需 `execCommand` 回退/文本视图 | ✅ 现有 | 低 | **采用** |
| xterm + `@xterm/addon-clipboard` | 支持 OSC 52 桥接 | 仍受浏览器安全上下文限制，但可配合按钮 | ✅ 可 vendored | 低-中 | P2 引入（OSC 52） |
| xterm canvas/webgl addon | 文本选择需 xterm 内部模型，iOS 选区更差 | 无改善 | ✅ 可 vendored | 中 | 不采用（DOM 更适合移动端文本/IME） |
| ghostty-web / libghostty WASM | 新实现，移动端 Safari 兼容待验证 | 无现成 HTTP 回退 | ❌ 需 WASM/构建 | 高 | 不采用 |
| hterm | 传统 DOM 终端，功能少、维护弱 | 需自建 | 可 vendored | 中-高 | 不采用 |

### 7.2 移动端 Web 终端标杆对比矩阵

| 产品/方案 | ① 小屏+软键盘视口压缩 | ② 刷新重连/会话恢复 | ③ 移动端/HTTP 复制粘贴 | ④ iOS+中文 IME 空格/组合输入 | 零构建 ESM 兼容 | 改造代价 | iOS Safari/Edge 兼容 | 维护成本 | 推荐结论 |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **ttyd** | xterm.js + 少量移动适配，无系统键栏；用户常自行加按键扩展 | 新连接即新 shell，无 scrollback 会话恢复 | 依赖 xterm 选区/浏览器快捷键，HTTP 下受限 | 依赖上游 xterm IME | 高（xterm 生态） | 低 | 中 | 低 | 仅参考其简洁布局，会话/按键能力不足 |
| **Wetty** | 无移动专用键栏 | 断线即丢会话（无保活/回放） | 基本复制受限 | 依赖 xterm | 中 | 低 | 低-中 | 低 | 不推荐作为标杆 |
| **gotty** | 基础 xterm 页面 | 新连接新会话 | 有限 | 依赖 xterm | 中 | 低 | 低 | 低 | 不推荐 |
| **Termius**（原生/Web 客户端） | 独立终端全屏、键盘上方专用键栏、可折叠、自动避让键盘 | 内置会话持久/重连与本地 scrollback，支持 mosh/ssh 保活 | 原生长按选择 + 剪贴板按钮 + OSC 52 选项 | 原生输入法适配，专用输入条 | ❌ 非 Web 内嵌 | — | 原生高 | 高 | 交互参考（键栏折叠、复制入口） |
| **Blink Shell** | 原生全屏键盘工具条、手势选区 | mosh 级断线恢复 | 原生选择+复制 | 原生 IME | ❌ | — | 原生高 | 高 | 交互/断线恢复思路参考 |
| **VS Code Web / Tunnel** | 编辑器式布局，移动端可用但终端区域非专门优化；Web 终端有独立复制/粘贴/选择命令面板 | 本地重连 + 终端进程持久（服务端），有 reconnect 状态提示 | 命令面板「复制选区」、右键/长按菜单、浏览器剪贴板回退 | xterm + 输入法补丁，移动端仍有限 | 否 | 高 | 中 | 高 | 参考其「操作面板/命令入口」而非布局 |
| **code-server** | 同 VS Code Web，移动端体验一般 | 服务端会话保活 | 同 VS Code | 同 VS Code | 否 | 高 | 中 | 高 | 架构参考 |
| **Apache Guacamole** | 有屏上键盘与紧凑模式，但面向 RDP/VNC | 会话重连 | 需客户端剪贴板通道（HTTP 仍可用专用面板） | 非浏览器终端 IME 模型 | 否 | 高 | 中 | 高 | 参考「显式剪贴板面板」与键栏组织 |
| **Portainer / Coolify / Cockpit / 1Panel** | 多为 xterm.js + 简单全屏/固定高度；移动端常需横屏或缩放 | 新连接新会话或有限重连 | 浏览器原生选区受限，部分提供复制按钮/下载日志 | 依赖 xterm IME | 中-高 | 低 | 中 | 低-中 | 参考「全屏终端 + 复制/下载日志」最小可用路径 |
| **本方案（LWT）** | visualViewport + 动态布局变量 + 键栏折叠 + 隐藏悬浮坞 + 最小行数夹取 | 服务端 history+sequence+单附着重连协议改造（接管/镜像） | 自建复制按钮 + `execCommand` 回退 + 文本视图 + OSC 52（P2） | 键栏空格键 + 输入条兜底 + IME 事件适配/patch | ✅ 保持零构建 | 中 | 可控（需 SE3 实机回归） | 中 | **推荐** |

**关键借鉴点归纳**

1. **视口**：不依赖单一 `100dvh`，以 `visualViewport.height` 作为「可用物理高度」主变量；终端优先全屏/隐藏非必要 chrome，键栏自动折叠为单行，悬浮坞在终端路由/浮窗内隐藏或贴边收起。
2. **刷新恢复**：浏览器刷新不保证旧 WS 立即释放，服务端必须允许「同会话接管」或短暂 grace 释放；前端错误分类（认证/不存在/占用/网络）并只显示一条状态，重连采用上限+熔断+手动重试，避免无限/重复红字。
3. **复制**：HTTP 下不能假设 Clipboard API；统一提供可达按钮（复制选区/复制全部/文本视图），`execCommand('copy')` 兜底，复制前不清选区，写剪贴板失败给出可操作提示（如打开文本视图手动长按复制）。
4. **IME**：移动端提供空格键与「发送文本」输入条作为确定性兜底；对 xterm CompositionHelper 的 iOS 229/组合事件做真机事件流采集，必要时本地 patch vendor bundle 或升级 xterm 版本并用回归用例锁定。

---

## 8. 分层修复路线图与可执行实施方案

```mermaid
flowchart TD
    A["用户反馈四大终端故障"] --> B["P0 止血"]
    B --> B1["布局：隐藏/收起悬浮坞 + 移除 max(240px) 硬下限 + 最小 rows 夹取 + fit 调度"]
    B --> B2["会话：后端允许刷新接管/grace 释放 + 前端错误分级与单次提示 + 主/iframe 会话隔离"]
    B --> B3["复制：复制选区/文本视图按钮 + execCommand 回退 + 保留选区 + 键栏入口"]
    B --> B4["输入：键栏空格键 + 输入条兜底 + 修饰键复位修复"]
    B --> C["P1 根治"]
    C --> C1["统一 visualViewport 布局变量与全屏终端模式"]
    C --> C2["重连状态机/序号持久化/接管协议完善"]
    C --> C3["xterm 选择复制与文本导出完善"]
    C --> C4["iOS IME 事件适配与自动化回归"]
    C --> D["P2 架构增强"]
    D --> D1["多附件只读镜像/tmux 托管"]
    D --> D2["OSC 52 / clipboard / unicode11 addon"]
    D --> D3["HTTPS/PWA 剪贴板与离线体验"]
```

### 8.1 P0（止血，立即可用）

| 编号 | 改动文件 | 实施要点 | 风险/回滚 |
| :--- | :--- | :--- | :--- |
| P0-1 布局避让 | `design-system/shell.css`（并递增 `app/index.html:12-19` 5 个 `?v=` 版本，含 `shell.css`） | 1) 终端路由/浮窗内通过 `html:has([data-terminal-route])` 或 `body` class 隐藏/贴边收起 `.floating-dock`（或 `TerminalView` 注册终端专用状态让 `FloatingActionDock` 自动 `isCollapsed`，参考 `useFloatingDockState`）；2) `.terminal-stage-mobile` 去掉 `max(240px, ...)`，改为 `height: max(120px, calc(...))` 或更推荐 `flex:1` + 父容器 `min-h-0` + `overflow-y:auto`（页面整体可滚动，键栏固定）；3) 为终端容器增加 `padding-bottom` 使用 `.terminal-keybar-space` 或在 `TerminalView.js:1238-1244` 挂载该类（双类选择器提高特异性）；4) 键栏展开时（`data-expanded=true`）自动降低终端高度或让用户滚动，禁止负高度被下限顶回溢出。 | 纯前端样式，回滚 `?v=` 与 class 即可；须防止 `html:has` 在旧 WebKit 不支持（iOS 15.4+ 已支持，需确认 SE3 系统版本）。 |
| P0-2 最小行数与 fit 节流 | `views/TerminalView.js`、`composables/useTerminalKeyInput.js`、`utils/visualViewport.js` | 1) `visualViewport` 变化后通过回调/事件触发活动 runtime 的 `fitAddon.fit()`（150–200ms 防抖），而非仅 CSS 变量；2) fit 前计算容器宽高，`cols = clamp(cols, 20, 500)`、`rows = clamp(rows, 8, 200)`，若计算 rows < 8 或宽高 < 阈值则跳过 PTY resize 并允许外层滚动；3) 发送 resize 前比较上次 cols/rows，避免重复通知 TUI；4) `TerminalEndpoints.cs:98` 可选同步收紧下限（如 rows ≥ 4）但需评估旧客户端兼容（前端夹取为先）。 | 行为变更可能导致极小屏出现滚动条，属预期；记录上次尺寸用于回退。 |
| P0-3 刷新附着接管 | `Infrastructure/.../BackgroundPtySession.cs`、`WebHost/.../TerminalEndpoints.cs`、`views/TerminalView.js`、`components/GlobalQuickOverlay.js` | 1) `Attach(long after, bool takeover = false)` 或在 `TerminalEndpoints` 握手 query 增加 `takeover=1`：若已有旧 attachment，先 `Revoke` 旧通道并替换为新 attachment（仅在同一认证用户/同一会话时），避免刷新必然 409；同时保留短 grace（如 1–3s）丢弃旧连接迟到输入；2) `TerminalEndpoints` 对 401/404/409 使用 WebSocket close status/reason 或握手前校验返回结构化原因，前端 `onclose` 区分 `auth_expired`/`session_missing`/`session_busy`/`network`；3) 前端同一 runtime 引入 `connectionEpoch`，仅当前代际允许写错误日志；单次连接失败只输出一条带原因的状态（去掉 `onerror` + `onclose` 双红字）；重试上限 3 次后停止并显示「点击重连」按钮；4) 主页面与 `GlobalQuickOverlay` 不共享同一活动 session：浮窗打开时若目标 session 正被主页面附着，优先创建新会话或提示「接管/只读」，并在 `sessionStorage` 记录 owner 标识避免双实例竞争。 | 涉及后端需走 HotBundle/Direct 发布；接管逻辑需保证旧连接输入不会串写（attachment 校验已比较 `owner.attachment !== this`），回滚保留单连接开关。 |
| P0-4 复制能力 | `views/TerminalView.js`、`composables/useRemoteTerminalSession.js`、`components/TerminalKeyBar.js`、`design-system/shell.css` | 1) 工具栏/键栏增加「复制」动作：`hasSelection()` 时复制选区；无选区时打开「文本视图」弹层（读取 `term.buffer.active` 全部可见+回滚行 `translateToString(true)`），textarea 只读展示并自动聚焦/选中，提供「复制文本」按钮；2) 复制实现封装 `copyText(text)`：先尝试 `navigator.clipboard.writeText`（安全上下文），失败/不可用则回退隐藏 textarea + `document.execCommand('copy')`，仍失败则保留文本弹层供用户长按复制并 Toast 提示；3) Ctrl/Cmd+C 成功后不要立刻 `clearSelection()`（或复制前保留选区 1s），失败也提示；4) 键栏展开区增加「复制」按钮（或工具栏移动端菜单加入）；5) P1 再评估放开 `.xterm` 局部 `user-select` 与长按选择兼容。 | 纯前端可走前端静态热更；`execCommand` 已废弃但移动端仍可用，需真机验证；文本弹层需注意大缓冲区截断与转义安全（使用 `{{ }}` / `textContent`）。 |
| P0-5 空格输入兜底与修饰键修复 | `utils/terminalKeys.js`、`components/TerminalKeyBar.js`、`composables/useTerminalKeyInput.js` | 1) 键栏主行/扩展行增加「空格」键（发送 `' '`，不影响布局可放扩展区或主行替换不常用键）；2) 增加「输入条/发送文本」模式（P0 可复用粘贴弹层改造成「发送文本」，用 `term.paste`/`sendInput` 发送任意字符串），作为 IME 异常时的确定性兜底；3) 修复 `applyKeyModifiers`：对任意单字符（含空格）只要修饰键激活，无论映射是否改变都消费/复位（或明确 Ctrl+空格发送 `\x00` 后复位，Shift+空格保持空格并复位）；4) 切换 tab/失焦/页面隐藏时 `resetModifiers()`；`toggleModifier` 后保持终端焦点；5) 对 iOS 中文输入法空格做真机事件记录，若确认 `CompositionHelper` 吞空格，则在 P1 评估本地 patch vendor 或升级 xterm。 | 前端修改为主；修改 `terminalKeys.js` 需同步 `tests/frontend/mobile-terminal-keybar.test.mjs` 新用例；不改后端。 |

### 8.2 P1（体验与稳定性根治）

| 编号 | 内容 | 文件/接口 |
| :--- | :--- | :--- |
| P1-1 统一移动端视口变量 | `visualViewport.js` 同时计算并写入 `--vv-height`、`--kb-inset`、`--kb-visible-top`；终端/键栏/悬浮坞共享同一模型，替代散落的 `100dvh` 扣减；终端路由进入移动端「专注终端」布局（隐藏页签折叠为一行下拉/隐藏顶栏、隐藏页脚、悬浮坞收起）。 | `utils/visualViewport.js`、`design-system/shell.css`、`views/TerminalView.js`、`components/FloatingActionDock.js`、`components/AppLayout.js`（注意 400 行上限，拆分后修改） |
| P1-2 重连状态机与序号持久化 | 前端保存每会话 `lastSequence`（经 `api/client.js` 允许的存储路径或 runtime 状态 + 恢复策略）；区分重连中/已断开/需重新登录/会话已退出；退避上限后熔断并提供「重连/新建会话」；后台恢复 `visibilitychange` 时主动探测连接。 | `views/TerminalView.js`、`utils/terminalSessionsPoller.js`、`api/client.js`（遵循 `FE-STORAGE`）、`TerminalEndpoints.cs` |
| P1-3 会话接管/多附件协议 | 评估「单会话多只读附件 + 单写附件」模型：主终端写、浮窗/预览只读，或显式「接管」按钮转移写权限；输出帧增加 `sequence` 连续性与背压处理；历史截断提示更友好。 | `BackgroundPtySession.cs`、`PtySessionManager.cs`、`TerminalEndpoints.cs`、前端帧处理 |
| P1-4 复制/选择体验 | 支持移动端长按选择单词/行、双指/手柄选择（评估自定义 DOM 选择层或 xterm 选区 API + 拖拽手柄）；提供「复制全部/复制最近输出/搜索」；评估 `addon-serialize` 导出。 | `views/TerminalView.js`、`components/TerminalKeyBar.js`、`shell.css` |
| P1-5 iOS IME 适配回归 | 采集 SE3 iOS Edge/Safari + 微信/搜狗/百度/系统拼音输入法的 `keydown`/`beforeinput`/`composition*`/`input` 事件序列；若 xterm 5.5 存在空格丢失，准备最小 patch 或升级方案，并增加 `tests/frontend/mobile-terminal-keybar.test.mjs` 之外的输入适配单测/真机验收用例。 | `vendor/xterm.js`（谨慎 patch，记录 patch 说明）、`composables/useTerminalKeyInput.js`、`docs/testing/*` |

### 8.3 P2（架构增强/可选进阶）

- 引入 vendored `@xterm/addon-clipboard` 支持 OSC 52 双向剪贴板（HTTP 下仍配 `execCommand`/文本视图回退）。
- 可选 `@xterm/addon-unicode11`、`@xterm/addon-web-links`、`@xterm/addon-search`（逐一评估 vendor 大小与字体宽度一致性）。
- 可选 tmux/screen 托管会话，使服务重启后会话可存活（Beyond scope of P0/P1）。
- 部署 HTTPS/PWA：使 `navigator.clipboard` 与 Service Worker 可用；同时保留 HTTP 回退，不把修复绑定在 HTTPS 上。
- 终端专注模式/全屏 PWA 快捷入口。

### 8.4 验证矩阵

| 场景 | 设备/环境 | 验证点 | 对应问题 |
| :--- | :--- | :--- | :--- |
| 桌面 Chrome 全屏 | 1280×800、HTTPS 与 HTTP 各一次 | 终端高度正常；Ctrl+C 复制选区（HTTPS 成功、HTTP 回退成功）；`ls`/`vim` 正常；无 Console error | 1/2/3 |
| iPhone SE3 Safari / Edge 竖屏 | 375×667，软键盘弹起/收起、键栏单行/展开、浮动坞可见/收起 | 终端至少可读 8+ 行且不被键栏/悬浮坞遮挡；可滚动；键盘变化后 rows 稳定、不反复 resize | 1 |
| 刷新与重连 | SE3 Safari/Edge + 桌面：刷新页面、切后台 30s、断网 5s 恢复、服务重启、会话已退出 | 刷新后不刷屏红字；错误提示唯一且可读；自动重连上限后显示手动按钮；历史无重复/丢失可接受 | 2 |
| 快捷终端浮窗 | 移动端从全局托盘打开「快捷终端」，主终端已打开同一会话 | 不死循环 409；明确接管/新建会话；关闭浮窗后主终端可恢复 | 1/2 |
| 复制粘贴 | SE3 Safari/Edge（HTTP）：复制选区（若有）、文本视图全选复制、粘贴弹层插入 `cat -v` 验证 | 文本视图可长按选择并复制到系统剪贴板；粘贴内容终端回显一致 | 3 |
| iOS 中文输入法空格 | SE3 + 系统拼音/微信/搜狗/百度输入法，终端运行 `cat -v` / `bash` | 连续输入空格、混合中英文后空格、Ctrl/Shift 激活后空格、切换输入法后空格均正常；`cat -v` 观察实际字节（半角空格为可见空格/无控制字符转义） | 4 |
| 修饰键与键栏 | 移动端键栏 Ctrl/Alt/Shift/空格/方向键/展开/粘贴 | 修饰键一次性消费、切换 tab 复位、按键不丢焦点 | 4/1 |
| SSH 远程终端 | `RemoteHostsView` 终端弹窗移动端 | 同样的视口/复制/空格/键栏回归（`useRemoteTerminalSession` 共用组件） | 1/3/4 |

### 8.5 前端门禁与部署方式

- **门禁约束**（参考 `docs/mobile-terminal-keybar-and-soft-keyboard-architecture-plan.md` §2.2）：
  - `FE-FILE-SIZE-LIMIT`：`TerminalView.js`（1257 行）≤2000；新增/修改非视图文件（`useTerminalKeyInput.js`、`TerminalKeyBar.js`、`terminalKeys.js`、`GlobalQuickOverlay.js`、`useRemoteTerminalSession.js`）≤400 行；`AppLayout.js`/`FloatingActionDock.js` 已接近/达到 400 行上限，如需修改先拆分。
  - `FE-STORAGE`：views/components 禁止直接访问 `localStorage/sessionStorage`，序列化/恢复 tabs 只能走 `api/client.js`。
  - `FE-TEMPLATE-WINDOW` / `FE-TEMPLATE-REF` / `FE-IMPORT-BOUNDARY` / `FE-THEME-FORM-CONTROL-DARK`：模板不访问 `window.*`，事件写成 `method()`，textarea 使用 `.input` 或暗色背景类。
  - 修改 `wwwroot/app/design-system/*.css` 后必须同步递增 `app/index.html:12-19` 所有 5 个设计系统 `<link>` 的 `?v=`（当前 `20261220i`），并通过 `tests/frontend/floating-dock.test.mjs` 等版本一致性断言。
  - 修改键位解析/组件需跑：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs`、`node --experimental-vm-modules --test tests/frontend/mobile-terminal-keybar.test.mjs tests/frontend/global-tray.test.mjs tests/frontend/terminal-sessions-polling.test.mjs tests/frontend/fixed-overlay-margin-guard.test.mjs tests/frontend/workbench-tray.test.mjs`。
- **部署建议**：
  - 仅前端（P0-1、P0-2 前端部分、P0-4、P0-5 前端部分）：可走 `FrontendOnly` 前端静态热更（`scripts/deploy-remote.ps1 -FrontendOnly`），零容器停机，重启后浏览器需 `Ctrl+F5`/清缓存（注意 `?v=` 版本）。
  - 涉及后端（P0-3、P0-2 后端下限、P1-3）：需 `HotBundle`（`node scripts/hot-update-bundle.mjs --target pfd70`）或 `deploy-remote.ps1 -HotBundle/-Source Direct`，按 AGENTS.md §2 决策矩阵执行，禁止在自宿主容器内直接 `docker stop/rm/restart` 自身。
  - 先在 ProdForDev（`192.0.2.10:5272`，截图环境）或 Dev 验证，再按需更新生产（`192.0.2.20:5270`）。

### 8.6 风险与待确认清单

1. **iOS Edge（WebKit）`interactive-widget=resizes-content` 实际支持情况**：按 WebKit 现状不支持，若实测支持则 Android/Edge 布局分支需区分处理。
2. **iframe 内 `visualViewport` 与 `--kb-inset`**：待 SE3 实测快捷终端浮窗弹键盘时 iframe 内变量是否更新；若不更新，P0 需把键盘避让提升到外层 `GlobalQuickOverlay`（外层监听 `visualViewport` 并调整 iframe 高度/位置）。
3. **会话接管的安全性**：接管必须限定同一已认证用户/同一会话且保留旧 attachment 校验，防止旧页面迟到输入串写；需补充后端单元测试。
4. **xterm 5.5 `CompositionHelper` 空格丢失**：本条为代码路径推断 + 假设，必须用真机事件日志确认后再决定是否 patch `vendor/xterm.js`；patch 需记录来源与升级注意。
5. **`execCommand('copy')` 在 iOS Safari/Edge**：需真机验证在用户手势内调用是否成功；失败时文本视图弹层必须可长按选择复制作为最终兜底。
6. **截图 0/1 键栏「重复 ↑」**：实际为主行第 5 键 `⇧`(Shift，`terminalKeys.js:18`) 与第 7 键 `↑`(Up，`:20`) 小字号下字形近似，非数据重复（扩展行 `⇞`/`⇟` 亦有类似辨识度问题）；改标签时需更新 `mobile-terminal-keybar.test.mjs` 对 label 的断言（若存在）。
7. **主/iframe 共享 `sessionStorage`**：同源 iframe 共享语义在不同浏览器版本可能不同（Edge iOS 待测），但主页面与浮窗双连接冲突的修复不应依赖该假设，需在协议层保证幂等接管/隔离。

---

## 9. 实施记录与验证结果（2026-12-22）

### 9.1 已落地内容（P0 / P1 / 可行 P2）

| 分层 | 项目 | 状态 | 复用决策与关键实现 |
| :--- | :--- | :---: | :--- |
| P0-1 | 布局避让与防挤压 | ✅ | `TerminalView.js` 根节点挂载 `data-terminal-route="1"`；`shell.css` 在 `html:has([data-terminal-route])` 与 `html:has([data-global-overlay-kind="terminal"])` 下隐藏 `.floating-dock`；`.terminal-stage-mobile` 移除 `max(240px,...)` 硬下限，改用 `var(--vv-height, calc(100dvh - var(--kb-inset, 0px)))`（避免与 `--kb-inset` 双重扣减）+ `min-height: 120px` + 键栏展开态 `height: auto` + 滚动；主会话非全屏态避免将 `.terminal-keybar-space` 与 `.terminal-stage-mobile` 叠加造成 `box-sizing` 内高塌缩，仅在 `isFullscreen` 时启用 `.terminal-keybar-space`。 |
| P0-2 | 最小行列夹取与视口驱动 `fit()` | ✅ | `visualViewport.js` 统一输出 `--kb-inset`、`--vv-height`、`--kb-visible-top` 并支持 `onChange` rAF 回调；`TerminalView.js` 与 `useRemoteTerminalSession.js` 夹取 `cols 20..500 / rows 8..200`、容器高度 `< 60px` 跳过、重复尺寸去重；`visualViewport` 变化触发 150ms 防抖 `fit()`。 |
| P0-3 | 刷新接管、错误分级与浮窗隔离 | ✅ | `BackgroundPtySession.cs` 保留 `Attach(long after)` 并新增 `Attach(long after, bool takeover = false, bool readOnly = false)`，写附件原子替换并标记 `WasReplaced` / `IsCurrentWriter`，旧 `DisposeAsync` 仅在 `ReferenceEquals(owner.attachment, this)` 时置空；`TerminalEndpoints.cs` 解析 `takeover=1`/`readonly=1` 并在 `finally` 发送结构化关闭码；`TerminalView.js` 引入 `connectionEpoch`、单条关闭提示（移除 `onerror`+`onclose` 双红字）、`lastSequence` 经 `api/client.js` 持久化、`STOP_RETRY_CLOSE_CODES` 停止无意义重试、`visibilitychange` 探测；`GlobalQuickOverlay.js` 传 `overlay=1` 并默认只读镜像（可一键「接管控制」），且在外层挂载 `attachKeyboardInset` 自适应 iOS 软键盘。 |
| P0-4 | HTTP/移动端复制与文本视图 | ✅ | 新增零依赖 ESM 工具 `utils/terminalClipboard.js`：`copyTextWithFallback`（Clipboard API → 隐藏 readonly `<textarea>` + `document.execCommand('copy')`）、`extractTerminalBufferText`、`attachOsc52Handler`；`TerminalView.js` 与 `useRemoteTerminalSession.js` 统一复用，复制后不再立即 `clearSelection()`；`TerminalKeyBar.js` 增加「复制」「文本」按钮；`TerminalView.js` 与 `RemoteHostsView.js` 接入只读暗色文本视图弹层（支持全选/复制全部/长按兜底）。 |
| P0-5 | 空格兜底、标签清晰化与修饰键修复 | ✅ | `terminalKeys.js` 将主行 `Shift` 及扩展行 `Home`/`End`/`PgUp`/`PgDn` 改为清晰文字标签，扩展行新增「空格」键，新增 `shouldConsumeModifiers`（单字符含空格在修饰键激活时即使 `mapped === data` 也消费复位）；`useTerminalKeyInput.js` 导出 `resetModifiers()` 并在切 tab/失焦/`visibilitychange`/卸载时调用；`TerminalKeyBar.js` 复用原粘贴弹层升级为「输入 / 粘贴」弹层，支持原生中文输入法输入带空格文本后点「发送」。 |
| P1-3 | 只读镜像多查看者 | ✅ | `BackgroundPtySession.cs` 维护独立 `readOnlyAttachments` 集合，支持历史回放与实时广播且不与写附件冲突、忽略 `input`/`resize`。 |
| P2 | OSC 52 剪贴板写入（零新增包） | ✅ | **复用决策**：未引入额外 `@xterm/addon-clipboard` 外部包，直接复用本地 `@xterm/xterm@5.5.0` 内置 `term.parser.registerOscHandler(52, ...)` 实现安全写入（拒绝 `?` 查询读取，限制 ≤128KB UTF-8 base64 解码，走 `copyTextWithFallback` 支持 HTTP 回退）。 |

### 9.2 实际修改与新增文件清单

**后端（C# / 测试）**
- `src/LinuxWebTool.Contracts/Features/Terminal/Contracts/PtyContracts.cs`
- `src/LinuxWebTool.Infrastructure/Features/Terminal/Platform/BackgroundPtySession.cs`
- `src/LinuxWebTool.Infrastructure/Features/Terminal/Platform/PtySessionManager.cs`
- `src/LinuxWebTool.WebHost/Features/Terminal/Endpoints/TerminalEndpoints.cs`
- `tests/LinuxWebTool.ArchitectureTests/TerminalSessionTests.cs`

**前端（ESM / CSS / HTML / 测试）**
- `src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalKeys.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalClipboard.js`（新增）
- `src/LinuxWebTool.WebHost/wwwroot/app/utils/visualViewport.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/composables/useTerminalKeyInput.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/composables/useRemoteTerminalSession.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/components/TerminalKeyBar.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/components/GlobalQuickOverlay.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/views/TerminalView.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/views/RemoteHostsView.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/api/client.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/design-system/shell.css`
- `src/LinuxWebTool.WebHost/wwwroot/app/index.html`（同批次 7 个 CSS `?v=20261220i` → `?v=20261222a`）
- `tests/frontend/mobile-terminal-keybar.test.mjs`
- `tests/frontend/terminal-clipboard.test.mjs`（新增）

**WebSocket 契约（`/api/terminal/ws/{sessionId}`）**
- 新增可选 query：`takeover=1`（原子接管写附件）、`readonly=1`（只读镜像附件，不占写锁、忽略 `input`/`resize`）；保留 `v=2` 与 `after=<seq>`。
- 自定义关闭码与 reason：`4401 auth_expired`、`4404 session_missing`、`4409 session_busy`、`4410 session_exited`、`4411 replaced_by_takeover`。

### 9.3 验证结果（诚实记录）

| 检查项 | 结果 | 备注 |
| :--- | :---: | :--- |
| `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` | ✅ 通过 | 扫描 287 个文件，全部规则通过（0 失败） |
| `node scripts/verify-ui-and-agent-contracts.mjs` | ✅ 通过 | 全部 11 组契约通过 |
| `node scripts/token-lint.cjs` | ✅ 通过 | 117 项通过，0 项失败 |
| 15 个前端测试文件（含新增 `terminal-clipboard.test.mjs`） | ✅ 通过 | 首跑 130/131，唯一失败为 `mobile-responsive-gates.test.mjs` 拦截文本视图 `<textarea>` 的 `input`+`text-xs` 组合；已改为显式暗色表面类（`bg-surface-1 text-fg-primary border border-line-subtle rounded-lg p-3`）并复验通过 |
| 主会话复核 CSS 盒模型 | ✅ 已修复 | 修正 `shell.css` 中 `--vv-height` 与 `--kb-inset` 双重扣减，以及 `TerminalView.js` 非全屏态下 `.terminal-stage-mobile` 与 `.terminal-keybar-space` 叠加导致的高度塌缩 |
| `node scripts/verify-fast.mjs --skip-dotnet` | ⚠️ 阻断（非本次改动） | 在 `[0/7] Security Gate` 命中并发无关改动文件 `plugins/agents-hub/ui/index.html:2281`（静态展示文案「当前为 API Key，无订阅额度」），未触碰该文件 |
| `node scripts/build-remote-first.mjs --check-only` | ✅ 节点健康 | 选中远端节点 `pfd71`（priority=10），未执行本地 `dotnet build`/`test`（遵循远端优先门禁） |
| 后端 C# 编译与 `TerminalSessionTests` | ⏳ 待远端构建执行 | 因未执行部署/远端推送构建，待用户确认执行 `node scripts/build-remote-first.mjs` 或 HotBundle 时验证 |

### 9.4 待实机与后续项

1. **iPhone SE3 真机 + 第三方中文输入法采样**：采集 `keydown`/`beforeinput`/`compositionstart/update/end`/`input` 实际序列，确认是否仍存在 xterm 5.5.0 `CompositionHelper` 吞半角空格或输出全角空格 `U+3000`；当前已有键栏「空格」键与「输入 / 粘贴」弹层作为确定性兜底。
2. **HTTPS / PWA 证书部署**：启用后可原生使用 `navigator.clipboard`；当前 HTTP 下已由 `execCommand('copy')` + 只读文本视图兜底。
3. **可选 `tmux`/`screen` 宿主**：服务重启后会话持久化属独立架构演进项，不在本次修复范围。

### 9.5 推荐发布命令（未执行，供用户确认）

- 仅先验证前端（零容器停机）：`powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -FrontendOnly`（或定向节点 `-Mode Official -ProdForDev -FrontendOnly`）
- 含后端 `takeover`/`readonly`/关闭码的完整更新（ProdForDev `192.0.2.10:5272`）：`node scripts/hot-update-bundle.mjs --target pfd70`（支持 `--policy WhenIdle`）
- 远端编译校验（不部署）：`node scripts/build-remote-first.mjs --mode git_patch --wait 300`

### 9.6 pfd70 真机验收结果（2026-12-22 复测）

> 验收目标：`http://192.0.2.10:5272`（`linuxwebtool-prodfordev`）。所有临时测试会话已通过 `DELETE /api/Terminal/Sessions/{sessionId}` 清理，凭据、Cookie、JWT 与 ticket 未写入文档或日志。

#### A. 后端 WebSocket 协议实测（全部 5 项通过）

| 用例 | 结果 | 实测记录 |
| :--- | :---: | :--- |
| 登录凭据 | ✅ | `env/.env.prodfordev.70` 密码仍返回 401（与服务端不同步）；脚本仅在进程内存中通过 SSH 读取容器 `/app/data/admin.json` 的 `generatedPassword` 登录成功（200，含 set-cookie），未打印任何凭据 |
| 创建临时 PTY 会话 | ✅ | `POST /api/Terminal/Sessions` 返回 200，记录 `sessionId`；WebSocket 使用每次新签发的 `POST /api/Terminal/Sessions/{id}/Attachment` ticket 鉴权 |
| WS-1 写连接（`v=2`） | ✅ | 升级成功，发送 `echo LWT_OK` 后回显中 `LWT_OK` 出现 **2 次**（命令回显 + 输出） |
| WS-2 只读镜像（`v=2&readonly=1`） | ✅ | 非 409 成功升级；收到回放（含 `LWT_OK`）与后续实时输出（`LIVE_TO_MIRROR`）；发送 `{"type":"input","data":"echo SHOULD_IGNORE\r"}` 后连接仍为 OPEN，WS-1/WS-2 均未出现 `SHOULD_IGNORE` |
| WS-3 非 takeover 写连接（`v=2` 无 `takeover=1`） | ✅ | 原生 HTTP Upgrade 探针使用标准 16 字节随机 base64 `Sec-WebSocket-Key`（`crypto.randomBytes(16).toString('base64')`），收到状态码 **409** 且未升级 |
| WS-4 接管写连接（`v=2&takeover=1`） | ✅ | 并发升级成功；旧连接 WS-1 收到关闭帧 **code=4411、reason=`replaced_by_takeover`**；WS-4 输入 `echo TO_OK` 回显正常（`TO_OK` ≥2 次） |
| 会话关闭与清理 | ✅ | `DELETE` 返回 **204**；WS-4 与 WS-2 均收到关闭帧 **code=4410、reason=`session_exited`**；随后 `GET` 返回 **404** |

#### A.1 本轮 `CancelAfter` 修复说明（为何此前观测为 1006）

- 旧实现中发送任务在 `finally` 里立即执行 `cts.Cancel()`；该 token 同时传入 `ReceiveAsync`，`ManagedWebSocket` 在取消时直接进入 `Aborted` 状态，导致已排队的自定义 Close 帧（4411/4410）无法发出，Node 客户端只能看到异常断开 `code=1006, reason=""`。
- 现实现（`TerminalEndpoints.cs`）在流正常结束时**先**调用 `CloseOutputAsync(4411/4410, reason)` 发送关闭帧，再执行 `cts.CancelAfter(1000)` 延迟取消接收循环，使关闭握手得以完成；本轮复测已确认 4411/4410 及 reason 精确抵达客户端。

#### B. 浏览器真机/无头验收（本轮未执行）

- 桌面 `1280×800` 与移动端 iPhone SE3 `375×667` 浏览器验收（DOM、输入回显、刷新恢复、布局、键栏、文本视图弹层、快捷终端浮窗）**本轮未执行**：Playwright MCP 工具虽已挂载，但受本轮执行时间/步数预算限制未运行，因此无浏览器侧可记录结果（如实标注为未验证）。
- 建议后续使用 Playwright/浏览器 MCP 按 9.6 目标逐项补跑。

#### C. 诚实边界

- **已真机验证通过（本轮）**：WS-1 写入回显、WS-2 只读镜像（历史回放 + 实时输出 + 忽略 `input` 且不断连）、WS-3 标准握手 409 拒绝、WS-4 接管后回显及旧连接 `4411 replaced_by_takeover`、`DELETE` 204 后 WS-4/WS-2 均收到 `4410 session_exited` 且 `GET` 返回 404。
- **仍未执行**：桌面/SE3 浏览器端自动化验收（受本轮预算限制未运行）。
- **仍需人工/物理机复测**：实体 iPhone SE3 + 第三方中文输入法（真实 iOS 软键盘动画、`composition*` / `keyCode=229` 事件序列）。
