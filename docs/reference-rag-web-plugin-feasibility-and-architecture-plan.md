# ReferenceRAG Web 插件 (`reference-rag`) 可行性调研与架构设计方案（方案 A：容器内独立常驻内嵌版）

> **文档状态**：方案设计 v2.0（已定稿方向：方案 A —— 容器内独立常驻微服务插件 + `Remote/Slim` 远端向量档位）
> **制定日期**：2026-12-29
> **目标插件 ID**：`reference-rag`
> **参考项目**：[`ReferenceRAG`](file:///data/lwt/works/csharp/web/ReferenceRAG)
> **对标插件**：[`aitoolcli-web`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/aitoolcli-web/plugin.json)、[`dsh`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/dsh/plugin.json)、[`paseo`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/paseo/plugin.json)
> **遵循规范**：LWT 插件开发规范 Schema v3.1（[`docs/plugin-development-guide/README.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/plugin-development-guide/README.md)）

---

## 1. 背景与方案定型结论

### 1.1 方案选型：为什么选择「方案 A（容器内独立常驻内嵌插件）」？

在 LWT 的 Alpine Linux (musl) 容器中引入 **ReferenceRAG**，经过对 [`ReferenceRAG.Infrastructure.csproj`](file:///data/lwt/works/csharp/web/ReferenceRAG/Infrastructure/ReferenceRAG.Infrastructure/ReferenceRAG.Infrastructure.csproj) 与 [`Directory.Packages.props`](file:///data/lwt/works/csharp/web/ReferenceRAG/Directory.Packages.props) 的逐项依赖审计，最终确定采用 **方案 A**：

- **核心形态**：给 ReferenceRAG 增加 **`GpuBackend=remote`（Remote/Slim 远端轻量构建档位）**，编译为 `linux-musl-x64` 独立常驻子进程，直接内嵌运行在 LWT 容器内，并由轻量 Node 控制面桥接层（复用 [`plugins/_runtime/lib`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/_runtime/lib)）负责生命周期状态机守护、平台会话鉴权收敛、防抖保护与同源子路径反代。
- **不合入 LWT 主进程的原因**：ReferenceRAG 依赖 `Rougamo.Fody`、`Newtonsoft.Json`、`Swashbuckle` 与动态反射，直接合入会破坏 LWT 主服务的 Native AOT 裁剪红线；独立子进程则实现 **Native AOT 零冲突、内存/崩溃强隔离、5 秒零停机热更新（`-HotUpdatePlugin reference-rag`）**。
- **保留多后端扩展性**：通过适配器策略模式，默认开箱即用 `EmbeddedRemoteProcessAdapter`（方案 A 零 Docker 依赖），同时保留 `DockerSidecarAdapter`（本地 GPU 满血 ONNX/GGUF）与 `ExternalEndpointAdapter`（局域网桌面端）作为高阶可选扩展。

### 1.2 ReferenceRAG 远端轻量档位（`GpuBackend=remote`）依赖裁剪审计

| 依赖项 | 当前作用 | Alpine musl 兼容性 | `GpuBackend=remote` 改造策略 |
| :--- | :--- | :--- | :--- |
| `Microsoft.ML.OnnxRuntime*` / `LLamaSharp*` | 本地 Embedding / Reranker 推理 | ❌ 强依赖 glibc / CUDA | 条件编译完全排除；切换至 `RemoteOpenAiEmbeddingAdapter` / `RemoteRerankAdapter` |
| `Tokenizers.HuggingFace` | Rust 原生分词 (`libtokenizers`) | ❌ glibc 动态库 | 远端模式改用纯 C# `Microsoft.ML.Tokenizers` 或轻量字符/Token 估算器 |
| `Microsoft.SemanticKernel.Connectors.SqliteVec` | SQLite 向量扩展 (`vec0.so`) | ⚠️ 官方包偏 glibc | 抽象 `IVectorStoreAdapter`：默认启用 **纯 C# `System.Numerics.Tensors` SIMD + SQLite BLOB 向量检索**（零原生依赖），可选外接 Qdrant |
| `RapidOcrNet` / `Docnet.Core` / `System.Drawing.Common` | 图片 OCR / PDF 渲染 | ❌ 原生 C++ / Windows 依赖 | `remote` 档位条件编译关闭，保留纯 C# `Markdig` + `PdfPig`（md/txt/pdf）；OCR 按需走远端多模态 API |
| `Microsoft.Data.Sqlite`、`jieba.NET`、`Markdig`、`PdfPig`、`Microsoft.Extensions.AI` | SQLite 存储、BM25、文档解析、AI 客户端 | ✅ **原生支持 Alpine musl / 纯 C#** | 直接复用，零改动 |

> **裁剪收益**：产物从 300MB+（含原生推理库）降至 **~35–50 MB**；空闲常驻内存控制在 **80–150 MB**；彻底消除 Alpine musl 兼容性风险。

---

## 2. 本地基础设施调研与业界主流方案对比

### 2.1 本地基础设施能力复用

1. **LWT 共享插件运行时 (`plugins/_runtime/lib`)**：直接复用 `boot.sh`、`server.js`、`config.js`、`jobs.js`、`supervisor.js`、`atomic-fs.js`，与 `aitoolcli-web` / `dsh` / `paseo` 保持一致的工程骨架。
2. **双平面端口分配**：经全仓 `plugins/*/plugin.json` 端口扫描确认，`18126`（控制面 `PORT`）与 `18127`（内嵌 `ReferenceRAG.WebHost` 数据面 `REFERENCERAG_WEB_PORT`）无冲突，并开启 `portConflictPolicy: "avoid"`。
3. **LWT 生态联动能力**：
   - 与 `ai-gateway` 联动：一键复用平台已配置的 Embedding / Chat 模型端点，无需重复填写密钥。
   - 与 `obsidian-vault` 联动：以**只读契约**接入知识库目录。
   - 与 `mcp-bridge` / `agents-hub` / `ui-assistant` 联动：通过 `POST /api/Plugins/Invoke` 暴露标准检索能力。

### 2.2 业界主流 RAG Web 集成方案对比

| 方案 | 部署体量 | 防抖与降级能力 | 鉴权集成 | 对方案 A 的借鉴 |
| :--- | :--- | :--- | :--- | :--- |
| **Dify / RAGFlow** | 重型多容器栈（ES/Milvus/Redis/MySQL） | 队列异步索引 + 限流重试 | 独立多租户账号 | 借鉴其**异步索引防抖队列与状态机追踪** |
| **AnythingLLM** | 单容器 Node + 轻量向量库 | 基础文件批处理 | 单密码/Token | 借鉴其**单实例开箱即用体验** |
| **Open WebUI** | Python 容器 + 反代子路径 | 依赖外部推理服务 | Trusted Header Auth | 借鉴其**反代子路径重写与上游凭证注入** |
| **本方案 A（ReferenceRAG Remote/Slim 内嵌）** | **单容器内独立常驻微服务（~40MB）** | **四层全链路防抖 + BM25 自动降级** | **LWT `platform_session` → 内部 `X-API-Key`** | **零 Docker 依赖、零宿主侵入、兼顾四路召回深度与极致轻量** |

---

## 3. 系统架构与设计模式（C4 + FSM + 适配器策略）

### 3.1 C4 容器与组件架构图

```mermaid
flowchart TB
    subgraph Browser["浏览器客户端"]
        LWT_UI["LWT 主控制台 & 插件卡片"]
        RAG_CTRL["插件控制台 UI (/_control/ui)"]
        RAG_WEB["ReferenceRAG Web 仪表盘 (/)"]
    end

    subgraph LWT_Host["LWT WebHost (.NET 10 Native AOT, Alpine 容器)"]
        INGRESS["Ingress Subpath Proxy\n(platform_session 鉴权)"]
        DISCOVERY["Plugin Discovery & Invoke\n(/api/Plugins/Invoke)"]
        AIGW["ai-gateway 插件\n(远端 Embedding/Chat 统一出口)"]
        OBSIDIAN["obsidian-vault 持久卷\n(只读知识源)"]
    end

    subgraph Plugin["reference-rag 插件 (容器内独立进程隔离)"]
        subgraph Bridge["Node 控制面桥接 (:18126)"]
            FSM["Lifecycle & Anti-Flapping FSM"]
            CB["Circuit Breaker & Backoff"]
            CTRL_API["Control Plane API\n(/health, /status, /config, /jobs)"]
            PROXY["Auth & Subpath/SignalR Proxy"]
        end

        subgraph EmbeddedRAG["ReferenceRAG.WebHost Slim (:18127)"]
            DEBOUNCE["FileWatcher Debounce &\nCoalescing Index Queue"]
            RETRIEVAL["四路召回引擎\n(SIMD向量 + BM25 + 图谱 + 远端精排)"]
            DEGRADE["Remote API 降级策略\n(超时自动回退 BM25+图谱)"]
            SQLITE["SQLite + BLOB 向量\n(LWT_VOLUME_DIR)"]
        end
    end

    LWT_UI --> INGRESS
    RAG_CTRL --> INGRESS
    RAG_WEB --> INGRESS
    DISCOVERY --> CTRL_API

    INGRESS -->|"/_control/*"| CTRL_API
    INGRESS -->|"/*"| PROXY
    CTRL_API --> FSM
    FSM --> CB
    PROXY --> EmbeddedRAG

    EmbeddedRAG -->|"只读监听"| OBSIDIAN
    EmbeddedRAG -->|"限流配额调用"| AIGW
    DEBOUNCE --> SQLITE
    RETRIEVAL --> DEGRADE
    DEGRADE --> SQLITE
```

### 3.2 核心设计模式

#### 1. 有限状态机（Lifecycle & Anti-Flapping FSM）

引入 **`STARTING_GRACE`（启动宽限期）**、**`DEGRADED`（降级运行）** 与 **`COOLING_DOWN`（熔断冷却）** 状态，彻底解决冷启动/首次建索期间的探活误杀与重启风暴：

```mermaid
stateDiagram-v2
    [*] --> UNCONFIGURED: 首次加载无配置
    UNCONFIGURED --> PROBING: CONFIG_SAVED
    STOPPED --> PROBING: START_REQUESTED

    PROBING --> STARTING_GRACE: BINARY_READY
    PROBING --> FAILED: PROBE_FATAL

    STARTING_GRACE --> HEALTHY: READY_PROBE_OK
    STARTING_GRACE --> COOLING_DOWN: GRACE_TIMEOUT / EARLY_CRASH

    HEALTHY --> DEGRADED: REMOTE_API_TIMEOUT / HIGH_LATENCY
    DEGRADED --> HEALTHY: REMOTE_API_RECOVERED
    HEALTHY --> RECOVERING: LIVENESS_CONSECUTIVE_FAIL (N>=3)
    DEGRADED --> RECOVERING: LIVENESS_CONSECUTIVE_FAIL (N>=3)

    RECOVERING --> STARTING_GRACE: RESTART_ALLOWED
    RECOVERING --> COOLING_DOWN: FLAPPING_THRESHOLD_HIT

    COOLING_DOWN --> PROBING: BACKOFF_EXPIRED / MANUAL_RETRY
    COOLING_DOWN --> FAILED: MAX_CIRCUIT_TRIPS

    HEALTHY --> STOPPING: STOP_REQUESTED
    DEGRADED --> STOPPING: STOP_REQUESTED
    STARTING_GRACE --> STOPPING: STOP_REQUESTED
    STOPPING --> STOPPED: PROCESS_EXITED
```

#### 2. 适配器 + 策略模式（Adapter & Strategy）

```mermaid
classDiagram
    class IRuntimeBackendAdapter {
        <<interface>>
        +probe() Promise~ProbeResult~
        +start() Promise~EndpointInfo~
        +stop() Promise~void~
        +livenessCheck() Promise~boolean~
        +readinessCheck() Promise~ReadinessInfo~
    }

    class EmbeddedRemoteProcessAdapter {
        -supervisor: ProcessSupervisor
        -memLimitMb: number
        +start()
        +stop()
    }

    class DockerSidecarAdapter {
        -hardwareStrategy: IHardwareProfileStrategy
    }

    class ExternalEndpointAdapter {
        -baseUrl: string
    }

    class IEmbeddingStrategy {
        <<interface>>
        +embedBatch(texts, ct) Task~float[][]~
    }

    class IVectorStoreAdapter {
        <<interface>>
        +upsertAsync(chunks) Task
        +searchAsync(vector, topK, filter) Task~Hit[]~
    }

    class IRetrievalFallbackStrategy {
        <<interface>>
        +executeAsync(query, ct) Task~SearchResult~
    }

    IRuntimeBackendAdapter <|.. EmbeddedRemoteProcessAdapter
    IRuntimeBackendAdapter <|.. DockerSidecarAdapter
    IRuntimeBackendAdapter <|.. ExternalEndpointAdapter
    EmbeddedRemoteProcessAdapter ..> IEmbeddingStrategy : configures
    EmbeddedRemoteProcessAdapter ..> IVectorStoreAdapter : configures
    EmbeddedRemoteProcessAdapter ..> IRetrievalFallbackStrategy : configures
```

- **`EmbeddedRemoteProcessAdapter`（方案 A 默认）**：以受控环境变量（`DOTNET_GCHeapHardLimit`、`ASPNETCORE_URLS=http://127.0.0.1:18127`、`REFERENCERAG_PROFILE=remote`）拉起内嵌 `ReferenceRAG.WebHost`。
- **`IVectorStoreAdapter`**：默认 `SqliteSimdVectorStoreAdapter`（SQLite BLOB + `System.Numerics.Tensors.TensorPrimitives.CosineSimilarity`），零原生 `.so` 依赖；预留 `SqliteVecAdapter` 与 `QdrantVectorStoreAdapter`。
- **`IRetrievalFallbackStrategy`**：远端 Embedding/Rerank 发生超时、429 或熔断时，自动降级为 **纯本地 BM25 + 知识图谱召回**，并在响应头/UI 标记 `X-RAG-Degraded: bm25-fallback`，确保对话与检索永不白屏。

---

## 4. 全链路防抖动治理方案（Anti-Jitter & Anti-Flapping）

针对用户重点关注的**抖动问题**，按“文件索引 → 进程守护 → 远端 API → 前端连接”四层建立系统性防抖体系：

```mermaid
flowchart LR
    subgraph L1["1. 文件变更防抖层"]
        FS["FileSystemWatcher\n(高频保存/临时文件)"] --> FILTER["忽略规则\n(.git/.trash/*.tmp)"]
        FILTER --> DEBOUNCE["滑动窗口防抖\n(Debounce 1500ms\n+ MaxWait 10s)"]
        DEBOUNCE --> COALESCE["同路径事件合并\n(Coalescing Queue)"]
    end

    subgraph L2["2. 远端向量调用防抖层"]
        COALESCE --> BUCKET["自适应令牌桶\n(限制并发<=2, QPS 封顶)"]
        BUCKET --> JITTER["指数退避 + Full Jitter\n(429/503 重试)"]
        JITTER --> CB_API["半开熔断器\n(连续失败5次熔断30s\n自动降级 BM25)"]
    end

    subgraph L3["3. 进程与探活防抖层"]
        LIVE["Liveness (/health)\n纯内存快返 <5ms"]
        READY["Readiness (/ready)\n校验索引与上游状态"]
        GRACE["启动宽限期 20s +\n连续3次失败才判定异常"]
    end

    subgraph L4["4. 前端与 SignalR 防抖层"]
        WS["SignalR 自动重连\n[0s, 2s, 5s, 10s, 30s]"]
        UI_HOLD["UI 状态防闪烁\n(3s 宽限后再显示断线横幅)"]
    end
```

| 抖动场景 | 根因 | 防抖工程对策 | 量化指标 |
| :--- | :--- | :--- | :--- |
| **1. 笔记编辑/同步风暴** | Obsidian 自动保存、Git pull、编辑器原子写产生瞬间上百条 `Changed/Renamed` 事件 | 过滤 `.git/`、`.obsidian/workspace*`、`*.tmp`；引入 **1.5s 滑动防抖 + 10s 最大等待 + 同路径去重合并队列**；批量变更自动切换低优先级后台索引 | 100 次/秒文件事件收敛为 1 次原子重分块 |
| **2. 进程启停震荡 (Flapping)** | 首次启动建索或 GC 暂停导致单次探活超时，Supervisor 误杀重启引发死循环 | **Liveness 与 Readiness 严格分离**：`/health` 仅检查事件循环存活（不触碰 SQLite 写锁）；设置 20s 启动宽限期 + 连续 3 次失败才触发重启 + 指数退避（2s→5s→15s→30s）+ 熔断冷却 | 彻底消除“建索即重启”假死循环 |
| **3. 远端 Embedding API 抖动/限流** | 批量建索瞬间打满远端 API 速率限制（HTTP 429）或网络毛刺 | 独立 **Token Bucket 限流器**（默认并发 2、Batch 大小可配）+ **Full Jitter 指数退避**；查询路径与建索路径**队列隔离**（查询高优、建索低优）；超时自动降级至本地 BM25 + 图谱 | 批量建索不阻塞交互式查询；远端故障时检索可用率 100% |
| **4. 前端 iframe / SignalR 闪烁** | 瞬时网络抖动或热更新切链（~1–2s）导致页面反复跳回控制台或清空输入框 | SignalR 启用带抖动的渐进重连；控制面短时 502/503 仅弹出顶部非阻塞 Toast（3 秒宽限），**绝不强制重定向刷新页面**，保留用户当前对话草稿 | 热更新/瞬断期间用户零输入丢失 |

---

## 5. 与现有功能的交叉影响分析与隔离矩阵

为确保方案 A 落地后**零回归、零副作用**，对 LWT 宿主、现有插件及 ReferenceRAG 自身进行全量交叉影响评估：

| 影响域 | 潜在交叉风险 | 强制隔离与防护措施 | 验证门禁 |
| :--- | :--- | :--- | :--- |
| **LWT 主宿主 (WebHost / Alpine)** | 1. 建索/向量计算峰值内存触发容器 OOM，拖垮主服务<br>2. 误占宿主路由或破坏 Native AOT 构建 | 1. `plugin.json` 声明 `resources.limits`（`cpu: 1000m`, `memory: 512Mi`, `pids: 128`），子进程强制注入 `DOTNET_GCHeapHardLimit=0x18000000` (384MB) 与 `DOTNET_GCServer=0`（Workstation GC 更省内存）<br>2. 独立发布产物，不修改 `LinuxWebTool.WebHost.csproj` | 压测建索期间 LWT `/health` 延迟 < 50ms，无 OOM |
| **`ai-gateway` 插件** | 批量建索高频调用 `ai-gateway`，耗尽模型配额或打满连接池，影响 `ui-assistant` / `story-studio` 正常对话 | 1. 建索客户端强制限速（低优先级队列 + 独立 `X-Client-Id: reference-rag-indexer`）<br>2. 默认提供独立模型端点配置，复用 `ai-gateway` 时强制设定单分钟 Embedding Token/RPM 上限 | 建索期间 `ui-assistant` 并发对话 P95 延迟无劣化 |
| **`obsidian-vault` 插件** | 1. 在知识源目录生成锁文件/缓存污染用户笔记库<br>2. 双方同时监听引发文件事件循环 | 1. 对 `obsidian-vault` 目录严格执行 **只读访问策略**（仅读取 `.md`/`.txt`），所有索引、SQLite、日志全部写入 `LWT_VOLUME_DIR`<br>2. 严格排除 `.obsidian/`、`.trash/`、`.git/` | 建索前后 `obsidian-vault` 目录 `git status` / mtime 零变更 |
| **`system-cleaner` / 热更新管线** | 热更新覆写 `LWT_CODE_DIR` 导致索引与配置丢失，或在 `/tmp` 残留大文件 | 严格遵守军规第 17 条：代码在 `LWT_CODE_DIR`，配置/密钥/SQLite/缓存全在 `LWT_VOLUME_DIR`，临时文件写入 `LWT_VOLUME_DIR/tmp` 并启动自清 | 执行 `-HotUpdatePlugin reference-rag` 后索引与配置 100% 保留 |
| **ReferenceRAG 现有版本（DesktopHost / Docker GPU）** | 条件编译改造破坏现有 Windows 桌面端、CUDA/ROCm 镜像或 12 维评测套件 | 1. `GpuBackend=remote` 严格作为独立条件分支，不改动默认 `universal`/`nvidia`/`cpu` 依赖图<br>2. 保持 `IVectorStoreAdapter` / `IEmbeddingStrategy` 接口兼容，不破坏现有单测与 `smoke-test.bat` | ReferenceRAG 现有 `dotnet test` 全绿 |

---

## 6. 软件工程全流程实施路线（M0 – M4）

### 6.1 里程碑与交付物

| 阶段 | 核心任务 | 退出准出标准（DoD） |
| :--- | :--- | :--- |
| **M0：ReferenceRAG 轻量档位改造** | 在 `ReferenceRAG` 新增 `GpuBackend=remote` 条件编译、纯 C# `SqliteSimdVectorStoreAdapter`、远端 Embedding/Rerank 适配器与 BM25 降级策略 | `linux-musl-x64` 发布成功（< 50MB），在 Alpine 容器内独立启动 `/api/system/health` 返回 200，现有单测无回归 |
| **M1：LWT 插件骨架与防抖 FSM** | 创建 `plugins/reference-rag/`（`plugin.json`、`boot.sh`、`bridge.js`、`fsm.js`、`EmbeddedRemoteProcessAdapter`、控制台 `ui/index.html`） | 控制面 `/health` 就绪，FSM 启动宽限/退避熔断单测覆盖率 ≥ 90%，内存硬限生效 |
| **M2：鉴权桥接与子路径代理** | 实现 `PlatformSession -> X-API-Key` 注入、`<base>` 子路径重写、SignalR WebSocket 透传与前端 3 秒防闪烁 | 浏览器通过 `/plugins/reference-rag/` 无缝使用 AI 对话与知识源管理，无 Console Error |
| **M3：生态联动与防抖压测** | 接入 `obsidian-vault` 只读发现、`ai-gateway` 限速联动、`interface.services` 暴露 `rag/search`；执行 100 次/秒文件变更防抖压测 | `POST /api/Plugins/Invoke` 互调通过；压测期间 LWT 与 `ui-assistant` 无抖动/无 OOM |
| **M4：全链路门禁与热更交付** | 补齐 `acceptance-cases.json` 的 `RAG-01~05` 用例，跑通安全门禁、前端门禁与 `-HotUpdatePlugin reference-rag` | `node scripts/verify-fast.mjs`、`frontend-gate.cjs`、`security-gate.cjs --full` 全绿 |

### 6.2 验收用例规划（`RAG-*`）

- **`RAG-01`**：插件清单与双平面端口加载校验，控制面 `/health` 200，子进程内存限制生效。
- **`RAG-02`**：未配置态访问 `/` 引导至控制台；保存远端 API 配置后 FSM 平滑迁移至 `HEALTHY`。
- **`RAG-03`**：向只读测试目录批量写入 50 个 `.md` 文件，验证防抖合并索引、无进程重启、知识源目录零写入污染。
- **`RAG-04`**：模拟远端 Embedding 超时/429，验证自动降级至本地 BM25 + 图谱召回且返回 `X-RAG-Degraded` 标记。
- **`RAG-05`**：通过 `POST /api/Plugins/Invoke` 调用 `rag/search` 返回结构化溯源结果，且响应中零密钥泄露。
