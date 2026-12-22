# remote-build 复用 container-ssh 插件执行编译的可行性与架构方案

> 文档类型：可行性调研与架构方案（仅新增本文件，未修改任何代码、脚本或配置）
> 调研对象：`plugins/remote-build` 执行后端、`plugins/container-ssh` 插件、节点路由与 smoke 验收链路
> 凭据红线：本文所有主机、密钥、密码、节点地址均为脱敏占位符，未读取或输出 `env/` 下任何真实凭据

---

## 0. 结论摘要

| 结论项 | 判断 | 依据 |
| :--- | :--- | :--- |
| 是否可在**零改代码**前提下让编译任务落到 `container-ssh` 容器内 | **可以** | `remote-build` 的 `ssh_native` 后端只依赖标准 SSH 端点，`HostConfig` 已支持 `host/port/user/authType/keyPath/credentialEnvKey/hostKeyFingerprint/remoteBaseDir/tags`（`plugins/remote-build/internal/model/types.go:96-124`），可直接指向容器内 `127.0.0.1:2222` |
| 推荐路径 | **方案 A：双 Host 分流** | 保留宿主机 `ssh_native`（Docker/BuildKit、宿主机级能力），新增 `container-ssh` 容器 Host 负责 `dotnet/go/node/gcc` 编译；改动最小、可灰度、可回滚 |
| 是否应完全替换宿主机后端（方案 B） | **不建议** | 容器重建/热更新会中断构建与 `sshd`，且宿主机 Docker/系统级能力与容器语义不同；生产 `--net=host` 下默认 `0.0.0.0:2222` 还会引入监听暴露与端口冲突 |
| `managed_node` / `host_broker`（方案 C） | **不作为首选** | 前者经宿主 broker 调 `/_agent/invoke` 到兄弟 LWT 节点（`managed_node.go:37-113`、`PluginHostBrokerEndpoints.cs:232-338`），后者代理 RemoteHosts SSH（`host_broker.go:37-113`）；均不是“本容器本地执行”，且依赖内部互调配置，未比 `ssh_native` 更简单 |
| 宿主机 `ssh_native` + `docker exec` 封装（方案 D） | **需改代码，不满足零改** | `ssh_native` 的 `Exec/UploadTarGzip/DownloadFile` 固定执行 `sh -s` 与 `tar -xzf -`/`cat`（`ssh_native.go:228-300`），要改造成 `docker exec -i <container>` 并处理路径映射、流式上传、Docker 权限与容器名/自容器风险 |
| 总体建议 | **P0 方案 A 零改动落地；P1 补路由/预检与隔离门禁；P2 视需求评估专用后端或独立构建容器** | 见第 4、5 节 |

---

## 1. 调研基线与实测事实（来自任务输入）

以下为任务给定的实测基线，**本次只读调研未重新执行远程探测**：

- `lwt-pfd77-host`、`lwt-pfd71-host` 当前均使用 `backend: "ssh_native"` 连接宿主机 SSH。
- `run-remote-build-smoke.mjs` 实测：`pfd77` 宿主机仅有 `git/docker/python3/tar/gzip/zstd/rsync`；`pfd71` 额外有 `node 22/npm 10`；两者的 `go-build / gcc-build / dotnet-build` 均返回 `tool_missing`。
- `linuxwebtool-prodfordev` 容器内已预装 `dotnet 10.0.405`、`go 1.24.2`、`node v22.24.0`、`gcc 13.3.0`。
- 仓库已有 `plugins/container-ssh` 常驻插件与 `plugins/remote-build/internal/transport/` 四后端实现。

对应证据链：`PreflightScript` 会探测 `go/dotnet/node/npm/python3/cargo/gcc/cmake/docker` 等并输出 `TOOL_<name>=<version>`（`plugins/remote-build/internal/wrapper/script.go:86-156`），`ProbeHost` 解析写入 `HostProbeResult.Tools`（`plugins/remote-build/internal/runner/runner.go:189-273`），smoke 再按工具名判定 `tool_missing`（`scripts/run-remote-build-smoke.mjs:234-241, 339-367, 369-399`）。因此宿主机缺工具时，只要把 Host 指向已装工具链的容器 SSH，即可被同一探测/构建链路识别。

---

## 2. 现有基础设施盘点与复用评估

### 2.1 `remote-build` 传输层与 Host 模型

- 支持四后端：`ssh_cli`（默认）、`ssh_native`、`host_broker`、`managed_node`（`plugins/remote-build/internal/model/types.go:5-11`；`transport.go:31-54`）。
- `ssh_native`：
  - 使用纯 Go `golang.org/x/crypto/ssh`，支持密码、私钥、私钥口令、SHA256 主机指纹钉扎（`ssh_native.go:72-144`）；
  - 连接池 + `keepalive@openssh.com`（`ssh_native.go:146-198`），适合 2 秒轮询日志；
  - `Exec` 以 `sh -s` 喂入脚本，`UploadTarGzip` 执行 `mkdir -p && tar -xzf - -C`，`DownloadFile` 执行 `cat`（`ssh_native.go:228-300`）；
  - 实现 `DialTCP` 供调试隧道（`ssh_native.go:302-314`；`runner/debug.go:348-375` 要求 `Dialer`，目前仅 `ssh_native` 支持调试直通）。
- `ssh_cli`：调用系统 `ssh`，`StrictHostKeyChecking=accept-new`（弱于 `ssh_native` 指纹钉扎），使用 ControlMaster 复用（`ssh_cli.go:30-66`）。**若走容器 SSH，优先 `ssh_native`**。
- `HostConfig` 字段已足够描述容器 SSH：`Backend/Host/Port/User/AuthType/KeyPath/CredentialEnvKey/HostKeyFingerprint/RemoteBaseDir/MinFreeDiskMB/MaxConcurrentBuilds/KeepLastN/MaxAgeDays/DockerGc*/SshOptions/Tags`（`types.go:96-124`）。
- 凭据存储：`Store` 使用 `.master.key`（0600）做 AES-256 加密，Host 写入时可经 `secret` 字段加密保存并在日志中注册脱敏（`plugins/remote-build/internal/store/store.go:34-49, 309-329`；`server.go:203-210`）。
- 预检/构建目录：`remoteBaseDir` 必须绝对路径，禁止 `/`、`/var`、`/tmp` 等系统目录本身（`wrapper/script.go:16-31`）；目录布局为 `<remoteBaseDir>/<projectId>/{src,cache,jobs/<jobId>}`，缓存预设隔离在 `cache/<toolchain>`（`wrapper/script.go:33-73`；`runner.go:382-398`）。
- 后台构建使用 `setsid` 分离（`wrapper/script.go:184, 592-596`），设计上可容忍网络抖动或插件热更新。

### 2.2 `container-ssh` 插件能力与边界

- 常驻 Go 原生插件，控制面仅回环监听 `127.0.0.1:{port}`（默认 `18103`，`plugins/container-ssh/plugin.json:13-24`），入口 `serve --listen ... --state-dir {stateDir}`（同文件 `:13-20`），`portConflictPolicy: "strict"`，`supervision.autoStart: false`。
- 隔离 `sshd`：
  - 状态目录包含 `host_keys/`、`sshd_config`、`authorized_keys`、`sshd.pid`（`internal/sshd/manager.go:172-181`）；
  - `authorized_keys` 原子写 0600；`sshd_config` 不触碰 `/etc/ssh/sshd_config`，显式设置 `Port/ListenAddress/PidFile/HostKey/AuthorizedKeysFile/AllowUsers/PermitRootLogin/PubkeyAuthentication/PermitRootLogin` 等（`manager.go:188-247`）；
  - Host Key 为持久化的 ed25519/rsa，生成于 `stateDir/host_keys`（`manager.go:376-437`）；
  - `Start` 会 `sshd -t` 校验后启动；`Stop` 仅对主 PID 发 SIGTERM/SIGKILL；`Reload` 发 SIGHUP 或回退 Start（`manager.go:439-571`）。
- 默认配置（`internal/model/types.go:24-42`）：`ListenAddress=0.0.0.0`、`Port=2222`、`LoginUser=root`、`AllowRootLogin=prohibit-password`、`AllowPasswordAuth=false`、`AllowTcpForwarding=true`、`EnableSftp=true`、`AutoStartSshd=false`、`ExtraPath` 仅含常规目录与 mise shims、`DefaultRemoteCwd=/data/lwt/works`。
- 控制面安全：当环境存在 `LWT_INTERNAL_SECRET` 时，`/api/v1/*` 需要 `X-LWT-Internal-Secret`（`internal/server/server.go:62-81, 83-105`）；Web Ingress 使用 `auth: platform_session`（`plugin.json:31-66`）。验收用例 `CSSH-01/02` 已验证 18103 回环监听、无密钥 401、导出端点等（`scripts/acceptance-cases.json:1250-1320`）。
- 生命周期关键点：`main.go` 收到 SIGINT/SIGTERM 会调用 `srv.Stop()`，进而 `mgr.Stop()` 停止 `sshd`（`cmd/container-ssh/main.go:48-63`；`server.go:54-56`）；同时 `Start()` 仅当 `AutoStartSshd=true` 才自动拉起 sshd（`server.go:43-52`）。**因此要让容器 Host 长期可用，必须显式开启 `autoStartSshd`，并确保容器启动/插件重启后会被拉起。**

### 2.3 节点清单与 smoke 路由

- `scripts/remote-build-nodes.json` 当前节点字段为 `id/priority/enabled/agentEnvFile/hostId/projectId/mode/tags/notes`，`pfd71`、`pfd77` 的 `tags` 仅含平台/架构/libc/docker/node22 等。
- `build-remote-first.mjs`：
  - `filterNodesByRequiredTags` 按 JSON 中 `tags` 精确匹配（`:47-54`）；
  - `verifyProbeMatchesTags` 只对 `linux/windows/darwin/amd64/arm64/glibc/musl/alpine/debian/ubuntu/docker/android` 做 probe 强校验（`:56-71`），**不校验 `sdk-*` 标签**；
  - `probeNode` 调 `/plugins/remote-build/api/hosts/{hostId}/probe`，并校验实时标签匹配（`:396-463`）。
- `run-remote-build-smoke.mjs` 支持 `--require go,dotnet,node,gcc`，先读 probe 工具（`:553-575`），缺工具直接判 `tool_missing` 失败（`:390-399`），否则创建临时 `qa-smoke-*` 项目执行 `direct_tar` 构建（`:410-519`）。

### 2.4 四方案对比

| 方案 | 改动量 | 能力覆盖 | 主要风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 双 Host 分流**（宿主机 `ssh_native` + 新增容器 `ssh_native` 指向 `127.0.0.1:2222`） | **零代码**；仅新增 Host 配置、公钥、启动 container-ssh、更新节点清单/项目绑定 | 宿主机保留 Docker/BuildKit；容器补齐 dotnet/go/node/gcc；可共用同一 remote-build 插件与 smoke | 需治理容器 sshd 监听/自启动/公钥/目录隔离与资源竞争 | **P0 推荐** |
| **B. 完全替换** 宿主机后端为 container-ssh | 中高：需迁移全部 Host、路径、Docker 能力、运行时依赖与回滚方案 | 容器内工具链满足，但丧失宿主机 Docker/系统能力，容器重建即中断构建 | 容器重启/热更新/镜像重建打断 `sshd` 与编译；`--net=host` 暴露风险；自容器 OOM/自杀；`remoteBaseDir` 语义变化；调试隧道与 Docker GC 受影响 | **不推荐作为默认** |
| **C. 复用/增强 `managed_node` 或 `host_broker`** | 中：需宿主互调环境、节点/RemoteHost 注册，或新增本地 exec 端点 | 可隐藏私钥（broker），但当前语义不是容器本地执行 | `managed_node` 走 `/_agent/invoke` 到额外 LWT 节点（`managed_node.go:37-113`、`PluginHostBrokerEndpoints.cs:232-338`）；`host_broker` 仍代理 SSH（`host_broker.go:37-113`）；增加 HTTP 跳数与内部密钥依赖 | **非首选，P2 可评估隐藏凭据模式** |
| **D. 宿主机 `ssh_native` + `docker exec` 封装** | 高：需新增/修改 transport，包装 `Exec/UploadTarGzip/DownloadFile` | 不依赖容器 sshd，直接复用宿主 Docker | 上传 tar 需 `docker exec -i`、路径需容器/宿主双向映射、容器名动态解析；仍依赖 Host root/Docker socket；安全边界更粗 | **不满足零改，暂不采用** |

---

## 3. 并发、安全与交叉影响（核心红线）

### 3.1 监听地址、端口与多实例隔离

- `container-ssh` 默认 `ListenAddress=0.0.0.0`、`Port=2222`（`internal/model/types.go:24-28`）。对于 `--net=host` 部署（`scripts/deploy-remote.ps1:739`），`0.0.0.0:2222` 会直接占用宿主网络命名空间端口，可能暴露到外部网络或与宿主已有服务冲突。**上线前必须将 `listenAddress` 改为 `127.0.0.1`**（`ValidateConfig` 支持 IP 校验，`manager.go:45-55`；`RenderConfig` 写入 `ListenAddress`，`:209-210`），并确保 remote-build 与 container-ssh 在同一容器/网络命名空间内（走容器回环）。
- 多实例（Dev / ProdForDev / Prod）天然以容器为边界隔离；每个实例拥有独立 `stateDir` 与独立 2222 端口（不同容器命名空间）。若未来同容器多 sshd 实例，需独立 `Port` 与独立 `stateDir`，避免 `sshd.pid`、`host_keys`、`authorized_keys` 冲突（`manager.go:172-181`）。
- `container-ssh` 控制面端口 18103 仅回环且端口冲突策略 strict（`plugin.json:22-24`）；与 remote-build 控制面 18110 不冲突（`plugins/remote-build/plugin.json:22-24`）。

### 3.2 生命周期、Host Key 持久化与构建中断

- Host Key 持久化在 `{stateDir}/host_keys`（`manager.go:376-437`），容器重启后指纹保持不变；`ssh_native` 支持 `hostKeyFingerprint` 钉扎并在不匹配时拒绝连接（`ssh_native.go:126-136`）。首次上线应从 container-ssh `GET /api/v1/status` 或 `export/ssh-cli` 获取指纹并写入 Host 配置，之后不要重置 `stateDir`。
- **构建中断风险**：容器重建、镜像升级、`container-ssh` 插件进程重启都会触发 `srv.Stop() -> mgr.Stop()`（`main.go:48-63`、`server.go:54-56`），正在通过该 sshd 启动/轮询的构建会受影响；虽然 `LaunchScript` 使用 `setsid` 脱离会话（`wrapper/script.go:184, 592-596`），但容器整体重启会杀死容器内全部进程与构建产物，且 `remoteBaseDir` 在容器持久卷时虽可保留，作业状态/进程组仍会丢失。**约定：容器内编译 Host 只承担短时 SDK 编译/测试，不承担 Docker 构建与长时间不可中断任务；发布窗口与升级窗口需避开正在进行的构建。**
- `AutoStartSshd` 默认 false（`internal/model/types.go:36`），且 `server.Start()` 只在其为 true 时启动（`server.go:43-52`）。必须显式设为 true，并在容器重启后验证 `sshd` 运行态；否则插件虽存活但 2222 未监听。
- 公钥/known_hosts 漂移：`authorized_keys` 位于持久 `stateDir`（`manager.go:175-181, 188-203`），插件升级不会擦除（插件持久卷约定见 `docs/plugin-development-guide/08-control-plane-ports-metadata-projection-and-sub-1ms-routing.md:143-147`）；但若重装插件或误删卷，Host Key 会重新生成，导致 `hostKeyFingerprint` 失配。回滚方案：备份 `stateDir/host_keys` 与 Host 指纹，失配时使用 `POST /api/hosts/{id}/reset-fingerprint`（`plugins/remote-build/internal/server/server.go:67`）并重新核验。

### 3.3 同容器自举、自杀与资源竞争

- `remote-build` 插件与 `container-ssh` 位于同一 LWT 容器时，构建命令在容器内执行，具有与 WebHost/插件相同的容器资源与挂载视图：
  1. **自杀风险**：若构建命令执行 `docker restart/rm <自身容器>`、重启插件进程、写入 `/app/data` 关键状态或修改 `/app/wwwroot`，会直接中断发起端 WebHost/插件与当前构建；必须沿用 `check-self-container-guard.cjs` 红线并在构建规范中禁止容器级操作。
  2. **OOM/CPU 竞争**：`dotnet build/go build/node` 编译可能占满内存或 CPU，触发容器 cgroup OOM，可能杀死 WebHost、sshd 或其他常驻插件（如 Paseo）。需为容器 Host 设置 `maxConcurrentBuilds`（建议 1~2）、项目串行锁与资源阈值；smoke 场景独占检查（现有 `hasRunningJob` 仅检查 build 作业，见 `run-remote-build-smoke.mjs:322-337`）。
  3. **磁盘/可写层**：`remoteBaseDir` 不可落在容器 overlay 可写层或共享宿主机 `/data/lwt`（ProdForDev 挂载 `/data/lwt:rshared`，见 `scripts/deploy-remote.ps1:674-675, 723`），否则可能填满容器层或污染跨节点共享目录。建议使用 remote-build 自身持久卷下的独立子目录（见 4.2）。
  4. **Docker socket 逃逸**：若容器内存在 `/var/run/docker.sock` 或等价挂载，容器内 root 构建用户可借 Docker 逃逸到宿主机。**容器 SDK Host 不应授予 Docker 能力**；Docker/BuildKit 任务固定路由到宿主机 Host，遵循最小权限。

### 3.4 权限、凭据与审计隔离

- 默认 `LoginUser=root`、`PermitRootLogin=prohibit-password`（`internal/model/types.go:28-30`；`manager.go:212-216`），仅公钥认证、默认禁密码（`AllowPasswordAuth=false`，`manager.go:218-224`）。建议保留默认公钥模式，不要开启密码认证。
- 公钥由容器侧 `container-ssh` 管理（API `POST /api/v1/keys`，`server.go:93, 196-221`），私钥仅在 `remote-build` 侧通过 `keyPath` 或 `credentialEnvKey`/加密 `secret` 提供（`ssh_native.go:60-120`；`server.go:203-210`），**不要将私钥写入仓库或节点 JSON**。建议为每个构建目标使用独立密钥对并支持轮换：新增公钥 -> 灰度验证 -> 删除旧公钥（`DELETE /api/v1/keys/{id}`，`server.go:94, 223-237`）。
- 审计隔离：`container-ssh` 仅记录 sshd 配置/密钥/启停审计事件（`server.go:144, 158, 164-189`，`store.go:153-174`），不含构建内容；`remote-build` 的作业审计与日志脱敏独立在其插件状态目录。两者共享容器时仍需注意构建日志可能包含环境变量，继续依赖既有 `Scrubber` 脱敏链路（`runner.go:58-60, 124-134`）。
- 宿主机 Host 与容器 Host 使用不同 Host ID、不同凭据与不同 `remoteBaseDir`，确保权限边界与 GC 清理互不越界（`RunGC` 仅针对指定 Host 的 `remoteBaseDir`，`runner.go:276-334`）。

### 3.5 标签路由与脚本兼容性

- 现有 `verifyProbeMatchesTags` 不识别 `sdk-dotnet/sdk-go/sdk-node/sdk-gcc`（`build-remote-first.mjs:68`），因此仅靠节点 JSON 标签可完成筛选，但**不会在 probe 阶段阻断陈旧/错误标签**。P0 依赖人工配置与 smoke `--require` 验证；P1 建议扩展可强制校验标签集合，从 `probeJson.tools`（`HostProbeResult.Tools`，`runner.go:267-269`）派生 `sdk-*` 能力。
- `run-remote-build-smoke.mjs` 的 `--require go,dotnet,node,gcc` 已能直接校验容器 Host 工具链（`:377-399`）；`docker` 工具在容器 Host 应缺失/不可用，因此节点标签不要标 `docker`，避免被调度到容器做 Docker 构建。
- `remote-build-nodes.json` 中每个 node 只有单一 `hostId`；双 Host 分流即为同一物理容器新增独立节点条目/独立 Host 配置，无需改脚本结构（`scripts/remote-build-nodes.json:6-53`）。

---

## 4. 推荐方案与分阶段落地计划

### 4.1 推荐总体架构：方案 A 双 Host 分流

```text
remote-build 插件（LWT 容器内）
 ├─ Host: lwt-pfd77-host      backend=ssh_native  -> 宿主机 SSH:22
 │    能力：docker/BuildKit、宿主机工具、GC、调试隧道
 └─ Host: lwt-pfd77-sdk       backend=ssh_native  -> 127.0.0.1:2222 (container-ssh sshd)
      能力：dotnet 10 / go 1.24 / node 22 / gcc 13（容器内 SDK 编译）
        └─ remoteBaseDir 落在 remote-build 持久卷独立子目录
```

- 项目按 `hostId` 绑定：需要 Docker 镜像构建/宿主机能力的项目继续用 `lwt-pfd77-host`；纯 dotnet/go/node/gcc 编译与测试项目绑定 `lwt-pfd77-sdk`。
- 自动门禁脚本可按标签选择节点：节点 JSON 中为容器 SDK 节点增加 `sdk-dotnet/sdk-go/sdk-node/sdk-gcc`，Docker 节点保留 `docker`；`--require-tags` 或 `--require go,dotnet,node,gcc` 显式约束。
- 保留 `lwt-pfd71-host` 作为备选；如需 `pfd71` 容器 SDK，新增 `lwt-pfd71-sdk` 同理。

### 4.2 Host 配置 Schema 与脱敏示例

`container-ssh` 侧准备（经插件 UI 或平台会话 API）：

1. 配置 `listenAddress: "127.0.0.1"`、`port: 2222`、`loginUser: "root"`、`allowRootLogin: "prohibit-password"`、`allowPasswordAuth: false`、`autoStartSshd: true`、`publicHost: "127.0.0.1"`（对应 `internal/model/types.go:24-42`）。
2. 安装/确认 `openssh-server` 并启动 `sshd`（`sshd -t` 校验，`manager.go:439-511`）。
3. 添加 remote-build 专用公钥（脱敏占位 `ssh-ed25519 AAAA... lwt-remote-build@example`），记录 `status` 返回的 Host Key SHA256 指纹。

`remote-build` 新增 Host 示例（仅示例占位符）：

```json
{
  "id": "lwt-pfd77-sdk",
  "name": "ProdForDev77 Container SDK",
  "backend": "ssh_native",
  "host": "127.0.0.1",
  "port": 2222,
  "user": "root",
  "authType": "key",
  "keyPath": "/app/data/plugins_data/volumes/remote-build/secrets/container_sdk_ed25519",
  "credentialEnvKey": "LWT_RB_PFD77_SDK_SSH_KEY",
  "hostKeyFingerprint": "SHA256:<container-ssh-host-key-fingerprint>",
  "remoteBaseDir": "/app/data/plugins_data/volumes/remote-build/workspace",
  "minFreeDiskMB": 1024,
  "maxConcurrentBuilds": 1,
  "keepLastN": 5,
  "maxAgeDays": 7,
  "dockerGcEnabled": false,
  "tags": ["prodfordev", "linux", "amd64", "glibc", "sdk-dotnet", "sdk-go", "sdk-node", "sdk-gcc"]
}
```

- `credentialEnvKey` 与 `keyPath` 二选一或配合使用；生产建议仅用环境变量/加密 secret（`ssh_native.go:60-120`、`store.go:309-329`），示例中路径仅为占位示意，实际应放在持久卷并 0600。
- `remoteBaseDir` 必须是绝对路径且不能是系统关键目录（`wrapper/script.go:16-31`）。**不要使用 `/var/lib/lwt-build` 默认值直接绑定容器层**；应指向 remote-build 持久卷下专属子目录（如 `/app/data/plugins_data/volumes/remote-build/workspace`），并与宿主机 Host 的 `remoteBaseDir` 物理隔离。上线前需在目标容器核验该路径确实位于持久卷且有足够配额。
- `hostKeyFingerprint` 必须与 container-ssh 导出的 ed25519 指纹一致；首次部署先不钉扎或经预检 TOFU（`runner.go:834-837`）后回填，之后保持钉扎。

节点清单示例（追加到 `scripts/remote-build-nodes.json`，脱敏占位）：

```json
{
  "id": "pfd77-sdk",
  "label": "ProdForDev 77 容器 SDK 编译节点",
  "priority": 16,
  "enabled": true,
  "agentEnvFile": "env/.env.prodfordev.77.agent",
  "hostId": "lwt-pfd77-sdk",
  "projectId": "webtool-for-linux",
  "mode": "git_patch",
  "tags": ["secondary", "prodfordev", "linux", "amd64", "glibc", "sdk-dotnet", "sdk-go", "sdk-node", "sdk-gcc"],
  "notes": "经 container-ssh 回环 sshd 在容器内执行 dotnet/go/node/gcc；不含 docker 标签。"
}
```

### 4.3 分阶段计划

**P0（零代码、可立即验证）**
1. 在目标容器启用 `container-ssh`：仅回环监听 127.0.0.1:2222、开启 `autoStartSshd`、添加专用公钥、安装/启动 sshd。
2. 在 remote-build 新增 `lwt-pfd77-sdk` / `lwt-pfd71-sdk` Host（`backend: ssh_native`、指纹钉扎、独立 `remoteBaseDir`、`maxConcurrentBuilds: 1`、不含 `docker` 标签）。
3. 执行只读探测与 smoke：`POST /api/hosts/{id}/probe` 确认 `reachable=true` 且 `tools` 含 `dotnet/go/node/gcc`；运行 `node scripts/run-remote-build-smoke.mjs --nodes pfd77-sdk --require go,dotnet,node,gcc`（脚本会创建临时 `qa-smoke-*` 项目并清理，`run-remote-build-smoke.mjs:410-519`）。
4. 业务项目按需将 `hostId` 从宿主机切换到容器 SDK Host；保留宿主机 Host 给 Docker/BuildKit。
5. 验收：smoke 报告 `go-build/gcc-build/dotnet-build/node-check` 全部 passed；`HostFingerprint` 与 container-ssh 导出一致；构建后检查容器磁盘/内存无异常增长。

**P1（小型增强，仍需代码评审）**
1. `build-remote-first.mjs` 扩展 `verifyProbeMatchesTags`：将 `sdk-dotnet/sdk-go/sdk-node/sdk-gcc` 映射到 `probeJson.tools` 检测；修复文档中“仅配置即强校验”的缺口。
2. 增加容器 Host 预检门禁：要求 `listenAddress=127.0.0.1`、`autoStartSshd=true`、非 root 或受限用户、`remoteBaseDir` 位于持久卷且非共享挂载；校验容器 Host 无 Docker socket 访问。
3. `remote-build` 作业取消/超时清理增加对容器内 `sshd` 子进程与超时作业的兜底；完善容器 Host 并发/内存保护（如 `maxConcurrentBuilds<=1` 强制提示）。
4. 增加部署/巡检脚本校验：容器重启后 `sshd` 自动恢复、Host Key 指纹不漂移、公钥轮换流程演练。

**P2（按需演进）**
1. 如需“零私钥暴露”体验，可评估新增受控本地 broker 端点或 `host_broker` 增强，但当前 `ssh_native` + 容器回环已满足且边界清晰。
2. 如需完全隔离编译资源与防 OOM 波及 WebHost，评估独立构建容器/轻量 microVM（本仓库/运行环境是否满足另行验证），而非把远程构建放进主 LWT 容器。
3. 模板化多语言构建 Host（dotnet/go/node/gcc 版本矩阵），通过节点标签与 probe 能力自动路由。

### 4.4 回滚与降级策略

- **即时回滚**：项目 `hostId` 改回 `lwt-pfd77-host`（宿主机 `ssh_native`）即可；`remote-build-nodes.json` 将 `pfd77-sdk` 置 `enabled:false` 或调低优先级。
- **container-ssh 故障降级**：sshd 停止/端口不可达时，`probeNode` 返回不可达，门禁按现有逻辑 fail-closed（不静默回退本地构建，`build-remote-first.mjs:94-126`）；可手工切换节点或经用户许可携带原因回退本地。
- **指纹漂移**：停止派发，核对 `stateDir/host_keys` 与备份；确认非攻击后重置 Host 指纹并重新 smoke；若数据卷丢失则从备份恢复 Host Key。
- **资源异常**：立即禁用容器 SDK 节点并将项目切回宿主机 Host；必要时暂停 `container-ssh` sshd 并清理 `remoteBaseDir` 旧作业（通过 remote-build GC，按 Host 隔离 `runner.go:276-334`）。

### 4.5 验收标准（Definition of Done）

1. `container-ssh` 控制面仅 `127.0.0.1:18103` 监听（沿用 `CSSH-01`，`acceptance-cases.json:1250-1278`）；`sshd` 仅 `127.0.0.1:2222` 监听，公网/宿主外不可达。
2. `POST /api/hosts/{containerHostId}/probe` 返回 `reachable=true`，`dockerDaemonOk` 不用于容器 Host，`tools` 含 `dotnet/go/node/gcc`。
3. `run-remote-build-smoke.mjs --require go,dotnet,node,gcc` 在容器 Host 全部通过；宿主机 Host 的 Docker 项目构建仍通过。
4. 容器重启或 `container-ssh` 插件重启后：`autoStartSshd=true` 使 sshd 自动恢复，Host Key 指纹不变，Host 预检自动恢复；无残留失控构建进程。
5. 构建期容器内存/磁盘受控，未触发 WebHost/插件 OOM 或容器重启；`/data/lwt` 共享挂载未被 `remoteBaseDir` 污染。
6. 审计/日志无明文密钥或密码输出（沿用 `redactObject`/`Scrubber` 脱敏），且无任何代码/配置改动超出本方案范围（P0 阶段仅配置操作，无仓库代码变更）。

---

## 5. 第三方库与业界主流方案对比

### 5.1 复用现有库即可，无需引入新依赖

- `remote-build` 已依赖 `golang.org/x/crypto/ssh`（`ssh_native.go:14`），支持密钥/密码/指纹钉扎/连接池/端口转发；`container-ssh` 仅调用系统 `sshd`/`ssh-keygen`（`manager.go:260-271, 376-408`），控制面为标准库 `net/http`（`server.go:4-16`）。
- 方案 A 不需要任何新库、新语言运行时或新守护进程；无需引入 Docker SDK、gRPC、消息队列或分布式调度器。

### 5.2 业界方案借鉴与取舍

| 业界方案 | 核心做法 | 可借鉴点 | 对本场景的取舍 |
| :--- | :--- | :--- | :--- |
| GitHub Actions `container:` jobs | 作业在指定容器内运行，网络/文件系统受控 | 工具链镜像与宿主机解耦；按作业声明环境 | 过度设计：LWT 已有单容器多工具链；无需引入 runner/编排 |
| GitLab Runner Docker Executor | Runner 通过 Docker API 启动一次性 job 容器 | 构建环境隔离、资源限制、作业级生命周期 | Docker socket 权限大、容器管理复杂；P0 不引入 |
| Woodpecker CI | 轻量 Go 服务 + 容器化 pipeline | 单一二进制、声明式步骤 | 只取“轻量声明式”思想，不引入其 pipeline 引擎 |
| DevContainers | 开发容器 + 端口/挂载约定 | 环境固化、可复现工具链 | 适合开发环境模板，不是本项目远程执行传输层方案 |
| BuildKit / Dagger | 专用构建图/缓存/隔离执行 | 缓存隔离与构建可复现 | 与现有 Docker 宿主机 Host 互补，不替代 SSH 传输 |
| E2B / Fly microVMs | 每任务微虚机强隔离 | 强隔离、防 OOM/逃逸 | 运维成本高；P2 仅在需要强隔离编译时评估 |

**判断**：P0/P1 复用 `golang.org/x/crypto/ssh` + `container-ssh` 持久化管理已足够；引入容器编排器、Docker SDK 或 microVM 均属于过度设计，除非 P2 出现明确的强隔离/多租户需求。

---

## 6. 开放问题与待实测项（未在本次只读调研中验证）

1. 目标容器 `container-ssh` 插件当前是否已安装 `openssh-server`、是否已配置 `autoStartSshd`、当前 `stateDir` 是否位于持久卷且 Host Key 是否已生成（需在目标容器只读查询，不输出密钥）。
2. 目标容器内 `dotnet/go/node/gcc` 在 `sshd` 非交互 `sh -s` 会话 PATH 下是否可直接发现：镜像通过 `ENV PATH` 设置工具链路径（`Dockerfile.prodfordev:21, 180-181`、`Dockerfile.dev:109-110, 149`），但 sshd 会话是否继承这些 PATH 及 `EnableSetEnvPath/ExtraPath` 是否覆盖 `/usr/share/dotnet`、`/usr/local/go/bin` 需实测 probe `TOOLS`。
3. 容器持久卷实际路径与配额：上线前需确认可用空间与 `remoteBaseDir` 挂载点，避免写入 overlay 或 `/data/lwt` 共享目录。
4. 容器 Host 上 `sshd` 监听 2222 是否与其他服务冲突、宿主防火墙/端口发布策略是否允许回环访问；`--net=host` 场景必须改为 127.0.0.1。
5. 容器 Host 不计入 Docker 构建调度（缺 `docker` 标签）时，现有 `ProbeHost`/`RunGC` 的 Docker 预检逻辑是否需要对无 Docker 的 Host 优雅跳过（当前预检仅在 `DockerGcEnabled` 或 Docker 相关构建路径触发，需验证具体项目路径，`runner.go:806-833`）。

---

## 7. 证据索引

- 传输后端与 Host 模型：`plugins/remote-build/internal/transport/transport.go:31-54`；`ssh_native.go:33-314`；`ssh_cli.go:18-119`；`host_broker.go:18-113`；`managed_node.go:18-113`；`plugins/remote-build/internal/model/types.go:5-124, 418-447`。
- 预检、目录与构建脚本：`plugins/remote-build/internal/wrapper/script.go:16-180, 184-193, 592-596`；`runner.go:189-273, 276-334, 382-398, 803-840`。
- 节点路由与 smoke：`scripts/build-remote-first.mjs:47-126, 396-463`；`scripts/run-remote-build-smoke.mjs:45-104, 234-241, 339-399, 410-519`；`scripts/remote-build-nodes.json:1-54`。
- container-ssh 插件：`plugins/container-ssh/plugin.json:1-135`；`plugins/container-ssh/README.md:1-15`；`internal/sshd/manager.go:44-247, 260-571, 634-687`；`internal/model/types.go:5-114`；`internal/server/server.go:27-105, 128-237`；`internal/store/store.go:25-174`；`cmd/container-ssh/main.go:18-64`。
- 部署网络/挂载：`scripts/deploy-remote.ps1:674-676, 723-739`；插件持久卷约定：`docs/plugin-development-guide/08-control-plane-ports-metadata-projection-and-sub-1ms-routing.md:143-147`。
- 现有验收：`scripts/acceptance-cases.json:1250-1320`（CSSH-01/02）。
