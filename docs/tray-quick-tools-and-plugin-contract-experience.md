# 托盘固定工具归档过滤、插件契约根治与零停机热更验收经验书

> **适用范围**：LinuxWebTool（LWT）主站多入口快捷工具视图（悬浮托盘 / 顶部快捷栏 / 移动端详情）、Go 微服务插件全仓契约治理（`G3` / `G8` / `G13`），以及 `pfd70` 等 ProdForDev 节点的零停机热更新与真机闭环验收。
> **模板依据**：`engineering/experience-and-gates@20261223-002`（合并关联：[`docs/ao-vis-plugin-experience-and-gates.md`](ao-vis-plugin-experience-and-gates.md)）。
> **沉淀原则**：按共性根因合并问题，拒绝流水账、单点补丁与偶发凑数；所有门禁均基于现有零构建基础设施固化并验证。

---

## 一、分析与处理流程

```mermaid
flowchart LR
  A["1. 只读定位与事实源核实"] --> B["2. 单一事实源收敛与单测"]
  B --> C["3. 全仓契约门禁与根因修复"]
  C --> D["4. 远端优先构建与零停机热更"]
  D --> E["5. 真机闭环验收与状态还原"]
```

1. **只读定位与事实源核实**：
   - 先核对所有消费同一业务语义的前端入口（如 `GlobalTrayPopover.js`、`PluginQuickDock.js`、`PluginInspectorSheet.js`）与现有偏好存储（`pluginPrefs.js` 中的 `isPluginArchived()`），确认是否已具备基础能力而无需改动后端/数据库。
   - 核对运行中实例状态（`pfd70` 当前静态目录 `realpath` 映射、运行中插件 PID 与监听端口），避免盲目重启容器。
2. **单一事实源收敛与行为单测**：
   - 将分散在各视图组件的筛选逻辑收敛为纯函数 `selectQuickTools(plugins, { prefsMap, groups }, isArchived)`，明确优先级：**归档过滤先于固定优先与收藏限额，取消归档后自动恢复原偏好**。
   - 先写/补 `tests/frontend/global-tray.test.mjs` 与 `tests/frontend/plugin-archive-center.test.mjs`，再跑 `frontend-gate.cjs` 捕获模板事件绑定等静态问题。
3. **全仓契约门禁与根因修复**：
   - 运行 `node scripts/verify-ui-and-agent-contracts.mjs`，对暴露出的跨插件契约问题（如 `ao-vis` 的 `G3` 卷路径硬编码、`G8` 端口冲突、`G13` 跨卷声明缺失）从根因修复，**严禁放宽门禁或加白名单**。
   - 仓库跟踪预编译二进制时，必须通过 `node scripts/build-remote-first.mjs --check-only` 探测远端构建节点，在远端重建并校验后再替换。
4. **零停机热更新（最小粒度原则）**：
   - 前端静态资源：先备份，再同步所有实际生效的静态目录（`/app/wwwroot`、`/app/data/runtime/current/wwwroot`、`/app/data/runtime/current/bin/wwwroot`），通过线上 `curl | sha256sum` 与本地逐一比对确认生效。
   - 插件微服务：采用原子 inode 替换 + 平台 Restart API，确认新 PID、端口与 `/health` + 业务健康接口均正常，容器与 WebHost 全程零重启。
5. **真机闭环验收与现场还原**：
   - 使用内置 Chromium / `playwright-core` 覆盖移动端（一键固定 → 归档隐藏 → 取消归档恢复 → 取消固定）与桌面端（固定工具菜单、插件页面 HTTP 200），验收后将测试插件恢复原始状态，确认零未捕获异常。

---

## 二、经验技巧

| 维度 | 核心技巧 | 反例 / 误导信号 |
|---|---|---|
| **多入口派生视图** | 凡是同一概念出现在 ≥2 个 UI 入口（托盘 + 顶部快捷栏 + 移动端详情），必须抽成纯函数适配器并用静态门禁锁死调用方。 | 只改托盘漏改快捷栏，导致桌面/移动端行为分裂。 |
| **状态保留优于破坏性清理** | 归档时仅在展示层过滤（保留 `pinToDock` / 收藏偏好），取消归档即可无损恢复，无需额外持久化字段。 | 归档时清空 `pinToDock`，导致用户取消归档后配置丢失。 |
| **Vue 模板事件绑定** | 在 LWT 前端门禁下，模板内统一使用显式调用 `@click="togglePin()"`，避免裸方法引用触发门禁或隐式传入 DOM Event 对象。 | `@click="togglePin"` 既可能被门禁拦截，又可能把 `PointerEvent` 误作业务参数。 |
| **显式路径短路原则** | 当调用方或环境变量显式指定卷根时，路径解析器必须立即短路，禁止继续遍历默认宿主卷兜底。 | 显式传了测试/容器卷根却被宿主路径抢先命中，单测与生产行为不一致。 |
| **多静态目录核验** | 热更前端前先对 `/app/wwwroot` 与 `/app/data/runtime/current/{,bin/}wwwroot` 做 `realpath` + `sha256sum` 比对，避免只覆盖了未生效目录。 | 只拷到 `/app/wwwroot` 却发现浏览器读的是 `runtime/current/wwwroot` 旧文件。 |

---

## 三、通用脚本

```bash
# 1. 前端架构门禁（含 FE-QUICK-TOOLS-SSOT）+ 托盘/归档行为单测
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node --experimental-vm-modules --test tests/frontend/global-tray.test.mjs
node --experimental-vm-modules --test tests/frontend/plugin-archive-center.test.mjs

# 2. 全仓 UI / Agent / 插件契约门禁（覆盖 G3 / G8 / G13 等）
node scripts/verify-ui-and-agent-contracts.mjs

# 3. 远端构建节点探活（编译 Go 插件前必跑，禁止静默本地构建）
node scripts/build-remote-first.mjs --check-only --no-audit

# 4. 插件零停机热更新预检 / 执行
node scripts/hot-update-plugin.mjs --target pfd70 --plugin ao-vis --dry-run

# 5. 容器内前端静态目录一致性核对（只读）
for d in /app/wwwroot /app/data/runtime/current/wwwroot /app/data/runtime/current/bin/wwwroot; do
  [ -d "$d" ] && echo "$(realpath "$d"):" && sha256sum "$d/app/components/GlobalTrayPopover.js"
done
```

- **退出码**：所有门禁脚本 `0` 表示通过，非 `0` 表示阻断。
- **副作用与清理**：上述脚本中仅 `hot-update-plugin.mjs`（不带 `--dry-run` 时）会更新远端插件二进制并触发平台重启，操作前需备份原文件以便秒级回滚。

---

## 四、典型问题与解法（按共性根因合并）

### 根因 C1：前端多入口派生视图状态漂移与事件绑定退化
- **症状**：悬浮托盘与顶部快捷栏未过滤已归档插件；移动端详情页缺少一键固定入口；`@click="togglePin"` 被前端门禁拦截。
- **统一修复点**：
  - 在 `src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginVisualAdapter.js` 新增共享纯函数 `selectQuickTools`；
  - `GlobalTrayPopover.js` 与 `PluginQuickDock.js` 统一改为调用 `selectQuickTools(..., isPluginArchived)`；
  - `PluginInspectorSheet.js` 移动端概览新增 `@click="togglePin()"` 一键固定/取消固定按钮。
- **固化门禁（已接入并验证）**：
  - `FE-QUICK-TOOLS-SSOT`（`src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`）：强制 `GlobalTrayPopover.js` / `PluginQuickDock.js` 消费 `selectQuickTools` 与 `isPluginArchived`，阻断散落手写筛选，并校验 `PluginInspectorSheet.js` 存在 `@click="togglePin()"`。
  - 行为单测：`tests/frontend/global-tray.test.mjs`（覆盖归档过滤先于固定优先/收藏限额及取消归档恢复）。

### 根因 C2：插件声明式契约与运行时卷/端口边界脱节（G3 / G8 / G13）
- **症状**：`ao-vis` 显式指定卷根后仍优先探测默认宿主卷（`G3`）；与 `orca` 冲突声明 `18105` 端口（`G8`）；`plugin.json` 漏声明 `storage.volumeRefs: ["paseo"]`（`G13`）。
- **统一修复点**：
  - `plugins/ao-vis/internal/server/server.go` 在显式卷根存在时短路默认宿主搜索，配 `server_test.go` 回归测试；
  - `ao-vis` 端口迁至未占用的 `18112`（保留 `orca` 的 `18105`），补齐 `storage.volumeRefs: ["paseo"]`，并在远端节点重新编译校验二进制。
- **固化门禁（已接入并验证）**：
  - `scripts/verify-ui-and-agent-contracts.mjs`（仓库级 `G3` / `G8` / `G13` 门禁）+ `go test -count=1 ./...`。

### 根因 C3：容器内多静态目录热更与真机验收状态污染
- **症状**：容器内存在 `/app/wwwroot` 与 `/app/data/runtime/current/{,bin/}wwwroot` 多路径，单点覆盖易导致线上未生效；真机验收直接修改业务插件状态易留下脏数据。
- **统一修复点**：热更前先 `realpath` 去重核对并备份，更新后用线上 HTTP SHA256 比对确认；真机验收选用已停止的测试插件执行闭环操作并在 `finally` 还原原状态。

---

## 五、现有基础设施复用与业界方案对比

| 维度 | 当前采用方案（复用现有设施） | 业界主流替代方案 | 选型结论 |
|---|---|---|---|
| **前端架构与状态门禁** | 复用零依赖 `frontend-gate.cjs` + Node 原生 `--test` | ESLint 自定义 AST 规则 / TypeScript 严格类型检查 | LWT 前端采用零构建 Vanilla ESM，复用 `frontend-gate.cjs` 零新增依赖、秒级执行，性价比最高。 |
| **跨插件契约治理** | 复用 `scripts/verify-ui-and-agent-contracts.mjs`（统一扫描全仓 `plugin.json` 与源码） | OpenAPI / JSON Schema 独立校验器 + Semgrep | 现有脚本已覆盖 G3/G8/G13 全仓巡检，直接复用避免多套门禁割裂；未来插件数 >20 时可考虑引入 JSON Schema 统一校验 `plugin.json`。 |
| **真机回归验收** | 复用容器内置 Chromium + `playwright-core` | Cypress / 独立 Selenium Grid | 无需额外常驻服务，直接在目标节点内网闭环验证，零外部依赖。 |
