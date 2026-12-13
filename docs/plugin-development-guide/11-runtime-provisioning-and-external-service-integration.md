# 11. 运行时自准备插件与外部服务集成（在线安装依赖 · 原生模块 · 嵌入式 Web UI）

> **文档标识**：`LWT-GUIDE-PLUGIN-011`
> **所属体系**：[LinuxWebTool 插件开发全景规范与工程指南](./README.md)
> **前置依赖**：[01. 架构与元数据契约](./01-architecture-and-manifest-spec.md)、[02. UI 模式与 Webview 集成](./02-ui-modes-and-webview-integration.md)、[03. 网络 Ingress](./03-network-ingress-and-stealth-tunnel.md)
> **核心目标**：在不修改容器镜像、不新增容器依赖的前提下，用插件数据卷承载第三方运行时与依赖，把外部 Web 服务接入插件体系，并把它的能力暴露给工作流与本平台的其他插件。
> **实证来源**：`plugins/cloudcli`（CloudCLI 自托管）从零开发至 Dev 环境浏览器验收的全过程，2026-12-13。

---

## 1. 适用与不适用场景

| 场景 | 是否适用本分册 |
| :--- | :--- |
| 目标依赖不在镜像里（Node/Python 包、CLI 工具、第三方前端产物） | ✅ 适用 |
| 目标服务自带上游 npm/Docker 发布，可版本化安装 | ✅ 适用 |
| 需要守护一个非 LWT 技术栈的长期进程 | ✅ 适用 |
| 仅仅是本仓库内 Go/C# 源码编译的插件 | ❌ 用 [01](./01-architecture-and-manifest-spec.md) 的 `build` 块 |
| 能在镜像里 `apk add` 且体积可控的基础工具 | ⚠️ 优先改镜像，本方案是「不能改镜像」时的退路 |

**判断准则**：如果安装耗时以分钟计、依赖体积以百 MB 计、且需要版本回滚，就用本分册的「运行时自准备」形态；否则用标准 `build` 或镜像内置。

---

## 2. 总体形态：引导脚本 + 桥接进程 + 自管运行时

```mermaid
graph LR
    SUP["LWT Supervisor<br/>(Resident 监护)"]
    BOOT["hooks/boot.sh<br/>(Bash 引导)"]
    BR["bridge.js<br/>(Node 桥接, 127.0.0.1:port)"]
    VOL["LWT_VOLUME_DIR/runtime<br/>(Node + 依赖 + 版本目录)"]
    EXT["外部服务子进程<br/>(0.0.0.0:独立端口)"]
    UI["ui/index.html<br/>(控制台 + 嵌入式工作区)"]

    SUP -->|"exec, 只做短时引导"| BOOT
    BOOT -->|"解析或下载运行时"| VOL
    BOOT -->|"exec"| BR
    BR -->|"installer 异步 npm"| VOL
    BR -->|"spawn / health / restart"| EXT
    UI -->|"平台 ingress + JWT"| BR
    UI -->|"内嵌 iframe"| EXT
```

三条硬性分工，混用任一条都会出问题：

1. **`boot.sh` 只做秒级工作**。它能下载一个 Node tarball（几十秒），但**绝不能**在里面跑 `npm install`（分钟级）。原因见 §3.1。
2. **桥接进程拥有全部控制面**：安装、配置、进程守护、能力代理。外部服务不直接对平台暴露任何东西。
3. **外部服务跑在独立端口**，浏览器直连；不要试图让它走 `/plugins/<id>/` 子路径（§5）。

---

## 3. 生命周期与超时：把长任务挪出动作与启动路径

### 3.1 平台会替你设时限（实测数据）

| 位置 | 限制 | 代码依据 |
| :--- | :--- | :--- |
| 插件自定义动作 | `PluginResiliencePipeline` 默认 **30 秒** | `PluginManager.Actions.cs` → `GetOrCreate(pluginId)` |
| 启动就绪探针 | **15 秒**内未响应则降级 `Degraded` | `PluginReadinessProber.ProbeAsync` |
| 操作协调器 | 并发 4，排队 2 秒 | `PluginOperationCoordinator` |

**结论**：安装、升级、批量依赖拉取**必须**做成「提交任务 → 返回 jobId → 轮询状态」，绝不能挂进动作或启动路径。

```js
// 正确：202 + jobId，后台跑
'POST /install': async (_req, res) => {
  if (jobs.active) return json(res, 409, { ok: false, error: 'install already running', jobId: jobs.active });
  const job = jobs.create('install');
  jobs.active = job.id;
  installCloudcli(jobs, job.id)
    .catch((err) => jobs.update(job.id, { state: 'failed', error: String(err && err.message) }))
    .finally(() => { jobs.active = null; });
  json(res, 202, { ok: true, jobId: job.id });
}
```

```js
// 错误：动作里同步 npm install，30 秒必超时，且 UI 无任何进度
```

### 3.2 任务注册表要能识别僵尸

桥接进程被重启（插件重启、容器重启）后，磁盘上的 `jobs.json` 仍写着 `running`，但背后已无进程。**初始化时惰性对账**，否则 UI 永远转圈：

```js
for (const [id, job] of Object.entries(this.jobs)) {
  if (job.state === 'running' || job.state === 'queued') {
    this.jobs[id] = { ...job, state: 'interrupted', error: 'bridge restarted during install' };
  }
}
```

### 3.3 安装流程必须版本化 + 原子切换

```
runtime/
  node/                 # 受管 Node（可被系统 Node 顶替，见 §4.2）
  versions/<ver>/       # 每个版本一棵独立依赖树
  current -> versions/<ver>   # 软链
  state.json
```

顺序固定：**装到新版本目录 → 打补丁 → 校验 → 翻转软链 → 清理旧版本**。任何一步失败都不影响 `current` 指向的旧版本，回滚 = 把软链指回去。

翻转要处理两类文件系统差异：

```js
const tmpLink = `${CURRENT_LINK}.${process.pid}.tmp`;
fs.symlinkSync(path.relative(RUNTIME_DIR, target), tmpLink, 'dir');
try {
  fs.renameSync(tmpLink, CURRENT_LINK);          // POSIX / 多数 overlay
} catch {
  fs.unlinkSync(CURRENT_LINK);                    // Windows 与部分 overlay 不能覆盖已有软链
  fs.renameSync(tmpLink, CURRENT_LINK);
}
```

---

## 4. 运行时准备：别假设镜像里有东西

### 4.1 先探测，再决定用什么

生产镜像与开发镜像的能力差异极大（实测同一时刻）：

| | 生产 `linuxwebtool` | 开发 `linuxwebtool-dev` |
| :--- | :--- | :--- |
| `node` / `npm` | ❌ 无 | ✅ 有 |
| `python3` | ❌ 无 | ✅ 有 |
| `curl` | ❌ 无 | ❌ 无（只有 `wget`） |
| `git` / `rg` | ❌ 无 | ✅ 部分 |
| `/usr/local/bin` | 宿主同路径**只读**挂载，里面的 `node` 是指向容器内不存在路径的坏链 | 正常 |

**推论**：
- 一律用 `wget`，不要用 `curl`。
- 不要用 `command -v node` 判断「Node 可用」就信任，`/usr/local/bin/node` 可能是个坏链——要实际执行 `--version` 验证。
- 生产必须先走「下载受管 Node」分支，这条分支必须单独实测（开发环境会自动落到系统 Node，掩盖问题）。

### 4.2 运行时解析要分层且如实上报来源

```js
function resolveNode() {
  if (nodeInstalled()) return { bin: NODE_BIN, managed: true, version: nodeVersion() };
  return { bin: process.execPath, managed: false, version: process.version };  // 系统 Node 兜底
}
```

状态接口同时暴露 `nodeInstalled`（受管是否装了）、`nodeAvailable`（有无可用 Node）、`nodeSource`（`managed|system`）。**这三者不能合并成一个布尔量**——开发镜像自带 Node，合并后会把「已装好外部服务」误显示成「运行时缺失」（本项目实际踩过，见 §9）。

### 4.3 Node tarball 镜像选择

生产宿主可能连不上 GitHub 与 `objects.githubusercontent.com`（实测超时），但 npmmirror 可达：

```
https://registry.npmmirror.com/-/binary/node/v22.24.0/node-v22.24.0-linux-x64-musl.tar.gz   # 优先
https://unofficial-builds.nodejs.org/download/release/v22.24.0/node-v22.24.0-linux-x64-musl.tar.gz  # 回退
```

Alpine 必须用 `musl` 变体（`unofficial-builds` 提供，官方站点不一定有对应架构）。x64 与 arm64 都要覆盖，按 `uname -m` 选择。

---

## 5. 原生模块：musl 是最大的坑

### 5.1 问题本质

npm 生态的原生模块（`node-pty`、`better-sqlite3` 等）预编译产物通常是 **glibc**。在 Alpine（musl）上：

| 模块 | 现象 | 原因 |
| :--- | :--- | :--- |
| `better-sqlite3` | `install` 阶段失败 | `prebuild-install` 从 GitHub Release 拉包失败 → 回退 `node-gyp` 编译 → 容器无 `python3`/`make` |
| `node-pty@1.2.0-beta.x` | **加载成功，spawn 时 SIGSEGV** | 包内只有 `prebuilds/linux-x64/pty.node`（glibc），没有 musl 变体；`node scripts/prebuild.js` 只按 `platform-arch` 找，永远不会选 musl |
| `bcrypt` | 正常 | 包内同时带 `bcrypt.glibc.node` 与 `bcrypt.musl.node` |

**最危险的是 `node-pty`**：`require` 不报错，只有真正 spawn 时才崩，很容易在「启动成功」的假象里漏掉。

### 5.2 两条修复路径

**路径 A（推荐）：换用带 musl 预编译的 fork**

`@homebridge/node-pty-prebuilt-multiarch` 的 tarball 里同时包含：

```
prebuilds/linux-x64/pty.node
prebuilds/linux-musl-x64/pty.node
prebuilds/linux-musl-arm64/pty.node
```

安装后覆盖目标文件即可（实测 spawn 正常）：

```bash
npm pack @homebridge/node-pty-prebuilt-multiarch@0.15.0
tar -xzf *.tgz -C cache
cp cache/package/prebuilds/linux-musl-x64/pty.node \
   versions/<ver>/node_modules/node-pty/prebuilds/linux-x64/pty.node
```

**路径 B（兜底）：容器内编译**

`apk add build-base python3 linux-headers` 后 `npm_config_build_from_source=true npm rebuild node-pty`，实测 1 分钟内成功。代价是要求工具链存在——与「不改镜像」目标冲突，只能作为降级手段。

### 5.3 二进制镜像必须显式配置

`prebuild-install` 支持镜像环境变量，否则只能走 GitHub（不可达）：

```js
env.npm_config_better_sqlite3_binary_host_mirror = 'https://registry.npmmirror.com/-/binary/better-sqlite3';
env.npm_config_node_pty_binary_host_mirror = 'https://registry.npmmirror.com/-/binary/node-pty';
```

> npm 会对无法识别的 `npm_config_*` 打 `Unknown env config` 警告——**是警告，不是错误**，`prebuild-install` 仍会读取。不要为了消除警告去掉它。

### 5.4 安装后必须做真实探针

静态 `require` 不够。校验脚本要**实际 spawn 一次 PTY**：

```js
const p = pty.spawn('/bin/sh', ['-lc', 'echo PTY_OK'], { name: 'xterm-color', cols: 80, rows: 24 });
let out = '';
p.onData((d) => { out += d; });
setTimeout(() => { p.kill(); console.log(out.includes('PTY_OK') ? 'PROBE_OK' : 'PROBE_NO_OUTPUT'); }, 1500);
```

非 Linux 宿主（Windows 开发机）要换成 `cmd.exe /c echo PTY_OK`，并在 Linux 之外**跳过 musl 补丁**，否则本地自测会假失败。

---

## 6. 外部服务子进程守护

### 6.1 环境隔离：HOME 与配置目录全部指向数据卷

第三方 CLI 会读 `~/.xxx`。若 `HOME` 指向容器默认值，重启/升级即丢登录态。启动子进程时统一重定向：

```js
env.HOME = path.join(VOLUME, 'home');
env.XDG_CONFIG_HOME = path.join(env.HOME, '.config');
env.XDG_DATA_HOME = path.join(env.HOME, '.local', 'share');
env.CLAUDE_CONFIG_DIR = path.join(env.HOME, '.claude');
env.CODEX_HOME = path.join(env.HOME, '.codex');
```

同一套目录同时用于「CLI 登录态」与「第三方服务自身的 SQLite」。

### 6.2 凭据注入不要走 `manifest.Environment`

平台的 `PluginEnvironmentSanitizer` 会按名称正则丢弃含 `PASSWORD|SECRET|TOKEN|KEY|JWT|CREDENTIAL|PRIVATE|AUTH` 的变量，只有出现在 `plugin.json` 的 `environment` 里才放行。把密钥写清单 = 写进 Git。

**正确做法**：密钥存数据卷 `secrets.json`（0600），由桥接在 `spawn` 时注入子进程环境：

```js
const secrets = loadSecrets();
if (secrets.anthropicApiKey) env.ANTHROPIC_API_KEY = secrets.anthropicApiKey;
```

**验证方法**（实测有效）：

```bash
cat /proc/<child-pid>/environ | tr '\0' '\n' | grep -c ANTHROPIC_API_KEY   # 应为 1
# 清除密钥并重启后应为 0
```

### 6.3 自动重启要有上限

```js
child.on('exit', (code) => {
  if (!stopping && code !== 0) {
    if (autoRestarts < MAX_AUTO_RESTARTS) {           // 3 次
      const delay = 1000 * ++autoRestarts;             // 线性退避
      setTimeout(() => this.start(), delay);
    }
  }
});
```

无限重启会把日志刷爆并掩盖真实故障；LWT 的 Resident 监护本身还会在外层再兜一次。

### 6.4 就绪判定用 HTTP，而不是「进程还活着」

启动后轮询 `GET /health`（1.5 s 超时、60 s 上限），成功才置 `running`。否则会出现「插件显示运行中，访问 502」的假象。

---

## 7. 网络形态：为什么不能走子路径

### 7.1 三条硬约束

1. **宿主保留路由短路**：`/api/`、`/app/`、`/assets/`、`/terminal`、`/health` 一律不进插件 Ingress（`HostReservedRoutes.IsReserved`）。
2. **LWT Ingress 不做响应体改写**：`http_reverse_proxy` 只转发请求；`duplex_stream` 也不 `stripPrefix`。
3. **第三方前端普遍用根相对路径**：`/assets/*.js`、`/api/*`、`/ws`、`/sw.js`。

三者叠加的结论：**不能把带有根相对前端的外部服务挂到 `/plugins/<id>/`**。官方 nginx 方案靠 `sub_filter` 改写 HTML/JS 文本，LWT 没有这条能力。

### 7.2 正确做法：独立端口 + 浏览器直连

```json
"network": { "mode": "port", "port": 18085 }
```

- 桥接（控制面）监听 `127.0.0.1:$PORT`，只被平台与本机访问。
- 外部服务（数据面）监听 `0.0.0.0:18086`，浏览器经发布端口直连。
- 端口池范围 `18000~18999`，但**开发容器的发布区间只有 `18080-18090`、`10801-10815`**。选端口先查 `deploy-remote.ps1` 的 `-p` 映射，否则浏览器连不上。

### 7.3 嵌入式展示：宿主 iframe 不给 `allow-popups`

宿主 Webview 的 sandbox 是：

```html
sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"
```

**没有 `allow-popups`**，因此插件页面里的 `window.open()` 会被 Chromium 直接拦截：

```
Blocked opening 'http://…:18086/' in a new window because the request was made in a
sandboxed frame whose 'allow-popups' permission is not set.
```

**替代方案**：在插件页内自己弹一个全屏 iframe 工作区（外部服务与本页不同源，跨域没问题；只有 `window.open` 受限）：

```html
<div class="workspace" id="workspace">
  <div class="workspace-bar">
    <span class="url" id="workspace-url"></span>
    <button id="btn-ws-reload">⟳ 重新载入</button>
    <button id="btn-ws-close">✕ 关闭</button>
  </div>
  <iframe id="workspace-frame" data-src="" referrerpolicy="no-referrer"></iframe>
</div>
```

> 不要为此修改宿主的 sandbox 属性——那会影响所有插件，属于全局安全面变更。插件内部自解更内聚。

---

## 8. 能力暴露给工作流与其他插件

### 8.1 桥接层代理，密钥不出服务端

第三方服务通常自带 API Key 体系。不要在调用方配置密钥，也不要设全局 `API_KEY` 环境变量——那会要求浏览器所有 `/api` 请求都带 `x-api-key`，直接把 Web UI 弄挂。

```js
// 桥接持有密钥，调用方只认平台身份
'POST /agent/run': async (req, res) => {
  const body = await readBody(req);
  if (!loadSecrets().agentApiKey) return json(res, 409, { ok: false, error: 'no upstream API key configured' });
  const result = await upstream.runAgent(pick(body, ALLOWED_FIELDS), timeoutMs);
  …
}
```

### 8.2 桥接自身的鉴权

两条通道足够：

```js
// 1. 桥接令牌：给工作流与其他插件（存 secrets.json，不回显）
if (bridge === secrets.bridgeToken) return true;
// 2. 平台 JWT：插件页与 ingress 已认证，这里做结构校验防端口直扫
const isJwt = (v) => v.split('.').length === 3 && v.length > 40;
return [bearer, direct, cookieToken].some(isJwt);
```

### 8.3 上游「假成功」必须翻译成错误

实测 CloudCLI：未登录时 `POST /api/agent` 返回 **HTTP 200**，正文 `success: true`，`messages[0].content = "Not logged in · Please run /login"`，`tokens.totalTokens = 0`。

直接透传 = 调用方拿到「成功」却没有结果。桥接层要判定并转码：

```js
const producedNothing = messages.length === 0 && !tokens.totalTokens;
const providerError = messages.find((m) => m.kind === 'error')
  || (upstream.error ? { content: upstream.error } : null)
  || (/not logged in|unauthori[sz]ed|not authenticated/i.test(JSON.stringify(messages)) ? messages[0] : null);
if (producedNothing || providerError) {
  return json(res, 502, { ok: false, error: providerError?.content, hint: 'authenticate the provider CLI first', sessionId });
}
```

### 8.4 给别人调用的三种方式

| 方式 | 用法 | 适用 |
| :--- | :--- | :--- |
| 工作流 `Http` 步骤 | `url: http://127.0.0.1:<bridge>/agent/run`，`body` 为 JSON | 定时/编排任务 |
| `POST /api/Plugins/Invoke` | `pluginId` + `actionOrPath` + `payload` | 插件互调 |
| 直连 HTTP | 带 `X-CloudCLI-Bridge-Token` | 脚本与外部集成 |

工作流步骤的超时在 `step.timeoutSeconds`，长任务要给到 900 秒以上。

---

## 9. 状态语义：三个布尔量，不要合并

本项目真实缺陷：UI 把「受管 Node 未安装」当成「运行时缺失」，而 CloudCLI 明明已经装好并在运行。

```js
runtime: {
  nodeInstalled,        // 受管 Node 是否在数据卷
  nodeAvailable,        // 有没有可用 Node（含系统）
  nodeSource: 'managed' | 'system',
  cloudcliInstalled,    // 外部服务依赖树是否就位
  activeVersion,        // current 指向的版本
}
```

按钮可用性据此分档：`安装` 只看 `nodeAvailable`；`启动` 需 `nodeAvailable && cloudcliInstalled`；`打开` 需进程 `state === 'running'`。

**通用经验**：任何一个「就绪」判断，只要涉及两个以上独立前置条件（运行时、依赖、进程），就应拆成独立字段对外暴露，让 UI 与调用方自己组合。

---

## 10. 调试与验收清单

### 10.1 开发期快速迭代

| 目标 | 动作 | 耗时 |
| :--- | :--- | :--- |
| 改 `ui/` | 部署脚本 `-FrontendOnly`，然后 bust iframe 缓存 | ~5 s |
| 改 `lib/*.js` | `-Mode Dev` 重建（插件同步到 `/app/plugins`，再复制到 `/app/data/plugins/<id>`） | ~50 s |
| 只验证桥接逻辑 | 本机 `CLOUDCLI_VOLUME_DIR=<tmp> PORT=18099 node lib/bridge.js` | 秒级 |

**关键坑**：插件运行时代码在 `/app/data/plugins/<id>`，而部署只更新 `/app/plugins/<id>`。改完必须显式同步：

```bash
cp -rf /app/plugins/<id>/. /app/data/plugins/<id>/
```

否则会出现「代码改了、行为没变」。同理，Webview iframe 有缓存，验收时要给 `src` 加时间戳参数或点「刷新」。

### 10.2 用 Python 做容器内 API 冒烟

开发容器**没有 `curl`**，只有 `wget`。复杂请求用 `urllib`：

```python
import json, urllib.request, urllib.error

def call(method, path, token=None, body=None, timeout=180):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request('http://127.0.0.1:5270' + path, data=data, method=method)
    if data is not None: req.add_header('Content-Type', 'application/json')
    if token: req.add_header('Authorization', 'Bearer ' + token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode('utf-8', 'replace')
```

登录用数据卷里的 `admin.json`：

```python
pw = json.load(open('/app/data/admin.json')).get('generatedPassword') or ''
```

> 部署脚本 `-RemoteExec` 走 SSH 单引号包裹，嵌套引号极易被 shell 吃掉。稳妥做法：本地写脚本 → base64 → 远端 `base64 -d` 落地 → 执行。

### 10.3 浏览器验收要点

| 检查项 | 通过标准 |
| :--- | :--- |
| 插件卡片 | 状态 `运行中`，端口正确，`视图` 按钮可点 |
| 控制台 | 三个状态徽标（桥接 / 运行时 / 外部服务）与真实状态一致 |
| 嵌入式工作区 | 打开后外部服务完整可交互，关闭后 iframe 置 `about:blank` |
| Console | 无未捕获 `pageerror`；预期内的 4xx 会显示为资源错误，不算缺陷 |
| 视口 | 插件根元素 `scrollHeight === clientHeight`，无外层外溢 |
| 凭据 | 保存密钥后接口只回 `true`，页面不回显原文 |

---

## 11. 常见故障速查

| 症状 | 根因 | 修复 |
| :--- | :--- | :--- |
| 安装动作 30 秒超时 | 长任务放进自定义动作 | 改异步任务 + 轮询 |
| `prebuild-install` 卡住/失败 | GitHub 不可达 | 配 npmmirror 二进制镜像 |
| PTY `Segmentation fault` | 用了 glibc 版 `pty.node` | 换 musl 预编译（§5.2） |
| 终端可用但插件页 404 | 只更新了 `/app/plugins` | 同步到 `/app/data/plugins` |
| 点击「打开」无反应 | `allow-popups` 被 sandbox 拦 | 改内嵌 iframe 工作区 |
| 外部服务 502 但进程在 | 端口未发布 / 只监听回环 | 端口落发布区间，监听 `0.0.0.0` |
| 调用方收到「成功但空」 | 上游 200 假成功 | 桥接层判定并转 502 |
| 重启后 `running` 永不结束 | 任务注册表未对账 | 启动时标记 `interrupted` |
| 更新清单后凭据消失 | 密钥写进 `manifest.Environment` | 移到 `secrets.json` + spawn 注入 |
| 浏览器能开但 API 401 | 设了全局 `API_KEY` | 删除该变量，改用用户级密钥 |

---

## 12. 落地模板

可直接复制的骨架（本项目 `plugins/cloudcli` 即此结构）：

```
plugins/<id>/
├── plugin.json          # Resident + Bash 引导 + port 桥接 + ingress(platform_session)
├── hooks/
│   ├── boot.sh          # 运行时解析/下载 → exec bridge
│   └── status.sh        # 卡片诊断动作，输出单行 JSON
├── lib/
│   ├── bridge.js        # 路由表 + 鉴权 + 任务提交
│   ├── config.js        # config.json + secrets.json(0600) + publicView
│   ├── runtime.js       # 版本目录/软链/补丁/体积
│   ├── installer.js     # 异步 job：npm → patch → verify → activate → prune
│   ├── supervisor.js    # 子进程 + /health + 退避重启 + 日志环
│   └── upstream-api.js  # 透传 + 密钥注入 + 假成功转码
├── ui/index.html        # 零构建 ESM 控制台 + 嵌入式工作区
├── run/.gitkeep
└── storage/.gitkeep
```

`plugin.json` 要点：

```json
{
  "profile": "Resident",
  "runtime": "Bash",
  "entrypoint": "hooks/boot.sh",
  "network": { "mode": "port", "port": 18085, "portEnv": "PORT", "portConflictPolicy": "avoid" },
  "ingress": { "enabled": true, "scope": "standard", "routes": [{
    "match": { "path": "/", "pathType": "Prefix" },
    "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
    "security": { "auth": "platform_session" },
    "transport": { "mode": "http_reverse_proxy" }
  }]},
  "resources": { "limits": { "cpu": "2000m", "memory": "1536Mi", "pids": 400 } }
}
```

> `pids` 不要用默认值：第三方服务的子进程树（CLI、MCP server、编译过程）很容易超过 50。

---

## 13. 验收基线（可复用的判定表）

| 编号 | 检查 | 判定 |
| :--- | :--- | :--- |
| A1 | 干净数据卷启动 | 桥接在 60 s 内 `/health` 200，插件 `Running` |
| A2 | 异步安装 | `POST /install` 返回 202；轮询出现 `npm → patch → verify → activate`；全程插件不退出 |
| A3 | 断网（GitHub 不可达） | 安装仍成功 |
| A4 | 删除 `runtime/versions` 后重启 | 可重新安装，旧配置（`config.json`/`secrets.json`/`home/`）不受影响 |
| A5 | 密钥生命周期 | 写入后子进程环境含该变量；清空并重启后不含；接口始终不回显 |
| A6 | 外部服务 | `/health` 200；浏览器可完整交互 |
| A7 | 能力代理 | 上游正常时返回结果；上游未认证时返回 502 + 可读 hint |
| A8 | 凭据扫描 | `node .githooks/security-gate.cjs --full` 通过 |
| A9 | 卸载 | 端口释放；数据卷目录可安全删除 |
