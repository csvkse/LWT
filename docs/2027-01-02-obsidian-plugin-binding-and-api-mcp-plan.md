# Obsidian 多插件一键路径绑定与外部 API/MCP 细粒度权限控制架构方案

> **文档状态**：可行性调研与架构设计定稿（可直接指导开发）
> **日期**：2027-01-02
> **适用范围**：`plugins/obsidian-vault`、`plugins/resource-hub`、`plugins/signal-watch`、`plugins/story-studio`、`plugins/_shared/lwtkit`，以及 LWT 宿主可选增强（动态 MCP 目录聚合）
> **设计原则**：零宿主侵入优先、状态机与适配器/策略模式解耦、Fail-Closed 纵深安全、未发布新功能零历史兼容包袱

---

## 1. 背景与目标

随着 LWT（LinuxWebTool）插件生态演进，多个内容生产与情报聚合插件（`resource-hub`、`signal-watch`、`story-studio` 等）均在各自私有数据卷中沉淀了大量高价值文本与结构化知识；与此同时，`obsidian-vault` 已成为 LWT 内的知识浏览、编辑与双链图谱中心。当前存在两大核心诉求：

1. **需求一：多插件一键绑定路径到 Obsidian**
   - 支持 **资源中心（`resource-hub`）**、**风向哨兵（`signal-watch`）**、**AI 故事工坊（`story-studio`）** 等插件在各自界面中「一键选择 Obsidian Vault 与目标子目录」完成路径绑定、自动同步与状态可视化。
   - **命名澄清**：原始需求中提及的「AI 股市工坊」为口误，经仓库核验实际对应 `plugins/story-studio`（**AI 故事工坊**）。
   - **通用可插拔要求**：上述 3 个插件仅为首批落地样本，架构必须抽象为**零宿主侵入、面向未来所有 LWT 插件通用的可插拔绑定协议**，使后续任意新增插件无需修改 LWT 宿主代码即可低成本接入。

2. **需求二：Obsidian 外部知识库 CRUD API、MCP 接口与细粒度权限控制**
   - 为 `obsidian-vault` 补齐面向外部脚本、第三方客户端与外部 AI Agent（如 Claude Desktop、Cursor、OpenCode 等）的知识库 **CRUD REST API** 与 **双通道 MCP 协议接口**（插件独立直连 + LWT 统一 MCP 网关）。
   - 借鉴 LWT 主系统 API Key 权限矩阵，构建 **笔记库级（Vault + 子目录前缀白/黑名单）× 功能级（Capability Matrix）** 双维细粒度权限控制，并提供类 LWT `ApiKeysView` 风格的密钥与权限管理 UI、动态 `tools/list` 裁剪与结构化操作审计。

---

## 2. 现状调研与可行性结论

### 2.1 基于真实源码的现状盘点

| 组件 / 模块 | 核心源码路径 | 现状能力与关键约束 |
| :--- | :--- | :--- |
| **`obsidian-vault` 清单与服务** | `plugins/obsidian-vault/plugin.json`<br>`plugins/obsidian-vault/internal/store/store.go`<br>`plugins/obsidian-vault/internal/service/vault_service.go` | Go 1.24 常驻微服务（`127.0.0.1:18108`，`subpath_proxy`）。Vault 列表持久化于 `{stateDir}/vaults.json`（`WriteFileAtomic` 原子写盘）。已内置 `fsnotify` 300ms 防抖索引、SSE `/api/v1/events`、内容 SHA-256 ETag、`.trash/` 软删及 `SyncFolderToc`。**缺口**：无内置鉴权中间件；`PUT /api/v1/note` 未传 ETag 时跳过乐观锁；每次写入同步全库 `buildIndex`；`security.allowedCallers` 尚未包含 `resource-hub`/`signal-watch`/`story-studio`。 |
| **`obsidian-vault` 路径安全红线** | `plugins/obsidian-vault/internal/security/path.go` | `IsRestrictedVaultRoot`（`restrictedPrefixes`）**明确禁止将 `/app/data/plugins_data/` 及其子目录注册为 Vault 根**；`ResolveInsideVault` 对路径执行 `filepath.EvalSymlinks` 并强制要求落于 `realRoot` 内，**跨根软链接会被直接拦截并返回 `ErrPathEscape`**；Go `filepath.WalkDir` 默认不遍历指向目录的软链；`.obsidian/` 受只读保护。 |
| **`resource-hub`（资源中心）** | `plugins/resource-hub/plugin.json`<br>`plugins/resource-hub/internal/storage/store.go`<br>`plugins/resource-hub/internal/domain/types.go`<br>`plugins/resource-hub/internal/integrations/integrations.go` | 端口 `18128`。`{stateDir}` 分层为 `db/resource-hub.db`、`downloads/`、`exports/` 等；成品资产以 `StoredFile` 登记（含 TXT/EPUB/PDF/诗词 JSON 等多格式，非天然 Markdown），具备纯 Go 文本提取与安全导出能力，通过同源会话联动其他插件。无 Obsidian 绑定能力。 |
| **`signal-watch`（风向哨兵）** | `plugins/signal-watch/plugin.json`<br>`plugins/signal-watch/internal/archive/archive.go`<br>`plugins/signal-watch/internal/notify/client.go` | 端口 `18134`。权威归档位于 `{stateDir}/archives/<category>/<YYYY>/<MM>/<YYYY-MM-DD>/`，含 `items.jsonl`、`digest.md`、`raw/<item_id>.md`，**天然为带标准 YAML Frontmatter 的 Markdown**，与 Obsidian 高度契合。`allowedCallers` 已预留 `obsidian-vault`。**已知偏差**：`notify/client.go` 调 `/api/Plugins/Invoke` 误用 `"body"` 字段（宿主 DTO 实为字符串 `"payload"`）。 |
| **`story-studio`（AI 故事工坊）** | `plugins/story-studio/plugin.json`<br>`plugins/story-studio/internal/store/project_files.go`<br>`plugins/story-studio/internal/store/memory.go`<br>`plugins/story-studio/internal/service/rag.go` | 端口 `18125`。小说采用双区 Markdown 工作区（`private/` 与 `memory/`，含 `outline.md`/`world.md`/`cast/`/`chapters/`）。**重要先例**：已通过 `QuickSetupMemory` + 15s 防抖 `memoryReconciler` 跑通经 `PluginBroker` 对接 `reference-rag`。**关键红线**：`Store.Memory` 扫描 `memory/` 时**显式拒绝软链接和未登记 `.md`**，且章节正文强制 `# 标题\n\n正文` 格式。 |
| **共享底座 `lwtkit` 与宿主通信** | `plugins/_shared/lwtkit/{fsm,store,broker,notify,sse}.go`<br>`src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs` | `lwtkit` 已沉淀 `TargetStateMachine`（N-of-M 防抖+退避熔断）、`AtomicSaveJSON` 与 `LwtBrokerClient`，尚未抽象通用 `PluginInvokeClient`（针对 `/api/Plugins/Invoke`）。插件间支持「后端 `PluginBroker` 互调」与「前端同源 `subpath_proxy` 互调」两种标准通道。 |
| **LWT API Key 与 Ingress 体系** | `src/LinuxWebTool.Infrastructure/Features/Security/Adapters/ApiKeyService.cs`<br>`src/LinuxWebTool.Application/Features/Security/ApiKeyPermissionMatrix.cs`<br>`src/LinuxWebTool.WebHost/Shared/Middleware/ApiKeyMiddleware.cs`<br>`src/LinuxWebTool.WebHost/Features/Plugins/Ingress/IngressAuthStrategies.cs` | 已形成成熟范式：`lwt_live_` 前缀 + SHA-256 哈希落库 + 5 分钟缓存 + 1 分钟防抖 `LastUsedAt` + Fail-Closed 权限矩阵 + 仅 Header 传参 + 吊销即断连。**重大利好**：宿主 `PluginBearerAuthStrategy` 已原生支持 `auth: "plugin_bearer"`，校验非空 Bearer 后**不注入 `X-LWT-Internal-Secret` 且原样透传 `Authorization` 头给插件自校验**。 |
| **LWT 宿主动态 MCP 架构** | `src/LinuxWebTool.WebHost/Features/Mcp/Engine/McpServerEngine.cs`<br>`src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/DynamicPluginMcpToolProvider.cs`<br>`src/LinuxWebTool.WebHost/wwwroot/app/views/ApiKeysView.js` | 宿主 `/mcp` 与 `/mcp/sse` 自动探测启用 `interface.mcp` 的常驻插件（30s 缓存 + 状态变更失效），强制校验 `toolPrefix` 并转发 `tools/call`。**两处观测缺口**：① `McpServerEngine.GetCatalog()` 未聚合动态插件工具，导致 `ApiKeysView.js` 无法直接勾选 `obsidian_*`；② 宿主转发给插件 `/mcp` 时仅带 `X-LWT-Caller-Plugin: mcp`，未透传调用方 `ApiKeyId` 或 Vault 策略上下文。 |

### 2.2 可行性综合结论

- **总体结论：高可行性，可零破坏渐进落地**。
- **核心复用点**：
  1. **安全与传输底座就绪**：宿主 `auth: "plugin_bearer"` 原生就绪，外部 REST API 与独立 MCP 端点无需改动宿主即可通过 `plugin.json` 声明暴露并安全透传插件独立 Token。
  2. **共享状态机与通信底座就绪**：`plugins/_shared/lwtkit` 可直接扩充 `PluginInvokeClient` 与 `obsidianbind` 契约包，三源插件与 `obsidian-vault` 同为 Go 1.24 常驻微服务，复用成本极低。
  3. **运维热更极速**：所有插件改动均可通过 `scripts/deploy-remote.ps1 -HotUpdatePlugin <id>` 在 5~8 秒内零容器停机交付。

### 2.3 关键风险与治理对策

| 风险项 | 触发根因 | 治理对策 |
| :--- | :--- | :--- |
| **裸软链方案直接失效** | `obsidian-vault` 禁 `/app/data/plugins_data/` 为根、`EvalSymlinks` 拦逃逸、`WalkDir` 不穿越软链；`story-studio` `memory/` 禁软链 | 放弃裸 Symlink 作为默认方案，采用 **托管子目录同步（Managed Mirror / Incremental Sync）** 为默认主策略，受控直挂仅作为显式只读高级策略。 |
| **双向同步回环与并发丢写** | 插件写入 Vault 触发 `fsnotify` 事件，若反向触发回写源插件将引发死循环；高频 API 写入并发读改写产生 Lost Update | 引入 `.lwt-binding.json` 三方基线哈希 + **1.5s 写后抑制窗口（Suppression Window）** + `VaultService` **Per-Note Keyed Mutex** + 强制 `If-Match` 乐观锁。 |
| **大库全量重建索引延迟抖动** | 现有 `VaultService` 每次写入同步调用全量 `buildIndex`，6,900+ 篇笔记库在批量同步或高频 API 写入时出现秒级卡顿 | 将单篇 CRUD 演进为 **单文件增量索引更新**（`upsertSingleNoteIndex` / `removeSingleNoteIndex`），全量重建仅用于初始化与手动 `/reindex`。 |
| **跨插件调用 DTO 字段偏差** | `signal-watch/internal/notify/client.go` 误传 `"body"` 而非 `"payload"` | 统一收口至 `lwtkit.PluginInvokeClient`（严格对齐宿主 `PluginInvokeRequest.payload` 字符串语义），并在 P0 顺手修正 `signal-watch`。 |
| **宿主统一 MCP 网关缺少 Vault 级隔离** | `DynamicPluginMcpToolProvider` 转发时不携带 `ApiKeyId` 与 Vault Scope | 外部细粒度场景默认走 **通道 1（插件独立 `/mcp` + `lwt_obs_*` Token）**；宿主统一网关（通道 2）在插件侧绑定可控的「宿主默认策略」，并在 P2 视需要透传 `X-LWT-ApiKey-Id` 映射。 |

---

## 3. 方案一：多插件一键绑定路径到 Obsidian（适配器 + 策略 + 状态机 + 可插拔架构）

### 3.1 总体分层架构

```mermaid
flowchart TD
    subgraph UI["前端交互层 (同源 subpath_proxy)"]
        Widget["lwt-obsidian-bind-widget.js\n(共享零依赖 ESM 挂件)"]
        ObsUI["obsidian-vault 管理面板\n(绑定总览 / 冲突裁决 / 日志)"]
    end

    subgraph Sources["可插拔源插件层 (零宿主侵入)"]
        RH["resource-hub (:18128)\n/api/v1/obsidian-binding/*"]
        SW["signal-watch (:18134)\n/api/v1/obsidian-binding/*"]
        SS["story-studio (:18125)\n/api/v1/obsidian-binding/*"]
        Future["未来任意新插件\n实现 Manifest + PullDiff 契约"]
    end

    subgraph Broker["LWT 宿主通信层 (既有能力, 零改动)"]
        HostBroker["POST /api/Plugins/Invoke\n(X-LWT-Internal-Secret + allowedCallers)"]
    end

    subgraph Shared["共享 Go 契约层 (plugins/_shared/lwtkit)"]
        InvokeCli["PluginInvokeClient\n(退避重试 / 限流 / 统一 payload)"]
        BindSDK["obsidianbind SDK\n(ObsidianPathAdapter / SyncStrategy / ConflictStrategy)"]
    end

    subgraph Target["目标端: obsidian-vault (:18108)"]
        Registry["BindingRegistry\n({stateDir}/bindings.json 原子持久化)"]
        FSM["BindingFSM 状态机\n(互斥锁 / 防抖 / 抑制窗口 / 崩溃自愈)"]
        Engine["SyncEngine\n(Adapter × SyncStrategy × ConflictStrategy)"]
        VaultSvc["VaultService\n(Per-Note Mutex / 增量索引 / ETag / .trash)"]
    end

    Widget --> ObsUI
    Widget -- "拉取 Vault 列表 / 发起绑定" --> Registry
    RH & SW & SS & Future --> InvokeCli
    ObsUI --> Registry
    Registry --> FSM --> Engine
    Engine --> BindSDK
    Engine -- "经 Broker 拉取增量 / 双向回写" --> HostBroker
    HostBroker --> RH & SW & SS & Future
    Engine --> VaultSvc
```

### 3.2 可插拔插件注册与契约设计（零宿主侵入）

采用 **「源端自描述清单（Export Manifest） + 目标端唯一注册表（Binding Registry）」** 双端解耦机制，完全不修改 LWT C# 宿主与 `Plugin Schema v3.1`：

1. **源端自描述发现协议**：任意 LWT 插件只需暴露只读端点 `GET /api/v1/obsidian-binding/manifest` 声明可绑定的逻辑插槽（`ExportSlot`）：
   ```json
   {
     "schemaVersion": "1.0",
     "pluginId": "story-studio",
     "pluginName": "AI 故事工坊",
     "adapterType": "story-studio-novel",
     "slots": [
       {
         "slotId": "novel:nv_8f2a1c",
         "label": "《星海纪元》作品工作区",
         "defaultSubdir": "StoryStudio/星海纪元",
         "supportedStrategies": ["mirror_one_way", "bidir_incremental", "on_demand_snapshot"],
         "defaultStrategy": "bidir_incremental",
         "supportsWebhookPush": true
       }
     ]
   }
   ```
2. **目标端统一注册表**：`obsidian-vault` 在 `{stateDir}/bindings.json` 中维护 `BindingRecord[]`（沿用 `WriteFileAtomic` 原子落盘），核心约束包括：
   - **目录归属唯一性**：同一 `vaultId` 下任意两条绑定的 `targetSubdir` 严禁相等或互为父子前缀（如 `A/B` 与 `A/B/C`），创建时做前缀树冲突检测，冲突返回 `409 Conflict`。
   - **隐藏元数据隔离**：每个绑定子目录根部写入 `.lwt-binding.json`（记录 `bindingId`、文件 `baseHash` 映射与同步游标），并将其加入 `obsidian-vault` 索引与目录树忽略名单，避免污染图谱与搜索。
   - **双向 `allowedCallers` 放行**：`obsidian-vault/plugin.json` 的 `security.allowedCallers` 加入 `resource-hub`、`signal-watch`、`story-studio`；同时各源插件的 `security.allowedCallers` 声明包含 `"obsidian-vault"`，确保经 `PluginBroker` 的双向 RPC 均在受控白名单内。
3. **未来插件低成本接入**：若新插件源目录已是标准 Markdown，仅需暴露 `manifest` + `pull-diff` 并指定 `adapterType: "generic-dir"` 即可**零自定义适配器代码**完成接入；若需格式转换，仅需实现 `ObsidianPathAdapter` 接口并注册。

### 3.3 适配器模式（Adapter Pattern）

在 `plugins/_shared/lwtkit/obsidianbind` 中定义统一契约，屏蔽源插件在存储形态（SQLite / JSONL / 双区目录）、文件格式（PDF/EPUB/Markdown）与写入约束上的差异：

```go
type SourceEntry struct {
    LogicalPath string            // 目标子目录内 POSIX 相对路径 (如 "chapters/001-序章.md")
    SourceKey   string            // 源端稳定主键 (StoredFile.ID / ItemID / Chapter.ID)
    Kind        string            // "markdown" | "asset" | "folder_note"
    ContentHash string            // 规范化内容 SHA-256
    ModifiedAt  time.Time
    ReadOnly    bool
    Frontmatter map[string]any    // 统一注入 lwt_source / lwt_id / lwt_updated
}

type ObsidianPathAdapter interface {
    Type() string
    ValidateSource(ctx context.Context, spec BindingSpec) error
    Scan(ctx context.Context, spec BindingSpec, sinceCursor string) ([]SourceEntry, string, error)
    RenderMarkdown(ctx context.Context, spec BindingSpec, entry SourceEntry) ([]byte, error)
    // ApplyBack 仅双向策略调用: 带预期基线哈希回写源插件, 防止静默覆盖
    ApplyBack(ctx context.Context, spec BindingSpec, relPath string, content []byte, baseHash string) error
    Capabilities() AdapterCapabilities // SupportsBiDir, SupportsAssets, DefaultConflictPolicy
}
```

#### 四类适配器差异与防护清单

| 适配器 | 对应插件 | 目标目录映射规则 | Markdown 转换与 Frontmatter 规范 | 支持策略与关键安全防护 |
| :--- | :--- | :--- | :--- | :--- |
| **`ResourceHubAdapter`** | `resource-hub` | `<subDir>/<kind>/<title-slug>.md`；二进制附件落 `<subDir>/_assets/<id>-<filename>`；根目录自动生成 `index.md` | 调用现有纯 Go `processor` 提取 TXT/EPUB/PDF UTF-8 文本封装为 `.md`；大文件（>2 MiB）仅生成元数据摘要卡 + 附件相对链；Frontmatter 写入 `lwt_source: resource-hub`、`file_id`、`sha256`、`authors`、`license`、`detail_url` | 仅允许 `mirror_one_way` / `on_demand_snapshot`；禁止回写污染下载源文件校验和 |
| **`SignalWatchAdapter`** | `signal-watch` | 保留原归档层级 `<subDir>/<category>/<YYYY>/<MM>/<YYYY-MM-DD>/digest.md` 及 `raw/<item_id>.md` | 直接复用 `RebuildDailyDigest` / `formatRawArticleMarkdown` 输出，补充 `lwt_source: signal-watch`、`tags: [signal/<category>]` 并把 `digest.md` 中的 `BodyRef` 自动转为 Obsidian WikiLink `[[raw/<item_id>\|原文]]` | 推荐 `mirror_one_way`（采集结束经 Broker 推送增量触发）；源端删信源默认不清空历史归档 |
| **`StoryStudioAdapter`** | `story-studio` | `<subDir>/大纲.md`、`世界观.md`、`人物/<name>.md`、`章节/<001-title>.md` | Frontmatter 注入 `lwt_source: story-studio`、`novel_id`、`entity_id`、`body_hash`；**回写时剥离 Frontmatter 并强制校验 `# 标题\n\n正文` 结构**，经源插件 `Store.Commit` 原子提交（自动触发既有 `SetOnMemoryChange` 同步 ReferenceRAG） | 推荐 `bidir_incremental`；**严禁直接操作 `novels/<id>/memory/` 目录**，避免破坏 `memory.go` 完整性校验 |
| **`GenericDirAdapter`** | 未来任意插件 | 1:1 映射源目录相对路径（支持 `includeGlobs`/`excludeGlobs`，默认 `**/*.md`） | 透传 Markdown，可选注入最小 Frontmatter（`lwt_source`）或字节无损保留 | 全部策略可选 |

### 3.4 策略模式（Strategy Pattern）

将「同步传输策略」与「冲突解决策略」正交解耦为 `SyncStrategy` × `ConflictStrategy`：

#### A. 同步传输策略（`SyncStrategy`）

| 策略标识 | 工作机制 | 适用场景 | 安全边界与限制 |
| :--- | :--- | :--- | :--- |
| **`mirror_one_way`**（默认推荐） | 源端 -> Obsidian 单向增量同步；仅变更项通过 `WriteFileAtomic` 写盘，删除按配置移入 `.trash/` 或保留 | `signal-watch`、`resource-hub`、只读归档 | 100% 兼容 `ResolveInsideVault`、`WalkDir`、`fsnotify` 与双链索引，零安全豁免 |
| **`bidir_incremental`** | 基于 `.lwt-binding.json` 中三方基线哈希（`baseHash`）对比 `(sourceHash, vaultHash, baseHash)` 执行双向增量对账；写前校验 ETag，写后激活 **1.5s 抑制窗口** 屏蔽自身写入引发的 `fsnotify` 回环 | `story-studio`、双向笔记类插件 | 仅 `SupportsBiDir=true` 的适配器开放；单次批量删除超过阈值（>30% 且 >10 篇）触发防误删守卫，自动转入 `CONFLICT` 待人工确认 |
| **`on_demand_snapshot`** | 手动触发或定时将当前资产固化写入 `<subDir>/snapshots/<YYYYMMDD-HHMMSS>/` | `resource-hub` 专题归档、`story-studio` 里程碑定稿 | 永不覆写历史快照，零冲突风险 |
| **`trusted_bind`**（受控只读直挂，替代裸 Symlink） | 显式注册虚拟只读子树（Virtual Mount）或容器级受控只读绑定，在 `obsidian-vault` 独立沙箱边界内索引，**绝不放开通用跨根软链穿越** | 海量纯 Markdown 只读历史库（需零拷贝节省磁盘） | 强制 `ReadOnly=true`；受 `IsRestrictedVaultRoot` 系统黑名单约束；仅管理员显式开启 |

#### B. 冲突解决策略（`ConflictStrategy`，双向模式生效）

当三方哈希均不等（`sourceHash != baseHash && vaultHash != baseHash && sourceHash != vaultHash`）时按策略处置：

| 策略标识 | 处置行为 | 适用场景 |
| :--- | :--- | :--- |
| **`keep_both_rename`**（双向默认） | 保留主文件，另一侧另存为 `<stem>.conflict-<YYYYMMDD-HHMMSS>.md` 并登记冲突项供 UI 一键清理 | 零数据丢失，默认安全选项 |
| **`last_write_wins`** | 比较规范化 UTC `ModifiedAt`（2s 时钟偏斜容忍，同秒源端优先），败方旧版先备份入 `.trash/` | 单人多端轻度编辑 |
| **`source_wins`** | 始终以源插件为权威，覆盖前将 Vault 版本备份入 `.trash/` | 源插件为强事实源场景 |
| **`manual`** | 不自动覆盖，状态机转入 `CONFLICT` 暂停该绑定自动同步，在 UI 展示三方差异由用户裁决 | 强一致性敏感文档 |

### 3.5 绑定生命周期状态机（FSM）与自愈

复用 `plugins/_shared/lwtkit/fsm.go` 的线程安全与指数退避理念，定义持久化状态机 `BindingFSM`：

```mermaid
stateDiagram-v2
    [*] --> UNBOUND
    UNBOUND --> VALIDATING : BIND_REQUEST
    VALIDATING --> BINDING : VALIDATE_OK
    VALIDATING --> ERROR : VALIDATE_FAIL
    BINDING --> SYNCING : INIT_OK (initialSync=true)
    BINDING --> BOUND : INIT_OK (initialSync=false)
    BINDING --> ERROR : INIT_FAIL
    BOUND --> SYNCING : SYNC_TRIGGER / FS_EVENT / TIMER
    BOUND --> DRIFTED : DRIFT_DETECTED
    DRIFTED --> SYNCING : SYNC_TRIGGER / AUTO_RECONCILE
    SYNCING --> BOUND : SYNC_OK
    SYNCING --> CONFLICT : CONFLICT_FOUND / MASS_DELETE_GUARD
    SYNCING --> ERROR : IO_OR_RPC_FAIL (retry exhausted)
    CONFLICT --> SYNCING : RESOLVE_CONFLICT
    ERROR --> VALIDATING : RETRY / AUTO_HEAL (backoff elapsed)
    BOUND --> UNBINDING : UNBIND_REQUEST
    DRIFTED --> UNBINDING : UNBIND_REQUEST
    CONFLICT --> UNBINDING : UNBIND_REQUEST
    ERROR --> UNBINDING : UNBIND_REQUEST
    UNBINDING --> UNBOUND : CLEANUP_OK
    UNBINDING --> ERROR : CLEANUP_FAIL
```

#### 状态转移、幂等与自愈规范

| 当前状态 | 触发事件 | 守卫条件（Guard） | 执行动作（Action） | 目标状态 |
| :--- | :--- | :--- | :--- | :--- |
| `UNBOUND` | `BIND_REQUEST` | 携带 `idempotencyKey` | 写入占位记录防止重复并发创建 | `VALIDATING` |
| `VALIDATING` | `VALIDATE_OK` | Vault 存在且可写、`targetSubdir` 无前缀冲突、源插件探活与校验通过 | 原子写入 `BindingRecord` 至 `bindings.json` | `BINDING` |
| `VALIDATING` | `VALIDATE_FAIL` | 路径冲突/越权/源端不可达 | 记录结构化 `lastErrorCode`，不创建目标目录 | `ERROR` |
| `BINDING` | `INIT_OK` | 创建 `<targetSubdir>`、`.lwt-binding.json` 与可选 Folder Note | 注册防抖队列与监听钩子 | `SYNCING` / `BOUND` |
| `BOUND` / `DRIFTED` | `SYNC_TRIGGER` | 获取 `bindingId` 级互斥锁（防重入） | 执行 `Scan -> Diff -> Transform -> AtomicWrite -> UpdateManifest` | `SYNCING` |
| `SYNCING` | `SYNC_OK` | 零未决冲突、单文件增量索引完成 | 更新 `lastSyncedAt`/`baseHash`，SSE 推送 `binding_synced` | `BOUND` |
| `SYNCING` | `CONFLICT_FOUND` | 命中 `manual` 冲突或批量防误删守卫 | 持久化 `conflicts[]`，暂停自动同步并推送 `binding_conflict` | `CONFLICT` |
| `SYNCING` | `IO_OR_RPC_FAIL` | 连续失败达阈值（`FailThreshold=3`） | 进入指数退避（15s -> 5m + 抖动），记录诊断摘要 | `ERROR` |
| `ERROR` | `AUTO_HEAL` / `RETRY` | 冷却期满或用户手动触发 | 重新校验源端与目标 Vault 可用性 | `VALIDATING` |
| 任意活跃态 | `UNBIND_REQUEST` | `cleanupMode` 属于 `{keep_files, trash_files}` | 停监听、移除 `.lwt-binding.json`、按模式保留或移入 `.trash/`、删注册记录 | `UNBINDING` -> `UNBOUND` |

- **幂等保障**：`POST /api/v1/bindings` 强制校验 `idempotencyKey`（相同 `(sourcePluginId, slotId, vaultId, targetSubdir)` 直接返回已有绑定）；写盘前按 `ContentHash` 去重，内容未变直接跳过 I/O 与索引刷新。
- **崩溃自愈**：`obsidian-vault` 启动加载 `bindings.json` 时，将异常中断残留的 `VALIDATING`/`BINDING`/`SYNCING` 降级为 `DRIFTED`（`UNBINDING` 则续跑清理），待服务就绪后由后台对账队列平滑恢复。

### 3.6 端到端一键绑定与双向同步时序

```mermaid
sequenceDiagram
    actor User as 用户 (源插件 Web UI)
    participant Widget as lwt-obsidian-bind-widget.js
    participant Obs as obsidian-vault (:18108)
    participant Broker as LWT PluginBroker
    participant Src as 源插件 (如 story-studio)

    User->>Widget: 点击「绑定到 Obsidian」
    Widget->>Obs: GET /plugins/obsidian-vault/api/v1/vaults
    Obs-->>Widget: 返回可用 Vault 列表与目录树
    User->>Widget: 选择 Vault + 子目录 + 策略并确认
    Widget->>Obs: POST /plugins/obsidian-vault/api/v1/bindings (含 idempotencyKey)
    Obs->>Obs: BindingFSM: UNBOUND -> VALIDATING (前缀冲突/权限校验)
    Obs->>Broker: POST /api/Plugins/Invoke (Src: pull-diff)
    Broker->>Src: 转发 pull-diff (带 X-LWT-Internal-Secret)
    Src-->>Broker: 返回 SourceEntry[] + cursor
    Broker-->>Obs: 返回增量清单
    Obs->>Obs: Per-Note Mutex + WriteFileAtomic + 增量索引 + 1.5s 抑制窗口
    Obs-->>Widget: 201 Created + SSE binding_synced (state=BOUND)

    Note over Obs,Src: 后续双向编辑回写 (仅 bidir_incremental)
    Obs->>Obs: fsnotify 捕获 Vault 笔记变更 (非抑制窗口内)
    Obs->>Broker: POST /api/Plugins/Invoke (Src: apply-back, 带 baseHash)
    Broker->>Src: 转发 apply-back
    Src->>Src: 校验格式与 baseHash -> Store.Commit 原子落盘
    Src-->>Obs: 返回新 sourceHash (冲突则返回 409)
```

### 3.7 统一前端交互与 API 契约

#### A. 共享前端挂件（`lwt-obsidian-bind-widget.js`）
- **零外部依赖 ESM 组件**，可直接嵌入 `resource-hub`、`signal-watch`、`story-studio` 及未来任意插件的顶栏或详情卡片：
  1. **状态徽章（Status Pill）**：实时展示 `未绑定 / 已同步 / 待同步 / 冲突 / 异常` 色标 + 目标路径缩写（如 `Obsidian: Main/SignalWatch`）+ 上次同步时间。
  2. **一键绑定向导弹窗**：自动拉取 Vault 列表（未启用 Obsidian 插件时显示引导提示）→ 选定 Vault 与子目录（实时校验前缀冲突）→ 动态展示该适配器支持的同步/冲突策略 → 勾选首次同步与 Folder Note → 确认并订阅 SSE 实时进度。
  3. **快捷操作菜单**：`立即同步`、`在 Obsidian 中打开`（跳转 `/plugins/obsidian-vault/#folder:<vaultId>:<subdir>`）、`解决冲突`、`修改策略`、`安全解绑（默认保留文件 / 可选移入回收站）`。

#### B. HTTP / JSON / SSE 契约清单

| 所属服务 | Method & Path | 说明 | 关键入参 / 响应 |
| :--- | :--- | :--- | :--- |
| **`obsidian-vault`** | `GET /api/v1/bindings` | 按 `sourcePlugin`/`slotId`/`vaultId` 查询绑定列表 | 返回 `BindingRecord[]`（含 `state`、`stats`、`lastSyncedAt`、`lastError`） |
| **`obsidian-vault`** | `POST /api/v1/bindings` | 一键创建绑定并可选触发首次同步 | Body: `idempotencyKey`, `sourcePluginId`, `slotId`, `adapterType`, `vaultId`, `targetSubdir`, `strategy`, `conflictPolicy`, `initialSync`, `withFolderNote`；返回 `201`（幂等命中 `200`）/`409` 前缀冲突 |
| **`obsidian-vault`** | `POST /api/v1/bindings/{id}/sync` | 手动触发增量或全量同步 | Body: `{"dryRun": false, "forceFull": false}`；返回 `202 Accepted` + `jobId` |
| **`obsidian-vault`** | `GET /api/v1/bindings/{id}/conflicts`<br>`POST /api/v1/bindings/{id}/conflicts/resolve` | 查询与逐条裁决冲突 | 裁决项：`choice` ∈ `use_source | use_vault | keep_both` |
| **`obsidian-vault`** | `DELETE /api/v1/bindings/{id}` | 安全解绑 | Query: `cleanup=keep_files|trash_files`；返回 `{"ok": true, "state": "UNBOUND", "trashedCount": 0}` |
| **`obsidian-vault`** | `GET /api/v1/events?vault={id}` | 复用现有 SSE 通道推送绑定状态 | 新增事件：`binding_state`、`binding_synced`、`binding_conflict` |
| **任意源插件** | `GET /api/v1/obsidian-binding/manifest` | 声明可绑定插槽与推荐策略 | 返回 `schemaVersion`, `pluginId`, `adapterType`, `slots[]` |
| **任意源插件** | `POST /api/v1/obsidian-binding/pull-diff` | 供 `obsidian-vault` 经 Broker 拉取增量变更 | 入参：`slotId`, `sinceCursor`, `limit`；返回 `entries[]`, `nextCursor`, `hasMore` |
| **双向源插件** | `POST /api/v1/obsidian-binding/apply-back` | 供 `obsidian-vault` 经 Broker 回写 Vault 编辑 | 入参：`slotId`, `logicalPath`, `content`, `expectedBaseHash`；冲突返回 `409` |

---

## 4. 方案二：Obsidian 外部知识库 CRUD API、MCP 接口与细粒度权限控制

### 4.1 复盘 LWT API Key 权限体系与复用映射

全面对标 LWT 主系统安全底座，保持一致的安全强度与开发者心智模型：

| 安全维度 | LWT 主系统现状实现 | `obsidian-vault` 复用与演进设计 |
| :--- | :--- | :--- |
| **密钥格式与落盘** | `lwt_live_` + 32 hex，SHA-256 存 SQLite，明文仅创建时展示一次 | `lwt_obs_` + 24 字节加密随机串（192-bit 熵），仅存 `keyPrefix` 与 `SHA-256(rawKey)` 至 `{stateDir}/api_keys.json`（权限 `0600` + `WriteFileAtomic`），比对采用 `subtle.ConstantTimeCompare` |
| **凭证传递通道** | 仅允许 `X-Api-Key` / `Authorization: Bearer`，严禁 URL Query | 仅允许 `Authorization: Bearer lwt_obs_...` 或 `X-Obsidian-Api-Key`，严禁 URL Query；依赖 LWT Ingress 原生 `auth: "plugin_bearer"` 透传 |
| **权限裁决模型** | `ApiKeyPermissionMatrix` Fail-Closed；`ApiScopes` + `ResourceBoundary` | Fail-Closed 双维裁决：**Vault/目录前缀边界（Deny-Overrides）× Capability Matrix**；支持单 Vault `readOnlyOverride` |
| **防自举提权** | `ApiKeyMiddleware` 硬拒绝 API Key 访问 `/api/ApiKeys` | 密钥管理接口 `/api/v1/api-keys*` 与审计查询 `/api/v1/audit` **仅放行 LWT 管理员 `platform_session`**，外部 Token 一律 `403` |
| **缓存与实时吊销** | 5 分钟内存缓存 + 1 分钟防抖 `LastUsedAt` + 吊销即断 SSE | 5 分钟内存缓存 + 管理写操作即时失效；支持 `expiresAt`、`isEnabled` 启停与密钥轮换 |
| **管理交互风格** | `ApiKeysView.js`（预设模板、分类三态树、工具白名单、资源作用域） | 在 `obsidian-vault/ui` 落地同风格「API & MCP 密钥管理」面板（预设模板 + Vault/前缀编辑器 + Capability 分组树 + 一次性明文弹窗） |

### 4.2 双通道架构与 Ingress 路由暴露

在 `plugins/obsidian-vault/plugin.json` 中新增两条 `auth: "plugin_bearer"` Ingress 路由（与现有管理员控制台路由 `/` 清晰隔离）：
1. `obsidian-vault-console`（保留）：`path: "/"`，`auth: "platform_session"`（仅控制台 Web UI 与 `/api/v1/*` 管理接口）。
2. `obsidian-vault-ext-api`（新增）：`path: "/api/ext/"`，`auth: "plugin_bearer"`，`onUnauthorized: "reject_json"`（外部知识库 CRUD API）。
3. `obsidian-vault-mcp-ext`（新增）：`path: "/mcp"`，`auth: "plugin_bearer"`（外部直连 Streamable HTTP MCP 端点）。

```mermaid
flowchart LR
    ExtClient["外部脚本 / AI Client\n(Claude / Cursor / OpenCode)"]
    LwtMcpClient["LWT 统一 MCP 客户端"]

    subgraph Host["LWT WebHost (:5270 / :5272)"]
        ApiKeyMW["ApiKeyMiddleware\n(校验 lwt_live_*)"]
        HostMcp["McpEndpoints (/mcp, /mcp/sse)\nMcpServerEngine"]
        DynProv["DynamicPluginMcpToolProvider\n(注入 X-LWT-Caller-Plugin: mcp\n+ X-LWT-Internal-Secret)"]
        IngressBearer["PluginIngressMiddleware\nauth: plugin_bearer\n(不注入 Internal-Secret, 透传 Bearer)"]
    end

    subgraph Plugin["obsidian-vault Go 服务 (127.0.0.1:18108)"]
        AuthMW["双轨鉴权与 RBAC 中间件\n(TokenStore + Authorizer + RateLimiter)"]
        ExtRest["/api/ext/v1/*\n外部知识库 CRUD API"]
        McpSrv["/mcp\nStreamable HTTP (Tools + Resources)"]
        VaultSvc["VaultService\n(KeyedMutex + 增量索引 + ETag)"]
        Audit["AuditLogger\n({stateDir}/audit.jsonl)"]
    end

    ExtClient -- "Bearer lwt_obs_xxx\n/plugins/obsidian-vault/api/ext/v1/*" --> IngressBearer
    ExtClient -- "Bearer lwt_obs_xxx\n/plugins/obsidian-vault/mcp" --> IngressBearer
    IngressBearer --> AuthMW

    LwtMcpClient -- "X-Api-Key: lwt_live_xxx\n/mcp" --> ApiKeyMW --> HostMcp --> DynProv
    DynProv -- "127.0.0.1:18108/mcp\nX-LWT-Internal-Secret" --> AuthMW

    AuthMW --> ExtRest --> VaultSvc
    AuthMW --> McpSrv --> VaultSvc
    AuthMW --> Audit
```

### 4.3 外部知识库 CRUD REST API 完整契约（`/api/ext/v1/*`）

外部访问基址：`http://<lwt-host>:<port>/plugins/obsidian-vault/api/ext/v1/...`

| 分组 | Method & Path | 能力说明 | 所需 Capability | 关键参数、并发与安全契约 |
| :--- | :--- | :--- | :--- | :--- |
| **Vault** | `GET /vaults` | 列出当前 Token 授权范围内的 Vault | `vault:read` | 默认隐藏宿主机 `rootPath`（仅 `vault:manage` 可见） |
| | `GET /vaults/{vaultId}` | 单库元数据、统计与当前 Token 可见前缀 | `vault:read` | 返回 `noteCount`, `folderCount`, `readOnly`, `lastIndexedAt`, `effectivePrefixes` |
| | `POST /vaults` / `DELETE /vaults/{vaultId}` / `POST /vaults/{vaultId}/reindex` | 注册/解绑 Vault 或重建索引 | `vault:manage` | 仍受 `IsRestrictedVaultRoot` 硬约束；`/reindex` 返回 `202 Accepted` |
| **目录** | `GET /vaults/{vaultId}/tree` | 获取按前缀边界裁剪后的目录树 | `vault:read` | Query: `prefix`, `depth` (1..10), `includeFiles`, `hideFolderNotes` |
| | `GET /vaults/{vaultId}/folders` | 目录仪表盘总览与 Folder Note | `vault:read` | Query: `path`；结果严格按前缀白/黑名单过滤 |
| | `POST /vaults/{vaultId}/folders` | 创建目录（可选生成 Folder Note） | `note:write` | Body: `{"path", "withFolderNote": false}` |
| **读取** | `GET /vaults/{vaultId}/notes/{*path}` | 读取单篇笔记原文、Frontmatter、大纲、双链 | `note:read` | 支持 `If-None-Match`（命中返回 `304`）；Query `fields=raw,frontmatter,headings,links,html`（默认不含 `html` 节省带宽）；响应必带 `ETag: "<sha256>"` |
| | `HEAD /vaults/{vaultId}/notes/{*path}` | 探测存在性、长度、修改时间与 ETag | `note:read` | 返回 `200`/`404` + `ETag`、`Last-Modified`、`Content-Length` |
| **写入** | `POST /vaults/{vaultId}/notes` | 新建笔记（默认禁止覆盖已有文件） | `note:write` | Body: `{"path", "content", "frontmatter"?: {}, "ifNotExists": true}`；已存在返 `409 Conflict`；成功返 `201` + `ETag` |
| | `PUT /vaults/{vaultId}/notes/{*path}` | 整篇更新（**强制乐观锁**） | `note:write` | **必须携带 `If-Match: "<etag>"`**（缺失返 `428 Precondition Required`，不匹配返 `412 Precondition Failed` 附 `currentEtag`）；仅显式 `force=true` 且具备 `note:force_overwrite` 时可豁免 |
| | `PATCH /vaults/{vaultId}/notes/{*path}` | 结构化局部修改（追加/前置/标题区块替换/精确文本替换/Frontmatter 合并） | `note:write` | 支持 `op`: `append | prepend | replace_heading | replace_text | merge_frontmatter` 及 `dryRun`；在 Per-Note Mutex 内原子读改写 |
| | `POST /vaults/{vaultId}/notes/move` | 移动或重命名笔记/目录 | `note:write` | Body: `{"from", "to", "updateWikilinks"?: false}`；**同时校验源与目标路径均在授权前缀内** |
| **删除** | `DELETE /vaults/{vaultId}/notes/{*path}` | 删除笔记（默认软删移入 `.trash/`） | `note:delete`（软删）<br>`note:purge`（物理删） | Query: `permanent=false`；支持 `If-Match` 防误删已变更文件；软删返回 `trashPath` |
| | `GET /vaults/{vaultId}/trash`<br>`POST /vaults/{vaultId}/trash/restore` | 查看回收站与安全恢复 | `note:delete` / `note:write` | 恢复时校验 `targetFolder` 满足 `allowedPrefixes` |
| **检索与图谱** | `GET /vaults/{vaultId}/search` | 全文、标题、路径、标签与 Frontmatter 过滤检索 | `note:search` | Query: `q`, `tag`, `prefix`, `fm.<key>=<val>`, `limit` (1..200), `offset`；结果实时剔除越权路径 |
| | `GET /vaults/{vaultId}/tags` / `/tasks` | 聚合标签与任务清单（按授权范围重算） | `note:search` | Query: `prefix`, `status=open|done|all` |
| | `GET /vaults/{vaultId}/links` / `/graph` | 正反向双链、断链与局部/全局知识图谱 | `graph:read` | 超出授权前缀的关联节点自动过滤或脱敏，防元数据泄漏 |
| **批量** | `POST /vaults/{vaultId}/batch` | 单请求执行多条读/写/删操作 | `batch:exec` + 逐条子权限 | 单批硬上限 50 条；返回逐条结果与新 `etag` |

#### 并发控制、性能与路径安全边界
1. **Per-Note Keyed Mutex**：在 `VaultService` 引入按 `vaultID + "\x00" + normPath` 分片的路径级互斥锁，保护 `读盘校验 ETag -> Patch/Append 计算 -> WriteFileAtomic` 临界区，彻底消除并发写覆盖。
2. **单文件增量索引**：新增 `upsertSingleNoteIndex` 与 `removeSingleNoteIndex`，单篇 CRUD 仅局部更新该笔记及其正反向链索引，消除大库同步全量 `buildIndex` 抖动。
3. **纵深路径防护**：入口做二次 URL 编码穿越拦截（拒绝 `%2e%2e`/`%2f`/`%5c`/`\x00`）→ 复用 `ResolveInsideVault`（`EvalSymlinks` 锚定 `realRoot`）→ 写盘前 `os.Lstat` / `O_NOFOLLOW` 消除 TOCTOU 软链替换竞态 → 硬性封禁 `.obsidian/`、`.git/`、`.lwt-binding.json` 外部写入。

### 4.4 MCP 接口设计（Tools + Resources + 动态裁剪）

#### A. MCP Tool 清单（全部遵循 `obsidian_` 前缀，支持 `dryRun` 与风险分级）

| 工具名 | 状态 | 风险级别 | 所需 Capability | 核心能力与增强点 |
| :--- | :--- | :--- | :--- | :--- |
| `obsidian_list_vaults` | 已有增强 | `Read` | `vault:read` | 返回当前 Token 可见 Vault 及有效前缀，隐藏宿主机绝对路径 |
| `obsidian_list_tree` | **新增** | `Read` | `vault:read` | 支持 `prefix`/`depth` (默认 3)/`includeFiles`，便于 Agent 快速建立目录认知 |
| `obsidian_list_folder` | 已有 | `Read` | `vault:read` | 返回指定目录总览与 Folder Note |
| `obsidian_search` | 已有增强 | `Read` | `note:search` | 支持 `q`/`tag`/`prefix`/`frontmatterFilter`/`limit`，按前缀过滤并返回高亮摘要与 `etag` |
| `obsidian_read_note` | 已有增强 | `Read` | `note:read` | 默认 `includeHtml=false` 节省上下文 Token；返回 `raw`/`frontmatter`/`headings`/`links`/`etag` |
| `obsidian_get_links` | 已有 | `Read` | `graph:read` | 查询单篇笔记正反向双链与断链 |
| `obsidian_query_graph` | **新增** | `Read` | `graph:read` | 查询局部 BFS 或全局 Top-N 知识图谱节点与边 |
| `obsidian_list_tags` | **新增** | `Read` | `note:search` | 按授权前缀聚合标签频次 |
| `obsidian_create_note` | 已有增强 | `Execute` | `note:write` | 新建笔记（禁覆盖），新增 `frontmatter` 与 `dryRun` |
| `obsidian_update_note` | 已有增强 | `Execute` | `note:write` | 强制要求 `expectedEtag`（或 `append=true`），支持 `dryRun` |
| `obsidian_patch_note` | **新增** | `Execute` | `note:write` | 支持 `append`/`prepend`/`replace_heading`/`replace_text`/`merge_frontmatter` + `dryRun`，大幅降低长笔记编辑 Token 消耗 |
| `obsidian_move_note` | **新增** | `Execute` | `note:write` | 移动/重命名笔记，双向校验源与目标前缀边界 |
| `obsidian_trash_note` | 已有增强 | `Dangerous` | `note:delete` | 仅允许软删移入 `.trash/`（**MCP 通道永不暴露物理删除**），支持 `expectedEtag` 与 `dryRun` |
| `obsidian_batch_notes` | **新增** | `Execute` | `batch:exec` + 子权限 | 单次批量执行最多 20 条 `read`/`create`/`patch` 操作 |

#### B. MCP Resource 规范
- 声明能力：`capabilities: { "tools": {}, "resources": { "subscribe": false, "listChanged": true } }`。
- `resources/templates/list` 暴露模板 `obsidian://vault/{vaultId}/note/{path}`，避免大库在 `resources/list` 倾泻数千文件压爆模型上下文；`resources/list` 仅返回顶层 `obsidian://vaults`、`obsidian://vault/{vaultId}/tree` 及最近修改的 Top-50 授权笔记；`resources/read` 执行与 REST 等价的权限校验，越权返回 JSON-RPC `-32003 Forbidden`。

#### C. 动态 `tools/list` 裁剪与五步二次鉴权时序

```mermaid
sequenceDiagram
    participant Agent as 外部 AI Agent
    participant Auth as AuthMW + Authorizer
    participant MCP as Obsidian MCP Handler
    participant Svc as VaultService

    Agent->>Auth: POST /plugins/obsidian-vault/mcp (tools/list, Bearer lwt_obs_xxx)
    Auth->>Auth: 校验 Token Hash / 有效期 / IP 白名单 / 限流 / mcp:invoke
    Auth->>MCP: 注入 TokenContext (capabilities + vaultScopes + allowedTools)
    MCP->>MCP: 过滤工具: 仅保留 capabilities 满足 且 allowedTools 命中\n(若全部 Vault 均为 readOnlyOverride 则自动剔除写/删工具)
    MCP-->>Agent: 返回裁剪后的 tools[] (零信息泄漏)

    Agent->>Auth: POST /plugins/obsidian-vault/mcp (tools/call: obsidian_patch_note)
    Auth->>MCP: 注入 TokenContext
    MCP->>MCP: 五步二次校验: 1.mcp:invoke 2.allowedTools 3.Capability\n4.Vault归属与readOnlyOverride 5.前缀白黑名单+Realpath
    alt 任一步骤拒绝
        MCP-->>Agent: JSON-RPC -32003 Forbidden + 记录 audit.jsonl (outcome=deny)
    else 全部通过
        MCP->>Svc: KeyedMutex 原子执行 Patch + 增量索引
        Svc-->>MCP: 返回新 ETag 与 diff 摘要
        MCP-->>Agent: JSON-RPC 200 Result + 记录 audit.jsonl (outcome=allow)
    end
```

### 4.5 细粒度权限模型、存储结构与类 LWT 风格 UI

#### A. 权限存储结构（`{stateDir}/api_keys.json`，权限 `0600`）
```json
{
  "id": "obs_key_01j9x7k2",
  "name": "Cursor 架构文档只读助手",
  "keyPrefix": "lwt_obs_a9f3",
  "keyHash": "<sha256-hex>",
  "isEnabled": true,
  "preset": "readonly_assistant",
  "channels": ["rest", "mcp"],
  "capabilities": ["vault:read", "note:read", "note:search", "graph:read", "mcp:invoke"],
  "allowAllVaults": false,
  "vaultScopes": [
    {
      "vaultId": "vlt_main",
      "allowedPrefixes": ["Projects/LWT/", "Architecture/"],
      "deniedPrefixes": ["Projects/LWT/Secrets/"],
      "readOnlyOverride": true
    }
  ],
  "allowedTools": ["*"],
  "rateLimit": { "requestsPerMinute": 120, "writesPerMinute": 20, "maxPayloadBytes": 2097152 },
  "ipAllowlist": ["10.126.1.0/24", "127.0.0.1/32"],
  "createdAt": "2027-01-02T08:00:00Z",
  "expiresAt": "2027-04-02T08:00:00Z",
  "lastUsedAt": "2027-01-02T08:10:00Z"
}
```

#### B. 双维权限矩阵与预设模板
- **笔记库级规则（Fail-Closed + Deny-Overrides）**：
  - `allowAllVaults=false` 且 `vaultScopes` 为空时拒绝一切访问；
  - `deniedPrefixes` 优先级恒高于 `allowedPrefixes`，系统强制隐式追加 `.obsidian/`、`.git/`、`.lwt-binding.json`；
  - 单库可设 `readOnlyOverride=true`（允许同一 Token 对库 A 只读、对库 B 可写）；
  - 越权过滤贯穿 `tree`、`search`、`tags`、`links`、`graph`、`resources/list`，杜绝侧信道探测。
- **内置 4 套快捷预设（对齐 LWT `ApiKeysView.js`）**：
  1. `readonly_assistant`（只读助手）：`vault:read`, `note:read`, `note:search`, `graph:read`, `mcp:invoke`；
  2. `editor_agent`（读写编辑）：只读 + `note:write`, `batch:exec`（不含删除与库管理）；
  3. `vault_maintainer`（知识库维护者）：读写 + `note:delete`（仅 `.trash/` 软删）；
  4. `admin`（全量业务）：含 `note:purge`、`note:force_overwrite`、`vault:manage`（仍禁止自举操作密钥与审计配置）。
- **审计日志（`{stateDir}/audit.jsonl`，单文件 10 MiB 轮转保留 5 份）**：记录 `ts`, `requestId`, `channel`, `tokenId`, `clientIp`, `action`, `vaultId`, `path`, `outcome`, `httpStatus`, `latencyMs`, `etagBefore`, `etagAfter`，**严禁落盘明文 Token 与完整笔记正文**。

#### C. 类 LWT 风格管理 UI 交互（嵌入 `plugins/obsidian-vault/ui`）
在 `obsidian-vault` 顶栏新增「API & MCP 密钥」入口（仅管理员 `platform_session` 可见），采用与 LWT `ApiKeysView.js` 一致的布局心智：
1. **顶部密钥列表**：展示名称、脱敏前缀（`lwt_obs_xxxx...`）、启用通道徽章（`REST`/`MCP`）、授权 Vault 摘要、最近使用时间、有效期，支持一键 `启用/禁用`、`克隆`、`轮换`、`删除`。
2. **创建/编辑抽屉（三段式配置）**：
   - **第一段：基础与快捷预设**（名称、有效期、IP CIDR 白名单、限流配额、4 套预设一键切换）；
   - **第二段：笔记库与目录边界**（勾选 Vault 列表，每个 Vault 内联配置 `只读覆写` 开关、可视化目录树点选 `允许前缀` 与 `排除前缀`）；
   - **第三段：功能权限与 MCP 工具矩阵**（复刻 `ApiKeysView.js` 的分类三态复选框、风险等级标色 `Read/Execute/Dangerous` 与搜索过滤）。
3. **一次性明文弹窗与接入片段**：创建成功后弹窗仅展示一次完整 `lwt_obs_*` 密钥，并一键生成 `curl` 测试命令与 Claude/Cursor MCP JSON 配置片段。
4. **审计日志抽屉**：调用管理员专属 `GET /api/v1/audit`，支持按 Token、Vault、动作与 `deny/conflict` 状态筛选排障。

---

## 5. 分阶段实施路线图（P0 / P1 / P2）与验收门禁

### 5.1 阶段依赖关系

```mermaid
flowchart LR
    P0A["P0-1: lwtkit PluginInvokeClient\n& 修正 signal-watch payload"]
    P0B["P0-2: obsidian-vault 底座加固\n(KeyedMutex / 增量索引 / 强制If-Match)"]
    P0C["P0-3: obsidian-vault 权限引擎\n(TokenStore / Authorizer / RateLimit / Audit)"]
    P1A["P1-1: 外部 REST API /api/ext/v1/*\n& MCP 14工具 + Resources + 动态裁剪"]
    P1B["P1-2: 绑定底座 BindingRegistry/FSM\n& 单向镜像接入 signal-watch + resource-hub"]
    P1C["P1-3: 双向增量同步 + 冲突裁决\n& 接入 story-studio"]
    P2A["P2-1: 类 LWT 风格 API/MCP 权限 UI\n& 共享挂件 lwt-obsidian-bind-widget.js"]
    P2B["P2-2: 可选宿主增强\n(McpServerEngine.GetCatalog 聚合动态工具)"]
    P2C["P2-3: 热更新部署 + 全量自动化验收"]

    P0A --> P1B
    P0B --> P1A
    P0B --> P1B
    P0C --> P1A
    P1B --> P1C
    P1A --> P2A
    P1C --> P2A
    P1A --> P2B
    P2A & P2B --> P2C
```

### 5.2 分阶段实施明细

| 阶段 | 核心交付物与改动范围 | 风险缓解措施 | 退出验收标准 |
| :--- | :--- | :--- | :--- |
| **P0：底座加固与安全引擎** | 1. `plugins/_shared/lwtkit` 新增 `PluginInvokeClient` 与 `obsidianbind` 公共接口；修正 `signal-watch/internal/notify/client.go` 的 `"payload"` 字段。<br>2. `obsidian-vault/internal/service` 落地 Per-Note Keyed Mutex、单文件增量索引、`WriteFileAtomic` 写前 `O_NOFOLLOW`/`Lstat` 检查。<br>3. `obsidian-vault/internal/auth` 落地 `TokenStore`、`Authorizer`（Fail-Closed）、`RateLimiter` 与 `AuditLogger`。 | 仅新增内部模块与锁粒度优化，不改变现有 `/api/v1/*` 控制台行为；全量覆盖 Go 单元测试。 | `go test -race ./...` 全部通过；并发 50 协程写同篇笔记零 Lost Update；单篇写入不再触发全库 `WalkDir`。 |
| **P1：外部 API/MCP 与多插件绑定引擎** | 1. `obsidian-vault/plugin.json` 新增 `plugin_bearer` Ingress 路由并更新 `allowedCallers`；上线 `/api/ext/v1/*` 与升级 `/mcp`（14 工具 + `resources/*` + 动态 `tools/list` 裁剪）。<br>2. 落地 `BindingRegistry`、`BindingFSM`、`.lwt-binding.json` 忽略与 `mirror_one_way`/`on_demand_snapshot`，接入 `signal-watch` 与 `resource-hub`。<br>3. 落地 `bidir_incremental`（1.5s 抑制窗口 + 防误删守卫 + 冲突裁决），接入 `story-studio`（经 `Store.Commit` 回写）。 | 单向与双向分步交付；双向模式默认 `keep_both_rename`；所有插件通过 `-HotUpdatePlugin` 独立热更，零容器停机。 | 外部 REST CRUD + `If-Match` `428/412` + 路径穿越/软链逃逸全部拦截；MCP 不同权限 Token 返回差异化 `tools/list`；三源插件绑定与同步闭环跑通。 |
| **P2：UI 体验闭环、宿主可选增强与全量验收** | 1. `obsidian-vault/ui` 上线类 LWT `ApiKeysView` 风格密钥与审计面板、绑定总览与冲突裁决视图。<br>2. 三源插件嵌入共享 `lwt-obsidian-bind-widget.js` 一键绑定挂件。<br>3. （可选）LWT 宿主 `McpServerEngine.GetCatalog()` 聚合 `IDynamicMcpToolProvider` 目录，使 `obsidian_*` 在宿主 `ApiKeysView.js` 中可勾选。 | 前端严格遵循原生 ESM 零构建规范与容器高度门禁；宿主改动仅限只读目录聚合，不触碰鉴权主链路。 | 前端静态门禁与契约回归通过；真机浏览器零 `pageerror`；外部 MCP 客户端（Streamable HTTP）与宿主 `/mcp` 双通道验收通过。 |

### 5.3 可观测验收门禁清单

1. **后端单测与竞态检测（Go）**：
   - 对 `obsidian-vault`、`resource-hub`、`signal-watch`、`story-studio`、`lwtkit` 运行 `go test -race ./...`。
   - 必测用例矩阵：
     - **安全红线**：`%2e%2e` 双重编码穿越、Vault 内恶意软链指向 `/etc/passwd`、越权访问 `.obsidian/` 与 `deniedPrefixes`、缺失 `If-Match` 返回 `428`、过期/禁用 Token 返回 `401`、外部 Token 访问 `/api/v1/api-keys` 返回 `403`。
     - **状态机与并发**：重复 `idempotencyKey` 幂等返回、前缀重叠返回 `409`、1.5s 抑制窗口不触发双向死循环、批量删除 >30% 触发防误删转 `CONFLICT`、进程重启从中间态 `SYNCING` 自愈至 `DRIFTED`。
2. **契约与前端静态门禁**：
   - 运行 `node scripts/verify-ui-and-agent-contracts.mjs`、`node scripts/token-lint.cjs` 及前端门禁 `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`，确认无控制台报错与视口高度越界。
3. **热更新与真机联调验收**：
   - 使用 `scripts/deploy-remote.ps1 -HotUpdatePlugin <id>` 依次热更 `obsidian-vault`、`signal-watch`、`resource-hub`、`story-studio`（零容器重建）。
   - **REST & MCP 联调**：使用只读 Token 与读写 Token 分别调用 `/plugins/obsidian-vault/api/ext/v1/*` 与 `/plugins/obsidian-vault/mcp`（验证 `tools/list` 动态裁剪、`resources/read` 越权返回 `-32003`、`obsidian_patch_note` 精确局部修改、审计日志 `audit.jsonl` 完整落盘且无明文密钥）。
   - **浏览器巡检**：在目标实例验证三源插件「一键绑定到 Obsidian」全流程、在 Obsidian 控制台验证密钥创建/一次性明文展示/即时禁用生效与冲突裁决界面。
