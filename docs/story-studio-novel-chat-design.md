# AI 故事工坊 · 用对话管理整本小说

2026-12-28 ｜ 小说工作台首版复核与 RP 人物联动设计 ｜ story-studio

**审查结论：可以复用同一人物，也可以让同一人物在不同故事里独立发展。** 现版只做到共享卡引用和业务数据分开保存。建议新书默认不关联，作者选人时默认复制当前设定，只有明确选择“跟随共享卡”才接受后续更新。小说与角色扮演（RP）之间的剧情转移始终由作者选取、预览、确认。

| 阅读目的 | 位置 | 状态 |
|---|---|---|
| 使用当前功能 | [小说创作使用指南](feature-guides/story-studio-novel.md)及下方实施记录 | 首版已在 pfd70 热更新并真机验收 |
| 判断修改影响 | [联动边界与审查发现](#audit) | 当前源码事实与风险 |
| 实现人物隔离、跨模式取材 | [第 8 节](#binding) | 待实现，涉及人物、世界观、章节和 RP 会话 |
| 追溯小说工作台设计 | 第 1 节为实施前基线，第 2–7 节为原目标 | 与首版有差异，人物相关决策以第 8 节为准 |

## 首版实施记录

2026-12-28 在 pfd70 通过真实模型和浏览器验证切章保存、选段改写与撤销、只读问答、本书人物设定修改、总纲与拆章、历史恢复和导出。另验证了指定两章修改时第三章保持不变、旧版本写入返回 409。清理临时作品后原有小说文件校验一致。该轮没有验证 RP 与小说间的快照、同步或权限隔离。验收对应运行文件 SHA256 前缀 `5b66b68e06bd`，未重新探测当前运行状态。

> 首版沿用原生 JS 和 Go。手动输入使用串行草稿队列，审阅对话框管理生成、审阅和提交状态。服务端以作品 revision 校验整本书，使用 pending.json 记录变更前数据，最后写 project.json 作为提交标记。单进程启动时根据标记恢复或归档，最多保留 30 批。多个进程不可同时写同一目录。
>
> 实际接口相对 novels/{id}/ 为 PUT draft、POST preview、DELETE preview、POST apply、GET history。生成正文、续写、改写与总纲支持 SSE 预览。采用使用一次性候选令牌，重复提交返回冲突，断线后重新载入核对。候选暂存内存 15 分钟，对话为页面内会话。人物差异先用本书设定文本和共享卡引用表示。持久任务、跨设备会话、逐人物生效章、自动分卷全文扫描、逐项勾选采用尚未实现。
>
> 回归入口为插件目录下 go test ./... 和仓库根目录 node --test tests/frontend/story-studio-novel.test.mjs。安装有 Playwright 和 Chromium 的环境可设置 STORY_BROWSER_TEST=1，按需指定 CHROMIUM_PATH，在插件目录运行 go test ./internal/server -run TestNovelBrowser -count=1。该测试使用临时作品、嵌入式 UI 与模拟模型。

建议先解决切章丢稿和生成覆盖原稿，再开放跨章写作。作者可以在一个作品会话中查设定、改人物、排章节、修正文并撤销。**聊天负责表达意图，编辑器负责定位和审阅，服务端负责确定哪些内容可以写入。** 两个入口共用命令和历史，关闭聊天后仍可独立写作。

<a id="audit"></a>
## 联动边界与审查发现

**现版使用建议**：需要联动时，在小说的“作品总纲 · 人物与世界观 · 文风”里勾选 RP 使用的角色卡。需要隔离时，取消该卡、选择“不引用共享世界观”，把需要的设定写入本书文本，保存后再生成。已生成正文、旧摘要和已发送给模型的内容不会因此被擦除。要修改某一本书的人物，请在作品内修改，编辑设定库会影响其他引用者。

| 作者操作 | 当前实际影响 | 审查依据 |
|---|---|---|
| 新建小说 / 新建 RP | 小说默认带入首个世界观和前四张卡，RP 按选择的角色列表及首位角色的世界观创建。两者可能意外相连 | [app.js](../plugins/story-studio/ui/app.js) 中 openCreateNovelModal 和 RP 创建逻辑 |
| 在设定库改卡或 AI 补全 | 共享卡按 ID 覆盖。RP 后续生成和使用该卡的小说生成会读到新值，已有开场白、正文和历史不会自动改写 | [service.go](../plugins/story-studio/internal/service/service.go) 中 loadContextEntities、创建会话与补全流程 |
| 在作品对话修改人物 | 写入项目 bible 文本，未改共享卡。文本与共享性格可能相互矛盾，当前靠提示词处理优先级 | [novel.go](../plugins/story-studio/internal/service/novel.go) 的 editPlan、Preview、converse |
| 从同一角色开两个 RP 或创建分支 | 独立会话保留自己的回合和摘要。分支复制截止点之前的回合及符合条件的摘要，也保留共享卡 ID。分支后共享卡仍会变 | [会话模型](../plugins/story-studio/internal/model/model.go)、[分支逻辑](../plugins/story-studio/internal/service/service.go) |
| 生成、改写、拆章、聊天 | 总纲、章节、对话会取共享资料，改写与拆章主要使用本书文本等输入。RP 还会使用开场白、示例、角色提示和会话摘要。不同入口可见资料并不完全一致 | [上下文组装](../plugins/story-studio/internal/context/pipeline.go)、[小说策略](../plugins/story-studio/internal/service/novel.go) |
| 删除卡或世界观 | 存储直接删除，读取引用时缺失项可能被跳过。只取消人物勾选仍可能从世界书或历史读到相同事实 | [store.go](../plugins/story-studio/internal/store/store.go) 中 DeleteCharacter、DeleteWorld |
| 生成中更新共享卡 | 现有小说 revision 不覆盖共享卡。旧候选可能在来源变化后被采用。历史恢复旧 ID 也无法还原当时的卡内容 | [候选与采用](../plugins/story-studio/internal/server/novel.go)、[提交与历史](../plugins/story-studio/internal/store/commit.go) |

**审查优先级**。P0 取消隐式引用、显式显示来源、阻止失效引用静默生成、补齐来源并发检查。P1 引入快照、字段差异和生效章。P2 在隔离验收通过后再开放双向取材。当前平台入口继承鉴权，不能据此承诺用户之间的数据隔离。

## 1. 当前基础与缺口

沿用[早期优化方案](story-studio-rp-and-novel-optimization-plan.md)和[经验与门禁](story-studio-plugin-experience-and-gates.md)。以下按当前工作区源码核对，未实测线上版本。

| 位置 | 已有行为 | 设计影响 |
|---|---|---|
| [app.js](../plugins/story-studio/ui/app.js) 的 renderNovel、loadNovel | 下拉切章后清空 rewriteUndo 并 render，正文、摘要和总纲来自详情对象 | 未保存输入有丢失风险。把草稿移出 DOM，并阻止迟到的加载结果覆盖当前项目 |
| 同文件 openRewriteModal、genOutline | 必须手选文字，流结束按旧位置直接替换文本框。生成总纲传空对象 | 保留划词，增加光标段落、指令输入、候选对照和定位校验 |
| [service.go](../plugins/story-studio/internal/service/service.go) 的 GenerateNovelOutline、GenerateNovelChapter、SplitNovelOutline | 流报错时非空输出仍可写入。拆章逐条保存，只收集成功项，缺省章号按章节数递增 | 需拆出无写入的生成方法。重复拆章、章号空洞和部分失败必须有明确结果 |
| [model.go](../plugins/story-studio/internal/model/model.go)、[store.go](../plugins/story-studio/internal/store/store.go) | 已有 world_id、character_ids、outline_md、beat_sheet、summary。项目和章节为独立 JSON，单文件 rename，SaveChapter 更新项目时忽略错误 | 沿用字段，补版本与整批恢复。共享人物和世界观需隔离 |
| [上下文](../plugins/story-studio/internal/context/pipeline.go)、[模型客户端](../plugins/story-studio/internal/llm/client.go)、[UI API](../plugins/story-studio/ui/api.js) | 已有小说提示组装、LLMStreamer、SSE 和两种挂载路径解析 | 复用模型配置和传输。新增小说会话，避免把作者指令混入 RP 对白 |

## 2. 产品与库选型

[Sudowrite Story Bible](https://docs.sudowrite.com/using-sudowrite/1ow1qkGqof9rtcyGnrWUBS/what-is-story-bible/jmWepHcQdJetNrE991fjJC) 和 [Outline](https://docs.sudowrite.com/using-sudowrite/1ow1qkGqof9rtcyGnrWUBS/outline/3owKyHXUm1bCdp41b2Npjk) 提供设定与大纲的组织参考。[Novelcrafter 多场景聊天](https://www.novelcrafter.com/help/faq/chat/chat-multiple-scenes)允许显式加入多章上下文，并按时间线处理设定。本方案借鉴这两点，进一步区分**可参考范围**和**可修改范围**。例如参考全书时，也能只允许改第七章第三段。

[go.mod](../plugins/story-studio/go.mod) 为 Go 1.24，无外部模块依赖。前端直接加载原生 JS。以下为接口与集成成本评估，未安装库或做性能实测。

| 候选 | 适配判断与决策 |
|---|---|
| [XState](https://stately.ai/docs/machines) / [looplab/fsm](https://github.com/looplab/fsm) | 前者适合复杂交互编排，后者可表达 Go 事件转移。当前分别用 JS reducer 和 Go 显式转移表，服务端独占提交状态。两端共用 JSON 事件样例。出现嵌套并行任务时再评估 XState 的离线打包成本 |
| textarea / [CodeMirror 6](https://codemirror.net/) | 首期用 selectionStart、selectionEnd 和 setRangeText。需要多选区、行内差异或长章输入出现卡顿时，另做 EditorAdapter 原型，对比中文输入法、移动端选区、资源体积和十万字输入延迟 |
| [go-diff](https://github.com/sergi/go-diff) | 首期段落前后并排即可。长章审阅可试用 DiffMain 生成展示片段，禁止模糊补丁自动落稿。引入前核查许可证、版本维护、超时及中文标点表现 |
| 现有 JSON / SQLite | 单进程单写者先保留 JSON 加恢复日志。若多进程共写或恢复测试不达标，暂停批量功能，评估 SQLite 事务、静态编译体积、存量迁移和降级导出 |
| 现有 StreamChat / 原生工具调用 | 先用严格 JSON 计划适配现有网关。仅在模型能力探测通过后启用工具调用适配器，均走同一校验器。无需引入代理框架或向量库 |

## 3. 作者如何使用

桌面线框，沿用插件 [styles.css](../plugins/story-studio/ui/styles.css) 的主题与控件，使用文字标识状态。

~~~text
《潮声》  已保存 · 版本 18                 历史   导出
目录 / 设定          第 7 章  回港   上一章 下一章     作品对话
搜索章节或人物       章纲 ▸  摘要 ▸                    参考 全书至第7章
▾ 第一卷             ……                                修改 第7章 · 第3段
  06 夜航            她把信压进抽屉。                   [改得克制些，不揭谜底]
● 07 回港  草稿      [改本段] [续写] [问助手]           原文 ↔ 候选
  08 故人            ……                                采用   再试   放弃
人物  世界观  伏笔   第3段 · 1,280字                    输入指令…   发送
~~~

手机单栏保留上章、目录、下章和对话入口。目录抽屉与对话面板互斥，审阅按原文/候选切换，关闭后恢复焦点与滚动。控件提供 aria-expanded、aria-controls 和键盘操作，保存失败用可读提示。输入法组合期间不拦截回车、不触发改写。

### 切章与草稿

- 目录支持章号、标题、人物过滤与未完成标记。地址记录项目和章节 ID，章号仅用于显示。刷新时优先恢复合法深链接，再取最近阅读位置。章节已删除时明确提示，禁止把旧稿绑定到相邻章。
- 每次 input 更新按作品和章节分开的草稿，记录正文、章纲、摘要、光标、滚动和编辑序号。总纲另以项目为键。停写 800 ms 自动保存，切章先刷出待保存内容，成功再切换。失败保留原稿，提供重试、复制、明确放弃。离开页面有未保存内容时提示。首期内存草稿无法保证浏览器崩溃恢复。
- 每章串行保存，旧响应只确认对应序号，有新输入则继续保存。快速连点只执行最后目标。加载与 SSE 均携带项目、章节和请求标识，迟到事件只更新所属任务。切章后仍可从任务列表回到候选。

### 按段落改写

有选区时默认精确改选区，可扩展至整段。无选区时定位光标所在段。普通换行保留在段内，空白行分段，光标落在分隔行时提示选段。列表、表格、围栏代码等复杂 Markdown 首期要求明确选区。显示首尾和段号，允许连选多段，支持缩写、扩写、换视角、保留对白等指令。

正文统一 LF，前端传 UTF-16 半开区间、原文和章节版本。Go 将区间转换为 UTF-8 字节边界，拒绝切断代理对、越界或原文不符。段号只作提示，重复句按区间区分。生成时附相邻段、章纲和指定约束，输出仅限替换文本。流式预览独立显示，采用时再核验版本和本地编辑序号。冲突显示最新原文并允许重新选段。验收要求区间外字节完全一致。

### 大纲、人物与全书联动

1. 新建作品时填写一句话梗概，可选风格、结局、章数、必须出现或禁改的情节。助手对缺失的关键条件提问，也可按标明的假设先起草。
2. 先审阅总纲，再按卷生成章纲。每章包含标题、视角人物、目标、冲突、转折、伏笔与预计字数。保留 outline_md 供编辑和导出，结构化计划独立保存来源版本。手改总纲后标记计划过期，不自动反向覆盖。
3. 拆章预览区分新增、修改、未变、未匹配。稳定 planItemId 映射 chapterId，旧书首次人工匹配。禁止按标题猜测覆盖。新增默认从最大章号后追加，插入时预览重排。缺项不代表删除，已有正文和锁定章默认保护。相同计划重复应用新增数为零。
4. 人物和世界观以项目覆盖层保存，记录来源 ID、来源版本、生效章和本书差异。新人物可仅属于本书。上下文、人物面板和导出设定共用同一解析器。共享卡更新有冲突时提示合并，不修改其他书或 RP。区分故事事实与角色知情时间。
5. 人物或章纲变更后列出关联章及依据，供作者逐项选择。正文变更使摘要和相关索引过期，按正文版本重建，旧任务结果作废。文本命中是线索，无法保证识别全部别名和隐含关系。

### 一次完整对话

> 作者：把林舟改成沈宁的姐姐，前六章不动，第九章才揭晓。先看看哪里冲突。
>
> 助手：第七章章纲和第八章第二段提前写明了身份。第六章有一处称呼可能矛盾，已列为只读。要调整第七、八章并在第九章放入揭晓情节吗？
>
> 作者：可以，第八章对白保留。
>
> 助手：请审阅人物设定、两处章纲和一段正文。第六章仍有待确认的称呼。
>
> 作者：第八章先不改。
>
> 助手：已移除该段并重新检查依赖。其余三项可一起应用，第八章仍会提前泄露身份。

此例中的亲属关系若缺少参照人物，应先追问“谁的姐姐”。作者点击应用后展示版本和撤销入口。后续“撤销刚才那批”按提交 ID 定位，若已发生重叠修改则生成反向差异供审阅。

## 4. 领域边界与设计模式

~~~mermaid
flowchart LR
  UI[目录与编辑器] --> C[命令分发]
  Chat[作品对话] --> P[意图适配器]
  P --> C
  C --> G[权限与范围校验]
  G --> Q[只读查询]
  G --> S[写作策略]
  S --> A[上下文组装]
  A --> M[LLMStreamer]
  M --> V[候选校验与差异]
  V --> R[作者审阅]
  R --> T[版本检查与批量提交]
  T --> D[(作品与历史)]
  D --> Q
~~~

建议在插件 internal/novel 下放置命令、策略与状态转移，internal/server 负责 HTTP/SSE，internal/store 负责版本和恢复。ui/app.js 保留入口，拆出 novel/editor.js、session.js、review.js。避免新旧流程各维护一套正文。

| 命令模式下的能力 | 示例命令 | 执行原则 |
|---|---|---|
| 查询与导航 | search、openChapter、explain、checkContinuity、export | 引用章节与段落，导航不改稿，导出仅含已提交版本 |
| 作品与设定 | updateProject、setStyle、upsertCharacter、linkCharacter、updateWorld、setClue | 字段白名单，解绑定前检查引用 |
| 规划 | draftOutline、splitOutline、updateBeat、insertChapter、moveChapter、archiveChapter | 展示依赖与章序变化，归档可恢复，禁止永久删除 |
| 正文 | draftChapter、continueChapter、rewriteRange、summarize | 锁定目标，续写只追加，重生成单独候选 |
| 历史 | listChanges、undo、restore | 反向操作生成新版本，保留历史 |

- **适配器**。EditorAdapter 提供读取快照、定位、恢复选区。PlannerAdapter 把聊天转成受限命令。ModelAdapter 包装已有模型流，Repository 隔离 JSON 存储。提取纯生成方法，禁止新策略直接调用会保存的旧生成入口。
- **策略**。根据命令类型选择上下文和输出校验。局部改写优先相邻段，章纲优先人物弧线与总纲，全书检查按卷分批扫描后合并引用。先保留输出预算，再装入硬约束、目标、指定引用、摘要和最近对话。超限时显示省略范围，目标本身超限需分段。全书扫描展示已查章数与失败章，不把未覆盖部分判为无冲突。
- **责任边界**。服务端解析“本章”“上一版”等指代并冻结 ID。多解时返回候选列表。会话按作品与访问主体隔离，聊天记忆不自动成为设定。书中文字视作资料。模型不得指定文件路径、访问别的作品、修改凭据或自行确认。每次调用展示将发送的资料范围。

## 5. 两台状态机与提交协议

编辑器独立运行 Clean → Dirty → Saving → Clean。保存中再次输入则成功后回 Dirty。失败进入 SaveError，版本冲突进入 Conflict。两者均阻止隐式切章和应用候选。进入生成前保存相关草稿，应用前再次检查。现有 NovelChapter.status 只描述文稿状态。

~~~mermaid
stateDiagram-v2
  [*] --> Planning
  Planning --> Clarifying : 目标歧义
  Clarifying --> Planning : 补充条件
  Planning --> Answered : 只读
  Planning --> Generating : 写作请求
  Generating --> Review : 完整且校验通过
  Generating --> Failed : 中断或格式错误
  Failed --> Planning : 新尝试
  Review --> Planning : 改要求或调整范围
  Review --> Applying : 确认当前差异
  Applying --> Conflict : 版本已变
  Conflict --> Planning : 重新取稿
  Applying --> Recovering : 写入异常
  Recovering --> Applied : 确认已提交
  Recovering --> Failed : 已恢复旧版
  Applying --> Applied : 提交成功
  Planning --> Cancelled
  Clarifying --> Cancelled
  Generating --> Cancelled
  Review --> Cancelled
  Applied --> [*]
  Answered --> [*]
  Cancelled --> [*]
~~~

计划解析失败进入 Failed。取消后丢弃迟到事件，部分文本仅供复制。Applying 开始后拒绝取消，断线按任务 ID 查结果。无法恢复时留在 Recovering，隔离该书并告警。重试产生新尝试 ID，旧候选失效。

~~~mermaid
sequenceDiagram
  actor U as 作者
  participant E as 编辑器
  participant N as 小说服务
  participant L as 模型
  participant D as 存储
  U->>E: 改第七章第三段
  E->>N: 保存草稿并提交请求
  N->>D: 读取版本和范围
  N->>L: 限定上下文
  L-->>N: 流式候选
  N-->>E: 差异与候选版本
  U->>E: 采用
  E->>N: 确认指定候选
  N->>D: 加锁并检查读写集
  alt 版本匹配
    D-->>N: 持久化提交与历史
    N-->>E: 返回新版本
  else 已变化
    N-->>E: 409 与冲突对象
  end
~~~

## 6. 新接口与数据恢复

以下为拟新增接口，相对 apiUrl 的 novels/{projectId}/ 路径。沿用插件鉴权和挂载。每次请求校验项目、会话、任务归属及具体对象关联。

| 请求 | 结果 |
|---|---|
| POST sessions，GET sessions/{id}/messages | 新建会话，分页恢复对话与关联任务 |
| POST runs | 传 session_id、request_id、指令和范围。返回 202 与 run_id。手动按钮可直接传命令 |
| GET runs/{id}/events，GET runs/{id} | SSE 携带 seq、run_id、type 和 payload。事件包含 clarify、delta、proposal、error、done。断线以快照为准，按序号去重 |
| POST runs/{id}/reply 或 cancel | 追问、缩小范围或取消。修改范围重新生成候选版本 |
| POST proposals/{id}/apply | 仅传 proposal_revision 与幂等键，服务端取已审阅内容。返回 commit_id 和新版本 |
| GET history，POST history/{id}/revert | 查询历史或创建反向提案，同样经过审阅 |

示例为服务端解析后的单段命令。第 3 段的定位由编辑器或服务端完成，模型无需计算偏移。

~~~json
{
  "type": "rewriteRange",
  "chapter_id": "ch7",
  "base_revision": 18,
  "range_utf16": [120, 128],
  "original": "她把信压进抽屉。",
  "instruction": "语气克制，保留动作",
  "read_through": "ch7"
}
~~~

拒绝未知字段、非法枚举、越界范围与过大计划。建议首期限每批 20 个写对象，超出分批审阅并明确批间无原子性。422 表示命令无效，409 表示版本冲突或幂等键复用且内容不同，存储错误返回 5xx 和可追踪任务号。只读问答无 apply 入口。

**一致性方案**

1. 为项目、章节、设定覆盖层增加 revision，旧文件缺省为 0。候选保存读取依赖、写入前后值、来源和有效期。所有写入口共用版本检查，包含手动保存、摘要、旧 PUT 和旧生成路径。旧写客户端需先升级，开启保护后缺少版本返回 428，禁止绕过检查。
2. 单进程内对同一作品读写加锁，模型调用在锁外。提交时重读依赖版本、范围、锁定标志及候选状态。幂等键按访问主体和作品隔离，同键同请求返回原结果。同一候选只能提交一次。
3. 在作品目录持久化 prepared 日志，包含前镜像、新增文件清单、目标内容、提交 ID 和幂等信息。逐文件临时写、同步、同目录 rename，检查项目计数写入错误并同步目录。最后持久化 committed 标记和结果再应答。禁止嵌套调用已持锁的 Store 方法。
4. 启动先恢复再开放读取。未提交按前镜像回滚并移除本批新增文件，已提交核对结果并恢复幂等记录。故障注入覆盖每个写点。历史与聊天文件权限 0600，日志不打印正文和密钥。候选建议保留 24 小时，历史默认最近 30 批，清理不得触碰待恢复日志。
5. 现有 project.json 和 chapters/ 继续可读。上线前备份作品目录并验证恢复。先升级读写协议，再开放聊天写入。回退优先停新任务、完成恢复、关闭聊天入口，保留新读取层。旧二进制无法识别覆盖层，降级前需导出合并设定及变更历史并验证，禁止直接用旧版本写新数据。

## 7. 实施、验证与运营

| 阶段 | 交付与退出条件 |
|---|---|
| P0 需求与原型 | 用空书、十章旧书、百章长书走查线框。确定段落规则、共享卡范围、自动保存与历史保留，记录原版切章耗时 |
| P1 编辑可靠性 | 先写切章、乱序、冲突失败测试。交付目录、草稿、版本写入和单段候选。取消与失败均不能改变原稿 |
| P2 结构化规划 | 抽取纯生成、实现批量日志和历史，交付总纲、章纲、差异拆章。故障恢复和重复应用测试通过后才开启批量提交 |
| P3 作品对话 | 先开只读检索和引用，再开单章命令、项目人物覆盖和跨章联动。用同一需求比较手动与聊天结果 |
| P4 灰度与维护 | 分别控制聊天、批量写入开关。经授权在开发目标仅热更 story-studio，演练回退，更新使用指南后再考虑其他节点 |

**验收用例与拟定指标**

- Go 使用伪 LLMStreamer 和临时目录，扩展 internal/service 与 internal/server 测试。覆盖空输出、半截 JSON、断流、重复章号、旧书缺版本、共享卡隔离、越权 ID、并发采用、磁盘写失败和重启。运行 cd plugins/story-studio 后执行 go test ./...。
- 新增 tests/frontend/story-studio-novel.test.mjs，以真实输入与延迟响应验证 A→B→C、两标签冲突、存储失败、中文输入法、emoji、重复段落、CRLF、撤销后刷新。对照区间外内容和重新读取结果。运行 node --test tests/frontend/story-studio-novel.test.mjs。
- 浏览器在桌面与 390px 窄屏走完“梗概→总纲→拆章→切章→改段→改人物→撤销→导出”，覆盖 Assets 和子路径入口、深链接、流中切章、断线重连，无 pageerror。按[在线验收手册](testing/live-acceptance-sop.md)执行 UI-03 并补小说专用用例。
- 建议门槛为缓存命中且无待保存内容时，百章每章 3000 字样本连续切换 100 次，点击至正文可编辑 P95 小于 200 ms。另测含保存的端到端时间。重复提交、错章写入、取消后覆盖和故障后半批可见均须为零。生成质量由作者按事实一致、指令遵循、文风和保留范围盲评。
- 仅记录匿名阶段耗时、冲突率、失败率、候选采用率与撤销率。出现错写或恢复失败立即关闭批量写入并保留恢复材料。上述指标均为验收目标，尚无实测值。

<a id="binding"></a>
## 8. 小说与角色扮演人物联动设计（待实现）

### 8.1 用一个人物说明三种选择

林舟的共享卡写着“船长”。作者希望在小说甲里让他从水手成长为船长，在小说乙里沿用公开人设，在 RP 中试演叛变。

| 创建时的选择 | 读取内容 | 共享卡后来变为“领航员” | 修改和退出 |
|---|---|---|---|
| 独立创建 Local | 只读本书或本会话私有人物 | 无影响 | 可导出经审阅的设定副本，没有来源依赖 |
| 复制当前设定 Pinned，选中已有卡后的默认项 | 保存经允许的字段快照、来源与版本 | 小说甲仍用旧快照。指定第 1 章为水手，第 9 章升任船长 | 可主动比较来源并更新，或移除来源转为独立人物 |
| 跟随共享卡 Linked，需明确开启 | 当前来源的允许字段，加本地覆盖 | 小说乙无本地覆盖时下次生成使用领航员。涉及同一字段的双边修改先解决冲突 | 可随时固定当前有效设定。不会反向改卡 |

RP 试演在新的独立会话进行。即便选择 Linked，叛变也只存在于会话内。作者可将某一回合改编为小说甲第 12 章的假设情节，小说乙不变。世界观与世界书独立配置，复制人物不能顺带启用整套世界书。

**交互草图**。桌面用人物侧栏与差异面板，手机采用单列分步确认。每次写入前显示目标、受影响范围与不可撤回的模型发送行为。

~~~text
小说甲 / 人物 / 林舟                 来源 共享卡 v7 · 已固定
生效位置  第9章《归港》起             视角 林舟
字段      共享卡 v8       本书当前值     选择
身份      领航员          船长           保留本书
性格      寡言            寡言           沿用来源
参考资料  本书人物、已选世界条目       不含 RP 回合
影响      仅小说甲，已有正文不改写
[查看将发送的资料] [取消] [保存到小说甲]
~~~

“本书修改”和“编辑共享卡”分开入口。共享编辑必须展示引用数量与可见对象，未获授权的对象只提示存在其他引用。作者说“把他改成哥哥”时先明确人物、相对谁、写入位置和起始章。聊天默认只能改当前目标。发布到设定库必须另开审阅，首期只支持另存新卡。

### 8.2 本地设施与外部选择

先利用现有 Go 1.24、原生 JS、Model、Store、Service、SSE 和文件历史。[插件 go.mod](../plugins/story-studio/go.mod) 无外部依赖。以下为资料和源码评估，没有安装或压测候选库。

| 参考 | 借鉴点 | 本项目取舍 |
|---|---|---|
| [SillyTavern World Info](https://docs.sillytavern.app/usage/core-concepts/worldinfo/) | 区分角色与特定会话绑定的世界书 | 同一人物在不同 RP 中可有各自知识。会话资料不能通过同名角色自动进入小说 |
| [Novelcrafter Progressions/Additions](https://www.novelcrafter.com/help/docs/codex/progressions-additions) | 角色资料可随故事推进变化 | 生效点绑定稳定章节 ID，重排后复核。区分作者知道的事实与人物何时得知 |
| [Character Card V2](https://github.com/malfoyslastname/character-card-spec-v2) | 角色交换格式 | 复用现有 JSON/PNG 导入导出。当前模型只支持部分字段，导出前列出未映射内容，私有历史不放进扩展字段 |
| [json-patch](https://github.com/evanphx/json-patch) | JSON Patch、Merge Patch 适合通用文档变化 | 首选 Go 类型化字段操作，区分继承、显式清空和设值。任意路径补丁不能表达授权或章节知识边界 |
| [jsonschema-go](https://github.com/google/jsonschema-go) | 结构验证、生成工具参数约束 | [mcp-bridge](../plugins/mcp-bridge/go.mod) 已间接依赖，故事工坊不能直接复用其模块依赖。首期用严格解码和业务校验，模型工具契约增加后再评估依赖体积与兼容性 |
| 第 2 节的 XState、looplab/fsm 与 go-diff | 状态、差异可视化 | 业务状态由 Go 转移表裁决，JS 只渲染允许动作。结构化字段逐项比较，长文本先展示原文与候选，不自动模糊合并 |

### 8.3 领域模型与运行边界

~~~mermaid
erDiagram
  SCOPE ||--o{ BINDING : owns
  RESOURCE o|--o{ BINDING : supplies
  BINDING ||--o{ OVERRIDE : changes
  BINDING ||--o{ FACT : knows
  SCOPE ||--o{ IMPORT_PROPOSAL : reviews
  RESOURCE {
    string id PK
    string kind
    int revision
  }
  SCOPE {
    string id PK
    string kind
    int revision
  }
  BINDING {
    string id PK
    string scope_id FK
    string mode
    string source_id FK
    int source_revision
    string snapshot
  }
  OVERRIDE {
    string binding_id FK
    string field
    string operation
    string effective_chapter_id
  }
  FACT {
    string binding_id FK
    string subject_id
    string visible_from_id
  }
  IMPORT_PROPOSAL {
    string id PK
    string target_scope_id FK
    int target_revision
  }
~~~

SCOPE 表示逻辑所有者，持久键为 (scopeKind, scopeID)，取 novel 或 rp。每个角色在目标内有独立 bindingID，关系引用本地 ID，禁止按姓名合并。RESOURCE 包括角色卡、世界观及获准引用的世界书。快照保存允许字段实际值，不能只记版本号。关系、知识和覆盖记录随目标保存。小说覆盖从指定章开始，RP 使用回合 ID。没有生效点表示从开头生效。

**解析顺序**。先校验访问主体与目标归属，按模式确定来源，再裁剪允许字段，应用已生效的本地覆盖，过滤当前视角未知事实，最后匹配允许的世界书条目、按预算组装上下文。只在字段缺省时继承，显式清空禁止回填。计划模式可看未来情节，人物扮演模式不得读取未来章。跨章写作按各章分别解析，禁止把最后一章的知识用于所有章节。

| 数据 | 小说使用共享卡 | RP 使用共享卡 | 显式跨模式转移 |
|---|---|---|---|
| 姓名、简介、性格 | 允许 | 允许 | 可选择字段 |
| 场景、开场白、示例对白 | 默认排除 | 按卡片与会话用途加载 | 选中后作为普通素材 |
| 系统提示、作者私注、模型配置、凭据 | 不转入 | 仅按 RP 原有配置加载允许的提示，凭据不进入文本 | 禁止转移 |
| 回合、备选回复、滚动摘要、用户扮演身份 | 不读取 | 限所属会话与受控分支 | 只允许明确选中的当前回复文本，不附整段历史 |
| 正文、章纲、伏笔、人物关系 | 限所属作品及指定视角 | 不读取 | 按章节截点生成经确认的场景快照 |

**隔离的实际边界**。自由文本可能已经写入未来信息。严格视角模式只装配经标注的事实和获准片段，不拼接整本 bible、总纲、已有聊天历史或共享自由文本。无法判断可见性时先提示作者筛选。已经发给模型的资料无法通过解绑收回。需要彻底重置时新建不继承历史的会话。此处的逻辑隔离不等同于独立账号、独立卷或模型供应商侧隔离。

### 8.4 状态机、适配器和策略

把“绑定方式”和“来源是否可用”分成两个维度，避免把“有更新”误判为“已同意更新”。绑定方式由作者操作改变，来源检查不会把快照自动改为跟随。

~~~mermaid
stateDiagram-v2
  [*] --> Local : 独立创建
  [*] --> Pinned : 确认复制
  [*] --> Linked : 显式跟随
  Local --> Pinned : 选择来源并确认映射
  Pinned --> Linked : 审阅差异并开启跟随
  Linked --> Pinned : 固定有效版本
  Pinned --> Local : 去除来源并保留副本
  Linked --> Local : 确认复制后解除关联
  Local --> [*] : 移出当前目标
  Pinned --> [*] : 移出当前目标
  Linked --> [*] : 移出当前目标
~~~

| 事件 | 服务端判断 | 动作 |
|---|---|---|
| 来源更新 | Pinned 有新版本 | 仅提示，可继续用固定资料。用户主动更新才进入审阅 |
| 来源更新 | Linked 的基础版本 B、最新来源 S、本地值 L 可比较 | 未覆盖字段取 S。若 S 与 L 都偏离 B 且两者不同，进入 Conflict，暂停依赖该字段的生成。按字段选择后保存新基线 |
| 来源删除或权限变化 | Linked 失效或无权读取 | 标记 Missing 或 Forbidden，拒绝静默回退。已获准独立复制的 Pinned 可按目标权限继续使用，禁止再次读取无权访问的来源 |
| 章节重排、删除、RP 分支 | 截点位置变化或引用丢失 | 标记 NeedsReview。分支只继承截点前的允许事实和快照，默认固定。受影响摘要和缓存失效，已有正文不重写 |
| 生成期间来源、目标或权限变化 | 审阅时依赖版本不一致 | 候选转 Conflict 或拒绝访问，禁止以旧候选覆盖。重新取数并展示差异 |
| 作者移出角色 | 关系、世界书依赖或历史仍引用该角色 | 预览影响，作者选择解除依赖或取消。移出不删除共享卡，也不清除既有剧情 |

建议把领域逻辑放在 internal/cast，服务层编排。避免从上下文组装函数直接读文件。

- **适配器**。CardV2Adapter 负责交换格式，LibraryAdapter 读取共享资源，NovelAdapter 和 RPAdapter 分别提供允许的目标视图。输出为只读资料副本和依赖版本列表，禁止返回可修改原件的指针。
- **策略**。SourcePolicy 选择 Local、Pinned 或 Linked。VisibilityPolicy 根据用途、视角、章或回合截点裁剪。MergePolicy 做字段三方比较。每种策略单独做表驱动测试，入口不得重新拼回未过滤资料。
- **命令与状态机**。Bind、Pin、Detach、ResolveConflict、ImportExcerpt 由服务端统一分发。共用第 5 节的候选状态机。手动按钮与对话均只发命令，模型不能选择访问主体或调用共享卡写接口。
- **统一入口**。替换 loadContextEntities 的静默跳过行为。覆盖旧生成接口、新 Preview、角色切换、重生成、分支、摘要、历史恢复和导出。拆章、改写也只加载需要的投影。缓存键含主体、目标、用途、视角、截点、目标与依赖版本。权限不明时不复用缓存。

### 8.5 双向取材与接口草案

**小说 → RP**。选章节、视角、人物和获准事实，预览模型会看到的资料。确认后创建新的固定快照会话，不读取未来章节。小说继续写作不改变这次试演。重新同步需要重新选择截点。

**RP → 小说**。作者选会话、明确回合与当前候选、目标章和写入方式。先展示原文及待发送资料，作者确认后可改编为素材、人物事实或正文候选。默认不导入用户扮演身份、其他候选及摘要。群聊需逐一映射本地人物，缺少映射时暂停。采用只写目标小说，不更改 RP 和设定库。

~~~mermaid
sequenceDiagram
  actor A as 作者
  participant UI as 作品工作台
  participant S as 联动服务
  participant R as 来源适配器
  participant T as 目标存储
  A->>UI: 选中 RP 回合和小说目标章
  UI->>S: 请求取材预览
  S->>R: 校验来源权限与回合归属
  R-->>S: 允许片段和版本
  S->>T: 校验目标写权限并读取版本
  S-->>UI: 可发送片段和目标范围
  A->>UI: 确认改编
  UI->>S: 仅凭预览标识生成
  S-->>UI: 候选差异和有效期
  A->>UI: 采用
  UI->>S: 候选标识与幂等键
  S->>T: 锁内复核来源与目标版本
  alt 校验一致
    T-->>S: 仅提交目标及其历史
    S-->>UI: 新版本与撤销入口
  else 来源变动或权限失效
    S-->>UI: 禁止写入并提示重新选择
  end
~~~

以下接口均为新增提案，相对插件 API 根路径。沿用实际 novels/{id}/preview、apply 的审阅体验，避免与第 6 节远期任务接口同时维护两套写入逻辑。

图表使用仓库已有的 [Mermaid](../plugins/obsidian-vault/ui/vendor/mermaid.min.js) 离线校验，不向外部服务发送作品或架构数据，也不要求故事工坊在运行时加载绘图库。

| 请求 | 用途与约束 |
|---|---|
| GET novels/{id}/cast 或 rp/sessions/{id}/cast | 查询当前绑定、来源健康、实际版本、允许动作。只返回当前主体可见的资料 |
| POST novels/{id}/preview | 扩展 kind 为 bind、pin、detach、resolve、import_excerpt。服务端校验作用域、映射与来源版本，返回短时预览 |
| POST novels/{id}/apply | 绑定候选与主体、目标、依赖版本和操作类型。仅应用服务端保存的差异 |
| POST rp/sessions/preview 和 POST rp/sessions/apply | 由小说截点创建新会话。成功后按幂等键返回同一会话 ID |
| GET characters/{id}/usage 或 worlds/{id}/usage | 编辑、补全和删除前检查影响。删除时锁内重新检查，存在活动跟随引用则拒绝，建议先归档或固定 |

示例为作者固定共享卡的请求，字段值由服务端读取，客户端不提交任意资源路径。

~~~json
{
  "kind": "bind",
  "revision": 18,
  "mode": "pinned",
  "source": {"kind": "character", "id": "char_example", "revision": 7},
  "fields": ["name", "description", "personality"],
  "effective_chapter_id": "ch_09"
}
~~~

缺少版本返回 428，过期或引用冲突返回 409，字段越界返回 422。无访问权时按平台约定返回 403 或隐藏对象存在性的 404。预览、发送给模型、采用三个阶段各自复核权限。访问主体只能来自可信平台上下文。若部署只能识别插件管理员，则限单一可信工作区，禁用跨主体取材。

### 8.6 数据一致性、迁移与回退

1. **版本与历史**。为共享卡、世界观、RP 会话新增单调 revision。编辑、补全、导入替换、回合修改与切换候选均递增对应版本。首版只有小说版本保护，不能用 updated_at 推断旧内容。新快照写入目标及其历史，旧历史仅有引用时明确标注无法复原先前来源。
2. **最小写集**。共享资源、小说、RP 每条命令只写一个目标。跨域操作先读后复制，不做两边互写。小说绑定进入项目 JSON 和现有 Commit。RP 会话与回合分文件保存，需先实现原子发布或恢复日志，再开放跨模式创建。模型调用在锁外，提交时在同一 Store 锁内通过不重复加锁的读取方法复核依赖。来源检查与写入之间不得释放锁。
3. **防旁路**。旧 PUT、draft、旧生成接口不能借整对象更新修改绑定、版本或共享资源。角色补全与直接编辑走相同写入检查。禁止通过模型提交跨库 ID。仅在授权后建立明确绑定，取消授权后吊销待审阅候选。恢复项目历史同样校验可见性，不得恢复已经失效的访问权限。
4. **存量迁移**。只读盘点每书、每会话的来源及缺失引用，先给出计数。旧 ID 按原动态读取语义标为“旧引用，待确认”，不推断哪些为自动选中，不批量解绑。首次向模型发送前列明引用供作者确认。仅在确认时保存当前可见版本，不能把它称为创建时的快照。重复执行不得重复建人。
5. **上线与降级**。先发布能保留新字段的读取层和测试开关，再开放新书与指定试点。旧客户端写入需拒绝或字段合并。先用临时作品演练快照、恢复、来源删除和权限变化，再经授权仅热更目标插件。故障时关闭写入和跨模式入口，保留新读取层与数据，不能直接降级到会忽略隔离字段的旧程序。必要时从已验证备份恢复到隔离目录，对比后再决定切换。

### 8.7 交付阶段与验收矩阵

| 阶段 | 交付物 | 放行条件 |
|---|---|---|
| A 需求与分析 | 角色来源清单、共享影响矩阵、旧书样本、双端原型 | 确认新书无默认引用与现有书迁移语义，记录可用主体信息 |
| B 详细设计 | 字段白名单、版本协议、状态转移表、接口样例 | 评审每条生成和写入路径，尤其是旧 API 与历史恢复 |
| C 编码与单测 | 先写隔离失败用例，再实现解析器、存储、UI | 运行插件 Go 测试及 JS 行为测试，覆盖下表负例 |
| D 集成与验收 | 两本书、两个 RP、一个分支和一个共享人物的临时样本 | 捕获模拟模型实际收到的消息，比较非目标文件，验证桌面与窄屏 |
| E 发布与维护 | 插件热更新、迁移报告、回滚演练、使用指南 | 独立临时数据真机验收并清理。只记录操作类型、延迟、冲突与拒绝计数，禁止记录正文、密钥和人物私注 |

| 编号 | 可复现动作 | 必须观察到的结果 |
|---|---|---|
| ISO-01 | 预置 5 张卡和 2 个世界观，新建空书生成总纲 | 无默认关联，出站消息中无任一共享资料标记 |
| ISO-02 | 甲固定、乙跟随、RP 自有会话，更新共享人物 | 甲保持旧值，乙仅允许字段更新，旧回合和正文不变 |
| ISO-03 | 让 RP A、RP B、分支和两书各自含唯一测试短语 | 检查实际模型请求、导出和缓存命中，非授权短语出现次数为 0 |
| ISO-04 | 第 9 章揭晓身世，按第 8 章开 RP，再将第 9 章前移 | 第 8 章视角看不到秘密，重排后受影响绑定进入复核 |
| ISO-05 | 预览后编辑共享卡、切换候选或撤销权限 | 采用失败，目标与来源文件均无额外写入，候选不得跨主体重放 |
| ISO-06 | 删除仍被跟随的角色或世界观，另测外部缺失文件 | 正常删除被拦截，外部缺失可见且不静默忽略，独立人物可继续使用 |
| ISO-07 | 指定 RP 一条回复导入甲书，再重试和撤销 | 仅一次提交，未选回复、另一书、源会话和共享卡保持不变 |
| ISO-08 | 旧版草稿保存、连续迁移、模拟提交中断与回退 | 不丢绑定、不重复复制、恢复后不出现部分导入，旧版本无法绕过权限 |

验收时使用合成标记和临时作品，不向真实用户会话写测试回合。自动化先检验模型输入与磁盘变化，再由作者评估人设一致性。发生跨作用域泄漏或错误回写立即停用联动入口，排查所有旁路后再恢复。
