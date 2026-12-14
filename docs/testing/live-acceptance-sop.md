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
4. **凭据严格脱敏**：凭据仅在运行时从本地 `env/.envdev` 或 `env/.envprod` 读取，报告输出前自动将密码、JWT 与 Bearer 令牌替换为 `[REDACTED]`。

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
2. **新增容器/终端探针（`container-check`）**：使用 `{{CONTAINER}}` 占位符，脚本自动按 `-Target` 替换为 `linuxwebtool-dev` 或 `linuxwebtool`。
3. **新增真机浏览器视觉/手势检查（`ui-guided`）**：补充 2~3 条可观测的验收步骤，`-Mode AutoOnly` 自动跳过、`-Mode Full`/`UiOnly` 执行引导。
4. **改完必跑离线自检**：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -DryRun
   ```
