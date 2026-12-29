# ReferenceRAG 首发任务进度与执行计划

2026-12-30 · 以工作区为准。完成实现、通过自动测试、目标节点验收分别记录。未经验证的外部效果不得自动重放。

## 任务与依赖

|编号|工作内容|完成判据|状态|
|---|---|---|---|
|N|统一菜单、共享面板、日志分流|23 项可达，根路径、挂载路径和模拟 hash 回归|本地通过，未上线|
|A|冻结五类工作流与笔记契约|单文档限制、非法输入与未知类型拒绝、消费者清单|进行中|
|B|状态机、领取、恢复、费用|W01、02、06、12 并发、崩溃和对账验证|待实施|
|C|调度、同步、监听|W03–05 原子派发、补偿和索引可查|依赖 B|
|D|运行、计划和扫描操作|五类可查，合法命令与冲突反馈|依赖 A–C|
|E|模板、预设、成果、笔记与首页|W07–10 联动、权限、撤权、无重复写|依赖 D|
|R|成套交付|W11–12、UI-03、实机还原及故障演练|未部署|

## 放行规则

按[工作流方案](reference-rag-workflow-center-and-reliability-plan.md)第 7、8 节验收。先在隔离目录使用合成数据，核对计划、运行、外部作业和笔记，再冻结原触发器、一致备份并演练还原。遇到未核清的费用或外部效果，停止派发并人工核对。保留原知识库、原工作流数据及配置。

[导航方案](reference-rag-navigation-architecture-plan.md)决定菜单归属。[稳定性方案](reference-rag-workbench-navigation-and-stability-plan.md)决定压力测试与跨页面验收。DAG、审批、批量写入等 F 包仅作后续评估。

## 2026-12-30 实施记录

|任务|已实现和验证|尚未证明或需补齐|
|---|---|---|
|A|五类运行共享入口，工作流和调度响应统一 camelCase，拒绝内联模型密钥和端点，限制单文档笔记写回|OpenAPI 快照、全部 CLI 和桌面端消费者回归|
|B|原子领取、定时续租、暂停与取消意图、汇总前检查、部分失败识别、预算预检、汇总计量、命令 ID 去重、过期租约转 Reconciling|版本列已递增，客户端命令仍未全面校验预期版本。保守估算不能替代服务商回执账本。未知结果须人工核对，未自动重放|
|C|同库事务写入计划、运行和派发记录，手动执行保持周期，监听冷却尾部补扫，保存 jobId 并等待索引作业终态|监听器在进程中断时的持久补偿、混合触发跨来源合并、长期运行外部作业的独立调度|
|D|运行筛选和步骤详情、控制、显式重新运行、计划编辑、五次时间预览和历史、四种扫描策略|重新运行是新任务，不能当作只重试失败步骤。当前最近 100 条，未做全历史分页|
|E|模板草稿与不可变版本、预设维护、成果对照、笔记编辑和幂等写回、规则修订发布与恢复、首页摘要、按身份保存菜单偏好|全局集合拒绝受限密钥，尚无逐资源投影。匿名会话不持久化。阅读器原文定位、规则快照固定、通知去重和完整审计仍需补齐|
|R|隔离构建、前端 256 项、五组模拟浏览器、工作流与笔记 SQLite 测试、临时服务 HTTP 验证|真实模型收费、桌面 IPC、磁盘满、故障恢复与完整 W01–W12 验收未覆盖|

### 导航和接口

首发工作区已注册 29 项。运行管理在 `/workflows/runs`，支持 `?run=<id>`。模板在 `/workflows/definitions`，计划在 `/workflows/schedules`，策略在 `/workflows/scan-policies`。查看成果用 `/analysis/results`，维护笔记用 `/notes`，普查预设用 `/governance/presets`。对照依据为前端 `app/navigation/registry.js`。

写操作要求 `index:write`。运行与模板读取要求 `index:read`。聚合集合涉及多个知识库，受限凭据按拒绝处理。应在后续按资源绑定后再开放。客户端只应发送业务参数，服务端读取模型连接配置。命令重复提交使用同一 commandId 和相同请求体。重新运行须显式确认。

### 隔离复现

在远端独立工作目录，用当前 RR 源码和 .NET 10 执行以下命令。测试不连接现有业务数据。

```sh
dotnet run --project tests/WorkflowSmoke -p:GpuBackend=remote
dotnet build Host/ReferenceRAG.WebHost -p:GpuBackend=remote
python3 tests/WorkflowSmoke/web_smoke.py
cd Business/ReferenceRAG.Business/wwwroot
node check.mjs
node --import ./tests/importmap-loader.mjs --test tests/*.test.mjs
node ../../../scripts/verify-subpath-and-frontend-gates.mjs
node tests/e2e-workbench.mjs
```

浏览器测试需要 playwright-core 和可用 Chromium，可设 CDP_HTTP 指向隔离浏览器。HTTP 测试仅使用临时目录及回环端口，验证深链接 MIME、非法输入拒绝、模板版本冲突、计划预览、手动派发和运行关联。

### 切换前检查与恢复

原库只读盘点发现 workflow_runs、schedules、connector_scan_policies、jobs、knowledge_bases 均为 0。切换前重新核查。在 RR 停止后保存 data 和插件代码，保留旧版本目录；通过 versions/current 原子切换，插件仅热更 reference-rag。适配器明确指定独立 RR_WORKFLOW_DIRECTORY，禁止混用旧库。未通过健康、资源、WebSocket 或浏览器验收时，停止新 RR，保存失败现场，恢复旧版本指针、插件及原数据，再次确认服务健康。如出现新外部写入则先核账。

### pfd70 切换与在线验收结果（2026-12-30）

- 切换前二次复核：`catalog.db`、`schedules.db`、`workflows.db` 均为 0 条业务记录，无在途任务。
- 备份与切换：已停用旧插件并备份至 `/app/data/plugins_data/volumes/reference-rag/backups/pre-20261230/`（`data.tar.gz`、`plugin.tar.gz`、`prev-version.txt`=`rr-964845a`）；已从 pfd71 拉取 `rr-package` 至 `versions/rr-20261230` 并原子切换 `versions/current -> rr-20261230`，同步 `plugins/reference-rag`（`plugin.json`、`lib/`、`ui/`）。
- 在线验收：经 `POST /plugins/reference-rag/_control/start` 启动成功，状态机进入 `HEALTHY`（端口 `18127`），独立目录 `RR_WORKFLOW_DIRECTORY=/app/data/plugins_data/volumes/reference-rag/data/data/system/workflow-center` 生效；`/plugins/reference-rag/dashboard`（`200 text/html`）、`/plugins/reference-rag/app/navigation/registry.js`（`200 text/javascript`）、`/plugins/reference-rag/api/schedules`（`200 application/json`）、`/plugins/reference-rag/hubs/index/negotiate?negotiateVersion=1`（`200 application/json`）均通过。
- 剩余项补齐（`rr-20261230-v2`）：
  - **D 运行历史全量分页**：`IDurableWorkflowEngine.ListRunsAsync` 新增 `offset` 参数及 `CountRunsAsync`，`GET /api/workflows?limit=&offset=` 返回 `X-Total-Count` 响应头并向后兼容原数组格式。
  - **B 客户端命令乐观锁**：`WorkflowRunRecord` 暴露 `version` 字段，`pause` / `resume` / `cancel` 支持 `expectedVersion` 参数校验，版本过期时返回 `409 Conflict`。
  - **隔离验证与上线**：已补充至 `tests/WorkflowSmoke/Program.cs` 并在 pfd71 全量通过；已发布并切换至 `versions/rr-20261230-v2`（PID `3914306`，`HEALTHY`），线上验证 `GET /plugins/reference-rag/api/workflows?limit=1&offset=0` 返回 `200` 及 `X-Total-Count: 0`。
