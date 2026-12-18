# UI 助手工具结果上下文瘦身：选型对比与实施决策

日期：2026-12-18
范围：`plugins/ui-assistant`（Go 后端 Agent/Compact 与前端 `wwwroot/app/assistant` ESM）
约束：零构建原生 ESM，默认不引入第三方库；不改生产 5270，仅验证 ProdForDev 流程。

## 1. 问题与现有基础设施

单次 `ui.snapshot` 或大列表读取会把几十 KB 原始 JSON 写入 `run.history` 并随每轮请求重发，同时 `buildRequest` 从未调用已有的 `compact.MicroCompact`，旧轮次大工具结果只能等整轮压缩。

现有可复用能力（全部零依赖）：

- 后端：`policy.RedactJSON` / `policy.TruncateString` / `policy.RedactString`；`compact.MicroCompact`、`compact.CompactHistory`、`compact.EstimateRequest`；`store.Config.ToolResultMaxBytes`。
- 前端：`registry.js` 的 `ui.snapshot`（selector/keyword/offset/limit/interactiveOnly、稳定 ref、DOM signature 防陈旧）；`backend.js` 的 `sanitizeValue`；`transport.js` 本地执行结果已含完整 sanitized `data`；`AssistantCardState.js` 工具卡片。
- 存储：`transcript.jsonl` 与历史记录只保存最终给定内容，不要求回传完整 DOM。

## 2. 业界方案对比（上下文工具结果裁剪 / Observation Masking / Snapshot 压缩）

| 方案 | 代表实现 | 做法 | 优点 | 对本项目的问题/代价 |
| :--- | :--- | :--- | :--- | :--- |
| 固定字节截断 | OpenAI Agents SDK、各类 MCP host | 单结果超过阈值即硬截断或落盘成链接 | 实现极简，可预测 | 直接切 JSON 会破坏结构与 ref；对本项目可读性差，模型常需重试 |
| 分级工具预算 + 结构化摘要 + 句柄 | Claude Code 大输出落盘+摘要、MCP 工具输出上限 | 按工具类型定预算，超额保留可解析摘要、预览与结果句柄 | 体积可控，模型可据 summary/hint 缩窄请求；前端可保留完整结果 | 需维护小容量句柄缓存与按工具预算表 |
| Observation Masking / 微压缩旧轮次 | Claude Code `microcompact`、LangChain 消息裁剪 | 只保留最近 N 轮完整 tool 结果，旧结果折叠为短占位符 | 回放稳定、无需额外模型调用，立即省 token | 旧轮精确值丢失，需要按需重跑工具；阈值和折叠格式需防重复折叠 |
| Snapshot 差分/压缩树 | 浏览器 Agent 可访问性树裁剪（Playwright ARIA snapshot 等） | 默认仅输出可交互节点+语义标题，过滤普通文本节点，按需分页 | 默认体积降一个量级，ref 操作路径不变 | 过度裁剪可能漏掉纯文本信息，需提供 `detail:"full"` 逃生口 |
| LLM 摘要整轮压缩 | 本项目 `llm_summary` / trim 策略 | 旧轮次交给模型结构化总结 | 语义保留完整 | 增加一次模型调用与延迟，失败需回退，不适合每次小结果裁剪 |
| 第三方上下文库/tokenizer（tiktoken 等 Wasm 包） | LangChain 生态 | 精确 token 计数+裁剪器 | 精确预算 | 需 vendor 到 `wwwroot`，体积和许可证审计成本高；现有 `EstimateText` 已够用 |

**视频类库（Video.js/Plyr/hls.js/mpegts.js/Shaka/原生 `<video>`）评估**：本任务不涉及流媒体播放或视频解码，UI 助手仅处理文本/JSON/DOM 快照，引入视频库无收益，明确不引入。若未来出现媒体预览需求，优先原生 `<video>`，其次才评估许可证兼容（MIT/Apache-2.0）且可 vendor 的小体积库。

## 3. 推荐与决策依据

推荐：**原生自研组合**（分级工具预算 + 结构化摘要/句柄 + 精简 snapshot 默认 + 接入并加强 MicroCompact），不引入第三方依赖。

决策依据：

1. 复用现有零依赖 Go compact/policy 与原生 ESM 代码，无 vendor、无构建、许可证风险为零。
2. 硬截断 JSON 会破坏 `ref` 与结构，结构化摘要+预览+`resultRef` 句柄既缩小模型输入又保留缩窄线索。
3. `ui.snapshot` 默认 compact（仅 interactivity/标题/卡片/引用），`detail:"full"` 与 keyword/offset/limit 按需展开，兼容现有 ref 与陈旧检测。
4. MicroCompact 已实现却未接入请求路径，直接接线并加强（降低折叠阈值、覆盖 `truncated:true`、保留工具名/ok 状态），零模型调用即可回收旧轮次上下文。
5. `ToolResultMaxBytes` 默认从 16384 下调至 8192，并叠加按工具上限：snapshot 固定上限 8192、只读小操作/写确认 1024、`mcp.list_tools` 半预算、通用 MCP/读取保持配置值。

### 回退策略

- 语义压缩不足时：配置调高/调低 `toolResultMaxBytes`，或回退到 `detail:"full"` 临时仍用旧快照行为；`compactStrategy:"trim"` 可在 LLM 摘要不可用时确定性回退。
- `resultRef` 句柄仅保留最近 32 个 / 10 分钟 / 2MB 内存上限，淘汰后模型仍可用摘要与预览，前端卡片依赖本地已捕获的完整 `fullResult`，不依赖后端句柄长期存在。
- 若未来需要精确 token 预算，再评估 vendor 小体积 tokenizer；当前不引入。

## 4. 同一场景优化前后字节对比（实测）

场景 A：40 张插件卡片页面（含标题、说明、操作按钮），同一 DOM：

| 指标 | 优化前默认 | 优化后默认 | 变化 |
| :--- | ---: | ---: | ---: |
| 快照节点数 | 120 | 60（可 keyword/offset 分页） | -50% |
| 响应 JSON 字节 | 22,330 B | 7,273 B | **-67.4%** |
| 完整模式（`detail:"full"`, maxNodes 300） | — | 41,941 B（205 节点，按需） | 显式开启 |

场景 B：单次工具结果 32,513 B 的 JSON（旧默认 16384 截断 vs 新默认 8192 摘要+句柄）：

| 指标 | 优化前 | 优化后 | 变化 |
| :--- | ---: | ---: | ---: |
| 回传/入上下文 JSON 字节 | 16,598 B | 2,411 B | **-85.5%** |

场景 C：旧轮次（保留最近 1 轮之外）≥256 B 或含 `truncated:true` 的工具结果：不再每轮重发完整 JSON，折叠为约百字节级 `compacted:true` 占位（含 `originalBytes`、140 B 预览、工具名与提示）；存储历史保留完整结果供回退/恢复/导出。

验证命令与结果记录于交付回复；前端门禁 `frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs` 均通过。
