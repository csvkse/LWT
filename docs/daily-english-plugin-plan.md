# 每日英语学习计划插件（`daily-english`）可行性设计方案

> 状态：可行性调研与方案设计（未实现，仅新增本文件）。范围：LWT `plugins/daily-english/`。文中凭据与地址均为占位符。
> 证据分级：**[F]** 已读源码/文档核实；**[H]** 假设/推断，实现前必须验证源码；**[T]** 本期目标，非已证实平台能力。

## 1. 结论摘要

- 建议做成一个 **常驻 Go 微服务插件**（`Resident` + `Http` + `subpath_proxy` + `platform_session` + 自带 `ui/`），而不是 OneShot 脚本、Serverless 函数或侧车。
- **首版只调用一个接口**。短文与三类题一次请求生成，浏览器本地朗读。全文涉及音频文件、上游 TTS、服务端语音引擎及其探测、配额和接口的内容均属可选扩展，不进首版。
- 插件自身调度，默认关闭，启用后按用户时区每日生成一篇。宿主调度仅作替代选项，避免双重触发。
- 服务端判分，提交前不返回答案。历史重测复用已保存题目，不再调用模型。
- 预计只新增独立插件目录。安装注册、热更及权限仍需按目标节点验证。
- 每个安装实例一个学习计划。多节点不会自动同步，相同计划仅在一个节点启用，以免重复计费。

## 2. 目标 / 非目标 / 约束

| 类别 | 内容 |
| :--- | :--- |
| 目标 | 每日定时/手动生成一篇英语短文；难度可调，至少 2 级（`A2`/`B1`，可扩展 `B2`）；给出**可计算**的生词比例（新词数 / 文本词元数，阈值与词表可配置，口径透明）；生成听力（短文 TTS）、完形/单词填空、阅读理解题；历史列表、回看、重测（同一篇换题序/隐藏答案再答）；纯 Web 控制台（移动端卡片 + 桌面端表格）。 |
| 非目标 | 不做口语评测/ASR；不做背单词 SRS 算法（仅留复习标记）；不做多用户账号体系（单站 `admin` 会话）；不接入第二个模型厂商协议；不做社区/分享；不改 LWT 宿主、插件平台、`ai-gateway`、调度器。 |
| 约束 | 仅新增 `plugins/daily-english/`；一插件一进程一端口；不碰容器级文件、Docker socket、宿主网络；凭据只来自插件状态目录 `secrets.json`（0600）或用户通过 UI 录入，**不读 `env/`、不读其他插件存储**；AI 不可用时必须优雅降级（模板短文 + 本地判分），不能白天空白。 |

## 3. 事实证据（源码路径）

| # | 事实 | 证据 |
| :--- | :--- | :--- |
| F1 | Manifest v3.1 支持 `Resident` + `profile`/`archetype`/`ingress`/`storage`/`probes`/`resources`；代码/数据分离，持久化进 `{stateDir}`（卷目录下的 state 子目录） | `docs/plugin-development-guide/01-architecture-and-manifest-spec.md:58-90,98-176` |
| F2a | 会话策略由宿主选择，Go 启动参数从环境展开状态目录 | WebHost 的 `Features/Plugins/Ingress/IngressAuthStrategies.cs` 中 `CanHandle`，Infrastructure 的 `Features/Plugins/Adapters/PluginStandardEnvBuilder.cs:82` 与 `GoRuntimeAdapter.cs:332-348`。另见下列端口示例 |
| F2 | `subpath_proxy` + `platform_session` 是既有插件控制台的标准接入方式 | `plugins/system-cleaner/plugin.json:24-63`、`plugins/notify-center/plugin.json:24-63`、`plugins/ai-gateway/plugin.json:23-68` |
| F3 | 已声明的端口示例；`18096` 为 ai-gateway，`18109` system-cleaner，`18110` remote-build，`18120` remote-transcode；`network.portConflictPolicy` 有 `strict`/`avoid` | 各 `plugins/*/plugin.json` 的 `network.port`；`docs/plugin-development-guide/08-control-plane-ports-metadata-projection-and-sub-1ms-routing.md:142` |
| F4 | 插件密钥约定：存数据卷 `secrets.json`（0600），桥接 spawn 时注入环境；**不**写进 manifest `Environment` | `docs/plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md:249,357,482,499` |
| F5 | 环境变量过滤细节待验，不作为密钥传递依据 | 参考 `docs/ai-gateway-assistant-plugin-feasibility-and-architecture-plan.md` |
| F6 | 宿主定时任务支持 `TargetBizType=2 PluginInvoke`，`PluginConfigJson` 存 `{PluginId, Method, Path, Payload, ContentType, AutoStart}`；调度器为 Quartz 内存型，启动时 `SyncAllAsync` 重建，`MisfirePolicy` 有 DoNothing/FireAndProceed；`ScheduleTask` 无时区字段 | `src/LinuxWebTool.Infrastructure/Shared/Persistence/Entities/ScheduleTask.cs:5-78`；`.../Scheduling/Adapters/IScheduleManager.cs:4-25`；`.../ScheduledCommandJob.cs:76-79,245-301` |
| F7 | `ai-gateway` 数据面显式处理 `/v1/chat/completions`，未发现 `audio/speech` 或 TTS 路由；仅 `/v1/chat/completions` 确认 | `plugins/ai-gateway/internal/proxy/proxy.go:1550,1693`；`internal/protocol/canonical.go:518`；全文搜索 `speech|tts` 无命中 |
| F8 | Go 版本参考，不能据此推断依赖数量 | `plugins/ai-gateway/go.mod:3` 声明 go 1.24 |
| F9 | `ui/` 为纯原生静态页，随插件二进制/目录热更 | `docs/plugin-development-guide/15-orca-plugin-research-build-and-lessons.md:41-50` |

### 3.1 关键假设（待实现前验证）

- [H1] 插件进程被 Supervisor 重启后，状态目录文件仍在；单实例（不会同时跑两个同名插件）。
- [H2] 端口 `18121` 未被任何节点/宿主占用，且 `strict` 冲突策略会把冲突暴露而非静默换端口。实现前跑一次全端口探测；保守做法是用 `portConflictPolicy: "avoid"` + 允许平台分配，并把真实端口写入 `LWT_PLUGIN_PORT`（F3）。
- [H3] 宿主代理对子路径请求体大小/超时足够常规 REST（预设 < 1MB），音频静态文件（每篇 0.3–1.5MB）经 `subpath_proxy` 可正常流式返回；若被缓冲限制，改为 `GET /api/.../audio` 分块或返回 `audio/mpeg` 直链并做 Range 支持。
- [H4] 本地英语音色随设备变化，首版必须实测可用性。
- [H5] “可计算生词比例”需要一个词表：离线用内置分级词表（如 NGSL/AWL 或自备 CEFR 词表，许可证需核对），在线可选用 LLM 标注但必须由服务端按确定性公式统计。**不允许**直接采用模型自报的百分比。
- [H6] 同一端点的 `audio/speech` 在部分兼容网关并不存在；必须探测能力并在失败时降级，不得当作主路径硬依赖。

## 4. 方案对比

### 4.1 平台内实现形态

| 方案 | 做法 | 结论 |
| :--- | :--- | :--- |
| **A. Resident Go 插件（推荐）** | 单进程自带定时、SQLite/JSON 存储、HTTP API、静态 UI；`subpath_proxy` | ✅ 复用 F1–F4/F9；预计无需宿主改动；定时/幂等/状态自洽；可单插件热更与回滚 |
| B. Serverless 微函数 | 每次请求跑一函数 | ❌ 无状态；定时要外部触发；音频/历史存储需另建；冷启动 + 生文耗时长 |
| C. OneShot + 宿主 `ScheduleTask` | Cron 调插件生成 | ⚠️ 可作兜底。宿主 Cron 无时区（F6）、重启补跑语义粗粒度；判分/重测仍需常驻 API，等于 A 的子集 |
| D. 侧车容器 | 独立镜像 | ❌ 见指南六痛点（凭据/网络/双状态机/脱离热更）；本插件无重依赖，无必要 |
| E. 复用 `ai-gateway` 渠道 | 不存 key，借用网关 | ⚠️ 可选第二阶段：仅把 `base_url` 指向 `https://gateway.example.com/v1` 并用其客户端 Key；但网关无 `audio/speech`（F7），且把插件可用性耦合到网关生命周期；MVP 不复用 |

### 4.2 主流开源组件/库取舍（KISS）

| 能力 | 候选 | 取舍 |
| :--- | :--- | :--- |
| HTTP/调度 | Go `net/http` + `time.Timer`/`robfig/cron/v3` | ✅ 轻量。**不引入** Quartz/Redis/队列；进程内一个串行 worker + 持久化 job 表足够（单用户日更 1–3 篇） |
| 存储 | 纯 JSON 文件（每日一档 + 原子写） vs SQLite（`modernc.org/sqlite` 纯 Go） vs `enableKv` | MVP：JSON 文件 + `atomic-fs` 风格写（临时文件 + fsync + rename）；理由：数据量小（一年 ~365 档），备份=拷目录，零 CGO。若历史/重测查询变复杂再迁 SQLite（保留导出）。`enableKv` 不可靠承载题目与答案（[H] 需查 KV 语义） |
| 中文分词/生词 | 英语按空白/正则分词即可（`unicode.IsLetter` + 缩写/连字符规则） | ✅ 无需 NLP 库；词形归并用小型规则（复数/时态）+ 可选词表 `lemma` 字段，**不引入** spaCy/NLTK 运行时 |
| 词表 | 内置 CEFR/NGSL 分级词表（静态文本，许可待核） | ✅ 让比例可复算。若体积敏感，压缩词表约数百 KB 可接受 |
| TTS | Piper / espeak-ng 本地 vs 端点 `audio/speech` vs 浏览器 `speechSynthesis` | 首版本地浏览器。若另行批准音频扩展，候选：端点（若支持）→ 本地 Piper（可选安装，需模型体积评估）→ 前端朗读并标“无音频”；**不引入** Python TTS 栈 |
| 前端 | 原生 ESM + CSS 变量，复用移动端卡片降级与 `EmptyState` 习惯 | ✅ 遵循第 9 节规范；不引 npm 构建 |
| 题库格式 | 生成即固定 JSON Schema（`short_text`/`mcq`/`cloze`），服务端校验 | ✅ 不信任模型输出，结构不合法即重试/降级 |

## 5. 总体架构与流程

```
Browser (plugin UI, subpath)         LWT host (ingress, platform_session)
        │  fetch ./api/...                      │
        ▼                                       ▼
┌──────────────────────── plugins/daily-english (127.0.0.1:{port}) ───────────────────────┐
│ HTTP API ── AuthGuard(平台会话，直连防护待验) ── handlers                                   │
│   ├─ Planner/Service: 生成编排（幂等锁、模板降级、Schema 校验、判分）                     │
│   ├─ Scheduler (in-proc tick 30s, 本地时区) ──► 触发同一 Service                          │
│   ├─ TopicBank (静态主题池，避免每天重复)                                                  │
│   ├─ Wordlist (分级词表) + LexStats (生词比例/词数/可读性)                                 │
│   ├─ LLMClient (唯一外部依赖: base_url + api_key; /v1/chat/completions; 可选 audio/speech) │
│   └─ Store: {stateDir}/config.json, secrets.json(0600), plans/, days/YYYY-MM-DD.json,    │
│             answers/, media/, jobs.json, logs/                                            │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

### 5.1 每日生成流程

```mermaid
sequenceDiagram
  participant S as Scheduler(或 POST /api/days/generate)
  participant St as Store
  participant L as LLM端点
  participant T as 浏览器
  S->>St: 抢锁 lock(job, planId+date) （文件锁/进程内 mutex）
  S->>St: 读取该日 plan 状态；已是 ready 则直接返回（幂等）
  S->>St: 选主题(避开近7天) + 难度 + 目标词表
  S->>L: chat/completions(短文+题+答案，JSON Schema)
  L-->>S: JSON（超时/失败/不合规 → 重试1次 → 模板降级）
  S->>S: 校验 Schema、长度、难度；计算生词比例(服务端)
  S->>St: 先原子写私有答案，再以每日文件为提交标志；jobs 可重建
  S-->>S: 释放锁
  T->>St: 经插件 API 获取练习
  T->>T: 点击后本地合成听力
```

手动生成：`POST /api/days/generate {date?, level?, topic?}` 走同一 Service；若当日已存在 返回已有草稿/成品。

### 5.2 定时触发与并发

- **进程内定时器**：每 30s 检查一次 `now >= next_run_local(plan.schedule, plan.timezone)`，到点写入一次触发；`plan.timezone` 缺省取 `TZ` 环境或显式配置（`IANA` 名）。
- **重启补齐**：启动时读 `last_generated_date`，若今天尚未生成且已过计划时间（且 `catchUp=true`），立即触发一次（最多补 1 次，不追历史多天）。
- **严格幂等**：同 `(plan_id, date)` 只会有一个成品；唯一键即存储路径 `days/<date>.json` + 状态枚举 `pending|generating|ready|failed`。重复点击/重启/宿主补跑只保证成品唯一。上游成功后落盘前宕机仍可能重复计费。失败日停止自动触发，仅允许手动重试。夏令时跳过的时刻按当日首个超过计划时间的巡检补齐。
- **并发控制**：单进程全局 `generate` 信号量为 1（避免同时打多个 LLM 请求与 TTS）；手动请求遇忙返回 `409 {busy:true, day}` ，不排队。
- **防重复“每日”**：日期按 `plan.timezone` 取本地日历日，不按 UTC。
- **与宿主调度共存**：如管理员另建 `ScheduleTask(PluginInvoke → POST /api/days/generate {source:"host"})`，因幂等不会重复生成；文档明确“二选一，插件内默认为主”。

### 5.3 难度与“可计算生词比例”

- 难度级别：`A2`（约 60–100 词，简单句为主）、`B1`（100–160 词，少量从句）；暂定产品 1 级=A2、2 级=B1，不等同考试等级。newRatioMax 可设 0–0.30，按未舍入值比较。配置可加 `B2`。级别影响：提示词约束、词表分层、最大生词比例上限、题量。
- **生词定义（确定性）**：文本经 tokenize（小写、去标点、保留连字符/撇号规则）→ 词形还原（规则表 + 词表自带 lemma）→ 不属于“已知词表（本级及以下）”的词元计为 `new`。也支持“**计划词表**”：用户把若干词加入学习清单，短文中命中这些词的词元计为 `target_hit`。
- **公式**：`new_token_ratio = new_token_count / total_token_count`；`unique_new_ratio = unique_new / unique_total`。精度两位小数。服务端计算并存储 `{tokens, unique, new_tokens, ratio, target_hits[], method:"lex-v1", wordlist_version}`，UI 明示口径。**不采用**模型自报数值。
- 生成后若比例超过该级上限（如 A2 > 8%），先重试一次（调词表提示），仍超标则保留但打 `quality_warn:"new_ratio_exceeds"` 并在 UI 提示，不阻塞当日内容。

### 5.4 单一 OpenAI 依赖：区分“单端点”与“单凭据”

设计成两个独立配置对象，UI 分开显示与校验：

| 配置 | 字段（示例） | 说明 |
| :--- | :--- | :--- |
| 端点 `endpoint` | `base_url`（如 `https://api.example.com/v1`）、`chat_model`、`tts_model?`、`tts_voice?`、`timeout_sec`、`max_retries` | 决定“发到哪、用哪个模型”。可指向官方、代理或本机 `ai-gateway`（仅 chat 语义时） |
| 凭据 `credential` | `api_key`（仅存 `secrets.json`，API 永不回显，仅 `hasKey/maskedTail`）、`updated_at` | 决定“以谁的身份”。更换凭据不动端点；更换基址即解绑旧凭据，需重新输入 |

- 首版固定调用 `POST {base_url}/chat/completions`，基址已含 /v1。发送 model、messages、stream=false，解析 choices[0].message.content 内单个 JSON 对象。兼容端不支持结构化输出时仍做相同本地校验。限制响应 256 KiB、单次 45 秒、总计 95 秒，含纠偏最多两次调用。拒绝截断、重复题号、选项不足、答案越界、空白位置无法匹配原文或缺题。默认每类两题，阅读题附原文段落依据，语义正确性仍需抽检。
- 首版听力在用户点击后用 speechSynthesis 选择 localService=true 的英语音色，监听 voiceschanged、播放错误与结束。隐藏原文，支持重播、离开即取消。没有本地音色时提示换设备，听力记未测并单列完成度，不折算为满分。该路径不能保证跨设备同音色或提供下载。必须保存音频时需另行确认允许第二条 API 路径或部署本地引擎。不得自动探测上游语音。
- 请求头 `Authorization: Bearer <api_key>`；`base_url` 校验只允许 `https`，拒绝 userinfo/query/fragment。
- **凭据隔离**：凭据只属于本插件状态目录，不读取 `env/.env.*`、不读 `ai-gateway` 的库；若未来复用网关，走显式填写 `base_url=https://gateway.example.com/v1` + 网关客户端 Key，不共享内部密钥文件。
- 出站代理：只对配置的 host 发起请求；不跟随重定向到其他 host（或仅同 host）；关闭 `http.Client` 的自动重定向；`ProxyFromEnvironment` 按需但需在文档说明。

### 5.5 题型与判分（防泄题）

生成数据统一结构：`artifact_v`、`id`、`date`、`level`、`topic`、`title`、`passage`（分段）、`vocab[]`（词、音标/释义、是否目标词）、`media.audio`（状态）、`questions[]`、`answers_private`（**仅服务端**）。

| 题型 | 对用户返回 | 服务端保存 | 判分 |
| :--- | :--- | :--- | :--- |
| 听力单选 `listening_mcq` | 题目 + 选项 + 音频引用；**不**带选项字母答案 | `answer_index` | 比对索引 |
| 完形/单词填空 `cloze` | 空格句（每空给首字母或词库乱序 `bank[]`，bank 按固定 hash 洗牌） | `blanks[].answer` + `accept[]` 可接受变体 | 规范化（小写、去标点、词形规则不自动放宽，只接受 `accept[]`）后比对 |
| 阅读理解 `reading_mcq` / `reading_short` | 问题 + 选项/输入框 | 索引 / 参考答案关键词 | `mcq` 索引比对；`short` 关键词覆盖 ≥ 阈值 + 长度约束，返回 `needs_review` 标记供用户自评 |
| 重测 | 同一短文生成 `attempt_id`，默认**重新洗牌题序与选项顺序**，可隐藏/显示上次结果 | `attempts[]`（评分、耗时、用时、是否重测） | 同一判分函数；不把上次对错混入本次题目 |

- 新测与重测均先创建 attemptId，固化题序及选项映射，提交前只返回公开字段，提交后才显示本次正确项和解析。历史回顾可读原文，听力和填空界面先隐藏全文。这是自测，浏览器合成需要文本，无法阻止查看网络数据。
- 日志脱敏：不记录 `Authorization`、正文全文或 `api_key`；错误仅记状态码与截断摘要。

### 5.6 API 契约（插件内，前缀为 ingress 子路径 `./api/...`）

| 方法/路径 | 请求（要点） | 响应（要点） |
| :--- | :--- | :--- |
| `GET /api/health` | – | `{ok, version, scheduler:{next_run_at}, llm:{configured}, tts:{mode}}` |
| `GET /api/settings` | – | `{level, plan:{enabled,time,timezone,level,newRatioMax,catchUp}, endpoint:{base_url(脱敏),chat_model,tts_mode}, credential:{hasKey,maskedTail}, wordlistVersion}` |
| `PUT /api/settings` | 上述可写子集 | 同 GET；校验 base_url/时区/时间格式 |
| `PUT /api/credential` | `{apiKey}` | `{hasKey:true, maskedTail}`；空串表示清除 |
| `POST /api/settings/test` | 仅已保存配置 | `{chat:{ok,latency_ms,error?}}`；不允许临时地址携带旧密钥 |
| `GET /api/days?from=&to=` | 分页 | `[{date,level,status,title,newTokenRatio,attempt:{best,count}|null}]` |
| `POST /api/days/generate` | `{date?, level?, topic?, }` | `202 {date,status:"generating",jobId}` 或 `200 {date,status:"ready"}`（幂等）；忙 `409` |
| `GET /api/days/{date}` | – | 用户视图：`passage,vocab,questions(无答案),media,meta,jobStatus` |
| `POST /api/days/{date}/submit` | `{attemptId,answers:{[qid]:value}}` | 同一提交返回原成绩，冲突返回 409。保存时间、答案、分项及总分，追加独立记录，旧成绩不变 |
| `GET /api/days/{date}/attempts` | – | 历史成绩（不含明文答案） |
| `GET /api/days/{date}/audio` | – | `audio/mpeg`（支持 `Range`），无音频 `404 {reason}` |
| `POST /api/days/{date}/retest` | `{reshuffle:true, hidePrevious:true}` | `{attemptId, order:[qid], optionPerm?:server-mapped}` |
| `DELETE /api/days/{date}` | – | 软删除（`deleted_at`），默认保留原始文件供审计/回退 |
| `GET /api/events`（可选 SSE） | – | 生成状态推送；MVP 可仅轮询 |

**存储形态**（示例，非最终字段名全部）：

```jsonc
// days/2026-12-24.json（用户可见部分）
{ "id":"d_20261224", "date":"2026-12-24", "level":"B1", "status":"ready",
  "passage":[{"id":"p1","text":"..."}], "vocab":[{"w":"...","lemma":"...","target":false}],
  "media":{"audio":{"kind":"mpeg","bytes":512000,"duration":82,"source":"upstream|local|none"}},
  "lex":{"tokens":128,"unique":91,"newTokens":10,"newRatio":0.078,"method":"lex-v1","wordlist":"cefr-stub-0"},
  "questions":[{"id":"q1","type":"listening_mcq","text":"...","options":[{"id":"A","text":"..."}]}],
  "quality":{"warn":[]}, "generatedBy":{"model":"...","source":"llm|template","latencyMs":1234} }
// answers/2026-12-24.private.json（永不下发）
{ "dayId":"d_20261224", "answers":{"q1":{"answerIndex":2,"accept":["..."],"explain":"..."}},
  "artifact":"d_20261224" }
```

## 6. 交叉影响排查（重点）

| 风险域 | 具体风险 | 规避设计 | 验证 |
| :--- | :--- | :--- | :--- |
| **端口** | 与 `18096`/`18109`/`18110`/`18120` 或未来插件撞车；宿主以 `--net=host` 运行，端口是全机共享 | 选未占用段（预选 `18121`，实现前全仓 grep + 运行时探测）；`portConflictPolicy:"strict"` 使冲突显性化（若选 `avoid` 需接受平台换端口并只经 `{port}` 使用）；只监听 `127.0.0.1:{port}`，不额外开数据面端口；不改宿主端口池 | 启动时 `netstat/ss` 确认；`plugin.json` 静态校验 |
| **权限** | 需要出站 HTTPS 到任意用户配置的模型域名（不能白名单死）；写状态目录；执行本地 TTS 子进程 | 逻辑权限需求（具体清单字段待核）仅 `network:listen`, `network:egress`, `filesystem:read/write`（限 `{stateDir}`）；不请求 Docker socket、不挂宿主、systemd 无关；本地 TTS 仅在用户开通后以固定参数 `exec`（不经 shell），超时杀进程；UI 全部走平台会话鉴权，无匿名写接口 | 审计 manifest `permissions`；代码检索 `exec.Command` 仅一处且参数常量 |
| **凭据** | 环境变量被清洗器丢弃/泄露到日志/回显到 UI/被同容器其他插件读到 | 唯一存放 `{stateDir}/secrets.json` 0600；`chmod 0600` 后写；API 永不返回明文；日志脱敏；不读 `env/`、不读别的插件目录；不写进 `plugin.json environment`；错误信息不回显 Authorization；DB/JSON 导出默认排除 secrets | 单测扫描响应与日志无 key；文件权限断言 |
| **调度** | 与宿主 `ScheduleTask` 重复触发；进程重启后漏跑或同一天跑两篇；时区错位导致“昨天/今天” | 插件内默认定时 + `(planId,date)` 幂等；宿主任务若存在也只是再调一次幂等接口；`date` 由 `plan.timezone` 派生；启动补跑最多 1 次；错过多天不批量烧 token（`catchUpMaxDays=1`）；无时区字段的宿主 Cron 不建议作为主方案 | 单测：同一日期重复触发只产出 1 篇；跨时区/跨午夜用例；重启两次只补 1 次 |
| **并发** | 双击生成、定时与手动撞车、判分与重测交错、TTS 子进程堆积 | 进程内单飞锁（channel size 1）+ 幂等文件；提交判分在 `attemptId` 上 CAS 式追加；TTS 用带超时的唯一任务槽；已有成品不覆盖 | race 测试 `go test -race`；并发 10 个 generate 仅 1 次上游调用 |
| **持久化** | 写一半进程被杀留下损坏 JSON；音频撑爆磁盘；升级格式不兼容 | 临时文件 + `fsync` + `rename`；每次读带 `artifact_v`，未知版本只读降级；`media/` 独立保留策略（默认 30 天 / 总量上限 500MB，LRU 清理且不删当日）；`days/` 单文件损坏只影响一天，不阻塞调度；MVP 无迁移问题，格式变更提供 `migrate` 只增不改 | 断电模拟（kill -9 后重启）；损坏文件用例；配额用例 |
| **更新/热更** | 热更二进制替换时正在生成；新版本改 JSON 结构导致旧历史读不出 | 状态全在 `{stateDir}`，与代码分离（F1）；生成中进程退出由幂等与 `generating` 超时（如 5 分钟）自动转 `failed` 可重试；版本迭代遵循“只加字段”；UI 静态资源随插件目录 | 热更中途 kill 后重跑；旧版文件读取兼容测试 |
| **AI 网关/其他插件** | 若用户把 `base_url` 指向 `网关实际数据面地址（勿推断为控制端口）`，网关停则本站停；网关无 TTS（F7） | 文档明确“直连上游为默认，网关为可选”；`/api/settings/test` 明确报错；网关不可用触发降级（模板/上缓存）而不是死循环重试 | 断网/坏端点用例 |
| **前端** | 子路径下绝对路径 `/api` 失效；答案出现在 DOM/源响应；移动端宽表格溢出 | 全部相对路径（`./api/...` 或从 `location` 推导基路径，遵循第 2 册子路径约定）；服务端永不发答案；移动端卡片降级；遵循第 9 节令牌与 `EmptyState` | 浏览器 `#/plugins` 进入后断链检查；DevTools 网络响应审计 |

## 7. 故障恢复、性能、安全、成本

### 7.1 故障与降级矩阵

| 故障 | 检测 | 行为 |
| :--- | :--- | :--- |
| 未配置 key/端点不可达 | `/api/settings` + 请求错误 | 定时任务记 `failed(no_credentials)` 不刷重试；UI 顶部引导；手动生成返回明确错误 |
| LLM 超时/429/5xx/非 JSON | 客户端超时 + Schema 校验 | 指数退避重试 1 次（仅 5xx/429 且总耗时预算内）；仍失败 → **模板短文**（内置 3–5 篇/级 + 自动抽题，标 `source:"template"` 并提示可稍后重生成）；不把半成品落为 `ready` |
| TTS 失败/无能力 | 首次探测 + 单次失败 | 音频状态 `none`，正文与题照常；UI 用 `speechSynthesis` 按钮兜底并标注 |
| 进程被杀在 `generating` | 启动扫描 + `generating` 超时 | 转 `failed(retryable)`，可选自动重试 1 次；历史/设置毫发无损 |
| 磁盘满/写失败 | 写错误 | 当日标 `failed(io)`，保留上一个好文件；不允许部分覆盖（原子写保证） |
| 单篇 JSON 损坏 | 解析失败 | 该日归档为 `.corrupt`，不影响其他天与调度 |
| 时钟/时区跳变 | 定时器每次重新计算 `next_run` | 不存绝对“下次时间”做累加；每次由 `now` 与 `time+timezone` 推导；回拨不重复生成（幂等） |

### 7.2 性能预算（估算，需实测）

- 生成一篇：1 次 chat 调用（输出约 500–900 tokens，权重 tiny）+ 可选 1 次 TTS（约 500KB–1.5MB）。跑在后台 goroutine，不占 HTTP 请求生命周期；UI 轮询/SSE。
- 内存：常驻 < 40MB（Go）、词表约数 MB 一次性加载或 mmap；并发上限 1 个生成、判分纯内存微秒级。
- 资源 `limits` 建议：`cpu 300m / memory 128Mi / pids 20`（如需本地 TTS 子进程 pids 略增）。这些是建议值，是否足够以实测为准。
- 历史：一年 365 个 JSON（每个 < 20KB）~ 7MB；媒体按保留策略封顶。

### 7.3 安全

- 鉴权：依赖 ingress 的 `platform_session`；插件内对写接口做二次防御（仅接受来自环回/经平台代理的请求，若可获取远端地址则校验；若不可靠，至少校验自定义 CSRF 头并阻止 `Origin` 跨站）。[H] 具体头由 ingress 传递，实现前在真实环境抓一次请求确认。
- 提示词注入：短文/题由模型生成且不含用户自由文本字段（主题来自受控枚举，难度枚举）；用户自定义主题若开放，作为纯文本转义拼接并限制长度。UI 渲染一律 `textContent`/转义，禁用 `innerHTML` 注入模型文本。
- 出站限制在实际拨号时检查解析结果，拒绝私网、回环、链路本地及元数据地址，禁止跳转。未来内部网关需单独批准精确地址。
- 凭据与隐私：短文不发送任何用户数据到模型（仅主题/难度/词表方向）；错误上报不含 key。

### 7.4 成本

| 项 | 粗估（量级，非报价） |
| :--- | :--- |
| daily chat | 每日 1 次，月约 30 次；按 1k 输入/1k 输出级别计，月成本很低（几美分到几毛人民币量级，取决于模型；以实际计费为准） |
| TTS | 音频是主要成本/体积项；默认仅在用户开启 `upstream` 或本地引擎时生成；可设“仅工作日/仅当音频缺失”；单篇时长约 60–100 秒 |
| 重测 | 仅洗牌，不调用模型（零成本）；“换一批题”才调用（可限每日 1 次） |
| 兜底 | 模板生成零成本；断网日不反复重试烧钱（失败即止） |

## 8. 分期实施

| 阶段 | 交付 | 可独立验收 |
| :--- | :--- | :--- |
| **P0 骨架** | `plugin.json`（Resident/Http/18121 候选/subpath_proxy/session/storage）、Go 服务骨架、端口/健康、`UI` 空壳、状态目录结构 | 插件可装、可起、入口可达、健康返回 |
| **P1 内容与判分（核心）** | 设置/凭据、端点测试、手动生成、Schema 校验、生词比例（词表+公式）、题型与判分（服务端答案）、单日 JSON 存储、历史列表 | 手动生成一篇→读→提交→判分→次日仍可查；返回体无答案 |
| **P2 定时与稳健** | 进程内调度、时区、幂等、重启补跑、并发锁、模板降级、重测/洗牌、保留策略 | 假时钟单测 + 重启用例 + 坏端点降级 |
| **P3 听力与交付** | 本地英语朗读、重播、取消、未测标识 | 桌面与移动端实测，禁网仍能播放已加载文本，无本地音色不调用外部服务 |
| **P4 打磨** | 移动端卡片、无障碍、通知中心联动（可选）、可选 `envRefs`/网关复用文档 | 真机/窄屏、浏览器无 pageerror |

每阶段结束跑：`go test ./...`（含 `-race`）、插件热更、浏览器从 `#/plugins` 进入的端到端验收。

## 9. 执行前待验证清单（[H] 项）

1. 端口 `18121`（及候选）在全仓/目标容器真实空闲；`strict` vs `avoid` 对热更后重新分配的影响。
2. ingress 对子路径请求的请求体限制、超时、`Range`/大响应缓冲行为（决定音频按文件还是分块）。
3. 实现语言/目录中 `PluginEnvironmentSanitizer` 的确切变量白名单行为（F5 行号）；插件自身从 `secrets.json` 读 key，不依赖 env，因此即便不清洗也无影响——需确认没有默认注入冲突变量名。
4. 宿主 `ScheduleTask.PluginInvoke` 的路径拼接与超时（`ScheduledCommandJob.cs:285-330` 附近）若做可选集成需实测。
5. 环境是否已装 `piper`/`espeak-ng`；未装时预算与体积是否值得内置模型。
6. 分级词表的许可证与体积；是否需要用户自备词表路径。
7. 平台 `storage.enableKv` 的语义（是否跨卷、是否可存私密答案）；结论若不可靠则坚持文件存储。
8. 单用户/多管理员会话模型下是否需要按用户隔离数据（当前假设单管理员）。

## 10. 验收脚本思路（可测）

- **单元**：tokenize/lemma/比例公式金标用例；Schema 校验与降级；判分规范化；选项洗牌映射；幂等（同日重复生成仅 1 次上游调用）；状态机 `pending→generating→ready|failed`；音频状态；文件原子写损坏恢复。
- **完整旅程**：模拟 07:30 同时点击生成，正常上游只收到一次 chat，零 speech 请求。100 词中 8 次表外命中（含重复）在 8% 上限通过，9 次触发纠偏。首测 4/6，重测 6/6，重启后历史保留两次记录，重测零模型调用。
- **发布门禁**：按项目 UI-03 验证挂载路径、刷新深链、会话失效、窄屏、控制台错误。以假密钥验证切换域名后不能发送旧密钥，未登录写入被拒。若同容器非可信进程能直连写接口，须先落实可验证的代理身份或隔离，否则不发布。
- **契约**：`GET /api/days/{date}` 响应递归扫描不含 `answer|answer_index|accept`；提交前无答案、提交后有解析；更新凭据后 GET 不回显 key；`PUT` 拒绝非法 `base_url`/时区。
- **时序**：假时钟跨时区午夜；`catchUp` 只补一次；生成中 kill 后重启可恢复；并发 10 请求只 1 次生成。
- **集成**：mock OpenAI 服务（正常/超时/429/非 JSON/无 TTS/只有 TTS）六场景；无 key 场景；`ai-gateway` 作为 base_url 场景。
- **真机/浏览器**：从 `#/plugins` 进入（子路径），生成→试听→作答→判分→重测→历史；窄屏卡片；Console 无 `pageerror`；请求 URL 均为子路径相对路径。

## 11. 回退方案

- **代码回退**：插件为独立目录与单二进制；回退 = 恢复上一版二进制/目录并 `POST /api/Plugins/daily-english/Restart`（或标准插件热更流程），0 容器重建。
- **停用**：先关闭计划 `enabled=false` 停止后续调用，再 `Stop` 插件；已生成历史留在 `{stateDir}`，重新启用可直接读。
- **数据兼容**：历史 JSON 采用只增字段 + `artifact_v`；旧版二进制忽略新字段；若未来引入 SQLite，保留“从 JSON 导入”的只读通道，回退时导出 JSON。
- **无宿主耦合**：因不修改宿主 C#、调度器或端口池，回退不涉及宿主回滚；唯一宿主侧残留（若曾手工创建 `ScheduleTask`）单独删除即可。
- **清理**：`DELETE /api/days/{date}` 软删除；彻底清理由管理员删状态目录子项，文档给出路径（不执行自动递归删除）。

## 12. 风险登记（摘要）

| 风险 | 级别 | 缓解 |
| :--- | :--- | :--- |
| 端口冲突或子路径代理对音频大响应不支持 | 中 | 先探测；候选端口；音频改分块/升级 `Range`；最坏无音频降级 |
| 生词比例口径争议 | 中 | 固定词表版本 + 公开公式 + 服务端计算 + UI 展示口径；用户可换词表 |
| 模型输出不稳定导致题不可答 | 中 | 强 Schema + 校验（每空唯一、选项不重复、答案在文中可证）+ 重试 + 模板降级 + 人工“重新生成” |
| 定时与宿主重复/时区错位 | 中 | 幂等键 + 本地时区 + 宿主 Cron 非主方案 |
| 音频成本/体积 | 低-中 | 默认关闭上游 TTS；本地引擎可选；保留策略与配额 |
| 越权/泄题 | 中 | 服务端分表、响应审计单测、平台会话 + CSRF 头、模型文本转义 |
| 跨插件耦合（若接网关） | 低 | 默认直连；网关仅可选，不让其成为单点 |
