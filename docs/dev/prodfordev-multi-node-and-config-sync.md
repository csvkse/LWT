# ProdForDev 多节点管理与轻量配置同步指南

> 适用范围：LinuxWebTool `ProdForDev`（Ubuntu 24.04 / glibc 正式开发用 Pro 容器，`Dockerfile.prodfordev`，端口 `5272`）。
> 凭据安全红线：所有 `env/.envprodfordev*` 文件均由 `.gitignore` 的 `env/` 规则忽略，**严禁提交至 Git**，本文档中所有网络与凭据示例均使用脱敏占位符。

---

## 1. 多节点独立配置约定

`ProdForDev` 采用**按节点独立 `.env` 文件 + `-Node` 自动映射**模式，保证节点间物理隔离，同时支持单节点定向操作与全量节点编排：

| 节点标识 | 配置文件路径（本地未跟踪） | 说明 |
| :--- | :--- | :--- |
| 默认节点（如 `70`） | `env/.envprodfordev` | 不传 `-Node` 或传 `-Node 70` / `-Node default` 时自动匹配 |
| 扩展节点（如 `71`） | `env/.envprodfordev.71` | 传 `-Node 71` 时自动匹配（新增 `72` 节点只需新建 `env/.envprodfordev.72`） |
| 全部节点 | `-Node all` | 自动扫描 `env/.envprodfordev` 与所有 `env/.envprodfordev.*`（自动忽略 `.bak`/`.example`/`.tmp`），串行执行并汇总结果 |

### 快速新增一个 ProdForDev 节点

1. 复制 `env/.envprodfordev` 为 `env/.envprodfordev.<nodeId>`（例如 `env/.envprodfordev.71`）。
2. 将文件中的 `DEPLOY_HOST` 与 `WEB_BASE_URL` 修改为新节点 IP（如 `<TARGET_IP>`），按需调整 `DEPLOY_PORT` / `DEPLOY_SSH_KEY` / `WEB_ADMIN_PASSWORD`。
3. 先做只读连通性检查，再执行首次部署：
   ```powershell
   # 只读检查单个节点或全部节点
   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 71 -CheckOnly
   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node all -CheckOnly

   # 首次部署新节点（ProdForDev 必须使用 -Source Direct 构建 Dockerfile.prodfordev）
   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 71 -Source Direct
   ```

---

## 2. 轻量核心配置同步（`scripts/sync-prodfordev-config.ps1`）

当新增或重建一个 ProdForDev 节点时，可使用固化脚本 [`scripts/sync-prodfordev-config.ps1`](../../scripts/sync-prodfordev-config.ps1) 将源节点（如 `70`）的核心配置一键同步至目标节点（如 `71`），免去逐项手工重配。

### 同步范围与隔离边界

| 类别 | 默认行为 | 具体内容 |
| :--- | :--- | :--- |
| **管理员与加密主密钥** | **同步** | `admin.json`（可用 `-ExcludeAdmin` 跳过）、`master.key` |
| **宿主 SQLite 配置库** | **热备 + 清洗后同步** | 通过 `sqlite3.Connection.backup()` 一致性热备 `linuxweb.db`，自动清空源节点监控快照（`system_status_*`）与操作日志表并 `VACUUM` 瘦身，保留 SMB 挂载、插件偏好、工作台偏好与安全策略模板 |
| **挂载凭据** | **同步** | `mount-creds/` 与 `smb_mount` 表（可用 `-ExcludeSmbMounts` 跳过） |
| **轻量插件配置卷** | **同步** | `plugins_data/volumes/` 下的 `ai-gateway`、`ui-assistant`、`agents-hub`、`remote-browser`、`mcp-bridge`、`web-vscode`、`socks5-*` 等全部配置型插件（约 200~400 KB 压缩包） |
| **大体积工作台运行时** | **Lightweight 跳过 / Full 直传** | `cloudcli`、`paseo`、`dsh`、`home`（使用 `-Mode Full` 通过局域网一次性随机 Token HTTP 流式直传，零临时大文件落盘） |
| **`/root` 工具链与 Agent 配置** | **Lightweight 跳过 / Full 直传** | `-Mode Full` 同步 `/root` 下的 `.local`（含 `claude`/`codex` shim）、`.claude`、`.codex`、`.gemini`、`.commandcode` 等，自动排除 `.npm` / `.cache` / `.ssh`（可用 `-ExcludeRoot` 跳过） |
| **目标节点独立状态** | **永久保留** | `jwt-secret.key`、`logs/`、`run-state.txt`、`plugins_data/run/`、`/app/data/plugins/` 二进制程序目录 |

### 常用命令

```powershell
# 1. 先演练同步计划（只读，不修改任何节点）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -DryRun
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -Mode Full -DryRun

# 2. 执行轻量核心配置同步（默认模式，~228 KB，约 15 秒）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71

# 3. 执行全量克隆（含 cloudcli/paseo/dsh/home 工作台运行时 + /root Agent 工具链，局域网流式直传）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -Mode Full

# 4. 按需排除项示例：保留目标节点独立密码 / 不同步 SMB 挂载 / 全量但不覆盖 /root
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -ExcludeAdmin -ExcludeSmbMounts
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -Mode Full -ExcludeRoot

# 5. 仅同步文件、不自动重启目标容器
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -NoRestart
```

### 回滚方式

每次写入前，脚本都会自动在目标宿主机生成压缩备份：
`/tmp/lwt-prodfordev-backup-<yyyyMMdd-HHmmss>.tar.gz`

如需回滚，可在目标宿主机解压恢复至目标容器 `/app/data` 后执行 `docker restart linuxwebtool-prodfordev`。

---

## 3. 同步后在线验收

同步并重启完成后，使用声明式验收脚本验证目标节点健康、鉴权、插件与前端可达性：

```powershell
# 目标节点全自动快检
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly

# 定向抽检 AI 网关与 UI 通用助手
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly -CaseFilter "AIGW-*"
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly -CaseFilter "ASST-*"
```
