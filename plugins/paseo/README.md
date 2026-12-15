# Paseo 远程 Agent 工作台插件 (`paseo`)

基于 LinuxWebTool 常驻桥接架构自托管 [Paseo](https://paseo.sh/)（`@getpaseo/cli`），在插件数据卷内在线安装 Node.js 22 与 Paseo 运行时，通过非破坏性合并管理 `$PASEO_HOME/config.json`，并通过同源子路径反代提供内嵌 Web UI。

## 核心能力

- **自管理运行时**：沿用 `plugins/_runtime/lib` 共享引导，在插件数据卷内按版本安装 `@getpaseo/cli`，并在 Alpine Linux 容器内自动修补 `node-pty` musl 预编译二进制。
- **非破坏性 `config.json` 合并**：启动与保存配置时仅深度合并桥接纳管字段（监听地址、Relay、MCP/MCP Server、工具组、Worktree、空闲回收、日志策略等），不会覆盖自定义的 `agents.providers`、`daemon.agentProfiles`、`daemon.terminalProfiles` 或 Paseo 插件配置。
- **同源子路径 Web UI**：平台入口 `/plugins/paseo/web/` 反代至 Paseo Daemon（支持 WebSocket 升级与 `Authorization` 隧道透传），兼容多容器并行部署。
- **与 `cloudcli` 协同**：声明 `storage.volumeRefs: ["cloudcli"]`，自动继承 `cloudcli` 发布到容器 `PATH` 的 `claude`/`codex` CLI 及持久化配置目录（未显式覆盖时）。
- **终端 CLI 透出**：安装完成后自动将 `paseo` CLI shim 发布到容器 `PATH`（默认 `/usr/local/sbin/paseo`），可在 LWT 终端中直接执行 `paseo ls`、`paseo daemon status`。

## 端口与路由

| 用途 | 默认端口 | 环境变量 | 说明 |
| :--- | :--- | :--- | :--- |
| 桥接控制面 | `18088` | `PORT` | 仅绑定 `127.0.0.1`，挂载于 `/plugins/paseo/_control` |
| Paseo Daemon / Web UI | `18089` | `PASEO_WEB_PORT` | 可配置 `0.0.0.0` 或 `127.0.0.1`，同源入口 `/plugins/paseo/web/` |

## 安全与远程访问建议

- 已有 EasyTier 虚拟局域网时，建议保持 `enableRelay = false`，直接通过局域网或 LWT 同源反代访问。
- 开放局域网直连前，请在控制台设置 `PASEO_PASSWORD`（仅写入数据卷 `secrets.json`，权限 `0600`，不进入 `plugin.json` 或 Git）。
- 若启用对外 MCP Server（`daemon.mcpServer.enabled = true`），Endpoint 为 `http://127.0.0.1:<PASEO_WEB_PORT>/mcp`。

## 主要控制面接口

- `GET /health`：健康检查（免鉴权）
- `GET /status`：桥接、运行时、Paseo Daemon 状态与日志尾
- `GET /config` / `PUT /config`：桥接配置与密钥管理（自动合并至 `$PASEO_HOME/config.json`）
- `GET /paseo-config` / `PUT /paseo-config`：直接读写 `$PASEO_HOME/config.json`（用于维护自定义 Provider 与 Agent Profiles）
- `POST /install` / `GET /install`：后台安装/升级 `@getpaseo/cli`
- `POST /start` / `POST /stop` / `POST /restart`：Paseo Daemon 生命周期管理
- `GET /daemon/status`：调用 `paseo daemon status --json` 获取结构化诊断
