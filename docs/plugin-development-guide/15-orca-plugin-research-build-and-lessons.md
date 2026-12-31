# 15. Orca 插件调研、制作、验收与排障实战全流程

> **定位**：沉淀 `plugins/orca`（自托管 `stablyai/orca` 无头服务端插件）从技术调研、架构选型、插件实现、双端验收，到关联问题（`remote-browser` 锁死、`agy` MCP 缺失、测试污染真实凭据、冷缓存竞态）的完整工程经验、脚本技巧与防回归门禁。
> **适用对象**：新增第三方 Web/Agent 运行时插件的开发者、平台维护者、跨会话 AI Coding Agent。
> **安全约定**：本文所有地址、密码与令牌均为符合 [AGENTS.md](../../AGENTS.md) 第 7 节规范的占位符（如 `192.0.2.1`、`lwt.example.com`、`<ADMIN_PASSWORD>`）。
> **相关分册**：[05. 极速研发与在线热更新](./05-fast-development-and-hotupdate.md) · [11. 运行时自准备与外部服务集成](./11-runtime-provisioning-and-external-service-integration.md) · [13. 桥接共享库 `lwt-plugin-runtime`](./13-bridge-shared-runtime-library.md) · [14. 插件开发经验与平台能力缺口](./14-plugin-development-lessons-and-platform-gaps.md) · [多 Agent 浏览器与 MCP 验收手册](../testing/multi-agent-browser-mcp-verification-playbook.md)

---

## 1. 调研方法与架构选型

### 1.1 黄金原则：永远以目标仓库最新源码与发布包为准
外部搜索结果容易滞后。接入新工具时，按以下 4 步快速取证：

1. **查仓库元数据与最新提交**：
   ```bash
   curl -fsS https://api.github.com/repos/stablyai/orca | jq '{full_name,default_branch,pushed_at,license}'
   ```
2. **查最新 Release 资产（区分重型桌面包与无头服务端包）**：
   ```bash
   curl -fsS https://api.github.com/repos/stablyai/orca/releases/latest \
     | jq -r '.tag_name, (.assets[] | "\(.name)\t\((.size/1048576)|floor)MB")'
   ```
   - `orca-linux.AppImage`（~279 MB）：完整 Electron 桌面端，强依赖 `xvfb` / `gtk` / `dbus-x11`。
   - `orca-ide_<ver>_amd64.deb`（~202 MB）：内含 `opt/Orca/resources/app.asar.unpacked/out/renderer/web-index.html`（完整浏览器 Web 客户端）。
   - **`orca-server-linux-x64.tar.gz`（~67 MB）**：官方无头服务端（`orcad` + 自带 Node 24 + `out/cli/` + `out/mobile-web/`），**无 Electron/GTK/X11/xvfb**。
3. **查构建配置确认反代友好度**：
   - `config/vite.web.config.ts` 显式配置 **`base: './'`**（注释写明专为 `/orca/web-index.html` 等反代子路径设计），并通过 `verify-web-build.mjs` 门禁禁止 `/assets/` 绝对路径。
   - `src/main/runtime/rpc/transports/websocket/ws-transport.ts` 复用配对服务的**同一个 HTTP/WS 端口**托管静态 Web 资源与 WebSocket RPC。
   - `src/main/orcad/serve-startup/orcad-command-arguments.ts` 提供 **`--web-client-root <dir>`** 参数。
4. **先探测目标容器真实底座（切勿凭印象假设发行版）**：
   ```bash
   cat /etc/os-release | head -n 3
   node -v
   ldd --version | head -n 1
   ```
   - **关键发现**：官方 AOT 生产镜像为 Alpine（`musl`），但 **ProdForDev 容器（`Dockerfile.prodfordev`）实际是 `Ubuntu 24.04.5 LTS`（`glibc 2.39` + `Node v22.24.0`）**！

### 1.2 三条集成路线对比

| 路线 | 优点 | 问题 / 代价 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **A. 容器内直跑 `orca-server`（推荐）** | 零侧车、复用全部 CLI/凭据/工作区卷、单一生命周期、仅需 ~283 MB 磁盘与 ~82 MB 内存 | 需 `glibc` 容器（Alpine `musl` 自动拦截阻断） | ProdForDev 等 Ubuntu/Debian 容器 |
| **B. 轻量 `debian-slim` 侧车（仅跑 `orcad`）** | 无 Xvfb/Electron，规避 `musl` 限制 | 仍存在网络割裂（`bridge` vs `host`）、凭据/CLI 重复挂载、依赖 `docker.sock` 双状态机、UID/GID 与 Git 属主冲突、脱离 LWT 备份/热更体系 | 必须部署在 Alpine 主容器且无法改底座时 |
| **C. 完整 `ubuntu:24.04` + AppImage/Xvfb 侧车** | 含桌面级内置浏览器与插件宿主 | 镜像大、内存高、侧车 6 大问题全占 | 强依赖桌面 `OffscreenBrowserBackend` / 桌面插件宿主时 |

> **侧车方案的 6 大典型痛点**（评估新插件时可直接核对）：
> 1. 工具链与凭据共享割裂（看不到主容器 `claude`/`codex`/`agy`/`agents-hub` 与 `/root`）；
> 2. 网络模式不统一（`bridge` vs `--net=host`，跨环境迁移分化）；
> 3. 双状态机 + `/var/run/docker.sock` 高权限耦合；
> 4. `root` vs 非 root 共享 `/data/lwt/works` 引发文件属主与 Git `dubious ownership`；
> 5. 脱离 LWT `-HotBundle` / 备份 / `sync-prodfordev-config.ps1`；
> 6. 镜像体积与常驻内存倍增。

---

## 2. 插件架构设计与关键实现技巧

### 2.1 目录结构（复用 `plugins/_runtime/lib`）

```text
plugins/orca/
├── plugin.json             # Manifest v3：Resident, 18105 控制面 / 18106 orcad, subpath_proxy + platform_session
├── README.md               # 简明运行说明
├── hooks/
│   ├── boot.sh             # 委托 plugins/_runtime/lib/boot.sh
│   └── status.sh           # 自定义诊断（缺省 PORT 回退 18105，探测 bridgeHealthy + orcadHealthy + cliShim）
├── lib/
│   ├── runtime-lib.js      # 复用 /opt/lwt/lib 与 cmdc-auth 热更解析
│   ├── config.js           # createConfigStore 管理 config.json / secrets.json(0600)
│   ├── runtime.js          # 版本树 current 软链、libc 检测、捆绑 Node 定位、web-client 探测
│   ├── installer.js        # 异步后台安装 orca-server + 按需从 .deb 提取 web-client 后即删 .deb
│   ├── orca.js             # OrcaSupervisor：串行锁、ANSI 清洗、配对捕获、agents-hub 对账
│   ├── web-proxy.js        # 同源子路径反代、iOS 16px 防放大、#pairing= 重写、gzip 透传、WS 鉴权
│   └── bridge.js           # 控制面 REST API (/health, /status, /config, /install, /pair, /logs)
└── ui/
    └── index.html          # 控制台面板（状态、配对链接复制、安装器、基础配置、实时日志）
```

### 2.2 `web-proxy.js` 的 4 个核心技巧
1. **利用上游相对路径 + `HEAD` + 非 HTML gzip 透传**：
   - `orca` 构建时已使用 `base: './'`，**无需重写 JS bundle 内的资产路径**；
   - 仅对可能是 HTML 的请求剥离 `Accept-Encoding`（便于解码注入 `<script src="/plugins/orca/web/__lwt_shim.js"></script>`），非 HTML 静态资源原样透传 `Accept-Encoding` 与 `Content-Encoding: gzip`，显著提升移动端首屏速度；
   - `HEAD` 请求直接返回响应头并 `upstreamRes.resume()`，避免流挂起。
2. **前置重写 `#pairing=` 哈希端点（解决 HTTPS 混合内容拒连）**：
   - `web-DKg2UHqW.js` 在发起 `new WebSocket()` **之前**会检查配对码 `payload.endpoint`，HTTPS 页面下若仍看到 `ws://127.0.0.1:18106` 会直接报错拒连；且会把 `endpoint` 存入 `localStorage`。
   - 必须在 `__lwt_shim.js` 顶部（React 启动前）解码 `#pairing=orca://pair?code=<base64url>`，当目标为本机回环或同源主机时重写为 `(https: ? 'wss:' : 'ws:') + '//' + location.host + '/plugins/orca/web'` 并 `history.replaceState` 回写；再保留 `window.WebSocket` 劫持作为纵深兜底。
3. **WS Upgrade 严格鉴权 + Origin 规整**：
   - `handleUpgrade` 先执行 `authorized(req)`，未鉴权直接返回 `401 Unauthorized`；
   - 将上游 `Host` / `Origin` 规整为 `http://127.0.0.1:<servePort>`，避免回环 `orcad` 拒绝跨源升级。
4. **移动端防放大注入**：
   - 注入 `<style id="lwt-orca-ios-fix">`，对 `max-width: 767px` 下的 `input/textarea/select/[contenteditable="true"]` 统一强制 `font-size: 16px !important`（含 `typeof document === 'undefined'` 无 DOM 守卫）。
5. **上游 Web 客户端缺失 API 的零侵入同源 shim 止血模式（`window.api.projects`）**：
   - **触发条件**：上游 Web 构建产物缺失某 IPC 命名空间（Orca v1.4.315 `web-DKg2UHqW.js` 的 `Yu()` 实现了 `repos`/`worktrees`/`runtimeEnvironments`，却**完全没有 `projects`**），且外层递归 Fallback Proxy `ns(Yu(), [])` 对**任意未知属性**返回 truthy 对象、`os()` 对 `list*`/`detect*` 前缀静默返回 `[]` —— 于是调用方 `if (!t?.list || !t.listHostSetups) throw Error('projects_api_unavailable')` 的回退分支**永不触发**，`s ?? DE(c)` 恒得到 `{ projects: [], setups: [] }`，前端稳定渲染「此主机上没有项目」（叠加 `pairedWeb` 下 `hostId` 在 `'local'` 与 `'runtime:<envId>'` 之间分裂，见 [RCA 报告](../2026-12-31-orca-plugin-bot-project-association-rca.md)）。
   - **统一修复点**：在 `__lwt_shim.js` 用 `Object.defineProperty(window, 'api', { get, set })` 拦截赋值，`new Proxy(api, { get })` 在 `prop === 'projects'` 时返回同源 `projectsShim`，内部经 `api.runtimeEnvironments.list()[0].id` + `runtimeEnvironments.call({ selector, method, params })` 复用既有 RPC 通道（`project.list` / `projectHostSetup.list` / `project.update`）。**不修改上游 bundle、不重写 E2EE-v2 JSON-RPC 帧、不碰反代与鉴权**，热更即生效。
   - **严格布尔守卫（防重入）**：`if (!api || typeof api !== 'object' || api.__lwtProjectsPatched === true) return api;` 必须写 `=== true`。因为上游 Fallback Proxy 对**任何**未知属性都返回 truthy 对象，未打补丁时 `api.__lwtProjectsPatched` 同样 truthy；若写 truthy 判断就会「误判已打补丁」直接跳过包装，症状与未修复完全一致（且极难察觉，属于典型的 `Proxy` 语义陷阱）。
   - **上游自愈退让**：`if (prop === 'projects' && !('projects' in target)) return projectsShim;` —— 必须用 `in` 探测而非取值 truthy 判断（理由同上：Fallback Proxy 下取值永远 truthy），上游修复后 shim 自动让位，无需随版本下线。
   - **验收证据**：`tests/frontend/orca-plugin-contract.test.mjs` 的 `ORCA-05b` 用 `node:vm` 执行生成的 shim，同时构造「无 `projects` 的 Fallback Proxy」与「原生提供 `projects`」两类样本，断言 RPC 方法序列为 `['project.list','projectHostSetup.list']` 且原生实现不被覆盖。

### 2.3 `orca.js` 守护与配对最佳实践
- **串行操作锁 `_withLock()`**：防止控制台连续点击 Start/Stop/Restart 产生并发竞态和重复进程。
- **ANSI 转义清洗**：`parseOutputLine()` 匹配 `Bound endpoint` / `Pairing URL` / `Web client URL` / `Terminal daemon` 前统一 `.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')`。
- **外部预置运行时回填 `state.json`**：启动时若 `activeVersion` 存在但 `state.activatedAt` 为空，自动补写 `state.json`，避免 UI 长期显示 `installedAt: null`。
- **回环配对保护**：
  - `runtime` 配对在 `listenHost === '127.0.0.1'` 且未填 `pairingAddress` 时默认补 `--address 127.0.0.1`（供浏览器同源反代）；
  - `mobile` 配对在同样条件下直接返回 `400` 清晰中文指引，避免吐出晦涩的底层 JSON 错误；
  - 解析 `orca-ide pair --json` 返回的 `{ ok, result }` 信封并检查 `result.available === false`。
- **隔离 `HOME` 的 `.gitconfig` 兜底**：`buildEnv()` 在创建 `home/data/config/cache` 目录后检查 `path.join(home, '.gitconfig')`，缺失时优先从操作员 `HOME`（`process.env.HOME || '/root'`）复制，否则写入默认 `[user] name = Orca User / email = orca@localhost`（整段 `try/catch` 静默失败不阻塞启动）。缺失该文件会让 Orca Web UI「新建 Git 项目」在 `git init` 成功后卡在 `git commit --allow-empty`（trace 中表现为 `cause: "Git command failed"`），用户只能改用 `kind: "folder"` 绕过 —— 凡隔离 `HOME` 的插件都应自带这类身份兜底。
- **`agents-hub` 协同对账**：启动前 `waitForAgentsHub()`（最长 5s，不阻塞启动），并调用 `syncSharedAgentState(..., { preferNewer: true })`；进入 `running` 后按 `8s / 30s / 5m` 周期对账并全部 `.unref()`，`stop()` 时调用 `clearReconcileTimers()`。

### 2.4 安装与磁盘控制技巧
- 下载走容器现有代理（`HTTP_PROXY` / `HTTPS_PROXY`），先下 `orca-server-linux-${arch}.tar.gz`（67 MB）；
- 若勾选 Web 客户端，下载 `orca-ide_${ver}_${debArch}.deb`（202 MB）后用 `dpkg-deb -x` 递归查找 `web-index.html`，**只复制其所在目录（~109 MB）至 `<volume>/runtime/versions/<ver>/web-client/`，立即删除 `.deb` 与临时解压目录**；
- 通过 `<volume>/runtime/current` 软链原子切换版本；发布 `/usr/local/sbin/orca-ide` shim（带 `ORCA_USER_DATA` 与 `HOME`），方便终端直接操作。

---

## 3. 踩坑复盘与根治方案（16 个真实案例）

| # | 现象 / 坑点 | 根因 | 根治方案 |
| :--- | :--- | :--- | :--- |
| 1 | 初期误判 Orca 无 Web UI | 依赖过时外部搜索结果 | 直接查 GitHub 最新 `vite.web.config.ts`、`ws-transport.ts`、`orcad-command-arguments.ts` 与 Release 资产列表 |
| 2 | `orca-server` 包默认 `/web-index.html` 返回 `404` | tarball 仅含 `out/mobile-web/`，完整 `web-index.html` 在 `.deb` 的 `out/renderer/` | 安装器从 `.deb` 提取 `web-client/` 并以 `--web-client-root` 传给 `orcad` |
| 3 | 自定义 Action「运行时诊断」报 `bridgeHealthy=false` | 平台 `ExecuteAction` 不向脚本注入 `PORT`（默认为 `0`） | `status.sh` 回退读取 `plugin.json` `port`（默认 `18105`），并补充 `orcadHealthy` 与 `cliShim` 检查 |
| 4 | `POST /pair` 返回 `500 invalid_advertised_endpoint` | `orcad` 仅绑 `127.0.0.1` 时，`orca-ide pair` 要求显式 `--address` | `runtime` 模式自动回退 `127.0.0.1`；`mobile` 模式返回 `400` 中文指引；解包 `{ ok, result }` |
| 5 | 模板字符串里的正则在浏览器报 `SyntaxError: /+/g` | JS 模板字符串吞掉单反斜杠（`/\+/g` → `/+/g`） | 改为 `/\\+/g` 与 `/\\//g`，并新增 `ORCA-05` 用 `node:vm` 直接执行生成的 shim 脚本 |
| 6 | 本机 `remote-browser` CDP `18093` 报 `ECONNREFUSED 18095` | 持久化卷 `/data/agent-profile` 残留旧容器 `SingletonLock`，Chromium 卡在 `xmessage` 弹窗 | 双层自愈：`docker/entrypoint.sh` 启动/退出安全清理（校 hostname/PID）+ `--password-store=basic`；`lib/docker.js` 在 `restart()` 前通过 `docker exec` 清理，兼容未重建的旧镜像 |
| 7 | **高危**：Paseo 中 `agy` 订阅反复失去权限 | ① `agents-hub` `server_test.go` 未隔离 `LWT_VOLUMES_ROOT`/`LWT_VOLUME_*`，`resolveCloudcliVolume()` 无条件回退真实路径，在容器内跑 `go test` 会写入 `52B/76B` 合成测试哨兵；② `preferNewer` 只验 JSON 对象不验嵌套 `token` 结构，反过来死保新 `mtime` 的假令牌 | ① `newTestServer()` 全量隔离 5 个环境变量 + `resolveCloudcliVolume()` 补 `!explicitRoot` 守卫；② `cmdc-auth.js` 与 `accounts.go` 新增 `isStructuredAgyCredential`（`token` 须为非空对象）强制自愈假/退化占位文件；③ 顺带补齐 `agy` 官方 MCP 目标 `~/.gemini/config/mcp_config.json` 与 `agentsRefreshDone` 冷缓存等待 |
| 8 | 误以为 `ps` 中出现重复 `agents-hub` 孤儿进程 | 特权容器共享 PID 视图，看到的是宿主机另一套容器的进程 | 用 `readlink /proc/<pid>/ns/net` 与 `ss -tlnp` 对比网络命名空间，严禁盲目 `kill` |
| 9 | **Bot 关联项目弹窗恒显示「此主机上没有项目」**（DB/CLI 里项目确实存在） | ① 上游 Orca v1.4.315 Web 客户端缺 `window.api.projects`；② 递归 Fallback Proxy 对未知属性返回 truthy 对象并静默返回 `[]`，阻断 `projects_api_unavailable` 回退；③ `pairedWeb` 下 `hostId` 分裂（Bot 侧 `'local'` vs 项目侧 `'runtime:<envId>'`） | `__lwt_shim.js` 拦截 `window.api` 注入同源 `projects` shim（`=== true` 严格布尔守卫 + `!('projects' in target)` 上游退让），`ORCA-05b` 双样本回归；长期向上游反馈 `projects` API 切片与 `hostId` 统一 |
| 10 | 隔离 `HOME` 下「新建 Git 项目」`git commit --allow-empty` 失败 | `<volume>/home/.gitconfig` 不存在，缺 `user.name`/`user.email` | `orca.js` `buildEnv()` 自动复制操作员 `.gitconfig` 或写入默认身份（见 §2.3） |
| 11 | 热更后容器内行为未变 | `scripts/hot-update-plugin.mjs` 对纯 Node 插件只同步清单与入口，**未同步 `lib/`**，导致 `/app/data/plugins/<id>/lib/` 与 `/app/plugins/<id>/lib/` 版本漂移 | 热更后对两处运行目录做 `sha256sum` 逐文件对齐校验，并按 §5 覆盖同步后重启插件 |
| 12 | **热更脚本报「探活成功」但线上行为没变**（PFD71 实战） | 探活用了清单默认端口 `18105`，而该端口已被另一插件（`ao-vis`）占用，脚本把**别人的 HTTP 200** 当成自己的健康响应 | `remoteProbePort()` 只接受平台 `instance.allocatedPort`（本次为 `18008`，非法端口直接抛错，禁止回退清单端口）；探活前还要看 `processId` 已切换且 `state === 2`，并对工作台 HTML/代理脚本做就绪内容校验（见 §7.1） |
| 13 | 平台拒绝启动/重启已归档插件（PFD71 `orca`） | 插件处于归档（archived）态时平台不允许 Start，REST 直接 4xx | 先 `GET /api/Plugins/Preferences` 判定 `isArchived` → 取消归档 → Start/Restart → **按原值回填原自启动设置**；热更脚本只做预检失败即停，不在未授权时替用户改偏好（洞见见 §7.1） |
| 14 | 第三方 Web 工作台在 390px 屏底部溢出、主区仅剩 169px | 上游 `.app-layout` 固定 `100dvh`（移动端浏览器 UI 遮挡导致溢出）；右侧栏 `[data-right-sidebar-open]` 固定 `220px` 挤压主区 | 左右侧栏改为**独立双抽屉**（`position: fixed` + `max-width: 86vw` + `visibility` 切换），高度统一由 `--lwt-vvh`/`--mw-height`（扣 `env(safe-area-inset-*)`）驱动 |
| 15 | 移动端叠成三层顶栏、工具栏样式反复失效 | LWT 宿主壳本身有顶栏，上游 `.titlebar` 又一层，自插 48px 顶栏第三层；且改写上游 `.titlebar` 的 padding 会被 Tailwind 工具类或 React 重渲染覆盖 | 收敛为**零侵入原页面 + 0px 额外行高**：删除自插 48px 行高，改为贴边「34x14 折叠把手（`sessionStorage` 记忆）+ 44x44 隐形热区 + 30x30 悬浮图标框」，详见 §7.2 设计红线 |
| 16 | 跨源页面可建立 WebSocket 会话（安全缺口） | `handleUpgrade` 只校验会话 Cookie，未校验 `Origin` | 显式 Origin 同源校验：跨源/`Origin: null` → `403`，未登录仍 `401`，同源才 `101` 且上游只收到 1 次 upgrade（`ORCA-02` 固化） |

> **补充技巧**：`orca-ide` 子命令均为**单数形式**（如 `agent list`、`account list`、`terminal list`、`bot list`、`repo add --path <dir>`、`repo hide --repo <id>`），复数会提示建议。`plugin list` 在无头 `orcad` 上返回 `Plugin service is not available on this runtime` 属预期边界；`degradations` 中的 `browser_unavailable` 可在需要时通过 `extraEnv.ORCA_BROWSER_EXECUTABLE` 指向 Chromium 启用。

---

## 4. 标准验收流程与可复用脚本技巧

### 4.1 四层验收清单

1. **本地契约与单测**：
   ```bash
   node --test tests/frontend/orca-plugin-contract.test.mjs \
     plugins/remote-browser/tests/fingerprint-and-persistence.test.cjs \
     plugins/_runtime/tests/cmdc-auth.test.cjs
   (cd plugins/agents-hub && go test -count=1 ./...)
   node scripts/verify-ui-and-agent-contracts.mjs
   ```
   - `ORCA-01..05` 覆盖：清单端口与鉴权、HTML 注入/WS 鉴权、ANSI 清洗与 `status.sh`、`HEAD` + gzip 透传、HTTP/HTTPS `#pairing=` 哈希重写。
   - 契约门禁第 `[8]` 节锁定 `LWT_VOLUMES_ROOT` 隔离与 `isStructuredAgyCredential`；第 `[10]` 节锁定 `plugins/orca` 核心契约。

2. **HTTP / 安全 / 资源完整性在线验收（占位符示例）**：
   - 未鉴权访问 `/plugins/orca/_control/status`、`/plugins/orca/web/web-index.html`、`WS Upgrade` 必须返回 **`401`**；
   - 鉴权后 `GET /plugins/orca/web/` → `302 /plugins/orca/web/web-index.html`；
   - 解析 `web-index.html` 中**全部** `./assets/*` 引用，逐个校验 **HTTP 200** 且 JS 命中 **`Content-Encoding: gzip`**；
   - 鉴权 `WS Upgrade` 返回 **`101 Switching Protocols`**；
   - `POST /api/Plugins/Action {"pluginId":"orca","action":"status"}` 返回 `bridgeHealthy=true orcadHealthy=true cliShim=ok`；
   - `POST /plugins/orca/_control/pair {"mobile":false}` 返回 **`200`**，`{"mobile":true}`（回环无通告地址）返回 **`400`**；
   - 兄弟服务零回归：`/health`、`/plugins/agents-hub/health`、`/plugins/paseo/_control/health` 均 **`200`**。

3. **核心业务 CLI 闭环（执行后务必清理）**：
   - `orca-ide status --json`（确认 `app.running=true`、`runtime.state=ready`、`graph.state=ready`）；
   - `orca-ide diagnostics memory --json`（基线 ~82 MB）；
   - 临时 Git 仓库闭环：`git init` → `orca-ide repo add --path /tmp/orca-qa-repo --json` → `worktree create` → `terminal create --command "echo TOKEN" --keep-open` → `terminal read`（匹配回显）→ `terminal send --text "echo TOKEN2" --enter` → `terminal read`（匹配回显）→ `terminal close` → `worktree rm` → `repo hide --repo <id>` → `rm -rf /tmp/orca-qa-repo`；
   - 注意：`orca-ide terminal` 后续命令使用创建响应里的 `terminal.handle`（`term_...`）。

4. **真机 Chromium（CDP）渲染与零报错验收**：
   - 先用 `Network.setCookie` 写入 `lwt_token`（注意用目标环境 `env/.env.prodfordev.*` 读取）；
   - 打开 `http://<HOST>:<PORT>/plugins/orca/web/web-index.html#pairing=...`；
   - 校验：`Console error == 0`、`Runtime.exceptionThrown == 0`、`HTTP >= 400 == 0`、`WS 101` 收到实包帧、侧栏 `Loading workspaces…` 在 5s 内收敛、截图留证并关闭测试 tab。

### 4.2 容器内跑 `go test` 的零污染自证命令
```bash
BEFORE=$(stat -c '%n:%s:%Y' \
  /app/data/plugins_data/volumes/paseo/home/.gemini/antigravity-cli/antigravity-oauth-token-unified \
  /app/data/plugins_data/volumes/cloudcli/home/.gemini/antigravity-cli/antigravity-oauth-token-unified \
  /root/.gemini/antigravity-cli/antigravity-oauth-token-unified)
(cd plugins/agents-hub && go test -count=1 ./internal/hub)
AFTER=$(stat -c '%n:%s:%Y' \
  /app/data/plugins_data/volumes/paseo/home/.gemini/antigravity-cli/antigravity-oauth-token-unified \
  /app/data/plugins_data/volumes/cloudcli/home/.gemini/antigravity-cli/antigravity-oauth-token-unified \
  /root/.gemini/antigravity-cli/antigravity-oauth-token-unified)
test "$BEFORE" = "$AFTER" && echo "PROVEN_ZERO_LIVE_MUTATION=OK"
```

### 4.3 远程脚本防坑技巧
- SSH 嵌套 `docker exec` 执行多行脚本时，优先用 `shlex.quote(inner)` 或直接 `docker exec -i <container> python3 -` 通过 stdin 传脚本，避免引号/换行被转义破坏。
- `pkill -f "pattern"` 易误杀自身 `bash -lc` 命令，必须写成 `pkill -f "[p]attern"`。
- `env/.env.prodfordev.*` 含多行 SSH 私钥时，解析器需支持 `BEGIN ... PRIVATE KEY` 到 `END ... PRIVATE KEY` 多行块并临时落盘 `0600` 文件、用完立即 `unlink`。
- 在 **Paseo `agy` 会话内**运行单测时，Shell 会继承 `LWT_INGRESS_PREFIX=/plugins/paseo` 与 `LWT_VOLUMES_ROOT=/app/data/plugins_data/volumes`，因此任何测试都必须显式隔离这两个环境变量。

---

## 5. 双节点部署与对齐 SOP

1. **代码同步**：插件文件同时覆盖 `/app/data/plugins/<id>/` 与 `/app/plugins/<id>/`（共享运行时库覆盖 `/app/data/plugins_data/_runtime/lib/`、`/opt/lwt/lib/`、`/app/plugins/_runtime/lib/`）；二进制使用 `cp -> chmod 755 -> mv -f` 原子替换防 `ETXTBSY`。
2. **重启生效**：通过 `POST /api/Plugins/<id>/Restart` 重拉（若当前会话正运行在 `paseo` 进程内，修改 `paseo.js`/`web-proxy.js` 时先确认是否允许短暂断连）。
3. **字节级对齐校验**：在两个节点执行 `sha256sum` 核对关键文件（`agents-hub`、`remote-browser/lib/docker.js`、`orca/lib/web-proxy.js`、`cmdc-auth.js`）哈希一致，并统一核查 `/health` 与各插件 `/health`。
4. **运行时按需安装**：如某节点暂不需要运行 Orca，只需同步 `plugins/orca/` 插件代码（保持未安装态零报错），避免静默拉取 ~291 MB 运行时包。
5. **纯 Node 插件热更必须核对 `lib/`**：`scripts/hot-update-plugin.mjs` 目前不会同步 `lib/` 目录，热更后若行为未变，先比对 `/app/data/plugins/orca/lib/` 与 `/app/plugins/orca/lib/` 的 `sha256sum`，再决定是否手工覆盖并 `POST /api/Plugins/orca/Restart`。

---

## 6. 共性根因与机检门禁映射（ORCA-GATE）

> 由 `scripts/verify-ui-and-agent-contracts.mjs` 的 `verifyOrcaPluginContract()`（第 `[10]` 节）机检，与 `tests/frontend/orca-plugin-contract.test.mjs` 的 `ORCA-05b` 形成「静态守卫 + 行为回归」双保险。

| 门禁 | 共性根因（可复用于任何第三方 Web 客户端插件） | 机检判据 | 反例 / 误报边界 |
| :--- | :--- | :--- | :--- |
| **ORCA-GATE-01** | 上游 Web 客户端缺失 IPC 命名空间时，插件层必须提供同源 shim 止血，且 shim 走既有 RPC 通道而非改 bundle | `plugins/orca/lib/web-proxy.js` 保留 `prop === 'projects'` 注入、`projectsShim` 的 `project.list` / `projectHostSetup.list` / `project.update` 三个方法，以及 `Object.defineProperty(window, 'api'` 拦截 | 若上游已原生实现并删除 shim，门禁会失败 —— 属**预期提醒**，需同步更新本表与 RCA 后再放行 |
| **ORCA-GATE-02** | 对第三方 Fallback Proxy 做防重入/幂等标记时，**禁止 truthy 判断**（Proxy 对未知属性恒返回 truthy） | 源码含 `api.__lwtProjectsPatched === true`，且不含 `api.__lwtProjectsPatched)` 这类 truthy 守卫 | 不限制 `prop === '__lwtProjectsPatched'` 这类字符串比较（get 钩子返回 `true`） |
| **ORCA-GATE-03** | shim 必须在上游修复后自动退让，避免永久接管与升级冲突 | 源码含 `!('projects' in target)`（`in` 探测原生实现） | 用取值 truthy 判断（`target.projects`）会因 Fallback Proxy 恒真而永不退让，属典型退化 |
| **ORCA-GATE-04** | 隔离 `HOME` 的插件必须自带 Git 身份兜底，否则依赖 `git commit` 的上游功能静默失败 | `plugins/orca/lib/orca.js` 含 `path.join(home, '.gitconfig')`、`fs.copyFileSync(sourceGitConfig, targetGitConfig)` 与默认 `user.name` 写入 | 只判 `existsSync` 不写默认身份、或写入失败抛错阻塞启动均不合格 |
| **ORCA-GATE-05** | 经验沉淀与索引同步：排障结论必须落册并被指南 README 登记 | 本册含 `ORCA-GATE-01`/`ORCA-GATE-07` 映射表，`docs/plugin-development-guide/README.md` 登记 `15-orca-plugin-research-build-and-lessons.md` | 仅写 RCA 不更新经验书/索引会导致下一会话重复踩坑 |
| **ORCA-GATE-06** | 移动适配仅由代理注入，保留配对与 WS 垫片，不改上游包 | ORCA-12 检查资源版本、缓存和开关。触控窄屏需同时识别 `[data-app-left-column]` 与 `[data-app-page-column]` | `web-index.html?lwt_mobile=0` 停用 30 天，`?lwt_mobile=1` 恢复。全局 `mobileWorkbenchStyle=off` 优先 |
| **ORCA-GATE-07** | **探活端口必须来自平台实际分配**：进程与端口都不属于自己时，「HTTP 200」是伪阳性 | `scripts/hot-update-plugin.mjs` 的 `remoteProbePort()` 只接受 `instance.allocatedPort`（非 1..65535 整数即抛错），探活前校验 `processId` 切换 + `state === 2`，探活路径取 `manifest.probes.liveness.path` | 任何形式回退清单默认端口（`18105`）都会在端口被其他插件占用的宿主上误判成功；本地 `--local` 模式同样禁止用默认端口代替 `allocatedPort` |
| **ORCA-GATE-08** | **归档态不可 Start**：热更必须在任何写入/上传前用偏好接口预检 | 源码含 `GET /api/Plugins/Preferences` 的 `isArchived` 预检并在命中时抛错中止（先于文件上传） | 擅自替用户「取消归档 + 关自启动」属越权副作用；正确动作是失败提示 + 人工取消归档 + 保留原自启动设置 |
| **ORCA-GATE-09** | **上游工作台移动适配零侵入**：不改上游 DOM/内联样式，只叠加独立 overlay 层，高度由单一 CSS 变量驱动 | `plugins/orca/lib/mobile-workbench.css` 含 `#lwt-mw-collapse`（`position: fixed`、`34px/14px`）与 `--mw-height: calc(var(--lwt-vvh`；`mobile-workbench.js` 含 `lwt-mw-collapse` + `lwt_mw_collapsed` 记忆 + `aria-expanded`；`orca-mobile-browser.test.mjs` 断言零额外行高 | 在上游壳内再插固定高度顶栏、或改写上游 `.titlebar` padding 会被 Tailwind/React 重渲染覆盖，属典型误改 |
| **ORCA-GATE-10** | **跨源 WebSocket 必须显式 403**，未登录仍 401 | `ORCA-02` 断言跨源/`Origin: null` → `403`、无凭据 → `401`、同源 → `101` 且上游 upgrade 计数为 1 | 仅凭 Cookie 放行会让任意来源页面接管本机 `orcad` RPC；`Origin` 缺失按跨源处理 |

### 6.1 验证命令与退出码

```bash
node --test tests/frontend/orca-plugin-contract.test.mjs   # 期望 exit 0（含 ORCA-05b 双样本、ORCA-12 移动资源、ORCA-02 跨源 403）
node --test tests/frontend/orca-mobile-browser.test.mjs    # 无 ORCA_TEST_CDP 时静态门禁照跑，仅浏览器用例 skip
ORCA_TEST_CDP=<cdp-endpoint> ORCA_TEST_CSS=<上游页面样式> \
  node --test tests/frontend/orca-mobile-browser.test.mjs  # 实机 390x844 抽屉/折叠/终端键/旋转回归
node scripts/verify-ui-and-agent-contracts.mjs             # 期望 exit 0，输出 [10] Orca 无头服务端插件契约 全 ok
```

- 失败判据：任一 `check()` 返回 false 即以 exit 1 打印 `FAIL <label> — <reason>`；门禁失败信息中已直接给出修复方向（守卫写法、退让写法、缺失文件路径）。
- 未覆盖边界（待实施）：`pairedWeb` 下 `hostId` 分裂属上游逻辑，插件层未做 hostId 归一化；本轮仅以 shim 让 `orcad` 原生 `hostId: 'local'` 直通，上游统一后需重跑本门禁与实机 CDP 验收。
- 未覆盖边界（待实施）：`ORCA-GATE-07` 的「工作台 HTML/代理脚本就绪」目前只在脚本内做内容校验，缺少离线单测夹具（需要 mock `docker exec` 输出）；`ORCA-GATE-09` 的手势/热区尺寸由被测 CSS 常量断言，未在多种 DPR/字号下做像素级核对。

---

## 7. PFD71 实战：热更新探活、归档启动与移动端零侵入适配 SOP

> 对应案例 §3 第 12–16 条与门禁 `ORCA-GATE-07` ~ `ORCA-GATE-10`。适用于**任何被平台托管、端口由平台动态分配、上游页面不可改**的第三方 Web 工作台插件。

### 7.1 热更新三重探活 SOP（禁止以默认端口为准）

1. **先取平台真值**：`GET /api/Plugins` 读取本插件 `instance.allocatedPort`（PFD71 实测为 `18008`，清单 `network.port` 是 `18105`）与 `processId`/`state`。端口非 1..65535 直接抛错中止，**不许回退清单默认端口**。
2. **PID 切换才算重启成功**：`processId` 变化且 `state === 2`（Running）才继续；仅 `/Restart` 返回 2xx 不算证据。
3. **内容就绪而非状态码即成功**：探活需命中工作台 HTML（含注入代理脚本标记，如 `__lwt_shim.js` / `__lwt_mobile.js`）而非裸 `/health` 200 —— 端口被 `ao-vis` 等邻居插件占用时，`/health` 或首页都可能返回别人的 200。
4. **归档先解档、原样回填偏好**：命中 `isArchived` 时先取消归档 → `Start` → 按**原值**回填 `autostart`；热更脚本本身只预检并失败退出，偏好改动由操作者显式执行。
5. **判据反例（误报信号）**：脚本打印「健康探活 ok」但聊天气泡/移动样式无变化、容器内 `ss -tlnp` 显示该端口属于别的 PID、`sha256sum` 两侧不一致 —— 三者任一命中即判定探活伪阳性，回退到 §7.1 第 1 步重新取证。

### 7.2 零侵入移动端适配设计红线

| 红线 | 正确做法 | 反例（本次已踩） |
| :--- | :--- | :--- |
| 不改上游样式属性 | 所有覆盖写在插件自有 CSS，选择器落在上游稳定 `data-*` 钩子（`[data-app-left-column]` / `[data-app-page-column]` / `[data-right-sidebar-open]`） | 改 `.titlebar { padding: ... }` 会被 Tailwind 工具类或 React 重渲染覆盖 |
| 不新增行高 | 工具条与把手全部 `position: fixed` overlay，页面高度只由 `--lwt-vvh`/`--mw-height`（扣 `env(safe-area-inset-*)`）决定，**额外行高 0px** | 在 LWT 宿主壳内再插 48px 顶栏 → 三层顶栏浪费垂直空间 |
| 侧栏抽屉化 | 左右独立抽屉（可各自开合、互斥关闭）+ 遮罩 + `Escape` + 边缘滑动（距边 ≤24px，位移阈值 `max(50, 2*dy)`），窄屏 `max-width: 86vw` | 侧栏固定 `220px` → 390px 屏主区只剩 169px；`.app-layout` 固定 `100dvh` → 底部溢出 |
| 把手最小可用 | 顶部居中贴边折叠把手：**34x14 可见体 + `::before` 扩到隐形热区**，`sessionStorage`（`lwt_mw_collapsed`）记忆，`aria-expanded`/`aria-label` 同步，抽屉打开时隐藏；工具图标统一 `18x18` 等线宽 SVG，落 `30x30` 视觉框，`::before` 补足 **44x44** 触控热区 | 图标各自不同 `stroke-width`/尺寸、热区靠布局撑开、折叠态未持久化导致刷新后反复展开 |
| 键盘只服务终端 | 快捷键仅在焦点位于 `.xterm textarea.xterm-helper-textarea` 时显示与派发（`keydown`+`keyup` 成对），并 `pointerdown` 阻止抢焦点 | 把 Ctrl/Tab 派发给聊天输入框会毁掉编辑体验 |
| 降级而非破页 | 结构不满足（缺列/互相嵌套）加 `lwt-mw-degraded` 并卸载注入；窄屏 matchMedia 变化、上游节点被替换时重建 | 直接对缺失节点加样式导致 JS 报错白屏 |

### 7.3 复现与验收

- 静态门禁（无浏览器依赖）：`node --test tests/frontend/orca-mobile-browser.test.mjs`，断言折叠把手几何常量、`--lwt-vvh` 满高、`sessionStorage` 记忆与 `aria-expanded`、图标等线宽。
- 实机门禁：设置 `ORCA_TEST_CDP` + `ORCA_TEST_CSS`（上游真实页面样式），在 390x844 触控视口断言主区宽度 = 390、`.app-layout` 高度 = 视口高度、折叠把手 `top === 0` 且展开/收起可切换、`bar` 在折叠态 `pointer-events: none`、终端快捷键派发 `Escape`、旋转到 844x390 自动卸载。
- 失败判据：任一断言失败即 exit 1；若上游重构了 `data-*` 钩子，先更新 `ORCA-GATE-09` 映射与本表，再改实现（**禁止**为通过测试在测试里放宽几何断言）。
