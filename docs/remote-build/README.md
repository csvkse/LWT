# 远程构建使用与接入规范指南

> 本文档汇总了 LinuxWebTool（LWT）`remote-build` 插件的完整使用方式、参数参考、多节点优先级策略、硬阻断门禁与验收流程，**可直接作为其他项目接入远程构建的复用手册与参数模板**。

---

## 1. 核心原则

1. **默认单向传递（`remote_only`）**：源码单向同步到远端 `<remoteBaseDir>/<projectId>/src`，构建产物仅落在远端 `jobs/<jobId>/out/`，**默认不回传任何中间产物到本地源码树**（仅返回日志流、精简摘要与 manifest SHA256）。
2. **Git 优先，按需非 Git**：正式仓库默认使用 Git 模式（`git_remote` / `git_patch` / `git_bundle`），无 Git 的临时目录/脚手架可显式选用 `direct_tar`。
3. **Agent 优先 + 人类可观察**：提供 13 个 MCP 工具、`lwt-rb` CLI 与精简 digest（`errorClass` / `rootCauseLines` / `nextActionHint`），同时保留 Web 控制台实时 SSE 日志与高危操作确认。
4. **REMOTE-BUILD-FIRST 硬阻断**：优先按多节点 `priority` 调度远端构建；全部节点不可用时返回退出码 `3` 并拦截，**严禁静默回退本地构建**，仅在获用户明确许可并携带原因参数后才允许回退本地。
5. **凭据最小权限与隔离**：Agent 仅持有无私钥、无管理员密码的最小权限 API Key 文件，权限统一收敛为 `0600` 并由 `.gitignore` 忽略。

---

## 2. 架构与数据流

```mermaid
flowchart LR
    Agent["AI Agent / 开发者"] --> Guard["check-remote-build-guard.cjs\n(PreToolUse Hook / verify-fast)"]
    Guard -->|"build-remote-first.mjs\n按 priority 选节点"| CLI["lwt-rb CLI / MCP\n(LWT_URL + LWT_API_KEY)"]
    CLI -->|"X-Api-Key 鉴权"| LWT["LWT 宿主网关\n/plugins/remote-build/*"]
    LWT --> RB["remote-build 插件\n(18110)"]
    RB -->|"ssh_native / ssh_cli /\nhost_broker / managed_node"| Host["远端构建机\n<remoteBaseDir>/<projectId>/"]
    Host --> Zones["四区隔离:\nsrc / cache / jobs/id/out / logs"]
```

---

## 3. `env/` 命名规范与最小权限 API Key

### 3.1 统一命名规范：`.env.<env>.<node>[.<role>]`

全部文件置于 `.gitignore` 忽略的 `env/` 目录，权限必须为 `0600`（`chmod 600 env/.env*`）：

| 用途 | 规范命名示例 | 包含内容 |
| :--- | :--- | :--- |
| 部署/运维全权限 | `.env.dev.70`、`.env.prod.60`、`.env.prodfordev.70`、`.env.prodfordev.71` | `DEPLOY_HOST`、`DEPLOY_PORT`、`DEPLOY_SSH_KEY`、`WEB_ADMIN_USER`、`WEB_ADMIN_PASSWORD` |
| **最小权限 Agent** | `.env.prodfordev.71.agent`、`.env.prodfordev.70.agent`、`.env.dev.70.agent` | **仅 `LWT_URL` 与 `LWT_API_KEY`** |

> 解析器（`scripts/hot-update-bundle.mjs`、`scripts/hot-update-plugin.mjs`、`scripts/deploy-remote.ps1`、`scripts/accept-live.ps1`、`scripts/sync-prodfordev-config.ps1`）**仅识别规范命名** `.env.<env>.<node>`（已移除历史旧名兼容），且自动排除 `*.agent`。

### 3.2 Agent env 文件模板

```dotenv
# 最小权限 Agent 配置（permissions: 0600, gitignored）
LWT_URL=http://192.0.2.10:5272
LWT_API_KEY=lwt_xxx
```

### 3.3 创建 API Key 时的最小权限矩阵

| 字段 | 仅用 `lwt-rb` CLI | 同时用 `/mcp` | 说明 |
| :--- | :---: | :---: | :--- |
| `allowWorkers`（插件通道） | `true` | `true` | **必需**，否则 `/plugins/remote-build/*` 返回 `403` |
| `allowedPaths` | `/plugins/remote-build` | `/plugins/remote-build` | 限制仅可访问远程构建插件 |
| `allowMcp` | `false` | `true` | 按需开启 |
| `allowedTools` | `[]` | 13 个 `remote_build_*` | 仅放行远程构建 MCP 工具 |
| `allowApi` / `allowTerminal` / `allowServices` | `false` | `false` | 均无需开启 |

---

## 4. 源码同步模式选型矩阵

| 模式 | 需要 Git | 传输路径 | 适用场景 | 删文件清理与溯源 |
| :--- | :---: | :--- | :--- | :--- |
| **`git_remote`**（默认） | 是 | 远端直拉 `gitRepoUrl`（零 LWT 带宽） | 已提交分支/Tag、正式 CI | `git clean -ffdx`；精确 `gitCommit` |
| **`git_patch`**（Agent 推荐） | 是 | `baseCommit` + `git diff --binary` + 过滤后未跟踪文件 | 日常未提交 WIP 快速构建（不污染 Git 历史） | `git clean -ffdx`；精确 `gitCommit` |
| **`git_bundle`** | 是 | 本地打包 `git bundle` 上传远端解包 | 无外部 Git 服务器但本地有 Git 仓库 | `git clean -ffdx`；精确 `gitCommit` |
| **`direct_tar`**（显式可选） | **否** | 过滤后 `tar.gz` 单向直传 | 临时目录、脚手架实验、解压的第三方源码 | 远端 `src` ↔ `src-old` 原子替换；`sourceDigest`（`sha256:...`） |

`direct_tar` 内置 4 道护栏：自动应用 `.gitignore` / `.lwtbuildignore` / `moby/patternmatcher` `.dockerignore` / 默认排除（`.git`、`node_modules`、`bin`、`obj`、`dist`、`target`、`__pycache__`、`.venv`、`.cache`、`artifacts`、`*.tar.gz`）；硬拦截敏感文件（`*.pem`/`*.key`/`.env*` 等）；跳过符号链接防越界；文件数上限 `20000`、解压上限 `128 MiB`、压缩包上限 `16 MiB`。

---

## 5. 参数参考总表

### 5.1 主机配置（`HostConfig`）

| 参数 | 默认值 / 可选值 | 说明 |
| :--- | :--- | :--- |
| `id` / `name` | 必填 | 主机唯一标识与显示名 |
| `backend` | `ssh_native` / `ssh_cli` / `host_broker` / `managed_node` | 传输后端 |
| `remoteBaseDir` | `/var/lib/lwt-build` | 远端构建根目录；**必须是绝对路径**，禁止 `/`、`/tmp`、`/root`、`/home`、`/var`、`/etc`、`/usr`、`/bin`、`/lib` 等系统目录 |
| `minFreeDiskMB` | 建议 `1024`~`2048` | 预检磁盘最低可用空间（MB） |
| `maxConcurrentBuilds` | `1` | 单机并发构建上限 |
| `keepLastN` / `maxAgeDays` | 如 `5` / `14` | GC 保留策略（`pin` 锁定任务不受清理） |
| `dockerGcEnabled` / `dockerKeepStorageMB` / `dockerPruneDangling` | 可选 | Docker BuildKit 缓存与悬空镜像回收策略 |

### 5.2 项目预设（`ProjectConfig`）

| 参数 | 默认值 / 可选值 | 说明 |
| :--- | :--- | :--- |
| `sourceMode` | `git_remote`（默认）\| `git_patch` \| `git_bundle` \| `direct_tar` | 源码同步模式 |
| `gitRepoUrl` / `gitRef` | Git 模式必填 / `HEAD` | 远端仓库地址与默认分支/Tag/Commit |
| `gitAuthEnvKey` | 可选 | 从宿主共享环境变量读取 Token，经临时 `0700 GIT_ASKPASS` 注入 |
| `workSubdir` | 可选 | Monorepo 构建子目录（自动拦截 `..` 越界） |
| `cachePreset` | `none` \| `dotnet` \| `go` \| `node` \| `python` \| `rust` \| `docker_buildkit` | 持久化缓存布局（落 `<wsDir>/cache/`） |
| `artifactPolicy` | `remote_only`（默认）\| `isolated_dir` \| `verify_only` | 产物策略；默认仅留在远端 |
| `timeoutSec` / `silenceTimeoutSec` | `1800` / `600` | 总超时与无输出静默看门狗（秒） |

### 5.3 构建期与 `exec` 自动导出环境变量

| 变量名 | 值与用途 |
| :--- | :--- |
| `LWT_JOB_ID` | 当前构建任务 ID（如 `rb-...`） |
| `LWT_JOB_DIR` | 远端任务目录（`<wsDir>/jobs/<jobId>`） |
| `LWT_SRC_DIR` | 远端源码目录（`<wsDir>/src`） |
| `LWT_CACHE_DIR` | 远端持久化缓存目录（`<wsDir>/cache`） |
| `LWT_OUT_DIR` / `LWT_ARTIFACT_DIR` | 远端产物目录（`<jobDir>/out`） |
| `LWT_DOCKER_IMAGE_ID_FILE` | Docker 构建推荐 `--iidfile "$LWT_DOCKER_IMAGE_ID_FILE"` |
| `LWT_DOCKER_LABEL_ARGS` | `--label lwt.rb.job=$LWT_JOB_ID`；**`docker run` 必带**，取消/超时时自动停止并移除内层容器 |

> `cachePreset: "dotnet"` 会额外自动导出 `DOTNET_NOLOGO=1`、`DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1`、`DOTNET_CLI_TELEMETRY_OPTOUT=1`、`DOTNET_GENERATE_ASPNET_CERTIFICATE=0`，消除容器每次启动时的首次欢迎页与开发证书开销。

### 5.4 `lwt-rb` CLI 速查

| 命令 | 说明 |
| :--- | :--- |
| `lwt-rb probe <hostId>` | 探测远端连通性、`git`、磁盘余量与 Docker 状态 |
| `lwt-rb build --project <id> [--mode git_patch\|git_remote\|direct_tar] [--dir .] [--ref HEAD] [--wait 180] [--idempotency-key <k>]` | 发起单向远端构建；非法 `--mode` 或非 Git（`git_patch`）返回退出码 `2` |
| `lwt-rb status <jobId> [--full]` | 默认返回 token 精简 digest（`--full` 返回完整记录） |
| `lwt-rb logs <jobId> [--after-seq 0] [--limit 200] [--errors-only]` | 增量拉取日志或仅错误上下文 |
| `lwt-rb exec <jobId> --cmd "<cmd>" [--timeout 180]` | 基于远端构建产物执行部署/冒烟（高危命令需先 prepare 获取 `confirmToken`） |
| `lwt-rb pin <jobId> [--unpin] [--note "..."]` | 锁定/解锁防 GC（返回显式 `pinned: true\|false`） |
| `lwt-rb cancel <jobId>` | 取消任务并按 `lwt.rb.job` 标签自动回收内层 Docker 容器 |
| `lwt-rb gc <hostId> [--apply]` | 预览（默认 dry-run）或执行 GC（输出已清洗 OSC 133 / ANSI） |
| `lwt-rb debug-forward <sessionId> --local 127.0.0.1:2345` | 建立本地 loopback ↔ 远端 loopback 调试隧道 |

### 5.5 MCP 工具清单（共 13 个）

`remote_build_list_projects`、`remote_build_list_hosts`、`remote_build_probe_host`、`remote_build_gc`、`remote_build_plan`、`remote_build_start`、`remote_build_status`、`remote_build_logs`、`remote_build_cancel`、`remote_build_pin`、`remote_build_exec_artifact`、`remote_build_debug_start`、`remote_build_debug_stop`

---

## 6. 给新项目接入的标准模板（可直接复制）

### 6.1 多节点优先级配置：`scripts/remote-build-nodes.json`

`priority` 数值越小越优先（同级按 `id` 排序），**严禁写入真实 API Key 或私钥**：

```json
{
  "schemaVersion": 1,
  "defaultPolicy": "remote_first_ask_local",
  "nodes": [
    {
      "id": "primary",
      "label": "主远端构建节点",
      "priority": 10,
      "enabled": true,
      "agentEnvFile": "env/.env.prodfordev.71.agent",
      "hostId": "my-proj-host",
      "projectId": "my-proj",
      "mode": "git_patch",
      "tags": ["primary", "docker"]
    },
    {
      "id": "secondary",
      "label": "备选远端构建节点",
      "priority": 20,
      "enabled": false,
      "agentEnvFile": "env/.env.prodfordev.70.agent",
      "hostId": "my-proj-host-2",
      "projectId": "my-proj",
      "mode": "git_patch",
      "tags": ["secondary"]
    }
  ]
}
```

### 6.2 远端优先入口、能力标签匹配与 Agent Hook 阻断

> **平台/架构/环境元数据不写入 `env/`**：遵循 K8s Node Labels / GitHub Actions runner labels 惯例，`env/` 只存连接与凭据；`remote-build` 的 `probe` 自动实时探测 `os`、`osId`（`debian`/`ubuntu`/`alpine`）、`arch`、`libc`（`glibc`/`musl`）、`androidSdk` 与 `docker`；`scripts/remote-build-nodes.json` 的 `tags` 声明路由偏好，运行时由 `build-remote-first.mjs --require` 做**标签筛选 + 实测二次校验**（防陈旧标签误派发）。

复用本仓三个零依赖文件即可在其他项目启用相同硬门禁：
1. `scripts/build-remote-first.mjs`：按优先级探测健康节点 → 调 `lwt-rb build`；全不可用返回退出码 **`3`**（即使传 `--allow-local` 但未提供 `--local-reason` 仍拦截）。
   - 探测：`node scripts/build-remote-first.mjs --check-only`
   - 按目标环境筛选：`node scripts/build-remote-first.mjs --check-only --require linux,amd64,glibc,docker`（自动归一化 `x86_64↔amd64`、`aarch64↔arm64`、`macos↔darwin`）
   - 临时调整顺序：`LWT_REMOTE_BUILD_PRIORITY=secondary,primary node scripts/build-remote-first.mjs`
2. `scripts/check-remote-build-guard.cjs`：拦截直接及链式（如 `echo ok && go build`）本地 `dotnet build/publish/pack/msbuild`、`go build/install`、`docker build/buildx build/compose build`（放行 `dotnet test`、`go test`、`go vet`、`ssh`、`lwt-rb`、`CI=true`、`GITHUB_ACTIONS=true`、`LWT_REMOTE_BUILD_WORKER=1`）。
3. `.claude/settings.json`：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node scripts/check-remote-build-guard.cjs --claude-hook"
          }
        ]
      }
    ]
  }
}
```

仅当全部远端节点不可用且获用户明确许可后，才允许放行：

```bash
LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="用户已批准: 原因" <原命令>
```

### 6.3 各技术栈 `buildCommand` 参考

```sh
# Go（纯静态 ELF）
CGO_ENABLED=0 go test ./... && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$LWT_OUT_DIR/app" ./cmd/app

# .NET 10（推荐配合 cachePreset: "dotnet" 与容器镜像）
docker run --rm $LWT_DOCKER_LABEL_ARGS --entrypoint "" \
  -v "$LWT_SRC_DIR":/src -v "$LWT_OUT_DIR":/out -v "$LWT_CACHE_DIR":/cache \
  -e NUGET_PACKAGES=/cache/nuget -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_GENERATE_ASPNET_CERTIFICATE=0 \
  -w /src mcr.microsoft.com/dotnet/sdk:10.0 \
  dotnet publish src/App/App.csproj -c Release -o /out/app --nologo -v minimal

# Docker / BuildKit（记录镜像 ID）
docker buildx build --load --iidfile "$LWT_DOCKER_IMAGE_ID_FILE" -t my-app:build .
```

> 使用 `git_patch` 时，建议把本地编译产物（如 `plugins/*/bin/` 或未跟踪二进制）写入 `.lwtbuildignore`，避免 `lwt-rb` 打包进未跟踪补丁触发 12 MiB 预警 / 16 MiB 上限。

---

## 7. 远端部署透传、高危确认与调试隧道

- **低风险冒烟/部署**：先 `lwt-rb pin <jobId> --note "deploy"`，再执行 `lwt-rb exec <jobId> --cmd 'ls -la "$LWT_OUT_DIR"'`。
- **高危部署**（如 `systemctl restart`、`docker push`、`rm -rf`）：先调 `POST /plugins/remote-build/api/builds/{id}/exec/prepare` 获取 60s 单次 `confirmToken`，确认后携带该令牌调 `POST /api/builds/{id}/exec`。
- **远程调试**：调 `remote_build_debug_start`（仅允许绑定远端 `127.0.0.1`），本地运行 `lwt-rb debug-forward <sessionId> --local 127.0.0.1:<port>`，调试结束立即 `remote_build_debug_stop`。

---

## 8. 固化门禁与验收流程

| 层级 | 命令 | 覆盖内容 |
| :--- | :--- | :--- |
| 策略与阻断单测 | `node --test tests/frontend/remote-build-policy.test.mjs` | `RBF-01`~`RBF-06`（优先级、Fail-Closed 退出码 `3`、故障转移、零秘密、链式绕过拦截、Hook 退出码 `2`） |
| Go 插件与启动器单测 | `node scripts/verify-fast.mjs --go-only --strict-embed` | `plugins/remote-build` 与 `tools/lwt-launcher` 全部单测（CI 自动带 `--go-race`） |
| 声明式在线快检 | `pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly -CaseFilter "RB-*"` | `RB-01`~`RB-04`（健康/能力、UI、预演/负例 `400`/`403`、13 个 MCP 工具） |
| 全链路 E2E 验收 | `node scripts/accept-remote-build-e2e.mjs --env env/.env.prodfordev.71 --agent-env env/.env.prodfordev.71.agent` | 21 项实测（越权 `403`、`probe`、非法 `--mode`、非 Git 拦截、`direct_tar` 两轮原子替换、`pin/unpin` 显式布尔、`git_patch`、`git_remote` 失败分类、`gc` 清洗 OSC 133、Docker 取消回收、根目录洁净） |
| 凭据安全门禁 | `node .githooks/security-gate.cjs --full` | 全仓零敏感信息泄露（占位符统一使用 `lwt_xxx`） |

---

## 9. 实测踩坑速查

1. **Shell 包装脚本未定义变量**：`LaunchScript` 与 `DirectTarExtractScript` 统一开启 `set -eu` 并使用 `$JOB_DIR`（禁止 `$JOBDIR` 拼写错误导致文件写入 `/`）。
2. **远端 Shell 注入 OSC 133 转义符**：`gc` 输出已走 `anomaly.SanitizeANSI`；编写自定义 SSH 检查脚本时也应清洗 `\x1b]...\x07`，避免空结果误判非空。
3. **低核数远端构建机子测试超时**：`frontend-gate.cjs` 已将硬编码 `30s` 提升为 `GATE_SUBTEST_TIMEOUT_MS`（默认 `90000ms`，支持 `LWT_GATE_TIMEOUT_MS` 覆盖）。
4. **取消含 `docker run` 的任务**：外层 `SIGTERM` 不会杀死 Docker daemon 托管的子容器；务必传入 `$LWT_DOCKER_LABEL_ARGS` 由插件按标签自动回收。
5. **JIT 宿主 `lwt-launcher` 热更回滚**：默认超时已改为 `AOT 45s` / `JIT 90s`，单次探针超时 `1s → 5s`，`PluginManager` 改为 `ApplicationStarted` 后非阻塞自启，并在观察期/回滚期保留 `detached-plugins.json` 避免孤儿端口冲突；`hot-update-bundle.mjs` 强制核对 `runningSlotId` 拦截静默回滚假成功。
6. **文档示例防误报**：不要在 Markdown 里写高熵伪 Key（如长占位字符串），统一使用 `lwt_xxx`。

---

## 10. 相关文件索引

- 插件源码与文档：[plugins/remote-build/README.md](../../plugins/remote-build/README.md)、[plugins/remote-build/SKILL.md](../../plugins/remote-build/SKILL.md)
- 架构调研与设计：[docs/remote-build-plugin-feasibility-and-architecture-plan.md](../remote-build-plugin-feasibility-and-architecture-plan.md)
- 多节点配置与入口：[scripts/remote-build-nodes.json](../../scripts/remote-build-nodes.json)、[scripts/build-remote-first.mjs](../../scripts/build-remote-first.mjs)
- 阻断门禁与 Hook：[scripts/check-remote-build-guard.cjs](../../scripts/check-remote-build-guard.cjs)、[.claude/settings.json](../../.claude/settings.json)
- 验收脚本与用例：[scripts/accept-remote-build-e2e.mjs](../../scripts/accept-remote-build-e2e.mjs)、[scripts/acceptance-cases.json](../../scripts/acceptance-cases.json)
- 协作总则：[AGENTS.md](../../AGENTS.md)
