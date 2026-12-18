# 多 Agent 官方订阅登录、多账号快照与自定义 Provider 切换指南

> 适用范围：LinuxWebTool（LWT）`agents-hub`（Agent 配置中心）托管的 `Claude Code`、`Codex`、`Antigravity CLI (agy)`、`Command Code (cmdc)`。  
> 文档定位：说明非 API Key 的**官方订阅（OAuth / 账号登录）**方式、无头容器回调技巧、**多官方订阅账号快照与受控切换**，以及**自定义 API / AI 网关 ↔ 官方订阅**之间的无缝双向切换与注意事项。

---

## 1. 现在有什么用

- **一次登录、双向无缝切换**：在 `agents-hub` 中启用自定义 Provider（如第三方中转或内置 `ai-gateway`）时会快照基线，**不会破坏**本地已保存的官方 OAuth 凭据；停用自定义 Provider 时自动清理第三方覆盖并还原回官方订阅态。
- **官方订阅多账号快照**：在 **Agent 配置中心 → 模型配置 → 官方订阅账号** 区，可为同一 Agent 保存多个官方订阅账号快照（仅认证文件白名单），在隔离暂存目录登录新账号，并在停用 Provider 后一键受控切换；切换同时更新主路径与 CloudCLI 镜像路径，成功后新开终端/新会话生效。
- **漂移保护与一键恢复**：激活账号后若规范路径凭据被外部原生登录改写，切换前会检测指纹漂移并阻止静默覆盖，可选择「保存当前为新快照」或二次确认后「丢弃外部变更并切换」；切换事务异常时界面显示恢复警示条并支持「回滚到切换前」。
- **防残留劫持**：
  - `claude`：停用时自动清理 `/root/.claude/settings.json`（含 CloudCLI 镜像）中的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`（即使旧无基线档案也会定向清理），保留 `.credentials.json`。
  - `codex`：停用时恢复 `config.toml` 并清理 `auth.json` 中的自定义 `OPENAI_API_KEY`，**保留 OAuth `tokens`**。
  - `agy`：停用或启用「官方类型且 API Key 留空」档案时，自动恢复/删除 `env.sh` 并清理 `~/.bashrc`、`~/.profile` 中的引用块。
  - `cmdc`：停用自定义 BYOK 仅移除 `providers.json` 对应条目，不影响 `auth.json`。
- **原生登录漂移保护**：若在自定义/官方档案激活期间运行过原生 `codex login` 或 `cmdc login` 改写 `auth.json`，停用时会检测指纹漂移并阻止静默覆盖，防止新登录凭据丢失。

---

## 2. 怎么使用：官方订阅登录（首次）

> **统一前置**：先在 **Agent 配置中心 → 模型配置** 中点击当前生效 Provider 的「**停用**」，再打开 **LWT 在线终端（PTY）** 执行下表命令。

| Agent | 官方订阅登录命令 | 无头容器 OAuth 回调技巧 | 状态核验 / 登出 | 凭据持久化路径（`/root` 持久卷） |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** (`claude`)<br>Claude Pro / Max | `claude auth login --claudeai`<br>可选长效 Token：`claude setup-token` | 复制终端打印的授权 URL 到本地浏览器完成授权，在 `Paste code here` 提示处粘贴授权码或回调 URL（无需暴露端口）；也可用内置 `remote-browser` 自动回调随机回环端口 | `claude auth status --json`<br>`claude auth logout` | `/root/.claude/.credentials.json`<br>配置：`/root/.claude/settings.json`<br>镜像：`cloudcli/home/.claude/settings.json` |
| **Codex** (`codex`)<br>ChatGPT Plus / Pro | **首选**：`codex login --device-auth`<br>备选：`codex login` | 优先使用 `--device-auth`（打印 URL + 一次性设备码，无需端口回调）；若用 `codex login` 需转发 `localhost:1455` 或用 `remote-browser` 打开 | `codex login status`<br>`codex logout` | `/root/.codex/auth.json`（订阅态含 `tokens`）<br>配置：`/root/.codex/config.toml`<br>镜像：`cloudcli/home/.codex/{config.toml,auth.json}` |
| **Antigravity CLI** (`agy`)<br>Google / Antigravity 账号 | `agy login --no-browser` | 复制 Google 授权 URL 到任意浏览器登录，将授权码或完整回调 URL 粘贴回终端（无需回调端口）；停用旧 Provider 后请**新开终端**再执行 | `agy login --status`<br>`agy logout` | 文件型 OAuth 凭据（无 D-Bus/keyring 时）：`<HOME>/.gemini/antigravity-cli/antigravity-oauth-token-unified`（终端为 `/root/.gemini/...`，Paseo/CloudCLI 为各自工作台 HOME）<br>配置：`<HOME>/.gemini/antigravity-cli/settings.json`<br>API Key 环境：`<HOME>/.gemini/antigravity-cli/env.sh`（不属于官方订阅快照）<br>镜像：`cloudcli/home/.gemini/antigravity-cli/` 与 `paseo/home/.gemini/antigravity-cli/` |
| **Command Code** (`cmdc`)<br>Command Code 账号 | `cmdc login` | 必须在真实 PTY（LWT 在线终端）运行；复制浏览器授权链接完成授权，或按提示粘贴 Key（不依赖 localhost 回调；无 TTY 会报 `Raw mode is not supported`） | `cmdc status`<br>`cmdc logout`<br>BYOK：`cmdc providers` | `/root/.commandcode/auth.json`<br>BYOK：`/root/.commandcode/providers.json`<br>CloudCLI / Paseo 通过软链共享 `auth.json` |

---

## 2.1 怎么使用：官方订阅多账号（保存快照 / 隔离登录 / 切换）

> 入口：**Agent 配置中心 → 模型配置**，选择 `Claude Code` / `Codex` / `Command Code (cmdc)` / `Antigravity CLI (agy)` 后展开「官方订阅账号」区。  
> **统一前置**：该 Agent 必须没有生效中的自定义 Provider（有生效 Provider 时切换/新增/采集按钮禁用，接口返回 `409 PROVIDER_ACTIVE`）；存在未完成恢复记录（`409 RECOVERY_PENDING`）时先处理恢复。

1. **保存当前登录为账号 A**：点击「+ 新增账号」→ 选择「保存当前登录」→ 填写账号 ID（`^[a-z0-9][a-z0-9_-]{0,31}$`）与标签 → 保存。若该 Agent 当前无激活账号，会自动设为当前并记录基线指纹（不修改现有凭据文件）。
2. **隔离登录新账号 B**：点击「+ 新增账号」→ 保持「隔离登录新账号」→ 填写 ID 与标签 → 下一步生成登录命令（含暂存目录环境变量，不含任何凭据）→ 复制后在 **LWT 在线终端（PTY）** 执行（`cmdc login` 必须真实 PTY；`agy` 必须保留 `HOME` / `XDG_CONFIG_HOME` 前缀；`claude` / `codex` 按下方无头回调技巧完成授权）→ 回到抽屉点击「我已登录，保存账号」。
3. **切换账号**：在目标账号卡片点击「设为当前」→ 确认弹窗会展示将更新的主路径与 CloudCLI 镜像路径（不展示文件内容）→ 确认后异步切换；成功后提示「已切换账号，请新开终端/新会话」。重复切换当前账号不会改写文件。
4. **更新快照**：当前生效账号卡片上的「更新快照」会用规范路径的现有登录态刷新该账号快照（仅限当前账号）。
5. **删除账号**：仅非激活账号可删除；删除仅清理快照与元数据，不触碰规范路径上的当前凭据。
6. **漂移处理**：若激活后凭据被原生登录或手动修改，切换时提示「检测到凭据漂移」：
   - 「保存当前为新快照」：把当前登录保存为当前激活账号的新快照，随后可再次切换；
   - 「丢弃外部变更并切换」：需二次确认，强制以目标账号快照覆盖并记录审计（`force=true`）。
7. **异常恢复**：若切换事务遗留待恢复记录，账号区顶部显示「配置需核对」警示条并禁用写操作；点击「回滚到切换前」可恢复原凭据并清除 pending。

**快照范围与存储**：每个 Agent 仅保存认证文件白名单（`claude`：`.credentials.json`；`codex`：`auth.json`；`cmdc`：`auth.json`；`agy`：`antigravity-oauth-token-unified`），明确排除 `settings.json` / `config.toml` / `providers.json` / `mcp.json` / `env.sh`、`antigravity-oauth-token-unified-session`（0 字节锁文件）与历史会话。快照保存在插件服务端私有状态目录 `{stateDir}/account-snapshots/<agent>/<id>/`（目录 `0700`，文件 `0600`，仅内部路径，界面不展示凭据内容）。`ProdForDev` 70/71 节点状态卷相互独立，账号快照**不会自动跨节点同步**。

**`agy` 特殊说明**：

- 官方订阅只支持**文件型 Google OAuth** 凭据 `antigravity-oauth-token-unified`。若 `agy` 当前为 Gemini API Key 形态（`env.sh` 含 `GEMINI_API_KEY`），「保存当前登录」会返回 `409 ACCOUNT_NO_CREDENTIALS`（`credentialMode: "api-key"`），界面会提示先停用 Provider/移除 `env.sh` 并执行 `agy login --no-browser`；不会把 API Key 冒充官方订阅快照。
- 「保存当前登录」会依次检查主 HOME（`/root`）、CloudCLI 工作台 HOME 与 Paseo 工作台 HOME（`<volume>/home/.gemini/antigravity-cli/`），因此 Paseo 中已登录的 `agy` 也能被正确纳管；切换账号时会同步写入这些目标，`settings.json` 与 `env.sh` 不会被覆盖。
- 界面账号区会显示检测到的 `credentialMode`（`oauth` / `api-key` / `missing`）与目标路径；若仍提示未找到凭据，请先用对应 HOME 执行 `agy login --status` 确认是 Google OAuth 登录态。

---

## 3. 怎么使用：自定义配置 ↔ 官方订阅双向切换

### 3.1 从「自定义 API / AI 网关」切回「官方订阅」
1. 进入 **Agent 配置中心 → 模型配置**，选择对应 Agent。
2. 点击当前生效 Provider 卡片上的「**停用**」。
3. 若为 `agy`，**新开一个终端窗口**（或在已有终端执行 `unset GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL`），让旧环境变量失效。
4. 若之前已登录过官方订阅，此时即可直接使用官方订阅；若尚未登录，按第 2 节在终端登录一次即可。

### 3.2 从「官方订阅」切到「自定义 API / AI 网关」
1. 在 **Agent 配置中心 → 模型配置** 中找到目标自定义 Provider（例如 `gw-claude`、`gw-codex`、`gw-agy`、`gw-cmdc`）。
2. 点击「**启用 / 生效**」即可自动快照基线并写入覆盖，原官方 OAuth 凭据不受影响。
3. 若为 `agy`，**新开一个终端窗口**（或执行 `source ~/.gemini/antigravity-cli/env.sh`）使新环境变量生效。

---

## 4. 关键注意事项与排障

1. **操作顺序铁律**：准备执行官方订阅登录前，**务必先点「停用」自定义 Provider 再登录**。
2. **激活期间原生登录的漂移保护**：若在自定义/官方档案生效期间手动跑了 `codex login` 或 `cmdc login`，后续点「停用」时会触发漂移检测并阻止静默覆盖，请按提示核对 `auth.json` 后再处理。
3. **`agy` 环境变量需要刷新 Shell**：`agents-hub` 停用/启用 `agy` 会维护 `/root/.gemini/antigravity-cli/env.sh` 及 `~/.bashrc`、`~/.profile` 引用块，但无法改写已经打开的旧终端进程内存；切换后请新开终端，或手动执行 `unset GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL` / `source ~/.gemini/antigravity-cli/env.sh`。
4. **`agy` 固定模型 + OAuth 用法**：除了直接「停用」外，也可以在 `agy` 下新建一条「官方类型 + API Key 留空」的档案来固定默认模型；启用它时同样会自动清理 `env.sh` 并走 Google OAuth。
5. **警惕 `claude auth status` 假阳性**：当 `/root/.claude/settings.json` 中存在自定义网关 `ANTHROPIC_AUTH_TOKEN` 时，`claude auth status` 会报告 `loggedIn: true, authMethod: oauth_token`，但这不代表真实 Claude 订阅已登录；真实订阅登录应以停用自定义 Provider 后 `/root/.claude/.credentials.json` 存在且 `claude auth status` 正常为准。
6. **多账号切换与 Provider 互斥**：切换官方账号前必须先停用当前自定义 Provider；Provider 生效期间账号切换/采集/登录会话均被禁用或返回 `409 PROVIDER_ACTIVE`。停用 Provider 后原账号凭据保持一致，可继续切换其他账号。
7. **只读模式**：关闭系统设置中的「允许写操作（`allowWrites`）」后，账号新增、登录会话、采集、切换、删除与恢复回滚均被禁用（接口返回 `403 READ_ONLY`）。
8. **`agy` 报 “no active credential file found” / 确认登录形态**：先确认凭据文件为 `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token-unified`（Paseo/CloudCLI 各自工作台 HOME 同样适用），并以对应 HOME 运行 `agy login --status`。若只剩 `env.sh` 中的 `GEMINI_API_KEY`，说明当前是 API Key 形态而非官方订阅，需先停用 Provider/移除 `env.sh` 再执行 `agy login --no-browser`。切换后请新开终端/会话使新账号生效。
9. **一句话总结**：**停用自定义 = 回到官方订阅，启用自定义 = 切到 API/网关；官方订阅可保存多个账号快照、先停用 Provider 再切换并新开终端；切 `agy` 记得新开终端。**
