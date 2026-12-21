# pfd71 共享 Playwright MCP 部署与真机验收记录

2026-12-22。pfd71 的 remote-browser 已通过平台启动，托管 Sidecar 镜像已构建，共享 MCP 全链路真机验收通过。当前 Claude 试点绑定到共享入口，其余 Agent 保留原 stdio 绑定。

## 变更与备份

- 仅更新 pfd71 的 linuxwebtool-prodfordev 数据卷内 remote-browser；未重启主容器。插件备份位于插件卷下 `backups/shared-mcp-20261222-0416`（plugin.tgz、原配置与密钥）。
- 已更新节点文件 `env/.env.prodfordev.71` 的 `WEB_ADMIN_PASSWORD`（忽略目录、0600，不在文档记录），管理员登录恢复 200。
- 共享端口使用回环 `18196`（默认 18096 被 ai-gateway 占用）；配置保持 `mode=managed`、`idleTimeoutMinutes=30`，共享开关启用。
- 在 pfd71 宿主机构建了 `lwt-remote-browser:local`（基础镜像 `debian:bookworm-slim`，镜像 ID `0c3dd11d5bea`），未重建 LWT 主容器。
- agents-hub 新增 MCP 定义 `lwt-browser-playwright-shared`（transport=http，URL `http://127.0.0.1:18196/mcp`，Authorization 存于受限密钥文件）。原 `lwt-browser-playwright` 定义保留。
- 试点绑定：`lwt-browser-playwright-shared -> [claude]`，`lwt-browser-playwright -> [cmdc, codex, dsh]`。同步结果 `synced`，Claude 配置（含 CloudCLI 镜像副本）均已更新为共享服务；codex/cmdc/dsh 配置未写入共享服务。
- 同步前已备份 agents-hub 三个 MCP 状态文件、`/root/.claude.json` 与 CloudCLI 副本到 `agents-hub/state/backups/shared-mcp-pilot-20261222-0430`。

## 正式入口与托管 Sidecar

- 平台插件接口 `GET /api/Plugins/remote-browser` 状态为运行（2）；`POST /api/Plugins/remote-browser/Start` 返回 200。
- pfd71 容器内监听：`127.0.0.1:18091`（桥接）、`127.0.0.1:18093`（CDP 代理）、`127.0.0.1:18094`（noVNC/websockify）、`127.0.0.1:18095`（Chromium CDP）、`127.0.0.1:18196`（共享 MCP 网关），均为回环。
- Sidecar 容器 `lwt-browser-production`（镜像 `lwt-remote-browser:local`）与 LWT 共享网络命名空间，Chromium 156、Xvfb、x11vnc、websockify 正常运行。
- 主服务健康检查 `http://192.0.2.71:5272/health` 返回 200。

## 真机验收结果

| 验收项 | 结果 |
|---|---|
| 托管 Sidecar 创建与启动 | ✅ `state=running`、`cdpReady=true`，容器内存约 234 MiB / 2 GiB |
| 两个官方 MCP SDK 客户端共享进程 | ✅ 均发现 25 个工具，会话 ID 不同，共用同一 worker PID |
| 真实 Chromium 页面导航与快照（托管 CDP 18095） | ✅ 双方 `browser_snapshot` 均读到测试标题 |
| 认证与拒绝分支 | ✅ 无凭据 401，错误 Host 403，错误 Origin 403，代理头 403，`GET /health` 200 |
| 人工接管 | ✅ takeover 后 worker 停止、`humanBlocked=true`、会话清零；带凭据调用返回 423 |
| 交回后重连 | ✅ handback 后重新初始化并完成快照，worker PID 更新 |
| 空闲会话回收与 worker 释放 | ✅ 客户端 `DELETE` 结束会话后，约 30 秒内 worker 进程回收；未结束的会话按 30 分钟空闲过期逻辑保留 |
| Sidecar 空闲停止 | ✅ 临时将 `idleTimeoutMinutes` 设为 1 后，活动结束约 60 秒 Sidecar 自动停止（`state=exited`、worker 停止） |
| 冷启动唤醒 | ✅ Sidecar 停止后首个 MCP 调用唤醒：连接 7.1s、工具发现 0.2s、导航 1.4s、快照 0.09s，总计约 8.8s；成功读取测试标题 |
| 真实 Claude CLI 调用（默认绑定） | ✅ 经共享 MCP 完成 `browser_navigate` + `browser_snapshot`，返回标题 `LWT Agent Live`，`is_error=false`；共享 worker 会话计数 +1 |
| 插件控制台 UI | ✅ 经平台子路径 `/api/Plugins/remote-browser/Assets/index.html` 加载与刷新，共享开关为启用，无 pageerror、无失败请求、无 console error |
| noVNC 工作台 UI-03 | ✅ `/plugins/remote-browser/web/?autoconnect=1&resize=scale` 加载与刷新成功，canvas 渲染，状态显示 `Connected (unencrypted)`，WebSocket 经平台子路径 `/plugins/remote-browser/web/websockify` 握手；无页面异常 |
| UI-03 鉴权负例 | ✅ 匿名访问 workbench 返回 401，匿名访问 `_control/shared-mcp/status` 返回 401 |
| 其他 Agent 未受影响 | ✅ `cmdc`/`codex`/`dsh` 仍绑定原 stdio 定义，配置中无共享服务 |

### 备注与单点采样

- noVNC 页面自身会请求 `/plugins/remote-browser/web/package.json` 得到 404（控制台资源错误，非 pageerror），不影响连接和画面显示。
- PSS 单点采样（非多轮同负载统计）：共享 worker（1 个 Claude 会话）PSS 约 83,636 kB、RSS 131,316 kB；桥接进程 PSS 约 19,407 kB；旧 stdio 链此前采样约 95,395 kB PSS（3 进程）。SwapPss 均为 0。仅作趋势参考，不能替代规范压测。
- 验收结束后已恢复 `idleTimeoutMinutes=30`，清空测试会话与临时文件；Sidecar 保持运行，worker 已按空闲回收，锁状态 `IDLE`。

## 回退

1. 恢复备份目录 `agents-hub/state/backups/shared-mcp-pilot-20261222-0430` 中的 agents-hub MCP 状态文件与 Claude 配置（先确认无并发编辑），再按需要停止 remote-browser 或关闭共享开关。
2. 若仅回退 Claude：在 agents-hub 将 `claude` 绑定恢复为 `lwt-browser-playwright`，保留 `lwt-browser-playwright-shared` 定义但清空绑定，然后仅同步 `claude`。
3. 必要时停止 Sidecar 容器或恢复插件卷 `backups/shared-mcp-20261222-0416` 中的旧插件文件。不要批量停止其他 Agent 或重建自身容器。
