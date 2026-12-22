# 文件搜索架构与插件数据卷隔离实战指导书

> 适用场景：LWT 主系统跨目录文件索引/搜索能力建设、插件跨卷配置与凭据隔离、远端隔离节点（.NET / Go）构建与测试验收，以及全仓契约门禁治理。

---

## 一、分析与处理流程

### 1.1 标准化四阶段工作流

```text
1. 基础设施与边界盘点 -> 2. 方案选型与共性根因收敛 -> 3. 远端隔离构建与实测 -> 4. 门禁固化与全仓防回归
```

1. **基础设施与边界盘点（先查已有，再谈新增）**
   - **主系统文件搜索**：核对 `FilesController` 现有鉴权链（`[Authorize]`、`PathScopeGuard`、API Key `CurrentApiKey` 允许路径）、`ContainerFileSystemAdapter` 挂载边界与前端 `FilesView` 既有过滤交互，明确搜索只读元数据、不读文件内容。
   - **插件数据卷隔离**：核对 `PluginStandardEnvBuilder.cs` 的环境变量投影规则（`LWT_VOLUME_DIR`、`LWT_VOLUMES_ROOT`、`LWT_VOLUME_<ID>`）与 `plugins/agents-hub/internal/hub/volumes.go` 已有同级卷解析实现，避免重复造轮子。

2. **方案选型与现有基础设施/第三方库复用评估**

   #### （A）文件搜索：现有设施复用与业界主流方案对比

   | 方案 | 索引体积（100万文件） | 精确/前缀查询 | 任意子串包含 | 增量/实时性 | 运维与依赖成本 | 适用结论 |
   |---|---:|---:|---:|---|---|---|
   | **LWT SQLite + 可选 FTS5（采用）** | ~56.5 MiB | **1.40 ms / 2.65 ms** | ~292.8 ms（普通） / FTS5 加速 | 后台建库 + 增量刷新 + 无索引实时降级 | **零新增外部服务**，复用既有 SQLite 生态与 Native AOT 兼容层 | **最契合单容器自包含架构** |
   | Everything (USN Journal) | ~50-80 MiB | < 1 ms | < 5 ms | 内核级实时 | 仅限 Windows NTFS，Linux 容器不可用 | 架构不适用 |
   | `ripgrep` / `fd`（实时遍历） | 0 | 百毫秒~数秒 | 百毫秒~数秒 | 100% 实时 | 需子进程调用，百万文件 I/O 抖动大 | 仅适合作为无索引时的实时降级策略 |
   | Meilisearch / Typesense | 数百 MiB~GiB | < 5 ms | < 20 ms | 准实时 | 需常驻独立搜索引擎进程，内存占用高（数百 MiB+） | 过度设计，违背轻量底座定位 |
   | `plocate` / `mlocate` | ~30-50 MiB | < 10 ms | ~50-150 ms | 依赖 cron 定时全量扫 | 宿主系统级工具，难以按 API Key / 容器目标做细粒度权限隔离 | 缺乏租户与作用域隔离 |

   - **复用评估**：直接复用 LWT 现有 SQLite 存储底座、`PathScopeGuard` 权限守卫与前端 ESM 无打包架构（`useFileSearch.js` + `fileSearch.js`），不引入独立搜索引擎侧车进程。
   - **子目录索引复用（提交 `e7700ef`）**：子目录查询不重复建库，而是复用覆盖它的父目录索引，查询时再做前缀裁剪。
     - `FileIndexStore.GetCoveringState(target_key, scope_key, path)`：按 `instr($p, root_path || '/') = 1` 找出覆盖当前路径的最深索引（精确匹配优先，其次 `ready` > `building` > 其他）。
     - `FileIndexSearchSpec.SubtreeRoot`：`QueryAsync` 追加 `AND (dir=$sub OR instr(dir,$subPfx)=1)`（其中 `$subPfx = SubtreeRoot + "/"`），精确隔离父索引中的兄弟目录，防止越界返回。
     - `FileIndexCoordinator.EnsureAsync`：子目录无独立索引时，普通请求直接复用已覆盖的父索引（状态 `ready`/`building` 直接返回覆盖信息，不新建索引）；强制重建（`force`）或 `IncludeHidden` 不满足时，合并触发父索引刷新——`MarkChanged(target, root + "/.")` 标脏子目录，配合 `CarryForward` 增量刷新父索引（其余目录 `generation=$old` 且 `instr(dir,$d||'/')<>1` 的行原样继承），避免父子双份索引占满磁盘。
     - **业界对比**：macOS Spotlight / Git index 等采用分层路径前缀索引 + 查询期前缀裁剪，而非为每个被访问子树独立建库；独立子树建库虽查询简单，但写放大和存储放大随目录层级线性叠加（同一批文件在父/子/孙索引中重复存多份），增量更新成本也叠加。LWT 属于单容器自包含、百万级条目场景，复用父索引 + 前缀裁剪是空间与写放大的更优权衡。

   #### （B）插件跨卷配置隔离：现有设施复用与业界主流方案对比

   | 方案 | 隔离粒度 | 运行时依赖 | 多实例/测试友好度 | 适用结论 |
   |---|---|---|---|---|
   | **LWT 环境变量投影 + 5 级解析 + `!explicitRoot`（采用）** | 按插件 + 按数据根隔离 | 零外部依赖 | **高**（`LWT_VOLUMES_ROOT` 即可隔离） | 复用 `PluginStandardEnvBuilder` 与 `volumes.go` 模式 |
   | 12-Factor / XDG Base Dir | 进程级环境变量 | 零外部依赖 | 高 | LWT 方案的理论原型，但需补充跨插件同级卷引用声明（`volumeRefs`） |
   | Kubernetes Downward API / Projected Volumes | Pod 挂载点 | 依赖 K8s 控制面 | 高 | 过重，LWT 单机 Docker 架构通过 `plugin.json` `volumeRefs` 静态声明等价实现 |
   | 硬编码 `/app/data/...` 绝对路径 | 无隔离 | 零 | **极差**（多实例串读凭据、单测污染宿主） | **严格禁止**（由 G3 门禁拦截） |

3. **远端隔离构建与实测（遵守 REMOTE-BUILD-FIRST）**
   - 所有 .NET 与 Go 构建/测试均推送到远端构建节点（如 77 节点）的独立临时目录执行，避免污染本地或目标运行环境。
   - 性能指标必须以真实索引代码实测（如 10 万 / 100 万条目基准），明确区分已达标项与未达标项（如百万文件普通包含搜索 292.83 ms 尚未达 150 ms 目标，需客观披露）。

4. **门禁固化与全仓防回归**
   - 将单次排障中发现的**共性根因**抽象为静态门禁合入 `scripts/verify-ui-and-agent-contracts.mjs`，一次修复、全仓收益，杜绝单点补丁。

---

## 二、经验技巧

1. **解析优先级与 `!explicitRoot` 严格隔离铁律**
   - 插件定位同级卷必须遵循统一 5 级优先级：
     1. 显式配置项（如 `cfg.AgentsHubStateDir`）
     2. 平台投影环境变量（同时兼容下划线与连字符：`LWT_VOLUME_AGENTS_HUB` / `LWT_VOLUME_AGENTS-HUB`）
     3. `LWT_VOLUMES_ROOT/<name>/...`（命中 2 或 3 即置 `explicitRoot = true`）
     4. 基于 `LWT_VOLUME_DIR` 推导同级卷
     5. 仅当 `!explicitRoot` 时才允许回退历史默认路径 `/app/data/plugins_data/volumes/<name>`
   - **关键红线**：一旦 `explicitRoot == true`，即使目标目录不存在也**绝不允许**静默回退到宿主默认路径，必须直接返回 `NotFound`，否则多实例或自动化测试会静默读取真实生产凭据。

2. **环境变量命名的连字符陷阱**
   - `PluginStandardEnvBuilder.cs` 的 `SanitizeVolumeRefId` 保留字母、数字、`-` 与 `_`，因此 `agents-hub` 投影为 `LWT_VOLUME_AGENTS-HUB`；而在 Shell/Go 习惯中常写 `LWT_VOLUME_AGENTS_HUB`。
   - **技巧**：Go/Node 代码通过 `os.Getenv` / `process.env` 可同时读取两者，消费端应同时兼容下划线与连字符；门禁校验时统一归一化（去除非字母数字并转大写）进行比对。

3. **测试隔离反模式警惕**
   - 单元测试中直接写 `cfg.AgentsHubStateDir = tmpDir` 只测了分支 1，完全绕过了默认路径与环境变量解析逻辑。
   - **技巧**：涉及路径/凭据解析的模块，必须补齐「仅设 `LWT_VOLUMES_ROOT`」「多实例 A/B 切换」「指向空目录验证不回退」三类回归测试。

4. **文件搜索安全边界必须成套校验**
   - 跨目录搜索天然具备“信息探测”能力，必须同时串联四道守卫：API Key 作用域与允许路径（`CheckFileAccessAsync`）、根目录显式授权与物理路径安全（`allowRoot` / `IsSafePath`）、伪文件系统与受保护目录（`IsPseudoPath` / `IsProtectedRoot`）、软链与子挂载/网络文件系统跳过（`LinkTarget` / `ReparsePoint` / `IsChildMountPoint` / `IsExcludedFsType`）。

5. **77 节点远端 Go 测试与 SSH 密码安全传递**
   - `.env` 文件中的密码可能含引号或特殊字符，直接在 `cat <<EOF` 中展开会因转义导致 `Permission denied`。
   - **技巧**：用 `sed` 去除首尾引号后通过环境变量 `_LWT_PASS` + 单引号定界符 `cat <<'EOF'` 的 `SSH_ASKPASS` 传递；若宿主机未装 `go` 且无法拉取 Docker Hub 镜像，可直接复用远端 `linuxwebtool-prodfordev` 容器内的 `/usr/local/go/bin/go` 在 `/tmp` 隔离目录执行测试。

6. **子目录搜索必须带前缀裁剪，合并刷新用 `/.` 标记脏目录**
   - 复用父索引后，若 `QueryAsync` 不加 `SubtreeRoot` 过滤，会返回父目录下兄弟目录/兄弟文件，属于信息越界；过滤条件须同时覆盖目录本身与其子项（`dir=$sub OR instr(dir,$subPfx)=1`）。
   - 强制重建子树时不要新建子索引，而是对父索引调用 `MarkChanged(target, root + "/.")` 标脏子目录并走 `CarryForward` 增量刷新，未变更兄弟目录直接继承旧 generation。

7. **零停机双轨热更新实战（pfd70）**
   - **主程序免重建容器热更**：`node scripts/hot-update-bundle.mjs --target pfd70`（JIT Release 增量发布 + 全量 `wwwroot` 同步 + 常驻插件保活，0 容器重建）。
   - **插件零停机热更**：`node scripts/hot-update-plugin.mjs --plugin <id> --target pfd70 [--build]`（静态 ELF 预编译 + 原子 Inode 替换 + 平台 API Restart/Start + SHA256 校验与容器内 HTTP 200 探活）。
   - **原则**：主程序改动走 HotBundle，插件改动走插件热更，禁止为局部改动整镜像重建或重启开发容器（遵守第 6 节自宿主防自杀红线）。

---

## 三、通用脚本

### 3.1 远端节点容器内隔离运行 Go 测试（零宿主机污染、支持含特殊字符密码）

```bash
#!/usr/bin/env bash
set -eo pipefail

PLUGIN_DIR="${1:-plugins/acp-http}"
ENV_FILE="${2:-env/.env.prodfordev.77}"
CONTAINER="${3:-linuxwebtool-prodfordev}"

d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
umask 077

val() {
  grep "^DEPLOY_$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '\r' \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

HOST=$(val HOST)
PORT=$(val PORT)
USER=$(val USER)
export _LWT_PASS="$(val SSH_PASSWORD)"

cat >"$d/ask" <<'EOF'
#!/bin/sh
printf '%s\n' "$_LWT_PASS"
EOF
chmod 700 "$d/ask"

tar -C "$PLUGIN_DIR" -czf - . | \
  SSH_ASKPASS="$d/ask" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 \
  ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    -p "${PORT:-22}" "${USER}@${HOST}" \
    "docker exec -i $CONTAINER sh -c 'set -e; t=\$(mktemp -d /tmp/go-test.XXXXXX); trap \"rm -rf \$t\" EXIT; tar -C \"\$t\" -xzf -; cd \"\$t\"; /usr/local/go/bin/go test -v ./...'"
```

### 3.2 一键全仓契约与防回归门禁验证

```bash
# 运行全仓 UI / Agent / 插件防回归门禁（含 G1~G14）
node scripts/verify-ui-and-agent-contracts.mjs

# 前端静态门禁与单元测试
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node --experimental-vm-modules --test tests/frontend/file-search.test.mjs
```

### 3.3 pfd70 零停机双轨热更速查

```bash
# 主程序热更（JIT Release 增量发布 + 全量 wwwroot 同步 + 常驻插件保活）
node scripts/hot-update-bundle.mjs --target pfd70

# 插件热更（静态 ELF 预编译 + 原子 Inode 替换 + 平台 API 重启 + SHA256/HTTP 探活）
node scripts/hot-update-plugin.mjs --plugin <id> --target pfd70 --build
```

---

## 四、典型问题与解法（按共性根因合并与门禁治理）

本会话暴露的问题并非孤立缺陷，按共性根因可合并为两类核心风险，均已在 `scripts/verify-ui-and-agent-contracts.mjs` 中固化为通用门禁（禁单点补丁）：

### 共性根因 1：插件跨卷引用契约漂移与无守卫硬编码路径

- **典型现象**：
  - `acp-http` 的 `remote_profile.go` 硬编码 `DefaultAgentsHubStateDir = "/app/data/plugins_data/volumes/agents-hub/state"`，绕过 `LWT_VOLUMES_ROOT` 导致多实例配置与凭据串读，被 **G3** 门禁拦截。
  - 进一步全仓排查发现，`acp-http`、`agents-hub`、`dsh`、`web-vscode` 四个插件均存在源码读取同级卷环境变量（`LWT_VOLUME_<ID>`）但 `plugin.json` 的 `storage.volumeRefs` 漏声明的问题，导致平台未投影该环境变量，运行时静默降级或失败。
- **根治解法**：
  1. 统一采用 5 级卷解析 + `!explicitRoot` 守卫（见 `plugins/acp-http/internal/backend/remote_profile.go` 与 `plugins/agents-hub/internal/hub/volumes.go`）。
  2. 补齐 `acp-http`、`agents-hub`、`dsh`、`web-vscode` 的 `storage.volumeRefs`。
  3. **新增门禁 G13**（`scripts/verify-ui-and-agent-contracts.mjs`）：静态扫描全部 `plugins/<id>/` 非测试源码中的 `LWT_VOLUME_<TOKEN>` 引用（排除 `DIR`/`ROOT`），归一化连字符与下划线后校验是否已在对应 `plugin.json` 的 `storage.volumeRefs` 声明。与既有 **G3**（硬编码宿主卷路径必须受 `!explicitRoot` 守卫）形成闭环。

### 共性根因 2：跨目录文件搜索/索引的权限与路径边界退化风险

- **典型现象**：
  - 文件管理新增跨目录索引与搜索后，若后续重构误删 API Key 允许路径检查、受保护目录过滤或软链/子挂载跳过逻辑，会引发越权探测敏感文件或扫描网络挂载导致 I/O 卡死。
  - 性能实测发现 100 万文件普通 `LIKE` 包含搜索耗时 292.83 ms（10 万文件 18.04 ms），需保留 FTS5 加速与后台增量刷新机制，并在无索引时平滑降级。
  - 子目录索引复用后，若丢失 `SubtreeRoot` 前缀裁剪会越界返回父索引中的兄弟文件；若 `EnsureAsync` 丢失覆盖复用/合并刷新逻辑，则静默退化回为每个子目录重复建库，导致磁盘与写放大失控。
- **根治解法**：
  1. 在 `FileIndexCoordinator` 与 `FileIndexCrawler` 中串联 API Key 作用域、受保护目录、伪文件系统、子挂载与软链守卫，并在 `tests/FileSearchSmoke` 补齐拒绝用例。
  2. **新增门禁 G14**（`scripts/verify-ui-and-agent-contracts.mjs`）：静态校验 `FilesController`、`FileIndexCoordinator` 与 `FileIndexCrawler` 必须同时保留 `[Authorize]`、`FileSearchKeys.ScopeKey`、`CheckFileAccessAsync`、`allowRoot`/`IsSafePath`、`IsPseudoPath`/`IsProtectedRoot`/`IsExcludedFsType` 以及 `LinkTarget`/`ReparsePoint`/`IsChildMountPoint` 守卫链，防止任一安全环在后续迭代中静默脱落；同时校验子目录索引复用闭环：`FileIndexStore.GetCoveringState`、`QueryAsync` 对 `spec.SubtreeRoot` 的 `instr(dir, ...)` 前缀过滤、`EnsureAsync` 覆盖复用与 `MarkChanged(... "/.")` 合并刷新以及 `CarryForward` 增量继承必须同时存在，阻止越界返回或静默退化回重复建库。

### 77 节点文件搜索实测基线速查

| 文件规模 | SQLite 索引体积 | 精确匹配 | 前缀匹配 | 包含匹配（无命中） |
|---:|---:|---:|---:|---:|
| 10 万 | 5.66 MiB | 0.99 ms | 2.38 ms | 18.04 ms |
| 100 万 | 56.53 MiB | 1.40 ms | 2.65 ms | 292.83 ms（待 FTS5/Trigram 进一步压至 <150 ms） |
