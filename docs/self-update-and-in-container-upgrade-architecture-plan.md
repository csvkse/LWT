# LinuxWebTool 本地无损热更新与容器内免换镜像升级架构方案

> **版本**：v1.0  
> **状态**：已评审定稿，作为 Phase 0 / Phase 1 / Phase 2 实施契约  
> **适用范围**：`LinuxWebTool.WebHost`（Alpine `musl` Native AOT 与 Ubuntu `glibc` JIT 双底座）、内置常驻微服务插件、`Dockerfile` / `Dockerfile.prodfordev`、GitHub Release 产物管线

---

## 1. 目标、非目标与约束

### 1.1 目标
1. **本地无损热更新（Agent 自改代码闭环）**：
   - 支持按变更范围自动分层生效：**L1 前端静态资源（0 停机）**、**L2 插件微服务（0 容器停机）**、**L3 C# 后端/原生库（暂存预检 + 活跃任务静默窗口或手动切换 + 健康门禁秒级自动回滚）**。
   - 构建/预检阶段对运行中业务 **0 影响**；需要重启 `WebHost` 时支持 `WhenIdle`（无活跃任务自动生效）、`Manual`（等待用户确认）、`Immediate`（优雅排水后立即生效）。
   - 支持**一键手动回滚**与**启动失败自动看门狗回滚（< 2s）**。
2. **容器内免换镜像快速升级（GitHub Release 包）**：
   - 在容器内直接检测、下载、校验并应用 GitHub Release 发布的轻量升级包（~30–50 MB），无需拉取完整 Docker 镜像或重建容器。
   - 自动识别当前容器 `arch`（`amd64`/`arm64`）与 `libc`（`musl`/`glibc`），匹配正确产物并校验 `SHA256SUMS` 与 `minBaseImageVersion`。
3. **Phase 2 准无损增强**：
   - `WebHost` 升级重启时支持**常驻插件孤儿保活与句柄接管**（`LWT_DETACH_PLUGINS_ON_UPGRADE=1`），使 `ai-gateway`、`paseo`、`agents-hub` 等微服务在宿主重启期间不中断。
   - L3 切换前自动对 SQLite 数据库执行在线热备（`VACUUM INTO`），回滚时可选连带恢复升级前数据库快照。

### 1.2 非目标
- 不支持 C# Native AOT 进程内 IL 动态热替换（物理不可行）。
- 不替代基础镜像级系统依赖升级（如新版 `ffmpeg`、`cifs-utils`、`.NET` 大版本运行时）；此类变更通过 `minBaseImageVersion` 拦截并引导镜像升级。
- 不支持匿名、API Key 或 `ui-assistant` 自动审批触发升级/回滚（强制管理员 JWT 人工授权）。

### 1.3 硬约束
- **AOT 兼容**：后端 `JsonSerializerIsReflectionEnabledByDefault=false`，所有 DTO 必须注册到 `AppJsonSerializerContext`；禁止引入依赖反射的第三方库（如 `Octokit.net`）。
- **零构建前端与门禁**：前端遵循原生 ESM + `frontend-gate.cjs`（非视图文件 ≤ 400 行、无裸 `fetch`、无裸 `localStorage`）。
- **安全与凭据红线**：禁止泄露 Token/密码；强制 `SHA256` 校验与解压路径穿越（Zip Slip）防护。

---

## 2. 总体架构（统一双源管线）

将「本地构建暂存（Local Staging）」与「GitHub Release 下载（GitHub Release）」统一抽象为 `IUpdateArtifactSource`，进入同一套 **分层应用 + 活跃任务门控 + `lwt-launcher` A/B 槽位切换与自愈回滚** 管线：

```mermaid
flowchart TD
    S1["来源 A: 本地 Agent 构建 / 推送<br/>POST /api/SelfUpdate/stage-local"] --> STG
    S2["来源 B: GitHub Release 压缩包<br/>POST /api/SelfUpdate/stage-release"] --> STG

    STG["暂存与预检 Staging<br/>1. SHA256 / ZipSlip 校验<br/>2. libc/arch/minBaseImageVersion 校验<br/>3. 变更层级判定 (L1 / L2 / L3)"]

    STG -->|仅前端变化 L1| L1["L1 无损热更<br/>原子切换 wwwroot-live 软链<br/>0ms 停机"]
    STG -->|仅插件变化 L2| L2["L2 插件热更<br/>原子 Inode 替换 + Plugin Restart<br/>0 容器停机"]
    STG -->|含后端/PTY变化 L3| L3["L3 待激活队列 pending.json<br/>记录策略: WhenIdle / Manual / Immediate"]

    L3 --> WG{"IActiveWorkloadService<br/>活跃任务探针"}
    WG -->|WhenIdle 且连续空闲 >= graceSec| ACT["触发激活"]
    WG -->|有活跃任务| WAIT["保持运行态 + UI 横幅提示<br/>支持查看阻塞项或手动立即执行"]
    WAIT -->|用户点击立即应用| ACT

    ACT --> PRE["Phase 2 预备<br/>1. SQLite VACUUM INTO 热备<br/>2. 标记插件保活分离 (可选)"]
    PRE --> SIG["写 switch-request.json<br/>优雅退出 WebHost (退出码 42)"]
    SIG --> LN["lwt-launcher (容器 ENTRYPOINT)<br/>1. previous <- current<br/>2. current <- staging/target<br/>3. 拉起新 WebHost"]
    LN --> HC{"20s 内探活 /health == 200?"}
    HC -->|是| OK["激活成功<br/>清理旧槽(保留最近 3 个)<br/>接管保活插件 PID"]
    HC -->|否 / 进程崩溃| RB["看门狗自动回滚 (< 2s)<br/>current <- previous<br/>拉起旧版 + 写入 rollback-reason.json"]
```

---

## 3. 容器内目录规范（持久化于 `/app/data/runtime/`）

```text
/app/data/runtime/
├── current -> releases/<slot-id>          # 原子软链：当前生效槽位
├── previous -> releases/<slot-id>         # 原子软链：上一稳定槽位（回滚目标）
├── wwwroot-live -> releases/<slot-id>/wwwroot   # L1 独立前端热更软链
├── state.json                             # 当前状态机快照、上次激活/回滚原因
├── pending.json                           # 待激活计划（slotId, policy, idleGraceSeconds, createdAt）
├── switch-request.json                    # WebHost 通知 lwt-launcher 切换的目标槽位
├── detached-plugins.json                  # Phase 2: 升级期间保活的插件 PID 与元数据
├── staging/<candidate-id>/                # 候选暂存目录（未激活，不影响运行态）
│   ├── manifest.json
│   ├── wwwroot/
│   ├── plugins/
│   └── bin/
└── releases/<slot-id>/                    # 历史槽位（默认保留最近 3 个）
    ├── manifest.json
    ├── db-backup/linuxweb.db              # Phase 2: 升级前 SQLite 热备快照
    ├── wwwroot/
    ├── plugins/
    └── bin/
        ├── LinuxWebTool.WebHost           # (AOT) 或 LinuxWebTool.WebHost.dll + 依赖 (JIT)
        └── liblinuxwebtool_pty.so
```

### 3.1 `manifest.json` 契约

```json
{
  "schemaVersion": 1,
  "version": "v1.5.0",
  "commit": "a1b2c3d",
  "buildTimeUtc": "2026-12-18T00:00:00Z",
  "arch": "amd64",
  "libc": "musl",
  "runtimeMode": "aot",
  "minBaseImageVersion": "2026.12.0",
  "entry": {
    "command": "./LinuxWebTool.WebHost",
    "args": []
  },
  "layers": {
    "frontend": { "sha256": "...", "fileCount": 142 },
    "plugins": { "ai-gateway": "sha256:...", "ui-assistant": "sha256:..." },
    "backend": { "sha256": "...", "ptyLibSha256": "..." }
  }
}
```

### 3.2 镜像版本仲裁规则（防旧补丁覆盖新镜像）
- 镜像构建时写入 `/app/IMAGE_BUILD_ID`（如 `20261218.1` 或 Git Tag/SHA）与 `/app/IMAGE_BASE_VERSION`（如 `2026.12.0`）。
- `lwt-launcher` 启动时检查：
  1. 若环境变量 `LWT_IGNORE_RUNTIME_OVERRIDE=1`，直接启动 `/app` 内置版本（紧急逃生舱）。
  2. 若 `/app/data/runtime/current` 存在，比对 `current/manifest.json` 与 `/app/IMAGE_BUILD_ID`：若镜像本身已升级到更新的 `IMAGE_BUILD_ID`（通过记录 `lastImageBuildId` 检测镜像变更），自动将旧 `current` 归档并切回镜像内置版本，避免新镜像被旧热更覆盖。

---

## 4. 状态机设计

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Checking: 检查远程/本地更新
    Checking --> Idle: 无更新或检查失败
    Idle --> Staging: 触发暂存 (Local / GitHubRelease)
    Checking --> Staging: 发现新版本并下载
    Staging --> Failed: 校验/架构/基础镜像不兼容
    Staging --> AppliedHot: 仅 L1 前端或 L2 插件(直接无损生效)
    AppliedHot --> Idle: 完成
    Staging --> ReadyForActivation: 含 L3 后端变更(进入待激活)
    ReadyForActivation --> WaitingIdle: 策略 = WhenIdle
    ReadyForActivation --> Switching: 策略 = Immediate / 用户手动触发
    WaitingIdle --> Switching: 连续空闲达标 / 用户手动触发
    WaitingIdle --> Idle: 用户取消待激活计划
    Switching --> VerifyingHealth: lwt-launcher 切链并拉起新进程
    VerifyingHealth --> Idle: /health == 200 稳定
    VerifyingHealth --> RolledBack: 超时或非零退出(自动切回 previous)
    Idle --> Switching: 用户手动触发 Rollback
    RolledBack --> Idle: 恢复运行并上报原因
    Failed --> Idle: 清理/重试
```

---

## 5. `lwt-launcher` 守护拉起器契约（Phase 0）

- **位置**：`tools/lwt-launcher/`（Go 1.24+，`CGO_ENABLED=0` 零外部依赖静态 ELF，Alpine musl 与 Ubuntu glibc 通用）。
- **核心职责**：
  1. 作为容器 `ENTRYPOINT ["/usr/local/bin/lwt-launcher", "--"]`（后接默认内置启动命令，如 `./LinuxWebTool.WebHost` 或 `/usr/share/dotnet/dotnet LinuxWebTool.WebHost.dll`）。
  2. 解析运行时目标：优先 `/app/data/runtime/current/bin/`（按 `manifest.json` 的 `entry` 启动，设置工作目录与 `LWT_RUNTIME_SLOT`、`LWT_LAUNCHER_ACTIVE=1`），不存在时回退镜像默认命令。
  3. 信号透传：`SIGTERM` / `SIGINT` 优雅转发给子进程并等待退出（不误触发回滚）。
  4. **升级退出码约定**：
     - 退出码 `42`（`EXIT_CODE_APPLY_UPGRADE`）：读取 `/app/data/runtime/switch-request.json`，原子更新 `previous` / `current` 软链（`ln -sfn` 临时链 + `mv -Tf` 原子替换），拉起目标版本并进入 **健康看门狗模式**。
     - 退出码 `43`（`EXIT_CODE_ROLLBACK`）：原子切回 `previous` 软链并拉起旧版。
     - 其他退出码：若处于健康看门狗窗口内（默认 `20s`），自动回滚至 `previous` 并将诊断写入 `state.json`；否则按容器原有语义退出（交由 Docker `--restart` 处理）。
  5. **健康看门狗**：拉起新版本后每 `500ms` 探测 `http://127.0.0.1:${LWT_HEALTH_PORT:-5270}/health`，连续 1 次 HTTP `200` 判定激活成功，删除 `switch-request.json` 与 `pending.json`；超时（默认 `20s`）或进程提前退出则自动回滚。

---

## 6. 活跃任务探针 `IActiveWorkloadService`（Phase 1）

用于精确回答「当前是否有正在运行的操作，是否适合自动重启生效」：

| 维度 | 数据来源（复用现有单例） | 阻塞判定 |
| :--- | :--- | :--- |
| **PTY 终端会话** | `PtySessionManager`（活跃会话计数） | `count > 0` 阻塞自动重启 |
| **媒体转码任务** | `TranscodeQueueService` / `TranscodeJobStore`（Running 状态） | `count > 0` 阻塞自动重启 |
| **备份同步任务** | `BackupProgressTracker`（运行中同步/恢复任务） | `count > 0` 阻塞自动重启 |
| **定时调度作业** | `IScheduleManager` / Quartz 正在执行的 Job | `count > 0` 阻塞自动重启 |
| **进行中长连接/请求** | 轻量 `ActiveRequestCounterMiddleware`（排除 `/health` 与自身查询接口） | `count > 0` 阻塞自动重启 |

- 返回结构 `ActiveWorkloadSnapshot`：`{ isIdle, totalActive, idleSinceUtc, items: [{ category, count, summary }] }`。
- 后台 `SelfUpdateActivationWorker`（`BackgroundService`）每 `5s` 轮询一次：当存在 `pending.json` 且 `policy == "WhenIdle"` 且 `idleDuration >= idleGraceSeconds` 时，自动调用激活流程。

---

## 7. API 契约（`/api/SelfUpdate`）

> 所有端点均需 `[Authorize]`（仅限管理员 JWT，拒绝 API Key；`ui-assistant` 策略中划为 `R4` 禁止自动执行）。

| 方法与路径 | 说明 | 请求体 / 查询参数 | 响应 DTO |
| :--- | :--- | :--- | :--- |
| `GET /api/SelfUpdate/status` | 获取当前版本、运行环境（arch/libc/launcherActive）、状态机状态、待激活计划、可回滚槽位与活跃任务快照 | — | `SelfUpdateStatusResponse` |
| `GET /api/SelfUpdate/workloads` | 实时查看当前阻塞自动重启的活跃任务明细 | — | `ActiveWorkloadSnapshot` |
| `POST /api/SelfUpdate/check-release` | 查询 GitHub Releases 最新版本及匹配当前容器环境的资产包 | `{ repo?, proxyPrefix?, includePrerelease? }` | `ReleaseCheckResponse` |
| `POST /api/SelfUpdate/stage-release` | 从 GitHub Release 下载、校验 SHA256 并暂存（仅 L1/L2 时可选立即热更） | `{ tag?, assetUrl?, expectedSha256?, proxyPrefix?, policy?, idleGraceSeconds?, autoApplyHotLayers? }` | `StageUpdateResponse` |
| `POST /api/SelfUpdate/stage-local` | 从本地构建目录（如 Agent 编译输出目录）校验并暂存，支持指定层级或自动差量判定 | `{ sourcePath, versionLabel?, policy?, idleGraceSeconds?, autoApplyHotLayers? }` | `StageUpdateResponse` |
| `POST /api/SelfUpdate/activate` | 立即激活待生效槽位（支持 `force` 忽略活跃任务，或修改为 `WhenIdle`） | `{ slotId?, force?, policy?, idleGraceSeconds?, detachPlugins? }` | `ActivateUpdateResponse` |
| `POST /api/SelfUpdate/cancel-pending` | 取消待激活计划（保留暂存或清理） | `{ cleanStaging? }` | `MessageResponse` |
| `POST /api/SelfUpdate/rollback` | 回滚至上一稳定槽位（L1 仅切回前端软链；L3 触发 `lwt-launcher` 回滚，可选恢复升级前 DB 快照） | `{ targetSlotId?, restoreDatabase?, force? }` | `RollbackUpdateResponse` |
| `GET /api/SelfUpdate/slots` | 列出当前、上一版本及历史保留槽位 | — | `List<RuntimeSlotInfo>` |

---

## 8. Phase 2 专项契约

### 8.1 常驻插件孤儿保活与重启接管
- **触发条件**：激活 L3 时若 `detachPlugins == true`（或环境变量 `LWT_DETACH_PLUGINS_ON_UPGRADE=1`）。
- **关闭阶段（`PluginManager.StopAsync`）**：
  - 不向常驻插件进程发送 Kill/Stop，而是将当前运行中的插件信息（`pluginId`, `pid`, `allocatedPort`, `internalSecret`, `startedAtUtc`）原子写入 `/app/data/runtime/detached-plugins.json`（权限 `0600`）。
- **重启接管阶段（`PluginManager.StartAsync`）**：
  - 优先读取并删除 `detached-plugins.json`；
  - 对每个条目验证 `/proc/<pid>` 存活且命令匹配，并向其健康端口探测；
  - 存活则直接将 `PluginStateMachine` 状态置为 `Running`、绑定现有 `PID` / `AllocatedPort` / `InternalSecret`（不重复拉起进程）；若已退出则回落标准自启流程。

### 8.2 SQLite 升级前热备与回滚联动
- 激活 L3 前，使用 SQLite 原生 `VACUUM INTO '<slot>/db-backup/linuxweb.db'` 执行一致性在线备份（不锁业务读写），并生成 `.sha256`。
- 若用户显式选择 `restoreDatabase: true` 执行回滚，`lwt-launcher` 在切回 `previous` 槽位并确认旧 `WebHost` 退出后，先将当前 `linuxweb.db` 备份为 `linuxweb.db.pre-rollback.<ts>`，再用快照原子覆盖 `linuxweb.db`，随后拉起旧版 `WebHost`。

---

## 9. GitHub Release 打包规范（Phase 0 CI 扩展）

在 `.github/workflows/release-bundle.yml`（随 `v*` Tag 或 `workflow_dispatch` 触发）中构建并上传：
- `lwt-bundle-linux-musl-x64.tar.gz`（Alpine AOT + musl `liblinuxwebtool_pty.so` + `wwwroot/` + 全量原生 Go 插件 + `manifest.json`）
- `lwt-bundle-linux-musl-arm64.tar.gz`
- `lwt-bundle-linux-glibc-x64.tar.gz`（Ubuntu glibc AOT + glibc `liblinuxwebtool_pty.so` + `wwwroot/` + 全量原生 Go 插件 + `manifest.json`）
- `lwt-bundle-linux-glibc-arm64.tar.gz`
- `SHA256SUMS`

---

## 10. 验收标准与回退方式

### 10.1 可测验收标准
1. **Phase 0 (`lwt-launcher` & CI)**：
   - `go test ./...` 覆盖：默认镜像命令回退、`current` 软链启动、退出码 `42` 切链与 `/health` 成功确认、新进程崩溃/探活超时 2s 内自动回滚至 `previous`、退出码 `43` 手动回滚、`IMAGE_BUILD_ID` 变更时忽略旧 override、`LWT_IGNORE_RUNTIME_OVERRIDE=1` 逃生舱。
   - `Dockerfile` 与 `Dockerfile.prodfordev` 均集成 `lwt-launcher` 与 `IMAGE_BUILD_ID`。
2. **Phase 1（后端引擎 + 前端 UI）**：
   - 单元测试覆盖：`manifest.json` 校验、`arch/libc` 匹配、Zip Slip 拒绝、SHA256 校验失败拒绝、L1/L2/L3 自动分层判定、`IActiveWorkloadService` 空闲判定、`WhenIdle` 自动触发与 `Manual` 阻塞等待、L1 原子切换与回滚。
   - 集成测试覆盖：`/api/SelfUpdate/*` 权限校验（未登录 401、API Key 403、管理员 200）、状态查询与本地暂存演练。
   - 前端门禁与单测：`frontend-gate.cjs`、`token-lint.cjs`、`verify-ui-and-agent-contracts.mjs` 全部通过；系统维护页可查看当前版本、检查 GitHub Release、展示阻塞任务、触发热更/待生效切换与一键回滚，顶部展示「待生效更新」状态条。
3. **Phase 2（插件保活接管 + SQLite 热备）**：
   - 单元测试覆盖：`detached-plugins.json` 序列化与 `0600` 写入、重启时存活 PID 接管与死亡 PID 回落自启。
   - 单元测试覆盖：SQLite `VACUUM INTO` 热备生成与回滚标记传递到 `switch-request.json`、`lwt-launcher` 执行 DB 快照恢复并保留 `pre-rollback` 备份。

### 10.2 回退方式
- 任意阶段发现异常，设置环境变量 `LWT_IGNORE_RUNTIME_OVERRIDE=1` 重启容器即 100% 回到镜像原生运行路径；删除 `/app/data/runtime/` 即可完全清除所有热更状态，不影响业务数据库与插件数据。
