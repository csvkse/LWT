# agent-orchestration 可视化管理功能 —— 可行性调研与架构方案

> **文档状态**：可行性调研 + 架构设计（未实施）
> **范围约束**：本文档仅做分析与设计，**不修改任何业务源码与 skill 源码**。所有实施动作均需另立变更单。
> **证据基础**：`预核实真实事实包`（下称"事实包"）。事实包之外的内容一律以【推断】或【待验证项】显式标注，不得当作已核实结论使用。
> **标注约定**：
> - 【事实】= 已在事实包中核实，可直接引用；
> - 【推断】= 基于事实 + 常规工程经验推导，方向可信但细节未核实；
> - 【待验证项】= 实施前必须通过只读探测/试验确认的前置条件。

---

## 1. 背景、目标、非目标与约束

### 1.1 背景

【事实】`agent-orchestration` skill 位于 `/app/data/plugins_data/volumes/paseo/home/.gemini/skills/agent-orchestration/`，是一个**纯 Python 标准库**实现的 CLI 编排工具：

- 统一命令入口：`python -I -B scripts/agentctl.py <command>`（`-I` 隔离模块劫持，`-B` 禁止生成 `__pycache__`），**统一输出 UTF-8 JSON**。
- 门禁：`scripts/check.py --profile local|pr`、`scripts/gates.py`（含 `AO-EXT-001`）；依赖红线 `AO-DEP-001`（仅标准库）；分层方向 `AO-ARCH-001`（`commands -> features -> infra -> shared`）；架构地图由 `scripts/gen_arch_maps.py --write|--check` 维护。
- 状态/数据根：
  - 默认状态根 `~/.agent-skills-data/skills/agent-orchestration/`（`AGENT_SKILLS_HOME` 可重定向，`AO_STATE_DIR` 优先）；
  - 共享目录 `~/.agent-skills-data/shared/`（含 `books/`、`prompts/`、凭据 `credentials.env`，**凭据永不落盘日志**）；
  - 工作区本地状态 `<workspace>/.ao/`（`.ao/.gitignore` 自动忽略，含 `.ao/board/`、`.ao/context/`、`.ao/books/`、`.ao/prompts/`）。
- 四大对象：**配置（Config & Profiles）**、**经验书（Books）**、**提示词（Prompts）**、**工具与运行面（Tools / Adapters / Extensions / Diagnostics）**。

【事实】LWT（LinuxWebTool）侧：后端 .NET 10 WebHost，前端纯原生 ESM（Vanilla JS + CSS Variables，零构建），插件为宿主容器内常驻微服务（多为 Go 原生单进程或 Bash），通过 `plugin.json`（manifestVersion=3）注册端口与 Ingress 路由，统一复用平台会话鉴权（`authMode: "inherit"` / `platform_session`）。

**问题**：当前四大管理域全部是**文件 + 命令行**形态（Markdown + YAML frontmatter、`<name>.json` manifest + `<name>.md` 模板、版本账本 `versions.jsonl`、`.diff`、SHA-256 校验），缺少可视化查看、编辑、比对、发布与诊断入口。运维/使用者需要记忆大量子命令，且写操作缺乏统一审计与并发保护。

### 1.2 目标（In Scope）

| 编号 | 目标 | 优先级 |
|---|---|---|
| G1 | 为四大管理域（配置 / 经验书 / 提示词 / 工具运行面）提供**统一可视化入口**：浏览、检索、查看、Diff、安全编辑、版本发布与回退 | P0 |
| G2 | **零侵入**：不向 `agent-orchestration` 注入任何静态 import、不新增第三方 Python 依赖、不修改 skill 源码，保持 `AO-DEP-001` / `AO-EXT-001` / `AO-ARCH-001` 门禁全绿 | P0 |
| G3 | 写操作**单写者 + 并发锁 + 乐观版本校验**，防止与 CLI 手工操作、其他插件并发写冲突 | P0 |
| G4 | 凭据**只读引用 + 全链路脱敏**（永不回显、永不落日志、永不经浏览器传输） | P0 |
| G5 | 与 LWT 现有 7 个插件**职责不重叠**，复用平台会话鉴权与 Ingress，不新增认证面 | P0 |
| G6 | 分层可演进：MVP 只读 → 安全编辑 → Diff/组合/渲染/Verify → 审计/A-B/多工作区 | P1 |

### 1.3 非目标（Out of Scope）

- **非目标 N1**：不重写 `agentctl.py` 的任何子命令实现，不改变其 JSON 契约与退出码语义。
- **非目标 N2**：不接管 `.agents` 目录、不新建"全局提示词"存储（该职责属 `agents-hub`，见 §2.2）。
- **非目标 N3**：不做 LLM 调用链追踪、成本核算、Prompt 实验统计（属 `ai-gateway` / `aitoolcli-web` 域）。
- **非目标 N4**：不做 MCP Server 纳管（属 `mcp-bridge`）、不做工具链安装（属 `tool-manager`）。
- **非目标 N5**：不实现多租户权限模型、不实现自建用户体系。
- **非目标 N6**：不引入前端构建链（Webpack/Vite/TS 编译），保持 Vanilla ESM 零构建。

### 1.4 约束

| 编号 | 约束 | 类型 |
|---|---|---|
| C1 | skill 自身仅依赖 Python 标准库（`AO-DEP-001`），可视化层不得引入第三方 Python 包 | 【事实】 |
| C2 | 分层方向 `commands -> features -> infra -> shared`（`AO-ARCH-001`） | 【事实】 |
| C3 | `AO-EXT-001` 扩展红线：默认关闭、惰性加载、Fail-Open、`.ao/<id>/` 隔离、核心主干零静态 import | 【事实】 |
| C4 | 统一入口 `python -I -B scripts/agentctl.py`，输出 UTF-8 JSON | 【事实】 |
| C5 | 凭据永不落盘日志；`credentials.env` 只读环境变量或凭据文件 | 【事实】 |
| C6 | LWT 插件须 `plugin.json` manifestVersion=3，端口 + Ingress 注册，复用平台会话鉴权 | 【事实】 |
| C7 | 前端 Vanilla ESM + CSS Variables，零构建 | 【事实】 |
| C8 | 实施阶段严禁修改业务源码与 skill 源码；临时探针只能落在 `AO_SCRATCH_DIR`，不得在 workspace 建临时文件 | 任务约束 |

### 1.5 事实 / 推断 / 待验证项清单（汇总）

**事实（来自事实包）**：见 §1.1 全部条目；LWT 7 插件端口与职责（`agents-hub` 18084、`ai-gateway` 18096、`ui-assistant` 18097、`tool-manager` 18098、`aitoolcli-web` 18101、`acp-http` 18104；`mcp-bridge` 以路径 `/plugins/mcp-bridge` 暴露）。

**推断**：
- I1【推断】可视化层应以**独立 LWT 插件 + 调用 `agentctl.py` JSON 接口**的方式落地，从而天然满足 C1/C2/C3（因为它完全不进入 skill 的模块图）。
- I2【推断】`agentctl.py` 现有子命令集合（`profiles list|show|validate`、books `init/add/update/snapshot/list/search/show/history/diff/restore/reindex/lint/recommend/bundle/compose`、prompts `init/add/update/snapshot/list/show/search/render/compose/history/diff/restore/reindex/lint/bundle`、`verify --profile <id> [--level l0|l1|l2]`、`ready --auto-verify`、`bench`、`audit --diagnose`、`ab`）**已足以支撑 Phase 1/2 的全部读与写操作**，无需新增 skill 侧命令。
- I3【推断】版本标识（books 的 `YYYYMMDD-NNN` + SHA-256 账本 `versions.jsonl`）可直接充当 REST 层的 `etag` / `expectedVersion`，用于乐观并发控制。
- I4【推断】插件需要独立端口；候选端口 18105 及后续号段为**未分配**（事实包未列出任何 ≥18105 的占用）——需按【待验证项】核实。
- I5【推断】并发锁可用 Python 标准库 `fcntl.flock` 实现文件锁（LWT 宿主为 Linux，符合事实包环境描述），无需第三方库。

**待验证项**：
- V1【待验证项】每个 `agentctl.py` 子命令的**实际 JSON 输出结构**（字段名、嵌套、错误对象形状、退出码）。→ 实施前必须在 `AO_SCRATCH_DIR` 内做只读采样（`profiles list`、`books list`、`prompts list`、`verify --help` 等），并据此冻结适配器映射表。
- V2【待验证项】`agentctl.py` 是否提供**机器可读的 schema/help 输出**（如 `--json-schema`、`--help` 是否稳定）；若无，则适配器需按 V1 的采样结果做**版本化宽容解析**（字段缺失降级，不抛异常）。
- V3【待验证项】`concurrency`（锁策略/并发写保护）的具体语义与锁文件位置，是否与外部进程共享同一把锁；若 skill 侧锁与插件侧锁为两把不同锁，需设计"双锁 + 版本校验"叠加方案（见 §2.4.1）。
- V4【待验证项】新插件端口的**实际可用性**与 Ingress 路由前缀命名规则（是否强制等于插件目录名）。
- V5【待验证项】LWT 插件进程内的**路径可见性**：`AGENT_SKILLS_HOME` / `AO_STATE_DIR` / `<workspace>/.ao` 在插件容器与宿主机之间是否为同一挂载命名空间；若不一致，需路径映射表 + 健康检查自证。
- V6【待验证项】`python3` 在插件运行环境中的路径与版本（`-I -B` 参数兼容性）；是否需要通过 `tool-manager` 提供的解释器。
- V7【待验证项】`credentials.env` 的**键名清单**与是否存在 `credential` 相关只读查询命令（事实包仅确认文件存在且永不落日志，未确认查询命令）。
- V8【待验证项】前端是否可直接复用 LWT 已内置的 Monaco/CodeMirror 资源（事实包未列出前端编辑器依赖）。

---

## 2. 交叉影响与边界隔离专项分析

### 2.1 与 LWT 现有 7 个插件的职责矩阵

【事实】各插件端口/职责如下；【推断】为新增"agent-orchestration 可视化管理（下称 AO-Vis）"的边界建议。

| 插件 | 端口/路径（事实） | 事实职责 | AO-Vis 是否触及 | 重叠/冲突点 | 隔离策略 |
|---|---|---|---|---|---|
| `agents-hub` | 18084 | 以 `.agents` 为**单一事实来源**，统一管理 Skills、**全局提示词**与内置 Agent；体检元数据缺陷、阻断凭据入库、同步 Git 与 CloudCLI 实例 | ❌ 不触及 `.agents` | **最高风险**：AO-Vis 的"提示词域"若落到"全局提示词"或 `.agents`，将造成**双源不一致 + 并发写冲突** | 硬边界：AO-Vis 只读写 `~/.agent-skills-data/shared/prompts/`、`<workspace>/.ao/prompts/`；UI 明确标注"仅管理 agent-orchestration 扩展提示词（`kind: "workspace"`，默认关闭）"；对 `.agents` **只读不写、且默认不读** |
| `ai-gateway` | 18096 | 统一 LLM 网关、渠道与密钥管理、SSE 转发与审计 | ❌ | 无（边界清晰：管模型渠道/API Key，不管 books/prompts/profiles） | UI 中"模型/密钥"入口以**外链跳转**指向 `ai-gateway`，不复制其功能；AO-Vis 不代理任何 LLM 流量 |
| `mcp-bridge` | `/plugins/mcp-bridge` | Go 单进程 MCP 隧道与第三方 MCP 工具纳管 | ❌ | 无（管 MCP Server，不管 AO CLI 适配器） | "工具域"只展示 AO 的 **CLI 适配器**（claude/cmdc/codex/opencode/kimi/pi/qwen/agy/aitool-cli/ssh-cli/acp-http/api）与 `verify` 结果；MCP 相关一律外链 |
| `aitoolcli-web` | 18101 | 复用 `agents-hub` 托管运行时与共享 ServiceHost，提供状态页、模型目录与受限任务提交/查询/取消 | ⚠️ 弱关联 | 潜在"任务运行状态"语义重复 | AO-Vis **不提供任务提交/取消**；若需展示 `bench`/`ab` 运行结果，仅做**只读历史展示**，不做调度器 |
| `acp-http` | 18104 | 零依赖 Go 原生 ACP Streamable HTTP/SSE 桥接，兼容 AO 的 `acp-http` 适配器 | ⚠️ 弱关联 | AO-Vis 的 `tools/verify` 可能触发对 ACP 端点的连通性探测 | 探测**只读、低频、带超时**；不在 AO-Vis 内实现任何 ACP 协议逻辑，不长期持有 SSE 连接；探测失败按 Fail-Open 降级为"未验证" |
| `tool-manager` | 18098 | `mise` 工具链、精选 CLI 工具与软链持久化 | ⚠️ 弱关联 | 都涉及"工具"字样 | AO-Vis **不安装/升级/软链**任何工具；`tools` 域只做**能力验证编排展示**（`verify --level l0|l1|l2`），缺工具时给出**跳转到 tool-manager 的建议**，不自动修复 |
| `ui-assistant` | 18097 | 经登录态认证的前端通用 Agent | ❌ | 潜在"AI 帮我写提示词"入口重复 | 不在 AO-Vis 内嵌对话式 Agent；如需 AI 辅助，提供**外链/跳转到 ui-assistant** |

**结论**：AO-Vis 与 6 个插件为**正交**或**弱耦合（只读引用 + 外链）**关系；唯一需要**硬性边界设计**的是 `agents-hub`（见 §2.2）。

### 2.2 与 `agents-hub` 的"全局提示词 / `.agents`"边界专项剖析（最高风险项）

【事实】`agents-hub` 自述："以 `.agents` 为单一事实来源，统一管理 Skills、全局提示词与内置 Agent；体检元数据缺陷、阻断凭据入库、同步 Git 与 CloudCLI 实例"。
【事实】`agent-orchestration` 的提示词存储在 `shared/prompts/`（`AO_PROMPTS_DIR` 可覆写）与 `<workspace>/.ao/prompts/`（局部优先于全局），是**默认关闭的可选扩展**（`kind: "workspace"`）。

二者是两个**不同的概念对象**，必须在术语、路径、UI 三处同时区分，否则必然演化为双源不一致：

| 维度 | agents-hub "全局提示词"（事实） | AO-Vis "提示词域"（事实+推断） |
|---|---|---|
| 单一事实来源 | `.agents`（事实） | `~/.agent-skills-data/shared/prompts/` 与 `<workspace>/.ao/prompts/`（事实） |
| 生效范围 | 宿主/全局 Agent 行为（推断） | **仅在 agent-orchestration 扩展启用时**生效，默认关闭（事实） |
| 文件形态 | 未在事实包中核实 → 【待验证项】 | `<name>.json` manifest + `<name>.md` 模板（事实），保留原始 EOL |
| 版本能力 | 由 agents-hub 的 Git 同步承担（推断） | `YYYYMMDD-NNN` + `.snapshot.md` + `.diff` + SHA-256 账本（事实） |
| 变量能力 | 【待验证项】 | 仅 `{{name}}` 单遍替换，**不读 env / 不读凭据**（事实） |

**边界规则（建议作为硬约束写入实施单）**：

1. **B1 路径白名单**：AO-Vis 的可写根**仅有** `AO_PROMPTS_DIR`（缺省 `~/.agent-skills-data/shared/prompts/`）、`<workspace>/.ao/prompts/`、`AO_BOOKS_DIR`（缺省 `.../shared/books/`）、`<workspace>/.ao/books/`，以及配置读取根（`assets/modes.default.json`、`assets/extensions.json`、profiles、`credentials.env` 只读）。**任何 `.agents` 路径一律拒绝**（服务端 realpath 前缀校验，非前端校验）。
2. **B2 命名去歧义**：UI 一律使用 "AO 提示词（扩展）"，禁止出现裸词 "全局提示词"；页面副标题固定为"默认关闭的 workspace 扩展 · 不读写 `.agents`"。
3. **B3 双源冲突探测（只读）**：若同一 slug 同时存在于 `.agents` 侧与 `shared/prompts/` 侧，AO-Vis 只**提示冲突存在**并给出"由 agents-hub 管理，请前往 agents-hub 修改"的提示，**不提供编辑按钮**。检测方式为只读目录列举，不解析 `.agents` 内容结构（结构为【待验证项】）。
4. **B4 不抢锁**：AO-Vis 的并发锁**只锁 `~/.agent-skills-data/` 与 `<workspace>/.ao/`**，绝不锁 `.agents`；反之亦要求 agents-hub 不锁 AO 目录（跨插件锁域互不相交）。
5. **B5 单一写者原则**：对任一文件，任一时刻只允许一个写入者。若未来 agents-hub 需要展示 AO 提示词，应通过**调用 AO-Vis 的只读 REST** 或 **调用 `agentctl.py`** 实现，而非直接读文件（避免绕过校验）。

【推断】若违反 B1~B5，最可能的故障模式是：用户在 AO-Vis 编辑了 `shared/prompts/x.md`，同时在 agents-hub 编辑了 `.agents` 下同名提示词，两份内容长期漂移；叠加 Git 同步（agents-hub 事实能力）后会出现"同步覆盖"导致的静默回滚，且**无任何一方会报错**。这是本方案必须优先阻断的架构级风险。

### 2.3 三种落地形态深度对比

#### 方案 A：独立 LWT 常驻插件，CLI-backed 调用 `agentctl.py` JSON 接口

**形态**：新增 `plugins/ao-vis`（名称【待验证项】），Go 单进程（或 Bash，遵循现有插件惯例【推断】）+ 静态 Vanilla ESM 前端。所有数据访问**只能**通过 `exec` 子进程 `python -I -B <skill>/scripts/agentctl.py <cmd> ...` 并解析 stdout 的 UTF-8 JSON。插件**不直接读写** books/prompts 文件（只读例外：`credentials.env` 仅做存在性/键名探测，由 CLI 或只读 stat 完成）。

- ✅ **零侵入**：不进入 skill 模块图，`AO-DEP-001`（无第三方 Python 包）、`AO-ARCH-001`（分层方向）、`AO-EXT-001`（核心主干零静态 import / 惰性 / Fail-Open / `.ao/<id>/` 隔离）**全部天然满足**；`gen_arch_maps.py --check` 不受影响。
- ✅ **契约唯一**：所有校验（frontmatter 合法性、`{{name}}` 单遍替换、lint、reindex、版本账本写入）都走 skill 既有实现，**不存在"两套规则"漂移**。
- ✅ **鉴权复用**：`authMode: "inherit"` / `platform_session`，不新增认证面（C6）。
- ✅ **进程隔离**：Python 崩溃/超时不影响 LWT 宿主；Fail-Open 天然。
- ⚠️ **每次操作一次进程启动**（Python 解释器启动开销）；【推断】量级为百毫秒，需用**读缓存 + 短 TTL** 缓解（见 §3.4.1）。
- ⚠️ **需 V1 采样锁定 JSON 契约**，并对字段做宽容解析。
- ⚠️ **多一次路径映射复杂度**（V5）。

#### 方案 B：作为子模块集成进 `agents-hub`

- ❌ **与 `AO-EXT-001` 冲突风险高**：`agents-hub` 的事实职责是 `.agents` 单一事实来源；把 AO 的 books/prompts 塞进同一 UI/同一写路径，会直接触发 §2.2 的双源问题。
- ❌ **写路径耦合**：`agents-hub` 若直接读写 AO 文件，就绕过 `agentctl.py` 的校验/账本/锁，导致版本账本 `versions.jsonl` 与真实文件不一致（【推断】这是最难修复的一类数据损坏）。
- ❌ **发布节奏耦合**：AO 侧 JSON 契约变更会连带影响 agents-hub 发布；`agents-hub` 已有大量自身职责（体检、凭据阻断、Git 同步），复杂度叠加。
- ⚠️ **优点**：少一个插件、少一个端口；UI 入口统一。
- **结论**：仅在"必须统一入口且团队明确接受双源合并治理"时才考虑，且需先由 agents-hub 侧提供"AO 数据通过 CLI 只读引用"的适配层。**不推荐作为首选**。

#### 方案 C：独立轻量本地 Web UI，脱离 LWT

- ✅ 完全解耦，本地开发最快；不占用 LWT 端口与 Ingress。
- ❌ **失去平台会话鉴权**（C6），需自建认证 → 引入新的安全面与凭据管理负担，违反"不新增认证面"目标 G5。
- ❌ 需自行解决端口占用、反向代理、TLS、容器网络可达性；与 LWT 现有运维模型割裂。
- ❌ 与 LWT 前端设计体系（CSS Variables / Vanilla ESM / 主题）无法共享，长期两套 UI 维护。
- ❌ 若宿主在容器内、浏览器在外部，暴露新端口本身即是**运维与安全成本**。
- **结论**：可作为 Phase 0 的**内部只读原型/调试工具**（不交付给最终用户），不作正式形态。

#### 对比矩阵

| 维度 | 方案 A（独立插件 + CLI-backed） | 方案 B（并入 agents-hub） | 方案 C（脱离 LWT 本地 Web） |
|---|---|---|---|
| 零侵入（AO-DEP-001/AO-EXT-001/AO-ARCH-001） | ✅ 天然满足 | ⚠️ 有绕过风险 | ✅ |
| 契约一致性（单一校验实现） | ✅ 强（唯一走 agentctl.py） | ❌ 弱（易出现第二套写路径） | ✅ 强 |
| 与 agents-hub 边界清晰度 | ✅ 高（硬边界 B1~B5） | ❌ 低（同 UI 同写域） | ✅ 高 |
| 鉴权与运维成本 | ✅ 复用平台会话 + Ingress | ✅ 复用 | ❌ 需自建 |
| 交付速度（MVP） | 中（需端口/Ingress 注册） | 中高（复用既有宿主） | 高（但仅原型） |
| 长期维护成本 | 低 | 中高（双职责叠加） | 高（两套 UI/认证） |
| 并发写冲突面 | 小（单写者 + 双锁 + 版本校验） | 大（双写路径） | 小 |
| 推荐度 | **★★★★★ 推荐** | ★★ 备选（需前置治理） | ★ 仅原型 |

**选型结论**：推荐 **方案 A**，并把方案 C 降级为"Phase 0 只读调试原型"的可选手段（不入交付物），方案 B 仅在 §2.2 的 B1~B5 全部落地并有 `agents-hub` 侧配合改造时才重新评估。

### 2.4 交叉影响防护设计

#### 2.4.1 并发写与文件锁（`.ao/`、`~/.agent-skills-data/`）

【事实】skill 侧存在 `concurrency`（锁策略/并发写保护）子域；books/prompts 有版本账本 `versions.jsonl`（SHA-256）与 `restore` 非破坏性语义。

【推断】需构建**三层防护**（对应 V3 未核实前的最保守设计）：

| 层 | 机制 | 锁域 | 作用 |
|---|---|---|---|
| L1 插件内互斥 | 进程内 `sync.Mutex` / 单写者 goroutine，按 `(scope, kind, id)` 分桶 | 插件内存 | 消除同插件并发请求的竞态 |
| L2 跨进程文件锁 | `fcntl.flock`（【推断】插件侧用 Go `syscall.Flock` 或经由 CLI 侧的锁）作用于 `<stateRoot>/.locks/<scope>-<kind>.lock`（路径为【推断】命名，需 V3 核实对齐） | `~/.agent-skills-data/skills/agent-orchestration/`、`<workspace>/.ao/` | 与 CLI 手工操作、其他进程互斥；**不触碰 `.agents`** |
| L3 乐观版本校验 | 写请求必须携带 `expectedVersion`（books: `YYYYMMDD-NNN` + sha256；prompts: 版本 id 或文件 sha256【待验证项】） | 数据记录 | 即使锁失效，也能**拒绝过期写入**（409）而非静默覆盖 |

- 锁超时：`LOCK_TIMEOUT_MS`（建议 5000，【推断】），超时返回 `409 AO_LOCK_TIMEOUT`，不排队无限等待。
- 锁顺序：固定为 `scope lock -> kind lock -> id lock`，杜绝死锁（【推断】）。
- **写前快照**：任何 `update` 前强制 `snapshot`（或由 CLI 内部保证），使 `restore` 总能回到前一状态（事实：`restore` 非破坏性）。
- **`.ao/<id>/` 保留隔离**（`AO-EXT-001` 事实要求）：AO-Vis **不得**在 `<workspace>/.ao/` 下创建除 `.ao/books/`、`.ao/prompts/` 之外的目录；临时/缓存文件一律放 `AO_STATE_DIR` 或进程内存，**严禁写入 workspace**（与任务约束 C8 一致）。
- **.gitignore 保护**：`.ao/.gitignore` 自动忽略（事实）；AO-Vis 不得修改 `.ao/.gitignore`，也不得在 `.ao/` 外落任何文件。

#### 2.4.2 凭据脱敏与只读 / 引用边界

【事实】凭据位于 `~/.agent-skills-data/shared/credentials.env`，**永不落盘日志**；prompts 的 `{{name}}` 替换**不读 env / 不读凭据**。

设计规则：

- **D1 单向可见**：UI 只显示"键名 + 是否已设置（boolean）"，**永不返回、永不渲染、永不传输值**；不提供任何"显示明文"开关。
- **D2 编辑禁止**：AO-Vis **不提供 `credentials.env` 的写接口**（Phase 1~3 均不提供）。需要修改凭据时给出明确指引（由宿主环境变量或运维流程处理）。
- **D3 全链路日志脱敏**：请求/响应日志、审计记录、错误消息一律经过 `redact()`；对形如 `*_KEY|*_TOKEN|*_SECRET|*_PASSWORD|*_CREDENTIAL*` 的键名**强制替换为 `***`**（规则表为【推断】，需按 V7 的实际键名清单校正）；错误消息中禁止回显子进程 stdout 原文（仅保留退出码 + 归一化错误码）。
- **D4 子进程环境隔离**：调用 `agentctl.py` 时**最小化 env**，不把 LWT 的平台会话令牌、Cookie 透传给子进程（【推断】这是最容易被忽略的泄漏面）。
- **D5 `render` 的边界**：`prompts render` 仅允许传入**显式白名单**的变量；若渲染结果中检测到疑似凭据模式（如长随机串），只在**服务端**告警、前端只显示"已检测到疑似敏感内容，已隐藏"，不回显正文（【推断】需与 `render` 的实际输出契约对齐，见 V1）。

#### 2.4.3 端口与 Ingress 路由隔离

- 【事实】已占用：18084 / 18096 / 18097 / 18098 / 18101 / 18104；`mcp-bridge` 走路径 `/plugins/mcp-bridge`。
- 【推断】AO-Vis 使用**独立端口**（候选 18105，需 V4 核实未占用），Ingress 路由建议 `/plugins/ao-vis`（前缀命名规则需 V4 确认）。
- **不共享**任何既有插件的 Ingress 前缀，**不复用** `agents-hub` 的 ServiceHost（避免其生命周期与 AO-Vis 耦合）。
- 前端所有请求走**相对路径**（同源），不硬编码端口，避免容器端口映射变化导致的跨域/鉴权失效。
- 仅暴露**一个 HTTP 面**：静态资源 + `/api/ao/*`；**不开放**任何直连 `agentctl.py` 的通用透传端点（杜绝命令注入面，见 §3.4.2）。

#### 2.4.4 容器与宿主机路径映射（`AGENT_SKILLS_HOME` / `AO_STATE_DIR`）

【事实】状态根解析优先级：`AO_STATE_DIR` > `AGENT_SKILLS_HOME` 重定向 > 默认 `~/.agent-skills-data/skills/agent-orchestration/`；books/prompts 另有 `AO_BOOKS_DIR` / `AO_PROMPTS_DIR` 覆盖。

设计：

1. **单一解析器（PathResolver）**：启动时解析并**缓存**实际生效根，供 `/api/ao/health` 输出（仅返回**逻辑角色 → 是否可读/可写/是否存在**，**不返回宿主机绝对路径明文**给前端【推断】以降低信息泄漏）。
2. **可见性自证**：健康检查对每个根做 `stat` + 一次只读列举（如 `profiles list`）。若不可见 → 进入 **只读降级模式（Degraded Read-Only）**，所有写端点返回 `503 AO_ROOT_NOT_VISIBLE`。
3. **路径映射表（可选）**：若容器内路径与宿主机路径不同（V5 未核实），在插件配置中声明 `host -> container` 映射，**仅服务端使用**，前端只看到逻辑 ID。
4. **符号链接防护**：所有路径校验在 `realpath` 之后进行前缀匹配（防 `..`、符号链接逃逸）。
5. **workspace 选择**：AO 的 `<workspace>/.ao/` 是**多工作区**语义（Phase 3 支持切换）。Phase 1 仅支持**配置中的单个默认工作区**，并在 UI 明示当前工作区（避免"改错工作区"这一高危误操作）。

#### 2.4.5 对 `AO-DEP-001` 与 `AO-EXT-001` 门禁的零侵入保障

| 门禁 | 要求（事实） | 本方案如何保证 |
|---|---|---|
| `AO-DEP-001` | 仅 Python 标准库 | AO-Vis **不向 skill 添加任何 Python 代码**；插件侧为 Go/Bash + 静态前端。若未来必须在插件侧加辅助脚本，也必须用标准库并放在**插件目录**（不在 skill 目录） |
| `AO-ARCH-001` | `commands -> features -> infra -> shared` | 不新增 skill 模块 → 分层图不变 |
| `AO-EXT-001` | 默认关闭、惰性加载、Fail-Open、`.ao/<id>/` 隔离、核心主干零静态 import | AO-Vis 是**外部消费者**，不 import 任何 skill 模块；自身默认关闭（插件需显式启用）；子进程调用失败按 Fail-Open 处理（只读降级而非阻断编排）；不写 `.ao/<id>/` |
| `scripts/check.py` / `gates.py` | 门禁需保持通过 | 交付验收必须包含：改动后 `scripts/check.py --profile pr` 与 `scripts/gates.py` **全绿**；`gen_arch_maps.py --check` 无差异（因为 skill 侧零改动，预期天然通过） |

**关键设计原则**：AO-Vis 对 skill 的关系是 **"只调用、不嵌入"（call-only, never-embed）**。这条原则把 §2.4.5 的全部门禁风险收敛为"无改动 = 无风险"。

---

## 3. 可行性、架构设计与设计模式权衡

### 3.1 四大管理域的功能拆解与逻辑边界

| 域 | 事实数据源/命令 | 可视化功能（Phase 1） | 可视化功能（Phase 2+） | 逻辑边界（不做） |
|---|---|---|---|---|
| **配置 Config & Profiles** | `profiles list\|show\|validate`；`assets/modes.default.json`；`assets/extensions.json`；`advisor`（Jev 配置）；`concurrency`；`credentials.env`（只读） | 只读浏览 profiles 列表/详情；`validate` 一键体检并展示结果；modes/extensions 只读展示（含三型 `workspace`/`diagnostic`/`cli` 与默认关闭状态） | 结构化表单编辑（仅 JSON 字段级 diff）；`concurrency` 锁策略只读解释；凭据**键名/是否已设置**清单 | 不编辑 `credentials.env`；不调用 LLM；不管理模型渠道（属 ai-gateway） |
| **经验书 Books** | `shared/books/` + `<ws>/.ao/books/`（局部优先）；`init/add/update/snapshot/list/search/show/history/diff/restore/reindex/lint/recommend/bundle/compose`；版本 `YYYYMMDD-NNN` + `.snapshot.md` + `.diff` + `versions.jsonl` | 列表/搜索/详情（Markdown + frontmatter 只读渲染）；历史版本列表；**只读** diff 查看；lint 结果展示 | Markdown 编辑（保留原始 EOL）；提交=update+snapshot；restore（非破坏性）；reindex；compose/bundle 组合预览；recommend | 不做全文语义检索服务（用 `search` 命令结果）；不跨工作区批量迁移（Phase 3 再评估） |
| **提示词 Prompts** | `shared/prompts/` + `<ws>/.ao/prompts/`；`<name>.json` manifest（契约 `assets/schemas/prompt.schema.json`）+ `<name>.md`（保留原始 EOL）；`{{name}}` 单遍替换；`.history/<safe-slug>__<sha8>/` | 列表/搜索/详情（manifest 字段 + 模板正文）；schema 校验状态；**只读** render 预览（显式变量） | 双文件协同编辑（json + md）；render 变量表单（白名单）；compose；diff/restore；lint | 不读写 `.agents`（属 agents-hub）；替换**不读 env/凭据**（事实约束，不可扩展） |
| **工具与运行面 Tools/Adapters/Extensions/Diagnostics** | CLI 适配器（claude/cmdc/codex/opencode/kimi/pi/qwen/agy/aitool-cli/ssh-cli/acp-http/api）；`verify --profile <id> [--level l0\|l1\|l2]`；`ready --auto-verify`；`bench`；`assets/extensions.json`；`gui-bridge`（默认关闭）；`audit --diagnose`；`ab`；`board`/`context`/`worktree` | 适配器清单（能力矩阵只读）；`verify` 按 level 触发并展示结果（带超时、并发限制）；`audit --diagnose` 只读诊断；extensions 三型状态 | `ready --auto-verify` 汇总视图；`bench` 历史只读；`ab` 对照评测只读；board/context 只读视图 | 不安装工具（属 tool-manager）；不纳管 MCP（属 mcp-bridge）；不实现 ACP 协议（属 acp-http）；不提交/取消任务（属 aitoolcli-web） |

**逻辑边界总则**：AO-Vis = **AO 自有数据与自有命令的"薄视图 + 受控写入"**。凡属于"宿主机能力"（工具安装）、"网络能力"（网关/ACP/MCP）、"Agent 行为"（全局提示词/UI 助手）的，一律外链或只读引用。

### 3.2 按变化点评估设计模式（收益 vs 复杂度）

原则：**KISS / YAGNI** —— 只对**已识别的高频变化点**引入模式，其余保持直白代码。

| 变化点 | 模式 | 收益 | 复杂度 | 结论 |
|---|---|---|---|---|
| 适配不同 `agentctl.py` 子命令输出形状（V1/V2 未核实、可能演进） | **适配器 Adapter** | 把"CLI 文本/JSON → 领域对象"的转换收敛到单一层；契约演进只改适配器 | 低（每域 1 个适配器） | ✅ **采用**（核心） |
| 四大域的读/写/校验流程差异 | **策略 Strategy**（`DomainPolicy`：可写路径白名单、版本取值方式、锁域、脱敏规则） | 新增域不改主干；把 §2.4 的安全规则**集中可审计** | 中 | ✅ **采用**（但仅 4 个实现，避免过度抽象） |
| 写操作前置校验（参数白名单 → 路径校验 → 版本校验 → 加锁 → 快照 → 执行 → 记审计） | **责任链 Chain of Responsibility**（或等价 middleware 切片） | 安全规则可插拔、顺序显式、单点测试 | 中 | ✅ **采用**（等价 middleware，Go 中即 HTTP 中间件链；无需引入框架） |
| 经验书/提示词版本生命周期（草稿→校验→快照→发布→被取代→恢复） | **状态机 State Machine** | 非法转换被拒（如"未校验不可发布"）；与 lint/diff/restore 语义对齐 | 中 | ✅ **采用**（轻量枚举 + 转换表，不引库） |
| 领域对象创建（Book/Prompt/Profile 对象装配 + 默认值） | **工厂 Factory** | 统一默认值（EOL、frontmatter 结构、scope 解析） | 低 | ⚠️ **按需**：仅 1 个小工厂函数即可，**不建工厂类层次** |
| 可选的横切能力（审计、耗时统计、缓存） | **装饰器 Decorator** | 不改核心逻辑叠加能力 | 低 | ⚠️ **降级采用**：用 middleware/包装函数，不建装饰器类体系 |
| 状态变更通知（UI 刷新、多标签页同步） | **观察者 Observer** | 松耦合推送 | 中高（需 SSE/轮询、生命周期管理） | ⚠️ **Phase 3 再评估**；Phase 1/2 用**前端显式刷新 + 短 TTL 读缓存**（YAGNI） |
| 经验书/提示词的 `compose`/`bundle` 组合 | **组合 Composite** | 树形组合语义 | 中 | ⚠️ **不自行实现**：组合逻辑已由 `books compose`/`prompts compose` 提供（事实），可视化层只展示其结果 —— **避免第二套组合语义** |
| 存储后端差异（全局 vs workspace 局部，局部优先） | **策略 + 解析器** | 优先级规则集中 | 低 | ✅ **采用**（并入 DomainPolicy） |

**明确拒绝的模式**：观察者（Phase 1/2）、完整 Composite 树实现、通用 Repository/UnitOfWork 抽象、依赖注入容器。理由：四大域数据量小（文件系统级）、变化点已由 CLI 吸收，抽象成本高于收益。

### 3.3 现有基础设施复用与业界方案对比

**可复用基础设施（【事实】+【推断】）**：

| 能力 | 复用来源 | 说明 |
|---|---|---|
| 插件托管、端口注册、Ingress | LWT `plugin.json`（manifestVersion=3） | 【事实】不新建进程模型 |
| 鉴权 | 平台会话（`authMode: "inherit"` / `platform_session`） | 【事实】不新增认证面 |
| 前端 | Vanilla ESM + CSS Variables，零构建 | 【事实】与 LWT 设计体系一致 |
| 代码/文本编辑 | Monaco / CodeMirror（【待验证项 V8】：是否可复用 LWT 内置资源；否则用 `<textarea>` + 行号装饰作为 MVP） | Phase 2 引入 |
| 业务契约 | `agentctl.py` JSON CLI | 【事实】唯一数据入口 |
| 结构化校验 | `assets/schemas/prompt.schema.json`（事实） | 前端可做**只读** schema 展示与提示；**最终校验仍在 skill 侧** |

**与业界方案对比**：

| 方案 | 定位 | 可借鉴 | 不适合直接采用的原因 |
|---|---|---|---|
| **Promptfoo** | Prompt 评测/回归（YAML 配置 + 断言 + 报告） | 断言式校验、批量 eval 报告视图 | 【推断】引入 Node 运行时与第三方依赖，违反零构建与 C1/C7；评测能力与 `agent-orchestration` 的 `ab`/`bench` 重叠，且与 `ai-gateway` 职责冲突 |
| **Langfuse** | LLM 可观测性（trace/成本/评分）+ Prompt 管理 | Prompt 版本与标签（label/production）概念、Diff UI 交互范式 | 【推断】需要独立数据库 + 服务端部署，运维成本高；trace/成本属 `ai-gateway`/`aitoolcli-web` 域；离线/本地优先场景过重 |
| **Dify** | 低代码 LLM 应用编排平台 | 表单化变量渲染、可视化节点编排 | 【推断】重平台，自带账号/数据库/向量库；与 LWT 插件模型重复；"编排"语义与 AO 的 **CLI 编排**（进程/适配器/工作区）不同层，易造成概念混淆 |
| **本地 Git-backed 配置面板**（如各类 dotfiles/config 面板） | 文件即配置 + Git 历史 + 表单编辑 | **最贴近本方案**：文件即事实来源、乐观并发、Diff 优先、Git/账本做版本 | 需注意：AO 已有自己的版本账本（`versions.jsonl` + `.snapshot.md` + `.diff`）与 `restore` 语义，**不应再叠加一层 Git 作为主版本机制**（双版本源），Git 只作为用户侧可选的外部备份 |

**结论**：采用"**本地 Git-backed 配置面板**"的产品范式（文件即事实、Diff 优先、乐观并发），但**能力全部由既有 CLI 提供**，不引入 Promptfoo/Langfuse/Dify 的任何运行时。UI 交互可参考 Langfuse 的版本/标签与 Diff 布局（纯设计借鉴，无代码依赖）。

### 3.4 性能、安全与架构影响

#### 3.4.1 性能

| 关注点 | 风险 | 缓解（KISS 优先） |
|---|---|---|
| 子进程启动开销（每次读一个列表） | 【推断】每次 `python -I -B` 启动 + 导入为百毫秒量级 | 读接口加**短 TTL 内存缓存**（建议 2~5s，【推断】）+ 写操作**主动失效**；列表接口合并（一次 CLI 调用返回域内清单） |
| 高频轮询 | 请求风暴 | 前端仅**显式刷新 + 页面切换时刷新**；Phase 1 不引入 SSE（YAGNI） |
| `verify` / `bench` 耗时 | 请求超时、进程堆积 | 独立超时（【推断】verify 单 profile 30s）；**并发上限**（建议 2，【推断】）；不阻塞其他读接口；长任务以"启动 → 轮询结果"两段式（Phase 2） |
| 大文件编辑（长 Markdown） | 前端卡顿 | 前端虚拟化非目标；采用 `<textarea>`/编辑器原生能力；服务端不做全文解析（只用 `show` 输出） |
| 多请求并发写 | 数据损坏 | §2.4.1 三层锁 |

#### 3.4.2 安全（威胁 → 控制）

| 威胁 | 控制 |
|---|---|
| **命令注入** | ① **绝不使用 shell**（Go `exec.Command(name, args...)`，无 `sh -c`）；② 子命令**枚举白名单**（`profiles/books/prompts/verify/ready/audit/reindex/lint/render/compose/diff/restore/snapshot` 等），请求体中的 `command` 字段只能映射到白名单内的**固定 argv 模板**；③ 所有用户输入作为**独立 argv 元素**传入，且拒绝以 `-` 开头的值（防选项注入）；④ **不提供**任意参数透传端点；⑤ 解释器与脚本路径来自**服务端配置**，绝不来自请求 |
| **路径穿越** | ① 逻辑 ID 正则 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，显式拒绝 `..`、`/`、`\`、NUL、绝对路径、`~`；② `realpath` 后做**根前缀白名单**匹配；③ 拒绝符号链接目标越界；④ 可写根仅限 §2.2 B1 列出的四类；⑤ `.agents` 与 `.ao/<id>/` 永久拒绝 |
| **凭据泄漏** | §2.4.2 D1~D5；审计与错误消息统一 `redact()`；响应 DTO **不含**任何凭据值字段（结构性保证，而非过滤器） |
| **XSS（Markdown 渲染）** | 前端 Markdown 渲染**禁用原始 HTML**，仅白名单标签；【推断】若使用第三方渲染器需自行审查，否则用最小自研渲染（MVP 可直接纯文本 + 等宽显示） |
| **CSRF** | 复用平台会话鉴权；所有写请求要求**自定义头**（如 `X-AO-Request: 1`）+ 同源校验；不接受跨源 `Origin`（【推断】需与 LWT 平台会话机制对齐） |
| **审计缺失** | 所有写操作写审计记录（内存环形缓冲 + 可选落盘到 `AO_STATE_DIR` 下的审计文件；**不写 workspace**），字段：时间、操作、域、ID、`expectedVersion`→`newVersion`、结果码、调用者（平台会话标识，不含令牌明文） |
| **并发破坏** | §2.4.1 三层锁 + 写前快照 + 409 冲突返回最新版本供前端合并 |
| **DoS/资源耗尽** | 请求体大小上限、超时、并发上限、禁止无界 `search` 结果集（分页 + 上限） |

#### 3.4.3 架构影响

- 对 `agent-orchestration`：**零代码改动**，零新增依赖，门禁天然通过（§2.4.5）。
- 对 LWT：新增 1 个插件（1 个端口 + 1 个 Ingress 前缀），符合现有插件范式；无跨插件耦合。
- 对前端：新增 1 个 Vanilla ESM 页面组（零构建），可复用 CSS Variables 主题。
- 长期风险：**JSON 契约漂移**（V1/V2）是主要演进风险 → 用适配器层 + 宽容解析 + 版本探测（`/api/ao/health` 返回 skill 版本信息【待验证项】）缓解。
- 次要风险：若未来 `agents-hub` 也要展示 AO 数据，必须按 B5 走接口而非文件。

---

## 4. 系统建模与核心契约

### 4.1 C4 / 组件交互图

```mermaid
flowchart LR
  subgraph Browser["浏览器 (同源, 平台会话)"]
    UI["AO-Vis 前端<br/>Vanilla ESM + CSS Variables"]
  end

  subgraph LWT["LWT WebHost (.NET 10) + Ingress"]
    ING["Ingress 路由<br/>/plugins/ao-vis"]
    AUTH["平台会话鉴权<br/>platform_session"]
  end

  subgraph Plugin["AO-Vis 插件 (Go 单进程, 候选端口 18105)"]
    API["REST API 层<br/>/api/ao/*"]
    MW["中间件链<br/>参数白名单 -> 路径校验 -> 版本校验 -> 锁 -> 快照 -> 审计"]
    ADP["适配器层 Adapter<br/>CLI JSON -> 领域 DTO"]
    POL["DomainPolicy 策略<br/>可写根/锁域/脱敏规则"]
    CACHE["读缓存 (短 TTL, 写后失效)"]
  end

  subgraph Skill["agent-orchestration skill (只调用, 不嵌入)"]
    CLI["agentctl.py<br/>python -I -B"]
    GATES["check.py / gates.py<br/>AO-DEP-001 / AO-EXT-001"]
  end

  subgraph FS["文件系统根 (服务端可见)"]
    STATE["AO_STATE_DIR / AGENT_SKILLS_HOME<br/>~/.agent-skills-data/skills/agent-orchestration/"]
    SHARED["shared/books, shared/prompts<br/>credentials.env (只读)"]
    WSAO["&lt;workspace&gt;/.ao/<br/>books, prompts (局部优先)"]
    AGENTS[".agents (只读探测, 禁写)"]
  end

  subgraph Sibling["同级插件 (只读引用 / 外链)"]
    HUB["agents-hub :18084"]
    GW["ai-gateway :18096"]
    TM["tool-manager :18098"]
    ACP["acp-http :18104"]
    AIT["aitoolcli-web :18101"]
    MCP["mcp-bridge /plugins/mcp-bridge"]
    UIA["ui-assistant :18097"]
  end

  UI --> ING --> AUTH --> API --> MW --> ADP
  MW --> POL
  API --> CACHE
  ADP --> CLI
  CLI --> STATE
  CLI --> SHARED
  CLI --> WSAO
  POL -. "只读 stat / 冲突探测" .-> AGENTS
  UI -. "外链跳转" .-> HUB
  UI -. "外链跳转" .-> GW
  UI -. "外链跳转" .-> TM
  UI -. "外链跳转" .-> AIT
  UI -. "外链跳转" .-> UIA
  ADP -. "只读连通性探测 (可选, 有超时)" .-> ACP
  CLI -. "门禁保持全绿" .-> GATES
  MCP -. "无交集" .- API
```

### 4.2 核心编辑与发布时序图（含并发锁 / 版本校验 / reindex / lint）

```mermaid
sequenceDiagram
  autonumber
  participant U as "用户 (AO-Vis 前端)"
  participant API as "AO-Vis REST"
  participant MW as "中间件链 (校验/锁/审计)"
  participant ADP as "适配器 Adapter"
  participant CLI as "agentctl.py"
  participant FS as "AO 数据根"

  U->>API: "GET /api/ao/books/{id} (只读详情)"
  API->>ADP: "show(id, scope)"
  ADP->>CLI: "books show <id> --json"
  CLI->>FS: "读 frontmatter + 正文 + 版本账本"
  CLI-->>ADP: "UTF-8 JSON (含 version, sha256, body, EOL)"
  ADP-->>API: "领域 DTO + etag=version+sha256"
  API-->>U: "200 + ETag"

  U->>API: "PUT /api/ao/books/{id} (If-Match: ETag, body, summary)"
  API->>MW: "进入写链"
  MW->>MW: "1 参数白名单 + 逻辑 ID 正则 + realpath 前缀校验"
  MW->>MW: "2 获取锁 (L1 内存互斥 -> L2 flock <root>/.locks/*.lock)"
  MW->>ADP: "3 读取当前版本 (fresh, 绕过缓存)"
  ADP->>CLI: "books show <id>"
  CLI-->>ADP: "当前 version / sha256"
  alt "版本不一致 (409 冲突)"
    MW-->>U: "409 AO_VERSION_CONFLICT + 最新版本 + 服务端 diff"
  else "版本一致"
    MW->>ADP: "4 写前快照 snapshot"
    ADP->>CLI: "books snapshot <id>"
    CLI->>FS: "写 .snapshot.md + versions.jsonl 追加 SHA-256"
    CLI-->>ADP: "snapshotVersion=YYYYMMDD-NNN"
    MW->>ADP: "5 提交更新 update"
    ADP->>CLI: "books update <id> --file <staged> (stdin/临时目录在 AO_STATE_DIR)"
    CLI->>FS: "写 .md / .json (保留原始 EOL)"
    CLI-->>ADP: "newVersion + forward unified .diff"
    MW->>ADP: "6 lint 校验"
    ADP->>CLI: "books lint <id>"
    CLI-->>ADP: "lint 结果 (ok | findings[])"
    alt "lint 失败"
      MW->>ADP: "自动 restore 到 snapshotVersion"
      ADP->>CLI: "books restore <id> --version <snapshotVersion>"
      CLI-->>ADP: "非破坏性回滚完成"
      MW-->>U: "422 AO_LINT_FAILED + findings + 已自动回滚"
    else "lint 通过"
      MW->>ADP: "7 reindex"
      ADP->>CLI: "books reindex"
      CLI->>FS: "重建索引 (不动正文)"
      CLI-->>ADP: "indexed=N"
      MW->>MW: "8 写审计记录 (redact 后) + 失效读缓存"
      MW-->>U: "200 { newVersion, diff, lint: ok, index: ok }"
    end
    MW->>MW: "释放锁 (defer)"
  end
```

> 说明：`update` 的暂存文件写入 `AO_STATE_DIR` 下临时区（**不写 workspace**）；若 `agentctl.py` 支持从 stdin 读取则可省去暂存（【待验证项 V1】）。

### 4.3 经验书 / 提示词版本与审核状态机

```mermaid
stateDiagram-v2
  [*] --> Draft: "init / add (创建条目)"
  Draft --> Validating: "提交校验 (lint + schema)"
  Validating --> Rejected: "lint/schema 失败"
  Rejected --> Draft: "修正后重新提交"
  Validating --> Snapshot: "校验通过 -> snapshot"
  Snapshot --> Staged: "update 写入暂存 (保留原始 EOL)"
  Staged --> Validating: "再次 lint"
  Staged --> Published: "用户确认发布 (仅限已验证版本)"
  Published --> Superseded: "新版本发布 (YYYYMMDD-NNN 递增)"
  Published --> Restoring: "restore 到历史版本"
  Superseded --> Restoring: "restore 到历史版本"
  Restoring --> Published: "非破坏性恢复完成 (生成新版本号)"
  Published --> Diffing: "查看 forward unified .diff"
  Diffing --> Published: "关闭 diff"
  Published --> Archived: "bundle / 归档 (只读留痕)"
  Archived --> [*]
  Rejected --> [*]: "放弃"
```

> 说明：`Draft/Validating/Snapshot/Staged/Published/Superseded/Restoring/Archived` 为本方案引入的**逻辑状态**（【推断】），映射到事实命令：`init/add`、`lint`、`snapshot`、`update`、`restore`、`diff`、`bundle`。"审核/发布确认"环节为**设计建议**（事实包未包含人工审核流程），因此**不引入独立审批人角色**，仅做"操作者二次确认 + 写前快照"（KISS）。

### 4.4 数据流与存储分层 DFD / ER 关系图

```mermaid
erDiagram
  WORKSPACE ||--o| AO_LOCAL_STATE : "拥有"
  AO_LOCAL_STATE ||--o{ BOOK : "局部覆盖 (局部优先)"
  AO_LOCAL_STATE ||--o{ PROMPT : "局部覆盖 (局部优先)"
  AO_STATE_ROOT ||--|| SHARED_ROOT : "同属 agent-skills-data"
  SHARED_ROOT ||--o{ BOOK : "全局条目"
  SHARED_ROOT ||--o{ PROMPT : "全局条目"
  SHARED_ROOT ||--|| CREDENTIAL_ENV : "只读引用 (永不回显)"
  BOOK ||--o{ BOOK_VERSION : "版本账本"
  BOOK_VERSION ||--o| SNAPSHOT_FILE : "周期 .snapshot.md"
  BOOK_VERSION ||--o| DIFF_FILE : "forward unified .diff"
  PROMPT ||--|| PROMPT_MANIFEST : "name.json (prompt.schema.json)"
  PROMPT ||--|| PROMPT_TEMPLATE : "name.md (保留原始 EOL)"
  PROMPT ||--o{ PROMPT_VERSION : ".history/<safe-slug>__<sha8>/"
  PROFILE ||--o{ ADAPTER_CAPABILITY : "verify 结果"
  PROFILE }o--|| MODE : "引用 modes.default.json"
  EXTENSION }o--|| MODE : "extensions.json (三型: workspace/diagnostic/cli)"
  AUDIT_RECORD }o--|| WORKSPACE : "作用域"
  LOCK }o--|| AO_STATE_ROOT : "锁域 (不触碰 .agents)"

  WORKSPACE {
    string id "逻辑工作区 ID (非绝对路径)"
    string stateScope "global | workspace"
  }
  BOOK {
    string slug "逻辑 ID (正则白名单)"
    string scope "workspace(局部优先) | global"
    string title "frontmatter"
    string currentVersion "YYYYMMDD-NNN"
    string sha256 "账本校验值"
  }
  BOOK_VERSION {
    string version "YYYYMMDD-NNN"
    string sha256 "内容摘要"
    string snapshotRef "周期快照引用"
    string diffRef "forward unified diff"
  }
  PROMPT {
    string name "逻辑 ID"
    string kind "workspace (默认关闭扩展)"
    string scope "workspace | global"
    string manifestRef "name.json"
    string templateRef "name.md"
  }
  PROMPT_VERSION {
    string historyDir "safe-slug__sha8"
    string sha256 "模板摘要"
  }
  PROFILE {
    string id "profile 标识"
    string adapter "claude|cmdc|codex|opencode|kimi|pi|qwen|agy|aitool-cli|ssh-cli|acp-http|api"
    string verifyLevel "l0 | l1 | l2"
  }
  CREDENTIAL_ENV {
    string keyName "仅键名可见"
    boolean isSet "是否已设置 (不返回 value)"
  }
  EXTENSION {
    string id "扩展标识"
    string type "workspace | diagnostic | cli"
    boolean defaultEnabled "默认关闭"
  }
  AUDIT_RECORD {
    string ts "时间"
    string action "域/操作"
    string targetId "逻辑 ID"
    string resultCode "200|409|422|503"
  }
  LOCK {
    string lockKey "scope-kind-id"
    string holder "请求标识"
    int ttlMs "超时"
  }
```

**存储分层（DFD 视角）**：

```mermaid
flowchart TB
  subgraph L0["表现层 (浏览器)"]
    P1["只读视图 / 编辑器 / Diff 视图"]
  end
  subgraph L1["应用层 (AO-Vis 插件)"]
    A1["REST + 中间件链"]
    A2["读缓存 (内存, 短 TTL)"]
    A3["审计缓冲 (内存/可选落盘 AO_STATE_DIR)"]
  end
  subgraph L2["适配层 (Adapter)"]
    D1["CLI 调用器 (argv 白名单, 无 shell)"]
  end
  subgraph L3["领域实现层 (skill, 只调用不嵌入)"]
    S1["commands -> features -> infra -> shared"]
  end
  subgraph L4["数据层"]
    F1["AO_STATE_DIR (账本/锁/临时)"]
    F2["shared/books, shared/prompts"]
    F3["<workspace>/.ao/books, .ao/prompts"]
    F4["credentials.env (只读, 仅键名)"]
    F5[".agents (只读冲突探测, 禁写)"]
  end
  P1 --> A1 --> A2 --> D1 --> S1
  A1 --> A3
  S1 --> F1
  S1 --> F2
  S1 --> F3
  A1 -. "仅键名/是否存在" .-> F4
  A1 -. "只读探测" .-> F5
```

### 4.5 关键判定表

**表 1：作用域解析与写冲突判定表**

| # | 局部存在 `<ws>/.ao/<kind>/<id>` | 全局存在 `shared/<kind>/<id>` | 解析结果（读） | 写操作默认目标 | 冲突判定 |
|---|---|---|---|---|---|
| 1 | 是 | 否 | **workspace 局部**（局部优先，事实） | workspace 局部 | 无冲突，允许写 |
| 2 | 否 | 是 | global | **global**（需 UI 明示） | 无冲突，允许写；提示"将影响所有工作区" |
| 3 | 是 | 是 | **workspace 局部**（遮蔽全局，事实） | 请求必须显式声明 `scope`；缺省=workspace | **遮蔽冲突**：UI 显示"全局同名条目已被遮蔽"；允许分别编辑，但需二次确认 |
| 4 | 否 | 否 | 404 | 拒绝 | 409/404 `AO_NOT_FOUND` |
| 5 | 任意 | 任意 | — | 请求 `expectedVersion` ≠ 当前版本 | **409 `AO_VERSION_CONFLICT`**，返回最新版本 + 服务端 diff，不写 |
| 6 | 任意 | 任意 | — | 目标路径 `realpath` 不在白名单根内 / 命中 `.agents` / 命中 `.ao/<id>/` | **403 `AO_PATH_FORBIDDEN`** |
| 7 | 任意 | 任意 | — | 锁获取超时 | **409 `AO_LOCK_TIMEOUT`**，不排队 |
| 8 | 任意 | 任意 | — | 根不可见（容器路径映射失败） | **503 `AO_ROOT_NOT_VISIBLE`**，进入只读降级 |

**表 2：凭据展示与编辑安全判定表**

| # | 对象/字段 | 前端可见 | 可编辑 | 服务端返回 | 日志/审计 | 说明 |
|---|---|---|---|---|---|---|
| 1 | `credentials.env` **键名** | ✅ | ❌ | 仅键名列表 | 脱敏后记录"读取键名清单" | 用于判断"是否已配置" |
| 2 | `credentials.env` **值** | ❌ | ❌ | **结构性不返回**（DTO 无此字段） | **永不记录**（事实：凭据永不落盘日志） | 无任何"显示明文"开关 |
| 3 | 环境变量中的凭据 | ❌ | ❌ | 不返回 | 永不记录 | 子进程 env 最小化，不透传平台令牌 |
| 4 | prompts `{{name}}` 变量值 | 用户显式输入 | ✅（白名单变量） | 仅返回渲染结果 | 记录"渲染"事件，**不记录变量值** | 事实：替换不读 env/凭据 |
| 5 | render 结果疑似凭据 | ⚠️ 仅提示 | — | 服务端告警 + 前端显示"疑似敏感，已隐藏" | 记录"疑似敏感已拦截" | 【推断】需按 V1 对齐 render 契约 |
| 6 | `profiles show` 中的敏感字段 | ❌ | ❌ | `redact()` 后返回 | 脱敏后记录 | 键名模式规则见 §2.4.2 D3 |
| 7 | 审计记录中的调用者身份 | 只读可见 | ❌ | 平台会话标识（无令牌明文） | 落审计 | 便于追溯 |
| 8 | 错误消息中的子进程 stdout | ❌ | — | 仅退出码 + 归一化错误码 | 不记录原文 | 防 stdout 夹带敏感内容 |

**表 3：方案形态选择判定表（复核用）**

| 条件 | 选方案 A | 选方案 B | 选方案 C |
|---|---|---|---|
| 必须零侵入 skill 门禁 | ✅ 必需 | ❌ 风险 | ✅ |
| 平台会话鉴权必须复用 | ✅ | ✅ | ❌ |
| 与 agents-hub 边界必须清晰 | ✅ | ❌ | ✅ |
| 需要交付给最终用户 | ✅ | ✅ | ❌（仅原型） |
| 团队拒绝新增端口 | ⚠️ 需协商 | ✅ | ✅ |

### 4.6 核心 REST API / JSON Schema 契约

统一响应包（Envelope）：

```json
{
  "ok": true,
  "data": {},
  "warnings": [],
  "error": null,
  "meta": { "requestId": "…", "durationMs": 0, "cliExitCode": 0, "aoSchemaVersion": "v1" }
}
```

统一错误对象：

```json
{
  "ok": false,
  "data": null,
  "warnings": [],
  "error": { "code": "AO_VERSION_CONFLICT", "message": "…", "detail": { "expectedVersion": "…", "currentVersion": "…" } },
  "meta": { "requestId": "…", "durationMs": 0, "cliExitCode": 1, "aoSchemaVersion": "v1" }
}
```

**错误码表**：`AO_BAD_REQUEST`(400)、`AO_PATH_FORBIDDEN`(403)、`AO_NOT_FOUND`(404)、`AO_VERSION_CONFLICT`(409)、`AO_LOCK_TIMEOUT`(409)、`AO_LINT_FAILED`(422)、`AO_CLI_FAILED`(502)、`AO_CLI_TIMEOUT`(504)、`AO_ROOT_NOT_VISIBLE`(503)、`AO_UNSUPPORTED`(501)。

#### 4.6.1 配置域

| 方法 | 路径 | 语义 | 对应 CLI |
|---|---|---|---|
| GET | `/api/ao/config` | 汇总只读配置（modes / extensions / advisor / concurrency / 根可见性） | 【推断】无单一命令，由多个只读命令 + 文件只读拼装；需 V1 核实 |
| GET | `/api/ao/profiles` | profile 列表 | `profiles list` |
| GET | `/api/ao/profiles/{id}` | profile 详情（脱敏） | `profiles show` |
| POST | `/api/ao/profiles/{id}/validate` | 校验（只读、幂等） | `profiles validate` |
| GET | `/api/ao/credentials/keys` | 仅键名 + 是否已设置 | 【待验证项 V7】若无只读命令，则用只读文件解析（服务端，永不返回 value） |

`GET /api/ao/profiles/{id}` 响应 data 形状（字段名为示意，需 V1 对齐）：

```json
{
  "id": "string",
  "adapter": "claude|cmdc|codex|opencode|kimi|pi|qwen|agy|aitool-cli|ssh-cli|acp-http|api",
  "mode": "string",
  "concurrency": { "lockPolicy": "string" },
  "extensions": ["string"],
  "redactedFields": ["apiKey", "token"],
  "validate": { "status": "ok|warn|error", "findings": [] }
}
```

#### 4.6.2 经验书域（Books）

| 方法 | 路径 | 语义 | 对应 CLI |
|---|---|---|---|
| GET | `/api/ao/books?scope=&q=&page=&size=` | 列表/检索 | `books list` / `books search` |
| GET | `/api/ao/books/{id}?scope=` | 详情（含 `ETag`） | `books show` |
| GET | `/api/ao/books/{id}/history` | 历史版本 | `books history` |
| GET | `/api/ao/books/{id}/diff?from=&to=` | 只读 diff | `books diff` |
| PUT | `/api/ao/books/{id}` | 安全编辑（`If-Match` 必填） | `snapshot` + `update` + `lint` + `reindex` |
| POST | `/api/ao/books/{id}/snapshot` | 手动快照 | `books snapshot` |
| POST | `/api/ao/books/{id}/restore` | 非破坏性恢复 | `books restore` |
| POST | `/api/ao/books/reindex` | 重建索引 | `books reindex` |
| POST | `/api/ao/books/lint` | 全量 lint | `books lint` |
| POST | `/api/ao/books/compose` | 组合预览（只读） | `books compose` |
| GET | `/api/ao/books/recommend?q=` | 推荐（只读） | `books recommend` |

`PUT /api/ao/books/{id}` 请求体：

```json
{
  "scope": "workspace|global",
  "expectedVersion": "YYYYMMDD-NNN",
  "expectedSha256": "hex",
  "content": "string (保留原始 EOL)",
  "summary": "string (<=200, 写入审计, 不参与内容)",
  "eol": "lf|crlf|preserve"
}
```

响应：

```json
{
  "id": "string",
  "scope": "workspace",
  "newVersion": "YYYYMMDD-NNN",
  "sha256": "hex",
  "diff": "unified diff (forward)",
  "lint": { "status": "ok", "findings": [] },
  "index": { "indexed": 0 },
  "snapshotVersion": "YYYYMMDD-NNN"
}
```

#### 4.6.3 提示词域（Prompts）

| 方法 | 路径 | 语义 | 对应 CLI |
|---|---|---|---|
| GET | `/api/ao/prompts?scope=&q=` | 列表/检索 | `prompts list` / `prompts search` |
| GET | `/api/ao/prompts/{name}?scope=` | 详情（manifest + template + `ETag`） | `prompts show` |
| PUT | `/api/ao/prompts/{name}` | 编辑（`If-Match` 必填；manifest 与模板双文件） | `snapshot` + `update` + `lint` + `reindex` |
| POST | `/api/ao/prompts/{name}/render` | 渲染预览（变量白名单） | `prompts render` |
| GET | `/api/ao/prompts/{name}/history` | 历史（`.history/<safe-slug>__<sha8>/`） | `prompts history` |
| GET | `/api/ao/prompts/{name}/diff` | 只读 diff | `prompts diff` |
| POST | `/api/ao/prompts/{name}/restore` | 非破坏性恢复 | `prompts restore` |
| POST | `/api/ao/prompts/compose` | 组合（只读） | `prompts compose` |
| POST | `/api/ao/prompts/lint` | lint（含 `prompt.schema.json` 校验） | `prompts lint` |
| POST | `/api/ao/prompts/reindex` | reindex | `prompts reindex` |

`PUT /api/ao/prompts/{name}` 请求体：

```json
{
  "scope": "workspace|global",
  "expectedVersion": "string",
  "expectedSha256": "hex",
  "manifest": { "...": "符合 assets/schemas/prompt.schema.json" },
  "template": "string (保留原始 EOL)",
  "summary": "string"
}
```

`POST /api/ao/prompts/{name}/render` 请求体（**变量严格白名单**，不读 env/凭据）：

```json
{ "scope": "workspace", "vars": { "name": "string" }, "allowSensitiveEcho": false }
```

#### 4.6.4 工具与运行面

| 方法 | 路径 | 语义 | 对应 CLI |
|---|---|---|---|
| GET | `/api/ao/tools` | 适配器清单 + 能力矩阵（只读） | 【推断】由 profiles/extensions 汇总；需 V1 |
| POST | `/api/ao/tools/verify` | 触发能力验证 | `verify --profile <id> [--level l0|l1|l2]` |
| GET | `/api/ao/tools/verify/{jobId}` | 查询验证结果（Phase 2 两段式） | 同上（异步封装） |
| POST | `/api/ao/tools/ready` | `ready --auto-verify` 汇总 | `ready --auto-verify` |
| GET | `/api/ao/tools/audit?diagnose=true` | 只读诊断 | `audit --diagnose` |
| GET | `/api/ao/tools/extensions` | 扩展三型状态（`workspace`/`diagnostic`/`cli`，默认关闭） | 读 `assets/extensions.json` |
| GET | `/api/ao/health` | 根可见性 + skill 可达性 + 只读降级标志 | 【推断】探针 |

`POST /api/ao/tools/verify` 请求/响应：

```json
{ "profile": "string", "level": "l0|l1|l2", "timeoutMs": 30000 }
```

```json
{
  "profile": "string",
  "level": "l1",
  "results": [ { "check": "string", "status": "pass|fail|skip", "message": "string (已脱敏)" } ],
  "summary": { "pass": 0, "fail": 0, "skip": 0 },
  "degraded": false
}
```

#### 4.6.5 契约缺陷分析（潜在风险与对策）

| # | 缺陷 | 影响 | 对策 |
|---|---|---|---|
| K1 | **CLI JSON 输出形状未核实**（V1） | 适配器可能解析失败，功能不可用 | Phase 1 第一步：只读采样并冻结**契约快照测试**（golden files 放测试目录，不放 workspace 运行路径） |
| K2 | **错误信息形态未知**（是否区分 stderr/exit code） | 错误码映射不准 | 只依赖 **exit code + 结构化字段**，不解析自然语言 message 做逻辑判断 |
| K3 | `expectedVersion` 语义在 prompts 侧不明确（books 有 `YYYYMMDD-NNN`，prompts 为 `.history/<safe-slug>__<sha8>/`） | 乐观并发在 prompts 侧可能退化 | 用**内容 sha256** 作为主 ETag（文件级），版本号仅作展示；若 CLI 不提供 sha，则由插件计算（只读） |
| K4 | `update` 若为"整文件覆盖"，可能与并发快照交错 | 数据不一致 | 严格 L1+L2 锁 + 写前 snapshot + lint 失败自动 restore（§4.2 时序） |
| K5 | `reindex` 可能耗时长、非幂等外观 | 请求超时 | reindex 异步化 + 结果轮询（Phase 2）；MVP 允许同步但带超时与降级提示 |
| K6 | `render` 输出可能包含敏感内容 | 泄漏 | 服务端敏感模式检测 + 默认 `allowSensitiveEcho=false`（§4.5 表 2 行 5） |
| K7 | 多工作区下 `scope` 解析歧义 | 写错工作区 | Phase 1 单工作区 + UI 固定横幅；Phase 3 才引入切换器，且切换需二次确认 |
| K8 | 缺少"批量"命令，列表需多次 CLI 调用 | 首屏慢 | 读缓存 + 单次 `list` 返回聚合信息；必要时串行合并（避免并发子进程风暴） |
| K9 | `search` 语义（是否全文/是否正则）未核实 | 检索体验不一致 | 前端标注"由 skill 侧 search 提供"，不做二次过滤语义承诺 |
| K10 | 插件端口/Ingress 前缀可能与既有或未来插件冲突（V4） | 路由冲突 | 端口与路径走集中登记；`/api/ao/health` 暴露自检结果 |

---

## 5. 推荐方案、决策依据、分期路线、验收标准与回退

### 5.1 推荐方案

**采用方案 A：新增独立 LWT 常驻插件（CLI-backed，`agentctl.py` JSON 接口唯一数据入口）**，前端为 Vanilla ESM 零构建页面，鉴权复用平台会话，路由独占 `/plugins/ao-vis` 与独立端口（候选 18105，待 V4 核实）。

### 5.2 决策依据（按权重）

1. **零侵入优先（权重最高）**：方案 A 使 `AO-DEP-001` / `AO-ARCH-001` / `AO-EXT-001` 与 `check.py` / `gates.py` / `gen_arch_maps.py --check` 全部保持天然全绿 —— 因为 skill 侧**零改动**。
2. **边界清晰**：与 `agents-hub` 通过 B1~B5 硬规则隔离（`.agents` 禁写、术语去歧义、只读冲突探测、锁域不相交、单一写者），这是本方案最大的架构级风险控制。
3. **契约唯一**：所有校验/版本/账本逻辑仍由 skill 侧实现，杜绝"两套规则漂移"。
4. **运维与安全成本最低**：复用平台会话鉴权与 Ingress，不自建认证、不新增对外端口面（方案 C 的致命缺陷）。
5. **演进安全**：适配器层 + 宽容解析 + 契约快照测试，能承受 `agentctl.py` JSON 契约演进。
6. **KISS/YAGNI**：只采用 Adapter / Strategy / 轻量责任链 / 轻量状态机；拒绝 Observer、Composite、Repository、DI 容器等当前收益不足的抽象。

### 5.3 分期实施路线

**Phase 0（前置验证，0.5~1 人日，只读）**
- 完成 V1/V2/V3/V4/V5/V6/V7/V8 的**只读采样与确认**（探针一律在 `AO_SCRATCH_DIR` 内，不落 workspace）。
- 产出《`agentctl.py` JSON 契约快照》与《路径/端口/解释器可见性确认表》。
- 出口条件：K1/K3/K9 有明确答案；否则调整 Phase 1 范围。

**Phase 1（MVP：只读 + 安全编辑，建议 3~5 人日）**
- 插件骨架：`plugin.json`（manifestVersion=3）、端口/Ingress 注册、平台会话鉴权、`/api/ao/health`。
- 中间件链：参数白名单 → 逻辑 ID 正则 → realpath 前缀校验 → 版本校验 → L1/L2 锁 → 写前快照 → 审计 → 缓存失效。
- 四大域**只读**视图：profiles / books / prompts / tools（含 `profiles validate`、`books lint`、`audit --diagnose` 只读触发）。
- **安全编辑仅限 books 与 prompts 的 `update`**（`If-Match` 必填、lint 失败自动 restore、reindex 后置）。
- 凭据：仅 `GET /api/ao/credentials/keys`（键名 + 是否已设置）。
- 审计：内存环形缓冲 + 可选落盘 `AO_STATE_DIR`（**不写 workspace**）。
- 出口：§5.4 的 A1~A9 全部通过。

**Phase 2（Diff / 组合 / 渲染 / Verify，建议 4~6 人日）**
- Diff 视图（`books diff` / `prompts diff`，unified 展示 + 并排视图）。
- `compose` / `bundle` 只读组合预览；`recommend` 只读。
- `prompts render` 变量表单（白名单）+ 敏感内容检测。
- `tools/verify` 两段式（启动 → 轮询）+ 并发上限 + 超时；`ready --auto-verify` 汇总。
- 编辑器升级（Monaco/CodeMirror，取决于 V8）；EOL 保真（`lf|crlf|preserve`）。
- 出口：§5.4 的 B1~B6 通过。

**Phase 3（审计 / A-B / 多工作区，建议 5~8 人日）**
- 审计持久化 + 查询接口 + 导出（落 `AO_STATE_DIR`）。
- `ab` 对照评测**只读历史**展示（不实现调度器）。
- 多工作区切换器（显式确认 + 当前工作区横幅 + 服务端白名单工作区注册表）。
- 可选：SSE/轮询式状态通知（此时才评估 Observer 模式）。
- 出口：§5.4 的 C1~C4 通过。

### 5.4 可测验收标准

**Phase 1（A 组）**
- A1 插件以 `plugin.json` manifestVersion=3 注册，端口与 Ingress 无冲突；`/api/ao/health` 返回 `{roots:{…visible/writable}, degraded:false}`。
- A2 未认证请求被平台会话鉴权拒绝（401/302），无需插件自建认证逻辑。
- A3 四大域只读接口全部返回 200，且**响应体不含任何凭据值**（用自动化断言：响应 JSON 中不存在 `credentials.env` 的任何 value 子串）。
- A4 写接口缺 `If-Match` → 400；版本不匹配 → 409 且返回最新版本与 diff。
- A5 并发压测：对同一 book 并发 10 个 `PUT`（相同 `expectedVersion`），**恰好 1 个 200，其余 409**；`versions.jsonl` 无重复/无乱序。
- A6 路径穿越用例全部被拒（`../`、绝对路径、`%2e%2e`、符号链接逃逸、`.agents/...`、`.ao/<id>/...`）→ 403，且**无任何文件被创建**。
- A7 命令注入用例（ID 中带 `; rm -rf`、`$(...)`、以 `-` 开头的参数）全部被拒，且进程未派生 shell（断言无 `sh -c` 调用）。
- A8 `lint` 失败场景：接口返回 422 + findings，且**自动 restore 后 `books show` 内容与写前一致**（sha256 相等）。
- A9 门禁：`scripts/check.py --profile pr`、`scripts/gates.py`、`gen_arch_maps.py --check` **全绿**（因 skill 侧零改动，应天然通过）；skill 目录 `git status` 无变更。

**Phase 2（B 组）**
- B1 diff 输出与 `agentctl.py` 原始 diff **逐字节一致**（契约快照测试）。
- B2 render 白名单外变量被拒（400）；渲染结果含敏感模式时返回隐藏标记而非正文。
- B3 `verify` 超时/失败按 Fail-Open 呈现（`degraded:true`），不阻塞其他读接口；并发上限生效。
- B4 EOL 保真：CRLF 文件编辑后仍为 CRLF（sha256 比对）。
- B5 编辑器加载失败时降级为 `<textarea>` 且功能可用（零构建约束不破）。
- B6 读缓存命中率与失效正确性：写操作后立即读，必见新版本。

**Phase 3（C 组）**
- C1 审计记录覆盖全部写操作，字段完整且全部脱敏（自动化正则扫描无敏感串）。
- C2 多工作区切换后，写操作目标严格落在所选工作区的 `.ao/` 下（断言路径前缀）。
- C3 `ab` 历史只读视图不触发任何新评测执行。
- C4 长稳：连续 1 小时混合读写，无进程泄漏、无文件句柄泄漏、锁文件不残留。

### 5.5 回退方式

| 层级 | 回退动作 | 影响 |
|---|---|---|
| L1 插件停用 | 通过 LWT 插件开关停用/禁用 AO-Vis（默认关闭，符合 `AO-EXT-001` 精神） | 可视化不可用，**不影响 `agentctl.py` 命令行使用** |
| L2 端口/路由 | 移除 `plugin.json` 注册条目（单独变更单） | 端口/Ingress 释放 |
| L3 数据回退 | 用 `books restore` / `prompts restore` 回到写前快照版本（非破坏性，事实能力）；必要时人工用 `.snapshot.md` 覆盖 | 内容回到历史版本，版本号继续递增（账本留痕） |
| L4 代码回退 | 插件目录整体删除 + 前端资源移除；skill 侧**无需回退**（零改动） | 恢复到实施前状态，无残留 |
| L5 应急只读 | 服务端强制 `degraded` 只读模式（`AO_ROOT_NOT_VISIBLE` 语义复用或开关强制） | 保留查看能力，禁止写 |

**回退前提**：Phase 1 起即保证"写操作必先 snapshot"，因此任意时刻都能回到上一稳定状态；且 skill 侧零改动意味着**最坏情况回退成本仅为删除一个插件**。

---

## 附录 A：实施前必须关闭的【待验证项】清单

| 编号 | 内容 | 影响范围 | 关闭方式（只读） |
|---|---|---|---|
| V1 | 各 `agentctl.py` 子命令实际 JSON 输出结构、退出码 | 适配器全部 | 采样输出并冻结 golden 快照 |
| V2 | 是否存在机器可读 schema/help | 适配器健壮性 | 检查 `--help`/子命令帮助 |
| V3 | `concurrency` 锁策略语义与锁文件位置 | §2.4.1 锁设计 | 只读检查配置与文档 |
| V4 | 新插件端口与 Ingress 前缀规则 | 部署 | 端口占用检查 + 插件清单核对 |
| V5 | 容器/宿主机路径可见性 | PathResolver | `stat` + 只读列举自证 |
| V6 | `python3` 路径与 `-I -B` 兼容性 | CLI 调用器 | 版本探测 |
| V7 | `credentials.env` 键名清单与只读查询命令 | 凭据域 | 只读解析键名（**不输出值**） |
| V8 | 是否可复用 LWT 内置 Monaco/CodeMirror | Phase 2 编辑器 | 前端资源清单核对 |

## 附录 B：设计红线速查（实施单必须逐条勾选）

- [ ] 未修改 `agent-orchestration` skill 目录下任何文件（含 `scripts/agentctl.py`、`references/`、`assets/`）。
- [ ] 未引入任何第三方 Python 包（`AO-DEP-001`）。
- [ ] 未向 skill 核心主干添加静态 import（`AO-EXT-001`）。
- [ ] 未在 `<workspace>/.ao/` 下创建 `books/`、`prompts/` 之外的任何目录；未在 workspace 落任何临时文件。
- [ ] 未对 `.agents` 执行任何写操作（`agents-hub` 边界）。
- [ ] 未实现 `credentials.env` 写接口；响应 DTO 中无凭据值字段。
- [ ] 子进程调用无 shell、argv 白名单、无参数透传端点。
- [ ] 写操作全部经过 锁 → 版本校验 → snapshot → update → lint → reindex → 审计。
- [ ] `scripts/check.py --profile pr`、`scripts/gates.py`、`gen_arch_maps.py --check` 全绿。

---

**结论摘要**：功能**可行**，推荐以**方案 A（独立 LWT 插件 + CLI-backed）**落地；核心风险不在技术实现，而在**与 `agents-hub` 的数据边界**与**并发写一致性**，二者已由 §2.2（B1~B5）与 §2.4.1（三层锁 + 写前快照 + lint 失败自动 restore）分别给出硬约束级控制。所有超出事实包的结论均已标注【推断】/【待验证项】，实施前必须完成附录 A 的 8 项只读确认。
