# 多 Agent 远程浏览器与 MCP 统一验证手册 (Multi-Agent Browser MCP Verification Playbook)

> **文档定位**：多 Agent（`claude` / `cmdc` / `codex` / `dsh` / `opencode` / `gemini` / `qwen`）远程浏览器验收的标准作业流程（SOP）。
> **关联文档**：
> - [`docs/remote-browser-plugin-feasibility-and-architecture-plan.md`](../remote-browser-plugin-feasibility-and-architecture-plan.md)（可行性审查与架构落地方案）
> - [`docs/testing/live-acceptance-sop.md`](../testing/live-acceptance-sop.md)（在线验收 SOP，含 `UI-03` 浏览器实机验收）
> **安全约定**：严格遵循 `AGENTS.md` Section 7 凭据与内网地址脱敏规则。文中一律使用 `<HOST>`、`<ADMIN_PASSWORD>`、`127.0.0.1`、`example.com` 等占位符，**严禁**将任何真实内网 IP、真实密码、真实 SSH 端口或真实令牌写入本仓库。

---

## 1. 架构与核心入口

整个验证链路由两个常驻插件协同构成：**`remote-browser`（远程浏览器桥接）** 与 **`agents-hub`（多 Agent MCP 统一分发）**。

### 1.1 `remote-browser` 端口拓扑

`remote-browser`（`plugins/remote-browser/`，`manifestVersion: 3`，`runtime: Bash`，入口 `hooks/boot.sh`）本身是一个轻量的 Node 桥接守护，**所有监听均绑定 `127.0.0.1`**，通过 LWT `ingress` 对外暴露且校验 `platform_session`。

| 端口 | 监听 | 用途 | 暴露面 |
| :--- | :--- | :--- | :--- |
| **`18091`** | `127.0.0.1` | 控制面 Control API（`/health`、`/status`、`/start`、`/stop`、`/lock`、`/ui`）与 `/_control` 控制平面 | 经 ingress `controlPlane` 暴露（`stripControlPrefix` + `platform_session`） |
| **`18092`** | `127.0.0.1` | Web 画面代理（noVNC 子路径转发、注入 `__lwt_shim.js`、WebSocket 升级鉴权） | 经 ingress `subpath_proxy` 暴露（`platform_session`，带 Cookie/Location 重写） |
| **`18093`** | `127.0.0.1` | **仅回环 CDP 代理**（Host 规范化、`/json/*` 的 `webSocketDebuggerUrl` 改写、控制权 `423 Locked` 拦截、空闲唤醒） | **不注册任何 ingress 路由**，仅供本机 Agent 直连 |
| **`18094`** | `127.0.0.1` | Sidecar 内部 noVNC Web 端口（`NOVNC_PORT`） | 仅 Sidecar 内部，桥接转发 |
| **`18095`** | `127.0.0.1` | Sidecar 内部 CDP 端口（`CDP_PORT`，Chromium `--remote-debugging-address=127.0.0.1`） | 仅 Sidecar 内部，桥接转发 |

- **Sidecar 隔离**：独立容器 `lwt-browser-<env>`，**仅共享 `net` namespace**（共享 Loopback：`--net=host` 或 `--network container:<lwt-container>`），文件系统 `mnt`、进程与内存 `pid`+`cgroup` 完全隔离；`--shm-size`（默认 2048MB）、`--memory`（默认 2048MB）、持久化 Profile 卷 `lwt-browser-<env>-profile` 挂载到 `/data/agent-profile`。
- **人工接管**：控制权状态机 `IDLE ⇄ AGENT ⇄ HUMAN`（`control-lock.js`）。用户接管期间 CDP 代理对 Agent 写操作（如 `/json/new`、`Input.*` 等）返回 `423 Locked`，只读查询仍放行。

### 1.2 `agents-hub`（端口 `18084`）

`agents-hub`（`plugins/agents-hub/`，Go 编译产物 `agents-hub`，`--listen 127.0.0.1:{port}`）以 `.agents` 为单一事实来源，额外承担 **MCP 服务库** 能力：

- **统一 MCP 服务库**：非敏感目录存 `mcp_servers.json`（`servers` + `bindings`），敏感值（`env`/`headers` 中键名命中 `key|token|secret|pass|auth|cookie`）隔离存放于 `mcp_secrets.json`（`mode 0600`，目录中仅以 `"***"` 打码，公共视图永远脱敏），已下发条目记账于 `mcp_managed.json`。
- **MCP × Agent 批量分发矩阵**：同一份 `bindings`（`mcpId -> agentIds[]`）驱动一份服务渲染到所有已安装 Agent 的原生配置文件中，渲染是非破坏性的（保留用户手写键、托管块之外原样保留）。
- **内置浏览器预设**：`lwt-browser-playwright`（`npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:18093`）与 `lwt-browser-devtools`（`npx -y chrome-devtools-mcp@latest --browserUrl http://127.0.0.1:18093`），直指 supp 连仅回环 CDP 端口。
- **关键 REST 端点**：
  - `GET /agents`、`GET /mcp`（均带 60s TTL 缓存，`?refresh=1` 强制并发重探）
  - `PUT /mcp/servers/{id}`、`DELETE /mcp/servers/{id}`、`POST /mcp/import`
  - `PUT /mcp/bindings`、`GET /mcp/preview`、`POST /mcp/sync`

---

## 2. 多 Agent 真实 MCP 配置格式对照表

`agents-hub` 的 `DefaultTargets()` 为每个 Agent 解析出真实的配置文件路径与渲染格式。下表是**各 Agent CLI 真正读取与识别的原生格式**（也正是 `POST /mcp/sync` 写入的目标）：

| Agent ID | 配置文件路径 | 渲染格式 (`format`) | 关键结构 / 字段要点 |
| :--- | :--- | :--- | :--- |
| **`claude`** | `~/.claude.json`（CloudCLI 场景改写为房子的 `$CLAUDE_CONFIG_DIR/.claude.json`，并在 `ExtraPaths` 镜像回 `~/.claude.json`） | `json:mcpServers` | 顶层 JSON 对象，写入 `mcpServers.<id>`；stdio 写 `command`/`args`/`env`，http 写 `type`/`url`/`headers` |
| **`cmdc`** | `~/.commandcode/mcp.json` | `json:cmdc-mcpServers` | 顶层 `mcpServers.<id>`；**必须包含 `transport` 与 `enabled: true`**（stdio 为 `"transport":"stdio"` + `command`/`args`/`env`，http 为 `"transport":"http"` + `url`/`headers`）；否则 `cmdc mcp list` 会显示为未启用 |
| **`dsh`** | `$DSH_HOME/profiles/web/cordis.patch.yml`（`DSH_HOME=<LWT_VOLUME_DSH>/home`，额外镜像 `~/.dsh/profiles/web/cordis.patch.yml`） | `yaml:dsh-cordis` | 顶层 YAML 数组，托管块 `# BEGIN LWT_AGENTS_HUB_MCP` / `# END LWT_AGENTS_HUB_MCP` 内为 `- insert: - id: lwt-mcp-<name> / name: '@deepseek-ai/dsh-mcp-client' / config: (serverName, transport, command/args/env/cwd 或 streamable-http 的 url/headers)`；`serverName` 限制为 `[A-Za-z0-9_-]{1,32}` |
| **`codex`** | `~/.codex/config.toml`（CloudCLI 场景可改写 `ExtraPaths` 镜像） | `toml:mcp_servers` | TOML 托管块 `# BEGIN LWT_AGENTS_HUB_MCP` / `# END LWT_AGENTS_HUB_MCP` 内为 `[mcp_servers.<id>]`（`command`/`args`/`env` 或 `url`/`transport`/`headers`） |
| **`opencode`** | `~/.config/opencode/opencode.json` | `json:mcp` | 顶层 `mcp.<id>`，`enabled: true`；**`type` 为 `"local"`（`command` 为数组 `[cmd, ...args]`，环境变量放 `environment`）或 `"remote"`（`url` + `headers`）** |
| **`gemini`** | `~/.gemini/settings.json` | `json:mcpServers` | 顶层 `mcpServers.<id>`（与 claude 同款 JSON 结构） |
| **`qwen`** | `~/.qwen/settings.json` | `json:mcpServers` | 顶层 `mcpServers.<id>`（与 claude 同款 JSON 结构） |

> **格式陷阱速记**：`cmdc` 少了 `transport`/`enabled` 不会被加载；`opencode` 用 `type: local|remote` 且 `environment` 而非 `env`；`dsh` 与 `codex` 使用行级托管块（只能改块内内容，块外用户内容必须原样保留）；`claude`/`gemini`/`qwen` 是纯 JSON `mcpServers`。

---

## 3. 标准多 Agent 端到端验收流程与可复用命令脚本

以下命令以占位符 `<CONTAINER>`（如 `linuxwebtool-dev`）、`<HOST>`（如 LWT 主机地址 `example.com`）、`<ADMIN_PASSWORD>` 表示，**执行时从 `env/.env.dev.70` / `env/.env.prod.60` 读取真实值，严禁硬编码**。

### 3.1 Sidecar 隔离与仅回环校验

```bash
# 1) 检查 Sidecar 的网络命名空间共享与资源限额（重点看 NetworkMode / ShmSize / Memory）
docker inspect lwt-browser-<env> \
  --format '{{json .HostConfig}}' | python3 -m json.tool | grep -E 'NetworkMode|ShmSize|Memory'

# 期望（Dev 容器桥接模式）：NetworkMode 为 container:<lwt-container-id>；
# 期望（Official/ProdForDev 主机网络）：NetworkMode 为 host；ShmSize=2147483648；Memory=2147483648

# 2) 检查所有监听均只绑定 127.0.0.1（绝不允许 0.0.0.0 / ::）
docker exec <CONTAINER> ss -tlnp
# 期望：18091/18092/18093（桥接）与 18094/18095（Sidecar）均出现 127.0.0.1:<port>，无 0.0.0.0:*
# 注意：在桥接容器内，Sidecar 与 LWT 共享 net namespace，同一份 ss 输出 Cho 即可看到 Bridge 端口

# 3) 校验 CDP 代理改写了 /json/version 的 webSocketDebuggerUrl（应为 127.0.0.1:18093，而非内部 18095）
docker exec <CONTAINER> curl -s http://127.0.0.1:18093/json/version
# 期望：webSocketDebuggerUrl 指向 ws://127.0.0.1:18093/devtools/browser/<id>（上游内部端口 18095 已被改写）

# 4) 校验 HUMAN 接管时 CDP 写操作返回 423 Locked（先经控制面或 UI 进入 HUMAN 态）
docker exec <CONTAINER> curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18093/json/new
# 期望：423；交回（IDLE/AGENT）后再试应恢复 200
```

### 3.2 `agents-hub` 批量下发与接口性能核验

```bash
# 1) 缓存热路径：GET /agents 与 GET /mcp 应命中 60s TTL 缓存（< 1ms 级响应串，直接计时）
time curl -s http://127.0.0.1:18084/mcp   -o /dev/null
time curl -s http://127.0.0.1:18084/agents -o /dev/null

# 2) 强制并发重探（?refresh=1）应在 < 2s 内返回（并行探测所有已安装 Agent，不串行阻塞）
time curl -s 'http://127.0.0.1:18084/mcp?refresh=1'     -o /dev/null
time curl -s 'http://127.0.0.1:18084/agents?refresh=1' -o /dev/null

# 3) 批量下发（POST /mcp/sync）：把绑定矩阵写入所有已安装 Agent 的原生配置
curl -s -X POST http://127.0.0.1:18084/mcp/sync \
  -H 'Content-Type: application/json' \
  -H 'Cookie: <PLATFORM_SESSION_COOKIE>' \
  -d '{"forceAll":false,"refresh":true}'
# 响应按 agent 列出 synced / skipped / error 与 written / removed 的 MCP 服务器 id 列表
```

### 3.3 Playwright MCP stdio JSON-RPC 端到端冒烟脚本

下面是一个**完整可运行的 Node.js 模板**：启动 `@playwright/mcp`（stdio），做 `initialize` → `tools/list` → `tools/call browser_navigate` 访问 LWT 健康检查 `http://127.0.0.1:5270/health`。可在目标容器内用 `node` 直接跑。

```js
// scripts/ 不入库时，可放在临时目录并用 Base64 管道传入容器（见 3.5 技巧）
import { spawn } from 'node:child_process';

const CDP = process.env.LWT_CDP_ENDPOINT || 'http://127.0.0.1:18093';
const TARGET_URL = process.env.LWT_SMOKE_URL || 'http://127.0.0.1:5270/health';

const proc = spawn('npx', ['-y', '@playwright/mcp@latest', '--cdp-endpoint', CDP], {
  stdio: ['pipe', 'pipe', 'pipe']
});

let nextId = 0;
const pending = new Map();
let buffer = '';

proc.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  }
});
proc.stderr.on('data', (d) => process.stderr.write('[mcp stderr] ' + d));

function rpc(method, params = {}) {
  const id = ++nextId;
  const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    proc.stdin.write(payload);
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); }
    }, 30000);
  });
}

const main = async () => {
  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'lwt-verify', version: '1.0.0' }
  });
  console.log('INITIALIZE', JSON.stringify(init.serverInfo || init));

  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const tools = await rpc('tools/list');
  const toolNames = (tools.tools || []).map((t) => t.name);
  console.log('TOOLS', toolNames.length, toolNames.slice(0, 8).join(','));
  if (!toolNames.includes('browser_navigate')) {
    throw new Error('browser_navigate tool is missing');
  }

  const nav = await rpc('tools/call', { name: 'browser_navigate', arguments: { url: TARGET_URL } });
  console.log('NAVIGATE', JSON.stringify(nav).slice(0, 400));

  proc.stdin.end();
  proc.kill();
};

main().catch((err) => {
  console.error('SMOKE_FAILED', err.message);
  proc.kill();
  process.exit(1);
});
```

### 3.4 各 Agent CLI 识别核验命令

```bash
# 1) Command Code：mcp.list 必须能看到已启用的 lwt-browser-playwright/lwt-browser-devtools
cmdc mcp list

# 2) Claude Code：列出 ~/.claude.json 里注册的 MCP 服务器并校验连接
claude mcp list

# 3) Codex：查看 ~/.codex/config.toml 中 [mcp_servers.*] 托管块
grep -A 6 '\[mcp_servers\.' ~/.codex/config.toml

# 4) dsh：确认 Cordis 托管块已落盘且 serverName/args 正确
grep -n 'LWT_AGENTS_HUB_MCP\|dsh-mcp-client\|lwt-mcp-' "$DSH_HOME/profiles/web/cordis.patch.yml"

# 5) OpenCode：校验 ~/.config/opencode/opencode.json 中 mcp 条目 type 为 local/remote
python3 -c "import json;d=json.load(open('$HOME/.config/opencode/opencode.json'));print({k:v.get('type') for k,v in d.get('mcp',{}).items()})"
```

### 3.5 Windows PowerShell 远程执行避坑技巧（Base64 管道）

在 Windows 侧通过 SSH / `docker exec` 把一段 JS 脚本传给容器内的 `node` 时，PowerShell 会对多层引号、`$`、`&`、`>` 等做解析与转义，极易损坏脚本。**最稳妥做法**：脚本写入本地文件 → 读为字节 → `ToBase64String` → 管道传入 `node` 的 `-e` 之外的临时文件执行，或使用 `node --input-type=module -` 从 stdin 读取。

```powershell
# 方式 A：Base64 管道（推荐，彻底规避引号/转义）
$script = @'
const net = require('net');
const s = net.connect({ host: '127.0.0.1', port: 18093 }, () => {
  console.log('cdp ok', '127.0.0.1:18093 reachable');
  s.end();
});
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script))
# 传入容器内解码并执行：先写到 /tmp 再执行，避免引号嵌套
docker exec -i <CONTAINER> sh -c "base64 -d > /tmp/probe.mjs && node /tmp/probe.mjs" <<< $b64

# 方式 B：直接从 stdin 让 node 解析标准输入（脚本不含 shell 特殊字符时）
Get-Content .\verify-mcp.mjs -Raw | docker exec -i <CONTAINER> node --input-type=module -
```

> 关键点：`<<< $b64` 借助 PowerShell 原生 here-string 与管道，容器侧只用 `base64 -d` 解码即可，**不再经 PowerShell 二次词法解析**，彻底免疫 `&`、`"`、`$` 的转义坑。

---

## 4. 实战踩坑与排障经验（Lessons Learned）

1. **容器桥接模式下访问自身用内部端口**：当 LWT 容器处于 bridge 网络，容器内访问自身服务（如 LWT 健康检查）应使用**内部监听端口**（如 `127.0.0.1:5270`），而不是宿主机 `-p` 映射到宿主机后的端口。Sidecar 共享 `net` namespace 后同理，一律 `127.0.0.1:<internalPort>`。
2. **`DOCKER_BUILDKIT=0` 不支持 Dockerfile 内嵌 heredoc**：旧构建器会产出 0 字节文件。启动脚本必须**独立文件 `COPY`**，并在构建期 `sed -i 's/\r$//'` 清洗 CRLF（Windows 检出常见）。
3. **Ubuntu 24.04 的 `chromium-browser` 是 snap 过渡包**：且 PPA 的 GPG 校验访问 `11371` 端口不走 HTTP 代理，容器内安装必失败。Sidecar 镜像改用 **Debian Bookworm 原生 `chromium`**，并支持 `ARG BASE_IMAGE` 复用本地基础镜像以规避重复拉取。
4. **`Xvfb` 仅用 `-nolisten tcp`**（勿加 `-nolisten unix`，否则本地 X11 unix socket 不可用）。Chromium 启动参数：`--window-position=0,0 --window-size=1440,900 --start-maximized --user-data-dir=/data/agent-profile`；noVNC 嵌入地址带 `?autoconnect=1&resize=scale`。
5. **子路径代理 shim 劫持 `fetch` 必须放行 `/_control` 控制面路径**：否则控制面 API（如 `/lock`）会被 shim 误改写而 404；注入的内联 JS 模板务必做好转义，并用 `new Function(code)` 做语法回归门禁（静态校验先跑一遍 `new Function` 就能提前暴露模板拼接错误）。
6. **静态插件资产路由 `/api/Plugins/<id>/ui/index.html`** 必须显式映射 API 至 `/plugins/<id>/_control`，否则控制面调用在生产路由下会落到错误的 `/api/Plugins/...` 前缀。
7. **浏览器空闲休眠**（默认 30 分钟自动停 Sidecar，内存归零）的协同设计：前端 WebSocket 每 **30 秒** 发轻量续期请求维持活跃；桥接重启后需接管定时器（避免休眠计时器丢失），并保证在新请求到达时 single-flight 透明唤醒（保留持久化 Profile）。
8. **`agents-hub` 切标签卡顿的根治**：并发探测 + 60s TTL 缓存 + 启动预热 + 前端按标签 SWR（Stale-While-Revalidate）懒加载；`?refresh=1` 才触发并发重探，正常情况下必须走缓存。
9. **`agent-orchestration` + `cmdc-code` 编排技巧**：单任务切片控制在 **≤ 3~4 个文件**；切片超时后先查 `stdout.log`，再用 `sessionId` 续跑而非整段重跑；**避免把长耗时 `docker build` 放进单个 Agent 切片**（构建过程会占满超时预算）。
10. **凭据隔离的排查顺序**：先看 `mcp_secrets.json`（`0600`）是否被误写进仓库；`mcp_servers.json` 中敏感值永远只以 `"***"` 出现，`HasSecret` 标记用于前端提示；提交前跑 `node .githooks/security-gate.cjs --full`（本地钩子 `--staged` 只是增量兜底）。
