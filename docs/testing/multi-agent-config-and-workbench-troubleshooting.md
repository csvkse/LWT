# 多 Agent 配置策略、工作台隔离排障与验证手册

> 面向 `claude` / `cmdc` / `codex` / `opencode` / `dsh` / `agy` 六类 Agent 的统一配置地图、6 步端到端验证闭环、7 大高频踩坑根因与可复用命令模板。
> 凭据与网络地址一律使用占位符（遵循 `AGENTS.md` 第 7 节）：域名 `https://api.example.com/v1` / `127.0.0.1`，密钥 `sk-proj-test-secret-key-1234567890` / `<GEMINI_API_KEY>`，容器名 `<CONTAINER>`（如 `linuxwebtool-prodfordev` / `linuxwebtool-dev`）。

---

## 1. 多 Agent 配置、认证与默认策略速查矩阵

### 1.1 配置文件路径（操作员主目录 + CloudCLI 卷镜像）

`plugins/agents-hub/internal/provider/provider.go` 的 `DefaultTargets(home)` 给出默认布局；实际写入路径由 `TargetSet` 解析，CloudCLI 运行时使用卷内路径，而非 `~/.claude`。`dsh` 的配置在插件数据卷（`LWT_VOLUME_DSH/config.json`），密钥在同级 `secrets.json`。

| Agent | 操作员主目录（`/root`） | CloudCLI 卷镜像（`<VOLUME>/home`） | AgentHub 渲染目标 |
| :--- | :--- | :--- | :--- |
| `claude` | `/root/.claude/settings.json` | `<VOLUME>/home/.claude/settings.json` | `env.ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / model；`.claude.json` 写入 onboarding 态（`EnsureClaudeOnboardingFile`） |
| `cmdc` | `/root/.commandcode/{settings.json, config.json, providers.json, auth.json}` | — | `providers.json` 中 `provider.<id>` 带 key 引用；`auth.json` 由 `RenderCmdcAuth` 写 `apiKey` |
| `codex` | `/root/.codex/config.toml` + `/root/.codex/auth.json` | `<VOLUME>/home/.codex/config.toml` | `[model_providers.<id>]`：`base_url`（`normalizeCodexBaseURL`）、`wire_api`、`requires_openai_auth`；auth.json 写 `OPENAI_API_KEY` |
| `opencode` | `/root/.config/opencode/opencode.json` | `<VOLUME>/home/.config/opencode/opencode.json` | `provider.<id>.{npm, options, models}`，`options.apiKey` |
| `dsh` | `LWT_VOLUME_DSH/config.json`（缺省 `$HOME/.dsh/config.json`） | — | profile `config.json` + 同级 `secrets.json` 的 `deepseekApiKey` |
| `agy` | `/root/.gemini/antigravity-cli/settings.json` + 同级 `env.sh` | — | 见 1.2 的 3 种形态 |

### 1.2 协议 / 认证方案

- **`claude`**：Anthropic 协议；第三方网关优先（`kind=anthropic` 或 OpenAI 兼容面），管理台 profile 写入 `settings.json.env`。官方 profile 为 `type=official_api_key`，直接给 `ANTHROPIC_AUTH_TOKEN`。
- **`cmdc`**：通过 `providers.json` 的 provider 引用 + `auth.json` 的 `apiKey`。官方凭据由 `plugins/_runtime/lib/cmdc-auth.js` 的 `attachCmdcAuth` 注入：在 `<stateDir>/agenthub-cmdc-bin/` 生成 `cmdc` / `command-code` / `commandcode` 别名并前置到 `PATH`，子进程通过 `COMMAND_CODE_API_KEY` 获得官方 key，daemon 不持有 key。
- **`codex`**：OpenAI 协议，`wire_api = "responses"`（`kind=anthropic` 降级 `chat`）；官方 profile 不强制 `web_search`，自定义 profile 自动补 `web_search = "disabled"`。
- **`opencode`**：OpenCode provider 表；`permission` 支持字符串或 `{"*": mode}` 映射。
- **`dsh`**：DeepSeek 工作台；`buildEnv` 注入 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DSH_MODEL`。
- **`agy`**（Antigravity CLI）3 种接入形态：
  1. **Google OAuth**：`agy login --no-browser`；profile `type=official_api_key` 且 `apiKey` 为空 → 删除 `modelProvider`，仅 pin `model`，provider 由 CLI 自己管理。
  2. **Gemini API Key**：`type=official_api_key` + `apiKey` → `settings.json` 设 `modelProvider = "gemini"`；key 走 `env.sh` 的 `GEMINI_API_KEY`。`applyAgyEnv` 写 `/root/.gemini/antigravity-cli/env.sh` 并追加 shell rc 引用段，key 留空则删除 `env.sh` 回退到 `agy login`。
  3. **自定义 Gemini 网关**：`type=custom` → `settings.json` 设 `modelProvider = "gemini"`，`customModelsConfig.customModels[] = { modelName: "gemini-api://<base_url>/models/<model>", label }`，`model = label`；`normalizeAgyBaseURL` 剥离 `https?://` 与尾部 `/v1` / `/v1beta`。

### 1.3 适配器策略模式（默认权限模式与其他可配默认项）

适配器位于 `plugins/agents-hub/internal/provider/defaults.go`，`DefaultsAdapter` 接口（`AgentID / Schema / TargetPaths / Read / Apply`）按 agent 注册于 `defaultsAdapters`。HTTP 侧为 `GET/PUT /agents/{id}/defaults`（`plugins/agents-hub/internal/hub/agent_defaults.go`）；`PUT` 需 `confirm=true` 才会落盘，`values` 严格校验 schema（未知 key 或非法枚举直接拒绝）。`claude`/`codex`/`opencode` 变更还会镜像到 CloudCLI 卷。

| Agent | 默认权限模式合法枚举 | 其他可配默认项（schema key → 落盘位置） |
| :--- | :--- | :--- |
| `cmdc` | `default` / `plan` / `auto-accept` / `dont-ask`（注意是 `dont-ask`，非 `--yolo`） | `autoCompact`（`full`/`512k`/`256k`/`128k` → `settings.json.autoCompact.default`）、`compactMode`（`default`/`fast`）、`codemode`（`mcp`/`tools`/`off`）、`imageVision`（`ask`/`enabled`/`disabled` → `config.json.imageVisionEnabled`）；权限写入 `settings.json.permissions.defaultMode` |
| `claude` | `default` / `plan` / `acceptEdits` / `dontAsk` / `bypassPermissions` | `effortLevel`（`""`/`low`/`medium`/`high`/`max`）、`alwaysThinkingEnabled`（bool）、`includeCoAuthoredBy`（bool）、`autoCompactEnabled`（bool / `env.DISABLE_AUTO_COMPACT`）、`autoCompactPct`（`""`/`50`/`65`/`75`/`80`/`90` → `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`）、`autoCompactWindow`（`""`/`100k`/`128k`/`200k`/`256k`/`512k`/`1m` → `autoCompactWindow`） |
| `codex` | `approvalPolicy`: `on-request` / `untrusted` / `on-failure` / `never`；`sandboxMode`: `workspace-write` / `read-only` / `danger-full-access` | `reasoningEffort`（`""`/`minimal`/`low`/`medium`/`high`/`xhigh` → `model_reasoning_effort`）、`webSearch`（`""`/`disabled`/`cached`/`live` → `web_search`）、`autoCompactLimit`（`""`/`128k`/`200k`/`256k`/`512k`/`900k` → `model_auto_compact_token_limit`）；均为 `config.toml` 顶层键，保留 `[table]` 与注释 |
| `opencode` | `permissionMode`: `ask` / `allow` / `deny` | `share`（`manual`/`auto`/`disabled`）、`autoupdate`（bool）、`compactionAuto`（bool → `compaction.auto`）、`compactionBuffer`（`""`/`10k`/`20k`/`32k`/`64k`/`20%` → `compaction.buffer`） |
| `dsh` | 无持久化默认字段；权限由单次会话 `--permission-mode` 控制 | schema 为空，`Apply` 直接拒绝（只读信息型适配器） |
| `agy` | `agentMode`: `""`/`auto`/`accept-edits`/`plan`；`toolPermission`: `request-review`/`proceed-in-sandbox`/`always-proceed`/`strict` | `allowNonWorkspaceAccess`（bool）、`enableTerminalSandbox`（bool）、`showThinking`（bool）；全部写入 `~/.gemini/antigravity-cli/settings.json` |

---

## 2. 多 Agent 端到端标准验证流程（6 步闭环）

### ① 容器基础与双轨 libc / 代理继承核验

```bash
# 双轨底座：Ubuntu glibc (prodfordev) vs Alpine musl (dev)
docker exec <CONTAINER> sh -lc 'cat /etc/os-release | head -2; ldd --version 2>&1 | head -1'
# Node/Go 必须可被普通 PATH 命中（宿主机 /usr/local/bin:ro 会遮蔽容器内同名目录）
docker exec <CONTAINER> sh -lc 'command -v node go; node -v; go version; ls -l /usr/bin/node'
# /opt/node 软链到 /usr/bin 规避 /usr/local/bin:ro 挂载遮蔽
docker exec <CONTAINER> sh -lc 'ls -l /opt/node/bin/node /usr/bin/node 2>&1'

# 代理白名单继承：PluginEnvironmentSanitizer 放行 HTTP(S)_PROXY / NO_PROXY / ALL_PROXY
node -e "const s=require('fs').readFileSync('src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginEnvironmentSanitizer.cs','utf8'); for(const k of ['HTTP_PROXY','HTTPS_PROXY','NO_PROXY','ALL_PROXY','http_proxy','https_proxy']) console.log(k, s.includes(k));"
```

> 验收要点：`PluginEnvironmentSanitizer.LinuxAllowList` 必须包含 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`/`ALL_PROXY` 及其小写形式，否则容器代理失效导致插件内 `npm install` 极慢。

### ② `agents-hub` 后端与前端单元测试

```bash
# Go 侧适配器与 hub 单测（含 agy/codex default 渲染、normalizeCodexBaseURL、web_search)
cd plugins/agents-hub && go test ./...

# 共享运行时与插件契约回归
node --experimental-vm-modules --test \
  tests/frontend/shared-agent-env.test.mjs \
  tests/frontend/paseo-plugin-contract.test.mjs \
  tests/frontend/web-vscode-claude-env.test.mjs

node --test plugins/_runtime/tests/cmdc-auth.test.cjs
```

### ③ 零停机热更新（插件级 / 共享层）

> 插件逻辑、配置或 webview 修改一律走插件热更新，**严禁**为此重启/重建容器（见 `AGENTS.md` 第 3 节铁律）。

```powershell
# 插件热更新（零容器停机，约 5-8 秒）
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin agents-hub
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin dsh
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin paseo
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin web-vscode
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin cloudcli

# 共享运行时库同步到容器内 /opt/lwt/lib/cmdc-auth.js
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -RemoteExec "cp /app/plugins/_runtime/lib/cmdc-auth.js /opt/lwt/lib/cmdc-auth.js && sha256sum /opt/lwt/lib/cmdc-auth.js"
```

### ④ 工作台子进程环境隔离验证（`dsh` `buildEnv()`）

```bash
docker exec <CONTAINER> sh -lc 'node -e "
const { buildEnv } = require(\"/app/plugins/dsh/lib/service.js\");
const env = buildEnv({ workspacesRoot: \"/data/lwt/works\", dshHome: \"/tmp/dsh-home\" }, {});
for (const k of [\"HOME\",\"CLAUDE_CONFIG_DIR\",\"CODEX_HOME\",\"OPENCODE_CONFIG_DIRish\",\"PATH\"]) {
  if (env[k]) console.log(k + \"=\" + (k === \"PATH\" ? env[k].split(\":\").slice(0,3).join(\":\") : env[k]));
}
const fs = require(\"fs\");
try { console.log(\"claude.json.link=\" + fs.readlinkSync(env.CLAUDE_CONFIG_DIR + \"/.claude.json\")); } catch (e) { console.log(\"claude.json.link=MISSING\"); }
console.log(\"cmdc.bin=\" + (env.PATH.split(\":\")[0] || \"\"));
"' 
```

> 验收要点：`HOME` 指向 `/data/lwt/works`（不污染该目录，配置留在 `DSH_HOME`/XDG 内）；`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `OPENCODE_CONFIG_DIR` 命中共享配置；`$CLAUDE_CONFIG_DIR/.claude.json` 为指向 `/root/.claude.json` 的软链；`PATH` 首段为 `agenthub-cmdc-bin`。注意脚本中 `OPENCODE_CONFIG_DIR` 拼写以实际代码导出键名为准，此处仅示例遍历方式。

### ⑤ 各 Agent CLI 真机快检

```bash
docker exec <CONTAINER> sh -lc 'command -v cmdc claude codex agy; cmdc --version; claude --version; codex --version; agy --version'
docker exec <CONTAINER> sh -lc 'cmdc mcp list; cmdc config list'
docker exec <CONTAINER> sh -lc 'claude mcp list'
docker exec <CONTAINER> sh -lc 'codex exec --skip-git-repo-check "print ok" 2>&1 | head -20'
docker exec <CONTAINER> sh -lc 'agy login --status 2>&1 | head -10'
```

### ⑥ UI 门禁校验

```bash
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/verify-ui-and-agent-contracts.mjs
node scripts/token-lint.cjs
```

---

## 3. 高频踩坑与根因排障手册（7 大典型问题）

### ① 工作台（`dsh`/`paseo`/`web-vscode`/`cloudcli`）内 `claude` 提示 `Select login method`

- **根因**：工作台把 `HOME` 改写到工作区根，但 Claude Code 在设置了 `CLAUDE_CONFIG_DIR` 时改为读 `$CLAUDE_CONFIG_DIR/.claude.json`（onboarding 态 + `mcpServers`），该目录里没有 `.claude.json` 就显示首次登录引导。
- **修复**：`plugins/_runtime/lib/cmdc-auth.js` 的 `ensureClaudeStateLink(claudeConfigDir, operatorHome)` 在 `CLAUDE_CONFIG_DIR` 存在且目标 `.claude.json` 不存在时，软链 `/root/.claude.json` 进去；不覆盖已存在的普通文件、从不抛错。由 `attachSharedAgentEnv` 在设置 `CLAUDE_CONFIG_DIR` 后自动调用。

### ② 工作台内 `cmdc` 显示 `0 servers` 无 MCP 且默认权限不生效

- **根因**：`cmdc` 从其 `$HOME/.commandcode` 解析 `mcp.json` / `settings.json`（`permissions.defaultMode`）等；工作台私有 `HOME` 把操作员配置藏起来了。
- **修复**：`buildCmdcLaunchEnv(baseEnv, authFile)` 默认把 `HOME`/`USERPROFILE` 指回 `/root`（`CMDC_PRESERVE_HOME` 可显式退出）；注意 `dsh` 的 `buildEnv` 仍将 `HOME` 设为 `/data/lwt/works`，`attachCmdcAuth` 生成的 `agenthub-cmdc-bin` 包装器在启动原生 `cmdc` 时走 `buildCmdcLaunchEnv`，不污染 `/data/lwt/works`。`web-vscode` 通过 `ensureHomeAgentPath()` 幂等写入 `.bashrc`/`.profile` 的 `# >>> web-vscode: agent bins >>>` 块，把 `agenthub-cmdc-bin` 前置，避免登录 Shell 重置 `PATH`。

### ③ `cmdc` 持久化权限模式合法值是 `dont-ask` 而非 `--yolo`

- **根因**：`--yolo` 是单次运行参数，持久化 `settings.json.permissions.defaultMode` 官方枚举是 `default` / `plan` / `auto-accept` / `dont-ask`。
- **验证技巧**：用隔离 `TMPH` 无副作用探测，避免改动真实配置：

```bash
TMPH=$(mktemp -d); mkdir -p "$TMPH/.commandcode"
HOME="$TMPH" cmdc config set --scope user permissions.defaultMode __invalid__ 2>&1 | head -20
# 报错信息会回显官方合法枚举；随后删除 "$TMPH"
```

### ④ Codex 报 `stream closed before response.completed`

- **根因**：Codex 直接在 `base_url` 后拼 `/responses` 而不自动补 `/v1`；若 `base_url` 被误裁掉 `/v1`，请求打到网关前端 SPA 返回 `200 text/html`，流在 `response.completed` 前关闭。
- **修复**：`normalizeCodexBaseURL(raw)` 对裸 origin 自动补 `/v1`，显式路径原样保留（例如 `https://api.example.com/v1`）。

### ⑤ Codex 报 `RESPONSES_FEATURE_NOT_SUPPORTED`

- **根因**：第三方网关不支持 Codex 默认开启的内置 `web_search` 工具。
- **修复**：`renderCodex` 对非 `official_api_key` profile 在顶层写入 `web_search = "disabled"`；也可通过 `PUT /agents/codex/defaults` 的 `webSearch=disabled` 单点切换。

### ⑥ 容器配置了代理但插件内 `npm install` 极慢

- **根因**：`PluginEnvironmentSanitizer` 采用白名单继承宿主环境，若代理变量未入白名单会被过滤，子进程直连超时。
- **修复**：确认 `LinuxAllowList` 已放行 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`/`ALL_PROXY` 及小写形式（见 2-① 的核验脚本）。

### ⑦ 宿主机 `/usr/local/bin:ro` 遮蔽容器内 `node`/`go` 与 Node 版本要求

- **根因**：宿主机 bind mount `/usr/local/bin` 覆盖容器同名目录，容器内安装的 `node`/`go` 若只落在 `/usr/local/bin` 会被隐藏。
- **修复**：镜像构建把 `/opt/node/bin/{node,npm,npx,corepack}` 软链到 `/usr/bin/`（`Dockerfile.prodfordev`）；Paseo 依赖 `node:sqlite` 需 **Node >= 22.16**，`codex`/`opencode` 等运维命令也需确认 `command -v` 命中。

---

## 4. 实战排障技巧与可复用命令脚本

### 4.1 Windows PowerShell 调用 `-RemoteExec` 的 Base64 透传模板

避免 PowerShell 下引号与 `$` 被解析吞噬：先在本地 UTF-8 编码为 Base64，再在容器内 `base64 -d | sh`。

```powershell
$cmd = @'
node -e "console.log('hello', process.env.HOME)"
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cmd))
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -RemoteExec "echo $b64 | base64 -d | docker exec -i <CONTAINER> sh"
```

### 4.2 隔离 `TMPH` 无副作用探测 CLI 配置落盘格式

```bash
TMPH=$(mktemp -d); export HOME="$TMPH" XDG_CONFIG_HOME="$TMPH/.config"
mkdir -p "$TMPH/.commandcode" "$TMPH/.codex"
# 让 CLI 写入默认配置后直接读取落盘格式，再清理隔离目录
cmdc config list 2>&1 | head -30; find "$TMPH" -type f | head -20
rm -rf "$TMPH"
```

### 4.3 共享运行时库热同步到 `/opt/lwt/lib/cmdc-auth.js`

```bash
docker exec <CONTAINER> cp /app/plugins/_runtime/lib/cmdc-auth.js /opt/lwt/lib/cmdc-auth.js
docker exec <CONTAINER> sha256sum /opt/lwt/lib/cmdc-auth.js
# 对比源文件校验和，确认同步一致
```

### 4.4 容器内模拟 `dsh` `buildEnv()` 一键验证 `cmdc` 与 `claude` MCP/登录态

```bash
docker exec <CONTAINER> /usr/bin/node -e '
const { buildEnv } = require("/app/plugins/dsh/lib/service.js");
const env = buildEnv({ workspacesRoot: "/data/lwt/works", dshHome: "/tmp/dsh-verify" }, {});
console.log("CLAUDE_CONFIG_DIR=", env.CLAUDE_CONFIG_DIR);
console.log("CODEX_HOME=", env.CODEX_HOME);
console.log("OPENCODE_CONFIG_DIR=", env.OPENCODE_CONFIG_DIR);
console.log("PATH head=", (env.PATH || "").split(":")[0]);
console.log("CMDC_HOME=", env.HOME);
'
```

### 4.5 Codex `/responses` vs `/v1/responses` 与 `web_search="disabled"` 定位命令

```bash
docker exec <CONTAINER> sh -lc 'grep -n "base_url" /root/.codex/config.toml; grep -n "web_search" /root/.codex/config.toml'
docker exec <CONTAINER> curl -s -o /dev/null -w "%{http_code} %{content_type}\n" \
  -X POST "https://api.example.com/v1/responses" -H 'Content-Type: application/json' -d '{}' | head -5
# 若返回 200 text/html 说明命中了 SPA 前端，base_url 缺少 /v1；对照 normalizeCodexBaseURL 行为
```

---

## 5. 关联文档索引

- [live-acceptance-sop.md](../testing/live-acceptance-sop.md) — 声明式真机/在线验收 SOP（`accept-live.ps1` / `acceptance-cases.json`）
- [multi-agent-browser-mcp-verification-playbook.md](../testing/multi-agent-browser-mcp-verification-playbook.md) — 多 Agent 远程浏览器与 MCP 统一验收指南
- [AGENTS.md](../../AGENTS.md) — 部署双轨制、插件热更新铁律与凭据安全红线（第 3、7 节）
