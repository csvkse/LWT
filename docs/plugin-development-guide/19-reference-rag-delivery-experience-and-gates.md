# 19. ReferenceRAG 插件化交付、全流程验收与共性根因门禁经验书

> 适用范围：LWT 插件托管型独立应用（.NET / Node / Go 微服务 + 原生 ESM 前端 + AI 网关对接 + 跨节点远端构建）。
> 沉淀原则：按**分析与处理流程、经验技巧、通用脚本、典型问题与解法**四段式组织，按**共性根因**合并问题并全部绑定可执行的自动化防回归门禁，拒绝流水账与单点补丁。

---

## 一、分析与处理流程（Standard Operating Procedure）

跨节点构建与托管插件交付必须遵循「**先查态、再构建、后切链、必验收、可秒回**」五步闭环：

```mermaid
flowchart LR
    A["1. 只读盘点<br/>进程/SQLite在途任务/版本指针"] --> B["2. 远端优先构建<br/>pfd71 隔离测试 + dotnet publish"]
    B --> C["3. 跨节点安全传包<br/>gzip 魔数过滤 OSC 133 + 解压"]
    C --> D["4. 原子版本切换<br/>停插件 -> 备份 -> ln -sfn + mv -Tf -> 启动"]
    D --> E["5. 真机全流程门禁<br/>12 项 E2E + AI 网关 + 0-Token 实测"]
    E -->|全部 PASS| F["交付归档<br/>清理过渡版本，保留回退基线"]
    E -->|任一 FAIL| G["秒级回退<br/>切回 prev-version + 恢复插件"]
```

### 阶段准入与准出判据

| 阶段 | 准入条件 | 准出判据 |
| :--- | :--- | :--- |
| **1. 只读盘点** | 已获目标节点操作授权 | 确认 SQLite 在途任务（`workflow_runs` / `schedules` / `jobs`）为 0 或已排空；记录 `versions/current` 指向 |
| **2. 远端构建** | 遵循 `REMOTE-BUILD-FIRST` | 隔离目录 `WorkflowSmoke` 0 Error 通过；`dotnet publish -r linux-x64` 生成完整产物包 |
| **3. 安全传包** | 产物包已打包为 `.tar.gz` | 按 gzip 魔数 `1f 8b 08` 剥离远端非交互 Shell 的 OSC 133 序列，解压后二进制与 `wwwroot` 完整 |
| **4. 原子切换** | 保留上一稳定版本目录 | `versions/current` 原子指向新版本；`POST /_control/start` 状态机进入 `HEALTHY` |
| **5. 全流程门禁** | 服务健康且 AI 网关就绪 | `node scripts/verify/reference-rag-e2e-live.mjs` 全量 PASS（0 脏数据残留） |

---

## 二、经验技巧

1. **跨节点 SSH 二进制流防污染（OSC 133 魔数同步）**：
   - 远端容器/宿主机若启用了终端集成（如 VS Code / Shell Integration），非交互 `ssh` 标准输出头部可能混入 `\x1b]133;C\x07`，直接导致 `tar -xzf -` 报 `not in gzip format` 或 `scp` 报 `Received message too long`。
   - **技巧**：读取远端 `.tar.gz` 流时，在首个匹配 gzip 魔数 `[0x1f, 0x8b, 0x08]` 之前丢弃所有前缀字节，再写入本地文件解压。
2. **大文档处理必须与 HTTP 请求解耦（202 Accepted + 持久化状态机）**：
   - 39MB / 2202 万字小说切片耗时约 36s，同步 HTTP 极易撞上反代超时并丢失进度。
   - **技巧**：复用现有 `SqliteDurableWorkflowEngine`，上传带 `autoProcess` 或调用 `/chunk?async=true` 时立即投递 `book_pipeline` 工作流并返回 `202 Accepted` + `runId`，让前端「工作流中心」统一观测进度与取消/重试。
3. **0-Token 普查与冷/热缓存分层验收**：
   - 长篇小说主角与活跃章节分析无需消耗 LLM Token；首次全本 3,416 章普查约 14–22s，二次查询命中版本级内存缓存 < 80ms。
   - **技巧**：验收脚本需同时断言 `MentionCount > 0`、`PeakRange` 非空，并在文档不变时验证缓存生效。
4. **AI 网关独立客户端密钥隔离**：
   - 不要复用其他插件的 AI 网关密钥；通过 `POST /plugins/ai-gateway/api/clients`（需 `confirm: true`）为每个托管应用签发独立 Client Key，先对 `http://127.0.0.1:18096/v1/chat/completions` 做 16-token 连通性探针，再写入业务配置。
5. **精简 ESM Vendor 导出一致性核对**：
   - 无打包工具（Vanilla ESM + `importmap`）项目常将第三方图标库裁剪为局部 `vendor/icons.js`；修改前端布局新增图标时，`node --check` 只能查语法，无法发现“运行时 ESM 导出缺失”。
   - **技巧**：把“解析前端 `import { ... }` 与 `vendor/icons.js` 实际导出清单交叉比对”直接写入自动化门禁。
6. **完整命令隔离验证与只读取证**：
   - 远端构建/切换不能只看聚合输出的“成功”字样；必须整段独立执行，逐步核对退出码与产物摘要（`sha256sum -c`）。
   - 书架/重建验收优先用只读 SQL 核对 `text_blob` 压缩块、`chunk_vectors` 总数与去重数，再结合原始正文比对解释重复（前导空白等）；限流（429 TPM）按批次单独重试，不与其他失败混为一谈。

---

## 三、通用脚本

### 3.1 一键真机全流程验收（含共性根因门禁）
```bash
# pfd70 本地直接运行（自动清理所有测试创建的知识库、计划、笔记与异步运行）
node scripts/verify/reference-rag-e2e-live.mjs

# 输出结构化 JSON 供 CI / 门禁消费
node scripts/verify/reference-rag-e2e-live.mjs --json
```

### 3.2 跨节点安全拉包（自动剥离 OSC 133 前缀）
```javascript
// 复用 scripts/hot-update-bundle.mjs 中的 parseEnvFile / withSshAuth
const magic = Buffer.from([0x1f, 0x8b, 0x08]);
let synced = false, headBuf = Buffer.alloc(0);
ssh.stdout.on('data', chunk => {
  if (synced) { out.write(chunk); return; }
  headBuf = Buffer.concat([headBuf, chunk]);
  const idx = headBuf.indexOf(magic);
  if (idx >= 0) { synced = true; out.write(headBuf.subarray(idx)); headBuf = Buffer.alloc(0); }
});
```

### 3.3 原子版本切换与秒级回退
```bash
# 切换至新版本
ln -sfn rr-20261230-v5 /app/data/plugins_data/volumes/reference-rag/versions/current.tmp
mv -Tf /app/data/plugins_data/volumes/reference-rag/versions/current.tmp \
       /app/data/plugins_data/volumes/reference-rag/versions/current

# 异常秒级回退至基线
ln -sfn rr-964845a /app/data/plugins_data/volumes/reference-rag/versions/current.tmp
mv -Tf /app/data/plugins_data/volumes/reference-rag/versions/current.tmp \
       /app/data/plugins_data/volumes/reference-rag/versions/current
```

### 3.4 只读离线 SQL 与构建产物校验（不依赖外部服务/密钥）
```bash
# 对知识库 SQLite 做只读核对（避免任何写操作）
sqlite3 -readonly "$KB_DB_PATH" "SELECT COUNT(*) FROM chunks WHERE text_blob IS NOT NULL AND LENGTH(text_blob) > 0;"
sqlite3 -readonly "$KB_DB_PATH" "SELECT COUNT(*), COUNT(DISTINCT vector_blob) FROM chunk_vectors;"
# 预设 publish 产物必须在 staging 中校验后再原子切换，禁止 cp 覆盖 current
(cd "$STAGE_DIR" && sha256sum -c publish.sha256)
```

---

## 四、典型问题与解法（按共性根因合并 + 架构对比）

将本轮真机验收暴露的全部问题按 **5 类共性根因** 合并，避免逐点打补丁：

### 根因 1：反代层重负载超时硬编码与挂载前缀正则漂移
- **表现**：39MB 小说上传/切片、冷缓存 0-Token 普查在 25–30s 报 `502 Upstream request timeout`；`^/api/` 锚定正则未匹配带 `/plugins/<id>/api/...` 前缀的请求。
- **解法**：在 [`plugins/reference-rag/lib/bridge.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/reference-rag/lib/bridge.js#L294) 移除行首 `^` 锚定，对重负载路径统一放宽至 `300s`，普通请求 `60s`。
- **防回归门禁**：`E2E-11`（静态 + 在线核验 `bridge.js` 超时策略与无 `^/api/` 锚定错误）。

### 根因 2：长耗时数据摄取同步阻塞，与持久化工作流引擎割裂
- **表现**：书架上传 `autoProcess=chunk` 未入队；`/chunk` `/embed` `/graph` 同步阻塞 HTTP，前端「工作流中心」看不到任务与进度。
- **现有基础设施复用评估**：ReferenceRAG 已内置 `SqliteDurableWorkflowEngine` + SignalR 推送 + `workflow_runs` 状态机，**无需引入 Celery / RabbitMQ / Redis**。
- **业界主流方案对比**：
  - **RAGFlow / Dify**：上传即落盘 + 投递异步任务队列（Celery/Redis），前端轮询或 SSE 订阅任务状态；大文件采用分片上传（如 TUS 协议）。
  - **AnythingLLM**：轻量本地 SQLite + 后台 Worker 串行处理。
  - **本方案选型**：复用现有 `SqliteDurableWorkflowEngine` 新增 `BookPipelineWorkflowHandler`（`book_pipeline`），上传带 `autoProcess` 自动入队，`/chunk` `/embed` `/graph` 支持 `?async=true` 返回 `202 Accepted` + `runId`。
- **防回归门禁**：`E2E-07`（校验 `?async=true` 毫秒级返回 `202` 且工作流中心可查）。

### 根因 3：双轨配置源隐式覆盖（`ActiveModelUrn` vs `ActiveBackend`）
- **表现**：保存 `Chat.ActiveBackend = "OpenAiApi"` 与 AI 网关地址后，因默认值 `Chat.ActiveModelUrn = "local:qwen2.5-..."` 触发 `SynchronizeModelUrnBindings`，被静默重置回 `LocalGguf`。
- **解法**：在 `SettingsController.cs` 中约束仅当未显式指定 `OpenAiApi` 时才由本地 URN 回写；同步清理 `ConfigManager.cs` / `ModelManagementExtensions.cs` 中的旧 `[Obsolete]` CUDA 字段与 `V1ToV2ChatConfigMigration`。
- **防回归门禁**：`E2E-02` + `E2E-12`（校验 AI 网关配置生效，且在携带默认 URN 的保存场景下不被静默覆盖）。

### 根因 4：无打包 ESM 项目的精简 Vendor 导出与业务导入漂移
- **表现**：`MainLayout.js` 引入了 `vendor/icons.js` 未导出的 `@vicons/ionicons5` 图标，语法检查通过但浏览器运行时报错。
- **解法**：全部 29 项子菜单图标收敛至 `vendor/icons.js` 实际导出的 32 个图标。
- **防回归门禁**：`E2E-10`（自动解析 `MainLayout.js` 全部 `@vicons/ionicons5` 导入并与线上 `vendor/icons.js` 导出清单交叉核验）。

### 根因 5：非交互 SSH 终端控制序列污染二进制流
- **表现**：`ssh ... tar -czf - | tar -xzf -` 与 `scp` 因远端输出 `\x1b]133;C\x07` 失败。
- **现有基础设施复用评估**：复用 [`scripts/hot-update-bundle.mjs`](file:///data/lwt/works/csharp/web/WebToolForLinux/scripts/hot-update-bundle.mjs) 的 `withSshAuth`，流式拉包统一按 gzip 魔数同步剥离前缀，无需引入额外第三方传输库。

### 根因 6：远端构建预设直接覆盖运行目录

- 派发前逐行核对完整命令，包括 publish 后续操作。发现写入运行目录时停止构建，改用隔离目录。构建成功、部署完成和业务恢复分别验收。
- 本次预设执行 cp 时遇到 Text file busy，随后书架返回 503。经授权，核对修复版与运行目录，备份程序和数据并逐文件比对，仅重启 RR。确认 HEALTHY 后继续读书架、查原文。备份来自故障后，不能当作升级前版本。
- 待接入 RR-BUILD-ISOLATION-01：隔离输出允许通过，直接或经变量写入 current 的预设应阻断。另行授权发布时先校验产物，保留上一版可回退。current 为真实目录时不可直接套用符号链接切换。

### 根因 7：重建遗漏压缩正文，向量换代未同步书籍状态

- 旧快照 6,849 个切片中有 6,366 个按旧读取路径会产生空输入。优先使用有效 embedding_text，否则通过 ChunkTextCodec.Decode 解码 text 和 text_blob。空输入须阻止切换。既有错误向量需另行重建，先核实费用授权。
- 影子表切换和回滚均须在同一事务中按启用切片与有效向量重算书籍状态，保留解析诊断。单书向量化与 Token 统计须遍历所有页，每页上限 200。图谱读取没有该分页缺陷。
- 已有 BookshelfModeTests 覆盖压缩正文、自定义输入、换代回滚及第 201 个切片。此前隔离验证通过后端 50 项、前端 2 项。待接入 RR-TEXTBLOB-REBUILD-02：重建路径变更时运行这些测试，缺失末页、输入失真或回滚状态不符均失败。

### 根因 8：只核对向量条数会漏掉重复输入

在每个书架的一致性副本上以只读模式执行。缺失向量或无可用正文须排查。重复组需按切片 ID 回查解压正文、前导空白和自定义输入，不能仅按去重率判失败。

```sql
SELECT COUNT(*) AS enabled_chunks, COUNT(v.chunk_id) AS covered,
       COUNT(DISTINCT v.vector_blob) AS distinct_vectors,
       COUNT(CASE WHEN COALESCE(c.embedding_text,'')='' AND COALESCE(c.text,'')=''
                  AND COALESCE(length(c.text_blob),0)=0 THEN 1 END) AS empty_inputs
FROM chunks c LEFT JOIN chunk_vectors v ON v.chunk_id=c.id WHERE c.enabled=1;

SELECT COUNT(*) AS duplicate_groups, COALESCE(SUM(n*(n-1)/2),0) AS duplicate_pairs
FROM (SELECT COUNT(*) AS n FROM chunk_vectors v JOIN chunks c ON c.id=v.chunk_id
      WHERE c.enabled=1 GROUP BY v.dimension,v.vector_blob HAVING COUNT(*)>1);
```

- 本次易经、道家、中医书架各 13、15、5 本，BGE-M3 1024 维向量各 2556、3655、799 条，去重后各 2495、3655、799 条。61 对重复中 60 对正文相同，余下 1 对观察到前导空白差异。数字仅作本次基线。
- 429 TPM 限流后核对任务终态和当前代次，仅对失败书架单独重试。最终 33 本 Ready。检索时检查 outcome、noMatchReason 和正文。跨库「阴阳之道」命中，「火箭发动机故障排查」拒绝。中文标点匹配已修，白话「疾病尚未发生时怎样预防」仍为 no_match，保留为待改进样本。不得把候选条目当作有效命中。
