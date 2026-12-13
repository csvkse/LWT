# Web VS Code 内运行 claude 失败：根因分析与凭据传递方案

> 状态：调研稿（只读核实，未改业务源码）
> 日期：2026-12-13
> 关联：[web-vscode 插件方案](web-vscode-plugin-feasibility-and-architecture-plan.md)、[12 多 Agent 模型端点配置](plugin-development-guide/12-multi-agent-model-endpoint-configuration.md)、[cloudcli 插件方案](cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md)

---

## 0. 结论摘要

用户现象：在 web-vscode 的 IDE 终端执行 `claude`，出现 `Unable to connect to Anthropic services / Failed to connect to api.anthropic.com: Status 403`。

| 问题 | 结论 |
| :--- | :--- |
| 网络不通吗 | **不是**。容器到 `api.anthropic.com` 确实不通，但本项目本来就不走官方端点 |
| 真实根因 | **claude 读不到本项目配置的网关**：web-vscode 把 `HOME` 改到插件卷，`~/.claude/settings.json` 不存在；容器环境变量里也没有 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`。claude 因无配置回落到官方端点，被 403 |
| 什么已经能用 | 同一容器的 `/root/.claude/settings.json` 与 cloudcli 卷里的同名文件都配了私有网关；用 `HOME=/root` 跑 `claude -p` 实测返回 `OK` |
| 能否处理 | **能**，且无需改镜像。两种实现：环境变量注入（推荐）或配置软链 |
| 建议归属 | 由 **web-vscode 插件**在启动 IDE 时注入（单点、可配置、不复制密钥）；agents-hub 已有 `providerTargets` 可作为显式覆盖 |
| 安全 | 不能把密钥写进 `plugin.json`、Git、日志或前端。注入只发生在进程环境与卷内文件 |

---

## 1. 事实基线（已实测）

### 1.1 网络

| 探测 | 结果 |
| :--- | :--- |
| 容器内 `api.anthropic.com` / `console.anthropic.com` / `statsig.anthropic.com` | **全部 FAIL**（超时/不可达） |
| 已配置的私有网关（`settings.json` 的 `env.ANTHROPIC_BASE_URL` 主机） | **200** |
| 该网关 `GET /v1/models`（未带鉴权） | 401（符合预期，说明服务在线且要求鉴权） |

### 1.2 配置文件分布

| 位置 | 内容 | 谁在用 |
| :--- | :--- | :--- |
| `/root/.claude/settings.json` | `env` 块：`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、模型 id、上下文窗口 | 平台 PTY 终端（HOME=/root） |
| `/root/.claude.json` | 用户级状态（userID 等） | 同上 |
| `$CLOUDCLI_VOLUME/home/.claude/settings.json` | 与 `/root` 同结构（内容哈希不同，值各自独立） | cloudcli 子进程（`CLAUDE_CONFIG_DIR` 指向这里） |
| `$WEBVSCODE_VOLUME/home/.claude/` | **只有 `backups/` 与 `sessions/`，没有 `settings.json`** | web-vscode 的 IDE 终端 |

`/etc/claude-code/managed-settings.json` 不存在；容器进程环境里 `ANTHROPIC*` 变量数量为 0。

### 1.3 对照实验

| # | HOME | 额外配置 | 结果 |
| :--- | :--- | :--- | :--- |
| A | `$WEBVSCODE_VOLUME/home` | 无 | `Not logged in · Please run /login` |
| B | `/root` | 无 | `OK`（伴随 `unrecognized_model` 警告，属既有现象） |
| C | 空临时目录 | `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_MODEL` 环境变量 | `OK` |
| D | `$WEBVSCODE_VOLUME/home` | `CLAUDE_CONFIG_DIR=/root/.claude` | 失败：`/root/.claude/.claude.json` 缺失（该目录只有 `settings.json`） |
| E | 临时 HOME | `~/.claude/settings.json` 符号链接到 `/root/.claude/settings.json` | `OK` |
| F | 临时 HOME | `~/.claude.json` + `~/.claude/settings.json` 双软链到 `/root` | `OK` |

结论：**只要让 claude 拿到那份 `env` 块，就能连上网关**。文件、软链、环境变量三种方式都可行。

> 用户看到的 403 与实验 A 的 `Not logged in` 提示不同，是因为交互式 TUI 与 `-p` 模式的失败提示文案不同，本质同为「没有可用配置/凭据，回落到官方端点」。

---

## 2. 因果链

```
web-vscode 启动 coderaft
  └─ buildEnv(): HOME = $WEBVSCODE_VOLUME/home        ← 隔离配置（设计如此）
       └─ IDE 终端继承该 HOME
            └─ claude 读 $HOME/.claude/settings.json  ← 不存在
                 └─ 无 BASE_URL / AUTH_TOKEN
                      └─ 回落 api.anthropic.com
                           └─ 容器网络不可达 + 无有效凭据 → 403
```

对照：cloudcli 给子进程显式设了 `CLAUDE_CONFIG_DIR=$CLOUDCLI_VOLUME/home/.claude`，所以它的 claude 不受 HOME 影响。web-vscode 目前没有对应设置。

---

## 3. 需求边界

### 3.1 目标（In Scope）

1. web-vscode 的 IDE 终端里执行 `claude`（以及 `codex`）能复用平台已配置的模型端点。
2. 不在插件清单、Git、日志、前端回显中出现明文密钥。
3. 配置源单一，升级/轮换只需改一处。
4. 修复可回退，不破坏现有 cloudcli 与平台终端的行为。

### 3.2 非目标（Out of Scope）

- 不代理或中转 Anthropic 官方流量。
- 不改变 cloudcli 现有的 `CLAUDE_CONFIG_DIR` 行为。
- 不在 web-vscode 里重建 provider 管理界面（agents-hub 已负责）。
- 不解决容器访问 `api.anthropic.com` 的网络问题（当前无此需求）。

### 3.3 约束

| 约束 | 影响 |
| :--- | :--- |
| 生产镜像不可写 `/usr/local/*` | 不能靠镜像级 shim/rc 解决 |
| 插件卷与 `/root` 是不同 HOME | 必须显式桥接，不能假设继承 |
| `settings.json` 含高熵密钥 | 禁止复制进插件卷、禁止入 Git、禁止日志输出 |
| 插件清单被平台解析 | 不能把密钥写进 `plugin.json` |
| cloudcli 可能未安装 | 修复不能强依赖 cloudcli 卷 |

---

## 4. 方案对比

| 方案 | 做法 | 优点 | 缺点 | 评价 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 环境变量注入（推荐）** | web-vscode 启动 IDE 时，从**只读源**读取 `settings.json` 的 `env` 块，注入 `coderaft` 进程环境 | 零文件改动；密钥不落盘到插件卷；一次注入对 IDE 内所有终端生效；源轮换即时生效 | 密钥存在于进程环境（IDE 同容器内本就 root 可读） | ✅ 最简、KISS |
| **B. settings.json 软链** | `$WEBVSCODE_VOLUME/home/.claude/settings.json` → 源文件 | 与 claude 原生查找路径一致；不带环境变量 | 依赖源路径固定；若用户换源需重指；软链在部分挂载上不可用 | ⚠️ 备选 |
| **C. 复制配置文件** | 把源 `settings.json` 复制进插件卷 | 简单直观 | **明文密钥落盘到第二处**；轮换需同步；违反凭据卫生 | ❌ |
| **D. 平台级 `/etc/environment`** | 宿主写入全局环境 | 所有进程统一 | 需改镜像/部署脚本；影响面大；与「插件自包含」冲突 | ❌（本期） |
| **E. 仅文档说明「手动 export」** | 用户自己设置 | 零代码 | 每次开终端都要做；易错 | ⚠️ 兜底 |

### 4.1 推荐：A（环境变量注入）+ 配置项

选 A 的理由：

1. **单点生效**：注入到 coderaft 进程，IDE 内所有终端与任务继承，无需每个 shell 再读 rc。
2. **不复制密钥**：插件卷不新增一份明文副本。
3. **源可配置**：新增 `claudeConfigSource` 指向「哪份 settings.json」，默认按顺序探测。
4. **可回退**：配置留空即关闭注入。

### 4.2 源解析策略（责任链）

按顺序取第一个存在的 `settings.json`，并跳过无 `env.ANTHROPIC_BASE_URL` 的：

1. 显式配置 `claudeConfigSource`（若设置）
2. `$CLOUDCLI_VOLUME/home/.claude/settings.json`（cloudcli 已配置的）
3. `/root/.claude/settings.json`（平台终端使用的）

```mermaid
flowchart LR
    A["启动 IDE"] --> B{"claudeConfigSource 已设置?"}
    B -- 是 --> C["读取该文件"]
    B -- 否 --> D["探测 cloudcli 卷"]
    D -- 命中 --> C
    D -- 未命中 --> E["探测 /root/.claude"]
    E -- 命中 --> C
    E -- 未命中 --> F["不注入（保持现状）"]
    C --> G{"含 env.ANTHROPIC_BASE_URL?"}
    G -- 是 --> H["注入 env 块到 coderaft 进程"]
    G -- 否 --> F
```

### 4.3 注入哪些变量

只注入 `env` 块中**非空字符串**的键，白名单前缀：

- `ANTHROPIC_*`
- `CLAUDE_CODE_*`

不注入任意键，避免把 `HOME`、`PATH` 之类意外覆盖。

---

## 5. 契约

### 5.1 新增配置项（`plugins/web-vscode/lib/config.js`）

| 字段 | 类型 | 默认 | 说明 |
| :--- | :--- | :--- | :--- |
| `claudeConfigSource` | string | `''` | 显式指定 settings.json 路径；空则按 §4.2 探测 |
| `injectClaudeEnv` | boolean | `true` | 是否注入；关闭即恢复旧行为 |

### 5.2 行为契约

| 条件 | 行为 |
| :--- | :--- |
| 未找到任何源 | 不注入，日志记一行 `claude env source not found`（不含密钥） |
| 源文件 JSON 解析失败 | 跳过，日志记路径与错误类型（不含内容） |
| 源文件无 `env.ANTHROPIC_BASE_URL` | 跳过该源，继续下一个 |
| 注入成功 | 日志只记「注入了 N 个变量名」，**不记值** |
| 密钥轮换 | 重启 IDE 后生效（不需要改插件） |
| `injectClaudeEnv=false` | 完全不读文件、不注入 |
| 重启 IDE | 每次 `start()` 重新解析，避免长期持有旧值 |

### 5.3 安全契约

1. `settings.json` 只读，不复制、不写入插件卷。
2. 日志只输出变量名集合与源路径，**永不输出值**。
3. 环境变量只传给 coderaft 子进程，不写入 `plugin.json`、`secrets.json`、前端。
4. 文档与测试只用占位符（`sk-test-...`、`https://gateway.example.com`）。

---

## 6. 备选实现细节（B 方案，供降级使用）

若环境变量注入在某些 IDE 内嵌任务中失效（例如扩展自己 spawn 新进程且显式清空 env），退化为软链：

```
ln -sfn <source settings.json> $WEBVSCODE_VOLUME/home/.claude/settings.json
```

实测该方式同样返回 `OK`。软链在启动时创建、关闭时保留，不复制内容。
风险：源被删除后软链悬空，claude 报配置缺失；需在启动时校验 `fs.existsSync`。

---

## 7. 分期实施

| 期 | 内容 | 验收 |
| :--- | :--- | :--- |
| P0 | 配置项 + `resolveClaudeEnvSource()` + 注入到 `vscode.js` 的 `buildEnv()` | 单测覆盖探测顺序与白名单；IDE 终端 `claude -p` 返回非 403 |
| P1 | 控制台展示「当前生效的配置源路径」（脱敏）与「是否注入」 | 前端门禁通过 |
| P2（可选） | agents-hub `providerTargets` 增加 web-vscode 卷条目 | agents-hub 测试通过 |

---

## 8. 可测验收标准

| ID | 用例 | 期望 |
| :--- | :--- | :--- |
| WVS-CLAUDE-01 | 源不存在 | 不注入，`buildEnv()` 不含 `ANTHROPIC_*` |
| WVS-CLAUDE-02 | 源含 `env` 块 | `buildEnv()` 含相同键值 |
| WVS-CLAUDE-03 | 源 `env` 含 `PATH`/`HOME` | 被白名单过滤，不覆盖 |
| WVS-CLAUDE-04 | 显式配置优先 | 取显式路径，不探测默认 |
| WVS-CLAUDE-05 | JSON 损坏 | 跳过且不抛出，返回无注入 |
| WVS-CLAUDE-06 | `injectClaudeEnv=false` | 完全不读文件 |
| WVS-CLAUDE-07 | 日志 | 不含任何密钥值（可用正则断言） |
| 端到端 | IDE 终端 `claude -p "reply OK"` | 输出 `OK`，无 403 |

---

## 9. 回退方式

1. 配置 `injectClaudeEnv=false`，或清空 `claudeConfigSource`。
2. 删除本次新增的解析函数与配置项（纯附加，无数据迁移）。
3. 不涉及镜像、数据库或平台契约变更。

---

## 10. 待验证项

1. coderaft 是否会为扩展宿主清理或覆盖继承的环境变量（需在 IDE 内实际调用一次 `claude` 验证）。
2. 网关是否接受 claude 默认附加的 `anthropic-version` 与 `x-app` 头（现有 `/root` 路径已证明可用，推断一致）。
3. `codex` 是否需要同等处理（其配置为 `~/.codex/config.toml`，同一套探测可复用）。

---

## 11. 实施记录（2026-12-13）

采用**方案 A**，已落地并验证。

### 11.1 变更

| 文件 | 变更 |
| :--- | :--- |
| `plugins/web-vscode/lib/claude-env.js` | **新增**：`candidateSources` / `readClaudeEnv` / `resolveClaudeEnv` / `applyClaudeEnv` / `describeClaudeEnv`。纯文件读取，可单测 |
| `plugins/web-vscode/lib/config.js` | 新增 `injectClaudeEnv`（默认 `true`）、`claudeConfigSource`（默认 `''`），并加入布尔解析 |
| `plugins/web-vscode/lib/vscode.js` | 新增 `applyClaudeEnv(env, config)`；`start()` 用其返回值作为子进程 `env` |
| `plugins/web-vscode/ui/index.html` | 新增「Claude 配置来源」「向 IDE 终端传递 Claude 凭据」两项，及来源只读展示 |
| `tests/frontend/web-vscode-claude-env.test.mjs` | **新增** 11 条测试 |

### 11.2 实测结果

```
# IDE 控制台日志（变量名，无值）
claude env: source=/app/data/plugins_data/volumes/cloudcli/home/.claude/settings.json
  injected ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, ANTHROPIC_DEFAULT_FABLE_MODEL,
  ANTHROPIC_DEFAULT_HAIKU_MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL,
  ANTHROPIC_DEFAULT_SONNET_MODEL, ANTHROPIC_MODEL,
  CLAUDE_CODE_CONTEXT_WINDOW, CLAUDE_CODE_SUBAGENT_MODEL
```

```
# VS Code 内置终端
$ echo "BASE_HOST=$(node -e 'process.stdout.write(new URL(process.env.ANTHROPIC_BASE_URL).host)')"
BASE_HOST=<私有网关主机>
$ echo "TOKEN_SET=${ANTHROPIC_AUTH_TOKEN:+yes}"
TOKEN_SET=yes
$ claude -p "reply exactly OK"
[claude-code:unrecognized_model] {"model":"stable-code-latest",...}
OK
```

`OK` 表明已连上私有网关；`unrecognized_model` 是既有的模型 id 提示（第 3.3 节已讨论），不影响结果。

### 11.3 质量门禁

| 命令 | 退出码 |
| :--- | ---: |
| `node .githooks/security-gate.cjs --full` | 0（1464 文件） |
| `node --test tests/frontend/web-vscode-claude-env.test.mjs tests/frontend/web-vscode-plugin-contract.test.mjs` | 0（20 通过） |
| `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` | 本次新增文件无违规 |

> 注：同期存在另一会话正在修改 `TerminalKeyBar.js` / `RemoteHostsView.js`，`frontend-gate` 与容器高度门禁对这两个文件报出的违规与本次变更无关。
