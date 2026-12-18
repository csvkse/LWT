# CloudCLI 远程 Agent 工作台（LWT 内置插件）

在 LinuxWebTool 插件体系内自托管 [CloudCLI](https://cloudcli.ai)（Claude Code / Codex / OpenCode 的 Web 工作台），
并把它的 Agent 接口暴露给 LWT 工作流与其他插件。

- **不修改容器镜像**：Node.js 运行时与 CloudCLI 依赖全部安装在插件数据卷内，可重装、可升级、可回滚。
- **配置可视化**：端口、监听地址、工作区、凭据目录、npm 源、Agent 密钥均在插件控制台编辑。
- **Agent 编排**：`POST /agent/run` 供工作流 `http` 步骤或其他插件调用；密钥只保留在桥接进程侧。

设计依据见 [`docs/cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md`](../../docs/cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md)。

---

## 1. 结构

```
plugins/cloudcli/
├── plugin.json          # 清单：Resident + Bash 引导 + port 18085 桥接
├── hooks/
│   ├── boot.sh          # 引导：准备运行时（下载 Node.js 22 musl），exec 桥接
│   └── status.sh        # 卡片诊断动作，输出单行 JSON
├── lib/
│   ├── bridge.js        # HTTP 服务：状态 / 配置 / 安装 / 进程 / Agent 代理
│   ├── config.js        # config.json + secrets.json（0600），原子写
│   ├── runtime.js       # 版本目录、current 软链、PTY 打补丁、体积统计
│   ├── installer.js     # 异步安装任务：npm install → 补丁 → 校验 → 切换
│   └── cloudcli.js      # CloudCLI 子进程守护 + 健康检查 + 自动重启
├── ui/index.html        # 零构建原生 ESM 控制台
├── run/                 # 运行时目录（LWT 注入）
└── storage/             # 本地开发时的数据卷回退目录
```

数据卷布局（生产：`/app/data/plugins_data/volumes/cloudcli`）：

```
config.json          # 非敏感配置
secrets.json         # agentApiKey / bridgeToken（0600）
runtime/
  node/              # 受管 Node.js（musl）
  versions/<ver>/    # 每个 CloudCLI 版本一棵 node_modules
  current -> versions/<ver>
  state.json
  jobs.json
home/                # HOME，含 .claude / .codex / .config/opencode
workspaces/          # CloudCLI 项目根
```

---

## 2. 首次使用

1. 插件中心打开 `CloudCLI 远程 Agent 工作台` → 点击 **安装 / 升级运行时**。
   - 自动下载 Node.js 22 musl 到数据卷，然后 `npm install @cloudcli-ai/cloudcli@<version>`；
   - 安装期间会替换 `node-pty` 的 glibc 预编译为 musl 版本（原因见文档 §2.1）。
2. 安装完成后点击 **启动**，再点 **↗ 打开 CloudCLI**。
   - CloudCLI 会在插件面板内以全屏工作区嵌入展示（宿主 iframe 不授予 `allow-popups`，因此不用新窗口）。
3. 在 CloudCLI 页面完成账号初始化与 Git 身份设置。
4. CloudCLI → Settings → API Keys → 新建密钥，回到本控制台粘贴到 **Agent API Key** 并保存。
5. 让 Agent 真正产出内容，还需任选其一：
   - 在 CloudCLI 内登录 Claude（`claude /login`，凭据存于数据卷 `home/.claude`）；或
   - 在本控制台填写 **ANTHROPIC_API_KEY**（写入 `secrets.json`，注入 CloudCLI 子进程环境，不回显）。
6. 填写后保存会触发 CloudCLI 自动重启；随后「Agent 编排快速测试」即可提交任务。

---

## 3. 配置项

| 字段 | 默认 | 说明 |
| :--- | :--- | :--- |
| `cloudcliVersion` | `1.37.13` | 安装的 npm 包版本 |
| `nodeVersion` | `22.24.0` | 受管 Node.js 版本（引导阶段使用） |
| `cloudcliPort` | `18086` | CloudCLI 监听端口，须落在开发容器已发布的 `18080-18090` |
| `listenHost` | `0.0.0.0` | `0.0.0.0` 允许浏览器经发布端口访问；`127.0.0.1` 仅容器内 |
| `workspacesRoot` | `$VOLUME/workspaces` | CloudCLI 项目根目录 |
| `claudeConfigDir` / `codexHome` / `opencodeConfigDir` | `$VOLUME/home/...` | 各 CLI 凭据目录，重启与升级后保留 |
| `npmRegistry` | `https://registry.npmmirror.com` | npm 源 |
| `binaryMirrors` | npmmirror | 原生模块预编译镜像（GitHub 不可达时必需） |
| `provider` | `claude` | `/agent/run` 未指定 provider 时的默认值 |
| `claudeCliPathOverride` | 空 | 留空使用 CloudCLI 自带 SDK 内的 `claude`（`runtime.js` 会探测 musl/gnu 两种目录） |
| `extraEnv` | `{}` | 追加环境变量；`API_KEY` 会被忽略（会破坏 Web UI 鉴权） |

**密钥字段**（写入 `secrets.json`，0600，接口只返回是否已设置）：

| 密钥 | 用途 |
| :--- | :--- |
| `agentApiKey` | CloudCLI `x-api-key`，桥接代理 `/agent/*` 时自动注入 |
| `anthropicApiKey` | 注入 CloudCLI 子进程的 `ANTHROPIC_API_KEY`，供内置 `claude` 使用 |
| `bridgeToken` | 桥接自身 API 令牌（自动生成），供工作流与其他插件调用 |

> 桥接端口 `18085` 由 LWT 端口池分配（`plugin.json` 的 `network.port`），可被 `-p 18080-18090` 覆盖避让；
> CloudCLI 自身端口 `18086` 独立配置。

---

## 4. Agent 编排调用

### 4.1 工作流 `http` 步骤

```json
{
  "name": "cloudcli-run",
  "stepType": "Http",
  "timeoutSeconds": 900,
  "parameters": {
    "url": "http://127.0.0.1:18085/agent/run",
    "method": "POST",
    "body": "{\"projectPath\":\"<workspace>\",\"message\":\"修复单元测试\",\"provider\":\"claude\",\"permissionMode\":\"acceptEdits\"}"
  }
}
```

工作流执行器在同一容器内，需携带 `X-CloudCLI-Bridge-Token` 或平台 JWT。
桥接令牌位于数据卷 `secrets.json` 的 `bridgeToken`（0600，不会回显）。

### 4.2 插件互调

`POST /api/Plugins/Invoke`，`pluginId: "cloudcli"`，`actionOrPath: "agent/run"`，`payload` 为上述 JSON。

### 4.3 直接 HTTP

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/health` | 公开探针 |
| GET | `/status` | 运行时、CloudCLI 进程、安装任务、配置 |
| GET/PUT | `/config` | 配置读写（密钥仅返回是否已设置） |
| POST | `/install` | 202 + `jobId`；`GET /install/{id}` 轮询进度 |
| POST | `/start` `/stop` `/restart` | CloudCLI 子进程控制 |
| GET | `/agent/capabilities` | 透传 CloudCLI 能力（权限模式等） |
| POST | `/agent/run` | 透传 `POST /api/agent`，自动注入 `x-api-key` |
| GET | `/agent/session?id=<id>` | 会话是否仍在运行 |

---

## 5. 内置 Agent（CloudCLI 私有发布）

CloudCLI 自带 `claude` 与 `codex`。本插件会把可用的可执行文件发布到**插件卷内的私有目录** `runtime/agent-bin`：

| 维度 | 约定 |
| :--- | :--- |
| 发布位置 | `<插件卷>/runtime/agent-bin`（仅本插件独占） |
| 生效范围 | 仅注入 CloudCLI 自身及其子进程（含内置 Shell 标签页）的 `PATH` |
| 全局 `claude`/`codex` | 由 `agents-hub` 单一所有者发布到 `~/.local/bin`，本插件不再写入 `/usr/local/sbin`、`/usr/local/bin` 或 `~/.local/bin` |
| 旧版本迁移 | 启动/发布时仅删除带 `# managed by lwt-cloudcli-agents` 标记的普通文件 shim；符号链接与外部文件绝不触碰 |
| 完整性校验 | 完整 `npm install` 后，平台包二进制可能被截断为 1 字节且 npm 仍认为「已是最新」。安装流程会按最小体积阈值检测，命中则**先删除平台包目录再定向重装**。 |
| 自愈 | 每次安装与每次桥接启动都会重新校验并发布；插件停止时不再清理私有目录 |
| 手动操作 | 控制台「内置 Agent」面板的 **校验并修复 Agent** / **重新发布到 PATH**，对应 `POST /agents/repair` 与 `POST /agents/publish` |
| 验证 | CloudCLI 子进程内 `claude --version` 与 `codex --version` 应分别返回版本号；详情见 [`docs/dev/cloudcli-agentshub-path-ownership.md`](../../docs/dev/cloudcli-agentshub-path-ownership.md) |

> 可执行 ≠ 已认证。真正执行推理仍需 `ANTHROPIC_API_KEY`（控制台字段）或 CloudCLI 内 `claude /login`。

---

## 6. 安全

- 桥接只监听 `127.0.0.1`；插件 Ingress 使用 `platform_session` 鉴权。
- CloudCLI 对外暴露时仍有自己的账号密码；建议仅通过 EasyTier / 防火墙白名单访问。
- 密钥仅存于 `secrets.json`（0600），清单、日志与界面均不回显。
- 不设置全局 `API_KEY`：那会要求浏览器所有 `/api` 请求携带 `x-api-key`，直接破坏 Web UI。

---

## 7. 回滚与排障

| 现象 | 处理 |
| :--- | :--- |
| 安装失败 | 控制台查看 `install-hint` 与任务日志；旧版本仍保留在 `runtime/versions/` |
| 新版本异常 | 配置改回上一版本 → 重新安装；或手动把 `current` 指回旧目录 |
| PTY 报错 / 终端不可用 | 确认安装步骤含 `patch native modules`；日志中应有 musl 补丁记录 |
| `npm install` 超时 | 检查 `npmRegistry` 与 `binaryMirrors` 可达性（`github.com` 在生产宿主不可达） |
| 端口冲突 | 插件端口池自动避让；CloudCLI 端口在配置中改到 18081-18089 |

插件自身日志：插件中心 → 卡片 → 日志；CloudCLI 日志：控制台「CloudCLI 日志」面板。
