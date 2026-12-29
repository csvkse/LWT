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
