# LWT ui-assistant / story-studio 根治优化、pfd71 热更新与 10 轮实服验收（Prefix Cache 0% → 96%）经验书与共性门禁

> **增量批次（2026-12-30 二批，merge 入本文而非另起文件）**：ui-assistant 收口（SSE `tool_request` 自动回执 + `GET /api/traces`，pfd71 10/10、1m07s、compactOk/recallOk 均 true、ai-gateway 前缀缓存命中 82% = 43008/52717）与三处大切片内存暂存上限控制（Spill-to-Handle + `MaxTotalBytes`/`MaxEntryBytes`/条目数与 TTL 淘汰；story-studio `read_chapter` 热路径接线；`MobileTool/AiToolOutputSpillStore.cs` 跨仓对照）。共性与门禁按根因合并入下文对应小节：新增问题 8（句柄存储自身无上限）、技巧 16–21、门禁 6–10。

- **日期**：2026-12-30
- **模板**：`engineering/experience-and-gates@20261223-002`（merge 策略；项目复盘写入 `docs/`，注册 auto）
- **目标仓库**：`/data/lwt/works/csharp/web/WebToolForLinux`
- **覆盖插件**：`plugins/ui-assistant`（Go 原生常驻）、`plugins/story-studio`（Go 原生常驻，含统一创作助手与角色扮演 RP 双渠道）、`plugins/ai-gateway`（日志落盘 / 链路串联）
- **证据来源**：`docs/2026-12-29-lwt-ai-assistant-and-story-studio-optimization-plan.md`、`plugins/story-studio/internal/service/assistant.go`、`plugins/story-studio/internal/context/prefix_cache_opt.go` + `internal/context/pipeline.go`（`AssembleRoleplay`）、`plugins/story-studio/internal/llm/client.go`（`WithTraceID`）、`plugins/ai-gateway/internal/store/store.go` + `internal/proxy/proxy.go`（`LogEntry.TraceID`）、`scripts/verify/verify-story-studio-rp-10rounds.mjs`、`plugins/ui-assistant/internal/agent/runtime_opt.go`、`plugins/ui-assistant/internal/agent/agent.go`、`plugins/ui-assistant/internal/server/server.go`、`plugins/ai-gateway/internal/proxy/proxy.go` + `internal/store/store.go`、`scripts/verify/verify-{ui-assistant,story-studio}-10rounds.mjs`、`scripts/hot-update-plugin.mjs`，以及 pfd71 实服 `ai-gateway /api/logs` 的 cacheRead 采集数据（本会话记录）。
- **同因合并结论**：两个插件、三代脚本的**同一个根因**是「把历史消息数组当作可丢弃的滑动窗口 / 把多轮揉成一条字符串」——它同时造成 Prefix Cache 失效（成本）、上下文截断（功能）、以及无法验证（验收脚本只测 HTTP 200）。因此本经验书只围绕该根因写一次，门禁也只针对该机制写一次。

---

## 一、分析与处理流程

1. **核对环境、版本、产物与实例**
   - 先确认改动落在哪个「实例」：源码 → 构建产物 → 热更新 → 实服进程，四者不同步时的症状与代码 bug 完全一样（表现为「改了没生效」）。`scripts/hot-update-plugin.mjs` 是零停机替换产物的入口，改代码后必须走它再验收。
   - 记录版本锚点：Go 工具链版本、插件二进制时间戳、pfd71 上 ai-gateway 的日志窗口起止时间。验收数据必须能对上窗口，否则 cacheRead 归因无效。
2. **安全只读复现**
   - 先用只读接口取证：`ai-gateway /api/logs`（含 `cacheRead` / `cacheWrite` / `inputTokens`）是唯一可信的 Prefix Cache 观测面；不要用「感觉变快了」当证据。
   - 用 `scripts/verify/verify-*-10rounds.mjs --target pfd71`（自动登录、实时进度）跑 10 轮，产出 JSON 归档到 `artifacts/`，作为对照基线。
3. **从入口追到首次偏离**（本任务的实际路径）
   - 入口：`story-studio` 的 `Service.AssistantTurn*` → 组装 `[]provider.Message` → LLM 请求。
   - 第一次偏离：`assistant.go` 中 `maxHist := max(..., 8)` 后 `msgs = msgs[len(msgs)-maxHist:]` —— **在数组头部踢消息**。第 2 轮起前缀即变化，Anthropic Prompt Caching 的 `cache_control` 断点全部落空。
   - 第二次偏离（同因异症）：历史对话被揉成单条 `user` 字符串，动态工作区资料与历史混排，即使不截断，前缀也每轮不同。
   - 第三次偏离（观测缺口）：验收脚本只断言 HTTP 成功，不采集 cacheRead，因此前两代问题「10/10 通过」却零缓存命中。
   - **第四次偏离（同因异入口，本轮）**：统一创作助手修好后，**角色扮演 RP 渠道**仍有同一根因的两个变体——`pipeline.go` 的 `last 8 turns` 头部滑动窗口截断，以及每轮动态触发的 Lorebook 世界书条目被 `sys.WriteString` 写进 `system`。二者与助手侧是**同一个根因**（前缀不稳定 + 静默丢历史），但位于不同入口（`AssembleRoleplay` vs `assistant.go`），且共用同一内核（`prefix_cache_opt.go` 的 `BuildAppendOnlyMessages` / `AppendDynamicTail`）。
   - **第五次偏离（归因缺口，本轮）**：`ai-gateway /api/logs` 的 cacheRead 无法归属到具体验收会话，并发下只能按时间窗口猜。修复：`story-studio/internal/llm/client.go` 的 `WithTraceID` 透传 `X-LWT-Trace-Id` → `ai-gateway` 的 `proxy/proxy.go` 读头 → `store.LogEntry.traceId` 落盘 → 验收脚本按 `l.traceId === sessionId` 精确归因。
   - **第六次偏离（机制缺省，本批；三处同根）**：Spill-to-Handle 方向正确，但**存储容量闸门只做了「条数」一维**——ui-assistant `SpillStore` 只有 32 条/2MiB，无总字节预算（`DefaultSpillMaxTotal` 常量存在却未从构造路径透传）；story-studio `ChapterSpillStore` 连条数都无上限，且 TTL 只在惰性读时校验、不清理，过期条目白占内存；C# `MobileTool/AiToolOutputSpillStore.cs` 同形。结果：把问题从「上下文超限」平移成「常驻内存无界增长」。
   - **第七次偏离（验收侧机制缺省，本批）**：引擎开启工具调用后，headless 验收脚本没有浏览器角色，`tool_request` 无人回执，每轮单调阻塞至 120s 超时；`GET /api/traces` 已暴露但脚本未用。修复：脚本订阅 `GET /api/sessions/{id}/events?clientId=…`，收到 `event: tool_request` 立即 `POST /api/sessions/{id}/tool-results` 回执，并以 `turn_end` 作轮次信号（非固定 sleep）。pfd71 实测 **10/10、1m07s、compactOk=true、recallOk=true、ai-gateway 前缀缓存 82% = 43008/52717**。
   - **第八次偏离（同因跨仓，仅记录）**：同一缺省在 C# `AiToolOutputSpillStore.cs` 同形复发，已同步补齐 `DefaultMaxTotalBytes(4MiB)`/`DefaultMaxEntryBytes(2MiB)`（16/16 单测通过）。**跨仓同形 = 机制缺省而非偶然**，故按共性根因归并为问题 8，写一次而非三次流水账。

4. **按假设列预测、实测证据与支持/排除**
   | 假设 | 预测 | 实测（pfd71） | 结论 |
   |---|---|---|---|
   | H1 截断导致缓存失效 | 缩短窗口可部分缓解，cacheRead > 0 | v2 `maxHist=60` → cacheRead 7,808/20,097 = **39%** | 支持 |
   | H2 前缀结构（静态/动态混排）是主因 | 移除截断 + 静态前置后单轮可达 90%+ | v3 全局 **58%**，单轮最高 **96%** | 支持 |
   | H3 只是模型/网关不支持缓存 | 任何改动 cacheRead 恒 0 | v2/v3 均非 0 | 排除 |
   | H4 截断是唯一原因 | 去掉截断即全局 >90% | v3 全局 58%（多轮长会话被 75% 预算压缩、单轮 10 轮样本短） | 部分排除（截断是必要条件非充分条件） |
5. **归并同因入口，区分同症异因**
   - 同因（头部踢消息/前缀污染）：story-studio `assistant.go`、ui-assistant 的 `MicroCompact` 调用点、两代验收脚本的盲区。
   - 同症异因（「上下文丢了」）：`CompactAnchor` 主动压缩（设计内，正确）vs `maxHist` 静默丢弃（缺陷）。**判据**：压缩是否留下可回放的摘要/锚点；静默丢弃无痕，主动压缩有 `CompactAnchorID` 且 `activeMessagesAfterAnchor` 返回存储历史的**连续后缀**。
6. **评估现有基础设施与业界方案（复用成本 / 风险）**
   - **Go 标准库**：`go/parser` + `go/ast` 足够写「机制级」门禁（禁标识符、禁切片模式），无需引入 lint 框架；成本≈0，风险≈0。
   - **ai-gateway 已有 cacheRead 采集**：直接复用 `/api/logs`，不自建埋点；风险是日志窗口与 token 口径（`cacheRead/(cacheRead+inputTokens)`）需在脚本里固定，否则百分比不可比。
   - **`hot-update-plugin.mjs` 零停机热更新**：已有，复用即可；风险是「源码已改、产物未换」造成的假阴性，故验收前必须先热更新。
   - **Claude Code**：其历史管理同样是 **Append-Only 消息数组 + 显式压缩摘要**，从不静默头部截断——与本方案 v3 一致；差异在于它把压缩摘要作为新的 system/首条消息而非删除历史。适用边界：本方案压缩写 `CompactAnchorID`，回放取后缀，语义更保守（不重写前缀）。
   - **Anthropic Prompt Caching**：机制要求「前缀字节稳定 + 显式 `cache_control` 断点 + 最小可缓存 token 门槛」。因此**静态设定前置（System Prompt）+ 动态 Lorebook 尾注（最后一条 user 尾部）**是唯一可稳定命中的排布；把动态内容前置等于每轮自毁缓存。
   - **MCP Resource Handle**：把长内容变成「句柄 + 按需读取」而非塞进 prompt。story-studio 的 `ChapterSpillStore`、ui-assistant 的 `SpillStore` 就是该思想的无依赖落地（本地内存 + TTL + `ReadChunk(offset, limit)`）；对比 MCP 完整协议栈，成本低一个数量级，风险是句柄生命周期与 TTL 需与压缩阈值联动（`ReadChunk` 返回 `ok/expired` 双布尔）。

---

## 二、经验技巧

1. **触发条件**：任何「每轮往 prompt 里塞动态内容」的功能（工作区资料、Lorebook、检索片段、工具输出）都可能毁掉前缀缓存；先问「这段内容在数组的哪个位置」。
2. **判断方法（三问）**：① 请求的消息数组长度是否随轮次单调不减（Append-Only）？② 第 N+1 轮请求的第 N 轮前缀是否字节相同？③ 动态内容是否只出现在**最后一条** user 消息的尾部？三问有一个否，缓存必不命中。
3. **对照实验**：pfd71 上的三代演进就是天然对照（v1→v2→v3，只改窗口与消息形态，其余不变），这是最强证据形态；写经验书时保留数字与分母。
4. **反例**：把 `maxHist` 从 8 调到 60（v2）确实把 cacheRead 从 0% 抬到 39% —— 这是**误导信号**：它证明「窗口大小有影响」，容易让人误以为问题在阈值，于是继续调参而永远到不了 96%。真正的修复是删掉窗口机制。
5. **适用边界**：Append-Only 会让请求 token 单调增长，必须配「75% 预算 → Epoch 压缩」的出口（`ContextBudgetSnapshot` 阈值 0.75）；否则长会话会撞上下文上限。压缩本身会造成一次缓存失效，是可接受的一次性成本，但要按 Epoch 而非每轮触发。
6. **压缩的可验证性**：压缩必须**可回放**（`CompactAnchorID` + `activeMessagesAfterAnchor`），且 `activeMessagesAfterAnchor` 返回值必须是存储历史的**连续后缀**——门禁据此断言（`TestGate_ActiveMessagesStayAppendOnly`）。
7. **工具并发**：`MaxConcurrentTools = 4` 是「并发收益 vs 工具副作用/限流」的经验拐点，写在 `agent.go` 并被 `run.activeTools >= MaxConcurrentTools` 直接引用；改它前先看 `RateLimit` 是否更早生效（两者取先到者，否则调大并发只是空转）。
8. **可观测性优先于调优**：新增 `RunStateMachine`（显式状态机：Idle/Compacting/...）+ `TraceCollector` / `TraceRingBuffer`（有界环形缓冲）+ `GET /api/traces`（`server.go:226`），让「这一轮为什么慢/为什么没命中」可回看。环形缓冲的意义是**有界内存**：实服常驻插件不能无界累积 trace。
9. **只读工具缓存**：`ReadOnlyToolCache` 只缓存无副作用调用，键必须含参数；有副作用工具一律不缓存（误缓存是数据损坏，比慢更糟）。
10. **脚本熔断**：10 轮验收里若连续 2 轮失败，继续跑只是在烧真实模型额度，应自动熔断提前退出并把已完成的轮次写进 JSON。这是「实服验收」与「本地单测」的关键差别。
11. **双渠道共用底层内核，别做两份**：`internal/context/prefix_cache_opt.go` 的 `BuildAppendOnlyMessages`（Append-Only 消息数组装配）与 `AppendDynamicTail`（动态尾注）**同时**服务统一创作助手（`internal/service/assistant.go`）与角色扮演 RP（`internal/context/pipeline.go`）。判断方法：改前缀排布前先 `grep -rn "BuildAppendOnlyMessages\|AppendDynamicTail" plugins/story-studio`，确认要改的是「共用内核」而不是某个渠道的局部逻辑——改内核一次，两个渠道同时受益/同时回归。
12. **同机制入口要逐个排查，别只修被报的那个**：统一创作助手修好（v3）后，RP 渠道仍存在**同一根因的两个变体**——① `pipeline.go` 的 `last 8 turns` 头部滑动窗口截断；② 每轮动态触发的 Lorebook 世界书条目写进 `system`（每轮前缀字节变化）。这是「同因异入口」的典型：修完一个入口必须用 `grep` 把同模式的所有入口列出来复核。
13. **链路追踪是验收归因的前置条件**：实服上多用户/多会话并发时，`ai-gateway /api/logs` 的 cacheRead 记录无法归属到某次验收会话，cacheRead 归因就会算错分母。因此先做**跨服务串联**：`story-studio/internal/llm/client.go` 新增 `WithTraceID`，把 `X-LWT-Trace-Id` 请求头透传给 ai-gateway；`ai-gateway` 在 `proxy/proxy.go` 读取该头并写入 `store.LogEntry.traceId`（缺省回退 `traceparent`）。验收脚本据此按 `l.traceId === sessionId` 精准归因，而不是「取最近 N 条日志」这种脆弱的窗口猜测。
14. **改造要留既有契约**：RP 把动态 Lorebook 从 `system` 移到「最后一条 `user` 消息尾部」时，`AuthorNote`（作者/导演注释）**仍保留在 `system`**，以兼容既有契约 `TestAssembleRoleplaySingleSystemAndCleanPrompt`（该测试断言 author note 与 PHI 折叠进唯一的 leading system message，且不允许出现非首条 system）。判断方法：动排布前先跑一遍目标包测试，看有哪些断言在钉死当前形态。
15. **动态尾注只允许落在最后一条 user 上**：`AppendDynamicTail(userPrompt, tail)` 的实现是 `TrimSpace(userPrompt) + "\n\n---\n" + blocks`，只在 `TriggeredLorebook`/`DirectorNote` 非空时追加。因此「本轮命中世界书」的注入点天然是**最后一条 user**，历史前缀字节一个都不动；反例：把 `triggeredLore` 拼进 `sys.WriteString(...)`（旧行为）——功能上没区别，缓存上每轮全废。

16. **「有界」必须同时管四个维度**：只有 `maxEntries` 的缓存**不是**有界内存——单条 50MiB 章节也能塞进 32 条上限吃光进程。判断方法：`grep -rn "capacity\|maxEntries\|MaxEntries" <pkg>`，若只有 int 条数而无 `*Bytes`，就是缺闸。本仓库三处同形（ui-assistant `SpillStore`、story-studio `ChapterSpillStore`、C# `AiToolOutputSpillStore`），故按共性根因合并为问题 8。
17. **淘汰顺序必须是「最旧先死、最新活着」**：字节预算触发淘汰时不能用「清空全部」凑上限（会让刚生成的句柄立刻失效，表现为「工具偶发失效」）。门禁必须**双断言**：最旧句柄 `Read()` 含 `ref_expired`，最新句柄 `Read()` 含 `"ok":true`。只断言 `TotalBytes <= max` 会被「全清空」假通过。
18. **上限常量必须被构造路径真正使用**：`const DefaultSpillMaxTotal = 4MiB` 若未透传进构造点，门禁断言 `TotalBytes() <= DefaultSpillMaxTotal` 会真通过而实际无上限（16 条小样本凑不到 4MiB）。门禁要造 **3 × 1.5MiB** 让总和必然越界——这是反「单点补丁/空话门禁」的标准手法：让样本必然越界，再断言越界后的行为。
19. **热路径接线的判据是「阈值 + 返回形态」双触发**：`read_chapter` 仅当「未指定 `end_line`」**且**「正文 > `DefaultChapterSpillThreshold`(8KiB)」才 spill，缺一即破坏既有契约（显式行范围读必须走原路径）。验收须**正向 + 反向双断言**：大正文→2400 字预览 + `ref_id`；带 `end_line`→不生句柄且 `endLine` 仍透传。
20. **续读契约要「可发现」且按 rune 计**：返回值尾行必须写 `仍有后续内容 … offset=<下一个>`，`offset/limit` 用 `len([]rune())` 而非 byte，否则中文正文会切在字中间。门禁做法：用 `rune('a'+i%26)` 造按位置变化的正文，逐片 `HasPrefix(chunk, runes[offset:end])` 并跑满到 `offset == bodyRunes`；只断言长度是不够的。
21. **SSE 事件桥是 headless 验收的前置条件**：引擎一旦真开工具调用，无浏览器的验收脚本会在 `tool_request` 上阻塞至超时。必须订阅 `GET /api/sessions/{id}/events?clientId=…` 并即时回执 `POST /api/sessions/{id}/tool-results`。**误导信号**：脚本「10/10 通过」但耗时异常长（10×120s）→ 八成 SSE 没接；健康形态是 10 轮 1m07s 且有 `consecutiveFails >= 2` 熔断。

---

## 三、通用脚本

### 3.1 `scripts/verify/verify-story-studio-10rounds.mjs`（已接入 / 已在 pfd71 验证）
- **依赖**：Node ≥ 18（内置 `fetch`）、LWT 平台地址、目标环境凭据文件（由 `resolveTargetEnvFile` 按 `--target` 解析，**不打印、不落盘**）。
- **参数**：`--base-url`（默认 `http://127.0.0.1:5000`）、`--target pfd71`（自动读取凭据并 `POST /api/Auth/Login` 登录取 Cookie）、`--out artifacts/story-studio-10rounds`、`--dry-run`。
- **脱敏样例**：`node scripts/verify/verify-story-studio-10rounds.mjs --target pfd71 --out artifacts/story-studio-10rounds`（凭据仅来自环境/目标文件，命令行不出现）。
- **输出**：每轮一行进度 `ROUND n/10 [PASS|FAIL] (Ns) <label>`；结尾 JSON 含 `passedRounds`、`failedRounds`、压缩结果、回忆结果、`passed`，并采集 ai-gateway 的 `cacheRead`。
- **退出码**：`0` = 10/10 + 压缩 + 回忆全通过；非 `0` = 任一失败或熔断退出。
- **副作用 / 清理**：向实服写真实会话（`store` 的 assistant 会话 JSON，滚动保留最近 60 条）；验收后按需清理 `artifacts/` 与会话目录，不影响其他用户数据。

### 3.2 `scripts/verify/verify-ui-assistant-10rounds.mjs`（已接入自动登录、实时进度、SSE `tool_request` 自动回执、cacheRead 采集与 2 连败熔断；已在 pfd71 验证）
- **依赖**：同 3.1；参数 `--target`（自动登录，`/api/Auth/Login` 取 Cookie）、`--base-url`、`--out`、`--dry-run`。
- **输出**：逐轮 `ROUND n/10 [PASS|FAIL] (Ns)` 实时进度 + 结尾 JSON（`passedRounds` / `failedRounds` / `passed`）。
- **本批已补齐（替代原「验证缺口」）**：① SSE 桥——`startSseToolBridge` 订阅 `GET /api/sessions/{id}/events?clientId=…`，收到 `event: tool_request` 即 `POST /api/sessions/{id}/tool-results` 回执（`ok:true`，含 `simulated` 标记），并以 `turn_end` 结束本轮等待；② 网关归因——轮末取 `ai-gateway /api/logs?limit=20` 末 12 条汇总 `promptTokens`/`cacheRead` 并打印 `[GATEWAY_TRACE] … prefixHit=%`；③ 熔断——`consecutiveFails >= 2` 提前退出并把已完成轮次写入 JSON。pfd71 实测：**10/10、1m07s、prefixHit=82%（43008/52717）、compactOk=true、recallOk=true**。
- **副作用 / 清理**：同 3.1。

### 3.3 `scripts/hot-update-plugin.mjs`（已接入，复用）
- **依赖**：目标插件产物 + 运行中的平台进程；支持零停机替换。
- **用法**：改完 Go 代码构建后热更新目标插件，再跑 3.1/3.2。**不热更新就跑验收 = 无效验收**（本会话已确认该陷阱）。
- **副作用**：替换实服二进制并重载；回退方式为保留的上一版产物，重新热更新即可。

### 3.4 门禁单测入口（已接入、已验证）
```bash
cd plugins/story-studio && go test ./internal/context/... ./internal/service/...
cd plugins/ui-assistant && go test ./internal/agent/... ./internal/server/...
```
退出码 0 = 通过；非 0 即门禁失败。无副作用（`t.TempDir()` 隔离），无需清理。

---


### 3.5 `scripts/verify/verify-story-studio-rp-10rounds.mjs`（已接入 / 已在 pfd71 验证）
- **定位**：角色扮演 RP 渠道的**通用** 10 轮 + Prefix Cache 验收脚本（与 3.1 的创作助手脚本并列，二者共用同一套 ai-gateway 采集逻辑）。
- **依赖 / 参数**：同 3.1（Node ≥ 18、`--target pfd71` 自动读目标凭据并 `POST /api/Auth/Login` 取 token、`--base-url`、`--out artifacts/pfd71-story-studio-rp-10rounds`）。
- **输出**：逐轮 `ROUND n/10 [PASS|FAIL] (Ns)` 实时进度 + 结尾 JSON（`passedRounds` / `failedRounds` / 总耗时 / 每轮 cacheRead 明细）。
- **归因方式（本轮新增）**：按 `l.traceId === sessionId` 精确匹配 `ai-gateway /api/logs` 条目——这是跨服务 `X-LWT-Trace-Id` 串联的直接收益，避免并发会话把 cacheRead 算到别人的分母上。
- **退出码 / 副作用 / 清理**：同 3.1（0 = 10/10 通过；非 0 = 失败或熔断；向实服写真实 RP 会话，验收后按需清理 `artifacts/` 与会话目录）。

## 四、典型问题与解法

### 问题 1：Prefix Cache 命中率 0%（根因：历史消息数组被头部截断）
- **症状**：`ai-gateway /api/logs` 中 `cacheRead = 0`，输入 token 与耗时随轮次线性上升；功能测试全绿。
- **证据**：`assistant.go` 曾存在 `maxHist := max(..., 8)` + `msgs = msgs[len(msgs)-maxHist:]`；pfd71 v1 实测 `cacheRead=0 / 20,097 tok = 0%`。
- **影响**：全量 prompt 每轮重新计费/重算，成本与延迟线性劣化；长会话还叠加功能截断。
- **统一修复点**：**删除滑动窗口截断机制**，历史交由 `agent_compact_threshold` + `CompactAnchor`（`activeMessagesAfterAnchor`）驱动压缩；窗口参数调大（v2，`maxHist=60`）只是缓解（39%），不是修复。
- **回退**：若压缩逻辑异常，回退到上一版产物热更新；不要回退成「静默截断」。

### 问题 2：多轮历史被揉成单条 user 字符串（同因，前缀污染）
- **症状**：即使不截断，命中率仍卡在 40% 上下；模型出现「复述上一轮」的退化。
- **证据**：v2 → v3 唯一改动即「标准多轮 Append-Only 消息数组 + 动态工作区资料后置」，全局命中率 39% → **58%**，单轮最高 **96%**。
- **影响**：前缀每轮变化；模型无法区分「历史对话」与「本轮资料」。
- **统一修复点**：标准多轮 Append-Only 数组；**静态设定前置**（System Prompt），**动态 Lorebook / 工作区资料尾注**（最后一条 user 消息尾部），75% 预算触发 Epoch 压缩。
- **回退**：单条揉合是旧行为，回退会立即回到 ~40% 命中，属于不可接受回退。

### 问题 3：长内容撑爆上下文（同因入口，用 Spill 而非截断）
- **症状**：章节/长工具输出导致 75% 预算频繁压缩，压缩过于频繁反而反复打断缓存。
- **解法**：`ChapterSpillStore`（story-studio，`internal/context/prefix_cache_opt.go`）与 `SpillStore`（ui-assistant，`internal/agent/runtime_opt.go`）——有界内存 + TTL + `ReadChunk(offset, limit)`，prompt 里只放句柄与摘要。**统一修复点**：长内容一律走 spill，绝不靠丢历史。
- **误报/漏报**：TTL 过短会让 `ReadChunk` 返回 expired（表现为工具偶发失败）；门禁应覆盖 expired 分支。

### 问题 4：实服验收「通过」但回归已发生（观测缺口）
- **症状**：脚本 10/10 PASS，缓存命中率却退化。
- **解法**：验收脚本必须采集 `ai-gateway` 的真实 `cacheRead`，并把「连续 2 轮失败自动熔断」作为硬约束。
- **状态**：story-studio 脚本**已接入**；ui-assistant 脚本**待实施**（见 3.2）。

### 问题 5：RP 渠道同因双变体（`last 8 turns` 头部截断 + Lorebook 污染 `system`）
- **症状**：统一创作助手已达标（单轮最高 96%），但 RP 渠道 cacheRead 仍低、且长会话出现「早期剧情失忆」。
- **证据**：`pipeline.go` 存在 `last 8 turns` 头部滑动窗口截断；`triggeredLore`（`MatchLorebook` 每轮扫描最近 3 轮命中的世界书）被 `sys.WriteString` 写进 leading system prompt。
- **影响**：同问题 1/2——前缀每轮变化（缓存失效）+ 静默丢历史（功能截断）。
- **统一修复点**：① 移除 `last 8 turns` 头部截断，改为「`sess.SummaryUptoTurn` 之后的全部 turn 都是 Append-Only 历史」，仅在超出 `budget` 时从**尾部**保留最近若干轮；② 每轮动态触发的 Lorebook 从 `system` 移到**最后一条 `user` 消息尾部**（走共用内核 `AppendDynamicTail`）；③ `AuthorNote` **保留在 `system`**（兼容 `TestAssembleRoleplaySingleSystemAndCleanPrompt`）。
- **回退**：回退到上一版产物热更新；不要回退成「静默截断 + 动态内容前置」。
- **门禁**：`plugins/story-studio/internal/context/prefix_cache_opt_test.go` 的 `TestGate_AssembleRoleplayLorebookInDynamicTailNotSystem`（Lorebook 必须在最后一条 user 尾部、不得出现在 system、AuthorNote 仍在 system、仍只有一条 leading system）与 `TestGate_AssembleRoleplayNoHeadEvictionBeyondEightTurns`（14 轮历史一轮不丢且顺序不变 + 连续两轮除最后一条 user 外前缀字节完全相等）。

### 问题 6：实服 cacheRead 无法归属到验收会话（观测缺口）
- **症状**：`ai-gateway /api/logs` 里多条记录混在一起，只能按时间窗口猜「哪些是本次验收的」，归因结果不稳定、不可复现。
- **解法**：跨服务链路串联——`story-studio/internal/llm/client.go` 新增 `WithTraceID(ctx, traceID)`（以会话 ID 为 trace ID），请求时带 `X-LWT-Trace-Id` 头；`ai-gateway` 在 `proxy/proxy.go` 读取该头（缺省回退 `traceparent`）并落盘到 `store.LogEntry.traceId`（`json:"traceId,omitempty"`）；验收脚本按 `l.traceId === sessionId` 过滤日志后再算命中率。
- **影响 / 价值**：并发场景下 cacheRead 归因从「窗口猜测」变成「精确匹配」；也是排查「某一轮为什么没命中」的唯一入口。
- **误报 / 漏报边界**：若上游未透传 trace ID（例如手工 curl 直连 ai-gateway），`traceId` 为空，脚本会漏掉该轮——**这是期望行为**（宁可漏计也不要错计），排查时改用 `traceparent` 或直接看时间窗口。
- **状态**：**已接入并已验证**（pfd71 双渠道 10 轮验收即按此归因）。

### 问题 7：pfd71 实服量化演进（证据留档）
| 代次 | 关键改动 | 全局 cacheRead | 单轮明细 |
|---|---|---|---|
| v1 | `maxHist=8`，头部踢消息 | **0%**（0 / 20,097） | 全部 0 |
| v2 | `maxHist=60` | **39%**（7,808 / 20,097） | — |
| v3 | 移除滑动窗口 + 标准多轮 Append-Only + 静态前置/动态尾注 | **58%** | #01=91%、#04=76%、#06=74%、#08=73%、#09=**96%**、#10=78% |

- v3 同时达成：**10/10 轮功能通过**；**压缩通过**（7,963 → 4,190 tok，**-47.4%**）；**回忆通过**。
- 判读要点：全局 58% 低于单轮 74%~96%，是因为「全局」把首次冷启动轮、压缩 Epoch 重置轮一并计入分母——**这两个数不是矛盾，而是不同口径**，报告时必须同时给出。

#### pfd71 双渠道最终实服验收（含 RP 根治改造后，按 `traceId === sessionId` 归因）
| 渠道 | 通过率 | 总耗时 | 真实 Prefix Cache | 单轮最高 | 附加验证 |
|---|---|---|---|---|---|
| 统一创作助手 | **10/10** | — | （见 v3 数据） | **96%** | 压缩通过（**8,139 → 4,779 tok**）、回忆通过 |
| 角色扮演 RP | **10/10** | **1m19s** | 均值 **67%**（**26,624 / 39,543**） | **87%** | 脚本 `verify-story-studio-rp-10rounds.mjs` |

- 判读要点：RP 均值 67% / 单轮最高 87% 略低于创作助手，原因是 RP 的 `RollingSummary` 与 `SummaryUptoTurn` 推进会在压缩 Epoch 处一次性改写前缀（设计内的一次性成本），且 RP 单轮 prompt 更长、可缓存门槛占比更低；**同口径对比必须写清分母来源**（`cacheRead/(cacheRead+inputTokens)`，且只统计 `traceId` 匹配的条目）。
- 压缩数据的 token 口径（8,139 → 4,779）与 v3 早期记录（7,963 → 4,190）不同，是因为前者为最终实服验收会话、后者为上一代样本——**跨代不可直接相减比较**，只比较各自代内的降幅。

### 问题 8（共性根因，三处同形）：有界句柄存储只按「条数」限量 → 常驻内存无界增长
- **症状**：长章节/长工具输出改为 Spill-to-Handle 后前缀缓存与预算恢复正常，但插件进程常驻内存随会话数单调增长，长会话偶发 OOM/被平台重启；`TotalBytes` 无观测口径，只能靠堆快照倒推。**同症异因**：与问题 3（长内容撑爆上下文）方向相反——问题 3 是「塞进 prompt」，本问题是「拿出来但没地方死」。
- **证据**：`plugins/ui-assistant/internal/agent/runtime_opt.go` 原构造只按 capacity + entry 截断、无总字节；`plugins/story-studio/internal/context/prefix_cache_opt.go` 的 `ChapterSpillStore` 连条数都无上限且 TTL 只在读校验；C# `MobileTool/AiToolOutputSpillStore.cs` 同形（跨仓对照，本任务不修改）。门禁复现见下文 6–8。
- **影响**：单条 50MiB 正文绕过「32 条」上限即可吃满内存；过期条目永不释放；上限常量声明但不生效时，门禁还会「假通过」。
- **统一修复点**：**四闸门**——条目数 + `MaxTotalBytes` + `MaxEntryBytes`（单条截断）+ TTL；淘汰按插入序**最旧先死**（不清空全部），写入/读取两侧都做主动 TTL 清理；构造点必须把默认常量真正透传（`NewSpillStore` → `NewBoundedSpillStore`）。热路径接线（`read_chapter`）只对「未指定 `end_line` 且正文 > 8KiB」生效，返回 2400 字预览 + `ref_id`，续读 `read_chapter(ref_id, offset, limit)` 以 rune 计。
- **回退**：把 `MaxTotalBytes`/`MaxEntries` 调大到"实际不命中"，或暂时退回仅条数；**不要**回退 `MaxEntryBytes`（单条截断是防止一次 OOM 的最后一道闸）。

### 共性门禁（auto，已在 CI 入口验证）
- **入口**：`plugins/story-studio/internal/service/assistant_prefix_cache_gate_test.go`（`go test ./internal/service/...` 自动执行）＋ `plugins/story-studio/internal/context/prefix_cache_opt_test.go`（`go test ./internal/context/...` 自动执行）。
- **触发条件**：任何对 `assistant.go` / `assistant_context.go` 的修改；任何对 `pipeline.go`（`AssembleRoleplay`）/ `prefix_cache_opt.go`（`BuildAppendOnlyMessages` / `AppendDynamicTail`）的修改。
- **新增（本轮，已接入并已验证）**：
  4. `TestGate_AssembleRoleplayLorebookInDynamicTailNotSystem`：动态触发的 Lorebook 必须出现在**最后一条 `user` 消息尾部**（且在 user 原文之后），**不得**出现在 leading `system`（不得出现 `[本轮触发世界书]` / 条目内容）；`AuthorNote` 仍须留在 `system`；整条消息列表仍只允许一条 leading `system` —— 即「动态内容前置 / 前缀污染」机制回归。
  5. `TestGate_AssembleRoleplayNoHeadEvictionBeyondEightTurns`：14 轮（>8）历史必须**一轮不丢、顺序不变**（`1 system + 14`）；并在追加一轮后断言「除最后一条 user 外，所有消息 role+content 字节完全相等」—— 即「头部滑动窗口截断」或「动态内容写进前缀」机制回归（对写法变化免疫，覆盖「封装成 `trimHead()`」这类漏报）。
- **新增（本批，已接入并已验证）**：
  6. `TestGate_SpillStoreMaxTotalBytesEvictsOldest`（`plugins/ui-assistant/internal/agent/runtime_opt_test.go`）：超出 `MaxTotalBytes` 时必须淘汰**最旧**句柄，且最新句柄仍可读（双断言，防「全清空」假通过）。
  7. `TestGate_SpillStoreDefaultMaxTotalBytesEnforced` + `TestGate_SpillStoreSingleEntryCap`（同文件）：默认构造必须真正应用 `DefaultSpillMaxTotal(4MiB)`/`DefaultSpillMaxEntry(2MiB)`——用 3 × 1.5MiB 强制越界、用 `DefaultSpillMaxEntry+4096` 校验单条截断，防「常量声明但不生效」的空话门禁。
  8. `TestGate_ChapterSpillMaxEntriesEvictsOldest` / `TestGate_ChapterSpillMaxTotalBytesEvictsOldest` / `TestGate_ChapterSpillTTLCleanup`（`plugins/story-studio/internal/context/prefix_cache_opt_test.go`）：条目数上限、总字节上限（含覆盖写不重复计账）、TTL 到期后 `Count()/TotalBytes()` 归零且 `ReadChunk` 返回 `ok=false`（不得静默返回旧文本）。
  9. `TestGate_ReadChapterLargeBodyAutoSpillAndResume`（`plugins/story-studio/internal/service/tools_test.go`）：12k rune 正文 → 2400 rune 预览 + `ref_id`，按 `offset/limit` 分片续读逐片字节比对直至读完；**反向断言**带 `end_line` 时不生句柄且 `endLine` 仍透传。
  10. `TestGate_ReadChapterExpiredRefIsReported`（同文件）：TTL 到期后的 `ref_id` 必须显式报错（`not found or expired`），不得静默返回空成功被模型误读为「章节为空」。
- **触发条件（新增）**：任何对 `SpillStore`/`ChapterSpillStore` 容量参数、淘汰顺序、TTL 清理时机、`read_chapter` spill 阈值与续读契约的修改。
- **失败判据（新增）**：① 总字节/条目数超上限；② 淘汰后**最新**句柄不可读（淘汰顺序错）；③ 默认构造下的上限常量不生效；④ 单条正文未按 `MaxEntryBytes` 截断；⑤ 非 spill 路径（显式 `end_line`）生成句柄或丢失行范围参数；⑥ 过期句柄被静默当作空内容返回。
- **误报/漏报边界（新增）**：字节断言以 `len(string)` 计、rune 断言以 `[]rune` 计——中文样本下两者不同，测试已分别用 ASCII 与 CJK 样本固定口径；淘汰策略为 FIFO 而非 LRU（`Read` 不刷新序），若未来改为 LRU 需同步改断言「最旧」的定义。
- **失败判据**：
  1. `TestGate_NoMaxHistHeadTruncation`：源码出现 `maxHist` 标识符，或出现 `msgs[len(msgs)-…` 类头部切片 —— 即「静默头部截断」机制回归。
  2. `TestGate_ActiveMessagesStayAppendOnly`：`activeMessagesAfterAnchor` 在无锚点时不再返回完整有序历史，或在有锚点时返回的不是存储历史的**连续后缀** —— 即 Append-Only 契约被破坏。
  3. `TestGate_DynamicWorkspaceTailNotInHistoryPrefix`：出现揉合式单条 prompt 标记，或动态工作区资料被持久化进历史前缀 —— 即前缀污染回归。
- **正常样本 / 故障样本**：正常 = v3 现状 + RP 根治后全绿；故障样本 = ① 把 `maxHist := max(..., 8)` 或 `msgs = msgs[len(msgs)-maxHist:]` 任意一行加回 → 门禁 1/2 立即失败；② 把 `triggeredLore` 拼回 `sys.WriteString(...)` → 门禁 4 失败（且门禁 5 的前缀字节断言也失败）；③ 在 `AssembleRoleplay` 里恢复「只取最后 8 条 turn」→ 门禁 5 失败。
- **误报 / 漏报边界**：助手侧门禁 1–3 基于 `go/parser` + 关键模式，能抓「机制回归」，抓不到「逻辑上等价但换了写法的截断」（如封装成 `trimHead()` 辅助函数）—— 这类靠 `TestGate_ActiveMessagesStayAppendOnly` 兜底；**RP 侧已用运行时字节断言补齐该缺口**（门禁 5 的「连续两轮前缀字节相等」，**已接入**），建议助手侧后续对齐同一写法（**待实施**）。
- **误报边界（需注意）**：门禁 5 断言 `len(msgs) == 1 + total`，因此若未来 RP 重新引入**设计内的**预算裁剪，需同步改这条断言——判据是「裁剪必须发生在预算超限时、且从尾部保留最近轮次」，而不是头部静默踢消息。
- **验证风险**：本批已补齐 ui-assistant 侧 `SpillStore` 与 story-studio 侧 `ChapterSpillStore`/`read_chapter` 的门禁（6–10）；**仍未覆盖**：C# `MobileTool/AiToolOutputSpillStore.cs`（跨仓，本任务写入范围外，仅记录 16/16 单测通过）、`GET /api/traces` 输出的 schema 稳定性、以及 `MicroCompact`/`ReadOnlyToolCache` 的机制门禁。

---

### 核对清单
- 四节齐备：一、分析与处理流程；二、经验技巧；三、通用脚本；四、典型问题与解法 ✅
- 同因合并：问题 8 归并「Spill 存储无总字节/条目/单条/TTL 闸门」三处同形入口（ui-assistant `SpillStore`、story-studio `ChapterSpillStore`、C# `AiToolOutputSpillStore`），写一次；问题 1/2/3/5 归并到「前缀稳定性（头部截断 + 动态内容前置）」、问题 4/6/7 归并到「可观测性（cacheRead 采集 + traceId 精确归因）」，各写一次 ✅
- 双渠道共用内核：`BuildAppendOnlyMessages` / `AppendDynamicTail` 同时服务 `assistant.go` 与 `pipeline.go`，已写进经验技巧 11–15 与问题 5 ✅
- 状态区分：已接入（3.1/3.2/3.3/3.4/3.5、门禁 1–10、Spill 四闸门、`read_chapter` 热路径接线、SSE `tool_request` 回执、`GET /api/traces`）跨服务 `X-LWT-Trace-Id` 串联与 `LogEntry.traceId` 落盘）、已验证（pfd71 双渠道 10 轮数据 + 两条验收命令）、待实施（3.2 的 cacheRead 采集与熔断、ui-assistant 侧门禁、助手侧前缀字节相等运行时断言）✅
- 模板版本：`engineering/experience-and-gates@20261223-002`；策略 merge；注册 auto ✅
- 验证缺口：未在本机复跑 pfd71 实服 10 轮（依赖实服与凭证；沿用本批实测记录：10/10、1m07s、prefixHit 82%=43008/52717、compactOk/recallOk 均 true）；C# `AiToolOutputSpillStore` 属跨仓未复跑（按记录 16/16）；`GET /api/traces` schema 与 `MicroCompact`/`ReadOnlyToolCache` 机制门禁仍未覆盖。
