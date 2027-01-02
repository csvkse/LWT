# 23. Obsidian 多插件一键绑定与外部 API/MCP 细粒度权限实战经验书与门禁

> **分册编号**：23
> **制定时间**：2027-01-02
> **适用范围**：`plugins/obsidian-vault`、`plugins/_shared/lwtkit`（`PluginInvokeClient` + `obsidianbind`）、`plugins/resource-hub`、`plugins/signal-watch`、`plugins/story-studio`
> **关联方案**：`docs/2027-01-02-obsidian-plugin-binding-and-api-mcp-plan.md`
> **验收脚本**：`scripts/accept-obsidian-binding-and-api-e2e.mjs`、`scripts/verify-ui-and-agent-contracts.mjs`（`[18]` 门禁组）

---

## 一、分析与处理流程

本次交付同时横跨「多插件可插拔绑定」与「外部 API/MCP 细粒度权限」两条主线，任何一条回退都会在真机运行期暴露为**静默 404 / 越权读取 / 工具目录泄漏**。因此固定采用如下五步闭环流程：

1. **先读真实源码确认真实约束，不按直觉设计**
   - `obsidian-vault/internal/security/path.go`：`IsRestrictedVaultRoot` 禁止 `/app/data/plugins_data/` 作为 Vault 根；`ResolveInsideVault` 做 `EvalSymlinks` 逃逸拦截；`WalkDir` 不穿越目录软链 → **裸 Symlink 方案直接判死，托管子目录增量同步才是默认策略**。
   - `story-studio/internal/store/memory.go`：`memory/` 显式拒绝软链与未登记 `.md` → 反向回写必须走源插件自身 API，不能「写文件蒙混」。
   - 宿主 `PluginBearerAuthStrategy` 对 `auth: "plugin_bearer"` **不注入 `X-LWT-Internal-Secret` 且原样透传 `Authorization`** → 插件独立外部 Token 通道零宿主侵入即可成立。
2. **把公共契约先下沉到 `plugins/_shared/lwtkit`，再写业务插件**
   - `PluginInvokeClient`（严格对齐宿主 `PluginInvokeRequest.payload` 字符串语义，统一退避/限流/错误归一）；
   - `obsidianbind`（`ObsidianPathAdapter` / `SyncStrategy` / `ConflictStrategy` / 状态枚举与 DTO）。
   - 三个源插件与 `obsidian-vault` 只依赖契约包，彼此不互相 import。
3. **安全与并发防护先于功能落地**
   - 外部入口：`internal/auth`（Fail-Closed + Deny-Overrides + 4 套预设 + 审计脱敏 + 限流）；
   - 写路径：`VaultService` Per-Note `KeyedMutex` + 强制 `If-Match` 乐观锁 + 单文件增量索引；
   - 回环防护：`.lwt-binding.json` 三方基线 + 写后抑制窗口（Suppression Window）。
4. **真机热更 + 浏览器自动化验收，不以「编译通过」结案**
   - 统一 `scripts/deploy-remote.ps1 -HotUpdatePlugin <id>` 热更（5~8 秒、零容器停机）；
   - 用 Playwright 真实浏览器打开三个源插件页面，捕获 `404` / 控制台报错 / 挂件未挂载；
   - 用 `scripts/accept-obsidian-binding-and-api-e2e.mjs` 跑外部 Token 越权/隔离/审计端到端断言。
5. **把本次根因抽象成仓级门禁，再进入下一轮迭代**
   - 本次真机一秒捕获的根因（`//go:embed` 漏列 `obsidian-bind-widget.js`）**不能靠人工记忆**守住，必须落为 `verify-ui-and-agent-contracts.mjs` 的 `[18]` 组可机检条款。

---

## 二、核心架构与契约设计

### 2.1 共享契约层（零宿主侵入的地基）

| 模块 | 路径 | 契约要点 |
| :--- | :--- | :--- |
| `PluginInvokeClient` | `plugins/_shared/lwtkit`（invoke client） | 唯一允许的插件间互调出口；`payload` 必须是 **字符串**（宿主 `PluginInvokeRequest.payload` 为字符串，误用 `"body"` 字段会被静默丢弃）；内置退避重试与限流 |
| `obsidianbind` | `plugins/_shared/lwtkit/obsidianbind` | `ObsidianPathAdapter` / `SyncStrategy` / `ConflictStrategy` / `ExportSlot` / `BindingRecord` / 状态枚举 |

**关键经验**：跨插件 DTO 字段偏差（历史上 `signal-watch/internal/notify/client.go` 传 `"body"`）属于「编译期完全合法、运行期静默失效」的隐性缺陷，唯一根治手段是**下沉共享客户端**而非逐点修正。

### 2.2 obsidian-vault 侧四层（auth / binding / mcp / server）

1. **`internal/auth`（外部权限内核）**
   - **Fail-Closed**：无 `Authorization` 头、Token 失效、能力未命中一律拒绝（仅 Header 传参，`?token=` 查询参数直接 401）；
   - **Deny-Overrides**：显式黑名单/禁用项优先级高于白名单；
   - **4 套内置预设**：`readonly_assistant` / `editor_agent` / `vault_maintainer` / `admin`；
   - **双维权限**：`Vault × 子目录前缀（白/黑名单）` × `Capability Matrix`（`CapVaultRead` / `CapNoteRead` / `CapNoteWrite` / `CapNoteDelete` / `CapNoteSearch` / `CapGraphRead` / `CapMcpInvoke` …）；
   - **凭据治理**：`lwt_obs_*` 前缀 + SHA-256 哈希落库（`KeyHash` 永不出库，`ApiKeyRecord.Redacted()` 出参脱敏）+ 限流 + 结构化审计。
2. **`internal/binding`（绑定状态机）**
   - `BindingFSM`（`CanTransition` / `RecordFailure` 退避 + `RecoverCrash` 崩溃自愈）；
   - `Registry` 原子持久化 `{stateDir}/bindings.json`，`NewRegistry` 启动即自愈；
   - `SuppressionWindow` 写后抑制窗口，与 `VaultService` 的 `fsnotify` 索引事件配合切断双向同步回环。
3. **`internal/server/ext_api.go`（外部 REST CRUD）**
   - 统一前缀 `/api/ext/v1/*`（`vaults` / `tree` / `notes` / `search` / `tags`），与宿主内部会话接口物理隔离；
   - 写操作**强制 `If-Match`**：缺失 → `428 Precondition Required`，版本不符 → `412 Precondition Failed`，配合 `KeyedMutex` 杜绝 Lost Update。
4. **`internal/mcp/handler.go`（MCP 动态裁剪）**
   - `tools/list` 依据当前 Token 的 Capability + `allowedTools` 白名单**实时裁剪**（`CanInvokeTool(rec, m.Def.Name, m.Capability)`），未授权工具**根本不出现在目录里**，而非「出现后再拒绝」；
   - `tools/call` 二次校验 `CapMcpInvoke` 与记录级授权，审计记为 `mcp.tools/list` / `mcp.tools/call`。

### 2.3 三个源插件（零侵入接入范式）

`signal-watch` / `resource-hub` / `story-studio` 均只做三件事，不触碰宿主 C# 与 `plugin.json` Schema：

1. `internal/obsidian/adapter.go`：实现 `obsidianbind.ObsidianPathAdapter`（列举可导出插槽 + 拉取增量 + 应用回写）；
2. `/api/v1/obsidian-binding/{spec|manifest|status|bind|sync|resolve|unbind}` 路由；
3. `ui/obsidian-bind-widget.js`（零依赖共享挂件）+ `ui/index.html` 一行 `<script defer src="./obsidian-bind-widget.js">`。

**新增插件接入成本 = 1 个适配器 + 1 组路由 + 1 行 script 标签**，宿主零改动。

---

## 三、本次真实踩坑与根治解法

### 3.1 【P0 真机 404】`//go:embed` 漏列新增静态资源

- **现象**：三个插件真机热更后，`signal-watch` 页面挂件不渲染；Playwright 打开页面即在网络面板捕获 `GET /plugins/signal-watch/ui/obsidian-bind-widget.js 404`。
- **根因**：`plugins/signal-watch/ui/embed.go` 采用**显式文件名白名单**：

  ```go
  //go:embed index.html styles.css app.js obsidian-bind-widget.js   // 修复前缺失最后一个文件名
  var FS embed.FS
  ```

  新增 JS 文件已落盘（源码树里存在、本地 `ls` 可见、`go build` 也完全通过），但**未进入编译期嵌入集合**，运行时 `embed.FS` 中没有该条目 → 404。其余插件使用 `//go:embed all:ui` 或 `ui/*` 通配，天然免疫。
- **为什么编译期不报错**：`index.html` 里的 `<script src>` 是运行期字符串，Go 编译器不做 HTML→FS 交叉校验；**只有真机浏览器请求才会暴露**。
- **根治**：
  1. 立即补齐嵌入列表（与 `index.html` 引用保持一一对应）；
  2. **首选通配写法**（`//go:embed all:ui`）或至少与 `index.html` 引用清单同步；
  3. 落为仓级门禁 `OBS-BIND-GATE-01`：**遍历所有 `plugins/*/ui/embed.go` 与根 `plugins/*/embed.go`，解析 `//go:embed` token 集合，校验覆盖其 `index.html` 中所有本地 `./*.js` 引用**（支持 `all:` 前缀、目录通配 `*` 与显式文件名三种语义）。
- **经验**：任何「新增静态资源 + 显式 embed 白名单」组合，都必须同时改两处；**能通配就不要白名单**，白名单必须配门禁。

### 3.2 【安全】外部 Token 越权与跨 Vault 隔离

- **现象/风险**：外部第三方客户端与 AI Agent 只要拿到一个 Token 就能遍历全部 Vault、读 `.obsidian/` 私有配置、或对只读 Token 发起写/删。
- **根因**：把「认证（Token 是否有效）」等同于「授权（能做什么）」；或把 Vault Scope 校验写在 handler 业务分支里，遗漏某个路由分支即越权。
- **根治（Deny-Overrides + 纵深校验）**：
  1. 认证后立即生成**权限快照**，授权判定集中在 `internal/auth/authorizer.go`，handler 只调用判定、不自己拼权限；
  2. **Vault 列表接口也裁剪**：`GET /api/ext/v1/vaults` 只返回当前 Token 有权的 Vault，且**隐藏 `rootPath`** 等宿主敏感字段（信息泄露同样算越权）；
  3. 路径前缀白/黑名单 + `.obsidian/` 只读保护 **在授权层与 `security/path.go` 各校验一次**（双重防御，任一层漏判不致命）；
  4. 禁用/吊销即断连（下一次请求立刻 401），Token 明文只在创建响应中出现一次，存储只有 `KeyHash`；
  5. 审计与错误响应**脱敏**：不返回 Token 片段、不返回宿主绝对路径。
- **门禁/验收**：`ext_api_test.go` 覆盖「只读 Token 写/删/PATCH 全部 403」「跨 Vault 与 `.obsidian/` 一律 403」「`?token=` 查询参数 401」「吊销后 401」。

### 3.3 【契约】MCP `tools/list` 动态裁剪而非事后拒绝

- **风险**：把所有能力工具无条件暴露给所有 Token，靠 `tools/call` 阶段再拒绝 → 一是目录泄漏能力边界，二是外部 Agent 会反复调用无效工具造成噪声与审计污染。
- **解法**：`tools/list` 在生成响应时逐工具调用 `authorizer.CanInvokeTool(rec, name, capability)` 过滤，`allowedTools` 白名单在前、Capability 在后二次收敛；无 `CapMcpInvoke` 的 Token 连目录都拿不到。
- **经验**：**能力目录即权限视图**。裁剪发生在「枚举阶段」，拒绝发生在「调用阶段」，两者都要有，缺一不可（裁剪防泄漏、拒绝防绕过）。
- **门禁**：`mcp/handler.go` 必须同时出现 `tools/list` + `CanInvokeTool` + `CapMcpInvoke`，且 `mcp_auth_test.go` 必须存在 `allowedTools` 白名单收窄断言（`OBS-BIND-GATE-05`）。

### 3.4 【并发/一致性】全量重建索引与双向回环

- **根因**：原 `VaultService` 每次写入同步全量 `buildIndex`，6,900+ 笔记库在批量同步下秒级卡顿；同时 `fsnotify` 事件若反向触发源插件回写会形成死循环。
- **根治**：单篇 CRUD 走 `upsertSingleNoteIndex` / `removeSingleNoteIndex` 增量更新（全量重建只留初始化与手动 `/reindex`）；写路径加 Per-Note `KeyedMutex` + `If-Match`；绑定侧用 `.lwt-binding.json` 三方基线 + 写后抑制窗口。

### 3.5 【架构】多插件零侵入的边界纪律

- **必须**：一切跨插件通信走 `lwtkit.PluginInvokeClient`；一切路径/同步/冲突语义走 `obsidianbind` 契约；一切 UI 挂件是共享的零依赖 ESM 单文件。
- **禁止**：源插件直接读写 Vault 目录、直接 import 其他插件包、硬编码目标插件端口、把业务判断塞进宿主 C# 或 `plugin.json` Schema。
- **验证方式**：新增插件的验收标准是「能否在不改宿主、不改 `obsidian-vault` 代码的前提下完成绑定」，能做到才证明抽象成立。

### 3.6 真机验收不可省的三个观测点

1. **浏览器网络面板的 404**（本次 `go:embed` 漏嵌正是由此一秒捕获，静态分析/单测/编译全部无感）；
2. **截图可辨识的挂件已挂载状态**（DOM 存在 ≠ 视觉可用）；
3. **端到端越权矩阵**（正向用例通过不代表反向用例被拒）。

---

## 四、自动化门禁与验收清单

### 4.1 仓级门禁（`scripts/verify-ui-and-agent-contracts.mjs` `[18]` 组）

| 门禁 ID | 校验内容 | 根治的根因 |
| :--- | :--- | :--- |
| `OBS-BIND-GATE-01` | 所有 `plugins/*/ui/embed.go` 与根 `plugins/*/embed.go` 的 `//go:embed` 列表必须覆盖其 `index.html` 引用的全部本地 `./*.js` | §3.1 `go:embed` 漏列导致真机 404 |
| `OBS-BIND-GATE-02` | `obsidian-vault/internal/auth` 完整（audit/authorizer/models/ratelimit/store + 测试）、4 套预设、`Redacted()` 脱敏、Capability 常量齐备 | §3.2 Fail-Closed + Deny-Overrides + 审计脱敏 |
| `OBS-BIND-GATE-03` | `obsidian-vault/internal/binding` 完整（FSM / Registry / Strategy / 测试）、`bindings.json` 持久化、`RecoverCrash` 自愈、`SuppressionWindow` 回环抑制 | §3.4 回环与崩溃恢复 |
| `OBS-BIND-GATE-04` | 外部 `/api/ext/v1/*` 路由存在且强制 `If-Match`（428/412），并有端到端测试 | §3.2 越权隔离与 Lost Update |
| `OBS-BIND-GATE-05` | MCP `tools/list` 动态裁剪（`CanInvokeTool` + `CapMcpInvoke`）与 `allowedTools` 收窄测试 | §3.3 目录级能力泄漏 |
| `OBS-BIND-GATE-06` | `signal-watch` / `resource-hub` / `story-studio` 均接入 `ui/obsidian-bind-widget.js`、`index.html` 引用、`internal/obsidian` 适配器与 `/api/v1/obsidian-binding/*` 路由 | §2.3 零侵入接入一致性 |
| `OBS-BIND-GATE-07` | `lwtkit` 共享 `PluginInvokeClient`（`payload` 字符串语义）与 `obsidianbind` 契约包齐备 | §2.1 跨插件 DTO 字段偏差 |
| `OBS-BIND-GATE-08` | 本册经验书存在（四段式完整）并已在 `docs/plugin-development-guide/README.md` 登记 | 经验沉淀不丢失 |

### 4.2 交付前人工核对清单

- [ ] 新增静态资源已进入 embed（通配优先），并跑过 `node scripts/verify-ui-and-agent-contracts.mjs`；
- [ ] Playwright 真机页面无 404 / 无控制台错误 / 挂件可见；
- [ ] 外部 Token 反向用例（只读写、跨 Vault、`.obsidian/`、吊销后）全部被拒；
- [ ] `tools/list` 对受限 Token 返回的是裁剪后的目录；
- [ ] 热更使用 `-HotUpdatePlugin`，未触发全量容器重启；
- [ ] 文档中无真实凭据/公网 IP（RFC 5737 占位符 + `sk-*test-secret*` 占位）。
