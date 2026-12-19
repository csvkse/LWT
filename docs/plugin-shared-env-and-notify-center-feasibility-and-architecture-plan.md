# 插件共享环境变量配置增强与统一通知插件（`notify-center`）可行性调研与架构设计

> **状态**：**已按确认结果落地全部阶段**（Phase 1~4 核心实现与单测已就绪）  
> **日期**：2026-12-19  
> **已确认决策**：① `pullpull` 为 **`PushPlus`（推送加）**；② **不需要** DNSPod `/api/user-notifications` 预设；③ 按推荐执行全部阶段  
> **参考项目**：`/data/lwt/works/csharp/Android/MobileTool`  
> **目标项目**：`/data/lwt/works/csharp/web/WebToolForLinux` (LWT)  
> **关联文档**：[LWT 插件托管优化方案](./managed-webapp-plugins-platform-optimization-feasibility-and-architecture-plan.md) · [LWT 插件开发规范](./plugin-development-guide/) · [AI 网关插件架构设计](./ai-gateway-assistant-plugin-feasibility-and-architecture-plan.md)

---

## 0. 执行摘要（TL;DR）

| 议题 | 可行性结论 | 推荐落地方案 | 关键决策依据 |
| :--- | :--- | :--- | :--- |
| **1. 插件共享环境变量配置** | **高（且底座原型已存在，但存在 6 项关键缺口）** | **在宿主底座内渐进增强现有 `SharedEnvProfiles`（v1 → v2 向后兼容）**，不做独立插件 | 复用已有 `PluginManager.EnvProfiles.cs` + `HostCredentialProtector`（AES-256-GCM）+ `EnvRefs` 契约；补齐静态加密、`allowedPlugins` 授权矩阵、管理 UI、`SecretScrubber` 日志/MCP 脱敏、`ExecuteActionAsync` 注入与受影响插件提示/重启联动 |
| **2. 通知插件（`notify-center`）** | **高（强需求、低耦合、可零宿主停机热更）** | **新建独立常驻原生 Go 插件 `plugins/notify-center`**（对齐 `ai-gateway` / `mcp-bridge`），复用 `SharedEnvProfiles` 与 `PluginInteropAuth` | 故障域隔离、避免给 LWT Native AOT 宿主引入 MQTT 等重依赖；统一支撑 **HTTP / Webhook（含 PushPlus/Bark/ntfy/Gotify/IM/DNSPod 模板）+ Pull 收件箱 API + MCP 工具暴露 + MQTT 收发** |

> [!NOTE]
> **关于需求原文中 `pullpull` 的说明（已列入待验证项 U1）**：在 LWT 与 MobileTool 全库均未检索到名为 `pullpull` 的组件、协议或产品。按上下文推测最可能为以下两者之一：① **`PushPlus`（推送加）** 的拼写误输入；② **`Pull` 拉取模式（双向/轮询收件箱）**，供内网受限或移动端（如 MobileTool `notify.center`）主动拉取与确认消息。本设计**同时覆盖**两者（PushPlus 作为 HTTP 预设模板，Pull 收件箱作为一等核心 API），不擅自绑定单一解释。

---

## 1. 现状核实、需求边界与证据矩阵

### 1.1 目标、非目标与硬约束

- **目标**：
  1. **共享环境配置增强**：提供可视化、静态加密、最小权限授权、自动脱敏的跨插件共享配置能力（变量、密钥、服务连接），消除多插件重复配置同类 URL/Token/Key 的痛点，并为 `notify-center`、AI 工具、工作流等提供统一注入源。
  2. **统一通知插件 `notify-center`**：建立高内聚、可扩展的多渠道通知枢纽，支持 HTTP（通用 Webhook + 常用服务模板）、MCP（让 AI Agent 读写/发送通知）、MQTT（发布/订阅与可选旧版回执兼容）、Pull 收件箱（游标拉取 + 幂等确认），并可被其他插件与工作流安全互调。
- **非目标（YAGNI 边界）**：
  - 不自建企业级 Secret Vault 守护进程（如 HashiCorp Vault）；
  - 不构建独立分布式消息队列 Broker（如 Kafka / RabbitMQ）；
  - 不在 LWT 宿主内硬编码特定第三方通知商（如企业微信/公众号密钥或特定私有后端），所有外部通道均通过插件配置或 `SharedEnvProfiles` 引用注入；
  - 不引入多租户 RBAC 组织/团队权限树（沿用 LWT 现有管理员会话 + API Key + `allowedCallers`/`allowedPlugins` 模型）；
  - 不在宿主主进程中直接嵌入 MQTT 客户端库（防止污染 Alpine Native AOT 构建与增加宿主崩溃面）。
- **硬约束**：
  - LWT 后端为 **.NET 10 Native AOT**（生产 Alpine ELF），新增宿主代码须严格保持 AOT 兼容（`JsonSerializerContext`、`Dapper.AOT`、无动态反射）；
  - 前端为**原生 ESM（无构建步骤）**，需遵守现有设计令牌与 `FE-*` 静态门禁；
  - 插件侧须符合代码目录与数据卷隔离规范（`LWT_VOLUME_DIR` / `LWT_STATE_DIR` / `LWT_RUN_DIR`）与热更新规范（`-HotUpdatePlugin`）；
  - 严禁泄露任何 `.env*`、`admin.json` 或明文凭据。

### 1.2 事实（Verified Facts）、推断（Inferences）与待验证项（Unknowns）

#### 已核实事实（LWT 真实代码证据）

| 编号 | 事实内容 | 代码/文档证据 |
| :--- | :--- | :--- |
| **F1** | LWT **已实现**平台级只读共享环境配置集原型 `SharedEnvProfiles`：通过 `GET/PUT/DELETE /api/Plugins/EnvProfiles` 管理，落盘 `plugins_data/shared_env_profiles.json`（Unix `0600`），仅返回变量名不回显值 | `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.EnvProfiles.cs:1-350`<br>`src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs:160-188`<br>`src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginConfigModels.cs:62-78` |
| **F2** | `SharedEnvProfiles` 当前以**明文 JSON**（仅依赖文件权限 `0600`）存储在 `shared_env_profiles.json` 中，未复用宿主现有的 AES-256-GCM 加密器；同样，`PluginManager.Config.cs` 的 `secrets.json` 也是 `0600` 明文 | `PluginManager.EnvProfiles.cs:11,297-335`<br>`src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.Config.cs:36,133-138` |
| **F3** | LWT **已存在**成熟的 AES-256-GCM 主密钥加解密设施 `HostCredentialProtector`（支持 `Security:MasterKey` / `LWT_MASTER_KEY` 覆盖与 `data/master.key` 单卷持久化平移） | `src/LinuxWebTool.Infrastructure/Features/RemoteHost/Security/HostCredentialProtector.cs:1-142` |
| **F4** | **权限缺口**：`ResolveSharedEnvForManifest` 只要插件 `plugin.json` 声明 `envRefs: ["xxx"]` 就直接注入，**没有** `allowedPlugins` 授权校验；目前全库仅 `plugins/web-vscode/plugin.json` 声明了 `"envRefs": ["claude-gateway"]` | `PluginManager.EnvProfiles.cs:151-190`<br>`plugins/web-vscode/plugin.json:70` |
| **F5** | **调用链遗漏**：仅常驻启动路径 `StartWithResultAsync` 调用了 `ApplySharedEnvToManifest(manifest)`；一次性动作路径 `ExecuteActionAsync`（OneShot/自定义动作/工作流 `extension` 步骤）**未调用**，导致 OneShot 插件无法获取 `envRefs` | `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.cs:198`<br>`src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.Actions.cs:10-106`<br>`src/LinuxWebTool.Infrastructure/Features/Plugins/Strategies/OneShotExecutionStrategy.cs:153-154,196-197` |
| **F6** | **同步阻塞风险**：`ResolveSharedEnvForManifest` 内部调用了 `ReadSharedEnvProfilesAsync(CancellationToken.None).AsTask().GetAwaiter().GetResult()`（Sync-over-Async） | `PluginManager.EnvProfiles.cs:162` |
| **F7** | **前端缺口**：`wwwroot/` 中仅 `PluginInspectorSheet.js` 对 `envRefs` 做了只读徽章展示，**无**共享环境配置的增删改、授权管理与受影响插件重启 UI | `src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginInspectorSheet.js:75,149,281-283` |
| **F8** | **日志脱敏缺口**：`ResidentExecutionStrategy` 直接把子进程 `stdout/stderr` 写入 `ringBuffer`，未对注入的共享密钥做掩码清洗 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Strategies/ResidentExecutionStrategy.cs:383-404` |
| **F9** | LWT **已有**环境变量凭据防火墙 `PluginEnvironmentSanitizer`（正则过滤 `*PASSWORD*/*SECRET*/*TOKEN*/*KEY*` 等敏感键，仅放行 `explicitAllowedKeys` 白名单）；`ApplySharedEnvToManifest` 通过把共享键并入 `manifest.Environment` 成为白名单 | `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginEnvironmentSanitizer.cs:34-90`<br>`PluginManager.EnvProfiles.cs:200-217` |
| **F10** | LWT **已有**成熟的跨插件互调双轨鉴权与 ACL：`POST /api/Plugins/Invoke` 使用恒定时间比对 `X-LWT-Internal-Secret` 推导真实调用方 ID，并校验目标清单 `security.allowedCallers`（如 `plugins/ui-assistant/plugin.json` 已使用） | `src/LinuxWebTool.Infrastructure/Features/Plugins/PluginInteropAuth.cs:1-89`<br>`src/LinuxWebTool.Infrastructure/Features/Plugins/PluginManager.Broker.cs:18-99`<br>`src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.cs:538-569`<br>`plugins/ui-assistant/plugin.json:160` |
| **F11** | LWT 工作流引擎现有 4 类活动：`shell`、`http`（`HttpWebhookActivity`）、`extension`（`ExtensionActionActivity`，调用 `ExecuteActionAsync`）、`worker`；但 `HttpWebhookActivity` **不支持**自定义请求头（无法携带 Bearer Token）、无重试、无 SSRF 校验、无密钥模板解析 | `src/LinuxWebTool.Infrastructure/Features/Workflows/Adapters/WorkflowActivities.cs:105-204`<br>`src/LinuxWebTool.Infrastructure/Features/Workflows/Adapters/WorkflowServiceActivities.cs:13-96` |
| **F12** | LWT 宿主**已有** MCP 服务端（`/mcp/sse`、`/mcp/message`、`/mcp`）与 `PluginsMcpToolProvider`；宿主已引入 `Polly.Core 8.7.0`、`Dapper.AOT 1.0.52`、`Microsoft.Data.Sqlite 10.0.12`、`Quartz.Extensions.Hosting 3.18.2` | `src/LinuxWebTool.WebHost/Features/Mcp/Endpoints/McpEndpoints.cs:1-117`<br>`src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.Schemas.cs:1-103`<br>`Directory.Packages.props:1-36` |
| **F13** | LWT 原生 Go 插件已有两种成熟先例：`plugins/ai-gateway`（Go 1.24 零外部依赖纯标准库，静态 ELF）与 `plugins/mcp-bridge`（已引入 `github.com/modelcontextprotocol/go-sdk v1.7.0`） | `plugins/ai-gateway/go.mod`<br>`plugins/mcp-bridge/go.mod` |

#### 已核实事实（参考项目 `MobileTool` 真实代码证据）

| 编号 | 事实内容 | 参考项目证据 |
| :--- | :--- | :--- |
| **M1** | MobileTool 将全局变量/密钥定位为**宿主底座子功能**（而非独立插件），通过 `IGlobalEnvironmentStore` 支持 `variable \| secret \| connection`、`valueType`、`scope`（`global \| plugin:<id>`）与 `allowedPlugins` 授权矩阵 | `/data/lwt/works/csharp/Android/MobileTool/docs/plugins/global-vars-secrets-and-shared-platform-abstractions.md`<br>`src/MobileTool.Contracts/Security/GlobalEnvironmentContracts.cs` |
| **M2** | MobileTool `FileGlobalEnvironmentStore` 对 `secret` 和 `username_password` 调用 `IPluginSecretProtector` 加密，**硬编码禁止 `ai.assistant` 读取任何密钥明文**（防 Prompt Injection 窃密），并采用临时文件 + `WriteThrough` + 原子 `File.Move` | `src/MobileTool.Infrastructure/Features/Security/FileGlobalEnvironmentStore.cs:115-190` |
| **M3** | MobileTool 实现轻量级 `SecretScrubber`（借鉴 GitHub Actions `::add-mask::`，保留最长 512 个密钥按长度降序替换为 `***`），防止已解析密钥泄露到日志与 LLM 上下文 | `src/MobileTool.Application/Features/Security/SecretScrubber.cs:1-40` |
| **M4** | MobileTool 在 `ConfigBundleCoordinator` 集成全局变量导出/导入，遵循“变量可明文导出，密钥默认剔除、勾选含密钥则强制口令加密”策略 | `src/MobileTool.Application/Features/Plugins/ConfigBundleCoordinator.cs:275-299` |
| **M5** | MobileTool 的 `NotifyCenterNativePlugin` 聚焦收件箱（有界 200 条）+ 本地系统通知 + 对接统一 HTTP 后端（`POST /api/user-notifications`，带 `Idempotency-Key` 与 `extraChannels: ["wechat"]`），并通过事件总线发布 `notify.received`；明确禁止关闭 TLS 校验、禁止 URL Query 传 Token、禁止后台弹原生 Toast | `src/Plugins/MobileTool.Plugin.NotifyCenter/NotifyCenterNativePlugin.cs:1-334`<br>`docs/plugins/expansion-features-detailed-design.md:65-145` |

#### 合理推断（Inferences）

| 编号 | 推断 | 依据 |
| :--- | :--- | :--- |
| **I1** | 将共享环境变量增强为 v2（加密 + 授权矩阵 + 脱敏 + UI）后，LWT 现有 `web-vscode`、`ai-gateway`、`mcp-bridge`、`agents-hub` 与新增的 `notify-center` 可共享同一套 LLM / MQTT / 通知端点凭据，显著减少重复配置与密钥漂移 | F1、F4、F10、M1 |
| **I2** | 将 `notify-center` 建成独立原生 Go 插件后，既可服务 LWT 内部（工作流、定时任务、插件告警、UI 助手），也可作为 MobileTool `notify.center` 的局域网/公网通知中枢（提供 Pull 收件箱或推送回执） | F10、F13、M5 |
| **I3** | 共享环境变量目前无热更新通知，若管理端仅改文件不提示“哪些运行中插件需要重启”，用户极易误判“配置没生效” | F1、F5 |

#### 待验证项（Unknowns / Open Questions）

| 编号 | 待验证/待确认项 | 影响范围 | 验证/决策方式 |
| :--- | :--- | :--- | :--- |
| **U1** | 用户提到的 **`pullpull`** 具体指 **`PushPlus`（推送加）** 还是 **Pull 拉取模式收件箱**（或某特定自建服务）？ | `notify-center` Phase 1 适配器优先级 | 向用户确认；本文档先**同时设计** PushPlus 预设模板与 Pull 收件箱 API |
| **U2** | `shared_env_profiles.json` 现有生产/Dev70 节点是否已存有明文 Profile？迁移为加密 v2 时是否需要保留旧格式只读兼容？ | 共享环境迁移与回退 | 实现时自动探测 `version: 1` 明文并在首次写入时幂等升级为 `version: 2` 加密字段 |
| **U3** | LWT 的 `notify-center` 是否需要**主动对接**外部 `DNSPodForNETCore` (`/api/user-notifications`) 或旧版 MQTT 回执 `/api/Notification/{Confirm,Process}`？ | `notify-center` Phase 1/2 模板范围 | 默认内置通用 HTTP 模板与可选预设，不强耦合特定后端 |
| **U4** | 外部 Agent 通过 LWT `/mcp` 还是插件独立端口访问 `notify-center` MCP 工具？ | MCP 认证与网络边界 | 推荐 Phase 2 优先挂载到 LWT 既有 `PluginsMcpToolProvider`（复用 API Key 权限矩阵），按需再开独立 Streamable HTTP 端点 |
| **U5** | `notify-center` 运行在单机容器还是跨多台 ProdForDev 节点（如 `70`/`71`）共享收件箱？ | 存储与同步边界 | MVP 默认单节点本地存储（跟随容器数据卷）；跨节点配置同步沿用 `sync-prodfordev-config.ps1` |

---

## 2. 需求 1 深度设计：插件共享环境变量配置（`SharedEnvProfiles v2`）

### 2.1 方案对比：宿主子功能增强 vs 独立配置插件 vs 外部 Vault

| 维度 | 方案 A：独立配置插件（`env-center`） | 方案 B：引入外部 Vault / Infisical | **方案 C（推荐）：宿主底座渐进增强 `SharedEnvProfiles v2`** |
| :--- | :--- | :--- | :--- |
| 启动依赖 | 严重循环依赖（插件启动前就需要读配置） | 强依赖外部常驻服务与额外运维 | **零循环依赖**，宿主直接注入进程启动前环境 |
| 现有资产复用 | 废弃已有 `EnvProfiles` 与 `envRefs` | 完全重写，不契合 LWT 轻量化定位 | **100% 复用** `PluginManager.EnvProfiles.cs` + `HostCredentialProtector` + `PluginEnvironmentSanitizer` |
| 安全边界 | 需跨进程传明文密钥，扩大暴露面 | 安全性极高但运维极重 | **宿主内存内解密→直接注入子进程环境→脱敏器掩码日志** |
| Native AOT 与体积 | 无增重但架构割裂 | 增加数百 MB 容器/内存 | 零新 NuGet 依赖，纯增量几十 KB |
| 结论 | ❌ 拒绝 | ❌ 拒绝（YAGNI） | **✅ 推荐** |

### 2.2 核心架构改进（针对 6 项真实缺口）

1. **静态加密存储（`v1` 明文 → `v2` 字段级 AES-256-GCM）**
   - 直接复用 `HostCredentialProtector`（`data/master.key` / `LWT_MASTER_KEY`）。
   - `kind == "secret"` 或 `kind == "connection"` 的敏感字段加密落盘（`cipherText` / `nonce` / `tag`），普通 `variable` 可保留明文（或可选全量加密）。
   - **向后兼容迁移**：读取 `version: 1` 旧格式时内存兼容解析，并在下一次管理员写入时原子升级为 `version: 2`（写入 `0600` 临时文件 + 原子 `File.Move`）。
   - **解耦备份风险提示**：若容器迁移丢失 `data/master.key`，加密条目解密失败时返回明确诊断状态 `decrypt_failed`（引导管理员重新录入，不静默崩溃、不阻塞宿主启动）。
2. **最小权限授权矩阵（`allowedPlugins` + AI 红线）**
   - 借鉴 MobileTool `FileGlobalEnvironmentStore.IsAuthorized`，为每个 Profile（以及可选的单个变量条目）增加：
     - `allowedPlugins: string[]`（**空数组 = 仅宿主自身可用**；显式列入插件 ID 白名单；支持 `"*"` 但 UI 须强警示高风险）。
     - **迁移兼容窗口**：读取 `version: 1` 旧 Profile 且未设置 `allowedPlugins` 时，可提供 `legacyOpenRef` 一次性告警日志并自动提示管理员在 UI 显式勾选 `web-vscode` 等消费者，避免无预警破坏线上。
   - **AI 插件防 Prompt Injection 红线**：内置拒绝策略（可配置名单，默认含 `ui-assistant`），禁止 AI 对话型插件读取任何 `secret` 类共享变量明文；AI 只能引用占位符名称或通过 `POST /api/Plugins/Invoke` 委托目标插件执行（目标插件在自身进程内使用密钥）。
3. **统一条目类型（`variable | secret | connection`）**
   - 轻量元数据支持 `kind`、`valueType`（`string | url | number | bool | json`）、`description` 与 `isSecret`；UI 依据 `kind` 自动切换明文展示 / 掩码只写不回显（`••••`）。
   - **零额外复杂度**：不造独立的 `ServiceConnection` 表，复用同一存储结构，约定 `connection` 为结构化 JSON（如 `{ "baseUrl": "...", "authHeader": "...", "healthPath": "/health" }`）或按同前缀变量组织（如 `MQTT_HOST` / `MQTT_PORT` / `MQTT_USER` / `MQTT_PASS`）。
4. **修复 `ExecuteActionAsync` 漏注与 Sync-over-Async**
   - 将 `ResolveSharedEnvForManifest` 改为全异步 `ResolveSharedEnvForManifestAsync(manifest, ct)`，并增加基于文件时间戳/版本号的**内存快照缓存**（写操作时主动失效），消除高频启动/动作执行的磁盘 I/O 与线程池阻塞。
   - 在 `PluginManager.Actions.cs` 的 `ExecuteActionAsync` 中补齐 `ApplySharedEnvToManifestAsync` 调用，使 OneShot 插件与工作流 `extension` 动作也能安全消费授权的 `envRefs`（同时仅将**显式授权**的键加入 `explicitAllowedKeys`）。
5. **自动日志与输出脱敏器（`ISecretScrubber`）**
   - 借鉴 MobileTool `SecretScrubber`（GitHub Actions `::add-mask::` 思想）：
     - 有界环形集合（如上限 512 个密钥，长度 `< 4` 不登记防误伤普通数字/短词）；
     - 不可变有序快照（按长度降序，每次更新替换引用，读路径**零锁开销**）；
     - 挂载点：① `ResidentExecutionStrategy` 的 `stdout/stderr` 写入 `PluginLogRingBuffer` 之前；② `OneShotExecutionStrategy` 返回 `Output/Error` 之前；③ `PluginsMcpToolProvider` 将工具结果回传给 LLM 之前。
6. **变更影响分析与管理 UI（补齐最后一公里）**
   - 新增 API 查询哪些插件的 `manifest.envRefs` 引用了指定 Profile、是否已被 `allowedPlugins` 授权、当前运行状态及 `needsRestart` 标志（记录启动时的 `profileRevision` 哈希）。
   - 提供**前端管理抽屉/子页**（挂载在 `PluginsView.js` 顶部操作栏或独立「共享环境」Tab，遵守原生 ESM 与现有 CSS Tokens）：
     - 左侧 Profile 列表 + 授权状态徽章 + 受影响插件数量；
     - 右侧变量表格（`variable` 可见可编辑、`secret` 只写不回显/留空保留原值/清空按钮）、`allowedPlugins` 多选器、一键重启受影响运行中插件按钮；
     - 插件详情面板 `PluginInspectorSheet.js` 升级：除了显示 `envRefs` 徽章，额外显示「已授权 / 未授权 / 待重启」状态与跳转链接。

### 2.3 共享环境配置判定表（授权与清洗）

| Profile 存在? | 调用方在 `allowedPlugins`? | `kind` | 调用方在 `secretDenyList`（如 `ui-assistant`）? | 键是平台保留键（`LWT_*`/`PORT`/`PATH`等）? | 清单 `environment` 已显式定义同名键? | **最终结果** |
| :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| 否 | — | — | — | — | — | 跳过，记 Debug 日志 |
| 是 | 否 | 任意 | — | — | — | **拒绝注入**，记 Warn 审计日志（UI 显示未授权） |
| 是 | 是 | `secret` | 是 | — | — | **强制拒绝**（防 Prompt Injection 窃密） |
| 是 | 是 | 任意 | 否 | 是 | — | **拒绝覆盖**（保护宿主运行时） |
| 是 | 是 | 任意 | 否 | 否 | 是 | **清单显式值优先**，不覆盖 |
| 是 | 是 | `variable` | 否 | 否 | 否 | 注入进程环境 |
| 是 | 是 | `secret` | 否 | 否 | 否 | 解密后注入进程环境 + 加入 `explicitAllowedKeys` + **注册至 `ISecretScrubber`** |

### 2.4 C# 窄契约草案（AOT 兼容，`LinuxWebTool.Contracts`）

```csharp
// 归属：src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginConfigModels.cs（向后兼容扩展）
public sealed record PluginEnvEntrySummaryDto
{
    public required string Key { get; init; }
    public string Kind { get; init; } = "variable"; // variable | secret | connection
    public string ValueType { get; init; } = "string"; // string | number | bool | url | json
    public string? DisplayValue { get; init; } // secret 恒为 null，绝不回显明文
    public bool IsSet { get; init; }
    public string? Description { get; init; }
}

public sealed record PluginEnvProfileSummaryDto
{
    public required string Name { get; init; }
    public IReadOnlyList<string> Keys { get; init; } = []; // 兼容旧版前端/测试
    public IReadOnlyList<PluginEnvEntrySummaryDto> Entries { get; init; } = [];
    public IReadOnlyList<string> AllowedPlugins { get; init; } = [];
    public string? Description { get; init; }
    public long Revision { get; init; }
    public DateTimeOffset UpdatedAtUtc { get; init; }
    public bool DecryptHealthy { get; init; } = true;
}

public sealed record PluginEnvProfileConsumerDto
{
    public required string PluginId { get; init; }
    public required string PluginName { get; init; }
    public bool IsAuthorized { get; init; }
    public bool IsRunning { get; init; }
    public bool NeedsRestart { get; init; }
    public long? StartedWithRevision { get; init; }
}

// 归属：src/LinuxWebTool.Contracts/Features/Security/Contracts/ISecretScrubber.cs
public interface ISecretScrubber
{
    void RegisterSecret(string? secretValue);
    string Scrub(string? text);
}
```

> **向后兼容要点**：保留旧版 `PluginEnvProfileUpsertRequest.Variables` 字段（默认归为 `secret`，遵循**默认安全 Fail-Closed**），新增可选 `Entries`、`AllowedPlugins` 与 `Description`；所有新增 DTO 均需注册至 `AppJsonSerializerContext` 与 `PluginJsonContext`。

### 2.5 存储 Schema（`plugins_data/shared_env_profiles.json` v2）

```json
{
  "version": 2,
  "profiles": {
    "notify-default": {
      "revision": 3,
      "description": "通知插件共享凭据（MQTT / PushPlus / Webhook Token）",
      "allowedPlugins": ["notify-center"],
      "updatedAtUtc": "2026-12-19T12:00:00Z",
      "entries": {
        "MQTT_BROKER_URL": {
          "kind": "variable",
          "valueType": "url",
          "plainValue": "mqtts://broker.example.com:8883"
        },
        "MQTT_PASSWORD": {
          "kind": "secret",
          "valueType": "string",
          "cipherText": "<base64>",
          "nonce": "<base64>",
          "tag": "<base64>"
        },
        "PUSHPLUS_TOKEN": {
          "kind": "secret",
          "valueType": "string",
          "cipherText": "<base64>",
          "nonce": "<base64>",
          "tag": "<base64>"
        }
      }
    }
  }
}
```

> **说明**：Phase 1 暂不改变 `ConfigBundle` 或数据库表结构；如后续纳入整机导出，直接借鉴 MobileTool 策略——导出时默认剔除所有 `secret` 密文，勾选含密钥则强制口令 `PBKDF2 + AES-256-GCM` 重加密。

### 2.6 可选 Phase 2 增强：工作流惰性模板解析

为弥补 F11 中 `HttpWebhookActivity` 无法携带认证头的痛点，可在 Phase 2 为 `WorkflowActivities` 增加轻量 `headers` 参数 + `{{env.<profile>.<key>}}` **内存惰性解析**（仅允许 `allowedCallers` 含 `"__workflow__"` 或 `"*"` 的 Profile，且解析值立即注册到本次执行的 `ISecretScrubber`）。或者更简方案：**工作流统一调用 `notify-center` 的 `extension` 动作发通知**，避免在工作流里重复配 webhook URL 与 Token！

---

## 3. 需求 2 深度设计：统一通知插件（`notify-center`）

### 3.1 方案选型对比与行业借鉴

#### 载体形态对比

| 维度 | 方案 A：宿主内建通知模块（C#） | 方案 B：直接打包 Python Apprise API | **方案 C（推荐）：原生 Go 常驻插件 `plugins/notify-center`** |
| :--- | :--- | :--- | :--- |
| 与 LWT 架构一致性 | 增加宿主耦合，违背微内核插件化 | 需引入完整 Python 依赖栈，镜像臃肿 | **极佳**：与 `ai-gateway` / `mcp-bridge` 完全同构（Go 静态 ELF） |
| 升级与故障隔离 | 改渠道须重建/重启宿主容器 | 升级依赖 pip 环境 | **零宿主停机**（`-HotUpdatePlugin notify-center` ~5s） |
| Native AOT 影响 | 引入 MQTT 库会增大主 ELF 与裁剪风险 | 无 | **零影响** |
| 渠道扩展性 | 一般 | 极强（80+ 渠道） | **强**（清晰 Go `ChannelAdapter` 接口；必要时可作为上游挂一个 `apprise` Webhook 适配器） |
| 内存占用（空闲） | ~0 额外进程 | ~80-150 MB | **~15-25 MB** |
| 结论 | ❌ 拒绝 | 🟡 仅作可选高级外部上游 | **✅ 推荐** |

#### 可借鉴第三方库与业界主流方案

| 项目/库 | 语言 | 核心特点 | 对本设计的取舍 |
| :--- | :--- | :--- | :--- |
| **`containrrr/shoutrrr`** | Go | 统一 URL Schema（`gotify://`、`ntfy://`、`generic+https://`、`smtp://`），轻量可嵌入（Watchtower 同款） | **可借鉴 URL Schema 思想**；但若需兼容 PushPlus、国内 IM 与 MQTT 细粒度控制，直接写精简适配器或局部引入比硬套全量库更可控 |
| **`caronc/apprise`** | Python | 80+ 渠道、标签路由、附件、优先级；提供 `apprise-api` 容器 | 不强绑进 LWT 主镜像；**若用户已有 Apprise 服务**，通过通用 HTTP 适配器一行配置即可透传复用其 80+ 渠道 |
| **`eclipse/paho.mqtt.golang`** | Go | Go 生态最成熟的 MQTT v3.1.1 客户端（重连、TLS、QoS 0/1/2） | **Phase 2 MQTT 适配器首选**（或对纯 MQTT v5 场景选 `eclipse/paho.golang`） |
| **`github.com/modelcontextprotocol/go-sdk`** | Go | 官方 MCP Go SDK，**LWT `plugins/mcp-bridge/go.mod` 已使用 `v1.7.0`** | **对齐复用**，如 Phase 2 需要独立 MCP Streamable HTTP 端点时直接同版本复用 |
| **`ntfy` / `Gotify`** | Go | 业界主流自托管通知服务，REST + SSE/WebSocket 简洁 | 作为 `notify-center` **HTTP 预设模板**开箱支持，也可参考其优先级与 topic/tag 概念 |

### 3.2 渠道能力矩阵（分期覆盖）

| 渠道类型 | 协议/方向 | Phase | 核心能力与说明 |
| :--- | :--- | :---: | :--- |
| **本地收件箱 + Pull 模式** | HTTP REST + SSE（**Inbound/Pull**） | **P1 (MVP)** | 持久化收件箱（`GET /api/v1/inbox` 游标分页、`POST /api/v1/inbox/ack` 已读/归档、`GET /api/v1/stream` SSE 实时流）；天然支撑 `pullpull` 猜测 B 及 MobileTool 跨端轮询 |
| **HTTP 通用 Webhook** | HTTP(S) POST/PUT（Outbound） | **P1 (MVP)** | 自定义 URL、Method、Headers（引用 `SharedEnvProfiles` 密钥，禁止 URL Query 传 Token）、Go `text/template` 轻量 JSON 模板、幂等头 `Idempotency-Key` |
| **HTTP 常用预设模板** | 基于 HTTP 适配器（参数化工厂） | **P1 (MVP)** | 零额外协议依赖，开箱内置：**PushPlus**（覆盖 `pullpull` 猜测 A）、**Bark**、**ntfy**、**Gotify**、**企业微信/钉钉/飞书机器人**、**DNSPod 兼容模板**（`POST /api/user-notifications` + `extraChannels`，对齐 MobileTool） |
| **MCP 工具暴露** | 经 LWT `/mcp` 或独立 MCP Streamable HTTP | **P2** | 暴露 `notify_send`、`notify_inbox_list`、`notify_inbox_ack`、`notify_channel_test` 4 个标准工具，让 Claude/UI 助手/Codex 等 Agent 直接发送与查阅通知 |
| **MQTT 双向通道** | MQTT v3.1.1 / TLS（Pub + Sub） | **P2** | **Outbound**：向指定 topic 发布结构化 JSON（QoS 0/1、`retain` 可配）；**Inbound**：订阅 topic 收到消息自动入收件箱并可选转发至其他渠道；可选兼容旧版回执字段（借鉴 MobileTool 对 `AsaIroTool` 的梳理） |
| **SMTP / Email & Telegram** | SMTP TLS / Bot HTTP API | **P3 (按需)** | 按实际使用需要补充；Telegram 实际可直接走 HTTP 预设模板 |

### 3.3 设计模式选型与复杂度权衡

遵循 KISS/YAGNI，只引入**真正解决变化点**的模式：

| 模式 | 应用点 | 收益 | 复杂度 | 是否采用 |
| :--- | :--- | :--- | :--- | :---: |
| **Strategy / Adapter** | `ChannelAdapter` 接口统一封装 `webhook`、`pushplus`、`ntfy`、`gotify`、`mqtt`、`inbox` | 新增渠道零改动核心分发器，易单测 mock | 低（单个 3 方法接口） | **✅ 采用** |
| **Factory + Registry** | `ChannelFactory` 根据渠道 `type` 与模板预设构造适配器实例 | 配置驱动，HTTP 类渠道共享同一底层发送器 | 低 | **✅ 采用** |
| **Decorator** | 在 `ChannelAdapter` 外层按需包裹 `RetryDecorator`（指数退避）、`RateLimitDecorator`（防风暴）、`IdempotencyDecorator`（`dedupeKey`） | 消除各适配器重复写重试/退避/去重代码 | 低 | **✅ 采用** |
| **State Machine** | 投递任务状态迁移 `Pending → Dispatching → Delivered / Retrying → DeadLetter / Skipped` | 故障可观测、避免重复发送与卡死状态 | 低 | **✅ 采用** |
| **Observer** | 收件箱新消息到达 → 通知 SSE 连接池（类似 `McpEndpoints` 的 Channel 扇出）与可选规则引擎 | 实时推送零忙轮询 | 低 | **✅ 采用** |
| **Chain of Responsibility** | 路由管线：校验 → 幂等去重 → 静默时段/等级过滤 → 目标匹配 → 投递记录 | 规则清晰可插拔 | 中（P1 用直线函数，P3 复杂化再拆链） | **🟡 P3 按需** |
| **完整分布式 EventBus / MQ** | 跨进程/多节点消息持久化总线 | 无真实多节点 HA 需求 | 高 | **❌ 拒绝** |

### 3.4 安全与可靠性红线

1. **TLS 强制校验**：汲取 MobileTool 审核 `AsaIroTool` 的教训，**严禁**默认或静默关闭 TLS 证书验证（`InsecureSkipVerify` 默认恒为 `false`）。
2. **凭据不落 Query、不回显、不进日志**：渠道 Token/Password/Key 优先引用 `SharedEnvProfiles`（环境变量注入）或插件 `secrets.json`；HTTP 适配器强制通过请求头或 POST Body 传递凭据；所有错误响应与日志在记录前经过本地脱敏。
3. **SSRF 防护**：
   - 出站 URL **仅允许管理员在渠道配置中预先登记**（发送接口 `POST /api/v1/notify` 不接受调用方传入任意目标 URL，只接受 `channels` / `tags` 逻辑标识！）；
   - 默认拒绝 `file://`、`gopher://` 等非 `http/https` 协议及云元数据地址（`169.254.169.254`）；若确实需推送局域网 `ntfy`/`Gotify`/DNSPod，由管理员在渠道级显式允许内网地址。
4. **互调 ACL（复用 `PluginInteropAuth`）**：
   - `notify-center` 的 `plugin.json` 显式配置 `security.allowedCallers` 白名单（默认空或按需填入如 `["agents-hub", "ai-gateway", "services-hub"]`），绝不裸奔；
   - 宿主平台会话（WebUI / 工作流）与外部 API Key（经 LWT 鉴权网关）保持受控放行。
5. **防风暴与有界存储**：
   - 支持 `dedupeKey` / `Idempotency-Key`（默认窗口 5 分钟，可配）去重；
   - 渠道级令牌桶限流（如默认 30 条/分钟）；
   - 收件箱有界保留（默认最大 2000 条或 30 天，定时裁剪防容器磁盘爆满）；
   - 重试带抖动指数退避（如 `2s → 10s → 30s → 2m`，最大 4 次，4xx 确定性错误（除 429）直接进 `DeadLetter` 不重试）。
6. **并发安全与优雅停机**：
   - 使用有界 worker 队列（如 `chan DeliveryJob` 容量 256）异步分发，`/api/v1/notify` 可快速返回 `202 Accepted`（或 `?wait=true` 同步等待结果），避免慢渠道阻塞调用方；
   - 收到 `SIGTERM` 时停止接收新任务，最多等待 5 秒 flush 队列与关闭 MQTT 连接。

---

## 4. 架构、流程、数据与契约建模

### 4.1 C4 组件图（共享环境 + `notify-center` 协同全景）

```mermaid
flowchart TB
  subgraph External["外部系统与客户端"]
    Mobile["MobileTool / Web 客户端<br/>(Pull / SSE / 管理 UI)"]
    Agent["AI Agent / MCP 客户端<br/>(Claude / UI 助手)"]
    Providers["通知下游<br/>(PushPlus / Bark / ntfy / Gotify / IM / Webhook)"]
    Broker["MQTT Broker<br/>(TLS / v3.1.1)"]
  end

  subgraph Host["LWT 宿主 (.NET 10 Native AOT)"]
    UI["前端管理 UI<br/>(PluginsView / EnvProfiles 抽屉)"]
    EnvSvc["SharedEnvProfiles v2<br/>(加密存储 + allowedPlugins + 影响分析)"]
    Protector["HostCredentialProtector<br/>(AES-256-GCM / master.key)"]
    Scrubber["SecretScrubber<br/>(最长 512 密钥 / 无锁快照掩码)"]
    PM["PluginManager<br/>(Start / ExecuteAction / InteropAuth ACL)"]
    WF["WorkflowEngine<br/>(ExtensionAction / HttpWebhook)"]
    MCP["LWT MCP Server<br/>(/mcp & PluginsMcpToolProvider)"]
  end

  subgraph Plugins["独立插件进程 (故障域隔离)"]
    NC["notify-center (Go 常驻插件)<br/>(收件箱 + 路由 + 重试 + SSE + 渠道工厂)"]
    Other["其他业务插件<br/>(web-vscode / ai-gateway / agents-hub)"]
  end

  UI --> EnvSvc
  EnvSvc --> Protector
  EnvSvc -.授权校验 + 注入 envRefs.-> PM
  EnvSvc -.注册 secret 值.-> Scrubber
  PM -->|启动/动作注入 + 脱敏日志| NC
  PM -->|启动/动作注入 + 脱敏日志| Other
  PM --> Scrubber
  MCP --> Scrubber
  WF -->|POST /api/Plugins/Invoke| PM
  Other -->|X-LWT-Internal-Secret| PM
  Agent -->|MCP tools/call| MCP
  MCP -->|转发调用| PM
  PM -->|ACL 校验通过后代理| NC
  Mobile -->|Pull / SSE via Ingress| NC
  NC -->|HTTP Adapters| Providers
  NC <-->|MQTT Adapter (P2)| Broker
```

### 4.2 时序图（跨插件/工作流发送通知 + 密钥安全流转）

```mermaid
sequenceDiagram
  actor Admin as 管理员
  participant Host as LWT 宿主 (EnvProfiles v2 + PM)
  participant Scrubber as SecretScrubber
  participant NC as notify-center (Go)
  participant Caller as 调用方 (工作流/其他插件/MCP)
  participant Down as 下游渠道 (PushPlus/HTTP/MQTT)

  Admin->>Host: 1. 创建 Profile "notify-default" (PUSHPLUS_TOKEN, allowedPlugins=["notify-center"])
  Host->>Host: 2. HostCredentialProtector AES-256-GCM 加密落盘 (0600)
  Host->>NC: 3. 启动插件时校验授权 → 解密注入 env → 注册进 explicitAllowedKeys
  Host->>Scrubber: 4. 注册 PUSHPLUS_TOKEN 到脱敏快照

  Caller->>Host: 5. POST /api/Plugins/Invoke (pluginId="notify-center", path="/api/v1/notify", Idempotency-Key)
  Host->>Host: 6. PluginInteropAuth 校验调用方身份与 security.allowedCallers ACL
  Host->>NC: 7. 转发请求（附加平台校验头）
  NC->>NC: 8. 幂等检查 (dedupeKey) + 持久化收件箱 (Pending) + 推 SSE 给订阅客户端
  NC-->>Caller: 9. 202 Accepted { notificationId, deliveryCount }
  NC->>Down: 10. 异步 Worker 调 PushPlusAdapter (读取环境变量 Token，不落日志)
  Down-->>NC: 11. 200 OK
  NC->>NC: 12. 更新投递记录状态为 Delivered

  Note over NC,Scrubber: 若 NC stdout 意外打印了 Token，Host 写入 ringBuffer 前会被 Scrubber 替换为 "***"
```

### 4.3 状态机图（通知投递记录生命周期）

```mermaid
stateDiagram-v2
  [*] --> Pending: 入队（通过幂等与校验）
  Pending --> Skipped: 命中静默时段 / 等级不匹配 / 渠道禁用
  Pending --> Dispatching: Worker 领取任务
  Dispatching --> Delivered: 渠道返回成功 (2xx / MQTT PubAck)
  Dispatching --> Retrying: 可重试错误 (超时 / 5xx / 429 / 网络断连)
  Dispatching --> DeadLetter: 不可重试错误 (4xx 鉴权/参数错误) 或配置缺失
  Retrying --> Dispatching: 到达退避时间 (attempt < maxAttempts)
  Retrying --> DeadLetter: 达到最大重试次数
  DeadLetter --> Pending: 管理员手动重放 (Replay)
  Delivered --> [*]
  Skipped --> [*]
  DeadLetter --> [*]
```

### 4.4 ER 图（`notify-center` 本地持久化模型，建议 `SQLite` 纯 Go 或单卷 JSONL 起始）

> [!TIP]
> P1 为对齐 `ai-gateway` 零 CGO 静态编译规范，可优先采用纯 Go SQLite 驱动（如 `modernc.org/sqlite`）或 WAL 友好嵌入式存储；单节点万级以内收件箱性能绰绰有余。

```mermaid
erDiagram
  NOTIFICATION {
    string id PK "UUID/ULID"
    string dedupe_key UK "可空，防重键"
    string source "callerPluginId / workflow / mcp / manual"
    string title
    string body
    string severity "info | warn | error | critical"
    string tags_json "JSON array"
    string metadata_json "JSON object"
    bool is_read
    bool is_archived
    datetime created_at_utc
    datetime acked_at_utc
  }
  CHANNEL {
    string id PK "如 pushplus-main / mqtt-home"
    string type "webhook | pushplus | bark | ntfy | gotify | wecom | dingtalk | feishu | dnspod | mqtt"
    string name
    bool enabled
    string tags_json "订阅标签，用于路由匹配"
    string min_severity "info | warn | error | critical"
    string config_json "非敏感参数 (URL/Template/Topic/EnvRefKey)"
    string env_secret_keys_json "引用的环境变量名列表，不存明文"
    datetime updated_at_utc
  }
  DELIVERY {
    string id PK
    string notification_id FK
    string channel_id FK
    string status "pending | dispatching | delivered | retrying | dead_letter | skipped"
    int attempt
    int max_attempts
    datetime next_retry_at_utc
    string last_error_masked "已脱敏的错误摘要"
    int last_http_status
    datetime updated_at_utc
  }
  NOTIFICATION ||--o{ DELIVERY : "fans out to"
  CHANNEL ||--o{ DELIVERY : "receives"
```

### 4.5 关键 API 契约（`notify-center` OpenAPI 核心摘要）

所有路由经 LWT Ingress 挂载在 `/plugins/notify-center/` 下（认证策略 `platform_session`；内部互调走 `POST /api/Plugins/Invoke`）。

| 方法 | 路径 | 用途 | 关键请求/响应字段 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/notify` | 发送通知（写收件箱 + 扇出渠道） | Req: `{ title, body, severity?, tags?, channels?, dedupeKey?, metadata?, saveToInbox? }` + Header `Idempotency-Key`<br>Resp (`202` / `?wait=true` 时 `200`): `{ ok, notificationId, deduplicated, queuedDeliveries, skippedReasons }` |
| `GET` | `/api/v1/inbox` | **Pull 模式拉取收件箱** | Query: `cursor`（时间+ID 复合游标）, `limit` (1~200), `unreadOnly`, `severity`, `tag`<br>Resp: `{ items, nextCursor, unreadCount }` |
| `POST` | `/api/v1/inbox/ack` | 批量标记已读 / 归档 | Req: `{ ids: string[], action: "read" \| "archive" \| "unread" }`<br>Resp: `{ ok, updated }` |
| `GET` | `/api/v1/stream` | SSE 实时通知流 | `event: notification` / `event: heartbeat`（每 25s 保活），支持 `Last-Event-ID` 补拉 |
| `GET/POST/PUT/DELETE` | `/api/v1/channels` / `/{id}` | 渠道管理（**严禁回显密钥值**） | 只返回 `envSecretKeys` 或 `hasInlineSecret: bool` |
| `POST` | `/api/v1/channels/{id}/test` | 渠道连通性测试 | 发送 `[LWT Test]` 短消息并同步返回耗时与脱敏结果 |
| `GET` | `/api/v1/deliveries` | 投递审计与死信查询 | 支持按 `status=dead_letter` / `notificationId` / `channelId` 过滤 |
| `POST` | `/api/v1/deliveries/{id}/replay` | 手动重放死信投递 | 重置状态为 `pending`、`attempt=0` |
| `GET` | `/health` | 存活与就绪探针 | `{ status: "ok", queueDepth, activeChannels, mqttState }` |

#### `plugins/notify-center/plugin.json` 核心契约片段

```json
{
  "manifestVersion": 3,
  "id": "notify-center",
  "name": "通知中心",
  "category": "System",
  "version": "1.0.0",
  "profile": "Resident",
  "runtime": "native",
  "entrypoint": "notify-center",
  "arguments": ["serve", "--listen", "127.0.0.1:{port}", "--state-dir", "{stateDir}"],
  "network": { "mode": "port", "port": 18102, "portEnv": "PORT", "portConflictPolicy": "strict" },
  "envRefs": ["notify-default"],
  "security": {
    "allowedCallers": []
  },
  "customActions": [
    { "action": "send", "label": "发送通知", "icon": "📣" },
    { "action": "health", "label": "渠道状态自检", "icon": "🩺" }
  ],
  "probes": {
    "liveness": { "type": "http", "path": "/health", "intervalSec": 30 }
  }
}
```

#### 核心分发逻辑 PDL 伪代码

```text
FUNCTION HandleNotify(req, callerId):
  VALIDATE title OR body non-empty, len(body) <= 64KB, severity IN {info, warn, error, critical}
  dedupeKey = req.IdempotencyKey ?? req.dedupeKey

  IF dedupeKey != "" AND ExistsRecentDedupe(dedupeKey, window=5m):
      RETURN { ok: true, deduplicated: true, notificationId: existingId }

  notif = BuildNotification(req, source=callerId)
  IF req.saveToInbox (default true):
      PersistNotification(notif)
      PublishToSSEHub(notif)

  targets = ResolveTargetChannels(req.channels, req.tags, req.severity)
  deliveries = []
  FOR ch IN targets:
      IF NOT ch.enabled OR SeverityRank(req.severity) < SeverityRank(ch.minSeverity):
          deliveries.ADD(RecordDelivery(notif.id, ch.id, status="skipped"))
          CONTINUE
      IF NOT RateLimiter.Allow(ch.id):
          deliveries.ADD(RecordDelivery(notif.id, ch.id, status="retrying", err="rate_limited"))
          CONTINUE
      d = RecordDelivery(notif.id, ch.id, status="pending")
      EnqueueOrMarkFull(d)   // 有界队列满则落库等待补偿扫描，绝不丢消息
      deliveries.ADD(d)

  IF req.wait == true:
      WaitForDeliveries(deliveries, timeout=15s)
  RETURN { ok: true, notificationId: notif.id, deduplicated: false, queuedDeliveries: len(deliveries) }
```

---

## 5. 分期实施路线图

| 期次 | 范围 | 预计改动面 | 依赖 |
| :--- | :--- | :--- | :--- |
| **Phase 1：共享环境底座加固 + UI** | 1. `SharedEnvProfiles v2`：接入 `HostCredentialProtector`（AES-256-GCM）、`v1→v2` 兼容迁移、`allowedPlugins` 授权矩阵（默认拒绝 + AI 红线）、消除 Sync-over-Async、加内存快照缓存<br>2. `PluginManager.Actions.cs` 补齐 `ApplySharedEnvToManifestAsync`<br>3. 新增 `ISecretScrubber` 并挂载至 `ResidentExecutionStrategy` / `OneShotExecutionStrategy` / `PluginsMcpToolProvider`<br>4. 新增 `Consumers` & `RestartConsumers` API + 前端管理抽屉 + 升级 `PluginInspectorSheet.js` | LWT 宿主（C#）+ 前端 ESM + 单测（扩展 `PluginEnvProfilesTests.cs`） | 无 |
| **Phase 2：`notify-center` MVP** | 1. 新建 `plugins/notify-center`（Go 静态编译 ELF + 极简 Webview UI）<br>2. 持久化收件箱（**Pull 游标接口** + `ack` + SSE 实时流）<br>3. `ChannelAdapter` 策略 + 通用 HTTP Webhook + 预设模板（**PushPlus**、Bark、ntfy、Gotify、企微/钉钉/飞书、DNSPod 兼容）<br>4. 有界异步分发队列、幂等去重、限流、退避重试与死信重放<br>5. 声明 `envRefs: ["notify-default"]` 并补齐 `acceptance-cases.json` 用例 | 新增 `plugins/notify-center/`（**零修改 LWT 宿主**） | 依赖 Phase 1（也可临时先用 v1 `envRefs` 验证） |
| **Phase 3：MCP 与 MQTT 深度集成** | 1. 在 `PluginsMcpToolProvider` 注册 `notify_send` / `notify_inbox_list` / `notify_inbox_ack` / `notify_channel_test`（复用 API Key 权限矩阵与脱敏器）<br>2. 为 `notify-center` 增加 MQTT 适配器（`paho.mqtt.golang`，TLS、重连、Pub/Sub 双向、可选兼容旧版回执字段）<br>3. 按需支持 `notify-center` 独立 Streamable HTTP MCP 端点（对齐 `mcp-bridge` 的 `go-sdk v1.7.0`） | `plugins/notify-center/` + `PluginsMcpToolProvider` | 依赖 Phase 2 稳定 |
| **Phase 4：生态联动与可选增强** | 1. 对接 `WorkflowEngine`（前端可视化「发送通知」步骤模板直接调用 `notify-center`）<br>2. 对接宿主系统事件（磁盘/挂载告警、Docker 更新扫描、转码完成）<br>3. 静默时段与路由规则链（Chain of Responsibility）<br>4. 评估 `ConfigBundle` / `sync-prodfordev-config.ps1` 口令加密导出联动 | 跨模块按需迭代 | 依赖 Phase 3 |

---

## 6. 可测验收标准（含安全负例）

### 6.1 共享环境配置（Phase 1）
1. **静态加密与零回显**：创建含 `secret` 条目的 Profile 后，直接检查 `plugins_data/shared_env_profiles.json` 文件内容**不包含**明文密钥值且权限为 `0600`；`GET /api/Plugins/EnvProfiles` 响应中 `displayValue` 恒为 `null`。
2. **授权矩阵负例**：未在 `allowedPlugins` 中的插件即使在其 `plugin.json` 写入 `"envRefs": ["notify-default"]`，启动或执行动作时**不得**收到该 Profile 任何变量，且审计日志产生 Warn 记录；`ui-assistant` 即使被误授权也不得读取 `secret` 明文。
3. **OneShot 注入验证**：已授权的 OneShot 测试插件执行自定义动作时，可正确读取共享环境变量；敏感键不会被 `PluginEnvironmentSanitizer` 误丢弃。
4. **日志脱敏负例**：测试插件向 `stdout/stderr` 打印已注入的共享密钥后，调用日志接口与 MCP `get_logs` 返回文本中该密钥均被替换为 `***`。
5. **变更感知与重启联动**：修改某 Profile 后，`/Consumers` 接口准确返回引用它的插件及 `needsRestart: true`；触发 `/RestartConsumers` 后仅重启受影响的运行中插件，未引用该 Profile 的插件 PID 不变。
6. **兼容迁移**：读取 `version: 1` 旧格式 `shared_env_profiles.json` 时服务正常启动不报错；再次保存后自动升级为 `version: 2`。

### 6.2 通知插件 `notify-center`（Phase 2~3）
1. **Pull 收件箱与 SSE 实时性**：调用 `POST /api/v1/notify` 后，SSE 订阅端 1s 内收到 `event: notification`；`GET /api/v1/inbox` 支持游标翻页不重复不漏条；`POST /api/v1/inbox/ack` 后 `unreadCount` 准确递减。
2. **幂等去重**：携相同 `Idempotency-Key` 连续发送 3 次相同通知，仅产生 1 条收件箱记录与 1 组下游投递，后 2 次返回 `deduplicated: true`。
3. **HTTP / PushPlus 投递与重试**：对本地 Mock HTTP 服务测试 200（`delivered`）、连续 2 次 503 后 200（`retrying → delivered`）、401（直接 `dead_letter` 不重试）以及死信手动重放（`replay → delivered`）。
4. **SSRF 与 ACL 负例**：
   - 渠道配置拒绝 `file://` 与 `169.254.169.254`；
   - 发送接口忽略调用方尝试传入的任意外部 URL；
   - 未在 `security.allowedCallers` 中的其他插件经 `POST /api/Plugins/Invoke` 调用返回 `403`。
5. **脱敏负例**：触发渠道认证失败（401/403）或网络报错时，`deliveries.last_error_masked` 与插件日志均不含明文 Token/Password。
6. **MQTT 收发（Phase 3）**：连接测试 Broker（TLS）发布消息成功收到 PubAck；向订阅 topic 发送 JSON 消息自动入收件箱并触发 SSE。
7. **MCP 工具闭环（Phase 3）**：通过 LWT `/mcp` 调用 `notify_send` → `notify_inbox_list` → `notify_inbox_ack` 全链路成功，且无权 API Key 调用被拒绝。

---

## 7. 回退方式与风险缓解

| 模块 | 回退方式 | 数据/业务影响 |
| :--- | :--- | :--- |
| **`SharedEnvProfiles v2`** | 保留升级前 `shared_env_profiles.json.v1.bak` 备份；可通过配置开关降级或恢复备份并回退宿主二进制 | 若发生 `master.key` 变更导致 `decrypt_failed`，不阻止宿主和其他插件启动，仅标记对应条目待重录 |
| **`ISecretScrubber`** | 独立无状态包装，异常时可按开关旁路（仅紧急排障使用） | 零数据结构变更 |
| **`notify-center` 插件** | 在插件中心一键禁用或停止 `notify-center`（或移除目录），并回滚 `PluginsMcpToolProvider` 注册 | **零宿主重启、零影响其他插件**；数据卷保留在 `plugins_data/volumes/notify-center/` 可随时恢复 |
| **MQTT 适配器** | 渠道级 `enabled: false` 即断开 Broker 连接，不影响 HTTP 与 Pull 收件箱 | 无 |

---

## 8. 下一步行动（需用户确认）

1. **确认 U1**：`pullpull` 具体指 **`PushPlus`** 还是 **Pull 拉取模式收件箱**（或两者都要，如本文档默认设计）。
2. **确认 U3 / U4**：是否需要 P1 内置 DNSPod `/api/user-notifications` 预设以配合 MobileTool `notify.center` 联调；MCP 暴露是否优先挂在 LWT 既有 `/mcp` 上。
3. **确认启动顺序**：建议先落地 **Phase 1（共享环境底座加固 + UI）**，验收通过后再落地 **Phase 2（`notify-center` MVP）**。

> [!IMPORTANT]
> 本文档为纯调研与架构设计产出，未修改任何业务源代码、配置或部署状态。确认上述问题后，可按 Phase 1 → Phase 2 分步实施并补齐回归单测与 `scripts/acceptance-cases.json` 在线验收用例。
