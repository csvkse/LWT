# ReferenceRAG 用户全流程自动化验收方案与真机测试报告

> 目标环境：`pfd70`（`linuxwebtool-prodfordev`，`http://192.0.2.70:5272/plugins/reference-rag/`）
> 自动化脚本：[`scripts/verify/reference-rag-e2e-live.mjs`](file:///data/lwt/works/csharp/web/WebToolForLinux/scripts/verify/reference-rag-e2e-live.mjs)
> 编写日期：2026-12-30

---

## 1. 测试工程目标与范围

本方案结合软件工程（用例建模、时序图、状态机）与软件测试工程（等价类划分、边界值分析、判定表、需求可追溯矩阵 RTM），对 ReferenceRAG 在 LWT 插件托管模式下的**完整用户旅程**进行端到端真机验收，自动发现功能缺陷、契约漂移与配置隐患，并确保所有测试数据执行完毕后自动清理（只测不留脏数据）。

---

## 2. 系统架构与用户全流程设计（SE/TE 图表）

### 2.1 用户全流程用例与阶段流转（Flowchart）

```mermaid
flowchart LR
    U["用户 / 自动化脚本"] --> S1["S1 认证与控制面探活"]
    S1 --> S2["S2 AI 网关与模型配置校验"]
    S2 --> S3["S3 知识库生命周期 CRUD"]
    S3 --> S4["S4 工作流运行/分页/乐观锁/边界防护"]
    S4 --> S5["S5 计划调度预览/创建/手动派发/清理"]
    S5 --> S6["S6 模板版本冲突与前端路由 MIME"]
    S6 --> R["结构化验收报告 + 缺陷清单"]
```

### 2.2 端到端交互时序图（Sequence Diagram）

```mermaid
sequenceDiagram
    actor User as 用户 / E2E 脚本
    participant LWT as LWT WebHost (:5270/:5272)
    participant Bridge as reference-rag Bridge
    participant RR as ReferenceRAG.WebHost (:18127)
    participant GW as AI Gateway (:18096)

    User->>LWT: POST /api/Auth/Login
    LWT-->>User: JWT Token
    User->>LWT: GET /plugins/reference-rag/_control/status
    LWT->>Bridge: 代理控制面请求
    Bridge-->>User: fsm.state = HEALTHY
    User->>LWT: GET /plugins/reference-rag/api/settings
    LWT->>RR: 反向代理
    RR-->>User: Chat.OpenAiApi (Endpoint=127.0.0.1:18096/v1)
    User->>GW: POST /v1/chat/completions (stable-code-latest)
    GW-->>User: 200 OK
    User->>LWT: POST /plugins/reference-rag/api/workflows (commandId)
    LWT->>RR: 启动运行 + 幂等去重
    RR-->>User: 202 Accepted (runId, version)
    User->>LWT: POST /api/workflows/{id}/pause?expectedVersion=stale
    RR-->>User: 409 Conflict (乐观锁拦截)
    User->>LWT: POST /api/workflows/{id}/pause?expectedVersion=current
    RR-->>User: 200 OK (Paused, version+1)
    User->>LWT: POST /plugins/reference-rag/api/schedules/preview
    RR-->>User: 200 OK (未来 5 次触发时间)
```

### 2.3 工作流运行状态机（State Diagram — 测试状态迁移覆盖）

```mermaid
stateDiagram-v2
    [*] --> Queued: StartRunAsync
    Queued --> Paused: Pause (expectedVersion 匹配)
    Queued --> Running: Worker 领取租约
    Queued --> Cancelled: Cancel (expectedVersion 匹配)
    Paused --> Queued: Resume (expectedVersion 匹配)
    Paused --> Cancelled: Cancel
    Running --> Pausing: Pause
    Running --> Cancelling: Cancel
    Running --> Finalizing: 全部步骤完成
    Running --> Reconciling: 租约过期恢复
    Finalizing --> Completed: 汇总成功
    Finalizing --> PartialSuccess: 部分步骤失败
    Finalizing --> BudgetExceeded: 超出 Token 预算
    Cancelling --> Cancelled: 步骤退出
```

---

## 3. 测试设计方法（等价类、边界值与判定表）

### 3.1 等价类与边界值设计

| 测试对象 | 有效等价类 | 无效等价类 / 边界值 | 预期结果 |
| :--- | :--- | :--- | :--- |
| `GET /api/workflows` 分页 | `limit=1, offset=0`、`limit=20, offset=0` | `limit=0` / `limit=999` / `offset=-1`（应被 Clamp 保护） | `200 OK` + `X-Total-Count` 头 |
| `POST /api/workflows` 输入 | 合法 `workflowType` + 安全 JSON Payload | 未知 `workflowType`、Payload 含内联 `apiKey`/`endpoint` | `400 BadRequest` |
| `POST /api/workflows/{id}/pause` 乐观锁 | `expectedVersion == currentVersion` | `expectedVersion == currentVersion + 99`（过期版本） | 匹配 `200`；过期 `409 Conflict` |
| `POST /api/workflows/definitions` 模板版本 | `version == currentMaxVersion` | 重复提交旧 `version` | 首次 `200`；冲突 `409 Conflict` |
| `POST /api/schedules/preview` | 合法 `intervalSeconds=3600` | 非法 cron/零间隔 | 合法 `200` 返回 5 次预览；非法 `400` |

### 3.2 需求可追溯矩阵（RTM）

| 用例编号 | 所属阶段 | 覆盖能力 | 自动化断言点 |
| :--- | :--- | :--- | :--- |
| `E2E-01` | S1 控制面 | LWT 登录、Bridge 健康、SignalR 协商 | HTTP 200 + `fsm.state === 'HEALTHY'` + `connectionToken` |
| `E2E-02` | S2 AI 网关 | AI 网关配置与模型连通性 | `Endpoint === 'http://127.0.0.1:18096/v1'`、`ApiKeyConfigured === true`、`ActiveBackend === 'OpenAiApi'` |
| `E2E-03` | S3 知识库 | 知识库创建、查询、删除自清理 | 创建 `200/201` -> 列表可见 -> 删除后不可见 |
| `E2E-04` | S4 工作流 | 契约防护、分页头、乐观锁、状态迁移 | 非法输入 `400`、`X-Total-Count` 非空、过期版本 `409` |
| `E2E-05` | S5 调度中心 | 计划预览、创建、查询、暂停、删除自清理 | 预览返回 5 条、创建后可查、删除后清理干净 |
| `E2E-06` | S6 前端与模板 | 深链接 MIME、ESM 模块 | `/dashboard` `text/html`、`registry.js` / `MainLayout.js` `text/javascript` |
| `E2E-07` | S7 书架异步流 | `book_pipeline` 异步工作流 | `POST /books/{id}/chunk?async=true` 返回 `202 Accepted` + 工作流中心可查 |
| `E2E-08` | S8 0-Token 普查 | 2202 万字角色与活跃章节普查 | `TopEntities` 非空、`MentionCount > 0`、`PeakRange` 完整 |
| `E2E-09` | S9 全文检索 | BM25 关键词检索 | `GET /api/BM25Index/search?query=玫瑰&topK=5` 返回 `200` + 命中结果 |
| `E2E-10` | S10 菜单图标 | 29 项子菜单独立语义图标 | `MainLayout.js` 包含完整 `itemIcons` 映射无退化 |

---

## 4. 自动化脚本执行方法

```bash
# 在 pfd70 本地直接运行全流程真机验收（默认自动清理测试数据）
node scripts/verify/reference-rag-e2e-live.mjs

# 输出 JSON 报告供 CI/门禁消费
node scripts/verify/reference-rag-e2e-live.mjs --json
```

---

## 5. 真机验收执行记录与缺陷优化闭环

### 5.1 2026-12-30 真机验收结果（`pfd70` · `rr-20261230-v2`）

| 用例编号 | 阶段 | 状态 | 耗时 | 实测结果 |
| :--- | :--- | :--- | :--- | :--- |
| `E2E-01` | S1 控制面与 SignalR | **PASS** | 14ms | `fsm=HEALTHY`, `endpoint=http://127.0.0.1:18127`, SignalR `negotiate` 正常 |
| `E2E-02` | S2 AI 网关配置 | **PASS** | 10ms | `backend=OpenAiApi`, `Endpoint=http://127.0.0.1:18096/v1`, `model=stable-code-latest`, `ApiKeyConfigured=true`（已通过 AI 网关独立客户端密钥 `ck_025367f7d0229aaa` 实测 `200 OK`） |
| `E2E-03` | S3 知识库 CRUD | **PASS** | 48ms | 创建 -> 列表可见 -> 自动删除清理闭环 |
| `E2E-04` | S4 工作流中心 | **PASS** | 31ms | `X-Total-Count=0`、非法类型与内联密钥均返回 `400`、过期版本乐观锁返回 `409` |
| `E2E-05` | S5 调度中心 | **PASS** | 63ms | `previewCount=5`、计划创建/详情/自动删除清理闭环 |
| `E2E-06` | S6 前端与 MIME | **PASS** | 19ms | `/dashboard`、`/workflows/runs`、`/workflows/schedules`（`text/html`）及 `/app/navigation/registry.js`（`text/javascript`）全部通过 |

### 5.3 2026-12-30 扩展 10 项全流程真机验收结果（`pfd70` · `rr-20261230-v3`）

| 用例编号 | 阶段 | 状态 | 耗时 | 实测结果 |
| :--- | :--- | :--- | :--- | :--- |
| `E2E-01` | S1 控制面与 SignalR | **PASS** | 14ms | `fsm=HEALTHY`, `endpoint=http://127.0.0.1:18127` |
| `E2E-02` | S2 AI 网关配置 | **PASS** | 8ms | `backend=OpenAiApi`, `model=stable-code-latest` |
| `E2E-03` | S3 知识库 CRUD | **PASS** | 58ms | 创建 -> 列表可见 -> 自动删除清理 |
| `E2E-04` | S4 工作流中心 | **PASS** | 26ms | `X-Total-Count=3`, 非法输入 `400`, 过期版本 `409` |
| `E2E-05` | S5 调度中心 | **PASS** | 23ms | `previewCount=5`, 计划创建/查询/自动删除清理 |
| `E2E-06` | S6 前端与 MIME | **PASS** | 21ms | 5 条核心路由与 ESM 模块 MIME 全部通过 |
| `E2E-07` | S7 书架异步工作流 | **PASS** | 34ms | `202 Accepted`, `runId=d7d745bf01524dbdb8fb661824b707bd` |
| `E2E-08` | S8 0-Token 普查 | **PASS** | 21.9s | `top1=玫瑰(12274次, 峰值201-400)`，冷缓存全本 3416 章通过 |
| `E2E-09` | S9 BM25 全文检索 | **PASS** | 18ms | `status=200, hits=5` |
| `E2E-10` | S10 子菜单独立图标 | **PASS** | 7ms | 29 项独立图标映射在线生效 |

**汇总**：`10/10 passed, 0 failed`。

### 5.2 真机验收发现的问题与优化记录

1. **配置保存时 `ActiveModelUrn` 静默覆盖 `ActiveBackend` 问题**：
   - **现象**：仅修改 `Chat.ActiveBackend = "OpenAiApi"` 与 `Chat.OpenAiApi` 并保存后，若 `Chat.ActiveModelUrn` 仍保留默认值 `local:qwen2.5-7b-instruct-q4_k_m`，`SettingsController.SynchronizeModelUrnBindings` 会将其静默重置回 `LocalGguf`。
   - **处理**：已在 pfd70 显式清空 `Chat.ActiveModelUrn` 并保存 `ActiveBackend = "OpenAiApi"`，`E2E-02` 复测通过；后续可在前端保存配置时自动联动清空/切换 `ActiveModelUrn`，避免用户误配。
2. **计划预览接口入参契约校验**：
   - **现象**：`POST /api/schedules/preview` 复用 `CreateScheduleRequest` 强校验（要求 `targetPayloadJson` 含 `knowledgeBaseId`、`misfirePolicy`、`concurrencyPolicy`、`maxTotalTokens > 0`），缺省参数直接返回 `400`。
   - **处理**：已在 E2E 脚本中对齐完整契约并验证 5 次预览输出正常。
