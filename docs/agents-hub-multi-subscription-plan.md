# agents-hub 多官方订阅账号配置与切换方案

> 状态：调研与方案设计（未实施）。本文对照当前仓库代码与既有文档，给出可落地的账号快照/切换设计、接口、界面、分期、验收与回退方案。  
> 范围：`agents-hub` 托管的 `claude`、`codex`、`agy`、`cmdc` 四个 Agent 的**官方订阅账号**（OAuth / 账号登录态），不包含自定义 API Provider 本身的多 Key 池与请求路由。  
> 约束：遵循 KISS / YAGNI；不复制真实凭据；文中所有凭据、路径中的账号、URL 均为占位符。

---

## 1. 结论摘要

推荐方案：**在 agents-hub 内新增「官方订阅账号快照库 + 受控物化切换」**。

1. 账号快照存放在 agents-hub 私有状态目录（`{stateDir}`，由 `--volume {stateDir}` 传入），每个账号一个只有运行账号可读写的目录（目录 `0700`、文件 `0600`），仅收藏各 CLI 的**认证文件白名单**，不收藏 `settings.json` / `config.toml` / `providers.json` / `mcp.json` / 历史会话。
2. 新账号登录优先在**隔离暂存目录**完成（`claude` 用 `CLAUDE_CONFIG_DIR`，`codex` 用 `CODEX_HOME`；`agy` / `cmdc` 先做只读真机探测，不支持隔离时回退为“受控就地登录”流程），登录过程不污染当前生效账号。
3. 切换账号 = 在**该 Agent 没有生效 Provider** 的前提下，把快照白名单文件**原子替换**到 Agent 实际读取的规范路径及 CloudCLI/Paseo 镜像路径；复用现有 `providerMu` 锁、待提交恢复记录、文件指纹漂移检测、异步任务、审计与 `allowWrites` + `confirm` 写门禁。
4. 不修改 CloudCLI / Paseo / web-vscode / PTY 启动器的读取逻辑，不引入新进程环境变量指针，不新增数据库、keyring、加密库或第三方 Go 依赖。理由：现有多个启动入口各自持有 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / 固定 `/root` 路径与镜像逻辑，物化写入是唯一对四个 Agent、所有入口和未知 CLI 都一致的方案。
5. 将 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` 隔离目录机制**仅用于登录暂存**，不用于运行期切换；`CLAUDE_CONFIG_DIR` / `CODEX_HOME` 的“目录指针切换”收益不抵跨入口改造成本，详见第 4 节。

核心边界：一次只激活一个官方账号；不支持同一 Agent 同时并发使用多个账号；不自动代办 OAuth/设备码登录；不做跨 ProdForDev 节点自动同步。

---

## 2. 现状事实

### 2.1 已有能力（可直接复用）

| 能力 | 代码证据 | 对账号能力的意义 |
| :--- | :--- | :--- |
| 插件私有状态与原子 JSON 存储 | `plugins/agents-hub/internal/store/store.go:109-138`（临时文件 + rename、`0600`）、`store.go:272`（`provider-secrets.json` 分离） | 新增 `accounts.json` / `account-recovery.json` 沿用同一模式；凭据不进 `settings.json` |
| Provider 写入门禁与审计 | `plugins/agents-hub/internal/hub/server.go:129-135`、`server.go:228-240` | 新路由继承平台会话鉴权；写操作需 `allowWrites`、`confirm=true` 并记审计 |
| 配置路径安全校验 | `plugins/agents-hub/internal/hub/providers.go:1038-1058`（绝对路径、拒绝敏感文件名、拒绝符号链接穿越）、`provider/provider.go:657-683`（同目录临时文件 + `0600` + rename） | 账号物化沿用同一路径与原子写约束 |
| 事务式应用、待提交恢复记录、指纹漂移检测 | `providers.go:627-869`（激活事务）、`providers.go:990-1032`（`checkProviderRecovery`，对 `codex/auth.json`、`cmdc/auth.json` 外部改动直接阻断）、`store.go:274-304`（`provider-recovery.json`） | 账号切换可复用同一“先记录、后写入、失败回滚、pending 阻断”状态机 |
| 目标解析与 CloudCLI/Paseo 镜像 | `providers.go:1142-1246`（`resolveTargets` / `agentMirrorTargets`）、`providers.go:1248-1270`（Claude 状态文件位置） | 账号凭据也必须同步写入镜像目录，否则 CloudCLI/Paseo 仍读旧账号 |
| 异步任务、轮询、UI 模式 | `plugins/agents-hub/internal/hub/jobs.go`、`ui/index.html` 的 `waitForJob` / `runProviderJob`（约 1656-1691 行） | 账号切换以 `202 + jobId` 异步执行，UI 复用轮询逻辑 |
| Agent 配置目录约定 | `plugins/agents-hub/internal/hub/agents_mgr.go:51-105`、`provider/provider.go:73-93` | 四个 Agent 的默认配置路径已登记 |
| 启动器已有的多目录机制 | `plugins/_runtime/lib/cmdc-auth.js:219-252`（`CLAUDE_CONFIG_DIR` / `CODEX_HOME` 选择与 `.claude.json` 软链）、`plugins/cloudcli/lib/cloudcli.js:85-97`、`plugins/cloudcli/lib/agents.js:82,91`、`plugins/paseo/lib/paseo.js:114-125` | 说明运行期存在多个目录入口，切换必须覆盖主目录与镜像目录 |
| Command Code 启动包装 | `plugins/_runtime/lib/cmdc-auth.js:9,30-85`（固定 `AUTH_FILE=/root/.commandcode/auth.json`，`buildCmdcLaunchEnv` 默认把 `HOME` 指回 `/root`，Paseo 通过软链共享 `auth.json`） | `cmdc` 运行期仍会读规范路径；临时隔离登录需显式 `CMDC_PRESERVE_HOME=1` 并验证 |
| 现有官方订阅登录/切换文档与 UI 指引 | `docs/feature-guides/agents-official-subscription-and-provider-switching.md`、`ui/index.html:548-553, 1393-1485` | 新能力应更新/并入该指引，保持“先停用 Provider 再操作官方凭据”的既有铁律 |

### 2.2 现状缺口

- 每个 Agent 只有一份“当前生效”的官方登录态（规范路径上的单份文件），没有账号概念、账号列表、命名快照或切换接口。
- Provider 停用与漂移保护只区分“Provider 管理值”和“原生登录变更”，不感知多个官方账号之间的切换。
- 切换官方账号若直接覆盖凭据文件，和 Provider 的事务记录会互相踩踏；必须显式协调（见 5.6）。

### 2.3 部署与验收环境事实

- `agents-hub` 为 Go 原生常驻插件（`plugins/agents-hub/plugin.json`：`runtime=native`、`profile=Resident`、端口 `18084`、状态目录由 `--volume {stateDir}` 注入；`LWT_STATE_DIR` 默认 `<volumeDir>/state`，见 `src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs:82-104`）。
- 正式生产为 Alpine Native AOT 容器镜像；ProdForDev（`linuxwebtool-prodfordev`，`10.126.1.70:5272`）基于 Ubuntu 24.04 glibc（`Dockerfile.prodfordev` 头部）。因此实现只能使用 Go 标准库与 POSIX 文件权限，不依赖 glibc 专属能力、systemd、keyring 守护进程或额外系统包。
- 状态目录在 ProdForDev 上挂载于插件数据卷，不在共享的 `/data/lwt` 工作区；凭据快照不得写入共享工作区或 `/data/lwt/works`。
- 现有在线验收入口：`scripts/accept-live.ps1` 支持 `-Target ProdForDev -Node 70`；ProdForDev 支持插件热更新 `scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -HotUpdatePlugin agents-hub`（脚本第 221-243、642-797 行）。

---

## 3. 四类 CLI 凭据与配置文件位置

### 3.1 位置矩阵

| Agent | 默认配置目录 | 认证凭据（账号快照范围） | 非账号文件（不得被账号切换覆盖） | 目录覆盖机制 | 登录 / 状态 / 登出 | 运行期镜像入口 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **claude** | `/root/.claude/`（无 `CLAUDE_CONFIG_DIR` 时，`$HOME/.claude`） | `.credentials.json`（OAuth）；`.claude.json` 中的账号态字段（待真机确认，见 10.2） | `settings.json`（含 Provider 写入的 `env`）、项目/历史/MSK 等 | `CLAUDE_CONFIG_DIR`（仓内已验证：`cmdc-auth.js:87-126,219-239`；`cloudcli.js:91`） | `claude auth login --claudeai` / `claude auth status --json` / `claude auth logout` | `/root/.claude`（终端、web-vscode）；CloudCLI/Paseo：`<cloudcli>/home/.claude` |
| **codex** | `/root/.codex/` | `auth.json`（OAuth `tokens`；自定义 Provider 时还可能含 `OPENAI_API_KEY`） | `config.toml`（`model_providers.*`、默认模型等由 Provider 渲染） | `CODEX_HOME`（仓内已验证：`cmdc-auth.js:241-252`；`cloudcli.js:92`） | `codex login --device-auth`（无头首选）/ `codex login status` / `codex logout` | `/root/.codex`；CloudCLI/Paseo：`<cloudcli>/home/.codex` |
| **agy** | `/root/.gemini/antigravity-cli/`（及 Paseo/CloudCLI 工作台 HOME 下的同构目录） | `antigravity-oauth-token-unified`（文件型 Google OAuth token，JSON 对象；`-session` 为 0 字节锁文件不纳入） | `settings.json`（模型/权限/自定义模型）、`env.sh` 与 rc 引用块（Provider API Key 管理） | `HOME` / `XDG_CONFIG_HOME` 在当前版本已验证可隔离登录；无 D-Bus/keyring 时 token 走文件存储 | `agy login --no-browser` / `agy login --status` / `agy logout` | `/root/.gemini/antigravity-cli/`；CloudCLI 与 Paseo 各自 `<volume>/home/.gemini/antigravity-cli/`（Paseo 以自身 HOME 启动 agy） |
| **cmdc** | `/root/.commandcode/`（由 `$HOME/.commandcode` 解析） | `auth.json`（官方登录凭据；AgentHub 官方 Key 模式也写此文件） | `providers.json`（BYOK）、`settings.json`、`config.json`、`mcp.json` | 仓内未见专用配置目录变量；`cmdc-auth.js:25-42` 通过 `HOME` 解析，`CMDC_PRESERVE_HOME` 可阻止改回操作员 HOME；需验证 `HOME=<tmp>` 是否足够隔离登录 | `cmdc login`（必须真实 PTY）/ `cmdc status` / `cmdc logout`；BYOK：`cmdc providers` | `/root/.commandcode/auth.json`；Paseo 通过软链指向该文件（`cmdc-auth.js:74-85`） |

### 3.2 关键事实与推论区分

**已核实（代码/文档证据）**

- `claude` 与 `codex` 的目录环境变量已被现有运行时使用；CloudCLI 启动时显式注入两者（`cloudcli.js:85-97`），Paseo 复用 CloudCLI 目录（`paseo.js:114-125`），终端 PTY 与 web-vscode 使用 `/root` 配置目录。
- `cmdc` 包装器在启动原生 CLI 时读取固定 `/root/.commandcode/auth.json`；Paseo 通过软链共享该文件。
- 现有 Provider 代码已把 `codex/auth.json` 与 `cmdc/auth.json` 识别为原生认证文件并纳入漂移检测（`providers.go:965-970, 1000-1029`）。
- `agy` 的 `settings.json` 与 `env.sh` 由现有 Provider 渲染管理；真机已确认文件型 OAuth 凭据为 `~/.gemini/antigravity-cli/antigravity-oauth-token-unified`（见 3.3），`env.sh` / `GEMINI_API_KEY` 属 API Key 形态，不作为官方订阅快照。

**推断 / 必须先验证**

- `claude` 的 `.claude.json` 是否会在不同账号间残留账号标识（如账号信息字段），以及只替换 `.credentials.json` 是否足以让 `claude auth status --json` 与真实请求切换到新订阅账号。
- `codex` 只替换 `auth.json`、保留 `config.toml` 时，`codex login status` 与实际请求是否完全以新账号生效（尤其 `last_refresh` 等字段）。
- `agy` / `cmdc` 是否支持通过临时 `HOME`（以及必要的 `XDG_CONFIG_HOME` / `CMDC_PRESERVE_HOME`）隔离完成登录，且不改写 `/root` 下当前凭据。
- 各 CLI 在运行中进程是否会缓存旧凭据：预期切换后需新开终端/新会话，旧进程不保证即时刷新。

### 3.3 Phase 0 真机只读探测结论（2026-12-18，ProdForDev70）

探测方式：`scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -RemoteExec` 只读执行，仅采集版本、路径、权限、非敏感键名与退出码；未打印/未复制任何凭据内容，未重启容器，未触碰生产 5270。

**环境事实**：容器 `linuxwebtool-prodfordev`（Ubuntu 24.04，`uid=0(root)`，`HOME=/root`）。四个 CLI 均位于 `/root/.local/bin`（非登录 `docker exec sh` 的默认 `PATH` 不含该目录，由 `/root/.bashrc` 注入 `PATH`；`node` v22.24.0）。容器默认 `XDG_CONFIG_HOME=/data/lwt/sf_data/_xdg/config` 位于共享工作区，**不是**私有的 `/root` 路径（对 `agy` 隔离有直接影响，见下）。

**CLI 安装与版本**（`command -v` 与 `--version` 退出码 0）：

| CLI | 可执行路径 | 版本 |
| :--- | :--- | :--- |
| `claude` | `/root/.local/bin/claude`（软链到 `../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe`） | `2.1.348 (Claude Code)` |
| `codex` | `/root/.local/bin/codex`（软链到 `../lib/node_modules/@openai/codex/bin/codex.js`） | `codex-cli 0.178.0` |
| `cmdc` | `/root/.local/bin/cmdc`（软链到 `../lib/node_modules/command-code/dist/index.mjs`） | `1.96.2` |
| `agy` | `/root/.local/bin/agy` | `1.6.0` |

**隔离与当前凭据落点**（仅路径、权限、JSON 顶层/子层键名）：

| Agent | 隔离变量探测结果 | 当前规范路径状态（不打印内容） | `loginMode` 结论 | 快照白名单结论 |
| :--- | :--- | :--- | :--- | :--- |
| **claude** | `CLAUDE_CONFIG_DIR=<tmp>` 生效：`claude auth status --json` 退出码 1、`loggedIn=false`，仅在暂存目录生成 `.claude.json`（`600`）与 `backups/*`，`configDirectory` 指向暂存目录 | `/root/.claude/.credentials.json` 不存在；当前为 Provider API-Key 形态（`/root/.claude/settings.json` `600` 的 `env` 含 `ANTHROPIC_AUTH_TOKEN` 等键）；`/root/.claude/.claude.json` 是指向 `/root/.claude.json`（`600`）的软链；`/root/.claude.json` 顶层键未见 OAuth 账号字段（仅 `userID` / `machineID` / `projects` / `mcpServers` 等） | `isolated` | 仅 `.claude/.credentials.json`；`.claude.json` 默认排除（OAuth 双账号是否写入账号字段需操作员真实登录后补证） |
| **codex** | `CODEX_HOME=<tmp>` 生效：`codex login status` 退出码 1（`Not logged in`）；提示暂存目录位于系统 `/tmp` 时无法创建 helper 二进制别名，**暂存目录应放在插件 state 下而非 `/tmp`** | `/root/.codex/auth.json` 存在（`600`），顶层键仅 `['OPENAI_API_KEY']`（Provider API-Key 形态，无 OAuth `tokens`）；`/root/.codex/config.toml` `600` | `isolated` | 仅 `auth.json`；`config.toml` 排除 |
| **cmdc** | `HOME=<tmp>` 隔离生效（带或不带 `CMDC_PRESERVE_HOME=1` 均读取暂存 HOME）：`cmdc status` 退出码 1（`Not authenticated`），仅在暂存目录生成 `.commandcode/telemetry-install-id`（`644`），未触碰 `/root/.commandcode` | `/root/.commandcode/auth.json` 存在（`600`），顶层键仅 `['apiKey']`，`cmdc status` 显示已认证（Provider/Command Code Key 形态）；规范目录其余为 `providers.json`/`settings.json`/`config.json`/`mcp.json`/`history.jsonl`/`session-messages`/`cache`/`projects` 等非账号文件 | `isolated`（登录命令须带 `CMDC_PRESERVE_HOME=1 HOME=<staging>` 并占用真实 PTY；本次只读未执行交互式 `cmdc login`，仅验证 HOME 读取隔离） | 仅 `.commandcode/auth.json`（主路径与既有镜像/软链语义保持一致）；其余全部排除 |
| **agy** | `HOME=<tmp>` 隔离生效：`agy models` 在暂存 HOME 下完整生成 `$HOME/.gemini/antigravity-cli/` 与 `$HOME/.gemini/config/`，未改动 `/root`；`agy login --no-browser` / `login --status` 在暂存 HOME 下同样不写 `/root`。**附加约束**：插件密钥固定写入 `$XDG_CONFIG_HOME/antigravity/plugin-secrets.json`，容器默认 `XDG_CONFIG_HOME` 指向共享 `/data/lwt/sf_data/_xdg/config`，因此登录暂存必须同时覆盖 `XDG_CONFIG_HOME=<staging>/xdg`。Linux 无 D-Bus 会话时 token 走 file-based 存储 | **2026-12-18 复核**：`/root` 下无 token（`agy login --status` 退出码 1，`not signed in`）；Paseo 卷 HOME `/app/data/plugins_data/volumes/paseo/home/.gemini/antigravity-cli/` 存在 `antigravity-oauth-token-unified`（`600` 字节、`0600`，JSON 对象），该 HOME 下 `agy login --status` 为 Google OAuth 已登录；同目录 `antigravity-oauth-token-unified-session` 为 0 字节瞬态锁文件；CloudCLI 卷 HOME 无 token。验证方式仅列路径/权限/大小与顶层键名，未读取或输出凭据值 | `isolated`（`HOME=<staging> XDG_CONFIG_HOME=<staging>/xdg agy login --no-browser`） | 仅 `antigravity-oauth-token-unified`（位于 `$HOME/.gemini/antigravity-cli/`，HOME 覆盖终端、CloudCLI 与 Paseo 工作台卷）；明确排除 `antigravity-oauth-token-unified-session`、`settings.json`、`hooks.json`、`env.sh`、`$XDG_CONFIG_HOME/antigravity/plugin-secrets.json`、`$HOME/.gemini/config/*`、`conversations` / `log` / `cache` / `brain` / `builtin` / `presence` / `updater` / `crashes` |

**辅助推论**：

- 四类 CLI 在非登录 `docker exec` 中默认不可见，后续 `login-session` 命令与健康探测需显式使用 `/root/.local/bin` 绝对路径或注入 `PATH`。
- `agy` 的 `settings.json` 当前缺失（Provider 默认态下由启动逻辑/默认配置回退）；这不影响账号能力，但切换不得写入或覆盖 `settings.json`、`env.sh` 与 shell rc 引用块。
- 首次探测时四个 CLI 均非 OAuth 官方订阅登录态（`claude` / `codex` / `cmdc` 为 Provider API-Key 形态，`agy` 未登录）；后续复核发现 `agy` 在 Paseo 卷 HOME 已有文件型 Google OAuth token（见上表与 10.2），`/root` 仍为未登录。`claude` `.claude.json` 账号字段仍需操作员用两个 OAuth 账号复核（仅路径/键名，不记录值）。

---

## 4. 方案调研与对比

### 4.1 业界与工具方案

| 方案 | 机制 | 收益 | 复杂度 / 与 LWT 的冲突 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **CLI 原生多账号** | 依赖各 CLI 自带账号列表与切换命令 | 无需自管凭据 | 当前 `claude`/`codex`/`agy`/`cmdc` 均只提供单登录态（login/status/logout），未见通用多账号选择器；不能控制文件落点与镜像 | 不可依赖；仅复用其 `status`/`login` 命令 |
| **隔离目录 + 目录指针**（`CLAUDE_CONFIG_DIR` / `CODEX_HOME`，类似 `direnv` 的按环境切换） | 每个账号一个完整配置目录，切换时改环境变量或包装脚本指向 | 切换近乎零拷贝；天然隔离 | 必须改所有启动入口：PTY shell rc、CloudCLI、Paseo、web-vscode、DSH；会改变现有 `settings.json` 镜像与 `.claude.json` 软链语义；`agy`/`cmdc` 无已证实目录变量；已运行进程/守护进程需重启才生效 | **部分采用**：仅用于登录暂存；不用于运行期切换 |
| **规范路径符号链接切换** | 把 `/root/.claude` 等目录或认证文件改成指向账号目录的软链，切换时原子替换软链（`ln -sfn`） | 切换只需一次 rename | 现有安全校验明确拒绝符号链接穿越（`providers.go:1044-1051`）；Paseo 已有凭据软链，叠加软链后 realpath/防逃逸复杂；跨卷镜像（CloudCLI 卷）无法统一；外部工具可能写回真实文件造成漂移 | 拒绝 |
| **外部凭据代理**（aws-vault 式临时注入、direnv / envchain / 1Password CLI） | 把凭据保存在外部库，进程启动时注入环境变量或临时文件 | 进程级隔离、避免落盘 | 需要外部二进制/守护进程/keyring（Alpine 容器无桌面 keyring）；仅覆盖环境变量型凭据，无法捕获 OAuth 登录后 CLI 自己写出的多文件状态；CloudCLI/Paseo 长期守护进程与 PTY 不经过统一包装器；引入外部依赖不可离线可复现 | 拒绝作为底座；借鉴“命名 profile + 受控激活”的思路 |
| **加密 Vault**（复用 ai-gateway 的 AES-GCM `secrets.key`，或引入 KMS） | 快照密文存储 | 静态数据多一层保护 | 主密钥仍与密文同机/同卷（`plugins/ai-gateway/internal/store/vault.go:32-70` 的 `secrets.key`），对容器内 root 读取者不增加实质边界；需处理密钥轮换/丢失；现有 `provider-secrets.json` 已采用 `0600` 明文 | 首期不引入；沿用 `0600` + `0700` 同信任边界，后续可选 |
| **cc-switch 类桌面工具** | 桌面 GUI 维护 provider 预设并写 CLI 配置 | 交互成熟 | 既有调研已确认其无无头/服务端 API，Tauri/WebKitGTK 与 Alpine 生产镜像不兼容（`docs/agent-config-hub-plugin-feasibility-and-architecture-plan.md:48,168,491-505`）；与本插件已有 Provider 能力重叠 | 不嵌入；仅借鉴“按 Agent 分区的卡片列表 + 当前项高亮 + 切换”交互 |
| **LiteLLM / 网关路由** | 在 API 网关侧做上游 Key 池与负载均衡 | 适合 API Key 多租户 | 不解决官方订阅 OAuth 登录态落盘与 CLI 本地凭据读取 | 不属于本能力范围 |

### 4.2 现有基础设施复用性评估

| 现有模块 | 复用方式 | 评估 |
| :--- | :--- | :--- |
| `store`（原子 JSON、锁） | 新增 `accounts.json`、`account-recovery.json`；快照文件单独存放 | **直接复用模式**；不把凭据字节放进 `accounts.json` |
| `hub/providers.go` 的事务与漂移检测 | 抽出/复用路径检查、原子写、指纹、pending 恢复记录、按 Agent 的互斥锁 | **直接复用**；需让账号与 Provider 共用同一把 `providerMu` |
| `resolveTargets` / `agentMirrorTargets` | 账号使用独立的**凭据目标解析器**，复用 CloudCLI 卷探测与主/镜像目录规则 | 复用思路，但**不读取 `ProviderTargets` 覆盖**来重定向凭据路径，避免凭据被配置导向意外位置 |
| `jobs` / `audit` / `requireWrites` / `confirm` | 切换异步任务 + 审计动作记录 | 直接复用 |
| `ui/index.html` Provider 页面与 `runProviderJob` | 新增账号区、登录引导抽屉、切换/更新快照按钮 | 直接复用样式与任务轮询，避免新框架 |
| `ai-gateway` vault | AES-256-GCM 加密通道 Key，主密钥同目录 | 首期不复用（收益有限、增加密钥生命周期）；后续若全量凭据加密再统一考虑 |
| `cmdc-auth.js` 共享运行时 | 保持现状；仅在真机验证隔离登录命令时确认 `CMDC_PRESERVE_HOME` 行为 | 不改启动器；若验证发现需要，仅增加只读文档或（另行授权）小补丁 |

### 4.3 第三方 Go 库 / 依赖结论

- 不需要 TOML/JSON 第三方库：账号快照按字节原样复制认证文件，元数据用标准库 `encoding/json`；不解析、不重写 OAuth 凭据内容。
- 不需要文件锁库：与现有插件一致，采用单进程内 `sync.Mutex`（`providerMu`）；不引入 `golang.org/x/sys` 或 SQLite。
- 不需要 keyring/密钥管理库：容器无桌面会话，且与现有 `0600` 凭据文件处于同一信任边界。
- 结论：**零新增第三方依赖**，编译仍是纯标准库静态 ELF，兼容 Alpine（musl）与 Ubuntu（glibc）。

### 4.4 推荐与决策依据

采用 **D. 账号快照库 + 受控物化切换**，并仅把目录隔离用于**登录暂存**：

- 对四个 Agent 的所有启动入口行为一致；不依赖尚未证实的 `agy`/`cmdc` 目录覆盖变量。
- 可完全复用现有 Provider 的安全写入、事务恢复、漂移检测、审计和 UI 轮询设施，新增面小。
- 凭据只在插件私有状态目录与既有 CLI 规范位置之间存在受控副本；不扩大凭据可达面。
- 复杂度集中在“目标解析 + 白名单 + 事务”，均为可单元测试的纯 Go 逻辑；不引入外部依赖与跨镜像差异。

---

## 5. 推荐设计

### 5.1 目录布局与数据模型

```text
{stateDir}/
├── settings.json                 # 现有：Provider 配置；本方案不改 schema
├── provider-secrets.json         # 现有：Provider API Key（0600）
├── provider-recovery.json        # 现有：Provider 事务恢复
├── accounts.json                 # 新增：账号元数据（0600，原子写，不含凭据）
├── account-recovery.json         # 新增：账号切换事务恢复（0600，可能含原文件字节）
├── account-snapshots/            # 新增：0700
│   ├── claude/<accountId>/       # 0700
│   │   ├── manifest.json         # 0600：格式版本、文件清单、SHA-256、采集来源、时间
│   │   └── .credentials.json     # 0600：CLI 凭据原样字节
│   ├── codex/<accountId>/manifest.json + auth.json
│   ├── agy/<accountId>/...       # 待 Phase 0 确定白名单
│   └── cmdc/<accountId>/manifest.json + auth.json
└── account-staging/              # 新增：0700，仅登录暂存，成功后清除
    └── <agent>/<accountId>/...
```

`accounts.json`（只存非凭据元数据；应用层返回前只投影公开字段）：

```json
{
  "version": 1,
  "activeByAgent": { "claude": "personal", "codex": "work" },
  "accounts": [
    {
      "id": "personal",
      "agent": "claude",
      "label": "个人订阅",
      "createdAt": "2026-01-01T00:00:00Z",
      "updatedAt": "2026-01-01T00:00:00Z",
      "snapshotVersion": 1,
      "capturedFrom": "staging",
      "hasSnapshot": true
    }
  ]
}
```

- 账号 ID：`^[a-z0-9][a-z0-9_-]{0,31}$`，按 Agent 唯一；不允许 `/`、`..`、空白；标签仅用于展示。
- 内部字段（`targetFingerprints`：规范路径到应用后指纹的映射）只保存在服务端/私有文件或 `account-recovery.json`，**不进入列表接口与审计详情**。指纹是 SHA-256 十六进制串，不含凭据原文。
- 账号不保存邮箱、组织等身份信息；首期展示用户自定义标签，避免把 PII 扩散到 API/审计/日志。后续若增加只读“身份提示”，必须脱敏且单独评审。
- 快照目录与文件由服务端按白名单生成固定文件名，禁止把用户输入拼进文件路径；打开/写入前拒绝符号链接与越界路径。

### 5.2 快照白名单（只收认证文件）

| Agent | 快照文件（相对快照目录） | 明确排除 |
| :--- | :--- | :--- |
| **claude** | `.credentials.json`；`manifest.json`。待 Phase 0 真机验证后，如确认 `.claude.json` 中特定账号字段必须随账号切换，则只以“JSON 字段级合并快照”方式纳入，不整文件覆盖 | `settings.json`、整个 `.claude.json`、项目历史、MCP、Skills |
| **codex** | `auth.json`、`manifest.json` | `config.toml`（Provider 管理）、历史会话、日志 |
| **cmdc** | `auth.json`、`manifest.json` | `providers.json`（BYOK）、`settings.json`、`config.json`、`mcp.json`、技能 |
| **agy** | `antigravity-oauth-token-unified`、`manifest.json`（文件型 Google OAuth token；`-session` 0 字节锁文件与 API Key 形态的 `env.sh` 均排除） | `settings.json`、`hooks.json`、`env.sh`、`antigravity-oauth-token-unified-session`、`$XDG_CONFIG_HOME/antigravity/plugin-secrets.json`、`$HOME/.gemini/config/*`、`conversations` / `log` / `cache` / `brain` / `builtin` / `presence` / `updater` / `crashes`、`~/.bashrc` / `~/.profile` 引用块、技能 |

通用规则：

- 只接受普通文件；拒绝目录、符号链接、FIFO、设备文件和超限文件（建议单文件上限 1 MiB）。
- 采集时校验文件存在、非空；JSON 类认证文件校验为 JSON 对象，但**按原始字节保存**，不重新序列化，避免改写字段导致令牌失效。
- `manifest.json` 记录格式版本、文件相对名、字节长度、SHA-256、采集来源（`active` / `staging`）与时间；读取快照时校验哈希与目录边界。
- 登录暂存目录在采集成功后：同一文件系统内优先原子改名到快照目录；否则复制到临时目录后 rename；随后清理暂存。

### 5.3 物化目标（切换时写入的规范路径）

新增 `accountCredentialTargets(agent)`（独立于 `providerTargets` 覆盖）：

| Agent | 主路径（`$HOME` 由 `agentHomeDir()` 解析，通常 `/root`） | 镜像路径（检测到 CloudCLI / Paseo 卷时） | 说明 |
| :--- | :--- | :--- | :--- |
| **claude** | `$HOME/.claude/.credentials.json` | `<cloudcli>/home/.claude/.credentials.json`（如检测到 `home` 目录） | Paseo 复用 CloudCLI 的 `CLAUDE_CONFIG_DIR`；未配置 CloudCLI 时 Paseo/终端走 `$HOME/.claude` |
| **codex** | `$HOME/.codex/auth.json` | `<cloudcli>/home/.codex/auth.json` | `config.toml` 不动 |
| **cmdc** | `$HOME/.commandcode/auth.json` | `<cloudcli>/home/.commandcode/auth.json`（存在且为普通文件才镜像；若为指向主路径的软链则不写该路径，写主路径即可生效） | 保留 Paseo `linkUsageAuth` 的软链设计 |
| **agy** | `$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified` | `<cloudcli>/home/...` 与 `<paseo>/home/...` 下同名路径 | Paseo 以自身 HOME 启动 agy，必须同步 Paseo 卷；`settings.json` 由 Provider/默认策略管理，不由账号切换写入 |

补充：

- CloudCLI 卷探测沿用现有 `resolveCloudcliVolume` 规则（`settings.cloudcliVolume` → `LWT_VOLUME_CLOUDCLI` → 同级/上级 `cloudcli/home` 目录），避免两套探测分叉。
- Paseo 卷探测依次使用 `LWT_VOLUME_PASEO` → `LWT_VOLUMES_ROOT/paseo` → 插件卷同级 `paseo` → `/app/data/plugins_data/volumes/paseo`（均要求 `home` 目录存在），同时覆盖 Alpine 与 Ubuntu 容器布局。
- `capture(source=active)` 在 agy 上按“主路径 → CloudCLI 镜像 → Paseo 镜像”顺序查找文件型 OAuth token；若均不存在且发现 `env.sh` 含 `GEMINI_API_KEY`，返回 `409 ACCOUNT_NO_CREDENTIALS`（`credentialMode: "api-key"`）并明确提示 API Key 形态不支持官方订阅快照；否则返回 `credentialMode: "missing"` 与期望文件名。UI 在账号区展示 `credentialMode` 与白名单提示。
- 写入前对每个目标调用现有路径校验（绝对路径、拒绝符号链接穿越、拒绝保留文件名；认证文件白名单 `auth.json` / `.credentials.json` 显式放行，其余仍拒绝）。
- 单文件写入：在目标同目录创建临时文件（`O_EXCL`、`0600`），写入原字节，`Chmod(0600)`，`Rename` 覆盖；不改变父目录既有权限；新目录使用 `0700`。不依赖 umask。
- 写入后立即读取并比对快照哈希，确认落地；任何目标失败按第 5.5 节回滚。

### 5.4 登录、采集与“当前账号纳管”流程

**A. 当前登录纳管（`capture`，`source=active`）**

- 适用：用户已经有一个官方登录态，想把它保存为账号 A。
- 前置：该 Agent 无生效 Provider、无 pending 恢复记录。
- 读取主路径及已解析镜像路径中的当前认证文件（agy 依次检查主路径、CloudCLI、Paseo）→ 校验 → 原子写入快照；若该 Agent 尚无激活账号，则同时把 A 设为激活账号并记录当前目标指纹（不触碰文件）。若已有其他激活账号，要求先切换/更新，不允许把当前态偷偷归到另一个账号（返回 `409 ACCOUNT_ACTIVE_MISMATCH` 或明确提示）。

**B. 隔离登录新账号（`login-session` + `capture`，`source=staging`）**

- 适用于 `claude` / `codex`，以及 Phase 0 验证可行的 `agy` / `cmdc`。
- `POST /accounts/{id}/login-session` 创建 `account-staging/<agent>/<id>/`（`0700`），返回**不含任何凭据**的命令提示：

```text
# claude（占位路径）
CLAUDE_CONFIG_DIR='/app/data/plugins/agents-hub/state/account-staging/claude/work' \
  claude auth login --claudeai

# codex（占位路径）
CODEX_HOME='/app/data/plugins/agents-hub/state/account-staging/codex/work' \
  codex login --device-auth

# cmdc（Phase 0 已证实 HOME 隔离可行；必须真实 PTY）
CMDC_PRESERVE_HOME=1 HOME='/app/data/plugins/agents-hub/state/account-staging/cmdc/work' \
  /root/.local/bin/cmdc login

# agy（Phase 0 已证实 HOME 隔离可行；必须同时覆盖 XDG_CONFIG_HOME，避免写共享 XDG 目录）
HOME='/app/data/plugins/agents-hub/state/account-staging/agy/work' \
XDG_CONFIG_HOME='/app/data/plugins/agents-hub/state/account-staging/agy/xdg' \
  /root/.local/bin/agy login --no-browser
```

- 用户在 LWT 在线终端执行登录后，调用 `POST /accounts/{id}/capture`（`source=staging`）把暂存目录中的白名单文件原子收进快照；不触碰当前生效账号文件。
- 暂存目录不自动提升为激活账号；用户需再显式点击/调用 `switch`，符合“先保存、再切换”的确认语义。
- 登录会话有超时清理：新会话覆盖前/插件启动时清理超过 24 小时的 `account-staging` 残留目录（严格限定在暂存根下）。

**C. 受控就地登录（Phase 0 若证伪隔离能力）**

- 仅用于 `agy`（预计）或 `cmdc`（若 HOME 隔离失败）：
  1. 若当前有激活账号，提示用户先保存/更新当前快照；
  2. 校验无 Provider、无 pending；为当前规范凭据创建“回滚保护”（临时恢复记录）并清除当前激活号；
  3. 用户在终端按现有文档执行登录（`agy login --no-browser` / `cmdc login`）；
  4. 成功后 `capture source=active` 保存为新账号并设为激活；失败则提供从恢复记录还原旧凭据。
- 该流程会有短暂“无激活账号”窗口，UI 必须明确警示并要求新开终端；不能与 Provider 激活并行。

### 5.5 切换事务（`switch`）与原子性

`POST /accounts/{id}/switch` 以 `202 + jobId` 执行，持有与 Provider 相同的 `providerMu`：

1. 校验 `allowWrites`、`confirm=true`、账号存在、`agent` 合法、快照完整且 `manifest` 哈希校验通过。
2. 校验该 Agent：无生效 Provider（`activeByAgent[agent] == ""`）；无 Provider pending 恢复记录；无账号 pending 恢复记录；无同 Agent 在途任务。
3. 计算当前所有目标文件指纹：
   - 若该 Agent 已有激活账号且当前指纹 ≠ 上次记录的 `applied` 指纹 → `409 ACCOUNT_DRIFT`（除非显式 `force=true`）。
   - `force=true` 表示丢弃外部原生登录变更，以快照覆盖；审计记录 `force=true`，UI 需二次确认。
4. 读取所有目标文件原始字节（不存在视为 `nil`），先写 `account-recovery.json`：`{pending:true, agent, accountId, files:{path:{original, appliedBefore}}}`，持久化成功后才允许写入。
5. 逐目标原子写入快照字节（临时文件 `0600` + rename），并验证读取哈希等于快照哈希；按固定顺序（主路径 → 镜像路径）执行。
6. 任一步失败：立即用原字节恢复已写入目标；恢复成功则清除/还原 recovery 记录并返回失败；恢复失败保留 `pending=true` 并返回明确错误，后续所有账号/Provider 写操作对该 Agent 拒绝（需人工核对或调用恢复接口）。
7. 全部成功后：更新 `accounts.json` 的 `activeByAgent[agent]` 与该账号的 applied 指纹；清除该 Agent 的 pending recovery；审计 `account-switch`（仅记录 agent/id/目标路径数量/是否 force）。
8. 返回结果含 `paths`、`mirrors`、`warnings`（提示“新开终端/新会话生效”；运行中的进程不保证热加载）。

**原子性说明**：单个文件是原子替换（同目录 rename）；多目标（主目录 + CloudCLI 镜像）是事务级别的“先记录、逐写、失败回滚”，与现有 Provider 应用语义一致，不声称跨文件内核级原子。崩溃/重启后 `pending=true` 阻止进一步覆盖并提示核对/回滚。

### 5.6 与 Provider 切换及漂移保护的兼容性

统一规则表：

| 场景 | 行为 |
| :--- | :--- |
| 账号切换时该 Agent 有生效 Provider | 拒绝：`409 PROVIDER_ACTIVE`，提示先停用 Provider（与现有“官方订阅登录前先停用 Provider”铁律一致） |
| Provider 激活时账号切换在途 / pending 账号恢复 | 拒绝：`409 ACCOUNT_BUSY` / `RECOVERY_PENDING`（共用 `providerMu` 串行化） |
| 已激活账号 A，随后启用自定义 Provider | 允许，沿用现有行为：Provider 记录原始文件（含 `codex/auth.json`、`cmdc/auth.json`）并写入覆盖；`claude` 只改 `settings.json`，不改 `.credentials.json`；账号快照不受影响 |
| Provider 生效期间，运行时点切换账号 | 拒绝（同上 `PROVIDER_ACTIVE`），不能绕过 Provider 事务记录改 `auth.json` |
| Provider 停用 | 沿用 `checkProviderRecovery`：外部改动触发漂移阻断；正常恢复原文件（即账号 A 的认证文件），账号 A 继续有效，随后可切换账号 B |
| 账号 A 生效期间原生登录（`codex login` / `cmdc login` / `claude auth login`）改写文件 | 当前 CLI 使用新登录态；下次账号切换/采集因指纹不匹配返回 `409 ACCOUNT_DRIFT`，可“保存当前为 A 的新快照”（capture active）或 `force` 丢弃；与 Provider 激活期间的原生登录漂移阻断一致 |
| `.claude.json` 频繁被 Claude Code 改写 | 不纳入指纹与整文件快照（若 Phase 0 证实需同步账号字段，则只比对/合并指定字段，忽略其他波动字段） |
| 已有 Provider 旧版无恢复记录 / pending | 账号操作一律先检查并拒绝 pending；旧记录仍由原 Provider 流程处理，不自动归并 |

实现注意：

- 账号操作与 Provider 激活/停用/更新必须使用同一把互斥锁（现有 `providerMu`；可在实现时重命名为 `configMu` 但行为不变），并在锁内重新读取 `Settings()`，避免 TOCTOU。
- 账号不修改 `settings.json` 中 Provider 字段；`activeByAgent` 账号映射放在 `accounts.json`，避免与 Provider 的 `activeByAgent` 字段冲突（同名不同文件，语义分离）。
- 复用 `providerFingerprint` 逻辑；新增 `ACCOUNT_DRIFT` 等错误码不改变既有 Provider 错误码与响应结构，保持旧客户端兼容。
- 崩溃恢复：`account-recovery.json` 与 `provider-recovery.json` 互不覆盖；启动时若发现任一针对某 Agent 为 `pending=true`，该 Agent 的账号与 Provider 写接口均返回 `409 RECOVERY_PENDING`，UI 显示“需核对/回滚”。

### 5.7 权限与安全基线

- 目录/文件权限：`account-snapshots`、`account-staging`、各账号/暂存子目录 `0700`；`accounts.json`、`account-recovery.json`、`manifest.json`、所有快照/暂存凭据文件 `0600`。创建后显式 `Chmod`，不依赖 umask；临时文件创建即 `0600`，rename 前再次 `Chmod`。
- 不把快照目录放到 `/data/lwt` 共享挂载、仓库工作区或 world-readable 临时目录（如 `/tmp`）。只在目标文件同目录创建临时文件（沿用 `provider.WriteTarget`）。
- 接口、任务结果、审计、错误消息永不返回凭据内容；预览只返回目标路径、是否漂移、是否受 Provider 锁定、文件是否存在的布尔信息，不返回原文件内容。错误信息只包含路径与通用原因。
- 不记录邮箱/令牌；审计详情只包含 `accountId`、`agent`、`force`、目标数量。
- 拒绝符号链接与路径逃逸；账号 ID 正则校验；白名单固定文件；每次读取 snapshot 校验 manifest 哈希与文件路径必须位于 `account-snapshots/<agent>/<id>/` 内（`filepath.Rel` + `..` 拒绝）。
- 删除账号：仅允许删除非激活账号；删除时原子删除快照目录（先重命名到临时名再递归删除，或失败时报告），不触碰规范路径上的当前凭据。
- 运行账号与现有插件一致（容器 root），威胁模型与 `provider-secrets.json` 相同：同容器 root 可读；本方案不宣称防御同机 root/容器逃逸。

### 5.8 Alpine / Ubuntu 兼容性

- 纯 Go 标准库构建（`CGO_ENABLED=0` 静态 ELF）；不引入 `cgo`、libsecret、systemd、glibc 专属调用。
- 文件权限、原子 rename、`O_EXCL`、`Lstat`、目录 0700 在 Alpine（musl）与 Ubuntu（glibc）行为一致；路径均为绝对 POSIX 路径；忽略 Windows 开发环境的路径差异（单测用 `t.TempDir()`，在 Linux 容器运行）。
- 不依赖 `HOME` 之外的用户数据库信息；`agentHomeDir()` 在容器内解析 `/root`；ProdForDev `/root` 为持久化卷，Ubuntu 与 Alpine 产物布局相同。
- CloudCLI 卷发现逻辑保持与现有一致；若卷未挂载则只操作主目录，并在 `warnings` 中说明“未发现 CloudCLI 镜像目录，仅更新终端配置”。
- 跨卷写入不使用跨设备 rename：快照内原子改名/目标写入的临时文件均位于各自目录内；暂存到快照优先 rename，失败则同卷 staging 内复制后 rename。
- 多节点限制：ProdForDev 70/71 的插件状态卷各自独立，账号快照与激活状态**不会自动跨节点同步**；需要多节点一致时应显式使用现有配置同步流程或后续导出/导入（本期不做，见 5.9）。

### 5.9 非目标（YAGNI）

- 不实现 OAuth/设备码自动化登录、不代管浏览器回调。
- 不支持同一 Agent 同时运行多个账号、账号优先级/负载均衡、账号池轮询。
- 不管理 `opencode` / `dsh` / `gemini` 的官方订阅账号（首期只做四个指定 Agent）。
- 不修改 `settings.json` / `config.toml` / `providers.json` 的 Provider 语义；不把 Provider API Key 纳入“官方订阅账号”。
- 不做跨节点自动同步、云端备份、加密 vault、外部密钥服务集成。
- 不自动迁移用户现有登录态；仅在用户显式“保存当前为账号”时纳管。

---

## 6. API 契约

所有接口位于 agents-hub 插件根路径（沿用 Ingress 平台会话鉴权，等价现有 `/providers`）；所有写接口要求 `allowWrites=true` 且 `confirm=true`，沿用现有错误结构 `{"ok":false,"code":"...","error":"..."}`。除 `GET` 与 `preview` 外不返回任何凭据内容。

### 6.1 `GET /accounts`

返回账号列表、当前激活映射与各 Agent 能力/目标摘要（不含凭据与指纹）：

```json
{
  "ok": true,
  "activeByAgent": { "claude": "personal", "codex": "" },
  "accounts": [
    {
      "id": "personal",
      "agent": "claude",
      "label": "个人订阅",
      "active": true,
      "hasSnapshot": true,
      "updatedAt": "2026-01-01T00:00:00Z"
    }
  ],
  "agents": {
    "claude": {
      "loginMode": "isolated",
      "targets": ["/root/.claude/.credentials.json"],
      "providerActive": false,
      "recoveryPending": false
    }
  }
}
```

- `loginMode`：`isolated`（可用暂存目录）或 `in-place`（受控就地登录）。
- `targets` 仅路径；不返回文件内容、哈希或账号身份信息。
- 不存在的 Agent 不出现在 `agents` 中；`providerActive` 由当前 `activeByAgent` 派生。

### 6.2 `PUT /accounts/{id}`

创建或重命名/修改展示标签（不涉及凭据）：

```json
{ "agent": "claude", "label": "个人订阅", "confirm": true }
```

- `id` 必须符合正则；新建同 ID 返回 `409 ACCOUNT_EXISTS`；已存在则只更新 `label`，禁止更改 `agent`（`409 ACCOUNT_AGENT_IMMUTABLE`）。
- 返回 `200 {"ok":true,"account":{...}}`。

### 6.3 `DELETE /accounts/{id}?confirm=true`

- 仅允许删除非激活账号；激活中返回 `409 ACCOUNT_ACTIVE`；存在 `pending` 恢复记录时返回 `409 RECOVERY_PENDING`。
- 删除快照与元数据，不触碰规范路径凭据。

### 6.4 `POST /accounts/{id}/login-session`

请求：`{"confirm":true}`（`confirm` 用于确认创建暂存目录并提示用户终端操作）。

返回（示例占位路径，`isolated` 模式）：

```json
{
  "ok": true,
  "mode": "isolated",
  "stagingDir": "/app/data/plugins/agents-hub/state/account-staging/claude/work",
  "env": { "CLAUDE_CONFIG_DIR": "/app/data/plugins/agents-hub/state/account-staging/claude/work" },
  "command": "claude auth login --claudeai",
  "expectedFiles": [".credentials.json"]
}
```

- `in-place` 模式返回 `mode:"in-place"`、当前是否有激活账号、需要先更新的提示与既有登录命令；不会清空当前凭据（清理动作由 `switch`/受控流程显式确认）。
- 校验 `allowWrites`、账号存在、Agent 无生效 Provider（否则 `409 PROVIDER_ACTIVE`）、无 pending。
- 仅创建/重置 `account-staging/<agent>/<id>`（`0700`，清理旧内容），不写规范路径。

### 6.5 `POST /accounts/{id}/capture`

请求：

```json
{ "confirm": true, "source": "staging" }
```

`source` 取值：`staging`（从登录暂存采集）或 `active`（从当前规范路径采集）。

- 校验：目标 Agent 无生效 Provider、无 pending；`source=staging` 要求暂存文件存在且合法；`source=active` 若已有其他激活账号则返回 `409 ACCOUNT_ACTIVE_MISMATCH`（提示先更新当前账号或新增账号）。
- 写入快照（manifest + 白名单文件）原子化；`source=active` 且该 Agent 无激活账号时，同时将其设为激活并记录当前目标指纹（纳入基线，不修改文件）。
- 返回 `200 {"ok":true,"account":{...},"adopted":true|false}`；不返回凭据。

### 6.6 `POST /accounts/{id}/switch`

请求：

```json
{ "confirm": true, "force": false }
```

- `202 {"ok":true,"jobId":"..."}`；任务结果（`GET /jobs/{id}`）成功时 data：

```json
{
  "agent": "claude",
  "accountId": "personal",
  "paths": ["/root/.claude/.credentials.json", "..."],
  "warnings": ["请新开终端或新会话使登录态生效"]
}
```

- 前置错误（同步返回或任务失败需明确）：`400 NO_CONFIRM` / `CONFIRM_REQUIRED`；`403 READ_ONLY`；`404 ACCOUNT_NOT_FOUND`；`409 ACCOUNT_SNAPSHOT_MISSING`；`409 PROVIDER_ACTIVE`；`409 ACCOUNT_DRIFT`（响应含 `driftPaths`，不含内容）；`409 RECOVERY_PENDING`；`409 ACCOUNT_BUSY`。
- 切换成功后，若目标 Agent 的 CloudCLI 镜像目录存在，`paths` 同时列出主路径与镜像路径。
- 切换与 Provider 激活/停用/更新、`capture`、`delete` 等写操作在同一互斥锁内串行执行。

### 6.7 `POST /accounts/{id}/preview`（只读，建议首期提供）

- 返回目标路径列表、每个目标是否存在、是否与当前激活指纹漂移、是否被 Provider 锁定、镜像目录是否检出；不返回文件内容或哈希。
- 供 UI 在切换前展示确认信息，避免直接触发写任务。

### 6.8 `POST /accounts/recovery/rollback`（异常恢复）

请求：`{"agent":"claude","confirm":true}`。

- 仅当 `account-recovery.json` 中该 Agent `pending=true` 时可用：用保存的 `original` 字节恢复各目标（缺失则删除），成功后清除恢复记录与对应激活标记；失败保持 pending 并返回 `500 RECOVERY_FAILED`。
- 与 Provider 的 pending 记录互不覆盖；若 Provider 处于 pending，先按现有 Provider 运维流程处理。

### 6.9 审计事件

新增动作：`account-create`、`account-rename`、`account-capture`、`account-login-session`、`account-switch`、`account-delete`、`account-recovery-rollback`。详情只记录 Agent、账号 ID、目标数量、`source`、`force`、成功/失败原因摘要；禁止任何凭据字节、完整 HTTP 头或路径以外的敏感值。

---

## 7. UI 方案

入口保持现状：**Agent 配置中心 → 模型配置**（`#/plugins` 打开 agents-hub 后进入）。按 Agent 切换（Claude Code / Codex / Command Code / Antigravity）后，在现有 Provider 列表上方或并列新增「官方订阅账号」区，遵循 `docs/ui/standards/frontend-ui-and-interaction-handbook.md`。

1. **账号卡片列表**
   - 每个账号卡片展示：标签、`当前生效` 标记、快照状态（`已保存` / `未采集`）、最近更新时间、操作按钮：`设为当前`（切换）、`更新快照`（仅当前账号可用）、`删除`（非当前可用）。
   - 空态复用现有 `EmptyState` 风格文案：“暂无官方订阅账号，点击「+ 新增账号」保存当前登录或隔离登录新账号。”
   - 当该 Agent 有生效 Provider 时：所有切换/采集按钮禁用并显示提示“先停用当前 Provider 再切换官方订阅账号”；与现有 sub-login 指引逻辑一致。
   - 当 `recoveryPending` 时显示“配置需核对”警示条，提供“回滚到切换前”按钮（调用恢复接口）；禁用所有写按钮。

2. **新增/登录账号抽屉（移动端底部抽屉 + 桌面弹层）**
   - 第 1 步：输入账号 ID（可自动生成默认 slug）与标签；表单 `grid-cols-1 sm:grid-cols-2`，单层滚动。
   - 第 2 步：服务端返回登录命令与暂存路径；展示只读命令 + “复制命令”，提示打开 **LWT 在线终端（PTY）** 执行；`cmdc` 特别提示必须真实 PTY；`agy` 提示新开终端。命令中仅包含路径，不含凭据。
   - 第 3 步：用户点击“我已登录，保存账号” → 调 `capture(source=staging)`；失败显示明确原因（未检测到凭据文件等）；成功后展示账号卡片并询问是否立即设为当前。
   - `in-place` 模式（Phase 0 后确定的 Agent）：展示当前账号保护步骤、既有登录命令与“完成登录并保存为当前账号”确认；操作期间禁用切换与 Provider 应用。

3. **切换确认与漂移处理**
   - 点击 `设为当前`：先调 `preview`，弹确认框列出将更新的目标路径与镜像提示；确认后调用 `switch`，复用 `runProviderJob` / `waitForJob` 轮询任务终态，按钮显示 loading 状态（`setButtonBusy`）。
   - 返回 `ACCOUNT_DRIFT` 时：弹窗说明“当前凭据被外部登录或手动修改过”，提供两个明确动作：`保存当前为新快照`（更新当前账号 capture active）或 `丢弃外部变更并切换`（`force:true`，二次确认，红色警示）。
   - 切换成功后 Toast 提示“已切换账号，请新开终端/新会话”。

4. **既有“官方订阅登录与切换指引”联动**
   - 在现有 `#agent-sub-login-guide` 中补充账号切换说明与顺序：先停用 Provider → 新增/切换账号 → 新开终端；原有登录路径表补上“账号快照路径 `{stateDir}/account-snapshots/<agent>/<id>/`（仅服务端内部路径，UI 不展示凭据）”与产品名占位说明。
   - 保持现有“停用自定义 = 回官方订阅”的一键说明不变。

5. **移动端/桌面端要求**
   - 移动端顶部操作区沿用单行 `.panel.mobile-toolbar` + 折叠抽屉（`aria-expanded` / `aria-controls`）；账号卡片在窄屏纵向排列、按钮可点击区域符合 `--mobile-control-h` 令牌；空态、加载、忙碌、错误、确认状态齐备；不产生未捕获 `pageerror`；不手写 `!py-*`/`!h-*` 等覆写；新增加载逻辑遵守 `keepAlive` 与防重入约定。
   - 只使用现有原生 ESM/模板字符串与样式变量，不引入构建工具或新前端依赖。

---

## 8. 分期实施

### Phase 0：只读真机探测（ProdForDev70，不写业务代码）

目标：消除第 3/10 节的未验证项。

- 只读检查容器内 CLI 版本与可用命令：`claude --version`、`codex --version`、`cmdc --version`、`agy --version`（不打印任何凭据文件内容）。
- 在**隔离临时目录**运行 `claude auth status --json`（`CLAUDE_CONFIG_DIR=<tmp>`）与 `codex login status`（`CODEX_HOME=<tmp>`），确认不触碰当前规范文件；观察退出码与输出结构（输出中的邮箱仅本地查看，不写入报告/日志）。
- 用不落凭据的临时目录探测 `HOME=<tmp>` 对 `agy` / `cmdc` 的隔离能力（必要时 `CMDC_PRESERVE_HOME=1`）；需要登录时由操作员在授权终端完成，记录“登录后新增/改写的文件路径”（只记路径与权限，不记内容），确认 `agy` OAuth 凭据落点与 `cmdc` 是否仅使用 `HOME`。
- 确认真实登录态切换时 `claude` 是否依赖 `.claude.json` 中的账号字段：比较两个账号下非敏感字段名与 `claude auth status --json` 行为（不比较/不记录完整文件）。
- 产出：更新本文档“未验证项/白名单”章节，确定各 Agent `loginMode` 与 `agy` 认证文件白名单。退出标准：四类 Agent 的隔离/就地方案与目标路径均有真机证据。

### Phase 1：核心后端 + `claude` / `codex`

- 新增 `internal/account`（或 `hub` 内聚模块）：状态存储、白名单快照、路径校验、目标解析、事务切换、漂移检测、恢复记录。
- 路由接入 `server.go`，与 Provider 共用互斥锁；实现 `GET/PUT/DELETE /accounts`、`login-session`、`capture`、`switch`、`preview`、`recovery/rollback`。
- `claude` / `codex` 隔离登录命令与暂存采集、主+CloudCLI 镜像写入。
- 单元测试覆盖权限、回滚、漂移、Provider 互斥、审核不泄露凭据。
- 退出标准：临时目录测试全部通过；`go -C plugins/agents-hub test ./...` 通过；在 Dev/ProdForDev70 用真实账号 A + 合成/第二账号验证切换与回滚（见第 9 节）。

### Phase 2：`cmdc` / `agy` 与受控流程

- 依据 Phase 0 证据接入 `cmdc` / `agy`：
  - 若隔离可行：按统一暂存采集流程；
  - 若不可隔离：实现受控就地登录流程（保护当前账号、临时回滚记录、登录后采集）。
- 处理 `cmdc` Paseo 软链（写主路径即可，不破坏软链）、`agy` `env.sh` 不得进入快照。
- 补镜像目录与权限测试；更新既有官方订阅指引/排障文档与 UI 指引文案。
- 退出标准：四类 Agent 至少支持“保存当前登录 + 切换 + 漂移阻断/处理”；`agy`/`cmdc` 的真机行为记录在案。

### Phase 3：UI 完整化、验收与硬化

- 完成第 7 节移动端/桌面端 UI、错误态、任务轮询、漂移二次确认、恢复条。
- 在 ProdForDev70 完成第 9 节全量验收（含登录态生效、镜像生效、Provider 联动、漂移保护、权限扫描、凭据泄露检查）；补充 `scripts/acceptance-cases.json` 中 `ACC-*` 用例（实装阶段再改该文件）。
- 更新 `docs/feature-guides/agents-official-subscription-and-provider-switching.md` 与 UI 内置指引（同步更新代码时进行）。
- 退出标准：验收清单全部通过或明确记录“需要第二个真实账号”的阻塞项；无未捕获前端错误；插件热更新与回退演练通过。

---

## 9. 测试与 ProdForDev70 真机验收

### 9.1 自动化单元 / 集成测试（Go，临时目录 + 合成占位凭据）

测试使用仅含占位符的合成文件（如 `{"tokens":{"access_token":"synthetic-token"}}`、`{"claudeAiOauth":{"accessToken":"synthetic-token"}}`），不得使用真实凭据。

| 类别 | 用例 |
| :--- | :--- |
| 数据模型与权限 | `accounts.json` / manifest / 快照目录权限为 `0600`/`0700`；快照文件字节与源文件完全一致；拒绝符号链接、越界路径、非法 ID、超限文件、空文件和非法 JSON（适用时）；拒绝在快照目录放非白名单文件 |
| 采集与纳管 | `capture(source=active)` 在无激活账号时采纳并记录指纹、不修改文件；已有其他激活账号时拒绝；`capture(source=staging)` 成功后暂存清理、失败保留可重试；不同账号同名冲突 |
| 切换事务 | A→B 成功：主路径与 CloudCLI 镜像均为 B 的内容；B→A 恢复；同账号重复切换幂等；读取失败/目标写入失败/rename 失败触发回滚；设置保存失败触发回滚；模拟进程中断留下 `pending` 时后续操作返回 `409 RECOVERY_PENDING`；`recovery/rollback` 恢复原字节并清 pending |
| 漂移保护 | 激活 A 后外部改写目标文件 → `switch` 返回 `ACCOUNT_DRIFT`；`capture(active)` 可更新 A 快照；`force=true` 覆盖并审计；`.claude.json` 变化不触发漂移（按其不纳入指纹的设计） |
| Provider 兼容 | 有激活 Provider 时 `switch`/`login-session`/`capture` 返回 `409 PROVIDER_ACTIVE`；账号切换在途时 Provider 激活被串行化/拒绝；Provider 停用后账号 A 仍有效；Provider 激活期间原生登录仍触发既有 Provider 漂移阻断；账号 pending 与 Provider pending 互不覆盖且均阻断 |
| 安全与保密 | `GET /accounts`、`preview`、任务结果、审计、错误响应均不包含合成凭据的哨兵字符串；预览不返回原文件内容；删除激活账号被拒绝；暂存超时清理只发生在 staging 根内 |
| CloudCLI 镜像 | 构造临时 CloudCLI 卷：无卷时仅写主路径并告警；有卷时主/镜像同步写入并回滚；`cmdc` 镜像为指向主路径的软链时不替换软链 |
| 回归 | 现有 `go -C plugins/agents-hub test ./...` 全通过；既有 Provider 激活/停用/漂移/官方订阅测试不回归 |

建议验证命令：

```powershell
go -C plugins/agents-hub test ./...
go -C plugins/agents-hub vet ./...
node scripts/verify-ui-and-agent-contracts.mjs
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/token-lint.cjs
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 70 -DryRun
```

（前端门禁命令在实装 UI 后执行；本阶段仅调研不改 UI。）

### 9.2 ProdForDev70 真机验收

目标环境：`http://10.126.1.70:5272`，容器 `linuxwebtool-prodfordev`，配置 `env/.envprodfordev`，部署节点参数 `-ProdForDev -Node 70`。密码等凭据只从环境配置读取，不输出、不写入报告、不截图。

前置准备（操作员授权，全部在容器内完成，不打印文件内容）：

1. 备份受影响的规范配置目录与 agents-hub 状态：在容器内将 `/root/.claude`、`/root/.codex`、`/root/.commandcode`（按实际 Agent 调整）、`/root/.gemini/antigravity-cli` 及插件状态目录打包到仅 root 可读的备份目录（`chmod 700` / 文件 `600`），不放入共享工作区或仓库。记录备份路径后校验存在。
2. 部署/热更新：`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -HotUpdatePlugin agents-hub`（正式阶段；Phase 0 为只读不部署）。部署后检查健康接口和日志，不打印含凭据日志。
3. 浏览器登录 `http://10.126.1.70:5272/app/#/login`（账号 `admin`，密码读取 `WEB_ADMIN_PASSWORD`，不得输出），进入 `#/plugins` → agents-hub。

验收清单：

| 编号 | 验收点 | 通过标准与留证方式 |
| :--- | :--- | :--- |
| ACC-01 | 现有登录纳管 | 对已登录的 Agent 创建账号 A 并 `capture(active)`；快照权限 `700/600`；规范文件字节未变化（部署前后哈希对比由脚本内部断言，不输出内容） |
| ACC-02 | 隔离登录新账号 | 用 `login-session` 给出的命令在 LWT 在线终端登录第二个**已授权**官方账号 B；期间账号 A 的规范文件哈希不变；`capture(staging)` 成功；若无法提供第二个真实账号，记录为阻塞并用“同账号 A 重复采集 + 单元测试”补证，不伪造切换证据 |
| ACC-03 | 切换与生效 | 从 A 切到 B 后 `switch` 任务成功；`GET /accounts` 显示激活项更新；规范路径与 CloudCLI 镜像均写为 B；新开 PTY：`claude auth status --json` / `codex login status` / `cmdc status` / `agy login --status` 显示对应账号（输出只本地核对，不粘贴邮箱/令牌）；CloudCLI/Paseo 新会话可用 |
| ACC-04 | 切换回来与幂等 | B→A 成功恢复；重复切换当前账号不改变文件；`preview` 与 `switch` 报告一致 |
| ACC-05 | Provider 互斥 | 激活任一自定义 Provider 后，账号切换/采集/登录会话均被 UI 禁用且 API 返回 `409 PROVIDER_ACTIVE`；停用 Provider 后原账号可用，Provider 停用/漂移回归通过 |
| ACC-06 | 漂移保护 | 激活 A 后运行一次原生登录（或由测试在受控环境修改 `auth.json` 占位字段），再次切换返回 `409 ACCOUNT_DRIFT`；保存当前为 A 的快照后可正常切换；`force` 需明确二次确认且审计有记录 |
| ACC-07 | 中断/恢复 | 制造（或单测模拟）pending 恢复：接口返回 `409 RECOVERY_PENDING`，UI 警示；`recovery/rollback` 恢复原文件并清 pending；重启插件后状态一致 |
| ACC-08 | 权限与泄露 | `stat -c '%a %n'` 检查快照/元数据/恢复文件为 `600`、目录 `700`；用合成哨兵文件或 API 检查确认列表/预览/任务/审计/错误/浏览器 Console 无凭据泄露 |
| ACC-09 | UI 双端 | 桌面与窄屏（移动端）均无 `pageerror`；账号卡片、空态、按钮忙碌态、确认弹窗、漂移弹窗、恢复条、搜索/滚动行为正常；无布局突破逻辑视口 |
| ACC-10 | 回退演练 | 按第 11 节执行一次回退演练：恢复备份/旧插件后，原 CLI 登录态与 Provider 功能正常，漂移与恢复记录不阻塞使用 |

留证：`scripts/accept-live.ps1` 产物目录（脱敏 `report.md`/`report.json`）与人工核对的脱敏摘要；禁止保存真实凭据、账号邮箱、令牌或完整配置文件。

---

## 10. 风险与待验证项

### 10.1 风险与缓解

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| 多目标（主目录 + CloudCLI 镜像）部分写入失败 | 终端与 CloudCLI 读到不同账号 | 先写 pending 恢复记录；逐目标写入并校验；失败回滚；pending 阻断后续操作并支持恢复接口 |
| CLI 认证文件格式变化或新增文件 | 采集不完整、切换后仍显示旧账号 | 快照存原字节；Phase 0 实测各 CLI 版本；失败时明确报错而非静默成功；保留手工恢复路径 |
| `agy` / `cmdc` 隔离登录不可行 | 新账号无法隔离登录 | 退回受控就地登录流程；先保存当前快照与回滚保护；Phase 0 先验证再实施 |
| 切换时运行中进程缓存旧凭据 | 用户误以为即时生效 | 结果与 UI 明确提示新开终端/新会话；不宣称热切换已运行进程 |
| 外部原生登录与切换并发 | 令牌被覆盖或漂移 | `providerMu` 串行化；指纹检测；漂移时要求用户选择采集或 `force`；pending 阻断 |
| 快照目录权限随 umask/复制变化 | 凭据被同机其他用户读取 | 创建即 `0600`/显式 `Chmod`；测试断言权限；不落共享工作区 |
| 跨节点（70/71）不同步 | 两节点激活账号不一致 | 文档明确限制；不做自动同步；使用现有配置同步/运维流程另行处理 |
| 删除/回退误伤当前凭据 | CLI 登出 | 禁止删除激活账号；回退前强制备份；恢复接口只针对 pending 的原字节 |

### 10.2 待验证清单（Phase 0 探测进展，2026-12-18）

> Phase 0 真机只读结论详见 3.3；以下 `[x]` 为已由真机证据关闭，`[~]` 为隔离/路径已证实但真实 OAuth 登录形态仍需操作员补证。

- [~] `claude`：`CLAUDE_CONFIG_DIR` 隔离已验证（暂存目录生成 `.claude.json`，`auth status --json` 退出码 1、`loggedIn=false`，不触碰 `/root/.claude`）。当前为 Provider API-Key 形态（无 `.credentials.json`）；仅替换 `.credentials.json` 是否足以切换订阅账号、`.claude.json` 是否含必须随账号切换的字段需操作员用两个真实 OAuth 账号复核（当前 `.claude.json` 顶层键无 OAuth 字段）。CloudCLI 镜像目录是否也需要 `.credentials.json`（预期是）。
- [~] `codex`：`CODEX_HOME` 隔离已验证（`codex login status` 退出码 1、`Not logged in`；暂存目录勿用 `/tmp` 以避免 helper 别名告警）。当前 `auth.json` 仅含 `OPENAI_API_KEY`（Provider 形态）；仅替换 `auth.json` 且保留 `config.toml` 时 OAuth 认证是否完全生效、Paseo/CloudCLI 镜像行为需真实 OAuth 登录复核。
- [x] `agy`：`HOME` 隔离已验证（`agy models` 仅在暂存 HOME 生成 `.gemini/antigravity-cli` 与 `.gemini/config`）；插件密钥落于 `$XDG_CONFIG_HOME/antigravity/plugin-secrets.json`（默认 XDG 在共享工作区，暂存必须同时覆盖 `XDG_CONFIG_HOME`）；无 D-Bus 时 token 走 file-based 存储。**文件型 OAuth token 已锁定为 `~/.gemini/antigravity-cli/antigravity-oauth-token-unified`**（ProdForDev70 Paseo 卷 HOME 实测 `600` 字节、`0600`，JSON 对象；`-session` 为 0 字节锁文件；`env.sh`/`GEMINI_API_KEY` 为 API Key 形态不支持快照）。已实现主路径 + CloudCLI + Paseo 镜像目标解析、`credentialMode` 检测与 UI 提示；跨账号真实切换的在线验收待后续执行。
- [x] `cmdc`：`HOME=<tmp>`（带或不带 `CMDC_PRESERVE_HOME=1`）隔离已验证，`cmdc status` 读取暂存 HOME 且只写 `telemetry-install-id`；规范凭据路径 `/root/.commandcode/auth.json`（`600`）为唯一白名单文件。交互式 `CMDC_PRESERVE_HOME=1 HOME=<staging> cmdc login` 的真实 PTY 写入待 Phase 2 真机验收复核；`COMMAND_CODE_API_KEY` 环境变量优先级需在生效判定中显式排查。
- [x] 现网 ProdForDev70 四个 CLI 均已安装于 `/root/.local/bin`：`claude 2.1.348`、`codex-cli 0.178.0`、`cmdc 1.96.2`、`agy 1.6.0`（非登录 `docker exec` 的 PATH 不含该目录，登录会话命令与探测需使用绝对路径或注入 PATH）；未安装 Agent 的 UI 提示“未安装”规则保留。
- [ ] CloudCLI 卷存在时 `login-session`/`switch` 对镜像目录的实际文件权限与所有权（不改变既有文件 uid/gid 策略）。

---

## 11. 回退方案

### 11.1 上线前保护

- 备份 agents-hub 状态目录（`settings.json`、`provider-secrets.json`、`provider-recovery.json`，若有 `accounts.json`/`account-recovery.json` 一并备份）与将受影响的规范配置目录；备份文件仅 root 可读（目录 `700`，文件 `600`），存放于私有卷/`/root` 下，不进入仓库、`/data/lwt/works` 或在线验收报告。
- 备份前确认没有在途 Provider/账号任务（`GET /jobs` 与 `/accounts` 无 pending/运行中）。
- 记录当前各 Agent 登录态可用性（只记录“可登录/不可登录”与账号标签，不记录凭据与邮箱）。

### 11.2 运行时回退（功能异常但版本未回滚）

1. 停止新的账号写操作（在 UI 关闭或暂不操作；必要时通过 `PUT /config` 关闭 `allowWrites`）。
2. 若 `account-recovery.json` 存在 `pending=true`：调用 `POST /accounts/recovery/rollback`（或按记录手工恢复原字节，文件缺失则删除）并核对 CLI 登录状态。
3. 若已切换到错误账号：切回之前已验证的账号快照；若快照缺失或损坏，用上线前备份恢复规范路径文件（主目录、CloudCLI 镜像与 agy 的 Paseo 镜像），再重启/新开终端核验。
4. 不再使用的账号通过 `DELETE /accounts/{id}` 清理（先切离激活），或直接删除整个 `account-snapshots` 与 `accounts.json`（仅在确认当前规范凭据已备份/可用后）。

### 11.3 版本回退

- 数据兼容：本方案不修改 `settings.json` 与现有 Provider 存储结构；旧版本 agents-hub 会忽略 `accounts.json`、`account-recovery.json`、`account-snapshots/`、`account-staging/`，因此可直接回退插件二进制/镜像而无需先清状态。
- ProdForDev70 插件回退：先将 `{stateDir}` 与规范配置备份到安全位置，再使用既有发布/回滚流程恢复上一稳定镜像或旧版插件产物（例如 `scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -Rollback` 回滚镜像，或重新热更新上一版本的 agents-hub 插件二进制）；回退前确认无 pending 记录，避免旧版本忽略 pending 后继续覆盖。
- 整版本回退后核验：终端与 CloudCLI/Paseo 的官方登录态正常；Provider 激活/停用、原生登录漂移保护和现有验收脚本通过；新状态目录保留但不再被旧版本读写。

### 11.4 回退限制

- 若用户已用新版本保存了唯一一份快照并随后清除了规范路径凭据（例如删除账号时本方案禁止删除激活账号，但运维手工删除可能发生），必须使用上线前备份或重新登录官方账号恢复，无法从代码回退本身还原凭据。
- 已运行中的 CLI 进程可能持有旧会话，回退后同样需要新开终端验证。
