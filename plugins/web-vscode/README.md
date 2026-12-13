# Web VS Code 工作台（LWT 内置插件）

在 LinuxWebTool 插件体系内自托管 [coderaft](https://github.com/pithings/coderaft)（code-server 的零依赖重打包），
提供完整的浏览器 VS Code：文件树、编辑、终端、扩展。

- **零编译工具**：coderaft 把所有原生模块替换为 shim，`npm install` 不需要 gcc/python。
- **体积小**：数据卷占用约 25MB；首次启动在卷内解包约 200MB 的临时树。
- **配置可视化**：版本、IDE 端口、监听地址、工作区根目录、npm 源均在插件控制台编辑。
- **不改镜像**：依赖全部装在插件数据卷内，可重装、可升级、可回滚。

设计依据见 [`docs/web-vscode-plugin-feasibility-and-architecture-plan.md`](../../docs/web-vscode-plugin-feasibility-and-architecture-plan.md)。

---

## 1. 结构

```
plugins/web-vscode/
├── plugin.json          # 清单：Resident + Bash 引导 + port 18083 桥接
├── hooks/
│   ├── boot.sh          # 引导：定位 Node（受管 → 系统 → 下载），exec 桥接
│   └── status.sh        # 卡片诊断动作，输出单行 JSON
├── lib/
│   ├── bridge.js        # HTTP 服务：状态 / 配置 / 安装 / 进程 / 日志 / 工作区入口
│   ├── config.js        # config.json + secrets.json（0600），原子写
│   ├── runtime.js       # 版本目录、current 软链、体积统计
│   ├── installer.js     # 异步安装任务：npm install coderaft → 校验 → 切换
│   └── vscode.js        # coderaft 子进程守护 + 健康检查 + 有界自动重启 + 陈旧锁清理
├── ui/index.html        # 零构建原生 ESM 控制台
└── storage/             # 本地开发时的数据卷回退目录
```

数据卷布局（生产：`/app/data/plugins_data/volumes/web-vscode`）：

```
config.json
secrets.json             # bridgeToken（0600）
runtime/
  node/                  # 可选受管 Node.js
  versions/<ver>/        # 每个 coderaft 版本一棵 node_modules
  current -> versions/<ver>
  state.json
  jobs.json
server-data/             # coderaft --server-data-dir
user-data/               # coderaft --user-data-dir
extensions/              # coderaft --extensions-dir
home/                    # HOME，含 .config / .local
tmp/                     # coderaft 解包缓存（TMPDIR）
workspaces/              # 默认工作区
```

---

## 2. 首次使用

1. 插件中心打开 `Web VS Code 工作台` → 点击 **安装 / 升级 IDE**。
   - 从 npm 拉取 `coderaft@<version>`（约 25MB，20~60 秒），无需编译工具。
2. 安装完成后点击 **启动**，再点 **↗ 打开工作台**。
   - 工作台在控制台内以全屏 iframe 展示（宿主 iframe 不授予 `allow-popups`）。
3. 在 VS Code 中打开 `$VOLUME/workspaces` 下的文件；终端可用。

---

## 3. 配置项

| 字段 | 默认 | 说明 |
| :--- | :--- | :--- |
| `coderaftVersion` | `0.0.45` | 安装的 npm 包版本（决定 VS Code 版本） |
| `nodeVersion` | `24.24.0` | 仅在需要下载受管 Node 时使用 |
| `npmRegistry` | `https://registry.npmmirror.com` | npm 源 |
| `vscodePort` | `18087` | IDE 数据面端口，须落在开发容器已发布的 `18080-18090` |
| `listenHost` | `0.0.0.0` | `0.0.0.0` 允许浏览器经发布端口访问；`127.0.0.1` 仅容器内 |
| `workspacesRoot` | `$VOLUME/workspaces` | 默认工作区根目录 |
| `autoStartVscode` | `false` | 安装后或桥接启动时自动拉起 IDE |
| `extraArgs` | `[]` | 追加 coderaft 参数 |
| `injectClaudeEnv` | `true` | 是否把 Claude 凭据传给 IDE 终端 |
| `claudeConfigSource` | `空` | `settings.json` 绝对路径；空则依次探测 cloudcli 卷、`/root/.claude` |

**密钥**：`secrets.json` 的 `bridgeToken`（0600）自动生成，接口只返回是否已设置。

---

## 4. 接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/health` | 公开探针 |
| GET | `/status` | 运行时、进程、安装任务、配置摘要 |
| GET/PUT | `/config` | 配置读写（密钥仅返回是否已设置） |
| POST | `/install` | 202 + `jobId`；`GET /install/{id}` 轮询进度 |
| POST | `/start` `/stop` `/restart` | IDE 子进程控制 |
| GET | `/logs?lines=N` | IDE 日志尾部 |
| GET | `/workspace-url` | 浏览器可用的 IDE 地址 |

鉴权：`X-LWT-Web-VSCode-Token`（即 `x-lwt-web-vscode-token`，桥接令牌）、平台 JWT、
`lwt_token` Cookie。插件 Ingress 使用 `platform_session`。

> Header 名全部用连字符分隔。HTTP/1.1 头名大小写不敏感，但单词内部的驼峰不是分隔符，
> `X-WebVSCode-Bridge-Token` 会被归一化成 `x-webvscode-bridge-token`，导致静默鉴权失败。

---

## 5. 为什么 IDE 走独立端口

VS Code 工作台必须 WebSocket。平台 Ingress 的 `http_reverse_proxy` 只转发普通 HTTP，
`duplex_stream` 做原始 TCP 对拷、不做 HTTP 语义转发。因此：

- **控制台**（纯 HTTP）走 `/plugins/web-vscode/`，由平台鉴权。
- **IDE** 监听 `vscodePort`，控制台用全屏 iframe 直连。

coderaft 前端资源全部是相对 URL（实测 0 个绝对路径），不会命中宿主保留路由
（`/api`、`/app`、`/assets`、`/terminal`），所以如果将来平台支持 HTTP+WS 同路反代，
本插件无需改动前端即可迁到子路径。

---

## 6. 安全

- 工作区默认限定在插件数据卷内，不自动挂载宿主根目录。
- 生产环境建议 `listenHost=127.0.0.1`，经 EasyTier 或防火墙白名单访问；设为 `0.0.0.0`
  时任何能连到该端口的人都能打开工作台。
- 不设置 URL 连接令牌：令牌会进入桥接日志与浏览器历史；鉴权由平台 Session 承担。
- 密钥仅存于 `secrets.json`（0600），清单、日志与界面均不回显。

---

## 7. 回滚与排障

| 现象 | 处理 |
| :--- | :--- |
| 安装失败 | 控制台查看安装日志；旧版本仍保留在 `runtime/versions/` |
| 新版本异常 | 配置改回上一版本 → 重新安装；或手动把 `current` 指回旧目录 |
| 启动后 `degraded` | 查看 IDE 日志；常见原因是端口被占用或 Node 版本不符 |
| `EEXIST ... vscode.lock` | 启动时已自动清理；若仍失败，删除 `user-data/User/workspaceStorage/*/vscode.lock` |
| 浏览器连不上 `vscodePort` | 确认 `deploy-remote.ps1` 的 `-p` 映射覆盖该端口（开发容器仅 18080-18090） |
| `npm install` 超时 | 检查 `npmRegistry` 可达性 |

### 与 cloudcli 的 Agent 联动

cloudcli 会把 `claude` / `codex` 发布到 `/root/.local/bin`（`/usr/local/bin` 是只读 bind mount 时
退到用户目录）。本插件把 `HOME` 指向插件卷以隔离配置，因此启动 IDE 时会：

1. 在 IDE 子进程的 `PATH` 中补上 `/root/.local/bin`、`/usr/local/sbin`、`/usr/local/bin`
   与 `<HOME>/.local/bin`（去重）；
2. 向 `<HOME>/.bashrc`、`<HOME>/.profile` 幂等写入同一 PATH 块。

所以只要先在 cloudcli 完成运行时安装，`claude` / `codex` 就能直接在 IDE 终端里运行。
可执行 ≠ 已认证：推理仍需 API Key 或 CLI 登录态。

### Claude 凭据传递

IDE 的 `HOME` 在插件卷内，claude 按默认路径找不到 `~/.claude/settings.json`，会回落到
`api.anthropic.com`（本环境不可达）并报 403。插件因此在启动 IDE 时只读地取一份
`settings.json` 的 `env` 块，把 `ANTHROPIC_*` / `CLAUDE_CODE_*` 变量注入 IDE 进程：

- 探测顺序：`claudeConfigSource` → cloudcli 卷 `home/.claude/settings.json` → `/root/.claude/settings.json`。
- 容器环境里已显式设置的变量优先，不被覆盖。
- 不复制文件、不写入插件卷；日志只记来源路径与变量名，不记值。轮换密钥后重启 IDE 生效。
- 关闭方式：控制台把「向 IDE 终端传递 Claude 凭据」设为关闭，或 `injectClaudeEnv=false`。


插件自身日志：插件中心 → 卡片 → 日志；IDE 日志：控制台「IDE 日志」面板。
