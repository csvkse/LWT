# Agent 配置中心插件（.agents 统一管理）可行性与架构方案

> **文档定位**：评估在 LinuxWebTool (LWT) 插件体系内新增「Agent 配置中心」——以 `~/.agents` 为单一事实来源，统一管理 Claude Code / Codex / OpenCode（及 CloudCLI 内托管实例）的 Provider 配置、Skills、全局提示词与 Agent 定义——的可行性、边界与落地方案。
> **调研日期**：2026-12-13
> **调研方式**：只读核实 `~/.agents` 仓库、本机各 Agent 配置目录、CloudCLI 源码中的 Skill 发现逻辑、LWT 现有 Files / RemoteHost / Schedule / Plugin 基础设施，以及生产与开发容器的真实能力。未修改任何业务源码，未读取任何凭据明文写入文档。
> **关联文档**：[11. 运行时自准备与外部服务集成](plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md)、[CloudCLI 插件方案](cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md)

---

## 1. 结论摘要

| 维度 | 结论 |
| :--- | :--- |
| 是否可行 | ✅ 可行。三个 Agent 的 Skill 搜索路径**已经天然收敛到 `~/.agents/skills`**，本机也已用符号链接实现该模型；缺的只是「管理面」与「一致性保障」 |
| 是否应在 LWT 内做 | ✅ 应做。管理面需要 24×7 在线、可从手机/浏览器访问、能定时巡检、能复用现有 SSH/文件/审计能力——LWT 已具备全部前置设施 |
| 与 cc-switch 的关系 | ⚠️ 互补而非替代。cc-switch 是 **Rust/Tauri 桌面 GUI**（MIT，16 万星），lane 是「切换 provider 并写各 CLI 配置文件」；它没有服务端 API、不解决多机/多容器一致性与 Git 治理 |
| 推荐形态 | `Resident` + **Go 静态二进制**（与 `mcp-bridge`/`lxc-manager`/`panorama-360` 一致），桥接式：`plugin.json` + 单二进制 + 原生 ESM 控制台 |
| 一期范围 | Skills 清单与体检、全局提示词分发、**密钥泄露门禁**、Git 同步、CloudCLI 实例对齐 |
| 明确不做 | 不实现 provider 请求转发/协议转换（那是 LiteLLM/acpx 的 lane）；不做 GUI 级 provider 一键切换 UI；不管理会话历史 |

### 1.1 必须先处理的事（与插件无关）

调研中发现 **`~/.agents` Git 仓库中跟踪了明文凭据**：

- `.claude/settings.json`（已跟踪，最近提交 `b9c8a85`）内含 `ANTHROPIC_AUTH_TOKEN`、`GITHUB_PERSONAL_ACCESS_TOKEN`、`MINIMAX_API_KEY`、`SKILLSMP_API_KEY`、`WEREAD_API_KEY`、`BAIDU_API_KEY` 等**明文**值。
- `.claude/.credentials.json` 也被跟踪（提交 `351938cd`），且 `.gitignore` 未忽略它。
- 远端为自建 Git（`ssh://10.126.126.200:30022/hlr/agents.git`），只要能访问该端口即可取得这些密钥。

本文档不复制任何密钥值。**无论是否实施本插件，都应立即轮换上述密钥、从历史中清除并使用注入式凭据。** 本插件的第一项功能即为此类泄露的自动化门禁（§6.4）。

---

## 2. 事实核查基线（Fact / Inference / Unverified）

### 2.1 已核实事实

| 项 | 实测证据 |
| :--- | :--- |
| `~/.agents` 是 Git 仓库 | `git remote` → `ssh://10.126.126.200:30022/hlr/agents.git`，分支 `master`；`.git` 81 MB；跟踪 2442 个文件；工作区存在未提交修改（`skills/agent-orchestration/**` 10 个文件） |
| 仓库组成 | `skillsArchived` 1808、`skills` 333、`novel` 95、`knowledge` 62、`wiki` 49、`agents` 25、`archived` 18、`docs` 14、`.claude` 11、`.opencode` 6、`.omo` 3 |
| Skills 现状 | `skills/` 下 52 个条目（42 个真实目录 + 12 个符号链接），51 个含 `SKILL.md`；`skillsArchived/` 273 条 |
| Skills 缺陷 | `ReferenceRAG/SKILL.md` 带 UTF-8 BOM（`ef bb bf`）且 `name` 用大写；存在大小写重复 `skills-agents-sync` 与 `skills-agentsSync`；`ReferenceRAG` 与 `skills-agentsSync` 目录名含大写 |
| 跨 Agent 链接已存在 | `~/.claude/Skills` → `~/.agents/skills`；`~/.codex/skills` → `~/.agents/skills`；`~/.codex/skillsArchived` → `~/.agents/skillsArchived` |
| 提示词文件已分叉 | `~/.claude/CLAUDE.md` 与 `~/.codex/AGENTS.md` **字节完全相同**（13549 B，sha256 前缀 `b39f9e8af96b`，人工同步的痕迹）；`~/.agents/CLAUDE.md`（4273 B）与 `~/.agents/.opencode/AGENTS.md`（4262 B）不同；`.agents/.opencode/CLAUDE.md` 为 1116 B |
| CloudCLI 的 Skill 发现路径（源码核实） | **Codex**：`<ws>/.agents/skills`、`<ws>/../.agents/skills`、`<repoRoot>/.agents/skills`、`~/.agents/skills`、`~/.codex/skills`、`/etc/codex/skills`；**Claude**：`~/.claude/skills`、`<ws>/.claude/skills`、插件 skills；**OpenCode**：项目级 `.opencode/skills`、`.claude/skills`、`.agents/skills`，用户级 `~/.config/opencode/skills`、`~/.claude/skills`、`~/.agents/skills` |
| 三者的交集 | `~/.agents/skills` 同时被三者读取（OpenCode 注释明确写「intentionally reads Claude and Agents skill folders so users can reuse the same skill libraries」） |
| CloudCLI 提供 Skill 管理 API | `GET/POST /api/providers/:provider/skills`、`DELETE /api/providers/:provider/skills/:directoryName`；内部按 provider 分别落盘到各自的 skills 目录 |
| cc-switch 性质 | `farion1231/cc-switch`，Rust + Tauri 2 桌面应用，MIT，12 个工具支持；核心能力为 provider 预设切换、MCP/Skills/Prompts 集中管理、本地路由与聚合。**仓库与 README 未描述服务端/无头 API** |
| LWT 文件能力 | `FilesController`：`target=container|host|docker:<id>`，`HostPiercingFileSystemAdapter` 通过 `/proc/1/root` 穿透宿主；支持 List/Read/Write/Mkdir/Rename/Delete/Upload/Download |
| LWT 远程主机能力 | `RemoteHostsController`：SSH 终端、`Files`/`Files/Content`/`Files/Action`(mkdir/delete/rename/copy/move)/`Upload`/`Download`，受 `SecurityTargetDomain.RemoteFile` 策略管控，操作写审计日志 |
| LWT 定时能力 | `SchedulesController` + Quartz `WithCronSchedule`（`ScheduleManager`），支持启停与 `RunNow` |
| LWT 插件能力 | `Resident` + `network.mode=port` + `ingress(auth=platform_session)` + KV 存储 + `ui/` Assets Webview + 自定义动作（**30 秒** `PluginResiliencePipeline` 超时） |
| 生产容器真实能力 | `linuxwebtool`：root，`--privileged --pid=host`；**无 git、无 python3、无 curl**；有 `tar`/`unzip`/`wget`/`ssh`/`nsenter`/`apk`/`libstdc++`；`/lwt` 以 `rshared` 挂载；`nc` 可达 Git 服务器 `10.126.126.200:30022` |
| 开发容器真实能力 | `linuxwebtool-dev`：有 git 2.39.5、python3 3.14、node；**无 curl**；`/lwt` 只挂共享源；可达 Git 服务器 |
| 本机（Windows） | 仅有 SSH **客户端**（`C:\Windows\System32\OpenSSH\ssh.exe`、Git 自带），**未安装 sshd**；`ssh-agent` 为 Disabled；`.agents` 工作区有未提交改动 |
| LWT 插件加载路径 | `PluginManager._pluginsRoot = <contentRoot>/data/plugins`；模板从 `/app/plugins` 或仓库 `plugins/` 自动播种（仅当目标缺失时复制），**已存在的插件目录不会自动覆盖** |
| 部署可预编译 Go | `deploy-remote.ps1` 对 Go 插件执行 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build`，并有 ELF 校验与原子替换 |

### 2.2 关键推断（有代码/环境证据，未端到端跑通）

1. `.agents/skills` 作为唯一源 + 各 Agent 目录软链，是当前**已被三款工具共同接受**的模型；把它搬到 Linux 侧只是「同一模型的服务器化」，不引入新协议。
2. 生产镜像虽无 git，但 LWT 进程本身是 root + privileged，插件子进程继承该能力，可通过 `/proc/1/root` 或 `nsenter` 读写宿主路径；因此「宿主侧 `.agents`」与「容器内副本」两种落点都可行。
3. `.claude/CLAUDE.md` 与 `.codex/AGENTS.md` 字节相同说明目前靠人工复制维持一致，缺乏机制约束——这是本插件最直接的价值点之一，也是「漂移」风险的实锤。
4. 因为 `PluginResiliencePipeline` 有 30 秒硬超时，任何 `git pull/push`、批量 fan-out、跨机同步都必须走「异步任务 + 轮询」，与 CloudCLI 插件结论一致。

### 2.3 待验证项

- 生产容器内 `apk add git` 是否被允许/可持久（重启后丢失）——决定「容器内 git」还是「宿主 git + 文件同步」。
- CloudCLI 内 `~/.claude` 指向插件数据卷（`plugins_data/volumes/cloudcli/home/.claude`），与宿主 `~/.agents` 不是同一份；需要明确「谁是源、谁是派生物」。
- EasyTier 网络下 Windows 主机的可达性（当前无 sshd，只能由主机主动拉取，或改为推送到 Git 由主机侧 `skills-agents-sync` 拉取）。
- Git 仓库历史中的凭据是否已被第三方镜像/缓存——需要独立评估，不在本方案范围。

---

## 3. 需求边界

### 3.1 目标（一期）

| 编号 | 目标 |
| :--- | :--- |
| G1 | **单一事实来源**：`~/.agents` 为 Skills / 全局提示词 / Agent 定义的唯一源，其余位置均为派生物 |
| G2 | **清单与体检**：列出全部 Skills（名称、描述、来源、哈希、启用状态），检测 BOM、大小写重复、`name`/`description` 缺失、`SKILL.md`/`skill.md` 混用、断链符号链接 |
| G3 | **提示词分发**：一份主提示词，按 Agent 生成 `CLAUDE.md` / `AGENTS.md`，带哈希与漂移检测 |
| G4 | **密钥门禁**：扫描 `.agents` 工作区与暂存区（复用 `.githooks/security-gate.cjs` 思路），阻断含凭据的文件被提交 |
| G5 | **Git 同步**：状态/预览/拉取/提交/推送（预览优先，显式确认才写），复用现有 `skills-agents-sync` 的语义 |
| G6 | **CloudCLI 对齐**：把 CloudCLI 数据卷内的 skills / 提示词与本中心对齐（生成而非双向同步） |
| G7 | **可审计**：所有写操作落 `IOperationLogger` 同类审计记录（插件自持 SQLite） |

### 3.2 非目标（一期）

- Provider 切换、API 协议转换、请求路由/聚合/故障转移 —— 属于 LiteLLM / acpx / cc-switch 的 lane。
- 会话历史浏览与恢复。
- 双向实时文件同步（fsnotify 级）。
- 在 Windows 主机上安装/启动服务（当前无 sshd）。
- 管理 `~/.claude/.credentials.json` 等凭据文件内容（只做「是否泄露」判定，不读写明文）。

### 3.3 约束

| 约束 | 影响 |
| :--- | :--- |
| 生产容器无 git / python3 | 插件二进制必须是静态 Go；git 操作要么用宿主 git（经 `/proc/1/root`），要么 `go-git` 纯 Go 实现 |
| 自定义动作 30 秒超时 | `git push`、批量 fan-out 必须异步 |
| `PluginManager` 只播种缺失目录 | 插件升级不能依赖「覆盖写入」，需自管版本与迁移 |
| LWT 保留路由 | `/api`、`/app`、`/assets`、`/terminal` 不可被插件 Ingress 占用 |
| 宿主 iframe 无 `allow-popups` | 控制台内的外链必须自建内嵌工作区（与 cloudcli 一致） |
| 文件系统权限 | 生产为 root + privileged，写宿主路径可行但风险高，需白名单 |
| 凭据纪律 | 严禁把任何明文密钥写入 `plugin.json`、日志、API 响应、Git |
| 三方 Skill 路径语义已固定 | 插件只能「适配」这些路径，不能改 Agent 行为 |

---

## 4. 现状与差距分析

### 4.1 已有的能力拼图

```mermaid
graph LR
    subgraph Host["宿主侧（现有）"]
        A[".agents (Git 仓库)"]
        B["~/.claude/Skills → .agents/skills"]
        C["~/.codex/skills → .agents/skills"]
        D["~/.claude/CLAUDE.md"]
        E["~/.codex/AGENTS.md"]
    end
    subgraph Container["LWT 容器（现有）"]
        F["Files: target=host 穿透"]
        G["RemoteHosts: SSH 文件 CRUD"]
        H["Schedules: Quartz cron"]
        I["Plugins: Resident + Port + KV + UI"]
    end
    subgraph CloudCLI["CloudCLI 数据卷（本项目已建）"]
        J["home/.claude"]
        K["home/.codex"]
        L["workspaces"]
    end
    A --> B
    A --> C
    D -.人工同步.-> E
    I --> F
    I --> G
    I --> H
    I --> J
    I --> K
```

**拼图齐全，缺的是「编排 + 一致性 + 门禁」这一层。**

### 4.2 差距（Gap）

| 差距 | 现状 | 本插件补什么 |
| :--- | :--- | :--- |
| 提示词多份且靠人工 | `CLAUDE.md` 与 `AGENTS.md` 字节相同但无机制保证 | 单源生成 + 漂移检测 |
| Skills 元数据不合格 | BOM、大写名、大小写重复 | 体检 + 规范化（预览后应用） |
| 仓库内有明文凭据 | `.claude/settings.json` 被跟踪 | 提交门禁 + 泄露报告 |
| CloudCLI 内实例独立 | 数据卷内 `home/.claude` 与宿主不同源 | 对齐任务（生成/覆盖，可预览） |
| 无可视化管理 | 依赖终端与脚本 | Web 控制台 + 定时巡检 |
| 无审计 | 脚本无留痕 | 操作日志 + 变更 diff |

---

## 5. 方案比较

| 方案 | 形态 | 复用 | 复杂度 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **A. Resident + Go 桥接（推荐）** | 单静态二进制，端口 + ingress，自带控制台 | 插件平台全套 + Files/RemoteHost 能力 + 定时 | 中 | ✅ 一期落点 |
| B. OneShot + 脚本 + 前端 | 无守护进程，靠手动/定时触发动作 | 插件平台 | 低 | ⚠️ 无实时状态、无长任务、每次全量扫描；仅可作降级形态 |
| C. 纯前端 + 现有 Files API | 控制台直接调 `/api/Files?target=host` | Files 能力 | 低 | ❌ 无法做原子 fan-out、无锁、无审计、跨机不可用 |
| D. 包装 cc-switch | 调用桌面程序 | — | 中 | ❌ Tauri GUI 无无头 API；Linux 需 WebKitGTK 2.35+，与 Alpine 冲突 |
| E. 改造 CloudCLI 插件内置 | 并入 cloudcli | CloudCLI 现有桥接 | 中 | ❌ 耦合；CloudCLI 是「消费方」而非「管理方」，且其生命周期绑定第三方版本 |
| F. 独立服务（容器外） | 新容器/宿主守护 | — | 高 | ❌ 与「不加容器依赖」原则冲突 |

**推荐 A。** 若只想要「体检 + 一次性同步」，可先按 B 交付，但推荐直接按 A 起步——控制台与异步任务是一次性成本。

---

## 6. 推荐架构

### 6.1 组件图

```mermaid
graph TD
    subgraph Browser["浏览器 / 手机"]
        UI["控制台 ui/index.html"]
    end

    subgraph LWT["LWT WebHost"]
        ING["Plugin Ingress (platform_session)"]
        SUP["Resident 监护 + PortManager + 日志环"]
        SCH["Schedules (Quartz)"]
        OPL["操作审计"]
    end

    subgraph Hub["agents-hub 插件 (Go, 127.0.0.1:PORT)"]
        API["HTTP 路由 + 鉴权"]
        INV["Inventory (skills/prompts/profiles)"]
        LINT["Lint (BOM/大小写/缺字段/断链)"]
        MATE["Materializer (单源 → 派生)"]
        GIT["Git 适配器 (native | go-git)"]
        SEC["Secret Guard"]
        JOB["Job 执行器 (异步 + 进度)"]
        STORE["SQLite (配置/任务/审计/快照)"]
    end

    subgraph Targets["目标位置"]
        AG[".agents (源)"]
        HCL["宿主 ~/.claude"]
        HCX["宿主 ~/.codex"]
        COP["容器 ~/.config/opencode"]
        CCM["CloudCLI 数据卷 home/.claude|.codex"]
    end

    UI --> ING --> API
    SUP --> Hub
    SCH --> JOB
    API --> INV & LINT & MATE & GIT & SEC & JOB
    INV & LINT & MATE --> STORE
    MATE --> Targets
    GIT --> AG
    SEC --> AG
    JOB --> OPL
```

### 6.2 数据流（DFD）

```
[.agents 源文件] --(读取/哈希)--> [Inventory 索引] --(查询)--> [控制台]
       |                                   |
       |--(lint 规则)--> [问题清单] --------+
       |
       |--(materialize 计划)--> [预览 diff] --(确认)--> [写入派生目标]
       |                                                      |
       +--(git status/diff)--> [同步预览] --(确认)--> [git pull/commit/push]
```

### 6.3 核心模型（ER）

```mermaid
erDiagram
    SOURCE_ROOT ||--o{ SKILL : contains
    SOURCE_ROOT ||--o{ PROMPT_DOC : contains
    SOURCE_ROOT ||--o{ AGENT_DEF : contains
    SOURCE_ROOT ||--o{ GIT_STATE : has
    SKILL ||--o{ LINT_ISSUE : produces
    PROMPT_DOC ||--o{ MATERIALIZED : "rendered to"
    TARGET ||--o{ MATERIALIZED : receives
    JOB ||--o{ JOB_LOG : emits
    JOB ||--o{ AUDIT : recorded_as
    TARGET ||--o{ TARGET_DRIFT : reports

    SKILL { string id PK; string dir; string name; string description; string hash; int bytes; string source }
    PROMPT_DOC { string id PK; string path; string hash; string role }
    AGENT_DEF { string id PK; string path; string hash }
    TARGET { string id PK; string kind; string path; string agent; bool writable }
    MATERIALIZED { string target_id FK; string doc_id FK; string hash; datetime at }
    TARGET_DRIFT { string target_id FK; string doc_id FK; string expected; string actual }
    LINT_ISSUE { string skill_id FK; string code; string severity; string detail }
    JOB { string id PK; string kind; string state; int percent; datetime started }
    JOB_LOG { string job_id FK; string line }
    AUDIT { string id PK; string action; string target; string detail; datetime at }
    GIT_STATE { string branch; string head; int dirty_count; int ahead; int behind }
```

### 6.4 判定表：目标写入策略

| 目标 | Agent | 默认策略 | 可写 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `~/.agents/skills` | 源 | 唯一写入源 | ✅ | 仅本插件与人工编辑 |
| `~/.claude/Skills` | claude | 符号链接 → 源 | ⚠️ | 若已是目录则改为「镜像 + 漂移报告」，不自动删 |
| `~/.codex/skills` | codex | 符号链接 → 源 | ⚠️ | 同上 |
| `~/.config/opencode/skills` | opencode | 符号链接 → 源 | ⚠️ | 该目录默认不存在，需显式启用 |
| `~/.claude/CLAUDE.md` | claude | 从主提示词生成 | ✅ | 覆盖前备份，保留人工段落标记 |
| `~/.codex/AGENTS.md` | codex | 同上 | ✅ | 与 claude 内容一致但文件独立 |
| CloudCLI `home/.claude/skills` | claude(托管) | 镜像 | ✅ | 位于插件数据卷，安全 |
| `~/.claude/.credentials.json` | 任意 | **只读判定，禁写** | ❌ | 仅检查是否被 Git 跟踪 |

**规则**：符号链接优先（零漂移、零存储）；目标已是实体目录时不强改，转为「漂移检测 + 一键镜像（需确认）」。

### 6.5 状态机：Job

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Running : worker 启动
    Running --> Succeeded : 全部步骤通过
    Running --> Failed : 任一必要步骤失败
    Running --> Cancelled : 用户取消
    Succeeded --> [*]
    Failed --> [*]
    Cancelled --> [*]
    Running --> Interrupted : 插件重启
    Interrupted --> [*]
```

> 与 CloudCLI 一致：启动时把磁盘上 `running` 的任务惰性对账为 `Interrupted`，避免 UI 永久转圈。

### 6.6 时序：一次「对齐 + 同步」

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant UI as 控制台
    participant API as Hub API
    participant J as Job 执行器
    participant S as Secret Guard
    participant M as Materializer
    participant G as Git 适配器

    U->>UI: 点击「体检并预览」
    UI->>API: POST /jobs {kind: "audit"}
    API-->>UI: 202 {jobId}
    J->>S: 扫描 .agents 工作区
    S-->>J: 泄露清单（不含明文）
    J->>M: 计算派生目标 diff
    M-->>J: 待写文件 + 漂移项
    UI->>API: GET /jobs/{id}
    API-->>UI: state=preview, items[]
    U->>UI: 确认应用
    UI->>API: POST /jobs {kind:"apply", planId}
    J->>M: 备份 + 原子写入
    J->>G: git add/commit（可选）
    J->>G: git push（显式确认后）
    J-->>API: 结果 + 审计
```

### 6.7 HTTP 契约（OpenAPI 摘要）

```yaml
openapi: 3.1.0
info: {title: agents-hub bridge, version: 1.0.0}
paths:
  /health:            {get: {summary: 就绪探针, security: []}}
  /status:            {get: {summary: 源根/目标根/版本/Git 状态/最近任务}}
  /config:            {get: {...}, put: {summary: 目标根、策略开关、Git 远端别名}}
  /inventory:         {get: {summary: skills+prompts+agent_defs 索引}}
  /inventory/{id}:    {get: {summary: 单条详情（含 SKILL.md 前 N 行）}}
  /lint:              {get: {summary: 问题清单, parameters: [severity]}}
  /preview:           {post: {summary: 计算 materialize 计划, returns: planId+diff}}
  /apply:             {post: {summary: 执行计划（需 confirm=true）}}
  /git/status:        {get: {summary: branch/head/dirty/ahead/behind}}
  /git/pull:          {post: {summary: 202 jobId}}
  /git/commit-push:   {post: {summary: 202 jobId, requires: message+confirm}}
  /sync/cloudcli:     {post: {summary: 对齐 CloudCLI 数据卷, 202 jobId}}
  /jobs:              {post: {summary: 提交任务}, get: {summary: 最近任务}}
  /jobs/{id}:         {get: {summary: 状态/进度/日志尾}}
  /jobs/{id}/cancel:  {post: {...}}
security: [{bridgeToken: []}, {platformJwt: []}]
```

错误语义沿用 CloudCLI 插件结论：**不把上游「2xx 但无实质结果」当成功**；预览为空、目标不可写、Git 冲突都要返回明确 `code` 与可操作 `hint`。

### 6.8 关键实现约束（PDL）

```text
PROCESS Audit(root):
  sources ← LIST(root/skills)
  FOR EACH s IN sources:
     front ← PARSE_FRONTMATTER(s/SKILL.md)
     ISSUE IF BOM(s/SKILL.md)
     ISSUE IF front.name MISSING or front.description MISSING
     ISSUE IF s.name != front.name (大小写/命名)
     ISSUE IF DUPLICATE_CASE_INSENSITIVE(s.name)
     ISSUE IF SYMLINK_BROKEN(s)
  FOR EACH prompt_doc IN root/*.md:
     HASH ← SHA256(doc)
     REGISTER hash
  SECRETS ← SCAN(root) USING repo_rules     // 只回位置与规则名，不回明文
  RETURN {skills, issues, secrets, hash_index}

PROCESS Materialize(plan, confirm):
  IF NOT confirm: RETURN preview
  FOR EACH write IN plan:
     ASSERT write.target IN config.allowed_roots
     ASSERT write.path NOT IN DENY_LIST (credentials)
     BACKUP(write.path)
     ATOMIC_WRITE(write.path, write.content)
  RECORD audit
```

---

## 7. 安全设计

### 7.1 边界

1. **凭据永不落盘到本插件**：插件只持有「桥接令牌」（自生成，`secrets.json` 0600），不保存任何 Agent 密钥。
2. **不读取凭据内容**：Secret Guard 只输出「文件路径 + 规则名 + 行号」，不回传明文；报告中的匹配片段一律打码。
3. **写路径白名单**：`config.allowedRoots` 默认只含 `.agents`、`~/.claude`、`~/.codex`、`~/.config/opencode`、CloudCLI 数据卷；拒绝 `/`、`/root`、仓库根、用户主目录作为整体写目标。
4. **拒绝清单**：`.credentials.json`、`*secret*`、`*.key`、`auth.json`、`.env` 一律不可写。
5. **写前备份 + 原子替换**：同目录临时文件 + `rename`；保留最近 N 份快照。
6. **预览优先**：任何写操作先 `POST /preview` 产出 diff，`apply` 必须带 `confirm=true` 与 `planId`。
7. **Git 推送二次确认**：`commit-push` 需 `message` + `confirm`；强制推送禁用（或单独开关 + 强警告）。
8. **审计**：所有写操作记录 `action/target/detail/at/actor`，与 LWT 操作日志同构。
9. **网络**：桥接只监听 `127.0.0.1`；控制台经平台 ingress（`platform_session`）访问。

### 7.2 威胁模型（STRIDE 摘要）

| 威胁 | 场景 | 缓解 |
| :--- | :--- | :--- |
| 信息泄露 | 控制台回显 `.credentials.json` | 拒绝清单 + 只回哈希/存在性 |
| 路径穿越 | `target=../../etc` | `filepath.Clean` + `filepath.Rel` 必须无 `..` |
| 提权写 | 覆盖宿主 `/root/.ssh/authorized_keys` | 白名单根 + 拒绝清单 + 预览 |
| 供应链 | 恶意 Skill 携带可执行脚本 | 清单标注脚本文件，默认不自动执行 |
| 误删 | 清理「重复项」删错 | 全部走预览 + 备份 + 软删除（`.trash/`） |
| 凭据入库 | 再次提交 `settings.json` | 提交前强制跑 Secret Guard，命中即阻断 |

---

## 8. 分期实施

| 阶段 | 内容 | 预估 | 交付物 |
| :--- | :--- | :--- | :--- |
| **P0** | 骨架：`plugin.json`（`Resident` + `port` + `ingress`）、Go 单二进制、`/health` `/status` `/config`、控制台壳 | 0.5 天 | 插件可启动、探针就绪 |
| **P1** | Inventory + Lint：扫描源、解析 frontmatter、BOM/大小写/缺字段/断链检测 | 1 天 | `/inventory` `/lint` 可用，控制台表格 |
| **P2** | Materializer：预览 diff、备份、原子写、符号链接建立、漂移检测 | 1 天 | `/preview` `/apply` 端到端 |
| **P3** | Secret Guard：规则集（复用 `.githooks/security-gate.cjs` 思路）+ 泄露报告 + 提交门禁 | 0.5 天 | 命中即阻断，报告打码 |
| **P4** | Git 适配器：`status/pull/commit-push`（native git 或 go-git），异步任务 | 1 天 | 云端同步可用 |
| **P5** | CloudCLI 对齐：识别数据卷根、镜像 skills/提示词、漂移报告 | 0.5 天 | `/sync/cloudcli` |
| **P6** | 定时巡检 + 审计面板 + 文档 | 0.5 天 | Quartz 任务 + 审计列表 |

**合计约 5 天。** P1/P2/P3 即可产生独立价值（体检 + 提示词统一 + 防泄露），可先交付。

### 8.1 Git 实现选型

| 方案 | 依赖 | 适用 | 风险 |
| :--- | :--- | :--- | :--- |
| **宿主 git（经 `/proc/1/root`，`nsenter`）** | 宿主已有 git 2.56 | 宿主侧 `.agents` | 需要 privileged；路径与用户身份要对齐 |
| **`apk add git`（容器内）** | 无（在线安装） | 容器内副本 | 重启即丢，需每次自愈；镜像变更 |
| **`go-git`（纯 Go）** | 无 | 任意 | 大仓库性能一般，SSH 认证需额外配置 |

**建议**：一期用「宿主 git 优先 + `go-git` 兜底」，并在配置里显式选择；这与现有 `skills-agents-sync`（Python + `git` CLI）语义一致，便于复用其规则。

---

## 9. 验收标准

**功能**

1. 插件在 Dev 与生产均可启动，`/health` 200，`state=Running`。
2. `/inventory` 返回的 Skills 数量与 `ls ~/.agents/skills` 一致；每条含 `name/description/hash/bytes`。
3. 对已知缺陷（`ReferenceRAG` 的 BOM、`skills-agents-sync` 大小写重复）能稳定检出，分类正确。
4. `/preview` 对 `CLAUDE.md` → `AGENTS.md` 生成计划，diff 与源一致；`/apply` 后两文件字节相同（sha256 相等）。
5. 目标已是实体目录时不自动删除，仅报告漂移。
6. 对 `.claude/.credentials.json` 的任何写请求返回 403 且不落盘。
7. Secret Guard 对含明文 token 的临时文件返回命中；报告中不含明文。
8. `/git/status` 正确反映 `dirty/ahead/behind`；`commit-push` 在缺 `confirm` 时拒绝。
9. `/sync/cloudcli` 后 CloudCLI 数据卷内的 `skills` 与源一致。

**安全**

10. 所有写路径均在 `allowedRoots` 内；越界请求 403。
11. 预览 → 应用 → 备份三步可从审计日志完整还原。
12. `node .githooks/security-gate.cjs --full` 通过（插件目录不含凭据）。

**质量**

13. 控制台无未捕获 `pageerror`，不突破 `FE-CONTAINER-HEIGHT-LIMIT`。
14. 长任务（apply / git push）不触发 30 秒动作超时，进度可轮询。

---

## 10. 回退方式

| 失败点 | 回退 | 影响 |
| :--- | :--- | :--- |
| 误写派生文件 | 从 `.backups/<ts>/` 恢复；`/apply` 每次生成快照 | 无 |
| 误删 Skills | 落到 `.trash/` 而非直接 `rm`，可一键还原 | 无 |
| Git 推送出错 | 本地 commit 保留；`reset --soft` 指引；不自动强推 | 仅本地 |
| 插件整体异常 | 停用插件；所有改动均为普通文件，`skills-agents-sync` 仍可用 | 管理面不可用，源不受影响 |
| 与 CloudCLI 冲突 | `/sync/cloudcli` 只写插件数据卷，不触达宿主 | CloudCLI 恢复上次快照即可 |

**不改 C#、不改镜像**，部署侧 `-Rollback` 与常规发版流程不受影响。

---

## 11. 风险登记

| 编号 | 风险 | 等级 | 缓解 |
| :--- | :--- | :---: | :--- |
| R1 | `.agents` 仓库已含明文凭据并已推送 | **高** | 立即轮换 + 历史清除 + 本插件门禁；与插件实施解耦，先行处理 |
| R2 | 插件写宿主文件导致误伤 | 高 | 白名单 + 拒绝清单 + 预览 + 备份 + 软删除 |
| R3 | 生产容器无 git，宿主 git 路径可能因 Unraid 升级变化 | 中 | 双实现（宿主 git / go-git）+ 启动自检 |
| R4 | 符号链接在 Windows 上需管理员或开发者模式 | 中 | Windows 侧继续沿用现有手工链接；插件只管理 Linux 侧 |
| R5 | CloudCLI 数据卷内配置被其 UI 修改后又被覆盖 | 中 | 对齐前检测 mtime/哈希，冲突时报「双方已改」 |
| R6 | 大仓库（81 MB / 2442 文件）扫描慢 | 中 | 增量索引 + 哈希缓存；只扫 `skills/`、`agents/`、顶层 `*.md` |
| R7 | 技能目录名大小写不敏感文件系统（Windows）冲突 | 中 | lint 直接报错并建议重命名；不自动改名 |
| R8 | 用户同时用 cc-switch 桌面版写入同一批文件 | 中 | 文档声明「同一时间只用一个管理面」；漂移检测发现外部变更 |

---

## 12. 与 cc-switch 的定位对比

| 能力 | cc-switch（桌面 GUI） | 本方案（LWT 插件） |
| :--- | :--- | :--- |
| Provider 预设与一键切换 | ✅ 核心 | ❌ 不做 |
| MCP 集中管理 | ✅ | ⏳ 二期可选 |
| Skills 集中管理 | ✅（安装自 skills.sh/GitHub） | ✅（以 `.agents` 为源，含体检与规范化） |
| Prompts 集中管理 | ✅（按工具分别维护） | ✅（单源生成 + 漂移检测） |
| 多机/多容器一致性 | ❌ | ✅ |
| 定时巡检与审计 | ❌ | ✅ |
| 服务端 API / 无头 | ❌（未见文档） | ✅ |
| 运行环境 | Windows/macOS/Linux 桌面（WebKitGTK 2.35+） | 容器内静态二进制 |
| 许可 | MIT | 本项目内部 |

**结论**：二者不冲突。桌面侧用 cc-switch 切换 provider；服务端用本插件保证「源—派生」一致、防止凭据泄露、并在多容器间分发。若未来 cc-switch 提供 CLI/API，可把「provider 写入」委派给它，本插件只保留治理层。

---

## 13. 决策建议

采纳 **方案 A**，按 P0→P6 推进；P1/P2/P3 先交付（体检 + 提示词统一 + 泄露门禁），P4/P5 视需要再上。

**并行立即执行的事项**（不依赖插件）：

1. 轮换 `.claude/settings.json` 中已入库的 6 类密钥（Anthropic token、GitHub PAT、MiniMax、SKILLSMP、WEREAD、百度）。
2. 将 `.claude/settings.json`、`.claude/.credentials.json` 从 Git 跟踪中移除并加入 `.gitignore`，用环境变量或系统凭据库注入。
3. 清理 Git 历史中的这两份文件（`git filter-repo` 或 BFG），并评估远端是否已被镜像。
4. 修正 `ReferenceRAG/SKILL.md` 的 BOM 与大小写、合并 `skills-agents-sync` / `skills-agentsSync` 重复项。

以上 4 项与插件无耦合，且越早做越好；插件的 Secret Guard 只是把这些动作长期自动化。

---

## 14. 实施记录（2026-12-13）

### 14.1 已交付

| 阶段 | 交付物 | 状态 |
| :--- | :--- | :--- |
| P0 | `plugins/agents-hub/plugin.json`（Resident + native + 18084 + ingress）、Go 单二进制、`/health` `/status` `/config` | ✅ |
| P1 | `internal/registry` + `internal/lint`：索引、front matter 解析、BOM/非可移植名/缺字段/断链/双清单检测 | ✅ |
| P2 | `internal/hub` 的 `/preview` `/apply`：计划缓存、备份、原子写、白名单、拒绝清单、单次使用 | ✅ |
| P3 | `internal/guard`：规则匹配 + 脱敏输出 + 提交前阻断 | ✅ |
| P4 | `internal/gitx` + 异步任务：status / pull / commit-push | ✅（见 14.3 约束） |
| P5 | `/sync/cloudcli`：镜像 Skills 到 CloudCLI 数据卷 | ✅ |
| P6 | `internal/store`（JSON）、审计、UI 控制台、单元与集成测试、README | ✅ |

配套改动：CloudCLI 插件新增 `lib/agents.js`，把内置 `claude` / `codex` 校验、修复并发布到 PATH（见 14.2）。

### 14.2 关键缺陷与修复（均为实测驱动）

| 缺陷 | 现象 | 根因 | 修复 |
| :--- | :--- | :--- | :--- |
| CloudCLI 内置 Agent 被截断 | `claude` / `codex` 可执行文件只有 1 字节，内容 `-` | 完整 `npm install` 后三个平台包的二进制被截断（同一纳秒 mtime）；npm 认为包已是最新，重装是 no-op | 新增完整性校验（最小体积阈值）；修复时先删除平台包目录再定向重装，实测可恢复 |
| `/usr/local/bin` 不可写 | dev 容器非 privileged，镜像层只读 | 容器非特权 | shim 回退到 `~/.local/bin`，并在 `~/.bashrc` 与 `~/.profile` 的标记块内追加 PATH（幂等，不改用户其他配置） |
| `bash -l` 读不到 PATH | 仅 `~/.bashrc` 时登录 shell 失效 | 登录 shell 读 `~/.profile` | 同时维护两个文件 |
| JSON 契约返回 `null` | `writes` / `blocked` / `skills` 为空时序列化成 `null`，UI 与脚本崩溃 | Go nil 切片 | 所有对外切片初始化为空切片 |
| 写开关自锁 | 打开 `allowWrites` 的请求本身被 `allowWrites` 拒绝 | 门禁顺序 | 显式设为 true 的那次请求豁免，其余仍需开启 |
| 计划可重放 | 同一 `planId` 可二次应用 | `take` 未删除 | 取即删，并保留 15 分钟过期 |
| lint 跳检 | 无 manifest 时提前 `continue`，跳过目录名规则 | 控制流 | 与 manifest 无关的规则先执行 |
| 根目录被持久化污染 | `PUT /config` 写入的旧 root 覆盖自动探测 | 设置持久化 | 清空设置后按 `/proc/1/root` → `/host-root` → `/root` 顺序探测 |

### 14.3 实测结果（`linuxwebtool-dev`，5271 / 18084）

- 插件 `state=Running`，`/health` 200；自动探测到根目录 `/proc/1/root/root/.agents`。
- Inventory：4 个 Skills 正确列出（含符号链接来源标记）。
- Lint 命中真实缺陷：BOM（`ReferenceRAG`）、非可移植大写目录名（2 个）。
- Secret Guard 命中 `settings-leak.json` 中的 `sk-ant***`，输出为掩码，不含明文。
- Prompt 分发：预览显示 `=` / `~` 及前后哈希；应用后两个目标 sha256 完全一致，备份落到 `<volume>/backups/`。
- 计划语义：`apply` 无 `confirm` → 400；二次应用 → 410 `PLAN_EXPIRED`。
- Agent 复用：`/agents` 返回 `claude 2.1.346`、`codex-cli 0.166.0`，来源 `cloudcli`。
- 终端可用性：`bash -lc 'claude --version'` → `2.1.346 (Claude Code)`；`codex --version` → `codex-cli 0.166.0`。

### 14.4 已知约束

| 项 | 说明 |
| :--- | :--- |
| `.agents` 必须是真实挂载 | git 不能在 `/proc/1/root/...` 下运行（跨挂载命名空间，无稳定工作目录）。`.agents` 需 bind mount 进容器，例如宿主 `/root/.agents` → `/lwt/agents`；`/proc/1/root` 仅作为只读浏览回退，命中时 `status.git.error` 明确说明原因 |
| 生产侧 Agent 发布未实测 | 生产容器为 privileged，`/usr/local/sbin` 可创建，应走镜像目录分支；dev 走的是 `~/.local/bin` 回退分支 |
| dev 宿主无 `.agents` | 验收使用一份含真实缺陷（BOM、大写名、明文凭据）的样本数据，未触碰本机真实仓库 |
| CloudCLI 未认证 | Agent 可执行但未登录，实际推理仍需 `ANTHROPIC_API_KEY` 或 `claude /login` |

### 14.5 Git 支持（2026-12-13 补）

**已修复**：git 现内置于镜像，agents-hub 的完整 Git 链路可用。

| 项 | 变更 |
| :--- | :--- |
| 镜像 | `Dockerfile` 与 `Dockerfile.dev` 的基础层加入 `git`（Alpine 2.54.1，6 个包，含 libcurl/libpsl 等依赖），容器内 `git --version` 通过 |
| 根目录解析 | `defaultRoot` 顺序改为 `AGENTS_ROOT` → `/lwt/agents` → `/host-root/...` → `/root/.agents` → `/proc/1/root/...`，真实挂载优先 |
| proc 路径诊断 | `gitx.Status` 检测到 `/proc/` 前缀时直接返回可读原因，不再只给 git 的原始错误 |
| 提交身份 | `Commit` 通过 `-c user.name/user.email` 逐命令注入身份，不改容器或宿主的全局 git 配置 |
| git 二进制探测 | 逐个候选执行 `--version`，失败时汇总每个候选的原因（含 glibc/musl ABI 不匹配） |

**实测**（`linuxwebtool-dev`）：

```
git --version                    → git version 2.54.1
/lwt/agents + git status         → 正常
hub status.git                   → available=true, binary=git, branch=master, head=<sha>, dirty=0
POST /git/pull                   → job succeeded
POST /git/commit-push            → 凭据命中时拒绝；清理后 job succeeded，HEAD 前进
```

**部署前提**：宿主 `.agents` 目录需挂载到容器内真实路径（如 `/lwt/agents`）。`deploy-remote.ps1` 已把 `/lwt` 以 `rshared` 挂载，因此宿主 `/lwt/agents` 即容器 `/lwt/agents`。

### 14.6 模型 Provider 配置（第三方 API，2026-12-13 补）

agents-hub 新增 Provider 能力：一份 profile 可渲染进三个 Agent 各自的配置格式。

| Agent | 目标文件 | 渲染方式 |
| :--- | :--- | :--- |
| claude | `~/.claude/settings.json` | 合并 `env`：`ANTHROPIC_BASE_URL`（去 `/v1`）、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_MODEL`、四个 tier 变量、`CLAUDE_CODE_CONTEXT_WINDOW`、`CLAUDE_CODE_SUBAGENT_MODEL` |
| codex | `~/.codex/config.toml` | 新增/替换 `[model_providers.<id>]` 表，其余内容逐字保留 |
| opencode | `~/.config/opencode/opencode.json` | 合并 `provider.<id>` 的 `npm` / `options.baseURL` / `options.apiKey` / `models` |

**端点**：`GET /providers`、`PUT /providers/{id}`、`DELETE /providers/{id}`、`POST /providers/{id}/preview`、`POST /providers/{id}/activate`（202 + job）。

**安全**：
- profile 存 `settings.json`，API Key 存 `provider-secrets.json`（0600），两者分离。
- 保存响应、列表、预览全部不回显 Key；预览把 Key 替换为 `***`。
- 激活需 `allowWrites` + `confirm`，走异步任务，写前读取现文件做增量合并。
- 删除 provider 只删 profile 与密钥，不回滚已写入的 Agent 配置（避免误删用户手写内容）。

**实测推导出的三个必要修正**（缺任一项 Claude Code 都无法工作）：

| 问题 | 现象 | 修正 |
| :--- | :--- | :--- |
| 模型名被追加后缀 | CLI 请求 `stable-code-latest[1m]`，网关 404 | 显式写 `ANTHROPIC_MODEL`（不带后缀） |
| 网关模型未声明上下文窗口 | CLI 提示 `unrecognized_model` 并拒绝请求 | 写 `CLAUDE_CODE_CONTEXT_WINDOW`，profile 增加 `contextWindow` 字段 |
| Base URL 重复版本段 | 实际请求 `.../v1/v1/messages` → 404 | Claude 渲染时剥离尾部 `/v1`；Codex/OpenCode 保留 |

**端到端实测**（Dev 容器，`https://gateway.example.com/v1` + `stable-code-latest`）：

```
PUT /providers/testgw          → 200，响应不含 Key
POST /providers/testgw/preview → 200，Key 显示为 ***
POST /providers/testgw/activate→ job succeeded，写入 ~/.claude/settings.json
claude -p                      → stop_reason=end_turn, output_tokens=3,
                                  modelUsage={"stable-code-latest":{...}}
```

验证后已删除测试 profile、清空 `provider-secrets.json` 并重置容器内 `~/.claude/settings.json`，未在仓库或容器留下任何真实密钥。

### 14.5 质量门禁结果

| 门禁 | 结果 |
| :--- | :--- |
| `go build ./...`（含 `-ldflags "-s -w"` 交叉编译） | 通过 |
| `gofmt -l` / `go vet ./...` | 无输出 |
| `go test ./...` | 4 个包全部通过（registry / lint / guard / hub） |
| `node .githooks/security-gate.cjs --full` | 通过（1338 文件） |
| `dotnet build LinuxWebTool.slnx -c Release` | 0 错误 |
| 单元测试 | 466 通过 |
| 集成测试 | 85 通过 |
| 前端门禁 + 前端测试 | 通过，91 通过 |
| 架构测试 | 235 通过 / **1 既有失败**（`Windows_interactive_terminal_handles_input_resize_interrupt_and_reattach`，Windows PTY Ctrl+C 时序，未修改该文件，单独复现仍失败） |
