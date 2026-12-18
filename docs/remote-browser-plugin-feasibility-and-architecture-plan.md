# 内置远程浏览器插件（`remote-browser`）可行性审查与架构落地方案

> **文档状态**：方案审查与架构设计（待 P0 实施）  
> **编写日期**：2026-12-16  
> **适用范围**：LinuxWebTool (LWT) 全系列容器（Alpine/musl 正式/开发容器 + Ubuntu 24.04/glibc `prodfordev` 容器）

---

## 1. 背景与核心目标

在 LWT 平台上新增一个**内置远程浏览器插件（`remote-browser`）**，同时满足以下四项核心诉求：

1. **Agent 自动化前端验收**：本地 Coding Agent（`paseo`、`claude`、`codex`、`cloudcli` 等）能够通过标准协议（CDP / Playwright MCP / Chrome DevTools MCP / `agent-browser`）直接访问并验收运行在 **`127.0.0.1:<devPort>`** 的本地开发网站。
2. **用户实时可视化观察与一键手动接管**：用户可通过 LWT `WorkbenchView` 实时查看 Agent 操作画面；遇到登录验证码、复杂交互或需要人工复现缺陷时，可一键接管同一浏览器会话（完整保留 Cookie、Tab、登录态与 DevTools），处理完后再交回 Agent 继续验收。
3. **双容器底座统一兼容**：一套插件同时兼容 Alpine (musl) 容器（`linuxwebtool`、`linuxwebtool-dev`）与 Ubuntu 24.04 (glibc) 容器（`linuxwebtool-prodfordev`），不污染主镜像体积与稳定性。
4. **安全边界可控**：远程浏览器画面走 LWT `platform_session` 统一鉴权；CDP 高权限调试口**仅绑定 `127.0.0.1`**，禁止暴露到局域网或公网。

---

## 2. 既有知识库方案审查结论

结合 LWT 当前真实底座（`manifestVersion: 3` 插件平台、`WorkbenchView` 双视图、`ingress` 子路径代理、宿主机 Docker Socket 与双容器运行模式），对知识库中关于远程浏览器与 `LweWeb浏览器插件方案` 的设计进行逐项审查：

### 2.1 可直接采纳的合理设计

1. **轻量管理插件定位**：在 LWT 内仅做生命周期/代理/配置管理插件，不把 Chromium 及桌面图形栈塞进 LWT 主镜像，也不引入重型多租户浏览器平台（如 Verge Browser / Kasm Workspaces）。
2. **原生 CDP 协议优先**：不重复封装 `/click`、`/navigate`、`/screenshot` 等自定义操作 API，Agent 侧直接复用 Playwright / Chrome DevTools MCP / `agent-browser` 连接标准 CDP。
3. **双运行模式（`Managed` + `External`）**：既支持插件一键创建/托管独立浏览器容器，也支持接入用户已部署的浏览器容器，降低生态锁定。
4. **验证分层原则**：将“远程图形画面（用于观察与人工接管）”与“语义自动化断言（CDP / Playwright / 无障碍树）”解耦，不以视觉截图替代确定性断言。

### 2.2 与当前 LWT 底座及 `127.0.0.1` 验收需求存在偏差的 6 个关键坑点

| # | 原笔记假设 | 当前 LWT 实测事实与潜在风险 | 修正后的落地方案 |
|---|---|---|---|
| 1 | 新建独立 Docker 网桥 `lwt-services` 实现容器互联 | **致命偏差**：在独立网桥内，浏览器容器的 `127.0.0.1` 指向其自身，**无法访问**运行在 LWT 容器或宿主机上的 `127.0.0.1:<devPort>` 本地开发站点。 | 浏览器 Sidecar 与 LWT **共享 Loopback**：`Official`/`ProdForDev`（自身 `--net=host`）下 Sidecar 同样以 `--net=host` 启动；`Dev`（自身 bridge）下 Sidecar 以 `--network container:<lwt-dev-container>` 启动。 |
| 2 | 担心“仅为浏览器插件挂载 Docker Socket 权限过大” | **前提已变化，但存在宿主机路径视角坑**：LWT 容器启动时已固定挂载 `/var/run/docker.sock`、`--privileged`、`--pid=host`。真正的坑在于通过 `docker.sock` 创建兄弟容器时，Docker Daemon 按**宿主机视角**解析挂载路径，不能直接传容器内 `/app/data/...`。 | 启动前通过 Docker Unix Socket 调用 `GET /containers/<hostname>/json` 解析 LWT 挂载拓扑，或直接创建独立命名卷 `lwt-browser-<env>-profile` 挂载浏览器用户数据目录。 |
| 3 | 默认 LWT 全部基于 Alpine (musl) | 当前已是**双容器形态**：正式/快速开发容器为 Alpine (musl)，`prodfordev` 已切换为 Ubuntu 24.04 (glibc)。 | 为实现**一套插件同时兼容 Alpine 与 Ubuntu** 且彻底隔离浏览器内存/OOM 风险，仍坚持独立 Browser Sidecar 容器作为主方案。 |
| 4 | 长期首选 `linuxserver/chromium`（Selkies）并建议独立端口 | Selkies 偏重 WebRTC 与复杂动态 WS 路径，在 LWT `ingress` 的 `subpath_proxy` + `WorkbenchView` 内嵌场景下易遇到路径重写、ICE/STUN 与混合内容兼容问题。 | P0 优先选用 **noVNC / KasmVNC（纯 HTTP + 单 WebSocket）** 方案以稳定嵌入 `WorkbenchView`，同时保留“新标签页直开”作为回退入口。 |
| 5 | 仅用 `socat` 简单转发 CDP 9222 端口 | ① Chrome 136+ 禁止对默认用户数据目录开启 `--remote-debugging-port`；② Chromium 会校验 CDP 请求的 `Host` 头，且 `/json/version` 返回的 `webSocketDebuggerUrl` 包含上游内部端口。 | Sidecar 强制显式指定非默认 `--user-data-dir=/data/agent-profile`；由插件内建轻量 **CDP Proxy（仅监听 `127.0.0.1`）** 负责 `Host` 规范化、`/json/*` WS URL 改写、控制权拦截与空闲唤醒。 |
| 6 | 人工接管停留在概念状态机 | 共享实例下，若 Agent 正通过 CDP 点击/输入，用户同时操作远程画面会导致焦点乱跳、误触与页面状态撕裂。 | 在桥接层落地 **只读旁观 vs 独占接管**：Agent 运行时画面默认只读；用户点击「接管控制」后，CDP Proxy 对 Agent 写操作返回 `423 Locked`；用户交回后再由 Agent 重新 `snapshot` 继续执行。 |

---

## 3. 核心技术路线对比

| 维度 | 方案 A：独立 Browser Sidecar（共享 Loopback）+ LWT 管理插件（**推荐首选**） | 方案 B：LWT 容器内直跑 Chromium + Xvfb + noVNC | 方案 C：Headless Chromium + CDP Screencast 自建画布 |
|---|---|---|---|
| **访问 `127.0.0.1:<devPort>`** | **原生直通**（`--net=host` 或 `--network container:<lwt>`） | 原生直通 | 原生直通 |
| **Alpine + Ubuntu 双容器兼容** | **100% 兼容**（与 LWT 宿主镜像解耦） | 仅限 Ubuntu `prodfordev`，Alpine 维护极差 | 仅限 glibc 或需额外 musl Chromium |
| **故障与内存隔离** | **强**（独立 cgroup、`--shm-size=2g`、独立 OOM，不拖垮 LWT） | 差（浏览器内存泄漏或崩溃会波及 LWT 与其他插件） | 中 |
| **人工接管体验** | **完整浏览器 UI**（地址栏、多标签、DevTools、中文输入、扩展） | 完整浏览器 UI | 差（缺少原生地址栏、系统弹窗与完整 DevTools） |
| **开发与维护成本** | **低**（复用容器镜像 + 约 400 行 Node 桥接守护） | 中（主镜像体积增加 500MB~1GB） | 高（需自研交互画布与标签状态管理） |

**最终选型**：采用 **方案 A（共享 Loopback 的独立 Browser Sidecar + LWT `remote-browser` 管理插件）**。

---

## 4. 容器网络可达性与隔离边界说明

### 4.1 哪些依然隔离、哪些显式共享？

Docker 的容器隔离基于 Linux Namespace 分维度控制，并非“全隔离或全不隔离”：

| 隔离维度 | Linux 机制 | Browser Sidecar 状态 | 实际效果 |
|---|---|---|---|
| **文件系统与图形依赖** | `mnt` namespace | **完全隔离** | Chromium、字体、GUI 依赖与 Profile 均隔离在 Sidecar 内，不污染 LWT 镜像 |
| **进程树与内存/CPU 限额** | `pid` + `cgroup` | **完全隔离** | 浏览器 OOM 或崩溃仅影响 Sidecar，可通过 `--memory=2g` 严格封顶 |
| **网络回环（`127.0.0.1`）** | `net` namespace | **显式共享** | 仅共享网络命名空间，换取 `127.0.0.1` 本地开发服务的零配置直通 |

### 4.2 不同被测目标的可达性矩阵

| 被测服务所在位置 | 浏览器 Sidecar 网络模式 | 浏览器内访问方式 | 可达性 |
|---|---|---|---|
| **LWT 容器内部**（终端 / `paseo` / `web-vscode` 启动的 `127.0.0.1:5173` 等） | `Official` / `ProdForDev` 用 `--net=host`；`Dev` 用 `--network container:<lwt-dev>` | `http://127.0.0.1:<port>` | **原生直通**（即使仅绑 `127.0.0.1`） |
| **宿主机进程** | `Official` / `ProdForDev`（`--net=host`） | `http://127.0.0.1:<port>` | **原生直通** |
| **宿主机其他 Docker 容器（已 `-p` 映射端口）** | `Official` / `ProdForDev`（`--net=host`） | `http://127.0.0.1:<hostPort>` | **原生直通** |
| **其他独立 Docker 容器（未映射端口，位于自定义 bridge 网桥）** | `Official` / `ProdForDev`（`--net=host`） | 通过容器网桥 IP `http://172.x.x.x:<port>`（Linux 宿主机路由表天然直通本机 `docker0`/`br-*` 网桥子网，但不自动解析容器 DNS 名） | **IP 直通**（域名需配代理或同网桥） |

### 4.3 安全红线与可选收紧模式

- **默认安全边界**：Sidecar 内所有服务端口（Web GUI 与内部 CDP）均强制仅绑定 `127.0.0.1`，宿主机外网/局域网无法直连；外部浏览器画面必须经过 LWT `ingress` 的 `platform_session` 鉴权；端口采用 LWT 插件分配的高位端口（如 `18090~18094`）避免与宿主机常用端口冲突。
- **可选高隔离模式（后续扩展）**：若未来需要限制浏览器“仅能访问指定被测站点、禁止触达宿主机其他 `127.0.0.1` 端口”，可将 Sidecar 切换至独立 bridge 网桥，并由插件桥接层按白名单定向转发目标开发端口。

---

## 5. 推荐落地方案（`plugins/remote-browser/`）

### 5.1 系统架构图

```text
用户浏览器 (LWT Web UI: #/workbench/remote-browser)
   │  [WorkbenchView 双视图：控制台 / 工作台，复用 platform_session 鉴权]
   ▼
LWT Ingress (subpath_proxy + WebSocket)
   │
   ▼
┌──────────────────────────────────────────────────────────────────────┐
│ LWT 插件: plugins/remote-browser (Node 桥接守护，全部监听 127.0.0.1)  │
│  ├─ :18090 Control API (/health, /status, /start, /stop, /lock, /ui) │
│  ├─ :18091 Web GUI Proxy ──▶ 注入顶部状态条(旁观/接管) + 转发 noVNC  │
│  └─ :18092 CDP Proxy     ──▶ 控制权校验 + Host/WS改写 + 空闲唤醒      │
└──────────────┬──────────────────────────────────┬────────────────────┘
               │ /var/run/docker.sock             │ 127.0.0.1 (共享 Loopback)
               ▼                                  ▼
┌──────────────────────────────────────┐   ┌──────────────────────────┐
│ Browser Sidecar: lwt-browser-<env>   │   │ 本地 Agent & 被测网站      │
│  网络: --net=host (Official/Prod4Dev)│   │  - Paseo / Claude / Codex│
│    或  --network container:<dev>     │   │    连 http://127.0.0.1:  │
│  资源: --shm-size=2g, --memory=2g    │   │    18092 (CDP / MCP)     │
│  监听: 仅 127.0.0.1 (Web + 内部CDP)  │◄─►│  - 本地前端 DevServer    │
│  卷:   lwt-browser-<env>-profile     │   │    http://127.0.0.1:5173 │
└──────────────────────────────────────┘   └──────────────────────────┘
```

### 5.2 插件目录规划

```text
plugins/remote-browser/
├── plugin.json              # manifestVersion: 3，声明控制面、web 与 cdp 端口及 ingress
├── hooks/
│   └── boot.sh              # 复用 plugins/_runtime/lib 引导 Node 桥接守护
├── lib/
│   ├── bridge.js            # 主入口：HTTP 控制面 + 生命周期调度
│   ├── docker.js            # 通过 /var/run/docker.sock 管理 Sidecar 容器与命名卷
│   ├── web-proxy.js         # 浏览器画面子路径/WebSocket 代理与只读/接管状态注入
│   ├── cdp-proxy.js         # 本地 CDP 代理（Host 规范化、WS URL 改写、423 锁拦截、空闲唤醒）
│   └── control-lock.js      # IDLE / AGENT / HUMAN 控制权状态机
├── docker/
│   └── Dockerfile           # （可选自建镜像）Ubuntu 24.04 + Chromium + noVNC/KasmVNC + 中文字体
└── ui/
    └── index.html           # 控制台视图：状态诊断、启停/休眠配置、控制权切换、MCP 配置一键复制
```

### 5.3 Sidecar 镜像选型与强制启动参数

- **P0 快速验证起点**：可选用现成轻量镜像 **`dataplanelabs/scry`**（极简 noVNC + 9222 CDP，单 WS 对 `subpath_proxy` 最友好）或 **`zzci/chrome`**（KasmVNC + Fcitx5 中文输入法 + CDP 转发）。
- **长期官方可控镜像**：基于 `ubuntu:24.04` 维护精简 `Dockerfile`（锁定镜像摘要，包含 Chromium + `Xvfb`/`x11vnc`/`noVNC` 或 `KasmVNC` + `fonts-noto-cjk`）。
- **强制容器与浏览器启动约束**：
  - `--shm-size=2g`（防止 Chromium 渲染进程因默认 64MB `/dev/shm` 崩溃）；
  - `--memory=2g`（可配置上限，防 OOM 波及宿主机）；
  - `--user-data-dir=/data/agent-profile`（规避 Chrome 136+ 默认目录远程调试限制）；
  - `--remote-debugging-address=127.0.0.1 --remote-debugging-port=<internalCdpPort>`（绝不绑 `0.0.0.0`）；
  - 自动透传 LWT 容器的 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（确保访问外网走代理、访问 `127.0.0.1` 直连）。

### 5.4 `plugin.json` 关键配置要点（对齐 `paseo` / `web-vscode`）

- `profile`: `"Resident"`，`runtime`: `"Bash"`，`entrypoint`: `"hooks/boot.sh"`
- `network`:
  - `port`: `18090`（`PORT`，控制面与控制台页面）
  - `extraPorts`:
    - `web` (`18091`, `REMOTE_BROWSER_WEB_PORT`)：浏览器画面代理，通过 `ingress.routes`（`subpath_proxy` + `platform_session`）嵌入 `WorkbenchView`
    - `cdp` (`18092`, `REMOTE_BROWSER_CDP_PORT`)：受控 CDP 代理，**仅监听 `127.0.0.1`，不注册公网 Ingress 路由**
- `supervision`: `autoRestart: true`，`autoStart: false`（支持在插件详情抽屉中一键切换自启/手动）

### 5.5 Agent 零门槛接入方式

同机/同容器内的 Agent 无需配置公网域名或复杂凭据，直接连接本地受控 CDP 代理端口（默认 `http://127.0.0.1:18092`）：

- **Playwright MCP**：
  ```json
  {
    "mcpServers": {
      "lwt-browser": {
        "command": "npx",
        "args": ["@playwright/mcp@latest", "--cdp-endpoint", "http://127.0.0.1:18092"]
      }
    }
  }
  ```
- **Chrome DevTools MCP**：
  ```json
  {
    "mcpServers": {
      "lwt-browser": {
        "command": "npx",
        "args": ["chrome-devtools-mcp@latest", "--browserUrl", "http://127.0.0.1:18092"]
      }
    }
  }
  ```
- **CLI 快速验收**：
  ```bash
  agent-browser --cdp http://127.0.0.1:18092 open http://127.0.0.1:5173
  agent-browser --cdp http://127.0.0.1:18092 snapshot
  ```

### 5.6 人工接管与控制权状态机

桥接层维护三态控制权：`IDLE` ⇄ `AGENT` ⇄ `HUMAN`：

1. **Agent 验收态（`AGENT`）**：
   - Agent 首次通过 CDP 执行写操作或申请租约时自动进入 `AGENT` 态；
   - 用户在 LWT `WorkbenchView` 中打开浏览器工作台时默认处于**只读旁观（view-only）**模式，实时观察 Agent 验收过程。
2. **人工接管态（`HUMAN`）**：
   - 用户点击顶部 **「接管控制」**，工作台立刻解除只读，用户可直接输入验证码、处理登录或复现交互，所有 Tab/Cookie/LocalStorage 完整保留；
   - 接管期间，`CDP Proxy` 拦截 Agent 的写指令（如 `Input.*`、`Page.navigate`、`Runtime.evaluate` 等，或拒绝新写入会话），返回明确状态 `423 Locked: Human takeover active`；
   - 用户完成后点击 **「交回给 Agent」**，状态回归 `IDLE`/`AGENT`，Agent 重新获取 DOM/Accessibility 快照后继续验收。

---

## 6. 分阶段实施路线与验收标准

| 阶段 | 核心交付 | 验收标准（含子路径 Webview 门禁） |
|---|---|---|
| **P0：MVP 闭环** | 搭建 `plugins/remote-browser/` 基础骨架；实现 Docker Socket Sidecar 生命周期管理（自适应 `--net=host` / `--network container:<lwt>`）；实现 `web-proxy` 与 `cdp-proxy`；接入 `WorkbenchView` 双视图与基础控制台。 | 1. 在 `prodfordev` 一键启动插件并在 `WorkbenchView` 中流畅交互；<br>2. 本地 Agent 通过 `http://127.0.0.1:18092` 成功打开并断言 `http://127.0.0.1:<devPort>` 本地服务；<br>3. 宿主机非回环网卡无法直连 CDP 端口；<br>4. 补齐 `tests/frontend/` 子路径 WebSocket 握手与拒绝分支契约测试，并通过 `frontend-gate.cjs`。 |
| **P1：控制权与休眠唤醒** | 落地 `IDLE / AGENT / HUMAN` 控制权锁与顶部接管/交回条；支持空闲超时自动停止 Sidecar 释放内存，并在收到 Web/CDP 请求时 single-flight 透明唤醒；支持 `External` 模式接入外部已有浏览器容器。 | 1. 人工接管期间 Agent 写操作稳定返回 `423`，交回后无需重启浏览器即可续跑；<br>2. 空闲回收后内存归零，新请求 5 秒内自动拉起并保留持久化 Profile；<br>3. `External` 模式成功纳管外部容器。 |
| **P2：验证工程集成** | 在 `agents-hub` 中提供内置浏览器 MCP 一键下发开关；支持验收截图、Console/Network 日志按任务归档至工作区；按需扩展多 Profile（验收临时 Profile vs 个人常驻 Profile 隔离）。 | 1. `paseo` / `claude` / `codex` 开箱即可调用内置浏览器完成前端闭环验收；<br>2. 满足 `docs/testing/live-acceptance-sop.md` 中 `UI-03` 浏览器实机验收与全仓安全门禁。 |
