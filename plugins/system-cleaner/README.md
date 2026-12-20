# system-cleaner（LWT 系统清理与优化插件）

零外部依赖的 Go 1.24 常驻原生插件（默认端口 `18109`，`CGO_ENABLED=0`），完全解耦于 `docker-storage-guard` 与 `disk-explorer`。

## 核心特性

- **环境能力自省**：识别挂载拓扑、严格校验容器 PID 命名空间（避免仅检查 `/proc/1/ns/mnt` 导致的误判）、直连探测 Docker Unix Socket（无需容器内安装 `docker` CLI），并列出可写网络/外部挂载盘仅作为**引导参考**。
- **声明式规则引擎**：支持包缓存（npm/Go/NuGet/mise）、AI CLI 临时残留与旧版发行版、`kondo` 式研发构建产物（校验同级项目文件）、ELF `core` 转储、`*.sync-conflict-*` 同步冲突副本、旧备份与历史归档识别；支持 UI 启停规则、调整最小天数与自定义扫描根目录。
- **异步扫描 + SSE 实时进度 + 取消**：`POST /api/scans/start` + `GET /api/scans/{id}/events` + `POST /api/scans/{id}/cancel`（并保留同步 `POST /api/scans`）。
- **两阶段 SHA-256 重复大文件检测**：按大小 + 头尾 4KB 采样 + 完整 SHA-256（跳过软链与硬链接重复计数），纯只读供用户自主决定。
- **宿主只读辅助探针脚本**：[`scripts/host-inspect.sh`](scripts/host-inspect.sh)，可在宿主机执行以排查容器不可见占用。
- **精确硬链接去重估算**：基于 `(Dev, Ino)` 与实际磁盘块（`Blocks * 512`）统计，防止硬链接重复计算。
- **四级风险与引导式决策**：
  - `safe`：可再下载缓存，可快捷勾选经 Dry-Run 计划清理；
  - `review`：构建产物、冲突副本、转储、旧备份/版本，附带证据说明，由用户逐项选择；
  - `guide`：历史归档与大备份，**不自动迁移、禁止进删除计划**，支持切换可写目标盘并一键复制参考命令供用户自行执行；
  - `info`：分散缓存与宿主机不可见差额等只读治理提示。
- **Dry-Run Plan-Then-Apply**：生成计划绑定 `planId`、`argsHash` 与 10 分钟 TTL；执行前重新校验黑名单、活跃文件句柄提示与 TOCTOU 软链防护。
- **可选定时水位线巡检**：默认关闭；高低水位线滞回 + 冷却去重，支持 `POST /api/alerts/test` 手动测试与 `notify-center` 的联动，绝不无人值守自动删除。

## CLI 与 HTTP API

```bash
./system-cleaner capabilities
./system-cleaner scan
./system-cleaner docker-audit
./system-cleaner serve --listen 127.0.0.1:18109 --state-dir ./storage
```

API：`GET /health`、`GET /api/capabilities`、`GET/PUT /api/rules`、`POST /api/scans`、`POST /api/scans/start`、`GET /api/scans/latest`、`GET /api/scans/{id}`、`GET /api/scans/{id}/events`、`POST /api/scans/{id}/cancel`、`POST /api/duplicates/scan`、`GET /api/docker/audit`、`POST /api/docker/prune`、`POST /api/plans`、`POST /api/plans/{id}/apply`、`GET /api/history`、`GET/PUT /api/monitor`、`POST /api/monitor/run-now`、`POST /api/alerts/test`。
