# remote-build（远程构建中心）

面向 **AI Agent 优先 + 人类实时可观察** 的单向洁净远程构建 LWT 原生插件（默认端口 `18110`，`CGO_ENABLED=0`）。

## 源码同步模式（Git 为默认推荐，可选 `direct_tar`）

1. **`git_remote`**（默认）：远端直接 `git clone/fetch` `gitRepoUrl`（凭据经临时 `0700 GIT_ASKPASS` 注入，绝不落 `.git/config`），**零字节经过 LWT**。
2. **`git_patch`**（Agent 日常开发推荐）：在基准 `baseCommit` 上应用 `git diff --binary HEAD` 补丁 + 经 `.lwtbuildignore` 与敏感规则过滤后的未跟踪文件归档，**不产生垃圾 WIP commit**。
3. **`git_bundle`**：本地 Git 仓库直接打包 `git bundle` 经 SSH 传至远端解包，无需外部 Git 服务器。
4. **`direct_tar`**（显式可选非 Git 单向模式）：无需 Git 仓库，自动应用 `.gitignore` / `.lwtbuildignore` / `moby/patternmatcher` `.dockerignore` / 默认排除（`.git`、`node_modules`、`bin`、`obj`、`dist`、`target` 等）、硬拦截敏感文件与符号链接越界、限制文件数（`20000`）与体积（解压 `128 MiB` / 压缩 `16 MiB`），远端**原子替换 `src/`**（保留 `cache/` 与 `jobs/`，本地删除文件不残留），并以 `sourceDigest`（`sha256:...`）溯源。

- **默认单向 `remote_only` 产物策略**：产物仅留在远端 `<remoteBaseDir>/<projectId>/jobs/<jobId>/out/`，支持 `pin` 锁定防 GC、`POST /api/builds/{id}/exec` 依赖产物执行部署/冒烟。
- **构建期导出变量**：`LWT_JOB_ID`、`LWT_JOB_DIR`、`LWT_SRC_DIR`、`LWT_CACHE_DIR`、`LWT_OUT_DIR`、`LWT_ARTIFACT_DIR`、`LWT_DOCKER_IMAGE_ID_FILE`、`LWT_DOCKER_LABEL_ARGS`。
- **内层 Docker 容器自动回收**：在 `docker run` 命令中带上 `$LWT_DOCKER_LABEL_ARGS`，取消或超时时自动按 `label=lwt.rb.job=<jobId>` 停止并移除内层容器。

## 随包 CLI：`lwt-rb`（仅配 `LWT_URL` + `LWT_API_KEY`）

推荐为 Agent 单独配置最小权限 env 文件（如 `env/.env.prodfordev.71.agent`，不含 SSH 私钥与管理员密码）：
- `allowWorkers=true`、`allowedPaths=/plugins/remote-build`（必需）
- `allowMcp=true`、`allowedTools=[13 个 remote_build_*]`（如需同时走 `/mcp`）
- `allowApi` / `allowTerminal` / `allowServices` 均保持 `false`

```bash
export LWT_URL="http://192.0.2.10:5272"
export LWT_API_KEY="lwt_xxx"

# Git WIP 补丁构建（推荐）
./lwt-rb build --project my-proj --mode git_patch --dir . --wait 180

# 远端直拉指定分支/提交
./lwt-rb build --project my-proj --mode git_remote --ref main --wait 180

# 非 Git 目录单向过滤打包构建（显式可选）
./lwt-rb build --project my-dt-proj --mode direct_tar --dir . --wait 180

# 精简状态 / 增量错误日志 / 锁定产物 / 依赖产物部署或冒烟 / GC 预览
./lwt-rb status <jobId>
./lwt-rb logs <jobId> --after-seq 0 --errors-only
./lwt-rb pin <jobId> --note "deploying"
./lwt-rb exec <jobId> --cmd 'ls -la "$LWT_OUT_DIR"'
./lwt-rb gc <hostId>
```

## 平台联动

- **MCP 工具（13 个）**：`remote_build_list_projects` / `list_hosts` / `probe_host` / `gc` / `plan` / `start` / `status` / `logs` / `cancel` / `pin` / `exec_artifact` / `debug_start` / `debug_stop`。
- **受控宿主代理**：通过 `security.hostCapabilities` 申请 `remote-hosts:exec`、`managed-nodes:exec`、`high-risk:confirm`（复用 `RemoteFileSystemSessionPool` + 流式下载，零私钥泄露）。
- **告警中枢**：已加入 `plugins/notify-center/plugin.json` 白名单。

## 门禁与验收命令

```bash
# 本地单元/前端/安全门禁（自动包含 plugins/remote-build 与 tools/lwt-launcher）
node scripts/verify-fast.mjs --go-only --strict-embed

# 声明式在线快检（RB-01 ~ RB-04）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly -CaseFilter "RB-*"

# 全链路 E2E 验收（含 API Key 越权负例、direct_tar 原子替换、git_patch、git_remote 失败分类、gc 清洗、Docker 取消回收）
node scripts/accept-remote-build-e2e.mjs --env env/.env.prodfordev.71 --agent-env env/.env.prodfordev.71.agent --dry-run
node scripts/accept-remote-build-e2e.mjs --env env/.env.prodfordev.71 --agent-env env/.env.prodfordev.71.agent
```
