# CloudCLI 重置/重装并保留“插件”可行性调研

> 调研范围：仅阅读仓库源码与既有文档，未读取凭据、未操作任何运行实例、未改代码/提交、未构建。委派阶段搜索受限，复核时直接查阅 Docker 与 Kubernetes 官方文档。

## 1. 结论速览

- **当前“卸载后保留 CloudCLI 数据”事实上可行，但属于“删代码、不删卷”的隐式行为**：插件中心「卸载插件」只删除代码目录 `/app/data/plugins/cloudcli`，**不会删除数据卷** `/app/data/plugins_data/volumes/cloudcli`。因此 `config.json`、`secrets.json`、运行时依赖、`home/`（CloudCLI 账号库、Claude/Codex/OpenCode 配置、Skills）、`workspaces/` 均保留。
- **不存在“一键重置 CloudCLI 内部扩展但保留其余数据”的正式能力**：桥接/UI 只有安装/升级运行时（`POST /install`）、启动/停止/重启、Agent 修复/发布；无 `/reset`、无“卸载保留数据卷”参数、无“仅重装 CloudCLI 程序不动 home”按钮。
- **UI 提示与实际行为不一致**：卸载确认文案声称“对应的数据目录也将被移除”（`PluginsView.js:665-682`），但 `PluginManager.DeleteAsync`（`PluginManager.cs:283-308`）只删 `_pluginsRoot/id`、清偏好、释放端口，不触碰卷；数据卷需手工清理。
- **概念需先拆开**：所谓“插件”至少有三层——CloudCLI 内部扩展/技能、Agent CLI 及其配置、LWT 插件。只有第一、三层要分开对待，云卷里混存了凭据、会话数据、工作区与扩展，**重置粒度过粗会误删凭据/工作区**。
- **最大风险是自中断与交叉依赖**：若当前 Agent 会话就跑在 CloudCLI/Paseo 工作台里，停插件/删运行时会杀掉自身会话；删除 CloudCLI 卷还会破坏 agents-hub、paseo、web-vscode、orca、dsh、cmdc-auth 等对 CloudCLI 卷的兜底读取。

## 2. “插件”五类含义对照

| 名称 | 实际内容与位置 | 是否随 CloudCLI 重装保留 | 说明 |
| :--- | :--- | :--- | :--- |
| **CloudCLI 内部扩展** | CloudCLI 的用户数据：`home/.cloudcli/auth.db`（账号/API Key/会话元数据）、`home/.claude`（含 `settings.json`、`skills/`、plugins 等）、`home/.codex`、`home/.config/opencode`、`home/.gemini`、`workspaces/` | 只要数据卷未删就保留 | 已在本地源码确认路径：`cloudcli.js:70-130`、`config.js:48-90`；CloudCLI 上游具体扩展清单未在本仓库展开，需实测确认 |
| **Agent 内置 CLI（npm 包）** | `runtime/versions/<ver>/node_modules/@cloudcli-ai/cloudcli` 及随包 Claude/Codex 平台包；`runtime/current` 软链；`runtime/agent-bin` 私有 shim | 保留在卷内；重装 `runtime/` 会全部重建 | `installer.js:188-266`、`agents.js:32-36,230-290`、`plugins/_runtime/lib/runtime.js:17-24` |
| **Agent 全局入口** | `~/.local/bin/claude|codex` 由 agents-hub 单一所有；agents-hub shim 会回退到 CloudCLI 卷的 `home/.claude`、`home/.codex`；`agents-hub/sync/cloudcli` 把 Skills 复制到 `volumes/cloudcli/home/.claude/skills/<id>` | 全局 shim 不随 CloudCLI 删除；但其兜底配置路径会因 CloudCLI 卷被删而失效 | `agents-hub/plugin.json:143`、`internal/hub/agent_shims.go:153-225`、`materialize.go:282-315` |
| **其他 LWT 插件** | `paseo` 声明 `volumeRefs:["cloudcli"]` 并读取 CloudCLI 卷配置（`paseo/plugin.json:69`、`lib/paseo.js:60-63,188-220`）；`web-vscode` 读取 `volumes/cloudcli/home/.claude/settings.json`（`claude-env.js:34-47`）；`orca`、`dsh`、`_runtime/lib/cmdc-auth.js:380-460` 同样探测该卷；`acp-http`、`container-ssh`、`obsidian-vault`、`agents-hub` 声明引用；`notify-center` 仅将其列为允许调用方 | 插件本体不会被卸载；**其共享凭据/Skills 兜底会受影响** | `LWT_VOLUME_CLOUDCLI` 由 `PluginStandardEnvBuilder.cs:63-139` 注入 |
| **LWT 插件代码与配置** | 代码：`/app/data/plugins/cloudcli`（镜像模板 `/app/plugins/cloudcli`）；插件卷：`/app/data/plugins_data/volumes/cloudcli/{config.json,secrets.json,runtime,home,workspaces}`；`data.db/kv.db` 也在卷根；运行目录 `/app/data/plugins_data/run/cloudcli`；共享运行库 `/opt/lwt/lib` 或 `/app/data/plugins_data/_runtime/lib` | 卸载只删代码目录；卷完整保留；`config.json/secrets.json` 由插件自管，宿主偏好（收藏/归档）会被清 | `PluginManager.cs:283-308`、`PluginStandardEnvBuilder.cs:73-110`、`PluginManager.Config.cs:14-64`、`PluginManager.Storage.cs:10-52`、`PluginManager.Defaults.cs:35-90` |

## 3. 现有 UI/API 与卸载/安装实际路径

### 3.1 卸载（现状）
1. 前端确认框：`src/.../wwwroot/app/views/PluginsView.js:665-682`，文案为“彻底卸载…数据目录也将被移除”。
2. 请求：`DELETE /api/Plugins/cloudcli`（`PluginsController.cs:127-132`）→ `PluginManager.DeleteAsync`（`PluginManager.cs:283-308`）：
   - `StopAsync` 停机；
   - `Directory.Delete(_pluginsRoot/cloudcli, recursive)`（仅代码目录；`_pluginsRoot` 缺省为数据根下 `plugins`）；
   - 移除状态机/日志缓冲、`_portManager.ReleaseAllPorts(id)`；
   - 清用户偏好（归档/收藏等，`PluginPreferenceStore`）。
   - **不删除** `plugins_data/volumes/cloudcli`、`plugins_data/run/cloudcli`、不清理 agents-hub 全局 shim。
3. 停机路径：`ResidentExecutionStrategy.cs:484-540` 先 SIGTERM 等待 3 秒，否则 `Kill(entireProcessTree:true)`；CloudCLI 桥接在信号处理内 `supervisor.stop()`（`bridge.js:456-480`、`cloudcli.js:285-310`），先 SIGTERM 子进程 5 秒再 SIGKILL。

### 3.2 重新安装（现状）
- **宿主重启自动播种**：`PluginManager.Defaults.cs:35-90` 在 `EnsureDefaultPluginsCreated()` 中扫描 `/app/plugins`、`AppContext.BaseDirectory/plugins` 等模板目录；只要 `_pluginsRoot/<id>` 目录或清单缺失，就复制模板。因此卸载后重启宿主即可恢复内置 CloudCLI 插件代码，卷仍在，**相当于保留数据的重置/重装**。
- **ZIP 导入**：`PluginManager.Imports.cs:60-125`，存在目标目录时仅备份 `data.db`、`kv.db`、`code/data` 子目录并保留 `.disabled`；**不涉及外部数据卷**，因此卷自然保留。
- **Repo Apply**：`PluginManager.Imports.cs:199-260`，仅覆盖代码目录并写 `source.json`，同样不触碰卷。
- **插件内部运行时重装/升级**：桥接 `POST /install`（`bridge.js:201-235`、`installer.js:188-266`）删除并重建单个 `runtime/versions/<版本>`，重新 `npm install`、musl PTY 补丁、校验 Agent 平台包、切换 `current`、清理旧版本；**不触碰 `home/`、`workspaces/`、`config.json`、`secrets.json`**。属于“重装 CloudCLI 程序、保留数据”的通道。
- **无删除卷 API**：仓库仅 `PluginManager.cs:292` 一处插件目录删除；无 `deleteVolume` 参数。卷清理能力只出现在部署/同步脚本（如 `sync-prodfordev-config.ps1` 对 `volumes/cloudcli` 显式排除），不是插件中心操作。

### 3.3 结论判定
| 目标 | 当前支持度 |
| :--- | :--- |
| 卸载 LWT CloudCLI 插件代码、保留 CloudCLI 数据卷、再安装 | ✅ 事实可行（删代码 + 重启播种/导入/ZIP），但无显式“保留数据”开关，且 UI 误导 |
| 只重装 CloudCLI 运行时（Node/npm 依赖/内置 CLI），保留账号、会话、工作区、凭据 | ✅ `POST /install`；需先在桥接可用状态下触发，卷被删则需重建 |
| 重置 CloudCLI 内部扩展/技能/MCP 配置，保留登录/工作区 | ⚠️ 无 API；只能手工精准操作卷内对应子目录，风险高，需备份 |
| 一键“重置 CloudCLI 插件/清空账号密码但保留工作区与扩展” | ❌ 未实现 |
| 删除数据卷的正式卸载入口 | ❌ 未实现（仅手工删目录，且会导致交叉依赖退化） |

## 4. 现有安全操作建议（供人工执行，本次未执行）

> 以下命令均在目标容器内执行；先确认当前 Agent 不是运行在 CloudCLI 的会话/Shell 中，否则会自中断。

1. **评估依赖与自中断**：确认 `paseo`、`agents-hub`、`web-vscode`、`orca` 等是否依赖 `volumes/cloudcli/home/.claude` 配置；如当前会话由 CloudCLI/Paseo 启动，改在 LWT 终端或跨节点操作。
2. **停止 CloudCLI 插件**：插件中心「停止服务」或 `POST /api/Plugins/cloudcli/Stop?manual=true`。确认桥接与子进程退出（检查进程列表/端口 18085、18086），避免残留会话或文件占用。
3. **完整备份数据卷**（只读归档到卷外，权限 0600，严禁回显内容）：
   ```bash
   (set -eu
    umask 077
    backup=$(mktemp -d /tmp/cloudcli.XXXXXXXX)
    tar -C /app/data/plugins_data/volumes -czf "$backup/cloudcli.tar.gz" cloudcli
    tar -tzf "$backup/cloudcli.tar.gz" >/dev/null
    echo "$backup/cloudcli.tar.gz")
   ```
   先暂停其他写卷任务，将备份安全转存至容器外并验证可恢复。失败时停止写入，保留故障副本，在隔离目录恢复原卷和对应版本，核对权限后再切回。若只做运行时重建，可备份 `cloudcli/config.json`、`secrets.json`（0600）及 `home/`、`workspaces/`；若要重置账号库，额外备份 `home/.cloudcli/auth.db`。
4. **两种保留式重置**：
   - **仅重置 LWT 插件代码（保留卷）**：插件中心卸载 → 重启 LWT 宿主使模板自动播种，或「导入 ZIP / Repo Apply」重装；随后启动插件。卷内 `config.json`、`secrets.json`、`runtime/current`、`home/`、`workspaces/` 原样复用；`autoStartCloudcli` 为 `true` 时启动桥接会自动拉起 CloudCLI。
   - **仅重装 CloudCLI 运行时（保留卷）**：备份后重新启动桥接，确认 CloudCLI 子进程已停止，再使用 UI「安装 / 升级运行时」。同版本安装会先删除目标版本目录，失败可能导致当前版本不可用。安装会替换 `runtime/versions/<ver>`，旧版本仍可能被 `runtime.pruneVersions` 清理，建议先备份 `runtime/state.json` 与需要的旧版本目录。
5. **精准重置内部数据（无现成接口，需人工判断）**：
   - 重置账号/API Key/会话元数据：备份后处理 `home/.cloudcli/auth.db`（及对应 WAL/SHM）；会丢失 CloudCLI 登录和已登记 API Key，需重新初始化并回填 `agentApiKey`（`secrets.json` 不会自动同步）。
   - 仅重置扩展/Skills/Agent 配置：定向备份并清理 `home/.claude`、`home/.codex`、`home/.config/opencode` 下的目标子项；注意 agents-hub 的 `sync/cloudcli` 会再次灌入共享 Skills。
   - 仅重建内置 Agent CLI：使用桥接 `POST /agents/repair` 或 `POST /agents/publish`（`bridge.js:334-380`），或重装运行时，不需要删卷。
6. **恢复**：停止插件后解包备份到 `plugins_data/volumes/`（保持/恢复 0600 与 0700 权限），确认 `secrets.json` 权限，启动插件。
7. **验证**：
   - `GET /api/Plugins/cloudcli` 状态与清单存在；
   - 桥接 `GET http://127.0.0.1:18085/health`、`GET /status`（node/cloudcli 版本、进程 running、安装任务）；CloudCLI 自身 `GET 127.0.0.1:18086/health`；
   - `GET /config` 仅校验“是否已设置”，不打印密钥；Agent `GET /agent/capabilities`；
   - 目录校验：`config.json`、`secrets.json`（0600）、`home/.cloudcli/auth.db`、`home/.claude`、`workspaces` 存在；用 `sqlite3 ... "PRAGMA integrity_check"` 校验备份/恢复库；
   - 抽查工作区文件哈希/Skills 列表、Claude/Codex 配置可用性；确认其他依赖插件（paseo/web-vscode/agents-hub）仍能解析配置；
   - 确认端口、日志无异常，终端 Claude/Codex shim 指向有效目标；
   - 若曾删卷，需重新在控制台执行安装并重新登录/回填密钥。

## 5. 建议方案（复用优先，不引入新依赖）

1. **平台侧显式“保留数据卸载”参数**（小改动、收益最大）：
   - `DELETE /api/Plugins/{id}?deleteVolume=false`（默认保留卷），`PluginManager.DeleteAsync` 增加 `preserveVolume` 开关；仅当显式 `deleteVolume=true` 且二次强确认时删除 `plugins_data/volumes/<id>`（注意先停进程，并提示交叉依赖）。
   - 修正 `PluginsView.js` 卸载文案与实际行为一致；卸载前展示卷大小/是否保留。
   - 复用现有 `PluginStandardEnvBuilder` 卷分离、`PluginManager.Defaults` 模板播种、ZIP 导入的 `data.db/kv.db` 保留机制；无需新库。
2. **CloudCLI 桥接增加分级重置接口**（不动凭据与工作区）：
   - `POST /reset/runtime`：等价于现有安装任务，只重建 `runtime/versions`；复用 `installer.js` 任务队列。
   - `POST /reset/auth`：停止子进程、备份并移走 `home/.cloudcli/auth.db*`，重启 CloudCLI；保留 `secrets.json` 与工作区。
   - `POST /reset/agents`：调用现有 `agents.repair/publish`。
   - `POST /reset/extensions`：仅处理 `home/.claude` 等配置中白名单子项，默认 dry-run + 备份；绝不默认删 `secrets.json`、`home/.claude/settings.json`、`workspaces/`。
   - 卸载/重置前先 `supervisor.stop()` 并等待进程退出，避免自中断与 SQLite 损坏。
3. **备份恢复复用**：卷备份可直接沿用现有 `tar` 归档与 `NodeConfigSyncArchive` 的流式临时目录方案（`Features/Nodes/NodeConfigSyncArchive.cs`），或停进程后 `VACUUM INTO`/文件拷贝 SQLite；无需引入第三方备份框架。

## 6. 业界方案对比

| 方案范式 | 代表思路 | 与 LWT/CloudCLI 对照 |
| :--- | :--- | :--- |
| 代码与状态分离 + 保留卷卸载（Kubernetes PVC/Deployment、Docker volume 惯例） | 删除工作负载/镜像不自动删持久卷；删除卷需显式操作 | 与 LWT 当前默认行为一致，但缺少显式声明与 UI 引导；建议补 `deleteVolume` 显式参数 |
| 配置/数据导入导出（自托管应用常见的备份恢复） | 导出配置与数据卷、导入恢复，重置时选择性恢复 | 可对应本仓 `config.json`/`secrets.json`/`home/`/`workspaces` 分区；需避免导出密钥明文泄露 |
| 分层重置（应用层 / 运行时层 / 用户数据层） | 重置仅清缓存/程序，保留账号与工作区 | 对应建议中的 `reset/runtime`、`reset/extensions`、`reset/auth`；无统一公开 CloudCLI 官方重置文档可核验（版本 1.37.13） |

## 7. 前置知识、假设与未实测限制

- **已实证（源码）**：LWT 卸载仅删代码目录；卷路径与内容布局；模板播种与 ZIP/Repo 导入路径；`POST /install` 仅重建版本树；停机信号链；agents-hub/paseo/web-vscode/orca/dsh/cmdc-auth 对 `volumes/cloudcli` 的引用；plugins_data 位于持久卷 `/app/data`（`VOLUME ["/app/data"]`）。
- **假设/未实测**：
  - 未在真实实例执行卸载/重装/重置，未验证运行中 `DELETE /api/Plugins/cloudcli` 是否清理 CloudCLI 派生的脱离进程组终端（如内置 Shell 会话）；仅确认常规进程树 SIGTERM/强杀路径。
  - CloudCLI 1.37.13 上游“内部扩展/插件”的完整目录（如 MCP 配置、upload、具体扩展存储）未在本地 npm 包内实查；本报告只列入本地代码明确使用的路径（`home/.cloudcli/auth.db`、`home/.claude`、`home/.codex`、`home/.config/opencode`、`workspaces`）。
  - 未验证卸载后不重启宿主时，通过前端/API 重新导入 ZIP 是否会把 `runtime/current` 等卷内内容与新代码版本兼容；建议先备份并优先同版本重装。
  - [Docker Compose down](https://docs.docker.com/reference/cli/docker/compose/down/) 默认保留命名卷，显式指定 -v 才删除项目命名卷。[Kubernetes PV](https://kubernetes.io/docs/concepts/storage/persistent-volumes/) 在释放声明后区分 Retain 和 Delete。建议借鉴显式保留策略，不引入编排系统。CloudCLI 上游扩展存储规则仍需按版本核实。
