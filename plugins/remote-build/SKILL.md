---
name: remote-build
description: 使用 LWT remote-build 插件与 lwt-rb CLI 在远端主机上洁净执行单向源码构建（默认 Git，可选 direct_tar）、Docker/BuildKit 构建、依赖产物部署与 loopback 远程调试。仅需配置 LWT_URL 与 LWT_API_KEY。
---

# remote-build Agent 使用规范

## 必需环境变量（推荐独立最小权限 env 文件）
- `LWT_URL`：LWT 服务根地址（如 `http://192.0.2.10:5272`）
- `LWT_API_KEY`：建议最小权限 `allowWorkers=true`、`allowedPaths=/plugins/remote-build`；若同时走 `/mcp`，开启 `allowMcp=true` 并仅勾选 13 个 `remote_build_*` 工具

## 标准工作流（优先 MCP，无 MCP 用 `lwt-rb`）
1. **预检**：`remote_build_probe_host`（或 `lwt-rb probe <hostId>`）确认远端 `git`、磁盘余量与 Docker Daemon 就绪。
2. **预览**：`remote_build_plan` 核对文件数、`.dockerignore` 漂移与敏感文件拦截。
3. **单向构建（默认 `remote_only`，不污染本地）**：
   - WIP 未提交修改（Git 推荐）：`lwt-rb build --project <id> --mode git_patch --dir . --wait 180 --idempotency-key <key>`
   - 已提交分支/Tag（Git）：`remote_build_start`（带 `idempotency_key` 与 `wait_seconds`）或 `lwt-rb build --mode git_remote --ref <ref>`
   - 非 Git 临时目录（显式可选）：`lwt-rb build --project <id> --mode direct_tar --dir . --wait 180`（自动排除 `node_modules`/`.git`/`bin`/`obj`、拦截 `.env*`、远端原子替换 `src/`）
   - 若构建命令内含 `docker run`，务必携带 `$LWT_DOCKER_LABEL_ARGS`，以便取消/超时时自动停止回收内层容器；产物输出写入 `$LWT_OUT_DIR`。
4. **排障**：失败时直接读取精简 digest 的 `errorClass`、`rootCauseLines` 与 `nextActionHint`；仅按需调用 `remote_build_logs(after_seq, errors_only=true)`。
5. **部署 / 冒烟**：先 `remote_build_pin` 锁定产物防 GC（`unpin` 返回显式 `pinned: false`）；若命令为高危操作（如 `systemctl restart`、`docker push`、`rm -rf`），先调用 `POST /api/builds/{id}/exec/prepare` 获取 60s 单次 `confirmToken` 后再执行 `remote_build_exec_artifact`。
6. **远程调试**：调用 `remote_build_debug_start`（严禁绑 `0.0.0.0`，默认仅监听远端 `127.0.0.1`），本地运行返回提示中的 `lwt-rb debug-forward <sid> --local 127.0.0.1:<port>`，调试结束立即调用 `remote_build_debug_stop`。

## 固化验收命令
- 声明式快检：`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly -CaseFilter "RB-*"`
- 全链路 E2E：`node scripts/accept-remote-build-e2e.mjs --env env/.env.prodfordev.71 --agent-env env/.env.prodfordev.71.agent`
