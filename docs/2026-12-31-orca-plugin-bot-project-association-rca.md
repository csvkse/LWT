# Orca 插件添加 Bot 后关联项目显示“不存在项目”根因分析与解决方案

> **日期**：2026-12-31
> **适用对象**：LWT `plugins/orca`（Orca v1.4.315 无头服务端 + 同源子路径 Web 客户端）
> **结论定性**：**上游 Orca v1.4.315 浏览器 Web 客户端自身缺陷**（`window.api.projects` 未实现 + Fallback Proxy 静默返回空数组 + `pairedWeb` 模式下 `hostId` 在 `'local'` 与 `'runtime:<environmentId>'` 之间分裂），**非 LWT 反代 / 路径重写 / 鉴权 / 数据目录隔离问题**。但可通过 LWT `plugins/orca/lib/web-proxy.js` 的 `__lwt_shim.js` 在插件层零侵入热更止血。

---

## 1. 问题现象

用户在 LWT 的 Orca 插件 Web 界面（`/plugins/orca/web/web-index.html`）中已成功创建项目（实机数据库确认存在项目 `test1`），但在添加/配置机器人（Bot）并尝试将 Bot 关联到项目时，界面显示 **“此主机上没有项目”**（英文：`No projects on this host` / `Add a project or leave this bot standalone.`）或下拉框中仅见 `无（独立）`，无法选择已存在的项目。

---

## 2. 排查过程与实证

### 2.1 LWT 插件层与反代链路核查（排除插件底座缺陷）

已逐一核查 `plugins/orca/` 全部核心代码及运行态进程，确认 **LWT 插件层无异常**：

| 检查维度 | 核查文件与行号 | 实证结果 |
| :--- | :--- | :--- |
| **Ingress 与端口配置** | [`plugins/orca/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/plugin.json#L16-L61) | 控制面 `18105`，`orcad` 监听 `18106`，`subpath_proxy` + `platform_session` 配置规范。 |
| **子路径反代与 WS 代理** | [`plugins/orca/lib/web-proxy.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/web-proxy.js#L52-L115), [`web-proxy.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/web-proxy.js#L261-L306) | `__lwt_shim.js` 仅重写 `#pairing=` 端点为同源 `ws(s)://<host>/plugins/orca/web` 并做 WS URL 兜底；`handleUpgrade` 透传原始 TCP 流并规整 `Host`/`Origin` 为 `127.0.0.1:18106`，**不修改任何 E2EE-v2 JSON-RPC 帧**。 |
| **数据目录与环境变量隔离** | [`plugins/orca/lib/orca.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/orca.js#L283-L300), [`plugins/orca/lib/installer.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/installer.js#L76-L88), [`plugins/orca/lib/runtime.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/runtime.js#L27-L41) | `orcad` 进程与 `/usr/local/sbin/orca-ide` CLI shim 使用完全一致的 `ORCA_USER_DATA=/app/data/plugins_data/volumes/orca/data` 与 `HOME=/app/data/plugins_data/volumes/orca/home`，不存在 Web 与 CLI/Bot 读取不同数据目录的割裂。 |
| **桥接与引导脚本** | [`plugins/orca/lib/bridge.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/bridge.js), [`plugins/orca/lib/config.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/config.js), [`plugins/orca/hooks/boot.sh`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/hooks/boot.sh) | 均仅负责进程守护与控制面接口，不参与 Orca 业务 RPC 路由。 |

### 2.2 运行态 `orcad` 与数据库只读探测（确认服务端数据完整）

在本地运行中的 Orca v1.4.315 实例（`orcad` PID `457617`，端口 `127.0.0.1:18106`）执行只读探测：

1. **CLI 状态与能力集**（`orca-ide status --json`）：
   - `runtime.state = "ready"`，`appVersion = "1.4.315"`。
   - `runtime.capabilities`（共 478 项）明确包含 `project-host-setup.v1`、`project-host-setup.folder-link.v2`、`bots.create.v1`、`bots.project-binding.v1`。
2. **CLI 仓库与 Bot 列表**（`orca-ide repo list --json` / `orca-ide bot list --json`）：
   - 存在 1 个项目/文件夹：`test1`（`id: "6e65ec72-37b3-4c43-8152-12af89089805"`，`path: "/data/lwt/works/LinuxWork/test1"`，`kind: "folder"`）。
   - 存在 1 个 Bot：`ALL`（`id: "56b8c2b7-a52e-4f07-a95e-be7317366865"`，`agent: "antigravity"`，`linked: []`）。
3. **SQLite 持久化状态**（`/app/data/plugins_data/volumes/orca/data/profiles/local-default/profile-state.db`，表 `profile_state_documents`）：
   - `projects` 域存在记录：
     ```json
     [{"id":"repo:6e65ec72-37b3-4c43-8152-12af89089805","displayName":"test1","kind":"folder","sourceRepoIds":["6e65ec72-37b3-4c43-8152-12af89089805"]}]
     ```
   - `projectHostSetups` 域存在记录：
     ```json
     [{"id":"6e65ec72-37b3-4c43-8152-12af89089805","projectId":"repo:6e65ec72-37b3-4c43-8152-12af89089805","hostId":"local","repoId":"6e65ec72-37b3-4c43-8152-12af89089805","path":"/data/lwt/works/LinuxWork/test1","displayName":"test1","kind":"folder","setupState":"ready"}]
     ```
   - `bots` 域存在记录：`ALL`（`hostId: "local"`，未设置 `projectId`）。
4. **`orcad-server.js` RPC 处理器确认**：
   - `/app/data/plugins_data/volumes/orca/runtime/current/orcad/orcad-server.js`（偏移 `23918052` / `23918743` / `23123135`）完整实现了 `project.list`、`projectHostSetup.list`、`bots.update` 与 `bots.skillProjects.scan`。

> **阶段结论**：`orcad` 后端数据库与 RPC 均正常，项目 `test1` 确实已持久化，问题出在**浏览器 Web 客户端前端逻辑**。

---

## 3. 根本原因分析（上游 Orca Web 客户端双重缺陷）

对 `/app/data/plugins_data/volumes/orca/runtime/current/web-client/assets/` 下的构建产物进行调用链追踪，定位到两个叠加触发的缺陷：

### 缺陷 A：`web-DKg2UHqW.js` 未实现 `window.api.projects`，且 Fallback Proxy 静默返回空数组

1. **Web Preload 遗漏 `projects` 命名空间**：
   - 在 `web-DKg2UHqW.js`（偏移 `159208`，函数 `Yu()`）中，Orca Web 客户端实现了 `repos: Ic()`、`worktrees: Ku()`、`runtimeEnvironments: $c()` 等接口，但**完全未实现 `window.api.projects`**（全文件搜索 `\bprojects\b` 仅出现 1 次，位于 `orcaProfiles.findProjectProfiles`）。
2. **Fallback Proxy 吞掉了 `projects_api_unavailable` 异常并阻断了回退逻辑**：
   - `Ju()` 将 `window.api` 包装在递归 Proxy `ns(Yu(), [])` 中（`web-DKg2UHqW.js` 偏移 `63920` / `64343`）：
     ```js
     // web-DKg2UHqW.js @ 63920, 64343
     function ns(e, t) {
       return new Proxy(e, {
         get(e, n, r) {
           if (n in e) { ... }
           return rs([...t, String(n)]);
         }
       });
     }
     function os(e, t) {
       let n = e.at(-1) ?? "";
       if (n.startsWith("list") || n.startsWith("detect")) return Promise.resolve([]);
       ...
     }
     ```
   - 当 `client-B52XOnPb.js` 的 `C4t(e, t)`（偏移 `1523837`）在 `e.kind === 'local'` 分支请求项目列表时：
     ```js
     // client-B52XOnPb.js @ 1523837
     async function C4t(e, t) {
       try {
         if (e.kind === "local") {
           let t = window.api.projects;
           if (!t?.list || !t.listHostSetups) throw Error("projects_api_unavailable");
           return m4t(e, await t.list(), await t.listHostSetups());
         }
         ...
       } catch { return null; }
     }
     ```
   - 由于 Proxy 使 `t?.list` 与 `t.listHostSetups` 均为 truthy 函数，**不会抛出 `projects_api_unavailable`**，而是输出控制台警告 `[web] window.api.projects.list has no web implementation; returning a default result.` 并返回 **`{ projects: [], setups: [] }`**（非 `null`），导致 `sD()`（偏移 `1541514`）中的 `s ?? DE(c)` 回退派生逻辑失效。

### 缺陷 B：`pairedWeb` 模式下 `hostId` 身份分裂（`'local'` vs `'runtime:<environmentId>'`）

即使后续远端目录刷新（`uE`）通过 `runtimeEnvironments` 通道拉到了项目数据，**宿主标识不一致**仍会直接导致 Bot 关联项目弹窗判定“无项目”：

1. **项目与仓库被标记为 `'runtime:<environmentId>'`**：
   - `web-DKg2UHqW.js` 中 `Ic().list()`（偏移 `106376`）调用 `U('repo.list')`（偏移 `17902`），给每个返回的 repo 注入 `executionHostId: "runtime:<environmentId>"`。
   - `fetchReposForAllHosts`（`client-B52XOnPb.js` 偏移 `1565716`）首阶段执行 `sD({ kind: 'local' })`（`hostId = 'local'`）时，`UE` → `$4t`（偏移 `1530819`–`1532224`）按 `e.hostId === 'local' || ssh` 过滤，将所有 `executionHostId = "runtime:<environmentId>"` 的派生项目与 setup 全部丢弃，得到 `store.projects = []`。
   - 即使后续 `uE` 以 `{ kind: 'environment', environmentId }` 拉取 `project.list` / `projectHostSetup.list`，`m4t` → `u4t`（偏移 `1520725`）也会把 `projectHostSetups` 的 `hostId` 从 `"local"` 改写为 **`"runtime:<environmentId>"`**。
2. **Bot 关联项目组件在 Web 客户端强制使用 `hostId = 'local'` 过滤**：
   - `use-new-bot-generate-face-hehwOHvv.js`（偏移 `3800`）中的默认宿主选择函数 `qe()` 对浏览器配对客户端硬编码返回 `local`：
     ```js
     // use-new-bot-generate-face-hehwOHvv.js @ 3800
     var Ke = { hostId: "local", unavailable: null };
     function qe(e) {
       if (e.pairedWeb) return Ke;
       ...
     }
     ```
   - Bot 关联项目选择器 `bot-share-received-Do8PqgaL.js`（函数 `I(e)` 与 `B(e)`）按当前 `hostId` 过滤 `store.projects`：
     ```js
     // bot-share-received-Do8PqgaL.js
     function I(hostId) {
       // VE(project, projectHostSetups, repos) 返回该项目所属 hostId 集合
       return projects.filter(p => VE(p, projectHostSetups, repos).has(hostId)).sort(L);
     }
     ```
   - 此时 `VE(...)` 返回 `Set { "runtime:<environmentId>" }`，而传入的 `hostId` 为 `"local"`，`Set.has("local")` 恒为 **`false`**！
   - 于是 `u.length === 0`，UI 渲染 `bots.new.noProjectsOnHost`（中文 locale `zh-CQ_69lLT.json`：**“此主机上没有项目”**）与 `bots.new.addOrStandalone`（**“添加项目，或让此 bot 保持独立。”**）。

### 附带发现（次要环境问题）

检查 `/app/data/plugins_data/volumes/orca/data/logs/orcad.trace.ndjson` 发现，用户在 `/app/data/plugins_data/volumes/orca/home/orca/projects/test1` 尝试新建 Git 项目时，`git init` 成功，但紧接着 `git commit --allow-empty` 失败（`cause: "Git command failed"`）。核查确认 `/app/data/plugins_data/volumes/orca/home/.gitconfig` 不存在（缺少 `user.name`/`user.email`）。随后用户改用普通文件夹方式添加了 `/data/lwt/works/LinuxWork/test1`（`kind: "folder"`）。该问题虽非“Bot 关联项目显示不存在项目”的直接根因，但会导致在 Orca Web UI 中“新建 Git 项目”失败，建议一并改善。

---

## 4. 影响范围

| 入口 / 页面 | 组件与读取逻辑 | 影响情况 |
| :--- | :--- | :--- |
| **新建 Bot / 关联项目弹窗**（`Link to a project`） | `NewBotDialog-B0PoKH0X.js` → `bot-share-received-Do8PqgaL.js` (`I("local")`) | **必现**：`VE(...).has("local")` 恒为 `false`，始终显示“此主机上没有项目”。 |
| **Bot 设置 → 项目下拉框**（`Project`） | `BotSettingsView-CzjInorw.js` (`La`, 偏移 `48033`，读 `r("projects")`) | **条件触发**：在初始加载（`remoteHosts: 'skip'`）或远端环境未完成同步时 `store.projects` 为空，仅显示 `无（独立）`；远端同步完成后可见（因 `La` 未按 `hostId` 过滤）。 |
| **Bot 设置 → 技能 → 关联项目** | `BotSettingsView-CzjInorw.js` (`go`/`mo`, 偏移 `79000–82000`，读 `repos`) | **不受上述 `hostId` 过滤阻塞**（直接读 `repos` 并调 `bots.skillProjects.scan`），但仅关联技能而非绑定 Bot 主项目上下文（`bot.projectId`）。 |
| **Orca 桌面客户端（Electron）** | 具备原生 IPC `window.api.projects` | **不受影响**。 |

---

## 5. 解决方案

### 方案一：LWT 插件层热更止血（推荐，立即可落地、零上游 fork）

利用 `plugins/orca/lib/web-proxy.js` 已在 `<head>` 顶部同步注入 `__lwt_shim.js`（执行早于 `<script type="module" src="./assets/web-DKg2UHqW.js">`）的机制，拦截 `window.api` 赋值并在检测到上游未实现 `projects` 时，通过已有的 `window.api.runtimeEnvironments.call` 透明补齐 `window.api.projects`：

- **修改目标**：[`plugins/orca/lib/web-proxy.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/web-proxy.js#L35-L115) 中的 `buildShimScript(servePort)`。
- **核心实现思路**（在 `buildShimScript` 末尾追加，注意模板字符串正则/反斜杠转义规范）：

```js
  // Polyfill missing window.api.projects in Orca Web Client (v1.4.315)
  // so C4t({ kind: 'local' }) receives real projects & hostSetups with hostId='local'.
  try {
    var _rawApi;
    function wrapOrcaApi(api) {
      if (!api || typeof api !== 'object' || api.__lwtProjectsPatched) return api;
      var callActive = function (method, params) {
        return api.runtimeEnvironments.list().then(function (envs) {
          var env = Array.isArray(envs) && envs[0];
          if (!env || !env.id) return null;
          return api.runtimeEnvironments.call({
            selector: env.id,
            method: method,
            params: params
          });
        });
      };
      var projectsShim = {
        list: function (params) {
          return callActive('project.list', params).then(function (res) {
            return (res && res.ok && res.result && Array.isArray(res.result.projects))
              ? res.result.projects : [];
          }).catch(function () { return []; });
        },
        listHostSetups: function () {
          return callActive('projectHostSetup.list').then(function (res) {
            return (res && res.ok && res.result && Array.isArray(res.result.setups))
              ? res.result.setups : [];
          }).catch(function () { return []; });
        },
        update: function (params) {
          return callActive('project.update', params).then(function (res) {
            return res && res.ok ? res.result : null;
          });
        }
      };
      return new Proxy(api, {
        get: function (target, prop, receiver) {
          if (prop === '__lwtProjectsPatched') return true;
          if (prop === 'projects') return projectsShim;
          return Reflect.get(target, prop, receiver);
        }
      });
    }
    Object.defineProperty(window, 'api', {
      configurable: true,
      enumerable: true,
      get: function () { return _rawApi; },
      set: function (val) { _rawApi = wrapOrcaApi(val); }
    });
  } catch (err) { /* ignore */ }
```

- **生效机制**：
  1. `C4t({ kind: 'local' })` 调用 `window.api.projects.list()` 与 `window.api.projects.listHostSetups()`，通过 `runtimeEnvironments.call` 从 `orcad` 获取真实 `projects` 与 `setups`（`orcad` 返回的 `setup.hostId` 原生为 `'local'`）。
  2. `UE(..., hostId: 'local')` 保留 `hostId: 'local'` 的项目与 setup，不再被 `$4t` 丢弃。
  3. `NewBotDialog`（`I('local')`）中 `VE(project, setups, repos).has('local')` 变为 `true`，已创建项目立即出现在“关联到项目”列表中；`BotSettingsView` → `Project` 下拉框也同步立即可见。
  4. **升级安全性**：需在 `wrapOrcaApi` 中可进一步探测 `target.projects` 是否为上游原生实现（非 Fallback Proxy）以实现上游修复后自动退让。
- **部署方式**：遵循 LWT 插件热更铁律，修改后仅执行插件热更新（`-HotUpdatePlugin orca`，5–8 秒，零容器停机），严禁重建容器。

### 方案二：上游 Orca 根治（长期）

向 `stablyai/orca` 反馈并提交修复：
1. 在 Web preload（`web-DKg2UHqW.js` 对应源码 `Yu()`）中正式实现 `projects` API 切片（与 `repos: Ic()` 对齐，转发 `project.list`、`projectHostSetup.list`、`project.update` 等 RPC）。
2. 在 `pairedWeb` 模式下统一 `qe()` 与 `repos`/`projectHostSetups` 的 `hostId` 约定，避免 Bot 端用 `'local'`、项目端用 `'runtime:<envId>'`。

### 方案三：当前立即可用的临时规避操作（无需改代码）

在应用方案一之前，用户可通过以下方式临时绕过：
1. **通过「Bot 设置 → 项目」关联**：打开已创建的 Bot → 进入「Bot 设置」→ 找到「项目（Project）」下拉框（`La` 组件读取全量 `store.projects` 而不按 `hostId === 'local'` 过滤）；若远端环境目录同步已完成，可直接在此下拉框选中 `test1`。
2. **仅关联项目技能**：进入「Bot 设置 → 技能 → 关联项目」（该入口直接读取 `repos` 列表，不受 `projects` 缺失影响）。
3. **通过桌面端 Orca 配对**：使用 Orca 桌面客户端连接 LWT 生成的 Pairing URL（桌面端具备原生 `window.api.projects` IPC）。

### 附带改善：补齐 `orcaHome/.gitconfig`

在 [`plugins/orca/lib/orca.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/orca/lib/orca.js#L283-L300) `buildEnv()` 中，若 `path.join(home, '.gitconfig')` 不存在，可从宿主机 `/root/.gitconfig` 同步或写入默认 `user.name`/`user.email`，避免在 Orca Web UI 新建 Git 项目时 `git commit --allow-empty` 失败。

---

## 6. 验证清单（待实施修复后执行）

1. **静态单测与契约门禁**：
   - 运行 `node --test tests/frontend/orca-plugin-contract.test.mjs`，确认 `ORCA-05`（`node:vm` 执行 `__lwt_shim.js`）无语法错误，并补充测试用例验证 `window.api.projects.list()` / `listHostSetups()` 正确代理至 `runtimeEnvironments.call`。
   - 运行 `node scripts/verify-ui-and-agent-contracts.mjs`。
2. **插件热更新部署**：
   - 使用插件热更新同步 `plugins/orca/lib/web-proxy.js` 至运行容器并重启 `orca` 插件，核对容器内 `web-proxy.js` SHA-256。
3. **浏览器实机端到端验收（CDP / 真机浏览器）**：
   - 打开 `/plugins/orca/web/web-index.html`，确认 Console 无 `[web] window.api.projects.list has no web implementation` 警告，无 `pageerror`。
   - 打开「新建 Bot」弹窗 → 点击「关联到项目（Link to a project）」，确认显示已创建项目 `test1` 而非“此主机上没有项目”。
   - 打开已有 Bot `ALL` → 「Bot 设置」→ 「项目」下拉框，选择 `test1` 并保存，刷新页面后执行只读检查确认 `profile-state.db` 中 `bots` 记录已持久化 `projectId: "repo:6e65ec72-37b3-4c43-8152-12af89089805"`。
   - **当前待实机验证项**：本次调研为纯只读分析，未向线上 `orcad` 配对新浏览器会话，上述前端 shim 拦截后的实机 UI 渲染效果需在应用方案一热更后通过浏览器实测闭环确认。
