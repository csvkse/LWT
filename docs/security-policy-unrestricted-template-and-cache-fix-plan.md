# 安全策略组“全局放行仍受限”根因剖析与内置“不限制策略”架构方案

> **文档状态**：架构调研与可行性方案 (Feasibility Study & Architecture Plan)  
> **制定日期**：2026-12-01  
> **涉及模块**：
> - Tier 4 安全策略引擎：`SecurityPolicyEngine.cs`、`SecurityPolicyTemplateStore.cs`、`DbSetup.Security.cs`、`SecurityJsonContext.cs`、`SecurityPolicyContracts.cs`
> - API 与缓存联动：`ApiKeysController.cs`、`SecurityPoliciesController.cs`
> - MCP 与终端入口：`McpServerEngine.cs`、`TerminalMcpToolProvider.cs`、`RemoteHostMcpToolProvider.cs`、`CommandsController.cs`
> - 前端控制台：`wwwroot/app/views/ApiKeysView.js`

---

## 一、 问题定界与五维模型分析

### 1.1 核心问题清单
1. **为什么“安全策略组与防护盾”显示“全局放行”还是存在限制？**
2. **能否新增一个内置“不限制策略”？**

### 1.2 五维模型（操作 / 对象 / 范围 / 表达 / 上下文）

| 维度 | 现状与目标定义 |
| :--- | :--- |
| **操作 (Action)** | 策略模板播种（Builtin Seed）、API Key 绑定、策略求值（`EvaluateAsync` / `Simulate`）、缓存失效（`InvalidateCache`）、前端标签渲染与位掩码组装。 |
| **对象 (Object)** | `SecurityPolicyTemplate`（拟新增 `tpl_unrestricted`）、`SecurityPolicyRule`、`ISecurityPolicyEngine` 内存缓存、`ApiKeyEntity.PolicyTemplateIds`、遗留字段 `ApiKeyEntity.AllowedPaths`。 |
| **范围 (Scope)** | 覆盖 LWT 四大安全域：`RemoteCommand (1)`、`LocalTerminal (2)`、`RemoteFile (4)`、`LocalFile (8)`；联动 REST API 与 MCP 双协议入口。 |
| **表达 (Expression)** | 明确“隐式未选模板 (`[]`)”与“显式不限制模板 (`tpl_unrestricted`)”的等价放行语义，以及与限制性模板多选组合时的互斥/冲突判定规则。 |
| **上下文 (Context)** | Native AOT 零反射序列化（`SecurityJsonContext`）、高并发内存缓存一致性、前后端 JSON 命名契约对齐。 |

### 1.3 非目标定界 (Non-Goals)
1. **不绕过 Tier 1–3 正交权限**：内置“不限制策略”仅作用于 **Tier 4（载荷与护栏层）**，不会绕过 Tier 1（`AllowApi` / `AllowMcp`）、Tier 2（`AllowedTools` 工具矩阵）与 Tier 3（`AllowedHostIds` / `AllowedCommandIds`）。
2. **不穿透外部客户端/宿主沙箱**：经全仓 `git grep` 核实，LWT 内置 MCP 工具为 `terminal_execute_command` 与 `remote_execute_command`，**不存在名为 `execute_command` 的工具**，且 LWT 拦截固定返回 `Security Policy Denied:`、`Permission Denied:` 或 `Access Denied:`。外部会话中 `execute_command` 对 `sysctl`/`iptables`/`nft`/`systemctl` 返回 `Denied`，属于调用方 AI 客户端或外部 `ssh-client` MCP 宿主自身的安全策略拦截，超出 LWT 控制边界。
3. **不引入外部重型策略引擎**：不引入 OPA / Casbin 等外部解释器，维持 Native AOT 单二进制零依赖特性。

---

## 二、 真实入口核实：为什么显示“全局放行”仍存在限制？

通过核查 `SecurityPolicyEngine.cs`、`SecurityPolicyTemplateStore.cs`、`DbSetup.Security.cs`、`ApiKeysController.cs`、`SecurityPoliciesController.cs`、`McpServerEngine.cs`、`TerminalMcpToolProvider.cs` 与 `ApiKeysView.js`，确认存在 **5 个真实根因**：

### 根因 1：前端标签渲染与后端 JSON 大小写失配（“伪全局放行”视觉误导）
- **后端现状**：`SecurityJsonContext.cs` 未配置 `CamelCase` 命名策略，`DbSetup.Security.cs`（L13–15）播种的 3 个内置策略模板均以 **PascalCase** 存储（`CommandPatterns`、`PathPatterns`、`DisallowSubshells`、`DisallowCommandChaining`、`BlockHighRiskFlags`、`ReadOnlyOnly`）。
- **前端现状**：`ApiKeysView.js`（L626–638）的 `getTemplateTags(tpl)` 仅按 **camelCase** 读取（`r.commandPatterns`、`r.disallowSubshells` 等）：
  ```js
  if (r.commandPatterns) tags.push(`命令限制: ${r.commandPatterns}`);
  // ...
  return tags.length > 0 ? tags : ['全局放行'];
  ```
- **后果**：即使卡片是限制性极强的内置策略（如 `Docker 容器运维白名单`、`生产环境只读防护`），标签提取也全部落空，最终统一显示为 **`全局放行`**，造成严重认知误导。

### 根因 2：`ISecurityPolicyEngine.InvalidateCache` 全仓零调用（僵尸规则缓存）
- **现状**：`SecurityPolicyEngine.cs`（L12, L28–32）使用 `ConcurrentDictionary<string, IReadOnlyList<SecurityPolicyRule>> _cache` 永久缓存每个 `ApiKeyId` 的有效规则（无 TTL）。
- **缺陷**：全仓检索 `InvalidateCache` 发现，`ApiKeysController.cs`（L110, L126, L143）仅调用了 `ApiKeyService.InvalidateCache(entity.KeyHash)`，**从未调用 `ISecurityPolicyEngine.InvalidateCache(id)`**；`SecurityPoliciesController.cs` 虽注入了 `ISecurityPolicyEngine engine`，但在 `UpdateTemplate` / `DeleteTemplate` 中**也从未调用 `engine.InvalidateCache()`**。
- **后果**：一旦某 API Key 曾被评估过旧策略，后续在界面修改该 Key 的 `PolicyTemplateIds` 或编辑策略模板，内存缓存**不会刷新**，旧拦截规则持续生效直至重启服务。

### 根因 3：自定义策略弹窗默认全开护栏 + 领域位掩码错位
- **默认护栏陷阱**：`ApiKeysView.js`（L647–664）`openCustomPolicyModal()` 默认将 `disallowSubshells: true`、`disallowCommandChaining: true`、`blockHighRiskFlags: true` 全设为开启。若用户创建自定义模板（如 `all`）时仅留空命令白名单而未手动取消上述开关，引擎仍会拦截所有含 `;`、`&&`、`||`、`|`、`` ` ``、`$(...)` 或高危容器参数的命令。
- **位掩码错位**：`ApiKeysView.js`（L669–674）与后端 `SecurityTargetDomain`（`SecurityPolicyContracts.cs:7-20`）映射完全错位：

| 界面选项 | 前端 `ApiKeysView.js` 写入值 | 后端 `SecurityTargetDomain` 实际定义 | 错位结果 |
| :--- | :--- | :--- | :--- |
| 本地命令 (`domainLocalCommand`) | `1` | `RemoteCommand = 1 << 0 (1)` | 误配到远程命令域 |
| 远程命令 (`domainRemoteCommand`) | `2` | `LocalTerminal = 1 << 1 (2)` | 误配到本地终端域 |
| 本地文件 (`domainLocalFile`) | `4` | `RemoteFile = 1 << 2 (4)` | 误配到远程文件域 |
| 远程文件 (`domainRemoteFile`) | `8` | `LocalFile = 1 << 3 (8)` | 误配到本地文件域 |

### 根因 4：四层正交体系中的 Tier 1–3 与历史遗留 `AllowedPaths` 独立拦截
```mermaid
flowchart TD
    Req["REST API / MCP 调用"] --> T1{"Tier 1: 协议通道<br/>AllowApi / AllowMcp"}
    T1 -- 拒绝 --> D1["401/403 通道未开通"]
    T1 -- 通过 --> T2{"Tier 2: 模块与工具矩阵<br/>AllowedTools"}
    T2 -- 拒绝 --> D2["Permission Denied:<br/>tool not authorized"]
    T2 -- 通过 --> T3{"Tier 3: 资源作用域<br/>AllowedHostIds / AllowedCommandIds"}
    T3 -- 拒绝 --> D3["Permission Denied:<br/>host/command not authorized"]
    T3 -- 通过 --> Legacy{"遗留双轨残留<br/>ApiKey.AllowedPaths"}
    Legacy -- 越界 --> D4["Access Denied:<br/>PathScopeGuard"]
    Legacy -- 通过 --> T4{"Tier 4: SecurityPolicyEngine<br/>(含僵尸缓存风险)"}
    T4 -- 拒绝 --> D5["Security Policy Denied"]
    T4 -- 通过 --> Exec["✅ 执行命令/文件操作"]
```
- 即使 Tier 4 放行，若 Tier 2 未勾选 `remote_execute_command` / `terminal_execute_command`、Tier 3 未包含目标主机，或 `ApiKey.AllowedPaths` 仍有旧值（`TerminalMcpToolProvider.cs:120-131` 仍在校验），请求依然会被拦截。

### 根因 5：外部调用方/客户端自身沙箱拦截（针对 `execute_command` 报错）
- LWT 的命令工具为 `terminal_execute_command` 和 `remote_execute_command`，不提供 `execute_command`。外部会话中 `execute_command` 拦截 `sysctl`/`iptables`/`nft`/`systemctl` 返回 `Denied`，属于客户端自身安全策略，需在客户端侧放行。

---

## 三、 可行性、边界分析与架构设计 (ADR)

### 3.1 能否新增内置“不限制策略”？
**完全可行。** 当前系统在“未勾选任何策略模板 (`PolicyTemplateIds = null/[]`)”时虽隐式放行，但缺乏**显式、自文档化、防误解**的基线模板。新增内置模板 `tpl_unrestricted`（`🌐 全局不限制放行 (内置)`，`RulesJson = "[]"`）可让管理员显式表达“该 Key 不受 Tier 4 规则限制”的意图。

### 3.2 逻辑边界与判定表 (Decision Table)

| 场景 | `PolicyTemplateIds` 挂载组合 | 传统简单合并结果 | 本方案契约判定结果 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| S1 | `[]` (未选) | `Allow` | `Allow` | 保持向后兼容，O(1) 短路 |
| S2 | `["tpl_unrestricted"]` | `Allow` | `Allow` | 显式全局不限制，O(1) 短路 |
| S3 | `["tpl_unrestricted", "tpl_readonly_safe"]` | `Allow ∪ Readonly = Readonly`（隐蔽覆盖，易误解） | **前端互斥阻断 + 后端安全优先** | 前端勾选 `tpl_unrestricted` 时自动取消其他模板；若 API 直传混合数组，后端可返回 `400 BadRequest` 或按安全优先（忽略 `tpl_unrestricted` 仅生效限制规则） |
| S4 | 模板更新 / Key 变更后并发请求 | 命中旧 `_cache` | **写后立即 `InvalidateCache`** | 保证新策略毫秒级生效 |
| S5 | `RulesJson` 为 `null` 或 `""` | 解析跳过 | `Allow` | 空值防御 |

### 3.3 设计模式选型与“删除实验” (Deletion Test)
1. **边界适配器 / 规范化读取（Boundary Normalizer）**：
   - 针对前后端 JSON 大小写分歧，前端 `getTemplateTags` 统一兼容 `r.commandPatterns ?? r.CommandPatterns` 等双写法；前端 `saveCustomPolicy` 使用与后端 `SecurityTargetDomain` 对齐的常量映射表。
2. **显式策略短路（Explicit Short-Circuit）**：
   - `SecurityPolicyEngine.EvaluateCore` 已在 `rules.Count == 0` 时零分配直接返回 `PolicyDecision.Allow()`。
3. **删除实验（防过度设计）**：
   - **否决方案**：引入 `IPolicyCombinationStrategy` 接口体系或复杂规则优先级树。
   - **原因**：`tpl_unrestricted` 本质是空规则集合的显式具名模板，仅需在 UI 层做互斥交互 + API/Store 层做校验与缓存联动，删除多余抽象后核心路径保持 < 15 行改动，零额外运行时开销。

### 3.4 业界方案对比与 ADR 取舍

| 方案 | 优点 | 缺点 | 取舍 (ADR) |
| :--- | :--- | :--- | :--- |
| **A. 引入 Casbin / OPA** | 表达力极强，支持复杂 ABAC | 引入外部依赖或反射，破坏 Native AOT 与微秒级延迟 | ❌ 拒绝 |
| **B. 隐式空选放行（现状）** | 无需新增模板 | 视觉上与限制模板混淆，用户误以为需要自建 `all` 策略 | ❌ 改进 |
| **C. 新增 `tpl_unrestricted` + 缓存/UI 修复** | 复用现有 `SecurityPolicyEngine`、零分配 AOT、语义清晰 | 需同步修复 UI 大小写、位掩码与缓存失效 3 处缺陷 | ✅ **采纳** |

---

## 四、 契约定义 (Contracts & Schema)

### 4.1 内置模板契约
- **Template ID**：`tpl_unrestricted`
- **Name**：`🌐 全局不限制放行 (内置)`
- **Description**：`显式放行所有本地与远程命令及文件操作（不启用 Tier 4 命令白名单、子 Shell、串联与只读拦截；仍受 Tier 1-3 权限矩阵约束）`
- **IsBuiltin**：`true` (`1`)
- **RulesJson**：`"[]"`

### 4.2 缓存失效契约 (`InvalidateCache` 联动)
1. `ApiKeysController.Update` / `Delete` / `Toggle`：在持久化后调用 `policyEngine.InvalidateCache(id)`。
2. `SecurityPoliciesController.UpdateTemplate` / `DeleteTemplate`：在持久化后调用 `policyEngine.InvalidateCache(null)`（全量刷新受影响 Key 的策略缓存）。

### 4.3 前端 `SecurityTargetDomain` 映射契约
```js
const SECURITY_DOMAIN = {
  RemoteCommand: 1 << 0, // 1
  LocalTerminal: 1 << 1, // 2
  RemoteFile:    1 << 2, // 4
  LocalFile:     1 << 3, // 8
};
```

---

## 五、 分期实施方案与回退点 (Phased Rollout & Rollback)

| 阶段 | 改动内容 | 涉及文件 | 回退点 |
| :--- | :--- | :--- | :--- |
| **Phase 1：缓存与后端基线** | 1. `DbSetup.Security.cs` 播种 `tpl_unrestricted`<br>2. `ApiKeysController` 与 `SecurityPoliciesController` 补齐 `policyEngine.InvalidateCache(...)`<br>3. 禁止 `tpl_unrestricted` 与其他模板混合绑定（或前端互斥） | `DbSetup.Security.cs`<br>`ApiKeysController.cs`<br>`SecurityPoliciesController.cs` | 移除 `tpl_unrestricted` 播种行；对已绑定 Key 将 `PolicyTemplateIds` 置为 `null`（等价放行） |
| **Phase 2：前端修复与互斥交互** | 1. `ApiKeysView.js` 修复 `getTemplateTags` 双命名兼容（PascalCase + camelCase）<br>2. 修复 `saveCustomPolicy` 位掩码映射与默认护栏提示<br>3. 勾选 `tpl_unrestricted` 时自动互斥清空其他限制模板 | `wwwroot/app/views/ApiKeysView.js` | 使用 `-FrontendOnly` 热更回滚 `ApiKeysView.js` 即可（0 停机） |
| **Phase 3：双轨遗留清理（可选）** | 评估并清理 `TerminalMcpToolProvider` 等处残留的 `AllowedPaths` 直调，彻底收敛至 Tier 4 | `TerminalMcpToolProvider.cs` 等 | 保留现有 `PathScopeGuard` 分支 |

---

## 六、 可测验收矩阵 (Acceptance Matrix)

| 用例编号 | 测试场景 | 预期结果 | 验证方式 |
| :--- | :--- | :--- | :--- |
| **AC-01** | 查看内置策略卡片标签 | `Docker 白名单`、`工作区限制`、`只读防护` 正确显示具体限制标签，不再错误显示 `全局放行`；仅 `tpl_unrestricted` 显示 `全局不限制` | Chrome DevTools MCP 访问 `#/keys` |
| **AC-02** | 勾选 `tpl_unrestricted` 互斥 | 勾选 `tpl_unrestricted` 时自动取消其他限制性模板；反之勾选其他模板时自动取消 `tpl_unrestricted` | 前端交互测试 |
| **AC-03** | 策略热变更缓存一致性 | 先绑定 `tpl_readonly_safe` 执行写操作被拒；随后改为 `tpl_unrestricted` 并立即执行写操作或 `sysctl status` 等命令 | 集成测试 (`McpFunctionalTests`) |
| **AC-04** | 自定义策略位掩码校验 | 新建仅勾选“本地命令”的自定义策略，后端 `RulesJson` 中 `domain` 为 `2` (`LocalTerminal`) 而非 `1` | 策略模拟沙箱 + 接口抓包 |
| **AC-05** | Tier 1–3 正交隔离 | 绑定 `tpl_unrestricted` 但未勾选 `remote_execute_command` 时，调用远程命令仍返回 `Permission Denied` | 集成测试 |
