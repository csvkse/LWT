# web-vscode 插件：可行性与架构方案（二期）

> 状态：已实施（2026-12-13）
> 前置：[文件管理器 Monaco 编辑器](files-monaco-editor-design-and-contract.md)、[11. 运行时自准备插件](plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md)
> 形式参照：`plugins/cloudcli`

---

## 1. 结论

用 **coderaft**（code-server 的零依赖重打包）做 `web-vscode` 插件，形态与 cloudcli 相同：

```
hooks/boot.sh  →  自管 Node（或系统 Node）  →  lib/bridge.js（控制面，127.0.0.1:{port}）
                                                    ↓ spawn
                                             coderaft（数据面，127.0.0.1:vscodePort）
                                                    ↑
                                    平台 Ingress / 插件控制台内嵌 iframe
```

与 cloudcli 的关键差别：coderaft 前端**只用相对路径**（实测 0 个绝对资源 URL），因此可以经 LWT 子路径反代；但 VS Code 工作台**必须** WebSocket，而 LWT Ingress 的 `http_reverse_proxy` 不支持 Upgrade——所以数据面仍然独立端口，由插件控制台用全屏 iframe 内嵌（与 cloudcli 现有做法一致）。

---

## 2. 为什么选 coderaft 而不是 code-server

| 维度 | code-server@4.150.0 | coderaft@0.0.45 |
| :--- | :--- | :--- |
| npm 安装结果 | **失败**：`@vscode/spdlog` 在 Alpine gcc15 + LTO + fortify 下编译报错 | 成功 |
| 构建工具 | 需要 `build-base python3 linux-headers krb5-dev` | **不需要** |
| 磁盘 | 预估 400-700MB | **24.8MB** |
| Node 要求 | 24（4.106.3 要 22） | 24 |
| 原生模块 | node-pty/watcher/spdlog/sqlite3 全量编译 | 已替换为 shim（zigpty / ripgrep-node） |
| musl/Alpine | 官方不支持 | 官方明确支持 |
| 单进程 | 是 | 是（内部解包到 `$TMPDIR/coderaft/<hash>`） |

实测：开发容器（musl Node 24.24.0）与生产容器（glibc Node 24.24.0）均安装成功、`healthz` 200、VS Code 工作台正常渲染。

---

## 3. 实测事实基线

| 项 | 结果 |
| :--- | :--- |
| `npm install coderaft@0.0.45` | 17-53 秒，`node_modules` 24.8MB |
| 运行时内存 | 49-56MB |
| HTTP 首页 | 200，`text/html` |
| 资源 URL | 全部相对（`./_static/...`、`stable-<hash>/static/...`），0 个绝对路径 |
| 保留路由命中 | 0（不触碰 `/api`、`/app`、`/assets`、`/terminal`） |
| WebSocket 升级 | 101（工作台必需） |
| `--base-url /vscode` | 页面 200，但资源 URL 仍为相对路径；`/vscode/healthz` 与 `/healthz` 都 200 |
| `--without-connection-token` | 可用（本次采用，鉴权由平台 Ingress/桥接承担） |
| `--connection-token` | 生成 `?tkn=<uuid>`，可配合 token-file |
| 解包位置 | `$TMPDIR/coderaft/<hash>`；可用 `CODE_MODULES_DIR` 覆盖 |
| 生产镜像 Node | `/usr/local/bin/node` v24.24.0，**glibc**（宿主 bind mount） |
| 开发镜像 Node | `/usr/bin/node` v24.24.0，**musl** |
| `npm` 生产可用 | 是（`/usr/bin/npm` 11.12.1） |
| 生产 `github.com` | 不通；`registry.npmjs.org` 与 `registry.npmmirror.com` 通 |
| 生产 `/app/data` 剩余 | 约 2.2-2.7GB |
| 开发 `/app/data` 剩余 | 46.8GB（`/lwt` 共享盘） |

---

## 4. 架构

### 4.1 组件

| 组件 | 职责 |
| :--- | :--- |
| `hooks/boot.sh` | 秒级引导：定位 Node（受管 → 系统），exec 桥接；不做 npm install |
| `lib/bridge.js` | 控制面 HTTP：状态、配置、安装任务、启停/重启、日志、能力代理 |
| `lib/config.js` | `config.json` + `secrets.json`（0600）原子写 |
| `lib/runtime.js` | 受管 Node 目录、版本目录、`current` 软链、体积统计 |
| `lib/installer.js` | 异步任务：`npm install coderaft@<ver>` → 校验 → 翻转软链 |
| `lib/vscode.js` | coderaft 子进程守护、健康检查、有界自动重启、日志环形缓冲 |
| `ui/index.html` | 零构建控制台 + 全屏 iframe 工作区 |

### 4.2 数据卷布局

```
$LWT_VOLUME_DIR/
├── config.json
├── secrets.json            # bridgeToken（0600）
├── runtime/
│   ├── node/               # 可选受管 Node
│   ├── versions/<ver>/     # 每个 coderaft 版本一棵 node_modules
│   ├── current -> versions/<ver>
│   ├── state.json
│   └── jobs.json
├── server-data/            # coderaft --server-data-dir
├── user-data/              # coderaft --user-data-dir
├── extensions/             # coderaft --extensions-dir
└── workspaces/             # 默认工作区
```

### 4.3 端口

| 端口 | 用途 | 绑定 |
| :--- | :--- | :--- |
| `{port}`（LWT 分配，默认 18083） | 桥接控制面，Ingress `/plugins/web-vscode/` | `127.0.0.1` |
| `vscodePort`（默认 18087） | coderaft 数据面 | `0.0.0.0`（开发容器发布区间） |

已占用：18080 socks5-proxy、18084 agents-hub、18085 cloudcli、18090 socks5-forwarder。剩 18081-18083、18086-18089。

### 4.4 生命周期状态机

```
stopped --start--> starting --healthy--> running
   ^                  |                     |
   |                  +--timeout--> degraded |
   +-----stop-------- +---------------------+
                      +--crash--> restarting (<=3) --> running | backoff
```

- 就绪判定：轮询 `GET http://127.0.0.1:{vscodePort}/healthz`，2 秒间隔、60 秒上限。
- 崩溃自动重启上限 3 次；超限进入 `backoff`，由人工或下一次 start 重置。
- 桥接进程重启时，`jobs.json` 中 `running/queued` 的任务惰性对账为 `interrupted`。

---

## 5. 契约

### 5.1 清单（`plugins/web-vscode/plugin.json`）

- `profile: Resident`、`runtime: Bash`、`entrypoint: hooks/boot.sh`
- `network.mode: port`、`port: 18083`（端口池自动避让）
- `ingress.routes[0]`：`/`、`Prefix`、`stripPrefix: true`、`auth: platform_session`、`transport.mode: http_reverse_proxy`
- `storage.enableKv: true`
- `supervision.autoRestart: true`、`autoStart: false`

> Ingress 只承载控制台（纯 HTTP）。工作台 iframe 直连 `vscodePort`。

### 5.2 HTTP 接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/health` | 公开探针，不鉴权 |
| GET | `/status` | 运行时、进程、安装任务、配置摘要 |
| GET/PUT | `/config` | 读写配置（密钥只回是否已设置） |
| POST | `/install` | 202 + `jobId`；异步 npm install |
| GET | `/install/{id}` | 任务进度与日志尾部 |
| POST | `/start` `/stop` `/restart` | 数据面控制 |
| GET | `/logs?lines=N` | 数据面日志尾部 |
| GET | `/workspace-url` | 返回浏览器可用的数据面 URL（含宿主公网 IP） |

鉴权：`X-WebVSCode-Bridge-Token`、平台 JWT（结构校验）、`lwt_token` Cookie。

### 5.3 行为边界

| 场景 | 行为 |
| :--- | :--- |
| 重复 `POST /install` | 已有活动任务则 409 + 现有 `jobId` |
| 桥接重启时任务未完成 | 状态置 `interrupted` |
| `vscodePort` 被占用 | coderaft 自身监听失败；桥接记录 `lastError`，状态 `degraded` |
| 快速连点 start | `starting` 状态下短路返回当前状态 |
| stop 超时 | SIGTERM 后 8 秒 SIGKILL |
| 路径不存在 | 404 JSON |
| 请求体超限 | 413 |
| 凭据未配置 | 桥接令牌缺失时拒绝调用（配置保存时自动生成） |

---

## 6. 安全

1. coderaft 以 `--without-connection-token` 启动，**只监听回环或容器已发布端口**；对外访问依赖平台 Ingress 的 `platform_session` 与插件控制台的 iframe 同源策略。
2. 若 `vscodePort` 绑定 `0.0.0.0`（开发容器需要），等同把 IDE 暴露到容器网络。文档明确要求：生产环境将 `listenHost` 设为 `127.0.0.1`，浏览器经 EasyTier / 防火墙白名单访问；或改用桥接反代（见 §8）。
3. `secrets.json` 0600；接口与日志不回显。
4. 工作区默认为 `$VOLUME/workspaces`，不自动挂载宿主根目录；用户可在控制台显式修改。

---

## 7. 实施步骤

1. 清单 + 引导 + 配置/运行时/安装/守护/桥接 + 控制台 UI。
2. 前端门禁与凭据门禁本地通过。
3. 开发容器安装 → 启动 → iframe 工作台验收（打开文件、编辑、保存、终端）。
4. 生产容器同样冒烟（只读 + 临时目录，不写业务数据）。
5. 文档与 README。

### 7.1 实施记录（2026-12-13）

| 步骤 | 实测结果 |
| :--- | :--- |
| code-server@4.150.0 直接安装 | ❌ `@vscode/spdlog` 在 Alpine gcc15 + LTO + fortify 下编译失败 |
| coderaft@0.0.45 安装（musl Node） | ✅ 17 秒 / 24.8MB |
| coderaft@0.0.45 安装（glibc Node，生产） | ✅ 53 秒 / 24.8MB |
| 插件安装任务 | ✅ 约 15 秒，`completed 100%` |
| 平台启动 | ✅ `state=2`，端口 18083 分配 |
| 控制台（`/api/Plugins/web-vscode/Assets/ui/index.html`） | ✅ 状态、日志、按钮全部正确 |
| 全屏 iframe 工作台 | ✅ VS Code 完整加载，文件树 / 编辑 / 终端可用 |
| C# 语法高亮 | ✅ `mtk*` token、状态栏 `C#` |
| 终端真实写入 | ✅ `echo ... > terminal-proof.txt` 落盘验证 |
| 生产容器冒烟 | ✅ `healthz 200`，临时目录已清理 |
| 重启后的锁文件 | ✅ 新增 `clearStaleLocks()`，重启后无 `vscode.lock` 报错 |

**踩到的坑**

1. **定制 header 名被归一化**：`X-WebVSCode-Bridge-Token` 经 fetch 变成
   `x-webvscode-bridge-token`，鉴权静默失败。改为全连字符的
   `x-lwt-web-vscode-token`。
2. **自动启动时机**：桥接启动时的 `currentVersion()` 在首次安装前为空，
   安装完成后需要补一次 `autoStartVscode` 判断。
3. **SIGKILL 遗留锁**：`user-data/User/workspaceStorage/*/vscode.lock` 残留会让下次
   启动报 `EEXIST`；启动前清理（仅在无自身进程时）。
4. **Bridge 作为 Resident 进程** 只监听 `127.0.0.1:$PORT`；IDE 数据面必须单独端口。
5. **`claude` / `codex` 在 IDE 终端里找不到**：cloudcli 把它们发布到 `/root/.local/bin`
   （容器 `/usr/local/bin` 是只读 bind mount），PATH 靠 `/root/.bashrc`、`/root/.profile`
   注入。web-vscode 为隔离把 `HOME` 指向插件卷，终端不再读 `/root` 的 rc 文件，
   因此 PATH 丢失该目录。修复分两层：
   - IDE 子进程环境显式把 `/root/.local/bin`、`/usr/local/sbin`、`/usr/local/bin`、
     `<HOME>/.local/bin` 去重后追加进 `PATH`；
   - 向插件 HOME 的 `.bashrc` / `.profile` 幂等写入 PATH 块，覆盖交互式登录 shell
     重置 PATH 的情形。

   实测：修复后 IDE 终端 `which claude` → `/root/.local/bin/claude`，
   `claude --version` → `2.1.346 (Claude Code)`。

---

## 8. 已知限制与后续

| 限制 | 影响 | 后续 |
| :--- | :--- | :--- |
| LWT Ingress 不支持 WebSocket | 工作台不能走 `/plugins/web-vscode/` 单一入口 | 平台级 `subpath_proxy` transport（YARP `IHttpForwarder`）可作为三项能力补齐：HTTP+WS 同路、Host 透传、`Set-Cookie Path` 改写 |
| 浏览器需能直连 `vscodePort` | 生产需端口发布或 EasyTier | 或在桥接层内置反向代理 |
| 生产镜像无 .NET SDK | VS Code 内 C# 补全不可用 | 可在工作区插件市场安装 C# 扩展，但需另行提供 SDK |
| `github.com` 不通 | VS Code 扩展市场部分资源不可达 | 使用 npmmirror 镜像或离线 VSIX |
| 首次启动解包 | 约 200MB 临时解压，增加启动时间 | 可用 `CODE_MODULES_DIR` 指向持久目录避免重复解包 |

---

## 9. 回退

删除 `plugins/web-vscode/`，插件中心移除；数据卷 `$VOLUME` 可保留或删除。不涉及数据库结构或平台契约变更。
