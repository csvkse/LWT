# LinuxWebTool (LWT) 智能体协作指南 (AGENTS.md)

> 本文档专为后续跨会话的 AI Coding Agent 及开发者编写，旨在提供统一、标准化、即开即用的环境指引、双轨制部署流程、解耦推送策略与内置浏览器验收规范。

---

## 1. 核心架构与技术栈速览

- **后端**：.NET 10 WebHost (C# 14)，标准生产目标为 Alpine Linux Native AOT 独立无解释器 ELF 二进制。
- **前端**：纯原生 ESM 架构（Vanilla JS + CSS Variables），零构建打包工具（无需 Webpack/Vite/npm run build），按需动态路由加载。
- **系统底座**：宿主特权 Docker 容器，托管 PTY 伪终端动态库（C 语言原生 `liblinuxwebtool_pty.so`）、FRP、EasyTier、端口转发、Samba 共享、定时任务与插件微服务。
- **凭据隔离**：开发配置使用 `env/.envdev`，生产配置使用 `env/.envprod`，Dev70 正式开发用 Pro 配置使用 `env/.envprodfordev`。三份文件均由 `.gitignore` 忽略，**严禁提交至 Git**。

---

## 2. 部署双轨制（Dual-Track Deployment Pipeline）

为了彻底解决“正式 Native AOT 构建耗时过长（8~15 分钟）”与“日常迭代快速验证”的矛盾，系统提供 **双轨制并行架构**：

| 维度 | 方案 A：极速开发部署管线 (`-Mode Dev`) | 方案 B：官方正式发布管线 (`-Mode Official`) |
| :--- | :--- | :--- |
| **定位** | 日常开发、功能调试、Bug 修复、敏捷验收 | 生产环境发布、现场缺陷即时交付、正式发版 |
| **容器实例** | `linuxwebtool-dev` | `linuxwebtool` |
| **入口** | **5271** (`-p 5271:5270` on `http://10.126.1.70:5271`) | **5270** (`--net=host` on `http://10.126.1.60:5270`) |
| **构建方式** | 远程 Linux 本地 JIT 快速构建 (`Dockerfile.dev`) | ① 现场极速直推构建 (`-Source Direct`, ~45s)<br>② GitHub Actions AOT 镜像 (`-Source Ghcr`, ~8-15m) |
| **镜像标签** | `lwt:dev` (Alpine .NET 10 ASP.NET JIT) | `linuxwebtool:official` / `ghcr.io/csvkse/lwt:latest` |
| **代码同步** | **解耦 Git 依赖**，本地工作区 SSH 流式直推 | 本地工作区直推 (Direct) 或 Git Commit + Tag (Ghcr) |
| **发布耗时** | **约 40 ~ 50 秒**（增量编译 ~15 秒，前端热更 ~5 秒） | **Direct: 约 45 秒** / **Ghcr: 约 8 ~ 15 分钟** |
| **停机时间** | 重启 `linuxwebtool-dev`（生产 5270 零影响） | **原子热切换 < 1.5 秒**（构建期 0 停机，带状态机自愈回滚） |
| **数据目录** | 独立隔离卷 `linuxwebtool-dev-data` | 生产数据卷 `linuxwebtool-data` |
| **凭据** | 使用开发数据卷自己的 `admin.json` | 容器就地继承持久化卷并自动快照备份 |

### 敏捷开发部署决策矩阵 (Agile Decision Matrix)

AI Agent 在日常开发与修复排障时，**必须依据修改范围精准选择最小粒度的更新策略**，严禁过度构建或盲目重启：

| 变更范围 | 典型场景 | 推荐操作 | 耗时 | 容器停机时间 |
| :--- | :--- | :--- | :--- | :--- |
| **插件微服务逻辑/代码/配置** (`plugins/<id>/`) | MCP 智能安全网关、SOCKS5 代理、插件专属 webview 页面、`plugin.json`、Go/Node 业务代码修复 | **插件在线热更新** (`-HotUpdatePlugin <id>` 或 [`scripts/hot-update-mcp-bridge.ps1`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/scripts/hot-update-mcp-bridge.ps1)) | **~5-8 秒** | **0 秒（零容器停机）** |
| **主系统前端静态资源** (`src/.../wwwroot/`) | 页面样式、前端 Vue/ESM 组件、主系统视图布局 | **前端静态热更** (`-FrontendOnly`，自动区分 Dev/Official) | **~4-5 秒** | **0 秒（零容器停机）** |
| **开发环境全量验证** | C# 控制器、中间件、PtyNative、EasyTier、主数据库结构在 5271 验证 | **开发镜像快速重建** (`-Mode Dev`) | **~40-50 秒** | 重启 `linuxwebtool-dev` |
| **ProdForDev（正式开发用 Pro 容器）** | 仅在**用户明确要求**时更新 Dev70 的 `linuxwebtool-prodfordev` (`10.126.1.70:5272`，共享挂载 `/data/lwt:/data/lwt:rshared` 含 `/data/lwt/works` 与 `/data/lwt/.agents`，及 `/root` 持久化卷) | **显式指定更新** (`-Mode Official -ProdForDev -Source Direct`) | **~45 秒** | 原子热切换 < 1.5 秒（默认不随正式 Pro 更新） |
| **生产环境极速发布** | 缺陷修复完成交付生产 `10.126.1.60:5270` | **生产直推发布** (`-Mode Official -Source Direct`) | **~45 秒** | **原子热切换 < 1.5 秒** (失败自动回滚) |
| **正式云端 AOT 发版** | 功能全量回归、准备发布 GitHub 正式 Tag | **官方云端部署** (`-Mode Official -Source Ghcr`) | **~8-15 分钟** | **原子热切换 < 1.5 秒** (失败自动回滚) |
| **生产紧急灾备自愈** | 生产容器异常需秒级恢复上一稳定版本 | **灾备一键回滚** (`-Mode Official -Rollback`) | **~2-3 秒** | 重启 `linuxwebtool:previous` |

---

## 3. 两套方案具体使用方法

统一使用根目录自动化脚本 [`scripts/deploy-remote.ps1`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/scripts/deploy-remote.ps1) 执行所有操作：

### 方案 A：Linux 极速本地开发验证管线

#### 1. 全量工作区快速验证（默认推荐：Auto 智能自适应）
直接执行开发部署，无需手动指定参数：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev
```
> **自适应行为 (Auto)**：
> - **若 Git 工作区干净（Clean）**：自动选用 `GitArchive` 策略，打包最新的 HEAD Commit，享受 100% 纯净度与版本溯源标签。
> - **若存在未提交/未暂存修改（Dirty）**：自动切换为 `Direct` 策略，使用原生 `tar.exe` 毫秒级打包当前实时工作区（严格排除 `.git`、`bin`、`obj`、`env`、`node_modules`），确保本地刚刚修改的实时代码立即生效。

#### 2. 代码同步策略显式指定（备选方案）
支持通过 `-SyncMethod` 参数显式覆盖自适应逻辑：
```powershell
# 策略 1: Auto (默认) - 干净则 GitArchive，脏工作区则 Direct
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev -SyncMethod Auto

# 策略 2: Direct - 强制直推本地工作区（完全解耦 Git，包含未提交代码）
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev -SyncMethod Direct

# 策略 3: GitArchive - 强制仅打包本地最新的 Git 已提交 HEAD 节点
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev -SyncMethod GitArchive

# 策略 4: GitPull - 远程 Linux 主机直接从 GitHub 执行 git fetch & reset
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev -SyncMethod GitPull
```

#### 3. 前端静态资源秒级热更（Frontend HotSync - 5 秒极速）
如果仅修改了 HTML、CSS、JavaScript 视图或组件（`src/LinuxWebTool.WebHost/wwwroot` 目录下），**无需重新构建 Docker 镜像，无需重启容器**：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -FrontendOnly
```
> **效果**：约 4~5 秒完成双层热补丁（同时更新远程宿主机目录与容器内 `/app/wwwroot`）。完成后在浏览器直接按 `Ctrl + F5` 刷新页面即可查看改动！

#### 4. 微服务插件在线热更新（Plugin HotUpdate - 零容器停机，统一强制规范）

> [!IMPORTANT]
> **插件更新铁律（AI Agent 强制遵从准则）**：
> 凡涉及插件微服务本身的问题（例如 Go/Node 逻辑修复、OpenAI 隧道超时预算调整、SOCKS5 访问控制列表、manifest / [`plugin.json`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/mcp-bridge/plugin.json) 配置微调、插件专属 webview 页面修改等），**只要不是插件底座平台（Plugin Platform 自身架构抽象、控制器管线）的问题，统一且必须使用【插件热更新方案】！严禁滥用 `-Mode Dev` 重启/重建开发容器！**

- **为什么必须使用插件热更新**：
  1. **零容器停机（Zero Downtime）**：`linuxwebtool-dev` 容器全程保持运行，网络命名空间、FRP 穿透会话、PTY 终端以及其他已加载的常驻微服务状态绝不丢失。
  2. **极致秒级反馈**：耗时仅需 **5 ~ 8 秒**，相比全量镜像编译提速 80% 以上。
  3. **消除系统级抖动**：频繁重建 Docker 容器容易引发端口重新分配冲突、TUN/FUSE 驱动句柄泄露及守护进程竞态。

- **标准执行命令**：
  ```powershell
  # 方式 1: 专属一键热更脚本（针对高频更新的 MCP Bridge 智能安全网关）
  powershell -ExecutionPolicy Bypass -File scripts/hot-update-mcp-bridge.ps1

  # 方式 2: 统一脚本指定任意插件 ID（如 mcp-bridge, socks5-proxy 等）
  powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin mcp-bridge
  ```

- **底层四重保障机制 (Quadruple-Guarantee)**：
  1. **Linux 静态 ELF 预编译**：自动检测源文件 LastWriteTime，优先本地交叉编译 Linux 架构的 ELF 静态二进制（`CGO_ENABLED=0 GOOS=linux GOARCH=amd64`），彻底避免上传 Windows PE 造成远程无法执行。
  2. **原子 Inode 替换（Atomic Inode Swap）**：在容器运行卷 `/app/data/plugins/<id>/` 内，通过 `cp -> chmod +x -> mv -f` 实现原子覆盖，避免覆盖正在运行的二进制进程而遭遇 Linux 内核的 `Text file busy` (ETXTBSY) 崩溃。
  3. **中枢统一 REST API 协同重拉**：自动提取开发卷凭据，直接向插件平台发送 `POST /api/Plugins/<id>/Restart` 指令，状态机执行平滑退出、解绑旧 PID、重配监听并拉起新进程（耗时通常 < 800ms）。
  4. **终端控制序列清洗 (OSC 133 防御)**：自动化管线内置终端 ANSI / OSC 转义序列清洗器，阻断远程 Shell Prompt 字符干扰，确保新旧 PID 与 SHA256 校验 100% 精准无误。

---

### 方案 B：官方正式生产部署管线 (http://10.126.1.60:5270)

生产部署管线基于有限状态机（FSM）与安全快照自愈机制构建，确保对生产服务影响最小化：

#### 1. 生产环境极速直推发布（推荐日常交付上线 - 45 秒完成，原子切换）
当代码通过本地门禁验证，需要立即部署到生产环境（`10.126.1.60:5270`）时，**无需等待云端 GitHub Actions 漫长构建**：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Source Direct
```
> **底层保障机制**：
> 1. **前置安全门禁**：自动执行本地 `security-gate.cjs --staged` 凭据校验，阻断违规提交；
> 2. **无缝镜像快照**：自动将当前生产镜像标记为 `linuxwebtool:previous`，并热备份 `admin.json`；
> 3. **构建期零停机**：在宿主机利用 BuildKit 缓存增量构建，旧生产容器全程对外正常服务；
> 4. **原子热切换**：镜像就绪后瞬间重启容器（停机 < 1.5 秒）；
> 5. **健康探活与自动回滚**：持续探测 `http://127.0.0.1:5270/health`，若异常退出或 45s 内未就绪，状态机自动触发秒级回滚恢复 `linuxwebtool:previous`！

#### 2. 官方云端 Release 发布（正式发版 Tag）
当准备正式发版并打标发布 GitHub Release 时：
1. **本地门禁校验**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/verify-fast.ps1
   ```
2. **提交代码并推送 Tag**：
   ```powershell
   git add .
   git commit -m "feat: your new feature"
   git tag vX.Y.Z
   git push origin main --tags
   ```
3. **等待 GitHub Actions 构建完成**（生成并发布 `ghcr.io/csvkse/lwt:latest`）。
4. **拉取官方最新 AOT 多架构镜像并执行状态机滚动替换**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Source Ghcr
   ```

#### 3. 生产环境前端静态热更 (Frontend HotSync - 5 秒极速)
如果仅修改了 HTML、CSS、JavaScript 视图或组件：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -FrontendOnly
```

#### 4. 生产环境突发灾备一键回滚 (Auto / Manual Rollback)
若新版本上线后发现不可预期缺陷，执行以下指令可 **2~3 秒内平滑回滚至上一版本稳定镜像**：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Rollback
```

#### 5. ProdForDev 正式开发用 Pro 容器 (`linuxwebtool-prodfordev`, `10.126.1.70:5272`) — 默认隔离、显式触发

> [!IMPORTANT]
> **默认不更新红线**：Dev70 服务器上的 `linuxwebtool-prodfordev` 容器标记为 `lwt.role=prod-for-dev`、`lwt.purpose=official-dev`、`lwt.auto_update_with_official=false`（独立配置文件 `env/.envprodfordev`，独立数据卷 `linuxwebtool-prodfordev-data`，统一共享挂载 `/data/lwt:/data/lwt:rshared` 与持久化开发目录 `linuxwebtool-prodfordev-root:/root`，端口 `5272`，推荐始终用 `-Source Direct` 保留完整 SDK 工具链）。执行常规 `-Mode Official` 更新正式 Pro（`10.126.1.60:5270`）时**默认跳过该容器，除非用户明确要求更新**！

```powershell
# 仅在用户明确要求时：单独更新 ProdForDev 容器（自动读取 env/.envprodfordev，推荐 -Source Direct 保留完整 SDK 工具链）
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Source Direct
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Source Ghcr

# 仅在用户明确要求时：发布正式 Pro (10.126.1.60:5270) 后顺带同步更新 ProdForDev (10.126.1.70:5272)
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Source Direct -IncludeProdForDev

# ProdForDev 容器前端热更 / 回滚
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -FrontendOnly
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Rollback
```

---

## 4. 远程主机诊断与辅助命令

脚本内置了适配器辅助工具，可直接穿透执行诊断操作：

```powershell
# 检查远程主机连通性与容器运行状态（不执行任何写操作）
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -CheckOnly

# 在远程主机上安全执行任意 Shell 命令
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -RemoteExec "docker ps"
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -RemoteExec "docker logs --tail 30 linuxwebtool"
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -RemoteExec "curl -I http://127.0.0.1:5270/health"
```

---

## 5. 内置浏览器自动化验收规范 (Chrome DevTools MCP)

所有修改交付前，Agent 应优先使用内置浏览器进行自动化回归验收：

1. **连接与登录**：
   - 生产实例入口：`http://10.126.1.60:5270/app/#/login`
   - 开发实例入口：`http://10.126.1.70:5271/app/#/login`（若已拉起开发容器）
   - 用户名：`admin`
   - 密码：从目标环境的配置文件读取 `WEB_ADMIN_PASSWORD`。
2. **核心巡检页面与路径**：
   - `#/plugins`：插件中心（验证常驻微服务与脚本扩展的卡片渲染、策略过滤搜索框、清空 `✕` 按钮与状态保护守卫）。
   - `#/system`：系统负载与硬件资源监控。
   - `#/easytier`：EasyTier 组网状态与 DHCP/静态 IP 呈现。
   - `#/gateway`：TCP/UDP 四层端口转发规则。
   - `#/terminal`：在线 PTY 终端交互。
3. **质量红线**：
   - 页面不得产生未捕获的 Console Error（`pageerror`）。
   - 列表容器不得突破逻辑视口高度限制（遵循 `FE-CONTAINER-HEIGHT-LIMIT` 门禁）。
   - 搜索框输入与一键清空不得破坏插件原始列表状态。

### 5.1 核心功能真机/在线自动化验收（声明式快检）与回归门禁

所有核心功能改动、插件新增或发版前，优先使用声明式真机/在线验收脚本与前端/契约回归门禁（详参 `docs/testing/live-acceptance-sop.md`）：

- **核心资产**：
  - 执行脚本：`scripts/accept-live.ps1`（只测不改、单项失败不中断、自动 `cleanup`、凭据全脱敏）
  - 声明式用例表：`scripts/acceptance-cases.json`（覆盖 `SYS-*` / `PLG-*` / `FE-*` / `CLI-*` / `UI-*`）
  - UI & Agent 契约回归：`scripts/verify-ui-and-agent-contracts.mjs`
  - 前端静态门禁：`src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`（含 `FE-KEEPALIVE-ROUTE`、`FE-IFRAME-DRAG-GUARD`、`FE-POPOVER-TELEPORT` 等）

- **快速执行命令**：
  ```powershell
  # 1. 本地静态与契约回归门禁（秒级）
  node scripts/verify-ui-and-agent-contracts.mjs
  node scripts/token-lint.cjs

  # 2. 离线校验验收用例表（不发网络请求，改完用例必跑）
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -DryRun

  # 3. Dev 主机全自动在线快检（HTTP/API + Ingress 负例 + 前端 ESM + 容器与 claude shim）
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode AutoOnly

  # 4. 定向抽检（按 Case ID 前缀）或全量验收（含真机浏览器 UI 引导）
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode AutoOnly -CaseFilter "PLG-*"
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode Full
  ```

- **新增验收项目约定（零代码扩展）**：
  - 只需向 `scripts/acceptance-cases.json` 追加条目，**无需修改 `accept-live.ps1`**：
    - 接口/资产/安全负例用 `"runner": "http-probe"`（写探针须使用 `qa-smoke-*` 命名并在 `cleanup` 中删除）；
    - 容器/CLI 核验用 `"runner": "container-check"`（使用 `{{CONTAINER}}` 占位符自动适配 Dev/Official）；
    - 视觉与手势留证用 `"runner": "ui-guided"`。
  - 每轮验收产物自动落盘至 `artifacts/live-acceptance/acceptance-<yyyyMMdd-HHmmss>/`（`report.md` / `report.json`，已被 `.gitignore` 忽略）。

- **子路径 Webview 插件交付门禁**：新增此类插件、升级上游前端，或修改其路由、连接与代理时，补齐或更新 `tests/frontend/*.test.mjs` 的行为回归，并在目标环境执行 `UI-03`。自动回归应覆盖挂载路径下的导航与深链接。使用 WebSocket 的插件还需覆盖实际握手、上游收到的路径和 Origin，以及与清单安全策略对应的拒绝分支。浏览器验收需确认连接后页面收到服务端数据。配对与直连分别记录结果。

---

## 6. 容器运行时与终端环境防御规范

### 1. 终端 Shell 脚本换行符防御（CRLF vs LF）
- **背景**：Windows 环境下检出代码或直推时，若脚本携带 `\r\n` (CRLF)，Linux Bash 在加载 `--rcfile /app/terminal-bashrc.sh` 时会抛出 `syntax error near unexpected token $'{\r''` 语法错误。
- **三重防御机制**：
  1. **Git 属性约束**：根目录 [`.gitattributes`](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/.gitattributes) 强制声明 `*.sh text eol=lf`。
  2. **镜像构建清理**：`Dockerfile` 与 `Dockerfile.dev` 阶段在生成最终镜像时统一执行 `sed -i 's/\r$//' /app/terminal-bashrc.sh`。
  3. **C# 运行时自愈**：`CrossPlatformPtyEngine.DefaultLinuxArguments()` 在拉起终端前主动校验并清洗 `\r` 字符，彻底免疫外部文件写入污染。

### 2. 插件生态与 .NET 10 SDK 原生支持
- **统一目标版本**：插件中心微服务（如 `demo-dotnet-service`）全面升级至 `<TargetFramework>net10.0</TargetFramework>`，与主工程 .NET 10 架构对齐。
- **开箱即用（Zero-Config）**：极速开发镜像 `Dockerfile.dev` 直接从官方 build 层无缝提取完整的 **.NET 10 SDK (10.0.403)**（预置于 `/usr/share/dotnet` 并配置 PATH），容器内开发插件完全无需手动执行 `apt` 或 `apk` 安装。
- **发行版自适应引导**：若在无 SDK 环境运行，后端 `PluginManager.DetectCurrentDistroKey()` 会自动解析当前操作系统（Alpine / Debian / RHEL / Windows），精准输出该发行版的 .NET 10 安装指引，彻底消除在 Alpine 容器中误报 `apt: command not found` 的问题。

---

## 7. 凭据安全红线与脱敏规范 (Security & Credential Governance)

在后续所有任务、功能开发、排障文档编写以及测试用例编写中，**必须严格遵守以下凭据安全红线**：

### 1. 文档规范 (`docs/` 目录严禁真实凭据)
- **严禁真实密钥与密码**：编写技术方案、排障复盘（Lessons Learned）、API 调研或 curl 示例时，绝对禁止将真实的 OpenAI Key、平台管理员密码（如 `WEB_ADMIN_PASSWORD`）、隧道 ID、EasyTier 组网密钥 (`network_secret`) 或公网对端域名写入文档。
- **强制使用标准占位符**：
  - **Tunnel ID**：统一使用符合格式校验的虚拟占位符 `tunnel_0123456789abcdef0123456789abcdef`。
  - **API Key / Token**：使用 `sk-proj-test-secret-key-1234567890`、`sk-test-super-secret-12345` 或 `lwt_live_8f3a9e...`。
  - **管理员/系统密码**：使用 `your_secure_password_here` 或 `<ADMIN_PASSWORD>`。
  - **EasyTier 组网配置**：使用 `network_name = "demo_net"`, `network_secret = "demo_secret_token"`, `peers = ["wss://easytier-peer.example.com"]`。
  - **网络地址**：使用 RFC 5737 示例域名 `example.com` 或 `127.0.0.1`。

### 2. 测试用例规范 (`tests/` 与 `plugins/**/tests`)
- **单元与集成测试夹具**：默认使用纯内存/本地 Mock 凭据（如 `mockPrivateKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nMOCK_KEY_DATA\n-----END OPENSSH PRIVATE KEY-----"`）。
- **动态密码防泄露**：端到端集成测试若需生成真实密码，必须动态随机生成（如 `[guid]::NewGuid().ToString('N')`），并在测试日志持久化时显式执行脱敏过滤（如 `.Replace($password, '[REDACTED]')`）。

### 3. 真实密钥与环境连接配置
- **凭据来源**：开发使用 `env/.envdev`，生产使用 `env/.envprod`，或读取目标环境对应的系统环境变量。部署脚本支持显式指定 `-EnvFile`。
- **Git 隔离防护**：两份文件都位于 `.gitignore` 忽略的 `env/` 目录，绝对禁止提交到版本库。
- **缺少凭据时的处理**：测试脚本应优雅降级或跳过远程鉴权，严禁在代码中硬编码真实密钥。

### 4. 自动化提交门禁与验证机制
- **Git 预提交钩子 (Pre-commit Hook)**：仓库通过 `git config core.hooksPath .githooks` 启用了 `.githooks/pre-commit`。每次 `git commit` 时会自动调用 `.githooks/security-gate.cjs --staged` 对暂存区增量行进行香农熵与凭据规则检测，毫秒级阻断违规提交。
- **架构测试与 CI 兜底**：后端架构门禁 `LinuxArch068`、本地验证脚本 `./scripts/verify-fast.ps1` 与 GitHub Actions CI 会执行 `node .githooks/security-gate.cjs --full` 进行全仓深度核验，确保即使绕过本地钩子亦无法合入主干。

