# 远程构建后产物交付、调试与真实验收指导经验书

> 定位：面向跨会话 Agent 与维护者的**可复用工程手册**，覆盖「远程构建完成 → 产物去向决策（拉取 vs 原地切换）→ 最小粒度热更 → 运行时调试 → 分层真实验收 → 异常回滚」完整闭环。不记录时间流水账，所有示例均遵守凭据安全红线并使用占位符。
>
> 关联文档：
> - [AGENTS.md](../../AGENTS.md)
> - [live-acceptance-sop.md](../testing/live-acceptance-sop.md)
> - [remote-build-multi-node-and-container-ssh-playbook.md](remote-build-multi-node-and-container-ssh-playbook.md)
> - [frontend-http-contract-and-multi-node-hotsync-playbook.md](frontend-http-contract-and-multi-node-hotsync-playbook.md)

---

## 1. 分析与处理流程

按 **「确认审计 → 判定产物去向 → 最小粒度热更 → 运行时调试 → 分层验收 → 异常回滚」** 六步闭环推进：

```mermaid
flowchart TD
    A["远程构建完成"] --> B["核对本地 audit.json 与插件侧审计"]
    B --> C{"本次目标是什么?"}
    C -->|"仅编译验证 / 排查构建"| D["保持 remote_only\n不拉取不部署"]
    C -->|"整容器上线且构建节点=目标节点"| E["控制端触发原地 -Source Direct\n构建并原子热切换"]
    C -->|"跨节点 HotBundle / 插件热更"| F["从构建节点拉取产物并校验 SHA256\n由控制端热更推送至目标节点"]
    C -->|"仅前端静态资源变更"| G["跳过远程编译\n控制端直推 -FrontendOnly"]
    E --> H["运行时调试: 日志 / /health / 端口 / JS 语法"]
    F --> H
    G --> H
    H --> I["分层真实验收: 静态门禁 -> accept-live -> 专项 E2E -> 浏览器巡检"]
    I -->|"通过"| J["交付完成"]
    I -->|"阻塞失败"| K["记录报告不中途热修\n按需 -SelfUpdateRollback / -Rollback"]
```

1. **确认构建结果与审计记录**
   - 检查控制端本地审计 `artifacts/remote-build-audits/<runId>/audit.json` 与插件侧作业审计 `GET /plugins/remote-build/api/builds/{jobId}/audit`。
   - 需要确认节点工具链状态时，先运行只读门禁与探活脚本（`check-remote-build-and-deploy-gates.mjs`、`run-remote-build-smoke.mjs --probe-only`）。
2. **判定产物去向（核心决策：拉取 vs 原地切换 vs 不拉不推）**
   - **默认职责分离**：`remote-build` 构建节点按最小权限原则隔离（仅持 `/plugins/remote-build` Agent Key），**不应持有目标节点的部署 SSH 密钥、`WEB_ADMIN_PASSWORD` 或宿主 Docker 权限**，因此**不让远程构建节点直接推部署其他节点**。
   - **纯编译验证**：保持 `remote_only` 单向模式，产物留在远端构建节点，不拉回也不部署。
   - **目标节点原地整容器上线**：当构建节点就是目标宿主机时，控制端直接用 `-Source Direct` 流式推源码，在目标机原地 `docker build` 并原子切换，**无需先拉回再重推**。
   - **跨节点 HotBundle / 插件热更**：当构建节点 ≠ 目标节点时，从构建节点拉回产物并执行 SHA256 校验（`--verify-artifacts`），再由控制端经 `hot-update-bundle.mjs` / `hot-update-plugin.mjs` 推到目标节点。
   - **纯前端改动**：跳过远程构建，直接从控制端执行 `-FrontendOnly` 秒级同步。
3. **按最小粒度热更到目标环境**
   - 插件改动走 `hot-update-plugin.mjs`（原子 inode 替换 + API 重启，0 停机）；
   - 前端改动走 `-FrontendOnly`（注意主控/被管角色归属，必要时双节点同步）；
   - C#/全量改动走 `hot-update-bundle.mjs`（免重建容器，默认保活常驻插件，支持 `--policy WhenIdle`）；
   - 若执行过整镜像重建，部署后用 `check-wwwroot-sync.mjs` 校验本地与线上 `wwwroot` 的 SHA256 一致性。
4. **运行时调试**
   - 检查容器状态、`docker logs --tail` 与 `/health` 响应；
   - 前端改动用 `curl` 拉取线上 JS 并跑 `node --check` 确认真实下发与语法无误；
   - 构建失败用 `lwt-rb logs --errors-only` 查看结构化错误分类；
   - 涉及 `remote-browser` / `agents-hub` 时核验回环端口（`18091-18095`、`18084`）与 MCP 刷新接口。
5. **分层真实验收（只测不改）**
   - **静态与契约门禁**：`frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs` 及前端 VM 单测；
   - **在线声明式快检**：`accept-live.ps1`（先 `-DryRun`，再 `-Mode AutoOnly` / `-CaseFilter` / `-Mode Full`）；
   - **专项端到端验收**：涉及远程构建链路时跑 `accept-remote-build-e2e.mjs`；
   - **浏览器真机巡检**：登录目标实例检查 `#/plugins`、`#/system`、`#/easytier`、`#/gateway`、`#/terminal`。
6. **异常记录与回滚**
   - 验收中途严禁穿插热修导致基线漂移；发现阻塞性缺陷先落盘报告，需要秒级恢复时执行 `-SelfUpdateRollback`（HotBundle 槽位回滚）或 `-Rollback`（镜像回滚）。

---

## 2. 经验技巧

- **凭据边界先行**：远程构建节点只配置最小权限 `env/.env.prodfordev.<node>.agent`（仅 `plugins:access` + `/plugins/remote-build`）。所有部署、容器切换与热更动作必须由具备部署凭据的**控制端**发起，复用自宿主防自杀门禁、空闲窗策略与回滚能力。
- **自宿主容器防自杀红线**：当 Agent / Paseo 运行在目标容器内部（如 `pfd70` `linuxwebtool-prodfordev`）时，禁止在容器内同步执行 `docker stop` / `docker rm` / `docker kill` / `docker restart` 重启自身容器；优先使用 `hot-update-bundle.mjs` 或 `-FrontendOnly` / `hot-update-plugin.mjs`。
- **多节点 `ProdForDev` 角色核验**：若在主控节点（如 `pfd70`）的运维抽屉中查看被管节点（如 `pfd71`），前端静态资源实际由**浏览器访问入口节点**提供。纯前端验收前先确认访问入口与 `/api/Nodes` 归属，避免只热更了被管节点。
- **显式区分「导出/调用」与「真实下发」**：前端 JS 热更后用 `curl` + `node --check` 检查线上文件；`node --test` 跑本仓库 `tests/frontend/*.test.mjs` 时必须携带 `--experimental-vm-modules`。
- **零残留与自动脱敏**：声明式验收脚本 `accept-live.ps1` 的写入探针统一以 `qa-smoke-*` 命名并在 `cleanup` 阶段删除；报告落盘前自动将密码、JWT、Bearer 替换为 `[REDACTED]`。
- **未安装插件与 CLI 合理跳过**：在 `scripts/acceptance-cases.json` 中使用 `requiresPlugin` 或 `requiresPath` 标注依赖项；仅当缺失或 `MissingRuntime(7)` 时记 `SKIP`，已安装但 `Stopped/Crashed/Error` 仍照常执行并如实 `FAIL`。
- **防 `wwwroot` 漂移**：确需 `docker build` 整镜像时，严禁只打包局部改动文件覆盖远程工作区（易将旧 CSS/JS 烤入镜像导致回退）；统一走全量同步并配合 `check-wwwroot-sync.mjs` 核验。
- **构建产物按需校验**：`build-remote-first.mjs` 支持 `--verify-artifacts`，当跨节点传递产物清单时启用 SHA256 校验，避免上传或传输损坏的二进制。

---

## 3. 通用脚本

| 脚本 | 职责 | 常用命令示例（脱敏） |
| :--- | :--- | :--- |
| [build-remote-first.mjs](../../scripts/build-remote-first.mjs) | 远端优先构建入口与门禁（默认 `remote_only`，支持审计与产物校验） | `node scripts/build-remote-first.mjs --check-only`<br>`node scripts/build-remote-first.mjs --mode git_patch --wait 300 --verify-artifacts` |
| [check-remote-build-and-deploy-gates.mjs](../../scripts/check-remote-build-and-deploy-gates.mjs) | 远程构建与部署共性根因门禁 | `node scripts/check-remote-build-and-deploy-gates.mjs` |
| [run-remote-build-smoke.mjs](../../scripts/run-remote-build-smoke.mjs) | 独立临时 `qa-smoke-*` 节点探活与编译冒烟 | `node scripts/run-remote-build-smoke.mjs --nodes pfd71,pfd77 --probe-only` |
| [hot-update-bundle.mjs](../../scripts/hot-update-bundle.mjs) | 跨平台容器内 HotBundle 热更（免重建，默认保活插件） | `node scripts/hot-update-bundle.mjs --target pfd70`<br>`node scripts/hot-update-bundle.mjs --target pfd71 --policy WhenIdle` |
| [hot-update-plugin.mjs](../../scripts/hot-update-plugin.mjs) | 跨平台插件在线热更（原子 inode 替换 + API 重启 + PID/SHA256 校验） | `node scripts/hot-update-plugin.mjs --plugin remote-build --target pfd71` |
| [check-wwwroot-sync.mjs](../../scripts/check-wwwroot-sync.mjs) | 本地与目标节点 `wwwroot` SHA256 一致性校验 | `node scripts/check-wwwroot-sync.mjs --url http://192.0.2.70:5272` |
| [deploy-remote.ps1](../../scripts/deploy-remote.ps1) | 节点检查、前端热更、原地 `-Source Direct` 部署、诊断与回滚 | `pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -CheckOnly`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -FrontendOnly`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 71 -Source Direct`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -RemoteExec "docker logs --tail 50 linuxwebtool-prodfordev"`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -SelfUpdateRollback` |
| [accept-live.ps1](../../scripts/accept-live.ps1) | 声明式真机/在线自动快检（只测不改、自动清理与脱敏） | `pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -DryRun`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Mode AutoOnly`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Mode AutoOnly -CaseFilter "PLG-*"`<br>`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode Full` |
| [accept-remote-build-e2e.mjs](../../scripts/accept-remote-build-e2e.mjs) | `remote-build` 插件端到端验收（权限边界、模式校验、GC 与防残留） | `node scripts/accept-remote-build-e2e.mjs --env env/.env.prodfordev.71 --agent-env env/.env.prodfordev.71.agent --dry-run` |

### 快捷组合模板

```bash
# 1. 本地静态与契约门禁（秒级）
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/verify-ui-and-agent-contracts.mjs
node scripts/token-lint.cjs
node --experimental-vm-modules --test \
  tests/frontend/api-client-shape.test.mjs \
  tests/frontend/mobile-responsive-gates.test.mjs

# 2. 线上前端 JS 语法与下发核验
curl -fsS -o /tmp/check.mjs "http://192.0.2.70:5272/app/components/nodes/NodeConfigSyncPanel.js" \
  && node --check /tmp/check.mjs && rm -f /tmp/check.mjs

# 3. 侧车与 MCP 回环核验（占位符 <CONTAINER>）
docker exec <CONTAINER> ss -tlnp | grep -E '1809[1-5]'
docker exec <CONTAINER> curl -s http://127.0.0.1:18093/json/version
curl -s 'http://127.0.0.1:18084/mcp?refresh=1' -o /dev/null
```

### 浏览器真机验收清单
- **入口**：Dev `http://192.0.2.70:5271/app/#/login`、ProdForDev `http://192.0.2.70:5272/app/#/login`、Prod `http://192.0.2.60:5270/app/#/login`（密码从对应 `env/.env.*` 读取 `WEB_ADMIN_PASSWORD`）。
- **核心路由**：`#/plugins`、`#/system`、`#/easytier`、`#/gateway`、`#/terminal`。
- **质量红线**：无未捕获 Console Error（`pageerror`）；列表容器遵循限高滚动不突破视口；搜索与一键清空 `✕` 不破坏原始列表状态。

---

## 4. 典型问题与解法

| 现象 | 共性根因 | 标准解法 | 对应工具 / 门禁 |
| :--- | :--- | :--- | :--- |
| 纠结是否让远程构建节点直接推部署到其他节点 | 混淆了「编译节点」与「控制端部署器」职责，违背最小权限原则 | 仅验证时保持 `remote_only`；整镜像且同机时控制端用 `-Source Direct` 原地构建切换；跨节点产物先拉回校验 SHA256 再由控制端热更 | `build-remote-first.mjs` + `hot-update-bundle.mjs` / `hot-update-plugin.mjs` |
| 在目标容器内执行整容器重建后会话断开、容器停摆 | 触发自宿主容器自杀（同步 `docker stop/rm/restart` 自身） | 改用免重建热更通道（`hot-update-bundle.mjs` / `-FrontendOnly` / `hot-update-plugin.mjs`），确需替换自身时在宿主机脱离会话执行 | `scripts/check-self-container-guard.cjs` |
| 热更了 `pfd71` 前端但刷新页面仍看到旧代码 | 主控/被管角色混淆，浏览器实际从主控入口（如 `pfd70`）加载静态资源 | 核验访问入口节点并同步 `-FrontendOnly`，随后用 `curl` + `node --check` 校验线上 JS | `deploy-remote.ps1 -FrontendOnly` + `check-wwwroot-sync.mjs` |
| 整镜像构建上线后旧 CSS/JS 样式或功能回退 | 构建前只局部 tar 了改动文件到远程工作区，导致旧文件被烤进镜像 | 严禁局部覆盖 `wwwroot`；热更走 `hot-update-bundle.mjs`（全量拷贝），上线后跑 SHA256 一致性校验 | `check-wwwroot-sync.mjs` |
| 直接覆盖运行中的插件二进制报错 `Text file busy (ETXTBSY)` | Linux 内核禁止直接写入正在执行的 inode | 走 `cp -> chmod +x -> mv -f` 原子 inode 替换，并调用 `/api/Plugins/<id>/Restart` 平滑重拉 | `hot-update-plugin.mjs` |
| 验收跑前端 VM 单测报 `vm.SourceTextModule is not a constructor` | 裸跑 `node --test` 未开启实验性 ESM VM 模块标志 | 统一使用 `node --experimental-vm-modules --test ...` | `tests/frontend/*.test.mjs` |
| 验收途中顺手热修代码导致后续用例结果失真 | 违反「一轮验收只测不改」基线纪律 | 先跑完清单生成 `artifacts/live-acceptance/acceptance-<timestamp>/report.md`，再集中修复或执行 `-SelfUpdateRollback` / `-Rollback` | `accept-live.ps1` |
| 目标节点未安装某可选插件/CLI 导致验收误报 `FAIL` | 用例未声明环境前提依赖 | 在 `acceptance-cases.json` 中补齐 `requiresPlugin` 或 `requiresPath`；缺失记 `SKIP`，已装但异常仍如实 `FAIL` | `accept-live.ps1` + `acceptance-cases.json` |
