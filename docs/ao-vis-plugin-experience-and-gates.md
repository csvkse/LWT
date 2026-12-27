# LWT CLI-Backed 可视化插件（AO-Vis）工程指导经验书与共性门禁

> **适用范围**：在 LinuxWebTool（LWT）中构建 **Go 原生常驻微服务 + Vanilla ESM 零构建前端 + 外部 CLI（如 `agentctl.py`）唯一写入口** 的可视化管理插件（以 `plugins/ao-vis` 为蓝本）。
> **沉淀原则**：按共性根因合并问题，拒绝流水账、单点补丁与偶发凑数；所有门禁均已固化为可执行脚本 [`scripts/check-ao-vis-gates.mjs`](../scripts/check-ao-vis-gates.mjs)。

---

## 一、分析与处理流程（Standard Operating Procedure）

构建或排障 CLI-backed LWT 插件时，严格按以下 5 步闭环推进：

```mermaid
flowchart LR
  S1["1. 边界与交叉影响核实"] --> S2["2. 真实 CLI 契约采样"]
  S2 --> S3["3. 插件骨架与安全中间层"]
  S3 --> S4["4. 性能分层（Fast-Path + 缓存）"]
  S4 --> S5["5. 双节点热更新 + 门禁固化"]
```

1. **边界与交叉影响核实（先于编码）**：
   - 核对 `plugins/*/plugin.json`，明确端口、Ingress 前缀与职责边界（如 `ao-vis` 禁写 `.agents`，与 `agents-hub` 严格隔离；禁写 `credentials.env`，凭据域仅返键名）。
   - 对外部 skill/CLI 遵守 **call-only, never-embed** 原则：不向目标 skill 目录新增任何代码或依赖，确保其自身门禁（如 `AO-DEP-001` / `AO-EXT-001`）天然全绿。
2. **真实 CLI 契约采样（禁止凭记忆写参数）**：
   - 编码前必须对每个将要调用的子命令执行 `<cli> <subcmd> --help` 与只读采样，冻结参数名（如 `--id` vs `--profile`、`--file` vs `--content`、`local:<id>` vs `--scope local`）及 JSON 返回结构。
3. **插件骨架与安全中间层**：
   - 后端：Go 零外部依赖标准库、`//go:embed ui/*`、无 shell `exec.CommandContext`、参数白名单与逻辑 ID 正则校验、最小化子进程 env、输出全链路 `Redact()`、写操作双层锁（内存分桶 + `flock`）+ 乐观锁 `If-Match` + 写前快照 + `lint` 失败自动回滚。
   - 前端：纯 Vanilla ESM + CSS Variables，零构建；API 前缀从 `window.location.pathname` 动态解析，兼容 `/plugins/<id>` 与 `/api/Plugins/<id>/Assets/...` 双入口。
4. **性能分层优化（按读写分离）**：
   - **前端**：Tab 状态保持（已加载 Tab 间 0ms 瞬切）+ 输入框本地实时过滤树状目录。
   - **后端缓存**：只读 `GET` 走 30s 短 TTL 内存缓存（`X-AO-Cache: HIT|MISS`，支持 `?nocache=1`），任意写操作成功后立即按域失效缓存。
   - **只读 Fast-Path**：对高频纯文本详情页（如 Markdown 经验书/提示词），在 `ValidateID` + `filepath.EvalSymlinks` 严格防逃逸前提下直接由 Go 读盘（~500ms → 8~19ms），未命中透明回退 CLI；所有写操作 100% 走 CLI 保持单一事实来源。
5. **双节点热更新与门禁固化**：
   - 统一使用 `node scripts/hot-update-plugin.mjs --plugin <id> --target <node> --build` 实现零容器停机原子替换与健康探活；
   - 将真机验收中发现的共性根因抽象为静态/动态门禁脚本并接入回归。

---

## 二、经验技巧（Engineering Heuristics）

| 维度 | 核心技巧 | 反模式（禁止） |
|---|---|---|
| **路由与探活** | `plugin.json` 使用单一 `path: "/"` + `stripPrefix: true` 的 `subpath_proxy` 路由；后端必同时注册 `GET /health` 与 `GET /api/<ns>/health`。 | 拆分 `stripPrefix: false` 的独立 API 路由导致 Go 收到带 `/plugins/<id>` 前缀的 404；只注册 `/api/.../health` 导致热更新探活 404。 |
| **前端双入口** | LWT 插件中心通过 `/api/Plugins/<id>/Assets/ui/index.html` 加载 iframe，直连通过 `/plugins/<id>/` 加载；前端统一正则提取 `<id>` 映射到 `/plugins/<id>/api/...`。 | 写死 `/api/...`（打到主站 404）或 `./api/...`（在 `/Assets/ui/` 下解析错位）。 |
| **路径发现** | 容器内优先环境变量覆写，其次优先共享持久化挂载 `/data/lwt/.agents/.agent-skills-data`，最后才回退 `~/.agent-skills-data`（防止空 `/root` 目录遮蔽真实数据）。 | 默认先查 `$HOME` 导致空目录命中、列表为 0 且进入降级状态。 |
| **多段逻辑 ID** | 分类 ID（如 `devops/container-inspection`）经前端 `encodeURIComponent` 后变为 `%2F`；后端先 `url.PathUnescape` 再按 1–4 段白名单正则校验，禁止 `..`、绝对路径与隐藏段。 | 单段正则拒绝 `/` 或未做 `PathUnescape`。 |
| **安全删除** | 对带版本账本的数据不提供不可逆 `rm -rf`，改为软删归档至 `stateDir/trash/<domain>/` + `reindex` + 审计。 | 直接删除源文件导致无法恢复或索引残留死链。 |
| **外部 Agent 派单** | 遇到流式输出 8 MiB 上限时，主会话先做 ≤30s 只读前置并打包精简事实包内联派单，单次切片 ≤4 文件。 | 让外部 Agent 在大仓库无限制全量遍历导致 stdout 超限中止。 |

---

## 三、通用脚本（Reusable Commands）

```bash
# 1. 静态 + 单元综合门禁（每次改动后必跑）
node scripts/check-ao-vis-gates.mjs

# 2. 单节点零停机热更新（自动编译静态 Linux ELF + 原子 inode 替换 + 重启 + 健康探活）
node scripts/hot-update-plugin.mjs --plugin ao-vis --target pfd71 --build
node scripts/hot-update-plugin.mjs --plugin ao-vis --target pfd70 --build

# 3. 核实目标 CLI 真实参数契约（新增子命令调用前必跑）
python3 -I -B /app/data/plugins_data/volumes/paseo/home/.gemini/skills/agent-orchestration/scripts/agentctl.py <domain> <action> --help
```

---

## 四、典型问题与解法（按 5 大共性根因合并）

### 根因 R1：LWT 插件双入口路径与 Ingress 剥离语义错配
- **涵盖现象**：热更新容器内健康探活 404；Ingress 下 `/plugins/ao-vis/api/ao/*` 404；插件中心 iframe 打开后前端请求 404。
- **根因**：未对齐 LWT 平台的两条基础约定——（1）热更新探活默认打 `GET /health`；（2）插件中心以 `/api/Plugins/<id>/Assets/ui/index.html` 托管静态页，而 API 走 `/plugins/<id>/...` 网关。
- **根治解法**：`plugin.json` 收敛为单一 `stripPrefix: true` 路由；后端注册 `GET /health`；前端 `PLUGIN_BASE` 同时匹配 `/plugins/<id>` 与 `/api/Plugins/<id>/`。
- **固化门禁**：`AO-VIS-G1`、`AO-VIS-G2`。

### 根因 R2：CLI-Backed 适配器参数契约漂移
- **涵盖现象**：`books/prompts show|history|update`、`profiles show|validate`、`--scope workspace` 多次触发 `cli exited 2`；分类 ID `%2F` 被拒。
- **根因**：编码时基于臆测而非 `--help` 实测编写 CLI 参数（如假想 `--expected-version`、`--content-file`、`--manifest-file`、`--eol`），且未区分 `local:<id>` 与 `--scope local`。
- **根治解法**：抽象 `pathID(r)`、`scopedID(id, scope)`、`cliScope(scope)` 统一适配层；`update` 统一经 `--file <tmp>` + `--note` 传入；多段 ID 允许 1–4 段分类路径。
- **固化门禁**：`AO-VIS-G3`。

### 根因 R3：跨节点容器卷路径遮蔽、显式卷根穿透与平台契约声明脱节（G3 / G8 / G13）
- **涵盖现象**：`pfd71` 未同步 `.agents` 时降级；`pfd70` 空 `/root/.agent-skills-data` 遮蔽真实共享卷；显式指定卷根后仍优先探测默认宿主卷（触发仓库级 `G3`）；`ao-vis` 与 `orca` 冲突声明 `18105` 端口（触发 `G8`）；`plugin.json` 漏声明 `storage.volumeRefs: ["paseo"]`（触发 `G13`）。
- **根因**：混淆了“显式指定卷根 / 平台注入卷 / 宿主默认路径”的优先级，且插件 `plugin.json` 未与全仓契约门禁（`scripts/verify-ui-and-agent-contracts.mjs`）保持声明同步。
- **根治解法**：`ResolvePaths` 在显式指定卷根时严格短路、不再回退默认宿主卷（配 `server_test.go` 回归单测）；`ao-vis` 端口迁至未占用的 `18112`（保留 `orca` 的 `18105`）；`plugin.json` 补齐 `storage.volumeRefs: ["paseo"]`；仓库跟踪的预编译二进制按远端优先构建门禁在 `pfd71-container` 重建并校验。
- **固化门禁**：仓库级 `scripts/verify-ui-and-agent-contracts.mjs`（`G3` / `G8` / `G13`）+ `plugins/ao-vis/internal/server/server_test.go`。

### 根因 R4：CLI 冷启动放大交互延迟
- **涵盖现象**：切换 Tab、切换不同经验书/提示词每次耗时 ~512ms–529ms。
- **根因**：每次只读请求均冷启动 `python3 -I -B agentctl.py` 子进程，且前端切 Tab 无状态保持。
- **根治解法**：前端 Tab 保持（0ms 瞬切）+ 后端 30s 短 TTL 只读缓存（512ms → 36ms，写后立即失效）+ 只读 `fastReadBook`/`fastReadPrompt` Go 直读快速路径（529ms → 8~19ms，严格 `EvalSymlinks` 防逃逸，未命中回退 CLI）。

### 根因 R5：外部 Agent 派单输出超限（8 MiB）
- **涵盖现象**：大批量文件探索或 >4 文件单次派单触发 `worker output exceeded 8388608 bytes`。
- **根因**：流式工具调用每轮累积状态文本，探索过多文件迅速触顶。
- **根治解法**：主会话做 ≤30s 确定性只读前置，打包精简事实包内联派单；大任务按 ≤4 文件切片或 DAG 拆分。

---

## 五、门禁体系与现有基础设施复用评估

### 1. 已落地门禁（`scripts/check-ao-vis-gates.mjs`）
| 门禁 ID | 对应根因 | 检查内容 |
|---|---|---|
| `AO-VIS-G1` | R1 | `plugin.json` 单一 `stripPrefix: true` 路由 + `server.go` 注册 `GET /health` |
| `AO-VIS-G2` | R1 | `ui/app.js` 含 `/plugins/<id>` 与 `/api/Plugins/<id>/` 双入口映射，禁止硬编码 `/api/ao` 或 `./api/ao` |
| `AO-VIS-G3` | R2 | 静态扫描 `internal/server/*.go`，阻断已证伪假参数（`--expected-version`、`--content-file`、`--manifest-file`、`--template-file`、`--eol`） |
| `AO-VIS-G4` | 安全红线 | 阻断 `sh -c`、阻断 `credentials.env` 写路由、阻断对 `.agents` 目录的写操作 |
| `AO-VIS-G5` | 质量基线 | 执行 `go test ./...` 与 `node --check ui/app.js` |

### 2. 现有基础设施复用与业界方案对比
- **复用现有设施（推荐，已采用）**：直接复用 LWT 既有的 `scripts/check-*.mjs`（纯 Node ESM、零第三方依赖、退出码即门禁）与 `scripts/hot-update-plugin.mjs`；复用 Go 原生 `testing` 与 `node --check`，零新增运行时或构建依赖，完全契合 LWT 零构建哲学。
- **业界主流方案对比（按需演进）**：
  - **Contract Testing（如 Pact / Golden Snapshot Tests）**：适合在 Phase 2 为 `agentctl.py` 各子命令冻结 JSON golden snapshots，自动捕获上游 skill 输出字段变更；当前阶段通过 `AO-VIS-G3` + 真机烟雾测试已覆盖核心风险，避免过早引入重型框架。
  - **静态规则引擎（如 Semgrep / ESLint 自定义规则）**：适合多插件规模化（>10 个 Go/JS 插件）时统一跨插件安全与路由规范；当前单插件阶段用轻量 `check-ao-vis-gates.mjs`（~120 行零依赖）性价比最高，且未来可直接并入 LWT 统一 `scripts/verify-fast.mjs`。


---

## 六、移动端响应式、嵌入式交互与 UI 精修复盘（2026-12-26）

> 模板依据：`engineering/experience-and-gates@20261223-002`；覆盖三轮递进迭代（`aitool-cli` 派单 `20261226T222038-1887df`、Playwright + 手机宿主壳实拍排障、`aitool-cli` + `ui/polish` 派单 `20261226T224503-29a40e`）与 `pfd70` 零停机热更新验证。

### 1. 新增根因与统一解法（R6–R9）

- **根因 R6：Master-Detail 移动端上下堆叠导致双滚动条与编辑区失焦**
  - **现象**：`<=900px` 时 `.split` 单列堆叠，点击目录树条目后编辑器仍在视口下方；进入编辑态时列表工具栏与 `h2` 仍占顶部 ~220px。
  - **解法**：`<=768px` 切换为列表/编辑双态（`data-mode="list|editor"`），编辑态通过 `:has(.split[data-mode="editor"])` 自动隐藏列表 `h2`、`.toolbar` 与 `.footer`，编辑区去套娃边框并撑满视口（`390×668px`，垂直屏占比 ~79%）。
- **根因 R7：宿主 iframe 嵌入态双层 Chrome 与右下角悬浮球遮挡**
  - **现象**：独立页面 Playwright 验收未暴露问题，但手机端在 LWT 宿主壳内打开时出现“四层顶栏套娃”，且宿主右下角悬浮助手球压住 `⋯ 更多` 按钮。
  - **解法**：启动检测 `window.self !== window.top` 挂 `.is-embedded` 隐藏重复 `.topbar`；将 `⋯` 移入单行编辑页 App Bar（`← | 标题+小字版本 | ⋯`）；吸底操作栏仅留 `[变更摘要] [保存]` 并在 `.is-embedded` 下右侧预留 `68px` 安全区。
- **根因 R8：原生弹窗阻塞与抽屉状态残留**
  - **现象**：`window.prompt/confirm` 在移动端/iframe 中体验割裂；打开 Bottom Sheet 后切 Tab 未自动关闭。
  - **解法**：统一替换为原生 `<dialog>` 轻量模态 + Bottom Sheet 分区抽屉（高危删除独立分区）；`switchView()` 入口强制 `closeAllSheets()`。
- **根因 R9：触控热区过小、iOS 聚焦放大与跨平台 Emoji 豆腐块**
  - **现象**：`.btn-xs`/`.tree-leaf` `<44px`、表单字体 `<16px` 触发 iOS 自动缩放；无彩色 Emoji 字体的 Linux 浏览器中 `🧭`/`📋`/`📁` 渲染为 `□`；健康概览直出原始 JSON 且卡片冗长。
  - **解法**：交互目标 `min-height: 44px; touch-action: manipulation`，移动端表单 `font-size: 16px`；图标改用轻量内联 SVG；健康概览重构为总览条 + `2×2` 紧凑状态网格 + 默认折叠 `<details>` 原始 JSON。

### 2. 新增共性门禁（`AO-VIS-G6`/`G7` 已接入 `scripts/check-ao-vis-gates.mjs`，`G8` 为 Playwright 运行时巡检）
| 门禁 ID | 对应根因 | 检查内容 |
|---|---|---|
| `AO-VIS-G6` (`FE-NO-NATIVE-DIALOG`) | R8 | 静态扫描 `ui/*.js`，禁止新增 `window.prompt(` / `window.confirm(` |
| `AO-VIS-G7` (`FE-PLUGIN-EMBED-CHROME`) | R7 | 检查 `ui/app.js` 与 `ui/style.css` 存在 `.is-embedded` 顶栏去重与吸底栏安全区避让 |
| `AO-VIS-G8` (`FE-MOBILE-TOUCH-TARGET`) | R9 | Playwright `390×844` 巡检：零横向溢出、零 `<40px` 可点击目标、零 `<16px` 表单输入框、零 Console Error |
