# Agent 配置中心（agents-hub）

以 `~/.agents` 为单一事实来源，治理 Claude Code / Codex / OpenCode 的 Skills、全局提示词与内置 Agent。

- **体检**：BOM、`name`/`description` 缺失、目录名与 front matter 不一致、大小写重复、断链符号链接、`SKILL.md`/`skill.md` 混用。
- **提示词单源分发**：一份主提示词生成各 Agent 的 `CLAUDE.md` / `AGENTS.md`，带哈希与预览 diff。
- **凭据门禁**：扫描工作区，命中即报告（只回位置与规则名，不回明文）；提交前强制扫描，命中拒绝提交。
- **Git 同步**：状态 / 拉取 / 提交推送，全部异步任务；不使用 force。
- **内置 Agent 复用**：自动识别 CloudCLI 插件发布的 `claude` / `codex`，terminal 直接可用。

设计与边界见 [`docs/agent-config-hub-plugin-feasibility-and-architecture-plan.md`](../../docs/agent-config-hub-plugin-feasibility-and-architecture-plan.md)。

---

## 1. 结构

```
plugins/agents-hub/
├── plugin.json              # Resident + native + port 18084 + ingress(platform_session)
├── go.mod
├── cmd/agents-hub/main.go   # 参数解析、HTTP 生命周期、优雅退出
├── internal/
│   ├── hub/                 # 路由、鉴权、计划/应用、任务、策略
│   ├── registry/            # Skills 与提示词索引
│   ├── lint/                # 体检规则
│   ├── guard/               # 凭据扫描（脱敏输出）
│   ├── gitx/                # git 封装（PATH → 宿主 /proc/1/root）
│   └── store/               # JSON 状态：settings / audit
├── ui/index.html            # 零构建 ESM 控制台
├── run/.gitkeep
└── storage/.gitkeep
```

## 2. 首次使用

1. 插件中心启动本插件。
2. 打开控制台，在「设置」里确认 `.agents` 根目录与两个提示词目标路径。
3. 勾选「允许写操作」并保存（默认只读，所有写接口返回 403）。
4. 在「概览」查看 Skills / 问题 / 凭据；在「提示词分发」点 **预览 diff**，确认后 **应用计划**。

## 3. 端点

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/health` | 公开探针 |
| GET | `/status` | 根目录、计数、Git、任务、审计 |
| GET/PUT | `/config` | 设置读写（PUT 需 `confirm=true`） |
| GET | `/inventory` | Skills 与提示词索引 |
| GET | `/inventory/{id}` | 单个 Skill 详情（含清单片段） |
| GET | `/lint` | 问题清单，可 `?severity=error` |
| GET | `/secrets` | 凭据发现（脱敏） |
| POST | `/preview` | 生成提示词写入计划（缓存 15 分钟） |
| POST | `/apply` | 应用计划（需 `planId` + `confirm`） |
| GET | `/git/status` | 分支/HEAD/改动/领先落后 |
| POST | `/git/pull` | 202 + jobId |
| POST | `/git/commit-push` | 202 + jobId（先扫凭据） |
| POST | `/sync/cloudcli` | 202 + jobId |
| GET | `/agents` | 可用 Agent（PATH 或 CloudCLI 数据卷） |
| GET | `/jobs` `/jobs/{id}` · POST `/jobs/{id}/cancel` | 任务 |
| GET | `/audit` | 审计 |

鉴权：`X-CloudCLI-Bridge-Token`（桥接令牌）或平台 JWT；插件 Ingress 使用 `platform_session`。

## 4. 与 CloudCLI 插件的关系

本插件**不重复实现** Agent 安装。它做两件事：

1. 读取 CloudCLI 插件发布在 PATH 上的 `claude` / `codex`（该插件负责下载、校验、修复被截断的二进制）。
2. 若未发布到 PATH，则从 `cloudcliVolume` 的 `runtime/current/node_modules` 直接探测（同样校验最小体积，跳过截断文件）。

因此推荐顺序：先装 CloudCLI 插件并完成运行时安装 → 再启用本插件。反之本插件仍可独立做 Skills 与提示词治理。

## 5. Git 前提

Git 已内置在镜像（`Dockerfile` / `Dockerfile.dev` 的 `git` 包）。

**`.agents` 必须是真实挂载，不能只靠 `/proc/1/root` 可见**：git 在该路径下无法取得稳定工作目录，会报 `Unable to read current working directory`。部署时把宿主目录挂到容器内，例如：

```bash
-v /root/.agents:/data/lwt/.agents
```

`deploy-remote.ps1` 已把 `/data/lwt` 以 `rshared` 挂载，因此宿主 `/data/lwt/.agents` 与容器 `/data/lwt/.agents` 是同一目录。插件按 `AGENTS_ROOT` → `/data/lwt/.agents` → `/lwt/agents` → `/host-root/...` → `/root/.agents` → `/proc/1/root/...` 顺序探测。

提交身份由插件逐命令注入（`-c user.name=agents-hub -c user.email=agents-hub@localhost`），不改容器或宿主的全局 git 配置。

## 6. 模型 Provider（第三方 API）

每份新档案可绑定一个 Agent，也可以先保存为草稿。各 Agent 独立记录当前使用的档案。旧多目标档案可按目标复制。

Command Code 自定义档案将 Provider 注册到 `~/.commandcode/providers.json`。网关凭据使用环境变量名，模型由 `cmdc` 选择。应用官方 API Key 档案时，AgentHub 备份并原子替换 `~/.commandcode/auth.json`。随后用原生 `cmdc` 或 `cmdc -p` 启动新会话。若终端已设置 `COMMAND_CODE_API_KEY`，CLI 会优先使用该环境变量。其他 Agent 的官方档案暂可保存，等待对应的原生配置适配。

自定义档案写入其目标的配置格式。

| Agent | 文件 | 写入内容 |
| :--- | :--- | :--- |
| claude | `~/.claude/settings.json` | `ANTHROPIC_BASE_URL`（去 `/v1`）、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_MODEL`、tier 变量、`CLAUDE_CODE_CONTEXT_WINDOW` |
| codex | `~/.codex/config.toml` | `[model_providers.<id>]`（其余内容不动） |
| opencode | `~/.config/opencode/opencode.json` | `provider.<id>`（合并，保留其他 provider） |
| cmdc | `~/.commandcode/providers.json` | `provider.<id>`（保留其他 provider，引用网关密钥环境变量） |
| dsh | 插件卷下的 `config.json` 与 `secrets.json` | 协议、模型、端点与网关密钥 |

```bash
# 保存（Key 只进 provider-secrets.json，不回显）
PUT /providers/<id>   { id, baseUrl, model, contextWindow, agents, apiKey, confirm }

# 预览（Key 显示为 ***）
POST /providers/<id>/preview

# 激活（写文件，异步任务）
POST /providers/<id>/activate  { confirm: true }
```

**网关模型三个必填点**（缺任一项 Claude Code 直接失败）：

1. `model` 用端点真实 id，不要带 `[1m]` 这类后缀；插件会写进 `ANTHROPIC_MODEL`。
2. `contextWindow` 必填（如 `1000000`），写入 `CLAUDE_CODE_CONTEXT_WINDOW`。
3. `baseUrl` 填端点根（`https://host/v1` 或 `https://host` 都可）；Claude 会自动追加 `/v1/messages`，插件负责剥离重复段。

## 7. 安全

- 默认只读，写操作需显式开启并逐次 `confirm`。
- 写路径受白名单约束（`.agents` 根、`.claude`、`.codex`、`.config/opencode`、CloudCLI 数据卷）。
- 拒绝清单：`.credentials.json`、`auth.json`、`.netrc`、`id_rsa`、`id_ed25519` 永不写入。
- 应用前备份到 `<volume>/backups/`，原子替换（临时文件 + rename）。
- 计划单次使用，不可重放；超 15 分钟失效。
- 凭据报告只含规则名、路径、行号与掩码片段。

## 8. 排障

| 现象 | 处理 |
| :--- | :--- |
| 所有写接口 403 | 设置里勾选「允许写操作」并保存 |
| `preview` 返回 409 | 主提示词含凭据，或文件不可读；看返回的 `error` |
| `apply` 返回 410 | 计划已用过或过期，重新 `preview` |
| Git 不可用 | 生产镜像无 git；插件会尝试宿主 `/proc/1/root` 下的 git |
| Agent 列表为空 | CloudCLI 未安装或二进制被截断；去 CloudCLI 控制台点「校验并修复 Agent」 |
