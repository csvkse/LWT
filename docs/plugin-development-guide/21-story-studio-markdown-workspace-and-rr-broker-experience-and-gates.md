# 21. 故事工坊原生 Markdown 工作区与 ReferenceRAG 跨插件契约治本经验书与门禁

> 适用范围：LWT 插件托管型创作类应用（Go 微服务 + 原生 ESM 前端）与同节点兄弟插件（ReferenceRAG）经 `PluginBroker` 联动的场景。
> 沉淀原则：按**分析与处理流程、经验技巧、通用脚本与命令范式、典型问题与共性根因解法**四段式组织；每个根因只写一次，并绑定可机检门禁 `STORY-RAG-GATE-01~03`，拒绝流水账与单点补丁。

---

## 一、分析与处理流程（Standard Operating Procedure）

跨插件联动故障一律按「**先证伪假设、再定位首次偏离、后对齐契约**」三步取证，禁止直接调超时/加重试：

```mermaid
flowchart LR
    A["1. 读宿主契约源<br/>PluginUniversalMatrixModels.cs"] --> B["2. 抓真实请求/响应<br/>字段名 + 信封结构 + 状态码"]
    B --> C{"3. 首次偏离在哪一层?"}
    C -->|字段不匹配 / 400| D["契约漂移<br/>对齐 pluginId/actionOrPath/payload"]
    C -->|200 但冷查询 4~7.5s| E["超时预算错配<br/>HTTP 超时 < 上游 P95"]
    C -->|降级召回越界| F["安全降级边界缺失<br/>受限 kbIds 不得回退 BM25"]
    D --> G["补单测 + 静态门禁"]
    E --> G
    F --> G
    G --> H["真机复验：首次命中 / 二次缓存 / 多轮零超时"]
```

### 阶段准入与准出判据

| 阶段 | 准入条件 | 准出判据 |
| :--- | :--- | :--- |
| **1. 契约对齐** | 已读取宿主 `PluginInvokeRequest` / `PluginInvokeResponse` 定义 | 调用方请求字段名、payload 类型、响应解包三者与宿主完全一致 |
| **2. 状态语义** | 已确认 Broker 返回的是 HTTP 状态码还是信封内 `statusCode` | `Health()` 对 `>=400` 一律判非健康，绝不落回 `STOPPED` 静默态 |
| **3. 超时预算** | 已实测上游冷/热检索耗时分布 | 调用方 HTTP 超时 ≥ 上游冷查询 P95，且熔断仅对真实不可用触发 |
| **4. 安全降级** | 已确认受限检索携带范围约束 | 有 `kbIds` 时禁止无范围回退，且结果再按 `kbId` 过滤一次 |
| **5. 真机复验** | 契约、超时、降级三项均改完 | 多轮 AI 联动零超时、连续命中、旧令牌/越权场景被拒绝 |

---

## 二、经验技巧

1. **先看宿主的模型定义，再写调用方结构体**：
   - Go 侧结构体的 `json` tag 必须逐字抄自宿主 C# 模型（`pluginId` / `actionOrPath` / `payload` 为 string / `method`）。任何自创字段（如 `targetPluginId`、`operation`）都不会被宿主反序列化，表现为 **HTTP 400 + 空 body**。
   - **技巧**：门禁直接禁掉旧字段名出现，比事后读日志快一个数量级（见 `STORY-RAG-GATE-01`）。
2. **Broker 响应是信封，不是裸 body**：
   - `/api/Plugins/Invoke` 返回 `{ success, statusCode, output, error }`，业务 JSON 藏在 **string 类型的 `output`** 里。只做 `json.Unmarshal(resp.Body)` 会把整层信封当业务数据，解析失败后极易被误判为"服务未就绪"。
   - **技巧**：解包判据用「`success` 字段存在」而非「解包成功」；`statusCode == 0` 时按 `success` 与 HTTP 状态码回退推导内层码。
3. **健康探针必须拦截 4xx**：
   - `Health()` 若只判"请求没抛错"，则 400 会被当作无响应体 → 解析出零值结构 → `ready=false` → 报文显示 `STOPPED`，把**契约错误伪装成插件停机**，排查方向被彻底带偏。
   - **技巧**：`Forbidden/NotFound` 走守卫状态（`DENIED/BLOCKED`），其余 `>=400 || ==0` 一律 `ERROR` 并带 `HTTP <code>`。
4. **超时预算要靠实测 P95，而不是主观"感觉"**：
   - 实测 RR Hybrid 冷查询 4.2s~7.5s；调用方 2.5s/4s 超时 → 必然超时 → 触发熔断器冷却 → 后续请求被"闸门"直接跳过，看起来像"RAG 没数据"其实是**自己熔断了自己**。
   - **技巧**：探针（`health` 1.5s）与业务检索（`rag/search` 12s）用**不同预算**；`rag/sources` 取 5s 中间档；熔断阈值与冷却时间必须配合超时一并调，否则长超时会放大熔断窗口。
5. **LRU 缓存 + 缓存版本 = 廉价的二次命中**：
   - 首查 233ms 命中 3 条、二次 LRU 缓存 10ms。缓存 key 必须拼上 `CacheVersion`（记忆快照令牌），否则改稿后读到旧片段。
6. **受限检索的安全降级边界**：
   - `bridge.js` 的 BM25 回退接口只接受 `query` + `topK`，**无法限定知识库范围**。若在有 `kbIds` 的情况下回退，就会把其他作品的切片召回进当前作品，属于**跨作品越界泄露**。
   - **技巧**：回退条件写成 `rawHits === null && kbIds.length === 0 && enableBm25Fallback !== false`；并在结果层再按 `kbIds.includes(h.kbId)` 过滤一次（双保险，防上游忽略范围参数）。
   - 配合 `plugin.json` 的 `security.allowedCallers: ["story-studio"]`，把"谁能调我"和"我能查谁"分开治理。

---

## 三、通用脚本与命令范式

### 3.1 契约门禁（本次新增，零依赖、可机检）

```bash
node scripts/verify-ui-and-agent-contracts.mjs
# 退出码 0 = 全部契约成立；1 = 打印失败项
```

三条门禁对应的注释标签：

| 门禁 | 检查对象 | 失败判据 |
| :--- | :--- | :--- |
| `STORY-RAG-GATE-01` | `plugins/story-studio/internal/rag/client.go` | 出现 `targetPluginId` / `"operation"` 旧字段；缺 `pluginId` + `actionOrPath` + string `payload`；未解包信封 `success`；`Health()` 未拦 `>=400` |
| `STORY-RAG-GATE-02` | `plugins/reference-rag/lib/bridge.js` + `plugin.json` | 回溯 BM25 条件缺 `!kbIds.length`；缺 `knowledgeBaseIds` 透传或 `kbIds.includes(h.kbId)` 结果过滤；`allowedCallers` 未收敛到 `story-studio` |
| `STORY-RAG-GATE-03` | 本册经验书 + 指南 README | 四大章节缺失、未含 `STORY-RAG-GATE-01` 映射、README 未登记本册链接 |

### 3.2 只读契约核对（不触碰业务数据、不打印凭据）

```bash
# 宿主契约源：字段名的唯一权威来源
grep -n "PluginId\|ActionOrPath\|Payload\|Success\|StatusCode" \
  src/LinuxWebTool.*/Models/PluginUniversalMatrixModels.cs 2>/dev/null | head -40

# 调用方是否残留自创字段（应为空）
grep -rn "targetPluginId\|\"operation\"" plugins/story-studio/internal/rag/ || echo "contract ok"

# 超时预算是否与实测 P95 对齐（应看到 12s / 5s / 1.5s 三档）
grep -rn "time.Second\|TimeoutMs" plugins/story-studio/internal/rag/client.go plugins/story-studio/internal/service/rag.go

# 受限检索是否保留安全降级边界
grep -n "kbIds.length" plugins/reference-rag/lib/bridge.js
```

### 3.3 局部读写性能取证口径（Markdown 工作区）

```bash
# 单章保存 p50/p95 必须以"单章独立计时"为单位，禁止整书导出计时冒充
# 10 / 100 / 1000 章工作区分别连续编辑，记录 p50/p95 与锁等待
```

- 已实现版本实测：10/100/1000 章单章保存 p50/p95 稳定在 **12~15ms**，斜率平坦 ⇒ O(1) 局部读写成立。
- 判据：单章保存**不得读取其他章正文**；RR 离线不得阻塞保存（RR 故障只影响召回）。

### 3.4 真机复验摘要（本次基线，仅作参照不作常量）

- RR Hybrid 冷查询：首查 233ms 命中 3 条；二次 LRU 缓存 10ms。
- 10 轮 AI 通用助手联动 RR 创作 **19,708 字**，全程零超时；连续 7 轮稳定命中 4 条 RR 片段。
- 结论：超时调优后熔断器不再误开，装饰性降级消失。

---

## 四、典型问题与共性根因解法

### 根因 1：跨插件调用契约漂移（自创字段 + 未解包信封 → 400 被误判为停机）
- **症状**：`story-studio` 调用 `reference-rag` 恒返回 HTTP 400，健康面板却显示 `STOPPED`，日志无有效业务错误。
- **证据**：`client.go` 曾发送 `targetPluginId` / `operation` 且 payload 为对象；宿主 `PluginUniversalMatrixModels.cs` 定义的是 `pluginId` / `actionOrPath` / string `payload`，响应为 `PluginInvokeResponse{success,statusCode,output,error}`；`Health()` 未拦截 4xx，零值解析后落回 `STOPPED`。
- **首次偏离**：调用方结构体 tag，而非宿主路由或权限。
- **统一修复点**：`plugins/story-studio/internal/rag/client.go` —— 对齐 `brokerInvokeReq` / `brokerInvokeResp`，`invoke()` 统一解包信封并推导内层状态码，`Health()` 对 `>=400 || ==0` 判 `ERROR`、`403/404` 走守卫状态。
- **回退**：契约层为纯请求封装，回退只影响诊断口径，不影响本地写作数据。
- **防回归门禁**：`STORY-RAG-GATE-01`（禁旧字段 + 断言新字段/信封解包/4xx 拦截）。

### 根因 2：超时预算与上游 P95 错配，导致"必然超时 → 误熔断"自锁
- **症状**：RAG 长期无召回，报文显示 `skipped: timeout/circuit_open`；但 RR 服务本身 `HEALTHY`。
- **证据**：pfd71 实测冷查询 4.2s~7.5s，调用方默认 2.5s/4s；一次超时即累计失败，`circuitOpenCooldown` 内所有请求被闸门跳过。
- **统一修复点**：`Search` 默认超时 12s、`service.RAGSearch` 显式 12s、配置缺省 `TimeoutMs=12000`；`Sources` 5s、`health` 1.5s 分级。
- **判断技巧**：区分"上游不可用"（应跳过）与"我这边熔断了"（应调预算），熔断日志必须能区分 `timeout` / `concurrency_limit` / `unavailable` / `http_4xx`。
- **防回归门禁**：`STORY-RAG-GATE-01` 附带断言 12s/5s 两档预算存在，防止被后人改回"更保守"的小值。

### 根因 3：受限检索缺少安全降级边界（范围约束在降级路径上丢失）
- **症状**：限定知识库的检索偶发召回其他作品内容（跨作品越界）。
- **证据**：`bridge.js` BM25 回退仅传 `query` + `topK`，无 `kbIds`；主路径失败即降级，范围约束被静默丢弃。
- **统一修复点**：回退条件增加 `!kbIds.length` 前置；主路径透传 `knowledgeBaseIds`；结果层二次 `kbIds.includes(h.kbId)` 过滤；`plugin.json` 收敛 `security.allowedCallers: ["story-studio"]`。
- **判断技巧**：任何"降级/兜底分支"都要问一句——**降级后还守得住上层作用域吗？** 守不住就应当直接失败，而不是扩大召回面。
- **防回归门禁**：`STORY-RAG-GATE-02`。

### 根因 4：原生 Markdown 工作区的版本/令牌语义（并入本册，不再单列）
- 仅修改摘要不得刷新 `body_hash`（否则触发无意义重索引）；等长改写要重置 `indexed` 并让**旧令牌**（旧 revision/hash）确认请求被 **409** 拒绝；未绑定 `story_memory` 知识库时确认操作同样 **409**。
- 事务流程统一顺序：暂存 → 事务日志（目标路径/新旧哈希/操作类型）→ 原子替换单文件 → 同步父目录 → 写提交标记 → 通知索引队列。纳入/撤回/删除/撤销全走同一流程，移动禁止覆盖已有目标。
- **技巧**：`body_hash`（当前正文）与"最后成功索引哈希"必须是两个字段；合二为一就会在"改了摘要未重索引"时丢掉一致性判据。

---

## 五、门禁映射总表

| 门禁 | 位置 | 覆盖根因 |
| :--- | :--- | :--- |
| `STORY-RAG-GATE-01` | `scripts/verify-ui-and-agent-contracts.mjs` | 根因 1（契约漂移 + 4xx 误判）、根因 2（超时预算） |
| `STORY-RAG-GATE-02` | 同上 | 根因 3（受限检索安全降级 + 调用方收敛） |
| `STORY-RAG-GATE-03` | 同上 | 本册经验书存在性与 README 登记一致性 |
