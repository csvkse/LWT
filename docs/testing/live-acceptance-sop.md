# LinuxWebTool 真机/在线核心功能自动化验收操作手册（SOP）

- **适用范围**：每次核心改动、新增插件、UI 交互优化或发布前，对 Dev（`5271`）或 Official（`5270`）目标主机执行 **30~60 秒核心功能全自动快检**（可选叠加手机/桌面浏览器真机引导验收）。
- **参考模式**：沿用 MobileTool 声明式真机快检体系（声明式 JSON 用例表 + 策略执行器 + 脱敏报告 + 脏数据自动清理）。
- **关联资产**：
  - 执行脚本：[scripts/accept-live.ps1](../../scripts/accept-live.ps1)
  - 声明式用例清单：[scripts/acceptance-cases.json](../../scripts/acceptance-cases.json)
  - 静态回归契约：[scripts/verify-ui-and-agent-contracts.mjs](../../scripts/verify-ui-and-agent-contracts.mjs)

---

## 1. 核心纪律（只测不改、零残留、零泄露）

1. **一轮验收只测不改**：发现接口异常、鉴权越权或容器故障时记录进报告，严禁在验收中途穿插热修导致基线漂移。
2. **单项失败不中断**：`accept-live.ps1` 独立捕获每条用例异常，跑完全部清单后统一汇总并按失败数返回退出码。
3. **脏数据零残留**：写入型探针统一使用 `qa-smoke-*` 命名，并在用例 `cleanup` 阶段自动删除。
4. **凭据严格脱敏**：凭据仅在运行时从本地 `env/.env.dev.70`、`env/.env.prodfordev.<node>` 或 `env/.env.prod.60` 读取，报告输出前自动将密码、JWT 与 Bearer 令牌替换为 `[REDACTED]`。

---

## 2. 快速执行命令

```powershell
# 1. 离线自检用例清单（不发网络请求，适合 CI 或修改用例后自检）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -DryRun

# 2. Dev 环境全自动快检（HTTP/API + Ingress 安全负例 + 前端 ESM + 容器与 claude shim，约 20~40 秒）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode AutoOnly

# 3. 定向抽检（按 Case ID 前缀，如只跑插件 PLG-* 或容器 CLI-*）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode AutoOnly -CaseFilter "PLG-*"

# 4. 全量验收（自动探针 + 桌面/手机浏览器真机 UI 引导留证）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode Full

# 5. 生产环境只读快检（不含人工 UI 交互）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Official -Mode AutoOnly
```

### 验收产物
每轮运行自动输出至 `artifacts/live-acceptance/acceptance-<yyyyMMdd-HHmmss>/`（已被 `.gitignore` 忽略）：
- `report.md`：人类可读汇总报告（含「待修复问题与阻塞清单」与全量明细表）
- `report.json`：结构化 JSON 结果（便于持续追踪或二次分析）

---

## 3. 扩展新用例指南

无需修改 `scripts/accept-live.ps1` 主循环，直接向 [scripts/acceptance-cases.json](../../scripts/acceptance-cases.json) 追加条目：

1. **新增接口/插件探针（`http-probe`）**：声明 `method`、`path`、`auth`、`expectStatus`、`expectContains` / `expectContainsAll`；写操作必须使用 `qa-smoke-*` 并配置 `cleanup`。
2. **插件未安装跳过（`requiresPlugin`，适用于任意 runner）**：声明插件 ID 字符串或数组。运行时执行器用管理员会话查询一次 `GET /api/Plugins` 并缓存；仅当条目缺失或 `state` 为 `MissingRuntime`（数值 `7`）时该用例记为 `SKIP` 并在报告写明原因。插件已安装但处于 `Stopped`/`Crashed`/`Error` 等状态时仍照常执行并如实 `FAIL`，不掩盖真实故障；插件清单查询失败时同样不跳过。
2b. **目标容器缺少 CLI/路径时跳过（`requiresPath`，适用于任意 runner）**：声明容器内路径字符串或数组（如 `CLI-01` 的 `/root/.local/bin/claude`）。运行时在目标容器内探测 `test -e <path> || command -v <basename>`；路径与同名 CLI 均不存在时用例记为 `SKIP` 并写明原因（例如 Dev 容器未安装 claude CLI，shim 由 cloudcli 插件安装/启动时 `publishToPath` 惰性发布，镜像本身不内置）。只要路径存在，后续步骤仍照常执行并对 shim 内容或 `--version` 异常判 `FAIL`。 若宿主机存在 npm 全局安装（如 agents-hub 安装 `@anthropic-ai/claude-code` 到 `/root/.local/bin/claude` 裸软链）覆盖了 shim，cloudcli 启动/重发布会把该路径替换为带 `CLAUDE_CONFIG_DIR` 回退的 shim；安装/升级 CLI 后若被重新覆盖，重新触发 `POST /agents/publish` 或重启 cloudcli 插件即可自愈。
3. **新增容器/终端探针（`container-check`）**：使用 `{{CONTAINER}}` 占位符，脚本自动按 `-Target` 替换为 `linuxwebtool-dev` 或 `linuxwebtool`。
4. **新增真机浏览器视觉/手势检查（`ui-guided`）**：补充 2~3 条可观测的验收步骤，`-Mode AutoOnly` 自动跳过、`-Mode Full`/`UiOnly` 执行引导。
5. **改完必跑离线自检**：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -DryRun
   ```
