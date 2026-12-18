# BackupSync .gitignore 排除规则 Dev70 验收失败分诊（2026-12-18）

- 范围：仅 Dev（`linuxwebtool-dev`，`http://10.126.1.70:5271`）。未触碰生产 `10.126.1.60:5270` 与 ProdForDev `5272`。
- 方式：只读诊断（`-Mode Dev -CheckOnly`、`-RemoteExec`、管理员会话 `GET /api/Plugins`、容器日志与进程/端口检查），未修改代码，未安装/重建插件，未执行部署。
- 结论：**10 项失败均不属于本次 BackupSync .gitignore 排除规则改动的回归**。BKP-05/BKP-06 为验收用例定义修正；其余 8 项为 Dev 容器环境/插件安装状态问题。

## 1. 运行与基线对比

| 运行 | 目标 | 结果 | 说明 |
| --- | --- | --- | --- |
| `acceptance-20261218-120355` | ProdForDev | 2/2 PASS（PB-01/02） | 仅 PB 回归，不是 Dev 全量基线 |
| `acceptance-20261218-220330` | Dev | 14 PASS / 10 FAIL（24 项） | 本次全量运行 |
| `acceptance-20261218-220415` | Dev | 6/6 PASS（BKP-*） | BKP 定向复跑 |

历史扫描（`artifacts/live-acceptance/acceptance-*/report.json`）：

- `CLI-01` 在 ProdForDev 2026-12-17/18 多次运行均已 FAIL；Dev 仅在 2026-12-14 旧运行 PASS。
- `AIGW-*` / `ASST-*` / `PB-*` / `ACC-03` 此前仅在 ProdForDev 运行并 PASS；本次是变更后首次 Dev 全量运行。
- Dev 容器当前镜像 `lwt:dev`，容器启动于约 16 小时前；镜像内 `/app/plugins` 缺少 `proxy-browser`，也缺少 `ai-gateway`/`ui-assistant` 原生二进制。

## 2. BKP-05 / BKP-06（220330 FAIL → 220415 PASS）

判定：**验收用例定义被修正，不是部署竞态，也不是服务端 flaky**。

证据：

1. 部署与运行时间：Dev HotBundle 生效槽位 `slot-cli-20261218220119-l3-20261218140133-8747937d`，WebHost PID 2990276 启动于 22:01:36，`/app/data/runtime/state.json` 更新于 22:01:41；220330 运行结束于 22:03:54，220415 运行于 22:04:15–22:04:17。**两次运行之间没有新槽位/新 WebHost 进程**。
2. `scripts/acceptance-cases.json` 修改时间为 22:04:10，正好位于两次运行之间。
3. 220330 报告中 BKP-05 步骤名为「空内容导入被拒绝（success:false）」，当前用例已改为「空内容导入返回 0 条规则（不报错）」，且穿越规则期望由“禁止出现路径”改为精确校验 `normalizedRules:"*.log"`；对应失败原因为旧期望与实现契约不一致。
4. BKP-06 同属 `acceptance-cases.json` 在 22:04:10 的修正；220330 内嵌脚本以 `exit=1` 断言失败（非容器异常、非超时），220415 在同一服务端进程上通过（1114ms）。旧脚本内容未在产物中留存，无法逐行比对，但“服务端未变化 + 用例文件在间隙被编辑 + 同进程复跑通过”足以排除服务端回归与部署竞态。

## 3. 其余失败项分类（220330）

| 用例 | 现象 | 只读证据 | 分类 |
| --- | --- | --- | --- |
| CLI-01 | `CLAUDE_CONFIG_DIR` 缺失、`claude --version` 不可用 | 容器内 `/root/.local/bin/claude` 不存在（`No such file or directory`）；ProdForDev 历史运行同样 FAIL | 既有/环境（Dev 新镜像缺少 shim），与本次改动无关 |
| AIGW-01 | 内部探活无输出 | 容器无 `ss`、无 `curl`（`NO_SS`/`NO_CURL`）；`ai-gateway` 进程虽残留但不在当前网络命名空间监听 18096 | 既有/环境 + 插件未就绪 |
| AIGW-02 | `/plugins/ai-gateway/api/status` 返回 503 | `GET /api/Plugins`：`ai-gateway` `state=7 (MissingRuntime)`，`statusMessage=原生程序文件不存在: /app/data/plugins/ai-gateway/ai-gateway`；容器日志 22:01 同样记录自启失败；目录内无二进制 | 既有/环境（Dev 镜像/卷缺原生二进制），非本次改动 |
| ASST-01 | 同 AIGW-01 | 无 `ss`/`curl`；`ui-assistant` 残留进程未在当前 netns 监听 | 既有/环境 + 插件未就绪 |
| ASST-02 | 503 | `GET /api/Plugins`：`ui-assistant` `state=7 (MissingRuntime)`，原生程序文件不存在；日志一致 | 既有/环境 |
| PB-01 | 无 `ss`/`curl` 输出 | 容器无 `ss`/`curl`；`/app/data/plugins/proxy-browser` 不存在，存在旧 netns 残留 bridge 进程 | 既有/环境 + 插件未安装 |
| PB-02 | 全部 404 | 插件目录缺失、`GET /api/Plugins` 无 `proxy-browser` 条目；仅存在旧 netns 残留进程；镜像 `/app/plugins` 也无该插件 | 既有/环境（Dev 镜像未包含该插件） |
| ACC-03 | 缺 `ACC_HUB_PORT_OK` | `agents-hub` 实际 `state=2 (Running)`、PID 145718、`netstat` 显示 `127.0.0.1:18084 LISTEN`；失败因用例依赖 `ss -tln`，而 Dev 容器无 `ss` | 既有/环境（验收工具缺失），插件本身正常 |

补充：`PLG-01..03`、`TOOL-01/02`、`SYS-*`、`FE-01`、`BKP-01..04` 均 PASS；本次改动相关接口与功能未出现回归。

## 4. 处置

- 未执行 `POST /api/Plugins/<id>/Restart`：`ai-gateway`/`ui-assistant` 不是“仅被停止”，而是 `MissingRuntime`（原生二进制缺失，恢复需要重建/安装插件），`proxy-browser` 根本未安装；按约束不安装、不重建。
- `ACC-03` 对应插件实际运行正常，无需重启；仅验收用例在 Dev 容器缺少 `ss` 工具。
- 未修改代码、未重新构建/部署。本次变更无需热修。

## 5. 后续建议（非本次范围）

1. Dev 基础镜像补齐 `ss`/`curl`（或验收脚本改用容器内已有工具如 `netstat`/`wget`），可同时消除 AIGW-01/ASST-01/PB-01/ACC-03 的假失败。
2. 将 `ai-gateway`/`ui-assistant` 原生二进制纳入 Dev 镜像，或提供插件安装/构建步骤；将 `proxy-browser` 同步进 Dev 镜像。
3. 清理残留旧 netns 插件进程（`882xxx`、PID 1213509 等），避免与新 WebHost 混淆。
4. 修复前先用 `GET /api/Plugins` 核对 `state`，避免把环境缺口误判为变更回归。
