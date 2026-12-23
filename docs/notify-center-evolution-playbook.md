# 通知中心演进全链路可复用指导经验书（Notify Center Evolution Playbook）

> **适用范围**：LinuxWebTool（LWT）常驻插件 `plugins/notify-center` 及同类「Go 自带 UI 插件 + 宿主 MCP/工作流透传」演进任务。
> **沉淀来源**：通知中心「消息类型/等级/两级标签统计过滤」与「手动发送通知（可视化表单 + 高级原始推送）」从需求到真机验收的完整闭环。
> **关联文档**：[可行性调研与架构方案](./notify-center-type-tags-and-manual-push-feasibility-and-architecture-plan.md) · [插件开发指南](./plugin-development-guide/README.md) · [插件共享环境变量与 notify-center 设计](./plugin-shared-env-and-notify-center-feasibility-and-architecture-plan.md) · [真机验收 SOP](./testing/live-acceptance-sop.md)
> **安全约定**：本文所有地址、密钥、密码均为占位符；任何真实凭据只允许存在于 `env/` 或目标容器内存中，禁止写入文档、日志、命令行历史与浏览器持久化存储。

---

## 1. 分析与处理流程

> 目标不是“写完一个功能”，而是建立一条**可核实、可切片、可热更、可验收、可防回归**的闭环。每一阶段都要求有可验证产物，避免“先改代码再补理由”。

### 1.1 阶段一：需求拆解（Demand Decomposition）

1. **把用户语言翻译为正交能力维度，而不是直接落到字段名**
   - 将“消息类型/标签统计过滤”拆为三个互不混用的维度：`severity`（紧急程度强枚举）、`type`（单值低基数业务类别）、`tags`（多值两级业务归属）。
   - 将“手动发送通知”拆为三种模式：可视化表单、原始 JSON（Raw Payload）、只读预检（Dry-run）。
   - 明确每个维度的「输入 → 归一化 → 存储 → 查询 → 展示 → 路由」链路，而不是只定义 API 字段。
2. **先写验收清单，再写实现清单**
   - 每条需求对应至少一个可执行断言：API 契约、过滤结果、统计一致性、dry-run 无副作用、去重行为、旧数据兼容、UI 无 `pageerror`。
   - 需求中模糊点显式列为 `Unknown`（如 type 是否单值、是否要纯 dry-run、多设备口径），不要用实现悄悄替用户做决定。
3. **标注非目标（Non-Goals）**
   - 本阶段不引入 SQLite、不引入第三方推送/编辑器库、不新建调试旁路、不做历史趋势统计。
   - 非目标写入 ADR，避免后续讨论反复摇摆。

### 1.2 阶段二：只读核实（Read-Only Fact Finding）

1. **只读探查，先不改任何源码**
   - 用 `rg` / `git status` / `git diff` / 精准读文件，记录事实编号（F1、F2…）与 `file:line` 证据。
   - 区分三类结论：**已核实事实**、**合理推断**、**待验证项**。推断必须标明依据，未知必须给出验证方式。
2. **必须核实的六个面**
   - 数据模型与 JSON 标签（`omitempty`、历史数据兼容）；
   - 存储与并发模型（单文件 JSON、RWMutex、写盘路径、上限）；
   - 发送链路（入口、去重、路由、限流、队列、E2EE、SSRF）；
   - 查询链路（过滤参数、分页游标、ETag、统计口径）；
   - 控制台 UI（表单字段、历史存储、渲染转义）；
   - 宿主契约（MCP Schema/handler、工作流、插件互调、平台代理鉴权）。
3. **重点找“已存在但没被暴露的能力”**
   - 通知中心已有 `Tags`、`Severity`、`deliveries`、`saveToInbox`、`dryRun` 所需的路由函数、`subpath_proxy` 鉴权；优先复用，避免重复造轮子。
4. **输出物**：事实表 + 推断表 + 未知项表。没有事实表的方案不允许进入实现。

### 1.3 阶段三：交叉影响分析（Cross-Impact Analysis）

对每个新增字段/参数做“横向影响面扫描”，至少覆盖以下矩阵：

| 影响面 | 典型冲突 | 处理原则 |
| :--- | :--- | :--- |
| 路由 vs 分类 | `tags` 既参与渠道路由又用于收件箱分类 | 新增 `routeByTags *bool`（默认 `true` 兼容旧 API；调试台默认 `false` 仅分类）；显式 `channels` 永远优先 |
| 新字段 vs 历史数据 | 旧通知没有 `type` | 读时 `EffectiveType()` 推断，不写回、不强制迁移；JSON `omitempty` |
| 去重 vs 手动调试 | 同 `dedupeKey` 被 5 分钟窗口拦截，用户误以为测试失败 | UI 默认不自动填 `dedupeKey`，显式展示 `deduplicated`，用新 key 而非旁路绕过 |
| 统计/预检 vs 写盘 | 只读接口误触发 `saveStateLocked`、入库、广播、入队 | 统计只用 `RLock`；预检调用 `PreviewTargets`，静态门禁禁止副作用函数 |
| 标签 vs 存储/性能 | 超长/超量标签撑大 JSON 快照与遍历成本 | 入口统一归一化：数量、长度、字符集、非法格式丢弃并返回 `warnings` |
| E2EE vs Raw 调试 | 明文临时 `key` 泄漏到历史/日志/响应 | 历史脱敏删除 `e2ee.key` 与敏感键；密码框输入；响应/日志沿用 masker |
| 实时推送 vs 调试 | `originDeviceId`/`excludeSelf` 造成自发自收或误显 | 固定本页 deviceId，Raw 模式显式提示；不改变服务端信任模型 |
| 宿主契约 vs 插件 | 插件已支持新字段，MCP Schema/handler 未透传 | 插件向后兼容旧请求；宿主纯字符串透传并纳入跨层门禁 |
| 回滚 vs 新字段 | 旧二进制读取新 JSON 会忽略 `type`，写回可能丢字段 | 文档写明降级容忍；消息正文/标签/投递不受影响 |

**交叉分析输出物**：`X1..Xn` 影响表，每项给出「现状证据 → 风险 → 隔离/规避方案」。任何会在生产渠道产生实际投递的新默认行为，都必须有 dry-run 预览或安全默认值。

### 1.4 阶段四：DAG 切片开发（Dependency-Ordered Slices）

按“从纯函数到副作用、从插件内到宿主侧”的依赖顺序切片，每片可独立验证、可回退：

```text
S1 模型与纯函数（types.go：Type / RouteByTags / InboxFilter / ParseTag / NormalizeTags / MatchTagRule / EffectiveType）
  ├──> S2 存储与查询（store.go：compiledInboxFilter、ListInboxByFilter、InboxStats 只读）
  │      └──> S3 调度与路由（dispatcher.go：入口归一化、routeByTags、PreviewTargets）
  │                 └──> S4 REST 契约（server.go：/inbox/stats、parseInboxFilter、?dryRun=true、入站归一化）
  │                            ├──> S5 插件控制台 UI（ui/index.html：统计条、两级标签、Raw 表单、dry-run、脱敏历史）
  │                            └──> S6 宿主透传（MCP Schemas + Notify.cs + 工作流可选参数）
  └──> S7 测试与门禁（Go 单测 + NC-GATE-01..04 + verify-fast）
```

**切片纪律**：

1. **S1 先写纯函数单测**：归一化、解析、匹配规则、有效类型推断不依赖网络与磁盘，先锁定语义。
2. **S2 重构位置参数为结构体时保留兼容委托**：`ListInboxFiltered(args ...any)` 兼容旧签名，内部统一走 `ListInboxByFilter`，避免调用方一次性大改。
3. **S3 统一入口归一化**：`NotifyWithOrigin` 与入站 `handleIncomingMessage` 复用同一归一化函数，禁止在多个 handler 各自处理。
4. **S4 契约先于 UI**：接口与错误格式稳定后，UI 只做薄适配。
5. **S5 与 S6 可并行**：前提是字段名、默认值、`omitempty` 语义在 S1/S4 已冻结。
6. **每片完成后立即跑对应测试/门禁**，不要等全部写完再集中排错。

### 1.5 阶段五：零停机热更（`scripts/hot-update-plugin.mjs`）

插件逻辑与内嵌 UI 属于「插件微服务」变更，**严禁重建/重启整个 LWT 容器**，必须走插件热更：

```bash
# 1) 先读后写：核对源目录、是否构建、本地 SHA256、旧 PID、目标端口
node scripts/hot-update-plugin.mjs --plugin notify-center --local --dry-run --port 5270

# 2) 本地构建静态 Linux ELF（CGO_ENABLED=0）并热更到本机运行目录
node scripts/hot-update-plugin.mjs --plugin notify-center --local --build --port 5270

# 3) 远端节点热更（先 dry-run 再实更；目标凭据由 env 文件在内存中读取）
node scripts/hot-update-plugin.mjs --plugin notify-center --target pfd70 --dry-run
node scripts/hot-update-plugin.mjs --plugin notify-center --target pfd70 --build
```

脚本的四重保障（与 `deploy-remote.ps1 -HotUpdatePlugin` 对齐）：

1. **静态预编译**：`go build -trimpath -ldflags="-s -w"`，显式 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64`；
2. **原子 inode 替换**：先写 `<plugin>.hot` → `chmod +x` → `mv -f`，规避运行中二进制 `Text file busy (ETXTBSY)`；
3. **平台 REST 平滑重拉**：调用 `/api/Plugins/<id>/Restart`（未运行则 `Start`），**零容器停机**；
4. **切换验证**：轮询 `.runtime/process.pid` 确认 PID 变化 → 校验运行时二进制 SHA256 → 容器内/本地健康探活必须 `200`。

附加规范：

- 同步 `plugin.json` 与 `ui/`（以及可选 `lib/`）；`ui/` 以 tar 流式写入并原子覆盖；
- 凭据只在脚本进程内存中使用，预检登录失败要早于上传失败；**不打印 token、密码、私钥**；
- 若 Agent 正运行在目标容器内部，禁止执行任何会停止自身容器的操作；热更脚本只重拉子插件，不触碰容器生命周期；
- 热更前先用 `--dry-run` 输出核对 `apiBase/container/servicePort/localSha256`，避免打错节点。

### 1.6 阶段六：零明文凭据真机 API + Playwright 验收

**原则：验收脚本可以用凭据，但输出、日志、截图、报告与命令历史中不得出现明文凭据。**

1. **真机 API 验收（零明文凭据流转）**
   - 凭据来源：仅从目标环境 `env/.env.*` 或目标容器 `/app/data/admin.json` 在进程内读取；不要把密码拼进 shell 命令行字符串后打印。
   - 登录换取短期 token 后只保存在内存变量或受保护的临时文件（权限 `0600`，验收结束删除）。
   - 报告只记录状态码、业务字段、脱敏后的错误摘要；对 `e2ee.key`、`password`、`token`、`secret`、`inlineSecrets` 做统一打码。
   - 必测矩阵：
     - 契约：`POST /api/v1/notify` 传 `type/tags/routeByTags` 成功入库；
     - 统计：`GET /api/v1/inbox/stats` 计数与列表筛选结果一致；
     - 只读：`dryRun=true` 与 `stats` 后状态文件 mtime / `inboxVersion` 不变，无新增通知、无广播；
     - 路由：显式 `channels` 优先；`routeByTags=false` 不按标签筛渠道；`true`/缺省保持旧行为；
     - 去重：同 `dedupeKey` 二次发送返回 `deduplicated=true` 且不重复扇出；
     - 兼容：旧格式请求（无 `type`/`routeByTags`）仍正常；
     - 安全：响应/历史/状态文件中不出现明文临时密钥；
     - 负例：`a/b/c`、`/label`、`group/`、超长/超量标签被丢弃并产生 `warnings`，不 500。
   - 写操作仅使用 `qa-smoke-*` 命名并在清理阶段删除，避免污染真实收件箱。

2. **Playwright / 浏览器验收**
   - 登录后打开控制台入口（本地/Dev/ProdForDev 按目标选择，密码同样从环境读取，不写入 trace/console 日志）。
   - 验证项：
     - 收件箱：类型/等级/两级标签 Pills/关键词组合筛选，筛选变更重置游标；统计条与列表/API 一致；
     - 发送台：可视化表单字段与“等效 JSON”一致；Raw JSON 编辑、JSON 解析错误提示、Schema 约束提示；
     - 预检：点击 Dry-run 显示预计目标与跳过原因，且不产生新消息；
     - 发送结果：展示 `notificationId`、逐渠道 `deliveries`、`skippedReasons`、`deduplicated`；
     - 历史：`sessionStorage` 仅保留最近 10 条且已脱敏，不含 `e2ee.key`/敏感键；
     - 质量红线：无未捕获 `pageerror` / Console Error，无遗留彩色 emoji，无 XSS（用户输入均经转义）；
     - 负例：非法 JSON、缺 `title/body`、超大 body 均给出明确错误且不产生消息。
   - 验收脚本应由编排器/独立验收入口执行，经验书只沉淀用例设计、凭据边界与通过标准。

### 1.7 阶段七：静态门禁与闭环收口（`NC-GATE-01..04`）

```bash
node scripts/check-notify-center-gates.mjs
```

- 门禁已接入 `scripts/verify-fast.mjs`（`[6/7] Notify Center Root-Cause Gate`），与插件安全、UI 契约、Go 测试共同构成回归防线。
- 任何失败必须按 `[规则] 文件: 原因` 修复后重跑，不允许通过删断言、弱化正则或关闭步骤“变绿”。
- 新增同类能力时，优先扩展既有门禁规则或新增同风格规则，保持“零外部依赖、可单文件运行、报错可定位”。

### 1.8 完成定义（Definition of Done）

- [ ] 事实表/交叉影响表/ADR 齐全，非目标明确；
- [ ] 纯函数单测、存储过滤/统计单测、dry-run 无副作用单测、路由/去重/兼容单测通过；
- [ ] 插件二进制经 `scripts/hot-update-plugin.mjs` 零停机热更，PID/SHA256/健康探活通过；
- [ ] 零明文凭据真机 API 与 Playwright 验收通过，报告无敏感信息；
- [ ] `check-notify-center-gates.mjs` 与 `verify-fast.mjs` 通过；
- [ ] 回滚路径明确（插件二进制回滚 + 数据兼容说明），无需数据库迁移或容器重建。

---

## 2. 经验技巧

1. **先分清“字段语义”再决定“字段数量”**
   - 不要因为“类型/标签都能分类”就新增一套字段；先画出每个字段的消费者（路由/展示/统计/过滤）。若一个字段承担两种语义，优先增加显式开关（如 `routeByTags`）并定义默认值，而不是偷偷改变旧行为。
2. **事实、推断、未知分栏书写**
   - 方案评审最容易返工的点不是代码，而是把推断当事实。强制每个结论附 `file:line` 或验证命令，未知项单列。
3. **读时推断优于写时迁移**
   - 历史数据缺字段时，用 `EffectiveType()` 等纯函数在读路径统一推断，不写回、不做批处理迁移；天然兼容旧数据与回滚。
4. **入口归一化一次，下游只消费规范值**
   - `NormalizeType` / `NormalizeTags` 在调度入口与入站入口各调用一次；非法输入“降级 + `warnings`”而非整请求拒绝，保护旧客户端兼容性。
5. **过滤逻辑只写一份**
   - 把位置参数重构为 `InboxFilter` 结构体，编译为 `compiledInboxFilter`，列表与统计共用同一 `matchInboxItem` 谓词；避免“列表能筛、统计不一致”的双份逻辑漂移。
6. **精确匹配优先于子串匹配**
   - 两级标签用 `ParseTag` + `MatchTagRule` 做组/标签边界匹配，`tagGroup` 只比较一级组名；关键词搜索对加密正文跳过，避免 Base64 碎片误命中。
7. **Dry-run 不是“另一个简化接口”，而是同一管线的只读投影**
   - 复用 `resolveTargets` 与归一化，只构造预览结果；严禁触碰入库、写盘、广播、入队、投递函数。用静态门禁固化这条红线。
8. **调试能力必须走生产同一条管线**
   - Raw Payload 直接反序列化为 `NotifyRequest`，复用 `handleNotify`/Dispatcher；禁止为调试新开绕过鉴权、限流、SSRF、E2EE 的端点。
9. **敏感数据默认不落浏览器**
   - 请求历史只存 `sessionStorage`、限制条数与字节数，并在持久化前递归删除 `e2ee.key`、`secret`、`password`、`token`、`inlineSecrets`；`e2ee.key` 使用密码框、不回显。
10. **跨层契约用“可执行清单”而非口头约定**
    - 字段在 `types.go`、`server.go`、`ui/index.html`、宿主 `Schemas.cs`、`Notify.cs` 五处都有落点；把字段名、查询参数映射、默认值写成静态门禁断言。
11. **热更脚本先 dry-run，再原子替换，再验证三元组**
    - `dry-run` 核对目标与哈希；原子 inode 替换避免 ETXTBSY；用「PID 切换 + SHA256 + 健康 200」证明真正生效，而不是只看 API 返回 200。
12. **门禁实现要“提取函数再断言”**
    - 用花括号/字符串感知的函数提取器分析 Go 函数体、用结构体提取器分析 JSON tag、用原始字符串提取器分析 C# Schema；避免全文件正则被注释或无关代码误伤。
13. **KISS/YAGNI 是可验收的工程决策**
    - ≤2000 条内存快照下，统计 O(N) 遍历足够；不引入 SQLite、不引入前端框架、不引入第三方 JSON 编辑器。把“何时重评”写进文档（长期历史/多节点共享时）。
14. **验收输出与凭据彻底解耦**
    - 脚本内部可读取密钥，但日志、截图、报告、异常栈统一脱敏；禁止把“带密码的 curl”贴进终端或文档。
15. **回滚路径在设计期就写清楚**
    - 插件二进制回滚即回滚 UI；JSON 新字段 `omitempty` 兼容旧二进制；明确“旧版本写回会丢新字段”的降级容忍边界。

---

## 3. 通用脚本与命令速查

> 所有命令均在仓库根目录执行；`<...>` 为占位符，禁止替换为真实凭据后写入文档或提交。

### 3.1 只读核实与现场诊断

```bash
# 工作区与历史（只读）
git status --short
git log --oneline -15 -- plugins/notify-center
git diff -- plugins/notify-center
git diff --stat

# 定位关键实现（只读）
rg -n "RouteByTags|NormalizeTags|ParseTag|PreviewTargets|InboxStats" plugins/notify-center
rg -n "notify_send|notify_inbox_list|route_by_tags|tag_group" \
  src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/

# 查看看板/方案与门禁
sed -n '1,220p' scripts/check-notify-center-gates.mjs
sed -n '1,200p' scripts/hot-update-plugin.mjs
```

### 3.2 插件单元测试与构建

```bash
# Go 单测（在插件目录）
cd plugins/notify-center && go test ./...

# 定向单测（示例）
cd plugins/notify-center && go test ./internal/server -run 'Test(Model|Inbox|Notify)_' -v

# 静态 Linux ELF 构建（与 hot-update-plugin 一致）
cd plugins/notify-center && \
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build -trimpath -ldflags="-s -w" -o notify-center ./cmd/notify-center
```

### 3.3 静态门禁与快速验证

```bash
# 通知中心共性根因门禁（NC-GATE-01..04）
node scripts/check-notify-center-gates.mjs

# 宿主前端/契约/令牌与插件安全门禁
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/verify-ui-and-agent-contracts.mjs
node scripts/token-lint.cjs
node scripts/check-plugin-security-gates.mjs

# 全链路快速验证（含 Notify Center Gate）
node scripts/verify-fast.mjs
# 可选跳过项：node scripts/verify-fast.mjs --skip-frontend --skip-dotnet
```

### 3.4 插件零停机热更

```bash
# 本地：预检 → 构建 → 热更
node scripts/hot-update-plugin.mjs --plugin notify-center --local --dry-run --port 5270
node scripts/hot-update-plugin.mjs --plugin notify-center --local --build --port 5270

# 远端：预检 → 构建 → 热更（目标从 env 文件读取，脚本只输出脱敏摘要）
node scripts/hot-update-plugin.mjs --plugin notify-center --target pfd70 --dry-run
node scripts/hot-update-plugin.mjs --plugin notify-center --target pfd70 --build
node scripts/hot-update-plugin.mjs --plugin remote-build --target pfd71 --dry-run

# 显式 env 文件 / 指定容器
node scripts/hot-update-plugin.mjs --plugin notify-center --env env/.env.prodfordev.71 --dry-run
node scripts/hot-update-plugin.mjs --plugin notify-center --target pfd70 --container <CONTAINER> --dry-run
```

热更脚本验证要点：输出中的 `oldPid -> newPid`、`SHA256 校验通过`、`健康探活 -> HTTP 200` 三项同时成立才算完成。

### 3.5 零明文凭据真机 API 验收（模板）

```bash
# 方式 A：由脚本进程内部读取 env 文件并调用 API（推荐，避免密码出现在 argv/history）
node --input-type=module - <<'EOF'
import fs from 'node:fs';
// 仅示意：实际脚本按目标环境读取 env/.env.*，解析后只保留于内存
const envText = fs.readFileSync(process.env['LWT_ENV_FILE'] || 'env/.env.prodfordev.70', 'utf8');
const env = Object.fromEntries(envText.split(/\r?\n/).filter(l => l && !l.startsWith('#') && l.includes('='))
  .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^['"]|['"]$/g, '')]; }));
const base = env.WEB_ADMIN_BASE_URL || 'http://192.0.2.70:5272';
const login = await fetch(`${base}/api/Auth/Login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: env.WEB_ADMIN_USER || 'admin', password: env.WEB_ADMIN_PASSWORD })
});
const { token } = await login.json();
if (!token) throw new Error('login failed');
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

// 1) 旧格式兼容请求（不打印凭据，仅打印状态与脱敏字段）
const r = await fetch(`${base}/api/v1/notify`, { method: 'POST', headers,
  body: JSON.stringify({ title: 'qa-smoke-compat', body: 'qa-smoke', tags: ['qa'], saveToInbox: true }) });
console.log('notify:', r.status, (await r.json()).notificationId ? 'ok' : 'no-id');

// 2) dry-run 不应产生入库/广播副作用
const d = await fetch(`${base}/api/v1/notify?dryRun=true`, { method: 'POST', headers,
  body: JSON.stringify({ title: 'qa-smoke-dry', body: 'qa-smoke', type: 'test', tags: ['qa/dry'], routeByTags: false }) });
const dj = await d.json();
console.log('dryRun:', d.status, 'queued=', dj.queuedDeliveries, 'warnings=', (dj.warnings || []).length);

// 3) 统计与过滤联动
const s = await fetch(`${base}/api/v1/inbox/stats`, { headers });
console.log('stats:', s.status, 'byType=', (await s.json()).byType?.length ?? 0);
EOF
```

**凭据红线**：不要使用 `curl -u` / 把密码直接拼进可见命令；不要把 token 写入仓库文件；清理阶段删除 `qa-smoke-*` 数据。

### 3.6 Playwright / 浏览器验收（模板）

```bash
# 由验收环境执行（示例：node 脚本安装 playwright 后运行；密码从环境注入，不写入日志）
# 占位符：<BASE_URL>、<ADMIN_USER>、<ADMIN_PASSWORD>、<CONSOLE_PATH>
node --input-type=module - <<'EOF'
// 伪代码骨架：按项目实际 Playwright 封装替换 import 路径
// import { chromium } from 'playwright';
const base = process.env.LWT_BASE_URL; // 例如 http://192.0.2.70:5272
const consolePath = process.env.LWT_CONSOLE_PATH || '/plugins/notify-center/';
const pageErrors = [];
// const browser = await chromium.launch({ headless: true });
// const page = await browser.newPage();
// page.on('pageerror', e => pageErrors.push(String(e)));
// await page.goto(`${base}/app/#/login`);
// await page.fill('input[name="username"]', process.env.WEB_ADMIN_USER || 'admin');
// await page.fill('input[name="password"]', process.env.WEB_ADMIN_PASSWORD); // 仅内存注入
// await page.click('button[type="submit"]');
// await page.goto(`${base}${consolePath}`);
// 验证：切换 type/标签筛选 → 列表与统计一致；打开 Raw JSON → 非法 JSON 有错误提示；
// 点击 Dry-run → 显示预计目标且不新增消息；发送 → 显示 notificationId/deliveries；无 pageerror。
console.log(JSON.stringify({ check: 'manual-playwright-template', pageErrors: pageErrors.length }));
EOF
```

### 3.7 回滚速查

```bash
# 插件二进制/UI 回滚：重新热更上一版本二进制，或调用平台 Restart（0 容器重建）
# 目标环境（占位符）：
#   POST <BASE_URL>/api/Plugins/notify-center/Restart
# 宿主侧如随版本变更，按 AGENTS.md 使用 HotBundle 槽位回退 / -Rollback。
# 数据侧：type 为 omitempty 兼容字段；旧二进制读新文件会忽略 type，写回可能丢失新字段。
```

---

## 4. 典型问题与共性根因解法（含门禁映射与业界/基础设施复用评估）

### 4.1 四类共性根因与通用解法

| # | 共性根因 | 典型症状 | 通用解法 | 对应门禁 / 验证 |
| :--- | :--- | :--- | :--- | :--- |
| **RC-1** | **字段语义过载** | 同一 `tags` 既做渠道路由又做分类标签；用户加标签导致消息被误投到原本不想发的渠道；旧 API 调用方行为被悄悄改变 | 区分正交维度（`severity`/`type`/`tags`）；不新增第二套字段而增加显式开关 `routeByTags *bool`（`nil=true` 兼容，`false` 仅分类）；显式 `channels` 永远优先；调试台默认 `routeByTags=false`；把决策写入 ADR | **NC-GATE-04**：`Notification.Type`/`RouteByTags` JSON 兼容、`resolveTargets` 显式接收并正确解释 `*bool`；**NC-GATE-01**：Type 在模型/服务/UI/宿主透传一致；单测 `TestNotify_RouteByTags_And_GroupWildcard` |
| **RC-2** | **未归一化 / 粗筛误命中** | 标签大小写/空白/重复导致统计分裂；`a/b/c`、`/label`、`group/` 等非法格式污染 facets；子串/宽松匹配让 `prod` 命中 `production` 或跨组误命中；超量标签撑大状态文件 | 入口统一归一化：trim、小写类型、大小写不敏感去重、字符集/长度/数量上限、非法格式丢弃并记 `warnings`；`ParseTag` 严格两级解析；`MatchTagRule` 做精确/`group/*`/`default/*` 边界匹配；`tagGroup` 仅比较一级组；列表与统计共用编译后的 `InboxFilter` 谓词；关键词搜索跳过加密正文 | **NC-GATE-03**：`ParseTag` 显式拒绝多斜杠/首尾斜杠、支持 `default` 与 `group/label`、长度上限；`NormalizeTags` 调用 `ParseTag` 并记录 dropped warning；**NC-GATE-01**：`InboxFilter`/`parseInboxFilter`/UI 参数一致；单测 `TestModel_NormalizeType_EffectiveType_Tags`、`TestInboxFilter_CompositeFilters`、`TestNotify_TypeTags_PersistedAndInboundNormalized` |
| **RC-3** | **调试旁路与凭据泄露** | 为调试另开端点，绕过鉴权/限流/SSRF/E2EE，出现“测试能发、线上不一致”；dry-run 或 stats 误写盘/广播/入库；Raw JSON 的 `e2ee.key`/敏感键进入 `localStorage`/历史/日志/响应；遗留彩色 emoji 污染界面 | 调试能力复用生产同一管线（Raw → `NotifyRequest` → `handleNotify`）；dry-run 复用归一化 + `resolveTargets`，只构造预览；统计只用 `RLock`，严禁写盘/入库/广播/入队；历史仅 `sessionStorage`、限制条数与字节数、`sanitizePayloadForHistory` 递归删除 `e2ee.key`/`secret`/`password`/`token`/`inlineSecrets`；Key 用密码框且不回显；响应/日志沿用 masker；清理遗留 emoji | **NC-GATE-02**：`InboxStats` 禁写盘/写锁、必须 `RLock`；`PreviewTargets` 禁入库/广播/投递/入队/SSE，必须复用 `resolveTargets`；**NC-GATE-03**：无遗留 emoji、历史脱敏函数与 `recordSendHistory` 强制先脱敏；单测 `TestInboxStats_ReadOnlyAndCounts`、`TestNotify_DryRun_NoStoreNoBroadcast` |
| **RC-4** | **跨层契约漂移** | 插件已支持 `type`/`tagGroup`，宿主 MCP Schema 未声明导致 AI 不会用；或 Schema 声明了但 handler 没拼 query/body；或 UI 没把 `tagGroup` 传给列表；字段默认值在两端不一致 | 建立跨层字段清单（模型 → 存储 → 调度 → REST → UI → 宿主 Schema/handler → 工作流）；插件先向后兼容旧请求，宿主纯字符串增量透传（不引入反射/AOT 风险）；用静态门禁做结构提取断言；单测覆盖缺省字段与新增字段两条路径 | **NC-GATE-01**：扫描 7 个文件，校验 `model.Notification/NotifyRequest/InboxFilter` 字段、`server.go` 路由/参数/dryRun、`ui/index.html` 统计/dryRun/routeByTags/tagGroup/type、C# `NotifySendSchema`/`NotifyInboxListSchema` 属性、`Notify.cs` 的 `type`/`route_by_tags→routeByTags`/`tag_group→tagGroup`/`type`/`tag` 透传；`verify-fast.mjs` 接入 |

> **门禁与根因不是一一对应，而是“主责 + 交叉覆盖”**：RC-1 由 NC-GATE-04 主守、NC-GATE-01 防跨层回归；RC-2 由 NC-GATE-03 守解析/归一化、NC-GATE-01 守参数透传；RC-3 由 NC-GATE-02 守副作用红线、NC-GATE-03 守泄露与展示卫生；RC-4 由 NC-GATE-01 统一兜底。这样设计的原因是：一个线上缺陷往往同时违反“语义/归一化/契约”任一层，单一断言无法覆盖。

### 4.2 `NC-GATE-01..04` 门禁映射与扩展指南

| 门禁 | 守护对象 | 扫描范围 | 核心断言 | 失败示例 |
| :--- | :--- | :--- | :--- | :--- |
| **NC-GATE-01** | 跨层契约漂移 | `types.go`、`server.go`、`ui/index.html`、`PluginsMcpToolProvider.Schemas.cs`、`PluginsMcpToolProvider.Notify.cs`（+ 依赖文件存在性检查） | 字段/路由/查询参数/Schema 属性/宿主拼接映射均存在且一致 | 模型加了 `RouteByTags` 但 C# 没把 `route_by_tags` 映射为 `routeByTags`；UI 没传 `tagGroup` |
| **NC-GATE-02** | 只读与预检副作用 | `store.go::InboxStats`、`dispatcher.go::PreviewTargets` | 禁止写盘/写锁/入库/广播/投递/入队/SSE；必须 `RLock` 与复用 `resolveTargets` | 统计函数调用了 `saveStateLocked`；dry-run 往 `d.queue` 入队 |
| **NC-GATE-03** | 归一化、泄露与界面卫生 | `ui/index.html`、`model/types.go` | 无遗留彩色 emoji；历史脱敏函数存在且覆盖敏感键并先于持久化；`ParseTag`/`NormalizeTags` 严格丢弃非法标签并记 warning | Raw 历史直接 `JSON.stringify(payload)`；`ParseTag` 允许 `a/b/c` |
| **NC-GATE-04** | 路由隔离与向后兼容 | `model/types.go`、`dispatcher/dispatcher.go` | `Notification.Type` 必须 `omitempty`；`RouteByTags` 必须 `*bool` + `omitempty`；`resolveTargets` 显式处理 `nil=true`/`*false` 并用 `useTagRouting` 隔离 | `RouteByTags bool` 导致无法区分“未传”与“显式 false” |

**门禁实现技巧**：
- 先提取函数体/结构体/原始字符串再断言，不直接用整文件正则；
- 规则只检查“必须存在的结构不变量”与“绝对禁止的副作用调用”，不做脆弱的全量快照匹配；
- 输出统一 `[规则] 文件: 原因`，便于 CI 与 Agent 精准修复；
- 新增字段时同步扩展 `FILES` 映射与规则，并在 `verify-fast.mjs` 中保持单文件执行能力。

### 4.3 现有基础设施复用清单

| 基础设施 | 本次复用方式 | 结论 |
| :--- | :--- | :--- |
| Go 标准库（`encoding/json`、`net/http`、`sync`） | 模型/存储/调度/REST 全部零新增依赖 | **完全复用**，不引入 SQLite/第三方推送库 |
| `model` / `store`（单文件 JSON + RWMutex） | 扩展 `Type`/`InboxFilter`/`InboxStats`，保留旧方法兼容委托；≤2000 条内存遍历足够 | **复用并补只读统计**；长期历史/多节点共享时再评估存储升级 |
| `Dispatcher`（去重、限流、队列、E2EE、SSRF） | Raw/可视化发送统一走 `NotifyWithOrigin`；dry-run 复用 `resolveTargets` | **完全复用**，不建旁路 |
| `ChannelAdapter` 渠道适配体系 | HTTP/Webhook/PushPlus/Bark/ntfy/Gotify/IM/MQTT/SSE/WS 保持不变 | **复用**，新功能只在入口与查询层增量 |
| SSE/WS Hub 与 `deliveries` | 复用实时推送与逐渠道投递结果展示 | **复用** |
| 插件平台（`subpath_proxy`、`platform_session`、`allowedCallers`、Restart API） | 控制台同源鉴权；热更脚本通过平台 API 平滑重拉 | **复用** |
| 宿主 MCP Provider 与工作流 | `notify_send`/`notify_inbox_list` 增量字段透传；纯字符串无 AOT 反射 | **复用**，避免动态序列化 |
| `scripts/hot-update-plugin.mjs` | 原子 inode 替换 + 平台 Restart + PID/SHA256/健康探活 | **复用**，零停机热更 |
| `scripts/check-notify-center-gates.mjs` + `verify-fast.mjs` | 静态共性根因门禁并入快速验证 | **复用并扩展** |
| `scripts/acceptance-cases.json` / 真机验收框架 | 追加通知中心 API/UI 验收用例；清理 `qa-smoke-*` | **复用** |
| 既有 E2EE（JWE）与 Masker | 保持加密/脱敏链路；Raw 历史仅存脱敏副本 | **复用** |

### 4.4 业界方案对比与取舍

| 方案/产品 | 类型/标签/过滤实践 | 手动调试与原始推送 | 可借鉴点 | LWT 取舍 |
| :--- | :--- | :--- | :--- | :--- |
| **ntfy** | 无原生 `type`，用动态 Tags + Priority；标签用于展示与订阅过滤 | 支持 curl/Web UI 发布、模板与调度 | 标签作为轻量分类；现有 `Tags` 已与 ntfy header 对接 | 不引入其服务端与依赖；保留自有 `severity/type/tags` 模型 |
| **Gotify** | 无标签/类型原生字段，靠 `extras` 扩展 | Web UI 手动发消息、应用 Token | `extras` ≈ 现有 `Metadata` 透传；优先级映射已有 | 复用现有 `Metadata` 与 severity 映射，不引入新服务 |
| **Apprise** | 多目标 URL 聚合，无统一类型/标签模型 | CLI 逐 URL 测试 | “一次扇出、逐目标返回结果”的调试心智 | 已有 `channels` 扇出 + `deliveries`；不引入新 Python/二进制依赖 |
| **Novu** | 完整通知基础设施：工作流、模板、订阅者、偏好中心、多渠道投递；类型/标签通常由工作流/主题承载 | 管理台支持测试触发与事件调试；能力全但体系重 | 工作流编排、订阅者偏好、模板化与可观测性思路；调试台“预检 + 逐渠道结果”心智 | 不引入外部平台/数据库/消息队列；LWT 定位是单机/小规模轻量插件，现有工作流与渠道已覆盖核心场景 |
| **DNSPodForNETCore（内部参考）** | `Severity` + `EventKey`（点分命名空间）+ 两级标签 `group/label`（无 `/` 归入 `default`）；渠道过滤规则支持维度内 OR、维度间 AND、fail-closed | 站内收件箱动态标签云、防抖搜索、详情抽屉 | **直接借鉴**：两级标签兼容模型、`tagGroups` 聚合、`group/*` 通配、空规则 fail-closed、维度组合过滤语义 | 不照搬 SqlSugar/数据库表结构；在 Go JSON 快照上用纯函数与结构体过滤实现等价语义 |
| **Shoutrrr** | Go 多服务 URL 适配 | CLI 调试 | 逐服务适配器思路 | 现有 `ChannelAdapter` 已具备；不新增 Go 依赖与二进制体积 |
| **Webhook.site / Hookdeck 类调试器** | 请求捕获、重放、历史对比 | Raw JSON 编辑、预设模板、历史、响应对比 | Raw 模式 + 预检 + 会话历史 + 结果对比 | 不引入外部服务；用插件自带 UI（原生 `textarea` + `JSON.parse`）实现 |

**复用/取舍结论**：
- **完全复用**：Go 标准库、现有 Store/Dispatcher/ChannelAdapter、E2EE、SSE/WS、插件平台鉴权与热更、宿主 MCP 透传、验收与门禁脚本。
- **借鉴吸收**：DNSPodForNETCore 的两级标签与过滤规则语义；ntfy/Gotify 的轻量标签/元数据映射；Apprise/Webhook.site 的“多目标逐目标结果 + Raw 调试”交互心智；Novu 的“预检/工作流/可观测性”思想。
- **明确不引入**：SQLite、Apprise/Shoutrrr/Novu 服务与依赖、外部调试服务、前端构建链与第三方编辑器；仅新增 `InboxFilter`/`InboxStats` 只读逻辑与原生 UI Raw 调试台，保持零外部依赖与零容器重建。

### 4.5 反模式速查（出现即阻断）

- 为调试新增独立发送端点或绕过 `handleNotify`；
- 在统计/预检函数中调用写盘、入库、广播、入队或获取写锁；
- 把 `routeByTags` 写成普通 `bool`，导致旧请求默认行为漂移；
- 用子串匹配过滤两级标签或 `tagGroup`；
- 在浏览器 `localStorage`/请求历史/URL/日志中保存 `e2ee.key` 或任何明文凭据；
- 只改插件不改宿主 Schema/handler，或只改 Schema 不改 handler；
- 用全量重启容器/重建镜像来更新插件；
- 门禁失败时删除规则或跳过步骤，而不是定位并修复根因。
