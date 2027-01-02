# LWT 插件运行时版本管理平台化架构与落地方案

> **文档状态**：可行性调研与实施架构方案（Architecture & Implementation Plan）
> **适用范围**：LWT 内置受管运行时插件（`dsh`、`cloudcli`、`orca`、`paseo`、`web-vscode`）、共享底座 `plugins/_runtime/lib/`、后端 Manifest v3 契约与前端插件中心（`#/plugins`）
> **前置调研依据**：[`scratch/plugin-versioning-research.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/scratch/plugin-versioning-research.md) 与仓库实测源码核验
> **设计原则**：零外部依赖原生 Node 底座、零新增 C# 代理控制器（复用 `/_control` YARP 通道）、未发布功能零历史兼容包袱（不引入多套旧字段探测与双轨回退壳）

---

## 1. 背景与根因分析

### 1.1 切入点：`dsh` 写死 `0.2.2-rc.5` 暴露的系统性漂移

在 `plugins/dsh` 迭代过程中，为了解决上游 `@deepseek-ai/dsh` 快速发版导致旧版不可用的问题，开发者在 `plugins/dsh/lib/config.js:83` 将默认版本改为 `'latest'`，并在 `lib/installer.js` / `lib/bridge.js` / `ui/index.html` 中先行补齐了 npm 版本拉取、缓存与本地切换能力。然而实测核验发现：

1. **清单与代码默认值漂移**：[`plugins/dsh/plugin.json`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/dsh/plugin.json#L195) 第 195 行仍硬编码 `"default": "0.2.2-rc.5"`，与 [`plugins/dsh/lib/config.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/dsh/lib/config.js#L83) 的 `dshVersion: 'latest'` 产生分裂；同时 `interface.services.dsh-bridge.operations` 漏声明 `versions` 与 `versions/activate`。
2. **同类插件全员硬编码**：其余 4 个受管运行时插件在 `plugin.json` 与 `lib/config.js` 中全部写死了静态版本号（`cloudcli`: `1.37.13`、`orca`: `1.4.315`、`paseo`: `0.21.3`、`web-vscode`: `0.0.45`），上游每发布一次重要修复，都必须改源码并重新热更插件包才能跟进。
3. **局部补丁无法规模化**：`dsh` 仅在单插件内补齐了 npm 版本管理，不仅无法复用到 GitHub Release 源的 `orca`，还在并发互斥、重装当前活跃版本保护与前端状态刷新上留有高危隐患。

### 1.2 5 个内置运行时插件现状全景矩阵

| 维度 | `dsh` | `cloudcli` | `orca` | `paseo` | `web-vscode` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **托管目标软件** | `@deepseek-ai/dsh` | `@cloudcli-ai/cloudcli` | `stablyai/orca` (`orcad` + `web-client`) | `@getpaseo/cli` | `coderaft` (VS Code Server) |
| **包来源** | npm（默认 `registry.npmmirror.com`） | npm（默认 `registry.npmmirror.com` + `binaryMirrors`） | GitHub Release（`orca-server-linux-<arch>.tar.gz` + 可选 `.deb` 抽取 `web-client`） | npm（默认 `registry.npmmirror.com` + `binaryMirrors`） | npm（默认 `registry.npmmirror.com`） |
| **Node 运行时要求** | Node 24（默认 `24.24.0`，最低 24.9+） | Node 22（默认 `22.24.0`，卷内受管优先） | `orcad` 自带独立 Node（仅 glibc，musl 拒装）；桥接用系统/受管 Node | Node 22（默认 `22.24.0`，卷内受管优先） | Node 24（默认 `24.24.0`，系统/受管优先） |
| **当前默认版本配置** | `config.js`: `'latest'`<br>`plugin.json`: **`'0.2.2-rc.5'`**（漂移） | `config.js` & `plugin.json`: `'1.37.13'` | `config.js` & `plugin.json`: `'1.4.315'` | `config.js` & `plugin.json`: `'0.21.3'` | `config.js` & `plugin.json`: `'0.0.45'` |
| **`POST /install` 传参覆盖** | 支持 `{ version }`（支持 `latest`/`auto`/dist-tag/semver） | **不支持**（固定读 `config.cloudcliVersion`） | 支持 `{ version, includeWebClient }`（仅精确版本号，去 `v` 前缀） | **不支持**（固定读 `config.paseoVersion`） | 间接支持（非空 body 先 `saveConfig(patch)` 再安装） |
| **版本查询 / 本地切换 API** | `GET /versions`（60s 缓存）<br>`POST /versions/activate` | 无 | 无 | 无 | 无 |
| **目录布局与 `current` 软链** | `runtime/versions/<ver>`<br>`runtime/current -> versions/<ver>` | 同左 | 同左（先暂存 `tmp-*` 再 `renameSync`） | 同左 | 同左（封装名 `switchCurrent`） |
| **旧版本清理策略** | 自实现 `pruneExcessVersions`：按 `mtimeMs` 保留最近 **5** 版（单版 ~1.3GB，上限可达 ~6.5GB） | 共享 `rt.pruneVersions(ver)`：**仅保留 1 版**（无回滚余地） | **从未清理**（历史版本无限累积） | 共享 `rt.pruneVersions(ver)`：**仅保留 1 版** | 共享 `rt.pruneVersions(ver)`：**仅保留 1 版** |
| **安装/升级后重启衔接** | `running` → `restart()`；`stopped` → **不自动启动** | `autoStart` → `start()`；**运行中升级不重启**（`start()` 返回 `alreadyRunning`） | `running` → `restart()`；否则 `autoStart` → `start()`（最完整） | `autoStart` → `start()`；**运行中升级不重启** | `autoStart`（默认 `false`）→ `start()`；**运行中升级不重启** |
| **原生模块 / 特殊后置动作** | Alpine(musl) 删 `prebuilds/linux-*` 并 `node-gyp rebuild` `node-pty` | musl 替换 `pty.node`；校验修复内置 agents 并发布 shim | 强校验 glibc；`dpkg-deb -x` 提取 `web-client`；发布 `/usr/local/sbin/orca-ide` shim | musl 替换 `pty.node`（含 `@getpaseo/server` 嵌套目录）；发布 `/usr/local/sbin/paseo` shim | musl 删 `prebuilds/linux-*` 并 `npm rebuild node-pty --build-from-source` |
| **安装任务成功终态** | `succeeded` | `succeeded` | `succeeded` | `succeeded` | **`completed`**（其余 4 个均为 `succeeded`） |

### 1.3 六大共性根因与 `dsh` 先行实现复盘

1. **硬编码版本与配置/清单漂移**：版本默认值分散在 `plugin.json` 与 `lib/config.js` 两处，缺乏静态门禁约束，极易出现 `dsh` 式的 `0.2.2-rc.5` 残留。
2. **版本源强耦合，缺少多源抽象**：`dsh` 直接在 `installer.js` 内硬编码 `fetchRegistryVersions`（仅 npm），无法复用至 GitHub Release 类型的 `orca`。
3. **高危覆盖破坏可回滚性**：[`plugins/dsh/lib/installer.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/dsh/lib/installer.js#L206) 在安装前直接 `fs.rmSync(versionRoot, { recursive: true, force: true })`；一旦目标版本等于当前活跃版本（如重复点击安装或 `latest` 解析到当前版本），中途失败后 `catch` 再次删除 `versionRoot`，直接导致 `runtime/current` 软链悬空、现网服务宕机。
4. **并发与生命周期治理分裂**：
   - `dsh` 的 `POST /versions/activate` 未检查 `jobs.active`，安装期间切换会与安装收尾的 `activateVersion` / `pruneExcessVersions` 发生竞态；
   - `cloudcli`、`paseo`、`web-vscode` 升级后仅调用 `supervisor.start()`，而 [`plugins/_runtime/lib/supervisor.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/_runtime/lib/supervisor.js#L118-L120) 对存活进程直接返回 `{ ok: true, alreadyRunning: true }`，导致升级后旧进程仍在运行、新版本未生效；
   - `web-vscode` 任务成功终态为 `'completed'`，其余 4 个为 `'succeeded'`，阻碍平台统一轮询组件复用。
5. **配置中心与真实安装态割裂**：平台 `PluginConfigDrawer.js` 会把 `configSchema` 里的 `*Version` 字段渲染为普通文本输入框，用户修改保存后仅写入 `config.json`，并不会触发 `POST /install` 或切链，造成强烈误导。
6. **前端重复造轮子与空间不可见**：若每个插件都在各自 `ui/index.html` 手写版本下拉、刷新、切换与清理逻辑，会产生 5 份高重复且体验不一致的代码（例如 `dsh` 的 `ui/index.html` 存在已安装版本在两个 `<optgroup>` 重复出现、安装完成后未重绘 `[当前]` 标记、缺少单版本占用体积与按需删除等问题）。

> [!IMPORTANT]
> **零兼容包袱原则（未发布功能）**：本方案属于新建立的平台级版本管理契约，针对 `versioning` 节点、`/versions*` 路由与统一终态 `succeeded`，**直接采用单一标准契约**，不为历史过渡形态引入多字段探测壳、双终态兼容分支或旧接口垫片；`web-vscode` 在迁移阶段直接将任务成功终态收敛为 `succeeded`。

---

## 2. 总体架构设计

### 2.1 分层设计哲学与平台最小侵入边界

本架构采用 **“底座标准化（第 1 层）+ 平台声明式集成（第 2 层）”** 的双层解耦模型，充分利用 LWT 既有基础设施：

- **复用 YARP `/_control` 控制面通道**：5 个插件的 `plugin.json` 均已启用 `ingress.controlPlane`（`prefix: "/_control"`、`stripControlPrefix: true`、`auth: "platform_session"`），且均声明了非空的 `ingress.routes`（满足 `ReactiveIngressRoutingTable` 注册前置条件）。浏览器携平台 HttpOnly Cookie 可直接同源访问 `/plugins/{id}/_control/versions*`，由 `PluginIngressMiddleware.TryForwardControlPlaneAsync`（Step 1.5，优先于数据面 `subpath_proxy` / `Prefix /` 路由仲裁）自动鉴权、剥离入站伪造 `X-LWT-*` 头并注入 `X-LWT-Internal-Secret`。桥接侧统一保持 `createAuthorizer({ allowLegacyJwtFallback: false })`，严禁未验签 JWT 兜底。**因此宿主 C# `PluginsController` 无需新增任何版本转发 Controller 接口**。
- **零外部依赖共享底座**：所有版本拉取、标签解析、缓存、原子替换、路由工厂均沉淀在 `plugins/_runtime/lib/`（仅使用 Node.js 内置模块与系统 `curl` 代理兜底），继续保持 `API_VERSION = 1` 与零 `npm install` 启动开销。
- **按需懒加载防 N+1 风暴**：前端插件中心仅在用户打开具体插件的 `PluginInspectorSheet.js` 且插件处于运行态（`state === 2`）时才按需请求 `/_control/versions`，绝不在 `PluginsView.js` 列表页批量轮询远端 registry 或 GitHub API。

### 2.2 总体架构图

```mermaid
flowchart TD
    subgraph L2["第 2 层：LWT 平台层（Manifest v3 契约 + 插件中心统一 UI）"]
        UI_SHEET["PluginInspectorSheet.js<br/>（条件渲染版本面板 / 按需懒加载）"]
        UI_VER["PluginVersionPanel.js<br/>（统一版本管理 UI 组件）"]
        UI_CFG["PluginConfigDrawer.js<br/>（x-version-managed 只读跳转提示）"]
        MANIFEST["PluginManifest.Versioning<br/>（PluginModels.cs + Native AOT JsonContext）"]
        YARP["宿主 YARP Ingress<br/>（/plugins/{id}/_control/* 鉴权 + 注入 X-LWT-Internal-Secret）"]
    end

    subgraph L1["第 1 层：plugins/_runtime/lib/ 共享底座（零外部依赖）"]
        ROUTES["versions.js :: createVersionRoutes<br/>（GET /versions · POST /versions/activate · POST /install · DELETE /versions/:ver）"]
        CACHE["60s TTL 内存缓存 + 超时降级<br/>（支持 ?refresh=1 与源变更失效）"]
        LOCK["写操作互斥守卫<br/>（jobs.active + 并发锁 + 路径/URL 校验）"]
        NODECHK["Node 引擎前置检查器<br/>（engines.node semver 校验与告警）"]
        ADAPTER_NPM["NpmRegistryAdapter<br/>（dist-tags: latest/next/alpha/auto）"]
        ADAPTER_GH["GithubReleaseAdapter<br/>（Releases API + ETag + v 前缀归一）"]
        RT["runtime.js 增强原语<br/>（commitVersionTree · activateVersion · pruneExcessVersions · removeVersion）"]
        SUP["reconcileSupervisorAfterChange<br/>（running→restart · stopped&autoStart→start）"]
    end

    subgraph VOL["插件持久卷（LWT_VOLUME_DIR/runtime/）"]
        STAGE[".staging/<ver>-<pid>-<ts>/"]
        VERS["versions/<exact-ver>/"]
        CUR["current -> versions/<exact-ver>"]
        STATE["state.json / jobs.json"]
    end

    UI_SHEET --> UI_VER
    UI_CFG -.跳转版本管理.-> UI_VER
    MANIFEST -->|透传 versioning 契约| UI_SHEET
    UI_VER -->|同源 fetch /plugins/{id}/_control/*| YARP
    YARP --> ROUTES
    ROUTES --> CACHE
    ROUTES --> LOCK
    LOCK --> NODECHK
    CACHE --> ADAPTER_NPM
    CACHE --> ADAPTER_GH
    ROUTES --> RT
    ROUTES --> SUP
    RT --> STAGE
    STAGE -->|校验通过原子替换| VERS
    VERS --> CUR
    RT --> STATE
```

### 2.3 版本安装与切换状态机

```mermaid
stateDiagram-v2
    [*] --> Idle

    Idle --> Resolving : "POST /install (获取写锁)"
    Idle --> Switching : "POST /versions/activate (获取写锁, 目标已安装)"
    Idle --> Pruning : "DELETE /versions/:ver (获取写锁, 非活跃版本)"

    Resolving --> PreflightCheck : "解析 latest/next/alpha/auto -> exactSemver"
    Resolving --> Failed : "Registry/GitHub 超时或标签不存在"

    PreflightCheck --> StagingInstall : "Node 引擎 & libc & URL 校验通过（或 force=true 告警放行）"
    PreflightCheck --> Failed : "Node 版本不足 / libc 不兼容 (422)"

    StagingInstall --> Verifying : "在 .staging/<ver>-<pid>-<ts> 完成下载/安装/musl 补丁"
    StagingInstall --> Failed : "下载/编译失败或超时 (清理 .staging)"

    Verifying --> Committing : "CLI --version / 探针验证通过"
    Verifying --> Failed : "探针校验失败 (清理 .staging, 不动 current)"

    Committing --> PostActivate : "commitVersionTree 原子替换 + activateVersion 原子切链 + pruneExcessVersions"
    Committing --> Rollback : "覆盖活跃版时替换异常"
    Rollback --> Failed : "恢复旧目录备份并保持 current 有效"

    Switching --> PostActivate : "activateVersion 原子切链 + invalidateCache"

    PostActivate --> Restarting : "执行插件 onActivated 钩子 (shim/agents)"
    Restarting --> Idle : "reconcileSupervisorAfterChange 完成, 释放写锁"

    Pruning --> Idle : "rmSync(nonActiveDir) + invalidateCache, 释放写锁"
    Failed --> Idle : "记录 jobs.json 终态 failed, 释放写锁"
```

---

### 2.4 第 1 层：`plugins/_runtime/lib/versions.js` 共享底座详细设计

#### 2.4.1 多源版本适配器（Adapter / Strategy 模式）

`plugins/_runtime/lib/versions.js` 定义统一的 `VersionProvider` 契约，将版本发现与标签解析从插件业务代码中彻底剥离：

```js
/**
 * @typedef {object} VersionCatalog
 * @property {string} provider          // 'npm' | 'github_release'
 * @property {string} packageName       // 如 '@deepseek-ai/dsh' 或 'stablyai/orca'
 * @property {string} source            // 规范化后的 registry / API base URL
 * @property {Record<string,string>} distTags // { latest, next, alpha, ... }
 * @property {string} latest            // 推荐最新版本（精确版本号）
 * @property {string[]} versions        // 按发布时间倒序排列的精确版本号列表
 * @property {Record<string, { enginesNode?: string, publishedAt?: string, prerelease?: boolean }>} [meta]
 * @property {string} fetchedAt         // ISO8601
 */
```

内置两种适配器，均支持自定义扩展：

1. **`createNpmVersionProvider({ packageName, getRegistry, timeoutMs = 15000, cacheTtlMs = 60000 })`**
   - 优先使用精简包元数据头 `Accept: application/vnd.npm.install-v1+json`（体积较完整 packument 缩小 10~50 倍，仍完整包含 `dist-tags`、`versions` 与 `versions[ver].engines.node`，彻底规避成熟包完整 JSON 超出 `10 MiB` 响应上限被误拒的风险），通过 `AbortSignal.timeout(timeoutMs)` 控制超时；仅在目标源不支持 abbreviated metadata 时回退 `Accept: application/json`。
   - 提取 `dist-tags`（完整保留 `latest`、`next`、`alpha`、`beta`、`rc` 等标签）与 `versions` 键集合。
   - **排序策略**：优先按 `meta.time[ver]` 毫秒时间戳倒序；缺失时间戳（如 abbreviated 响应）时回退**内置零依赖 Semver 降序比较器**（按 `major.minor.patch` 数值比较，且正式版 `1.0.0` 严格高于预发布版 `1.0.0-rc.5`，禁止使用会把 `1.0.0-rc.5` 排在 `1.0.0` 之前的 `localeCompare(..., { numeric: true })`）。
   - **引擎元数据采集**：顺带抽取 `meta.versions[ver]?.engines?.node` 存入 `catalog.meta[ver].enginesNode`，避免安装前置检查再发二次网络请求。
   - **标签解析规则 `resolveSpec(spec, catalog)`**：
     - 空值 / `'auto'` / `'latest'` → `catalog.distTags.latest || catalog.versions[0]`；
     - 命中 `catalog.distTags[spec]`（如 `next`、`alpha`）→ 对应精确版本号；
     - 符合 `isExactSemver(spec)` → 原样返回；
     - 其余非法值 → 抛出 `400` 校验错误。

2. **`createGithubReleaseProvider({ owner, repo, getApiBaseUrl, includePrerelease = false, timeoutMs = 15000, cacheTtlMs = 300000 })`**
   - 面向 `orca` 等 GitHub Release 分发软件，请求 `${apiBase}/repos/${owner}/${repo}/releases?per_page=30`。
   - **限流与缓存保护**：支持 `If-None-Match` / `ETag` 条件请求（304 不扣减匿名 60 req/h 配额），默认 TTL 提升至 `300000ms`（5 分钟），也支持 `?refresh=1` 强制刷新；若配置了可选 `GITHUB_TOKEN` 环境变量则自动附带 `Authorization: Bearer ...`（绝不写入日志或响应体）。收到 `403`（`X-RateLimit-Remaining: 0`）或 `429` 时，解析 `X-RateLimit-Reset` / `Retry-After` 写入内存冷却时间戳 `rateLimitedUntil`；冷却窗口内（除非 `GITHUB_TOKEN` 变更）即使是 `?refresh=1` 也直接短路返回 stale 缓存或离线降级载荷（附 `rateLimitedUntil`），避免反复撞墙延长封禁。
   - **版本号归一化**：自动剥离 `tag_name` 前导 `v`/`V`（如 `v1.4.315` → `1.4.315`），将首个非 prerelease 映射为 `distTags.latest`，首个 prerelease 映射为 `distTags.next`（若 `includePrerelease: true`）。
   - **与 `downloadBaseUrl` 协同**：支持镜像站下载基址与 GitHub API 目录解耦；若仅配置内网私有镜像且无法访问 GitHub API，自动走超时降级兜底，允许用户手动输入精确版本号安装或切换本地已有版本。

#### 2.4.2 60s 缓存、代理适配与超时降级策略

- **代理环境变量适配（补齐 Node 原生 `fetch` 短板）**：Node.js 内置 `fetch`（undici）在 Node 22 与默认启动参数下**不自动读取** `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`，会导致容器配置代理时 `npm`/`curl` 可通但 `GET /versions` 超时。`versions.js` 内置统一 `fetchJsonWithProxy(url, opts)`：
  - 未检测到代理环境变量、命中 `NO_PROXY` 或运行在已开启 `NODE_USE_ENV_PROXY=1` 的 Node 24+ 环境时，直接走原生 `fetch` + `AbortSignal.timeout` + 流式字节计数（上限 `10 MiB`）；
  - 检测到 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 且当前进程未启用 `NODE_USE_ENV_PROXY` 时，自动回落到容器内置 `curl`（`-fsSL --connect-timeout 10 --max-time <timeoutSec> --max-filesize 10485760 -D <headerFile>`，原生支持 HTTP/HTTPS/SOCKS5 代理与 `NO_PROXY`，且通过 `ETag`/`Retry-After` 响应头保持限流语义一致），全程零外部 npm 依赖。
- **缓存键**：以 `provider + packageName + normalizedSource` 为维度；一旦用户在配置中修改 `npmRegistry` 或 `downloadBaseUrl`，缓存立即判定失效并重新拉取。
- **并发防击穿（In-flight Coalescing）**：同一时刻多个前端标签页并发请求 `GET /versions` 时，共享同一个未决 Promise，防止瞬间放大上游请求。
- **超时与离线降级（Graceful Degradation）**：
  - **`GET /versions` 读路径**：若远端拉取超时、处于 `rateLimitedUntil` 冷却窗或返回非 2xx，优先返回内存中已过期的旧缓存（stale cache）并标记 `stale: true, degraded: true, warning: "..."`（HTTP `200`）；若无任何缓存可用，仍返回 HTTP `200`（带 `ok: true, remoteOk: false, degraded: true, remoteError: "..."`），**始终完整附带 `activeVersion`、`installed` 与 `installedDetails`**，确保离线或镜像故障时用户仍可秒级切换已安装的历史版本。
  - **`POST /install` 写路径**：若请求参数为精确 semver（如 `1.4.315`），**直接跳过远端目录查询**进入安装流程（保障内网私有镜像/离线包源可用）；若请求为 `latest` / `auto` / dist-tag 且远端目录不可达或限流，立即返回 `HTTP 503 Service Unavailable`（`code: "CATALOG_UNAVAILABLE"`），明确提示用户指定精确版本号或切换本地已安装版本。

#### 2.4.3 `runtime.js` 多版本保留与原子替换原语扩展

在 [`plugins/_runtime/lib/runtime.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/_runtime/lib/runtime.js) 中新增 5 个纯同步/原子原语（保持 `API_VERSION = 1` 向后兼容），同时增强 `listVersions()` 过滤隐藏目录与非法目录名：

1. **`commitVersionTree(stageDir, version)`（核心防毁原语）**
   - 校验 `isSafeVersionId(version)` 与 `fs.existsSync(stageDir)`，并强制 `stageDir` 位于同挂载点 `runtime/.staging/` 下（避免跨文件系统 `renameSync` 触发 `EXDEV`）；
   - 目标路径 `target = versionDir(version)`；
   - **若 `target` 已存在（含重装当前活跃版本场景）**：先将 `target` 原子改名移出 `versions/` 至 `runtime/.staging/bak-<ver>-<pid>-<ts>`（**严禁把 `.bak.*` 留在 `runtime/versions/` 内，否则会被 `listVersions()` 误识别为已安装版本**）→ `fs.renameSync(stageDir, target)`；若 `renameSync` 失败，则立即将备份目录还原回 `target` 后再抛错，**保证 `current` 软链指向的目录在任意时刻都不会悬空**；成功后返回 `{ backupDir }`，由调用方在 `onActivated` + `reconcileSupervisorAfterChange` 重启完成后再清理 `backupDir`（防止重装活跃版本时旧进程尚未退出前懒加载模块读盘失败）。
2. **`cleanupTransientDirs()`（启动期残余回收）**
   - 桥接启动时自动扫描并清理异常断电/OOM 遗留的 `runtime/.staging/*` 目录及 `runtime/current.*.tmp` 孤立软链，不触碰 `runtime/versions/*` 与 `runtime/current`。
3. **`pruneExcessVersions({ maxKeep = 5, keep = [] } = {})`**
   - 永不删除 `currentVersion()` 与 `keep` 白名单中的版本；
   - 其余已安装版本按目录 `mtimeMs` 倒序保留最新 `maxKeep - 1` 个，删除超出配额的旧目录并调用 `invalidateCache()`，返回被清理的版本号数组 `pruned`。
   - 各插件可按单版体积定制 `maxKeep`（例如 `dsh` 单版 ~1.3GB 建议默认 `maxKeep = 3`，其余插件默认 `maxKeep = 5`）。
4. **`removeVersion(version)`**
   - 校验 `isSafeVersionId(version)`；若 `version === currentVersion()` 抛出 `409 Conflict` 拒绝删除活跃版本；若目录不存在抛出 `404`；否则 `fs.rmSync(versionDir(version), { recursive: true, force: true })` 并刷新缓存。
5. **`listVersionDetails()`**
   - 基于 `listVersions()`（仅返回通过 `isSafeVersionId` 的目录，排除 `.` 开头隐藏项）结合 `fs.statSync().mtimeMs` 与已带 60s TTL 缓存的 `dirSize()`，返回 `[{ version, active, mtimeMs, sizeBytes }]`，供 UI 展示各版本磁盘占用与按需回收。

#### 2.4.4 标准控制面路由工厂 `createVersionRoutes(opts)`

插件只需在 `lib/bridge.js` 中调用一次 `createVersionRoutes(...)` 并将返回的路由表合并到 `routes` 与 `resolve`，即可获得完整、一致的版本管理控制面：

```js
const versionRoutes = versionsLib.createVersionRoutes({
  provider,                     // NpmRegistryAdapter 或 GithubReleaseAdapter
  runtime,                      // createRuntime() 实例
  jobs,                         // createJobRegistry() 实例
  supervisor,                   // createSupervisor() 实例
  getConfig: configStore.loadConfig,
  versionConfigKey: 'dshVersion',
  autoStartConfigKey: 'autoStartDsh', // 可选，缺省仅在 running 时 restart
  minNodeVersion: '24.9.0',     // 可选，前置引擎版本校验
  maxKeptVersions: 3,           // 可选，默认 5
  allowDeleteLocal: true,       // 启用 DELETE /versions/:version
  extraWriteGuard: () => ...,   // 可选，如 cloudcli 的 maintenance 锁
  installHandler: async (ctx) => { /* 插件仅实现下载/安装/musl补丁/探针校验，落盘至 ctx.stageDir */ },
  onActivated: async (version) => { /* 可选，如重发 CLI/Agent shim */ }
});
```

**统一 HTTP 契约一览**：

| 路由 | 方法 | 成功响应 | 典型错误码与语义 |
| :--- | :--- | :--- | :--- |
| `/versions` | `GET` | `200 { ok, provider, packageName, source, distTags, latest, versions, activeVersion, installed, installedDetails, nodeCompatibility, degraded, stale, remoteError }` | `500` 仅限内部异常；远端超时走 `200 + degraded: true` 保证离线可切换 |
| `/versions/activate` | `POST` | `200 { ok, activeVersion, installed, restartTriggered }` | `400` 缺少/非法版本号；`404` 未安装；`409` 安装/维护任务进行中禁止切换 |
| `/versions/:version` | `DELETE` | `200 { ok, removed, installed }` | `400` 非法版本号（单次 `decodeURIComponent` 前后均拒绝 `%2f`/`%5c`/`..`）；`404` 未安装；`409` 禁止删除活跃版本或安装中 |
| `/install` | `POST` | `202 { ok, jobId, requestedVersion, resolvedVersion }` | `400` 非法版本号/URL；`409` 已有安装或维护任务；`422` Node 引擎或 libc 不兼容（可 `force: true` 覆盖告警）；`503` 远端目录不可达/限流且请求为 `latest`/dist-tag（`code: "CATALOG_UNAVAILABLE"`） |
| `/install` | `GET` | `200 <latestJob \| { state: "idle" }>` | — |
| `/install/:id` | `GET` | `200 <job>` | `404` 未知 `jobId` |

**统一生命周期衔接助手 `reconcileSupervisorAfterChange(supervisor, { autoStart })`**：
- 若 `supervisor.state === 'running' || supervisor.state === 'starting' || supervisor.state === 'unhealthy'`（包含旧版本启动中或异常不健康、用户通过升级/切换修复的场景）→ 等待 `await supervisor.restart()` 完成并返回 `{ action: 'restart', triggered: true }`；
- 否则若 `autoStart === true` → 调用 `await supervisor.start()` 并返回 `{ action: 'start', triggered: true }`；
- 否则不启动，返回 `{ action: 'none', triggered: false }`。
- **锁持有边界**：`activeWriteOp` 写锁必须贯穿 `onActivated` 与 `reconcileSupervisorAfterChange` 完整生命周期后再于 `finally` 释放，禁止像原 `dsh/lib/bridge.js` 一样 fire-and-forget 触发 `restart()` 后立即释放锁；同时 `jobs.active` 统一消费 `_runtime/lib/jobs.js` 的 `jobs.active()` 方法（并做 `typeof jobs.active === 'function' ? jobs.active() : jobs.active` 防御归一化，避免与旧 `JobRegistry` 包装器属性形态冲突）。

---

### 2.5 第 2 层：LWT 平台 Manifest v3 契约与插件中心统一 UI

#### 2.5.1 Manifest v3 声明式契约（`PluginModels.cs`）

在 [`src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs) 的 `PluginManifest` 中新增单一强类型可选节点 `Versioning`，并在 [`PluginJsonContext.cs`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginJsonContext.cs) 显式补齐 `[JsonSerializable]` 注册（与 `PluginIngressConfig` 等嵌套契约保持一致，由 `PluginJsonContext` 与 `AppJsonSerializerContext` 源码生成，零 Native AOT 反射风险）。为避免与 `manifest.ingress.controlPlane.prefix` 形成双份配置漂移，**不在 `PluginVersioningSpec` 中重复声明 `ControlPlanePrefix`**（统一由 `manifest.ingress.controlPlane.prefix ?? "/_control"` 推导）；`Endpoints` 仅作可选覆盖字段，默认标准路径无需在 `plugin.json` 中重复书写：

```csharp
public sealed record PluginVersioningEndpoints
{
    public string List { get; init; } = "/versions";
    public string Activate { get; init; } = "/versions/activate";
    public string Install { get; init; } = "/install";
    public string InstallStatus { get; init; } = "/install";
    public string? DeleteLocal { get; init; } = "/versions/{version}";
}

public sealed record PluginVersioningCapabilities
{
    public bool RemoteCatalog { get; init; } = true;
    public bool SwitchLocal { get; init; } = true;
    public bool AutoLatest { get; init; } = true;
    public bool RemoveLocal { get; init; } = true;
}

public sealed record PluginVersioningSpec
{
    public bool Enabled { get; init; }
    public string Provider { get; init; } = "npm"; // "npm" | "github_release"
    public string Package { get; init; } = "";
    public string? VersionConfigKey { get; init; }
    public string? MinNodeVersion { get; init; }
    public int MaxKeptVersions { get; init; } = 5;
    public PluginVersioningEndpoints Endpoints { get; init; } = new();
    public PluginVersioningCapabilities Capabilities { get; init; } = new();
}
```

在 `PluginManifest` 中增加属性：
```csharp
public PluginVersioningSpec? Versioning { get; init; }
```

**`plugin.json` 标准精简声明示例（以 `dsh` 为例，`endpoints`/`capabilities` 使用默认标准契约可省略）**：
```json
"versioning": {
  "enabled": true,
  "provider": "npm",
  "package": "@deepseek-ai/dsh",
  "versionConfigKey": "dshVersion",
  "minNodeVersion": "24.9.0",
  "maxKeptVersions": 3
}
```

#### 2.5.2 插件中心统一版本管理 UI 组件

为避免 5 个插件在各自的 `ui/index.html` 中重复维护版本拉取、分组下拉、进度轮询与删除确认逻辑，在平台前端新增统一组件并接入既有检查器与配置抽屉：

1. **新增统一组件 [`PluginVersionPanel.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginVersionPanel.js)**
   - **触发条件**：`plugin.manifest?.versioning?.enabled === true`。
   - **停止态友好提示**：当 `plugin.state !== 2`（非运行态）时，不发起 `/_control` 请求，直接展示“插件未运行，启动后可在线查询与切换运行时版本”并附一键启动按钮。
   - **核心视图与交互**：
     - 顶部摘要栏：当前激活版本（`activeVersion`）、远端推荐最新（`latest`）、Node 引擎兼容性状态标签（不兼容时展示黄色/红色告警条）、离线降级提示（`degraded: true`）与“刷新版本”按钮（`?refresh=1`）。
     - **去重分组选择器**：`<optgroup>` 严格去重，分为「自动最新（`latest → x.y.z`）」「发布通道（`next` / `alpha` 等 dist-tags）」「全部发布版本（排除已归入通道的重复项，已安装版本后缀 `[已安装]`）」，并联动“安装/升级所选版本”主按钮。
     - **本地已安装版本列表**：展示 `installedDetails`（版本号、当前激活徽章、安装时间、磁盘占用 MB/GB），对非活跃版本提供“秒级切换”与“清理释放空间”按钮；安装任务运行中全部写操作按钮自动禁用。
     - **安装进度与实时日志**：触发 `POST /install` 后轮询 `GET /install/{jobId}`（1.5s 间隔，组件卸载/切换插件时自动 `clearInterval` 防泄漏），终态（`succeeded` / `failed` / `interrupted`）后自动刷新 `/versions` 重绘 `[当前]` 与 `[已安装]` 标识，彻底修复 `dsh` 原 UI 状态滞后问题。
2. **接入 [`PluginInspectorSheet.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginInspectorSheet.js)**
   - 当 `plugin.manifest?.versioning?.enabled` 为真时，动态在 `TABS` 中展示 `版本` Tab（或置于 `概览` Tab 下方快捷入口 + 独立 `版本` Tab），点击即挂载 `PluginVersionPanel.js`；遵循 `FE-CONTAINER-HEIGHT-LIMIT` 视口高度门禁。
3. **协同 [`PluginConfigDrawer.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginConfigDrawer.js)**
   - 对 `configSchema.properties` 中标注 `"x-version-managed": true` 的字段（如 `dshVersion`、`cloudcliVersion`、`orcaVersion`、`paseoVersion`、`coderaftVersion`），渲染为只读策略说明（展示当前默认策略如 `latest`）+「前往版本管理」跳转按钮，消除“在配置抽屉改了版本号但后台未安装”的认知断层。
4. **插件独立 `ui/index.html` 瘦身**：5 个插件自身的工作台控制台不再重复实现复杂的版本目录与切换逻辑，仅保留状态摘要或按需引入轻量的 `plugins/_runtime/ui/versionSelector.js`（只消费同一套 `/_control/versions*` 接口）。

---

## 3. 并发、竞态与安全治理

### 3.1 安装与切换的强并发互斥

| 竞态场景 | 风险后果 | 治理机制 |
| :--- | :--- | :--- |
| 安装中触发 `POST /versions/activate` | 切链与安装收尾的 `activateVersion` / `pruneExcessVersions` 交错，可能切到半成品或误删刚切换的版本 | `createVersionRoutes` 内置统一写操作锁 `activeWriteOp`（覆盖 `install` / `activate` / `delete` 并贯穿 `onActivated` + `reconcileSupervisorAfterChange` 完整结束），联合检查归一化后的 `jobs.active()` 与插件可选 `extraWriteGuard`（如 `cloudcli` 的 `maintenance` 锁）；冲突一律返回 `HTTP 409 Conflict` 并附当前 `jobId` |
| 并发两次 `POST /install` 或切版重启未完又触发写操作 | 两个 npm 进程同写 `npm-cache` 与 `versions/<ver>`，或无互斥锁的 `supervisor.start()`/`restart()` 交错拉起双子进程 | 进入路由同步段即原子置位 `activeWriteOp = { kind, jobId }`（在首个 `await` 之前完成占位，消除微任务 TOCTOU 竞态），待切链与 `reconcileSupervisorAfterChange` 均完成后在 `finally` 释放 |
| 并发 `GET /versions` | 多窗口同时打开触发多次远端 registry / GitHub API 请求，加速触发限流 | 适配器层维护 `inflightPromise` 单飞合并（Singleflight），共享同一次远端拉取结果 |

### 3.2 原子替换、软链切换与重启衔接

1. **彻底消除“重装活跃版本自毁”漏洞**：
   - 所有插件安装必须先在 `runtime/.staging/<ver>-<pid>-<ts>` 完成下载、解压、`npm install`、musl `node-pty` 编译与 CLI 探针验证；
   - 仅在探针验证通过后，才调用 `runtime.commitVersionTree(stageDir, version)` 原子落盘至 `runtime/versions/<ver>`；
   - 任意阶段失败仅清理 `.staging` 临时目录，`runtime/current` 与既有活跃版本目录纹丝不动；桥接进程启动时自动扫描并清理遗留的过期 `.staging/*` 目录，防止异常断电留下磁盘垃圾。
2. **两步原子软链切换**：
   - 复用 [`runtime.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/_runtime/lib/runtime.js#L168-L185) 的 `symlinkSync(relTarget, tmpLink) -> renameSync(tmpLink, currentLink)` 机制；
   - `activateVersion` 内部已执行 `writeState` 与 `invalidateCache`，移除 `dsh/lib/bridge.js:196` 冗余的二次 `writeState` 调用。
3. **后置钩子与进程重启闭环**：
   - 切链完成后先执行插件 `onActivated(version)`（如 `cloudcli` 发布 agent shim、`orca`/`paseo` 更新 `/usr/local/sbin/*` shim，保证 CLI 与 Web 服务版本一致）；
   - 再统一调用 `reconcileSupervisorAfterChange(supervisor, { autoStart })`：运行中必 `restart()`（消除 `cloudcli`/`paseo`/`web-vscode` 升级不生效缺陷），停止态且配置了 `autoStart` 则 `start()`（补齐 `dsh` 首次安装体验）。

### 3.3 Node 引擎版本前置检查与告警

- **检查数据来源**：
  1. 插件在 `createVersionRoutes` / `plugin.json` 中声明的静态下限 `minNodeVersion`（如 `dsh`: `24.9.0`、`web-vscode`: `24.0.0`、`cloudcli`/`paseo`: `22.0.0`）；
  2. npm Registry 元数据中目标版本的 `engines.node` 字段（如 `>=24.9.0`），取两者更严格者作为有效要求。
- **零依赖 Semver 校验器**：在 `versions.js` 内置轻量 `satisfiesNodeRange(actual, range)`（支持 `>=`、`>`、`^`、`~`、`||` 与主次版本段比较），与 `runtime.resolveNode().version` 比对。
- **两级处置策略**：
  - **展示态（`GET /versions`）**：返回 `nodeCompatibility: { current: "v24.24.0", required: ">=24.9.0", compatible: true, source: "managed", message: "" }`，前端提前展示告警条；
  - **安装态（`POST /install`）**：若不兼容且请求未携带 `force: true`，直接返回 `HTTP 422 Unprocessable Entity` 与明确升级指引（如“重启插件自动拉取受管 Node 或升级容器镜像”）；若用户显式确认 `force: true`，写入 `[warn]` 作业日志并放行，避免误伤特殊自定义环境。

### 3.4 Registry / URL 安全边界、输入校验与超时保护

1. **版本号白名单与路径穿越阻断**：
   - 所有进入 `/versions/activate`、`DELETE /versions/:version`、`POST /install` 的版本号参数必须经过 `isSafeVersionId(v)` 校验：`typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(v) && !v.includes('..')`；
   - 任何包含 `/`、`\`、`..`、控制字符、空白或超过 64 字符的输入直接返回 `HTTP 400`，严防路径穿越或命令参数注入。
2. **Registry / DownloadBaseUrl 安全边界（防 SSRF 与协议注入）**：
   - 校验配置与覆盖 URL 必须经 `new URL(raw)` 解析成功；
   - 协议仅允许 `https:`（仅当明确指向受控私有局域网且非云元数据地址时允许 `http:`，**严禁 `file:`、`ftp:`、`data:`、`javascript:`**）；
   - 禁止指向云元数据地址（`169.254.169.254`、`metadata.google.internal`）及携带内嵌凭据明文回显；写入 `npmEnv` 前强制去除尾斜杠与换行符，防止环境变量注入。
3. **分级超时与资源保护**：
   - 元数据查询：`15s`（`AbortSignal.timeout`）+ 响应体大小上限 `10 MiB`（防止超大包历史元数据 OOM）；
   - 安装/编译子进程：`30m`（复用 `jobs.run` 的 POSIX 进程组 `kill(-child.pid, 'SIGKILL')` 防止僵尸子进程泄漏）；
   - 探针校验：`60s`；
   - 所有错误消息在返回前端前剥离潜在 Token/Authorization 头信息。

---

## 4. 5 个现有插件的迁移清单与改造要点

> 所有 5 个插件迁移后均共享以下基线动作：
> 1. `plugin.json` 新增 `versioning` 节点、`interface.services.<svc>.operations` 补齐 `versions` / `versions/activate` / `versions/delete`、`configSchema` 中 `*Version` 字段默认值改为 `"latest"` 并添加 `"x-version-managed": true`；
> 2. `lib/config.js` 对应 `*Version` 默认值统一改为 `'latest'`；
> 3. `lib/bridge.js` 接入 `versions.createVersionRoutes(...)`，移除手写路由；
> 4. `lib/installer.js` 改为在 `ctx.stageDir` 完成构建与校验，交由 `runtime.commitVersionTree` 原子提交。

| 插件 | Provider & 源 | `maxKeptVersions` 建议 | 关键改造要点与专属钩子 | 涉及文件 |
| :--- | :--- | :--- | :--- | :--- |
| **`dsh`** | `npm` (`@deepseek-ai/dsh`) | **3**（单版 ~1.3GB，控制总盘占 ≤ 4GB） | 1. 修正 `plugin.json:195` 的 `"0.2.2-rc.5"` 为 `"latest"`；<br>2. 删除 `lib/installer.js` 自实现 `fetchRegistryVersions` / `pruneExcessVersions` 与危险的原地 `rmSync(versionRoot)`，改用 `ctx.stageDir` + `commitVersionTree`；<br>3. 保留 Alpine musl `node-pty` 重编与 `dsh --version` 探针；<br>4. 删除 `lib/bridge.js` 手写 `/versions*` 路由与冗余 `writeState`，接入 `reconcileSupervisorAfterChange`（支持首次安装按配置自启）；<br>5. 声明 `minNodeVersion: "24.9.0"`；精简 `ui/index.html` 中重复的版本下拉逻辑。 | `plugins/dsh/plugin.json`<br>`plugins/dsh/lib/config.js`<br>`plugins/dsh/lib/installer.js`<br>`plugins/dsh/lib/bridge.js`<br>`plugins/dsh/ui/index.html` |
| **`cloudcli`** | `npm` (`@cloudcli-ai/cloudcli`) | **4** | 1. `cloudcliVersion` 默认值由 `'1.37.13'` 改为 `'latest'`；<br>2. `POST /install` 改为支持 `{ version }` 覆盖，不再死读 `config.cloudcliVersion`；<br>3. 通过 `extraWriteGuard` 接入既有 `maintenance` 维护锁与 `guardWrite`；<br>4. 保留 `binaryMirrors`、musl `pty.node` 替换、`.verify-probe.js`（PTY + `better-sqlite3` + `bcrypt`）探活与 `verifyAndRepairAgents`；<br>5. `onActivated` 钩子调用 `publishAgents`；修复升级后仅调 `start()` 不重启的缺陷；声明 `minNodeVersion: "22.0.0"`。 | `plugins/cloudcli/plugin.json`<br>`plugins/cloudcli/lib/config.js`<br>`plugins/cloudcli/lib/installer.js`<br>`plugins/cloudcli/lib/bridge.js`<br>`plugins/cloudcli/lib/runtime.js` |
| **`orca`** | `github_release` (`stablyai/orca`) | **3**（含 `orcad` 内置 Node 与 `web-client`） | 1. `orcaVersion` 默认值由 `'1.4.315'` 改为 `'latest'`，接入 `createGithubReleaseProvider`（5m TTL + ETag）；<br>2. 复用其优秀的 `.staging` 解压验证思路，对接共享 `commitVersionTree` 与 `pruneExcessVersions`（根治历史版本无限累积）；<br>3. 保留 glibc 强制前置校验（musl 返回 `422`）、`includeWebClient` 可选参数与 `dpkg-deb -x` 抽取逻辑；<br>4. `onActivated` 钩子执行 `installCliShim` 更新 `/usr/local/sbin/orca-ide`。 | `plugins/orca/plugin.json`<br>`plugins/orca/lib/config.js`<br>`plugins/orca/lib/installer.js`<br>`plugins/orca/lib/bridge.js`<br>`plugins/orca/lib/runtime.js` |
| **`paseo`** | `npm` (`@getpaseo/cli`) | **4** | 1. `paseoVersion` 默认值由 `'0.21.3'` 改为 `'latest'`；<br>2. `POST /install` 支持 `{ version }` 覆盖；<br>3. 保留 `binaryMirrors`、musl `pty.node` 替换（含 `@getpaseo/server` 嵌套目录）与 `paseo --version` 校验；<br>4. `onActivated` 钩子调用 `publishPaseoCli` 重写 `/usr/local/sbin/paseo` shim；<br>5. 接入 `reconcileSupervisorAfterChange` 修复运行中升级不重启缺陷；声明 `minNodeVersion: "22.0.0"`。 | `plugins/paseo/plugin.json`<br>`plugins/paseo/lib/config.js`<br>`plugins/paseo/lib/installer.js`<br>`plugins/paseo/lib/bridge.js`<br>`plugins/paseo/lib/runtime.js` |
| **`web-vscode`** | `npm` (`coderaft`) | **4** | 1. `coderaftVersion` 默认值由 `'0.0.45'` 改为 `'latest'`；<br>2. **收敛任务终态**：将 `createJobRegistry` 的 `successState` 由 `'completed'` 统一为 `'succeeded'`，同步更新 `ui/index.html` 轮询判断；<br>3. `POST /install` 改为直接接收 `{ version }`，不再以写配置副作用代替版本传参；<br>4. 保留 `dist/cli.mjs` 校验与 musl `npm rebuild node-pty --build-from-source`；<br>5. 接入 `reconcileSupervisorAfterChange`（尊重 `autoStartVscode: false`，但运行中升级/切换必重启）；声明 `minNodeVersion: "24.0.0"`。 | `plugins/web-vscode/plugin.json`<br>`plugins/web-vscode/lib/config.js`<br>`plugins/web-vscode/lib/installer.js`<br>`plugins/web-vscode/lib/bridge.js`<br>`plugins/web-vscode/ui/index.html` |

---

## 5. 静态门禁与真机验收方案

### 5.1 静态门禁规则（防回归机检）

新增独立静态门禁脚本 `scripts/check-plugin-versioning-gates.mjs`，并挂载至 [`scripts/verify-fast.mjs`](file:///data/lwt/works/csharp/web/WebToolForLinux/scripts/verify-fast.mjs#L98-L106) 的 `[6/7]` 阶段（与 `check-plugin-security-gates.mjs` 并列执行）：

| 门禁编号 | 检查目标与判定规则 | 阻断问题 |
| :--- | :--- | :--- |
| **`PLG-VER-GATE-01`** | 扫描所有声明 `versioning.enabled: true`（或引用 `_runtime/lib/runtime.js`）的插件（**纯文本静态解析 `DEFAULT_CONFIG`，严禁 `require()` `lib/config.js` 触发建目录副作用**）：<br>1. `plugin.json` `configSchema.properties[versionConfigKey].default` 与 `lib/config.js` `DEFAULT_CONFIG` 对应默认值**必须一致**；<br>2. 默认值**禁止为静态精确 semver**（如 `0.2.2-rc.5`、`1.37.13`），必须为 `'latest'` / `'auto'` / dist-tag（确需锁定版本的特殊插件必须显式声明 `"x-version-pin-reason": "<理由>"` 才予豁免）；<br>3. `configSchema` 中该字段必须标注 `"x-version-managed": true`。 | 彻底杜绝 `dsh` 式硬编码旧版本号与清单/代码漂移 |
| **`PLG-VER-GATE-02`** | 校验所有 `versioning.enabled: true` 插件的控制面与安全边界：<br>1. `ingress.enabled === true` 且 `ingress.routes.length > 0`（满足 `ReactiveIngressRoutingTable` 路由表注册前置条件）；<br>2. `ingress.controlPlane.enabled === true`、`ingress.controlPlane.stripControlPrefix === true` 且 `ingress.controlPlane.auth === "platform_session"`（禁止设为 `none` / `plugin_bearer` 导致密钥不注入或绕过鉴权）；<br>3. `lib/bridge.js` 不得启用 `allowLegacyJwtFallback: true`；<br>4. `interface.services.<svc>.operations` 必须包含 `versions`、`versions/activate`、`install`。 | 防止 `/_control/versions*` 不可达、鉴权绕过或服务发现缺失 |
| **`PLG-VER-GATE-03`** | 静态扫描 `versioning.enabled: true` 插件的 `lib/installer.js`：禁止直接对 `versionDir(...)` / `versionRoot` 执行 `rmSync`（允许清理 `.staging` / `tmpDir`）；必须经由 `stageDir` + `commitVersionTree` 原子提交。 | 杜绝重装当前活跃版本失败导致 `current` 软链悬空 |
| **`PLG-VER-GATE-04`** | 校验 5 个受管插件：<br>1. `createJobRegistry` 不得传入非标准 `successState`（必须省略或显式为 `'succeeded'`）；<br>2. `lib/bridge.js` 必须复用共享底座 `createVersionRoutes`（其内部强制收敛 `reconcileSupervisorAfterChange` 生命周期衔接），禁止在插件侧手写 `'GET /versions'` / `'POST /versions/activate'` / `'POST /install'` 路由。 | 确定性消除任务终态分裂与“运行中升级不生效”隐患，零静态误报 |
| **`PLG-VER-GATE-05`** | 扫描插件 `ui/index.html`：禁止在浏览器端直接 `fetch('https://registry...')` 或 `fetch('https://api.github.com/...')` 拉取版本列表；版本管理必须通过同源 `/_control/versions*` 控制面或平台 `PluginVersionPanel.js` 完成。 | 防止前端绕过服务端缓存/安全边界/CORS 重复造轮子 |

### 5.2 分阶段实施路线图

| 阶段 | 范围与交付物 | 改动边界 | 阶段退出标准 |
| :--- | :--- | :--- | :--- |
| **Phase 1：共享底座与单测** | 1. 扩展 `plugins/_runtime/lib/runtime.js`（`commitVersionTree` / `cleanupTransientDirs` / `pruneExcessVersions` / `removeVersion` / `listVersionDetails`）；<br>2. 新增 `plugins/_runtime/lib/versions.js`（双源 Adapter、代理与限流降级、Semver 排序、Node 检查、安全校验、`createVersionRoutes`、`reconcileSupervisorAfterChange`）；<br>3. 新增 `plugins/_runtime/tests/versions.test.cjs` 并补齐 `config-runtime.test.cjs`。 | 纯 Node 共享底座，**零 C# 与前端改动** | `node --test plugins/_runtime/tests/*.test.cjs` 100% 通过，覆盖正常解析、代理/离线降级、429 冷却、并发 409、重装活跃版失败回滚、Node 版本拦截 422、路径穿越拦截 400 |
| **Phase 2：5 插件逐一迁移** | 按 `dsh` → `paseo` → `cloudcli` → `web-vscode` → `orca` 顺序迁移（先 npm 后 GitHub Release），同步更新 `plugin.json` 与 `lib/*`，通过 `-HotUpdatePlugin <id>` 零停机热更至 Dev/ProdForDev 验证。 | 仅改动 5 个插件目录，**零容器重启** | 5 个插件的 `/_control/versions`、`/versions/activate`、`/install` 均按统一契约响应，且升级后运行中进程自动重启生效 |
| **Phase 3：平台契约与统一 UI** | 1. `PluginModels.cs` 新增 `PluginVersioningSpec` 并在 `PluginJsonContext.cs` 补齐 `[JsonSerializable]`；<br>2. 新增 `PluginVersionPanel.js` 并接入 `PluginInspectorSheet.js` 与 `PluginConfigDrawer.js`；<br>3. 清理插件 `ui/index.html` 冗余版本管理代码。 | C# Contracts + 前端插件中心 | 遵循 `REMOTE-BUILD-FIRST` 通过 `node scripts/build-remote-first.mjs` 验证 AOT/C# 编译通过；本地 `node scripts/verify-fast.mjs --skip-dotnet`、`frontend-gate.cjs` 与 `token-lint.cjs` 0 违规 |
| **Phase 4：静态门禁与真机验收** | 1. 落地 `scripts/check-plugin-versioning-gates.mjs` 并挂入 `verify-fast.mjs`；<br>2. 在 `scripts/acceptance-cases.json` 新增 `PLG-VER-*` 声明式用例并执行真机验收。 | 门禁与测试资产 | 静态门禁全绿 + Dev/ProdForDev 真机 API 与浏览器验收 100% 通过 |

### 5.3 真机自动化与浏览器验收清单

在 `scripts/acceptance-cases.json`（由 `scripts/accept-live.ps1` 驱动）新增 `PLG-VER-*` 用例，并结合 Chrome DevTools MCP 完成以下端到端验收：

| 用例编号 | 验收场景 | 预期结果 |
| :--- | :--- | :--- |
| **`PLG-VER-01`** | 查询远端目录与缓存命中（对 `dsh` / `orca` 连续请求 `GET /_control/versions`，再带 `?refresh=1`） | 返回标准契约字段（`distTags`/`latest`/`versions`/`activeVersion`/`installedDetails`/`nodeCompatibility`）；第二次命中 60s 缓存延迟 < 50ms；`?refresh=1` 更新 `fetchedAt` |
| **`PLG-VER-02`** | 离线/超时降级（临时指向不可达镜像或模拟超时后请求 `GET /_control/versions`） | 15s 内返回 `degraded: true` 且仍完整携带本地 `activeVersion` 与 `installed`，前端可正常触发本地历史版本切换 |
| **`PLG-VER-03`** | 并发互斥保护（触发 `POST /_control/install` 后立即并发调用 `POST /_control/versions/activate` 与 `DELETE /_control/versions/:ver`） | 均立即返回 `HTTP 409 Conflict` 并附运行中的 `jobId`，安装任务不受干扰 |
| **`PLG-VER-04`** | 重装当前活跃版本失败回滚保护（构造当前活跃版本安装中途探针失败） | `.staging` 目录被清理，`runtime/current` 软链与旧版本目录完好无损，业务进程与 `GET /health` 持续正常 |
| **`PLG-VER-05`** | 本地原子切换与自动重启衔接（在 `cloudcli` / `paseo` / `dsh` 运行态切换已安装版本） | `current` 软链原子切换，PID 变更（`restartTriggered: true`），CLI shim 与 Web 工作台均切至目标版本，旧版本按 `maxKeptVersions` 策略保留 |
| **`PLG-VER-06`** | 安全边界与 Node 引擎前置校验（传入 `../etc`、`http://169.254.169.254`、不满足 `minNodeVersion` 的请求） | 路径穿越与非法 URL 返回 `400`；Node 不满足返回 `422` 并给出升级提示 |
| **`PLG-VER-07`** | 插件中心统一 UI 浏览器验收（Chrome DevTools MCP 访问 `#/plugins` 打开检查器） | 1. 列表页加载期间 **0 次** `/_control/versions` 请求（无 N+1）；<br>2. 打开 `dsh` / `orca` 检查器「版本」Tab 正常渲染分组下拉、磁盘占用、切换与清理按钮；<br>3. `PluginConfigDrawer` 中 `*Version` 字段显示托管提示且可一键跳转；<br>4. 全程 0 `pageerror` / Console Error，符合 `FE-CONTAINER-HEIGHT-LIMIT`。 |

---

## 架构审核意见与修订结论

> **审核视角**：LWT 后端路由、反代转发、插件生命周期与安全边界独立架构审核（基于仓库现网源码核验：`PluginIngressMiddleware.cs`、`ReactiveIngressRoutingTable.cs`、`PluginOutboundHeaderPolicy.cs`、`PluginSubpathProxyTransformer.cs`、`PluginModels.cs`、`PluginJsonContext.cs`、`plugins/_runtime/lib/{runtime,supervisor,jobs,server}.js` 及 5 个目标插件清单与桥接实现）。

### 1. 审核通过项（核验与现有平台完全一致）

1. **控制面路由与 `subpath_proxy` 无路径冲突**：实测 `PluginIngressMiddleware.InvokeAsync` 在 Step 1.5 优先执行 `TryForwardControlPlaneAsync`（匹配 `/plugins/{id}{controlPlane.prefix}`），早于 Step 2 的数据面 `subpath_proxy` / `Prefix /` 路由评分；5 个目标插件均已启用 `ingress.controlPlane`（`prefix: "/_control"`、`stripControlPrefix: true`、`auth: "platform_session"`），复用 YARP 控制面无需新增 C# 转发控制器。
2. **控制面鉴权与内部头隔离闭环**：`PluginOutboundHeaderPolicy` 在 YARP 转发阶段强制剥离全部入站 `X-LWT-*` 头，仅在 `auth` 非 `none`/`plugin_bearer` 时注入 `X-LWT-Internal-Secret`；5 个插件桥接的 `createAuthorizer` 均已关闭 `allowLegacyJwtFallback`，仅接受 `X-LWT-Internal-Secret` 或各自独立 `bridgeToken`（常量时间比对），无伪造 JWT 绕过风险。
3. **两层解耦与零外部依赖边界合理**：底座沉淀在 `plugins/_runtime/lib/`（`API_VERSION = 1`），前端仅在打开检查器且 `state === 2` 时按需拉取 `/_control/versions`，避免 `PluginsView` 列表页 N+1 风暴。
4. **分阶段零停机交付路径可行**：Phase 1（底座+单测）→ Phase 2（5 插件逐一 `-HotUpdatePlugin` 热更）→ Phase 3（C# Contracts + 统一 UI）→ Phase 4（静态门禁 + 真机验收）边界清晰，改动半径可控。

### 2. 已修订项（审核发现并在本文档直接修正的架构瑕疵）

| 编号 | 审核维度 | 发现的原方案瑕疵（附代码证据） | 已落地的文档修订 |
| :--- | :--- | :--- | :--- |
| **R1** | 路由与鉴权边界 | 1. `PluginVersioningSpec.ControlPlanePrefix` 与 `ingress.controlPlane.prefix` 重复定义，制造新漂移源；<br>2. `PLG-VER-GATE-02` 未校验 `controlPlane.auth === "platform_session"`、`stripControlPrefix === true`、`ingress.routes.length > 0`（`ReactiveIngressRoutingTable.cs:37` 会跳过无路由插件导致控制面不可达）及 `allowLegacyJwtFallback: false`；<br>3. `PluginJsonContext.cs` 按仓库惯例需显式 `[JsonSerializable]` 注册嵌套契约类型。 | 1. 移除 `PluginVersioningSpec.ControlPlanePrefix`（统一由 `ingress.controlPlane.prefix` 推导），`endpoints` 改为可选默认；<br>2. 补强 `PLG-VER-GATE-02` 四项强制门禁；<br>3. 在 2.5.1 与 Phase 3 明确 `PluginJsonContext.cs` 显式注册与 `REMOTE-BUILD-FIRST` 构建校验。 |
| **R2** | 多源拉取（代理 / 限流 / 离线） | 1. Node.js 原生 `fetch`（undici）在 Node 22/默认参数下**忽略 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`**，与 `npm`/`curl` 行为割裂；<br>2. npm 完整 packument 可能超过 `10 MiB` 限制，且 `localeCompare(..., { numeric: true })` 会把 `1.0.0-rc.5` 误排在 `1.0.0` 之前；<br>3. GitHub Release 缺少 `403`/`429` 冷却窗（`rateLimitedUntil`）；<br>4. 未定义离线时 `POST /install` 传 `latest`/dist-tag 与精确版本号的分流语义。 | 1. 新增 `fetchJsonWithProxy`（代理环境自动走零依赖 `curl` 回落并保留 `10 MiB` 与响应头解析）；<br>2. npm 优先使用 `Accept: application/vnd.npm.install-v1+json` + 内置 Semver 降序比较器；<br>3. GitHub 适配器增加 `X-RateLimit-Reset`/`Retry-After` 冷却短路；<br>4. 明确 `POST /install` 精确 semver 跳过远端目录、`latest` 离线返回 `503 (CATALOG_UNAVAILABLE)`。 |
| **R3** | 并发与残留状态机 | 1. `commitVersionTree` 原将备份目录 `${target}.bak.*` 放在 `runtime/versions/` 内，会被 `runtime.js:122` `listVersions()` 误列为已安装版本，且重装活跃版时立即删除备份可能影响尚未退出的旧进程；<br>2. `dsh`/`cloudcli` 旧包装器将 `jobs.active` 当属性而非 `_runtime/lib/jobs.js` 的 `jobs.active()` 方法；<br>3. `reconcileSupervisorAfterChange` 仅判断 `state === 'running'`，漏掉 `'starting'` / `'unhealthy'` 态，且 `activeWriteOp` 未明确覆盖 `onActivated` + `restart()` 全过程（`supervisor.js` 自身无并发锁）。 | 1. 备份目录改放 `runtime/.staging/bak-<ver>-<pid>-<ts>`，延后至重启完成后清理，新增 `cleanupTransientDirs()` 并过滤 `listVersions()`；<br>2. `createVersionRoutes` 归一化 `jobs.active()`，5 插件统一收敛至标准 `createJobRegistry()`；<br>3. `reconcileSupervisorAfterChange` 覆盖 `running`/`starting`/`unhealthy` 三态，且 `activeWriteOp` 写锁贯穿 `onActivated` + 重启完成。 |
| **R4** | 静态门禁可执行性 | `PLG-VER-GATE-01` 未说明禁止 `require('lib/config.js')`（模块加载会执行 `createConfigStore` 创建存储目录）；`PLG-VER-GATE-04` 静态检测“仅调 `supervisor.start()`”存在高误报风险。 | 明确 `PLG-VER-GATE-01` 采用纯文本静态提取 `DEFAULT_CONFIG`；将 `PLG-VER-GATE-04` 收敛为确定性检查（标准 `successState` + 必须复用 `createVersionRoutes`）。 |

### 3. 剩余风险与持续关注项

1. **手动 `POST /start|stop|restart` 与版本写锁的跨路由竞态**：当前 `activeWriteOp` 覆盖 `/install`、`/versions/activate`、`/versions/:ver`，但 `supervisor.js` 自身未内置生命周期操作串行锁；若用户在版本切换重启窗口手动触发 `POST /restart`，仍可能与 `reconcileSupervisorAfterChange` 交错。建议 Phase 1 顺带在 `plugins/_runtime/lib/supervisor.js` 为 `start`/`stop`/`restart` 增加轻量串行队列（或让桥接启停路由复用 `extraWriteGuard`）。
2. **`jobs.json` 历史记录长期累积**：`plugins/_runtime/lib/jobs.js` 当前持久化全部历史任务且无条数上限，高频版本升级后可能膨胀；建议在 Phase 1 顺带增加保留最近 20 条已完成任务的轻量裁剪。
3. **跨节点配置同步与磁盘配额**：`dsh` 单版 ~1.3GB、`orca` 含内置 Node + `web-client`，即使 `maxKeptVersions = 3` 仍需 ~4GB 卷空间；真机上线前需在 `PLG-VER-*` 验收中确认卷剩余空间告警与清理效果。

### 4. 建议执行顺序

1. **Step 1（Phase 1 底座先收口）**：落地 `runtime.js` 新原语（含 `.staging` 备份隔离与 `cleanupTransientDirs`）、`versions.js`（含代理回落、Semver 排序、限流冷却、写锁全链路包裹）及 `supervisor.js` 轻量串行锁，跑通 `node --test plugins/_runtime/tests/*.test.cjs`。
2. **Step 2（单插件先行验证：`dsh` → `orca`）**：优先迁移 1 个 npm 插件（`dsh`，同步清掉 `0.2.2-rc.5` 漂移与原地 `rmSync` 隐患）与 1 个 GitHub Release 插件（`orca`，验证代理/ETag/限流/glibc 422），通过 `-HotUpdatePlugin` 真机验证双源契约无死角后，再批量迁移 `paseo`、`cloudcli`、`web-vscode`。
3. **Step 3（平台契约与统一 UI）**：修改 `PluginModels.cs` + `PluginJsonContext.cs`（经 `node scripts/build-remote-first.mjs` 验证 AOT 编译），上线 `PluginVersionPanel.js` 并接入 `PluginInspectorSheet.js` / `PluginConfigDrawer.js`。
4. **Step 4（静态门禁与声明式验收固化）**：合入 `scripts/check-plugin-versioning-gates.mjs`（挂载至 `verify-fast.mjs`）与 `acceptance-cases.json` 的 `PLG-VER-01..07`，在 Dev/ProdForDev 完成全量 API + 浏览器验收。
