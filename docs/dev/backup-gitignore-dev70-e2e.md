# BackupSync .gitignore 排除规则 Dev70 E2E 与浏览器验收（2026-12-18）

- 范围：仅 Dev（`linuxwebtool-dev`，`http://10.126.1.70:5271`，配置来自 `env/.envdev`）。未触碰生产 `10.126.1.60:5270` 与 ProdForDev `5272`；未打印或提交任何凭据；未执行任何 Git 写操作。
- 结论：后端引擎 × 树内 `.gitignore` 开关 4/4 通过；浏览器端编辑器 / 测试路径 / 导入预演与警告 / 导出均可用，桌面与窄屏无横向溢出；**发现 1 个前端缺陷**：`ExcludeRuleImportModal.js` 模板调用 `resetPreview()`，但 `setup()` 未将其暴露，导致在导入弹窗文本域输入/切换格式时抛出 `TypeError: resetPreview is not a function`（控制台 error）。

## 1. 引擎 × 树内 `.gitignore` 开关矩阵（真机容器后端）

- 方式：管理员 JWT 通过 `POST /api/BackupSync/Tasks` 创建临时任务 `qa-smoke-bk-<engine>-<toggle>-<stamp>`，`POST /api/BackupSync/Tasks/{id}/Run` 同步执行，容器内 `find` 核对实际落盘文件集合；跑完后 `DELETE /api/BackupSync/Tasks/{id}` 删除任务并清理容器 `/tmp/qa-smoke-bk`。
- 临时源目录（容器内 `/tmp/qa-smoke-bk/source`）：

```
node_modules/x.js
a.log
keep.log
src/main.cs
sub/.gitignore   # 内容：*.tmp / !keep.tmp / build/
sub/keep.cs
sub/drop.tmp
sub/keep.tmp
sub/build/out.bin
```

- 任务用户规则（`excludeRules`）：`node_modules/`、`*.log`、`!keep.log`。
- 预期集合：
  - 开关 OFF：`keep.log`、`src/main.cs`、`sub/.gitignore`、`sub/keep.cs`、`sub/drop.tmp`、`sub/keep.tmp`、`sub/build/out.bin`
  - 开关 ON：`keep.log`、`src/main.cs`、`sub/.gitignore`、`sub/keep.cs`、`sub/keep.tmp`

| 引擎 | 模式值 | 树内 `.gitignore` | Run 结果 | 实际落盘文件 | 预期差异 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| mirror（直接镜像同步） | `TaskMode.Sync=1` | OFF | Success | `keep.log, src/main.cs, sub/.gitignore, sub/build/out.bin, sub/drop.tmp, sub/keep.cs, sub/keep.tmp` | 无 | PASS |
| mirror（直接镜像同步） | `TaskMode.Sync=1` | ON | Success | `keep.log, src/main.cs, sub/.gitignore, sub/keep.cs, sub/keep.tmp` | 无 | PASS |
| snapshot（增量硬链接快照） | `TaskMode.Backup=2` | OFF | Success（快照 `20261218_221132`） | `keep.log, src/main.cs, sub/.gitignore, sub/build/out.bin, sub/drop.tmp, sub/keep.cs, sub/keep.tmp`（另有元数据 `manifest.json`，非源文件） | 无 | PASS |
| snapshot（增量硬链接快照） | `TaskMode.Backup=2` | ON | Success（快照 `20261218_221133`） | `keep.log, src/main.cs, sub/.gitignore, sub/keep.cs, sub/keep.tmp`（另有元数据 `manifest.json`，非源文件） | 无 | PASS |

- 关键点确认：
  - `node_modules/` 目录被剪枝，`node_modules/x.js` 在 4 种组合均未入队；
  - `a.log` 被 `*.log` 排除，`keep.log` 被 `!keep.log` 重新纳入；
  - 开关 OFF 时子目录 `.gitignore` 被忽略（`sub/drop.tmp`、`sub/build/out.bin` 被复制）；
  - 开关 ON 时按 `sub/` 作用域生效：`*.tmp` 排除 `sub/drop.tmp`，`!keep.tmp` 重新纳入 `sub/keep.tmp`，`build/` 目录被剪枝。
- 清理验证：4 个任务 `DELETE` 均返回 HTTP 200；`GET /api/BackupSync/Tasks` 无 `qa-smoke-bk-*` 残留；容器内 `/tmp/qa-smoke-bk` 已删除（`cleaned`）。

## 2. 浏览器验收（`#/backup-sync`，Playwright MCP）

环境：浏览器已登录管理员会话（`http://10.126.1.70:5271/app/#/backup-sync`），通过「新建任务」弹窗验证，未点击「确认保存」，未创建持久任务。

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| `.gitignore` 编辑器 | PASS | 输入 4 条规则后显示「4 条生效」、4 个 chips（`!` 否定高亮）、注释行不计入规则数；树内 `.gitignore` 开关可勾选（默认关闭，勾选后 checked）。`artifacts/backup-gitignore-dev70/01-gitignore-editor-test-path.png` |
| 测试路径工具（排除/否定） | PASS | `node_modules/x.js` →「路径被规则排除（来源: 任务排除规则，行 2） · 规则: node_modules/（行 2）」；`keep.log` →「路径未被排除 · 规则: !keep.log（行 4）」。同上截图 |
| 导入预演弹窗 + 警告 | PASS（有缺陷，见 §3） | 粘贴含 Included 与 `size 100000` 的 `.tix`，自动识别格式 `tix`、任务 `qa-smoke-tix`、规则 4 条、映射警告 2 条（Included 白名单近似；`size 100000` 无法映射）、只读规范化预览 `!keep.txt / *.log / .vs / /C#/build`；「应用到编辑器」后 chips 同步更新并提示「导入规则已应用到编辑器，请保存任务使其生效」。`artifacts/backup-gitignore-dev70/02-import-preview-warnings.png` |
| 导出 | PASS | 点击「导出 .gitignore」→ 触发下载 `exclude-rules.gitignore`，提示「已导出 gitignore 排除规则」；点击「导出 .tix」→ 下载 `exclude-rules.tix`，提示「已导出 tix（含 1 条近似/损失警告）」。`artifacts/backup-gitignore-dev70/03-export-tix-toast.png` |
| 横向溢出 | PASS | 1280×720：`docScrollW 1272 <= docClientW 1280`，弹窗 panel `scrollW == clientW`（670/670），内容纵向滚动（正常）。390×844：`docScrollW 382 <= 390`，panel `348/348` 无横向溢出。`artifacts/backup-gitignore-dev70/04-editor-mobile-390x844.png` |
| Console error | **FAIL（1 项前端缺陷）** | 仅在导入弹窗文本域输入时出现 38 条 `TypeError: resetPreview is not a function`；页面加载、编辑器、测试路径、导出无其他错误。 |

截图路径：
- `artifacts/backup-gitignore-dev70/01-gitignore-editor-test-path.png`
- `artifacts/backup-gitignore-dev70/02-import-preview-warnings.png`
- `artifacts/backup-gitignore-dev70/03-export-tix-toast.png`
- `artifacts/backup-gitignore-dev70/04-editor-mobile-390x844.png`

## 3. 发现的前端缺陷（未在本次范围修复）

- 位置：`src/LinuxWebTool.WebHost/wwwroot/app/components/ExcludeRuleImportModal.js` 第 90 行 `setup()` 返回对象缺少 `resetPreview`，但模板第 107 行（格式 `@change="resetPreview()"`）与第 123 行（文本域 `@input="resetPreview()"`）直接调用它；函数定义在第 21 行。
- 现象：在导入弹窗文本域输入（或切换格式）时每次触发 `TypeError: resetPreview is not a function`（Vue 事件处理器内未捕获异常，控制台 error）。
- 影响：`form.content`/`form.format` 仍通过 `v-model` 更新，点击「预演导入」仍能正常请求并展示结果/警告/应用；但输入/切换格式时旧的预演结果不会被清空（`resetPreview` 未执行），且违反前端「无未捕获 Console Error」质量红线。
- 建议修复（最小改动）：在 `return { ... }` 中加入 `resetPreview`。

## 4. 其他观察

- 导入应用到编辑器后，测试路径面板保留上一次结果文案（如 `!keep.log（行 4）`），未随编辑器规则变更重置；属轻量 UI 状态刷新问题，不影响接口正确性。
- 快照引擎在快照目录额外写入 `manifest.json`（引擎元数据，非源文件复制结果），做集合比对时已单独剔除。
- 浏览器验收未保存任务，Dev 数据库未新增 `qa-smoke-*` 任务。

## 5. Final verification（2026-12-18 22:15–22:17，仅 Dev）

### 5.1 `scripts/deploy-remote.ps1` 变更审查（只读，未修改脚本）

- 语法校验：`pwsh -NoProfile -Command "[scriptblock]::Create((Get-Content -Raw scripts/deploy-remote.ps1)) | Out-Null"` 通过。
- `tar.exe` 解析：`Resolve-TarExe` 优先返回 `%SystemRoot%\System32\tar.exe`（Windows bsdtar），失败才回退 `Get-Command tar.exe`；本机 6 处本地打包（行 822/854/926/1015/1172/1373）均已改用 `$tarExe`，远端 `tar -xzf -` 属 Linux 侧命令保持不变，处理一致；正常路径参数与产物不变。
- SSH 重试：`Get-SshCommonArgs` 增加 `ConnectTimeout=15`/`ServerAliveInterval=10`/`ServerAliveCountMax=3`；`Invoke-SshWithRetry` 仅对 `kex_exchange_identification`/`Connection closed`/`Connection reset`/`Broken pipe`/超时等瞬态错误重试，最多 3 次，退避 2s/4s；`Invoke-RemoteSsh`、`Invoke-RemoteScriptText`、`Invoke-SshStream` 统一走该封装，成功路径解析与返回值语义基本保持。
- 风险（建议后续修改，非阻断）：
  1. 重试会包裹非幂等远端命令：`docker run -d --name <容器>`（连接中断在远端已执行后重试会报名称冲突）、`/api/SelfUpdate/stage-release`、`/api/SelfUpdate/activate` 等 POST（可能重复触发）、tar 流式解包；建议对变更类命令禁用重试或先做幂等探测。
  2. `Invoke-RemoteSsh` 由 `& ssh @sshArgs` 改为 `2>&1` 合并 stderr 进入返回值（原实现不捕获 stderr），可能污染按 stdout 解析的调用方（如 `docker images -q`）；建议 stdout/stderr 分离。
  3. `Resolve-TarExe` 中 `Join-Path $env:SystemRoot ...` 在 `$env:SystemRoot` 为空时会先抛错；且 32 位 PowerShell 下 `System32` 重定向可能命中 SysWOW64；脚本顶层即解析 tar，使 `-CheckOnly`/`-Rollback` 等不需要 tar 的模式也依赖 tar.exe。

### 5.2 导入弹窗 Console 修复复验（Playwright MCP，`#/backup-sync`，硬刷新）

- 流程：`Ctrl+Shift+R` 硬刷新 → 新建任务弹窗 → 打开「导入排除规则」→ 文本域输入 3 条规则 → 预演成功（识别 gitignore、3 条规则、显示规范化预览）→ 编辑文本域（追加 `*.tmp`）→ 预览区域立即清空；再次预演（4 条）→ 切换格式为 `GoodSync .tix` → 预览再次清空、「应用到编辑器」恢复 disabled。
- 控制台：会话全程 0 error（仅 1 条既有 Tailwind CDN warning），无 `resetPreview is not a function`，无 pageerror。
- 证据：`artifacts/backup-gitignore-dev70/05-import-modal-no-console-error.png`。

### 5.3 Dev 全量验收（`scripts/accept-live.ps1 -Target Dev -Mode AutoOnly`，`acceptance-20261218-221521`）

- 汇总：总计 24 | PASS 16 | FAIL 8 | SKIP 0。PASS：SYS-01/02、PLG-01/02/03、FE-01、TOOL-01/02、ACC-01/02、BKP-01..06（BKP-05/06 本次通过）。
- FAIL 分类（均与 `docs/dev/backup-gitignore-dev70-triage.md` 已知清单一致，无新增失败，无回归）：

| 用例 | 结果 | 分类 |
| --- | --- | --- |
| CLI-01 | FAIL | 既有/环境：Dev 容器无 `/root/.local/bin/claude` shim（triage §3） |
| AIGW-01 / AIGW-02 | FAIL | 既有/环境：容器无 `ss`/`curl`；`ai-gateway` `MissingRuntime`（triage §3） |
| ASST-01 / ASST-02 | FAIL | 既有/环境：`ui-assistant` `MissingRuntime`（triage §3） |
| PB-01 / PB-02 | FAIL | 既有/环境：Dev 镜像/卷未安装 `proxy-browser`（triage §3） |
| ACC-03 | FAIL | 既有/环境：用例依赖 `ss`，Dev 容器无 `ss`；插件实际运行正常（triage §3） |

- 结论：BackupSync .gitignore 排除规则相关用例（BKP-*）6/6 PASS，导入弹窗前端缺陷已修复并复验；其余失败均为已知环境项，非本次变更回归。
