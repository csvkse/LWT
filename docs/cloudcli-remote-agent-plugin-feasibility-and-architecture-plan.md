# 内置远程 CloudCLI 插件（在线安装依赖 + Agent 编排调用）可行性与架构方案

> 状态：调研稿（未改业务源码）
> 调研日期：2026-12-13
> 调研方式：只读核实仓库代码与部署脚本；在远程生产宿主 `10.126.1.60`（Unraid 7）创建临时 Alpine 3.24 探测容器，实测 CloudCLI 安装、原生模块加载、PTY 启动与鉴权接口；实测结束后已删除全部探测容器。
> 关联文档：[插件开发全景指南](plugin-development-guide/README.md)、[01 清单规范](plugin-development-guide/01-architecture-and-manifest-spec.md)、[02 Webview 与 URL 仲裁](plugin-development-guide/02-ui-modes-and-webview-integration.md)

---

## 1. 结论摘要

**可行，但必须采用「桥接进程 + 独立端口直达」的最小形态，不能把 CloudCLI 原样挂到 `/plugins/cloudcli/` 子路径下。**

| 维度 | 结论 |
| :--- | :--- |
| 是否可行 | ✅ 可行。LWT 三大工作负载中的 `Resident` + `Bash` 运行时足够承载，无需改镜像、无需新增容器依赖 |
| 在线安装依赖 | ✅ 可行，但**必须**做三件事：固定 Node 22 musl 版本、使用 npmmirror 原生模块二进制镜像、替换 `node-pty` 为 musl 预编译产物。实测未做后处理时 `better-sqlite3` 装不上、`node-pty` 直接 SIGSEGV |
| 子路径集成 | ❌ 一期不可行。CloudCLI 前端使用根相对 `/api`、`/ws`、`/shell`、`/assets`，而 LWT 保留路由会拦截 `/api`、`/app`、`/assets`；LWT Ingress 不做响应体改写 |
| Agent 编排调用 | ✅ 可行。CloudCLI 自带 `POST /api/agent`（`x-api-key`）+ `GET /api/agent/capabilities`，LWT 工作流的 `http` 步骤可直接调用 |
| 体积与资源 | ⚠️ `node_modules` 实测 **1.3 GB**（含 `@openai/codex-linux-x64` 436 MB、`@anthropic-ai` 324 MB + 287 MB）；生产数据卷剩余 7.1 GB，需要显式预留与可选裁剪 |
| 许可证 | ⚠️ `@cloudcli-ai/cloudcli` 为 **AGPL-3.0-or-later**。自用自托管无分发义务；对外分发/托管需评审 |
| 安全等级 | 🔴 高。CloudCLI 等同于「浏览器里的宿主 Shell + Agent 调度器」，而生产容器是 `--privileged --pid=host --user root`。默认必须只监听 `127.0.0.1`，并限制访问来源 |

---

## 2. 事实核查基线（Fact / Inference / Unverified）

### 2.1 已实测事实

| 项 | 实测证据 |
| :--- | :--- |
| 包版本与入口 | `@cloudcli-ai/cloudcli@1.37.13`，`bin: dist-server/server/modules/cli/cli.js`，`main: dist-server/server/index.js` |
| 许可证 | `license: AGPL-3.0-or-later` |
| 环境变量 | 源码 `server/index.ts`：`SERVER_PORT`（默认 3001）、`HOST`（默认 `0.0.0.0`）；`server/load-env.ts`：`DATABASE_PATH`（默认 `~/.cloudcli/auth.db`）；`auth.middleware.ts`：`JWT_SECRET`、可选 `API_KEY`（全局 `/api` 网关）；`shared/utils.ts`：`WORKSPACES_ROOT`（默认 `~`）；`CLAUDE_CLI_PATH`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`OPENCODE_CONFIG_DIR`/`OPENCODE_CONFIG_CONTENT` |
| 前端根相对路径 | `dist/index.html` 引用 `/assets/...`、`/manifest.json`、`/favicon.svg`；`src/shared/api.ts` 全部 `fetch('/api/...')`；`src/shared/context/WebSocketContext.tsx` 用 `window.location.host` + `/ws`；`src/modules/shell/hooks/useShellConnection.ts` 用 `/shell`；`src/main.tsx` 注册 `/sw.js` |
| 子路径官方方案 | 仓库 `docs/nginx-subpath-template.conf` 依赖 nginx `sub_filter` 改写 HTML/JS 响应体，并额外代理根路径 `/api/`、`/ws`、`/shell`、`/health` |
| 原生模块 | 依赖 `node-pty@^1.2.0-beta.12`（实测解析到 1.2.0-beta.19）、`better-sqlite3@^12.6.2`（实测 12.11.1）、`bcrypt@^6.0.0` |
| `node-pty` 产物 | tarball 内 `prebuilds/linux-x64/pty.node` 为 **glibc** 二进制（`NEEDED libc.so.6 / libstdc++.so.6 / libutil.so.1`），无 musl 变体；加载成功但 spawn 时 SIGSEGV |
| `@homebridge/node-pty-prebuilt-multiarch@0.15.0` | 含 `prebuilds/linux-musl-x64/pty.node`，覆盖同名文件后 PTY spawn 正常（实测输出 `PTY_RUN_OK`） |
| `better-sqlite3` | 生产容器内 **无法访问 github.com**（`wget` timeout / `objects.githubusercontent.com` 失败），`prebuild-install` 回退 `node-gyp` 因无 python 失败；改用 `npm_config_better_sqlite3_binary_host_mirror=https://registry.npmmirror.com/-/binary/better-sqlite3` 后安装成功，`require('better-sqlite3')` → OK |
| `bcrypt` | tarball 内含 `prebuilds/linux-x64/bcrypt.musl.node`，Alpine 下 `require` 直接 OK |
| 固定 Node 22（musl 官方非正式构建） | `https://unofficial-builds.nodejs.org/.../v22.24.0/node-v22.24.0-linux-{x64,arm64}-musl.tar.xz` 均可下载（HTTP 206）；v22.20.0 亦有 x64-musl |
| 安装耗时 | 有构建工具（`build-base python3 linux-headers`）时 1 分钟；固定 Node 22 + 镜像（无构建工具）1 分 22 秒；无镜像、无工具时 4~9 分钟且失败 |
| 安装体积 | `node_modules` 1.3 GB；`@openai/codex-linux-x64` 436 MB；`@anthropic-ai` 下 `claude-agent-sdk-linux-x64-musl` 287 MB（内含 300 MB 的 `claude` 2.1.346 可执行文件）、`sdk` 324 MB |
| 鉴权接口 | `GET /api/auth/status` 返回 `{"needsSetup":true,...}`；`POST /api/auth/register` 首次注册成功并返回 JWT；`GET /health` 返回 `{"status":"ok","installMode":"npm","version":"1.37.13"}` |
| Agent API | `server/modules/agent/agent.routes.ts`：`GET /api/agent/capabilities`、`GET /api/agent/sessions/:id`、`POST /api/agent`，鉴权为 `x-api-key`（DB 内用户密钥，或全局 `API_KEY` 环境变量） |
| 生产容器现状 | `linuxwebtool`：`--privileged --pid=host --user root --net=host`；镜像为 `runtime-deps:10.0-alpine`，**无 node/npm/python3/git**；`/usr/local/bin` 以 `ro` 挂载宿主目录，宿主 `node` 是指向容器内不存在路径的软链（容器内 `/usr/local/bin/node` 执行失败）；Alpine 源 `nodejs 24.22.3-r0` 可装 |
| 宿主现状 | Unraid 7，kernel 6.18，宿主 `/usr/local/bin/node v22.23.4`、`npm`；宿主**未安装** `claude` / `codex` / `opencode`，`/root/.claude` 为空 |
| 网络连通 | 探测容器内 `registry.npmjs.org`、`dl-cdn.alpinelinux.org`、`unofficial-builds.nodejs.org`、`registry.npmmirror.com` 可达；`github.com:443` 超时 |
| LWT 端口池 | `PluginPortManager.MinPort=18000 / MaxPort=18999`；Dev 容器仅映射 `18080-18090` 与 `10801-10815`；`18080`（socks5-proxy）、`18090`（socks5-forwarder）已占用 |
| LWT 依赖安装能力 | `installGuide` 仅为前端展示（`PluginInstallGuideModal.js`、`pluginCommandBuilder.js`），**没有**服务端一键安装端点 |
| LWT 自定义动作 | `hooks/<action>.{sh,js,py}` 同步执行，受 `PluginResiliencePipeline` 默认 **30 秒**超时约束（`PluginManager.Actions.cs:57`） |
| LWT Webview | 静态 `ui/` 由 `/api/Plugins/{id}/Assets/...` 托管，iframe 注入 token；`external-tab` 模式通过 `/plugins/{id}/` 反代 |

### 2.2 关键推断（代码证据支持，未端到端跑通）

1. `Bash` 运行时适配器在 Linux 固定 `/bin/bash`，生产镜像已装 `bash`，可承担「先下载 Node 再 exec 业务进程」的引导职责。
2. 由于 `native` 适配器要求 ELF 校验（`NativeBinaryValidator`），纯脚本入口无法走 `Native`；`Bash` 是唯一零依赖引导选项。
3. `network.mode: "port"` 时 `PluginInstanceDto.AccessUrl` 为 `http://localhost:{port}`，前端会渲染外链入口，可满足「新标签页打开完整 CloudCLI」。
4. LWT `Ingress` 的 `http_reverse_proxy` 只转发请求、不做响应体改写；`duplex_stream` 不做 `stripPrefix`。因此不能仅靠清单配置完成子路径挂载。

### 2.3 待验证项（需在开发环境实测）

- CloudCLI 在 LWT 容量限制（`resources.limits`）下与 `claude` 子进程并发时的内存峰值。
- CloudCLI 升级到新 minor 版本后 `node-pty`/`better-sqlite3` ABI 是否仍兼容固定 Node 22。
- 生产容器 `--net=host` 下 `127.0.0.1:{port}` 与宿主防火墙/EasyTier 的暴露边界（是否会被 `10.126.126.0/24` 直接访问）。
- `claude` 凭据在容器内持久化后的首次登录交互（OAuth 回调依赖浏览器回跳地址）。

---

## 3. 需求边界

### 3.1 目标（In Scope）

1. 新增内置插件 `cloudcli`，在插件中心可见、可启停、可看日志。
2. **不修改 Dockerfile / 不新增容器依赖**；Node 与 npm 依赖在插件数据卷内在线安装、可重装、可升级。
3. 插件 UI 支持编辑 CloudCLI 相关配置：监听端口、项目根目录、Claude/Codex/OpenCode CLI 路径与凭据目录、npm 镜像、Agent API Key、是否开机自启。
4. 支持 Agent 编排调用：LWT 工作流 / 插件互调可向 CloudCLI 提交无头任务并读取结果。
5. 全程不把凭据写入 `plugin.json`、日志或 Git。

### 3.2 非目标（Out of Scope，一期）

- 把 CloudCLI 完整界面嵌入 LWT iframe（子路径改写，见 §7 二期）。
- 反向控制 CloudCLI 内已运行的原生 `claude` 终端会话。
- 在宿主（非容器）上自动安装/启动 CloudCLI。
- 打包 CloudCLI 二进制进镜像或 GitHub Release。

### 3.3 约束

| 约束 | 影响 |
| :--- | :--- |
| 生产镜像无 node/npm | 必须由插件自带 Node 引导，不能用宿主的 `/usr/local/bin/node`（容器内为坏链） |
| GitHub 不可达 | 任何依赖 GitHub Release 的 prebuild 都必须改镜像源或改产物来源 |
| 动作超时 30s | 安装/升级必须异步执行 + 轮询，不能做成同步自定义动作 |
| 端口池 18000-18999 / Dev 仅映射 18080-18090 | 默认端口须落在 `18081..18089`，建议 `18085` |
| `--privileged --pid=host --user root` | CloudCLI 的终端即宿主终端；必须默认仅回环监听 |
| AGPL-3.0 | 不对外分发二进制/镜像即无额外义务；文档与发布策略需注明 |

---

## 4. 备选方案对比

| 方案 | 做法 | 复用 | 复杂度 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 桥接 + 独立端口（推荐）** | `Bash` 引导 → 固定 Node22 → 本地 `npm install` → 子进程拉起 CloudCLI（`127.0.0.1:18085`）→ 插件卡外链打开；桥接进程提供 `/install`、`/status`、`/config`、`/agent/*` | 复用 Resident 监护、端口池、日志环形缓冲、KV 存储、Assets Webview | 中 | ✅ 一期落点 |
| B. 静态 Webview 直接内嵌 CloudCLI | `ui/` iframe 指向 CloudCLI | 无 | 低 | ❌ 子路径/根路径冲突，`/api` 被 LWT 保留路由截获 |
| C. LWT Ingress 子路径反代 | `ingress.path=/` + `stripPrefix` | 复用 Ingress | 中 | ❌ 响应体不改写，`/assets`、`/api`、`/ws` 全断 |
| D. 复用 LWT Gateway 网站代理（`RewriteBody`） | 配 `GatewayWebsite` 别名指向 CloudCLI | 复用 Gateway | 中 | ⚠️ 只能改写 HTML/CSS，JS 内字符串不改；可作为二期候选之一，非一期 |
| E. 修改 CloudCLI 产物（Vite `base` + API 前缀） | fork 重编译 | 无 | 高 | ❌ 维护成本高，升级即失效 |
| F. 新增独立容器/镜像 | 官方 Docker 方式 | 无 | 高 | ❌ 与「不添加容器依赖」冲突 |

**推荐 A**：满足全部目标，变更面最小，且为二期留出「桥接层做子路径改写」的升级位。

---

## 5. 推荐架构

### 5.1 组件图

```mermaid
graph TD
    subgraph Browser["浏览器"]
        PUI["插件中心 Webview (ui/index.html)"]
        CUI["CloudCLI 完整界面 (新标签页)"]
    end

    subgraph LWT["LWT WebHost (5270)"]
        PC["PluginsController / PluginManager"]
        SUP["Resident 监护 + PortManager(18085) + RingBuffer"]
        KV["Plugin KV 存储 (kv.db)"]
        WF["Workflows http 步骤"]
    end

    subgraph Bridge["cloudcli 插件 (Node, 127.0.0.1:PORT)"]
        BOOT["hooks/boot.sh (Bash 引导)"]
        SRV["server.js 桥接服务"]
        RT["运行时: node22 + node_modules (插件数据卷)"]
        PROC["CloudCLI 子进程 (127.0.0.1:18085)"]
    end

    PUI -->|Bearer/session| PC
    PC --> SUP
    SUP --> BOOT
    BOOT --> SRV
    SRV --> RT
    SRV --> PROC
    PUI -->|配置/安装/状态| SRV
    WF -->|POST /agent/run (x-api-key)| SRV
    SRV -->|POST /api/agent| PROC
    CUI -->|直连| PROC
    SRV --> KV
```

### 5.2 启动时序（含首次在线安装）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant L as LWT (5270)
    participant B as boot.sh
    participant S as server.js
    participant N as node22 运行时
    participant C as CloudCLI

    U->>L: POST /api/Plugins/cloudcli/Start
    L->>L: 分配端口 + 注入 LWT_* 环境
    L->>B: bash hooks/boot.sh
    B->>B: 检测 $LWT_VOLUME_DIR/runtime/node 是否存在
    alt 运行时缺失
        B->>N: 下载 node-v22.24.0-linux-x64-musl.tar.xz (unofficial-builds)
        B->>N: 解包到 runtime/node
        B->>N: npm ci/install（npmmirror 二进制镜像）
        B->>N: 覆盖 node-pty musl pty.node
    end
    B->>S: exec node server.js
    S->>S: 读取 KV 配置，缺省回填
    S-->>L: GET /health → 200（就绪探针通过）
    U->>S: POST /install（如需重装/升级）
    S->>N: 后台安装，返回 202 + jobId
    U->>S: GET /install/{jobId}
    S->>C: spawn(cloudcli server, HOST=127.0.0.1, SERVER_PORT=18085)
    S->>C: GET /health 轮询
    S-->>U: status=running, url=http://127.0.0.1:18085
```

### 5.3 清单契约（`plugins/cloudcli/plugin.json` 草案）

```json
{
  "manifestVersion": 3,
  "id": "cloudcli",
  "name": "CloudCLI 远程 Agent 工作台",
  "category": "AI",
  "version": "1.0.0",
  "description": "自托管 CloudCLI 桥接插件：在线安装运行时、管理配置、暴露 Agent 编排接口",
  "icon": "🛰️",
  "profile": "Resident",
  "runtime": "Bash",
  "entrypoint": "hooks/boot.sh",
  "arguments": [],
  "target": "container",
  "network": { "mode": "port", "port": 18085, "portEnv": "PORT", "portConflictPolicy": "avoid", "authMode": "inherit" },
  "dependencies": [
    {
      "id": "bash",
      "name": "Bash 解释器",
      "scope": "container",
      "kind": "runner",
      "required": true,
      "probe": { "command": "bash", "args": ["--version"] },
      "installGuide": { "alpine": "apk add --no-cache bash" }
    },
    {
      "id": "node-musl",
      "name": "Node.js 22 (musl, 插件自带)",
      "scope": "container",
      "kind": "runner",
      "required": false,
      "description": "由 boot.sh 在线安装到插件数据卷，不依赖镜像",
      "probe": { "command": "node", "args": ["--version"] }
    }
  ],
  "supervision": { "autoRestart": true, "flappingThresholdSec": 20, "maxCrashRetries": 3 },
  "ui": { "entry": "ui/index.html", "title": "CloudCLI 控制台", "icon": "🛰️" },
  "layout": {
    "sourceEntry": "server.js",
    "targetArtifact": "server.js",
    "storageDir": "storage",
    "runtimeDir": "run"
  },
  "archetype": { "profile": "Resident", "lifecycle": "Interpreted", "protocol": "Http", "language": "sh" },
  "interface": {
    "protocol": "Http",
    "endpoint": "http://127.0.0.1:{port}",
    "healthEndpoint": "/health",
    "services": {
      "cloudcli-bridge": {
        "description": "CloudCLI 安装、配置与 Agent 编排桥接",
        "operations": ["health", "status", "config/get", "config/set", "install", "agent/run", "agent/session"]
      }
    }
  },
  "resources": {
    "limits": { "cpu": "2000m", "memory": "1536Mi", "pids": 400 },
    "requests": { "cpu": "200m", "memory": "256Mi" }
  },
  "probes": {
    "liveness": { "type": "HttpCheck", "url": "http://127.0.0.1:{port}/health", "timeoutSeconds": 3 },
    "readiness": { "type": "HttpCheck", "url": "http://127.0.0.1:{port}/health", "timeoutSeconds": 3 }
  },
  "permissions": ["network:listen", "process:spawn"]
}
```

> 说明：`runtime` 选 `Bash` 的唯一理由是生产镜像无 `node`；`node` 由插件自管，故依赖项 `required:false`，不阻塞插件启动（否则 `ResidentExecutionStrategy` 会在 `CheckBinaryAvailable` 阶段直接拒绝启动）。

### 5.4 桥接服务接口契约

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/health` | 返回 `{ ok, bridgeVersion, runtime: {installed,nodeVersion}, cloudcli: {state} }` |
| GET | `/status` | 运行时是否安装、安装进度、CloudCLI 子进程 PID/端口/URL、最近错误 |
| GET | `/config` | 返回脱敏配置（密钥仅返回 `hasValue: true`） |
| PUT | `/config` | 接受配置写入 KV；敏感字段单独写入 `storage/secrets.json`（`0600`），不回显 |
| POST | `/install` | 202 + `{ jobId }`，后台执行：下载 Node → npm install → pty 打补丁 → 校验 |
| GET | `/install/{jobId}` | `{ state, step, percent, logTail }` |
| POST | `/restart` | 重启 CloudCLI 子进程（不重装） |
| POST | `/agent/run` | 代理 `POST /api/agent`，自动注入 `x-api-key`；透传 `projectPath/message/provider/permissionMode/branchName/createPR/cleanup/stream` |
| GET | `/agent/capabilities` | 透传 `GET /api/agent/capabilities` |
| GET | `/agent/session/{id}` | 透传 `GET /api/agent/sessions/:id`（判断是否仍在运行） |

配置字段（KV key `cloudcli.config`）：

```json
{
  "listenPort": 18085,
  "cloudcliVersion": "1.37.13",
  "nodeVersion": "22.24.0",
  "npmRegistry": "https://registry.npmmirror.com",
  "binaryMirrors": {
    "better-sqlite3": "https://registry.npmmirror.com/-/binary/better-sqlite3",
    "node-pty": "https://registry.npmmirror.com/-/binary/node-pty"
  },
  "workspacesRoot": "/app/data/plugins_data/volumes/cloudcli/workspaces",
  "claudeCliPath": "/app/data/plugins_data/volumes/cloudcli/runtime/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
  "claudeConfigDir": "/app/data/plugins_data/volumes/cloudcli/home/.claude",
  "codexHome": "/app/data/plugins_data/volumes/cloudcli/home/.codex",
  "provider": "claude",
  "autoStartCloudcli": true,
  "allowNonLoopback": false
}
```

### 5.5 Agent 编排调用契约

**路径 1（推荐，零改代码）**：LWT 工作流 `stepType: "Http"` 直接调桥接：

```json
{
  "name": "cloudcli-run",
  "stepType": "Http",
  "parameters": {
    "url": "http://127.0.0.1:18085/agent/run",
    "method": "POST",
    "body": "{\"projectPath\":\"/app/data/plugins_data/volumes/cloudcli/workspaces/demo\",\"message\":\"修复单元测试\",\"provider\":\"claude\",\"permissionMode\":\"acceptEdits\"}"
  },
  "timeoutSeconds": 900
}
```

依据：`HttpWebhookActivity` 只用 `url/method/body/timeoutSeconds`，Payload 走 JSON body（`WorkflowActivities.cs:107-160`）；桥接层注入 `x-api-key`，避免把密钥写进工作流定义。

**路径 2**：其他插件通过 `POST /api/Plugins/Invoke`（`PluginInvokeRequest` 支持 `Headers`）调桥接 `/agent/run`（`PluginBroker.cs:186-206`）。

**密钥获取**：CloudCLI `POST /api/settings/api-keys`（需 JWT）生成用户级 `x-api-key`，写入桥接配置一次；**不要**设置全局 `API_KEY` 环境变量——那会同时要求浏览器所有 `/api` 请求带 `x-api-key`，直接破坏 Web UI。

### 5.6 在线安装流程（关键实现约束）

```text
1. mkdir -p $LWT_VOLUME_DIR/runtime
2. 下载 Node（按 LWT_HOST_ARCH 选择 x64/arm64）：
   https://unofficial-builds.nodejs.org/download/release/v22.24.0/node-v22.24.0-linux-{arch}-musl.tar.xz
3. 解包到 runtime/node，PATH 前置 runtime/node/bin
4. cd $LWT_VOLUME_DIR/app && npm install @cloudcli-ai/cloudcli@<version> --omit=dev \
     --registry=<npmRegistry> --no-audit --no-fund
   环境：npm_config_better_sqlite3_binary_host_mirror / npm_config_node_pty_binary_host_mirror
5. 覆盖 node_modules/node-pty/prebuilds/linux-x64/pty.node
   ← 来源：npm pack @homebridge/node-pty-prebuilt-multiarch@0.15.0 内的 prebuilds/linux-musl-<arch>/pty.node
6. 校验：node -e "require('better-sqlite3');require('bcrypt')" 与一次真实 PTY spawn 探针
7. 写 storage/runtime.json（版本、sha256、安装时间），失败回滚到上一版本目录
```

硬性要求：

- 安装**必须**在桥接进程内异步执行；不能用 `hooks/install.sh` 作为自定义动作（30 秒 Polly 超时）。
- 安装期间 `Resident` 进程不能崩：所有下载/解包工作放在临时目录，成功后原子 `rename`。
- 失败必须保留上一可用版本（`runtime/versions/<ver>` + `current` 软链），满足回退。

---

## 6. 安全设计

1. **网络**：默认 `HOST=127.0.0.1`。`allowNonLoopback` 打开时才允许 `0.0.0.0`，并在 UI 给出红色警示；生产 `--net=host` 下等价于宿主端口，需配合防火墙/EasyTier 白名单。
2. **鉴权**：CloudCLI 自身账号（首次注册）；桥接 API 复用 LWT 会话（`/api/Plugins/...` 默认 `[Authorize]`），`/agent/*` 仅接受桥接内部注入的密钥，不向浏览器暴露。
3. **凭据**：`ANTHROPIC_API_KEY`/OAuth 凭据落在 `LWT_VOLUME_DIR/home/.claude`（0600），经 `CLAUDE_CONFIG_DIR` 注入；**严禁**写入 `plugin.json`。注意 `PluginEnvironmentSanitizer` 对含 `KEY/TOKEN/SECRET` 的 key 默认丢弃，仅当 key 明确出现在 `manifest.Environment` 中才放行——因此不要把密钥放清单，改由桥接进程 `spawn` 时以子进程环境注入。
4. **最小暴露**：`workspacesRoot` 默认限定在数据卷内；不默认挂载宿主 `/lwt` 或 `/root`。
5. **供应链**：固定 `cloudcli` 版本与 Node 版本；npm 包锁 `package-lock.json` 并记录 sha256；镜像源可切换为官方源（在 GitHub 可达的环境）。
6. **许可证**：README 标注 AGPL-3.0；不做二进制再分发。

---

## 7. 二期（可选）：子路径内嵌

一期交付后若需在 LWT 内嵌完整界面，在**桥接层**（我们已控制的 Node 进程）做与官方 nginx 模板等价的反代：

- 匹配 `/plugins/cloudcli/*` → 转发到 `127.0.0.1:18085/*`，同时改写 HTML/JS 响应中的根相对路径与 `register('/sw.js')`；
- 代理 `/plugins/cloudcli/ws`、`/plugins/cloudcli/shell` 的 WebSocket 升级；
- LWT 侧只需 `ingress` 路由 `duplex_stream`（`/plugins/cloudcli` 前缀，`stripPrefix:false`）。

风险：官方模板明确说明「前端仍以根相对路径调用 `/api`、`/ws`、`/shell`」，改写依赖对 JS 文本的替换，升级可能失效；因此二期必须有「改写失败自动回落到独立端口直开」的开关。

---

## 8. 分期实施

| 阶段 | 内容 | 预估 | 交付物 |
| :--- | :--- | :--- | :--- |
| P0 | 目录骨架 + `plugin.json` + `hooks/boot.sh` + 最小 `server.js`（`/health`、`/status`、`/config`） | 0.5 天 | 插件可在插件中心启动、探针 Ready |
| P1 | 在线安装流水线（Node 下载、npm 镜像、pty 补丁、版本目录与回滚、进度轮询） | 1 天 | `/install` 端到端成功；失败可回滚 |
| P2 | CloudCLI 子进程管理（spawn/健康检查/重启/崩溃自愈）+ `ui/index.html` 配置面板 | 1 天 | 可启动并在新标签页打开完整界面 |
| P3 | Agent 编排接口（`/agent/run`、`/agent/session`、密钥管理）+ 工作流示例 | 0.5 天 | 工作流可提交任务并拿到结果 |
| P4 | 文档（插件 README、部署说明、凭据说明）、`PluginInstallGuideModal` 文案校验 | 0.5 天 | 文档齐备 |
| P5（可选） | 子路径反代与 iframe 内嵌 | 1~2 天 | 开关式内嵌 |

---

## 9. 验收标准

**安装与启动**

1. 干净环境（生产镜像、无 node）执行 `Start`，插件在 ≤ 5 分钟内达到 `Running` 且 `/health` 返回 `ok=true`。
2. `POST /install` 返回 `202`；`GET /install/{jobId}` 依次出现 `download → npm → patch → verify → done`，全程插件进程不退出、LWT 探针不抖动。
3. 断网（GitHub 不可达）条件下安装仍成功；仅当 npm registry 不可达时失败并给出可读错误。
4. 删除 `runtime/` 后再次 `Start` 可自动重装；安装中断后 `Start` 能检测半成品并重来。

**功能**

5. 配置面板保存后 `GET /config` 一致，且敏感字段不回显；重启插件后配置保持。
6. CloudCLI 子进程默认监听 `127.0.0.1`；`allowNonLoopback=false` 时外部地址无法连接。
7. 首次打开 CloudCLI 可完成账号初始化；`claude` 凭据目录重启后仍保留。
8. 工作流 `Http` 步骤调用 `/agent/run` 成功返回 `{ success, sessionId, text|messages, tokens }`；`provider` 非法时返回 400 且不产生副作用。
9. 同一 `sessionId` 并发提交时，桥接返回 `409` 语义（与 CloudCLI 一致）。

**质量门禁**

10. 插件 UI 无 `pageerror`，不突破 `FE-CONTAINER-HEIGHT-LIMIT`。
11. 日志与配置中不出现任何真实密钥（`security-gate.cjs --full` 通过）。
12. 卸载/停用插件后端口释放，`18085` 可被其他插件占用。

---

## 10. 回退方式

| 失败点 | 回退动作 | 影响 |
| :--- | :--- | :--- |
| 在线安装失败 | 安装到 `runtime/versions/<new>`，失败删除该目录并保留 `current` 软链 | 无停机，仍用旧版本 |
| CloudCLI 新版本不兼容 | 配置回退 `cloudcliVersion` 到上一版本再 `/install` | 需重新安装约 1~2 分钟 |
| 桥接服务崩溃 | LWT `supervision.autoRestart` 自动拉起；熔断 3 次后停止 | CloudCLI 子进程随桥接退出（二期可考虑独立守护） |
| 端口冲突 | `portConflictPolicy: "avoid"` 自动避让，UI 展示实际端口 | 外链需用 UI 展示的 URL |
| 需要整体下线 | 插件中心「停用」并删除数据卷目录 `plugins_data/volumes/cloudcli` | 完全清理，无镜像改动 |

**部署侧回退不受影响**：本方案不改 `Dockerfile`/`Dockerfile.dev`、不改 C# 代码，`deploy-remote.ps1 -Mode Official -Rollback` 与常规发布流程无需调整。

---

## 11. 风险登记

| 编号 | 风险 | 等级 | 缓解 |
| :--- | :--- | :---: | :--- |
| R1 | CloudCLI 升级导致原生模块 ABI 或 loader 行为变化 | 高 | 固定版本 + 安装后校验探针 + 版本目录回滚 |
| R2 | 磁盘占用 1.3 GB（空闲 7.1 GB） | 中 | 可裁剪未使用的 provider 包（`@openai/codex-linux-x64`、`@anthropic-ai/sdk` 等），需在插件文档标注「非官方支持」 |
| R3 | 宿主级命令执行面暴露 | 高 | 默认回环 + 防火墙白名单 + 禁用全局 `API_KEY` + 审计日志 |
| R4 | AGPL 许可证合规 | 中 | 仅内部自托管；不打包分发 |
| R5 | GitHub 不可达导致依赖安装失败 | 中 | 强制 npmmirror 二进制镜像；提供 registry 可配置 |
| R6 | 安装耗时（无工具链 ~1.5 分钟，最坏 ~9 分钟） | 中 | 异步 + 进度；首启前在开发环境预热数据卷 |
| R7 | `resources.limits.pids=50` 会阻断 `claude` 子进程 | 中 | 清单设为 400；实测后按峰值调整 |
| R8 | 容器重启后 `runtime/` 丢失（若未挂载数据卷） | 低 | 强制写入 `LWT_VOLUME_DIR`（`/app/data` 已持久化） |

---

## 12. 与现有基线的一致性检查

- **不修改业务源码**：本方案仅新增 `plugins/cloudcli/` 与文档；C# 侧无改动。
- **复用优先**：Resident 监护、端口池、日志缓冲、KV、Assets Webview、`ingress`（二期）、工作流 `Http` 动作均复用现有实现。
- **KISS/YAGNI**：一期不引入子路径改写、不做多实例、不做宿主模式，桥接仅约 4 个业务端点 + 3 个透传端点。
- **凭据纪律**：密钥只落在数据卷文件与 KV；文档示例全部使用占位符（`sk-test-super-secret-12345`、`your_secure_password_here`）。

---

## 13. 决策建议

采纳方案 A，按 P0→P4 推进；P5 视是否有「必须内嵌」的产品要求再评估。若强行要求一期内嵌，则需接受对 CloudCLI 产物打补丁（方案 E）并承担升级即失效的维护成本。

---

## 14. 实施记录（2026-12-13）

### 14.1 已交付

| 阶段 | 交付物 | 状态 |
| :--- | :--- | :--- |
| P0 | `plugins/cloudcli/plugin.json`、`hooks/boot.sh`、`lib/bridge.js`（`/health` `/status` `/config`） | ✅ |
| P1 | `lib/installer.js` + `lib/runtime.js`：Node 下载、npm 镜像、pty 补丁、版本目录与回滚、进度轮询 | ✅ |
| P2 | `lib/cloudcli.js` 子进程守护 + `ui/index.html` 控制台（含嵌入式 CloudCLI 工作区） | ✅ |
| P3 | `lib/agent-api.js` + `/agent/run` `/agent/capabilities` `/agent/session`，密钥注入 | ✅ |
| P4 | 插件 README、本节实施记录 | ✅ |

### 14.2 实测结果（`linuxwebtool-dev`，5271）

- `POST /api/Plugins/cloudcli/Start` → `state=9`（Running），探针 `/health` 通过。
- 在线安装：`npm install` 全流程成功，`runtime/versions/1.37.13` 落盘，`current` 软链建立，安装任务 `state=succeeded / 100%`。
- CloudCLI 子进程：`state=running`，`/health` 200，Web UI 可打开并完成账号 + Git onboarding。
- `GET /agent/capabilities` 经桥接返回 CloudCLI 原始能力表。
- `POST /agent/run`：未登录时 CloudCLI 返回 200 但正文为 `Not logged in · Please run /login`；桥接已将其判定为 502 并附 `hint`，不再伪装成功。
- 凭据生命周期：写入 `ANTHROPIC_API_KEY` 后立即重启子进程并注入环境；清空后子进程重启且 `/proc/<pid>/environ` 中不再出现该变量。

### 14.3 与原始设计的偏差（均为实测驱动）

| 项 | 原设计 | 实际 | 原因 |
| :--- | :--- | :--- | :--- |
| 打开 CloudCLI | 新标签页 `window.open` | 面板内全屏 iframe 工作区 | 宿主 Webview iframe 的 sandbox 不含 `allow-popups`，`window.open` 被 Chromium 阻断 |
| CloudCLI 监听 | 默认 `127.0.0.1` | 默认 `0.0.0.0`（可在配置切回） | 浏览器需经发布端口 `18086` 直连；桥接自身仍只监听回环 |
| 运行时判定 | 仅看托管 Node | 区分 `nodeInstalled` / `nodeAvailable` / `cloudcliInstalled` | 开发镜像自带 Node，原判定把「已装好 CloudCLI」误显示为「运行时缺失」 |
| `claude` 路径 | 统一 `x64-musl` | 按 `process.arch` 探测 musl 与 gnu 两种目录 | 产物目录名随平台包变化 |
| Agent 错误语义 | 透传 200 | 空产出 / provider 错误统一映射 502 + hint | 避免「成功但无内容」 |

### 14.4 未覆盖 / 后续

- 生产 `linuxwebtool`（5270）未部署本插件；生产镜像无 node，需先走 `boot.sh` 的 Node 下载分支，尚未实测。
- 首次安装耗时实测约 5 分钟（无本地缓存、依赖 npmmirror），符合文档 §11 R6 的预期区间。
- 真实模型产出依赖用户提供 `ANTHROPIC_API_KEY` 或 CLI 登录态，仓库内不保存任何真实凭据。
- P5（子路径改写内嵌）未实施；当前嵌入式展示走独立端口，无需改写。
