# Orca 多 Agent 工作台插件

基于 `stablyai/orca` 官方无头服务包 **`orca-server-linux-*.tar.gz`**（`orcad`）实现的 LinuxWebTool `Resident` 插件，**无侧车容器**，直接复用宿主容器内的 CLI 工具链、共享环境与工作区挂载。

## 运行要求
- **glibc 容器环境（推荐 ProdForDev Ubuntu 24.04）**：`orcad` 携带独立 Node 24 与 glibc 原生模块（`node-pty`、`@parcel/watcher`、`orca-terminal-host`）。
- 若运行在 Alpine (`musl`) 镜像中，插件会自动识别并阻断启动，避免晦涩崩溃。

## 端口与入口
- 控制面桥接：`127.0.0.1:18105`（`/plugins/orca/_control/*`）
- `orcad` HTTP/WS：`127.0.0.1:18106`（`/plugins/orca/web/web-index.html`）
- 鉴权方式：统一通过 LWT `platform_session` / `X-LWT-Internal-Secret` 校验，WS Upgrade 拒绝未授权请求。

## Web 客户端说明
- `orca-server-linux-x64.tar.gz`（~67 MB）自带 `orcad` 与 `out/mobile-web/`。
- 安装器勾选「同时提取浏览器 Web 客户端」时，会从对应版本 `.deb` 中提取 `out/renderer/` 下的 `web-index.html` 及静态资源至 `<volume>/runtime/current/web-client/` 并立即删除 `.deb`，再通过 `--web-client-root` 交给 `orcad` 同端口托管。
- 启动后会自动捕获 `orca://pair?...`（供桌面/手机 App 配对）与 `browserPairingUrl`（改写为同源 `/plugins/orca/web/web-index.html#...`）。

## 共享凭据与对账
- 启动前等待 `agents-hub`（`/health`，最长 5s），并调用 `attachSharedAgentEnv` / `syncSharedAgentState(..., { preferNewer: true })` 同步 `.commandcode`、`claude`、`agy` 等共享凭据，同时保留已轮换的新令牌。

## 深入文档
- 完整调研、制作、踩坑复盘、真机验收脚本与双节点对齐流程见 [`docs/plugin-development-guide/15-orca-plugin-research-build-and-lessons.md`](../../docs/plugin-development-guide/15-orca-plugin-research-build-and-lessons.md)。
