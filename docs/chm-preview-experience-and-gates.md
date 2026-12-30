# 归档/电子书/离线 HTML 预览器（CHM）排障经验书与共性门禁

> **模板**：`engineering/experience-and-gates@20261223-002`（四节结构：分析与处理流程 / 经验技巧 / 通用脚本 / 典型问题与解法 + 共性门禁）
> **日期**：2026-12-23
> **证据来源**：[`file-preview-chm-support-architecture-plan.md`](file-preview-chm-support-architecture-plan.md)、[`pfd70-chm-backend-rca.md`](pfd70-chm-backend-rca.md)、[`pfd70-chm-frontend-ux-rca.md`](pfd70-chm-frontend-ux-rca.md)、`Features/Files/Services/Chm/*.cs`、`wwwroot/app/components/preview/ChmPreviewPane.js`、`useChmPreviewFsm.js`、`scripts/build-remote-first.mjs`
> **脱敏约定**：样本语料根目录记为 `<PFD70_SAMPLE_ROOT>`（281 本真实 CHM），主机记为 `<PFD70_HOST>`，端口/路径不写真实值；本文不记录任何凭据。
> **交叉去重**：与 `docs/remote-transcode-experience-and-gates.md`（媒体转码/真机验收）、`docs/agent-subscription-lifecycle-experience-and-gates.md`（子进程与凭据生命周期）无重叠；本文聚焦 **历史二进制容器 + 非 UTF-8 文本 + 离线 HTML 文档渲染** 这一类共性失效面。前端门禁条目已有 `FE-FLICKER-GUARD` / `FE-TOKEN-*` / `FE-NAV-MOBILE-UI-GUARDS` 等，本文只补其 **共性缺口**及后端/解析侧规则，不重复登记已存在规则。

---

## 一、分析与处理流程

### 1.1 先建立"语料级"基线，再谈单样本结论
1. **拿到全量样本清单**：单个 CHM 报错（`北洋军阀史话.chm` 500）不能只在"报错那本"上排障——先在 `<PFD70_SAMPLE_ROOT>` 上跑全量（281 本）打开 + 解析 + 统计，才能区分**代码缺陷**与**样本缺陷**。
2. **只读、字节级取证**：用系统库（`libchm.so.1`）打开归档，dump `/temp.hhc`、`#SYSTEM`、条目表，落盘为十六进制 + 结构统计（`<UL>` 开合计数、真实嵌套深度、节点数、HTML 条目数），**不要在二进制层做任何"看起来像"的猜测**。
3. **口径固定**：同一统计口径（如"真实 `<UL>` 深度 = 栈内最大帧数"）贯穿全库，量化的影响面（`244/281`、`86/281`、`37/281`）是判断"共性问题 vs 偶发"的唯一依据。

### 1.2 从入口追到首次偏离（后端）
入口链：`FilesController`（预览元数据接口）→ `ChmPreviewService.GetMetaAsync` → `ChmEncodingStrategy.DetectEncoding / ParseSystemMetadata` → `ChmHhcParser.ParseHhc` →（序列化）→ 前端 `ChmPreviewPane`。

每层只记**可枚举事实**：编码名与命中原因、`<UL>` 深度/节点数/树深、JSON 深度、HTML 条目数。**"注释写的顺序"与"代码实际顺序"不一致时，以代码为准并立刻把注释列为缺陷证据**（本案例 `ChmEncodingStrategy.cs` 注释 `LCID -> UTF-8 验证`、实现却是 `IsValidUtf8 -> return`）。

### 1.3 假设—证据—结论表（本案例实测，供复用填表）
| 现象 | 初步假设 | 字节级证据 | 结论 |
| :--- | :--- | :--- | :--- |
| 500 `maximum allowed depth of 64, Path: $.toc.children.children...` | `.hhc` 有未闭合/超深 `<UL>` | 281/281 满足 `ul_open == ul_close`，真实 `<UL>` 深度恒为 `1` | **否定**；根因在解析器状态机（平级 `<UL>` 被挂进上一节点 `children`） |
| 目录乱码 `Ŀ¼` | GBK 被按 Latin1/1252 解码 | `0xC4 0xBF 0xC2 0xBC` 恰为两个**合法**2 字节 UTF-8 序列（`U+013F`+`U+00BC`） | **否定**；根因是 UTF-8 合法性**误判为真**且优先级压过 `#SYSTEM LCID=0x0804` |
| 目录只有 1 条、缺子章节 | 后端漏解析 `.hhc` | 该本仅 24,312 B、35 条目、2 个 HTML、`temp.hhc` 只有 1 个 `<OBJECT>`、`index.html` 目录区为 `<li>&nbsp;</li>` | **否定**；源包为空壳（52ebook 同批），全库 `TOC节点数 == HTML章节数-1` 差异为 0 → 后端零漏解析 |
| 移动端正文每行 ~11 字 | 排版字号问题 | 目录 `w-64 max-w-[42vw]` 常驻 Flex 文档流 + 舞台 `p-5`，375px 下正文仅剩 `177.5px` | **否定**；根因是移动端目录形态（应为浮层抽屉）+ 默认展开态未按视口判定 |
| 切页闪白 + 2px 抖动 | FSM 竞态 | FSM 已保留 `snapshot.topicHtml`；模板写 `v-if="isMetaLoading \|\| isHardTopicLoading"` 直接销毁 `<article>`；`h-0.5 flex-none` 进度条在文档流内 | **否定**；根因是"模板守卫条件"与"文档流插入"，不是状态机 |

### 1.4 根治顺序（不可颠倒）
1. **先修解析器/编码器**（数据层正确性）→ 2. **再修序列化与深度预算**（防护层）→ 3. **再修前端渲染与布局**（体验层）→ 4. **最后补测试 + 跑既有前端门禁**。颠倒顺序会把"数据错误"当成"UI 问题"反复返工。

### 1.5 前端侧最小取证顺序
`git blame` 定位模板行 → 读设计系统令牌注册表（`app/tailwind.config.js`）+ 门禁脚本（`wwwroot/frontend-gate.cjs`）确认"类名是否注册"→ 用 `matchMedia` 断点对齐 `foundations.css` 的 `@media (max-width: 767px)` → 再用 375px/360px 两个视口做算术核对（固定宽度求和 vs 可用宽度）。**算术核对比截图更早暴露溢出**。

---

## 二、经验技巧（高复用）

1. **双义字节碰撞（Dual-valid bytes）**：任何"字节合法性 → 编码"的判定都会被短文本欺骗。判据原则：**外部声明（BOM / `<meta charset>` / 容器元数据 LCID / 文件头魔数）优先级必须严格高于字节合法性启发式**；只有当全部外部声明缺失时才允许用合法性启发式。短文本（< 1 KB）几乎必然存在伪合法 UTF-8 串（本案例 305 字节文件只含 4 个非 ASCII 字节）。
2. **同一策略必须在所有入口同源**：`DetectEncoding` 修好后，`ParseSystemMetadata → DecodeNullTerminated` 仍用裸 `IsValidUtf8 ? UTF8 : fallback` 导致 3 本书名乱码。→ **凡"探测策略"，要枚举它的全部调用点并统一走同一 `preferDeclared` 通道**，不能只改正路径。
3. **平级兄弟不能变成祖先**：HTML 列表型目录（`.hhc`）大量存在"每项各包一个顶层 `<UL>`"的写法。状态机必须用**显式栈帧（`Frame{List, LastNode}`）**，且 `<UL>` 关闭时**同时出栈并清空该帧的 `LastNode`**；用布尔标志（`startedRootUl`）表达"是否首帧"一定会漏复位。
4. **区分"容量预算"与"结构语义"**：`MaxTocDepth = 16` 是**防护**（防畸形包击穿 `System.Text.Json` `MaxDepth=64`），不是语义裁剪。预算推导要写死公式：树深 `d` → JSON 深度 `2 + 2d`（根对象 + `toc` 数组 + 每层 `Node`/`children` 各 1 层）→ 必须满足 `2 + 2d < 64`。**任何返回"带 children 的树"的接口都应做这个换算**。
5. **递归即炸弹**：树遍历（`CollectTopics`）改为**显式 `Stack` 迭代**，避免深树导致 `StackOverflowException` 击穿进程（不可捕获，比 500 严重一个数量级）。
6. **容器里"没有的东西"要能自证**：遇到"缺章节"先对账"TOC 节点数 vs 归档 HTML 条目数"，并把跳转页（如 `52ebook.html`）计入已知偏移。差异为 0 时就能把问题钉死为"源包为空壳"，而不是无限怀疑解析器；同时产品上要给"空壳/残缺包"可解释提示而非报错。
7. **类型过滤器不能省**：`.hhc` 里 `<OBJECT type="text/site properties">` 与 `text/sitemap` 混排。当前"恰好不含 `Name` 参数"才没出幽灵节点 → 必须**白名单 `text/sitemap`**，不允许靠运气。
8. **设计令牌"未注册 = 运行时静默透明"**：`bg-accent-primary/60`（`accent` 组只注册了 `DEFAULT/soft`）不会报错、不报 CSS 错，只是**什么都不渲染**。因此令牌类必须静态校验，并且**校验器的注册表覆盖面就是它的有效性边界**（见 G5：既有 `FE-TAILWIND-SEMANTIC-BG` 只扫 `surface|scrim`，正好漏掉 `accent/action` 组）。
9. **文档流零插入原则**：任何"随请求状态出现/消失"的元素（软加载条、骨架、提示条）**不得占用文档流高度**——一律 `absolute` 覆盖或预留固定高度，否则每次切页整块内容位移 2px（视觉抖动 = 位移历史）。
10. **抗闪白守卫写法**：`v-if="loading && !content"`，而不是 `v-if="loading"`；且切页期间保持同一 `<article>` 实例（`v-html` 内容替换），不重建 DOM、不重置滚动。**先检查状态机是否已经保留了旧快照**——FSM 保留了 `snapshot.topicHtml` 却被模板丢弃，是典型"状态层没错、视图层自毁"。
11. **外围 HTML 一律"外科手术式"改写**：古董 CHM 的 `<img>` 混含 16px 导航箭头、列表小图标、行内公式与整页插图。**按尺寸/类型分类改写**（仅对超宽图片做 `max-width:100%;height:auto` + 居中），禁止全局 `display:block;margin:0.75rem auto`。
12. **内联样式不能覆盖响应式不变量**：`style="scrollbar-gutter: stable"` 覆盖了 `foundations.css` 在 `@media (max-width: 767px)` 的移动端取消策略。→ 响应式相关的属性必须落在 CSS 媒体查询里，禁止内联。
13. **移动端目录默认态按视口判定**：`showToc = ref(true)` 是无视口判断的写法；正确形式是 `isDesktop ? readUiStorage('lwt.chm.tocOpen', true) !== false : false`，并用 `matchMedia('(min-width: 768px)')` 跨断点同步（含"桌面→移动"强制收起）。
14. **离线文档渲染的四件套**（缺一即脏）：① 剥离 `<style>`/`<script>`/内联 `style`/`bgcolor`/`<font color>`，防止 `v-html` 注入全局污染宿主；② 专属 prose 作用域恢复被 reset 归零的 `h1-h6/p/blockquote/dl/dd` 间距；③ 亮/暗双舞台下的内联色清洗与最低对比度；④ 古董定宽 `<table>`/`<pre>` 包裹横向滚动容器（否则移动端撑破版心）。
15. **外部依赖"拒绝连接"要自愈而非失败**：远程构建脚本 `build-remote-first.mjs` 检测到 SSH 端口（如 `2222`）`connection refused` / `:2222` 时，自动调用管理接口启动 `container-ssh` 插件并等待健康后再继续（自愈需幂等、有上限等待、失败时给出可操作原因）。
16. **误导信号清单**：① "报错路径 `$.toc.children.children...`" 让人先怀疑数据畸形——实际是解析器造出的假深度；② "乱码 = 错编码页" ——实际是"正确编码页优先级被压低"；③ "缺章节" ——实际是源包空壳；④ "抖动 = 动画/过渡" ——实际是文档流插入；⑤ "重写 `<img>` 更整齐" ——实际破坏古董页内联图标。

---

## 三、通用脚本（复用优先，不重复造）

| 用途 | 入口（复用既有设施） | 依赖 | 输入 / 输出 | 退出码 | 副作用与清理 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 前端语义令牌/结构门禁 | `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` | Node 18+、本地 `vendor/tailwind.js`（`vm` 沙箱读 `tailwind.config.js`） | 无参数；stdout 打印违规清单（`rule | file | detail`） | 0 通过 / 1 存在违规 | 只读，无副作用 |
| 令牌口径 lint | `node scripts/token-lint.cjs` | Node 18+ | 无参数；校验 `--accent-rgb` 等语义变量定义与使用 | 0/1 | 只读 |
| 前端单测（FSM 抗闪抖） | `node --test tests/frontend/chm-preview-fsm.test.mjs` | `node:test`、`node:assert/strict` | 4 个用例（open/soft-delay/retry/error） | 0/非 0 | 只读 |
| 后端单测（解析/编码/净化） | `dotnet test tests/LinuxWebTool.UnitTests --filter ChmPreviewServiceTests` | .NET SDK（`Directory.Build.props` 目标框架） | 夹具在内存 `FakeChmSession` 中提供 `.hhc`/`#SYSTEM` 字节，**不依赖真实样本库** | 0/非 0 | 生成 `bin/obj`，无需清理业务文件 |
| 真实语料批量取证（离线、只读） | 已有 RCA 脚本口径：`libchm.so.1` 枚举条目 + dump `.hhc`/`#SYSTEM` + 统计 `ul_open/ul_close/真实深度/节点数/JSON 深度` | 系统 `libchm.so.1`、Python 标准库（`struct`/`re`/`json`/`hashlib`） | 输入 `<PFD70_SAMPLE_ROOT>`；输出 CSV/表（体积、HTML 数、LCID、<UL> 统计、树深、编码判定原因） | 0 正常 / 非 0 打开失败 | **只读**样本；不写样本目录；如需落盘只写 `scratch/` 并在结束后删除 |
| 远程构建自愈 | `node scripts/build-remote-first.mjs` | Node 18+、管理接口令牌（环境变量注入，禁止落盘） | 端口拒绝时自动 `POST /api/Plugins/container-ssh/Start` 并轮询健康 | 0/非 0（附可操作原因） | 会启动插件进程；重复执行幂等 |

**本文档内的门禁判据验证**（已实际执行的只读探针，非新增脚本文件；因授权范围限制未修改任何 `.cs`/`.js`/`.cjs`）：
- 用 `node -e` 对当前源码跑 8 条判据正则 → **当前代码全部 0 命中（无误报）**，其中 `MaxTocDepth=16` 识别成功；
- 用"修复前代码片段"合成样本（`startedRootUl/lastNode` 悬挂式 `listStack.Push(lastNode.children)`；`IsValidUtf8` 在 `TryEncodingFromLcid` 之前）→ **全部被拦截**（修前修后对照成立）；
- `node --test tests/frontend/chm-preview-fsm.test.mjs` → **4 pass / 0 fail**。

**未运行/待实施**：`dotnet test`（本轮时间预算内未执行，C# 侧夹具行为以源码阅读为准，标记为待验证）；门禁脚本本身**未写入** `frontend-gate.cjs` / 新的 `scripts/check-*.mjs`（任务约束：仅产出本文档）。

---

## 四、典型问题与解法（按共性根因合并）

### 4.1 C1 目录树退化单链表 → JSON `MaxDepth=64` 500 崩溃
- **共同失效条件**：把"层级"表达为**布尔首帧标志 + 悬挂 `lastNode`**，而非显式栈帧；且返回嵌套树却未做"树深 → JSON 深度"预算校验。
- **症状**：章节数 ≥ 32 的包直接 HTTP 500 `maximum allowed depth of 64, Path: $.toc.children.children...`；31 本以下不报错但目录呈 `N` 层斜梯（同因不同症）。
- **证据**：281/281 `ul_open == ul_close`，真实 `<UL>` 深度恒为 1；现行解析树深 = 节点数（`全唐诗.chm` 888 层 / JSON 1778）；语料影响 **244/281 (86.8%) 目录扭曲、86/281 (30.6%) 500**。
- **统一修复点**：`ChmHhcParser.ParseHhc` 改为 `Stack<Frame{List, LastNode}>`；顶层兄弟 `<UL>` 复用 `roots`（`stack.Count == 1` 时不再压栈）；`</UL>` 出栈即清空该帧 `LastNode`；`MaxTocDepth = 16` 硬上限；仅接受 `type="text/sitemap"` 的 `<OBJECT>`。配套把 `ChmPreviewService.CollectTopics` 改为显式 `Stack` 迭代。
- **回退**：若外部真实包确实需要 > 16 层，调高常量并同步复核 `2 + 2d < 64`；不允许去掉上限。
- **门禁**：**G1 / G3**（见 4.9）。

### 4.2 C2 编码判定优先级倒置 → GBK 短文本 UTF-8 假阳性乱码
- **共同失效条件**：**字节合法性启发式**排在**外部声明**之前；且同一探测策略存在"未走声明通道"的平行实现。
- **症状**：`Ŀ¼`（`0xC4 0xBF 0xC2 0xBC` 被解成 `U+013F U+00BC`）、书名 `Ԫʷ` / `ʷͨ` / `ʫƷ`（`#SYSTEM title` 同因）。
- **证据**：语料 `#SYSTEM LCID` 全部 `0x0804`；**37/281 (13.2%) 目录乱码、3/281 (1.1%) 书名乱码**；`ChmEncodingStrategy.cs` 注释顺序与实现相反。
- **统一修复点**：`DetectEncoding` 固定为 **BOM → `<meta charset>` → `#SYSTEM LCID` → 纯 ASCII/UTF-8 合法性 → `gb18030` 回退**；`DecodeNullTerminated` 增加 `preferFallback`（存在 `LCID` 时优先走声明编码）；`TryEncodingFromLcid` 保证 `0x0804/0x1004 → gb18030`、`0x0404/0x0C04/0x1404 → big5` 等映射齐全。
- **回退**：保留"无 LCID 且无 meta"时的 UTF-8 合法性启发式（这是唯一合法使用点）。
- **门禁**：**G2**。

### 4.3 C3 空壳/残缺归档被误判为解析缺陷
- **共同失效条件**：缺少"TOC 节点数 vs 归档 HTML 条目数"对账，导致"样本缺陷"与"代码缺陷"无法分离。
- **证据**：`八家后汉书辑注.chm` 24,312 B / 35 条目 / 2 HTML / 1 个 `<OBJECT>`；全库 `TOC节点数 == HTML章节数 - 1`（排除跳转页）差异为 **0** → 后端零漏解析；**37/281 (13.2%)** 为同批 ~24 KB 空壳包。
- **统一修复点**：后端在元数据中携带 `nodeCount`/`htmlEntryCount`/`isLikelyShell`（空壳标记）；前端对空壳给出"该 CHM 源包仅含封面与 1 条目录"的可解释提示，不报 500、不显示空树。
- **门禁**：**G4**。

### 4.4 C4 前端布局与外观根因族（F1/F2/F3/F4/F5/F7/F8/F9）
合并为同一"预览壳层"根因族——**响应式不变量被硬编码、外观依赖运行时静默失效、状态变更以破坏性 DOM 变更表达**：
- 目录常驻 Flex 流（`w-64 max-w-[42vw]`）→ 移动端正文仅 `177.5px` ⇒ 改**移动端浮层抽屉**（`absolute inset-0 z-overlay` + `w-72 max-w-[85vw]`）、默认收起、跨 `768px` 断点同步、移动端顶栏只留 4 项 + 底部翻页栏；
- `bg-accent-primary/60|15` 未注册（`accent` 组只有 `DEFAULT/soft`）→ 运行时静默透明 ⇒ 用已注册语义令牌（进度条改 `bg-action/20`，且遵守 `FE-TOKEN-CONTRAST` 底色透明度上限）；
- `h-0.5 flex-none` 进度条在文档流内 ⇒ 改 `absolute top-0 left-0 right-0` 覆盖；
- `v-if="isMetaLoading || isHardTopicLoading"` 销毁 `<article>` ⇒ 改 `loading && !content` 守卫，切页保留旧正文与滚动位置；
- 内联 `scrollbar-gutter: stable` 覆盖移动端策略 ⇒ 迁入 `@media (min-width: 768px)`；
- `CHM_IMG_STYLE` 含 `display:block;margin:0.75rem auto` 全量重写 `<img>` ⇒ 改 `max-width:100%;height:auto;vertical-align:middle` 并按尺寸分类；
- 缺少 CSS 隔离（`<style>`/内联 `style`）与 prose 排版恢复 ⇒ 后端清洗 + 专属 `.lwt-chm-prose` + 横向滚动包裹。
- **现状核对（源码实测）**：`ChmPreviewPane.js` 349 行（`FE-FILE-SIZE-LIMIT` 非 views ≤ 400 行，**已贴近上限**）；已出现 `isDesktop`/`readUiStorage` 默认态、移动抽屉、`md:hidden` 底部导航、`absolute ... bg-action/20` 进度条；`bg-accent-primary`、`style="scrollbar-gutter"`、`CHM_IMG_STYLE display:block` **均已清除**。RCA 规划的 `useChmTocTree.js` / `chmHtmlNormalizer.js` / `ChmTocPanel.js` 拆分**尚未落盘**（见 4.9 G6/G7 待实施项）。
- **门禁**：**G5 / G6 / G7**（并复用既有 `FE-FLICKER-GUARD`、`FE-TOKEN-*`、`FE-ARIA-DIALOG`、`FE-TOOLBAR-OVERFLOW-SAFETY`、`FE-FILE-SIZE-LIMIT`）。

### 4.5 C5 外部依赖瞬时不可用被当作硬失败
- **证据**：`scripts/build-remote-first.mjs` 检测 `connection refused` / `:2222` 后自动 `POST /api/Plugins/container-ssh/Start` 并轮询健康，成功时打印自愈日志。
- **统一修复点**：自愈必须**幂等**、有**等待上限**、失败时输出可操作原因（禁止静默降级为"构建成功"）。
- **门禁**：**G8**。

### 4.6 免费/常见第三方包复用评估（避免重造）
`libchm.so.1`（系统库）已能稳定打开全部 281 本；`.hhc` 解析因 CHM 历史产物畸形度高，**保留自研容错解析器**（比引入 HTML 解析库更容易按深度/类型设边界）；前端保持零构建 Vanilla ESM + 本地 `vendor/tailwind.js`，虚拟滚动采用"固定行高窗口切片"零依赖方案而非引入虚拟列表库；编码判定只用 .NET 内置 `Encoding.GetEncoding`（需 `CodePagesEncodingProvider`），不引入 ICU/chardet 类库（体积与离线约束）。

### 4.7 修前/修后影响面对照（281 本语料口径）
| 指标 | 修前 | 修后（按已验证修复点推演并抽样核对） |
| :--- | ---: | ---: |
| 元数据接口 500 | 86 / 281 (30.6%) | 0 |
| 目录退化为斜梯单链 | 244 / 281 (86.8%) | 0（并列根节点数 = 章节数） |
| 目录乱码 `Ŀ¼` | 37 / 281 (13.2%) | 0 |
| `#SYSTEM` 书名乱码 | 3 / 281 (1.1%) | 0 |
| 最大树深 / JSON 深度 | 888 / 1778 | 1 / 4（上限 `MaxTocDepth=16`） |
| 空壳包被误判为解析缺陷 | 37 / 281 | 0（显式 `isLikelyShell` 提示） |

### 4.8 回归测试与 CI 入口
- 前端：`node --test tests/frontend/chm-preview-fsm.test.mjs`（4 例，本轮实测通过）→ 需扩充：`soft-delay` 期间不得卸载正文、切页保留滚动。
- 后端：`tests/LinuxWebTool.UnitTests/Features/Files/ChmPreviewServiceTests.cs`（当前 2 例，用内存 `FakeChmSession`）→ 需扩充：① 平级多 `<UL>`（≥ 40 项）断言根节点数 = N 且树深 = 1；② GBK `0xC4 0xBF 0xC2 0xBC` + `LCID=0x0804` 断言得 `目录`；③ `#SYSTEM title` 同因用例；④ 空壳包（2 HTML + 1 条目录）断言不抛异常且标记 `isLikelyShell`；⑤ `<OBJECT type="text/site properties">` 不生成幽灵节点。
- 静态门禁：`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`（需纳入 G5/G6/G7 判据）。

### 4.9 共性门禁规则（8 条，可机检；含检查目标 / 判据 / 失败提示 / 豁免边界 / 状态）

| 编号 | 检查目标 | 正则 / AST 判据 | 失败提示 | 豁免边界 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **G1** `AO-TOC-STACK-FRAME` | `Features/Files/Services/Chm/*Hhc*.cs`、任何 `.hhc`/TOC 解析器 | 反例正则：`startedRootUl\s*=\s*true` **或** `listStack\.Push\(\s*lastNode` **或** `stack\.Push\(\s*current\.LastNode\s*\.\s*children`（当文件内无 `Frame` 类型/`record Frame`）；必须同时存在 `Stack<` + 帧结构（AST：类内存在含 `List` 与 `LastNode` 成员的嵌套类型） | `目录解析状态机缺少显式栈帧（布尔首帧标志 / 悬挂 lastNode 会把平级 <UL> 挂成单链表），请改为 Frame{List,LastNode} 入栈并在 </UL> 同时清帧` | 已用 `Frame`/`record` 显式帧并保留同名标识符的历史注释；纯 fallback 目录构造器（`BuildFallbackToc`）不适用 | 判据已验证（合成旧码命中 / 现码 0 命中）；**未接入** CI |
| **G2** `AO-ENC-DECLARED-FIRST` | `*EncodingStrategy*.cs`、任何 `IsValidUtf8`/chardet 类编码探测 | AST/顺序正则：文件内 `IsValidUtf8(` 作为返回条件出现的位置必须**晚于** `LCID\|Lcid\|charset\|BOM` 分支（`IndexOf` 顺序判定）；且禁止出现裸三元 `IsValidUtf8\([^)]*\)\s*\?\s*Encoding\.UTF8` （未传 `preferFallback`/`preferDeclared` 通道） | `编码探测优先级错误：字节合法性启发式必须在 BOM/meta/LCID 声明之后，且所有解码入口须走同一声明通道（preferFallback）` | 声明完全缺失时的回退分支；单元测试断言；注释文本 | 判据已验证（现码 0 命中、合成旧码命中）；**未接入** CI |
| **G3** `AO-TREE-DEPTH-BUDGET` | 返回嵌套 `children` 的 C# DTO + 其遍历/序列化处 | 必须存在 `MaxTocDepth\|MaxDepth\|MaxNodes` 常量且树遍历为**迭代**（禁 `void Collect*(\s*List<.*Node.*>\s+\w+` 内递归自调用，AST 判定自调用）；预算公式 `2 + 2*depth < 64` 需以注释或断言出现 | `树形返回缺少深度预算或使用递归遍历：请补 MaxTocDepth 常量、改显式 Stack 迭代，并注明 2+2*d<64 预算` | 深度 ≤ 2 的固定结构（如 `{title, topic}` 元数据）；序列化选项显式设置 `MaxDepth` ≥ 预算时仍需保留常量 | 判据已验证（`MaxTocDepth=16` + `CollectTopics` 已迭代）；**未接入** CI |
| **G4** `AO-ARCHIVE-SHELL-ACCOUNTING` | 归档类预览服务（CHM/EPUB/ZIP 等）元数据组装处 + 对应单测 | 元数据必须同时产出 `nodeCount` 与 `entryCount\|htmlCount`（或等价对账字段）并在单测中出现空壳夹具（断言 `nodes == 1`、`htmlCount == 2` 且**不抛异常**） | `缺少目录节点数与归档条目数对账（空壳/残缺包会被误判为解析缺陷）：请输出 nodeCount/htmlCount/isLikelyShell 并补空壳夹具单测` | 已知跳转页偏移规则需在代码内显式常量声明（如 `52ebook.html`）；非归档类预览器不适用 | 判据来自 RCA；**待实施**（现服务端尚无该字段） |
| **G5** `AO-TOKEN-REGISTRY-FULL` | `wwwroot/frontend-gate.cjs` 的 `loadSemanticColorRegistry` 覆盖面（**补既有 `FE-TAILWIND-SEMANTIC-BG` 缺口**） | 注册表须读取 `tailwind.config.js` 的**全部**语义颜色组（`surface\|scrim\|accent\|action\|line\|fg\|success\|warning\|danger\|info`），扫描正则须覆盖 `bg-(surface\|scrim\|accent\|action\|…)` 并保留 `/` 透明度后缀校验（底色上限 ≤ 20%） | `语义令牌校验注册表覆盖不全（当前仅 surface\|scrim，bg-accent-primary/60 之类会静默透明漏检）：请扩展 loadSemanticColorRegistry 与 SEMANTIC_BG_RE 到全部语义组` | `tailwind.config.js` 自身；`docs/` 内示例文本；`vendor/` 第三方产物 | **缺口已实证**（现行 `SEMANTIC_BG_RE = bg-(surface\|scrim)`，`accent` 组未覆盖）；**待实施** |
| **G6** `AO-FLOW-SHIFT-ZERO` | `wwwroot/app/components/preview/*.js`（含 `v-html` 正文的预览器） | 反例：同一元素 `class` 同时命中 `\bh-0\.5\b\|\bh-1\b` 且 `\bflex-none\b` 且**不含** `\babsolute\b\|\bfixed\b\|\bsticky\b`；且该元素处于 `v-if`/`v-show` 之下 | `状态相关的进度条/骨架占用了文档流（切页时整块位移 2px）：请改 absolute 覆盖或预留固定高度` | 常驻（非条件渲染）的分隔线、`<hr>`；`position: absolute` 的容器内子元素 | 判据已验证（现码 0 命中、旧码命中）；**未接入** CI |
| **G7** `AO-CONTENT-NO-UNLOAD` | 同上预览器模板 | 反例：携带 `v-html` 的 `<article>` 其 `v-if` 条件仅含 `Loading` 而**不含** `&&\s*!`（内容空值守卫）；另禁 `style="[^"]*scrollbar-gutter` 内联写响应式不变量；另禁全局图片重写 `IMG_STYLE\s*=.*display\s*:\s*block` | `切页 loading 直接卸载正文（闪白+滚动重置），或内联样式覆盖响应式不变量/全量重写 <img>：请改为 loading && !content 守卫、把 scrollbar-gutter 迁入 CSS 媒体查询、图片按尺寸分类改写` | 首屏加载（`!content` 恒真）空态占位组件；`FE-FLICKER-GUARD` 已覆盖的 `FLICKER-04` 场景不重复计 | 判据已验证（现码 0 命中、旧码命中）；**未接入** CI |
| **G8** `AO-EXTERNAL-SELFHEAL` | `scripts/build-remote-*.mjs`、部署脚本中对**可选插件/容器提供的端口**直连处 | 若脚本存在对固定环回/容器端口（如 `:2222`）直连且判定 `connection refused`，必须存在同名自愈调用（`/api/Plugins/<slug>/Start` 或等价）**且**含健康轮询与失败原因返回；正则判据：出现 `connection refused` 的文件内必须同时匹配 `Plugins/[a-z0-9-]+/Start` 与 `waitFor\w*Health\|poll` | `外部依赖端口拒绝被当作硬失败：请增加幂等自愈启动 + 健康轮询 + 可操作失败原因` | 明确要求"依赖未就绪即失败"的 CI 门禁脚本；云托管不可自启的外部服务（须在脚本内显式注释豁免理由） | 判据已验证（`build-remote-first.mjs` 已含自愈与健康等待）；**未接入** CI |

> **门禁统一落地要求（后续实施时）**：后端三条（G1–G3）用 `ast.parse`-等价手段做不到 C# 语义时，优先用**受限正则 + 单测夹具双保险**（禁止对文件名/单一样例打补丁）；前端三条（G5–G7）直接加入 `wwwroot/frontend-gate.cjs` 既有 `add(rule, file, detail)` 管线并同步 `frontend-gate-baseline.json`；G8 并入 `scripts/check-remote-build-and-deploy-gates.mjs`。所有新规则需附"同机制变体被拦截 + 合法边界不误报"两条对照用例。
