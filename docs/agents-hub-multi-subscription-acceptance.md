# agents-hub 多官方订阅账号真机部署与验收报告

> 验收日期：2026-12-18  
> 目标环境：ProdForDev 节点 70（`http://10.126.1.70:5272`，容器 `linuxwebtool-prodfordev`，配置 `env/.envprodfordev`）  
> 权威设计：[`docs/agents-hub-multi-subscription-plan.md`](agents-hub-multi-subscription-plan.md)  
> 约束声明：未触碰生产 `5270`；仅使用插件热更，未重启 `linuxwebtool-prodfordev` 容器；报告中不含任何真实凭据、令牌、账号邮箱或完整配置文件内容。

---

## 1. 结论摘要

| 项目 | 结果 |
| :--- | :--- |
| 上线前容器内备份（700/600） | **通过**，备份目录 `/root/lwt-acc-backup-20261218-041500`，234 MB |
| ProdForDev70 agents-hub 插件热更新 | **通过**，零容器重启，PID `3778800 -> 3941756`，约 9.0 秒，二进制 SHA256 校验一致 |
| 自动化验收 `accept-live.ps1 -CaseFilter "ACC-*"` | **3/3 PASS**（见第 4 节；注意 ACC-03 用例路径与实际状态目录不一致） |
| Go 单元/集成测试 | **全部通过**（含 accounts 测试 38.6s） |
| 前端与契约门禁 | **全部通过** |
| 权限与无泄露实测 | **通过**：账号目录 `700`、文件 `600`、`accounts.json` `600`，合成哨兵未出现在 API/预览/审计/任务/错误响应/浏览器中 |
| Provider 互斥与 UI 双端 | **实测通过**（API `409 PROVIDER_ACTIVE`，桌面与 390px 窄屏无 pageerror、无布局溢出） |
| 真实官方订阅账号 A→B 切换全链路（ACC-01/02/03/04） | **阻塞**：环境无已登录官方 OAuth 订阅账号，也无第二个已授权账号；如实记录，不伪造切换证据 |
| 漂移/恢复/回退演练（ACC-06/07/10） | **部分**：单元测试覆盖；真机切换、pending、版本回退未执行（会改写现网真实凭据或需回退运行中版本） |

---

## 2. 上线前检查与备份

### 2.1 备份前状态（只读核验，未打印任何凭据）

- 容器：`linuxwebtool-prodfordev`，`Up` 健康，`127.0.0.1:18084` 监听，容器创建/启动时间 `2026-12-17T19:20:54Z`。
- 实际状态目录：`LWT_STATE_DIR=/app/data/plugins_data/volumes/agents-hub/state`（不在共享 `/data/lwt` 工作区）。
- `provider-recovery.json`：存在，遍历 `pending=true` 数量为 **0**。
- `account-recovery.json`：不存在。
- `accounts.json` / `account-snapshots/`：备份前不存在。
- 既有 Provider：`claude` 生效 `gw-claude`，`cmdc` 生效 `cmdc-offical`；`codex` / `agy` 未启用 Provider。
- 状态目录本身权限为 `755`（既有状态，本次未修改）；新账号子目录/文件按实现创建为 `700/600`。

### 2.2 容器内备份

执行位置：容器内 `/root`（持久化私有卷，不进入仓库、`/data/lwt/works` 或验收报告）。

- 备份目录：`/root/lwt-acc-backup-20261218-041500`，权限 `700`。
- 归档与基线文件（均 `600`，共约 234 MB）：
  - `agents-hub-state.tar.gz`：`/app/data/plugins_data/volumes/agents-hub/state`
  - `agents-hub-plugin.tar.gz`：`/app/data/plugins/agents-hub`（热更前二进制、UI、运行时）
  - `root-.claude.tar.gz`、`root-.codex.tar.gz`、`root-.commandcode.tar.gz`、`root-.gemini_antigravity-cli.tar.gz`
  - `baseline-sha256.txt`：受影响的规范凭据路径存在性/权限及 SHA-256（仅保存于备份目录，不写入本报告）
- 备份核验：`stat -c '%a %n'` 目录 `700`，全部归档文件 `600`。

---

## 3. 插件热更新

执行命令：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -HotUpdatePlugin agents-hub
```

实测结果：

- Preflight 安全门禁通过。
- 本地交叉编译 Linux/amd64 静态 ELF（`CGO_ENABLED=0`），SHA256：
  `3cb62955d948b12f950e037fc2c86d57e76486906d5ebe19bb776c398cbd6f6e`
- 原子切替后通过统一插件平台 REST API 重启微服务（非容器）：
  - 旧 PID `3778800`，新 PID `3941756`，热重载延迟 `9007 ms`
  - 容器内二进制 SHA256 与本地一致
  - 监听 `tcp 127.0.0.1:18084`（PID `3941756/agents-hub`）
- 容器未重启：`State.Status=running`，`State.StartedAt=2026-12-17T19:20:54.68560807Z`，`Created` 与启动时间一致。
- 未触碰生产 `5270`。

---

## 4. 自动化验收（accept-live.ps1 ACC-*）

执行命令：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 70 -Mode AutoOnly -CaseFilter "ACC-*"
```

结果：**Total: 3 | PASS: 3 | FAIL: 0 | SKIP: 0**  
产物目录：`artifacts/live-acceptance/acceptance-20261218-041358/`（`report.md` / `report.json`，已脱敏）。

| Case | 结果 | 实测要点 |
| :--- | :---: | :--- |
| ACC-01 账号接口可达性与未认证边界 | PASS | 管理员会话 `GET /plugins/agents-hub/accounts` → 200，含 `ok/activeByAgent/accounts/agents`；未认证 → 401 |
| ACC-02 静态 UI 契约标记 | PASS | `GET /api/Plugins/agents-hub/Assets/ui/index.html` → 200，含 `agent-accounts-section`、`account-drawer`、`account-switch-modal`、`accounts-recovery-bar`、`ACCOUNT_DRIFT`、`/accounts/recovery/rollback` |
| ACC-03 端口与权限核验 | PASS（有路径偏差） | 端口 18084 存活；用例查询的 `/app/data/plugins/agents-hub/state` 不存在，因此以 `ABSENT` 分支通过 |

> **发现**：`scripts/acceptance-cases.json` 中 ACC-03 检查的是旧路径 `/app/data/plugins/agents-hub/state`，而 ProdForDev70 实际 `LWT_STATE_DIR=/app/data/plugins_data/volumes/agents-hub/state`。当前用例会因目录不存在走 `ABSENT` 分支并显示 PASS，存在“假阳性”风险。本次按最小范围未修改用例文件，建议后续将 ACC-03 路径改为实际状态目录或通过环境变量动态探测。

---

## 5. 真机功能、权限与泄露核验

### 5.1 API 与 Provider 互斥（实测）

- `GET /plugins/agents-hub/accounts` → 200；四个 Agent 均返回 `loginMode=isolated`、目标路径列表（含检测到的 CloudCLI 镜像路径）、`providerActive`、`recoveryPending`。
- 初始 `accounts=[]`；`claude` / `cmdc` 因存在生效 Provider，`providerActive=true`；`codex` / `agy` 为 `false`。
- 对 `claude`（生效 Provider `gw-claude`）创建测试账号后：
  - `POST /accounts/{id}/login-session` → `409 PROVIDER_ACTIVE`
  - `POST /accounts/{id}/capture` → `409 PROVIDER_ACTIVE`
  - `POST /accounts/{id}/switch` → `409 PROVIDER_ACTIVE`
  - 审计记录 `account-switch` 失败摘要（`precheck failed`），无凭据内容。
- 负例：`PUT` 缺少 `confirm=true` → `400 CONFIRM_REQUIRED`；非法账号 ID `Bad_ID` → `400 INVALID_ACCOUNT_ID`；无快照切换 → `409 ACCOUNT_SNAPSHOT_MISSING`。

### 5.2 合成哨兵与泄露检查（实测）

使用合成哨兵凭据（占位数据，非真实凭据）在隔离暂存目录完成 `login-session -> staging 写入 -> capture(staging) -> preview -> audit -> delete` 闭环：

- 哨兵内容：合成 JSON（`access_token` / `id_token` 为 `lwt_synthetic_*` 占位字符串，不记录真实令牌）。
- `capture(staging)` → 200，`hasSnapshot=true`，`adopted=false`。
- `GET /accounts`、`POST /preview`、`GET /audit`、`GET /jobs`、错误响应全文扫描：**均未出现合成哨兵值**。
- `preview` 仅返回 `targets[].path/exists/mirror/drift/providerLocked`、`driftPaths`、`snapshotReady`、`providerActive`、`recoveryPending` 等元数据，不含文件内容或哈希。
- 审计新增事件仅含 `agent`、`source`、`files` 数量等摘要（例如 `account-capture ... detail="agent=codex source=staging files=1 adopted=false"`）。
- 清理：测试账号通过 `DELETE /accounts/{id}?confirm=true` 删除；`account-snapshots/`、`account-staging/` 下测试目录已删除；当前 `accounts=[]`，无残留。

### 5.3 权限核验（实测 stat）

| 路径 | 权限 |
| :--- | :---: |
| `/app/data/plugins_data/volumes/agents-hub/state/account-snapshots` | `700` |
| `.../account-snapshots/codex` | `700` |
| `.../account-snapshots/codex/<account>` | `700` |
| `.../account-snapshots/codex/<account>/manifest.json` | `600` |
| `.../account-snapshots/codex/<account>/auth.json` | `600` |
| `.../account-staging/codex/<account>` | `700` |
| `.../state/accounts.json` | `600` |
| `.../state/account-recovery.json` | 不存在（`ABSENT`） |
| 状态目录位置 | 不在 `/data/lwt` 下 |

### 5.4 内置浏览器（headless Chrome / CDP）UI 双端实测

浏览器：Chrome `159.0.8154.60`（headless），通过 CDP 注入管理员会话后打开 `#/workbench/agents-hub`，未输出任何令牌（嵌入 iframe 的 `src` 查询参数按平台既有机制携带会话令牌，本报告不记录）。

桌面端（有效视口 `1414x900`）：

- 工作台加载成功，iframe 标题 `Agent 配置中心 · LinuxWebTool`，账号区/抽屉/切换弹窗/恢复条 DOM 均存在。
- Claude Code（Provider 生效）：显示提示“先停用当前 Provider 再切换官方订阅账号。”，`+ 新增账号` 按钮禁用；空态文案正确。
- Codex（无 Provider）：提示隐藏，`+ 新增账号` 可用。
- 抽屉交互：
  - 非法账号 ID（`-bad`）校验提示 `账号 ID 需匹配 ^[a-z0-9][a-z0-9_-]{0,31}$...`，不进入下一步。
  - 合法 ID 进入隔离登录步骤，展示 `CODEX_HOME='.../account-staging/codex/...' \ /root/.local/bin/codex login --device-auth`（仅路径，无凭据）及暂存目录。
  - 关闭后账号卡片显示“未采集”；无快照时“设为当前”禁用，“删除”可用。
- 无 `pageerror`、无 `console.error`、无 HTTP `>=400` 响应、无网络加载失败。

窄屏/移动端（`390x844`）：

- 宿主页与 iframe 的 `scrollWidth == innerWidth == 390`，无横向溢出。
- 新增账号抽屉以底部弹层形式展开：面板宽度 `390`，`top=392 / bottom=800`（视口高 800），`align-items: flex-end`，内容区无溢出（`scrollHeight == clientHeight`）。

日志说明：浏览器 `Log.entryAdded` 记录到 2 条 `Permissions policy violation: focus-without-user-activation is not allowed in this document.`，源于自动化脚本无用户手势触发抽屉输入框 `focus()`；不属于未捕获异常（`pageerror=0`、`console.error=0`），记录备查。

---

## 6. 设计验收清单对照（第 9.2 节 ACC-01 ~ ACC-10）

| 编号 | 验收点 | 本次状态 | 证据 / 阻塞说明 |
| :--- | :--- | :---: | :--- |
| ACC-01 | 现有登录纳管 | **阻塞** | 环境内 `claude`/`codex`/`cmdc` 当前为 Provider API-Key 形态，`agy` 未登录，无官方 OAuth 订阅登录态可供纳管；未把 Provider API Key 冒充官方订阅快照。Go 单测覆盖 `capture(active)` 权限/字节一致/不修改源文件 |
| ACC-02 | 隔离登录新账号 | **阻塞** | 无第二个已授权官方订阅账号，未伪造登录/切换证据。补偿证据：真机完成隔离暂存目录创建、合成哨兵 `capture(staging)`、暂存清理；Go 单测覆盖 A/B 双账号切换 |
| ACC-03 | 切换与生效 | **阻塞** | 无可切换的真实 OAuth 账号；未对现网真实 `/root/.codex/auth.json` 执行合成覆盖。Go 单测覆盖主路径 + CloudCLI 镜像写入、A→B 切换与回滚 |
| ACC-04 | 切换回来与幂等 | **阻塞（单测通过）** | 真机缺真实账号；Go 单测覆盖 B→A、重复切换幂等、`preview`/`switch` 一致性 |
| ACC-05 | Provider 互斥 | **通过（实测）** | `409 PROVIDER_ACTIVE`（login-session/capture/switch）+ UI 提示与按钮禁用；未停用现网 Provider 做回归，避免影响现网配置；单测覆盖停用后可用 |
| ACC-06 | 漂移保护 | **未真机执行（单测通过）** | 真机需切换账号并修改真实凭据路径才能触发；Go 单测覆盖 `ACCOUNT_DRIFT`、`capture(active)`、`force=true` 审计 |
| ACC-07 | 中断/恢复 | **未真机执行（单测通过）** | 未人为制造 pending；Go 单测覆盖 `409 RECOVERY_PENDING`、`recovery/rollback` 恢复与清 pending |
| ACC-08 | 权限与泄露 | **通过（实测）** | 目录 `700`、快照/元数据 `600`、不在共享工作区；合成哨兵在列表/预览/任务/审计/错误响应中都未出现；浏览器无 `pageerror`/`console.error` |
| ACC-09 | UI 双端 | **部分通过** | 桌面与 390px 窄屏实测账号区、空态、Provider 禁用态、抽屉、ID 校验、隔离登录命令、无横向溢出、无 pageerror；真实账号卡片切换/漂移弹窗/恢复条缺真实账号或 pending 场景，未做真机视觉验收（DOM 契约标记已验证） |
| ACC-10 | 回退演练 | **部分** | 已完成上线前备份（700/600）与零停机热更新；完整“回退旧插件→验证→重新热更”演练未执行，当前运行热更后版本 `3941756`，备份可用于回退 |

### 6.1 `scripts/acceptance-cases.json` ACC-* 对照

- ACC-01（HTTP 探测）：**PASS**
- ACC-02（静态 UI 标记）：**PASS**
- ACC-03（容器检查）：**PASS（但存在旧路径假阳性，见第 4 节）**
- ACC-04（桌面/窄屏交互）：**部分手动真机覆盖**（headless Chrome 实测，非交互式 `ui-guided` 未运行）
- ACC-05（真实切换/漂移/回滚）：**阻塞**（无真实第二账号/风险考虑）
- ACC-06（凭据泄露）：**核心项已实测覆盖**（合成哨兵 + 权限）
- ACC-07（热更新与回退演练）：**热更新与备份完成；完整回退未执行**

---

## 7. 其它验证命令与结果

| 命令 | 结果 |
| :--- | :--- |
| `go -C plugins/agents-hub test ./...` | 全部包通过（`internal/hub 38.626s`） |
| `node scripts/verify-ui-and-agent-contracts.mjs` | 通过 |
| `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` | 通过 |
| `node scripts/token-lint.cjs` | 117 项通过，0 失败 |
| `pwsh ... accept-live.ps1 -Target ProdForDev -Node 70 -Mode AutoOnly -CaseFilter "ACC-*" -DryRun` | 选中 3 项 |

---

## 8. 清理与当前状态

- QA 临时账号已全部通过删除接口清理，当前 `GET /accounts` 返回 `accounts=[]`。
- 仅保留插件正常运行时目录结构：`account-snapshots/`、`account-staging/`（空子目录，`700`）与 `accounts.json`（空账号列表，`600`）；`account-recovery.json` 不存在。
- 容器内备份保留于 `/root/lwt-acc-backup-20261218-041500`（`700/600`），供后续回退或人工复核使用。
- 未修改仓库文件；唯一新增交付物为本报告 `docs/agents-hub-multi-subscription-acceptance.md`。

---

## 9. 遗留阻塞与建议

1. **真实双账号 E2E 阻塞**：需操作员在 ProdForDev70 使用两个已授权官方订阅账号（A/B）完成 ACC-01~04 真机验收，并选择可接受 Provider 临时停用的窗口验证 ACC-05 的停用回归。
2. **accept-live ACC-03 路径修正**：将 `scripts/acceptance-cases.json` 中 ACC-03 的 `/app/data/plugins/agents-hub/state` 改为实际 `LWT_STATE_DIR`（`/app/data/plugins_data/volumes/agents-hub/state`）或动态探测，避免 `ABSENT` 分支造成假阳性。
3. **状态目录权限加固（可选）**：当前 `state` 根目录为既有 `755`，新账号子目录与文件已严格 `700/600`；是否将根目录收紧为 `700` 需结合其他插件/运维脚本读取需求评估后再改。
4. **待验证项（沿用设计 10.2）**：`agy` 登录后实际产生的 OAuth token 文件名白名单仍需真实登录差分确认；CloudCLI 镜像在真实切换下的实际权限/所有权需真机复核。
5. **浏览器日志**：自动化无用户手势聚焦触发 2 条 Permissions policy 提示；建议在人工浏览器验收时确认正常点击流程不再出现。
