# ProdForDev 多节点接入、远程构建审计与 `container-ssh` 双 Host 指导经验书

> 定位：面向跨会话 Agent 与维护者的**可复用工程手册**（不记录时间流水账，所有示例均为脱敏占位符）。
> 关联设计文档：
> - [remote-build-audit-and-smoke-test-feasibility-and-architecture-plan.md](../remote-build-audit-and-smoke-test-feasibility-and-architecture-plan.md)
> - [remote-build-container-ssh-backend-feasibility-and-architecture-plan.md](../remote-build-container-ssh-backend-feasibility-and-architecture-plan.md)
> - [prodfordev-multi-node-and-config-sync.md](prodfordev-multi-node-and-config-sync.md)

---

## 1. 分析与处理流程

按“先只读诊断、再最小改动、后可观测验收”推进新节点与远程构建能力接入：

1. **节点配置与凭据隔离**
   - 在 `env/` 下按 `.env.<env>.<node>[.<role>]` 创建节点文件，权限收敛为 `0600`（被 `.gitignore` 忽略，严禁提交）。
   - 显式声明所需宿主挂载（未配置/留空即表示不挂载）：
     - `DOCKER_DATA_VOLUME` → `/app/data`
     - `LWT_DATA_HOST_DIR` → `/data/lwt:rshared`
     - `DOCKER_DATA_HOST_DIR` → `/var/docker(:rshared)`
     - `INCUS_DATA_HOST_DIR` → `/var/lib/incus(:rshared)`
   - 认证二选一：有 `DEPLOY_SSH_KEY` 优先密钥；为空且配置 `DEPLOY_SSH_PASSWORD` 时走 OpenSSH 原生 `SSH_ASKPASS`。
2. **只读连通性与权限预检**
   - 先跑 `-CheckOnly` 区分三类问题：网络/端口未监听（`Connection refused`）→ 账号无登录 Shell/无家目录 → 缺少 `docker` 组权限。
   - 非 `root` 部署账号需提前由管理员创建并授权构建目录（如 `/opt/lwt-prodfordev`）与自定义挂载父目录。
3. **首次部署与健康验收**
   - 首次部署走 `-Mode Official -ProdForDev -Node <id> -Source Direct`。
   - 若镜像已构建完成、仅调整挂载或启动参数，改用 `-RecreateOnly` 秒级重拉（不重复编译）。
   - 首次空卷启动会随机生成 `/app/data/admin.json` 中的 `generatedPassword`，需核对并同步到本地 `env/`。
4. **远端插件热更新与最小权限 Agent 接入**
   - 插件更新遵循 REMOTE-BUILD-FIRST：在具备对应工具链的远端容器内静态编译（`CGO_ENABLED=0 GOOS=linux GOARCH=amd64`），再经原子 inode 替换 + `POST /api/Plugins/<id>/Restart` 实现零容器停机热更新。
   - 为每个节点创建**最小权限 API Key**（仅 `scopes: ["plugins:access"]`、`allowedPaths: "/plugins/remote-build"`），写入 `env/.env.prodfordev.<node>.agent`（`0600`）。
5. **双 Host 架构开通（宿主机 Docker + 容器 SDK）**
   - **宿主机 Host**（如 `lwt-pfd77-host`）：`ssh_native` 连宿主机 SSH，专职负责 Docker/BuildKit 构建与宿主级操作。
   - **容器 SDK Host**（如 `lwt-pfd77-sdk`）：启动 `container-ssh` 并锁定 `127.0.0.1:2222`、`autoStartSshd: true`、禁用密码登录、注入完整 SDK `extraPath`、生成专用 `ed25519` 密钥对（`0600`）、钉扎实际协商的主机公钥指纹，使用独立持久目录 `remoteBaseDir: /app/data/plugins_data/volumes/remote-build/workspace`。
   - 在 `scripts/remote-build-nodes.json` 为 `*-sdk` 节点打上 `sdk-dotnet`/`sdk-go`/`sdk-node`/`sdk-gcc` 标签，**严禁打 `docker` 标签**。
6. **端到端验证与门禁回归**
   - 运行 `node scripts/check-remote-build-and-deploy-gates.mjs` 校验共性根因门禁；
   - 运行 `node scripts/run-remote-build-smoke.mjs --nodes <id>` 验收真实构建与清理；
   - 运行 `node scripts/build-remote-first.mjs --priority <id> --require <tags> --check-only` 验收路由与本地审计落盘；
   - 调用 `GET /plugins/remote-build/api/builds/{jobId}/audit` 验收插件侧作业审计记录。

---

## 2. 经验技巧

- **跨平台 `pwsh` 流式传输**：Linux 下 `pwsh` 的 `Start-Process -RedirectStandardInput` 在传输大文件流时易触发 `Broken pipe`；非 Windows 分支应改为原生 `sh -c 'stdin="$1"; stdout="$2"; stderr="$3"; shift 3; exec ssh "$@" < "$stdin" > "$stdout" 2> "$stderr"' _ ...`，由内核直接重定向文件描述符。
- **免 `sshpass` 密码认证**：依赖 OpenSSH 8.4+ 的 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`（临时 `0700` `.sh` / Windows `.cmd` 脚本读取环境变量 `LWT_SSH_PASSWORD`），配合 `-o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1`，密码绝不出现在命令行或日志中，并在 `finally` 中恢复环境变量、删除临时脚本。
- **非 `root` 用户主组与路径**：NAS/飞牛系统常见用户主组名与用户名不同（如 `Users`），统一用 `chown <user>:"$(id -gn <user>)"`；普通用户 `PATH` 默认不含 `/usr/sbin`，管理员命令显式写 `sudo /usr/sbin/usermod`。
- **主机目录与登录家目录解耦**：`/home/<user>` 仅承载 SSH 登录环境；业务持久化完全由 `DOCKER_DATA_VOLUME`、`LWT_DATA_HOST_DIR`、`DOCKER_DATA_HOST_DIR`、`INCUS_DATA_HOST_DIR` 决定。
- **`container-ssh` 安全最小化配置**：
  - 默认 `listenAddress` 为 `0.0.0.0`、`autoStartSshd` 为 `false`；接入 `remote-build` 时必须显式改为 `127.0.0.1` 和 `true`。
  - 必须显式检查容器内真实 `PATH`，将 `/usr/local/go/bin:/usr/share/dotnet` 等 SDK 目录写入 `extraPath`，否则非交互 SSH 会漏掉 Go/.NET。
- **SSH 主机指纹钉扎**：`container-ssh` 同时生成 `ed25519` 与 `rsa` Host Key，而 `golang.org/x/crypto/ssh` 默认可能协商 `rsa`；钉扎前以 `ssh_native` 实际握手协商算法对应的指纹为准（或从 `status.hostKeys` 按实际协商算法读取）。
- **审计脱敏与失败降级**：CLI 参数脱敏不能只做逐项正则匹配，必须同时处理 `--flag=secret` 与空格分隔的 `--flag secret`（屏蔽下一项）；审计写入必须采用 `tmp + rename`（`0600`）且所有错误仅记告警、**绝不改变构建退出码**。

---

## 3. 通用脚本清单

| 脚本 | 用途 | 常用命令示例（脱敏） |
| :--- | :--- | :--- |
| [`scripts/deploy-remote.ps1`](../../scripts/deploy-remote.ps1) | 节点连通性检查、首部部署、镜像重建、容器重拉（支持密钥与 `DEPLOY_SSH_PASSWORD`、动态可选挂载） | `pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 77 -CheckOnly`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 77 -Source Direct`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 77 -RecreateOnly` |
| [`scripts/sync-prodfordev-config.ps1`](../../scripts/sync-prodfordev-config.ps1) | ProdForDev 节点间轻量/全量配置同步（支持源/目标混用密钥与密码认证） | `pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 77 -DryRun` |
| [`scripts/hot-update-plugin.mjs`](../../scripts/hot-update-plugin.mjs) | 跨平台插件零停机热更新（原子 inode 替换 + API 重启 + PID/SHA256 校验） | `node scripts/hot-update-plugin.mjs --plugin remote-build --target pfd71` |
| [`scripts/build-remote-first.mjs`](../../scripts/build-remote-first.mjs) | 多节点远端优先构建门禁（含 `sdk-*` 标签强校验与本地审计落盘） | `node scripts/build-remote-first.mjs --check-only`<br>`node scripts/build-remote-first.mjs --priority pfd77-sdk --require sdk-dotnet,sdk-go,sdk-node,sdk-gcc --check-only` |
| [`scripts/run-remote-build-smoke.mjs`](../../scripts/run-remote-build-smoke.mjs) | 固化快速编译测试（独立临时 `qa-smoke-*` 项目，`direct_tar` + `cachePreset: none` + 自动清理） | `node scripts/run-remote-build-smoke.mjs --dry-run`<br>`node scripts/run-remote-build-smoke.mjs --nodes pfd71,pfd77 --probe-only`<br>`node scripts/run-remote-build-smoke.mjs --nodes pfd77-sdk --require go,dotnet,node,gcc` |
| [`scripts/check-remote-build-and-deploy-gates.mjs`](../../scripts/check-remote-build-and-deploy-gates.mjs) | 共性根因静态与契约门禁（`G1`~`G5`，支持 `--json`） | `node scripts/check-remote-build-and-deploy-gates.mjs`<br>`node scripts/check-remote-build-and-deploy-gates.mjs --json` |

---

## 4. 典型问题与共性根因解法表

| 根因类别 | 典型现象 | 通用解法 | 对应门禁 |
| :--- | :--- | :--- | :--- |
| **1. 跨平台脚本假设** | Linux `pwsh` 下报 `No usable tar.exe found`；流式上传报 `Start-Process: Broken pipe` | `Resolve-TarExe` 在非 Windows 回退 `Get-Command tar`；`Invoke-SshStream` / `Invoke-RemoteScriptText` 在非 Windows 使用 `sh -c` 原生文件描述符重定向 | `G1-CROSS-PLATFORM-PWSH` |
| **2. 硬编码宿主路径与隐式默认挂载** | 自定义挂载目录触发 `Unexpected shared mount source`；NAS 无 `/var/docker`、`/var/lib/incus` 导致容器启动失败 | `LWT_DATA_HOST_DIR` / `DOCKER_DATA_HOST_DIR` / `INCUS_DATA_HOST_DIR` 未配置即不映射；`start-existing-containers.sh` 改用绝对路径 + 拒绝 `/`、`..`、空白 + `readlink -f` 防逃逸校验 | `G2-DYNAMIC-MOUNT-CONFIG` |
| **3. 宿主/容器环境与 PATH 错位 + 不安全默认值** | 宿主机 `ssh_native` 报 `go/gcc/dotnet` `tool_missing`；`container-ssh` 默认 `0.0.0.0` 且 `autoStartSshd: false`；`extraPath` 漏掉 `/usr/local/go/bin`、`/usr/share/dotnet` | 采用**双 Host 分流**（宿主机 Host 跑 Docker，容器 SDK Host 走 `container-ssh` `127.0.0.1:2222` + `autoStartSshd: true` + 完整 `extraPath`）；`*-sdk` 节点禁打 `docker` 标签 | `G3-DUAL-HOST-HYGIENE` |
| **4. 标签声明与运行时探测脱节** | `remote-build-nodes.json` 声明 `sdk-*` 标签但探测层未校验对应 `tools` 字段，导致误路由 | `verifyProbeMatchesTags` 显式映射 `sdk-dotnet`/`sdk-go`/`sdk-node`/`sdk-gcc` 到 `probeJson.tools`，缺失即 fail-closed 跳过 | `G4-SDK-TAG-CONTRACT` |
| **5. 审计/CLI 脱敏遗漏** | 空格分隔的 `--api-key <secret>` 绕过单参数正则检查写入审计日志 | 封装 `redactArgs` 处理 `--flag=secret` 与 `--flag secret` 两种形态，叠加嵌套对象键脱敏与多行私钥掩码，并强制写入失败降级不抛错 | `G5-AUDIT-REDACTION-CONTRACT` |
| **6. SSH 认证与主机密钥算法协商错位** | 新节点仅支持密码登录；钉扎 `ed25519` 指纹后 `ssh_native` 握手报指纹不匹配（实际协商 `rsa`） | 部署/同步脚本统一支持 `DEPLOY_SSH_PASSWORD`（via `SSH_ASKPASS`）；钉扎 `hostKeyFingerprint` 时以实际协商算法（`rsa`）对应的指纹为准 | 验收步骤实测校验 |
| **7. 契约/单测漂移** | `TestCleanupBuildAuditsRetention` 断言天数与样本日期不符；`BuildLogAuditMeta` 字段名误写 `Bytes`；未使用 import 导致包编译失败 | 每次改完 Go/Node 契约后必须跑全量包单测（`go test ./internal/... -count=1` 与 `node --test`），提交前跑门禁脚本 | 自动化单测 + `G1`~`G5` |

---

## 5. 复用评估与业界对比

| 能力域 | 本项目选择（复用优先） | 业界主流方案对比与取舍 |
| :--- | :--- | :--- |
| **SSH 密码认证** | OpenSSH 原生 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force` | 优于安装 `sshpass` 或把密码放进命令行参数（防 `ps` 泄露），跨平台零额外包依赖 |
| **容器内执行后端** | 零改代码复用 `golang.org/x/crypto/ssh`（`ssh_native`）+ `container-ssh` 回环 `sshd` | 对比 GitLab Runner Docker Executor / GitHub Actions `container:` jobs / microVM：在已有单容器多工具链的 ProdForDev 节点上，双 Host 分流复杂度最低、无需额外编排器或把 `docker.sock` 暴露进编译环境 |
| **资源采样与审计存储** | 单作业独立 JSON/NDJSON（`tmp + rename`、`0600`）+ POSIX `/proc`、`/sys/fs/cgroup`、`df` | 对比 SQLite WAL、`gopsutil`、Prometheus/OpenTelemetry：单写者 per-job 文件天然无锁冲突；仅在跨节点长期聚合查询成为瓶颈时（P2）再评估 SQLite 读模型或 OTel 导出 |
| **配置与多节点编排** | 仓库自带 PowerShell/Node ESM 轻量脚本 + `env/` 隔离 + `G1`~`G5` 门禁 | 对比 Ansible/Terraform：当前仅少数受控节点且需深度集成 LWT 插件 API 与 REMOTE-BUILD-FIRST 门禁，轻量自包含脚本维护成本更低、零外部控制面 |
